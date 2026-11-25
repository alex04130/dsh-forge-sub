// providers/runtime/login：调起各家官方工具自己的登录流程，并在它与面板之间转手三样东西——
// 官方工具给出的链接与设备码（转给面板），以及用户贴回的代码（转给官方工具）。
//
// 登录本身在厂商的流程里完成：这里不实现 OAuth、不换取或刷新 token、不读厂商的凭据文件。
// 唯一会经手的秘密是 `claude setup-token` 打在终端上的长期 token（官方设计就是让用户自己抄走），
// 它只作为返回值交给调用方存进 DSH 凭据库，不写日志、不进状态文件、不发给浏览器。
//
// 0.172.0 / 2.1.332 / 1.5.17 的实测与源码依据见 docs/reference/login-flows.md。
// 成功路径（贴回代码之后的输出）在那份记录里只有源码依据，没有实测：这里对成功的判断都另有一次
// 「向官方工具再确认」做兜底，由调用方完成（重新读账号 / 读额度）。
import { spawn } from 'node:child_process'
import { parseCodexAccount } from './codex-appserver.js'
import { claudeChildEnv } from './claude-sdk.js'

/**
 * @typedef {{ state?: 'pending' | 'verifying', url?: string, userCode?: string, needsCode?: boolean, message?: string | null }} LoginPatch
 * @typedef {{ ok: true, account?: { email?: string, plan?: string }, secret?: string }
 *   | { ok: false, state: 'failed' | 'cancelled', message: string }} LoginResult
 * @typedef {{ submit?: (code: string) => void, cancel: () => void, done: Promise<LoginResult> }} LoginDriver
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

// ── ChatGPT：codex app-server 的 account/login/* ──────────────────────────────

/**
 * 设备码（chatgptDeviceCode）或浏览器（chatgpt）登录。进程在登录期间一直活着，等它的完成通知。
 * 浏览器方式的回调落在运行 codex 的这台机器的 127.0.0.1 上：浏览器不在这台机器上时走不通。
 * @param {{
 *   method: 'device' | 'browser',
 *   open: (onNotification: (method: string, params: any) => void, onExit: () => void) => Promise<{ request: (method: string, params?: unknown) => Promise<any>, close: () => void }>,
 * }} options open：起一个已握手的 app-server（由调用方带上这个账号的 CODEX_HOME）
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
  const finish = (/** @type {LoginResult} */ result) => { settle(result); try { server?.close() } catch { /* 已经关了 */ } }

  const onNotification = (/** @type {string} */ method, /** @type {any} */ params) => {
    if (method !== 'account/login/completed' || isSettled()) return
    // 别的登录（比如被顶替的旧一次）的通知不算我们的。
    if (loginId === null || params?.loginId !== loginId) return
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
      update({ state: 'pending', url, ...(typeof started.userCode === 'string' && started.userCode !== '' ? { userCode: started.userCode } : {}), needsCode: false })
    } catch (/** @type {any} */ error) {
      finish({ ok: false, state: 'failed', message: String(error?.message ?? error) })
    }
  })()

  return {
    done,
    cancel() {
      if (isSettled() || cancelled) return
      cancelled = true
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

// ── 设备码式的两家：kimi login、grok login --device-auth ───────────────────────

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

/**
 * Grok：`grok login --device-auth`（xAI 官方 Grok Build CLI）。每个账号一个 GROK_HOME。
 * 成功时 stderr 有 `✓ Signed in…` 且退出码 0；失败是 `Error: …`，退出码 1。
 * @param {{ command: string, env: Record<string, string | undefined>, home: string | null, spawn?: typeof spawn }} options
 * @param {(patch: LoginPatch) => void} update
 */
export function grokLogin(options, update) {
  return deviceLogin({
    command: options.command,
    args: ['login', '--device-auth'],
    env: grokEnv(options.env, options.home),
    urlPattern: /https:\/\/(?:accounts|auth)\.x\.ai\/[^\s"'<>]+/g,
    spawn: options.spawn,
    judge: ({ code, output }) => (code === 0 ? { ok: true } : { ok: false, state: 'failed', message: complaint(output, /^Error:/) }),
  }, update)
}

/**
 * grok 子进程的环境。继承来的 GROK_* 与 xAI 的 key 变量一律去掉（它们会改写登录方式、凭据位置，或让它改用 API key），
 * 只留缺省账号的 GROK_HOME；非缺省账号用它自己的目录。不让它自己升级。
 * 它开浏览器用的库先看 BROWSER：给一个什么都不做的命令，免得它在运行 DSH 的机器上弹浏览器（面板会在用户那边开）。
 * @param {Record<string, string | undefined>} base @param {string | null} home
 */
export function grokEnv(base, home) {
  /** @type {Record<string, string | undefined>} */
  const env = {}
  for (const [key, value] of Object.entries(withoutBrowser(base))) if (!/^(GROK_|XAI_API_KEY$)/i.test(key)) env[key] = value
  const dir = home ?? base.GROK_HOME
  return { ...env, BROWSER: 'true', GROK_DISABLE_AUTOUPDATER: '1', ...(typeof dir === 'string' && dir !== '' ? { GROK_HOME: dir } : {}) }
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
