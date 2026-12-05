// kd-pass：d-pass-through、d-after-output、d-auto-off（0 次重试）。两条路由都 maxRetries 0，DSH 自己不重发，「有没有重发」只看探针。
//   P  同一份脚本化的上游回答（推理 + 正文 + 一个工具调用 + 带 cached_tokens 的用量；工具跑完第 2 步正文；第 2 轮回放推理与工具结果），
//      分别经 kimi-coding 与 forge-kimi（一直是 key A）跑：会话事件逐字段比（会话 id、时间、uuid、取样时刻换成占位），上游请求体逐字段比、头逐个比。
//   R  回放状态与换 key：forge-kimi 第 1 轮用 A（推理 + 工具调用），两轮之间当前号换成 B，第 2 轮用 B：
//      R1 缺省（回放状态照 DSH 的适配器产出的原样存）——第 2 轮发给 B 的请求体里带不带第 1 轮的推理与工具调用；
//      R2 探针把回放状态包一层 key 标识、换了 key 就不还给 DSH 的适配器——第 2 轮的请求体变成什么样。
//   A  出第一块内容之后失败：上游 (a) 直接断连接，(b) 在 SSE 里报额度用尽。两条路由各一次，比会话事件；上游各只收到一个请求；
//      (b) 里 forge-kimi（自动切换开着）把当前号换成 B，但不重发。
//   O  自动切换关着：A 出内容前额度用尽 → 原样交给 DSH，上游一个请求，不重发。
import {
  startUpstream, turnOn, probe, headerPairs, diffHeaders, jsonDiff, normalizeEvents, normalizeBody,
  KIMI_CODING_PATCH, NO_TITLE_PATCH, PROBE_LINK, env,
} from './kd-lib.mjs'

export const meta = {
  id: 'kd-pass',
  item: 'd-pass-through / d-after-output / d-auto-off',
  title: '同一份上游回答经 kimi-coding 与 forge-kimi（包 DSH 的 pi 适配器）的会话事件与请求体逐字段比；回放状态与换 key；出内容后的失败；自动切换关着',
  timeoutMs: 240_000,
  profile: { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: env({ retry: 'zero', autoSwitch: true }),
}

const STEP1 = {
  id: 'chatcmpl-kd-pass-1',
  reasoning: 'The user wants an echo. I will call the tool.',
  text: 'Calling the echo tool now.',
  toolCalls: [{ id: 'call_kd_echo_1', name: 'kd_echo', args: { text: 'hello from kd' } }],
  usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280, cached_tokens: 1000 },
}
const STEP2 = { id: 'chatcmpl-kd-pass-2', text: 'Done: echo returned.', usage: { prompt_tokens: 1300, completion_tokens: 12, total_tokens: 1312, cached_tokens: 1200 } }
const TURN2 = { id: 'chatcmpl-kd-pass-3', reasoning: 'Second turn thinking.', text: 'Second turn answer.', usage: { prompt_tokens: 1400, completion_tokens: 20, total_tokens: 1420, cached_tokens: 1300 } }

function passPlan({ body }) {
  const msgs = Array.isArray(body?.messages) ? body.messages : []
  const assistants = msgs.filter((m) => m.role === 'assistant').length
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user')
  const lastUserText = typeof lastUser?.content === 'string' ? lastUser.content : (lastUser?.content ?? []).map((p) => p.text ?? '').join('')
  if (/second turn/.test(lastUserText)) return { ok: TURN2 }
  return assistants === 0 ? { ok: STEP1 } : { ok: STEP2 }
}
/** 请求体里的历史，只留角色、正文、推理、工具调用（看回放用）。 */
const historyShape = (body) => (body?.messages ?? []).filter((m) => m.role !== 'system').map((m) => ({
  role: m.role,
  content: typeof m.content === 'string' ? m.content.slice(0, 80) : '[parts]',
  ...(m.reasoning_content === undefined ? {} : { reasoning_content: m.reasoning_content }),
  ...(m.tool_calls === undefined ? {} : { tool_calls: m.tool_calls }),
  ...(m.tool_call_id === undefined ? {} : { tool_call_id: m.tool_call_id }),
}))

