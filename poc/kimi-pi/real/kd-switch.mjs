// kd-switch（第 12 步，4.7 表 kd-switch 的七行）：真模块，两条路由都在本模块的 RETRY_POLICY 下（5 次；kimi-coding 经路由设置）。
// 假上游对 key A 在任何内容之前回下面这些样本（照笔记拼的，不是 Kimi 的真实回答），对 B 正常回答：
//   额度用尽：q429-5h（retry-after 30）、q403-weekly、q429-credit、q403-monthly、x1-sse-quota（200 后流里报）、x2-429-no-envelope、x3-429-plain-text
//   不是额度：n429-concurrency（retry-after 1）、n429-overloaded、n401-invalid-key、n403-terminated
// 每一段开头：清掉 A、B 的冷却，当前 key 设回 A，自动切换照这一段设。看：这一轮的结局、上游每个请求的 key、DSH 的 agent/request 与 llm/retry、
// 当前 key、切号记录（临时 home 里本模块的 accounts.json，by:'auto' 的那几条）、盘点里 A 的标记、冷却。
//   1 开着，七种额度样子：A、B 各一次，DSH 只见一次请求、没有 llm/retry；当前 key 换成 B；一条 {by:'auto', reason:'quota-exhausted'}
//   2 关着（缺省），429 额度：ACCOUNT_QUOTA，上游 1 个，DSH 不重试；当前 key 不动，没有切号记录；下一轮不落到 B，ACCOUNT_QUOTA，上游 0 个
//   3 两把都用尽（开着、不带 retry-after）：A、B 各一次，然后 ACCOUNT_QUOTA，上游共 2 个；带 retry-after 30 的：交 RATE_LIMIT、DSH 等约 30 秒再试，
//     期间上游 0 个（再试的那一次让它成功，好收尾）
//   4 限并发、上游忙、401、403（开着）：两种 429 在 A 上重试 5 次、6 个请求，B 没用过，当前 key 不动；401 一个请求，A 标成要更换 key、冷却 1 小时；
//     403 一个请求，什么都不标。另与自带 kimi-coding 同一个样本比：码与消息、DSH 重试次数、上游请求数相同
//   5 401 之后的下一轮（开着、关着各一次）：不落到 B，以 AUTH 结束，上游 0 个；当前 key 仍是 A；面板上 A 标着要更换 key。
//     给 A 换一个值（经面板的填 key，credentialsSet）之后，下一轮又用 A（新值）
//   6 当前 key 读数显示用尽（开着）：假上游的 /usages 让 A 回 5 小时窗口 100% 已用，先 refresh：落到 B，这一轮完成，上游只有 B；当前 key 仍是 A，
//     没有切号记录。关着时同一情形：ACCOUNT_QUOTA，上游 0 个
import {
  SANDBOX, PROFILE, ENV, ROUTE, BUILTIN, KEYS, REFS, ACCOUNT,
  startUpstream, installRedirect, prepare, kimiWarnings, kimiAccountsView, switchesFile, turnOn, turnSummary, headerOf, briefEvent, exhaustedUsages, usagesFixture,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-switch',
  item: '4.7 kd-switch（开着七种额度 / 关着 / 两把都用尽 / 不是额度 / 401 之后 / 读数显示用尽）',
  title: '真模块：明确额度用尽在同一次 stream() 里换 key（开着）；关着、两把都用尽、别的失败、401 之后、读数用尽各自怎样',
  timeoutMs: 600_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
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
const QUOTA_NO_RA = err(429, 'exceeded_current_quota_error', "You've reached your 5-hour usage limit")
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
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const f = await prepare(h, { autoSwitch: false })
  const agentRequests = []
  h.on('agent/request', async (payload, next) => {
    const config = await next()
    agentRequests.push({ sid: payload.agent.id, provider: config.provider })
    return config
  }, { global: true })
  const requestErrors = []
  h.on('agent/request-error', (payload, next) => {
    requestErrors.push({ sid: payload.agent?.id ?? null, failure: payload.failure ?? null })
    return next()
  }, { global: true })
  const autoSwitches = () => switchesFile(h).filter((s) => s.by === 'auto')

  async function reset({ autoSwitch }) {
    for (const k of ['A', 'B']) await f.clearCooldown(k)
    await f.setCurrent('A')
    await f.setAutoSwitch(autoSwitch)
  }

  async function oneCase(label, route, planFor, { autoSwitch = true, sessionId, noReset = false, timeoutMs = 120_000 } = {}) {
    if (!noReset) await reset({ autoSwitch })
    const switchesBefore = autoSwitches().length
    const n0 = up.records.length
    up.setPlan(({ keyLabel, nForKey }) => planFor(keyLabel, nForKey) ?? { ok: { text: `answer from ${keyLabel}` } })
    const t = await turnOn(h, route, `[${label}] please answer`, { timeoutMs, ...(sessionId === undefined ? {} : { sessionId }) })
    const reqs = up.since(n0)
    const S = t.sessionId
    const out = {
      label, route, autoSwitch, sessionId: S, turnEnd: t.endReason,
      upstream: reqs.map((r, i) => ({ n: r.n, key: r.keyLabel, outcome: r.outcome, gapMs: i === 0 ? null : r.at - reqs[i - 1].at, userAgent: headerOf(r, 'user-agent') })),
      currentAfter: route === ROUTE ? await f.current() : null,
      autoSwitchRecords: route === ROUTE ? autoSwitches().slice(switchesBefore) : null,
      cooldowns: route === ROUTE ? await f.cooldowns() : null,
      accounts: route === ROUTE ? await kimiAccountsView(f) : null,
      dsh: {
        agentRequests: agentRequests.filter((r) => r.sid === S).length,
        requestErrors: requestErrors.filter((r) => r.sid === S).map((r) => r.failure),
        ...turnSummary(t),
      },
      events: t.events.map(briefEvent),
    }
    data.cases[label] = out
    h.evidence(`case-${label}`, out)
    return out
  }
  const keys = (r) => JSON.stringify(r.upstream.map((u) => u.key))

  // ── 1 开着，七种额度样子 ──
  for (const [label, answer] of Object.entries(Q)) {
    const r = await oneCase(`on-${label}`, ROUTE, (key) => (key === 'A' ? answer : undefined), { autoSwitch: true })
    h.check(`1 ${label}（开着）：这一轮完成、回答来自 B；上游依次 A、B 各一次；DSH 只见一次模型请求，没有 llm/retry、assistant/attempt、request-error；当前 key 换成 B；切号记录一条 {by:'auto', reason:'quota-exhausted'} A→B`,
      r.turnEnd.kind === 'completed' && keys(r) === '["A","B"]' && /from B/.test(r.dsh.text) && r.dsh.agentRequests === 1 && r.dsh.llmRetry.length === 0 && r.dsh.assistantAttempts === 0
        && r.dsh.requestErrors.length === 0 && r.currentAfter === 'B' && r.autoSwitchRecords.length === 1 && r.autoSwitchRecords[0].reason === 'quota-exhausted' && r.autoSwitchRecords[0].from === 'A' && r.autoSwitchRecords[0].to === 'B',
      { end: r.turnEnd, upstream: r.upstream, dsh: { ...r.dsh, text: r.dsh.text }, currentAfter: r.currentAfter, autoSwitchRecords: r.autoSwitchRecords })
  }

  // ── 2 关着（缺省），429 额度 ──
  {
    const r = await oneCase('off-q429-5h', ROUTE, (key) => (key === 'A' ? Q['q429-5h'] : undefined), { autoSwitch: false })
    const next = await oneCase('off-q429-5h-next-turn', ROUTE, (key) => (key === 'A' ? Q['q429-5h'] : undefined), { autoSwitch: false, noReset: true })
    h.check('2 关着（缺省）、A 回 429 额度：这一轮以 ACCOUNT_QUOTA 结束，上游只有 A 一个请求，DSH 不重试（没有 llm/retry）；当前 key 仍是 A，没有切号记录；A 记了额度冷却',
      r.turnEnd.kind === 'error' && r.turnEnd.error?.code === 'ACCOUNT_QUOTA' && keys(r) === '["A"]' && r.dsh.llmRetry.length === 0 && r.currentAfter === 'A' && r.autoSwitchRecords.length === 0
        && r.cooldowns.some((c) => c.key === 'A' && c.reason === 'QUOTA_EXCEEDED'),
      { end: r.turnEnd, upstream: r.upstream, llmRetry: r.dsh.llmRetry, currentAfter: r.currentAfter, autoSwitchRecords: r.autoSwitchRecords, cooldowns: r.cooldowns })
    h.check('2 关着、下一轮（A 还在额度冷却）：不落到 B，以 ACCOUNT_QUOTA 结束，上游 0 个，DSH 不重试；当前 key 仍是 A',
      next.turnEnd.kind === 'error' && next.turnEnd.error?.code === 'ACCOUNT_QUOTA' && next.upstream.length === 0 && next.dsh.llmRetry.length === 0 && next.currentAfter === 'A',
      { end: next.turnEnd, upstream: next.upstream, llmRetry: next.dsh.llmRetry })
  }

  // ── 3 两把都用尽 ──
  {
    const r = await oneCase('both-exhausted', ROUTE, () => QUOTA_NO_RA, { autoSwitch: true })
    h.check('3 两把都用尽（开着、不带 retry-after）：A、B 各一次，然后以 ACCOUNT_QUOTA 结束；上游共 2 个，DSH 不重试；当前 key 换到 B（切号一条）',
      r.turnEnd.kind === 'error' && r.turnEnd.error?.code === 'ACCOUNT_QUOTA' && keys(r) === '["A","B"]' && r.dsh.llmRetry.length === 0 && r.currentAfter === 'B' && r.autoSwitchRecords.length === 1,
      { end: r.turnEnd, upstream: r.upstream, llmRetry: r.dsh.llmRetry, currentAfter: r.currentAfter, autoSwitchRecords: r.autoSwitchRecords })
    const t0 = Date.now()
    const raStart = up.records.length
    const ra = await oneCase('both-exhausted-retry-after-30', ROUTE, () => {
      // 第一次 stream()：A、B 都回额度（retry-after 30）；DSH 等过之后的再试：正常回答
      const quota = err(429, 'exceeded_current_quota_error', "You've reached your 5-hour usage limit", { 'retry-after': '30' })
      const firstRound = up.records.filter((x) => x.n > raStart).length <= 2
      return firstRound ? quota : undefined
    }, { autoSwitch: true, timeoutMs: 120_000 })
    const gap = ra.upstream[2]?.gapMs ?? null
    data.retryAfter30 = { gapMs: gap, totalMs: Date.now() - t0, llmRetry: ra.dsh.llmRetry }
    h.check('3 两把都用尽、样本带 retry-after 30（开着）：第一次 A、B 各一次后交 RATE_LIMIT（等约 30 秒），DSH 照办；等的这段时间上游 0 个请求；再试那一次成功，这一轮完成',
      ra.dsh.llmRetry.length === 1 && ra.dsh.llmRetry[0].code === 'RATE_LIMIT' && ra.dsh.llmRetry[0].delayMs >= 25_000 && ra.dsh.llmRetry[0].delayMs <= 35_000
        && JSON.stringify(ra.upstream.slice(0, 2).map((u) => u.key)) === '["A","B"]' && ra.upstream.length === 3 && gap !== null && gap >= 25_000 && ra.turnEnd.kind === 'completed',
      { end: ra.turnEnd, upstream: ra.upstream, llmRetry: ra.dsh.llmRetry })
  }

  // ── 4 不是额度（开着） ──
  for (const [label, answer] of Object.entries(N)) {
    const r = await oneCase(`on-${label}`, ROUTE, (key) => (key === 'A' ? answer : undefined), { autoSwitch: true })
    // 自带路由的对照不动本模块的号池（不清冷却、不设当前 key）：401 之后的下一轮要看的正是 A 的冷却
    const b = await oneCase(`builtin-${label}`, BUILTIN, () => answer, { autoSwitch: true, noReset: true })
    const a = r.accounts.find((x) => x.key === 'A') ?? null
    if (label.startsWith('n429')) {
      h.check(`4 ${label}（开着）：不换 key，原样交给 DSH：RATE_LIMIT，DSH 在 A 上重试 5 次、上游 6 个请求都是 A；B 没用过；当前 key 仍是 A；没有切号记录、没有冷却`,
        r.turnEnd.kind === 'error' && r.turnEnd.error?.code === 'RATE_LIMIT' && r.upstream.length === 6 && r.upstream.every((u) => u.key === 'A') && r.dsh.llmRetry.length === 5
          && r.currentAfter === 'A' && r.autoSwitchRecords.length === 0 && r.cooldowns.length === 0,
        { end: r.turnEnd, upstream: r.upstream.map((u) => u.key), llmRetry: r.dsh.llmRetry.length, currentAfter: r.currentAfter, cooldowns: r.cooldowns })
    } else if (label === 'n401-invalid-key') {
      h.check('4 n401（开着）：一个请求，以 AUTH 结束；B 没用过；当前 key 仍是 A；盘点里 A 标成要更换 key（needsLogin），A 有一小时的 AUTH 冷却',
        r.turnEnd.kind === 'error' && r.turnEnd.error?.code === 'AUTH' && keys(r) === '["A"]' && r.currentAfter === 'A' && a?.needsLogin === true
          && r.cooldowns.some((c) => c.key === 'A' && c.reason === 'AUTH' && c.untilInMs > 55 * 60_000), { end: r.turnEnd, upstream: r.upstream, accountA: a, cooldowns: r.cooldowns })
    } else {
      h.check('4 n403-terminated（开着）：一个请求，以 AUTH 结束；B 没用过；当前 key 仍是 A；什么都不标（没有冷却、不标要更换 key）',
        r.turnEnd.kind === 'error' && r.turnEnd.error?.code === 'AUTH' && keys(r) === '["A"]' && r.currentAfter === 'A' && r.cooldowns.length === 0 && a?.needsLogin !== true,
        { end: r.turnEnd, upstream: r.upstream, accountA: a, cooldowns: r.cooldowns })
    }
    h.check(`4 ${label}：与自带 kimi-coding 同一个样本、同一个策略比——结局（码与消息）逐字相同、DSH 重试次数相同、上游请求数相同；DSH 收到的失败（agent/request-error）逐字相同`,
      JSON.stringify(r.turnEnd) === JSON.stringify(b.turnEnd) && r.dsh.llmRetry.length === b.dsh.llmRetry.length && r.upstream.length === b.upstream.length
        && JSON.stringify(r.dsh.requestErrors) === JSON.stringify(b.dsh.requestErrors),
      { forge: { end: r.turnEnd, retries: r.dsh.llmRetry.length, upstream: r.upstream.length, requestErrors: r.dsh.requestErrors }, builtin: { end: b.turnEnd, retries: b.dsh.llmRetry.length, upstream: b.upstream.length, requestErrors: b.dsh.requestErrors } })
    if (label === 'n401-invalid-key') {
      // ── 5 401 之后的下一轮（开着、关着各一次）──
      for (const autoSwitch of [true, false]) {
        await f.setAutoSwitch(autoSwitch)
        const next = await oneCase(`after-401-next-turn-${autoSwitch ? 'on' : 'off'}`, ROUTE, () => undefined, { autoSwitch, noReset: true })
        const accA = next.accounts.find((x) => x.key === 'A') ?? null
        h.check(`5 401 之后的下一轮（${autoSwitch ? '开着' : '关着'}）：不落到 B，以 AUTH 结束，上游 0 个；当前 key 仍是 A；A 仍标着要更换 key`,
          next.turnEnd.kind === 'error' && next.turnEnd.error?.code === 'AUTH' && next.upstream.length === 0 && next.currentAfter === 'A' && accA?.needsLogin === true,
          { end: next.turnEnd, upstream: next.upstream, currentAfter: next.currentAfter, accountA: accA })
      }
      // 给 A 换一个值（面板的填 key：写进 DSH 凭据库、读一次额度确认、清掉被拒的冷却）
      let set
      try { set = await f.api.credentialsSet({ provider: 'kimi', accountId: ACCOUNT.A, value: KEYS.A3 }) } catch (error) { set = { error: String(error?.message ?? error) } }
      const replaced = await oneCase('after-401-key-replaced', ROUTE, () => undefined, { autoSwitch: true, noReset: true })
      h.check('5 给 A 换一个值之后（面板的填 key）：下一轮又用 A——上游收到 A 的新值，这一轮完成；当前 key 仍是 A',
        set?.ok === true && replaced.turnEnd.kind === 'completed' && keys(replaced) === '["A3"]' && replaced.currentAfter === 'A', { set: set?.error ?? { ok: set?.ok }, end: replaced.turnEnd, upstream: replaced.upstream })
      // 撤掉凭据库里的新值：A 回到进程环境里的原值
      await h.service('credentials').unset(REFS.A)
      data.afterUnset = await oneCase('after-401-value-restored', ROUTE, () => undefined, { autoSwitch: true })
    }
  }

  // ── 6 当前 key 读数显示用尽 ──
  for (const autoSwitch of [true, false]) {
    await reset({ autoSwitch })
    up.setUsages(({ keyLabel }) => ({ status: 200, body: keyLabel === 'A' ? exhaustedUsages() : usagesFixture() }))
    let refreshed
    try { refreshed = await f.api.refresh({ provider: 'kimi' }) } catch (error) { refreshed = { error: String(error?.message ?? error) } }
    const r = await oneCase(`reading-exhausted-${autoSwitch ? 'on' : 'off'}`, ROUTE, () => undefined, { autoSwitch, noReset: true })
    r.refreshed = refreshed?.error ?? { refreshed: refreshed?.refreshed?.length ?? null, failures: refreshed?.failures ?? null }
    if (autoSwitch) {
      h.check('6 当前 key A 的读数显示用尽（开着，先 refresh）：落到 B，这一轮完成，上游只有 B；当前 key 仍是 A，没有切号记录',
        r.turnEnd.kind === 'completed' && keys(r) === '["B"]' && r.currentAfter === 'A' && r.autoSwitchRecords.length === 0, { end: r.turnEnd, upstream: r.upstream, currentAfter: r.currentAfter, refreshed: r.refreshed })
    } else {
      h.check('6 当前 key A 的读数显示用尽（关着）：以 ACCOUNT_QUOTA 结束，上游 0 个；当前 key 仍是 A',
        r.turnEnd.kind === 'error' && r.turnEnd.error?.code === 'ACCOUNT_QUOTA' && r.upstream.length === 0 && r.currentAfter === 'A', { end: r.turnEnd, upstream: r.upstream, refreshed: r.refreshed })
    }
    up.setUsages(() => ({ status: 200, body: usagesFixture() }))
    await f.api.refresh({ provider: 'kimi' }).catch(() => {})
  }

  // ── 对照：自带 kimi-coding 遇到 429 额度（同一个策略）——只记下，不同是有意的（forge-kimi 关着时交 ACCOUNT_QUOTA、不让 DSH 去撞用尽的 key）──
  {
    const b = await oneCase('builtin-q429-5h', BUILTIN, () => Q['q429-5h'], { autoSwitch: false, noReset: true })
    h.note(`对照 builtin-q429-5h：码 ${b.turnEnd.error?.code}，DSH 重试 ${b.dsh.llmRetry.length} 次，上游 ${b.upstream.length} 个（forge-kimi 关着时是 ACCOUNT_QUOTA、上游 1 个）`)
  }
  data.warnings = await kimiWarnings(f)
  h.check('整个实验里 describe() 没有 forge-kimi 的告警（内层拒绝计数为 0）', data.warnings.length === 0, data.warnings)
  data.switchesFile = switchesFile(h)
  data.redirect = redirect.seen
  h.evidence('summary', { cases: Object.fromEntries(Object.entries(data.cases).map(([k, c]) => [k, { end: c.turnEnd, upstream: c.upstream.map((u) => u.key), llmRetry: c.dsh.llmRetry.length, currentAfter: c.currentAfter, autoSwitch: c.autoSwitchRecords?.length ?? null }])), retryAfter30: data.retryAfter30, switchesFile: data.switchesFile, warnings: data.warnings, redirect: data.redirect })
}
