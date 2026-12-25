// @ts-check
// host/auto-switch：key 池的全局切号，最小形态（02 §4.2、§4.6 第 3 步；kimi-key-route-plan 4.1）。包在一个 KeyPool（CredentialKeyPool）外面，自己也是 KeyPool。
//
// 只做一件事：池的当前 key 明确额度用尽、这家开着自动切换时，把池的当前 key 换到下一把（改置顶、记一条 { by: 'auto', reason: 'quota-exhausted' }）。
// 所有会话的下一步一起落到新的当前 key 上，这就是「全局切号」。别的一概不碰（主人 2026-12-05：「换号一直都是明确额度错误」「自动切换默认是关，但是可以打开」）：
//   - 限速、上游忙、key 被拒、服务端错误、连接断了：当前 key 不动（这一次也不换 key，那由里面的 KeyPool 定）。
//   - 这家关着自动切换：额度用尽照样记冷却（里面的 KeyPool 交给选号引擎记），当前 key 不动，这一次不换、不重发，原来的失败照交。
//     02 §4.2 那一行另说「只发事件」：额度事件（02 §2.3）这一轮不做，没有事件可发。
//   - 出错的那把已经不是当前 key（别的会话先换过了，或人、leader 刚设了别的）：不动。
//   - 没有可换的 key：不动，原来的失败照交。
// 先比较再写：在 accounts.update(fn) 里，fn 先看当前 key 还是不是出错的那把，是才换。json-store 的 update 在内存里的最新值上同步算（store/json-store.js），
// 所以同一个进程里十个会话同时撞上同一把用尽的 key，也只换一次、只记一条。几个进程共用一个状态目录时的锁（02 §3.1）这一轮不做。
// 换到哪一把：出内容前用选号引擎给这一次的下一把；出内容后引擎不换，另算一次（照选号的排序，绕开冷却中的）。
import { FAILURE, cooldownBlocks, currentOfPool, pickAccounts } from '../core/selection.js'
import { poolOf } from '../core/ids.js'
import { pinAccount } from '../store/state.js'
import { keyFailureKind } from './key-pool.js'

/** @import { KeyPool, KeyFailure } from '../types/state.js' */
/** @import { AccountsFile } from '../store/state.js' */
/** @import { Candidate, CooldownEntry } from '../core/selection.js' */

/** 切号记录里自动切号的原因。 */
export const AUTO_SWITCH_REASON = 'quota-exhausted'

/**
 * @typedef {{
 *   inner: KeyPool,
 *   provider: string,
 *   pool: string,
 *   enabled: () => boolean,
 *   accounts: { get: () => AccountsFile, update: (fn: (file: AccountsFile) => AccountsFile) => Promise<AccountsFile> },
 *   candidates: () => Candidate[],
 *   cooldowns: () => CooldownEntry[],
 *   allowlist: () => Record<string, string[]>,
 *   limits: () => Record<string, { models?: string[] }>,
 *   now: () => number,
 *   onSwitched?: (provider: string) => void,
 *   onWriteError?: (error: unknown) => void,
 * }} AutoSwitchDeps
 *   enabled：这家的自动切换开关（store/state 的 autoSwitch(provider)，没设过是关）；accounts：账号登记那一份 json-store（改置顶、写切号记录都在它的 update 里）；
 *   candidates、cooldowns、allowlist、limits：出内容后另算下一把用（同选号的输入）；onSwitched：换了当前 key 之后（插件入口据此让 DSH 重新列模型）；
 *   onWriteError：切号写盘失败（内存里已经换了，下一次写会带上）。
 */

/** @implements {KeyPool} */
export class AutoSwitch {
  /** @type {AutoSwitchDeps} */
  #deps
  /** 在途的绑定此刻用的是哪一把、跑的是哪个模型。 @type {Map<string, { accountId: string, model: string }>} */
  #bindings = new Map()

  /** @param {AutoSwitchDeps} deps */
  constructor(deps) {
    this.#deps = deps
  }

  /**
   * 先比较再写：池的当前 key 还是 failed，才把 next 设为当前。返回换没换。
   * @param {string} failed @param {string} next
   */
  async #moveCurrent(failed, next) {
    const { provider, pool } = this.#deps
    let switched = false
    const write = this.#deps.accounts.update((file) => {
      if (currentOfPool(file.accounts, provider, pool)?.accountId !== failed) return file
      const target = file.accounts.find((account) => account.provider === provider && account.accountId === next && account.enabled !== false && poolOf(account) === pool)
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
    if (switched) this.#deps.onSwitched?.(provider)
    return switched
  }

  /**
   * 出内容之后另算的下一把：照选号的排序（core/selection 的 pickAccounts），绕开出错的那把、停用的、allowlist 外的、新鲜读数显示用尽的、冷却中的。
   * @param {string} model @param {string} failed
   */
  #nextAfterOutput(model, failed) {
    const { provider, pool } = this.#deps
    const at = this.#deps.now()
    const cooling = this.#deps.cooldowns()
    const candidates = this.#deps.candidates().filter((candidate) => candidate.pool === pool && candidate.accountId !== failed)
    const { ordered } = pickAccounts({ candidates, model, allowlist: this.#deps.allowlist(), limits: this.#deps.limits() })
    return ordered.find((candidate) => !cooling.some((entry) => cooldownBlocks(entry, provider, candidate.accountId, model, at)))?.accountId ?? null
  }

  /** @param {KeyFailure} f */
  #quota(f) {
    return keyFailureKind(f, this.#deps.provider).kind === 'quota'
  }

  accounts = () => this.#deps.inner.accounts()

  /** @param {string[]} models */
  usableModels = (models) => this.#deps.inner.usableModels(models)

  /** @param {{ model: string, purpose?: string, sessionId?: string }} req */
  acquire = async (req) => {
    const begun = await this.#deps.inner.acquire(req)
    this.#bindings.set(begun.bindingId, { accountId: begun.accountId, model: req.model })
    return begun
  }

  /** @param {string} accountId */
  resolveKey = (accountId) => this.#deps.inner.resolveKey(accountId)

  /** @param {string} bindingId @param {KeyFailure} f */
  failBeforeOutput = async (bindingId, f) => {
    const binding = this.#bindings.get(bindingId)
    const decision = await this.#deps.inner.failBeforeOutput(bindingId, f)
    if (decision.action === 'switch' && binding !== undefined) {
      const failed = binding.accountId
      binding.accountId = decision.accountId
      if (decision.code === FAILURE.QUOTA_EXCEEDED && this.#quota(f) && this.#deps.enabled()) await this.#moveCurrent(failed, decision.accountId)
    }
    return decision
  }

  /** @param {string} bindingId @param {KeyFailure} f */
  failAfterOutput = async (bindingId, f) => {
    const binding = this.#bindings.get(bindingId)
    await this.#deps.inner.failAfterOutput(bindingId, f)
    if (binding === undefined || !this.#quota(f) || !this.#deps.enabled()) return
    const next = this.#nextAfterOutput(binding.model, binding.accountId)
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
}
