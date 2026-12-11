// @ts-check
// 桥的号池：真的（host/runtime-pool.js 的 SlotRuntimePool 外面包 host/runtime-switch.js 的 RuntimeAutoSwitch；真的选号引擎，账号登记与读数在内存里，
// 假的凭据服务）跑 B1 的契约，再加方案 3.4 表每一行（开关开、关各一遍）、3.5 的事件转换、G3、G6、G7 与全局切号的几条。
// 不起进程、不连网、不写盘；令牌、引用名都是编的。这个文件不起整个服务（见 tsconfig.json 开头的说明）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { run } from './contracts/runtime-pool.contract.js'
import { SlotRuntimePool, claudeEventWindows } from '../host/runtime-pool.js'
import { RuntimeAutoSwitch } from '../host/runtime-switch.js'
import { NO_CURRENT_ACCOUNT, createSelector, currentOfPool, pickAccounts, windowKey } from '../core/selection.js'
import { accountIdFor } from '../core/ids.js'
import { isExhaustedEvidence, normalizeWindow } from '../core/inventory.js'
import { ageOf } from '../core/freshness.js'
import { pinAccount } from '../store/state.js'

/** @import { AccountsFile, AccountRecord } from '../store/state.js' */
/** @import { RuntimeFailure, CurrentChange } from '../types/runtime-pool.js' */
/** @import { RateLimitReport } from '../host/runtime-pool.js' */

const NOW = Date.UTC(2026, 11, 7, 12)
const MINUTE = 60_000
const SONNET = 'claude-sonnet-4-6'
const OPUS = 'claude-opus-4-6'
const FABLE = 'claude-fable-5'
const MODELS = [SONNET, OPUS, FABLE]
const DEFAULT_DIR = '/nonexistent/claude-default-dir'
/** @param {number} index */
const tokenOf = (index) => 'sk-ant-oat01-FAKE-runtime-pool-' + index + '-0000000000'
/** @param {number} index */
const refOf = (index) => 'FAKE_CLAUDE_TOKEN_REF_' + index
/** epoch 秒（事件里的 resetsAt）。 @param {number} ms */
const seconds = (ms) => Math.floor(ms / 1000)

/**
 * 内存里的账号登记：同 store/json-store 的 update，fn 在最新值上同步算，返回同一个引用就是没变。
 * @param {AccountsFile} initial
 */
function memoryStore(initial) {
  let value = initial
  return {
    get: () => value,
    /** @param {(file: AccountsFile) => AccountsFile} fn */
    update: async (fn) => { value = fn(value); return value },
  }
}

/**
 * 搭一个真的号池。setup 同契约；token 账号的槽是自己的目录，登录账号第 0 个用缺省槽、其余用自己的目录。
 * 读数照服务层的样子拼候选（candidatesFor：normalizeWindow、isExhaustedEvidence），limits 照 derivedLimits（分模型的窗口按族名对到模型 id）；
 * rateLimit 照 B3 要做的：token 账号带了窗口就整份写进读数。
 * @param {import('./contracts/runtime-pool.contract.js').RuntimePoolSetup} setup
 */
