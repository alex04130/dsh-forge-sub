// @ts-check
// providers/model-settings：把人给模型设的参数落到一条路由上（models-page-plan 2.5）。包在适配器外面，不逐个改适配器；
// 插件入口在每处 registerAdapter 之前包上（forge-grok、forge-chatgpt-codex、forge-kimi、forge-opencode）。
//
//   显示名       listModels、resolveModel 的 name
//   上下文       resolveModel / prepareCall 的 context.contextWindow，不超过这条路由的真实窗口（DSH 据它定何时压缩）
//   推理强度     同上的 reasoning.defaultEffort：会话没选档时才用，会话选了以会话为准；不是这个模型的档位就不动
//   输出上限     同上的 defaultMaxTokens，不超过真实上限；这条路由不收（ChatGPT）就不写
//   温度         请求没给时补一个。补在 DSH 之后，所以 DSH 会话日志的请求头里看不到它
//   人加的模型   适配器自己认不出的（Grok、ChatGPT）在这里列出来，窗口照人填的；key 池路由的由内层收（目录里本来就有）
// 初始提示词不在这里：它经 DSH 的系统提示词（plugin.js）。
//
// 每次现读设置，不缓存。读不出、不合法就照目录的真实值，从不因此抛：DSH 列模型时对每个模型调 resolveModel，一个抛错整条路由就从选择器里消失。
// 适配器自己抛的原样抛出。交给适配器的请求只有在要补温度时才是一份浅拷贝，别的时候就是 DSH 交来的那个对象。
import { contextWindowFor, localModelsOf, maxOutputFor, settingsFor } from '../core/model-settings.js'

/** @import { ModelSettings, SettingsLike, RealLimits } from '../core/model-settings.js' */

/**
 * @typedef {{
 *   provider: string,
 *   settings: () => SettingsLike | null,
 *   ready?: () => Promise<unknown>,
 *   sampling?: boolean,
 *   limits?: (model: string) => RealLimits | undefined,
 *   supportsTemperature?: (model: string) => boolean,
 *   usableLocals?: (ids: string[]) => Promise<string[]>,
 *   logger?: { warn: (...args: unknown[]) => void },
 * }} ModelSettingsOptions
 *   provider：这条路由属于哪一家；settings：此刻的设置文件（还没打开是 null）；ready：等设置文件打开（失败照没有设置算）；
 *   sampling：这条路由收不收输出上限与温度（缺省收）；limits：resolveModel 里没写的真实上限（key 池路由的输出上限）；
 *   supportsTemperature：这个模型收不收温度；usableLocals：人加的模型此刻哪几个能用（给了它，这里才列人加的模型）。
 */

/** @param {any} info @param {string} model @param {ModelSettings} settings @param {ModelSettingsOptions} options @param {{ contextWindow?: number } | undefined} local */
function overlay(info, model, settings, options, local) {
  const own = options.limits?.(model) ?? {}
  // 人加的模型：适配器给的窗口只是猜的，照人填的
  const realWindow = local?.contextWindow ?? info.context?.contextWindow ?? own.contextWindow
  const contextWindow = contextWindowFor(settings, { contextWindow: realWindow }) ?? local?.contextWindow
  const maxOutput = options.sampling === false ? undefined : maxOutputFor(settings, { maxOutput: info.defaultMaxTokens ?? own.maxOutput })
  const efforts = Array.isArray(info.reasoning?.efforts) ? info.reasoning.efforts : []
  const effort = efforts.some((/** @type {any} */ entry) => entry?.id === settings.defaultEffort) ? settings.defaultEffort : undefined
  return {
    ...info,
    ...(settings.label === undefined ? {} : { name: settings.label }),
    ...(contextWindow === undefined ? {} : { context: { ...info.context, contextWindow } }),
    ...(maxOutput === undefined ? {} : { defaultMaxTokens: maxOutput }),
    ...(effort === undefined ? {} : { reasoning: { ...info.reasoning, defaultEffort: effort } }),
  }
}

