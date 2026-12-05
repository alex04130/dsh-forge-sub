// 选号、失败分类、冷却、自动切换：「不重复投、不假装成功、该等就等」的行为契约。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  AUTH_COOLDOWN_MS, DEFAULT_QUOTA_COOLDOWN_MS, FAILURE, TRANSIENT_COOLDOWN_MS,
  classifyFailure, createSelector, normalizeFailureCode, pickAccounts, windowAppliesToModel, windowKey,
} from '../core/selection.js'

const MIN = 60_000
const acct = (accountId, usedPercent, extra = {}) => ({ accountId, windows: usedPercent === null ? [] : [{ kind: '5h', usedPercent }], ...extra })

test('失败码归一：别名表优先，其次看文案，认不出原样返回', () => {
  assert.equal(normalizeFailureCode('QUOTA'), FAILURE.QUOTA_EXCEEDED)
  assert.equal(normalizeFailureCode('ACCOUNT_QUOTA'), FAILURE.QUOTA_EXCEEDED)
  assert.equal(normalizeFailureCode('RATE_LIMIT'), FAILURE.RATE_LIMIT)
  assert.equal(normalizeFailureCode('ACCOUNT_TOKEN_INVALID'), FAILURE.AUTH)
  assert.equal(normalizeFailureCode('', 'You have hit your usage limit'), FAILURE.QUOTA_EXCEEDED)
  assert.equal(normalizeFailureCode('WEIRD', 'nothing to see'), 'WEIRD')
})

test('失败分类：额度/限流按供应商决定冷却范围；与账号无关的失败不换号', () => {
  assert.deepEqual(classifyFailure('QUOTA', 'claude'), { action: 'switch', reason: 'QUOTA_EXCEEDED', cooldownMs: DEFAULT_QUOTA_COOLDOWN_MS, scope: 'member' })
  assert.deepEqual(classifyFailure('RATE_LIMIT', 'chatgpt', 90_000), { action: 'switch', reason: 'RATE_LIMIT', cooldownMs: 90_000, scope: 'account' })
  assert.deepEqual(classifyFailure('AUTH', 'kimi'), { action: 'switch', reason: 'AUTH', cooldownMs: AUTH_COOLDOWN_MS, scope: 'account' })
  assert.deepEqual(classifyFailure('SERVER', 'agy'), { action: 'switch', reason: 'SERVER', cooldownMs: TRANSIENT_COOLDOWN_MS, scope: 'member' })
  assert.deepEqual(classifyFailure('TRANSPORT', 'agy'), { action: 'switch', reason: 'TRANSPORT', cooldownMs: null, scope: null })
  assert.deepEqual(classifyFailure('ABORTED', 'claude'), { action: 'throw', reason: 'ABORTED' })
  assert.deepEqual(classifyFailure('CONTEXT_WINDOW_EXCEEDED', 'claude'), { action: 'throw', reason: 'CONTEXT_WINDOW_EXCEEDED' })
  assert.deepEqual(classifyFailure(undefined, 'claude'), { action: 'throw', reason: 'unknown' })
})

test('窗口与模型：被 limits 点名的池只约束名单里的模型', () => {
  const limits = { '7d_oi': { models: ['claude-fable'] }, 'weekly@Gemini Models': { models: ['gemini-4-neon-high'] } }
  assert.equal(windowKey({ kind: 'weekly', scope: 'Gemini Models' }), 'weekly@Gemini Models')
  assert.equal(windowAppliesToModel('7d_oi', 'claude-fable', limits), true)
  assert.equal(windowAppliesToModel('7d_oi', 'claude-sonnet', limits), false)
  assert.equal(windowAppliesToModel('5h', 'claude-sonnet', limits), true)
  assert.equal(windowAppliesToModel('weekly@Gemini Models', 'claude-opus-5-5-high', limits), false)
})

test('选号：剩余 × 倍数加权；没读数的放行但排最后；置顶优先', () => {
  const picked = pickAccounts({
    model: 'm',
    candidates: [acct('a', 80), acct('b', 90, { multiplier: 5 }), acct('c', null), acct('d', 10)],
  })
  // a 剩 20，b 剩 10×5=50，c 没读数记 0，d 剩 90
  assert.deepEqual(picked.ordered.map((c) => c.accountId), ['d', 'b', 'a', 'c'])
  assert.deepEqual(picked.excluded, [])
  const pinned = pickAccounts({ model: 'm', candidates: [acct('a', 10), acct('b', 99, { pinned: true })] })
  assert.deepEqual(pinned.ordered.map((c) => c.accountId), ['b', 'a'])
})

