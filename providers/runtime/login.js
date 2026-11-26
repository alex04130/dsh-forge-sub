// providers/runtime/login：调起各家官方工具自己的登录流程，并在它与面板之间转手几样东西——
// 官方工具给出的链接与设备码（转给面板），用户贴回的代码（转给官方工具），
// 以及用户贴回的回调地址（交给官方工具在本机回环上等回调的那个端口）。
//
// 登录本身在厂商的流程里完成：这里不实现 OAuth、不换取或刷新 token、不读厂商的凭据文件。
// （Grok 是例外：它由插件原生接入，设备码登录在 providers/grok/oauth.js，不在这里。）
//
// 回调转交（ChatGPT「浏览器」）：厂商把浏览器跳回运行 DSH 的这台机器的回环端口，官方登录进程在那里等；
// 用户的浏览器在另一台机器上时这一跳落空。用户把浏览器最后停在的地址贴回面板，这里把那一个请求原样交给
// 本机回环上的官方进程（relayLoopback），成败只看官方进程自己的完成通知。贴回的地址里有授权码：只经手、不留下。
// 另一个会经手的秘密是 `claude setup-token` 打在终端上的长期 token（官方设计就是让用户自己抄走），
// 它只作为返回值交给调用方存进 DSH 凭据库，不写日志、不进状态文件、不发给浏览器。
//
// 0.172.0 / 2.1.332 / 1.5.17 的实测与源码依据见 docs/reference/login-flows.md。
// 成功路径（贴回代码之后的输出）在那份记录里只有源码依据，没有实测：这里对成功的判断都另有一次
// 「向官方工具再确认」做兜底，由调用方完成（重新读账号 / 读额度）。
import { spawn } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { parseCodexAccount } from './codex-appserver.js'
import { claudeChildEnv } from './claude-sdk.js'

/**
 * @typedef {{ state?: 'pending' | 'verifying', url?: string, userCode?: string, needsCode?: boolean, acceptsCallback?: boolean, message?: string | null }} LoginPatch
 *   acceptsCallback：这次登录接受贴回浏览器最后停在的本机回调地址（driver.relay）。
 * @typedef {{ ok: true, account?: { email?: string, plan?: string }, secret?: string }
 *   | { ok: false, state: 'failed' | 'cancelled', message: string }} LoginResult
 * @typedef {{ ok: true } | { ok: false, message: string }} RelayAnswer
 * @typedef {{ submit?: (code: string) => void, relay?: (pasted: unknown) => RelayAnswer, cancel: () => void, done: Promise<LoginResult> }} LoginDriver
 *   relay：贴回的回调地址。同步校验，对得上就开始转交（状态先变 verifying）；对不上回 { ok: false, message }，message 里不带贴回的任何部分。
 */

/** 只接受 https 链接（官方登录页都是 https）。 @param {unknown} value */
export function httpsUrl(value) {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value.trim())
    return url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

/** 去掉终端控制序列（CSI、OSC、其它 ESC 序列）与回车。 @param {string} text */
export function stripTerminal(text) {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r/g, '')
}

/** 用户贴回的代码：去掉首尾空白；空的、带换行的、长得离谱的都不要。 @param {unknown} code */
export function cleanCode(code) {
  const text = typeof code === 'string' ? code.trim() : ''
  if (text === '' || /[\r\n\0]/.test(text) || text.length > 4096) return null
  return text
}

/** 登录子进程不该自己去开浏览器（面板会在用户那边开）：去掉会让官方工具拉起浏览器的变量。 */
function withoutBrowser(env) {
  const next = { ...env }
  for (const key of ['BROWSER', 'DISPLAY', 'WAYLAND_DISPLAY']) delete next[key]
  return next
}

/** 取一段输出里最后一行有内容的文字。 @param {string} text */
const lastLine = (text) => text.split('\n').map((line) => line.trim()).filter((line) => line !== '').pop() ?? ''

/** 一个只结束一次的结果。 */
function settleOnce() {
  /** @type {(result: LoginResult) => void} */
  let resolve = () => {}
  let settled = false
  /** @type {Promise<LoginResult>} */
  const done = new Promise((r) => { resolve = r })
  return { done, isSettled: () => settled, settle: (/** @type {LoginResult} */ result) => { if (!settled) { settled = true; resolve(result) } } }
}

// ── 浏览器方式的回调转交 ─────────────────────────────────────────────────────

/** 回环地址的写法（WHATWG URL 的 hostname，IPv6 带方括号）。 */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
/** 官方进程回了跳转、且跳转仍在同一个回环监听上时，最多再跟这么多跳。 */
const RELAY_MAX_HOPS = 3
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
/** 贴回的地址最长多少字（授权码、state 都在查询串里，几百字足够）。 */
const MAX_CALLBACK_LENGTH = 8192

