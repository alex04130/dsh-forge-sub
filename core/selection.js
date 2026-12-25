// core/selection：选号、失败分类、冷却、自动切换判定。纯逻辑：无 IO，时钟由调用方注入。
//
// 不变式（「不重复投、不假装成功、该等就等」落在这里）：
//   - begin 一次请求一次；候选快照在 begin 时取，换号只在快照内进行，不重算。
//   - 同一请求内同一账号至多绑定一次。
//   - commit 表示「本次请求已经产出过内容」。commit 之后绝不换号重发（调用即抛错，属于实现错误）。
//   - 换号一直都是明确额度错误（主人 2026-12-05）：一次请求只为 QUOTA_EXCEEDED 换到下一个账号，而且要这家开着 autoSwitch。
//     登录类失败照记冷却（面板据此标出这个号），这一次不换号；限流、服务端、超时、空回答、断流既不换号也不记冷却
//     （记了，之后的请求——连同 DSH 对同一步的重试——就落到别的号上，等于为它们换了号）。
//   - autoSwitch 关闭时：只记冷却、把失败原样抛回，不换下一个账号。不给 autoSwitch 就是关（和设置的缺省一样，主人 2026-12-05）。
//   - 没有数据的账号放行（未知 ≠ 不可用），只是排在有读数的账号后面。
//   - 冷却与会话游标由本引擎跨请求持有，变化时通过 onChange 交给调用方落盘。
//     （旧内核每个请求新建一个 binding 对象，游标粘性因此从未生效。）
//
// 账号池（core/ids 的 POOLS）：
//   - 请求带了池，就只在这个池的账号里选；没带池，就不碰不换号的池（rotation none）里的账号。
//   - rotation none 的池只用「设为当前」的那一个号（置顶且启用，恰好一个）：没有就失败；它用尽、冷却、要重新登录也只是失败。
//     不在快照里换号，不因 autoSwitch 换号，下一次请求、冷却到期之后也仍然只看它。当前号只由人（或 leader）定。
//   - rotation none 的请求失败时只为额度与登录类失败记冷却；服务端、超时、限流、断流交给适配器对同一个号重试。
//   - rotation auto 的池照旧（读数、置顶、会话游标、autoSwitch），只是候选限在这个池里。
import { ServiceError, ERROR_CODES } from './errors.js'
import { poolOf, poolRotation } from './ids.js'

export const FAILURE = Object.freeze({
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  RATE_LIMIT: 'RATE_LIMIT',
  AUTH: 'AUTH',
  INVALID_CREDENTIAL: 'INVALID_CREDENTIAL',
  MISSING_CREDENTIAL: 'MISSING_CREDENTIAL',
  SERVER: 'SERVER',
  TIMEOUT: 'TIMEOUT',
  EMPTY_RESPONSE: 'EMPTY_RESPONSE',
  TRANSPORT: 'TRANSPORT',
  ABORTED: 'ABORTED',
  CONTEXT_WINDOW_EXCEEDED: 'CONTEXT_WINDOW_EXCEEDED',
})

const MINUTE = 60 * 1000
/** 会话游标最多留这么多个（最近用过的）：游标只是排序提示，丢掉老会话的无妨，但不能随会话数无限增长、整份落盘。 */
export const MAX_CURSORS = 500
export const DEFAULT_QUOTA_COOLDOWN_MS = 5 * MINUTE
/** 凭据类失败只冷却一小时：一次网络抖动被误判成 AUTH 时，不至于把这个号停掉一整天。 */
export const AUTH_COOLDOWN_MS = 60 * MINUTE
/** 防御上游给出离谱的 retry-after；真实的周额度重置最长七天。 */
export const DEFAULT_MAX_COOLDOWN_MS = 8 * 24 * 60 * MINUTE

/** 这些供应商的额度按「模型（或模型组）」记，冷却也只挡住同一个模型，不挡整个账号。 */
export const MODEL_SCOPED_QUOTA_PROVIDERS = new Set(['claude', 'agy'])

/** 一次请求换不换号：auto 照这家的自动切换开关；none 只用池里设为当前的那一个号。 */
export const ROTATION = Object.freeze({ auto: 'auto', none: 'none' })

/** rotation none 的池里还没有当前号（没人设、或当前号被停用 / 移除）：POOL_EXHAUSTED 的 details.reason。 */
export const NO_CURRENT_ACCOUNT = 'NO_CURRENT_ACCOUNT'

/**
 * key 池（host/key-pool.js）开着自动切换、当前 key 只因额度不能用时，请求落到排序里的下一把；那一把因被拒、取不到在冷却，就照实失败、不跳过它：
 * POOL_EXHAUSTED 的 details.reason（excluded 是挡住的那一把）。选号引擎自己不给这个原因。
 */
export const NEXT_KEY_BLOCKED = 'NEXT_KEY_BLOCKED'

