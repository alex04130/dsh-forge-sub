// @ts-check
// providers/opencode/failures：forge-opencode 认 DSH 的 pi 适配器交来的失败。纯函数（同 providers/kimi/failures.js，读法与取舍的次序也同它）。
//
// 上游的错误正文是 { type: 'error', error: { type, message }, metadata? }。同一个 429 经 pi 的三种协议，文字各是一种写法（对三版真安装核过，tools/dsh-contract）：
//   completions  「429: {里层 error 的 JSON}」；anthropic  「429 {整段 JSON}」；responses  「forge-opencode API error (429): {里层 error 的 JSON}」。
// 状态码、retry-after 先用 DSH 0.3 起交来的 failure.status、failure.providerRetryAfterMs，没有才看文字开头与旁观的 fetch。
//
// 三类（主人 2026-12-05：「换号一直都是明确额度错误」）：
//   - quota：429 而且类型是 GoUsageLimitError，只有这一种让号池换 key。冷却整个号（几个模型共用一份额度），到 retry-after。
//   - key-rejected：401，类型是 AuthError 或正文里读不出类型。
//   - other：别的一切，原文照交给 DSH，不碰号池。含 403（没有 Go 订阅、地区或训练许可没开）、402、BudgetLimitError（工作区自己设的预算）、
//     FreeUsageLimitError、普通限速的 429，以及带着别的类型的 401（那说的不是这把 key 认不得）。
// OpenCode 真实的额度错误没见过，类型名照它自己客户端的源码与测试：认不出就落到 other，不换号。
import { STATUS_HEAD, handedRetryAfter, integerOrNull, parseRetryAfter, pick } from '../kimi/failures.js'

/** @import { InnerFailure, Observed, KimiFailureVerdict } from '../../types/kimi-route.js' */
/** @import { KeyFailure } from '../../types/state.js' */

const QUOTA_TYPE = 'GoUsageLimitError'
const AUTH_TYPE = 'AuthError'
/** pi 的 responses 协议拼的那种开头：「<路由名> API error (429): …」。 */
const RESPONSES_HEAD = /^[\w-]+ API error \((\d{3})\): ([\s\S]*)$/

const KEY_FAILURE_MESSAGE = Object.freeze({ quota: 'OpenCode：明确的额度用尽', keyRejected: 'OpenCode：key 被拒（HTTP 401）' })

/** 失败原文 → 开头的状态码（没有是 null）与余下的文字。 @param {string} message */
function split(message) {
  const plain = STATUS_HEAD.exec(message)
  if (plain !== null) return { status: Number(plain[1]), rest: String(plain[3]) }
  const responses = RESPONSES_HEAD.exec(message)
  if (responses !== null) return { status: Number(responses[1]), rest: String(responses[2]) }
  return { status: null, rest: message }
}

/** 正文里那个错误的类型：整段的先看 error 里面（顶层的 type 总是 'error'），只剩里层的看顶层。 @param {unknown} body */
function errorType(body) {
  const inner = typeof body === 'object' && body !== null ? /** @type {{ error?: unknown }} */ (body).error : undefined
  return typeof inner === 'object' && inner !== null ? pick(inner, 'type') : pick(body, 'type')
}

/**
 * 认一次失败。参数同 classifyKimiFailure。
 * @param {InnerFailure | undefined} failure @param {Observed | null | undefined} observed @param {number} [now]
 * @returns {KimiFailureVerdict}
 */
export function classifyOpencodeFailure(failure, observed, now = Date.now()) {
  const message = typeof failure?.message === 'string' ? failure.message : ''
  const head = split(message)
  /** @type {unknown} */
  let body = null
  try {
    body = JSON.parse(head.rest)
  } catch {
    // 不是 JSON：类型读不出
  }
  const status = integerOrNull(failure?.status) ?? head.status ?? integerOrNull(observed?.status)
  const type = errorType(body)
  const base = { status, inStream: head.status === null, type, code: pick(body, 'code') }
  if (status === 429 && type === QUOTA_TYPE) {
    const retryAfterMs = handedRetryAfter(failure) ?? parseRetryAfter(observed?.retryAfter, now)
    return retryAfterMs === undefined ? { kind: 'quota', ...base } : { kind: 'quota', ...base, retryAfterMs }
  }
  if (status === 401 && (type === null || type === AUTH_TYPE)) return { kind: 'key-rejected', ...base }
  return { kind: 'other', ...base }
}

/** 交给号池的失败：只有额度用尽与 key 被拒才有；message 是本模块自己的话。 @param {KimiFailureVerdict} verdict @returns {KeyFailure | null} */
export function toOpencodeKeyFailure(verdict) {
  if (verdict.kind === 'quota') {
    return { code: 'ACCOUNT_QUOTA', message: KEY_FAILURE_MESSAGE.quota, ...(verdict.retryAfterMs === undefined ? {} : { retryAfterMs: verdict.retryAfterMs }) }
  }
  if (verdict.kind === 'key-rejected') return { code: 'AUTH', message: KEY_FAILURE_MESSAGE.keyRejected }
  return null
}
