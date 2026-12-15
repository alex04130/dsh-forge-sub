// 隔离证明（claude-bridge 方案 4.6，照 poc/claude-bridge/lib/preflight.mjs）：run.mjs 在同一个 bwrap 沙箱里、起 DSH 之前跑这个脚本，
// 有一条不成立就以 97 退出，DSH 不起、真二进制不起。结果写进 results/preflight.json。
//   - 只有 lo、没有路由之后才去连一个公网地址（连不上），解析不了 api.anthropic.com；
//   - 各遮盖（主人的厂商目录、Claude Code 自己的四个目录、~/node_modules、~/.local/bin、/run/user/<uid>）是空 tmpfs，~/.claude.json 是 /dev/null，
//     主人的 DSH 目录与 /tmp 是 tmpfs；HOME、TMPDIR 在运行目录里；
//   - 环境里厂商与代理一类的变量只有产品接线要的两样（HTTPS_PROXY 指回环、NODE_EXTRA_CA_CERTS 指运行目录里的夹具 CA），没有 ANTHROPIC_*；
//     CLAUDE_* 只有 run.mjs 明说放进来的（--dsh-env，给第 2 行看白名单挡不挡它）；
//   - 另加一条（H1a）：沙箱里看得见副本，从副本解析到的是副本里的 Agent SDK 0.3.332（连同它的平台二进制包）与 @modelcontextprotocol/sdk 1.32.2。
// 只看接口表、路由表、挂载表与 package.json；遮盖的目录先由挂载表确认是 tmpfs 才列它（列的是空 tmpfs）。不 import 两个 SDK、不起进程。
import { readFileSync, readdirSync, statSync, existsSync, writeFileSync } from 'node:fs'
import { findPackageJSON } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import net from 'node:net'
import dns from 'node:dns/promises'

const PUBLIC_PROBE = { host: '1.1.1.1', port: 443 }
const DNS_PROBE = 'api.anthropic.com'
/** 副本要解析到的版本（package.json 的 optionalDependencies 钉的，G25 的 CLI 是 SDK 自带的 2.1.332）。 */
export const WANTED = Object.freeze({ agentSdk: '0.3.332', mcpSdk: '1.32.2', claudeCode: '2.1.332' })

function mounts() {
  return readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n').map((line) => {
    const [left, right] = line.split(' - ')
    const f = String(left).split(' ')
    return { mountPoint: String(f[4]).replace(/\\040/g, ' '), fstype: String(right).split(' ')[0] }
  })
}

function connectProbe() {
  return new Promise((resolve) => {
    const s = net.connect({ ...PUBLIC_PROBE, timeout: 3000 })
    const done = (/** @type {any} */ r) => { s.destroy(); resolve(r) }
    s.once('connect', () => done({ connected: true }))
    s.once('timeout', () => done({ connected: false, error: 'timeout' }))
    s.once('error', (e) => done({ connected: false, error: /** @type {any} */ (e).code ?? String(e.message) }))
  })
}

/** @param {string} spec @param {string} from */
function resolvePackage(spec, from) {
  try {
    const file = findPackageJSON(spec, pathToFileURL(from))
    if (file === undefined) return { error: 'not-found' }
    const pkg = JSON.parse(readFileSync(file, 'utf8'))
    return { dir: dirname(file), name: pkg.name, version: pkg.version, claudeCodeVersion: pkg.claudeCodeVersion ?? null }
  } catch (error) {
    return { error: String(/** @type {any} */ (error)?.code ?? /** @type {any} */ (error)?.message ?? error) }
  }
}

/**
 * @param {any} c run.mjs 写的配置
 */