/** 各家实际抛出的错误码别名 → 本文件的分类。 */
const CODE_ALIASES = Object.freeze({
  QUOTA: FAILURE.QUOTA_EXCEEDED,
  ACCOUNT_QUOTA: FAILURE.QUOTA_EXCEEDED,
  USAGE_LIMIT_EXCEEDED: FAILURE.QUOTA_EXCEEDED,
  RATE_LIMITED: FAILURE.RATE_LIMIT,
  TOO_MANY_REQUESTS: FAILURE.RATE_LIMIT,
  AUTH_FAILED: FAILURE.AUTH,
  AUTHENTICATION_FAILED: FAILURE.AUTH,
  UNAUTHORIZED: FAILURE.AUTH,
  FORBIDDEN: FAILURE.AUTH,
  INVALID_API_KEY: FAILURE.AUTH,
  ACCOUNT_TOKEN_INVALID: FAILURE.AUTH,
  ACCOUNT_SIGN_IN_REQUIRED: FAILURE.AUTH,
  MISSING_CREDENTIALS: FAILURE.MISSING_CREDENTIAL,
  OVERLOADED: FAILURE.SERVER,
  STREAM_CLOSED: FAILURE.TRANSPORT,
})

/**
 * 把各家的错误码归一。先查别名表；给了码而不认识（HTTP_400、HTTP_403 之类）就原样返回——不再看 message：适配器交来的 message 带上游原话，
 * 请求本身的毛病（工具 schema、参数）里常有「Invalid … token / key」，403 的策略拒绝里会有 quota，照文案猜会把它们当成登录失效或额度用尽，
 * 冷却、换号（主人 2026-12-05「换号一直都是明确额度错误」）。只有一个码也没给时才看 message 文本；都不中就原样返回。
 * @param {unknown} code
 * @param {unknown} [message]
 */
export function normalizeFailureCode(code, message) {
  const raw = typeof code === 'string' ? code : ''
  if (Object.prototype.hasOwnProperty.call(FAILURE, raw)) return raw
  const alias = CODE_ALIASES[raw]
  if (alias !== undefined) return alias
  if (raw !== '') return raw
  const text = typeof message === 'string' ? message : ''
  if (/usage limit|quota|exceeded your current/i.test(text)) return FAILURE.QUOTA_EXCEEDED
  if (/rate.?limit|too many requests|slow down/i.test(text)) return FAILURE.RATE_LIMIT
  if (/unauthori[sz]ed|authentication failed|invalid.*(token|key)|auth failed/i.test(text)) return FAILURE.AUTH
  return raw
}

/**
 * 失败码 → 处置。action=switch 表示失败落在这个账号上；action=throw 表示与账号无关，不换号也不冷却。
 * 落在账号上的失败里，真换号的只有 QUOTA_EXCEEDED（onFailureBeforeOutput 决定，要开着 autoSwitch）；
 * cooldownMs 为 null 的不记冷却：限流、服务端、超时、空回答、断流都是这样（主人 2026-12-05「换号一直都是明确额度错误」）。
 * @param {unknown} code
 * @param {string} provider
 * @param {number | null | undefined} [retryAfterMs]
 * @param {unknown} [message]
 * @returns {{ action: 'switch', reason: string, cooldownMs: number | null, scope: 'account' | 'member' | null } | { action: 'throw', reason: string }}
 */
export function classifyFailure(code, provider, retryAfterMs, message) {
  const reason = normalizeFailureCode(code, message)
  const retry = Number.isFinite(retryAfterMs) && Number(retryAfterMs) > 0 ? Number(retryAfterMs) : undefined
  switch (reason) {
    case FAILURE.QUOTA_EXCEEDED:
      return { action: 'switch', reason, cooldownMs: retry ?? DEFAULT_QUOTA_COOLDOWN_MS, scope: MODEL_SCOPED_QUOTA_PROVIDERS.has(provider) ? 'member' : 'account' }
    case FAILURE.AUTH:
    case FAILURE.INVALID_CREDENTIAL:
    case FAILURE.MISSING_CREDENTIAL:
      return { action: 'switch', reason, cooldownMs: retry ?? AUTH_COOLDOWN_MS, scope: 'account' }
    case FAILURE.RATE_LIMIT:
    case FAILURE.SERVER:
    case FAILURE.TIMEOUT:
    case FAILURE.EMPTY_RESPONSE:
    case FAILURE.TRANSPORT:
      return { action: 'switch', reason, cooldownMs: null, scope: null }
    default:
      return { action: 'throw', reason: reason === '' ? 'unknown' : reason }
  }
}

/**
 * 窗口键：同一种周期在不同模型组里是不同的池（agy 的「Gemini Models」周额度与「Claude and GPT models」周额度）。
 * @param {{ kind: string, scope?: string | null }} window
 */
export function windowKey(window) {
  return typeof window.scope === 'string' && window.scope !== '' ? window.kind + '@' + window.scope : window.kind
}

