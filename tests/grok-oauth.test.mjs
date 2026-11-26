// Grok 原生接入：设备码登录、令牌刷新、每账号的令牌管理。全部用假的 fetch 与假时钟，不联网。
// 假 fetch 记下每个响应体最后是读完了还是被取消了，每个测试结尾都断言没有一个被丢下不管。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { getEventListeners } from 'node:events'
import {
  XAI_CLIENT_ID, XAI_SCOPES, DEVICE_GRANT_TYPE, FALLBACK_LIFETIME_MS,
  buildBundle, parseBundle, readJwtClaims, identityFromTokens, expiresAtFrom, resolveIssuer, verificationUrl,
  startDeviceLogin, refreshTokens, grokDeviceLogin, serverText, abortableSleep,
} from '../providers/grok/oauth.js'
import { createTokenManager, GrokAuthError, GROK_AUTH_CODES } from '../providers/grok/tokens.js'
import { createLoginManager } from '../host/login.js'

const T0 = Date.UTC(2026, 10, 26, 0, 0, 0)
const tick = () => new Promise((resolve) => setImmediate(resolve))

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
/** 不签名的 JWT：只用来装载荷。 */
const jwt = (claims) => `${b64({ alg: 'RS256', typ: 'at+jwt' })}.${b64(claims)}.sig`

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
 * 或 'hang'（一直不回，直到请求被中止），也可以是一个 promise。
 */
function fakeFetch(handler) {
  const calls = []
  const bodies = []
  async function fetch(url, init) {
    const call = {
      url: String(url),
      method: init.method,
      redirect: init.redirect,
      signal: init.signal,
      headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value])),
      form: Object.fromEntries(new URLSearchParams(init.body)),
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

const DEVICE = Object.freeze({
  device_code: 'DEVCODE-SECRET-1234',
  user_code: 'ABCD-EFGH',
  verification_uri: 'https://accounts.x.ai/oauth2/device',
  verification_uri_complete: 'https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH',
  expires_in: 900,
  interval: 5,
})

const ACCESS_1 = jwt({ sub: 'user-1', exp: T0 / 1000 + 7200, jti: 'a1' })
const REFRESH_1 = 'RT-SECRET-ONE'

/** 断言一个错误（或任何值）里没有出现任何秘密：消息、堆栈、可枚举字段都看。 */
function assertNoSecrets(value, secrets) {
  const parts = value instanceof Error ? [value.message, String(value.stack), JSON.stringify({ ...value })] : [typeof value === 'string' ? value : JSON.stringify(value)]
  for (const secret of secrets) for (const part of parts) assert.ok(!part.includes(secret), `出现了秘密：${secret}`)
}

const bundleOf = (fields) => buildBundle({ sub: 'user-1', email: 'me@example.com', accessToken: 'AT-ZERO', refreshToken: 'RT-SECRET-ZERO', expiresAt: T0 + 3600_000, ...fields })

// ── 小工具 ────────────────────────────────────────────────────────────────────

test('小工具：JWT 只读载荷不验签；凭据包往返；issuer 与授权页链接只认 x.ai 的 https', () => {
  assert.deepEqual(readJwtClaims(jwt({ sub: 's', exp: 1 })), { sub: 's', exp: 1 })
  assert.equal(readJwtClaims('not-a-jwt'), null)
  assert.equal(readJwtClaims(`${b64({})}.${Buffer.from('[1,2]').toString('base64url')}.x`), null)
  assert.equal(readJwtClaims(`a.${Buffer.from('{oops').toString('base64url')}.c`), null)
  assert.equal(readJwtClaims(42), null)

  // 身份：先看 id_token，再看 access token；principal 两个都在才记。
  assert.deepEqual(identityFromTokens({ idToken: jwt({ sub: 'id-sub', email: 'id@x.com' }), accessToken: jwt({ sub: 'at-sub', email: 'at@x.com' }) }), { sub: 'id-sub', email: 'id@x.com' })
  assert.deepEqual(identityFromTokens({ idToken: null, accessToken: jwt({ sub: 'at-sub', principal_type: 'Team', principal_id: 'team-9' }) }), { sub: 'at-sub', email: null, principalType: 'Team', principalId: 'team-9' })
  assert.deepEqual(identityFromTokens({ accessToken: jwt({ principalType: 'User' }) }), { sub: null, email: null })
  assert.deepEqual(identityFromTokens({ accessToken: 'opaque' }), { sub: null, email: null })

  // 过期时间：expires_in → access token 的 exp → 最短寿命。
  assert.equal(expiresAtFrom({ expiresIn: 900, accessToken: 'x', now: T0 }), T0 + 900_000)
  assert.equal(expiresAtFrom({ expiresIn: '60', accessToken: 'x', now: T0 }), T0 + 60_000)
  assert.equal(expiresAtFrom({ expiresIn: undefined, accessToken: jwt({ exp: 1_800_000_000 }), now: T0 }), 1_800_000_000_000)
  assert.equal(expiresAtFrom({ expiresIn: 0, accessToken: 'opaque', now: T0 }), T0 + FALLBACK_LIFETIME_MS)

  const text = buildBundle({ sub: 's', email: null, accessToken: 'AT', refreshToken: 'RT', expiresAt: 5, principalType: 'Team', principalId: 't' })
  assert.deepEqual(JSON.parse(text), { v: 1, sub: 's', email: null, accessToken: 'AT', refreshToken: 'RT', expiresAt: 5, principalType: 'Team', principalId: 't' })
  assert.deepEqual(parseBundle(text), JSON.parse(text))
  assert.deepEqual(parseBundle(buildBundle({ sub: null, email: 'e@x', accessToken: 'AT', refreshToken: 'RT', expiresAt: 5, principalType: 'Team' })), { v: 1, sub: null, email: 'e@x', accessToken: 'AT', refreshToken: 'RT', expiresAt: 5 })
  for (const bad of ['', 'nope', '[]', '{"v":2}', JSON.stringify({ v: 1, accessToken: 'AT', refreshToken: 'RT' }), JSON.stringify({ v: 1, sub: 1, email: null, accessToken: 'AT', refreshToken: 'RT', expiresAt: 1 }), JSON.stringify({ v: 1, sub: null, email: null, accessToken: 'A T', refreshToken: 'RT', expiresAt: 1 })]) {
    assert.equal(parseBundle(bad), null, bad)
  }
  assert.equal(parseBundle(undefined), null)
  assert.throws(() => buildBundle({ sub: null, email: null, accessToken: 'AT', refreshToken: '', expiresAt: 1 }), (error) => error instanceof TypeError && !error.message.includes('AT'))

  assert.equal(resolveIssuer(undefined), 'https://auth.x.ai')
  assert.deepEqual(serverText('  bad\n\x1b[31mtoken SECRET-TOKEN-1 here  ', ['SECRET-TOKEN-1']), 'bad [31mtoken … here')
  assert.equal(serverText('x'.repeat(400)).length, 301)
  assert.equal(serverText(''), null)
  assert.equal(resolveIssuer('https://auth.x.ai/'), 'https://auth.x.ai')
  assert.equal(resolveIssuer('http://127.0.0.1:8123/'), 'http://127.0.0.1:8123')
  for (const bad of ['http://auth.x.ai', 'https://auth.x.ai.evil.com', 'https://evilx.ai', 'https://u:p@auth.x.ai', 'https://auth.x.ai/?q=1', 'not a url']) assert.throws(() => resolveIssuer(bad), TypeError, bad)
  assert.equal(verificationUrl('https://accounts.x.ai/oauth2/device?user_code=A'), 'https://accounts.x.ai/oauth2/device?user_code=A')
  assert.equal(verificationUrl('https://x.ai/d'), 'https://x.ai/d')
  for (const bad of ['http://accounts.x.ai/d', 'https://accounts.x.ai.evil.com/d', 'https://accounts.x.ai/\u0007d', 'https://user@accounts.x.ai/', 'javascript:alert(1)', 7]) assert.equal(verificationUrl(bad), null, String(bad))
})

