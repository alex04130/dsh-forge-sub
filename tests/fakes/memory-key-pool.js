// @ts-check
// 共用的假 key 池（types/state.d.ts 的 KeyPool）：全在内存里，和 host/key-pool.js 的 CredentialKeyPool 跑同一组契约（tests/contracts/key-pool.contract.js）。
// 规则照真的那一份写，只是没有读数、allowlist、分数：顺序是「当前 → 登记的先后」，冷却挡住整把 key、记下原因。
//   每个请求都从当前 key 起步：没有当前 key（没设，或设的那把停用了）→ POOL_EXHAUSTED（reason NO_CURRENT_ACCOUNT）；当前 key 因被拒、取不到在冷却，
//   或关着自动切换而它在冷却 → POOL_EXHAUSTED；开着、当前 key 只因额度在冷却 → 落到下一把没在冷却的（跳过的只能是额度冷却的：下一把因被拒、
//   取不到在冷却就 POOL_EXHAUSTED，reason NEXT_KEY_BLOCKED）。POOL_EXHAUSTED 的 details 带 excluded、cooling、
//   earliestRecoveryMs（有冷却时），同真的。
//   额度用尽：冷却（retryAfterMs，没给就 5 分钟）；开着自动切换就换下一把没试过、没在冷却的，没有就失败并带回最早的恢复时刻；关着就照实失败。
//   key 被拒、取不到：冷却一小时，照实失败。别的：不冷却、不换，照实失败。
// 失败归类用和真的同一份 keyFailureKind（纯函数）。另有几个只给测试用的控制方法（setKey、removeKey、setCurrent、cooldownOf、authLost）。
import { ServiceError, ERROR_CODES } from '../../core/errors.js'
import { AUTH_COOLDOWN_MS, DEFAULT_QUOTA_COOLDOWN_MS, EXCLUSION, FAILURE, NEXT_KEY_BLOCKED, NO_CURRENT_ACCOUNT, ROTATION } from '../../core/selection.js'
import { CREDENTIAL_FAILURES, keyFailureKind } from '../../host/key-pool.js'

/** @import { KeyPool, KeyFailure } from '../../types/state.js' */

/** @typedef {{ accountId: string, label: string, key: string | null, enabled: boolean }} MemoryKey */

/** @implements {KeyPool} */
export class MemoryKeyPool {
  /** @type {MemoryKey[]} */
  #keys
  /** @type {string | null} */
  #current
  /** 账号 → 冷却到的时刻与原因（一把只留最新的一条）。 @type {Map<string, { untilMs: number, reason: string }>} */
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

