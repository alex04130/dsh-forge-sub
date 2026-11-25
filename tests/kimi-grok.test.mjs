// Kimi 与 Grok：官方 CLI 自带接口的输出解析，以及「一家既有 API key 账号又有官方登录账号」时服务层的行为。
// 输出形状取自两家官方仓库的源码（见 docs/reference/login-flows.md）；成功路径没有用真账号实测过。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseKimiManagedUsage, parseKimiModels, parseKimiUserinfo } from '../providers/runtime/kimi-kap.js'
import { parseGrokBilling, parseGrokIdentity, parseGrokModels } from '../providers/runtime/grok-acp.js'
import { createRuntimeProviders, DEFAULT_SLOT } from '../providers/runtime/index.js'
import { createService } from '../host/service.js'
import { normalizeConfig } from '../host/config.js'
import { KEY_PROVIDERS } from '../providers/key/index.js'
import { openState } from '../store/state.js'
import { accountIdFor } from '../core/ids.js'

test('kimi 用量：usedRatio 是 0–1；它自己说没登录时归为「需要登录」', () => {
  const parsed = parseKimiManagedUsage({ kind: 'ok', quota: { usages: { limit5h: { usedRatio: 0.16, resetAt: '2026-11-26T03:00:00Z' }, limit7d: { usedRatio: 0.5 }, monthCode: { usedRatio: 0.1234 } }, extraUsage: { balanceCents: 1250, currency: 'cny' } } })
  assert.deepEqual(parsed.windows, [
    { kind: '5h', usedPercent: 16, resetsAt: '2026-11-26T03:00:00Z', status: null },
    { kind: 'weekly', usedPercent: 50, resetsAt: null, status: null },
    { kind: 'monthly', scope: 'code', usedPercent: 12.3, resetsAt: null, status: null },
  ])
  assert.deepEqual(parsed.balances, { CNY: { total: 12.5 } })
  assert.throws(() => parseKimiManagedUsage({ kind: 'error', message: 'No token for "kimi-code". Run /login to authenticate.' }), { code: 'QUOTA_AUTH_REQUIRED', message: 'No token for "kimi-code". Run /login to authenticate.' })
  assert.throws(() => parseKimiManagedUsage({ kind: 'error', message: 'upstream 502' }), { code: 'QUOTA_UPSTREAM_ERROR' })
  assert.throws(() => parseKimiManagedUsage({ kind: 'ok', quota: { usages: {}, extraUsage: null } }), { code: 'QUOTA_UPSTREAM_ERROR' })
  assert.throws(() => parseKimiManagedUsage(null), { code: 'QUOTA_UPSTREAM_ERROR' })
  assert.deepEqual(parseKimiUserinfo({ userLevelName: 'Allegretto', nickname: '某人' }), { plan: 'Allegretto', nickname: '某人' })
  assert.deepEqual(parseKimiUserinfo({}), {})
  assert.deepEqual(parseKimiModels({ items: [{ id: 'kimi-for-coding', name: 'Kimi For Coding' }, { alias: 'k3' }, {}] }), [{ id: 'kimi-for-coding', label: 'Kimi For Coding' }, { id: 'k3', label: 'k3' }])
  assert.throws(() => parseKimiModels({}), { code: 'QUOTA_UPSTREAM_ERROR' })
})

