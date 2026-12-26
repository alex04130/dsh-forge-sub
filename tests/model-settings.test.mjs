// 人给模型设的参数（core/model-settings.js、providers/model-settings.js）与「模型与提供商」页的宿主接口（host/service.js 的 panel）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MIN_CONTEXT_WINDOW, actualModelOf, localModelsOf, mappingsOf, modelSettingsOf, patchModelSettings, settingsFor } from '../core/model-settings.js'
import { FAMILIES, FAMILY_MASCOTS, familyOf, mascotsOfFamilies } from '../core/models.js'
import { KEY_PROVIDERS } from '../providers/key/index.js'
import { MASCOTS } from '../core/ids.js'
import { modelPrompt, withModelSettings } from '../providers/model-settings.js'
import { createKimiLocals, kimiCatalog } from '../providers/kimi/adapter.js'
import { resolvedInfo as chatgptInfo, windowGuessed } from '../providers/chatgpt/adapter.js'
import { KIMI_TEMPERATURE_MODELS } from '../providers/kimi/family.js'
import { DshPiInner } from '../providers/kimi/dsh-pi.js'
import { createFakeDshPi } from './fakes/fake-dsh-pi.js'
import { kimiService } from './kimi-harness.mjs'

const ROUTE = 'forge-grok'
const EFFORTS = [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }]
const info = (over = {}) => ({ provider: ROUTE, id: 'm', name: 'M', inputModalities: ['text'], context: { contextWindow: 500_000 }, defaultMaxTokens: 64_000, reasoning: { efforts: EFFORTS, defaultEffort: 'low' }, ...over })

/** 一个假适配器：resolve(model) 给模型信息，记下 stream 收到的请求。 */
function wrapped(file, over = {}) {
  const seen = []
  const adapter = {
    providerInfo: (id) => ({ id, name: id }),
    listModels: async () => [{ provider: ROUTE, id: 'm', name: 'M', inputModalities: ['text'] }],
    resolveModel: async (_provider, model) => (over.resolve ?? (() => info()))(model),
    prepareCall: async (_provider, model) => ({ model: (over.resolve ?? (() => info()))(model), stream: (request) => { seen.push(['prepared', request]); return [] } }),
    stream: (request) => { seen.push(['direct', request]); return [] },
    dispose: () => 'disposed',
  }
  const warned = []
  const tuned = withModelSettings(adapter, { provider: 'grok', settings: typeof file === 'function' ? file : () => file, logger: { warn: (...args) => warned.push(args) }, ...over.options })
  return { tuned, seen, warned, adapter }
}

test('外包层：上下文、缺省档、输出上限、显示名、温度都落下去；别的方法原样；请求自己给了温度就不动', async () => {
  const file = { modelSettings: { m: { label: '我的', contextWindow: 200_000, defaultEffort: 'high', maxOutput: 9_000, temperature: 0.3 } } }
  const { tuned, seen } = wrapped(file)
  const expected = info({ name: '我的', context: { contextWindow: 200_000 }, defaultMaxTokens: 9_000, reasoning: { efforts: EFFORTS, defaultEffort: 'high' } })
  assert.deepEqual(await tuned.resolveModel(ROUTE, 'm'), expected)
  const prepared = await tuned.prepareCall(ROUTE, 'm')
  assert.deepEqual(prepared.model, expected)
  assert.deepEqual((await tuned.listModels(ROUTE)).map((model) => [model.id, model.name]), [['m', '我的']])
  assert.deepEqual([tuned.dispose(), tuned.providerInfo('x').id], ['disposed', 'x'])
  const messages = [{}]
  const frozen = Object.freeze({ provider: ROUTE, model: 'm', messages })
  prepared.stream(frozen)
  tuned.stream({ provider: ROUTE, model: 'm', temperature: 1 })
  assert.equal(seen[0][1].temperature, 0.3)
  assert.equal(seen[0][1].messages, messages)
  assert.ok(Object.isFrozen(seen[0][1]))
  assert.equal(seen[1][1].temperature, 1)
})

