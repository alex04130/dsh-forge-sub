// providers/responses/errors：Responses 线上格式的失败类型，以及解析服务端错误时共用的小工具。
//
// 从 providers/grok/wire.js 分叉（chatgpt-native-wire.md 第 7.2 节）：复制后参数化，Grok 暂不迁，先只给 ChatGPT 用。
// 两份并存期间，泄露与收尾的修复两边同改。
//
// DSH 只信「自有数据属性 code 与 failure 相互一致」的错误（dsh-llm-seam.md §6），所以两者都在构造时定成不可改的自有属性。
// 本文件不发网络、不读配置、不写日志；任何令牌都不进错误文字。

/** Retry-After 与「try again in Xs」最多照办这么久（DSH 的 normal 重试策略 maxDelayMs 同值）。 */
export const RETRY_AFTER_CAP_MS = 120_000
/** 服务端文字进错误信息时最多留这么多字。 */
export const USER_TEXT_LIMIT = 280

/**
 * @typedef {{ message: string, code: string, status?: number, providerRetryAfterMs?: number, requestId?: string }} WireFailure
 *   DSH 的 LlmFailure 里本模块会填的字段
 * @typedef {{ message: string, code: string, type: string, param: string, fields: Record<string, any> }} ErrorBody
 *   解析后的错误体；fields 是错误对象本身（resets_at、plan_type 之类从这里取）
 */

/**
 * Responses 核心抛出的唯一错误类型。各家各派生一个子类（名字随子类），核心经方言里的构造函数造错误，
 * 所以 instanceof 子类在核心抛出的错误上同样成立。
 */
