// d03 行（DSH 0.3 升级的核对，UT4 从试探分支收编；新旧两个二进制都跑）：插件在这个 DSH 上加载了没有。
//   - 进程内服务 forgeSubscription 在、方法齐（照副本里 host/service.js 的 API_METHODS 与 host/seam.js 的 SEAM_METHODS），describe() 报 seam 3；Loader 里有 @forge/subscription 那一行。
//   - DSH 的 llm 服务里登记了 forge-grok、forge-chatgpt-codex、forge-kimi、forge-opencode、forge-claude（台子开着 bridge.claude）。
//   - describe() 的告警与盘点里 kimi、claude 的 routeStatus（forge-kimi 的载入自查、pi 包版本告警都在这里）。
//     告警里不该有 forge-kimi 的版本提示：跑的这一版 DSH 要在本插件 package.json 的 forgeKimiTested 里。
//   - /api/subscription/* 的每一条路由：带启动令牌换来的 cookie 与 origin 时的状态码；不带 cookie 时的状态码；带 cookie 不带 origin 的 POST。
//     POST 一律用不存在的供应商（不改任何状态、不起读数）。
//   - DSH 日志里本插件的行。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { config, moduleEntry, moduleFile } from '../lib/inside.mjs'

export const meta = { id: 'd03-load', title: 'dsh03：插件加载、服务、路由与鉴权', timeoutMs: 180_000 }

