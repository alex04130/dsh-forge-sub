// @ts-check
// host/key-pool：一家的 API key 号池（core/ids 的 keyPoolOf，Kimi 与 OpenCode 的池 key）给它自己的路由用的那几个方法（types/state.d.ts 的 KeyPool）。
//
// 候选是这个池里的 key 账号，经选号引擎（core/selection 的 createSelector）全局地选：不交 sessionId，所以不按会话挑号，所有会话落在同一个当前 key 上。
// 每个请求都从池的当前 key 起步（kimi-key-route-plan 第 6 节第一处小改）：
//   - 这家关着自动切换、池里没有当前 key、当前 key 因被拒或取不到在冷却、allowlist 不放行当前 key 跑这个模型：按 rotation none 选，只用当前 key；
//     它不能用就照实失败，不落到别的 key 上（没有当前 key 时 POOL_EXHAUSTED 的 details.reason 是 NO_CURRENT_ACCOUNT；allowlist 不放行是 MODEL_NO_ALLOWED_ACCOUNT）。
//   - 开着、当前 key 能用或只是因额度不能用（额度冷却，或新鲜读数显示用尽）：照池的声明（auto）选，当前 key 置顶排第一；因额度不能用时落到排序里的下一把。
//     落到的那一把因被拒、取不到在冷却：照实失败（details.reason NEXT_KEY_BLOCKED），不跳过它去再下一把——401 不让之后的请求落到别的 key 上。
//   选不出时 POOL_EXHAUSTED 的 details 另带 cooling：池里冷却中的 key 与原因（excluded、earliestRecoveryMs 照选号引擎给的）。
// key 每次请求从 DSH 凭据库现取一次（凭据服务的约定），这里不留任何值；错误里只有账号 id，没有 key，也没有引用名。
// 取不到分两种：引用名没有值是 MISSING_CREDENTIAL（路由记冷却）；凭据服务此刻不在或抛了是 CREDENTIALS_UNAVAILABLE（不记）。
// 失败怎么处置（主人 2026-12-05：「非额度429不换号，没必要。换号一直都是明确额度错误」）：
//   - 额度用尽：交给选号引擎，照今天的规则记冷却；这家开着自动切换、池里还有下一把时，这一次换那一把重发（引擎的 switch），否则照实失败。
//     池的当前 key 已经被别人从出错的这把换走时，下一把先看它（跟上：几个请求同时撞上一把用尽的 key，都在新的当前 key 上重发）。
//   - key 被拒、取不到（登录类）：照今天记冷却（一小时），好让面板标出来；这一次不换别的 key，照实失败。它是当前 key 时，冷却期间之后的请求也照实失败（见上）。
//   - 别的（限速、上游忙、服务端错误、超时、连接断了、认不出的码）：不记冷却、不换 key，照实失败。
// 换池的当前 key（全局切号）不在这里，在 host/auto-switch.js：它包在这个类外面。
import { ServiceError, ERROR_CODES } from '../core/errors.js'
import { EXCLUSION, FAILURE, NEXT_KEY_BLOCKED, ROTATION, classifyFailure, currentOfPool, pickAccounts } from '../core/selection.js'
import { poolOf } from '../core/ids.js'

/** @import { KeyPool, KeyFailure } from '../types/state.js' */
/** @import { AccountRecord } from '../store/state.js' */
/** @import { Candidate, CooldownEntry } from '../core/selection.js' */

/** resolveKey 的码：DSH 的凭据服务此刻不在、或读的时候抛了（不是这把 key 的事，不记冷却）。引用名没有值另是 MISSING_CREDENTIAL。 */
export const CREDENTIALS_UNAVAILABLE = 'CREDENTIALS_UNAVAILABLE'

/** 额度用尽之外，key 池照旧记冷却的失败：key 被拒、取不到。 @type {ReadonlyArray<string>} */
export const CREDENTIAL_FAILURES = Object.freeze([FAILURE.AUTH, FAILURE.INVALID_CREDENTIAL, FAILURE.MISSING_CREDENTIAL])

/**
 * 一次失败归到哪一类：quota（明确的额度用尽）、credential（key 被拒、取不到）、other（别的，不换也不记）。
 * 分类照选号引擎的 classifyFailure（码的别名；给了码就只看码，一个码也没给才看 message），key 池和全局切号用同一份。
 * @param {KeyFailure} failure @param {string} provider
 * @returns {{ kind: 'quota' | 'credential' | 'other', reason: string }}
 */
export function keyFailureKind(failure, provider) {
  const { reason } = classifyFailure(failure?.code, provider, failure?.retryAfterMs, failure?.message)
  if (reason === FAILURE.QUOTA_EXCEEDED) return { kind: 'quota', reason }
  if (CREDENTIAL_FAILURES.includes(reason)) return { kind: 'credential', reason }
  return { kind: 'other', reason }
}