/**
 * 这个窗口约束不约束这个模型。
 * limits 形如 { '7d_oi': { models: [...] }, 'weekly@Gemini Models': { models: [...] } }：
 * 被 limits 点名的窗口只约束名单里的模型；没被点名的窗口约束所有模型。
 * @param {string} key windowKey 的结果
 * @param {string} model
 * @param {Record<string, { models?: string[] }> | null | undefined} limits
 */
export function windowAppliesToModel(key, model, limits) {
  const entry = limits?.[key] ?? limits?.[key.split('@')[0]]
  if (entry === undefined || entry === null || !Array.isArray(entry.models)) return true
  return entry.models.includes(model)
}

export const EXCLUSION = Object.freeze({
  disabled: 'DISABLED',
  notAllowedForModel: 'MODEL_ALLOWLIST',
  exhausted: 'QUOTA_EXHAUSTED',
  coolingDown: 'COOLDOWN',
  needsLogin: 'NEEDS_LOGIN',
})

/** rotation none 的请求失败时，只为这些原因记冷却：额度用完、登录失效。只有一个号可用时，一次 503 记下的冷却会让之后的请求全部撞上「没有可用账号」。 */
const PINNED_COOLDOWN_REASONS = new Set([FAILURE.QUOTA_EXCEEDED, FAILURE.AUTH, FAILURE.INVALID_CREDENTIAL, FAILURE.MISSING_CREDENTIAL])

/**
 * @typedef {{
 *   accountId: string,
 *   enabled?: boolean,
 *   pinned?: boolean,
 *   multiplier?: number,
 *   pool?: string | null,
 *   blocked?: string | null,
 *   windows?: Array<{ kind: string, scope?: string | null, usedPercent: number | null, resetsAtMs?: number | null, exhausted?: boolean }>,
 * }} Candidate  windows[].exhausted 必须是「新鲜证据下已用尽」（由调用方用 inventory.isExhaustedEvidence 算好）。
 *   pool：账号所在的池（core/ids 的 poolOf）；不属于任何池就不写或写 null。
 *   blocked：调用方已经知道这个号此刻不能用时给出的排除原因（例如 EXCLUSION.needsLogin）；给了就排除，原因照写。
 */

/** @param {{ pool?: unknown } | null | undefined} candidate @returns {string | null} */
const candidatePool = (candidate) => (typeof candidate?.pool === 'string' && candidate.pool !== '' ? candidate.pool : null)

/**
 * 置顶且启用的恰好那一个；没有、或不止一个（只会出现在手改状态文件时）都是 null：不替人猜。
 * @template {{ pinned?: boolean, enabled?: boolean }} T
 * @param {T[]} list
 * @returns {T | null}
 */
function soleCurrent(list) {
  const pinned = list.filter((entry) => entry.pinned === true && entry.enabled !== false)
  return pinned.length === 1 ? pinned[0] : null
}

/**
 * @typedef {{ provider: string, accountId: string, enabled?: boolean, pinned?: boolean, source?: { kind?: unknown, pool?: unknown } | null }} PoolMember  账号登记里的一条（只用到这几个字段）。
 */

/**
 * 这一家、这个池的全部账号（不论启停）。pool 为 null 是「不属于任何池」的那些。纯函数，保持登记表里的顺序。
 * @template {PoolMember} T
 * @param {ReadonlyArray<T>} accounts 登记表里的账号（各家混在一起也行）
 * @param {string} provider
 * @param {string | null} pool
 * @returns {T[]}
 */
export function accountsOfPool(accounts, provider, pool) {
  return (Array.isArray(accounts) ? accounts : []).filter((account) => account?.provider === provider && poolOf(account) === pool)
}

/**
 * 一个池「设为当前」的账号：这一家、这个池里置顶且启用的那一个；没有就是 null。纯函数。
 * 不做「池里只剩一个启用账号就算它」的兜底：当前号只由人（或 leader）定。停用、移除当前号之后池里就没有当前号，
 * 直到有人再设一个；池里只有一个未置顶的号时再登录一个，也不会突然换了当前号。
 * @template {PoolMember} T
 * @param {ReadonlyArray<T>} accounts 登记表里的账号（各家混在一起也行）
 * @param {string} provider
 * @param {string | null} pool null 是「不属于任何池」的那些账号
 * @returns {T | null}
 */
export function currentOfPool(accounts, provider, pool) {
  return soleCurrent(accountsOfPool(accounts, provider, pool))
}

/**
 * 这个池的路由此刻可以碰的账号（发请求、读模型目录都只用它们）。纯函数。
 * rotation none：只有当前号（没有就是空表），池里别的号一概不碰；rotation auto：全部启用的，置顶的在前（同 Grok）。
 * @template {PoolMember} T
 * @param {ReadonlyArray<T>} accounts
 * @param {string} provider
 * @param {string | null} pool
 * @returns {T[]}
 */
