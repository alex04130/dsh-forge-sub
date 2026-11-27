// ChatGPT 常规登录：浏览器贴回、设备码、换令牌、刷新、注销、每账号的令牌管理。全部用假的 fetch、假时钟与假定时器，不联网。
// 假 fetch 记下每个响应体最后是读完了还是被取消了，测试结尾断言没有一个被丢下不管。
// 所有令牌、授权码、verifier、device_auth_id 都是带 SECRET 字样的假值；断言它们不出现在任何消息、告警与会话视图里。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { getEventListeners } from 'node:events'
import {
  OPENAI_ISSUER, CODEX_CLIENT_ID, CODEX_SCOPES, CODEX_REDIRECT_URI, CODEX_ORIGINATOR, FALLBACK_LIFETIME_MS, PASTE_MESSAGES,
  createPkce, createState, buildAuthorizeUrl, parsePastedCallback, providerErrorText, resolveIssuer, defaultUserAgent, safeErrorCode,
  readJwtClaims, identityFromTokens, sameIdentity, expiresAtFrom, buildCodexBundle, parseCodexBundle, identityOfBundle, applyRefresh,
  exchangeCode, refreshCodexTokens, revokeCodexToken, startCodexDeviceLogin, codexBrowserLogin, codexDeviceLogin, abortableSleep, serverText,
} from '../providers/chatgpt/codex-oauth.js'
import { createTokenManager, ChatgptAuthError, CHATGPT_AUTH_CODES, CREDENTIAL_SUPERSEDED } from '../providers/chatgpt/tokens.js'
import { createChatgptProvider } from '../providers/chatgpt/index.js'
import { createLoginManager } from '../host/login.js'
import { callbackPath } from '../providers/runtime/login.js'

// 防线：哪一处忘了注入 fetch，都在这里失败，而不是真的连到 OpenAI。
globalThis.fetch = () => { throw new Error('测试里不许真的联网') }

const T0 = Date.UTC(2026, 10, 26, 0, 0, 0)
const tick = () => new Promise((resolve) => setImmediate(resolve))
const ticks = async (n = 20) => { for (let i = 0; i < n; i++) await tick() }

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
/** 不签名的 JWT：只用来装载荷。 */
const jwt = (claims) => `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}.sig`

const AUTH = 'https://api.openai.com/auth'
const PROFILE = 'https://api.openai.com/profile'
const ACCOUNT_ID = 'acc-0b1c2d3e'
const USER_ID = 'user-9f8e7d'
const idTokenOf = (auth = {}, extra = {}) => jwt({ email: 'owner@example.com', [AUTH]: { chatgpt_account_id: ACCOUNT_ID, chatgpt_user_id: USER_ID, chatgpt_plan_type: 'plus', ...auth }, ...extra })
const ACCESS = jwt({ exp: T0 / 1000 + 3600, jti: 'login', [AUTH]: { chatgpt_account_id: ACCOUNT_ID } })
const REFRESH = 'RT-SECRET-LOGIN'
const CODE = 'AUTHCODE-SECRET-123456'
const tokenReply = (overrides = {}) => ({ json: { access_token: ACCESS, refresh_token: REFRESH, id_token: idTokenOf(), expires_in: 3600, ...overrides } })

/** 一个可以从外面放行的 promise。 */
function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

/** 假时钟：sleep 不真等，只把墙钟与单调钟一起往前拨。 */
function fakeClock() {
  const clock = {
    wall: T0,
    mono: 10_000,
    sleeps: [],
    now: () => clock.wall,
    monotonic: () => clock.mono,
    advance(ms) { clock.wall += ms; clock.mono += ms },
    async sleep(ms, signal) {
      if (signal?.aborted) throw signal.reason
      clock.sleeps.push(ms)
      clock.advance(ms)
      await null
      if (signal?.aborted) throw signal.reason
    },
  }
  return clock
}

/** 假定时器：记下活着的，可以一次全部触发。 */
function fakeTimers() {
  const live = new Map()
  let next = 1
  return {
    set: (fn, ms) => { const handle = { id: next++, ms }; live.set(handle, fn); return handle },
    clear: (handle) => { live.delete(handle) },
    active: () => live.size,
    fire() { for (const [handle, fn] of [...live]) { live.delete(handle); fn() } },
  }
}

/** 响应体是一个按需拉取的流，记下它最后是被读完（drained）还是被取消（cancelled）。 */
function respond({ status = 200, json, text, headers = {}, size }, bodies) {
  const bytes = size !== undefined ? new Uint8Array(size).fill(0x61) : new TextEncoder().encode(json !== undefined ? JSON.stringify(json) : (text ?? ''))
  const record = { status, drained: false, cancelled: false }
  bodies.push(record)
  const chunks = []
  for (let i = 0; i < bytes.length; i += 65536) chunks.push(bytes.subarray(i, i + 65536))
  let index = 0
  const stream = new ReadableStream({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++])
      else { record.drained = true; controller.close() }
    },
    cancel() { record.cancelled = true },
  }, { highWaterMark: 0 })
  return new Response(stream, { status, headers: json !== undefined ? { 'content-type': 'application/json', ...headers } : headers })
}

/**
 * 假 fetch。handler(call, n) 给出 { status, json | text | size, headers }，或一个 Error（网络失败），
 * 或 'hang'（一直不回，直到请求被中止），也可以是一个 promise。请求体按 Content-Type 解析成 json 或 form。
 */
function fakeFetch(handler) {
  const calls = []
  const bodies = []
  async function fetch(url, init) {
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]))
    const raw = typeof init.body === 'string' ? init.body : ''
    const isJson = /application\/json/.test(headers['content-type'] ?? '')
    const call = {
      url: String(url), method: init.method, redirect: init.redirect, signal: init.signal, headers, raw,
      json: isJson ? JSON.parse(raw) : undefined,
      form: isJson ? undefined : Object.fromEntries(new URLSearchParams(raw)),
    }
    calls.push(call)
    if (init.signal?.aborted) throw init.signal.reason
    const reply = await handler(call, calls.length)
    if (reply instanceof Error) throw reply
    if (reply === 'hang') return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }))
    return respond(reply, bodies)
  }
  return {
    fetch,
    calls,
    bodies,
    assertSettled() {
      for (const body of bodies) assert.ok(body.drained || body.cancelled, `HTTP ${body.status} 的响应体既没读完也没取消`)
    },
  }
}

/** 内存里的凭据 accessor；写入可以设定失败次数或延迟。 */
function memoryAccessor(initial) {
  const store = { value: initial, reads: 0, writes: [], failWrites: 0, gate: null, events: [] }
  const accessor = {
    async read() { store.reads++; return store.value },
    async write(value) {
      store.events.push('write-start')
      if (store.gate !== null) await store.gate
      if (store.failWrites > 0) { store.failWrites--; throw new Error('凭据库写入失败：' + value) }
      store.writes.push(value)
      store.value = value
      store.events.push('write-end')
    },
  }
  return { store, accessor }
}

/** 断言一个错误（或任何值）里没有出现任何秘密：消息、堆栈、可枚举字段都看。 */
function assertNoSecrets(value, secrets) {
  const parts = value instanceof Error ? [value.message, String(value.stack), JSON.stringify({ ...value })] : [typeof value === 'string' ? value : JSON.stringify(value)]
  for (const secret of secrets) for (const part of parts) assert.ok(!part.includes(secret), `出现了秘密：${secret}`)
}

const bundleOf = (fields = {}) => buildCodexBundle({
  chatgptAccountId: ACCOUNT_ID, chatgptUserId: USER_ID, plan: 'plus', email: 'owner@example.com',
  accessToken: 'AT-ZERO', refreshToken: 'RT-SECRET-ZERO', idToken: null, expiresAt: T0 + 3600_000, lastRefresh: T0 - 1000, ...fields,
})
const ok = (access, refresh, expiresIn = 3600) => ({ json: { access_token: access, refresh_token: refresh, expires_in: expiresIn } })

/** 从授权链接里取出这次登录的 state 与 challenge。 */
const fromAuthorizeUrl = (url) => { const params = new URL(url).searchParams; return { state: params.get('state'), challenge: params.get('code_challenge') } }
const callbackUrl = (state, extra = '') => `http://localhost:1455/auth/callback?code=${CODE}&scope=openid+profile+email+offline_access&state=${encodeURIComponent(state)}${extra}`
const s256 = (verifier) => createHash('sha256').update(verifier).digest('base64url')

// ── 小工具、身份与凭据包 ─────────────────────────────────────────────────────

test('授权地址：Codex client、四个 scope、PKCE S256、state、Codex 同意页要的两个参数、本插件的 originator；不带 nonce、resource、id_token_hint', () => {
  const fixed = (size) => Buffer.alloc(size, 7)
  const pkce = createPkce(fixed)
  assert.equal(pkce.verifier, Buffer.alloc(64, 7).toString('base64url'))
  assert.equal(pkce.verifier.length, 86)
  assert.equal(pkce.challenge, s256(pkce.verifier))
  assert.equal(createState(fixed), Buffer.alloc(32, 7).toString('base64url'))
  assert.notEqual(createPkce().verifier, createPkce().verifier)

  const url = new URL(buildAuthorizeUrl({ challenge: pkce.challenge, state: 'STATE-1' }))
  assert.equal(url.origin + url.pathname, 'https://auth.openai.com/oauth/authorize')
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    response_type: 'code', client_id: 'app_EMoamEEZ73f0CkXaXp7hrann', redirect_uri: 'http://localhost:1455/auth/callback',
    scope: 'openid profile email offline_access', code_challenge: pkce.challenge, code_challenge_method: 'S256', state: 'STATE-1',
    id_token_add_organizations: 'true', codex_cli_simplified_flow: 'true', originator: 'forge_subscription',
  })
  assert.equal(CODEX_CLIENT_ID, 'app_EMoamEEZ73f0CkXaXp7hrann')
  assert.deepEqual(CODEX_SCOPES, ['openid', 'profile', 'email', 'offline_access'])
  for (const absent of ['nonce', 'resource', 'id_token_hint', 'prompt', 'login_hint']) assert.equal(url.searchParams.has(absent), false, absent)
  // 贴回校验认得这个回调地址（callbackPath 用的目标就是授权地址里的 redirect_uri）。
  assert.equal(callbackPath(url.searchParams.get('redirect_uri') + '?code=c&state=s', { host: 'localhost', port: 1455, path: '/auth/callback' }), '/auth/callback?code=c&state=s')
  assert.throws(() => buildAuthorizeUrl({ challenge: 'c', state: 's', originator: 'bad name' }), TypeError)
  assert.equal(new URL(buildAuthorizeUrl({ challenge: 'c', state: 's', originator: 'other_name' })).searchParams.get('originator'), 'other_name')

  assert.equal(resolveIssuer(undefined), OPENAI_ISSUER)
  assert.equal(resolveIssuer('https://auth.openai.com/'), 'https://auth.openai.com')
  assert.equal(resolveIssuer('http://127.0.0.1:8123'), 'http://127.0.0.1:8123')
  for (const bad of ['http://auth.openai.com', 'https://auth.openai.com.evil.com', 'https://chatgpt.com', 'https://auth.openai.com:8443', 'https://u:p@auth.openai.com', 'https://auth.openai.com/x', 'https://auth.openai.com/?q', 'nope']) {
    assert.throws(() => resolveIssuer(bad), TypeError, bad)
  }
  assert.match(defaultUserAgent(), /^forge_subscription\/\d+\.\d+\.\d+ \([^;()]+; [^;()]+\)$/)
  assert.equal(defaultUserAgent('9.9.9').startsWith('forge_subscription/9.9.9 ('), true)
  assert.equal(CODEX_ORIGINATOR, 'forge_subscription')
  assert.equal(safeErrorCode(' Invalid_Grant '), 'invalid_grant')
  assert.equal(safeErrorCode('bad code!'), null)
  assert.equal(safeErrorCode(7), null)
  assert.equal(serverText('a\n\x1b[2Jb SECRET-XYZ', ['SECRET-XYZ']), 'a [2Jb …')
})

test('身份：照 Codex 读 id_token 的 auth 声明，邮箱可在 profile 里，user_id 作后备，缺的从 access token 补；FedRAMP 标出来', () => {
  assert.deepEqual(identityFromTokens({ idToken: idTokenOf(), accessToken: 'opaque' }), { chatgptAccountId: ACCOUNT_ID, chatgptUserId: USER_ID, plan: 'plus', email: 'owner@example.com', fedramp: false })
  assert.deepEqual(identityFromTokens({
    idToken: jwt({ [PROFILE]: { email: 'p@example.com' }, [AUTH]: { user_id: 'u-legacy', chatgpt_plan_type: 'pro', chatgpt_account_is_fedramp: true } }),
    accessToken: jwt({ [AUTH]: { chatgpt_account_id: 'acc-from-access' } }),
  }), { chatgptAccountId: 'acc-from-access', chatgptUserId: 'u-legacy', plan: 'pro', email: 'p@example.com', fedramp: true })
  // 放不进请求头的 id 不认。
  assert.equal(identityFromTokens({ idToken: idTokenOf({ chatgpt_account_id: 'has space' }) }).chatgptAccountId, null)
  assert.deepEqual(identityFromTokens({ idToken: 'not-a-jwt', accessToken: null }), { chatgptAccountId: null, chatgptUserId: null, plan: null, email: null, fedramp: false })
  assert.deepEqual(readJwtClaims(jwt({ a: 1 })), { a: 1 })
  assert.equal(readJwtClaims(`a.${Buffer.from('[1]').toString('base64url')}.c`), null)

  // 同一个人：给了 id 就比 id；没有用户 id 时邮箱也要对；只有邮箱（旧记录）就只比邮箱，不分大小写。
  const me = { chatgptAccountId: ACCOUNT_ID, chatgptUserId: USER_ID, email: 'owner@example.com' }
  assert.equal(sameIdentity({ chatgptAccountId: ACCOUNT_ID, chatgptUserId: USER_ID }, me), true)
  assert.equal(sameIdentity({ chatgptAccountId: ACCOUNT_ID, chatgptUserId: USER_ID, email: 'changed@example.com' }, me), true)
  assert.equal(sameIdentity({ chatgptAccountId: ACCOUNT_ID, chatgptUserId: 'someone-else' }, me), false)
  assert.equal(sameIdentity({ chatgptAccountId: 'other-workspace', chatgptUserId: USER_ID }, me), false)
  assert.equal(sameIdentity({ chatgptAccountId: ACCOUNT_ID, chatgptUserId: null, email: 'OWNER@example.com' }, me), true)
  assert.equal(sameIdentity({ chatgptAccountId: ACCOUNT_ID, chatgptUserId: null, email: 'teammate@example.com' }, me), false)
  assert.equal(sameIdentity({ email: 'Owner@Example.com' }, me), true)
  assert.equal(sameIdentity({ email: 'other@example.com' }, me), false)
  assert.equal(sameIdentity({}, me), false)
  assert.equal(sameIdentity(null, me), false)
  assert.equal(sameIdentity({ chatgptUserId: USER_ID }, { ...me, chatgptUserId: null }), false)

  assert.equal(expiresAtFrom({ expiresIn: 900, accessToken: 'x', now: T0 }), T0 + 900_000)
  assert.equal(expiresAtFrom({ expiresIn: '60', accessToken: 'x', now: T0 }), T0 + 60_000)
  assert.equal(expiresAtFrom({ expiresIn: undefined, accessToken: jwt({ exp: 1_800_000_000 }), now: T0 }), 1_800_000_000_000)
  assert.equal(expiresAtFrom({ expiresIn: 0, accessToken: 'opaque', now: T0 }), T0 + FALLBACK_LIFETIME_MS)
  assert.equal(FALLBACK_LIFETIME_MS, 8 * 86_400_000)
})

