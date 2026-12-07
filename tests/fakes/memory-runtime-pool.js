// @ts-check
// 共用的假号池（types/runtime-pool.d.ts 的 RuntimePool）：全在内存里，和 host/runtime-pool.js 加 host/runtime-switch.js 的真号池跑同一组契约
// （tests/contracts/runtime-pool.contract.js）。规则照方案 3.4，只是没有读数、allowlist、分数：顺序是「当前 → 登记的先后」。
//   每个请求都从当前号起步：没有当前号（没设，或设的那个停用了）→ POOL_EXHAUSTED（reason NO_CURRENT_ACCOUNT），开关两种情形一样。
//   当前号能用就用它；因额度不能用（整号冷却，或这个模型冷却）时，开关关 → POOL_EXHAUSTED；开 → 落到下一个对这个模型不在冷却的号。
//   只有额度用尽记冷却（retryAfterMs，没给就 5 分钟）：scope 'account' 挡整号，'model' 与 null 只挡这个模型（G7）。
//   出内容之前额度用尽：开着且有下一个号 → switch；整号用尽时还把当前号改过去（比较后再写，一条 by 'auto' 的变化）；关着 → 照实失败。
//   出内容之后额度用尽：记冷却，开着且整号用尽时改当前号；不换号重发。
//   别的失败（限流、上游忙、登录失效、服务端、断流、拒答、上下文超长、认不出的）：不冷却、不换号、不动当前号（主人 2026-12-05）。
// 失败归类用选号引擎同一份 normalizeFailureCode（纯函数）。另有几个只给测试用的控制方法（setToken、setCurrent、setEnabled、cooldownOf、
// authLost、rateLimits）。
import { ServiceError, ERROR_CODES } from '../../core/errors.js'
import { DEFAULT_QUOTA_COOLDOWN_MS, EXCLUSION, FAILURE, NO_CURRENT_ACCOUNT, ROTATION, normalizeFailureCode } from '../../core/selection.js'

/** @import { RuntimePool, RuntimeFailure, CurrentChange } from '../../types/runtime-pool.js' */

/** @typedef {{ accountId: string, label: string, auth: 'login' | 'token', token: string | null, enabled: boolean }} MemoryAccount */
/** @typedef {{ accountId: string, model: string, tried: Set<string>, committed: boolean }} MemoryBinding */

/** 冷却表的键：整号是账号 id，分模型是「账号 id + 模型」。 @param {string} accountId @param {string | null} model */
const cooldownKey = (accountId, model) => (model === null ? accountId : accountId + '\u0000' + model)

/** @implements {RuntimePool} */
export class MemoryRuntimePool {
  /** @type {MemoryAccount[]} */
  #accounts
  /** @type {string | null} */
  #current
  /** @type {Map<string, { untilMs: number, reason: string }>} */
  #cooldowns = new Map()
  /** @type {Map<string, MemoryBinding>} */
  #bindings = new Map()
  #seq = 0
  /** @type {() => number} */
  #now
  /** @type {() => boolean} */
  #autoSwitch
  #provider
  /** @type {Set<(change: CurrentChange) => void>} */
  #listeners = new Set()
  /** @type {Map<string, string>} */
  #authLost = new Map()
  /** @type {Array<{ accountId: string, info: unknown }>} */
  #rateLimits = []

