// kpi-pass：k-pass-through 与 k-after-output。同一份脚本化的上游回答，分别经 DSH 自带的 kimi-coding 与探针 forge-kimi 跑，比会话事件。
//   P  两轮：第 1 轮第 1 步 = 推理 + 正文 + 一个工具调用 + 用量（带 cached_tokens），工具跑完第 2 步 = 正文；第 2 轮 = 正文（历史里要回放推理与工具调用）。
//      比：会话事件逐字段（会话 id、时间、uuid、路由名换成占位）；上游收到的每个请求体逐字段；请求头（只该差 user-agent、authorization、content-length）。
//   A  出第一块内容之后失败：上游 (a) 直接断连接，(b) 在 SSE 里发一个额度错误。两条路由各一次，比会话事件；上游各只收到一个请求（适配器没有重发）；
//      (b) 里 forge-kimi 照「出内容后换号、不重发」把当前号换成 B。
// 两条路由的重试策略都是 maxRetries 0（kimi-coding 经路由设置，forge-kimi 是探针自己的 RETRY_POLICY），DSH 自己也不会重发。
import { startUpstream, turnOn, probe, headerPairs, diffHeaders, jsonDiff, normalizeEvents, normalizeBody, KIMI_CODING_PATCH, NO_TITLE_PATCH, PROBE_LINK, ENV } from './kpi-lib.mjs'

export const meta = {
  id: 'kpi-pass',
  item: 'k-pass-through / k-after-output',
  title: '同一份上游回答经 kimi-coding 与 forge-kimi 产出的会话事件逐字段比；出内容后失败两条路由怎样交给 DSH',
  timeoutMs: 240_000,
  profile: { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: ENV,
}

const STEP1 = {
  id: 'chatcmpl-kpi-pass-1',
  reasoning: 'The user wants an echo. I will call the tool.',
  text: 'Calling the echo tool now.',
  toolCalls: [{ id: 'call_kpi_echo_1', name: 'kpi_echo', args: { text: 'hello from kpi' } }],
  usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280, cached_tokens: 1000 },
}
const STEP2 = { id: 'chatcmpl-kpi-pass-2', text: 'Done: echo returned.', usage: { prompt_tokens: 1300, completion_tokens: 12, total_tokens: 1312, cached_tokens: 1200 } }
const TURN2 = { id: 'chatcmpl-kpi-pass-3', reasoning: 'Second turn thinking.', text: 'Second turn answer.', usage: { prompt_tokens: 1400, completion_tokens: 20, total_tokens: 1420, cached_tokens: 1300 } }

/** 按请求体里已有几条 assistant 消息决定这一次答什么（两条路由用同一个函数）。 */
function passPlan({ body }) {
  const msgs = Array.isArray(body?.messages) ? body.messages : []
  const assistants = msgs.filter((m) => m.role === 'assistant').length
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user')
  const lastUserText = typeof lastUser?.content === 'string' ? lastUser.content : (lastUser?.content ?? []).map((p) => p.text ?? '').join('')
  if (/second turn/.test(lastUserText)) return { ok: TURN2 }
  return assistants === 0 ? { ok: STEP1 } : { ok: STEP2 }
}

