// @ts-check
// Claude 的失败表（claude-bridge 方案 3.4、4.1、G6、G7、G21、G22、G39；MB §5.1）：CLI 交来的信号 → DSH 失败码（NativeEvent 的 failure），
// 交给号池之前再由 bridge/failures.js 的 toRuntimeFailure 换成不带原文的 RuntimeFailure。纯函数：不 await、不碰 SDK、不连网、不写日志。
//
// 判错的读法（E1、E4）：失败时 result.subtype 照样是 'success'，看 is_error（不看 subtype）；再看紧挨在 result 前面那条带 error 的 assistant
// （CLI 自己造的，模型是 <synthetic>，前面没有 stream_event）。次序：先看正文，再看类型外的 api_error，再看 assistant.error：
//   1 正文以 ORG_POLICY_LIMIT_PREFIXES 开头（组织策略，assistant.error 也是 'rate_limit'、没有 api_error）→ UNKNOWN 带原文，不算额度（G6）。
//   2 明确的额度用尽（G6）：assistant.error === 'rate_limit'，且 api_error === 'usage_limit_reached' 或正文以 USAGE_LIMIT_ERROR_PREFIXES
//     的 12 句之一开头 → ACCOUNT_QUOTA。整号还是分模型（G7）取同一条错误的 api_error_params.rate_limit_info.rateLimitType：
//     five_hour、seven_day、overage 是整号；seven_day_opus、seven_day_sonnet、seven_day_overage_included 与没有 rateLimitType 的
//     （seat tier）是分模型。retryAfterMs 取同一条的 resetsAt（epoch 秒）到此刻；没有就不给（号池用引擎缺省的 5 分钟）。
//   3 assistant.error 'billing_error'（400「credit balance is too low」，G6 的〔缺省〕）→ ACCOUNT_QUOTA，分模型（G7 的〔缺省〕）。
//   4 terminal_reason 'prompt_too_long'、'blocking_limit'（CLI 自己判的上下文超长，G27）→ CONTEXT_WINDOW_EXCEEDED。
//   5 登录失效：authentication_failed、oauth_org_not_allowed、verification_required、account_on_hold；oidc 换 token 失败的
//     'unknown'「Token exchange failed」→ ACCOUNT_SIGN_IN_REQUIRED（scope null：号池只 reportAuthLost，不冷却、不换号）。
//   6 其余的 'rate_limit'（无额度头的 429）→ RATE_LIMIT；'overloaded'、'server_error' → SERVER，其中断了连接的
//     （api_error 'connection_failed'，没有 HTTP 状态）→ TRANSPORT。
//   7 别的（含 400「This organization has been disabled.」的 'unknown'）→ UNKNOWN 带原文，不猜。
// rate_limit_event 从不单独当失败（status 'rejected' 也出现在无额度头的 429 与在用超额的成功回答上，G6）：它只交给号池写读数。
// 拒答、只有文字的 max_tokens、半截流（G21、G39）在流里就判，由驱动（bridge/drivers/claude.js）交出这里的几个失败。
//
// G22 的放行判据（E1(e) 改写；只在起会话时核，accountInfo() 只回起会话时的缓存）：initializationResult().account
//   - 登录账号：没有 tokenSource、subscriptionType 是非空字符串（〔缺省〕含 'Claude API'）、apiProvider === 'firstParty'；
//   - 长期 token 账号：tokenSource === 'CLAUDE_CODE_OAUTH_TOKEN'、apiProvider === 'firstParty'。
//   不满足（例如 HOME 里有 oidc_federation 的 active profile 时只有 apiProvider）就以 ACCOUNT_SIGN_IN_REQUIRED 失败，写明看到的形状
//   （只写各字段在不在与 tokenSource、apiProvider、subscriptionType 的值，不写邮箱、组织）。
import { DSH_CODES } from '../failures.js'

/** @import { ClaudeAccountInfo, ClaudeMessage } from '../../types/claude-sdk.js' */

/**
 * CLI 说「真用尽了额度」的正文开头（Agent SDK 0.3.332 导出的同名常量，原样抄来：驱动不载入 SDK；tsconfig.sdk.json 的程序核两份一样）。
 * @type {readonly ["You've hit your", "You've reached your", "You're out of usage credits", 'Your org is out of usage · add funds to continue',
 *   'Your org is out of usage · contact your admin', "Your seat type doesn't include usage credits", "Your seat type doesn't include usage",
 *   'Your usage allocation has been disabled by your admin', "Your group's usage limit is set to $0", 'Fable 5 requires usage credits',
 *   "You're out of extra usage", "Your seat type doesn't include extra usage"]}
 */
export const USAGE_LIMIT_ERROR_PREFIXES = Object.freeze(["You've hit your", "You've reached your", "You're out of usage credits", 'Your org is out of usage · add funds to continue',
  'Your org is out of usage · contact your admin', "Your seat type doesn't include usage credits", "Your seat type doesn't include usage",
  'Your usage allocation has been disabled by your admin', "Your group's usage limit is set to $0", 'Fable 5 requires usage credits',
  "You're out of extra usage", "Your seat type doesn't include extra usage"])