function build(setup) {
  const ids = Array.from({ length: setup.accounts }, (_, index) => accountIdFor('claude', 'fake-identity-' + index))
  const isToken = (/** @type {number} */ index) => (setup.tokens ?? []).includes(index)
  /** @type {AccountRecord[]} */
  const records = ids.map((accountId, index) => ({
    provider: 'claude', accountId, identity: 'fake-identity-' + index, label: 'Claude ' + (index + 1),
    enabled: !(setup.disabled ?? []).includes(index), pinned: setup.current === index, multiplier: 1,
    source: isToken(index)
      ? { kind: 'runtime-slot', slot: '/nonexistent/claude-slots/fake-' + index, auth: 'token', tokenRef: refOf(index) }
      : { kind: 'runtime-slot', slot: index === 0 ? 'default' : '/nonexistent/claude-slots/fake-' + index, auth: 'oauth' },
    createdAt: index + 1,
  }))
  const store = memoryStore({ version: 1, accounts: records, removed: [] })
  /** @type {Record<string, string>} */
  const secrets = Object.fromEntries(ids.flatMap((_, index) => (isToken(index) ? [[refOf(index), tokenOf(index)]] : [])))
  /** @type {Map<string, { fetchedAt: number, windows: any[] }>} */
  const readings = new Map()
  /** @type {Array<[string, string]>} */
  const authLost = []
  /** @type {string[]} */
  const refreshed = []
  /** @type {Array<[string, RateLimitReport]>} */
  const reports = []
  /** @type {unknown[]} */
  const warnings = []
  const selector = createSelector({ now: () => NOW, autoSwitch: () => setup.autoSwitch })
  /** 插件的 allowlist（模型 → 放行的账号 id）：测试直接往里写。 @type {Record<string, string[]>} */
  const allowlist = {}
  const candidates = () => store.get().accounts.filter((account) => account.provider === 'claude').map((account) => {
    const stored = readings.get(account.accountId)
    const age = ageOf(stored?.fetchedAt, NOW)
    const windows = (stored?.windows ?? []).map(normalizeWindow).map((window) => ({
      kind: window.kind, scope: window.scope ?? null, usedPercent: window.usedPercent,
      resetsAtMs: window.resetsAt === null ? null : Date.parse(window.resetsAt), exhausted: isExhaustedEvidence(window, age, NOW),
    }))
    return { accountId: account.accountId, enabled: account.enabled, pinned: account.pinned, multiplier: account.multiplier, pool: null, blocked: null, windows }
  })
  const limits = () => {
    /** @type {Record<string, { models: string[] }>} */
    const found = {}
    for (const { windows } of readings.values()) {
      for (const window of windows.map(normalizeWindow)) {
        if (typeof window.scope !== 'string' || window.scope === '') continue
        const scope = window.scope
        const models = MODELS.filter((model) => model.includes(scope))
        if (models.length > 0) found[windowKey({ kind: window.kind, scope })] = { models }
      }
    }
    return found
  }
  const inner = new SlotRuntimePool({
    provider: 'claude',
    selector,
    autoSwitch: () => setup.autoSwitch,
    accounts: () => store.get(),
    candidates,
    credentialService: () => ({ resolve: async (ref) => (secrets[ref] === undefined ? undefined : { value: secrets[ref] }) }),
    allowlist: () => allowlist,
    limits,
    isModelEnabled: () => true,
    env: { CLAUDE_CONFIG_DIR: DEFAULT_DIR },
    reportAuthLost: async (accountId, message) => { authLost.push([accountId, message]) },
    refreshQuota: async (accountId) => { refreshed.push(accountId) },
    rateLimit: async (accountId, report) => {
      reports.push([accountId, report])
      if (report.windows !== undefined) readings.set(accountId, { fetchedAt: NOW, windows: report.windows })
    },
    warn: (_message, error) => { warnings.push(error) },
  })
  /** @type {string[]} */
  const switched = []
  const pool = new RuntimeAutoSwitch({
    inner,
    provider: 'claude',
    enabled: () => setup.autoSwitch,
    accounts: store,
    candidates,
    cooldowns: () => selector.cooldowns(),
    allowlist: () => allowlist,
    limits,
    now: () => NOW,
    onSwitched: (provider) => { switched.push(provider) },
  })
  /** @type {CurrentChange[]} */
  const changes = []
  pool.onCurrentChanged((change) => { changes.push(change) })
  return {
    pool, inner, ids, store, selector, readings, allowlist, candidates, limits, authLost, refreshed, reports, warnings, switched, changes, secrets,
    tokens: ids.map((_, index) => (isToken(index) ? tokenOf(index) : null)),
    current: () => currentOfPool(store.get().accounts, 'claude', null)?.accountId ?? null,
    switches: () => (store.get().switches ?? []).map(({ at: _at, ...entry }) => entry),
    cooldowns: () => selector.cooldowns().map(({ accountId, model, scope, reason, untilMs }) => ({ accountId, model, scope, reason, untilMs })),
  }
}

run('SlotRuntimePool + RuntimeAutoSwitch', async (_t, setup) => {
  const h = build(setup)
  return {
    pool: h.pool, ids: h.ids, tokens: h.tokens, now: NOW,
    setToken: async (accountId, value) => {
      const ref = refOf(h.ids.indexOf(accountId))
      if (value === null) delete h.secrets[ref]
      else h.secrets[ref] = value
    },
  }
})

/** @param {string} code @param {'account' | 'model' | null} scope @param {number} [retryAfterMs] @returns {RuntimeFailure} */
const failure = (code, scope, retryAfterMs) => ({ code, message: '测试：' + code, scope, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) })
/** @param {Promise<unknown>} pending @returns {Promise<any>} */
const rejection = (pending) => pending.then(() => null, (/** @type {unknown} */ error) => error)
const SWITCHES = /** @type {const} */ ([true, false])
const onOff = (/** @type {boolean} */ on) => (on ? '开' : '关')

// ── 3.4 表：不是额度的那几行 ──────────────────────────────────────────────

/** 3.4 表里不记、不换的行（驱动交给号池的码）。本机进程到硬上限是带等待的 SERVER。 */
const NON_QUOTA_ROWS = [
  { row: '登录失效（authentication_failed 等）', code: 'ACCOUNT_SIGN_IN_REQUIRED' },
  { row: '登录失效（引擎认得的 AUTH 本名）', code: 'AUTH' },
  { row: '无额度头的 429', code: 'RATE_LIMIT', retryAfterMs: 20_000 },
  { row: '过载 529、5xx', code: 'SERVER' },
  { row: '断流、进程退出', code: 'TRANSPORT' },
  { row: '停滞', code: 'TIMEOUT' },
  { row: '空回答', code: 'EMPTY_RESPONSE' },
  { row: '半截流、非流式回退', code: 'STREAM_CLOSED' },
  { row: '拒答', code: 'CONTENT_REFUSED' },
  { row: '上下文超长', code: 'CONTEXT_WINDOW_EXCEEDED' },
  { row: '本机进程到硬上限', code: 'SERVER', retryAfterMs: 5_000 },
  { row: '组织策略（This service is disabled…）', code: 'UNKNOWN' },
  { row: '认不出的', code: 'UNKNOWN' },
]

