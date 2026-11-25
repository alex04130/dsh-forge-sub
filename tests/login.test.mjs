// 登录驱动（用假的官方进程）与登录会话管理器。真实官方工具的输出依据见 docs/reference/login-flows.md。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { agyEnv, agyLogin, claudeAuthLogin, claudeTokenLogin, cleanCode, codexLogin, grokLogin, httpsUrl, kimiLogin, stripTerminal } from '../providers/runtime/login.js'
import { createLoginManager } from '../host/login.js'

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))

/** 一个假的子进程：测试往它的 stdout/stderr 里写，读它的 stdin，决定它何时退出。 */
function fakeChild() {
  const child = new EventEmitter()
  const written = []
  child.stdin = new PassThrough()
  child.stdin.on('data', (chunk) => written.push(String(chunk)))
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.killed = null
  child.kill = (signal) => { child.killed = signal ?? 'SIGTERM'; setImmediate(() => child.emit('exit', null, child.killed)); return true }
  const seen = {}
  const spawn = (command, args, options) => { Object.assign(seen, { command, args, env: options.env }); return child }
  return { child, written, spawn, seen, exit: (code) => child.emit('exit', code, null) }
}

test('小工具：只认 https 链接；清理终端控制序列；贴回的代码去掉首尾空白、拒绝换行', () => {
  assert.equal(httpsUrl('https://claude.ai/oauth/authorize?abc'), 'https://claude.ai/oauth/authorize?abc')
  assert.equal(httpsUrl('http://127.0.0.1:1455/x'), null)
  assert.equal(httpsUrl('javascript:alert(1)'), null)
  assert.equal(httpsUrl(undefined), null)
  assert.equal(stripTerminal('\x1b]8;;https://a.example/x\x07\x1b[94mlink\x1b[39m\x1b]8;;\x07 ok\r\n'), 'link ok\n')
  assert.equal(cleanCode('  abc#def  '), 'abc#def')
  assert.equal(cleanCode('a\nb'), null)
  assert.equal(cleanCode(''), null)
  assert.equal(cleanCode(42), null)
  assert.deepEqual(agyEnv({ PATH: '/bin', HOME: '/home/me' }, '/accounts/agy/b'), { PATH: '/bin', HOME: '/accounts/agy/b', USERPROFILE: '/accounts/agy/b' })
  assert.deepEqual(agyEnv({ PATH: '/bin', HOME: '/home/me' }, null), { PATH: '/bin', HOME: '/home/me' })
})

test('claude auth login：链接出自 stdout，代码写进 stdin，成功以它自己的话和退出码为准', async () => {
  const fake = fakeChild()
  const patches = []
  const driver = claudeAuthLogin({ command: '/bin/claude', env: { PATH: '/bin', BROWSER: 'open', DISPLAY: ':0', CLAUDECODE: '1', ANTHROPIC_API_KEY: 'k' }, configDir: '/accounts/claude/a', spawn: fake.spawn }, (patch) => patches.push(patch))
  assert.deepEqual(fake.seen.args, ['auth', 'login', '--claudeai'])
  // 子进程不带会让它自己开浏览器的变量，也不带继承来的 Claude / Anthropic 变量；登录目录是这个账号自己的。
  assert.deepEqual(fake.seen.env, { PATH: '/bin', CLAUDE_AGENT_SDK_CLIENT_APP: 'forge-subscription/0.1.0', CLAUDE_CONFIG_DIR: '/accounts/claude/a' })
  // 链接出来之前贴代码不会写进去。
  driver.submit('early')
  fake.child.stdout.write('Opening browser to sign in…\nIf the browser didn\'t open, visit:\nhttps://claude.ai/oauth/authorize?AbC-123_x\nPaste code here if prompted > ')
  await tick()
  assert.deepEqual(patches, [{ state: 'pending', url: 'https://claude.ai/oauth/authorize?AbC-123_x', needsCode: true }])
  assert.deepEqual(fake.written, [])
  // 代码格式不对：它在 stderr 上说话并继续等——原话转给面板，回到 pending。
  driver.submit('short')
  fake.child.stderr.write("That doesn't look like the full code. Copy all of it, including the # in the middle.\n")
  await tick()
  assert.deepEqual(patches.at(-1), { state: 'pending', message: "That doesn't look like the full code. Copy all of it, including the # in the middle." })
  driver.submit('code#state')
  assert.deepEqual(fake.written, ['short\n', 'code#state\n'])
  fake.child.stdout.write('Login successful.\n')
  await tick()
  fake.exit(0)
  assert.deepEqual(await driver.done, { ok: true })
})