test('外包层：夹到真实范围；不是这个模型的档位、坏的值、读设置出错都照目录的值，绝不抛；没有设置时请求就是原来那个对象', async () => {
  const cases = [
    [{ contextWindow: 900_000, maxOutput: 70_000 }, info()],
    [{ defaultEffort: 'max' }, info()],
    [{ contextWindow: 10, maxOutput: -1, temperature: 'hot', label: '', defaultEffort: {}, prompt: 3 }, info()],
    ['broken', info()], [null, info()],
  ]
  for (const [settings, expected] of cases) {
    const { tuned } = wrapped({ modelSettings: { m: settings } })
    assert.deepEqual(await tuned.resolveModel(ROUTE, 'm'), expected, JSON.stringify(settings))
  }
  for (const file of [null, {}, { modelSettings: [] }, { modelSettings: 'x', modelMappings: 7 }]) assert.deepEqual(await wrapped(file).tuned.resolveModel(ROUTE, 'm'), info())
  const broken = wrapped(() => { throw new Error('读不出') })
  assert.deepEqual(await broken.tuned.resolveModel(ROUTE, 'm'), info())
  assert.equal((await broken.tuned.listModels(ROUTE)).length, 1)
  const request = { provider: ROUTE, model: 'm' }
  broken.tuned.stream(request)
  assert.equal(broken.seen[0][1], request)
  assert.equal(broken.warned.length, 1, '只记一行')
  // 设置文件打不开也照样列、照样解析
  const never = wrapped(null, { options: { ready: async () => { throw new Error('打不开') } } })
  assert.deepEqual(await never.tuned.resolveModel(ROUTE, 'm'), info())
  // 真实窗口本来就比下限小：设了也不会变大
  const small = wrapped({ modelSettings: { m: { contextWindow: MIN_CONTEXT_WINDOW } } }, { resolve: () => info({ context: { contextWindow: 32_000 } }) })
  assert.equal((await small.tuned.resolveModel(ROUTE, 'm')).context.contextWindow, 32_000)
  // 适配器自己抛的原样抛出
  const failing = wrapped({}, { resolve: () => { throw Object.assign(new Error('x'), { code: 'NO_ADAPTER' }) } })
  await assert.rejects(failing.tuned.resolveModel(ROUTE, 'm'), { code: 'NO_ADAPTER' })
})

test('外包层：ChatGPT 不收输出上限与温度，设了也不写；不收温度的模型不补；key 池路由的真实上限另给', async () => {
  const file = { modelSettings: { m: { maxOutput: 9_000, temperature: 0.3 } } }
  const plain = info({ defaultMaxTokens: undefined })
  const chatgpt = wrapped(file, { resolve: () => plain, options: { sampling: false } })
  assert.deepEqual(await chatgpt.tuned.resolveModel(ROUTE, 'm'), plain)
  chatgpt.tuned.stream({ model: 'm' })
  assert.equal('temperature' in chatgpt.seen[0][1], false)
  const picky = wrapped(file, { options: { supportsTemperature: () => false } })
  picky.tuned.stream({ model: 'm' })
  assert.equal('temperature' in picky.seen[0][1], false)
  const unsure = wrapped(file, { options: { supportsTemperature: () => undefined } })
  unsure.tuned.stream({ model: 'm' })
  assert.equal('temperature' in unsure.seen[0][1], false, '不确知收就不发')
  const keyed = wrapped(file, { resolve: () => plain, options: { limits: () => ({ maxOutput: 5_000 }) } })
  assert.equal((await keyed.tuned.resolveModel(ROUTE, 'm')).defaultMaxTokens, 5_000)
})

test('外包层：人加的模型由它列出来（只列此刻能用的），窗口照人填的；参数再夹到人填的窗口里', async () => {
  const file = { localModels: { grok: [{ id: 'mine', contextWindow: 300_000 }, { id: 'off' }, { id: 'm' }, { nope: 1 }] }, modelSettings: { mine: { contextWindow: 400_000 } } }
  const { tuned } = wrapped(file, { resolve: (id) => ({ provider: ROUTE, id, name: id, inputModalities: ['text'] }), options: { usableLocals: async (ids) => ids.filter((id) => id !== 'off') } })
  assert.deepEqual((await tuned.listModels(ROUTE)).map((model) => model.id), ['m', 'mine'])
  assert.deepEqual((await tuned.resolveModel(ROUTE, 'mine')).context, { contextWindow: 300_000 })
  const failing = wrapped(file, { options: { usableLocals: async () => { throw new Error('x') } } })
  assert.deepEqual((await failing.tuned.listModels(ROUTE)).map((model) => model.id), ['m'])
})

