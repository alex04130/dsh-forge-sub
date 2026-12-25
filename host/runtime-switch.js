// @ts-check
// host/runtime-switch：桥（forge-claude）号池的全局切号（claude-bridge 方案 3.4、4.1）。包在 host/runtime-pool.js 的 SlotRuntimePool 外面，自己也是 RuntimePool，
// 照 host/auto-switch.js（Kimi 的 key 池）的做法。
//
// 只做一件事：当前号整号额度明确用尽（RuntimeFailure 的 scope 'account'：five_hour、seven_day、overage）、这家开着自动切换时，把当前号改到下一个号
// （改置顶、记一条 { by: 'auto', reason: 'quota-exhausted' }），再告诉桥（onCurrentChanged）。所有会话的下一步一起落到新的当前号上。
// 别的一概不碰（主人 2026-12-05：「换号一直都是明确额度错误」「自动切换默认是关，但是可以打开」）：
//   - 分模型的额度用尽（seven_day_opus 一类、没有 rateLimitType 的、billing_error）：当前号不动；这个模型这一次落到下一个号由里面那一层定。
//   - 限流、上游忙、登录失效、服务端错误、断流、拒答、上下文超长、认不出的：当前号不动（里面那一层也不冷却、不换号）。
//   - 关着自动切换：当前号不动，额度冷却照记（里面那一层交给选号引擎），原来的失败照交。
//   - 出错的那个号已经不是当前号（别的绑定先换过了，或人、leader 刚设了别的）：不动。没有可换的号：不动。
// 先比较再写：在 accounts.update(fn) 里，fn 先看当前号还是不是出错的那个，是才换。json-store 的 update 在内存里的最新值上同步算，
// 所以同一个进程里十个绑定同时撞上整号用尽，也只换一次、只记一条。几个进程共用一个状态目录时的锁这一轮不做（同 Kimi）。
// 换到哪个号：出内容前用里面那一层（选号引擎）给这一次的下一个；出内容后引擎不换，另算一次（照选号的排序，绕开冷却中的）。
import { FAILURE, cooldownBlocks, currentOfPool, normalizeFailureCode, pickAccounts } from '../core/selection.js'
import { pinAccount } from '../store/state.js'
import { AUTO_SWITCH_REASON } from './auto-switch.js'

/** @import { RuntimePool, RuntimeFailure } from '../types/runtime-pool.js' */
/** @import { AccountsFile } from '../store/state.js' */
/** @import { Candidate, CooldownEntry } from '../core/selection.js' */
/** @import { SlotRuntimePool } from './runtime-pool.js' */

/**
 * @typedef {{
 *   inner: SlotRuntimePool,
 *   provider: string,
 *   enabled: () => boolean,
 *   accounts: { get: () => AccountsFile, update: (fn: (file: AccountsFile) => AccountsFile) => Promise<AccountsFile> },
 *   candidates: () => Candidate[],
 *   cooldowns: () => CooldownEntry[],
 *   allowlist: () => Record<string, string[]>,
 *   limits: () => Record<string, { models?: string[] }>,
 *   now: () => number,
 *   onSwitched?: (provider: string) => void,
 *   onWriteError?: (error: unknown) => void,
 * }} RuntimeAutoSwitchDeps
 *   enabled：这家的自动切换开关（store/state 的 autoSwitch(provider)，没设过是关）；accounts：账号登记那一份 json-store（改置顶、写切号记录都在它的 update 里）；
 *   candidates、cooldowns、allowlist、limits：出内容后另算下一个号用（同选号的输入）；onSwitched：换了当前号之后（服务层据此 notifyAccounts）；
 *   onWriteError：切号写盘失败（内存里已经换了，下一次写会带上）。
 */

/** 整号明确用尽：额度一类、scope 'account'。 @param {RuntimeFailure} f */
const wholeAccountQuota = (f) => normalizeFailureCode(f?.code) === FAILURE.QUOTA_EXCEEDED && f.scope === 'account'

/** @implements {RuntimePool} */
export class RuntimeAutoSwitch {
  /** @type {RuntimeAutoSwitchDeps} */
  #deps
  /** 在途的绑定此刻用的是哪个号、跑的是哪个模型。 @type {Map<string, { accountId: string, model: string }>} */
  #bindings = new Map()

  /** @param {RuntimeAutoSwitchDeps} deps */
  constructor(deps) {
    this.#deps = deps
  }

