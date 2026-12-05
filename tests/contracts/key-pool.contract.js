// @ts-check
// KeyPool 的契约（types/state.d.ts）：真的（host/key-pool.js 的 CredentialKeyPool）与假的（tests/fakes/memory-key-pool.js 的 MemoryKeyPool）跑同一组断言。
// 只测接口上看得到的：选哪一把、key 每次现取、失败怎么处置（只有明确的额度用尽才换 key，主人 2026-12-05）、冷却挡不挡下一次。
// 被测的一方由 make 搭好：几把 key（登记的先后就是 ids 的先后）、哪一把是当前、这家开没开自动切换，时钟固定不走。
import { test } from 'node:test'
import assert from 'node:assert/strict'

/** @import { KeyPool } from '../../types/state.js' */

/**
 * @typedef {{ keys: number, current?: number | null, autoSwitch: boolean, disabled?: number[] }} KeyPoolSetup
 *   keys：几把 key；current：第几把是当前（null 或不给是没有当前）；disabled：停用的几把。
 * @typedef {{
 *   pool: KeyPool,
 *   ids: string[],
 *   keys: string[],
 *   setKey: (accountId: string, value: string | null) => Promise<void>,
 *   now: number,
 * }} KeyPoolUnderTest  ids、keys：每一把的账号 id 与 key（编的）；setKey：在凭据那一边换掉或删掉一把 key 的值；now：固定的时钟。
 * @typedef {(t: import('node:test').TestContext, setup: KeyPoolSetup) => Promise<KeyPoolUnderTest>} MakeKeyPool
 */

const MINUTE = 60_000
const MODEL = 'kimi-for-coding'
/** @param {string} code @param {number} [retryAfterMs] */
const failure = (code, retryAfterMs) => ({ code, message: '契约：' + code, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) })

/**
 * 对一种实现跑整组契约。
 * @param {string} name 实现的名字（进测试名）
 * @param {MakeKeyPool} make
 */
