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
import { PROVIDERS, canonicalWindow, loginKindOf } from './ids.js'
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

/** 保留一位小数。 @param {number} value */
const round1 = (value) => Math.round(value * 10) / 10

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
 * fetchedAt：窗口自己带的时刻（claude token 账号合并额度事件时留下的、这次事件没提到的窗口）原样带着，没有就不带（用整份读数的 fetchedAt）。
 * @param {any} window
 */
export function normalizeWindow(window) {
  const { kind, scope } = canonicalWindow(window?.kind, window?.scope)
  const usedPercent = finite(window?.usedPercent)
  const fetchedAt = finite(window?.fetchedAt)
  return {
    kind,
    usedPercent: usedPercent === null ? null : Math.max(0, usedPercent),
    // 面板显示的是「剩余」。读不到就是 null——读不到不等于剩余 0%。
    remainingPercent: usedPercent === null ? null : round1(Math.max(0, 100 - Math.max(0, usedPercent))),
    resetsAt: toIso(window?.resetsAt),
    status: text(window?.status),
    ...(scope === undefined ? {} : { scope }),
    ...(fetchedAt === null ? {} : { fetchedAt }),
  }
}

/**
 * 一个窗口的读数年龄：窗口自己带了时刻就按它（normalizeWindow 的 fetchedAt），不然是整份读数的年龄。
 * @param {{ fetchedAt?: number }} window @param {number | null} readingAgeMs @param {number} now
 */