export async function run(h) {
  const data = { pass: {}, after: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const control = probe()
  h.registerTool({
    name: 'kpi_echo',
    description: 'Echo the given text back (kpi test tool).',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    execute: async ({ text }) => `echo: ${text}`,
  })

  // ── P：两条路由各跑同样的两轮 ──
  up.setPlan(passPlan)
  const runRoute = async (route) => {
    control.pool.set('A', `kpi-pass ${route}`)
    const n0 = up.records.length
    const t1 = await turnOn(h, route, 'k-pass-through: please echo hello')
    const t2 = await turnOn(h, route, 'k-pass-through: second turn please', { sessionId: t1.sessionId })
    const reqs = up.since(n0)
    return { route, sessionId: t1.sessionId, turnEnds: [t1.endReason, t2.endReason], events: h.events(t1.sessionId), requests: reqs }
  }
  const builtin = await runRoute('kimi-coding')
  const forge = await runRoute('forge-kimi')
  const nb = normalizeEvents(builtin.events, { route: 'kimi-coding', sessionId: builtin.sessionId })
  const nf = normalizeEvents(forge.events, { route: 'forge-kimi', sessionId: forge.sessionId })
  // 只差路由名的那些地方：不把路由名换成占位再比一次，列出来
  const rb = normalizeEvents(builtin.events, { route: '\u0000', sessionId: builtin.sessionId })
  const rf = normalizeEvents(forge.events, { route: '\u0000', sessionId: forge.sessionId })
  data.pass.routeNameDiff = jsonDiff(rb, rf)
  data.pass.routeNameDiffAllRouteName = data.pass.routeNameDiff.every((d) => typeof d.a === 'string' && typeof d.b === 'string' && d.a.split('kimi-coding').join('X') === d.b.split('forge-kimi').join('X'))
  data.pass.turnEnds = { builtin: builtin.turnEnds, forge: forge.turnEnds }
  data.pass.eventTypes = { builtin: nb.map((e) => e.type), forge: nf.map((e) => e.type) }
  data.pass.eventDiff = jsonDiff(nb, nf)
  data.pass.requestCounts = { builtin: builtin.requests.length, forge: forge.requests.length }
  // 请求体里 DSH 写进 user 消息的取样时刻精确到秒，两条路由先后跑可能跨秒：比之前换成占位（kpi-lib 的 normalizeBody）。
  data.pass.bodyDiffs = builtin.requests.map((r, i) => ({ request: i + 1, diffs: forge.requests[i] === undefined ? 'missing' : jsonDiff(normalizeBody(r.body), normalizeBody(forge.requests[i].body)) }))
  data.pass.headerDiffs = builtin.requests.map((r, i) => (forge.requests[i] === undefined ? 'missing' : diffHeaders(r, forge.requests[i]).diffs))
  data.pass.forgeDegraded = control.calls.filter((c) => c.sessionId === forge.sessionId).map((c) => c.degraded)
  h.evidence('pass-events-builtin', nb)
  h.evidence('pass-events-forge', nf)
  h.evidence('pass-diff', { eventDiff: data.pass.eventDiff, routeNameDiff: data.pass.routeNameDiff, bodyDiffs: data.pass.bodyDiffs, headerDiffs: data.pass.headerDiffs })
  h.evidence('pass-request-bodies', { builtin: builtin.requests.map((r) => r.body), forge: forge.requests.map((r) => r.body) })
  h.check('P 两条路由的两轮都正常结束，上游各收到 3 个请求（第 1 轮两步、第 2 轮一步）',
    [...builtin.turnEnds, ...forge.turnEnds].every((e) => e.kind === 'completed') && builtin.requests.length === 3 && forge.requests.length === 3, { turnEnds: data.pass.turnEnds, counts: data.pass.requestCounts })
  h.check('P 会话事件逐字段相同（会话 id、时间、uuid、路由名换成占位之后）', data.pass.eventDiff.length === 0, data.pass.eventDiff.slice(0, 40))
  h.check('P 不换路由名时的差别全都只是路由名本身（kimi-coding ↔ forge-kimi），逐处列在 pass-diff.json 的 routeNameDiff', data.pass.routeNameDiff.length > 0 && data.pass.routeNameDiffAllRouteName, data.pass.routeNameDiff.map((d) => d.path))
  h.check('P 上游收到的 3 个请求体逐字段相同（含第 2、3 次里回放的推理 reasoning_content 与工具调用）', data.pass.bodyDiffs.every((d) => Array.isArray(d.diffs) && d.diffs.length === 0), data.pass.bodyDiffs)
  const unexpectedHeaders = data.pass.headerDiffs.flatMap((d) => (d === 'missing' ? ['missing'] : d.filter((x) => !['user-agent', 'authorization', 'content-length'].includes(x.header))))
  h.check('P 请求头只差 user-agent 与 authorization（content-length 也相同才算请求体一样长）', unexpectedHeaders.length === 0, data.pass.headerDiffs)
  h.check('P forge-kimi 回放历史时没有一条退化成「外来消息」（回放状态都认得）', data.pass.forgeDegraded.every((d) => d.length === 0), data.pass.forgeDegraded)

  // ── A：出第一块内容之后失败 ──
  const afterCases = [
    { label: 'destroy', answer: { failAfterFirst: { text: 'Partial answer that will be cut', how: 'destroy' } } },
    { label: 'sse-quota', answer: { failAfterFirst: { text: 'Partial answer then quota', how: 'sse-error', error: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } } } },
  ]
  for (const c of afterCases) {
    up.setPlan(() => c.answer)
    const perRoute = {}
    for (const route of ['kimi-coding', 'forge-kimi']) {
      control.pool.set('A', `kpi-after ${c.label} ${route}`)
      const callsBefore = control.calls.length
      const n0 = up.records.length
      const t = await turnOn(h, route, `k-after-output (${c.label}): please answer`)
      const reqs = up.since(n0)
      perRoute[route] = {
        sessionId: t.sessionId, turnEnd: t.endReason, upstream: reqs.map((r) => ({ key: r.keyLabel, outcome: r.outcome })),
        events: normalizeEvents(t.events, { route, sessionId: t.sessionId }),
        adapter: route === 'forge-kimi' ? control.calls.slice(callsBefore).map((x) => ({ outcome: x.outcome, attempts: x.attempts.map((a) => ({ key: a.key, outcome: a.outcome, decision: a.decision ? { action: a.decision.action, why: a.decision.why } : null, switch: a.switch ?? null })) })) : null,
        currentAfter: route === 'forge-kimi' ? control.pool.current() : null,
      }
    }
    const b = perRoute['kimi-coding']
    const f = perRoute['forge-kimi']
    const diff = jsonDiff(b.events, f.events)
    data.after[c.label] = { builtin: { turnEnd: b.turnEnd, upstream: b.upstream }, forge: { turnEnd: f.turnEnd, upstream: f.upstream, adapter: f.adapter, currentAfter: f.currentAfter }, eventDiff: diff }
    h.evidence(`after-${c.label}`, { builtinEvents: b.events, forgeEvents: f.events, eventDiff: diff, forgeAdapter: f.adapter, upstream: { builtin: b.upstream, forge: f.upstream } })
    h.check(`A-${c.label} 两条路由都以错误结束、错误码与消息相同；上游各只收到一个请求（适配器没有重发）`,
      b.turnEnd.kind === 'error' && JSON.stringify(b.turnEnd) === JSON.stringify(f.turnEnd) && b.upstream.length === 1 && f.upstream.length === 1 && f.adapter.length === 1 && f.adapter[0].attempts.length === 1,
      data.after[c.label])
    h.check(`A-${c.label} 会话事件逐字段相同（占位之后）`, diff.length === 0, diff.slice(0, 30))
    if (c.label === 'sse-quota') h.check('A-sse-quota forge-kimi 认出出内容后的额度用尽：当前号换成 B，但不重发', f.currentAfter === 'B' && f.adapter[0].attempts[0].outcome === 'failed-after-output' && f.adapter[0].attempts[0].switch?.switched === true, f.adapter)
  }
  return data
}