test('claude auth login：失败时把它给的原因交回；退出码 0 但没说成功不算成功；取消就是取消', async () => {
  const failed = fakeChild()
  const driver = claudeAuthLogin({ command: 'claude', env: {}, configDir: null, spawn: failed.spawn }, () => {})
  failed.child.stdout.write('https://claude.ai/oauth/authorize?x\nPaste code here if prompted > ')
  await tick()
  driver.submit('bad#code')
  failed.child.stderr.write("Couldn't log in: Invalid authorization code\n")
  await tick()
  failed.exit(1)
  assert.deepEqual(await driver.done, { ok: false, state: 'failed', message: 'Invalid authorization code' })

  const silent = fakeChild()
  const quiet = claudeAuthLogin({ command: 'claude', env: {}, configDir: null, spawn: silent.spawn }, () => {})
  silent.child.stdout.write('https://claude.ai/oauth/authorize?x\nPaste code here if prompted > ')
  await tick()
  silent.exit(0)
  assert.equal((await quiet.done).ok, false)

  const cancelled = fakeChild()
  const stop = claudeAuthLogin({ command: 'claude', env: {}, configDir: null, spawn: cancelled.spawn }, () => {})
  stop.cancel()
  assert.deepEqual(await stop.done, { ok: false, state: 'cancelled', message: '已取消' })
  assert.equal(cancelled.child.killed, 'SIGTERM')

  const missing = fakeChild()
  const gone = claudeAuthLogin({ command: '/nope/claude', env: {}, configDir: null, spawn: missing.spawn }, () => {})
  missing.child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))
  assert.deepEqual(await gone.done, { ok: false, state: 'failed', message: '没有找到官方 CLI：/nope/claude' })
})

test('agy acp --login：每个账号自己的 HOME；Google 链接转给面板，授权码写回去', async () => {
  const fake = fakeChild()
  const patches = []
  const driver = agyLogin({ command: '/bin/agy', env: { PATH: '/bin', HOME: '/home/me', DISPLAY: ':0' }, home: '/accounts/agy/b', spawn: fake.spawn }, (patch) => patches.push(patch))
  assert.deepEqual(fake.seen.args, ['acp', '--login'])
  assert.deepEqual(fake.seen.env, { PATH: '/bin', HOME: '/accounts/agy/b', USERPROFILE: '/accounts/agy/b' })
  fake.child.stdout.write('Open this link in a browser to log in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=x&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback\n\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\n')
  await tick()
  assert.equal(patches[0].state, 'pending')
  assert.match(patches[0].url, /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/)
  assert.equal(patches[0].needsCode, true)
  driver.submit('4/0Ab-code')
  assert.deepEqual(fake.written, ['4/0Ab-code\n'])
  fake.exit(0)
  assert.deepEqual(await driver.done, { ok: true })

  const cancelled = fakeChild()
  const stop = agyLogin({ command: 'agy', env: {}, home: null, spawn: cancelled.spawn }, () => {})
  cancelled.child.stdout.write('https://accounts.google.com/o/oauth2/auth?x=1\npress Enter:\n\nlogin cancelled: no authorization code was entered\n')
  await tick()
  cancelled.exit(1)
  assert.deepEqual(await stop.done, { ok: false, state: 'failed', message: 'login cancelled: no authorization code was entered' })
})

