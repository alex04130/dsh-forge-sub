// 契约测试：GET /subscription/inventory 的形状与「查不到就显示查不到」的各条硬规则。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PROVIDER_IDS, accountIdFor, canonicalProviderId, canonicalWindow, keyFingerprint } from '../core/ids.js'
import { buildInventory, normalizeAccount, normalizeProvider, toIso, REASONS } from '../core/inventory.js'
import { EVIDENCE_MAX_AGE_MS, DEFAULT_VALIDITY_MS } from '../core/freshness.js'

const NOW = Date.parse('2026-11-25T10:00:00Z')
const MIN = 60_000
const DAY = 24 * 60 * MIN
const future = (ms) => new Date(NOW + ms).toISOString()

test('ids：供应商规范表与旧 id 映射', () => {
  assert.deepEqual(PROVIDER_IDS, ['claude', 'chatgpt', 'agy', 'opencode', 'kimi', 'grok', 'deepseek'])
  assert.equal(canonicalProviderId('openai-codex'), 'chatgpt')
  assert.equal(canonicalProviderId('antigravity'), 'agy')
  assert.equal(canonicalProviderId('kimi-coding'), 'kimi')
  assert.equal(canonicalProviderId('deepseek-account'), 'deepseek')
  assert.equal(canonicalProviderId('nope'), null)
  assert.equal(canonicalProviderId(undefined), null)
})

test('ids：窗口 kind 归一，认不出的进 scope 而不是硬套周期', () => {
  assert.deepEqual(canonicalWindow('session'), { kind: '5h' })
  assert.deepEqual(canonicalWindow('weekly', 'Gemini Models'), { kind: 'weekly', scope: 'Gemini Models' })
  assert.deepEqual(canonicalWindow('gemini-weekly'), { kind: 'weekly', scope: 'gemini' })
  assert.deepEqual(canonicalWindow('7d_oi'), { kind: '7d_oi' })
  // Claude Agent SDK 的 rateLimitType
  assert.deepEqual(canonicalWindow('five_hour'), { kind: '5h' })
  assert.deepEqual(canonicalWindow('seven_day'), { kind: 'weekly' })
  assert.deepEqual(canonicalWindow('seven_day_overage_included'), { kind: '7d_oi' })
  assert.deepEqual(canonicalWindow('seven_day_opus'), { kind: 'weekly', scope: 'opus' })
  assert.deepEqual(canonicalWindow('overage'), { kind: 'unknown', scope: 'overage' })
  assert.deepEqual(canonicalWindow('mystery'), { kind: 'unknown', scope: 'mystery' })
  assert.deepEqual(canonicalWindow(undefined), { kind: 'unknown' })
})

test('ids：accountId 稳定、12 位十六进制，key 型用指纹而不是明文', () => {
  const id = accountIdFor('claude', 'someone@example.com')
  assert.match(id, /^[0-9a-f]{12}$/)
  assert.equal(id, accountIdFor('claude', 'someone@example.com'))
  assert.notEqual(id, accountIdFor('chatgpt', 'someone@example.com'))
  const fingerprint = keyFingerprint('sk-secret-value')
  assert.ok(!fingerprint.includes('secret'))
  assert.match(accountIdFor('kimi', fingerprint), /^[0-9a-f]{12}$/)
})

test('toIso：毫秒、秒、文本都认；epoch 0 是占位，返回 null', () => {
  assert.equal(toIso(NOW), '2026-11-25T10:00:00.000Z')
  assert.equal(toIso(NOW / 1000), '2026-11-25T10:00:00.000Z')
  assert.equal(toIso('2026-12-02T09:18:42Z'), '2026-12-02T09:18:42.000Z')
  assert.equal(toIso('1970-01-01T00:00:00Z'), null)
  assert.equal(toIso(''), null)
  assert.equal(toIso('not a date'), null)
})