  /** 这一把还没到点的冷却（没有是 null）。 @param {string} accountId */
  #coolingEntry(accountId) {
    const entry = this.#cooldowns.get(accountId)
    return entry !== undefined && entry.untilMs > this.#now() ? entry : null
  }

  /** @param {string} accountId */
  #cooling(accountId) {
    return this.#coolingEntry(accountId) !== null
  }

  /** @param {string} accountId @param {number} ms @param {string} reason */
  #cool(accountId, ms, reason) {
    this.#cooldowns.set(accountId, { untilMs: this.#now() + ms, reason })
  }

  /** 这些账号里冷却最早到点的时刻（都没在冷却是 undefined）。 @param {Iterable<string>} accountIds */
  #earliest(accountIds) {
    const times = [...accountIds].map((accountId) => this.#coolingEntry(accountId)?.untilMs).filter((time) => time !== undefined)
    return times.length === 0 ? undefined : Math.min(...times)
  }

  /**
   * 选不出 key：同真的那样带 excluded（候选里被排除的与原因）、cooling（池里冷却中的 key 与原因，登记的先后）、earliestRecoveryMs；
   * 只按当前 key 选的（没有当前 key、关着自动切换、当前 key 因被拒或取不到在冷却）同真的那样带 rotation: 'none'。
   * @param {string} message @param {Array<{ accountId: string, reason: string }>} excluded @param {string[]} candidates
   * @param {{ reason?: string, onlyCurrent?: boolean }} [extra]
   */
  #exhausted(message, excluded, candidates, extra = {}) {
    const cooling = this.#keys.flatMap((entry) => {
      const cooled = this.#coolingEntry(entry.accountId)
      return cooled === null ? [] : [{ accountId: entry.accountId, reason: cooled.reason }]
    })
    const earliestRecoveryMs = this.#earliest(candidates)
    return new ServiceError(ERROR_CODES.POOL_EXHAUSTED, message, {
      ...(extra.onlyCurrent === true ? { rotation: ROTATION.none } : {}),
      ...(extra.reason === undefined ? {} : { reason: extra.reason }), excluded, ...(earliestRecoveryMs === undefined ? {} : { earliestRecoveryMs }), cooling,
    })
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
    const current = this.#keys.find((entry) => entry.enabled && entry.accountId === this.#current)
    if (current === undefined) throw this.#exhausted('还没有设为当前的 key', [], [], { reason: NO_CURRENT_ACCOUNT, onlyCurrent: true })
    const held = this.#coolingEntry(current.accountId)
    // 关着自动切换、或当前 key 因被拒、取不到在冷却：只看当前 key。
    if (held !== null && (!this.#autoSwitch() || CREDENTIAL_FAILURES.includes(held.reason))) {
      throw this.#exhausted('当前 key 此刻不能用', [{ accountId: current.accountId, reason: EXCLUSION.coolingDown }], [current.accountId], { onlyCurrent: true })
    }
    // 开着、当前 key 只因额度在冷却：顺着排序跳过额度冷却的，第一把不在额度冷却里的若因被拒、取不到在冷却，就照实失败，不跳过它（同真的）。
    for (const entry of this.#ordered()) {
      const cooled = this.#coolingEntry(entry.accountId)
      if (cooled === null) break
      if (CREDENTIAL_FAILURES.includes(cooled.reason)) {
        throw this.#exhausted('排在下一把的 key 被拒或取不到', [{ accountId: entry.accountId, reason: EXCLUSION.coolingDown }], [entry.accountId], { reason: NEXT_KEY_BLOCKED })
      }
    }
    const usable = this.#ordered().filter((entry) => !this.#cooling(entry.accountId))
    if (usable.length === 0) {
      const disabled = this.#keys.filter((entry) => !entry.enabled).map((entry) => ({ accountId: entry.accountId, reason: EXCLUSION.disabled }))
      const cooled = this.#ordered().map((entry) => entry.accountId)
      throw this.#exhausted('没有可用的 key', [...disabled, ...cooled.map((accountId) => ({ accountId, reason: EXCLUSION.coolingDown }))], cooled)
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
    if (kind === 'credential') this.#cool(binding.accountId, AUTH_COOLDOWN_MS, reason)
    if (kind !== 'quota') return { action: /** @type {const} */ ('throw'), code: reason }
    this.#cool(binding.accountId, typeof f.retryAfterMs === 'number' && f.retryAfterMs > 0 ? f.retryAfterMs : DEFAULT_QUOTA_COOLDOWN_MS, reason)
    if (!this.#autoSwitch()) return { action: /** @type {const} */ ('throw'), code: reason }
    const next = this.#ordered().find((entry) => !binding.tried.has(entry.accountId) && !this.#cooling(entry.accountId))
    if (next === undefined) {
      const earliestRecoveryMs = this.#earliest(binding.tried)
      return { action: /** @type {const} */ ('throw'), code: reason, ...(earliestRecoveryMs === undefined ? {} : { earliestRecoveryMs }) }
    }
    binding.accountId = next.accountId
    binding.tried.add(next.accountId)
    return { action: /** @type {const} */ ('switch'), code: reason, accountId: next.accountId }
  }

  /** @param {string} bindingId @param {KeyFailure} f */
  failAfterOutput = async (bindingId, f) => {
    const binding = this.#binding(bindingId)
    const { kind, reason } = keyFailureKind(f, 'memory')
    if (kind === 'quota') this.#cool(binding.accountId, typeof f.retryAfterMs === 'number' && f.retryAfterMs > 0 ? f.retryAfterMs : DEFAULT_QUOTA_COOLDOWN_MS, reason)
    if (kind === 'credential') this.#cool(binding.accountId, AUTH_COOLDOWN_MS, reason)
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
    return this.#coolingEntry(accountId)?.untilMs ?? null
  }

  /** reportAuthLost 记下的。 */
  authLost() {
    return Object.fromEntries(this.#authLost)
  }
}
