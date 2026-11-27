// 新鲜度、模型目录契约、agy 官方输出的解析。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  CHATGPT_POLL_MS, DEFAULT_VALIDITY_MS, createQuotaFreshness, minRetryMs, sourceOf, validityFor,
} from '../core/freshness.js'
import { buildModels, normalizeAllowlist, normalizeLimits, seriesOf, setModelEnabled } from '../core/models.js'
import { groupAgyModels, parseAgyModels, parseAgyUsage } from '../providers/runtime/agy-usage.js'
import { normalizeAccount } from '../core/inventory.js'
import { PROVIDER_IDS } from '../core/ids.js'

const fixture = (name) => readFileSync(fileURLToPath(new URL('./fixtures/' + name, import.meta.url)), 'utf8')
const NOW = Date.parse('2026-11-25T10:00:00Z')
const MIN = 60_000

test('有效期：每一家都有；ChatGPT 不论用量多高都是 5 分钟（wham/usage 是打到 chatgpt.com 的请求，不按用量追着读）', () => {
  for (const provider of PROVIDER_IDS) assert.ok(validityFor(provider, []) > 0)
  assert.equal(validityFor('claude'), DEFAULT_VALIDITY_MS)
  assert.equal(CHATGPT_POLL_MS, 5 * MIN)
  for (const used of [0, 10, 75, 80, 90, 95, 99.5, 100, Number.NaN]) assert.equal(validityFor('chatgpt', [{ usedPercent: used }, { usedPercent: 20 }]), 5 * MIN, String(used))
  assert.equal(validityFor('chatgpt', []), 5 * MIN)
  // 失败之后的下限只有 ChatGPT 有；别家照旧按 retry-after。
  assert.equal(minRetryMs('chatgpt'), 5 * MIN)
  for (const provider of PROVIDER_IDS.filter((id) => id !== 'chatgpt')) assert.equal(minRetryMs(provider), 0, provider)
})

test('ChatGPT 的后台读：用量再高也不早于 5 分钟；失败之后 retry-after 再短也等满 5 分钟；显式刷新照旧立刻读；别家不变', async () => {
  let now = NOW
  /** @type {string[]} */
  const calls = []
  /** @type {any} */
  let fail = null
  const freshness = createQuotaFreshness({
    now: () => now,
    fetchQuota: async (target) => { calls.push(target.provider); if (fail !== null) throw fail },
  })
  const drain = () => new Promise((resolve) => setTimeout(resolve, 5))
  const reading = (provider, fetchedAt, used) => ({ provider, accountId: 'a', fetchedAt, windows: [{ usedPercent: used }] })
  // 已用 95%、31 秒前读的：以前 15 秒就算过期、马上再读；现在还新鲜，不发请求。
  const busy = reading('chatgpt', now - 31_000, 95)
  assert.deepEqual(freshness.touch(busy), { ageMs: 31_000, stale: false, refreshing: false })
  await drain()
  assert.deepEqual(calls, [])
  assert.equal(sourceOf(busy, now), 'live')
  // 已用 99.5%、4 分 59 秒：还新鲜。
  assert.equal(freshness.touch(reading('chatgpt', now - 5 * MIN + 1000, 99.5)).stale, false)
  await drain()
  assert.deepEqual(calls, [])
  // 过了 5 分钟才去读，一次。
  assert.equal(freshness.touch(reading('chatgpt', now - 5 * MIN - 1000, 99.5)).stale, true)
  await drain()
  assert.deepEqual(calls, ['chatgpt'])

  // 读失败、服务端说 30 秒后再试：30 秒后照样不读，满 5 分钟才再读。
  fail = Object.assign(new Error('限流'), { code: 'QUOTA_RATE_LIMITED', retryAfterMs: 30_000 })
  const old = reading('chatgpt', now - 10 * MIN, 50)
  freshness.touch(old)
  await drain()
  assert.equal(calls.length, 2)
  now += 31_000
  freshness.touch(old)
  await drain()
  assert.equal(calls.length, 2, 'retry-after 30 秒不让它提前')
  now += 5 * MIN
  fail = null
  freshness.touch(old)
  await drain()
  assert.equal(calls.length, 3)
  // retry-after 比 5 分钟长就照它。
  fail = Object.assign(new Error('限流'), { code: 'QUOTA_RATE_LIMITED', retryAfterMs: 12 * MIN })
  freshness.touch({ ...old, fetchedAt: now - 10 * MIN })
  await drain()
  now += 6 * MIN
  freshness.touch({ ...old, fetchedAt: now - 10 * MIN })
  await drain()
  assert.equal(calls.length, 4)
  // 显式刷新不看这些：立刻读。
  fail = null
  await freshness.forceFresh([{ provider: 'chatgpt', accountId: 'a' }])
  assert.equal(calls.length, 5)

  // 别家不变：kimi 的 retry-after 30 秒，31 秒后就再读。
  const kimi = { provider: 'kimi', accountId: 'k', fetchedAt: now - 6 * MIN, windows: [] }
  fail = Object.assign(new Error('限流'), { code: 'QUOTA_RATE_LIMITED', retryAfterMs: 30_000 })
  freshness.touch(kimi)
  await drain()
  now += 31_000
  fail = null
  freshness.touch(kimi)
  await drain()
  assert.deepEqual(calls.slice(-2), ['kimi', 'kimi'])
})

