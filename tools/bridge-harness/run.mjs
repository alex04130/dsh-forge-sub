#!/usr/bin/env node
// 整机台子的 runner（claude-bridge 方案 4.6、H1a；宿主机上跑）：本模块的副本 + 真 DSH + 真 Claude Code 二进制 + 回环上的假 Messages 上游，
// 全在接缝小样的 bwrap 沙箱里（只有回环、临时 DSH home、编的凭据）。真二进制由产品代码自己起；这里在宿主机上从不起它、不 import 两个 SDK。
//
//   node run.mjs <行.mjs> [<行.mjs> …] --seams <接缝小样目录> [--ports 3250-3259] [--port 3250] [--timeout 900] [--model claude-sonnet-5-5] [--account login|token]
//                [--dsh-env '<JSON>'] [--decoys] [--title-llm] [--bridge-off] [--only-login] [--bridge-config '<JSON>'] [--profile-patch '<JSON 数组>']
//                [--sdk-variant missing|mismatch] [--row-config '<JSON>'] [--label x] [--npm-cache <目录>] [--out <证据目录>] [--preflight-only] [--browser]
//
// 位置一律从参数或环境变量读，没有缺省：--seams 或 BRIDGE_HARNESS_SEAMS（接缝小样目录，用它的 lib/home.mjs）；运行目录的根是 SEAMS_SCRATCH_ROOT
// （接缝库读它，这里要求显式设了）；--npm-cache 或 BRIDGE_HARNESS_NPM_CACHE（npm ci 的缓存，可选，不给就放在运行目录里）。副本的来源是本文件所在的
// git 工作树（同 poc/kimi-pi/real/run-real.sh）。
//
// 一次运行：
//   1. 接缝库建运行目录；本模块的工作树（git 跟踪的与未忽略的新文件）复制进 <运行目录>/module，匿名 npm ci --omit=dev --ignore-scripts（照锁文件，
//      进沙箱之前；用户配置指空文件，不带任何登录），宿主机上读 package.json 核两个 SDK 是 0.3.332 与 1.32.2。
//   2. 夹具：系统 openssl 现签夹具 CA 与 api.anthropic.com 证书（SAN 含 *.claude.com，E0）；两个编的令牌；状态目录里预置两条 runtime-slot 记录
//      （登录型：槽目录里编的 .credentials.json，expiresAt 在将来；长期 token 型：引用名的值放在沙箱里 DSH 的进程环境里）。
//   3. 测试 profile：接缝库拼（探针插件 + link: 副本），bridge.claude.enabled 打开，会话标题的模型请求关掉（它会多起一个一次性的 CLI）。
//   4. 沙箱：接缝库的 bwrapArgs，再盖 /tmp、/run/user/<uid>、主人的 ~/.claude、~/.codex、~/.gemini、~/.config/anthropic、Claude Code 自己的四个目录、
//      ~/.local/bin、~/node_modules（空 tmpfs，只盖存在的）与 ~/.claude.json（/dev/null）；运行目录在磁盘上、可写地挂着。
//      DSH 进程的环境：接缝库的白名单 + HTTPS_PROXY（回环上的假上游）+ NODE_EXTRA_CA_CERTS（夹具 CA）+ 长期 token 的引用名（MB §3.0 的白名单
//      把前两个交给 CLI，产品接线一字不改）。--decoys 时再放一组编的诱饵（别家的 key、另一个槽的长期 token 引用名、一个无关的名字），
//      值每次现编：给第 6 行看盘点与读数的子进程拿不拿得到它们（S1）。
//   5. 同一个沙箱里先跑 lib/preflight.mjs（隔离证明 + 副本与两个 SDK 的解析），不成立就不起 DSH；成立才起 DSH 跑各行。
//   6. 收尾：停 DSH，查残留进程（环境里带运行目录的、工作目录或可执行文件在运行目录里的），接缝库给运行目录的启动令牌打码、写 summary.json；
//      --out 给了就把去掉布局与凭据值的小证据抄出去，抄完再搜一遍。
// 退出码：全部 holds、没有残留、打码做到了 → 0；有 does-not-hold → 2；not-run、残留、打码没做到、隔离不成立 → 1；证据里搜出不该有的 → 65；参数错 → 64。
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { userInfo } from 'node:os'
import { forbiddenIn, isRunProcess, makeScrubber, portWindow } from './lib/pure.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
/**
 * 缺省的端口窗口（不给 --ports 时；3260–3269 是核对的那一组的）：DSH 用 --port，假上游用下一个（在沙箱自己的网络命名空间里），另起的 DSH 往上用到窗口的尾。
 * --ports <头>-<尾> 换一个窗口（C1），要在接缝库的 PORT_RANGE 之内（lib/pure.mjs 的 portWindow）。
 */
