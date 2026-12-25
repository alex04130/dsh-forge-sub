// @ts-check
// host/runtime-pool：桥（forge-claude）的号池里面那一层（claude-bridge 方案 3.4、3.5；types/runtime-pool.d.ts 的 RuntimePool）。选号、失败分类、
// 槽目录、长期 token 现取、额度事件的转换。改当前号（全局切号）不在这里，在 host/runtime-switch.js：它包在这个类外面，同 host/key-pool.js 外面包 host/auto-switch.js。
//
// 候选是这一家的 runtime-slot 账号，经选号引擎（core/selection 的 createSelector）全局地选：不交 sessionId，所有会话落在同一个当前号上。
// 每个请求都从当前号起步：
//   - 没有当前号（没设，或设的那个停用了）：按 rotation none 选，POOL_EXHAUSTED、details.reason 是 NO_CURRENT_ACCOUNT，开关两种情形一样（G5：不挑一个来用）。
//   - 开关关、当前号因额度之外的原因在冷却、allowlist 不放行当前号跑这个模型：按 rotation none 选，只用当前号，它不能用就照实失败（G4）。
//   - 开关开、当前号能用或只因额度不能用（额度冷却，或新鲜读数里不分项的 5 小时窗口用尽；周额度一类的读数用尽不算，主人 2026-12-11）：按 auto 选，当前号置顶排第一，因额度不能用时落到排序里的下一个号。
//   选不出时 POOL_EXHAUSTED 的 details 另带 cooling：这一家冷却中挡住这个模型的号与原因。
// 失败怎么处置（主人 2026-12-05：「换号一直都是明确额度错误」）：
//   - 只有额度用尽交给选号引擎（它对 claude 一律记分模型的冷却，到 retryAfterMs，没给就 5 分钟，G7）；开着且这一次还有下一个号时换那个号重发（引擎的 switch），
//     否则照实失败、带回恢复时刻。几个绑定同时撞上时，当前号已经被别人换走的，下一个先看新的当前号（同 key 池的「跟上」）。
//     整号用尽（scope 'account'）另请服务层当场刷新这个号的读数：新鲜读数里 5 小时窗口用尽，选号就对所有模型排除它；周额度用尽只由这一次记下的冷却管着（服务层的 claudeCandidates）。
//   - 别的一概不交给选号引擎、不记冷却、不换号（G3）：引擎会为登录类失败记一小时冷却，开着时冷却会让下一次请求落到别的号，等于为登录失效换号。
//     登录失效只经 reportAuthLost 标出来。
// 长期 token 每次起进程前从 DSH 凭据库现取，这里不留任何值；错误里只有账号 id，没有令牌，也没有引用名（G37：launch 也不回引用名）。
// 额度事件（rate_limit_event 的 rate_limit_info）单独出现从不当失败（G6）：这里只把它转成读数窗口交给服务层（3.5；去抖与落盘在服务层）。
import { ServiceError, ERROR_CODES } from '../core/errors.js'
import { EXCLUSION, FAILURE, ROTATION, currentOfPool, normalizeFailureCode } from '../core/selection.js'
import { claudeDefaultConfigDir, parseClaudeRateLimitEvent } from '../providers/runtime/claude-pure.js'
import { CREDENTIALS_UNAVAILABLE, traceOf } from './key-pool.js'

/** @import { RuntimePool, RuntimeFailure, CurrentChange } from '../types/runtime-pool.js' */
/** @import { AccountRecord, AccountsFile, SwitchEntry } from '../store/state.js' */
/** @import { Candidate, CooldownEntry } from '../core/selection.js' */

/** 选号引擎（core/selection 的 createSelector 的返回值）。 @typedef {ReturnType<typeof import('../core/selection.js').createSelector>} Selector */

