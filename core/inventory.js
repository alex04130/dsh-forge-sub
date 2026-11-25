// core/inventory：把各供应商的账号与读数归一成 GET /subscription/inventory 的契约。
// 纯逻辑：不读文件、不发网络、不查系统时钟（now 由调用方给）。
//
// 硬规则（属于语义，所以写在这里而不是某个调用方）：
//   1. state 只有 available / blocked / unknown。**unknown 永远不许被渲染成 blocked**——没有数据 ≠ 没额度。
//   2. 没有任何窗口也没有余额时，必须带 quotaError 说明原因，否则分不清「真没额度」和「查不到」。
//   3. 每个供应商都必须出现在结果里，查不到就 unknown + reason；消失会被读成不可用。
//   4. 负面结论要有新鲜证据：超过 EVIDENCE_MAX_AGE_MS 的「打满」读数不算数，该账号退回 unknown。
//      正面结论（还有余量 / 还有余额）可以沿用旧读数，但 quotaSource 会标 stale、ageMs 如实给出。
//   5. ageMs 每次归一时现算，不缓存；数据来源只由读数年龄与上次刷新结果决定，不因「有余额」而强行算 live。
//   6. 停用的账号照常出现在结果里（enabled:false），只是不参与供应商级状态与可用数。
import { PROVIDERS, canonicalWindow } from './ids.js'
import { EVIDENCE_MAX_AGE_MS, ageOf, sourceOf } from './freshness.js'

export const STATES = Object.freeze(['available', 'blocked', 'unknown'])
export const SOURCES = Object.freeze(['live', 'stale', 'unavailable'])

/** 常见原因：code 稳定（给界面做多语言），text 是缺省的中文说法。 */
export const REASONS = Object.freeze({
  'no-accounts': '还没有登记任何账号',
  'all-disabled': '所有账号都已停用',
  'no-reading': '还没有读到过额度',
  'not-queryable': '这家没有可查询额度的官方接口',
  'runtime-not-connected': '官方 runtime 尚未接入，暂时读不到额度',
  'empty-reading': '读数里没有任何额度窗口或余额',
  'stale-exhausted': '上次读数显示已用尽，但读数已过期，无法确认现在是否仍然用尽',
  'refresh-failed': '刷新额度失败',
})

/** 上游明确表示「拒绝」的窗口状态写法（各家不同，统一小写比较）。 */
const REJECTED_STATUSES = new Set(['rejected', 'rate-limited', 'rate_limited', 'exhausted', 'blocked'])

const CURRENCIES = Object.freeze(['CNY', 'USD'])

/** @param {unknown} value */
function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * 时刻归一成 ISO 文本。数字按毫秒 epoch；明显是秒（小于 1e11）的按秒。读不懂就是 null（不编）。
 * @param {unknown} value
 * @returns {string | null}
 */
export function toIso(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e11 ? value * 1000 : value
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  if (typeof value === 'string' && value !== '') {
    const date = new Date(value)
    // epoch 0（1970-01-01）是上游「没有这个时刻」的占位，不是真实时间（agy 对没用过的窗口就这么给）。
    return Number.isNaN(date.getTime()) || date.getTime() <= 0 ? null : date.toISOString()
  }
  return null
}

/**
 * 单个窗口归一：kind 走规范表；usedPercent / resetsAt 没有就是 null。
 * @param {any} window
 */
export function normalizeWindow(window) {
  const { kind, scope } = canonicalWindow(window?.kind, window?.scope)
  const usedPercent = finite(window?.usedPercent)
  return {
    kind,
    usedPercent: usedPercent === null ? null : Math.max(0, usedPercent),
    resetsAt: toIso(window?.resetsAt),
    status: text(window?.status),
    ...(scope === undefined ? {} : { scope }),
  }
}

/**
 * 余额归一成 { CNY?: {total, granted?, toppedUp?}, USD?: {...} }。没有币种的 credits 不硬塞。
 * @param {any} balances
 * @returns {Record<string, { total: number, granted?: number, toppedUp?: number }> | null}
 */
export function normalizeBalances(balances) {
  if (balances === null || typeof balances !== 'object') return null
  /** @type {Record<string, { total: number, granted?: number, toppedUp?: number }>} */
  const out = {}
  for (const currency of CURRENCIES) {
    const entry = balances[currency]
    const total = finite(entry?.total)
    if (total === null) continue
    const granted = finite(entry?.granted)
    const toppedUp = finite(entry?.toppedUp)
    out[currency] = { total, ...(granted === null ? {} : { granted }), ...(toppedUp === null ? {} : { toppedUp }) }
  }
  return Object.keys(out).length === 0 ? null : out
}

