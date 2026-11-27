// 贴回的回调地址（ChatGPT「OAuth 登录」）：providers/runtime/login.js 的 callbackPath、host/login.js 的会话管理器，
// 以及服务与 HTTP 路由的 /login/submit { callbackUrl }。驱动是假的（形状同 providers/chatgpt/codex-oauth.js 的原生驱动），不联网。
// 以前经官方 codex app-server 登录时把回调原样转交给本机端口的那一套（codexLogin、relayLoopback）2026-11-27 随旧账号一起去掉了。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { callbackPath } from '../providers/runtime/login.js'
import { createLoginManager } from '../host/login.js'
import { createService } from '../host/service.js'
import { routeTable, toFetchHandler } from '../host/routes.js'
import { normalizeConfig } from '../host/config.js'
import { KEY_PROVIDERS } from '../providers/key/index.js'
import { openState } from '../store/state.js'

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))
const CODE = 'AUTHCODE-7f3a9'
const STATE = 'STATE-b41c'
/** 原生驱动的回调目标（codex-oauth.js 的 CODEX_REDIRECT_TARGET）。 */
const REDIRECT = Object.freeze({ host: 'localhost', port: 1455, path: '/auth/callback' })
const AUTHORIZE_URL = 'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_x&redirect_uri=' + encodeURIComponent('http://localhost:1455/auth/callback') + '&state=' + STATE
const pastedFor = (host = 'localhost', port = 1455) => 'http://' + host + ':' + port + '/auth/callback?code=' + CODE + '&scope=openid&state=' + STATE

/** 进度通知、响应、日志、状态文件里不许出现贴回地址里的授权码。（state 本来就在授权链接里，那条链接是要交给面板的，所以不算。） */
const assertNoSecrets = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  assert.ok(!text.includes(CODE), CODE)
}

