// 浏览器方式的回调转交（ChatGPT「浏览器」）：假的 codex app-server + 真的本机 HTTP 监听。
// 监听的行为照 codex 0.172.0 实测：/auth/callback 的 state 不对回 400 并继续等；对了就 302 到同一端口的 /success，
// 那一页才让它发出 account/login/completed（只请求 /success 也会让它报 success:true，所以成败以随后重新读到的账号为准）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { callbackPath, codexLogin, loopbackRedirect, relayLoopback } from '../providers/runtime/login.js'
import { createLoginManager } from '../host/login.js'
import { createService } from '../host/service.js'
import { routeTable, toFetchHandler } from '../host/routes.js'
import { normalizeConfig } from '../host/config.js'
import { KEY_PROVIDERS } from '../providers/key/index.js'
import { openState } from '../store/state.js'

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))
const CODE = 'AUTHCODE-7f3a9'
const STATE = 'STATE-b41c'
const ID_TOKEN = 'IDTOKEN-SECRET-55e1'

/** 一个假的 codex app-server：记录请求，测试决定回应与通知。 */
function fakeCodex(responses = {}) {
  const requests = []
  let notify = () => {}
  let exit = () => {}
  let closed = 0
  const open = async (onNotification, onExit) => {
    notify = onNotification
    exit = onExit
    return {
      request: async (method, params) => {
        requests.push([method, params])
        const reply = responses[method]
        if (reply instanceof Error) throw reply
        return typeof reply === 'function' ? reply(params) : reply
      },
      close: () => { closed += 1 },
    }
  }
  return { open, requests, notify: (method, params) => notify(method, params), exit: () => exit(), closed: () => closed }
}

/** 本机回环上的一个真监听，记录收到的每个请求（方法、路径 + 查询、Host 头）。 */
async function listener(t, handler) {
  const seen = []
  const server = createServer((req, res) => { seen.push({ method: req.method, url: req.url, host: req.headers.host }); handler(req, res) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  let open = true
  const close = () => new Promise((resolve) => { if (!open) return resolve(); open = false; server.closeAllConnections?.(); server.close(() => resolve()) })
  t.after(close)
  return { port, seen, close }
}

/** 照 codex 0.172.0 的登录监听：state 不对 400；对了 302 到 /success（Location 里带 id_token）；/success 发完成通知。 */
function codexLike(fake, portOf, loginId = 'L1') {
  return (req, res) => {
    const url = new URL(req.url, 'http://placeholder')
    if (url.pathname === '/auth/callback') {
      if (url.searchParams.get('state') !== STATE) { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('State mismatch') }
      res.writeHead(302, { location: 'http://localhost:' + portOf() + '/success?id_token=' + ID_TOKEN + '&plan_type=plus' })
      return res.end()
    }
    if (url.pathname === '/success') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<!doctype html><title>Signed in</title>')
      fake.notify('account/login/completed', { loginId, success: true, error: null })
      return
    }
    res.writeHead(404)
    res.end('Not Found')
  }
}

const authUrlFor = (port, host = '127.0.0.1') => 'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_x&redirect_uri=' + encodeURIComponent('http://' + host + ':' + port + '/auth/callback') + '&state=' + STATE
const pastedFor = (port, host = 'localhost') => 'http://' + host + ':' + port + '/auth/callback?code=' + CODE + '&scope=openid&state=' + STATE

/** 起一次浏览器方式的登录，等它报出链接。 */
async function browserLogin(port, extra = {}) {
  const fake = fakeCodex({
    'account/login/start': { type: 'chatgpt', loginId: 'L1', authUrl: authUrlFor(port) },
    'account/read': { account: { type: 'chatgpt', email: 'me@example.com', planType: 'plus' } },
    'account/login/cancel': {},
  })
  const patches = []
  const driver = codexLogin({ method: 'browser', open: fake.open, relaySettleMs: 40, relayConnectTimeoutMs: 2000, ...extra }, (patch) => patches.push(patch))
  await tick()
  return { fake, patches, driver }
}

/**
 * 进度通知、响应、日志、状态文件里不许出现贴回地址里的授权码，也不许出现跳转地址里的 id_token。
 * （state 本来就在官方的授权链接里，那条链接是要交给面板的，所以不算。）
 */
const assertNoSecrets = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  for (const secret of [CODE, ID_TOKEN]) assert.ok(!text.includes(secret), secret)
}