/**
 * 这个窗口此刻能不能当作「已用尽」的证据。
 * 条件：读数够新（≤ EVIDENCE_MAX_AGE_MS）、且（用量 ≥100% 或上游状态是拒绝）、且还没过重置时刻。
 * @param {{ usedPercent: number | null, resetsAt: string | null, status: string | null }} window
 * @param {number | null} ageMs
 * @param {number} now
 */
export function isExhaustedEvidence(window, ageMs, now) {
  if (ageMs === null || ageMs > EVIDENCE_MAX_AGE_MS) return false
  const full = (window.usedPercent !== null && window.usedPercent >= 100)
    || (window.status !== null && REJECTED_STATUSES.has(window.status.toLowerCase()))
  if (!full) return false
  if (window.resetsAt === null) return true
  return Date.parse(window.resetsAt) > now
}

/** 这个窗口显示「用尽」但读数太旧，或已过重置时刻——既不算打满，也不算有余量。 */
function isUnconfirmedExhaustion(window, ageMs, now) {
  const full = (window.usedPercent !== null && window.usedPercent >= 100)
    || (window.status !== null && REJECTED_STATUSES.has(window.status.toLowerCase()))
  return full && !isExhaustedEvidence(window, ageMs, now)
}

/**
 * @typedef {{
 *   fetchedAt?: number | null,
 *   windows?: any[],
 *   balances?: any,
 *   lastError?: { code?: string, message?: string, at?: number } | null,
 *   unavailable?: string | null,
 * }} RawReading  unavailable：这家或这个账号根本查不了时的原因 code（REASONS 的 key）或说明文字。
 *
 * @typedef {{
 *   accountId: string,
 *   label?: string | null,
 *   email?: string | null,
 *   plan?: string | null,
 *   enabled?: boolean,
 *   pinned?: boolean,
 *   multiplier?: number | null,
 *   reading?: RawReading | null,
 * }} RawAccount
 *
 * @typedef {{ provider: string, accountId: string, model?: string | null, scope: 'account' | 'member', untilMs: number, reason?: string }} Cooldown
 */

/** @param {string} codeOrText */
function reasonOf(codeOrText) {
  const known = REASONS[codeOrText]
  return known === undefined ? { code: 'custom', text: codeOrText } : { code: codeOrText, text: known }
}

/**
 * 账号归一。
 * @param {string} provider 规范 provider id
 * @param {RawAccount} account
 * @param {{ now: number, cooldowns?: ReadonlyArray<Cooldown>, fallbackReason?: string }} context
 */
export function normalizeAccount(provider, account, context) {
  const now = context.now
  const reading = account.reading ?? null
  const windows = Array.isArray(reading?.windows) ? reading.windows.map(normalizeWindow) : []
  const balances = normalizeBalances(reading?.balances)
  const ageMs = ageOf(reading?.fetchedAt, now)
  const lastErrorAt = finite(reading?.lastError?.at)
  const quotaSource = reading === null ? 'unavailable' : sourceOf({ provider, fetchedAt: reading.fetchedAt, windows, lastErrorAt }, now)

  /** @type {'available' | 'blocked' | 'unknown'} */
  let state = 'unknown'
  /** @type {{ code: string, text: string } | null} */
  let error = null

  const hasData = ageMs !== null && (windows.length > 0 || balances !== null)
  if (!hasData) {
    const why = text(reading?.unavailable) ?? text(reading?.lastError?.message) ?? context.fallbackReason
      ?? (ageMs === null ? 'no-reading' : 'empty-reading')
    error = reasonOf(why)
  } else if (windows.some((window) => isExhaustedEvidence(window, ageMs, now))) {
    state = 'blocked'
  } else if (windows.some((window) => isUnconfirmedExhaustion(window, ageMs, now))) {
    error = reasonOf('stale-exhausted')
  } else if (windows.some((window) => window.usedPercent !== null)) {
    state = 'available'
  } else if (balances !== null) {
    const positive = Object.values(balances).some((entry) => entry.total > 0)
    if (positive) state = 'available'
    // 余额为零是负面结论：只有实时读数才算数。
    else if (quotaSource === 'live') state = 'blocked'
    else error = reasonOf('stale-exhausted')
  } else {
    error = reasonOf('empty-reading')
  }

  // 有数据但上次刷新失败：状态照旧，原因要带出来（面板据此标「刷新失败」）。
  if (error === null && quotaSource === 'stale' && lastErrorAt !== null && lastErrorAt > Number(reading?.fetchedAt)) {
    const message = text(reading?.lastError?.message)
    error = { code: text(reading?.lastError?.code) ?? 'refresh-failed', text: message ?? REASONS['refresh-failed'] }
  }

  // 有旧读数、但现在已经没法再查（凭据没了、登录目录没了）：旧读数照常显示，原因必须带出来。
  if (error === null && hasData && text(reading?.unavailable) !== null) error = reasonOf(/** @type {string} */ (text(reading?.unavailable)))

  const active = (context.cooldowns ?? []).filter((entry) => entry.provider === provider && entry.accountId === account.accountId && entry.untilMs > now)
  const accountLevel = active.filter((entry) => entry.scope === 'account').reduce((max, entry) => Math.max(max, entry.untilMs), 0)
  const multiplier = finite(account.multiplier)

  return {
    accountId: account.accountId,
    label: text(account.label) ?? account.accountId,
    ...(text(account.email) === null ? {} : { email: text(account.email) }),
    ...(text(account.plan) === null ? {} : { plan: text(account.plan) }),
    state,
    enabled: account.enabled !== false,
    pinned: account.pinned === true,
    windows,
    ...(balances === null ? {} : { balances }),
    multiplier: multiplier !== null && multiplier > 0 ? multiplier : 1,
    cooldownUntil: accountLevel > 0 ? new Date(accountLevel).toISOString() : null,
    ...(active.length === 0 ? {} : {
      cooldowns: active.map((entry) => ({
        model: entry.scope === 'member' ? (entry.model ?? null) : null,
        until: new Date(entry.untilMs).toISOString(),
        reason: entry.reason ?? null,
      })),
    }),
    quotaSource,
    quotaError: error === null ? null : error.text,
    quotaErrorCode: error === null ? null : error.code,
    ageMs,
  }
}

