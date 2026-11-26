// providers/grok/oauth：xAI 的设备码登录与令牌刷新（Grok 订阅的原生接入）。
//
// 本插件的规则是只走官方 runtime；Grok 是用户批准的唯一例外：登录、刷新与模型请求都由插件自己完成，
// 做法照 xAI 开源的 Grok Build（Apache-2.0）以及两份现行开源实现 OpenClaw、Shunt。
// 线上约定与取舍见 docs/reference/grok-four-way-comparison.md 第 6 节及其回查。
//
// 这里全是纯函数：fetch、时钟、sleep 都由调用方注入，不碰存储、不写日志。
// 令牌只出现在返回值里（登录得到的「凭据包」字符串、刷新得到的新令牌），任何消息文字里都不带。
// 每个响应体都在同一处读完或取消，读的时候有上限；不跟随重定向。
import { Buffer } from 'node:buffer'

export const XAI_ISSUER = 'https://auth.x.ai'
// xAI 给 Grok CLI 的公开客户端（没有 client secret）；四份实现都用它，所以授权页上显示的是「Grok Build」。
export const XAI_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828'
// 与 Grok Build 申请的十个 scope 一致（它在自己仓库里称之为冻结的客户端契约）。
export const XAI_SCOPES = Object.freeze([
  'openid', 'profile', 'email', 'offline_access', 'grok-cli:access', 'api:access',
  'conversations:read', 'conversations:write', 'workspaces:read', 'workspaces:write',
])
export const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'

export const AUTH_TIMEOUT_MS = 30_000
export const AUTH_MAX_BODY_BYTES = 1024 * 1024
// 既没有 expires_in、access token 里也读不出 exp 时，按最短的已知寿命（设备码换来的 token 约 15 分钟）算：
// 宁可早刷新一次，也不能因为缺一个字段就扔掉已经轮换出来的令牌。
export const FALLBACK_LIFETIME_MS = 15 * 60_000

const DEFAULT_INTERVAL_MS = 5_000
const MIN_INTERVAL_MS = 1_000
const SLOW_DOWN_STEP_MS = 5_000
const MAX_INTERVAL_MS = 60_000
const DEFAULT_DEVICE_TTL_MS = 5 * 60_000
// Grok Build 等到 max(expires_in, 600 秒)：码是否过期由服务器的 expired_token 说了算，本地只兜底。
const MIN_DEVICE_DEADLINE_MS = 10 * 60_000
const MAX_DEVICE_DEADLINE_MS = 30 * 60_000
// 轮询中连续这么多次 5xx / 429 / 断网才算失败：用户可能已经在授权页点了同意，一次抖动不该让登录作废。
const MAX_TRANSIENT_POLLS = 3
const RETRY_AFTER_CAP_MS = 120_000
const MAX_TOKEN_LENGTH = 16_384
const TOKEN_SHAPE = /^[\x21-\x7e]+$/

/**
 * 一份存进 DSH 凭据库的凭据（JSON 字符串形式叫「凭据包」）。
 * @typedef {{
 *   v: 1, sub: string | null, email: string | null,
 *   accessToken: string, refreshToken: string, expiresAt: number,
 *   principalType?: string, principalId?: string,
 * }} GrokBundle
 *
 * @typedef {(input: string, init: RequestInit) => Promise<Response>} FetchLike
 * @typedef {(ms: number, signal?: AbortSignal) => Promise<void>} SleepLike
 *
 * @typedef {{ ok: true, bundle: string, sub: string | null, email: string | null }
 *   | { ok: false, outcome: 'denied' | 'expired' | 'cancelled' | 'failed', message: string, status?: number, error?: string }} DeviceLoginOutcome
 *
 * @typedef {{ ok: true, accessToken: string, refreshToken: string | null, idToken: string | null, expiresAt: number }
 *   | { ok: false, kind: 'needs-login' | 'retry' | 'unknown', status: number | null, error: string | null, message: string, retryAfterMs?: number, refreshToken?: string }} RefreshResult
 */

