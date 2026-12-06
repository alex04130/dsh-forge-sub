// 账号池与「不自动换号」：一个池的请求落不到别的池；SIWC 池只用设为当前的那一个号，用尽、冷却、要重新登录都只是失败。
// 全是纯函数与内存里的选号引擎（时钟注入），外加临时目录里的旧状态文件（经官方 codex 登录的 ChatGPT 旧账号退役那一步、
// 经官方 Kimi Code CLI 登录的 Kimi 账号拿掉那一步）。不发任何网络请求。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, lstat, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { POOLS, canonicalProviderId, poolIdsOf, poolInfo, poolOf, poolOfRoute, poolRotation } from '../core/ids.js'
import {
  AUTH_COOLDOWN_MS, DEFAULT_QUOTA_COOLDOWN_MS, EXCLUSION, NO_CURRENT_ACCOUNT, ROTATION,
  accountsOfPool, createSelector, currentOfPool, routeAccounts,
} from '../core/selection.js'
import { MAX_SWITCHES, openState, pinAccount, pinOnFirstLogin, retireCodexHomeAccounts, retireKimiLoginAccounts, upsertDiscovered } from '../store/state.js'

const MIN = 60_000
const HOUR = 60 * MIN
const T0 = 1_000_000_000

/** 一条账号登记。pool 不写就是不属于任何池（没有池的供应商的账号）。 */
const rec = (provider, accountId, { pool, pinned = false, enabled = true, slot } = {}) => ({
  provider,
  accountId,
  identity: 'slot:' + (slot ?? accountId),
  label: accountId,
  enabled,
  pinned,
  multiplier: 1,
  source: {
    kind: 'runtime-slot',
    slot: slot ?? accountId,
    ...(pool === undefined ? {} : { tokenRef: 'FORGE_SUBSCRIPTION_' + provider.toUpperCase() + '_' + accountId.toUpperCase(), pool }),
  },
  createdAt: 0,
})

/** chatgpt 的典型登记：SIWC 两个（s1 是当前）、常规两个（c1 置顶）。chatgpt 的账号都在某个池里。 */
const chatgptAccounts = () => [
  rec('chatgpt', 's1', { pool: 'siwc', pinned: true }),
  rec('chatgpt', 's2', { pool: 'siwc' }),
  rec('chatgpt', 'c1', { pool: 'codex', pinned: true }),
  rec('chatgpt', 'c2', { pool: 'codex' }),
]

/** 照服务层的做法把登记拼成候选：带上池；窗口与 blocked 按场景给。 */
const candidatesOf = (records, provider, { windows = {}, blocked = {} } = {}) => records
  .filter((record) => record.provider === provider)
  .map((record) => ({
    accountId: record.accountId,
    enabled: record.enabled,
    pinned: record.pinned,
    multiplier: record.multiplier,
    pool: poolOf(record),
    windows: windows[record.accountId] ?? [],
    ...(blocked[record.accountId] === undefined ? {} : { blocked: blocked[record.accountId] }),
  }))

/** 把列出的账号改一下（停用、取消置顶……）。 */
const edit = (records, changes) => records.map((record) => (changes[record.accountId] === undefined ? record : { ...record, ...changes[record.accountId] }))
const without = (records, ...ids) => records.filter((record) => !ids.includes(record.accountId))
const cooling = (accountId, reason, untilMs) => ({ provider: 'chatgpt', accountId, model: null, scope: 'account', reason, untilMs, failedBeforeOutput: true })

/** 跑一次 begin，把结果压成「选了谁」或「哪种失败」。 */
function attempt(selector, records, request, context = {}) {
  try {
    const binding = selector.begin({ provider: 'chatgpt', model: 'm', sessionId: 'sess', candidates: candidatesOf(records, 'chatgpt', context), allowlist: context.allowlist ?? null, ...request })
    return { accountId: binding.accountId, rotation: binding.rotation, pool: binding.pool, bindingId: binding.bindingId }
  } catch (/** @type {any} */ error) {
    return { code: error.code ?? error.name, reason: error.details?.reason, excluded: error.details?.excluded, earliestRecoveryMs: error.details?.earliestRecoveryMs, details: error.details }
  }
}

/** 只比较场景里写了的那几项。 */
function expectShape(actual, expected, name) {
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(actual[key], value, name + '：' + key)
}

// ── 场景表一：一次请求开始时选谁 ────────────────────────────────────────────

const SIWC = { pool: 'siwc' }
const CODEX = { pool: 'codex' }
const NO_POOL = {}

/**
 * 情形 → 选中谁 / 哪种失败。autoSwitch 一律开着（SIWC 池不看它）。
 * @type {Array<{ name: string, accounts: () => any[], request: object, context?: object, cooldowns?: any[], expect: object }>}
 */
const BEGIN_TABLE = [
  { name: 'SIWC：当前号健康', accounts: chatgptAccounts, request: SIWC, expect: { accountId: 's1', rotation: 'none', pool: 'siwc' } },
  { name: 'SIWC：两个号都没设为当前', accounts: () => edit(chatgptAccounts(), { s1: { pinned: false } }), request: SIWC, expect: { code: 'POOL_EXHAUSTED', reason: NO_CURRENT_ACCOUNT, excluded: [] } },
  { name: 'SIWC：池里只有一个号、没设为当前（不兜底）', accounts: () => without(chatgptAccounts(), 's1'), request: SIWC, expect: { code: 'POOL_EXHAUSTED', reason: NO_CURRENT_ACCOUNT } },
  { name: 'SIWC：当前号被停用（停用同时清掉置顶），池里还剩健康的 s2', accounts: () => edit(chatgptAccounts(), { s1: { enabled: false, pinned: false } }), request: SIWC, expect: { code: 'POOL_EXHAUSTED', reason: NO_CURRENT_ACCOUNT } },
  { name: 'SIWC：当前号置顶却是停用的（手改状态文件）', accounts: () => edit(chatgptAccounts(), { s1: { enabled: false } }), request: SIWC, expect: { code: 'POOL_EXHAUSTED', reason: NO_CURRENT_ACCOUNT } },
  { name: 'SIWC：当前号被移除，池里还剩 s2', accounts: () => without(chatgptAccounts(), 's1'), request: SIWC, expect: { code: 'POOL_EXHAUSTED', reason: NO_CURRENT_ACCOUNT } },
  { name: 'SIWC：池里两个都置顶（手改状态文件），不替人猜', accounts: () => edit(chatgptAccounts(), { s2: { pinned: true } }), request: SIWC, expect: { code: 'POOL_EXHAUSTED', reason: NO_CURRENT_ACCOUNT } },
  { name: 'SIWC：常规池的置顶不算 SIWC 的当前号', accounts: () => edit(chatgptAccounts(), { s1: { pinned: false } }), request: SIWC, expect: { code: 'POOL_EXHAUSTED', reason: NO_CURRENT_ACCOUNT } },
  {
    name: 'SIWC：当前号读数显示已用尽（新鲜证据），s2 健康',
    accounts: chatgptAccounts,
    request: SIWC,
    context: { windows: { s1: [{ kind: '5h', usedPercent: 100, exhausted: true }] } },
    expect: { code: 'POOL_EXHAUSTED', reason: undefined, excluded: [{ accountId: 's1', reason: 'QUOTA_EXHAUSTED:5h' }] },
  },
  {
    name: 'SIWC：当前号要重新登录，s2 健康',
    accounts: chatgptAccounts,
    request: SIWC,
    context: { blocked: { s1: EXCLUSION.needsLogin } },
    expect: { code: 'POOL_EXHAUSTED', excluded: [{ accountId: 's1', reason: 'NEEDS_LOGIN' }] },
  },
  {
    name: 'SIWC：当前号额度冷却中，s2 健康',
    accounts: chatgptAccounts,
    request: SIWC,
    cooldowns: [cooling('s1', 'QUOTA_EXCEEDED', T0 + 5 * MIN)],
    expect: { code: 'POOL_EXHAUSTED', excluded: [{ accountId: 's1', reason: 'COOLDOWN' }], earliestRecoveryMs: T0 + 5 * MIN },
  },
  {
    name: 'SIWC：当前号登录类冷却中，s2 健康',
    accounts: chatgptAccounts,
    request: SIWC,
    cooldowns: [cooling('s1', 'AUTH', T0 + HOUR)],
    expect: { code: 'POOL_EXHAUSTED', excluded: [{ accountId: 's1', reason: 'COOLDOWN' }], earliestRecoveryMs: T0 + HOUR },
  },
  {
    name: 'SIWC：当前号不在这个模型的 allowlist 里，s2 在',
    accounts: chatgptAccounts,
    request: SIWC,
    context: { allowlist: { m: ['s2'] } },
    expect: { code: 'MODEL_NO_ALLOWED_ACCOUNT', excluded: [{ accountId: 's1', reason: 'MODEL_ALLOWLIST' }] },
  },
  { name: 'SIWC：不显式写 rotation，也按池的声明不换号', accounts: chatgptAccounts, request: { pool: 'siwc' }, expect: { accountId: 's1', rotation: 'none' } },
  { name: 'SIWC：显式要 auto 是实现错误', accounts: chatgptAccounts, request: { pool: 'siwc', rotation: 'auto' }, expect: { code: 'TypeError' } },
  { name: 'rotation 写错是实现错误', accounts: chatgptAccounts, request: { pool: 'codex', rotation: 'sometimes' }, expect: { code: 'TypeError' } },
  { name: '常规：置顶号健康', accounts: chatgptAccounts, request: CODEX, expect: { accountId: 'c1', rotation: 'auto', pool: 'codex' } },
  { name: '常规：置顶号冷却中 → 池里下一个（照旧），不进 SIWC', accounts: chatgptAccounts, request: CODEX, cooldowns: [cooling('c1', 'QUOTA_EXCEEDED', T0 + 5 * MIN)], expect: { accountId: 'c2' } },
  {
    name: '常规：池里的号都在冷却 → POOL_EXHAUSTED，不落到健康的 SIWC 号',
    accounts: chatgptAccounts,
    request: CODEX,
    cooldowns: [cooling('c1', 'QUOTA_EXCEEDED', T0 + 5 * MIN), cooling('c2', 'RATE_LIMIT', T0 + 2 * MIN)],
    expect: { code: 'POOL_EXHAUSTED', excluded: [{ accountId: 'c1', reason: 'COOLDOWN' }, { accountId: 'c2', reason: 'COOLDOWN' }], earliestRecoveryMs: T0 + 2 * MIN },
  },
  {
    name: '常规：没有置顶 → 照读数选（剩得多的在前）',
    accounts: () => edit(chatgptAccounts(), { c1: { pinned: false } }),
    request: CODEX,
    context: { windows: { c1: [{ kind: '5h', usedPercent: 90 }], c2: [{ kind: '5h', usedPercent: 10 }] } },
    expect: { accountId: 'c2' },
  },
  { name: '常规：池里一个号都没有 → POOL_EXHAUSTED（不借 SIWC 的号）', accounts: () => without(chatgptAccounts(), 'c1', 'c2'), request: CODEX, expect: { code: 'POOL_EXHAUSTED', excluded: [] } },
  { name: '常规：也可以显式按 none 选（只用置顶的）', accounts: () => edit(chatgptAccounts(), { c1: { pinned: false } }), request: { pool: 'codex', rotation: 'none' }, expect: { code: 'POOL_EXHAUSTED', reason: NO_CURRENT_ACCOUNT } },
  { name: '不带池（对外的 acquire）：碰不到 SIWC 号，置顶的常规号优先', accounts: chatgptAccounts, request: NO_POOL, expect: { accountId: 'c1', rotation: 'auto', pool: null } },
  { name: '不带池：只有 SIWC 号 → POOL_EXHAUSTED', accounts: () => without(chatgptAccounts(), 'c1', 'c2'), request: NO_POOL, expect: { code: 'POOL_EXHAUSTED', excluded: [] } },
]

