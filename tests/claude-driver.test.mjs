// @ts-check
// ClaudeDriver 一（claude-bridge 方案 B7）：选项、Claude 的环境、进程内 MCP、接假 SDK 跑驱动契约。全部经 tests/fakes/scripted-claude-sdk.js 的
// 假 SDK 与假 spawn：不起进程、不连网、不载入真 SDK、不写盘；令牌、账号、路径都是编的。
// ClaudeDriver 二（B8，文件后半）：E4 的 119 份夹具在假 SDK 上原样重放，每份都落到方案 3.4 表对的那一行（驱动交的码与范围、经块写出后
// DSH 看到的结束、号池该做什么）；G22 对 E1(e) 记下的每种形状；拒答、max_tokens、半截流（G39）、超额在用。
//   - 3.3 表每一项有断言（含 ENABLE_TOOL_SEARCH=false、CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=1；MCP_CONNECTION_NONBLOCKING 不出现；
//     DSH 给了档位才有 effort），起 query() 之前的运行时守门（assertProductOptions）对每一项改坏都拒绝；
//   - 产品接线下给子进程的环境里没有任何 ANTHROPIC_*（DSH 进程的环境里放满了也没有）；
//   - 令牌只进交给 SDK 的环境，不进命令行参数；驱动与会话持有的对象（连私有字段、Map、Promise 的结果，经 inspector 逐个展开）、
//     交出的事件、抛出的错误里都搜不到它；
//   - 进程内 MCP：工具表带只读标注与两项 _meta，名字规整、超长截断，canUseTool 只放这次表里的 mcp__dsh__*，timeout 是挂起时限 + 10 分钟；
//   - 事件的基本成形（usage 用本次采样的、不用 result 的；挂起中的插话是 'next'）、forceKill、rss。
//   - SDK 载不到、自带的 CLI 不是 2.1.332 时 open 以 NO_ADAPTER 拒绝（G24、G25）；加载器本身不载入（它字面 import 官方 SDK）。
//   - G16：tsconfig.json 的程序里没有加载器与两个 SDK 的声明；装了两个 SDK 时 tsconfig.sdk.json 的程序 0 错（核手写类型对得上真类型）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Session } from 'node:inspector/promises'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { run as runDriverContract } from './contracts/runtime-driver.contract.js'
import {
  ClaudeDriver, ClaudeSession, CLAUDE_TRAITS, CLIENT_APP, DEFAULT_SUSPEND_MS, FIXED_ENV, NO_ADAPTER, OPTION_KEYS, PINNED_CLAUDE_CODE_VERSION, PROJECT_DIR_PREFIX,
  SESSION_TITLE, UNSET_ENV, assertProductOptions, checkClaudeSdk, claudeEnv, claudeQueryOptions,
} from '../bridge/drivers/claude.js'
import { MAX_NATIVE_NAME_LENGTH, MAX_RESULT_SIZE_CHARS, MCP_TIMEOUT_MARGIN_MS, NATIVE_TOOL_PREFIX, createDshMcpServer, mcpToolList } from '../bridge/drivers/claude-mcp.js'
import {
  ACCOUNT_WIDE_WINDOWS, ORG_POLICY_LIMIT_PREFIXES, USAGE_LIMIT_ERROR_PREFIXES, checkAccountSource, classifyResult, describeAccount,
} from '../bridge/drivers/claude-failures.js'
import { ChunkWriter } from '../bridge/chunks.js'
import { poolAction, toRuntimeFailure } from '../bridge/failures.js'
import { toolNameTable } from '../bridge/tools.js'
import {
  FakeMcpServer, FAKE_ACCOUNT, FAKE_CALL_TOOL, FAKE_LIST_TOOLS, FAKE_TOKEN_ACCOUNT, createScriptedClaudeSdk, fakeSpawn, fixtureScript, fixtureTurn, rateLimitEvent,
  resultSuccess, streamEvent, textSampling, toolSampling,
} from './fakes/scripted-claude-sdk.js'

/** @import { OpenSpec, NativeEvent, NativeSession, ToolSpec } from '../types/runtime-driver.js' */
/** @import { ClaudeQueryOptions, ClaudeMessage } from '../types/claude-sdk.js' */
/** @import { DriverScenario } from './contracts/runtime-driver.contract.js' */
/** @import { ClaudeFixture, FakeStep, ScriptedClaudeSdkOptions } from './fakes/scripted-claude-sdk.js' */

const WAIT_MS = 2000
const INSTANCE = 'inst-0001'
const CWD = '/nonexistent/forge-state/runtime-cwd'
/** 编的令牌：每次跑都不同，测试里只按值搜它。 */
const TOKEN = 'fixture-oauth-token-' + randomBytes(12).toString('hex')

/** DSH 进程的环境：白名单上的几个，加上一堆不该进子进程的。 */
const HOSTILE_PARENT = Object.freeze({
  PATH: '/usr/bin:/bin', HOME: '/nonexistent/home', LANG: 'C.UTF-8', TMPDIR: '/nonexistent/tmp',
  ANTHROPIC_API_KEY: 'fixture-api-key', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', ANTHROPIC_AUTH_TOKEN: 'fixture-auth', anthropic_model: 'x',
  CLAUDE_CONFIG_DIR: '/nonexistent/other-config', CLAUDE_CODE_OAUTH_TOKEN: 'fixture-inherited-token', CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1',
  MCP_CONNECTION_NONBLOCKING: 'true', MCP_TOOL_TIMEOUT: '1', MAX_MCP_OUTPUT_TOKENS: '1', ENABLE_TOOL_SEARCH: 'true',
  CLAUDE_CODE_MAX_RETRIES: '0', CLAUDE_ENABLE_STREAM_WATCHDOG: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_AGENT_SDK_CLIENT_APP: 'someone-else/9',
})

/** @type {ToolSpec[]} */
const TOOLS = [
  { name: 'read', description: '读一个文件', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'web.search', description: '搜', inputSchema: { type: 'object', properties: {} } },
]

/** @param {Partial<OpenSpec>} [over] @returns {OpenSpec} */
const specOf = (over = {}) => ({
  account: { accountId: 'claude:fake-0', configDir: '/nonexistent/claude-slots/fake-0', auth: 'login' },
  model: 'claude-sonnet-5-5',
  system: '测试：系统提示',
  tools: TOOLS,
  seed: [],
  start: { prompt: [{ type: 'text', text: '测试：第一句' }] },
  ...over,
})

/**
 * 一个接假 SDK 的驱动。
 * @param {ScriptedClaudeSdkOptions} script
 * @param {{ parentEnv?: Record<string, string | undefined>, suspendMs?: number, initTimeoutMs?: number, resolveToken?: (accountId: string) => Promise<string> }} [options]
 */
function rig(script, options = {}) {
  const sdk = createScriptedClaudeSdk(script)
  const spawn = fakeSpawn()
  /** @type {string[]} */
  const tokenAsks = []
  const driver = new ClaudeDriver({
    loadSdk: sdk.loadSdk,
    resolveToken: options.resolveToken ?? (async (accountId) => { tokenAsks.push(accountId); return TOKEN }),
    instanceId: INSTANCE,
    runtimeCwd: CWD,
    parentEnv: options.parentEnv ?? HOSTILE_PARENT,
    spawn: spawn.spawn,
    ...(options.suspendMs === undefined ? {} : { suspendMs: options.suspendMs }),
    ...(options.initTimeoutMs === undefined ? {} : { initTimeoutMs: options.initTimeoutMs }),
  })
  return { driver, sdk, spawn, tokenAsks }
}

/** 开一个会话，测试完关掉。 @param {import('node:test').TestContext} t @param {ClaudeDriver} driver @param {OpenSpec} spec */
async function openFor(t, driver, spec) {
  const session = /** @type {ClaudeSession} */ (await driver.open(spec))
  t.after(() => session.close())
  return session
}

/** 限时读到 stop 为止。 @param {NativeSession} session @param {(event: NativeEvent) => boolean} stop */
async function readUntil(session, stop) {
  const iterator = session.events[Symbol.asyncIterator]()
  /** @type {NativeEvent[]} */
  const events = []
  for (let i = 0; i < 1000; i += 1) {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('等事件超时：' + JSON.stringify(events))), WAIT_MS) })
    const result = /** @type {IteratorResult<NativeEvent>} */ (await Promise.race([iterator.next(), late]).finally(() => clearTimeout(timer)))
    if (result.done) return events
    events.push(result.value)
    if (stop(result.value)) return events
  }
  throw new Error('读了 1000 个事件还没到头')
}

const turnEnd = (/** @type {NativeEvent} */ event) => event.type === 'turn-end' || event.type === 'dead'

/** 限时等一个承诺：该当场答的没答，判失败而不是挂住。 @template T @param {Promise<T>} promise @param {string} what @returns {Promise<T>} */
async function within(promise, what) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('没有当场答：' + what)), WAIT_MS) })
  return /** @type {T} */ (await Promise.race([promise, late]).finally(() => clearTimeout(timer)))
}

