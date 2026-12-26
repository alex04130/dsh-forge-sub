// forge-opencode（models-page-plan 2.1、2.2）：失败的认法、模型目录（线上清单与 pi 的表怎样合）、共用的内层与适配器收「家」的参数之后的样子。
// 没有一样东西连 OpenCode：线上清单是夹具，内层是真的 DshPiInner 接假的 DSH 模块与罐头 fetch，key 都是编的，globalThis.fetch 一调就抛。
// 三种协议真的怎样发、错误真的写成什么样，另由 tools/dsh-contract 对三版真安装核。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MemoryKeyPool } from './fakes/memory-key-pool.js'
import { createFakeDshPi, jsonSpec, textSpec, upstreamResponse } from './fakes/fake-dsh-pi.js'
import { kimiService } from './kimi-harness.mjs'
import { ERRORS, PROTOCOLS } from './fixtures/opencode/replies.mjs'
import { classifyOpencodeFailure, toOpencodeKeyFailure } from '../providers/opencode/failures.js'
import { OPENCODE_FAMILY } from '../providers/opencode/family.js'
import { OPENCODE_MODELS_URL, buildable, createOpencodeCatalog, opencodeSeriesOf, parseOnlineModels, toPiModel } from '../providers/opencode/catalog.js'
import { createKeyRouteAdapter, keyRouteState, keyRouteWarning } from '../providers/kimi/adapter.js'
import { DshPiInner, checkLoaded } from '../providers/kimi/dsh-pi.js'

globalThis.fetch = () => { throw new Error('测试里不许真的联网') }
const ONLINE = JSON.parse(readFileSync(new URL('./fixtures/opencode/models-2026-12-25.json', import.meta.url), 'utf8'))
const ROUTE = 'forge-opencode'
const keyOf = (label) => 'sk-opencode-FAKE-' + label + '-0000000000'

// ── 失败的认法 ──

test('额度分类：三种协议的写法、0.3 起带 status 的样子，九种错误各归各类；只有 429 加 GoUsageLimitError 算额度用尽', () => {
  for (const [label, error] of Object.entries(ERRORS)) {
    const inner = JSON.stringify(error.body.error)
    const messages = [error.status + ': ' + inner, error.status + ' ' + JSON.stringify(error.body), ROUTE + ' API error (' + error.status + '): ' + inner]
    for (const message of messages) {
      const verdict = classifyOpencodeFailure({ message, code: 'X' }, { status: error.status, retryAfter: error.retryAfter ?? null }, 0)
      assert.deepEqual([verdict.kind, verdict.status, verdict.type], [error.kind, error.status, error.body.error.type], label + '：' + message)
      assert.equal(verdict.retryAfterMs, label === 'quota' ? 30_000 : undefined, label)
      // 只给失败，不给旁观的回应
      assert.equal(classifyOpencodeFailure({ message, code: 'X' }, null, 0).kind, error.kind, label)
    }
    // 0.3 起另带的两项优先
    const handed = classifyOpencodeFailure({ message: messages[0], code: 'X', status: error.status, providerRetryAfterMs: 7_000 }, null, 0)
    assert.deepEqual([handed.kind, handed.retryAfterMs], [error.kind, label === 'quota' ? 7_000 : undefined], label)
  }
})

test('额度分类：认不出的都是 other——没有正文的 429、只在文字里提到额度、别的状态码带着同一个类型名；读不出类型的 401 是 key 被拒', () => {
  const kind = (message, observed = null) => classifyOpencodeFailure({ message, code: 'X' }, observed).kind
  assert.equal(kind('429 Too Many Requests'), 'other')
  assert.equal(kind('429: ' + JSON.stringify({ message: 'GoUsageLimitError: usage limit reached' })), 'other')
  assert.equal(kind('403: ' + JSON.stringify(ERRORS.quota.body.error)), 'other')
  assert.equal(kind('Connection error.'), 'other')
  assert.equal(kind(''), 'other')
  assert.equal(classifyOpencodeFailure(undefined, null).kind, 'other')
  assert.equal(kind('401 Unauthorized'), 'key-rejected')
})