  /**
   * 先比较再写：当前号还是 failed，才把 next 设为当前（next 要是这一家启用着的 runtime-slot 账号）。换了就告诉桥与服务层。返回换没换。
   * @param {string} failed @param {string} next
   */
  async #moveCurrent(failed, next) {
    const { provider } = this.#deps
    let switched = false
    const write = this.#deps.accounts.update((file) => {
      if (currentOfPool(file.accounts, provider, null)?.accountId !== failed) return file
      const target = file.accounts.find((account) => account.provider === provider && account.accountId === next && account.enabled !== false && account.source.kind === 'runtime-slot')
      if (target === undefined) return file
      const changed = pinAccount(file, { provider, accountId: next }, { by: 'auto', at: this.#deps.now(), reason: AUTO_SWITCH_REASON })
      switched = changed !== file
      return changed
    })
    // 比较与改内存是同步做完的；写盘失败不拦这一次请求（内存里已经换了，下一次写会带上）。
    try {
      await write
    } catch (error) {
      this.#deps.onWriteError?.(error)
    }
    if (switched) {
      this.#deps.inner.accountsChanged()
      this.#deps.onSwitched?.(provider)
    }
    return switched
  }

  /**
   * 出内容之后另算的下一个号：照选号的排序（core/selection 的 pickAccounts），绕开出错的那个、停用的、allowlist 外的、新鲜读数显示 5 小时窗口用尽的（只认这一种读数，见服务层的 claudeCandidates）、冷却中的、没有令牌的。
   * @param {string} model @param {string} failed
   */
  async #nextAfterOutput(model, failed) {
    const { provider } = this.#deps
    const at = this.#deps.now()
    const cooling = this.#deps.cooldowns()
    const candidates = this.#deps.candidates().filter((candidate) => candidate.accountId !== failed)
    const { ordered } = pickAccounts({ candidates, model, allowlist: this.#deps.allowlist(), limits: this.#deps.limits() })
    const open = ordered.filter((candidate) => !cooling.some((entry) => cooldownBlocks(entry, provider, candidate.accountId, model, at)))
    // 没有令牌的 token 账号不设为当前（同出内容前的换号，见 SlotRuntimePool.unfitTargets）。
    const unfit = await this.#deps.inner.unfitTargets(open.map((candidate) => candidate.accountId))
    return open.find((candidate) => !unfit.has(candidate.accountId))?.accountId ?? null
  }

  /** 账号登记变了（服务层的 notifyAccounts 调）：交给里面那一层比对当前号、回调桥。 */
  accountsChanged() {
    this.#deps.inner.accountsChanged()
  }

  accounts = () => this.#deps.inner.accounts()

  current = () => this.#deps.inner.current()

  /** @param {string[]} models */
  usableModels = (models) => this.#deps.inner.usableModels(models)

  /** @param {{ model: string, purpose?: string, sessionId?: string }} req */
  acquire = async (req) => {
    const begun = await this.#deps.inner.acquire(req)
    this.#bindings.set(begun.bindingId, { accountId: begun.accountId, model: req.model })
    return begun
  }

  /** @param {string} accountId */
  launch = (accountId) => this.#deps.inner.launch(accountId)

  /** @param {string} accountId */
  resolveToken = (accountId) => this.#deps.inner.resolveToken(accountId)

  /** @param {string} bindingId @param {RuntimeFailure} f */
  failBeforeOutput = async (bindingId, f) => {
    const binding = this.#bindings.get(bindingId)
    const decision = await this.#deps.inner.failBeforeOutput(bindingId, f)
    if (decision.action === 'switch' && binding !== undefined) {
      const failed = binding.accountId
      binding.accountId = decision.accountId
      if (wholeAccountQuota(f) && this.#deps.enabled()) await this.#moveCurrent(failed, decision.accountId)
    }
    return decision
  }

  /** @param {string} bindingId @param {RuntimeFailure} f */
  failAfterOutput = async (bindingId, f) => {
    const binding = this.#bindings.get(bindingId)
    await this.#deps.inner.failAfterOutput(bindingId, f)
    if (binding === undefined || !wholeAccountQuota(f) || !this.#deps.enabled()) return
    const next = await this.#nextAfterOutput(binding.model, binding.accountId)
    if (next !== null) await this.#moveCurrent(binding.accountId, next)
  }

  /** @param {string} bindingId */
  commit = (bindingId) => this.#deps.inner.commit(bindingId)

  /** @param {string} bindingId */
  release = async (bindingId) => {
    this.#bindings.delete(bindingId)
    await this.#deps.inner.release(bindingId)
  }

  /** @param {string} accountId @param {string} message */
  reportAuthLost = (accountId, message) => this.#deps.inner.reportAuthLost(accountId, message)

  /** @param {string} accountId @param {unknown} info */
  reportRateLimit = (accountId, info) => this.#deps.inner.reportRateLimit(accountId, info)

  /** @param {(change: import('../types/runtime-pool.js').CurrentChange) => void} listener */
  onCurrentChanged = (listener) => this.#deps.inner.onCurrentChanged(listener)
}
