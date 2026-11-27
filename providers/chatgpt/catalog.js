// providers/chatgpt/catalog：ChatGPT 常规登录的模型目录（GET {base}/codex/models?client_version=…，chatgpt-native-wire.md 第 4.6 节）。
//
// client_version 是 Codex CLI 的版本号（每次读目录时取当时生效的那个，见 codex-version.js）。
// 实时目录已由后端按 client_version 与账号筛过，照单全收，只按 visibility 标出隐藏行、按 priority 排；
// 按账号缓存 5 分钟，同一账号同时只有一次请求在跑，失败也缓存一分钟（负缓存）；推理响应头里的 X-Models-Etag 变了就提前刷新；
// 生效的 Codex 版本换了，按旧版本读的那份就不再算数，下一次读按新版本重读。
// 读不到时用内置目录：Codex 0.172.0 自带的 models-manager/models.json 里可见的行（Apache-2.0，只取事实），按套餐与生效的 Codex 版本筛
// （行里的 minimal_client_version 和后端比的是同一个数），去掉 gpt-5.5（Codex 的目录列它、OpenCode 说 ChatGPT 账号用不了，以账号的实时目录为准）。
// 档位一律从低到高排（DSH 的标题调用取第一个档位）；ultra、persistent 是 Codex 客户端的别名，不进目录。
import { ChatgptWireError, CODEX_BASELINE_VERSION, DEFAULT_BASE_URL, getJson, validateBaseUrl, validateClientVersion } from './wire.js'
import { compareVersions } from './codex-version.js'
import { isObject } from '../responses/errors.js'

export { compareVersions }

export const CATALOG_TTL_MS = 5 * 60_000
export const CATALOG_FAILURE_TTL_MS = 60_000
/** Codex 读 /models 的超时。 */
export const MODELS_TIMEOUT_MS = 5_000
/** 行里没写上下文窗口时用的数（Codex 目录里最小的窗口）。 */
export const DEFAULT_CONTEXT_WINDOW = 272_000
/** 档位从低到高；不在这里的不进目录。 */
export const EFFORT_ORDER = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const MAX_CATALOG_BYTES = 4 * 1024 * 1024
const FALLBACK_NOTE = '内置目录：这次没读到 ChatGPT 的实时模型目录'
const VERSION_SHAPE = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/
const INPUT_MODALITIES = Object.freeze(['text'])

/**
 * 归一后的一行目录（wire.buildRequest 直接读它）。
 * @typedef {{
 *   id: string, model: string, name: string, description?: string,
 *   contextWindow: number,
 *   reasoningEfforts: Array<{ value: string, description?: string }>,
 *   defaultReasoningEffort?: string,
 *   lite: boolean, reasoningSummaries: boolean,
 *   inputModalities?: string[], priority?: number,
 *   plans?: string[], minimalClientVersion?: string, supportedInApi?: boolean,
 *   hidden?: boolean, fallback?: boolean,
 * }} ChatgptModelRow
 * @typedef {import('./wire.js').AuthSource} AuthSource
 */

/** @param {...unknown} values */
const firstText = (...values) => {
  for (const value of values) if (typeof value === 'string' && value.trim() !== '') return value.trim()
  return undefined
}
/** @param {unknown} value */
const positiveInt = (value) => (Number.isSafeInteger(value) && /** @type {number} */ (value) > 0 ? /** @type {number} */ (value) : undefined)
/** @param {...unknown} values */
const firstDefined = (...values) => values.find((value) => value !== undefined && value !== null)
/** @param {string} text */
const safeText = (text) => text.length <= 200 && !/[\x00-\x1f\x7f]/.test(text)

/**
 * 档位菜单：字符串或 { effort | value | id, description }；不认识的、别名、重复的跳过；从低到高排。
 * @param {unknown} list
 */