export class ResponsesWireError extends Error {
  /**
   * @param {string} message 给人看的说明（不含任何令牌）
   * @param {string} code DSH 失败码，如 AUTH、RATE_LIMIT、HTTP_403
   * @param {{ status?: number, providerRetryAfterMs?: number, requestId?: string, cause?: unknown }} [options]
   */
  constructor(message, code, options = {}) {
    const text = typeof message === 'string' && message !== '' ? message : '请求失败'
    const failureCode = typeof code === 'string' && code !== '' ? code : 'UNKNOWN'
    super(text, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = new.target.name
    /** @type {WireFailure} */
    const failure = { message: text, code: failureCode }
    const status = options.status
    if (Number.isInteger(status) && /** @type {number} */ (status) >= 100 && /** @type {number} */ (status) <= 599) failure.status = status
    const after = options.providerRetryAfterMs
    if (Number.isFinite(after) && /** @type {number} */ (after) > 0) failure.providerRetryAfterMs = Math.round(/** @type {number} */ (after))
    if (typeof options.requestId === 'string' && options.requestId !== '') failure.requestId = options.requestId
    Object.defineProperty(this, 'code', { value: failureCode, enumerable: true, writable: false, configurable: false })
    Object.defineProperty(this, 'failure', { value: Object.freeze(failure), enumerable: true, writable: false, configurable: false })
  }

  /**
   * 由一份失败描述造错误；在子类上调用就造子类。
   * @param {WireFailure} failure
   * @param {{ cause?: unknown }} [options]
   */
  static fromFailure(failure, options = {}) {
    return new this(failure.message, failure.code, { ...failure, ...options })
  }
}

/** @param {unknown} value @returns {value is Record<string, any>} */
export function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value @returns {string | undefined} */
export function nonEmptyString(value) {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * 取一个响应头（Headers 或普通对象都认，名字按小写比）。
 * @param {any} headers @param {string} name 小写的头名
 * @returns {string | undefined}
 */
export function headerValue(headers, name) {
  if (headers === null || headers === undefined) return undefined
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined
  if (typeof headers === 'object') {
    for (const key of Object.keys(headers)) if (key.toLowerCase() === name) return String(headers[key])
  }
  return undefined
}

/**
 * 抹掉服务端文字里回显的秘密。必须在截短之前做：截短后只剩前一截，整串匹配就认不出来了。
 * @param {string} text @param {readonly (string | undefined)[]} secrets
 */
export function redact(text, secrets) {
  let out = text
  for (const secret of secrets) if (typeof secret === 'string' && secret.length >= 8 && out.includes(secret)) out = out.split(secret).join('…')
  return out
}

/** 服务端文字进错误信息前：去掉控制字符、截短；网页（多半是 Cloudflare 拦截页）不往外倒。@param {string} text */
export function userText(text) {
  const trimmed = text.trim()
  if (trimmed === '' || isHtml(trimmed)) return ''
  const flat = trimmed.replace(/[\u0000-\u001f\u007f]+/g, ' ')
  return flat.length > USER_TEXT_LIMIT ? flat.slice(0, USER_TEXT_LIMIT) + '…' : flat
}

/** 是不是一张网页。@param {string} text */
export function isHtml(text) {
  return /^\s*<(?:!doctype|html|head|body|\?xml)/i.test(text)
}

/** @param {unknown} raw */
const codeText = (raw) => (typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '')

/**
 * 错误体的几种写法：{error:{message,type,code,param,…}}、{detail:"文字"}、{detail:{code,message}}、{code,error:"文字"}、
 * {message}、裸字符串、套了一层的 JSON 字符串。不是 JSON 的整段当作说明（网页另由 userText 挡掉）。
 * @param {string} text
 * @returns {ErrorBody}
 */
export function parseErrorBody(text) {
  /** @type {unknown} */
  let value
  try {
    value = JSON.parse(text)
    if (typeof value === 'string' && /^\s*[{"]/.test(value)) value = JSON.parse(value)
  } catch {
    return { message: text, code: '', type: '', param: '', fields: {} }
  }
  if (typeof value === 'string') return { message: value, code: '', type: '', param: '', fields: {} }
  if (!isObject(value)) return { message: '', code: '', type: '', param: '', fields: {} }
  if (isObject(value.error)) {
    const error = value.error
    return { message: String(error.message ?? ''), code: codeText(error.code), type: codeText(error.type), param: codeText(error.param), fields: error }
  }
  if (isObject(value.detail)) {
    const detail = value.detail
    return { message: String(detail.message ?? ''), code: codeText(detail.code), type: codeText(detail.type), param: '', fields: detail }
  }
  if (typeof value.error === 'string') return { message: value.error, code: codeText(value.code), type: '', param: '', fields: value }
  return { message: String(value.message ?? value.detail ?? ''), code: codeText(value.code), type: codeText(value.type), param: codeText(value.param), fields: value }
}

// 与 DSH isContextWindowExceededError 同一组措辞（不能 import DSH，只好照抄），外加 OpenAI 与 xAI 的错误码。
const CONTEXT_PATTERNS = [
  /(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-](?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])/i,
  /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i,
  /\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?(?:model(?:'s)?\s+)?context(?:\s+window)?\b/i,
  /\b(?:input|prompt|request)\s+(?:is\s+)?too\s+(?:long|large)\s+for\s+(?:this|the)\s+model\b/i,
  /\b(?:input|prompt|request|messages?)\b.{0,40}\b(?:exceed(?:s|ed)?|overflows?|is\s+larger\s+than)\b.{0,40}\b(?:the\s+)?(?:model(?:'s)?\s+)?context(?:\s+(?:length|window))?\b/i,
  /\bprompt is too long\b/i,
  /\b(?:exceed_context_size_error|context_length_exceeded|context_window_exceeded|model_context_window_exceeded)\b/i,
]

/** 这段错误文字（码、类型、说明拼在一起）是不是在说上下文超长。@param {string} detail */
export function isContextOverflow(detail) {
  return CONTEXT_PATTERNS.some(pattern => pattern.test(detail))
}

/**
 * Retry-After 头：只认整数秒（HTTP 日期不认），上限 cap。
 * @param {any} headers @param {number} [cap]
 * @returns {number | undefined} 毫秒
 */
export function retryAfterHeaderMs(headers, cap = RETRY_AFTER_CAP_MS) {
  const raw = headerValue(headers, 'retry-after')
  if (raw === undefined || !/^\s*\d+\s*$/.test(raw)) return undefined
  const seconds = Number(raw.trim())
  return seconds > 0 ? Math.min(seconds * 1000, cap) : undefined
}

/**
 * 说明文字里的「try again in 1.898s / 28ms / 3 seconds」（照 Codex 的正则），上限 cap。
 * @param {string} message @param {number} [cap]
 * @returns {number | undefined} 毫秒
 */
export function tryAgainInMs(message, cap = RETRY_AFTER_CAP_MS) {
  const match = /try again in\s*(\d+(?:\.\d+)?)\s*(s|ms|seconds?)\b/i.exec(message)
  if (match === null) return undefined
  const value = Number(match[1])
  const ms = match[2].toLowerCase() === 'ms' ? value : value * 1000
  return Number.isFinite(ms) && ms > 0 ? Math.min(Math.ceil(ms), cap) : undefined
}

/**
 * 请求的追踪 id：x-request-id、x-oai-request-id、cf-ray 依次取第一个，截到 200 字。
 * @param {any} headers
 */
export function requestIdOf(headers) {
  for (const name of ['x-request-id', 'x-oai-request-id', 'cf-ray']) {
    const value = nonEmptyString(headerValue(headers, name)?.trim().slice(0, 200))
    if (value !== undefined && /^[\x21-\x7e]+$/.test(value)) return value
  }
  return undefined
}