test('来源标记：没读到 unavailable；超期 stale；刷新失败晚于读数也是 stale', () => {
  assert.equal(sourceOf({ provider: 'claude' }, NOW), 'unavailable')
  assert.equal(sourceOf({ provider: 'claude', fetchedAt: NOW - MIN }, NOW), 'live')
  assert.equal(sourceOf({ provider: 'claude', fetchedAt: NOW - 6 * MIN }, NOW), 'stale')
  assert.equal(sourceOf({ provider: 'claude', fetchedAt: NOW - MIN, lastErrorAt: NOW - 1000 }, NOW), 'stale')
  assert.equal(sourceOf({ provider: 'claude', fetchedAt: NOW - MIN, lastErrorAt: NOW - 2 * MIN }, NOW), 'live')
})

test('touch：过期才拉，同账号同时只有一次拉取，失败后进入冷却不再重复拉', async () => {
  let now = NOW
  let calls = 0
  let fail = false
  const freshness = createQuotaFreshness({
    now: () => now,
    fetchQuota: async () => {
      calls += 1
      await new Promise((resolve) => setImmediate(resolve))
      if (fail) throw Object.assign(new Error('上游限流'), { code: 'QUOTA_RATE_LIMITED', retryAfterMs: 10 * MIN })
    },
  })
  const fresh = { provider: 'kimi', accountId: 'a', fetchedAt: now - MIN }
  assert.deepEqual(freshness.touch(fresh), { ageMs: MIN, stale: false, refreshing: false })
  assert.equal(calls, 0)

  const stale = { provider: 'kimi', accountId: 'a', fetchedAt: now - 6 * MIN }
  assert.equal(freshness.touch(stale).refreshing, true)
  assert.equal(freshness.touch(stale).refreshing, true)
  await freshness.ensureFresh([stale])
  assert.equal(calls, 1)
  assert.equal(freshness.lastError(stale), null)

  fail = true
  freshness.touch(stale)
  await assert.rejects(freshness.ensureFresh([stale]), { code: 'QUOTA_REFRESH_FAILED' })
  assert.equal(calls, 2)
  assert.equal(freshness.lastError(stale).code, 'QUOTA_RATE_LIMITED')
  // 冷却期内 touch 不再触发。
  freshness.touch(stale)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls, 2)
  // 冷却过后恢复。
  now += 10 * MIN + 1
  fail = false
  freshness.touch({ ...stale })
  await freshness.ensureFresh([stale])
  assert.equal(calls, 3)
  assert.equal(freshness.lastError(stale), null)
})

test('失败冷却的两个例外：原因不在账号本身（retryNow）不进冷却；forget 忘掉旧的冷却', async () => {
  const now = NOW
  let fails = /** @type {any} */ (null)
  let calls = 0
  const freshness = createQuotaFreshness({ now: () => now, fetchQuota: async () => { calls += 1; if (fails !== null) throw fails } })
  const reading = { provider: 'deepseek', accountId: 'acc', fetchedAt: null, windows: [] }
  const drain = () => new Promise((resolve) => setTimeout(resolve, 5))
  // 读到一半账号变了：不进冷却，下一次 touch 照常拉。
  fails = Object.assign(new Error('changed'), { code: 'QUOTA_REFRESH_FAILED', retryNow: true })
  freshness.touch(reading)
  await drain()
  assert.equal(freshness.lastError(reading), null)
  freshness.touch(reading)
  await drain()
  assert.equal(calls, 2)
  // 普通失败进冷却；forget 之后下一次 touch 又去拉。
  fails = Object.assign(new Error('down'), { code: 'QUOTA_UPSTREAM_ERROR' })
  freshness.touch(reading)
  await drain()
  freshness.touch(reading)
  await drain()
  assert.equal(calls, 3)
  assert.equal(freshness.lastError(reading).code, 'QUOTA_UPSTREAM_ERROR')
  freshness.forget(reading)
  assert.equal(freshness.lastError(reading), null)
  fails = null
  freshness.touch(reading)
  await drain()
  assert.equal(calls, 4)
})

