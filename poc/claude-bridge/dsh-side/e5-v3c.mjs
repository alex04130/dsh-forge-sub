// e5-v3c：03 §8 V3 第三件——插件根 ctx 收不收得到预设里的会话的 session/disposed（03 §4.5「会话离开内存：收到就关原生」）。
//
// 两处监听：夹具插件 @forge/e5-route 的 apply ctx（真正的插件根，宿主层的 Loader 行；记进 globalThis.__e5route.log），
// 与探针插件的 inject 作用域 ctx（h.on）。会话都在探针路由 e5-probe 上。看这些会话什么时候离开内存：
//   1 standard 顶层会话：跑一回合后闲着 3 秒（没人关它）；再归档（不带 stopActivity，它闲着）
//   2 ptc 顶层会话：同上
//   3 standard 父会话用 subagent 派一个子代理（spawn），子代理一步答完
//   4 standard 父会话用 subagent_fork 派一个分叉子代理
//   5 ptc 父会话在 run_code 里用 tools.subagent 派一个子代理
//   6 关机：第二个 DSH 进程里一个 standard、一个 ptc 顶层会话各跑完一回合，主进程给它 SIGTERM（夹具插件在那个进程里记）
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createProbeRoute, proveIsolation, until, now, brief } from './lib.mjs'

const ROUTE_PLUGIN = new URL('./route-plugin', import.meta.url).pathname
const CHILD = new URL('./e5-v3c-sig-child.mjs', import.meta.url).pathname
export const meta = {
  id: 'e5-v3c',
  item: 'E5/V3c',
  title: 'E5 V3c：插件根 ctx 收不收得到 standard、ptc 预设与子代理会话的 session/disposed',
  timeoutMs: 300_000,
  profile: { links: [{ name: '@forge/e5-route', path: ROUTE_PLUGIN, bundle: false }], patch: [{ insert: [{ id: 'e5-route', name: '@forge/e5-route', config: { rev: 1 } }] }] },
}