test('回调地址：只认授权链接里指向本机回环、明写端口的 http 地址；贴回的地址端口和路径都要对得上', () => {
  const at = (redirect) => 'https://auth.openai.com/oauth/authorize?redirect_uri=' + encodeURIComponent(redirect) + '&state=x'
  assert.deepEqual(loopbackRedirect(at('http://127.0.0.1:1455/auth/callback')), { host: '127.0.0.1', port: 1455, path: '/auth/callback' })
  assert.deepEqual(loopbackRedirect(at('http://localhost:1457/auth/callback')), { host: 'localhost', port: 1457, path: '/auth/callback' })
  assert.deepEqual(loopbackRedirect(at('http://[::1]:8080/cb')), { host: '[::1]', port: 8080, path: '/cb' })
  for (const bad of ['https://127.0.0.1:1455/auth/callback', 'http://example.com:1455/auth/callback', 'http://127.0.0.1/auth/callback', 'http://127.0.0.1:80/auth/callback', 'http://u:p@127.0.0.1:1455/x', 'https://platform.claude.com/oauth/code/callback']) {
    assert.equal(loopbackRedirect(at(bad)), null, bad)
  }
  assert.equal(loopbackRedirect('https://auth.openai.com/codex/device'), null)
  assert.equal(loopbackRedirect('not a url'), null)
  assert.equal(loopbackRedirect(undefined), null)

  const redirect = { host: '127.0.0.1', port: 1455, path: '/auth/callback' }
  // 主机写哪个回环名都行（浏览器地址栏里就是 redirect_uri 的写法，也可能被改成 localhost）；片段浏览器本来就不发。
  assert.equal(callbackPath('http://localhost:1455/auth/callback?code=c&state=s', redirect), '/auth/callback?code=c&state=s')
  assert.equal(callbackPath('  http://127.0.0.1:1455/auth/callback?code=c#frag  ', redirect), '/auth/callback?code=c')
  assert.equal(callbackPath('http://[::1]:1455/auth/callback?code=c', redirect), '/auth/callback?code=c')
  for (const bad of [
    'http://localhost:1456/auth/callback?code=c', 'http://localhost:1455/auth/callbak?code=c', 'http://localhost:1455/success?id_token=x',
    'https://localhost:1455/auth/callback?code=c', 'http://evil.example:1455/auth/callback?code=c', 'http://127.0.0.2:1455/auth/callback?code=c',
    'http://u:p@localhost:1455/auth/callback?code=c', '/auth/callback?code=c', 'localhost:1455/auth/callback?code=c',
    'http://localhost:1455/auth/callback?code=c\nx', 'http://localhost:1455/auth/callback?co de=c', 'http://localhost:1455/auth/callback?code=' + 'x'.repeat(9000), '', 42, null,
  ]) {
    assert.equal(callbackPath(bad, redirect), null, String(bad).slice(0, 60))
  }
})