test('外包层：输出上限给 DSH 的压缩与对话留出余量（至多占 窗口 − 65536 的一半），只在人设过时动；留不出就不写', async () => {
  const bare = { ...info() }
  delete bare.defaultMaxTokens
  const cases = [
    // [人设的, 目录的窗口, 目录的 defaultMaxTokens, 内层说的真实上限, 该交出的窗口, 该交出的输出上限]
    ['窗口等于输出上限，拉到右端', { maxOutput: 1_048_576 }, 1_048_576, undefined, 1_048_576, 1_048_576, 491_520],
    ['窗口等于输出上限，小窗口', { maxOutput: 262_144 }, 262_144, undefined, 262_144, 262_144, 98_304],
    ['两样都设', { contextWindow: 100_000, maxOutput: 65_536 }, 1_048_576, undefined, 1_048_576, 100_000, 17_232],
    ['两样都设，放得下', { contextWindow: 200_000, maxOutput: 9_000 }, 1_048_576, undefined, 1_048_576, 200_000, 9_000],
    ['只调小上下文，目录自带上限', { contextWindow: 100_000 }, 500_000, 64_000, undefined, 100_000, 17_232],
    ['只调小上下文，目录没有上限', { contextWindow: 100_000 }, 500_000, undefined, 32_000, 100_000, undefined],
    ['一点也留不出', { contextWindow: MIN_CONTEXT_WINDOW, maxOutput: 4_000 }, 500_000, 64_000, undefined, MIN_CONTEXT_WINDOW, undefined],
    ['没设这两样：目录的一个不动', { label: 'x' }, 500_000, 500_000, undefined, 500_000, 500_000],
  ]
  for (const [what, settings, window, declared, maxOutput, wantWindow, wantOutput] of cases) {
    const { tuned } = wrapped({ modelSettings: { m: settings } }, {
      resolve: () => ({ ...bare, context: { contextWindow: window }, ...(declared === undefined ? {} : { defaultMaxTokens: declared }) }), options: { limits: () => ({ contextWindow: window, maxOutput }) },
    })
    const got = await tuned.resolveModel(ROUTE, 'm')
    assert.deepEqual([got.context.contextWindow, got.defaultMaxTokens, 'defaultMaxTokens' in got], [wantWindow, wantOutput, wantOutput !== undefined], what)
    if (wantOutput !== undefined && settings.label === undefined) assert.ok(wantWindow - wantOutput - 65_536 >= wantOutput, what)
  }
})

test('外包层：人加的模型目录里也有时，以目录的窗口为准；目录不认得（Grok 没有窗口、ChatGPT 给的是猜的）才照人填的', async () => {
  const file = { localModels: { grok: [{ id: 'm', contextWindow: 900_000 }] } }
  const both = wrapped(file, { options: { usableLocals: async (ids) => ids } })
  assert.deepEqual(await both.tuned.resolveModel(ROUTE, 'm'), info())
  assert.deepEqual((await both.tuned.prepareCall(ROUTE, 'm')).model.context, { contextWindow: 500_000 })
  const chatgpt = (row) => wrapped(file, { resolve: (id) => chatgptInfo('forge-chatgpt-codex', id, row), options: { usableLocals: async (ids) => ids, sampling: false, windowGuessed } })
  assert.equal((await chatgpt(undefined).tuned.resolveModel(ROUTE, 'm')).context.contextWindow, 900_000)
  assert.equal((await chatgpt({ id: 'm', name: 'M', contextWindow: 400_000 }).tuned.resolveModel(ROUTE, 'm')).context.contextWindow, 400_000)
})

test('映射只决定用哪份参数：请求名、DSH 看到的 id 都不变；没写是同名；每次现读', async () => {
  const file = { modelSettings: { real: { label: '真名', temperature: 0.1 }, m: { label: '同名' } }, modelMappings: { grok: { m: 'real' }, kimi: { m: 'other' } } }
  const { tuned, seen } = wrapped(file)
  const resolved = await tuned.resolveModel(ROUTE, 'm')
  assert.deepEqual([resolved.id, resolved.name], ['m', '真名'])
  tuned.stream({ model: 'm' })
  assert.deepEqual([seen[0][1].model, seen[0][1].temperature], ['m', 0.1])
  delete file.modelMappings.grok
  assert.equal((await tuned.resolveModel(ROUTE, 'm')).name, '同名')
  assert.deepEqual([actualModelOf(file, 'kimi', 'm'), actualModelOf(file, 'kimi', '__proto__'), actualModelOf(file, 'constructor', 'm')], ['other', '__proto__', 'm'])
  assert.deepEqual(settingsFor(file, 'kimi', 'm'), {})
})

test('初始提示词：只给本模块路由上设了的模型，别的、读不出都是空串；花括号照原样', () => {
  const routes = { 'forge-kimi': 'kimi' }
  const file = { modelSettings: { k: { prompt: '说 {{中文}}' } }, modelMappings: { kimi: { alias: 'k' } } }
  assert.equal(modelPrompt({ provider: 'forge-kimi', model: 'k' }, routes, file), '说 {{中文}}')
  assert.equal(modelPrompt({ provider: 'forge-kimi', model: 'alias' }, routes, file), '说 {{中文}}')
  for (const selection of [undefined, null, {}, { provider: 'kimi-coding', model: 'k' }, { provider: 'forge-kimi', model: 'x' }, { provider: 'toString', model: 'k' }]) assert.equal(modelPrompt(selection, routes, file), '', JSON.stringify(selection))
  assert.equal(modelPrompt({ provider: 'forge-kimi', model: 'k' }, routes, null), '')
})