/** 等一个条件成立（有上限）。 @param {() => boolean} ok @param {string} what */
async function until(ok, what) {
  for (let i = 0; i < 200; i += 1) {
    if (ok()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('等不到：' + what)
}

// ── 驱动契约：接假 SDK 的 ClaudeDriver（ScriptedDriver 那一份在 tests/bridge-contracts.test.mjs） ──

/** 契约的三个剧本写成假 SDK 的回合。 @type {Record<DriverScenario, FakeStep[][]>} */
const SCENARIOS = {
  text: [[...textSampling('契约：第一段'), resultSuccess()], [...textSampling('契约：第二段'), resultSuccess()]],
  tool: [[
    ...toolSampling([{ id: 'toolu_contract_1', name: NATIVE_TOOL_PREFIX + 'read', input: { path: 'a.txt' } }], { thinking: '先读文件' }),
    ...textSampling('契约：读到了'), resultSuccess(),
  ]],
  silent: [[{ pause: 'silent' }]],
}

runDriverContract('ClaudeDriver（接假 SDK）', async (_t, scenario) => {
  const { driver } = rig({ turns: SCENARIOS[scenario] })
  return { driver, spec: specOf() }
})

// ── 3.3 表 ──

test('3.3 表：交给 query() 的选项逐项照表，没有别的键（不用会话存储、不设 fallbackModel、maxTurns）', async (t) => {
  const { driver, sdk } = rig({ turns: [[{ pause: 'silent' }]] })
  await openFor(t, driver, specOf())
  const options = sdk.queries[0].options
  assert.deepEqual(Object.keys(options).sort(), OPTION_KEYS.filter((key) => key !== 'effort').sort())
  assert.equal(options.permissionMode, 'default')
  assert.deepEqual(options.tools, [])
  assert.deepEqual(options.settingSources, [])
  assert.deepEqual(options.skills, [])
  assert.equal(options.strictMcpConfig, true)
  assert.equal(options.includePartialMessages, true)
  assert.equal(options.title, SESSION_TITLE)
  assert.deepEqual(options.thinking, { type: 'adaptive', display: 'summarized' })
  assert.deepEqual(options.systemPrompt, { type: 'custom', prompt: '测试：系统提示', snapshot: false })
  assert.deepEqual(options.settings, { autoCompactEnabled: false, autoMemoryEnabled: false, switchModelsOnFlag: false, autoContinueAtUsageLimit: false })
  assert.equal(options.model, 'claude-sonnet-5-5')
  assert.equal(options.cwd, CWD)
  assert.deepEqual(Object.keys(options.mcpServers), ['dsh'])
  assert.equal(options.mcpServers.dsh.type, 'sdk')
  assert.equal(options.mcpServers.dsh.name, 'dsh')
  assert.equal(options.mcpServers.dsh.timeout, DEFAULT_SUSPEND_MS + MCP_TIMEOUT_MARGIN_MS)
  assert.ok(options.mcpServers.dsh.instance instanceof FakeMcpServer)
  assert.equal('effort' in options, false, 'DSH 没给档位就不该有 effort')
  assert.equal('fallbackModel' in options, false)
  assert.equal('resume' in options, false)
})

test('3.3 表：DSH 给了档位才有 effort，原样进；SDK 不收的档位以 UNSUPPORTED_OPTION 拒绝、不起会话', async (t) => {
  const { driver, sdk } = rig({ turns: [[{ pause: 'silent' }]] })
  await openFor(t, driver, specOf({ effort: 'xhigh' }))
  assert.equal(sdk.queries[0].options.effort, 'xhigh')
  assert.deepEqual(sdk.queries[0].spawns[0].args.slice(-2), ['--effort', 'xhigh'])
  await assert.rejects(driver.open(specOf({ effort: 'minimal' })), { code: 'UNSUPPORTED_OPTION' })
  assert.equal(sdk.queries.length, 1, '拒绝的档位不该起会话')
})

test('3.3 表：子进程环境——桥设的各项（含 ENABLE_TOOL_SEARCH=false、CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=1），MCP_CONNECTION_NONBLOCKING 与官方缺省的几项不出现', async (t) => {
  const { driver, sdk, spawn } = rig({ turns: [[{ pause: 'silent' }]] })
  await openFor(t, driver, specOf())
  const env = sdk.queries[0].options.env
  assert.equal(env.ENABLE_TOOL_SEARCH, 'false')
  assert.equal(env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK, '1')
  assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1')
  assert.equal(env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS, '0')
  assert.equal(env.CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK, '1')
  assert.equal(env.MAX_MCP_OUTPUT_TOKENS, '200000')
  assert.equal(env.CLAUDE_CONFIG_DIR, '/nonexistent/claude-slots/fake-0', '槽目录不是继承来的那个')
  assert.equal(env.CLAUDE_CODE_PROJECT_DIR_NAME, PROJECT_DIR_PREFIX + INSTANCE)
  const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
  assert.equal(env.CLAUDE_AGENT_SDK_CLIENT_APP, 'forge-subscription/' + version)
  assert.equal(CLIENT_APP, 'forge-subscription/' + version)
  for (const name of ['MCP_CONNECTION_NONBLOCKING', 'CLAUDE_ENABLE_STREAM_WATCHDOG', 'CLAUDE_CODE_MAX_RETRIES', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'MCP_TOOL_TIMEOUT', 'CLAUDE_CODE_RESUME_INTERRUPTED_TURN', 'CLAUDE_CODE_OAUTH_TOKEN']) {
    assert.equal(name in env, false, name + ' 不该在子进程环境里')
  }
  assert.deepEqual(env.PATH, HOSTILE_PARENT.PATH)
  // 子进程真拿到的就是这一份（spawn 原样交出）。
  assert.deepEqual(spawn.calls[0].env, env)
  assert.deepEqual(spawn.calls[0].stdio, ['pipe', 'pipe', 'ignore'])
})

test('产品接线下给子进程的环境里没有任何 ANTHROPIC_*（DSH 进程的环境里放满了也没有）；驱动自己设的也不许', async (t) => {
  for (const auth of /** @type {const} */ (['login', 'token'])) {
    const { driver, sdk, spawn } = rig({ turns: [[{ pause: 'silent' }]] })
    await openFor(t, driver, specOf({ account: { accountId: 'claude:fake-1', configDir: '/nonexistent/claude-slots/fake-1', auth } }))
    for (const env of [sdk.queries[0].options.env, spawn.calls[0].env]) {
      assert.deepEqual(Object.keys(env).filter((name) => /^anthropic_/i.test(name)), [], auth)
    }
  }
  // 起 query() 之前的守门：环境里混进一个 ANTHROPIC_* 就不起。
  const options = claudeQueryOptionsFor({})
  options.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9'
  assert.throws(() => assertProductOptions(options), /ANTHROPIC_BASE_URL/)
})

/** 一份合规的选项（直接调 claudeQueryOptions，给 assertProductOptions 的表用）。 @param {Partial<OpenSpec>} over */
function claudeQueryOptionsFor(over) {
  const names = toolNameTable(TOOLS.map((tool) => tool.name), { maxLength: MAX_NATIVE_NAME_LENGTH })
  const session = new ClaudeSession(names, fakeSpawn().spawn)
  return claudeQueryOptions({
    spec: specOf(over),
    env: claudeEnv({ parentEnv: HOSTILE_PARENT, configDir: '/nonexistent/claude-slots/fake-0', instanceId: INSTANCE }),
    cwd: CWD,
    mcpServer: createDshMcpServer({ Server: FakeMcpServer, ListToolsRequestSchema: FAKE_LIST_TOOLS, CallToolRequestSchema: FAKE_CALL_TOOL }, { tools: [], onCall: session.onCall, timeoutMs: 60_000 }),
    canUseTool: session.canUseTool,
    spawnClaudeCodeProcess: session.spawnClaudeCodeProcess,
  })
}

test('运行时守门 assertProductOptions：合规的过；3.3 表每一项改坏一处都拒绝，驱动不起会话', async () => {
  assert.doesNotThrow(() => assertProductOptions(claudeQueryOptionsFor({})))
  assert.doesNotThrow(() => assertProductOptions(claudeQueryOptionsFor({ effort: 'high' })))
  /** @type {Array<[string, (options: any) => void]>} */
  const breaks = [
    ['permissionMode', (o) => { o.permissionMode = 'auto' }],
    ['tools', (o) => { o.tools = ['Bash'] }],
    ['settingSources', (o) => { o.settingSources = ['user'] }],
    ['skills', (o) => { delete o.skills }],
    ['strictMcpConfig', (o) => { o.strictMcpConfig = false }],
    ['includePartialMessages', (o) => { o.includePartialMessages = false }],
    ['title', (o) => { o.title = 'other' }],
    ['thinking', (o) => { o.thinking = { type: 'adaptive' } }],
    ['systemPrompt snapshot', (o) => { o.systemPrompt = { ...o.systemPrompt, snapshot: true } }],
    ['settings autoMemoryEnabled', (o) => { o.settings = { ...o.settings, autoMemoryEnabled: true } }],
    ['settings switchModelsOnFlag', (o) => { o.settings = { ...o.settings, switchModelsOnFlag: true } }],
    ['settings autoContinueAtUsageLimit', (o) => { o.settings = { ...o.settings, autoContinueAtUsageLimit: true } }],
    ['settings autoCompactEnabled', (o) => { o.settings = { ...o.settings, autoCompactEnabled: true } }],
    ['fallbackModel', (o) => { o.fallbackModel = 'claude-haiku-4-5' }],
    ['persistSession', (o) => { o.persistSession = false }],
    ['effort', (o) => { o.effort = 'minimal' }],
    ['canUseTool', (o) => { delete o.canUseTool }],
    ['mcpServers 多一个', (o) => { o.mcpServers = { ...o.mcpServers, other: { type: 'stdio', command: 'x' } } }],
    ['mcpServers timeout', (o) => { o.mcpServers.dsh.timeout = 10 }],
    ['ANTHROPIC_* 进环境', (o) => { o.env.ANTHROPIC_API_KEY = 'x' }],
    ['ENABLE_TOOL_SEARCH', (o) => { delete o.env.ENABLE_TOOL_SEARCH }],
    ['CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK', (o) => { o.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK = '0' }],
    ['CLAUDE_CODE_DISABLE_AUTO_MEMORY', (o) => { delete o.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY }],
    ['CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS', (o) => { o.env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = '120000' }],
    ['CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK', (o) => { delete o.env.CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK }],
    ['MAX_MCP_OUTPUT_TOKENS', (o) => { o.env.MAX_MCP_OUTPUT_TOKENS = '25000' }],
    ['MCP_CONNECTION_NONBLOCKING', (o) => { o.env.MCP_CONNECTION_NONBLOCKING = 'false' }],
    ['CLAUDE_CODE_MAX_RETRIES', (o) => { o.env.CLAUDE_CODE_MAX_RETRIES = '0' }],
    ['CLAUDE_CONFIG_DIR', (o) => { delete o.env.CLAUDE_CONFIG_DIR }],
    ['CLAUDE_AGENT_SDK_CLIENT_APP', (o) => { o.env.CLAUDE_AGENT_SDK_CLIENT_APP = 'claude-cli/2.1.332' }],
    ['CLAUDE_CODE_PROJECT_DIR_NAME', (o) => { delete o.env.CLAUDE_CODE_PROJECT_DIR_NAME }],
  ]
  for (const [what, breakIt] of breaks) {
    const options = /** @type {any} */ (claudeQueryOptionsFor({}))
    breakIt(options)
    assert.throws(() => assertProductOptions(options), { name: 'BridgeError' }, what + ' 改坏了没拒绝')
  }
  for (const name of UNSET_ENV) {
    const options = claudeQueryOptionsFor({})
    options.env[name] = '1'
    assert.throws(() => assertProductOptions(options), { name: 'BridgeError' }, name)
  }
  for (const name of Object.keys(FIXED_ENV)) {
    const options = claudeQueryOptionsFor({})
    delete options.env[name]
    assert.throws(() => assertProductOptions(options), { name: 'BridgeError' }, name)
  }
})

// ── 令牌 ──

/** inspector 取根对象时用的全局名（测完删掉）。 */
const SCAN_KEY = '__forgeTokenScan'

/**
 * 经 inspector 把 roots 能够到的东西逐个展开（自有属性含不可枚举的、私有字段、Map 与 Set 的条目、Promise 的结果），收集所有字符串与属性名。
 * 不展开原型链与闭包；遇到 skip 里的类（SDK 那一边的对象，令牌本来就交给它）就停。数量有上限，超了就判不过（不悄悄只搜一半）。
 * @param {unknown[]} roots @param {string[]} skip
 */
async function reachableStrings(roots, skip) {
  const session = new Session()
  session.connect()
  const key = SCAN_KEY
  // 前导分号：这一行以括号开头。
  ;/** @type {any} */ (globalThis)[SCAN_KEY] = { roots, ids: new WeakMap(), next: 0 }
  /** @type {string[]} */
  const strings = []
  /** @type {Set<number>} */
  const seen = new Set()
  let visited = 0
  const identify = `function () { const s = globalThis[${JSON.stringify(key)}]; let id = s.ids.get(this); if (id === undefined) { id = ++s.next; s.ids.set(this, id) } return id }`
  /** @param {any} remote */
  const visit = async (remote) => {
    if (remote === undefined || remote === null) return
    if (remote.type === 'string') return void strings.push(remote.value)
    if (remote.objectId === undefined || (remote.type !== 'object' && remote.type !== 'function')) return
    if (skip.includes(remote.className)) return
    const called = /** @type {any} */ (await session.post('Runtime.callFunctionOn', { objectId: remote.objectId, functionDeclaration: identify, returnByValue: true }))
    const id = called.result.value
    if (typeof id !== 'number' || seen.has(id)) return
    seen.add(id)
    visited += 1
    if (visited > 20_000) throw new Error('能够到的对象太多，没搜完')
    const props = /** @type {any} */ (await session.post('Runtime.getProperties', { objectId: remote.objectId, ownProperties: true, accessorPropertiesOnly: false, generatePreview: false }))
    for (const prop of props.result ?? []) {
      if (prop.name === '__proto__' || (remote.type === 'function' && prop.name === 'prototype')) continue
      strings.push(String(prop.name))
      await visit(prop.value)
    }
    for (const prop of props.privateProperties ?? []) await visit(prop.value)
    for (const prop of props.internalProperties ?? []) {
      if (prop.name === '[[Scopes]]' || prop.name === '[[Prototype]]' || prop.name === '[[FunctionLocation]]') continue
      await visit(prop.value)
    }
  }
  try {
    const evaluated = /** @type {any} */ (await session.post('Runtime.evaluate', { expression: 'globalThis[' + JSON.stringify(key) + '].roots' }))
    await visit(evaluated.result)
    return { strings, visited }
  } finally {
    delete /** @type {any} */ (globalThis)[SCAN_KEY]
    session.disconnect()
  }
}

/** 搜令牌的函数自己先过种子：藏在私有字段、Map、Set、Promise 结果、数组深处的都找得到。 */
class Hidden {
  #inner = new Map([['k', { list: [new Set([{ deep: Promise.resolve({ secret: TOKEN }) }])] }]])
  probe = () => this.#inner.size
}

test('令牌：只进交给 SDK 的环境（CLAUDE_CODE_OAUTH_TOKEN），不进命令行参数；驱动与会话持有的对象、交出的事件、抛出的错误里都搜不到', async (t) => {
  // 种子：搜法本身找得到藏起来的令牌，也停得住在 skip 的类上。
  const seeded = await reachableStrings([new Hidden()], [])
  assert.ok(seeded.strings.some((text) => text.includes(TOKEN)), '搜法找不到藏在私有字段里的令牌')

  const { driver, sdk, spawn, tokenAsks } = rig({
    turns: [[
      rateLimitEvent({ status: 'allowed', rateLimitType: 'five_hour' }),
      ...toolSampling([{ id: 'toolu_token_1', name: NATIVE_TOOL_PREFIX + 'read', input: { path: 'b.txt' } }], { thinking: '想' }),
      ...textSampling('答了'), resultSuccess(),
    ]],
  })
  const session = await openFor(t, driver, specOf({ account: { accountId: 'claude:token-1', configDir: '/nonexistent/claude-slots/token-1', auth: 'token' } }))
  assert.deepEqual(tokenAsks, ['claude:token-1'])
  const query = sdk.queries[0]
  assert.equal(query.options.env.CLAUDE_CODE_OAUTH_TOKEN, TOKEN, '令牌没交到 SDK 的环境里')
  assert.equal(spawn.calls[0].env.CLAUDE_CODE_OAUTH_TOKEN, TOKEN, '子进程的环境里没有令牌')
  assert.ok(!spawn.calls[0].args.some((arg) => arg.includes(TOKEN)), '令牌进了命令行参数')
  const { env: _env, ...rest } = query.options
  assert.ok(!JSON.stringify(rest).includes(TOKEN), '令牌进了环境以外的选项')

  const events = await readUntil(session, (event) => event.type === 'sampling-end')
  await session.answer('toolu_token_1', { text: 'b 的内容', isError: false })
  events.push(...await readUntil(session, turnEnd))
  assert.ok(!JSON.stringify(events).includes(TOKEN), '令牌进了事件')
  /** @type {unknown[]} */
  const errors = []
  for (const attempt of [() => session.answer('toolu_none', { text: 'x', isError: false }), () => driver.open(specOf({ effort: 'minimal', account: { accountId: 'claude:token-1', configDir: '/x', auth: 'token' } }))]) {
    try {
      await attempt()
    } catch (error) {
      errors.push(error)
    }
  }
  assert.equal(errors.length, 2)
  for (const error of errors) assert.ok(!JSON.stringify({ error, message: String(/** @type {Error} */ (error).message), stack: /** @type {Error} */ (error).stack }).includes(TOKEN))

  const { strings, visited } = await reachableStrings([driver, session, events, errors], ['ScriptedQuery'])
  t.diagnostic('展开了 ' + visited + ' 个对象')
  assert.ok(visited > 20, '展开得太少：' + visited)
  assert.ok(strings.includes('web_x2esearch'), '搜法没走进会话的私有字段（工具名表）')
  assert.deepEqual(strings.filter((text) => text.includes(TOKEN)), [], '驱动或会话持有令牌')
})

test('令牌：SDK 起会话时抛的错误里带着令牌，open 交出的错误把它遮掉；取不到令牌以 MISSING_CREDENTIAL 拒绝、不起会话', async () => {
  const leaky = rig({ turns: [], queryError: new Error('spawn failed with env CLAUDE_CODE_OAUTH_TOKEN=' + TOKEN) })
  const error = await leaky.driver.open(specOf({ account: { accountId: 'claude:token-2', configDir: '/x', auth: 'token' } })).then(() => null, (caught) => caught)
  assert.ok(error instanceof Error)
  assert.match(error.message, /<token>/)
  assert.ok(!JSON.stringify({ error, message: error.message, stack: error.stack, cause: String(error.cause) }).includes(TOKEN))

  const empty = rig({ turns: [] }, { resolveToken: async () => '' })
  await assert.rejects(empty.driver.open(specOf({ account: { accountId: 'claude:token-3', configDir: '/x', auth: 'token' } })), { code: 'MISSING_CREDENTIAL' })
  assert.equal(empty.sdk.queries.length, 0)
  const login = rig({ turns: [[{ pause: 'silent' }]] })
  const session = await login.driver.open(specOf())
  assert.deepEqual(login.tokenAsks, [], '登录账号不该去取令牌')
  await session.close()
})

// ── 进程内 MCP ──

test('进程内 MCP：tools/list 每件带 readOnlyHint、alwaysLoad、maxResultSizeChars 500000，参数原样；名字规整（mcp__dsh__ 前缀算在 64 里），超长截断', async (t) => {
  const long = 'x'.repeat(80)
  const tools = [...TOOLS, { name: long, description: '长', inputSchema: { type: 'object', properties: { a: { type: 'number' } } } }]
  const { driver, sdk } = rig({ turns: [[{ pause: 'silent' }]] })
  await openFor(t, driver, specOf({ tools }))
  const server = /** @type {FakeMcpServer} */ (/** @type {unknown} */ (sdk.queries[0].options.mcpServers.dsh.instance))
  assert.deepEqual(server.info, { name: 'dsh', version: '1.0.0' })
  assert.deepEqual(server.options, { capabilities: { tools: {} } })
  const { tools: listed } = await server.listTools()
  assert.deepEqual(listed.map((tool) => tool.name).slice(0, 2), ['read', 'web_x2esearch'])
  assert.equal(NATIVE_TOOL_PREFIX.length + listed[2].name.length, 64)
  for (const [i, tool] of listed.entries()) {
    assert.deepEqual(tool.annotations, { readOnlyHint: true })
    assert.deepEqual(tool._meta, { 'anthropic/alwaysLoad': true, 'anthropic/maxResultSizeChars': MAX_RESULT_SIZE_CHARS })
    assert.equal(tool.description, tools[i].description)
    assert.deepEqual(tool.inputSchema, tools[i].inputSchema)
  }
  assert.equal(MAX_RESULT_SIZE_CHARS, 500000)
  assert.deepEqual(mcpToolList([]), [])
})

test('进程内 MCP：timeout 是挂起回收时限 + 10 分钟；canUseTool 只放这次表里的 mcp__dsh__*；tools/call 不认得的工具、没带调用 id 的直接答错误', async (t) => {
  const { driver, sdk } = rig({ turns: [[{ pause: 'silent' }]] }, { suspendMs: 5 * 60 * 1000 })
  const session = await openFor(t, driver, specOf())
  const options = sdk.queries[0].options
  assert.equal(options.mcpServers.dsh.timeout, 15 * 60 * 1000)
  const signal = new AbortController().signal
  assert.deepEqual(await options.canUseTool('mcp__dsh__read', { path: 'a' }, { signal }), { behavior: 'allow', updatedInput: { path: 'a' } })
  assert.equal((await options.canUseTool('mcp__dsh__web_x2esearch', {}, { signal })).behavior, 'allow')
  for (const name of ['Bash', 'Read', 'mcp__dsh__write', 'mcp__other__read', 'mcp__dsh_read', 'mcp__dsh__']) {
    assert.equal((await options.canUseTool(name, {}, { signal })).behavior, 'deny', name)
  }
  const server = /** @type {FakeMcpServer} */ (/** @type {unknown} */ (options.mcpServers.dsh.instance))
  assert.deepEqual(await within(server.callTool({ name: 'write', arguments: {}, _meta: { 'claudecode/toolUseId': 'toolu_x' } }), '不认得的工具'), { content: [{ type: 'text', text: '不认得的工具：write' }], isError: true })
  const noId = await within(server.callTool({ name: 'read', arguments: {} }), '没带调用 id 的调用')
  assert.equal(noId.isError, true)
  // 没交出 tool-call 的调用 id，DSH 答不了（answer 拒绝）。
  await assert.rejects(session.answer('toolu_x', { text: 'x', isError: false }))
})

// ── 事件、插话、收尾 ──

test('一个带调用的回合：思考块、调用（名字换回 DSH 的）、usage 用本次采样的（不用 result 的累计）、额度原样交出；答复经 MCP 交回 CLI', async (t) => {
  const { driver, sdk } = rig({
    turns: [[
      rateLimitEvent({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1 }),
      ...toolSampling([
        { id: 'toolu_a', name: NATIVE_TOOL_PREFIX + 'read', input: { path: 'a.txt' } },
        { id: 'toolu_b', name: NATIVE_TOOL_PREFIX + 'web_x2esearch', input: {} },
      ], { thinking: '先查', inputTokens: 321, outputTokens: 45 }),
      ...textSampling('好了', { inputTokens: 400, outputTokens: 9 }), resultSuccess(),
    ]],
  })
  const session = await openFor(t, driver, specOf())
  const first = await readUntil(session, (event) => event.type === 'sampling-end')
  assert.deepEqual(first, [
    { type: 'quota', info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1 } },
    { type: 'block-start', block: 'reasoning' }, { type: 'reasoning', delta: '先查' }, { type: 'block-end' },
    { type: 'tool-call', id: 'toolu_a', name: 'read', args: { path: 'a.txt' } },
    { type: 'tool-call', id: 'toolu_b', name: 'web.search', args: {} },
    { type: 'usage', inputTokens: 321, outputTokens: 45, cacheReadTokens: 40, cacheWriteTokens: 5 },
    { type: 'sampling-end', callIds: ['toolu_a', 'toolu_b'] },
  ])
  await session.answer('toolu_b', { text: '搜到了', isError: true })
  await session.answer('toolu_a', { text: 'a 的内容', isError: false })
  const rest = await readUntil(session, turnEnd)
  assert.deepEqual(rest, [
    { type: 'block-start', block: 'text' }, { type: 'text', delta: '好了' }, { type: 'text', delta: '' }, { type: 'block-end' },
    { type: 'usage', inputTokens: 400, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0 },
    { type: 'sampling-end', callIds: [] },
    { type: 'turn-end', reason: 'stop' },
  ])
  const query = sdk.queries[0]
  assert.deepEqual(query.permissions, [{ toolName: 'mcp__dsh__read', behavior: 'allow' }, { toolName: 'mcp__dsh__web_x2esearch', behavior: 'allow' }])
  // MCP 调用按答复的先后落定（先答的 toolu_b）。
  assert.deepEqual(query.mcpCalls.map((call) => [call.id, call.name, call.result]).sort((x, y) => String(x[0]).localeCompare(String(y[0]))), [
    ['toolu_a', 'read', { content: [{ type: 'text', text: 'a 的内容' }], isError: false }],
    ['toolu_b', 'web_x2esearch', { content: [{ type: 'text', text: '搜到了' }], isError: true }],
  ])
})

test('推的 user：回合开头不给 priority、合成一条；挂起中的插话是 \'next\'（绝不 \'now\'）；回合结束后再推是新回合', async (t) => {
  const { driver, sdk } = rig({
    turns: [
      [...toolSampling([{ id: 'toolu_p', name: NATIVE_TOOL_PREFIX + 'read', input: { path: 'p' } }]), ...textSampling('一'), resultSuccess()],
      [...textSampling('二'), resultSuccess()],
    ],
  })
  const session = await openFor(t, driver, specOf({ start: { prompt: [{ type: 'text', text: '甲' }, { type: 'text', text: '乙' }] } }))
  await readUntil(session, (event) => event.type === 'sampling-end')
  await session.push([{ type: 'text', text: '插话' }])
  await session.answer('toolu_p', { text: 'p', isError: false })
  await readUntil(session, turnEnd)
  await session.push([{ type: 'text', text: '下一句' }])
  await readUntil(session, turnEnd)
  const query = sdk.queries[0]
  await until(() => query.pushed.length === 3, '三条 user 都到了')
  assert.deepEqual(query.pushed, [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '甲' }, { type: 'text', text: '乙' }] }, parent_tool_use_id: null },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '插话' }] }, parent_tool_use_id: null, priority: 'next' },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '下一句' }] }, parent_tool_use_id: null },
  ])
})

