// Claude Agent SDK 输出的解析，以及 readClaudeSlot 对两条用量通道的取舍。夹具取自真机实测（账号信息已换成假的）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  claudeChildEnv,
  parseClaudeAccount,
  parseClaudeModels,
  parseClaudeRateLimitEvent,
  parseClaudeRateLimits,
  readClaudeSlot,
} from '../providers/runtime/claude-sdk.js'
import { normalizeWindow } from '../core/inventory.js'
import { createRuntimeProviders } from '../providers/runtime/index.js'
import { NO_RUNTIME_COMMANDS } from './kimi-harness.mjs'
import { DECOYS, PARENT, PASSING } from './fixtures/child-env.mjs'

const recorded = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/claude-usage.json', import.meta.url)), 'utf8'))
const USAGE_METHOD = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'

test('额度：服务端的行按 kind 归类，两条通道解析结果一致', () => {
  const fromMethod = parseClaudeRateLimits(recorded.usageMethod.rate_limits)
  const fromReport = parseClaudeRateLimits(recorded.usageReport.rate_limits)
  assert.deepEqual(fromMethod.map((w) => [w.kind, w.scope ?? null, w.usedPercent]), [['5h', null, 4], ['weekly', null, 27], ['weekly', 'fable', 16]])
  assert.deepEqual(fromReport.map((w) => [w.kind, w.scope ?? null, w.usedPercent]), fromMethod.map((w) => [w.kind, w.scope ?? null, w.usedPercent]))
  // 重置时刻是 ISO 字符串，归一后仍是同一时刻。
  assert.equal(normalizeWindow(fromMethod[0]).resetsAt, '2026-11-25T19:49:59.906Z')
})

test('额度：没有行时退回按窗口命名的字段；什么都没有就是读不到', () => {
  const { limits, ...legacy } = recorded.usageMethod.rate_limits
  assert.ok(Array.isArray(limits))
  assert.deepEqual(parseClaudeRateLimits(legacy).map((w) => [w.kind, w.scope ?? null, w.usedPercent]), [['5h', null, 4], ['weekly', null, 27], ['weekly', 'fable', 16]])
  assert.deepEqual(
    parseClaudeRateLimits({ five_hour: { utilization: 10, resets_at: null }, seven_day_opus: { utilization: 55, resets_at: null } }).map((w) => [w.kind, w.scope ?? null, w.usedPercent, w.resetsAt]),
    [['5h', null, 10, null], ['weekly', 'opus', 55, null]],
  )
  assert.throws(() => parseClaudeRateLimits(null), { code: 'QUOTA_UNAVAILABLE' })
  assert.throws(() => parseClaudeRateLimits({ limits: [] }), { code: 'QUOTA_UPSTREAM_ERROR' })
  assert.throws(() => parseClaudeRateLimits({ five_hour: { utilization: null, resets_at: null } }), { code: 'QUOTA_UPSTREAM_ERROR' })
})

test('额度：不认识的行不硬套周期', () => {
  const windows = parseClaudeRateLimits({ limits: [
    { kind: 'monthly_spend', group: 'spend', percent: 12, resets_at: null },
    { kind: 'weekly_scoped', group: 'weekly', percent: 5, resets_at: null, scope: null },
    { kind: 'weekly_surface', group: 'weekly', percent: 7, resets_at: null, scope: { surface: { display_name: 'Cowork' } } },
  ] })
  assert.deepEqual(windows.map((w) => [w.kind, w.scope]), [['unknown', 'monthly_spend'], ['weekly', 'weekly_scoped'], ['weekly', 'cowork']])
})

test('账号：邮箱与套餐；没登录、用 API key 的目录分别给出各自的原因', () => {
  assert.deepEqual(parseClaudeAccount(recorded.init.account), { email: 'someone@example.com', plan: 'team' })
  assert.deepEqual(parseClaudeAccount(recorded.init.account, 'max'), { email: 'someone@example.com', plan: 'max' })
  assert.throws(() => parseClaudeAccount({ tokenSource: 'none', apiProvider: 'firstParty' }), { code: 'QUOTA_AUTH_REQUIRED' })
  assert.throws(() => parseClaudeAccount({ apiKeySource: 'ANTHROPIC_API_KEY', apiProvider: 'firstParty' }), { code: 'QUOTA_UNAVAILABLE' })
})

test('模型目录：去掉 default 这个指针，保留别名对应的真实模型 id', () => {
  const models = parseClaudeModels(recorded.init.models)
  assert.equal(models.length, 13)
  assert.ok(!models.some((model) => model.id === 'default'))
  assert.deepEqual(models[0], { id: 'opus', label: 'Opus 5.5', resolved: 'claude-opus-5-5' })
  assert.throws(() => parseClaudeModels(undefined), { code: 'QUOTA_UPSTREAM_ERROR' })
})

