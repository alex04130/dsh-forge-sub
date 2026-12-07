// @ts-check
// RuntimePool 的契约（types/runtime-pool.d.ts；claude-bridge 方案 3.4）：真的（host/runtime-pool.js 的 SlotRuntimePool 外面包
// host/runtime-switch.js 的 RuntimeAutoSwitch）与假的（tests/fakes/memory-runtime-pool.js 的 MemoryRuntimePool）跑同一组断言。
// 只测接口上看得到的：选哪个号、令牌每次现取且哪里都不出现、失败怎么处置、当前号什么时候变、变了怎样告诉桥。
// 换号只因明确的额度用尽（主人 2026-12-05）：整号用尽在开着时换号并改当前号（几个绑定同时撞上只改一次），分模型用尽只挡这个模型、不动当前号；
// 限流、上游忙、登录失效、服务端、断流、拒答、上下文超长、认不出的都不冷却、不换号、不动当前号；关着时额度用尽也照实失败。
// 被测的一方由 make 搭好：几个号（登记的先后就是 ids 的先后）、哪几个是长期 token 账号、哪一个是当前、这家开没开自动切换，时钟固定不走。
import { test } from 'node:test'
import assert from 'node:assert/strict'

/** @import { RuntimePool, CurrentChange } from '../../types/runtime-pool.js' */

/**
 * @typedef {{ accounts: number, tokens?: number[], current?: number | null, autoSwitch: boolean, disabled?: number[] }} RuntimePoolSetup
 *   accounts：几个号；tokens：哪几个是长期 token 账号（其余是登录账号）；current：第几个是当前（null 或不给是没有当前）；disabled：停用的几个。
 * @typedef {{
 *   pool: RuntimePool,
 *   ids: string[],
 *   tokens: Array<string | null>,
 *   setToken: (accountId: string, value: string | null) => Promise<void>,
 *   now: number,
 * }} RuntimePoolUnderTest  ids：每个号的账号 id；tokens：长期 token 账号的令牌（编的；登录账号是 null）；setToken：在凭据那一边换掉或删掉令牌；now：固定的时钟。
 * @typedef {(t: import('node:test').TestContext, setup: RuntimePoolSetup) => Promise<RuntimePoolUnderTest>} MakeRuntimePool
 */

