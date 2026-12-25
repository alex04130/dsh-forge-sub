// @ts-check
// providers/kimi/failures：forge-kimi 认 DSH 的 pi 适配器交来的失败（kimi-key-route-plan 3.4、4.4）。纯函数，不碰网络，不碰号池。
//
// 读 finish{error} 里的 failure：message 总是读；状态码与 retry-after 先读 DSH 交来的 failure.status、failure.providerRetryAfterMs（0.3 的 pi 适配器
// 照失败的那个回应补上），没有时用后备：原文开头的状态码，再是只旁观的 fetch 看到的状态码与 retry-after（0.2.3-alpha.2 的 failure 只有 message
// 与 code，见 d-failure-surface；0.3 在流里报的失败也不带 status）。同一个应答走哪条路，归类都一样。message 是 pi-ai 拼的：「<状态码>: <正文 JSON 或 error 对象的 JSON>」、
// 「<状态码> <纯文字正文>」，200 之后在流里报的只剩原文。DSH 的 failure.code 不拿来认，只由路由原样交回 DSH：它分不出额度用尽
// （429 额度是 RATE_LIMIT，403 额度是 AUTH，流里的额度是 PI_AI_ERROR）。
//
// 三类（主人 2026-12-05：「非额度429不换号，没必要。换号一直都是明确额度错误」）：
//   - quota（明确的额度用尽）：状态码是 429 或 403、或是没有状态码开头的（流里报的），并且正文的 type 或 code 是
//     exceeded_current_quota_error，或原文是 Kimi 额度用尽的那几句（撇号直的弯的、「You've」「You have」都认，不分大小写）。
//     这几句是照笔记拼的样本，Kimi 真实的写法未核实：认不出就落到 other，不换 key。
//   - key-rejected（key 被拒）：状态码 401。
//   - other：别的一切，含 403 access_terminated_error（不认客户端）、429 rate_limit_reached_error（限并发）、429 engine_overloaded_error
//     （上游忙）、服务端错误、断流、超时。
// 交给号池的（toKeyFailure）只有前两类，message 是本模块自己的话，不带上游原文：选号引擎遇到不认得的码会拿 message 去配字样
// （core/selection.js 的 normalizeFailureCode）。

/** @import { InnerFailure, Observed, KimiFailureVerdict } from '../../types/kimi-route.js' */
/** @import { KeyFailure } from '../../types/state.js' */

