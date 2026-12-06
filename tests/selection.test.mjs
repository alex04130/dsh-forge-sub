// 选号、失败分类、冷却、自动切换：「不重复投、不假装成功、该等就等」的行为契约。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  AUTH_COOLDOWN_MS, DEFAULT_QUOTA_COOLDOWN_MS, FAILURE,
  classifyFailure, createSelector, normalizeFailureCode, pickAccounts, windowAppliesToModel, windowKey,
} from '../core/selection.js'

const MIN = 60_000
const acct = (accountId, usedPercent, extra = {}) => ({ accountId, windows: usedPercent === null ? [] : [{ kind: '5h', usedPercent }], ...extra })

test('失败码归一：别名表优先；没给码时才看文案；认不出原样返回', () => {
  assert.equal(normalizeFailureCode('QUOTA'), FAILURE.QUOTA_EXCEEDED)
  assert.equal(normalizeFailureCode('ACCOUNT_QUOTA'), FAILURE.QUOTA_EXCEEDED)
  assert.equal(normalizeFailureCode('RATE_LIMIT'), FAILURE.RATE_LIMIT)
  assert.equal(normalizeFailureCode('ACCOUNT_TOKEN_INVALID'), FAILURE.AUTH)
  assert.equal(normalizeFailureCode('', 'You have hit your usage limit'), FAILURE.QUOTA_EXCEEDED)
  assert.equal(normalizeFailureCode('WEIRD', 'nothing to see'), 'WEIRD')
})

