// e5-v3d：03 §8 V3 第四件——PTC 程序里的嵌套调用开始时，tool/ptc-dispatch-start 是不是当即经 session/event 到达插件
// （03 §3.3 的委派保护靠它认出「停在 run_code 上、程序里有在途的 wait_agent / forge_agent_spawn」）。
//
// ptc 会话在探针路由上，模型第一步交一个 run_code：先依次调三次登记的慢工具 e5_slow（各睡 3 秒），再并行调两次（各 2 秒），
// 再调一次 DSH 自己的委派类工具 wait_agent（等 10 秒，没有子代理，等满返回 timedOut）。
// 记三样时刻（同一进程、同一时钟）：e5_slow 工具体开始与结束；两个事件到达夹具插件根 ctx（@forge/e5-route 的 apply ctx）
// 与探针插件作用域 ctx 的时刻。按 subCallId 配对。
import { createProbeRoute, proveIsolation, now, brief } from './lib.mjs'

const ROUTE_PLUGIN = new URL('./route-plugin', import.meta.url).pathname
export const meta = {
  id: 'e5-v3d',
  item: 'E5/V3d',
  title: 'E5 V3d：PTC 嵌套调用开始时 tool/ptc-dispatch-start 是否当即到达插件',
  timeoutMs: 180_000,
  profile: { links: [{ name: '@forge/e5-route', path: ROUTE_PLUGIN, bundle: false }], patch: [{ insert: [{ id: 'e5-route', name: '@forge/e5-route', config: { rev: 1 } }] }] },
}

const PROGRAM = [
  'for (let i = 0; i < 3; i++) inspect(await tools.e5_slow({ ms: 3000, i }))',
  'inspect(await Promise.all([tools.e5_slow({ ms: 2000, i: 10 }), tools.e5_slow({ ms: 2000, i: 11 })]))',
  'try { inspect(await tools.wait_agent({ timeout_ms: 10000 })) } catch (e) { inspect(String(e && e.message)) }',
].join('\n')

export async function run(h) {
  await proveIsolation(h)
  const R = globalThis.__e5route
  const probe = createProbeRoute(h, { route: 'e5-probe' }).install()
  const bodies = new Map() // i → { start, end }
  h.registerTool({
    name: 'e5_slow',
    description: 'Sleep for ms milliseconds and return the index.',
    parameters: { type: 'object', properties: { ms: { type: 'number' }, i: { type: 'number' } }, required: ['ms', 'i'] },
    execute: async ({ ms, i }) => { const b = { start: now() }; bodies.set(i, b); await new Promise((r) => setTimeout(r, ms)); b.end = now(); return `slow ${i} done` },
  })
  const scoped = []
  h.on('session/event', (session, event) => { if (event.type.startsWith('tool/ptc-dispatch')) scoped.push({ sid: session.id, type: event.type, t: now(), subCallId: event.data?.subCallId, name: event.data?.name, args: event.data?.arguments }) })

  const S = await probe.session({ preset: 'ptc' })
  probe.script(S, [{ text: 'run program', runCode: { code: PROGRAM, description: 'e5 v3d nested calls' } }, { text: 'program finished' }])
  const before = h.lastSeq(S)
  const tSay = now()
  await h.say(S, '[e5-v3d] run the nested calls')
  const end = await h.waitTurnEnd(S, { afterSeq: before, timeoutMs: 90_000 })
  await h.waitIdle(S)

  const root = R.log.filter((e) => e.sessionId === S && e.what.startsWith('tool/ptc-dispatch'))
  const rows = []
  for (const startEv of scoped.filter((e) => e.sid === S && e.type === 'tool/ptc-dispatch-start')) {
    const settleEv = scoped.find((e) => e.sid === S && e.type === 'tool/ptc-dispatch' && e.subCallId === startEv.subCallId)
    const rootStart = root.find((e) => e.what === 'tool/ptc-dispatch-start' && e.subCallId === startEv.subCallId)
    const rootSettle = root.find((e) => e.what === 'tool/ptc-dispatch' && e.subCallId === startEv.subCallId)
    const i = startEv.args?.i
    const body = startEv.name === 'e5_slow' ? bodies.get(i) : undefined
    rows.push({
      name: startEv.name,
      i: i ?? null,
      subCallId: startEv.subCallId,
      rootStartMinusBodyStartMs: body && rootStart ? +(rootStart.t - body.start).toFixed(2) : null,
      scopedStartMinusBodyStartMs: body ? +(startEv.t - body.start).toFixed(2) : null,
      rootSettleMinusBodyEndMs: body?.end && rootSettle ? +(rootSettle.t - body.end).toFixed(2) : null,
      startToSettleAtRootMs: rootStart && rootSettle ? +(rootSettle.t - rootStart.t).toFixed(1) : null,
      startSinceSayMs: +(startEv.t - tSay).toFixed(1),
      settled: Boolean(settleEv),
    })
  }
  const slow = rows.filter((r) => r.name === 'e5_slow')
  const wait = rows.find((r) => r.name === 'wait_agent')
  const prevEnd = Math.max(...[...bodies.values()].map((b) => b.end ?? 0))
  const waitRootStart = wait ? root.find((e) => e.what === 'tool/ptc-dispatch-start' && e.subCallId === wait.subCallId) : undefined
  const data = {
    turnEnd: end.data.reason,
    tools: probe.of({ sessionId: S, purpose: null })[0]?.tools ?? [],
    rows,
    waitAgentStartAfterPreviousNestedEndMs: waitRootStart ? +(waitRootStart.t - prevEnd).toFixed(2) : null,
    events: h.events(S).filter((e) => e.seq > before && (e.type.startsWith('tool/') || e.type === 'turn/end')).map(brief).slice(0, 40),
  }
  h.evidence('v3d', data)
  const maxLead = Math.max(...slow.map((r) => Math.abs(r.rootStartMinusBodyStartMs ?? 1e9)))
  h.check('五次 e5_slow 都有 dispatch-start 与 dispatch，插件根与探针作用域都收到', slow.length === 5 && slow.every((r) => r.settled && r.rootStartMinusBodyStartMs !== null), { slow })
  h.check('dispatch-start 在工具体开始前后 5 ms 之内到达插件根（当即，不是等调用结束）', maxLead <= 5, { maxLead, slow })
  h.check('嵌套的 wait_agent 开始时 dispatch-start 当即到达（上一个嵌套调用结束后 50 ms 内，而不是 10 秒后它返回时）', wait !== undefined && data.waitAgentStartAfterPreviousNestedEndMs !== null && data.waitAgentStartAfterPreviousNestedEndMs < 50 && (wait.startToSettleAtRootMs ?? 0) > 9000, { wait, after: data.waitAgentStartAfterPreviousNestedEndMs })
  h.note(`e5_slow：dispatch-start 比工具体开始 ${slow.map((r) => r.rootStartMinusBodyStartMs).join(' / ')} ms；dispatch 比工具体结束 ${slow.map((r) => r.rootSettleMinusBodyEndMs).join(' / ')} ms；wait_agent 的 start 在上一个结束后 ${data.waitAgentStartAfterPreviousNestedEndMs} ms、到 settle ${wait?.startToSettleAtRootMs} ms`)
  return { rows }
}