test('凭据包：往返、形状不对就是 null、构造时缺字段抛 TypeError 且不带值；身份可单独读出；刷新结果并进凭据包', () => {
  const text = bundleOf({ idToken: idTokenOf() })
  const parsed = parseCodexBundle(text)
  assert.deepEqual(parsed, {
    v: 1, kind: 'codex', chatgptAccountId: ACCOUNT_ID, chatgptUserId: USER_ID, plan: 'plus', email: 'owner@example.com',
    accessToken: 'AT-ZERO', refreshToken: 'RT-SECRET-ZERO', idToken: idTokenOf(), expiresAt: T0 + 3600_000, lastRefresh: T0 - 1000,
  })
  assert.deepEqual(JSON.parse(text), parsed)
  assert.deepEqual(identityOfBundle(text), { chatgptAccountId: ACCOUNT_ID, chatgptUserId: USER_ID, plan: 'plus', email: 'owner@example.com' })
  assert.equal(identityOfBundle('garbage'), null)
  const base = JSON.parse(text)
  for (const bad of [
    '', 'nope', '[]', JSON.stringify({ ...base, v: 2 }), JSON.stringify({ ...base, kind: 'siwc' }), JSON.stringify({ ...base, chatgptAccountId: '' }),
    JSON.stringify({ ...base, accessToken: 'A T' }), JSON.stringify({ ...base, lastRefresh: 'x' }), JSON.stringify({ ...base, email: 7 }),
    JSON.stringify({ ...base, idToken: 'has space' }), JSON.stringify({ ...base, chatgptUserId: 'has space' }), JSON.stringify({ ...base, expiresAt: null }),
  ]) assert.equal(parseCodexBundle(bad), null, bad)
  assert.equal(parseCodexBundle(undefined), null)
  assert.throws(() => bundleOf({ refreshToken: '' }), (error) => error instanceof TypeError && !error.message.includes('AT-ZERO'))
  assert.throws(() => bundleOf({ chatgptAccountId: null }), TypeError)
  assert.throws(() => bundleOf({ idToken: 'x y' }), TypeError)

  const bundle = parseCodexBundle(bundleOf())
  // 轮换：新 refresh token、新过期时间、刷新时间。
  const rotated = applyRefresh(bundle, { ok: true, accessToken: 'AT-NEW', refreshToken: 'RT-NEW', idToken: null, expiresAt: T0 + 99 }, T0 + 5)
  assert.deepEqual(rotated, { bundle: { ...bundle, accessToken: 'AT-NEW', refreshToken: 'RT-NEW', expiresAt: T0 + 99, lastRefresh: T0 + 5 } })
  // 没给新的 refresh token：沿用旧的。
  assert.equal(applyRefresh(bundle, { ok: true, accessToken: 'AT-NEW', refreshToken: null, idToken: null, expiresAt: 1 }, 2).bundle.refreshToken, 'RT-SECRET-ZERO')
  // 新 id_token 是同一个人：采纳，套餐跟着变。
  const upgraded = applyRefresh(bundle, { ok: true, accessToken: 'AT-NEW', refreshToken: null, idToken: idTokenOf({ chatgpt_plan_type: 'pro' }), expiresAt: 1 }, 2)
  assert.equal(upgraded.bundle.plan, 'pro')
  assert.equal(upgraded.bundle.idToken, idTokenOf({ chatgpt_plan_type: 'pro' }))
  assert.equal(upgraded.warning, undefined)
  // 另一个工作区：不采纳，身份不动，给一句告警。
  const foreign = applyRefresh(bundle, { ok: true, accessToken: 'AT-NEW', refreshToken: null, idToken: idTokenOf({ chatgpt_account_id: 'acc-other', chatgpt_plan_type: 'team' }), expiresAt: 1 }, 2)
  assert.equal(foreign.bundle.chatgptAccountId, ACCOUNT_ID)
  assert.equal(foreign.bundle.plan, 'plus')
  assert.equal(foreign.bundle.idToken, null)
  assert.match(foreign.warning, /另一个账号或工作区/)
})

// ── 贴回解析 ──────────────────────────────────────────────────────────────────

test('贴回解析：四种写法；先核 state 再看 error；不是这次的回调目标一律拒绝；从不抛错，拒绝的话里没有贴回的任何部分', () => {
  const state = 'STATE-abc_123'
  const expected = { state }
  const accept = [
    [callbackUrl(state), { ok: true, code: CODE, stateChecked: true }],
    [`http://127.0.0.1:1455/auth/callback?state=${state}&code=${CODE}`, { ok: true, code: CODE, stateChecked: true }],
    [`http://localhost:1455/auth/callback?code=${CODE}&state=${state}#frag`, { ok: true, code: CODE, stateChecked: true }],
    [`  ${callbackUrl(state)}\n`, { ok: true, code: CODE, stateChecked: true }],
    [`code=${CODE}&state=${state}`, { ok: true, code: CODE, stateChecked: true }],
    [`?state=${state}&code=${CODE}`, { ok: true, code: CODE, stateChecked: true }],
    [`${CODE}#${state}`, { ok: true, code: CODE, stateChecked: true }],
    [CODE, { ok: true, code: CODE, stateChecked: false }],
  ]
  for (const [pasted, result] of accept) assert.deepEqual(parsePastedCallback(pasted, expected), result, pasted)

  const reject = [
    [`http://localhost:1457/auth/callback?code=${CODE}&state=${state}`, 'not-redirect'],
    [`http://localhost:1455/callback?code=${CODE}&state=${state}`, 'not-redirect'],
    [`https://localhost:1455/auth/callback?code=${CODE}&state=${state}`, 'not-redirect'],
    [`http://evil.example:1455/auth/callback?code=${CODE}&state=${state}`, 'not-redirect'],
    [`http://user:pw@localhost:1455/auth/callback?code=${CODE}&state=${state}`, 'not-redirect'],
    [`localhost:1455/auth/callback?code=${CODE}&state=${state}`, 'not-redirect'],
    ['javascript:alert(1)', 'not-redirect'],
    ['http://[', 'not-redirect'],
    [`${CODE} ${state}`, 'not-redirect'],
    [`${CODE}#${state}#x`, 'not-redirect'],
    ['short', 'not-redirect'],
    ['x'.repeat(9000), 'not-redirect'],
    [`ab\0cdefghij`, 'not-redirect'],
    [buildAuthorizeUrl({ challenge: 'c', state }), 'sign-in-page'],
    [callbackUrl('STATE-other'), 'wrong-state'],
    [`http://localhost:1455/auth/callback?code=${CODE}`, 'wrong-state'],
    // state 对不上时即使带着 error 也只拒绝这一次贴回。
    ['http://localhost:1455/auth/callback?error=access_denied&state=STATE-other', 'wrong-state'],
    ['http://localhost:1455/auth/callback?error=access_denied', 'wrong-state'],
    [`${CODE}#STATE-other`, 'wrong-state'],
    [`code=${CODE}`, 'wrong-state'],
    [`http://localhost:1455/auth/callback?state=${state}`, 'no-code'],
    [`http://localhost:1455/auth/callback?code=&state=${state}`, 'no-code'],
    [`http://localhost:1455/auth/callback?code=a%20b%3Cc%3Edefgh&state=${state}`, 'bad-code'],
    ['', 'empty'],
    ['   ', 'empty'],
  ]
  for (const [pasted, reason] of reject) {
    const result = parsePastedCallback(pasted, expected)
    assert.deepEqual(result, { ok: false, reason }, pasted)
    for (const part of [CODE, state, 'evil', 'alert']) assert.ok(!PASTE_MESSAGES[reason].includes(part))
  }
  for (const weird of [undefined, null, 42, {}, [], () => {}, Symbol('x')]) assert.deepEqual(parsePastedCallback(weird, expected), { ok: false, reason: 'empty' })

  // state 对上而带着 error：授权页的拒绝，只认过了形状检查的错误码，不带 error_description。
  assert.deepEqual(parsePastedCallback(`http://localhost:1455/auth/callback?error=access_denied&error_description=MARKER-DESC&state=${state}`, expected), { ok: false, reason: 'provider-error', error: 'access_denied' })
  assert.deepEqual(parsePastedCallback(`http://localhost:1455/auth/callback?error=Server_Error&state=${state}&code=${CODE}`, expected), { ok: false, reason: 'provider-error', error: 'server_error' })
  assert.deepEqual(parsePastedCallback(`http://localhost:1455/auth/callback?error=%3Cscript%3E&state=${state}`, expected), { ok: false, reason: 'provider-error', error: null })
  assert.equal(providerErrorText('access_denied'), '在授权页选择了不授权')
  assert.equal(providerErrorText('server_error'), 'ChatGPT 拒绝了这次登录（server_error）')
  assert.equal(providerErrorText(null), 'ChatGPT 拒绝了这次登录')
})

// ── 浏览器登录（OAuth + 贴回） ─────────────────────────────────────────────────