for (const { row, code, retryAfterMs } of NON_QUOTA_ROWS) {
  test('3.4「' + row + '」（' + code + '）：出内容前后都照实失败；冷却表不变、不换号、不动当前号、不刷新读数，开关开、关各一遍（G3）', async () => {
    for (const on of SWITCHES) {
      const label = row + '，开关' + onOff(on)
      const h = build({ accounts: 3, current: 0, autoSwitch: on })
      const before = h.cooldowns()
      const binding = await h.pool.acquire({ model: SONNET })
      const outcome = await h.pool.failBeforeOutput(binding.bindingId, failure(code, null, retryAfterMs ?? 30 * MINUTE))
      assert.equal(outcome.action, 'throw', label)
      assert.equal(outcome.code, code, label + '：原码交给 DSH，不归一（ACCOUNT_SIGN_IN_REQUIRED 不变成 AUTH，STREAM_CLOSED 不变成 TRANSPORT）')
      assert.ok(!('earliestRecoveryMs' in outcome), label)
      await h.pool.release(binding.bindingId)
      const after = await h.pool.acquire({ model: SONNET })
      assert.equal(after.accountId, h.ids[0], label + '：下一次还落在当前号上')
      await h.pool.commit(after.bindingId)
      await h.pool.failAfterOutput(after.bindingId, failure(code, null, retryAfterMs ?? 30 * MINUTE))
      await h.pool.release(after.bindingId)
      assert.deepEqual(h.cooldowns(), before, label + '：冷却表不变')
      assert.deepEqual(h.cooldowns(), [], label)
      assert.equal(h.current(), h.ids[0], label)
      assert.deepEqual(h.switches(), [], label)
      assert.deepEqual(h.changes, [], label)
      assert.deepEqual(h.refreshed, [], label)
      assert.equal((await h.pool.acquire({ model: SONNET })).accountId, h.ids[0], label + '：出内容之后的也不冷却')
    }
  })
}

test('3.4「登录失效」：reportAuthLost 只标出来（面板红字），不冷却、不换号、不动当前号，开关开、关各一遍', async () => {
  for (const on of SWITCHES) {
    const h = build({ accounts: 2, current: 0, autoSwitch: on })
    const binding = await h.pool.acquire({ model: SONNET })
    assert.equal((await h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_SIGN_IN_REQUIRED', null))).action, 'throw')
    await h.pool.reportAuthLost(h.ids[0], '测试：登录失效')
    await h.pool.release(binding.bindingId)
    assert.deepEqual(h.authLost, [[h.ids[0], '测试：登录失效']])
    assert.deepEqual(h.cooldowns(), [])
    assert.equal(h.current(), h.ids[0])
    assert.equal((await h.pool.acquire({ model: SONNET })).accountId, h.ids[0], onOff(on))
  }
})

test('3.4「只有文字的 max_tokens」：不是失败，出了内容就结束；号池什么都不记，开关开、关各一遍', async () => {
  for (const on of SWITCHES) {
    const h = build({ accounts: 2, current: 0, autoSwitch: on })
    const binding = await h.pool.acquire({ model: SONNET })
    await h.pool.commit(binding.bindingId)
    await h.pool.release(binding.bindingId)
    await h.pool.release(binding.bindingId)
    assert.deepEqual(h.cooldowns(), [])
    assert.equal(h.selector.stats().bindings, 0)
    assert.equal((await h.pool.acquire({ model: SONNET })).accountId, h.ids[0], onOff(on))
  }
})

// ── 3.4 表：选号 ─────────────────────────────────────────────────────────

test('3.4「选号」：没有当前号 → POOL_EXHAUSTED（NO_CURRENT_ACCOUNT），开关开、关都不挑一个来用；有当前号就落在它上面', async () => {
  for (const on of SWITCHES) {
    const none = build({ accounts: 2, current: null, autoSwitch: on })
    const error = await rejection(none.pool.acquire({ model: SONNET }))
    assert.equal(error?.code, 'POOL_EXHAUSTED', onOff(on))
    assert.equal(error.details.reason, NO_CURRENT_ACCOUNT, onOff(on))
    assert.equal(error.details.rotation, 'none', onOff(on))
    assert.deepEqual(error.details.cooling, [])
    const pinned = build({ accounts: 2, current: 1, autoSwitch: on })
    assert.equal((await pinned.pool.acquire({ model: OPUS })).accountId, pinned.ids[1], onOff(on))
  }
})

test('3.4「选号」：新鲜读数显示当前号整号用尽：开着落到下一个号，关着 POOL_EXHAUSTED（只用当前号，G4）', async () => {
  for (const on of SWITCHES) {
    const h = build({ accounts: 3, current: 0, autoSwitch: on })
    h.readings.set(h.ids[0], { fetchedAt: NOW, windows: [{ kind: '5h', usedPercent: 100, resetsAt: new Date(NOW + 60 * MINUTE).toISOString(), status: null }] })
    if (on) {
      assert.equal((await h.pool.acquire({ model: SONNET })).accountId, h.ids[1])
      assert.equal(h.current(), h.ids[0], '选号不改当前号')
    } else {
      const error = await rejection(h.pool.acquire({ model: SONNET }))
      assert.equal(error?.code, 'POOL_EXHAUSTED')
      assert.equal(error.details.rotation, 'none')
      assert.deepEqual(error.details.excluded, [{ accountId: h.ids[0], reason: 'QUOTA_EXHAUSTED:5h' }])
    }
  }
})

test('3.4「选号」：当前号因额度之外的原因在冷却（别处记的）时，开着也不落到别的号上', async () => {
  const h = build({ accounts: 2, current: 0, autoSwitch: true })
  h.selector.reportFailure({ provider: 'claude', accountId: h.ids[0], model: SONNET }, { code: 'AUTH' })
  const error = await rejection(h.pool.acquire({ model: SONNET }))
  assert.equal(error?.code, 'POOL_EXHAUSTED')
  assert.equal(error.details.rotation, 'none')
  assert.deepEqual(error.details.cooling, [{ accountId: h.ids[0], reason: 'AUTH' }])
})

test('3.4「选号」（B2 的读法）：allowlist 不放行当前号跑这个模型时，开着也不落到别的号上（只因额度换号），别的模型照常', async () => {
  const h = build({ accounts: 3, current: 0, autoSwitch: true })
  h.allowlist[SONNET] = [h.ids[1], h.ids[2]]
  const error = await rejection(h.pool.acquire({ model: SONNET }))
  assert.ok(error !== null, '不该选出号来')
  assert.equal(error.code, 'MODEL_NO_ALLOWED_ACCOUNT')
  assert.equal(error.details.rotation, 'none')
  assert.deepEqual(error.details.excluded, [{ accountId: h.ids[0], reason: 'MODEL_ALLOWLIST' }])
  assert.equal(h.current(), h.ids[0], '当前号不动')
  assert.deepEqual(h.switched, [])
  assert.equal((await h.pool.acquire({ model: OPUS })).accountId, h.ids[0], '别的模型照常落在当前号上')
})

// ── 3.4 表：额度那几行 ───────────────────────────────────────────────────

test('3.4「首块前整号额度用尽」开着：这一次换下一个号，当前号改过去（一条 by auto、quota-exhausted），当场刷新失败那个号的读数；冷却只记这个模型（引擎对 claude 记分模型的）', async () => {
  const h = build({ accounts: 3, current: 0, autoSwitch: true })
  const binding = await h.pool.acquire({ model: SONNET })
  const outcome = await h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 'account', 30 * MINUTE))
  assert.deepEqual(outcome, { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: h.ids[1] })
  await h.pool.release(binding.bindingId)
  assert.equal(h.current(), h.ids[1])
  assert.deepEqual(h.switches(), [{ by: 'auto', provider: 'claude', pool: null, from: h.ids[0], to: h.ids[1], reason: 'quota-exhausted' }])
  assert.deepEqual(h.changes, [{ provider: 'claude', from: h.ids[0], to: h.ids[1], by: 'auto' }])
  assert.deepEqual(h.switched, ['claude'])
  assert.deepEqual(h.cooldowns(), [{ accountId: h.ids[0], model: SONNET, scope: 'member', reason: 'QUOTA_EXCEEDED', untilMs: NOW + 30 * MINUTE }])
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(h.refreshed, [h.ids[0]])
  assert.equal((await h.pool.acquire({ model: OPUS })).accountId, h.ids[1])
})

