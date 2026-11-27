// providers/chatgpt/wire：ChatGPT 常规登录（Codex 客户端的 OAuth client，直连订阅后端）的推理线上格式。
//
// 依据 docs/reference/chatgpt-native-wire.md 第 4、6 节（与第 3 节共用的部分照第 3 节）：
//   - 请求：POST {base}/codex/responses，只走 HTTP SSE；无状态、store:false、每步带全部历史；系统文字进 input 开头的 developer 消息，
//     不用顶层 instructions；lite 模型的工具放开头的 additional_tools；originator 与 User-Agent 写本插件自己的名字；
//     version 头是 Codex CLI 的版本号（调用方每次请求时给出当时生效的那个，见 codex-version.js）；
//   - 请求体 zstd 3 级压缩后发；压缩后 ≥ 900 KiB 不发，直接给 CONTEXT_WINDOW_EXCEEDED（让 DSH 先压缩会话）；
//     开流前收到确切的 400 {"detail":"Bad Request"}、这次用了 zstd 且未压缩体 > 131,072 字节时，换编码重发一次（后端的已知 bug）；
//   - 错误表照 Codex：用量上限带真实的重置时刻（不截到 120 秒），套餐不含、工作区无权、内容拒绝、模型不存在各给自己的码。
// 只放线上格式：不碰凭据存储、不读配置、不写日志。访问令牌只进 authorization 头，任何错误文字里都不带。
import { readFileSync } from 'node:fs'
import { release as osRelease } from 'node:os'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import {
  ResponsesWireError, headerValue, isContextOverflow, isHtml, isObject, nonEmptyString, parseErrorBody, redact,
  requestIdOf, retryAfterHeaderMs, tryAgainInMs, userText, RETRY_AFTER_CAP_MS,
} from '../responses/errors.js'
import { functionTools, translateMessages } from '../responses/input.js'
import { REPLAY_STATE_VERSION } from '../responses/translate.js'
import { streamResponse as coreStreamResponse, streamTurn as coreStreamTurn } from '../responses/turn.js'
import { boundedFetch } from '../responses/http.js'

export const DEFAULT_BASE_URL = 'https://chatgpt.com/backend-api'
export const RESPONSES_PATH = '/codex/responses'
/** 本插件自己的名字（OpenCode、OpenClaw、Pi、Cline 都写自己的名字）；登录授权地址里的 originator 也用它。 */
export const ORIGINATOR = 'forge_subscription'
/** Codex 的缺省：帧与帧之间 300 秒没有任何事件就算卡死。 */
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000
export const ZSTD_LEVEL = 3
/** zstd 400 之后、未压缩体太大不能不压缩时，换这个级别重发（换了块的切法）。 */
export const RESEND_ZSTD_LEVEL = 1
/** 压缩后的体积上限：后端约 1 MiB 截断（开流前 503），留出余量。也是 zstd 400 之后「能不能不压缩重发」的界线。 */
export const MAX_COMPRESSED_BYTES = 900 * 1024
/** zstd 400 只在未压缩的 JSON 超过这么多字节时出现（第一个压缩块恰好解出 128 KiB）。 */
export const ZSTD_BLOCK_BOUNDARY_BYTES = 131_072
/** replayState 里的线路名：常规登录。 */
export const REPLAY_WIRE = 'codex'
/** 会话头与 prompt_cache_key 的长度上限（超了会 400）。 */
export const SESSION_HEADER_LIMIT = 64
/** 用量上限的重置时刻最多照办这么远（与选号冷却的上限一致）。 */
export const QUOTA_RESET_CAP_MS = 8 * 24 * 60 * 60_000

const TOKEN_SHAPE = /^[\x21-\x7e]+$/
const ACCOUNT_ID_SHAPE = /^[\x21-\x7e]{1,200}$/
const VERSION_SHAPE = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/
const PLAN_SHAPE = /^[a-z0-9_]{1,40}$/i
const zstdCompress = promisify(zlib.zstdCompress)

