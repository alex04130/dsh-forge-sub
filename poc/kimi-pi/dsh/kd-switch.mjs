// kd-switch：d-failure-surface、d-switch-before-output、d-no-switch、d-auto-off（本模块的重试策略下）。
// 两条路由都用本模块别的路由声明的 RETRY_POLICY（normal，5 次，RATE_LIMIT 等可重试；kimi-coding 经路由设置，forge-kimi 由探针返回）。
// 假上游对 key A 在任何内容之前回下面这些样本（照 kimi-oauth-plan §6.8、接缝笔记 k-switch-before-output / k-error-shapes 拼的，不是 Kimi 的真实回答），对 B 正常回答：
//   额度用尽（该换）：q429-5h（带 retry-after 30）、q403-weekly、q429-credit、q403-monthly、x1-sse-quota（200 后流里报）、x2-429-no-envelope、x3-429-plain-text
//   不该换：n429-concurrency（带 retry-after 1）、n429-overloaded、n401-invalid-key、n403-terminated
//   两把都用尽：both-exhausted
//   自动切换关着：off-q429-5h、off-q403-weekly
//   对照（DSH 自带 kimi-coding，同一个重试策略）：builtin-q429-5h、builtin-n429-concurrency、builtin-n429-overloaded、builtin-n401、builtin-n403-terminated
// 每段记：探针从 DSH 的适配器收到了什么（抛出还是交块、哪些字段、旁观 fetch 看到的状态码与 retry-after）、它怎样判断、当前号；
// DSH 那边：模型请求几次、llm/retry 几次、request-error 的码；上游：每个请求的 key 与时刻（看 DSH 重试的间隔）。
import {
  startUpstream, turnOn, probe, headerOf, briefEvent, kimiCodingPatch, NO_TITLE_PATCH, PROBE_LINK, env,
} from './kd-lib.mjs'