test('OAuth 登录：经 host/login.js 走完——给出链接、贴回整段地址、换令牌、交回凭据包；请求形状照契约，会话视图里没有秘密', async () => {
  const clock = fakeClock()
  const timers = fakeTimers()
  const fake = fakeFetch(() => tokenReply())
  const completed = []
  const logins = createLoginManager()
  const started = logins.start({
    provider: 'chatgpt', method: 'codex-browser', accountId: null, key: 'chatgpt:new',
    start: (update) => codexBrowserLogin({ fetch: fake.fetch, now: clock.now, setTimeout: timers.set, clearTimeout: timers.clear }, update),
    complete: async (result) => { completed.push(result); return { accountId: 'chatgpt-1', inventory: null } },
  })
  await ticks()
  const pending = logins.status(started.id)
  assert.equal(pending.state, 'pending')
  assert.equal(pending.acceptsCallback, true)
  assert.equal(pending.needsCode, false)
  assert.equal(pending.message, null)
  assert.equal(timers.active(), 1)
  const { state, challenge } = fromAuthorizeUrl(pending.url)
  assert.equal(fake.calls.length, 0, '贴回之前不发任何请求')

  // 不对的地址：宿主回 BAD_REQUEST，话是固定的；登录还在等。
  assert.throws(() => logins.relay(started.id, `http://localhost:1457/auth/callback?code=${CODE}&state=${state}`), (error) => error.code === 'BAD_REQUEST' && error.message === '贴回的不是这次登录的回调地址')
  assert.throws(() => logins.relay(started.id, callbackUrl('STATE-from-another-login')), (error) => error.message === PASTE_MESSAGES['wrong-state'])
  assert.equal(logins.status(started.id).state, 'pending')

  assert.equal(logins.relay(started.id, callbackUrl(state)).state, 'verifying')
  await ticks()
  const done = logins.status(started.id)
  assert.equal(done.state, 'authorized')
  assert.equal(done.accountId, 'chatgpt-1')
  assert.equal(timers.active(), 0, '结束后过期定时器已清掉')

  const [exchange] = fake.calls
  assert.equal(fake.calls.length, 1)
  assert.equal(exchange.url, 'https://auth.openai.com/oauth/token')
  assert.equal(exchange.method, 'POST')
  assert.equal(exchange.redirect, 'error')
  assert.equal(exchange.headers['content-type'], 'application/x-www-form-urlencoded')
  assert.equal(exchange.headers.accept, 'application/json')
  assert.equal(exchange.headers.originator, 'forge_subscription')
  assert.match(exchange.headers['user-agent'], /^forge_subscription\//)
  assert.deepEqual(Object.keys(exchange.form), ['grant_type', 'client_id', 'code', 'redirect_uri', 'code_verifier'])
  assert.equal(exchange.form.grant_type, 'authorization_code')
  assert.equal(exchange.form.client_id, CODEX_CLIENT_ID)
  assert.equal(exchange.form.code, CODE)
  assert.equal(exchange.form.redirect_uri, CODEX_REDIRECT_URI)
  assert.equal(s256(exchange.form.code_verifier), challenge, 'verifier 与授权地址里的 challenge 是一对')

  assert.equal(completed.length, 1)
  const [result] = completed
  assert.equal(result.ok, true)
  assert.deepEqual(result.account, { email: 'owner@example.com', plan: 'plus' })
  assert.deepEqual(result.identity, { chatgptAccountId: ACCOUNT_ID, chatgptUserId: USER_ID })
  assert.deepEqual(parseCodexBundle(result.secret), {
    v: 1, kind: 'codex', chatgptAccountId: ACCOUNT_ID, chatgptUserId: USER_ID, plan: 'plus', email: 'owner@example.com',
    accessToken: ACCESS, refreshToken: REFRESH, idToken: idTokenOf(), expiresAt: T0 + 3600_000, lastRefresh: T0,
  })
  // 会话视图（经 /login/status 回给面板的）里没有令牌、授权码、verifier。
  assertNoSecrets(done, [ACCESS, REFRESH, CODE, exchange.form.code_verifier, idTokenOf()])
  // 结束之后再贴：宿主直接拒绝。
  assert.throws(() => logins.relay(started.id, callbackUrl(state)), (error) => error.message === '这次登录已经结束')
  fake.assertSettled()
  logins.close()
})

test('OAuth 登录：拒绝的贴回不结束登录；只贴授权码、query 串、code#state 都能用；relay 喂什么都不抛', async () => {
  const run = async (pasted) => {
    const fake = fakeFetch(() => tokenReply())
    const patches = []
    const timers = fakeTimers()
    const driver = codexBrowserLogin({ fetch: fake.fetch, setTimeout: timers.set, clearTimeout: timers.clear }, (patch) => patches.push(patch))
    const { state } = fromAuthorizeUrl(patches[0].url)
    for (const weird of [undefined, null, 42, {}, [], 'x'.repeat(100_000), '\0', '%', 'http://[', Symbol('s'), callbackUrl('STATE-other'), 'http://localhost:1455/auth/callback?error=access_denied&state=nope']) {
      const answer = driver.relay(weird)
      assert.equal(answer.ok, false)
      assert.equal(typeof answer.message, 'string')
      assertNoSecrets(answer.message, ['STATE-other', 'nope', 'x'.repeat(20)])
    }
    assert.equal(patches.length, 1, '拒绝的贴回不改变状态')
    const answer = driver.relay(pasted(state))
    assert.deepEqual(answer, { ok: true })
    assert.deepEqual(patches[1], { state: 'verifying', message: null })
    const result = await driver.done
    assert.equal(result.ok, true)
    assert.equal(fake.calls[0].form.code, CODE)
    assert.equal(timers.active(), 0)
    fake.assertSettled()
  }
  await run((state) => callbackUrl(state))
  await run(() => CODE)
  await run((state) => `code=${CODE}&state=${state}`)
  await run((state) => `${CODE}#${state}`)

  // 「贴回代码」那条路（driver.submit）也认，对不上时回到等待并说明。
  const fake = fakeFetch(() => tokenReply())
  const patches = []
  const driver = codexBrowserLogin({ fetch: fake.fetch }, (patch) => patches.push(patch))
  driver.submit('http://evil.example/')
  assert.deepEqual(patches.at(-1), { state: 'pending', message: PASTE_MESSAGES['not-redirect'] })
  driver.submit(CODE)
  assert.equal((await driver.done).ok, true)
  fake.assertSettled()
})

test('OAuth 登录：state 对上、授权页给了 error——登录结束，话是固定的；不发请求，不显示 error_description', async () => {
  for (const [error, message] of [['access_denied', '在授权页选择了不授权'], ['invalid_scope', 'ChatGPT 拒绝了这次登录（invalid_scope）'], ['%3Cimg%3E', 'ChatGPT 拒绝了这次登录']]) {
    const fake = fakeFetch(() => tokenReply())
    const patches = []
    const timers = fakeTimers()
    const driver = codexBrowserLogin({ fetch: fake.fetch, setTimeout: timers.set, clearTimeout: timers.clear }, (patch) => patches.push(patch))
    const { state } = fromAuthorizeUrl(patches[0].url)
    assert.deepEqual(driver.relay(`http://localhost:1455/auth/callback?error=${error}&error_description=MARKER-DESCRIPTION&state=${state}`), { ok: true })
    assert.deepEqual(await driver.done, { ok: false, state: 'failed', message })
    assert.equal(fake.calls.length, 0)
    assert.equal(timers.active(), 0)
    assert.deepEqual(driver.relay(callbackUrl(state)), { ok: false, message: '这次登录已经结束' })
  }
})

test('OAuth 登录：换令牌被明确拒绝就结束；只贴授权码被拒、或暂时失败，回到等待可以再贴；换令牌期间不收新的贴回；失败的话里没有服务端原文与秘密', async () => {
  const marker = 'MARKER-SERVER-TEXT'
  // 整段地址 + 400 invalid_grant：结束登录。
  {
    const fake = fakeFetch((call) => ({ status: 400, json: { error: 'invalid_grant', error_description: `${marker} code ${call.form.code} verifier ${call.form.code_verifier}` } }))
    const patches = []
    const driver = codexBrowserLogin({ fetch: fake.fetch }, (patch) => patches.push(patch))
    driver.relay(callbackUrl(fromAuthorizeUrl(patches[0].url).state))
    const result = await driver.done
    assert.equal(result.ok, false)
    assert.equal(result.state, 'failed')
    assert.match(result.message, /^ChatGPT 换取令牌失败（HTTP 400，invalid_grant）：授权码已失效或已经用过/)
    assertNoSecrets(result, [marker, CODE, fake.calls[0].form.code_verifier])
    fake.assertSettled()
  }
  // 只贴授权码 + 400：回到等待；再贴整段地址，成了。
  {
    const fake = fakeFetch((call, n) => (n === 1 ? { status: 400, json: { error: 'invalid_grant', error_description: marker } } : tokenReply()))
    const patches = []
    const driver = codexBrowserLogin({ fetch: fake.fetch }, (patch) => patches.push(patch))
    const { state } = fromAuthorizeUrl(patches[0].url)
    driver.relay('WRONG-CODE-SECRET-777')
    await ticks()
    assert.equal(patches.at(-1).state, 'pending')
    assert.match(patches.at(-1).message, /HTTP 400，invalid_grant）：这个授权码换不到令牌/)
    assertNoSecrets(patches.at(-1).message, [marker, 'WRONG-CODE-SECRET-777'])
    assert.deepEqual(driver.relay(callbackUrl(state)), { ok: true })
    assert.equal((await driver.done).ok, true)
    assert.equal(fake.calls.length, 2)
    assert.equal(fake.calls[0].form.code_verifier, fake.calls[1].form.code_verifier)
    fake.assertSettled()
  }
  // 暂时失败（503、断网、200 但不完整）：回到等待；再贴同一个地址就成了。
  for (const failure of [{ status: 503, text: `upstream ${marker}` }, new TypeError(`fetch failed ${marker}`), { json: { access_token: ACCESS, refresh_token: REFRESH } }, { status: 403, text: '<!DOCTYPE html><title>x</title>', headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } }]) {
    const fake = fakeFetch((call, n) => (n === 1 ? failure : tokenReply()))
    const patches = []
    const driver = codexBrowserLogin({ fetch: fake.fetch }, (patch) => patches.push(patch))
    const { state } = fromAuthorizeUrl(patches[0].url)
    driver.relay(callbackUrl(state))
    await ticks()
    const back = patches.at(-1)
    assert.equal(back.state, 'pending', JSON.stringify(failure))
    assert.match(back.message, /可以再贴一次同一个地址/)
    assertNoSecrets(back.message, [marker, CODE, ACCESS, REFRESH])
    driver.relay(callbackUrl(state))
    assert.equal((await driver.done).ok, true)
    fake.assertSettled()
  }
  // 换令牌期间：新的贴回被拒绝。
  {
    const release = deferred()
    const fake = fakeFetch(async () => { await release.promise; return tokenReply() })
    const patches = []
    const driver = codexBrowserLogin({ fetch: fake.fetch }, (patch) => patches.push(patch))
    const { state } = fromAuthorizeUrl(patches[0].url)
    driver.relay(callbackUrl(state))
    assert.deepEqual(driver.relay(callbackUrl(state)), { ok: false, message: '上一次贴回的地址还在换取令牌' })
    release.resolve()
    assert.equal((await driver.done).ok, true)
    assert.equal(fake.calls.length, 1)
    fake.assertSettled()
  }
})

test('重新登录核对身份：登进来的是另一个人（或另一个工作区）就失败、注销新令牌一次、不交出凭据；同一个人照常成功；拿不到账号 id 或是 FedRAMP 也拒绝', async () => {
  const runBrowser = async (expect, reply = tokenReply(), revokeReply = { status: 200, text: '' }) => {
    const fake = fakeFetch((call) => (call.url.endsWith('/oauth/revoke') ? revokeReply : reply))
    const patches = []
    const driver = codexBrowserLogin({ fetch: fake.fetch, ...(expect === undefined ? {} : { expect }) }, (patch) => patches.push(patch))
    driver.relay(callbackUrl(fromAuthorizeUrl(patches[0].url).state))
    const result = await driver.done
    fake.assertSettled()
    return { result, fake }
  }
  {
    const { result, fake } = await runBrowser({ chatgptAccountId: ACCOUNT_ID, chatgptUserId: USER_ID })
    assert.equal(result.ok, true)
    assert.equal(fake.calls.length, 1)
  }
  for (const expect of [{ chatgptAccountId: ACCOUNT_ID, chatgptUserId: 'user-other' }, { chatgptAccountId: 'acc-other', chatgptUserId: USER_ID }, { email: 'someone-else@example.com' }]) {
    const { result, fake } = await runBrowser(expect)
    assert.deepEqual(result, { ok: false, state: 'failed', message: '登录的是另一个 ChatGPT 账号或工作区，没有覆盖这个账号的凭据；要添加它，请用「登录」新增账号' })
    assert.equal(fake.calls.length, 2)
    const revoke = fake.calls[1]
    assert.equal(revoke.url, 'https://auth.openai.com/oauth/revoke')
    assert.equal(revoke.headers['content-type'], 'application/json')
    assert.deepEqual(revoke.json, { client_id: CODEX_CLIENT_ID, token: REFRESH, token_type_hint: 'refresh_token' })
    assertNoSecrets(result, [ACCESS, REFRESH, CODE])
  }
  // 旧记录只有邮箱：不分大小写比邮箱。
  assert.equal((await runBrowser({ email: 'OWNER@example.com' })).result.ok, true)
  // 注销没成：只试一次，话里如实说明。
  {
    const { result, fake } = await runBrowser({ chatgptUserId: 'user-other' }, tokenReply(), { status: 500, text: 'oops' })
    assert.match(result.message, /另一个 ChatGPT 账号.*；新拿到的那组令牌远端没有确认注销$/)
    assert.equal(fake.calls.length, 2)
  }
  // 拿不到账号 id、FedRAMP 工作区：都失败，并注销新令牌。
  {
    const { result, fake } = await runBrowser(undefined, tokenReply({ id_token: jwt({ email: 'x@example.com' }), access_token: 'opaque-access' }))
    assert.match(result.message, /没有账号 id/)
    assert.equal(fake.calls.length, 2)
  }
  {
    const { result } = await runBrowser(undefined, tokenReply({ id_token: idTokenOf({ chatgpt_account_is_fedramp: true }) }))
    assert.match(result.message, /FedRAMP/)
  }
  // expect 什么都没给：编程错误，构造时就抛。
  assert.throws(() => codexBrowserLogin({ expect: {} }, () => {}), TypeError)
  assert.throws(() => codexDeviceLogin({ expect: { chatgptUserId: '' } }, () => {}), TypeError)
})

test('OAuth 登录的每一种结束都收干净：等待中取消、换令牌中取消、注销中取消、过期；定时器清掉、请求中止、之后的贴回被拒', async () => {
  // 等待中取消。
  {
    const timers = fakeTimers()
    const patches = []
    const driver = codexBrowserLogin({ fetch: fakeFetch(() => tokenReply()).fetch, setTimeout: timers.set, clearTimeout: timers.clear }, (patch) => patches.push(patch))
    assert.equal(timers.active(), 1)
    driver.cancel()
    assert.deepEqual(await driver.done, { ok: false, state: 'cancelled', message: '已取消' })
    assert.equal(timers.active(), 0)
    assert.deepEqual(driver.relay(callbackUrl(fromAuthorizeUrl(patches[0].url).state)), { ok: false, message: '这次登录已经结束' })
    driver.cancel()
  }
  // 换令牌中取消：请求被中止。
  {
    const timers = fakeTimers()
    const fake = fakeFetch(() => 'hang')
    const patches = []
    const driver = codexBrowserLogin({ fetch: fake.fetch, setTimeout: timers.set, clearTimeout: timers.clear }, (patch) => patches.push(patch))
    driver.relay(callbackUrl(fromAuthorizeUrl(patches[0].url).state))
    await ticks()
    driver.cancel()
    assert.deepEqual(await driver.done, { ok: false, state: 'cancelled', message: '已取消' })
    assert.equal(fake.calls[0].signal.aborted, true)
    assert.equal(timers.active(), 0)
  }
  // 身份不符、正在注销新令牌时取消：注销请求被中止，以取消收场。
  {
    const fake = fakeFetch((call) => (call.url.endsWith('/oauth/revoke') ? 'hang' : tokenReply()))
    const patches = []
    const driver = codexBrowserLogin({ fetch: fake.fetch, expect: { chatgptUserId: 'user-other' } }, (patch) => patches.push(patch))
    driver.relay(callbackUrl(fromAuthorizeUrl(patches[0].url).state))
    await ticks()
    assert.equal(fake.calls.length, 2)
    driver.cancel()
    assert.deepEqual(await driver.done, { ok: false, state: 'cancelled', message: '已取消' })
    assert.equal(fake.calls[1].signal.aborted, true)
    fake.assertSettled()
  }
  // 过期：10 分钟（可配）没贴回就结束。
  {
    const timers = fakeTimers()
    const patches = []
    const driver = codexBrowserLogin({ setTimeout: timers.set, clearTimeout: timers.clear }, (patch) => patches.push(patch))
    timers.fire()
    assert.deepEqual(await driver.done, { ok: false, state: 'failed', message: '登录已过期：10 分钟内没有贴回地址，请重新发起登录' })
    assert.deepEqual(driver.relay(callbackUrl(fromAuthorizeUrl(patches[0].url).state)), { ok: false, message: '这次登录已经结束' })
  }
  // 真定时器：过期定时器是 unref 的（不拖住进程），成功后清掉。
  {
    const timers = countingTimers()
    const fake = fakeFetch(() => tokenReply())
    const patches = []
    const driver = codexBrowserLogin({ fetch: fake.fetch, setTimeout: timers.set, clearTimeout: timers.clear }, (patch) => patches.push(patch))
    assert.equal(timers.live(), 1)
    assert.equal(timers.handles()[0].hasRef(), false)
    driver.relay(callbackUrl(fromAuthorizeUrl(patches[0].url).state))
    assert.equal((await driver.done).ok, true)
    assert.equal(timers.live(), 0)
  }
})

/** 包一层真定时器：记下还活着（没触发也没清掉）的那些。 */
function countingTimers() {
  const live = new Set()
  return {
    set: (fn, ms) => { const handle = setTimeout(() => { live.delete(handle); fn() }, ms); live.add(handle); return handle },
    clear: (handle) => { live.delete(handle); clearTimeout(handle) },
    live: () => live.size,
    handles: () => [...live],
  }
}

// ── 设备码登录 ────────────────────────────────────────────────────────────────

const DEVICE = Object.freeze({ device_auth_id: 'DEVAUTH-SECRET-9999', user_code: 'ABCD-1234', interval: '5' })
const GRANT = Object.freeze({ authorization_code: 'DEVCODE-AUTH-SECRET', code_challenge: 'unused', code_verifier: 'DEV-VERIFIER-SECRET-0001' })

