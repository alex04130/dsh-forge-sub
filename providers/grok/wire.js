// providers/grok/wire：Grok 订阅推理的线上格式与一次请求的全部资源。
//
// 四件事：把 DSH 的一次请求翻成 POST {baseUrl}/responses（OpenAI Responses 格式，做法照 Grok Build）；
// 把 SSE 响应翻成 DSH 的 StreamChunk；把 HTTP 错误与流内错误翻成 DSH 认的失败；streamTurn 管一次请求从发出到收尾的
// 每一个句柄。依据：docs/reference/grok-four-way-comparison.md 第 6 节、grok-build-wire.md 文末两份回查（冲突时以回查为准）、
// grok-memory-leak-postmortem.md 的四条要求。
//
// 不碰凭据存储、不读配置、不写日志。访问令牌只进 authorization 头，任何错误文字里都不带。

export const DEFAULT_BASE_URL = 'https://cli-chat-proxy.grok.com/v1'
// 代理按真实发布过的 Grok CLI 版本放行，门槛会涨；这只是缺省值，由配置覆盖。
export const DEFAULT_CLIENT_VERSION = '1.0.92'
// Grok Build 主回合的空闲上限：600 秒内没有任何有内容的事件就算卡死。
export const DEFAULT_IDLE_TIMEOUT_MS = 600_000
// 终止帧带着整段输出和加密推理，比普通帧大得多；上限只防失控，不卡正常回答。
export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024
export const DEFAULT_MAX_ERROR_BODY_BYTES = 64 * 1024
// 状态码到了以后，错误体最多再等这么久（与空闲计时器分开）。
export const DEFAULT_ERROR_BODY_TIMEOUT_MS = 5_000
// 与 Grok Build 相同：Retry-After 只认整数秒，最多 120 秒。
export const RETRY_AFTER_CAP_MS = 120_000
export const REPLAY_STATE_VERSION = 1
export const CLIENT_IDENTIFIER = 'grok-shell'
export const TOKEN_AUTH_HEADER_VALUE = 'xai-grok-cli'
// Grok Build 给缺了结果的工具调用补的那句（模型看得到，所以保持它的原文）。
/** @param {string} name */
export function cancelledToolOutput(name) {
  return `Tool execution was cancelled by the user (tool \`${name}\` was not executed).`
}

const USER_TEXT_LIMIT = 280
const TOKEN_SHAPE = /^[\x21-\x7e]+$/
const VERSION_SHAPE = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/
const LF = 0x0a
const CR = 0x0d
const EMPTY_BYTES = new Uint8Array(0)
// 空的增量与这几种事件只说明连接还活着，不算有内容，不重置空闲计时。
const HEARTBEAT_TYPES = new Set(['response.created', 'response.in_progress', 'response.queued', 'response.doom_loop_check'])
const BACKEND_ITEM_TYPES = new Set(['web_search_call', 'custom_tool_call', 'code_interpreter_call'])

/**
 * @typedef {{ message: string, code: string, status?: number, providerRetryAfterMs?: number, requestId?: string }} GrokFailure
 *   DSH 的 LlmFailure 里本模块会填的字段
 * @typedef {{ type: string, [key: string]: any }} Block  DSH 的 ContentBlock
 * @typedef {{ role: string, content: readonly Block[], toolCallId?: string, source?: any }} DshMessage
 * @typedef {{ name: string, description?: string, parameters?: Record<string, unknown> }} DshTool
 * @typedef {{ model?: string, reasoningEffort?: string, messages: readonly DshMessage[], system?: string, tools?: readonly DshTool[],
 *   temperature?: number, maxTokens?: number, stop?: readonly string[], sessionId?: string }} DshGenerateOptions
 * @typedef {{ type: 'url', url: string } | { type: 'text', text: string }} ResolvedImage
 * @typedef {{ url: string, headers: Record<string, string>, body: string, model: string }} GrokRequest
 * @typedef {{ event: string | undefined, data: string }} SseEvent
 * @typedef {(error: unknown, step: string) => void} CleanupReporter
 */

// ── 失败 ────────────────────────────────────────────────────────────────────

/**
 * 本模块抛出的唯一错误。DSH 只信「自有数据属性 code 与 failure 相互一致」的错误（seam 文档 §6），
 * 所以两者都在构造时定成不可改的自有属性，failure 的字段按 DSH 的校验规则过滤。
 */