/**
 * 额度事件里的窗口名 → 读数窗口（3.5）。分模型的周额度经 scope 对到模型（服务层的 derivedLimits 按族名对）。
 * seven_day_overage_included：CLI 称它「Fable limit」并让人换模型（E4），按 fable 族记〔方案的缺省〕。
 * @type {Readonly<Record<string, { kind: string, scope?: string }>>}
 */
const EVENT_WINDOWS = Object.freeze({
  five_hour: Object.freeze({ kind: '5h' }),
  seven_day: Object.freeze({ kind: 'weekly' }),
  seven_day_opus: Object.freeze({ kind: 'weekly', scope: 'opus' }),
  seven_day_sonnet: Object.freeze({ kind: 'weekly', scope: 'sonnet' }),
  seven_day_overage_included: Object.freeze({ kind: 'weekly', scope: 'fable' }),
})
/** 不是套餐窗口、不进读数的窗口名（在不在用超额另看 isUsingOverage）。 */
const NOT_A_WINDOW = new Set(['overage'])

/** @typedef {{ kind: string, scope?: string, usedPercent: number | null, resetsAt: string | null, status: string | null }} EventWindow */

/**
 * rate_limit_event 的 rate_limit_info → 读数窗口（3.5）。parseClaudeRateLimitEvent 的输出不能原样写：它的 resetsAt 是 epoch 秒、kind 是事件里的窗口名，
 * 读数要 ISO 时刻与 5h、weekly（同 parseClaudeRateLimits），用尽判定对 resetsAt 做 Date.parse，数字进去得 NaN，整号用尽就永远不算证据。
 * 认不出的窗口名放进 { kind: 'unknown', scope: 原名 }；overage 不进。认不出的形状是空表，不抛。
 * @param {unknown} info
 * @returns {EventWindow[]}
 */
export function claudeEventWindows(info) {
  return parseClaudeRateLimitEvent(info).filter((window) => !NOT_A_WINDOW.has(window.kind)).map((window) => {
    const named = Object.prototype.hasOwnProperty.call(EVENT_WINDOWS, window.kind) ? EVENT_WINDOWS[window.kind] : { kind: 'unknown', scope: window.kind }
    const seconds = window.resetsAt
    const resetsAt = typeof seconds === 'number' && seconds > 0 ? new Date(seconds * 1000).toISOString() : null
    return { ...named, usedPercent: window.usedPercent, resetsAt, status: window.status }
  })
}

/**
 * 在用超额要到什么时候（RateLimitReport 的 overageUntil）：unifiedWindows 里 rejected 的套餐窗口（overage 不算）与事件本身的 resetsAt 里最晚的，ISO；都没有是 null。
 * @param {unknown} info
 * @returns {string | null}
 */
function overageUntilOf(info) {
  const raw = /** @type {{ resetsAt?: unknown }} */ (info)
  const top = typeof raw.resetsAt === 'number' && Number.isFinite(raw.resetsAt) && raw.resetsAt > 0 ? raw.resetsAt : null
  const rejected = parseClaudeRateLimitEvent(info)
    .filter((window) => !NOT_A_WINDOW.has(window.kind) && window.status === 'rejected' && typeof window.resetsAt === 'number' && window.resetsAt > 0)
    .map((window) => /** @type {number} */ (window.resetsAt))
  const latest = [...(top === null ? [] : [top]), ...rejected]
  return latest.length === 0 ? null : new Date(Math.max(...latest) * 1000).toISOString()
}

/**
 * 交给服务层的一条额度事件：登录账号只当信号（服务层去抖后经已有的读额度路径刷新）；长期 token 账号读不到 usage，事件是唯一来源，带上转换好的窗口
 * （没有能用的窗口时不带，免得把盘上的读数整份换成空的）。rejected：事件说 rejected（服务层当场刷新；它不是失败，G6）。
 * overageUntil：事件说在用超额时，用尽的套餐窗口里最晚的重置时刻（ISO；unifiedWindows 里 rejected 的各窗口与事件本身的 resetsAt 取最晚的，
 * 都没有是 null）：事件的 resetsAt 只属于它代表的那一个窗口，5 小时与一周都用尽时要到一周那个窗口重置才回到套餐额度，「在用超额」才不再算数。
 * @typedef {{ auth: 'login' | 'token', rejected: boolean, usingOverage: boolean | null, overageUntil?: string | null, windows?: EventWindow[] }} RateLimitReport
 */

