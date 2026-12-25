// d03 行（models-page P2；三版 DSH 都跑）：「模型与提供商」页的宿主一侧在真 DSH 里管不管用。对回环上的假上游，key 与令牌是现编的。
//   - 参数：经面板的 HTTP 路由给四条路由各一个模型设显示名、上下文、缺省推理档、输出上限、温度、初始提示词；DSH 的目录跟着变，
//     各说一句，假上游收到的正文里有该有的（ChatGPT 的线上不收温度与输出上限，Kimi 查不到收不收温度，不该有）；没设的模型一样也没有。
//   - 输出上限拉满（Kimi 的窗口等于输出上限）、窗口又调小：DSH 的目录里留得出压缩的余量，已有的会话切得过去。
//   - 人加的模型：Grok、Kimi 各编一个，OpenCode 从 addable 里挑一个，都列得出、答得出；会拿内容去训练的不用人加就列着。
//   - 用量：GET /usage 有数，插件重载之后还在。
//   - 坏设置：settings.json 里写满不合法的参数再重载，四条路由照样列、每个模型照样解析、答得出。
import { randomBytes } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ANSWER, installRedirect, seedNativeAccounts, vendorUpstream } from '../lib/d03.mjs'
import { config, endView, panelHttp, reloadModule, runningDshVersion, sayAndWait, stateDir, stateJson, until } from '../lib/inside.mjs'

export const meta = { id: 'd03-model-settings', title: '模型参数、人加的模型、用量统计；坏设置不拖垮路由', timeoutMs: 420_000 }

const ROUTES = { grok: 'forge-grok', chatgpt: 'forge-chatgpt-codex', kimi: 'forge-kimi', opencode: 'forge-opencode' }
const FAMILIES = /** @type {Array<keyof typeof ROUTES>} */ (Object.keys(ROUTES))
/** 确知收温度的两家：Grok 的线，与线上清单写明收的 OpenCode 模型。 */
const TEMPERATURE = ['grok', 'opencode']
const promptOf = (/** @type {string} */ name) => 'D03-PROMPT-' + name + ' {{not_a_variable}}'

