// providers/chatgpt/quota：ChatGPT 常规登录的额度读数（chatgpt-native-wire.md 第 4.4 节）。
//
// 两个来源：
//   - 每次推理响应头里的 x-codex-{primary,secondary}-{used-percent,window-minutes,reset-at}（还有别的额度族 x-<名字>-…，带 x-<名字>-limit-name）
//     与 x-codex-credits-*：适配器拿到响应头时调 quotaFromHeaders，交出一个小对象，不留响应对象；
//   - GET {base}/backend-api/wham/usage（未公开）：面板刷新与登录后的第一次读数调 fetchQuota。
// 窗口归成插件的形状 { kind, scope?, usedPercent, resetsAt, status }：300 分钟是 5h，一周是 weekly，别的时长是 rolling（时长进 scope），
// 读不出时长就是 unknown。读不到的就是读不到：没有数据不编数，响应头里没有额度时返回 null。
import { isObject, headerValue } from '../responses/errors.js'
import { ChatgptWireError, CODEX_BASELINE_VERSION, DEFAULT_BASE_URL, getJson, validateBaseUrl } from './wire.js'

/** 读额度的超时。 */
export const USAGE_TIMEOUT_MS = 15_000
const MAX_USAGE_BYTES = 1024 * 1024
const NAME_SHAPE = /^[\x20-\x7e]{1,80}$/
const FAMILY_SUFFIX = '-primary-used-percent'

/**
 * @typedef {{ kind: string, scope?: string, usedPercent: number, resetsAt: string | null, status: string | null }} QuotaWindow
 * @typedef {{ hasCredits: boolean, unlimited: boolean, balance: string | null }} QuotaCredits
 * @typedef {{ windows: QuotaWindow[], credits?: QuotaCredits, reachedType?: string }} HeaderQuota
 * @typedef {{ windows: QuotaWindow[], plan?: string, credits?: QuotaCredits, allowed?: boolean, limitReached?: boolean, reachedType?: string }} UsageQuota
 * @typedef {import('./wire.js').AuthSource} AuthSource
 */

/**
 * 窗口时长（分钟）→ 契约里的 kind。认不出的时长归为 rolling，原时长进 scope；没有时长就是 unknown。
 * @param {number | undefined} minutes
 * @returns {{ kind: string, scope?: string }}
 */
export function windowKind(minutes) {
  if (minutes === undefined || !Number.isFinite(minutes) || minutes <= 0) return { kind: 'unknown' }
  if (minutes === 300) return { kind: '5h' }
  if (minutes === 7 * 24 * 60) return { kind: 'weekly' }
  if (minutes === 30 * 24 * 60 || minutes === 31 * 24 * 60) return { kind: 'monthly' }
  return { kind: 'rolling', scope: `${minutes} 分钟` }
}

