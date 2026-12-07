// @ts-check
// 假的 Agent SDK（claude-bridge 方案 4.1：tests/fakes/scripted-claude-sdk.js，B7 建、B8 补失败序列）：一个假 query() 按剧本出 SDK 消息，
// 外加假的 MCP Server 类与两个请求 schema，经 loadSdk 交给 ClaudeDriver（types/claude-sdk.d.ts 的 ClaudeSdk）。不起进程、不连网、不载入真 SDK。
//
// 剧本：turns 是一串回合，每个 query 从头照它演。推进来的第一条 user 开始第一个回合（先出 system/init），之后回合之间每推一条开始下一个；
// 回合中推进来的记作插话（priority 照记）。回合里的一步是：
//   - 一条 SDK 消息（照 CLI 交出的原样写，例如 E0–E4 证据里的 sdk-messages.jsonl、fixtures 的 messages）；可以带 t（相对 query() 的毫秒），
//     timing 为 'recorded' 时照 t 等到那一刻再出，否则不等；
//   - { calls: [{ id, name, input }], t?, echo?, background? }：像 CLI 派发工具一样，先问 canUseTool，放行的经 MCP Server 的 tools/call
//     （_meta 带 'claudecode/toolUseId'）等答复，全部答完再出一条回显 tool_result 的 user（echo 为 false 时不出：剧本里已有 CLI 原样的那条），
//     然后往下演；拒绝的直接回显错误；t 同消息的 t；background 为真时不等答复、不回显，接着往下演（CLI 在流还没完时就派发的样子）；
//   - { pause: 'silent' }：从这里起什么都不出，直到 interrupt 或 close。
// 回合演完不自己收尾：剧本里写 result。interrupt：这一回合剩下的丢掉，出一条 result（error_during_execution、terminal_reason
// 'aborted_streaming'——中断时 CLI 交出的 result 的样子证据里没记，这是假定；驱动不看它的字段）。close：消息结束、读输入停下、
// spawn 时交出的 signal 中止（SDK 关 stdin、宽限之后强杀的样子）。
// 起会话时，选项里有 spawnClaudeCodeProcess 就照 SDK 的样子调它一次（command、args、cwd、env、signal）：args 只由选项里的模型、档位
// 一类推出，从不带环境，令牌只经 env 交出去（E5 V4）。
// 每个 query 记下收到的选项、推进来的消息、canUseTool 的判定、MCP 调用、interrupt 与 close 的次数、initializationResult 与 accountInfo
// 的调用次序（calls），给测试断言。
// 账号信息（initializationResult().account 与 accountInfo()）缺省照 E1(e) 记下的形状：环境里有 CLAUDE_CODE_OAUTH_TOKEN 的是 token 那种，
// 否则是登录那种；script.account 给了就用它。initHang：initializationResult() 一直不落定（CLI 起不来的样子）。
// B8 的失败序列：fixtureTurn 把 tests/fixtures/claude/ 的一份 E4 夹具写成一个回合（CLI 交出的消息原样带毫秒，记下的 MCP 调用按它的
// 毫秒插成 calls 一步，不另出回显）；fixtureScript 再带上夹具记下的账号形状（recordedWith.accountFromInit）。
// B9 的种入与 C-resume：会话 id 是选项里的 resume（CLI 续用种子的 uuid，E1(b)），否则新起一个 uuid，system/init 照它报；选项带 resume、
// 环境里 CLAUDE_CODE_RESUME_INTERRUPTED_TURN 是 '1' 时不等推进来的 user，起来就开第一个回合（CLI 自己续跑，calls 记 'resume-turn'）。
// transcript 为真时像 CLI 一样往 <CLAUDE_CONFIG_DIR>/projects/<CLAUDE_CODE_PROJECT_DIR_NAME>/ 写这次的转写：<会话 id>.jsonl 后面接一行、
// 另建 <会话 id>/tool-results/ 放一个大结果（只在测试给的临时目录里）。

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * @import { ClaudeSdk, ClaudeQuery, ClaudeQueryOptions, ClaudeOneShotOptions, ClaudeMessage, ClaudeUserMessage, ClaudeAccountInfo, ClaudeInitResult,
 *   ClaudeSpawnedProcess, ClaudeSpawnOptions, McpServerInstance, McpCallToolRequest, McpCallToolResult, McpListToolsResult } from '../../types/claude-sdk.js'
 */