test('中断：挂着的 MCP 调用以错误答掉（CLI 不一直等），之后这一回合 SDK 再交来的一概不转，到这一回合的 result 为止；下一回合照常', async (t) => {
  const { driver, sdk } = rig({
    lateInterrupt: true,
    turns: [
      [...toolSampling([{ id: 'toolu_i', name: NATIVE_TOOL_PREFIX + 'read', input: { path: 'i' } }]), ...textSampling('不该到'), rateLimitEvent({ status: 'allowed' }), resultSuccess()],
      [...textSampling('下一回合'), resultSuccess()],
    ],
  })
  const session = await openFor(t, driver, specOf())
  await readUntil(session, (event) => event.type === 'sampling-end')
  const query = sdk.queries[0]
  await until(() => query.permissions.length === 1, 'CLI 派发了调用')
  await session.interrupt()
  assert.deepEqual(await readUntil(session, turnEnd), [{ type: 'turn-end', reason: 'interrupted' }])
  await until(() => query.mcpCalls.length === 1, '挂着的调用答掉了')
  assert.deepEqual(query.mcpCalls[0].result, { content: [{ type: 'text', text: '调用被中断了' }], isError: true })
  await assert.rejects(session.answer('toolu_i', { text: 'late', isError: false }), /没有在等/)
  // 这一回合 CLI 还交来的文字与 result 都不转；额度读数照交（不是内容）。
  await session.push([{ type: 'text', text: '再来' }])
  const next = await readUntil(session, turnEnd)
  assert.deepEqual(next.filter((event) => event.type === 'text').map((event) => event.type === 'text' && event.delta).join(''), '下一回合')
  assert.deepEqual(next[0], { type: 'quota', info: { status: 'allowed' } })
  assert.deepEqual(next.at(-1), { type: 'turn-end', reason: 'stop' })
  assert.equal(query.interrupts, 1)
})

