// providers/grok/catalog：Grok 订阅的模型目录（GET /models）、额度与余额（GET /billing?format=credits）、
// 套餐名（GET /user?include=subscription）。三个都经 cli-chat-proxy 读，头与推理请求同一组身份（不带任何用户标识头）。
//
// 目录按账号缓存 5 分钟，同一账号同时只有一次请求在跑；失败也缓存一会儿（负缓存），
// 免得一个一直失败的目录让每次选模型都打一次上游（旧接入层就是这样把一次 426 放大成满屏请求的）。
// 拿到的 access token 只进 authorization 头；401 先强制刷新一次再重发，403 是套餐或策略门槛，从不刷新。
// 依据：docs/reference/grok-four-way-comparison.md 第 6 节第 14–16 条与回查的更正（零金额是 {}、套餐字段是 subscription_tier）。
import { readBodyBounded } from './oauth.js'
import {
  DEFAULT_BASE_URL, DEFAULT_CLIENT_VERSION, GrokWireError, TOKEN_AUTH_HEADER_VALUE,
  isCliChatProxyUrl, mapHttpError, routesToResponses, trustedRowBaseUrl, userAgent, validateBaseUrl,
} from './wire.js'

export const CATALOG_TTL_MS = 5 * 60_000
export const CATALOG_FAILURE_TTL_MS = 60_000
export const USER_TTL_MS = 60 * 60_000
export const USER_FAILURE_TTL_MS = 10 * 60_000
export const GET_TIMEOUT_MS = 15_000
// 远端行没写上下文窗口时 Grok Build 用这个数。
export const DEFAULT_CONTEXT_WINDOW = 256_000
const MAX_CATALOG_BYTES = 4 * 1024 * 1024
const MAX_JSON_BYTES = 1024 * 1024
const MAX_ERROR_BYTES = 64 * 1024
const MAX_PAGES = 10
const EFFORT_LEVELS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
// 只有 supports_reasoning_effort、没有菜单的旧写法：Grok Build 按这四档放行。
const LEGACY_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh'])
const PERIOD_KINDS = Object.freeze({ USAGE_PERIOD_TYPE_WEEKLY: 'weekly', USAGE_PERIOD_TYPE_MONTHLY: 'monthly', USAGE_PERIOD_TYPE_DAILY: 'rolling' })

/**
 * 归一后的一行目录（wire.buildRequest 直接读它）。
 * @typedef {{
 *   id: string, model: string, name: string, description?: string,
 *   contextWindow: number, maxCompletionTokens?: number,
 *   reasoningEfforts: Array<{ value: string, label?: string, description?: string, default?: boolean }>,
 *   defaultReasoningEffort?: string,
 *   variants?: Array<{ effort: string, model_id: string }>,
 *   reasoningSummary?: string, streamToolCalls?: boolean, apiBackend?: string, baseUrl?: string, temperature?: number,
 *   hidden?: boolean, fallback?: boolean,
 * }} GrokModelRow
 * @typedef {{ read(): Promise<string | undefined>, write(value: string): Promise<void> }} CredentialAccessor
 * @typedef {{ getValid: Function, forceRefresh: Function }} TokenSource
 */

/** @param {unknown} value @returns {value is Record<string, any>} */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
/** @param {...unknown} values */
const firstText = (...values) => {
  for (const value of values) if (typeof value === 'string' && value.trim() !== '') return value.trim()
  return undefined
}
/** @param {unknown} value */
const positiveInt = (value) => (Number.isSafeInteger(value) && /** @type {number} */ (value) > 0 ? /** @type {number} */ (value) : undefined)
/** @param {...unknown} values */
const firstDefined = (...values) => values.find((value) => value !== undefined && value !== null)

/** @param {string} value */
const effortLabel = (value) => value === 'xhigh' ? 'Extra high' : value.charAt(0).toUpperCase() + value.slice(1)

/**
 * 推理档位菜单：字符串或 { value|id, label, description, default }；不认识的档位跳过（与 Grok Build 一致）。
 * @param {unknown} list
 */