test('改参数：null 删这一项，删空了整条拿掉；越界、不认识的键抛 400 而且一项也不改；坏的旧值顺手去掉', () => {
  const file = { modelSettings: { a: { temperature: 1, junk: 1, maxOutput: 'x' }, b: 'bad' } }
  assert.deepEqual(modelSettingsOf(file), { a: { temperature: 1 } })
  assert.deepEqual(patchModelSettings(file, 'a', { label: 'A', temperature: null }), { a: { label: 'A' } })
  assert.deepEqual(patchModelSettings(file, 'a', { temperature: null }), {})
  for (const patch of [undefined, {}, [], { speed: 1 }, { temperature: 2.1 }, { temperature: NaN }, { contextWindow: 65_536 }, { contextWindow: 1.5e5 + 0.5 }, { maxOutput: 0 }, { label: ' ' }, { label: 'x'.repeat(81) }, { defaultEffort: 'a b' }, { prompt: '' }, { label: '好', temperature: -1 }, JSON.parse('{"__proto__":1}')]) {
    assert.throws(() => patchModelSettings(file, 'a', patch), { code: 'BAD_REQUEST' }, JSON.stringify(patch))
  }
  assert.deepEqual(localModelsOf({ localModels: { kimi: [{ id: 'x', contextWindow: 1 }, { id: 'x' }, null, { id: ' y' }] } }, 'kimi'), [{ id: 'x' }])
  assert.deepEqual(mappingsOf({ modelMappings: { kimi: { a: 'b', c: 'c', d: 3 } } }, 'kimi'), { a: 'b' })
})

test('大系列：十个加其他', () => {
  const cases = { 'deepseek-v4-pro': 'deepseek', 'gpt-6-luna': 'gpt', 'codex-mini': 'gpt', 'claude-opus-5-5-high': 'claude', 'gemini-4-neon-high': 'gemini', 'kimi-for-coding': 'kimi', 'grok-4.7': 'grok', 'glm-5.3-flash': 'glm', 'qwen4-max': 'qwen', 'minimax-m4': 'minimax', 'mimo-v3': 'mimo', 'hy4': 'other', 'beam-contributor': 'other' }
  for (const [id, family] of Object.entries(cases)) assert.equal(familyOf(id), family, id)
  assert.ok(Object.values(cases).every((family) => FAMILIES.includes(family)))
})

// ── Kimi：人加的模型进内层 ──

test('Kimi 人加的模型：照目录里那个的样子收进内层，列得出、解析得出；拿掉设置就没了；目录带上限与推理档', async () => {
  const fake = createFakeDshPi()
  const inner = new DshPiInner({ ...fake.parts, pool: 'key', route: 'forge-kimi', logger: { warn() {} }, fetch: () => async () => { throw new Error('不联网') } })
  const state = { ok: true, inner, versions: { dshPi: 'x', piAi: 'y' }, warnings: [], stats: () => inner.stats() }
  const before = (await inner.listModels('forge-kimi')).length
  let list = [{ id: 'kimi-next', contextWindow: 131_072 }]
  const locals = createKimiLocals({ inner: async () => state, locals: () => list })
  await locals.ensure('nope')
  assert.equal((await inner.listModels('forge-kimi')).length, before)
  await locals.ensure('kimi-next')
  assert.equal((await inner.resolveModel('forge-kimi', 'kimi-next')).id, 'kimi-next')
  const { models } = await kimiCatalog(state)
  const row = models.find((model) => model.id === 'kimi-next')
  assert.equal(row.contextWindow, 131_072)
  assert.equal(row.maxOutput, null, '照抄来的输出上限不当成它的真实值')
  assert.ok(models.filter((model) => model.id !== 'kimi-next').every((model) => model.maxOutput > 0))
  assert.ok(Array.isArray(row.efforts))
  // 确知收温度的才是 true：现在一个也没有
  assert.deepEqual([...KIMI_TEMPERATURE_MODELS, ...models.filter((model) => model.supportsTemperature !== false)], [])
  // 设置里没有窗口的那一条不拼（不拿别的模型的窗口顶替）
  list = [{ id: 'kimi-next', contextWindow: 131_072 }, { id: 'kimi-bare' }]
  await locals.settingsChanged()
  assert.deepEqual(inner.describeModels().filter((model) => !model.id.startsWith('kimi-for') && model.id.startsWith('kimi-')).map((model) => [model.id, model.contextWindow]), [['kimi-next', 131_072]])
  assert.equal(await locals.settingsChanged(), false, '没变就不换表')
  list = []
  assert.equal(await locals.settingsChanged(), true)
  assert.equal((await inner.listModels('forge-kimi')).length, before)
  assert.equal(await createKimiLocals({ inner: async () => ({ ok: false, reason: 'x' }), locals: () => list }).settingsChanged(), false)
})

