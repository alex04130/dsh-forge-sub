// core/selection：选号、失败分类、冷却、自动切换判定。纯逻辑：无 IO，时钟由调用方注入。
//
// 不变式（「不重复投、不假装成功、该等就等」落在这里）：
//   - begin 一次请求一次；候选快照在 begin 时取，换号只在快照内进行，不重算。
//   - 同一请求内同一账号至多绑定一次。
//   - commit 表示「本次请求已经产出过内容」。commit 之后绝不换号重发（调用即抛错，属于实现错误）。
//   - autoSwitch 关闭时：只记冷却、把失败原样抛回，不换下一个账号。
//   - 没有数据的账号放行（未知 ≠ 不可用），只是排在有读数的账号后面。
//   - 冷却与会话游标由本引擎跨请求持有，变化时通过 onChange 交给调用方落盘。
//     （旧内核每个请求新建一个 binding 对象，游标粘性因此从未生效。）
import { ServiceError, ERROR_CODES } from './errors.js'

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
export const TRANSIENT_COOLDOWN_MS = MINUTE
/** 防御上游给出离谱的 retry-after；真实的周额度重置最长七天。 */
export const DEFAULT_MAX_COOLDOWN_MS = 8 * 24 * 60 * MINUTE

/** 这些供应商的额度按「模型（或模型组）」记，冷却也只挡住同一个模型，不挡整个账号。 */
export const MODEL_SCOPED_QUOTA_PROVIDERS = new Set(['claude', 'agy'])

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
 * 把各家的错误码归一。先查别名表；码不认识时才看 message 文本；都不中就原样返回。
 * @param {unknown} code
 * @param {unknown} [message]
 */
export function normalizeFailureCode(code, message) {
  const raw = typeof code === 'string' ? code : ''
  if (Object.prototype.hasOwnProperty.call(FAILURE, raw)) return raw
  const alias = CODE_ALIASES[raw]
  if (alias !== undefined) return alias
  const text = typeof message === 'string' ? message : ''
  if (/usage limit|quota|exceeded your current/i.test(text)) return FAILURE.QUOTA_EXCEEDED
  if (/rate.?limit|too many requests|slow down/i.test(text)) return FAILURE.RATE_LIMIT
  if (/unauthori[sz]ed|authentication failed|invalid.*(token|key)|auth failed/i.test(text)) return FAILURE.AUTH
  return raw
}

/**
 * 失败码 → 处置。action=switch 表示「这个账号暂时不能用，可以换号」；action=throw 表示与账号无关，不换号也不冷却。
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
    case FAILURE.RATE_LIMIT:
      return { action: 'switch', reason, cooldownMs: retry ?? DEFAULT_QUOTA_COOLDOWN_MS, scope: MODEL_SCOPED_QUOTA_PROVIDERS.has(provider) ? 'member' : 'account' }
    case FAILURE.AUTH:
    case FAILURE.INVALID_CREDENTIAL:
    case FAILURE.MISSING_CREDENTIAL:
      return { action: 'switch', reason, cooldownMs: retry ?? AUTH_COOLDOWN_MS, scope: 'account' }
    case FAILURE.SERVER:
    case FAILURE.TIMEOUT:
    case FAILURE.EMPTY_RESPONSE:
      return { action: 'switch', reason, cooldownMs: retry ?? TRANSIENT_COOLDOWN_MS, scope: 'member' }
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
})

/**
 * @typedef {{
 *   accountId: string,
 *   enabled?: boolean,
 *   pinned?: boolean,
 *   multiplier?: number,
 *   windows?: Array<{ kind: string, scope?: string | null, usedPercent: number | null, resetsAtMs?: number | null, exhausted?: boolean }>,
 * }} Candidate  windows[].exhausted 必须是「新鲜证据下已用尽」（由调用方用 inventory.isExhaustedEvidence 算好）。
 */

/**
 * 选号：过滤 → 加权 → 排序。纯函数。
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
 * }} [options]
 */