export function run(name, make) {
  test(name + '：accounts 列出池里的 key（登记的先后、名字、启停、哪一把是当前），不含 key', async (t) => {
    const h = await make(t, { keys: 3, current: 1, autoSwitch: true, disabled: [2] })
    const accounts = await h.pool.accounts()
    assert.deepEqual(accounts.map((entry) => [entry.accountId, entry.enabled, entry.current]), [[h.ids[0], true, false], [h.ids[1], true, true], [h.ids[2], false, false]])
    for (const entry of accounts) assert.equal(typeof entry.label, 'string')
    for (const key of h.keys) assert.ok(!JSON.stringify(accounts).includes(key))
  })

  test(name + '：acquire 落在当前 key 上；没有当前就是登记的第一把；停用的不选', async (t) => {
    const pinned = await make(t, { keys: 2, current: 1, autoSwitch: true })
    const first = await pinned.pool.acquire({ model: MODEL })
    assert.equal(first.accountId, pinned.ids[1])
    assert.equal(typeof first.bindingId, 'string')
    const second = await pinned.pool.acquire({ model: MODEL, purpose: 'compaction' })
    assert.notEqual(second.bindingId, first.bindingId)
    assert.equal(second.accountId, pinned.ids[1])
    const none = await make(t, { keys: 2, current: null, autoSwitch: true, disabled: [0] })
    assert.equal((await none.pool.acquire({ model: MODEL })).accountId, none.ids[1])
  })

  test(name + '：resolveKey 每次现取（换了值下一次就是新值）；取不到给 MISSING_CREDENTIAL，错误里没有 key', async (t) => {
    const h = await make(t, { keys: 2, current: 0, autoSwitch: true })
    assert.equal(await h.pool.resolveKey(h.ids[0]), h.keys[0])
    await h.setKey(h.ids[0], 'sk-kimi-FAKE-contract-new-0000000000')
    assert.equal(await h.pool.resolveKey(h.ids[0]), 'sk-kimi-FAKE-contract-new-0000000000')
    await h.setKey(h.ids[1], null)
    for (const accountId of [h.ids[1], 'ffffffffffff']) {
      const error = await h.pool.resolveKey(accountId).then(() => null, (/** @type {any} */ caught) => caught)
      assert.equal(error?.code, 'MISSING_CREDENTIAL', accountId)
      const text = String(error?.message) + JSON.stringify(error?.details ?? null)
      for (const key of [...h.keys, 'sk-kimi-FAKE-contract-new-0000000000']) assert.ok(!text.includes(key), accountId)
      assert.ok(!/KIMI_CODING_API_KEY/.test(text), '错误里没有引用名')
    }
  })

  test(name + '：出内容前额度用尽、开着自动切换、还有下一把 → switch 到下一把（带回 code）；之后的选号绕开冷却中的那一把', async (t) => {
    const h = await make(t, { keys: 2, current: 0, autoSwitch: true })
    const binding = await h.pool.acquire({ model: MODEL })
    const decision = await h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 30 * MINUTE))
    assert.deepEqual(decision, { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: h.ids[1] })
    await h.pool.commit(binding.bindingId)
    await h.pool.release(binding.bindingId)
    assert.equal((await h.pool.acquire({ model: MODEL })).accountId, h.ids[1])
  })

  test(name + '：额度用尽而没有下一把 → throw，带回 code 与最早的恢复时刻', async (t) => {
    const one = await make(t, { keys: 1, current: 0, autoSwitch: true })
    const binding = await one.pool.acquire({ model: MODEL })
    assert.deepEqual(await one.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 30 * MINUTE)), { action: 'throw', code: 'QUOTA_EXCEEDED', earliestRecoveryMs: one.now + 30 * MINUTE })
    const two = await make(t, { keys: 2, current: 0, autoSwitch: true })
    const both = await two.pool.acquire({ model: MODEL })
    assert.equal((await two.pool.failBeforeOutput(both.bindingId, failure('ACCOUNT_QUOTA', 30 * MINUTE))).action, 'switch')
    assert.deepEqual(await two.pool.failBeforeOutput(both.bindingId, failure('QUOTA', 10 * MINUTE)), { action: 'throw', code: 'QUOTA_EXCEEDED', earliestRecoveryMs: two.now + 10 * MINUTE })
    // 两把都在冷却：选号本身就失败。
    await assert.rejects(two.pool.acquire({ model: MODEL }), { code: 'POOL_EXHAUSTED' })
  })

  test(name + '：这家关着自动切换 → 额度用尽照样记冷却，但这一次不换，照实失败', async (t) => {
    const h = await make(t, { keys: 2, current: 0, autoSwitch: false })
    const binding = await h.pool.acquire({ model: MODEL })
    assert.deepEqual(await h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA', 30 * MINUTE)), { action: 'throw', code: 'QUOTA_EXCEEDED' })
    await h.pool.release(binding.bindingId)
    // 冷却记下了：下一次选号绕开它。
    assert.equal((await h.pool.acquire({ model: MODEL })).accountId, h.ids[1])
  })

  test(name + '：不是额度用尽的失败（限速、上游忙、服务端、超时、断流、认不出的码）→ throw，不换 key，也不冷却', async (t) => {
    const h = await make(t, { keys: 2, current: 0, autoSwitch: true })
    for (const [code, expected] of [['RATE_LIMIT', 'RATE_LIMIT'], ['OVERLOADED', 'SERVER'], ['SERVER', 'SERVER'], ['TIMEOUT', 'TIMEOUT'], ['TRANSPORT', 'TRANSPORT'], ['STREAM_CLOSED', 'TRANSPORT'], ['EMPTY_RESPONSE', 'EMPTY_RESPONSE'], ['HTTP_429', 'HTTP_429'], ['HTTP_403', 'HTTP_403']]) {
      const binding = await h.pool.acquire({ model: MODEL })
      assert.equal(binding.accountId, h.ids[0], code)
      assert.deepEqual(await h.pool.failBeforeOutput(binding.bindingId, failure(code, 10 * MINUTE)), { action: 'throw', code: expected }, code)
      await h.pool.release(binding.bindingId)
    }
    assert.equal((await h.pool.acquire({ model: MODEL })).accountId, h.ids[0], '没有冷却：还是这一把')
  })

  test(name + '：key 被拒、取不到 → throw，这一次不换 key；照旧冷却，之后的选号先绕开它', async (t) => {
    for (const code of ['AUTH', 'INVALID_API_KEY', 'MISSING_CREDENTIAL']) {
      const h = await make(t, { keys: 2, current: 0, autoSwitch: true })
      const binding = await h.pool.acquire({ model: MODEL })
      const decision = await h.pool.failBeforeOutput(binding.bindingId, failure(code))
      assert.equal(decision.action, 'throw', code)
      assert.equal('accountId' in decision, false, code)
      await h.pool.release(binding.bindingId)
      assert.equal((await h.pool.acquire({ model: MODEL })).accountId, h.ids[1], code)
      await h.pool.reportAuthLost(h.ids[0], 'key 被拒（HTTP 401）')
    }
  })

  test(name + '：出内容后失败只记、不换；额度用尽与 key 被拒挡住下一次，别的不挡；出过内容之后不许再走出内容前那一支', async (t) => {
    const h = await make(t, { keys: 2, current: 0, autoSwitch: true })
    const busy = await h.pool.acquire({ model: MODEL })
    await h.pool.commit(busy.bindingId)
    assert.equal(await h.pool.failAfterOutput(busy.bindingId, failure('RATE_LIMIT', 10 * MINUTE)), undefined)
    await assert.rejects(h.pool.failBeforeOutput(busy.bindingId, failure('ACCOUNT_QUOTA')))
    await h.pool.release(busy.bindingId)
    assert.equal((await h.pool.acquire({ model: MODEL })).accountId, h.ids[0])
    const quota = await h.pool.acquire({ model: MODEL })
    await h.pool.commit(quota.bindingId)
    await h.pool.failAfterOutput(quota.bindingId, failure('ACCOUNT_QUOTA', 10 * MINUTE))
    await h.pool.release(quota.bindingId)
    // 放掉两次也行。
    await h.pool.release(quota.bindingId)
    assert.equal((await h.pool.acquire({ model: MODEL })).accountId, h.ids[1])
  })

  test(name + '：放掉的绑定不能再报失败', async (t) => {
    const h = await make(t, { keys: 1, current: 0, autoSwitch: true })
    const binding = await h.pool.acquire({ model: MODEL })
    await h.pool.release(binding.bindingId)
    await assert.rejects(h.pool.failBeforeOutput(binding.bindingId, failure('ACCOUNT_QUOTA')))
    await assert.rejects(h.pool.failAfterOutput(binding.bindingId, failure('ACCOUNT_QUOTA')))
  })

  test(name + '：usableModels 只在有启用的 key 时给出模型', async (t) => {
    const on = await make(t, { keys: 2, current: 0, autoSwitch: true, disabled: [1] })
    assert.deepEqual(await on.pool.usableModels([MODEL, 'k3']), [MODEL, 'k3'])
    const off = await make(t, { keys: 1, current: null, autoSwitch: true, disabled: [0] })
    assert.deepEqual(await off.pool.usableModels([MODEL]), [])
  })
}