test('选号：停用、不在 allowlist、对该模型已用尽 的账号被排除并说明原因', () => {
  const picked = pickAccounts({
    model: 'claude-fable',
    allowlist: { 'claude-fable': ['a', 'c', 'd'] },
    limits: { '7d_oi': { models: ['claude-fable'] } },
    candidates: [
      acct('a', 10),
      acct('b', 10),
      acct('c', 10, { enabled: false }),
      { accountId: 'd', windows: [{ kind: '5h', usedPercent: 10 }, { kind: '7d_oi', usedPercent: 100, exhausted: true }] },
    ],
  })
  assert.deepEqual(picked.ordered.map((c) => c.accountId), ['a'])
  assert.deepEqual(picked.excluded, [
    { accountId: 'b', reason: 'MODEL_ALLOWLIST' },
    { accountId: 'c', reason: 'DISABLED' },
    { accountId: 'd', reason: 'QUOTA_EXHAUSTED:7d_oi' },
  ])
})

test('选号：调用方标了 blocked 的号被排除、原因照写；只剩它时是 POOL_EXHAUSTED 而不是「没有被允许的账号」', () => {
  const picked = pickAccounts({ model: 'm', candidates: [acct('a', 10, { blocked: 'NEEDS_LOGIN' }), acct('b', 50)] })
  assert.deepEqual(picked.ordered.map((c) => c.accountId), ['b'])
  assert.deepEqual(picked.excluded, [{ accountId: 'a', reason: 'NEEDS_LOGIN' }])
  const selector = createSelector({ now: () => 1000 })
  assert.throws(() => selector.begin({ provider: 'grok', model: 'm', candidates: [acct('a', 10, { blocked: 'NEEDS_LOGIN' })] }), (error) => {
    assert.equal(error.code, 'POOL_EXHAUSTED')
    assert.deepEqual(error.details.excluded, [{ accountId: 'a', reason: 'NEEDS_LOGIN' }])
    return true
  })
})

test('选号：别的模型池打满不影响不受它约束的模型', () => {
  const candidates = [{ accountId: 'a', windows: [{ kind: '5h', usedPercent: 10 }, { kind: '7d_oi', usedPercent: 100, exhausted: true }] }]
  const picked = pickAccounts({ model: 'claude-sonnet', limits: { '7d_oi': { models: ['claude-fable'] } }, candidates })
  assert.deepEqual(picked.ordered.map((c) => c.accountId), ['a'])
})

test('出内容前失败：记冷却并换到快照里的下一个号；每个号至多试一次', () => {
  let now = 1_000_000
  // 这家开着自动切换（缺省是关，见下面「不给 autoSwitch」那一条）。
  const selector = createSelector({ now: () => now, autoSwitch: () => true })
  const candidates = [acct('a', 10), acct('b', 20), acct('c', 30)]
  const binding = selector.begin({ provider: 'chatgpt', model: 'm', sessionId: 's1', candidates })
  assert.equal(binding.accountId, 'a')
  assert.deepEqual(binding.candidates, ['a', 'b', 'c'])
  const first = selector.onFailureBeforeOutput(binding.bindingId, { code: 'RATE_LIMIT', retryAfterMs: 2 * MIN })
  assert.equal(first.action, 'switch')
  assert.equal(first.accountId, 'b')
  assert.equal(first.cooldown.untilMs, now + 2 * MIN)
  assert.equal(first.cooldown.scope, 'account')
  const second = selector.onFailureBeforeOutput(binding.bindingId, { code: 'QUOTA' })
  assert.equal(second.accountId, 'c')
  const third = selector.onFailureBeforeOutput(binding.bindingId, { code: 'QUOTA' })
  assert.equal(third.action, 'throw')
  assert.equal(third.earliestRecoveryMs, now + 2 * MIN)
  assert.equal(selector.cooldowns().length, 3)
})

test('自动切换关闭：只记冷却，把失败原样抛回，不换号', () => {
  const selector = createSelector({ now: () => 5000, autoSwitch: (provider) => provider !== 'claude' })
  const binding = selector.begin({ provider: 'claude', model: 'm', candidates: [acct('a', 10), acct('b', 20)] })
  const result = selector.onFailureBeforeOutput(binding.bindingId, { code: 'QUOTA' })
  assert.equal(result.action, 'throw')
  assert.equal(result.suppressed, true)
  assert.equal(result.cooldown.accountId, 'a')
  assert.equal(selector.cooldowns().length, 1)
})