export class GrokWireError extends Error {
  /**
   * @param {string} message 给人看的说明（不含任何令牌）
   * @param {string} code DSH 失败码，如 AUTH、RATE_LIMIT、HTTP_403
   * @param {{ status?: number, providerRetryAfterMs?: number, requestId?: string, cause?: unknown }} [options]
   */
  constructor(message, code, options = {}) {
    const text = typeof message === 'string' && message !== '' ? message : 'Grok 请求失败'
    const failureCode = typeof code === 'string' && code !== '' ? code : 'UNKNOWN'
    super(text, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'GrokWireError'
    /** @type {GrokFailure} */
    const failure = { message: text, code: failureCode }
    if (Number.isInteger(options.status) && /** @type {number} */ (options.status) >= 100 && /** @type {number} */ (options.status) <= 599) failure.status = options.status
    if (Number.isFinite(options.providerRetryAfterMs) && /** @type {number} */ (options.providerRetryAfterMs) > 0) failure.providerRetryAfterMs = options.providerRetryAfterMs
    if (typeof options.requestId === 'string' && options.requestId !== '') failure.requestId = options.requestId
    Object.defineProperty(this, 'code', { value: failureCode, enumerable: true, writable: false, configurable: false })
    Object.defineProperty(this, 'failure', { value: Object.freeze(failure), enumerable: true, writable: false, configurable: false })
  }

  /**
   * @param {GrokFailure} failure
   * @param {{ cause?: unknown }} [options]
   */
  static fromFailure(failure, options = {}) {
    return new GrokWireError(failure.message, failure.code, { ...failure, ...options })
  }
}

/** @param {unknown} value @returns {value is Record<string, any>} */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value */
function nonEmptyString(value) {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** @param {any} headers @param {string} name */
function headerValue(headers, name) {
  if (headers === null || headers === undefined) return undefined
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined
  if (typeof headers === 'object') {
    for (const key of Object.keys(headers)) if (key.toLowerCase() === name) return String(headers[key])
  }
  return undefined
}

/**
 * 抹掉服务端文字里回显的令牌。必须在截短之前做：截短后只剩令牌的前一截，整串匹配就认不出来了。
 * @param {string} text @param {readonly string[]} secrets
 */
function redact(text, secrets) {
  let out = text
  for (const secret of secrets) if (typeof secret === 'string' && secret.length >= 8 && out.includes(secret)) out = out.split(secret).join('…')
  return out
}

/** 服务端文字进错误信息前：去掉控制字符、截短；网页（多半是 Cloudflare 拦截页）不往外倒。@param {string} text */
function userText(text) {
  const trimmed = text.trim()
  if (trimmed === '' || /^<(?:!doctype|html|head|body|\?xml)/i.test(trimmed)) return ''
  const flat = trimmed.replace(/[\u0000-\u001f\u007f]+/g, ' ')
  return flat.length > USER_TEXT_LIMIT ? flat.slice(0, USER_TEXT_LIMIT) + '…' : flat
}

// 与 DSH isContextWindowExceededError 同一组措辞（不能 import DSH，只好照抄），外加 xAI 与 OpenAI 的错误码。
const CONTEXT_PATTERNS = [
  /(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-](?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])/i,
  /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i,
  /\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?(?:model(?:'s)?\s+)?context(?:\s+window)?\b/i,
  /\b(?:input|prompt|request)\s+(?:is\s+)?too\s+(?:long|large)\s+for\s+(?:this|the)\s+model\b/i,
  /\b(?:input|prompt|request|messages?)\b.{0,40}\b(?:exceed(?:s|ed)?|overflows?|is\s+larger\s+than)\b.{0,40}\b(?:the\s+)?(?:model(?:'s)?\s+)?context(?:\s+(?:length|window))?\b/i,
  /\bprompt is too long\b/i,
  /\b(?:exceed_context_size_error|context_length_exceeded|context_window_exceeded|model_context_window_exceeded)\b/i,
]
// 订阅额度用完（与普通限流区分）：Grok 代理的免费额度码、点数/消费上限，以及 DSH 认的额度措辞。
const QUOTA_PATTERNS = [
  /subscription:free-usage-exhausted/i,
  /spending[\s_-]limit/i,
  /\b(?:ran|run)\s+out\s+of\s+credits\b/i,
  /\bused\s+all\s+available\s+credits\b/i,
  /\bpurchase\s+more\s+credits\b/i,
  /\bneed\s+a\s+grok\s+subscription\b/i,
  /\binsufficient[\s_-]+(?:quota|balance|credits?)\b/i,
  /\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b/i,
  /\bexceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota\b/i,
  /\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b/i,
  /\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b/i,
]

/** @param {string} detail */
function isContextOverflow(detail) {
  return CONTEXT_PATTERNS.some(pattern => pattern.test(detail))
}

/** @param {string} detail */
function isQuotaExhausted(detail) {
  return QUOTA_PATTERNS.some(pattern => pattern.test(detail))
}

/** Retry-After 只认整数秒（HTTP 日期不认，与 Grok Build 一致），上限 120 秒。@param {any} headers */
function retryAfterMs(headers) {
  const raw = headerValue(headers, 'retry-after')
  if (raw === undefined || !/^\s*\d+\s*$/.test(raw)) return undefined
  const seconds = Number(raw.trim())
  return seconds > 0 ? Math.min(seconds * 1000, RETRY_AFTER_CAP_MS) : undefined
}

/** @param {any} headers @returns {boolean | undefined} */
function shouldRetry(headers) {
  const raw = headerValue(headers, 'x-should-retry')?.trim().toLowerCase()
  return raw === 'true' ? true : raw === 'false' ? false : undefined
}

/**
 * 错误体的几种写法：{error:{message,type,code}}、{code,error:"文字"}、{message}、{detail}、裸字符串、套了一层的 JSON 字符串。
 * @param {string} text
 * @returns {{ message: string, code: string, type: string }}
 */
function parseErrorBody(text) {
  /** @type {unknown} */
  let value
  try {
    value = JSON.parse(text)
    if (typeof value === 'string' && /^\s*[{"]/.test(value)) value = JSON.parse(value)
  } catch {
    // 不是 JSON：整段当作服务端说明（网页另由 userText 挡掉）。
    return { message: text, code: '', type: '' }
  }
  if (typeof value === 'string') return { message: value, code: '', type: '' }
  if (!isObject(value)) return { message: '', code: '', type: '' }
  const code = (/** @type {unknown} */ raw) => (typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '')
  if (isObject(value.error)) {
    return { message: String(value.error.message ?? ''), code: code(value.error.code), type: code(value.error.type) }
  }
  if (typeof value.error === 'string') return { message: value.error, code: code(value.code), type: '' }
  return { message: String(value.message ?? value.detail ?? ''), code: code(value.code), type: code(value.type) }
}

/**
 * 非 2xx 的 HTTP 响应 → DSH 失败。401 只有在流开始之前才会出现，由适配器刷新一次再重发；403 不触发刷新。
 * @param {number} status
 * @param {any} headers Headers 或普通对象
 * @param {string} bodyText 已按上限截过的响应体
 * @param {readonly string[]} [secrets] 这次请求带的令牌：服务端若在错误里回显，先抹掉再截短
 * @returns {GrokFailure}
 */
export function mapHttpError(status, headers, bodyText, secrets = []) {
  const body = parseErrorBody(redact(typeof bodyText === 'string' ? bodyText : '', secrets))
  const server = userText(body.message)
  const suffix = server === '' ? '' : '：' + server
  const detail = `${body.code} ${body.type} ${body.message}`
  const after = retryAfterMs(headers)
  const retryVeto = shouldRetry(headers) === false
  const requestId = nonEmptyString(headerValue(headers, 'x-request-id')?.slice(0, 200))
  /** @type {(code: string, message: string, withRetryAfter?: boolean) => GrokFailure} */
  const failure = (code, message, withRetryAfter = false) => ({
    message,
    code,
    status,
    ...(withRetryAfter && after !== undefined ? { providerRetryAfterMs: after } : {}),
    ...(requestId === undefined ? {} : { requestId }),
  })

  if (status === 401) return failure('AUTH', `Grok 不认这份登录凭据（HTTP 401）${suffix}`)
  if (status === 402) return failure('ACCOUNT_QUOTA', `Grok 订阅额度已用完（HTTP 402）${suffix}`, true)
  // 403 是套餐门槛或策略拒绝，重新登录也没用，所以不归为 AUTH，原样给出服务端的话。
  if (status === 403) return failure('HTTP_403', `Grok 拒绝了这次请求（HTTP 403）${suffix}`)
  if (status === 426) {
    const said = server === '' ? '，但没有说要哪个版本' : '：' + server
    return failure('CLIENT_UPGRADE_REQUIRED', `Grok 要求更新客户端版本（HTTP 426）${said}。请把插件配置 grokClientVersion 改成它要求的版本（不能是自编的版本号）`)
  }
  if (status === 429) {
    if (isQuotaExhausted(detail)) return failure('ACCOUNT_QUOTA', `Grok 订阅额度已用完（HTTP 429）${suffix}`, true)
    if (retryVeto) return failure('HTTP_429', `Grok 限流，并且要求不要重试（HTTP 429）${suffix}`)
    return failure('RATE_LIMIT', `Grok 限流（HTTP 429）${suffix}`, true)
  }
  if (status >= 400 && status < 500) {
    if (isContextOverflow(detail)) return failure('CONTEXT_WINDOW_EXCEEDED', `请求超出了模型的上下文窗口（HTTP ${status}）${suffix}`)
    // 推理内容是另一个模型族加密的：Grok Build 也不重试，只能换回原模型或开新会话。
    if (status === 400 && /encrypted_content/i.test(detail)) return failure('INVALID_REPLAY_STATE', `会话历史里的推理内容与当前模型不兼容（HTTP 400）${suffix}`)
    if (status === 404 && /\bmodel\b/i.test(detail)) return failure('UNKNOWN_MODEL', `Grok 没有这个模型（HTTP 404）${suffix}`)
    if (status === 413) return failure('HTTP_413', `请求体超过了 Grok 的上限（HTTP 413）${suffix}`)
    return failure(`HTTP_${status}`, `Grok 返回 HTTP ${status}${suffix}`)
  }
  if (status >= 500 && status <= 599) {
    // 525/526 是 TLS 握手失败，重试没有意义（Grok Build 也不重试）。
    if (status === 525 || status === 526 || retryVeto) return failure(`HTTP_${status}`, `Grok 服务端错误（HTTP ${status}）${suffix}`)
    return failure('SERVER', `Grok 服务端错误（HTTP ${status}）${suffix}`, true)
  }
  return failure(`HTTP_${status}`, `Grok 返回了意外的状态（HTTP ${status}）${suffix}`)
}

/**
 * 流里的错误帧（`error` 事件、`response.failed` 的 response.error、或没有 type 的错误信封）→ DSH 失败。
 * 流里没有任何登录信号，所以这里永远不会给出 AUTH。
 * @param {unknown} payload
 * @param {readonly string[]} [secrets] 同 mapHttpError
 * @returns {GrokFailure}
 */
export function mapStreamError(payload, secrets = []) {
  const source = isObject(payload) && isObject(payload.error) ? payload.error : payload
  const record = isObject(source) ? source : {}
  const code = typeof record.code === 'string' || typeof record.code === 'number' ? String(record.code) : ''
  const type = typeof record.type === 'string' && record.type !== 'error' ? record.type : ''
  const rawMessage = redact(typeof record.message === 'string' ? record.message
    : isObject(payload) && typeof payload.error === 'string' ? payload.error : '', secrets)
  const message = userText(rawMessage)
  const label = [code, message].filter(part => part !== '').join(': ')
  const suffix = label === '' ? '' : '：' + label
  const detail = `${code} ${type} ${rawMessage}`
  if (isQuotaExhausted(detail)) return { code: 'ACCOUNT_QUOTA', message: `Grok 订阅额度已用完${suffix}` }
  if (isContextOverflow(detail)) return { code: 'CONTEXT_WINDOW_EXCEEDED', message: `请求超出了模型的上下文窗口${suffix}` }
  if (/\b(?:bio_policy|cyber_policy|invalid_prompt|content_filter|content_policy(?:_violation)?)\b/i.test(detail)) {
    return { code: 'CONTENT_REFUSED', message: `Grok 拒绝生成${suffix}` }
  }
  if (code === '429' || /\b(?:rate_limit_exceeded|rate_limit_error|slow_down|flex_unavailable)\b/i.test(detail)) {
    return { code: 'RATE_LIMIT', message: `Grok 限流${suffix}` }
  }
  return { code: 'SERVER', message: `Grok 在生成途中报错${suffix}` }
}

// ── 用量 ────────────────────────────────────────────────────────────────────

/** @param {unknown} value */
function count(value) {
  return Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0 ? /** @type {number} */ (value) : undefined
}

/**
 * 线上用量 → DSH TokenUsage。DSH 的计数互不重叠：缓存命中从输入里扣出来单列；推理 token 是输出的一部分
 * （DSH 的计量要求 reasoningTokens ≤ outputTokens）；总数用线上给的 total_tokens——Grok Build 把它改写成
 * context_details 之和，那样过不了 DSH 的校验，整条用量会被丢掉。
 * @param {unknown} usage
 */
export function mapUsage(usage) {
  if (!isObject(usage)) return undefined
  const input = count(usage.input_tokens)
  const output = count(usage.output_tokens)
  if (input === undefined || output === undefined) return undefined
  const cached = Math.min(count(usage.input_tokens_details?.cached_tokens) ?? 0, input)
  const reasoning = count(usage.output_tokens_details?.reasoning_tokens)
  const total = count(usage.total_tokens)
  return {
    inputTokens: input - cached,
    outputTokens: output,
    cacheReadTokens: cached,
    ...(reasoning !== undefined && reasoning <= output ? { reasoningTokens: reasoning } : {}),
    // 线上的总数对不上（比输入加输出还小）时按两者之和算，否则 DSH 会把这条用量当成坏数据。
    totalTokens: total !== undefined && total >= input + output ? total : input + output,
  }
}

// ── 请求 ────────────────────────────────────────────────────────────────────

const PROXY_ORIGIN = new URL(DEFAULT_BASE_URL).origin
/** 模型行写了这几种接口时走 /responses（与 OpenClaw 一致：它在同一个代理上实测过 chat、language 也走 /responses）；没写的也走。 */
const RESPONSES_BACKENDS = new Set(['responses', 'chat', 'language'])

/** @param {unknown} value @returns {URL | null} */
function parseUrl(value) {
  try {
    return new URL(String(value))
  } catch {
    return null
  }
}

/** @param {URL} url */
const isXaiHost = (url) => {
  const host = url.hostname.toLowerCase()
  return host === 'grok.com' || host.endsWith('.grok.com') || host === 'x.ai' || host.endsWith('.x.ai')
}
/** @param {URL} url */
const isLoopbackHost = (url) => url.hostname === '127.0.0.1' || url.hostname.toLowerCase() === 'localhost'
/** @param {URL} url */
const hasExtras = (url) => url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== ''

/**
 * 基地址的检查：https 的 grok.com、*.grok.com、x.ai、*.x.ai。
 * 测试经构造参数另外放行 http 的 127.0.0.1 与 localhost；用户配置（host/config.js 的 grokBaseUrl）不放行：
 * 配错一个值就会把会话令牌明文送给本机那个端口上的随便哪个进程。
 * @param {unknown} value
 * @param {{ allowLoopback?: boolean }} [options] allowLoopback 缺省为真（构造参数、测试）；配置项传 false
 * @returns {string} 去掉末尾斜杠的基地址
 */
export function validateBaseUrl(value, options = {}) {
  const allowLoopback = options.allowLoopback !== false
  const url = parseUrl(value)
  if (url === null) throw new GrokWireError('Grok 的 baseUrl 不是合法地址', 'INVALID_CONFIG')
  const allowed = (url.protocol === 'https:' && isXaiHost(url)) || (allowLoopback && url.protocol === 'http:' && isLoopbackHost(url))
  if (!allowed || hasExtras(url)) {
    throw new GrokWireError(allowLoopback ? 'Grok 的 baseUrl 只能是 https 的 grok.com / x.ai 主机（测试时可用 http://127.0.0.1 或 http://localhost）' : 'Grok 的 baseUrl 只能是 https 的 grok.com / x.ai 主机', 'INVALID_CONFIG')
  }
  return url.href.replace(/\/+$/, '')
}

/**
 * 目录行自带的 baseUrl：服务端下发的，比配置更不可信，只认 https 的 xAI 主机，任何回环地址都不认
 * （Grok Build 同样只把会话令牌挂到 https 的 xAI 地址上：同机的别的进程读得到发往 http://localhost 的令牌）。
 * @param {unknown} value
 * @returns {string | undefined} 不合格就当这一行没写
 */
export function trustedRowBaseUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const url = parseUrl(value.trim())
  if (url === null || url.protocol !== 'https:' || !isXaiHost(url) || hasExtras(url)) return undefined
  return url.href.replace(/\/+$/, '')
}

/**
 * X-XAI-Token-Auth 只发给 cli-chat-proxy（测试时是本机回环地址），与 Grok Build、OpenClaw 相同。
 * @param {string} url
 */
export function isCliChatProxyUrl(url) {
  const parsed = parseUrl(url)
  return parsed !== null && (parsed.origin === PROXY_ORIGIN || isLoopbackHost(parsed))
}

/** 这一行能不能走本路由的 /responses。 @param {unknown} apiBackend */
export function routesToResponses(apiBackend) {
  return apiBackend === undefined || apiBackend === null || (typeof apiBackend === 'string' && RESPONSES_BACKENDS.has(apiBackend.toLowerCase()))
}

/**
 * User-Agent 与 Grok Build 的写法一致：grok-shell/<版本> (<os>; <arch>)，os/arch 用 Rust 的叫法。
 * @param {string} clientVersion
 * @param {string} [platform]
 * @param {string} [arch]
 */
export function userAgent(clientVersion, platform = process.platform, arch = process.arch) {
  const os = platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : platform
  const cpu = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : arch === 'ia32' ? 'x86' : arch
  return `${CLIENT_IDENTIFIER}/${clientVersion} (${os}; ${cpu})`
}

/**
 * 读目录里的一行。catalog.js 与本文件同时写成，所以驼峰、下划线两种写法都认，也认 DSH 的 reasoning.efforts。
 * @param {unknown} row
 */
function readModelRow(row) {
  if (!isObject(row) || nonEmptyString(row.id) === undefined) throw new GrokWireError('Grok 模型行缺少 id', 'INVALID_CONFIG')
  /** @param {...string} keys */
  const pick = (...keys) => {
    for (const key of keys) if (row[key] !== undefined && row[key] !== null) return row[key]
    return undefined
  }
  /** @type {{ id: string, isDefault: boolean }[]} */
  const efforts = []
  const rawEfforts = pick('reasoningEfforts', 'reasoning_efforts') ?? row.reasoning?.efforts
  if (Array.isArray(rawEfforts)) {
    for (const entry of rawEfforts) {
      const id = typeof entry === 'string' ? entry : isObject(entry) ? nonEmptyString(entry.value) ?? nonEmptyString(entry.id) : undefined
      if (id !== undefined) efforts.push({ id, isDefault: isObject(entry) && entry.default === true })
    }
  }
  const defaultEffort = nonEmptyString(pick('defaultReasoningEffort', 'default_reasoning_effort', 'defaultEffort'))
    ?? nonEmptyString(row.reasoning?.defaultEffort) ?? efforts.find(entry => entry.isDefault)?.id
  /** @type {Map<string, string>} */
  const variants = new Map()
  const rawVariants = pick('variants')
  if (Array.isArray(rawVariants)) {
    for (const variant of rawVariants) {
      const effort = isObject(variant) ? nonEmptyString(variant.effort) : undefined
      const model = isObject(variant) ? nonEmptyString(variant.model_id) ?? nonEmptyString(variant.modelId) ?? nonEmptyString(variant.model) : undefined
      if (effort !== undefined && model !== undefined) variants.set(effort, model)
    }
  }
  const maxCompletion = pick('maxCompletionTokens', 'max_completion_tokens', 'maxOutputTokens')
  const temperature = pick('temperature')
  return {
    id: /** @type {string} */ (row.id),
    model: nonEmptyString(pick('model', 'modelId', 'slug')) ?? /** @type {string} */ (row.id),
    efforts: efforts.map(entry => entry.id),
    defaultEffort,
    variants,
    maxCompletionTokens: Number.isSafeInteger(maxCompletion) && maxCompletion > 0 ? /** @type {number} */ (maxCompletion) : undefined,
    reasoningSummary: nonEmptyString(pick('reasoningSummary', 'reasoning_summary')),
    streamToolCalls: pick('streamToolCalls', 'stream_tool_calls') === true,
    apiBackend: nonEmptyString(pick('apiBackend', 'api_backend')),
    baseUrl: nonEmptyString(pick('baseUrl', 'base_url')),
    temperature: Number.isFinite(temperature) ? /** @type {number} */ (temperature) : undefined,
  }
}

/** 工具参数必须是 JSON；模型偶尔给出坏的，Grok Build 回放时换成 "{}"，否则整次请求 400。@param {unknown} text */
function argumentsForReplay(text) {
  if (typeof text !== 'string' || text.trim() === '') return '{}'
  try {
    JSON.parse(text)
    return text
  } catch {
    return '{}'
  }
}

/**
 * 回放用的推理项只保留 Grok Build 自己会发回去的字段：去掉 status，content 每段补上 type。
 * @param {Record<string, any>} item
 */
function replayReasoningItem(item) {
  /** @type {Record<string, unknown>} */
  const out = { type: 'reasoning', id: typeof item.id === 'string' ? item.id : '' }
  out.summary = Array.isArray(item.summary)
    ? item.summary.filter(part => isObject(part) && typeof part.text === 'string').map(part => ({ type: 'summary_text', text: part.text }))
    : []
  if (Array.isArray(item.content)) {
    out.content = item.content.filter(part => isObject(part) && typeof part.text === 'string').map(part => ({ type: 'reasoning_text', text: part.text }))
  }
  if (typeof item.encrypted_content === 'string') out.encrypted_content = item.encrypted_content
  return out
}

/** @param {Record<string, any>} item */
function replayItem(item) {
  if (item.type === 'reasoning') return replayReasoningItem(item)
  const { status: _status, ...rest } = item
  return rest
}

/**
 * 只有带密文的推理项才值得回放：请求是 store:false，服务端没存过这个 id，只剩摘要的推理项核对不了，
 * 送回去只会搅乱下一次的缓存续写（OpenClaw 也跳过这种项，Shunt 只在有密文时才组推理项）。
 * @param {unknown} item
 */
const replayableReasoning = (item) => isObject(item) && item.type === 'reasoning' && typeof item.encrypted_content === 'string' && item.encrypted_content !== ''

/**
 * 这条助手消息自己留下的推理项，只有在「它那次回答的每个工具调用都还在 DSH 的内容里」且模型没换时才回放：
 * 推理项绑定在它后面的工具调用上，单独送回去会被拒（grok-build-wire.md 第二份回查）；换了模型族则解不开密。
 * @param {DshMessage} message
 * @param {readonly Block[]} calls
 * @param {string} wireModel
 */
function replayItemsFor(message, calls, wireModel) {
  const state = message.source?.replayState?.response
  if (!isObject(state) || state.v !== REPLAY_STATE_VERSION || state.model !== wireModel || !Array.isArray(state.items)) return []
  const present = new Set(calls.map(call => call.id))
  const stored = Array.isArray(state.calls) ? state.calls : []
  if (!stored.every(id => present.has(id))) return []
  return state.items.filter(item => isObject(item) && (item.type !== 'reasoning' || replayableReasoning(item))).map(replayItem)
}

/**
 * @param {Block} block DSH 的图片块
 * @param {((block: Block) => ResolvedImage | undefined) | undefined} resolveImage
 */
function imagePart(block, resolveImage) {
  const resolved = resolveImage?.(block)
  if (resolved?.type === 'url' && nonEmptyString(resolved.url) !== undefined) return { type: 'input_image', image_url: resolved.url, detail: 'auto' }
  if (resolved?.type === 'text') return { type: 'input_text', text: String(resolved.text) }
  if (block.offloaded === true) {
    const name = nonEmptyString(block.attachment?.name) ?? nonEmptyString(block.attachment?.attachmentId) ?? 'image'
    return { type: 'input_text', text: `[image omitted from this request: ${name}]` }
  }
  throw new GrokWireError('这条 Grok 路由没有接图片输入，不能发送图片', 'UNSUPPORTED_CONTENT')
}

/**
 * @param {DshMessage} message
 * @param {((block: Block) => ResolvedImage | undefined) | undefined} resolveImage
 */
function userItem(message, resolveImage) {
  /** @type {Record<string, unknown>[]} */
  const parts = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text': parts.push({ type: 'input_text', text: block.text }); break
      case 'image': parts.push(imagePart(block, resolveImage)); break
      case 'reasoning': case 'tool-call': break
      // 文件块在 DSH 把请求交给适配器之前就换成了文字；还能到这里说明上游换了做法，宁可报错也不悄悄丢内容。
      default: throw new GrokWireError(`Grok 路由不支持用户消息里的 ${block.type} 内容`, 'UNSUPPORTED_CONTENT')
    }
  }
  if (parts.length === 0) return { type: 'message', role: 'user', content: '' }
  if (parts.length === 1 && parts[0].type === 'input_text') return { type: 'message', role: 'user', content: parts[0].text }
  return { type: 'message', role: 'user', content: parts }
}

/**
 * @param {DshMessage} message
 * @param {((block: Block) => ResolvedImage | undefined) | undefined} resolveImage
 */
function toolOutputItem(message, resolveImage) {
  const callId = nonEmptyString(message.toolCallId) ?? nonEmptyString(message.source?.callId)
  if (callId === undefined) throw new GrokWireError('工具结果缺少 toolCallId', 'UNSUPPORTED_CONTENT')
  /** @type {string[]} */
  const texts = []
  /** @type {Record<string, unknown>[]} */
  const images = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text': texts.push(block.text); break
      case 'image': images.push(imagePart(block, resolveImage)); break
      case 'reasoning': case 'tool-call': break
      default: throw new GrokWireError(`Grok 路由不支持工具结果里的 ${block.type} 内容`, 'UNSUPPORTED_CONTENT')
    }
  }
  const text = texts.join('\n')
  // 线上没有出错标记，isError 只能靠工具自己写进文字里。
  return { type: 'function_call_output', call_id: callId, output: images.length === 0 ? text : [{ type: 'input_text', text }, ...images] }
}

/** @param {DshMessage} message @param {string[]} into */
function collectSystemText(message, into) {
  for (const block of message.content) {
    switch (block.type) {
      case 'text': { const text = block.text.trim(); if (text !== '') into.push(text); break }
      // 不声明 toolUpdate 时每次请求都带完整工具表，工具增减块没有要转发的东西。
      case 'tool-addition': case 'tool-removal': break
      default: throw new GrokWireError(`Grok 路由不支持 ${message.role} 消息里的 ${block.type} 内容`, 'UNSUPPORTED_CONTENT')
    }
  }
}

/**
 * DSH 消息历史 → Responses 的 input 项。系统文字（含后来的 system 与 developer 文字）合进开头唯一的一条 system 消息，
 * 与 Grok Build「只有一条开头的 system」以及 DSH 自带 DeepSeek 适配器的做法一致。
 * @param {readonly DshMessage[]} messages
 * @param {string | undefined} oneShotSystem
 * @param {string} wireModel
 * @param {((block: Block) => ResolvedImage | undefined) | undefined} resolveImage
 */
function translateMessages(messages, oneShotSystem, wireModel, resolveImage) {
  /** @type {string[]} */
  const system = []
  if (typeof oneShotSystem === 'string' && oneShotSystem.trim() !== '') system.push(oneShotSystem.trim())
  /** @type {Record<string, unknown>[]} */
  const items = []
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    switch (message.role) {
      case 'system': case 'developer': collectSystemText(message, system); break
      case 'user': items.push(userItem(message, resolveImage)); break
      case 'tool': items.push(toolOutputItem(message, resolveImage)); break
      case 'assistant': i = pushAssistant(items, messages, i, wireModel, resolveImage) - 1; break
      default: throw new GrokWireError(`Grok 路由不认识 ${message.role} 角色的消息`, 'UNSUPPORTED_CONTENT')
    }
  }
  if (system.length > 0) items.unshift({ type: 'message', role: 'system', content: system.join('\n\n') })
  return items
}

/**
 * 一条助手消息：先是它自己的推理项（来自 replayState），再是文字，再是全部工具调用；紧跟着的工具结果一并处理：
 * 同一 call_id 只留最后一条，缺结果的补上 Grok Build 的那句取消说明（缺一个就是 400）。
 * @param {Record<string, unknown>[]} items
 * @param {readonly DshMessage[]} messages
 * @param {number} index
 * @param {string} wireModel
 * @param {((block: Block) => ResolvedImage | undefined) | undefined} resolveImage
 * @returns {number} 下一条待处理消息的下标
 */
function pushAssistant(items, messages, index, wireModel, resolveImage) {
  const message = messages[index]
  /** @type {Block[]} */
  const calls = []
  /** @type {string[]} */
  const texts = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text': if (block.text !== '') texts.push(block.text); break
      case 'tool-call': calls.push(block); break
      // 推理只经 replayState 原样回放，DSH 里的推理文字只是给人看的摘要。
      case 'reasoning': break
      default: throw new GrokWireError(`Grok 路由不支持助手消息里的 ${block.type} 内容`, 'UNSUPPORTED_CONTENT')
    }
  }
  for (const item of replayItemsFor(message, calls, wireModel)) items.push(item)
  if (texts.length > 0) items.push({ type: 'message', role: 'assistant', content: texts.join('\n') })
  for (const call of calls) items.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: argumentsForReplay(call.arguments) })
  let next = index + 1
  if (calls.length === 0) return next
  /** @type {(Record<string, unknown> | undefined)[]} */
  const outputs = []
  /** @type {Map<unknown, number>} */
  const position = new Map()
  while (next < messages.length && messages[next].role === 'tool') {
    const output = toolOutputItem(messages[next], resolveImage)
    const earlier = position.get(output.call_id)
    if (earlier !== undefined) outputs[earlier] = undefined
    position.set(output.call_id, outputs.length)
    outputs.push(output)
    next++
  }
  for (const output of outputs) if (output !== undefined) items.push(output)
  for (const call of calls) {
    if (!position.has(call.id)) items.push({ type: 'function_call_output', call_id: call.id, output: cancelledToolOutput(call.name) })
  }
  return next
}

