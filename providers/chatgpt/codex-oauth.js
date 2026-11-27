// providers/chatgpt/codex-oauth：ChatGPT「常规登录」——用 Codex 客户端自己的 OAuth client 登录、换令牌、刷新、注销。
//
// 主人的原话是「常规登录（opencode OpenClaw的那种）」。它和 Grok 一样，是「只走官方 runtime」之外主人批准的原生接入：
// 登录、刷新都由插件自己完成，不经官方 codex 进程，不读 ~/.codex。线上约定见 docs/reference/chatgpt-native-wire.md 第 4.1、4.2 节。
//
// 两种登录，都是 providers/runtime/login.js 的驱动形状，host/login.js 原样可用：
//   - codexBrowserLogin（「OAuth 登录」）：给出授权页链接。浏览器在别的机器上，授权后停在打不开的
//     http://localhost:1455/auth/callback?…；用户把整段地址（或只是其中的授权码）贴回面板，这里校验 state、自己换令牌。
//     本机不监听 1455：devbox 上官方 codex 登录会占这个端口并向占用者发 /cancel，浏览器又在别处（契约 4.1 第 3 步）。
//   - codexDeviceLogin（「设备码登录」）：申请用户码，面板显示链接与码，按间隔轮询，拿到授权码再换令牌。
// 刷新：refreshCodexTokens 只发一次请求，把失败分成三类；单飞、写回、冷却在 tokens.js。
//
// fetch、时钟、sleep、随机数、定时器都可以注入；这里不碰存储、不写日志。
// 令牌、授权码、PKCE verifier、device_auth_id 只出现在返回值里（凭据包字符串），任何消息文字里都不带。
// 换令牌、刷新、注销失败的消息只由固定文案、HTTP 状态和错误码（过 ERROR_CODE_SHAPE）组成，不带服务端原文（契约 3.1 第 10 步）。
// 设备码申请与轮询失败时带服务端自己的话（如实告诉用户为什么不行），先抹掉设备码、去掉控制字符、截短。
// 每个响应体都在同一处读完或取消，读的时候有上限；不跟随重定向。
import { Buffer } from 'node:buffer'
import { createHash, randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import os from 'node:os'
import { callbackPath } from '../runtime/login.js'

export const OPENAI_ISSUER = 'https://auth.openai.com'
// Codex CLI 的公开客户端（没有 client secret）。OpenCode、OpenClaw、Pi、Cline 的常规登录都用它。
export const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
// 与 OpenCode、OpenClaw 相同的四个基本 scope（Codex 自己另要两个 connectors scope，用不到）。
export const CODEX_SCOPES = Object.freeze(['openid', 'profile', 'email', 'offline_access'])
// Codex client 的回调允许名单里有它（第三方实现都用这一个，pydantic-ai 说是精确匹配）。授权与换令牌必须用同一个字符串。
export const CODEX_REDIRECT_URI = 'http://localhost:1455/auth/callback'
/** 贴回地址要对上的回环目标（providers/runtime/login.js 的 callbackPath 用）。 */
export const CODEX_REDIRECT_TARGET = Object.freeze({ host: 'localhost', port: 1455, path: '/auth/callback' })
// originator 写本插件自己的名字（OpenCode、OpenClaw、Pi、Cline 都写自己的）。
export const CODEX_ORIGINATOR = 'forge_subscription'

export const AUTH_TIMEOUT_MS = 30_000
export const AUTH_MAX_BODY_BYTES = 1024 * 1024
export const REVOKE_TIMEOUT_MS = 10_000
// 浏览器登录等贴回最多 10 分钟（同 OpenCode）；设备码 15 分钟（同 Codex）。
export const BROWSER_LOGIN_TTL_MS = 10 * 60_000
export const DEVICE_LOGIN_TTL_MS = 15 * 60_000
// 既没有 expires_in、access token 里也读不出 exp：照 Codex，距这次拿到令牌 8 天再刷新（401 之后另有强制刷新兜底）。
export const FALLBACK_LIFETIME_MS = 8 * 86_400_000

const DEFAULT_INTERVAL_MS = 5_000
const MIN_INTERVAL_MS = 1_000
const MAX_INTERVAL_MS = 60_000
const SLOW_DOWN_STEP_MS = 5_000
// 轮询中连续这么多次 5xx / 429 / 断网才算失败：用户可能已经在验证页输了码，一次抖动不该让登录作废。
const MAX_TRANSIENT_POLLS = 3
const RETRY_AFTER_CAP_MS = 120_000
const REVOKE_ATTEMPTS = 3
const REVOKE_BUDGET_MS = 30_000
const MAX_TOKEN_LENGTH = 16_384
const MAX_ID_TOKEN_LENGTH = 65_536
const MAX_BUNDLE_LENGTH = 160_000
const MAX_PASTE_LENGTH = 8_192
const TOKEN_SHAPE = /^[\x21-\x7e]+$/
// 错误码只有过了这个形状才会出现在消息与结果里。
const ERROR_CODE_SHAPE = /^[a-z0-9_]{1,64}$/
// 授权码：可见 ASCII 里 URL 安全的那些字符（单独贴回时用它判断「这像一个授权码」）。
const CODE_SHAPE = /^[A-Za-z0-9._~+/=-]{8,4096}$/
const ORIGINATOR_SHAPE = /^[A-Za-z0-9_.-]{1,64}$/
const AUTH_CLAIMS = 'https://api.openai.com/auth'
const PROFILE_CLAIMS = 'https://api.openai.com/profile'

// 刷新时这些错误码说明 refresh token 已经不能用了（不论 HTTP 状态）。另有 HTTP 401、以及 400 + invalid_grant。
const DEAD_REFRESH_CODES = new Set(['refresh_token_expired', 'refresh_token_reused', 'refresh_token_invalidated', 'invalid_refresh_token'])
// 设备码轮询回 403 / 404 一律算「还在等」（Codex、OpenClaw、Pi、OpenCode 都这样），不看错误码；
// 只有别的状态（比如 OpenClaw 见到的 401 access_denied）上，错误码明说不允许或被拒才结束登录。
const TERMINAL_DEVICE_CODE = /disabled|not_enabled|not_allowed|unsupported_country|denied/
const PENDING_DEVICE_CODES = new Set(['authorization_pending', 'deviceauth_authorization_pending'])

/**
 * 常规登录存进 DSH 凭据库的凭据（JSON 字符串形式叫「凭据包」）。
 * chatgptAccountId 是每个请求的 chatgpt-account-id 头；chatgptUserId 与它一起认人（重新登录时核对）。
 * idToken 照 Codex 存着（常规线的 ID token 不进任何地址），刷新给了新的且身份对得上才换。
 * @typedef {{
 *   v: 1, kind: 'codex',
 *   chatgptAccountId: string, chatgptUserId: string | null, plan: string | null, email: string | null,
 *   accessToken: string, refreshToken: string, idToken: string | null,
 *   expiresAt: number, lastRefresh: number,
 * }} CodexBundle
 *
 * @typedef {{ chatgptAccountId: string | null, chatgptUserId: string | null, plan: string | null, email: string | null, fedramp: boolean }} CodexIdentity
 * @typedef {{ chatgptAccountId?: string | null, chatgptUserId?: string | null, email?: string | null }} ExpectedIdentity
 *   重新登录时这个账号原来是谁：给了 id 就比 id；只有邮箱（经官方 codex 登录的旧记录）才比邮箱。
 * @typedef {{ accessToken: string, refreshToken: string, idToken: string, expiresAt: number }} CodexTokens
 *
 * @typedef {(input: string, init: RequestInit) => Promise<Response>} FetchLike
 * @typedef {(ms: number, signal?: AbortSignal) => Promise<void>} SleepLike
 *
 * @typedef {{ ok: true, tokens: CodexTokens }
 *   | { ok: false, kind: 'cancelled' | 'rejected' | 'retry' | 'unknown', status: number | null, error: string | null, message: string }} ExchangeResult
 *   rejected：授权端点明确拒绝（4xx，多半是 invalid_grant：码过期、已用过、与 verifier 对不上）。
 *
 * @typedef {{ ok: true, tokens: CodexTokens }
 *   | { ok: false, outcome: 'disabled' | 'denied' | 'expired' | 'cancelled' | 'failed', message: string, status?: number, error?: string }} DeviceLoginOutcome
 *
 * @typedef {{ ok: true, accessToken: string, refreshToken: string | null, idToken: string | null, expiresAt: number }
 *   | { ok: false, kind: 'needs-login' | 'retry' | 'unknown', status: number | null, error: string | null, message: string, retryAfterMs?: number, refreshToken?: string }} RefreshResult
 *
 * @typedef {{ ok: true } | { ok: false, confirmed: false, status: number | null, error: string | null, message: string }} RevokeResult
 *
 * @typedef {{ ok: true, code: string, stateChecked: boolean }
 *   | { ok: false, reason: 'empty' | 'not-redirect' | 'sign-in-page' | 'wrong-state' | 'no-code' | 'bad-code' }
 *   | { ok: false, reason: 'provider-error', error: string | null }} PastedCallback
 *   stateChecked：贴回里带着 state 并且对上了；只贴了授权码时为 false（这时把它绑到这次登录的是 PKCE：只有这次的 verifier 换得动它）。
 */

// ── 小工具 ────────────────────────────────────────────────────────────────────

/** @param {unknown} value @returns {Record<string, unknown> | null} */
const record = (value) => (value !== null && typeof value === 'object' && !Array.isArray(value) ? /** @type {Record<string, unknown>} */ (value) : null)

/** @param {unknown} value @param {number} max */
const shortString = (value, max) => (typeof value === 'string' && value.trim() !== '' && value.length <= max ? value.trim() : null)

/** 令牌要能原样放进请求头或请求体：可见 ASCII、长度有限。 @param {unknown} value @param {number} [max] @returns {value is string} */
const tokenLike = (value, max = MAX_TOKEN_LENGTH) => typeof value === 'string' && value.length > 0 && value.length <= max && TOKEN_SHAPE.test(value)

/** 能放进请求头的 id（账号 id、用户 id）：可见 ASCII、不超过 256 字。 @param {unknown} value */
const headerId = (value) => (tokenLike(value, 256) ? value : null)

/** 错误码：小写后过形状检查，不合格返回 null（不让服务端的任意文字借错误码混进消息）。 @param {unknown} value */
export function safeErrorCode(value) {
  if (typeof value !== 'string') return null
  const code = value.trim().toLowerCase()
  return ERROR_CODE_SHAPE.test(code) ? code : null
}

/** 正的秒数（数字或数字字符串）→ 毫秒；不合格返回 null。 @param {unknown} value */
function positiveSeconds(value) {
  const seconds = typeof value === 'number' ? value : (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : Number.NaN)
  return Number.isFinite(seconds) && seconds > 0 && seconds < 10 * 365 * 86400 ? Math.round(seconds * 1000) : null
}

/**
 * 服务端给的文字：去掉控制字符、抹掉其中出现的任何秘密、截短。只在设备码的申请与轮询里用。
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

/** 带取消的等待；监听在结束时摘掉。 @type {SleepLike} */
export function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 校验 issuer：只认 https://auth.openai.com；另外允许 http 的 127.0.0.1 / localhost，给本机的假服务器用。
 * @param {string | undefined} value
 */
export function resolveIssuer(value) {
  if (value === undefined) return OPENAI_ISSUER
  let url
  try { url = new URL(value) } catch { throw new TypeError('OpenAI issuer 不是合法地址') }
  const trusted = url.protocol === 'https:' && url.hostname === 'auth.openai.com' && url.port === ''
  const local = url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
  if ((!trusted && !local) || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || url.pathname.replace(/\/+$/, '') !== '') {
    throw new TypeError('OpenAI issuer 只能是 https://auth.openai.com')
  }
  return url.origin
}

/** originator 头与授权地址参数：本插件自己的名字，形状受限。 @param {string | undefined} value */
function resolveOriginator(value) {
  if (value === undefined) return CODEX_ORIGINATOR
  if (!ORIGINATOR_SHAPE.test(value)) throw new TypeError('originator 只能由字母、数字、下划线、点、连字符组成')
  return value
}

const PACKAGE_VERSION = (() => {
  try {
    const version = createRequire(import.meta.url)('../../package.json').version
    return typeof version === 'string' && /^[0-9A-Za-z.+-]{1,32}$/.test(version) ? version : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

/**
 * 认证请求的 User-Agent：本插件自己的名字与版本，格式照 Codex（`名字/版本 (系统 版本; 架构)`）。
 * @param {string} [version]
 */
export function defaultUserAgent(version = PACKAGE_VERSION) {
  return `${CODEX_ORIGINATOR}/${version} (${os.type()} ${os.release()}; ${os.machine()})`.replace(/[^\x20-\x7e]/g, '')
}

/** 生成一组 PKCE：64 字节随机数的 base64url 作 verifier（同 Codex，86 字），S256 作 challenge。 @param {(size: number) => Buffer} [random] */
export function createPkce(random = randomBytes) {
  const verifier = random(64).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

/** 一次登录的 state：32 字节随机数的 base64url。 @param {(size: number) => Buffer} [random] */
export function createState(random = randomBytes) {
  return random(32).toString('base64url')
}

// ── JWT、身份与凭据包 ─────────────────────────────────────────────────────────

/**
 * 读 JWT 的载荷，不验签名（令牌直接来自令牌端点的 TLS 响应，Codex 也不验）。读不出返回 null。
 * @param {unknown} token
 * @returns {Record<string, unknown> | null}
 */
export function readJwtClaims(token) {
  if (typeof token !== 'string' || token.length > MAX_ID_TOKEN_LENGTH) return null
  const part = token.split('.')[1]
  if (part === undefined || part === '' || !/^[A-Za-z0-9_-]+={0,2}$/.test(part)) return null
  try {
    return record(JSON.parse(Buffer.from(part, 'base64url').toString('utf8')))
  } catch {
    return null
  }
}

/**
 * 身份（照 Codex 的 token_data.rs）：`https://api.openai.com/auth` 里的 chatgpt_account_id、chatgpt_user_id（没有就 user_id）、
 * chatgpt_plan_type、chatgpt_account_is_fedramp；邮箱取 email 或 `https://api.openai.com/profile`.email。先看 id_token，再看 access token。
 * @param {{ idToken?: string | null, accessToken?: string | null }} tokens
 * @returns {CodexIdentity}
 */
export function identityFromTokens(tokens) {
  const id = readJwtClaims(tokens.idToken) ?? {}
  const access = readJwtClaims(tokens.accessToken) ?? {}
  const idAuth = record(id[AUTH_CLAIMS]) ?? {}
  const accessAuth = record(access[AUTH_CLAIMS]) ?? {}
  const pick = (/** @type {(claims: Record<string, unknown>) => unknown} */ read, /** @type {(value: unknown) => string | null} */ check) => check(read(idAuth)) ?? check(read(accessAuth))
  return {
    chatgptAccountId: pick((claims) => claims.chatgpt_account_id, headerId),
    chatgptUserId: pick((claims) => claims.chatgpt_user_id, headerId) ?? pick((claims) => claims.user_id, headerId),
    plan: pick((claims) => claims.chatgpt_plan_type, (value) => shortString(value, 64)),
    email: shortString(id.email, 320) ?? shortString(record(id[PROFILE_CLAIMS])?.email, 320) ?? shortString(access.email, 320) ?? shortString(record(access[PROFILE_CLAIMS])?.email, 320),
    fedramp: idAuth.chatgpt_account_is_fedramp === true || accessAuth.chatgpt_account_is_fedramp === true,
  }
}

/**
 * 是不是同一个人（重新登录时用）。给了 id 就比 id：chatgpt_account_id 与 chatgpt_user_id 中给了的每一个都要相等；
 * 没给用户 id 时邮箱也要相等（不区分大小写）。只给了邮箱（经官方 codex 登录的旧记录）就只比邮箱。什么都没给算不是。
 * @param {ExpectedIdentity | null | undefined} expected @param {{ chatgptAccountId?: string | null, chatgptUserId?: string | null, email?: string | null } | null | undefined} actual
 */
export function sameIdentity(expected, actual) {
  if (expected === null || expected === undefined || actual === null || actual === undefined) return false
  const given = (/** @type {unknown} */ value) => typeof value === 'string' && value !== ''
  const sameEmail = () => typeof actual.email === 'string' && typeof expected.email === 'string' && actual.email.toLowerCase() === expected.email.toLowerCase()
  if (given(expected.chatgptAccountId) || given(expected.chatgptUserId)) {
    if (given(expected.chatgptAccountId) && expected.chatgptAccountId !== actual.chatgptAccountId) return false
    if (given(expected.chatgptUserId)) return expected.chatgptUserId === actual.chatgptUserId
    return given(expected.email) ? sameEmail() : true
  }
  return given(expected.email) && sameEmail()
}

/**
 * access token 何时过期（毫秒时间戳）：先用 expires_in，再用 access token 的 exp，都没有就按 FALLBACK_LIFETIME_MS 估。
 * @param {{ expiresIn: unknown, accessToken: string, now: number }} input
 */
export function expiresAtFrom(input) {
  const lifetime = positiveSeconds(input.expiresIn)
  if (lifetime !== null) return input.now + lifetime
  const exp = readJwtClaims(input.accessToken)?.exp
  if (typeof exp === 'number' && Number.isFinite(exp) && exp > 0) return Math.round(exp * 1000)
  return input.now + FALLBACK_LIFETIME_MS
}

/** @param {unknown} value */
const optionalString = (value) => (value === null || value === undefined ? null : (typeof value === 'string' ? value : undefined))

/**
 * 凭据包 → JSON 字符串。字段不合格时抛 TypeError，消息里不带任何值。
 * @param {Omit<CodexBundle, 'v' | 'kind' | 'lastRefresh'> & { lastRefresh?: number }} fields
 */
export function buildCodexBundle(fields) {
  if (!tokenLike(fields.accessToken) || !tokenLike(fields.refreshToken) || typeof fields.expiresAt !== 'number' || !Number.isFinite(fields.expiresAt)) {
    throw new TypeError('ChatGPT 凭据缺少令牌或过期时间')
  }
  if (headerId(fields.chatgptAccountId) === null) throw new TypeError('ChatGPT 凭据缺少账号 id')
  if (fields.idToken !== null && fields.idToken !== undefined && !tokenLike(fields.idToken, MAX_ID_TOKEN_LENGTH)) throw new TypeError('ChatGPT 凭据里的 id_token 格式不对')
  const lastRefresh = fields.lastRefresh ?? 0
  if (typeof lastRefresh !== 'number' || !Number.isFinite(lastRefresh)) throw new TypeError('ChatGPT 凭据的刷新时间不对')
  const text = (/** @type {unknown} */ value, /** @type {number} */ max) => (typeof value === 'string' && value !== '' && value.length <= max ? value : null)
  return JSON.stringify({
    v: 1,
    kind: 'codex',
    chatgptAccountId: fields.chatgptAccountId,
    chatgptUserId: headerId(fields.chatgptUserId),
    plan: text(fields.plan, 64),
    email: text(fields.email, 320),
    accessToken: fields.accessToken,
    refreshToken: fields.refreshToken,
    idToken: fields.idToken ?? null,
    expiresAt: fields.expiresAt,
    lastRefresh,
  })
}

/**
 * JSON 字符串 → 凭据包；形状不对返回 null（不抛错，免得错误里带出内容）。
 * @param {unknown} text
 * @returns {CodexBundle | null}
 */
export function parseCodexBundle(text) {
  if (typeof text !== 'string' || text.length > MAX_BUNDLE_LENGTH) return null
  let value
  try { value = record(JSON.parse(text)) } catch { return null }
  if (value === null || value.v !== 1 || value.kind !== 'codex' || !tokenLike(value.accessToken) || !tokenLike(value.refreshToken)) return null
  if (typeof value.expiresAt !== 'number' || !Number.isFinite(value.expiresAt)) return null
  if (typeof value.lastRefresh !== 'number' || !Number.isFinite(value.lastRefresh)) return null
  if (headerId(value.chatgptAccountId) === null) return null
  const userId = optionalString(value.chatgptUserId)
  const plan = optionalString(value.plan)
  const email = optionalString(value.email)
  const idToken = optionalString(value.idToken)
  if (userId === undefined || plan === undefined || email === undefined || idToken === undefined) return null
  if (userId !== null && headerId(userId) === null) return null
  if (idToken !== null && !tokenLike(idToken, MAX_ID_TOKEN_LENGTH)) return null
  return {
    v: 1, kind: 'codex',
    chatgptAccountId: /** @type {string} */ (value.chatgptAccountId), chatgptUserId: userId, plan, email,
    accessToken: value.accessToken, refreshToken: value.refreshToken, idToken,
    expiresAt: value.expiresAt, lastRefresh: value.lastRefresh,
  }
}

/**
 * 凭据包里的身份（不含任何令牌），给宿主做去重、重新登录核对、面板显示用。读不出返回 null。
 * @param {unknown} text
 */
export function identityOfBundle(text) {
  const bundle = parseCodexBundle(text)
  if (bundle === null) return null
  return { chatgptAccountId: bundle.chatgptAccountId, chatgptUserId: bundle.chatgptUserId, plan: bundle.plan, email: bundle.email }
}

/**
 * 刷新得到的新令牌并进凭据包：没给新 refresh token 就沿用旧的。新 id_token 的账号 id 与用户 id 对得上才采纳（顺带更新套餐与邮箱）；
 * 对不上就不动身份，warning 里说明（身份只在登录时定）。
 * @param {CodexBundle} bundle @param {Extract<RefreshResult, { ok: true }>} result @param {number} at
 * @returns {{ bundle: CodexBundle, warning?: string }}
 */
export function applyRefresh(bundle, result, at) {
  let { idToken, plan, email } = bundle
  /** @type {string | undefined} */
  let warning
  if (result.idToken !== null) {
    const next = identityFromTokens({ idToken: result.idToken, accessToken: result.accessToken })
    const sameAccount = next.chatgptAccountId === bundle.chatgptAccountId && (bundle.chatgptUserId === null || next.chatgptUserId === bundle.chatgptUserId)
    if (sameAccount && tokenLike(result.idToken, MAX_ID_TOKEN_LENGTH)) {
      idToken = result.idToken
      plan = next.plan ?? plan
      email = next.email ?? email
    } else if (!sameAccount) {
      warning = '刷新返回的 id_token 属于另一个账号或工作区，没有采纳，身份保持登录时的'
    }
  }
  return {
    bundle: { ...bundle, accessToken: result.accessToken, refreshToken: result.refreshToken ?? bundle.refreshToken, idToken, plan, email, expiresAt: result.expiresAt, lastRefresh: at },
    ...(warning === undefined ? {} : { warning }),
  }
}

// ── HTTP：有上限地读完或取消每个响应体 ─────────────────────────────────────────

class BodyTooLarge extends Error {}

/**
 * 读完响应体（UTF-8，严格解码），超过上限就取消并抛错。任何没读完的路径都会取消读取器。
 * @param {Response} response @param {number} maxBytes
 */
async function readBodyBounded(response, maxBytes) {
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

/**
 * @typedef {{ ok: true, status: number, headers: Headers, text: string }
 *   | { ok: false, failure: 'cancelled' | 'timeout' | 'network' | 'too-large' | 'unreadable', status?: number, headers?: Headers }} PostResult
 */

/**
 * 发一次认证请求（表单或 JSON）并读完响应体。超时与调用方的取消各自独立：超时用自己的控制器，
 * 调用方的信号只挂一个监听、结束时摘掉；不用 AbortSignal.any。从不抛错。
 * @param {{
 *   fetch: FetchLike, url: string, form?: Record<string, string>, json?: Record<string, string>,
 *   signal?: AbortSignal, timeoutMs: number, userAgent: string, originator: string,
 * }} input
 * @returns {Promise<PostResult>}
 */
async function postAuth(input) {
  const { signal } = input
  if (signal?.aborted) return { ok: false, failure: 'cancelled' }
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort(new DOMException('ChatGPT 认证请求超时', 'TimeoutError')) }, input.timeoutMs)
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
          'Content-Type': input.json !== undefined ? 'application/json' : 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          'User-Agent': input.userAgent,
          originator: input.originator,
        },
        body: input.json !== undefined ? JSON.stringify(input.json) : new URLSearchParams(input.form).toString(),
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

/** @param {string} text */
function parseJson(text) {
  try { return record(JSON.parse(text)) } catch { return null }
}

/** 错误码（照 Codex 的 oauth/error.rs）：顶层 error 是字符串，或 error.code，或顶层 code。原样返回，未经形状检查。 @param {Record<string, unknown> | null} json */
function rawErrorCode(json) {
  if (json === null) return null
  if (typeof json.error === 'string' && json.error.trim() !== '') return json.error.trim()
  const nested = record(json.error)
  if (typeof nested?.code === 'string' && nested.code.trim() !== '') return nested.code.trim()
  return typeof json.code === 'string' && json.code.trim() !== '' ? json.code.trim() : null
}

/** @param {Headers | undefined} headers @param {string} text */
const looksLikeHtml = (headers, text) => /text\/html/i.test(headers?.get('content-type') ?? '') || /<!doctype html|<html[\s>]/i.test(text)
/** @param {Headers | undefined} headers */
const isChallenge = (headers) => headers?.get('cf-mitigated') === 'challenge'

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
    default: return '连不上 auth.openai.com（' + what + '）'
  }
}

/** 固定文案 + HTTP 状态 + 错误码（已过形状检查）。 @param {string} what @param {number} status @param {string | null} code */
const statusText = (what, status, code) => what + '（HTTP ' + status + (code === null ? '' : '，' + code) + '）'

/**
 * 服务端自己的话（只在设备码流程里用）：error.message、error_description、message、错误码；网页只说是网页。
 * @param {{ headers: Headers, text: string }} response @param {Record<string, unknown> | null} json @param {Array<string | null | undefined>} secrets
 */
function serverWords(response, json, secrets) {
  const nested = record(json?.error)
  const own = [nested?.message, json?.error_description, json?.message, rawErrorCode(json)].find((value) => typeof value === 'string' && value.trim() !== '')
  const words = serverText(own, secrets)
  if (words !== null) return words
  if (isChallenge(response.headers)) return 'auth.openai.com 返回了 Cloudflare 挑战页'
  if (looksLikeHtml(response.headers, response.text)) return 'auth.openai.com 返回了网页而不是 JSON'
  return serverText(response.text.split('\n')[0], secrets)
}

/** @param {string} prefix @param {string | null} words */
const withWords = (prefix, words) => (words === null ? prefix : prefix + '：' + words)

// ── 授权地址与贴回 ────────────────────────────────────────────────────────────

/**
 * 授权地址（契约 4.1）：Codex client、四个基本 scope、PKCE S256、state，外加 Codex 同意页要的
 * id_token_add_organizations、codex_cli_simplified_flow 和本插件的 originator。不带 nonce、resource、id_token_hint。
 * @param {{ challenge: string, state: string, originator?: string, issuer?: string }} input
 */
export function buildAuthorizeUrl(input) {
  const url = new URL(resolveIssuer(input.issuer) + '/oauth/authorize')
  for (const [key, value] of Object.entries({
    response_type: 'code',
    client_id: CODEX_CLIENT_ID,
    redirect_uri: CODEX_REDIRECT_URI,
    scope: CODEX_SCOPES.join(' '),
    code_challenge: input.challenge,
    code_challenge_method: 'S256',
    state: input.state,
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
    originator: resolveOriginator(input.originator),
  })) url.searchParams.set(key, value)
  return url.toString()
}

/** 贴回被拒时给面板的话：固定文案，不带贴回的任何部分。 */
export const PASTE_MESSAGES = Object.freeze({
  'empty': '贴回的内容是空的',
  'not-redirect': '贴回的不是这次登录的回调地址',
  'sign-in-page': '贴回的是授权页本身的地址：请先在浏览器里完成授权，再贴回最后停下的那一页的地址',
  'wrong-state': '这不是这次登录的回调地址（state 对不上，可能来自另一次登录）',
  'no-code': '贴回的地址里没有授权码',
  'bad-code': '贴回的授权码格式不对',
})

/**
 * 解析用户贴回的东西。认四种写法：浏览器最后停下的完整地址（必须是这次登录的回调目标：http、回环主机、端口与路径相同）、
 * 它的查询串（以 code= / state= / error= 开头）、`code#state`、单独的授权码。
 * 顺序照 Codex 与官方：先核 state（缺或不等就只拒绝这一次贴回，即使带着 error 也不结束登录），再看 error，再取 code。
 * 单独的授权码没有 state 可核，把它绑到这次登录的是 PKCE（只有这次的 verifier 换得动它）。从不抛错。
 * @param {unknown} pasted
 * @param {{ state: string, issuer?: string }} expected
 * @returns {PastedCallback}
 */
export function parsePastedCallback(pasted, expected) {
  try {
    if (typeof pasted !== 'string') return { ok: false, reason: 'empty' }
    const text = pasted.trim()
    if (text === '') return { ok: false, reason: 'empty' }
    if (text.length > MAX_PASTE_LENGTH || /[\s\0]/.test(text)) return { ok: false, reason: 'not-redirect' }
    /** @type {URLSearchParams} */
    let params
    // 带「协议:」的按地址读（授权码里没有冒号）。
    if (/^[a-z][a-z0-9+.-]*:/i.test(text)) {
      /** @type {URL} */
      let url
      try { url = new URL(text) } catch { return { ok: false, reason: 'not-redirect' } }
      const signIn = new URL(resolveIssuer(expected.issuer) + '/oauth/authorize')
      if (url.origin === signIn.origin && url.pathname === signIn.pathname) return { ok: false, reason: 'sign-in-page' }
      const path = callbackPath(text, CODEX_REDIRECT_TARGET)
      if (path === null) return { ok: false, reason: 'not-redirect' }
      params = new URL(path, 'http://localhost').searchParams
    } else if (/^\??(?:code|state|error|scope)=/.test(text)) {
      params = new URLSearchParams(text.replace(/^\?/, ''))
    } else {
      const parts = text.split('#')
      if (parts.length > 2 || !CODE_SHAPE.test(parts[0])) return { ok: false, reason: 'not-redirect' }
      if (parts.length === 2) return parts[1] === expected.state ? { ok: true, code: parts[0], stateChecked: true } : { ok: false, reason: 'wrong-state' }
      return { ok: true, code: parts[0], stateChecked: false }
    }
    const state = params.get('state')
    if (state === null || state !== expected.state) return { ok: false, reason: 'wrong-state' }
    const error = params.get('error')
    if (error !== null) return { ok: false, reason: 'provider-error', error: safeErrorCode(error) }
    const code = params.get('code')
    if (code === null || code === '') return { ok: false, reason: 'no-code' }
    if (!CODE_SHAPE.test(code)) return { ok: false, reason: 'bad-code' }
    return { ok: true, code, stateChecked: true }
  } catch {
    return { ok: false, reason: 'not-redirect' }
  }
}

/** state 对上而回调带着 error 时结束登录的话：只认过了形状检查的错误码，不显示 error_description。 @param {string | null} code */
export function providerErrorText(code) {
  if (code === 'access_denied') return '在授权页选择了不授权'
  return code === null ? 'ChatGPT 拒绝了这次登录' : 'ChatGPT 拒绝了这次登录（' + code + '）'
}

// ── 换令牌 ────────────────────────────────────────────────────────────────────

/**
 * 授权码 → 令牌（表单 POST /oauth/token；契约 4.1 第 4 步）。只发一次：响应超时可能意味着码已经被用掉，再发只会失败。
 * 响应必须同时有 id_token、access_token、refresh_token（同 Codex）。从不抛错。
 * @param {{
 *   code: string, verifier: string, redirectUri: string,
 *   fetch?: FetchLike, now?: () => number, signal?: AbortSignal, timeoutMs?: number,
 *   issuer?: string, userAgent?: string, originator?: string,
 * }} options
 * @returns {Promise<ExchangeResult>}
 */
export async function exchangeCode(options) {
  const fetch = options.fetch ?? globalThis.fetch
  const now = options.now ?? Date.now
  const what = 'ChatGPT 换取令牌'
  const response = await postAuth({
    fetch,
    url: resolveIssuer(options.issuer) + '/oauth/token',
    form: { grant_type: 'authorization_code', client_id: CODEX_CLIENT_ID, code: options.code, redirect_uri: options.redirectUri, code_verifier: options.verifier },
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? AUTH_TIMEOUT_MS,
    userAgent: options.userAgent ?? defaultUserAgent(),
    originator: resolveOriginator(options.originator),
  })
  if (!response.ok) {
    return { ok: false, kind: response.failure === 'cancelled' ? 'cancelled' : 'unknown', status: response.status ?? null, error: null, message: transportText(response.failure, what) }
  }
  const json = parseJson(response.text)
  const raw = rawErrorCode(json)
  const error = safeErrorCode(raw)
  const status = response.status
  if (status < 200 || status >= 300 || raw !== null) {
    const message = statusText(what + '失败', status, error)
    if (status === 429 || status >= 500 || isChallenge(response.headers) || (raw === null && looksLikeHtml(response.headers, response.text))) return { ok: false, kind: 'retry', status, error, message }
    if (status >= 400 && status < 500) return { ok: false, kind: 'rejected', status, error, message }
    return { ok: false, kind: 'unknown', status, error, message }
  }
  if (json === null) return { ok: false, kind: 'unknown', status, error: null, message: what + '的响应不是 JSON 对象' }
  const missing = [['access_token', tokenLike(json.access_token)], ['refresh_token', tokenLike(json.refresh_token)], ['id_token', tokenLike(json.id_token, MAX_ID_TOKEN_LENGTH)]].filter(([, ok]) => !ok).map(([name]) => name)
  if (missing.length > 0) return { ok: false, kind: 'unknown', status, error: null, message: what + '的响应不完整（缺 ' + missing.join('、') + '）' }
  const accessToken = /** @type {string} */ (json.access_token)
  return {
    ok: true,
    tokens: {
      accessToken,
      refreshToken: /** @type {string} */ (json.refresh_token),
      idToken: /** @type {string} */ (json.id_token),
      expiresAt: expiresAtFrom({ expiresIn: json.expires_in, accessToken, now: now() }),
    },
  }
}

// ── 刷新与注销 ────────────────────────────────────────────────────────────────

/**
 * 发一次刷新请求（不重试；照 Codex 发 JSON，键按字母序），把结果分成三类（契约 4.2）：
 *   - needs-login：HTTP 401；400 + invalid_grant；refresh_token_expired / reused / invalidated、invalid_refresh_token（任何状态）。
 *     其中 refresh_token_reused 交给调用方先重读存储再定（tokens.js）。
 *   - retry：429、5xx、Cloudflare 挑战页、网页——服务端明确没处理，凭据保留，稍后再试。
 *   - unknown：断网、超时、读不出的响应、其它 4xx、200 但没有 access token——不知道 refresh token 有没有被用掉，
 *     凭据照样保留（手里没有更好的），由下一次的回答来判断。
 * 错误码可能在 error（字符串）、error.code 或顶层 code。消息只由固定文案、状态与错误码组成。
 * 200 里有新的 refresh token 但没有能用的 access token 时，结果里带上它：旧的那把可能已经作废，必须先存下来。
 * @param {{
 *   refreshToken: string,
 *   fetch?: FetchLike, now?: () => number, timeoutMs?: number,
 *   issuer?: string, userAgent?: string, originator?: string,
 * }} options
 * @returns {Promise<RefreshResult>}
 */
export async function refreshCodexTokens(options) {
  const fetch = options.fetch ?? globalThis.fetch
  const now = options.now ?? Date.now
  const what = 'ChatGPT 刷新令牌'
  const response = await postAuth({
    fetch,
    url: resolveIssuer(options.issuer) + '/oauth/token',
    json: { client_id: CODEX_CLIENT_ID, grant_type: 'refresh_token', refresh_token: options.refreshToken },
    timeoutMs: options.timeoutMs ?? AUTH_TIMEOUT_MS,
    userAgent: options.userAgent ?? defaultUserAgent(),
    originator: resolveOriginator(options.originator),
  })
  if (!response.ok) return { ok: false, kind: 'unknown', status: response.status ?? null, error: null, message: transportText(response.failure, what) }
  const json = parseJson(response.text)
  const raw = rawErrorCode(json)
  const error = safeErrorCode(raw)
  const status = response.status
  if (status < 200 || status >= 300 || raw !== null) {
    const message = statusText(what + '失败', status, error)
    const lower = raw?.toLowerCase() ?? null
    if (status === 401 || (lower !== null && DEAD_REFRESH_CODES.has(lower)) || (status === 400 && lower === 'invalid_grant')) return { ok: false, kind: 'needs-login', status, error, message }
    if (status === 429 || status >= 500 || isChallenge(response.headers) || (raw === null && looksLikeHtml(response.headers, response.text))) {
      const after = retryAfterMs(response.headers)
      return { ok: false, kind: 'retry', status, error, message, ...(after === undefined ? {} : { retryAfterMs: after }) }
    }
    return { ok: false, kind: 'unknown', status, error, message }
  }
  if (json === null) return { ok: false, kind: 'unknown', status, error: null, message: what + '的响应不是 JSON 对象' }
  const rotated = tokenLike(json.refresh_token) ? json.refresh_token : null
  if (!tokenLike(json.access_token)) {
    return { ok: false, kind: 'unknown', status, error: null, message: what + '的响应里没有可用的 access_token', ...(rotated === null ? {} : { refreshToken: rotated }) }
  }
  return {
    ok: true,
    accessToken: json.access_token,
    refreshToken: rotated,
    idToken: tokenLike(json.id_token, MAX_ID_TOKEN_LENGTH) ? json.id_token : null,
    expiresAt: expiresAtFrom({ expiresIn: json.expires_in, accessToken: json.access_token, now: now() }),
  }
}

/**
 * 注销一把 refresh token（照 Codex：JSON POST /oauth/revoke，`{ client_id, token, token_type_hint }`）。
 * 成功是任何 2xx。断网、超时、5xx 退避重试（最多 3 次、总共不超过 30 秒），4xx 不重试（契约 3.2，常规线照用）。
 * 没能确认时 ok 为 false：调用方照样清掉本地凭据，并如实告诉用户远端没有确认。从不抛错。
 * @param {{
 *   refreshToken: string,
 *   fetch?: FetchLike, sleep?: SleepLike, monotonic?: () => number, signal?: AbortSignal,
 *   timeoutMs?: number, attempts?: number, budgetMs?: number,
 *   issuer?: string, userAgent?: string, originator?: string,
 * }} options
 * @returns {Promise<RevokeResult>}
 */
export async function revokeCodexToken(options) {
  const fetch = options.fetch ?? globalThis.fetch
  const sleep = options.sleep ?? abortableSleep
  const monotonic = options.monotonic ?? (() => performance.now())
  const attempts = options.attempts ?? REVOKE_ATTEMPTS
  const budgetMs = options.budgetMs ?? REVOKE_BUDGET_MS
  const issuer = resolveIssuer(options.issuer)
  const userAgent = options.userAgent ?? defaultUserAgent()
  const originator = resolveOriginator(options.originator)
  const what = '注销 ChatGPT 登录'
  const unconfirmed = (/** @type {number | null} */ status, /** @type {string | null} */ error, /** @type {string} */ detail) => /** @type {RevokeResult} */ ({ ok: false, confirmed: false, status, error, message: '远端没有确认注销（' + detail + '），本地凭据照样清掉' })
  const began = monotonic()
  /** @type {RevokeResult} */
  let last = unconfirmed(null, null, '没有发出请求')
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const remaining = budgetMs - (monotonic() - began)
    if (remaining <= 0 || options.signal?.aborted) break
    const response = await postAuth({
      fetch, url: issuer + '/oauth/revoke',
      json: { client_id: CODEX_CLIENT_ID, token: options.refreshToken, token_type_hint: 'refresh_token' },
      signal: options.signal, timeoutMs: Math.min(options.timeoutMs ?? REVOKE_TIMEOUT_MS, remaining), userAgent, originator,
    })
    if (response.ok && response.status >= 200 && response.status < 300) return { ok: true }
    if (!response.ok) {
      last = unconfirmed(response.status ?? null, null, transportText(response.failure, what))
      if (response.failure === 'cancelled') break
    } else {
      const error = safeErrorCode(rawErrorCode(parseJson(response.text)))
      last = unconfirmed(response.status, error, statusText(what + '失败', response.status, error))
      if (response.status < 500) break
    }
    if (attempt === attempts) break
    const wait = 1000 * 2 ** (attempt - 1)
    if (budgetMs - (monotonic() - began) - wait <= 0) break
    try { await sleep(wait, options.signal) } catch { break }
  }
  return last
}

// ── 设备码登录 ────────────────────────────────────────────────────────────────

/**
 * 设备码登录（契约 4.1「设备码」）：申请用户码 → 经 onCode 报出验证页与码 → 按间隔轮询，直到拿到授权码、被拒、过期、取消或失败，
 * 再用服务端给的 code_verifier 换令牌（redirect_uri 是 issuer 下的 /deviceauth/callback）。
 * 申请用户码只带 client_id、不带任何身份：它回 404 说明这个服务端没开设备码登录，与账号无关。
 * 轮询回 403 / 404 都算还在等（同 Codex）；错误码明说不允许或被拒时如实失败，带上服务端自己的话。
 * 第一次轮询前先等一个间隔；slow_down 加 5 秒；截止时间用单调时钟。从不抛错，结果都在返回值里。
 * @param {{
 *   onCode: (code: { url: string, userCode: string, expiresInMs: number }) => void,
 *   signal?: AbortSignal,
 *   fetch?: FetchLike, now?: () => number, monotonic?: () => number, sleep?: SleepLike,
 *   timeoutMs?: number, deadlineMs?: number,
 *   issuer?: string, userAgent?: string, originator?: string,
 * }} options
 * @returns {Promise<DeviceLoginOutcome>}
 */
export async function startCodexDeviceLogin(options) {
  const fetch = options.fetch ?? globalThis.fetch
  const now = options.now ?? Date.now
  const monotonic = options.monotonic ?? (() => performance.now())
  const sleep = options.sleep ?? abortableSleep
  const timeoutMs = options.timeoutMs ?? AUTH_TIMEOUT_MS
  const deadlineMs = options.deadlineMs ?? DEVICE_LOGIN_TTL_MS
  const { signal } = options
  /** @type {DeviceLoginOutcome} */
  const cancelled = { ok: false, outcome: 'cancelled', message: '已取消' }
  /** @type {string} */
  let issuer
  /** @type {string} */
  let originator
  try {
    issuer = resolveIssuer(options.issuer)
    originator = resolveOriginator(options.originator)
  } catch (/** @type {any} */ error) {
    return { ok: false, outcome: 'failed', message: String(error?.message ?? error) }
  }
  const userAgent = options.userAgent ?? defaultUserAgent()
  const post = (/** @type {string} */ path, /** @type {Record<string, string>} */ json) => postAuth({ fetch, url: issuer + path, json, signal, timeoutMs, userAgent, originator })
  if (signal?.aborted) return cancelled

  const asked = await post('/api/accounts/deviceauth/usercode', { client_id: CODEX_CLIENT_ID })
  if (!asked.ok) return asked.failure === 'cancelled' ? cancelled : { ok: false, outcome: 'failed', message: transportText(asked.failure, '申请设备码') }
  const askedJson = parseJson(asked.text)
  const askedCode = safeErrorCode(rawErrorCode(askedJson))
  if (asked.status === 404) {
    const words = serverWords(asked, askedJson, [])
    return { ok: false, outcome: 'disabled', status: 404, ...(askedCode === null ? {} : { error: askedCode }), message: withWords('这个登录服务端没有开放设备码登录（HTTP 404），请改用「OAuth 登录」', words) }
  }
  if (asked.status < 200 || asked.status >= 300) {
    return { ok: false, outcome: 'failed', status: asked.status, ...(askedCode === null ? {} : { error: askedCode }), message: withWords(statusText('ChatGPT 设备码申请失败', asked.status, null), serverWords(asked, askedJson, [])) }
  }
  const device = readDeviceResponse(askedJson)
  if (typeof device === 'string') return { ok: false, outcome: 'failed', message: device }
  const secrets = [device.deviceAuthId]
  if (signal?.aborted) return cancelled
  const page = issuer + '/codex/device'
  try {
    options.onCode({ url: page, userCode: device.userCode, expiresInMs: deadlineMs })
  } catch {
    return { ok: false, outcome: 'failed', message: '报告设备码时出错' }
  }

  const deadline = monotonic() + deadlineMs
  /** @type {DeviceLoginOutcome} */
  const expired = { ok: false, outcome: 'expired', message: '设备码已过期：' + Math.round(deadlineMs / 60_000) + ' 分钟内没有完成授权。若在验证页输码后一直没有反应，多半是这个 ChatGPT 账号或工作区没有开设备码登录：到 ChatGPT 设置 → 安全里打开，或改用「OAuth 登录」' }
  let interval = device.intervalMs
  let transient = 0
  /** @type {{ code: string, verifier: string } | null} */
  let grant = null
  while (grant === null) {
    const wait = Math.min(interval, deadline - monotonic())
    if (wait <= 0) return expired
    try {
      await sleep(wait, signal)
    } catch {
      return signal?.aborted ? cancelled : { ok: false, outcome: 'failed', message: '等待轮询时出错' }
    }
    if (signal?.aborted) return cancelled
    if (monotonic() >= deadline) return expired

    const polled = await post('/api/accounts/deviceauth/token', { device_auth_id: device.deviceAuthId, user_code: device.userCode })
    if (!polled.ok) {
      if (polled.failure === 'cancelled') return cancelled
      if (++transient >= MAX_TRANSIENT_POLLS) return { ok: false, outcome: 'failed', message: transportText(polled.failure, '轮询登录结果') }
      continue
    }
    const json = parseJson(polled.text)
    const raw = rawErrorCode(json)
    const code = safeErrorCode(raw)
    const lower = raw?.toLowerCase() ?? null
    const words = () => serverWords(polled, json, secrets)
    const detail = (/** @type {Record<string, unknown>} */ extra) => ({ status: polled.status, ...(code === null ? {} : { error: code }), ...extra })
    if (polled.status >= 200 && polled.status < 300 && raw === null) {
      const read = readDeviceGrant(json)
      if (typeof read === 'string') return { ok: false, outcome: 'failed', message: read }
      grant = read
      break
    }
    // 403 与 404 一律是「还在等」，不看体里的码（Codex 的 poll_for_token、OpenClaw、OpenCode 都这样；真实的等待体没人见过，
    // 实测第 14 项看）：等待体里的码万一含 denied、not_allowed 之类的字样，不能第一次轮询就把登录结束掉。截止时间兜底。
    if (polled.status === 403 || polled.status === 404) {
      transient = 0
      continue
    }
    if (lower !== null && /denied/.test(lower)) return /** @type {DeviceLoginOutcome} */ ({ ok: false, outcome: 'denied', ...detail({}), message: withWords('已在验证页拒绝了这次登录', words()) })
    if (lower !== null && TERMINAL_DEVICE_CODE.test(lower)) {
      return /** @type {DeviceLoginOutcome} */ ({ ok: false, outcome: 'failed', ...detail({}), message: withWords(statusText('ChatGPT 不允许这次设备码登录', polled.status, code), words()) })
    }
    if (lower !== null && PENDING_DEVICE_CODES.has(lower)) { transient = 0; continue }
    if (lower === 'slow_down') { transient = 0; interval = Math.min(interval + SLOW_DOWN_STEP_MS, MAX_INTERVAL_MS); continue }
    if (lower === 'expired_token' || lower === 'deviceauth_expired') return { ...expired, ...detail({}) }
    // 不是 OAuth 的回答（5xx、限流、挑战页）：多半是暂时的，继续轮询；429 顺便放慢。
    if (raw === null && (polled.status === 429 || polled.status >= 500 || isChallenge(polled.headers) || looksLikeHtml(polled.headers, polled.text))) {
      if (polled.status === 429) interval = Math.min(interval + SLOW_DOWN_STEP_MS, MAX_INTERVAL_MS)
      if (++transient >= MAX_TRANSIENT_POLLS) return /** @type {DeviceLoginOutcome} */ ({ ok: false, outcome: 'failed', ...detail({}), message: withWords(statusText('ChatGPT 登录轮询失败', polled.status, null), words()) })
      continue
    }
    return /** @type {DeviceLoginOutcome} */ ({ ok: false, outcome: 'failed', ...detail({}), message: withWords(statusText('ChatGPT 设备码登录失败', polled.status, code), words()) })
  }

  const exchanged = await exchangeCode({ code: grant.code, verifier: grant.verifier, redirectUri: issuer + '/deviceauth/callback', fetch, now, signal, timeoutMs, issuer, userAgent, originator })
  if (!exchanged.ok) return exchanged.kind === 'cancelled' ? cancelled : { ok: false, outcome: 'failed', message: exchanged.message, ...(exchanged.status === null ? {} : { status: exchanged.status }), ...(exchanged.error === null ? {} : { error: exchanged.error }) }
  return { ok: true, tokens: exchanged.tokens }
}

/**
 * 校验用户码响应。合格返回各字段，不合格返回说明哪里不对的文字（不带任何值）。
 * interval 是数字字符串（Codex 这样解析）；没有就按 5 秒，夹在 1 到 60 秒之间。
 * @param {Record<string, unknown> | null} json
 */
function readDeviceResponse(json) {
  if (json === null) return 'ChatGPT 的设备码响应不是 JSON 对象'
  const deviceAuthId = tokenLike(json.device_auth_id, 4096) ? json.device_auth_id : null
  if (deviceAuthId === null) return 'ChatGPT 的设备码响应缺少 device_auth_id'
  const raw = json.user_code ?? json.usercode
  const userCode = typeof raw === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(raw) ? raw : null
  if (userCode === null) return 'ChatGPT 给出的 user_code 格式不对'
  const interval = positiveSeconds(json.interval) ?? DEFAULT_INTERVAL_MS
  return { deviceAuthId, userCode, intervalMs: Math.min(Math.max(interval, MIN_INTERVAL_MS), MAX_INTERVAL_MS) }
}

/** 轮询成功的回答：服务端生成的授权码与 PKCE verifier。 @param {Record<string, unknown> | null} json */
function readDeviceGrant(json) {
  if (json === null) return 'ChatGPT 的设备码授权响应不是 JSON 对象'
  if (!tokenLike(json.authorization_code, 4096) || !tokenLike(json.code_verifier, 4096)) return 'ChatGPT 的设备码授权响应不完整（缺授权码或 code_verifier）'
  return { code: json.authorization_code, verifier: json.code_verifier }
}

// ── 登录收尾：身份、核对、凭据包 ───────────────────────────────────────────────

/**
 * @typedef {{
 *   fetch?: FetchLike, now?: () => number, monotonic?: () => number, sleep?: SleepLike,
 *   timeoutMs?: number, issuer?: string, userAgent?: string, originator?: string,
 *   expect?: ExpectedIdentity,
 * }} LoginOptions
 *   expect：重新登录时这个账号原来是谁；登进来的不是同一个人就拒绝，新令牌注销一次后丢掉，不交给调用方（凭据库原样不动）。
 */

/** @param {LoginOptions['expect']} expect */
function checkExpect(expect) {
  if (expect === undefined) return
  const given = (/** @type {unknown} */ value) => typeof value === 'string' && value !== ''
  if (expect === null || typeof expect !== 'object' || !(given(expect.chatgptAccountId) || given(expect.chatgptUserId) || given(expect.email))) {
    throw new TypeError('重新登录需要原账号的 chatgptAccountId、chatgptUserId 或邮箱')
  }
}

/**
 * 换到的令牌 → 登录结果。拿不到账号 id、是 FedRAMP 工作区（v1 不支持）、或重新登录登进了另一个人，都算失败：
 * 新拿到的 refresh token 注销一次后丢掉（只试一次、10 秒），不交出去。成功时 secret 是凭据包，identity 不含令牌。
 * @param {CodexTokens} tokens @param {LoginOptions} options @param {AbortSignal} signal
 * @returns {Promise<import('../runtime/login.js').LoginResult & { identity?: { chatgptAccountId: string, chatgptUserId: string | null } }>}
 */
async function completeLogin(tokens, options, signal) {
  const identity = identityFromTokens(tokens)
  const refuse = async (/** @type {string} */ message) => {
    const revoked = await revokeCodexToken({
      refreshToken: tokens.refreshToken, signal, attempts: 1, timeoutMs: REVOKE_TIMEOUT_MS,
      fetch: options.fetch, sleep: options.sleep, monotonic: options.monotonic,
      issuer: options.issuer, userAgent: options.userAgent, originator: options.originator,
    })
    if (signal.aborted) return /** @type {const} */ ({ ok: false, state: 'cancelled', message: '已取消' })
    return /** @type {const} */ ({ ok: false, state: 'failed', message: revoked.ok ? message : message + '；新拿到的那组令牌远端没有确认注销' })
  }
  if (identity.chatgptAccountId === null) return refuse('ChatGPT 给的令牌里没有账号 id（chatgpt_account_id），这次登录用不了')
  if (identity.fedramp) return refuse('这个 ChatGPT 工作区走 FedRAMP 通道，本插件暂不支持')
  if (options.expect !== undefined && !sameIdentity(options.expect, identity)) {
    return refuse('登录的是另一个 ChatGPT 账号或工作区，没有覆盖这个账号的凭据；要添加它，请用「登录」新增账号')
  }
  const secret = buildCodexBundle({
    chatgptAccountId: identity.chatgptAccountId, chatgptUserId: identity.chatgptUserId, plan: identity.plan, email: identity.email,
    accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, idToken: tokens.idToken,
    expiresAt: tokens.expiresAt, lastRefresh: (options.now ?? Date.now)(),
  })
  return {
    ok: true,
    secret,
    account: { ...(identity.email === null ? {} : { email: identity.email }), ...(identity.plan === null ? {} : { plan: identity.plan }) },
    identity: { chatgptAccountId: identity.chatgptAccountId, chatgptUserId: identity.chatgptUserId },
  }
}

/**
 * 登录已经结束（取消、过期）之后才换到的一组令牌：不交出去，也不在远端留一个没人管的授权——注销一次（只试一次、10 秒）。
 * 不等结果、从不抛错；不带登录的取消信号（它已经取消了）。
 * @param {CodexTokens} tokens @param {LoginOptions} options
 */
function discardTokens(tokens, options) {
  revokeCodexToken({
    refreshToken: tokens.refreshToken, attempts: 1, timeoutMs: REVOKE_TIMEOUT_MS,
    fetch: options.fetch, sleep: options.sleep, monotonic: options.monotonic,
    issuer: options.issuer, userAgent: options.userAgent, originator: options.originator,
  }).catch(() => {})
}

/** 一个只结束一次的结果。 */
function settleOnce() {
  /** @type {(result: import('../runtime/login.js').LoginResult) => void} */
  let resolve = () => {}
  let settled = false
  /** @type {Promise<import('../runtime/login.js').LoginResult>} */
  const done = new Promise((r) => { resolve = r })
  return { done, isSettled: () => settled, settle: (/** @type {import('../runtime/login.js').LoginResult} */ result) => { if (!settled) { settled = true; resolve(result) } } }
}

// ── 登录驱动（与 providers/runtime/login.js 的驱动同形，host/login.js 原样可用） ──────

/**
 * 「OAuth 登录」：授权页链接 + 贴回。面板拿到链接，用户在自己电脑的浏览器里同意；浏览器停在打不开的
 * http://localhost:1455/auth/callback?code=…&state=…，把地址栏整段贴回（面板的「贴回回调地址」那一行，即 driver.relay）。
 * relay 同步校验、从不抛错，对上了状态变 verifying 并开始换令牌；拒绝时的话是固定文案，不带贴回的任何部分。
 * 换令牌被明确拒绝（码过期、用过）就结束登录；暂时失败或只贴了授权码而被拒，回到等待，可以再贴。
 * 本机不监听任何端口。过了 ttlMs 没贴回就结束；所有结束路径都清掉定时器、中止进行中的请求、丢掉 verifier 与 state。
 * 成功时 secret 是凭据包，由调用方存进 DSH 凭据库；不写日志、不进状态文件、不发给浏览器。
 * @param {LoginOptions & {
 *   random?: (size: number) => Buffer, ttlMs?: number,
 *   setTimeout?: (callback: () => void, ms: number) => any, clearTimeout?: (handle: any) => void,
 * }} options
 * @param {(patch: import('../runtime/login.js').LoginPatch) => void} update
 * @returns {import('../runtime/login.js').LoginDriver}
 */
export function codexBrowserLogin(options, update) {
  checkExpect(options.expect)
  const issuer = resolveIssuer(options.issuer)
  const originator = resolveOriginator(options.originator)
  const userAgent = options.userAgent ?? defaultUserAgent()
  const later = options.setTimeout ?? setTimeout
  const forget = options.clearTimeout ?? clearTimeout
  const { done, settle, isSettled } = settleOnce()
  const controller = new AbortController()
  /** @type {{ verifier: string, state: string } | null} */
  let attempt = null
  let verifying = false
  /** @type {any} */
  let timer = null

  const finish = (/** @type {import('../runtime/login.js').LoginResult} */ result) => {
    if (isSettled()) return
    settle(result)
    if (timer !== null) { forget(timer); timer = null }
    attempt = null
    controller.abort()
  }
  const patch = (/** @type {import('../runtime/login.js').LoginPatch} */ value) => {
    try { update(value) } catch { /* 面板那边的更新出错不影响登录本身 */ }
  }

  /** @param {string} code @param {boolean} stateChecked */
  const exchange = async (code, stateChecked) => {
    const verifier = /** @type {{ verifier: string }} */ (attempt).verifier
    const exchanged = await exchangeCode({ code, verifier, redirectUri: CODEX_REDIRECT_URI, fetch: options.fetch, now: options.now, signal: controller.signal, timeoutMs: options.timeoutMs, issuer, userAgent, originator })
    if (isSettled()) {
      // 换到了令牌，登录却已经结束（取消、过期）：注销掉，不留一个活的授权。
      if (exchanged.ok) discardTokens(exchanged.tokens, { ...options, issuer, userAgent, originator })
      return
    }
    if (exchanged.ok) return finish(await completeLogin(exchanged.tokens, { ...options, issuer, userAgent, originator }, controller.signal))
    if (exchanged.kind === 'cancelled') return finish({ ok: false, state: 'cancelled', message: '已取消' })
    if (exchanged.kind === 'rejected' && stateChecked) return finish({ ok: false, state: 'failed', message: exchanged.message + '：授权码已失效或已经用过，请重新发起登录' })
    verifying = false
    const hint = exchanged.kind === 'rejected'
      ? '：这个授权码换不到令牌，请贴回浏览器地址栏里的完整地址，或取消后重新登录'
      : '：可以再贴一次同一个地址；仍然不行就取消后重新登录'
    patch({ state: 'pending', message: exchanged.message + hint })
  }

  /**
   * 贴回浏览器最后停下的地址（或只是授权码）。同步校验，从不抛错。
   * @param {unknown} pasted
   * @returns {import('../runtime/login.js').RelayAnswer}
   */
  const relay = (pasted) => {
    try {
      if (isSettled() || attempt === null) return { ok: false, message: '这次登录已经结束' }
      if (verifying) return { ok: false, message: '上一次贴回的地址还在换取令牌' }
      const parsed = parsePastedCallback(pasted, { state: attempt.state, issuer })
      if (!parsed.ok) {
        if (parsed.reason !== 'provider-error') return { ok: false, message: PASTE_MESSAGES[parsed.reason] }
        // state 对上了、授权页给了 error：这次登录到此为止。
        verifying = true
        patch({ state: 'verifying', message: null })
        finish({ ok: false, state: 'failed', message: providerErrorText(parsed.error) })
        return { ok: true }
      }
      verifying = true
      patch({ state: 'verifying', message: null })
      exchange(parsed.code, parsed.stateChecked).catch(() => finish({ ok: false, state: 'failed', message: '登录收尾时出错' }))
      return { ok: true }
    } catch {
      return { ok: false, message: PASTE_MESSAGES['not-redirect'] }
    }
  }

  try {
    const pkce = createPkce(options.random)
    attempt = { verifier: pkce.verifier, state: createState(options.random) }
    const url = buildAuthorizeUrl({ challenge: pkce.challenge, state: attempt.state, originator, issuer })
    timer = later(() => { timer = null; finish({ ok: false, state: 'failed', message: '登录已过期：' + Math.round((options.ttlMs ?? BROWSER_LOGIN_TTL_MS) / 60_000) + ' 分钟内没有贴回地址，请重新发起登录' }) }, options.ttlMs ?? BROWSER_LOGIN_TTL_MS)
    timer?.unref?.()
    patch({ state: 'pending', url, needsCode: false, acceptsCallback: true, message: null })
  } catch {
    finish({ ok: false, state: 'failed', message: '没能发起 ChatGPT 登录' })
  }

  return {
    done,
    relay,
    // 只贴了授权码、走「贴回代码」的那条路时也能用；对不上时回到等待并说明。
    submit(code) {
      const answer = relay(code)
      if (!answer.ok && !isSettled()) patch({ state: 'pending', message: answer.message })
    },
    cancel() { finish({ ok: false, state: 'cancelled', message: '已取消' }) },
  }
}

/**
 * 「设备码登录」。面板拿到验证页与码，用户在任何设备上输码同意，这里自己轮询、换令牌。
 * 成功时 secret 是凭据包，由调用方存进 DSH 凭据库；不写日志、不进状态文件、不发给浏览器。
 * @param {LoginOptions & { deadlineMs?: number }} options
 * @param {(patch: import('../runtime/login.js').LoginPatch) => void} update
 * @returns {import('../runtime/login.js').LoginDriver}
 */
export function codexDeviceLogin(options, update) {
  checkExpect(options.expect)
  const controller = new AbortController()
  /** @type {Promise<import('../runtime/login.js').LoginResult>} */
  const done = startCodexDeviceLogin({
    ...options,
    signal: controller.signal,
    onCode: (code) => update({ state: 'pending', url: code.url, userCode: code.userCode, needsCode: false, message: null }),
  }).then(async (outcome) => {
    if (!outcome.ok) return /** @type {import('../runtime/login.js').LoginResult} */ ({ ok: false, state: outcome.outcome === 'cancelled' ? 'cancelled' : 'failed', message: outcome.message })
    update({ state: 'verifying', message: null })
    const result = await completeLogin(outcome.tokens, options, controller.signal)
    if (!(controller.signal.aborted && result.ok)) return result
    // 换到了令牌，登录却在收尾时被取消：注销掉，不留一个活的授权。
    discardTokens(outcome.tokens, options)
    return /** @type {import('../runtime/login.js').LoginResult} */ ({ ok: false, state: 'cancelled', message: '已取消' })
  }).catch(() => ({ ok: false, state: 'failed', message: '登录出错' }))
  return {
    done,
    cancel() { controller.abort() },
  }
}

// ── 令牌管理用的编解码（tokens.js 缺省用这一套） ─────────────────────────────────

/**
 * 常规登录的令牌编解码：凭据包的读写、一次刷新请求、刷新结果并进凭据包。tokens.js 的 createTokenManager 缺省用它。
 * @param {{ issuer?: string, userAgent?: string, originator?: string }} [options]
 * @returns {import('./tokens.js').TokenCodec<CodexBundle>}
 */
export function codexTokenCodec(options = {}) {
  // 配置错了在构造时就报，不要等到第一次刷新才在后台悄悄失败。
  const issuer = resolveIssuer(options.issuer)
  const originator = resolveOriginator(options.originator)
  const userAgent = options.userAgent ?? defaultUserAgent()
  return {
    label: 'ChatGPT',
    parse: parseCodexBundle,
    build: buildCodexBundle,
    refresh: ({ bundle, fetch, now, timeoutMs }) => refreshCodexTokens({ refreshToken: bundle.refreshToken, fetch, now, timeoutMs, issuer, userAgent, originator }),
    merge: applyRefresh,
    // 每个请求的 chatgpt-account-id 头：不是秘密，随令牌一起交出，适配器不必为它再读一次凭据库。
    accountId: (bundle) => bundle.chatgptAccountId,
  }
}