test('设备码登录：申请用户码、报出验证页与码、先等一个间隔、403/404 与 pending 继续、slow_down 加 5 秒，拿到授权码后用服务端的 verifier 换令牌', async () => {
  const clock = fakeClock()
  const fake = fakeFetch((call, n) => {
    if (n === 1) return { json: { ...DEVICE, interval: '7' } }
    if (n === 2) return { status: 403, text: '' }
    if (n === 3) return { status: 404, json: { error: { code: 'deviceauth_authorization_unknown', message: 'not yet' } } }
    if (n === 4) return { status: 400, json: { error: 'slow_down' } }
    if (n === 5) return { status: 400, json: { error: { code: 'deviceauth_authorization_pending' } } }
    if (n === 6) return { json: GRANT }
    return tokenReply()
  })
  const controller = new AbortController()
  const codes = []
  const outcome = await startCodexDeviceLogin({ fetch: fake.fetch, now: clock.now, monotonic: clock.monotonic, sleep: clock.sleep, signal: controller.signal, onCode: (code) => codes.push(code) })
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.tokens, { accessToken: ACCESS, refreshToken: REFRESH, idToken: idTokenOf(), expiresAt: clock.now() + 3600_000 })
  assert.deepEqual(codes, [{ url: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234', expiresInMs: 15 * 60_000 }])
  assert.deepEqual(clock.sleeps, [7000, 7000, 7000, 12000, 12000])

  const [ask, ...rest] = fake.calls
  const polls = rest.slice(0, 5)
  const exchange = rest[5]
  assert.equal(ask.url, 'https://auth.openai.com/api/accounts/deviceauth/usercode')
  assert.equal(ask.method, 'POST')
  assert.equal(ask.redirect, 'error')
  assert.equal(ask.headers['content-type'], 'application/json')
  assert.equal(ask.headers.originator, 'forge_subscription')
  assert.deepEqual(ask.json, { client_id: CODEX_CLIENT_ID })
  for (const poll of polls) {
    assert.equal(poll.url, 'https://auth.openai.com/api/accounts/deviceauth/token')
    assert.deepEqual(poll.json, { device_auth_id: DEVICE.device_auth_id, user_code: 'ABCD-1234' })
    assert.notEqual(poll.signal, controller.signal)
  }
  assert.equal(exchange.url, 'https://auth.openai.com/oauth/token')
  assert.deepEqual(exchange.form, { grant_type: 'authorization_code', client_id: CODEX_CLIENT_ID, code: GRANT.authorization_code, redirect_uri: 'https://auth.openai.com/deviceauth/callback', code_verifier: GRANT.code_verifier })
  assert.equal(fake.calls.length, 7)
  // 每个请求挂在登录信号上的监听都已摘掉。
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  fake.assertSettled()

  // usercode 这个拼写也认；interval 是数字也行；没有就按 5 秒；太小夹到 1 秒。
  for (const [reply, first] of [[{ device_auth_id: 'D-1', usercode: 'WXYZ-9', interval: 3 }, 3000], [{ device_auth_id: 'D-1', user_code: 'WXYZ-9' }, 5000], [{ device_auth_id: 'D-1', user_code: 'WXYZ-9', interval: '0.2' }, 1000], [{ device_auth_id: 'D-1', user_code: 'WXYZ-9', interval: 'soon' }, 5000]]) {
    const c = fakeClock()
    const f = fakeFetch((call, n) => (n === 1 ? { json: reply } : n === 2 ? { json: GRANT } : tokenReply()))
    const seen = []
    const result = await startCodexDeviceLogin({ fetch: f.fetch, now: c.now, monotonic: c.monotonic, sleep: c.sleep, onCode: (code) => seen.push(code.userCode) })
    assert.equal(result.ok, true)
    assert.deepEqual(seen, ['WXYZ-9'])
    assert.deepEqual(c.sleeps, [first])
    f.assertSettled()
  }
})

test('设备码登录：一直 403 等到 15 分钟截止，按过期收场（只说发生了什么，不猜是不是账号没开设备码登录），不多发一次轮询', async () => {
  const clock = fakeClock()
  const fake = fakeFetch((call, n) => (n === 1 ? { json: DEVICE } : { status: 403, text: '' }))
  const result = await startCodexDeviceLogin({ fetch: fake.fetch, now: clock.now, monotonic: clock.monotonic, sleep: clock.sleep, onCode: () => {} })
  assert.equal(result.ok, false)
  assert.equal(result.outcome, 'expired')
  assert.equal(result.message, '设备码已过期：15 分钟内没有完成授权')
  assert.equal(clock.sleeps.reduce((a, b) => a + b, 0), 15 * 60_000)
  assert.equal(fake.calls.length, 1 + clock.sleeps.length - 1)
  fake.assertSettled()
  // 截止时间可配；服务端说 expired_token 也是过期。
  const short = fakeClock()
  const quick = fakeFetch((call, n) => (n === 1 ? { json: DEVICE } : { status: 400, json: { error: 'expired_token' } }))
  const expired = await startCodexDeviceLogin({ fetch: quick.fetch, now: short.now, monotonic: short.monotonic, sleep: short.sleep, onCode: () => {}, deadlineMs: 60_000 })
  assert.equal(expired.outcome, 'expired')
  assert.equal(expired.error, 'expired_token')
  assert.equal(expired.message, '设备码已过期：1 分钟内没有完成授权')
})

test('设备码登录：申请用户码 404 是服务端没开（不提账号开关），其它失败如实带上服务端的话；响应不合格就不开始轮询', async () => {
  const cases = [
    [{ status: 404, text: '' }, 'disabled', /^这个登录服务端没有开放设备码登录（HTTP 404），请改用「OAuth 登录」$/],
    [{ status: 404, json: { error: { code: 'not_found', message: 'Device code login is not enabled' } } }, 'disabled', /请改用「OAuth 登录」：Device code login is not enabled$/],
    [{ status: 403, json: { error: { code: 'unsupported_country_region_territory', message: 'Country, region, or territory not supported' } } }, 'failed', /^ChatGPT 设备码申请失败（HTTP 403）：Country, region, or territory not supported$/],
    [{ status: 500, text: 'upstream exploded\nsecond line' }, 'failed', /HTTP 500）：upstream exploded$/],
    [{ status: 403, text: '<!DOCTYPE html><title>Just a moment</title>', headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } }, 'failed', /Cloudflare 挑战页/],
    [{ json: { user_code: 'ABCD-1234' } }, 'failed', /缺少 device_auth_id/],
    [{ json: { device_auth_id: 'D', user_code: 'AB CD\u001b[2J' } }, 'failed', /user_code 格式不对/],
    [{ json: [1, 2] }, 'failed', /不是 JSON 对象/],
    [{ size: 2 * 1024 * 1024 }, 'failed', /超过 1 MiB/],
    [new TypeError('fetch failed'), 'failed', /连不上 auth\.openai\.com（申请设备码）/],
  ]
  for (const [reply, outcome, pattern] of cases) {
    const fake = fakeFetch(() => reply)
    let reported = false
    const result = await startCodexDeviceLogin({ fetch: fake.fetch, onCode: () => { reported = true } })
    assert.equal(result.ok, false)
    assert.equal(result.outcome, outcome, JSON.stringify(reply))
    assert.match(result.message, pattern)
    assert.ok(!/设置/.test(result.message) || outcome !== 'disabled', '服务端没开时不提账号开关')
    assert.equal(reported, false)
    assert.equal(fake.calls.length, 1)
    fake.assertSettled()
  }
  const fake = fakeFetch(() => ({ size: 2 * 1024 * 1024 }))
  await startCodexDeviceLogin({ fetch: fake.fetch, onCode: () => {} })
  assert.equal(fake.bodies[0].cancelled, true)
  // 经驱动：服务端没开是 failed，带原话。
  const driver = codexDeviceLogin({ fetch: fakeFetch(() => ({ status: 404, text: '' })).fetch }, () => {})
  assert.deepEqual(await driver.done, { ok: false, state: 'failed', message: '这个登录服务端没有开放设备码登录（HTTP 404），请改用「OAuth 登录」' })
})

test('设备码登录：403/404 不论体里是什么码都算还在等；别的状态上账号或工作区不允许、被拒、其它错误都如实失败（抹掉设备码）；偶发的 5xx 继续，连续三次才失败；换令牌失败只用固定文案', async () => {
  const run = async (handler) => {
    const clock = fakeClock()
    const fake = fakeFetch(handler)
    const result = await startCodexDeviceLogin({ fetch: fake.fetch, now: clock.now, monotonic: clock.monotonic, sleep: clock.sleep, onCode: () => {} })
    fake.assertSettled()
    return { result, fake, clock }
  }
  // Codex 的 poll_for_token 把 403、404 一律当作还在等：等待体里的码就算像「不允许」「被拒」，也不能第一次轮询就结束登录。
  for (const code of ['device_code_login_disabled', 'authorization_not_allowed_yet', 'access_denied_pending', 'deviceauth_authorization_unknown']) {
    for (const status of [403, 404]) {
      const { result, fake } = await run((call, n) => (n === 1 ? { json: DEVICE } : { status, json: { error: { code, message: `waiting (${DEVICE.device_auth_id})` } } }))
      assert.equal(result.outcome, 'expired', code + ' ' + status)
      assert.ok(fake.calls.length > 100, code + ' ' + status)
    }
  }
  {
    const { result, fake } = await run((call, n) => (n === 1 ? { json: DEVICE } : { status: 400, json: { error: { code: 'device_code_login_disabled', message: `Device code login is disabled for this workspace (${DEVICE.device_auth_id})` } } }))
    assert.equal(result.outcome, 'failed')
    assert.equal(result.error, 'device_code_login_disabled')
    assert.equal(result.status, 400)
    assert.equal(result.message, 'ChatGPT 不允许这次设备码登录（HTTP 400，device_code_login_disabled）：Device code login is disabled for this workspace (…)')
    assertNoSecrets(result, [DEVICE.device_auth_id])
    assert.equal(fake.calls.length, 2)
  }
  {
    const { result } = await run((call, n) => (n === 1 ? { json: DEVICE } : { status: 401, json: { error: 'access_denied' } }))
    assert.equal(result.outcome, 'denied')
    assert.equal(result.message, '已在验证页拒绝了这次登录：access_denied')
  }
  {
    const { result } = await run((call, n) => (n === 1 ? { json: DEVICE } : { status: 400, json: { error: 'invalid_request', error_description: `bad device ${DEVICE.device_auth_id}` } }))
    assert.equal(result.outcome, 'failed')
    assert.equal(result.message, 'ChatGPT 设备码登录失败（HTTP 400，invalid_request）：bad device …')
  }
  {
    // 5xx、断网、429 夹着 pending：pending 让连续失败的计数归零；429 放慢 5 秒。
    const { result, clock } = await run((call, n) => {
      if (n === 1) return { json: DEVICE }
      if (n === 2) return { status: 503, text: 'upstream unavailable' }
      if (n === 3) return new TypeError('fetch failed')
      if (n === 4) return { status: 403, text: '' }
      if (n === 5) return { status: 429, text: '' }
      if (n === 6) return { json: GRANT }
      return tokenReply()
    })
    assert.equal(result.ok, true)
    assert.deepEqual(clock.sleeps, [5000, 5000, 5000, 5000, 10000])
  }
  {
    const { result, fake } = await run((call, n) => (n === 1 ? { json: DEVICE } : { status: 502, text: 'bad gateway' }))
    assert.equal(result.outcome, 'failed')
    assert.equal(result.message, 'ChatGPT 登录轮询失败（HTTP 502）：bad gateway')
    assert.equal(fake.calls.length, 4)
  }
  {
    const { result } = await run((call, n) => (n === 1 ? { json: DEVICE } : { json: { authorization_code: 'X-CODE-1' } }))
    assert.equal(result.outcome, 'failed')
    assert.match(result.message, /缺授权码或 code_verifier/)
  }
  {
    const marker = 'MARKER-EXCHANGE-TEXT'
    const { result } = await run((call, n) => (n === 1 ? { json: DEVICE } : n === 2 ? { json: GRANT } : { status: 400, json: { error: 'invalid_grant', error_description: `${marker} ${GRANT.code_verifier}` } }))
    assert.equal(result.outcome, 'failed')
    assert.equal(result.message, 'ChatGPT 换取令牌失败（HTTP 400，invalid_grant）')
    assertNoSecrets(result, [marker, GRANT.code_verifier, GRANT.authorization_code, DEVICE.device_auth_id])
  }
})

test('设备码登录：在每一个等待处取消都以 cancelled 收场，进行中的请求被中止，登录信号上不留监听', async () => {
  const hangAt = async (target) => {
    const controller = new AbortController()
    const clock = fakeClock()
    const fake = fakeFetch((call, n) => {
      if (n === target) { setImmediate(() => controller.abort()); return 'hang' }
      return n === 1 ? { json: DEVICE } : n === 2 ? { json: GRANT } : tokenReply()
    })
    const result = await startCodexDeviceLogin({ fetch: fake.fetch, now: clock.now, monotonic: clock.monotonic, sleep: clock.sleep, signal: controller.signal, onCode: () => {} })
    assert.deepEqual(result, { ok: false, outcome: 'cancelled', message: '已取消' }, String(target))
    assert.equal(fake.calls[target - 1].signal.aborted, true)
    assert.equal(fake.calls.length, target)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    fake.assertSettled()
  }
  await hangAt(1) // 申请用户码中
  await hangAt(2) // 轮询中
  await hangAt(3) // 换令牌中
  // 等待间隔中（真的 abortableSleep：定时器随之清掉）。
  {
    const before = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length
    const fake = fakeFetch(() => ({ json: DEVICE }))
    const controller = new AbortController()
    const pending = startCodexDeviceLogin({ fetch: fake.fetch, signal: controller.signal, onCode: () => setImmediate(() => controller.abort()) })
    assert.deepEqual(await pending, { ok: false, outcome: 'cancelled', message: '已取消' })
    assert.equal(fake.calls.length, 1)
    await ticks()
    assert.equal(process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length, before)
  }
  // 还没发请求就已取消。
  {
    const fake = fakeFetch(() => ({ json: DEVICE }))
    assert.equal((await startCodexDeviceLogin({ fetch: fake.fetch, signal: AbortSignal.abort(), onCode: () => {} })).outcome, 'cancelled')
    assert.equal(fake.calls.length, 0)
  }
  // 经驱动：身份不符、正在注销新令牌时取消，结果是 cancelled。
  {
    const clock = fakeClock()
    const fake = fakeFetch((call, n) => (n === 1 ? { json: DEVICE } : n === 2 ? { json: GRANT } : call.url.endsWith('/oauth/revoke') ? 'hang' : tokenReply()))
    const driver = codexDeviceLogin({ fetch: fake.fetch, now: clock.now, monotonic: clock.monotonic, sleep: clock.sleep, expect: { chatgptUserId: 'user-other' } }, () => {})
    for (let i = 0; i < 50 && fake.calls.length < 4; i++) await tick()
    assert.equal(fake.calls.length, 4)
    driver.cancel()
    assert.deepEqual(await driver.done, { ok: false, state: 'cancelled', message: '已取消' })
    fake.assertSettled()
  }
  // abortableSleep 本身：到点结束、取消立刻拒绝，监听都摘掉。
  await abortableSleep(1)
  const controller = new AbortController()
  const waiting = abortableSleep(60_000, controller.signal)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1)
  controller.abort()
  await assert.rejects(waiting, (error) => error.name === 'AbortError')
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('设备码登录驱动：经 host/login.js 报链接与码、成功交回凭据包；重新登录登进别人就失败，complete 不会被调用', async () => {
  const clock = fakeClock()
  const approve = deferred()
  const fake = fakeFetch(async (call, n) => {
    if (n === 1) return { json: DEVICE }
    if (n === 2) { await approve.promise; return { json: GRANT } }
    return tokenReply()
  })
  const completed = []
  const logins = createLoginManager()
  const started = logins.start({
    provider: 'chatgpt', method: 'codex-device', accountId: null, key: 'chatgpt:new',
    start: (update) => codexDeviceLogin({ fetch: fake.fetch, now: clock.now, monotonic: clock.monotonic, sleep: clock.sleep }, update),
    complete: async (result) => { completed.push(result); return { accountId: 'chatgpt-2', inventory: null } },
  })
  await ticks()
  const pending = logins.status(started.id)
  assert.equal(pending.state, 'pending')
  assert.equal(pending.url, 'https://auth.openai.com/codex/device')
  assert.equal(pending.userCode, 'ABCD-1234')
  assert.equal(pending.needsCode, false)
  assert.equal(pending.acceptsCallback, false)
  assert.equal(pending.message, null)
  approve.resolve()
  await ticks()
  const done = logins.status(started.id)
  assert.equal(done.state, 'authorized')
  assertNoSecrets(done, [ACCESS, REFRESH, DEVICE.device_auth_id, GRANT.authorization_code, GRANT.code_verifier])
  assert.equal(parseCodexBundle(completed[0].secret).refreshToken, REFRESH)
  assert.deepEqual(completed[0].account, { email: 'owner@example.com', plan: 'plus' })
  fake.assertSettled()

  const other = fakeFetch((call, n) => (n === 1 ? { json: DEVICE } : n === 2 ? { json: GRANT } : call.url.endsWith('/oauth/revoke') ? { status: 200, text: '' } : tokenReply()))
  let called = false
  const relogin = logins.start({
    provider: 'chatgpt', method: 'codex-device', accountId: 'chatgpt-2', key: 'chatgpt:chatgpt-2',
    start: (update) => codexDeviceLogin({ fetch: other.fetch, now: clock.now, monotonic: clock.monotonic, sleep: clock.sleep, expect: { chatgptAccountId: ACCOUNT_ID, chatgptUserId: 'user-original' } }, update),
    complete: async () => { called = true; return { accountId: 'x', inventory: null } },
  })
  await ticks(40)
  const refused = logins.status(relogin.id)
  assert.equal(refused.state, 'failed')
  assert.match(refused.message, /另一个 ChatGPT 账号或工作区/)
  assert.equal(called, false)
  assert.equal(other.calls.at(-1).url, 'https://auth.openai.com/oauth/revoke')
  logins.close()
})

test('登录已经结束之后才换到的令牌：不交出去，注销一次（不留一个活的授权）', async () => {
  // 设备码：换到令牌、正要收尾时被取消。
  const clock = fakeClock()
  const fake = fakeFetch((call, n) => (n === 1 ? { json: DEVICE } : n === 2 ? { json: GRANT } : call.url.endsWith('/oauth/revoke') ? { status: 200, text: '' } : tokenReply()))
  /** @type {any} */
  let driver
  driver = codexDeviceLogin({ fetch: fake.fetch, now: clock.now, monotonic: clock.monotonic, sleep: clock.sleep }, (patch) => { if (patch.state === 'verifying') driver.cancel() })
  assert.deepEqual(await driver.done, { ok: false, state: 'cancelled', message: '已取消' })
  await ticks(10)
  const revoked = fake.calls.filter((call) => call.url.endsWith('/oauth/revoke'))
  assert.equal(revoked.length, 1)
  assert.equal(revoked[0].json.token, REFRESH)
  fake.assertSettled()

  // 浏览器贴回：换令牌的回答已经读完，登录却在交回之前结束了（过期计时器、取消按钮）。
  const timers = fakeTimers()
  let cancelOnNextNow = false
  const browserFetch = fakeFetch((call) => {
    if (call.url.endsWith('/oauth/revoke')) return { status: 200, text: '' }
    cancelOnNextNow = true
    return tokenReply()
  })
  // 换令牌读完回答、算过期时间时（交回之前的最后一步）恰好被取消。
  const now = () => {
    if (cancelOnNextNow) { cancelOnNextNow = false; browser.cancel() }
    return clock.now()
  }
  /** @type {any} */
  let view = {}
  const browser = codexBrowserLogin({ fetch: browserFetch.fetch, now, setTimeout: timers.set, clearTimeout: timers.clear }, (patch) => { view = { ...view, ...patch } })
  const state = new URL(view.url).searchParams.get('state')
  assert.deepEqual(browser.relay(`http://localhost:1455/auth/callback?code=AUTHCODE-late-0001&state=${state}`), { ok: true })
  assert.deepEqual(await browser.done, { ok: false, state: 'cancelled', message: '已取消' })
  await ticks(10)
  const lateRevokes = browserFetch.calls.filter((call) => call.url.endsWith('/oauth/revoke'))
  assert.equal(lateRevokes.length, 1)
  assert.equal(lateRevokes[0].json.token, REFRESH)
  assert.equal(timers.active(), 0)
  browserFetch.assertSettled()
})

// ── 刷新与注销 ────────────────────────────────────────────────────────────────

test('刷新：JSON 请求体只有三项（键按字母序，照 Codex），不带 scope；轮换、没给新 refresh token、过期时间的后备都对', async () => {
  const clock = fakeClock()
  const fake = fakeFetch((call, n) => {
    if (n === 1) return { json: { access_token: ACCESS, refresh_token: 'RT-NEW', expires_in: 1800, id_token: idTokenOf() } }
    if (n === 2) return { json: { access_token: ACCESS } }
    return { json: { access_token: 'opaque-access' } }
  })
  const first = await refreshCodexTokens({ fetch: fake.fetch, now: clock.now, refreshToken: 'RT-OLD' })
  assert.deepEqual(first, { ok: true, accessToken: ACCESS, refreshToken: 'RT-NEW', idToken: idTokenOf(), expiresAt: T0 + 1800_000 })
  const [call] = fake.calls
  assert.equal(call.url, 'https://auth.openai.com/oauth/token')
  assert.equal(call.redirect, 'error')
  assert.equal(call.headers['content-type'], 'application/json')
  assert.equal(call.raw, `{"client_id":"${CODEX_CLIENT_ID}","grant_type":"refresh_token","refresh_token":"RT-OLD"}`)
  assert.equal(call.headers.originator, 'forge_subscription')
  const second = await refreshCodexTokens({ fetch: fake.fetch, now: clock.now, refreshToken: 'RT-OLD' })
  assert.deepEqual(second, { ok: true, accessToken: ACCESS, refreshToken: null, idToken: null, expiresAt: (T0 / 1000 + 3600) * 1000 })
  const third = await refreshCodexTokens({ fetch: fake.fetch, now: clock.now, refreshToken: 'RT-OLD' })
  assert.equal(third.expiresAt, T0 + FALLBACK_LIFETIME_MS)
  fake.assertSettled()
})

test('刷新：失败分三类（照 Codex 的分类表）；消息只有固定文案、状态与错误码，没有服务端原文与令牌', async () => {
  const secret = 'RT-SECRET-OLD-REFRESH'
  const marker = 'MARKER-REFRESH-TEXT'
  const cases = [
    [{ status: 401, json: { error: { message: `${marker} ${secret}` } } }, { kind: 'needs-login', status: 401, error: null }],
    [{ status: 401, text: '' }, { kind: 'needs-login', status: 401, error: null }],
    [{ status: 400, json: { error: 'invalid_grant', error_description: `${marker} ${secret}` } }, { kind: 'needs-login', status: 400, error: 'invalid_grant' }],
    [{ status: 400, json: { error: { code: 'refresh_token_expired', message: marker } } }, { kind: 'needs-login', status: 400, error: 'refresh_token_expired' }],
    [{ status: 401, json: { error: { code: 'refresh_token_reused' } } }, { kind: 'needs-login', status: 401, error: 'refresh_token_reused' }],
    [{ status: 403, json: { code: 'refresh_token_invalidated' } }, { kind: 'needs-login', status: 403, error: 'refresh_token_invalidated' }],
    [{ status: 400, json: { error: 'invalid_refresh_token' } }, { kind: 'needs-login', status: 400, error: 'invalid_refresh_token' }],
    [{ status: 200, json: { error: 'REFRESH_TOKEN_REUSED' } }, { kind: 'needs-login', status: 200, error: 'refresh_token_reused' }],
    [{ status: 429, json: { error: 'rate_limited' }, headers: { 'retry-after': '7' } }, { kind: 'retry', status: 429, error: 'rate_limited', retryAfterMs: 7000 }],
    [{ status: 429, text: '', headers: { 'retry-after': '9999' } }, { kind: 'retry', status: 429, error: null, retryAfterMs: 120_000 }],
    [{ status: 503, text: `service unavailable ${marker}` }, { kind: 'retry', status: 503, error: null }],
    [{ status: 500, json: { error: 'server_error' } }, { kind: 'retry', status: 500, error: 'server_error' }],
    [{ status: 403, text: '<!DOCTYPE html><html>challenge</html>', headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } }, { kind: 'retry', status: 403, error: null }],
    [{ status: 400, text: '<html><body>blocked</body></html>' }, { kind: 'retry', status: 400, error: null }],
    // invalid_grant 只有在 400 上才算作废（同 Codex）；invalid_client 也不算（不让一次客户端故障把账号弄成要重新登录）。
    [{ status: 403, json: { error: 'invalid_grant' } }, { kind: 'unknown', status: 403, error: 'invalid_grant' }],
    [{ status: 400, json: { error: 'invalid_client' } }, { kind: 'unknown', status: 400, error: 'invalid_client' }],
    [{ status: 400, json: { error: 'invalid_request', error_description: marker } }, { kind: 'unknown', status: 400, error: 'invalid_request' }],
    [{ status: 403, json: { error: { code: 'unsupported_country_region_territory' } } }, { kind: 'unknown', status: 403, error: 'unsupported_country_region_territory' }],
    [{ status: 400, json: { error: 'not a code!' } }, { kind: 'unknown', status: 400, error: null }],
    [{ status: 302, text: '', headers: { location: 'https://evil.example/' } }, { kind: 'unknown', status: 302, error: null }],
    [{ status: 200, text: 'not json' }, { kind: 'unknown', status: 200, error: null }],
    [{ status: 200, json: { token_type: 'Bearer' } }, { kind: 'unknown', status: 200, error: null }],
    [{ status: 200, size: 2 * 1024 * 1024 }, { kind: 'unknown', status: 200, error: null }],
    [new TypeError(`fetch failed ${secret}`), { kind: 'unknown', status: null, error: null }],
  ]
  for (const [reply, expected] of cases) {
    const fake = fakeFetch(() => reply)
    const result = await refreshCodexTokens({ fetch: fake.fetch, refreshToken: secret })
    assert.equal(result.ok, false)
    const { message, ...rest } = result
    assert.deepEqual(rest, { ok: false, ...expected }, JSON.stringify(reply))
    assert.match(message, /ChatGPT 刷新令牌/)
    assertNoSecrets(result, [secret, marker])
    fake.assertSettled()
  }
  const fake = fakeFetch(() => ({ json: { refresh_token: 'RT-ROTATED' } }))
  const rotated = await refreshCodexTokens({ fetch: fake.fetch, refreshToken: secret })
  assert.equal(rotated.kind, 'unknown')
  assert.equal(rotated.refreshToken, 'RT-ROTATED')
  assert.ok(!rotated.message.includes('RT-ROTATED'))

  // 超时：由自己的时限中止，结果是 unknown；不理会中止的 fetch 事后才给的响应体也会被取消。
  const hung = fakeFetch(() => 'hang')
  const timedOut = await refreshCodexTokens({ fetch: hung.fetch, refreshToken: 'RT-X', timeoutMs: 20 })
  assert.deepEqual({ kind: timedOut.kind, message: timedOut.message }, { kind: 'unknown', message: 'ChatGPT 刷新令牌超时' })
  assert.equal(hung.calls[0].signal.reason.name, 'TimeoutError')
  const late = deferred()
  const stubborn = fakeFetch(() => late.promise)
  assert.equal((await refreshCodexTokens({ fetch: stubborn.fetch, refreshToken: 'RT-X', timeoutMs: 10 })).kind, 'unknown')
  late.resolve(ok('AT-LATE', 'RT-LATE'))
  await ticks(10)
  assert.equal(stubborn.bodies[0].cancelled, true)
  stubborn.assertSettled()
})

test('注销：JSON 体照 Codex；2xx 即成功；5xx 与断网退避重试（最多 3 次、总共 30 秒内），4xx 不重试；没确认时如实说，话里没有令牌', async () => {
  const run = async (handler, options = {}) => {
    const clock = fakeClock()
    const fake = fakeFetch(handler)
    const result = await revokeCodexToken({ fetch: fake.fetch, sleep: clock.sleep, monotonic: clock.monotonic, refreshToken: 'RT-SECRET-REVOKE', ...options })
    fake.assertSettled()
    return { result, fake, clock }
  }
  {
    const { result, fake } = await run(() => ({ status: 200, text: '' }))
    assert.deepEqual(result, { ok: true })
    assert.equal(fake.calls[0].url, 'https://auth.openai.com/oauth/revoke')
    assert.deepEqual(fake.calls[0].json, { client_id: CODEX_CLIENT_ID, token: 'RT-SECRET-REVOKE', token_type_hint: 'refresh_token' })
  }
  {
    const { result, fake, clock } = await run((call, n) => (n < 3 ? { status: 503, text: 'busy' } : { status: 200, text: '' }))
    assert.deepEqual(result, { ok: true })
    assert.equal(fake.calls.length, 3)
    assert.deepEqual(clock.sleeps, [1000, 2000])
  }
  {
    const { result, fake } = await run(() => ({ status: 400, json: { error: 'invalid_request', error_description: 'RT-SECRET-REVOKE is bad' } }))
    assert.deepEqual(result, { ok: false, confirmed: false, status: 400, error: 'invalid_request', message: '远端没有确认注销（注销 ChatGPT 登录失败（HTTP 400，invalid_request）），本地凭据照样清掉' })
    assert.equal(fake.calls.length, 1)
  }
  {
    const { result, fake } = await run(() => new TypeError('fetch failed RT-SECRET-REVOKE'))
    assert.equal(result.ok, false)
    assert.match(result.message, /连不上 auth\.openai\.com/)
    assertNoSecrets(result, ['RT-SECRET-REVOKE'])
    assert.equal(fake.calls.length, 3)
  }
  {
    // 总时长有上限：剩下的时间不够退避就不再试。
    const { fake } = await run(() => ({ status: 502, text: '' }), { budgetMs: 1500 })
    assert.equal(fake.calls.length, 2)
  }
  {
    const controller = new AbortController()
    controller.abort()
    const { result, fake } = await run(() => ({ status: 200, text: '' }), { signal: controller.signal })
    assert.equal(result.ok, false)
    assert.equal(fake.calls.length, 0)
  }
})

// ── 令牌管理 ──────────────────────────────────────────────────────────────────

/** 令牌管理器 + 假时钟 + 告警收集。 */
function managerWith(handler, options = {}) {
  const clock = fakeClock()
  const fake = fakeFetch(handler)
  const warnings = []
  const manager = createTokenManager({
    fetch: fake.fetch, now: clock.now, monotonic: clock.monotonic, sleep: (ms) => clock.sleep(ms), random: () => 0.5,
    logger: { warn: (message) => warnings.push(message) },
    ...options,
  })
  return { clock, fake, warnings, manager }
}

test('令牌管理：还新鲜就直接给，不发请求；快到期时刷新，先写回再放调用方继续；凭据包里身份不变、刷新时间更新', async () => {
  const { clock, fake, manager } = managerWith(() => ok('AT-ONE', 'RT-ONE'))
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 + 10 * 60_000 }))
  assert.equal(await manager.getValid('acc', accessor), 'AT-ZERO')
  assert.equal(fake.calls.length, 0)

  // 只剩 30 秒，撑不过一次刷新的总时限（45 秒 + 5 秒余量）：等刷新。
  clock.advance(10 * 60_000 - 30_000)
  const gate = deferred()
  store.gate = gate.promise
  let resolved = false
  const pending = manager.getValid('acc', accessor).then((token) => { resolved = true; store.events.push('resolved'); return token })
  await ticks(10)
  assert.equal(fake.calls.length, 1)
  assert.deepEqual(fake.calls[0].json, { client_id: CODEX_CLIENT_ID, grant_type: 'refresh_token', refresh_token: 'RT-SECRET-ZERO' })
  assert.equal(resolved, false, '写回之前不该放调用方继续')
  gate.resolve()
  store.gate = null
  assert.equal(await pending, 'AT-ONE')
  assert.deepEqual(store.events, ['write-start', 'write-end', 'resolved'])
  assert.deepEqual(parseCodexBundle(store.value), {
    ...parseCodexBundle(bundleOf()), accessToken: 'AT-ONE', refreshToken: 'RT-ONE', expiresAt: clock.now() + 3600_000, lastRefresh: clock.now(),
  })
  assert.deepEqual(manager.inspect('acc'), { refreshing: false, unsaved: false, coolingDownMs: 0 })
  fake.assertSettled()
})