/**
 * 组一次 POST {baseUrl}/responses。头与体照四方对照第 6 节；不发 previous_response_id、instructions、
 * 也不发任何用户或会话标识头（x-userid 之类）。X-XAI-Token-Auth 只发给 cli-chat-proxy，其余身份头照 Grok Build 总是发。
 * @param {object} input
 * @param {string} [input.baseUrl] 缺省 DEFAULT_BASE_URL；模型行自带的 baseUrl 优先，但只认 https 的 xAI 主机（不认就用这个）
 * @param {string} [input.clientVersion] 缺省 DEFAULT_CLIENT_VERSION；同时决定 User-Agent
 * @param {string} input.accessToken
 * @param {string} [input.sessionId] 缺省取 options.sessionId；作为 prompt_cache_key
 * @param {unknown} input.model 目录里的一行
 * @param {DshGenerateOptions} input.options DSH 的 GenerateOptions
 * @param {'interactive' | 'headless'} [input.mode] x-grok-client-mode
 * @param {(block: Block) => ResolvedImage | undefined} [input.resolveImage] 把 DSH 图片块换成 data: 或 https 地址；不给就不能发图片
 * @param {string} [input.platform] 测试用
 * @param {string} [input.arch] 测试用
 * @returns {GrokRequest} model 是 body 里的线上模型名（回放时据此判断模型是否换过）
 */