// ── 宿主接口 ──

const row = (id, over = {}) => ({ id, label: id.toUpperCase(), contextWindow: 200_000, maxOutput: 32_000, efforts: ['low', 'high'], defaultEffort: 'low', supportsTemperature: true, ...over })
const ownRoutes = ['forge-kimi', 'forge-opencode', 'forge-grok', 'forge-chatgpt-codex']
const settingsFile = (over) => ({ version: 1, autoSwitch: {}, disabledModels: {}, limits: {}, allowlist: {}, localModels: {}, ...over })
async function pageService(t, over = {}) {
  const online = { models: [row('glm-5.3', { monthlyUsage: { go: 200 }, supportsTemperature: false }), row('beam', { training: true })], addable: [{ id: 'glm-5.4' }] }
  const h = await kimiService(t, { ...over, deps: { ownRoutes, promptSupported: () => true, keyRoutes: {
    kimi: { route: 'forge-kimi', catalog: async () => ({ models: [row('kimi-for-coding')] }) },
    opencode: { route: 'forge-opencode', catalog: async () => over.online?.() ?? online },
  }, ...over.deps } })
  return { ...h, get panel() { return h.service.panel }, get state() { return h.state }, reload: h.reload, of: (models, provider) => models.providers.find((entry) => entry.id === provider) }
}

test('GET /models：每行带大系列、实际模型、档位、哪几样参数管用、是不是人加的；目录的值不混进人设的，人设的在顶层', async (t) => {
  const h = await pageService(t, { files: { settings: settingsFile({ modelSettings: { glm: { temperature: 0.5 } }, modelMappings: { opencode: { 'glm-5.3': 'glm' } }, localModels: { grok: [{ id: 'grok-x', contextWindow: 100_000 }], chatgpt: [{ id: 'gpt-x' }] } }) } })
  const models = await h.api.models()
  const [glm, beam] = h.of(models, 'opencode').models
  assert.deepEqual([glm.family, glm.actualModel, glm.efforts, glm.defaultEffort, glm.maxOutput, glm.custom, glm.monthlyUsage], ['glm', 'glm', ['low', 'high'], 'low', 32_000, false, { go: 200 }])
  assert.deepEqual(glm.supports, { label: true, contextWindow: true, effort: true, maxOutput: true, temperature: false, prompt: true })
  assert.deepEqual([beam.training, beam.enabled, beam.family, 'training' in glm], [true, true, 'other', false])
  assert.deepEqual(models.modelSettings, { glm: { temperature: 0.5 } })
  const [grok] = h.of(models, 'grok').models
  assert.deepEqual([grok.id, grok.custom, grok.source, grok.supports], ['grok-x', true, 'local', { label: true, contextWindow: true, effort: false, maxOutput: true, temperature: true, prompt: true }])
  assert.deepEqual(h.of(models, 'chatgpt').models[0].supports, { label: true, contextWindow: true, effort: false, maxOutput: false, temperature: false, prompt: true })
  // key 池路由确知收温度才画；目录读不到、只剩人加的那一行时不知道收不收
  const unsure = await pageService(t, { files: { settings: settingsFile({ localModels: { kimi: [{ id: 'k9', contextWindow: 100_000 }] } }) }, deps: { keyRoutes: { kimi: { route: 'forge-kimi', catalog: async () => ({ error: '读不到' }) } } } })
  assert.equal(unsure.of(await unsure.api.models(), 'kimi').models[0].supports.temperature, false)
  // 没有本模块的路由：哪样都不管用
  const bare = await pageService(t, { deps: { ownRoutes: [], keyRoutes: { kimi: { route: 'forge-kimi', catalog: async () => ({ models: [row('kimi-for-coding')] }) } } } })
  assert.deepEqual(Object.values(bare.of(await bare.api.models(), 'kimi').models[0].supports), [false, false, false, false, false, false])
  // 订阅桥开着：claude 的启停照办（enforcedOn 不空），但桥没有包参数层，哪样参数都不照办，连显示名也是
  const bridged = await pageService(t, { deps: { ownRoutes: [...ownRoutes, 'forge-claude'], bridgeClaudeEnabled: () => true }, files: { settings: settingsFile({ localModels: { claude: [{ id: 'claude-x', contextWindow: 200_000 }] } }) } })
  const claude = bridged.of(await bridged.api.models(), 'claude')
  assert.deepEqual([claude.enforcedOn, claude.models[0].id, Object.values(claude.models[0].supports).some(Boolean)], [['forge-claude'], 'claude-x', false])
})