for (const row of BEGIN_TABLE) {
  test('选号场景：' + row.name, () => {
    const selector = createSelector({ now: () => T0, autoSwitch: () => true, cooldowns: row.cooldowns ?? [] })
    expectShape(attempt(selector, row.accounts(), row.request, row.context), row.expect, row.name)
  })
}

// ── 场景表二：请求里失败了之后 ────────────────────────────────────────────

/**
 * SIWC 当前号在出内容之前失败（autoSwitch 开着）→ 这次怎么处置、记不记冷却、下一次请求选谁、冷却到期之后选谁。
 * 无论哪种失败，这次都不换号；下一次请求也不会落到健康的 s2。
 */
const FAILURE_TABLE = [
  { code: 'ACCOUNT_QUOTA', cooldown: { reason: 'QUOTA_EXCEEDED', untilMs: T0 + DEFAULT_QUOTA_COOLDOWN_MS }, next: 'POOL_EXHAUSTED' },
  { code: 'ACCOUNT_QUOTA', retryAfterMs: 3 * 24 * HOUR, cooldown: { reason: 'QUOTA_EXCEEDED', untilMs: T0 + 3 * 24 * HOUR }, next: 'POOL_EXHAUSTED' },
  { code: 'AUTH', cooldown: { reason: 'AUTH', untilMs: T0 + AUTH_COOLDOWN_MS }, next: 'POOL_EXHAUSTED' },
  { code: 'INVALID_CREDENTIAL', cooldown: { reason: 'INVALID_CREDENTIAL', untilMs: T0 + AUTH_COOLDOWN_MS }, next: 'POOL_EXHAUSTED' },
  { code: 'MISSING_CREDENTIAL', cooldown: { reason: 'MISSING_CREDENTIAL', untilMs: T0 + AUTH_COOLDOWN_MS }, next: 'POOL_EXHAUSTED' },
  { code: 'RATE_LIMIT', retryAfterMs: 30_000, cooldown: null, next: 's1' },
  { code: 'SERVER', cooldown: null, next: 's1' },
  { code: 'TIMEOUT', cooldown: null, next: 's1' },
  { code: 'EMPTY_RESPONSE', cooldown: null, next: 's1' },
  { code: 'TRANSPORT', cooldown: null, next: 's1' },
  { code: 'CONTEXT_WINDOW_EXCEEDED', cooldown: null, next: 's1', notAccount: true },
]

for (const row of FAILURE_TABLE) {
  test('失败场景：SIWC 当前号出内容前 ' + row.code + (row.retryAfterMs === undefined ? '' : '（retry-after ' + row.retryAfterMs + ' 毫秒）'), () => {
    let now = T0
    const selector = createSelector({ now: () => now, autoSwitch: () => true })
    const records = chatgptAccounts()
    const first = attempt(selector, records, SIWC)
    assert.equal(first.accountId, 's1')
    const failure = { code: row.code, message: 'x', ...(row.retryAfterMs === undefined ? {} : { retryAfterMs: row.retryAfterMs }) }
    const decision = selector.onFailureBeforeOutput(first.bindingId, failure)
    assert.equal(decision.action, 'throw', '这次不换号')
    assert.equal(decision.accountId, undefined)
    if (row.notAccount) assert.equal(decision.suppressed, undefined, '与账号无关的失败照旧原样抛回')
    else assert.equal(decision.suppressed, true)
    if (row.cooldown === null) assert.equal(decision.cooldown, null)
    else expectShape(decision.cooldown, { accountId: 's1', scope: 'account', ...row.cooldown }, row.code)
    // 同一个请求里再失败一次（适配器对同一个号重试之后）：仍然不换号。
    assert.equal(selector.onFailureBeforeOutput(first.bindingId, failure).action, 'throw')
    selector.release(first.bindingId)
    // 下一次请求：冷却中就是 POOL_EXHAUSTED，否则还是 s1；绝不是 s2。
    const next = attempt(selector, records, SIWC)
    if (row.next === 'POOL_EXHAUSTED') {
      expectShape(next, { code: 'POOL_EXHAUSTED', excluded: [{ accountId: 's1', reason: 'COOLDOWN' }], earliestRecoveryMs: row.cooldown.untilMs }, row.code)
      // 冷却到期：回到 s1，不是 s2。
      now = row.cooldown.untilMs + 1
      expectShape(attempt(selector, records, SIWC), { accountId: 's1' }, row.code + ' 冷却到期')
    } else {
      expectShape(next, { accountId: 's1' }, row.code)
    }
    assert.equal(selector.cooldowns().filter((entry) => entry.accountId !== 's1').length, 0, '别的号没有冷却')
  })
}

test('失败场景：SIWC 已经出过内容之后失败 —— 只为额度与登录类记冷却，照旧不换号', () => {
  const selector = createSelector({ now: () => T0 })
  const records = chatgptAccounts()
  const server = attempt(selector, records, SIWC)
  selector.commit(server.bindingId)
  assert.deepEqual(selector.onFailureAfterOutput(server.bindingId, { code: 'SERVER' }), { action: 'throw', code: 'SERVER', cooldown: null })
  selector.release(server.bindingId)
  const quota = attempt(selector, records, SIWC)
  selector.commit(quota.bindingId)
  const after = selector.onFailureAfterOutput(quota.bindingId, { code: 'ACCOUNT_QUOTA' })
  assert.equal(after.cooldown.reason, 'QUOTA_EXCEEDED')
  assert.equal(after.cooldown.failedBeforeOutput, false)
  assert.throws(() => selector.onFailureBeforeOutput(quota.bindingId, { code: 'ACCOUNT_QUOTA' }), /不允许换号/)
  selector.release(quota.bindingId)
  expectShape(attempt(selector, records, SIWC), { code: 'POOL_EXHAUSTED', excluded: [{ accountId: 's1', reason: 'COOLDOWN' }] }, '下一次')
})

test('失败场景：常规池照旧跟着 autoSwitch —— 开着时额度用尽在池里换号（不进 SIWC），关着只记冷却原样抛回', () => {
  const records = edit(chatgptAccounts(), { c1: { pinned: false } })
  const on = createSelector({ now: () => T0, autoSwitch: () => true })
  const first = attempt(on, records, CODEX)
  assert.deepEqual(on.begin({ provider: 'chatgpt', model: 'm', candidates: candidatesOf(records, 'chatgpt'), pool: 'codex' }).candidates, ['c1', 'c2'])
  const switched = on.onFailureBeforeOutput(first.bindingId, { code: 'ACCOUNT_QUOTA' })
  assert.deepEqual([switched.action, switched.accountId], ['switch', 'c2'])
  // 主人 2026-12-05「换号一直都是明确额度错误」：c2 上的服务端错误不换号、不记冷却。
  assert.deepEqual(on.onFailureBeforeOutput(first.bindingId, { code: 'SERVER' }), { action: 'throw', code: 'SERVER', cooldown: null, suppressed: true })
  const exhausted = on.onFailureBeforeOutput(first.bindingId, { code: 'ACCOUNT_QUOTA' })
  assert.deepEqual([exhausted.action, 'accountId' in exhausted], ['throw', false], '池里换完了就抛，不换进 SIWC')
  assert.deepEqual(on.cooldowns().map((entry) => [entry.accountId, entry.reason]), [['c1', 'QUOTA_EXCEEDED'], ['c2', 'QUOTA_EXCEEDED']])

  const off = createSelector({ now: () => T0, autoSwitch: (provider) => provider !== 'chatgpt' })
  const binding = attempt(off, records, CODEX)
  const suppressed = off.onFailureBeforeOutput(binding.bindingId, { code: 'ACCOUNT_QUOTA' })
  assert.deepEqual([suppressed.action, suppressed.suppressed, suppressed.cooldown.reason], ['throw', true, 'QUOTA_EXCEEDED'])
})