test('转交成功：贴回的那一个请求原样交给本机监听，跟它在同一端口上的跳转；成败只看官方进程的完成通知，再以重新读到的账号为准', async (t) => {
  let port = 0
  let fake = null
  const local = await listener(t, (req, res) => codexLike(fake, () => port)(req, res))
  port = local.port
  const login = await browserLogin(port)
  fake = login.fake
  assert.deepEqual(login.fake.requests[0], ['account/login/start', { type: 'chatgpt' }])
  // 授权链接的回调指向本机回环：这次登录接受贴回地址。
  assert.deepEqual(login.patches, [{ state: 'pending', url: authUrlFor(port), needsCode: false, acceptsCallback: true }])
  assert.equal(typeof login.driver.relay, 'function')
  assert.deepEqual(login.driver.relay(pastedFor(port)), { ok: true })
  assert.deepEqual(login.patches.at(-1), { state: 'verifying', message: null })
  assert.deepEqual(await login.driver.done, { ok: true, account: { email: 'me@example.com', plan: 'plus' } })
  // 监听收到的正好是：贴回的那一个 GET（Host 是浏览器会发的 redirect_uri 主机），和同一端口上 /success 的那一跳。
  assert.deepEqual(local.seen, [
    { method: 'GET', url: '/auth/callback?code=' + CODE + '&scope=openid&state=' + STATE, host: '127.0.0.1:' + port },
    { method: 'GET', url: '/success?id_token=' + ID_TOKEN + '&plan_type=plus', host: 'localhost:' + port },
  ])
  assert.equal(login.fake.closed(), 1)
  assertNoSecrets(login.patches)
  // 结束之后不再接受。
  assert.deepEqual(login.driver.relay(pastedFor(port)), { ok: false, message: '这次登录已经结束' })
})

test('拒绝：对不上的地址一个请求也不发，原因里不带贴回的任何部分；设备码方式没有转交', async (t) => {
  const local = await listener(t, (_req, res) => { res.writeHead(500); res.end() })
  const login = await browserLogin(local.port)
  const pasted = [
    'http://localhost:' + (local.port + 1) + '/auth/callback?code=' + CODE + '&state=' + STATE,
    'http://localhost:' + local.port + '/elsewhere?code=' + CODE,
    'https://localhost:' + local.port + '/auth/callback?code=' + CODE,
    'http://evil.example:' + local.port + '/auth/callback?code=' + CODE,
    'code=' + CODE,
    { url: pastedFor(local.port) },
  ]
  for (const value of pasted) {
    const answer = login.driver.relay(value)
    assert.equal(answer.ok, false)
    assert.equal(answer.message, '贴回的不是这次登录的回调地址')
    assertNoSecrets(answer)
    assert.ok(!answer.message.includes(String(local.port)) && !answer.message.includes('evil'))
  }
  await tick(30)
  assert.deepEqual(local.seen, [])
  assert.equal(login.patches.at(-1).state, 'pending')

  // 设备码方式：没有回环回调，也就没有转交。
  const device = codexLogin({ method: 'device', open: fakeCodex({ 'account/login/start': { loginId: 'D1', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'AAAA-BBBBB' } }).open }, () => {})
  assert.equal(device.relay, undefined)
  device.cancel()
  // 浏览器方式、但授权链接的回调不在本机回环上：不接受贴回地址。
  const hosted = fakeCodex({ 'account/login/start': { loginId: 'H1', authUrl: 'https://auth.openai.com/oauth/authorize?redirect_uri=' + encodeURIComponent('https://example.com/cb') } })
  const patches = []
  const remote = codexLogin({ method: 'browser', open: hosted.open }, (patch) => patches.push(patch))
  await tick()
  assert.equal(patches[0].acceptsCallback, undefined)
  assert.deepEqual(remote.relay(pastedFor(local.port)), { ok: false, message: '这次登录不接受贴回地址' })
  remote.cancel()
})