/**
 * @typedef {{ id: string, name: string, input: Record<string, unknown> }} FakeCall
 * @typedef {(ClaudeMessage & { t?: number }) | { calls: FakeCall[], t?: number, echo?: boolean, background?: boolean } | { pause: 'silent' }} FakeStep
 * @typedef {{
 *   turns: FakeStep[][],
 *   account?: ClaudeAccountInfo,
 *   parked?: Record<string, string>,
 *   claudeCodeVersion?: string,
 *   timing?: 'immediate' | 'recorded',
 *   init?: boolean,
 *   queryError?: Error,
 *   lateInterrupt?: boolean,
 *   initHang?: boolean,
 *   transcript?: boolean,
 * }} ScriptedClaudeSdkOptions
 *   account：initializationResult().account 与 accountInfo() 交的（缺省一个编的登录账号）；parked：sdk_mcp_manifests_parked（缺省 dsh 'parked'）；
 *   init：回合一开始先出 system/init（缺省 true）；queryError：给了就让 query() 当场抛它；lateInterrupt：interrupt 只记下、这一回合照剧本演完
 *   （中断到达之前 CLI 已经交出、还在路上的那些消息），给「中断之后一概不转」的测试用。
 */

/** 假 CLI 的路径（只进 spawn 的参数，从不执行）。 */
export const FAKE_CLI = '/nonexistent/claude-cli'
/** 假 MCP 的两个请求 schema：驱动不看里面，只原样交给 setRequestHandler。 */
export const FAKE_LIST_TOOLS = Object.freeze({ method: 'tools/list' })
export const FAKE_CALL_TOOL = Object.freeze({ method: 'tools/call' })
/** 缺省的登录账号（E1(e) 的形状：没有 tokenSource；值是编的）。 @type {ClaudeAccountInfo} */
export const FAKE_ACCOUNT = Object.freeze({ email: 'fixture@example.invalid', organization: 'fixture-org', subscriptionType: 'Claude Max', apiProvider: 'firstParty' })
/** 缺省的长期 token 账号（E1(e) 的形状）。 @type {ClaudeAccountInfo} */
export const FAKE_TOKEN_ACCOUNT = Object.freeze({ tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiProvider: 'firstParty' })

/** @param {unknown} step @returns {step is { pause: 'silent' }} */
const isPause = (step) => typeof step === 'object' && step !== null && 'pause' in step
/** @param {unknown} step @returns {step is { calls: FakeCall[], t?: number, echo?: boolean, background?: boolean }} */
const isCalls = (step) => typeof step === 'object' && step !== null && 'calls' in step

let uuidCounter = 0
const fakeUuid = () => 'fake-' + String((uuidCounter += 1)).padStart(8, '0')

/** 低层 MCP Server 的假的：记下挂上的处理函数，测试与假 query 经 request 调。 @implements {McpServerInstance} */
export class FakeMcpServer {
  /** @type {Map<object, (request: any, extra: any) => Promise<unknown>>} */
  handlers = new Map()
  connected = false
  closed = false
  /** @param {{ name: string, version: string }} info @param {{ capabilities: { tools: Record<string, never> } }} options */
  constructor(info, options) {
    this.info = info
    this.options = options
  }

  /** @param {object} schema @param {(request: any, extra: any) => Promise<any>} handler */
  setRequestHandler(schema, handler) {
    this.handlers.set(schema, handler)
  }

  /** @param {never} _transport */
  connect = async (_transport) => { this.connected = true }
  close = async () => { this.closed = true }

  /** tools/list。 @returns {Promise<McpListToolsResult>} */
  async listTools() {
    const handler = this.handlers.get(FAKE_LIST_TOOLS)
    if (handler === undefined) throw new Error('没有挂 tools/list')
    return /** @type {McpListToolsResult} */ (await handler({ method: 'tools/list' }, {}))
  }