test('会话里的额度事件：一次给出多个窗口，小数换成百分比，重置时刻是秒', () => {
  const windows = parseClaudeRateLimitEvent(recorded.rateLimitEvent)
  assert.deepEqual(windows, [
    { kind: 'five_hour', usedPercent: 3, resetsAt: 1795636200, status: 'allowed' },
    { kind: 'seven_day', usedPercent: 26, resetsAt: 1796130000, status: 'allowed' },
  ])
  assert.deepEqual(windows.map((w) => normalizeWindow(w).kind), ['5h', 'weekly'])
  assert.equal(normalizeWindow(windows[0]).resetsAt, '2026-11-25T19:50:00.000Z')
  // 没有 unifiedWindows 时，只有事件本身描述的那个窗口。
  assert.deepEqual(parseClaudeRateLimitEvent({ status: 'rejected', rateLimitType: 'seven_day_opus', utilization: 1, resetsAt: 1796130000 }), [
    { kind: 'seven_day_opus', usedPercent: 100, resetsAt: 1796130000, status: 'rejected' },
  ])
  assert.deepEqual(parseClaudeRateLimitEvent({ status: 'allowed' }), [])
})

test('子进程环境：继承来的 Claude / Anthropic 变量不带入，只按槽位给登录目录', () => {
  const base = { PATH: '/bin', HOME: '/h', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't', EMPTY: undefined }
  assert.deepEqual(claudeChildEnv(base, null), { PATH: '/bin', HOME: '/h', CLAUDE_AGENT_SDK_CLIENT_APP: 'forge-subscription/0.1.0' })
  assert.equal(claudeChildEnv(base, '/slots/b').CLAUDE_CONFIG_DIR, '/slots/b')
  // 缺省槽沿用启动 DSH 时指定的登录目录。
  assert.equal(claudeChildEnv({ ...base, CLAUDE_CONFIG_DIR: '/custom' }, null).CLAUDE_CONFIG_DIR, '/custom')
  assert.equal(claudeChildEnv({ ...base, CLAUDE_CONFIG_DIR: '/custom' }, '/slots/b').CLAUDE_CONFIG_DIR, '/slots/b')
})

test('S1 子进程环境是白名单：别家的 key、别的号的引用名、DSH 的变量、随便起名的都不带，放行名单上的原样在，再盖上自己设的', () => {
  const app = { CLAUDE_AGENT_SDK_CLIENT_APP: 'forge-subscription/0.1.0' }
  assert.deepEqual(claudeChildEnv(PARENT, '/nonexistent/slots/b'), { ...PASSING, ...app, CLAUDE_CONFIG_DIR: '/nonexistent/slots/b' })
  // 缺省槽：没有登录目录可给，就只有名单上的与标识
  assert.deepEqual(claudeChildEnv(PARENT, null), { ...PASSING, ...app })
  // 长期 token 账号：这个号自己的 token 由这一处设，盖过继承来的那个
  assert.deepEqual(claudeChildEnv(PARENT, '/nonexistent/slots/t', { oauthToken: 'invented-own-token' }),
    { ...PASSING, ...app, CLAUDE_CONFIG_DIR: '/nonexistent/slots/t', CLAUDE_CODE_OAUTH_TOKEN: 'invented-own-token' })
  // 缺省槽沿用传进来的环境里已有的登录目录（行为不变），别的照样不带
  const custom = claudeChildEnv({ ...PARENT, CLAUDE_CONFIG_DIR: '/nonexistent/custom' }, null)
  assert.deepEqual(custom, { ...PASSING, ...app, CLAUDE_CONFIG_DIR: '/nonexistent/custom' })
  assert.deepEqual(Object.keys(DECOYS).filter((name) => name in custom), [])
})

/** 一个假的 SDK：记录收到的选项与消息，按脚本回应。 */
function fakeSdk(script) {
  const seen = { options: null, sent: [], closed: 0 }
  const sdk = {
    query({ prompt, options }) {
      seen.options = options
      const q = {
        initializationResult: async () => {
          if (script.hang) await new Promise(() => {})
          return script.init
        },
        close() { seen.closed += 1; script.onClose?.() },
        async *[Symbol.asyncIterator]() {
          for await (const message of prompt) {
            seen.sent.push(message.message.content)
            for (const reply of script.replies ?? []) yield reply
          }
        },
      }
      if (script.usage !== undefined) q[USAGE_METHOD] = async (opts) => { seen.usageOpts = opts; if (script.usage instanceof Error) throw script.usage; return script.usage }
      return q
    },
  }
  return { sdk, seen }
}

const baseOptions = (sdk) => ({ configDir: null, env: { PATH: '/bin', CLAUDECODE: '1' }, cwd: '/tmp', timeoutMs: 1000, loadSdk: async () => sdk })