test('小工具：可取消的等待——到点就结束、取消立刻拒绝，监听都摘掉', async () => {
  await abortableSleep(1)
  const controller = new AbortController()
  const waiting = abortableSleep(60_000, controller.signal)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1)
  controller.abort()
  await assert.rejects(waiting, (error) => error.name === 'AbortError')
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  await assert.rejects(abortableSleep(60_000, AbortSignal.abort()), (error) => error.name === 'AbortError')
  const finished = new AbortController()
  await abortableSleep(1, finished.signal)
  assert.equal(getEventListeners(finished.signal, 'abort').length, 0)
})

// ── 设备码登录 ────────────────────────────────────────────────────────────────

test('设备码登录：申请、报码、先等一个间隔、pending 继续、slow_down 加 5 秒，成功后得到凭据包', async () => {
  const clock = fakeClock()
  const access = jwt({ sub: 'at-sub', exp: T0 / 1000 + 99999, principal_type: 'User', principal_id: 'u-7' })
  const fake = fakeFetch((call, n) => {
    if (n === 1) return { json: DEVICE }
    if (n === 2) return { status: 400, json: { error: 'authorization_pending' } }
    if (n === 3) return { status: 400, json: { error: 'slow_down' } }
    return { json: { access_token: access, refresh_token: REFRESH_1, id_token: jwt({ sub: 'id-sub', email: 'me@x.com' }), expires_in: 3600, token_type: 'Bearer', scope: 'openid' } }
  })
  const controller = new AbortController()
  const codes = []
  const outcome = await startDeviceLogin({ fetch: fake.fetch, now: clock.now, monotonic: clock.monotonic, sleep: clock.sleep, signal: controller.signal, onCode: (code) => codes.push(code) })

  assert.equal(outcome.ok, true)
  assert.equal(outcome.sub, 'id-sub')
  assert.equal(outcome.email, 'me@x.com')
  assert.deepEqual(parseBundle(outcome.bundle), {
    v: 1, sub: 'id-sub', email: 'me@x.com', accessToken: access, refreshToken: REFRESH_1,
    expiresAt: T0 + 20_000 + 3600_000, principalType: 'User', principalId: 'u-7',
  })
  assert.deepEqual(codes, [{ url: DEVICE.verification_uri_complete, verificationUri: DEVICE.verification_uri, userCode: 'ABCD-EFGH', expiresInMs: 900_000 }])
  // 第一次轮询前先等一个间隔；slow_down 之后间隔多 5 秒。
  assert.deepEqual(clock.sleeps, [5000, 5000, 10000])

  const [ask, ...polls] = fake.calls
  assert.equal(ask.url, 'https://auth.x.ai/oauth2/device/code')
  assert.equal(ask.method, 'POST')
  assert.equal(ask.redirect, 'error')
  assert.deepEqual(ask.form, { client_id: XAI_CLIENT_ID, scope: XAI_SCOPES.join(' ') })
  assert.equal(XAI_SCOPES.length, 10)
  assert.equal(ask.headers['content-type'], 'application/x-www-form-urlencoded')
  assert.equal(ask.headers.accept, 'application/json')
  assert.equal(ask.headers['user-agent'], undefined)
  for (const poll of polls) {
    assert.equal(poll.url, 'https://auth.x.ai/oauth2/token')
    assert.deepEqual(poll.form, { grant_type: DEVICE_GRANT_TYPE, device_code: DEVICE.device_code, client_id: XAI_CLIENT_ID })
    assert.equal(poll.redirect, 'error')
    assert.notEqual(poll.signal, controller.signal)
  }
  // 每个请求挂在登录信号上的监听都已摘掉。
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  fake.assertSettled()
})

test('设备码登录：没有 id_token 时身份取自 access token；没有 expires_in 时用 exp；没有 interval 时按 5 秒', async () => {
  const clock = fakeClock()
  const access = jwt({ sub: 'only-at', email: 'at@x.com', exp: 1_900_000_000 })
  const fake = fakeFetch((call, n) => (n === 1 ? { json: { ...DEVICE, interval: undefined, verification_uri_complete: undefined } } : { json: { access_token: access, refresh_token: REFRESH_1 } }))
  const codes = []
  const outcome = await startDeviceLogin({ fetch: fake.fetch, now: clock.now, monotonic: clock.monotonic, sleep: clock.sleep, onCode: (code) => codes.push(code) })
  assert.equal(outcome.ok, true)
  assert.deepEqual(parseBundle(outcome.bundle), { v: 1, sub: 'only-at', email: 'at@x.com', accessToken: access, refreshToken: REFRESH_1, expiresAt: 1_900_000_000_000 })
  assert.equal(codes[0].url, DEVICE.verification_uri)
  assert.deepEqual(clock.sleeps, [5000])
  fake.assertSettled()
})

test('设备码登录：拒绝、过期、本地截止时间都各有明确结果', async () => {
  for (const [error, outcome] of [['access_denied', 'denied'], ['authorization_denied', 'denied'], ['expired_token', 'expired']]) {
    const clock = fakeClock()
    const fake = fakeFetch((call, n) => (n === 1 ? { json: DEVICE } : { status: 400, json: { error } }))
    const result = await startDeviceLogin({ fetch: fake.fetch, now: clock.now, monotonic: clock.monotonic, sleep: clock.sleep, onCode: () => {} })
    assert.equal(result.ok, false)
    assert.equal(result.outcome, outcome, error)
    assert.equal(result.error, error)
    fake.assertSettled()
  }
  // 服务器一直说 pending：等到 max(expires_in, 600 秒) 就按过期收场，不再多发一次轮询。
  const clock = fakeClock()
  const fake = fakeFetch((call, n) => (n === 1 ? { json: { ...DEVICE, expires_in: 30 } } : { status: 400, json: { error: 'authorization_pending' } }))
  const result = await startDeviceLogin({ fetch: fake.fetch, now: clock.now, monotonic: clock.monotonic, sleep: clock.sleep, onCode: () => {} })
  assert.equal(result.outcome, 'expired')
  assert.equal(clock.sleeps.reduce((a, b) => a + b, 0), 600_000)
  assert.equal(fake.calls.length, 1 + clock.sleeps.length - 1)
  fake.assertSettled()
})