test('七家供应商永远都在；没数据是 unknown + reason，不是 blocked', () => {
  const inventory = buildInventory({ now: NOW })
  assert.deepEqual(inventory.providers.map((p) => p.id), PROVIDER_IDS)
  for (const provider of inventory.providers) {
    assert.equal(provider.state, 'unknown')
    assert.equal(typeof provider.reason, 'string')
    assert.ok(provider.reason.length > 0)
    assert.deepEqual(provider.accounts, [])
    assert.equal(provider.availableCount, 0)
  }
  assert.equal(inventory.at, '2026-11-25T10:00:00.000Z')
  assert.equal(inventory.availableCount, 0)
  assert.deepEqual(Object.keys(inventory.autoSwitch), PROVIDER_IDS)
})

test('账号契约字段齐全', () => {
  const account = normalizeAccount('claude', {
    accountId: 'aaaaaaaaaaaa', label: '主号', email: 'a@example.com', plan: 'max', multiplier: 5,
    reading: { fetchedAt: NOW - MIN, windows: [{ kind: 'session', usedPercent: 40, resetsAt: future(60 * MIN), status: 'allowed' }] },
  }, { now: NOW })
  assert.deepEqual(Object.keys(account).sort(), [
    'accountId', 'actions', 'ageMs', 'auth', 'cooldownUntil', 'email', 'enabled', 'label', 'multiplier', 'needsLogin', 'origin', 'pinned', 'plan', 'pool',
    'quotaError', 'quotaErrorCode', 'quotaSource', 'state', 'windows',
  ])
  // 服务层没给的时候的缺省值：缺省登录、不知道怎么登录的、没有可做的动作。
  assert.equal(account.origin, 'default')
  assert.equal(account.needsLogin, false)
  assert.equal(account.auth, null)
  assert.equal(account.pool, null)
  assert.deepEqual(account.actions, [])
  assert.equal(account.state, 'available')
  assert.equal(account.quotaSource, 'live')
  assert.equal(account.ageMs, MIN)
  assert.equal(account.multiplier, 5)
  assert.equal(account.cooldownUntil, null)
  assert.equal(account.quotaError, null)
  assert.deepEqual(account.windows, [{ kind: '5h', usedPercent: 40, remainingPercent: 60, resetsAt: future(60 * MIN), status: 'allowed' }])
})

test('没有读数：unknown，且必须带原因', () => {
  const account = normalizeAccount('grok', { accountId: 'bbbbbbbbbbbb', reading: { unavailable: 'not-queryable' } }, { now: NOW })
  assert.equal(account.state, 'unknown')
  assert.equal(account.quotaSource, 'unavailable')
  assert.equal(account.quotaErrorCode, 'not-queryable')
  assert.equal(account.quotaError, REASONS['not-queryable'])
  assert.equal(account.ageMs, null)
  const bare = normalizeAccount('claude', { accountId: 'cccccccccccc' }, { now: NOW })
  assert.equal(bare.state, 'unknown')
  assert.equal(bare.quotaErrorCode, 'no-reading')
})

test('新鲜的 100% 才算打满；过期的 100% 退回 unknown', () => {
  const full = [{ kind: 'weekly', usedPercent: 100, resetsAt: future(3 * 24 * 60 * MIN) }]
  const fresh = normalizeAccount('claude', { accountId: 'a'.repeat(12), reading: { fetchedAt: NOW - MIN, windows: full } }, { now: NOW })
  assert.equal(fresh.state, 'blocked')
  const stale = normalizeAccount('claude', { accountId: 'a'.repeat(12), reading: { fetchedAt: NOW - EVIDENCE_MAX_AGE_MS - MIN, windows: full } }, { now: NOW })
  assert.equal(stale.state, 'unknown')
  assert.equal(stale.quotaErrorCode, 'stale-exhausted')
  assert.equal(stale.quotaSource, 'stale')
})

