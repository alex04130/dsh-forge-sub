// kr-pass：r-pass。与 ../dsh/kd-pass.mjs 的 P 段、R1 段相同的脚本化回答与比法，只是 forge-kimi 换成一个池一个内层实例的探针。
//   P   推理 + 正文 + kd_echo 工具调用 + 带 cached_tokens 的用量；工具跑完第 2 步正文；第 2 轮推理 + 正文（回放第 1 轮的推理与工具调用）。
//       分别经 kimi-coding 与 forge-kimi（一直是 A）跑：会话事件占位后逐字段比，三个请求体逐字段比，头逐个比（只该差 authorization）。
//   R1  forge-kimi 第 1 轮用 A，两轮之间当前号换成 B，第 2 轮用 B：同一个内层实例，发给 B 的请求照样回放第 1 轮的推理与工具调用。
import {
  startUpstream, turnOn, probe, diffHeaders, jsonDiff, normalizeEvents, normalizeBody,
  KIMI_CODING_PATCH, NO_TITLE_PATCH, PROBE_LINK, env,
} from './kr-lib.mjs'

export const meta = {
  id: 'kr-pass',
  item: 'r-pass',
  title: '同一份上游回答经 kimi-coding 与 forge-kimi（一个池一个内层实例）的会话事件与请求体逐字段比；两轮之间换 key 的回放',
  timeoutMs: 200_000,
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
const historyShape = (body) => (body?.messages ?? []).filter((m) => m.role !== 'system').map((m) => ({
  role: m.role,
  content: typeof m.content === 'string' ? m.content.slice(0, 80) : '[parts]',
  ...(m.reasoning_content === undefined ? {} : { reasoning_content: m.reasoning_content }),
  ...(m.tool_calls === undefined ? {} : { tool_calls: m.tool_calls }),
  ...(m.tool_call_id === undefined ? {} : { tool_call_id: m.tool_call_id }),
}))

export async function run(h) {
  const data = { pass: {}, replay: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const control = probe()
  const P1 = control.pool('forge-kimi')
  h.registerTool({
    name: 'kd_echo',
    description: 'Echo the given text back (kd test tool).',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    execute: async ({ text }) => `echo: ${text}`,
  })

  // ── P ──
  up.setPlan(passPlan)
  const runRoute = async (route) => {
    P1.state.set('A', `kr-pass ${route}`)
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
  data.pass.forgeCalls = control.calls.filter((c) => c.sessionId === forge.sessionId).map((c) => ({ attempts: c.attempts.map((a) => ({ key: a.key, instanceSerial: a.instanceSerial, contextId: a.contextId, yielded: a.yielded, yieldedSameObjects: a.yieldedSameObjects, replayDegraded: a.replayDegraded, outcome: a.outcome })) }))
  data.pass.thirdRequestHistory = { builtin: historyShape(builtin.requests[2]?.body), forge: historyShape(forge.requests[2]?.body) }
  h.evidence('pass-events-builtin', nb)
  h.evidence('pass-events-forge', nf)
  h.evidence('pass-diff', { eventDiff: data.pass.eventDiff, routeNameDiff: data.pass.routeNameDiff, bodyDiffs: data.pass.bodyDiffs, headerDiffs: data.pass.headerDiffs, forgeCalls: data.pass.forgeCalls, thirdRequestHistory: data.pass.thirdRequestHistory })
  h.check('P 两条路由的两轮都正常结束，上游各收到 3 个请求',
    [...builtin.turnEnds, ...forge.turnEnds].every((e) => e.kind === 'completed') && builtin.requests.length === 3 && forge.requests.length === 3, { turnEnds: data.pass.turnEnds })
  h.check('P 会话事件逐字段相同（会话 id、时间、uuid、取样时刻、路由名换成占位之后）', data.pass.eventDiff.length === 0, data.pass.eventDiff.slice(0, 40))
  h.check('P 不换路由名时的差别全都只是路由名本身（kimi-coding ↔ forge-kimi）', data.pass.routeNameDiff.length > 0 && data.pass.routeNameDiffAllRouteName, data.pass.routeNameDiff.map((d) => d.path))
  h.check('P 上游收到的 3 个请求体逐字段相同（含第 2、3 次里回放的 reasoning_content 与工具调用）', data.pass.bodyDiffs.every((d) => Array.isArray(d.diffs) && d.diffs.length === 0), data.pass.bodyDiffs)
  const unexpectedHeaders = data.pass.headerDiffs.flatMap((d) => (d === 'missing' ? ['missing'] : d.filter((x) => x.header !== 'authorization')))
  h.check('P 请求头只差 authorization（user-agent、content-length 都相同）', unexpectedHeaders.length === 0, data.pass.headerDiffs)
  const forgeAttempts = data.pass.forgeCalls.flatMap((c) => c.attempts)
  h.check('P forge-kimi 三次尝试用的是同一个内层实例、三个不同的上下文；交给 DSH 的块就是内层交来的对象本身；回放没有一条退化成外来消息',
    forgeAttempts.length === 3 && new Set(forgeAttempts.map((a) => a.instanceSerial)).size === 1 && new Set(forgeAttempts.map((a) => a.contextId)).size === 3
      && forgeAttempts.every((a) => a.yieldedSameObjects && a.replayDegraded.length === 0), data.pass.forgeCalls)

  // ── R1：两轮之间换 key ──
  {
    P1.state.set('A', 'kr-pass R1: turn 1 on A')
    const callsBefore = control.calls.length
    const n0 = up.records.length
    const t1 = await turnOn(h, 'forge-kimi', 'd-pass-through: please echo hello')
    P1.state.set('B', 'kr-pass R1: turn 2 on B')
    const t2 = await turnOn(h, 'forge-kimi', 'd-pass-through: second turn please', { sessionId: t1.sessionId })
    const reqs = up.since(n0)
    const evs = h.events(t1.sessionId).filter((e) => e.type === 'assistant/message')
    const r1 = {
      turnEnds: [t1.endReason, t2.endReason],
      keys: reqs.map((r) => r.keyLabel),
      turn2History: historyShape(reqs[2]?.body),
      turn2BodyVsP: forge.requests[2] === undefined || reqs[2] === undefined ? null : jsonDiff(normalizeBody(forge.requests[2].body), normalizeBody(reqs[2].body)).map((d) => ({ path: d.path, P: d.a, here: d.b })),
      storedReplayStates: evs.map((e) => e.data?.message?.source?.replayState ?? null),
      attempts: control.calls.slice(callsBefore).flatMap((c) => c.attempts.map((a) => ({ key: a.key, instanceSerial: a.instanceSerial, replayDegraded: a.replayDegraded }))),
    }
    data.replay.R1 = r1
    h.evidence('replay-R1', r1)
    const turn2Assistants = r1.turn2History.filter((m) => m.role === 'assistant')
    h.check('R1 第 1 轮用 A、第 2 轮用 B，都经同一个内层实例：发给 B 的请求照样回放第 1 轮的 reasoning_content 与工具调用；存下的回放状态里没有 key 的痕迹；没有退化',
      r1.turnEnds.every((e) => e.kind === 'completed') && JSON.stringify(r1.keys) === '["A","A","B"]'
        && turn2Assistants.some((m) => m.reasoning_content === STEP1.reasoning && Array.isArray(m.tool_calls))
        && r1.storedReplayStates.every((s) => s === null || !JSON.stringify(s).includes('FAKE'))
        && new Set(r1.attempts.map((a) => a.instanceSerial)).size === 1 && r1.attempts.every((a) => a.replayDegraded.length === 0), r1)
  }
  const st = control.innerStats()['forge-kimi']
  h.evidence('final-stats', { innerStats: control.innerStats(), perRequestStats: control.perRequestStats })
  h.check('整个实验 forge-kimi 只建过一个内层实例；旁观 fetch 没拦过、resolveApiKey 没抛过', st.constructions === 1 && Object.keys(st.fetchRefused).length === 0 && Object.keys(st.resolveThrew).length === 0 && control.perRequestStats.constructions === 0, st)
  return data
}