test('forceFresh：不能按需拉的供应商被如实列进 skipped，而不是当成刷新成功', async () => {
  const fetched = []
  const freshness = createQuotaFreshness({
    now: () => NOW,
    canFetch: (provider) => provider !== 'grok',
    fetchQuota: async (target) => { fetched.push(target.provider + ':' + target.accountId) },
  })
  const result = await freshness.forceFresh([{ provider: 'kimi', accountId: 'a' }, { provider: 'grok', accountId: 'b' }])
  assert.deepEqual(fetched, ['kimi:a'])
  assert.deepEqual(result.refreshed, [{ provider: 'kimi', accountId: 'a' }])
  assert.deepEqual(result.skipped, [{ provider: 'grok', accountId: 'b' }])
  // touch 也不会去拉查不了的供应商。
  freshness.touch({ provider: 'grok', accountId: 'b', fetchedAt: null })
  assert.deepEqual(fetched, ['kimi:a'])
})

test('模型契约：七家都在；字段齐全；来源优先级 catalog > local；兜底表只在目录拿不到时出现', () => {
  const models = buildModels({
    now: NOW,
    sources: {
      agy: {
        catalog: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }],
        local: [{ id: 'gemini-4-neon-high', label: '本地改名不生效' }, { id: 'my-local', contextWindow: 200000, maxOutput: 8000 }],
        fallback: [{ id: 'old-model' }],
      },
      claude: { catalog: null, catalogError: '官方 runtime 尚未接入', fallback: [{ id: 'claude-opus-5-5', label: 'Claude Opus 5.5' }] },
    },
    disabled: { agy: ['my-local'] },
    limits: { '7d_oi': { models: ['b', 'a', 'a'] } },
    allowlist: { 'claude-fable': ['222222222222', '111111111111'] },
  })
  assert.deepEqual(models.providers.map((p) => p.id), PROVIDER_IDS)
  const agy = models.providers.find((p) => p.id === 'agy')
  assert.equal(agy.state, 'available')
  assert.deepEqual(agy.models.map((m) => [m.id, m.source, m.enabled]), [['gemini-4-neon-high', 'catalog', true], ['my-local', 'local', false]])
  assert.deepEqual(Object.keys(agy.models[0]).sort(), ['contextWindow', 'enabled', 'id', 'label', 'maxOutput', 'series', 'source', 'subSeries'])
  assert.equal(agy.models[0].label, 'Gemini 4 Neon (High)')
  assert.equal(agy.models[0].contextWindow, null)
  assert.equal(agy.models[1].contextWindow, 200000)
  const claude = models.providers.find((p) => p.id === 'claude')
  assert.equal(claude.state, 'unknown')
  assert.equal(claude.reason, '官方 runtime 尚未接入')
  assert.deepEqual(claude.models.map((m) => [m.id, m.source]), [['claude-opus-5-5', 'fallback']])
  const kimi = models.providers.find((p) => p.id === 'kimi')
  assert.equal(kimi.state, 'unknown')
  assert.deepEqual(kimi.models, [])
  assert.deepEqual(models.limits, { '7d_oi': { models: ['a', 'b'] } })
  assert.deepEqual(models.allowlist, { 'claude-fable': ['111111111111', '222222222222'] })
})

test('模型系列：从 id 推断，推断不了就用整个 id', () => {
  assert.deepEqual(seriesOf('claude-opus-5-5-high'), { series: 'claude-opus', subSeries: 'high' })
  assert.deepEqual(seriesOf('gemini-4-neon-xhigh'), { series: 'gemini-4-neon', subSeries: 'xhigh' })
  assert.deepEqual(seriesOf('gemini-3.8-flash-low'), { series: 'gemini-3.8-flash', subSeries: 'low' })
  assert.deepEqual(seriesOf('deepseek-chat'), { series: 'deepseek-chat' })
})