/**
 * 账号此刻能不能计入「可用数」：启用、状态是 available、没有账号级冷却。
 * @param {{ enabled: boolean, state: string, cooldownUntil: string | null }} account
 */
export function countsAsAvailable(account) {
  return account.enabled && account.state === 'available' && account.cooldownUntil === null
}

/**
 * 供应商归一。供应商级状态是「已启用账号」的汇总：
 * 有任何可用 → available；已启用的账号全部 blocked → blocked；其余 → unknown（必须带 reason）。
 * @param {{ id: string, accounts?: RawAccount[], reason?: string | null, autoSwitch?: boolean }} provider
 * @param {{ now: number, cooldowns?: ReadonlyArray<Cooldown> }} context
 */
export function normalizeProvider(provider, context) {
  const info = PROVIDERS.find((entry) => entry.id === provider.id)
  const fallbackReason = text(provider.reason) ?? undefined
  const accounts = (Array.isArray(provider.accounts) ? provider.accounts : [])
    .map((account) => normalizeAccount(provider.id, account, { ...context, fallbackReason }))
  const enabled = accounts.filter((account) => account.enabled)
  const availableCount = accounts.filter(countsAsAvailable).length

  /** @type {'available' | 'blocked' | 'unknown'} */
  let state = 'unknown'
  /** @type {string | null} */
  let reason = null
  if (accounts.length === 0) reason = reasonOf(fallbackReason ?? 'no-accounts').text
  else if (enabled.length === 0) reason = REASONS['all-disabled']
  else if (availableCount > 0) state = 'available'
  else if (enabled.every((account) => account.state === 'blocked')) state = 'blocked'
  else {
    reason = enabled.map((account) => account.quotaError).find((value) => value !== null)
      ?? (enabled.some((account) => account.cooldownUntil !== null) ? '可用账号都在冷却中' : REASONS['no-reading'])
  }

  return {
    id: provider.id,
    name: info?.name ?? provider.id,
    kind: info?.kind ?? 'key',
    state,
    ...(reason === null ? {} : { reason }),
    autoSwitch: provider.autoSwitch !== false,
    availableCount,
    accounts,
  }
}

/**
 * 聚合成对外契约。sources 没给的供应商按 unknown 补上（不许消失）。
 * @param {{
 *   now: number,
 *   sources?: Record<string, { accounts?: RawAccount[], reason?: string | null, autoSwitch?: boolean } | undefined>,
 *   cooldowns?: ReadonlyArray<Cooldown>,
 * }} input
 */
export function buildInventory(input) {
  const now = finite(input?.now)
  if (now === null) throw new TypeError('buildInventory: now 必填（毫秒 epoch）')
  const sources = input.sources ?? {}
  const context = { now, cooldowns: input.cooldowns ?? [] }
  const providers = PROVIDERS.map((info) => normalizeProvider({ id: info.id, ...(sources[info.id] ?? {}) }, context))
  return {
    at: new Date(now).toISOString(),
    providers,
    autoSwitch: Object.fromEntries(providers.map((provider) => [provider.id, provider.autoSwitch])),
    availableCount: providers.reduce((sum, provider) => sum + provider.availableCount, 0),
  }
}