test('已经过了重置时刻的「打满」不算数', () => {
  const account = normalizeAccount('claude', {
    accountId: 'a'.repeat(12),
    reading: { fetchedAt: NOW - 10 * MIN, windows: [{ kind: '5h', usedPercent: 100, resetsAt: future(-MIN) }] },
  }, { now: NOW })
  assert.equal(account.state, 'unknown')
  assert.equal(account.quotaErrorCode, 'stale-exhausted')
})

test('上游状态是 rejected 时即使百分比没到 100 也算打满', () => {
  const account = normalizeAccount('claude', {
    accountId: 'a'.repeat(12),
    reading: { fetchedAt: NOW - MIN, windows: [{ kind: '7d_oi', usedPercent: 97, resetsAt: future(60 * MIN), status: 'rejected' }] },
  }, { now: NOW })
  assert.equal(account.state, 'blocked')
})

test('还有余量的旧读数：available，但来源标 stale、年龄如实', () => {
  const age = DEFAULT_VALIDITY_MS + 2 * MIN
  const account = normalizeAccount('claude', {
    accountId: 'a'.repeat(12), reading: { fetchedAt: NOW - age, windows: [{ kind: '5h', usedPercent: 30 }] },
  }, { now: NOW })
  assert.equal(account.state, 'available')
  assert.equal(account.quotaSource, 'stale')
  assert.equal(account.ageMs, age)
})

test('余额：实时为零才算 blocked；有余额不会把来源强行改成 live', () => {
  const zeroLive = normalizeAccount('deepseek', { accountId: 'd'.repeat(12), reading: { fetchedAt: NOW - MIN, balances: { CNY: { total: 0 } } } }, { now: NOW })
  assert.equal(zeroLive.state, 'blocked')
  const zeroStale = normalizeAccount('deepseek', { accountId: 'd'.repeat(12), reading: { fetchedAt: NOW - 60 * MIN, balances: { CNY: { total: 0 } } } }, { now: NOW })
  assert.equal(zeroStale.state, 'unknown')
  const positiveStale = normalizeAccount('deepseek', {
    accountId: 'd'.repeat(12), reading: { fetchedAt: NOW - 60 * MIN, balances: { CNY: { total: 12.5, granted: 2, toppedUp: 10.5 }, EUR: { total: 9 } } },
  }, { now: NOW })
  assert.equal(positiveStale.state, 'available')
  assert.equal(positiveStale.quotaSource, 'stale')
  assert.deepEqual(positiveStale.balances, { CNY: { total: 12.5, granted: 2, toppedUp: 10.5 } })
})

test('上次刷新失败：保留旧读数，来源 stale，原因带出来', () => {
  const account = normalizeAccount('kimi', {
    accountId: 'e'.repeat(12),
    reading: { fetchedAt: NOW - 2 * MIN, windows: [{ kind: 'weekly', usedPercent: 10 }], lastError: { code: 'QUOTA_RATE_LIMITED', message: '上游限流', at: NOW - MIN } },
  }, { now: NOW })
  assert.equal(account.state, 'available')
  assert.equal(account.quotaSource, 'stale')
  assert.equal(account.quotaErrorCode, 'QUOTA_RATE_LIMITED')
  assert.equal(account.quotaError, '上游限流')
})

test('冷却投影：账号级给 cooldownUntil，模型级只进明细；过期的不出现', () => {
  const cooldowns = [
    { provider: 'chatgpt', accountId: 'f'.repeat(12), model: null, scope: 'account', untilMs: NOW + 5 * MIN, reason: 'RATE_LIMIT' },
    { provider: 'chatgpt', accountId: 'f'.repeat(12), model: 'gpt-x', scope: 'member', untilMs: NOW + 9 * MIN, reason: 'SERVER' },
    { provider: 'chatgpt', accountId: 'f'.repeat(12), model: null, scope: 'account', untilMs: NOW - MIN, reason: 'old' },
  ]
  const account = normalizeAccount('chatgpt', { accountId: 'f'.repeat(12), reading: { fetchedAt: NOW, windows: [{ kind: '5h', usedPercent: 1 }] } }, { now: NOW, cooldowns })
  assert.equal(account.cooldownUntil, future(5 * MIN))
  assert.equal(account.cooldowns.length, 2)
  assert.deepEqual(account.cooldowns.map((c) => c.model), [null, 'gpt-x'])
})

