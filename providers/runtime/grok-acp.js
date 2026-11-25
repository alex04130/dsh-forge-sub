// providers/runtime/grok-acp：经 xAI 官方 Grok Build CLI 的 ACP 服务（`grok agent stdio`）读一个账号的身份、套餐与用量。
//
// stdio 上的 JSON-RPC 2.0，逐行一条。xAI 自己的扩展方法在线上带下划线前缀：
//   _x.ai/auth/info      身份
//   _x.ai/billing        套餐与用量（由 CLI 自己去问 xAI）
//   _x.ai/models/list    模型目录
// 这里从不调 _x.ai/auth/getBearerToken（它会把 token 交出来），不读、不传账号的 token。
// 依据：官方仓库 xai-org/grok-build 的源码（1.0.45）与对 1.0.92 发行版的实测，见 docs/reference/login-flows.md。
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const CLIENT_INFO = Object.freeze({ name: 'forge-subscription', title: 'dsh-forge subscription', version: '0.1.0' })

/** @param {string} code @param {string} message */
const fail = (code, message) => Object.assign(new Error(message), { code })

/**
 * 起一个 `grok agent stdio`，完成握手，把 request 函数交给 fn；fn 结束后关掉进程。
 * @template T
 * @param {{ command: string, env: Record<string, string | undefined>, timeoutMs: number, spawn?: typeof spawn }} options
 * @param {(request: (method: string, params?: unknown) => Promise<any>) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withGrokAgent(options, fn) {
  const child = (options.spawn ?? spawn)(options.command, ['agent', 'stdio'], { env: options.env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>} */
  const pending = new Map()
  let seq = 0
  /** @type {Error | null} */
  let dead = null
  const die = (/** @type {Error} */ error) => {
    if (dead !== null) return
    dead = error
    for (const waiter of pending.values()) waiter.reject(dead)
    pending.clear()
  }
  child.on('error', (/** @type {any} */ error) => die(fail('QUOTA_UPSTREAM_UNREACHABLE', error?.code === 'ENOENT' ? '没有找到官方 CLI：' + options.command : '启动 grok 失败')))
  child.on('exit', () => die(fail('QUOTA_UPSTREAM_ERROR', 'grok 的 ACP 服务提前退出')))
  child.stdin.on('error', () => { /* 进程已退出时写入会报错；原因由 exit 给出 */ })
  createInterface({ input: child.stdout }).on('line', (line) => {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (message?.id === undefined || message?.id === null) return
    // 服务端发来的请求（权限询问等）：这里只做只读查询，一律答「不支持」。
    if (typeof message.method === 'string') {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'not supported by this client' } }) + '\n')
      return
    }
    const waiter = pending.get(message.id)
    if (waiter === undefined) return
    pending.delete(message.id)
    if (message.error !== undefined && message.error !== null) {
      const text = String(message.error.message ?? '请求失败')
      // -32000 是它的「需要登录」。
      waiter.reject(fail(message.error.code === -32000 || /auth|sign in|login|expired/i.test(text) ? 'QUOTA_AUTH_REQUIRED' : 'QUOTA_UPSTREAM_ERROR', text))
    } else waiter.resolve(message.result)
  })
  const request = (/** @type {string} */ method, /** @type {unknown} */ params) => new Promise((resolve, reject) => {
    if (dead !== null) return reject(dead)
    const id = ++seq
    const timer = setTimeout(() => { pending.delete(id); reject(fail('QUOTA_UPSTREAM_UNREACHABLE', 'grok 没有在限定时间内回应 ' + method)) }, options.timeoutMs)
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value) },
      reject: (error) => { clearTimeout(timer); reject(error) },
    })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} }) + '\n')
  })
  try {
    await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: CLIENT_INFO })
    return await fn(request)
  } finally {
    child.removeAllListeners('exit')
    try { child.stdin.end() } catch { /* 已经关了 */ }
    try { child.kill() } catch { /* 已经退出 */ }
  }
}

/** @param {unknown} value */
const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null)
/** 金额字段形如 { val: 分 }。 @param {any} field */
const cents = (field) => finite(typeof field === 'object' && field !== null ? Number(field.val) : field)

const PERIOD_KINDS = Object.freeze({ USAGE_PERIOD_TYPE_WEEKLY: 'weekly', USAGE_PERIOD_TYPE_MONTHLY: 'monthly', USAGE_PERIOD_TYPE_DAILY: 'rolling' })

/**
 * _x.ai/billing 的结果 → 额度窗口、余额与套餐。金额单位是美分。
 * { config:{ creditUsagePercent, currentPeriod:{ type, start, end }, monthlyLimit{val}, used{val}, onDemandCap{val}, prepaidBalance{val}, … }, subscription_tier }
 * @param {any} result
 * @returns {{ windows: Array<{ kind: string, scope?: string, usedPercent: number, resetsAt: unknown, status: null }>, balances?: Record<string, { total: number }>, plan?: string }}
 */
export function parseGrokBilling(result) {
  const config = result?.config ?? result?.result?.config
  if (config === null || typeof config !== 'object') throw fail('QUOTA_UPSTREAM_ERROR', 'grok 的套餐响应不是预期的结构')
  const windows = []
  const period = config.currentPeriod ?? {}
  const percent = finite(config.creditUsagePercent)
  if (percent !== null) {
    const kind = PERIOD_KINDS[period.type]
    windows.push({ ...(kind === undefined ? { kind: 'unknown', scope: String(period.type ?? 'period') } : { kind }), usedPercent: Math.max(0, percent), resetsAt: period.end ?? null, status: null })
  }
  // 有月上限时另给一条「本月」：已用 / 上限。
  const limit = cents(config.monthlyLimit)
  const used = cents(config.used)
  if (limit !== null && limit > 0 && used !== null && PERIOD_KINDS[period.type] !== 'monthly') {
    windows.push({ kind: 'monthly', usedPercent: Math.max(0, Math.round((used / limit) * 1000) / 10), resetsAt: config.billingPeriodEnd ?? null, status: null })
  }
  const prepaid = cents(config.prepaidBalance)
  const balances = prepaid !== null ? { USD: { total: prepaid / 100 } } : undefined
  const tier = result?.subscription_tier ?? result?.subscriptionTier
  if (windows.length === 0 && balances === undefined) throw fail('QUOTA_UPSTREAM_ERROR', 'grok 的套餐响应里没有可识别的用量')
  return { windows, ...(balances === undefined ? {} : { balances }), ...(typeof tier === 'string' && tier !== '' ? { plan: tier } : {}) }
}

/**
 * _x.ai/auth/info 的结果 → 账号信息。
 * @param {any} result
 * @returns {{ email?: string }}
 */
export function parseGrokIdentity(result) {
  const email = [result?.email, result?.user?.email, result?.identity?.email].find((value) => typeof value === 'string' && value.includes('@'))
  return email === undefined ? {} : { email }
}

/**
 * _x.ai/models/list 的结果 → 模型目录。
 * @param {any} result
 * @returns {Array<{ id: string, label: string }>}
 */
export function parseGrokModels(result) {
  const list = result?.result?.availableModels ?? result?.availableModels
  if (!Array.isArray(list)) throw fail('QUOTA_UPSTREAM_ERROR', 'grok 的模型列表不是预期的结构')
  const models = []
  for (const item of list) {
    const id = typeof item === 'string' ? item : [item?.modelId, item?.id, item?.name].find((value) => typeof value === 'string' && value !== '')
    if (typeof id !== 'string' || id === '') continue
    models.push({ id, label: typeof item?.name === 'string' && item.name !== '' ? item.name : id })
  }
  return models
}