function parseEfforts(list) {
  /** @type {ChatgptModelRow['reasoningEfforts']} */
  const out = []
  if (!Array.isArray(list)) return out
  for (const entry of list) {
    const value = typeof entry === 'string' ? entry : isObject(entry) ? firstText(entry.effort, entry.value, entry.id) : undefined
    if (value === undefined || !EFFORT_ORDER.includes(value) || out.some((option) => option.value === value)) continue
    const description = isObject(entry) ? firstText(entry.description) : undefined
    out.push({ value, ...(description === undefined || !safeText(description) ? {} : { description }) })
  }
  return out.sort((a, b) => EFFORT_ORDER.indexOf(a.value) - EFFORT_ORDER.indexOf(b.value))
}

/** @param {unknown} list @returns {string[] | undefined} */
function stringList(list) {
  if (!Array.isArray(list)) return undefined
  return list.filter((entry) => typeof entry === 'string' && entry !== '' && safeText(entry))
}

/**
 * 一行远端目录（Codex 的 ModelInfo）→ 归一的行。读不出模型名、或上下文窗口写着 0 的行丢掉。驼峰写法也认（内置目录与测试用）。
 * @param {unknown} raw
 * @returns {ChatgptModelRow | null}
 */
export function parseModelRow(raw) {
  if (!isObject(raw)) return null
  const slug = firstText(raw.slug, raw.model, raw.id)
  if (slug === undefined || !safeText(slug)) return null
  const id = firstText(raw.id) ?? slug
  if (!safeText(id)) return null
  const scalar = firstDefined(raw.context_window, raw.contextWindow)
  if (scalar === 0) return null
  const efforts = parseEfforts(firstDefined(raw.supported_reasoning_levels, raw.reasoningEfforts, raw.reasoning_efforts))
  const named = firstText(raw.default_reasoning_level, raw.defaultReasoningEffort)
  const defaultEffort = named !== undefined && efforts.some((option) => option.value === named) ? named : undefined
  const visibility = firstText(raw.visibility)
  const name = firstText(raw.display_name, raw.name)
  const description = firstText(raw.description)
  const modalities = stringList(firstDefined(raw.input_modalities, raw.inputModalities))
  const plans = stringList(firstDefined(raw.available_in_plans, raw.plans))
  const minimal = firstText(raw.minimal_client_version, raw.minimalClientVersion)
  const supportedInApi = firstDefined(raw.supported_in_api, raw.supportedInApi)
  const priority = firstDefined(raw.priority)
  return {
    id,
    model: slug,
    name: name !== undefined && safeText(name) ? name : slug,
    ...(description === undefined || description.length > 1000 ? {} : { description }),
    contextWindow: positiveInt(scalar) ?? DEFAULT_CONTEXT_WINDOW,
    reasoningEfforts: efforts,
    ...(defaultEffort === undefined ? {} : { defaultReasoningEffort: defaultEffort }),
    // Codex 的缺省：没写就不是 lite。
    lite: firstDefined(raw.use_responses_lite, raw.lite) === true,
    reasoningSummaries: firstDefined(raw.supports_reasoning_summary_parameter, raw.reasoningSummaries) !== false,
    ...(modalities === undefined ? {} : { inputModalities: modalities }),
    ...(typeof priority === 'number' && Number.isFinite(priority) ? { priority } : {}),
    ...(plans === undefined ? {} : { plans }),
    ...(minimal !== undefined && VERSION_SHAPE.test(minimal) ? { minimalClientVersion: minimal } : {}),
    ...(typeof supportedInApi === 'boolean' ? { supportedInApi } : {}),
    ...((visibility !== undefined && visibility !== 'list') || raw.hidden === true ? { hidden: true } : {}),
  }
}

/**
 * /codex/models 的响应 → 行：models（也认 data）里逐行归一，读不出的跳过，同 id 只留第一行，按 priority 排（没写的在后）。
 * 一行都没有算失败：不能让路由看起来「可用但空」。
 * @param {unknown} body
 * @returns {ChatgptModelRow[]}
 */