const MINUTE = 60_000
const MODEL = 'claude-sonnet-4-6'
const OTHER_MODEL = 'claude-opus-4-6'
/** 不是额度的失败：都不冷却、不换号、不动当前号（3.4 表）。 */
export const NON_QUOTA_CODES = Object.freeze(['RATE_LIMIT', 'SERVER', 'TRANSPORT', 'TIMEOUT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'CONTENT_REFUSED', 'CONTEXT_WINDOW_EXCEEDED', 'ACCOUNT_SIGN_IN_REQUIRED', 'UNKNOWN'])
/** @param {string} code @param {'account' | 'model' | null} scope @param {number} [retryAfterMs] */
const failure = (code, scope, retryAfterMs) => ({ code, message: '契约：' + code, scope, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) })
/** 一次调用的失败（没失败是 null）。 @param {Promise<unknown>} pending @returns {Promise<any>} */
const rejection = (pending) => pending.then(() => null, (/** @type {unknown} */ error) => error)
/** 记下当前号的每一次变化。 @param {RuntimePool} pool */
function changes(pool) {
  /** @type {CurrentChange[]} */
  const seen = []
  const off = pool.onCurrentChanged((change) => { seen.push(change) })
  return { seen, off }
}

/**
 * 对一种实现跑整组契约。
 * @param {string} name 实现的名字（进测试名）
 * @param {MakeRuntimePool} make
 */
export function run(name, make) {
  test(name + '：accounts 列出号（登记的先后、启停、当前、登录方式），current 回当前号；都不含令牌', async (t) => {
    const h = await make(t, { accounts: 3, tokens: [1], current: 1, autoSwitch: true, disabled: [2] })
    const accounts = await h.pool.accounts()
    assert.deepEqual(accounts.map((entry) => [entry.accountId, entry.enabled, entry.current, entry.auth]), [[h.ids[0], true, false, 'login'], [h.ids[1], true, true, 'token'], [h.ids[2], false, false, 'login']])
    for (const entry of accounts) assert.equal(typeof entry.label, 'string')
    assert.equal(await h.pool.current(), h.ids[1])
    for (const token of h.tokens) if (token !== null) assert.ok(!JSON.stringify(accounts).includes(token))
    const none = await make(t, { accounts: 2, current: null, autoSwitch: true })
    assert.equal(await none.pool.current(), null)
  })

  test(name + '：acquire 落在当前号上；没有当前号（没设，或设的那个停用了）→ POOL_EXHAUSTED（NO_CURRENT_ACCOUNT），开关两种情形都不挑一个来用', async (t) => {
    const pinned = await make(t, { accounts: 2, current: 1, autoSwitch: true })
    const first = await pinned.pool.acquire({ model: MODEL })
    assert.equal(first.accountId, pinned.ids[1])
    const second = await pinned.pool.acquire({ model: OTHER_MODEL, purpose: 'compaction' })
    assert.notEqual(second.bindingId, first.bindingId)
    assert.equal(second.accountId, pinned.ids[1])
    for (const autoSwitch of [true, false]) {
      for (const setup of [{ accounts: 2, current: null, autoSwitch }, { accounts: 2, current: 0, autoSwitch, disabled: [0] }]) {
        const label = JSON.stringify(setup)
        const none = await make(t, setup)
        const error = await rejection(none.pool.acquire({ model: MODEL }))
        assert.equal(error?.code, 'POOL_EXHAUSTED', label)
        assert.equal(error.details?.reason, 'NO_CURRENT_ACCOUNT', label)
        assert.deepEqual(error.details?.cooling, [], label)
      }
    }
  })

  test(name + '：launch 只回槽目录与登录方式，不回令牌也不回引用名', async (t) => {
    const h = await make(t, { accounts: 2, tokens: [1], current: 0, autoSwitch: false })
    for (const [index, accountId] of h.ids.entries()) {
      const launch = await h.pool.launch(accountId)
      assert.deepEqual(Object.keys(launch).sort(), ['auth', 'configDir'])
      assert.equal(typeof launch.configDir, 'string')
      assert.notEqual(launch.configDir, '')
      assert.equal(launch.auth, index === 1 ? 'token' : 'login')
      for (const token of h.tokens) if (token !== null) assert.ok(!JSON.stringify(launch).includes(token))
    }
  })

  test(name + '：resolveToken 每次现取（换了值下一次就是新值）；取不到给 MISSING_CREDENTIAL，错误里没有令牌', async (t) => {
    const h = await make(t, { accounts: 2, tokens: [0], current: 0, autoSwitch: false })
    const old = /** @type {string} */ (h.tokens[0])
    assert.equal(await h.pool.resolveToken(h.ids[0]), old)
    const fresh = 'sk-ant-oat01-FAKE-contract-new-0000000000'
    await h.setToken(h.ids[0], fresh)
    assert.equal(await h.pool.resolveToken(h.ids[0]), fresh)
    await h.setToken(h.ids[0], null)
    const error = await rejection(h.pool.resolveToken(h.ids[0]))
    assert.equal(error?.code, 'MISSING_CREDENTIAL')
    const text = JSON.stringify({ message: error.message, details: error.details ?? null })
    for (const value of [old, fresh]) assert.ok(!text.includes(value), text)
  })

  test(name + '：不是额度的失败（' + NON_QUOTA_CODES.join('、') + '）都照实失败：不冷却、不换号、不动当前号，开着自动切换也一样', async (t) => {
    for (const code of NON_QUOTA_CODES) {
      const h = await make(t, { accounts: 2, current: 0, autoSwitch: true })
      const watch = changes(h.pool)
      const binding = await h.pool.acquire({ model: MODEL })
      const outcome = await h.pool.failBeforeOutput(binding.bindingId, failure(code, null, 30 * MINUTE))
      assert.equal(outcome.action, 'throw', code)
      // 交回原码（3.4 表「交给 DSH」一栏），不交归一后的：ACCOUNT_SIGN_IN_REQUIRED 不变成 AUTH，STREAM_CLOSED 不变成 TRANSPORT。
      assert.equal(outcome.code, code, code)
      await h.pool.release(binding.bindingId)
      assert.equal(await h.pool.current(), h.ids[0], code)
      assert.equal((await h.pool.acquire({ model: MODEL })).accountId, h.ids[0], code + '：下一次还落在当前号上')
      const after = await h.pool.acquire({ model: MODEL })
      await h.pool.failAfterOutput(after.bindingId, failure(code, null, 30 * MINUTE))
      await h.pool.release(after.bindingId)
      assert.equal((await h.pool.acquire({ model: MODEL })).accountId, h.ids[0], code + '：出内容之后的也不冷却')
      assert.deepEqual(watch.seen, [], code)
      watch.off()
    }
  })

  test(name + '：登录失效（reportAuthLost）不冷却、不换号、不动当前号', async (t) => {
    const h = await make(t, { accounts: 2, current: 0, autoSwitch: true })
    const watch = changes(h.pool)
    await h.pool.reportAuthLost(h.ids[0], '契约：登录失效')
    assert.equal(await h.pool.current(), h.ids[0])
    assert.equal((await h.pool.acquire({ model: MODEL })).accountId, h.ids[0])
    assert.deepEqual(watch.seen, [])
  })

  test(name + '：整号额度用尽、开着自动切换：这一次 switch 到下一个号，当前号改过去（一条 by auto 的变化），之后的请求落在新当前号上', async (t) => {
    const h = await make(t, { accounts: 3, current: 0, autoSwitch: true })
    const watch = changes(h.pool)
    const binding = await h.pool.acquire({ model: MODEL })
    const outcome = await h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 'account', 30 * MINUTE))
    assert.deepEqual(outcome, { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: h.ids[1] })
    await h.pool.release(binding.bindingId)
    assert.equal(await h.pool.current(), h.ids[1])
    assert.deepEqual(watch.seen, [{ provider: 'claude', from: h.ids[0], to: h.ids[1], by: 'auto' }])
    assert.equal((await h.pool.acquire({ model: OTHER_MODEL })).accountId, h.ids[1], '整号冷却挡住所有模型')
  })

  test(name + '：几个绑定同时撞上整号用尽：各自 switch，当前号只改一次', async (t) => {
    const h = await make(t, { accounts: 3, current: 0, autoSwitch: true })
    const watch = changes(h.pool)
    const bindings = await Promise.all(Array.from({ length: 4 }, () => h.pool.acquire({ model: MODEL })))
    const outcomes = await Promise.all(bindings.map((binding) => h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 'account', 30 * MINUTE))))
    for (const outcome of outcomes) assert.equal(outcome.action, 'switch')
    assert.equal(watch.seen.length, 1, JSON.stringify(watch.seen))
    assert.deepEqual(watch.seen[0], { provider: 'claude', from: h.ids[0], to: h.ids[1], by: 'auto' })
    assert.equal(await h.pool.current(), h.ids[1])
  })

  test(name + '：额度用尽、关着自动切换：照实失败并带回恢复时刻，当前号不动；之后的请求 POOL_EXHAUSTED，cooling 带这个号与原因', async (t) => {
    const h = await make(t, { accounts: 2, current: 0, autoSwitch: false })
    const watch = changes(h.pool)
    const binding = await h.pool.acquire({ model: MODEL })
    const outcome = await h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 'account', 30 * MINUTE))
    assert.deepEqual(outcome, { action: 'throw', code: 'QUOTA_EXCEEDED', earliestRecoveryMs: h.now + 30 * MINUTE })
    await h.pool.release(binding.bindingId)
    assert.equal(await h.pool.current(), h.ids[0])
    const error = await rejection(h.pool.acquire({ model: MODEL }))
    assert.equal(error?.code, 'POOL_EXHAUSTED')
    assert.deepEqual(error.details?.cooling?.map((/** @type {any} */ entry) => entry.accountId), [h.ids[0]])
    assert.equal(typeof error.details.cooling[0].reason, 'string')
    assert.equal(error.details?.earliestRecoveryMs, h.now + 30 * MINUTE)
    assert.deepEqual(watch.seen, [])
  })

  test(name + '：分模型额度用尽只挡这个模型、不动当前号；开着时这个模型落到下一个号，关着时照实失败；没有 scope 的额度失败也只挡这个模型（G7）', async (t) => {
    for (const scope of /** @type {const} */ (['model', null])) {
      const label = 'scope ' + String(scope)
      const on = await make(t, { accounts: 2, current: 0, autoSwitch: true })
      const watch = changes(on.pool)
      const binding = await on.pool.acquire({ model: MODEL })
      assert.deepEqual(await on.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', scope, 30 * MINUTE)), { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: on.ids[1] }, label)
      await on.pool.release(binding.bindingId)
      assert.equal(await on.pool.current(), on.ids[0], label)
      assert.equal((await on.pool.acquire({ model: OTHER_MODEL })).accountId, on.ids[0], label + '：别的模型照用当前号')
      assert.equal((await on.pool.acquire({ model: MODEL })).accountId, on.ids[1], label + '：这个模型落到下一个号')
      assert.deepEqual(watch.seen, [], label)

      const off = await make(t, { accounts: 2, current: 0, autoSwitch: false })
      const held = await off.pool.acquire({ model: MODEL })
      assert.deepEqual(await off.pool.failBeforeOutput(held.bindingId, failure('ACCOUNT_QUOTA', scope, 30 * MINUTE)), { action: 'throw', code: 'QUOTA_EXCEEDED', earliestRecoveryMs: off.now + 30 * MINUTE }, label)
      await off.pool.release(held.bindingId)
      assert.equal((await off.pool.acquire({ model: OTHER_MODEL })).accountId, off.ids[0], label)
      assert.equal((await rejection(off.pool.acquire({ model: MODEL })))?.code, 'POOL_EXHAUSTED', label)
    }
  })

  test(name + '：没有下一个号时额度用尽照实失败、带回最早的恢复时刻；没给 retryAfterMs 也冷却（有恢复时刻）', async (t) => {
    const h = await make(t, { accounts: 1, current: 0, autoSwitch: true })
    const binding = await h.pool.acquire({ model: MODEL })
    const outcome = await h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 'account'))
    assert.equal(outcome.action, 'throw')
    assert.equal(outcome.code, 'QUOTA_EXCEEDED')
    assert.ok(outcome.action === 'throw' && typeof outcome.earliestRecoveryMs === 'number' && outcome.earliestRecoveryMs > h.now, JSON.stringify(outcome))
    await h.pool.release(binding.bindingId)
    assert.equal((await rejection(h.pool.acquire({ model: MODEL })))?.code, 'POOL_EXHAUSTED')
  })

  test(name + '：出内容之后整号额度用尽：记冷却，开着时改当前号（by auto），从不交出 switch', async (t) => {
    const on = await make(t, { accounts: 2, current: 0, autoSwitch: true })
    const watch = changes(on.pool)
    const binding = await on.pool.acquire({ model: MODEL })
    await on.pool.commit(binding.bindingId)
    assert.equal(await on.pool.failAfterOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 'account', 30 * MINUTE)), undefined)
    await on.pool.release(binding.bindingId)
    assert.deepEqual(watch.seen, [{ provider: 'claude', from: on.ids[0], to: on.ids[1], by: 'auto' }])
    assert.equal((await on.pool.acquire({ model: MODEL })).accountId, on.ids[1])

    const off = await make(t, { accounts: 2, current: 0, autoSwitch: false })
    const held = await off.pool.acquire({ model: MODEL })
    await off.pool.commit(held.bindingId)
    await off.pool.failAfterOutput(held.bindingId, failure('ACCOUNT_QUOTA', 'account', 30 * MINUTE))
    await off.pool.release(held.bindingId)
    assert.equal(await off.pool.current(), off.ids[0])
    assert.equal((await rejection(off.pool.acquire({ model: MODEL })))?.code, 'POOL_EXHAUSTED')
  })

  test(name + '：reportRateLimit 收下任何形状的事件都不抛，单独一条 rejected 不当失败（不换号、不动当前号）', async (t) => {
    const h = await make(t, { accounts: 2, current: 0, autoSwitch: true })
    const watch = changes(h.pool)
    for (const info of [{ status: 'rejected' }, { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.5 }, null, 'garbage', 42]) {
      await h.pool.reportRateLimit(h.ids[0], info)
    }
    assert.equal(await h.pool.current(), h.ids[0])
    assert.deepEqual(watch.seen, [])
  })

  test(name + '：onCurrentChanged 回的函数取消订阅；取消之后的变化不再回调', async (t) => {
    const h = await make(t, { accounts: 3, current: 0, autoSwitch: true })
    const watch = changes(h.pool)
    watch.off()
    const binding = await h.pool.acquire({ model: MODEL })
    assert.equal((await h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 'account', 30 * MINUTE))).action, 'switch')
    assert.equal(await h.pool.current(), h.ids[1])
    assert.deepEqual(watch.seen, [])
  })
}
