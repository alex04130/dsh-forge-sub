// providers/runtime/codex-appserver：和官方 `codex app-server` 说话的最小客户端，以及它的只读响应的解析。
//
// 协议出处：`codex app-server generate-json-schema`（0.172.0 实测）。stdio 上逐行一条 JSON，
// 请求 { id, method, params? }（没有 jsonrpc 字段），initialize 之后要发一条 initialized 通知。
// 读数只用只读方法：account/read、account/rateLimits/read、model/list——不发起对话回合，不消耗额度。
// 登录用它自己的 account/login/start（设备码或浏览器）与 account/login/cancel：登录在 OpenAI 自己的流程里完成。
// 登录状态由 codex 自己从 CODEX_HOME 里取；这里不读、不传任何 token，initialize 时如实报出自己的名字。
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const CLIENT_INFO = Object.freeze({ name: 'forge-subscription', title: 'dsh-forge subscription', version: '0.1.0' })

/** @param {string} code @param {string} message */
const fail = (code, message) => Object.assign(new Error(message), { code })

/**
 * 起一个长驻的 app-server 并完成握手。调用方负责 close()。
 * 登录要用它：登录发起后进程必须一直活着，直到它发来 account/login/completed 通知。
 * @param {{
 *   command: string,
 *   env?: Record<string, string | undefined>,
 *   timeoutMs: number,
 *   onNotification?: (method: string, params: any) => void,
 *   onExit?: () => void,
 *   spawn?: typeof spawn,
 * }} options timeoutMs：单个请求的等待上限
 * @returns {Promise<{ request: (method: string, params?: unknown) => Promise<any>, close: () => void }>}
 */
export async function openCodexAppServer(options) {
  const child = (options.spawn ?? spawn)(options.command, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], env: options.env ?? process.env, windowsHide: true })
  /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>} */
  const pending = new Map()
  let seq = 0
  /** @type {Error | null} */
  let dead = null
  let closed = false

  const die = (error) => {
    if (dead !== null) return
    dead = error
    for (const waiter of pending.values()) waiter.reject(dead)
    pending.clear()
    if (!closed) { try { options.onExit?.() } catch { /* 回调出错不影响清理 */ } }
  }
  child.on('error', (error) => die(fail('QUOTA_UPSTREAM_UNREACHABLE', /** @type {any} */ (error).code === 'ENOENT' ? '没有找到官方 CLI：' + options.command : '启动 codex app-server 失败')))
  child.on('exit', () => die(fail('QUOTA_UPSTREAM_ERROR', 'codex app-server 提前退出')))
  child.stdin.on('error', () => { /* 进程已退出时写入会报错；原因由 exit 事件给出 */ })

  createInterface({ input: child.stdout }).on('line', (line) => {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (message?.id === undefined) {
      // 通知：没有 id，有 method。
      if (typeof message?.method === 'string' && !closed) { try { options.onNotification?.(message.method, message.params) } catch { /* 回调出错不影响读取 */ } }
      return
    }
    const waiter = pending.get(message.id)
    if (waiter === undefined) return
    pending.delete(message.id)
    if (message.error !== undefined) waiter.reject(fail('QUOTA_UPSTREAM_ERROR', 'codex app-server：' + String(message.error?.message ?? '请求失败')))
    else waiter.resolve(message.result)
  })

  /** @param {string} method @param {unknown} [params] */
  const request = (method, params) => new Promise((resolve, reject) => {
    if (dead !== null) return reject(dead)
    const id = ++seq
    const timer = setTimeout(() => { pending.delete(id); reject(fail('QUOTA_UPSTREAM_UNREACHABLE', 'codex app-server 没有在限定时间内回应 ' + method)) }, options.timeoutMs)
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value) },
      reject: (error) => { clearTimeout(timer); reject(error) },
    })
    child.stdin.write(JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) }) + '\n')
  })

  const close = () => {
    if (closed) return
    closed = true
    child.removeAllListeners('exit')
    try { child.stdin.end() } catch { /* 已经关了 */ }
    try { child.kill() } catch { /* 已经退出 */ }
    die(fail('QUOTA_UPSTREAM_ERROR', 'codex app-server 已关闭'))
  }

  try {
    await request('initialize', { clientInfo: CLIENT_INFO })
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n')
  } catch (error) {
    close()
    throw error
  }
  return { request, close }
}