test('3.4「首块前整号额度用尽」关着：不换、不改当前号，照实失败带回恢复时刻；之后 POOL_EXHAUSTED，details.cooling 带号与原因', async () => {
  const h = build({ accounts: 3, current: 0, autoSwitch: false })
  const binding = await h.pool.acquire({ model: SONNET })
  const outcome = await h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 'account', 30 * MINUTE))
  assert.deepEqual(outcome, { action: 'throw', code: 'QUOTA_EXCEEDED', earliestRecoveryMs: NOW + 30 * MINUTE })
  await h.pool.release(binding.bindingId)
  assert.equal(h.current(), h.ids[0])
  assert.deepEqual(h.switches(), [])
  assert.deepEqual(h.changes, [])
  const error = await rejection(h.pool.acquire({ model: SONNET }))
  assert.equal(error?.code, 'POOL_EXHAUSTED')
  assert.deepEqual(error.details.cooling, [{ accountId: h.ids[0], reason: 'QUOTA_EXCEEDED' }])
  assert.equal(error.details.earliestRecoveryMs, NOW + 30 * MINUTE)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(h.refreshed, [h.ids[0]], '关着也当场刷新读数')
})

test('3.4「首块前分模型额度用尽」（seven_day_opus 一类）：只冷却这个模型、当前号不动、不刷新；开着这一次与之后这个模型落到下一个号，关着照实失败', async () => {
  for (const on of SWITCHES) {
    const h = build({ accounts: 2, current: 0, autoSwitch: on })
    const binding = await h.pool.acquire({ model: OPUS })
    const outcome = await h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 'model', 2 * 60 * MINUTE))
    assert.deepEqual(outcome, on ? { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: h.ids[1] } : { action: 'throw', code: 'QUOTA_EXCEEDED', earliestRecoveryMs: NOW + 2 * 60 * MINUTE }, onOff(on))
    await h.pool.release(binding.bindingId)
    assert.deepEqual(h.cooldowns(), [{ accountId: h.ids[0], model: OPUS, scope: 'member', reason: 'QUOTA_EXCEEDED', untilMs: NOW + 2 * 60 * MINUTE }])
    assert.equal(h.current(), h.ids[0])
    assert.deepEqual(h.switches(), [])
    assert.deepEqual(h.changes, [])
    assert.equal((await h.pool.acquire({ model: SONNET })).accountId, h.ids[0], '别的模型照用当前号')
    if (on) assert.equal((await h.pool.acquire({ model: OPUS })).accountId, h.ids[1])
    else assert.equal((await rejection(h.pool.acquire({ model: OPUS })))?.code, 'POOL_EXHAUSTED')
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(h.refreshed, [])
  }
})