  /** tools/call。 @param {McpCallToolRequest['params']} params @returns {Promise<McpCallToolResult>} */
  async callTool(params) {
    const handler = this.handlers.get(FAKE_CALL_TOOL)
    if (handler === undefined) throw new Error('没有挂 tools/call')
    return /** @type {McpCallToolResult} */ (await handler({ method: 'tools/call', params }, {}))
  }
}

/** 一次 query()。 @implements {ClaudeQuery} */
export class ScriptedQuery {
  /**
   * 收到的选项（含环境：这是 SDK 那一边的东西）。一次性路径（B11）交来的是 ClaudeOneShotOptions（没有 mcpServers、resume）：读它的测试自己按那个形状读。
   * @type {ClaudeQueryOptions}
   */
  options
  /** 推进来的消息。 @type {ClaudeUserMessage[]} */
  pushed = []
  /** canUseTool 的判定。 @type {Array<{ toolName: string, behavior: string }>} */
  permissions = []
  /** MCP 调用与答复。 @type {Array<{ id: string, name: string, result: McpCallToolResult }>} */
  mcpCalls = []
  /** spawnClaudeCodeProcess 收到的参数（env 只记键名，值不留）。 @type {Array<{ command: string, args: string[], cwd?: string, envKeys: string[] }>} */
  spawns = []
  /** initializationResult、accountInfo、push、interrupt、close 的先后。 @type {string[]} */
  calls = []
  interrupts = 0
  closes = 0
  /** CLI 的会话 id：续用种子的 uuid，否则新起的。 @type {string} */
  sessionId

  /** @type {ScriptedClaudeSdkOptions} */
  #script
  /** @type {FakeMcpServer | null} */
  #server
  #abort = new AbortController()
  /** @type {ClaudeMessage[]} */
  #buffer = []
  /** @type {Array<(result: IteratorResult<ClaudeMessage, undefined>) => void>} */
  #readers = []
  #ended = false
  #nextTurn = 0
  #inTurn = false
  /** 每开始、中断一个回合加一：演到一半的回合看到它变了就停。 */
  #turnToken = 0
  #initSent = false
  /** lateInterrupt：中断了、这一回合还在演。 */
  #interrupted = false
  /** 中断之后推进来、等着开始的回合数。 */
  #queuedTurns = 0
  #started = Date.now()
  /** @type {Set<ReturnType<typeof setTimeout>>} */
  #timers = new Set()
  /** @type {Array<() => void>} */
  #sleepers = []

  /** @param {{ prompt: AsyncIterable<ClaudeUserMessage>, options: ClaudeQueryOptions | ClaudeOneShotOptions }} params @param {ScriptedClaudeSdkOptions} script */
  constructor(params, script) {
    this.options = /** @type {ClaudeQueryOptions} */ (params.options)
    this.#script = script
    this.sessionId = ('resume' in params.options ? params.options.resume : undefined) ?? randomUUID()
    // 一次性路径（B11）不给 mcpServers：没有 MCP 服务器，剧本里也不该有 calls 一步。
    const options = params.options
    this.#server = 'mcpServers' in options ? /** @type {FakeMcpServer} */ (/** @type {unknown} */ (options.mcpServers.dsh.instance)) : null
    void this.#server?.connect(/** @type {never} */ ({}))
    const spawn = params.options.spawnClaudeCodeProcess
    if (typeof spawn === 'function') {
      const args = ['--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose', '--model', params.options.model]
      if (params.options.effort !== undefined) args.push('--effort', params.options.effort)
      /** @type {ClaudeSpawnOptions} */
      const spawnOptions = { command: FAKE_CLI, args, cwd: params.options.cwd, env: params.options.env, signal: this.#abort.signal }
      spawn(spawnOptions)
      this.spawns.push({ command: FAKE_CLI, args, cwd: params.options.cwd, envKeys: Object.keys(params.options.env).sort() })
    }
    void this.#readInput(params.prompt)
    if (script.transcript === true) this.#writeTranscript()
    // C-resume：CLI 起来就照种子续跑，不等 user。
    if ('resume' in params.options && params.options.resume !== undefined && params.options.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN === '1') {
      this.calls.push('resume-turn')
      this.#startTurn()
    }
  }

  /** 像 CLI 一样把这次的转写写进项目目录：接在 <会话 id>.jsonl 后面，另放 <会话 id>/tool-results/ 里的一个大结果。 */
  #writeTranscript() {
    const env = this.options.env
    const dir = join(String(env.CLAUDE_CONFIG_DIR), 'projects', String(env.CLAUDE_CODE_PROJECT_DIR_NAME))
    mkdirSync(join(dir, this.sessionId, 'tool-results'), { recursive: true })
    appendFileSync(join(dir, this.sessionId + '.jsonl'), JSON.stringify({ type: 'queue-operation', operation: 'enqueue', sessionId: this.sessionId }) + '\n')
    writeFileSync(join(dir, this.sessionId, 'tool-results', 'fake-result.txt'), 'fake large result')
  }