export function buildRequest(input) {
  const row = readModelRow(input.model)
  const options = input.options
  if (!isObject(options) || !Array.isArray(options.messages)) throw new GrokWireError('Grok 请求缺少 messages', 'INVALID_REQUEST')
  const base = trustedRowBaseUrl(row.baseUrl) ?? validateBaseUrl(input.baseUrl ?? DEFAULT_BASE_URL)
  const clientVersion = input.clientVersion ?? DEFAULT_CLIENT_VERSION
  if (typeof clientVersion !== 'string' || !VERSION_SHAPE.test(clientVersion)) {
    throw new GrokWireError('Grok 客户端版本必须是真实发布过的版本号（形如 1.0.92）', 'INVALID_CONFIG')
  }
  const accessToken = input.accessToken
  if (typeof accessToken !== 'string' || !TOKEN_SHAPE.test(accessToken)) throw new GrokWireError('缺少可用的 Grok 访问令牌', 'MISSING_CREDENTIAL')
  const mode = input.mode ?? 'interactive'
  if (mode !== 'interactive' && mode !== 'headless') throw new GrokWireError('x-grok-client-mode 只能是 interactive 或 headless', 'INVALID_CONFIG')
  if (!routesToResponses(row.apiBackend)) {
    throw new GrokWireError(`模型 ${row.id} 走的是 ${row.apiBackend} 接口，这条路由只会 Responses`, 'MODEL_UNSUPPORTED')
  }
  if (Array.isArray(options.stop) && options.stop.length > 0) throw new GrokWireError('Grok 的 Responses 接口没有停止序列', 'UNSUPPORTED_OPTION')

  // 与 DSH resolveCallConfig 同一规则：目录没列档位就不能指定档位，列了就只能用列出的。
  const requested = nonEmptyString(options.reasoningEffort)
  if (row.efforts.length === 0 && requested !== undefined) {
    throw new GrokWireError(`模型 ${row.id} 不支持推理档位 ${requested}`, 'UNSUPPORTED_REASONING_EFFORT')
  }
  const effort = requested ?? row.defaultEffort
  if (effort !== undefined && row.efforts.length > 0 && !row.efforts.includes(effort)) {
    throw new GrokWireError(`模型 ${row.id} 不支持推理档位 ${effort}`, 'UNSUPPORTED_REASONING_EFFORT')
  }
  const wireModel = (effort !== undefined ? row.variants.get(effort) : undefined) ?? row.model
  /** @type {Record<string, unknown> | undefined} */
  let reasoning
  if (row.efforts.length > 0) {
    const summary = row.reasoningSummary ?? 'concise'
    reasoning = { ...(effort === undefined ? {} : { effort }), ...(summary === 'none' ? {} : { summary }) }
  }

  const requestedMax = Number.isSafeInteger(options.maxTokens) && /** @type {number} */ (options.maxTokens) > 0 ? /** @type {number} */ (options.maxTokens) : undefined
  const maxOutput = row.maxCompletionTokens === undefined ? requestedMax : Math.min(requestedMax ?? row.maxCompletionTokens, row.maxCompletionTokens)
  const temperature = Number.isFinite(options.temperature) ? options.temperature : row.temperature
  const sessionId = nonEmptyString(input.sessionId) ?? nonEmptyString(options.sessionId)
  const tools = Array.isArray(options.tools) && options.tools.length > 0
    ? options.tools.map(tool => ({
      type: 'function',
      name: tool.name,
      description: tool.description ?? '',
      parameters: isObject(tool.parameters) ? tool.parameters : { type: 'object', properties: {} },
    }))
    : undefined

  const body = {
    model: wireModel,
    input: translateMessages(options.messages, options.system, wireModel, input.resolveImage),
    ...(tools === undefined ? {} : { tools, tool_choice: 'auto' }),
    ...(reasoning === undefined ? {} : { reasoning }),
    // 不要这一项，推理就没法带到下一步（旧接入层就是这样悄悄丢的）。
    include: ['reasoning.encrypted_content'],
    store: false,
    stream: true,
    ...(sessionId === undefined ? {} : { prompt_cache_key: sessionId }),
    ...(maxOutput === undefined ? {} : { max_output_tokens: maxOutput }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(row.streamToolCalls ? { stream_tool_calls: true } : {}),
  }
  return {
    url: base + '/responses',
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      authorization: 'Bearer ' + accessToken,
      ...(isCliChatProxyUrl(base) ? { 'x-xai-token-auth': TOKEN_AUTH_HEADER_VALUE } : {}),
      'x-grok-client-version': clientVersion,
      'x-grok-client-identifier': CLIENT_IDENTIFIER,
      'x-grok-client-mode': mode,
      'x-grok-model-override': wireModel,
      'user-agent': userAgent(clientVersion, input.platform, input.arch),
    },
    body: JSON.stringify(body),
    model: wireModel,
  }
}