test('G7：没有 rateLimitType 的额度失败（scope null）与 billing_error（scope model，不带等待）只冷却这次请求的模型、5 分钟，当前号不动，开关开、关各一遍', async () => {
  for (const on of SWITCHES) {
    for (const f of [failure('ACCOUNT_QUOTA', null), failure('QUOTA_EXCEEDED', 'model')]) {
      const label = onOff(on) + ' scope ' + String(f.scope)
      const h = build({ accounts: 2, current: 0, autoSwitch: on })
      const binding = await h.pool.acquire({ model: SONNET })
      const outcome = await h.pool.failBeforeOutput(binding.bindingId, f)
      assert.equal(outcome.action, on ? 'switch' : 'throw', label)
      await h.pool.release(binding.bindingId)
      assert.deepEqual(h.cooldowns(), [{ accountId: h.ids[0], model: SONNET, scope: 'member', reason: 'QUOTA_EXCEEDED', untilMs: NOW + 5 * MINUTE }], label)
      assert.equal(h.current(), h.ids[0], label)
      assert.deepEqual(h.changes, [], label)
      assert.equal((await h.pool.acquire({ model: OPUS })).accountId, h.ids[0], label)
    }
  }
})

test('3.4「出块后额度用尽」：记冷却，从不换号重发；开着且整号用尽时改当前号（一条切号记录），分模型的不改；关着都不改', async () => {
  for (const on of SWITCHES) {
    for (const scope of /** @type {const} */ (['account', 'model'])) {
      const label = onOff(on) + ' ' + scope
      const h = build({ accounts: 2, current: 0, autoSwitch: on })
      const binding = await h.pool.acquire({ model: SONNET })
      await h.pool.commit(binding.bindingId)
      await assert.rejects(h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', scope)), /不允许换号/, label)
      assert.equal(await h.pool.failAfterOutput(binding.bindingId, failure('ACCOUNT_QUOTA', scope, 30 * MINUTE)), undefined, label)
      await h.pool.release(binding.bindingId)
      assert.deepEqual(h.cooldowns(), [{ accountId: h.ids[0], model: SONNET, scope: 'member', reason: 'QUOTA_EXCEEDED', untilMs: NOW + 30 * MINUTE }], label)
      const moved = on && scope === 'account'
      assert.equal(h.current(), moved ? h.ids[1] : h.ids[0], label)
      assert.deepEqual(h.switches().length, moved ? 1 : 0, label)
      assert.deepEqual(h.changes, moved ? [{ provider: 'claude', from: h.ids[0], to: h.ids[1], by: 'auto' }] : [], label)
    }
  }
})

test('全局切号：十个绑定同时撞上整号用尽，各自换到下一个号，当前号只改一次、只记一条切号记录、只回调一次', async () => {
  const h = build({ accounts: 3, current: 0, autoSwitch: true })
  const bindings = await Promise.all(Array.from({ length: 10 }, () => h.pool.acquire({ model: SONNET })))
  assert.ok(bindings.every((binding) => binding.accountId === h.ids[0]))
  const outcomes = await Promise.all(bindings.map((binding) => h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 'account', 30 * MINUTE))))
  assert.ok(outcomes.every((outcome) => outcome.action === 'switch' && outcome.accountId === h.ids[1]), JSON.stringify(outcomes))
  assert.equal(h.current(), h.ids[1])
  assert.equal(h.switches().length, 1)
  assert.deepEqual(h.changes, [{ provider: 'claude', from: h.ids[0], to: h.ids[1], by: 'auto' }])
  assert.deepEqual(h.switched, ['claude'])
})

test('全局切号「跟上」：当前号已经被人换走了，撞上整号用尽的绑定换到新的当前号上（不是快照里的下一个），当前号不再改', async () => {
  const h = build({ accounts: 3, current: 0, autoSwitch: true })
  const binding = await h.pool.acquire({ model: SONNET })
  await h.store.update((file) => pinAccount(file, { provider: 'claude', accountId: h.ids[2] }, { by: 'panel', at: NOW }))
  h.pool.accountsChanged()
  const outcome = await h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 'account', 30 * MINUTE))
  assert.deepEqual(outcome, { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: h.ids[2] })
  assert.equal(h.current(), h.ids[2])
  assert.deepEqual(h.switches().map((entry) => entry.by), ['panel'])
  assert.deepEqual(h.changes, [{ provider: 'claude', from: h.ids[0], to: h.ids[2], by: 'panel' }])
})

