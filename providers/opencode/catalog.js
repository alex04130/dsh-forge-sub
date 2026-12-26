// @ts-check
// providers/opencode/catalog：forge-opencode 的模型目录（models-page-plan 2.2）。两个来源：
//   - 线上清单：匿名读 OPENCODE_MODELS_URL，不带 key、不带 cookie、不写任何头。成功缓存 10 分钟，失败缓存 1 分钟，同时只有一次请求。
//   - pi 的表：内层的模型表（DSH 装着的那份 pi-ai 认得、协议放行的），真能调用的以它为准；随 DSH 的版本走，个数与 id 不写死。
//
// 三处用它：
//   models()   GET /models 里 OpenCode 一栏：线上 ∩ pi 的表是目录（catalog）；线上读不到就退回 pi 的表（fallback）并写明。线上有、pi 还不认识、
//              协议又放行的进 addable，人可以手动加。
//   offered()  DSH 模型选择器里列哪些：只看手上已有的，从不等联网——还没读到过线上清单就是 pi 的表，读到过就减去线上已经下架的。
//              顺手在后台把线上清单读新；读到后要列的变了，调一次 onChange（插件据此发「模型更新」）。
//   ensure()   人加的模型（设置里 localModels.opencode）与会拿内容去训练的那几个（主人要它们列着、缺省启用，而 pi 的表里没有），只有线上清单
//              拼得出来：解析或发内层还不认识的模型之前等清单到手，交给内层（setExtraModels）。
// 人加的模型的地址取自线上清单，key 会发到那里去：只收 OpenCode 自己的 https 地址，别的不收。
// 线上清单的格式不是公开承诺的接口：认不出的行跳过；一个对话模型都认不出，或与 pi 的表一个都对不上（id 换了写法），就当读不到，退回 pi 的表并写明。
import { effortsOf } from '../../core/models.js'
import { OPENCODE_FAMILY, LIST_TRAINING_MODELS, allowsApi, isTrainingId } from './family.js'

/** @import { KimiInner, KimiInnerState, KeyRouteModel, PiModel } from '../../types/kimi-route.js' */

export const OPENCODE_MODELS_URL = 'https://opencode.ai/inference/go/v1/models'
/** 模型地址只能在这底下。 */
const API_BASE = 'https://opencode.ai/inference/go/'
const TTL_MS = 10 * 60_000
const FAILURE_TTL_MS = 60_000
const TIMEOUT_MS = 15_000
/** 线上清单里的协议名 → pi 的协议名（不在表里的，如 Gemini 的 interactions，不能加）。 */
const API_NAMES = Object.freeze({ 'chat-completions': 'openai-completions', responses: 'openai-responses', messages: 'anthropic-messages' })
/** pi 的推理档，从低到高；'off' 在线上写作 'none'。 */
const LEVELS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/**
 * @typedef {{
 *   id: string, name: string, series: string | null, api: string | null, baseUrl: string | null,
 *   contextWindow: number | null, maxOutput: number | null, reasoning: boolean, efforts: string[],
 *   supportsTemperature: boolean, training: boolean, monthlyUsage: Record<string, number> | null, cost: { input: number, output: number, cacheRead: number, cacheWrite: number },
 * }} OnlineModel  线上清单里一个能列的对话模型。api 是 pi 的协议名（不认识是 null）；training：内容会拿去训练；monthlyUsage 是 go.monthly_usage 原样（套餐 → 每月美元）
 * @typedef {{ at: number, models: OnlineModel[] } | { at: number, error: string }} OnlineRead
 * @typedef {{ warn: (...args: unknown[]) => void }} Logger
 */

/** @param {unknown} value @returns {Record<string, any>} */
const record = (value) => (typeof value === 'object' && value !== null && !Array.isArray(value) ? /** @type {Record<string, any>} */ (value) : {})
/** @param {unknown} value @returns {number | null} */
const positive = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null)
/** @param {unknown} value */
const price = (value) => positive(value) ?? 0
/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error))

/** 模型 id 开头的那一段字母就是系列（glm-5.3-flash → glm、kimi-k3.1-pro → kimi）；没有是 null。 @param {string} id */
export const opencodeSeriesOf = (id) => /^[a-z]+/.exec(id)?.[0] ?? null

