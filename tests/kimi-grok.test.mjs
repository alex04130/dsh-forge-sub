// Kimi 与 Grok：Kimi 官方 CLI 自带接口的输出解析，以及「一家既有 API key 账号又有登录账号」时服务层的行为。
// Kimi 的输出形状取自官方仓库的源码（见 docs/reference/login-flows.md）；Grok 是插件原生接入（见 tests/grok-adapter.test.mjs），
// 这里只用一个假的 secret 型供应商看服务层：登录结果进凭据库、账号登记里只有引用名。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseKimiManagedUsage, parseKimiModels, parseKimiUserinfo } from '../providers/runtime/kimi-kap.js'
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

test('供应商表：kimi 的官方登录标为实验性、以官方 CLI 装了为前提；grok 是原生接入，不要 CLI、没有目录', async () => {
  const { kimi, grok } = createRuntimeProviders({ commands: { kimi: '/nonexistent/kimi' } })
  assert.equal(kimi.login.experimental, true)
  assert.equal(await kimi.login.ready(), false)
  assert.deepEqual(await kimi.discoverSlots(), [])
  assert.deepEqual(kimi.loginCommand('/accounts/kimi/a').env, { KIMI_CODE_HOME: '/accounts/kimi/a' })
  await assert.rejects(kimi.quota(DEFAULT_SLOT, { timeoutMs: 500 }), { code: 'QUOTA_UPSTREAM_UNREACHABLE' })
  assert.equal(grok.storage, 'secret')
  assert.equal(await grok.login.ready(), true)
  assert.deepEqual(grok.login.methods, [{ id: 'device', label: '登录' }])
  assert.deepEqual(await grok.discoverSlots(), [])
  assert.equal(grok.loginCommand, undefined)
  // 没有交来凭据读写口：说明需要登录，不发任何请求。
  await assert.rejects(grok.quota('a1b2', { timeoutMs: 500 }), { code: 'QUOTA_AUTH_REQUIRED' })
  // 配置里还写着 grok 命令：明确报出来，而不是悄悄忽略。
  assert.match(normalizeConfig({ commands: { grok: '/opt/grok' } }).issues[0].message, /不再使用/)
})

/** 一个只关心 kimi / grok 的小服务。 */
async function service(t, { ready = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-kg-'))
  const state = await openState({ stateDir: dir })
  t.after(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); await state.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })
  const secrets = { KIMI_CODING_API_KEY: 'sk-kimi', XAI_API_KEY: 'xai-key' }
  const reads = []
  const forgotten = []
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
      kimi: { id: 'kimi', kind: 'runtime', capabilities: { quota: 'live' }, discoverSlots: async () => [], loginCommand: () => ({ command: 'kimi login', note: 'n' }), login: flow('OAuth（实验性）', true), quota: async (slot) => { reads.push({ slot: 'kimi:' + slot }); return { windows: [{ kind: '5h', usedPercent: 16 }], account: { plan: 'Allegretto' } } } },
      // secret 型：没有目录，登录结果整份进凭据库；读额度时交来绑定到那一条的读写口。
      grok: {
        id: 'grok', kind: 'runtime', storage: 'secret', capabilities: { quota: 'live' }, discoverSlots: async () => [], login: flow('登录', false),
        quota: async (slot, options) => {
          reads.push({ slot, stored: await options.accessor.read(), accountKey: options.accountKey })
          await options.accessor.write('{"bundle":"rotated-secret-value"}')
          return { windows: [{ kind: 'weekly', usedPercent: 25 }], account: { email: 'me@example.com', plan: 'SuperGrok' } }
        },
        forget: (accountKey) => forgotten.push(accountKey),
      },
    },
    credentials: () => ({ resolve: async (ref) => (secrets[ref] === undefined ? undefined : { value: secrets[ref] }), set: async (ref, value) => { secrets[ref] = value }, unset: async (ref) => { delete secrets[ref] } }),
    accountsDir: join(dir, 'accounts'),
    llm: () => undefined,
    fetch: async (url) => (String(url).includes('kimi') ? Response.json({ usages: { limit_5h: { used_ratio: 0.25 } } }) : Response.json({}, { status: 404 })),
    config: normalizeConfig({}).value,
  })
  return { dir, state, secrets, forgotten, api: created.api, native: created.native, reads, finish: (result) => finish(result) }
}
const byId = (inventory, id) => inventory.providers.find((provider) => provider.id === id)
const settle = () => new Promise((resolve) => setTimeout(resolve, 15))