/**
 * @template {Record<string, any>} T
 * @param {T} adapter 一条路由交给 DSH 的适配器（普通对象，方法不靠 this）
 * @param {ModelSettingsOptions} options
 * @returns {T}
 */
export function withModelSettings(adapter, options) {
  let warned = false
  /** 读设置、套设置时的任何错：记一行，照没有设置算。 @template R @param {() => R} read @param {R} fallback @returns {R} */
  const safely = (read, fallback) => {
    try {
      return read()
    } catch (error) {
      if (!warned) options.logger?.warn('forge-subscription: 模型设置用不上，照目录的值', error)
      warned = true
      return fallback
    }
  }
  const opened = async () => { try { await options.ready?.() } catch { /* 设置文件打不开：照没有设置 */ } }
  const file = () => safely(() => options.settings(), null) ?? {}
  /** 人加的模型（只在这里管它们的那两条路由上）。 */
  const locals = () => (options.usableLocals === undefined ? [] : safely(() => localModelsOf(file(), options.provider), []))
  /** @param {string} model */
  const settingsOf = (model) => safely(() => settingsFor(file(), options.provider, model), {})
  /** @param {any} info @param {string} model */
  const apply = (info, model) => safely(() => overlay(info, model, settingsOf(model), options, locals().find((entry) => entry.id === model)), info)
  /** @param {any} request */
  const withTemperature = (request) => safely(() => {
    if (options.sampling === false || request === null || typeof request !== 'object' || request.temperature !== undefined) return request
    const { temperature } = settingsOf(String(request.model))
    if (temperature === undefined || options.supportsTemperature?.(String(request.model)) === false) return request
    const next = { ...request, temperature }
    return Object.isFrozen(request) ? Object.freeze(next) : next
  }, request)

  return {
    ...adapter,
    /** @param {string} provider */
    async listModels(provider) {
      const listed = await adapter.listModels(provider)
      await opened()
      const known = new Set(listed.map((/** @type {any} */ model) => model.id))
      const missing = locals().map((entry) => entry.id).filter((id) => !known.has(id))
      const usable = missing.length === 0 ? [] : await (/** @type {NonNullable<ModelSettingsOptions['usableLocals']>} */ (options.usableLocals))(missing).catch(() => [])
      return [...listed, ...usable.map((id) => ({ provider, id, name: id, inputModalities: ['text'] }))].map((model) => {
        const { label } = settingsOf(model.id)
        return label === undefined ? model : { ...model, name: label }
      })
    },
    /** @param {string} provider @param {string} model @param {AbortSignal} [signal] */
    async resolveModel(provider, model, signal) {
      await opened()
      return apply(await adapter.resolveModel(provider, model, signal), model)
    },
    /** @param {string} provider @param {string} model @param {AbortSignal} [signal] */
    async prepareCall(provider, model, signal) {
      await opened()
      const prepared = await adapter.prepareCall(provider, model, signal)
      return { ...prepared, model: apply(prepared.model, model), stream: (/** @type {any} */ request) => prepared.stream(withTemperature(request)) }
    },
    /** @param {any} request */
    stream: (request) => adapter.stream(withTemperature(request)),
  }
}

/**
 * 初始提示词那一段：DSH 每次组装系统提示词时按会话此刻选的 { provider: 路由, model } 问。只对本模块的路由给文字，别的、没设、读不出都是空串。
 * @param {unknown} selection DSH 的 modelSelection @param {Readonly<Record<string, string>>} routes 路由 → 家 @param {SettingsLike | null} file
 */
export function modelPrompt(selection, routes, file) {
  try {
    const { provider: route, model } = /** @type {{ provider?: unknown, model?: unknown }} */ (selection ?? {})
    if (file === null || typeof route !== 'string' || typeof model !== 'string' || !Object.hasOwn(routes, route)) return ''
    return settingsFor(file, routes[route], model).prompt ?? ''
  } catch {
    return ''
  }
}
