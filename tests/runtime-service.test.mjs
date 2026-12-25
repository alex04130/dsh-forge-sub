// 服务层接桥（claude-bridge 方案 B3）：host/service.js 的 runtimePools.claude、notifyAccounts 上的当前号变化回调、额度事件的落盘与去抖、
// setPolicy 通知 claude、panel.servingSessions()、唯一账号置顶（G5），与在用超额（第 7 节第 2 条的缺省）。
// 直接起服务（不经插件入口）：真实的状态文件（临时目录）+ 假的 claude runtime（不起进程：发现、读额度、登录都是这里写的函数）、
// 假的凭据服务、可拨的时钟。不连网；令牌、引用名都是编的；槽目录都在 /nonexistent/ 下。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { API_METHODS, CLAUDE_REFRESH_DEBOUNCE_MS, ONLY_ACCOUNT_REASON, createService } from '../host/service.js'
import { normalizeConfig } from '../host/config.js'
import { accountIdFor } from '../core/ids.js'
import { MAX_SWITCHES, openState, readingKey } from '../store/state.js'
import { BASE, routeTable, toFetchHandler } from '../host/routes.js'

const START = Date.UTC(2026, 11, 7, 12)
const MINUTE = 60_000
const MODEL = 'claude-sonnet-4-6'
const ids = ['a', 'b', 'c'].map((name) => accountIdFor('claude', 'fake-identity-' + name))
const [A, B] = ids
const TOKEN_REF = 'FAKE_CLAUDE_TOKEN_REF_B3'
/** epoch 秒（事件里的 resetsAt）。 @param {number} ms */
const seconds = (ms) => Math.floor(ms / 1000)

/**
 * 一个 claude 账号记录。token：长期 token 账号（凭据引用名是编的）。
 * @param {number} index @param {{ pinned?: boolean, enabled?: boolean, token?: boolean }} [options]
 */
function record(index, options = {}) {
  return {
    provider: 'claude', accountId: ids[index], identity: 'fake-identity-' + ['a', 'b', 'c'][index], label: 'Claude ' + (index + 1),
    enabled: options.enabled !== false, pinned: options.pinned === true, multiplier: 1,
    source: options.token === true
      ? { kind: 'runtime-slot', slot: '/nonexistent/claude-slots/' + index, auth: 'token', tokenRef: TOKEN_REF }
      : { kind: 'runtime-slot', slot: '/nonexistent/claude-slots/' + index, auth: 'oauth' },
    createdAt: index + 1,
  }
}

/** 一个受测试控制的登录驱动（同 tests/service.test.mjs 的 fakeLogin）：测试决定何时结束。 */
function fakeLogin() {
  let finish = (/** @type {unknown} */ _result) => {}
  let started = false
  const login = {
    methods: [{ id: 'oauth', label: '登录' }],
    start: async () => {
      started = true
      return { done: new Promise((resolve) => { finish = resolve }), submit: () => {}, cancel: () => finish({ ok: false, state: 'cancelled', message: '已取消' }) }
    },
  }
  return { login, finish: (/** @type {unknown} */ result) => finish(result), started: () => started }
}

/** 让排队的微任务、立即任务走完（有界：固定几轮）。 */
async function drain() {
  for (let round = 0; round < 5; round += 1) await new Promise((resolve) => setImmediate(resolve))
}

/**
 * 起一个服务。accounts：起服务之前写进账号登记的记录；switches：已有的切号记录；bridge：桥开没开（可在测试里改 h.flag.on）。
 * @param {import('node:test').TestContext} t
 * catalogs：读额度时顺带给出的模型目录（槽目录 → 目录，同 Claude 的 runtime）；models：目录的现读（runtime.models），不给就没有这一项。
 * @param {{ accounts?: any[], switches?: any[], bridge?: boolean, autoSwitch?: boolean, slots?: string[], serving?: () => any[], quotaWindows?: () => any[],
 *   catalogs?: Record<string, any[]>, models?: (slot: string) => Promise<any[]> }} [options]
 */
async function harness(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-b3-'))
  const clock = { now: START }
  const state = await openState({ stateDir: dir, now: () => clock.now })
  let closed = false
  t.after(async () => {
    await drain()
    if (!closed) await service.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  if (options.accounts !== undefined || options.switches !== undefined) {
    await state.accounts.update((file) => ({ ...file, accounts: options.accounts ?? [], ...(options.switches === undefined ? {} : { switches: options.switches }) }))
  }
  if (options.autoSwitch !== undefined) {
    const enabled = options.autoSwitch
    await state.settings.update((file) => ({ ...file, autoSwitch: { ...file.autoSwitch, claude: enabled } }))
  }
  const flag = { on: options.bridge !== false }
  /** 读额度路径被调了几次（槽目录）。 @type {string[]} */
  const quotaCalls = []
  /** onAccountsChanged 收到的供应商。 @type {string[]} */
  const notified = []
  const secrets = { [TOKEN_REF]: 'sk-ant-oat01-FAKE-b3-0000000000' }
  const login = fakeLogin()
  const quotaWindows = options.quotaWindows ?? (() => [{ kind: '5h', usedPercent: 10, resetsAt: new Date(clock.now + 60 * MINUTE).toISOString() }])
  const service = createService({
    state,
    now: () => clock.now,
    keyProviders: {},
    runtimeProviders: {
      claude: {
        id: 'claude', kind: 'runtime', capabilities: { quota: 'live' },
        discoverSlots: async () => options.slots ?? [],
        loginCommand: () => ({ command: 'claude auth login', note: 'n' }),
        login: login.login,
        quota: async (/** @type {string} */ slot) => { quotaCalls.push(slot); return { windows: quotaWindows(), ...(options.catalogs?.[slot] === undefined ? {} : { models: options.catalogs[slot] }) } },
        ...(options.models === undefined ? {} : { models: options.models }),
      },
    },
    credentials: () => ({
      resolve: async (/** @type {string} */ ref) => (secrets[ref] === undefined ? undefined : { value: secrets[ref] }),
      set: async (/** @type {string} */ ref, /** @type {string} */ value) => { secrets[ref] = value },
      unset: async (/** @type {string} */ ref) => { delete secrets[ref] },
    }),
    accountsDir: join(dir, 'accounts'),
    llm: () => undefined,
    fetch: async () => { throw new TypeError('这个测试不连网') },
    config: normalizeConfig({}).value,
    onAccountsChanged: (provider) => notified.push(provider),
    bridgeClaudeEnabled: () => flag.on,
    ...(options.serving === undefined ? {} : { servingSessions: options.serving }),
    ...(options.orphanGuard === undefined ? {} : { orphanGuard: options.orphanGuard }),
    env: { CLAUDE_CONFIG_DIR: '/nonexistent/claude-default-dir' },
    home: '/nonexistent/home',
  })
  const pool = service.runtimePools.claude
  /** 当前号的每一次变化。 @type {any[]} */
  const changes = []
  pool.onCurrentChanged((change) => changes.push(change))
  const close = async () => { closed = true; await service.close() }
  return { dir, clock, state, service, api: service.api, pool, flag, quotaCalls, notified, changes, login, close }
}

/** 等一次登录结束（有界：至多 200 轮，每轮 5 毫秒）。 @param {any} api @param {string} id */
async function loginEnded(api, id) {
  for (let round = 0; round < 200; round += 1) {
    const { login } = await api.loginStatus({ id })
    if (['authorized', 'failed', 'cancelled', 'expired'].includes(login.state)) return login
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('登录在 1 秒内没有结束')
}

/** 交一个额度事件，再等它引起的刷新写完读数（读额度路径同一个号同时只跑一次：还没写完时下一次刷新并进这一次）。 @param {any} h @param {string} accountId @param {unknown} info */
async function report(h, accountId, info) {
  await h.pool.reportRateLimit(accountId, info)
  await drain()
  await h.state.flush()
  await drain()
}

const switchesOf = (/** @type {any} */ h) => h.state.accounts.get().switches ?? []
const readingOf = (/** @type {any} */ h, /** @type {string} */ accountId) => h.state.readings.get().readings[readingKey('claude', accountId)]
const claudeOf = (/** @type {any} */ inventory) => inventory.providers.find((/** @type {any} */ provider) => provider.id === 'claude')

/** 额度事件（SDKRateLimitEvent.rate_limit_info 的样子）：单窗口写法。 @param {string} status @param {number} utilization @param {{ overage?: boolean, type?: string }} [extra] */
const event = (status, utilization, extra = {}) => ({
  status, rateLimitType: extra.type ?? 'five_hour', utilization, resetsAt: seconds(START + 120 * MINUTE),
  ...(extra.overage === undefined ? {} : { isUsingOverage: extra.overage }),
})

test('runtimePools.claude 随服务返回：两层的号池（选号、失败、额度事件、当前号变化）；不进 api，panel 多了 servingSessions', async (t) => {
  const h = await harness(t, { accounts: [record(0, { pinned: true })] })
  for (const name of ['accounts', 'current', 'usableModels', 'acquire', 'launch', 'resolveToken', 'failBeforeOutput', 'failAfterOutput', 'commit', 'release', 'reportAuthLost', 'reportRateLimit', 'onCurrentChanged', 'accountsChanged']) {
    assert.equal(typeof /** @type {any} */ (h.pool)[name], 'function', name)
  }
  assert.equal(await h.pool.current(), A)
  assert.deepEqual(await h.pool.accounts(), [{ accountId: A, label: 'Claude 1', enabled: true, current: true, auth: 'login' }])
  assert.deepEqual(Object.keys(h.api).sort(), [...API_METHODS].sort())
  assert.ok(!API_METHODS.includes('servingSessions'))
  assert.deepEqual(Object.keys(h.service.panel).sort(), ['servingSessions', 'setAutoSwitchAll', 'setCustomModel', 'setModelMapping', 'setModelSettings', 'switches', 'usage'])
})

test('onCurrentChanged：面板设为当前、Leader 设为当前各回调恰好一次，by 取那条切号记录的来源', async (t) => {
  const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1), record(2)] })
  await h.api.accountAction('pin', { provider: 'claude', accountId: B })
  assert.deepEqual(h.changes, [{ provider: 'claude', from: A, to: B, by: 'panel' }])
  await h.api.setCurrent({ provider: 'claude', accountId: ids[2] })
  assert.deepEqual(h.changes.slice(1), [{ provider: 'claude', from: B, to: ids[2], by: 'leader' }])
  // 设成已经是当前的那个：没有变化，不回调。
  await h.api.setCurrent({ provider: 'claude', accountId: ids[2] })
  assert.equal(h.changes.length, 2)
})