test('设备码登录：在等待中取消、在请求中取消，都以 cancelled 收场并中止进行中的请求', async () => {
  // 等待中：sleep 一直等到取消。
  {
    const fake = fakeFetch(() => ({ json: DEVICE }))
    const controller = new AbortController()
    const pending = startDeviceLogin({
      fetch: fake.fetch, signal: controller.signal,
      sleep: (ms, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
      onCode: () => setImmediate(() => controller.abort()),
    })
    const result = await pending
    assert.deepEqual(result, { ok: false, outcome: 'cancelled', message: '已取消' })
    assert.equal(fake.calls.length, 1)
    fake.assertSettled()
  }
  // 请求中：第二次轮询挂住，取消后请求被中止。
  {
    const clock = fakeClock()
    const controller = new AbortController()
    const fake = fakeFetch((call, n) => {
      if (n === 1) return { json: DEVICE }
      if (n === 2) return { status: 400, json: { error: 'authorization_pending' } }
      setImmediate(() => controller.abort())
      return 'hang'
    })
    const result = await startDeviceLogin({ fetch: fake.fetch, now: clock.now, monotonic: clock.monotonic, sleep: clock.sleep, signal: controller.signal, onCode: () => {} })
    assert.equal(result.outcome, 'cancelled')
    assert.equal(fake.calls[2].signal.aborted, true)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    fake.assertSettled()
  }
  // 还没发请求就已取消。
  {
    const fake = fakeFetch(() => ({ json: DEVICE }))
    const result = await startDeviceLogin({ fetch: fake.fetch, signal: AbortSignal.abort(), onCode: () => {} })
    assert.equal(result.outcome, 'cancelled')
    assert.equal(fake.calls.length, 0)
  }
})

test('设备码登录：设备码响应不合格就失败，不开始轮询；超大响应体被取消', async () => {
  const cases = [
    [{ json: { ...DEVICE, device_code: undefined } }, /device_code/],
    [{ json: { ...DEVICE, user_code: 'AB CD\u001b[2J' } }, /user_code/],
    [{ json: { ...DEVICE, verification_uri: 'http://accounts.x.ai/oauth2/device' } }, /授权页链接/],
    [{ json: { ...DEVICE, verification_uri: 'https://accounts.x.ai.evil.example/device' } }, /授权页链接/],
    [{ json: { ...DEVICE, verification_uri_complete: 'https://evil.example/?user_code=ABCD-EFGH' } }, /完整授权链接/],
    [{ json: [1, 2, 3] }, /不是 JSON 对象/],
    [{ text: '<html>oops</html>', headers: { 'content-type': 'text/html' } }, /不是 JSON 对象/],
    [{ size: 2 * 1024 * 1024 }, /超过 1 MiB/],
    [{ status: 404, json: { error: 'not_found', error_description: 'Device flow is disabled for this client' } }, /HTTP 404）：Device flow is disabled for this client$/],
    [{ status: 404, text: '' }, /没有开放设备码登录/],
    [{ status: 403, text: '<!DOCTYPE html><title>Just a moment</title>', headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } }, /Cloudflare 挑战页/],
    [new TypeError('fetch failed'), /连不上 xAI/],
  ]
  for (const [reply, pattern] of cases) {
    const fake = fakeFetch(() => reply)
    let reported = false
    const result = await startDeviceLogin({ fetch: fake.fetch, onCode: () => { reported = true } })
    assert.equal(result.ok, false)
    assert.equal(result.outcome, 'failed')
    assert.match(result.message, pattern)
    assert.equal(reported, false)
    assert.equal(fake.calls.length, 1)
    fake.assertSettled()
  }
  // 超大响应体是被取消的，不是读完的。
  const fake = fakeFetch(() => ({ size: 2 * 1024 * 1024 }))
  await startDeviceLogin({ fetch: fake.fetch, onCode: () => {} })
  assert.equal(fake.bodies[0].cancelled, true)
  assert.equal(fake.bodies[0].drained, false)
})

test('设备码登录：其它错误用服务器自己的话（抹掉设备码）；没有 refresh token 不算成功；偶发的 5xx 继续轮询，连续三次才失败', async () => {
  const run = async (handler) => {
    const clock = fakeClock()
    const fake = fakeFetch(handler)
    const result = await startDeviceLogin({ fetch: fake.fetch, now: clock.now, monotonic: clock.monotonic, sleep: clock.sleep, onCode: () => {} })
    fake.assertSettled()
    return { result, fake, clock }
  }
  {
    const { result } = await run((call, n) => (n === 1 ? { json: DEVICE } : { status: 401, json: { error: 'invalid_client', error_description: 'client rejected for device code DEVCODE-SECRET-1234' } }))
    assert.equal(result.outcome, 'failed')
    assert.equal(result.error, 'invalid_client')
    assert.match(result.message, /client rejected for device code …/)
    assertNoSecrets(result, [DEVICE.device_code])
  }
  {
    const { result } = await run((call, n) => (n === 1 ? { json: DEVICE } : { json: { access_token: ACCESS_1, expires_in: 60 } }))
    assert.equal(result.outcome, 'failed')
    assert.match(result.message, /refresh token/)
    assertNoSecrets(result, [ACCESS_1])
  }
  {
    const { result, clock } = await run((call, n) => {
      if (n === 1) return { json: DEVICE }
      if (n === 2) return { status: 503, text: 'upstream unavailable' }
      if (n === 3) return new TypeError('fetch failed')
      if (n === 4) return { status: 400, json: { error: 'authorization_pending' } }
      if (n === 5) return { status: 429, text: '' }
      return { json: { access_token: ACCESS_1, refresh_token: REFRESH_1, expires_in: 60 } }
    })
    assert.equal(result.ok, true)
    // pending 让连续失败的计数归零；429 也放慢 5 秒。
    assert.deepEqual(clock.sleeps, [5000, 5000, 5000, 5000, 10000])
  }
  {
    const { result, fake } = await run((call, n) => (n === 1 ? { json: DEVICE } : { status: 502, text: 'bad gateway' }))
    assert.equal(result.outcome, 'failed')
    assert.match(result.message, /HTTP 502）：bad gateway/)
    assert.equal(fake.calls.length, 4)
  }
})

// ── 刷新请求与分类 ────────────────────────────────────────────────────────────

