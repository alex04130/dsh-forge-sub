// core/freshness：额度读数的新鲜度——「这份读数还能不能当实时数据、要不要去拉新的」。
// 纯逻辑：时钟与拉取函数由调用方注入；本文件没有任何定时器。
//
// 规则：
//   1. 每一家都有有效期（VALIDITY），没有「永不过期」的供应商——旧内核对不归它拉的供应商永不判过期，
//      结果陈旧数字被当成实时数据，这里不再允许。
//   2. 过期 → stale-while-revalidate：调用方立刻拿到「已过期」的判定，同时后台拉一次；同账号同时只有一次拉取。
//   3. 只由调用触发（读盘点、选号）。没人看、没人用就不发请求。
//   4. 拉取失败进入失败冷却，冷却期内 touch 不再触发；显式刷新（ensureFresh / forceFresh）不看冷却。
//      例外：失败的原因不在这个账号本身（错误带 retryNow: true，比如读到一半账号换了登录），不进冷却；
//      账号换了人（forget）时，旧的失败冷却也一并忘掉。

const SECOND = 1000
const MINUTE = 60 * SECOND

/** 默认有效期：读数超过这个年龄就标成 stale。 */
export const DEFAULT_VALIDITY_MS = 5 * MINUTE

/**
 * ChatGPT（Codex）：用量越高查得越勤。从高到低，第一条满足的生效。
 * 档位沿用旧内核参考实现的节奏（99%→5s，90%→15s，75%→30s，其余 60s）。
 */
export const CHATGPT_REFRESH_STEPS = Object.freeze([
  Object.freeze({ atLeastPercent: 99, refreshMs: 5 * SECOND }),
  Object.freeze({ atLeastPercent: 90, refreshMs: 15 * SECOND }),
  Object.freeze({ atLeastPercent: 75, refreshMs: 30 * SECOND }),
  Object.freeze({ atLeastPercent: 0, refreshMs: MINUTE }),
])

/**
 * 超过这个年龄的读数不再当「打满」的证据（旧内核 2026-11-14 事故：27 小时前的 rejected 让所有会话同时报错）。
 * 负面结论必须有新鲜证据；正面结论（还有余量）可以沿用旧读数，但要标 stale。
 */
export const EVIDENCE_MAX_AGE_MS = 30 * MINUTE

/** 拉取失败且上游给了 retry-after 时，最多等这么久再试。 */
export const DEFAULT_MAX_RETRY_AFTER_MS = 30 * MINUTE

const BUSY_CODE = 'QUOTA_REFRESH_BUSY'

/** @param {ReadonlyArray<{usedPercent?: number | null}> | undefined | null} windows */
function highestUsed(windows) {
  const values = (windows ?? []).map((window) => Number(window?.usedPercent)).filter((value) => Number.isFinite(value))
  return values.length === 0 ? Number.NaN : Math.max(...values)
}

/** @param {number} highestUsedPercent */
export function chatgptRefreshMs(highestUsedPercent) {
  const fallback = CHATGPT_REFRESH_STEPS[CHATGPT_REFRESH_STEPS.length - 1].refreshMs
  if (!Number.isFinite(highestUsedPercent)) return fallback
  for (const step of CHATGPT_REFRESH_STEPS) if (highestUsedPercent >= step.atLeastPercent) return step.refreshMs
  return fallback
}

/**
 * 这份读数能当多久的实时数据。永远返回正数。
 * @param {string} provider 规范 provider id
 * @param {ReadonlyArray<{usedPercent?: number | null}>} [windows]
 */
export function validityFor(provider, windows) {
  if (provider === 'chatgpt') return chatgptRefreshMs(highestUsed(windows))
  return DEFAULT_VALIDITY_MS
}

/**
 * 读数年龄；从没读到过是 null。
 * @param {number | null | undefined} fetchedAt 毫秒 epoch
 * @param {number} now
 */
export function ageOf(fetchedAt, now) {
  const value = Number(fetchedAt)
  if (fetchedAt === null || fetchedAt === undefined || !Number.isFinite(value)) return null
  return Math.max(0, now - value)
}

