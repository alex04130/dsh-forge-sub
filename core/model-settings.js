// @ts-check
// core/model-settings：人给模型设的几样参数（models-page-plan 2.3～2.5）。纯逻辑：存的样子、校验、按请求名找到该用哪一份、夹到真实范围。
//
// 存在 settings.json 的三个可选字段里，坏的（类型不对、越界）一律当没有，从不让整份设置作废：
//   autoSwitchAll   「允许自动换号」总闸，没有是开
//   modelSettings   实际模型 id → 参数。几家共用一份，各路由各自夹到自己的真实范围
//   modelMappings   家 → { 请求名: 实际模型 id }。只决定这一条归到哪一行、用哪份参数：不改线上请求，也不改 DSH 看到的模型 id。没写就是同名
import { ERROR_CODES, ServiceError } from './errors.js'

/** DSH 要的上下文下限（会话压缩要留出 65536 的余量）：人设的不能比它小。 */
export const MIN_CONTEXT_WINDOW = 65_537
/** 只挡手滑：真的上限由各路由照模型的真实值夹。 */
const MAX_TOKENS = 100_000_000
const MAX_LABEL = 80
const MAX_PROMPT = 20_000
const MAX_MODEL_ID = 200

/**
 * @typedef {{ label?: string, contextWindow?: number, defaultEffort?: string, maxOutput?: number, temperature?: number, prompt?: string }} ModelSettings
 * @typedef {{ modelSettings?: unknown, modelMappings?: unknown, autoSwitchAll?: unknown, localModels?: Record<string, any[]> }} SettingsLike
 * @typedef {{ contextWindow?: number | null, maxOutput?: number | null }} RealLimits
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
/** @param {unknown} value @param {number} min @param {number} max @returns {value is number} */
const intIn = (value, min, max) => Number.isSafeInteger(value) && /** @type {number} */ (value) >= min && /** @type {number} */ (value) <= max
/** @param {object} object @param {string} key */
const own = (object, key) => (Object.hasOwn(object, key) ? /** @type {Record<string, unknown>} */ (object)[key] : undefined)

/**
 * 每一项：合不合法，不合法时怎么说。
 * @type {Readonly<Record<keyof ModelSettings, { ok: (value: unknown) => boolean, say: string }>>}
 */