  /** @param {AsyncIterable<ClaudeUserMessage>} prompt */
  async #readInput(prompt) {
    const iterator = prompt[Symbol.asyncIterator]()
    for (let result = await iterator.next(); result.done !== true && !this.#ended; result = await iterator.next()) {
      this.pushed.push(result.value)
      this.calls.push('push')
      // 中断之后推进来的是新的一回合（CLI 先处理中断）：lateInterrupt 时上一回合还在演，等它的 result 出了再开始。
      if (this.#interrupted) this.#queuedTurns += 1
      else if (!this.#inTurn) this.#startTurn()
    }
  }

  /** @param {ClaudeMessage} message */
  #emit(message) {
    if (this.#ended) return
    const reader = this.#readers.shift()
    if (reader !== undefined) reader({ value: message, done: false })
    else this.#buffer.push(message)
  }

  #end() {
    if (this.#ended) return
    this.#ended = true
    for (const reader of this.#readers.splice(0)) reader({ value: undefined, done: true })
    for (const timer of this.#timers) clearTimeout(timer)
    this.#timers.clear()
    for (const wake of this.#sleepers.splice(0)) wake()
  }

  #startTurn() {
    const turn = this.#script.turns[this.#nextTurn]
    if (turn === undefined) return
    this.#nextTurn += 1
    this.#inTurn = true
    this.#turnToken += 1
    void this.#play([...turn], this.#turnToken)
  }

  /** 等到相对 query() 的 t 毫秒（只在 timing 'recorded' 时）。 @param {number | undefined} t */
  async #waitUntil(t) {
    if (this.#script.timing !== 'recorded' || t === undefined) return
    const delay = t - (Date.now() - this.#started)
    if (delay <= 0) return
    await new Promise((/** @type {(value?: unknown) => void} */ resolve) => {
      const timer = setTimeout(() => { this.#timers.delete(timer); resolve() }, delay)
      this.#timers.add(timer)
      this.#sleepers.push(() => { clearTimeout(timer); resolve() })
    })
  }

  /** @param {FakeStep[]} steps @param {number} token */
  async #play(steps, token) {
    const live = () => !this.#ended && this.#turnToken === token
    if (this.#script.init !== false && !this.#initSent) {
      this.#initSent = true
      // 一次性调用没有 MCP 服务器：init 里没有 DSH 的工具。
      const { tools } = this.#server === null ? { tools: [] } : await this.#server.listTools()
      this.#emit({ type: 'system', subtype: 'init', model: this.options.model, permissionMode: this.options.permissionMode, tools: tools.map((tool) => 'mcp__dsh__' + tool.name), mcp_servers: [{ name: 'dsh', status: 'connected' }], uuid: fakeUuid(), session_id: this.sessionId })
    }
    for (const step of steps) {
      if (!live()) return
      if (isPause(step)) return
      if (isCalls(step)) {
        await this.#waitUntil(step.t)
        if (!live()) return
        if (step.background === true) {
          for (const call of step.calls) void this.#dispatch(call)
          continue
        }
        const results = await Promise.all(step.calls.map((call) => this.#dispatch(call)))
        if (!live()) return
        if (step.echo === false) continue
        this.#emit({
          type: 'user', parent_tool_use_id: null, uuid: fakeUuid(), session_id: 'fake-session',
          message: { role: 'user', content: step.calls.map((call, i) => ({ type: 'tool_result', tool_use_id: call.id, content: results[i].content, is_error: results[i].isError })) },
        })
        continue
      }
      await this.#waitUntil(step.t)
      if (!live()) return
      const { t: _t, ...message } = step
      this.#emit(message)
      if (message.type === 'result') this.#turnDone()
    }
  }

  /** 一回合收尾了：中断之后排着的回合接着开始。 */
  #turnDone() {
    this.#inTurn = false
    this.#interrupted = false
    if (this.#queuedTurns > 0) {
      this.#queuedTurns -= 1
      this.#startTurn()
    }
  }

  /** 像 CLI 派发一个工具：先问 canUseTool，放行的经 MCP 的 tools/call 等答复。 @param {FakeCall} call @returns {Promise<McpCallToolResult>} */
  async #dispatch(call) {
    const decision = await this.options.canUseTool(call.name, call.input, { signal: this.#abort.signal })
    this.permissions.push({ toolName: call.name, behavior: decision.behavior })
    if (decision.behavior !== 'allow') return { content: [{ type: 'text', text: decision.message }], isError: true }
    const name = call.name.startsWith('mcp__dsh__') ? call.name.slice('mcp__dsh__'.length) : call.name
    const server = this.#server
    if (server === null) throw new Error('一次性调用没有 MCP 服务器，剧本里不该有 calls')
    const result = await server.callTool({ name, arguments: decision.updatedInput, _meta: { 'claudecode/toolUseId': call.id } })
    this.mcpCalls.push({ id: call.id, name, result })
    return result
  }

  [Symbol.asyncIterator]() {
    return this.#iterator
  }

  #iterator = {
    /** @returns {Promise<IteratorResult<ClaudeMessage, undefined>>} */
    next: () => {
      const message = this.#buffer.shift()
      if (message !== undefined) return Promise.resolve({ value: message, done: false })
      if (this.#ended) return Promise.resolve({ value: undefined, done: true })
      return new Promise((resolve) => { this.#readers.push(resolve) })
    },
    /** 跳出 for await：SDK 当场关掉 CLI（EX E0-7）。 @returns {Promise<IteratorResult<ClaudeMessage, undefined>>} */
    return: async () => {
      this.close()
      return { value: undefined, done: true }
    },
  }

  interrupt = async () => {
    this.interrupts += 1
    this.calls.push('interrupt')
    if (!this.#inTurn || this.#ended) return undefined
    if (this.#script.lateInterrupt === true) {
      this.#interrupted = true
      return undefined
    }
    this.#turnToken += 1
    this.#inTurn = false
    this.#emit({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', uuid: fakeUuid(), session_id: 'fake-session' })
    return undefined
  }

  close = () => {
    this.closes += 1
    this.calls.push('close')
    this.#abort.abort()
    this.#end()
  }

  /** 起会话时的账号信息：剧本给的，否则照环境里有没有长期 token 取 E1(e) 的两种形状之一。 @returns {ClaudeAccountInfo} */
  #account() {
    if (this.#script.account !== undefined) return { ...this.#script.account }
    return { ...('CLAUDE_CODE_OAUTH_TOKEN' in this.options.env ? FAKE_TOKEN_ACCOUNT : FAKE_ACCOUNT) }
  }

  /** @returns {Promise<ClaudeInitResult>} */
  initializationResult = () => {
    this.calls.push('initializationResult')
    if (this.#script.initHang === true) return new Promise(() => {})
    return Promise.resolve({ account: this.#account(), sdk_mcp_manifests_parked: { ...(this.#script.parked ?? { dsh: 'parked' }) }, claude_code_version: this.#script.claudeCodeVersion ?? '2.1.332' })
  }

  /** @returns {Promise<ClaudeAccountInfo>} */
  accountInfo = async () => {
    this.calls.push('accountInfo')
    return this.#account()
  }
}

/**
 * 一份假 SDK：loadSdk 交给 ClaudeDriver；queries 是 query() 起过的会话，先后照调用。
 * @param {ScriptedClaudeSdkOptions} script
 */
export function createScriptedClaudeSdk(script) {
  /** @type {ScriptedQuery[]} */
  const queries = []
  let loads = 0
  /** @type {ClaudeSdk} */
  const sdk = {
    query: (params) => {
      if (script.queryError !== undefined) throw script.queryError
      const query = new ScriptedQuery(params, script)
      queries.push(query)
      return query
    },
    mcp: { Server: FakeMcpServer, ListToolsRequestSchema: FAKE_LIST_TOOLS, CallToolRequestSchema: FAKE_CALL_TOOL },
    claudeCodeVersion: script.claudeCodeVersion ?? '2.1.332',
  }
  return {
    queries,
    get loads() {
      return loads
    },
    loadSdk: async () => {
      loads += 1
      return sdk
    },
  }
}

// ── 写剧本用的 SDK 消息（照 E0–E4 证据里 CLI 交出的形状） ──

/** @param {Record<string, unknown>} event @returns {ClaudeMessage} */
export const streamEvent = (event) => ({ type: 'stream_event', event, parent_tool_use_id: null, uuid: fakeUuid(), session_id: 'fake-session' })

/**
 * 一次只出文字的采样：message_start … end_turn 的 message_stop。
 * @param {string} text @param {{ id?: string, inputTokens?: number, outputTokens?: number, stopReason?: string }} [options]
 * @returns {ClaudeMessage[]}
 */
export function textSampling(text, options = {}) {
  const id = options.id ?? 'msg_fake_' + fakeUuid()
  return [
    streamEvent({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], usage: { input_tokens: options.inputTokens ?? 100, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }),
    streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(0, 2) } }),
    streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(2) } }),
    { type: 'assistant', message: { id, type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text }], stop_reason: null }, parent_tool_use_id: null, uuid: fakeUuid(), session_id: 'fake-session' },
    streamEvent({ type: 'content_block_stop', index: 0 }),
    streamEvent({ type: 'message_delta', delta: { stop_reason: options.stopReason ?? 'end_turn', stop_sequence: null }, usage: { output_tokens: options.outputTokens ?? 7 } }),
    streamEvent({ type: 'message_stop' }),
  ]
}

/**
 * 一次交出调用的采样，后面跟 CLI 派发这些调用（calls 一步）。name 是 CLI 里的名字（mcp__dsh__…）。
 * @param {FakeCall[]} calls @param {{ id?: string, thinking?: string, inputTokens?: number, outputTokens?: number }} [options]
 * @returns {FakeStep[]}
 */
export function toolSampling(calls, options = {}) {
  const id = options.id ?? 'msg_fake_' + fakeUuid()
  /** @type {ClaudeMessage[]} */
  const blocks = []
  let index = 0
  if (options.thinking !== undefined) {
    blocks.push(
      streamEvent({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } }),
      streamEvent({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: options.thinking } }),
      streamEvent({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'sig' } }),
      streamEvent({ type: 'content_block_stop', index }),
    )
    index += 1
  }
  for (const call of calls) {
    const json = JSON.stringify(call.input)
    blocks.push(
      streamEvent({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} } }),
      streamEvent({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(0, 3) } }),
      streamEvent({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(3) } }),
      streamEvent({ type: 'content_block_stop', index }),
    )
    index += 1
  }
  return [
    streamEvent({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], usage: { input_tokens: options.inputTokens ?? 100, output_tokens: 1, cache_read_input_tokens: 40, cache_creation_input_tokens: 5 } } }),
    ...blocks,
    streamEvent({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: options.outputTokens ?? 20 } }),
    streamEvent({ type: 'message_stop' }),
    { calls },
  ]
}