test('失败分类：额度按供应商决定冷却范围；只有额度与登录类给冷却时长（限流、服务端、断流不给）；与账号无关的失败不换号', () => {
  assert.deepEqual(classifyFailure('QUOTA', 'claude'), { action: 'switch', reason: 'QUOTA_EXCEEDED', cooldownMs: DEFAULT_QUOTA_COOLDOWN_MS, scope: 'member' })
  assert.deepEqual(classifyFailure('ACCOUNT_QUOTA', 'chatgpt', 90_000), { action: 'switch', reason: 'QUOTA_EXCEEDED', cooldownMs: 90_000, scope: 'account' })
  assert.deepEqual(classifyFailure('AUTH', 'kimi'), { action: 'switch', reason: 'AUTH', cooldownMs: AUTH_COOLDOWN_MS, scope: 'account' })
  // 主人 2026-12-05「换号一直都是明确额度错误」：限流带了 retry-after 也不记冷却（DSH 照 retry-after 在同一个号上重试）。
  assert.deepEqual(classifyFailure('RATE_LIMIT', 'chatgpt', 90_000), { action: 'switch', reason: 'RATE_LIMIT', cooldownMs: null, scope: null })
  assert.deepEqual(classifyFailure('SERVER', 'agy'), { action: 'switch', reason: 'SERVER', cooldownMs: null, scope: null })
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

test('出内容前额度用尽：记冷却并换到快照里的下一个号；每个号至多试一次', () => {
  let now = 1_000_000
  // 这家开着自动切换（缺省是关，见下面「不给 autoSwitch」那一条）。只有额度用尽换号，别的失败见文件末的那张表。
  const selector = createSelector({ now: () => now, autoSwitch: () => true })
  const candidates = [acct('a', 10), acct('b', 20), acct('c', 30)]
  const binding = selector.begin({ provider: 'chatgpt', model: 'm', sessionId: 's1', candidates })
  assert.equal(binding.accountId, 'a')
  assert.deepEqual(binding.candidates, ['a', 'b', 'c'])
  const first = selector.onFailureBeforeOutput(binding.bindingId, { code: 'ACCOUNT_QUOTA', retryAfterMs: 2 * MIN })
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
  // 额度与登录类的冷却照记（整个号的那一条只留最新的）；限流、服务端、断流不记。
  assert.deepEqual(selector.cooldowns().map((entry) => [entry.accountId, entry.reason]), [['a', 'AUTH']])
})

test('已经产出内容之后绝不换号', () => {
  const selector = createSelector({ now: () => 5000 })
  const binding = selector.begin({ provider: 'chatgpt', model: 'm', candidates: [acct('a', 10), acct('b', 20)] })
  selector.commit(binding.bindingId)
  assert.throws(() => selector.onFailureBeforeOutput(binding.bindingId, { code: 'QUOTA' }), /不允许换号/)
  const after = selector.onFailureAfterOutput(binding.bindingId, { code: 'QUOTA' })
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
  selector.onFailureBeforeOutput(binding.bindingId, { code: 'ACCOUNT_QUOTA', retryAfterMs: 3 * MIN })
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
  // 额度用尽换到 b（只有它换号），b 产出内容；再清掉 a 的额度冷却，看游标本身的作用。
  assert.equal(selector.onFailureBeforeOutput(first.bindingId, { code: 'ACCOUNT_QUOTA' }).accountId, 'b')
  selector.commit(first.bindingId)
  selector.release(first.bindingId)
  assert.equal(selector.clearCooldown({ provider: 'chatgpt', accountId: 'a' }), 1)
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
  // claude 的额度冷却按模型记，和整个号的登录冷却是两条（服务端错误不再记冷却，拿额度作「别的冷却」）。
  const selector = createSelector({ now: () => 1000 })
  selector.reportFailure({ provider: 'claude', accountId: 'a', model: 'm' }, { code: 'AUTH' })
  selector.reportFailure({ provider: 'claude', accountId: 'a', model: 'm' }, { code: 'QUOTA' })
  assert.equal(selector.cooldowns().length, 2)
  assert.equal(selector.clearCooldown({ provider: 'claude', accountId: 'a', reasons: ['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL'] }), 1)
  assert.deepEqual(selector.cooldowns().map((entry) => entry.reason), ['QUOTA_EXCEEDED'])
})

// ── 主人 2026-12-05：「换号一直都是明确额度错误」「自动切换默认是关，但是可以打开」 ─────────────────────
//
// 换号的池（rotation auto：Grok、ChatGPT 常规池、对外的 acquire）里每一类与账号有关的失败，自动切换开、关两种：
//   - 出内容之前：只有明确的额度用尽、开着自动切换、快照里还有下一个号时，这一次请求换到那个号；别的一律原样抛回。
//   - 冷却只为额度用尽与登录类（AUTH、INVALID_CREDENTIAL、MISSING_CREDENTIAL）记，面板据此标出这个号；限速、服务端、超时、
//     空回答、断流不记——记了，之后的请求（连同 DSH 对同一步的重试）就落到别的号上，等于为它们换了号。
//   - 所以下一次请求：没记冷却就还是同一个号；在冷却的号（登录类，以及额度用尽——自动切换关着时也一样）被跳过：
//     换号的池照旧如此，照 02 §4.1、§4.2 重做时再改（见 README）。
//   - 出内容之后与对外的 reportFailure：同样只为这几类记冷却。
const RULE_TABLE = [
  { code: 'ACCOUNT_QUOTA', reason: 'QUOTA_EXCEEDED', retryAfterMs: 30_000, coolsMs: DEFAULT_QUOTA_COOLDOWN_MS },
  { code: 'AUTH', reason: 'AUTH', coolsMs: AUTH_COOLDOWN_MS },
  { code: 'INVALID_CREDENTIAL', reason: 'INVALID_CREDENTIAL', coolsMs: AUTH_COOLDOWN_MS },
  { code: 'MISSING_CREDENTIAL', reason: 'MISSING_CREDENTIAL', coolsMs: AUTH_COOLDOWN_MS },
  { code: 'RATE_LIMIT', reason: 'RATE_LIMIT', retryAfterMs: 30_000, coolsMs: null },
  { code: 'SERVER', reason: 'SERVER', coolsMs: null },
  { code: 'TIMEOUT', reason: 'TIMEOUT', coolsMs: null },
  { code: 'EMPTY_RESPONSE', reason: 'EMPTY_RESPONSE', coolsMs: null },
  { code: 'TRANSPORT', reason: 'TRANSPORT', coolsMs: null },
  { code: 'STREAM_CLOSED', reason: 'TRANSPORT', coolsMs: null },
]
/** 两条已在跑的换号路由：Grok（不分池）与 ChatGPT 的常规池。 */
const ROTATING = [
  { route: 'forge-grok', provider: 'grok', pool: undefined },
  { route: 'forge-chatgpt-codex', provider: 'chatgpt', pool: 'codex' },
]

for (const row of RULE_TABLE) {
  for (const route of ROTATING) {
    for (const on of [true, false]) {
      test(`只有明确的额度用尽才换号（${route.route}）：${row.code}，自动切换${on ? '开' : '关'}`, () => {
        const now = 1_000_000
        const candidates = [acct('a', 10), acct('b', 20)].map((candidate) => ({ ...candidate, pool: route.pool ?? null }))
        const begin = () => selector.begin({ provider: route.provider, model: 'm', sessionId: 's1', candidates, ...(route.pool === undefined ? {} : { pool: route.pool }) })
        const selector = createSelector({ now: () => now, autoSwitch: () => on })
        const binding = begin()
        assert.deepEqual([binding.accountId, binding.rotation], ['a', 'auto'])
        const decision = selector.onFailureBeforeOutput(binding.bindingId, { code: row.code, message: 'x', ...(row.retryAfterMs === undefined ? {} : { retryAfterMs: row.retryAfterMs }) })
        assert.equal(decision.code, row.reason)
        if (row.reason === 'QUOTA_EXCEEDED' && on) {
          assert.deepEqual([decision.action, decision.accountId], ['switch', 'b'], '额度用尽、开着：这一次换到 b')
        } else {
          assert.deepEqual([decision.action, 'accountId' in decision, decision.suppressed], ['throw', false, true], '这一次不换号，原样抛回')
        }
        if (row.coolsMs === null) assert.equal(decision.cooldown, null, '不记冷却')
        else assert.deepEqual([decision.cooldown.accountId, decision.cooldown.reason, decision.cooldown.untilMs], ['a', row.reason, now + (row.retryAfterMs ?? row.coolsMs)])
        selector.release(binding.bindingId)
        // 下一次请求（也是 DSH 对同一步的重试）：没记冷却就还是 a；在冷却的 a 被跳过（换号的池照旧，不在这一轮改）。
        const next = begin()
        assert.equal(next.accountId, row.coolsMs === null ? 'a' : 'b')
        selector.release(next.bindingId)
        assert.deepEqual(selector.cooldowns().map((entry) => [entry.accountId, entry.reason]), row.coolsMs === null ? [] : [['a', row.reason]])
      })
    }
  }
  test(`出内容之后、对外的 reportFailure：只为额度与登录类记冷却（${row.code}）`, () => {
    const selector = createSelector({ now: () => 1000, autoSwitch: () => true })
    const binding = selector.begin({ provider: 'chatgpt', model: 'm', candidates: [acct('a', 10), acct('b', 20)] })
    selector.commit(binding.bindingId)
    const after = selector.onFailureAfterOutput(binding.bindingId, { code: row.code })
    assert.deepEqual([after.action, after.code], ['throw', row.reason])
    if (row.coolsMs === null) assert.equal(after.cooldown, null)
    else assert.deepEqual([after.cooldown.accountId, after.cooldown.reason, after.cooldown.untilMs, after.cooldown.failedBeforeOutput], ['a', row.reason, 1000 + row.coolsMs, false])
    selector.release(binding.bindingId)
    const reported = selector.reportFailure({ provider: 'grok', accountId: 'g1', model: 'm' }, { code: row.code })
    if (row.coolsMs === null) assert.equal(reported, null)
    else assert.deepEqual([reported.accountId, reported.reason], ['g1', row.reason])
    assert.deepEqual(selector.cooldowns().length, row.coolsMs === null ? 0 : 2)
  })
}

test('只有明确的额度用尽才换号：开着、快照里的号都试过了，额度用尽也只是原样抛回（带最早恢复时刻）', () => {
  const now = 1_000_000
  const selector = createSelector({ now: () => now, autoSwitch: () => true })
  const binding = selector.begin({ provider: 'grok', model: 'm', candidates: [acct('a', 10), acct('b', 20)] })
  assert.deepEqual([selector.onFailureBeforeOutput(binding.bindingId, { code: 'ACCOUNT_QUOTA', retryAfterMs: 2 * MIN }).accountId], ['b'])
  // 换到 b 之后 b 限速：不换（也没有可换的），不记冷却。
  assert.deepEqual(selector.onFailureBeforeOutput(binding.bindingId, { code: 'RATE_LIMIT', retryAfterMs: MIN }), { action: 'throw', code: 'RATE_LIMIT', cooldown: null, suppressed: true })
  const last = selector.onFailureBeforeOutput(binding.bindingId, { code: 'ACCOUNT_QUOTA', retryAfterMs: 3 * MIN })
  assert.deepEqual([last.action, 'accountId' in last, last.earliestRecoveryMs], ['throw', false, now + 2 * MIN])
  assert.deepEqual(selector.cooldowns().map((entry) => [entry.accountId, entry.reason]), [['a', 'QUOTA_EXCEEDED'], ['b', 'QUOTA_EXCEEDED']])
})

// ── 跟上（kimi-key-route-plan 第 6 节第三处）：onFailureBeforeOutput 的 options.prefer ─────────────────────
// key 池在池的当前 key 已经被别人换走时把它作 prefer 传进来；Grok、ChatGPT 不传，行为同上面各条。

test('跟上：prefer 在这个绑定的快照里、这一次没试过、不在冷却、也不是出错的那一个 → 换到它，不去快照里的下一个', () => {
  const now = 1_000_000
  const selector = createSelector({ now: () => now, autoSwitch: () => true })
  const binding = selector.begin({ provider: 'kimi', model: 'm', candidates: [acct('a', 10), acct('b', 20), acct('c', 30)] })
  assert.deepEqual(binding.candidates, ['a', 'b', 'c'])
  const decision = selector.onFailureBeforeOutput(binding.bindingId, { code: 'ACCOUNT_QUOTA', retryAfterMs: 2 * MIN }, { prefer: 'c' })
  assert.deepEqual([decision.action, decision.accountId, decision.code], ['switch', 'c', 'QUOTA_EXCEEDED'])
  assert.deepEqual([decision.cooldown.accountId, decision.cooldown.untilMs], ['a', now + 2 * MIN])
  // 跟上之后 c 也用尽：b 还没试过，照快照的顺序换到 b；三个都试过就照实抛回（带最早恢复时刻）。
  assert.equal(selector.onFailureBeforeOutput(binding.bindingId, { code: 'QUOTA' }).accountId, 'b')
  const last = selector.onFailureBeforeOutput(binding.bindingId, { code: 'QUOTA' }, { prefer: 'a' })
  assert.deepEqual([last.action, 'accountId' in last, last.earliestRecoveryMs], ['throw', false, now + 2 * MIN])
})

test('跟上：prefer 已经试过、在冷却、不在快照里、就是出错的那一个、或没给 → 照快照的顺序，同不给', () => {
  const now = 1_000_000
  const fresh = () => {
    const selector = createSelector({ now: () => now, autoSwitch: () => true })
    const binding = selector.begin({ provider: 'kimi', model: 'm', candidates: [acct('a', 10), acct('b', 20), acct('c', 30)] })
    return { selector, binding }
  }
  // 已经试过：a → b 之后 b 用尽，prefer a（试过）→ c
  {
    const { selector, binding } = fresh()
    assert.equal(selector.onFailureBeforeOutput(binding.bindingId, { code: 'QUOTA' }).accountId, 'b')
    assert.equal(selector.onFailureBeforeOutput(binding.bindingId, { code: 'QUOTA' }, { prefer: 'a' }).accountId, 'c')
  }
  // 在冷却：c 被人报过额度用尽，prefer c → b
  {
    const { selector, binding } = fresh()
    selector.reportFailure({ provider: 'kimi', accountId: 'c', model: 'm' }, { code: 'ACCOUNT_QUOTA', retryAfterMs: MIN })
    assert.equal(selector.onFailureBeforeOutput(binding.bindingId, { code: 'QUOTA' }, { prefer: 'c' }).accountId, 'b')
  }
  // 不在快照里、就是出错的那一个、没给、不是字符串
  for (const options of [{ prefer: 'z' }, { prefer: 'a' }, {}, undefined, { prefer: /** @type {any} */ (7) }]) {
    const { selector, binding } = fresh()
    assert.equal(selector.onFailureBeforeOutput(binding.bindingId, { code: 'QUOTA' }, options).accountId, 'b', JSON.stringify(options))
  }
})

test('跟上：prefer 不改别的规矩——rotation none 的绑定照旧 throw，额度以外的失败照旧不换，关着自动切换照旧不换', () => {
  const now = 1_000_000
  const none = createSelector({ now: () => now, autoSwitch: () => true })
  const pinned = none.begin({ provider: 'kimi', model: 'm', pool: 'key', rotation: 'none', candidates: [acct('a', 10, { pool: 'key', pinned: true }), acct('b', 20, { pool: 'key' })] })
  const r1 = none.onFailureBeforeOutput(pinned.bindingId, { code: 'ACCOUNT_QUOTA' }, { prefer: 'b' })
  assert.deepEqual([r1.action, 'accountId' in r1, r1.suppressed], ['throw', false, true])
  const on = createSelector({ now: () => now, autoSwitch: () => true })
  for (const code of ['RATE_LIMIT', 'AUTH', 'SERVER', 'TRANSPORT', 'CONTEXT_WINDOW_EXCEEDED']) {
    const binding = on.begin({ provider: 'kimi', model: 'm', candidates: [acct('a', 10), acct('b', 20)] })
    const decision = on.onFailureBeforeOutput(binding.bindingId, { code }, { prefer: 'b' })
    assert.deepEqual([decision.action, 'accountId' in decision], ['throw', false], code)
    on.release(binding.bindingId)
  }
  const off = createSelector({ now: () => now, autoSwitch: () => false })
  const binding = off.begin({ provider: 'kimi', model: 'm', candidates: [acct('a', 10), acct('b', 20)] })
  const r3 = off.onFailureBeforeOutput(binding.bindingId, { code: 'ACCOUNT_QUOTA' }, { prefer: 'b' })
  assert.deepEqual([r3.action, 'accountId' in r3, r3.suppressed], ['throw', false, true])
})

test('失败码归一：适配器给了码（哪怕引擎不认识，如 HTTP_400、HTTP_403）就不再看上游原话——原话里有 token、key、quota 字样也不冷却、不换号', () => {
  // 请求本身的毛病（工具 schema、参数），原话里恰好有 Invalid … token / key：以前被文案归成 AUTH，冷却一小时，之后的请求换到别的号
  assert.equal(normalizeFailureCode('HTTP_400', "Grok 返回 HTTP 400：Invalid request: max_tokens must be at most 8192 tokens"), 'HTTP_400')
  assert.equal(normalizeFailureCode('HTTP_400', "ChatGPT 返回 HTTP 400：Invalid schema for function 'shell': every key in properties must be listed"), 'HTTP_400')
  // 403 是套餐门槛或策略拒绝：线上的话里有 quota 也不是明确的额度用尽
  assert.equal(normalizeFailureCode('HTTP_403', 'Grok 拒绝了这次请求（HTTP 403）：team quota policy forbids this model'), 'HTTP_403')
  assert.deepEqual(classifyFailure('HTTP_400', 'grok', undefined, 'Grok 返回 HTTP 400：Invalid request: max_tokens must be at most 8192 tokens'), { action: 'throw', reason: 'HTTP_400' })
  assert.deepEqual(classifyFailure('HTTP_403', 'chatgpt', undefined, 'ChatGPT 拒绝了这次请求（HTTP 403）：quota policy'), { action: 'throw', reason: 'HTTP_403' })
  // 没给码时照旧看文案（外面只交原话的观察者）
  assert.equal(normalizeFailureCode(undefined, 'Invalid API key'), FAILURE.AUTH)
  assert.equal(normalizeFailureCode('', 'You have hit your usage limit'), FAILURE.QUOTA_EXCEEDED)
})

test('Grok、ChatGPT 线上的 400、403（码是 HTTP_<状态>、消息带上游原文）：不记冷却、不换号，开关两种情形下一次请求都还从 A 起步', async () => {
  const grokWire = await import('../providers/grok/wire.js')
  const chatgptWire = await import('../providers/chatgpt/wire.js')
  const body = (message) => JSON.stringify({ error: { message } })
  const cases = [
    ['grok 400 原话 Invalid … tokens', 'grok', grokWire.mapHttpError(400, {}, body('Invalid request: max_tokens must be at most 8192 tokens'))],
    ['chatgpt 400 工具 schema 里的 key', 'chatgpt', chatgptWire.mapHttpError(400, {}, body("Invalid schema for function 'shell': In context=(), every key in properties must be listed in required"))],
    ['chatgpt 400 max_output_tokens', 'chatgpt', chatgptWire.mapHttpError(400, {}, body("Invalid 'max_output_tokens': integer below minimum value"))],
    ['grok 403 原话里有 quota', 'grok', grokWire.mapHttpError(403, {}, body('Your team quota policy does not allow this model'))],
    ['chatgpt 403 原话里有 quota', 'chatgpt', chatgptWire.mapHttpError(403, {}, body('Workspace quota policy forbids Codex'))],
  ]
  for (const [name, provider, wire] of cases) {
    assert.match(wire.code, /^HTTP_4\d\d$/, name)
    for (const on of [false, true]) {
      const at = 1_000_000
      const selector = createSelector({ now: () => at, autoSwitch: () => on })
      const candidates = [acct('A', 10, { pinned: true }), acct('B', 20)]
      const first = selector.begin({ provider, model: 'm', candidates })
      assert.equal(first.accountId, 'A', name)
      const decision = selector.onFailureBeforeOutput(first.bindingId, { code: wire.code, message: wire.message })
      assert.deepEqual([decision.action, decision.cooldown, 'accountId' in decision], ['throw', null, false], name + (on ? '（开着）' : '（关着）'))
      selector.release(first.bindingId)
      assert.deepEqual(selector.cooldowns(), [], name)
      assert.equal(selector.begin({ provider, model: 'm', candidates }).accountId, 'A', name + '：下一次请求还从 A 起步')
    }
  }
})