/**
 * @typedef {{ host: string, port: number, path: string }} LoopbackTarget
 *   host：redirect_uri 里写的回环主机名（localhost / 127.0.0.1 / [::1]）；port：明写的端口；path：路径。
 */

/** @param {URL} url */
const effectivePort = (url) => (url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port))

/**
 * 授权链接里 redirect_uri 指向的本机回环监听：http、回环主机名、明写的端口、一个路径。别的都是 null（这次登录不接受贴回地址）。
 * @param {unknown} authUrl
 * @returns {LoopbackTarget | null}
 */
export function loopbackRedirect(authUrl) {
  try {
    const raw = new URL(String(authUrl)).searchParams.get('redirect_uri')
    if (raw === null || raw === '') return null
    const target = new URL(raw)
    if (target.protocol !== 'http:' || !LOOPBACK_HOSTS.has(target.hostname) || target.username !== '' || target.password !== '') return null
    // 端口必须明写（WHATWG URL 会把 :80 去掉，那种也不认：官方进程都监听一个明确的高位端口）。
    const port = Number(target.port)
    if (target.port === '' || !Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host: target.hostname, port, path: target.pathname }
  } catch {
    return null
  }
}

/**
 * 用户贴回的地址 → 要交给本机监听的请求路径（路径 + 查询串）。
 * 只认：绝对地址、http、回环主机名、端口与路径都和这次登录的回调地址相同、不带用户名密码；片段（#…）浏览器本来就不发，丢掉。
 * 其余一律 null。返回值里有授权码，是秘密：调用方用完就丢，不记日志、不存、不回显。
 * @param {unknown} pasted
 * @param {LoopbackTarget} redirect
 * @returns {string | null}
 */
export function callbackPath(pasted, redirect) {
  if (typeof pasted !== 'string') return null
  const text = pasted.trim()
  if (text === '' || text.length > MAX_CALLBACK_LENGTH || /[\s\0]/.test(text)) return null
  /** @type {URL} */
  let url
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname) || url.username !== '' || url.password !== '') return null
  if (effectivePort(url) !== redirect.port || url.pathname !== redirect.path) return null
  return url.pathname + url.search
}

/** 回环主机名 → 实际去连的地址（localhost 一律连 127.0.0.1：官方进程绑的就是它，不让解析结果决定连到哪）。 @param {string} host */
const connectHostOf = (host) => (host === '[::1]' ? '::1' : '127.0.0.1')

/**
 * @typedef {{ status: number } | { error: 'refused' | 'timeout' | 'failed' | 'aborted', code?: string }} RelayOutcome
 */

/**
 * 发一个 GET，丢弃正文，交回状态码与跳转地址（跳转地址可能带秘密，只交给调用方判断，不外传）。
 * 上限只管「连上」：连上之后一直等到官方进程回话，或 signal 中止（取消、过期、登录已有结果）。
 * 不能在中途断开：codex 要先拿授权码跟 OpenAI 换好 token、存进账号目录，才回这一个请求（换 token 那一步它自己
 * 也只限定连接时间，见 codex-rs/login/src/server.rs 的 exchange_code_for_tokens）；这时断开，它存了 token，
 * 却再也送不出跳到 /success 的那一跳，完成通知就永远不来，而授权码已经用掉，再贴也只会失败。
 * @param {typeof httpRequest} send
 * @param {{ host: string, port: number, path: string, hostHeader: string, connectTimeoutMs: number, signal?: AbortSignal }} options
 * @returns {Promise<{ status: number, location: string | null } | { error: 'refused' | 'timeout' | 'failed' | 'aborted', code?: string }>}
 */