export function routeAccounts(accounts, provider, pool) {
  if (poolRotation(provider, pool) === ROTATION.none) {
    const current = currentOfPool(accounts, provider, pool)
    return current === null ? [] : [current]
  }
  const enabled = accountsOfPool(accounts, provider, pool).filter((account) => account.enabled !== false)
  return [...enabled.filter((account) => account.pinned === true), ...enabled.filter((account) => account.pinned !== true)]
}

/**
 * 一次请求的候选限在它的池里。请求带了池：只要这个池的；没带池：不要不换号的池里的（对外的 acquire 碰不到它们）。
 * @param {unknown} candidates @param {string} provider @param {string | null} pool
 * @returns {Candidate[]}
 */
function membersOf(candidates, provider, pool) {
  const list = Array.isArray(candidates) ? candidates : []
  if (pool !== null) return list.filter((candidate) => candidatePool(candidate) === pool)
  return list.filter((candidate) => poolRotation(provider, candidatePool(candidate)) !== ROTATION.none)
}

/**
 * 这次请求按哪种方式换号。池声明了 none 就只能是 none：显式要 auto 是实现错误，直接抛。
 * @param {{ provider: string, rotation?: unknown }} request @param {string | null} pool
 * @returns {'auto' | 'none'}
 */
function rotationFor(request, pool) {
  const asked = request.rotation
  if (asked !== undefined && asked !== ROTATION.auto && asked !== ROTATION.none) throw new TypeError('rotation 只能是 auto 或 none：' + String(asked))
  const declared = pool === null ? ROTATION.auto : poolRotation(request.provider, pool)
  if (declared === ROTATION.none && asked === ROTATION.auto) throw new TypeError(request.provider + ' 的 ' + pool + ' 池不自动换号，不能按 auto 选号')
  return /** @type {'auto' | 'none'} */ (asked ?? declared)
}

/**
 * 会话游标「provider/accountId/model」拆开；认不出（旧文件里的坏值）是 null。
 * @param {unknown} cursor
 * @returns {{ provider: string, accountId: string, model: string } | null}
 */
function parseCursor(cursor) {
  if (typeof cursor !== 'string') return null
  const first = cursor.indexOf('/')
  const second = first < 0 ? -1 : cursor.indexOf('/', first + 1)
  if (first <= 0 || second <= first + 1 || second === cursor.length - 1) return null
  return { provider: cursor.slice(0, first), accountId: cursor.slice(first + 1, second), model: cursor.slice(second + 1) }
}

/**
 * 选号：过滤 → 加权 → 排序。纯函数。
 * 排除的顺序：停用、不在 allowlist、调用方标了 blocked、对该模型已用尽。
 * 分数 = 约束该模型的窗口里最紧的剩余百分比 × 倍数；没有读数记 0 分（排在后面，但不排除）。
 * 置顶（pinned）的账号只要没被排除就排第一。
 * @param {{
 *   candidates: Candidate[],
 *   model: string,
 *   allowlist?: Record<string, string[]> | null,
 *   limits?: Record<string, { models?: string[] }> | null,
 * }} input
 * @returns {{ ordered: Candidate[], excluded: Array<{ accountId: string, reason: string }> }}
 */
export function pickAccounts(input) {
  const allow = Array.isArray(input.allowlist?.[input.model]) ? new Set(input.allowlist[input.model]) : null
  /** @type {Array<{ accountId: string, reason: string }>} */
  const excluded = []
  /** @type {Array<{ candidate: Candidate, score: number, resetsAt: number, index: number }>} */
  const kept = []
  for (const candidate of Array.isArray(input.candidates) ? input.candidates : []) {
    const accountId = String(candidate?.accountId ?? '')
    if (accountId === '') continue
    if (candidate.enabled === false) { excluded.push({ accountId, reason: EXCLUSION.disabled }); continue }
    if (allow !== null && !allow.has(accountId)) { excluded.push({ accountId, reason: EXCLUSION.notAllowedForModel }); continue }
    if (typeof candidate.blocked === 'string' && candidate.blocked !== '') { excluded.push({ accountId, reason: candidate.blocked }); continue }
    const applicable = (candidate.windows ?? []).filter((window) => windowAppliesToModel(windowKey(window), input.model, input.limits))
    const exhausted = applicable.find((window) => window.exhausted === true)
    if (exhausted !== undefined) { excluded.push({ accountId, reason: EXCLUSION.exhausted + ':' + windowKey(exhausted) }); continue }
    const known = applicable.filter((window) => typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent))
    const remaining = known.length === 0 ? 0 : Math.min(...known.map((window) => Math.max(0, Math.min(100, 100 - /** @type {number} */ (window.usedPercent)))))
    const multiplier = typeof candidate.multiplier === 'number' && Number.isFinite(candidate.multiplier) && candidate.multiplier > 0 ? candidate.multiplier : 1
    const resets = known.map((window) => Number(window.resetsAtMs)).filter((value) => Number.isFinite(value))
    kept.push({ candidate, score: remaining * multiplier, resetsAt: resets.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...resets), index: kept.length })
  }
  kept.sort((a, b) => {
    const pin = Number(b.candidate.pinned === true) - Number(a.candidate.pinned === true)
    if (pin !== 0) return pin
    if (b.score !== a.score) return b.score - a.score
    if (a.resetsAt !== b.resetsAt) return a.resetsAt - b.resetsAt
    return a.index - b.index
  })
  return { ordered: kept.map((entry) => entry.candidate), excluded }
}

