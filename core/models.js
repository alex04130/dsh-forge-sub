// core/models：把各来源的模型目录归一成 GET /subscription/models 的契约。纯逻辑。
//
// 三种来源（source）：
//   catalog  —— 官方渠道实时列出的（runtime 的模型列表、DSH 路由目录）。
//   local    —— 用户自己在 models.json 里登记的。
//   fallback —— 实时目录拿不到时用的内置兜底表。界面必须把它和 catalog 区分开，不能当成实时数据。
// 同一个模型 id 多处出现时：catalog 的元数据优先，其次 local，最后 fallback。
// 上下文窗口、最大输出这类数字来源没给就是 null，不编。
import { PROVIDERS, canonicalProviderId, MASCOTS } from './ids.js'
import { ServiceError, ERROR_CODES } from './errors.js'

export const MODEL_SOURCES = Object.freeze(['catalog', 'local', 'fallback'])

/** @param {unknown} value */
function positiveInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : null
}

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * 从模型 id 猜系列，仅在来源没给 series 时使用；猜不出就用整个 id。
 * 例：claude-opus-5-5-high → series=claude-opus；gemini-4-neon-high → series=gemini-4-neon。
 * @param {string} id
 * @returns {{ series: string, subSeries?: string }}
 */
export function seriesOf(id) {
  const effort = /^(.*)-(low|medium|high|xhigh|max)$/.exec(id)
  const base = effort === null ? id : effort[1]
  const claude = /^(claude)-(opus|sonnet|haiku|fable|mythos)\b/.exec(base)
  if (claude !== null) return { series: claude[1] + '-' + claude[2], ...(effort === null ? {} : { subSeries: effort[2] }) }
  const versioned = /^([a-z]+(?:-[a-z]+)*?-\d+(?:\.\d+)?(?:-[a-z]+)?)/.exec(base)
  const series = versioned === null ? base : versioned[1]
  return { series, ...(effort === null ? {} : { subSeries: effort[2] }) }
}

/** 大系列（「模型」页的分组）：id 里先认出哪个就是哪个，都不是归 other。 */
export const FAMILIES = Object.freeze(['deepseek', 'gpt', 'claude', 'gemini', 'kimi', 'grok', 'glm', 'qwen', 'minimax', 'mimo', 'other'])
const FAMILY_WORDS = Object.freeze(/** @type {Array<[string, RegExp]>} */ ([
  ['deepseek', /deepseek/], ['gpt', /(^|[^a-z])(gpt|codex|o\d)(?![a-z])/], ['claude', /claude|(^|[^a-z])(opus|sonnet|haiku|fable)(?![a-z])/], ['gemini', /gemini/],
  ['kimi', /kimi|moonshot/], ['grok', /grok/], ['glm', /(^|[^a-z])glm/], ['qwen', /qwen|(^|[^a-z])qwq/], ['minimax', /minimax/], ['mimo', /(^|[^a-z])mimo/],
]))
/** 模型 id 归哪个大系列。只给「模型与提供商」页分组用；seriesOf 是更细的那一种，别的地方在用，两个互不相干。 @param {string} id */
export function familyOf(id) {
  const lower = String(id).toLowerCase()
  return FAMILY_WORDS.find(([, words]) => words.test(lower))?.[0] ?? 'other'
}

/** 大系列 → 面板上的小人。只此一份：面板照宿主给的 familyMascot 与 attributedMascots 画。没列的（qwen、minimax、mimo、other）没有小人。 @type {Readonly<Record<string, string>>} */
export const FAMILY_MASCOTS = Object.freeze({ deepseek: 'whale', gpt: 'gpt', claude: 'xiaoke', gemini: 'gemini', kimi: 'kimi', grok: 'grok', glm: 'fox' })
/** 一个大系列的小人；没有是 null。 @param {string} family */
export const mascotOfFamily = (family) => (Object.hasOwn(FAMILY_MASCOTS, family) ? FAMILY_MASCOTS[family] : null)
/** 几个大系列的小人，去重，照 MASCOTS 的次序。 @param {Iterable<string>} families @returns {string[]} */
export function mascotsOfFamilies(families) {
  const found = new Set([...families].map(mascotOfFamily))
  return MASCOTS.filter((id) => found.has(id))
}

/**
 * @typedef {{ id: string, label?: string | null, series?: string | null, subSeries?: string | null, contextWindow?: number | null, maxOutput?: number | null,
 *   efforts?: string[], defaultEffort?: string | null, supportsTemperature?: boolean, training?: boolean, monthlyUsage?: Record<string, number> | null }} RawModel
 *   后五项来源给了才带出来：真实的推理档位（从低到高）与缺省档、收不收温度、内容会不会拿去训练、每月额度（美元，套餐 → 数，原样）。
 */

/**
 * DSH 的精确模型信息里的推理档位 → 目录行的 efforts、defaultEffort（从低到高，次序照适配器交给 DSH 的）。
 * @param {any} info
 */
export function effortsOf(info) {
  const efforts = Array.isArray(info.reasoning?.efforts) ? info.reasoning.efforts : []
  return {
    efforts: efforts.map((/** @type {any} */ effort) => effort?.id).filter((/** @type {unknown} */ id) => typeof id === 'string'),
    defaultEffort: typeof info.reasoning?.defaultEffort === 'string' ? info.reasoning.defaultEffort : null,
  }
}

/**
 * @param {RawModel} model
 * @param {'catalog' | 'local' | 'fallback'} source
 * @param {boolean} enabled
 */