test('官方进程不收（state 对不上）：回到等待并说明，可以再贴；同时只转交一次', async (t) => {
  let port = 0
  let fake = null
  /** @type {Array<import('node:http').ServerResponse>} */
  const held = []
  let hold = false
  const local = await listener(t, (req, res) => { if (hold) return held.push(res); codexLike(fake, () => port)(req, res) })
  port = local.port
  const login = await browserLogin(port)
  fake = login.fake
  // 一个旧的、state 对不上的回调地址：官方进程回 400 并继续等。
  assert.deepEqual(login.driver.relay('http://127.0.0.1:' + port + '/auth/callback?code=old&state=stale'), { ok: true })
  await tick(50)
  assert.deepEqual(login.patches.at(-1), { state: 'pending', message: '官方登录进程没有接受这个地址（HTTP 400）' })

  // 转交还没回来时再贴：拒绝，第一次照常进行。
  hold = true
  assert.deepEqual(login.driver.relay(pastedFor(port)), { ok: true })
  await tick(30)
  assert.deepEqual(login.driver.relay(pastedFor(port)), { ok: false, message: '上一次贴回的地址还在等官方登录进程的结果' })
  assert.equal(held.length, 1)
  hold = false
  held[0].writeHead(400)
  held[0].end('State mismatch')
  await tick(50)
  assert.equal(login.patches.at(-1).state, 'pending')
  // 现在贴对的：成功。
  assert.deepEqual(login.driver.relay(pastedFor(port)), { ok: true })
  assert.equal((await login.driver.done).ok, true)
  assert.equal(local.seen.filter((entry) => entry.url.startsWith('/auth/callback')).length, 3)
  assertNoSecrets(login.patches)
})

