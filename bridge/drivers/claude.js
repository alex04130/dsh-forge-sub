// @ts-check
// ClaudeDriver（claude-bridge 方案 4.1、3.3；MB §3.1）：一个原生会话就是一个 Agent SDK 的 query()，背后一个官方 CLI 子进程，绑一个账号。
// 这一部分（B7）是选项、Claude 的环境、进程内 MCP 的接线与最基本的事件；SDK 由构造参数里的加载器给（G16、G24），这个文件不 import 包。
// 加载器交来的先自查（checkClaudeSdk：CLI 只认 2.1.332，G25）；载不到、自查不过的，open 一律以 NO_ADAPTER 拒绝并写明原因（G24）。
//
// 选项（3.3 表与 MB §3.1，claudeQueryOptions）：permissionMode 显式 'default'、tools []、settingSources []、skills []、strictMcpConfig、
//   includePartialMessages、固定 title、systemPrompt {custom, snapshot:false}、thinking {adaptive, summarized}、settings 关自动压缩、自动记忆、
//   按旗标换模型、额度用尽后自动续；canUseTool 只放 mcp__dsh__ 下这次工具表里的；DSH 给了档位才有 effort；不设 fallbackModel、不用会话存储
//   （G17）。起 query() 之前 assertProductOptions 逐项核一遍，不对就不起。
// 环境（claudeEnv）：core/child-env.js 的白名单，再盖上桥自己设的：CLAUDE_CONFIG_DIR（槽目录）、CLAUDE_AGENT_SDK_CLIENT_APP（只写真名
//   forge-subscription/<包版本>，G31）、CLAUDE_CODE_PROJECT_DIR_NAME（forge-bridge-<实例 id>，G17 乙）、FIXED_ENV 各项；长期 token 账号的
//   CLAUDE_CODE_OAUTH_TOKEN。不设的：MCP_CONNECTION_NONBLOCKING（E2、G33）、看门狗、重试次数、非必要流量（官方缺省，G20）。任何 ANTHROPIC_*
//   都不出现。
// 令牌：只在 open 里由 resolveToken 现取，放进交给 SDK 的环境对象就交出去；驱动、会话不留它，不进命令行参数（SDK 只经 env 交给子进程），
//   open 里抛出的错误把它遮掉。
// 子进程：经 spawnClaudeCodeProcess 由驱动自己起（参数原样照 SDK 给的），句柄留在会话上：forceKill 是收尾卡死时的 SIGKILL（泵的 forceKill），
//   rss 读它的常驻内存。stderr 不接（不接管道就不会写满卡住）。
//   孤儿防护（C1，方案第 10 节；bridge/orphan-guard.js）：驱动带着防护时，起 CLI 之前让它备好看守进程（第一次时起、死了重起），POSIX 上 CLI 自己领
//   一个进程组（detached），起来就登记、退出时注销；命令、参数与环境照旧原样。不带防护（测试）时照旧。
//   防护体面收尾之后（插件收尾；C3，方案第 10 节「补三」）一个 CLI 都不起：等完令牌、种子文件，把选项交给 SDK 之前问一次，真要起子进程时再问一次；
//   不收就以会话表拒收晚到原生的那个错（BridgeStreamError、TRANSPORT、「订阅桥已关闭」）失败，这一次开会话照「起不来」的路走。
// 事件（B8；MB §3.1、方案 3.4、G6、G7、G21、G22、G39；种入与 C-resume 在第三部分）：
//   stream_event 的文字、思考块 → block-start / text / reasoning / block-end；tool_use 块完整了先留着，等这次采样的 message_delta 说了
//   不是拒答才交 tool-call（名字换回 DSH 的）：拒答的那次采样里的调用 DSH 一个都看不见。
//   message_stop：每个都交 sampling-end（callIds 可以空）；完整的采样（前面有 message_delta）先交本次采样的 usage（从不用 result.usage）；
//   前面没有 message_delta 的（CLI 断流后自己补的；CLI 补的 stop_reason 为 null 的 message_delta 不算）不交 usage、丢掉这次采样
//   留着的调用，半截流由块写出判（G39）。end_turn 之后等
//   result：成功的交 turn-end stop。rate_limit_event → quota（原样，含 isUsingOverage；status 'rejected' 也从不当失败，G6）；
//   api_retry → heartbeat。
//   失败一律交 failure（claude-failures.js 认出的码）再 dead、关掉 CLI：result 的 is_error（不看 subtype）配上紧挨着的 assistant.error；
//   第一个 stop_reason 'refusal' 的 message_delta、model_refusal_fallback、model_refusal_no_fallback → CONTENT_REFUSED（之后到的 MCP 调用
//   以错误答掉，不交给 DSH）；auth_status 报错 → ACCOUNT_SIGN_IN_REQUIRED；前面没有 stream_event 的整条 assistant（非流式回退）→
//   STREAM_CLOSED（G39）；认不出的 stop_reason → UNKNOWN。只有文字的 max_tokens（第一个 stop_reason 'max_tokens' 或
//   'model_context_window_exceeded' 的 message_delta，这次采样没有完整的调用）→ usage + turn-end max-tokens + dead，不等 CLI 自己续写；
//   参数解不开的调用（截断的块照样有 content_block_stop）留到 message_delta：输出到了上限就丢掉，别的 stop_reason 下 dead。
//   compact_boundary、conversation_reset、session_writes_lost → dead；MCP 的 tools/call 没带调用 id → dead。
// G22：query() 之后、推第一条 user 之前等 initializationResult()（有时限），account 的形状不是这个账号自己的凭据就关掉、open 以
//   ACCOUNT_SIGN_IN_REQUIRED 拒绝；只在起会话时核，push、answer 前不调 accountInfo()（它只回起会话时的缓存）。
// 中断：交出 turn-end interrupted，之后这一回合的消息一概不转，直到这一回合的 result；挂着的调用以错误答掉。关掉：SDK 的 close()，事件读完就结束。
// 种入与 C-resume（B9；G17 乙、G33、MB §3.1）：
//   种子不空时，每次 open 起一个新 uuid，照 claude-rows.js 把种子写成 CLI 的行，经 claude-files.js 写进
//   <账号目录>/projects/forge-bridge-<实例 id>/<uuid>.jsonl（写之前建目录），query() 带 resume: <uuid>。不用会话存储。
//   start 是 prompt：起来之后推这一段（同全新会话）。start 是 resumeAtResults（种子以工具结果结尾）：子进程环境加
//   CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1、一条 user 都不推，CLI 自己写续跑话再采样；MCP_CONNECTION_NONBLOCKING 照旧不设（E2）。
//   C-resume 起来时（G22 之后）核 initializationResult().sdk_mcp_manifests_parked?.dsh === 'parked'：不是就立刻关掉这个原生，
//   这一次改走「种入到结果为止、再推续跑话」：新 uuid 再写一份同样的种子、不设那个变量、推一条 user「Continue from where you left off.」。
//   关掉（不论谁关、为什么关）：等 CLI 子进程退出（有时限）后删这个会话的 <uuid>.jsonl 与 <uuid>/；全新会话的 uuid 取 system/init 的
//   session_id。别的一概不删。
// 一次性路径（B11；MB §2.6、方案 3.3 末行）：oneShot 起一个临时的 query()，选项照 MB §2.6——persistSession:false、tools []、不给 mcpServers、
//   maxTurns 1、固定 title、verbatimPrompts；不给会话存储（与 persistSession:false 同时给，SDK 起进程前就抛），选项只能是 ONE_SHOT_OPTION_KEYS
//   里的键（assertOneShotOptions 逐项核）；systemPrompt 与一段文字的 prompt 由调用方照 bridge/transcript.js 的 oneShot 写好；DSH 给了 maxTokens
//   就设 CLAUDE_CODE_MAX_OUTPUT_TOKENS。凭据核验（G22）与事件照常；调用方读到回合收尾就关掉它。
// ready()：载入并自查 SDK（成败都记住）；载不到、自查不过以 NO_ADAPTER 拒绝（G24：路由照样登记，不列模型）。
import { spawn as nodeSpawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { childEnv } from '../../core/child-env.js'
import { BridgeError, DSH_CODES } from '../failures.js'
import { BridgeStreamError } from '../stream.js'
import { nativeToolName, toolNameTable } from '../tools.js'
import { authStatusFailure, checkAccountSource, classifyResult, nonStreamingFailure, refusalFailure } from './claude-failures.js'
import { isSessionId, PROJECT_DIR_PREFIX, removeSession, writeSeed } from './claude-files.js'
import { createDshMcpServer, MAX_NATIVE_NAME_LENGTH, MCP_SERVER_NAME, MCP_TIMEOUT_MARGIN_MS, NATIVE_TOOL_PREFIX } from './claude-mcp.js'
import { seedFileText, seedRows } from './claude-rows.js'

export { PROJECT_DIR_PREFIX }

/** @import { RuntimeDriver, NativeSession, NativeEvent, OpenSpec, OneShotSpec, OpenAccount, Item, DriverTraits } from '../../types/runtime-driver.js' */
/** @import { ClaudeFailure } from './claude-failures.js' */
/** @import { OrphanGuard } from '../orphan-guard.js' */
/**
 * @import { ClaudeSdk, ClaudeSdkLoader, ClaudeQuery, ClaudeQueryFn, ClaudeQueryOptions, ClaudeOneShotOptions, ClaudeMessage, ClaudeUserMessage, ClaudeEffort,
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
/** C-resume 时才设的变量（MB §3.1）：CLI 起来就照种子停下的地方续跑，自己写续跑话。 */
export const RESUME_ENV = 'CLAUDE_CODE_RESUME_INTERRUPTED_TURN'
/** 续跑话：CLI 在 C-resume 时自己写的那句原文（EX E2-3）；G33 的退路照样推这一句作 user。 */
export const RESUME_PROMPT = 'Continue from where you left off.'
/** 关掉之后最多等 CLI 子进程退出这么久再删它的转写（泵收尾卡死时 5 s 就强杀，这里只兜没有泵的情形）。 */
export const EXIT_WAIT_MS = 10_000
/** 挂起回收时限的缺省（claude.suspendMs，30 分钟）；MCP 的 timeout 再多给 10 分钟。 */
export const DEFAULT_SUSPEND_MS = 30 * 60 * 1000
/** 等 initializationResult() 最多这么久（G22 的核验在它之后；它在任何 Messages 请求之前回来，E1、E2）。 */
export const DEFAULT_INIT_TIMEOUT_MS = 120_000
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
  'includePartialMessages', 'title', 'settings', 'canUseTool', 'mcpServers', 'spawnClaudeCodeProcess', 'resume',
])