test('失败场景：对外的 reportFailure 碰不到 SIWC 池的冷却；常规池与没有池的供应商照旧记', () => {
  const selector = createSelector({ now: () => T0 })
  assert.equal(selector.reportFailure({ provider: 'chatgpt', accountId: 's1', model: 'm', pool: 'siwc' }, { code: 'ACCOUNT_QUOTA' }), null)
  assert.equal(selector.reportFailure({ provider: 'chatgpt', accountId: 'c1', model: 'm', pool: 'codex' }, { code: 'ACCOUNT_QUOTA' }).reason, 'QUOTA_EXCEEDED')
  assert.equal(selector.reportFailure({ provider: 'grok', accountId: 'g1', model: 'm' }, { code: 'AUTH' }).reason, 'AUTH')
  assert.deepEqual(selector.cooldowns().map((entry) => entry.accountId), ['c1', 'g1'])
})

// ── 场景表三：当前号随时间变化 ────────────────────────────────────────────

test('当前号的一生：停用、冷却到期、移除都不会让别的号顶上；只有人设、或池里空着时的新登录才换当前号', () => {
  let now = T0
  const selector = createSelector({ now: () => now, autoSwitch: () => true })
  let file = { version: 1, accounts: chatgptAccounts(), removed: [] }
  const step = () => attempt(selector, file.accounts, SIWC)

  assert.equal(step().accountId, 's1')
  // s1 撞限：冷却期间 POOL_EXHAUSTED，到期回到 s1。
  const binding = step()
  selector.onFailureBeforeOutput(binding.bindingId, { code: 'ACCOUNT_QUOTA' })
  selector.release(binding.bindingId)
  assert.equal(step().code, 'POOL_EXHAUSTED')
  now += DEFAULT_QUOTA_COOLDOWN_MS + 1
  const back = step()
  assert.equal(back.accountId, 's1')
  selector.release(back.bindingId)
  // 停用 s1（服务层的停用同时清掉置顶）：没有当前号，s2 不会被顶上。
  file = { ...file, accounts: edit(file.accounts, { s1: { enabled: false, pinned: false } }) }
  assert.equal(step().reason, NO_CURRENT_ACCOUNT)
  // 再启用 s1：置顶已经清了，仍然没有当前号。
  file = { ...file, accounts: edit(file.accounts, { s1: { enabled: true } }) }
  assert.equal(step().reason, NO_CURRENT_ACCOUNT)
  // 有人把 s2 设为当前（面板或 leader）。
  file = pinAccount(file, { provider: 'chatgpt', accountId: 's2' }, { by: 'leader', at: now })
  assert.equal(step().accountId, 's2')
  assert.equal(file.accounts.find((account) => account.accountId === 'c1').pinned, true, '常规池的置顶不受影响')
  // 移除 s2：又没有当前号；s1 是启用的，也不会被顶上。
  file = { ...file, accounts: without(file.accounts, 's2') }
  assert.equal(step().reason, NO_CURRENT_ACCOUNT)
  // 新登录一个 s3：池里还有启用的 s1 → 不动置顶。
  file = { ...file, accounts: [...file.accounts, rec('chatgpt', 's3', { pool: 'siwc' })] }
  assert.equal(pinOnFirstLogin(file, { provider: 'chatgpt', accountId: 's3' }, now), file)
  assert.equal(step().reason, NO_CURRENT_ACCOUNT)
  // 停用 s1、移除 s3 之后再登录 s4：池里没有别的启用账号 → s4 成为当前号。
  file = { ...file, accounts: without(edit(file.accounts, { s1: { enabled: false } }), 's3') }
  file = { ...file, accounts: [...file.accounts, rec('chatgpt', 's4', { pool: 'siwc' })] }
  file = pinOnFirstLogin(file, { provider: 'chatgpt', accountId: 's4' }, now)
  assert.equal(step().accountId, 's4')
  assert.deepEqual(file.switches.map((entry) => [entry.by, entry.pool, entry.from, entry.to]), [['leader', 'siwc', null, 's2'], ['login', 'siwc', null, 's4']])
})

// ── 按 (provider, pool) 置顶 ─────────────────────────────────────────────

test('置顶按 (provider, pool)：一个池的「设为当前」不取消别的池的当前号；没有池的供应商照旧整家一个', () => {
  const file = {
    version: 1,
    removed: [],
    accounts: [
      ...chatgptAccounts(),
      rec('grok', 'g1', { pool: undefined, pinned: true }),
      rec('grok', 'g2'),
    ],
  }
  const pinned = (next) => next.accounts.filter((account) => account.pinned).map((account) => account.provider + '/' + account.accountId)
  assert.deepEqual(pinned(file), ['chatgpt/s1', 'chatgpt/c1', 'grok/g1'])
  assert.deepEqual(pinned(pinAccount(file, { provider: 'chatgpt', accountId: 's2' })), ['chatgpt/s2', 'chatgpt/c1', 'grok/g1'])
  assert.deepEqual(pinned(pinAccount(file, { provider: 'chatgpt', accountId: 'c2' })), ['chatgpt/s1', 'chatgpt/c2', 'grok/g1'])
  assert.deepEqual(pinned(pinAccount(file, { provider: 'grok', accountId: 'g2' })), ['chatgpt/s1', 'chatgpt/c1', 'grok/g2'])
  // 已经是这个池唯一的置顶、或账号不在：同一个引用，不写盘、不记录。
  assert.equal(pinAccount(file, { provider: 'chatgpt', accountId: 's1' }, { by: 'panel', at: 1 }), file)
  assert.equal(pinAccount(file, { provider: 'chatgpt', accountId: 'nobody' }, { by: 'panel', at: 1 }), file)
  // 没改动的账号保持同一个对象。
  const next = pinAccount(file, { provider: 'chatgpt', accountId: 's2' })
  assert.equal(next.accounts.find((account) => account.accountId === 'c1'), file.accounts.find((account) => account.accountId === 'c1'))
  assert.equal(next.switches, undefined, '不给 audit 就不记录')
  assert.throws(() => pinAccount(file, { provider: 'chatgpt', accountId: 's2' }, { by: 'robot', at: 1 }), TypeError)
})

test('切号记录：谁、何时、哪个池、从谁到谁；只留最近 MAX_SWITCHES 条', () => {
  let file = { version: 1, removed: [], accounts: chatgptAccounts() }
  file = pinAccount(file, { provider: 'chatgpt', accountId: 's2' }, { by: 'panel', at: 10 })
  file = pinAccount(file, { provider: 'chatgpt', accountId: 'c2' }, { by: 'leader', at: 20 })
  assert.deepEqual(file.switches, [
    { at: 10, by: 'panel', provider: 'chatgpt', pool: 'siwc', from: 's1', to: 's2' },
    { at: 20, by: 'leader', provider: 'chatgpt', pool: 'codex', from: 'c1', to: 'c2' },
  ])
  for (let i = 0; i < MAX_SWITCHES + 50; i++) file = pinAccount(file, { provider: 'chatgpt', accountId: i % 2 === 0 ? 's1' : 's2' }, { by: 'leader', at: 100 + i })
  assert.equal(file.switches.length, MAX_SWITCHES)
  assert.equal(file.switches.at(-1).at, 100 + MAX_SWITCHES + 49)
  assert.equal(file.switches[0].at, 100 + 50)
  // 旧文件里 switches 坏了（不是数组）：当作空表重新开始。
  const broken = pinAccount({ ...file, switches: 'oops' }, { provider: 'chatgpt', accountId: 'c1' }, { by: 'panel', at: 1 })
  assert.equal(broken.switches.length, 1)
})