// ── 小工具 ────────────────────────────────────────────────────────────────────

/**
 * 校验 issuer：只认 https 的 x.ai / *.x.ai；另外允许 http 的 127.0.0.1 / localhost，给本机的假服务器用。
 * @param {string | undefined} value
 */
export function resolveIssuer(value) {
  if (value === undefined) return XAI_ISSUER
  let url
  try { url = new URL(value) } catch { throw new TypeError('xAI issuer 不是合法地址') }
  const host = url.hostname
  const trusted = url.protocol === 'https:' && (host === 'x.ai' || host.endsWith('.x.ai'))
  const local = url.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost')
  if ((!trusted && !local) || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') throw new TypeError('xAI issuer 只能是 https 的 x.ai 域名')
  return url.origin + url.pathname.replace(/\/+$/, '')
}

/** 授权页链接：https、x.ai 或其子域、不带控制字符与用户信息。不合格返回 null。 @param {unknown} value */
export function verificationUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\x00-\x1f\x7f]/.test(value)) return null
  let url
  try { url = new URL(value) } catch { return null }
  const host = url.hostname
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || (host !== 'x.ai' && !host.endsWith('.x.ai'))) return null
  return url.toString()
}

/** 令牌要能原样放进 Authorization 头：可见 ASCII、长度有限。 @param {unknown} value @returns {value is string} */
const tokenLike = (value) => typeof value === 'string' && value.length > 0 && value.length <= MAX_TOKEN_LENGTH && TOKEN_SHAPE.test(value)

/** @param {unknown} value @returns {Record<string, unknown> | null} */
const record = (value) => (value !== null && typeof value === 'object' && !Array.isArray(value) ? /** @type {Record<string, unknown>} */ (value) : null)

/** @param {unknown} value @param {number} max */
const shortString = (value, max) => (typeof value === 'string' && value.trim() !== '' && value.length <= max ? value.trim() : null)

/** 正的秒数（数字或数字字符串）→ 毫秒；不合格返回 null。 @param {unknown} value */
function positiveSeconds(value) {
  const seconds = typeof value === 'number' ? value : (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : Number.NaN)
  return Number.isFinite(seconds) && seconds > 0 && seconds < 10 * 365 * 86400 ? Math.round(seconds * 1000) : null
}

/**
 * 服务器给的文字：去掉控制字符、抹掉其中出现的任何秘密、截短。
 * @param {unknown} value @param {Array<string | null | undefined>} secrets
 */
export function serverText(value, secrets = []) {
  if (typeof value !== 'string') return null
  let text = value
  for (const secret of secrets) if (typeof secret === 'string' && secret.length >= 4) text = text.split(secret).join('…')
  text = text.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (text.length > 300) text = text.slice(0, 300) + '…'
  return text === '' ? null : text
}

/** 带取消的等待。 @type {SleepLike} */
export function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// ── JWT 与凭据包 ──────────────────────────────────────────────────────────────

/**
 * 读 JWT 的载荷，不验签名（令牌是经直连的 HTTPS 拿到的，只用来取身份与过期时间）。读不出返回 null。
 * @param {unknown} token
 * @returns {Record<string, unknown> | null}
 */
export function readJwtClaims(token) {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null
  const part = token.split('.')[1]
  if (part === undefined || part === '' || !/^[A-Za-z0-9_-]+={0,2}$/.test(part)) return null
  try {
    return record(JSON.parse(Buffer.from(part, 'base64url').toString('utf8')))
  } catch {
    return null
  }
}

/**
 * 身份：sub、email 先看 id_token，再看 access token；不要求有 id_token。
 * principal_type / principal_id 两个都在 access token 里才记下（刷新时原样带回，与 Grok Build 一致）。
 * @param {{ idToken?: string | null, accessToken: string }} tokens
 */