test('监听已经不在（连接被拒绝）、迟迟不给结果、回调自己先到了：都落在如实的状态上，不会挂着', async (t) => {
  // 连接被拒绝：回到等待并说明；官方进程随后的完成通知照样定结果。
  const gone = await listener(t, (_req, res) => { res.writeHead(200); res.end() })
  const first = await browserLogin(gone.port)
  await gone.close()
  assert.deepEqual(first.driver.relay(pastedFor(gone.port)), { ok: true })
  await tick(50)
  assert.deepEqual(first.patches.at(-1), { state: 'pending', message: '本机上没有官方登录进程在等这个回调（连接被拒绝）' })
  first.fake.notify('account/login/completed', { loginId: 'L1', success: false, error: 'Login server error: Login timed out' })
  assert.deepEqual(await first.driver.done, { ok: false, state: 'failed', message: 'Login server error: Login timed out' })

  // 收下了、但一直没有完成通知：过一会儿回到等待并说明；通知晚到仍然算数。
  const quiet = await listener(t, (_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p>ok</p>') })
  const second = await browserLogin(quiet.port)
  assert.deepEqual(second.driver.relay(pastedFor(quiet.port)), { ok: true })
  await tick(20)
  assert.equal(second.patches.at(-1).state, 'verifying')
  assert.deepEqual(second.driver.relay(pastedFor(quiet.port)), { ok: false, message: '上一次贴回的地址还在等官方登录进程的结果' })
  await tick(60)
  assert.deepEqual(second.patches.at(-1), { state: 'pending', message: '官方登录进程收下了这个地址，但还没有给出登录结果' })
  second.fake.notify('account/login/completed', { loginId: 'L1', success: true, error: null })
  assert.equal((await second.driver.done).ok, true)

  // 端口转发着：浏览器的回调自己到了。之后再贴就不转交（结果已经由官方进程定了）。
  let port = 0
  let fake = null
  const forwarded = await listener(t, (req, res) => codexLike(fake, () => port)(req, res))
  port = forwarded.port
  const third = await browserLogin(port)
  fake = third.fake
  /** 像浏览器那样请求一次。 @param {string} path */
  const browse = (path) => new Promise((resolve) => { const req = httpRequest({ host: '127.0.0.1', port, path, agent: false }, (res) => { res.resume(); res.on('end', resolve) }); req.end() })
  await browse('/auth/callback?code=' + CODE + '&state=' + STATE)
  // 浏览器自己会跟去 /success：官方进程在那一页发出完成通知。
  await browse('/success?id_token=' + ID_TOKEN)
  const answer = third.driver.relay(pastedFor(port))
  assert.equal(answer.ok, false)
  assert.ok(['官方登录进程已经给出这次登录的结果', '这次登录已经结束'].includes(answer.message))
  assert.equal((await third.driver.done).ok, true)
  assert.equal(forwarded.seen.length, 2)

  // 完成通知到了、还在重新读账号的那一小段：这时贴回也不转交（结果已经由官方进程定了）。
  let readAccount = () => {}
  const slowRead = fakeCodex({
    'account/login/start': { type: 'chatgpt', loginId: 'L1', authUrl: authUrlFor(port) },
    'account/read': () => new Promise((resolve) => { readAccount = () => resolve({ account: { type: 'chatgpt', email: 'me@example.com', planType: 'plus' } }) }),
  })
  const reading = codexLogin({ method: 'browser', open: slowRead.open, relaySettleMs: 40, relayConnectTimeoutMs: 2000 }, () => {})
  await tick()
  slowRead.notify('account/login/completed', { loginId: 'L1', success: true, error: null })
  await tick()
  const seenBefore = forwarded.seen.length
  assert.deepEqual(reading.relay(pastedFor(port)), { ok: false, message: '官方登录进程已经给出这次登录的结果' })
  readAccount()
  assert.equal((await reading.done).ok, true)
  await tick(30)
  assert.equal(forwarded.seen.length, seenBefore)
})

test('取消：进行中的转交随之中止；不跟去别的主机或端口的跳转；去连的永远是本机回环', async (t) => {
  /** @type {Array<import('node:http').IncomingMessage>} */
  const held = []
  const slow = await listener(t, (req) => { held.push(req) })
  const login = await browserLogin(slow.port)
  assert.deepEqual(login.driver.relay(pastedFor(slow.port)), { ok: true })
  await tick(30)
  assert.equal(held.length, 1)
  const aborted = new Promise((resolve) => held[0].on('close', resolve))
  login.driver.cancel()
  await aborted
  login.fake.notify('account/login/completed', { loginId: 'L1', success: false, error: 'Login was not completed' })
  assert.deepEqual(await login.driver.done, { ok: false, state: 'cancelled', message: 'Login was not completed' })

  // 跳转：去别的主机（哪怕端口相同）、别的端口、https 的一律不跟；同一端口上的跟，最多几跳。
  const connected = []
  const spy = (options, callback) => { connected.push(options.host + ':' + options.port); return httpRequest(options, callback) }
  const away = await listener(t, (req, res) => {
    const path = new URL(req.url, 'http://x').pathname
    const next = {
      '/a': 'http://evil.example/steal', '/b': 'http://127.0.0.1:' + (away.port + 1) + '/x', '/c': 'https://localhost:' + away.port + '/x',
      '/z': 'http://evil.example:' + away.port + '/same-port', '/d': '/e', '/e': '/f', '/f': '/g', '/g': '/h',
    }[path]
    if (next === undefined) { res.writeHead(200); return res.end() }
    res.writeHead(302, { location: next })
    res.end()
  })
  const target = { host: 'localhost', port: away.port, path: '/a' }
  assert.deepEqual(await relayLoopback({ target, path: '/a', connectTimeoutMs: 2000, request: spy }), { status: 302 })
  assert.deepEqual(await relayLoopback({ target, path: '/b', connectTimeoutMs: 2000, request: spy }), { status: 302 })
  assert.deepEqual(await relayLoopback({ target, path: '/c', connectTimeoutMs: 2000, request: spy }), { status: 302 })
  // 别的主机、同一个端口：也不跟（去连的地址是固定的本机回环，跟了就会把那一跳送到本机监听上）。
  assert.deepEqual(await relayLoopback({ target, path: '/z', connectTimeoutMs: 2000, request: spy }), { status: 302 })
  // /d → /e → /f → /g：三跳之后不再跟。
  assert.deepEqual(await relayLoopback({ target, path: '/d', connectTimeoutMs: 2000, request: spy }), { status: 302 })
  assert.deepEqual(away.seen.map((entry) => entry.url), ['/a', '/b', '/c', '/z', '/d', '/e', '/f', '/g'])
  assert.ok(connected.every((address) => address === '127.0.0.1:' + away.port), connected.join(' '))
  // 被拒给出原因代码，不抛错。
  const gone = await listener(t, () => {})
  await gone.close()
  assert.deepEqual(await relayLoopback({ target: { host: '127.0.0.1', port: gone.port, path: '/' }, path: '/', connectTimeoutMs: 500 }), { error: 'refused' })
  // 连不上（一直没连上）：到连接上限就停，给出 timeout。
  const { EventEmitter } = await import('node:events')
  const neverConnects = () => Object.assign(new EventEmitter(), { end() {}, destroy() { this.destroyed = true } })
  assert.deepEqual(await relayLoopback({ target: { host: '127.0.0.1', port: 1, path: '/' }, path: '/', connectTimeoutMs: 30, request: neverConnects }), { error: 'timeout' })
})

test('连上之后不限回应时间：官方进程换 token 慢于连接上限也等它回话、跟去 /success，完成通知照常到；等的期间不收新的贴回', async (t) => {
  // codex 收到 /auth/callback 之后要先跟 OpenAI 换 token、存好，才回 302（换 token 只限定连接时间，没有回应时限）。
  let port = 0
  let fake = null
  let saved = false
  const exchangeMs = 250
  const local = await listener(t, (req, res) => {
    const path = new URL(req.url, 'http://x').pathname
    if (path === '/auth/callback') return setTimeout(() => { saved = true; codexLike(fake, () => port)(req, res) }, exchangeMs)
    codexLike(fake, () => port)(req, res)
  })
  port = local.port
  // 连接上限远小于换 token 的时间。
  const login = await browserLogin(port, { relayConnectTimeoutMs: 20 })
  fake = login.fake
  assert.deepEqual(login.driver.relay(pastedFor(port)), { ok: true })
  await tick(100)
  // 过了连接上限：还在等，没有回到等待，也不收第二次贴回（那会把用过的授权码再交一次）。
  assert.deepEqual([login.patches.at(-1), saved], [{ state: 'verifying', message: null }, false])
  assert.deepEqual(login.driver.relay(pastedFor(port)), { ok: false, message: '上一次贴回的地址还在等官方登录进程的结果' })
  assert.deepEqual(await login.driver.done, { ok: true, account: { email: 'me@example.com', plan: 'plus' } })
  assert.equal(saved, true)
  assert.deepEqual(local.seen.map((entry) => new URL(entry.url, 'http://x').pathname), ['/auth/callback', '/success'])
  // 一路上没有任何一条「没回应」之类的进度。
  assert.ok(login.patches.every((patch) => patch.state !== 'pending' || patch.message === undefined), JSON.stringify(login.patches))
  assertNoSecrets(login.patches)
})

test('一直不回话的监听：转交一直开着（不会自己超时断开），取消或过期时随登录一起中止', async (t) => {
  /** @type {Array<import('node:http').IncomingMessage>} */
  const held = []
  const stuck = await listener(t, (req) => { held.push(req) })
  const controller = new AbortController()
  const pending = relayLoopback({ target: { host: '127.0.0.1', port: stuck.port, path: '/' }, path: '/', connectTimeoutMs: 20, signal: controller.signal })
  let outcome = null
  pending.then((value) => { outcome = value })
  await tick(120)
  assert.equal(outcome, null)
  assert.equal(held.length, 1)
  const closed = new Promise((resolve) => held[0].on('close', resolve))
  controller.abort()
  assert.deepEqual(await pending, { error: 'aborted' })
  await closed

  // 登录会话过期（宿主调 cancel）：驱动里的转交同样中止，不会挂着。
  const login = await browserLogin(stuck.port, { relayConnectTimeoutMs: 20 })
  assert.deepEqual(login.driver.relay(pastedFor(stuck.port)), { ok: true })
  await tick(80)
  assert.equal(held.length, 2)
  assert.equal(login.patches.at(-1).state, 'verifying')
  const aborted = new Promise((resolve) => held[1].on('close', resolve))
  login.driver.cancel()
  await aborted
  assert.equal((await login.driver.done).state, 'cancelled')
})

/** 给会话管理器用的可控驱动（带转交）。 */
function relayDriver(answer = { ok: true }) {
  let resolve = () => {}
  const events = []
  let update = () => {}
  const driver = {
    done: new Promise((r) => { resolve = r }),
    relay: (pasted) => { events.push(typeof pasted); if (answer.ok) update({ state: 'verifying', message: null }); return answer },
    cancel: () => { events.push('cancel'); resolve({ ok: false, state: 'cancelled', message: '已取消' }) },
  }
  return { driver, events, bind: (u) => { update = u }, finish: (result) => resolve(result), update: (patch) => update(patch) }
}

test('会话管理器：贴回地址只在接受它、正在等待时转交；拒绝的原因不带贴回的内容；视图里只有 acceptsCallback', async () => {
  const manager = createLoginManager({ ttlMs: 60_000 })
  const secret = 'http://localhost:1455/auth/callback?code=' + CODE + '&state=' + STATE
  const one = relayDriver()
  const started = manager.start({ provider: 'chatgpt', method: 'browser', accountId: null, key: 'chatgpt:new', start: (u) => { one.bind(u); return one.driver }, complete: async () => ({ accountId: 'a1', inventory: null }) })
  assert.equal(started.acceptsCallback, false)
  await tick()
  assert.throws(() => manager.relay(started.id, secret), { code: 'BAD_REQUEST', message: '这次登录不接受贴回地址' })
  one.update({ state: 'pending', url: 'https://auth.openai.com/oauth/authorize?x', needsCode: false, acceptsCallback: true })
  assert.equal(manager.status(started.id).acceptsCallback, true)
  // 只接受回调地址的登录不收代码。
  assert.throws(() => manager.submit(started.id, 'abc'), { code: 'BAD_REQUEST' })
  const view = manager.relay(started.id, secret)
  assert.equal(view.state, 'verifying')
  assertNoSecrets(view)
  assert.deepEqual(one.events, ['string'])
  assert.throws(() => manager.relay(started.id, secret), { code: 'BAD_REQUEST', message: '上一次贴回的地址还在等官方登录进程的结果' })
  one.finish({ ok: true })
  await tick()
  const done = manager.status(started.id)
  assert.deepEqual([done.state, done.acceptsCallback], ['authorized', false])
  assert.throws(() => manager.relay(started.id, secret), { code: 'BAD_REQUEST', message: '这次登录已经结束' })
  assert.throws(() => manager.relay('lg_missing', secret), { code: 'NOT_FOUND' })

  // 驱动说对不上：原样用它的原因（它保证不带贴回的内容）。
  const two = relayDriver({ ok: false, message: '贴回的不是这次登录的回调地址' })
  const other = manager.start({ provider: 'chatgpt', method: 'browser', accountId: null, key: 'chatgpt:new', start: (u) => { two.bind(u); return two.driver }, complete: async () => ({ accountId: 'a2', inventory: null }) })
  await tick()
  two.update({ state: 'pending', url: 'https://auth.openai.com/oauth/authorize?y', acceptsCallback: true })
  assert.throws(() => manager.relay(other.id, secret), (error) => {
    assert.equal(error.code, 'BAD_REQUEST')
    assert.equal(error.message, '贴回的不是这次登录的回调地址')
    assertNoSecrets({ message: error.message, details: error.details })
    return true
  })
  assert.equal(manager.status(other.id).state, 'pending')
  manager.close()
})

test('服务与路由：/login/submit 带 callbackUrl 就转交；拒绝时响应里没有贴回的内容，日志里也没有；成功后登记账号', async (t) => {
  let port = 0
  let fake = null
  const local = await listener(t, (req, res) => codexLike(fake, () => port)(req, res))
  port = local.port
  const dir = await mkdtemp(join(tmpdir(), 'fsub-relay-'))
  let state = null
  t.after(async () => { await tick(20); await state?.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })
  state = await openState({ stateDir: dir })
  const warnings = []
  const logger = { warn: (...args) => warnings.push(args.map((arg) => String(arg?.stack ?? arg)).join(' ')) }
  fake = fakeCodex({
    'account/login/start': { type: 'chatgpt', loginId: 'L1', authUrl: authUrlFor(port) },
    'account/read': { account: { type: 'chatgpt', email: 'me@example.com', planType: 'plus' } },
  })
  const service = createService({
    state,
    keyProviders: KEY_PROVIDERS,
    runtimeProviders: {
      chatgpt: {
        id: 'chatgpt', kind: 'runtime', capabilities: { quota: 'live' },
        discoverSlots: async () => [],
        login: {
          methods: [{ id: 'device', label: '设备码', kind: 'device' }, { id: 'browser', label: '浏览器', kind: 'oauth' }],
          start: async (_slot, method, update) => codexLogin({ method, open: fake.open }, update),
        },
        quota: async () => ({ windows: [{ kind: '5h', usedPercent: 3 }], account: { email: 'me@example.com', plan: 'plus' } }),
      },
    },
    credentials: () => ({ resolve: async () => undefined }),
    accountsDir: join(dir, 'accounts'),
    llm: () => undefined,
    fetch: async () => { throw new TypeError('fetch failed') },
    config: normalizeConfig({}).value,
    logger,
  })
  const routes = Object.fromEntries(routeTable(service.api).map((route) => [route.path, toFetchHandler(route, logger)]))
  const post = async (path, body) => {
    const response = await routes[path](new Request('http://localhost/api/subscription' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
    return { status: response.status, text: await response.text() }
  }
  const inventory = await service.api.inventory()
  // 两种方式各带种类：面板据此摆「设备码登录」「OAuth 登录」两个按钮。
  assert.deepEqual(inventory.providers.find((provider) => provider.id === 'chatgpt').login.methods, [{ id: 'device', label: '设备码', kind: 'device' }, { id: 'browser', label: '浏览器', kind: 'oauth' }])
  const started = JSON.parse((await post('/login/start', { provider: 'chatgpt', method: 'browser' })).text).login
  await tick(30)
  const pending = JSON.parse((await post('/login/status', { id: started.id })).text).login
  assert.deepEqual([pending.state, pending.acceptsCallback, pending.needsCode], ['pending', true, false])

  const wrong = await post('/login/submit', { id: started.id, callbackUrl: 'http://localhost:' + (port + 1) + '/auth/callback?code=' + CODE + '&state=' + STATE })
  assert.equal(wrong.status, 400)
  assert.equal(JSON.parse(wrong.text).error.message, '贴回的不是这次登录的回调地址')
  assertNoSecrets(wrong.text)
  assert.deepEqual(local.seen, [])

  const right = await post('/login/submit', { id: started.id, callbackUrl: pastedFor(port) })
  assert.equal(right.status, 200)
  assert.equal(JSON.parse(right.text).login.state, 'verifying')
  assertNoSecrets(right.text)
  // 同一次再贴：拒绝（这时它要么还在等结果，要么已经有结果了）。
  const again = await post('/login/submit', { id: started.id, callbackUrl: pastedFor(port) })
  assert.equal(again.status, 400)
  assertNoSecrets(again.text)
  await tick(60)
  const done = JSON.parse((await post('/login/status', { id: started.id })).text).login
  assert.equal(done.state, 'authorized')
  assert.equal(done.acceptsCallback, false)
  const account = done.inventory.providers.find((provider) => provider.id === 'chatgpt').accounts.find((entry) => entry.accountId === done.accountId)
  assert.deepEqual([account.auth, account.origin, account.email], ['browser', 'managed', 'me@example.com'])
  assertNoSecrets(done)
  // 状态文件与日志里都没有贴回的内容。
  await state.flush()
  const { readFile } = await import('node:fs/promises')
  for (const file of ['accounts.json', 'readings.json']) assertNoSecrets(await readFile(join(dir, file), 'utf8'))
  assertNoSecrets(warnings)
})