const ROUTES = ['forge-grok', 'forge-chatgpt-codex', 'forge-kimi', 'forge-opencode', 'forge-claude']
const BOGUS = { provider: '__d03_no_such_provider__' }
const redact = (/** @type {string} */ s) => s.replace(/token=[^&\s"']*/g, 'token=…')

/** @param {any} h */
export async function run(h) {
  const { API_METHODS } = await moduleFile('host/service.js')
  const { SEAM_METHODS } = await moduleFile('host/seam.js')
  const { routeTable, BASE, assetTable } = await moduleFile('host/routes.js')
  const api = h.ctx.get('forgeSubscription')
  h.check('进程内服务 forgeSubscription 在', api !== undefined && api !== null, { type: typeof api })
  const methods = api ? Object.keys(api).sort() : []
  const expected = [...new Set([...API_METHODS, ...SEAM_METHODS])].sort()
  h.check('服务的方法与 API_METHODS、SEAM_METHODS 一致', JSON.stringify(methods) === JSON.stringify(expected), { methods, expected })
  const entry = moduleEntry(h)
  h.check('Loader 里有 @forge/subscription 那一行', entry !== null, { keys: entry === null ? null : Object.keys(entry).slice(0, 30) })

  // 等就绪：describe 是第一个会等 ready 的调用
  const t0 = Date.now()
  let describe = null
  let describeError = null
  try { describe = await api.describe() } catch (error) { describeError = String(/** @type {any} */ (error)?.stack ?? error).slice(0, 800) }
  h.check('describe() 回来了（服务就绪），报接缝版本 3', describe?.seam === 3, { ms: Date.now() - t0, error: describeError })
  // forge-kimi 的载入自查至多 5 秒：等它出结果再看盘点
  let kimiRoute = null
  let opencodeRoute = null
  let claudeRoute = null
  let inventoryError = null
  for (let i = 0; i < 40; i++) {
    try {
      const inv = await api.inventory()
      kimiRoute = (inv?.providers ?? []).find((/** @type {any} */ p) => p.id === 'kimi')?.routeStatus ?? null
      claudeRoute = (inv?.providers ?? []).find((/** @type {any} */ p) => p.id === 'claude')?.routeStatus ?? null
      opencodeRoute = (inv?.providers ?? []).find((/** @type {any} */ p) => p.id === 'opencode')?.routeStatus ?? null
      if (kimiRoute?.state !== 'loading' && opencodeRoute?.state !== 'loading' && claudeRoute?.state !== 'loading') break
    } catch (error) { inventoryError = String(/** @type {any} */ (error)?.message ?? error); break }
    await h.sleep(250)
  }
  describe = await api.describe().catch(() => describe)
  h.check('forge-kimi 的内层载入自查过了（盘点里 kimi 的 routeStatus 是 available）', kimiRoute?.state === 'available', { kimiRoute, inventoryError })
  h.check('forge-opencode 的内层载入自查过了（盘点里 opencode 的 routeStatus 是 available），describe() 的告警里没有它', opencodeRoute?.state === 'available' && !(describe?.warnings ?? []).some((/** @type {any} */ w) => String(w).includes('forge-opencode')), { opencodeRoute })
  h.check('forge-claude 的 SDK 载入过了（盘点里 claude 的 routeStatus 是 available）', claudeRoute?.state === 'available', { claudeRoute })
  const warnings = Array.isArray(describe?.warnings) ? describe.warnings : null
  h.check('forge-kimi 载入过了，describe() 的告警里没有它的版本提示（「只在 … 上验过」「没有写测过的版本」）',
    kimiRoute?.state === 'available' && warnings !== null && !warnings.some((/** @type {any} */ w) => /forge-kimi 只在 .*上验过|没有写测过的版本/.test(String(w))), { warnings })
  h.evidence('describe', describe)

  const llm = h.service('llm')
  const providers = llm.listProviders().map((/** @type {any} */ p) => ({ id: p.id, name: p.name ?? null }))
  for (const route of ROUTES) h.check(`DSH 的路由表里有 ${route}`, providers.some((/** @type {any} */ p) => p.id === route), { name: providers.find((/** @type {any} */ p) => p.id === route)?.name ?? null })
  h.evidence('providers', providers)

  // ── 面板路由 ──
  const log = readFileSync(join(h.layout.logs, 'dsh.log'), 'utf8')
  const launch = /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/.exec(log)?.[1]
  h.check('日志里有 dsh web 地址', launch !== undefined, {})
  if (launch === undefined) return {}
  const origin = new URL(launch).origin
  const exchange = await fetch(launch, { redirect: 'manual' })
  const setCookie = exchange.headers.get('set-cookie')
  h.check('启动令牌换得到 cookie', setCookie !== null, { status: exchange.status })
  const cookie = setCookie === null ? '' : setCookie.split(';', 1)[0]
  const table = routeTable(api, { switches: async () => [], servingSessions: async () => [] })
  /** @type {any[]} */
  const rows = []
  for (const route of table) {
    const url = origin + BASE + route.path
    const body = route.method === 'POST' ? JSON.stringify(BOGUS) : undefined
    const call = async (/** @type {Record<string, string>} */ headers) => {
      try {
        const r = await fetch(url, { method: route.method, headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body }) })
        const text = await r.text()
        let code = null
        try { const j = JSON.parse(text); code = j?.error?.code ?? (j?.ok === true ? 'ok' : Array.isArray(j?.providers) ? 'inventory' : null) } catch { code = text === '' ? '<empty>' : '<non-json>' }
        return { status: r.status, code, contentType: r.headers.get('content-type') }
      } catch (error) { return { status: null, error: String(/** @type {any} */ (error)?.message ?? error) } }
    }
    // /refresh 带鉴权也用不存在的供应商（不读任何号）
    const authed = await call({ cookie, origin })
    const anonymous = await call({ origin })
    const noOrigin = route.method === 'POST' ? await call({ cookie }) : null
    rows.push({ method: route.method, path: route.path, authed, anonymous, noOrigin })
  }
  const assets = assetTable(join(config().copyDir, 'client', 'assets'))
  for (const asset of assets.slice(0, 2)) {
    const r1 = await fetch(origin + BASE + asset.path, { headers: { cookie, origin } })
    const r2 = await fetch(origin + BASE + asset.path, { headers: { origin } })
    rows.push({ method: 'GET', path: asset.path, authed: { status: r1.status, contentType: r1.headers.get('content-type') }, anonymous: { status: r2.status } })
  }
  h.evidence('routes', rows)
  const gets = rows.filter((r) => r.method === 'GET' && !r.path.startsWith('/assets/'))
  h.check('带鉴权的 GET 路由都回 200', gets.every((r) => r.authed.status === 200), gets.map((r) => [r.path, r.authed.status]))
  const posts = rows.filter((r) => r.method === 'POST')
  h.check('带鉴权的 POST 路由都由本插件的处理函数答（JSON 正文带 ok 或错误码；不存在的供应商答 UNKNOWN_PROVIDER 之类）', posts.every((r) => typeof r.authed.code === 'string' && !r.authed.code.startsWith('<')), posts.map((r) => [r.path, r.authed.status, r.authed.code]))
  h.check('不带 cookie 的每一条都被拒（401 或 403）', rows.every((r) => r.anonymous.status === 401 || r.anonymous.status === 403), rows.map((r) => [r.path, r.anonymous.status]))
  h.evidence('route-status-summary', {
    authed: [...new Set(rows.map((r) => `${r.method} ${r.authed.status} ${r.authed.code ?? ''}`))],
    anonymous: [...new Set(rows.map((r) => r.anonymous.status))],
    noOrigin: [...new Set(posts.map((r) => r.noOrigin?.status))],
  })

  // ── DSH 日志里本插件的行 ──
  const lines = readFileSync(join(h.layout.logs, 'dsh.log'), 'utf8').split('\n')
  const mine = lines.filter((l) => /forge-subscription|forge-kimi|forge-claude|forge-grok|forge-chatgpt|@forge\/subscription/.test(l)).map((l) => redact(l).slice(0, 600))
  const errors = lines.filter((l) => /error|Error|ERR|warn|WARN/.test(l)).map((l) => redact(l).slice(0, 400)).slice(0, 80)
  h.evidence('dsh-log', { mine, errorsOrWarnings: errors, totalLines: lines.length })
  return { routes: rows.length, logLines: mine.length }
}