test('旧的 settings.json 照读；坏的可选字段当没有，不让整份作废', async (t) => {
  const old = await pageService(t, { files: { settings: settingsFile({ autoSwitch: { kimi: true } }) } })
  assert.deepEqual((await old.api.models()).modelSettings, {})
  assert.deepEqual([old.state.autoSwitch('kimi'), old.state.autoSwitchAll()], [true, true])
  const bad = await pageService(t, { files: { settings: settingsFile({ autoSwitch: { kimi: true }, disabledModels: { kimi: ['x'] }, autoSwitchAll: 'no', modelSettings: 5, modelMappings: [1], localModels: { kimi: 'x' } }) } })
  assert.deepEqual((await bad.api.models()).modelSettings, {})
  assert.deepEqual([bad.state.autoSwitch('kimi'), bad.state.settings.get().disabledModels, bad.state.warnings()], [true, { kimi: ['x'] }, []])
  await bad.panel.setModelSettings({ model: 'a', patch: { temperature: 1 } })
  await bad.panel.setModelMapping({ provider: 'kimi', request: 'a', model: 'b' })
  assert.deepEqual([bad.state.settings.get().modelSettings, bad.state.settings.get().modelMappings], [{ a: { temperature: 1 } }, { kimi: { a: 'b' } }])
})

test('POST /models/settings、/models/mapping：存下来、重启还在、四条路由都通知；恢复同名就删掉那条', async (t) => {
  const h = await pageService(t)
  h.notified.length = 0
  const saved = await h.panel.setModelSettings({ model: 'glm-5.3', patch: { label: 'G', contextWindow: 100_000 } })
  assert.deepEqual([saved.ok, saved.models.modelSettings], [true, { 'glm-5.3': { label: 'G', contextWindow: 100_000 } }])
  assert.deepEqual([...h.notified].sort(), ['chatgpt', 'grok', 'kimi', 'opencode'])
  await assert.rejects(h.panel.setModelSettings({ model: 'glm-5.3', patch: { temperature: 9 } }), { code: 'BAD_REQUEST', message: /temperature/ })
  await assert.rejects(h.panel.setModelSettings({ patch: { temperature: 1 } }), { code: 'BAD_REQUEST' })
  const mapped = await h.panel.setModelMapping({ provider: 'opencode', request: 'glm-5.3', model: 'glm' })
  assert.equal(h.of(mapped.models, 'opencode').models[0].actualModel, 'glm')
  await h.reload()
  assert.deepEqual([h.state.settings.get().modelMappings, h.state.settings.get().modelSettings], [{ opencode: { 'glm-5.3': 'glm' } }, { 'glm-5.3': { label: 'G', contextWindow: 100_000 } }])
  for (const model of [null, 'glm-5.3']) {
    await h.panel.setModelMapping({ provider: 'opencode', request: 'glm-5.3', model: 'glm' })
    await h.panel.setModelMapping({ provider: 'opencode', request: 'glm-5.3', model })
    assert.deepEqual(h.state.settings.get().modelMappings, {})
  }
  for (const body of [{ provider: 'opencode', request: 'a' }, { provider: 'opencode', model: 'a' }, { provider: 'opencode', request: 'a', model: 3 }]) await assert.rejects(h.panel.setModelMapping(body), { code: 'BAD_REQUEST' }, JSON.stringify(body))
  await assert.rejects(h.panel.setModelMapping({ provider: 'nope', request: 'a', model: 'b' }), { code: 'UNKNOWN_PROVIDER' })
})

