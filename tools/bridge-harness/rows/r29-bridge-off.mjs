// 第 29 行（方案 4.6；G34）：bridge.claude.enabled 关着加载。run.mjs 带 --bridge-off --only-login 起：profile 里不写 bridge 段（照缺省关着），
// 状态目录只登记登录型那一个号（这样 G5 的「唯一账号置顶」在开着时会置顶，关着时不该置顶才有意义）。
// 预期：没有 forge-claude（DSH 的 llm 服务里没登记、模型表里没有它）；不置顶（账号没有 pinned、没有切号记录）；账号目录里没有 forge-bridge-*。
// C1 加：进程表里没有看守进程，此刻表的回答不带 orphanGuard（方案第 10 节第 4 条）。
// 这一行不调 prepare（它要 forge-claude 在），也不起任何会话。
import { readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { config, orphanWatchers, panelHttp, stateDir, stateJson, ROUTE } from '../lib/inside.mjs'

export const meta = { id: 'r29-bridge-off', title: '第 29 行：bridge.claude.enabled 关着加载', timeoutMs: 120_000 }

/** 一个目录下（含子目录）名字以 forge-bridge- 开头的条目。 @param {string} dir @returns {string[]} */
function bridgeEntries(dir) {
  /** @type {string[]} */
  const out = []
  const walk = (/** @type {string} */ d, /** @type {number} */ depth) => {
    if (depth > 6 || !existsSync(d)) return
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (entry.name.startsWith('forge-bridge-')) out.push(join(d, entry.name).slice(dir.length + 1))
      if (entry.isDirectory()) walk(join(d, entry.name), depth + 1)
    }
  }
  walk(dir, 0)
  return out
}

/** @param {any} h */
export async function run(h) {
  const c = config()
  h.check('台子照 --bridge-off --only-login 起的', c.bridgeOff === true && c.onlyLogin === true, { bridgeOff: c.bridgeOff, onlyLogin: c.onlyLogin })
  // 插件就绪：经面板路由读一次盘点（等服务起来）
  const http = panelHttp(h)
  const inventory = await http.get('/inventory')
  const llm = h.service('llm')
  const registered = llm.adapters?.get?.(ROUTE) ?? null
  const models = await http.get('/models')
  const modelsText = JSON.stringify(models.body ?? null)
  h.check('没有 forge-claude：DSH 的 llm 服务里没登记这条路由', registered === null || registered === undefined, { registered: registered !== null && registered !== undefined })
  const providers = (llm.listProviders?.() ?? null)
  const providerIds = Array.isArray(providers) ? providers.map((/** @type {any} */ x) => x?.id ?? null) : null
  h.check('DSH 的路由表（listProviders）里没有 forge-claude（表本身读得到、不是空的）', Array.isArray(providerIds) && providerIds.length > 0 && !providerIds.includes(ROUTE), { providerIds })
  const accounts = stateJson(h, 'accounts.json')
  const claude = (accounts?.accounts ?? []).filter((/** @type {any} */ a) => a.provider === 'claude')
  h.check('不置顶：唯一的 Claude 账号没有被置顶，没有切号记录', claude.length === 1 && claude.every((/** @type {any} */ a) => a.pinned !== true) && (accounts?.switches ?? []).length === 0,
    { accounts: claude.map((/** @type {any} */ a) => ({ pinned: a.pinned ?? null })), switches: accounts?.switches ?? [] })
  const dir = join(stateDir(h), 'accounts', 'claude')
  const found = bridgeEntries(dir)
  h.check('账号目录里没有 forge-bridge-*', found.length === 0, { found: found.map((f) => f.replace(/^[0-9a-f]{8}/, '<slot>')) })
  const watchers = orphanWatchers()
  const sessions = await http.get('/bridge/sessions')
  h.check('C1：进程表里没有看守进程；此刻表的回答不带 orphanGuard', watchers.length === 0 && sessions.status === 200 && sessions.body?.orphanGuard === undefined,
    { watchers: watchers.length, sessionsStatus: sessions.status, keys: Object.keys(sessions.body ?? {}) })
  h.evidence('observations', { inventoryStatus: inventory.status, modelsStatus: models.status, modelsMentionRoute: modelsText.includes(ROUTE), describeBridge: (await http.get('/describe')).body?.bridge ?? null })
  return { found: found.length }
}
