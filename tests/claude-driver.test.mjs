// @ts-check
// ClaudeDriver 一（claude-bridge 方案 B7）：选项、Claude 的环境、进程内 MCP、接假 SDK 跑驱动契约。全部经 tests/fakes/scripted-claude-sdk.js 的
// 假 SDK 与假 spawn：不起进程、不连网、不载入真 SDK、不写盘（B9 那一部分除外，见下）；令牌、账号、路径都是编的。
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
// ClaudeDriver 三（B9，文件末尾）：种入与 C-resume、claude-files.js。这一部分在测试运行器给的临时目录里写盘（测完删），当账号目录用：
//   种子与删除只落在 projects/forge-bridge-<实例 id>/ 下（缺省账号目录的样子也一样），每次重建新 uuid、写之前建目录，关掉时等子进程退出再删；
//   C-resume 照 E2 记下的序列重放（续跑变量、不推 user、不设 MCP_CONNECTION_NONBLOCKING），清单没 parked 走退路（G33）；可拨时钟下的陈旧目录。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Session } from 'node:inspector/promises'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import fsPromises, { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { run as runDriverContract } from './contracts/runtime-driver.contract.js'
import {
  ClaudeDriver, ClaudeSession, CLAUDE_TRAITS, CLIENT_APP, DEFAULT_SUSPEND_MS, FIXED_ENV, NO_ADAPTER, OPTION_KEYS, PINNED_CLAUDE_CODE_VERSION, PROJECT_DIR_PREFIX,
  RESUME_ENV, RESUME_PROMPT, SESSION_TITLE, UNSET_ENV, assertProductOptions, checkClaudeSdk, claudeEnv, claudeQueryOptions,
} from '../bridge/drivers/claude.js'
import {
  DEFAULT_STALE_MS, MAX_WALK_DEPTH, MAX_WALK_ENTRIES, SWEEP_INTERVAL_MS, instanceDir, instanceOwner, isSessionId, newInstanceId, processAlive, removeSession, sessionPaths, staleAfterMs,
  startStaleSweeper, sweepStale, writeSeed,
} from '../bridge/drivers/claude-files.js'
import { seedRows } from '../bridge/drivers/claude-rows.js'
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
 * 一个接假 SDK 的驱动。spawn 单独一个参数（缺省是新的 fakeSpawn()），isolation 守门照参数的缺省值与每一处实参认得出它是假的（规矩 2b）。
 * @param {ScriptedClaudeSdkOptions} script
 * @param {{ suspendMs?: number, initTimeoutMs?: number, resolveToken?: (accountId: string) => Promise<string> }} [options]
 * @param {ReturnType<typeof fakeSpawn>} [spawn]
 */