/** 组织策略的正文开头（同上，SDK 的同名常量）：与 'rate_limit' 一起来，不是额度。 @type {readonly ['This service is disabled for your org']} */
export const ORG_POLICY_LIMIT_PREFIXES = Object.freeze(['This service is disabled for your org'])

/** 整号的额度窗口（G7）；别的窗口名与没有窗口的都当分模型（宁少换不多换）。 */
export const ACCOUNT_WIDE_WINDOWS = Object.freeze(['five_hour', 'seven_day', 'overage'])

/** 登录失效的 assistant.error（3.4「登录失效」）。 */
export const SIGN_IN_ERRORS = Object.freeze(['authentication_failed', 'oauth_org_not_allowed', 'verification_required', 'account_on_hold'])

/** 长期 token 账号在 initializationResult().account 里的 tokenSource（G22）。 */
export const TOKEN_SOURCE_ENV = 'CLAUDE_CODE_OAUTH_TOKEN'

/**
 * 驱动交出的失败（NativeEvent 的 failure 去掉 type）。message 给 DSH 看，可以带上游原文。
 * @typedef {{ code: string, message: string, scope: 'account' | 'model' | null, retryAfterMs?: number }} ClaudeFailure
 */

/** @param {unknown} value @returns {Record<string, unknown>} */
const record = (value) => (typeof value === 'object' && value !== null ? /** @type {Record<string, unknown>} */ (value) : {})
/** @param {unknown} value */
const str = (value) => (typeof value === 'string' ? value : undefined)
/** @param {string} text @param {readonly string[]} prefixes */
const startsWithAny = (text, prefixes) => prefixes.some((prefix) => text.startsWith(prefix))

/**
 * 一条 CLI 消息的正文：assistant 的第一段文字，没有就是 result 的 result。
 * @param {ClaudeMessage | null | undefined} assistant @param {ClaudeMessage | null | undefined} result
 */
export function errorText(assistant, result) {
  const content = record(assistant?.message).content
  if (Array.isArray(content)) {
    for (const block of content) {
      const text = str(record(block).text)
      if (record(block).type === 'text' && text !== undefined && text !== '') return text
    }
  }
  return str(result?.result) ?? ''
}

/** @param {string} code @param {string} message @param {Partial<ClaudeFailure>} [extra] @returns {ClaudeFailure} */
const failure = (code, message, extra = {}) => ({ code, message, scope: null, ...extra })

/**
 * 额度错误挡住的范围与冷却到何时（G7）：窗口与 resetsAt 取同一条错误的 api_error_params.rate_limit_info。
 * @param {ClaudeMessage | null | undefined} assistant @param {number} now 毫秒
 * @returns {{ scope: 'account' | 'model', window: string | undefined, retryAfterMs?: number }}
 */
function quotaWindow(assistant, now) {
  const info = record(record(assistant?.api_error_params).rate_limit_info)
  const window = str(info.rateLimitType)
  const scope = window !== undefined && ACCOUNT_WIDE_WINDOWS.includes(window) ? 'account' : 'model'
  const resetsAt = info.resetsAt
  const after = typeof resetsAt === 'number' && Number.isFinite(resetsAt) ? resetsAt * 1000 - now : NaN
  return { scope, window, ...(after > 0 ? { retryAfterMs: Math.round(after) } : {}) }
}

/**
 * 一个回合的 result 落到 3.4 表的哪一行。不是失败（is_error 不为 true 且 subtype 'success'）交回 null。
 * @param {{ result: ClaudeMessage, assistant?: ClaudeMessage | null, now?: number }} input
 *   assistant：这一回合里最后一条带 error 的 assistant（没有就不给）；now：此刻（毫秒，算 retryAfterMs）。
 * @returns {ClaudeFailure | null}
 */
