// @ts-check
// 共用的假 key 池（types/state.d.ts 的 KeyPool）：全在内存里，和 host/key-pool.js 的 CredentialKeyPool 跑同一组契约（tests/contracts/key-pool.contract.js）。
// 规则照真的那一份写，只是没有读数、allowlist、分数：顺序是「当前 → 登记的先后」，冷却挡住整把 key。
//   额度用尽：冷却（retryAfterMs，没给就 5 分钟）；开着自动切换就换下一把没试过、没在冷却的，没有就失败并带回最早的恢复时刻；关着就照实失败。
//   key 被拒、取不到：冷却一小时，照实失败。别的：不冷却、不换，照实失败。
// 失败归类用和真的同一份 keyFailureKind（纯函数）。另有几个只给测试用的控制方法（setKey、removeKey、setCurrent、cooldownOf、authLost）。
import { ServiceError, ERROR_CODES } from '../../core/errors.js'
import { AUTH_COOLDOWN_MS, DEFAULT_QUOTA_COOLDOWN_MS, FAILURE } from '../../core/selection.js'
import { keyFailureKind } from '../../host/key-pool.js'

/** @import { KeyPool, KeyFailure } from '../../types/state.js' */

/** @typedef {{ accountId: string, label: string, key: string | null, enabled: boolean }} MemoryKey */

/** @implements {KeyPool} */
export class MemoryKeyPool {
  /** @type {MemoryKey[]} */
  #keys
  /** @type {string | null} */
  #current
  /** 账号 → 冷却到的时刻。 @type {Map<string, number>} */
  #cooldowns = new Map()
  /** @type {Map<string, { accountId: string, model: string, tried: Set<string>, committed: boolean }>} */
  #bindings = new Map()
  #seq = 0
  /** @type {() => number} */
  #now
  /** @type {() => boolean} */
  #autoSwitch
  /** @type {Map<string, string>} */
  #authLost = new Map()

  /**
   * @param {{ keys: Array<{ accountId: string, label?: string, key: string, enabled?: boolean }>, current?: string | null, autoSwitch?: () => boolean, now?: () => number }} options
   */
  constructor(options) {
    this.#keys = options.keys.map((entry) => ({ accountId: entry.accountId, label: entry.label ?? entry.accountId, key: entry.key, enabled: entry.enabled ?? true }))
    this.#current = options.current ?? null
    this.#autoSwitch = options.autoSwitch ?? (() => false)
    this.#now = options.now ?? Date.now
  }

  /** @param {string} accountId */
  #cooling(accountId) {
    return (this.#cooldowns.get(accountId) ?? 0) > this.#now()
  }