/** 本插件的版本（User-Agent 用）：读不出就写 0.0.0，不编别的。 */
export const PLUGIN_VERSION = (() => {
  try {
    const version = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version
    return typeof version === 'string' && /^[0-9A-Za-z.+-]{1,40}$/.test(version) ? version : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

/**
 * version 头与 /codex/models 的 client_version 的内置底线：一个真实发布过的 Codex CLI 版本号。后端拿这个数和每个模型的最低客户端版本比，
 * 太旧就少列模型（OpenClaw 记过 0.164.0 看不到 GPT-6.2；实测发 0.1.0 时目录是空的）。
 * 它是底线不是上限：插件在后台查 Codex 的最新正式版，查到更高的就用更高的（codex-version.js）；配置项 codexClientVersion 写了就用配置的。
 * 发布本插件时把它抬到当时 Codex 的最新正式版。
 */
export const CODEX_BASELINE_VERSION = '0.172.0'

/**
 * @typedef {import('../responses/errors.js').WireFailure} WireFailure
 * @typedef {import('../responses/input.js').Block} Block
 * @typedef {import('../responses/input.js').DshMessage} DshMessage
 * @typedef {import('../responses/input.js').DshTool} DshTool
 * @typedef {import('../responses/input.js').ResolvedImage} ResolvedImage
 * @typedef {import('../responses/turn.js').CleanupReporter} CleanupReporter
 * @typedef {{ model?: string, reasoningEffort?: string, messages: readonly DshMessage[], system?: string, tools?: readonly DshTool[],
 *   temperature?: number, maxTokens?: number, topP?: number, stop?: readonly string[], sessionId?: string }} DshGenerateOptions
 * @typedef {{ url: string, headers: Record<string, string>, body: string, model: string, replay: { wire: string, accountKey?: string } }} ChatgptRequest
 *   buildRequest 的结果：body 是未压缩的 JSON（压缩在 streamTurn 里做）；model 是线上模型名；replay 是写进 replayState 的标记
 * @typedef {{ accessToken: string, accountId: string }} ChatgptAuth  一次请求要的两样：访问令牌与 chatgpt-account-id
 * @typedef {{ get(options?: { signal?: AbortSignal }): Promise<ChatgptAuth>, refresh(staleAccessToken: string, options?: { signal?: AbortSignal }): Promise<ChatgptAuth> }} AuthSource
 *   目录与额度读取向令牌管理要凭据的口子：get 给当前能用的，refresh 在 401 之后强制换一份（staleAccessToken 是被拒的那一份）
 */

// ── 失败 ────────────────────────────────────────────────────────────────────

/** ChatGPT 线路抛出的唯一错误类型（Responses 核心经方言造的错误也是它）。 */
export class ChatgptWireError extends ResponsesWireError {}

/** @param {unknown} raw */
const lower = (raw) => (typeof raw === 'string' ? raw.toLowerCase() : typeof raw === 'number' ? String(raw) : '')

/** @param {unknown} value */
const finiteNumber = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(value) ? Number(value) : undefined)

/**
 * 一段时长的说法：约 N 分钟 / 约 H 小时 M 分钟 / 约 D 天 H 小时。
 * @param {number} ms
 */
export function durationText(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000))
  if (minutes < 60) return `约 ${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `约 ${hours} 小时${minutes % 60 === 0 ? '' : ` ${minutes % 60} 分钟`}`
  const days = Math.floor(hours / 24)
  return `约 ${days} 天${hours % 24 === 0 ? '' : ` ${hours % 24} 小时`}`
}

/** 窗口时长（分钟）的说法。@param {number} minutes */
function windowText(minutes) {
  if (minutes === 300) return '5 小时'
  if (minutes === 7 * 24 * 60) return '一周'
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)} 天`
  if (minutes % 60 === 0) return `${minutes / 60} 小时`
  return `${minutes} 分钟`
}

/**
 * 429 usage_limit_reached 的说明与等待时间：带套餐、窗口与真实的重置时刻（Codex 与 OpenClaw 都这样给用户看）。
 * 没有重置时刻就照实说没有，不估。
 * @param {Record<string, any>} fields 错误对象
 * @param {number} now
 * @returns {{ message: string, retryAfterMs?: number }}
 */
function usageLimit(fields, now) {
  const plan = typeof fields.plan_type === 'string' && PLAN_SHAPE.test(fields.plan_type) ? fields.plan_type : undefined
  const minutes = finiteNumber(fields.limit_window_minutes)
  const resets = finiteNumber(fields.resets_at)
  const notes = [plan === undefined ? '' : `${plan} 套餐`, minutes !== undefined && minutes > 0 ? `${windowText(Math.round(minutes))}窗口` : ''].filter(part => part !== '')
  let message = 'ChatGPT 的用量已到上限' + (notes.length === 0 ? '' : `（${notes.join('，')}）`)
  if (resets === undefined || resets <= 0) return { message: message + '，服务端没有说何时重置' }
  const at = resets < 1e11 ? resets * 1000 : resets
  const wait = at - now
  if (wait <= 0) return { message: message + `，重置时刻（${new Date(at).toISOString()}）已过，可以再试` }
  message += `，${durationText(wait)}后重置（${new Date(at).toISOString()}）`
  return { message, retryAfterMs: Math.min(Math.max(wait, 1000), QUOTA_RESET_CAP_MS) }
}

/**
 * 认得的错误码（不看状态码；Codex 的 parse_terminal_provider_error 与 api_bridge 的几条）→ DSH 码与说明。
 * 认不出返回 undefined。
 * @param {{ code: string, type: string, message: string, fields: Record<string, any> }} error
 * @param {number} now
 * @returns {{ code: string, message: string, retryAfterMs?: number } | undefined}
 */