test('刷新：表单只有三项（团队身份时多带 principal），不带 scope；轮换后的令牌、过期时间的后备都对', async () => {
  const clock = fakeClock()
  const fake = fakeFetch((call, n) => {
    if (n === 1) return { json: { access_token: ACCESS_1, refresh_token: 'RT-NEW', expires_in: 1800, id_token: jwt({ sub: 'x' }) } }
    if (n === 2) return { json: { access_token: ACCESS_1 } }
    return { json: { access_token: 'opaque-access' } }
  })
  const first = await refreshTokens({ fetch: fake.fetch, now: clock.now, refreshToken: 'RT-OLD', principalType: 'Team', principalId: 'team-1' })
  assert.deepEqual(first, { ok: true, accessToken: ACCESS_1, refreshToken: 'RT-NEW', idToken: jwt({ sub: 'x' }), expiresAt: T0 + 1800_000 })
  assert.deepEqual(fake.calls[0].form, { grant_type: 'refresh_token', refresh_token: 'RT-OLD', client_id: XAI_CLIENT_ID, principal_type: 'Team', principal_id: 'team-1' })
  assert.equal(fake.calls[0].url, 'https://auth.x.ai/oauth2/token')
  assert.equal(fake.calls[0].redirect, 'error')

  // 没给新的 refresh token：交回 null（由调用方沿用旧的）；没有 expires_in：用 access token 的 exp。
  const second = await refreshTokens({ fetch: fake.fetch, now: clock.now, refreshToken: 'RT-OLD', principalType: 'Team' })
  assert.deepEqual(second, { ok: true, accessToken: ACCESS_1, refreshToken: null, idToken: null, expiresAt: (T0 / 1000 + 7200) * 1000 })
  assert.deepEqual(fake.calls[1].form, { grant_type: 'refresh_token', refresh_token: 'RT-OLD', client_id: XAI_CLIENT_ID })
  // 两样都没有：按最短寿命估，不报错。
  const third = await refreshTokens({ fetch: fake.fetch, now: clock.now, refreshToken: 'RT-OLD' })
  assert.equal(third.ok, true)
  assert.equal(third.expiresAt, T0 + FALLBACK_LIFETIME_MS)
  fake.assertSettled()
})

test('刷新：失败分三类——需要重新登录、保留凭据稍后重试、不知道（也保留凭据）；消息里没有令牌', async () => {
  const secret = 'RT-SECRET-OLD-REFRESH'
  const cases = [
    [{ status: 400, json: { error: 'invalid_grant', error_description: `refresh token ${secret} has been revoked` } }, { kind: 'needs-login', status: 400, error: 'invalid_grant' }],
    [{ status: 401, json: { error: 'invalid_client' } }, { kind: 'needs-login', status: 401, error: 'invalid_client' }],
    [{ status: 400, json: { error: { code: 'invalid_grant', message: 'grant reused' } } }, { kind: 'needs-login', status: 400, error: 'invalid_grant' }],
    [{ status: 200, json: { error: 'invalid_grant' } }, { kind: 'needs-login', status: 200, error: 'invalid_grant' }],
    [{ status: 429, json: { error: 'rate_limited' }, headers: { 'retry-after': '7' } }, { kind: 'retry', status: 429, error: 'rate_limited', retryAfterMs: 7000 }],
    [{ status: 429, text: '', headers: { 'retry-after': '9999' } }, { kind: 'retry', status: 429, error: null, retryAfterMs: 120_000 }],
    [{ status: 503, text: 'service unavailable' }, { kind: 'retry', status: 503, error: null }],
    [{ status: 500, json: { error: 'server_error' } }, { kind: 'retry', status: 500, error: 'server_error' }],
    [{ status: 403, text: '<!DOCTYPE html><html>challenge</html>', headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } }, { kind: 'retry', status: 403, error: null }],
    [{ status: 400, text: '<html><body>blocked</body></html>' }, { kind: 'retry', status: 400, error: null }],
    [{ status: 400, json: { error: 'invalid_request', error_description: 'missing field' } }, { kind: 'unknown', status: 400, error: 'invalid_request' }],
    [{ status: 401, text: '' }, { kind: 'unknown', status: 401, error: null }],
    [{ status: 302, text: '', headers: { location: 'https://evil.example/' } }, { kind: 'unknown', status: 302, error: null }],
    [{ status: 200, text: 'not json' }, { kind: 'unknown', status: 200, error: null }],
    [{ status: 200, json: { token_type: 'Bearer' } }, { kind: 'unknown', status: 200, error: null }],
    [{ status: 200, size: 2 * 1024 * 1024 }, { kind: 'unknown', status: 200, error: null }],
    [new TypeError('fetch failed'), { kind: 'unknown', status: null, error: null }],
  ]
  for (const [reply, expected] of cases) {
    const fake = fakeFetch(() => reply)
    const result = await refreshTokens({ fetch: fake.fetch, refreshToken: secret })
    assert.equal(result.ok, false)
    const { message, ...rest } = result
    assert.deepEqual(rest, { ok: false, ...expected }, JSON.stringify(reply))
    assert.equal(typeof message, 'string')
    assertNoSecrets(result, [secret])
    fake.assertSettled()
  }
  // 200 里换了 refresh token 却没有 access token：新的那把要交回去存起来。
  const fake = fakeFetch(() => ({ json: { refresh_token: 'RT-ROTATED' } }))
  const rotated = await refreshTokens({ fetch: fake.fetch, refreshToken: secret })
  assert.equal(rotated.kind, 'unknown')
  assert.equal(rotated.refreshToken, 'RT-ROTATED')
  assert.ok(!rotated.message.includes('RT-ROTATED'))
  fake.assertSettled()
})

test('刷新：请求超时由它自己的时限中止，结果是 unknown；不理会中止的 fetch 事后才给的响应体也会被取消', async () => {
  const fake = fakeFetch(() => 'hang')
  const result = await refreshTokens({ fetch: fake.fetch, refreshToken: 'RT-X', timeoutMs: 20 })
  assert.equal(result.kind, 'unknown')
  assert.match(result.message, /超时/)
  assert.equal(fake.calls[0].signal.aborted, true)
  assert.equal(fake.calls[0].signal.reason.name, 'TimeoutError')

  const late = deferred()
  const stubborn = fakeFetch(() => late.promise)
  const timedOut = await refreshTokens({ fetch: stubborn.fetch, refreshToken: 'RT-X', timeoutMs: 10 })
  assert.equal(timedOut.kind, 'unknown')
  late.resolve(ok('AT-LATE', 'RT-LATE'))
  for (let i = 0; i < 10; i++) await tick()
  assert.equal(stubborn.bodies.length, 1)
  assert.equal(stubborn.bodies[0].cancelled, true)
  stubborn.assertSettled()

  // 配置了不可信的 issuer：构造时就报错。
  assert.throws(() => createTokenManager({ issuer: 'https://auth.example.com' }), TypeError)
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

const ok = (access, refresh, expiresIn = 3600) => ({ json: { access_token: access, refresh_token: refresh, expires_in: expiresIn } })

test('令牌管理：还新鲜就直接给，不发请求；快到期时刷新，先写回再放调用方继续', async () => {
  const { clock, fake, manager } = managerWith(() => ok('AT-ONE', 'RT-ONE'))
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 + 10 * 60_000 }))
  assert.equal(await manager.getValid('acc', accessor), 'AT-ZERO')
  assert.equal(fake.calls.length, 0)

  // 只剩 30 秒，撑不过一次刷新的总时限（30 秒 + 5 秒余量）：等刷新。
  clock.advance(10 * 60_000 - 30_000)
  const gate = deferred()
  store.gate = gate.promise
  let resolved = false
  const pending = manager.getValid('acc', accessor).then((token) => { resolved = true; store.events.push('resolved'); return token })
  for (let i = 0; i < 10; i++) await tick()
  assert.equal(fake.calls.length, 1)
  assert.equal(fake.calls[0].form.refresh_token, 'RT-SECRET-ZERO')
  assert.equal(resolved, false, '写回之前不该放调用方继续')
  gate.resolve()
  store.gate = null
  assert.equal(await pending, 'AT-ONE')
  assert.deepEqual(store.events, ['write-start', 'write-end', 'resolved'])
  // 身份沿用原来的；新的 refresh token 与过期时间写进去了。
  assert.deepEqual(parseBundle(store.value), { v: 1, sub: 'user-1', email: 'me@example.com', accessToken: 'AT-ONE', refreshToken: 'RT-ONE', expiresAt: clock.now() + 3600_000 })
  assert.deepEqual(manager.inspect('acc'), { refreshing: false, unsaved: false, coolingDownMs: 0 })
  fake.assertSettled()
})