test('一家两种账号：kimi 先给 API key、再给实验性的登录；grok 先给登录；各自的账号按各自的办法读', async (t) => {
  const h = await service(t)
  const first = await h.api.inventory()
  // 每种方式带上种类（面板按它写按钮名）；kimi 的官方登录是设备码一类，另标实验性。grok 的条目没写种类，按 id 认。
  assert.deepEqual(byId(first, 'kimi').login.methods, [{ id: 'api-key', label: 'API key', kind: 'api-key' }, { id: 'device', label: 'OAuth（实验性）', kind: 'device', experimental: true }])
  assert.deepEqual(byId(first, 'grok').login.methods, [{ id: 'device', label: '登录', kind: 'device' }, { id: 'api-key', label: 'API key', kind: 'api-key' }])
  // kimi 的 key 位置已经占了，但还能走登录流程加账号。
  assert.equal(byId(first, 'kimi').login.canAdd, true)
  // xAI 的 key 没有可查额度的官方接口：这个账号没有「刷新」，原因如实给出；它不妨碍这家别的账号去读。
  const keyAccount = byId(first, 'grok').accounts[0]
  assert.deepEqual([keyAccount.origin, keyAccount.auth, keyAccount.actions.includes('refresh'), keyAccount.quotaErrorCode], ['credential', 'api-key', false, 'not-queryable'])
  await assert.rejects(h.api.loginStart({ provider: 'grok', method: 'api-key' }), { code: 'BAD_REQUEST' })

  const started = await h.api.loginStart({ provider: 'grok' })
  await settle()
  // secret 型的登录必须给出凭据；没给就算失败，不留下账号。
  h.finish({ ok: true })
  await settle()
  assert.equal((await h.api.loginStatus({ id: started.login.id })).login.state, 'failed')
  assert.equal(byId(await h.api.inventory(), 'grok').accounts.length, 1)

  const again = await h.api.loginStart({ provider: 'grok' })
  await settle()
  h.finish({ ok: true, secret: '{"bundle":"login-secret-value"}', account: { email: 'me@example.com' } })
  await settle()
  const done = (await h.api.loginStatus({ id: again.login.id })).login
  assert.equal(done.state, 'authorized')
  const accounts = byId(done.inventory, 'grok').accounts
  assert.equal(accounts.length, 2)
  const added = accounts.find((account) => account.accountId === done.accountId)
  assert.deepEqual([added.origin, added.auth, added.email, added.plan, added.quotaSource, added.actions.includes('refresh'), added.actions.includes('relogin')], ['managed', 'device', 'me@example.com', 'SuperGrok', 'live', true, true])
  // 登录结果只在凭据库里，引用名带插件前缀；读额度时供应商经读写口读到它、并把轮换出的新凭据写回同一条。
  await h.state.flush()
  const record = JSON.parse(await readFile(join(h.dir, 'accounts.json'), 'utf8')).accounts.find((account) => account.accountId === done.accountId)
  assert.match(record.source.tokenRef, /^FORGE_SUBSCRIPTION_GROK_[0-9A-F]{12}$/)
  assert.deepEqual(Object.keys(record.source).sort(), ['auth', 'kind', 'managed', 'slot', 'tokenRef'])
  const grokReads = h.reads.filter((entry) => entry.accountKey !== undefined)
  assert.deepEqual(grokReads, [{ slot: record.source.slot, stored: '{"bundle":"login-secret-value"}', accountKey: done.accountId }])
  assert.equal(h.secrets[record.source.tokenRef], '{"bundle":"rotated-secret-value"}')
  assert.deepEqual(h.forgotten, [done.accountId])
  for (const file of await readdir(h.dir)) {
    if (!file.endsWith('.json')) continue
    const text = await readFile(join(h.dir, file), 'utf8')
    assert.ok(!text.includes('secret-value'), file + ' 里出现了凭据')
  }
  assert.ok(!JSON.stringify(done).includes('secret-value'))
  // 进程内的读写口：只给 secret 型的账号。
  assert.equal(await h.native.accessor('grok', done.accountId).read(), '{"bundle":"rotated-secret-value"}')
  assert.equal(h.native.accessor('grok', accountIdFor('grok', 'ref:XAI_API_KEY')), undefined)
  assert.deepEqual(h.native.accounts('grok').map((account) => account.accountId), [done.accountId])
  // key 账号重新登录走不了登录流程，只能换 key。
  await assert.rejects(h.api.loginStart({ accountId: accountIdFor('grok', 'ref:XAI_API_KEY') }), { code: 'ACTION_UNSUPPORTED' })
  assert.ok(keyAccount.actions.includes('set-key'))
  // 整家刷新：只读得了的那个账号被读，另一个被如实跳过。
  const refreshed = await h.api.refresh({ provider: 'grok' })
  assert.deepEqual([refreshed.refreshed.length, refreshed.skipped.length], [1, 1])
  // 重新登录覆盖同一条；移除连同凭据库里那一条一起删掉。
  const relogin = await h.api.loginStart({ accountId: done.accountId })
  await settle()
  h.finish({ ok: true, secret: '{"bundle":"second-login-value"}' })
  await settle()
  assert.equal((await h.api.loginStatus({ id: relogin.login.id })).login.state, 'authorized')
  assert.equal(h.secrets[record.source.tokenRef], '{"bundle":"rotated-secret-value"}')
  assert.equal(Object.keys(h.secrets).filter((ref) => ref.startsWith('FORGE_SUBSCRIPTION_GROK_')).length, 1)
  await h.api.accountAction('remove', { accountId: done.accountId })
  assert.equal(h.secrets[record.source.tokenRef], undefined)
  assert.deepEqual(h.forgotten, [done.accountId, done.accountId, done.accountId])
  assert.equal(h.native.accessor('grok', done.accountId), undefined)
})

test('官方 CLI 没装：不提供它的登录方式，发起时说明原因；API key 照常可用', async (t) => {
  const h = await service(t, { ready: false })
  const inventory = await h.api.inventory()
  assert.deepEqual(byId(inventory, 'kimi').login.methods, [{ id: 'api-key', label: 'API key', kind: 'api-key' }])
  assert.deepEqual(byId(inventory, 'grok').login.methods, [{ id: 'api-key', label: 'API key', kind: 'api-key' }])
  await assert.rejects(h.api.loginStart({ provider: 'grok' }), { code: 'ACTION_UNSUPPORTED', message: '这台机器上没有装这家的官方 CLI' })
})