const DEFAULT_PORTS = '3250-3259'
/** 主人 HOME 下要盖的目录（只盖存在的）：厂商的登录目录、Claude Code 自己的四个目录（纵深防御）、~/.local/bin 与 ~/node_modules（往上解析碰不到机器上的 SDK）。 */
const COVER_DIRS = ['.claude', '.codex', '.gemini', '.config/anthropic', '.cache/claude', '.cache/claude-cli-nodejs', '.local/state/claude', '.local/share/claude', '.local/bin', 'node_modules']
const COVER_FILES = ['.claude.json']
const PROFILE = 'harness'
const MODULE_PACKAGE = '@forge/subscription'
const WANTED = Object.freeze({ agentSdk: '0.3.332', mcpSdk: '1.32.2' })
/** --decoys 放进 DSH 进程环境的名字（S1，方案第 9 节补）：别家的 key、一个无关的名字；另一个槽的长期 token 引用名在运行时拼。 */
/**
 * --sdk-variant（第 21 行）：npm ci 之后在副本里造出「SDK 不在」（把 Agent SDK 的包目录挪到 node_modules 外面的旁边）或「版本不符」
 * （把副本里 Agent SDK 的 package.json 声明的 claudeCodeVersion 改成别的），只动运行目录里的副本。
 */
const SDK_VARIANTS = ['missing', 'mismatch']
/** 「版本不符」写进副本的那个 claudeCodeVersion。 */
const MISMATCH_VERSION = '2.1.0-h1-mismatch'
const DECOY_NAMES = ['KIMI_CODING_API_KEY', 'XAI_API_KEY', 'OPENCODE_API_KEY', 'DEEPSEEK_API_KEY', 'H1_UNRELATED_SETTING']

/** @param {string} msg @returns {never} */
const die = (msg) => { console.error('run.mjs：' + msg); process.exit(64) }
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms))

function parseArgs(argv) {
  /** @type {any} */
  const out = { rows: [], port: undefined, ports: DEFAULT_PORTS, timeoutSec: 900, model: 'claude-sonnet-5-5', account: 'login', dshEnv: {}, decoys: false, titleLlm: false, bridgeOff: false, onlyLogin: false, bridgeConfig: {}, profilePatch: [], sdkVariant: null, rowConfig: {}, preflightOnly: false, browser: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => { const v = argv[++i]; if (v === undefined) die(a + ' 要一个值'); return v }
    if (a === '--seams') out.seams = next()
    // 把一棵 Forge（@forge/core）的工作树也链进 profile，只读；接缝小样目录没另给时就用它的 seams/（d03-seam 要它）
    else if (a === '--forge') out.forge = resolve(next())
    else if (a === '--port') out.port = Number(next())
    else if (a === '--ports') out.ports = next()
    else if (a === '--timeout') out.timeoutSec = Number(next())
    else if (a === '--model') out.model = next()
    else if (a === '--account') out.account = next()
    else if (a === '--dsh-env') { try { out.dshEnv = JSON.parse(next()) } catch { die('--dsh-env 要一段 JSON 对象') } }
    else if (a === '--decoys') out.decoys = true
    else if (a === '--title-llm') out.titleLlm = true
    else if (a === '--bridge-off') out.bridgeOff = true
    else if (a === '--only-login') out.onlyLogin = true
    else if (a === '--bridge-config') { try { out.bridgeConfig = JSON.parse(next()) } catch { die('--bridge-config 要一段 JSON 对象') } }
    else if (a === '--profile-patch') { try { out.profilePatch = JSON.parse(next()) } catch { die('--profile-patch 要一段 JSON 数组') } if (!Array.isArray(out.profilePatch)) die('--profile-patch 要一段 JSON 数组') }
    else if (a === '--sdk-variant') { out.sdkVariant = next(); if (!SDK_VARIANTS.includes(out.sdkVariant)) die('--sdk-variant 只能是 ' + SDK_VARIANTS.join(' 或 ')) }
    else if (a === '--row-config') { try { out.rowConfig = JSON.parse(next()) } catch { die('--row-config 要一段 JSON 对象') } if (out.rowConfig === null || typeof out.rowConfig !== 'object' || Array.isArray(out.rowConfig)) die('--row-config 要一段 JSON 对象') }
    else if (a === '--label') out.label = next()
    else if (a === '--npm-cache') out.npmCache = next()
    else if (a === '--out') out.out = next()
    else if (a === '--preflight-only') out.preflightOnly = true
    // 把主人缓存里的无头浏览器只读挂回沙箱（同接缝小样 b2-browser-lib 的 BROWSER_SANDBOX；d03-panels 要它，UT4 收编）
    else if (a === '--browser') out.browser = true
    else if (a.startsWith('--')) die('不认识的参数：' + a)
    else out.rows.push(a)
  }
  return out
}