test('令牌管理：同一账号同时两次取令牌只发一次刷新；别的账号互不影响', async () => {
  const release = deferred()
  const { fake, manager } = managerWith(async (call) => { await release.promise; return ok('AT-' + call.form.refresh_token, 'RT-NEXT-' + call.form.refresh_token) })
  const a = memoryAccessor(bundleOf({ expiresAt: T0 + 1000 }))
  const b = memoryAccessor(bundleOf({ refreshToken: 'RT-SECRET-B', expiresAt: T0 + 1000 }))
  const first = manager.getValid('acc-a', a.accessor)
  const second = manager.getValid('acc-a', a.accessor)
  const other = manager.getValid('acc-b', b.accessor)
  for (let i = 0; i < 10; i++) await tick()
  assert.equal(fake.calls.length, 2)
  release.resolve()
  assert.deepEqual(await Promise.all([first, second, other]), ['AT-RT-SECRET-ZERO', 'AT-RT-SECRET-ZERO', 'AT-RT-SECRET-B'])
  assert.equal(a.store.writes.length, 1)
  assert.equal(b.store.writes.length, 1)
  fake.assertSettled()
})

test('令牌管理：调用方取消只让它自己离开，刷新照常跑完并写回；调用方信号上不留监听', async () => {
  const release = deferred()
  const { fake, manager } = managerWith(async () => { await release.promise; return ok('AT-ONE', 'RT-ONE') })
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 + 1000 }))
  const controller = new AbortController()
  const caller = manager.getValid('acc', accessor, { signal: controller.signal })
  for (let i = 0; i < 10; i++) await tick()
  assert.equal(fake.calls.length, 1)
  controller.abort()
  await assert.rejects(caller, (error) => error.name === 'AbortError')
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  // 刷新请求用的是自己的信号，没有被中止。
  assert.equal(fake.calls[0].signal.aborted, false)
  assert.equal(manager.inspect('acc').refreshing, true)
  release.resolve()
  // 后来的调用加入同一次刷新，拿到新令牌；全程只有一次请求、一次写回。
  assert.equal(await manager.getValid('acc', accessor), 'AT-ONE')
  assert.equal(fake.calls.length, 1)
  assert.equal(parseBundle(store.value).refreshToken, 'RT-ONE')
  // 已经取消的信号：立刻拒绝，不读存储。
  const reads = store.reads
  await assert.rejects(manager.getValid('acc', accessor, { signal: AbortSignal.abort() }), (error) => error.name === 'AbortError')
  assert.equal(store.reads, reads)
  fake.assertSettled()
})

test('令牌管理：刷新响应没有 expires_in 时用 exp，都没有时按最短寿命，轮换出的一对照样写回', async () => {
  const access = jwt({ sub: 'user-1', exp: T0 / 1000 + 600 })
  const { clock, manager } = managerWith((call, n) => (n === 1 ? { json: { access_token: access, refresh_token: 'RT-ONE' } } : { json: { access_token: 'AT-OPAQUE', refresh_token: 'RT-TWO' } }))
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 }))
  assert.equal(await manager.getValid('acc', accessor), access)
  assert.equal(parseBundle(store.value).expiresAt, (T0 / 1000 + 600) * 1000)
  // exp 只剩 10 分钟；到只剩 20 秒时取令牌，会刷新并等它。
  clock.advance(600_000 - 20_000)
  assert.equal(await manager.getValid('acc', accessor), 'AT-OPAQUE')
  assert.deepEqual(parseBundle(store.value), { v: 1, sub: 'user-1', email: 'me@example.com', accessToken: 'AT-OPAQUE', refreshToken: 'RT-TWO', expiresAt: clock.now() + FALLBACK_LIFETIME_MS })
})

test('令牌管理：invalid_grant 要求重新登录，之后不再打令牌接口；重新登录写入新凭据后恢复', async () => {
  const { fake, manager, warnings } = managerWith((call) => (call.form.refresh_token === 'RT-SECRET-ZERO' ? { status: 400, json: { error: 'invalid_grant', error_description: 'token RT-SECRET-ZERO reused' } } : ok('AT-NEW', 'RT-NEW')))
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 - 1 }))
  const error = await manager.getValid('acc', accessor).catch((e) => e)
  assert.ok(error instanceof GrokAuthError)
  assert.equal(error.code, GROK_AUTH_CODES.NEEDS_LOGIN)
  assert.equal(error.outcome, 'needs-login')
  assert.equal(error.oauthError, 'invalid_grant')
  assert.equal(error.status, 400)
  assertNoSecrets(error, ['RT-SECRET-ZERO', 'AT-ZERO'])
  // 只试了一次（终局错误不重试）；再取一次直接失败，不再发请求。
  assert.equal(fake.calls.length, 1)
  await assert.rejects(manager.getValid('acc', accessor), { code: 'NEEDS_LOGIN' })
  await assert.rejects(manager.forceRefresh('acc', 'AT-ZERO', accessor), { code: 'NEEDS_LOGIN' })
  assert.equal(fake.calls.length, 1)
  // 凭据没被动过（插件自己决定怎么标记账号）。
  assert.equal(parseBundle(store.value).refreshToken, 'RT-SECRET-ZERO')
  // 重新登录：存储里换成新凭据，马上就能用。
  store.value = bundleOf({ accessToken: 'AT-RELOGIN', refreshToken: 'RT-RELOGIN', expiresAt: T0 + 3600_000 })
  manager.forget('acc')
  assert.equal(await manager.getValid('acc', accessor), 'AT-RELOGIN')
  // 没有凭据、凭据损坏：需要登录。
  store.value = undefined
  await assert.rejects(manager.getValid('acc', accessor), { code: 'NEEDS_LOGIN' })
  store.value = '{"v":1,"broken":true}'
  await assert.rejects(manager.getValid('acc', accessor), { code: 'NEEDS_LOGIN' })
  for (const warning of warnings) assertNoSecrets(warning, ['RT-SECRET-ZERO'])
  fake.assertSettled()
})