/**
 * 一次性路径交给 query() 的选项只能有这些键（MB §2.6）：主路径的那些去掉 mcpServers、resume，加 persistSession、maxTurns、verbatimPrompts。
 * 会话存储不在里面：它和 persistSession:false 互斥（同时给，SDK 起进程前同步抛错），多出任何键 assertOneShotOptions 都不起进程。
 */
export const ONE_SHOT_OPTION_KEYS = Object.freeze([
  ...OPTION_KEYS.filter((key) => key !== 'mcpServers' && key !== 'resume'), 'persistSession', 'maxTurns', 'verbatimPrompts',
])
/** 一次性调用带了 maxTokens 时设的变量（MB §2.6：实测生效）。 */
export const MAX_OUTPUT_ENV = 'CLAUDE_CODE_MAX_OUTPUT_TOKENS'
/**
 * SDK 在 DSH 进程里读的这个变量（不经子进程的白名单，管不到）：设成真值时 SDK 不预送进程内 MCP 的清单，C-resume 的首个请求缺工具（E2：0/20），
 * 每次都落到 G33 的退路（关掉、再起一次推续跑提示）。3.3 表「子进程环境」那一行：describe() 见到它就告警。
 */
export const MANIFESTS_OFF_ENV = 'CLAUDE_AGENT_SDK_DISABLE_MCP_MANIFESTS'

