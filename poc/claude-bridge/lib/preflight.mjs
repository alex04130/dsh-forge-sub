// 起二进制之前，在同一个沙箱里证明：出不了网，主人的厂商目录看不见，HOME 不是主人的。
// 只看接口表、路由表、挂载表；确认只有 lo、没有路由之后才去连一个公网地址（那时这个连接出不了这台机器）。
// 遮盖的目录先由挂载表确认是 tmpfs，才列它（列的是空 tmpfs，不是主人的目录）。
import { readFileSync, readdirSync, statSync } from 'node:fs'
import net from 'node:net'
import dns from 'node:dns/promises'

const PUBLIC_PROBE = { host: '1.1.1.1', port: 443 }
const DNS_PROBE = 'api.anthropic.com'

function mounts() {
  // mountinfo：第 5 列是挂载点，' - ' 之后第 1 列是文件系统类型；挂载点里的空格写成 \040。
  return readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n').map((line) => {
    const [left, right] = line.split(' - ')
    const f = left.split(' ')
    return { mountPoint: f[4].replace(/\\040/g, ' '), fstype: right.split(' ')[0] }
  })
}

function connectProbe() {
  return new Promise((resolve) => {
    const s = net.connect({ ...PUBLIC_PROBE, timeout: 3000 })
    const done = (r) => { s.destroy(); resolve(r) }
    s.once('connect', () => done({ connected: true }))
    s.once('timeout', () => done({ connected: false, error: 'timeout' }))
    s.once('error', (e) => done({ connected: false, error: e.code ?? String(e.message) }))
  })
}

/**
 * @param {{ covers: Array<{ label: string, path: string, kind: 'dir'|'file' }>, ownerHome: string, ownerDshHome: string, runDir: string }} o
 */
export async function preflight(o) {
  const checks = []
  const check = (name, ok, details) => { checks.push({ name, ok: Boolean(ok), details }); return Boolean(ok) }

  const ifaces = readFileSync('/proc/net/dev', 'utf8').trim().split('\n').slice(2).map((l) => l.split(':')[0].trim())
  const onlyLo = check('网络接口只有 lo', ifaces.length === 1 && ifaces[0] === 'lo', { interfaces: ifaces })
  const v4 = readFileSync('/proc/net/route', 'utf8').trim().split('\n').slice(1).filter(Boolean)
  let v6 = []
  try { v6 = readFileSync('/proc/net/ipv6_route', 'utf8').trim().split('\n').filter(Boolean).filter((l) => !/\slo$/.test(l.trim())) } catch { /* 没有 IPv6 */ }
  const noRoute = check('没有经 lo 以外的路由（IPv4 主表为空，IPv6 只有 lo）', v4.length === 0 && v6.length === 0, { ipv4Routes: v4.length, ipv6NonLoRoutes: v6.length })
  if (onlyLo && noRoute) {
    const r = await connectProbe()
    check(`连不上公网地址 ${PUBLIC_PROBE.host}:${PUBLIC_PROBE.port}`, !r.connected, r)
    let dnsResult
    try { dnsResult = { resolved: true, addresses: (await dns.lookup(DNS_PROBE, { all: true })).map((a) => a.address) } } catch (e) { dnsResult = { resolved: false, error: e.code ?? String(e.message) } }
    check(`解析不了 ${DNS_PROBE}`, !dnsResult.resolved, dnsResult)
  } else {
    check('有 lo 以外的接口或路由：不去连公网，直接判不成立', false, {})
  }

  const table = mounts()
  const at = (p) => table.filter((m) => m.mountPoint === p).at(-1)
  for (const c of o.covers) {
    const m = at(c.path)
    if (c.kind === 'dir') {
      const isTmpfs = m?.fstype === 'tmpfs'
      const entries = isTmpfs ? readdirSync(c.path) : null
      check(`${c.label} 被空 tmpfs 盖住`, isTmpfs && entries.length === 0, { fstype: m?.fstype ?? null, entries: entries?.length ?? null })
    } else {
      let st = null
      try { st = statSync(c.path) } catch { /* 看不见也算盖住 */ }
      check(`${c.label} 被 /dev/null 盖住`, m && st?.isCharacterDevice() && st.size === 0, { fstype: m?.fstype ?? null, charDevice: st?.isCharacterDevice() ?? null })
    }
  }
  const dsh = at(o.ownerDshHome)
  check('主人的 DSH 目录被 tmpfs 盖住（接缝库的遮盖）', dsh?.fstype === 'tmpfs', { fstype: dsh?.fstype ?? null })
  const tmp = at('/tmp')
  check('/tmp 是沙箱自己的 tmpfs', tmp?.fstype === 'tmpfs', { fstype: tmp?.fstype ?? null })
  check('HOME 在运行目录里、不是主人的 HOME', process.env.HOME && process.env.HOME !== o.ownerHome && process.env.HOME.startsWith(o.runDir + '/'), { home: process.env.HOME?.replace(o.runDir, '<run>') })
  check('TMPDIR 在运行目录里', process.env.TMPDIR?.startsWith(o.runDir + '/'), { tmpdir: process.env.TMPDIR?.replace(o.runDir, '<run>') })
  const leaked = Object.keys(process.env).filter((k) => /^(ANTHROPIC|CLAUDE|OPENAI|CODEX|GEMINI|GOOGLE|HTTPS?_PROXY|NODE_EXTRA_CA)/i.test(k))
  check('沙箱里这个进程的环境没有厂商、代理变量', leaked.length === 0, { names: leaked })
  return { ok: checks.every((c) => c.ok), checks }
}