function parseEfforts(list) {
  /** @type {GrokModelRow['reasoningEfforts']} */
  const out = []
  if (!Array.isArray(list)) return out
  for (const entry of list) {
    const value = typeof entry === 'string' ? entry : isObject(entry) ? firstText(entry.value, entry.id) : undefined
    if (value === undefined || !EFFORT_LEVELS.has(value) || out.some((option) => option.value === value)) continue
    const label = isObject(entry) ? firstText(entry.label, entry.name) : undefined
    const description = isObject(entry) ? firstText(entry.description) : undefined
    out.push({ value, ...(label === undefined ? {} : { label }), ...(description === undefined ? {} : { description }), ...(isObject(entry) && entry.default === true ? { default: true } : {}) })
  }
  return out
}

/**
 * 一行远端目录 → 归一的行。驼峰、下划线两种写法都认，也认 _meta 里的；读不出模型名、或上下文窗口写着 0 的行丢掉。
 * @param {unknown} raw
 * @returns {GrokModelRow | null}
 */
export function parseModelRow(raw) {
  if (!isObject(raw)) return null
  const meta = isObject(raw._meta) ? raw._meta : {}
  const slug = firstText(raw.model, raw.modelId, raw.model_id, raw.id, meta.model, meta.modelId)
  if (slug === undefined) return null
  const id = firstText(raw.id) ?? slug
  if (id.length > 200 || /[\x00-\x1f\x7f]/.test(id) || slug.length > 200 || /[\x00-\x1f\x7f]/.test(slug)) return null
  const scalar = firstDefined(raw.contextWindow, raw.context_window, meta.contextWindow, meta.totalContextTokens)
  if (scalar === 0) return null
  const listed = [raw.contextWindows, raw.context_windows, meta.contextWindows].find(Array.isArray)
  const contextWindow = positiveInt(scalar) ?? (Array.isArray(listed) ? listed.map(positiveInt).find((value) => value !== undefined) : undefined) ?? DEFAULT_CONTEXT_WINDOW

  // 档位菜单：显式菜单优先；其次 /v1/models 风格的 capabilities；最后是只有 supports_reasoning_effort 的旧写法。
  let efforts = parseEfforts(firstDefined(raw.reasoningEfforts, raw.reasoning_efforts, meta.reasoningEfforts))
  let serverDefault = false
  if (efforts.length === 0 && isObject(raw.capabilities) && Array.isArray(raw.capabilities.reasoning_effort)) {
    const named = firstText(raw.capabilities.default_reasoning_effort)
    efforts = parseEfforts(raw.capabilities.reasoning_effort).map((option) => ({ ...option, ...(option.value === named ? { default: true } : {}) }))
    // 这种菜单没标缺省时不发档位，由服务端自己定。
    serverDefault = !efforts.some((option) => option.default === true)
  }
  if (efforts.length === 0 && firstDefined(raw.supportsReasoningEffort, raw.supports_reasoning_effort, meta.supportsReasoningEffort) === true) {
    efforts = LEGACY_EFFORTS.map((value) => ({ value }))
    serverDefault = true
  }
  const legacyDefault = firstText(raw.reasoningEffort, raw.reasoning_effort, meta.reasoningEffort)
  const defaultEffort = (legacyDefault !== undefined && efforts.some((option) => option.value === legacyDefault) ? legacyDefault : undefined)
    ?? efforts.find((option) => option.default === true)?.value
    ?? (serverDefault ? undefined : efforts[0]?.value)

  /** @type {Array<{ effort: string, model_id: string }>} */
  const variants = []
  if (Array.isArray(raw.variants)) {
    for (const variant of raw.variants) {
      const effort = isObject(variant) ? firstText(variant.effort) : undefined
      const model = isObject(variant) ? firstText(variant.model_id, variant.modelId, variant.model) : undefined
      if (effort !== undefined && model !== undefined && efforts.some((option) => option.value === effort)) variants.push({ effort, model_id: model })
    }
  }
  const maxCompletionTokens = positiveInt(firstDefined(raw.maxCompletionTokens, raw.max_completion_tokens))
  const apiBackend = firstText(raw.apiBackend, raw.api_backend, raw.backend)?.toLowerCase()
  // 行里自带的 baseUrl 只认 https 的 xAI 主机（回环地址也不认）；不认就当没写，令牌不会被送到别处。
  const baseUrl = trustedRowBaseUrl(firstText(raw.baseUrl, raw.base_url))
  const reasoningSummary = firstText(raw.reasoningSummary, raw.reasoning_summary)
  const streamToolCalls = firstDefined(raw.streamToolCalls, raw.stream_tool_calls)
  const temperature = raw.temperature
  const description = firstText(raw.description)
  return {
    id,
    model: slug,
    name: firstText(raw.name) ?? slug,
    ...(description === undefined ? {} : { description }),
    contextWindow,
    ...(maxCompletionTokens === undefined ? {} : { maxCompletionTokens }),
    reasoningEfforts: efforts,
    ...(defaultEffort === undefined ? {} : { defaultReasoningEffort: defaultEffort }),
    ...(variants.length === 0 ? {} : { variants }),
    ...(reasoningSummary === undefined ? {} : { reasoningSummary }),
    ...(typeof streamToolCalls === 'boolean' ? { streamToolCalls } : {}),
    ...(apiBackend === undefined ? {} : { apiBackend }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(typeof temperature === 'number' && Number.isFinite(temperature) ? { temperature } : {}),
    ...(firstDefined(raw.hidden, meta.hidden) === true ? { hidden: true } : {}),
  }
}

/**
 * 一页 /models 响应 → 行与下一页地址。data（或 models）里的行逐行归一，读不出的跳过，同 id 只留第一行。
 * 翻页只跟同源的 next 地址，或 has_more 加游标（next_page_token / nextPageToken / next_cursor / last_id）。
 * @param {unknown} body
 * @param {string} currentUrl
 * @returns {{ rows: GrokModelRow[], next: string | null }}
 */
export function parseModelPage(body, currentUrl) {
  if (!isObject(body)) throw new GrokWireError('Grok 的模型目录不是 JSON 对象', 'MALFORMED_RESPONSE')
  const list = Array.isArray(body.data) ? body.data : Array.isArray(body.models) ? body.models : null
  if (list === null) throw new GrokWireError('Grok 的模型目录里没有 data 列表', 'MALFORMED_RESPONSE')
  /** @type {GrokModelRow[]} */
  const rows = []
  for (const raw of list) {
    const row = parseModelRow(raw)
    if (row !== null && !rows.some((existing) => existing.id === row.id)) rows.push(row)
  }
  const current = new URL(currentUrl)
  const rawNext = firstText(body.next, isObject(body.links) ? body.links.next : undefined)
  if (rawNext !== undefined) {
    try {
      const next = new URL(rawNext, currentUrl)
      if (next.origin === current.origin) return { rows, next: next.href }
    } catch { /* 坏的 next 地址：改看游标 */ }
  }
  if (body.has_more === false) return { rows, next: null }
  const cursor = [['page_token', body.next_page_token], ['pageToken', body.nextPageToken], ['after', body.next_cursor], ['after_id', body.has_more === true ? firstText(body.last_id, body.lastId) : undefined]]
    .find(([, value]) => typeof value === 'string' && value !== '')
  if (cursor === undefined) return { rows, next: null }
  current.searchParams.set(/** @type {string} */ (cursor[0]), /** @type {string} */ (cursor[1]))
  return { rows, next: current.href }
}

/**
 * 内置兜底目录：实时目录拿不到时才用（取自 Grok Build 自带的 default_models.json）。
 * @type {readonly GrokModelRow[]}
 */
export const FALLBACK_MODELS = Object.freeze([
  {
    id: 'grok-4.6', model: 'grok-4.6', name: 'Grok 4.6', context_window: 500000, api_backend: 'responses',
    reasoning_efforts: [
      { value: 'xhigh', label: 'Extra High Effort' },
      { value: 'high', label: 'High Effort', default: true },
      { value: 'medium', label: 'Medium Effort' },
      { value: 'low', label: 'Low Effort' },
    ],
  },
  {
    id: 'grok-4.5', model: 'grok-4.5', name: 'Grok 4.5', context_window: 500000, api_backend: 'responses',
    reasoning_efforts: [
      { value: 'high', label: 'High Effort', default: true },
      { value: 'medium', label: 'Medium Effort' },
      { value: 'low', label: 'Low Effort' },
    ],
  },
].map((raw) => Object.freeze({ .../** @type {GrokModelRow} */ (parseModelRow(raw)), fallback: true })))

/**
 * 这一行能不能走本插件的 Responses 路由（与 wire.buildRequest 同一条规则，照 OpenClaw）：
 * 没写接口的、写 responses / chat / language 的放行，写了别的接口的（chat_completions、messages）不行。
 * @param {GrokModelRow} row
 */
export const usableRow = (row) => routesToResponses(row.apiBackend)

/** 推理档位名：DSH 要非空的显示名。 @param {GrokModelRow['reasoningEfforts'][number]} option */
export const effortName = (option) => option.label ?? effortLabel(option.value)

// ── 额度与套餐 ────────────────────────────────────────────────────────────────

/** @param {unknown} value */
const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : null)