/** 现签夹具 CA 与 api.anthropic.com 的证书（SAN 含 Anthropic 一族与 *.claude.com，同 B/run.mjs）。 @param {string} dir */
function makeCa(dir) {
  mkdirSync(dir, { recursive: true })
  const ossl = (/** @type {string[]} */ ...args) => execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
  ossl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2',
    '-subj', '/CN=forge harness fixture CA (invented, loopback only)', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign')
  ossl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=api.anthropic.com')
  const sans = ['api.anthropic.com', '*.anthropic.com', 'anthropic.com', 'claude.ai', '*.claude.ai', 'claude.com', '*.claude.com']
  writeFileSync(join(dir, 'leaf.ext'), `subjectAltName=${sans.map((s) => `DNS:${s}`).join(',')}\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n`)
  ossl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'leaf.pem', '-days', '2', '-extfile', 'leaf.ext')
  return { ca: join(dir, 'ca.pem'), key: join(dir, 'leaf.key'), cert: join(dir, 'leaf.pem') }
}

/** 账号 id：同 core/ids.js 的 accountIdFor。 @param {string} provider @param {string} identity */
const accountIdFor = (provider, identity) => createHash('sha256').update(provider + ':' + identity).digest('hex').slice(0, 12)

/**
 * 两个假账号：状态目录里的 runtime-slot 记录与槽目录。登录型的槽里放编的 .credentials.json（expiresAt 在将来）与只有编造资料的 .claude.json
 * （同 B/lib/e1-common.mjs 的 writeLoginAccount）；长期 token 型的槽是空目录，引用名照面板登录时的写法。
 * @param {string} stateDir
 */
function writeAccounts(stateDir, onlyLogin = false) {
  const now = Date.now()
  const slots = { login: join(stateDir, 'accounts', 'claude', randomBytes(4).toString('hex')), token: join(stateDir, 'accounts', 'claude', randomBytes(4).toString('hex')) }
  const tokens = { login: 'sk-ant-oat01-h1fixture-login-' + randomBytes(18).toString('hex'), token: 'sk-ant-oat01-h1fixture-token-' + randomBytes(18).toString('hex') }
  for (const dir of Object.values(slots)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(slots.login, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
    accessToken: tokens.login, refreshToken: 'h1-invented-refresh-token-not-real-0000', expiresAt: now + 8 * 3600_000,
    scopes: ['user:inference', 'user:profile', 'user:sessions:claude_code'], subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x',
  } }), { mode: 0o600 })
  writeFileSync(join(slots.login, '.claude.json'), JSON.stringify({ numStartups: 3, hasCompletedOnboarding: true, oauthAccount: {
    accountUuid: '00000000-a1a1-4a1a-8a1a-000000000001', emailAddress: 'h1-fixture@example.invalid', organizationUuid: '00000000-a1a1-4a1a-8a1a-000000000002', organizationName: 'H1 Fixture Org (invented)', displayName: 'H1 Fixture',
  } }, null, 2))
  const tokenRef = 'FORGE_SUBSCRIPTION_CLAUDE_TOKEN_' + basename(slots.token).toUpperCase().replace(/[^A-Z0-9]/g, '_')
  const record = (/** @type {'login' | 'token'} */ kind, /** @type {string} */ label) => {
    const identity = 'slot:' + slots[kind]
    return {
      provider: 'claude', accountId: accountIdFor('claude', identity), identity, label, enabled: true, pinned: false, multiplier: 1,
      source: { kind: 'runtime-slot', slot: slots[kind], auth: kind === 'login' ? 'oauth' : 'token', managed: true, ...(kind === 'token' ? { tokenRef } : {}) },
      createdAt: now,
    }
  }
  const accounts = [record('login', 'H1 登录型'), record('token', 'H1 长期 token 型')]
  // --only-login：只登记登录型那一条（第 29 行看关着时不给唯一账号置顶，G5 只在只有一个启用账号时才置顶）
  writeFileSync(join(stateDir, 'accounts.json'), JSON.stringify({ version: 1, accounts: onlyLogin ? accounts.slice(0, 1) : accounts, removed: [], switches: [] }, null, 2) + '\n')
  return {
    tokenRef,
    accounts: {
      login: { accountId: accounts[0].accountId, token: tokens.login, slot: slots.login },
      token: { accountId: accounts[1].accountId, token: tokens.token, slot: slots.token, tokenRef },
    },
  }
}

