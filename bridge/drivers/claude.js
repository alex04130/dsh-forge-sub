// @ts-check
// ClaudeDriver（claude-bridge 方案 4.1、3.3；MB §3.1）：一个原生会话就是一个 Agent SDK 的 query()，背后一个官方 CLI 子进程，绑一个账号。
// 这一部分（B7）是选项、Claude 的环境、进程内 MCP 的接线与最基本的事件；SDK 由构造参数里的加载器给（G16、G24），这个文件不 import 包。
// 加载器交来的先自查（checkClaudeSdk：CLI 只认 2.1.332，G25）；载不到、自查不过的，open 一律以 NO_ADAPTER 拒绝并写明原因（G24）。
//
// 选项（3.3 表与 MB §3.1，claudeQueryOptions）：permissionMode 显式 'default'、tools []、settingSources []、skills []、strictMcpConfig、
//   includePartialMessages、固定 title、systemPrompt {custom, snapshot:false}、thinking {adaptive, summarized}、settings 关自动压缩、自动记忆、
//   按旗标换模型、额度用尽后自动续；canUseTool 只放 mcp__dsh__ 下这次工具表里的；DSH 给了档位才有 effort；不设 fallbackModel、不用会话存储
//   （G17）。起 query() 之前 assertProductOptions 逐项核一遍，不对就不起。
// 环境（claudeEnv）：bridge/env.js 的白名单，再盖上桥自己设的：CLAUDE_CONFIG_DIR（槽目录）、CLAUDE_AGENT_SDK_CLIENT_APP（只写真名
//   forge-subscription/<包版本>，G31）、CLAUDE_CODE_PROJECT_DIR_NAME（forge-bridge-<实例 id>，G17 乙）、FIXED_ENV 各项；长期 token 账号的
//   CLAUDE_CODE_OAUTH_TOKEN。不设的：MCP_CONNECTION_NONBLOCKING（E2、G33）、看门狗、重试次数、非必要流量（官方缺省，G20）。任何 ANTHROPIC_*
//   都不出现。
// 令牌：只在 open 里由 resolveToken 现取，放进交给 SDK 的环境对象就交出去；驱动、会话不留它，不进命令行参数（SDK 只经 env 交给子进程），
//   open 里抛出的错误把它遮掉。
// 子进程：经 spawnClaudeCodeProcess 由驱动自己起（参数原样照 SDK 给的），句柄留在会话上：forceKill 是收尾卡死时的 SIGKILL（泵的 forceKill），
//   rss 读它的常驻内存。stderr 不接（不接管道就不会写满卡住）。
// 事件（这一部分只接成形的回合；拒答、半截、额度与失败的细分、G22 的凭据来源核对、种入与 C-resume 在后面两部分）：
//   stream_event 的文字、思考块 → block-start / text / reasoning / block-end；tool_use 块在 content_block_stop 之后交 tool-call（名字换回 DSH 的）；
//   message_stop 时这次采样有调用 → usage + sampling-end，等 answer（MCP 的 tools/call 等着）；end_turn → 等 result success → usage（本次采样的数，
//   从不用 result.usage）+ turn-end stop；rate_limit_event → quota（原样）；api_retry → heartbeat；认不出的结束 → dead。
// 中断：交出 turn-end interrupted，之后这一回合的消息一概不转，直到这一回合的 result；挂着的调用以错误答掉。关掉：SDK 的 close()，事件读完就结束。
import { spawn as nodeSpawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { childEnv } from '../env.js'
import { BridgeError, DSH_CODES } from '../failures.js'
import { toolNameTable } from '../tools.js'
import { createDshMcpServer, MAX_NATIVE_NAME_LENGTH, MCP_SERVER_NAME, MCP_TIMEOUT_MARGIN_MS, NATIVE_TOOL_PREFIX } from './claude-mcp.js'

/** @import { RuntimeDriver, NativeSession, NativeEvent, OpenSpec, Item, DriverTraits } from '../../types/runtime-driver.js' */
/**
 * @import { ClaudeSdk, ClaudeSdkLoader, ClaudeQuery, ClaudeQueryFn, ClaudeQueryOptions, ClaudeMessage, ClaudeUserMessage, ClaudeEffort,
 *   ClaudeCanUseTool, ClaudeMcpServerConfig, ClaudeSpawnOptions, ClaudeSpawnedProcess } from '../../types/claude-sdk.js'
 */

/** claude 的取值（MB §3.0；03 §2.7）。 @type {DriverTraits} */
export const CLAUDE_TRAITS = Object.freeze({ callsPerSampling: 'many', holdLimitMs: null, seed: 'structured', resultsTail: 'meta-line' })

/** 插件包的版本（CLAUDE_AGENT_SDK_CLIENT_APP 只写真名与它）。 */
const PACKAGE_VERSION = /** @type {{ version: string }} */ (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))).version
/** 官方给宿主报自己名字的那一格（3.3；G31）。 */
export const CLIENT_APP = 'forge-subscription/' + PACKAGE_VERSION
/** 固定的会话标题：省掉 CLI 自己起标题的那次请求（MB §3.1）。 */
export const SESSION_TITLE = 'forge'
/** 种子与 CLI 转写的项目目录名前缀（G17 乙）：projects/forge-bridge-<实例 id>/。 */
export const PROJECT_DIR_PREFIX = 'forge-bridge-'
/** 挂起回收时限的缺省（claude.suspendMs，30 分钟）；MCP 的 timeout 再多给 10 分钟。 */
export const DEFAULT_SUSPEND_MS = 30 * 60 * 1000
/** SDK 收的档位。 @type {readonly ClaudeEffort[]} */
export const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'])

