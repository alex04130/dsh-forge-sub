#!/usr/bin/env node
// 台子的 runner（宿主机上跑）：建运行目录、生成夹具凭据与夹具 CA、在接缝库的 bwrap 沙箱里加上遮盖、
// 起 lib/inside.mjs 跑一个 case、收尾查残留进程、把去掉开发机布局的证据写出来。
//
//   node run.mjs <case.mjs> [--way base-url|proxy] [--cred oauth|apikey] [--port 3250] [--timeout 180]
//                [--model claude-sonnet-4-6] [--label x] [--args '<JSON>'] [--no-debug] [--preflight-only] [--save <证据目录>]
//
// 位置从参数或环境变量读，没有缺省（不往上层目录碰运气找）：
//   --seams-lib <接缝库的 lib/home.mjs>   或 CLAUDE_BENCH_SEAMS_LIB
//   --sdk       <Agent SDK 包目录>        或 CLAUDE_BENCH_SDK
//   --scratch   <放运行目录的临时目录>     或 CLAUDE_BENCH_SCRATCH
//   --mcp-sdk   <@modelcontextprotocol/sdk 包目录>（可选；不给就从 SDK 目录照 Node 的规则往上找）
//
// 这里从不在宿主机上起 claude 二进制或 SDK：二进制与 query() 只在 bwrap 沙箱里由 inside.mjs 起。
import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, copyFileSync, cpSync, writeFileSync, readFileSync, existsSync, statSync, readdirSync, readlinkSync, createReadStream } from 'node:fs'
import { join, resolve, dirname, basename, isAbsolute, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { createHash, randomBytes } from 'node:crypto'
import { makeScrubber } from './lib/sanitize.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PORTS = { first: 3250, last: 3269 }
// 前四个是必须盖的厂商目录；后四个是主人的 Claude Code 自己的缓存、日志、状态与版本目录（不是凭据，CLI 的 HOME、XDG_* 都指运行目录、不去读它们），一起盖住作纵深防御
const COVER_DIRS = ['.claude', '.codex', '.gemini', '.config/anthropic', '.cache/claude', '.cache/claude-cli-nodejs', '.local/state/claude', '.local/share/claude']
const COVER_FILES = ['.claude.json']

function parseArgs(argv) {
  const pos = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (!a.startsWith('--')) { pos.push(a); continue }
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) flags[a.slice(2)] = true
    else { flags[a.slice(2)] = next; i += 1 }
  }
  return { pos, flags }
}

const die = (msg) => { console.error(`run.mjs: ${msg}`); process.exit(64) }

function sha256(file) {
  return new Promise((res, rej) => { const h = createHash('sha256'); createReadStream(file).on('data', (c) => h.update(c)).on('end', () => res(h.digest('hex'))).on('error', rej) })
}

/** 照 Node 的规则从 from 往上找 node_modules/<name>/package.json。 */
function findPackageUp(from, name) {
  let d = resolve(from)
  for (;;) {
    const p = join(d, 'node_modules', ...name.split('/'), 'package.json')
    if (existsSync(p)) return dirname(p)
    const up = dirname(d)
    if (up === d) return null
    d = up
  }
}

function makeCa(dir) {
  mkdirSync(dir, { recursive: true })
  const ossl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
  ossl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2',
    '-subj', '/CN=forge bench fixture CA (invented, loopback only)', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign')
  ossl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=api.anthropic.com')
  const sans = ['api.anthropic.com', '*.anthropic.com', 'anthropic.com', 'claude.ai', '*.claude.ai', 'claude.com', '*.claude.com']
  writeFileSync(join(dir, 'leaf.ext'), `subjectAltName=${sans.map((s) => `DNS:${s}`).join(',')}\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n`)
  ossl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'leaf.pem', '-days', '2', '-extfile', 'leaf.ext')
  return { ca: join(dir, 'ca.pem'), key: join(dir, 'leaf.key'), cert: join(dir, 'leaf.pem'), sans }
}