/**
 * 线上清单 → 能列的对话模型：不是对话的（决策、向量）不要；会拿内容去训练的照列、带 training（LIST_TRAINING_MODELS）。正文不是预期的样子、一个对话模型都认不出（比如 type 改了名）就抛。
 * @param {unknown} payload @returns {OnlineModel[]}
 */
export function parseOnlineModels(payload) {
  const rows = record(payload).data
  if (!Array.isArray(rows)) throw new Error('清单不是预期的结构')
  /** @type {OnlineModel[]} */
  const models = []
  for (const row of rows) {
    const { id, name, type } = record(row)
    if (typeof id !== 'string' || id === '' || typeof type !== 'string') continue
    const go = record(row.go)
    const training = go.training === true || isTrainingId(id)
    if (type !== 'chat' || (training && !LIST_TRAINING_MODELS)) continue
    const recommended = typeof row.recommended_api === 'string' ? row.recommended_api : ''
    const baseUrl = record(record(row.api)[recommended]).base_url
    const reasoning = record(record(row.capabilities).reasoning)
    const cost = record(record(row.cost).text)
    const cache = record(record(cost.input).cache)
    const usage = Object.entries(record(go.monthly_usage)).filter(([, amount]) => typeof amount === 'number' && Number.isFinite(amount))
    models.push({
      id,
      name: typeof name === 'string' && name !== '' ? name : id,
      series: opencodeSeriesOf(id),
      api: Object.hasOwn(API_NAMES, recommended) ? API_NAMES[/** @type {keyof typeof API_NAMES} */ (recommended)] : null,
      baseUrl: typeof baseUrl === 'string' && baseUrl.startsWith(API_BASE) ? baseUrl : null,
      contextWindow: positive(record(row.limit).context),
      maxOutput: positive(record(row.limit).output),
      reasoning: reasoning.supported === true,
      efforts: (Array.isArray(reasoning.effort) ? reasoning.effort : []).filter((level) => typeof level === 'string'),
      supportsTemperature: record(row.capabilities).temperature === true,
      training,
      monthlyUsage: usage.length === 0 ? null : Object.fromEntries(usage),
      cost: { input: price(record(cost.input).price), output: price(record(cost.output).price), cacheRead: price(cache.read), cacheWrite: price(cache.write) },
    })
  }
  if (models.length === 0) throw new Error('清单里一个对话模型都认不出')
  return models
}

/** 这个线上的模型拼不拼得成一个能发的 pi 模型：协议放行、地址是 OpenCode 自己的、两个上限都给了。 @param {OnlineModel} model */
export const buildable = (model) => allowsApi(model.api) && model.baseUrl !== null && model.contextWindow !== null && model.maxOutput !== null

/**
 * 照线上那一条拼一个 pi 模型（写法同 pi 自己的 opencode-go 表）：provider、input 由内层收进去时改。推理档只留线上写明有的；一档都没写就不给这张表，用 pi 的缺省。
 * messages 协议的地址线上带 /v1，pi 的表里不带（Anthropic SDK 自己拼 /v1/messages），所以去掉。
 * @param {OnlineModel} model @returns {PiModel}
 */
export function toPiModel(model) {
  const levels = Object.fromEntries(LEVELS.map((level) => {
    const online = level === 'off' ? 'none' : level
    return [level, model.efforts.includes(online) ? online : null]
  }))
  return {
    id: model.id, name: model.name, type: 'chat', api: String(model.api), provider: 'opencode-go',
    baseUrl: model.api === 'anthropic-messages' ? String(model.baseUrl).replace(/\/v1\/?$/, '') : String(model.baseUrl),
    reasoning: model.reasoning, input: ['text'], cost: { ...model.cost }, contextWindow: model.contextWindow, maxTokens: model.maxOutput,
    compat: {
      ...(model.api === 'openai-completions' ? { supportsStore: false, supportsStrictMode: true, maxTokensField: 'max_tokens' } : {}),
      ...(model.supportsTemperature ? {} : { supportsTemperature: false }),
    },
    ...(model.reasoning && model.efforts.length > 0 ? { thinkingLevelMap: levels } : {}),
  }
}