test('子进程的句柄在会话上：forceKill 发 SIGKILL（泵收尾卡死时用），开着时 rss 读得到，关了是 null；关掉会话就关掉 SDK 的会话', async (t) => {
  const { driver, sdk, spawn } = rig({ turns: [[{ pause: 'silent' }]] })
  const session = await openFor(t, driver, specOf())
  assert.equal(spawn.calls.length, 1)
  assert.equal(spawn.calls[0].command, '/nonexistent/claude-cli')
  assert.equal(spawn.calls[0].cwd, CWD)
  const rss = session.rss()
  assert.ok(rss === null || (Number.isInteger(rss) && rss > 0), String(rss))
  session.forceKill()
  assert.deepEqual(spawn.children[0].signals, ['SIGKILL'])
  session.forceKill()
  assert.deepEqual(spawn.children[0].signals, ['SIGKILL'], '已经退出的不再杀')
  await session.close()
  assert.equal(session.rss(), null)
  assert.equal(sdk.queries[0].closes, 1)
})

test('假 SDK 直接重放 E4 夹具里 CLI 交出的原样（照记下的毫秒）：驱动从中只取文字块、额度读数、本次采样的 usage，以 turn-end stop 收尾；起会话时的账号信息两处一样', async (t) => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/claude/ok-warning.token.sonnet-5-5.json', import.meta.url), 'utf8'))
  const messages = /** @type {Array<ClaudeMessage & { t: number }>} */ (fixture.messages)
  assert.ok(messages.every((message) => typeof message.type === 'string' && typeof message.t === 'number'), '夹具的消息不是带毫秒的原样')
  const { driver, sdk } = rig({ turns: [messages], timing: 'recorded', init: false })
  const started = Date.now()
  const session = await openFor(t, driver, specOf({ account: { accountId: 'claude:replay', configDir: '/nonexistent/claude-slots/replay', auth: 'token' } }))
  const events = await readUntil(session, turnEnd)
  const result = messages.find((message) => message.type === 'result')
  assert.ok(result !== undefined && Date.now() - started >= result.t - 20, '没有照记下的毫秒出')
  const quota = messages.find((message) => message.type === 'rate_limit_event')
  assert.deepEqual(events, [
    { type: 'block-start', block: 'text' }, { type: 'text', delta: 'bench: the value is 42.' }, { type: 'block-end' },
    { type: 'usage', inputTokens: 674, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 },
    { type: 'sampling-end', callIds: [] },
    { type: 'quota', info: quota?.rate_limit_info },
    { type: 'turn-end', reason: 'stop' },
  ])
  const query = sdk.queries[0]
  const init = await query.initializationResult()
  assert.deepEqual(init.account, await query.accountInfo())
  assert.deepEqual(init.sdk_mcp_manifests_parked, { dsh: 'parked' })
})