function normalizeModel(model, source, enabled) {
  const guessed = seriesOf(model.id)
  const subSeries = text(model.subSeries) ?? guessed.subSeries ?? null
  return {
    id: model.id,
    label: text(model.label) ?? model.id,
    series: text(model.series) ?? guessed.series,
    ...(subSeries === null ? {} : { subSeries }),
    contextWindow: positiveInt(model.contextWindow),
    maxOutput: positiveInt(model.maxOutput),
    ...(Array.isArray(model.efforts) ? { efforts: model.efforts.filter((effort) => typeof effort === 'string'), defaultEffort: text(model.defaultEffort) } : {}),
    ...(typeof model.supportsTemperature === 'boolean' ? { supportsTemperature: model.supportsTemperature } : {}),
    ...(model.training === true ? { training: true } : {}),
    ...(model.monthlyUsage !== null && typeof model.monthlyUsage === 'object' ? { monthlyUsage: { ...model.monthlyUsage } } : {}),
    source,
    enabled,
  }
}

/**
 * @param {{
 *   now: number,
 *   sources?: Record<string, { catalog?: RawModel[] | null, catalogError?: string | null, local?: RawModel[], fallback?: RawModel[], addable?: any[] } | undefined>,
 *   disabled?: Record<string, string[]>,
 *   limits?: Record<string, { models?: string[] }>,
 *   allowlist?: Record<string, string[]>,
 * }} input  sources[provider].catalog 为 null/缺省表示「实时目录拿不到」，catalogError 是原因；
 *   addable 是可以手动加的（线上有、内层还不认识），原样带出。
 */
export function buildModels(input) {
  if (typeof input?.now !== 'number' || !Number.isFinite(input.now)) throw new TypeError('buildModels: now 必填（毫秒 epoch）')
  const sources = input.sources ?? {}
  const providers = PROVIDERS.map((info) => {
    const entry = sources[info.id] ?? {}
    const disabled = new Set(input.disabled?.[info.id] ?? [])
    const haveCatalog = Array.isArray(entry.catalog)
    /** @type {Map<string, ReturnType<typeof normalizeModel>>} */
    const byId = new Map()
    const add = (list, source) => {
      for (const model of Array.isArray(list) ? list : []) {
        if (typeof model?.id !== 'string' || model.id === '' || byId.has(model.id)) continue
        byId.set(model.id, normalizeModel(model, source, !disabled.has(model.id)))
      }
    }
    add(entry.catalog, 'catalog')
    add(entry.local, 'local')
    // 兜底表只在实时目录拿不到时才用；拿得到时混进来会让过时的模型看起来还在。
    if (!haveCatalog) add(entry.fallback, 'fallback')
    const models = [...byId.values()]
    const reason = haveCatalog ? null : (text(entry.catalogError) ?? '还没有读到这家的模型目录')
    return {
      id: info.id,
      name: info.name,
      kind: info.kind,
      state: haveCatalog ? 'available' : 'unknown',
      ...(reason === null ? {} : { reason }),
      models,
      ...(Array.isArray(entry.addable) ? { addable: entry.addable } : {}),
    }
  })
  return {
    at: new Date(input.now).toISOString(),
    providers,
    limits: normalizeLimits(input.limits),
    allowlist: normalizeAllowlist(input.allowlist),
  }
}

/**
 * limits：窗口键 → 受它约束的模型名单。例：{ '7d_oi': { models: ['claude-fable-5-2'] } }。
 * @param {unknown} limits
 * @returns {Record<string, { models: string[] }>}
 */
export function normalizeLimits(limits) {
  /** @type {Record<string, { models: string[] }>} */
  const out = {}
  if (limits === null || typeof limits !== 'object') return out
  for (const [key, value] of Object.entries(limits)) {
    const models = Array.isArray(/** @type {any} */ (value)?.models) ? /** @type {any} */ (value).models.filter((model) => typeof model === 'string' && model !== '') : []
    if (key !== '') out[key] = { models: [...new Set(models)].sort() }
  }
  return out
}

/**
 * allowlist：模型 id → 允许使用它的账号 id 名单。没有条目表示不限制。
 * @param {unknown} allowlist
 * @returns {Record<string, string[]>}
 */
export function normalizeAllowlist(allowlist) {
  /** @type {Record<string, string[]>} */
  const out = {}
  if (allowlist === null || typeof allowlist !== 'object') return out
  for (const [model, accounts] of Object.entries(allowlist)) {
    if (model === '' || !Array.isArray(accounts)) continue
    out[model] = [...new Set(accounts.filter((accountId) => typeof accountId === 'string' && accountId !== ''))].sort()
  }
  return out
}

/**
 * 启用 / 停用一个模型：返回新的 disabled 表（不改入参）。供应商不认识就报错；模型 id 不校验是否在目录里
 * （目录可能暂时拿不到，停用一个当前看不到的模型是合法操作）。
 * @param {Record<string, string[]> | undefined} disabled
 * @param {string} provider
 * @param {string} modelId
 * @param {boolean} enabled
 * @returns {Record<string, string[]>}
 */
export function setModelEnabled(disabled, provider, modelId, enabled) {
  const id = canonicalProviderId(provider)
  if (id === null) throw new ServiceError(ERROR_CODES.UNKNOWN_PROVIDER, '不认识的供应商：' + String(provider))
  if (typeof modelId !== 'string' || modelId === '') throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'model 必填')
  const next = { ...(disabled ?? {}) }
  const current = new Set(next[id] ?? [])
  if (enabled) current.delete(modelId)
  else current.add(modelId)
  if (current.size === 0) delete next[id]
  else next[id] = [...current].sort()
  return next
}