// ── SSE ─────────────────────────────────────────────────────────────────────

/**
 * 字节层面的 SSE 解析：先按 CR / LF / CRLF 切行，再把整行一次解码成字符串，
 * 所以多字节字符跨块被切开也没关系，也不会有「小切片拽住大字符串」的情况；
 * 未完成的半行拷进自己的缓冲区，不引用上游的块。单帧（以及单行）超过上限就报错。
 */
export class SseParser {
  #max
  #decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  #buffer = EMPTY_BYTES
  #length = 0
  #skipLF = false
  #firstLine = true
  /** @type {string[]} */
  #data = []
  #dataBytes = 0
  /** @type {string | undefined} */
  #event = undefined

  /** @param {{ maxFrameBytes?: number }} [options] */
  constructor(options = {}) {
    this.#max = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES
  }

  /**
   * 喂一块字节，按需逐个交出这一块里完成的事件（不预先攒成数组）。
   * @param {Uint8Array} chunk
   * @returns {Generator<SseEvent>}
   */
  *push(chunk) {
    const end = chunk.length
    if (end === 0) return
    let position = 0
    if (this.#skipLF) {
      this.#skipLF = false
      if (chunk[0] === LF) position = 1
    }
    let nextLF = chunk.indexOf(LF, position)
    let nextCR = chunk.indexOf(CR, position)
    while (position < end) {
      if (nextLF !== -1 && nextLF < position) nextLF = chunk.indexOf(LF, position)
      if (nextCR !== -1 && nextCR < position) nextCR = chunk.indexOf(CR, position)
      const lineEnd = nextLF === -1 ? nextCR : nextCR === -1 ? nextLF : Math.min(nextLF, nextCR)
      if (lineEnd === -1) {
        this.#append(chunk, position, end)
        return
      }
      const bytes = this.#length + (lineEnd - position)
      const text = this.#takeLine(chunk, position, lineEnd)
      if (chunk[lineEnd] === CR) {
        if (lineEnd + 1 < end) {
          position = chunk[lineEnd + 1] === LF ? lineEnd + 2 : lineEnd + 1
        } else {
          this.#skipLF = true
          position = end
        }
      } else {
        position = lineEnd + 1
      }
      const event = this.#line(text, bytes)
      if (event !== undefined) yield event
    }
  }

  /**
   * 流结束：没有换行的半行丢掉（不完整），已经完整的 data 行即使缺了结尾空行也算一帧。
   * @returns {Generator<SseEvent>}
   */
  *end() {
    this.#length = 0
    this.#buffer = EMPTY_BYTES
    const event = this.#dispatch()
    if (event !== undefined) yield event
  }

  /** @param {number} size */
  #tooLarge(size) {
    if (size > this.#max) throw new GrokWireError(`Grok 的一帧超过了 ${Math.round(this.#max / 1024)} KiB 上限`, 'MALFORMED_RESPONSE')
  }