export async function preflight(c) {
  /** @type {Array<{ name: string, ok: boolean, details: any }>} */
  const checks = []
  const check = (/** @type {string} */ name, /** @type {unknown} */ ok, /** @type {any} */ details) => { checks.push({ name, ok: Boolean(ok), details }); return Boolean(ok) }
  const rel = (/** @type {string | undefined} */ p) => (typeof p === 'string' ? p.split(c.runDir).join('<run>') : p)

  const ifaces = readFileSync('/proc/net/dev', 'utf8').trim().split('\n').slice(2).map((l) => String(l.split(':')[0]).trim())
  const onlyLo = check('网络接口只有 lo', ifaces.length === 1 && ifaces[0] === 'lo', { interfaces: ifaces })
  const v4 = readFileSync('/proc/net/route', 'utf8').trim().split('\n').slice(1).filter(Boolean)
  /** @type {string[]} */
  let v6 = []
  try { v6 = readFileSync('/proc/net/ipv6_route', 'utf8').trim().split('\n').filter(Boolean).filter((l) => !/\slo$/.test(l.trim())) } catch { /* 没有 IPv6 */ }
  const noRoute = check('没有经 lo 以外的路由（IPv4 主表为空，IPv6 只有 lo）', v4.length === 0 && v6.length === 0, { ipv4Routes: v4.length, ipv6NonLoRoutes: v6.length })
  if (onlyLo && noRoute) {
    const r = /** @type {any} */ (await connectProbe())
    check(`连不上公网地址 ${PUBLIC_PROBE.host}:${PUBLIC_PROBE.port}`, !r.connected, r)
    let dnsResult
    try { dnsResult = { resolved: true, addresses: (await dns.lookup(DNS_PROBE, { all: true })).map((a) => a.address) } } catch (e) { dnsResult = { resolved: false, error: /** @type {any} */ (e).code ?? String(/** @type {any} */ (e).message) } }
    check(`解析不了 ${DNS_PROBE}`, !dnsResult.resolved, dnsResult)
  } else {
    check('有 lo 以外的接口或路由：不去连公网，直接判不成立', false, {})
  }

  const table = mounts()
  const at = (/** @type {string} */ p) => table.filter((m) => m.mountPoint === p).at(-1)
  for (const cover of c.covers) {
    const m = at(cover.path)
    if (cover.kind === 'dir') {
      const isTmpfs = m?.fstype === 'tmpfs'
      const entries = isTmpfs ? readdirSync(cover.path) : null
      check(`${cover.label} 被空 tmpfs 盖住`, isTmpfs && entries !== null && entries.length === 0, { fstype: m?.fstype ?? null, entries: entries?.length ?? null })
    } else {
      /** @type {import('node:fs').Stats | null} */
      let st = null
      try { st = statSync(cover.path) } catch { /* 看不见也算盖住 */ }
      check(`${cover.label} 被 /dev/null 盖住`, m !== undefined && st?.isCharacterDevice() === true && st.size === 0, { fstype: m?.fstype ?? null, charDevice: st?.isCharacterDevice() ?? null })
    }
  }
  check('主人的 DSH 目录被 tmpfs 盖住（接缝库的遮盖）', at(c.ownerDshHome)?.fstype === 'tmpfs', { fstype: at(c.ownerDshHome)?.fstype ?? null })
  check('/tmp 是沙箱自己的 tmpfs', at('/tmp')?.fstype === 'tmpfs', { fstype: at('/tmp')?.fstype ?? null })
  check('运行目录可写地挂着、不是 tmpfs', at(c.runDir) !== undefined && at(c.runDir)?.fstype !== 'tmpfs', { fstype: at(c.runDir)?.fstype ?? null })
  const home = process.env.HOME
  check('HOME 在运行目录里、不是主人的 HOME', typeof home === 'string' && home !== c.ownerHome && home.startsWith(c.runDir + '/'), { home: rel(home) })
  check('TMPDIR 在运行目录里', process.env.TMPDIR?.startsWith(c.runDir + '/'), { tmpdir: rel(process.env.TMPDIR) })
  const vendor = Object.keys(process.env).filter((k) => /^(ANTHROPIC|CLAUDE|OPENAI|CODEX|GEMINI|GOOGLE|HTTPS?_PROXY|NO_PROXY|ALL_PROXY|NODE_EXTRA_CA)/i.test(k)).sort()
  const allowed = ['HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS', ...Object.keys(c.extraDshEnv ?? {}).filter((k) => /^CLAUDE_/.test(k))].sort()
  check('环境里厂商与代理一类的变量只有 HTTPS_PROXY 与 NODE_EXTRA_CA_CERTS（加上 run.mjs 明说放进来的 CLAUDE_*），没有 ANTHROPIC_*',
    JSON.stringify(vendor) === JSON.stringify(allowed), { names: vendor, allowed })
  check('HTTPS_PROXY 指沙箱回环上的假上游', process.env.HTTPS_PROXY === `http://127.0.0.1:${c.upstreamPort}`, { value: process.env.HTTPS_PROXY ?? null })
  check('NODE_EXTRA_CA_CERTS 是运行目录里的夹具 CA', process.env.NODE_EXTRA_CA_CERTS === c.tls.ca && existsSync(c.tls.ca), { value: rel(process.env.NODE_EXTRA_CA_CERTS) })

  // H1a 另加的一条：副本看得见，从副本解析到副本里的两个 SDK 与平台二进制
  const plugin = join(c.copyDir, 'plugin.js')
  let copyPkg = null
  try { copyPkg = JSON.parse(readFileSync(join(c.copyDir, 'package.json'), 'utf8')) } catch { /* 看不见 */ }
  check('沙箱里看得见副本（plugin.js 在、package.json 是 @forge/subscription）', existsSync(plugin) && copyPkg?.name === '@forge/subscription', { copy: '<copy>', name: copyPkg?.name ?? null })
  const agent = resolvePackage('@anthropic-ai/claude-agent-sdk', plugin)
  const mcp = resolvePackage('@modelcontextprotocol/sdk', plugin)
  const platform = agent.dir === undefined ? { error: 'agent-sdk-not-resolved' } : resolvePackage(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`, join(agent.dir, 'sdk.mjs'))
  const inCopy = (/** @type {any} */ r) => typeof r.dir === 'string' && r.dir.startsWith(join(c.copyDir, 'node_modules') + '/')
  const shown = (/** @type {any} */ r) => ({ ...r, dir: typeof r.dir === 'string' ? r.dir.split(c.copyDir).join('<copy>') : undefined })
  // run.mjs --sdk-variant（第 21 行）：副本里故意造出「SDK 不在」或「版本不符」，这一条照造出来的样子核
  if (c.sdkVariant === 'missing') {
    check('（--sdk-variant missing）从副本解析不到 @anthropic-ai/claude-agent-sdk（往上也解析不到）', agent.dir === undefined, shown(agent))
  } else {
    const claudeCode = c.sdkVariant === 'mismatch' ? c.mismatchVersion : WANTED.claudeCode
    check(`从副本解析 @anthropic-ai/claude-agent-sdk：落在副本的 node_modules 里，版本 ${WANTED.agentSdk}，声明的 Claude Code ${claudeCode}${c.sdkVariant === 'mismatch' ? '（--sdk-variant mismatch）' : ''}`,
      inCopy(agent) && agent.version === WANTED.agentSdk && agent.claudeCodeVersion === claudeCode, shown(agent))
  }
  check(`从副本解析 @modelcontextprotocol/sdk：落在副本的 node_modules 里，版本 ${WANTED.mcpSdk}`, inCopy(mcp) && mcp.version === WANTED.mcpSdk, shown(mcp))
  if (c.sdkVariant !== 'missing') {
    const binary = typeof platform.dir === 'string' ? join(platform.dir, 'claude') : null
    check(`SDK 自带的平台二进制包从副本解析、版本 ${WANTED.agentSdk}、claude 在`, inCopy(platform) && platform.version === WANTED.agentSdk && binary !== null && existsSync(binary),
      { ...shown(platform), binaryBytes: binary !== null && existsSync(binary) ? statSync(binary).size : null })
  }
  return { ok: checks.every((x) => x.ok), checks }
}

// 当脚本跑（run.mjs 在沙箱里以 node <本文件> 起）：读 HARNESS_CONFIG，写 preflight.json，不成立就 97。
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const c = JSON.parse(readFileSync(String(process.env.HARNESS_CONFIG), 'utf8'))
  const result = await preflight(c)
  writeFileSync(join(c.resultsDir, 'preflight.json'), JSON.stringify(result, null, 2) + '\n')
  for (const x of result.checks) process.stdout.write(`preflight ${x.ok ? 'ok  ' : 'FAIL'} ${x.name}\n`)
  process.exit(result.ok ? 0 : 97)
}