/**
 * 由读数年龄推数据来源标记。
 * unavailable：从没读到过；stale：读到过但已超过有效期，或上次刷新失败；live：有效期内。
 * @param {{ provider: string, fetchedAt?: number | null, windows?: ReadonlyArray<{usedPercent?: number | null}>, lastErrorAt?: number | null }} reading
 * @param {number} now
 * @returns {'live' | 'stale' | 'unavailable'}
 */
export function sourceOf(reading, now) {
  const age = ageOf(reading.fetchedAt, now)
  if (age === null) return 'unavailable'
  const failedAfter = Number.isFinite(Number(reading.lastErrorAt)) && Number(reading.lastErrorAt) > Number(reading.fetchedAt)
  if (failedAfter) return 'stale'
  return age > validityFor(reading.provider, reading.windows) ? 'stale' : 'live'
}

/**
 * @typedef {{ provider: string, accountId: string, fetchedAt?: number | null, windows?: ReadonlyArray<{usedPercent?: number | null}> }} Reading
 * @typedef {{ ageMs: number | null, stale: boolean, refreshing: boolean }} FreshnessView
 */

/**
 * @param {{
 *   fetchQuota: (input: { provider: string, accountId: string }) => Promise<unknown>,
 *   canFetch?: (provider: string, accountId?: string) => boolean,
 *   now?: () => number,
 *   maxRetryAfterMs?: number,
 * }} options fetchQuota：拉一个账号的额度并写回读数表；失败就抛（带 code，可带 retryAfterMs）。
 *            canFetch：这家能不能按需拉（runtime 型在接入前不能）；缺省全部可拉。
 */