/**
 * 金额字段 { val: 美分 }。proto3 省略零值标量，所以零元是 {}（包装在、val 不在）；包装本身不在才是「不知道」。
 * @param {unknown} field
 * @returns {number | null}
 */
export function cents(field) {
  if (field === undefined || field === null) return null
  if (isObject(field)) return field.val === undefined || field.val === null ? 0 : finite(field.val)
  return finite(field)
}

/** @param {any} body */
const tierOf = (body) => firstText(body?.subscription_tier, body?.subscriptionTier, body?.config?.subscription_tier, body?.config?.subscriptionTier)

/**
 * GET /billing?format=credits 的响应 → 额度窗口、余额、套餐名。
 *   creditUsagePercent：本周期已用的包含额度（0–100）。新格式里它缺席就是 0（proto3 省略零值）：有 currentPeriod、productUsage、
 *   isUnifiedBillingUser，或者没有旧字段而报了计费周期，都算新格式（Shunt 的线上观察：报了周期，缺席的总额度就是已用 0%）。
 *   旧格式（只有 monthlyLimit / used）按「已用 / 上限」算一条本月窗口。
 *   onDemandCap / onDemandUsed 与 productUsage 不进窗口：按产品分的用量与按需额度不挡推理，放进去会把还能用的账号算成用尽。
 *   prepaidBalance：预付余额，美分 → USD。
 * @param {unknown} body
 * @returns {{ windows: Array<{ kind: string, scope?: string, usedPercent: number, resetsAt: string | null, status: null }>, balances?: Record<string, { total: number }>, plan?: string }}
 */