/** 选号引擎（core/selection 的 createSelector 的返回值）。 @typedef {ReturnType<typeof import('../core/selection.js').createSelector>} Selector */

/**
 * @typedef {{
 *   provider: string,
 *   pool: string,
 *   selector: Selector,
 *   autoSwitch: () => boolean,
 *   accounts: () => ReadonlyArray<AccountRecord>,
 *   candidates: () => Candidate[],
 *   credentials: () => ({ resolve: (ref: string) => Promise<{ value?: string } | undefined> } | undefined),
 *   allowlist: () => Record<string, string[]>,
 *   limits: () => Record<string, { models?: string[] }>,
 *   isModelEnabled: (model: string) => boolean,
 *   reportAuthLost: (accountId: string, message: string) => Promise<void>,
 * }} CredentialKeyPoolDeps
 *   autoSwitch：这家的自动切换开关（store/state 的 autoSwitch(provider)，没设过是关）；accounts：账号登记（内存里的那一份，各家混在一起也行）；candidates：这一家的选号候选（服务层按读数拼好的，见 host/service.js 的 candidatesFor）；
 *   credentials：DSH 的凭据服务（每次现取）；reportAuthLost：把这个号标成「key 被拒」（记进读数的 lastError，面板据此提示更换 key）。
 */

/** 一次请求是谁发的（只供观察）。 @param {{ sessionId?: string, purpose?: string }} req */
export const traceOf = (req) => ({
  ...(typeof req.sessionId === 'string' && req.sessionId !== '' ? { sessionId: req.sessionId } : {}),
  ...(typeof req.purpose === 'string' && req.purpose !== '' ? { purpose: req.purpose } : {}),
})

/** @implements {KeyPool} */
export class CredentialKeyPool {
  /** @type {CredentialKeyPoolDeps} */
  #deps
  /** 在途的绑定：这一次此刻用的是哪一把、跑的是哪个模型、出没出过内容。 @type {Map<string, { accountId: string, model: string, committed: boolean }>} */
  #bindings = new Map()

  /** @param {CredentialKeyPoolDeps} deps */
  constructor(deps) {
    this.#deps = deps
  }