function rig(script, options = {}, spawn = fakeSpawn()) {
  const sdk = createScriptedClaudeSdk(script)
  /** @type {string[]} */
  const tokenAsks = []
  const driver = new ClaudeDriver({
    ...(options.suspendMs === undefined ? {} : { suspendMs: options.suspendMs }),
    ...(options.initTimeoutMs === undefined ? {} : { initTimeoutMs: options.initTimeoutMs }),
    loadSdk: sdk.loadSdk,
    resolveToken: options.resolveToken ?? (async (accountId) => { tokenAsks.push(accountId); return TOKEN }),
    instanceId: INSTANCE,
    runtimeCwd: CWD,
    parentEnv: HOSTILE_PARENT,
    spawn: spawn.spawn,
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
  assert.deepEqual(Object.keys(options).sort(), OPTION_KEYS.filter((key) => key !== 'effort' && key !== 'resume').sort())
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

test('令牌：一次性调用（标题、压缩）起会话时 SDK 抛的错误里带着令牌，oneShot 交出的错误同样把它遮掉', async () => {
  const leaky = rig({ turns: [], queryError: new Error('spawn failed with env CLAUDE_CODE_OAUTH_TOKEN=' + TOKEN) })
  const account = { accountId: 'claude:token-shot', configDir: '/x', auth: /** @type {const} */ ('token') }
  const error = await leaky.driver.oneShot({ account, model: 'claude-sonnet-5-5', system: '测试：系统提示', prompt: '起个标题' }).then(() => null, (caught) => caught)
  assert.ok(error instanceof Error, '一次性调用该被拒')
  assert.match(error.message, /<token>/)
  assert.ok(!JSON.stringify({ error, message: error.message, stack: error.stack, cause: String(error.cause) }).includes(TOKEN), '一次性调用交出的错误里有令牌')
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

test('驱动：traits 是 claude 的；SDK 只载入一次；续跑（C-resume）的种子不以工具结果结尾就拒绝、不起会话', async () => {
  const { driver, sdk } = rig({ turns: [[{ pause: 'silent' }], [{ pause: 'silent' }]] })
  assert.equal(driver.id, 'claude')
  assert.deepEqual(driver.traits, CLAUDE_TRAITS)
  const a = await driver.open(specOf())
  const b = await driver.open(specOf())
  assert.equal(sdk.loads, 1)
  await a.close()
  await b.close()
  await assert.rejects(driver.open(specOf({ start: { resumeAtResults: true } })), { code: 'UNKNOWN' })
  await assert.rejects(driver.open(specOf({ seed: [{ kind: 'user', content: [{ type: 'text', text: '旧' }] }], start: { resumeAtResults: true } })), { code: 'UNKNOWN' })
  assert.equal(sdk.queries.length, 2, '拒绝的续跑不该起会话')
  assert.throws(() => new ClaudeDriver({ loadSdk: async () => { throw new Error('构造时就该拒绝，不载入 SDK') }, resolveToken: async () => TOKEN, instanceId: '../x', runtimeCwd: CWD, parentEnv: HOSTILE_PARENT, spawn: fakeSpawn().spawn }), TypeError)
})

// ── SDK 的载入与自查（G24、G25）；加载器本身测试不载入（tests/ 经别的文件字面载入官方 SDK，isolation 守门就不过） ──

/** 一个只换掉 loadSdk 的驱动。 @param {() => Promise<any>} loadSdk */
const driverLoading = (loadSdk) => new ClaudeDriver({ loadSdk, resolveToken: async () => TOKEN, instanceId: INSTANCE, runtimeCwd: CWD, parentEnv: HOSTILE_PARENT, spawn: fakeSpawn().spawn })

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
  // G6 两半都要：assistant.error 不是 'rate_limit' 时，api_error 是 usage_limit_reached、正文以 12 句之一开头也不算额度（不换号）。
  const { error: _e, ...noError } = /** @type {any} */ (assistant)
  for (const [what, other] of /** @type {Array<[string, any]>} */ ([['没有 error', noError], ['error unknown', { ...noError, error: 'unknown' }], ['error server_error', { ...noError, error: 'server_error' }]])) {
    assert.equal(other.api_error, 'usage_limit_reached', what)
    assert.notEqual(classifyResult({ result, assistant: other, now: (resetsAt - 3600) * 1000 })?.code, 'ACCOUNT_QUOTA', what)
    assert.notEqual(classifyResult({ result: bareResult, assistant: { ...other, api_error: undefined } })?.code, 'ACCOUNT_QUOTA', what + '（只凭正文）')
  }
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
    ['环境 token、apiProvider 不是 firstParty', 'token', { ...E1E.token, apiProvider: 'bedrock' }, false],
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

test('G22：一次性调用（标题、压缩）与 C-resume 起的进程同样核——oidc profile 那种只有 apiProvider 的以 ACCOUNT_SIGN_IN_REQUIRED 拦下、关掉、一条 user 都不推，C-resume 也不改走退路', async (t) => {
  // 一次性。
  const shot = rig({ turns: [[...textSampling('不该到'), resultSuccess()]], account: E1E.oidcProfile })
  await assert.rejects(shot.driver.oneShot({ account: specOf().account, model: 'claude-sonnet-5-5', system: '测试：系统提示', prompt: '起个标题' }), (error) => {
    assert.equal(/** @type {any} */ (error).code, 'ACCOUNT_SIGN_IN_REQUIRED', '一次性')
    return true
  })
  assert.equal(shot.sdk.queries.length, 1)
  assert.equal(shot.sdk.queries[0].closes, 1, '一次性：拦下就关')
  assert.deepEqual(shot.sdk.queries[0].pushed, [], '一次性：一条 user 都不推')
  // C-resume（种子以工具结果结尾、起来就自己续跑的那一种）。
  const root = await tempRoot(t)
  const resume = rig({ turns: [[...textSampling('不该到'), resultSuccess()]], account: E1E.oidcProfile })
  await assert.rejects(resume.driver.open(seededSpec(join(root, 'slot-g22'), { seed: SEED_TOOL, start: { resumeAtResults: true } })), (error) => {
    assert.equal(/** @type {any} */ (error).code, 'ACCOUNT_SIGN_IN_REQUIRED', 'C-resume')
    return true
  })
  assert.equal(resume.sdk.queries.length, 1, 'C-resume：拦下就不走退路')
  const query = resume.sdk.queries[0]
  assert.equal(query.options.env[RESUME_ENV], '1')
  assert.equal(query.closes, 1, 'C-resume：拦下就关')
  assert.deepEqual(query.pushed, [], 'C-resume：一条 user 都不推')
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

test('按停（spec.signal）：起 query() 之前已中止就不起；初始化结果回来时已中止就以 ABORTED 拒绝、关掉 CLI、一条 user 都不推（open 与 oneShot 一样）', async () => {
  const fake = createScriptedClaudeSdk({ turns: [[...textSampling('不该推'), resultSuccess()]] })
  const sdk = await fake.loadSdk()
  /** 等初始化结果的那一刻中止它（用户在 CLI 起来的路上按停）。 @type {AbortController | null} */
  let abortOnInit = null
  const wrapped = {
    ...sdk,
    query: (/** @type {any} */ params) => {
      const query = /** @type {any} */ (sdk.query(params))
      const init = query.initializationResult
      query.initializationResult = () => { abortOnInit?.abort(); return init() }
      return query
    },
  }
  const driver = new ClaudeDriver({ loadSdk: async () => wrapped, resolveToken: async () => TOKEN, instanceId: INSTANCE, runtimeCwd: CWD, parentEnv: HOSTILE_PARENT, spawn: fakeSpawn().spawn })
  await assert.rejects(driver.open({ ...specOf(), signal: AbortSignal.abort() }), { code: 'ABORTED' })
  await assert.rejects(driver.oneShot({ account: specOf().account, model: 'claude-sonnet-5-5', system: 's', prompt: 'p', signal: AbortSignal.abort() }), { code: 'ABORTED' })
  assert.equal(fake.queries.length, 0, '已中止的不起 query()')
  const opening = new AbortController()
  abortOnInit = opening
  await assert.rejects(driver.open({ ...specOf(), signal: opening.signal }), { code: 'ABORTED' })
  const oneShotting = new AbortController()
  abortOnInit = oneShotting
  await assert.rejects(driver.oneShot({ account: specOf().account, model: 'claude-sonnet-5-5', system: 's', prompt: 'p', signal: oneShotting.signal }), { code: 'ABORTED' })
  assert.equal(fake.queries.length, 2)
  for (const query of fake.queries) {
    assert.deepEqual(query.pushed, [], '一条 user 都不推')
    assert.equal(query.closes, 1)
  }
})

test('用量读不到就不报（查不到不显示成 0）：message_start 没有 usage、message_delta 没有 output_tokens 时 DSH 拿不到 usage 块、照常收尾；都有时输出数取 message_delta 的', async (t) => {
  /** @param {FakeStep} step @param {string} type */
  const isEvent = (step, type) => 'type' in step && step.type === 'stream_event' && /** @type {any} */ (step).event.type === type
  const base = textSampling('你好呀')
  const startNoUsage = base.map((step) => (isEvent(step, 'message_start')
    ? streamEvent({ type: 'message_start', message: { id: 'msg_nu', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [] } }) : step))
  const deltaNoUsage = base.map((step) => (isEvent(step, 'message_delta') ? streamEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } }) : step))
  /** @type {Array<[string, FakeStep[], unknown]>} */
  const cases = [
    ['message_start 没有 usage', startNoUsage, undefined],
    ['message_delta 没有 output_tokens', deltaNoUsage, undefined],
    ['都有', base, { inputTokens: 100, outputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0 }],
  ]
  for (const [what, turn, expected] of cases) {
    const { driver } = rig({ turns: [[...turn, resultSuccess()]] })
    const session = await openFor(t, driver, specOf())
    const events = await readUntil(session, turnEnd)
    const writer = new ChunkWriter()
    const results = events.map((event) => writer.write(event))
    const chunks = results.flatMap((result) => result.chunks)
    assert.deepEqual(results.map((result) => result.end).filter((end) => end !== null), ['finish'], what + '：照常收尾，不当半截流')
    assert.deepEqual(/** @type {any} */ (chunks.find((chunk) => chunk.type === 'usage'))?.usage, expected, what)
    assert.equal(chunks.at(-1)?.type, 'finish')
  }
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

// 照真的 Messages 接口的样子拼一次采样：被 max_tokens 截断的块照样有 content_block_stop，在 message_delta 之前。
const cutStart = streamEvent({ type: 'message_start', message: { usage: { input_tokens: 3 } } })
/** 一个调用块（json 可以是半截）。 @param {number} index @param {string} id @param {string} json */
const callBlock = (index, id, json) => [
  streamEvent({ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: NATIVE_TOOL_PREFIX + 'read', input: {} } }),
  streamEvent({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json } }),
  streamEvent({ type: 'content_block_stop', index }),
]
/** 一个文字块。 @param {number} index @param {string} text */
const textBlock = (index, text) => [
  streamEvent({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }),
  streamEvent({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } }),
  streamEvent({ type: 'content_block_stop', index }),
]
/** @param {string} stopReason */
const deltaWith = (stopReason) => streamEvent({ type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 9 } })

test('max_tokens 截在调用参数里（被截的块照真接口先有 content_block_stop）：不当参数坏了判 dead；完整的照 tool-calls 交，被截的丢掉、CLI 派发来也当场以错误答；只有文字加被截的照 max-tokens 收尾', async () => {
  const { driver, sdk } = rig({ turns: [[cutStart, ...callBlock(0, 'toolu_A', '{"path":"a"}'), ...callBlock(1, 'toolu_B', '{"path":"b'), deltaWith('max_tokens'), streamEvent({ type: 'message_stop' }), { pause: 'silent' }]] })
  const session = await driver.open(specOf())
  const got = await readUntil(session, (event) => event.type === 'sampling-end' || event.type === 'dead')
  assert.deepEqual(got, [
    { type: 'tool-call', id: 'toolu_A', name: 'read', args: { path: 'a' } },
    { type: 'usage', inputTokens: 3, outputTokens: 9 },
    { type: 'sampling-end', callIds: ['toolu_A'] },
  ])
  const server = /** @type {FakeMcpServer} */ (/** @type {unknown} */ (sdk.queries[0].options.mcpServers.dsh.instance))
  assert.equal((await within(server.callTool({ name: 'read', arguments: {}, _meta: { 'claudecode/toolUseId': 'toolu_B' } }), '被截的调用')).isError, true)
  await assert.rejects(session.answer('toolu_B', { text: 'x', isError: false }))
  await session.close()
  // 前面只有文字：usage、turn-end max-tokens、dead（不是「参数不是 JSON」）。
  const textOnly = rig({ turns: [[cutStart, ...textBlock(0, '写到一半'), ...callBlock(1, 'toolu_C', '{"path":"c'), deltaWith('max_tokens'), streamEvent({ type: 'message_stop' })]] })
  const textSession = await textOnly.driver.open(specOf())
  const events = await readUntil(textSession, () => false)
  assert.deepEqual(events.map((event) => event.type), ['block-start', 'text', 'block-end', 'usage', 'turn-end', 'dead'])
  assert.deepEqual(events[4], { type: 'turn-end', reason: 'max-tokens' })
  // 别的 stop_reason 下参数不是 JSON 照旧 dead，同一次采样里完整的调用也不交。
  const broken = rig({ turns: [[cutStart, ...callBlock(0, 'toolu_D', '{"path":"d"}'), ...callBlock(1, 'toolu_E', '{"path":'), deltaWith('tool_use'), streamEvent({ type: 'message_stop' })]] })
  const brokenSession = await broken.driver.open(specOf())
  const brokenEvents = await readUntil(brokenSession, () => false)
  assert.deepEqual(brokenEvents.map((event) => event.type), ['dead'])
  assert.ok(brokenEvents[0].type === 'dead' && brokenEvents[0].reason.includes('toolu_E'))
})

test('stop_reason \'model_context_window_exceeded\'（CLI 同 max_tokens 一样对待）：只有文字的照 max-tokens 收尾，不是 UNKNOWN；有完整的调用照 tool-calls 交', async () => {
  const { driver } = rig({ turns: [[...textSampling('写满了窗口', { stopReason: 'model_context_window_exceeded' })]] })
  const session = await driver.open(specOf())
  const events = await readUntil(session, () => false)
  assert.equal(events.some((event) => event.type === 'failure'), false, JSON.stringify(events))
  assert.deepEqual(events.slice(-2).map((event) => event.type), ['turn-end', 'dead'])
  assert.deepEqual(events.at(-2), { type: 'turn-end', reason: 'max-tokens' })
  const withCall = rig({ turns: [[cutStart, ...callBlock(0, 'toolu_W', '{"path":"w"}'), ...callBlock(1, 'toolu_X', '{"pa'), deltaWith('model_context_window_exceeded'), streamEvent({ type: 'message_stop' }), { pause: 'silent' }]] })
  const callSession = await withCall.driver.open(specOf())
  const got = await readUntil(callSession, (event) => event.type === 'sampling-end' || event.type === 'dead')
  assert.deepEqual(got.at(-1), { type: 'sampling-end', callIds: ['toolu_W'] })
  await callSession.close()
})

test('MCP 的 tools/call 没带调用 id：答错误，同时会话判 dead（DSH 照自己的历史重建），不留着一个 DSH 跑了、原生却当失败的调用', async (t) => {
  const { driver, sdk } = rig({ turns: [[cutStart, ...callBlock(0, 'toolu_N', '{"path":"n"}'), deltaWith('tool_use'), streamEvent({ type: 'message_stop' }), { pause: 'silent' }]] })
  const session = await openFor(t, driver, specOf())
  const got = await readUntil(session, (event) => event.type === 'sampling-end')
  assert.deepEqual(got[0], { type: 'tool-call', id: 'toolu_N', name: 'read', args: { path: 'n' } })
  const server = /** @type {FakeMcpServer} */ (/** @type {unknown} */ (sdk.queries[0].options.mcpServers.dsh.instance))
  assert.equal((await within(server.callTool({ name: 'read', arguments: { path: 'n' } }), '没带 id 的调用')).isError, true)
  const rest = await readUntil(session, () => false)
  assert.deepEqual(rest.map((event) => event.type), ['dead'])
  await assert.rejects(session.answer('toolu_N', { text: 'x', isError: false }))
})

test('同一个调用 id 的 tools/call 来了两次（第一个还在等）：两个都拿到 DSH 的那一份答复，第一个不被顶掉、不一直挂着', async (t) => {
  const { driver, sdk } = rig({ turns: [[cutStart, ...callBlock(0, 'toolu_R', '{"path":"r"}'), deltaWith('tool_use'), streamEvent({ type: 'message_stop' }), { pause: 'silent' }]] })
  const session = await openFor(t, driver, specOf())
  await readUntil(session, (event) => event.type === 'sampling-end')
  const server = /** @type {FakeMcpServer} */ (/** @type {unknown} */ (sdk.queries[0].options.mcpServers.dsh.instance))
  const params = { name: 'read', arguments: { path: 'r' }, _meta: { 'claudecode/toolUseId': 'toolu_R' } }
  const first = server.callTool(params)
  const second = server.callTool(params)
  await session.answer('toolu_R', { text: 'r 的内容', isError: false })
  const want = { content: [{ type: 'text', text: 'r 的内容' }], isError: false }
  assert.deepEqual(await within(first, '第一个 tools/call'), want)
  assert.deepEqual(await within(second, '第二个 tools/call'), want)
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

test('半截流（G39）：CLI 在字节看门狗之后替断流补的收尾（content_block_stop、stop_reason null 的 message_delta、message_stop）不是 UNKNOWN，已出块就以 STREAM_CLOSED 结束；留着的调用丢掉、不交 usage', async () => {
  const halfStart = streamEvent({ type: 'message_start', message: { usage: { input_tokens: 3 } } })
  // 真 CLI 2.1.332 照这个次序补（stop_reason null、stop_sequence null，带它自己数的 usage）。
  const cliClose = (/** @type {number} */ index) => [
    streamEvent({ type: 'content_block_stop', index }),
    streamEvent({ type: 'message_delta', delta: { stop_reason: null, stop_sequence: null }, usage: { output_tokens: 4 } }),
    streamEvent({ type: 'message_stop' }),
  ]
  const stalled = rig({ turns: [[halfStart,
    streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '停住之前' } }),
    ...cliClose(0), { pause: 'silent' }]] })
  const session = await stalled.driver.open(specOf())
  const events = await readUntil(session, (event) => event.type === 'sampling-end' || event.type === 'failure' || event.type === 'dead')
  assert.deepEqual(events, [{ type: 'block-start', block: 'text' }, { type: 'text', delta: '停住之前' }, { type: 'block-end' }, { type: 'sampling-end', callIds: [] }])
  const writer = new ChunkWriter()
  const ends = events.map((event) => writer.write(event).end).filter((end) => end !== null)
  assert.deepEqual(ends.map((end) => typeof end === 'object' ? end.code : end), ['STREAM_CLOSED'])
  await session.close()
  // 补收尾之前已经完整的调用：不交给 DSH（同 G39 的半截流）。
  const withCall = rig({ turns: [[halfStart, ...callBlock(0, 'toolu_S', '{"path":"s"}'),
    streamEvent({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    streamEvent({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '又停住' } }),
    ...cliClose(1), { pause: 'silent' }]] })
  const callSession = await withCall.driver.open(specOf())
  const got = await readUntil(callSession, (event) => event.type === 'sampling-end' || event.type === 'failure' || event.type === 'dead')
  assert.equal(got.some((event) => event.type === 'tool-call' || event.type === 'usage'), false, JSON.stringify(got))
  assert.deepEqual(got.at(-1), { type: 'sampling-end', callIds: [] })
  await callSession.close()
})

// ── ClaudeDriver 三（B9）：种入与 C-resume、claude-files.js（G17 乙、G33、G36） ──
// 账号目录一律是测试运行器给的临时目录（沙箱里 HOME 也是假的）；「缺省账号目录」照它的样子摆成 <假 HOME>/.claude，旁边有 CLI 自己的东西。

/** 测试用的临时根目录，测完删。 @param {import('node:test').TestContext} t */
async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'forge-b9-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

/**
 * 一棵目录的样子：相对路径 → 'dir' 或文件内容与修改时间。不跟符号链接。
 * @param {string} root @returns {Promise<Map<string, string>>}
 */
async function snapshot(root) {
  /** @type {Map<string, string>} */
  const out = new Map()
  /** @param {string} dir */
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      const rel = relative(root, path).split(sep).join('/')
      if (entry.isDirectory()) {
        out.set(rel, 'dir')
        await walk(path)
      } else {
        const info = await lstat(path)
        out.set(rel, entry.isSymbolicLink() ? 'link' : info.mtimeMs + ':' + (await readFile(path, 'utf8')))
      }
    }
  }
  await walk(root)
  return out
}

