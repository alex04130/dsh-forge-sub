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
import { readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'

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

/** @typedef {ReturnType<typeof import('./service.js').createService>['panel']} PanelMethods */

/**
 * 路由表：纯数据，方便测试与文档对照。
 * @param {ReturnType<typeof import('./service.js').createService>['api']} api
 * @param {PanelMethods} panel 只给面板路由用的方法（服务的 panel；不进 ctx.forgeSubscription）
 * @returns {Array<{ path: string, method: 'GET' | 'POST', handle: (body: Record<string, unknown>, query: URLSearchParams) => unknown }>}
 */
export function routeTable(api, panel) {
  return [
    { path: '/describe', method: 'GET', handle: () => api.describe() },
    { path: '/inventory', method: 'GET', handle: () => api.inventory() },
    { path: '/refresh', method: 'POST', handle: (body) => api.refresh(body) },
    ...ACCOUNT_ACTIONS.map((action) => ({ path: '/accounts/' + action, method: /** @type {const} */ ('POST'), handle: (body) => api.accountAction(action, body) })),
    // 按供应商开关自动切换（面板的「主动换号」，契约 §2）。
    { path: '/providers/auto-switch', method: 'POST', handle: (body) => api.setAutoSwitch(body) },
    // 清除冷却（契约 §2）；读写 limits 与 allowlist（契约之外的扩展）。
    { path: '/cooldown/clear', method: 'POST', handle: (body) => api.clearCooldown(body) },
    { path: '/models/policy', method: 'POST', handle: (body) => api.setPolicy(body) },
    { path: '/models', method: 'GET', handle: () => api.models() },
    { path: '/models/enable', method: 'POST', handle: (body) => api.setModel(body, true) },
    { path: '/models/disable', method: 'POST', handle: (body) => api.setModel(body, false) },
    // 「模型与提供商」页（契约 §6）：参数、映射、人加的模型、总闸、用量。只有这几条路由，进程内服务里没有对应的方法。
    { path: '/models/settings', method: 'POST', handle: (body) => panel.setModelSettings(body) },
    { path: '/models/mapping', method: 'POST', handle: (body) => panel.setModelMapping(body) },
    { path: '/models/custom', method: 'POST', handle: (body) => panel.setCustomModel(body) },
    { path: '/settings/auto-switch', method: 'POST', handle: (body) => panel.setAutoSwitchAll(body) },
    { path: '/usage', method: 'GET', handle: (_body, query) => panel.usage({ days: query.get('days') ?? undefined }) },
    // 登录：一次登录是宿主里的一个会话，面板轮询它的状态、贴回代码、取消。
    { path: '/login/start', method: 'POST', handle: (body) => api.loginStart(body) },
    { path: '/login/status', method: 'POST', handle: (body) => api.loginStatus(body) },
    { path: '/login/submit', method: 'POST', handle: (body) => api.loginSubmit(body) },
    { path: '/login/cancel', method: 'POST', handle: (body) => api.loginCancel(body) },
    // API key：写进 DSH 凭据库；任何路由都不回显它。
    { path: '/credentials/set', method: 'POST', handle: (body) => api.credentialsSet(body) },
    { path: '/credentials/unset', method: 'POST', handle: (body) => api.credentialsUnset(body) },
    // 账号池与 leader 的切号接口：查一个池的当前账号、设为当前（经这里缺省记作面板发起）、看哪个会话最近在哪个账号上。
    { path: '/pools/current', method: 'POST', handle: (body) => api.currentAccount(body) },
    { path: '/pools/set-current', method: 'POST', handle: (body) => api.setCurrent({ ...body, by: body.by ?? 'panel' }) },
    { path: '/pools/sessions', method: 'POST', handle: (body) => api.sessionsByAccount(body) },
    // 切号记录（面板的「最近切号」）：只有这条路由，进程内服务里没有对应的方法。
    { path: '/switches', method: 'GET', handle: () => panel.switches() },
    // 桥的此刻表（契约 §4「此刻表」，G29）：{ scope: 'this-process', sessions }，只含这个 DSH 进程；同样只有这条路由，不进 ctx.forgeSubscription。
    // 桥关着、还没有会话时是空表，不是错误（插件入口这时给服务的读取函数回 []）。
    { path: '/bridge/sessions', method: 'GET', handle: () => panel.servingSessions() },
  ]
}

/**
 * 把一条路由包成 Fetch 风格的处理函数（Request → Response）。
 * @param {{ method: 'GET' | 'POST', handle: (body: Record<string, unknown>, query: URLSearchParams) => unknown }} route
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
      return json(200, await route.handle(body, new URL(request.url).searchParams))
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
 * @param {PanelMethods} panel
 */
export function registerRoutes(ctx, api, panel) {
  const logger = ctx.logger('forge-subscription')
  for (const route of routeTable(api, panel)) {
    ctx.effect(
      () => ctx.connection.fetch.register({ path: BASE + route.path, methods: [route.method], requestBody: 'buffered', fetch: toFetchHandler(route, logger) }),
      'forge-subscription: ' + route.method + ' ' + route.path,
    )
  }
}

const ASSET_TYPES = Object.freeze({ '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml' })
const ASSET_NAME = /^[a-z0-9][a-z0-9._-]{0,80}$/

/**
 * 素材（小人图片）的路由表：目录里每个认识的图片文件一条固定路径。
 * 宿主的共享通道只有精确路径匹配，所以按文件逐条登记，而不是一条带通配的路由。
 * @param {string} dir
 * @returns {Array<{ path: string, file: string, type: string }>}
 */
export function assetTable(dir) {
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names
    .filter((name) => ASSET_NAME.test(name) && ASSET_TYPES[extname(name)] !== undefined)
    .sort()
    .map((name) => ({ path: '/assets/' + name, file: join(dir, name), type: ASSET_TYPES[extname(name)] }))
}

/**
 * 注册素材路由。和别的路由一样仅 owner；图片带一天的私有缓存。
 * @param {any} ctx 已注入 connection 的上下文
 * @param {string} dir
 */
export function registerAssets(ctx, dir) {
  const logger = ctx.logger('forge-subscription')
  for (const asset of assetTable(dir)) {
    ctx.effect(
      () => ctx.connection.fetch.register({
        path: BASE + asset.path,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => {
          try {
            return new Response(await readFile(asset.file), { status: 200, headers: { 'content-type': asset.type, 'cache-control': 'private, max-age=86400' } })
          } catch (error) {
            logger.warn('forge-subscription: 读素材失败 ' + asset.path, error)
            return fail(404, 'NOT_FOUND', '没有这个素材')
          }
        },
      }),
      'forge-subscription: GET ' + asset.path,
    )
  }
}