function getOnce(send, options) {
  return new Promise((resolve) => {
    let settled = false
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    /** @type {import('node:http').ClientRequest | undefined} */
    let request
    const onAbort = () => { finish({ error: 'aborted' }); request?.destroy() }
    const finish = (/** @type {any} */ value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolve(value)
    }
    if (options.signal?.aborted) return finish({ error: 'aborted' })
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      request = send({
        host: options.host,
        port: options.port,
        path: options.path,
        method: 'GET',
        agent: false,
        // Host 写成浏览器会发的那个（redirect_uri 的主机与端口）。
        headers: { host: options.hostHeader, connection: 'close' },
      }, (response) => {
        const status = response.statusCode ?? 0
        const location = typeof response.headers.location === 'string' ? response.headers.location : null
        const done = () => finish({ status, location })
        response.on('end', done)
        response.on('close', done)
        response.on('error', done)
        response.resume()
      })
    } catch (/** @type {any} */ error) {
      return finish({ error: 'failed', ...(typeof error?.code === 'string' ? { code: error.code } : {}) })
    }
    timer = setTimeout(() => { finish({ error: 'timeout' }); request?.destroy() }, Math.max(1, options.connectTimeoutMs))
    // 连上了：不再计时，等官方进程回话。
    request.on('socket', (/** @type {import('node:net').Socket} */ socket) => {
      if (socket.connecting) socket.once('connect', () => clearTimeout(timer))
      else clearTimeout(timer)
    })
    request.on('error', (/** @type {any} */ error) => finish(error?.code === 'ECONNREFUSED'
      ? { error: 'refused' }
      : { error: 'failed', ...(typeof error?.code === 'string' && /^[A-Z_]{2,32}$/.test(error.code) ? { code: error.code } : {}) }))
    request.end()
  })
}

/**
 * 把浏览器没送到的那一个回调请求原样交给本机回环上的官方登录进程：GET、不带正文、丢弃回应的正文。
 * 每一跳只限定连上的时间（connectTimeoutMs）；连上之后等它回话，没有回应时限——什么时候停由 signal 决定
 * （调用方在取消、过期、登录已有结果时中止）。原因见 getOnce：中途断开会让官方进程存了 token 却发不出完成通知。
 * 回应若是跳转，只跟仍在同一个回环监听上的（回环主机名、同一端口），最多 RELAY_MAX_HOPS 跳——浏览器在这台机器上时
 * 也会跟这几跳：codex 0.172.0 在 /auth/callback 换好 token 后 302 到同一端口的 /success，正是那一页让它发出完成通知
 * （实测：只请求 /success 就会让它报 success:true，所以成败必须以完成通知之后重新读到的账号为准）。去别的主机或端口的跳转不跟。
 * 不抛错。结果里不带任何路径、查询串或跳转地址。
 * @param {{ target: LoopbackTarget, path: string, connectTimeoutMs: number, signal?: AbortSignal, request?: typeof httpRequest }} options
 * @returns {Promise<RelayOutcome>}
 */
export async function relayLoopback(options) {
  const send = options.request ?? httpRequest
  const connectHost = connectHostOf(options.target.host)
  let path = options.path
  let hostHeader = options.target.host + ':' + options.target.port
  for (let hop = 0; ; hop += 1) {
    const outcome = await getOnce(send, { host: connectHost, port: options.target.port, path, hostHeader, connectTimeoutMs: options.connectTimeoutMs, ...(options.signal === undefined ? {} : { signal: options.signal }) })
    if ('error' in outcome) return outcome
    if (outcome.location === null || hop >= RELAY_MAX_HOPS || !REDIRECT_STATUSES.has(outcome.status)) return { status: outcome.status }
    /** @type {URL} */
    let next
    try {
      next = new URL(outcome.location, 'http://' + hostHeader + path)
    } catch {
      return { status: outcome.status }
    }
    if (next.protocol !== 'http:' || !LOOPBACK_HOSTS.has(next.hostname) || next.username !== '' || next.password !== '' || effectivePort(next) !== options.target.port) return { status: outcome.status }
    path = next.pathname + next.search
    hostHeader = next.host
  }
}

/** 转交的结果 → 回到等待时给面板的一句话（不带贴回的任何部分）；可以继续等完成通知时是 null。 @param {RelayOutcome} outcome */
function relayProblem(outcome) {
  if ('error' in outcome) {
    if (outcome.error === 'refused') return '本机上没有官方登录进程在等这个回调（连接被拒绝）'
    if (outcome.error === 'timeout') return '没能在限定时间内连上本机上等这个回调的官方登录进程'
    if (outcome.error === 'aborted') return null
    return '没能把回调交给官方登录进程' + (outcome.code === undefined ? '' : '（' + outcome.code + '）')
  }
  if (outcome.status >= 400) return '官方登录进程没有接受这个地址（HTTP ' + outcome.status + '）'
  return null
}

// ── ChatGPT：codex app-server 的 account/login/* ──────────────────────────────