  /** @param {Uint8Array} chunk @param {number} from @param {number} to */
  #append(chunk, from, to) {
    const size = this.#length + (to - from)
    this.#tooLarge(size)
    if (size > this.#buffer.length) {
      const grown = new Uint8Array(Math.min(Math.max(size, this.#buffer.length * 2, 256), this.#max))
      grown.set(this.#buffer.subarray(0, this.#length))
      this.#buffer = grown
    }
    this.#buffer.set(chunk.subarray(from, to), this.#length)
    this.#length = size
  }

  /** @param {Uint8Array} chunk @param {number} from @param {number} to */
  #takeLine(chunk, from, to) {
    if (this.#length === 0) return from === to ? '' : this.#decoder.decode(chunk.subarray(from, to))
    this.#append(chunk, from, to)
    const text = this.#decoder.decode(this.#buffer.subarray(0, this.#length))
    this.#length = 0
    // 为一帧大数据长大的缓冲区不留着。
    if (this.#buffer.length > 64 * 1024) this.#buffer = EMPTY_BYTES
    return text
  }

  /** @param {string} line @param {number} bytes */
  #line(line, bytes) {
    if (this.#firstLine) {
      this.#firstLine = false
      if (line.charCodeAt(0) === 0xfeff) line = line.slice(1)
    }
    if (line === '') return this.#dispatch()
    if (line.charCodeAt(0) === 0x3a) return undefined
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    const value = colon === -1 ? '' : line.slice(colon + (line.charCodeAt(colon + 1) === 0x20 ? 2 : 1))
    if (field === 'data') {
      this.#dataBytes += bytes
      this.#tooLarge(this.#dataBytes)
      this.#data.push(value)
    } else if (field === 'event') {
      this.#event = value
    }
    // id、retry 与未知字段对这个接口没有意义。
    return undefined
  }

  #dispatch() {
    const event = this.#event
    this.#event = undefined
    if (this.#data.length === 0) return undefined
    const data = this.#data.length === 1 ? this.#data[0] : this.#data.join('\n')
    this.#data = []
    this.#dataBytes = 0
    return { event, data }
  }
}

// ── 响应流 → DSH 块 ─────────────────────────────────────────────────────────

/**
 * @typedef {object} OpenBlock
 * @property {number} index
 * @property {'text' | 'reasoning' | 'tool-call'} type
 * @property {string[]} parts  流过来的增量（终止输出里没有对应项时用它拼出结果）
 * @property {'summary' | 'content'} [kind] 推理块流的是摘要还是正文
 * @property {number} [summaryIndex]
 * @property {string} [callId]
 * @property {string} [name]
 */

/** @param {Record<string, any>} payload @returns {string[]} 同一个项可能用到的键 */
function itemKeys(payload) {
  /** @type {string[]} */
  const keys = []
  if (Number.isSafeInteger(payload.output_index) && payload.output_index >= 0) keys.push('o' + payload.output_index)
  if (nonEmptyString(payload.item_id) !== undefined) keys.push('i' + payload.item_id)
  if (keys.length === 0) keys.push('-')
  return keys
}

/** @param {Record<string, any>} item @returns {string | undefined} 没有任何文字段时是 undefined */
function messageText(item) {
  if (!Array.isArray(item.content)) return undefined
  /** @type {string[]} */
  const parts = []
  for (const part of item.content) {
    if (!isObject(part)) continue
    if (part.type === 'output_text' && typeof part.text === 'string') parts.push(part.text)
    // 拒答也是给用户的话；只丢掉它会变成空回答被反复重试。
    else if (part.type === 'refusal' && typeof part.refusal === 'string') parts.push(part.refusal)
  }
  return parts.length === 0 ? undefined : parts.join('\n')
}

/** @param {Record<string, any>} item @param {'summary' | 'content' | undefined} kind */
function reasoningText(item, kind) {
  /** @param {unknown} list */
  const join = (list) => Array.isArray(list) ? list.filter(part => isObject(part) && typeof part.text === 'string').map(part => part.text).join('\n\n') : ''
  const summary = join(item.summary)
  const content = join(item.content)
  return kind === 'content' ? content || summary : summary || content
}

/** @param {unknown} value */
function argumentsText(value) {
  if (typeof value === 'string') return value
  return value === undefined || value === null ? '' : JSON.stringify(value)
}

/**
 * 一次响应的翻译状态。块在第一次出现时开启；block-end 一律等终止事件到了再发，内容以终止输出为准——
 * DSH 的组装器「第一次关闭为准」，提前关掉的块就再也改不了（grok-build-wire.md 第二份回查）。
 */
class ResponseTranslator {
  /**
   * @param {string | undefined} model 请求里的线上模型名，记进 replayState
   * @param {readonly string[]} [secrets] 这次请求带的令牌（流里的错误文字若回显，先抹掉）
   */
  constructor(model, secrets = []) {
    this.model = model
    this.secrets = secrets
    this.nextIndex = 0
    /** @type {OpenBlock[]} */
    this.blocks = []
    /** @type {Map<string, OpenBlock>} */
    this.byKey = new Map()
    this.done = false
  }

  /** @param {OpenBlock['type']} type @param {string[]} keys */
  #open(type, keys) {
    /** @type {OpenBlock} */
    const block = { index: this.nextIndex++, type, parts: [] }
    this.blocks.push(block)
    for (const key of keys) if (!this.byKey.has(type + ':' + key)) this.byKey.set(type + ':' + key, block)
    return block
  }

  /** @param {OpenBlock['type']} type @param {string[]} keys */
  #find(type, keys) {
    for (const key of keys) {
      const block = this.byKey.get(type + ':' + key)
      if (block !== undefined) return block
    }
    return undefined
  }

  /**
   * @param {SseEvent} frame
   * @param {{ touch(): void }} liveness
   * @returns {Generator<any>} DSH StreamChunk
   */
  *frame(frame, liveness) {
    const data = frame.data
    if (data.length < 16 && data.trim() === '[DONE]') {
      throw new GrokWireError('Grok 的流在终止事件之前就结束了（[DONE]）', 'STREAM_CLOSED')
    }
    if (frame.event === 'response.doom_loop_check') return
    /** @type {unknown} */
    let payload
    try {
      payload = JSON.parse(data)
    } catch (error) {
      throw new GrokWireError('Grok 的流里有一帧不是 JSON', 'MALFORMED_RESPONSE', { cause: error })
    }
    if (!isObject(payload)) throw new GrokWireError('Grok 的流里有一帧不是 JSON 对象', 'MALFORMED_RESPONSE')
    if (typeof payload.type !== 'string' && payload.error !== undefined) throw GrokWireError.fromFailure(mapStreamError(payload, this.secrets))
    const type = typeof payload.type === 'string' ? payload.type : frame.event
    if (type === undefined || HEARTBEAT_TYPES.has(type)) return
    switch (type) {
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        yield* this.#textDelta(payload, liveness)
        return
      case 'response.reasoning_summary_text.delta':
        yield* this.#reasoningDelta(payload, 'summary', liveness)
        return
      case 'response.reasoning_text.delta':
        yield* this.#reasoningDelta(payload, 'content', liveness)
        return
      case 'response.output_item.added':
        liveness.touch()
        yield* this.#itemAdded(payload)
        return
      case 'response.function_call_arguments.delta':
        yield* this.#argumentsDelta(payload, liveness)
        return
      case 'response.completed':
        yield* this.#terminal(payload, 'completed')
        return
      case 'response.incomplete':
        yield* this.#terminal(payload, 'incomplete')
        return
      case 'response.failed':
        throw GrokWireError.fromFailure(mapStreamError(isObject(payload.response) && isObject(payload.response.error) ? payload.response.error : payload, this.secrets))
      case 'error':
        throw GrokWireError.fromFailure(mapStreamError(payload, this.secrets))
      default:
        // 不认识的事件（新版本可能会加）不报错，但说明它还在产出。
        liveness.touch()
        return
    }
  }

  /** @param {Record<string, any>} payload @param {{ touch(): void }} liveness */
  *#textDelta(payload, liveness) {
    const delta = payload.delta
    if (typeof delta !== 'string' || delta === '') return
    liveness.touch()
    const keys = itemKeys(payload)
    let block = this.#find('text', keys)
    if (block === undefined) {
      block = this.#open('text', keys)
      yield { type: 'block-start', index: block.index, blockType: 'text' }
    }
    block.parts.push(delta)
    yield { type: 'text-delta', index: block.index, text: delta }
  }

