// d03 行（DSH 0.3 升级的核对，UT4 从试探分支收编；新旧两个二进制都跑）：本模块登记的四条模型路由在 DSH 的模型目录里、各发一次请求。
//   - 假厂商上游与改指（lib/d03.mjs）：Kimi、Grok、ChatGPT 的 https 地址改指沙箱回环上的假上游；forge-claude 走台子原有的 HTTPS_PROXY 假上游。
//   - 账号：Kimi 经产品的 credentialsSet 放一把现编的 key（它会读一次额度）；Grok、ChatGPT 各一个现编凭据包的原生号（写进 DSH 凭据库与
//     accounts.json，重载插件）；Claude 用台子的登录型夹具号。
//   - 目录：照 DSH 0.3 设置控制器给模型选择器拼目录的办法（packages/api/settings-controller/src/models.ts:20-71：listProviders →
//     listModels → resolveModelInfo），两个版本上都这样读，记下每条路由的名字、模型、推理档位与失败。
//   - 请求：每条路由一个新会话（standard 预设）、选它的第一个模型、说一句，等这一轮结束；记下回答、这一轮的结局、上游收到的请求（请求头原样、
//     认证只记长度；请求体只记形状）。
import { randomBytes } from 'node:crypto'
import { ANSWER, installRedirect, seedNativeAccounts, vendorUpstream } from '../lib/d03.mjs'
import { assistantText, config, openSession, prepare, sayAndWait, until } from '../lib/inside.mjs'

export const meta = { id: 'd03-routes', title: 'dsh03：四条模型路由的目录与一次请求', timeoutMs: 420_000 }

const ROUTES = ['forge-kimi', 'forge-grok', 'forge-chatgpt-codex', 'forge-claude']
const VENDOR_OF = { 'forge-kimi': 'kimi', 'forge-grok': 'grok', 'forge-chatgpt-codex': 'chatgpt' }
const errText = (/** @type {any} */ e) => String(e?.message ?? e).slice(0, 600)

/** 照设置控制器的拼法读一条路由的目录。 @param {any} llm @param {string} route */
async function catalogOf(llm, route) {
  const provider = llm.listProviders().find((/** @type {any} */ p) => p.id === route)
  if (provider === undefined) return { route, registered: false }
  try {
    const models = await llm.listModels(route)
    const entries = []
    for (const m of models) {
      let reasoning = null
      let resolveError = null
      try {
        const info = await llm.resolveModelInfo(route, m.id)
        reasoning = info?.reasoning === undefined ? null : { efforts: (info.reasoning.efforts ?? []).map((/** @type {any} */ e) => e.id), defaultEffort: info.reasoning.defaultEffort ?? null }
      } catch (error) { resolveError = errText(error) }
      entries.push({ id: m.id, name: m.name ?? null, badge: m.badge ?? null, reasoning, resolveError })
    }
    return { route, registered: true, name: provider.name ?? null, models: entries }
  } catch (error) {
    return { route, registered: true, name: provider.name ?? null, failure: errText(error) }
  }
}

