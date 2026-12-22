// 重试策略：providers/retry-policy.js 的 RETRY_POLICY 与 Grok、ChatGPT 适配器各自那一份逐项相同（02 §4.2 末段第 2 条）。
// 那两份是已在跑的代码，各写一份；改了其中任何一处而没有一起改，这里就红。桥的那一份（bridge/retry-policy.js）次数不同，只核可重试码与最长等待相同。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RETRY_POLICY, RETRY_AFTER_CAP_MS } from '../providers/retry-policy.js'
import { RETRY_POLICY as GROK_RETRY_POLICY } from '../providers/grok/adapter.js'
import { RETRY_POLICY as CHATGPT_RETRY_POLICY } from '../providers/chatgpt/adapter.js'
import { RETRY_AFTER_CAP_MS as GROK_CAP } from '../providers/grok/wire.js'
import { BRIDGE_RETRY_POLICY } from '../bridge/retry-policy.js'

test('RETRY_POLICY 与 Grok、ChatGPT 各自那一份逐项相同（键、值、可重试码的先后）', () => {
  for (const [name, other] of [['grok', GROK_RETRY_POLICY], ['chatgpt', CHATGPT_RETRY_POLICY]]) {
    assert.deepEqual(Object.keys(RETRY_POLICY), Object.keys(other), name + '：键与先后')
    for (const key of Object.keys(other)) assert.deepStrictEqual(RETRY_POLICY[key], other[key], name + '：' + key)
    assert.deepStrictEqual(RETRY_POLICY, other, name)
  }
  assert.equal(RETRY_AFTER_CAP_MS, GROK_CAP)
})

test('四处的可重试码是同一份名单，都含 INVALID_TOOL_ARGUMENTS（DSH 0.3 给坏工具参数的码），都没有重复；都不含旧版的 MALFORMED_RESPONSE；最长都等 120 秒', () => {
  const policies = { 'providers/retry-policy': RETRY_POLICY, grok: GROK_RETRY_POLICY, chatgpt: CHATGPT_RETRY_POLICY, bridge: BRIDGE_RETRY_POLICY }
  for (const [name, policy] of Object.entries(policies)) {
    assert.deepEqual(policy.retryableCodes, RETRY_POLICY.retryableCodes, name)
    assert.ok(policy.retryableCodes.includes('INVALID_TOOL_ARGUMENTS'), name)
    assert.ok(!policy.retryableCodes.includes('MALFORMED_RESPONSE'), name)
    // DSH 的 resolveRetryPolicy 不收有重复码的名单
    assert.equal(new Set(policy.retryableCodes).size, policy.retryableCodes.length, name)
    assert.equal(policy.maxDelayMs, 120_000, name)
  }
})

test('RETRY_POLICY 是冻结的，值照 02 §4.2：normal、5 次、7 个可重试码、500 ms 起、最长 120 秒、抖动 0.1；额度用尽不重试', () => {
  assert.ok(Object.isFrozen(RETRY_POLICY) && Object.isFrozen(RETRY_POLICY.retryableCodes))
  assert.deepEqual(RETRY_POLICY, {
    mode: 'normal',
    maxRetries: 5,
    retryableCodes: ['SERVER', 'TRANSPORT', 'TIMEOUT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'RATE_LIMIT', 'INVALID_TOOL_ARGUMENTS'],
    initialDelayMs: 500,
    maxDelayMs: 120_000,
    jitterRatio: 0.1,
  })
  for (const code of ['ACCOUNT_QUOTA', 'QUOTA', 'AUTH', 'HTTP_429', 'HTTP_403']) assert.ok(!RETRY_POLICY.retryableCodes.includes(code), code)
})