function knownError(error, now) {
  const code = lower(error.code)
  const type = lower(error.type)
  const is = (/** @type {string[]} */ ...names) => names.includes(code) || names.includes(type)
  if (is('usage_limit_reached')) {
    const limit = usageLimit(error.fields, now)
    return { code: 'ACCOUNT_QUOTA', message: limit.message, ...(limit.retryAfterMs === undefined ? {} : { retryAfterMs: limit.retryAfterMs }) }
  }
  if (is('usage_not_included')) return { code: 'PLAN_NOT_ELIGIBLE', message: '这个 ChatGPT 套餐不包含 Codex 用量' }
  if (is('insufficient_quota', 'credit_balance_exhausted', 'organization_usage_limit_exceeded')) return { code: 'ACCOUNT_QUOTA', message: 'ChatGPT 的额度或点数已用完' }
  if (is('context_length_exceeded')) return { code: 'CONTEXT_WINDOW_EXCEEDED', message: '请求超出了模型的上下文窗口' }
  if (is('invalid_prompt', 'content_policy_violation', 'cyber_policy', 'bio_policy', 'misalignment_policy_violation', 'content_filter')) {
    return { code: 'CONTENT_REFUSED', message: 'ChatGPT 拒绝了这次请求的内容' }
  }
  if (is('model_not_found')) return { code: 'UNKNOWN_MODEL', message: 'ChatGPT 没有这个模型，或这个账号不能用它' }
  if (is('rate_limit_exceeded', 'slow_down')) {
    const after = tryAgainInMs(error.message)
    return { code: 'RATE_LIMIT', message: 'ChatGPT 限流', ...(after === undefined ? {} : { retryAfterMs: after }) }
  }
  if (is('server_is_overloaded', 'policy_capacity_unavailable', 'subscription_sharing_usage_unavailable', 'subscription_sharing_user_unavailable')) {
    return { code: 'SERVER', message: 'ChatGPT 服务端繁忙' }
  }
  return undefined
}

/**
 * 这个响应体是不是后端那个确切的 zstd 400：{"detail":"Bad Request"}，别无他物。
 * @param {string} text
 */
export function isZstdBadRequest(text) {
  try {
    const value = JSON.parse(text)
    return isObject(value) && Object.keys(value).length === 1 && value.detail === 'Bad Request'
  } catch {
    return false
  }
}

/**
 * 非 2xx 的 HTTP 响应 → DSH 失败（常规登录的错误表，chatgpt-native-wire.md 第 3.5、4.5 节）。
 * 401 只会出现在流开始之前，由适配器刷新一次再重发；403 不触发刷新。
 * @param {number} status
 * @param {any} headers Headers 或普通对象
 * @param {string} bodyText 已按上限截过的响应体
 * @param {readonly string[]} [secrets] 这次请求带的令牌：服务端若在错误里回显，先抹掉再截短
 * @param {{ now?: number, sentBytes?: unknown, limitBytes?: unknown }} [context] now 算重置等待；sentBytes / limitBytes 判断 503 是不是体积截断
 * @returns {WireFailure}
 */