export function parseBilling(body) {
  const config = isObject(body) ? body.config : undefined
  if (!isObject(config)) throw new GrokWireError('Grok 的额度响应里没有 config', 'MALFORMED_RESPONSE')
  /** @type {Array<{ kind: string, scope?: string, usedPercent: number, resetsAt: string | null, status: null }>} */
  const windows = []
  const period = isObject(config.currentPeriod) ? config.currentPeriod : null
  const legacy = config.monthlyLimit !== undefined || config.used !== undefined
  const reportsPeriod = firstText(config.billingPeriodEnd, config.billingPeriodStart) !== undefined
  const modern = period !== null || Array.isArray(config.productUsage) || typeof config.isUnifiedBillingUser === 'boolean' || (reportsPeriod && !legacy)
  const percent = finite(config.creditUsagePercent) ?? (modern ? 0 : null)
  const resetsAt = firstText(period?.end, config.billingPeriodEnd) ?? null
  const kind = PERIOD_KINDS[/** @type {keyof typeof PERIOD_KINDS} */ (period?.type)]
  if (percent !== null) {
    windows.push({ ...(kind === undefined ? { kind: 'unknown', scope: firstText(period?.type) ?? '计费周期' } : { kind }), usedPercent: Math.max(0, percent), resetsAt, status: null })
  }
  // 旧字段只在新字段缺席时用（Grok Build：先看新字段，没有再退回旧的）。
  const limit = cents(config.monthlyLimit)
  const used = cents(config.used)
  if (percent === null && limit !== null && limit > 0 && used !== null) {
    windows.push({ kind: 'monthly', usedPercent: Math.max(0, Math.round((used / limit) * 1000) / 10), resetsAt: firstText(config.billingPeriodEnd) ?? null, status: null })
  }
  const prepaid = cents(config.prepaidBalance)
  const balances = prepaid === null ? undefined : { USD: { total: Math.round(prepaid) / 100 } }
  if (windows.length === 0 && balances === undefined) throw new GrokWireError('Grok 的额度响应里没有可识别的用量', 'MALFORMED_RESPONSE')
  const plan = tierOf(body)
  return { windows, ...(balances === undefined ? {} : { balances }), ...(plan === undefined ? {} : { plan }) }
}