test('令牌管理：并发——同一账号几百个调用方只发一次刷新、拿到同一个令牌；多个账号各刷各的', async () => {
  const release = deferred()
  const { fake, manager } = managerWith(async (call) => { await release.promise; return ok('AT-' + call.json.refresh_token, 'RT-NEXT-' + call.json.refresh_token) })
  const stores = Array.from({ length: 20 }, (_, i) => memoryAccessor(bundleOf({ refreshToken: 'RT-SECRET-' + i, expiresAt: T0 + 1000 })))
  const callers = stores.flatMap(({ accessor }, i) => Array.from({ length: 25 }, () => manager.getValid('acc-' + i, accessor)))
  await ticks(10)
  assert.equal(fake.calls.length, 20)
  release.resolve()
  const tokens = await Promise.all(callers)
  for (let i = 0; i < 20; i++) {
    assert.ok(tokens.slice(i * 25, i * 25 + 25).every((token) => token === 'AT-RT-SECRET-' + i))
    assert.equal(stores[i].store.writes.length, 1)
    assert.equal(parseCodexBundle(stores[i].store.value).refreshToken, 'RT-NEXT-RT-SECRET-' + i)
  }
  assert.equal(fake.calls.length, 20)
  assert.equal(manager.size(), 20)
  for (let i = 0; i < 20; i++) manager.forget('acc-' + i)
  assert.equal(manager.size(), 0)
  fake.assertSettled()
})