/** 3.3 表里桥固定设的变量（值是字符串）。 */
export const FIXED_ENV = Object.freeze({
  /** 关自动记忆（另有 settings.autoMemoryEnabled:false）。 */
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  /** 关 MCP 调用自动转后台（E3）。 */
  CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0',
  /** 拒答后不换模型（另有 settings.switchModelsOnFlag:false；E4）。 */
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: '1',
  /** 5.x 的工具表里不多出 defer_loading 的占位工具（E2、G40）。 */
  ENABLE_TOOL_SEARCH: 'false',
  /** 流中途出问题不改发 stream:false（E3、E4；G20、G39）。 */
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
  /** 只给含图片的结果用（MB §3.1）。 */
  MAX_MCP_OUTPUT_TOKENS: '200000',
})
/** 3.3 表里不设的（官方缺省）：子进程环境里一个都不能有。 */
export const UNSET_ENV = Object.freeze([
  'MCP_CONNECTION_NONBLOCKING', 'CLAUDE_ENABLE_STREAM_WATCHDOG', 'CLAUDE_CODE_MAX_RETRIES', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_RESUME_PROMPT',
])
/** 交给 query() 的选项只能有这些键（会话存储、fallbackModel、maxTurns 一类都不在里面）。 */
export const OPTION_KEYS = Object.freeze([
  'cwd', 'env', 'model', 'effort', 'thinking', 'systemPrompt', 'tools', 'settingSources', 'skills', 'strictMcpConfig', 'permissionMode',
  'includePartialMessages', 'title', 'settings', 'canUseTool', 'mcpServers', 'spawnClaudeCodeProcess',
])

const ID_SAFE = /^[A-Za-z0-9-]+$/

/**
 * 子进程环境（3.3、MB §3.0）。token 只给长期 token 账号。
 * @param {{ parentEnv: Record<string, string | undefined>, configDir: string, instanceId: string, token?: string | undefined }} input
 * @returns {Record<string, string>}
 */
export function claudeEnv(input) {
  if (typeof input.configDir !== 'string' || input.configDir === '') throw new TypeError('账号没有槽目录')
  if (!ID_SAFE.test(input.instanceId)) throw new TypeError('实例 id 只能是字母、数字与 -')
  return childEnv(input.parentEnv, {
    CLAUDE_CONFIG_DIR: input.configDir,
    CLAUDE_AGENT_SDK_CLIENT_APP: CLIENT_APP,
    CLAUDE_CODE_PROJECT_DIR_NAME: PROJECT_DIR_PREFIX + input.instanceId,
    ...FIXED_ENV,
    CLAUDE_CODE_OAUTH_TOKEN: input.token,
  })
}

/**
 * query() 的选项（3.3 表与 MB §3.1）。
 * @param {{
 *   spec: OpenSpec, env: Record<string, string>, cwd: string, mcpServer: ClaudeMcpServerConfig,
 *   canUseTool: ClaudeCanUseTool, spawnClaudeCodeProcess: (options: ClaudeSpawnOptions) => ClaudeSpawnedProcess,
 * }} input
 * @returns {ClaudeQueryOptions}
 */