export function windowAgeOf(window, readingAgeMs, now) {
  return typeof window.fetchedAt === 'number' ? ageOf(window.fetchedAt, now) : readingAgeMs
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
 *   bridgeAuthLost?: { at?: number, message?: string } | null,
 * }} RawReading  unavailable：这家或这个账号根本查不了时的原因 code（REASONS 的 key）或说明文字。
 *   bridgeAuthLost：模型桥的请求说登录失效、还没好（重新登录或桥在这个号上出了内容才去掉）；读额度成功不抹掉它。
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
 *   origin?: 'default' | 'managed' | 'credential',
 *   auth?: string | null,
 *   pool?: string | null,
 *   actions?: string[],
 * }} RawAccount  origin / auth / pool / actions 由服务层给出，原样带到契约里。
 *   pool：账号所在的池（core/ids 的 POOLS，例如 chatgpt 的 codex）；不属于任何池是 null。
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
  const windows = orderWindows(Array.isArray(reading?.windows) ? reading.windows.map(normalizeWindow) : [])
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
  } else if (windows.some((window) => isExhaustedEvidence(window, windowAgeOf(window, ageMs, now), now))) {
    state = 'blocked'
  } else if (windows.some((window) => isUnconfirmedExhaustion(window, windowAgeOf(window, ageMs, now), now))) {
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

  // 官方工具明确说「没登录 / 登录失效」，且这是最近一次读取的结果；或模型桥的请求这样说了、还没好。
  const needsLogin = (text(reading?.lastError?.code) === 'QUOTA_AUTH_REQUIRED'
    && lastErrorAt !== null && (finite(reading?.fetchedAt) === null || lastErrorAt > Number(reading?.fetchedAt)))
    || finite(reading?.bridgeAuthLost?.at) !== null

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
    origin: account.origin ?? 'default',
    needsLogin,
    auth: text(account.auth),
    pool: text(account.pool),
    actions: Array.isArray(account.actions) ? [...account.actions] : [],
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

// 短的窗口在前。rolling 是来源没给固定周期的滚动窗口，目前见到的都是几小时一轮，排在 5h 后面。
const KIND_ORDER = Object.freeze(['5h', 'rolling', 'weekly', '7d_oi', 'monthly', 'unknown'])
const kindRank = (/** @type {string} */ kind) => { const index = KIND_ORDER.indexOf(kind); return index === -1 ? KIND_ORDER.length : index }

/**
 * 窗口的显示顺序：不带 scope 的在前；带 scope 的按 scope 第一次出现的先后成组（来源先报哪个池，哪个池就在前，
 * 不按字母排）；组内短窗口在前。面板照这个顺序画，不再自己排。
 * @template {{ kind: string, scope?: string | null }} T
 * @param {T[]} windows
 * @returns {T[]}
 */
export function orderWindows(windows) {
  /** @type {Map<string, number>} */
  const seen = new Map()
  for (const window of windows) {
    const scope = window.scope ?? null
    if (scope !== null && !seen.has(scope)) seen.set(scope, seen.size)
  }
  const scopeRank = (/** @type {T} */ window) => (window.scope == null ? -1 : /** @type {number} */ (seen.get(window.scope)))
  return windows
    .map((window, index) => ({ window, index }))
    .sort((a, b) => scopeRank(a.window) - scopeRank(b.window) || kindRank(a.window.kind) - kindRank(b.window.kind) || a.index - b.index)
    .map((entry) => entry.window)
}

/**
 * 一家的汇总（面板的大卡与汇总卡直接用它，面板自己不做求和或加权）。
 *   windows：同一 kind+scope 合成一条，剩余 = 100 − 按倍数加权的已用百分比。
 *            只算启用的、这条窗口有读数的账号；已经过了重置时刻的读数说的是上一个周期，不计入。
 *            重置时刻取其中最近的一次未来重置。
 *   balances：按币种相加。
 *   tightest：剩余最少的那条。
 * @param {ReturnType<typeof normalizeAccount>[]} accounts
 * @param {number} now
 */
export function aggregateAccounts(accounts, now) {
  /** @type {Map<string, { kind: string, scope: string | null, used: number, weight: number, resetMs: number | null, order: number }>} */
  const groups = new Map()
  /** @type {Map<string, number>} */
  const money = new Map()
  let order = 0
  for (const account of accounts) {
    if (!account.enabled) continue
    for (const window of account.windows) {
      if (window.usedPercent === null) continue
      const resetMs = window.resetsAt === null ? null : Date.parse(window.resetsAt)
      if (resetMs !== null && resetMs <= now) continue
      const scope = window.scope ?? null
      const key = window.kind + '@' + (scope ?? '')
      const group = groups.get(key) ?? { kind: window.kind, scope, used: 0, weight: 0, resetMs: null, order: order++ }
      group.used += Math.min(100, window.usedPercent) * account.multiplier
      group.weight += account.multiplier
      if (resetMs !== null && (group.resetMs === null || resetMs < group.resetMs)) group.resetMs = resetMs
      groups.set(key, group)
    }
    for (const [unit, entry] of Object.entries(account.balances ?? {})) money.set(unit, (money.get(unit) ?? 0) + entry.total)
  }
  const windows = orderWindows([...groups.values()].sort((a, b) => a.order - b.order))
    .map((group) => ({
      kind: group.kind,
      scope: group.scope,
      remainingPercent: round1(Math.max(0, 100 - group.used / group.weight)),
      resetsAt: group.resetMs === null ? null : new Date(group.resetMs).toISOString(),
    }))
  const tightest = windows.reduce((/** @type {typeof windows[number] | null} */ low, window) => (low === null || window.remainingPercent < low.remainingPercent ? window : low), null)
  return {
    windows,
    balances: CURRENCIES.filter((unit) => money.has(unit)).map((unit) => ({ unit, amount: Math.round(/** @type {number} */ (money.get(unit)) * 100) / 100 })),
    tightest: tightest === null ? null : { kind: tightest.kind, scope: tightest.scope, remainingPercent: tightest.remainingPercent },
    totalCount: accounts.length,
    availableCount: accounts.filter(countsAsAvailable).length,
    stale: accounts.some((account) => account.enabled && account.quotaSource === 'stale'),
  }
}

/**
 * 一种登录方式在契约里的样子：id、label、kind（种类，面板按它写按钮名）；登录进某个账号池的另带 pool；实验性的另带 experimental: true。
 * @param {{ id: string, label: string, kind?: string, pool?: string, experimental?: boolean }} method
 */
function loginMethodView(method) {
  const kind = loginKindOf(method)
  return {
    id: method.id, label: method.label, ...(kind === null ? {} : { kind }),
    ...(typeof method.pool === 'string' && method.pool !== '' ? { pool: method.pool } : {}),
    ...(method.experimental === true ? { experimental: true } : {}),
  }
}

/**
 * 一家的账号池在契约里的样子（服务层给出；没有池的供应商是空表）。
 * @typedef {{ id: string, name: string, route: string, rotation: 'auto' | 'none', experimental?: boolean, current: string | null }} PoolView
 * @param {unknown} pools
 * @returns {PoolView[]}
 */
function poolViews(pools) {
  if (!Array.isArray(pools)) return []
  return pools.filter((pool) => typeof pool?.id === 'string' && pool.id !== '').map((pool) => ({
    id: pool.id,
    name: text(pool.name) ?? pool.id,
    route: text(pool.route) ?? '',
    rotation: pool.rotation === 'none' ? 'none' : 'auto',
    ...(pool.experimental === true ? { experimental: true } : {}),
    current: text(pool.current),
  }))
}

/**
 * 插件自己的模型路由此刻能不能用（眼下只有 kimi 的 forge-kimi 带它）：载入中、可用、不可用（带原因）。形状不对是 null（不带，面板不下结论）。
 * @typedef {{ route: string, state: 'loading' | 'available' } | { route: string, state: 'unavailable', reason: string }} RouteStatusView
 * @param {unknown} value @returns {RouteStatusView | null}
 */
function routeStatusView(value) {
  if (value === null || typeof value !== 'object') return null
  const route = text(/** @type {{ route?: unknown }} */ (value).route)
  const state = /** @type {{ state?: unknown }} */ (value).state
  if (route === null) return null
  if (state === 'loading' || state === 'available') return { route, state }
  if (state === 'unavailable') return { route, state, reason: text(/** @type {{ reason?: unknown }} */ (value).reason) ?? '' }
  return null
}

/**
 * 供应商归一。供应商级状态是「已启用账号」的汇总：
 * 有任何可用 → available；已启用的账号全部 blocked → blocked；其余 → unknown（必须带 reason）。
 * pools：这一家的账号池（服务层给出），原样带到契约里；没有池的供应商是空表。routeStatus：插件自己的路由能不能用（只有给了、形状对才带）。
 * attributedMascots：没有自己小人的一家归到哪几个小人名下（服务层照启用着的模型算）；没给或是空的退回 core/ids 的 attributedTo，额度不会从面板上消失。有自己小人的一家不看它。
 * @param {{ id: string, accounts?: RawAccount[], reason?: string | null, autoSwitch?: boolean, autoSwitchOwn?: boolean, pools?: unknown, routeStatus?: unknown, attributedMascots?: string[], login?: { methods: Array<{ id: string, label: string, kind?: string, pool?: string, experimental?: boolean }>, canAdd: boolean } }} provider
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

  const routeStatus = routeStatusView(provider.routeStatus)
  const fallbackMascot = info?.attributedTo ?? null
  const attributedMascots = fallbackMascot === null ? [] : provider.attributedMascots?.length ? [...provider.attributedMascots] : [fallbackMascot]
  return {
    id: provider.id,
    name: info?.name ?? provider.id,
    kind: info?.kind ?? 'key',
    mascot: info?.mascot ?? null,
    // 单个的那一个留给老读者：名单的头一个。
    attributedTo: attributedMascots[0] ?? null,
    attributedMascots,
    state,
    ...(reason === null ? {} : { reason }),
    // 自动切换缺省是关（主人 2026-12-05）：来源没给就是关。
    autoSwitch: provider.autoSwitch === true,
    // 本家自己存的那个开关（总闸关着时它照旧，生效的是上面那个）；来源没给就同生效值。
    autoSwitchOwn: (provider.autoSwitchOwn ?? provider.autoSwitch) === true,
    availableCount,
    accounts,
    aggregate: aggregateAccounts(accounts, context.now),
    pools: poolViews(provider.pools),
    ...(routeStatus === null ? {} : { routeStatus }),
    login: { methods: (provider.login?.methods ?? []).map(loginMethodView), canAdd: provider.login?.canAdd === true },
  }
}

/**
 * 聚合成对外契约。sources 没给的供应商按 unknown 补上（不许消失）。
 * @param {{
 *   now: number,
 *   sources?: Record<string, { accounts?: RawAccount[], reason?: string | null, autoSwitch?: boolean, autoSwitchOwn?: boolean, pools?: unknown, routeStatus?: unknown, attributedMascots?: string[], login?: { methods: Array<{ id: string, label: string, kind?: string, pool?: string, experimental?: boolean }>, canAdd: boolean } } | undefined>,
 *   cooldowns?: ReadonlyArray<Cooldown>,
 *   autoSwitchAll?: boolean,
 * }} input  autoSwitchAll：「允许自动换号」总闸，没给是开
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
    autoSwitchAll: input.autoSwitchAll !== false,
    availableCount: providers.reduce((sum, provider) => sum + provider.availableCount, 0),
  }
}