test('供应商汇总：可用数只数「启用 + available + 不在账号级冷却」；停用的账号仍然显示', () => {
  const ok = (id) => ({ accountId: id, reading: { fetchedAt: NOW, windows: [{ kind: '5h', usedPercent: 10 }] } })
  const inventory = buildInventory({
    now: NOW,
    sources: {
      claude: {
        autoSwitch: false,
        accounts: [
          ok('1'.repeat(12)),
          { ...ok('2'.repeat(12)), enabled: false },
          ok('3'.repeat(12)),
          { accountId: '4'.repeat(12) },
        ],
      },
    },
    cooldowns: [{ provider: 'claude', accountId: '3'.repeat(12), model: null, scope: 'account', untilMs: NOW + MIN }],
  })
  const claude = inventory.providers[0]
  assert.equal(claude.accounts.length, 4)
  assert.equal(claude.accounts[1].enabled, false)
  assert.equal(claude.availableCount, 1)
  assert.equal(claude.state, 'available')
  assert.equal(claude.autoSwitch, false)
  assert.equal(inventory.autoSwitch.claude, false)
  // 来源没给 autoSwitch 的就是关（主人 2026-12-05：「自动切换默认是关」）。
  assert.equal(inventory.autoSwitch.chatgpt, false)
  assert.equal(inventory.availableCount, 1)
})

test('供应商汇总：全部打满才是 blocked；打满 + 查不到 混合时是 unknown', () => {
  const full = (id) => ({ accountId: id, reading: { fetchedAt: NOW, windows: [{ kind: 'weekly', usedPercent: 100, resetsAt: future(60 * MIN) }] } })
  const allFull = buildInventory({ now: NOW, sources: { chatgpt: { accounts: [full('1'.repeat(12)), full('2'.repeat(12))] } } }).providers[1]
  assert.equal(allFull.state, 'blocked')
  const mixed = buildInventory({ now: NOW, sources: { chatgpt: { accounts: [full('1'.repeat(12)), { accountId: '2'.repeat(12) }] } } }).providers[1]
  assert.equal(mixed.state, 'unknown')
  assert.ok(mixed.reason.length > 0)
  const allDisabled = buildInventory({ now: NOW, sources: { chatgpt: { accounts: [{ ...full('1'.repeat(12)), enabled: false }] } } }).providers[1]
  assert.equal(allDisabled.state, 'unknown')
  assert.equal(allDisabled.reason, REASONS['all-disabled'])
})

test('剩余百分比：读得到才有；读不到是 null，不是 0', () => {
  const account = normalizeAccount('claude', {
    accountId: 'aaaaaaaaaaaa',
    reading: { fetchedAt: NOW - MIN, windows: [
      { kind: 'session', usedPercent: 12.34, resetsAt: future(60 * MIN) },
      { kind: 'weekly', usedPercent: null, resetsAt: null },
      { kind: 'weekly', scope: 'fable', usedPercent: 130, resetsAt: future(DAY) },
    ] },
  }, { now: NOW })
  assert.deepEqual(account.windows.map((w) => [w.kind, w.scope ?? null, w.remainingPercent]), [['5h', null, 87.7], ['weekly', null, null], ['weekly', 'fable', 0]])
})

test('需要重新登录：官方工具最近一次明确说没登录', () => {
  const failed = { code: 'QUOTA_AUTH_REQUIRED', message: 'Claude Code 尚未登录', at: NOW - MIN }
  assert.equal(normalizeAccount('claude', { accountId: 'a', reading: { fetchedAt: null, windows: [], lastError: failed } }, { now: NOW }).needsLogin, true)
  // 之后又读成功了：不再算。
  assert.equal(normalizeAccount('claude', { accountId: 'a', reading: { fetchedAt: NOW, windows: [{ kind: '5h', usedPercent: 1 }], lastError: failed } }, { now: NOW }).needsLogin, false)
  // 别的失败不算没登录。
  assert.equal(normalizeAccount('claude', { accountId: 'a', reading: { fetchedAt: null, windows: [], lastError: { ...failed, code: 'QUOTA_UPSTREAM_UNREACHABLE' } } }, { now: NOW }).needsLogin, false)
})