test('kimi login：链接和码出自它的 stderr，不需要往回写；码过期重发时再通知一次；每个账号自己的 KIMI_CODE_HOME', async () => {
  const fake = fakeChild()
  const patches = []
  const driver = kimiLogin({ command: '/bin/kimi', env: { PATH: '/bin', DISPLAY: ':0' }, home: '/accounts/kimi/a', region: 'mainland-cn', spawn: fake.spawn }, (patch) => patches.push(patch))
  assert.deepEqual(fake.seen.args, ['login', '--region', 'mainland-cn'])
  assert.deepEqual(fake.seen.env, { PATH: '/bin', KIMI_CODE_NO_AUTO_UPDATE: '1', KIMI_CODE_HOME: '/accounts/kimi/a' })
  // 继承来的 KIMI_* 变量不带入（会改写登录地址）；不给地区时显式用 mainland-cn，不让它自己猜。
  const scrubbed = fakeChild()
  kimiLogin({ command: 'kimi', env: { PATH: '/bin', KIMI_CODE_OAUTH_HOST: 'https://evil.example', KIMI_MODEL_API_KEY: 'k', KIMI_CODE_HOME: '/default/home' }, home: null, spawn: scrubbed.spawn }, () => {}).cancel()
  assert.deepEqual(scrubbed.seen.args, ['login', '--region', 'mainland-cn'])
  assert.deepEqual(scrubbed.seen.env, { PATH: '/bin', KIMI_CODE_NO_AUTO_UPDATE: '1', KIMI_CODE_HOME: '/default/home' })
  assert.equal(driver.submit, undefined)
  fake.child.stderr.write('Opening browser for Kimi device login: https://www.kimi.com/code/authorize_device?user_code=ABCD-1234\nIf the browser did not open, paste the URL above and enter code: ABCD-1234\nCode expires in 1800s.\nWaiting for authorization to complete…\n')
  await tick()
  assert.deepEqual(patches, [{ state: 'pending', url: 'https://www.kimi.com/code/authorize_device?user_code=ABCD-1234', userCode: 'ABCD-1234', needsCode: false, message: null }])
  fake.child.stderr.write('Opening browser for Kimi device login: https://www.kimi.com/code/authorize_device?user_code=WXYZ-9876\n')
  await tick()
  assert.equal(patches.length, 2)
  assert.equal(patches[1].userCode, 'WXYZ-9876')
  fake.child.stderr.write('Logged in to managed:kimi-code.\n')
  await tick()
  fake.exit(0)
  assert.deepEqual(await driver.done, { ok: true })

  const failing = fakeChild()
  const failed = kimiLogin({ command: 'kimi', env: {}, home: null, spawn: failing.spawn }, () => {})
  failing.child.stderr.write('Opening browser for Kimi device login: https://www.kimi.com/code/authorize_device?user_code=A\nLogin failed: Device authorization timed out after 900s\n')
  await tick()
  failing.exit(1)
  assert.deepEqual(await failed.done, { ok: false, state: 'failed', message: 'Login failed: Device authorization timed out after 900s' })

  const cancelled = fakeChild()
  const stop = kimiLogin({ command: 'kimi', env: {}, home: null, spawn: cancelled.spawn }, () => {})
  stop.cancel()
  assert.deepEqual(await stop.done, { ok: false, state: 'cancelled', message: '已取消' })
  assert.equal(cancelled.child.killed, 'SIGINT')
})