test('POST /models/custom：加得上、重名与不能加的家拒绝；OpenCode 只收线上清单里有的；删掉时映射与停用记录一起删', async (t) => {
  let online
  const h = await pageService(t, { online: () => online })
  const added = await h.panel.setCustomModel({ provider: 'grok', model: 'grok-x', contextWindow: 131_072 })
  assert.deepEqual(h.of(added.models, 'grok').models.map((model) => [model.id, model.custom, model.contextWindow]), [['grok-x', true, 131_072]])
  await assert.rejects(h.panel.setCustomModel({ provider: 'grok', model: 'grok-x' }), { code: 'BAD_REQUEST', message: /已经有/ })
  await assert.rejects(h.panel.setCustomModel({ provider: 'kimi', model: 'kimi-for-coding' }), { code: 'BAD_REQUEST', message: /已经有/ })
  await assert.rejects(h.panel.setCustomModel({ provider: 'kimi', model: 'kimi-next' }), { code: 'BAD_REQUEST', message: /contextWindow/ })
  assert.equal(h.state.settings.get().localModels.kimi, undefined)
  await assert.rejects(h.panel.setCustomModel({ provider: 'grok', model: 'y', contextWindow: 1000 }), { code: 'BAD_REQUEST', message: /contextWindow/ })
  await assert.rejects(h.panel.setCustomModel({ provider: 'deepseek', model: 'y' }), { code: 'ACTION_UNSUPPORTED' })
  await assert.rejects(h.panel.setCustomModel({ provider: 'opencode', model: 'glm-9' }), { code: 'BAD_REQUEST', message: /线上清单/ })
  await h.panel.setCustomModel({ provider: 'opencode', model: 'glm-5.4' })
  online = { error: '线上读不到', fallback: [row('glm-5.3')] }
  await assert.rejects(h.panel.setCustomModel({ provider: 'opencode', model: 'glm-9' }), { message: /线上读不到/ })
  await h.panel.setModelMapping({ provider: 'grok', request: 'grok-x', model: 'grok' })
  await h.api.setModel({ provider: 'grok', model: 'grok-x' }, false)
  await h.panel.setCustomModel({ provider: 'grok', model: 'grok-x', remove: true })
  const file = h.state.settings.get()
  assert.deepEqual([file.localModels, file.modelMappings, file.disabledModels], [{ opencode: [{ id: 'glm-5.4' }] }, {}, {}])
  await assert.rejects(h.panel.setCustomModel({ provider: 'grok', model: 'grok-x', remove: true }), { code: 'NOT_FOUND' })
})

test('POST /models/enable、disable：旧形状照旧；一批只写一次盘；有一个不合法就一个也不改', async (t) => {
  const h = await pageService(t)
  let writes = 0
  const update = h.state.settings.update
  h.state.settings.update = (fn) => { writes += 1; return update(fn) }
  const targets = [{ provider: 'kimi', model: 'kimi-for-coding' }, { provider: 'opencode-go', model: 'glm-5.3' }]
  const off = await h.api.setModel({ targets }, false)
  assert.deepEqual([writes, off.enabled, off.targets[1].provider, h.state.settings.get().disabledModels], [1, false, 'opencode', { kimi: ['kimi-for-coding'], opencode: ['glm-5.3'] }])
  const one = await h.api.setModel({ provider: 'kimi', model: 'kimi-for-coding' }, true)
  assert.deepEqual([one.provider, one.model, one.enabled, 'targets' in one], ['kimi', 'kimi-for-coding', true, false])
  for (const bad of [[], 'x', [{ provider: 'kimi', model: 'a' }, { provider: 'kimi' }]]) await assert.rejects(h.api.setModel({ targets: bad }, false), { code: 'BAD_REQUEST' })
  assert.deepEqual(h.state.settings.get().disabledModels, { opencode: ['glm-5.3'] })
})

test('总闸：关着时哪家都不换，盘点里生效值、本家的开关、总闸分开写；打开又照本家的', async (t) => {
  const h = await pageService(t, { files: { settings: settingsFile({ autoSwitch: { kimi: true } }) } })
  const view = (inventory) => { const kimi = inventory.providers.find((provider) => provider.id === 'kimi'); return [inventory.autoSwitchAll, kimi.autoSwitch, kimi.autoSwitchOwn, inventory.autoSwitch.kimi] }
  assert.deepEqual(view(await h.api.inventory()), [true, true, true, true])
  const off = await h.panel.setAutoSwitchAll({ enabled: false })
  assert.deepEqual([off.autoSwitchAll, view(off.inventory), h.state.autoSwitch('kimi')], [false, [false, false, true, false], false])
  // 关着总闸时改本家的：存得下，生效值仍是关
  const own = await h.api.setAutoSwitch({ provider: 'grok', enabled: true })
  assert.deepEqual([own.autoSwitch, own.autoSwitchOwn], [false, true])
  await h.reload()
  assert.deepEqual(view((await h.panel.setAutoSwitchAll({ enabled: true })).inventory), [true, true, true, true])
  await assert.rejects(h.panel.setAutoSwitchAll({}), { code: 'BAD_REQUEST' })
})