  /**
   * @param {{
   *   accounts: Array<{ accountId: string, label?: string, auth?: 'login' | 'token', token?: string | null, enabled?: boolean }>,
   *   current?: string | null, autoSwitch?: () => boolean, now?: () => number, provider?: string,
   * }} options
   */
  constructor(options) {
    this.#accounts = options.accounts.map((entry) => ({
      accountId: entry.accountId, label: entry.label ?? entry.accountId, auth: entry.auth ?? 'login', token: entry.token ?? null, enabled: entry.enabled ?? true,
    }))
    this.#current = options.current ?? null
    this.#autoSwitch = options.autoSwitch ?? (() => false)
    this.#now = options.now ?? Date.now
    this.#provider = options.provider ?? 'claude'
  }

  /** 设为当前、而且启用着的号（没有是 null）。 */
  #currentId() {
    const current = this.#accounts.find((entry) => entry.enabled && entry.accountId === this.#current)
    return current?.accountId ?? null
  }

  /** 挡住这个号用这个模型的冷却（整号的先看；没有是 null）。 @param {string} accountId @param {string} model */
  #blocking(accountId, model) {
    for (const key of [cooldownKey(accountId, null), cooldownKey(accountId, model)]) {
      const entry = this.#cooldowns.get(key)
      if (entry !== undefined && entry.untilMs > this.#now()) return entry
    }
    return null
  }

  /** 当前在前，其余照登记的先后；只要启用的。 */
  #ordered() {
    const enabled = this.#accounts.filter((entry) => entry.enabled)
    const current = this.#currentId()
    return [...enabled.filter((entry) => entry.accountId === current), ...enabled.filter((entry) => entry.accountId !== current)]
  }

  /** 池里冷却中的号与原因（整号的与分模型的都算，一个号只列一次，登记的先后）。 */
  #coolingList() {
    return this.#accounts.flatMap((entry) => {
      const prefix = cooldownKey(entry.accountId, '')
      for (const [key, cooled] of this.#cooldowns) {
        if (cooled.untilMs > this.#now() && (key === entry.accountId || key.startsWith(prefix))) return [{ accountId: entry.accountId, reason: cooled.reason }]
      }
      return []
    })
  }

  /** 这些号对这个模型的冷却最早到点的时刻（都没在冷却是 undefined）。 @param {Iterable<string>} accountIds @param {string} model */
  #earliest(accountIds, model) {
    const times = [...accountIds].map((accountId) => this.#blocking(accountId, model)?.untilMs).filter((time) => time !== undefined)
    return times.length === 0 ? undefined : Math.min(...times)
  }

  /**
   * @param {string} message @param {Array<{ accountId: string, reason: string }>} excluded @param {string[]} candidates @param {string} model
   * @param {{ reason?: string, onlyCurrent?: boolean }} [extra]
   */
  #exhausted(message, excluded, candidates, model, extra = {}) {
    const earliestRecoveryMs = this.#earliest(candidates, model)
    return new ServiceError(ERROR_CODES.POOL_EXHAUSTED, message, {
      ...(extra.onlyCurrent === true ? { rotation: ROTATION.none } : {}),
      ...(extra.reason === undefined ? {} : { reason: extra.reason }),
      excluded, ...(earliestRecoveryMs === undefined ? {} : { earliestRecoveryMs }), cooling: this.#coolingList(),
    })
  }

  /** @param {string} bindingId */
  #binding(bindingId) {
    const binding = this.#bindings.get(bindingId)
    if (binding === undefined) throw new Error('没有这个绑定：' + bindingId)
    return binding
  }

  /** @param {string} accountId */
  #account(accountId) {
    const account = this.#accounts.find((entry) => entry.accountId === accountId)
    if (account === undefined) throw new ServiceError(ERROR_CODES.UNKNOWN_ACCOUNT, '没有这个账号', { accountId })
    return account
  }

  /** 写当前号并通知（同真的 notifyAccounts：变了才回调）。 @param {string | null} to @param {CurrentChange['by']} by */
  #setCurrent(to, by) {
    const from = this.#currentId()
    this.#current = to
    const now = this.#currentId()
    if (now === from) return
    for (const listener of [...this.#listeners]) listener({ provider: this.#provider, from, to: now, by })
  }

  /** 额度失败：记冷却，回 scope（null 当成分模型，G7）。 @param {MemoryBinding} binding @param {RuntimeFailure} f */
  #coolQuota(binding, f) {
    const scope = f.scope === 'account' ? 'account' : 'model'
    const ms = typeof f.retryAfterMs === 'number' && f.retryAfterMs > 0 ? f.retryAfterMs : DEFAULT_QUOTA_COOLDOWN_MS
    this.#cooldowns.set(cooldownKey(binding.accountId, scope === 'account' ? null : binding.model), { untilMs: this.#now() + ms, reason: FAILURE.QUOTA_EXCEEDED })
    return scope
  }

  /**
   * 整号用尽后把当前号改到下一个能用的号。比较后再写：当前号还是失败的那个才改，几个绑定同时撞上只改一次、只回调一次
   * （这里只靠这一处比较，不靠 #setCurrent 的「变了才回调」，契约才咬得住它）。
   * @param {string} failed @param {string} to
   */
  #moveCurrent(failed, to) {
    if (this.#currentId() !== failed) return
    this.#current = to
    for (const listener of [...this.#listeners]) listener({ provider: this.#provider, from: failed, to, by: 'auto' })
  }

  accounts = async () => this.#accounts.map((entry) => ({
    accountId: entry.accountId, label: entry.label, enabled: entry.enabled, current: entry.accountId === this.#currentId(), auth: entry.auth,
  }))

  current = async () => this.#currentId()

  /** @param {string[]} models */
  usableModels = async (models) => (this.#accounts.some((entry) => entry.enabled) ? [...models] : [])

  /** @param {{ model: string, purpose?: string }} req */
  acquire = async (req) => {
    const current = this.#currentId()
    if (current === null) throw this.#exhausted('还没有设为当前的账号', [], [], req.model, { reason: NO_CURRENT_ACCOUNT, onlyCurrent: true })
    /** @type {string | undefined} */
    let chosen = current
    if (this.#blocking(current, req.model) !== null) {
      if (!this.#autoSwitch()) throw this.#exhausted('当前账号此刻不能用', [{ accountId: current, reason: EXCLUSION.coolingDown }], [current], req.model, { onlyCurrent: true })
      chosen = this.#ordered().find((entry) => this.#blocking(entry.accountId, req.model) === null)?.accountId
      if (chosen === undefined) {
        const cooled = this.#ordered().map((entry) => entry.accountId)
        const disabled = this.#accounts.filter((entry) => !entry.enabled).map((entry) => ({ accountId: entry.accountId, reason: EXCLUSION.disabled }))
        throw this.#exhausted('没有可用的账号', [...disabled, ...cooled.map((accountId) => ({ accountId, reason: EXCLUSION.coolingDown }))], cooled, req.model)
      }
    }
    this.#seq += 1
    const bindingId = 'r-' + this.#seq
    this.#bindings.set(bindingId, { accountId: chosen, model: req.model, tried: new Set([chosen]), committed: false })
    return { bindingId, accountId: chosen }
  }

  /** @param {string} accountId */
  launch = async (accountId) => {
    const account = this.#account(accountId)
    return { configDir: '/nonexistent/claude-slots/' + account.accountId, auth: account.auth }
  }

  /** @param {string} accountId */
  resolveToken = async (accountId) => {
    const token = this.#accounts.find((entry) => entry.accountId === accountId)?.token
    if (typeof token !== 'string' || token === '') throw new ServiceError(FAILURE.MISSING_CREDENTIAL, '取不到这个账号的长期 token', { accountId })
    return token
  }

  /** @param {string} bindingId @param {RuntimeFailure} f */
  failBeforeOutput = async (bindingId, f) => {
    const binding = this.#binding(bindingId)
    if (binding.committed) throw new Error('已经产出内容之后不允许换号重发（binding ' + bindingId + '）')
    const code = normalizeFailureCode(f.code)
    // 不是额度的交回原码（同真号池；3.4 表「交给 DSH」一栏）。
    if (code !== FAILURE.QUOTA_EXCEEDED) return { action: /** @type {const} */ ('throw'), code: typeof f.code === 'string' && f.code !== '' ? f.code : 'UNKNOWN' }
    const failed = binding.accountId
    const scope = this.#coolQuota(binding, f)
    const next = this.#autoSwitch() ? this.#ordered().find((entry) => !binding.tried.has(entry.accountId) && this.#blocking(entry.accountId, binding.model) === null) : undefined
    if (next === undefined) {
      const earliestRecoveryMs = this.#earliest(binding.tried, binding.model)
      return { action: /** @type {const} */ ('throw'), code, ...(earliestRecoveryMs === undefined ? {} : { earliestRecoveryMs }) }
    }
    binding.accountId = next.accountId
    binding.tried.add(next.accountId)
    if (scope === 'account') this.#moveCurrent(failed, next.accountId)
    return { action: /** @type {const} */ ('switch'), code, accountId: next.accountId }
  }

  /** @param {string} bindingId @param {RuntimeFailure} f */
  failAfterOutput = async (bindingId, f) => {
    const binding = this.#binding(bindingId)
    if (normalizeFailureCode(f.code) !== FAILURE.QUOTA_EXCEEDED) return
    const scope = this.#coolQuota(binding, f)
    if (scope !== 'account' || !this.#autoSwitch()) return
    const next = this.#ordered().find((entry) => entry.accountId !== binding.accountId && this.#blocking(entry.accountId, binding.model) === null)
    if (next !== undefined) this.#moveCurrent(binding.accountId, next.accountId)
  }

  /** @param {string} bindingId */
  commit = async (bindingId) => { this.#binding(bindingId).committed = true }

  /** @param {string} bindingId */
  release = async (bindingId) => { this.#bindings.delete(bindingId) }

  /** @param {string} accountId @param {string} message */
  reportAuthLost = async (accountId, message) => { this.#authLost.set(accountId, message) }

  /** @param {string} accountId @param {unknown} info */
  reportRateLimit = async (accountId, info) => { this.#rateLimits.push({ accountId, info }) }

  /** @param {(change: CurrentChange) => void} listener */
  onCurrentChanged = (listener) => {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  // ── 只给测试用的控制 ──

  /** 换掉一个账号的长期 token（null 是删掉值）。 @param {string} accountId @param {string | null} token */
  setToken(accountId, token) {
    this.#account(accountId).token = token
  }

  /** 面板、Leader 那样设为当前（变了就通知）。 @param {string | null} accountId @param {CurrentChange['by']} [by] */
  setCurrent(accountId, by = 'panel') {
    this.#setCurrent(accountId, by)
  }

  /** 启停一个账号（停用了当前号就通知，to 为 null、by 为 null）。 @param {string} accountId @param {boolean} enabled */
  setEnabled(accountId, enabled) {
    const before = this.#currentId()
    this.#account(accountId).enabled = enabled
    const after = this.#currentId()
    if (after !== before) for (const listener of [...this.#listeners]) listener({ provider: this.#provider, from: before, to: after, by: null })
  }

  /** 这个号（给了模型就是这个模型）冷却到什么时候（没在冷却是 null）。 @param {string} accountId @param {string} [model] */
  cooldownOf(accountId, model) {
    return (model === undefined ? this.#cooldowns.get(accountId) : this.#blocking(accountId, model))?.untilMs ?? null
  }

  /** reportAuthLost 记下的。 */
  authLost() {
    return Object.fromEntries(this.#authLost)
  }

  /** reportRateLimit 收到的，先后照收到的。 */
  rateLimits() {
    return [...this.#rateLimits]
  }
}