export async function run(h) {
  await proveIsolation(h)
  const R = globalThis.__e5route
  const probe = createProbeRoute(h, { route: 'e5-probe' }).install()
  const scoped = []
  h.on('session/disposed', (session) => { scoped.push({ sessionId: session.id, t: now() }) })
  const rootSeen = (sid) => R.log.find((e) => e.what === 'session/disposed' && e.sessionId === sid) ?? null
  const scopedSeen = (sid) => scoped.find((e) => e.sessionId === sid) ?? null
  const turn = async (S, text) => { const before = h.lastSeq(S); await h.say(S, text); const end = await h.waitTurnEnd(S, { afterSeq: before, timeoutMs: 30_000 }); await h.waitIdle(S); return end.data.reason }
  const data = {}

  // 1、2 顶层会话
  for (const preset of ['standard', 'ptc']) {
    const S = await probe.session({ preset })
    probe.script(S, [{ text: `${preset} top answer` }])
    const reason = await turn(S, `[e5-v3c top ${preset}] one answer`)
    await h.sleep(3000)
    const idle = { root: rootSeen(S) !== null, scoped: scopedSeen(S) !== null }
    const t = now()
    let archived = null
    try { await h.service('workspaceRegistry').archiveSession(S); archived = 'ok' } catch (error) { archived = String(error?.message ?? error).slice(0, 200) }
    await until(() => rootSeen(S), { timeoutMs: 5000 }).catch(() => null)
    const root = rootSeen(S)
    const sc = scopedSeen(S)
    data[`top-${preset}`] = { turnEnd: reason, disposedWhileIdle3s: idle, archived, rootAfterArchiveMs: root ? +(root.t - t).toFixed(1) : null, scopedAfterArchiveMs: sc ? +(sc.t - t).toFixed(1) : null, liveAfterArchive: h.ctx.get('agents').get(S) !== undefined }
    h.check(`[top ${preset}] 闲着时没有 session/disposed（顶层会话不会自己离开内存）`, !idle.root && !idle.scoped, data[`top-${preset}`])
    h.check(`[top ${preset}] 归档（会话闲着）不让顶层会话离开内存：没有 session/disposed，Agent 还在`, root === null && sc === null && data[`top-${preset}`].liveAfterArchive === true, data[`top-${preset}`])
  }

  // 3、4、5 子代理
  const cases = [
    { key: 'spawn-from-standard', preset: 'standard', label: 'sp', step: { text: 'spawn', toolCalls: [{ name: 'subagent', args: { description: 'e5 spawn worker', name: 'sp1', prompt: 'TAG:e5-v3c-sp one step please' } }] }, tag: /TAG:e5-v3c-sp/ },
    { key: 'fork-from-standard', preset: 'standard', label: 'fk', step: { text: 'fork', toolCalls: [{ name: 'subagent_fork', args: { description: 'e5 fork worker', name: 'fk1', prompt: 'TAG:e5-v3c-fk one step please' } }] }, tag: /TAG:e5-v3c-fk/ },
    { key: 'spawn-from-ptc', preset: 'ptc', label: 'pt', step: { text: 'spawn in program', runCode: { code: "inspect(await tools.subagent({ description: 'e5 ptc worker', name: 'pt1', prompt: 'TAG:e5-v3c-pt one step please' }))", description: 'spawn' } }, tag: /TAG:e5-v3c-pt/ },
  ]
  for (const c of cases) {
    const P = await probe.session({ preset: c.preset })
    probe.script(P, [c.step, { text: `${c.label} parent done` }, { text: 'ack 1' }, { text: 'ack 2' }, { text: 'ack 3' }])
    probe.claim(c.label, c.tag, [{ text: `${c.label} child done` }, { text: `${c.label} child again` }])
    const before = h.lastSeq(P)
    await h.say(P, `[e5-v3c ${c.key}] delegate one task`)
    let W = null
    try { W = await until(() => probe.sessionOf(c.label), { timeoutMs: 20_000, what: `${c.label} 子代理的第一次请求` }) } catch { W = null }
    const parentTools = probe.of({ sessionId: P, purpose: null })[0]?.tools ?? []
    if (W === null) {
      const calls = h.events(P).filter((e) => e.seq > before && (e.type === 'tool/result' || e.type === 'tool/ptc-dispatch')).map(brief)
      data[c.key] = { childStarted: false, parentToolsHasIt: parentTools.includes(c.step.toolCalls?.[0]?.name ?? 'run_code'), calls }
      h.check(`[${c.key}] 子代理起来了`, false, data[c.key])
      continue
    }
    const childEnd = await h.waitTurnEnd(W, { timeoutMs: 20_000 }).then((e) => e.data.reason).catch((e) => ({ notEnded: String(e.message) }))
    const tEnd = now()
    await until(() => rootSeen(W), { timeoutMs: 15_000 }).catch(() => null)
    const root = rootSeen(W)
    const sc = scopedSeen(W)
    await h.waitIdle(P, { timeoutMs: 20_000 }).catch(() => null)
    data[c.key] = { childStarted: true, child: W, childTurnEnd: childEnd, rootAfterChildTurnEndMs: root ? +(root.t - tEnd).toFixed(1) : null, scopedAfterChildTurnEndMs: sc ? +(sc.t - tEnd).toFixed(1) : null, parentDisposed: rootSeen(P) !== null }
    h.check(`[${c.key}] 子代理驻留结束时插件根收到它的 session/disposed`, root !== null, data[c.key])
    h.check(`[${c.key}] 探针插件的作用域 ctx 也收到`, sc !== null, data[c.key])
  }

  // 6 关机：第二个 DSH 进程里一个 standard、一个 ptc 顶层会话，SIGTERM
  {
    h.createProfile('e5c-sig', { plugin: true, links: [{ name: '@forge/e5-route', path: ROUTE_PLUGIN, bundle: false }], patch: meta.profile.patch })
    const child = await h.startProcess({ label: 'csig', profile: 'e5c-sig', port: Number(process.env.E5_SECOND_PORT), experiments: [CHILD] })
    const readyFile = join(child.resultsDir, 'ready.json')
    const ready = await until(() => (existsSync(readyFile) ? JSON.parse(readFileSync(readyFile, 'utf8')) : null), { timeoutMs: 90_000, what: '第二进程就绪' })
    await h.sleep(300)
    const tKill = Date.now()
    const exit = await child.stop({ graceMs: 15_000 })
    await h.sleep(300)
    const logFile = join(h.layout.results, 'e5-route-csig.jsonl')
    const lines = existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
    const disposed = Object.fromEntries(Object.entries(ready).map(([preset, sid]) => { const e = lines.find((l) => l.what === 'session/disposed' && l.sessionId === sid); return [preset, e ? +(e.t - tKill).toFixed(1) : null] }))
    data['shutdown-top-level'] = { exit, disposedAfterSigtermMs: disposed, agentDisposedAtRoot: lines.filter((l) => l.what === 'agent/disposed' && l.t >= tKill).length }
    h.check('[关机] SIGTERM 时插件根收到 standard 与 ptc 顶层会话的 session/disposed', disposed.standard !== null && disposed.ptc !== null, data['shutdown-top-level'])
  }

  data.agentDisposedSeenAtRoot = R.log.filter((e) => e.what === 'agent/disposed').length
  h.evidence('v3c', data)
  return data
}