/**
 * 和这次运行有关的进程（lib/pure.mjs 的 isRunProcess）：环境里带运行目录、工作目录或可执行文件在运行目录里，或命令行带运行目录且在沙箱的 PID 命名空间里。
 * 宿主机上只是命令行提到运行目录的（别人的 shell）不算，收尾不杀它。只读本用户自己的进程。
 * @param {string} runDir
 */
function processesOfRun(runDir) {
  const found = []
  let ownPidNs = null
  try { ownPidNs = readlinkSync('/proc/self/ns/pid') } catch { /* 读不到就只认环境、目录与可执行文件 */ }
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue
    let cmd = ''
    let cwd = ''
    let exe = ''
    let environ = ''
    let pidNs = null
    try { cmd = readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ').trim() } catch { continue }
    try { cwd = readlinkSync(`/proc/${name}/cwd`) } catch { /* 别人的 */ }
    try { exe = readlinkSync(`/proc/${name}/exe`) } catch { /* 别人的 */ }
    try { environ = readFileSync(`/proc/${name}/environ`, 'utf8') } catch { /* 别人的 */ }
    try { pidNs = readlinkSync(`/proc/${name}/ns/pid`) } catch { /* 别人的 */ }
    if (isRunProcess({ environ, cmd, cwd, exe, pidNs }, runDir, ownPidNs)) {
      found.push({ pid: Number(name), cmd: cmd.slice(0, 200), cwdInRun: cwd.startsWith(runDir), exeInRun: exe.startsWith(runDir) })
    }
  }
  return found
}

function descendants(/** @type {number} */ rootPid) {
  const table = new Map()
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8')
      table.set(Number(entry), { ppid: Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]), cmdline: readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').filter(Boolean) })
    } catch { /* 刚退出 */ }
  }
  const out = []
  const queue = [rootPid]
  while (queue.length > 0) {
    const pid = queue.shift()
    for (const [child, info] of table) if (info.ppid === pid) { out.push({ pid: child, ...info }); queue.push(child) }
  }
  return out
}

/** 本模块的工作树复制进 dest（git 跟踪的与未忽略的新文件；证据目录不抄）。回提交与有没有没提交的改动。 @param {string} repo @param {string} dest */
function copyModule(repo, dest) {
  const files = execFileSync('git', ['-C', repo, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean)
    .filter((f) => !f.startsWith('tools/bridge-harness/evidence/') && existsSync(join(repo, f)))
  for (const f of files) {
    mkdirSync(dirname(join(dest, f)), { recursive: true })
    copyFileSync(join(repo, f), join(dest, f))
  }
  const commit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const dirty = execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }).split('\n').filter(Boolean).length
  return { commit, dirtyFiles: dirty, files: files.length }
}