/**
 * @param {{
 *   inner: () => Promise<KimiInnerState>,
 *   fetch: (url: string, init?: RequestInit) => Promise<Response>,
 *   locals?: () => ReadonlyArray<{ id?: unknown, contextWindow?: unknown }>,
 *   onChange?: () => void,
 *   now?: () => number,
 *   logger?: Logger,
 * }} options
 *   inner：forge-opencode 内层的载入结果；fetch：读线上清单用（每次现取）；locals：人手动加的模型（设置里 localModels.opencode，每次现读）；
 *   onChange：选择器里要列的变了。
 */
export function createOpencodeCatalog(options) {
  const now = options.now ?? Date.now
  /** 人加的模型 → 他填的上下文（没填是 undefined）。 @returns {Map<string, number | undefined>} */
  const localWindows = () => {
    try {
      return new Map((options.locals?.() ?? []).flatMap((entry) => (typeof entry?.id === 'string' ? [[entry.id, positive(entry.contextWindow) ?? undefined]] : [])))
    } catch {
      return new Map()
    }
  }
  /** 最近一次读的结果（成败都记）。 @type {OnlineRead | null} */
  let latest = null
  /** 最近一次读成的那一份：之后读不到，选择器还照它筛。 @type {OnlineModel[] | null} */
  let known = null
  /** 在途的那一次。 @type {Promise<OnlineRead> | null} */
  let pending = null
  let disposed = false

  /** @returns {Promise<OnlineRead>} */
  async function read() {
    try {
      const response = await options.fetch(OPENCODE_MODELS_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error('HTTP ' + response.status)
      }
      return { at: now(), models: parseOnlineModels(await response.json()) }
    } catch (error) {
      return { at: now(), error: messageOf(error) }
    }
  }

  /** 线上清单：缓存还新就用缓存，否则读一次（同时来的共用一次）。从不抛。 @returns {Promise<OnlineRead>} */
  function online() {
    if (latest !== null && now() - latest.at < ('models' in latest ? TTL_MS : FAILURE_TTL_MS)) return Promise.resolve(latest)
    pending ??= read().then(async (result) => {
      if ('models' in result) await arrived(result.models)
      latest = result
      return result
    }).finally(() => { pending = null })
    return pending
  }

  /** 可用的内层；不可用是 null。 @returns {Promise<KimiInner | null>} */
  async function usableInner() {
    const state = await options.inner()
    return state.ok ? state.inner : null
  }

  /** 照手上的线上清单，把内层自己没有的交给它：人加的几条，与会拿内容去训练的（自动收，不用人加）。回模型表变了没有。 @param {KimiInner} inner */
  function syncExtras(inner) {
    if (known === null) return false
    const wanted = localWindows()
    return inner.setExtraModels?.(known.filter((model) => (wanted.has(model.id) || model.training) && buildable(model)).map((model) => {
      const pi = toPiModel(model)
      // 人加的时候填了更小的上下文就照人填的；更大的没有用，照真实的
      const window = wanted.get(model.id)
      return window === undefined ? pi : { ...pi, contextWindow: Math.min(window, /** @type {number} */ (model.contextWindow)) }
    })) ?? false
  }

  /** @param {OnlineModel[]} models */
  async function arrived(models) {
    const inner = await usableInner().catch(() => null)
    if (inner === null || disposed) {
      known = models
      return
    }
    const listed = () => offeredOf((inner.describeModels?.() ?? []).map((model) => model.id)).join('\n')
    const before = listed()
    known = models
    syncExtras(inner)
    if (listed() === before) return
    try {
      options.onChange?.()
    } catch (error) {
      options.logger?.warn('forge-subscription: forge-opencode 的模型变了，通知 DSH 时出错', error)
    }
  }

  /**
   * 线上这一份与 pi 的表对不对得上：至少有一个 id 两边都有。照线上清单收进内层的（人加的、会拿内容去训练的）必然对得上，不算数。
   * 一个都对不上是清单变了样（id 换了写法），不是全下架了。
   * @param {OnlineModel[]} online @param {string[]} ids
   */
  const matches = (online, ids) => {
    const mine = new Set(ids)
    const wanted = localWindows()
    return online.some((model) => mine.has(model.id) && !model.training && !wanted.has(model.id))
  }

  /** 与线上清单取交集；对不上就照原样列。 @param {string[]} ids */
  const offeredOf = (ids) => {
    if (known === null || !matches(known, ids)) return ids
    const online = new Set(known.map((model) => model.id))
    return ids.filter((id) => online.has(id))
  }

  /** 线上清单写明这个模型收温度：没读到过清单、清单里没有它、没写明，都不算收。只看手上已有的，不等；还没读到过就顺手在后台读（问到这里的是设了温度的请求，下一次就赶得上）。 @param {string} model */
  const supportsTemperature = (model) => {
    if (known === null && !disposed) void online()
    return known?.find((entry) => entry.id === model)?.supportsTemperature === true
  }

  /**
   * 内层的一个模型在目录里的一行。上限与推理档以内层为准（请求照它走），名字、每月额度取线上的。
   * @param {KimiInner} inner @param {KeyRouteModel} model @param {OnlineModel | undefined} seen
   */
  async function rowOf(inner, model, seen) {
    // 推理档读不到：这一行的档位是空的，别的照写
    const info = await inner.resolveModel(OPENCODE_FAMILY.route, model.id).catch(() => ({}))
    return {
      id: model.id,
      label: seen?.name ?? model.name,
      series: opencodeSeriesOf(model.id),
      contextWindow: model.contextWindow,
      maxOutput: model.maxOutput,
      ...effortsOf(info),
      supportsTemperature: model.supportsTemperature && supportsTemperature(model.id),
      ...(seen?.training === true || isTrainingId(model.id) ? { training: true } : {}),
      monthlyUsage: seen?.monthlyUsage ?? null,
    }
  }

  return {
    /** GET /models 里 OpenCode 一栏（host/service.js 的 KeyRouteCatalog）。 */
    async models() {
      const state = await options.inner()
      if (!state.ok) return { error: OPENCODE_FAMILY.route + ' 不可用：' + state.reason }
      const { inner } = state
      const result = await online()
      syncExtras(inner)
      const mine = inner.describeModels?.() ?? []
      if (!('models' in result) || !matches(result.models, mine.map((model) => model.id))) {
        const why = 'models' in result ? '清单里的模型与 DSH 自带的表一个都对不上' : result.error
        return { error: 'OpenCode 的线上模型清单读不到（' + why + '），下面是 DSH 自带的表，可能过时', fallback: await Promise.all(mine.map((model) => rowOf(inner, model, undefined))) }
      }
      const byId = new Map(result.models.map((model) => [model.id, model]))
      const have = new Set(mine.map((model) => model.id))
      const added = localWindows()
      return {
        models: await Promise.all(mine.filter((model) => byId.has(model.id)).map((model) => rowOf(inner, model, byId.get(model.id)))),
        addable: result.models.filter((model) => !have.has(model.id) && !added.has(model.id) && buildable(model)).map((model) => ({
          id: model.id, label: model.name, series: model.series, contextWindow: model.contextWindow, maxOutput: model.maxOutput, efforts: [...model.efforts], monthlyUsage: model.monthlyUsage, ...(model.training ? { training: true } : {}),
        })),
      }
    },
    /** 手上此刻列着哪些模型的 id：不等、也不去联网（盘点常读，照它算额度归到哪几个小人名下）。 @param {KimiInner} inner */
    current: (inner) => offeredOf((inner.describeModels?.() ?? []).map((model) => model.id)),
    /** 选择器里列哪些（见文件头）。 @param {string[]} ids */
    offered(ids) {
      if (!disposed) void online()
      return offeredOf(ids)
    },
    /** 解析或发一个模型之前：内层还不认识的（人加的、会拿内容去训练的），等线上清单到手拼好；认识的当场回。从不抛（拼不出来由内层报不认识这个模型）。 @param {string} model */
    async ensure(model) {
      const inner = await usableInner()
      if (inner === null || (inner.describeModels?.() ?? []).some((entry) => entry.id === model)) return
      await online()
      syncExtras(inner)
    },
    supportsTemperature,
    /** 人加、删了模型（设置变了）：照手上的清单当场换掉内层多出来的那几条；回模型表变了没有。 */
    async settingsChanged() {
      const inner = await usableInner()
      return inner !== null && syncExtras(inner)
    },
    dispose() { disposed = true },
  }
}