export function identityFromTokens(tokens) {
  const id = readJwtClaims(tokens.idToken) ?? {}
  const access = readJwtClaims(tokens.accessToken) ?? {}
  const principalType = shortString(access.principal_type ?? access.principalType, 256)
  const principalId = shortString(access.principal_id ?? access.principalId, 256)
  return {
    sub: shortString(id.sub, 256) ?? shortString(access.sub, 256),
    email: shortString(id.email, 320) ?? shortString(access.email, 320),
    ...(principalType !== null && principalId !== null ? { principalType, principalId } : {}),
  }
}

/**
 * access token 何时过期（毫秒时间戳）：先用 expires_in，再用 access token 的 exp，都没有就按最短寿命估。
 * @param {{ expiresIn: unknown, accessToken: string, now: number }} input
 */
export function expiresAtFrom(input) {
  const lifetime = positiveSeconds(input.expiresIn)
  if (lifetime !== null) return input.now + lifetime
  const exp = readJwtClaims(input.accessToken)?.exp
  if (typeof exp === 'number' && Number.isFinite(exp) && exp > 0) return Math.round(exp * 1000)
  return input.now + FALLBACK_LIFETIME_MS
}

/**
 * 凭据包 → JSON 字符串。字段不合格时抛错，消息里不带任何值。
 * @param {Omit<GrokBundle, 'v'> & { v?: 1 }} fields
 */
export function buildBundle(fields) {
  if (!tokenLike(fields.accessToken) || !tokenLike(fields.refreshToken) || typeof fields.expiresAt !== 'number' || !Number.isFinite(fields.expiresAt)) {
    throw new TypeError('Grok 凭据缺少令牌或过期时间')
  }
  const principal = typeof fields.principalType === 'string' && fields.principalType !== '' && typeof fields.principalId === 'string' && fields.principalId !== ''
  return JSON.stringify({
    v: 1,
    sub: typeof fields.sub === 'string' && fields.sub !== '' ? fields.sub : null,
    email: typeof fields.email === 'string' && fields.email !== '' ? fields.email : null,
    accessToken: fields.accessToken,
    refreshToken: fields.refreshToken,
    expiresAt: fields.expiresAt,
    ...(principal ? { principalType: fields.principalType, principalId: fields.principalId } : {}),
  })
}

/**
 * JSON 字符串 → 凭据包；形状不对返回 null（不抛错，免得错误里带出内容）。
 * @param {unknown} text
 * @returns {GrokBundle | null}
 */
export function parseBundle(text) {
  if (typeof text !== 'string' || text.length > 4 * MAX_TOKEN_LENGTH) return null
  let value
  try { value = record(JSON.parse(text)) } catch { return null }
  if (value === null || value.v !== 1 || !tokenLike(value.accessToken) || !tokenLike(value.refreshToken)) return null
  if (typeof value.expiresAt !== 'number' || !Number.isFinite(value.expiresAt)) return null
  const optional = (/** @type {unknown} */ field) => (field === null || field === undefined ? null : (typeof field === 'string' ? field : undefined))
  const sub = optional(value.sub)
  const email = optional(value.email)
  if (sub === undefined || email === undefined) return null
  const principal = typeof value.principalType === 'string' && value.principalType !== '' && typeof value.principalId === 'string' && value.principalId !== ''
  return {
    v: 1, sub, email,
    accessToken: value.accessToken, refreshToken: value.refreshToken, expiresAt: value.expiresAt,
    ...(principal ? { principalType: /** @type {string} */ (value.principalType), principalId: /** @type {string} */ (value.principalId) } : {}),
  }
}

// ── HTTP：有上限地读完或取消每个响应体 ─────────────────────────────────────────

class BodyTooLarge extends Error {}

/**
 * 读完响应体（UTF-8，严格解码），超过上限就取消并抛错。任何没读完的路径都会取消读取器。
 * @param {Response} response @param {number} maxBytes
 */