test('回调地址：贴回的地址只认 http、本机回环主机、端口与路径都和这次登录的回调地址对得上的；片段丢掉；别的一律不认', () => {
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

/** 给会话管理器用的可控驱动（收贴回地址）。 */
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

test('会话管理器：贴回地址只在接受它、正在等待时交给驱动；拒绝的原因不带贴回的内容；视图里只有 acceptsCallback', async () => {
  const manager = createLoginManager({ ttlMs: 60_000 })
  const secret = 'http://localhost:1455/auth/callback?code=' + CODE + '&state=' + STATE
  const one = relayDriver()
  const started = manager.start({ provider: 'chatgpt', method: 'codex-browser', accountId: null, key: 'chatgpt:new', start: (u) => { one.bind(u); return one.driver }, complete: async () => ({ accountId: 'a1', inventory: null }) })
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
  assert.throws(() => manager.relay(started.id, secret), { code: 'BAD_REQUEST', message: '上一次贴回的地址还在处理，等它的结果' })
  one.finish({ ok: true })
  await tick()
  const done = manager.status(started.id)
  assert.deepEqual([done.state, done.acceptsCallback], ['authorized', false])
  assert.throws(() => manager.relay(started.id, secret), { code: 'BAD_REQUEST', message: '这次登录已经结束' })
  assert.throws(() => manager.relay('lg_missing', secret), { code: 'NOT_FOUND' })

  // 驱动说对不上：原样用它的原因（它保证不带贴回的内容）。
  const two = relayDriver({ ok: false, message: '贴回的不是这次登录的回调地址' })
  const other = manager.start({ provider: 'chatgpt', method: 'codex-browser', accountId: null, key: 'chatgpt:new', start: (u) => { two.bind(u); return two.driver }, complete: async () => ({ accountId: 'a2', inventory: null }) })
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

/**
 * 形状同 ChatGPT 原生「OAuth 登录」驱动的假驱动：给出授权链接（redirect_uri 是 localhost:1455），贴回的地址用 callbackPath 核对、
 * 再核 state；收下之后进 verifying，稍后交回登录成功（不联网、不换令牌）。
 */
function fakeBrowserDriver(update) {
  let resolve = () => {}
  const done = new Promise((r) => { resolve = r })
  let settled = false
  const finish = (result) => { if (!settled) { settled = true; resolve(result) } }
  queueMicrotask(() => update({ state: 'pending', url: AUTHORIZE_URL, needsCode: false, acceptsCallback: true }))
  return {
    done,
    relay(pasted) {
      if (settled) return { ok: false, message: '这次登录已经结束' }
      const path = callbackPath(pasted, REDIRECT)
      if (path === null) return { ok: false, message: '贴回的不是这次登录的回调地址' }
      if (new URLSearchParams(path.slice(path.indexOf('?') + 1)).get('state') !== STATE) return { ok: false, message: '这不是这次登录的回调地址（state 对不上，可能来自另一次登录）' }
      update({ state: 'verifying', message: null })
      setTimeout(() => finish({ ok: true, account: { email: 'me@example.com', plan: 'plus' } }), 20)
      return { ok: true }
    },
    cancel() { finish({ ok: false, state: 'cancelled', message: '已取消' }) },
  }
}

test('服务与路由：/login/submit 带 callbackUrl 就交给驱动；拒绝时响应里没有贴回的内容，日志里也没有；成功后登记账号', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-relay-'))
  let state = null
  t.after(async () => { await tick(20); await state?.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })
  state = await openState({ stateDir: dir })
  const warnings = []
  const logger = { warn: (...args) => warnings.push(args.map((arg) => String(arg?.stack ?? arg)).join(' ')) }
  const service = createService({
    state,
    keyProviders: KEY_PROVIDERS,
    runtimeProviders: {
      // 假的 runtime 条目：只有一种浏览器授权，驱动是上面那个假驱动。
      chatgpt: {
        id: 'chatgpt', kind: 'runtime', capabilities: { quota: 'live' },
        discoverSlots: async () => [],
        login: {
          methods: [{ id: 'codex-browser', label: 'OAuth 登录', kind: 'oauth' }],
          start: async (_slot, _method, update) => fakeBrowserDriver(update),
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
  assert.deepEqual(inventory.providers.find((provider) => provider.id === 'chatgpt').login.methods, [{ id: 'codex-browser', label: 'OAuth 登录', kind: 'oauth' }])
  const started = JSON.parse((await post('/login/start', { provider: 'chatgpt', method: 'codex-browser' })).text).login
  await tick(30)
  const pending = JSON.parse((await post('/login/status', { id: started.id })).text).login
  assert.deepEqual([pending.state, pending.acceptsCallback, pending.needsCode], ['pending', true, false])

  for (const wrongUrl of [pastedFor('localhost', 1456), pastedFor('evil.example'), 'http://localhost:1455/auth/callback?code=' + CODE + '&state=other']) {
    const wrong = await post('/login/submit', { id: started.id, callbackUrl: wrongUrl })
    assert.equal(wrong.status, 400)
    assert.ok(['贴回的不是这次登录的回调地址', '这不是这次登录的回调地址（state 对不上，可能来自另一次登录）'].includes(JSON.parse(wrong.text).error.message), wrong.text)
    assertNoSecrets(wrong.text)
  }
  // 只给代码不行：这次登录只收回调地址。
  assert.equal((await post('/login/submit', { id: started.id, code: CODE })).status, 400)

  const right = await post('/login/submit', { id: started.id, callbackUrl: pastedFor() })
  assert.equal(right.status, 200)
  assert.equal(JSON.parse(right.text).login.state, 'verifying')
  assertNoSecrets(right.text)
  // 同一次再贴：拒绝（这时它要么还在处理，要么已经有结果了）。
  const again = await post('/login/submit', { id: started.id, callbackUrl: pastedFor() })
  assert.equal(again.status, 400)
  assertNoSecrets(again.text)
  await tick(80)
  const done = JSON.parse((await post('/login/status', { id: started.id })).text).login
  assert.equal(done.state, 'authorized')
  assert.equal(done.acceptsCallback, false)
  const account = done.inventory.providers.find((provider) => provider.id === 'chatgpt').accounts.find((entry) => entry.accountId === done.accountId)
  assert.deepEqual([account.auth, account.origin, account.email], ['codex-browser', 'managed', 'me@example.com'])
  assertNoSecrets(done)
  // 状态文件与日志里都没有贴回的内容。
  await state.flush()
  for (const file of ['accounts.json', 'readings.json']) assertNoSecrets(await readFile(join(dir, file), 'utf8'))
  assertNoSecrets(warnings)
})
