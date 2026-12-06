// @ts-check
// host/key-pool：一家的 API key 号池（core/ids 的 keyPoolOf，眼下只有 Kimi 的池 key）给它自己的路由用的那几个方法（types/state.d.ts 的 KeyPool）。
//
// 候选是这个池里的 key 账号，经选号引擎（core/selection 的 createSelector）全局地选：不交 sessionId，所以不按会话挑号，所有会话落在同一个当前 key 上。
// 每个请求都从池的当前 key 起步（kimi-key-route-plan 第 6 节第一处小改）：
//   - 这家关着自动切换、池里没有当前 key、当前 key 因被拒或取不到在冷却：按 rotation none 选，只用当前 key；它不能用就 POOL_EXHAUSTED，
//     不落到别的 key 上（没有当前 key 时 details.reason 是 NO_CURRENT_ACCOUNT）。
//   - 开着、当前 key 能用或只是因额度不能用（额度冷却，或新鲜读数显示用尽）：照池的声明（auto）选，当前 key 置顶排第一；因额度不能用时落到排序里的下一把。
//   选不出时 POOL_EXHAUSTED 的 details 另带 cooling：池里冷却中的 key 与原因（excluded、earliestRecoveryMs 照选号引擎给的）。
// key 每次请求从 DSH 凭据库现取一次（凭据服务的约定），这里不留任何值；错误里只有账号 id，没有 key，也没有引用名。
// 失败怎么处置（主人 2026-12-05：「非额度429不换号，没必要。换号一直都是明确额度错误」）：
//   - 额度用尽：交给选号引擎，照今天的规则记冷却；这家开着自动切换、池里还有下一把时，这一次换那一把重发（引擎的 switch），否则照实失败。
//     池的当前 key 已经被别人从出错的这把换走时，下一把先看它（跟上：几个请求同时撞上一把用尽的 key，都在新的当前 key 上重发）。
//   - key 被拒、取不到（登录类）：照今天记冷却（一小时），好让面板标出来；这一次不换别的 key，照实失败。它是当前 key 时，冷却期间之后的请求也照实失败（见上）。
//   - 别的（限速、上游忙、服务端错误、超时、连接断了、认不出的码）：不记冷却、不换 key，照实失败。
// 换池的当前 key（全局切号）不在这里，在 host/auto-switch.js：它包在这个类外面。
import { ServiceError, ERROR_CODES } from '../core/errors.js'
import { FAILURE, ROTATION, classifyFailure, currentOfPool } from '../core/selection.js'
import { poolOf } from '../core/ids.js'

/** @import { KeyPool, KeyFailure } from '../types/state.js' */
/** @import { AccountRecord } from '../store/state.js' */
/** @import { Candidate, CooldownEntry } from '../core/selection.js' */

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
   * 这一次只按当前 key 选（rotation none）：关着自动切换；池里没有当前 key；当前 key 因被拒、取不到在冷却。
   * 开着而当前 key 能用、或只因额度不能用时照池的声明选：当前 key 置顶排第一，因额度不能用时落到下一把，同一次请求里的额度换 key 也还在。
   * @param {ReadonlyArray<AccountRecord>} members @param {string} model
   */
  #onlyCurrent(members, model) {
    if (!this.#deps.autoSwitch()) return true
    const current = currentOfPool(members, this.#deps.provider, this.#deps.pool)
    if (current === null) return true
    return this.#coolingOf(this.#deps.selector.cooldowns(), current.accountId, model).some((entry) => CREDENTIAL_FAILURES.includes(entry.reason))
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

  /** @param {string} accountId */
  #missing(accountId) {
    return new ServiceError(FAILURE.MISSING_CREDENTIAL, '取不到这把 key（它可能刚被删掉，或 DSH 的凭据服务不可用）', { provider: this.#deps.provider, pool: this.#deps.pool, accountId })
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

  /** 这些模型里，选号此刻不会一口拒绝的那些：没在插件里停用，allowlist 也放行了至少一把启用的 key（同 Grok 路由的规则）。 @param {string[]} models */
  usableModels = async (models) => {
    const enabled = new Set(this.#members().filter((account) => account.enabled).map((account) => account.accountId))
    if (enabled.size === 0) return []
    const allowlist = this.#deps.allowlist()
    return models.filter((model) => this.#deps.isModelEnabled(model) && (!Array.isArray(allowlist?.[model]) || allowlist[model].some((accountId) => enabled.has(accountId))))
  }

  /** @param {{ model: string, purpose?: string }} req */
  acquire = async (req) => {
    const { provider, pool, selector } = this.#deps
    if (typeof req?.model !== 'string' || req.model === '') throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'model 必填')
    if (!this.#deps.isModelEnabled(req.model)) throw new ServiceError(ERROR_CODES.UNKNOWN_MODEL, '这个模型已被停用：' + req.model)
    const members = this.#members()
    const keys = new Set(members.map((account) => account.accountId))
    /** @type {ReturnType<Selector['begin']>} */
    let begun
    try {
      begun = selector.begin({
        provider,
        pool,
        model: req.model,
        candidates: this.#deps.candidates().filter((candidate) => keys.has(candidate.accountId)),
        allowlist: this.#deps.allowlist(),
        limits: this.#deps.limits(),
        ...(this.#onlyCurrent(members, req.model) ? { rotation: ROTATION.none } : {}),
      })
    } catch (error) {
      if (error instanceof ServiceError && error.code === ERROR_CODES.POOL_EXHAUSTED) throw this.#withCooling(error, members, req.model)
      throw error
    }
    this.#bindings.set(begun.bindingId, { accountId: begun.accountId, model: req.model, committed: false })
    return { bindingId: begun.bindingId, accountId: begun.accountId }
  }

  /** @param {string} accountId */
  resolveKey = async (accountId) => {
    const record = this.#members().find((account) => account.accountId === accountId)
    if (record === undefined || record.source.kind !== 'credential-ref') throw this.#missing(accountId)
    /** @type {unknown} */
    let value
    try {
      value = (await this.#deps.credentials()?.resolve(record.source.ref))?.value
    } catch {
      // 凭据服务的原话里可能有引用名：不带出去。
      throw this.#missing(accountId)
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
