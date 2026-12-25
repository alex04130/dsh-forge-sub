// d03 行（models-page P1；三版 DSH 都跑）：forge-opencode 在真 DSH 里列得出、答得出、只在明确的额度用尽时换号。对回环上的假上游，key 是现编的。
//   - 目录：DSH 的模型选择器那份目录里有 forge-opencode 与 GLM，每个模型都解析得出推理档；GET /models 那一栏 GLM 带每月额度；盘点里两把 key 的三个窗口读得到。
//   - 三种协议（GLM 的 completions、GPT 的 responses、Claude 的 anthropic messages）各一轮：先调一次 DSH 的 read 工具、再收尾，共两个请求。
//     核 key 只在该在的那个头里、User-Agent 只有 DSH 的、工具结果真的交回去了、内层没有拒绝。
//   - 换号：开着开关的限速不换（DSH 自己重试）；关着开关的额度用尽不换、照实报；开着的才换到第二把答完；key 被拒不换。
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ERRORS, PROTOCOLS, toolSse } from '../../../tests/fixtures/opencode/replies.mjs'
import { ANSWER, installRedirect, vendorUpstream } from '../lib/d03.mjs'
import { endView, panelHttp, runningDshVersion, sayAndWait, stateJson, until } from '../lib/inside.mjs'

export const meta = { id: 'd03-opencode', title: 'forge-opencode：目录、三种协议、额度用尽才换号', timeoutMs: 300_000 }

const ROUTE = 'forge-opencode'
const NOTE = 'd03 opencode note: line one'