export function mapHttpError(status, headers, bodyText, secrets = [], context = {}) {
  const now = typeof context.now === 'number' ? context.now : Date.now()
  const text = redact(typeof bodyText === 'string' ? bodyText : '', secrets)
  const body = parseErrorBody(text)
  const server = userText(body.message)
  const suffix = server === '' ? '' : '：' + server
  const requestId = requestIdOf(headers)
  const veto = headerValue(headers, 'x-should-retry')?.trim().toLowerCase() === 'false'
  /** @type {(code: string, message: string, retryAfterMs?: number) => WireFailure} */
  const failure = (code, message, retryAfterMs) => ({
    message,
    code,
    status,
    ...(retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs }),
    ...(requestId === undefined ? {} : { requestId }),
  })

  if (status === 401) return failure('AUTH', `ChatGPT 不认这份登录凭据（HTTP 401）${suffix}`)
  const known = knownError(body, now)
  if (known !== undefined) {
    // 限流的等待：先看 Retry-After，再看说明里的「try again in」；用量上限用真实的重置时刻（不截到 120 秒）。
    const after = known.code === 'RATE_LIMIT' || known.code === 'SERVER' ? retryAfterHeaderMs(headers) ?? known.retryAfterMs : known.retryAfterMs
    return failure(known.code, `${known.message}（HTTP ${status}）${suffix}`, after)
  }
  if (status === 403) {
    const code = lower(body.code)
    if (code === 'invalid_workspace_selected' || code === 'codex_workspace_access_denied') {
      return failure('HTTP_403', `这个 ChatGPT 工作区不能用 Codex（HTTP 403）${suffix}`)
    }
    if (isHtml(text) || headerValue(headers, 'cf-mitigated') !== undefined) {
      return failure('HTTP_403', 'ChatGPT 拒绝了这次请求（HTTP 403，被 Cloudflare 拦下，多半是地区或网络）')
    }
    return failure('HTTP_403', `ChatGPT 拒绝了这次请求（HTTP 403）${suffix}`)
  }
  if (status === 429) {
    if (veto) return failure('HTTP_429', `ChatGPT 限流，并且要求不要重试（HTTP 429）${suffix}`)
    return failure('RATE_LIMIT', `ChatGPT 限流（HTTP 429）${suffix}`, retryAfterHeaderMs(headers) ?? tryAgainInMs(body.message))
  }
  if (status >= 400 && status < 500) {
    const detail = `${body.code} ${body.type} ${body.message}`
    if (isContextOverflow(detail)) return failure('CONTEXT_WINDOW_EXCEEDED', `请求超出了模型的上下文窗口（HTTP ${status}）${suffix}`)
    // 推理内容是别的账号或模型加密的：不重试，只能换回原模型或开新会话。
    if (status === 400 && /encrypted_content/i.test(detail)) return failure('INVALID_REPLAY_STATE', `会话历史里的推理内容与当前模型或账号不兼容（HTTP 400）${suffix}`)
    if (status === 404 && /\bmodel\b/i.test(detail)) return failure('UNKNOWN_MODEL', `ChatGPT 没有这个模型（HTTP 404）${suffix}`)
    // 官方的 zstd 上限：让 DSH 的压缩接手，而不是一条死路。
    if (status === 413) return failure('CONTEXT_WINDOW_EXCEEDED', `请求体超过了 ChatGPT 的上限（HTTP 413）${suffix}`)
    return failure(`HTTP_${status}`, `ChatGPT 返回 HTTP ${status}${suffix}`)
  }
  if (status >= 500 && status <= 599) {
    const sent = finiteNumber(context.sentBytes)
    const limit = finiteNumber(context.limitBytes) ?? MAX_COMPRESSED_BYTES
    if (status === 503 && sent !== undefined && sent >= limit && /upstream connect error or disconnect\/reset before headers/i.test(text)) {
      return failure('CONTEXT_WINDOW_EXCEEDED', `请求体约 ${Math.round(sent / 1024)} KiB，被 ChatGPT 的前端截断（HTTP 503）`)
    }
    // 525/526 是 TLS 握手失败，重试没有意义。
    if (status === 525 || status === 526 || veto) return failure(`HTTP_${status}`, `ChatGPT 服务端错误（HTTP ${status}）${suffix}`)
    return failure('SERVER', `ChatGPT 服务端错误（HTTP ${status}）${suffix}`, retryAfterHeaderMs(headers))
  }
  return failure(`HTTP_${status}`, `ChatGPT 返回了意外的状态（HTTP ${status}）${suffix}`)
}

/**
 * 流里的错误（error 事件、response.failed 的 response.error、没有 type 的错误信封、200 的 JSON 错误体）→ DSH 失败。
 * 流里没有登录信号，所以这里不会给出 AUTH；认不出的码按可重试的 SERVER（Codex 也是可重试）。
 * @param {unknown} payload
 * @param {readonly string[]} [secrets]
 * @param {{ now?: number }} [context]
 * @returns {WireFailure}
 */
export function mapStreamError(payload, secrets = [], context = {}) {
  const now = typeof context.now === 'number' ? context.now : Date.now()
  const record = streamErrorRecord(payload)
  const rawMessage = redact(typeof record.message === 'string' ? record.message : isObject(payload) && typeof payload.error === 'string' ? payload.error : '', secrets)
  const code = lower(record.code)
  const message = userText(rawMessage)
  const label = [code, message].filter(part => part !== '').join(': ')
  const suffix = label === '' ? '' : '：' + label
  const known = knownError({ code, type: lower(record.type) === 'error' ? '' : lower(record.type), message: rawMessage, fields: record }, now)
    ?? (isContextOverflow(`${code} ${rawMessage}`) ? { code: 'CONTEXT_WINDOW_EXCEEDED', message: '请求超出了模型的上下文窗口' } : undefined)
  if (known !== undefined) return { code: known.code, message: `${known.message}${suffix}`, ...(known.retryAfterMs === undefined ? {} : { providerRetryAfterMs: known.retryAfterMs }) }
  if (/encrypted_content/i.test(rawMessage)) return { code: 'INVALID_REPLAY_STATE', message: `会话历史里的推理内容与当前模型或账号不兼容${suffix}` }
  return { code: 'SERVER', message: `ChatGPT 在生成途中报错${suffix}` }
}

/** @param {unknown} payload @returns {Record<string, any>} */
function streamErrorRecord(payload) {
  if (!isObject(payload)) return {}
  if (isObject(payload.error)) return payload.error
  if (isObject(payload.response) && isObject(payload.response.error)) return payload.response.error
  return payload
}

/**
 * error 事件：认得的码才算失败；认不出的照 Codex 当作通知（返回 undefined，流继续，断掉时它的说明写进 STREAM_CLOSED）。
 * @param {unknown} payload @param {readonly string[]} [secrets] @param {{ now?: number }} [context]
 * @returns {WireFailure | undefined}
 */
export function errorEvent(payload, secrets = [], context = {}) {
  const record = streamErrorRecord(payload)
  const message = typeof record.message === 'string' ? record.message : ''
  const recognized = knownError({ code: lower(record.code), type: lower(record.type) === 'error' ? '' : lower(record.type), message, fields: record }, Date.now()) !== undefined
    || isContextOverflow(`${lower(record.code)} ${message}`)
  return recognized ? mapStreamError(payload, secrets, context) : undefined
}