test('不给 autoSwitch 就是关（和设置的缺省一样，主人 2026-12-05「自动切换默认是关」）：出内容前失败只记冷却、原样抛回，不换号', () => {
  const selector = createSelector({ now: () => 5000 })
  const binding = selector.begin({ provider: 'chatgpt', model: 'm', candidates: [acct('a', 10), acct('b', 20)] })
  for (const code of ['QUOTA', 'RATE_LIMIT', 'AUTH', 'SERVER', 'TRANSPORT']) {
    const result = selector.onFailureBeforeOutput(binding.bindingId, { code })
    assert.deepEqual([result.action, result.suppressed, 'accountId' in result], ['throw', true, false], code)
  }
  // 冷却照记（整个号的那一条只留最新的；服务端错误按模型另记一条）。
  assert.deepEqual(selector.cooldowns().map((entry) => [entry.accountId, entry.reason]), [['a', 'AUTH'], ['a', 'SERVER']])
})

test('已经产出内容之后绝不换号', () => {
  const selector = createSelector({ now: () => 5000 })
  const binding = selector.begin({ provider: 'chatgpt', model: 'm', candidates: [acct('a', 10), acct('b', 20)] })
  selector.commit(binding.bindingId)
  assert.throws(() => selector.onFailureBeforeOutput(binding.bindingId, { code: 'QUOTA' }), /不允许换号/)
  const after = selector.onFailureAfterOutput(binding.bindingId, { code: 'RATE_LIMIT' })
  assert.equal(after.action, 'throw')
  assert.equal(after.cooldown.failedBeforeOutput, false)
})

test('与账号无关的失败：不冷却、不换号', () => {
  const selector = createSelector({ now: () => 5000 })
  const binding = selector.begin({ provider: 'chatgpt', model: 'm', candidates: [acct('a', 10), acct('b', 20)] })
  const result = selector.onFailureBeforeOutput(binding.bindingId, { code: 'CONTEXT_WINDOW_EXCEEDED' })
  assert.deepEqual(result, { action: 'throw', code: 'CONTEXT_WINDOW_EXCEEDED', cooldown: null })
  assert.equal(selector.cooldowns().length, 0)
})

test('全部在冷却：POOL_EXHAUSTED 并给出最早恢复时刻；冷却到期后恢复', () => {
  let now = 10_000
  const selector = createSelector({ now: () => now })
  const candidates = [acct('a', 10)]
  const binding = selector.begin({ provider: 'kimi', model: 'm', candidates })
  selector.onFailureBeforeOutput(binding.bindingId, { code: 'RATE_LIMIT', retryAfterMs: 3 * MIN })
  selector.release(binding.bindingId)
  assert.throws(() => selector.begin({ provider: 'kimi', model: 'm', candidates }), (error) => {
    assert.equal(error.code, 'POOL_EXHAUSTED')
    assert.equal(error.details.earliestRecoveryMs, 10_000 + 3 * MIN)
    return true
  })
  now += 3 * MIN + 1
  assert.equal(selector.begin({ provider: 'kimi', model: 'm', candidates }).accountId, 'a')
})

test('模型级冷却只挡同一个模型', () => {
  const selector = createSelector({ now: () => 1000 })
  const candidates = [acct('a', 10)]
  const binding = selector.begin({ provider: 'claude', model: 'opus', candidates })
  const failed = selector.onFailureBeforeOutput(binding.bindingId, { code: 'QUOTA' })
  assert.equal(failed.cooldown.scope, 'member')
  assert.equal(failed.cooldown.model, 'opus')
  assert.throws(() => selector.begin({ provider: 'claude', model: 'opus', candidates }), { code: 'POOL_EXHAUSTED' })
  assert.equal(selector.begin({ provider: 'claude', model: 'sonnet', candidates }).accountId, 'a')
})

test('没有被允许的账号：MODEL_NO_ALLOWED_ACCOUNT，而不是 POOL_EXHAUSTED', () => {
  const selector = createSelector({ now: () => 1000 })
  assert.throws(() => selector.begin({ provider: 'claude', model: 'fable', allowlist: { fable: ['z'] }, candidates: [acct('a', 10)] }), { code: 'MODEL_NO_ALLOWED_ACCOUNT' })
})