test('模型启停：返回新表、不改入参；不认识的供应商报错', () => {
  const start = { agy: ['x'] }
  const next = setModelEnabled(start, 'antigravity', 'y', false)
  assert.deepEqual(next, { agy: ['x', 'y'] })
  assert.deepEqual(start, { agy: ['x'] })
  assert.deepEqual(setModelEnabled(next, 'agy', 'x', true), { agy: ['y'] })
  assert.deepEqual(setModelEnabled({ agy: ['x'] }, 'agy', 'x', true), {})
  assert.throws(() => setModelEnabled({}, 'nope', 'x', false), { code: 'UNKNOWN_PROVIDER' })
  assert.throws(() => setModelEnabled({}, 'agy', '', false), { code: 'BAD_REQUEST' })
  assert.deepEqual(normalizeLimits(null), {})
  assert.deepEqual(normalizeAllowlist({ m: 'not-an-array', n: ['b', 'a', ''] }), { n: ['a', 'b'] })
})

test('agy /usage：按官方输出解析；epoch 0 的重置时刻当空值；结构不对要报错而不是当成空额度', () => {
  const parsed = parseAgyUsage(JSON.parse(fixture('agy-usage.json')))
  assert.equal(parsed.windows.length, 4)
  assert.deepEqual(parsed.windows.map((w) => [w.kind, w.scope]), [
    ['weekly', 'Gemini Models'], ['5h', 'Gemini Models'], ['weekly', 'Claude and GPT models'], ['5h', 'Claude and GPT models'],
  ])
  for (const window of parsed.windows) assert.equal(window.usedPercent, 0)
  assert.ok(parsed.windows[0].resetsAt.startsWith('2026-12-02T'))
  assert.equal(parsed.windows[2].resetsAt, null)
  assert.equal(parsed.windows[3].resetsAt, null)
  assert.deepEqual(parsed.groups[1].modelNames, ['Claude Opus 5.5', 'Claude Sonnet 5.5', 'GPT-OSS 120B'])
  assert.throws(() => parseAgyUsage({ status: 'ERROR' }), { code: 'QUOTA_UPSTREAM_ERROR' })
  assert.throws(() => parseAgyUsage({ status: 'SUCCESS', command: { data: {} } }), { code: 'QUOTA_UPSTREAM_ERROR' })
  const partial = parseAgyUsage({ status: 'SUCCESS', command: { data: { groups: [{ name: 'G', buckets: [{ window: '5h', remaining_fraction: 0.255 }] }] } } })
  assert.equal(partial.windows[0].usedPercent, 74.5)
})

test('agy /usage → inventory：窗口带上模型组，归一后是可用', () => {
  const parsed = parseAgyUsage(JSON.parse(fixture('agy-usage.json')))
  const account = normalizeAccount('agy', { accountId: 'a'.repeat(12), reading: { fetchedAt: NOW, windows: parsed.windows } }, { now: NOW })
  assert.equal(account.state, 'available')
  assert.equal(account.quotaSource, 'live')
  // agy 自己先报每周再报 5h；盘点里同一个池内短窗口在前，池的先后照来源（Gemini 在前）。
  const weekly = parsed.windows[0]
  assert.equal(weekly.kind, 'weekly')
  assert.deepEqual(account.windows.map((window) => window.scope + ' / ' + window.kind),
    ['Gemini Models / 5h', 'Gemini Models / weekly', 'Claude and GPT models / 5h', 'Claude and GPT models / weekly'])
  assert.deepEqual(account.windows[1], { kind: 'weekly', usedPercent: 0, remainingPercent: 100, resetsAt: weekly.resetsAt, status: null, scope: 'Gemini Models' })
})

test('agy models：解析「id<TAB>显示名」，并按额度组归类', () => {
  const models = parseAgyModels('Fetching available models...\n' + fixture('agy-models.tsv'))
  assert.equal(models.length, 27)
  assert.deepEqual(models[0], { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' })
  const { groups } = parseAgyUsage(JSON.parse(fixture('agy-usage.json')))
  const grouped = groupAgyModels(models, groups)
  assert.ok(grouped.byGroup['Gemini Models'].includes('gemini-4-neon-high'))
  assert.ok(grouped.byGroup['Gemini Models'].includes('gemini-3.8-flash-low'))
  assert.deepEqual(grouped.byGroup['Claude and GPT models'].sort(), [
    'claude-opus-5-5-high', 'claude-opus-5-5-low', 'claude-opus-5-5-medium',
    'claude-sonnet-5-5-high', 'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'gpt-oss-120b-medium',
  ])
  assert.equal(grouped.byGroup['Gemini Models'].length + grouped.byGroup['Claude and GPT models'].length + grouped.ungrouped.length, 27)
  assert.deepEqual(grouped.ungrouped, [])
})