test('onCurrentChanged：取消置顶、停用、移除当前号各回调恰好一次，to 与 by 都是 null（不写切号记录，不猜来源）', async (t) => {
  for (const action of ['unpin', 'disable', 'remove']) {
    const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1)], switches: [{ at: START - MINUTE, by: 'panel', provider: 'claude', pool: null, from: null, to: A }] })
    await h.api.accountAction(action, { provider: 'claude', accountId: A })
    assert.deepEqual(h.changes, [{ provider: 'claude', from: A, to: null, by: null }], action)
    // 动的不是当前号：没有变化。
    await h.api.accountAction(action === 'remove' ? 'disable' : action, { provider: 'claude', accountId: B })
    assert.equal(h.changes.length, 1, action)
    await h.close()
  }
})

test('onCurrentChanged：自动切号（整号额度用尽、开关开）回调恰好一次，by 是 auto；外层的通知与 notifyAccounts 的通知去重', async (t) => {
  const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1)], autoSwitch: true })
  const binding = await h.pool.acquire({ model: MODEL })
  assert.equal(binding.accountId, A)
  const outcome = await h.pool.failBeforeOutput(binding.bindingId, { code: 'ACCOUNT_QUOTA', message: '假的整号用尽', scope: 'account', retryAfterMs: 30 * MINUTE })
  assert.deepEqual(outcome, { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: B })
  await h.pool.release(binding.bindingId)
  assert.deepEqual(h.changes, [{ provider: 'claude', from: A, to: B, by: 'auto' }])
  assert.equal(switchesOf(h).at(-1).reason, 'quota-exhausted')
  assert.ok(h.notified.includes('claude'))
})

test('G5：桥开着，发现后唯一账号置顶（by auto，原因 only-account）回调恰好一次；再发现、人取消置顶之后都不再置顶', async (t) => {
  const h = await harness(t, { accounts: [record(0)] })
  await h.api.inventory()
  assert.deepEqual(h.changes, [{ provider: 'claude', from: null, to: A, by: 'auto' }])
  assert.deepEqual(switchesOf(h).map((/** @type {any} */ entry) => [entry.by, entry.reason, entry.from, entry.to, entry.pool]), [['auto', ONLY_ACCOUNT_REASON, null, A, null]])
  assert.equal(await h.pool.current(), A)
  await h.api.inventory()
  assert.equal(h.changes.length, 1)
  // 人有意取消置顶：已有切号记录，下一次发现不置顶回去。
  await h.api.accountAction('unpin', { provider: 'claude', accountId: A })
  await h.api.inventory()
  assert.deepEqual(h.changes.slice(1), [{ provider: 'claude', from: A, to: null, by: null }])
  assert.equal(switchesOf(h).length, 1)
})

test('G5：两个启用账号、已有切号记录（pool 为 null 的也算）、已有当前号时都不置顶', async (t) => {
  for (const [label, options] of /** @type {Array<[string, any]>} */ ([
    ['两个启用账号', { accounts: [record(0), record(1)] }],
    ['已有切号记录', { accounts: [record(0)], switches: [{ at: START - MINUTE, by: 'panel', provider: 'claude', pool: null, from: null, to: B }] }],
    ['停用的那个不算：只剩一个启用的就置顶', { accounts: [record(0), record(1, { enabled: false })], expect: true }],
    ['别家的切号记录不挡：只看 claude 自己的', { accounts: [record(0)], switches: [{ at: START - MINUTE, by: 'panel', provider: 'grok', pool: null, from: null, to: 'fake-grok-account' }, { at: START - MINUTE, by: 'auto', provider: 'kimi', pool: 'key', from: null, to: 'fake-kimi-key', reason: 'only-key' }], expect: true }],
  ])) {
    const h = await harness(t, options)
    await h.api.inventory()
    assert.equal(h.changes.length, options.expect === true ? 1 : 0, label)
    assert.equal(await h.pool.current(), options.expect === true ? A : null, label)
    await h.close()
  }
})