  /** @param {string} accountId @param {number} ms */
  #cool(accountId, ms) {
    this.#cooldowns.set(accountId, this.#now() + ms)
  }

  /** 当前在前，其余照登记的先后；只要启用的。 */
  #ordered() {
    const enabled = this.#keys.filter((entry) => entry.enabled)
    return [...enabled.filter((entry) => entry.accountId === this.#current), ...enabled.filter((entry) => entry.accountId !== this.#current)]
  }

  /** @param {string} bindingId */
  #binding(bindingId) {
    const binding = this.#bindings.get(bindingId)
    if (binding === undefined) throw new Error('没有这个绑定：' + bindingId)
    return binding
  }

  accounts = async () => this.#keys.map((entry) => ({ accountId: entry.accountId, label: entry.label, enabled: entry.enabled, current: entry.enabled && entry.accountId === this.#current }))

  /** @param {string[]} models */
  usableModels = async (models) => (this.#keys.some((entry) => entry.enabled) ? [...models] : [])

  /** @param {{ model: string, purpose?: string }} req */
  acquire = async (req) => {
    const usable = this.#ordered().filter((entry) => !this.#cooling(entry.accountId))
    if (usable.length === 0) {
      const times = this.#ordered().map((entry) => this.#cooldowns.get(entry.accountId) ?? 0).filter((time) => time > this.#now())
      throw new ServiceError(ERROR_CODES.POOL_EXHAUSTED, '没有可用的 key', { ...(times.length === 0 ? {} : { earliestRecoveryMs: Math.min(...times) }) })
    }
    this.#seq += 1
    const bindingId = 'm-' + this.#seq
    this.#bindings.set(bindingId, { accountId: usable[0].accountId, model: req.model, tried: new Set([usable[0].accountId]), committed: false })
    return { bindingId, accountId: usable[0].accountId }
  }

  /** @param {string} accountId */
  resolveKey = async (accountId) => {
    const key = this.#keys.find((entry) => entry.accountId === accountId)?.key
    if (typeof key !== 'string' || key === '') throw new ServiceError(FAILURE.MISSING_CREDENTIAL, '取不到这把 key', { accountId })
    return key
  }

  /** @param {string} bindingId @param {KeyFailure} f */
  failBeforeOutput = async (bindingId, f) => {
    const binding = this.#binding(bindingId)
    if (binding.committed) throw new Error('已经产出内容之后不允许换 key 重发（binding ' + bindingId + '）')
    const { kind, reason } = keyFailureKind(f, 'memory')
    if (kind === 'credential') this.#cool(binding.accountId, AUTH_COOLDOWN_MS)
    if (kind !== 'quota') return { action: /** @type {const} */ ('throw'), code: reason }
    this.#cool(binding.accountId, typeof f.retryAfterMs === 'number' && f.retryAfterMs > 0 ? f.retryAfterMs : DEFAULT_QUOTA_COOLDOWN_MS)
    if (!this.#autoSwitch()) return { action: /** @type {const} */ ('throw'), code: reason }
    const next = this.#ordered().find((entry) => !binding.tried.has(entry.accountId) && !this.#cooling(entry.accountId))
    if (next === undefined) {
      const times = [...binding.tried].map((accountId) => this.#cooldowns.get(accountId) ?? 0).filter((time) => time > this.#now())
      return { action: /** @type {const} */ ('throw'), code: reason, ...(times.length === 0 ? {} : { earliestRecoveryMs: Math.min(...times) }) }
    }
    binding.accountId = next.accountId
    binding.tried.add(next.accountId)
    return { action: /** @type {const} */ ('switch'), code: reason, accountId: next.accountId }
  }

  /** @param {string} bindingId @param {KeyFailure} f */
  failAfterOutput = async (bindingId, f) => {
    const binding = this.#binding(bindingId)
    const { kind } = keyFailureKind(f, 'memory')
    if (kind === 'quota') this.#cool(binding.accountId, typeof f.retryAfterMs === 'number' && f.retryAfterMs > 0 ? f.retryAfterMs : DEFAULT_QUOTA_COOLDOWN_MS)
    if (kind === 'credential') this.#cool(binding.accountId, AUTH_COOLDOWN_MS)
  }

  /** @param {string} bindingId */
  commit = async (bindingId) => { this.#binding(bindingId).committed = true }

  /** @param {string} bindingId */
  release = async (bindingId) => { this.#bindings.delete(bindingId) }

  /** @param {string} accountId @param {string} message */
  reportAuthLost = async (accountId, message) => { this.#authLost.set(accountId, message) }

  // ── 只给测试用的控制 ──

  /** 换掉一把 key 的值（null 是删掉值）。 @param {string} accountId @param {string | null} key */
  setKey(accountId, key) {
    this.#keys = this.#keys.map((entry) => (entry.accountId === accountId ? { ...entry, key } : entry))
  }

  /** 整把拿掉。 @param {string} accountId */
  removeKey(accountId) {
    this.#keys = this.#keys.filter((entry) => entry.accountId !== accountId)
    if (this.#current === accountId) this.#current = null
  }

  /** @param {string | null} accountId */
  setCurrent(accountId) {
    this.#current = accountId
  }

  /** 这一把冷却到什么时候（没在冷却是 null）。 @param {string} accountId */
  cooldownOf(accountId) {
    return this.#cooling(accountId) ? /** @type {number} */ (this.#cooldowns.get(accountId)) : null
  }

  /** reportAuthLost 记下的。 */
  authLost() {
    return Object.fromEntries(this.#authLost)
  }
}