test('全局切号「跟上」看的是查完 token 账号有没有令牌之后的当前号：查的这一会儿人把当前号换走了，照样跟上新的当前号', async () => {
  const h = build({ accounts: 3, current: 0, autoSwitch: true, tokens: [1] })
  const binding = await h.pool.acquire({ model: SONNET })
  // 不等：号池先去凭据服务查快照里的 token 账号（第 2 个），这一拍里人把当前号设成了第 3 个。
  const pending = h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 'account', 30 * MINUTE))
  await h.store.update((file) => pinAccount(file, { provider: 'claude', accountId: h.ids[2] }, { by: 'panel', at: NOW }))
  h.pool.accountsChanged()
  assert.deepEqual(await pending, { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: h.ids[2] })
  assert.equal(h.current(), h.ids[2])
  assert.deepEqual(h.switches().map((entry) => entry.by), ['panel'])
})

test('全局切号先比较再写：出错的那个号已经不是当前号（人刚设了别的、而那个号对这个模型在冷却），这一次换到别的号，当前号不动', async () => {
  const h = build({ accounts: 3, current: 0, autoSwitch: true })
  const binding = await h.pool.acquire({ model: SONNET })
  const other = await h.pool.acquire({ model: SONNET })
  await h.store.update((file) => pinAccount(file, { provider: 'claude', accountId: h.ids[2] }, { by: 'panel', at: NOW }))
  h.pool.accountsChanged()
  h.selector.reportFailure({ provider: 'claude', accountId: h.ids[2], model: SONNET }, { code: 'QUOTA_EXCEEDED', retryAfterMs: 10 * MINUTE })
  const outcome = await h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 'account', 30 * MINUTE))
  assert.deepEqual(outcome, { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: h.ids[1] })
  assert.equal(h.current(), h.ids[2])
  assert.deepEqual(h.switches().map((entry) => entry.by), ['panel'])
  await h.pool.commit(other.bindingId)
  await h.pool.failAfterOutput(other.bindingId, failure('ACCOUNT_QUOTA', 'account', 30 * MINUTE))
  assert.equal(h.current(), h.ids[2], '出内容之后的也一样')
  assert.deepEqual(h.changes, [{ provider: 'claude', from: h.ids[0], to: h.ids[2], by: 'panel' }])
})

test('全局切号：没有下一个号时照实失败、带回最早的恢复时刻，当前号不动', async () => {
  const h = build({ accounts: 2, current: 0, autoSwitch: true, disabled: [1] })
  const binding = await h.pool.acquire({ model: SONNET })
  assert.deepEqual(await h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 'account', 30 * MINUTE)), { action: 'throw', code: 'QUOTA_EXCEEDED', earliestRecoveryMs: NOW + 30 * MINUTE })
  assert.equal(h.current(), h.ids[0])
  assert.deepEqual(h.changes, [])
})

// ── 当前号变了怎样告诉桥 ─────────────────────────────────────────────────

test('onCurrentChanged：accountsChanged 时当前号变了才回调；by 取之后新写的那条切号记录，取消置顶（没有记录）是 to null、by null', async () => {
  const h = build({ accounts: 2, current: 0, autoSwitch: false })
  h.pool.accountsChanged()
  assert.deepEqual(h.changes, [], '没变不回调')
  await h.store.update((file) => pinAccount(file, { provider: 'claude', accountId: h.ids[1] }, { by: 'leader', at: NOW }))
  h.pool.accountsChanged()
  h.pool.accountsChanged()
  await h.store.update((file) => ({ ...file, accounts: file.accounts.map((account) => ({ ...account, pinned: false })) }))
  h.pool.accountsChanged()
  assert.deepEqual(h.changes, [
    { provider: 'claude', from: h.ids[0], to: h.ids[1], by: 'leader' },
    { provider: 'claude', from: h.ids[1], to: null, by: null },
  ])
  // 旧的那条 leader 记录不再算：再置顶回同一个号而不写记录，by 是 null。
  await h.store.update((file) => pinAccount(file, { provider: 'claude', accountId: h.ids[1] }))
  h.pool.accountsChanged()
  assert.deepEqual(h.changes.at(-1), { provider: 'claude', from: null, to: h.ids[1], by: null })
})

// ── launch、resolveToken ─────────────────────────────────────────────────

test('launch：缺省槽给显式的目录（CLAUDE_CONFIG_DIR 的解析），自己的槽给它的目录；token 账号是 token；不回引用名也不回令牌（G37）', async () => {
  const h = build({ accounts: 3, tokens: [2], current: 0, autoSwitch: false })
  assert.deepEqual(await h.pool.launch(h.ids[0]), { configDir: DEFAULT_DIR, auth: 'login' })
  assert.deepEqual(await h.pool.launch(h.ids[1]), { configDir: '/nonexistent/claude-slots/fake-1', auth: 'login' })
  const token = await h.pool.launch(h.ids[2])
  assert.deepEqual(token, { configDir: '/nonexistent/claude-slots/fake-2', auth: 'token' })
  assert.ok(!JSON.stringify([token, await h.pool.accounts()]).includes(refOf(2)))
  assert.equal((await rejection(h.pool.launch('not-an-account')))?.code, 'UNKNOWN_ACCOUNT')
})

