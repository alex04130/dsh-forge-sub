// @ts-check
// KeyPool：真的（CredentialKeyPool，真的选号引擎与状态文件、假的凭据库）与假的（MemoryKeyPool）跑同一组契约，再加真的那一份自己的几条。
// 全用编的 key，没有一样东西连 Kimi；这个文件不起整个服务（见 tsconfig.json 开头的说明）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from './contracts/key-pool.contract.js'
import { MemoryKeyPool } from './fakes/memory-key-pool.js'
import { CredentialKeyPool, keyFailureKind } from '../host/key-pool.js'
import { AutoSwitch } from '../host/auto-switch.js'
import { createSelector, currentOfPool } from '../core/selection.js'
import { accountIdFor, poolOf } from '../core/ids.js'
import { KEY_PROVIDERS } from '../providers/key/index.js'
import { openState, pinAccount } from '../store/state.js'

const NOW = Date.parse('2026-12-05T10:00:00Z')
const REFS = KEY_PROVIDERS.kimi.credentialRefs
/** @param {number} index */
const keyOf = (index) => 'sk-kimi-FAKE-contract-' + index + '-0000000000'

/**
 * 搭一个真的 key 池：临时状态目录里登记几把 Kimi key（引用名照 KIMI_CODING_API_KEY…），假的凭据库，真的选号引擎。
 * exhausted：这几把的新鲜读数显示 5 小时窗口用尽（候选里带 exhausted 的窗口，同 host/service.js 的 candidatesFor 算好的那样）。
 * usedPercent：第几把的 5 小时窗口用了百分之几（每次选号时现读，测试中途改它就是「读数变了」）。
 * @param {import('node:test').TestContext} t
 * @param {import('./contracts/key-pool.contract.js').KeyPoolSetup & { allowlist?: Record<string, string[]>, disabledModels?: string[], exhausted?: number[], usedPercent?: Record<number, number> }} setup
 */
async function credentialPool(t, setup) {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-keypool-'))
  const refs = REFS.slice(0, setup.keys)
  const ids = refs.map((ref) => accountIdFor('kimi', 'ref:' + ref))
  const accounts = refs.map((ref, index) => ({
    provider: 'kimi', accountId: ids[index], identity: 'ref:' + ref, label: index === 0 ? ref : 'Kimi ' + (index + 1),
    enabled: !(setup.disabled ?? []).includes(index), pinned: setup.current === index, multiplier: 1,
    source: { kind: 'credential-ref', ref }, createdAt: index + 1,
  }))
  await writeFile(join(dir, 'accounts.json'), JSON.stringify({ version: 1, accounts, removed: [] }) + '\n')
  const state = await openState({ stateDir: dir, now: () => NOW })
  t.after(async () => { await state.flush(); await rm(dir, { recursive: true, force: true }) })
  /** @type {Record<string, string>} */
  const secrets = Object.fromEntries(refs.map((ref, index) => [ref, keyOf(index)]))
  /** @type {Array<[string, string]>} */
  const authLost = []
  const selector = createSelector({ now: () => NOW, autoSwitch: () => setup.autoSwitch })
  const used = new Set((setup.exhausted ?? []).map((index) => ids[index]))
  /** @param {string} accountId */
  const reading = (accountId) => setup.usedPercent?.[ids.indexOf(accountId)]
  const candidates = () => state.accounts.get().accounts.filter((account) => account.provider === 'kimi')
    .map((account) => ({
      accountId: account.accountId, enabled: account.enabled, pinned: account.pinned, multiplier: account.multiplier, pool: poolOf(account),
      windows: used.has(account.accountId) ? [{ kind: '5h', usedPercent: 100, resetsAtMs: NOW + 60 * 60_000, exhausted: true }]
        : reading(account.accountId) !== undefined ? [{ kind: '5h', usedPercent: /** @type {number} */ (reading(account.accountId)), resetsAtMs: NOW + 60 * 60_000, exhausted: false }] : [],
    }))
  const pool = new CredentialKeyPool({
    provider: 'kimi',
    pool: 'key',
    selector,
    autoSwitch: () => setup.autoSwitch,
    accounts: () => state.accounts.get().accounts,
    candidates,
    credentials: () => ({ resolve: async (ref) => (secrets[ref] === undefined ? undefined : { value: secrets[ref] }) }),
    allowlist: () => setup.allowlist ?? {},
    limits: () => ({}),
    isModelEnabled: (model) => !(setup.disabledModels ?? []).includes(model),
    reportAuthLost: async (accountId, message) => { authLost.push([accountId, message]) },
  })
  return {
    pool,
    ids,
    keys: refs.map((_, index) => keyOf(index)),
    now: NOW,
    selector,
    secrets,
    authLost,
    state,
    candidates,
    /** @param {string} accountId @param {string | null} value */
    setKey: async (accountId, value) => {
      const ref = refs[ids.indexOf(accountId)]
      if (value === null) delete secrets[ref]
      else secrets[ref] = value
    },
  }
}