export function claudeQueryOptions(input) {
  const { spec } = input
  /** @type {ClaudeQueryOptions} */
  const options = {
    cwd: input.cwd,
    env: input.env,
    model: spec.model,
    thinking: { type: 'adaptive', display: 'summarized' },
    systemPrompt: { type: 'custom', prompt: spec.system, snapshot: false },
    tools: [],
    settingSources: [],
    skills: [],
    strictMcpConfig: true,
    permissionMode: 'default',
    includePartialMessages: true,
    title: SESSION_TITLE,
    settings: { autoCompactEnabled: false, autoMemoryEnabled: false, switchModelsOnFlag: false, autoContinueAtUsageLimit: false },
    canUseTool: input.canUseTool,
    mcpServers: { dsh: input.mcpServer },
    spawnClaudeCodeProcess: input.spawnClaudeCodeProcess,
  }
  if (spec.effort !== undefined) {
    const effort = /** @type {ClaudeEffort} */ (spec.effort)
    if (!EFFORTS.includes(effort)) throw new BridgeError('Claude 不收这个档位：' + String(spec.effort), DSH_CODES.UNSUPPORTED_OPTION)
    options.effort = effort
  }
  return options
}

/** @param {unknown} value @param {unknown} expected */
const same = (value, expected) => JSON.stringify(value) === JSON.stringify(expected)

/**
 * 起 query() 之前的运行时守门：3.3 表的每一项、环境里没有 ANTHROPIC_*、该设的设了、不该设的没设、选项里没有别的键。不对就抛（不起进程）。
 * @param {ClaudeQueryOptions} options
 */
export function assertProductOptions(options) {
  /** @type {string[]} */
  const problems = []
  const check = (/** @type {boolean} */ ok, /** @type {string} */ what) => { if (!ok) problems.push(what) }
  const keys = Object.keys(options)
  const extra = keys.filter((key) => !OPTION_KEYS.includes(key))
  check(extra.length === 0, '多出的选项 ' + extra.join('、'))
  check(Object.is(options.permissionMode, 'default'), "permissionMode 不是 'default'")
  check(same(options.tools, []), 'tools 不是 []')
  check(same(options.settingSources, []), 'settingSources 不是 []')
  check(same(options.skills, []), 'skills 不是 []')
  check(options.strictMcpConfig === true, 'strictMcpConfig 不是 true')
  check(options.includePartialMessages === true, 'includePartialMessages 不是 true')
  check(options.title === SESSION_TITLE, 'title 不是固定的')
  check(same(options.thinking, { type: 'adaptive', display: 'summarized' }), 'thinking 不对')
  check(options.systemPrompt?.type === 'custom' && options.systemPrompt.snapshot === false && typeof options.systemPrompt.prompt === 'string', 'systemPrompt 不对')
  check(same(options.settings, { autoCompactEnabled: false, autoMemoryEnabled: false, switchModelsOnFlag: false, autoContinueAtUsageLimit: false }), 'settings 不对')
  check(typeof options.canUseTool === 'function', '没有 canUseTool')
  check(typeof options.spawnClaudeCodeProcess === 'function', '没有 spawnClaudeCodeProcess')
  check(options.effort === undefined || EFFORTS.includes(options.effort), 'effort 不是 SDK 收的档位')
  const servers = Object.keys(options.mcpServers ?? {})
  const dsh = options.mcpServers?.dsh
  check(same(servers, [MCP_SERVER_NAME]) && dsh?.type === 'sdk' && dsh.name === MCP_SERVER_NAME && Number.isInteger(dsh.timeout) && dsh.timeout >= 1000, 'mcpServers 不是只有进程内的 dsh')
  const env = options.env ?? {}
  const anthropic = Object.keys(env).filter((name) => /^ANTHROPIC_/i.test(name))
  check(anthropic.length === 0, '子进程环境里有 ' + anthropic.join('、'))
  for (const [name, value] of Object.entries(FIXED_ENV)) check(env[name] === value, '子进程环境的 ' + name + ' 不是 ' + value)
  for (const name of UNSET_ENV) check(!(name in env), '子进程环境里不该有 ' + name)
  check(typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR !== '', '子进程环境没有 CLAUDE_CONFIG_DIR')
  check(env.CLAUDE_AGENT_SDK_CLIENT_APP === CLIENT_APP, 'CLAUDE_AGENT_SDK_CLIENT_APP 不是 ' + CLIENT_APP)
  check(typeof env.CLAUDE_CODE_PROJECT_DIR_NAME === 'string' && env.CLAUDE_CODE_PROJECT_DIR_NAME.startsWith(PROJECT_DIR_PREFIX), 'CLAUDE_CODE_PROJECT_DIR_NAME 不对')
  if (problems.length > 0) throw new BridgeError('Claude 原生会话的选项不合规，不起进程：' + problems.join('；'), DSH_CODES.UNKNOWN)
}

/**
 * 子进程此刻的常驻内存（字节）：读 /proc/<pid>/status 的 VmRSS；读不到是 null。
 * @param {number | undefined} pid
 */