export function createSelector(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now
  const autoSwitch = typeof options.autoSwitch === 'function' ? options.autoSwitch : () => true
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

  function record(bindingRecord, classification, failedBeforeOutput) {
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
    return { ...entry }
  }

  return {
    /**
     * 为一次请求选号。候选由调用方从账号登记与读数表拼好（见 Candidate）。
     * @param {{ provider: string, model: string, sessionId?: string, candidates: Candidate[], allowlist?: Record<string, string[]> | null, limits?: Record<string, { models?: string[] }> | null }} request
     * @returns {{ bindingId: string, provider: string, model: string, accountId: string, candidates: string[] }}
     */
    begin(request) {
      const picked = pickAccounts({ candidates: request.candidates, model: request.model, allowlist: request.allowlist, limits: request.limits })
      const usable = picked.ordered.filter((candidate) => !isCooling(request.provider, candidate.accountId, request.model))
      const cooling = picked.ordered.filter((candidate) => isCooling(request.provider, candidate.accountId, request.model))
      if (usable.length === 0) {
        const excluded = [...picked.excluded, ...cooling.map((candidate) => ({ accountId: candidate.accountId, reason: EXCLUSION.coolingDown }))]
        const onlyAllowlist = excluded.length > 0 && excluded.every((entry) => entry.reason === EXCLUSION.notAllowedForModel || entry.reason === EXCLUSION.disabled)
        if (onlyAllowlist) {
          throw new ServiceError(ERROR_CODES.MODEL_NO_ALLOWED_ACCOUNT, '没有被允许使用 ' + request.model + ' 的启用账号', { provider: request.provider, model: request.model, excluded })
        }
        const earliestRecoveryMs = earliestRecovery(request.provider, request.model, cooling.map((candidate) => candidate.accountId))
        throw new ServiceError(ERROR_CODES.POOL_EXHAUSTED, request.provider + ' 没有可用账号可以跑 ' + request.model, {
          provider: request.provider, model: request.model, excluded, ...(earliestRecoveryMs === undefined ? {} : { earliestRecoveryMs }),
        })
      }
      // 游标只做排序提示：上次成功的号排到最前（置顶的号仍优先）。
      let ordered = usable
      const sticky = request.sessionId === undefined ? undefined : cursors.get(request.sessionId)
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
        snapshot: ordered.map((candidate) => candidate.accountId),
        current: ordered[0].accountId,
        tried: new Set([ordered[0].accountId]),
        committed: false,
      })
      return { bindingId, provider: request.provider, model: request.model, accountId: ordered[0].accountId, candidates: ordered.map((candidate) => candidate.accountId) }
    },

    /**
     * 请求在产出任何内容之前失败。返回 switch（带下一个账号）或 throw（调用方把原失败抛回）。
     * @param {string} bindingId
     * @param {{ code?: string, message?: string, retryAfterMs?: number | null }} error
     */
    onFailureBeforeOutput(bindingId, error) {
      const bindingRecord = bindings.get(bindingId)
      if (bindingRecord === undefined) throw new Error('unknown binding: ' + bindingId)
      if (bindingRecord.committed) throw new Error('已经产出内容之后不允许换号（binding ' + bindingId + '）')
      const classification = classifyFailure(error?.code, bindingRecord.provider, error?.retryAfterMs, error?.message)
      if (classification.action === 'throw') return { action: /** @type {const} */ ('throw'), code: classification.reason, cooldown: null }
      const cooldown = record(bindingRecord, classification, true)
      if (!autoSwitch(bindingRecord.provider)) return { action: /** @type {const} */ ('throw'), code: classification.reason, cooldown, suppressed: true }
      const next = bindingRecord.snapshot.find((accountId) => !bindingRecord.tried.has(accountId) && !isCooling(bindingRecord.provider, accountId, bindingRecord.model))
      if (next === undefined) {
        return { action: /** @type {const} */ ('throw'), code: classification.reason, cooldown, earliestRecoveryMs: earliestRecovery(bindingRecord.provider, bindingRecord.model, bindingRecord.snapshot) }
      }
      bindingRecord.current = next
      bindingRecord.tried.add(next)
      return { action: /** @type {const} */ ('switch'), code: classification.reason, cooldown, accountId: next }
    },

    /**
     * 请求在已经产出内容之后失败：只按需记冷却，绝不换号重发。
     * @param {string} bindingId
     * @param {{ code?: string, message?: string, retryAfterMs?: number | null }} error
     */
    onFailureAfterOutput(bindingId, error) {
      const bindingRecord = bindings.get(bindingId)
      if (bindingRecord === undefined) throw new Error('unknown binding: ' + bindingId)
      const classification = classifyFailure(error?.code, bindingRecord.provider, error?.retryAfterMs, error?.message)
      const cooldown = classification.action === 'switch' ? record(bindingRecord, classification, false) : null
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
    },

    /** 请求结束（无论成败）后释放。 @param {string} bindingId */
    release(bindingId) {
      bindings.delete(bindingId)
    },

    /**
     * 在选号之外记录一次失败（例如只观察宿主的失败事件、请求不是本引擎发起的）。
     * @param {{ provider: string, accountId: string, model: string }} target
     * @param {{ code?: string, message?: string, retryAfterMs?: number | null }} error
     */
    reportFailure(target, error) {
      const classification = classifyFailure(error?.code, target.provider, error?.retryAfterMs, error?.message)
      if (classification.action === 'throw') return null
      return record({ provider: target.provider, model: target.model, current: target.accountId }, classification, false)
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

    /** 内部表的大小（给测试与诊断：这几张表都不该随请求数增长）。 */
    stats() {
      return { bindings: bindings.size, cursors: cursors.size, cooldowns: cooldowns.length }
    },
  }
}