test('GET /usage：每行补上家、实际模型、大系列；没有记录是 since: null；days 只收 1、7、30', async (t) => {
  const reads = []
  const counts = { calls: 1, failed: 0, noUsage: 0, input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 }
  const h = await pageService(t, { files: { settings: settingsFile({ modelMappings: { kimi: { k: 'glm-5.3' } } }) }, deps: { usage: { read: async (days) => { reads.push(days); return { since: 0, days, from: '1970-01-01', rows: [{ route: 'forge-kimi', model: 'k', ...counts }, { route: 'elsewhere', model: 'qwen4', ...counts }] } } } } })
  const usage = await h.panel.usage({ days: '7' })
  assert.deepEqual([usage.since, usage.days, usage.rows.map((entry) => [entry.route, entry.provider, entry.actualModel, entry.family])], ['1970-01-01T00:00:00.000Z', 7, [['forge-kimi', 'kimi', 'glm-5.3', 'glm'], ['elsewhere', null, 'qwen4', 'qwen']]])
  await h.panel.usage({})
  assert.deepEqual(reads, [7, 1])
  for (const days of ['2', 'x', '']) await assert.rejects(h.panel.usage({ days }), { code: 'BAD_REQUEST' }, days)
  const none = await pageService(t)
  assert.deepEqual(await none.panel.usage({ days: '30' }), { since: null, days: 30, rows: [] })
})

test('系列 → 小人：每个小人都认得；没有小人的系列不算；照小人的次序、不重复', () => {
  assert.ok(Object.keys(FAMILY_MASCOTS).every((family) => FAMILIES.includes(family)))
  assert.deepEqual([...Object.values(FAMILY_MASCOTS)].sort(), [...MASCOTS].sort())
  assert.deepEqual(mascotsOfFamilies(['glm', 'qwen', 'deepseek', 'glm', 'other', 'kimi', 'toString']), ['whale', 'kimi', 'fox'])
  assert.deepEqual(mascotsOfFamilies(['qwen', 'minimax', 'mimo', 'other']), [])
})

test('OpenCode 的额度归到哪几个小人名下：照启用着的模型的系列，启停、归到、人加的都当场跟着变；定不出来退回 whale', async (t) => {
  /** @type {() => string[] | null} */
  let modelIds = () => ['glm-5.3', 'deepseek-v4.1-flash', 'qwen4-coder']
  const boot = (over = {}) => pageService(t, { secrets: { [KEY_PROVIDERS.opencode.credentialRefs[0]]: 'sk-FAKE-opencode' }, deps: { keyRoutes: { opencode: { route: 'forge-opencode', catalog: async () => ({ models: [] }), modelIds: () => modelIds() } } }, ...over })
  const h = await boot()
  const seen = async () => { const entry = (await h.api.inventory()).providers.find((provider) => provider.id === 'opencode'); return [entry.attributedTo, entry.attributedMascots] }
  const both = ['whale', ['whale', 'fox']]
  assert.deepEqual(await seen(), both, '两个系列都开')
  await h.api.setModel({ provider: 'opencode', model: 'deepseek-v4.1-flash' }, false)
  assert.deepEqual(await seen(), ['fox', ['fox']], '只开 GLM')
  await h.api.setModel({ provider: 'opencode', model: 'glm-5.3' }, false)
  assert.deepEqual(await seen(), ['whale', ['whale']], '只剩没有小人的系列：退回')
  const back = await h.api.setModel({ targets: ['glm-5.3', 'deepseek-v4.1-flash'].map((model) => ({ provider: 'opencode', model })) }, true)
  assert.equal(back.ok, true)
  assert.deepEqual(await seen(), both, '再打开')
  // 系列照实际模型算；人加的模型也算
  await h.panel.setModelMapping({ provider: 'opencode', request: 'qwen4-coder', model: 'kimi-k3' })
  assert.deepEqual(await seen(), ['whale', ['whale', 'kimi', 'fox']])
  await h.reload()
  assert.deepEqual(await seen(), ['whale', ['whale', 'kimi', 'fox']], '重启之后照旧')
  // 读不出、读它出错、一个模型都没有：退回
  for (const bad of [() => null, () => { throw new Error('x') }, () => []]) {
    modelIds = bad
    assert.deepEqual(await seen(), ['whale', ['whale']])
  }
  modelIds = () => ['glm-5.3']
  const local = await boot({ files: { settings: settingsFile({ localModels: { opencode: [{ id: 'grok-9' }] } }) } })
  assert.deepEqual((await local.api.inventory()).providers.find((provider) => provider.id === 'opencode').attributedMascots, ['fox', 'grok'])
  // 一个账号都没有：没有额度可归
  const none = await boot({ secrets: {} })
  assert.deepEqual((await none.api.inventory()).providers.find((provider) => provider.id === 'opencode').attributedMascots, ['whale'])
  // 模型页与统计页的小人也由宿主给
  assert.deepEqual((await pageService(t).then((page) => page.api.models())).providers.find((provider) => provider.id === 'opencode').models.map((model) => model.familyMascot), ['fox', null])
})