  /** @param {Record<string, any>} payload @param {'summary' | 'content'} kind @param {{ touch(): void }} liveness */
  *#reasoningDelta(payload, kind, liveness) {
    const delta = payload.delta
    if (typeof delta !== 'string' || delta === '') return
    liveness.touch()
    const keys = itemKeys(payload)
    let block = this.#find('reasoning', keys)
    if (block === undefined) {
      block = this.#open('reasoning', keys)
      block.kind = kind
      yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
    }
    let text = delta
    if (kind === 'summary') {
      const summaryIndex = Number.isSafeInteger(payload.summary_index) ? payload.summary_index : 0
      // 摘要分段时与终止输出的拼法一致（段间空一行），免得两段话粘在一起。
      if (block.summaryIndex !== undefined && summaryIndex !== block.summaryIndex && block.parts.length > 0) text = '\n\n' + delta
      block.summaryIndex = summaryIndex
    }
    block.parts.push(text)
    yield { type: 'reasoning-delta', index: block.index, text }
  }

  /** @param {Record<string, any>} payload */
  *#itemAdded(payload) {
    const item = payload.item
    if (!isObject(item) || item.type !== 'function_call') return
    const callId = nonEmptyString(item.call_id) ?? nonEmptyString(item.id)
    if (callId === undefined) return
    const keys = itemKeys(payload)
    if (nonEmptyString(item.id) !== undefined) keys.push('i' + item.id)
    if (this.#find('tool-call', keys) !== undefined) return
    const block = this.#open('tool-call', keys)
    block.callId = callId
    block.name = typeof item.name === 'string' ? item.name : ''
    const initial = typeof item.arguments === 'string' ? item.arguments : ''
    block.parts.push(initial)
    yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: block.index, id: callId, name: block.name, argumentsDelta: initial }
  }

  /** @param {Record<string, any>} payload @param {{ touch(): void }} liveness */
  *#argumentsDelta(payload, liveness) {
    const delta = payload.delta
    if (typeof delta !== 'string' || delta === '') return
    liveness.touch()
    const block = this.#find('tool-call', itemKeys(payload))
    // 没有先来 output_item.added 的参数片段：Grok Build 也是丢掉，工具调用以终止输出为准。
    if (block === undefined || block.callId === undefined) return
    block.parts.push(delta)
    yield { type: 'tool-call-delta', index: block.index, id: block.callId, argumentsDelta: delta }
  }

  /**
   * 终止事件：按终止输出给每个块定稿（先按输出位置、再按项 id、最后按出现顺序配对），
   * 只出现在终止输出里的工具调用与文字另开新块；然后是用量与 finish。
   * @param {Record<string, any>} payload
   * @param {'completed' | 'incomplete'} eventKind
   */
  *#terminal(payload, eventKind) {
    this.done = true
    const response = isObject(payload.response) ? payload.response : {}
    const status = response.status === 'completed' || response.status === 'incomplete' ? response.status : eventKind
    const output = Array.isArray(response.output) ? response.output : []
    /** @type {Map<OpenBlock, Block>} */
    const finals = new Map()
    /** @type {{ at: number, block: Block }[]} */
    const fresh = []
    /** @type {{ at: number, type: 'text' | 'reasoning', text: string, block: Block }[]} */
    const unpaired = []
    /** @type {Record<string, unknown>[]} */
    const replay = []
    /** @type {string[]} */
    const callIds = []
    /** @param {OpenBlock | undefined} block */
    const free = (block) => block !== undefined && !finals.has(block) ? block : undefined

    for (let at = 0; at < output.length; at++) {
      const item = output[at]
      if (!isObject(item)) continue
      const keys = ['o' + at, ...(nonEmptyString(item.id) === undefined ? [] : ['i' + item.id])]
      if (item.type === 'function_call') {
        const id = nonEmptyString(item.call_id) ?? nonEmptyString(item.id)
        if (id === undefined) throw new GrokWireError('Grok 的终止输出里有一个工具调用没有 call_id', 'MALFORMED_RESPONSE')
        callIds.push(id)
        const block = { type: 'tool-call', id, name: typeof item.name === 'string' ? item.name : '', arguments: argumentsText(item.arguments) }
        const open = free(this.blocks.find(candidate => candidate.type === 'tool-call' && candidate.callId === id)) ?? free(this.#find('tool-call', keys))
        if (open !== undefined) finals.set(open, block)
        else fresh.push({ at, block })
      } else if (item.type === 'message') {
        const text = messageText(item)
        if (text === undefined) continue
        const open = free(this.#find('text', keys))
        if (open !== undefined) finals.set(open, { type: 'text', text })
        else unpaired.push({ at, type: 'text', text, block: { type: 'text', text } })
      } else if (item.type === 'reasoning') {
        if (replayableReasoning(item)) replay.push(replayReasoningItem(item))
        const open = free(this.#find('reasoning', keys))
        if (open !== undefined) finals.set(open, { type: 'reasoning', text: reasoningText(item, open.kind) || open.parts.join('') })
        else {
          const text = reasoningText(item, 'summary')
          if (text !== '') unpaired.push({ at, type: 'reasoning', text, block: { type: 'reasoning', text } })
        }
      } else if (BACKEND_ITEM_TYPES.has(item.type)) {
        replay.push(replayItem(item))
      }
    }
    // 流里的项 id 与终止输出可能不一致（Grok Build 自己的样例就是这样），位置也可能错开：按出现顺序把剩下的配上。
    for (const entry of unpaired) {
      const open = this.blocks.find(candidate => candidate.type === entry.type && !finals.has(candidate))
      if (open !== undefined) {
        if (entry.type === 'reasoning') entry.block.text = reasoningText(output[entry.at], open.kind) || entry.text
        finals.set(open, entry.block)
      } else if (entry.text !== '') {
        fresh.push({ at: entry.at, block: entry.block })
      }
    }
    // 流里开了、终止输出里却没有的工具调用：被截断的半截调用，绝不能交给 DSH 去执行。
    const orphans = this.blocks.filter(block => block.type === 'tool-call' && !finals.has(block))
    for (const block of this.blocks) {
      if (finals.has(block)) continue
      const text = block.parts.join('')
      finals.set(block, block.type === 'tool-call'
        ? { type: 'tool-call', id: /** @type {string} */ (block.callId), name: block.name ?? '', arguments: text }
        : { type: block.type, text })
    }
    fresh.sort((a, b) => a.at - b.at)

    const hasCalls = callIds.length > 0
    const hasText = [...finals.values(), ...fresh.map(entry => entry.block)].some(block => block.type === 'text' && block.text !== '')
    const usage = mapUsage(response.usage)
    /** @type {any} */
    let reason
    /** @type {GrokWireError | undefined} */
    let failure
    if (status === 'incomplete') {
      const why = isObject(response.incomplete_details) ? response.incomplete_details.reason : undefined
      // 有完整的工具调用就按工具调用收尾（DSH 在 max-tokens 下会丢掉工具调用）；
      // 但若还有被截断的半截调用，整批都不可信，按截断收尾，由 DSH 丢掉全部工具调用。
      if (hasCalls && orphans.length === 0) reason = { kind: 'tool-calls' }
      else if (why === 'content_filter') failure = new GrokWireError('Grok 的内容过滤截断了这次回答', 'CONTENT_REFUSED')
      // max_output_tokens、max_time_limit、max_prompt_tokens 以及没写原因的，都按截断处理（与 Grok Build 相同）。
      else reason = { kind: 'max-tokens' }
    } else if (orphans.length > 0) {
      failure = new GrokWireError('Grok 流里开始的工具调用没有出现在终止输出里', 'MALFORMED_RESPONSE')
    } else if (hasCalls) {
      reason = { kind: 'tool-calls' }
    } else if (hasText) {
      reason = { kind: 'stop' }
    } else {
      failure = new GrokWireError('Grok 这次回答是空的（没有文字也没有工具调用）', 'EMPTY_RESPONSE')
    }
    if (failure !== undefined) {
      if (usage !== undefined) yield { type: 'usage', usage }
      throw failure
    }

    for (const block of this.blocks) yield { type: 'block-end', index: block.index, block: finals.get(block) }
    for (const { block } of fresh) {
      const index = this.nextIndex++
      yield { type: 'block-start', index, blockType: block.type }
      if (block.type === 'tool-call') yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
      else yield { type: block.type === 'text' ? 'text-delta' : 'reasoning-delta', index, text: block.text }
      yield { type: 'block-end', index, block }
    }
    if (usage !== undefined) yield { type: 'usage', usage }
    const model = this.model ?? nonEmptyString(response.model)
    yield {
      type: 'finish',
      reason,
      // 只放响应级的状态、不放逐块条目：逐块条目数一旦与块数对不上，DSH 会把整份丢掉。
      ...(replay.length > 0 && model !== undefined
        ? { replayState: { response: { v: REPLAY_STATE_VERSION, model, items: replay, calls: callIds } } }
        : {}),
    }
  }
}

// ── 资源 ────────────────────────────────────────────────────────────────────

/** @type {CleanupReporter} */
function defaultReport(error, step) {
  const detail = error instanceof Error ? error.message : String(error)
  process.emitWarning(`Grok 请求收尾时「${step}」失败：${detail}`, { code: 'FORGE_GROK_CLEANUP' })
}

/** @param {unknown} error */
function describeTransport(error) {
  const cause = /** @type {any} */ (error)?.cause
  const code = nonEmptyString(cause?.code) ?? nonEmptyString(/** @type {any} */ (error)?.code)
  if (code !== undefined) return code
  return nonEmptyString(cause?.message) ?? nonEmptyString(/** @type {any} */ (error)?.message) ?? '未知原因'
}

/**
 * 一次请求的全部句柄：自己的 AbortController、调用方信号上的一个监听、空闲计时器、响应体读取器。
 * 取消与超时都直接取消读取器并中止请求，所以挂着的 read 会立刻醒来；close() 是四种退出共用的唯一收尾，
 * 每一步独立执行，失败交给 report 而不是吞掉。
 */
class TurnResources {
  /**
   * @param {{ signal?: AbortSignal, idleTimeoutMs: number, report: CleanupReporter, onHalt?: (kind: 'aborted' | 'timeout') => void }} options
   */
  constructor(options) {
    this.callerSignal = options.signal
    this.idleTimeoutMs = options.idleTimeoutMs
    this.report = options.report
    this.onHalt = options.onHalt
    this.controller = new AbortController()
    /** @type {ReadableStreamDefaultReader<Uint8Array> | undefined} */
    this.reader = undefined
    this.readerSettled = false
    /** @type {Promise<void> | undefined} */
    this.cancelling = undefined
    /** @type {'aborted' | 'timeout' | undefined} */
    this.stop = undefined
    /** @type {unknown} */
    this.stopReason = undefined
    this.listening = false
    this.onAbort = () => this.halt('aborted', this.callerSignal?.reason)
    this.timer = setTimeout(() => this.halt('timeout'), this.idleTimeoutMs)
    if (this.callerSignal?.aborted) {
      this.halt('aborted', this.callerSignal.reason)
    } else if (this.callerSignal !== undefined) {
      this.callerSignal.addEventListener('abort', this.onAbort, { once: true })
      this.listening = true
    }
  }

  /** 有内容到达：重新计空闲时间。 */
  touch() {
    if (this.stop === undefined) this.timer.refresh()
  }

  /** @param {'aborted' | 'timeout'} kind @param {unknown} [reason] */
  halt(kind, reason) {
    if (this.stop !== undefined) return
    this.stop = kind
    this.stopReason = reason
    // 能同步做的收尾现在就做：即使调用方从此再也不碰这个迭代器，连接、计时器和监听也都放掉了。
    this.#step('停止计时器', () => clearTimeout(this.timer))
    this.#detach()
    void this.cancelReader(this.stopError())
    this.#step('中止请求', () => this.controller.abort(this.stopError()))
    // 调用方若已不再拉这个迭代器，它自己的收尾永远不会跑：让它借这个时机放掉它挂在别处的东西（比如选号）。
    const onHalt = this.onHalt
    if (onHalt !== undefined) this.#step('通知已停止', () => onHalt(kind))
  }

  #detach() {
    if (!this.listening) return
    this.listening = false
    this.#step('移除取消监听', () => this.callerSignal?.removeEventListener('abort', this.onAbort))
  }

  /** @param {string} step @param {() => void} action */
  #step(step, action) {
    try {
      action()
    } catch (error) {
      this.report(error, step)
    }
  }

  stopError() {
    if (this.stop === 'timeout') {
      return new GrokWireError(`Grok 在 ${Math.round(this.idleTimeoutMs / 1000)} 秒内没有任何输出`, 'TIMEOUT')
    }
    return new GrokWireError('请求已取消', 'ABORTED', this.stopReason === undefined ? {} : { cause: this.stopReason })
  }

  check() {
    if (this.stop !== undefined) throw this.stopError()
  }

  /**
   * 先接上读取器再检查是否已停：fetch 在我们停下之后才返回时，响应体也要由收尾取消掉。
   * @param {ReadableStream<Uint8Array> | null | undefined} body
   */
  attach(body) {
    if (body !== null && body !== undefined) this.reader = body.getReader()
    this.check()
    return this.reader !== undefined
  }

  /** @returns {Promise<Uint8Array | undefined>} 结束时是 undefined */
  async read() {
    this.check()
    const reader = /** @type {ReadableStreamDefaultReader<Uint8Array>} */ (this.reader)
    /** @type {ReadableStreamReadResult<Uint8Array>} */
    let result
    try {
      result = await reader.read()
    } catch (error) {
      this.readerSettled = true
      throw this.failure(error)
    }
    this.check()
    if (result.done) {
      this.readerSettled = true
      return undefined
    }
    const value = result.value
    if (value instanceof Uint8Array) return value
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    throw new GrokWireError('Grok 的响应体不是字节流', 'MALFORMED_RESPONSE')
  }

  /** 读取或连接失败：先看是不是我们自己停的，否则就是网络问题。@param {unknown} error */
  failure(error) {
    if (this.stop !== undefined) {
      const stopped = this.stopError()
      return new GrokWireError(stopped.message, stopped.code, { cause: this.stopReason ?? error })
    }
    if (error instanceof GrokWireError) return error
    return new GrokWireError(`与 Grok 的连接中断：${describeTransport(error)}`, 'TRANSPORT', { cause: error })
  }

  /** 取消读取器只做一次；已经读完或已经出错的流不再取消（那只会拿回旧错误）。@param {unknown} reason */
  cancelReader(reason) {
    const reader = this.reader
    if (reader === undefined || this.readerSettled) return Promise.resolve()
    if (this.cancelling !== undefined) return this.cancelling
    this.cancelling = reader.cancel(reason).then(
      () => undefined,
      (error) => this.report(error, '取消读取器'),
    )
    return this.cancelling
  }

  async close() {
    this.#step('停止计时器', () => clearTimeout(this.timer))
    this.#detach()
    const ending = new GrokWireError('请求已结束', 'ABORTED')
    await this.cancelReader(ending)
    const reader = this.reader
    this.reader = undefined
    if (reader !== undefined) this.#step('释放读取器', () => reader.releaseLock())
    this.#step('中止请求', () => {
      if (!this.controller.signal.aborted) this.controller.abort(ending)
    })
  }
}