/**
 * GET /user?include=subscription 的响应 → 套餐名与邮箱（只用来显示）。
 * @param {unknown} body
 * @returns {{ plan?: string, email?: string }}
 */
export function parseUser(body) {
  if (!isObject(body)) return {}
  const user = isObject(body.user) ? body.user : body
  const plan = firstText(user.subscriptionTier, user.subscription_tier, isObject(user.subscription) ? user.subscription.tier : undefined)
  const email = firstText(user.email)
  return { ...(plan === undefined ? {} : { plan }), ...(email !== undefined && email.includes('@') && email.length <= 320 ? { email } : {}) }
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

/**
 * 代理上 GET 请求的头：推理同一组身份（令牌认证、客户端版本、模式、User-Agent），不带 x-userid / x-email。
 * X-XAI-Token-Auth 与推理一样只发给 cli-chat-proxy。
 * @param {{ accessToken: string, clientVersion: string, url: string, mode?: 'interactive' | 'headless' }} input
 */
export function proxyHeaders(input) {
  // 头取决于发往哪里：漏了地址就会悄悄少一个代理要的头，宁可当场报错。
  if (typeof input.url !== 'string' || input.url === '') throw new TypeError('proxyHeaders 需要请求地址')
  return {
    authorization: 'Bearer ' + input.accessToken,
    accept: 'application/json',
    ...(isCliChatProxyUrl(input.url) ? { 'x-xai-token-auth': TOKEN_AUTH_HEADER_VALUE } : {}),
    'x-grok-client-version': input.clientVersion,
    'x-grok-client-mode': input.mode ?? 'interactive',
    'user-agent': userAgent(input.clientVersion),
  }
}

/**
 * 发一次 GET 并按上限读完响应体（非 2xx 只读前 64 KiB，其余取消）。有自己的超时，不接调用方的信号：
 * 目录与额度请求是共享的，调用方走开只是不再等。
 * @param {{ fetch: typeof globalThis.fetch, url: string, headers: Record<string, string>, timeoutMs: number, maxBytes: number }} input
 * @returns {Promise<{ status: number, headers: Headers, text: string }>}
 */
export async function proxyGet(input) {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort(new DOMException('Grok 请求超时', 'TimeoutError')) }, input.timeoutMs)
  try {
    /** @type {Response} */
    let response
    try {
      response = await input.fetch(input.url, { method: 'GET', headers: input.headers, redirect: 'error', signal: controller.signal })
    } catch (error) {
      throw new GrokWireError(timedOut ? 'Grok 请求超时' : '连不上 Grok：' + describeCause(error), timedOut ? 'TIMEOUT' : 'TRANSPORT', { cause: error })
    }
    const limit = response.ok ? input.maxBytes : MAX_ERROR_BYTES
    let text = ''
    try {
      text = await readBodyBounded(response, limit)
    } catch (error) {
      if (timedOut) throw new GrokWireError('Grok 请求超时', 'TIMEOUT', { cause: error })
      // 错误体太大或读不出：只靠状态码判断，不影响分类。
      if (response.ok) throw new GrokWireError('Grok 的响应读不出来或超过上限', 'MALFORMED_RESPONSE', { status: response.status, cause: error })
    }
    return { status: response.status, headers: response.headers, text }
  } finally {
    clearTimeout(timer)
  }
}

/** @param {unknown} error */
function describeCause(error) {
  const cause = /** @type {any} */ (error)?.cause
  return firstText(cause?.code, /** @type {any} */ (error)?.code, cause?.message, /** @type {any} */ (error)?.message) ?? '未知原因'
}

/**
 * 等一个共享的结果；调用方取消只让自己离开，监听在结束时摘掉（不合并信号）。
 * @template T @param {Promise<T>} promise @param {AbortSignal | undefined} signal @returns {Promise<T>}
 */
export function awaitWithSignal(promise, signal) {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then((value) => { signal.removeEventListener('abort', onAbort); resolve(value) }, (error) => { signal.removeEventListener('abort', onAbort); reject(error) })
  })
}