/** 回合成功收尾的 result（usage 按回合累计，驱动不用它）。 @returns {ClaudeMessage} */
export const resultSuccess = () => ({
  type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', terminal_reason: 'completed', result: '',
  usage: { input_tokens: 99999, output_tokens: 99999 }, uuid: fakeUuid(), session_id: 'fake-session',
})

/** 额度读数（原样交给号池）。 @param {Record<string, unknown>} info @returns {ClaudeMessage} */
export const rateLimitEvent = (info) => ({ type: 'rate_limit_event', rate_limit_info: info, uuid: fakeUuid(), session_id: 'fake-session' })

// ── E4 的夹具当剧本（B8 的失败序列） ──

/**
 * tests/fixtures/claude/ 里一份夹具的形状（只写这里读的几项）。
 * @typedef {{
 *   fixture: string, account: 'login' | 'token', model: string,
 *   recordedWith: { accountFromInit?: ClaudeAccountInfo },
 *   mcpCalls: Array<{ t: number, name: string, toolUseId: string, args: Record<string, unknown> }>,
 *   messages: Array<ClaudeMessage & { t: number }>,
 * }} ClaudeFixture
 */

/**
 * 一份夹具 → 一个回合：CLI 交出的消息原样（带毫秒）；记下的 MCP 调用按它的毫秒插在第一条更晚的消息前面，成 calls 一步（不另出回显，
 * 夹具里有 CLI 原样的那条 user）。名字照 CLI 里的写（mcp__dsh__<名>）。
 * @param {ClaudeFixture} fixture @returns {FakeStep[]}
 */