/**
 * @typedef {{ provider: string, accountId: string, model: string | null, scope: 'account' | 'member', reason: string, untilMs: number, failedBeforeOutput: boolean }} CooldownEntry
 */

/**
 * @param {CooldownEntry} entry
 * @param {string} provider
 * @param {string} accountId
 * @param {string} model
 * @param {number} now
 */
export function cooldownBlocks(entry, provider, accountId, model, now) {
  if (entry.untilMs <= now || entry.provider !== provider || entry.accountId !== accountId) return false
  return entry.scope === 'account' ? true : entry.model === model
}

/**
 * 选号引擎：跨请求持有冷却表与会话游标。
 * @param {{
 *   now?: () => number,
 *   autoSwitch?: (provider: string) => boolean,
 *   cooldowns?: CooldownEntry[],
 *   cursors?: Record<string, string>,
 *   maxCooldownMs?: number,
 *   maxCursors?: number,
 *   onChange?: (state: { cooldowns: CooldownEntry[], cursors: Record<string, string> }) => void,
 *   onCooldown?: (entry: CooldownEntry, error: { code?: string, message?: string, retryAfterMs?: number | null }, trace: Trace) => void,
 *   onServed?: (served: { sessionId: string, provider: string, pool: string | null, accountId: string, model: string }) => void,
 * }} [options]
 *   onCooldown：刚为一次失败记下一条冷却（同步，在换号判定之前）；onServed：一次请求出了内容。两样都只给旁观者（host/seam.js），选号不看。
 */
/**
 * 一次请求是谁发的，只供观察（key 池与桥的请求不按会话选号，会话 id 只放在这里）。
 * @typedef {{ sessionId?: string, purpose?: string }} Trace
 */