test('resolveToken：错误里没有引用名与值——没有值、登录账号、凭据服务抛了（原话里带着引用名与值）、凭据服务不在', async () => {
  const h = build({ accounts: 3, tokens: [1, 2], current: 0, autoSwitch: false })
  assert.equal(await h.pool.resolveToken(h.ids[1]), tokenOf(1))
  delete h.secrets[refOf(1)]
  /** @type {any[]} */
  const errors = [await rejection(h.pool.resolveToken(h.ids[1])), await rejection(h.pool.resolveToken(h.ids[0]))]
  assert.deepEqual(errors.map((error) => error?.code), ['MISSING_CREDENTIAL', 'MISSING_CREDENTIAL'])
  const leaky = new SlotRuntimePool({
    provider: 'claude', selector: h.selector, autoSwitch: () => false, accounts: () => h.store.get(), candidates: h.candidates,
    credentialService: () => ({ resolve: async (ref) => { throw new Error('读 ' + ref + ' 失败：' + tokenOf(2)) } }),
    allowlist: () => ({}), limits: () => ({}), isModelEnabled: () => true, env: {}, reportAuthLost: async () => {},
  })
  const absent = new SlotRuntimePool({
    provider: 'claude', selector: h.selector, autoSwitch: () => false, accounts: () => h.store.get(), candidates: h.candidates,
    credentialService: () => undefined, allowlist: () => ({}), limits: () => ({}), isModelEnabled: () => true, env: {}, reportAuthLost: async () => {},
  })
  errors.push(await rejection(leaky.resolveToken(h.ids[2])), await rejection(absent.resolveToken(h.ids[2])))
  assert.deepEqual(errors.slice(2).map((error) => error?.code), ['CREDENTIALS_UNAVAILABLE', 'CREDENTIALS_UNAVAILABLE'])
  for (const error of errors) {
    const text = JSON.stringify({ message: error.message, details: error.details ?? null, stack: String(error.stack) })
    for (const secret of [refOf(1), refOf(2), tokenOf(1), tokenOf(2)]) assert.ok(!text.includes(secret), text)
  }
})

// ── 3.5 额度事件、G6 ─────────────────────────────────────────────────────

test('3.5 事件转换：epoch 秒 → ISO，five_hour → 5h，seven_day → weekly，分模型的带 scope，seven_day_overage_included → fable，overage 不进，认不出的进 unknown', () => {
  const reset = seconds(NOW + 60 * MINUTE)
  const iso = new Date(reset * 1000).toISOString()
  const unified = {
    five_hour: { utilization: 1, resetsAt: reset, status: 'rejected' },
    seven_day: { utilization: 0.5, resetsAt: reset, status: 'allowed' },
    seven_day_opus: { utilization: 0.25, resetsAt: reset, status: 'allowed' },
    seven_day_sonnet: { utilization: 0.1, resetsAt: reset, status: 'allowed' },
    seven_day_overage_included: { utilization: 0.2, resetsAt: reset, status: 'allowed' },
    overage: { utilization: 0, resetsAt: reset, status: 'allowed' },
    something_new: { utilization: 0.3, status: 'allowed' },
  }
  assert.deepEqual(claudeEventWindows({ status: 'rejected', unifiedWindows: unified }), [
    { kind: '5h', usedPercent: 100, resetsAt: iso, status: 'rejected' },
    { kind: 'weekly', usedPercent: 50, resetsAt: iso, status: 'allowed' },
    { kind: 'weekly', scope: 'opus', usedPercent: 25, resetsAt: iso, status: 'allowed' },
    { kind: 'weekly', scope: 'sonnet', usedPercent: 10, resetsAt: iso, status: 'allowed' },
    { kind: 'weekly', scope: 'fable', usedPercent: 20, resetsAt: iso, status: 'allowed' },
    { kind: 'unknown', scope: 'something_new', usedPercent: 30, resetsAt: null, status: 'allowed' },
  ])
  for (const garbage of [null, 'garbage', 42, { status: 'rejected' }, { rateLimitType: 7 }]) assert.deepEqual(claudeEventWindows(garbage), [])
})

/** 一条只描述一个窗口的事件（没有 unifiedWindows）。 @param {string} rateLimitType @param {string} [status] */
const event = (rateLimitType, status = 'rejected') => ({ status, rateLimitType, utilization: 1, resetsAt: seconds(NOW + 60 * MINUTE), isUsingOverage: false })

test('3.5：token 账号写入 rejected 的 five_hour 事件后，pickAccounts 对所有模型排除这个号；开着时请求落到下一个号', async () => {
  const h = build({ accounts: 2, tokens: [0], current: 0, autoSwitch: true })
  await h.pool.reportRateLimit(h.ids[0], event('five_hour'))
  assert.equal(h.reports.length, 1)
  assert.equal(h.reports[0][1].auth, 'token')
  assert.equal(h.reports[0][1].rejected, true)
  for (const model of MODELS) {
    const { excluded } = pickAccounts({ candidates: h.candidates(), model, limits: h.limits() })
    assert.deepEqual(excluded, [{ accountId: h.ids[0], reason: 'QUOTA_EXHAUSTED:5h' }], model)
    assert.equal((await h.pool.acquire({ model })).accountId, h.ids[1], model)
  }
  assert.deepEqual(h.cooldowns(), [], '事件不是失败，不记冷却')
  assert.equal(h.current(), h.ids[0], '也不改当前号')
})