export function classifyResult(input) {
  const { result } = input
  const assistant = input.assistant ?? null
  if (result.is_error !== true && result.subtype === 'success') return null
  const text = errorText(assistant, result)
  const said = text === '' ? '' : '：' + text
  const error = str(assistant?.error)
  const apiError = str(assistant?.api_error) ?? str(result.api_error)
  const terminal = str(result.terminal_reason)
  // 1 正文先看：组织策略先于一切（它的 assistant.error 也是 'rate_limit'）。
  if (startsWithAny(text, ORG_POLICY_LIMIT_PREFIXES)) return failure(DSH_CODES.UNKNOWN, 'Claude 的组织策略不让用（不是额度）' + said)
  // 2 明确的额度用尽（G6）。
  if (error === 'rate_limit' && (apiError === 'usage_limit_reached' || startsWithAny(text, USAGE_LIMIT_ERROR_PREFIXES))) {
    const { scope, window, ...retry } = quotaWindow(assistant, input.now ?? Date.now())
    return failure(DSH_CODES.ACCOUNT_QUOTA, 'Claude 额度用尽（' + (scope === 'account' ? '整号' : '这个模型') + (window === undefined ? '' : '，' + window) + '）' + said, { scope, ...retry })
  }
  // 3 billing_error（G6〔缺省〕）：窗口说不出，按分模型。
  if (error === 'billing_error') {
    const { window: _window, ...cooldown } = quotaWindow(assistant, input.now ?? Date.now())
    return failure(DSH_CODES.ACCOUNT_QUOTA, 'Claude 额度用尽（这个模型，余额不足）' + said, { ...cooldown, scope: 'model' })
  }
  // 4 上下文超长（K 类重建）。
  if (terminal === 'prompt_too_long' || terminal === 'blocking_limit') return failure(DSH_CODES.CONTEXT_WINDOW_EXCEEDED, 'Claude 的上下文超长（' + terminal + '）' + said)
  // 5 登录失效。
  if ((error !== undefined && SIGN_IN_ERRORS.includes(error)) || (error === 'unknown' && /Token exchange failed/.test(text))) {
    return failure(DSH_CODES.ACCOUNT_SIGN_IN_REQUIRED, 'Claude 的登录失效了，要重新登录（' + error + '）' + said)
  }
  // 6 限流、过载、断连。
  if (error === 'rate_limit') return failure(DSH_CODES.RATE_LIMIT, 'Claude 上游限流（不是额度）' + said)
  if (error === 'server_error' || error === 'overloaded') {
    if (apiError === 'connection_failed') return failure(DSH_CODES.TRANSPORT, 'Claude 的连接断了' + said)
    return failure(DSH_CODES.SERVER, 'Claude 上游出错或过载（' + error + '）' + said)
  }
  // 7 认不出的。
  const what = error ?? (String(result.subtype) + (terminal === undefined ? '' : '，' + terminal))
  return failure(DSH_CODES.UNKNOWN, 'Claude 的回合失败了（' + what + '）' + said)
}

/** 拒答（G21）：第一个 refusal 的 message_delta，或之后才来的 model_refusal_fallback、model_refusal_no_fallback。 @param {string} where @returns {ClaudeFailure} */
export const refusalFailure = (where) => failure(DSH_CODES.CONTENT_REFUSED, 'Claude 拒答了（' + where + '）；原生会话已关')

/** 半截流里的非流式回答（G39）：一条前面没有 stream_event 的整条 assistant。 @returns {ClaudeFailure} */
export const nonStreamingFailure = () => failure(DSH_CODES.STREAM_CLOSED, 'Claude 的流断了，CLI 改发了非流式请求：回答以一条整条消息到达，桥不照它出块')

/** auth_status 报错（G21）。 @param {string} detail @returns {ClaudeFailure} */
export const authStatusFailure = (detail) => failure(DSH_CODES.ACCOUNT_SIGN_IN_REQUIRED, 'Claude 的登录失效了（auth_status）：' + detail)

/**
 * 看到的账号形状（G22 拦下时写进说明）：只写各字段在不在、三项的值；邮箱、组织只说有没有。
 * @param {ClaudeAccountInfo | null | undefined} account
 */
export function describeAccount(account) {
  if (account === null || typeof account !== 'object') return 'initializationResult().account 不是对象'
  const shown = /** @type {Record<string, unknown>} */ (account)
  const value = (/** @type {string} */ name) => (name in shown ? JSON.stringify(shown[name]) : '（无）')
  const present = (/** @type {string} */ name) => (name in shown ? '有' : '无')
  return 'tokenSource ' + value('tokenSource') + '、apiProvider ' + value('apiProvider') + '、subscriptionType ' + value('subscriptionType') +
    '、email ' + present('email') + '、organization ' + present('organization') + '（字段：' + (Object.keys(shown).sort().join(', ') || '无') + '）'
}

/**
 * G22：起会话时 CLI 用的凭据是不是这个账号自己的。放行交回 null，不放行交回 ACCOUNT_SIGN_IN_REQUIRED 的失败（写明看到的形状）。
 * @param {'login' | 'token'} auth 这个账号的登录方式
 * @param {ClaudeAccountInfo | null | undefined} account initializationResult().account
 * @returns {ClaudeFailure | null}
 */
export function checkAccountSource(auth, account) {
  const shown = record(account)
  const firstParty = shown.apiProvider === 'firstParty'
  const ok = auth === 'token'
    ? shown.tokenSource === TOKEN_SOURCE_ENV && firstParty
    : !('tokenSource' in shown) && typeof shown.subscriptionType === 'string' && shown.subscriptionType !== '' && firstParty
  if (ok) return null
  const want = auth === 'token'
    ? "要 tokenSource 'CLAUDE_CODE_OAUTH_TOKEN'、apiProvider 'firstParty'"
    : "要没有 tokenSource、subscriptionType 非空、apiProvider 'firstParty'"
  return failure(DSH_CODES.ACCOUNT_SIGN_IN_REQUIRED, 'Claude 用的凭据不是这个账号自己的' + (auth === 'token' ? '长期 token' : '登录') + '（' + want + '；看到的：' + describeAccount(account) + '）：请重新登录这个账号，并检查 HOME 下的 Anthropic 配置目录里有没有 active 的 profile')
}
