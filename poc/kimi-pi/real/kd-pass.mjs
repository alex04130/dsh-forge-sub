// kd-pass（第 12 步，4.7 表 kd-pass（R1）、kd-after-output、kd-reuse-pass）：真模块，两条路由同一个重试策略（本模块的 RETRY_POLICY）。
//   P  同一份脚本化的上游回答（推理 + 正文 + 一个工具调用 + 带 cached_tokens 的用量；工具跑完第 2 步正文；第 2 轮回放推理与工具结果），
//      分别经 kimi-coding 与 forge-kimi（当前 key 一直是 A）跑：会话事件逐字段比（会话 id、时间、uuid、取样时刻、路由名换成占位），
//      不换路由名时的差别只是路由名；上游三个请求体逐字段比、头逐个比（只差 authorization）。
//      同时数进程里活着的 PiAiAdapter（v8.queryObjects，先 GC）：forge-kimi 的三次尝试前后都是同一个实例（只多 1 个、不涨）。
//   R1 回放状态与换 key：forge-kimi 第 1 轮用 A（推理 + 工具调用），两轮之间 setCurrent B，第 2 轮用 B：发给 B 的请求照样回放第 1 轮的
//      reasoning_content 与工具调用，请求体与 P 的第 3 个相同；DSH 存下的回放状态里没有 key 的痕迹。
//   A  出第一块内容之后失败（开着自动切换）：上游 (a) 直接断连接，(b) 在 SSE 里报额度用尽。两条路由各一次，比会话事件、结局、上游请求数；
//      (b) 里 forge-kimi 把当前 key 换成 B（切号一条），但这一次不重发。
import {
  SANDBOX, PROFILE, ENV, ROUTE, BUILTIN, installedParts, liveCount,
  startUpstream, installRedirect, prepare, kimiWarnings, switchesFile, turnOn, diffHeaders, jsonDiff, normalizeEvents, normalizeBody,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-pass',
  item: '4.7 kd-pass（R1）/ kd-after-output / kd-reuse-pass',
  title: '真模块：同一份上游回答经 kimi-coding 与 forge-kimi 的会话事件与请求体逐字段比；两轮之间换 key 的回放；出内容后的失败',
  timeoutMs: 400_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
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
/** 请求体里的历史，只留角色、正文开头、推理、工具调用（看回放用）。 */
const historyShape = (body) => (body?.messages ?? []).filter((m) => m.role !== 'system').map((m) => ({
  role: m.role,
  content: typeof m.content === 'string' ? m.content.slice(0, 80) : '[parts]',
  ...(m.reasoning_content === undefined ? {} : { reasoning_content: m.reasoning_content }),
  ...(m.tool_calls === undefined ? {} : { tool_calls: m.tool_calls }),
  ...(m.tool_call_id === undefined ? {} : { tool_call_id: m.tool_call_id }),
}))

export async function run(h) {
  const data = { pass: {}, replay: {}, after: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const f = await prepare(h, { autoSwitch: false })
  const parts = await installedParts()
  h.registerTool({
    name: 'kd_echo',
    description: 'Echo the given text back (kd test tool).',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    execute: async ({ text }) => `echo: ${text}`,
  })

  // ── P ──
  up.setPlan(passPlan)
  const runRoute = async (route) => {
    await f.setCurrent('A')
    const n0 = up.records.length
    const t1 = await turnOn(h, route, 'd-pass-through: please echo hello')
    const t2 = await turnOn(h, route, 'd-pass-through: second turn please', { sessionId: t1.sessionId })
    return { route, sessionId: t1.sessionId, turnEnds: [t1.endReason, t2.endReason], events: h.events(t1.sessionId), requests: up.since(n0) }
  }
  const builtin = await runRoute(BUILTIN)
  data.pass.liveBeforeForge = liveCount(parts.PiAiAdapter)
  const forge = await runRoute(ROUTE)
  data.pass.liveAfterForge = liveCount(parts.PiAiAdapter)
  const nb = normalizeEvents(builtin.events, { route: BUILTIN, sessionId: builtin.sessionId })
  const nf = normalizeEvents(forge.events, { route: ROUTE, sessionId: forge.sessionId })
  const rb = normalizeEvents(builtin.events, { route: '\u0000', sessionId: builtin.sessionId })
  const rf = normalizeEvents(forge.events, { route: '\u0000', sessionId: forge.sessionId })
  data.pass.routeNameDiff = jsonDiff(rb, rf)
  data.pass.routeNameDiffAllRouteName = data.pass.routeNameDiff.every((d) => typeof d.a === 'string' && typeof d.b === 'string' && d.a.split(BUILTIN).join('X') === d.b.split(ROUTE).join('X'))
  data.pass.turnEnds = { builtin: builtin.turnEnds, forge: forge.turnEnds }
  data.pass.eventDiff = jsonDiff(nb, nf)
  data.pass.bodyDiffs = builtin.requests.map((r, i) => ({ request: i + 1, diffs: forge.requests[i] === undefined ? 'missing' : jsonDiff(normalizeBody(r.body), normalizeBody(forge.requests[i].body)) }))
  data.pass.headerDiffs = builtin.requests.map((r, i) => (forge.requests[i] === undefined ? 'missing' : diffHeaders(r, forge.requests[i]).diffs.map((d) => (d.header === 'authorization' ? { header: d.header } : d))))
  data.pass.forgeKeys = forge.requests.map((r) => r.keyLabel)
  data.pass.thirdRequestHistory = { builtin: historyShape(builtin.requests[2]?.body), forge: historyShape(forge.requests[2]?.body) }
  data.pass.replayStates = nf.filter((e) => e.type === 'assistant/message').map((e) => e.data?.message?.source?.replayState ?? null)
  h.evidence('pass-events-builtin', nb)
  h.evidence('pass-events-forge', nf)
  h.evidence('pass-diff', { eventDiff: data.pass.eventDiff, routeNameDiff: data.pass.routeNameDiff, bodyDiffs: data.pass.bodyDiffs, headerDiffs: data.pass.headerDiffs, thirdRequestHistory: data.pass.thirdRequestHistory })
  h.check('P 两条路由的两轮都正常结束，上游各收到 3 个请求（forge-kimi 的三个都带 A）',
    [...builtin.turnEnds, ...forge.turnEnds].every((e) => e.kind === 'completed') && builtin.requests.length === 3 && forge.requests.length === 3 && JSON.stringify(data.pass.forgeKeys) === '["A","A","A"]', { turnEnds: data.pass.turnEnds, forgeKeys: data.pass.forgeKeys })
  h.check('P 会话事件逐字段相同（会话 id、时间、uuid、取样时刻、路由名换成占位之后）', data.pass.eventDiff.length === 0, data.pass.eventDiff.slice(0, 40))
  h.check('P 不换路由名时的差别全都只是路由名本身（kimi-coding ↔ forge-kimi）', data.pass.routeNameDiff.length > 0 && data.pass.routeNameDiffAllRouteName, { count: data.pass.routeNameDiff.length, paths: data.pass.routeNameDiff.map((d) => d.path).slice(0, 40) })
  h.check('P 上游收到的 3 个请求体逐字段相同（含第 2、3 次里回放的 reasoning_content 与工具调用）', data.pass.bodyDiffs.every((d) => Array.isArray(d.diffs) && d.diffs.length === 0), data.pass.bodyDiffs)
  const unexpectedHeaders = data.pass.headerDiffs.flatMap((d) => (d === 'missing' ? ['missing'] : d.filter((x) => x.header !== 'authorization')))
  h.check('P 请求头只差 authorization（user-agent、content-length 都相同）', unexpectedHeaders.length === 0, data.pass.headerDiffs)
  h.check('kd-reuse-pass：forge-kimi 三次尝试前后进程里活着的 PiAiAdapter 只多 1 个（同一个实例，没有按请求建）',
    typeof data.pass.liveBeforeForge === 'number' && data.pass.liveAfterForge === data.pass.liveBeforeForge + 1, { before: data.pass.liveBeforeForge, after: data.pass.liveAfterForge })

  // ── R1：回放状态与换 key ──
  {
    await f.setCurrent('A')
    const n0 = up.records.length
    const t1 = await turnOn(h, ROUTE, 'd-pass-through: please echo hello')
    await f.setCurrent('B')
    const t2 = await turnOn(h, ROUTE, 'd-pass-through: second turn please', { sessionId: t1.sessionId })
    const reqs = up.since(n0)
    const evs = h.events(t1.sessionId).filter((e) => e.type === 'assistant/message')
    const stored = evs.map((e) => e.data?.message?.source?.replayState ?? null)
    data.replay = {
      turnEnds: [t1.endReason, t2.endReason],
      keys: reqs.map((r) => r.keyLabel),
      turn2History: historyShape(reqs[2]?.body),
      turn2BodyVsP: forge.requests[2] === undefined || reqs[2] === undefined ? null : jsonDiff(normalizeBody(forge.requests[2].body), normalizeBody(reqs[2].body)).map((d) => ({ path: d.path, P: typeof d.a === 'string' ? d.a.slice(0, 120) : d.a, here: typeof d.b === 'string' ? d.b.slice(0, 120) : d.b })),
      storedReplayStates: stored,
      storedReplayHasKeyTrace: stored.some((s) => s !== null && /FAKE|sk-kimi|forge-key/.test(JSON.stringify(s))),
    }
    h.evidence('replay-R1', data.replay)
    const turn2Assistants = data.replay.turn2History.filter((m) => m.role === 'assistant')
    h.check('R1 第 1 轮用 A、两轮之间 setCurrent B、第 2 轮用 B：发给 B 的请求照样回放第 1 轮的 reasoning_content 与工具调用；DSH 存下的回放状态里没有 key 的痕迹',
      data.replay.turnEnds.every((e) => e.kind === 'completed') && JSON.stringify(data.replay.keys) === '["A","A","B"]'
        && turn2Assistants.some((m) => m.reasoning_content === STEP1.reasoning && Array.isArray(m.tool_calls)) && !data.replay.storedReplayHasKeyTrace, data.replay)
    h.note(`R1 第 2 轮发给 B 的请求体与 P 里第 3 个（一直是 A）的差别：${JSON.stringify(data.replay.turn2BodyVsP.map((d) => d.path))}`)
  }

  // ── A：出第一块内容之后失败（开着自动切换）──
  await f.setAutoSwitch(true)
  const afterCases = [
    { label: 'destroy', answer: { failAfterFirst: { text: 'Partial answer that will be cut', how: 'destroy' } } },
    { label: 'sse-quota', answer: { failAfterFirst: { text: 'Partial answer then quota', how: 'sse-error', error: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } } } },
  ]
  for (const c of afterCases) {
    up.setPlan(() => c.answer)
    const perRoute = {}
    for (const route of [BUILTIN, ROUTE]) {
      for (const k of ['A', 'B']) await f.clearCooldown(k)
      await f.setCurrent('A')
      const switchesBefore = switchesFile(h).filter((s) => s.by === 'auto').length
      const n0 = up.records.length
      const t = await turnOn(h, route, `d-after-output (${c.label}): please answer`, { timeoutMs: 120_000 })
      const reqs = up.since(n0)
      perRoute[route] = {
        sessionId: t.sessionId, turnEnd: t.endReason, upstream: reqs.map((r) => ({ key: r.keyLabel, outcome: r.outcome })),
        events: normalizeEvents(t.events, { route, sessionId: t.sessionId }),
        llmRetry: t.events.filter((e) => e.type === 'llm/retry').length,
        currentAfter: route === ROUTE ? await f.current() : null,
        autoSwitches: route === ROUTE ? switchesFile(h).filter((s) => s.by === 'auto').slice(switchesBefore) : null,
      }
    }
    const b = perRoute[BUILTIN]
    const fk = perRoute[ROUTE]
    const diff = jsonDiff(b.events, fk.events)
    data.after[c.label] = { builtin: { turnEnd: b.turnEnd, upstream: b.upstream, llmRetry: b.llmRetry }, forge: { turnEnd: fk.turnEnd, upstream: fk.upstream, llmRetry: fk.llmRetry, currentAfter: fk.currentAfter, autoSwitches: fk.autoSwitches }, eventDiff: diff }
    h.evidence(`after-${c.label}`, { builtinEvents: b.events, forgeEvents: fk.events, ...data.after[c.label] })
    h.check(`A-${c.label} 两条路由的结局（码与消息）相同、DSH 重试次数相同、上游请求数相同；forge-kimi 自己没有重发（上游请求数不比自带路由多）`,
      b.turnEnd.kind === 'error' && JSON.stringify(b.turnEnd) === JSON.stringify(fk.turnEnd) && b.llmRetry === fk.llmRetry && b.upstream.length === fk.upstream.length, data.after[c.label])
    h.check(`A-${c.label} 会话事件逐字段相同（占位之后）`, diff.length === 0, diff.slice(0, 30))
    if (c.label === 'sse-quota') {
      h.check('A-sse-quota forge-kimi 认出出内容后的额度用尽：当前 key 换成 B（切号一条 by:auto），这一次没有重发（上游只有 A 一个）',
        fk.currentAfter === 'B' && fk.autoSwitches.length === 1 && JSON.stringify(fk.upstream.map((u) => u.key)) === '["A"]', data.after[c.label].forge)
    } else {
      h.note(`A-destroy：两条路由 DSH 各重试 ${b.llmRetry} / ${fk.llmRetry} 次，上游 ${b.upstream.length} / ${fk.upstream.length} 个；forge-kimi 结束时当前 key ${fk.currentAfter}`)
    }
  }
  data.warnings = await kimiWarnings(f)
  h.check('整个实验里 describe() 没有 forge-kimi 的告警（内层拒绝计数为 0）', data.warnings.length === 0, data.warnings)
}