export function fixtureTurn(fixture) {
  /** @type {FakeStep[]} */
  const steps = [...fixture.messages]
  for (const call of [...fixture.mcpCalls].sort((a, b) => b.t - a.t)) {
    const at = steps.findIndex((step) => 't' in step && typeof step.t === 'number' && step.t > call.t)
    /** @type {FakeStep} */
    const step = { calls: [{ id: call.toolUseId, name: 'mcp__dsh__' + call.name, input: call.args }], t: call.t, echo: false }
    if (at === -1) steps.push(step)
    else steps.splice(at, 0, step)
  }
  return steps
}

/**
 * 一份夹具 → 假 SDK 的剧本：一个回合（fixtureTurn）、夹具里已有 system/init、账号信息是夹具记下的那一份。
 * @param {ClaudeFixture} fixture @param {Partial<ScriptedClaudeSdkOptions>} [over]
 * @returns {ScriptedClaudeSdkOptions}
 */
export function fixtureScript(fixture, over = {}) {
  const account = fixture.recordedWith.accountFromInit
  return { turns: [fixtureTurn(fixture)], init: false, ...(account === undefined ? {} : { account }), ...over }
}

// ── 假的 CLI 子进程（ClaudeDriver 的 spawn 换成它，不起真进程） ──

/**
 * 假 spawn：记下每次的参数（env 整份留在这里，是测试手里的，不在驱动持有的对象上），交回一个假的子进程；kill 记下信号并当场「退出」，
 * spawn 时给的 signal 中止也算（同 node 的 spawn）。pid 用本进程的，rss 读得到数。
 */