export function createSelector(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now
  const autoSwitch = typeof options.autoSwitch === 'function' ? options.autoSwitch : () => false
  const maxCooldownMs = Number.isFinite(options.maxCooldownMs) ? Number(options.maxCooldownMs) : DEFAULT_MAX_COOLDOWN_MS
  const maxCursors = Number.isSafeInteger(options.maxCursors) && Number(options.maxCursors) > 0 ? Number(options.maxCursors) : MAX_CURSORS
  /** @type {CooldownEntry[]} */
  let cooldowns = Array.isArray(options.cooldowns) ? options.cooldowns.map((entry) => ({ ...entry })) : []
  /** 会话 → 上次成功用的 provider/accountId/model。按最近使用排序（Map 保持插入顺序，最旧的在前）。 @type {Map<string, string>} */
  const cursors = new Map(Object.entries(options.cursors ?? {}).slice(-maxCursors))
  /** @type {Map<string, any>} */
  const bindings = new Map()
  let seq = 0

  const stickyKey = (provider, accountId, model) => provider + '/' + accountId + '/' + model

  function changed() {
    cooldowns = cooldowns.filter((entry) => entry.untilMs > now())
    options.onChange?.({ cooldowns: cooldowns.map((entry) => ({ ...entry })), cursors: Object.fromEntries(cursors) })
  }

  /** @param {string} provider @param {string} accountId @param {string} model */
  function isCooling(provider, accountId, model) {
    const at = now()
    return cooldowns.some((entry) => cooldownBlocks(entry, provider, accountId, model, at))
  }

  /** 只统计真正挡住本次候选的冷却记录里最早的恢复时刻。 */
  function earliestRecovery(provider, model, accountIds) {
    const at = now()
    const ids = new Set(accountIds)
    const times = cooldowns
      .filter((entry) => entry.untilMs > at && entry.provider === provider && ids.has(entry.accountId))
      .filter((entry) => entry.scope === 'account' || entry.model === model)
      .map((entry) => entry.untilMs)
    return times.length === 0 ? undefined : Math.min(...times)
  }

  function record(bindingRecord, classification, failedBeforeOutput, error) {
    if (classification.cooldownMs === null) return null
    /** @type {CooldownEntry} */
    const entry = {
      provider: bindingRecord.provider,
      accountId: bindingRecord.current,
      model: classification.scope === 'member' ? bindingRecord.model : null,
      scope: classification.scope,
      reason: classification.reason,
      untilMs: now() + Math.min(classification.cooldownMs, maxCooldownMs),
      failedBeforeOutput,
    }
    // 同一 (账号, 模型, scope) 只留最新一条。
    cooldowns = cooldowns.filter((old) => !(old.provider === entry.provider && old.accountId === entry.accountId && old.scope === entry.scope && old.model === entry.model))
    cooldowns.push(entry)
    changed()
    options.onCooldown?.({ ...entry }, error ?? {}, bindingRecord.trace ?? {})
    return { ...entry }
  }

  return {
    /**
     * 为一次请求选号。候选由调用方从账号登记与读数表拼好（见 Candidate）。
     * pool：这次请求属于哪个池（core/ids 的 POOLS）；不给就是不分池的老请求，碰不到不换号的池里的账号。
     * rotation：缺省取池的声明（没有池就是 auto）；池声明了 none 时不许要 auto。
     * rotation none 时：只有池里设为当前的那个号是候选；没有当前号 → POOL_EXHAUSTED（details.reason = NO_CURRENT_ACCOUNT）；
     * 它被排除或在冷却 → POOL_EXHAUSTED（excluded 写明原因，带 earliestRecoveryMs）；不看会话游标。
     * origin：谁开的这个绑定（调用方自己定的标记，例如 'external'），之后由 originOf 查；选号本身不看它。
     * @param {{
     *   provider: string, model: string, sessionId?: string, candidates: Candidate[],
     *   allowlist?: Record<string, string[]> | null, limits?: Record<string, { models?: string[] }> | null,
     *   pool?: string | null, rotation?: 'auto' | 'none', origin?: string, trace?: Trace,
     * }} request
     * @returns {{ bindingId: string, provider: string, model: string, accountId: string, candidates: string[], pool: string | null, rotation: 'auto' | 'none' }}
     */
    begin(request) {
      const pool = typeof request.pool === 'string' && request.pool !== '' ? request.pool : null
      const rotation = rotationFor(request, pool)
      const where = { ...(pool === null ? {} : { pool }), ...(rotation === ROTATION.none ? { rotation } : {}) }
      const label = pool === null ? request.provider : request.provider + '（' + pool + '）'
      let candidates = membersOf(request.candidates, request.provider, pool)
      if (rotation === ROTATION.none) {
        const current = soleCurrent(candidates)
        if (current === null) {
          throw new ServiceError(ERROR_CODES.POOL_EXHAUSTED, label + ' 还没有设为当前的账号', { provider: request.provider, model: request.model, ...where, reason: NO_CURRENT_ACCOUNT, excluded: [] })
        }
        candidates = [current]
      }
      const picked = pickAccounts({ candidates, model: request.model, allowlist: request.allowlist, limits: request.limits })
      const usable = picked.ordered.filter((candidate) => !isCooling(request.provider, candidate.accountId, request.model))
      const cooling = picked.ordered.filter((candidate) => isCooling(request.provider, candidate.accountId, request.model))
      if (usable.length === 0) {
        const excluded = [...picked.excluded, ...cooling.map((candidate) => ({ accountId: candidate.accountId, reason: EXCLUSION.coolingDown }))]
        const onlyAllowlist = excluded.length > 0 && excluded.every((entry) => entry.reason === EXCLUSION.notAllowedForModel || entry.reason === EXCLUSION.disabled)
        if (onlyAllowlist) {
          throw new ServiceError(ERROR_CODES.MODEL_NO_ALLOWED_ACCOUNT, '没有被允许使用 ' + request.model + ' 的启用账号', { provider: request.provider, model: request.model, ...where, excluded })
        }
        const earliestRecoveryMs = earliestRecovery(request.provider, request.model, cooling.map((candidate) => candidate.accountId))
        const message = rotation === ROTATION.none
          ? label + ' 设为当前的账号此刻不能跑 ' + request.model + '（这个池不换号）'
          : label + ' 没有可用账号可以跑 ' + request.model
        throw new ServiceError(ERROR_CODES.POOL_EXHAUSTED, message, {
          provider: request.provider, model: request.model, ...where, excluded, ...(earliestRecoveryMs === undefined ? {} : { earliestRecoveryMs }),
        })
      }
      // 游标只做排序提示：上次成功的号排到最前（置顶的号仍优先）。不换号的池只有一个候选，用不着。
      let ordered = usable
      const sticky = request.sessionId === undefined || rotation === ROTATION.none ? undefined : cursors.get(request.sessionId)
      if (sticky !== undefined) {
        const index = ordered.findIndex((candidate) => stickyKey(request.provider, candidate.accountId, request.model) === sticky)
        if (index > 0 && ordered[0].pinned !== true) ordered = [ordered[index], ...ordered.slice(0, index), ...ordered.slice(index + 1)]
      }
      seq += 1
      const bindingId = 'b-' + seq
      bindings.set(bindingId, {
        bindingId,
        provider: request.provider,
        model: request.model,
        sessionId: request.sessionId,
        pool,
        rotation,
        snapshot: ordered.map((candidate) => candidate.accountId),
        current: ordered[0].accountId,
        tried: new Set([ordered[0].accountId]),
        committed: false,
        origin: typeof request.origin === 'string' ? request.origin : null,
        trace: { ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }), ...request.trace },
        since: now(),
      })
      return { bindingId, provider: request.provider, model: request.model, accountId: ordered[0].accountId, candidates: ordered.map((candidate) => candidate.accountId), pool, rotation }
    },

    /**
     * 请求在产出任何内容之前失败。返回 switch（带下一个账号）或 throw（调用方把原失败抛回）。
     * 只有 QUOTA_EXCEEDED、这家开着 autoSwitch、快照里还有没试过也不在冷却的号时才 switch；别的落在账号上的失败
     * 一律 throw（suppressed），登录类照记冷却，限流、服务端、超时、空回答、断流不记（classifyFailure 不给冷却时长）。
     * rotation none 的绑定一律 throw（suppressed），不看 autoSwitch；只为额度与登录类失败记冷却。
     * options.prefer（可选，一个账号 id）：换号时先看它——它在这个绑定的快照里、这一次没试过、不在冷却、也不是出错的那一个，就换到它；
     * 否则照快照的顺序。key 池用它让并发撞上额度用尽的请求「跟上」池已经换好的当前 key（kimi-key-route-plan 第 6 节第三处）；
     * 不给就同以前（Grok、ChatGPT 不给）。
     * options.skip（可选，一个账号 id 的集合）：此刻不能当换号目标的号（快照之后才停用、移除的，桥另查出的），当作快照里没有它们。不给就同以前。
     * @param {string} bindingId
     * @param {{ code?: string, message?: string, retryAfterMs?: number | null }} error
     * @param {{ prefer?: string, skip?: ReadonlySet<string> }} [options]
     */
    onFailureBeforeOutput(bindingId, error, options) {
      const bindingRecord = bindings.get(bindingId)
      if (bindingRecord === undefined) throw new Error('unknown binding: ' + bindingId)
      if (bindingRecord.committed) throw new Error('已经产出内容之后不允许换号（binding ' + bindingId + '）')
      const classification = classifyFailure(error?.code, bindingRecord.provider, error?.retryAfterMs, error?.message)
      if (classification.action === 'throw') return { action: /** @type {const} */ ('throw'), code: classification.reason, cooldown: null }
      if (bindingRecord.rotation === ROTATION.none) {
        const kept = PINNED_COOLDOWN_REASONS.has(classification.reason) ? record(bindingRecord, classification, true, error) : null
        return { action: /** @type {const} */ ('throw'), code: classification.reason, cooldown: kept, suppressed: true }
      }
      const cooldown = record(bindingRecord, classification, true, error)
      if (classification.reason !== FAILURE.QUOTA_EXCEEDED || !autoSwitch(bindingRecord.provider)) return { action: /** @type {const} */ ('throw'), code: classification.reason, cooldown, suppressed: true }
      /** @param {string} accountId */
      const untried = (accountId) => !bindingRecord.tried.has(accountId) && options?.skip?.has(accountId) !== true && !isCooling(bindingRecord.provider, accountId, bindingRecord.model)
      const prefer = options?.prefer
      const followed = typeof prefer === 'string' && prefer !== bindingRecord.current && bindingRecord.snapshot.includes(prefer) && untried(prefer) ? prefer : undefined
      const next = followed ?? bindingRecord.snapshot.find(untried)
      if (next === undefined) {
        return { action: /** @type {const} */ ('throw'), code: classification.reason, cooldown, earliestRecoveryMs: earliestRecovery(bindingRecord.provider, bindingRecord.model, bindingRecord.snapshot) }
      }
      bindingRecord.current = next
      bindingRecord.tried.add(next)
      return { action: /** @type {const} */ ('switch'), code: classification.reason, cooldown, accountId: next }
    },

    /**
     * 请求在已经产出内容之后失败：只按需记冷却，绝不换号重发。只为额度与登录类失败记冷却（别的类 classifyFailure 不给冷却时长；
     * rotation none 的绑定另有 PINNED_COOLDOWN_REASONS 把着）。
     * @param {string} bindingId
     * @param {{ code?: string, message?: string, retryAfterMs?: number | null }} error
     */
    onFailureAfterOutput(bindingId, error) {
      const bindingRecord = bindings.get(bindingId)
      if (bindingRecord === undefined) throw new Error('unknown binding: ' + bindingId)
      const classification = classifyFailure(error?.code, bindingRecord.provider, error?.retryAfterMs, error?.message)
      const keep = classification.action === 'switch' && (bindingRecord.rotation !== ROTATION.none || PINNED_COOLDOWN_REASONS.has(classification.reason))
      const cooldown = keep ? record(bindingRecord, classification, false, error) : null
      return { action: /** @type {const} */ ('throw'), code: classification.reason, cooldown }
    },

    /** 本次请求产出了第一段内容。此后不许换号；会话游标前进到当前账号。 @param {string} bindingId */
    commit(bindingId) {
      const bindingRecord = bindings.get(bindingId)
      if (bindingRecord === undefined) throw new Error('unknown binding: ' + bindingId)
      if (bindingRecord.committed) return
      bindingRecord.committed = true
      if (bindingRecord.sessionId !== undefined) {
        const cursor = stickyKey(bindingRecord.provider, bindingRecord.current, bindingRecord.model)
        const unchanged = cursors.get(bindingRecord.sessionId) === cursor
        // 挪到最近的一端；超出上限就丢掉最久没用的。
        cursors.delete(bindingRecord.sessionId)
        cursors.set(bindingRecord.sessionId, cursor)
        for (const oldest of cursors.keys()) {
          if (cursors.size <= maxCursors) break
          cursors.delete(oldest)
        }
        // 游标没变就不交给 onChange：模型桥每一步都会 commit，不能每一步都落一次盘。
        if (!unchanged) changed()
      }
      const { sessionId } = bindingRecord.trace
      if (typeof sessionId === 'string') options.onServed?.({ sessionId, provider: bindingRecord.provider, pool: bindingRecord.pool, accountId: bindingRecord.current, model: bindingRecord.model })
    },

    /** 在途的请求里知道是哪个会话发的那些（只含本进程；对外 acquire 开的不算，它不走本模块的路由）。 */
    active() {
      return [...bindings.values()].filter((entry) => typeof entry.trace.sessionId === 'string' && entry.origin === null).map((entry) => ({
        sessionId: /** @type {string} */ (entry.trace.sessionId), provider: entry.provider, pool: entry.pool, accountId: entry.current, model: entry.model,
        committed: entry.committed, since: entry.since, ...(typeof entry.trace.purpose === 'string' ? { purpose: entry.trace.purpose } : {}),
      }))
    },

    /** 请求结束（无论成败）后释放。 @param {string} bindingId */
    release(bindingId) {
      bindings.delete(bindingId)
    },

    /**
     * 这个绑定是谁开的（begin 时给的 origin，没给是 null）；没有这个绑定（从没有过、或已释放）是 undefined。
     * @param {string} bindingId
     * @returns {string | null | undefined}
     */
    originOf(bindingId) {
      return bindings.get(bindingId)?.origin
    },

    /**
     * 在选号之外记录一次失败（例如只观察宿主的失败事件、请求不是本引擎发起的）。同出内容之后：只为额度与登录类失败记冷却，别的返回 null。
     * target.pool 是不换号的池时什么也不记（返回 null）：这种池的冷却只由它自己的请求记，外面的观察者碰不到。
     * @param {{ provider: string, accountId: string, model: string, pool?: string | null }} target
     * @param {{ code?: string, message?: string, retryAfterMs?: number | null }} error
     */
    reportFailure(target, error) {
      if (poolRotation(target.provider, target.pool ?? null) === ROTATION.none) return null
      const classification = classifyFailure(error?.code, target.provider, error?.retryAfterMs, error?.message)
      if (classification.action === 'throw') return null
      return record({ provider: target.provider, model: target.model, current: target.accountId }, classification, false, error)
    },

    /** 当前仍有效的冷却。 */
    cooldowns() {
      const at = now()
      return cooldowns.filter((entry) => entry.untilMs > at).map((entry) => ({ ...entry }))
    },

    /**
     * 手动清除冷却。model 省略时清掉该账号的全部冷却；给了 reasons 就只清这些原因的（重新登录只该清掉凭据类的冷却）。
     * @param {{ provider: string, accountId: string, model?: string | null, reasons?: string[] }} target
     * @returns {number} 清掉的条数
     */
    clearCooldown(target) {
      const before = cooldowns.length
      cooldowns = cooldowns.filter((entry) => !(entry.provider === target.provider && entry.accountId === target.accountId
        && (target.model === undefined || target.model === null || entry.model === target.model)
        && (target.reasons === undefined || target.reasons.includes(entry.reason))))
      const removed = before - cooldowns.length
      if (removed > 0) changed()
      return removed
    },

    /** @param {string} sessionId */
    cursorOf(sessionId) {
      return cursors.get(sessionId) ?? null
    },

    /**
     * 哪个会话最近在哪个账号上产出过内容（会话游标），最近的在前；给 leader 看，只读。
     * 条数和游标表一样有上限（maxCursors），不随会话数增长；认不出的旧游标跳过。是「最近一次」，不是「此刻正在跑」。
     * @param {{ provider?: string, accountId?: string }} [filter]
     * @returns {Array<{ sessionId: string, provider: string, accountId: string, model: string }>}
     */
    sessions(filter = {}) {
      /** @type {Array<{ sessionId: string, provider: string, accountId: string, model: string }>} */
      const found = []
      for (const [sessionId, cursor] of cursors) {
        const parsed = parseCursor(cursor)
        if (parsed === null) continue
        if (filter.provider !== undefined && parsed.provider !== filter.provider) continue
        if (filter.accountId !== undefined && parsed.accountId !== filter.accountId) continue
        found.push({ sessionId, ...parsed })
      }
      return found.reverse()
    },

    /** 内部表的大小（给测试与诊断：这几张表都不该随请求数增长）。 */
    stats() {
      return { bindings: bindings.size, cursors: cursors.size, cooldowns: cooldowns.length }
    },
  }
}