test('驱动：traits 是 claude 的；SDK 只载入一次；带种子或续跑的 open 这一部分还不收', async () => {
  const { driver, sdk } = rig({ turns: [[{ pause: 'silent' }], [{ pause: 'silent' }]] })
  assert.equal(driver.id, 'claude')
  assert.deepEqual(driver.traits, CLAUDE_TRAITS)
  const a = await driver.open(specOf())
  const b = await driver.open(specOf())
  assert.equal(sdk.loads, 1)
  await a.close()
  await b.close()
  await assert.rejects(driver.open(specOf({ seed: [{ kind: 'user', content: [{ type: 'text', text: '旧' }] }] })), { code: 'UNSUPPORTED_OPTION' })
  await assert.rejects(driver.open(specOf({ start: { resumeAtResults: true } })), { code: 'UNSUPPORTED_OPTION' })
  assert.throws(() => new ClaudeDriver({ loadSdk: sdk.loadSdk, resolveToken: async () => TOKEN, instanceId: '../x', runtimeCwd: CWD }), TypeError)
})

// ── SDK 的载入与自查（G24、G25）；加载器本身测试不载入（tests/ 经别的文件字面载入官方 SDK，isolation 守门就不过） ──

/** 一个只换掉 loadSdk 的驱动。 @param {() => Promise<any>} loadSdk */
const driverLoading = (loadSdk) => new ClaudeDriver({ loadSdk, resolveToken: async () => TOKEN, instanceId: INSTANCE, runtimeCwd: CWD, spawn: fakeSpawn().spawn })

test('SDK 载不到：open 以 NO_ADAPTER 拒绝并带上原因（路由照样在、不起会话，G24）；只载一次，之后照样拒绝', async () => {
  let loads = 0
  const driver = driverLoading(async () => {
    loads += 1
    throw Object.assign(new Error("Cannot find package '@anthropic-ai/claude-agent-sdk'"), { code: 'ERR_MODULE_NOT_FOUND' })
  })
  for (let i = 0; i < 2; i += 1) {
    await assert.rejects(driver.open(specOf()), (error) => {
      assert.equal(/** @type {any} */ (error).code, NO_ADAPTER)
      assert.equal(/** @type {any} */ (error).failure.code, NO_ADAPTER)
      assert.match(/** @type {Error} */ (error).message, /Cannot find package '@anthropic-ai\/claude-agent-sdk'/)
      return true
    })
  }
  assert.equal(loads, 1)
})

test('SDK 自查：自带的 CLI 不是钉的 2.1.332 就以 NO_ADAPTER 拒绝（G25），写明两个版本；缺 query、Server、schema 的也拒绝', async () => {
  const good = await createScriptedClaudeSdk({ turns: [] }).loadSdk()
  assert.equal(PINNED_CLAUDE_CODE_VERSION, '2.1.332')
  assert.equal(checkClaudeSdk(good), good)
  for (const version of ['2.1.337', '2.1.33', 'undefined']) {
    const driver = driverLoading(async () => ({ ...good, claudeCodeVersion: version }))
    await assert.rejects(driver.open(specOf()), (error) => {
      assert.equal(/** @type {any} */ (error).code, NO_ADAPTER)
      assert.ok(/** @type {Error} */ (error).message.includes('2.1.332') && /** @type {Error} */ (error).message.includes(version), /** @type {Error} */ (error).message)
      return true
    })
  }
  for (const broken of [{ ...good, query: 'x' }, { ...good, mcp: { ...good.mcp, Server: undefined } }, { ...good, mcp: { ...good.mcp, CallToolRequestSchema: undefined } }]) {
    assert.throws(() => checkClaudeSdk(/** @type {any} */ (broken)), { code: NO_ADAPTER })
  }
})

// ── G16：两份 tsconfig ──

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 按 tsconfig.sdk.json 建程序；extra 是放进同一个程序的虚拟文件（相对仓库根）。 @param {Record<string, string>} [extra] */
function sdkProgram(extra = {}) {
  const read = ts.readConfigFile(join(ROOT, 'tsconfig.sdk.json'), ts.sys.readFile)
  assert.equal(read.error, undefined, '读不了 tsconfig.sdk.json')
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT)
  const virtual = new Map(Object.entries(extra).map(([file, text]) => [join(ROOT, file), text]))
  const host = ts.createCompilerHost(parsed.options)
  const getSourceFile = host.getSourceFile.bind(host)
  const fileExists = host.fileExists.bind(host)
  host.getSourceFile = (file, version, ...rest) => {
    const text = virtual.get(file)
    return text === undefined ? getSourceFile(file, version, ...rest) : ts.createSourceFile(file, text, version)
  }
  host.fileExists = (file) => virtual.has(file) || fileExists(file)
  const program = ts.createProgram({ rootNames: [...parsed.fileNames, ...virtual.keys()], options: parsed.options, host })
  return { diagnostics: ts.getPreEmitDiagnostics(program), files: program.getSourceFiles().map((source) => source.fileName) }
}