function rssOf(pid) {
  if (pid === undefined) return null
  try {
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(readFileSync('/proc/' + pid + '/status', 'utf8'))
    return match === null ? null : Number(match[1]) * 1024
  } catch {
    return null
  }
}

/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error))
/** @param {unknown} value @returns {Record<string, unknown>} */
const record = (value) => (typeof value === 'object' && value !== null ? /** @type {Record<string, unknown>} */ (value) : {})
/** @param {unknown} value @returns {number | undefined} */
const count = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined)

/** 推给 SDK 的 user 消息流：驱动 push，SDK 读；关了就结束。 */
class InputQueue {
  /** @type {ClaudeUserMessage[]} */
  #items = []
  /** @type {((result: IteratorResult<ClaudeUserMessage, undefined>) => void) | null} */
  #reader = null
  #ended = false

  /** @param {ClaudeUserMessage} message */
  push(message) {
    if (this.#ended) return
    const reader = this.#reader
    if (reader !== null) {
      this.#reader = null
      reader({ value: message, done: false })
    } else this.#items.push(message)
  }

  end() {
    this.#ended = true
    this.#items = []
    const reader = this.#reader
    this.#reader = null
    reader?.({ value: undefined, done: true })
  }

  /** @type {AsyncIterable<ClaudeUserMessage>} */
  iterable = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        const item = this.#items.shift()
        if (item !== undefined) return Promise.resolve({ value: item, done: false })
        if (this.#ended) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => { this.#reader = resolve })
      },
      return: async () => {
        this.end()
        return { value: undefined, done: true }
      },
    }),
  }
}

/**
 * 一次采样里一个内容块的状态。
 * @typedef {{ kind: 'text' | 'reasoning' } | { kind: 'tool', id: string, name: string, json: string } | { kind: 'skip' }} BlockState
 * @typedef {{ inputTokens: number, outputTokens: number, cacheReadTokens?: number, cacheWriteTokens?: number }} SamplingUsage
 */

/** @implements {NativeSession} */
export class ClaudeSession {
  /** @type {ClaudeQuery | null} */
  #query = null
  #input = new InputQueue()
  /** DSH 名 ↔ 原生名（不带前缀）。 @type {ReturnType<typeof toolNameTable>} */
  #names
  /** 交出去还没被读的。 @type {NativeEvent[]} */
  #buffer = []
  /** @type {Array<(result: IteratorResult<NativeEvent, undefined>) => void>} */
  #readers = []
  #closed = false
  #ended = false
  /** 一个回合开始了、还没收尾（push 了、还没有这一回合的 result）。 */
  #inTurn = false
  /** 中断之后：这一回合的消息一概不转，直到它的 result。 */
  #discarding = false
  /** 这次采样的内容块，按 index。 @type {Map<number, BlockState>} */
  #blocks = new Map()
  /** 这次采样交出的调用。 @type {string[]} */
  #samplingCalls = []
  /** @type {string | null} */
  #stopReason = null
  /** @type {SamplingUsage | null} */
  #usage = null
  /** 交出了 tool-call、还没 answer 的调用。 @type {Set<string>} */
  #awaiting = new Set()
  /** 已经 answer、MCP 的 tools/call 还没来取的。 @type {Map<string, { text: string, isError: boolean }>} */
  #answers = new Map()
  /** MCP 的 tools/call 在等 answer 的。 @type {Map<string, (result: { text: string, isError: boolean }) => void>} */
  #waiters = new Map()
  /** 驱动起的 CLI 子进程。 @type {ClaudeSpawnedProcess | null} */
  #child = null

  /** 起子进程的函数。 @type {ClaudeSpawn} */
  #spawn

  /** @param {ReturnType<typeof toolNameTable>} names @param {ClaudeSpawn} spawn */
  constructor(names, spawn) {
    this.#names = names
    this.#spawn = spawn
  }

  /**
   * 起 query() 并推第一段输入。options 只交给 SDK，会话不留（里面的环境带着令牌）。
   * @param {ClaudeQueryFn} query @param {ClaudeQueryOptions} options @param {Item[]} prompt
   */
  start(query, options, prompt) {
    this.#query = query({ prompt: this.#input.iterable, options })
    this.#pushMessage(prompt)
    void this.#run()
  }