/**
 * DSH 进程的环境里这个变量是不是 SDK 认的真值（同 SDK：去掉首尾空白、不分大小写的 1、true、yes、on）；是就给 describe() 的那一句告警。
 * @param {Record<string, string | undefined>} env @returns {string | null}
 */
export function manifestsOffWarning(env) {
  const value = env[MANIFESTS_OFF_ENV]
  if (typeof value !== 'string' || !['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())) return null
  return 'forge-claude：DSH 进程的环境里设了 ' + MANIFESTS_OFF_ENV + '，SDK 不预送工具清单，每次接着用原生会话（C-resume）都要多起一次 Claude Code 才有工具；去掉这个变量再启动 DSH 即可'
}

const ID_SAFE = /^[A-Za-z0-9-]+$/

/**
 * 子进程环境（3.3、MB §3.0）。token 只给长期 token 账号；resumeInterrupted 只给 C-resume。
 * @param {{ parentEnv: Record<string, string | undefined>, configDir: string, instanceId: string, token?: string | undefined, resumeInterrupted?: boolean }} input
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
    [RESUME_ENV]: input.resumeInterrupted === true ? '1' : undefined,
    CLAUDE_CODE_OAUTH_TOKEN: input.token,
  })
}

/**
 * query() 的选项（3.3 表与 MB §3.1）。种入时有 resume（种子文件的 uuid）。
 * @param {{
 *   spec: OpenSpec, env: Record<string, string>, cwd: string, mcpServer: ClaudeMcpServerConfig,
 *   canUseTool: ClaudeCanUseTool, spawnClaudeCodeProcess: (options: ClaudeSpawnOptions) => ClaudeSpawnedProcess, resume?: string | undefined,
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
  if (input.resume !== undefined) options.resume = input.resume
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
  check(options.resume === undefined || isSessionId(options.resume), 'resume 不是种子的 uuid')
  check(!(RESUME_ENV in env) || (env[RESUME_ENV] === '1' && options.resume !== undefined), RESUME_ENV + ' 只在带种子的 C-resume 里设成 1')
  if (problems.length > 0) throw new BridgeError('Claude 原生会话的选项不合规，不起进程：' + problems.join('；'), DSH_CODES.UNKNOWN)
}

/**
 * 一次性路径的 query() 选项（MB §2.6）：没有工具、没有 MCP、不落转写、只一回合、prompt 原样（verbatimPrompts）。其余与主路径一样
 * （许可、设置来源、思考、systemPrompt、关自动压缩一类）。
 * @param {{
 *   spec: OneShotSpec, env: Record<string, string>, cwd: string,
 *   canUseTool: ClaudeCanUseTool, spawnClaudeCodeProcess: (options: ClaudeSpawnOptions) => ClaudeSpawnedProcess,
 * }} input
 * @returns {ClaudeOneShotOptions}
 */
export function claudeOneShotOptions(input) {
  const { spec } = input
  /** @type {ClaudeOneShotOptions} */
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
    spawnClaudeCodeProcess: input.spawnClaudeCodeProcess,
    persistSession: false,
    maxTurns: 1,
    verbatimPrompts: true,
  }
  if (spec.effort !== undefined) {
    const effort = /** @type {ClaudeEffort} */ (spec.effort)
    if (!EFFORTS.includes(effort)) throw new BridgeError('Claude 不收这个档位：' + String(spec.effort), DSH_CODES.UNSUPPORTED_OPTION)
    options.effort = effort
  }
  return options
}

/**
 * 一次性路径起 query() 之前的运行时守门：只有 ONE_SHOT_OPTION_KEYS 里的键（会话存储、mcpServers、resume 一类都不许有），persistSession 是 false、
 * maxTurns 是 1、verbatimPrompts 是 true、tools 是 []，环境与主路径同样核（没有 ANTHROPIC_*、固定的变量都在、不该设的没设、不是 C-resume），
 * CLAUDE_CODE_MAX_OUTPUT_TOKENS 要么没有、要么是正整数。不对就抛（不起进程）。
 * @param {ClaudeOneShotOptions} options
 */
export function assertOneShotOptions(options) {
  /** @type {string[]} */
  const problems = []
  const check = (/** @type {boolean} */ ok, /** @type {string} */ what) => { if (!ok) problems.push(what) }
  const extra = Object.keys(options).filter((key) => !ONE_SHOT_OPTION_KEYS.includes(key))
  check(extra.length === 0, '多出的选项 ' + extra.join('、'))
  check(options.persistSession === false, 'persistSession 不是 false')
  check(options.maxTurns === 1, 'maxTurns 不是 1')
  check(options.verbatimPrompts === true, 'verbatimPrompts 不是 true')
  check(Object.is(options.permissionMode, 'default'), "permissionMode 不是 'default'")
  check(same(options.tools, []), 'tools 不是 []')
  check(same(options.settingSources, []), 'settingSources 不是 []')
  check(same(options.skills, []), 'skills 不是 []')
  check(options.strictMcpConfig === true, 'strictMcpConfig 不是 true')
  check(options.title === SESSION_TITLE, 'title 不是固定的')
  check(options.systemPrompt?.type === 'custom' && options.systemPrompt.snapshot === false && typeof options.systemPrompt.prompt === 'string', 'systemPrompt 不对')
  check(same(options.settings, { autoCompactEnabled: false, autoMemoryEnabled: false, switchModelsOnFlag: false, autoContinueAtUsageLimit: false }), 'settings 不对')
  check(typeof options.canUseTool === 'function', '没有 canUseTool')
  check(typeof options.spawnClaudeCodeProcess === 'function', '没有 spawnClaudeCodeProcess')
  check(options.effort === undefined || EFFORTS.includes(options.effort), 'effort 不是 SDK 收的档位')
  const env = options.env ?? {}
  const anthropic = Object.keys(env).filter((name) => /^ANTHROPIC_/i.test(name))
  check(anthropic.length === 0, '子进程环境里有 ' + anthropic.join('、'))
  for (const [name, value] of Object.entries(FIXED_ENV)) check(env[name] === value, '子进程环境的 ' + name + ' 不是 ' + value)
  for (const name of [...UNSET_ENV, RESUME_ENV]) check(!(name in env), '子进程环境里不该有 ' + name)
  check(typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR !== '', '子进程环境没有 CLAUDE_CONFIG_DIR')
  check(env.CLAUDE_AGENT_SDK_CLIENT_APP === CLIENT_APP, 'CLAUDE_AGENT_SDK_CLIENT_APP 不是 ' + CLIENT_APP)
  check(!(MAX_OUTPUT_ENV in env) || /^[1-9][0-9]*$/.test(String(env[MAX_OUTPUT_ENV])), MAX_OUTPUT_ENV + ' 不是正整数')
  if (problems.length > 0) throw new BridgeError('Claude 一次性调用的选项不合规，不起进程：' + problems.join('；'), DSH_CODES.UNKNOWN)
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
/** 交给 DSH 的说明里只写错误的码（fs 的 ENOSPC、EACCES 一类，没有就是错误的类名）：原话里有账号目录、CLI 的路径，只留在 cause 里。 @param {unknown} error */
const reasonOf = (error) => {
  const code = /** @type {{ code?: unknown }} */ (error)?.code
  if (typeof code === 'string' && code !== '') return code
  return error instanceof Error ? error.name : typeof error
}
/** 断流的采样里丢掉的调用的答复。 */
const DROPPED_CALL = '这次采样的流断了，调用没交给 DSH'
/** 中断时挂着的、中断之后才派发过来的调用的答复。 */
const INTERRUPTED_CALL = '调用被中断了'
/** 输出到了上限、参数被截断的调用的答复。 */
const CUT_CALL = '这次采样的输出到了上限，这个调用被截断了，没交给 DSH'
/** CLI 当 max_tokens 对待的 stop_reason（2.1.332 里 model_context_window_exceeded 与 max_tokens 走同一条路）。 */
const OUTPUT_LIMIT_STOPS = new Set(['max_tokens', 'model_context_window_exceeded'])
/** @param {unknown} value @returns {Record<string, unknown>} */
const record = (value) => (typeof value === 'object' && value !== null ? /** @type {Record<string, unknown>} */ (value) : {})
/** @param {unknown} value @returns {number | undefined} */
const count = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined)

/**
 * 等 initializationResult()，有时限（G22 的核验等它）。等不到以 TIMEOUT、SDK 报错以 TRANSPORT 抛 BridgeError；计时器总会清掉。
 * @param {ClaudeQuery} query @param {number} ms @returns {Promise<import('../../types/claude-sdk.js').ClaudeInitResult>}
 */
async function initWithin(query, ms) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new BridgeError('Claude 原生会话 ' + ms + ' ms 内没有交回初始化结果', DSH_CODES.TIMEOUT)), ms)
  })
  try {
    return await Promise.race([query.initializationResult(), late])
  } catch (error) {
    if (error instanceof BridgeError) throw error
    throw new BridgeError('Claude 原生会话起不来（' + reasonOf(error) + '）', DSH_CODES.TRANSPORT, { cause: error })
  } finally {
    clearTimeout(timer)
  }
}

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
 * 这个原生会话在账号目录里的东西：关掉时删 sessionId 的 <uuid>.jsonl 与 <uuid>/。种入的会话一开始就知道 uuid；全新会话的取 system/init 的
 * session_id（还不知道时是 null）。
 * @typedef {{ configDir: string, instanceId: string, sessionId: string | null }} SessionFiles
 * 会话怎样起的：全新、种入后推 prompt、C-resume、C-resume 没核过清单之后走的退路（G33；给此刻表记重建原因用）、一次性调用。
 * @typedef {'fresh' | 'seeded' | 'c-resume' | 'c-resume-fallback' | 'one-shot'} StartKind
 */