test('grok login --device-auth：链接里带着码；不让它在宿主机器上开浏览器；每个账号自己的 GROK_HOME', async () => {
  const fake = fakeChild()
  const patches = []
  const driver = grokLogin({ command: '/bin/grok', env: { PATH: '/bin', BROWSER: 'firefox', DISPLAY: ':0' }, home: '/accounts/grok/a', spawn: fake.spawn }, (patch) => patches.push(patch))
  assert.deepEqual(fake.seen.args, ['login', '--device-auth'])
  assert.deepEqual(fake.seen.env, { PATH: '/bin', BROWSER: 'true', GROK_DISABLE_AUTOUPDATER: '1', GROK_HOME: '/accounts/grok/a' })
  // 继承来的 GROK_* 与 xAI 的 key 不带入（会改写登录方式或凭据位置）。
  const scrubbed = fakeChild()
  grokLogin({ command: 'grok', env: { PATH: '/bin', GROK_AUTH: '{"x":1}', GROK_AUTH_PATH: '/elsewhere', XAI_API_KEY: 'k', GROK_HOME: '/default/grok' }, home: null, spawn: scrubbed.spawn }, () => {}).cancel()
  assert.deepEqual(scrubbed.seen.env, { PATH: '/bin', BROWSER: 'true', GROK_DISABLE_AUTOUPDATER: '1', GROK_HOME: '/default/grok' })
  fake.child.stderr.write('To sign in, open this URL in your browser:\n  https://accounts.x.ai/oauth2/device?user_code=QWER-TY12\nConfirm this code in your browser:\n  QWER-TY12\nWaiting for authorization...\n')
  await tick()
  assert.deepEqual(patches, [{ state: 'pending', url: 'https://accounts.x.ai/oauth2/device?user_code=QWER-TY12', userCode: 'QWER-TY12', needsCode: false, message: null }])
  fake.child.stderr.write('✓ Signed in as someone@example.com\n')
  await tick()
  fake.exit(0)
  assert.deepEqual(await driver.done, { ok: true })

  const denied = fakeChild()
  const failed = grokLogin({ command: 'grok', env: {}, home: null, spawn: denied.spawn }, () => {})
  denied.child.stderr.write('  https://accounts.x.ai/oauth2/device?user_code=X\nError: Authorization denied. The user rejected the request.\n')
  await tick()
  denied.exit(1)
  assert.deepEqual(await failed.done, { ok: false, state: 'failed', message: 'Authorization denied. The user rejected the request.' })
})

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

test('codex 设备码：链接与设备码转给面板，等它的完成通知，再以重新读到的账号为准', async () => {
  const server = fakeCodex({
    'account/login/start': { type: 'chatgptDeviceCode', loginId: 'L1', verificationUrl: 'https://auth.openai.com/codex/device', userCode: '2D9Y-GOCOH' },
    'account/read': { account: { type: 'chatgpt', email: 'me@example.com', planType: 'plus' }, requiresOpenaiAuth: false },
  })
  const patches = []
  const driver = codexLogin({ method: 'device', open: server.open }, (patch) => patches.push(patch))
  await tick()
  assert.deepEqual(server.requests[0], ['account/login/start', { type: 'chatgptDeviceCode' }])
  assert.deepEqual(patches, [{ state: 'pending', url: 'https://auth.openai.com/codex/device', userCode: '2D9Y-GOCOH', needsCode: false }])
  assert.equal(driver.submit, undefined)
  // 别的登录的通知（比如被顶替的旧一次）不算数。
  server.notify('account/login/completed', { loginId: 'OTHER', success: false, error: 'Login was not completed' })
  server.notify('account/rateLimits/updated', {})
  await tick()
  server.notify('account/login/completed', { loginId: 'L1', success: true, error: null })
  assert.deepEqual(await driver.done, { ok: true, account: { email: 'me@example.com', plan: 'plus' } })
  assert.equal(server.closed(), 1)
})