test('新登录的自动置顶：只在池里没有别的启用账号时；只管属于池的账号', () => {
  const at = 42
  const siwcOnly = (...extra) => ({ version: 1, removed: [], accounts: [rec('chatgpt', 'c1', { pool: 'codex', pinned: true }), ...extra] })
  const pinnedIds = (file) => file.accounts.filter((account) => account.pinned).map((account) => account.accountId)
  const ROWS = [
    { name: '池里空着 → 设为当前', file: siwcOnly(rec('chatgpt', 'n', { pool: 'siwc' })), target: 'n', pinned: ['c1', 'n'] },
    { name: '池里有启用但没置顶的号 → 不动', file: siwcOnly(rec('chatgpt', 's2', { pool: 'siwc' }), rec('chatgpt', 'n', { pool: 'siwc' })), target: 'n', same: true },
    { name: '池里有当前号 → 不动', file: siwcOnly(rec('chatgpt', 's1', { pool: 'siwc', pinned: true }), rec('chatgpt', 'n', { pool: 'siwc' })), target: 'n', same: true },
    { name: '池里只有停用的号 → 设为当前', file: siwcOnly(rec('chatgpt', 's2', { pool: 'siwc', enabled: false }), rec('chatgpt', 'n', { pool: 'siwc' })), target: 'n', pinned: ['c1', 'n'] },
    { name: '常规池空着 → 也设为当前（不影响 SIWC）', file: { version: 1, removed: [], accounts: [rec('chatgpt', 's1', { pool: 'siwc', pinned: true }), rec('chatgpt', 'n', { pool: 'codex' })] }, target: 'n', pinned: ['s1', 'n'] },
    { name: '没有池的供应商（grok）→ 照旧不自动置顶', file: { version: 1, removed: [], accounts: [rec('grok', 'n')] }, target: 'n', same: true },
    { name: '账号不在登记表里 → 不动', file: siwcOnly(), target: 'n', same: true },
  ]
  for (const row of ROWS) {
    const next = pinOnFirstLogin(row.file, { provider: row.file.accounts.find((account) => account.accountId === row.target)?.provider ?? 'chatgpt', accountId: row.target }, at)
    if (row.same) assert.equal(next, row.file, row.name)
    else {
      assert.deepEqual(pinnedIds(next), row.pinned, row.name)
      assert.deepEqual(next.switches.at(-1), { at, by: 'login', provider: 'chatgpt', pool: poolOf(next.accounts.find((account) => account.accountId === row.target)), from: null, to: row.target }, row.name)
    }
  }
})

// ── 读当前号、路由可碰的账号、leader 看会话 ────────────────────────────────

test('currentOfPool / routeAccounts：SIWC 路由只碰当前号；常规路由碰全部启用的，置顶在前', () => {
  const accounts = [...chatgptAccounts(), rec('grok', 'g1', { pinned: true })]
  const ids = (list) => list.map((account) => account.accountId)
  assert.equal(currentOfPool(accounts, 'chatgpt', 'siwc').accountId, 's1')
  assert.equal(currentOfPool(accounts, 'chatgpt', 'codex').accountId, 'c1')
  assert.equal(currentOfPool(accounts, 'grok', null).accountId, 'g1')
  assert.equal(currentOfPool(edit(accounts, { s1: { pinned: false } }), 'chatgpt', 'siwc'), null)
  assert.equal(currentOfPool(edit(accounts, { s1: { enabled: false } }), 'chatgpt', 'siwc'), null)
  assert.deepEqual(ids(accountsOfPool(accounts, 'chatgpt', 'siwc')), ['s1', 's2'])
  assert.deepEqual(ids(accountsOfPool(accounts, 'chatgpt', null)), [], 'chatgpt 的账号都在某个池里')
  assert.deepEqual(ids(routeAccounts(accounts, 'chatgpt', 'siwc')), ['s1'])
  assert.deepEqual(ids(routeAccounts(edit(accounts, { s1: { pinned: false } }), 'chatgpt', 'siwc')), [], '没有当前号就一个都不碰')
  assert.deepEqual(ids(routeAccounts(edit(accounts, { c1: { pinned: false }, c2: { pinned: true } }), 'chatgpt', 'codex')), ['c2', 'c1'])
  assert.deepEqual(ids(routeAccounts(edit(accounts, { c2: { enabled: false } }), 'chatgpt', 'codex')), ['c1'])
  assert.deepEqual(ids(routeAccounts(accounts, 'grok', null)), ['g1'])
  assert.deepEqual(accountsOfPool(undefined, 'chatgpt', 'siwc'), [])
})

test('leader 看会话：哪个会话最近在哪个号上出过内容，最近的在前；可按账号筛；条数有上限', () => {
  const selector = createSelector({ now: () => T0, maxCursors: 3, cursors: { broken: 'nonsense', old: 'grok/g1/m' } })
  const records = chatgptAccounts()
  const turn = (sessionId, pool) => {
    const binding = selector.begin({ provider: 'chatgpt', model: 'gpt-x/mini', sessionId, candidates: candidatesOf(records, 'chatgpt'), pool })
    selector.commit(binding.bindingId)
    selector.release(binding.bindingId)
  }
  turn('a', 'siwc')
  assert.deepEqual(selector.sessions(), [
    { sessionId: 'a', provider: 'chatgpt', accountId: 's1', model: 'gpt-x/mini' },
    { sessionId: 'old', provider: 'grok', accountId: 'g1', model: 'm' },
  ], '认不出的旧游标跳过；模型名里的斜杠不影响')
  turn('b', 'codex')
  turn('c', 'siwc')
  assert.deepEqual(selector.sessions().map((entry) => entry.sessionId), ['c', 'b', 'a'])
  assert.deepEqual(selector.sessions({ accountId: 's1' }).map((entry) => entry.sessionId), ['c', 'a'])
  assert.deepEqual(selector.sessions({ provider: 'grok' }), [])
  for (let i = 0; i < 1000; i++) turn('many-' + i, 'siwc')
  assert.equal(selector.sessions().length, 3)
  assert.deepEqual(selector.stats(), { bindings: 0, cursors: 3, cooldowns: 0 })
})

// ── 名字与路由 ────────────────────────────────────────────────────────────

test('池的名字：chatgpt 两个池各一条路由；路由名归到 chatgpt；读不到的池一律当作不属于任何池', () => {
  assert.deepEqual(poolIdsOf('chatgpt'), ['codex', 'siwc'])
  assert.deepEqual(poolIdsOf('grok'), [])
  assert.equal(poolInfo('chatgpt', 'siwc').route, 'forge-chatgpt-siwc')
  assert.equal(poolInfo('chatgpt', 'toString'), null)
  assert.equal(poolInfo('toString', 'x'), null)
  for (const [provider, pools] of Object.entries(POOLS)) {
    for (const info of Object.values(pools)) {
      assert.equal(canonicalProviderId(info.route), provider)
      assert.deepEqual(poolOfRoute(info.route), { provider, pool: info.id })
    }
  }
  assert.equal(poolOfRoute('forge-grok'), null)
  assert.equal(poolRotation('chatgpt', 'siwc'), ROTATION.none)
  assert.equal(poolRotation('chatgpt', 'codex'), ROTATION.auto)
  assert.equal(poolRotation('chatgpt', null), ROTATION.auto)
  assert.equal(poolRotation('grok', 'siwc'), ROTATION.auto)
  assert.equal(poolOf(rec('chatgpt', 'x', { pool: 'siwc' })), 'siwc')
  assert.equal(poolOf(rec('chatgpt', 'x', { pool: 'nonexistent' })), null, '不认识的池名是「不属于任何池」')
  assert.equal(poolOf(rec('grok', 'x', { pool: 'siwc' })), null, '别家没有这个池')
  assert.equal(poolOf({ provider: 'chatgpt', source: { kind: 'credential-ref', ref: 'K', pool: 'siwc' } }), null, 'API key 账号不进池')
  assert.equal(poolOf({ provider: 'chatgpt', source: null }), null)
  assert.equal(poolOf(undefined), null)
})

// ── 没有池的供应商与旧的状态文件 ─────────────────────────────────────────

test('现有供应商不变：候选不写池和写 pool:null 完全一样，缺省 auto、照旧（为额度用尽）换号与粘住会话', () => {
  const trace = (withPool) => {
    const selector = createSelector({ now: () => T0, autoSwitch: () => true })
    const candidates = [{ accountId: 'g1', windows: [{ kind: '5h', usedPercent: 10 }] }, { accountId: 'g2', windows: [{ kind: '5h', usedPercent: 20 }] }]
      .map((candidate) => (withPool ? { ...candidate, pool: null } : candidate))
    const log = []
    const first = selector.begin({ provider: 'grok', model: 'm', sessionId: 's', candidates })
    log.push(first.accountId, first.candidates, first.rotation, first.pool)
    log.push(selector.onFailureBeforeOutput(first.bindingId, { code: 'ACCOUNT_QUOTA', retryAfterMs: MIN }))
    selector.commit(first.bindingId)
    selector.release(first.bindingId)
    log.push(selector.begin({ provider: 'grok', model: 'm', sessionId: 's', candidates }).accountId)
    log.push(selector.cooldowns(), selector.cursorOf('s'))
    return log
  }
  assert.deepEqual(trace(true), trace(false))
  assert.deepEqual(trace(false).slice(0, 4), ['g1', ['g1', 'g2'], 'auto', null])
  assert.equal(trace(false)[4].accountId, 'g2')
})

/**
 * 一份「以前的」状态目录：两个经官方 codex 登录的 ChatGPT 旧账号（缺省 ~/.codex 的那个置顶着；面板加的那个带自己的 CODEX_HOME 目录），
 * 一个原生常规登录的 chatgpt 账号，一个 Grok、一个 Kimi；读数、冷却、会话游标、allowlist、切号记录里都有旧账号的名字，
 * 移除记录里有以前移除缺省登录留下的 chatgpt 墓碑。账号目录在临时的 accounts/ 下；另放一个 accounts/ 之外、看着像 CODEX_HOME 的目录。
 */
