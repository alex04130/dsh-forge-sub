// providers/runtime/kimi-kap：经官方 Kimi Code CLI 自带的本地接口读一个 OAuth 账号的套餐与额度。
//
// `kimi web --json --port <端口>` 起它自己的本机服务（只绑 127.0.0.1），在 stdout 上打一行 JSON：
// { origin, token, … }。token 是这个本机服务临时生成的访问口令，不是 Kimi 的账号凭据；只在内存里用一下。
// 之后的读取都发给这个本机服务（/api/v1/oauth/usage、/oauth/userinfo、/models），由 CLI 自己去问 Kimi——
// 这里不读、不传账号的 token，也不直接碰 Kimi 的后端。
// 依据：官方仓库 MoonshotAI/kimi-code（2.8.0）的源码与实测，见 docs/reference/login-flows.md。
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'

/** @param {string} code @param {string} message */
const fail = (code, message) => Object.assign(new Error(message), { code })

/** 找一个此刻空着的本机端口。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

/**
 * 起一个 kimi 的本机服务，把「调它的接口」的函数交给 fn；fn 结束（无论成败）后关掉它。
 * @template T
 * @param {{ command: string, env: Record<string, string | undefined>, timeoutMs: number, spawn?: typeof spawn, fetch?: typeof globalThis.fetch }} options
 * @param {(call: (method: string, path: string, body?: unknown) => Promise<any>) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withKimiServer(options, fn) {
  const port = await freePort()
  const child = (options.spawn ?? spawn)(options.command, ['web', '--json', '--port', String(port)], { env: options.env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  const doFetch = options.fetch ?? globalThis.fetch
  try {
    const boot = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(fail('QUOTA_UPSTREAM_UNREACHABLE', 'kimi 的本机服务没有在限定时间内起来')), options.timeoutMs)
      child.on('error', (/** @type {any} */ error) => { clearTimeout(timer); reject(fail('QUOTA_UPSTREAM_UNREACHABLE', error?.code === 'ENOENT' ? '没有找到官方 CLI：' + options.command : '启动 kimi 失败')) })
      child.on('exit', () => { clearTimeout(timer); reject(fail('QUOTA_UPSTREAM_ERROR', 'kimi 的本机服务提前退出')) })
      createInterface({ input: child.stdout }).on('line', (line) => {
        try {
          const info = JSON.parse(line)
          if (typeof info?.origin === 'string' && typeof info?.token === 'string') { clearTimeout(timer); resolve(info) }
        } catch { /* 不是启动信息那一行 */ }
      })
    })
    // 只和它声明的本机地址说话。
    const origin = new URL(boot.origin)
    if (origin.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)) throw fail('QUOTA_UPSTREAM_ERROR', 'kimi 的本机服务给出了一个不是本机的地址')
    const call = async (/** @type {string} */ method, /** @type {string} */ path, /** @type {unknown} */ body) => {
      const response = await doFetch(origin.origin + '/api/v1' + path, {
        method,
        headers: { authorization: 'Bearer ' + boot.token, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(options.timeoutMs),
      })
      const payload = await response.json().catch(() => null)
      if (payload === null || typeof payload !== 'object') throw fail('QUOTA_UPSTREAM_ERROR', 'kimi 的本机服务返回的不是 JSON（HTTP ' + response.status + '）')
      if (payload.code !== 0) throw fail('QUOTA_UPSTREAM_ERROR', 'kimi：' + String(payload.msg ?? '请求失败'))
      return payload.data
    }
    return await fn(call)
  } finally {
    child.removeAllListeners('exit')
    // 先请它自己收尾（SIGINT 是它的正常退出方式）；几秒后还在就强制结束。
    let gone = false
    child.once('exit', () => { gone = true })
    try { child.kill('SIGINT') } catch { /* 已经退出 */ }
    setTimeout(() => { if (!gone) { try { child.kill('SIGKILL') } catch { /* 已经退出 */ } } }, 5000).unref()
  }
}

/** @param {unknown} value */
const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null)