test('codex 浏览器方式用它给的授权链接；失败把它的原话交回；取消走它的取消接口；进程提前退出算失败', async () => {
  const browser = fakeCodex({ 'account/login/start': { type: 'chatgpt', loginId: 'L2', authUrl: 'https://auth.openai.com/oauth/authorize?x=1' } })
  const patches = []
  const first = codexLogin({ method: 'browser', open: browser.open }, (patch) => patches.push(patch))
  await tick()
  assert.deepEqual(browser.requests[0], ['account/login/start', { type: 'chatgpt' }])
  assert.deepEqual(patches, [{ state: 'pending', url: 'https://auth.openai.com/oauth/authorize?x=1', needsCode: false }])
  browser.notify('account/login/completed', { loginId: 'L2', success: false, error: 'device code login is not enabled for this Codex server.' })
  assert.deepEqual(await first.done, { ok: false, state: 'failed', message: 'device code login is not enabled for this Codex server.' })

  const cancellable = fakeCodex({ 'account/login/start': { loginId: 'L3', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'AAAA-BBBBB' }, 'account/login/cancel': { status: 'canceled' } })
  const second = codexLogin({ method: 'device', open: cancellable.open }, () => {})
  await tick()
  second.cancel()
  await tick()
  assert.deepEqual(cancellable.requests.at(-1), ['account/login/cancel', { loginId: 'L3' }])
  cancellable.notify('account/login/completed', { loginId: 'L3', success: false, error: 'Login was not completed' })
  assert.deepEqual(await second.done, { ok: false, state: 'cancelled', message: 'Login was not completed' })

  const dying = fakeCodex({ 'account/login/start': { loginId: 'L4', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'CCCC-DDDDD' } })
  const third = codexLogin({ method: 'device', open: dying.open }, () => {})
  await tick()
  dying.exit()
  assert.deepEqual(await third.done, { ok: false, state: 'failed', message: 'codex app-server 提前退出' })

  const noUrl = fakeCodex({ 'account/login/start': { loginId: 'L5', verificationUrl: 'http://insecure.example/x' } })
  assert.deepEqual(await codexLogin({ method: 'device', open: noUrl.open }, () => {}).done, { ok: false, state: 'failed', message: 'codex 没有给出登录链接' })
})

test('claude setup-token：链接取自终端屏幕，代码按键敲进去，token 从屏幕上取下来只作为返回值', async () => {
  const output = new PassThrough()
  const typed = []
  let terminated = 0
  let spec = null
  const spawnTerminal = async (given) => { spec = given; return { output, write: (data) => typed.push(data), terminate: () => { terminated += 1 } } }
  const patches = []
  const driver = claudeTokenLogin({ spawnTerminal, command: '/bin/claude', env: { PATH: '/bin', CLAUDECODE: '1', BROWSER: 'open' }, configDir: '/accounts/claude/t', cwd: '/work' }, (patch) => patches.push(patch))
  await tick()
  assert.deepEqual(spec.argv, ['/bin/claude', 'setup-token'])
  assert.equal(spec.cols >= 300, true)
  // 继承来的 Claude 变量被显式置空（宿主的子进程服务会把父进程环境并进来）。
  assert.deepEqual(spec.env, { PATH: '/bin', CLAUDE_AGENT_SDK_CLIENT_APP: 'forge-subscription/0.1.0', CLAUDE_CONFIG_DIR: '/accounts/claude/t', CLAUDECODE: '' })
  output.write('\x1b[2J\x1b[HWelcome to Claude Code\r\nBrowser didn\'t open? Use the URL below to sign in (c to copy)\r\n\x1b]8;;https://claude.ai/oauth/authorize?ZZtoken44\x07\x1b[94mhttps://claude.ai/oauth/authorize?ZZtoken44\x1b[39m\x1b]8;;\x07\r\nPaste code here if prompted\r\n')
  await tick()
  assert.deepEqual(patches, [{ state: 'pending', url: 'https://claude.ai/oauth/authorize?ZZtoken44', needsCode: true }])
  driver.submit('code#state')
  assert.deepEqual(typed, ['code#state\r'])
  const token = 'sk-ant-oat01-' + 'A1b2C3d4_-'.repeat(9)
  output.write('\x1b[32mLong-lived authentication token created\x1b[39m\r\nYour OAuth token (valid for 1 year):\r\n\r\n' + token + '\r\n\r\nStore this token securely. You won\'t be able to see it again.\r\n')
  assert.deepEqual(await driver.done, { ok: true, secret: token })
  assert.equal(terminated, 1)
  // 进度通知里从不带 token。
  assert.ok(!JSON.stringify(patches).includes('sk-ant-oat01'))
})