export const meta = {
  id: 'kd-switch',
  item: 'd-failure-surface / d-switch-before-output / d-no-switch / d-auto-off',
  title: '出内容前的各种失败经 DSH 的 pi 适配器交到探针手里是什么样；明确额度用尽在同一次 stream() 里换 key；别的原样交给 DSH',
  timeoutMs: 480_000,
  profile: { patch: [kimiCodingPatch({ retry: 'module' }), NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: env({ retry: 'module', autoSwitch: true }),
}

const err = (status, type, message, headers = {}) => ({ httpError: { status, body: { error: { message, type } }, headers } })
const Q = {
  'q429-5h': err(429, 'exceeded_current_quota_error', "You've reached your 5-hour usage limit", { 'retry-after': '30' }),
  'q403-weekly': err(403, 'permission_error', "You've reached your weekly (7-day) usage limit"),
  'q429-credit': err(429, 'exceeded_current_quota_error', 'Your credit balance is insufficient'),
  'q403-monthly': err(403, 'permission_error', "You've reached your monthly usage limit"),
  'x1-sse-quota': { sseErrorBeforeContent: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } },
  'x2-429-no-envelope': { httpError: { status: 429, body: { code: 'exceeded_current_quota_error', message: "You've reached your 5-hour usage limit" } } },
  'x3-429-plain-text': { httpError: { status: 429, rawBody: "You've reached your 5-hour usage limit", contentType: 'text/plain' } },
}
const N = {
  'n429-concurrency': err(429, 'rate_limit_reached_error', "You've reached your concurrent request limit", { 'retry-after': '1' }),
  'n429-overloaded': err(429, 'engine_overloaded_error', 'The engine is currently overloaded, please try again later'),
  'n401-invalid-key': err(401, 'invalid_authentication_error', 'Invalid Authentication'),
  'n403-terminated': err(403, 'access_terminated_error', 'Kimi For Coding is currently only available for Coding Agents'),
}

export async function run(h) {
  const data = { cases: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const control = probe()
  data.config = { autoSwitch: control.config.autoSwitch, retryPolicy: control.config.retryPolicy }
  const agentRequests = []
  h.on('agent/request', async (payload, next) => {
    const config = await next()
    agentRequests.push({ sid: payload.agent.id, turn: payload.turn, step: payload.step, provider: config.provider })
    return config
  }, { global: true })
  const requestErrors = []
  h.on('agent/request-error', (payload, next) => {
    requestErrors.push({ sid: payload.agent?.id ?? null, failure: payload.failure ?? null, retryPolicy: payload.retryPolicy ?? null })
    return next()
  }, { global: true })

  async function oneCase(label, route, planFor, { autoSwitch = true } = {}) {
    control.configure({ autoSwitch })
    control.pool.set('A', `kd-switch ${label}: start on A`)
    const marksBefore = control.pool.read().marks.length
    const callsBefore = control.calls.length
    const n0 = up.records.length
    up.setPlan(({ keyLabel }) => planFor(keyLabel) ?? { ok: { text: `answer from ${keyLabel}` } })
    const t = await turnOn(h, route, `[${label}] please answer`, { timeoutMs: 90_000 })
    const reqs = up.since(n0)
    const S = t.sessionId
    const ev = (type) => t.events.filter((e) => e.type === type)
    const out = {
      label, route, autoSwitch, sessionId: S, turnEnd: t.endReason,
      upstream: reqs.map((r, i) => ({ n: r.n, key: r.keyLabel, outcome: r.outcome, gapMs: i === 0 ? null : r.at - reqs[i - 1].at, userAgent: headerOf(r, 'user-agent') })),
      wrapperCalls: route !== 'forge-kimi' ? null : control.calls.slice(callsBefore).map((c) => ({
        n: c.n, outcome: c.outcome,
        attempts: c.attempts.map((a) => ({ key: a.key, received: a.received, thrown: a.thrown, observed: a.observed, decision: a.decision, mark: a.mark, switch: a.switch, outcome: a.outcome, yielded: a.yielded })),
      })),
      currentAfter: route === 'forge-kimi' ? control.pool.current() : null,
      marks: route === 'forge-kimi' ? control.pool.read().marks.slice(marksBefore) : null,
      dsh: {
        agentRequests: agentRequests.filter((r) => r.sid === S).length,
        requestErrors: requestErrors.filter((r) => r.sid === S).map((r) => ({ failure: r.failure, retryPolicy: r.retryPolicy })),
        llmRetry: ev('llm/retry').map((e) => ({ retry: e.data.retry, delayMs: e.data.delayMs, code: e.data.failure?.code, providerRetryAfterMs: e.data.failure?.providerRetryAfterMs ?? null })),
        assistantAttempts: ev('assistant/attempt').length,
        requestHeaders: ev('request/header').length,
        assistantMessages: ev('assistant/message').map((e) => (e.data.message?.content ?? []).map((b) => b.text ?? '').join('')),
      },
      events: t.events.map(briefEvent),
    }
    try {
      const sessions = h.service('sessions')
      const live = await h.agent(S)
      if (typeof sessions.flush === 'function') await sessions.flush(live.session)
      const snap = await h.readSession(S)
      const logged = (snap?.events ?? snap?.log ?? [])
      out.persisted = { llmRetry: logged.filter((e) => e.type === 'llm/retry').length, requestHeaders: logged.filter((e) => e.type === 'request/header').length, assistantMessages: logged.filter((e) => e.type === 'assistant/message').length, assistantAttempts: logged.filter((e) => e.type === 'assistant/attempt').length, types: logged.map((e) => e.type) }
    } catch (error) { out.persisted = { error: String(error?.message ?? error) } }
    h.evidence(`case-${label}`, out)
    data.cases[label] = out
    return out
  }
  const keys = (r) => JSON.stringify(r.upstream.map((u) => u.key))
  const firstAttempt = (r) => r.wrapperCalls?.[0]?.attempts?.[0]

  // ── 额度用尽（自动切换开着）──
  for (const [label, answer] of Object.entries(Q)) {
    const r = await oneCase(label, 'forge-kimi', (key) => (key === 'A' ? answer : undefined))
    const a = firstAttempt(r)
    h.check(`${label}：这一轮完成、回答来自 B；上游依次 A（一次）、B；DSH 只调了探针一次 stream()，里面两次尝试；当前号换成 B`,
      r.turnEnd.kind === 'completed' && keys(r) === '["A","B"]' && r.wrapperCalls.length === 1 && r.wrapperCalls[0].attempts.length === 2
        && a?.decision?.kind === 'quota' && a?.switch?.switched === true && r.currentAfter === 'B' && /from B/.test(r.dsh.assistantMessages.join('')), r)
    h.check(`${label}：探针在交出任何块之前就收到失败——DSH 的适配器交的是 usage + finish{error}（不是抛出），failure 只有 message 与 code 两个字段`,
      a?.thrown === null && JSON.stringify(a?.received?.map((c) => c.type)) === '["usage","finish"]' && JSON.stringify(a?.received?.[1]?.failureFields) === '["message","code"]' && a?.yielded === 0, a)
    h.check(`${label}：DSH 只见一次模型请求，没有 llm/retry、assistant/attempt、request-error（活的事件与落盘日志）`,
      r.dsh.agentRequests === 1 && r.dsh.llmRetry.length === 0 && r.dsh.assistantAttempts === 0 && r.dsh.requestErrors.length === 0 && r.dsh.requestHeaders === 1
        && (r.persisted.error !== undefined || (r.persisted.llmRetry === 0 && r.persisted.assistantAttempts === 0 && r.persisted.assistantMessages === 1)), { dsh: r.dsh, persisted: r.persisted })
  }

  // ── 不该换的 ──
  for (const [label, answer] of Object.entries(N)) {
    const r = await oneCase(label, 'forge-kimi', (key) => (key === 'A' ? answer : undefined))
    const attempts = r.wrapperCalls.flatMap((c) => c.attempts)
    h.check(`${label}：探针原样交出（每次 stream() 只一次尝试、交出的就是收到的 usage+finish），B 从没用过，当前号仍是 A`,
      r.turnEnd.kind === 'error' && r.upstream.every((u) => u.key === 'A') && attempts.every((a) => a.key === 'A' && a.switch === null && a.yielded === 2 && a.decision?.kind !== 'quota') && r.currentAfter === 'A', r)
    h.check(`${label}：DSH 收到的失败与探针从 DSH 的适配器收到的逐字段相同`,
      r.dsh.requestErrors.length >= 1 && r.dsh.requestErrors.every((e, i) => JSON.stringify(e.failure) === JSON.stringify(r.wrapperCalls[i]?.attempts?.[0]?.received?.[1]?.reason?.failure)), { requestErrors: r.dsh.requestErrors, received: r.wrapperCalls.map((c) => c.attempts[0].received) })
    h.note(`${label}：DSH 的码 ${r.turnEnd.error?.code}，DSH 自己重发 ${r.dsh.llmRetry.length} 次，上游共 ${r.upstream.length} 个请求（都在 A 上），间隔 ${JSON.stringify(r.upstream.map((u) => u.gapMs))} ms`)
  }

  // ── 两把都用尽 ──
  {
    const r = await oneCase('both-exhausted', 'forge-kimi', () => Q['q429-5h'])
    h.check('both-exhausted：每次 stream() 里先 A 后 B，池里没有下一把就把 B 的失败原样交出；DSH 再按重试策略来', r.turnEnd.kind === 'error' && r.wrapperCalls[0]?.attempts?.map((a) => a.key).join() === 'A,B', r)
    h.note(`both-exhausted：DSH 的码 ${r.turnEnd.error?.code}，DSH 重发 ${r.dsh.llmRetry.length} 次，上游 ${keys(r)}，结束时当前号 ${r.currentAfter}`)
  }

  // ── 自动切换关着 ──
  for (const label of ['q429-5h', 'q403-weekly']) {
    const r = await oneCase(`off-${label}`, 'forge-kimi', (key) => (key === 'A' ? Q[label] : undefined), { autoSwitch: false })
    const attempts = r.wrapperCalls.flatMap((c) => c.attempts)
    h.check(`off-${label}：自动切换关着，额度用尽也原样交出：每次 stream() 只一次尝试（探针不重发），B 从没用过，当前号仍是 A，额度用尽照样记了标记`,
      r.turnEnd.kind === 'error' && r.upstream.every((u) => u.key === 'A') && attempts.every((a) => a.switch === null && a.decision?.kind === 'quota' && a.yielded === 2) && r.currentAfter === 'A' && r.marks.length === attempts.length, r)
    h.note(`off-${label}：DSH 的码 ${r.turnEnd.error?.code}，DSH 自己重发 ${r.dsh.llmRetry.length} 次，上游共 ${r.upstream.length} 个请求`)
  }

  // ── 对照：DSH 自带 kimi-coding，同一个重试策略 ──
  for (const [label, answer] of [['builtin-q429-5h', Q['q429-5h']], ['builtin-n429-concurrency', N['n429-concurrency']], ['builtin-n429-overloaded', N['n429-overloaded']], ['builtin-n401', N['n401-invalid-key']], ['builtin-n403-terminated', N['n403-terminated']]]) {
    const r = await oneCase(label, 'kimi-coding', () => answer)
    const forgeLabel = { 'builtin-q429-5h': 'off-q429-5h', 'builtin-n429-concurrency': 'n429-concurrency', 'builtin-n429-overloaded': 'n429-overloaded', 'builtin-n401': 'n401-invalid-key', 'builtin-n403-terminated': 'n403-terminated' }[label]
    const f = data.cases[forgeLabel]
    h.check(`${label}：自带路由的结局与 forge-kimi 的 ${forgeLabel} 相同（同一个码与消息、DSH 重发次数相同、上游请求数相同）`,
      JSON.stringify(r.turnEnd) === JSON.stringify(f.turnEnd) && r.dsh.llmRetry.length === f.dsh.llmRetry.length && r.upstream.length === f.upstream.length,
      { builtin: { turnEnd: r.turnEnd, retries: r.dsh.llmRetry.length, upstream: r.upstream.length }, forge: { turnEnd: f.turnEnd, retries: f.dsh.llmRetry.length, upstream: f.upstream.length } })
  }
  data.poolFile = control.pool.read()
  h.evidence('pool-file', data.poolFile)
  return data
}