async function legacyStateDir() {
  const dir = await mkdtemp(join(tmpdir(), 'forge-retire-'))
  const accountsDir = join(dir, 'accounts')
  const managed = join(accountsDir, 'chatgpt', 'abcd1234')
  const outside = join(dir, 'elsewhere', 'chatgpt-home')
  for (const path of [managed, outside, join(accountsDir, 'claude', 'eeee0000')]) {
    await mkdir(path, { recursive: true })
    await writeFile(join(path, 'config.toml'), 'model = "x"\n')
  }
  const files = {
    accounts: {
      version: 1,
      accounts: [
        { provider: 'chatgpt', accountId: 'aaaaaaaaaaaa', identity: 'slot:default', label: 'ChatGPT', enabled: true, pinned: true, multiplier: 1, email: 'o***@example.invalid', plan: 'plus', source: { kind: 'runtime-slot', slot: 'default' }, createdAt: 1 },
        { provider: 'chatgpt', accountId: 'bbbbbbbbbbbb', identity: 'slot:' + managed, label: 'ChatGPT 2', enabled: true, pinned: false, multiplier: 1, source: { kind: 'runtime-slot', slot: managed, auth: 'device', managed: true }, createdAt: 2 },
        { provider: 'chatgpt', accountId: 'ffffffffffff', identity: 'slot:' + outside, label: 'ChatGPT 3', enabled: false, pinned: false, multiplier: 1, source: { kind: 'runtime-slot', slot: outside, auth: 'browser', managed: true }, createdAt: 3 },
        { provider: 'chatgpt', accountId: '111111111111', identity: 'slot:9f3c', label: 'ChatGPT 4', enabled: true, pinned: true, multiplier: 1, source: { kind: 'runtime-slot', slot: '9f3c', auth: 'codex-device', managed: true, tokenRef: 'FORGE_SUBSCRIPTION_CHATGPT_9F3C', pool: 'codex' }, createdAt: 4 },
        { provider: 'grok', accountId: 'cccccccccccc', identity: 'slot:abc', label: 'Grok', enabled: true, pinned: false, multiplier: 1, source: { kind: 'runtime-slot', slot: 'abc', auth: 'device', managed: true, tokenRef: 'FORGE_SUBSCRIPTION_GROK_ABC' }, createdAt: 5 },
        { provider: 'kimi', accountId: 'dddddddddddd', identity: 'ref:KIMI_API_KEY', label: 'KIMI_API_KEY', enabled: true, pinned: false, multiplier: 1, source: { kind: 'credential-ref', ref: 'KIMI_API_KEY' }, createdAt: 6 },
      ],
      removed: ['opencode:eeeeeeeeeeee', 'chatgpt:e7ef0c3ee6f8'],
      switches: [
        { at: 7, by: 'panel', provider: 'chatgpt', pool: null, from: null, to: 'aaaaaaaaaaaa' },
        { at: 8, by: 'login', provider: 'chatgpt', pool: 'codex', from: null, to: '111111111111' },
      ],
    },
    selection: {
      version: 1,
      cooldowns: [
        { provider: 'chatgpt', accountId: 'bbbbbbbbbbbb', model: null, scope: 'account', reason: 'AUTH', untilMs: 9e15, failedBeforeOutput: true },
        { provider: 'grok', accountId: 'cccccccccccc', model: null, scope: 'account', reason: 'AUTH', untilMs: 9e15, failedBeforeOutput: true },
      ],
      cursors: { s1: 'grok/cccccccccccc/grok-x', s2: 'chatgpt/aaaaaaaaaaaa/gpt-x', s3: 'chatgpt/111111111111/gpt-6-luna', bad: 7 },
    },
    settings: { version: 1, autoSwitch: { chatgpt: false }, disabledModels: {}, limits: {}, allowlist: { 'gpt-x': ['aaaaaaaaaaaa', '111111111111'], 'grok-x': ['cccccccccccc'] }, localModels: {} },
    readings: { version: 1, readings: { 'chatgpt:aaaaaaaaaaaa': { fetchedAt: 5, windows: [] }, 'chatgpt:bbbbbbbbbbbb': { fetchedAt: 6, windows: [] }, 'chatgpt:111111111111': { fetchedAt: 7, windows: [] }, 'grok:cccccccccccc': { fetchedAt: 8, windows: [] } } },
  }
  for (const [name, value] of Object.entries(files)) await writeFile(join(dir, name + '.json'), JSON.stringify(value, null, 2) + '\n')
  return { dir, accountsDir, managed, outside, files }
}