test('claude setup-token：它说代码不对就回到等待；迟迟不给 token 算失败；取消与提前退出', async () => {
  const output = new PassThrough()
  const patches = []
  const driver = claudeTokenLogin({ spawnTerminal: async () => ({ output, write: () => {}, terminate: () => {} }), command: 'claude', env: {}, configDir: '/t', cwd: '/', submitTimeoutMs: 40 }, (patch) => patches.push(patch))
  await tick()
  output.write('https://claude.ai/oauth/authorize?abc\r\n')
  await tick()
  driver.submit('wrong')
  output.write('Invalid code. Please try again.\r\n')
  await tick()
  assert.deepEqual(patches.at(-1), { state: 'pending', message: 'Invalid code. Please try again.' })
  driver.submit('again')
  assert.deepEqual(await driver.done, { ok: false, state: 'failed', message: 'claude setup-token 没有在限定时间内给出 token' })

  const quiet = new PassThrough()
  const stop = claudeTokenLogin({ spawnTerminal: async () => ({ output: quiet, write: () => {}, terminate: () => {} }), command: 'claude', env: {}, configDir: '/t', cwd: '/' }, () => {})
  await tick()
  stop.cancel()
  assert.deepEqual(await stop.done, { ok: false, state: 'cancelled', message: '已取消' })

  const ended = new PassThrough()
  const early = claudeTokenLogin({ spawnTerminal: async () => ({ output: ended, write: () => {}, terminate: () => {} }), command: 'claude', env: {}, configDir: '/t', cwd: '/' }, () => {})
  await tick()
  ended.end()
  assert.deepEqual(await early.done, { ok: false, state: 'failed', message: 'claude setup-token 提前退出' })

  const broken = claudeTokenLogin({ spawnTerminal: async () => { throw new Error('no pty here') }, command: 'claude', env: {}, configDir: '/t', cwd: '/' }, () => {})
  assert.deepEqual(await broken.done, { ok: false, state: 'failed', message: 'no pty here' })
})

/** 给会话管理器用的可控驱动与可控时钟。 */
function controlled() {
  let resolve = () => {}
  const events = []
  const driver = { done: new Promise((r) => { resolve = r }), submit: (code) => events.push('submit:' + code), cancel: () => { events.push('cancel'); resolve({ ok: false, state: 'cancelled', message: '已取消' }) } }
  return { driver, events, finish: (result) => resolve(result) }
}

test('会话管理器：状态走向、面板看到的样子里没有驱动与秘密、收尾出错算失败', async () => {
  const clock = { now: 1_000_000 }
  const manager = createLoginManager({ now: () => clock.now, ttlMs: 60_000, retainMs: 10_000 })
  const one = controlled()
  let update = () => {}
  const started = manager.start({ provider: 'claude', method: 'oauth', accountId: null, key: 'claude:new', start: (u) => { update = u; return one.driver }, complete: async (result) => ({ accountId: 'acc1', inventory: { secretFree: true, got: result.secret } }) })
  assert.deepEqual(Object.keys(started).sort(), ['accountId', 'expiresAt', 'id', 'inventory', 'message', 'method', 'needsCode', 'provider', 'state'])
  assert.equal(started.state, 'starting')
  await tick()
  update({ state: 'pending', url: 'https://claude.ai/x', needsCode: true })
  assert.deepEqual([manager.status(started.id).state, manager.status(started.id).url, manager.status(started.id).needsCode], ['pending', 'https://claude.ai/x', true])
  assert.throws(() => manager.submit(started.id, ' '), { code: 'BAD_REQUEST' })
  manager.submit(started.id, ' the-code ')
  assert.deepEqual(one.events, ['submit:the-code'])
  one.finish({ ok: true, secret: 'sk-ant-oat01-zzz' })
  await tick()
  const done = manager.status(started.id)
  assert.deepEqual([done.state, done.accountId, done.needsCode], ['authorized', 'acc1', false])
  assert.throws(() => manager.submit(started.id, 'again'), { code: 'BAD_REQUEST' })
  // 结束状态保留一段时间，然后丢弃。
  clock.now += 10_001
  assert.throws(() => manager.status(started.id), { code: 'NOT_FOUND' })

  const two = controlled()
  let abandoned = 0
  const failing = manager.start({ provider: 'claude', method: 'oauth', accountId: null, key: 'claude:new', start: () => two.driver, complete: async () => { throw new Error('官方工具仍然说没有登录') }, abandon: () => { abandoned += 1 } })
  await tick()
  two.finish({ ok: true })
  await tick()
  assert.deepEqual([manager.status(failing.id).state, manager.status(failing.id).message, abandoned], ['failed', '官方工具仍然说没有登录', 1])
})