/**
 * 一次采样里一个内容块的状态。
 * @typedef {{ kind: 'text' | 'reasoning' } | { kind: 'tool', id: string, name: string, json: string } | { kind: 'skip' }} BlockState
 * @typedef {{ inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number }} SamplingUsage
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
  /** 这次采样里完整了、等 message_delta 说不是拒答才交的调用。 @type {Array<{ id: string, name: string, args: unknown }>} */
  #heldCalls = []
  /** @type {string | null} */
  #stopReason = null
  /** 一次采样开着（message_start 之后、message_stop 之前）。 */
  #sampling = false
  /** 这次采样有过 message_delta（没有的 message_stop 是 CLI 断流后自己补的，G39）。 */
  #sawDelta = false
  /** 这一回合最后一条带 error 的 assistant（判错时配上 result）。 @type {ClaudeMessage | null} */
  #errorAssistant = null
  /** 丢掉的调用（断流的采样里的、输出到上限被截断的）→ 答复：CLI 派发过来的 tools/call 当场以错误答，不交给 DSH。 @type {Map<string, string>} */
  #dropped = new Map()
  /** 这次采样里参数解不开的调用 id：等 message_delta 的 stop_reason 判——输出到了上限就是被截断的、丢掉，否则原生坏了。 @type {string[]} */
  #cutCalls = []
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
  /** 孤儿防护（C1）：没有就是 null。 @type {OrphanGuard | null} */
  #guard
  /** 账号目录里这个会话的东西（不写盘的测试会话没有）。 @type {SessionFiles | null} */
  #files
  /** 关掉之后删文件的那一步（close 等它）。 @type {Promise<void>} */
  #removal = Promise.resolve()
  /** @type {StartKind} */
  startKind

  /**
   * @param {ReturnType<typeof toolNameTable>} names @param {ClaudeSpawn} spawn
   * @param {SessionFiles | null} [files] @param {StartKind} [startKind] @param {OrphanGuard | null} [guard]
   */
  constructor(names, spawn, files = null, startKind = 'fresh', guard = null) {
    this.#names = names
    this.#spawn = spawn
    this.#guard = guard
    this.#files = files === null ? null : { ...files }
    this.startKind = startKind
  }

  /**
   * 起 query()，核凭据来源（G22），再推第一段输入（prompt 是 null 的是 C-resume：一条都不推，CLI 自己续跑；先核清单是否 parked，G33）。
   * options 只交给 SDK，会话不留（里面的环境带着令牌）。
   * 核不过、等不到初始化结果、会话起来就没了：抛 BridgeError（调用方关掉会话），一条 user 都不推。C-resume 没核过清单：交回 'not-parked'
   * （调用方关掉、改走退路）。孤儿防护已经收尾：抛「订阅桥已关闭」，不碰 SDK（C3）。
   * @param {ClaudeQueryFn} query @param {ClaudeQueryOptions | ClaudeOneShotOptions} options @param {Item[] | null} prompt
   * @param {{ auth: OpenAccount['auth'], initTimeoutMs: number, signal?: AbortSignal | undefined }} check
   * @returns {Promise<'started' | 'not-parked'>}
   */
  async start(query, options, prompt, check) {
    // DSH 已按停：不起 CLI（起来就是一次上游请求）。
    if (check.signal?.aborted) throw abortedError(check.signal)
    // 等令牌、写种子文件的时候插件收尾了：不白走一趟 SDK（C3）。
    this.#refuseWhenClosed()
    // C-resume：CLI 一起来就自己开这一回合。
    if (prompt === null) this.#inTurn = true
    const started = query({ prompt: this.#input.iterable, options })
    this.#query = started
    void this.#run()
    const init = await initWithin(started, check.initTimeoutMs)
    const refused = checkAccountSource(check.auth, init.account)
    if (refused !== null) throw new BridgeError(refused.message, refused.code)
    if (this.#closed) throw new BridgeError('Claude 原生会话起来就没了', DSH_CODES.TRANSPORT)
    // 等初始化的路上按停了：一条都不推（推了就是一次带着整段上下文的上游请求），调用方关掉会话。
    if (check.signal?.aborted) throw abortedError(check.signal)
    if (prompt === null) return init.sdk_mcp_manifests_parked?.[MCP_SERVER_NAME] === 'parked' ? 'started' : 'not-parked'
    this.#pushMessage(prompt)
    return 'started'
  }

  /** 孤儿防护已经体面收尾（插件收尾了）：不再起 CLI，抛会话表拒收晚到原生的那个错（C3）。不带防护、防护起不来看守进程的照常。 */
  #refuseWhenClosed() {
    if (this.#guard !== null && !this.#guard.accepting()) throw new BridgeStreamError('订阅桥已关闭', DSH_CODES.TRANSPORT)
  }

  /**
   * 交给 SDK 的 spawnClaudeCodeProcess：照 SDK 给的参数起 CLI，句柄留给 forceKill 与 rss。令牌只在 options.env 里，原样交给子进程，这里不留。
   * 带着孤儿防护时：起之前备好看守进程，POSIX 上 CLI 自己领一个进程组，起来就登记（C1）；防护已经收尾时不起，抛错（C3）。
   * @param {ClaudeSpawnOptions} options @returns {ClaudeSpawnedProcess}
   */
  spawnClaudeCodeProcess = (options) => {
    this.#refuseWhenClosed()
    const guard = this.#guard
    guard?.beforeSpawn()
    const child = this.#spawn(options.command, options.args, {
      cwd: options.cwd, env: options.env, signal: options.signal, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      ...(guard === null ? {} : { detached: guard.detached }),
    })
    guard?.track(child)
    this.#child = child
    return child
  }

  /** 只放行 mcp__dsh__ 下、这次工具表里的工具。 @type {ClaudeCanUseTool} */
  canUseTool = async (toolName, input) => {
    const native = toolName.startsWith(NATIVE_TOOL_PREFIX) ? toolName.slice(NATIVE_TOOL_PREFIX.length) : null
    if (native !== null && this.#names.toDsh(native) !== undefined) return { behavior: 'allow', updatedInput: input }
    return { behavior: 'deny', message: '这里只能用 DSH 交来的工具' }
  }

  /**
   * MCP 的 tools/call：等 DSH 的答复（已经答了就直接交）。同一个 id 又来一次、前一个还在等：两个都等这一份答复，前一个不被顶掉。
   * @param {{ toolUseId: string }} call
   */
  onCall = async (call) => {
    const ready = this.#answers.get(call.toolUseId)
    if (ready !== undefined) {
      this.#answers.delete(call.toolUseId)
      return ready
    }
    if (this.#closed) return { text: '会话已经关了', isError: true }
    const dropped = this.#dropped.get(call.toolUseId)
    if (dropped !== undefined) return { text: dropped, isError: true }
    return await new Promise((resolve) => {
      const earlier = this.#waiters.get(call.toolUseId)
      this.#waiters.set(call.toolUseId, earlier === undefined ? resolve : (result) => { earlier(result); resolve(result) })
    })
  }

  /** MCP 的 tools/call 没带调用 id：DSH 那边可能已经拿到这个调用、会去跑它，原生却当它失败了；两边对不上，原生判 dead（DSH 照自己的历史重建）。 @param {string} reason */
  onBadCall = (reason) => {
    this.#die('原生的工具调用对不上：' + reason)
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
    // 全新会话的 uuid（关掉时删它的转写）：CLI 在 system/init 里报。
    if (message.type === 'system' && message.subtype === 'init' && this.#files !== null && this.#files.sessionId === null && isSessionId(message.session_id)) {
      this.#files.sessionId = message.session_id
    }
    if (this.#closed) return
    // 额度读数原样交给号池（含 isUsingOverage）；status 'rejected' 也不当失败（G6）。
    if (message.type === 'rate_limit_event') return this.#emit({ type: 'quota', info: message.rate_limit_info })
    if (message.type === 'result') {
      if (this.#discarding) {
        this.#discarding = false
        this.#errorAssistant = null
        return
      }
      return this.#onResult(message)
    }
    if (this.#discarding) return
    if (message.parent_tool_use_id != null) return
    switch (message.type) {
      case 'stream_event':
        return this.#onStreamEvent(record(message.event))
      case 'assistant':
        return this.#onAssistant(message)
      case 'auth_status':
        if (typeof message.error === 'string' && message.error !== '') return this.#fail(authStatusFailure(message.error))
        return
      case 'conversation_reset':
        return this.#die('原生的会话被重置了')
      case 'system':
        break
      default:
        return
    }
    switch (message.subtype) {
      case 'api_retry':
        return this.#emit({ type: 'heartbeat' })
      case 'model_refusal_fallback':
      case 'model_refusal_no_fallback':
        return this.#fail(refusalFailure(String(message.subtype)))
      case 'compact_boundary':
        return this.#die('原生自己压缩了上下文')
      case 'session_writes_lost':
        return this.#die('原生的转写没写进去')
      default:
    }
  }

  /**
   * 整条的 assistant：带 error 的是 CLI 造的错误消息，留着配 result 判错；采样开着时的是流式块的副本（内容已经从 stream_event 交了）；
   * 采样没开着、又不带 error 的，是非流式回退的回答（G39），不照它出块。
   * @param {ClaudeMessage} message
   */
  #onAssistant(message) {
    if (typeof message.error === 'string') {
      this.#errorAssistant = message
      return
    }
    if (!this.#sampling) this.#fail(nonStreamingFailure())
  }

  /** @param {Record<string, unknown>} event */
  #onStreamEvent(event) {
    const index = typeof event.index === 'number' ? event.index : -1
    switch (event.type) {
      case 'message_start': {
        this.#blocks.clear()
        this.#samplingCalls = []
        this.#heldCalls = []
        this.#cutCalls = []
        this.#stopReason = null
        this.#sampling = true
        this.#sawDelta = false
        const usage = record(record(event.message).usage)
        const cacheRead = count(usage.cache_read_input_tokens)
        const cacheWrite = count(usage.cache_creation_input_tokens)
        const input = count(usage.input_tokens)
        // 输出数只取 message_delta 的（message_start 里的是占位）；没报的数不写，查不到不当 0。
        this.#usage = {
          ...(input === undefined ? {} : { inputTokens: input }),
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
        // 不带 stop_reason 的 message_delta 不是上游的：CLI 在回合尾替断了的流补收尾（content_block_stop、stop_reason null 的
        // message_delta、message_stop；真 CLI 2.1.332 在字节看门狗 stream_idle_timeout 之后这样补）。当 G39 的半截流：不记、
        // 不放留着的调用、不动 usage，紧跟着的 message_stop 走半截那条路。
        if (typeof delta.stop_reason !== 'string') return
        this.#sawDelta = true
        if (typeof delta.stop_reason === 'string') this.#stopReason = delta.stop_reason
        const output = count(record(event.usage).output_tokens)
        if (this.#usage !== null) {
          if (output === undefined) delete this.#usage.outputTokens
          else this.#usage.outputTokens = output
        }
        // 拒答（G21）：在第一个 refusal 上 dead，这次采样留着的调用一个都不交。
        if (this.#stopReason === 'refusal') return this.#fail(refusalFailure("message_delta 的 stop_reason 'refusal'"))
        const outputLimit = this.#stopReason !== null && OUTPUT_LIMIT_STOPS.has(this.#stopReason)
        // 参数解不开的调用：输出到了上限就是被截断的，丢掉（CLI 自己也丢掉它，MB §3.1）；别的 stop_reason 下是原生坏了。
        const cut = this.#cutCalls.splice(0)
        if (cut.length > 0 && !outputLimit) return this.#die('原生交来的调用参数不是 JSON：' + cut.join('、'))
        for (const id of cut) this.#drop(id, CUT_CALL)
        for (const call of this.#heldCalls.splice(0)) {
          this.#samplingCalls.push(call.id)
          this.#awaiting.add(call.id)
          this.#emit({ type: 'tool-call', id: call.id, name: call.name, args: call.args })
        }
        // 只有文字的 max_tokens（MB §3.1；model_context_window_exceeded 同样）：交 usage 与 turn-end max-tokens 就关，不等 CLI 自己续写。
        // 有完整的调用照 tool-calls 收尾。
        if (outputLimit && this.#samplingCalls.length === 0) {
          this.#closeBlocks()
          this.#emitUsage()
          this.#inTurn = false
          this.#emit({ type: 'turn-end', reason: 'max-tokens' })
          this.#die('只有文字的 max_tokens：不等原生自己续写')
        }
        return
      }
      case 'message_stop': {
        this.#sampling = false
        const callIds = this.#samplingCalls
        this.#samplingCalls = []
        if (!this.#sawDelta) {
          // CLI 断流后自己补的收尾（G39）：不交 usage，这次采样留着的调用丢掉（已经派发过来的当场以错误答）；半截流由块写出判。
          for (const call of this.#heldCalls.splice(0)) this.#drop(call.id, DROPPED_CALL)
          for (const id of this.#cutCalls.splice(0)) this.#drop(id, DROPPED_CALL)
          this.#usage = null
          this.#closeBlocks()
          return this.#emit({ type: 'sampling-end', callIds: [] })
        }
        if (callIds.length === 0 && this.#stopReason !== 'end_turn' && this.#stopReason !== 'stop_sequence') {
          return this.#fail({ code: DSH_CODES.UNKNOWN, message: 'Claude 的采样以认不出的 stop_reason 结束：' + String(this.#stopReason), scope: null })
        }
        this.#emitUsage()
        return this.#emit({ type: 'sampling-end', callIds })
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
      // 被 max_tokens 截断的块照样有 content_block_stop、在 message_delta 之前：先留着，等 stop_reason 再判。
      this.#cutCalls.push(state.id)
      return
    }
    this.#heldCalls.push({ id: state.id, name: dsh, args })
  }

  /** 丢掉一个调用：记下给它的答复，已经派发过来在等的当场答掉。 @param {string} id @param {string} text */
  #drop(id, text) {
    this.#dropped.set(id, text)
    const waiter = this.#waiters.get(id)
    this.#waiters.delete(id)
    waiter?.({ text, isError: true })
  }

  /** 还开着的文字、思考块（断流时 CLI 没补 content_block_stop 的）一律关上。 */
  #closeBlocks() {
    for (const state of this.#blocks.values()) if (state.kind === 'text' || state.kind === 'reasoning') this.#emit({ type: 'block-end' })
    this.#blocks.clear()
  }

  /** 本次采样的 usage（从不用 result.usage，那是按回合累计的）。 */
  #emitUsage() {
    const usage = this.#usage
    this.#usage = null
    if (usage !== null) this.#emit({ type: 'usage', ...usage })
  }

  /** 回合的 result：判错看 is_error（不看 subtype），配上这一回合最后一条带 error 的 assistant。 @param {ClaudeMessage} message */
  #onResult(message) {
    const failure = classifyResult({ result: message, assistant: this.#errorAssistant })
    this.#errorAssistant = null
    if (failure !== null) return this.#fail(failure)
    this.#emitUsage()
    this.#inTurn = false
    return this.#emit({ type: 'turn-end', reason: 'stop' })
  }

  /** 失败：交 failure（DSH 码），再 dead、关掉。 @param {ClaudeFailure} failure */
  #fail(failure) {
    if (this.#closed) return
    this.#emit({ type: 'failure', ...failure })
    this.#die(failure.message)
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
    this.#removal = this.#removeFiles()
  }

  /** 关掉之后：等 CLI 子进程退出（有时限，它可能还在往转写里写），再删这个会话的 <uuid>.jsonl 与 <uuid>/。从不抛。 */
  async #removeFiles() {
    const files = this.#files
    if (files === null) return
    await this.#childGone()
    if (files.sessionId === null) return
    try {
      await removeSession({ configDir: files.configDir, instanceId: files.instanceId, sessionId: files.sessionId })
    } catch {
      // 删不掉的留在本实例的目录里：本实例退出之后，别的实例按陈旧目录清掉（claude-files.js 的 sweepStale）。
    }
  }

  /** CLI 子进程退出了（或从没起过）；最多等 EXIT_WAIT_MS。 @returns {Promise<void>} */
  #childGone() {
    const child = this.#child
    if (child === null || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        child.off('exit', done)
        resolve()
      }
      const timer = setTimeout(done, EXIT_WAIT_MS)
      timer.unref?.()
      child.once('exit', done)
    })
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
    // 这一回合还留着没交的、已交给 DSH 还没答完的调用：CLI 在中断之后才派发过来的 tools/call 当场以错误答掉，不等到会话关掉。
    for (const id of [...this.#heldCalls.map((call) => call.id), ...this.#cutCalls, ...this.#awaiting, ...this.#answers.keys()]) this.#dropped.set(id, INTERRUPTED_CALL)
    this.#blocks.clear()
    this.#samplingCalls = []
    this.#heldCalls = []
    this.#cutCalls = []
    this.#sampling = false
    this.#errorAssistant = null
    this.#usage = null
    this.#settleCalls(INTERRUPTED_CALL)
    this.#emit({ type: 'turn-end', reason: 'interrupted' })
    try {
      await /** @type {ClaudeQuery} */ (this.#query).interrupt()
    } catch (error) {
      this.#die('中断失败：' + messageOf(error))
    }
  }

  /** 关掉；等到这个会话的种子与转写删完（或删不了）才落定。 */
  close = async () => {
    this.#shutdown()
    await this.#removal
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
 *   stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached?: boolean }) => ClaudeSpawnedProcess} ClaudeSpawn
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
 *   initTimeoutMs?: number,
 *   orphanGuard?: OrphanGuard | null,
 * }} ClaudeDriverOptions
 *   loadSdk：bridge/drivers/claude-sdk-load.js 的 loadClaudeSdk（插件入口交进来；测试交假的）；resolveToken：长期 token 账号的令牌现取（号池的）；
 *   instanceId：插件实例 id（每次插件加载新生成）；runtimeCwd：CLI 的工作目录（G23 的 runtime-cwd/）；suspendMs：挂起回收时限；
 *   parentEnv：白名单从它取（缺省 process.env）；initTimeoutMs：等 initializationResult() 的时限（缺省 DEFAULT_INIT_TIMEOUT_MS）；
 *   orphanGuard：孤儿防护（bridge/orphan-guard.js 的 createOrphanGuard，插件入口交进来；缺省没有，C1）。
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

/** DSH 按停了。 @param {AbortSignal} signal */
const abortedError = (signal) => new BridgeError('请求已取消', 'ABORTED', { cause: signal.reason })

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
    const initTimeoutMs = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS
    if (!Number.isInteger(initTimeoutMs) || initTimeoutMs <= 0) throw new RangeError('initTimeoutMs 要是正整数')
    this.#loadSdk = options.loadSdk
    this.#options = {
      resolveToken: options.resolveToken, instanceId: options.instanceId, runtimeCwd: options.runtimeCwd, suspendMs,
      parentEnv: options.parentEnv ?? process.env, spawn: options.spawn ?? defaultSpawn, initTimeoutMs, orphanGuard: options.orphanGuard ?? null,
    }
  }

  /**
   * 起一个原生会话：全新（种子空）、种入后推 prompt、或 C-resume（种子以工具结果结尾、一条都不推）。C-resume 没核过清单（G33）时
   * 那一个已经关掉，这一次改走「种入到结果为止、再推续跑话」，交回的是退路上的会话。
   * @param {OpenSpec} spec
   */
  open = async (spec) => {
    const resume = 'resumeAtResults' in spec.start
    if (resume && spec.seed.at(-1)?.kind !== 'tool-result') throw new BridgeError('续跑（C-resume）要种子以工具结果结尾', DSH_CODES.UNKNOWN)
    const sdk = await (this.#sdk ??= loadChecked(this.#loadSdk))
    if (!('prompt' in spec.start)) {
      const session = await this.#launch(sdk, spec, null)
      if (session !== null) return session
      // G33 的退路：新 uuid 再种一次，推续跑话作 user（模型多看到一句续跑话与 NRR，D3 接受的一类）。
      return /** @type {ClaudeSession} */ (await this.#launch(sdk, spec, [{ type: 'text', text: RESUME_PROMPT }], 'c-resume-fallback'))
    }
    return /** @type {ClaudeSession} */ (await this.#launch(sdk, spec, spec.start.prompt))
  }

  /** 载入并自查 SDK（成败都记住，插件重载才重来）：载不到、自查不过以 NO_ADAPTER 拒绝（G24）。 */
  ready = async () => {
    await (this.#sdk ??= loadChecked(this.#loadSdk))
  }

  /**
   * 一次性调用（MB §2.6）：起一个临时的 query()，推一条 user（spec.prompt），交回原生会话；回合收尾后由调用方关掉。选项见 claudeOneShotOptions。
   * @param {OneShotSpec} spec
   */
  oneShot = async (spec) => {
    const sdk = await (this.#sdk ??= loadChecked(this.#loadSdk))
    const { account } = spec
    const { instanceId, runtimeCwd } = this.#options
    const session = new ClaudeSession(toolNameTable([]), this.#options.spawn, { configDir: account.configDir, instanceId, sessionId: null }, 'one-shot', this.#options.orphanGuard)
    /** @type {string | undefined} */
    let token
    if (account.auth === 'token') {
      token = await this.#options.resolveToken(account.accountId)
      if (typeof token !== 'string' || token === '') throw new BridgeError('取不到这个账号的长期 token', DSH_CODES.MISSING_CREDENTIAL)
    }
    try {
      const env = claudeEnv({ parentEnv: this.#options.parentEnv, configDir: account.configDir, instanceId, token })
      if (spec.maxTokens !== undefined && Number.isSafeInteger(spec.maxTokens) && spec.maxTokens > 0) env[MAX_OUTPUT_ENV] = String(spec.maxTokens)
      const options = claudeOneShotOptions({ spec, env, cwd: runtimeCwd, canUseTool: session.canUseTool, spawnClaudeCodeProcess: session.spawnClaudeCodeProcess })
      assertOneShotOptions(options)
      await session.start(sdk.query, options, [{ type: 'text', text: spec.prompt }], { auth: account.auth, initTimeoutMs: this.#options.initTimeoutMs, signal: spec.signal })
    } catch (error) {
      await session.close()
      throw redacted(error, token)
    }
    return session
  }

  /**
   * 起一个 query()：种子不空就写种子、带 resume；prompt 是 null 的是 C-resume。C-resume 没核过清单就关掉、交回 null。
   * @param {ClaudeSdk} sdk @param {OpenSpec} spec @param {Item[] | null} prompt @param {StartKind} [kind]
   * @returns {Promise<ClaudeSession | null>}
   */
  async #launch(sdk, spec, prompt, kind) {
    const names = toolNameTable(spec.tools.map((tool) => tool.name), { maxLength: MAX_NATIVE_NAME_LENGTH })
    const { account } = spec
    const { instanceId, runtimeCwd } = this.#options
    // 每次种入一个新 uuid（G17：种子文件名每次新的，旧的不续用）。
    const sessionId = spec.seed.length > 0 ? randomUUID() : null
    const startKind = kind ?? (sessionId === null ? 'fresh' : prompt === null ? 'c-resume' : 'seeded')
    const session = new ClaudeSession(names, this.#options.spawn, { configDir: account.configDir, instanceId, sessionId }, startKind, this.#options.orphanGuard)
    const mcpServer = createDshMcpServer(sdk.mcp, {
      tools: spec.tools.map((tool) => ({ ...tool, name: names.toNative(tool.name) })),
      onCall: session.onCall,
      onBadCall: session.onBadCall,
      timeoutMs: this.#options.suspendMs + MCP_TIMEOUT_MARGIN_MS,
    })
    /** @type {string | undefined} */
    let token
    if (account.auth === 'token') {
      token = await this.#options.resolveToken(account.accountId)
      if (typeof token !== 'string' || token === '') throw new BridgeError('取不到这个账号的长期 token', DSH_CODES.MISSING_CREDENTIAL)
    }
    // 这里不建闭包：令牌只是这个函数的局部变量，交进环境对象、经选项交给 SDK 之后就不再有人引用它。
    try {
      if (sessionId !== null) await this.#writeSeed(sdk, spec, sessionId)
      const options = claudeQueryOptions({
        spec,
        env: claudeEnv({ parentEnv: this.#options.parentEnv, configDir: account.configDir, instanceId, token, resumeInterrupted: prompt === null }),
        cwd: runtimeCwd,
        mcpServer,
        canUseTool: session.canUseTool,
        spawnClaudeCodeProcess: session.spawnClaudeCodeProcess,
        resume: sessionId ?? undefined,
      })
      assertProductOptions(options)
      const started = await session.start(sdk.query, options, prompt, { auth: account.auth, initTimeoutMs: this.#options.initTimeoutMs, signal: spec.signal })
      if (started === 'not-parked') {
        await session.close()
        return null
      }
    } catch (error) {
      await session.close()
      throw redacted(error, token)
    }
    return session
  }

  /**
   * 种子照 CLI 的行格式写进本实例的目录（写之前建目录）。version 是加载自查的 claudeCodeVersion；model 记这次请求的模型；
   * 工具名照这次表的规整法换成原生名（种子里可以有这次表里已经没有的工具）。
   * @param {ClaudeSdk} sdk @param {OpenSpec} spec @param {string} sessionId
   */
  async #writeSeed(sdk, spec, sessionId) {
    const rows = seedRows(spec.seed, {
      sessionId, cwd: this.#options.runtimeCwd, version: sdk.claudeCodeVersion, model: spec.model,
      toolName: (name) => NATIVE_TOOL_PREFIX + nativeToolName(name, { maxLength: MAX_NATIVE_NAME_LENGTH }),
    })
    try {
      await writeSeed({ configDir: spec.account.configDir, instanceId: this.#options.instanceId, sessionId, text: seedFileText(rows) })
    } catch (error) {
      throw new BridgeError('写不了种子文件（' + reasonOf(error) + '）', DSH_CODES.UNKNOWN, { cause: error })
    }
  }
}