  /**
   * 交给 SDK 的 spawnClaudeCodeProcess：照 SDK 给的参数起 CLI，句柄留给 forceKill 与 rss。令牌只在 options.env 里，原样交给子进程，这里不留。
   * @param {ClaudeSpawnOptions} options @returns {ClaudeSpawnedProcess}
   */
  spawnClaudeCodeProcess = (options) => {
    const child = this.#spawn(options.command, options.args, {
      cwd: options.cwd, env: options.env, signal: options.signal, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    })
    this.#child = child
    return child
  }

  /** 只放行 mcp__dsh__ 下、这次工具表里的工具。 @type {ClaudeCanUseTool} */
  canUseTool = async (toolName, input) => {
    const native = toolName.startsWith(NATIVE_TOOL_PREFIX) ? toolName.slice(NATIVE_TOOL_PREFIX.length) : null
    if (native !== null && this.#names.toDsh(native) !== undefined) return { behavior: 'allow', updatedInput: input }
    return { behavior: 'deny', message: '这里只能用 DSH 交来的工具' }
  }

  /** MCP 的 tools/call：等 DSH 的答复（已经答了就直接交）。 @param {{ toolUseId: string }} call */
  onCall = async (call) => {
    const ready = this.#answers.get(call.toolUseId)
    if (ready !== undefined) {
      this.#answers.delete(call.toolUseId)
      return ready
    }
    if (this.#closed) return { text: '会话已经关了', isError: true }
    return await new Promise((resolve) => { this.#waiters.set(call.toolUseId, resolve) })
  }

  /** 读 SDK 的消息直到它结束。用显式的 next()，从不调 return()（那会当场关掉 CLI）；关只经 close()。 */
  async #run() {
    const iterator = /** @type {ClaudeQuery} */ (this.#query)[Symbol.asyncIterator]()
    try {
      for (let result = await iterator.next(); result.done !== true; result = await iterator.next()) this.#onMessage(result.value)
      if (!this.#closed) this.#die('原生的消息流没收尾就结束了')
    } catch (error) {
      if (!this.#closed) this.#die('原生的消息流出错：' + messageOf(error))
    }
  }

  /** @param {ClaudeMessage} message */
  #onMessage(message) {
    if (this.#closed) return
    if (message.type === 'rate_limit_event') return this.#emit({ type: 'quota', info: message.rate_limit_info })
    if (message.type === 'result') {
      if (this.#discarding) {
        this.#discarding = false
        return
      }
      return this.#onResult(message)
    }
    if (this.#discarding) return
    if (message.type === 'stream_event' && message.parent_tool_use_id == null) return this.#onStreamEvent(record(message.event))
    if (message.type === 'system' && message.subtype === 'api_retry') return this.#emit({ type: 'heartbeat' })
    if (message.type === 'system' && message.subtype === 'compact_boundary') return this.#die('原生自己压缩了上下文')
  }

  /** @param {Record<string, unknown>} event */
  #onStreamEvent(event) {
    const index = typeof event.index === 'number' ? event.index : -1
    switch (event.type) {
      case 'message_start': {
        this.#blocks.clear()
        this.#samplingCalls = []
        this.#stopReason = null
        const usage = record(record(event.message).usage)
        const cacheRead = count(usage.cache_read_input_tokens)
        const cacheWrite = count(usage.cache_creation_input_tokens)
        this.#usage = {
          inputTokens: count(usage.input_tokens) ?? 0,
          outputTokens: count(usage.output_tokens) ?? 0,
          ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
          ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
        }
        return
      }
      case 'content_block_start': {
        const block = record(event.content_block)
        if (block.type === 'text' || block.type === 'thinking') {
          const kind = block.type === 'text' ? 'text' : 'reasoning'
          this.#blocks.set(index, { kind })
          return this.#emit({ type: 'block-start', block: kind })
        }
        if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
          this.#blocks.set(index, { kind: 'tool', id: block.id, name: block.name, json: '' })
          return
        }
        this.#blocks.set(index, { kind: 'skip' })
        return
      }
      case 'content_block_delta': {
        const state = this.#blocks.get(index)
        const delta = record(event.delta)
        if (state?.kind === 'text' && delta.type === 'text_delta' && typeof delta.text === 'string') return this.#emit({ type: 'text', delta: delta.text })
        if (state?.kind === 'reasoning' && delta.type === 'thinking_delta' && typeof delta.thinking === 'string') return this.#emit({ type: 'reasoning', delta: delta.thinking })
        if (state?.kind === 'tool' && delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') state.json += delta.partial_json
        return
      }
      case 'content_block_stop': {
        const state = this.#blocks.get(index)
        this.#blocks.delete(index)
        if (state?.kind === 'text' || state?.kind === 'reasoning') return this.#emit({ type: 'block-end' })
        if (state?.kind === 'tool') this.#toolCall(state)
        return
      }
      case 'message_delta': {
        const delta = record(event.delta)
        if (typeof delta.stop_reason === 'string') this.#stopReason = delta.stop_reason
        const output = count(record(event.usage).output_tokens)
        if (output !== undefined && this.#usage !== null) this.#usage.outputTokens = output
        return
      }
      case 'message_stop': {
        if (this.#samplingCalls.length > 0) {
          this.#emitUsage()
          const callIds = this.#samplingCalls
          this.#samplingCalls = []
          return this.#emit({ type: 'sampling-end', callIds })
        }
        if (this.#stopReason === 'end_turn' || this.#stopReason === 'stop_sequence') return
        return this.#die('认不出的采样结束：' + String(this.#stopReason))
      }
      default:
    }
  }

  /** tool_use 块完整了：交 tool-call（名字换回 DSH 的）。 @param {{ id: string, name: string, json: string }} state */
  #toolCall(state) {
    const dsh = state.name.startsWith(NATIVE_TOOL_PREFIX) ? this.#names.toDsh(state.name.slice(NATIVE_TOOL_PREFIX.length)) : undefined
    if (dsh === undefined) return this.#die('原生调了不在这次工具表里的工具：' + state.name)
    /** @type {unknown} */
    let args
    try {
      args = state.json === '' ? {} : JSON.parse(state.json)
    } catch {
      return this.#die('原生交来的调用参数不是 JSON：' + state.id)
    }
    this.#samplingCalls.push(state.id)
    this.#awaiting.add(state.id)
    this.#emit({ type: 'tool-call', id: state.id, name: dsh, args })
  }

  /** 本次采样的 usage（从不用 result.usage，那是按回合累计的）。 */
  #emitUsage() {
    const usage = this.#usage
    this.#usage = null
    if (usage !== null) this.#emit({ type: 'usage', ...usage })
  }

  /** @param {ClaudeMessage} message */
  #onResult(message) {
    if (message.subtype === 'success' && message.is_error !== true) {
      this.#emitUsage()
      this.#inTurn = false
      return this.#emit({ type: 'turn-end', reason: 'stop' })
    }
    this.#die('原生的回合以 ' + String(message.subtype) + ' 结束')
  }

  /** 原生用不下去了：交出 dead，关掉。 @param {string} reason */
  #die(reason) {
    if (this.#closed) return
    this.#emit({ type: 'dead', reason })
    this.#shutdown()
  }

  /** @param {NativeEvent} event */
  #emit(event) {
    if (this.#ended) return
    const reader = this.#readers.shift()
    if (reader !== undefined) reader({ value: event, done: false })
    else this.#buffer.push(event)
  }

  /** 事件读完就结束（已经交出、还没读的照样读得到）；在等的 next() 立刻给 done。 */
  #endWhenDrained() {
    if (this.#buffer.length > 0) return
    this.#ended = true
    for (const reader of this.#readers.splice(0)) reader({ value: undefined, done: true })
  }

  /** 挂着的 MCP 调用一律以错误答掉（中断、关掉时），不让 CLI 一直等。 @param {string} text */
  #settleCalls(text) {
    for (const resolve of this.#waiters.values()) resolve({ text, isError: true })
    this.#waiters.clear()
    this.#answers.clear()
    this.#awaiting.clear()
  }

  #shutdown() {
    if (this.#closed) return
    this.#closed = true
    this.#settleCalls('会话已经关了')
    this.#input.end()
    try {
      this.#query?.close()
    } catch {
      // 已经关了的 SDK 会话再关可以抛，这里不管。
    }
    this.#endWhenDrained()
  }

  /** @param {Item[]} items */
  #pushMessage(items) {
    /** @type {ClaudeUserMessage} */
    const message = { type: 'user', message: { role: 'user', content: items.map((item) => ({ type: 'text', text: item.text })) }, parent_tool_use_id: null }
    // 挂起中的插话用 'next'，绝不用 'now'（EX E2-11）；回合开头不给。
    if (this.#inTurn) message.priority = 'next'
    this.#inTurn = true
    this.#input.push(message)
  }

  #iterator = {
    /** @returns {Promise<IteratorResult<NativeEvent, undefined>>} */
    next: () => {
      const event = this.#buffer.shift()
      if (event !== undefined) {
        if (this.#closed) this.#endWhenDrained()
        return Promise.resolve({ value: event, done: false })
      }
      if (this.#ended) return Promise.resolve({ value: undefined, done: true })
      return new Promise((resolve) => { this.#readers.push(resolve) })
    },
    /** 跳出 for await 就是关掉。 @returns {Promise<IteratorResult<NativeEvent, undefined>>} */
    return: async () => {
      await this.close()
      this.#buffer = []
      this.#endWhenDrained()
      return { value: undefined, done: true }
    },
  }

  /** @type {AsyncIterable<NativeEvent>} */
  events = { [Symbol.asyncIterator]: () => this.#iterator }

  /** @param {Item[]} items */
  push = async (items) => {
    if (this.#closed) throw new Error('原生会话已经关了')
    this.#pushMessage(items)
  }

  /** @param {string} callId @param {{ text: string, isError: boolean }} result */
  answer = async (callId, result) => {
    if (this.#closed) throw new Error('原生会话已经关了')
    if (!this.#awaiting.has(callId)) throw new Error('没有在等这个调用：' + callId)
    this.#awaiting.delete(callId)
    const answer = { text: result.text, isError: result.isError }
    const waiter = this.#waiters.get(callId)
    if (waiter !== undefined) {
      this.#waiters.delete(callId)
      waiter(answer)
    } else this.#answers.set(callId, answer)
  }

  interrupt = async () => {
    if (this.#closed || !this.#inTurn) return
    this.#inTurn = false
    this.#discarding = true
    this.#blocks.clear()
    this.#samplingCalls = []
    this.#usage = null
    this.#settleCalls('调用被中断了')
    this.#emit({ type: 'turn-end', reason: 'interrupted' })
    try {
      await /** @type {ClaudeQuery} */ (this.#query).interrupt()
    } catch (error) {
      this.#die('中断失败：' + messageOf(error))
    }
  }

  close = async () => {
    this.#shutdown()
  }

  rss = () => (this.#closed ? null : rssOf(this.#child?.pid))

  /** 收尾超时之后强杀 CLI 子进程（泵的 forceKill）。还没起或已经退出的什么都不做。 */
  forceKill = () => {
    const child = this.#child
    if (child !== null && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
}

/**
 * 起子进程的函数（缺省是 node:child_process 的 spawn）：测试换成假的，不起真进程。
 * @typedef {(command: string, args: string[], options: { cwd?: string | undefined, env: Record<string, string | undefined>, signal: AbortSignal,
 *   stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }) => ClaudeSpawnedProcess} ClaudeSpawn
 */

/**
 * @typedef {{
 *   loadSdk: ClaudeSdkLoader,
 *   resolveToken: (accountId: string) => Promise<string>,
 *   instanceId: string,
 *   runtimeCwd: string,
 *   suspendMs?: number,
 *   parentEnv?: Record<string, string | undefined>,
 *   spawn?: ClaudeSpawn,
 * }} ClaudeDriverOptions
 *   loadSdk：bridge/drivers/claude-sdk-load.js 的 loadClaudeSdk（插件入口交进来；测试交假的）；resolveToken：长期 token 账号的令牌现取（号池的）；
 *   instanceId：插件实例 id（每次插件加载新生成）；runtimeCwd：CLI 的工作目录（G23 的 runtime-cwd/）；suspendMs：挂起回收时限；
 *   parentEnv：白名单从它取（缺省 process.env）。
 */

/** @type {ClaudeSpawn} */
const defaultSpawn = (command, args, options) => nodeSpawn(command, args, options)

/** 钉的 CLI 版本（Agent SDK 0.3.332 自带的，package.json 的 claudeCodeVersion；G25）。升级就是重跑 H1 当哨兵。 */
export const PINNED_CLAUDE_CODE_VERSION = '2.1.332'
/** SDK 载不到或自查不过时的码（同 Kimi 载不到 DSH 的 pi 包）：路由照样登记、不列模型，stream 抛这个错（G24）。 */
export const NO_ADAPTER = 'NO_ADAPTER'

/**
 * 加载器交来的 SDK 自查：CLI 是钉的版本（不比 SDK 自己的版本号：行为由 CLI 定），query、Server、两个请求 schema 都在。不过就以 NO_ADAPTER 拒绝。
 * @param {ClaudeSdk} sdk @returns {ClaudeSdk}
 */
export function checkClaudeSdk(sdk) {
  if (sdk?.claudeCodeVersion !== PINNED_CLAUDE_CODE_VERSION) {
    throw new BridgeError('forge-claude 用不了：Agent SDK 自带的 Claude Code 是 ' + String(sdk?.claudeCodeVersion) + '，桥只认 ' + PINNED_CLAUDE_CODE_VERSION + '（重装钉住的 @anthropic-ai/claude-agent-sdk 0.3.332）', NO_ADAPTER)
  }
  const mcp = sdk.mcp
  if (typeof sdk.query !== 'function' || typeof mcp?.Server !== 'function' || mcp.ListToolsRequestSchema == null || mcp.CallToolRequestSchema == null) {
    throw new BridgeError('forge-claude 用不了：载入的 SDK 缺 query、MCP 的 Server 或请求 schema', NO_ADAPTER)
  }
  return sdk
}

/** 载入一次 SDK 并自查；载不到写成 NO_ADAPTER，原因照原样带上。 @param {ClaudeSdkLoader} load @returns {Promise<ClaudeSdk>} */
async function loadChecked(load) {
  /** @type {ClaudeSdk} */
  let sdk
  try {
    sdk = await load()
  } catch (error) {
    throw new BridgeError('forge-claude 用不了：载不到 Agent SDK 或 MCP SDK（在本插件目录里执行 npm install 装上可选依赖）：' + messageOf(error), NO_ADAPTER)
  }
  return checkClaudeSdk(sdk)
}

/** 把令牌从错误的说明里遮掉。 @param {unknown} error @param {string | undefined} token */
function redacted(error, token) {
  if (token === undefined || token === '') return error
  const text = messageOf(error)
  if (!text.includes(token)) return error
  return new BridgeError(text.split(token).join('<token>'), typeof (/** @type {{ code?: unknown }} */ (error))?.code === 'string' ? /** @type {{ code: string }} */ (error).code : DSH_CODES.UNKNOWN)
}

/** @implements {RuntimeDriver} */
export class ClaudeDriver {
  /** @type {'claude'} */
  id = 'claude'
  traits = CLAUDE_TRAITS
  /** @type {Required<Omit<ClaudeDriverOptions, 'loadSdk'>>} */
  #options
  #loadSdk
  /** 载入并自查一次（成败都记住，插件重载才重来）。 @type {Promise<ClaudeSdk> | null} */
  #sdk = null

  /** @param {ClaudeDriverOptions} options */
  constructor(options) {
    if (typeof options.loadSdk !== 'function' || typeof options.resolveToken !== 'function') throw new TypeError('ClaudeDriver 要 loadSdk 与 resolveToken')
    if (!ID_SAFE.test(options.instanceId)) throw new TypeError('实例 id 只能是字母、数字与 -')
    if (typeof options.runtimeCwd !== 'string' || options.runtimeCwd === '') throw new TypeError('ClaudeDriver 要 runtimeCwd')
    const suspendMs = options.suspendMs ?? DEFAULT_SUSPEND_MS
    if (!Number.isInteger(suspendMs) || suspendMs <= 0) throw new RangeError('suspendMs 要是正整数')
    this.#loadSdk = options.loadSdk
    this.#options = {
      resolveToken: options.resolveToken, instanceId: options.instanceId, runtimeCwd: options.runtimeCwd, suspendMs,
      parentEnv: options.parentEnv ?? process.env, spawn: options.spawn ?? defaultSpawn,
    }
  }

  /** @param {OpenSpec} spec */
  open = async (spec) => {
    if (spec.seed.length > 0 || !('prompt' in spec.start)) {
      throw new BridgeError('forge-claude 还不能带着历史起原生会话（种入与续跑还没接）', DSH_CODES.UNSUPPORTED_OPTION)
    }
    const prompt = spec.start.prompt
    const sdk = await (this.#sdk ??= loadChecked(this.#loadSdk))
    const names = toolNameTable(spec.tools.map((tool) => tool.name), { maxLength: MAX_NATIVE_NAME_LENGTH })
    const session = new ClaudeSession(names, this.#options.spawn)
    const mcpServer = createDshMcpServer(sdk.mcp, {
      tools: spec.tools.map((tool) => ({ ...tool, name: names.toNative(tool.name) })),
      onCall: session.onCall,
      timeoutMs: this.#options.suspendMs + MCP_TIMEOUT_MARGIN_MS,
    })
    const { account } = spec
    /** @type {string | undefined} */
    let token
    if (account.auth === 'token') {
      token = await this.#options.resolveToken(account.accountId)
      if (typeof token !== 'string' || token === '') throw new BridgeError('取不到这个账号的长期 token', DSH_CODES.MISSING_CREDENTIAL)
    }
    // 这里不建闭包：令牌只是这个函数的局部变量，交进环境对象、经选项交给 SDK 之后就不再有人引用它。
    try {
      const options = claudeQueryOptions({
        spec,
        env: claudeEnv({ parentEnv: this.#options.parentEnv, configDir: account.configDir, instanceId: this.#options.instanceId, token }),
        cwd: this.#options.runtimeCwd,
        mcpServer,
        canUseTool: session.canUseTool,
        spawnClaudeCodeProcess: session.spawnClaudeCodeProcess,
      })
      assertProductOptions(options)
      session.start(sdk.query, options, prompt)
    } catch (error) {
      await session.close()
      throw redacted(error, token)
    }
    return session
  }
}