/**
 * 设备码（chatgptDeviceCode）或浏览器（chatgpt）登录。进程在登录期间一直活着，等它的完成通知。
 * 浏览器方式的回调落在运行 codex 的这台机器的回环端口上（authUrl 的 redirect_uri）：浏览器在别的机器上时那一跳落空，
 * 用户把浏览器停在的地址贴回来，driver.relay 把它交给这个端口；端口转发过来的回调照样直接到达，两条路谁先到算谁。
 * @param {{
 *   method: 'device' | 'browser',
 *   open: (onNotification: (method: string, params: any) => void, onExit: () => void) => Promise<{ request: (method: string, params?: unknown) => Promise<any>, close: () => void }>,
 *   relayConnectTimeoutMs?: number,
 *   relaySettleMs?: number,
 *   request?: typeof httpRequest,
 * }} options open：起一个已握手的 app-server（由调用方带上这个账号的 CODEX_HOME）。
 *   relayConnectTimeoutMs：转交时每一跳连上本机监听的上限（连上之后等它回话，直到登录结束，见 relayLoopback）；
 *   relaySettleMs：转交被收下之后等完成通知多久，等不到就回到等待并说明。
 * @param {(patch: LoginPatch) => void} update
 * @returns {LoginDriver}
 */
export function codexLogin(options, update) {
  const { done, settle, isSettled } = settleOnce()
  /** @type {{ request: (method: string, params?: unknown) => Promise<any>, close: () => void } | null} */
  let server = null
  /** @type {string | null} */
  let loginId = null
  let cancelled = false
  /** 浏览器方式：redirect_uri 指向的本机回环监听（贴回的地址要和它对得上）。 @type {LoopbackTarget | null} */
  let redirect = null
  /** 正在进行的转交。 @type {AbortController | null} */
  let relaying = null
  /** 转交被收下之后、等完成通知的计时。 @type {ReturnType<typeof setTimeout> | null} */
  let settleTimer = null
  /** 已经收到这次登录的完成通知（结果由它定，之后不再转交）。 */
  let completed = false
  const finish = (/** @type {LoginResult} */ result) => {
    settle(result)
    relaying?.abort()
    if (settleTimer !== null) { clearTimeout(settleTimer); settleTimer = null }
    try { server?.close() } catch { /* 已经关了 */ }
  }

  const onNotification = (/** @type {string} */ method, /** @type {any} */ params) => {
    if (method !== 'account/login/completed' || isSettled()) return
    // 别的登录（比如被顶替的旧一次）的通知不算我们的。
    if (loginId === null || params?.loginId !== loginId) return
    completed = true
    if (params.success !== true) return finish({ ok: false, state: cancelled ? 'cancelled' : 'failed', message: typeof params.error === 'string' && params.error !== '' ? params.error : 'Login was not completed' })
    // 通知只是快照：以重新读到的账号为准。
    Promise.resolve(server?.request('account/read', { refreshToken: false }))
      .then((result) => finish({ ok: true, account: parseCodexAccount(result) }))
      .catch((error) => finish({ ok: false, state: 'failed', message: String(error?.message ?? error) }))
  }

  ;(async () => {
    try {
      server = await options.open(onNotification, () => finish({ ok: false, state: cancelled ? 'cancelled' : 'failed', message: 'codex app-server 提前退出' }))
      if (cancelled) return finish({ ok: false, state: 'cancelled', message: '已取消' })
      const started = await server.request('account/login/start', { type: options.method === 'browser' ? 'chatgpt' : 'chatgptDeviceCode' })
      loginId = typeof started?.loginId === 'string' ? started.loginId : null
      const url = httpsUrl(started?.verificationUrl ?? started?.authUrl)
      if (loginId === null || url === null) return finish({ ok: false, state: 'failed', message: 'codex 没有给出登录链接' })
      if (cancelled) { await server.request('account/login/cancel', { loginId }).catch(() => {}); return finish({ ok: false, state: 'cancelled', message: '已取消' }) }
      redirect = options.method === 'browser' ? loopbackRedirect(started.authUrl) : null
      update({ state: 'pending', url, ...(typeof started.userCode === 'string' && started.userCode !== '' ? { userCode: started.userCode } : {}), needsCode: false, ...(redirect === null ? {} : { acceptsCallback: true }) })
    } catch (/** @type {any} */ error) {
      finish({ ok: false, state: 'failed', message: String(error?.message ?? error) })
    }
  })()

  /**
   * 贴回的回调地址：对得上就交给本机回环上的官方进程，成败等它的完成通知。
   * 已知的一道窄缝（不补）：端口转发着、浏览器自己的回调正在被官方进程处理（换 token 中）时又贴回同一个地址，
   * 官方进程一次只处理一个请求，处理完浏览器那一个、还没等到浏览器跟去 /success，就轮到这一个——授权码已经用过，
   * 它报失败。要堵住就得先去探监听的状态，那超出了「原样转交」，所以只记在这里。
   * @param {unknown} pasted
   * @returns {RelayAnswer}
   */
  const relay = (pasted) => {
    if (isSettled() || cancelled) return { ok: false, message: '这次登录已经结束' }
    if (completed) return { ok: false, message: '官方登录进程已经给出这次登录的结果' }
    if (redirect === null) return { ok: false, message: '这次登录不接受贴回地址' }
    if (relaying !== null || settleTimer !== null) return { ok: false, message: '上一次贴回的地址还在等官方登录进程的结果' }
    const path = callbackPath(pasted, redirect)
    if (path === null) return { ok: false, message: '贴回的不是这次登录的回调地址' }
    const controller = new AbortController()
    // 这个请求一直开到官方进程回话、或这次登录结束（取消、过期、完成通知都会中止它）；开着期间不收新的贴回地址。
    relaying = controller
    update({ state: 'verifying', message: null })
    relayLoopback({ target: redirect, path, connectTimeoutMs: options.relayConnectTimeoutMs ?? 10_000, signal: controller.signal, ...(options.request === undefined ? {} : { request: options.request }) })
      .then((outcome) => {
        if (relaying === controller) relaying = null
        if (isSettled() || completed || controller.signal.aborted) return
        const problem = relayProblem(outcome)
        if (problem !== null) return update({ state: 'pending', message: problem })
        // 官方进程收下了：结果只由它的完成通知决定。迟迟不来就回到等待并如实说明（通知之后再来照样算数）。
        settleTimer = setTimeout(() => {
          settleTimer = null
          if (!isSettled() && !completed) update({ state: 'pending', message: '官方登录进程收下了这个地址，但还没有给出登录结果' })
        }, options.relaySettleMs ?? 15_000)
        settleTimer.unref?.()
      })
      // 转交本身不抛错；这里只防收尾时意外出错变成未处理的 rejection（那会让整个进程退出）。错误里可能带着路径，不记。
      .catch(() => {
        if (relaying === controller) relaying = null
        if (!isSettled() && !completed) update({ state: 'pending', message: '没能把回调交给官方登录进程' })
      })
    return { ok: true }
  }

  return {
    done,
    ...(options.method === 'browser' ? { relay } : {}),
    cancel() {
      if (isSettled() || cancelled) return
      cancelled = true
      // 正在转交的回调随之中止。
      relaying?.abort()
      relaying = null
      if (settleTimer !== null) { clearTimeout(settleTimer); settleTimer = null }
      const current = server
      if (current === null || loginId === null) return
      // 正常情况下取消会引来一条 completed(success:false) 通知，由它收尾；等不到就自己收。
      current.request('account/login/cancel', { loginId }).catch(() => {}).finally(() => setTimeout(() => finish({ ok: false, state: 'cancelled', message: '已取消' }), 500))
    },
  }
}