test('令牌管理：5xx 退避重试；失败而旧令牌还能用就照给；冷却期内不再打接口；过期了就报暂时不可用', async () => {
  let failing = true
  const { clock, fake, manager, warnings } = managerWith(() => (failing ? { status: 503, text: 'upstream down' } : ok('AT-ONE', 'RT-ONE')))
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 + 10_000 }))
  // 三次尝试，之间退避 200、400 毫秒；旧令牌还有将近 10 秒，照给。
  assert.equal(await manager.getValid('acc', accessor), 'AT-ZERO')
  assert.equal(fake.calls.length, 3)
  assert.deepEqual(clock.sleeps, [200, 400])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /旧 access token/)
  assert.equal(manager.inspect('acc').coolingDownMs, 15_000)
  // 冷却期内：不发请求，旧令牌照给。
  assert.equal(await manager.getValid('acc', accessor), 'AT-ZERO')
  assert.equal(fake.calls.length, 3)
  // 旧令牌只剩不到 5 秒：冷却期内直接报暂时不可用，带上还要等多久。
  clock.advance(5_000)
  const cooling = await manager.getValid('acc', accessor).catch((e) => e)
  assert.equal(cooling.code, GROK_AUTH_CODES.TEMPORARILY_UNAVAILABLE)
  assert.ok(cooling.retryAfterMs > 0 && cooling.retryAfterMs <= 15_000)
  assert.equal(cooling.outcome, 'retry')
  assert.equal(fake.calls.length, 3)
  // 冷却过后再试：还是失败，旧令牌已过期，报暂时不可用；凭据仍在。
  clock.advance(15_000)
  const failed = await manager.getValid('acc', accessor).catch((e) => e)
  assert.equal(failed.code, GROK_AUTH_CODES.TEMPORARILY_UNAVAILABLE)
  assert.equal(failed.status, 503)
  assert.equal(failed.retryAfterMs, 15_000)
  assert.equal(fake.calls.length, 6)
  assert.equal(parseBundle(store.value).refreshToken, 'RT-SECRET-ZERO')
  // 恢复之后正常刷新。
  clock.advance(15_000)
  failing = false
  assert.equal(await manager.getValid('acc', accessor), 'AT-ONE')
  assert.equal(manager.inspect('acc').coolingDownMs, 0)
  fake.assertSettled()
})

test('令牌管理：Retry-After 比剩余时限还长就不在这次里等，冷却按它算', async () => {
  const { fake, manager } = managerWith(() => ({ status: 429, json: { error: 'slow_down' }, headers: { 'retry-after': '40' } }))
  const { accessor } = memoryAccessor(bundleOf({ expiresAt: T0 - 1 }))
  const error = await manager.getValid('acc', accessor).catch((e) => e)
  assert.equal(error.code, 'TEMPORARILY_UNAVAILABLE')
  assert.equal(error.retryAfterMs, 40_000)
  assert.equal(fake.calls.length, 1)
  assert.equal(manager.inspect('acc').coolingDownMs, 40_000)
  fake.assertSettled()
})

test('令牌管理：401 后的强制刷新——存储里已经换过就不再刷；同时几次只刷一次；冷却期内不打接口', async () => {
  const release = deferred()
  const { fake, manager } = managerWith(async (call, n) => { if (n === 1) await release.promise; return ok('AT-' + n, 'RT-' + n) })
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 + 3600_000 }))
  // 存储里的 access token 已经不是被拒的那个：直接给，不发请求。
  assert.equal(await manager.forceRefresh('acc', 'AT-STALE', accessor), 'AT-ZERO')
  assert.equal(fake.calls.length, 0)
  // 被拒的就是存着的那个：刷新。两个并发的 401 只刷一次。
  const first = manager.forceRefresh('acc', 'AT-ZERO', accessor)
  const second = manager.forceRefresh('acc', 'AT-ZERO', accessor)
  // 同时还有一个普通的取令牌：它看到存的还新鲜，就给旧的（它不知道 401 的事）。
  for (let i = 0; i < 10; i++) await tick()
  assert.equal(fake.calls.length, 1)
  release.resolve()
  assert.deepEqual(await Promise.all([first, second]), ['AT-1', 'AT-1'])
  assert.equal(fake.calls.length, 1)
  assert.equal(parseBundle(store.value).accessToken, 'AT-1')
  // 参数必须给出被拒的令牌。
  await assert.rejects(manager.forceRefresh('acc', '', accessor), TypeError)
  fake.assertSettled()

  // 冷却期内的 401：不打接口，直接报暂时不可用。
  const down = managerWith(() => ({ status: 500, text: 'oops' }))
  const mem = memoryAccessor(bundleOf({ expiresAt: T0 + 20_000 }))
  assert.equal(await down.manager.getValid('acc', mem.accessor), 'AT-ZERO')
  assert.equal(down.fake.calls.length, 3)
  await assert.rejects(down.manager.forceRefresh('acc', 'AT-ZERO', mem.accessor), { code: 'TEMPORARILY_UNAVAILABLE' })
  assert.equal(down.fake.calls.length, 3)
  down.fake.assertSettled()
})

test('令牌管理：写回失败时新的一对留在内存里继续用，下次再写；下一次刷新用的是新的 refresh token', async () => {
  const { clock, fake, manager, warnings } = managerWith((call, n) => ok('AT-' + n, 'RT-SECRET-' + n))
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 }))
  store.failWrites = 2
  assert.equal(await manager.getValid('acc', accessor), 'AT-1')
  assert.equal(parseBundle(store.value).refreshToken, 'RT-SECRET-ZERO')
  assert.equal(manager.inspect('acc').unsaved, true)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /没能写回/)
  // 存储层的错误文字里带了值，告警里被抹掉了。
  assertNoSecrets(warnings[0], ['RT-SECRET-1', 'AT-1'])

  // 存储还是旧的：用内存里的那一对，不发请求；顺便再写一次（这次仍失败）。
  assert.equal(await manager.getValid('acc', accessor), 'AT-1')
  for (let i = 0; i < 10; i++) await tick()
  assert.equal(fake.calls.length, 1)
  assert.equal(manager.inspect('acc').unsaved, true)
  // 第三次：写成了。
  assert.equal(await manager.getValid('acc', accessor), 'AT-1')
  for (let i = 0; i < 10; i++) await tick()
  assert.equal(manager.inspect('acc').unsaved, false)
  assert.equal(parseBundle(store.value).refreshToken, 'RT-SECRET-1')

  // 一直写不进去时，下一次刷新也必须用内存里新的 refresh token，而不是存储里那把已经作废的。
  store.failWrites = Infinity
  clock.advance(3600_000)
  assert.equal(await manager.getValid('acc', accessor), 'AT-2')
  assert.equal(fake.calls[1].form.refresh_token, 'RT-SECRET-1')
  clock.advance(3600_000)
  assert.equal(await manager.getValid('acc', accessor), 'AT-3')
  assert.equal(fake.calls[2].form.refresh_token, 'RT-SECRET-2')
  assert.equal(parseBundle(store.value).refreshToken, 'RT-SECRET-1')

  // 存储里出现了别处写的新凭据（比如重新登录）：以存储为准，丢掉内存里的。
  store.value = bundleOf({ accessToken: 'AT-ELSEWHERE', refreshToken: 'RT-ELSEWHERE', expiresAt: clock.now() + 3600_000 })
  assert.equal(await manager.getValid('acc', accessor), 'AT-ELSEWHERE')
  assert.equal(manager.inspect('acc').unsaved, false)
  for (const warning of warnings) assertNoSecrets(warning, ['RT-SECRET-1', 'RT-SECRET-2', 'RT-SECRET-3', 'AT-1', 'AT-2', 'AT-3'])
  fake.assertSettled()
})