test('3.5：seven_day_opus 只排除 opus，seven_day_overage_included 只排除 fable', async () => {
  for (const [type, family] of /** @type {const} */ ([['seven_day_opus', OPUS], ['seven_day_overage_included', FABLE]])) {
    const h = build({ accounts: 2, tokens: [0], current: 0, autoSwitch: true })
    await h.pool.reportRateLimit(h.ids[0], event(type))
    for (const model of MODELS) {
      const excluded = pickAccounts({ candidates: h.candidates(), model, limits: h.limits() }).excluded.map((entry) => entry.accountId)
      assert.deepEqual(excluded, model === family ? [h.ids[0]] : [], type + ' / ' + model)
    }
  }
})

test('3.5：登录账号的事件只当信号（不带窗口，服务层去抖后刷新）；token 账号没有能用的窗口时也不带（不把读数换成空的）', async () => {
  const h = build({ accounts: 2, tokens: [1], current: 0, autoSwitch: false })
  await h.pool.reportRateLimit(h.ids[0], event('five_hour'))
  await h.pool.reportRateLimit(h.ids[1], { status: 'rejected', isUsingOverage: true })
  await h.pool.reportRateLimit(h.ids[1], { status: 'allowed', rateLimitType: 'overage', utilization: 0.1 })
  // 在用超额时带上用尽的那个套餐窗口的重置时刻（epoch 秒 → ISO），过了它「在用超额」就不再算数。
  await h.pool.reportRateLimit(h.ids[0], { status: 'rejected', isUsingOverage: true, resetsAt: 1796548024 })
  await h.pool.reportRateLimit('not-an-account', event('five_hour'))
  assert.deepEqual(h.reports, [
    [h.ids[0], { auth: 'login', rejected: true, usingOverage: false }],
    [h.ids[1], { auth: 'token', rejected: true, usingOverage: true, overageUntil: null }],
    [h.ids[1], { auth: 'token', rejected: false, usingOverage: null }],
    [h.ids[0], { auth: 'login', rejected: true, usingOverage: true, overageUntil: new Date(1796548024 * 1000).toISOString() }],
  ])
  assert.equal(h.readings.size, 0)
})

test('3.5：在用超额时 overageUntil 取 unifiedWindows 里所有 rejected 窗口最晚的重置时刻（事件只代表其中一个窗口），没有 rejected 的窗口时才用事件的 resetsAt', async () => {
  const h = build({ accounts: 1, current: 0, autoSwitch: false })
  const fiveHour = seconds(NOW + 60 * MINUTE)
  const weekly = seconds(NOW + 3 * 24 * 60 * MINUTE)
  // 5 小时与一周都用尽，事件代表的是 five_hour：在用超额要到一周那个窗口重置才结束。
  await h.pool.reportRateLimit(h.ids[0], {
    status: 'rejected', rateLimitType: 'five_hour', resetsAt: fiveHour, isUsingOverage: true,
    unifiedWindows: {
      five_hour: { utilization: 1, resetsAt: fiveHour, status: 'rejected' },
      seven_day: { utilization: 1, resetsAt: weekly, status: 'rejected' },
      overage: { utilization: 0.1, resetsAt: weekly + 99999, status: 'allowed' },
    },
  })
  // 只有 five_hour 用尽：一周那个窗口没用尽，不拿它的时刻。
  await h.pool.reportRateLimit(h.ids[0], {
    status: 'rejected', rateLimitType: 'five_hour', resetsAt: fiveHour, isUsingOverage: true,
    unifiedWindows: { five_hour: { utilization: 1, resetsAt: fiveHour, status: 'rejected' }, seven_day: { utilization: 0.5, resetsAt: weekly, status: 'allowed' } },
  })
  assert.deepEqual(h.reports.map(([, report]) => report.overageUntil), [new Date(weekly * 1000).toISOString(), new Date(fiveHour * 1000).toISOString()])
})

test('G6：单独一条 rejected 事件不当失败：不冷却、不换号、不动当前号，开关开、关各一遍；服务层出错也不抛', async () => {
  for (const on of SWITCHES) {
    const h = build({ accounts: 2, current: 0, autoSwitch: on })
    const binding = await h.pool.acquire({ model: SONNET })
    await h.pool.reportRateLimit(h.ids[0], event('five_hour'))
    await h.pool.reportRateLimit(h.ids[0], { status: 'rejected' })
    await h.pool.commit(binding.bindingId)
    await h.pool.release(binding.bindingId)
    assert.deepEqual(h.cooldowns(), [], onOff(on))
    assert.equal(h.current(), h.ids[0], onOff(on))
    assert.deepEqual(h.changes, [], onOff(on))
    assert.equal((await h.pool.acquire({ model: SONNET })).accountId, h.ids[0], onOff(on))
  }
  const h = build({ accounts: 1, current: 0, autoSwitch: true })
  const broken = new SlotRuntimePool({
    provider: 'claude', selector: h.selector, autoSwitch: () => true, accounts: () => h.store.get(), candidates: h.candidates,
    credentialService: () => undefined, allowlist: () => ({}), limits: () => ({}), isModelEnabled: () => true, env: {}, reportAuthLost: async () => {},
    rateLimit: async () => { throw new Error('写盘失败') }, warn: () => {},
  })
  assert.equal(await broken.reportRateLimit(h.ids[0], event('five_hour')), undefined)
})