/** epoch 秒 → ISO；不是正数就是 null。 @param {number | undefined} seconds */
function isoFromSeconds(seconds) {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return null
  const date = new Date(seconds < 1e11 ? seconds * 1000 : seconds)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/** @param {string | undefined} raw */
function headerFloat(raw) {
  if (raw === undefined || !/^\s*-?\d+(\.\d+)?\s*$/.test(raw)) return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

/** @param {string | undefined} raw */
function headerInt(raw) {
  if (raw === undefined || !/^\s*-?\d+\s*$/.test(raw)) return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : undefined
}

/** @param {string | undefined} raw */
function headerBool(raw) {
  const value = raw?.trim().toLowerCase()
  return value === 'true' || value === '1' ? true : value === 'false' || value === '0' ? false : undefined
}

/** 响应头的名字（小写）。 @param {any} headers @returns {string[]} */
function headerNames(headers) {
  if (headers === null || headers === undefined) return []
  if (typeof headers.keys === 'function' && typeof headers.get === 'function') return [...headers.keys()].map((name) => String(name).toLowerCase())
  return typeof headers === 'object' ? Object.keys(headers).map((name) => name.toLowerCase()) : []
}

/**
 * 一个额度族的一个窗口（照 Codex：used-percent 读不出就没有这个窗口；用量、时长、重置时刻全是零或缺席也算没有）。
 * @param {any} headers @param {string} prefix 如 x-codex-primary
 * @returns {{ used: number, minutes?: number, resetsAt: string | null } | undefined}
 */
function headerWindow(headers, prefix) {
  const used = headerFloat(headerValue(headers, `${prefix}-used-percent`))
  if (used === undefined) return undefined
  const minutes = headerInt(headerValue(headers, `${prefix}-window-minutes`))
  const reset = headerInt(headerValue(headers, `${prefix}-reset-at`))
  if (used === 0 && (minutes === undefined || minutes === 0) && reset === undefined) return undefined
  return { used, ...(minutes === undefined ? {} : { minutes }), resetsAt: isoFromSeconds(reset) }
}

/**
 * 推理响应头 → 额度读数（适配器在每次响应后调用；错误响应的头也带着额度，照样读）。头里没有任何额度就是 null（读不到，不编）。
 * 主额度族 codex 的窗口不带 scope；别的额度族带 x-<名字>-limit-name（没有就用族名）。
 * x-codex-rate-limit-reached-type 在场时，用量到 100% 的窗口标 rejected；否则不替上游下结论。
 * @param {any} headers Headers 或普通对象
 * @returns {HeaderQuota | null}
 */
export function quotaFromHeaders(headers) {
  /** @type {QuotaWindow[]} */
  const windows = []
  const reachedRaw = headerValue(headers, 'x-codex-rate-limit-reached-type')?.trim()
  const reachedType = reachedRaw !== undefined && /^[a-z0-9_]{1,64}$/i.test(reachedRaw) ? reachedRaw : undefined
  const families = ['codex']
  for (const name of headerNames(headers)) {
    if (!name.startsWith('x-') || !name.endsWith(FAMILY_SUFFIX)) continue
    const family = name.slice(2, -FAMILY_SUFFIX.length)
    if (family !== '' && family !== 'codex' && /^[a-z0-9_-]{1,64}$/.test(family) && !families.includes(family)) families.push(family)
  }
  for (const family of families) {
    const named = headerValue(headers, `x-${family}-limit-name`)?.trim()
    const scope = family === 'codex' ? undefined : named !== undefined && NAME_SHAPE.test(named) ? named : family.replace(/-/g, '_')
    for (const slot of ['primary', 'secondary']) {
      const window = headerWindow(headers, `x-${family}-${slot}`)
      if (window === undefined) continue
      const kind = windowKind(window.minutes)
      windows.push({
        kind: kind.kind,
        ...(scope !== undefined ? { scope } : kind.scope === undefined ? {} : { scope: kind.scope }),
        usedPercent: Math.max(0, window.used),
        resetsAt: window.resetsAt,
        status: family === 'codex' && reachedType !== undefined && window.used >= 100 ? 'rejected' : null,
      })
    }
  }
  const hasCredits = headerBool(headerValue(headers, 'x-codex-credits-has-credits'))
  const unlimited = headerBool(headerValue(headers, 'x-codex-credits-unlimited'))
  const balanceRaw = headerValue(headers, 'x-codex-credits-balance')?.trim()
  const credits = hasCredits === undefined || unlimited === undefined ? undefined : {
    hasCredits,
    unlimited,
    balance: balanceRaw !== undefined && /^-?\d+(\.\d+)?(e-?\d+)?$/i.test(balanceRaw) ? balanceRaw : null,
  }
  if (windows.length === 0 && credits === undefined) return null
  return { windows, ...(credits === undefined ? {} : { credits }), ...(reachedType === undefined ? {} : { reachedType }) }
}

/**
 * wham/usage 的一个窗口：{ used_percent, limit_window_seconds, reset_after_seconds, reset_at }。
 * @param {unknown} raw @param {number} now @param {string | undefined} scope @param {boolean} reached
 * @returns {QuotaWindow | undefined}
 */
function usageWindow(raw, now, scope, reached) {
  if (!isObject(raw)) return undefined
  const used = typeof raw.used_percent === 'number' && Number.isFinite(raw.used_percent) ? raw.used_percent : undefined
  if (used === undefined) return undefined
  const seconds = typeof raw.limit_window_seconds === 'number' && Number.isFinite(raw.limit_window_seconds) && raw.limit_window_seconds > 0 ? raw.limit_window_seconds : undefined
  // Codex 的换算：秒数向上取整成分钟。
  const kind = windowKind(seconds === undefined ? undefined : Math.ceil(seconds / 60))
  const resetAt = typeof raw.reset_at === 'number' && raw.reset_at > 0 ? isoFromSeconds(raw.reset_at) : null
  const after = typeof raw.reset_after_seconds === 'number' && Number.isFinite(raw.reset_after_seconds) && raw.reset_after_seconds > 0 ? raw.reset_after_seconds : undefined
  return {
    kind: kind.kind,
    ...(scope !== undefined ? { scope } : kind.scope === undefined ? {} : { scope: kind.scope }),
    usedPercent: Math.max(0, used),
    resetsAt: resetAt ?? (after === undefined ? null : new Date(now + after * 1000).toISOString()),
    status: reached && used >= 100 ? 'rejected' : null,
  }
}

/**
 * GET wham/usage 的响应 → 额度读数。rate_limit 的两个窗口是主额度；additional_rate_limits 的每一项按 limit_name 进 scope；
 * credits 原样带出（点数不是货币，不进余额）。读不出的窗口不编：一个窗口都没有时 windows 为空，由上层显示「查不到」。
 * @param {unknown} body
 * @param {{ now?: number }} [options]
 * @returns {UsageQuota}
 */
export function parseUsage(body, options = {}) {
  if (!isObject(body)) throw new ChatgptWireError('ChatGPT 的额度响应不是 JSON 对象', 'MALFORMED_RESPONSE')
  const now = options.now ?? Date.now()
  const limit = isObject(body.rate_limit) ? body.rate_limit : undefined
  const reached = limit?.limit_reached === true
  /** @type {QuotaWindow[]} */
  const windows = []
  for (const raw of [limit?.primary_window, limit?.secondary_window]) {
    const window = usageWindow(raw, now, undefined, reached)
    if (window !== undefined) windows.push(window)
  }
  if (Array.isArray(body.additional_rate_limits)) {
    for (const extra of body.additional_rate_limits) {
      if (!isObject(extra) || !isObject(extra.rate_limit)) continue
      const name = typeof extra.limit_name === 'string' && NAME_SHAPE.test(extra.limit_name) ? extra.limit_name
        : typeof extra.metered_feature === 'string' && NAME_SHAPE.test(extra.metered_feature) ? extra.metered_feature : 'other'
      const extraReached = extra.rate_limit.limit_reached === true
      for (const raw of [extra.rate_limit.primary_window, extra.rate_limit.secondary_window]) {
        const window = usageWindow(raw, now, name, extraReached)
        if (window !== undefined) windows.push(window)
      }
    }
  }
  const creditsRaw = isObject(body.credits) ? body.credits : undefined
  const credits = creditsRaw !== undefined && typeof creditsRaw.has_credits === 'boolean' && typeof creditsRaw.unlimited === 'boolean'
    ? {
      hasCredits: creditsRaw.has_credits,
      unlimited: creditsRaw.unlimited,
      balance: typeof creditsRaw.balance === 'string' && /^-?\d+(\.\d+)?(e-?\d+)?$/i.test(creditsRaw.balance) ? creditsRaw.balance : null,
    }
    : undefined
  const plan = typeof body.plan_type === 'string' && /^[a-z0-9_]{1,40}$/i.test(body.plan_type) && body.plan_type !== 'unknown' ? body.plan_type : undefined
  const reachedKind = isObject(body.rate_limit_reached_type) ? body.rate_limit_reached_type.type : undefined
  return {
    windows,
    ...(plan === undefined ? {} : { plan }),
    ...(credits === undefined ? {} : { credits }),
    ...(typeof limit?.allowed === 'boolean' ? { allowed: limit.allowed } : {}),
    ...(typeof limit?.limit_reached === 'boolean' ? { limitReached: limit.limit_reached } : {}),
    ...(typeof reachedKind === 'string' && /^[a-z0-9_]{1,64}$/i.test(reachedKind) ? { reachedType: reachedKind } : {}),
  }
}

/**
 * 读一次 wham/usage（面板刷新、登录后的第一次读数）。头同推理（Authorization、chatgpt-account-id、originator、User-Agent、version）。
 * clientVersion 是这次发的 Codex 版本：调用方每次读时给当时生效的那个（缺省是内置底线）。
 * 401 经 auth.refresh 换令牌重发一次；其余失败是 ChatgptWireError（码同推理的错误表），由宿主换成 QUOTA_* 码。
 * @param {{
 *   auth: AuthSource,
 *   fetch?: typeof globalThis.fetch,
 *   baseUrl?: string,
 *   clientVersion?: string,
 *   timeoutMs?: number,
 *   now?: () => number,
 *   signal?: AbortSignal,
 * }} input
 * @returns {Promise<UsageQuota>}
 */
export async function fetchQuota(input) {
  const now = input.now ?? Date.now
  const base = validateBaseUrl(input.baseUrl ?? DEFAULT_BASE_URL)
  const { body } = await getJson({
    fetch: input.fetch ?? ((url, init) => globalThis.fetch(url, init)),
    url: base + '/wham/usage',
    auth: input.auth,
    clientVersion: input.clientVersion ?? CODEX_BASELINE_VERSION,
    timeoutMs: input.timeoutMs ?? USAGE_TIMEOUT_MS,
    maxBytes: MAX_USAGE_BYTES,
    now,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  return parseUsage(body, { now: now() })
}

/** 两个重置时刻算不算变了：一个有一个没有算变；都有时相差一分钟以上才算（由「几秒后重置」换算来的时刻每次都差几秒）。 @param {string | null} a @param {string | null} b */
function resetMoved(a, b) {
  if (a === null || b === null) return a !== b
  return Math.abs(Date.parse(a) - Date.parse(b)) >= 60_000
}

/**
 * 两份读数之间的变化值不值得落盘（第 4.4 节的规矩：任一窗口用量变动 ≥ 1 个百分点、重置时刻变了、窗口增减、用尽标记变了）。
 * 只比窗口；调用方另按「距上次落盘 ≥ 60 秒」兜底。
 * @param {{ windows: readonly QuotaWindow[] } | null | undefined} previous
 * @param {{ windows: readonly QuotaWindow[] } | null | undefined} next
 */
export function quotaChanged(previous, next) {
  const before = previous?.windows ?? []
  const after = next?.windows ?? []
  if (before.length !== after.length) return true
  for (let i = 0; i < after.length; i++) {
    const a = before[i]
    const b = after[i]
    if (a.kind !== b.kind || (a.scope ?? null) !== (b.scope ?? null) || a.status !== b.status || resetMoved(a.resetsAt, b.resetsAt)) return true
    if (Math.abs(a.usedPercent - b.usedPercent) >= 1) return true
  }
  return false
}