  /** 这个池里的 key 账号（不论启停），保持登记表里的顺序。 */
  #members() {
    const { provider, pool } = this.#deps
    return this.#deps.accounts().filter((account) => account.provider === provider && account.source.kind === 'credential-ref' && poolOf(account) === pool)
  }

  /**
   * 这把 key 此刻挡住这个模型的冷却（选号引擎的 cooldowns() 只交还没到点的）。
   * @param {ReadonlyArray<CooldownEntry>} entries @param {string} accountId @param {string} model
   */
  #coolingOf(entries, accountId, model) {
    return entries.filter((entry) => entry.provider === this.#deps.provider && entry.accountId === accountId && (entry.scope === 'account' || entry.model === model))
  }

  /**
   * 这一次只按当前 key 选（rotation none）：关着自动切换；池里没有当前 key；当前 key 因被拒、取不到在冷却；allowlist 不放行当前 key 跑这个模型
   * （不然开着时请求落到 allowlist 放行的别的 key 上，关着时照实失败——开关改了用哪把 key，而原因不是额度）。
   * 开着而当前 key 能用、或只因额度不能用时照池的声明选：当前 key 置顶排第一，因额度不能用时落到下一把，同一次请求里的额度换 key 也还在。
   * @param {ReadonlyArray<AccountRecord>} members @param {string} model @param {Record<string, string[]>} allowlist
   */
  #onlyCurrent(members, model, allowlist) {
    if (!this.#deps.autoSwitch()) return true
    const current = currentOfPool(members, this.#deps.provider, this.#deps.pool)
    if (current === null) return true
    if (Array.isArray(allowlist?.[model]) && !allowlist[model].includes(current.accountId)) return true
    return this.#coolingOf(this.#deps.selector.cooldowns(), current.accountId, model).some((entry) => CREDENTIAL_FAILURES.includes(entry.reason))
  }

  /**
   * 开着自动切换、照池的声明选号之前：顺着选号的排序（core/selection 的 pickAccounts：当前 key 置顶，停用的、allowlist 外的、新鲜读数显示用尽的不在里面）
   * 往下看，跳过只因额度在冷却的；第一把不在额度冷却里的若因被拒、取不到在冷却，就是它挡住了这一次（返回它与那条冷却），选号引擎会跳过它落到再下一把，
   * 那等于为 401 换了 key（主人 2026-12-05「换号一直都是明确额度错误」）。第一把能用的没有凭据类冷却、或一把都不剩，回 null（交给选号引擎照旧选）。
   * @param {Candidate[]} candidates @param {string} model @param {Record<string, string[]>} allowlist @param {Record<string, { models?: string[] }>} limits
   * @returns {CooldownEntry | null}
   */
  #blockedFallback(candidates, model, allowlist, limits) {
    const entries = this.#deps.selector.cooldowns()
    const { ordered } = pickAccounts({ candidates: candidates.filter((candidate) => candidate.pool === this.#deps.pool), model, allowlist, limits })
    for (const candidate of ordered) {
      const cooling = this.#coolingOf(entries, candidate.accountId, model)
      const credential = cooling.find((entry) => CREDENTIAL_FAILURES.includes(entry.reason))
      if (credential !== undefined) return credential
      if (cooling.length === 0) return null
    }
    return null
  }

  /**
   * 选不出 key 时附上池里冷却中的 key 与原因（登记的先后；路由据此认出是额度、被拒还是取不到）。
   * @param {ServiceError} error @param {ReadonlyArray<AccountRecord>} members @param {string} model
   */
  #withCooling(error, members, model) {
    const entries = this.#deps.selector.cooldowns()
    const cooling = members.flatMap((account) => this.#coolingOf(entries, account.accountId, model).map((entry) => ({ accountId: account.accountId, reason: entry.reason })))
    error.details = { ...error.details, cooling }
    return error
  }

  /** 这把 key 的引用名没有值（或这把不在池里）：记冷却的那一种。 @param {string} accountId */
  #missing(accountId) {
    return new ServiceError(FAILURE.MISSING_CREDENTIAL, '取不到这把 key（它可能刚被删掉）', { provider: this.#deps.provider, pool: this.#deps.pool, accountId })
  }

  /** DSH 的凭据服务此刻不在、或读的时候抛了：不是这把 key 的事，路由不记冷却。 @param {string} accountId */
  #unavailable(accountId) {
    return new ServiceError(CREDENTIALS_UNAVAILABLE, 'DSH 的凭据服务此刻读不到 key', { provider: this.#deps.provider, pool: this.#deps.pool, accountId })
  }

  /** @param {string} bindingId */
  #binding(bindingId) {
    const binding = this.#bindings.get(bindingId)
    if (binding === undefined) throw new Error('没有这个绑定：' + bindingId)
    return binding
  }

  accounts = async () => {
    const { provider, pool } = this.#deps
    const members = this.#members()
    const current = currentOfPool(members, provider, pool)?.accountId ?? null
    return members.map((account) => ({ accountId: account.accountId, label: account.label, enabled: account.enabled, current: account.accountId === current }))
  }

  /**
   * 这些模型里，选号此刻不会一口拒绝的那些：没在插件里停用，allowlist 也放行了这条路由用的 key——池里有当前 key 时只看当前 key（每个请求都从它起步，
   * allowlist 不放行它就照实失败，见 #onlyCurrent）；没有当前 key 时看启用的 key（模型照旧列着，选号时照实失败「还没有设为当前的 key」，人才知道要去设）。
   * @param {string[]} models
   */
  usableModels = async (models) => {
    const members = this.#members()
    const current = currentOfPool(members, this.#deps.provider, this.#deps.pool)
    const serving = new Set(current !== null ? [current.accountId] : members.filter((account) => account.enabled).map((account) => account.accountId))
    if (serving.size === 0) return []
    const allowlist = this.#deps.allowlist()
    return models.filter((model) => this.#deps.isModelEnabled(model) && (!Array.isArray(allowlist?.[model]) || allowlist[model].some((accountId) => serving.has(accountId))))
  }

  /** sessionId 只供观察（谁在用哪把 key），不参与选号。 @param {{ model: string, purpose?: string, sessionId?: string }} req */
  acquire = async (req) => {
    const { provider, pool, selector } = this.#deps
    if (typeof req?.model !== 'string' || req.model === '') throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'model 必填')
    if (!this.#deps.isModelEnabled(req.model)) throw new ServiceError(ERROR_CODES.UNKNOWN_MODEL, '这个模型已被停用：' + req.model)
    const members = this.#members()
    const keys = new Set(members.map((account) => account.accountId))
    const candidates = this.#deps.candidates().filter((candidate) => keys.has(candidate.accountId))
    const allowlist = this.#deps.allowlist()
    const limits = this.#deps.limits()
    const onlyCurrent = this.#onlyCurrent(members, req.model, allowlist)
    if (!onlyCurrent) {
      const blocked = this.#blockedFallback(candidates, req.model, allowlist, limits)
      if (blocked !== null) {
        const error = new ServiceError(ERROR_CODES.POOL_EXHAUSTED, provider + '（' + pool + '） 当前 key 只因额度不能用，排在下一把的 key 被拒或取不到、还在冷却：不跳过它用别的 key', {
          provider, model: req.model, pool, reason: NEXT_KEY_BLOCKED,
          excluded: [{ accountId: blocked.accountId, reason: EXCLUSION.coolingDown }], earliestRecoveryMs: blocked.untilMs,
        })
        throw this.#withCooling(error, members, req.model)
      }
    }
    /** @type {ReturnType<Selector['begin']>} */
    let begun
    try {
      begun = selector.begin({
        provider,
        pool,
        model: req.model,
        candidates,
        allowlist,
        limits,
        ...(onlyCurrent ? { rotation: ROTATION.none } : {}),
        trace: traceOf(req),
      })
    } catch (error) {
      if (error instanceof ServiceError && error.code === ERROR_CODES.POOL_EXHAUSTED) throw this.#withCooling(error, members, req.model)
      throw error
    }
    this.#bindings.set(begun.bindingId, { accountId: begun.accountId, model: req.model, committed: false })
    return { bindingId: begun.bindingId, accountId: begun.accountId }
  }

  /**
   * 引用名没有值（或这把不在池里）抛 MISSING_CREDENTIAL；DSH 的凭据服务此刻不在（插件重载、起来的先后）或读的时候抛了，抛 CREDENTIALS_UNAVAILABLE——
   * 两者分开：后者不是这把 key 的事，路由不为它记冷却（不然服务一回来，当前 key 也还要被挡一小时）。
   * @param {string} accountId
   */
  resolveKey = async (accountId) => {
    const record = this.#members().find((account) => account.accountId === accountId)
    if (record === undefined || record.source.kind !== 'credential-ref') throw this.#missing(accountId)
    const credentials = this.#deps.credentials()
    if (typeof credentials?.resolve !== 'function') throw this.#unavailable(accountId)
    /** @type {unknown} */
    let value
    try {
      value = (await credentials.resolve(record.source.ref))?.value
    } catch {
      // 凭据服务的原话里可能有引用名：不带出去。
      throw this.#unavailable(accountId)
    }
    if (typeof value !== 'string' || value === '') throw this.#missing(accountId)
    return value
  }

  /** @param {string} bindingId @param {KeyFailure} f */
  failBeforeOutput = async (bindingId, f) => {
    const { provider, pool, selector } = this.#deps
    const binding = this.#binding(bindingId)
    if (binding.committed) throw new Error('已经产出内容之后不允许换 key 重发（binding ' + bindingId + '）')
    const { kind, reason } = keyFailureKind(f, provider)
    if (kind === 'quota') {
      // 跟上（kimi-key-route-plan 第 6 节第三处）：池的当前 key 已经被别人（别的请求、人、leader）从出错的这把换走了，
      // 就请选号引擎先看它——这一次没试过、此刻能用就换到它，不去这个绑定自己快照里的下一把；不然照快照的顺序。
      const current = currentOfPool(this.#members(), provider, pool)?.accountId
      const decision = selector.onFailureBeforeOutput(bindingId, f, current !== undefined && current !== binding.accountId ? { prefer: current } : undefined)
      if (decision.action === 'switch' && 'accountId' in decision && typeof decision.accountId === 'string') {
        binding.accountId = decision.accountId
        return { action: /** @type {const} */ ('switch'), code: decision.code, accountId: decision.accountId }
      }
      const recovery = 'earliestRecoveryMs' in decision ? decision.earliestRecoveryMs : undefined
      return { action: /** @type {const} */ ('throw'), code: decision.code, ...(typeof recovery === 'number' ? { earliestRecoveryMs: recovery } : {}) }
    }
    if (kind === 'credential') selector.reportFailure({ provider, pool, accountId: binding.accountId, model: binding.model }, f)
    return { action: /** @type {const} */ ('throw'), code: reason }
  }

  /** @param {string} bindingId @param {KeyFailure} f */
  failAfterOutput = async (bindingId, f) => {
    this.#binding(bindingId)
    const { kind } = keyFailureKind(f, this.#deps.provider)
    if (kind !== 'other') this.#deps.selector.onFailureAfterOutput(bindingId, f)
  }

  /** @param {string} bindingId */
  commit = async (bindingId) => {
    this.#binding(bindingId).committed = true
    this.#deps.selector.commit(bindingId)
  }

  /** 放掉一个绑定；已经放掉的什么也不做。 @param {string} bindingId */
  release = async (bindingId) => {
    if (!this.#bindings.delete(bindingId)) return
    this.#deps.selector.release(bindingId)
  }

  /** @param {string} accountId @param {string} message 不含 key */
  reportAuthLost = async (accountId, message) => {
    await this.#deps.reportAuthLost(accountId, message)
  }
}