test('G5：人取消过当前号就不再置顶回去，claude 的切号记录被别家的记录挤出日志、或当前号本来就没有切号记录时也一样', async (t) => {
  /** 别家的切号记录，足够把日志里 claude 的那条挤掉。 @param {any} h */
  const crowdOut = (h) => h.state.accounts.update((/** @type {any} */ file) => ({
    ...file,
    switches: [...(file.switches ?? []), ...Array.from({ length: MAX_SWITCHES }, (_, index) => ({ at: START + index, by: 'panel', provider: 'grok', pool: null, from: null, to: 'fake-grok-' + (index % 2) }))].slice(-MAX_SWITCHES),
  }))
  // G5 置顶过，人取消置顶，之后别家写满日志。
  const h = await harness(t, { accounts: [record(0)] })
  await h.api.inventory()
  await h.api.accountAction('unpin', { provider: 'claude', accountId: A })
  await crowdOut(h)
  assert.ok(!switchesOf(h).some((/** @type {any} */ entry) => entry.provider === 'claude'))
  await h.api.inventory()
  assert.equal(await h.pool.current(), null, '挤出日志之后')
  assert.deepEqual(h.changes.map((/** @type {any} */ change) => change.by), ['auto', null])
  await h.close()
  // 当前号没有切号记录（有切号记录之前就置顶的），人取消置顶、停用、移除它，下一次发现都不置顶（停用、移除时剩下的那个也不）。
  for (const action of ['unpin', 'disable', 'remove']) {
    const accounts = action === 'unpin' ? [record(0, { pinned: true })] : [record(0, { pinned: true }), record(1)]
    const other = await harness(t, { accounts })
    await other.api.accountAction(action, { provider: 'claude', accountId: A })
    await other.api.inventory()
    assert.equal(await other.pool.current(), null, action)
    assert.deepEqual(other.changes, [{ provider: 'claude', from: A, to: null, by: null }], action)
    assert.deepEqual(switchesOf(other), [], action)
    await other.close()
  }
})

test('G5：桥开着，Claude 登录成功后唯一账号置顶，回调恰好一次（from null，by auto）', async (t) => {
  const h = await harness(t)
  const started = await h.api.loginStart({ provider: 'claude' })
  for (let round = 0; round < 200 && !h.login.started(); round += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  h.login.finish({ ok: true })
  const done = await loginEnded(h.api, started.login.id)
  assert.equal(done.state, 'authorized')
  const fresh = h.state.accounts.get().accounts.find((/** @type {any} */ account) => account.provider === 'claude')
  assert.deepEqual(h.changes, [{ provider: 'claude', from: null, to: fresh.accountId, by: 'auto' }])
  assert.deepEqual(switchesOf(h).map((/** @type {any} */ entry) => [entry.by, entry.reason]), [['auto', ONLY_ACCOUNT_REASON]])
})

test('桥关着：发现、登录都不置顶，额度事件不写读数、不刷新；什么都不为 claude 写', async (t) => {
  // 只有一个登录账号：桥开着就会置顶的情形。
  const h = await harness(t, { accounts: [record(0)], bridge: false })
  await h.api.inventory()
  await drain()
  const calls = h.quotaCalls.length
  const readingsBefore = JSON.stringify(h.state.readings.get())
  await h.pool.reportRateLimit(A, event('rejected', 1, { overage: true }))
  await drain()
  assert.deepEqual(h.changes, [])
  assert.deepEqual(switchesOf(h), [])
  assert.equal(h.state.accounts.get().accounts[0].pinned, false)
  assert.equal(h.quotaCalls.length, calls)
  assert.equal(JSON.stringify(h.state.readings.get()), readingsBefore)
  // 同一个服务，桥打开之后下一次发现就置顶（每次现读开关）。
  h.flag.on = true
  await h.api.inventory()
  assert.deepEqual(h.changes, [{ provider: 'claude', from: null, to: A, by: 'auto' }])

  // 长期 token 账号的事件：不写读数。
  const token = await harness(t, { accounts: [record(1, { token: true }), record(2)], bridge: false })
  await token.pool.reportRateLimit(B, event('allowed', 0.5, { overage: false }))
  await drain()
  assert.equal(readingOf(token, B), undefined)
  token.flag.on = true
  await token.pool.reportRateLimit(B, event('allowed', 0.5))
  assert.equal(readingOf(token, B).windows[0].usedPercent, 50)

  // 还没有账号，登录成功后只有这一个：不置顶。
  const fresh = await harness(t, { bridge: false })
  const started = await fresh.api.loginStart({ provider: 'claude' })
  for (let round = 0; round < 200 && !fresh.login.started(); round += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  fresh.login.finish({ ok: true })
  assert.equal((await loginEnded(fresh.api, started.login.id)).state, 'authorized')
  assert.deepEqual(fresh.changes, [])
  assert.deepEqual(switchesOf(fresh), [])
  assert.equal(fresh.state.accounts.get().accounts.filter((/** @type {any} */ account) => account.pinned).length, 0)

  // 人取消置顶、停用、移除当前的 Claude 号：账号照改，但不为 claude 记 currentCleared（桥关着时这条路由整个不在）。
  for (const action of ['unpin', 'disable', 'remove']) {
    const off = await harness(t, { accounts: [record(0, { pinned: true }), record(1)], bridge: false })
    await off.api.accountAction(action, { provider: 'claude', accountId: A })
    assert.equal(off.state.accounts.get().currentCleared, undefined, action)
    assert.equal(off.state.accounts.get().accounts.some((/** @type {any} */ account) => account.pinned), false, action)
    await off.close()
  }
})

test('额度事件的去抖（登录账号）：每号 5 分钟至多刷新一次，rejected 当场刷新；可拨的时钟', async (t) => {
  const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1)] })
  const slot = record(0).source.slot
  await report(h, A, event('allowed', 0.2))
  assert.deepEqual(h.quotaCalls, [slot])
  h.clock.now += MINUTE
  await report(h, A, event('allowed', 0.3))
  h.clock.now = START + CLAUDE_REFRESH_DEBOUNCE_MS - 1
  await report(h, A, event('allowed_warning', 0.8))
  assert.equal(h.quotaCalls.length, 1, '5 分钟之内不再刷新')
  // 别的号各自去抖。
  await report(h, B, event('allowed', 0.1))
  assert.equal(h.quotaCalls.length, 2)
  h.clock.now = START + CLAUDE_REFRESH_DEBOUNCE_MS
  await report(h, A, event('allowed', 0.4))
  assert.equal(h.quotaCalls.length, 3, '满 5 分钟再刷新')
  h.clock.now += 1000
  await report(h, A, event('rejected', 1))
  assert.equal(h.quotaCalls.length, 4, 'rejected 当场刷新')
  h.clock.now += MINUTE
  await report(h, A, event('allowed', 0.1))
  assert.equal(h.quotaCalls.length, 4, 'rejected 刷新之后照样去抖')
  await drain()
  // 登录账号的事件不拼读数：读数只来自读额度路径，fetchedAt 是那次读的时刻。
  assert.deepEqual(readingOf(h, A).windows.map((/** @type {any} */ window) => [window.kind, window.usedPercent]), [['5h', 10]])
})

test('额度事件（长期 token 账号）：窗口转换后整份写进读数，fetchedAt 是此刻；不走读额度路径（usage 读不到它）', async (t) => {
  const h = await harness(t, { accounts: [record(0, { pinned: true, token: true })] })
  h.clock.now = START + 3 * MINUTE
  await h.pool.reportRateLimit(A, {
    status: 'allowed',
    unifiedWindows: {
      five_hour: { utilization: 0.42, resetsAt: seconds(START + 90 * MINUTE), status: 'allowed' },
      seven_day_opus: { utilization: 0.9, resetsAt: seconds(START + 3 * 24 * 60 * MINUTE), status: 'allowed_warning' },
      overage: { utilization: 0, status: 'allowed' },
    },
  })
  const stored = readingOf(h, A)
  assert.equal(stored.fetchedAt, START + 3 * MINUTE)
  assert.equal(stored.lastError, null)
  assert.deepEqual(stored.windows, [
    { kind: '5h', usedPercent: 42, resetsAt: new Date(seconds(START + 90 * MINUTE) * 1000).toISOString(), status: 'allowed' },
    { kind: 'weekly', scope: 'opus', usedPercent: 90, resetsAt: new Date(seconds(START + 3 * 24 * 60 * MINUTE) * 1000).toISOString(), status: 'allowed_warning' },
  ])
  assert.deepEqual(h.quotaCalls, [])
  // 盘点里照常显示（resetsAt 是 ISO：Date.parse 读得出，不是 NaN）。
  const shown = claudeOf(await h.api.inventory()).accounts[0]
  assert.equal(shown.state, 'available')
  assert.deepEqual(shown.windows.map((/** @type {any} */ window) => [window.kind, window.scope ?? null, window.usedPercent]), [['5h', null, 42], ['weekly', 'opus', 90]])
  // 整号额度用尽之后也不为它走读额度路径。
  const binding = await h.pool.acquire({ model: MODEL })
  await h.pool.failBeforeOutput(binding.bindingId, { code: 'ACCOUNT_QUOTA', message: '假的整号用尽', scope: 'account' })
  await h.pool.release(binding.bindingId)
  await drain()
  assert.deepEqual(h.quotaCalls, [])
})