test('grok 套餐：周期类型决定窗口；金额是美分；有月上限时另给一条本月', () => {
  const parsed = parseGrokBilling({
    config: { creditUsagePercent: 25, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-11-21T00:00:00Z', end: '2026-11-28T00:00:00Z' }, monthlyLimit: { val: 20000 }, used: { val: 5000 }, onDemandCap: { val: 1000 }, prepaidBalance: { val: 1234 }, billingPeriodEnd: '2026-12-01T00:00:00Z' },
    subscription_tier: 'SuperGrok',
  })
  assert.deepEqual(parsed.windows, [
    { kind: 'weekly', usedPercent: 25, resetsAt: '2026-11-28T00:00:00Z', status: null },
    { kind: 'monthly', usedPercent: 25, resetsAt: '2026-12-01T00:00:00Z', status: null },
  ])
  assert.deepEqual(parsed.balances, { USD: { total: 12.34 } })
  assert.equal(parsed.plan, 'SuperGrok')
  // 不认识的周期类型不硬套。
  assert.deepEqual(parseGrokBilling({ config: { creditUsagePercent: 5, currentPeriod: { type: 'USAGE_PERIOD_TYPE_NEW' } } }).windows, [{ kind: 'unknown', scope: 'USAGE_PERIOD_TYPE_NEW', usedPercent: 5, resetsAt: null, status: null }])
  assert.throws(() => parseGrokBilling({ config: {} }), { code: 'QUOTA_UPSTREAM_ERROR' })
  assert.throws(() => parseGrokBilling(null), { code: 'QUOTA_UPSTREAM_ERROR' })
  assert.deepEqual(parseGrokIdentity({ email: 'me@example.com' }), { email: 'me@example.com' })
  assert.deepEqual(parseGrokIdentity({}), {})
  assert.deepEqual(parseGrokModels({ result: { currentModelId: 'grok-4.6', availableModels: [{ modelId: 'grok-4.6', name: 'Grok 4.6' }, 'grok-4.5'] } }), [{ id: 'grok-4.6', label: 'Grok 4.6' }, { id: 'grok-4.5', label: 'grok-4.5' }])
})

test('供应商表：kimi 的官方登录标为实验性；两家的登录都以官方 CLI 装了为前提', async () => {
  const { kimi, grok } = createRuntimeProviders({ commands: { kimi: '/nonexistent/kimi', grok: '/nonexistent/grok' } })
  assert.equal(kimi.login.experimental, true)
  assert.equal(await kimi.login.ready(), false)
  assert.equal(await grok.login.ready(), false)
  assert.deepEqual(await kimi.discoverSlots(), [])
  assert.deepEqual(kimi.loginCommand('/accounts/kimi/a').env, { KIMI_CODE_HOME: '/accounts/kimi/a' })
  assert.deepEqual(grok.loginCommand('/accounts/grok/a').env, { GROK_HOME: '/accounts/grok/a' })
  await assert.rejects(kimi.quota(DEFAULT_SLOT, { timeoutMs: 500 }), { code: 'QUOTA_UPSTREAM_UNREACHABLE' })
  await assert.rejects(grok.login.start('/accounts/grok/a', 'device', () => {}, {}), { code: 'QUOTA_UPSTREAM_UNREACHABLE' })
})

/** 一个只关心 kimi / grok 的小服务。 */
async function service(t, { ready = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-kg-'))
  const state = await openState({ stateDir: dir })
  t.after(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); await state.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })
  const secrets = { KIMI_CODING_API_KEY: 'sk-kimi', XAI_API_KEY: 'xai-key' }
  const reads = []
  let finish = () => {}
  const flow = (label, experimental) => ({
    ...(experimental ? { experimental: true } : {}),
    ready: async () => ready,
    methods: [{ id: 'device', label }],
    start: async () => ({ done: new Promise((resolve) => { finish = resolve }), cancel: () => finish({ ok: false, state: 'cancelled', message: '已取消' }) }),
  })
  const created = createService({
    state,
    keyProviders: KEY_PROVIDERS,
    runtimeProviders: {
      kimi: { id: 'kimi', kind: 'runtime', capabilities: { quota: 'live' }, discoverSlots: async () => [], loginCommand: () => ({ command: 'kimi login', note: 'n' }), login: flow('OAuth（实验性）', true), quota: async (slot) => { reads.push('kimi:' + slot); return { windows: [{ kind: '5h', usedPercent: 16 }], account: { plan: 'Allegretto' } } } },
      grok: { id: 'grok', kind: 'runtime', capabilities: { quota: 'live' }, discoverSlots: async () => [], loginCommand: () => ({ command: 'grok login', note: 'n' }), login: flow('登录', false), quota: async (slot) => { reads.push('grok:' + slot); return { windows: [{ kind: 'weekly', usedPercent: 25 }], account: { email: 'me@example.com', plan: 'SuperGrok' } } } },
    },
    credentials: () => ({ resolve: async (ref) => (secrets[ref] === undefined ? undefined : { value: secrets[ref] }), set: async (ref, value) => { secrets[ref] = value }, unset: async (ref) => { delete secrets[ref] } }),
    accountsDir: join(dir, 'accounts'),
    llm: () => undefined,
    fetch: async (url) => (String(url).includes('kimi') ? Response.json({ usages: { limit_5h: { used_ratio: 0.25 } } }) : Response.json({}, { status: 404 })),
    config: normalizeConfig({}).value,
  })
  return { api: created.api, reads, finish: (result) => finish(result) }
}
const byId = (inventory, id) => inventory.providers.find((provider) => provider.id === id)
const settle = () => new Promise((resolve) => setTimeout(resolve, 15))