export function fakeSpawn() {
  /** @type {Array<{ command: string, args: string[], env: Record<string, string | undefined>, cwd?: string | undefined, stdio: unknown }>} */
  const calls = []
  /** @type {Array<{ signals: string[] }>} */
  const children = []
  /** @type {import('../../bridge/drivers/claude.js').ClaudeSpawn} */
  const spawn = (command, args, options) => {
    calls.push({ command, args: [...args], env: { ...options.env }, cwd: options.cwd, stdio: options.stdio })
    /** @type {string[]} */
    const signals = []
    /** @type {Array<(code: number | null, signal: string | null) => void>} */
    const exitListeners = []
    const child = {
      pid: process.pid,
      stdin: null,
      stdout: null,
      killed: false,
      exitCode: /** @type {number | null} */ (null),
      signalCode: /** @type {string | null} */ (null),
      /** @param {string} signal */
      kill(signal) {
        signals.push(signal)
        this.killed = true
        this.signalCode = signal
        for (const listener of exitListeners.splice(0)) listener(null, signal)
        return true
      },
      /** @param {string} event @param {(code: number | null, signal: string | null) => void} listener */
      on(event, listener) {
        if (event === 'exit') exitListeners.push(listener)
        return this
      },
      /** @param {string} event @param {(code: number | null, signal: string | null) => void} listener */
      once(event, listener) {
        return this.on(event, listener)
      },
      off() {
        return this
      },
    }
    // node 的 spawn 带 signal 时，中止就 kill('SIGTERM')：SDK 关会话时子进程随之退出（已经退出的不再杀）。
    options.signal.addEventListener('abort', () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM') }, { once: true })
    children.push({ signals })
    return /** @type {ClaudeSpawnedProcess} */ (/** @type {unknown} */ (child))
  }
  return { spawn, calls, children }
}
