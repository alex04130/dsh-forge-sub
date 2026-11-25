// host/routes：面板用的 HTTP 路由。挂在宿主 connection 的共享通道上，实际地址是 /api/subscription/*。
//
// 为什么在 /api 下而不是根路径：宿主只在 /api 下提供「仅 owner 可访问、请求体有上限、随插件卸载自动清理」的路由；
// 根路径的路由要自己判 owner、自己限 body，卸载时也不会自动清理。
// 外部脚本不走这里：forge 的 subscription.* 走进程内服务 ctx.forgeSubscription。
//
// 响应约定：GET 回资源本身；POST 回 { ok: true, ... }；失败回 { ok: false, error: { code, message, details? } } 加对应状态码。
// handler 里的异常必须自己收敛成响应——抛到外层会变成一个没有正文的 400。
import { ACCOUNT_ACTIONS } from './service.js'
import { toErrorResponse } from '../core/errors.js'

export const BASE = '/api/subscription'
const MAX_BODY_BYTES = 64 * 1024

/** @param {number} status @param {unknown} payload */
const json = (status, payload) => Response.json(payload, { status, headers: { 'cache-control': 'no-store' } })
/** @param {number} status @param {string} code @param {string} message */
const fail = (status, code, message) => json(status, { ok: false, error: { code, message } })

/**
 * @param {Request} request
 * @returns {Promise<{ value: Record<string, unknown> } | { error: Response }>}
 */
async function readBody(request) {
  const type = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
  if (type !== 'application/json') return { error: fail(415, 'BAD_REQUEST', '请求体必须是 application/json') }
  const text = await request.text()
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) return { error: fail(413, 'BAD_REQUEST', '请求体过大') }
  if (text.trim() === '') return { value: {} }
  try {
    const value = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return { error: fail(400, 'BAD_REQUEST', '请求体必须是 JSON 对象') }
    return { value }
  } catch {
    return { error: fail(400, 'BAD_REQUEST', '请求体不是合法的 JSON') }
  }
}

/**
 * 路由表：纯数据，方便测试与文档对照。
 * @param {ReturnType<typeof import('./service.js').createService>['api']} api
 * @returns {Array<{ path: string, method: 'GET' | 'POST', handle: (body: Record<string, unknown>) => unknown }>}
 */
export function routeTable(api) {
  return [
    { path: '/describe', method: 'GET', handle: () => api.describe() },
    { path: '/inventory', method: 'GET', handle: () => api.inventory() },
    { path: '/refresh', method: 'POST', handle: (body) => api.refresh(body) },
    ...ACCOUNT_ACTIONS.map((action) => ({ path: '/accounts/' + action, method: /** @type {const} */ ('POST'), handle: (body) => api.accountAction(action, body) })),
    // 以下三条是契约之外的扩展：按供应商开关自动切换、清除冷却、读写 limits 与 allowlist。
    { path: '/providers/auto-switch', method: 'POST', handle: (body) => api.setAutoSwitch(body) },
    { path: '/cooldown/clear', method: 'POST', handle: (body) => api.clearCooldown(body) },
    { path: '/models/policy', method: 'POST', handle: (body) => api.setPolicy(body) },
    { path: '/models', method: 'GET', handle: () => api.models() },
    { path: '/models/enable', method: 'POST', handle: (body) => api.setModel(body, true) },
    { path: '/models/disable', method: 'POST', handle: (body) => api.setModel(body, false) },
  ]
}

/**
 * 把一条路由包成 Fetch 风格的处理函数（Request → Response）。
 * @param {{ method: 'GET' | 'POST', handle: (body: Record<string, unknown>) => unknown }} route
 * @param {{ warn: (...args: unknown[]) => void }} logger
 */
export function toFetchHandler(route, logger) {
  return async (/** @type {Request} */ request) => {
    try {
      let body = {}
      if (route.method === 'POST') {
        const read = await readBody(request)
        if ('error' in read) return read.error
        body = read.value
      }
      return json(200, await route.handle(body))
    } catch (error) {
      const { status, body } = toErrorResponse(error)
      if (status >= 500 && body.error.code === 'INTERNAL') logger.warn('forge-subscription: 路由处理失败', error)
      return json(status, body)
    }
  }
}

/**
 * 注册全部路由。每条都包在 ctx.effect 里，随插件卸载自动注销。
 * @param {any} ctx 已注入 connection 的上下文
 * @param {ReturnType<typeof import('./service.js').createService>['api']} api
 */
export function registerRoutes(ctx, api) {
  const logger = ctx.logger('forge-subscription')
  for (const route of routeTable(api)) {
    ctx.effect(
      () => ctx.connection.fetch.register({ path: BASE + route.path, methods: [route.method], requestBody: 'buffered', fetch: toFetchHandler(route, logger) }),
      'forge-subscription: ' + route.method + ' ' + route.path,
    )
  }
}