test('令牌管理：调用方取消只让它自己离开，刷新照常跑完并写回；调用方信号上不留监听', async () => {
  const release = deferred()
  const { fake, manager } = managerWith(async () => { await release.promise; return ok('AT-ONE', 'RT-ONE') })
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 + 1000 }))
  const controller = new AbortController()
  const caller = manager.getValid('acc', accessor, { signal: controller.signal })
  await ticks(10)
  assert.equal(fake.calls.length, 1)
  controller.abort()
  await assert.rejects(caller, (error) => error.name === 'AbortError')
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  assert.equal(fake.calls[0].signal.aborted, false)
  assert.equal(manager.inspect('acc').refreshing, true)
  release.resolve()
  assert.equal(await manager.getValid('acc', accessor), 'AT-ONE')
  assert.equal(fake.calls.length, 1)
  assert.equal(parseCodexBundle(store.value).refreshToken, 'RT-ONE')
  const reads = store.reads
  await assert.rejects(manager.getValid('acc', accessor, { signal: AbortSignal.abort() }), (error) => error.name === 'AbortError')
  assert.equal(store.reads, reads)
  fake.assertSettled()

  // 读存储慢的时候取消：调用方立刻离开，监听摘掉。
  const slow = deferred()
  const lagging = { read: async () => { await slow.promise; return bundleOf() }, write: async () => {} }
  const reading = new AbortController()
  const pendingRead = manager.getValid('slow', lagging, { signal: reading.signal })
  await ticks(5)
  reading.abort()
  await assert.rejects(pendingRead, (error) => error.name === 'AbortError')
  assert.equal(getEventListeners(reading.signal, 'abort').length, 0)
  slow.resolve()

  // forceRefresh 在等别人的刷新时取消：只让它自己离开，那次刷新照常跑完。
  const hold = deferred()
  const other = managerWith(async () => { await hold.promise; return ok('AT-F', 'RT-F') })
  const held = memoryAccessor(bundleOf({ expiresAt: T0 + 1000 }))
  const first = other.manager.getValid('acc', held.accessor)
  await ticks(5)
  const forcing = new AbortController()
  const forced = other.manager.forceRefresh('acc', 'AT-ZERO', held.accessor, { signal: forcing.signal })
  await ticks(5)
  forcing.abort()
  await assert.rejects(forced, (error) => error.name === 'AbortError')
  assert.equal(getEventListeners(forcing.signal, 'abort').length, 0)
  hold.resolve()
  assert.equal(await first, 'AT-F')
  assert.equal(other.fake.calls.length, 1)
})

test('令牌管理：作废（refresh_token_expired 等）要求重新登录，之后不再打令牌接口；重新登录写入新凭据后恢复；错误与告警里没有令牌', async () => {
  const { fake, manager, warnings } = managerWith((call) => (call.json.refresh_token === 'RT-SECRET-ZERO' ? { status: 400, json: { error: { code: 'refresh_token_expired', message: 'token RT-SECRET-ZERO expired' } } } : ok('AT-NEW', 'RT-NEW')))
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 - 1 }))
  const error = await manager.getValid('acc', accessor).catch((e) => e)
  assert.ok(error instanceof ChatgptAuthError)
  assert.equal(error.code, CHATGPT_AUTH_CODES.NEEDS_LOGIN)
  assert.equal(error.outcome, 'needs-login')
  assert.equal(error.oauthError, 'refresh_token_expired')
  assert.equal(error.status, 400)
  assert.equal(error.message, 'ChatGPT 登录已失效，需要重新登录：ChatGPT 刷新令牌失败（HTTP 400，refresh_token_expired）')
  assertNoSecrets(error, ['RT-SECRET-ZERO', 'AT-ZERO'])
  assert.equal(fake.calls.length, 1)
  await assert.rejects(manager.getValid('acc', accessor), { code: 'NEEDS_LOGIN' })
  await assert.rejects(manager.forceRefresh('acc', 'AT-ZERO', accessor), { code: 'NEEDS_LOGIN' })
  assert.equal(fake.calls.length, 1)
  assert.equal(parseCodexBundle(store.value).refreshToken, 'RT-SECRET-ZERO')
  store.value = bundleOf({ accessToken: 'AT-RELOGIN', refreshToken: 'RT-RELOGIN', expiresAt: T0 + 3600_000 })
  manager.forget('acc')
  assert.equal(await manager.getValid('acc', accessor), 'AT-RELOGIN')
  store.value = undefined
  await assert.rejects(manager.getValid('acc', accessor), { code: 'NEEDS_LOGIN' })
  store.value = '{"v":1,"kind":"codex","broken":true}'
  await assert.rejects(manager.getValid('acc', accessor), { code: 'NEEDS_LOGIN' })
  for (const warning of warnings) assertNoSecrets(warning, ['RT-SECRET-ZERO'])
  fake.assertSettled()
})

test('令牌管理：不盲目重试——5xx、断网、超时都只发一次请求；旧令牌还能用就照给；冷却期内不再打接口；过期了报暂时不可用；只有 maxAttempts 放开时才对 5xx 退避再试', async () => {
  for (const failure of [{ status: 503, text: 'upstream down' }, new TypeError('fetch failed'), 'hang']) {
    let failing = true
    const { clock, fake, manager, warnings } = managerWith(() => (failing ? failure : ok('AT-ONE', 'RT-ONE')), { attemptTimeoutMs: 20 })
    const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 + 10_000 }))
    assert.equal(await manager.getValid('acc', accessor), 'AT-ZERO')
    assert.equal(fake.calls.length, 1, '只发了一次')
    assert.deepEqual(clock.sleeps, [])
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /旧 access token/)
    assert.equal(manager.inspect('acc').coolingDownMs, 15_000)
    assert.equal(await manager.getValid('acc', accessor), 'AT-ZERO')
    assert.equal(fake.calls.length, 1)
    clock.advance(5_000)
    const cooling = await manager.getValid('acc', accessor).catch((e) => e)
    assert.equal(cooling.code, CHATGPT_AUTH_CODES.TEMPORARILY_UNAVAILABLE)
    assert.ok(cooling.retryAfterMs > 0 && cooling.retryAfterMs <= 15_000)
    assert.equal(fake.calls.length, 1)
    clock.advance(15_000)
    const failed = await manager.getValid('acc', accessor).catch((e) => e)
    assert.equal(failed.code, CHATGPT_AUTH_CODES.TEMPORARILY_UNAVAILABLE)
    assert.equal(failed.retryAfterMs, 15_000)
    assert.equal(fake.calls.length, 2)
    assert.equal(parseCodexBundle(store.value).refreshToken, 'RT-SECRET-ZERO')
    clock.advance(15_000)
    failing = false
    assert.equal(await manager.getValid('acc', accessor), 'AT-ONE')
    assert.equal(manager.inspect('acc').coolingDownMs, 0)
    fake.assertSettled()
  }
  // maxAttempts 放开：只对服务端明确没处理的（5xx）退避再试，断网不再试。
  {
    const { clock, fake, manager } = managerWith(() => ({ status: 500, text: 'oops' }), { maxAttempts: 3 })
    const { accessor } = memoryAccessor(bundleOf({ expiresAt: T0 - 1 }))
    await assert.rejects(manager.getValid('acc', accessor), { code: 'TEMPORARILY_UNAVAILABLE', status: 500 })
    assert.equal(fake.calls.length, 3)
    assert.deepEqual(clock.sleeps, [200, 400])
  }
  {
    const { fake, manager } = managerWith(() => new TypeError('fetch failed'), { maxAttempts: 3 })
    const { accessor } = memoryAccessor(bundleOf({ expiresAt: T0 - 1 }))
    await assert.rejects(manager.getValid('acc', accessor), { code: 'TEMPORARILY_UNAVAILABLE', outcome: 'unknown' })
    assert.equal(fake.calls.length, 1)
  }
  // Retry-After 更长：冷却按它算。
  {
    const { fake, manager } = managerWith(() => ({ status: 429, json: { error: 'slow_down' }, headers: { 'retry-after': '40' } }))
    const { accessor } = memoryAccessor(bundleOf({ expiresAt: T0 - 1 }))
    const error = await manager.getValid('acc', accessor).catch((e) => e)
    assert.equal(error.retryAfterMs, 40_000)
    assert.equal(fake.calls.length, 1)
    assert.equal(manager.inspect('acc').coolingDownMs, 40_000)
  }
})