export function parseModelList(body) {
  if (!isObject(body)) throw new ChatgptWireError('ChatGPT 的模型目录不是 JSON 对象', 'MALFORMED_RESPONSE')
  const list = Array.isArray(body.models) ? body.models : Array.isArray(body.data) ? body.data : null
  if (list === null) throw new ChatgptWireError('ChatGPT 的模型目录里没有 models 列表', 'MALFORMED_RESPONSE')
  /** @type {ChatgptModelRow[]} */
  const rows = []
  for (const raw of list) {
    const row = parseModelRow(raw)
    if (row !== null && !rows.some((existing) => existing.id === row.id)) rows.push(row)
  }
  if (rows.length === 0) throw new ChatgptWireError('ChatGPT 的模型目录是空的', 'MALFORMED_RESPONSE')
  const rank = (/** @type {ChatgptModelRow} */ row) => row.priority ?? Number.POSITIVE_INFINITY
  return rows.map((row, at) => ({ row, at })).sort((a, b) => rank(a.row) - rank(b.row) || a.at - b.at).map((entry) => entry.row)
}

// 内置目录的套餐名单（Codex models.json 里的五种组合）。
const PLANS_6_2 = 'business edu edu_plus edu_pro education ent26 enterprise enterprise_cbp_automation enterprise_cbp_trial enterprise_cbp_usage_based finserv go hc hc_consumption law plus pro prolite promax quorum rosalind_academic sci self_serve_business_prolite self_serve_business_usage_based team'
const PLANS_FREE = 'business edu edu_plus edu_pro education ent26 enterprise enterprise_cbp_automation enterprise_cbp_trial enterprise_cbp_usage_based finserv free free_workspace go hc k12 plus pro prolite promax quorum sci self_serve_business_prolite self_serve_business_usage_based team'
const PLANS_FREE_LAW = 'business edu edu_plus edu_pro education ent26 enterprise enterprise_cbp_automation enterprise_cbp_trial enterprise_cbp_usage_based finserv free free_workspace go hc k12 law plus pro prolite promax quorum sci self_serve_business_prolite self_serve_business_usage_based team'
const PLANS_FREE_LAW_HC = 'business edu edu_plus edu_pro education ent26 enterprise enterprise_cbp_automation enterprise_cbp_trial enterprise_cbp_usage_based finserv free free_workspace go hc hc_consumption k12 law plus pro prolite promax quorum sci self_serve_business_prolite self_serve_business_usage_based team'
const PLANS_6_LEGACY = 'business edu edu_plus edu_pro education ent26 enterprise enterprise_cbp_automation enterprise_cbp_trial enterprise_cbp_usage_based finserv free free_workspace go hc k12 plus pro prolite quorum sci self_serve_business_prolite self_serve_business_usage_based team'
const EFFORTS = Object.freeze([
  { effort: 'low', description: 'Fast responses with lighter reasoning' },
  { effort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' },
  { effort: 'high', description: 'Greater reasoning depth for complex problems' },
  { effort: 'xhigh', description: 'Extra high reasoning depth for complex problems' },
  { effort: 'max', description: 'Maximum reasoning depth for the hardest problems' },
])

/**
 * 内置兜底目录（取自 Codex 0.172.0 的 models-manager/models.json：可见、非 gpt-5.5 的十行）。只在实时目录拿不到时用。
 * @type {readonly ChatgptModelRow[]}
 */
export const FALLBACK_MODELS = Object.freeze([
  ['gpt-6.2-sol', 'GPT-6.2-Sol', 'Fast, go-to model for coding and everyday work.', 1, 500_000, 'low', '0.166.0', PLANS_6_2],
  ['gpt-6.2-astra', 'GPT-6.2-Astra', 'Our most capable model for complex coding and professional work.', 2, 272_000, 'low', '0.166.0', PLANS_6_2],
  ['gpt-6.1-terra', 'GPT-6.1 Terra', 'Efficient model that excels at visual understanding and computer use.', 3, 500_000, 'low', '0.153.0', PLANS_FREE_LAW_HC],
  ['gpt-6.1-sol', 'GPT-6.1-Sol', 'Previous generation model for coding and everyday work.', 4, 500_000, 'low', '0.153.0', PLANS_FREE_LAW],
  ['gpt-6-astra', 'GPT-6-Astra', 'Previous generation model for complex coding and professional work.', 5, 272_000, 'low', '0.153.0', PLANS_FREE],
  ['gpt-6-sol', 'GPT-6-Sol', 'Legacy model for coding and everyday work.', 6, 272_000, 'medium', '0.155.0', PLANS_6_LEGACY],
  ['gpt-6-luna', 'GPT-6-Luna', 'Fast and affordable model for easier tasks.', 7, 272_000, 'medium', '0.155.0', PLANS_6_LEGACY],
  ['gpt-5.6-sol', 'GPT-5.6-Sol', 'Legacy model for coding and everyday work.', 8, 272_000, 'low', '0.144.0', PLANS_FREE],
  ['gpt-5.6-terra', 'GPT-5.6-Terra', 'Legacy balanced model for agentic coding.', 9, 272_000, 'medium', '0.144.0', PLANS_FREE],
  ['gpt-5.6-luna', 'GPT-5.6-Luna', 'Legacy fast model for simpler tasks.', 10, 272_000, 'medium', '0.144.0', PLANS_FREE],
].map(([slug, displayName, description, priority, contextWindow, defaultLevel, minimal, plans]) => Object.freeze({
  .../** @type {ChatgptModelRow} */ (parseModelRow({
    slug, display_name: displayName, description, priority, context_window: contextWindow, default_reasoning_level: defaultLevel,
    supported_reasoning_levels: EFFORTS, use_responses_lite: true, supports_reasoning_summary_parameter: true,
    input_modalities: ['text', 'image'], minimal_client_version: minimal, available_in_plans: String(plans).split(' '), supported_in_api: true, visibility: 'list',
  })),
  fallback: true,
})))

/**
 * 按套餐与客户端版本筛过的内置目录。套餐不知道（unknown）就不按套餐筛：查不到不等于不能用。
 * clientVersion 是此刻生效的 Codex 版本（不给或形状不对就用内置底线）：行里的 minimalClientVersion 比它高的不列，和后端的做法一样。
 * @param {{ plan?: string | null, clientVersion?: string }} [filter]
 * @returns {ChatgptModelRow[]}
 */
export function fallbackRows(filter = {}) {
  const plan = typeof filter.plan === 'string' && filter.plan !== '' && filter.plan !== 'unknown' ? filter.plan.toLowerCase() : undefined
  const version = typeof filter.clientVersion === 'string' && VERSION_SHAPE.test(filter.clientVersion) ? filter.clientVersion : CODEX_BASELINE_VERSION
  return FALLBACK_MODELS.filter((row) => (plan === undefined || row.plans === undefined || row.plans.includes(plan))
    && (row.minimalClientVersion === undefined || compareVersions(version, row.minimalClientVersion) >= 0))
}

/** 选择器里能列的行：不是隐藏行。 @param {ChatgptModelRow} row */
export const listable = (row) => row.hidden !== true

/** 推理档位名：DSH 要非空的显示名。 @param {{ value: string }} option */
export const effortName = (option) => option.value === 'xhigh' ? 'Extra high' : option.value.charAt(0).toUpperCase() + option.value.slice(1)

/**
 * 一行目录 → DSH 的精确模型信息。上下文窗口与推理档位来自目录；不声明 defaultMaxTokens（DSH 会把它物化成 maxTokens，而这条线不收）、
 * toolUpdate、systemPromptUpdate；输入只声明文字（DSH 会把图片换成占位文字，图片第二期再做）。
 * @param {string} provider DSH 路由名 @param {ChatgptModelRow} row
 */
export function modelInfo(provider, row) {
  const description = row.fallback === true ? FALLBACK_NOTE : row.description
  const efforts = row.reasoningEfforts ?? []
  return {
    provider,
    id: row.id,
    name: row.name || row.id,
    ...(description === undefined ? {} : { description }),
    inputModalities: INPUT_MODALITIES,
    context: { contextWindow: row.contextWindow },
    ...(efforts.length === 0 ? {} : {
      reasoning: {
        efforts: efforts.map((option) => ({ id: option.value, name: effortName(option), ...(option.description === undefined ? {} : { description: option.description }) })),
        ...(row.defaultReasoningEffort === undefined ? {} : { defaultEffort: row.defaultReasoningEffort }),
      },
    }),
  }
}

/**
 * 按账号缓存的模型目录。账号移除或重新登录后由 forget 丢掉，retain 只留下还在的账号。
 * 每一项记着它是按哪个 Codex 版本读的：生效的版本换了，旧版本读的那份不再算新鲜（负缓存也不再算数），下一次读按新版本重读；
 * 重读回来之前，旧的那份仍可 peek。
 * @param {{
 *   fetch?: typeof globalThis.fetch,
 *   baseUrl?: string,
 *   clientVersion?: string | (() => string),
 *   now?: () => number,
 *   timeoutMs?: number,
 *   ttlMs?: number,
 *   failureTtlMs?: number,
 * }} [options]
 *   clientVersion：固定的版本，或每次读目录时给出当时生效版本的函数（codex-version.js 的 current）；缺省是内置底线。
 */
export function createCatalog(options = {}) {
  const fetch = options.fetch ?? ((/** @type {any} */ url, /** @type {any} */ init) => globalThis.fetch(url, init))
  const now = options.now ?? Date.now
  const base = validateBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL)
  const fixedVersion = typeof options.clientVersion === 'function' ? undefined : validateClientVersion(options.clientVersion ?? CODEX_BASELINE_VERSION)
  /** 此刻生效的 Codex 版本。 @type {() => string} */
  const versionOf = typeof options.clientVersion === 'function' ? options.clientVersion : () => /** @type {string} */ (fixedVersion)
  const timeoutMs = options.timeoutMs ?? MODELS_TIMEOUT_MS
  const ttlMs = options.ttlMs ?? CATALOG_TTL_MS
  const failureTtlMs = options.failureTtlMs ?? CATALOG_FAILURE_TTL_MS

  /**
   * accountKey → 目录状态：rows 是最近一次成功的结果（过期后仍留着给 peek），error/until 是负缓存，version 是这一项按哪个 Codex 版本读的，
   * etag 用来对照推理响应头，stale 表示 etag 变了、下次要重读；flight 是进行中的那次读取，flightVersion 是它按哪个版本读。
   * @type {Map<string, { at: number, version?: string, rows?: ChatgptModelRow[], etag?: string, stale?: boolean, error?: unknown, until?: number, flight?: Promise<ChatgptModelRow[]>, flightVersion?: string }>}
   */
  const catalogs = new Map()

  /** @param {AuthSource} auth @param {string} version 这次读发的 Codex 版本（地址里的 client_version 与 version 头是同一个） */
  async function fetchRows(auth, version) {
    const url = `${base}/codex/models?client_version=${encodeURIComponent(version)}`
    const { body, headers } = await getJson({ fetch, url, auth, clientVersion: version, timeoutMs, maxBytes: MAX_CATALOG_BYTES, now })
    const etag = headers.get('etag') ?? undefined
    return { rows: parseModelList(body), ...(etag === undefined || etag === '' ? {} : { etag }) }
  }

  /**
   * 这个账号的模型目录（含隐藏行）。按此刻生效的版本读过、还新鲜的缓存直接给；负缓存期内直接抛上次的错；否则单飞去取。
   * @param {string} accountKey @param {AuthSource} auth @param {{ signal?: AbortSignal }} [call] 调用方取消只让自己离开，读取照常跑完
   * @returns {Promise<ChatgptModelRow[]>}
   */
  function rows(accountKey, auth, call = {}) {
    const at = now()
    /** @type {string} */
    let version
    try {
      version = validateClientVersion(versionOf())
    } catch (error) {
      return Promise.reject(error)
    }
    const entry = catalogs.get(accountKey)
    if (entry?.flight !== undefined) {
      if (entry.flightVersion === version) return awaitWithSignal(entry.flight, call.signal)
      // 读的途中生效的版本换了：等那一次落地（同一账号仍然一次只有一个请求），再按新版本读；途中账号被移除了就只交那一次的结果。
      const pending = entry.flight
      const again = () => (catalogs.has(accountKey) ? rows(accountKey, auth) : pending)
      return awaitWithSignal(pending.then(again, again), call.signal)
    }
    const sameVersion = entry?.version === version
    if (sameVersion && entry?.rows !== undefined && entry.error === undefined && entry.stale !== true && at - entry.at < ttlMs) return Promise.resolve(entry.rows)
    if (sameVersion && entry?.error !== undefined && at < /** @type {number} */ (entry.until)) return Promise.reject(entry.error)
    // 读的途中账号被移除（forget、retain 丢掉了这一项）：结果只交给等它的人，不写回缓存，免得已移除的账号又回来。
    const current = () => catalogs.get(accountKey)?.flight === flight
    /** @type {Promise<ChatgptModelRow[]>} */
    const flight = fetchRows(auth, version).then((fetched) => {
      if (current()) catalogs.set(accountKey, { at: now(), version, rows: fetched.rows, ...(fetched.etag === undefined ? {} : { etag: fetched.etag }) })
      return fetched.rows
    }, (error) => {
      if (!current()) throw error
      const retryAfter = Number(/** @type {any} */ (error)?.failure?.providerRetryAfterMs ?? 0)
      catalogs.set(accountKey, {
        at: now(),
        version,
        ...(entry?.rows === undefined ? {} : { rows: entry.rows }),
        ...(entry?.etag === undefined ? {} : { etag: entry.etag }),
        error,
        until: now() + Math.max(failureTtlMs, Number.isFinite(retryAfter) ? Math.min(retryAfter, 10 * 60_000) : 0),
      })
      throw error
    })
    catalogs.set(accountKey, { ...(entry ?? { at }), flight, flightVersion: version })
    // 没人等的失败不能变成未处理的 rejection。
    flight.catch(() => {})
    return awaitWithSignal(flight, call.signal)
  }

  /** 不发请求，只看缓存：最近一次成功的目录（过期了也给），没有就是 undefined。 @param {string} accountKey */
  function peek(accountKey) {
    return catalogs.get(accountKey)?.rows
  }

  /** 现在调 rows 会不会真的发请求（按旧版本读的那份一律算到期）。 @param {string} accountKey */
  function due(accountKey) {
    const entry = catalogs.get(accountKey)
    if (entry === undefined) return true
    if (entry.flight !== undefined) return false
    if (entry.version !== versionOf()) return true
    const at = now()
    if (entry.error !== undefined) return at >= /** @type {number} */ (entry.until)
    return entry.rows === undefined || entry.stale === true || at - entry.at >= ttlMs
  }

  /**
   * 推理响应头里的 X-Models-Etag：与缓存的目录对不上就标记过期（下次 rows 重读）。第一次见到时只记下，不触发重读。
   * @param {string} accountKey @param {unknown} etag
   */
  function noteEtag(accountKey, etag) {
    if (typeof etag !== 'string' || etag === '' || etag.length > 200) return
    const entry = catalogs.get(accountKey)
    if (entry === undefined || entry.rows === undefined) return
    if (entry.etag === undefined) entry.etag = etag
    else if (entry.etag !== etag) {
      entry.etag = etag
      entry.stale = true
    }
  }

  /** 账号移除或重新登录之后：丢掉它的缓存。 @param {string} accountKey */
  function forget(accountKey) {
    catalogs.delete(accountKey)
  }

  /**
   * 只留下这些账号的缓存（缓存不会因为账号来来去去而只增不减）。在读的那一项也丢掉：读回来时不再写回。
   * 一家的几个池共用这一份目录：调用方要交这家全部池的账号，不能只交自己那个池的，否则会把别的池的缓存清掉。
   * @param {Iterable<string>} accountKeys
   */
  function retain(accountKeys) {
    const keep = new Set(accountKeys)
    for (const key of [...catalogs.keys()]) if (!keep.has(key)) catalogs.delete(key)
  }

  return { rows, peek, due, noteEtag, forget, retain, size: () => catalogs.size }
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