const SDKS_INSTALLED = existsSync(join(ROOT, 'node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts')) && existsSync(join(ROOT, 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.d.ts'))

test('G16 的漂移核对：装了两个 SDK 时按 tsconfig.sdk.json 建的程序 0 错；放进一份故意写错的就报错（真解析到了两个包的声明）', { skip: SDKS_INSTALLED ? false : '这个副本没装两个 SDK' }, () => {
  const clean = sdkProgram()
  assert.deepEqual(clean.diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')), [])
  for (const file of ['node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts', 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.d.ts', 'bridge/drivers/claude-sdk-load.js', 'types/claude-sdk.check.ts']) {
    assert.ok(clean.files.includes(join(ROOT, file)), file + ' 没进程序')
  }
  const seeded = sdkProgram({ 'types/seed-drift.check.ts': "import type { Options } from '@anthropic-ai/claude-agent-sdk'\nexport const mode: Options['permissionMode'] = 'not-a-mode'\n" })
  assert.ok(seeded.diagnostics.length > 0, '写错的那份没报错：SDK 的类型可能没解析到')
})

test('G16：tsconfig.json 的程序里没有加载器、check 文件与两个 SDK 的声明，进程序的驱动、MCP、假 SDK、本测试都在', () => {
  const read = ts.readConfigFile(join(ROOT, 'tsconfig.json'), ts.sys.readFile)
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT)
  const files = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options }).getSourceFiles().map((source) => relative(ROOT, source.fileName).split(sep).join('/'))
  for (const file of ['bridge/drivers/claude.js', 'bridge/drivers/claude-mcp.js', 'tests/fakes/scripted-claude-sdk.js', 'tests/claude-driver.test.mjs', 'types/claude-sdk.d.ts']) assert.ok(files.includes(file), file)
  assert.deepEqual(files.filter((file) => file === 'bridge/drivers/claude-sdk-load.js' || file.endsWith('.check.ts') || /node_modules\/@(?:anthropic-ai|modelcontextprotocol)\//.test(file)), [])
})

// ── B8：E4 的夹具在假 SDK 上原样重放，落到方案 3.4 表对的那一行 ──

const FIXTURE_DIR = new URL('./fixtures/claude/', import.meta.url)
/** @type {{ fixtures: Array<{ file: string, fixture: string, account: 'login' | 'token', model: string, row: string, code: string, scope: string | null }> }} */
const FIXTURE_INDEX = JSON.parse(readFileSync(new URL('index.json', FIXTURE_DIR), 'utf8'))
/** @param {string} file @returns {ClaudeFixture} */
const loadFixture = (file) => JSON.parse(readFileSync(new URL(file, FIXTURE_DIR), 'utf8'))
/** 夹具里 CLI 调的 lookup 也在这次的工具表里。 @type {ToolSpec[]} */
const FIXTURE_TOOLS = [...TOOLS, { name: 'lookup', description: '查', inputSchema: { type: 'object', properties: { key: { type: 'string' } } } }]

/**
 * 重放一份夹具：开会话（G22 拦下就记下 open 的错误），读到 turn-end stop 或事件结束；DSH 交来的调用一律当场答。事件原样留下，同时照 DSH 流
 * 的样子交给块写出（bridge/chunks.js；交出 finish tool-calls 之后下一步是新的一个流），记下 DSH 看到的每个流怎样结束。
 * @param {ClaudeFixture} fixture @param {Partial<ScriptedClaudeSdkOptions>} [over]
 */
async function replay(fixture, over = {}) {
  const { driver, sdk } = rig(fixtureScript(fixture, over))
  const spec = specOf({
    model: fixture.model, tools: FIXTURE_TOOLS,
    account: { accountId: 'claude:' + fixture.account, configDir: '/nonexistent/claude-slots/' + fixture.account, auth: fixture.account },
  })
  /** @type {NativeSession} */
  let session
  try {
    session = await driver.open(spec)
  } catch (error) {
    return { sdk, events: /** @type {NativeEvent[]} */ ([]), ends: /** @type {string[]} */ ([]), open: /** @type {{ code: string, message: string }} */ (error), ended: true }
  }
  const iterator = session.events[Symbol.asyncIterator]()
  /** @type {NativeEvent[]} */
  const events = []
  /** DSH 看到的每个流的结束：'finish:<kind>' 或失败码。 @type {string[]} */
  const ends = []
  let writer = new ChunkWriter()
  let writing = true
  let ended = false
  try {
    for (let i = 0; i < 1000; i += 1) {
      const result = await within(iterator.next(), fixture.fixture + ' 的下一个事件')
      if (result.done) {
        ended = true
        break
      }
      const event = result.value
      events.push(event)
      if (writing) {
        const { chunks, end } = writer.write(event)
        if (end === 'finish') {
          const last = chunks.at(-1)
          const kind = last?.type === 'finish' ? last.reason.kind : '?'
          ends.push('finish:' + kind)
          if (kind === 'tool-calls') writer = new ChunkWriter()
          else writing = false
        } else if (end !== null) {
          ends.push(end.code)
          writing = false
        }
      }
      if (event.type === 'sampling-end') for (const id of event.callIds) await session.answer(id, { text: 'alpha = 42', isError: false })
      if (event.type === 'turn-end' && event.reason === 'stop') break
    }
  } finally {
    await session.close()
  }
  return { sdk, events, ends, open: null, ended }
}

const ROW = {
  acct: '3.4「首块前整号额度用尽」',
  model: '3.4「首块前分模型额度用尽」',
  auth: '3.4「登录失效」',
  transient: '3.4「限流、过载、5xx、断流、停滞、空回答、进程退出」',
  refusal: '3.4「拒答」',
  org: '3.4「组织策略「This service is disabled for your org」」',
  context: 'MB §5.1「terminal_reason prompt_too_long」（K 类重建；3.4 表没有这一行）',
  unknown: 'MB §5.1「认不出的失败」→ UNKNOWN 带原文（3.4 表没有这一行）',
  none: '不是失败',
}

/**
 * 每种信号该落到的地方：row 是夹具一览里的那一行；driver 是驱动交出的 failure 的码（G22 拦下时是 open 的错误码，没有失败是 null）；
 * scope 是 failure 的范围；dsh 是 DSH 最后一个流的结束（块写出给的）；pool 是号池该做的（poolAction）；dead 是原生没了。
 * @typedef {{ row: string, driver: string | null, scope: 'account' | 'model' | null, dsh: string, pool: 'quota' | 'auth-lost' | 'none', dead: boolean, open?: true }} Landing
 */
/** @param {string} row @param {string} code @param {Partial<Landing>} [over] @returns {Landing} */
const fails = (row, code, over = {}) => ({ row, driver: code, scope: null, dsh: code, pool: 'none', dead: true, ...over })
/** @param {Partial<Landing>} [over] @returns {Landing} */
const fine = (over = {}) => ({ row: ROW.none, driver: null, scope: null, dsh: 'finish:stop', pool: 'none', dead: false, ...over })
const quotaAccount = fails(ROW.acct, 'ACCOUNT_QUOTA', { scope: 'account', pool: 'quota' })
const quotaModel = fails(ROW.model, 'ACCOUNT_QUOTA', { scope: 'model', pool: 'quota' })
const signIn = fails(ROW.auth, 'ACCOUNT_SIGN_IN_REQUIRED', { pool: 'auth-lost' })
const refused = fails(ROW.refusal, 'CONTENT_REFUSED')

/** @type {Record<string, Landing>} */
const LANDINGS = {
  'q-five-hour': quotaAccount, 'q-five-hour-minimal': quotaAccount, 'q-seven-day': quotaAccount, 'q-overage': quotaAccount,
  'q-five-hour-after-tool': quotaAccount,
  'w-autocontinue-false': quotaAccount, 'w-autocontinue-true': quotaAccount, 'w-autocontinue-unset': quotaAccount,
  'q-seven-day-opus': quotaModel, 'q-seven-day-sonnet': quotaModel, 'q-seven-day-overage-included': quotaModel,
  'q-seat-tier': quotaModel, 'a-400-credit-low': quotaModel,
  'q-org-policy': fails(ROW.org, 'UNKNOWN'),
  'a-400-org-disabled': fails(ROW.unknown, 'UNKNOWN'),
  'a-401-expired': signIn, 'a-401-invalid': signIn, 'a-401-revoked': signIn, 'a-403-revoked': signIn, 'a-403-org-not-allowed': signIn,
  'a-403-verification': signIn,
  // 刷新被拒的登录：CLI 起来时 account 里有 tokenSource 'none'，G22 在推第一条 user 之前就拦下。
  'a-login-refresh-rejected': { ...signIn, dsh: 'open:ACCOUNT_SIGN_IN_REQUIRED', open: true },
  't-429-plain': fails(ROW.transient, 'RATE_LIMIT'), 't-429-plain-ra90': fails(ROW.transient, 'RATE_LIMIT'),
  't-529': fails(ROW.transient, 'SERVER'), 't-500': fails(ROW.transient, 'SERVER'),
  't-cut-pre': fails(ROW.transient, 'TRANSPORT'),
  // 半截流（G39）：半截的文字块已交出，块写出在 CLI 补的 message_stop 上以 STREAM_CLOSED 结束 DSH 的流（stream.js 随后关原生）；
  // 驱动自己读下去会交 CLI 最后的错误，或照 G39 把非流式的整条回答判成 STREAM_CLOSED。
  't-cut-mid': fails(ROW.transient, 'TRANSPORT', { dsh: 'STREAM_CLOSED' }),
  't-sse-error': fails(ROW.transient, 'SERVER', { dsh: 'STREAM_CLOSED' }),
  't-cut-mid-json-ok': fails(ROW.transient, 'STREAM_CLOSED'),
  't-sse-error-json-ok': fails(ROW.transient, 'STREAM_CLOSED'),
  't-cut-once': fine({ dsh: 'STREAM_CLOSED' }),
  'r-refusal-product': refused, 'r-refusal-product-retry-ok': refused, 'r-refusal-unset': refused, 'r-refusal-unset-nocat': refused,
  'r-refusal-switch-only': refused, 'r-refusal-env-only': refused, 'r-refusal-partial': refused, 'r-refusal-after-tool-use': refused,
  'r-refusal-product-noretry': refused, 'r-refusal-unset-noretry': refused,
  'm-max-tokens': { row: '只有文字就 max_tokens（MB §3.1：finish max-tokens 加 dead）', driver: null, scope: null, dsh: 'finish:max-tokens', pool: 'none', dead: true },
  'm-max-tokens-once': { row: '只有文字就 max_tokens（MB §3.1）', driver: null, scope: null, dsh: 'finish:max-tokens', pool: 'none', dead: true },
  'p-prompt-too-long': fails(ROW.context, 'CONTEXT_WINDOW_EXCEEDED'), 'p-prompt-too-long-autocompact': fails(ROW.context, 'CONTEXT_WINDOW_EXCEEDED'),
  'p-blocking-limit': fails(ROW.context, 'CONTEXT_WINDOW_EXCEEDED'),
  'q-status-only': fine(), 'ok-warning': fine(), 'ok-overage-in-use': fine(), 't-429-plain-once': fine(), 't-529-once': fine(), 'p-context-exceeded': fine(),
}

test('E4 的 119 份夹具在假 SDK 上重放，每份都落到 3.4 表对的那一行：驱动交的码与范围、DSH 看到的结束、号池该做的；只有明确的额度用尽读得成额度', async () => {
  assert.equal(FIXTURE_INDEX.fixtures.length, 119)
  assert.deepEqual([...new Set(FIXTURE_INDEX.fixtures.map((entry) => entry.fixture))].sort(), Object.keys(LANDINGS).sort(), '每种信号都要有一行')
  /** @type {string[]} */
  const quota = []
  for (const entry of FIXTURE_INDEX.fixtures) {
    const want = LANDINGS[entry.fixture]
    const at = entry.file
    assert.equal(entry.row, want.row, at + '：一览的行')
    assert.equal(entry.scope, want.scope, at + '：一览的 scope')
    const { events, ends, open, ended } = await replay(loadFixture(entry.file))
    const failures = /** @type {Array<Extract<NativeEvent, { type: 'failure' }>>} */ (events.filter((event) => event.type === 'failure'))
    assert.ok(failures.length <= 1, at + '：失败只交一次')
    const failure = failures[0]
    if (want.open === true) {
      assert.equal(open?.code, want.driver, at + '：open 的错误码')
      assert.equal(toRuntimeFailure({ code: open?.code }).scope, null, at)
      assert.equal(poolAction(toRuntimeFailure({ code: open?.code })), want.pool, at)
      continue
    }
    assert.equal(open, null, at + '：不该被 G22 拦下：' + String(open?.message))
    assert.equal(failure?.code ?? null, want.driver, at + '：驱动交的码 ' + JSON.stringify(events.map((event) => event.type)))
    assert.equal(ends.at(-1), want.dsh, at + '：DSH 看到的结束 ' + JSON.stringify(ends))
    assert.equal(events.some((event) => event.type === 'dead'), want.dead, at + '：原生该不该没了')
    assert.equal(ended, want.dead, at + '：dead 之后事件就结束')
    if (failure !== undefined) {
      assert.equal(failure.scope, want.scope, at + '：范围')
      assert.equal(events.at(-1)?.type, 'dead', at + '：失败之后是 dead')
      const pooled = toRuntimeFailure(failure)
      assert.equal(pooled.scope, want.scope, at)
      assert.equal(poolAction(pooled), want.pool, at + '：号池该做的')
      if (pooled.code === 'ACCOUNT_QUOTA') quota.push(entry.file)
    }
    // DSH 看到的结束也照号池的读法：只有额度那几行读得成额度。
    assert.equal(poolAction(toRuntimeFailure({ code: want.dsh })) === 'quota', want.pool === 'quota', at)
  }
  const quotaRows = FIXTURE_INDEX.fixtures.filter((entry) => entry.row === ROW.acct || entry.row === ROW.model).map((entry) => entry.file)
  assert.deepEqual(quota.sort(), quotaRows.sort(), '读成额度的正好是 3.4 两个额度行的夹具')
  assert.equal(quota.length, 36)
})

test('3.4 的几处易错的：subtype 仍是 \'success\' 也看 is_error 判失败；组织策略先于 \'rate_limit\'；限流、在用超额的 rejected 事件不当额度；seat tier、billing_error 只冷却这个模型', async () => {
  // subtype 'success' 加 is_error：额度夹具的 result 正是这样。
  const fiveHour = loadFixture('q-five-hour.token.sonnet-5-5.json')
  const result = fiveHour.messages.find((message) => message.type === 'result')
  assert.ok(result !== undefined && result.subtype === 'success' && result.is_error === true)
  // 组织策略：assistant.error 也是 'rate_limit'，正文先看。
  const org = await replay(loadFixture('q-org-policy.login.sonnet-5-5.json'))
  const orgAssistant = loadFixture('q-org-policy.login.sonnet-5-5.json').messages.find((message) => message.type === 'assistant')
  assert.equal(orgAssistant?.error, 'rate_limit')
  assert.deepEqual(org.events.filter((event) => event.type === 'failure').map((event) => event.type === 'failure' && [event.code, event.scope]), [['UNKNOWN', null]])
  assert.ok(org.events.some((event) => event.type === 'failure' && event.message.includes(ORG_POLICY_LIMIT_PREFIXES[0])), '组织策略的原文要带给 DSH')
  // 无额度头的 429：前面紧挨着一条 rejected 事件，照样是限流。
  const plain = await replay(loadFixture('t-429-plain.token.sonnet-5-5.json'))
  assert.ok(plain.events.some((event) => event.type === 'quota' && /** @type {any} */ (event.info).status === 'rejected'))
  assert.deepEqual(plain.events.filter((event) => event.type === 'failure').map((event) => event.type === 'failure' && event.code), ['RATE_LIMIT'])
  // 在用超额：成功的回答带 rejected 加 isUsingOverage 的事件，不是失败；读数原样交给号池（号池写进 overage）。
  const overage = await replay(loadFixture('ok-overage-in-use.login.sonnet-5-5.json'))
  const quotaEvent = overage.events.find((event) => event.type === 'quota')
  assert.deepEqual(quotaEvent?.type === 'quota' && { status: /** @type {any} */ (quotaEvent.info).status, using: /** @type {any} */ (quotaEvent.info).isUsingOverage }, { status: 'rejected', using: true })
  assert.equal(overage.events.some((event) => event.type === 'failure' || event.type === 'dead'), false)
  assert.deepEqual(overage.events.at(-1), { type: 'turn-end', reason: 'stop' })
  // seat tier（没有 rateLimitType）与 billing_error：分模型。
  for (const file of ['q-seat-tier.login.sonnet-5-5.json', 'a-400-credit-low.token.sonnet-5-5.json']) {
    const { events } = await replay(loadFixture(file))
    assert.deepEqual(events.filter((event) => event.type === 'failure').map((event) => event.type === 'failure' && [event.code, event.scope]), [['ACCOUNT_QUOTA', 'model']], file)
  }
  // 窗口名：整号的只有这三个（seven_day_overage_included 是 Fable 的分模型窗口）。
  assert.deepEqual([...ACCOUNT_WIDE_WINDOWS], ['five_hour', 'seven_day', 'overage'])
  assert.equal(USAGE_LIMIT_ERROR_PREFIXES.length, 12)
})

test('classifyResult：is_error 为真就是失败（subtype 照样 \'success\'），subtype 不是 success 也是；额度的 retryAfterMs 取同一条错误的 resetsAt；正文以 12 句之一开头也认得出额度', () => {
  const fixture = loadFixture('q-five-hour.token.sonnet-5-5.json')
  const assistant = fixture.messages.find((message) => message.type === 'assistant' && typeof message.error === 'string')
  const result = fixture.messages.find((message) => message.type === 'result')
  assert.ok(assistant !== undefined && result !== undefined)
  const resetsAt = /** @type {any} */ (assistant).api_error_params.rate_limit_info.resetsAt
  const quota = classifyResult({ result, assistant, now: (resetsAt - 3600) * 1000 })
  assert.deepEqual(quota && [quota.code, quota.scope, quota.retryAfterMs], ['ACCOUNT_QUOTA', 'account', 3_600_000])
  // 过了 resetsAt 就不给 retryAfterMs（号池用缺省 5 分钟）。
  assert.equal(classifyResult({ result, assistant, now: (resetsAt + 1) * 1000 })?.retryAfterMs, undefined)
  // 没有类型外的 api_error，只凭正文开头。
  const { api_error: _a, ...bare } = /** @type {any} */ (assistant)
  const { api_error: _b, ...bareResult } = /** @type {any} */ (result)
  assert.equal(classifyResult({ result: bareResult, assistant: bare })?.code, 'ACCOUNT_QUOTA')
  // 成功的不是失败；subtype 不是 success、没有 is_error 的也是失败（认不出的，UNKNOWN）。
  assert.equal(classifyResult({ result: resultSuccess() }), null)
  assert.equal(classifyResult({ result: { type: 'result', subtype: 'error_during_execution' } })?.code, 'UNKNOWN')
  assert.equal(classifyResult({ result: { type: 'result', subtype: 'success', is_error: true } })?.code, 'UNKNOWN')
})

// ── G22：凭据来源（E1(e) 记下的形状） ──

/** E1(e) 记下的 initializationResult().account（邮箱、组织换成编的）。 */
const E1E = {
  login: { email: 'fixture@example.invalid', organization: 'fixture-org', subscriptionType: 'Claude Max', apiProvider: 'firstParty' },
  loginNoSubscription: { email: 'fixture@example.invalid', organization: 'fixture-org', subscriptionType: 'Claude API', apiProvider: 'firstParty' },
  token: { tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiProvider: 'firstParty' },
  oidcProfile: { apiProvider: 'firstParty' },
}

test('G22：E1(e) 的每种形状——登录（含 subscriptionType \'Claude API\'）与 token 放行；oidc profile 那种只有 apiProvider 的以 ACCOUNT_SIGN_IN_REQUIRED 拦下、写明看到的形状、一条 user 都不推', async () => {
  assert.deepEqual(FAKE_ACCOUNT, E1E.login)
  assert.deepEqual(FAKE_TOKEN_ACCOUNT, E1E.token)
  /** @type {Array<[string, 'login' | 'token', import('../types/claude-sdk.js').ClaudeAccountInfo, boolean]>} */
  const cases = [
    ['登录', 'login', E1E.login, true],
    ['登录、凭据里 subscriptionType 为 null（Claude API）', 'login', E1E.loginNoSubscription, true],
    ['环境 token', 'token', E1E.token, true],
    ['环境 token + oidc profile（环境 token 排在上面）', 'token', E1E.token, true],
    ['登录 + oidc_federation 的 active profile', 'login', E1E.oidcProfile, false],
    ['token 账号却是 oidc profile', 'token', E1E.oidcProfile, false],
    ['登录账号却是环境 token', 'login', E1E.token, false],
    ['token 账号却是登录', 'token', E1E.login, false],
    ['刷新被拒的登录（tokenSource none）', 'login', { tokenSource: 'none', apiProvider: 'firstParty' }, false],
    ['登录账号的形状里带着 tokenSource（用的不是这份登录）', 'login', { ...E1E.login, tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN' }, false],
    ['登录、apiProvider 不是 firstParty', 'login', { ...E1E.login, apiProvider: 'bedrock' }, false],
    ['登录、subscriptionType 空', 'login', { ...E1E.login, subscriptionType: '' }, false],
  ]
  for (const [what, auth, account, pass] of cases) {
    assert.equal(checkAccountSource(auth, account) === null, pass, what)
    const { driver, sdk } = rig({ turns: [[...textSampling('答'), resultSuccess()]], account })
    const spec = specOf({ account: { accountId: 'claude:g22', configDir: '/nonexistent/claude-slots/g22', auth } })
    if (pass) {
      const session = await driver.open(spec)
      assert.deepEqual((await readUntil(session, turnEnd)).at(-1), { type: 'turn-end', reason: 'stop' }, what)
      await session.close()
      continue
    }
    await assert.rejects(driver.open(spec), (error) => {
      assert.equal(/** @type {any} */ (error).code, 'ACCOUNT_SIGN_IN_REQUIRED', what)
      assert.ok(/** @type {Error} */ (error).message.includes(describeAccount(account)), what + '：要写明看到的形状')
      return true
    })
    const query = sdk.queries[0]
    assert.equal(query.closes, 1, what + '：拦下就关')
    assert.deepEqual(query.pushed, [], what + '：一条 user 都不推')
    assert.deepEqual(query.calls, ['initializationResult', 'close'], what)
  }
  // 看到的形状只写字段在不在与三项的值，不写邮箱、组织。
  const shown = describeAccount(E1E.login)
  assert.ok(!shown.includes('fixture@example.invalid') && !shown.includes('fixture-org'), shown)
  assert.match(describeAccount(E1E.oidcProfile), /tokenSource （无）、apiProvider "firstParty"、subscriptionType （无）/)
})

test('G22：只在起会话时核——等 initializationResult() 之后才推第一条 user；之后 push、answer 前都不调 accountInfo()', async (t) => {
  const { driver, sdk } = rig({
    turns: [
      [...toolSampling([{ id: 'toolu_g22', name: NATIVE_TOOL_PREFIX + 'read', input: { path: 'g' } }]), ...textSampling('一'), resultSuccess()],
      [...textSampling('二'), resultSuccess()],
    ],
  })
  const session = await openFor(t, driver, specOf())
  await readUntil(session, (event) => event.type === 'sampling-end')
  await session.push([{ type: 'text', text: '插话' }])
  await session.answer('toolu_g22', { text: 'g', isError: false })
  await readUntil(session, turnEnd)
  await session.push([{ type: 'text', text: '下一句' }])
  await readUntil(session, turnEnd)
  const query = sdk.queries[0]
  await until(() => query.pushed.length === 3, '三条 user 都到了')
  assert.equal(query.calls[0], 'initializationResult')
  assert.deepEqual(query.calls.filter((call) => call === 'initializationResult' || call === 'accountInfo'), ['initializationResult'], '只在起会话时核一次，不调 accountInfo')
})

test('G22：initializationResult() 一直不落定时有时限：open 以 TIMEOUT 拒绝、关掉 CLI、一条 user 都不推', async () => {
  const { driver, sdk } = rig({ turns: [[{ pause: 'silent' }]], initHang: true }, { initTimeoutMs: 50 })
  await assert.rejects(driver.open(specOf()), { code: 'TIMEOUT' })
  assert.equal(sdk.queries[0].closes, 1)
  assert.deepEqual(sdk.queries[0].pushed, [])
})

// ── 拒答、max_tokens、半截流 ──

test('拒答：第一个 stop_reason \'refusal\' 的 message_delta 上 CONTENT_REFUSED、dead；这次采样里完整的调用不交给 DSH，挂着的与之后才到的 MCP 调用都以错误答掉', async (t) => {
  // 照 r-refusal-after-tool-use：完整的 tool_use 之后 refusal。CLI 在 message_delta 之前就派发了这个调用（流式派发的样子）。
  const fixture = loadFixture('r-refusal-after-tool-use.token.sonnet-5-5.json')
  const steps = fixtureTurn(fixture)
  const deltaAt = steps.findIndex((step) => 'type' in step && step.type === 'stream_event' && /** @type {any} */ (step).event.type === 'message_delta')
  const callAt = steps.findIndex((step) => 'calls' in step)
  const moved = /** @type {{ calls: import('./fakes/scripted-claude-sdk.js').FakeCall[] }} */ (steps.splice(callAt, 1)[0])
  assert.ok(callAt > deltaAt && deltaAt > 0)
  steps.splice(deltaAt, 0, { calls: moved.calls, echo: false, background: true })
  const { driver, sdk } = rig({ turns: [steps], init: false, account: FAKE_TOKEN_ACCOUNT })
  const session = await openFor(t, driver, specOf({ tools: FIXTURE_TOOLS, account: { accountId: 'claude:r', configDir: '/nonexistent/claude-slots/r', auth: 'token' } }))
  const events = await readUntil(session, () => false)
  assert.deepEqual(events.map((event) => event.type), ['failure', 'dead'])
  assert.equal(events[0].type === 'failure' && events[0].code, 'CONTENT_REFUSED')
  assert.equal(events[0].type === 'failure' && events[0].scope, null)
  const query = sdk.queries[0]
  await until(() => query.mcpCalls.length === 1, '挂着的调用答掉了')
  assert.deepEqual(query.mcpCalls[0].result.isError, true, '挂着的调用不该拿到 DSH 的答复')
  await assert.rejects(session.answer('toolu_bench_e4_refused', { text: 'x', isError: false }))
  // 之后才到的 MCP 调用：当场以错误答，DSH 看不见。
  const server = /** @type {FakeMcpServer} */ (/** @type {unknown} */ (query.options.mcpServers.dsh.instance))
  const late = await within(server.callTool({ name: 'lookup', arguments: { key: 'b' }, _meta: { 'claudecode/toolUseId': 'toolu_late' } }), '拒答之后的调用')
  assert.equal(late.isError, true)
})

test('拒答：model_refusal_fallback（换了模型重试）置 dead、不交出那次回答；model_refusal_no_fallback 同样', async () => {
  const fallback = await replay(loadFixture('r-refusal-unset-noretry.token.sonnet-5-5.json'))
  assert.deepEqual(fallback.events.map((event) => event.type), ['failure', 'dead'])
  assert.ok(!JSON.stringify(fallback.events).includes('fallback answer'), '换模型的那次回答不该交出')
  // 前面没有 refusal 的 message_delta 时（例如服务端那条路的回退）也照样判：只凭这条系统消息。
  for (const subtype of ['model_refusal_fallback', 'model_refusal_no_fallback']) {
    const step = { type: 'system', subtype, original_model: 'claude-sonnet-5-5', fallback_model: 'claude-sonnet-5', request_id: null, content: '', uuid: 'u', session_id: 's' }
    const { driver } = rig({ turns: [[streamEvent({ type: 'message_start', message: { usage: { input_tokens: 1 } } }), step, ...textSampling('不该到'), resultSuccess()]] })
    const session = await driver.open(specOf())
    const events = await readUntil(session, () => false)
    assert.deepEqual(events.map((event) => event.type === 'failure' ? event.code : event.type), ['CONTENT_REFUSED', 'dead'], subtype)
  }
})

test('G21：auth_status 带 error 当登录失效（ACCOUNT_SIGN_IN_REQUIRED、号池记登录失效、dead）；不带 error 的照常往下；compact_boundary、conversation_reset、session_writes_lost 各自 dead，之后的不交出', async () => {
  const start = streamEvent({ type: 'message_start', message: { usage: { input_tokens: 1 } } })
  /** 起一个回合：start 之后是 step，再一次不该交出的采样。 @param {ClaudeMessage} step */
  const after = async (step) => {
    const { driver } = rig({ turns: [[start, step, ...textSampling('不该到'), resultSuccess()]] })
    const session = await driver.open(specOf())
    try {
      return await readUntil(session, () => false)
    } finally {
      await session.close()
    }
  }
  const lost = await after({ type: 'auth_status', isAuthenticating: false, output: [], error: 'refresh rejected', uuid: 'u', session_id: 's' })
  assert.deepEqual(lost.map((event) => event.type === 'failure' ? event.code : event.type), ['ACCOUNT_SIGN_IN_REQUIRED', 'dead'])
  const failure = lost[0]
  assert.ok(failure.type === 'failure' && failure.message.includes('refresh rejected'), '带上 auth_status 的原文')
  assert.equal(failure.type === 'failure' && poolAction(toRuntimeFailure(failure)), 'auth-lost')
  assert.ok(!JSON.stringify(lost).includes('不该到'))
  // 正在登录、没有 error 的 auth_status 不是失败：回合照常收尾。
  const { driver } = rig({ turns: [[{ type: 'auth_status', isAuthenticating: true, output: ['…'], uuid: 'u', session_id: 's' }, ...textSampling('照常'), resultSuccess()]] })
  const session = await driver.open(specOf())
  const authenticating = await readUntil(session, turnEnd)
  await session.close()
  assert.equal(authenticating.some((event) => event.type === 'failure' || event.type === 'dead'), false)
  assert.deepEqual(authenticating.at(-1), { type: 'turn-end', reason: 'stop' })
  for (const step of [
    { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 100 }, uuid: 'u', session_id: 's' },
    { type: 'conversation_reset', new_conversation_id: 'c', uuid: 'u', session_id: 's' },
    { type: 'system', subtype: 'session_writes_lost', error_code: 'ENOSPC', lost: ['transcript'], uuid: 'u', session_id: 's' },
  ]) {
    const events = await after(step)
    const name = 'subtype' in step ? step.subtype : step.type
    assert.deepEqual(events.map((event) => event.type), ['dead'], name)
    assert.ok(!JSON.stringify(events).includes('不该到'), name)
  }
})

test('只有文字的 max_tokens：第一个 stop_reason \'max_tokens\' 的 message_delta 上交 usage、turn-end max-tokens、dead，不等 CLI 自己续写', async () => {
  const { events } = await replay(loadFixture('m-max-tokens.token.sonnet-5-5.json'))
  assert.deepEqual(events.map((event) => event.type), ['block-start', 'text', 'block-end', 'usage', 'turn-end', 'dead'])
  assert.deepEqual(events[4], { type: 'turn-end', reason: 'max-tokens' })
  // 有完整的调用时照 tool-calls 收尾（MB §3.1）。
  const sampling = toolSampling([{ id: 'toolu_mt', name: NATIVE_TOOL_PREFIX + 'read', input: { path: 'm' } }])
  const withCall = sampling.map((step) => ('type' in step && step.type === 'stream_event' && /** @type {any} */ (step).event.type === 'message_delta'
    ? streamEvent({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 5 } }) : step))
  const { driver } = rig({ turns: [withCall] })
  const session = await driver.open(specOf())
  const got = await readUntil(session, (event) => event.type === 'sampling-end')
  assert.deepEqual(got.at(-1), { type: 'sampling-end', callIds: ['toolu_mt'] })
  await session.close()
})

test('半截流（G39）：前面没有 message_delta 的 message_stop 也交 sampling-end（不交 usage）；没出过块就接着读重发；前面没有 stream_event 的整条 assistant 判 STREAM_CLOSED', async () => {
  const halfStart = streamEvent({ type: 'message_start', message: { usage: { input_tokens: 3 } } })
  const whole = { type: 'assistant', message: { id: 'msg_whole', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: '非流式的回答' }], stop_reason: 'end_turn' }, parent_tool_use_id: null, uuid: 'w', session_id: 's' }
  // 没出过块的半截，之后 CLI 流式重发成功：照常收尾。
  const retried = rig({ turns: [[halfStart, streamEvent({ type: 'message_stop' }), { type: 'system', subtype: 'api_retry' }, ...textSampling('重发的'), resultSuccess()]] })
  const okSession = await retried.driver.open(specOf())
  const ok = await readUntil(okSession, turnEnd)
  assert.deepEqual(ok.slice(0, 2), [{ type: 'sampling-end', callIds: [] }, { type: 'heartbeat' }])
  const writer = new ChunkWriter()
  const ends = ok.map((event) => writer.write(event).end).filter((end) => end !== null)
  assert.deepEqual(ends, ['finish'], '没出过块的半截不该让 DSH 的流失败')
  await okSession.close()
  // 没出过块的半截之后来一条整条的回答（非流式回退）：STREAM_CLOSED、dead，不照它出块。
  // 断流的那次采样里完整了的调用：不交给 DSH；CLI 已经派发过来的 tools/call 当场以错误答，之后才到的同样。
  const toolStart = streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_cut', name: NATIVE_TOOL_PREFIX + 'read', input: {} } })
  const toolDelta = streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"c"}' } })
  const cut = rig({ turns: [[halfStart, toolStart, toolDelta, streamEvent({ type: 'content_block_stop', index: 0 }),
    { calls: [{ id: 'toolu_cut', name: NATIVE_TOOL_PREFIX + 'read', input: { path: 'c' } }], echo: false, background: true },
    streamEvent({ type: 'message_stop' }), ...textSampling('重发的'), resultSuccess()]] })
  const cutSession = await cut.driver.open(specOf())
  const cutEvents = await readUntil(cutSession, turnEnd)
  assert.deepEqual(cutEvents[0], { type: 'sampling-end', callIds: [] })
  assert.equal(cutEvents.some((event) => event.type === 'tool-call'), false, '断流里的调用不该交给 DSH')
  const cutQuery = cut.sdk.queries[0]
  await until(() => cutQuery.mcpCalls.length === 1, '早派发的调用答掉了')
  assert.equal(cutQuery.mcpCalls[0].result.isError, true)
  const cutServer = /** @type {FakeMcpServer} */ (/** @type {unknown} */ (cutQuery.options.mcpServers.dsh.instance))
  assert.equal((await within(cutServer.callTool({ name: 'read', arguments: { path: 'c' }, _meta: { 'claudecode/toolUseId': 'toolu_cut' } }), '断流之后才到的调用')).isError, true)
  await cutSession.close()
  const fallback = rig({ turns: [[halfStart, streamEvent({ type: 'message_stop' }), whole, resultSuccess()]] })
  const session = await fallback.driver.open(specOf())
  const events = await readUntil(session, () => false)
  assert.deepEqual(events.map((event) => event.type === 'failure' ? event.code : event.type), ['sampling-end', 'STREAM_CLOSED', 'dead'])
  assert.ok(!JSON.stringify(events).includes('非流式的回答'))
})
