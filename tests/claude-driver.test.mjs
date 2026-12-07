// @ts-check
// ClaudeDriver 一（claude-bridge 方案 B7）：选项、Claude 的环境、进程内 MCP、接假 SDK 跑驱动契约。全部经 tests/fakes/scripted-claude-sdk.js 的
// 假 SDK 与假 spawn：不起进程、不连网、不载入真 SDK、不写盘；令牌、账号、路径都是编的。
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
import { toolNameTable } from '../bridge/tools.js'
import {
  FakeMcpServer, FAKE_CALL_TOOL, FAKE_LIST_TOOLS, createScriptedClaudeSdk, fakeSpawn, rateLimitEvent, resultSuccess, textSampling, toolSampling,
} from './fakes/scripted-claude-sdk.js'

/** @import { OpenSpec, NativeEvent, NativeSession, ToolSpec } from '../types/runtime-driver.js' */
/** @import { ClaudeQueryOptions, ClaudeMessage } from '../types/claude-sdk.js' */
/** @import { DriverScenario } from './contracts/runtime-driver.contract.js' */
/** @import { FakeStep, ScriptedClaudeSdkOptions } from './fakes/scripted-claude-sdk.js' */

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
 * @param {{ parentEnv?: Record<string, string | undefined>, suspendMs?: number, resolveToken?: (accountId: string) => Promise<string> }} [options]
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
    { type: 'quota', info: quota?.rate_limit_info },
    { type: 'usage', inputTokens: 674, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 },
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