test('额度事件（长期 token 账号）：按窗口合并，事件没提到的窗口留着、带它自己的时刻（照旧变老），过了重置时刻才去掉', async (t) => {
  const h = await harness(t, { accounts: [record(0, { pinned: true, token: true })] })
  const fableReset = new Date(seconds(START + 3 * 24 * 60 * MINUTE) * 1000).toISOString()
  // E4 的 Fable 周额度用尽的样子：5 小时 30%、Fable 周 100% rejected。
  await h.pool.reportRateLimit(A, {
    status: 'rejected', rateLimitType: 'seven_day_overage_included', resetsAt: seconds(START + 3 * 24 * 60 * MINUTE), isUsingOverage: false,
    unifiedWindows: {
      five_hour: { utilization: 0.3, resetsAt: seconds(START + 90 * MINUTE), status: 'allowed' },
      seven_day_overage_included: { utilization: 1, resetsAt: seconds(START + 3 * 24 * 60 * MINUTE), status: 'rejected' },
    },
  })
  // 两分钟后一个 Sonnet 回合：只提 five_hour 与 seven_day。
  h.clock.now = START + 2 * MINUTE
  await h.pool.reportRateLimit(A, {
    status: 'allowed', rateLimitType: 'five_hour', resetsAt: seconds(START + 90 * MINUTE),
    unifiedWindows: {
      five_hour: { utilization: 0.32, resetsAt: seconds(START + 90 * MINUTE), status: 'allowed' },
      seven_day: { utilization: 0.5, resetsAt: seconds(START + 2 * 24 * 60 * MINUTE), status: 'allowed' },
    },
  })
  const rows = () => readingOf(h, A).windows.map((/** @type {any} */ window) => [window.kind, window.scope ?? null, window.usedPercent, window.status, window.fetchedAt ?? null])
  assert.equal(readingOf(h, A).fetchedAt, START + 2 * MINUTE)
  assert.deepEqual(rows(), [['5h', null, 32, 'allowed', null], ['weekly', null, 50, 'allowed', null], ['weekly', 'fable', 100, 'rejected', START]])
  const shown = async () => claudeOf(await h.api.inventory()).accounts[0]
  const now2 = await shown()
  assert.equal(now2.windows.find((/** @type {any} */ window) => window.scope === 'fable')?.usedPercent, 100, '面板照旧显示 Fable 用尽')
  assert.equal(now2.state, 'blocked', '两分钟前的证据还算数')
  // 再过半小时：留着的 Fable 窗口按它自己的时刻算已经太旧，不再当用尽的证据（显示成用尽但没确认），别的窗口是新的。
  h.clock.now = START + 40 * MINUTE
  await h.pool.reportRateLimit(A, { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: seconds(START + 90 * MINUTE), status: 'allowed' } } })
  assert.deepEqual(rows(), [['5h', null, 40, 'allowed', null], ['weekly', null, 50, 'allowed', START + 2 * MINUTE], ['weekly', 'fable', 100, 'rejected', START]])
  assert.notEqual((await shown()).state, 'blocked')
  // 过了 Fable 窗口（与一周窗口）的重置时刻：下一个事件写入时去掉它们。
  h.clock.now = Date.parse(fableReset) + MINUTE
  await h.pool.reportRateLimit(A, { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.01, resetsAt: seconds(h.clock.now + 300 * MINUTE), status: 'allowed' } } })
  assert.deepEqual(rows().map((row) => row.slice(0, 2)), [['5h', null]])
})

test('整号额度用尽后号池请服务层刷新（登录账号）：走读额度路径，号池不等它', async (t) => {
  const h = await harness(t, { accounts: [record(0, { pinned: true })] })
  const binding = await h.pool.acquire({ model: MODEL })
  await h.pool.failAfterOutput(binding.bindingId, { code: 'ACCOUNT_QUOTA', message: '假的整号用尽', scope: 'account' })
  await h.pool.release(binding.bindingId)
  await drain()
  assert.deepEqual(h.quotaCalls, [record(0).source.slot])
  // 这次刷新也算进去抖：紧接着的事件不再刷新。
  await h.pool.reportRateLimit(A, event('allowed', 0.2))
  assert.equal(h.quotaCalls.length, 1)

  // 桥关着：号池照样请刷新，服务层不刷新、不写读数。
  const off = await harness(t, { accounts: [record(0, { pinned: true })], bridge: false })
  const readingsBefore = JSON.stringify(off.state.readings.get())
  const offBinding = await off.pool.acquire({ model: MODEL })
  await off.pool.failAfterOutput(offBinding.bindingId, { code: 'ACCOUNT_QUOTA', message: '假的整号用尽', scope: 'account' })
  await off.pool.release(offBinding.bindingId)
  await drain()
  await off.state.flush()
  assert.deepEqual(off.quotaCalls, [])
  assert.equal(JSON.stringify(off.state.readings.get()), readingsBefore)
})

test('在用超额（token 账号）：rejected 加 isUsingOverage 时窗口照实写、盘点带 usingOverage，选号不排除它、不换号，开关开、关都一样', async (t) => {
  for (const autoSwitch of [true, false]) {
    const h = await harness(t, { accounts: [record(0, { pinned: true, token: true }), record(1)], autoSwitch })
    await h.pool.reportRateLimit(A, event('rejected', 1, { overage: true }))
    assert.deepEqual(readingOf(h, A).windows.map((/** @type {any} */ window) => [window.kind, window.usedPercent, window.status]), [['5h', 100, 'rejected']])
    assert.deepEqual(readingOf(h, A).overage, { using: true, at: START, until: new Date(START + 120 * MINUTE).toISOString() })
    const shown = claudeOf(await h.api.inventory()).accounts.find((/** @type {any} */ account) => account.accountId === A)
    assert.equal(shown.state, 'blocked', '套餐窗口照实显示用尽')
    assert.equal(shown.usingOverage, true)
    assert.equal(claudeOf(await h.api.inventory()).accounts.find((/** @type {any} */ account) => account.accountId === B).usingOverage, undefined)
    const binding = await h.pool.acquire({ model: MODEL })
    assert.equal(binding.accountId, A, '开关' + (autoSwitch ? '开' : '关') + '：还落在在用超额的当前号上')
    await h.pool.release(binding.bindingId)
    assert.equal(await h.pool.current(), A)
    assert.deepEqual(h.changes, [])
    await h.close()
  }
})