/**
 * 起一个 app-server，完成握手，把 request 函数交给 fn；fn 结束（无论成败）后关掉进程。
 * @template T
 * @param {{ command: string, env?: Record<string, string | undefined>, timeoutMs: number }} options
 * @param {(request: (method: string, params?: unknown) => Promise<any>) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withCodexAppServer(options, fn) {
  const server = await openCodexAppServer(options)
  try {
    return await fn(server.request)
  } finally {
    server.close()
  }
}

/**
 * account/read 的结果 → 账号信息。没登录时抛 QUOTA_AUTH_REQUIRED。
 * @param {any} result
 * @returns {{ email?: string, plan?: string }}
 */
export function parseCodexAccount(result) {
  const account = result?.account
  if (account === null || account === undefined) throw fail('QUOTA_AUTH_REQUIRED', 'codex 尚未登录')
  return {
    ...(typeof account.email === 'string' && account.email !== '' ? { email: account.email } : {}),
    ...(typeof account.planType === 'string' && account.planType !== '' && account.planType !== 'unknown' ? { plan: account.planType } : {}),
  }
}

/** 窗口时长（分钟）→ 契约里的 kind。认不出的时长归为 rolling，原时长进 scope。 @param {unknown} minutes */
function kindOf(minutes) {
  if (minutes === 300) return { kind: '5h' }
  if (minutes === 7 * 24 * 60) return { kind: 'weekly' }
  if (minutes === 30 * 24 * 60 || minutes === 31 * 24 * 60) return { kind: 'monthly' }
  return typeof minutes === 'number' && Number.isFinite(minutes) ? { kind: 'rolling', scope: minutes + ' 分钟' } : { kind: 'unknown' }
}

/**
 * account/rateLimits/read 的结果 → 额度窗口。
 * rateLimits.primary / secondary 各是一个窗口：{ usedPercent, resetsAt（epoch 秒）, windowDurationMins }。
 * @param {any} result
 * @returns {{ windows: Array<{ kind: string, scope?: string, usedPercent: number, resetsAt: number | null, status: string | null }>, plan?: string, resetCredits?: number }}
 */
export function parseCodexRateLimits(result) {
  const snapshot = result?.rateLimits
  if (snapshot === null || typeof snapshot !== 'object') throw fail('QUOTA_UPSTREAM_ERROR', 'codex 的额度响应不是预期的结构')
  const windows = []
  for (const window of [snapshot.primary, snapshot.secondary]) {
    if (window === null || typeof window !== 'object' || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) continue
    windows.push({
      ...kindOf(window.windowDurationMins),
      usedPercent: Math.max(0, window.usedPercent),
      resetsAt: typeof window.resetsAt === 'number' && window.resetsAt > 0 ? window.resetsAt : null,
      // 上游明确说「已到上限」时把它带出来；否则不替它下结论。
      status: typeof snapshot.rateLimitReachedType === 'string' && window.usedPercent >= 100 ? 'rejected' : null,
    })
  }
  if (windows.length === 0) throw fail('QUOTA_UPSTREAM_ERROR', 'codex 的额度响应里没有可识别的窗口')
  const resetCredits = result?.rateLimitResetCredits?.availableCount
  return {
    windows,
    ...(typeof snapshot.planType === 'string' && snapshot.planType !== 'unknown' ? { plan: snapshot.planType } : {}),
    ...(typeof resetCredits === 'number' && Number.isFinite(resetCredits) ? { resetCredits } : {}),
  }
}

/**
 * model/list 的结果 → 模型目录（跳过上游标记为隐藏的）。
 * @param {any} result
 * @returns {Array<{ id: string, label: string }>}
 */
export function parseCodexModels(result) {
  const data = Array.isArray(result?.data) ? result.data : null
  if (data === null) throw fail('QUOTA_UPSTREAM_ERROR', 'codex 的模型列表响应不是预期的结构')
  const models = []
  for (const model of data) {
    const id = typeof model?.id === 'string' && model.id !== '' ? model.id : (typeof model?.model === 'string' ? model.model : '')
    if (id === '' || model.hidden === true) continue
    models.push({ id, label: typeof model.displayName === 'string' && model.displayName !== '' ? model.displayName : id })
  }
  return models
}