/** Responses 核心用的方言：ChatGPT 的错误类、错误表与流的规矩。 */
export const CHATGPT_DIALECT = Object.freeze({
  label: 'ChatGPT',
  Error: ChatgptWireError,
  mapHttpError,
  mapStreamError,
  errorEvent,
  // Codex 的空闲计时：任何一个事件都算活着（推理很久时只有进度事件）。
  liveOnAnyFrame: true,
  warningCode: 'FORGE_CHATGPT_CLEANUP',
})

// ── 请求 ────────────────────────────────────────────────────────────────────

/** @param {unknown} value @returns {URL | null} */
function parseUrl(value) {
  try {
    return new URL(String(value))
  } catch {
    return null
  }
}

/** @param {URL} url */
const isLoopbackHost = (url) => url.hostname === '127.0.0.1' || url.hostname.toLowerCase() === 'localhost'

/**
 * 基地址的检查：只认 https://chatgpt.com/…（不带端口、账号、查询与片段）。令牌不会被送到别处。
 * 测试经构造参数另外放行 http 的 127.0.0.1 与 localhost；用户配置（host/config.js 的 chatgptBaseUrl）不放行：
 * 配错一个值就会把 Bearer 令牌与账号 id 明文送给本机那个端口上的随便哪个进程。
 * @param {unknown} value
 * @param {{ allowLoopback?: boolean }} [options] allowLoopback 缺省为真（构造参数、测试）；配置项传 false
 * @returns {string} 去掉末尾斜杠的基地址
 */
export function validateBaseUrl(value, options = {}) {
  const allowLoopback = options.allowLoopback !== false
  const url = parseUrl(value)
  if (url === null) throw new ChatgptWireError('ChatGPT 的 baseUrl 不是合法地址', 'INVALID_CONFIG')
  const extras = url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== ''
  const allowed = (url.protocol === 'https:' && url.hostname.toLowerCase() === 'chatgpt.com' && url.port === '') || (allowLoopback && url.protocol === 'http:' && isLoopbackHost(url))
  if (!allowed || extras) {
    throw new ChatgptWireError(allowLoopback ? 'ChatGPT 的 baseUrl 只能是 https://chatgpt.com/…（测试时可用 http://127.0.0.1 或 http://localhost）' : 'ChatGPT 的 baseUrl 只能是 https://chatgpt.com/…', 'INVALID_CONFIG')
  }
  return url.href.replace(/\/+$/, '')
}

/**
 * Codex 客户端版本（version 头与 /models 的 client_version）：必须是真实发布过的版本号的样子（x.y.z）。
 * @param {unknown} value
 */
export function validateClientVersion(value) {
  if (typeof value !== 'string' || !VERSION_SHAPE.test(value)) {
    throw new ChatgptWireError('Codex 客户端版本必须是真实发布过的版本号（形如 0.172.0）', 'INVALID_CONFIG')
  }
  return value
}

/**
 * User-Agent：照 Codex 的格式 <originator>/<版本> (<os> <os 版本>; <架构>)，但写本插件自己的名字与版本。
 * @param {string} [platform] @param {string} [release] @param {string} [arch] 测试用
 */
export function userAgent(platform = process.platform, release = osRelease(), arch = process.arch) {
  const os = platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : platform
  const cpu = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? (platform === 'darwin' ? 'arm64' : 'aarch64') : arch === 'ia32' ? 'x86' : arch
  const version = typeof release === 'string' && /^[\x21-\x7e]{1,64}$/.test(release) ? release : 'unknown'
  return `${ORIGINATOR}/${PLUGIN_VERSION} (${os} ${version}; ${cpu})`
}

/**
 * 会话头与 prompt_cache_key 的值：DSH 的 sessionId 截到 64 个字符；有头里不能放的字符就不发。
 * @param {unknown} sessionId
 */
export function sessionValue(sessionId) {
  const raw = nonEmptyString(sessionId)
  if (raw === undefined) return undefined
  const cut = raw.slice(0, SESSION_HEADER_LIMIT)
  return /^[\x21-\x7e]+$/.test(cut) ? cut : undefined
}

/**
 * 带令牌的请求都要的身份头（推理、目录、额度共用）。令牌与账号 id 形状不对就报 MISSING_CREDENTIAL，消息里不带值。
 * clientVersion 是这次请求发的 Codex 版本（调用方在发请求时取当时生效的那个）；不给就用内置底线。
 * @param {{ accessToken: unknown, accountId: unknown, clientVersion?: string, accept?: string, platform?: string, release?: string, arch?: string }} input
 * @returns {Record<string, string>}
 */