test('交给号池的失败：额度用尽 ACCOUNT_QUOTA（有重置时间才带），key 被拒 AUTH，别的没有；消息是本模块自己的话，不带上游原文', () => {
  const quota = classifyOpencodeFailure({ message: '429: ' + JSON.stringify(ERRORS.quota.body.error), code: 'X' }, null)
  assert.deepEqual(toOpencodeKeyFailure(quota), { code: 'ACCOUNT_QUOTA', message: 'OpenCode：明确的额度用尽' })
  assert.equal(toOpencodeKeyFailure({ ...quota, retryAfterMs: 5 }).retryAfterMs, 5)
  assert.deepEqual(toOpencodeKeyFailure({ ...quota, kind: 'key-rejected' }), { code: 'AUTH', message: 'OpenCode：key 被拒（HTTP 401）' })
  assert.equal(toOpencodeKeyFailure({ ...quota, kind: 'other' }), null)
})

// ── 线上清单 ──

test('线上清单：只留对话模型，会拿内容去训练的照列、标着；协议、上限、推理档、每月额度照原样；系列是 id 开头那段字母', () => {
  const models = parseOnlineModels(ONLINE)
  const ids = models.map((model) => model.id)
  assert.deepEqual([...ids].sort(), ['beam-contributor', 'claude-haiku-5-5', 'deepseek-v4-pro', 'gemini-4-argon', 'glm-5.3', 'glm-5.3-fast', 'glm-5.3-flash', 'glm-5.4', 'gpt-6-luna', 'grok-4.7', 'iceman-contributor-free', 'kimi-k3', 'minimax-m4', 'qwen3.7-plus', 'qwen4-max', 'subq-savant-1.5'])
  assert.deepEqual(models.filter((model) => model.training).map((model) => model.id).sort(), ['beam-contributor', 'iceman-contributor-free'])
  const glm = models.find((model) => model.id === 'glm-5.3')
  assert.deepEqual([glm.series, glm.api, glm.baseUrl, glm.monthlyUsage], ['glm', 'openai-completions', 'https://opencode.ai/inference/go/openai/v1', { go: 200, 'go-plus': 400, 'go-teams': 205 }])
  assert.equal(models.find((model) => model.id === 'claude-haiku-5-5').api, 'anthropic-messages')
  assert.equal(models.find((model) => model.id === 'subq-savant-1.5').api, 'openai-responses')
  const gemini = models.find((model) => model.id === 'gemini-4-argon')
  assert.deepEqual([gemini.api, buildable(gemini)], [null, false])
  assert.deepEqual(['glm-5.3', 'gpt-6-luna', 'kimi-k3', '9x'].map(opencodeSeriesOf), ['glm', 'gpt', 'kimi', null])
})

test('线上清单：不是预期的结构、一个对话模型都认不出就抛；坏的一行跳过', () => {
  for (const bad of [null, 'x', {}, { data: {} }, { data: [] }, { data: [{ id: 1 }, null] }, { data: [{ id: 'glm-5.3', type: 'language' }, { id: 'jev-1.16', type: 'decision' }] }]) assert.throws(() => parseOnlineModels(bad), JSON.stringify(bad))
  assert.deepEqual(parseOnlineModels({ data: [null, { id: 'glm-1', type: 'chat' }, { type: 'chat' }] }).map((model) => [model.id, model.name, model.api, model.monthlyUsage, model.contextWindow]), [['glm-1', 'glm-1', null, null, null]])
})

test('人加的模型：messages 协议的地址去掉末尾的 /v1（SDK 自己拼），另两种照线上的', () => {
  const models = new Map(parseOnlineModels(ONLINE).map((model) => [model.id, toPiModel(model).baseUrl]))
  assert.equal(models.get('claude-haiku-5-5'), 'https://opencode.ai/inference/go/anthropic')
  assert.equal(models.get('glm-5.4'), 'https://opencode.ai/inference/go/openai/v1')
  assert.equal(models.get('subq-savant-1.5'), 'https://opencode.ai/inference/go/openai/v1')
})