/** @param {any} h */
export async function run(h) {
  const version = runningDshVersion()
  const c = config()
  const vendor = await vendorUpstream()
  const redirect = installRedirect(vendor.origin)
  const llm = h.service('llm')
  const http = panelHttp(h)

  await seedNativeAccounts(h)
  const listed = (/** @type {string} */ route) => llm.listProviders().some((/** @type {any} */ p) => p.id === route)
  await until(() => FAMILIES.every((name) => listed(ROUTES[name])), { timeoutMs: 30_000, what: '四条路由重新登记' })
  const api = h.ctx.get('forgeSubscription')
  for (const provider of ['kimi', 'opencode']) await api.credentialsSet({ provider, value: `sk-${provider}-FAKE-ms-` + randomBytes(12).toString('hex') })
  const runtimes = (await api.inventory()).providers.filter((/** @type {any} */ p) => p.id === 'agy').flatMap((/** @type {any} */ p) => p.accounts)
  h.check('盘点里没有这台机器上主人的官方 runtime 账号', runtimes.length === 0, runtimes)

  /** DSH 的目录里一条路由的模型，连同解析出来的几样。 @param {string} route */
  const catalog = async (route) => Promise.all((await llm.listModels(route)).map(async (/** @type {any} */ m) => {
    const info = await llm.resolveModelInfo(route, m.id).catch((/** @type {any} */ e) => ({ error: String(e?.message ?? e) }))
    return { id: m.id, name: m.name, contextWindow: info.context?.contextWindow ?? null, maxTokens: info.defaultMaxTokens ?? null, efforts: (info.reasoning?.efforts ?? []).map((/** @type {any} */ e) => e.id), defaultEffort: info.reasoning?.defaultEffort ?? null, error: info.error ?? null }
  }))
  const before = Object.fromEntries(await Promise.all(FAMILIES.map(async (name) => [name, await until(async () => { const list = await catalog(ROUTES[name]); return list.length > 0 ? list : null }, { timeoutMs: 30_000, intervalMs: 250, what: ROUTES[name] + ' 列出模型' })])))
  h.evidence('catalog-before', before)

  // ── 设参数 ──
  const models = { grok: before.grok[0].id, chatgpt: before.chatgpt[0].id, kimi: before.kimi[0].id, opencode: 'glm-5.3' }
  /** @type {Record<string, string>} */
  const efforts = {}
  for (const name of FAMILIES) {
    const row = before[name].find((/** @type {any} */ m) => m.id === models[name])
    // 挑一个与原来的缺省不同的档
    efforts[name] = row.efforts.find((/** @type {string} */ id) => id !== row.defaultEffort && id !== 'off') ?? row.defaultEffort
    const r = await http.post('/models/settings', { model: models[name], patch: { label: 'D03 ' + name, contextWindow: 100_000, defaultEffort: efforts[name], maxOutput: 4321, temperature: 0.25, prompt: promptOf(name) } })
    h.check(`POST /models/settings（${name}）：200，回整份目录`, r.status === 200 && r.body?.models?.modelSettings?.[models[name]]?.maxOutput === 4321, { status: r.status, settings: r.body?.models?.modelSettings, error: r.body?.error })
  }
  const bad = await http.post('/models/settings', { model: models.kimi, patch: { temperature: 7 } })
  h.check('越界回 400、写明', bad.status === 400 && /temperature/.test(bad.body?.error?.message ?? ''), bad)
  const page = await http.get('/models')
  h.evidence('models-page', page.body)
  const rowOf = (/** @type {string} */ name) => page.body.providers.find((/** @type {any} */ p) => p.id === name)?.models.find((/** @type {any} */ m) => m.id === models[/** @type {keyof typeof models} */ (name)])
  h.check('GET /models：四家的行都带真实的档位与哪几样参数管用；ChatGPT 没有温度与输出上限，Kimi 没有温度', FAMILIES.every((name) => { const s = rowOf(name)?.supports; return rowOf(name)?.efforts.length > 0 && s?.contextWindow && s.effort && s.prompt && s.maxOutput === (name !== 'chatgpt') && s.temperature === TEMPERATURE.includes(name) }), FAMILIES.map((name) => rowOf(name)))
  for (const name of FAMILIES) {
    const row = (await catalog(ROUTES[name])).find((/** @type {any} */ m) => m.id === models[name])
    h.check(`DSH 的目录（${ROUTES[name]}）：显示名、上下文、缺省档${name === 'chatgpt' ? '' : '、输出上限'}都跟着变`, row?.name === 'D03 ' + name && row.contextWindow === 100_000 && row.defaultEffort === efforts[name] && row.maxTokens === (name === 'chatgpt' ? null : 4321), { row, effort: efforts[name] })
  }

  /** 说一句，回这一轮与假上游收到的那个请求的正文。 @param {string} name @param {string} model @param {{ name: string, model: string } | null} [from] 先在这个模型上说一句，再切过来 */
  async function speak(name, model, from = null) {
    const { sessionId } = await h.createSession({ preset: 'standard', cwd: h.layout.work })
    if (from !== null) {
      ;(await h.agent(sessionId)).model.select({ provider: ROUTES[/** @type {keyof typeof ROUTES} */ (from.name)], model: from.model })
      await sayAndWait(h, sessionId, 'd03 settings: before the switch', { timeoutMs: 90_000 })
    }
    const mark = vendor.records.length
    ;(await h.agent(sessionId)).model.select({ provider: ROUTES[/** @type {keyof typeof ROUTES} */ (name)], model })
    const r = await sayAndWait(h, sessionId, 'd03 settings: reply with the fixed phrase', { timeoutMs: 90_000 })
    const posts = vendor.records.slice(mark).filter((/** @type {any} */ x) => x.vendor === name && x.method === 'POST')
    const files = readdirSync(join(c.resultsDir, 'bodies'))
    const bodies = posts.map((/** @type {any} */ x) => JSON.parse(readFileSync(join(c.resultsDir, 'bodies', /** @type {string} */ (files.find((f) => f.startsWith(`d03-${String(x.n).padStart(3, '0')}-`)))), 'utf8')))
    // 会话标题那种辅助请求也走同一条路由：主请求是带工具的那一个
    const body = bodies.find((/** @type {any} */ b) => (b.tools?.length ?? 0) > 0 || JSON.stringify(b).includes('additional_tools')) ?? bodies[0] ?? {}
    const text = JSON.stringify(body)
    const out = {
      model, end: endView(r.end), answered: r.text.includes(ANSWER[/** @type {keyof typeof ANSWER} */ (name)]), posts: posts.length, sentModel: body.model ?? null, temperature: body.temperature ?? null,
      maxTokens: body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens ?? null, effort: body.reasoning_effort ?? body.reasoning?.effort ?? body.thinking ?? null,
      prompts: FAMILIES.filter((other) => text.includes(promptOf(other))), anyPrompt: text.includes('D03-PROMPT-'),
    }
    h.evidence('speak-' + name + '-' + model, out)
    return out
  }

  // ── 请求 ──
  for (const name of FAMILIES) {
    const p = await speak(name, models[name])
    h.check(`${ROUTES[name]}：假上游收到的正文里有提示词（花括号照原样）${name === 'chatgpt' ? '，没有温度与输出上限' : name === 'kimi' ? '、输出上限，没有温度' : '、温度、输出上限'}`, p.answered && p.sentModel !== null && p.prompts.join() === name && p.temperature === (TEMPERATURE.includes(name) ? 0.25 : null) && p.maxTokens === (name === 'chatgpt' ? null : 4321), p)
    h.check(`${ROUTES[name]}：会话没选档，用的是设的缺省档`, JSON.stringify(p.effort).includes(efforts[name]), { effort: p.effort, set: efforts[name] })
  }
  const plain = await speak('opencode', 'glm-5.3-flash')
  h.check('没设过参数的模型：没有温度、没有别的模型的提示词', plain.answered && plain.temperature === null && !plain.anyPrompt, plain)

  // ── 输出上限拉满 ──
  for (const [what, patch, wanted] of /** @type {Array<[string, any, (window: number) => number]>} */ ([
    ['窗口照目录', { contextWindow: null, maxOutput: 100_000_000 }, (window) => Math.floor((window - 65_536) / 2)],
    ['窗口调到 100000', { contextWindow: 100_000, maxOutput: 65_536 }, () => 17_232],
  ])) {
    const set = await http.post('/models/settings', { model: models.kimi, patch })
    const row = (await catalog(ROUTES.kimi)).find((/** @type {any} */ m) => m.id === models.kimi)
    const p = await speak('kimi', models.kimi, { name: 'opencode', model: 'glm-5.3-flash' })
    h.check(`输出上限拉满（${what}）：DSH 的目录里留得出压缩的余量，已有的会话切得过来、答得出`, set.status === 200 && row?.maxTokens === wanted(row?.contextWindow) && p.answered && p.sentModel === models.kimi, { row, p })
  }

  // ── 人加的模型 ──
  const addable = page.body.providers.find((/** @type {any} */ p) => p.id === 'opencode')?.addable ?? []
  const custom = { grok: 'grok-d03-custom', kimi: 'kimi-d03-custom', ...(addable[0] === undefined ? {} : { opencode: addable[0].id }) }
  for (const [name, model] of Object.entries(custom)) {
    const added = await http.post('/models/custom', { provider: name, model, contextWindow: 131_072 })
    const route = ROUTES[/** @type {keyof typeof ROUTES} */ (name)]
    const row = await until(async () => (await catalog(route)).find((/** @type {any} */ m) => m.id === model), { timeoutMs: 15_000, what: model + ' 列出来' }).catch(() => null)
    const p = row === null ? null : await speak(name, model)
    h.check(`人加的模型（${name}：${model}）：DSH 里列得出、窗口照人填的、发得出`, added.status === 200 && row?.contextWindow === 131_072 && p?.answered === true && p.sentModel === model, { status: added.status, error: added.body?.error, row, p })
  }
  const training = (await catalog(ROUTES.opencode)).filter((/** @type {any} */ m) => m.id.includes('contributor'))
  const trained = training.length === 0 ? null : await speak('opencode', training[0].id)
  h.check('会拿内容去训练的模型：不用人加就列着，答得出；GET /models 里标着', training.length > 0 && trained?.answered === true && page.body.providers.find((/** @type {any} */ p) => p.id === 'opencode').models.some((/** @type {any} */ m) => m.id === training[0].id && m.training === true && m.enabled), { training, trained })
  const removed = await http.post('/models/custom', { provider: 'kimi', model: custom.kimi, remove: true })
  await until(async () => !(await llm.listModels(ROUTES.kimi)).some((/** @type {any} */ m) => m.id === custom.kimi), { timeoutMs: 15_000, what: '删掉的模型不再列' }).catch(() => {})
  h.check('删掉人加的模型：不再列', removed.status === 200 && !(await llm.listModels(ROUTES.kimi)).some((/** @type {any} */ m) => m.id === custom.kimi), { status: removed.status })

  // ── 总闸 ──
  await api.setAutoSwitch({ provider: 'kimi', enabled: true })
  const gate = await http.post('/settings/auto-switch', { enabled: false })
  const kimi = gate.body?.inventory?.providers.find((/** @type {any} */ p) => p.id === 'kimi')
  h.check('总闸关上：生效值是关、本家的开关还是开', gate.status === 200 && gate.body.autoSwitchAll === false && kimi?.autoSwitch === false && kimi.autoSwitchOwn === true, { status: gate.status, autoSwitch: kimi?.autoSwitch, own: kimi?.autoSwitchOwn })

  // ── 用量 ──
  const usage = await http.get('/usage?days=1')
  h.evidence('usage', usage)
  const counted = (/** @type {any} */ body) => FAMILIES.map((name) => body?.rows?.find((/** @type {any} */ r) => r.route === ROUTES[name] && r.model === models[name]) ?? null)
  h.check('GET /usage?days=1：四条路由都有次数与 token，没有失败', usage.status === 200 && typeof usage.body.since === 'string' && counted(usage.body).every((r) => r !== null && r.calls >= 1 && r.failed === 0 && r.input > 0 && r.output > 0), usage)
  const badDays = await http.get('/usage?days=3')
  h.check('GET /usage?days=3：400', badDays.status === 400, badDays)

  // ── 坏设置 ──
  const junk = { label: 7, contextWindow: 5, defaultEffort: 'no-such-effort', maxOutput: 'lots', temperature: 'hot', prompt: { a: 1 } }
  const file = join(stateDir(h), 'settings.json')
  writeFileSync(file, JSON.stringify({ ...stateJson(h, 'settings.json'), autoSwitchAll: 'maybe', modelMappings: { kimi: 'x', grok: { a: 5 } }, modelSettings: { ...Object.fromEntries(FAMILIES.map((name) => [models[name], junk])), other: 'junk' } }, null, 2) + '\n')
  await reloadModule(h, { idleMs: 603_000 })
  await until(() => FAMILIES.every((name) => listed(ROUTES[name])), { timeoutMs: 30_000, what: '重载之后四条路由重新登记' })
  for (const name of FAMILIES) {
    const after = await until(async () => { const list = await catalog(ROUTES[name]); return list.length > 0 ? list : null }, { timeoutMs: 30_000, intervalMs: 250, what: ROUTES[name] + ' 列出模型' }).catch(() => [])
    const pick = (/** @type {any[]} */ list) => list.find((/** @type {any} */ m) => m.id === models[name])
    h.check(`坏设置下 ${ROUTES[name]} 照样列、每个模型都解析得出，值是目录的`, after.length > 0 && after.every((/** @type {any} */ m) => m.error === null) && JSON.stringify(pick(after)) === JSON.stringify(pick(before[name])), { before: pick(before[name]), after })
  }
  const still = await speak('kimi', models.kimi)
  h.check('坏设置下照样答得出，没有温度、没有提示词', still.answered && still.temperature === null && !still.anyPrompt, still)
  const later = await http.get('/usage?days=7')
  h.check('用量：插件重载之后还在，还在往上加', counted(later.body)[2]?.calls > counted(usage.body)[2]?.calls && counted(later.body)[0]?.calls >= counted(usage.body)[0]?.calls, { before: counted(usage.body), after: counted(later.body) })

  h.check('没有一个请求真的去了外面', redirect.seen.passed.length === 0 || !redirect.seen.passed.some((/** @type {string} */ url) => /opencode|kimi|grok|x\.ai|chatgpt|openai/.test(url)), { passed: redirect.seen.passed })
  return { version }
}