test('令牌管理：一次写回永远不回——写队列过了时限照样往下走；补写同时只有一次、卡住就隔开再试；同一对只告警一次；不随取令牌次数增长', async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const { clock, fake, manager, warnings } = managerWith((call, n) => ok('AT-' + n, 'RT-SECRET-' + n), { storageTimeoutMs: 20 })
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 }))
  // 前几次写入一直不回（凭据库自己的队列卡住了）；之后恢复。
  let hangs = 3
  let attempts = 0
  const realWrite = accessor.write
  accessor.write = (value) => { attempts++; if (hangs > 0) { hangs--; return new Promise(() => {}) } return realWrite(value) }

  assert.equal(await manager.getValid('acc', accessor), 'AT-1')
  assert.equal(attempts, 1)
  assert.equal(manager.inspect('acc').unsaved, true)
  assert.equal(warnings.length, 1)

  // 很多次取令牌：都用内存里的新一对；补写只起一次（它卡住超时以后，在间隔到之前不再起）。
  const many = await Promise.all(Array.from({ length: 500 }, () => manager.getValid('acc', accessor)))
  assert.ok(many.every((token) => token === 'AT-1'))
  await wait(40)
  for (let i = 0; i < 200; i++) await manager.getValid('acc', accessor)
  await wait(40)
  assert.equal(attempts, 2, '第一次写入卡住不堵死队列：第二次照样开始了；之后在间隔内不再起新的')
  // 间隔到了：再起一次（又卡住），间隔加倍。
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
  // 存储恢复了：写成，内存里的那一对放下。
  assert.equal(attempts, 4)
  assert.equal(parseBundle(store.value).refreshToken, 'RT-SECRET-1')
  assert.equal(manager.inspect('acc').unsaved, false)
  assert.equal(warnings.length, 1, '同一对只告警一次')
  assert.equal(fake.calls.length, 1, '一直用的是同一对，没有再刷新')

  // 存储一直卡着：取令牌两万次，挂起的写入不越堆越多，堆也不随次数增长。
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
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  // 令牌接口一直不回（每次请求由它自己的时限中止），整次刷新失败。
  const { clock, fake, manager } = managerWith(() => 'hang', { attemptTimeoutMs: 20, maxAttempts: 2 })
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 + 2 * 60_000 }))
  const shared = new AbortController()
  let settled = 0
  const callers = Array.from({ length: 1000 }, () => manager.getValid('acc', accessor, { signal: shared.signal }).then((token) => { settled++; return token }))
  for (let i = 0; i < 10; i++) await tick()
  // 还有两分钟：一千个调用方都立刻拿到当前的令牌，刷新还在跑，只有一次。
  assert.equal(settled, 1000)
  assert.ok((await Promise.all(callers)).every((token) => token === 'AT-ZERO'))
  assert.equal(manager.inspect('acc').refreshing, true)
  assert.equal(fake.calls.length, 1)
  assert.equal(getEventListeners(shared.signal, 'abort').length, 0)
  for (let i = 0; i < 300 && manager.inspect('acc').refreshing; i++) await wait(10)
  assert.equal(manager.inspect('acc').refreshing, false)
  assert.equal(fake.calls.length, 2)
  // 失败之后的冷却期里：照样立刻给旧令牌，不再打接口。
  assert.equal(await manager.getValid('acc', accessor), 'AT-ZERO')
  assert.equal(fake.calls.length, 2)

  // 冷却过去、只剩 20 秒（撑不过一次刷新的总时限）：要等这次刷新。
  clock.advance(T0 + 2 * 60_000 - 20_000 - clock.now())
  let done = false
  const waiting = manager.getValid('acc', accessor).then((token) => { done = true; return token })
  for (let i = 0; i < 10; i++) await tick()
  assert.equal(done, false, '快到期时要等刷新')
  assert.equal(fake.calls.length, 3)
  // 刷新失败、旧令牌还剩 5 秒以上：等完以后照给旧的。
  assert.equal(await waiting, 'AT-ZERO')
  assert.equal(parseBundle(store.value).refreshToken, 'RT-SECRET-ZERO')

  // 后台那次刷新成功时：写回存储，之后取到的就是新的。
  const good = managerWith(() => ok('AT-NEW', 'RT-NEW'))
  const fresh = memoryAccessor(bundleOf({ expiresAt: T0 + 4 * 60_000 }))
  assert.equal(await good.manager.getValid('acc', fresh.accessor), 'AT-ZERO')
  for (let i = 0; i < 200 && parseBundle(fresh.store.value).refreshToken !== 'RT-NEW'; i++) await tick()
  assert.equal(parseBundle(fresh.store.value).refreshToken, 'RT-NEW')
  assert.equal(await good.manager.getValid('acc', fresh.accessor), 'AT-NEW')
  assert.equal(good.fake.calls.length, 1)
  fake.assertSettled()
  good.fake.assertSettled()
})

test('令牌管理：服务器没轮换 refresh token 时，新的 access token 照样写回（写失败也能补写），不会每次都再刷新', async () => {
  const { clock, fake, manager } = managerWith((call, n) => ({ json: { access_token: 'AT-' + n, expires_in: 3600 } }))
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 }))
  assert.equal(await manager.getValid('acc', accessor), 'AT-1')
  assert.deepEqual(parseBundle(store.value), { v: 1, sub: 'user-1', email: 'me@example.com', accessToken: 'AT-1', refreshToken: 'RT-SECRET-ZERO', expiresAt: T0 + 3600_000 })
  assert.equal(await manager.getValid('acc', accessor), 'AT-1')
  assert.equal(fake.calls.length, 1)
  clock.advance(3600_000)
  store.failWrites = 1
  assert.equal(await manager.getValid('acc', accessor), 'AT-2')
  assert.equal(parseBundle(store.value).accessToken, 'AT-1')
  // refresh token 没变，但存储里的那一对是旧的：用内存里的，并补写。
  assert.equal(await manager.getValid('acc', accessor), 'AT-2')
  for (let i = 0; i < 10; i++) await tick()
  assert.equal(parseBundle(store.value).accessToken, 'AT-2')
  assert.equal(manager.inspect('acc').unsaved, false)
  assert.equal(fake.calls.length, 2)
  fake.assertSettled()
})