/**
 * @typedef {{
 *   provider: string,
 *   selector: Selector,
 *   autoSwitch: () => boolean,
 *   accounts: () => AccountsFile,
 *   candidates: () => Candidate[],
 *   credentialService: () => ({ resolve: (ref: string) => Promise<{ value?: string } | undefined> } | undefined),
 *   allowlist: () => Record<string, string[]>,
 *   limits: () => Record<string, { models?: string[] }>,
 *   isModelEnabled: (model: string) => boolean,
 *   env: Record<string, string | undefined>,
 *   home?: string,
 *   reportAuthLost: (accountId: string, message: string) => Promise<void>,
 *   served?: (accountId: string) => Promise<unknown>,
 *   refreshQuota?: (accountId: string) => Promise<unknown>,
 *   rateLimit?: (accountId: string, report: RateLimitReport) => Promise<unknown>,
 *   warn?: (message: string, error: unknown) => void,
 * }} SlotRuntimePoolDeps
 *   autoSwitch：这家的自动切换开关（store/state 的 autoSwitch(provider)，没设过是关）；accounts：账号登记那一份（内存里的，含切号记录）；
 *   candidates：这一家的选号候选（服务层按读数拼好的，见 host/service.js 的 candidatesFor）；credentialService：DSH 的凭据服务（每次现取）；
 *   env、home：缺省槽的目录照 claudeDefaultConfigDir 解析（同盘点）；reportAuthLost：面板红字；served：这个号上出了内容（commit），
 *   服务层据此去掉桥记的登录失效（不等它）；
 *   refreshQuota：整号额度用尽后当场刷新这个号的读数（不等它）；rateLimit：额度事件的入口（去抖、落盘在服务层）；warn：回调、刷新出错时记一笔。
 */

/** @implements {RuntimePool} */
export class SlotRuntimePool {
  /** @type {SlotRuntimePoolDeps} */
  #deps
  /** 在途的绑定：此刻用的是哪个号、跑的是哪个模型、出没出过内容、begin 时的候选快照。 @type {Map<string, { accountId: string, model: string, committed: boolean, candidates: string[] }>} */
  #bindings = new Map()
  /** @type {Set<(change: CurrentChange) => void>} */
  #listeners = new Set()
  /** 上一次通知时的当前号。 @type {string | null} */
  #lastCurrent
  /** 上一次通知时最新的那条切号记录（之后写的才算这次变化的来源）。 @type {SwitchEntry | null} */
  #lastSwitch

  /** @param {SlotRuntimePoolDeps} deps */
  constructor(deps) {
    this.#deps = deps
    this.#lastCurrent = this.#currentId()
    this.#lastSwitch = this.#switches().at(-1) ?? null
  }