test('不在用超额的 rejected（token 账号）照 B2：开着落到下一个号，关着 POOL_EXHAUSTED；超额停了（isUsingOverage false）也一样', async (t) => {
  for (const [label, events] of /** @type {Array<[string, any[]]>} */ ([
    ['没说超额', [event('rejected', 1)]],
    ['超额停了', [event('rejected', 1, { overage: true }), event('rejected', 1, { overage: false })]],
  ])) {
    for (const autoSwitch of [true, false]) {
      const h = await harness(t, { accounts: [record(0, { pinned: true, token: true }), record(1)], autoSwitch })
      for (const info of events) await h.pool.reportRateLimit(A, info)
      assert.equal(claudeOf(await h.api.inventory()).accounts.find((/** @type {any} */ account) => account.accountId === A).usingOverage, undefined, label)
      if (autoSwitch) {
        const binding = await h.pool.acquire({ model: MODEL })
        assert.equal(binding.accountId, B, label)
        await h.pool.release(binding.bindingId)
      } else {
        await assert.rejects(h.pool.acquire({ model: MODEL }), { code: 'POOL_EXHAUSTED' }, label)
      }
      // 读数不是失败：当前号不动（G6）。
      assert.equal(await h.pool.current(), A, label)
      await h.close()
    }
  }
})

test('在用超额（登录账号）：rejected 当场刷新，读额度路径整份写读数时 overage 原样带过去，选号不排除它', async (t) => {
  const exhausted = () => [{ kind: '5h', usedPercent: 100, resetsAt: new Date(START + 120 * MINUTE).toISOString() }]
  for (const autoSwitch of [true, false]) {
    const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1)], autoSwitch, quotaWindows: exhausted })
    await h.pool.reportRateLimit(A, event('rejected', 1, { overage: true }))
    await drain()
    assert.equal(h.quotaCalls.length, 1)
    assert.deepEqual(readingOf(h, A).windows, exhausted())
    assert.deepEqual(readingOf(h, A).overage, { using: true, at: START, until: new Date(START + 120 * MINUTE).toISOString() })
    assert.equal(claudeOf(await h.api.inventory()).accounts.find((/** @type {any} */ account) => account.accountId === A).usingOverage, true)
    const binding = await h.pool.acquire({ model: MODEL })
    assert.equal(binding.accountId, A, '开关' + (autoSwitch ? '开' : '关'))
    await h.pool.release(binding.bindingId)
    await h.close()
  }
})

test('在用超额只算到那个套餐窗口重置为止：之后同一个号的新鲜读数又显示用尽，就照用尽排除（关着 POOL_EXHAUSTED），盘点也不再说在用超额', async (t) => {
  const exhausted = () => [{ kind: '5h', usedPercent: 100, resetsAt: new Date(h.clock.now + 120 * MINUTE).toISOString() }]
  const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1)], autoSwitch: false, quotaWindows: () => exhausted() })
  await report(h, A, event('rejected', 1, { overage: true }))
  assert.equal(readingOf(h, A).overage.using, true)
  // 窗口重置之前（超过读数证据的 30 分钟也一样：事件只在状态变化时来）：照常在服务。
  h.clock.now = START + 90 * MINUTE
  await report(h, A, event('allowed', 0.5, { type: 'seven_day' }))
  assert.equal(readingOf(h, A).fetchedAt, START + 90 * MINUTE, '刷新过：读数是新鲜的')
  assert.equal(claudeOf(await h.api.inventory()).accounts.find((/** @type {any} */ account) => account.accountId === A).usingOverage, true)
  const serving = await h.pool.acquire({ model: MODEL })
  assert.equal(serving.accountId, A)
  await h.pool.release(serving.bindingId)
  // 八天后：那个窗口早就重置过，又用尽了；没有新的事件说在用超额。
  h.clock.now = START + 8 * 24 * 60 * MINUTE
  await report(h, A, event('allowed', 0.5, { type: 'seven_day' }))
  assert.equal(readingOf(h, A).fetchedAt, h.clock.now)
  assert.equal(claudeOf(await h.api.inventory()).accounts.find((/** @type {any} */ account) => account.accountId === A).usingOverage, undefined, '盘点不再说在用超额')
  await assert.rejects(h.pool.acquire({ model: MODEL }), { code: 'POOL_EXHAUSTED' })
})

test('在用超额的事件没带重置时刻：只在读数证据的时限（30 分钟）内算数', async (t) => {
  const exhausted = () => [{ kind: '5h', usedPercent: 100, resetsAt: new Date(h.clock.now + 120 * MINUTE).toISOString() }]
  const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1)], autoSwitch: false, quotaWindows: () => exhausted() })
  const { resetsAt: _drop, ...noReset } = event('rejected', 1, { overage: true })
  await report(h, A, noReset)
  const binding = await h.pool.acquire({ model: MODEL })
  assert.equal(binding.accountId, A)
  await h.pool.release(binding.bindingId)
  h.clock.now = START + 31 * MINUTE
  await report(h, A, event('rejected', 1))
  assert.equal(claudeOf(await h.api.inventory()).accounts.find((/** @type {any} */ account) => account.accountId === A).usingOverage, undefined)
  await assert.rejects(h.pool.acquire({ model: MODEL }), { code: 'POOL_EXHAUSTED' })
})

test('开关开、整号额度用尽时不换到已知登录失效的号：落到下一个能用的号并设为当前；当前号自己登录失效时照样先用它（G3：登录失效不换号）', async (t) => {
  const C = ids[2]
  const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1), record(2)], autoSwitch: true })
  await h.pool.reportAuthLost(B, '假的：登录过期')
  const before = await h.pool.acquire({ model: MODEL })
  assert.equal(before.accountId, A)
  const outcome = await h.pool.failBeforeOutput(before.bindingId, { code: 'ACCOUNT_QUOTA', message: '假的整号用尽', scope: 'account', retryAfterMs: 30 * MINUTE })
  await h.pool.release(before.bindingId)
  assert.deepEqual(outcome, { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: C })
  assert.equal(await h.pool.current(), C)
  await h.close()

  // 出内容之后的整号用尽：外层改当前号时同样跳过登录失效的号。
  const g = await harness(t, { accounts: [record(0, { pinned: true }), record(1), record(2)], autoSwitch: true })
  await g.pool.reportAuthLost(B, '假的：登录过期')
  const after = await g.pool.acquire({ model: MODEL })
  await g.pool.commit(after.bindingId)
  await g.pool.failAfterOutput(after.bindingId, { code: 'ACCOUNT_QUOTA', message: '假的整号用尽', scope: 'account', retryAfterMs: 30 * MINUTE })
  await g.pool.release(after.bindingId)
  assert.equal(await g.pool.current(), C)
  await g.close()

  // 当前号自己被标了登录失效：开关开也照样用它（让它自己报登录失效），不因此换号。
  const k = await harness(t, { accounts: [record(0, { pinned: true }), record(1)], autoSwitch: true })
  await k.pool.reportAuthLost(A, '假的：登录过期')
  const own = await k.pool.acquire({ model: MODEL })
  assert.equal(own.accountId, A)
  await k.pool.release(own.bindingId)
})

test('自动切换开关只有一个来源：里面那一层（落到下一个号）与外面那一层（改当前号）跟着同一个设置走，出内容前后、开关两种都对', async (t) => {
  for (const autoSwitch of [true, false]) {
    const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1)], autoSwitch })
    const before = await h.pool.acquire({ model: MODEL })
    const outcome = await h.pool.failBeforeOutput(before.bindingId, { code: 'ACCOUNT_QUOTA', message: '假的整号用尽', scope: 'account', retryAfterMs: 30 * MINUTE })
    await h.pool.release(before.bindingId)
    assert.equal(outcome.action, autoSwitch ? 'switch' : 'throw', '出内容前')
    assert.equal(await h.pool.current(), autoSwitch ? B : A, '出内容前')
    await h.close()

    const g = await harness(t, { accounts: [record(0, { pinned: true }), record(1)], autoSwitch })
    const after = await g.pool.acquire({ model: MODEL })
    await g.pool.commit(after.bindingId)
    await g.pool.failAfterOutput(after.bindingId, { code: 'ACCOUNT_QUOTA', message: '假的整号用尽', scope: 'account', retryAfterMs: 30 * MINUTE })
    await g.pool.release(after.bindingId)
    assert.equal(await g.pool.current(), autoSwitch ? B : A, '出内容后')
    await g.close()
  }
  // 面板改开关，号池跟着变（每次现读）。
  const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1)], autoSwitch: false })
  await h.api.setAutoSwitch({ provider: 'claude', enabled: true })
  const binding = await h.pool.acquire({ model: MODEL })
  assert.equal((await h.pool.failBeforeOutput(binding.bindingId, { code: 'ACCOUNT_QUOTA', message: '假的整号用尽', scope: 'account' })).action, 'switch')
  await h.pool.release(binding.bindingId)
  assert.equal(await h.pool.current(), B)
})