test('人加的模型：key 要发去的地址只收 OpenCode 自己的，别的不能加；拼出来的推理档只有线上写明的', () => {
  const row = (baseUrl, effort) => parseOnlineModels({ data: [{ id: 'glm-9', type: 'chat', recommended_api: 'chat-completions', api: { 'chat-completions': { base_url: baseUrl } }, limit: { context: 10, output: 5 }, capabilities: { temperature: false, reasoning: { supported: true, effort } } }] })[0]
  for (const url of ['https://evil.invalid/inference/go/openai/v1', 'http://opencode.ai/inference/go/openai/v1', 'https://opencode.ai.evil.invalid/inference/go/', undefined]) assert.equal(buildable(row(url, [])), false, String(url))
  const good = row('https://opencode.ai/inference/go/openai/v1', ['none', 'high'])
  assert.equal(buildable(good), true)
  const model = toPiModel(good)
  assert.deepEqual(model.thinkingLevelMap, { off: 'none', minimal: null, low: null, medium: null, high: 'high', xhigh: null, max: null })
  assert.equal(model.compat.supportsTemperature, false)
  assert.equal('thinkingLevelMap' in toPiModel(row('https://opencode.ai/inference/go/openai/v1', [])), false)
})

// ── 假的 pi 提供方：同 opencode-go 的样子（顶层没有地址、各模型自带、anthropic 那种用 x-api-key） ──

const piModel = (id, api, over = {}) => ({
  id, name: id.toUpperCase(), api, provider: 'opencode-go', baseUrl: 'https://opencode.ai/inference/go/' + (api === 'anthropic-messages' ? 'anthropic' : 'openai/v1'),
  input: ['text', 'image'], reasoning: true, contextWindow: 200_000, maxTokens: 32_000, ...over,
})
const PI_MODELS = [
  piModel('glm-5.3', 'openai-completions'), piModel('glm-5.3-flash', 'openai-completions'), piModel('glm-0.9', 'openai-completions'),
  piModel('gpt-6-luna', 'openai-responses', { compat: { supportsTemperature: false } }), piModel('claude-haiku-5-5', 'anthropic-messages'),
  piModel('gemini-4-argon', 'google-generative-ai'), piModel('beam-contributor', 'openai-completions'),
]

/** @param {{ anthropicHeader?: string }} [variant] */
function opencodeParts(variant = {}) {
  const fake = createFakeDshPi()
  const base = fake.parts.kimiCodingProvider()
  const send = (model, context, options) => base.streamSimple(model, context, model.api !== 'anthropic-messages' ? options : {
    ...options,
    fetch: (url, init) => {
      const { authorization, ...headers } = init.headers
      return options.fetch(url, { ...init, headers: { ...headers, [variant.anthropicHeader ?? 'x-api-key']: authorization.replace(/^Bearer /, '') } })
    },
  })
  const { baseUrl: _none, ...rest } = base
  return { fake, parts: { PiAiAdapter: fake.parts.PiAiAdapter, opencodeGoProvider: () => ({ ...rest, id: 'opencode-go', auth: { apiKey: base.auth.apiKey }, getModels: () => PI_MODELS.map((model) => ({ ...model })), stream: send, streamSimple: send }) } }
}