test('令牌管理：服务器换了 refresh token 却没给 access token——先存下新的那把，再用它重试', async () => {
  const { fake, manager } = managerWith((call, n) => (n === 1 ? { json: { refresh_token: 'RT-SECRET-MID' } } : ok('AT-FINAL', 'RT-SECRET-FINAL')))
  const { store, accessor } = memoryAccessor(bundleOf({ expiresAt: T0 }))
  assert.equal(await manager.getValid('acc', accessor), 'AT-FINAL')
  assert.equal(fake.calls[1].form.refresh_token, 'RT-SECRET-MID')
  assert.deepEqual(store.writes.map((value) => [parseBundle(value).refreshToken, parseBundle(value).expiresAt === 0]), [['RT-SECRET-MID', true], ['RT-SECRET-FINAL', false]])
  fake.assertSettled()
})

test('令牌管理：单次请求超时由刷新自己的时限中止并重试，调用方的信号不受牵连', async () => {
  const fake = fakeFetch((call, n) => (n === 1 ? 'hang' : ok('AT-ONE', 'RT-ONE')))
  const manager = createTokenManager({ fetch: fake.fetch, attemptTimeoutMs: 30, refreshTimeoutMs: 5000, sleep: async () => {}, random: () => 0.5 })
  const { accessor } = memoryAccessor(bundleOf({ expiresAt: Date.now() }))
  const controller = new AbortController()
  assert.equal(await manager.getValid('acc', accessor, { signal: controller.signal }), 'AT-ONE')
  assert.equal(fake.calls.length, 2)
  assert.equal(fake.calls[0].signal.aborted, true)
  assert.equal(fake.calls[0].signal.reason.name, 'TimeoutError')
  assert.equal(controller.signal.aborted, false)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  fake.assertSettled()
})

test('令牌管理：accessor 可以由工厂按账号给出；没有 accessor 时报错；存储读不出来是暂时不可用', async () => {
  const { manager } = managerWith(() => ok('AT', 'RT'), { accessorFor: (key) => (key === 'acc' ? { read: async () => bundleOf({}), write: async () => {} } : undefined) })
  assert.equal(await manager.getValid('acc'), 'AT-ZERO')
  await assert.rejects(manager.getValid('other'), TypeError)
  const broken = managerWith(() => ok('AT', 'RT'))
  const error = await broken.manager.getValid('acc', { read: async () => { throw new Error('disk on fire') }, write: async () => {} }).catch((e) => e)
  assert.equal(error.code, 'TEMPORARILY_UNAVAILABLE')
  assert.equal(broken.warnings.length, 1)
})

// ── 登录驱动 ──────────────────────────────────────────────────────────────────

test('登录驱动：与其它驱动同形，host/login.js 原样可用——报链接与码、成功交回凭据包、取消收场', async () => {
  const clock = fakeClock()
  const approve = deferred()
  const fake = fakeFetch(async (call, n) => {
    if (n === 1) return { json: DEVICE }
    if (n === 2) { await approve.promise; return { json: { access_token: ACCESS_1, refresh_token: REFRESH_1, id_token: jwt({ sub: 'user-1', email: 'me@x.com' }), expires_in: 3600 } } }
    throw new Error('不该再有请求')
  })
  const completed = []
  const logins = createLoginManager()
  const started = logins.start({
    provider: 'grok', method: 'native', accountId: null, key: 'grok:new',
    start: (update) => grokDeviceLogin({ fetch: fake.fetch, now: clock.now, monotonic: clock.monotonic, sleep: clock.sleep }, update),
    complete: async (result) => { completed.push(result); return { accountId: 'grok-1', inventory: null } },
  })
  for (let i = 0; i < 20; i++) await tick()
  const pending = logins.status(started.id)
  assert.equal(pending.state, 'pending')
  assert.equal(pending.url, DEVICE.verification_uri_complete)
  assert.equal(pending.userCode, 'ABCD-EFGH')
  assert.equal(pending.needsCode, false)
  approve.resolve()
  for (let i = 0; i < 20; i++) await tick()
  const done = logins.status(started.id)
  assert.equal(done.state, 'authorized')
  assert.equal(done.accountId, 'grok-1')
  // 会话视图里没有凭据包。
  assertNoSecrets(done, [ACCESS_1, REFRESH_1])
  assert.equal(completed.length, 1)
  assert.equal(completed[0].ok, true)
  assert.deepEqual(completed[0].account, { email: 'me@x.com' })
  assert.equal(parseBundle(completed[0].secret).refreshToken, REFRESH_1)
  fake.assertSettled()

  // 取消：驱动以 cancelled 结束，进行中的等待被打断。
  const hold = fakeFetch(() => ({ json: DEVICE }))
  const patches = []
  const driver = grokDeviceLogin({ fetch: hold.fetch, sleep: (ms, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) }, (patch) => patches.push(patch))
  for (let i = 0; i < 10; i++) await tick()
  assert.deepEqual(patches, [{ state: 'pending', url: DEVICE.verification_uri_complete, userCode: 'ABCD-EFGH', needsCode: false, message: null }])
  driver.cancel()
  assert.deepEqual(await driver.done, { ok: false, state: 'cancelled', message: '已取消' })
  hold.assertSettled()

  // 拒绝与过期都是 failed，带上原因。
  const denied = fakeFetch((call, n) => (n === 1 ? { json: DEVICE } : { status: 400, json: { error: 'access_denied' } }))
  const deniedDriver = grokDeviceLogin({ fetch: denied.fetch, now: clock.now, monotonic: clock.monotonic, sleep: clock.sleep }, () => {})
  assert.deepEqual(await deniedDriver.done, { ok: false, state: 'failed', message: '已在授权页拒绝了这次登录' })
  denied.assertSettled()

  // 经会话管理器取消：会话以 cancelled 结束。
  const slow = fakeFetch(() => ({ json: DEVICE }))
  const session = logins.start({
    provider: 'grok', method: 'native', accountId: null, key: 'grok:new2',
    start: (update) => grokDeviceLogin({ fetch: slow.fetch, sleep: (ms, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) }, update),
    complete: async () => { throw new Error('不该成功') },
  })
  for (let i = 0; i < 10; i++) await tick()
  assert.equal(logins.cancel(session.id).state, 'cancelled')
  for (let i = 0; i < 10; i++) await tick()
  assert.equal(logins.status(session.id).state, 'cancelled')
  logins.close()
})