test('setPolicy 改 allowlist 时通知 claude（只改 limits 不通知）；号池随即按新的 allowlist 列模型', async (t) => {
  const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1)] })
  await h.api.setPolicy({ limits: {} })
  assert.ok(!h.notified.includes('claude'))
  assert.deepEqual(await h.pool.usableModels([MODEL]), [MODEL])
  await h.api.setPolicy({ allowlist: { [MODEL]: [B] } })
  assert.deepEqual(h.notified.filter((provider) => provider === 'claude'), ['claude'])
  assert.deepEqual(await h.pool.usableModels([MODEL]), [])
  assert.deepEqual(h.changes, [])
})

test('bridge.catalog（G13）：启用的 claude 账号各自最近读到的目录的并集，停用账号的不算；一个都没读到时现读一次；读不到就抛', async (t) => {
  const entry = (/** @type {string} */ id) => ({ id, label: id, resolved: 'claude-' + id + '-5-5' })
  const catalogs = { [record(0).source.slot]: [entry('sonnet')], [record(1).source.slot]: [entry('opus')], [record(2).source.slot]: [entry('haiku')] }
  /** @type {string[]} */
  const reads = []
  const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1), record(2)], catalogs, models: async (slot) => { reads.push(slot); return [entry('fable')] } })
  for (const id of ids) await report(h, id, event('allowed', 0.1))
  assert.equal(h.quotaCalls.length, 3)
  assert.deepEqual(await h.service.bridge.catalog(), [entry('sonnet'), entry('opus'), entry('haiku')])
  await h.api.accountAction('disable', { provider: 'claude', accountId: ids[2] })
  assert.deepEqual(await h.service.bridge.catalog(), [entry('sonnet'), entry('opus')], '停用账号的目录不算')
  assert.deepEqual(reads, [], '有读到的目录就不现读')

  // 一个都还没读到：照 models() 的读法现读一次（第一个启用的账号）。
  const fresh = await harness(t, { accounts: [record(0, { pinned: true })], models: async (slot) => { reads.push(slot); return [entry('fable')] } })
  assert.deepEqual(await fresh.service.bridge.catalog(), [entry('fable')])
  assert.deepEqual(reads, [record(0).source.slot])
  // 读不到：抛（桥不列模型）。
  const failing = await harness(t, { accounts: [record(0, { pinned: true })], models: async () => { throw new Error('读不到（编的）') } })
  await assert.rejects(failing.service.bridge.catalog(), /读不到（编的）/)
})

test('bridge.catalog：现读失败之后在目录缓存的时限内不再现读（resolveModel 每一步都调它）；同时来的几次只读一次；过了时限再读', async (t) => {
  const entry = (/** @type {string} */ id) => ({ id, label: id, resolved: 'claude-' + id + '-5-5' })
  let calls = 0
  let fail = true
  /** @type {() => void} */
  let finish = () => {}
  const h = await harness(t, {
    accounts: [record(0, { pinned: true })],
    models: async () => {
      calls += 1
      await new Promise((resolve) => { finish = () => resolve(undefined) })
      if (fail) throw new Error('读不到（编的）')
      return [entry('fable')]
    },
  })
  const first = h.service.bridge.catalog()
  const second = h.service.bridge.catalog()
  await drain()
  finish()
  await assert.rejects(first, /读不到（编的）/)
  await assert.rejects(second, /读不到（编的）/)
  assert.equal(calls, 1, '同时来的只读一次')
  await assert.rejects(h.service.bridge.catalog(), /读不到（编的）/)
  assert.equal(calls, 1, '时限内不再现读')
  h.clock.now += normalizeConfig({}).value.catalogTtlMs + 1
  fail = false
  const again = h.service.bridge.catalog()
  await drain()
  finish()
  assert.deepEqual(await again, [entry('fable')])
  assert.equal(calls, 2)
})

test('对不上任何模型的分项窗口（别的产品面 Cowork、没有标签的分项周额度、unknown 一类）打满时不挡 forge-claude；不分项的周额度打满也不挡（主人 12-11），5 小时打满照旧挡', async (t) => {
  const resetsAt = new Date(START + 120 * MINUTE).toISOString()
  const entry = (/** @type {string} */ id) => ({ id, label: id, resolved: 'claude-' + id + '-4-6' })
  const catalogs = { [record(0).source.slot]: [entry('sonnet'), entry('opus'), entry('fable')] }
  let windows = [
    { kind: '5h', usedPercent: 10, resetsAt }, { kind: 'weekly', usedPercent: 20, resetsAt },
    { kind: 'weekly', scope: 'cowork', usedPercent: 100, resetsAt }, { kind: 'weekly', scope: 'weekly_scoped', usedPercent: 100, resetsAt },
    { kind: 'unknown', scope: 'monthly_spend', usedPercent: 100, resetsAt },
  ]
  const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1)], autoSwitch: false, catalogs, quotaWindows: () => windows })
  await report(h, A, event('allowed', 0.1))
  assert.equal(readingOf(h, A).windows.length, 5)
  const binding = await h.pool.acquire({ model: MODEL })
  assert.equal(binding.accountId, A)
  await h.pool.release(binding.bindingId)
  windows = [windows[0], { kind: 'weekly', usedPercent: 100, resetsAt }, ...windows.slice(2)]
  h.clock.now += 6 * MINUTE
  await report(h, A, event('allowed', 0.1))
  assert.equal(readingOf(h, A).fetchedAt, h.clock.now)
  const weekly = await h.pool.acquire({ model: MODEL })
  assert.equal(weekly.accountId, A, '不分项的周额度读数打满不凭读数排除')
  await h.pool.release(weekly.bindingId)
  windows = [{ kind: '5h', usedPercent: 100, resetsAt }, ...windows.slice(1)]
  h.clock.now += 6 * MINUTE
  await report(h, A, event('allowed', 0.1))
  assert.equal(readingOf(h, A).fetchedAt, h.clock.now)
  await assert.rejects(h.pool.acquire({ model: MODEL }), { code: 'POOL_EXHAUSTED' })
})

test('主人 12-11「除了周额度，5小时排除就排除吧」：当前登录号的新鲜读数里周额度用尽（100% 或 rejected、不分项或分到这个模型）不排除它；开关关照常发出，开关开留在当前号、当前号不动', async (t) => {
  const resetsAt = new Date(START + 3 * 24 * 60 * MINUTE).toISOString()
  // 目录里 MODEL 自己的 id 带族名 sonnet：分项窗口 weekly@sonnet 推导成只约束 MODEL（derivedLimits）。
  const catalogs = { [record(0).source.slot]: [{ id: MODEL, label: 'Sonnet', resolved: MODEL }, { id: 'opus', label: 'Opus', resolved: 'claude-opus-4-6' }] }
  for (const [label, full] of /** @type {Array<[string, any]>} */ ([
    ['不分项的周额度 100%', { kind: 'weekly', usedPercent: 100, resetsAt }],
    ['不分项的周额度 rejected', { kind: 'weekly', usedPercent: 98, resetsAt, status: 'rejected' }],
    ['分到这个模型的周额度 100%', { kind: 'weekly', scope: 'sonnet', usedPercent: 100, resetsAt }],
  ])) {
    for (const autoSwitch of [false, true]) {
      const name = label + '，开关' + (autoSwitch ? '开' : '关')
      const windows = () => [{ kind: '5h', usedPercent: 20, resetsAt: new Date(START + 120 * MINUTE).toISOString() }, full]
      const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1)], autoSwitch, catalogs, quotaWindows: windows })
      await report(h, A, event('allowed', 0.2, { type: 'seven_day' }))
      assert.equal(readingOf(h, A).fetchedAt, START, name + '：读数是新鲜的')
      assert.equal(readingOf(h, A).windows.length, 2, name)
      const binding = await h.pool.acquire({ model: MODEL })
      assert.equal(binding.accountId, A, name)
      await h.pool.release(binding.bindingId)
      assert.equal(await h.pool.current(), A, name)
      assert.deepEqual(h.changes, [], name)
      await h.close()
    }
  }
})