/** 两次样子之间变了的路径（多了、少了、改了），排好序。 @param {Map<string, string>} before @param {Map<string, string>} after */
function changed(before, after) {
  const paths = new Set([...before.keys(), ...after.keys()])
  return [...paths].filter((path) => before.get(path) !== after.get(path)).sort()
}

const UUID_A = '11111111-2222-4333-8444-555555555555'
const UUID_B = '66666666-7777-4888-9999-aaaaaaaaaaaa'
/** 一定不在的进程号：比 Linux 能给的最大进程号（2^22）还大，kill(pid, 0) 回 ESRCH。 */
const DEAD_PID = 2147483647

/**
 * 摆一个缺省账号目录：<HOME>/.claude.json、<HOME>/.claude/ 里 CLI 自己的东西、别的项目目录、别的实例的目录、本实例另一个会话的种子。
 * @param {string} root
 */
async function defaultAccountHome(root) {
  const home = join(root, 'home')
  const configDir = join(home, '.claude')
  const own = join(configDir, 'projects', PROJECT_DIR_PREFIX + INSTANCE)
  for (const dir of ['sessions', 'backups', 'plugins/store', 'telemetry', 'projects/-work-repo', 'projects/forge-bridge-other-1']) await mkdir(join(configDir, dir), { recursive: true })
  await mkdir(own, { recursive: true })
  await writeFile(join(home, '.claude.json'), '{"fixture":true}\n')
  await writeFile(join(configDir, 'settings.json'), '{}\n')
  await writeFile(join(configDir, 'sessions', '4242.json'), '{}\n')
  await writeFile(join(configDir, 'projects', '-work-repo', UUID_A + '.jsonl'), '{"cli":"own transcript"}\n')
  await writeFile(join(configDir, 'projects', 'forge-bridge-other-1', UUID_A + '.jsonl'), '{"other":"instance"}\n')
  // 本实例另一个还开着的会话的种子：关掉这一个时不该动它。
  await writeFile(join(own, UUID_B + '.jsonl'), '{"sibling":"session"}\n')
  return { home, configDir, own }
}

