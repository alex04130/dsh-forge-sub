// 第 21 行（方案 4.6；G24、G25）：SDK 不在、版本不符。run.mjs 带 --sdk-variant missing 或 mismatch 起（副本里 npm ci 之后把 Agent SDK 挪走，
// 或把它声明的 claudeCodeVersion 改成别的；只动运行目录里的副本），各跑一次。
// 预期：路由在（DSH 的 llm 服务里登记着 forge-claude）、不列模型；describe() 告警写明原因，面板（盘点的 routeStatus，经真 DSH 的 web 服务取）
// 也写明原因（unavailable + reason）。顺带：在这条路由上说一句，以失败结束、不起主路径进程。
// 「版本不符」时 SDK 载得进来，盘点读额度照常经它起读数子进程（面板取盘点时刷新）：那不是桥的进程，只数主路径的（H1b 第一次跑时看到 2 个读数进程）。
import { clearCooldowns, config, endView, mainSpawns, openSession, panelHttp, prepare, spawnBrief, ROUTE } from '../lib/inside.mjs'

export const meta = { id: 'r21-sdk-absent', title: '第 21 行：SDK 不在、版本不符', timeoutMs: 180_000 }

/** @param {any} h */
export async function run(h) {
  const c = config()
  h.check('台子照 --sdk-variant 起的', c.sdkVariant === 'missing' || c.sdkVariant === 'mismatch', { sdkVariant: c.sdkVariant })
  await clearCooldowns(h)
  const p = await prepare(h)
  const llm = h.service('llm')
  const registered = llm.adapters?.get?.(ROUTE) !== undefined
  const models = await llm.listModels(ROUTE).catch((/** @type {any} */ e) => ({ error: String(e?.message ?? e) }))
  // SDK 的载入与自查在插件加载时就开始：等它落定（routeStatus 不再是 loading）
  const http = panelHttp(h)
  /** @type {any} */
  let route = null
  for (let i = 0; i < 60; i += 1) {
    const inventory = await http.get('/inventory')
    route = (inventory.body?.providers ?? inventory.body?.sources ?? []).find?.((/** @type {any} */ x) => x.id === 'claude')?.routeStatus ?? inventory.body?.claude?.routeStatus ?? null
    if (route === null) route = JSON.parse(inventory.raw.match(/"routeStatus":\{[^{}]*"route":"forge-claude"[^{}]*\}/)?.[0]?.slice('"routeStatus":'.length) ?? 'null')
    if (route !== null && route.state !== 'loading') break
    await h.sleep(500)
  }
  const describe = await p.f.describe()
  const warnings = (describe?.warnings ?? []).map((/** @type {any} */ w) => (typeof w === 'string' ? w : JSON.stringify(w)))
  const panelDescribe = await http.get('/describe')
  const expectWord = c.sdkVariant === 'missing' ? /载不到/ : new RegExp(String(c.mismatchVersion).replace(/[.]/g, '\\.') + '|2\\.1\\.332')
  const sessionId = await openSession(h, c.model)
  const t = await sayAndWaitSafe(h, sessionId)

  h.check('路由在：DSH 的 llm 服务里登记着 forge-claude', registered, { registered })
  h.check('不列模型（listModels 是空表）', Array.isArray(models) && models.length === 0, { models })
  h.check('面板写明原因：盘点里 claude 的 routeStatus 是 unavailable、带原因', route?.state === 'unavailable' && typeof route.reason === 'string' && expectWord.test(route.reason), { route })
  h.check('describe() 告警写明原因', warnings.some((w) => w.includes('forge-claude 不可用') && expectWord.test(w)), { warnings })
  h.check('面板的 /describe 也带着这句告警', panelDescribe.status === 200 && panelDescribe.raw.includes('forge-claude 不可用'), { status: panelDescribe.status })
  const messages = p.records().filter((r) => r.path?.startsWith('/v1/messages')).length
  h.check('在这条路由上说一句：以失败结束、不起主路径的 Claude Code 进程、上游 0 个 Messages 请求', t.end?.kind === 'error' && mainSpawns(p.spawns()).length === 0 && messages === 0,
    { end: t.end, mainSpawns: mainSpawns(p.spawns()).length, allSpawns: p.spawns().length, messages })
  h.evidence('observations', { sdkVariant: c.sdkVariant, route, warnings, end: t.end, spawns: p.spawns().map(spawnBrief) })
  return { route, warnings }
}

/** 说一句等这一轮结束（失败也收）。 @param {any} h @param {string} sessionId */
async function sayAndWaitSafe(h, sessionId) {
  const before = h.lastSeq(sessionId)
  await h.say(sessionId, 'H1 row 21: say something.')
  const end = await h.waitTurnEnd(sessionId, { afterSeq: before, timeoutMs: 120_000 }).catch(() => null)
  await h.waitIdle(sessionId, { timeoutMs: 60_000 }).catch(() => null)
  return { end: end === null ? null : endView(end) }
}