/** @param {any} h */
export async function run(h) {
  const version = runningDshVersion()
  const vendor = await vendorUpstream()
  const redirect = installRedirect(vendor.origin)
  const api = h.ctx.get('forgeSubscription')
  const llm = h.service('llm')

  // ── 两把现编的 key，A 是当前 ──
  const keys = { A: 'sk-opencode-FAKE-a-' + randomBytes(12).toString('hex'), B: 'sk-opencode-FAKE-b-' + randomBytes(12).toString('hex') }
  const keyName = (/** @type {string | null} */ apiKey) => Object.entries(keys).find(([, value]) => value === apiKey)?.[0] ?? 'other'
  const a = (await api.credentialsSet({ provider: 'opencode', value: keys.A })).accountId
  const b = (await api.credentialsSet({ provider: 'opencode', value: keys.B })).accountId
  const accountName = (/** @type {unknown} */ id) => (id === a ? 'A' : id === b ? 'B' : id == null ? null : 'other')
  await api.setCurrent({ provider: 'opencode', pool: 'key', accountId: a })

  // ── 目录 ──
  const models = await until(async () => { const list = await llm.listModels(ROUTE); return list.length > 0 ? list : null }, { timeoutMs: 30_000, intervalMs: 250, what: 'forge-opencode 列出模型' })
  const provider = llm.listProviders().find((/** @type {any} */ p) => p.id === ROUTE)
  const resolved = []
  for (const m of models) {
    const info = await llm.resolveModelInfo(ROUTE, m.id).catch((/** @type {any} */ e) => ({ error: String(e?.message ?? e) }))
    resolved.push({ id: m.id, name: m.name, contextWindow: info.context?.contextWindow ?? null, efforts: (info.reasoning?.efforts ?? []).map((/** @type {any} */ e) => e.id), error: info.error ?? null })
  }
  h.evidence('picker', resolved)
  const glm = resolved.filter((m) => m.id.startsWith('glm-'))
  h.check('模型选择器：有 forge-opencode，列着 GLM 5.3 与 5.3 Flash，每个模型都解析得出', provider?.name === ROUTE && ['glm-5.3', 'glm-5.3-flash'].every((id) => glm.some((m) => m.id === id)) && resolved.every((m) => m.error === null), { name: provider?.name ?? null, glm, broken: resolved.filter((m) => m.error !== null) })
  h.check('模型选择器：不列 Gemini', !resolved.some((m) => /gemini/.test(m.id)), { ids: resolved.map((m) => m.id) })
  const page = (await panelHttp(h).get('/models')).body.providers.find((/** @type {any} */ p) => p.id === 'opencode')
  const glmRow = page?.models.find((/** @type {any} */ m) => m.id === 'glm-5.3') ?? null
  h.evidence('models-page', page)
  h.check('GET /models：OpenCode 一栏读到线上清单，GLM 5.3 带每月额度与真实的推理档，启停在 forge-opencode 上照办', page?.state === 'available' && glmRow?.monthlyUsage?.go === 200 && glmRow.efforts.length > 0 && page.enforcedOn.includes(ROUTE), { state: page?.state ?? null, reason: page?.reason ?? null, glmRow, addable: page?.addable?.map((/** @type {any} */ m) => m.id) ?? null })
  const modelReads = vendor.records.filter((/** @type {any} */ x) => x.vendor === 'opencode' && x.path === '/inference/go/v1/models')
  h.check('线上清单：匿名读一次（没有任何认证头），之后用缓存', modelReads.length === 1 && !modelReads[0].rawHeaders.some((/** @type {any} */ [k]) => /^(authorization|x-api-key|cookie)$/i.test(k)), { headers: modelReads.map((/** @type {any} */ x) => x.rawHeaders) })
  const account = async () => (await api.inventory()).providers.find((/** @type {any} */ p) => p.id === 'opencode')
  const listed = await account()
  h.check('盘点：两把 key 都在、额度的 5 小时、周、月三个窗口读得到，forge-opencode 可用', listed.accounts.length === 2 && listed.routeStatus?.state === 'available'
    && listed.accounts.every((/** @type {any} */ x) => ['5h', 'weekly', 'monthly'].every((id) => (x.quota?.windows ?? x.windows ?? []).some((/** @type {any} */ w) => w.kind === id))), { routeStatus: listed.routeStatus ?? null, accounts: listed.accounts })

  const current = async () => accountName((await api.currentAccount({ provider: 'opencode', pool: 'key' }))?.current?.accountId)
  const cooling = async () => (await api.cooldowns()).filter((/** @type {any} */ e) => e.provider === 'opencode').map((/** @type {any} */ e) => ({ key: accountName(e.accountId), reason: e.reason, untilInMs: e.untilMs - Date.now() }))
  const switchList = () => (stateJson(h, 'accounts.json')?.switches ?? []).filter((/** @type {any} */ s) => s.provider === 'opencode')

  /**
   * 一段：第 n 个推理请求照 plan(n, key) 答（回 null 就照常答），说一句，收下这一轮。
   * @param {string} name @param {string} model @param {(n: number, key: string, req: any) => any} plan
   */
  async function part(name, model, plan) {
    /** @type {Array<{ key: string, header: string | null, protocol: string }>} */
    const used = []
    vendor.scriptOpencode((/** @type {any} */ req) => {
      const key = keyName(req.apiKey)
      used.push({ key, header: req.keyHeader, protocol: req.protocol })
      const answer = plan(used.length, key, req)
      return answer === null ? null : { ...answer, label: `${name}#${used.length} key ${key}` }
    })
    const mark = vendor.records.length
    const switchesBefore = switchList().length
    const { sessionId } = await h.createSession({ preset: 'standard', cwd: h.layout.work })
    ;(await h.agent(sessionId)).model.select({ provider: ROUTE, model })
    const r = await sayAndWait(h, sessionId, `opencode ${name}: read the note, then reply with the fixed phrase`, { timeoutMs: 90_000 })
    vendor.scriptOpencode(null)
    const posts = vendor.records.slice(mark).filter((/** @type {any} */ x) => x.vendor === 'opencode' && x.method === 'POST')
    const out = {
      model, text: r.text, end: endView(r.end), used, keys: used.map((x) => x.key).join(''), retries: r.events.filter((/** @type {any} */ e) => e.type === 'llm/retry').map((/** @type {any} */ e) => ({ delayMs: e.data.delayMs, failure: e.data.failure })),
      posts: posts.map((/** @type {any} */ x) => ({ path: x.path, status: x.status, rawHeaders: x.rawHeaders, bodyShape: x.bodyShape })),
      toolResultSeen: r.events.some((/** @type {any} */ e) => e.type !== 'user/message' && JSON.stringify(e.data ?? null).includes(NOTE)),
      current: await current(), cooling: await cooling(), switches: switchList().slice(switchesBefore).map((/** @type {any} */ s) => ({ by: s.by ?? null, reason: s.reason ?? null, from: accountName(s.from), to: accountName(s.to) })),
    }
    h.evidence('part-' + name, out)
    return out
  }
  const answered = (/** @type {any} */ p) => p.end.kind === 'completed' && p.text.includes(ANSWER.opencode)

  // ── 三种协议 ──
  const note = join(h.layout.work, 'd03-opencode-note.txt')
  writeFileSync(note, NOTE + '\n')
  for (const [protocol, { model, keyHeader, path }] of Object.entries(PROTOCOLS)) {
    const p = await part(protocol, model, (n, _key, req) => (n === 1 ? { sse: toolSse(req.protocol, 'read', { file_path: note }, req.model) } : null))
    h.check(`${protocol}（${model}）：调一次 read、交回结果、答完，恰好两个请求`, answered(p) && p.used.length === 2 && p.posts.every((/** @type {any} */ x) => x.path.split('?')[0] === path && x.status === 200 && (x.bodyShape?.tools ?? 0) + (x.bodyShape?.additionalTools ?? 0) > 0) && p.toolResultSeen, p)
    const names = (/** @type {any} */ x) => x.rawHeaders.map((/** @type {any} */ [k]) => k.toLowerCase())
    const agents = p.posts.flatMap((/** @type {any} */ x) => x.rawHeaders.filter((/** @type {any} */ [k]) => k.toLowerCase() === 'user-agent').map((/** @type {any} */ [, v]) => v))
    h.check(`${protocol}：key 只在 ${keyHeader} 里、是 A 的；User-Agent 只有 DSH 的`, p.used.every((x) => x.key === 'A' && x.header === keyHeader && x.protocol === protocol)
      && p.posts.every((/** @type {any} */ x) => names(x).filter((/** @type {string} */ k) => k === 'authorization' || k === 'x-api-key').length === 1)
      && agents.length === 2 && agents.every((/** @type {string} */ v) => v.startsWith('deepseek-harness/')), { used: p.used, agents, headers: p.posts.map(names) })
  }

  // ── 换号 ──
  const fail = (/** @type {any} */ error, /** @type {string} */ retryAfter) => ({ status: error.status, body: error.body, retryAfter })
  await api.setAutoSwitch({ provider: 'opencode', enabled: true })
  const rate = await part('rate-limit', 'glm-5.3', (n) => (n === 1 ? fail(ERRORS.rate, '1') : null))
  h.check('普通限速（开着开关）：DSH 自己重试后答完，两次都用 A，没有冷却、没有切号', answered(rate) && rate.keys === 'AA' && rate.retries.length === 1 && rate.current === 'A' && rate.cooling.length === 0 && rate.switches.length === 0, rate)

  await api.setAutoSwitch({ provider: 'opencode', enabled: false })
  const off = await part('quota-off', 'glm-5.3', (_n, key) => (key === 'A' ? fail(ERRORS.quota, '3') : null))
  h.check('额度用尽、关着开关：不换号，这一轮以 ACCOUNT_QUOTA 结束，当前还是 A', off.end.kind === 'error' && off.end.code === 'ACCOUNT_QUOTA' && off.keys === 'A' && off.current === 'A' && off.switches.length === 0, off)
  await until(async () => (await cooling()).length === 0, { timeoutMs: 15_000, intervalMs: 250, what: 'A 的冷却过去' })

  await api.setAutoSwitch({ provider: 'opencode', enabled: true })
  const on = await part('quota-on', 'glm-5.3', (_n, key) => (key === 'A' ? fail(ERRORS.quota, '30') : null))
  h.check('额度用尽、开着开关：同一次调用里换到 B 答完，DSH 没有重试；A 冷却约 30 秒，当前是 B，一条切号记录', answered(on) && on.keys === 'AB' && on.retries.length === 0 && on.current === 'B'
    && on.cooling.length === 1 && on.cooling[0].key === 'A' && on.cooling[0].reason === 'QUOTA_EXCEEDED' && on.cooling[0].untilInMs > 0 && on.cooling[0].untilInMs <= 30_000
    && JSON.stringify(on.switches) === JSON.stringify([{ by: 'auto', reason: 'quota-exhausted', from: 'A', to: 'B' }]), on)

  const rejected = await part('key-rejected', 'glm-5.3', (_n, key) => (key === 'B' ? fail(ERRORS.key, '1') : null))
  h.check('key 被拒（开着开关）：不换号，这一轮以 AUTH 结束，当前还是 B', rejected.end.kind === 'error' && rejected.end.code === 'AUTH' && rejected.keys === 'B' && rejected.current === 'B' && rejected.switches.length === 0, rejected)

  // ── 收尾 ──
  const warnings = (await api.describe()).warnings ?? []
  h.check('describe() 的告警里没有 forge-opencode（内层一次也没有拒绝）', !warnings.some((/** @type {any} */ w) => String(w).includes(ROUTE)), { warnings })
  h.check('没有一个请求真的去了 opencode.ai', !redirect.seen.passed.some((/** @type {string} */ url) => url.includes('opencode.ai')), { passed: redirect.seen.passed })
  h.evidence('vendor-upstream', vendor.records.filter((/** @type {any} */ x) => x.vendor === 'opencode'))
  return { version, models: resolved.length }
}