export function chatgptHeaders(input) {
  const token = input.accessToken
  if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) throw new ChatgptWireError('缺少可用的 ChatGPT 访问令牌', 'MISSING_CREDENTIAL')
  const accountId = input.accountId
  if (typeof accountId !== 'string' || !ACCOUNT_ID_SHAPE.test(accountId)) throw new ChatgptWireError('缺少 ChatGPT 账号 id（chatgpt-account-id），需要重新登录', 'MISSING_CREDENTIAL')
  return {
    accept: input.accept ?? 'application/json',
    authorization: 'Bearer ' + token,
    'chatgpt-account-id': accountId,
    originator: ORIGINATOR,
    'user-agent': userAgent(input.platform, input.release, input.arch),
    version: validateClientVersion(input.clientVersion ?? CODEX_BASELINE_VERSION),
  }
}

/**
 * 读目录里的一行（catalog.js 的 ChatgptModelRow；只有 id 的也认）。
 * @param {unknown} row
 */
function readModelRow(row) {
  if (!isObject(row) || nonEmptyString(row.id) === undefined) throw new ChatgptWireError('ChatGPT 模型行缺少 id', 'INVALID_CONFIG')
  /** @type {string[]} */
  const efforts = []
  const raw = Array.isArray(row.reasoningEfforts) ? row.reasoningEfforts : []
  for (const entry of raw) {
    const value = typeof entry === 'string' ? entry : isObject(entry) ? nonEmptyString(entry.value) : undefined
    if (value !== undefined) efforts.push(value)
  }
  return {
    id: /** @type {string} */ (row.id),
    model: nonEmptyString(row.model) ?? /** @type {string} */ (row.id),
    efforts,
    defaultEffort: nonEmptyString(row.defaultReasoningEffort),
    // 目录行没写就按 Codex 的缺省：不是 lite（用顶层 tools）。
    lite: row.lite === true,
    summaries: row.reasoningSummaries !== false,
  }
}

/**
 * 组一次 POST {base}/codex/responses（未压缩；压缩、体积预检与重发都在 streamTurn）。
 * 头：Authorization、chatgpt-account-id、originator 与 User-Agent（本插件的名字）、version、accept、content-type、
 * session-id / thread-id / x-client-request-id（DSH 的 sessionId，≤64）。不发 OpenAI-Beta 与 Codex 的内部头。
 * 体：model、input（[additional_tools]、developer(系统)、历史）、lite 以外的顶层 tools、tool_choice、parallel_tool_calls、reasoning、
 * store:false、stream:true、include 加密推理、prompt_cache_key。静默丢掉 maxTokens、temperature、topP；stop 报 UNSUPPORTED_OPTION。
 * @param {object} input
 * @param {string} input.accessToken
 * @param {string} input.accountId id_token 里的 chatgpt_account_id
 * @param {string} [input.accountKey] 本插件的账号键：写进 replayState，加密推理只回放给同一个账号
 * @param {unknown} input.model 目录里的一行
 * @param {DshGenerateOptions} input.options DSH 的 GenerateOptions
 * @param {string} [input.baseUrl] 缺省 DEFAULT_BASE_URL
 * @param {string} [input.clientVersion] 这次请求发的 Codex 版本（调用方取当时生效的那个）；缺省 CODEX_BASELINE_VERSION
 * @param {(block: Block) => ResolvedImage | undefined} [input.resolveImage] 把 DSH 图片块换成地址；不给就不能发图片
 * @param {string} [input.platform] 测试用
 * @param {string} [input.release] 测试用
 * @param {string} [input.arch] 测试用
 * @returns {ChatgptRequest}
 */