/** 真内层接假模块；reply(key, n) 给回答，没有就答一句。 */
function innerHarness(options = {}) {
  const { parts } = opencodeParts(options.variant)
  const seen = []
  const warned = []
  const inner = new DshPiInner({
    ...parts, family: OPENCODE_FAMILY, pool: 'key', route: ROUTE, logger: { warn: (...args) => warned.push(args.join(' ')) }, ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    fetch: () => async (url, init) => {
      const headers = new Headers(init.headers)
      const key = headers.get('x-api-key') ?? headers.get('authorization')?.replace(/^Bearer /, '')
      seen.push({ url: String(url), key, headers: [...headers.keys()].sort() })
      const reply = options.reply?.(key, seen.length)
      return upstreamResponse(reply === undefined ? textSpec('ok ' + key) : jsonSpec(reply.status, reply.body, reply.retryAfter), init.signal)
    },
  })
  const state = { ok: true, inner, versions: { dshPi: 'x', piAi: 'y' }, warnings: [], stats: () => inner.stats() }
  return { inner, state, seen, warned }
}
const request = (model) => ({ provider: ROUTE, model, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
const drain = async (iterable) => {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return { text: chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join(''), finish: chunks.at(-1)?.reason, chunks }
}

test('内层：模型表只有放行的三种协议（会拿内容去训练的照收）；各模型用自己的地址，改道只换来源、路径留着', async () => {
  const { inner, seen } = innerHarness()
  assert.deepEqual(inner.describeModels().map((model) => [model.id, model.api, model.supportsTemperature]), [
    ['glm-5.3', 'openai-completions', true], ['glm-5.3-flash', 'openai-completions', true], ['glm-0.9', 'openai-completions', true], ['gpt-6-luna', 'openai-responses', false], ['claude-haiku-5-5', 'anthropic-messages', true], ['beam-contributor', 'openai-completions', true]])
  assert.equal((await drain(inner.attempt(keyOf('a'), () => {}).stream(request('glm-5.3')))).text, 'ok ' + keyOf('a'))
  assert.equal((await drain(inner.attempt(keyOf('b'), () => {}).stream(request('claude-haiku-5-5')))).text, 'ok ' + keyOf('b'))
  assert.deepEqual(seen.map((entry) => entry.url), ['https://opencode.ai/inference/go/openai/v1/chat/completions', 'https://opencode.ai/inference/go/anthropic/chat/completions'])
  const moved = innerHarness({ baseUrl: 'http://127.0.0.1:9/whatever' })
  await drain(moved.inner.attempt(keyOf('a'), () => {}).stream(request('glm-5.3')))
  assert.deepEqual(moved.seen.map((entry) => entry.url), ['http://127.0.0.1:9/inference/go/openai/v1/chat/completions'])
})

test('守门：anthropic 那种的 key 只认 x-api-key——放在别的头里、或 authorization 也带着，都是 KEY_MISMATCH，一个请求也不发', async () => {
  for (const anthropicHeader of ['authorization', 'x-other-key']) {
    const { inner, seen } = innerHarness({ variant: { anthropicHeader } })
    await drain(inner.attempt(keyOf('a'), () => {}).stream(request('claude-haiku-5-5')))
    assert.deepEqual([inner.stats().refused, seen.length], [{ KEY_MISMATCH: 1 }, 0], anthropicHeader)
  }
})

test('载入自查：给 OPENCODE_FAMILY 时走的是 opencodeGoProvider；没有这个工厂就写明原因，只有这一家不可用', async () => {
  const { parts } = opencodeParts()
  const load = (over) => checkLoaded({
    modules: { ...parts, dshPiVersion: '0.2.3-alpha.2', piAiVersion: '1.6.0', ...over }, resolved: { dshPi: '/dsh/node_modules/a.js', piKimi: '/dsh/node_modules/b.js', piVersion: '/dsh/node_modules/c.js' },
    pluginRoot: '/plugin', installRoot: '/dsh', tested: [{ dshPi: '0.2.3-alpha.2', piAi: '1.6.0' }], fetch: () => globalThis.fetch, logger: { warn() {} }, family: OPENCODE_FAMILY,
  })
  const good = await load({})
  assert.equal(good.ok, true, good.reason)
  assert.deepEqual([good.warnings, good.stats().refused], [[], {}])
  const missing = await load({ opencodeGoProvider: undefined })
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /opencodeGoProvider/)
  assert.equal(keyRouteWarning(OPENCODE_FAMILY, missing), 'forge-opencode 不可用：' + missing.reason)
  assert.deepEqual(keyRouteState(OPENCODE_FAMILY, null), { route: ROUTE, state: 'loading' })
})

// ── 目录 ──

function catalogHarness(options = {}) {
  const h = innerHarness()
  const clock = { now: 1_000_000 }
  const calls = []
  const changed = []
  let answer = options.answer ?? (() => new Response(JSON.stringify(ONLINE)))
  const locals = options.locals ?? []
  const catalog = createOpencodeCatalog({
    inner: async () => options.state ?? h.state, now: () => clock.now, onChange: () => changed.push(1), locals: () => locals.map((id) => ({ id })),
    fetch: async (url, init) => { calls.push([url, init]); return answer() },
  })
  return { ...h, catalog, clock, calls, changed, locals, answers: (fn) => { answer = fn } }
}
/** 等后台那次读完。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

test('current：手上此刻列着的模型，从不联网；读到过线上清单就减去下架的', async () => {
  const h = catalogHarness()
  assert.ok(h.catalog.current(h.state.inner).includes('glm-0.9'))
  await settle()
  assert.equal(h.calls.length, 0)
  await h.catalog.models()
  assert.deepEqual([h.catalog.current(h.state.inner).includes('glm-0.9'), h.catalog.current(h.state.inner).includes('glm-5.3')], [false, true])
})

test('目录：线上 ∩ pi 的表；上限照 pi 的，名字与每月额度照线上的；线上有、pi 不认识、协议放行的进 addable；匿名读，不写任何头', async () => {
  const h = catalogHarness()
  const result = await h.catalog.models()
  assert.deepEqual(result.models.map((model) => model.id), ['glm-5.3', 'glm-5.3-flash', 'gpt-6-luna', 'claude-haiku-5-5', 'beam-contributor', 'iceman-contributor-free'], '线上下架的 glm-0.9 不在；会拿内容去训练的都在，pi 不认识的那个也不用人加')
  assert.deepEqual(result.models.filter((model) => 'training' in model).map((model) => [model.id, model.training]), [['beam-contributor', true], ['iceman-contributor-free', true]])
  const [glm] = result.models
  assert.deepEqual([glm.label, glm.series, glm.contextWindow, glm.maxOutput, glm.monthlyUsage.go], ['GLM-5.3', 'glm', 200_000, 32_000, 200])
  const addable = result.addable.map((model) => model.id)
  assert.ok(addable.includes('glm-5.4') && addable.includes('subq-savant-1.5'))
  for (const id of ['gemini-4-argon', 'beam-contributor', 'iceman-contributor-free', 'glm-5.3', 'jev-1.16']) assert.ok(!addable.includes(id), id)
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0][0], OPENCODE_MODELS_URL)
  assert.deepEqual(Object.keys(h.calls[0][1]), ['signal'])
})

test('目录：线上读不到（状态码、坏正文、连不上）就退回 pi 的表并写明；每月额度查不到是 null，不是 0；失败缓存 1 分钟、成功缓存 10 分钟', async () => {
  for (const [answer, why] of [[() => new Response('no', { status: 503 }), /HTTP 503/], [() => new Response('<html>'), /线上模型清单读不到/], [() => { throw new Error('ECONNREFUSED') }, /ECONNREFUSED/]]) {
    const h = catalogHarness({ answer })
    const result = await h.catalog.models()
    assert.match(result.error, why)
    assert.equal(result.models, undefined)
    assert.deepEqual(result.fallback.map((model) => [model.id, model.monthlyUsage])[0], ['glm-5.3', null])
    assert.equal(result.fallback.length, 6)
    h.clock.now += 59_000
    await h.catalog.models()
    assert.equal(h.calls.length, 1)
    h.answers(() => new Response(JSON.stringify(ONLINE)))
    h.clock.now += 2_000
    assert.equal((await h.catalog.models()).error, undefined)
    h.clock.now += 9 * 60_000
    await Promise.all([h.catalog.models(), h.catalog.models()])
    assert.equal(h.calls.length, 2)
    h.clock.now += 2 * 60_000
    await Promise.all([h.catalog.models(), h.catalog.models()])
    assert.equal(h.calls.length, 3, '同时来的共用一次')
  }
})

test('目录：清单还有 id 与 type 但认不出对话模型（type 改了名），或 id 与 pi 的表一个都对不上：选择器照列 pi 的表，models() 写明并给内置表', async () => {
  const changedList = (change) => () => new Response(JSON.stringify({ ...ONLINE, data: ONLINE.data.map(change) }))
  for (const [answer, why, extras] of [
    [changedList((row) => ({ ...row, type: row.type === 'chat' ? 'language' : row.type })), /一个对话模型都认不出/, []],
    // 会拿内容去训练的那两个照新写法自动收进来了：它们对得上不算数，pi 的表照样整张列
    [changedList((row) => ({ ...row, id: 'go/' + row.id })), /一个都对不上/, ['go/iceman-contributor-free', 'go/beam-contributor']],
  ]) {
    const h = catalogHarness({ answer })
    const ids = h.inner.describeModels().map((model) => model.id)
    h.catalog.offered(ids)
    await settle()
    assert.deepEqual(h.catalog.offered(ids), ids)
    assert.equal(h.changed.length, extras.length === 0 ? 0 : 1)
    const result = await h.catalog.models()
    assert.match(result.error, why)
    assert.equal(result.models, undefined)
    assert.deepEqual(result.fallback.map((model) => model.id), [...ids, ...extras])
    assert.deepEqual(h.catalog.offered([...ids, ...extras]), [...ids, ...extras])
  }
  // 先读到过好的一份：之后清单变了样，照用上一份
  const h = catalogHarness()
  const ids = h.inner.describeModels().map((model) => model.id)
  await h.catalog.models()
  h.answers(changedList((row) => ({ ...row, type: 'language' })))
  h.clock.now += 11 * 60_000
  assert.match((await h.catalog.models()).error, /一个对话模型都认不出/)
  assert.ok(h.catalog.offered(ids).includes('glm-5.3') && !h.catalog.offered(ids).includes('glm-0.9'))
})

test('选择器：不等联网——先列 pi 的表，读到线上清单后去掉下架的并通知一次；之后读不到照用上一份；内层不可用写原因', async () => {
  const h = catalogHarness()
  const ids = h.inner.describeModels().map((model) => model.id)
  assert.deepEqual(h.catalog.offered(ids), ids)
  await settle()
  assert.equal(h.changed.length, 1)
  assert.ok(!h.catalog.offered(ids).includes('glm-0.9'))
  h.answers(() => new Response('', { status: 500 }))
  h.clock.now += 11 * 60_000
  h.catalog.offered(ids)
  await settle()
  assert.ok(!h.catalog.offered(ids).includes('glm-0.9'))
  assert.equal(h.changed.length, 1)
  const broken = catalogHarness({ state: { ok: false, reason: '载不到 DSH 的 pi 包' } })
  assert.deepEqual(await broken.catalog.models(), { error: 'forge-opencode 不可用：载不到 DSH 的 pi 包' })
})

test('人加的模型：要用之前等线上清单到手、交给内层，之后能解析、能发；从 addable 里去掉；拿掉设置就又不认识；内层认识的不为它联网', async () => {
  const locals = ['glm-5.4']
  const h = catalogHarness({ locals })
  await h.catalog.ensure('glm-5.3')
  assert.equal(h.calls.length, 0)
  await h.catalog.ensure('glm-5.4')
  assert.equal(h.calls.length, 1)
  assert.equal((await h.inner.resolveModel(ROUTE, 'glm-5.4')).id, 'glm-5.4')
  assert.equal((await drain(h.inner.attempt(keyOf('a'), () => {}).stream(request('glm-5.4')))).text, 'ok ' + keyOf('a'))
  const result = await h.catalog.models()
  assert.ok(result.models.some((model) => model.id === 'glm-5.4'))
  assert.ok(!result.addable.some((model) => model.id === 'glm-5.4'))
  locals.length = 0
  await h.catalog.settingsChanged()
  await assert.rejects(h.inner.resolveModel(ROUTE, 'glm-5.4'))
})

test('温度：线上清单写明收才算收——没读到过、读不到、写明不收、没写明、清单里没有的都不算；目录的行与真发时同一个判断', async () => {
  const chat = (id, temperature) => ({ id, type: 'chat', capabilities: temperature === undefined ? {} : { temperature } })
  const online = { data: [chat('glm-5.3', true), chat('glm-5.3-flash', false), chat('claude-haiku-5-5'), chat('gpt-6-luna', true)] }
  const h = catalogHarness({ answer: () => Response.json(online) })
  assert.equal(h.catalog.supportsTemperature('glm-5.3'), false, '还没读到过清单')
  await settle()
  assert.equal(h.calls.length, 1, '顺手在后台读了')
  assert.deepEqual(['glm-5.3', 'glm-5.3-flash', 'claude-haiku-5-5', 'nope'].map((id) => h.catalog.supportsTemperature(id)), [true, false, false, false])
  // gpt-6-luna：清单说收、pi 的表写明不收，照不收
  assert.deepEqual((await h.catalog.models()).models.map((model) => [model.id, model.supportsTemperature]), [['glm-5.3', true], ['glm-5.3-flash', false], ['gpt-6-luna', false], ['claude-haiku-5-5', false]])
  const down = catalogHarness({ answer: () => new Response('no', { status: 503 }) })
  assert.deepEqual((await down.catalog.models()).fallback.filter((model) => model.supportsTemperature), [])
  assert.equal(down.catalog.supportsTemperature('glm-5.3'), false)
  // 真的线上清单：K3 系列都写明不收
  const real = parseOnlineModels(ONLINE)
  assert.deepEqual(real.filter((model) => model.id.startsWith('kimi-k3') && model.supportsTemperature), [])
  assert.equal(real.find((model) => model.id === 'glm-5.3').supportsTemperature, true)
})

// ── 适配器：换号 ──

function routeHarness({ autoSwitch, reply }) {
  const h = innerHarness({ reply })
  const pool = new MemoryKeyPool({ keys: [{ accountId: 'A', key: keyOf('a') }, { accountId: 'B', key: keyOf('b') }], current: 'A', autoSwitch: () => autoSwitch })
  return { ...h, pool, adapter: createKeyRouteAdapter(OPENCODE_FAMILY, { pool, inner: async () => h.state, logger: { warn() {} } }) }
}
const failA = (error) => (key) => (key === keyOf('a') ? error : undefined)

test('换号：开着开关、明确的额度用尽才在同一次里换到第二把；关着照实报，写明是 forge-opencode 与 OpenCode 页', async () => {
  const on = routeHarness({ autoSwitch: true, reply: failA(ERRORS.quota) })
  assert.equal((await drain(on.adapter.stream(request('glm-5.3')))).text, 'ok ' + keyOf('b'))
  assert.deepEqual(on.seen.map((entry) => entry.key), [keyOf('a'), keyOf('b')])
  assert.notEqual(on.pool.cooldownOf('A'), null)
  const off = routeHarness({ autoSwitch: false, reply: failA(ERRORS.quota) })
  await assert.rejects(drain(off.adapter.stream(request('glm-5.3'))), (error) => {
    assert.equal(error.code, 'ACCOUNT_QUOTA')
    assert.match(error.message, /^forge-opencode 当前 key 额度用完.*「主动换号」关着.*的 OpenCode 页/)
    return true
  })
  assert.deepEqual(off.seen.map((entry) => entry.key), [keyOf('a')])
})

test('换号：开着开关也不为别的错误换——限速、免费额度、预算、key 被拒、403、402、服务端；失败原样交给 DSH；key 被拒记冷却', async () => {
  for (const [label, error] of Object.entries(ERRORS)) {
    if (error.kind === 'quota') continue
    const h = routeHarness({ autoSwitch: true, reply: failA(error) })
    const out = await drain(h.adapter.stream(request('glm-5.3')))
    assert.equal(out.finish.kind, 'error', label)
    assert.deepEqual(h.seen.map((entry) => entry.key), [keyOf('a')], label)
    assert.equal(h.pool.cooldownOf('A') !== null, error.kind === 'key-rejected', label)
  }
})

test('服务：models() 里 OpenCode 一栏——目录、推理档与每月额度照带；线上读不到时是 unknown 加内置表；addable 带出去；盘点里有 forge-opencode 的状态', async (t) => {
  let result = { models: [{ id: 'glm-5.3', label: 'GLM-5.3', series: 'glm', contextWindow: 10, maxOutput: 5, efforts: ['off', 'high'], defaultEffort: 'high', supportsTemperature: true, monthlyUsage: { go: 200 } }], addable: [{ id: 'glm-5.4' }] }
  const h = await kimiService(t, { deps: { keyRoutes: { opencode: { route: ROUTE, catalog: async () => result, status: () => null, state: () => ({ route: ROUTE, state: 'available' }) } }, ownRoutes: [ROUTE] } })
  const read = async () => (await h.api.models()).providers.find((provider) => provider.id === 'opencode')
  const listed = await read()
  assert.deepEqual([listed.state, listed.enforcedOn, listed.addable], ['available', [ROUTE], [{ id: 'glm-5.4' }]])
  const [glm] = listed.models
  assert.deepEqual([glm.efforts, glm.defaultEffort, glm.monthlyUsage, glm.supportsTemperature, glm.source], [['off', 'high'], 'high', { go: 200 }, true, 'catalog'])
  result = { error: 'OpenCode 的线上模型清单读不到', fallback: [{ id: 'glm-5.3', label: 'GLM-5.3' }] }
  const old = await read()
  assert.deepEqual([old.state, old.reason, old.models.map((model) => [model.id, model.source])], ['unknown', 'OpenCode 的线上模型清单读不到', [['glm-5.3', 'fallback']]])
  assert.deepEqual((await h.api.inventory()).providers.find((provider) => provider.id === 'opencode').routeStatus, { route: ROUTE, state: 'available' })
})

test('夹具：三种协议都在放行表里，key 的头对得上', () => {
  for (const [api, protocol] of Object.entries(PROTOCOLS)) {
    assert.equal(OPENCODE_FAMILY.allows({ id: protocol.model, api }), true, api)
    assert.equal(OPENCODE_FAMILY.keyHeader({ api }) ?? 'authorization', protocol.keyHeader, api)
  }
})