export async function readBodyBounded(response, maxBytes) {
  const body = response.body
  if (body === null || body === undefined) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = ''
  let size = 0
  let finished = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) { finished = true; break }
      size += value.byteLength
      if (size > maxBytes) throw new BodyTooLarge('响应体超过上限')
      text += decoder.decode(value, { stream: true })
    }
    return text + decoder.decode()
  } finally {
    // 流已出错时 cancel 会以同一个错误拒绝，而那个错误此刻正在往外抛，不需要再报一次。
    if (!finished) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/**
 * 发一次表单 POST 并读完响应体。超时与调用方的取消各自独立：超时用自己的控制器，
 * 调用方的信号只挂一个监听，结束时摘掉；不用 AbortSignal.any。
 * @param {{ fetch: FetchLike, url: string, form: Record<string, string>, signal?: AbortSignal, timeoutMs: number, userAgent?: string }} input
 * @returns {Promise<{ ok: true, status: number, headers: Headers, text: string }
 *   | { ok: false, failure: 'cancelled' | 'timeout' | 'network' | 'too-large' | 'unreadable', status?: number, headers?: Headers }>}
 */
async function postForm(input) {
  const { signal } = input
  if (signal?.aborted) return { ok: false, failure: 'cancelled' }
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort(new DOMException('xAI 认证请求超时', 'TimeoutError')) }, input.timeoutMs)
  const onAbort = () => controller.abort(signal?.reason)
  signal?.addEventListener('abort', onAbort, { once: true })
  const failure = (/** @type {'network' | 'too-large' | 'unreadable'} */ kind) => (signal?.aborted ? 'cancelled' : timedOut ? 'timeout' : kind)
  try {
    /** @type {Response} */
    let response
    try {
      response = await settleOrAbort(input.fetch(input.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          ...(input.userAgent === undefined ? {} : { 'User-Agent': input.userAgent }),
        },
        body: new URLSearchParams(input.form).toString(),
        redirect: 'error',
        signal: controller.signal,
      }), controller.signal)
    } catch {
      return { ok: false, failure: failure('network') }
    }
    try {
      const text = await readBodyBounded(response, AUTH_MAX_BODY_BYTES)
      return { ok: true, status: response.status, headers: response.headers, text }
    } catch (error) {
      return { ok: false, failure: failure(error instanceof BodyTooLarge ? 'too-large' : 'unreadable'), status: response.status, headers: response.headers }
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * 等 fetch 给出响应，但中止后不再等——就算某个 fetch 实现不理会中止信号，超时也照样生效。
 * 放弃之后才到的响应，把它的响应体取消掉。
 * @param {Promise<Response>} pending @param {AbortSignal} signal
 * @returns {Promise<Response>}
 */
function settleOrAbort(pending, signal) {
  return new Promise((resolve, reject) => {
    let abandoned = false
    const onAbort = () => { abandoned = true; reject(signal.reason) }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    pending.then((response) => {
      signal.removeEventListener('abort', onAbort)
      if (!abandoned) return resolve(response)
      return response.body?.cancel().catch(() => { /* 已经出错的流 */ })
    }, (error) => {
      signal.removeEventListener('abort', onAbort)
      if (!abandoned) reject(error)
    })
  })
}

/** @param {string} text */
function parseJson(text) {
  try { return record(JSON.parse(text)) } catch { return null }
}

/** OAuth 错误码：顶层 error 是字符串，或 error.code。 @param {Record<string, unknown> | null} json */
function oauthError(json) {
  if (json === null) return null
  if (typeof json.error === 'string' && json.error !== '') return json.error
  const nested = record(json.error)
  return typeof nested?.code === 'string' && nested.code !== '' ? nested.code : null
}

/** 服务器自己的说明：error_description，或 error.message，或 error 码本身。 @param {Record<string, unknown> | null} json */
function oauthDescription(json) {
  if (json === null) return null
  const nested = record(json.error)
  return [json.error_description, nested?.message, json.message, oauthError(json)].find((value) => typeof value === 'string' && value.trim() !== '') ?? null
}

/** @param {Headers | undefined} headers @param {string} text */
const looksLikeHtml = (headers, text) => /text\/html/i.test(headers?.get('content-type') ?? '') || /<!doctype html|<html[\s>]/i.test(text)

/** Retry-After：只认秒数，上限 120 秒。 @param {Headers | undefined} headers */
function retryAfterMs(headers) {
  const raw = headers?.get('retry-after')
  if (raw === null || raw === undefined || !/^\d+$/.test(raw.trim())) return undefined
  return Math.min(Number(raw.trim()) * 1000, RETRY_AFTER_CAP_MS)
}

/** @param {'cancelled' | 'timeout' | 'network' | 'too-large' | 'unreadable'} failure @param {string} what */
function transportText(failure, what) {
  switch (failure) {
    case 'timeout': return what + '超时'
    case 'too-large': return what + '的响应超过 1 MiB'
    case 'unreadable': return what + '的响应读不出来'
    case 'cancelled': return '已取消'
    default: return '连不上 xAI（' + what + '）'
  }
}

/**
 * 一段失败的响应 → 给人看的说明：优先用服务器自己的话，网页（挑战页之类）只报状态码。
 * @param {{ status: number, headers: Headers, text: string }} response @param {Record<string, unknown> | null} json @param {string} what @param {Array<string | null | undefined>} secrets
 */
function describeResponse(response, json, what, secrets) {
  const own = serverText(oauthDescription(json), secrets)
  if (own !== null) return what + '（HTTP ' + response.status + '）：' + own
  if (response.headers.get('cf-mitigated') === 'challenge') return what + '（HTTP ' + response.status + '）：xAI 返回了 Cloudflare 挑战页'
  if (looksLikeHtml(response.headers, response.text)) return what + '（HTTP ' + response.status + '）：xAI 返回了网页而不是 OAuth 响应'
  const plain = serverText(response.text.split('\n')[0], secrets)
  return what + '（HTTP ' + response.status + '）' + (plain === null ? '' : '：' + plain)
}

// ── 设备码登录 ────────────────────────────────────────────────────────────────

/**
 * 校验设备码响应。合格返回各字段，不合格返回说明哪里不对的文字。
 * @param {Record<string, unknown> | null} json
 */
function readDeviceResponse(json) {
  if (json === null) return 'xAI 的设备码响应不是 JSON 对象'
  const deviceCode = typeof json.device_code === 'string' && json.device_code !== '' && json.device_code.length <= 4096 && TOKEN_SHAPE.test(json.device_code) ? json.device_code : null
  if (deviceCode === null) return 'xAI 的设备码响应缺少 device_code'
  const userCode = typeof json.user_code === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(json.user_code) ? json.user_code : null
  if (userCode === null) return 'xAI 给出的 user_code 格式不对'
  const page = verificationUrl(json.verification_uri)
  if (page === null) return 'xAI 给出的授权页链接不是 x.ai 上的 https 地址'
  const complete = json.verification_uri_complete === undefined || json.verification_uri_complete === null ? null : verificationUrl(json.verification_uri_complete)
  if (complete === null && json.verification_uri_complete !== undefined && json.verification_uri_complete !== null) return 'xAI 给出的完整授权链接不是 x.ai 上的 https 地址'
  const ttl = positiveSeconds(json.expires_in) ?? DEFAULT_DEVICE_TTL_MS
  const interval = positiveSeconds(json.interval) ?? DEFAULT_INTERVAL_MS
  return {
    deviceCode, userCode, verificationUri: page, url: complete ?? page,
    expiresInMs: ttl,
    intervalMs: Math.min(Math.max(interval, MIN_INTERVAL_MS), MAX_INTERVAL_MS),
  }
}

/**
 * 设备码登录：申请设备码 → 经 onCode 报出链接与码 → 按间隔轮询，直到同意、拒绝、过期、取消或失败。
 * 第一次轮询前先等一个间隔；slow_down 加 5 秒；截止时间用单调时钟。从不抛错，结果都在返回值里。
 * @param {{
 *   onCode: (code: { url: string, verificationUri: string, userCode: string, expiresInMs: number }) => void,
 *   signal?: AbortSignal,
 *   fetch?: FetchLike,
 *   now?: () => number,
 *   monotonic?: () => number,
 *   sleep?: SleepLike,
 *   timeoutMs?: number,
 *   issuer?: string,
 *   userAgent?: string,
 * }} options
 * @returns {Promise<DeviceLoginOutcome>}
 */
export async function startDeviceLogin(options) {
  const fetch = options.fetch ?? globalThis.fetch
  const now = options.now ?? Date.now
  const monotonic = options.monotonic ?? (() => performance.now())
  const sleep = options.sleep ?? abortableSleep
  const timeoutMs = options.timeoutMs ?? AUTH_TIMEOUT_MS
  const { signal, userAgent } = options
  /** @type {DeviceLoginOutcome} */
  const cancelled = { ok: false, outcome: 'cancelled', message: '已取消' }
  /** @type {DeviceLoginOutcome} */
  const expired = { ok: false, outcome: 'expired', message: '设备码已过期，请重新发起登录' }
  /** @type {string} */
  let issuer
  try { issuer = resolveIssuer(options.issuer) } catch (/** @type {any} */ error) { return { ok: false, outcome: 'failed', message: String(error?.message ?? error) } }
  if (signal?.aborted) return cancelled

  const asked = await postForm({ fetch, url: issuer + '/oauth2/device/code', form: { client_id: XAI_CLIENT_ID, scope: XAI_SCOPES.join(' ') }, signal, timeoutMs, userAgent })
  if (!asked.ok) return asked.failure === 'cancelled' ? cancelled : { ok: false, outcome: 'failed', message: transportText(asked.failure, '申请设备码') }
  const askedJson = parseJson(asked.text)
  if (asked.status < 200 || asked.status >= 300) {
    const message = describeResponse(asked, askedJson, 'xAI 设备码申请失败', []) + (asked.status === 404 && oauthDescription(askedJson) === null ? '（这个客户端可能没有开放设备码登录）' : '')
    return { ok: false, outcome: 'failed', message, status: asked.status, ...(oauthError(askedJson) === null ? {} : { error: /** @type {string} */ (oauthError(askedJson)) }) }
  }
  const device = readDeviceResponse(askedJson)
  if (typeof device === 'string') return { ok: false, outcome: 'failed', message: device }
  const secrets = [device.deviceCode]
  if (signal?.aborted) return cancelled
  try {
    options.onCode({ url: device.url, verificationUri: device.verificationUri, userCode: device.userCode, expiresInMs: device.expiresInMs })
  } catch (/** @type {any} */ error) {
    return { ok: false, outcome: 'failed', message: '报告设备码时出错：' + String(error?.message ?? error) }
  }

  const deadline = monotonic() + Math.min(Math.max(device.expiresInMs, MIN_DEVICE_DEADLINE_MS), MAX_DEVICE_DEADLINE_MS)
  let interval = device.intervalMs
  let transient = 0
  /** @type {string} */
  let lastTransient = ''
  for (;;) {
    const wait = Math.min(interval, deadline - monotonic())
    if (wait <= 0) return expired
    try {
      await sleep(wait, signal)
    } catch (/** @type {any} */ error) {
      if (signal?.aborted) return cancelled
      return { ok: false, outcome: 'failed', message: '等待轮询时出错：' + String(error?.message ?? error) }
    }
    if (signal?.aborted) return cancelled
    if (monotonic() >= deadline) return expired

    const polled = await postForm({ fetch, url: issuer + '/oauth2/token', form: { grant_type: DEVICE_GRANT_TYPE, device_code: device.deviceCode, client_id: XAI_CLIENT_ID }, signal, timeoutMs, userAgent })
    if (!polled.ok) {
      if (polled.failure === 'cancelled') return cancelled
      lastTransient = transportText(polled.failure, '轮询登录结果')
      if (++transient >= MAX_TRANSIENT_POLLS) return { ok: false, outcome: 'failed', message: lastTransient }
      continue
    }
    const json = parseJson(polled.text)
    const error = oauthError(json)
    if (polled.status >= 200 && polled.status < 300 && error === null) {
      return finishLogin(json, now(), secrets)
    }
    switch (error) {
      case 'authorization_pending':
        transient = 0
        continue
      case 'slow_down':
        transient = 0
        interval = Math.min(interval + SLOW_DOWN_STEP_MS, MAX_INTERVAL_MS)
        continue
      case 'access_denied':
      case 'authorization_denied':
        return { ok: false, outcome: 'denied', message: '已在授权页拒绝了这次登录', status: polled.status, error }
      case 'expired_token':
        return { ...expired, status: polled.status, error }
      default:
        break
    }
    // 不是 OAuth 的回答（5xx、限流、挑战页、断网）：多半是暂时的，继续轮询；429 顺便放慢。
    if (error === null && (polled.status === 429 || polled.status >= 500 || looksLikeHtml(polled.headers, polled.text) || polled.headers.get('cf-mitigated') === 'challenge')) {
      if (polled.status === 429) interval = Math.min(interval + SLOW_DOWN_STEP_MS, MAX_INTERVAL_MS)
      lastTransient = describeResponse(polled, json, 'xAI 登录轮询失败', secrets)
      if (++transient >= MAX_TRANSIENT_POLLS) return { ok: false, outcome: 'failed', message: lastTransient, status: polled.status }
      continue
    }
    return { ok: false, outcome: 'failed', message: describeResponse(polled, json, 'xAI 设备码登录失败', secrets), status: polled.status, ...(error === null ? {} : { error }) }
  }
}

/**
 * 轮询成功的令牌响应 → 凭据包。登录必须拿到 refresh token（没有它就没法续期）。
 * @param {Record<string, unknown> | null} json @param {number} at @param {string[]} secrets
 * @returns {DeviceLoginOutcome}
 */
function finishLogin(json, at, secrets) {
  if (json === null || !tokenLike(json.access_token)) return { ok: false, outcome: 'failed', message: 'xAI 返回的令牌不完整（没有可用的 access_token）' }
  if (!tokenLike(json.refresh_token)) return { ok: false, outcome: 'failed', message: 'xAI 没有给出 refresh token（offline_access 可能被拒绝），这次登录没法续期' }
  const idToken = typeof json.id_token === 'string' ? json.id_token : null
  const identity = identityFromTokens({ idToken, accessToken: json.access_token })
  try {
    const bundle = buildBundle({ ...identity, accessToken: json.access_token, refreshToken: json.refresh_token, expiresAt: expiresAtFrom({ expiresIn: json.expires_in, accessToken: json.access_token, now: at }) })
    return { ok: true, bundle, sub: identity.sub, email: identity.email }
  } catch (/** @type {any} */ error) {
    return { ok: false, outcome: 'failed', message: serverText(String(error?.message ?? error), secrets) ?? '凭据无法保存' }
  }
}

// ── 刷新 ──────────────────────────────────────────────────────────────────────

// 只有这两个 OAuth 错误码说明这把 refresh token 已经没用了，需要重新登录（与 Grok Build 一致）。
const TERMINAL_REFRESH_ERRORS = new Set(['invalid_grant', 'invalid_client'])

/**
 * 发一次刷新请求（不重试，重试由调用方按时限决定），并把结果分成三类：
 *   - needs-login：invalid_grant / invalid_client，这把 refresh token 作废了；
 *   - retry：429、5xx、Cloudflare 挑战页、网页——服务器明确没处理，凭据保留，稍后再试；
 *   - unknown：断网、超时、读不出的响应、其它 4xx、200 但令牌不完整——不知道 refresh token 有没有被用掉，
 *     凭据照样保留（手里没有更好的），由下一次刷新的回答来判断。
 * 200 里有新的 refresh token 但 access token 不能用时，结果里带上这把新的 refresh token：它可能已经轮换，必须先存下来。
 * @param {{
 *   refreshToken: string,
 *   principalType?: string, principalId?: string,
 *   fetch?: FetchLike, now?: () => number, timeoutMs?: number, issuer?: string, userAgent?: string,
 * }} options
 * @returns {Promise<RefreshResult>}
 */
export async function refreshTokens(options) {
  const fetch = options.fetch ?? globalThis.fetch
  const now = options.now ?? Date.now
  const issuer = resolveIssuer(options.issuer)
  const secrets = [options.refreshToken]
  const form = { grant_type: 'refresh_token', refresh_token: options.refreshToken, client_id: XAI_CLIENT_ID }
  if (typeof options.principalType === 'string' && options.principalType !== '' && typeof options.principalId === 'string' && options.principalId !== '') {
    Object.assign(form, { principal_type: options.principalType, principal_id: options.principalId })
  }
  const response = await postForm({ fetch, url: issuer + '/oauth2/token', form, timeoutMs: options.timeoutMs ?? AUTH_TIMEOUT_MS, userAgent: options.userAgent })
  if (!response.ok) {
    return { ok: false, kind: 'unknown', status: response.status ?? null, error: null, message: transportText(response.failure, '刷新令牌') }
  }
  const json = parseJson(response.text)
  const error = oauthError(json)
  const status = response.status
  if (status < 200 || status >= 300 || error !== null) {
    const message = describeResponse(response, json, 'xAI 刷新令牌失败', secrets)
    if (error !== null && TERMINAL_REFRESH_ERRORS.has(error)) return { ok: false, kind: 'needs-login', status, error, message }
    const challenge = status === 403 && response.headers.get('cf-mitigated') === 'challenge'
    const html = error === null && looksLikeHtml(response.headers, response.text)
    if (status === 429 || status >= 500 || challenge || html) {
      const after = retryAfterMs(response.headers)
      return { ok: false, kind: 'retry', status, error, message, ...(after === undefined ? {} : { retryAfterMs: after }) }
    }
    return { ok: false, kind: 'unknown', status, error, message }
  }
  if (json === null) return { ok: false, kind: 'unknown', status, error: null, message: 'xAI 刷新令牌的响应不是 JSON' }
  const rotated = tokenLike(json.refresh_token) ? json.refresh_token : null
  if (!tokenLike(json.access_token)) {
    return { ok: false, kind: 'unknown', status, error: null, message: 'xAI 刷新令牌的响应里没有可用的 access_token', ...(rotated === null ? {} : { refreshToken: rotated }) }
  }
  return {
    ok: true,
    accessToken: json.access_token,
    refreshToken: rotated,
    idToken: typeof json.id_token === 'string' ? json.id_token : null,
    expiresAt: expiresAtFrom({ expiresIn: json.expires_in, accessToken: json.access_token, now: now() }),
  }
}

// ── 登录驱动（与 providers/runtime/login.js 的驱动同形，host/login.js 原样可用） ──────

/**
 * Grok 原生设备码登录。面板拿到链接与码（码同时也在链接的 user_code 参数里），用户在浏览器里同意，这里自己轮询。
 * 成功时 secret 是凭据包，由调用方存进 DSH 凭据库；不写日志、不进状态文件、不发给浏览器。
 * @param {Omit<Parameters<typeof startDeviceLogin>[0], 'onCode' | 'signal'>} options
 * @param {(patch: import('../runtime/login.js').LoginPatch) => void} update
 * @returns {import('../runtime/login.js').LoginDriver}
 */
export function grokDeviceLogin(options, update) {
  const controller = new AbortController()
  /** @type {Promise<import('../runtime/login.js').LoginResult>} */
  const done = startDeviceLogin({
    ...options,
    signal: controller.signal,
    onCode: (code) => update({ state: 'pending', url: code.url, userCode: code.userCode, needsCode: false, message: null }),
  }).then((outcome) => {
    if (outcome.ok) return { ok: true, secret: outcome.bundle, account: outcome.email === null ? {} : { email: outcome.email } }
    return { ok: false, state: outcome.outcome === 'cancelled' ? 'cancelled' : 'failed', message: outcome.message }
  }, (/** @type {any} */ error) => ({ ok: false, state: 'failed', message: '登录出错：' + String(error?.message ?? error) }))
  return {
    done,
    cancel() { controller.abort() },
  }
}