  /** 这一家的 runtime-slot 账号（不论启停），保持登记表里的顺序。 */
  #members() {
    return this.#deps.accounts().accounts.filter((account) => account.provider === this.#deps.provider && account.source.kind === 'runtime-slot')
  }

  /** @returns {SwitchEntry[]} */
  #switches() {
    const all = this.#deps.accounts().switches
    return Array.isArray(all) ? all : []
  }

  /** 设为当前、而且启用着的号（没有是 null）。不分池：claude 的账号不进任何池。 */
  #currentId() {
    return currentOfPool(this.#members(), this.#deps.provider, null)?.accountId ?? null
  }

  /** @param {AccountRecord} record @returns {'login' | 'token'} */
  #authOf(record) {
    return record.source.kind === 'runtime-slot' && typeof record.source.tokenRef === 'string' && record.source.tokenRef !== '' ? 'token' : 'login'
  }

  /** 此刻挡住这个号用这个模型的冷却（选号引擎的 cooldowns() 只交还没到点的）。 @param {ReadonlyArray<CooldownEntry>} entries @param {string} accountId @param {string} model */
  #coolingOf(entries, accountId, model) {
    return entries.filter((entry) => entry.provider === this.#deps.provider && entry.accountId === accountId && (entry.scope === 'account' || entry.model === model))
  }

  /**
   * 这一次只按当前号选（rotation none）：关着自动切换；没有当前号；allowlist 不放行当前号跑这个模型；当前号因额度之外的原因在冷却
   * （这个号池自己从不记这种冷却，G3；别处记的也不让它成为换号的理由）。
   * @param {string | null} current @param {string} model @param {Record<string, string[]>} allowlist
   */
  #onlyCurrent(current, model, allowlist) {
    if (!this.#deps.autoSwitch() || current === null) return true
    if (Array.isArray(allowlist?.[model]) && !allowlist[model].includes(current)) return true
    return this.#coolingOf(this.#deps.selector.cooldowns(), current, model).some((entry) => entry.reason !== FAILURE.QUOTA_EXCEEDED)
  }

  /** 选不出号时附上这一家冷却中挡住这个模型的号与原因（登记的先后，一个号一条）。 @param {ServiceError} error @param {string} model */
  #withCooling(error, model) {
    const entries = this.#deps.selector.cooldowns()
    const cooling = this.#members().flatMap((account) => {
      const found = this.#coolingOf(entries, account.accountId, model)[0]
      return found === undefined ? [] : [{ accountId: account.accountId, reason: found.reason }]
    })
    error.details = { ...error.details, cooling }
    return error
  }

  /** @param {string} bindingId */
  #binding(bindingId) {
    const binding = this.#bindings.get(bindingId)
    if (binding === undefined) throw new Error('没有这个绑定：' + bindingId)
    return binding
  }

  /** @param {string} accountId */
  #member(accountId) {
    const record = this.#members().find((account) => account.accountId === accountId)
    if (record === undefined) throw new ServiceError(ERROR_CODES.UNKNOWN_ACCOUNT, '没有这个账号', { provider: this.#deps.provider, accountId })
    return record
  }

  /**
   * 这些号里，此刻不能当换号目标的（出错的号要换走、全局切号要改当前号时用）：已经不在登记里、或停用了的（选号的快照取在 begin，之后人可能停用、移除了它）；
   * 长期 token 账号在 DSH 凭据库里已经没有令牌的（MISSING_CREDENTIAL：换过去每一步都起不来，额度之外的失败又不再换走，整家就卡在它上面）。
   * 凭据服务此刻不在、读的时候抛了（CREDENTIALS_UNAVAILABLE）说明不了这个号，不算。只看有没有值，值不留。
   * @param {Iterable<string>} accountIds @returns {Promise<Set<string>>}
   */
  unfitTargets = async (accountIds) => {
    const members = new Map(this.#members().map((account) => [account.accountId, account]))
    /** @type {Set<string>} */
    const unfit = new Set()
    for (const accountId of new Set(accountIds)) {
      const record = members.get(accountId)
      if (record === undefined || record.enabled === false) {
        unfit.add(accountId)
        continue
      }
      if (this.#authOf(record) !== 'token') continue
      try {
        await this.resolveToken(accountId)
      } catch (error) {
        if (error instanceof ServiceError && error.code === FAILURE.MISSING_CREDENTIAL) unfit.add(accountId)
      }
    }
    return unfit
  }

  /** 整号额度用尽：请服务层当场刷新这个号的读数（不等它，出错只记一笔）。 @param {string} accountId */
  #refresh(accountId) {
    const refresh = this.#deps.refreshQuota
    if (refresh === undefined) return
    Promise.resolve().then(() => refresh(accountId)).catch((error) => { this.#deps.warn?.('forge-subscription: 额度用尽后刷新读数失败', error) })
  }

  /**
   * 账号登记变了之后调（服务层的 notifyAccounts、外层的全局切号）：当前号和上一次通知时不同才回调 { from, to, by }。
   * by 取上一次通知之后新写的、to 等于新当前号的那条切号记录的来源；没有这样一条就是 null，不猜（取消置顶、停用、移除只改登记，不写切号记录）。
   */
  accountsChanged() {
    const to = this.#currentId()
    const switches = this.#switches()
    const seen = this.#lastSwitch === null ? -1 : switches.lastIndexOf(this.#lastSwitch)
    const fresh = switches.slice(seen + 1)
    this.#lastSwitch = switches.at(-1) ?? null
    const from = this.#lastCurrent
    if (to === from) return
    this.#lastCurrent = to
    const entry = [...fresh].reverse().find((item) => item.provider === this.#deps.provider && item.to === to)
    /** @type {CurrentChange} */
    const change = { provider: this.#deps.provider, from, to, by: entry?.by ?? null }
    for (const listener of [...this.#listeners]) {
      try {
        listener(change)
      } catch (error) {
        this.#deps.warn?.('forge-subscription: 当前号变化的回调出错', error)
      }
    }
  }

  accounts = async () => {
    const current = this.#currentId()
    return this.#members().map((account) => ({ accountId: account.accountId, label: account.label, enabled: account.enabled, current: account.accountId === current, auth: this.#authOf(account) }))
  }

  current = async () => this.#currentId()

  /**
   * 这些模型里，选号此刻不会一口拒绝的那些：没在插件里停用，allowlist 也放行了这条路由用的号——有当前号时只看当前号（每个请求都从它起步），
   * 没有时看启用的号（模型照旧列着，选号时照实失败「还没有设为当前的账号」，人才知道要去设）。
   * @param {string[]} models
   */
  usableModels = async (models) => {
    const current = this.#currentId()
    const serving = new Set(current !== null ? [current] : this.#members().filter((account) => account.enabled).map((account) => account.accountId))
    if (serving.size === 0) return []
    const allowlist = this.#deps.allowlist()
    return models.filter((model) => this.#deps.isModelEnabled(model) && (!Array.isArray(allowlist?.[model]) || allowlist[model].some((accountId) => serving.has(accountId))))
  }

  /** @param {{ model: string, purpose?: string, sessionId?: string }} req */
  acquire = async (req) => {
    const { provider, selector } = this.#deps
    if (typeof req?.model !== 'string' || req.model === '') throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'model 必填')
    if (!this.#deps.isModelEnabled(req.model)) throw new ServiceError(ERROR_CODES.UNKNOWN_MODEL, '这个模型已被停用：' + req.model)
    const members = new Set(this.#members().map((account) => account.accountId))
    const candidates = this.#deps.candidates().filter((candidate) => members.has(candidate.accountId))
    const allowlist = this.#deps.allowlist()
    /** @type {ReturnType<Selector['begin']>} */
    let begun
    try {
      begun = selector.begin({
        provider,
        model: req.model,
        candidates,
        allowlist,
        limits: this.#deps.limits(),
        ...(this.#onlyCurrent(this.#currentId(), req.model, allowlist) ? { rotation: ROTATION.none } : {}),
        trace: traceOf(req),
      })
    } catch (error) {
      if (error instanceof ServiceError && error.code === ERROR_CODES.POOL_EXHAUSTED) throw this.#withCooling(error, req.model)
      throw error
    }
    this.#bindings.set(begun.bindingId, { accountId: begun.accountId, model: req.model, committed: false, candidates: begun.candidates })
    return { bindingId: begun.bindingId, accountId: begun.accountId }
  }

  /**
   * 槽目录与登录方式（store/state 的账号记录）。缺省槽给显式的目录（同盘点的解析），子进程不靠继承来的环境找登录。不回引用名，也不回值（G37）。
   * @param {string} accountId
   */
  launch = async (accountId) => {
    const record = this.#member(accountId)
    if (record.source.kind !== 'runtime-slot') throw new ServiceError(ERROR_CODES.UNKNOWN_ACCOUNT, '没有这个账号', { provider: this.#deps.provider, accountId })
    // 停用了的号不起进程（绑定之后才停用的也一样）。
    if (record.enabled === false) throw new ServiceError(ERROR_CODES.POOL_EXHAUSTED, '这个账号已停用', { provider: this.#deps.provider, accountId, reason: EXCLUSION.disabled })
    const slot = record.source.slot
    return { configDir: slot === 'default' ? claudeDefaultConfigDir(this.#deps.env, this.#deps.home) : slot, auth: this.#authOf(record) }
  }

  /**
   * 长期 token 账号的令牌，每次起进程前现取一次，不缓存。不是 token 账号、引用名没有值：MISSING_CREDENTIAL；DSH 的凭据服务此刻不在、或读的时候抛了：
   * CREDENTIALS_UNAVAILABLE（同 key 池）。错误里只有账号 id：凭据服务的原话里可能有引用名，不带出去。
   * @param {string} accountId
   */
  resolveToken = async (accountId) => {
    const { provider } = this.#deps
    const missing = () => new ServiceError(FAILURE.MISSING_CREDENTIAL, '取不到这个账号的长期 token', { provider, accountId })
    const record = this.#members().find((account) => account.accountId === accountId)
    if (record === undefined || record.source.kind !== 'runtime-slot' || typeof record.source.tokenRef !== 'string' || record.source.tokenRef === '') throw missing()
    const service = this.#deps.credentialService()
    if (typeof service?.resolve !== 'function') throw new ServiceError(CREDENTIALS_UNAVAILABLE, 'DSH 的凭据服务此刻读不到长期 token', { provider, accountId })
    /** @type {unknown} */
    let value
    try {
      value = (await service.resolve(record.source.tokenRef))?.value
    } catch {
      throw new ServiceError(CREDENTIALS_UNAVAILABLE, 'DSH 的凭据服务此刻读不到长期 token', { provider, accountId })
    }
    if (typeof value !== 'string' || value === '') throw missing()
    return value
  }

  /** @param {string} bindingId @param {RuntimeFailure} f */
  failBeforeOutput = async (bindingId, f) => {
    const binding = this.#binding(bindingId)
    if (binding.committed) throw new Error('已经产出内容之后不允许换号重发（binding ' + bindingId + '）')
    const code = normalizeFailureCode(f?.code)
    // 只有额度一类交给选号引擎（G3）。别的交回原码（3.4 表「交给 DSH」一栏）：归一会把 ACCOUNT_SIGN_IN_REQUIRED 变成 AUTH、STREAM_CLOSED 变成 TRANSPORT。
    if (code !== FAILURE.QUOTA_EXCEEDED) return { action: /** @type {const} */ ('throw'), code: typeof f?.code === 'string' && f.code !== '' ? f.code : 'UNKNOWN' }
    const failed = binding.accountId
    const retry = typeof f.retryAfterMs === 'number' ? { retryAfterMs: f.retryAfterMs } : {}
    // 快照之后停用、移除了的号与没有令牌的 token 账号不当换号目标（当作快照里没有它们）。关着自动切换不换号，不查。
    const skip = this.#deps.autoSwitch() ? await this.unfitTargets(binding.candidates.filter((accountId) => accountId !== failed)) : /** @type {Set<string>} */ (new Set())
    // 当前号在查完之后再读：等的这一会儿别的绑定可能已经换好了当前号。
    const current = this.#currentId()
    // 跟上：当前号已经被别人（别的绑定、人、leader）从出错的这个号换走了，就请选号引擎先看它。
    const decision = this.#deps.selector.onFailureBeforeOutput(bindingId, { code, ...retry }, { ...(current !== null && current !== failed ? { prefer: current } : {}), ...(skip.size > 0 ? { skip } : {}) })
    if (f.scope === 'account') this.#refresh(failed)
    if (decision.action === 'switch' && 'accountId' in decision && typeof decision.accountId === 'string') {
      binding.accountId = decision.accountId
      return { action: /** @type {const} */ ('switch'), code: decision.code, accountId: decision.accountId }
    }
    // 不换号的选号（关着、没有下一个）引擎不给恢复时刻：取它刚记的那条冷却的。
    const recovery = 'earliestRecoveryMs' in decision && typeof decision.earliestRecoveryMs === 'number' ? decision.earliestRecoveryMs : decision.cooldown?.untilMs
    return { action: /** @type {const} */ ('throw'), code: decision.code, ...(typeof recovery === 'number' ? { earliestRecoveryMs: recovery } : {}) }
  }

  /** 出内容之后：额度用尽记冷却，别的什么都不记（G3）；从不换号重发。 @param {string} bindingId @param {RuntimeFailure} f */
  failAfterOutput = async (bindingId, f) => {
    const binding = this.#binding(bindingId)
    if (normalizeFailureCode(f?.code) !== FAILURE.QUOTA_EXCEEDED) return
    const retry = typeof f.retryAfterMs === 'number' ? { retryAfterMs: f.retryAfterMs } : {}
    this.#deps.selector.onFailureAfterOutput(bindingId, { code: FAILURE.QUOTA_EXCEEDED, ...retry })
    if (f.scope === 'account') this.#refresh(binding.accountId)
  }

  /** @param {string} bindingId */
  commit = async (bindingId) => {
    const binding = this.#binding(bindingId)
    binding.committed = true
    this.#deps.selector.commit(bindingId)
    // 出了内容：发消息那条路在这个号上走得通（桥记的登录失效不再成立）。
    this.#deps.served?.(binding.accountId)?.catch((error) => this.#deps.warn?.('forge-subscription: 去掉 claude 账号的登录失效标记时出错', error))
  }

  /** 放掉一个绑定；已经放掉的什么也不做。 @param {string} bindingId */
  release = async (bindingId) => {
    if (!this.#bindings.delete(bindingId)) return
    this.#deps.selector.release(bindingId)
  }

  /** 登录失效：面板红字，不冷却、不换号（OD：登录失效不换号）。 @param {string} accountId @param {string} message */
  reportAuthLost = async (accountId, message) => {
    await this.#deps.reportAuthLost(accountId, message)
  }

  /**
   * 额度事件：转换后交给服务层（3.5）。从不当失败（G6）：不记冷却、不换号、不动当前号；认不出的号、认不出的形状、服务层出错都不抛。
   * @param {string} accountId @param {unknown} info
   */
  reportRateLimit = async (accountId, info) => {
    try {
      const record = this.#members().find((account) => account.accountId === accountId)
      const sink = this.#deps.rateLimit
      if (record === undefined || sink === undefined || info === null || typeof info !== 'object') return
      const auth = this.#authOf(record)
      const raw = /** @type {{ status?: unknown, isUsingOverage?: unknown, resetsAt?: unknown }} */ (info)
      const windows = auth === 'token' ? claudeEventWindows(info) : []
      await sink(accountId, {
        auth,
        rejected: raw.status === 'rejected',
        usingOverage: typeof raw.isUsingOverage === 'boolean' ? raw.isUsingOverage : null,
        ...(raw.isUsingOverage === true ? { overageUntil: overageUntilOf(info) } : {}),
        ...(windows.length > 0 ? { windows } : {}),
      })
    } catch (error) {
      this.#deps.warn?.('forge-subscription: 收额度事件出错', error)
    }
  }

  /** @param {(change: CurrentChange) => void} listener */
  onCurrentChanged = (listener) => {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }
}