export function buildRequest(input) {
  const row = readModelRow(input.model)
  const options = input.options
  if (!isObject(options) || !Array.isArray(options.messages)) throw new ChatgptWireError('ChatGPT 请求缺少 messages', 'INVALID_REQUEST')
  const base = validateBaseUrl(input.baseUrl ?? DEFAULT_BASE_URL)
  if (Array.isArray(options.stop) && options.stop.length > 0) throw new ChatgptWireError('ChatGPT 的 Responses 接口没有停止序列', 'UNSUPPORTED_OPTION')
  const identity = chatgptHeaders({ ...input, accept: 'text/event-stream' })

  // 与 DSH resolveCallConfig 同一规则：目录没列档位就不能指定档位，列了就只能用列出的。
  const requested = nonEmptyString(options.reasoningEffort)
  if (row.efforts.length === 0 && requested !== undefined) {
    throw new ChatgptWireError(`模型 ${row.id} 不支持推理档位 ${requested}`, 'UNSUPPORTED_REASONING_EFFORT')
  }
  const effort = requested ?? row.defaultEffort
  if (effort !== undefined && row.efforts.length > 0 && !row.efforts.includes(effort)) {
    throw new ChatgptWireError(`模型 ${row.id} 不支持推理档位 ${effort}`, 'UNSUPPORTED_REASONING_EFFORT')
  }
  const session = sessionValue(options.sessionId)
  const accountKey = nonEmptyString(input.accountKey)
  const tools = functionTools(options.tools)
  const items = translateMessages(options.messages, {
    label: 'ChatGPT',
    makeError: (message, code) => new ChatgptWireError(message, code),
    model: row.model,
    replay: { version: REPLAY_STATE_VERSION, wire: REPLAY_WIRE, ...(accountKey === undefined ? {} : { accountKey }) },
    itemIds: 'keep',
    ...(typeof options.system === 'string' ? { oneShotSystem: options.system } : {}),
    ...(input.resolveImage === undefined ? {} : { resolveImage: input.resolveImage }),
  })
  // lite 模型：全部函数工具放进开头唯一的 additional_tools 条目，不发顶层 tools（Codex 与 OpenCode 的做法）。
  if (row.lite && tools.length > 0) items.unshift({ type: 'additional_tools', role: 'developer', tools })
  const body = {
    model: row.model,
    input: items,
    ...(row.lite || tools.length === 0 ? {} : { tools }),
    tool_choice: 'auto',
    parallel_tool_calls: !row.lite && tools.length > 0,
    reasoning: {
      ...(effort === undefined ? {} : { effort }),
      ...(row.summaries ? { summary: 'auto' } : {}),
      // lite 模型照 Codex 带上 all_turns；非 lite 用 API 的缺省。
      ...(row.lite ? { context: 'all_turns' } : {}),
    },
    store: false,
    stream: true,
    // 不要这一项，推理就没法带到下一步。
    include: ['reasoning.encrypted_content'],
    ...(session === undefined ? {} : { prompt_cache_key: session }),
  }
  return {
    url: base + RESPONSES_PATH,
    headers: {
      'content-type': 'application/json',
      ...identity,
      ...(session === undefined ? {} : { 'session-id': session, 'thread-id': session, 'x-client-request-id': session }),
    },
    body: JSON.stringify(body),
    model: row.model,
    replay: { wire: REPLAY_WIRE, ...(accountKey === undefined ? {} : { accountKey }) },
  }
}

// ── 发送：压缩、体积预检、zstd 400 的一次重发 ──────────────────────────────

/** @param {number} bytes @param {number} limit */
function tooLarge(bytes, limit) {
  return new ChatgptWireError(`请求体压缩后约 ${Math.ceil(bytes / 1024)} KiB，超过了 ${Math.round(limit / 1024)} KiB 的上限；先压缩会话再重试`, 'CONTEXT_WINDOW_EXCEEDED')
}

/**
 * 常规线的发送策略：第一次 zstd（缺省 3 级）；压缩后 ≥ 上限就不发。第一次收到确切的 zstd 400、且未压缩体 > 131,072 字节时重发一次：
 * 未压缩体 < 上限就不压缩，否则 zstd 1 级。请求体字符串只活到流开始（release）。
 * @param {string} body 未压缩的 JSON
 * @param {{ zstdLevel?: number, maxCompressedBytes?: number }} options
 * @returns {import('../responses/turn.js').SendPolicy}
 */
export function zstdPolicy(body, options = {}) {
  /** @type {string | undefined} */
  let text = body
  const level = options.zstdLevel ?? ZSTD_LEVEL
  const limit = options.maxCompressedBytes ?? MAX_COMPRESSED_BYTES
  return {
    async prepare(attempt) {
      if (text === undefined) throw new ChatgptWireError('请求体已经放掉了，不能再发', 'UNKNOWN')
      const uncompressedBytes = Buffer.byteLength(text)
      if (attempt > 1 && uncompressedBytes < limit) {
        return { body: text, info: { attempt, encoding: 'identity', uncompressedBytes, sentBytes: uncompressedBytes, limitBytes: limit } }
      }
      const used = attempt > 1 ? RESEND_ZSTD_LEVEL : level
      const compressed = await zstdCompress(text, { params: { [zlib.constants.ZSTD_c_compressionLevel]: used } })
      if (compressed.length >= limit) throw tooLarge(compressed.length, limit)
      return {
        body: compressed,
        headers: { 'content-encoding': 'zstd' },
        info: { attempt, encoding: 'zstd', level: used, uncompressedBytes, sentBytes: compressed.length, limitBytes: limit },
      }
    },
    resend(status, bodyText, info) {
      return status === 400 && info?.attempt === 1 && info.encoding === 'zstd'
        && Number(info.uncompressedBytes) > ZSTD_BLOCK_BOUNDARY_BYTES && isZstdBadRequest(bodyText)
    },
    release() {
      text = undefined
    },
  }
}

/**
 * 发出一次常规线的推理请求并逐块交出 DSH 块（一次请求从发出到收尾，见 providers/responses/turn.js 的 streamTurn）。
 * request.body 只在发出前用：调用方不要另外留着整份 request。
 * @param {object} input
 * @param {ChatgptRequest} input.request buildRequest 的结果
 * @param {typeof globalThis.fetch} [input.fetch]
 * @param {AbortSignal} [input.signal]
 * @param {number} [input.idleTimeoutMs] 缺省 300 秒
 * @param {number} [input.maxFrameBytes]
 * @param {number} [input.maxErrorBodyBytes]
 * @param {number} [input.errorBodyTimeoutMs]
 * @param {number} [input.zstdLevel] 缺省 3
 * @param {number} [input.maxCompressedBytes] 缺省 900 KiB
 * @param {CleanupReporter} [input.report]
 * @param {(kind: 'aborted' | 'timeout') => void} [input.onHalt]
 * @param {(status: number, headers: Headers) => void} [input.onResponseHeaders] 每次上游响应头到了同步调用（额度读数从这里取，见 quota.js）
 * @param {() => number} [input.now]
 * @returns {AsyncGenerator<any, void, unknown>} DSH StreamChunk
 */