test('主人 12-11：新鲜读数里 5 小时窗口用尽照旧排除（开关关 POOL_EXHAUSTED，开关开落到下一个号、当前号不动）', async (t) => {
  const windows = () => [
    { kind: '5h', usedPercent: 100, resetsAt: new Date(START + 120 * MINUTE).toISOString() },
    { kind: 'weekly', usedPercent: 30, resetsAt: new Date(START + 3 * 24 * 60 * MINUTE).toISOString() },
  ]
  for (const autoSwitch of [false, true]) {
    const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1)], autoSwitch, quotaWindows: windows })
    await report(h, A, event('allowed', 0.2))
    assert.equal(readingOf(h, A).fetchedAt, START)
    if (autoSwitch) {
      const binding = await h.pool.acquire({ model: MODEL })
      assert.equal(binding.accountId, B)
      await h.pool.release(binding.bindingId)
    } else {
      await assert.rejects(h.pool.acquire({ model: MODEL }), { code: 'POOL_EXHAUSTED' })
    }
    assert.equal(await h.pool.current(), A)
    await h.close()
  }
})

test('主人 12-11：周额度上明确的整号额度错误照旧记冷却管住这个号（开关关：之后 POOL_EXHAUSTED；开关开：换号并设为当前），读数里的周额度用尽不改变这一点', async (t) => {
  const resetsAt = new Date(START + 3 * 24 * 60 * MINUTE).toISOString()
  const windows = () => [{ kind: '5h', usedPercent: 20, resetsAt: new Date(START + 120 * MINUTE).toISOString() }, { kind: 'weekly', usedPercent: 100, resetsAt, status: 'rejected' }]
  const quota = { code: 'ACCOUNT_QUOTA', message: '假的整号周额度用尽', scope: /** @type {const} */ ('account'), retryAfterMs: 3 * 24 * 60 * MINUTE }
  for (const autoSwitch of [false, true]) {
    const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1)], autoSwitch, quotaWindows: windows })
    const binding = await h.pool.acquire({ model: MODEL })
    assert.equal(binding.accountId, A)
    await h.pool.reportRateLimit(A, event('rejected', 1, { type: 'seven_day' }))
    const outcome = await h.pool.failBeforeOutput(binding.bindingId, quota)
    await h.pool.release(binding.bindingId)
    await drain()
    await h.state.flush()
    assert.equal(readingOf(h, A).windows.find((/** @type {any} */ window) => window.kind === 'weekly').usedPercent, 100, '读数照实记下周额度用尽')
    if (autoSwitch) {
      assert.deepEqual(outcome, { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: B })
      assert.equal(await h.pool.current(), B)
      const next = await h.pool.acquire({ model: MODEL })
      assert.equal(next.accountId, B)
      await h.pool.release(next.bindingId)
    } else {
      assert.equal(outcome.action, 'throw')
      assert.equal(await h.pool.current(), A)
      await assert.rejects(h.pool.acquire({ model: MODEL }), { code: 'POOL_EXHAUSTED' }, '冷却管着这个号')
    }
    await h.close()
  }
})

test('桥标出的登录失效不因一次读额度成功就抹掉：盘点照旧要重新登录、整号用尽时不换到它；这个号上桥出过内容、或重新登录过才算好了', async (t) => {
  const C = ids[2]
  const quota = { code: 'ACCOUNT_QUOTA', message: '假的整号用尽', scope: /** @type {const} */ ('account'), retryAfterMs: 30 * MINUTE }
  const needsLogin = async (/** @type {any} */ h, /** @type {string} */ id) => claudeOf(await h.api.inventory()).accounts.find((/** @type {any} */ account) => account.accountId === id).needsLogin
  const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1), record(2)], autoSwitch: true })
  await h.pool.reportAuthLost(B, '假的：组织不允许')
  h.clock.now += MINUTE
  await report(h, B, event('allowed', 0.1))
  assert.equal(readingOf(h, B).fetchedAt, h.clock.now, '读额度成功了')
  assert.equal(await needsLogin(h, B), true, '盘点照旧要重新登录')
  const before = await h.pool.acquire({ model: MODEL })
  const outcome = await h.pool.failBeforeOutput(before.bindingId, quota)
  await h.pool.release(before.bindingId)
  assert.deepEqual(outcome, { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: C }, '不换到登录失效的号')
  await h.close()

  // 人把它设为当前、桥在它上面出了内容：好了。
  const g = await harness(t, { accounts: [record(0), record(1, { pinned: true }), record(2)], autoSwitch: true })
  await g.pool.reportAuthLost(B, '假的：组织不允许')
  g.clock.now += MINUTE
  await report(g, B, event('allowed', 0.1))
  assert.equal(await needsLogin(g, B), true)
  const served = await g.pool.acquire({ model: MODEL })
  assert.equal(served.accountId, B)
  await g.pool.commit(served.bindingId)
  await g.pool.release(served.bindingId)
  await drain()
  assert.equal(await needsLogin(g, B), false, '出过内容就好了')
  await g.close()

  // 重新登录过：好了（登录账号的身份照槽目录记，同发现时的写法）。
  const identity = 'slot:' + record(1).source.slot
  const slotted = { ...record(1), identity, accountId: accountIdFor('claude', identity) }
  const k = await harness(t, { accounts: [record(0, { pinned: true }), slotted, record(2)], autoSwitch: true })
  await k.pool.reportAuthLost(slotted.accountId, '假的：组织不允许')
  k.clock.now += MINUTE
  await report(k, slotted.accountId, event('allowed', 0.1))
  assert.equal(await needsLogin(k, slotted.accountId), true)
  const started = await k.api.accountAction('relogin', { provider: 'claude', accountId: slotted.accountId })
  for (let round = 0; round < 200 && !k.login.started(); round += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  k.login.finish({ ok: true })
  assert.equal((await loginEnded(k.api, started.login.id)).state, 'authorized')
  assert.equal(await needsLogin(k, slotted.accountId), false, '重新登录过就好了')
  assert.equal(k.state.accounts.get().accounts.filter((/** @type {any} */ account) => account.provider === 'claude').length, 3, '重新登录的是原来那个号')
})