test('令牌管理：refresh_token_reused 先重读存储——存储里已是别处换过的新一对就采用（快到期就用它再刷一次）；还是这一把才要求重新登录', async () => {
  // 别的进程刚换过、而且还新鲜：采用，不算失败，不再发请求。
  {
    let accessorRef
    const { fake, manager } = managerWith(() => { accessorRef.store.value = bundleOf({ accessToken: 'AT-OTHER', refreshToken: 'RT-SECRET-OTHER', expiresAt: T0 + 3600_000 }); return { status: 401, json: { error: { code: 'refresh_token_reused' } } } })
    accessorRef = memoryAccessor(bundleOf({ expiresAt: T0 - 1 }))
    assert.equal(await manager.getValid('acc', accessorRef.accessor), 'AT-OTHER')
    assert.equal(fake.calls.length, 1)
    assert.equal(accessorRef.store.writes.length, 0)
    assert.equal(manager.inspect('acc').coolingDownMs, 0)
    assert.equal(await manager.getValid('acc', accessorRef.accessor), 'AT-OTHER')
    assert.equal(fake.calls.length, 1)
  }
  // 别处换过、但也快到期了：用存储里那把再刷一次，写回。
  {
    let accessorRef
    const { fake, manager } = managerWith((call, n) => {
      if (n === 1) { accessorRef.store.value = bundleOf({ accessToken: 'AT-OTHER', refreshToken: 'RT-SECRET-OTHER', expiresAt: T0 + 1000 }); return { status: 400, json: { error: 'refresh_token_reused' } } }
      return ok('AT-NEXT', 'RT-SECRET-NEXT')
    })
    accessorRef = memoryAccessor(bundleOf({ expiresAt: T0 - 1 }))
    assert.equal(await manager.getValid('acc', accessorRef.accessor), 'AT-NEXT')
    assert.equal(fake.calls.length, 2)
    assert.equal(fake.calls[1].json.refresh_token, 'RT-SECRET-OTHER')
    assert.equal(parseCodexBundle(accessorRef.store.value).refreshToken, 'RT-SECRET-NEXT')
  }
  // 存储里还是这一把：作废，要求重新登录，之后不再发请求。
  {
    const { fake, manager } = managerWith(() => ({ status: 401, json: { error: { code: 'refresh_token_reused' } } }))
    const { accessor } = memoryAccessor(bundleOf({ expiresAt: T0 - 1 }))
    const error = await manager.getValid('acc', accessor).catch((e) => e)
    assert.equal(error.code, 'NEEDS_LOGIN')
    assert.equal(error.oauthError, 'refresh_token_reused')
    await assert.rejects(manager.getValid('acc', accessor), { code: 'NEEDS_LOGIN' })
    assert.equal(fake.calls.length, 1)
  }
  // 401 之后的强制刷新撞上 reused、存储里是别处换来的新令牌：直接给它。
  {
    let accessorRef
    const { fake, manager } = managerWith(() => { accessorRef.store.value = bundleOf({ accessToken: 'AT-OTHER', refreshToken: 'RT-SECRET-OTHER', expiresAt: T0 + 3600_000 }); return { status: 400, json: { error: 'refresh_token_reused' } } })
    accessorRef = memoryAccessor(bundleOf({ expiresAt: T0 + 3600_000 }))
    assert.equal(await manager.forceRefresh('acc', 'AT-ZERO', accessorRef.accessor), 'AT-OTHER')
    assert.equal(fake.calls.length, 1)
  }
})

test('令牌管理：401 后的强制刷新——存储里已经换过就不再刷；同时几次只刷一次；冷却期内不打接口', async () => {
  const release = deferred()
  const { fake, manager } = managerWith(async (call, n) => { if (n === 1) await release.promise; return ok('AT-' + n, 'RT-' + n) })
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 + 3600_000 }))
  assert.equal(await manager.forceRefresh('acc', 'AT-STALE', accessor), 'AT-ZERO')
  assert.equal(fake.calls.length, 0)
  const first = manager.forceRefresh('acc', 'AT-ZERO', accessor)
  const second = manager.forceRefresh('acc', 'AT-ZERO', accessor)
  // 强制刷新在跑时，普通的取令牌等它（存着的那个刚被拒过）。
  const plain = manager.getValid('acc', accessor)
  await ticks(10)
  assert.equal(fake.calls.length, 1)
  release.resolve()
  assert.deepEqual(await Promise.all([first, second, plain]), ['AT-1', 'AT-1', 'AT-1'])
  assert.equal(fake.calls.length, 1)
  assert.equal(parseCodexBundle(store.value).accessToken, 'AT-1')
  await assert.rejects(manager.forceRefresh('acc', '', accessor), TypeError)
  fake.assertSettled()

  const down = managerWith(() => ({ status: 500, text: 'oops' }))
  const mem = memoryAccessor(bundleOf({ expiresAt: T0 + 20_000 }))
  assert.equal(await down.manager.getValid('acc', mem.accessor), 'AT-ZERO')
  assert.equal(down.fake.calls.length, 1)
  await assert.rejects(down.manager.forceRefresh('acc', 'AT-ZERO', mem.accessor), { code: 'TEMPORARILY_UNAVAILABLE' })
  assert.equal(down.fake.calls.length, 1)
})

test('令牌管理：轮换后写回失败——新的一对留在内存里继续用并补写；下一次刷新用新的 refresh token；存储里出现别处的新凭据就以存储为准', async () => {
  const { clock, fake, manager, warnings } = managerWith((call, n) => ok('AT-' + n, 'RT-SECRET-' + n))
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 }))
  store.failWrites = 2
  assert.equal(await manager.getValid('acc', accessor), 'AT-1')
  assert.equal(parseCodexBundle(store.value).refreshToken, 'RT-SECRET-ZERO')
  assert.equal(manager.inspect('acc').unsaved, true)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /没能写回/)
  assertNoSecrets(warnings[0], ['RT-SECRET-1', 'AT-1'])

  assert.equal(await manager.getValid('acc', accessor), 'AT-1')
  await ticks(10)
  assert.equal(fake.calls.length, 1)
  assert.equal(manager.inspect('acc').unsaved, true)
  // 补写又被拒绝（不是卡住，是直接报错）：之后的取令牌不再每一步都去写，隔一段（从存储时限起逐次加倍）才再试。
  const writesBefore = store.events.filter((event) => event === 'write-start').length
  for (let i = 0; i < 20; i++) assert.equal(await manager.getValid('acc', accessor), 'AT-1')
  await ticks(10)
  assert.equal(store.events.filter((event) => event === 'write-start').length, writesBefore, '间隔内不再补写')
  assert.equal(manager.inspect('acc').unsaved, true)
  clock.advance(10_000)
  assert.equal(await manager.getValid('acc', accessor), 'AT-1')
  await ticks(10)
  assert.equal(manager.inspect('acc').unsaved, false)
  assert.equal(parseCodexBundle(store.value).refreshToken, 'RT-SECRET-1')

  store.failWrites = Infinity
  clock.advance(3600_000)
  assert.equal(await manager.getValid('acc', accessor), 'AT-2')
  assert.equal(fake.calls[1].json.refresh_token, 'RT-SECRET-1')
  clock.advance(3600_000)
  assert.equal(await manager.getValid('acc', accessor), 'AT-3')
  assert.equal(fake.calls[2].json.refresh_token, 'RT-SECRET-2')
  assert.equal(parseCodexBundle(store.value).refreshToken, 'RT-SECRET-1')

  store.value = bundleOf({ accessToken: 'AT-ELSEWHERE', refreshToken: 'RT-ELSEWHERE', expiresAt: clock.now() + 3600_000 })
  assert.equal(await manager.getValid('acc', accessor), 'AT-ELSEWHERE')
  assert.equal(manager.inspect('acc').unsaved, false)
  for (const warning of warnings) assertNoSecrets(warning, ['RT-SECRET-1', 'RT-SECRET-2', 'RT-SECRET-3', 'AT-1', 'AT-2', 'AT-3'])

  // 宿主说这一条已经不归这个账号（移除或重新登录过）：不再重试，丢掉内存里的；轮换出的那一对也不交给这一步。
  // 存储里若还是刚轮换掉的那一串，它已经用过：要求登录，不把它交出去。
  const gone = managerWith(() => ok('AT-G', 'RT-SECRET-G'))
  const held = memoryAccessor(bundleOf({ expiresAt: T0 }))
  held.accessor.write = async () => { throw Object.assign(new Error('superseded'), { code: CREDENTIAL_SUPERSEDED }) }
  await assert.rejects(gone.manager.getValid('acc', held.accessor), { code: 'NEEDS_LOGIN' })
  assert.equal(gone.manager.inspect('acc').unsaved, false)
  assert.match(gone.warnings[0], /以存储里的为准/)
  // 存储里已经是别处写进来的一串（重新登录）：以它为准，不交出轮换出的那一对。
  const relogin = managerWith(() => ok('AT-G2', 'RT-SECRET-G2'))
  const swapped = memoryAccessor(bundleOf({ expiresAt: T0 }))
  swapped.accessor.write = async () => {
    swapped.store.value = bundleOf({ accessToken: 'AT-RELOGIN', refreshToken: 'RT-SECRET-RELOGIN', expiresAt: T0 + 3600_000 })
    throw Object.assign(new Error('superseded'), { code: CREDENTIAL_SUPERSEDED })
  }
  assert.deepEqual(await relogin.manager.getAuth('acc', swapped.accessor), { accessToken: 'AT-RELOGIN', accountId: ACCOUNT_ID })
  // 移除：存储空了，要求登录，内存里不为它留任何东西。
  const removed = managerWith(() => ok('AT-G3', 'RT-SECRET-G3'))
  const emptied = memoryAccessor(bundleOf({ expiresAt: T0 }))
  emptied.accessor.write = async () => { emptied.store.value = undefined; throw Object.assign(new Error('superseded'), { code: CREDENTIAL_SUPERSEDED }) }
  await assert.rejects(removed.manager.getValid('acc', emptied.accessor), { code: 'NEEDS_LOGIN' })
  for (let i = 0; i < 20 && removed.manager.size() > 0; i++) await ticks(1)
  assert.equal(removed.manager.size(), 0)
  fake.assertSettled()
})

test('令牌管理：一次写回永远不回——写队列过了时限照样往下走；补写同时只有一次、卡住就隔开再试；同一对只告警一次；不随取令牌次数增长', async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const { clock, fake, manager, warnings } = managerWith((call, n) => ok('AT-' + n, 'RT-SECRET-' + n), { storageTimeoutMs: 20 })
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 }))
  let hangs = 3
  let attempts = 0
  const realWrite = accessor.write
  accessor.write = (value) => { attempts++; if (hangs > 0) { hangs--; return new Promise(() => {}) } return realWrite(value) }

  assert.equal(await manager.getValid('acc', accessor), 'AT-1')
  assert.equal(attempts, 1)
  assert.equal(manager.inspect('acc').unsaved, true)
  assert.equal(warnings.length, 1)

  const many = await Promise.all(Array.from({ length: 500 }, () => manager.getValid('acc', accessor)))
  assert.ok(many.every((token) => token === 'AT-1'))
  await wait(40)
  for (let i = 0; i < 200; i++) await manager.getValid('acc', accessor)
  await wait(40)
  assert.equal(attempts, 2, '第一次写入卡住不堵死队列：第二次照样开始了；之后在间隔内不再起新的')
  clock.advance(20)
  await manager.getValid('acc', accessor)
  await wait(40)
  assert.equal(attempts, 3)
  clock.advance(20)
  await manager.getValid('acc', accessor)
  await wait(40)
  assert.equal(attempts, 3, '间隔已经加倍，还没到')
  clock.advance(20)
  await manager.getValid('acc', accessor)
  await wait(40)
  assert.equal(attempts, 4)
  assert.equal(parseCodexBundle(store.value).refreshToken, 'RT-SECRET-1')
  assert.equal(manager.inspect('acc').unsaved, false)
  assert.equal(warnings.length, 1, '同一对只告警一次')
  assert.equal(fake.calls.length, 1, '一直用的是同一对，没有再刷新')

  const stuck = managerWith((call, n) => ok('AT-S' + n, 'RT-SECRET-S' + n), { storageTimeoutMs: 20 })
  const frozen = memoryAccessor(bundleOf({ expiresAt: T0 }))
  let frozenAttempts = 0
  frozen.accessor.write = () => { frozenAttempts++; return new Promise(() => {}) }
  assert.equal(await stuck.manager.getValid('acc', frozen.accessor), 'AT-S1')
  await wait(40)
  const gc = /** @type {(() => void) | undefined} */ (globalThis.gc)
  const settledHeap = async () => { for (let i = 0; i < 4; i++) { gc?.(); await wait(10) } return process.memoryUsage().heapUsed }
  const before = await settledHeap()
  for (let i = 0; i < 20_000; i++) await stuck.manager.getValid('acc', frozen.accessor)
  await wait(40)
  const after = await settledHeap()
  assert.equal(frozenAttempts, 2)
  assert.equal(stuck.warnings.length, 1)
  if (gc !== undefined) assert.ok(after - before < 1024 * 1024, `两万次取令牌后堆多了 ${after - before} 字节`)
  fake.assertSettled()
})

test('令牌管理：提前刷新时手里的令牌还撑得过一次刷新——调用方不等，刷新在后台跑完并写回；快到期了才等', async () => {
  // 令牌接口的每次回答都由测试放行：第一次是后台刷新，第二次是快到期时的那次。
  const gates = [deferred(), deferred()]
  const { clock, fake, manager } = managerWith(async (call, n) => { await gates[n - 1].promise; return { status: 503, text: 'busy' } })
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 + 2 * 60_000 }))
  const shared = new AbortController()
  let settled = 0
  const callers = Array.from({ length: 1000 }, () => manager.getValid('acc', accessor, { signal: shared.signal }).then((token) => { settled++; return token }))
  await ticks(10)
  // 还有两分钟（撑得过 45 + 5 秒）：一千个调用方都立刻拿到当前的令牌，刷新还在跑，只有一次。
  assert.equal(settled, 1000)
  assert.ok((await Promise.all(callers)).every((token) => token === 'AT-ZERO'))
  assert.equal(manager.inspect('acc').refreshing, true)
  assert.equal(fake.calls.length, 1)
  assert.equal(getEventListeners(shared.signal, 'abort').length, 0)
  gates[0].resolve()
  for (let i = 0; i < 50 && manager.inspect('acc').refreshing; i++) await tick()
  assert.equal(manager.inspect('acc').refreshing, false)
  assert.equal(fake.calls.length, 1)
  // 失败之后的冷却期里：照样立刻给旧令牌，不再打接口。
  assert.equal(await manager.getValid('acc', accessor), 'AT-ZERO')
  assert.equal(fake.calls.length, 1)

  // 冷却过去、只剩 20 秒（撑不过一次刷新的总时限）：要等这次刷新。
  clock.advance(T0 + 2 * 60_000 - 20_000 - clock.now())
  let done = false
  const waiting = manager.getValid('acc', accessor).then((token) => { done = true; return token })
  await ticks(10)
  assert.equal(done, false, '快到期时要等刷新')
  assert.equal(fake.calls.length, 2)
  gates[1].resolve()
  // 刷新失败、旧令牌还剩 5 秒以上：等完以后照给旧的。
  assert.equal(await waiting, 'AT-ZERO')
  assert.equal(parseCodexBundle(store.value).refreshToken, 'RT-SECRET-ZERO')

  // 一次请求超时也只算一次，不盲目再发。
  const hung = managerWith(() => 'hang', { attemptTimeoutMs: 20 })
  const held = memoryAccessor(bundleOf({ expiresAt: T0 + 2 * 60_000 }))
  assert.equal(await hung.manager.getValid('acc', held.accessor), 'AT-ZERO')
  for (let i = 0; i < 300 && hung.manager.inspect('acc').refreshing; i++) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(hung.manager.inspect('acc').refreshing, false)
  assert.equal(hung.fake.calls.length, 1)
  assert.equal(hung.fake.calls[0].signal.reason.name, 'TimeoutError')

  const good = managerWith(() => ok('AT-NEW', 'RT-NEW'))
  const fresh = memoryAccessor(bundleOf({ expiresAt: T0 + 4 * 60_000 }))
  assert.equal(await good.manager.getValid('acc', fresh.accessor), 'AT-ZERO')
  for (let i = 0; i < 200 && parseCodexBundle(fresh.store.value).refreshToken !== 'RT-NEW'; i++) await tick()
  assert.equal(parseCodexBundle(fresh.store.value).refreshToken, 'RT-NEW')
  assert.equal(await good.manager.getValid('acc', fresh.accessor), 'AT-NEW')
  assert.equal(good.fake.calls.length, 1)
  fake.assertSettled()
})