/**
 * 目录、额度、套餐三种读取，共用一个令牌来源。按账号缓存，账号移除或重新登录后由 forget 丢掉。
 * @param {{
 *   tokens: TokenSource,
 *   fetch?: typeof globalThis.fetch,
 *   baseUrl?: string,
 *   clientVersion?: string,
 *   now?: () => number,
 *   timeoutMs?: number,
 *   ttlMs?: number,
 *   failureTtlMs?: number,
 * }} options
 */
export function createCatalog(options) {
  const fetch = options.fetch ?? globalThis.fetch
  const now = options.now ?? Date.now
  const base = validateBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL)
  const clientVersion = options.clientVersion ?? DEFAULT_CLIENT_VERSION
  const timeoutMs = options.timeoutMs ?? GET_TIMEOUT_MS
  const ttlMs = options.ttlMs ?? CATALOG_TTL_MS
  const failureTtlMs = options.failureTtlMs ?? CATALOG_FAILURE_TTL_MS
  const { tokens } = options

  /**
   * accountKey → 目录状态：rows 是最近一次成功的结果（过期后仍留着给 peek），error/until 是负缓存。
   * @type {Map<string, { at: number, rows?: GrokModelRow[], error?: unknown, until?: number, flight?: Promise<GrokModelRow[]> }>}
   */
  const catalogs = new Map()
  /** accountKey → 套餐名缓存。 @type {Map<string, { until: number, info: { plan?: string, email?: string }, flight?: Promise<{ plan?: string, email?: string }> }>} */
  const users = new Map()

  /**
   * 带令牌的 GET。401 时强制刷新一次再重发（只有 401；403 是套餐或策略门槛，刷新只会白白轮换一次性的 refresh token）。
   * @param {string} accountKey @param {CredentialAccessor} accessor @param {string} url @param {number} maxBytes
   */
  async function authorizedJson(accountKey, accessor, url, maxBytes) {
    let token = await tokens.getValid(accountKey, accessor)
    let response = await proxyGet({ fetch, url, headers: proxyHeaders({ accessToken: token, clientVersion, url }), timeoutMs, maxBytes })
    if (response.status === 401) {
      token = await tokens.forceRefresh(accountKey, token, accessor)
      response = await proxyGet({ fetch, url, headers: proxyHeaders({ accessToken: token, clientVersion, url }), timeoutMs, maxBytes })
    }
    if (response.status < 200 || response.status >= 300) {
      // 令牌在截短之前就抹掉（截短后只剩前一截，整串比对认不出来）。
      throw GrokWireError.fromFailure(mapHttpError(response.status, response.headers, response.text, [token]))
    }
    try {
      return JSON.parse(response.text)
    } catch (error) {
      throw new GrokWireError('Grok 的响应不是 JSON', 'MALFORMED_RESPONSE', { status: response.status, cause: error })
    }
  }

  /** @param {string} accountKey @param {CredentialAccessor} accessor */
  async function fetchRows(accountKey, accessor) {
    /** @type {GrokModelRow[]} */
    const rows = []
    const seen = new Set()
    let url = base + '/models'
    for (let page = 0; page < MAX_PAGES; page++) {
      const parsed = parseModelPage(await authorizedJson(accountKey, accessor, url, MAX_CATALOG_BYTES), url)
      for (const row of parsed.rows) if (!rows.some((existing) => existing.id === row.id)) rows.push(row)
      if (parsed.next === null || seen.has(parsed.next)) break
      seen.add(url)
      url = parsed.next
    }
    // 空目录算失败（与 Grok Build 一致）：一个模型都没有时不能让路由看起来「可用但空」。
    if (rows.length === 0) throw new GrokWireError('Grok 的模型目录是空的', 'MALFORMED_RESPONSE')
    return rows
  }

  /**
   * 这个账号的模型目录（含隐藏行）。新鲜缓存直接给；负缓存期内直接抛上次的错；否则单飞去取。
   * @param {string} accountKey @param {CredentialAccessor} accessor @param {{ signal?: AbortSignal }} [call]
   * @returns {Promise<GrokModelRow[]>}
   */
  function rows(accountKey, accessor, call = {}) {
    const at = now()
    const entry = catalogs.get(accountKey)
    if (entry?.flight !== undefined) return awaitWithSignal(entry.flight, call.signal)
    if (entry?.rows !== undefined && entry.error === undefined && at - entry.at < ttlMs) return Promise.resolve(entry.rows)
    if (entry?.error !== undefined && at < /** @type {number} */ (entry.until)) return Promise.reject(entry.error)
    const flight = fetchRows(accountKey, accessor).then((fetched) => {
      catalogs.set(accountKey, { at: now(), rows: fetched })
      return fetched
    }, (error) => {
      const retryAfter = Number(/** @type {any} */ (error)?.failure?.providerRetryAfterMs ?? /** @type {any} */ (error)?.retryAfterMs ?? 0)
      catalogs.set(accountKey, { at: now(), ...(entry?.rows === undefined ? {} : { rows: entry.rows }), error, until: now() + Math.max(failureTtlMs, Number.isFinite(retryAfter) ? retryAfter : 0) })
      throw error
    })
    catalogs.set(accountKey, { ...(entry ?? { at }), flight })
    // 没人等的失败不能变成未处理的 rejection。
    flight.catch(() => {})
    return awaitWithSignal(flight, call.signal)
  }

  /**
   * 不发请求，只看缓存：最近一次成功的目录（过期了也给），没有就是 undefined。
   * @param {string} accountKey
   */
  function peek(accountKey) {
    return catalogs.get(accountKey)?.rows
  }

  /**
   * 现在调 rows 会不会真的发请求（没有新鲜缓存、不在负缓存期、也没有一次正在跑）。
   * @param {string} accountKey
   */
  function due(accountKey) {
    const entry = catalogs.get(accountKey)
    if (entry === undefined) return true
    if (entry.flight !== undefined) return false
    const at = now()
    if (entry.error !== undefined) return at >= /** @type {number} */ (entry.until)
    return entry.rows === undefined || at - entry.at >= ttlMs
  }

  /**
   * 额度与余额（不缓存：读数的节奏由 core/freshness 管）。账单里没有套餐名时顺带读一次 /user，那个结果缓存一小时。
   * @param {string} accountKey @param {CredentialAccessor} accessor
   */
  async function billing(accountKey, accessor) {
    const parsed = parseBilling(await authorizedJson(accountKey, accessor, base + '/billing?format=credits', MAX_JSON_BYTES))
    const user = parsed.plan === undefined ? await userInfo(accountKey, accessor) : {}
    const plan = parsed.plan ?? user.plan
    return {
      windows: parsed.windows,
      ...(parsed.balances === undefined ? {} : { balances: parsed.balances }),
      account: { ...(user.email === undefined ? {} : { email: user.email }), ...(plan === undefined ? {} : { plan }) },
    }
  }

  /** 套餐名与邮箱：读不到不影响额度，失败也缓存一会儿。 @param {string} accountKey @param {CredentialAccessor} accessor */
  async function userInfo(accountKey, accessor) {
    const entry = users.get(accountKey)
    if (entry?.flight !== undefined) return entry.flight
    if (entry !== undefined && now() < entry.until) return entry.info
    const flight = authorizedJson(accountKey, accessor, base + '/user?include=subscription', MAX_JSON_BYTES).then(
      (body) => { const info = parseUser(body); users.set(accountKey, { until: now() + USER_TTL_MS, info }); return info },
      () => { users.set(accountKey, { until: now() + USER_FAILURE_TTL_MS, info: {} }); return {} },
    )
    users.set(accountKey, { until: 0, info: {}, flight })
    return flight
  }

  /** 账号移除或重新登录之后：丢掉它的缓存。 @param {string} accountKey */
  function forget(accountKey) {
    catalogs.delete(accountKey)
    users.delete(accountKey)
  }

  /** 只留下这些账号的缓存（缓存不会因为账号来来去去而只增不减）。 @param {Iterable<string>} accountKeys */
  function retain(accountKeys) {
    const keep = new Set(accountKeys)
    for (const key of [...catalogs.keys()]) if (!keep.has(key) && catalogs.get(key)?.flight === undefined) catalogs.delete(key)
    for (const key of [...users.keys()]) if (!keep.has(key) && users.get(key)?.flight === undefined) users.delete(key)
  }

  return { rows, peek, due, billing, forget, retain, size: () => catalogs.size + users.size }
}