export function createQuotaFreshness(options) {
  if (typeof options?.fetchQuota !== 'function') throw new TypeError('createQuotaFreshness: fetchQuota 必填')
  const now = typeof options.now === 'function' ? options.now : Date.now
  const canFetch = typeof options.canFetch === 'function' ? options.canFetch : () => true
  const maxRetryAfterMs = Number.isFinite(options.maxRetryAfterMs) ? Number(options.maxRetryAfterMs) : DEFAULT_MAX_RETRY_AFTER_MS
  /** @param {{ provider: string, accountId: string }} reading */
  const keyOf = (reading) => reading.provider + ':' + reading.accountId
  /** 进行中的拉取：同账号共用一个 promise。 @type {Map<string, Promise<void>>} */
  const inflight = new Map()
  /** 上次失败：until 之前 touch 不再触发拉取。 @type {Map<string, { until: number, code: string, message: string, at: number }>} */
  const failed = new Map()

  /** @param {Reading} reading */
  function isStale(reading) {
    const age = ageOf(reading.fetchedAt, now())
    return age === null || age > validityFor(reading.provider, reading.windows)
  }

  /** @param {Pick<Reading, 'provider' | 'accountId' | 'windows'>} reading */
  function startFetch(reading) {
    const key = keyOf(reading)
    const running = inflight.get(key)
    if (running !== undefined) return running
    const validity = validityFor(reading.provider, reading.windows)
    const promise = (async () => {
      try {
        await options.fetchQuota({ provider: reading.provider, accountId: reading.accountId })
        failed.delete(key)
      } catch (/** @type {any} */ error) {
        if (error?.code !== BUSY_CODE && error?.retryNow !== true) {
          const retryAfter = Number(error?.retryAfterMs)
          const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, maxRetryAfterMs) : validity
          failed.set(key, {
            until: now() + wait,
            at: now(),
            code: typeof error?.code === 'string' ? error.code : 'QUOTA_REFRESH_FAILED',
            message: String(error?.message ?? error),
          })
        }
        throw error
      } finally {
        inflight.delete(key)
      }
    })()
    inflight.set(key, promise)
    return promise
  }

  /**
   * @param {ReadonlyArray<{ provider: string, accountId: string }>} targets
   * @param {PromiseSettledResult<void>[]} results
   */
  function collectFailures(targets, results) {
    return results.flatMap((result, index) => (result.status === 'rejected' && /** @type {any} */ (result.reason)?.code !== BUSY_CODE
      ? [{
        provider: targets[index].provider,
        accountId: targets[index].accountId,
        code: typeof /** @type {any} */ (result.reason)?.code === 'string' ? /** @type {any} */ (result.reason).code : 'QUOTA_REFRESH_FAILED',
        message: String(/** @type {any} */ (result.reason)?.message ?? result.reason),
      }]
      : []))
  }

  /** @param {ReturnType<typeof collectFailures>} failures */
  function refreshFailed(failures) {
    const message = '额度现查失败：' + failures.map((failure) => failure.accountId + '（' + failure.message + '）').join('；')
    return Object.assign(new Error(message), { code: 'QUOTA_REFRESH_FAILED', failures })
  }

  /** @param {{ provider: string, accountId: string }} reading */
  function coolingDown(reading) {
    const entry = failed.get(keyOf(reading))
    return entry !== undefined && now() < entry.until
  }

  return {
    /**
     * 读盘点 / 选号时对每个账号调一次：立即返回新鲜度；读数过期就顺手发起一次后台拉取（不等它）。
     * 后台拉取的失败在这里消化（记进 lastError），不会变成未处理的 rejection。
     * @param {Reading} reading
     * @returns {FreshnessView}
     */
    touch(reading) {
      const stale = isStale(reading)
      if (stale && canFetch(reading.provider, reading.accountId) && !inflight.has(keyOf(reading)) && !coolingDown(reading)) {
        startFetch(reading).catch(() => { /* 原因已记入 failed，由 lastError 给出 */ })
      }
      return { ageMs: ageOf(reading.fetchedAt, now()), stale, refreshing: inflight.has(keyOf(reading)) }
    },
    /**
     * 只读新鲜度，不发起拉取。
     * @param {Reading} reading
     * @returns {FreshnessView}
     */
    peek(reading) {
      return { ageMs: ageOf(reading.fetchedAt, now()), stale: isStale(reading), refreshing: inflight.has(keyOf(reading)) }
    },
    /**
     * 同步兜底：把这些账号里过期的都拉到新再返回。与后台拉取共用同一次请求，不看失败冷却。
     * 有账号失败就抛 QUOTA_REFRESH_FAILED（failures 里是每个账号的原因）。
     * @param {ReadonlyArray<Reading>} readings
     */
    async ensureFresh(readings) {
      const stale = readings.filter((reading) => canFetch(reading.provider, reading.accountId) && isStale(reading))
      const results = await Promise.allSettled(stale.map((reading) => startFetch(reading)))
      const failures = collectFailures(stale, results)
      if (failures.length > 0) throw refreshFailed(failures)
    },
    /**
     * 强制刷新：不管读数新不新都现查一次。给「刷新」按钮和选号报错前的最后一查用。
     * 不能按需拉的供应商被跳过并在返回值里列出，调用方必须如实告知「这家查不了」，不能当成刷新成功。
     * @param {ReadonlyArray<{ provider: string, accountId: string }>} accounts
     * @returns {Promise<{ refreshed: Array<{ provider: string, accountId: string }>, skipped: Array<{ provider: string, accountId: string }> }>}
     */
    async forceFresh(accounts) {
      const targets = accounts.filter((account) => canFetch(account.provider, account.accountId))
      const skipped = accounts.filter((account) => !canFetch(account.provider, account.accountId))
      const results = await Promise.allSettled(targets.map((account) => startFetch(account)))
      const failures = collectFailures(targets, results)
      if (failures.length > 0) throw refreshFailed(failures)
      return { refreshed: targets.map(({ provider, accountId }) => ({ provider, accountId })), skipped: skipped.map(({ provider, accountId }) => ({ provider, accountId })) }
    },
    /**
     * 上一次拉取失败的原因（给面板显示）；成功过或没失败过是 null。
     * @param {{ provider: string, accountId: string }} reading
     */
    lastError(reading) {
      const entry = failed.get(keyOf(reading))
      return entry === undefined ? null : { code: entry.code, message: entry.message, at: entry.at }
    },
    /**
     * 忘掉这个账号上一次拉取失败的冷却：账号换了人或重新登录过，旧的失败不再说明什么，下一次 touch 照常去拉。
     * 进行中的拉取不受影响（它的结果由调用方自己判断还算不算数）。
     * @param {{ provider: string, accountId: string }} reading
     */
    forget(reading) {
      failed.delete(keyOf(reading))
    },
  }
}