const FIELDS = Object.freeze({
  label: { ok: (/** @type {unknown} */ value) => typeof value === 'string' && value.trim() !== '' && value.length <= MAX_LABEL, say: `label 必须是 1～${MAX_LABEL} 个字的文字` },
  contextWindow: { ok: (/** @type {unknown} */ value) => intIn(value, MIN_CONTEXT_WINDOW, MAX_TOKENS), say: `contextWindow 必须是不小于 ${MIN_CONTEXT_WINDOW} 的整数` },
  defaultEffort: { ok: (/** @type {unknown} */ value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(value), say: 'defaultEffort 必须是这个模型的一个推理档位' },
  maxOutput: { ok: (/** @type {unknown} */ value) => intIn(value, 1, MAX_TOKENS), say: 'maxOutput 必须是正整数' },
  temperature: { ok: (/** @type {unknown} */ value) => typeof value === 'number' && value >= 0 && value <= 2, say: 'temperature 必须在 0～2 之间' },
  prompt: { ok: (/** @type {unknown} */ value) => typeof value === 'string' && value.trim() !== '' && value.length <= MAX_PROMPT, say: `prompt 必须是 1～${MAX_PROMPT} 个字的文字` },
})
const FIELD_NAMES = /** @type {Array<keyof ModelSettings>} */ (Object.keys(FIELDS))

/** 一个模型 id（请求名、实际模型）合不合法。 @param {unknown} value @returns {value is string} */
export const isModelId = (value) => typeof value === 'string' && value.trim() === value && value !== '' && value.length <= MAX_MODEL_ID

/** 存着的一份参数里合法的那几项。 @param {unknown} raw @returns {ModelSettings} */
function readOne(raw) {
  if (!isObject(raw)) return {}
  return /** @type {ModelSettings} */ (Object.fromEntries(FIELD_NAMES.filter((name) => FIELDS[name].ok(own(raw, name))).map((name) => [name, raw[name]])))
}

/** 全部参数（坏的去掉，空的不留）。 @param {SettingsLike} file @returns {Record<string, ModelSettings>} */
export function modelSettingsOf(file) {
  if (!isObject(file.modelSettings)) return {}
  return Object.fromEntries(Object.entries(file.modelSettings).map(([model, raw]) => [model, readOne(raw)]).filter(([, value]) => Object.keys(value).length > 0))
}

/** 一家的映射（坏的去掉）。 @param {SettingsLike} file @param {string} provider @returns {Record<string, string>} */
export function mappingsOf(file, provider) {
  const table = isObject(file.modelMappings) ? own(file.modelMappings, provider) : undefined
  if (!isObject(table)) return {}
  return /** @type {Record<string, string>} */ (Object.fromEntries(Object.entries(table).filter(([request, model]) => isModelId(model) && model !== request)))
}

/** 这家的一个请求名归到哪个实际模型：没写映射就是同名。 @param {SettingsLike} file @param {string} provider @param {string} request */
export function actualModelOf(file, provider, request) {
  const table = isObject(file.modelMappings) ? own(file.modelMappings, provider) : undefined
  const model = isObject(table) ? own(table, request) : undefined
  return isModelId(model) ? model : request
}

/** 这家的一个请求名该用的参数（没有是空的）。 @param {SettingsLike} file @param {string} provider @param {string} request @returns {ModelSettings} */
export function settingsFor(file, provider, request) {
  return isObject(file.modelSettings) ? readOne(own(file.modelSettings, actualModelOf(file, provider, request))) : {}
}

/** 人加的模型（坏的去掉、同名的只留头一个）。 @param {SettingsLike} file @param {string} provider @returns {Array<{ id: string, contextWindow?: number }>} */
export function localModelsOf(file, provider) {
  const list = isObject(file.localModels) ? own(file.localModels, provider) : undefined
  if (!Array.isArray(list)) return []
  const seen = new Set()
  return list.flatMap((entry) => {
    const id = isObject(entry) ? entry.id : undefined
    if (!isModelId(id) || seen.has(id)) return []
    seen.add(id)
    return [{ id, ...(FIELDS.contextWindow.ok(entry.contextWindow) ? { contextWindow: entry.contextWindow } : {}) }]
  })
}

/** 总闸：明写了 false 才是关。 @param {SettingsLike} file */
export const autoSwitchAllOf = (file) => file.autoSwitchAll !== false

/** 人设的上下文落到真实范围里：不超过真实窗口（查不到就不管），也不小于下限；没设是 undefined。 @param {ModelSettings} settings @param {RealLimits} real */
export function contextWindowFor(settings, real) {
  if (settings.contextWindow === undefined) return undefined
  return typeof real.contextWindow === 'number' ? Math.min(settings.contextWindow, real.contextWindow) : settings.contextWindow
}
/** 人设的输出上限落到真实范围里；没设是 undefined。 @param {ModelSettings} settings @param {RealLimits} real */
export function maxOutputFor(settings, real) {
  if (settings.maxOutput === undefined) return undefined
  return typeof real.maxOutput === 'number' ? Math.min(settings.maxOutput, real.maxOutput) : settings.maxOutput
}

/**
 * DSH 的压缩把 defaultMaxTokens 整份算作预留，还要再留 65536 的余量；剩下的（窗口 − 输出上限 − 65536）是压缩的门槛，对话连同系统提示词、
 * 工具表都得在它底下。不大于 0 就抛；只比 0 大一点也不行：真 DSH 里门槛是 1 时，切到这个模型照样以 MODEL_SWITCH_COMPACTION_FAILED 失败。
 * 所以输出上限至多占去掉余量之后的一半，另一半留给对话；一点也留不出是 undefined（不写这一项，DSH 就不预留）。
 * @param {number | undefined} maxOutput @param {number | undefined} contextWindow 最终交给 DSH 的窗口；没有就不夹
 */
export function reservableOutput(maxOutput, contextWindow) {
  if (maxOutput === undefined || contextWindow === undefined) return maxOutput
  const most = Math.min(maxOutput, Math.floor((contextWindow - (MIN_CONTEXT_WINDOW - 1)) / 2))
  return most < 1 ? undefined : most
}

/** @param {string} message */
const bad = (message) => new ServiceError(ERROR_CODES.BAD_REQUEST, message)
/** 必填的模型 id。 @param {unknown} value @param {string} name @returns {string} */
export function requireModelId(value, name) {
  if (!isModelId(value)) throw bad(`${name} 必填：一个模型 id（不超过 ${MAX_MODEL_ID} 个字，两头没有空格）`)
  return value
}
/** 自定义模型的上下文：没给是 undefined，越界就抛。 @param {unknown} value @returns {number | undefined} */
export function requireContextWindow(value) {
  if (value === undefined || value === null) return undefined
  if (!FIELDS.contextWindow.ok(value)) throw bad(FIELDS.contextWindow.say)
  return /** @type {number} */ (value)
}

/** 换掉表里的一项；value 为 null 是删掉。不改入参。 @template T @param {Record<string, T>} table @param {string} key @param {T | null} value @returns {Record<string, T>} */
export function withEntry(table, key, value) {
  const rest = Object.entries(table).filter(([name]) => name !== key)
  return Object.fromEntries(value === null ? rest : [...rest, [key, value]])
}

/**
 * 一次改动并进存着的那一份：值为 null 是删这一项，删空了整条拿掉。越界、不认识的键抛 BAD_REQUEST（写明哪一项），一项也不改。
 * @param {SettingsLike} file @param {string} model 实际模型 @param {unknown} patch
 * @returns {Record<string, ModelSettings>} 新的 modelSettings
 */
export function patchModelSettings(file, model, patch) {
  if (!isObject(patch) || Object.keys(patch).length === 0) throw bad('patch 必填：要改的几项（' + FIELD_NAMES.join('、') + '），值为 null 是删掉这一项')
  for (const [name, value] of Object.entries(patch)) {
    if (!Object.hasOwn(FIELDS, name)) throw bad('不认识的设置项：' + name.slice(0, MAX_LABEL))
    if (value !== null && !FIELDS[/** @type {keyof ModelSettings} */ (name)].ok(value)) throw bad(FIELDS[/** @type {keyof ModelSettings} */ (name)].say)
  }
  const current = modelSettingsOf(file)
  const next = Object.fromEntries(Object.entries({ ...own(current, model) ?? {}, ...patch }).filter(([, value]) => value !== null))
  return withEntry(current, model, Object.keys(next).length === 0 ? null : /** @type {ModelSettings} */ (next))
}