/** 一份停在助手回答上的种子（带一次调用与结果）。 @type {import('../types/runtime-driver.js').SeedItem[]} */
const SEED_TOOL = [
  { kind: 'user', content: [{ type: 'text', text: '测试：查 otter' }] },
  { kind: 'assistant', text: '我去查。' },
  { kind: 'tool-call', callId: 'call_1', name: 'read', args: { path: 'otter.txt' } },
  { kind: 'tool-result', callId: 'call_1', text: 'OTTER-7731', isError: false },
]
const SEED_ANSWERED = [...SEED_TOOL, { kind: /** @type {const} */ ('assistant'), text: 'OTTER-7731' }]

/** 一个账号在 configDir 上的 spec。 @param {string} configDir @param {Partial<OpenSpec>} [over] */
const seededSpec = (configDir, over = {}) => specOf({ account: { accountId: 'claude:default', configDir, auth: 'login' }, ...over })

test('种入（推 prompt）：种子照 CLI 的行写进 projects/forge-bridge-<实例 id>/<新 uuid>.jsonl，resume 它、不设续跑变量、推 prompt；关掉后删 <uuid>.jsonl 与 <uuid>/；缺省账号目录里别的一概不动', async (t) => {
  const root = await tempRoot(t)
  const { home, configDir, own } = await defaultAccountHome(root)
  const before = await snapshot(home)
  const { driver, sdk } = rig({ turns: [[...textSampling('续上了'), resultSuccess()]], transcript: true })
  const session = /** @type {ClaudeSession} */ (await driver.open(seededSpec(configDir, { seed: SEED_ANSWERED })))
  const query = sdk.queries[0]
  const uuid = String(query.options.resume)
  assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(session.startKind, 'seeded')
  assert.equal(RESUME_ENV in query.options.env, false, '推 prompt 的种入不设续跑变量')
  assert.equal('MCP_CONNECTION_NONBLOCKING' in query.options.env, false)
  assert.deepEqual(query.pushed.map((message) => message.message.content), [[{ type: 'text', text: '测试：第一句' }]])
  // 种子：CLI 的行（B6 的 seedRows），version 是加载自查的、cwd 是 runtime-cwd、sessionId 是这个 uuid、工具名是原生名。
  const file = join(own, uuid + '.jsonl')
  const lines = (await readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(lines.length, 4 + 1, '种子 4 行（user、带 tool_use 的 assistant、tool_result、assistant），再加假 CLI 接上的 1 行')
  const seeded = lines.slice(0, 4)
  assert.ok(seeded.every((row) => row.sessionId === uuid && row.version === '2.1.332' && row.cwd === CWD && row.entrypoint === 'sdk-ts'))
  assert.deepEqual(seeded.map((row) => row.type), ['user', 'assistant', 'user', 'assistant'])
  assert.deepEqual(seeded[1].message.content.map((/** @type {any} */ block) => block.type === 'tool_use' ? block.name : block.text), ['我去查。', NATIVE_TOOL_PREFIX + 'read'])
  assert.equal(seeded[1].message.model, 'claude-sonnet-5-5')
  assert.equal(lines[4].type, 'queue-operation', '假 CLI 把这次的转写接在种子后面（E1(b)）')
  await stat(join(own, uuid, 'tool-results', 'fake-result.txt'))
  const events = await readUntil(session, turnEnd)
  assert.deepEqual(events.at(-1), { type: 'turn-end', reason: 'stop' })
  await session.close()
  await assert.rejects(stat(file), { code: 'ENOENT' })
  await assert.rejects(stat(join(own, uuid)), { code: 'ENOENT' })
  // 整个假 HOME 里，前后变了的只有本实例的目录（它本来就在）里面的东西——而关掉之后那些也删完了：一处都没变。
  assert.deepEqual(changed(before, await snapshot(home)), [])
})

test('种入的文件操作只落在本实例的目录下：开着时多出的、关掉时删掉的，路径全在 .claude/projects/forge-bridge-<实例 id>/ 里（缺省账号目录）', async (t) => {
  const root = await tempRoot(t)
  const { home, configDir } = await defaultAccountHome(root)
  const before = await snapshot(home)
  const { driver } = rig({ turns: [[{ pause: 'silent' }]], transcript: true })
  const session = await driver.open(seededSpec(configDir, { seed: SEED_ANSWERED }))
  const opened = await snapshot(home)
  const prefix = '.claude/projects/' + PROJECT_DIR_PREFIX + INSTANCE + '/'
  const added = changed(before, opened)
  assert.ok(added.length >= 3, JSON.stringify(added))
  for (const path of added) assert.ok(path.startsWith(prefix), '本实例的目录外有变化：' + path)
  await session.close()
  const closed = await snapshot(home)
  for (const path of changed(opened, closed)) assert.ok(path.startsWith(prefix), '关掉时删了本实例的目录外的东西：' + path)
  assert.ok(closed.has(prefix + UUID_B + '.jsonl'), '本实例别的会话的种子不该被删')
  assert.deepEqual(changed(before, closed), [])
})

test('每次重建用新 uuid、写之前建目录：两个种入的会话各自一个文件，关掉一个不删另一个；本实例的目录被删掉之后再种照样写得进', async (t) => {
  const root = await tempRoot(t)
  const configDir = join(root, 'slot-1')
  const own = join(configDir, 'projects', PROJECT_DIR_PREFIX + INSTANCE)
  const { driver, sdk } = rig({ turns: [[{ pause: 'silent' }]] })
  const a = await driver.open(seededSpec(configDir, { seed: SEED_ANSWERED }))
  const b = await driver.open(seededSpec(configDir, { seed: SEED_ANSWERED }))
  const [ua, ub] = sdk.queries.map((query) => String(query.options.resume))
  assert.notEqual(ua, ub)
  assert.deepEqual((await readdir(own)).sort(), [ua + '.jsonl', ub + '.jsonl'].sort())
  await a.close()
  assert.deepEqual(await readdir(own), [ub + '.jsonl'])
  await b.close()
  await assert.rejects(readdir(own), { code: 'ENOENT' }, '最后一个会话关掉后本实例的空目录删掉')
  // 目录不在了（本实例最后一个会话关掉时删的，或别的实例当陈旧删的）：下一次种入照样先建目录。
  await rm(join(configDir, 'projects'), { recursive: true, force: true })
  const c = await driver.open(seededSpec(configDir, { seed: SEED_ANSWERED }))
  const uc = String(sdk.queries[2].options.resume)
  assert.ok(![ua, ub].includes(uc))
  await stat(join(own, uc + '.jsonl'))
  await c.close()
  await assert.rejects(readdir(own), { code: 'ENOENT' }, '最后一个会话关掉后本实例的空目录删掉')
})

test('全新会话：不写种子、不带 resume；CLI 写在本实例目录里的转写（uuid 取 system/init 的 session_id）关掉时删掉', async (t) => {
  const root = await tempRoot(t)
  const configDir = join(root, 'slot-2')
  const own = join(configDir, 'projects', PROJECT_DIR_PREFIX + INSTANCE)
  const { driver, sdk } = rig({ turns: [[...textSampling('你好'), resultSuccess()]], transcript: true })
  const session = /** @type {ClaudeSession} */ (await driver.open(seededSpec(configDir)))
  assert.equal(session.startKind, 'fresh')
  assert.equal('resume' in sdk.queries[0].options, false)
  await readUntil(session, turnEnd)
  const sid = sdk.queries[0].sessionId
  assert.deepEqual((await readdir(own)).sort(), [sid, sid + '.jsonl'].sort())
  await session.close()
  await assert.rejects(readdir(own), { code: 'ENOENT' }, '最后一个会话关掉后本实例的空目录删掉')
})

test('关掉时先等 CLI 子进程退出再删（它可能还在往转写里写）；退出了才删', async (t) => {
  const root = await tempRoot(t)
  const configDir = join(root, 'slot-3')
  const own = join(configDir, 'projects', PROJECT_DIR_PREFIX + INSTANCE)
  // 子进程不随 SDK 的 signal 退出：由测试决定它什么时候退。
  const inner = fakeSpawn()
  /** @type {any} */
  let child = null
  const spawn = { ...inner, spawn: /** @type {typeof inner.spawn} */ ((command, args, options) => (child = inner.spawn(command, args, { ...options, signal: new AbortController().signal }))) }
  const { driver, sdk } = rig({ turns: [[{ pause: 'silent' }]] }, {}, spawn)
  const session = await driver.open(seededSpec(configDir, { seed: SEED_ANSWERED }))
  const file = join(own, String(sdk.queries[0].options.resume) + '.jsonl')
  let closed = false
  const closing = session.close().then(() => { closed = true })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(closed, false, '子进程还没退出，close 不该落定')
  await stat(file)
  child.kill('SIGTERM')
  await within(closing, '子进程退出之后 close 落定')
  await assert.rejects(stat(file), { code: 'ENOENT' })
})

/**
 * E2 记下的一次 C-resume（cresume20-proxy-sonnet-5-5 的第 2 次，毫秒照记下的、从 query() 起算）：标题、命令起止、system/init、
 * requesting，续跑那次采样调 DSH 的工具、答完再采样一次文字，result。消息的样子照 CLI 原样，值是编的。
 * @returns {FakeStep[]}
 */
function cresumeRecorded() {
  /** @param {number} t @param {FakeStep[]} steps */
  const at = (t, steps) => steps.map((step) => ({ ...step, t }))
  return [
    { type: 'system', subtype: 'session_title_changed', title: SESSION_TITLE, t: 0 },
    { type: 'command_lifecycle', command_uuid: 'fixture-command', state: 'started', t: 2 },
    { type: 'system', subtype: 'init', model: 'claude-sonnet-5-5', tools: [NATIVE_TOOL_PREFIX + 'read'], mcp_servers: [{ name: 'dsh', status: 'connected', source: 'sdk' }], permissionMode: 'default', apiKeySource: 'none', claude_code_version: '2.1.332', t: 40 },
    { type: 'system', subtype: 'status', status: 'requesting', t: 43 },
    ...at(59, toolSampling([{ id: 'toolu_bench_0001', name: NATIVE_TOOL_PREFIX + 'read', input: { path: 'beta.txt' } }]).slice(0, -1)),
    rateLimitEvent({ status: 'allowed', isUsingOverage: false }),
    { calls: [{ id: 'toolu_bench_0001', name: NATIVE_TOOL_PREFIX + 'read', input: { path: 'beta.txt' } }], t: 81 },
    { type: 'system', subtype: 'status', status: 'requesting', t: 83 },
    ...at(89, textSampling('BETA-202 it is.')),
    { ...resultSuccess(), t: 93 },
  ]
}

test('C-resume 序列重放（G33）：种子以工具结果结尾，带 CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1 resume 新 uuid、一条 user 都不推，不设 MCP_CONNECTION_NONBLOCKING；清单 parked 就照这个原生走完续跑的回合', async (t) => {
  const root = await tempRoot(t)
  const configDir = join(root, 'slot-4')
  const own = join(configDir, 'projects', PROJECT_DIR_PREFIX + INSTANCE)
  const { driver, sdk } = rig({ turns: [cresumeRecorded()], init: false, timing: 'recorded' })
  const session = /** @type {ClaudeSession} */ (await driver.open(seededSpec(configDir, { seed: SEED_TOOL, start: { resumeAtResults: true } })))
  assert.equal(sdk.queries.length, 1, 'parked 时不该走退路')
  const query = sdk.queries[0]
  assert.equal(session.startKind, 'c-resume')
  assert.equal(query.options.env[RESUME_ENV], '1')
  assert.equal('MCP_CONNECTION_NONBLOCKING' in query.options.env, false)
  assert.ok(isSessionId(query.options.resume))
  const seed = (await readFile(join(own, query.options.resume + '.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(seed.at(-1).message.content.map((/** @type {any} */ block) => [block.type, block.tool_use_id]), [['tool_result', 'call_1']], '种子停在工具结果上')
  /** @type {NativeEvent[]} */
  const events = []
  for (let round = 0; round < 3; round += 1) {
    const got = await readUntil(session, (event) => turnEnd(event) || (event.type === 'sampling-end' && event.callIds.length > 0))
    events.push(...got)
    const last = got.at(-1)
    if (last?.type === 'sampling-end') for (const id of last.callIds) await session.answer(id, { text: 'BETA-202', isError: false })
    else break
  }
  assert.deepEqual(events.filter((event) => event.type === 'tool-call'), [{ type: 'tool-call', id: 'toolu_bench_0001', name: 'read', args: { path: 'beta.txt' } }])
  assert.equal(events.filter((event) => event.type === 'text').map((event) => /** @type {{ delta: string }} */ (event).delta).join(''), 'BETA-202 it is.')
  assert.deepEqual(events.at(-1), { type: 'turn-end', reason: 'stop' })
  assert.deepEqual(query.mcpCalls.map((call) => call.result), [{ content: [{ type: 'text', text: 'BETA-202' }], isError: false }])
  assert.deepEqual(query.pushed, [], 'C-resume 一条 user 都不推')
  assert.deepEqual(query.calls, ['resume-turn', 'initializationResult'])
  await session.close()
  await assert.rejects(readdir(own), { code: 'ENOENT' }, '最后一个会话关掉后本实例的空目录删掉')
})

test('G33 的退路：C-resume 起来时 initializationResult() 里没有 sdk_mcp_manifests_parked.dsh === \'parked\' 就立刻关掉，改走「种入到结果为止、再推续跑话」（新 uuid、不设续跑变量）', async (t) => {
  for (const parked of [{}, { dsh: 'pending' }, { other: 'parked' }]) {
    const root = await tempRoot(t)
    const configDir = join(root, 'slot-5')
    const own = join(configDir, 'projects', PROJECT_DIR_PREFIX + INSTANCE)
    const { driver, sdk } = rig({ turns: [[...textSampling('退路上续上了'), resultSuccess()]], parked })
    const session = /** @type {ClaudeSession} */ (await driver.open(seededSpec(configDir, { seed: SEED_TOOL, start: { resumeAtResults: true } })))
    const what = JSON.stringify(parked)
    assert.equal(sdk.queries.length, 2, what)
    const [first, second] = sdk.queries
    // 第一个：C-resume，核出没 parked 就关，一条都没推。
    assert.equal(first.options.env[RESUME_ENV], '1', what)
    assert.deepEqual(first.calls, ['resume-turn', 'initializationResult', 'close'], what)
    assert.deepEqual(first.pushed, [], what)
    // 第二个：新 uuid 的同一份种子，不设续跑变量，推一条续跑话（回合开头，不带 priority）。
    assert.ok(isSessionId(second.options.resume) && second.options.resume !== first.options.resume, what)
    assert.equal(RESUME_ENV in second.options.env, false, what)
    assert.deepEqual(second.pushed, [{ type: 'user', message: { role: 'user', content: [{ type: 'text', text: RESUME_PROMPT }] }, parent_tool_use_id: null }], what)
    assert.equal(RESUME_PROMPT, 'Continue from where you left off.')
    assert.equal(session.startKind, 'c-resume-fallback', what)
    // 第一个的种子在 open 落定前就删了；第二个的在。
    assert.deepEqual(await readdir(own), [second.options.resume + '.jsonl'], what)
    const rows = (await readFile(join(own, second.options.resume + '.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.deepEqual(rows.map((row) => row.message.content), seedRows(SEED_TOOL, { sessionId: UUID_A, cwd: CWD, version: '2.1.332', model: 'claude-sonnet-5-5', toolName: (name) => NATIVE_TOOL_PREFIX + name }).map((row) => row.message.content), what)
    const events = await readUntil(session, turnEnd)
    assert.equal(events.filter((event) => event.type === 'text').map((event) => /** @type {{ delta: string }} */ (event).delta).join(''), '退路上续上了', what)
    await session.close()
    await assert.rejects(readdir(own), { code: 'ENOENT' }, what)
  }
})

test('运行时守门：resume 只能是 uuid；CLAUDE_CODE_RESUME_INTERRUPTED_TURN 只能是 \'1\' 且只和 resume 一起出现', () => {
  const ok = claudeQueryOptionsFor({})
  ok.resume = UUID_A
  assert.doesNotThrow(() => assertProductOptions(ok))
  ok.env[RESUME_ENV] = '1'
  assert.doesNotThrow(() => assertProductOptions(ok))
  const badResume = claudeQueryOptionsFor({})
  badResume.resume = '../../x'
  assert.throws(() => assertProductOptions(badResume), /resume/)
  const envWithoutResume = claudeQueryOptionsFor({})
  envWithoutResume.env[RESUME_ENV] = '1'
  assert.throws(() => assertProductOptions(envWithoutResume), new RegExp(RESUME_ENV))
  const wrongValue = claudeQueryOptionsFor({})
  wrongValue.resume = UUID_A
  wrongValue.env[RESUME_ENV] = 'true'
  assert.throws(() => assertProductOptions(wrongValue), new RegExp(RESUME_ENV))
})

test('claude-files：路径只能落在 projects/forge-bridge-<实例 id>/ 下；会话 id 不是 uuid、实例 id 带别的字符、账号目录不是绝对路径都拒绝；同名种子不覆盖', async (t) => {
  const root = await tempRoot(t)
  const configDir = join(root, 'slot-6')
  assert.equal(instanceDir(configDir, INSTANCE), join(configDir, 'projects', 'forge-bridge-' + INSTANCE))
  const paths = sessionPaths({ configDir, instanceId: INSTANCE, sessionId: UUID_A })
  assert.deepEqual(paths, { dir: instanceDir(configDir, INSTANCE), file: join(instanceDir(configDir, INSTANCE), UUID_A + '.jsonl'), sideDir: join(instanceDir(configDir, INSTANCE), UUID_A) })
  for (const sessionId of ['../' + UUID_A, UUID_B.toUpperCase(), UUID_A + '/x', '', 'fake-session']) {
    assert.throws(() => sessionPaths({ configDir, instanceId: INSTANCE, sessionId }), TypeError, sessionId)
    await assert.rejects(writeSeed({ configDir, instanceId: INSTANCE, sessionId, text: 'x\n' }), TypeError)
    await assert.rejects(removeSession({ configDir, instanceId: INSTANCE, sessionId }), TypeError)
  }
  for (const instanceId of ['..', 'a/b', '', 'a.b']) assert.throws(() => instanceDir(configDir, instanceId), TypeError, instanceId)
  assert.throws(() => instanceDir('relative/dir', INSTANCE), TypeError)
  const file = await writeSeed({ configDir, instanceId: INSTANCE, sessionId: UUID_A, text: '{"a":1}\n' })
  assert.equal(file, paths.file)
  await assert.rejects(writeSeed({ configDir, instanceId: INSTANCE, sessionId: UUID_A, text: '{"b":2}\n' }), { code: 'EEXIST' })
  assert.equal(await readFile(file, 'utf8'), '{"a":1}\n')
  await mkdir(join(paths.sideDir, 'tool-results'), { recursive: true })
  await writeFile(join(paths.sideDir, 'tool-results', 'r.txt'), 'r')
  await writeFile(join(paths.dir, UUID_B + '.jsonl'), 'b')
  await removeSession({ configDir, instanceId: INSTANCE, sessionId: UUID_A })
  assert.deepEqual(await readdir(paths.dir), [UUID_B + '.jsonl'])
  await removeSession({ configDir, instanceId: INSTANCE, sessionId: UUID_A })
  // 本实例的最后一个会话删掉之后目录空了：连目录一起删（H1b 第 7 行：重载后旧实例的空目录不留）；再删一次、目录已不在都不抛
  await removeSession({ configDir, instanceId: INSTANCE, sessionId: UUID_B })
  await assert.rejects(readdir(paths.dir), { code: 'ENOENT' })
  assert.deepEqual(await readdir(join(configDir, 'projects')), [])
  await removeSession({ configDir, instanceId: INSTANCE, sessionId: UUID_B })
  // 目录被删之后再写种子照样建目录
  assert.equal(await writeSeed({ configDir, instanceId: INSTANCE, sessionId: UUID_B, text: '{"c":3}\n' }), sessionPaths({ configDir, instanceId: INSTANCE, sessionId: UUID_B }).file)
})

test('claude-files：写种子时建好目录之后、写之前，本实例别的会话关掉把空目录删了（removeSession）：再建一次、再写一次；又被删就照实抛 ENOENT，不再试', async (t) => {
  const root = await tempRoot(t)
  const configDir = join(root, 'slot-6b')
  const { dir } = sessionPaths({ configDir, instanceId: INSTANCE, sessionId: UUID_A })
  // writeSeed 用的是 node:fs/promises 的具名导出：改内置模块的导出对象再同步活绑定，在 mkdir 返回之后插进别的会话的 removeSession
  const realMkdir = fsPromises.mkdir
  /** @type {string[]} */ const calls = []
  let interfere = 0
  /** @param {Parameters<typeof realMkdir>} args */
  const racingMkdir = async (...args) => {
    const made = await realMkdir(...args)
    if (args[0] === dir) {
      calls.push(String(args[0]))
      if (interfere > 0) {
        interfere -= 1
        await removeSession({ configDir, instanceId: INSTANCE, sessionId: UUID_B })
      }
    }
    return made
  }
  /** @type {any} */ (fsPromises).mkdir = racingMkdir
  syncBuiltinESMExports()
  try {
    interfere = 1
    const file = await writeSeed({ configDir, instanceId: INSTANCE, sessionId: UUID_A, text: '{"a":1}\n' })
    assert.equal(calls.length, 2, '第一次写撞上目录被删之后再建一次')
    assert.equal(await readFile(file, 'utf8'), '{"a":1}\n')
    await removeSession({ configDir, instanceId: INSTANCE, sessionId: UUID_A })
    calls.length = 0
    interfere = 2
    await assert.rejects(writeSeed({ configDir, instanceId: INSTANCE, sessionId: UUID_A, text: '{"a":1}\n' }), { code: 'ENOENT' })
    assert.equal(calls.length, 2, '只再试一次')
  } finally {
    /** @type {any} */ (fsPromises).mkdir = realMkdir
    syncBuiltinESMExports()
  }
})

test('陈旧目录（可拨时钟）：主人进程已不在的别的实例的 forge-bridge-* 里最新的修改时间早于时限才删；本实例的、新鲜的（深处有一个新文件也算）、别的项目目录、不是目录的都不删', async (t) => {
  const root = await tempRoot(t)
  const configDir = join(root, 'slot-7')
  const projects = join(configDir, 'projects')
  const base = Date.now()
  const old = new Date(base - 2 * DEFAULT_STALE_MS)
  /** 主人进程已不在的别的实例（进程号用不到的那么大；记下的陈旧时限 1 毫秒，算的是本实例的）。 @param {string} tag */
  const dead = (tag) => PROJECT_DIR_PREFIX + newInstanceId({ pid: DEAD_PID, staleMs: 1, nonce: tag })
  /** 建一个目录（连里面的东西）并把修改时间拨到 when。 @param {string} name @param {Date} when @param {Date} [deep] */
  const make = async (name, when, deep) => {
    const dir = join(projects, name)
    await mkdir(join(dir, UUID_A, 'tool-results'), { recursive: true })
    await writeFile(join(dir, UUID_A + '.jsonl'), '{}\n')
    await writeFile(join(dir, UUID_A, 'tool-results', 'r.txt'), 'r')
    for (const path of [join(dir, UUID_A, 'tool-results', 'r.txt'), join(dir, UUID_A, 'tool-results'), join(dir, UUID_A + '.jsonl'), join(dir, UUID_A), dir]) await utimes(path, when, when)
    if (deep !== undefined) await utimes(join(dir, UUID_A, 'tool-results', 'r.txt'), deep, deep)
  }
  await make(PROJECT_DIR_PREFIX + INSTANCE, old)
  await make(dead('stale-1'), old)
  await make(dead('fresh-1'), new Date(base))
  await make(dead('deepfresh-1'), old, new Date(base))
  await make('-work-repo', old)
  // 普通 Claude Code 项目目录，路径编码的名字比 forge-bridge- 前缀长；后一个去掉前缀那么长的一截恰好像一个主人已不在的实例号，
  // 只靠前缀那一道挡住。都不删。
  const lookalike = '-home-user-a-' + newInstanceId({ pid: DEAD_PID, staleMs: 1, nonce: 'repo' })
  assert.equal('-home-user-a-'.length, PROJECT_DIR_PREFIX.length)
  await make('-home-user-work-some-repo', old)
  await make(lookalike, old)
  await mkdir(join(projects, dead('empty-1')))
  await utimes(join(projects, dead('empty-1')), old, old)
  await writeFile(join(projects, dead('file-1')), 'not a dir')
  await utimes(join(projects, dead('file-1')), old, old)
  await symlink(join(projects, dead('stale-1')), join(projects, dead('link-1')))
  const names = async () => (await readdir(projects)).sort()
  const all = await names()
  // 时钟拨在时限前一刻：一个都不删（陈旧的那个此刻还差一点）。
  const staleMs = DEFAULT_STALE_MS
  const sweptEarly = await sweepStale({ configDir, instanceId: INSTANCE, staleMs, now: old.getTime() + staleMs })
  assert.deepEqual(sweptEarly, { removed: [], errors: [] })
  assert.deepEqual(await names(), all)
  // 拨到现在：别的实例陈旧的（连空着的）删掉，其余都在。
  const swept = await sweepStale({ configDir, instanceId: INSTANCE, staleMs, now: base })
  assert.deepEqual(swept.errors, [])
  assert.deepEqual(swept.removed.sort(), [dead('empty-1'), dead('stale-1')].sort())
  assert.deepEqual(await names(), all.filter((name) => !swept.removed.includes(name)))
  // 再拨到「新鲜的」也过了时限：它们才删；本实例的、别的项目目录、文件、链接始终在。
  const later = await sweepStale({ configDir, instanceId: INSTANCE, staleMs, now: base + staleMs + 1 })
  assert.deepEqual(later.removed.sort(), [dead('deepfresh-1'), dead('fresh-1')].sort())
  assert.deepEqual(await names(), ['-home-user-work-some-repo', lookalike, '-work-repo', dead('file-1'), dead('link-1'), PROJECT_DIR_PREFIX + INSTANCE].sort())
  // 没有 projects/ 的账号目录：什么都不做。
  assert.deepEqual(await sweepStale({ configDir: join(root, 'no-such-slot'), instanceId: INSTANCE, staleMs, now: base }), { removed: [], errors: [] })
})

test('陈旧目录的保底：走到深度上限还有下一层、或项数超了上限的，当新鲜不删（最深处一个新文件、一万多个旧文件都一样）；在上限以内的旧目录照删', async (t) => {
  const root = await tempRoot(t)
  const configDir = join(root, 'slot-9')
  const projects = join(configDir, 'projects')
  const base = Date.now()
  const old = new Date(base - 2 * DEFAULT_STALE_MS)
  /** @param {string} tag */
  const dead = (tag) => PROJECT_DIR_PREFIX + newInstanceId({ pid: DEAD_PID, staleMs: 1, nonce: tag })
  // 深的：目录本身算第 0 层，新文件放在第 MAX_WALK_DEPTH + 1 层（五层深）；一路上的目录都拨旧，只有它是新的。
  const levels = Array.from({ length: MAX_WALK_DEPTH }, (_, index) => 'd' + index)
  const deepDir = join(projects, dead('deep-1'), ...levels)
  await mkdir(deepDir, { recursive: true })
  await writeFile(join(deepDir, 'fresh.txt'), 'f')
  for (let depth = levels.length; depth >= 0; depth -= 1) await utimes(join(projects, dead('deep-1'), ...levels.slice(0, depth)), old, old)
  // 同样深、但最深处的文件也是旧的：走不到它，照样当新鲜（保底不看走不到的东西）。
  const deepOld = join(projects, dead('deepold-1'), ...levels)
  await mkdir(deepOld, { recursive: true })
  await writeFile(join(deepOld, 'old.txt'), 'o')
  await utimes(join(deepOld, 'old.txt'), old, old)
  for (let depth = levels.length; depth >= 0; depth -= 1) await utimes(join(projects, dead('deepold-1'), ...levels.slice(0, depth)), old, old)
  // 宽的：一层里放 MAX_WALK_ENTRIES 个旧文件（连目录自己超了上限），全都拨旧。
  const wide = join(projects, dead('wide-1'))
  await mkdir(wide)
  const files = Array.from({ length: MAX_WALK_ENTRIES }, (_, index) => join(wide, 'f' + index))
  for (let start = 0; start < files.length; start += 500) {
    await Promise.all(files.slice(start, start + 500).map(async (file) => { await writeFile(file, ''); await utimes(file, old, old) }))
  }
  await utimes(wide, old, old)
  // 对照：上限以内（深度刚好到上限的文件、项数少一点）的旧目录照删。
  const within = join(projects, dead('within-1'), ...levels.slice(0, MAX_WALK_DEPTH - 1))
  await mkdir(within, { recursive: true })
  await writeFile(join(within, 'old.txt'), 'o')
  await utimes(join(within, 'old.txt'), old, old)
  for (let depth = MAX_WALK_DEPTH - 1; depth >= 0; depth -= 1) await utimes(join(projects, dead('within-1'), ...levels.slice(0, depth)), old, old)
  const swept = await sweepStale({ configDir, instanceId: INSTANCE, staleMs: DEFAULT_STALE_MS, now: base })
  assert.deepEqual(swept.errors, [])
  assert.deepEqual(swept.removed, [dead('within-1')])
  assert.deepEqual((await readdir(projects)).sort(), [dead('deep-1'), dead('deepold-1'), dead('wide-1')].sort())
})

test('陈旧目录只清主人已不在的：别的实例的进程还在时，目录再旧（睡过一觉、时钟跳了）也不删；主人记下的时限比本实例长时按长的算；名字认不出主人的不删', async (t) => {
  const root = await tempRoot(t)
  const configDir = join(root, 'slot-8')
  const projects = join(configDir, 'projects')
  // 实例 id：p<进程号>-s<本实例的陈旧时限>-<随机>；认得出、认不出的样子（裸的 uuid 哪怕前两段全是数字也认不出）。
  const longStale = staleAfterMs(2 * 3600_000, 10 * 60_000)
  const ownStale = staleAfterMs(30 * 60_000, 10 * 60_000)
  assert.deepEqual([longStale, ownStale], [7_800_000, 2_400_000])
  assert.equal(newInstanceId({ pid: 4321, staleMs: longStale, nonce: UUID_A }), 'p4321-s7800000-' + UUID_A)
  assert.deepEqual(instanceOwner('p4321-s7800000-' + UUID_A), { pid: 4321, staleMs: 7_800_000 })
  for (const id of [INSTANCE, UUID_A, '4321-7800000-x', 'p0-s1-x', 'p12-s0-x', 'p12-s1-', 'oldinstance']) assert.equal(instanceOwner(id), null, id)
  for (const pid of [0, -1, 1.5]) assert.throws(() => newInstanceId({ pid, staleMs: 1, nonce: 'x' }), RangeError, String(pid))
  assert.throws(() => newInstanceId({ pid: 1, staleMs: 1, nonce: 'a.b' }), TypeError)
  assert.equal(processAlive(process.pid), true)
  assert.equal(processAlive(DEAD_PID), false)
  const base = Date.now()
  /** @param {string} name @param {number} ageMs */
  const make = async (name, ageMs) => {
    const dir = join(projects, name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, UUID_A + '.jsonl'), '{}\n')
    const when = new Date(base - ageMs)
    await utimes(join(dir, UUID_A + '.jsonl'), when, when)
    await utimes(dir, when, when)
  }
  // 还活着的别的实例（这个测试进程自己的进程号，另一个实例 id）：两天没动也在。
  const live = PROJECT_DIR_PREFIX + newInstanceId({ pid: process.pid, staleMs: ownStale, nonce: UUID_B })
  await make(live, 48 * 3600_000)
  // 主人已不在、配的是 2 小时挂起：45 分钟没动还在（本实例只有 40 分钟），过了它自己的 2 小时 10 分钟才删。
  const longDead = PROJECT_DIR_PREFIX + newInstanceId({ pid: DEAD_PID, staleMs: longStale, nonce: UUID_A })
  await make(longDead, 45 * 60_000)
  // 认不出主人的旧样子：再旧也不删。
  await make('forge-bridge-oldinstance', 48 * 3600_000)
  const own = newInstanceId({ pid: process.pid, staleMs: ownStale, nonce: 'self' })
  const first = await sweepStale({ configDir, instanceId: own, staleMs: ownStale, now: base })
  assert.deepEqual(first, { removed: [], errors: [] })
  assert.deepEqual((await readdir(projects)).sort(), ['forge-bridge-oldinstance', live, longDead].sort())
  const later = await sweepStale({ configDir, instanceId: own, staleMs: ownStale, now: base - 45 * 60_000 + longStale + 1 })
  assert.deepEqual(later, { removed: [longDead], errors: [] })
  assert.deepEqual((await readdir(projects)).sort(), ['forge-bridge-oldinstance', live].sort())
  // 主人进程在不在由 alive 判：同一个目录，判它不在了才按时限删。
  /** @type {number[]} */
  const asked = []
  const gone = await sweepStale({ configDir, instanceId: own, staleMs: ownStale, now: base, alive: (pid) => { asked.push(pid); return false } })
  assert.deepEqual(gone.removed, [live])
  assert.deepEqual(asked, [process.pid])
  assert.deepEqual(await readdir(projects), ['forge-bridge-oldinstance'])
})

test('陈旧时限是 claude.suspendMs 与 claude.idleMs 中较大者 + 10 分钟（缺省 40 分钟）；插件加载时查一次、之后每小时一次，每次现取各个账号目录', async (t) => {
  assert.equal(staleAfterMs(30 * 60_000, 30 * 60_000), 40 * 60_000)
  assert.equal(DEFAULT_STALE_MS, 40 * 60_000)
  assert.equal(staleAfterMs(45 * 60_000, 20 * 60_000), 55 * 60_000)
  assert.equal(staleAfterMs(20 * 60_000, 50 * 60_000), 60 * 60_000)
  assert.throws(() => staleAfterMs(0, 1), RangeError)
  const root = await tempRoot(t)
  const slots = [join(root, 'slot-a'), join(root, 'slot-b')]
  const base = Date.now()
  for (const configDir of slots) {
    const dir = join(configDir, 'projects', PROJECT_DIR_PREFIX + newInstanceId({ pid: DEAD_PID, staleMs: 1, nonce: 'gone-1' }))
    await mkdir(dir, { recursive: true })
    await utimes(dir, new Date(base - 2 * DEFAULT_STALE_MS), new Date(base - 2 * DEFAULT_STALE_MS))
  }
  /** @type {Array<{ fn: () => void, ms: number }>} */
  const intervals = []
  let cleared = 0
  const timers = { setInterval: (/** @type {() => void} */ fn, /** @type {number} */ ms) => { intervals.push({ fn, ms }); return { unref() {} } }, clearInterval: () => { cleared += 1 } }
  let asked = 0
  const sweeper = startStaleSweeper({ configDirs: () => { asked += 1; return slots }, instanceId: INSTANCE, staleMs: DEFAULT_STALE_MS, now: () => base, timers })
  await sweeper.first
  assert.equal(asked, 1)
  assert.deepEqual(intervals.map((interval) => interval.ms), [SWEEP_INTERVAL_MS])
  assert.equal(SWEEP_INTERVAL_MS, 60 * 60_000)
  for (const configDir of slots) assert.deepEqual(await readdir(join(configDir, 'projects')), [])
  // 一小时后又有一个陈旧的：定时器那一下把它删掉。
  const dir = join(slots[1], 'projects', PROJECT_DIR_PREFIX + newInstanceId({ pid: DEAD_PID, staleMs: 1, nonce: 'gone-2' }))
  await mkdir(dir)
  await utimes(dir, new Date(base - 2 * DEFAULT_STALE_MS), new Date(base - 2 * DEFAULT_STALE_MS))
  intervals[0].fn()
  await sweeper.tick()
  assert.equal(asked, 2)
  assert.deepEqual(await readdir(join(slots[1], 'projects')), [])
  sweeper.stop()
  assert.equal(cleared, 1)
  await sweeper.tick()
  assert.equal(asked, 2, 'stop 之后不再查')
})

test('写不了种子、原生起不来：交给 DSH 的说明里只有错误码，没有账号目录的路径；原来的错误只留在 cause 里', async (t) => {
  const root = await tempRoot(t)
  // 账号目录是一个普通文件：写种子时 mkdir 报 ENOTDIR（磁盘满、没权限也是这一条路），node 的说明里带着整条路径。
  const configDir = join(root, 'slot-of-some-account')
  await writeFile(configDir, 'not a directory')
  const { driver, sdk } = rig({ turns: [[...textSampling('不该起'), resultSuccess()]] })
  const failure = /** @type {any} */ (await driver.open(seededSpec(configDir, { seed: SEED_ANSWERED })).then(() => null, (error) => error))
  assert.equal(failure?.code, 'UNKNOWN')
  assert.equal(failure.failure.message, failure.message)
  assert.ok(!failure.message.includes(root) && !failure.message.includes('slot-of-some-account'), failure.message)
  assert.match(failure.message, /ENOTDIR/)
  assert.equal(failure.cause?.code, 'ENOTDIR', '原来的错误留在 cause 里')
  assert.equal(sdk.queries.length, 0, '种子没写成就不起 query()')

  // SDK 等初始化结果时报错（它的说明里可能带 CLI 或工作目录的路径）：TRANSPORT，说明里没有那段路径。
  const fake = createScriptedClaudeSdk({ turns: [[...textSampling('不该推'), resultSuccess()]] })
  const loaded = await fake.loadSdk()
  const leaked = new Error('spawn failed at ' + join(root, 'some', 'path'))
  const wrapped = {
    ...loaded,
    query: (/** @type {any} */ params) => {
      const query = /** @type {any} */ (loaded.query(params))
      query.initializationResult = () => Promise.reject(leaked)
      return query
    },
  }
  const failing = new ClaudeDriver({ loadSdk: async () => wrapped, resolveToken: async () => TOKEN, instanceId: INSTANCE, runtimeCwd: CWD, parentEnv: HOSTILE_PARENT, spawn: fakeSpawn().spawn })
  for (const start of [() => failing.open(specOf()), () => failing.oneShot({ account: specOf().account, model: 'claude-sonnet-5-5', system: 's', prompt: 'p' })]) {
    const error = /** @type {any} */ (await start().then(() => null, (caught) => caught))
    assert.equal(error?.code, 'TRANSPORT')
    assert.ok(!error.message.includes(root), error.message)
    assert.equal(error.cause, leaked, '原来的错误留在 cause 里')
  }
  for (const query of fake.queries) assert.equal(query.closes, 1, '起不来的 CLI 关掉了')
})

test('中断之后才到的 tools/call（中断时还留着没交的、已交给 DSH 没答的调用）：当场以错误答掉，不一直等到会话关掉', async (t) => {
  /** 限时等 onCall 落定；落不定给 'pending'。 @param {Promise<unknown>} answer */
  const within = async (answer) => {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve('pending'), 500) })
    return await Promise.race([answer, late]).finally(() => clearTimeout(timer))
  }
  const held = { id: 'toolu_H', name: NATIVE_TOOL_PREFIX + 'read', input: { path: 'h' } }
  const asked = { id: 'toolu_A', name: NATIVE_TOOL_PREFIX + 'read', input: { path: 'a' } }
  // 一：调用块完整了、message_delta 还没到（驱动留着没交），后面一段文字，然后 CLI 不再出声。
  const heldSampling = toolSampling([held]).slice(0, -3)
  const text = [
    streamEvent({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    streamEvent({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '还在写' } }),
    streamEvent({ type: 'content_block_stop', index: 1 }),
  ]
  const first = rig({ turns: [[...heldSampling, ...text, { pause: 'silent' }]] })
  const one = await openFor(t, first.driver, specOf())
  const before = await readUntil(one, (event) => event.type === 'block-end')
  assert.ok(!before.some((event) => event.type === 'tool-call'), '留着的调用没交给 DSH')
  await one.interrupt()
  assert.deepEqual(await readUntil(one, turnEnd), [{ type: 'turn-end', reason: 'interrupted' }])
  assert.deepEqual(await within(one.onCall({ toolUseId: 'toolu_H' })), { text: '调用被中断了', isError: true })
  // 二：调用已经交给 DSH、DSH 还没答，CLI 还没派发（剧本在这里不再出声）。
  const second = rig({ turns: [[...toolSampling([asked]).slice(0, -1), { pause: 'silent' }]] })
  const two = await openFor(t, second.driver, specOf())
  await readUntil(two, (event) => event.type === 'sampling-end')
  await two.interrupt()
  assert.deepEqual(await readUntil(two, turnEnd), [{ type: 'turn-end', reason: 'interrupted' }])
  assert.deepEqual(await within(two.onCall({ toolUseId: 'toolu_A' })), { text: '调用被中断了', isError: true })
  await assert.rejects(two.answer('toolu_A', { text: 'late', isError: false }), /没有在等/)
})