/** @param {any} h */
export async function run(h) {
  const c = config()
  const vendor = await vendorUpstream()
  const redirect = installRedirect(vendor.origin)
  const llm = h.service('llm')

  // ── 账号 ──
  let kimiSet = null
  try {
    const r = await h.ctx.get('forgeSubscription').credentialsSet({ provider: 'kimi', value: 'sk-kimi-FAKE-d03-' + randomBytes(12).toString('hex') })
    kimiSet = { ok: r?.ok ?? null, keys: Object.keys(r ?? {}) }
  } catch (error) { kimiSet = { error: errText(error), code: /** @type {any} */ (error)?.code ?? null } }
  h.check('Kimi：credentialsSet 放进一把现编的 key', kimiSet?.error === undefined, kimiSet)
  let seeded = null
  try { seeded = await seedNativeAccounts(h) } catch (error) { seeded = { error: errText(error) } }
  h.check('Grok、ChatGPT：夹具号写进 DSH 凭据库与 accounts.json，插件重载', seeded?.error === undefined, seeded)
  // 重载之后等四条路由重新登记、服务重新就绪
  try { await until(() => ROUTES.every((r) => llm.listProviders().some((/** @type {any} */ p) => p.id === r)), { timeoutMs: 30_000, what: '四条路由重新登记' }) } catch (error) { h.note(errText(error)) }
  const api = h.ctx.get('forgeSubscription')
  try { await api.describe() } catch { /* 下面的检查会看到 */ }
  // 等 forge-kimi 的内层载好
  for (let i = 0; i < 40; i++) {
    const inv = await api.inventory().catch(() => null)
    const kimi = (inv?.providers ?? []).find((/** @type {any} */ p) => p.id === 'kimi')
    if (kimi?.routeStatus?.state !== 'loading') break
    await h.sleep(250)
  }
  const inventory = await api.inventory().catch((/** @type {any} */ e) => ({ error: errText(e) }))
  h.evidence('inventory-brief', (inventory?.providers ?? []).map((/** @type {any} */ p) => ({ id: p.id, routeStatus: p.routeStatus ?? null, accounts: (p.accounts ?? []).map((/** @type {any} */ a) => ({ label: a.label ?? null, state: a.state ?? null, quotaSource: a.quotaSource ?? null, quotaErrorCode: a.quotaErrorCode ?? null, needsLogin: a.needsLogin ?? null })) })))

  // ── 目录 ──
  /** @type {Record<string, any>} */
  const catalog = {}
  for (const route of ROUTES) catalog[route] = await catalogOf(llm, route)
  h.evidence('catalog', catalog)
  for (const route of ROUTES) {
    const entry = catalog[route]
    h.check(`目录：${route} 登记着、列得出模型`, entry.registered === true && Array.isArray(entry.models) && entry.models.length > 0, { name: entry.name ?? null, models: entry.models?.map((/** @type {any} */ m) => m.id) ?? null, failure: entry.failure ?? null })
  }
  // 假厂商的目录从高到低、标着的缺省 high 在中间：交给 DSH 的要从低到高，缺省档不变（DSH 的会话标题取第一项当最低一档）
  const grokEfforts = catalog['forge-grok']?.models?.[0]?.reasoning ?? null
  h.check("目录：forge-grok 的推理档位从低到高（low、medium、high、xhigh），缺省仍是 high", JSON.stringify(grokEfforts) === JSON.stringify({ efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }), grokEfforts)

  // ── 每条路由一次请求 ──
  /** @type {Record<string, any>} */
  const turns = {}
  for (const route of ['forge-kimi', 'forge-grok', 'forge-chatgpt-codex']) {
    const model = catalog[route]?.models?.[0]?.id
    if (model === undefined) { turns[route] = { skipped: '目录里没有模型' }; h.check(`请求：${route} 一次请求答回来`, false, turns[route]); continue }
    const mark = vendor.records.length
    try {
      const { sessionId } = await h.createSession({ preset: 'standard', cwd: h.layout.work })
      ;(await h.agent(sessionId)).model.select({ provider: route, model })
      const r = await sayAndWait(h, sessionId, 'd03 ' + route + ': reply with the fixed phrase', { timeoutMs: 90_000 })
      const reason = r.reason
      turns[route] = {
        model, text: r.text, reasonKind: reason?.kind ?? null, failure: reason?.failure ?? reason?.error ?? null,
        upstream: vendor.records.slice(mark).map((/** @type {any} */ x) => ({ vendor: x.vendor, method: x.method, path: x.path, status: x.status, rawHeaders: x.rawHeaders, bodyShape: x.bodyShape, decodeError: x.decodeError })),
      }
    } catch (error) { turns[route] = { model, error: errText(error) } }
    const v = VENDOR_OF[/** @type {keyof typeof VENDOR_OF} */ (route)]
    h.check(`请求：${route} 一次请求答回来（回答是假上游的那句）`, turns[route].text === ANSWER[/** @type {keyof typeof ANSWER} */ (v)], { text: turns[route].text ?? null, reasonKind: turns[route].reasonKind ?? null, failure: turns[route].failure ?? null, error: turns[route].error ?? null })
    const posts = (turns[route].upstream ?? []).filter((/** @type {any} */ x) => x.method === 'POST')
    h.check(`请求：${route} 在假上游上恰好一次推理 POST`, posts.length === 1, { posts: posts.map((/** @type {any} */ x) => x.path) })
  }
  // forge-claude：台子原有的假 Messages 上游（缺省答 'ok'）
  try {
    const p = await prepare(h)
    const sessionId = await openSession(h, c.model)
    const tag = 'd03-claude-' + randomBytes(4).toString('hex')
    const r = await sayAndWait(h, sessionId, tag + ': reply ok', { timeoutMs: 180_000 })
    const mine = p.records().filter((/** @type {any} */ x) => x.path?.startsWith('/v1/messages'))
    turns['forge-claude'] = {
      model: c.model, text: r.text, reasonKind: r.reason?.kind ?? null, failure: r.reason?.failure ?? r.reason?.error ?? null,
      upstream: mine.map((/** @type {any} */ x) => ({ method: x.method, path: x.path, reqClass: x.reqClass, status: x.status, account: x.account, model: x.model, stream: x.stream })),
      spawns: p.spawns().length,
    }
  } catch (error) { turns['forge-claude'] = { error: errText(error) } }
  h.check('请求：forge-claude 一次请求答回来（台子的假上游缺省答 ok）', typeof turns['forge-claude'].text === 'string' && turns['forge-claude'].text.includes('ok'), { text: turns['forge-claude'].text ?? null, reasonKind: turns['forge-claude'].reasonKind ?? null, error: turns['forge-claude'].error ?? null })
  h.evidence('turns', turns)
  h.evidence('vendor-upstream', { records: vendor.records.map((/** @type {any} */ x) => ({ n: x.n, vendor: x.vendor, method: x.method, path: x.path, status: x.status, answered: x.answered, httpVersion: x.httpVersion, rawHeaders: x.rawHeaders, bodyShape: x.bodyShape })), redirected: redirect.seen.redirected, passedThrough: redirect.seen.passed })
  // 本模块自己的代码不写 user-agent：Kimi 那一条上线上的 User-Agent 只该是 DSH 的
  const kimiPost = (turns['forge-kimi']?.upstream ?? []).find((/** @type {any} */ x) => x.method === 'POST')
  const ua = kimiPost?.rawHeaders?.filter((/** @type {any} */ [k]) => k.toLowerCase() === 'user-agent').map((/** @type {any} */ [, v]) => v) ?? []
  h.check('Kimi 的推理请求只带一个 User-Agent，且是 DSH 的（deepseek-harness/…）', ua.length === 1 && String(ua[0]).startsWith('deepseek-harness/'), { userAgent: ua })
  h.evidence('describe-after', await api.describe().catch((/** @type {any} */ e) => ({ error: errText(e) })))
  return { routes: Object.keys(turns).length }
}
