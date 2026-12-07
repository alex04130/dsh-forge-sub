// @ts-check
// 桥的失败（claude-bridge 方案 3.4、4.1；MB §5.1）：中立的一半。各家驱动自己的失败表（例如 bridge/drivers/claude-failures.js）把原生信号
// 认成 DSH 失败码，交出 NativeEvent 的 failure {code, message, scope, retryAfterMs}，message 可以带上游原文、给 DSH 看；
// 交给号池之前由这里换成 RuntimeFailure（types/runtime-pool.d.ts）：
//   - 换号只有一种理由：明确的额度用尽（主人 2026-12-05：「换号一直都是明确额度错误」）。号池只认 ACCOUNT_QUOTA 是额度；
//     限流、上游忙、登录失效、服务端错误、断流、拒答、上下文超长、认不出的，交出去的码与范围都读不成额度：
//     码只取下面这张表里的，表外的一律 UNKNOWN（选号引擎的 normalizeFailureCode 会把 QUOTA、USAGE_LIMIT_EXCEEDED、AUTH 一类别名
//     读成额度或登录失效、记冷却）；scope 只有额度才有，别的一律 null。
//   - message 从不带上游原文：引擎在码为空时会按字样重新归类（core/selection.js 的 normalizeFailureCode），原文里有 quota、usage limit
//     就会被读成额度。这里的 message 是每个码一句写死的话。原文另由驱动带给 DSH 的错误。
//   - 没有 scope 的额度失败按分模型交（G7：认不出整号还是分模型的，宁少换不多换）。
// 另有两样中立的东西：BridgeError（交给 DSH 的错误，自有的 code 与 failure 一致，同 providers/responses/errors.js 的约定），
// 与 3.4「选号」那一行没有当前号时交给 DSH 的 MISSING_CREDENTIAL。
// 本文件不发网络、不读配置、不写日志。

/** @import { RuntimeFailure } from '../types/runtime-pool.js' */

/** 桥交给 DSH 的失败码（MB §5.1、方案 3.4 的「交给 DSH」一列）。 */
export const DSH_CODES = Object.freeze({
  ACCOUNT_QUOTA: 'ACCOUNT_QUOTA',
  ACCOUNT_SIGN_IN_REQUIRED: 'ACCOUNT_SIGN_IN_REQUIRED',
  MISSING_CREDENTIAL: 'MISSING_CREDENTIAL',
  RATE_LIMIT: 'RATE_LIMIT',
  SERVER: 'SERVER',
  TRANSPORT: 'TRANSPORT',
  TIMEOUT: 'TIMEOUT',
  STREAM_CLOSED: 'STREAM_CLOSED',
  EMPTY_RESPONSE: 'EMPTY_RESPONSE',
  CONTENT_REFUSED: 'CONTENT_REFUSED',
  CONTEXT_WINDOW_EXCEEDED: 'CONTEXT_WINDOW_EXCEEDED',
  UNSUPPORTED_OPTION: 'UNSUPPORTED_OPTION',
  UNSUPPORTED_CONTENT: 'UNSUPPORTED_CONTENT',
  UNKNOWN: 'UNKNOWN',
})

/**
 * 交给号池的码与各自写死的一句话。只有 ACCOUNT_QUOTA 是额度；其余都不冷却、不换号（号池照实失败）。
 * 话里不出现 quota、usage limit、rate limit、unauthorized 一类字样：即使码丢了，按字样也归不到额度或登录失效。
 * @type {Readonly<Record<string, string>>}
 */
const POOL_MESSAGES = Object.freeze({
  ACCOUNT_QUOTA: '额度用尽',
  ACCOUNT_SIGN_IN_REQUIRED: '登录失效，要重新登录（不冷却、不换号）',
  RATE_LIMIT: '上游限流（不是额度；不冷却、不换号）',
  SERVER: '上游或本机忙、服务端错误（不冷却、不换号）',
  TRANSPORT: '连接断了（不冷却、不换号）',
  TIMEOUT: '停滞超时（不冷却、不换号）',
  STREAM_CLOSED: '流没收尾就断了（不冷却、不换号）',
  EMPTY_RESPONSE: '空回答（不冷却、不换号）',
  CONTENT_REFUSED: '拒答（不冷却、不换号）',
  CONTEXT_WINDOW_EXCEEDED: '上下文超长（不冷却、不换号）',
  UNKNOWN: '认不出的失败（不冷却、不换号）',
})