// ── 走管道的两家：claude auth login、agy acp --login ───────────────────────────

/**
 * 通用形状：官方命令在 stdout 上给出链接，然后等 stdin 上的一行代码。
 * @param {{
 *   command: string, args: string[], env: Record<string, string | undefined>, cwd?: string,
 *   urlPattern: RegExp,
 *   judge: (exit: { code: number | null, stdout: string, stderr: string }) => LoginResult,
 *   spawn?: typeof spawn,
 * }} options
 * @param {(patch: LoginPatch) => void} update
 * @returns {LoginDriver}
 */
function pipedLogin(options, update) {
  const { done, settle, isSettled } = settleOnce()
  let cancelled = false
  let submitted = false
  let announced = false
  let stdout = ''
  let stderr = ''
  let child
  try {
    child = (options.spawn ?? spawn)(options.command, options.args, { env: options.env, cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  } catch (/** @type {any} */ error) {
    settle({ ok: false, state: 'failed', message: String(error?.message ?? error) })
    return { done, cancel() {} }
  }
  child.stdin.on('error', () => { /* 进程已退出时写入会报错；结果由 exit 给出 */ })
  child.on('error', (/** @type {any} */ error) => settle({ ok: false, state: 'failed', message: error?.code === 'ENOENT' ? '没有找到官方 CLI：' + options.command : String(error?.message ?? error) }))

  const announce = () => {
    if (announced) return
    const found = options.urlPattern.exec(stdout)
    const url = found === null ? null : httpsUrl(found[0])
    if (url === null) return
    announced = true
    update({ state: 'pending', url, needsCode: true })
  }
  child.stdout.on('data', (/** @type {Buffer} */ chunk) => {
    const text = stripTerminal(String(chunk))
    stdout += text
    announce()
    // 贴回代码之后、进程还活着时又说了话：多半是在说代码不对，原样转给面板，让用户重贴。
    if (submitted && announced && lastLine(text) !== '') { submitted = false; update({ state: 'pending', message: lastLine(text) }) }
  })
  child.stderr.on('data', (/** @type {Buffer} */ chunk) => {
    const text = stripTerminal(String(chunk))
    stderr += text
    if (announced && lastLine(text) !== '') { submitted = false; update({ state: 'pending', message: lastLine(text) }) }
  })
  child.on('exit', (/** @type {number | null} */ code) => {
    if (cancelled) return settle({ ok: false, state: 'cancelled', message: '已取消' })
    settle(options.judge({ code, stdout, stderr }))
  })

  return {
    done,
    submit(code) {
      if (isSettled() || !announced) return
      submitted = true
      update({ state: 'verifying', message: null })
      child.stdin.write(code + '\n')
    },
    cancel() {
      if (isSettled()) return
      cancelled = true
      try { child.kill('SIGTERM') } catch { /* 已经退出 */ }
    },
  }
}

/**
 * Claude：`claude auth login`。链接在 stdout，授权页给出一段代码，贴回 stdin；
 * 成功时 stdout 有 `Login successful.` 且退出码 0，失败时 stderr 是 `Couldn't log in: <原因>`。
 * 凭据由 Claude Code 自己写进这个账号的目录。
 * @param {{ command: string, env: Record<string, string | undefined>, configDir: string | null, cwd?: string, spawn?: typeof spawn }} options
 * @param {(patch: LoginPatch) => void} update
 */
export function claudeAuthLogin(options, update) {
  return pipedLogin({
    command: options.command,
    args: ['auth', 'login', '--claudeai'],
    env: withoutBrowser(claudeChildEnv(options.env, options.configDir)),
    cwd: options.cwd,
    urlPattern: /https:\/\/(?:claude\.ai|claude\.com|platform\.claude\.com)\/[^\s"'<>]+/,
    spawn: options.spawn,
    judge: ({ code, stdout, stderr }) => {
      if (code === 0 && /Login successful/i.test(stdout)) return { ok: true }
      const reason = /Couldn't log in:\s*(.+)/.exec(stderr)
      return { ok: false, state: 'failed', message: reason !== null ? reason[1].trim() : (lastLine(stderr) || lastLine(stdout.replace(/Paste code here if prompted\s*>\s*$/, '')) || '登录没有完成') }
    },
  }, update)
}

/**
 * Antigravity：`agy acp --login`。链接在 stdout，贴回授权码或落地页的完整地址。
 * 每个账号一个 HOME（agy 的顶层命令只认缺省目录，换 HOME 才能让它的额度也读得到）。
 * 退出码 0 只说明流程走完了；是否真的登录上，由调用方随后读一次额度确认。
 * @param {{ command: string, env: Record<string, string | undefined>, home: string | null, spawn?: typeof spawn }} options
 * @param {(patch: LoginPatch) => void} update
 */
export function agyLogin(options, update) {
  return pipedLogin({
    command: options.command,
    args: ['acp', '--login'],
    env: withoutBrowser(agyEnv(options.env, options.home)),
    urlPattern: /https:\/\/accounts\.google\.com\/[^\s"'<>]+/,
    spawn: options.spawn,
    judge: ({ code, stdout, stderr }) => {
      if (code === 0) return { ok: true }
      const tail = lastLine(stdout.split('press Enter:').pop() ?? '') || lastLine(stderr)
      return { ok: false, state: 'failed', message: tail || '登录没有完成' }
    },
  }, update)
}

// ── 设备码式：kimi login ─────────────────────────────────────────────────────

/**
 * 通用形状：官方命令打出一个链接（码就在链接的 user_code 参数里），然后自己轮询；不需要往回写任何东西。
 * 码过期时有的工具会再打一组新的链接——每出现一个新链接就再通知一次。
 * @param {{
 *   command: string, args: string[], env: Record<string, string | undefined>, cwd?: string,
 *   urlPattern: RegExp, cancelSignal?: NodeJS.Signals,
 *   judge: (exit: { code: number | null, output: string }) => LoginResult,
 *   spawn?: typeof spawn,
 * }} options urlPattern 必须带 g 标志
 * @param {(patch: LoginPatch) => void} update
 * @returns {LoginDriver}
 */
function deviceLogin(options, update) {
  const { done, settle, isSettled } = settleOnce()
  let cancelled = false
  let output = ''
  /** @type {string | null} */
  let announced = null
  let child
  try {
    child = (options.spawn ?? spawn)(options.command, options.args, { env: options.env, cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  } catch (/** @type {any} */ error) {
    settle({ ok: false, state: 'failed', message: String(error?.message ?? error) })
    return { done, cancel() {} }
  }
  child.on('error', (/** @type {any} */ error) => settle({ ok: false, state: 'failed', message: error?.code === 'ENOENT' ? '没有找到官方 CLI：' + options.command : String(error?.message ?? error) }))
  const read = (/** @type {Buffer} */ chunk) => {
    output = (output + stripTerminal(String(chunk))).slice(-20000)
    const found = output.match(options.urlPattern)
    const url = found === null ? null : httpsUrl(found[found.length - 1])
    if (url === null || url === announced) return
    announced = url
    const code = new URL(url).searchParams.get('user_code')
    update({ state: 'pending', url, ...(code === null || code === '' ? {} : { userCode: code }), needsCode: false, message: null })
  }
  child.stdout.on('data', read)
  child.stderr.on('data', read)
  child.on('exit', (/** @type {number | null} */ code) => {
    if (cancelled) return settle({ ok: false, state: 'cancelled', message: '已取消' })
    settle(options.judge({ code, output }))
  })
  return {
    done,
    cancel() {
      if (isSettled()) return
      cancelled = true
      try { child.kill(options.cancelSignal ?? 'SIGTERM') } catch { /* 已经退出 */ }
      // 有的工具只在两次轮询之间才理会取消信号，可能拖上几十秒：几秒后还在就强制结束。
      setTimeout(() => { if (!isSettled()) { try { child.kill('SIGKILL') } catch { /* 已经退出 */ } } }, 3000).unref?.()
    },
  }
}

/** 从输出里找官方工具自己说的失败原因；找不到就用最后一行。 @param {string} output @param {RegExp} pattern */
const complaint = (output, pattern) => {
  const lines = output.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  const hit = lines.filter((line) => pattern.test(line)).pop()
  return (hit ?? lines.pop() ?? '登录没有完成').replace(/^Error:\s*/, '')
}

/**
 * Kimi：`kimi login`（官方 Kimi Code CLI 的设备码登录）。每个账号一个 KIMI_CODE_HOME。
 * 成功时它说 `Logged in to …` 并以 0 退出；失败是 `Login failed: …` / `Login cancelled…`，退出码 1。
 * @param {{ command: string, env: Record<string, string | undefined>, home: string | null, region?: 'mainland-cn' | 'global', spawn?: typeof spawn }} options
 * @param {(patch: LoginPatch) => void} update
 */
export function kimiLogin(options, update) {
  return deviceLogin({
    command: options.command,
    // 地区必须显式给：不给的话它按时区和语言去猜，在服务器上猜得不可靠。
    args: ['login', '--region', options.region ?? 'mainland-cn'],
    env: withoutBrowser(kimiEnv(options.env, options.home)),
    urlPattern: /https:\/\/(?:www\.)?kimi\.(?:com|ai)\/[^\s"'<>]+/g,
    cancelSignal: 'SIGINT',
    spawn: options.spawn,
    judge: ({ code, output }) => (code === 0 ? { ok: true } : { ok: false, state: 'failed', message: complaint(output, /^Login (failed|cancelled)/) }),
  }, update)
}

/**
 * kimi 子进程的环境。继承来的 KIMI_* 变量一律去掉（它们会改写登录地址、接口地址、甚至 token 文件的名字），
 * 只留缺省账号的 KIMI_CODE_HOME；非缺省账号用它自己的目录。不让它自己升级。
 * @param {Record<string, string | undefined>} base @param {string | null} home
 */
export function kimiEnv(base, home) {
  /** @type {Record<string, string | undefined>} */
  const env = {}
  for (const [key, value] of Object.entries(base)) if (!/^KIMI_/i.test(key)) env[key] = value
  const dir = home ?? base.KIMI_CODE_HOME
  return { ...env, KIMI_CODE_NO_AUTO_UPDATE: '1', ...(typeof dir === 'string' && dir !== '' ? { KIMI_CODE_HOME: dir } : {}) }
}

/** agy 子进程的环境：非缺省账号换一个 HOME（Windows 上是 USERPROFILE）。 @param {Record<string, string | undefined>} base @param {string | null} home */
export function agyEnv(base, home) {
  return home === null ? { ...base } : { ...base, HOME: home, USERPROFILE: home }
}

// ── Claude 的长期 token：claude setup-token（只有终端界面） ─────────────────────

const CLAUDE_TOKEN = /sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,}/

/**
 * `claude setup-token` 只在全屏终端界面里工作，所以要一个伪终端。链接显示在屏幕上；
 * 贴回代码是往终端里敲键；成功后它把 token 打在屏幕上——从屏幕上取下来作为 secret 返回。
 * 这种 token 只有推理权限，读不了套餐额度。
 * @param {{
 *   spawnTerminal: (spec: { argv: string[], cwd: string, env: Record<string, string>, rows: number, cols: number, terminalType: string, graceMs: number }) => Promise<{ output: NodeJS.ReadableStream, write: (data: string) => unknown, terminate: () => unknown, done?: Promise<unknown> }>,
 *   command: string, env: Record<string, string | undefined>, configDir: string, cwd: string,
 *   submitTimeoutMs?: number,
 * }} options
 * @param {(patch: LoginPatch) => void} update
 * @returns {LoginDriver}
 */
export function claudeTokenLogin(options, update) {
  const { done, settle, isSettled } = settleOnce()
  let cancelled = false
  let announced = false
  let submitted = false
  let screen = ''
  let afterSubmit = ''
  /** @type {{ write: (data: string) => unknown, terminate: () => unknown } | null} */
  let terminal = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let waiting = null
  const finish = (/** @type {LoginResult} */ result) => {
    if (waiting !== null) clearTimeout(waiting)
    // 屏幕内容里可能有 token：结束就丢掉。
    screen = ''
    afterSubmit = ''
    settle(result)
    try { terminal?.terminate() } catch { /* 已经退出 */ }
  }

  const env = /** @type {Record<string, string>} */ (withoutBrowser(claudeChildEnv(options.env, options.configDir)))
  // 宿主的子进程服务会把父进程环境并进来：把会干扰的变量显式置空。
  for (const key of Object.keys(options.env)) if (/^(CLAUDE|ANTHROPIC)/i.test(key) && !(key in env)) env[key] = ''

  options.spawnTerminal({ argv: [options.command, 'setup-token'], cwd: options.cwd, env, rows: 50, cols: 400, terminalType: 'xterm-256color', graceMs: 2000 }).then((handle) => {
    terminal = handle
    if (cancelled || isSettled()) return finish({ ok: false, state: 'cancelled', message: '已取消' })
    handle.output.on('data', (/** @type {Buffer | string} */ chunk) => {
      if (isSettled()) return
      const raw = String(chunk)
      // 完整链接在超链接序列里最可靠；没有就从清理后的文字里找。
      const linked = /\x1b\]8;;(https:\/\/[^\x07\x1b]+)(?:\x07|\x1b\\)/.exec(raw)
      const text = stripTerminal(raw)
      screen = (screen + text).slice(-20000)
      if (!announced) {
        const url = httpsUrl(linked?.[1]) ?? httpsUrl(/https:\/\/(?:claude\.ai|claude\.com|platform\.claude\.com)\/[^\s"'<>]+/.exec(screen)?.[0])
        if (url !== null) { announced = true; update({ state: 'pending', url, needsCode: true }) }
      }
      if (!submitted) return
      afterSubmit = (afterSubmit + text).slice(-20000)
      const token = CLAUDE_TOKEN.exec(afterSubmit.replace(/\s+/g, ' '))
      if (token !== null) return finish({ ok: true, secret: token[0] })
      const complaint = /(?:Couldn't log in:|Invalid|invalid|expired|Error:)\s*[^\n]*/.exec(afterSubmit)
      if (complaint !== null) { submitted = false; afterSubmit = ''; if (waiting !== null) clearTimeout(waiting); update({ state: 'pending', message: complaint[0].trim() }) }
    })
    const ended = () => { if (!isSettled()) finish({ ok: false, state: cancelled ? 'cancelled' : 'failed', message: cancelled ? '已取消' : 'claude setup-token 提前退出' }) }
    handle.output.on('end', ended)
    handle.output.on('close', ended)
    // 宿主的终端句柄带一个「进程结束」的 promise；有就用它，没有就只看输出流的结束。
    if (handle.done !== undefined && handle.done !== null && typeof (/** @type {any} */ (handle.done)).then === 'function') /** @type {Promise<unknown>} */ (handle.done).then(ended, ended)
  }).catch((/** @type {any} */ error) => finish({ ok: false, state: 'failed', message: String(error?.message ?? error) }))

  return {
    done,
    submit(code) {
      if (isSettled() || !announced || terminal === null) return
      submitted = true
      afterSubmit = ''
      update({ state: 'verifying', message: null })
      terminal.write(code + '\r')
      waiting = setTimeout(() => finish({ ok: false, state: 'failed', message: 'claude setup-token 没有在限定时间内给出 token' }), options.submitTimeoutMs ?? 90000)
    },
    cancel() {
      if (isSettled()) return
      cancelled = true
      finish({ ok: false, state: 'cancelled', message: '已取消' })
    },
  }
}