/**
 * 非 2xx 的响应体按上限读出来，剩下的不读（收尾时取消）。状态码已经到手，错误体只等 timeoutMs：
 * 体发了一半就停住时，用已经读到的那一段——不能让空闲计时器把它变成一个不带状态码的 TIMEOUT
 * （那样 401 就不会触发刷新重发，429 的 Retry-After 与额度判断也丢了）。
 * @param {TurnResources} resources
 * @param {ReadableStream<Uint8Array> | null} body
 * @param {number} maxBytes
 * @param {number} timeoutMs
 */
async function readCappedText(resources, body, maxBytes, timeoutMs) {
  if (!resources.attach(body)) return ''
  const decoder = new TextDecoder()
  /** @type {string[]} */
  const pieces = []
  let total = 0
  // 取消读取器会让挂着的 read 以「读完」醒来。
  const timer = setTimeout(() => { void resources.cancelReader(new GrokWireError('Grok 的错误体没在时限内读完', 'TIMEOUT')) }, timeoutMs)
  try {
    while (total < maxBytes) {
      /** @type {Uint8Array | undefined} */
      let chunk
      try {
        chunk = await resources.read()
      } catch (error) {
        // 调用方取消照常抛出；空闲超时或连接断了，已经读到的就是全部。
        if (resources.stop === 'aborted') throw error
        break
      }
      if (chunk === undefined) break
      resources.touch()
      const take = chunk.length > maxBytes - total ? chunk.subarray(0, maxBytes - total) : chunk
      pieces.push(decoder.decode(take, { stream: true }))
      total += take.length
    }
  } finally {
    clearTimeout(timer)
  }
  pieces.push(decoder.decode())
  return pieces.join('')
}

/**
 * 200 的响应体读完了却一个事件都没有：多半是把错误当成 JSON 发回来了（或者标错了类型的别的东西）。
 * @param {Response} response
 * @param {Uint8Array[]} head 开头那一段原文
 * @param {readonly string[]} secrets
 */
function notEventStream(response, head, secrets) {
  const text = redact(new TextDecoder().decode(Buffer.concat(head)), secrets)
  const contentType = headerValue(response.headers, 'content-type') ?? '没有 Content-Type'
  /** @type {unknown} */
  let value
  try {
    value = JSON.parse(text)
  } catch {
    value = undefined
  }
  if (isObject(value) && (value.error !== undefined || value.code !== undefined || typeof value.message === 'string')) {
    const failure = mapStreamError(value)
    const said = failure.message.replace(/^Grok 在生成途中报错/, 'Grok 报错')
    return new GrokWireError(`${said}（HTTP ${response.status} 的响应是错误体，不是事件流）`, failure.code, { status: response.status })
  }
  const said = userText(text)
  return new GrokWireError(`Grok 返回的不是事件流（${contentType}）${said === '' ? '' : '：' + said}`, 'MALFORMED_RESPONSE', { status: response.status })
}

/**
 * @param {Response} response
 * @param {TurnResources} resources
 * @param {{ model?: string, maxFrameBytes?: number, maxErrorBodyBytes?: number, errorBodyTimeoutMs?: number, secrets?: readonly string[] }} options
 * @returns {AsyncGenerator<any>}
 */
async function* translateResponse(response, resources, options) {
  const maxErrorBodyBytes = options.maxErrorBodyBytes ?? DEFAULT_MAX_ERROR_BODY_BYTES
  const secrets = options.secrets ?? []
  if (!response.ok) {
    const text = await readCappedText(resources, response.body, maxErrorBodyBytes, options.errorBodyTimeoutMs ?? DEFAULT_ERROR_BODY_TIMEOUT_MS)
    throw GrokWireError.fromFailure(mapHttpError(response.status, response.headers, text, secrets))
  }
  // 不看 Content-Type：Grok Build、OpenClaw、Shunt 都直接按 SSE 读 200 的响应体，代理标错类型也照样能用。
  if (!resources.attach(response.body)) throw new GrokWireError('Grok 返回了空的响应体', 'STREAM_CLOSED')
  const parser = new SseParser({ maxFrameBytes: options.maxFrameBytes })
  const translator = new ResponseTranslator(options.model, secrets)
  // 第一个事件出来之前留着开头一小段原文（拷贝，不引用上游的块），读完都没有事件时据此给出像样的错误；有了事件就丢掉。
  /** @type {Uint8Array[] | null} */
  let head = []
  let headBytes = 0
  // 一次只从上游读一块，这一块里的事件交完、下游又要下一个时才读下一块；中间没有队列。
  while (true) {
    const chunk = await resources.read()
    if (head !== null && chunk !== undefined && headBytes < maxErrorBodyBytes) {
      const take = chunk.slice(0, maxErrorBodyBytes - headBytes)
      head.push(take)
      headBytes += take.length
    }
    const frames = chunk === undefined ? parser.end() : parser.push(chunk)
    for (const frame of frames) {
      head = null
      for (const output of translator.frame(frame, resources)) yield output
      if (translator.done) return
    }
    if (chunk === undefined) {
      if (head !== null && headBytes > 0) throw notEventStream(response, head, secrets)
      throw new GrokWireError('Grok 的流在终止事件之前就断了', 'STREAM_CLOSED')
    }
  }
}

/**
 * 把一个已经拿到的响应翻成 DSH 块。读取器、计时器和 signal 上的监听都在这里收尾；
 * 请求本身（fetch 与它的 AbortController）归调用方。
 * @param {Response} response
 * @param {{ signal?: AbortSignal, idleTimeoutMs?: number, model?: string, maxFrameBytes?: number, maxErrorBodyBytes?: number, errorBodyTimeoutMs?: number, secrets?: readonly string[], report?: CleanupReporter }} [options]
 * @returns {AsyncGenerator<any, void, unknown>} DSH StreamChunk
 */
export async function* streamResponse(response, options = {}) {
  const resources = new TurnResources({
    signal: options.signal,
    idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    report: options.report ?? defaultReport,
  })
  try {
    yield* translateResponse(response, resources, options)
  } finally {
    await resources.close()
  }
}

/**
 * 发出一次请求并逐块交出 DSH 块，这次请求的全部资源都归它：每次请求自己的 AbortController（调用方的 signal
 * 从不直接交给 fetch，也不和别的信号合并）、调用方 signal 上只加一次并在收尾时摘掉的监听、读取器、
 * 正常结束 / 调用方 return() / 抛错 / 取消四种退出共用的一个收尾，以及按上限读或直接取消的错误体。
 * 第一次 next() 时才发请求。401 以带 status 401 的 AUTH 失败抛出，且一定发生在第一个块之前。
 * @param {object} input
 * @param {typeof globalThis.fetch} [input.fetch]
 * @param {GrokRequest} input.request buildRequest 的结果
 * @param {AbortSignal} [input.signal] 调用方的取消信号（可以是长期存活、跨很多回合的那种）
 * @param {number} [input.idleTimeoutMs] 等响应头、以及两次有内容的事件之间最多等多久
 * @param {number} [input.maxFrameBytes]
 * @param {number} [input.maxErrorBodyBytes]
 * @param {number} [input.errorBodyTimeoutMs] 非 2xx 时错误体最多等多久（缺省 5 秒）
 * @param {CleanupReporter} [input.report] 收尾步骤失败时的去处；缺省发 process 警告
 * @param {(kind: 'aborted' | 'timeout') => void} [input.onHalt] 取消或空闲超时的那一刻同步调用（不论调用方还在不在拉）
 * @returns {AsyncGenerator<any, void, unknown>} DSH StreamChunk
 */
export async function* streamTurn(input) {
  const fetchImpl = input.fetch ?? globalThis.fetch
  const request = input.request
  if (input.signal?.aborted) throw new GrokWireError('请求已取消', 'ABORTED', { cause: input.signal.reason })
  // 服务端若在错误文字里回显令牌，进错误信息之前抹掉。
  const bearer = headerValue(request.headers, 'authorization')?.replace(/^Bearer\s+/i, '')
  const secrets = bearer === undefined || bearer === '' ? [] : [bearer]
  const resources = new TurnResources({
    signal: input.signal,
    idleTimeoutMs: input.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    report: input.report ?? defaultReport,
    ...(input.onHalt === undefined ? {} : { onHalt: input.onHalt }),
  })
  try {
    /** @type {Response} */
    let response
    try {
      response = await fetchImpl(request.url, {
        method: 'POST',
        headers: request.headers,
        body: request.body,
        signal: resources.controller.signal,
        redirect: 'error',
      })
    } catch (error) {
      throw resources.failure(error)
    }
    resources.touch()
    yield* translateResponse(response, resources, {
      model: request.model,
      maxFrameBytes: input.maxFrameBytes,
      maxErrorBodyBytes: input.maxErrorBodyBytes,
      errorBodyTimeoutMs: input.errorBodyTimeoutMs,
      secrets,
    })
  } finally {
    await resources.close()
  }
}