/** 匿名 npm ci：只按锁文件装运行时依赖，不跑安装脚本；用户与全局配置都指一份空文件（不带任何登录）。 @param {string} copy @param {string} runDir @param {string} cache */
function npmCi(copy, runDir, cache) {
  const npmHome = join(runDir, 'npm-home')
  mkdirSync(npmHome, { recursive: true })
  mkdirSync(cache, { recursive: true })
  const empty = join(npmHome, 'npmrc-user-empty')
  const emptyGlobal = join(npmHome, 'npmrc-global-empty')
  writeFileSync(empty, '')
  writeFileSync(emptyGlobal, '')
  const env = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: npmHome, TMPDIR: join(runDir, 'tmp'), LANG: 'C.UTF-8',
    npm_config_cache: cache, npm_config_userconfig: empty, npm_config_globalconfig: emptyGlobal, npm_config_registry: 'https://registry.npmjs.org/',
    npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false',
  }
  const r = spawnSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: copy, env, encoding: 'utf8', timeout: 900_000 })
  writeFileSync(join(runDir, 'logs', 'npm-ci.log'), String(r.stdout) + String(r.stderr))
  if (r.status !== 0) throw new Error('npm ci 失败（见 logs/npm-ci.log）：' + String(r.status))
  const version = (/** @type {string} */ name) => { try { return JSON.parse(readFileSync(join(copy, 'node_modules', ...name.split('/'), 'package.json'), 'utf8')).version } catch { return null } }
  return { agentSdk: version('@anthropic-ai/claude-agent-sdk'), platform: version(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`), mcpSdk: version('@modelcontextprotocol/sdk') }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.rows.length === 0 && !opts.preflightOnly) die('要给至少一个行文件（rows/r1-tools.mjs 一类），或 --preflight-only')
  const seamsDir = opts.seams ?? (opts.forge === undefined ? undefined : join(opts.forge, 'seams')) ?? process.env.BRIDGE_HARNESS_SEAMS ?? die('没给接缝小样目录：--seams 或 BRIDGE_HARNESS_SEAMS')
  if (typeof process.env.SEAMS_SCRATCH_ROOT !== 'string' || process.env.SEAMS_SCRATCH_ROOT === '') die('要设 SEAMS_SCRATCH_ROOT（运行目录的根，放在磁盘上）')
  if (!['login', 'token'].includes(opts.account)) die('--account 只能是 login 或 token')
  for (const k of Object.keys(opts.dshEnv)) if (!/^CLAUDE_[A-Z0-9_]+$/.test(k)) die('--dsh-env 只收 CLAUDE_ 开头的变量（给第 2 行看白名单）：' + k)
  const rows = opts.rows.map((/** @type {string} */ r) => (isAbsolute(r) ? r : resolve(process.cwd(), r)))
  for (const r of rows) if (!existsSync(r)) die('行文件不存在：' + r)
  const bwrapCheck = spawnSync('bwrap', ['--dev-bind', '/', '/', '--unshare-net', '--unshare-pid', 'true'])
  if (bwrapCheck.status !== 0) die('bwrap 起不来（没有它就没有网络隔离，不跑）')

  const seams = await import(pathToFileURL(join(resolve(seamsDir), 'lib', 'home.mjs')).href)
  const { makeRunDir, createProfile, dshEnv, bwrapArgs, dshArgs, finishRun, DSH_BIN, OWNER_HOME, OWNER_DSH_HOME, SCRATCH_ROOT, PORT_RANGE } = seams
  // 端口窗口：缺省 3250-3259；--port 不给就是窗口的头
  if (opts.port === undefined) opts.port = Number(String(opts.ports).split('-')[0])
  const ports = portWindow(opts.ports, opts.port, PORT_RANGE ?? { first: 3200, last: 3299 })
  if (typeof ports === 'string') die(ports)
  const repo = execFileSync('git', ['-C', HERE, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  if (repo === OWNER_DSH_HOME || repo.startsWith(OWNER_DSH_HOME + '/')) die('副本的来源不能是主人 DSH 目录下的仓库（那是主人日常 DSH 在用的那一份）')

  const label = String(opts.label ?? (opts.preflightOnly ? 'h1-preflight' : rows.map((r) => basename(r).replace(/\.m?js$/, '')).join('_') + '-' + opts.model)).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60)
  const layout = makeRunDir(label)
  const runDir = layout.runDir
  const marker = join(runDir, '.start-marker')
  closeSync(openSync(marker, 'w'))
  utimesSync(marker, new Date(Date.now() - 2000), new Date(Date.now() - 2000))
  console.log(`运行目录：${runDir}`)

  // 1. 副本与 npm ci
  const copyDir = join(runDir, 'module')
  const copied = copyModule(repo, copyDir)
  const installed = npmCi(copyDir, runDir, resolve(opts.npmCache ?? process.env.BRIDGE_HARNESS_NPM_CACHE ?? join(runDir, 'tmp', 'npm-cache')))
  console.log(`副本：${copied.files} 个文件，提交 ${copied.commit.slice(0, 12)}${copied.dirtyFiles > 0 ? `（加上 ${copied.dirtyFiles} 处没提交的改动）` : ''}；装上 Agent SDK ${installed.agentSdk}、平台包 ${installed.platform}、MCP SDK ${installed.mcpSdk}`)
  if (installed.agentSdk !== WANTED.agentSdk || installed.platform !== WANTED.agentSdk || installed.mcpSdk !== WANTED.mcpSdk) die('副本里装上的版本不对：' + JSON.stringify(installed))
  if (opts.sdkVariant === 'missing') renameSync(join(copyDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk'), join(copyDir, 'h1-hidden-agent-sdk'))
  if (opts.sdkVariant === 'mismatch') {
    const file = join(copyDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json')
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), claudeCodeVersion: MISMATCH_VERSION }, null, 2) + '\n')
  }
  if (opts.sdkVariant !== null) console.log(`副本里造出 SDK ${opts.sdkVariant === 'missing' ? '不在' : '版本不符（claudeCodeVersion ' + MISMATCH_VERSION + '）'}`)

  // 2. 夹具
  const tls = makeCa(join(runDir, 'ca'))
  const stateDir = join(layout.home, 'state', 'forge-subscription')
  mkdirSync(stateDir, { recursive: true })
  const fixtures = writeAccounts(stateDir, opts.onlyLogin)
  // 诱饵：值现编（不是令牌的样子），名字进配置给行看，值只进 DSH 的环境与证据的打码表
  const otherRef = 'FORGE_SUBSCRIPTION_CLAUDE_TOKEN_' + randomBytes(4).toString('hex').toUpperCase()
  /** @type {Record<string, string>} */
  const decoys = opts.decoys ? Object.fromEntries([...DECOY_NAMES, otherRef].map((name) => [name, 'h1-decoy-' + randomBytes(12).toString('hex')])) : {}

  // 3. profile
  createProfile(layout.home, PROFILE, {
    links: [{ name: MODULE_PACKAGE, path: copyDir }, ...(opts.forge === undefined ? [] : [{ name: '@forge/core', path: opts.forge, bundle: true }])],
    patch: [
      // --bridge-off：照缺省不写 bridge 段（第 29 行看关着加载）
      // --bridge-config：并进 bridge.claude 的别的键（窗口、闲置与挂起时限、进程上限；各行要短的时限）
      ...(opts.bridgeOff ? [] : [{ id: 'forge-subscription', config: { bridge: { claude: { ...opts.bridgeConfig, enabled: true } } } }]),
      // --title-llm：留着会话标题的模型请求（第 19 行看它起一次性进程）
      ...(opts.titleLlm ? [] : [{ id: 'session-title-llm', disabled: true }]),
      // --profile-patch：再追加的补丁行（第 11 行去掉 spill-policy：[{"id":"spill-policy","disabled":true}]）
      ...opts.profilePatch,
    ],
  })

  // 4. 沙箱与环境
  const uid = process.getuid?.() ?? userInfo().uid
  const wanted = [
    ...COVER_DIRS.map((rel) => ({ label: `~/${rel}`, path: join(OWNER_HOME, rel), kind: 'dir' })),
    ...COVER_FILES.map((rel) => ({ label: `~/${rel}`, path: join(OWNER_HOME, rel), kind: 'file' })),
    { label: '/run/user/<uid>', path: `/run/user/${uid}`, kind: 'dir' },
  ]
  // 只看在不在、是目录还是文件，不读内容
  const covers = wanted.filter((c) => existsSync(c.path) && (c.kind === 'dir' ? statSync(c.path).isDirectory() : statSync(c.path).isFile()))
  const coversSkipped = wanted.filter((c) => !covers.includes(c)).map((c) => c.label)
  const upstreamPort = opts.port + 1
  const configFile = join(runDir, 'harness-config.json')
  const t0 = Date.now()
  const harnessConfig = {
    runDir, copyDir, resultsDir: layout.results, ownerHome: OWNER_HOME, ownerDshHome: OWNER_DSH_HOME, port: opts.port, ports, upstreamPort, model: opts.model, account: opts.account,
    tls, covers, accounts: fixtures.accounts, extraDshEnv: opts.dshEnv, decoys: Object.keys(decoys), t0, copied, installed, titleLlm: opts.titleLlm, bridgeOff: opts.bridgeOff, onlyLogin: opts.onlyLogin, bridgeConfig: opts.bridgeConfig,
    profilePatch: opts.profilePatch, sdkVariant: opts.sdkVariant, mismatchVersion: MISMATCH_VERSION,
    // --row-config：只给行自己读的参数（H2 压力行的次数、工人数、只跑哪几段），不进 profile
    rowConfig: opts.rowConfig,
    // C2：行在 DSH 里像接缝库的 startProcess 那样另起 DSH（伪终端上），要同一个 DSH 可执行文件与 dshArgs
    seamsDir: resolve(seamsDir),
    forgeDir: opts.forge ?? null,
  }
  writeFileSync(configFile, JSON.stringify(harnessConfig, null, 2) + '\n')
  const env = dshEnv(layout, {
    ...opts.dshEnv,
    ...decoys,
    HTTPS_PROXY: `http://127.0.0.1:${upstreamPort}`,
    NODE_EXTRA_CA_CERTS: tls.ca,
    [fixtures.tokenRef]: fixtures.accounts.token.token,
    HARNESS_CONFIG: configFile,
    SEAMS_PROCESS_LABEL: 'main',
    SEAMS_RESULTS_DIR: layout.results,
    SEAMS_EXPERIMENTS: rows.map((r) => join(copyDir, 'tools', 'bridge-harness', 'rows', basename(r))).join('\n'),
    SEAMS_EXIT_WHEN_DONE: '1',
  })
  const shots = join(OWNER_HOME, '.cache', 'forge-panel-shots')
  if (opts.browser && !existsSync(shots)) die('--browser：没有 ' + shots)
  const sandbox = { tmpfs: ['/tmp', ...covers.filter((c) => c.kind === 'dir').map((c) => c.path)], files: covers.filter((c) => c.kind === 'file').map((c) => c.path), ...(opts.browser ? { roBind: [shots] } : {}) }
  const preflightScript = join(copyDir, 'tools', 'bridge-harness', 'lib', 'preflight.mjs')
  // 同一个沙箱里先证隔离，成立才 exec DSH（--preflight-only 时只证隔离）
  const inner = opts.preflightOnly
    ? [process.execPath, preflightScript]
    : ['/bin/sh', '-c', 'node="$1"; script="$2"; shift 2; "$node" "$script" || exit 97; exec "$@"', 'sh', process.execPath, preflightScript, DSH_BIN, ...dshArgs(PROFILE, opts.port)]
  const argv = [...bwrapArgs(layout, sandbox), '--', ...inner]
  writeFileSync(join(runDir, 'command.json'), JSON.stringify({ argv: ['bwrap', ...argv], envNames: Object.keys(env).sort(), covers, coversSkipped, runner: process.argv.slice(2) }, null, 2) + '\n')

  // 5. 起
  const logFile = join(layout.logs, 'dsh.log')
  const out = openSync(logFile, 'a')
  const child = spawn('bwrap', argv, { env, stdio: ['ignore', out, out], detached: true })
  /** @type {{ code: number | null, signal: string | null, afterMs: number } | null} */
  let exited = null
  const exitPromise = new Promise((r) => child.on('exit', (code, signal) => { exited = { code, signal, afterMs: Date.now() - t0 }; r(exited) }))
  const onSignal = () => { try { process.kill(-(/** @type {number} */ (child.pid)), 'SIGKILL') } catch { /* 已退 */ } process.exit(130) }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  const doneFile = join(layout.results, 'done.json')
  const deadline = t0 + opts.timeoutSec * 1000
  let stopReason = 'exited-by-itself'
  while (exited === null && !existsSync(doneFile) && Date.now() < deadline) await sleep(250)
  if (existsSync(doneFile) && exited === null) {
    await Promise.race([exitPromise, sleep(30_000)])
    if (exited === null) stopReason = 'sigterm-after-done'
  } else if (exited === null) stopReason = 'timeout'
  if (exited === null) {
    for (const p of descendants(/** @type {number} */ (child.pid)).filter((p) => p.cmdline.some((a) => a.endsWith('/dsh')))) { try { process.kill(p.pid, 'SIGTERM') } catch { /* 已退 */ } }
    await Promise.race([exitPromise, sleep(15_000)])
    if (exited === null) {
      stopReason += '+sigkill'
      try { process.kill(-(/** @type {number} */ (child.pid)), 'SIGKILL') } catch { /* 已退 */ }
      await Promise.race([exitPromise, sleep(5_000)])
    }
  }
  await sleep(500)
  const leftovers = processesOfRun(runDir)
  for (const p of leftovers) { try { process.kill(p.pid, 'SIGKILL') } catch { /* 已退 */ } }
  const leftoversAfterKill = leftovers.length > 0 ? (await sleep(500), processesOfRun(runDir)) : []

  // 6. 收尾
  const preflight = existsSync(join(layout.results, 'preflight.json')) ? JSON.parse(readFileSync(join(layout.results, 'preflight.json'), 'utf8')) : null
  const owner = { changed: [], repoChanges: { paths: [] }, note: '本台子不查主人 DSH 目录的改动时刻（沙箱里它是空 tmpfs，写不到）' }
  const finished = opts.preflightOnly
    ? { lines: [], code: preflight?.ok === true && leftovers.length === 0 ? 0 : 1 }
    : finishRun({ layout, port: opts.port, experiments: rows, command: `node run.mjs ${process.argv.slice(2).join(' ')}`, t0, stopReason, exited, leftovers, leftoversAfterKill, owner })
  for (const line of finished.lines) console.log(line)
  const harnessSummary = {
    label, model: opts.model, account: opts.account, dshEnvNames: Object.keys(opts.dshEnv), decoyNames: Object.keys(decoys), titleLlm: opts.titleLlm, bridgeOff: opts.bridgeOff, onlyLogin: opts.onlyLogin, bridgeConfig: opts.bridgeConfig, profilePatch: opts.profilePatch, sdkVariant: opts.sdkVariant, rowConfig: opts.rowConfig, port: opts.port, ports, upstreamPort,
    copy: { commit: copied.commit, dirtyFiles: copied.dirtyFiles, files: copied.files }, installed,
    covers: covers.map((c) => `${c.label} (${c.kind})`), coversSkipped,
    preflight: preflight === null ? null : { ok: preflight.ok, passed: preflight.checks.filter((/** @type {any} */ c) => c.ok).length, total: preflight.checks.length },
    stop: { reason: stopReason, exit: exited, ms: Date.now() - t0 }, leftovers, leftoversAfterKill,
  }
  writeFileSync(join(runDir, 'harness-summary.json'), JSON.stringify(harnessSummary, null, 2) + '\n')
  console.log(`隔离证明：${preflight === null ? '没有结果' : `${harnessSummary.preflight?.passed}/${harnessSummary.preflight?.total}${preflight.ok ? '' : '（不成立，DSH 没起）'}`}`)
  for (const c of preflight?.checks ?? []) if (!c.ok) console.log('   FAIL ' + c.name + ' ' + JSON.stringify(c.details))
  console.log(`残留进程：${leftovers.length === 0 ? '无' : JSON.stringify(leftovers)}`)
  let code = preflight?.ok === true ? finished.code : 1
  if (leftovers.length > 0 && code === 0) code = 1

  if (opts.out !== undefined) {
    const scrub = makeScrubber([
      // 接缝小样目录在主人的 DSH 目录下：行抛错时的调用栈带着它（H1b 第 9 行第一次跑时证据搜查因此退出 65）
      [runDir, '<run>'], [copyDir, '<copy>'], [SCRATCH_ROOT, '<scratch>'], [repo, '<repo>'], [resolve(seamsDir), '<seams>'], ...(opts.forge === undefined ? [] : [/** @type {[string, string]} */ ([opts.forge, '<forge>'])]), [OWNER_HOME, '<home>'],
      // C2：SEAMS_DSH_BIN 选了另装的 DSH 时，接缝库的自检把它的入口与包目录写进结果（<安装前缀>/bin/dsh、<安装前缀>/lib/node_modules/…）
      ...(typeof process.env.SEAMS_DSH_BIN === 'string' && process.env.SEAMS_DSH_BIN !== '' ? [/** @type {[string, string]} */ ([dirname(dirname(resolve(process.env.SEAMS_DSH_BIN))), '<dsh-prefix>'])] : []),
      [fixtures.accounts.login.token, '<fixture-login-token>'], [fixtures.accounts.token.token, '<fixture-long-token>'],
      ...Object.values(decoys).map((value) => /** @type {[string, string]} */ ([value, '<decoy-value>'])),
    ])
    const dest = join(resolve(opts.out), basename(runDir).replace(/-\d+$/, ''))
    mkdirSync(dest, { recursive: true })
    const put = (/** @type {string} */ name, /** @type {unknown} */ data) => { mkdirSync(dirname(join(dest, name)), { recursive: true }); writeFileSync(join(dest, name), JSON.stringify(scrub(data), null, 2) + '\n') }
    put('harness-summary.json', harnessSummary)
    if (preflight !== null) put('preflight.json', preflight)
    const readJ = (/** @type {string} */ p) => JSON.parse(readFileSync(p, 'utf8'))
    for (const r of rows) {
      const id = basename(r).replace(/\.m?js$/, '')
      const result = readdirSync(layout.results).find((f) => f.endsWith('.json') && f.startsWith(id))
      if (result !== undefined) { const j = readJ(join(layout.results, result)); delete j.fakeRequests; put(result, j) }
    }
    for (const dir of readdirSync(layout.results)) {
      const p = join(layout.results, dir)
      if (!statSync(p).isDirectory() || dir === 'bodies') continue
      for (const f of readdirSync(p)) if (f.endsWith('.json')) put(join(dir, f), readJ(join(p, f)))
    }
    if (existsSync(join(layout.results, 'upstream.jsonl'))) {
      const lines = readFileSync(join(layout.results, 'upstream.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => scrub(JSON.parse(l)))
      writeFileSync(join(dest, 'upstream.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
    }
    // 抄完再搜一遍：开发机的布局、用户名、夹具令牌、运行目录、邮箱、地址里的令牌都不该在里面
    const bad = []
    const needles = /** @type {Array<[string, string]>} */ ([
      ['夹具令牌（登录型）', fixtures.accounts.login.token], ['夹具令牌（长期 token 型）', fixtures.accounts.token.token], ['运行目录', runDir], ['用户名', userInfo().username],
      ...Object.values(decoys).map((value) => /** @type {[string, string]} */ (['诱饵的值', value])),
    ])
    const walk = (/** @type {string} */ dir) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f)
        if (statSync(p).isDirectory()) walk(p)
        else for (const what of forbiddenIn(readFileSync(p, 'utf8'), needles)) bad.push(`${p.slice(dest.length + 1)}：${what}`)
      }
    }
    walk(dest)
    if (bad.length > 0) { console.error(`run.mjs：证据里还有不该有的东西，删掉 ${dest} 再查：\n  ${bad.join('\n  ')}`); process.exit(65) }
    console.log(`证据：${dest}`)
  }
  process.exit(code)
}

main().catch((error) => { console.error('run.mjs 出错：', error?.stack ?? error); process.exit(1) })