test('一家的汇总：按倍数加权、取最近的未来重置、按币种相加、给出最紧的一条', () => {
  const reading = (windows, balances) => ({ fetchedAt: NOW - MIN, windows, ...(balances ? { balances } : {}) })
  const provider = normalizeProvider({
    id: 'claude',
    accounts: [
      { accountId: 'a', multiplier: 1, reading: reading([{ kind: '5h', usedPercent: 80, resetsAt: future(60 * MIN) }, { kind: 'weekly', usedPercent: 10, resetsAt: future(3 * DAY) }, { kind: 'weekly', scope: 'fable', usedPercent: 50, resetsAt: future(3 * DAY) }]) },
      { accountId: 'b', multiplier: 3, reading: reading([{ kind: '5h', usedPercent: 20, resetsAt: future(30 * MIN) }, { kind: 'weekly', usedPercent: null, resetsAt: future(DAY) }]) },
      // 停用的不算；已经过了重置时刻的读数说的是上一个周期，也不算。
      { accountId: 'c', enabled: false, reading: reading([{ kind: '5h', usedPercent: 100, resetsAt: future(10 * MIN) }]) },
      { accountId: 'd', reading: reading([{ kind: '5h', usedPercent: 100, resetsAt: new Date(NOW - MIN).toISOString() }]) },
    ],
    login: { methods: [{ id: 'oauth', label: '登录', extra: 'x' }], canAdd: true },
  }, { now: NOW })
  assert.equal(provider.mascot, 'xiaoke')
  assert.equal(provider.attributedTo, null)
  // 方式只带 id、label 与种类（没声明种类时按 id 认）；别的字段不外传。
  assert.deepEqual(provider.login, { methods: [{ id: 'oauth', label: '登录', kind: 'oauth' }], canAdd: true })
  assert.deepEqual(provider.aggregate.windows, [
    // 5h：(80×1 + 20×3) / 4 = 35 已用 → 剩余 65；重置取更近的那次。
    { kind: '5h', scope: null, remainingPercent: 65, resetsAt: future(30 * MIN) },
    // 每周：只有 a 有读数。
    { kind: 'weekly', scope: null, remainingPercent: 90, resetsAt: future(3 * DAY) },
    { kind: 'weekly', scope: 'fable', remainingPercent: 50, resetsAt: future(3 * DAY) },
  ])
  assert.deepEqual(provider.aggregate.tightest, { kind: 'weekly', scope: 'fable', remainingPercent: 50 })
  assert.equal(provider.aggregate.totalCount, 4)
  assert.equal(provider.aggregate.stale, false)
})

test('一家的汇总：没有任何读数时窗口为空、最紧为 null；余额按币种相加', () => {
  const empty = normalizeProvider({ id: 'grok', accounts: [{ accountId: 'a', reading: { unavailable: 'not-queryable' } }] }, { now: NOW })
  assert.deepEqual(empty.aggregate, { windows: [], balances: [], tightest: null, totalCount: 1, availableCount: 0, stale: false })
  const money = normalizeProvider({ id: 'deepseek', accounts: [
    { accountId: 'a', reading: { fetchedAt: NOW - MIN, windows: [], balances: { CNY: { total: 12.5 }, USD: { total: 1.006 } } } },
    { accountId: 'b', reading: { fetchedAt: NOW - MIN, windows: [], balances: { CNY: { total: 0.25 } } } },
  ] }, { now: NOW })
  assert.deepEqual(money.aggregate.balances, [{ unit: 'CNY', amount: 12.75 }, { unit: 'USD', amount: 1.01 }])
  assert.equal(money.mascot, 'whale')
  // 归到哪几个小人名下：没给、给了空的都退回 whale；单个的那一个是名单的头一个；有自己小人的一家不看它
  const attributed = (provider) => { const { mascot, attributedTo, attributedMascots } = normalizeProvider(provider, { now: NOW }); return [mascot, attributedTo, attributedMascots] }
  assert.deepEqual(attributed({ id: 'opencode' }), [null, 'whale', ['whale']])
  assert.deepEqual(attributed({ id: 'opencode', attributedMascots: [] }), [null, 'whale', ['whale']])
  assert.deepEqual(attributed({ id: 'opencode', attributedMascots: ['fox'] }), [null, 'fox', ['fox']])
  assert.deepEqual(attributed({ id: 'kimi', attributedMascots: ['fox'] }), ['kimi', null, []])
  assert.deepEqual(normalizeProvider({ id: 'opencode' }, { now: NOW }).login, { methods: [], canAdd: false })
})