/** 正文里明确的额度标记（type 或 code）。 */
const QUOTA_MARKER = 'exceeded_current_quota_error'
/** Kimi 额度用尽的原文（3.4）：5 小时、周（7 天）、月的用量上限，余额不足。 */
const QUOTA_WORDS = /You(?:['’]ve| have) reached your (?:5-hour|weekly(?: \(7-day\))?|monthly) usage limit|Your credit balance is insufficient/i
/** pi-ai 拼的 HTTP 失败：状态码，冒号加 JSON 或空格加原文。 */
export const STATUS_HEAD = /^(\d{3})(: | )([\s\S]*)$/

/** 交给号池的 message（本模块自己的话）。 */
const KEY_FAILURE_MESSAGE = Object.freeze({ quota: 'Kimi：明确的额度用尽', keyRejected: 'Kimi：key 被拒（HTTP 401）' })

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** 正文里的一个字符串字段：先看顶层，再看 error 里面；都不是字符串就是 null。 @param {unknown} body @param {string} key */
export function pick(body, key) {
  if (!isRecord(body)) return null
  const top = body[key]
  if (typeof top === 'string') return top
  const inner = isRecord(body.error) ? body.error[key] : undefined
  return typeof inner === 'string' ? inner : null
}

/** @param {unknown} value @returns {number | null} */
export const integerOrNull = (value) => (Number.isInteger(value) ? /** @type {number} */ (value) : null)

/**
 * DSH 交来的还要等多少毫秒（0.3 的 failure.providerRetryAfterMs，可以有小数，向上取整）；没带、不是正数、大得不像样都是 undefined（用后备）。
 * @param {InnerFailure | undefined} failure
 * @returns {number | undefined}
 */
export function handedRetryAfter(failure) {
  const ms = Math.ceil(Number(failure?.providerRetryAfterMs))
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined
}

/**
 * 认一次失败。
 * @param {InnerFailure | undefined} failure DSH 的适配器在 finish{error} 里交来的（读 message、status、providerRetryAfterMs，不读 code）
 * @param {Observed | null | undefined} observed 只旁观的 fetch 看到的这一次尝试的回应（没有回应是 null）；failure 没带的才用它
 * @param {number} [now] 换算 HTTP 日期写法的 retry-after 用的时刻（毫秒），缺省是现在
 * @returns {KimiFailureVerdict}
 */
export function classifyKimiFailure(failure, observed, now = Date.now()) {
  const message = typeof failure?.message === 'string' ? failure.message : ''
  const head = STATUS_HEAD.exec(message)
  /** @type {unknown} */
  let body = null
  if (head !== null && head[2] === ': ') {
    try {
      body = JSON.parse(String(head[3]))
    } catch {
      // 冒号后面不是 JSON：当原文看（下面 text 取冒号后面的整段）
      body = null
    }
  }
  const inStream = head === null
  const status = integerOrNull(failure?.status) ?? (head !== null ? Number(head[1]) : integerOrNull(observed?.status))
  const type = pick(body, 'type')
  const code = pick(body, 'code')
  const text = pick(body, 'message') ?? (head === null ? message : String(head[3]))
  const base = { status, inStream, type, code }
  const quotaSign = type === QUOTA_MARKER || code === QUOTA_MARKER || QUOTA_WORDS.test(text)
  if (quotaSign && (inStream || status === 429 || status === 403)) {
    const retryAfterMs = handedRetryAfter(failure) ?? parseRetryAfter(observed?.retryAfter, now)
    return retryAfterMs === undefined ? { kind: 'quota', ...base } : { kind: 'quota', ...base, retryAfterMs }
  }
  if (status === 401) return { kind: 'key-rejected', ...base }
  return { kind: 'other', ...base }
}

/**
 * 交给号池的失败（types/state.d.ts 的 KeyFailure）：只有额度用尽与 key 被拒才有，别的回 null（号池碰不到，不冷却、不换）。
 * message 是本模块自己的话，不带上游原文。
 * @param {KimiFailureVerdict} verdict
 * @returns {KeyFailure | null}
 */
export function toKeyFailure(verdict) {
  if (verdict.kind === 'quota') {
    return verdict.retryAfterMs === undefined
      ? { code: 'ACCOUNT_QUOTA', message: KEY_FAILURE_MESSAGE.quota }
      : { code: 'ACCOUNT_QUOTA', message: KEY_FAILURE_MESSAGE.quota, retryAfterMs: verdict.retryAfterMs }
  }
  if (verdict.kind === 'key-rejected') return { code: 'AUTH', message: KEY_FAILURE_MESSAGE.keyRejected }
  return null
}

const MONTHS = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'])
const MONTH = '(' + MONTHS.join('|') + ')'
const TIME = '(\\d{2}):(\\d{2}):(\\d{2})'
/** HTTP 日期的三种写法（RFC 9110 §5.6.7：发送方只用第一种，接收方三种都要认）。 */
const IMF_FIXDATE = new RegExp('^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\\d{2}) ' + MONTH + ' (\\d{4}) ' + TIME + ' GMT$')
const RFC850_DATE = new RegExp('^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\\d{2})-' + MONTH + '-(\\d{2}) ' + TIME + ' GMT$')
const ASCTIME_DATE = new RegExp('^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ' + MONTH + ' ( \\d|\\d{2}) ' + TIME + ' (\\d{4})$')

/**
 * HTTP 日期 → 毫秒时刻；不是这三种写法、或日期不存在（如 2 月 31 日）是 null。
 * rfc850 的两位年份照 RFC 9110：看起来在 50 年以后的，算作过去最近的同尾数年份。
 * @param {string} text @param {number} now
 */
function httpDate(text, now) {
  /** @type {[number, string, number, string, string, string] | null} */
  let parts = null
  let m = IMF_FIXDATE.exec(text)
  if (m !== null) parts = [Number(m[1]), String(m[2]), Number(m[3]), String(m[4]), String(m[5]), String(m[6])]
  m = parts === null ? RFC850_DATE.exec(text) : null
  if (m !== null) {
    const thisYear = new Date(now).getUTCFullYear()
    let year = thisYear - (thisYear % 100) + Number(m[3])
    if (year > thisYear + 50) year -= 100
    parts = [Number(m[1]), String(m[2]), year, String(m[4]), String(m[5]), String(m[6])]
  }
  m = parts === null ? ASCTIME_DATE.exec(text) : null
  if (m !== null) parts = [Number(String(m[2]).trim()), String(m[1]), Number(m[6]), String(m[3]), String(m[4]), String(m[5])]
  if (parts === null) return null
  const [day, monthName, year, hh, mm, ss] = parts
  const month = MONTHS.indexOf(monthName)
  const [hour, minute, second] = [Number(hh), Number(mm), Number(ss)]
  const at = Date.UTC(year, month, day, hour, minute, second)
  const back = new Date(at)
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month || back.getUTCDate() !== day
    || back.getUTCHours() !== hour || back.getUTCMinutes() !== minute || back.getUTCSeconds() !== second) return null
  return at
}

/**
 * retry-after 的值 → 还要等多少毫秒。秒数（只有数字）或 HTTP 日期都认；不合法、0、已经过去的时刻都不给（undefined），
 * 号池这时用选号引擎的缺省冷却。
 * @param {string | null | undefined} value
 * @param {number} now 毫秒时刻
 * @returns {number | undefined}
 */
export function parseRetryAfter(value, now) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (/^\d+$/.test(text)) {
    const ms = Number(text) * 1000
    return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined
  }
  const at = httpDate(text, now)
  if (at === null) return undefined
  const ms = at - now
  return ms > 0 ? ms : undefined
}