test('panel.servingSessions()：只交注入的读取函数给的本进程桥的行（kind bridge），带 scope this-process；不给就是空表', async (t) => {
  const row = { sessionId: 's-1', route: 'forge-claude', provider: 'claude', pool: null, model: MODEL, accountId: A, kind: 'bridge', state: 'streaming', since: START }
  const rows = [row, { ...row, sessionId: 's-2', kind: 'request' }, null, { ...row, sessionId: 's-3', state: 'idle', lastRebuild: { reason: 'account-changed', at: START } }]
  const h = await harness(t, { serving: () => rows })
  const result = h.service.panel.servingSessions()
  assert.deepEqual(result, { scope: 'this-process', sessions: [row, rows[3]] })
  // 交出去的是副本：改它不动此刻表。
  result.sessions[0].state = 'idle'
  assert.equal(row.state, 'streaming')
  const bare = await harness(t)
  assert.deepEqual(bare.service.panel.servingSessions(), { scope: 'this-process', sessions: [] })
  // C1：给了孤儿防护的读取函数（桥开着）就带上它的状态；不可用时另带原因，不装作有。
  let guard = /** @type {{ state: 'idle' | 'active' | 'unavailable', reason?: string }} */ ({ state: 'active' })
  const guarded = await harness(t, { serving: () => [row], orphanGuard: () => guard })
  assert.deepEqual(guarded.service.panel.servingSessions(), { scope: 'this-process', sessions: [row], orphanGuard: 'active' })
  guard = { state: 'unavailable', reason: '起不来看守进程：EACCES' }
  assert.deepEqual(guarded.service.panel.servingSessions(), { scope: 'this-process', sessions: [row], orphanGuard: 'unavailable', orphanGuardReason: '起不来看守进程：EACCES' })
})

test('GET /bridge/sessions：回 { scope: this-process, sessions }，行照 ServingRow 原样交出、一行不漏，不缓存；没有会话是空表（200，不是错误）', async (t) => {
  const row = { sessionId: 's-1', route: 'forge-claude', provider: 'claude', pool: null, model: MODEL, accountId: A, kind: 'bridge', state: 'streaming', since: START }
  const second = { ...row, sessionId: 's-2', accountId: B, state: 'suspended', since: START + 1 }
  const third = { ...row, sessionId: 's-3', state: 'idle', lastRebuild: { reason: 'account-changed', at: START + 2 } }
  const rows = [row, second, third]
  /** @param {any} h */
  const get = async (h) => {
    const table = routeTable(h.api, h.service.panel)
    const routes = table.filter((entry) => entry.path === '/bridge/sessions')
    assert.deepEqual(routes.map((entry) => entry.method), ['GET'], '只有一条，只认 GET')
    const response = await toFetchHandler(routes[0], { warn: () => {} })(new Request('http://127.0.0.1' + BASE + '/bridge/sessions'))
    return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') }
  }
  const h = await harness(t, { serving: () => rows })
  assert.deepEqual(await get(h), { status: 200, body: { scope: 'this-process', sessions: [row, second, third] }, cache: 'no-store' })
  // 进程内服务里没有这个方法：只经面板路由。
  assert.ok(!API_METHODS.includes('servingSessions'))
  assert.equal(/** @type {any} */ (h.api).servingSessions, undefined)
  // 桥关着（插件入口给的读取函数回空表）与没给读取函数：都是空表，不是错误。
  const off = await harness(t, { serving: () => [] })
  assert.deepEqual(await get(off), { status: 200, body: { scope: 'this-process', sessions: [] }, cache: 'no-store' })
  const bare = await harness(t)
  assert.deepEqual(await get(bare), { status: 200, body: { scope: 'this-process', sessions: [] }, cache: 'no-store' })
})

test('绑定之后人停用了 B：出内容前整号用尽不换到 B（落到下一个能用的号，没有就照实失败），launch 也不肯在停用的号上起', async (t) => {
  const C = ids[2]
  const quota = { code: 'ACCOUNT_QUOTA', message: '假的整号用尽', scope: /** @type {const} */ ('account'), retryAfterMs: 30 * MINUTE }
  const h = await harness(t, { accounts: [record(0, { pinned: true }), record(1), record(2)], autoSwitch: true })
  const binding = await h.pool.acquire({ model: MODEL })
  assert.equal(binding.accountId, A)
  await h.api.accountAction('disable', { provider: 'claude', accountId: B })
  const outcome = await h.pool.failBeforeOutput(binding.bindingId, quota)
  await h.pool.release(binding.bindingId)
  assert.deepEqual(outcome, { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: C }, '不换到刚停用的号')
  assert.equal(await h.pool.current(), C)
  await assert.rejects(h.pool.launch(B), (/** @type {any} */ error) => error.details?.accountId === B, '停用的号不起进程')
  await h.close()

  // 只剩停用的那个号：照实失败，当前号不动。
  const g = await harness(t, { accounts: [record(0, { pinned: true }), record(1)], autoSwitch: true })
  const only = await g.pool.acquire({ model: MODEL })
  await g.api.accountAction('disable', { provider: 'claude', accountId: B })
  const failed = await g.pool.failBeforeOutput(only.bindingId, quota)
  await g.pool.release(only.bindingId)
  assert.equal(failed.action, 'throw')
  assert.equal(failed.code, 'QUOTA_EXCEEDED')
  assert.equal(await g.pool.current(), A)
  await g.close()

  // 绑定之后移除了 B：一样不换到它。
  const k = await harness(t, { accounts: [record(0, { pinned: true }), record(1), record(2)], autoSwitch: true })
  const bound = await k.pool.acquire({ model: MODEL })
  await k.api.accountAction('remove', { provider: 'claude', accountId: B })
  const moved = await k.pool.failBeforeOutput(bound.bindingId, quota)
  await k.pool.release(bound.bindingId)
  assert.deepEqual(moved, { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: C }, '不换到刚移除的号')
})

test('长期 token 账号在 DSH 凭据库里已经没有令牌：整号用尽时不换到它、也不把它设为当前（出内容前后都一样）；当前号自己没有令牌照样先用它', async (t) => {
  const C = ids[2]
  const quota = { code: 'ACCOUNT_QUOTA', message: '假的整号用尽', scope: /** @type {const} */ ('account'), retryAfterMs: 30 * MINUTE }
  const tokenless = (/** @type {number} */ index, /** @type {{ pinned?: boolean }} */ options = {}) => {
    const base = record(index, { ...options, token: true })
    return { ...base, source: { ...base.source, tokenRef: 'FAKE_CLAUDE_TOKEN_REF_GONE' } }
  }
  const h = await harness(t, { accounts: [record(0, { pinned: true }), tokenless(1), record(2)], autoSwitch: true })
  await assert.rejects(h.pool.resolveToken(B), { code: 'MISSING_CREDENTIAL' })
  const before = await h.pool.acquire({ model: MODEL })
  const outcome = await h.pool.failBeforeOutput(before.bindingId, quota)
  await h.pool.release(before.bindingId)
  assert.deepEqual(outcome, { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: C }, '不换到没有令牌的号')
  assert.equal(await h.pool.current(), C)
  await h.close()

  const g = await harness(t, { accounts: [record(0, { pinned: true }), tokenless(1), record(2)], autoSwitch: true })
  const after = await g.pool.acquire({ model: MODEL })
  await g.pool.commit(after.bindingId)
  await g.pool.failAfterOutput(after.bindingId, quota)
  await g.pool.release(after.bindingId)
  assert.equal(await g.pool.current(), C, '出内容之后另算的下一个号也跳过它')
  await g.close()

  // 有令牌的 token 账号照常是换号的目标。
  const m = await harness(t, { accounts: [record(0, { pinned: true }), record(1, { token: true }), record(2)], autoSwitch: true })
  const ok = await m.pool.acquire({ model: MODEL })
  assert.deepEqual(await m.pool.failBeforeOutput(ok.bindingId, quota), { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: B })
  await m.pool.release(ok.bindingId)
  await m.close()

  // 当前号自己没有令牌：照样先用它（让它自己报 MISSING_CREDENTIAL），不因此换号。
  const k = await harness(t, { accounts: [tokenless(0, { pinned: true }), record(1)], autoSwitch: true })
  const own = await k.pool.acquire({ model: MODEL })
  assert.equal(own.accountId, A)
  await k.pool.release(own.bindingId)
})