test('窗口的顺序：scope 按来源先报的先后成组（不按字母），组内短窗口在前；账号和汇总同一规则', () => {
  const reading = (windows) => ({ fetchedAt: NOW - MIN, windows })
  const provider = normalizeProvider({
    id: 'agy',
    accounts: [
      // agy 自己的输出顺序：先 Gemini 后 Claude，而且每周写在 5h 前面。
      { accountId: 'a', reading: reading([
        { kind: 'weekly', scope: 'Gemini Models', usedPercent: 2, resetsAt: future(6 * DAY) },
        { kind: '5h', scope: 'Gemini Models', usedPercent: 3, resetsAt: future(60 * MIN) },
        { kind: 'weekly', scope: 'Claude and GPT models', usedPercent: 0, resetsAt: null },
        { kind: '5h', scope: 'Claude and GPT models', usedPercent: 0, resetsAt: null },
      ]) },
      // 第二个账号没有 Gemini 的 5h 读数。
      { accountId: 'b', reading: reading([
        { kind: 'weekly', scope: 'Gemini Models', usedPercent: 0, resetsAt: null },
        { kind: 'weekly', scope: 'Claude and GPT models', usedPercent: 0, resetsAt: null },
        { kind: '5h', scope: 'Claude and GPT models', usedPercent: 0, resetsAt: null },
      ]) },
    ],
  }, { now: NOW })
  const shape = (windows) => windows.map((window) => window.scope + ' / ' + window.kind)
  const expected = ['Gemini Models / 5h', 'Gemini Models / weekly', 'Claude and GPT models / 5h', 'Claude and GPT models / weekly']
  assert.deepEqual(shape(provider.accounts[0].windows), expected)
  assert.deepEqual(shape(provider.accounts[1].windows), ['Gemini Models / weekly', 'Claude and GPT models / 5h', 'Claude and GPT models / weekly'])
  assert.deepEqual(shape(provider.aggregate.windows), expected)

  // 不带 scope 的在最前；滚动窗口排在 5h 之后、每周之前。
  const mixed = normalizeProvider({
    id: 'opencode',
    accounts: [{ accountId: 'k', reading: reading([
      { kind: 'weekly', usedPercent: 1, resetsAt: future(3 * DAY) },
      { kind: 'monthly', usedPercent: 45, resetsAt: future(4 * DAY) },
      { kind: 'rolling', usedPercent: 0, resetsAt: future(300 * MIN) },
      { kind: 'weekly', scope: 'fable', usedPercent: 5, resetsAt: future(3 * DAY) },
    ]) }],
  }, { now: NOW })
  assert.deepEqual(mixed.accounts[0].windows.map((window) => (window.scope ?? '') + '/' + window.kind), ['/rolling', '/weekly', '/monthly', 'fable/weekly'])
  assert.deepEqual(mixed.aggregate.windows.map((window) => (window.scope ?? '') + '/' + window.kind), ['/rolling', '/weekly', '/monthly', 'fable/weekly'])
})