test('会话游标跨请求生效，且状态变化会交给 onChange 落盘', () => {
  const saved = []
  const selector = createSelector({ now: () => 1000, autoSwitch: () => true, onChange: (state) => saved.push(state) })
  const candidates = [acct('a', 10), acct('b', 50)]
  const first = selector.begin({ provider: 'chatgpt', model: 'm', sessionId: 's1', candidates })
  assert.equal(first.accountId, 'a')
  selector.onFailureBeforeOutput(first.bindingId, { code: 'TRANSPORT' })
  selector.commit(first.bindingId)
  selector.release(first.bindingId)
  assert.equal(selector.cursorOf('s1'), 'chatgpt/b/m')
  // 下一次请求：a 分数更高，但会话上次成功用的是 b，b 排到最前。
  const second = selector.begin({ provider: 'chatgpt', model: 'm', sessionId: 's1', candidates })
  assert.equal(second.accountId, 'b')
  // 别的会话不受影响。
  assert.equal(selector.begin({ provider: 'chatgpt', model: 'm', sessionId: 's2', candidates }).accountId, 'a')
  assert.deepEqual(saved.at(-1).cursors, { s1: 'chatgpt/b/m' })
  // 从落盘的状态重建，游标仍在。
  const restored = createSelector({ now: () => 1000, cursors: saved.at(-1).cursors })
  assert.equal(restored.begin({ provider: 'chatgpt', model: 'm', sessionId: 's1', candidates }).accountId, 'b')
})

test('会话游标有上限：只留最近用过的那些，最久没用的先丢；游标没变不落盘；从更大的旧文件重建也只留上限内最新的', () => {
  const saved = []
  const selector = createSelector({ now: () => 1000, maxCursors: 3, onChange: (state) => saved.push(state) })
  const candidates = [acct('a', 10)]
  const turn = (sessionId) => {
    const binding = selector.begin({ provider: 'grok', model: 'm', sessionId, candidates })
    selector.commit(binding.bindingId)
    selector.release(binding.bindingId)
  }
  for (const id of ['s1', 's2', 's3']) turn(id)
  assert.equal(saved.length, 3)
  // 同一会话再来一步：游标没变，不落盘，但它成了最近用过的
  turn('s1')
  assert.equal(saved.length, 3)
  turn('s4')
  assert.deepEqual(Object.keys(saved.at(-1).cursors), ['s3', 's1', 's4'])
  assert.equal(selector.cursorOf('s2'), null)
  // 几千个会话之后：表的大小不变，绑定也都放掉了
  for (let i = 0; i < 5000; i++) turn('many-' + i)
  assert.deepEqual(selector.stats(), { bindings: 0, cursors: 3, cooldowns: 0 })
  assert.deepEqual(Object.keys(saved.at(-1).cursors), ['many-4997', 'many-4998', 'many-4999'])
  const restored = createSelector({ maxCursors: 2, cursors: { old: 'grok/a/m', mid: 'grok/a/m', recent: 'grok/a/m' } })
  assert.deepEqual([restored.cursorOf('old'), restored.cursorOf('mid'), restored.cursorOf('recent')], [null, 'grok/a/m', 'grok/a/m'])
  // 缺省上限是 500
  const defaults = createSelector({ now: () => 1000 })
  for (let i = 0; i < 600; i++) { const binding = defaults.begin({ provider: 'grok', model: 'm', sessionId: 'x' + i, candidates }); defaults.commit(binding.bindingId); defaults.release(binding.bindingId) }
  assert.equal(defaults.stats().cursors, 500)
})

test('手动清除冷却', () => {
  const selector = createSelector({ now: () => 1000 })
  selector.reportFailure({ provider: 'claude', accountId: 'a', model: 'opus' }, { code: 'QUOTA' })
  selector.reportFailure({ provider: 'claude', accountId: 'a', model: 'sonnet' }, { code: 'QUOTA' })
  assert.equal(selector.cooldowns().length, 2)
  assert.equal(selector.clearCooldown({ provider: 'claude', accountId: 'a', model: 'opus' }), 1)
  assert.equal(selector.clearCooldown({ provider: 'claude', accountId: 'a' }), 1)
  assert.equal(selector.cooldowns().length, 0)
  assert.equal(selector.reportFailure({ provider: 'claude', accountId: 'a', model: 'opus' }, { code: 'ABORTED' }), null)
})

test('按原因清除冷却：重新登录只清凭据类的，别的冷却照旧', () => {
  const selector = createSelector({ now: () => 1000 })
  selector.reportFailure({ provider: 'grok', accountId: 'a', model: 'm' }, { code: 'AUTH' })
  selector.reportFailure({ provider: 'grok', accountId: 'a', model: 'm' }, { code: 'SERVER' })
  assert.equal(selector.cooldowns().length, 2)
  assert.equal(selector.clearCooldown({ provider: 'grok', accountId: 'a', reasons: ['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL'] }), 1)
  assert.deepEqual(selector.cooldowns().map((entry) => entry.reason), ['SERVER'])
})