/**
 * /oauth/usage 的 data → 额度窗口。
 * { kind:'ok', quota:{ usages:{ limit5h?, limit7d?, monthTotal?, monthCode?: { usedRatio, resetAt? } }, extraUsage } }
 * 或 { kind:'error', message, status? }。usedRatio 是 0–1。
 * @param {any} data
 * @returns {{ windows: Array<{ kind: string, scope?: string, usedPercent: number, resetsAt: unknown, status: null }>, balances?: Record<string, { total: number }> }}
 */
export function parseKimiManagedUsage(data) {
  if (data?.kind === 'error') {
    const message = typeof data.message === 'string' && data.message !== '' ? data.message : 'kimi 没有给出用量'
    // 它自己的话：「No token … Run /login」「… re-login required」。
    throw fail(/no token|re-?login|\/login|unauthori[sz]ed|login required/i.test(message) ? 'QUOTA_AUTH_REQUIRED' : 'QUOTA_UPSTREAM_ERROR', message)
  }
  const usages = data?.quota?.usages
  if (data?.kind !== 'ok' || usages === null || typeof usages !== 'object') throw fail('QUOTA_UPSTREAM_ERROR', 'kimi 的用量响应不是预期的结构')
  const windows = []
  for (const [field, shape] of /** @type {Array<[string, { kind: string, scope?: string }]>} */ ([['limit5h', { kind: '5h' }], ['limit7d', { kind: 'weekly' }], ['monthTotal', { kind: 'monthly' }], ['monthCode', { kind: 'monthly', scope: 'code' }]])) {
    const ratio = finite(usages[field]?.usedRatio)
    if (ratio === null) continue
    windows.push({ ...shape, usedPercent: Math.max(0, Math.round(ratio * 1000) / 10), resetsAt: usages[field].resetAt ?? null, status: null })
  }
  const extra = data.quota.extraUsage
  const cents = finite(extra?.balanceCents)
  const currency = typeof extra?.currency === 'string' ? extra.currency.toUpperCase() : ''
  const balances = cents !== null && (currency === 'CNY' || currency === 'USD') ? { [currency]: { total: cents / 100 } } : undefined
  if (windows.length === 0 && balances === undefined) throw fail('QUOTA_UPSTREAM_ERROR', 'kimi 的用量响应里没有可识别的窗口')
  return { windows, ...(balances === undefined ? {} : { balances }) }
}

/**
 * /oauth/userinfo 的 data → 账号信息。这个接口还会带手机号等个人资料：只取套餐名、邮箱与昵称，别的不碰。
 * 读不出就是空对象。
 * @param {any} data
 * @returns {{ plan?: string, email?: string, nickname?: string }}
 */
export function parseKimiUserinfo(data) {
  const info = data?.kind === 'ok' && data.userinfo !== undefined ? data.userinfo : (data?.user ?? data)
  const plan = [info?.userLevelName, info?.userLevel, info?.goodsVersion].find((value) => typeof value === 'string' && value !== '')
  const nickname = typeof info?.nickname === 'string' && info.nickname !== '' ? info.nickname : undefined
  const email = typeof info?.email === 'string' && /^[^@\s]+@[^@\s]+$/.test(info.email) ? info.email : undefined
  return { ...(plan === undefined ? {} : { plan: String(plan) }), ...(email === undefined ? {} : { email }), ...(nickname === undefined ? {} : { nickname }) }
}

/**
 * /models 的 data → 模型目录。
 * @param {any} data
 * @returns {Array<{ id: string, label: string }>}
 */
export function parseKimiModels(data) {
  const items = Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : null)
  if (items === null) throw fail('QUOTA_UPSTREAM_ERROR', 'kimi 的模型列表不是预期的结构')
  const models = []
  for (const item of items) {
    const id = [item?.id, item?.alias, item?.name, item?.model].find((value) => typeof value === 'string' && value !== '')
    if (id === undefined) continue
    models.push({ id, label: typeof item.displayName === 'string' && item.displayName !== '' ? item.displayName : (typeof item.name === 'string' && item.name !== '' ? item.name : id) })
  }
  return models
}