/** 和这次运行有关的进程：命令行里带运行目录、工作目录在运行目录里、或可执行文件是 SDK 的二进制且工作目录在运行目录里。 */
function leftovers(runDir, binPath) {
  const out = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue
    let cmd = ''
    let cwd = ''
    let exe = ''
    try { cmd = readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ').trim() } catch { continue }
    try { cwd = readlinkSync(`/proc/${name}/cwd`) } catch {}
    try { exe = readlinkSync(`/proc/${name}/exe`) } catch {}
    const tied = cmd.includes(runDir) || cwd.startsWith(runDir)
    const isBin = binPath && exe === binPath
    if (tied || (isBin && cwd.startsWith(runDir))) out.push({ pid: Number(name), cmd: cmd.slice(0, 200), cwd, exe })
  }
  return out
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2))
  const caseArg = pos[0] ?? die('要给一个 case 文件，例如 cases/e0-turn.mjs')
  const casePath = isAbsolute(caseArg) ? caseArg : resolve(process.cwd(), caseArg)
  if (!existsSync(casePath)) die(`找不到 case：${caseArg}`)
  const seamsLib = flags['seams-lib'] ?? process.env.CLAUDE_BENCH_SEAMS_LIB ?? die('没给接缝库：--seams-lib 或 CLAUDE_BENCH_SEAMS_LIB（接缝小样的 lib/home.mjs）')
  const sdkDir = resolve(flags.sdk ?? process.env.CLAUDE_BENCH_SDK ?? die('没给 SDK：--sdk 或 CLAUDE_BENCH_SDK（@anthropic-ai/claude-agent-sdk 的包目录）'))
  const scratch = resolve(flags.scratch ?? process.env.CLAUDE_BENCH_SCRATCH ?? die('没给临时目录：--scratch 或 CLAUDE_BENCH_SCRATCH'))
  const way = String(flags.way ?? 'base-url')
  if (!['base-url', 'proxy'].includes(way)) die('--way 只能是 base-url 或 proxy')
  const cred = String(flags.cred ?? 'oauth')
  if (!['oauth', 'apikey'].includes(cred)) die('--cred 只能是 oauth（编造的 CLAUDE_CODE_OAUTH_TOKEN）或 apikey（编造的 ANTHROPIC_API_KEY）')
  const port = Number(flags.port ?? PORTS.first)
  if (!(port >= PORTS.first && port <= PORTS.last)) die(`--port 只能用 ${PORTS.first}–${PORTS.last}`)
  const timeoutS = Number(flags.timeout ?? 180)
  let caseArgs = {}
  try { caseArgs = flags.args ? JSON.parse(String(flags.args)) : {} } catch { die('--args 要是一段 JSON，例如 --args \'{"hold":150}\'') }
  const model = String(flags.model ?? 'claude-sonnet-4-6')

  const sdkPkg = JSON.parse(readFileSync(join(sdkDir, 'package.json'), 'utf8'))
  if (sdkPkg.name !== '@anthropic-ai/claude-agent-sdk') die(`${sdkDir} 不是 Agent SDK`)
  const mcpSdkDir = resolve(flags['mcp-sdk'] ?? findPackageUp(sdkDir, '@modelcontextprotocol/sdk') ?? die('找不到 @modelcontextprotocol/sdk：用 --mcp-sdk 给'))
  const mcpPkg = JSON.parse(readFileSync(join(mcpSdkDir, 'package.json'), 'utf8'))
  // SDK 自己怎样找二进制（sdk.mjs 的 T5）：从 SDK 目录 require.resolve 平台包里的 claude，glibc 优先。这里照样算一遍只为记下路径与摘要。
  let binPath = null
  try { binPath = createRequire(join(sdkDir, 'package.json')).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`) } catch {}

  const seams = await import(pathToFileURL(resolve(seamsLib)).href)
  // case 模块不在宿主机上 import：顶层若有人 import 了 SDK 或起了进程，在这里就会在沙箱外跑。只从源码里读 meta.id 起名；
  // case 只由 inside.mjs 在沙箱里、隔离证明过了之后 import。
  const metaId = /^export const meta = \{\s*id:\s*'([A-Za-z0-9._-]+)'/m.exec(readFileSync(casePath, 'utf8'))?.[1] ?? null
  const label = String(flags.label ?? `${metaId ?? basename(casePath, '.mjs')}-${way}-${cred}`)
  if (!/^[A-Za-z0-9._-]+$/.test(label)) die('label 只能用字母数字和 ._-')
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
  const runDir = join(scratch, `${label}-${stamp}-${process.pid}`)
  if (existsSync(runDir)) die('运行目录已存在')
  const layout = seams.runLayout(runDir)
  for (const d of Object.values(layout)) mkdirSync(d, { recursive: true })
  const benchDir = join(runDir, 'bench')
  mkdirSync(join(benchDir, 'lib'), { recursive: true })
  for (const f of readdirSync(join(HERE, 'lib'))) if (f.endsWith('.mjs')) copyFileSync(join(HERE, 'lib', f), join(benchDir, 'lib', f))
  const caseCopy = join(benchDir, 'case.mjs')
  copyFileSync(casePath, caseCopy)
  // 沙箱看不见本目录（它在主人的 DSH 目录下，被盖住了），所以 case 要的夹具也一起复制：本目录的 fixtures/ → bench/fixtures/
  const fixturesDir = existsSync(join(HERE, 'fixtures')) ? join(benchDir, 'fixtures') : null
  if (fixturesDir) cpSync(join(HERE, 'fixtures'), fixturesDir, { recursive: true })

  const ownerHome = seams.OWNER_HOME
  const wanted = [
    ...COVER_DIRS.map((rel) => ({ label: `~/${rel}`, path: join(ownerHome, rel), kind: 'dir' })),
    ...COVER_FILES.map((rel) => ({ label: `~/${rel}`, path: join(ownerHome, rel), kind: 'file' })),
    // 本用户的运行时目录（dbus 等文件系统套接字在这里；网络命名空间隔不开文件系统套接字）
    { label: '/run/user/<uid>', path: `/run/user/${process.getuid()}`, kind: 'dir' },
  ]
  const covers = wanted.filter((c) => existsSync(c.path) && (c.kind === 'dir' ? statSync(c.path).isDirectory() : statSync(c.path).isFile())) // 只看在不在、是目录还是文件，不读内容
  const skipped = wanted.filter((c) => !covers.includes(c)).map((c) => c.label)

  const tls = way === 'proxy' ? makeCa(join(runDir, 'ca')) : null
  const credential = { kind: cred, value: cred === 'oauth' ? `sk-ant-oat01-benchfixture-${randomBytes(18).toString('hex')}` : `sk-ant-api03-benchfixture-${randomBytes(18).toString('hex')}` }
  const resultsDir = join(layout.results)
  const config = {
    label, way, port, model, runDir, resultsDir, sdkDir, mcpSdkDir, ownerHome, ownerDshHome: seams.OWNER_DSH_HOME,
    casePath: caseCopy, caseArgs, fixturesDir, covers, credential, tls, preflightOnly: Boolean(flags['preflight-only']), debugFile: !flags['no-debug'],
    caseTimeoutMs: Math.max(10_000, (timeoutS - 15) * 1000),
  }
  const configPath = join(benchDir, 'config.json')
  writeFileSync(configPath, JSON.stringify(config, null, 2))

  const bwrap = [
    ...seams.bwrapArgs(layout),
    // 台子自己加的遮盖：/tmp 换成沙箱自己的（运行目录再挂回来），主人的厂商目录各盖一层空 tmpfs，~/.claude.json 用 /dev/null 盖住。
    '--tmpfs', '/tmp',
    '--bind', runDir, runDir,
    ...covers.flatMap((c) => (c.kind === 'dir' ? ['--tmpfs', c.path] : ['--ro-bind', '/dev/null', c.path])),
    '--', process.execPath, join(benchDir, 'lib', 'inside.mjs'),
  ]
  const env = seams.dshEnv(layout, { BENCH_CONFIG: configPath })
  writeFileSync(join(runDir, 'command.json'), JSON.stringify({ bwrap: ['bwrap', ...bwrap], envNames: Object.keys(env) }, null, 2))

  const started = Date.now()
  console.error(`run dir: ${runDir}`)
  const logFile = join(layout.logs, 'inside.log')
  const out = []
  const child = spawn('bwrap', bwrap, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', (d) => out.push(d))
  child.stderr.on('data', (d) => out.push(d))
  let timedOut = false
  const killer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 3000) }, timeoutS * 1000)
  const code = await new Promise((r) => child.on('exit', (c, s) => r(c ?? s)))
  clearTimeout(killer)
  writeFileSync(logFile, Buffer.concat(out))
  await new Promise((r) => setTimeout(r, 500))
  const left = leftovers(runDir, binPath)

  const scrub = makeScrubber([[runDir, '<run>'], [scratch, '<scratch>'], [ownerHome, '<owner-home>'], [sdkDir, '<sdk>'], [mcpSdkDir, '<mcp-sdk>'], [credential.value, '<fixture-credential>']])
  const readJ = (p, fb = null) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return fb } }
  const result = readJ(join(resultsDir, 'result.json'))
  const summary = {
    label, case: basename(casePath), way, cred, model, port,
    verdict: timedOut ? 'not-run' : result?.verdict ?? 'not-run',
    why: timedOut ? `runner 时限 ${timeoutS}s 到了` : result?.why ?? (result ? null : `inside 没写结果（退出码 ${code}）`),
    exitCode: code, ms: Date.now() - started,
    sdk: { version: sdkPkg.version, claudeCodeVersion: sdkPkg.claudeCodeVersion }, mcpSdk: mcpPkg.version,
    binary: binPath ? { path: relative(dirname(dirname(sdkDir)), binPath), bytes: statSync(binPath).size, sha256: await sha256(binPath) } : null,
    covers: covers.map((c) => `${c.label} (${c.kind})`), coversSkipped: skipped.map((l) => `${l}（不存在，跳过）`),
    leftoverProcesses: left,
    runDir,
  }
  writeFileSync(join(runDir, 'summary.json'), JSON.stringify(scrub(summary), null, 2))
  console.log(JSON.stringify(scrub({ ...summary, checks: result?.checks?.map((c) => `${c.ok ? 'ok ' : 'NO '} ${c.name}`) }), null, 2))
  if (flags.save) {
    const dest = resolve(String(flags.save))
    mkdirSync(dest, { recursive: true })
    writeFileSync(join(dest, 'summary.json'), JSON.stringify(scrub(summary), null, 2) + '\n')
    // 结果目录顶层的 .json / .jsonl 都抄过去（去掉布局与凭据值）；bodies/（完整请求体）不抄
    for (const f of readdirSync(resultsDir)) {
      const p = join(resultsDir, f)
      if (!statSync(p).isFile()) continue
      if (f.endsWith('.json')) writeFileSync(join(dest, f), JSON.stringify(scrub(readJ(p)), null, 2) + '\n')
      else if (f.endsWith('.jsonl')) writeFileSync(join(dest, f), scrub(readFileSync(p, 'utf8')))
    }
    // 抄完再搜一遍：开发机的布局、夹具凭据的值都不该在里面
    const bad = []
    for (const f of readdirSync(dest)) {
      const text = readFileSync(join(dest, f), 'utf8')
      for (const [what, re] of [['home 目录', /\/home\//], ['/tmp', /\/tmp\//], ['DSH 目录', /~\/\.dsh|\/\.dsh\//]]) if (re.test(text)) bad.push(`${f}: ${what}`)
      for (const [what, needle] of [['夹具凭据值', credential.value], ['运行目录', runDir]]) if (text.includes(needle)) bad.push(`${f}: ${what}`)
    }
    if (bad.length) { console.error(`run.mjs: 证据里还有不该有的字样，删掉 ${dest} 再查：\n  ${bad.join('\n  ')}`); process.exit(65) }
  }
  process.exit(summary.verdict === 'holds' && left.length === 0 ? 0 : summary.verdict === 'does-not-hold' ? 2 : 1)
}

main().catch((e) => { console.error(e?.stack ?? e); process.exit(70) })