run('CredentialKeyPool', credentialPool)

run('MemoryKeyPool', async (_t, setup) => {
  const ids = Array.from({ length: setup.keys }, (_, index) => 'm' + String(index).padStart(11, '0'))
  const pool = new MemoryKeyPool({
    keys: ids.map((accountId, index) => ({ accountId, key: keyOf(index), enabled: !(setup.disabled ?? []).includes(index) })),
    current: setup.current === null || setup.current === undefined ? null : ids[setup.current],
    autoSwitch: () => setup.autoSwitch,
    now: () => NOW,
  })
  return { pool, ids, keys: ids.map((_, index) => keyOf(index)), now: NOW, setKey: async (accountId, value) => pool.setKey(accountId, value) }
})

test('失败的归类：明确的额度用尽一类；key 被拒、取不到一类；别的（含认不出的码）都不换也不记', () => {
  const kind = (/** @type {string} */ code, message = '') => keyFailureKind({ code, message }, 'kimi').kind
  for (const code of ['QUOTA', 'ACCOUNT_QUOTA', 'USAGE_LIMIT_EXCEEDED', 'QUOTA_EXCEEDED']) assert.equal(kind(code), 'quota', code)
  for (const code of ['AUTH', 'UNAUTHORIZED', 'FORBIDDEN', 'INVALID_API_KEY', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL']) assert.equal(kind(code), 'credential', code)
  for (const code of ['RATE_LIMIT', 'TOO_MANY_REQUESTS', 'OVERLOADED', 'SERVER', 'TIMEOUT', 'EMPTY_RESPONSE', 'TRANSPORT', 'STREAM_CLOSED', 'ABORTED', 'HTTP_429', 'HTTP_403', '']) assert.equal(kind(code), 'other', code)
  // 给了码就只看码（选号引擎的规则），message 不拿来猜；KeyFailure 的 message 本来也不放上游原文。
  assert.equal(kind('HTTP_429', 'concurrent request limit'), 'other')
})

test('CredentialKeyPool：key 每次请求从凭据库现取；选号不带会话（不写会话游标）；停用的模型、allowlist 照旧挡', async (t) => {
  const h = await credentialPool(t, { keys: 2, current: 0, autoSwitch: true, allowlist: { k3: [] }, disabledModels: ['k3.1-pro'] })
  /** @type {string[]} */
  const resolved = []
  const resolveKey = h.pool.resolveKey
  const binding = await h.pool.acquire({ model: 'kimi-for-coding' })
  for (let i = 0; i < 3; i += 1) { resolved.push(await resolveKey(binding.accountId)); if (i === 1) await h.setKey(binding.accountId, 'sk-kimi-FAKE-rotated-0000000000') }
  assert.deepEqual(resolved, [h.keys[0], h.keys[0], 'sk-kimi-FAKE-rotated-0000000000'])
  await h.pool.commit(binding.bindingId)
  await h.pool.release(binding.bindingId)
  assert.deepEqual(h.selector.stats(), { bindings: 0, cursors: 0, cooldowns: 0 })
  await assert.rejects(h.pool.acquire({ model: 'k3.1-pro' }), { code: 'UNKNOWN_MODEL' })
  await assert.rejects(h.pool.acquire({ model: 'k3' }), { code: 'MODEL_NO_ALLOWED_ACCOUNT' })
  assert.deepEqual(await h.pool.usableModels(['kimi-for-coding', 'k3', 'k3.1-pro']), ['kimi-for-coding'])
  // reportAuthLost 照原样交给宿主（宿主把它记进读数，面板标「需更换 key」）。
  await h.pool.reportAuthLost(h.ids[1], 'key 被拒（HTTP 401）')
  assert.deepEqual(h.authLost, [[h.ids[1], 'key 被拒（HTTP 401）']])
})

test('CredentialKeyPool：新鲜读数显示当前 key 用尽 → 开着自动切换落到下一把（同今天，当前 key 不动）；关着照实失败，excluded 写明 QUOTA_EXHAUSTED:5h，它不在冷却里、没有恢复时刻', async (t) => {
  const on = await credentialPool(t, { keys: 2, current: 0, autoSwitch: true, exhausted: [0] })
  const binding = await on.pool.acquire({ model: 'kimi-for-coding' })
  assert.equal(binding.accountId, on.ids[1])
  await on.pool.release(binding.bindingId)
  assert.equal(currentOfPool(on.state.accounts.get().accounts, 'kimi', 'key')?.accountId, on.ids[0])
  const off = await credentialPool(t, { keys: 2, current: 0, autoSwitch: false, exhausted: [0] })
  await assert.rejects(off.pool.acquire({ model: 'kimi-for-coding' }), {
    code: 'POOL_EXHAUSTED',
    details: { provider: 'kimi', model: 'kimi-for-coding', pool: 'key', rotation: 'none', excluded: [{ accountId: off.ids[0], reason: 'QUOTA_EXHAUSTED:5h' }], cooling: [] },
  })
})

test('CredentialKeyPool：开着自动切换、当前 key 能用时照池的声明（auto）选号，同一次请求里的额度换 key 还在；当前 key 因被拒在冷却时只按当前 key 选（none）', async (t) => {
  const on = await credentialPool(t, { keys: 2, current: 0, autoSwitch: true })
  /** @type {Array<string | undefined>} */
  const asked = []
  const begin = on.selector.begin
  on.selector.begin = (request) => { asked.push(request.rotation); return begin(request) }
  const binding = await on.pool.acquire({ model: 'kimi-for-coding' })
  assert.deepEqual(await on.pool.failBeforeOutput(binding.bindingId, { code: 'ACCOUNT_QUOTA', message: '契约：额度', retryAfterMs: 60_000 }), { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: on.ids[1] })
  await on.pool.release(binding.bindingId)
  on.selector.reportFailure({ provider: 'kimi', pool: 'key', accountId: on.ids[0], model: 'kimi-for-coding' }, { code: 'AUTH' })
  await assert.rejects(on.pool.acquire({ model: 'kimi-for-coding' }), { code: 'POOL_EXHAUSTED' })
  assert.deepEqual(asked, [undefined, 'none'])
})

test('CredentialKeyPool：开着、新鲜读数显示当前 key 用尽 → 落到 B；B 被拒（401）之后的请求照实失败（NEXT_KEY_BLOCKED），不跳过 B 落到 C；当前 key 一直是 A', async (t) => {
  const h = await credentialPool(t, { keys: 3, current: 0, autoSwitch: true, exhausted: [0] })
  const onB = await h.pool.acquire({ model: 'kimi-for-coding' })
  assert.equal(onB.accountId, h.ids[1])
  assert.deepEqual(await h.pool.failBeforeOutput(onB.bindingId, { code: 'AUTH', message: 'Kimi：key 被拒（HTTP 401）' }), { action: 'throw', code: 'AUTH' })
  await h.pool.release(onB.bindingId)
  await assert.rejects(h.pool.acquire({ model: 'kimi-for-coding' }), {
    code: 'POOL_EXHAUSTED',
    details: { provider: 'kimi', model: 'kimi-for-coding', pool: 'key', reason: 'NEXT_KEY_BLOCKED', excluded: [{ accountId: h.ids[1], reason: 'COOLDOWN' }], earliestRecoveryMs: NOW + 60 * 60_000, cooling: [{ accountId: h.ids[1], reason: 'AUTH' }] },
  })
  assert.equal(currentOfPool(h.state.accounts.get().accounts, 'kimi', 'key')?.accountId, h.ids[0])
  // B 换了值（凭据类冷却清掉）之后又落到 B
  h.selector.clearCooldown({ provider: 'kimi', accountId: h.ids[1], reasons: ['AUTH'] })
  const again = await h.pool.acquire({ model: 'kimi-for-coding' })
  assert.equal(again.accountId, h.ids[1])
  await h.pool.release(again.bindingId)
})

test('CredentialKeyPool：allowlist 不放行当前 key 的模型 → 开关两种情形都是 MODEL_NO_ALLOWED_ACCOUNT，不落到 allowlist 放行的 B 上；usableModels 有当前 key 时只看它，没有当前 key 时看启用的', async (t) => {
  for (const autoSwitch of [true, false]) {
    /** @type {import('./contracts/key-pool.contract.js').KeyPoolSetup & { allowlist?: Record<string, string[]> }} */
    const setup = { keys: 2, current: 0, autoSwitch }
    const h = await credentialPool(t, setup)
    setup.allowlist = { 'kimi-for-coding': [h.ids[1]] }
    await assert.rejects(h.pool.acquire({ model: 'kimi-for-coding' }), { code: 'MODEL_NO_ALLOWED_ACCOUNT' }, String(autoSwitch))
    assert.deepEqual(await h.pool.usableModels(['kimi-for-coding', 'k3']), ['k3'], String(autoSwitch))
    // allowlist 放行的模型照旧落在当前 key 上
    const k3 = await h.pool.acquire({ model: 'k3' })
    assert.equal(k3.accountId, h.ids[0])
    await h.pool.release(k3.bindingId)
  }
  // 没有当前 key：照旧看启用的 key（模型列着，选号时照实失败「还没有设为当前的 key」）
  /** @type {import('./contracts/key-pool.contract.js').KeyPoolSetup & { allowlist?: Record<string, string[]> }} */
  const loose = { keys: 2, current: null, autoSwitch: true }
  const none = await credentialPool(t, loose)
  loose.allowlist = { 'kimi-for-coding': [none.ids[1]] }
  assert.deepEqual(await none.pool.usableModels(['kimi-for-coding', 'k3']), ['kimi-for-coding', 'k3'])
  await assert.rejects(none.pool.acquire({ model: 'kimi-for-coding' }), (/** @type {any} */ error) => error.code === 'POOL_EXHAUSTED' && error.details?.reason === 'NO_CURRENT_ACCOUNT')
})

test('CredentialKeyPool：只认这一家、这个池的 key 账号；凭据服务不在或抛错时是 CREDENTIALS_UNAVAILABLE（不是这把 key 被删了），引用名没有值才是 MISSING_CREDENTIAL；都不带原话', async (t) => {
  const h = await credentialPool(t, { keys: 1, current: 0, autoSwitch: true })
  const broken = new CredentialKeyPool({
    provider: 'kimi', pool: 'key', selector: h.selector, autoSwitch: () => false,
    accounts: () => [{ provider: 'kimi', accountId: h.ids[0], identity: 'ref:' + REFS[0], label: REFS[0], enabled: true, pinned: true, multiplier: 1, source: { kind: 'credential-ref', ref: REFS[0] }, createdAt: 1 },
      { provider: 'deepseek', accountId: 'dddddddddddd', identity: 'ref:DEEPSEEK_API_KEY', label: 'DEEPSEEK_API_KEY', enabled: true, pinned: false, multiplier: 1, source: { kind: 'credential-ref', ref: 'DEEPSEEK_API_KEY' }, createdAt: 2 }],
    candidates: () => [],
    credentials: () => ({ resolve: async (ref) => { throw new Error('凭据库读 ' + ref + ' 失败') } }),
    allowlist: () => ({}), limits: () => ({}), isModelEnabled: () => true, reportAuthLost: async () => {},
  })
  for (const [accountId, code] of [[h.ids[0], 'CREDENTIALS_UNAVAILABLE'], ['dddddddddddd', 'MISSING_CREDENTIAL']]) {
    const error = await broken.resolveKey(accountId).then(() => null, (/** @type {any} */ caught) => caught)
    assert.equal(error?.code, code, accountId)
    assert.ok(!String(error?.message).includes(REFS[0]) && !String(error?.message).includes('DEEPSEEK'))
  }
  assert.deepEqual((await broken.accounts()).map((entry) => entry.accountId), [h.ids[0]])
  const absent = new CredentialKeyPool({
    provider: 'kimi', pool: 'key', selector: h.selector, autoSwitch: () => false, accounts: () => [], candidates: () => [], credentials: () => undefined,
    allowlist: () => ({}), limits: () => ({}), isModelEnabled: () => true, reportAuthLost: async () => {},
  })
  // 账号登记里没有这把：照旧 MISSING_CREDENTIAL（不是凭据服务的事）
  await assert.rejects(absent.resolveKey(h.ids[0]), { code: 'MISSING_CREDENTIAL' })
  assert.deepEqual(await absent.usableModels(['kimi-for-coding']), [])
  const noService = new CredentialKeyPool({
    provider: 'kimi', pool: 'key', selector: h.selector, autoSwitch: () => false, accounts: () => h.state.accounts.get().accounts, candidates: () => [], credentials: () => undefined,
    allowlist: () => ({}), limits: () => ({}), isModelEnabled: () => true, reportAuthLost: async () => {},
  })
  await assert.rejects(noService.resolveKey(h.ids[0]), { code: 'CREDENTIALS_UNAVAILABLE' })
  // 凭据服务在、引用名没有值：MISSING_CREDENTIAL
  await h.setKey(h.ids[0], null)
  await assert.rejects(h.pool.resolveKey(h.ids[0]), { code: 'MISSING_CREDENTIAL' })
})

// ── 全局切号：AutoSwitch 包在真的 key 池外面（kimi-key-route-plan 4.1 后半、4.6「全局切号」；照主人 2026-12-05 的改法） ──

/**
 * 真的 key 池外面包一层 AutoSwitch。这家的自动切换开关由 setup.autoSwitch 定（选号引擎与 AutoSwitch 读的是同一个开关）。
 * @param {import('node:test').TestContext} t
 * @param {import('./contracts/key-pool.contract.js').KeyPoolSetup & { allowlist?: Record<string, string[]>, usedPercent?: Record<number, number> }} setup
 * @param {{ failWrites?: boolean }} [options] failWrites：账号登记的写盘失败（内存里照样改了）
 */
async function autoPool(t, setup, options = {}) {
  const h = await credentialPool(t, setup)
  /** @type {string[]} */
  const switched = []
  /** @type {unknown[]} */
  const writeErrors = []
  const store = h.state.accounts
  const auto = new AutoSwitch({
    inner: h.pool,
    provider: 'kimi',
    pool: 'key',
    enabled: () => setup.autoSwitch,
    accounts: options.failWrites === true
      ? { get: () => store.get(), update: async (fn) => { await store.update(fn); throw Object.assign(new Error('写入状态文件失败：磁盘满了'), { code: 'STATE_WRITE_FAILED' }) } }
      : store,
    candidates: h.candidates,
    cooldowns: () => h.selector.cooldowns(),
    allowlist: () => setup.allowlist ?? {},
    limits: () => ({}),
    now: () => NOW,
    onSwitched: (provider) => { switched.push(provider) },
    onWriteError: (error) => { writeErrors.push(error) },
  })
  const current = () => currentOfPool(store.get().accounts, 'kimi', 'key')?.accountId ?? null
  const switches = () => (store.get().switches ?? []).map(({ at: _at, ...entry }) => entry)
  const reasons = () => h.selector.cooldowns().map((entry) => [entry.accountId, entry.reason])
  return { ...h, auto, switched, writeErrors, current, switches, reasons }
}

// AutoSwitch 自己也是 KeyPool：照样过整组契约。
run('AutoSwitch(CredentialKeyPool)', async (t, setup) => {
  const h = await autoPool(t, setup)
  return { pool: h.auto, ids: h.ids, keys: h.keys, now: h.now, setKey: h.setKey }
})

const QUOTA = { code: 'ACCOUNT_QUOTA', message: 'Kimi：额度用尽', retryAfterMs: 30 * 60_000 }

test('全局切号：出内容前额度用尽 → 当前 key 换到下一把，记一条 { by: auto, reason: quota-exhausted, from, to }；这一次换那一把重发', async (t) => {
  const h = await autoPool(t, { keys: 3, current: 0, autoSwitch: true })
  const binding = await h.auto.acquire({ model: 'kimi-for-coding' })
  assert.equal(binding.accountId, h.ids[0])
  const decision = await h.auto.failBeforeOutput(binding.bindingId, QUOTA)
  assert.deepEqual(decision, { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: h.ids[1] })
  assert.equal(h.current(), h.ids[1])
  assert.deepEqual(h.switches(), [{ by: 'auto', provider: 'kimi', pool: 'key', from: h.ids[0], to: h.ids[1], reason: 'quota-exhausted' }])
  assert.equal(h.state.accounts.get().switches?.[0].at, NOW)
  assert.deepEqual(h.switched, ['kimi'])
  // 所有会话的下一步都落在新的当前 key 上。
  await h.auto.release(binding.bindingId)
  assert.equal((await h.auto.acquire({ model: 'k3' })).accountId, h.ids[1])
  assert.equal((await h.auto.accounts()).find((entry) => entry.current)?.accountId, h.ids[1])
})

test('全局切号：十个绑定同时撞上同一把用尽的 key，只换一次、只记一条', async (t) => {
  const h = await autoPool(t, { keys: 3, current: 0, autoSwitch: true })
  const bindings = await Promise.all(Array.from({ length: 10 }, () => h.auto.acquire({ model: 'kimi-for-coding' })))
  assert.ok(bindings.every((binding) => binding.accountId === h.ids[0]))
  const decisions = await Promise.all(bindings.map((binding) => h.auto.failBeforeOutput(binding.bindingId, QUOTA)))
  // 每一次都换下一把重发（这一次的事）；池的当前 key 只换了一次。
  assert.ok(decisions.every((decision) => decision.action === 'switch' && decision.accountId === h.ids[1]))
  assert.equal(h.current(), h.ids[1])
  assert.equal(h.switches().length, 1)
  assert.deepEqual(h.switched, ['kimi'])
})

test('全局切号：写之前当前 key 已经被换过（人刚设了别的）→ 不动；这一次跟上人设的那一把重发（不是快照里的下一把）', async (t) => {
  const h = await autoPool(t, { keys: 3, current: 0, autoSwitch: true })
  const binding = await h.auto.acquire({ model: 'kimi-for-coding' })
  await h.state.accounts.update((file) => pinAccount(file, { provider: 'kimi', accountId: h.ids[2] }, { by: 'panel', at: NOW }))
  const decision = await h.auto.failBeforeOutput(binding.bindingId, QUOTA)
  assert.deepEqual(decision, { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: h.ids[2] })
  assert.equal(h.current(), h.ids[2])
  assert.deepEqual(h.switches().map((entry) => entry.by), ['panel'])
  assert.deepEqual(h.switched, [])
})

// ── 跟上（kimi-key-route-plan 第 6 节第三处）：出内容前额度用尽、池的当前 key 已经被别人从出错的那把换走 → 这一次跟上它 ──

test('跟上：两个请求的排序不同（读数在两次选号之间变了）——先失败的把当前 key 换到 B，后失败的跟上到 B（不去它自己快照里的 C）；两个都在 B 上，切号记录一条', async (t) => {
  /** @type {Record<number, number>} */
  const usedPercent = { 1: 10, 2: 50 }
  const h = await autoPool(t, { keys: 3, current: 0, autoSwitch: true, usedPercent })
  const first = await h.auto.acquire({ model: 'kimi-for-coding' })
  // 读数变了：C 比 B 剩得多，后一个请求的快照是 A、C、B
  usedPercent[1] = 50
  usedPercent[2] = 10
  const second = await h.auto.acquire({ model: 'kimi-for-coding' })
  assert.deepEqual([first.accountId, second.accountId], [h.ids[0], h.ids[0]])
  assert.deepEqual(await h.auto.failBeforeOutput(first.bindingId, QUOTA), { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: h.ids[1] })
  assert.equal(h.current(), h.ids[1])
  assert.deepEqual(await h.auto.failBeforeOutput(second.bindingId, QUOTA), { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: h.ids[1] })
  assert.equal(h.current(), h.ids[1])
  assert.deepEqual(h.switches(), [{ by: 'auto', provider: 'kimi', pool: 'key', from: h.ids[0], to: h.ids[1], reason: 'quota-exhausted' }])
  assert.deepEqual(h.switched, ['kimi'])
})

test('跟上：池已换到的那一把这一次已经试过（不在冷却）→ 不跟，照快照的顺序换；当前 key 不动', async (t) => {
  const h = await autoPool(t, { keys: 4, current: 0, autoSwitch: true })
  const binding = await h.auto.acquire({ model: 'kimi-for-coding' })
  // A 用尽 → B（当前 key 换到 B），B 用尽 → C（当前 key 换到 C）
  assert.deepEqual(await h.auto.failBeforeOutput(binding.bindingId, QUOTA), { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: h.ids[1] })
  assert.deepEqual(await h.auto.failBeforeOutput(binding.bindingId, QUOTA), { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: h.ids[2] })
  assert.equal(h.current(), h.ids[2])
  // 人把当前 key 设回 B，并清掉 B 的冷却：B 能用，但这一次已经试过
  await h.state.accounts.update((file) => pinAccount(file, { provider: 'kimi', accountId: h.ids[1] }, { by: 'panel', at: NOW }))
  h.selector.clearCooldown({ provider: 'kimi', accountId: h.ids[1] })
  assert.deepEqual(await h.auto.failBeforeOutput(binding.bindingId, QUOTA), { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: h.ids[3] })
  assert.equal(h.current(), h.ids[1])
  assert.deepEqual(h.switches().map((entry) => [entry.by, entry.to]), [['auto', h.ids[1]], ['auto', h.ids[2]], ['panel', h.ids[1]]])
})

test('全局切号：池里没有当前 key → 选号照实失败（NO_CURRENT_ACCOUNT），不挑一把来用、不设当前；选中之后当前 key 被人取消了，出错的就不是当前 key → 不设当前，这一次照样换下一把', async (t) => {
  const none = await autoPool(t, { keys: 2, current: null, autoSwitch: true })
  await assert.rejects(none.auto.acquire({ model: 'kimi-for-coding' }), { code: 'POOL_EXHAUSTED', details: { provider: 'kimi', model: 'kimi-for-coding', pool: 'key', rotation: 'none', reason: 'NO_CURRENT_ACCOUNT', excluded: [], cooling: [] } })
  assert.deepEqual([none.current(), none.switches(), none.switched], [null, [], []])
  const h = await autoPool(t, { keys: 2, current: 0, autoSwitch: true })
  const binding = await h.auto.acquire({ model: 'kimi-for-coding' })
  await h.state.accounts.update((file) => ({ ...file, accounts: file.accounts.map((account) => ({ ...account, pinned: false })) }))
  assert.equal((await h.auto.failBeforeOutput(binding.bindingId, QUOTA)).action, 'switch')
  assert.equal(h.current(), null)
  assert.deepEqual(h.switches(), [])
})

test('全局切号：这家关着自动切换 → 额度用尽照样记冷却，当前 key 不动，这一次不换、不重发，原来的失败照交（02 §4.2「这家关了自动切换」）', async (t) => {
  const h = await autoPool(t, { keys: 2, current: 0, autoSwitch: false })
  const binding = await h.auto.acquire({ model: 'kimi-for-coding' })
  assert.deepEqual(await h.auto.failBeforeOutput(binding.bindingId, QUOTA), { action: 'throw', code: 'QUOTA_EXCEEDED' })
  assert.equal(h.current(), h.ids[0])
  assert.deepEqual(h.switches(), [])
  assert.deepEqual(h.reasons(), [[h.ids[0], 'QUOTA_EXCEEDED']])
  assert.equal(h.selector.cooldowns()[0].untilMs, NOW + 30 * 60_000)
  // 之后的请求也只用当前 key：它在冷却就照实失败，不落到第二把上。
  await assert.rejects(h.auto.acquire({ model: 'kimi-for-coding' }), {
    code: 'POOL_EXHAUSTED',
    details: { provider: 'kimi', model: 'kimi-for-coding', pool: 'key', rotation: 'none', excluded: [{ accountId: h.ids[0], reason: 'COOLDOWN' }], earliestRecoveryMs: NOW + 30 * 60_000, cooling: [{ accountId: h.ids[0], reason: 'QUOTA_EXCEEDED' }] },
  })
  // 出内容后也一样：只记冷却（先清掉上面那条，好让这一次选得上当前 key）。
  h.selector.clearCooldown({ provider: 'kimi', accountId: h.ids[0] })
  const after = await h.auto.acquire({ model: 'kimi-for-coding' })
  assert.equal(after.accountId, h.ids[0])
  await h.auto.commit(after.bindingId)
  await h.auto.failAfterOutput(after.bindingId, QUOTA)
  assert.deepEqual([h.current(), h.switches(), h.reasons()], [h.ids[0], [], [[h.ids[0], 'QUOTA_EXCEEDED']]])
  assert.deepEqual(h.switched, [])
})

// 关着时记下的额度冷却、之后才打开（README「Kimi key 号池」：当前 key 因额度不能用时落到下一把，当前 key 不动、不记切号；
// 把当前 key 也换走留到以后，kimi-key-route-plan 3.3 第 1 条、第 6 节末）。面板在 Kimi 页写明这件事（29-kimi-current-quota）。
test('全局切号：关着时当前 key 额度用尽、之后才打开 → 之后的请求落到下一把，当前 key 不动、不记切号；冷却一清又回到当前 key', async (t) => {
  const setup = { keys: 2, current: 0, autoSwitch: false }
  const h = await autoPool(t, setup)
  const first = await h.auto.acquire({ model: 'kimi-for-coding' })
  assert.deepEqual(await h.auto.failBeforeOutput(first.bindingId, QUOTA), { action: 'throw', code: 'QUOTA_EXCEEDED' })
  await h.auto.release(first.bindingId)
  setup.autoSwitch = true
  for (let index = 0; index < 3; index += 1) {
    const binding = await h.auto.acquire({ model: 'kimi-for-coding' })
    assert.equal(binding.accountId, h.ids[1], '第 ' + (index + 1) + ' 个请求落到下一把')
    await h.auto.commit(binding.bindingId)
    await h.auto.release(binding.bindingId)
  }
  assert.equal(h.current(), h.ids[0], '当前 key 不动')
  assert.deepEqual(h.switches(), [], '不记切号')
  assert.deepEqual(h.switched, [])
  assert.deepEqual(h.reasons(), [[h.ids[0], 'QUOTA_EXCEEDED']])
  h.selector.clearCooldown({ provider: 'kimi', accountId: h.ids[0] })
  assert.equal((await h.auto.acquire({ model: 'kimi-for-coding' })).accountId, h.ids[0], '冷却清掉：回到当前 key')
})

test('全局切号：不是明确的额度用尽（限速、上游忙、服务端、断流、认不出的码）→ 当前 key 不动，这一次不换，也不冷却', async (t) => {
  const h = await autoPool(t, { keys: 2, current: 0, autoSwitch: true })
  for (const code of ['RATE_LIMIT', 'OVERLOADED', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'HTTP_429', 'HTTP_403']) {
    const binding = await h.auto.acquire({ model: 'kimi-for-coding' })
    const decision = await h.auto.failBeforeOutput(binding.bindingId, { code, message: 'Kimi：' + code, retryAfterMs: 60_000 })
    assert.equal(decision.action, 'throw', code)
    await h.auto.release(binding.bindingId)
    const after = await h.auto.acquire({ model: 'kimi-for-coding' })
    await h.auto.commit(after.bindingId)
    await h.auto.failAfterOutput(after.bindingId, { code, message: 'Kimi：' + code })
    await h.auto.release(after.bindingId)
  }
  assert.deepEqual([h.current(), h.switches(), h.reasons(), h.switched], [h.ids[0], [], [], []])
})

test('全局切号：key 被拒（401）→ 当前 key 不动，这一次不换；照旧冷却一小时、标成要更换 key，之后的请求也不落到别的 key 上', async (t) => {
  const h = await autoPool(t, { keys: 2, current: 0, autoSwitch: true })
  const binding = await h.auto.acquire({ model: 'kimi-for-coding' })
  assert.deepEqual(await h.auto.failBeforeOutput(binding.bindingId, { code: 'AUTH', message: 'Kimi：key 被拒（HTTP 401）' }), { action: 'throw', code: 'AUTH' })
  await h.auto.reportAuthLost(h.ids[0], 'Kimi：key 被拒（HTTP 401）')
  assert.deepEqual(h.authLost, [[h.ids[0], 'Kimi：key 被拒（HTTP 401）']])
  assert.deepEqual([h.current(), h.switches()], [h.ids[0], []])
  assert.deepEqual(h.reasons(), [[h.ids[0], 'AUTH']])
  assert.equal(h.selector.cooldowns()[0].untilMs, NOW + 60 * 60_000)
  await h.auto.release(binding.bindingId)
  // 开着自动切换也一样：下一次请求从当前 key 起步，它因被拒在冷却 → 照实失败，不落到第二把上。
  await assert.rejects(h.auto.acquire({ model: 'kimi-for-coding' }), {
    code: 'POOL_EXHAUSTED',
    details: { provider: 'kimi', model: 'kimi-for-coding', pool: 'key', rotation: 'none', excluded: [{ accountId: h.ids[0], reason: 'COOLDOWN' }], earliestRecoveryMs: NOW + 60 * 60_000, cooling: [{ accountId: h.ids[0], reason: 'AUTH' }] },
  })
  assert.deepEqual([h.current(), h.switches(), h.switched], [h.ids[0], [], []])
  // 选中之后 key 才被删：取不到给 MISSING_CREDENTIAL，交回来也一样：冷却、照实失败，这一次不换（计划 4.6 原写「换下一把重发」，照主人 12-05 改）。
  const h2 = await autoPool(t, { keys: 2, current: 0, autoSwitch: true })
  const late = await h2.auto.acquire({ model: 'kimi-for-coding' })
  await h2.setKey(late.accountId, null)
  const missing = await h2.auto.resolveKey(late.accountId).then(() => null, (/** @type {any} */ error) => error)
  assert.equal(missing?.code, 'MISSING_CREDENTIAL')
  assert.deepEqual(await h2.auto.failBeforeOutput(late.bindingId, { code: missing.code, message: 'Kimi：取不到这把 key' }), { action: 'throw', code: 'MISSING_CREDENTIAL' })
  assert.deepEqual([h2.current(), h2.switches(), h2.reasons()], [h2.ids[0], [], [[h2.ids[0], 'MISSING_CREDENTIAL']]])
})

test('全局切号：出内容后额度用尽 → 照样换当前 key（绕开出错的、冷却中的、停用的），但不给重发用的 key', async (t) => {
  const h = await autoPool(t, { keys: 4, current: 0, autoSwitch: true, disabled: [3] })
  // 第二把在冷却（key 被拒过）：换的时候绕开它。
  h.selector.reportFailure({ provider: 'kimi', pool: 'key', accountId: h.ids[1], model: 'kimi-for-coding' }, { code: 'AUTH' })
  const binding = await h.auto.acquire({ model: 'kimi-for-coding' })
  await h.auto.commit(binding.bindingId)
  assert.equal(await h.auto.failAfterOutput(binding.bindingId, QUOTA), undefined)
  assert.equal(h.current(), h.ids[2])
  assert.deepEqual(h.switches(), [{ by: 'auto', provider: 'kimi', pool: 'key', from: h.ids[0], to: h.ids[2], reason: 'quota-exhausted' }])
  assert.deepEqual(h.reasons(), [[h.ids[1], 'AUTH'], [h.ids[0], 'QUOTA_EXCEEDED']])
  assert.deepEqual(h.switched, ['kimi'])
})

test('全局切号：没有可换的 key → 不动，原来的失败照交', async (t) => {
  const one = await autoPool(t, { keys: 1, current: 0, autoSwitch: true })
  const binding = await one.auto.acquire({ model: 'kimi-for-coding' })
  assert.deepEqual(await one.auto.failBeforeOutput(binding.bindingId, QUOTA), { action: 'throw', code: 'QUOTA_EXCEEDED', earliestRecoveryMs: NOW + 30 * 60_000 })
  assert.deepEqual([one.current(), one.switches()], [one.ids[0], []])
  // 出内容后：另外几把都不能用（停用的、冷却中的）。
  const h = await autoPool(t, { keys: 3, current: 0, autoSwitch: true, disabled: [1] })
  h.selector.reportFailure({ provider: 'kimi', pool: 'key', accountId: h.ids[2], model: 'kimi-for-coding' }, { code: 'ACCOUNT_QUOTA', retryAfterMs: 60_000 })
  const after = await h.auto.acquire({ model: 'kimi-for-coding' })
  await h.auto.commit(after.bindingId)
  await h.auto.failAfterOutput(after.bindingId, QUOTA)
  assert.deepEqual([h.current(), h.switches(), h.switched], [h.ids[0], [], []])
})

test('全局切号：写盘失败不拦这一次请求（内存里已经换了），并报出来', async (t) => {
  const h = await autoPool(t, { keys: 2, current: 0, autoSwitch: true }, { failWrites: true })
  const binding = await h.auto.acquire({ model: 'kimi-for-coding' })
  assert.equal((await h.auto.failBeforeOutput(binding.bindingId, QUOTA)).action, 'switch')
  assert.equal(h.current(), h.ids[1])
  assert.equal(h.writeErrors.length, 1)
  assert.deepEqual(h.switched, ['kimi'])
})