test('令牌管理：服务端换了 refresh token 却没给 access token——先存下新的那把，再用它试一次（只此一次）；没轮换时新的 access token 照样写回', async () => {
  {
    const { fake, manager } = managerWith((call, n) => (n === 1 ? { json: { refresh_token: 'RT-SECRET-MID' } } : ok('AT-FINAL', 'RT-SECRET-FINAL')))
    const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 }))
    assert.equal(await manager.getValid('acc', accessor), 'AT-FINAL')
    assert.equal(fake.calls[1].json.refresh_token, 'RT-SECRET-MID')
    assert.deepEqual(store.writes.map((value) => [parseCodexBundle(value).refreshToken, parseCodexBundle(value).expiresAt === 0]), [['RT-SECRET-MID', true], ['RT-SECRET-FINAL', false]])
  }
  {
    const { fake, manager } = managerWith((call, n) => ({ json: { refresh_token: 'RT-SECRET-R' + n } }))
    const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 }))
    await assert.rejects(manager.getValid('acc', accessor), { code: 'TEMPORARILY_UNAVAILABLE' })
    assert.equal(fake.calls.length, 2)
    assert.equal(parseCodexBundle(store.value).refreshToken, 'RT-SECRET-R2')
  }
  {
    const { clock, fake, manager } = managerWith((call, n) => ({ json: { access_token: 'AT-' + n, expires_in: 3600 } }))
    const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 }))
    assert.equal(await manager.getValid('acc', accessor), 'AT-1')
    assert.equal(parseCodexBundle(store.value).refreshToken, 'RT-SECRET-ZERO')
    assert.equal(parseCodexBundle(store.value).accessToken, 'AT-1')
    clock.advance(3600_000)
    store.failWrites = 1
    assert.equal(await manager.getValid('acc', accessor), 'AT-2')
    assert.equal(await manager.getValid('acc', accessor), 'AT-2')
    await ticks(10)
    assert.equal(parseCodexBundle(store.value).accessToken, 'AT-2')
    assert.equal(fake.calls.length, 2)
  }
})

test('令牌管理：刷新带回的 id_token——同一个人就更新套餐；另一个工作区不采纳并告警；accessor 工厂、读不出存储、配置错误', async () => {
  {
    const { manager, warnings } = managerWith(() => ({ json: { access_token: 'AT-1', refresh_token: 'RT-1', id_token: idTokenOf({ chatgpt_plan_type: 'pro' }), expires_in: 60 } }))
    const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 }))
    await manager.getValid('acc', accessor)
    assert.equal(parseCodexBundle(store.value).plan, 'pro')
    assert.equal(warnings.length, 0)
  }
  {
    const { manager, warnings } = managerWith(() => ({ json: { access_token: 'AT-1', refresh_token: 'RT-1', id_token: idTokenOf({ chatgpt_account_id: 'acc-elsewhere' }), expires_in: 60 } }))
    const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 }))
    assert.equal(await manager.getValid('acc', accessor), 'AT-1')
    assert.equal(parseCodexBundle(store.value).chatgptAccountId, ACCOUNT_ID)
    assert.equal(parseCodexBundle(store.value).idToken, null)
    assert.match(warnings[0], /另一个账号或工作区/)
  }
  const { manager } = managerWith(() => ok('AT', 'RT'), { accessorFor: (key) => (key === 'acc' ? { read: async () => bundleOf({}), write: async () => {} } : undefined) })
  assert.equal(await manager.getValid('acc'), 'AT-ZERO')
  await assert.rejects(manager.getValid('other'), TypeError)
  const broken = managerWith(() => ok('AT', 'RT'))
  const error = await broken.manager.getValid('acc', { read: async () => { throw new Error('disk on fire') }, write: async () => {} }).catch((e) => e)
  assert.equal(error.code, 'TEMPORARILY_UNAVAILABLE')
  assert.equal(broken.warnings.length, 1)
  assert.throws(() => createTokenManager({ issuer: 'https://auth.example.com' }), TypeError)
  assert.throws(() => createTokenManager({ originator: 'no spaces allowed' }), TypeError)
  // 单次请求的时限由刷新自己的控制器中止，调用方的信号不受牵连。
  const hung = fakeFetch(() => 'hang')
  const timed = createTokenManager({ fetch: hung.fetch, attemptTimeoutMs: 20 })
  const controller = new AbortController()
  const failure = await timed.getValid('acc', memoryAccessor(bundleOf({ expiresAt: Date.now() })).accessor, { signal: controller.signal }).catch((e) => e)
  assert.equal(failure.code, 'TEMPORARILY_UNAVAILABLE')
  assert.equal(hung.calls[0].signal.reason.name, 'TimeoutError')
  assert.equal(controller.signal.aborted, false)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('令牌管理：存储卡住不回——同一账号同时只有一次读，几百次取令牌各自到时限就走、不多留一个挂着的读；卡住过了间隔才另起一次、间隔逐次加倍；读回来了就恢复', async () => {
  const { clock, fake, manager } = managerWith(() => ok('AT', 'RT'), { storageTimeoutMs: 5 })
  let reads = 0
  let stuck = true
  /** @type {Array<(value: string) => void>} */
  const hanging = []
  const accessor = {
    read: () => { reads++; return stuck ? new Promise((resolve) => { hanging.push(resolve) }) : Promise.resolve(bundleOf({})) },
    write: async () => {},
  }
  const burst = (n) => Promise.all(Array.from({ length: n }, () => manager.getValid('acc', accessor).then(() => 'ok', (error) => error.code)))
  assert.deepEqual(new Set(await burst(500)), new Set(['TEMPORARILY_UNAVAILABLE']))
  assert.equal(reads, 1, '五百次取令牌只有一次读挂着')
  // 在跑的那次过了间隔（起初是存储时限）还没回：另起一次，间隔加倍。
  clock.advance(5)
  await burst(100)
  assert.equal(reads, 2)
  clock.advance(5)
  await burst(100)
  assert.equal(reads, 2, '间隔已经加倍到 10')
  clock.advance(5)
  await burst(100)
  assert.equal(reads, 3)
  // 一小时里一直卡着：挂着的读按加倍的间隔增长（上限十分钟一次），不随取令牌的次数增长。
  for (let minute = 0; minute < 60; minute++) {
    clock.advance(60_000)
    await burst(20)
  }
  assert.ok(reads <= 3 + 6 + 12, `一小时卡住留下 ${reads} 次读`)
  // 读回来了：恢复，之后照常给令牌、照常只读一次。
  stuck = false
  for (const resolve of hanging) resolve(bundleOf({}))
  await ticks(5)
  const before = reads
  assert.deepEqual(new Set(await burst(50)), new Set(['ok']))
  assert.ok(reads - before <= 50)
  // 卡住的那一小时里令牌已过期：恢复后只刷新了一次（单飞）。
  assert.ok(fake.calls.length <= 1)
})

test('令牌管理：读存储卡住时调用方的取消立刻生效，存储时限也生效；凭据来源（authOf）只读一次存储就同时给出令牌与账号 id', async () => {
  const p = createChatgptProvider({ fetch: async () => { throw new Error('不该联网') }, tokenOptions: { storageTimeoutMs: 40 } })
  let reads = 0
  /** @type {Array<(value: string) => void>} */
  const hanging = []
  const accessor = { read: () => { reads++; return new Promise((resolve) => { hanging.push(resolve) }) }, write: async () => {} }
  const controller = new AbortController()
  const started = performance.now()
  const waiting = p.authOf('acc', accessor).get({ signal: controller.signal }).then(() => 'resolved', (error) => error?.name ?? error?.code)
  setTimeout(() => controller.abort(), 5)
  assert.equal(await waiting, 'AbortError')
  assert.ok(performance.now() - started < 35, '取消之后立刻离开，不等存储时限')
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  // 没有取消：存储时限到了就是可重试的暂时失败。
  await assert.rejects(p.authOf('acc', accessor).get(), { code: 'TEMPORARILY_UNAVAILABLE' })
  assert.equal(reads, 1, '两次等待共用一次挂着的读')
  for (const resolve of hanging) resolve(bundleOf({ expiresAt: Date.now() + 3600_000 }))
  await ticks(5)
  // 读得出时：一次读同时给出令牌与 chatgpt-account-id。
  const counted = { reads: 0 }
  const plain = { read: async () => { counted.reads++; return bundleOf({ expiresAt: Date.now() + 3600_000 }) }, write: async () => {} }
  assert.deepEqual(await p.authOf('acc2', plain).get(), { accessToken: 'AT-ZERO', accountId: ACCOUNT_ID })
  assert.equal(counted.reads, 1)
  assert.deepEqual(p.sizes(), { tokens: 2, catalog: 0 })
})

test('令牌管理：账号移除之后迟到的一步（forget 已经调过、存储空了）不在令牌表里留下任何东西；写回一直被拒时补写按间隔来，不是每一步都写', async () => {
  const { manager } = managerWith(() => { throw new Error('不该刷新') })
  for (let i = 0; i < 1000; i++) {
    const accessor = { read: async () => undefined, write: async () => {} }
    manager.forget('removed-' + i)
    await assert.rejects(manager.getValid('removed-' + i, accessor), { code: 'NEEDS_LOGIN' })
  }
  assert.equal(manager.size(), 0)
  // 凭据坏了也一样。
  await assert.rejects(manager.getValid('corrupt', { read: async () => '{"not":"a bundle"}', write: async () => {} }), { code: 'NEEDS_LOGIN' })
  assert.equal(manager.size(), 0)

  // 轮换之后写回一直被立刻拒绝（磁盘满）：一千次取令牌只刷新一次、不重用旧的 refresh token，补写只有寥寥几次、只告警一次。
  const rotating = managerWith((call, n) => ok('AT-' + n, 'RT-SECRET-' + n))
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 }))
  store.failWrites = Infinity
  for (let i = 0; i < 1000; i++) assert.equal(await rotating.manager.getValid('acc', accessor), 'AT-1')
  await ticks(10)
  assert.equal(rotating.fake.calls.length, 1)
  assert.ok(store.events.filter((event) => event === 'write-start').length <= 3, `补写了 ${store.events.filter((event) => event === 'write-start').length} 次`)
  assert.equal(rotating.warnings.filter((warning) => /没能写回/.test(warning)).length, 1)
  assert.equal(rotating.manager.inspect('acc').unsaved, true)
})

// ── 登录的生命周期压力 ────────────────────────────────────────────────────────

test('压力：两千次登录以各种方式结束（成功、授权页拒绝、身份不符、等待中取消、换令牌中取消、过期、重复贴回、设备码的成功、拒绝、取消、过期），不留定时器、不留监听，堆不增长', async () => {
  const timeouts = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length
  const gc = /** @type {(() => void) | undefined} */ (globalThis.gc)
  const settledHeap = async () => { for (let i = 0; i < 4; i++) { gc?.(); await new Promise((resolve) => setTimeout(resolve, 10)) } return process.memoryUsage().heapUsed }
  const baseline = timeouts()
  // 过期定时器是 unref 的：等它触发时事件循环里若没有别的东西，node:test 会自己加一个定时器撑着进程。
  // 所以压力期间留一个有 ref 的空定时器，结束前清掉；过期定时器本身经 countingTimers 逐个核对。
  const keepAlive = setInterval(() => {}, 1 << 30)
  const ttlTimers = countingTimers()

  const browserRound = async (i) => {
    const kind = i % 7
    const fake = fakeFetch((call) => {
      if (kind === 4) return 'hang'
      if (call.url.endsWith('/oauth/revoke')) return { status: 200, text: '' }
      return tokenReply()
    })
    const patches = []
    const driver = codexBrowserLogin({ fetch: fake.fetch, ttlMs: kind === 5 ? 1 : 60_000, setTimeout: ttlTimers.set, clearTimeout: ttlTimers.clear, ...(kind === 2 ? { expect: { chatgptUserId: 'user-other' } } : {}) }, (patch) => patches.push(patch))
    const { state } = fromAuthorizeUrl(patches[0].url)
    if (kind === 0) driver.relay(callbackUrl(state))
    if (kind === 1) driver.relay(`http://localhost:1455/auth/callback?error=access_denied&state=${state}`)
    if (kind === 2) driver.relay(callbackUrl(state))
    if (kind === 3) driver.cancel()
    if (kind === 4) { driver.relay(callbackUrl(state)); await tick(); driver.cancel() }
    if (kind === 6) { driver.relay(callbackUrl(state)); assert.equal(driver.relay(callbackUrl(state)).ok, false) }
    const result = await driver.done
    assert.equal(result.ok, kind === 0 || kind === 6)
    assert.equal(driver.relay(callbackUrl(state)).ok, false)
    fake.assertSettled()
  }
  const deviceRound = async (i) => {
    const kind = i % 4
    const clock = fakeClock()
    const fake = fakeFetch((call, n) => {
      if (n === 1) return { json: DEVICE }
      if (kind === 1) return { status: 401, json: { error: 'access_denied' } }
      if (kind === 3) return { status: 403, text: '' }
      return n === 2 ? { json: GRANT } : tokenReply()
    })
    const sleep = kind === 2 ? abortableSleep : clock.sleep
    const driver = codexDeviceLogin({ fetch: fake.fetch, now: clock.now, monotonic: clock.monotonic, sleep, deadlineMs: 60_000 }, () => { if (kind === 2) setImmediate(() => driver.cancel()) })
    const result = await driver.done
    assert.equal(result.ok, kind === 0)
    if (kind === 2) assert.equal(result.state, 'cancelled')
    fake.assertSettled()
  }

  for (let i = 0; i < 300; i++) await browserRound(i)
  for (let i = 0; i < 100; i++) await deviceRound(i)
  const before = await settledHeap()
  for (let i = 0; i < 1400; i++) await browserRound(i)
  for (let i = 0; i < 400; i++) await deviceRound(i)
  await ticks()
  const after = await settledHeap()
  clearInterval(keepAlive)
  assert.equal(ttlTimers.live(), 0, '过期定时器都已清掉或触发')
  assert.equal(timeouts(), baseline, '所有登录结束后没有留下定时器（请求时限、轮询等待）')
  if (gc !== undefined) assert.ok(after - before < 4 * 1024 * 1024, `一千八百次登录后堆多了 ${after - before} 字节`)
})