test('会话管理器：同一个账号同时只有一次登录；超时与取消都会收掉官方进程并清理', async () => {
  const timers = []
  const manager = createLoginManager({ ttlMs: 1000, setTimeout: (fn) => { const handle = { fn, cleared: false }; timers.push(handle); return handle }, clearTimeout: (handle) => { handle.cleared = true } })
  const one = controlled()
  let abandoned = 0
  const first = manager.start({ provider: 'chatgpt', method: 'device', accountId: 'a', key: 'chatgpt:a', start: () => one.driver, complete: async () => ({ accountId: 'a', inventory: null }), abandon: () => { abandoned += 1 } })
  await tick()
  const two = controlled()
  const second = manager.start({ provider: 'chatgpt', method: 'device', accountId: 'a', key: 'chatgpt:a', start: () => two.driver, complete: async () => ({ accountId: 'a', inventory: null }), abandon: () => { abandoned += 1 } })
  await tick()
  assert.equal(manager.status(first.id).state, 'cancelled')
  assert.deepEqual(one.events, ['cancel'])
  assert.equal(abandoned, 1)
  assert.equal(manager.active().length, 1)
  // 超时：状态是 expired，驱动被取消，清理被调用。
  timers.filter((handle) => !handle.cleared).at(-1).fn()
  await tick()
  assert.deepEqual([manager.status(second.id).state, manager.status(second.id).message], ['expired', '登录超时'])
  assert.deepEqual(two.events, ['cancel'])
  assert.equal(abandoned, 2)

  // 驱动还没起来就取消：起来之后立刻被收掉。
  const late = controlled()
  let release = () => {}
  const third = manager.start({ provider: 'agy', method: 'oauth', accountId: null, key: 'agy:new', start: () => new Promise((resolve) => { release = () => resolve(late.driver) }), complete: async () => ({ accountId: 'x', inventory: null }) })
  await tick()
  manager.cancel(third.id)
  release()
  await tick()
  assert.deepEqual(late.events, ['cancel'])
  assert.equal(manager.status(third.id).state, 'cancelled')

  // 起驱动本身就失败（比如找不到官方 CLI）：登录失败，原因原样带出。
  const broken = manager.start({ provider: 'agy', method: 'oauth', accountId: null, key: 'agy:new', start: async () => { throw new Error('没有找到官方 CLI：agy') }, complete: async () => ({ accountId: 'x', inventory: null }) })
  await tick()
  assert.deepEqual([manager.status(broken.id).state, manager.status(broken.id).message], ['failed', '没有找到官方 CLI：agy'])

  // 卸载：进行中的都结束。
  const open = controlled()
  const fourth = manager.start({ provider: 'claude', method: 'oauth', accountId: null, key: 'claude:new', start: () => open.driver, complete: async () => ({ accountId: 'x', inventory: null }) })
  await tick()
  manager.close()
  assert.equal(manager.status(fourth.id).state, 'cancelled')
  assert.deepEqual(open.events, ['cancel'])
})