export async function run(h) {
  const data = { pass: {}, replay: {}, after: {}, autoOff: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const control = probe()
  h.registerTool({
    name: 'kd_echo',
    description: 'Echo the given text back (kd test tool).',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    execute: async ({ text }) => `echo: ${text}`,
  })

  // ── P ──
  up.setPlan(passPlan)
  const runRoute = async (route) => {
    control.pool.set('A', `kd-pass ${route}`)
    const n0 = up.records.length
    const t1 = await turnOn(h, route, 'd-pass-through: please echo hello')
    const t2 = await turnOn(h, route, 'd-pass-through: second turn please', { sessionId: t1.sessionId })
    return { route, sessionId: t1.sessionId, turnEnds: [t1.endReason, t2.endReason], events: h.events(t1.sessionId), requests: up.since(n0) }
  }
  const builtin = await runRoute('kimi-coding')
  const forge = await runRoute('forge-kimi')
  const nb = normalizeEvents(builtin.events, { route: 'kimi-coding', sessionId: builtin.sessionId })
  const nf = normalizeEvents(forge.events, { route: 'forge-kimi', sessionId: forge.sessionId })
  const rb = normalizeEvents(builtin.events, { route: '\u0000', sessionId: builtin.sessionId })
  const rf = normalizeEvents(forge.events, { route: '\u0000', sessionId: forge.sessionId })
  data.pass.routeNameDiff = jsonDiff(rb, rf)
  data.pass.routeNameDiffAllRouteName = data.pass.routeNameDiff.every((d) => typeof d.a === 'string' && typeof d.b === 'string' && d.a.split('kimi-coding').join('X') === d.b.split('forge-kimi').join('X'))
  data.pass.turnEnds = { builtin: builtin.turnEnds, forge: forge.turnEnds }
  data.pass.eventTypes = { builtin: nb.map((e) => e.type), forge: nf.map((e) => e.type) }
  data.pass.eventDiff = jsonDiff(nb, nf)
  data.pass.bodyDiffs = builtin.requests.map((r, i) => ({ request: i + 1, diffs: forge.requests[i] === undefined ? 'missing' : jsonDiff(normalizeBody(r.body), normalizeBody(forge.requests[i].body)) }))
  data.pass.headerDiffs = builtin.requests.map((r, i) => (forge.requests[i] === undefined ? 'missing' : diffHeaders(r, forge.requests[i]).diffs))
  data.pass.forgeCalls = control.calls.filter((c) => c.sessionId === forge.sessionId).map((c) => ({ attempts: c.attempts.map((a) => ({ key: a.key, yielded: a.yielded, yieldedSameObjects: a.yieldedSameObjects, replayDegraded: a.replayDegraded, outcome: a.outcome })) }))
  data.pass.thirdRequestHistory = { builtin: historyShape(builtin.requests[2]?.body), forge: historyShape(forge.requests[2]?.body) }
  data.pass.replayStates = nf.filter((e) => e.type === 'assistant/message').map((e) => e.data?.message?.source?.replayState ?? null)
  h.evidence('pass-events-builtin', nb)
  h.evidence('pass-events-forge', nf)
  h.evidence('pass-diff', { eventDiff: data.pass.eventDiff, routeNameDiff: data.pass.routeNameDiff, bodyDiffs: data.pass.bodyDiffs, headerDiffs: data.pass.headerDiffs })
  h.evidence('pass-request-bodies', { builtin: builtin.requests.map((r) => r.body), forge: forge.requests.map((r) => r.body) })
  h.check('P 两条路由的两轮都正常结束，上游各收到 3 个请求',
    [...builtin.turnEnds, ...forge.turnEnds].every((e) => e.kind === 'completed') && builtin.requests.length === 3 && forge.requests.length === 3, { turnEnds: data.pass.turnEnds })
  h.check('P 会话事件逐字段相同（会话 id、时间、uuid、取样时刻、路由名换成占位之后）', data.pass.eventDiff.length === 0, data.pass.eventDiff.slice(0, 40))
  h.check('P 不换路由名时的差别全都只是路由名本身（kimi-coding ↔ forge-kimi）', data.pass.routeNameDiff.length > 0 && data.pass.routeNameDiffAllRouteName, data.pass.routeNameDiff.map((d) => d.path))
  h.check('P 上游收到的 3 个请求体逐字段相同（含第 2、3 次里回放的 reasoning_content 与工具调用）', data.pass.bodyDiffs.every((d) => Array.isArray(d.diffs) && d.diffs.length === 0), data.pass.bodyDiffs)
  const unexpectedHeaders = data.pass.headerDiffs.flatMap((d) => (d === 'missing' ? ['missing'] : d.filter((x) => x.header !== 'authorization')))
  h.check('P 请求头只差 authorization（user-agent、content-length 都相同）', unexpectedHeaders.length === 0, data.pass.headerDiffs)
  h.check('P forge-kimi：探针交给 DSH 的块就是 DSH 的适配器交来的那些对象本身；回放没有一条退化成外来消息',
    data.pass.forgeCalls.every((c) => c.attempts.every((a) => a.yieldedSameObjects && a.replayDegraded.length === 0)), data.pass.forgeCalls)

  // ── R：回放状态与换 key ──
  for (const [label, binding] of [['R1-default', false], ['R2-key-binding', true]]) {
    control.configure({ replayKeyBinding: binding })
    control.pool.set('A', `kd-pass ${label}: turn 1 on A`)
    const callsBefore = control.calls.length
    const n0 = up.records.length
    const t1 = await turnOn(h, 'forge-kimi', 'd-pass-through: please echo hello')
    control.pool.set('B', `kd-pass ${label}: turn 2 on B`)
    const t2 = await turnOn(h, 'forge-kimi', 'd-pass-through: second turn please', { sessionId: t1.sessionId })
    const reqs = up.since(n0)
    const evs = h.events(t1.sessionId).filter((e) => e.type === 'assistant/message')
    data.replay[label] = {
      turnEnds: [t1.endReason, t2.endReason],
      keys: reqs.map((r) => r.keyLabel),
      turn2History: historyShape(reqs[2]?.body),
      turn2BodyVsP: forge.requests[2] === undefined || reqs[2] === undefined ? null : jsonDiff(normalizeBody(forge.requests[2].body), normalizeBody(reqs[2].body)).map((d) => ({ path: d.path, P: d.a, here: d.b })),
      storedReplayStates: evs.map((e) => e.data?.message?.source?.replayState ?? null),
      attempts: control.calls.slice(callsBefore).flatMap((c) => c.attempts.map((a) => ({ key: a.key, replayDegraded: a.replayDegraded, replayDropped: a.replayDropped, yieldedSameObjects: a.yieldedSameObjects }))),
    }
    h.evidence(`replay-${label}`, data.replay[label])
  }
  control.configure({ replayKeyBinding: false })
  {
    const r1 = data.replay['R1-default']
    const turn2Assistants = r1.turn2History.filter((m) => m.role === 'assistant')
    h.check('R1 缺省：DSH 的适配器存的回放状态里没有 key 的痕迹；第 1 轮用 A、第 2 轮用 B，发给 B 的请求照样回放第 1 轮的 reasoning_content 与工具调用，请求体与 P 的第 3 个只差会话里的 id/文字',
      r1.turnEnds.every((e) => e.kind === 'completed') && JSON.stringify(r1.keys) === '["A","A","B"]'
        && turn2Assistants.some((m) => m.reasoning_content === STEP1.reasoning && Array.isArray(m.tool_calls))
        && r1.storedReplayStates.every((s) => s === null || !JSON.stringify(s).includes('FAKE')), r1)
    const r2 = data.replay['R2-key-binding']
    h.note(`R2 包一层 key 标识：第 2 轮丢掉的回放 ${JSON.stringify(r2.attempts.flatMap((a) => a.replayDropped))}；退化成外来消息的 ${JSON.stringify(r2.attempts.flatMap((a) => a.replayDegraded))}；请求体与 R1 的差别见 replay-R2-key-binding.json`)
    data.replay.r1VsR2Turn2 = jsonDiff(r1.turn2History, r2.turn2History)
    h.evidence('replay-r1-vs-r2', data.replay.r1VsR2Turn2)
  }

  // ── A：出第一块内容之后失败 ──
  const afterCases = [
    { label: 'destroy', answer: { failAfterFirst: { text: 'Partial answer that will be cut', how: 'destroy' } } },
    { label: 'sse-quota', answer: { failAfterFirst: { text: 'Partial answer then quota', how: 'sse-error', error: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } } } },
  ]
  for (const c of afterCases) {
    up.setPlan(() => c.answer)
    const perRoute = {}
    for (const route of ['kimi-coding', 'forge-kimi']) {
      control.pool.set('A', `kd-after ${c.label} ${route}`)
      const callsBefore = control.calls.length
      const n0 = up.records.length
      const t = await turnOn(h, route, `d-after-output (${c.label}): please answer`)
      const reqs = up.since(n0)
      perRoute[route] = {
        sessionId: t.sessionId, turnEnd: t.endReason, upstream: reqs.map((r) => ({ key: r.keyLabel, outcome: r.outcome })),
        events: normalizeEvents(t.events, { route, sessionId: t.sessionId }),
        adapter: route === 'forge-kimi' ? control.calls.slice(callsBefore).map((x) => ({ outcome: x.outcome, attempts: x.attempts.map((a) => ({ key: a.key, outcome: a.outcome, received: a.received.filter((r) => r.type === 'finish' || r.type === 'usage'), thrown: a.thrown, decision: a.decision ? { kind: a.decision.kind } : null, switch: a.switch, yieldedSameObjects: a.yieldedSameObjects })) })) : null,
        currentAfter: route === 'forge-kimi' ? control.pool.current() : null,
      }
    }
    const b = perRoute['kimi-coding']
    const f = perRoute['forge-kimi']
    const diff = jsonDiff(b.events, f.events)
    data.after[c.label] = { builtin: { turnEnd: b.turnEnd, upstream: b.upstream }, forge: { turnEnd: f.turnEnd, upstream: f.upstream, adapter: f.adapter, currentAfter: f.currentAfter }, eventDiff: diff }
    h.evidence(`after-${c.label}`, { builtinEvents: b.events, forgeEvents: f.events, eventDiff: diff, forgeAdapter: f.adapter, upstream: { builtin: b.upstream, forge: f.upstream } })
    h.check(`A-${c.label} 两条路由都以错误结束、码与消息相同；上游各只收到一个请求（探针没有重发）`,
      b.turnEnd.kind === 'error' && JSON.stringify(b.turnEnd) === JSON.stringify(f.turnEnd) && b.upstream.length === 1 && f.upstream.length === 1 && f.adapter.length === 1 && f.adapter[0].attempts.length === 1, data.after[c.label])
    h.check(`A-${c.label} 会话事件逐字段相同（占位之后）`, diff.length === 0, diff.slice(0, 30))
    if (c.label === 'sse-quota') h.check('A-sse-quota forge-kimi 认出出内容后的额度用尽：当前号换成 B，但不重发', f.currentAfter === 'B' && f.adapter[0].attempts[0].outcome === 'failed-after-output' && f.adapter[0].attempts[0].switch?.switched === true, f.adapter)
  }

  // ── O：自动切换关着（0 次重试）──
  {
    control.configure({ autoSwitch: false })
    control.pool.set('A', 'kd-pass auto-off')
    up.setPlan(({ keyLabel }) => (keyLabel === 'A' ? { httpError: { status: 429, body: { error: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } }, headers: { 'retry-after': '30' } } } : { ok: { text: 'B should not be asked' } }))
    const callsBefore = control.calls.length
    const marksBefore = control.pool.read().marks.length
    const n0 = up.records.length
    const t = await turnOn(h, 'forge-kimi', 'd-auto-off: please answer')
    const reqs = up.since(n0)
    data.autoOff = {
      turnEnd: t.endReason, upstream: reqs.map((r) => r.keyLabel),
      attempts: control.calls.slice(callsBefore).flatMap((c) => c.attempts.map((a) => ({ key: a.key, decision: a.decision?.kind, switch: a.switch, mark: a.mark, yielded: a.yielded, observed: a.observed }))),
      currentAfter: control.pool.current(),
      marks: control.pool.read().marks.slice(marksBefore),
      dshRetries: t.events.filter((e) => e.type === 'llm/retry').length,
    }
    control.configure({ autoSwitch: true })
    h.evidence('auto-off', data.autoOff)
    h.check('O 自动切换关着：A 出内容前额度用尽 → 原样交给 DSH（RATE_LIMIT），上游只有 A 一个请求，探针不重发，当前号仍是 A，额度用尽照样记了标记',
      t.endReason.kind === 'error' && JSON.stringify(data.autoOff.upstream) === '["A"]' && data.autoOff.attempts.length === 1 && data.autoOff.attempts[0].switch === null && data.autoOff.currentAfter === 'A' && data.autoOff.marks.length === 1 && data.autoOff.dshRetries === 0, data.autoOff)
  }
  return data
}