export function streamTurn(input) {
  const { body, ...request } = input.request
  return coreStreamTurn({
    dialect: CHATGPT_DIALECT,
    request,
    policy: zstdPolicy(body, { zstdLevel: input.zstdLevel, maxCompressedBytes: input.maxCompressedBytes }),
    idleTimeoutMs: input.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.maxFrameBytes === undefined ? {} : { maxFrameBytes: input.maxFrameBytes }),
    ...(input.maxErrorBodyBytes === undefined ? {} : { maxErrorBodyBytes: input.maxErrorBodyBytes }),
    ...(input.errorBodyTimeoutMs === undefined ? {} : { errorBodyTimeoutMs: input.errorBodyTimeoutMs }),
    ...(input.report === undefined ? {} : { report: input.report }),
    ...(input.onHalt === undefined ? {} : { onHalt: input.onHalt }),
    ...(input.onResponseHeaders === undefined ? {} : { onResponseHeaders: input.onResponseHeaders }),
    ...(input.now === undefined ? {} : { now: input.now }),
  })
}

/**
 * 把一个已经拿到的响应翻成 DSH 块（测试与夹具用）。
 * @param {Response} response
 * @param {{ signal?: AbortSignal, idleTimeoutMs?: number, model?: string, accountKey?: string, secrets?: readonly string[], report?: CleanupReporter, now?: () => number }} [options]
 * @returns {AsyncGenerator<any, void, unknown>}
 */
export function streamResponse(response, options = {}) {
  const accountKey = nonEmptyString(options.accountKey)
  return coreStreamResponse(response, {
    dialect: CHATGPT_DIALECT,
    idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    replay: { wire: REPLAY_WIRE, ...(accountKey === undefined ? {} : { accountKey }) },
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
    ...(options.report === undefined ? {} : { report: options.report }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
}

// ── 带令牌的 GET（目录与额度共用） ───────────────────────────────────────────

const FETCH_FAILURES = Object.freeze({
  cancelled: ['请求已取消', 'ABORTED'],
  timeout: ['ChatGPT 请求超时', 'TIMEOUT'],
  network: ['连不上 ChatGPT', 'TRANSPORT'],
  'too-large': ['ChatGPT 的响应超过上限', 'MALFORMED_RESPONSE'],
  unreadable: ['ChatGPT 的响应读不出来', 'MALFORMED_RESPONSE'],
})

/**
 * 带令牌的 GET 并解析 JSON。401 时经 auth.refresh 强制换一份令牌、重发一次（只有 401；403 是套餐或策略门槛，刷新只会白白轮换一次性的
 * refresh token）。失败都是 ChatgptWireError：错误表同推理，令牌在截短前抹掉，消息里不带地址与原文以外的东西。
 * @param {{ fetch: typeof globalThis.fetch, url: string, auth: AuthSource, clientVersion?: string, timeoutMs: number, maxBytes: number,
 *   signal?: AbortSignal, now?: () => number, platform?: string, release?: string, arch?: string }} input
 * @returns {Promise<{ body: unknown, headers: Headers }>}
 */
export async function getJson(input) {
  const now = input.now ?? Date.now
  /** @param {ChatgptAuth} auth */
  const send = (auth) => boundedFetch({
    fetch: input.fetch,
    url: input.url,
    headers: chatgptHeaders({ ...auth, clientVersion: input.clientVersion, platform: input.platform, release: input.release, arch: input.arch }),
    timeoutMs: input.timeoutMs,
    maxBytes: input.maxBytes,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  const call = input.signal === undefined ? {} : { signal: input.signal }
  let auth = await input.auth.get(call)
  let result = await send(auth)
  if (result.ok && result.status === 401) {
    auth = await input.auth.refresh(auth.accessToken, call)
    result = await send(auth)
  }
  if (!result.ok) {
    const [message, code] = FETCH_FAILURES[result.failure]
    throw new ChatgptWireError(message, code, result.status === undefined ? {} : { status: result.status })
  }
  if (result.status < 200 || result.status >= 300) {
    throw ChatgptWireError.fromFailure(mapHttpError(result.status, result.headers, result.text, [auth.accessToken], { now: now() }))
  }
  try {
    return { body: JSON.parse(result.text), headers: result.headers }
  } catch (error) {
    throw new ChatgptWireError('ChatGPT 的响应不是 JSON', 'MALFORMED_RESPONSE', { status: result.status, cause: error })
  }
}

export { RETRY_AFTER_CAP_MS }
