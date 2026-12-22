// d03 行（US4；新旧两个二进制都跑）：forge-kimi 上几种失败在真 DSH 里怎样判、怎样重试。对回环上的假上游，key 是现编的。
// 两把 key（A 是当前，B 在后面），「主动换号」开着——这样「不换号」是真的没换，不是没得换。每段一个新会话，说一句：
//   bad-args    第一次回一个参数不是 JSON 的工具调用，之后照常答；
//   wait-2      第一次回限并发的 429（rate_limit_reached_error），retry-after 2 秒，之后照常答；
//   no-wait     同上，不带 retry-after；
//   wait-180    同上，retry-after 180 秒（超过重试策略的 120 秒）；
//   quota       对照：A 回明确的额度用尽（429、retry-after 30），B 照常答——这一段才换号。
// 期望按 DSH 的版本：0.2.3-alpha.2 的坏工具参数是 MALFORMED_RESPONSE（不在名单里，不重试），failure 不带 status 与 providerRetryAfterMs，
// 429 一律用自己的退避；带这两项与 INVALID_TOOL_ARGUMENTS 的版本：坏参数重试，429 照 retry-after 等，超过 120 秒当场放弃。版本认不出就不成立。
import { randomBytes } from 'node:crypto'
import { ANSWER, installRedirect, toolCallChunks, vendorUpstream } from '../lib/d03.mjs'
import { endView, runningDshVersion, sayAndWait, stateJson, until } from '../lib/inside.mjs'
import { retryFacts } from '../lib/pure.mjs'

export const meta = { id: 'd03-kimi-retry', title: 'US4：forge-kimi 的坏工具参数、429（带与不带 retry-after）怎样判、怎样重试', timeoutMs: 300_000 }

const ROUTE = 'forge-kimi'
const RATE_BODY = { error: { message: "You've reached your concurrent request limit", type: 'rate_limit_reached_error' } }
const QUOTA_BODY = { error: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } }

/** @param {any} h */
export async function run(h) {
  const version = runningDshVersion()
  const facts = retryFacts(version)
  h.check('认得出进程里 DSH 的版本（期望按它定）', facts !== null, { version })
  if (facts === null) return { version }
  const vendor = await vendorUpstream()
  installRedirect(vendor.origin)
  const api = h.ctx.get('forgeSubscription')
  const llm = h.service('llm')

  // ── 两把现编的 key：A 设为当前，别的行留下的 key 停用，「主动换号」打开 ──
  const keys = { A: 'sk-kimi-FAKE-us4a-' + randomBytes(12).toString('hex'), B: 'sk-kimi-FAKE-us4b-' + randomBytes(12).toString('hex') }
  const keyName = (/** @type {string} */ apiKey) => Object.entries(keys).find(([, value]) => value === apiKey)?.[0] ?? 'other'
  const a = (await api.credentialsSet({ provider: 'kimi', value: keys.A })).accountId
  const b = (await api.credentialsSet({ provider: 'kimi', value: keys.B })).accountId
  const accountName = (/** @type {unknown} */ id) => (id === a ? 'A' : id === b ? 'B' : id == null ? null : 'other')
  await api.setCurrent({ provider: 'kimi', pool: 'key', accountId: a })
  const inventory = await api.inventory()
  for (const row of (inventory.providers.find((/** @type {any} */ p) => p.id === 'kimi')?.accounts ?? [])) {
    if (row.accountId !== a && row.accountId !== b) await api.accountAction('disable', { provider: 'kimi', accountId: row.accountId })
  }
  await api.setAutoSwitch({ provider: 'kimi', enabled: true })
  const models = await until(async () => { const list = await llm.listModels(ROUTE); return list.length > 0 ? list : null }, { timeoutMs: 30_000, intervalMs: 250, what: 'forge-kimi 列出模型' })
  const model = models[0].id
  const current = async () => accountName((await api.currentAccount({ provider: 'kimi', pool: 'key' }))?.current?.accountId)
  const cooling = async () => (await api.cooldowns()).filter((/** @type {any} */ e) => e.provider === 'kimi').map((/** @type {any} */ e) => ({ key: accountName(e.accountId), reason: e.reason, untilInMs: e.untilMs - Date.now() }))
  const switchList = () => (stateJson(h, 'accounts.json')?.switches ?? []).filter((/** @type {any} */ s) => s.provider === 'kimi')

  /**
   * 一段：第 n 个推理请求照 plan(n, key) 答（回 null 就照常答），说一句，收下这一轮。
   * @param {string} name @param {(n: number, key: string, model: string) => any} plan
   */
  async function part(name, plan) {
    /** 每个推理请求用的是哪把 key。 @type {string[]} */
    const used = []
    vendor.scriptKimi((/** @type {{ apiKey: string, model: string }} */ req) => {
      const key = keyName(req.apiKey)
      used.push(key)
      const answer = plan(used.length, key, req.model)
      return answer === null ? null : { ...answer, label: `${name}#${used.length} key ${key}` }
    })
    const mark = vendor.records.length
    const switchesBefore = switchList().length
    const { sessionId } = await h.createSession({ preset: 'standard', cwd: h.layout.work })
    ;(await h.agent(sessionId)).model.select({ provider: ROUTE, model })
    const r = await sayAndWait(h, sessionId, `US4 ${name}: reply with the fixed phrase`, { timeoutMs: 90_000 })
    vendor.scriptKimi(null)
    const posts = vendor.records.slice(mark).filter((/** @type {any} */ x) => x.vendor === 'kimi' && x.method === 'POST')
    const retries = r.events.filter((/** @type {any} */ e) => e.type === 'llm/retry').map((/** @type {any} */ e) => ({ retry: e.data.retry, maxRetries: e.data.maxRetries, delayMs: e.data.delayMs, failure: e.data.failure }))
    const out = {
      text: r.text, end: endView(r.end), keys: used, statuses: posts.map((/** @type {any} */ x) => x.status),
      gapsMs: posts.slice(1).map((/** @type {any} */ x, /** @type {number} */ i) => x.t - posts[i].t), retries,
      current: await current(), cooling: await cooling(),
      switches: switchList().slice(switchesBefore).map((/** @type {any} */ s) => ({ by: s.by ?? null, reason: s.reason ?? null, from: accountName(s.from), to: accountName(s.to) })),
    }
    h.evidence('part-' + name, out)
    return out
  }
  /** 没换号：都在 A 上，A 还是当前，没有冷却、没有切号记录。 @param {any} p */
  const stayed = (p) => p.keys.every((/** @type {string} */ k) => k === 'A') && p.current === 'A' && p.cooling.length === 0 && p.switches.length === 0
  const answered = (/** @type {any} */ p) => p.end.kind === 'completed' && p.text === ANSWER.kimi
  /** 本地退避的第一次：500 ms 上下一成。 @param {any} retry */
  const localFirst = (retry) => retry.delayMs >= 450 && retry.delayMs <= 550

  const bad = await part('bad-args', (n, _key, m) => (n === 1 ? { events: toolCallChunks('bash', '{"command": nope', m) } : null))
  if (facts.invalidToolArguments) {
    h.check('坏工具参数：码是 INVALID_TOOL_ARGUMENTS，DSH 重试一次后答完（上游两个请求）', answered(bad) && bad.keys.length === 2 && bad.retries.length === 1 && bad.retries[0].failure.code === 'INVALID_TOOL_ARGUMENTS' && localFirst(bad.retries[0]), bad)
  } else {
    h.check('坏工具参数：这一版的码是 MALFORMED_RESPONSE，不在名单里，不重试，这一轮以错误结束（上游一个请求）', bad.end.kind === 'error' && bad.end.code === 'MALFORMED_RESPONSE' && bad.keys.length === 1 && bad.retries.length === 0, bad)
  }
  h.check('坏工具参数：每次都用 A，当前 key 不动，没有冷却，没有切号记录', stayed(bad), { keys: bad.keys, current: bad.current, cooling: bad.cooling, switches: bad.switches })

  const rate = (/** @type {string | undefined} */ retryAfter) => (/** @type {number} */ n) => (n === 1 ? { status: 429, body: RATE_BODY, ...(retryAfter === undefined ? {} : { retryAfter }) } : null)
  const wait2 = await part('wait-2', rate('2'))
  const f2 = wait2.retries[0]?.failure
  h.check(facts.httpFacts ? '429 带 retry-after 2：failure 带 status 429、providerRetryAfterMs 2000，DSH 照它等 2 秒再重试，答完'
    : '429 带 retry-after 2：这一版的 failure 不带 status 与 providerRetryAfterMs，DSH 用自己的退避重试，答完',
  answered(wait2) && wait2.retries.length === 1 && f2?.code === 'RATE_LIMIT' && wait2.keys.length === 2
    && (facts.httpFacts ? f2.status === 429 && f2.providerRetryAfterMs === 2000 && wait2.retries[0].delayMs === 2000 && wait2.gapsMs[0] >= 1_990
      : f2.status === undefined && f2.providerRetryAfterMs === undefined && localFirst(wait2.retries[0])), wait2)
  h.check('429 带 retry-after 2：不算额度用尽——每次都用 A，当前 key 不动，没有冷却，没有切号记录', stayed(wait2), { keys: wait2.keys, current: wait2.current, cooling: wait2.cooling, switches: wait2.switches })

  const noWait = await part('no-wait', rate(undefined))
  const f0 = noWait.retries[0]?.failure
  h.check('429 不带 retry-after：DSH 用自己的退避（约 0.5 秒）重试，答完', answered(noWait) && noWait.retries.length === 1 && f0?.code === 'RATE_LIMIT' && f0.providerRetryAfterMs === undefined
    && f0.status === (facts.httpFacts ? 429 : undefined) && noWait.keys.length === 2 && localFirst(noWait.retries[0]), noWait)
  h.check('429 不带 retry-after：不算额度用尽——每次都用 A，当前 key 不动，没有冷却，没有切号记录', stayed(noWait), { keys: noWait.keys, current: noWait.current, cooling: noWait.cooling, switches: noWait.switches })

  const wait180 = await part('wait-180', rate('180'))
  h.check(facts.httpFacts ? '429 带 retry-after 180（超过 120 秒）：DSH 当场放弃，这一轮以 RATE_LIMIT 结束，上游只有一个请求'
    : '429 带 retry-after 180：这一版的 DSH 看不到它，用自己的退避重试，答完',
  facts.httpFacts ? wait180.end.kind === 'error' && wait180.end.code === 'RATE_LIMIT' && wait180.keys.length === 1 && wait180.retries.length === 0
    : answered(wait180) && wait180.keys.length === 2 && wait180.retries.length === 1 && localFirst(wait180.retries[0]), wait180)
  h.check('429 带 retry-after 180：每次都用 A，当前 key 不动，没有冷却，没有切号记录', stayed(wait180), { keys: wait180.keys, current: wait180.current, cooling: wait180.cooling, switches: wait180.switches })

  const quota = await part('quota', (_n, key) => (key === 'A' ? { status: 429, body: QUOTA_BODY, retryAfter: '30' } : null))
  h.check('对照，明确的额度用尽：同一次调用里换到 B 答完，DSH 没有重试；A 冷却约 30 秒，当前 key 是 B，一条切号记录', answered(quota) && JSON.stringify(quota.keys) === '["A","B"]' && quota.retries.length === 0 && quota.current === 'B'
    && quota.cooling.length === 1 && quota.cooling[0].key === 'A' && quota.cooling[0].reason === 'QUOTA_EXCEEDED' && quota.cooling[0].untilInMs > 0 && quota.cooling[0].untilInMs <= 30_000
    && JSON.stringify(quota.switches) === JSON.stringify([{ by: 'auto', reason: 'quota-exhausted', from: 'A', to: 'B' }]), quota)
  return { version, model, facts }
}
