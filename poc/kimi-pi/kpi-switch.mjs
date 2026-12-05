// kpi-switch：k-switch-before-output。假上游对 key A 在任何内容之前回额度用尽（Kimi 的状态码与正文，kimi-oauth-plan §6.8），
// 对 key B 正常回答。forge-kimi 的适配器在交出任何东西之前就看到这个失败（pi 的一个 error 事件），把池的当前号换成 B，
// 在同一次 stream() 里用 B 重发。看：这一轮正常结束；DSH 只发了一次模型请求，没有 llm/retry、assistant/attempt、request-error；
// 上游对 A 只收到一次（pi 库自己没重试）。另有几段对照：
//   - 不该换号的两种（并发限制、客户端被拒）：不换、不重发，失败原样交给 DSH；
//   - 两把都额度用尽：不再有可换的号，失败交给 DSH；
//   - 同一个额度错误发生在 DSH 自带的 kimi-coding 上：DSH 怎样分类、怎样结束（它只有一把 key）。
import { startUpstream, turnOn, probe, headerOf, briefEvent, KIMI_CODING_PATCH, NO_TITLE_PATCH, PROBE_LINK, ENV } from './kpi-lib.mjs'

export const meta = {
  id: 'kpi-switch',
  item: 'k-switch-before-output',
  title: '出内容前额度用尽：forge-kimi 在同一次 stream() 里换 key 重发，DSH 不察觉，pi 不自己重试',
  timeoutMs: 240_000,
  profile: { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: ENV,
}

const kimiError = (status, type, message, headers = {}) => ({ httpError: { status, body: { error: { message, type } }, headers } })
const QUOTA_CASES = [
  { label: 'q429-5h', answer: kimiError(429, 'exceeded_current_quota_error', "You've reached your 5-hour usage limit", { 'retry-after': '30' }) },
  { label: 'q403-weekly', answer: kimiError(403, 'permission_error', "You've reached your weekly (7-day) usage limit") },
  { label: 'q429-credit', answer: kimiError(429, 'exceeded_current_quota_error', 'Your credit balance is insufficient') },
  { label: 'q403-monthly', answer: kimiError(403, 'permission_error', "You've reached your monthly usage limit") },
]
const NO_SWITCH_CASES = [
  { label: 'n429-concurrency', answer: kimiError(429, 'rate_limit_reached_error', "You've reached your concurrent request limit") },
  { label: 'n403-terminated', answer: kimiError(403, 'access_terminated_error', 'Kimi For Coding is currently only available for Coding Agents') },
]

export async function run(h) {
  const data = { cases: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const control = probe()
  const agentRequests = []
  h.on('agent/request', async (payload, next) => {
    const config = await next()
    agentRequests.push({ sid: payload.agent.id, turn: payload.turn, step: payload.step, provider: config.provider })
    return config
  }, { global: true })
  const requestErrors = []
  h.on('agent/request-error', (payload, next) => {
    requestErrors.push({ sid: payload.agent?.id ?? null, code: payload.failure?.code ?? null, message: payload.failure?.message ?? null })
    return next()
  }, { global: true })

  async function oneCase(label, route, planFor) {
    control.pool.set('A', `experiment ${label}: start on A`)
    const callsBefore = control.calls.length
    const n0 = up.records.length
    up.setPlan(({ keyLabel }) => planFor(keyLabel) ?? { ok: { text: `answer from ${keyLabel}` } })
    const t = await turnOn(h, route, `[${label}] please answer`)
    const reqs = up.since(n0)
    const S = t.sessionId
    const out = {
      label, route, sessionId: S, turnEnd: t.endReason,
      upstream: reqs.map((r) => ({ n: r.n, key: r.keyLabel, outcome: r.outcome, userAgent: headerOf(r, 'user-agent') })),
      adapter: control.calls.slice(callsBefore).map((c) => ({ n: c.n, outcome: c.outcome, attempts: c.attempts.map((a) => ({ key: a.key, status: a.status, retryAfter: a.responseHeaders?.['retry-after'] ?? null, outcome: a.outcome, decision: a.decision ? { action: a.decision.action, why: a.decision.why, type: a.decision.type } : null, switch: a.switch ?? null, dshCodeIfPassed: a.failure?.code ?? null })) })),
      currentAfter: control.pool.current(),
      dsh: {
        agentRequests: agentRequests.filter((r) => r.sid === S).length,
        requestErrors: requestErrors.filter((r) => r.sid === S),
        llmRetry: t.events.filter((e) => e.type === 'llm/retry').length,
        assistantAttempts: t.events.filter((e) => e.type === 'assistant/attempt').length,
        assistantMessages: t.events.filter((e) => e.type === 'assistant/message').map((e) => (e.data.message?.content ?? []).map((b) => b.text ?? '').join('')),
        requestHeaders: t.events.filter((e) => e.type === 'request/header').length,
      },
      events: t.events.map(briefEvent),
    }
    // 落盘日志里再数一次（冷读）
    try {
      const sessions = h.service('sessions')
      const live = await h.agent(S)
      if (typeof sessions.flush === 'function') await sessions.flush(live.session)
      const snap = await h.readSession(S)
      const logged = (snap?.events ?? snap?.log ?? [])
      out.persisted = { types: logged.map((e) => e.type), llmRetry: logged.filter((e) => e.type === 'llm/retry').length, requestHeaders: logged.filter((e) => e.type === 'request/header').length, assistantMessages: logged.filter((e) => e.type === 'assistant/message').length, assistantAttempts: logged.filter((e) => e.type === 'assistant/attempt').length }
    } catch (error) { out.persisted = { error: String(error?.message ?? error) } }
    h.evidence(`case-${label}`, out)
    data.cases[label] = out
    return out
  }

  for (const c of QUOTA_CASES) {
    const r = await oneCase(c.label, 'forge-kimi', (key) => (key === 'A' ? c.answer : undefined))
    h.check(`${c.label}：这一轮正常结束，回答来自 B；上游依次收到 A（一次，pi 没有自己重试）、B；适配器只被 DSH 调了一次 stream()，里面两次尝试；当前号换成 B`,
      r.turnEnd.kind === 'completed' && JSON.stringify(r.upstream.map((u) => u.key)) === '["A","B"]' && r.adapter.length === 1 && r.adapter[0].attempts.length === 2
        && r.adapter[0].attempts[0].decision?.action === 'switch' && r.currentAfter === 'B' && /from B/.test(r.dsh.assistantMessages.join('')), r)
    h.check(`${c.label}：DSH 只看到一次模型请求，没有 llm/retry、assistant/attempt、request-error（活的事件与落盘日志都是）`,
      r.dsh.agentRequests === 1 && r.dsh.llmRetry === 0 && r.dsh.assistantAttempts === 0 && r.dsh.requestErrors.length === 0 && r.dsh.requestHeaders === 1
        && (r.persisted.error !== undefined || (r.persisted.llmRetry === 0 && r.persisted.assistantAttempts === 0 && r.persisted.assistantMessages === 1)), { dsh: r.dsh, persisted: r.persisted })
  }
  for (const c of NO_SWITCH_CASES) {
    const r = await oneCase(c.label, 'forge-kimi', (key) => (key === 'A' ? c.answer : undefined))
    h.check(`${c.label}（不该换号）：不换、不重发；上游只收到 A 一次；失败原样交给 DSH，这一轮以错误结束；当前号仍是 A`,
      r.turnEnd.kind === 'error' && JSON.stringify(r.upstream.map((u) => u.key)) === '["A"]' && r.currentAfter === 'A' && r.dsh.requestErrors.length === 1, r)
  }
  {
    const r = await oneCase('both-exhausted', 'forge-kimi', () => QUOTA_CASES[0].answer)
    h.check('both-exhausted：A、B 都额度用尽 → 各试一次、没有可换的号，失败交给 DSH，这一轮以错误结束', r.turnEnd.kind === 'error' && JSON.stringify(r.upstream.map((u) => u.key)) === '["A","B"]' && r.dsh.requestErrors.length === 1, r)
  }
  {
    // 对照：同一个额度错误打在 DSH 自带的 kimi-coding 上（它只有进程环境里那一把 key）
    const r = await oneCase('builtin-q429', 'kimi-coding', () => QUOTA_CASES[0].answer)
    data.builtinControl = { turnEnd: r.turnEnd, requestErrors: r.dsh.requestErrors, upstream: r.upstream }
    h.note(`对照：自带 kimi-coding 遇到同一个 429 额度错误，DSH 分类为 ${r.dsh.requestErrors.map((e) => e.code).join(',')}，这一轮 ${JSON.stringify(r.turnEnd)}`)
  }
  data.poolFile = control.pool.read()
  h.evidence('pool-file', data.poolFile)
  return data
}