test('经官方 codex 登录的 ChatGPT 旧账号退役：加载时拿掉不在任何池里的 chatgpt 记录，连同读数、冷却、游标、allowlist 与墓碑；插件自己建的目录删掉，别处的不碰；别的账号一字不动', async () => {
  const { dir, accountsDir, managed, outside, files } = await legacyStateDir()
  try {
    const state = await openState({ stateDir: dir, now: () => T0 })
    assert.deepEqual(state.warnings(), [])
    const result = await retireCodexHomeAccounts(state, { accountsDir })
    assert.deepEqual(result, { accounts: 3, directories: 1, tombstones: 1, failed: [] })
    await state.flush()
    const read = async (name) => JSON.parse(await readFile(join(dir, name + '.json'), 'utf8'))
    const accounts = await read('accounts')
    // 记录：三个旧的都没了（置顶跟着记录一起没了）；原生的、Grok、Kimi 原样。
    assert.deepEqual(accounts.accounts, files.accounts.accounts.filter((account) => !['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'ffffffffffff'].includes(account.accountId)))
    // 不为它们留墓碑；以前移除缺省登录留下的 chatgpt 墓碑也清掉；别家的墓碑照留。
    assert.deepEqual(accounts.removed, ['opencode:eeeeeeeeeeee'])
    assert.deepEqual(accounts.switches, [files.accounts.switches[1]])
    assert.deepEqual(Object.keys((await read('readings')).readings), ['chatgpt:111111111111', 'grok:cccccccccccc'])
    const selection = await read('selection')
    assert.deepEqual(selection.cooldowns, [files.selection.cooldowns[1]])
    assert.deepEqual(selection.cursors, { s1: 'grok/cccccccccccc/grok-x', s3: 'chatgpt/111111111111/gpt-6-luna', bad: 7 })
    const settings = await read('settings')
    assert.deepEqual(settings.allowlist, { 'gpt-x': ['111111111111'], 'grok-x': ['cccccccccccc'] })
    assert.deepEqual(settings.autoSwitch, { chatgpt: false })
    // 目录：插件为旧账号建的 CODEX_HOME 删掉；accounts/ 之外的不碰；别家的目录不碰。
    await assert.rejects(stat(managed), { code: 'ENOENT' })
    assert.ok((await stat(outside)).isDirectory())
    assert.deepEqual(await readdir(join(accountsDir, 'claude')), ['eeee0000'])
    // 留下的 chatgpt 账号都在某个池里。
    assert.deepEqual(state.accounts.get().accounts.filter((account) => account.provider === 'chatgpt').map(poolOf), ['codex'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('退役那一步是幂等的：再加载一次什么也不做、什么也不写（返回 null，插件入口据此不记日志）；从来没有旧账号的状态目录也一样', async () => {
  const { dir, accountsDir } = await legacyStateDir()
  try {
    const first = await openState({ stateDir: dir, now: () => T0 })
    assert.notEqual(await retireCodexHomeAccounts(first, { accountsDir }), null)
    await first.flush()
    const texts = {}
    for (const name of ['accounts', 'readings', 'selection', 'settings']) texts[name] = await readFile(join(dir, name + '.json'), 'utf8')
    const again = await openState({ stateDir: dir, now: () => T0 })
    assert.equal(await retireCodexHomeAccounts(again, { accountsDir }), null)
    assert.equal(await retireCodexHomeAccounts(again, { accountsDir }), null)
    await again.flush()
    for (const [name, text] of Object.entries(texts)) assert.equal(await readFile(join(dir, name + '.json'), 'utf8'), text, name + ' 没有被改写')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
  // 一份干净的状态目录（只有原生账号、别家的账号）：不动任何文件。
  const clean = await mkdtemp(join(tmpdir(), 'forge-retire-clean-'))
  try {
    const accounts = { version: 1, accounts: [rec('chatgpt', 'c1', { pool: 'codex', pinned: true }), rec('grok', 'g1')], removed: ['agy:7a4bcc5283c9'] }
    const text = JSON.stringify(accounts, null, 2) + '\n'
    await writeFile(join(clean, 'accounts.json'), text)
    const state = await openState({ stateDir: clean, now: () => T0 })
    assert.equal(await retireCodexHomeAccounts(state, { accountsDir: join(clean, 'accounts') }), null)
    await state.flush()
    assert.equal(await readFile(join(clean, 'accounts.json'), 'utf8'), text)
    assert.deepEqual((await readdir(clean)).sort(), ['accounts.json'])
  } finally {
    await rm(clean, { recursive: true, force: true })
  }
})

test('退役那一步删目录很小心：只删本插件 accounts/chatgpt/ 之下的；accounts/ 本身、chatgpt/ 本身、相对路径、绕出去的路径一概不碰；目录已经没了就不算', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-retire-paths-'))
  try {
    const accountsDir = join(dir, 'accounts')
    const keep = [accountsDir, join(accountsDir, 'chatgpt'), join(accountsDir, 'claude', 'x'), join(dir, 'chatgpt-home')]
    for (const path of keep) await mkdir(path, { recursive: true })
    const gone = join(accountsDir, 'chatgpt', 'already-removed')
    const slots = [accountsDir, join(accountsDir, 'chatgpt'), join(accountsDir, 'claude', 'x'), join(accountsDir, 'chatgpt', '..', 'claude', 'x'), 'chatgpt/relative', join(dir, 'chatgpt-home'), gone, 'default']
    const accounts = slots.map((slot, i) => ({ ...rec('chatgpt', 'r' + i, { slot }), source: { kind: 'runtime-slot', slot, managed: true } }))
    await writeFile(join(dir, 'accounts.json'), JSON.stringify({ version: 1, accounts, removed: [] }) + '\n')
    const state = await openState({ stateDir: dir, now: () => T0 })
    assert.deepEqual(await retireCodexHomeAccounts(state, { accountsDir }), { accounts: slots.length, directories: 0, tombstones: 0, failed: [] })
    for (const path of keep) assert.ok((await stat(path)).isDirectory(), path)
    assert.deepEqual(state.accounts.get().accounts, [])
    await state.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('没有旧账号的旧状态文件原样读入：没有池字段的 Grok 账号不属于任何池，Kimi 的 key 账号由家推出属于 key 池；不触发任何写盘', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-pools-'))
  try {
    const accounts = {
      version: 1,
      accounts: [
        { provider: 'grok', accountId: 'cccccccccccc', identity: 'slot:abc', label: 'Grok', enabled: true, pinned: false, multiplier: 1, source: { kind: 'runtime-slot', slot: 'abc', auth: 'device', managed: true, tokenRef: 'FORGE_SUBSCRIPTION_GROK_ABC' }, createdAt: 3 },
        { provider: 'kimi', accountId: 'dddddddddddd', identity: 'ref:KIMI_API_KEY', label: 'KIMI_API_KEY', enabled: true, pinned: false, multiplier: 1, source: { kind: 'credential-ref', ref: 'KIMI_API_KEY' }, createdAt: 4 },
      ],
      removed: ['opencode:eeeeeeeeeeee'],
    }
    const selection = { version: 1, cooldowns: [{ provider: 'grok', accountId: 'cccccccccccc', model: null, scope: 'account', reason: 'AUTH', untilMs: 9e15, failedBeforeOutput: true }], cursors: { s1: 'grok/cccccccccccc/grok-x', bad: 7 } }
    await mkdir(dir, { recursive: true })
    const texts = {
      'accounts.json': JSON.stringify(accounts, null, 2) + '\n',
      'selection.json': JSON.stringify(selection, null, 2) + '\n',
      'settings.json': JSON.stringify({ version: 1, autoSwitch: { chatgpt: false }, disabledModels: {}, limits: {}, allowlist: {}, localModels: {} }, null, 2) + '\n',
      'readings.json': JSON.stringify({ version: 1, readings: { 'grok:cccccccccccc': { fetchedAt: 5, windows: [] } } }, null, 2) + '\n',
    }
    for (const [name, text] of Object.entries(texts)) await writeFile(join(dir, name), text)
    const state = await openState({ stateDir: dir, now: () => T0 })
    assert.deepEqual(state.warnings(), [])
    assert.deepEqual(state.accounts.get(), accounts)
    assert.deepEqual(state.accounts.get().accounts.map(poolOf), [null, 'key'])
    assert.equal(state.autoSwitch('chatgpt'), false)
    assert.equal(currentOfPool(state.accounts.get().accounts, 'grok', null), null)
    // 发现逻辑给出的来源和旧记录一样：同一个引用，不写盘。
    const found = { provider: 'grok', accountId: 'cccccccccccc', identity: 'slot:abc', label: 'Grok', source: { kind: 'runtime-slot', slot: 'abc', auth: 'device', managed: true, tokenRef: 'FORGE_SUBSCRIPTION_GROK_ABC' } }
    assert.equal(upsertDiscovered(state.accounts.get(), found, T0), state.accounts.get())
    // 选号从旧的冷却与游标重建：照旧可用，坏游标在 leader 的视图里跳过。
    const selector = createSelector({ now: () => T0, cooldowns: state.selection.get().cooldowns, cursors: state.selection.get().cursors })
    assert.equal(selector.cooldowns().length, 1)
    assert.deepEqual(selector.sessions(), [{ sessionId: 's1', provider: 'grok', accountId: 'cccccccccccc', model: 'grok-x' }])
    // 退役那一步在这里什么也不做。
    assert.equal(await retireCodexHomeAccounts(state, { accountsDir: join(dir, 'accounts') }), null)
    await state.flush()
    for (const [name, text] of Object.entries(texts)) assert.equal(await readFile(join(dir, name), 'utf8'), text, name + ' 没有被改写')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** Kimi 缺省登录（~/.kimi-code）的 accountId，与 API key 账号（ref:KIMI_CODING_API_KEY）的 accountId。 */
const KIMI_DEFAULT_LOGIN = '20a3b07a117c'
const KIMI_KEY_REF_ID = '0c6bd0b2ca54'

/**
 * 一份「以前的」状态目录：三个经官方 Kimi Code CLI 登录的 Kimi 账号（缺省 ~/.kimi-code 的那个置顶、改了名、倍数 2；
 * 面板加的那个带自己的 KIMI_CODE_HOME 目录；还有一个目录在 accounts/ 之外），一个 Kimi API key 账号，一个 Grok、一个 ChatGPT 常规池账号。
 * 读数、冷却、会话游标、allowlist、切号记录里都有登录账号与 key 账号的名字；移除记录里有一条 Kimi key 的墓碑（要留着）。
 */
async function retiredKimiStateDir() {
  const dir = await mkdtemp(join(tmpdir(), 'forge-retire-kimi-'))
  const accountsDir = join(dir, 'accounts')
  const managed = join(accountsDir, 'kimi', 'abcd1234')
  const outside = join(dir, 'elsewhere', 'kimi-home')
  const claude = join(accountsDir, 'claude', 'x')
  for (const path of [managed, outside, claude]) {
    await mkdir(path, { recursive: true })
    await writeFile(join(path, 'config.toml'), 'region = "x"\n')
  }
  const keyRecord = { provider: 'kimi', accountId: 'dddddddddddd', identity: 'ref:KIMI_API_KEY', label: 'KIMI_API_KEY', enabled: true, pinned: false, multiplier: 1, source: { kind: 'credential-ref', ref: 'KIMI_API_KEY' }, createdAt: 4 }
  const files = {
    accounts: {
      version: 1,
      accounts: [
        { provider: 'kimi', accountId: KIMI_DEFAULT_LOGIN, identity: 'slot:default', label: 'Kimi 主号', enabled: true, pinned: true, multiplier: 2, plan: 'Allegretto', source: { kind: 'runtime-slot', slot: 'default' }, createdAt: 1 },
        { provider: 'kimi', accountId: 'bbbbbbbbbbbb', identity: 'slot:' + managed, label: 'Kimi 2', enabled: true, pinned: false, multiplier: 1, source: { kind: 'runtime-slot', slot: managed, auth: 'device', managed: true }, createdAt: 2 },
        { provider: 'kimi', accountId: 'ffffffffffff', identity: 'slot:' + outside, label: 'Kimi 3', enabled: false, pinned: false, multiplier: 1, source: { kind: 'runtime-slot', slot: outside, auth: 'device', managed: true }, createdAt: 3 },
        keyRecord,
        { provider: 'grok', accountId: 'cccccccccccc', identity: 'slot:abc', label: 'Grok', enabled: true, pinned: false, multiplier: 1, source: { kind: 'runtime-slot', slot: 'abc', auth: 'device', managed: true, tokenRef: 'FORGE_SUBSCRIPTION_GROK_ABC' }, createdAt: 5 },
        { provider: 'chatgpt', accountId: '111111111111', identity: 'slot:9f3c', label: 'ChatGPT', enabled: true, pinned: true, multiplier: 1, source: { kind: 'runtime-slot', slot: '9f3c', auth: 'codex-device', managed: true, tokenRef: 'FORGE_SUBSCRIPTION_CHATGPT_9F3C', pool: 'codex' }, createdAt: 6 },
      ],
      removed: ['opencode:eeeeeeeeeeee', 'kimi:' + KIMI_KEY_REF_ID],
      switches: [
        { at: 7, by: 'panel', provider: 'kimi', pool: null, from: null, to: KIMI_DEFAULT_LOGIN },
        { at: 8, by: 'leader', provider: 'kimi', pool: null, from: KIMI_DEFAULT_LOGIN, to: 'dddddddddddd' },
        { at: 9, by: 'panel', provider: 'kimi', pool: null, from: null, to: 'dddddddddddd' },
        { at: 10, by: 'panel', provider: 'grok', pool: null, from: null, to: 'cccccccccccc' },
      ],
    },
    selection: {
      version: 1,
      cooldowns: [
        { provider: 'kimi', accountId: KIMI_DEFAULT_LOGIN, model: null, scope: 'account', reason: 'QUOTA', untilMs: 9e15, failedBeforeOutput: true },
        { provider: 'kimi', accountId: 'bbbbbbbbbbbb', model: null, scope: 'account', reason: 'AUTH', untilMs: 9e15, failedBeforeOutput: true },
        { provider: 'kimi', accountId: 'dddddddddddd', model: null, scope: 'account', reason: 'QUOTA', untilMs: 9e15, failedBeforeOutput: true },
        { provider: 'grok', accountId: 'cccccccccccc', model: null, scope: 'account', reason: 'AUTH', untilMs: 9e15, failedBeforeOutput: true },
      ],
      cursors: { s1: 'kimi/' + KIMI_DEFAULT_LOGIN + '/kimi-for-coding', s2: 'kimi/dddddddddddd/kimi-for-coding', s3: 'grok/cccccccccccc/grok-x', s4: 'kimi/bbbbbbbbbbbb/k2', bad: 7 },
    },
    settings: {
      version: 1,
      autoSwitch: { kimi: false },
      disabledModels: { kimi: ['k-old'] },
      limits: { 'monthly|code': { models: ['kimi-for-coding'] } },
      allowlist: { 'kimi-for-coding': [KIMI_DEFAULT_LOGIN, 'dddddddddddd'], k2: ['bbbbbbbbbbbb'], 'grok-x': ['cccccccccccc'] },
      localModels: { kimi: [{ id: 'k-local', label: 'k-local' }] },
    },
    readings: {
      version: 1,
      readings: {
        ['kimi:' + KIMI_DEFAULT_LOGIN]: { fetchedAt: 5, windows: [{ kind: 'monthly', scope: 'code', usedPercent: 10 }] },
        'kimi:bbbbbbbbbbbb': { fetchedAt: 6, windows: [] },
        'kimi:ffffffffffff': { fetchedAt: 6, windows: [], lastError: { code: 'QUOTA_AUTH_REQUIRED', message: 'x', at: 6 } },
        'kimi:dddddddddddd': { fetchedAt: 7, windows: [{ kind: '5h', usedPercent: 20 }] },
        'grok:cccccccccccc': { fetchedAt: 8, windows: [] },
        'chatgpt:111111111111': { fetchedAt: 9, windows: [] },
      },
    },
  }
  for (const [name, value] of Object.entries(files)) await writeFile(join(dir, name + '.json'), JSON.stringify(value, null, 2) + '\n')
  return { dir, accountsDir, managed, outside, claude, files, keyRecord }
}

test('Kimi 只用 API key：加载时拿掉经官方 Kimi Code CLI 登录的 Kimi 账号，连同读数、冷却、游标、allowlist、切号记录；插件为它们建的目录删掉，别处的不碰；key 账号和别家一字不动', async () => {
  const { dir, accountsDir, managed, outside, claude, files, keyRecord } = await retiredKimiStateDir()
  try {
    const state = await openState({ stateDir: dir, now: () => T0 })
    assert.deepEqual(state.warnings(), [])
    const result = await retireKimiLoginAccounts(state, { accountsDir })
    assert.deepEqual(result, { accounts: 3, directories: 1, tombstones: 0, failed: [] })
    await state.flush()
    const read = async (name) => JSON.parse(await readFile(join(dir, name + '.json'), 'utf8'))
    const accounts = await read('accounts')
    // 记录：三个登录账号都没了（置顶、别名、倍数跟着记录一起没了）；key 账号、Grok、ChatGPT 原样。
    assert.deepEqual(accounts.accounts, files.accounts.accounts.filter((account) => ![KIMI_DEFAULT_LOGIN, 'bbbbbbbbbbbb', 'ffffffffffff'].includes(account.accountId)))
    assert.deepEqual(accounts.accounts.filter((account) => account.provider === 'kimi'), [keyRecord])
    // 不为它们留墓碑；Kimi key 的墓碑留着（不然发现逻辑会把用户移除过的 key 加回来），别家的墓碑也留着。
    assert.deepEqual(accounts.removed, ['opencode:eeeeeeeeeeee', 'kimi:' + KIMI_KEY_REF_ID])
    // 切号记录：换到登录账号的不留；从登录账号换到 key 账号的留着（那是 key 账号成为当前的记录），只关于 key 账号的、别家的照留。
    assert.deepEqual(accounts.switches, [files.accounts.switches[1], files.accounts.switches[2], files.accounts.switches[3]])
    assert.deepEqual(Object.keys((await read('readings')).readings), ['kimi:dddddddddddd', 'grok:cccccccccccc', 'chatgpt:111111111111'])
    assert.deepEqual((await read('readings')).readings['kimi:dddddddddddd'], files.readings.readings['kimi:dddddddddddd'])
    const selection = await read('selection')
    assert.deepEqual(selection.cooldowns, [files.selection.cooldowns[2], files.selection.cooldowns[3]])
    assert.deepEqual(selection.cursors, { s2: 'kimi/dddddddddddd/kimi-for-coding', s3: 'grok/cccccccccccc/grok-x', bad: 7 })
    const settings = await read('settings')
    // allowlist 里只拿掉登录账号的名字（模型条目留着，哪怕空了）；按供应商、按窗口的设置不动。
    assert.deepEqual(settings.allowlist, { 'kimi-for-coding': ['dddddddddddd'], k2: [], 'grok-x': ['cccccccccccc'] })
    assert.deepEqual([settings.autoSwitch, settings.disabledModels, settings.limits, settings.localModels], [files.settings.autoSwitch, files.settings.disabledModels, files.settings.limits, files.settings.localModels])
    // 目录：插件为它建的 KIMI_CODE_HOME 删掉；accounts/kimi 本身、accounts/ 之外的、别家的目录不碰。
    await assert.rejects(stat(managed), { code: 'ENOENT' })
    assert.ok((await stat(outside)).isDirectory())
    assert.ok((await stat(claude)).isDirectory())
    assert.deepEqual(await readdir(join(accountsDir, 'kimi')), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Kimi 拿掉那一步：只剩以前移除缺省登录时记下的墓碑也清掉；Kimi key 的墓碑留着', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-retire-kimi-tomb-'))
  try {
    const accounts = { version: 1, accounts: [rec('grok', 'g1')], removed: ['kimi:' + KIMI_DEFAULT_LOGIN, 'kimi:' + KIMI_KEY_REF_ID] }
    await writeFile(join(dir, 'accounts.json'), JSON.stringify(accounts, null, 2) + '\n')
    const state = await openState({ stateDir: dir, now: () => T0 })
    assert.deepEqual(await retireKimiLoginAccounts(state, { accountsDir: join(dir, 'accounts') }), { accounts: 0, directories: 0, tombstones: 1, failed: [] })
    await state.flush()
    const written = JSON.parse(await readFile(join(dir, 'accounts.json'), 'utf8'))
    assert.deepEqual(written.removed, ['kimi:' + KIMI_KEY_REF_ID])
    assert.deepEqual(written.accounts, accounts.accounts)
    // 没有登录账号就不碰另外三份文件。
    assert.deepEqual((await readdir(dir)).sort(), ['accounts.json'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Kimi 拿掉那一步是幂等的：再加载一次什么也不做、什么也不写；只有 Kimi key 账号的状态目录也一样', async () => {
  const { dir, accountsDir } = await retiredKimiStateDir()
  try {
    const first = await openState({ stateDir: dir, now: () => T0 })
    assert.notEqual(await retireKimiLoginAccounts(first, { accountsDir }), null)
    await first.flush()
    const texts = {}
    for (const name of ['accounts', 'readings', 'selection', 'settings']) texts[name] = await readFile(join(dir, name + '.json'), 'utf8')
    const again = await openState({ stateDir: dir, now: () => T0 })
    assert.equal(await retireKimiLoginAccounts(again, { accountsDir }), null)
    assert.equal(await retireKimiLoginAccounts(again, { accountsDir }), null)
    // 另一步（ChatGPT 旧账号）在这里也没事可做：两步互不干扰。
    assert.equal(await retireCodexHomeAccounts(again, { accountsDir }), null)
    await again.flush()
    for (const [name, text] of Object.entries(texts)) assert.equal(await readFile(join(dir, name + '.json'), 'utf8'), text, name + ' 没有被改写')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
  // 一份干净的状态目录（Kimi 只有 key 账号，另有别家的账号与别家的墓碑）：不动任何文件，不建任何文件。
  const clean = await mkdtemp(join(tmpdir(), 'forge-retire-kimi-clean-'))
  try {
    const key = { provider: 'kimi', accountId: KIMI_KEY_REF_ID, identity: 'ref:KIMI_CODING_API_KEY', label: 'KIMI_CODING_API_KEY', enabled: true, pinned: true, multiplier: 1, source: { kind: 'credential-ref', ref: 'KIMI_CODING_API_KEY' }, createdAt: 1 }
    const accounts = { version: 1, accounts: [key, rec('chatgpt', 'c1', { pool: 'codex', pinned: true }), rec('grok', 'g1')], removed: ['agy:7a4bcc5283c9'], switches: [{ at: 2, by: 'panel', provider: 'kimi', pool: null, from: null, to: KIMI_KEY_REF_ID }] }
    const text = JSON.stringify(accounts, null, 2) + '\n'
    await writeFile(join(clean, 'accounts.json'), text)
    const state = await openState({ stateDir: clean, now: () => T0 })
    assert.equal(await retireKimiLoginAccounts(state, { accountsDir: join(clean, 'accounts') }), null)
    await state.flush()
    assert.equal(await readFile(join(clean, 'accounts.json'), 'utf8'), text)
    assert.deepEqual((await readdir(clean)).sort(), ['accounts.json'])
  } finally {
    await rm(clean, { recursive: true, force: true })
  }
})

test('Kimi 拿掉那一步删目录很小心：只删本插件 accounts/kimi/ 之下的；accounts/ 本身、kimi/ 本身、相对路径、绕出去的路径一概不碰；目录已经没了就不算', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-retire-kimi-paths-'))
  try {
    const accountsDir = join(dir, 'accounts')
    const keep = [accountsDir, join(accountsDir, 'kimi'), join(accountsDir, 'claude', 'x'), join(dir, 'kimi-home')]
    for (const path of keep) await mkdir(path, { recursive: true })
    const gone = join(accountsDir, 'kimi', 'already-removed')
    const slots = [accountsDir, join(accountsDir, 'kimi'), join(accountsDir, 'claude', 'x'), join(accountsDir, 'kimi', '..', 'claude', 'x'), 'kimi/relative', join(dir, 'kimi-home'), gone, 'default']
    const accounts = slots.map((slot, i) => ({ ...rec('kimi', 'r' + i, { slot }), source: { kind: 'runtime-slot', slot, auth: 'device', managed: true } }))
    await writeFile(join(dir, 'accounts.json'), JSON.stringify({ version: 1, accounts, removed: [] }) + '\n')
    const state = await openState({ stateDir: dir, now: () => T0 })
    assert.deepEqual(await retireKimiLoginAccounts(state, { accountsDir }), { accounts: slots.length, directories: 0, tombstones: 0, failed: [] })
    for (const path of keep) assert.ok((await stat(path)).isDirectory(), path)
    assert.deepEqual(state.accounts.get().accounts, [])
    await state.flush()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Kimi 拿掉那一步：accounts/kimi/ 下留下的东西不看记录也清掉（写完账号登记、还没删目录时进程被杀，或登录做到一半被杀）；链接只删链接本身；状态文件一字不动', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-retire-kimi-leftover-'))
  try {
    const accountsDir = join(dir, 'accounts')
    const parent = join(accountsDir, 'kimi')
    // 记录已经拿掉了、目录还在（里面是官方 CLI 的登录令牌）；登录做到一半被杀留下的空目录；一个指到别处的链接。
    await mkdir(join(parent, 'abcd1234', 'credentials'), { recursive: true })
    await writeFile(join(parent, 'abcd1234', 'credentials', 'kimi-code.json'), '{}\n')
    await mkdir(join(parent, 'half-done'), { recursive: true })
    const elsewhere = join(dir, 'elsewhere')
    await mkdir(elsewhere, { recursive: true })
    await writeFile(join(elsewhere, 'keep.txt'), 'x\n')
    await symlink(elsewhere, join(parent, 'link'))
    const other = join(accountsDir, 'claude', 'x')
    await mkdir(other, { recursive: true })
    const key = { provider: 'kimi', accountId: KIMI_KEY_REF_ID, identity: 'ref:KIMI_CODING_API_KEY', label: 'KIMI_CODING_API_KEY', enabled: true, pinned: true, multiplier: 1, source: { kind: 'credential-ref', ref: 'KIMI_CODING_API_KEY' }, createdAt: 1 }
    const text = JSON.stringify({ version: 1, accounts: [key], removed: [], switches: [{ at: 8, by: 'leader', provider: 'kimi', pool: null, from: KIMI_DEFAULT_LOGIN, to: KIMI_KEY_REF_ID }] }, null, 2) + '\n'
    await writeFile(join(dir, 'accounts.json'), text)
    const state = await openState({ stateDir: dir, now: () => T0 })
    assert.deepEqual(await retireKimiLoginAccounts(state, { accountsDir }), { accounts: 0, directories: 3, tombstones: 0, failed: [] })
    await state.flush()
    assert.deepEqual(await readdir(parent), [])
    assert.deepEqual(await readdir(elsewhere), ['keep.txt'])
    assert.ok((await stat(other)).isDirectory())
    assert.equal(await readFile(join(dir, 'accounts.json'), 'utf8'), text)
    assert.deepEqual((await readdir(dir)).sort(), ['accounts', 'accounts.json', 'elsewhere'])
    // 清完了：再加载一次什么也不做。
    assert.equal(await retireKimiLoginAccounts(await openState({ stateDir: dir, now: () => T0 }), { accountsDir }), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Kimi 拿掉那一步：accounts/kimi 本身是指到别处的链接时整个不碰', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-retire-kimi-linked-'))
  try {
    const accountsDir = join(dir, 'accounts')
    const elsewhere = join(dir, 'elsewhere')
    await mkdir(join(elsewhere, 'abcd1234'), { recursive: true })
    await mkdir(accountsDir, { recursive: true })
    await symlink(elsewhere, join(accountsDir, 'kimi'))
    const state = await openState({ stateDir: dir, now: () => T0 })
    assert.equal(await retireKimiLoginAccounts(state, { accountsDir }), null)
    assert.ok((await lstat(join(accountsDir, 'kimi'))).isSymbolicLink())
    assert.deepEqual(await readdir(elsewhere), ['abcd1234'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Kimi 拿掉那一步：删不掉的报进 failed（路径与原因），记录照样拿掉；下次加载再删', { skip: process.getuid?.() === 0 ? '以 root 运行时只读目录挡不住删除' : false }, async () => {
  const { dir, accountsDir, managed } = await retiredKimiStateDir()
  const parent = join(accountsDir, 'kimi')
  try {
    // 父目录只读：目录里的东西删得掉，目录本身从 accounts/kimi 里拿不掉。
    await chmod(parent, 0o555)
    const state = await openState({ stateDir: dir, now: () => T0 })
    assert.deepEqual(await retireKimiLoginAccounts(state, { accountsDir }), { accounts: 3, directories: 0, tombstones: 0, failed: [managed + '：EACCES'] })
    await state.flush()
    assert.deepEqual(await readdir(parent), ['abcd1234'])
    await chmod(parent, 0o755)
    const again = await openState({ stateDir: dir, now: () => T0 })
    assert.deepEqual(await retireKimiLoginAccounts(again, { accountsDir }), { accounts: 0, directories: 1, tombstones: 0, failed: [] })
    assert.deepEqual(await readdir(parent), [])
    assert.equal(await retireKimiLoginAccounts(again, { accountsDir }), null)
  } finally {
    await chmod(parent, 0o755).catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('Kimi 拿掉那一步写到一半失败（四份状态文件里任何一份写不进去）：下次加载做完，结果和一次做完的一样', async () => {
  // 一次做完的样子。
  const clean = await retiredKimiStateDir()
  /** @type {Record<string, string>} */
  const expected = {}
  try {
    const state = await openState({ stateDir: clean.dir, now: () => T0 })
    await retireKimiLoginAccounts(state, { accountsDir: clean.accountsDir })
    await state.flush()
    for (const name of ['accounts', 'readings', 'selection', 'settings']) expected[name] = await readFile(join(clean.dir, name + '.json'), 'utf8')
  } finally {
    await rm(clean.dir, { recursive: true, force: true })
  }
  for (const broken of ['readings', 'selection', 'settings', 'accounts']) {
    const { dir, accountsDir } = await retiredKimiStateDir()
    try {
      const first = await openState({ stateDir: dir, now: () => T0 })
      first[broken].update = async () => { throw Object.assign(new Error('写入状态文件失败：磁盘满了'), { code: 'STATE_WRITE_FAILED' }) }
      await assert.rejects(retireKimiLoginAccounts(first, { accountsDir }), { code: 'STATE_WRITE_FAILED' }, broken)
      await first.flush()
      const second = await openState({ stateDir: dir, now: () => T0 })
      assert.deepEqual(await retireKimiLoginAccounts(second, { accountsDir }), { accounts: 3, directories: 1, tombstones: 0, failed: [] }, broken)
      await second.flush()
      for (const [name, text] of Object.entries(expected)) assert.equal(await readFile(join(dir, name + '.json'), 'utf8'), text, broken + ' 写不进去之后的 ' + name)
      assert.deepEqual(await readdir(join(accountsDir, 'kimi')), [], broken)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('池跟着槽走：重新登录拼来源漏了池时沿用原来的；写了别的池以新写的为准', () => {
  const file = { version: 1, removed: [], accounts: [rec('chatgpt', 's1', { pool: 'siwc', pinned: true })] }
  const slot = file.accounts[0].source.slot
  const tokenRef = file.accounts[0].source.tokenRef
  const relogin = upsertDiscovered(file, { provider: 'chatgpt', accountId: 's1', identity: 'slot:' + slot, label: 's1', source: { kind: 'runtime-slot', slot, auth: 'codex-browser', managed: true, tokenRef }, email: 'x***@example.invalid' }, T0)
  assert.equal(poolOf(relogin.accounts[0]), 'siwc')
  assert.equal(relogin.accounts[0].pinned, true, '重新登录不动置顶')
  const moved = upsertDiscovered(file, { provider: 'chatgpt', accountId: 's1', identity: 'slot:' + slot, label: 's1', source: { kind: 'runtime-slot', slot, tokenRef, pool: 'codex' } }, T0)
  assert.equal(poolOf(moved.accounts[0]), 'codex')
  const added = upsertDiscovered(file, { provider: 'chatgpt', accountId: 'n1', identity: 'slot:n1', label: 'n1', source: { kind: 'runtime-slot', slot: 'n1', tokenRef: 'FORGE_SUBSCRIPTION_CHATGPT_N1', pool: 'codex' } }, T0)
  assert.equal(poolOf(added.accounts[1]), 'codex', '新增的账号原样带着池')
  assert.equal(added.accounts[1].pinned, false, '登记本身不置顶（自动置顶是 pinOnFirstLogin 的事）')
})