/** 额度用尽挡住的范围的说明（进 message，方便看日志；号池看的是 scope 字段）。 */
const QUOTA_SCOPE_TEXT = Object.freeze({ account: '整号', model: '这个模型' })

/**
 * 驱动交来的失败 → 交给号池的 RuntimeFailure。码不在表里的一律 UNKNOWN；只有 ACCOUNT_QUOTA 带 scope（'account' 以外的都当 'model'，G7），
 * 别的 scope 一律 null；message 是这个码写死的一句，从不带上游原文；retryAfterMs 是正的有限数才带（取整）。
 * @param {{ code?: unknown, scope?: unknown, retryAfterMs?: unknown, message?: unknown }} failure 驱动交来的 NativeEvent failure（message 不看）
 * @returns {RuntimeFailure}
 */
export function toRuntimeFailure(failure) {
  const raw = typeof failure?.code === 'string' ? failure.code : ''
  const code = Object.prototype.hasOwnProperty.call(POOL_MESSAGES, raw) ? raw : DSH_CODES.UNKNOWN
  const after = failure?.retryAfterMs
  const retry = typeof after === 'number' && Number.isFinite(after) && after > 0 ? { retryAfterMs: Math.round(after) } : {}
  if (code === DSH_CODES.ACCOUNT_QUOTA) {
    const scope = failure.scope === 'account' ? 'account' : 'model'
    return { code, message: POOL_MESSAGES[code] + '（' + QUOTA_SCOPE_TEXT[scope] + '）', scope, ...retry }
  }
  return { code, message: POOL_MESSAGES[code], scope: null, ...retry }
}

/**
 * 号池对这次失败该做什么（3.4「号池做什么」一列的中立部分）：'quota' 交 failBeforeOutput / failAfterOutput 记冷却（开着且有下一个号才换）；
 * 'auth-lost' 只 reportAuthLost（面板红字，不冷却、不换号，G3）；'none' 什么都不记、不换。
 * @param {RuntimeFailure} failure toRuntimeFailure 的结果
 * @returns {'quota' | 'auth-lost' | 'none'}
 */
export function poolAction(failure) {
  if (failure.code === DSH_CODES.ACCOUNT_QUOTA) return 'quota'
  if (failure.code === DSH_CODES.ACCOUNT_SIGN_IN_REQUIRED) return 'auth-lost'
  return 'none'
}

/**
 * 桥交给 DSH 的错误。DSH 只信「自有数据属性 code 与 failure 相互一致」的错误，所以两者都在构造时定成不可改的自有属性。
 * message 是给人看的说明（可以带上游原文，绝不带令牌）。
 */
export class BridgeError extends Error {
  /**
   * @param {string} message
   * @param {string} code DSH 失败码（DSH_CODES 之一）
   * @param {{ providerRetryAfterMs?: number, cause?: unknown }} [options]
   */
  constructor(message, code, options = {}) {
    const text = typeof message === 'string' && message !== '' ? message : '请求失败'
    const failureCode = typeof code === 'string' && code !== '' ? code : DSH_CODES.UNKNOWN
    super(text, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'BridgeError'
    /** @type {{ message: string, code: string, providerRetryAfterMs?: number }} */
    const failure = { message: text, code: failureCode }
    const after = options.providerRetryAfterMs
    if (typeof after === 'number' && Number.isFinite(after) && after > 0) failure.providerRetryAfterMs = Math.round(after)
    /** @readonly */
    this.code = failureCode
    /** @readonly */
    this.failure = Object.freeze(failure)
    Object.defineProperty(this, 'code', { value: failureCode, enumerable: true, writable: false, configurable: false })
    Object.defineProperty(this, 'failure', { value: this.failure, enumerable: true, writable: false, configurable: false })
  }
}

/**
 * 3.4「选号」那一行：没有当前号（号池抛 POOL_EXHAUSTED、details.reason 'NO_CURRENT_ACCOUNT'）时交给 DSH 的错误，开关两种情形一样。
 * @param {string} route 路由名，例如 'forge-claude'
 */
export function noCurrentAccountError(route) {
  return new BridgeError(route + ' 还没有设为当前的账号：请在「订阅与余额」里点「设为当前」', DSH_CODES.MISSING_CREDENTIAL)
}