test('一家两种账号：kimi 先给 API key、再给实验性的登录；grok 先给登录；各自的账号按各自的办法读', async (t) => {
  const h = await service(t)
  const first = await h.api.inventory()
  assert.deepEqual(byId(first, 'kimi').login.methods, [{ id: 'api-key', label: 'API key' }, { id: 'device', label: 'OAuth（实验性）' }])
  assert.deepEqual(byId(first, 'grok').login.methods, [{ id: 'device', label: '登录' }, { id: 'api-key', label: 'API key' }])
  // kimi 的 key 位置已经占了，但还能走登录流程加账号。
  assert.equal(byId(first, 'kimi').login.canAdd, true)
  // xAI 的 key 没有可查额度的官方接口：这个账号没有「刷新」，原因如实给出；它不妨碍这家别的账号去读。
  const keyAccount = byId(first, 'grok').accounts[0]
  assert.deepEqual([keyAccount.origin, keyAccount.auth, keyAccount.actions.includes('refresh'), keyAccount.quotaErrorCode], ['credential', 'api-key', false, 'not-queryable'])
  await assert.rejects(h.api.loginStart({ provider: 'grok', method: 'api-key' }), { code: 'BAD_REQUEST' })

  const started = await h.api.loginStart({ provider: 'grok' })
  await settle()
  h.finish({ ok: true })
  await settle()
  const done = (await h.api.loginStatus({ id: started.login.id })).login
  assert.equal(done.state, 'authorized')
  const accounts = byId(done.inventory, 'grok').accounts
  assert.equal(accounts.length, 2)
  const added = accounts.find((account) => account.accountId === done.accountId)
  assert.deepEqual([added.origin, added.auth, added.email, added.plan, added.quotaSource, added.actions.includes('refresh'), added.actions.includes('relogin')], ['managed', 'device', 'me@example.com', 'SuperGrok', 'live', true, true])
  assert.equal(h.reads.filter((entry) => entry.startsWith('grok:')).length, 1)
  // key 账号重新登录走不了登录流程，只能换 key。
  await assert.rejects(h.api.loginStart({ accountId: accountIdFor('grok', 'ref:XAI_API_KEY') }), { code: 'ACTION_UNSUPPORTED' })
  assert.ok(keyAccount.actions.includes('set-key'))
  // 整家刷新：只读得了的那个账号被读，另一个被如实跳过。
  const refreshed = await h.api.refresh({ provider: 'grok' })
  assert.deepEqual([refreshed.refreshed.length, refreshed.skipped.length], [1, 1])
})

test('官方 CLI 没装：不提供它的登录方式，发起时说明原因；API key 照常可用', async (t) => {
  const h = await service(t, { ready: false })
  const inventory = await h.api.inventory()
  assert.deepEqual(byId(inventory, 'kimi').login.methods, [{ id: 'api-key', label: 'API key' }])
  assert.deepEqual(byId(inventory, 'grok').login.methods, [{ id: 'api-key', label: 'API key' }])
  await assert.rejects(h.api.loginStart({ provider: 'grok' }), { code: 'ACTION_UNSUPPORTED', message: '这台机器上没有装这家的官方 CLI' })
})