test('readClaudeSlot：有 usage 方法时用它（跳过本机会话扫描），不发任何消息', async () => {
  const { sdk, seen } = fakeSdk({ init: recorded.init, usage: recorded.usageMethod })
  const read = await readClaudeSlot(baseOptions(sdk))
  assert.deepEqual(read.account, { email: 'someone@example.com', plan: 'team' })
  assert.equal(read.models.length, 13)
  assert.deepEqual(read.windows.map((w) => w.kind), ['5h', 'weekly', 'weekly'])
  assert.deepEqual(seen.usageOpts, { skipBehaviors: true })
  assert.deepEqual(seen.sent, [])
  assert.equal(seen.closed, 1)
  // 隔离：不读设置、不留会话、不带工具；环境里没有继承来的 Claude 变量。
  assert.deepEqual(seen.options.settingSources, [])
  assert.equal(seen.options.persistSession, false)
  assert.deepEqual(seen.options.tools, [])
  assert.equal(seen.options.env.CLAUDECODE, undefined)
})

test('S1 读数这一路（经 runtime 表 → readClaudeSlot → SDK）：交给 SDK 的环境只有放行名单与自己设的；长期 token 账号带它自己的 token', async () => {
  const { sdk, seen } = fakeSdk({ init: recorded.init, usage: recorded.usageMethod })
  const { claude } = createRuntimeProviders({ env: PARENT, commands: NO_RUNTIME_COMMANDS, loadClaudeSdk: async () => sdk })
  const app = { CLAUDE_AGENT_SDK_CLIENT_APP: 'forge-subscription/0.1.0' }
  await claude.quota('/nonexistent/slots/b', { timeoutMs: 1000 })
  assert.deepEqual(seen.options.env, { ...PASSING, ...app, CLAUDE_CONFIG_DIR: '/nonexistent/slots/b' })
  await claude.quota('/nonexistent/slots/t', { timeoutMs: 1000, oauthToken: 'invented-own-token' })
  assert.deepEqual(seen.options.env, { ...PASSING, ...app, CLAUDE_CONFIG_DIR: '/nonexistent/slots/t', CLAUDE_CODE_OAUTH_TOKEN: 'invented-own-token' })
  await claude.models('/nonexistent/slots/b', { timeoutMs: 1000 })
  assert.deepEqual(seen.options.env, { ...PASSING, ...app, CLAUDE_CONFIG_DIR: '/nonexistent/slots/b' })
})

test('readClaudeSlot：usage 方法不存在或失败时，改发 /usage 并读结构化的 usage_report', async () => {
  const replies = [{ type: 'assistant', message: { content: [{ type: 'text', text: '…' }] }, usage_report: recorded.usageReport }, { type: 'result', subtype: 'success', num_turns: 0 }]
  for (const usage of [undefined, new Error('renamed')]) {
    const { sdk, seen } = fakeSdk({ init: recorded.init, usage, replies })
    const read = await readClaudeSlot(baseOptions(sdk))
    assert.deepEqual(seen.sent, ['/usage'])
    assert.deepEqual(read.windows.map((w) => [w.kind, w.usedPercent]), [['5h', 4], ['weekly', 27], ['weekly', 16]])
    // 这条通道不带 subscription_type：套餐取自账号信息。
    assert.equal(read.account.plan, 'team')
  }
})

test('readClaudeSlot：没登录就不去问额度；没有结构化数据、超时、没装 SDK 都如实失败', async () => {
  const notLoggedIn = fakeSdk({ init: { account: { tokenSource: 'none' }, models: recorded.init.models }, usage: recorded.usageMethod })
  await assert.rejects(readClaudeSlot(baseOptions(notLoggedIn.sdk)), { code: 'QUOTA_AUTH_REQUIRED' })
  assert.equal(notLoggedIn.seen.usageOpts, undefined)
  assert.equal(notLoggedIn.seen.closed, 1)

  const textOnly = fakeSdk({ init: recorded.init, replies: [{ type: 'assistant', message: { content: [{ type: 'text', text: 'Current session: 2% used' }] } }, { type: 'result' }] })
  await assert.rejects(readClaudeSlot(baseOptions(textOnly.sdk)), { code: 'QUOTA_UPSTREAM_ERROR' })

  const apiKey = fakeSdk({ init: recorded.init, usage: { subscription_type: null, rate_limits_available: false, rate_limits: null } })
  await assert.rejects(readClaudeSlot(baseOptions(apiKey.sdk)), { code: 'QUOTA_UNAVAILABLE' })

  const hanging = fakeSdk({ hang: true })
  await assert.rejects(readClaudeSlot({ ...baseOptions(hanging.sdk), timeoutMs: 30 }), { code: 'QUOTA_UPSTREAM_UNREACHABLE' })

  await assert.rejects(readClaudeSlot({ ...baseOptions(null), loadSdk: async () => { throw Object.assign(new Error('没有安装'), { code: 'QUOTA_UPSTREAM_UNREACHABLE' }) } }), { code: 'QUOTA_UPSTREAM_UNREACHABLE' })
})

test('readClaudeSlot：只要目录时不问额度', async () => {
  const { sdk, seen } = fakeSdk({ init: recorded.init, usage: recorded.usageMethod })
  const read = await readClaudeSlot({ ...baseOptions(sdk), want: { usage: false } })
  assert.equal(read.windows, undefined)
  assert.equal(read.models.length, 13)
  assert.equal(seen.usageOpts, undefined)
})
