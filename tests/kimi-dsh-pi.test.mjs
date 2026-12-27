// @ts-check
// providers/kimi/dsh-pi.js（kimi-key-route-plan 4.3、3.8、第 5 节）：对假的 DSH 模块对象（tests/fakes/fake-dsh-pi.js）与罐头 fetch。
// 拼装（构造参数、profile、提供方、旁观的 fetch）；按池复用与规矩 P1–P14；端口契约对真类加假模块；载入自查的判定；守门（静态）。
// 没有一样东西连外面：罐头 fetch 在本文件里，key 都是编的（sk-kimi-FAKE-…），globalThis.fetch 一调就抛。
// P14 以 --no-async-context-frame 起子进程把 P2、P4、P13 再跑一遍；子进程里靠环境变量 FORGE_KIMI_ALS_CHILD 跳过 P14 自己。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import { Worker } from 'node:worker_threads'
import { spawn } from 'node:child_process'
import { readFile, readdir, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import * as dshPiExports from '../providers/kimi/dsh-pi.js'
import { DshPiInner, checkLoaded, loadDshPi, describeRefusals } from '../providers/kimi/dsh-pi.js'
import { RETRY_POLICY } from '../providers/retry-policy.js'
import { run as runInnerContract } from './contracts/kimi-inner.contract.js'
import { createFakeDshPi, FAKE_BASE_URL, FAKE_UA, FAKE_VERSIONS, upstreamResponse, textSpec, jsonSpec, untilAborted, lastUserText } from './fakes/fake-dsh-pi.js'
import DSH_FAILURES from './fixtures/kimi/0.2.3-alpha.2_1.6.0/dsh-failures.json' with { type: 'json' }
import DSH_MODELS from './fixtures/kimi/0.2.3-alpha.2_1.6.0/dsh-models.json' with { type: 'json' }
import { SETS } from './fixtures/kimi/sets.mjs'

/** @import { InnerChunk, Observed, DshPiProfile, PiModel, PiStreamOptions, KimiRefusalCode } from '../types/kimi-route.js' */
/** @import { FakeDshPiOptions, FakeFrame, UpstreamSpec } from './fakes/fake-dsh-pi.js' */
/** @import { KimiStep, KimiInnerHarness } from './contracts/kimi-inner.contract.js' */

globalThis.fetch = () => { throw new Error('测试里不许真的联网') }

const IN_ALS_CHILD = process.env.FORGE_KIMI_ALS_CHILD === '1'
const ROUTE = 'forge-kimi'
const MODEL = 'kimi-for-coding'
const BASE_URL = 'http://127.0.0.1:9/coding/v1'
/** @param {string} label */
const keyOf = (label) => 'sk-kimi-FAKE-dshpi-' + label + '-0000000000'
const QUOTA_BODY = { error: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } }
const BUSY_BODY = { error: { message: "You've reached your concurrent request limit", type: 'rate_limit_reached_error' } }
const ROOT = new URL('../', import.meta.url)

// ── 搭台子 ──

/**
 * @typedef {{
 *   url: unknown, init: RequestInit | undefined, authorization: string | null, userAgent: string | null,
 *   text: string, frame: FakeFrame['run'], signal: AbortSignal | null | undefined,
 * }} Seen
 *   罐头 fetch 收到的一个请求：url、init 是收到的那两个对象；frame 是罐头 fetch 被调那一刻的环境（AsyncLocalStorage.snapshot()）。
 * @typedef {(entry: Seen) => Response | Promise<Response>} Upstream
 */

/** 按请求里的话答：「tag:<名字>」答一句「answer <名字>」。 @type {Upstream} */
const echoUpstream = (entry) => upstreamResponse(textSpec('answer ' + entry.text.replace(/^tag:/, '')), entry.signal)

/**
 * 一个池的内层，接假的 DSH 模块与罐头 fetch。
 * @param {{ variant?: FakeDshPiOptions, pool?: string, upstream?: Upstream, baseUrl?: string | null }} [options]
 */
function setup(options = {}) {
  const fake = createFakeDshPi(options.variant)
  /** @type {string[]} */
  const warnings = []
  /** @type {Seen[]} */
  const seen = []
  let upstream = options.upstream ?? echoUpstream
  /** @param {unknown} url @param {RequestInit | undefined} init */
  const canned = (url, init) => {
    const head = new Headers(init?.headers)
    /** @type {Seen} */
    const entry = { url, init, authorization: head.get('authorization'), userAgent: head.get('user-agent'), text: lastUserText(init), frame: AsyncLocalStorage.snapshot(), signal: init?.signal }
    seen.push(entry)
    return upstream(entry)
  }
  /** @type {(url: any, init?: RequestInit) => Promise<Response>} */
  let current = async (url, init) => canned(url, init)
  const inner = new DshPiInner({
    ...fake.parts, pool: options.pool ?? 'kimi/key', route: ROUTE, fetch: () => current,
    ...(options.baseUrl === null ? {} : { baseUrl: options.baseUrl ?? BASE_URL }),
    logger: { warn: (...args) => { warnings.push(args.map(String).join(' ')) } },
  })
  return {
    fake, inner, seen, warnings,
    /** @param {Upstream} next */
    setUpstream: (next) => { upstream = next },
    /** @param {(url: any, init?: RequestInit) => Promise<Response>} next */
    setFetch: (next) => { current = next },
    /** 假类记下的那个实例（还没建是 undefined）。 */
    instance: () => fake.instances[0],
    /** 实例拿到的 profile。 */
    profile: () => /** @type {DshPiProfile} */ (fake.instances[0]?.config.profiles().get(ROUTE)),
    /** 第 n 个 stream / listModels / resolveModel 取快照时的环境。 @param {number} n */
    frame: (n) => /** @type {FakeFrame} */ (fake.instances[0]?.frames[n]).run,
  }
}

/** 一个请求：DSH 交给路由的那种。 @param {string} tag @param {Record<string, unknown>} [extra] */
const request = (tag, extra = {}) => ({ provider: ROUTE, model: MODEL, messages: [{ role: 'user', content: [{ type: 'text', text: 'tag:' + tag }] }], ...extra })

/** @typedef {{ chunks: InnerChunk[], thrown: unknown }} Drained */
/** @param {AsyncIterable<InnerChunk>} iterable @returns {Promise<Drained>} */
async function drain(iterable) {
  /** @type {InnerChunk[]} */
  const chunks = []
  try {
    for await (const chunk of iterable) chunks.push(chunk)
  } catch (error) {
    return { chunks, thrown: error }
  }
  return { chunks, thrown: null }
}
/** @param {InnerChunk[]} chunks */
const textOf = (chunks) => chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => String(chunk.text)).join('')
/** 错误的码（没有是 null）。 @param {unknown} error */
const codeOf = (error) => (typeof error === 'object' && error !== null ? /** @type {{ code?: unknown }} */ (error).code ?? null : null)
/** 一个 promise 的结局：兑现是 'RESOLVED'，被拒是错误的码。 @param {unknown} promise */
const outcome = (promise) => Promise.resolve(promise).then(() => 'RESOLVED', codeOf)
/** pi 的事件取完，最后一个（error 事件里有原文）。 @param {unknown} events */
async function lastEvent(events) {
  /** @type {any} */
  let last = null
  for await (const event of /** @type {AsyncIterable<any>} */ (events)) last = event
  return last
}
/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
/** 等到 pred 成立。 @param {() => boolean} pred @param {string} what */
async function waitUntil(pred, what, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(timeoutMs + ' ms 内没等到' + what)
    await sleep(2)
  }
}
/** 一个等着放行的开关。 */
function gate() {
  /** @type {() => void} */
  let open = () => {}
  const promise = /** @type {Promise<void>} */ (new Promise((resolve) => { open = () => resolve() }))
  return { promise, open }
}
/** 可复现的随机数（mulberry32）。 @param {number} seed */
function seeded(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
/** 拒绝错误的样子：自有、不可改的 code 与 failure，消息里没有 key。 @param {unknown} error @param {string} code */
function assertRefusal(error, code) {
  assert.ok(error instanceof Error, code + '：应是 Error')
  const own = Object.getOwnPropertyDescriptor(error, 'code')
  assert.equal(own?.value, code)
  assert.equal(own?.writable, false)
  assert.equal(own?.configurable, false)
  const failure = Object.getOwnPropertyDescriptor(error, 'failure')
  assert.equal(failure?.writable, false)
  assert.deepEqual(failure?.value, { message: error.message, code })
  assert.ok(Object.isFrozen(failure?.value))
  assert.ok(!/sk-kimi/.test(error.message), code + '：消息里不该有 key：' + error.message)
}

// ── 拼装 ──

test('构造参数：多次尝试之后假类的实例表里只有一个；键恰好 profiles、resolveApiKey、auth、onReplayDegrade；profiles() 每次回同一个 Map；resolveApiKey 在任何上下文之外抛 NO_REQUEST_CONTEXT（不回 undefined）', async () => {
  const s = setup()
  assert.equal(s.instance(), undefined, '建内层时还不建实例')
  for (const tag of ['a', 'b', 'c']) assert.equal(textOf((await drain(s.inner.attempt(keyOf('A'), () => {}).stream(request(tag)))).chunks), 'answer ' + tag)
  await Promise.all(['d', 'e'].map((tag) => drain(s.inner.attempt(keyOf('B'), () => {}).stream(request(tag)))))
  assert.equal(s.fake.instances.length, 1)
  const instance = /** @type {NonNullable<ReturnType<typeof s.instance>>} */ (s.instance())
  assert.deepEqual(Object.keys(instance.config).sort(), ['auth', 'onReplayDegrade', 'profiles', 'resolveApiKey'])
  for (const absent of ['prepareHeaders', 'resolveAttachments', 'resolveImageAccess', 'headers', 'identity', 'onThinkingOmitted']) assert.ok(!(absent in instance.config), absent)
  assert.equal(instance.config.profiles(), instance.config.profiles())
  assert.equal(instance.snapshots, 1, '整个池只有一份快照')
  assert.deepEqual([...instance.config.profiles().keys()], [ROUTE])
  const pending = instance.config.resolveApiKey(ROUTE, s.profile())
  assert.ok(pending instanceof Promise)
  assert.equal(await outcome(pending), 'NO_REQUEST_CONTEXT')
  // auth：空凭据库、什么都答「没有」的环境查询
  const { credentials, authContext } = instance.config.auth
  assert.equal(await credentials.read(), undefined)
  assert.deepEqual(await credentials.list(), [])
  assert.equal(await authContext.env(), undefined)
  assert.equal(await authContext.fileExists(), false)
  assert.equal(s.inner.stats().constructions, 1)
})

test('profile：字段与值照 4.3（DSH 0.2.3-alpha.2 config.ts 的缺省值、本模块的重试策略、空的两张表）；provider 与 displayName 是 forge-kimi；没有 headers、cacheRetention、reasoning 等键', async () => {
  const s = setup()
  await s.inner.resolveModel(ROUTE, MODEL)
  const profile = s.profile()
  assert.deepEqual(Object.keys(profile).sort(), [
    'configuredMaxTokens', 'displayName', 'imageOffloadCountQuantum', 'maxRequestImageBytes', 'maxRequestImages', 'modelErrors',
    'piProvider', 'provider', 'requestImageBudgetCount', 'requestImagePixelBudget', 'retryPolicy', 'streamIdleTimeoutMs',
  ])
  assert.equal(profile.provider, ROUTE)
  assert.equal(profile.displayName, ROUTE)
  assert.equal(profile.maxRequestImageBytes, 20 * 1024 * 1024)
  assert.equal(profile.maxRequestImages, 50)
  assert.equal(profile.imageOffloadCountQuantum, 10)
  assert.equal(profile.requestImageBudgetCount, 20)
  assert.equal(profile.requestImagePixelBudget, 2048 * 2048)
  assert.equal(profile.streamIdleTimeoutMs, 300_000)
  assert.equal(profile.retryPolicy, RETRY_POLICY)
  assert.ok(profile.modelErrors instanceof Map && profile.modelErrors.size === 0)
  assert.ok(profile.configuredMaxTokens instanceof Map && profile.configuredMaxTokens.size === 0)
  for (const absent of ['headers', 'cacheRetention', 'reasoning', 'transport', 'timeoutMs', 'thinkingBudgets', 'websocketConnectTimeoutMs', 'catalogError', 'identity', 'apiKeyEnv']) {
    assert.ok(!(absent in profile), absent)
  }
})

test('提供方：auth 只有 apiKey（假的 kimiCodingProvider 带着 oauth，结果里没有）；模型的 provider 是 forge-kimi、input 只有 text、baseUrl 是给的；stream 与 streamSimple 交给 pi 的选项里只多一个 fetch，别的键原样（同一个值）', async () => {
  const s = setup()
  await s.inner.resolveModel(ROUTE, MODEL)
  const provider = s.profile().piProvider
  const kimi = /** @type {(typeof s.fake.providers)[number]} */ (s.fake.providers[0])
  assert.equal(s.fake.providers.length, 1)
  assert.deepEqual(Object.keys(provider).sort(), ['auth', 'baseUrl', 'getModels', 'id', 'name', 'stream', 'streamSimple'])
  assert.equal(provider.id, ROUTE)
  assert.equal(provider.name, ROUTE)
  assert.equal(provider.baseUrl, BASE_URL)
  assert.ok('oauth' in kimi.auth)
  assert.deepEqual(Object.keys(provider.auth), ['apiKey'])
  assert.equal(provider.auth.apiKey, kimi.auth.apiKey)
  const models = provider.getModels()
  assert.equal(provider.getModels(), models, '模型表建一次')
  const original = kimi.getModels()
  assert.deepEqual(models.map((model) => model.id), original.map((model) => model.id))
  for (const [index, model] of models.entries()) {
    const from = /** @type {PiModel} */ (original[index])
    assert.equal(model.provider, ROUTE)
    assert.deepEqual(model.input, ['text'])
    assert.equal(model.baseUrl, BASE_URL)
    assert.deepEqual({ ...model, provider: from.provider, input: from.input, baseUrl: from.baseUrl }, from, model.id + '：别的字段原样')
  }
  // 选项：只多一个 fetch
  for (const method of /** @type {const} */ (['stream', 'streamSimple'])) {
    const signal = new AbortController().signal
    /** @type {PiStreamOptions} */
    const given = { apiKey: keyOf('opt'), maxRetries: 0, headers: { 'user-agent': FAKE_UA }, signal, reasoning: 'high' }
    const before = kimi.optionsSeen.length
    // 在任何上下文之外调：旁观的 fetch 拒绝，这里只看选项
    await lastEvent(provider[method](/** @type {PiModel} */ (models[0]), { messages: [] }, given))
    const passed = /** @type {PiStreamOptions} */ (kimi.optionsSeen[before])
    assert.deepEqual(Object.keys(passed).sort(), [...Object.keys(given), 'fetch'].sort(), method)
    for (const key of Object.keys(given)) assert.equal(passed[key], given[key], method + '：' + key + ' 原样')
    assert.equal(typeof passed.fetch, 'function')
    assert.deepEqual(Object.keys(given).sort(), ['apiKey', 'headers', 'maxRetries', 'reasoning', 'signal'], '给的那个对象没被改')
  }
  assert.deepEqual(s.seen, [])
  assert.deepEqual(s.inner.stats().refused, { NO_REQUEST_CONTEXT: 2 })
  // 不给 baseUrl：用提供方目录里的地址
  const plain = setup({ baseUrl: null })
  await plain.inner.resolveModel(ROUTE, MODEL)
  assert.equal(plain.profile().piProvider.baseUrl, FAKE_BASE_URL)
  assert.ok(plain.profile().piProvider.getModels().every((model) => model.baseUrl === FAKE_BASE_URL))
})

test('旁观的 fetch：转交的 url、init 与收到的是同一个对象，init 的头一个没多、一个没改；observe 收到状态码与 retry-after；每次调用现取 deps.fetch()（中途换掉，下一次就用新的）', async () => {
  const s = setup({ upstream: (entry) => upstreamResponse(textSpec('first', { retryAfter: '17' }), entry.signal) })
  const kimi = () => /** @type {(typeof s.fake.providers)[number]} */ (s.fake.providers[0])
  /** @type {Array<{ url: unknown, init: RequestInit | undefined, headers: unknown }>} */
  const given = []
  // 在提供方与旁观的 fetch 之间插一个记录：记下提供方交给 fetch 的两个对象与那一刻的头
  await s.inner.resolveModel(ROUTE, MODEL)
  const streamSimple = kimi().streamSimple
  kimi().streamSimple = (model, context, options) => {
    const observer = /** @type {NonNullable<PiStreamOptions['fetch']>} */ (options.fetch)
    return streamSimple(model, context, { ...options, fetch: (url, init) => { given.push({ url, init, headers: structuredClone(init?.headers) }); return observer(url, init) } })
  }
  /** @type {Observed[]} */
  const observed = []
  const first = await drain(s.inner.attempt(keyOf('A'), (o) => observed.push(o)).stream(request('one')))
  assert.equal(textOf(first.chunks), 'first')
  assert.deepEqual(observed, [{ status: 200, retryAfter: '17' }])
  assert.equal(s.seen.length, 1)
  const [sent] = given
  const [arrived] = s.seen
  assert.equal(arrived?.url, sent?.url, 'url 是同一个')
  assert.equal(arrived?.init, sent?.init, 'init 是同一个对象')
  assert.deepEqual(arrived?.init?.headers, sent?.headers, '头一个没多、一个没改')
  assert.equal(arrived?.authorization, 'Bearer ' + keyOf('A'))
  assert.equal(arrived?.userAgent, FAKE_UA)
  // 换掉 deps.fetch：下一次就用新的
  /** @type {unknown[]} */
  const second = []
  s.setFetch(async (_url, init) => { second.push(init); return upstreamResponse(jsonSpec(429, QUOTA_BODY, '42'), init?.signal) })
  /** @type {Observed[]} */
  const observed2 = []
  const quota = await drain(s.inner.attempt(keyOf('B'), (o) => observed2.push(o)).stream(request('two')))
  assert.equal(second.length, 1)
  assert.equal(second[0], given[1]?.init)
  assert.equal(s.seen.length, 1, '旧的 fetch 没再被调')
  assert.deepEqual(observed2, [{ status: 429, retryAfter: '42' }])
  assert.deepEqual(quota.chunks.map((chunk) => chunk.type), ['usage', 'finish'])
  assert.deepEqual(s.inner.stats().refused, {})
})

// ── 按池复用与规矩 ──

test('P1 一个实例：20 次尝试（依次 12 次、同时 8 次，A、B 两把）只建一个实例；每次尝试的 key 恰好交出一次；罐头 fetch 看到的是各自的 key', async () => {
  const s = setup()
  const keys = [keyOf('A'), keyOf('B')]
  for (let n = 0; n < 12; n += 1) {
    const key = /** @type {string} */ (keys[n % 2])
    const result = await drain(s.inner.attempt(key, () => {}).stream(request('seq' + n)))
    assert.equal(textOf(result.chunks), 'answer seq' + n)
  }
  const together = await Promise.all(Array.from({ length: 8 }, (_, n) => drain(s.inner.attempt(/** @type {string} */ (keys[n % 2]), () => {}).stream(request('par' + n)))))
  together.forEach((result, n) => assert.equal(textOf(result.chunks), 'answer par' + n))
  const stats = s.inner.stats()
  assert.equal(stats.constructions, 1)
  assert.equal(s.fake.instances.length, 1)
  assert.equal(s.instance()?.calls.resolveApiKey, 20, 'resolveApiKey 恰好 20 次')
  assert.deepEqual(stats.refused, {}, '每一次都交出了（没有一次被拒）')
  assert.equal(stats.openStreamContexts, 0)
  assert.equal(s.seen.length, 20)
  for (const entry of s.seen) {
    const n = Number(/(\d+)$/.exec(entry.text)?.[1])
    assert.equal(entry.authorization, 'Bearer ' + keys[n % 2], entry.text)
  }
})

test('P2 并发各带各的 key 与观察：32 次尝试一半 A 一半 B，罐头 fetch 等齐了再按打乱的顺序回，每个请求一个独一无二的 retry-after，429 额度、200、429 限并发混着', async () => {
  const rnd = seeded(20261206)
  /** @type {Array<{ entry: Seen, answer: () => void }>} */
  const waiting = []
  /** @type {(entry: Seen) => UpstreamSpec} */
  const specOf = (entry) => {
    const n = Number(/(\d+)$/.exec(entry.text)?.[1])
    const retryAfter = String(3000 + n)
    if (n % 3 === 0) return jsonSpec(429, QUOTA_BODY, retryAfter)
    if (n % 3 === 1) return textSpec('answer p2-' + n, { retryAfter })
    return jsonSpec(429, BUSY_BODY, retryAfter)
  }
  const s = setup({
    upstream: (entry) => new Promise((resolve) => {
      waiting.push({ entry, answer: () => resolve(upstreamResponse(specOf(entry), entry.signal)) })
      if (waiting.length === 32) {
        const order = waiting.map((_, index) => index)
        for (let i = order.length - 1; i > 0; i -= 1) {
          const j = Math.floor(rnd() * (i + 1))
          ;[order[i], order[j]] = [/** @type {number} */ (order[j]), /** @type {number} */ (order[i])]
        }
        if (order.every((value, index) => value === index)) order.reverse()
        void (async () => { for (const index of order) { waiting[index]?.answer(); await new Promise((r) => setImmediate(r)) } })()
      }
    }),
  })
  const runs = Array.from({ length: 32 }, (_, n) => {
    const key = n % 2 === 0 ? keyOf('A') : keyOf('B')
    /** @type {Observed[]} */
    const observed = []
    return { n, key, observed, result: drain(s.inner.attempt(key, (o) => observed.push(o)).stream(request('p2-' + n))) }
  })
  for (const run of runs) {
    const result = await run.result
    const label = 'p2-' + run.n
    assert.equal(result.thrown, null, label)
    const mine = s.seen.filter((entry) => entry.text === 'tag:' + label)
    assert.equal(mine.length, 1, label + '：恰好一个罐头请求')
    assert.equal(mine[0]?.authorization, 'Bearer ' + run.key, label + '：带的是它那次的 key')
    const retryAfter = String(3000 + run.n)
    if (run.n % 3 === 1) {
      assert.equal(textOf(result.chunks), 'answer ' + label)
      assert.deepEqual(run.observed, [{ status: 200, retryAfter }], label)
    } else {
      const failure = result.chunks.at(-1)?.reason?.failure
      assert.equal(failure?.code, 'RATE_LIMIT', label)
      assert.ok(failure?.message.includes(run.n % 3 === 0 ? '5-hour usage limit' : 'concurrent request limit'), label + '：' + failure?.message)
      assert.deepEqual(run.observed, [{ status: 429, retryAfter }], label)
    }
  }
  const arrival = waiting.map((entry) => entry.entry.text)
  assert.equal(new Set(arrival).size, 32)
  assert.equal(s.inner.stats().openStreamContexts, 0)
  assert.deepEqual(s.inner.stats().refused, {})
  assert.equal(s.inner.stats().constructions, 1)
})

test('P3 同一把 key：两次尝试用同一把 key、不同的 retry-after、倒序回答——各自的观察是各自的值', async () => {
  const s = setup({
    upstream: async (entry) => {
      const slow = entry.text === 'tag:p3-slow'
      await sleep(slow ? 40 : 2)
      return upstreamResponse(slow ? jsonSpec(429, BUSY_BODY, '51') : textSpec('fast', { retryAfter: '52' }), entry.signal)
    },
  })
  const key = keyOf('same')
  /** @type {Observed[]} */
  const slowSeen = []
  /** @type {Observed[]} */
  const fastSeen = []
  const [slow, fast] = await Promise.all([
    drain(s.inner.attempt(key, (o) => slowSeen.push(o)).stream(request('p3-slow'))),
    drain(s.inner.attempt(key, (o) => fastSeen.push(o)).stream(request('p3-fast'))),
  ])
  assert.deepEqual(slowSeen, [{ status: 429, retryAfter: '51' }])
  assert.deepEqual(fastSeen, [{ status: 200, retryAfter: '52' }])
  assert.equal(slow.chunks.at(-1)?.reason?.failure?.code, 'RATE_LIMIT')
  assert.equal(textOf(fast.chunks), 'fast')
  assert.deepEqual(s.seen.map((entry) => entry.authorization), ['Bearer ' + key, 'Bearer ' + key])
  assert.deepEqual(s.inner.stats().refused, {})
})

/**
 * 在一个环境里用一种方式调 fn，回 fn 的结局。
 * @param {FakeFrame['run'] | null} frame null 是不在任何环境里
 * @param {string} way
 * @param {() => Promise<unknown>} fn
 * @returns {Promise<unknown>}
 */
function callIn(frame, way, fn) {
  const enter = frame ?? ((/** @type {() => any} */ f) => f())
  return new Promise((resolve) => {
    const go = () => { void outcome(fn()).then(resolve) }
    switch (way) {
      case 'sync': enter(go); break
      case 'setTimeout': enter(() => setTimeout(go, 1)); break
      case 'queueMicrotask': enter(() => queueMicrotask(go)); break
      case 'setImmediate': enter(() => setImmediate(go)); break
      case 'detached promise': enter(() => { void Promise.resolve().then(go) }); break
      case 'EventEmitter': {
        const emitter = enter(() => { const e = new EventEmitter(); e.once('go', go); return e })
        enter(() => emitter.emit('go'))
        break
      }
      case 'worker message': enter(() => {
        const worker = new Worker('require("node:worker_threads").parentPort.postMessage("go")', { eval: true })
        worker.once('message', () => { go(); void worker.terminate() })
      })
        break
      default: throw new Error('不认识的方式 ' + way)
    }
  })
}
const SEVEN_WAYS = ['sync', 'setTimeout', 'queueMicrotask', 'setImmediate', 'detached promise', 'EventEmitter', 'worker message']

test('P4 写错的外层碰上活帧：Y（key B）停在第一块之后；X 不经包装直接对实例 stream() 取第一次 next()，在 Y 的帧里用七种方式调——每一种都 NOT_IN_OWN_STEP，罐头 fetch 不多一次，Y 的观察不动；对照：没有环境、目录环境、已关的环境、经包装', async () => {
  const hold = gate()
  let armCatalog = /** @type {null | (() => Promise<void>)} */ (null)
  const s = setup({
    variant: { hooks: { resolveModel: () => armCatalog?.() } },
    upstream: (entry) => {
      if (entry.text === 'tag:y') return upstreamResponse(textSpec('Y answer', { retryAfter: '2001', hold: hold.promise }), entry.signal)
      if (entry.text === 'tag:xok') return upstreamResponse(textSpec('XOK answer', { retryAfter: '2002' }), entry.signal)
      return upstreamResponse(textSpec('answer ' + entry.text, { retryAfter: '2003' }), entry.signal)
    },
  })
  // 先有一个已经结束的 Z（取它的帧当「已关的环境」）
  await drain(s.inner.attempt(keyOf('Z'), () => {}).stream(request('z')))
  const closedFrame = /** @type {Seen} */ (s.seen[0]).frame
  /** @type {Observed[]} */
  const yObserved = []
  const y = s.inner.attempt(keyOf('B'), (o) => yObserved.push(o)).stream(request('y'))[Symbol.asyncIterator]()
  const yFirst = await y.next()
  assert.equal(yFirst.done, false)
  const yEntry = /** @type {Seen} */ (s.seen.find((entry) => entry.text === 'tag:y'))
  assert.deepEqual(yObserved, [{ status: 200, retryAfter: '2001' }])
  const instance = /** @type {NonNullable<ReturnType<typeof s.instance>>} */ (s.instance())
  const seenBefore = s.seen.length
  const xKey = keyOf('A')
  /** 不经包装的 X：直接对实例 stream()，拿它的迭代器。 */
  const bareX = () => instance.stream(request('x'))[Symbol.asyncIterator]()
  for (const way of SEVEN_WAYS) {
    const x = bareX()
    assert.equal(await callIn(yEntry.frame, way, () => x.next()), 'NOT_IN_OWN_STEP', way)
  }
  assert.equal(s.seen.length, seenBefore, '罐头 fetch 一次也没多')
  assert.deepEqual(yObserved, [{ status: 200, retryAfter: '2001' }], 'Y 的观察没动')
  assert.deepEqual(s.inner.stats().refused, { NOT_IN_OWN_STEP: 7 })
  // 对照
  assert.equal(await callIn(null, 'sync', () => bareX().next()), 'NO_REQUEST_CONTEXT', '没有环境')
  assert.equal(await callIn(closedFrame, 'sync', () => bareX().next()), 'CONTEXT_CLOSED', '已关的环境')
  /** @type {unknown} */
  let inCatalog = null
  armCatalog = async () => { inCatalog = await outcome(bareX().next()) }
  await s.inner.resolveModel(ROUTE, MODEL)
  armCatalog = null
  assert.equal(inCatalog, 'NOT_A_STREAM_CONTEXT', '目录环境')
  /** @type {Observed[]} */
  const xObserved = []
  const xok = /** @type {Drained} */ (await new Promise((resolve) => yEntry.frame(() => { void drain(s.inner.attempt(xKey, (o) => xObserved.push(o)).stream(request('xok'))).then(resolve) })))
  assert.equal(textOf(xok.chunks), 'XOK answer', '经包装：拿到自己的回答')
  assert.deepEqual(xObserved, [{ status: 200, retryAfter: '2002' }])
  assert.equal(s.seen.find((entry) => entry.text === 'tag:xok')?.authorization, 'Bearer ' + xKey, '经包装：带的是 A')
  assert.equal(s.seen.length, seenBefore + 1)
  // 放行 Y：照常完成，拿到自己的回答
  hold.open()
  /** @type {InnerChunk[]} */
  const rest = []
  for (;;) {
    const next = await y.next()
    if (next.done === true) break
    rest.push(next.value)
  }
  assert.equal(textOf(rest), 'Y answer')
  assert.deepEqual(yObserved, [{ status: 200, retryAfter: '2001' }])
  assert.deepEqual(s.inner.stats().refused, { NOT_IN_OWN_STEP: 7, NO_REQUEST_CONTEXT: 1, CONTEXT_CLOSED: 1, NOT_A_STREAM_CONTEXT: 1 })
  assert.equal(s.inner.stats().openStreamContexts, 0)
})

test('P5 被丢下的请求：X（A）取到第一块就不再取、也不调 return()；在它的帧里直接要 key 是 NOT_IN_OWN_STEP，带 A 直接调提供方被旁观的 fetch 拒为 DUPLICATE_FETCH，罐头 fetch 不多一次', async () => {
  const s = setup()
  const key = keyOf('A')
  // 取第一块就丢下：不再取，也不 return()，迭代器只活在这个函数里
  assert.equal(await (async () => (await s.inner.attempt(key, () => {}).stream(request('abandoned'))[Symbol.asyncIterator]().next()).done)(), false)
  const frame = /** @type {Seen} */ (s.seen[0]).frame
  const instance = /** @type {NonNullable<ReturnType<typeof s.instance>>} */ (s.instance())
  const profile = s.profile()
  assert.equal(await outcome(frame(() => instance.config.resolveApiKey(ROUTE, profile))), 'NOT_IN_OWN_STEP')
  const event = await frame(() => lastEvent(profile.piProvider.streamSimple(/** @type {PiModel} */ (profile.piProvider.getModels()[0]), { messages: [] }, { apiKey: key, maxRetries: 0 })))
  assert.equal(event?.type, 'error')
  assert.match(String(event?.error?.errorMessage), /DUPLICATE_FETCH/)
  assert.equal(s.seen.length, 1, '罐头 fetch 不多一次')
  assert.deepEqual(s.inner.stats().refused, { NOT_IN_OWN_STEP: 1, DUPLICATE_FETCH: 1 })
  assert.equal(s.inner.stats().openStreamContexts, 1, '被丢下的上下文一直开着（里面已经没有 key）')
})

test('P6 共用泵：R1、R2 同用 B，R3 用 A；R2、R3 都在 R1 的上下文名下发出，被拒为 DUPLICATE_FETCH；R1 的观察是它自己的 200 / 8001', async () => {
  const hold = gate()
  const s = setup({
    variant: { sharedPump: 'global' },
    upstream: async (entry) => {
      if (entry.text === 'tag:r1') return upstreamResponse(textSpec('R1 answer', { retryAfter: '8001', hold: hold.promise }), entry.signal)
      await sleep(80)
      return upstreamResponse(jsonSpec(429, BUSY_BODY, '8002'), entry.signal)
    },
  })
  /** @type {Record<string, Observed[]>} */
  const observed = { r1: [], r2: [], r3: [] }
  const r1 = drain(s.inner.attempt(keyOf('B'), (o) => observed.r1?.push(o)).stream(request('r1')))
  await waitUntil(() => s.seen.length === 1, 'R1 到上游')
  const [r2, r3] = await Promise.all([
    drain(s.inner.attempt(keyOf('B'), (o) => observed.r2?.push(o)).stream(request('r2'))),
    drain(s.inner.attempt(keyOf('A'), (o) => observed.r3?.push(o)).stream(request('r3'))),
  ])
  for (const [label, result] of /** @type {const} */ ([['R2', r2], ['R3', r3]])) {
    const failure = result.chunks.at(-1)?.reason?.failure
    assert.equal(result.chunks.at(-1)?.reason?.kind, 'error', label)
    assert.match(String(failure?.message), /DUPLICATE_FETCH/, label)
  }
  hold.open()
  assert.equal(textOf((await r1).chunks), 'R1 answer')
  assert.deepEqual(observed.r1, [{ status: 200, retryAfter: '8001' }])
  assert.deepEqual(observed.r2, [])
  assert.deepEqual(observed.r3, [])
  assert.deepEqual(s.seen.map((entry) => entry.text), ['tag:r1'])
  assert.deepEqual(s.inner.stats().refused, { DUPLICATE_FETCH: 2 })
})

test('P7 streamIn 同步抛错：stream() 同步抛错的变体——attempt().stream() 抛出原错误（同一个对象）；开着的上下文回到 0；在抛错前那一刻的帧里要 key 是 CONTEXT_CLOSED', async () => {
  const s = setup({ variant: { throwInStream: true } })
  /** @type {unknown} */
  let thrown = null
  try {
    s.inner.attempt(keyOf('A'), () => {}).stream(request('p7'))
  } catch (error) {
    thrown = error
  }
  const instance = /** @type {NonNullable<ReturnType<typeof s.instance>>} */ (s.instance())
  assert.equal(thrown, instance.thrownInStream[0], '同一个对象')
  assert.equal(s.inner.stats().openStreamContexts, 0)
  assert.equal(await outcome(s.frame(0)(() => instance.config.resolveApiKey(ROUTE, s.profile()))), 'CONTEXT_CLOSED')
  assert.deepEqual(s.seen, [])
  assert.deepEqual(s.inner.stats().refused, { CONTEXT_CLOSED: 1 })
})

test('P8 每一种退出都关：正常走完、内层抛 TIMEOUT、消费方 break、消费方 throw()、中止（finish{aborted}）、出内容前 finish{error}——之后开着的上下文都是 0；在它的帧里要 key、发请求都是 CONTEXT_CLOSED', async () => {
  const s = setup({
    upstream: (entry) => {
      if (entry.text === 'tag:stall') return untilAborted(entry.signal)
      if (entry.text === 'tag:error') return upstreamResponse(jsonSpec(429, QUOTA_BODY, '30'), entry.signal)
      return upstreamResponse(textSpec('answer ' + entry.text), entry.signal)
    },
  })
  /** @type {Array<[string, (frames: number) => Promise<void>]>} */
  const exits = [
    ['正常走完', async () => { assert.equal(textOf((await drain(s.inner.attempt(keyOf('A'), () => {}).stream(request('ok')))).chunks), 'answer tag:ok') }],
    ['内层抛 TIMEOUT', async () => {
      const result = await drain(s.inner.attempt(keyOf('A'), () => {}).stream(request('timeout', { fakeThrow: { code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 300000ms' } })))
      assert.equal(codeOf(result.thrown), 'TIMEOUT')
    }],
    ['消费方 break', async () => {
      for await (const _chunk of s.inner.attempt(keyOf('A'), () => {}).stream(request('break'))) break
    }],
    ['消费方 throw()', async () => {
      const it = s.inner.attempt(keyOf('A'), () => {}).stream(request('throw'))[Symbol.asyncIterator]()
      await it.next()
      const own = new Error('consumer threw')
      assert.equal(await it.throw?.(own).then(() => null, (error) => error), own)
    }],
    ['中止', async () => {
      const controller = new AbortController()
      const pending = drain(s.inner.attempt(keyOf('A'), () => {}).stream(request('stall', { signal: controller.signal })))
      await waitUntil(() => s.seen.some((entry) => entry.text === 'tag:stall'), '停住的请求到上游')
      controller.abort()
      const result = await pending
      assert.equal(result.chunks.at(-1)?.reason?.kind, 'aborted')
    }],
    ['出内容前 finish{error}', async () => {
      const result = await drain(s.inner.attempt(keyOf('A'), () => {}).stream(request('error')))
      assert.equal(result.chunks.at(-1)?.reason?.kind, 'error')
    }],
  ]
  for (const [label, exit] of exits) {
    const index = s.instance()?.frames.length ?? 0
    const seenBefore = s.seen.length
    await exit(index)
    assert.equal(s.inner.stats().openStreamContexts, 0, label)
    const frame = s.frame(index)
    const before = s.inner.stats().refused.CONTEXT_CLOSED ?? 0
    const instance = /** @type {NonNullable<ReturnType<typeof s.instance>>} */ (s.instance())
    assert.equal(await outcome(frame(() => instance.config.resolveApiKey(ROUTE, s.profile()))), 'CONTEXT_CLOSED', label + '：要 key')
    const event = await frame(() => lastEvent(s.profile().piProvider.streamSimple(/** @type {PiModel} */ (s.profile().piProvider.getModels()[0]), { messages: [] }, { apiKey: keyOf('A'), maxRetries: 0 })))
    assert.match(String(event?.error?.errorMessage), /CONTEXT_CLOSED/, label + '：发请求')
    assert.equal(s.inner.stats().refused.CONTEXT_CLOSED, before + 2, label)
    assert.equal(s.seen.length, seenBefore + 1, label + '：罐头 fetch 只多这一次尝试自己的')
  }
  assert.deepEqual(Object.keys(s.inner.stats().refused), ['CONTEXT_CLOSED'])
})

test('P9 key 只交一次、只在自己的步里：调两次的变体 KEY_ALREADY_ISSUED，resolveApiKey 前多一个 await 的变体 NOT_IN_OWN_STEP，罐头 fetch 都是 0 次；活的上下文里问别的路由名是 CONTEXT_MISMATCH；外层给空 key 是 MISSING_CREDENTIAL', async () => {
  for (const [variant, code] of /** @type {Array<[FakeDshPiOptions, string]>} */ ([[{ keyTwice: true }, 'KEY_ALREADY_ISSUED'], [{ awaitBeforeKey: true }, 'NOT_IN_OWN_STEP']])) {
    const s = setup({ variant })
    const result = await drain(s.inner.attempt(keyOf('A'), () => {}).stream(request('p9')))
    assert.equal(codeOf(result.thrown), code)
    assert.deepEqual(result.chunks, [])
    assert.deepEqual(s.seen, [])
    assert.deepEqual(s.inner.stats().refused, { [code]: 1 })
    assert.equal(s.inner.stats().openStreamContexts, 0)
  }
  const hold = gate()
  const s = setup({ upstream: (entry) => upstreamResponse(textSpec('live', { hold: hold.promise }), entry.signal) })
  const live = s.inner.attempt(keyOf('A'), () => {}).stream(request('live'))[Symbol.asyncIterator]()
  await live.next()
  const instance = /** @type {NonNullable<ReturnType<typeof s.instance>>} */ (s.instance())
  assert.equal(await outcome(/** @type {Seen} */ (s.seen[0]).frame(() => instance.config.resolveApiKey('kimi-coding', s.profile()))), 'CONTEXT_MISMATCH')
  const empty = await drain(s.inner.attempt('', () => {}).stream(request('empty')))
  assert.equal(codeOf(empty.thrown), 'MISSING_CREDENTIAL')
  assert.equal(s.seen.length, 1)
  hold.open()
  await live.return?.()
  assert.deepEqual(s.inner.stats().refused, { CONTEXT_MISMATCH: 1, MISSING_CREDENTIAL: 1 })
  assert.equal(s.inner.stats().openStreamContexts, 0)
})

test('P10 上游只放行一次、放行就清：放行之后在它的帧里再调提供方是 DUPLICATE_FETCH、再要 key 被拒；还没交 key 的上下文里带任何 key 调提供方是 KEY_MISMATCH；请求带的不是交出去的那把（改过 authorization 的坏提供方）是 KEY_MISMATCH', { timeout: 20_000 }, async () => {
  const hold = gate()
  // 只有被放行的那一个请求停在第一块之后；别的请求（守门坏了、被放行到上游的那几个）照常答完，这条测试就红而不是挂住
  const s = setup({ upstream: (entry) => upstreamResponse(textSpec('held', { hold: entry.text === 'tag:admitted' ? hold.promise : Promise.resolve() }), entry.signal) })
  const key = keyOf('A')
  const it = s.inner.attempt(key, () => {}).stream(request('admitted'))[Symbol.asyncIterator]()
  await it.next()
  const frame = /** @type {Seen} */ (s.seen[0]).frame
  const instance = /** @type {NonNullable<ReturnType<typeof s.instance>>} */ (s.instance())
  const profile = s.profile()
  const model = /** @type {PiModel} */ (profile.piProvider.getModels()[0])
  const dup = await frame(() => lastEvent(profile.piProvider.streamSimple(model, { messages: [] }, { apiKey: key, maxRetries: 0 })))
  assert.match(String(dup?.error?.errorMessage), /DUPLICATE_FETCH/)
  assert.equal(await outcome(frame(() => instance.config.resolveApiKey(ROUTE, profile))), 'NOT_IN_OWN_STEP', '放行之后再要 key 被拒')
  assert.equal(s.seen.length, 1)
  // 还没交 key 的上下文：建了流、还没取（帧是 stream() 里 profiles() 那一刻的）
  const framesBefore = instance.frames.length
  const notYet = s.inner.attempt(keyOf('W'), () => {}).stream(request('not-yet'))[Symbol.asyncIterator]()
  const notYetFrame = s.frame(framesBefore)
  for (const anyKey of [keyOf('W'), keyOf('A')]) {
    const event = await notYetFrame(() => lastEvent(profile.piProvider.streamSimple(model, { messages: [] }, { apiKey: anyKey, maxRetries: 0 })))
    assert.match(String(event?.error?.errorMessage), /KEY_MISMATCH/)
  }
  await notYet.return?.()
  hold.open()
  await it.return?.()
  assert.equal(s.seen.length, 1)
  assert.deepEqual(s.inner.stats().refused, { DUPLICATE_FETCH: 1, NOT_IN_OWN_STEP: 1, KEY_MISMATCH: 2 })
  // 坏提供方：发请求时换了 authorization
  const swapped = setup({ variant: { swapAuthorization: keyOf('other') } })
  const result = await drain(swapped.inner.attempt(keyOf('A'), () => {}).stream(request('swap')))
  assert.match(String(result.chunks.at(-1)?.reason?.failure?.message), /KEY_MISMATCH/)
  assert.deepEqual(swapped.seen, [])
  assert.deepEqual(swapped.inner.stats().refused, { KEY_MISMATCH: 1 })
  assert.equal(swapped.inner.stats().openStreamContexts, 0)
  assert.equal(s.inner.stats().openStreamContexts, 0)
})

test('P10b DSH 交来自己的 fetch：请求选项里带 fetch 的请求被拒为 FOREIGN_FETCH（计数加一、记一行），这次尝试以 finish{error} 结束、消息带码；DSH 的 fetch 与罐头 fetch 都一次没调，key 没交给上游；开着的上下文回到 0；不带的照常', async () => {
  let dshFetchCalls = 0
  const s = setup({ variant: { passFetch: async () => { dshFetchCalls += 1; throw new Error('DSH 自己的 fetch 不该被调') } } })
  /** @type {Observed[]} */
  const observed = []
  const result = await drain(s.inner.attempt(keyOf('A'), (o) => observed.push(o)).stream(request('foreign')))
  assert.equal(result.thrown, null)
  const finish = result.chunks.at(-1)
  assert.equal(finish?.type, 'finish')
  assert.equal(finish?.reason?.kind, 'error')
  assert.match(String(finish?.reason?.failure?.message), /FOREIGN_FETCH/)
  // 消息里没有 DSH 当成连接出错去重试的字样（fetch、network、connection、socket 这几个词）
  assert.doesNotMatch(String(finish?.reason?.failure?.message), /\b(?:network|connection|socket|fetch)\b/i)
  assert.equal(dshFetchCalls, 0)
  assert.deepEqual(s.seen, [])
  assert.deepEqual(observed, [])
  assert.deepEqual(s.inner.stats().refused, { FOREIGN_FETCH: 1 })
  assert.equal(s.inner.stats().openStreamContexts, 0)
  assert.equal(s.warnings.filter((line) => line.includes('FOREIGN_FETCH')).length, 1)
  assert.ok(!s.warnings.some((line) => line.includes(keyOf('A'))))
  // 对照：同一个池、DSH 不交 fetch，照常走完
  const plain = setup()
  const ok = await drain(plain.inner.attempt(keyOf('A'), () => {}).stream(request('plain')))
  assert.equal(textOf(ok.chunks), 'answer plain')
  assert.deepEqual(plain.inner.stats().refused, {})
})

test('P11 目录：resolveModel 经一个目录上下文进同一个实例，罐头 fetch 0 次、拒绝 0 次、不多建；resolveModel 里发请求的变体被拒 NOT_A_STREAM_CONTEXT；端口的 listModels 不进实例，结果是假提供方模型表的映射；目录上下文里要 key 是 NOT_A_STREAM_CONTEXT', async () => {
  let probe = /** @type {null | (() => Promise<void>)} */ (null)
  const s = setup({ variant: { hooks: { resolveModel: () => probe?.() } } })
  await drain(s.inner.attempt(keyOf('A'), () => {}).stream(request('first')))
  const instance = /** @type {NonNullable<ReturnType<typeof s.instance>>} */ (s.instance())
  const info = await s.inner.resolveModel(ROUTE, MODEL)
  assert.deepEqual({ provider: info.provider, id: info.id, name: info.name, inputModalities: info.inputModalities }, { provider: ROUTE, id: MODEL, name: 'kimi-for-coding', inputModalities: ['text'] })
  assert.equal(s.seen.length, 1)
  assert.deepEqual(s.inner.stats().refused, {})
  assert.equal(s.inner.stats().constructions, 1)
  assert.equal(s.fake.instances.length, 1)
  assert.equal(instance.calls.resolveModel, 1)
  // 端口的 listModels：不进实例
  const calls = { ...instance.calls }
  const listed = await s.inner.listModels(ROUTE)
  assert.deepEqual(instance.calls, calls, '假类的 listModels、resolveApiKey 一次也没被调')
  assert.deepEqual(listed, DSH_MODELS.models.map((model) => ({ provider: ROUTE, id: model.id, name: model.name, inputModalities: ['text'] })))
  assert.deepEqual(await s.inner.listModels('kimi-coding'), [])
  // 目录上下文里要 key
  /** @type {unknown} */
  let inCatalog = null
  probe = async () => { inCatalog = await outcome(instance.config.resolveApiKey(ROUTE, s.profile())) }
  await s.inner.resolveModel(ROUTE, MODEL)
  assert.equal(inCatalog, 'NOT_A_STREAM_CONTEXT')
  assert.deepEqual(s.inner.stats().refused, { NOT_A_STREAM_CONTEXT: 1 })
  // resolveModel 里发请求的变体
  const leaky = setup({ variant: { fetchInResolveModel: true } })
  const leakyInfo = await leaky.inner.resolveModel(ROUTE, MODEL)
  assert.equal(leakyInfo.id, MODEL)
  assert.deepEqual(leaky.seen, [])
  assert.deepEqual(leaky.inner.stats().refused, { NOT_A_STREAM_CONTEXT: 1 })
})

test('P12 拒绝都计数、都上报：九种码各引出一次——refused[码] 恰好加一、logger.warn 恰好一行（有码、有池名、没有 key），错误有不可改的自有 code 与 failure、消息里没有 key；describeRefusals 写出不为 0 的码与次数，全为 0 回 null；onReplayDegrade 在上下文里计 replayDegraded、记一行，之外计 replayDegradeNoContext', async () => {
  /** 从提供方拿到池里那一个旁观的 fetch（假提供方记下了它收到的选项）。 @param {ReturnType<typeof setup>} s */
  const observerOf = (s) => /** @type {NonNullable<PiStreamOptions['fetch']>} */ (s.fake.providers[0]?.optionsSeen[0]?.fetch)
  /** 直接调旁观的 fetch，带这把 key。 @param {ReturnType<typeof setup>} s @param {string} key */
  const fetchWith = (s, key) => observerOf(s)(BASE_URL + '/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + key } })
  /** @typedef {{ resolveModel?: () => Promise<void> }} Hooks */
  /** @type {Array<[KimiRefusalCode, FakeDshPiOptions, (s: ReturnType<typeof setup>, hooks: Hooks) => Promise<unknown>]>} */
  const cases = [
    ['NO_REQUEST_CONTEXT', {}, async (s) => s.instance()?.config.resolveApiKey(ROUTE, s.profile())],
    ['CONTEXT_MISMATCH', {}, async (s) => s.seen[0]?.frame(() => s.instance()?.config.resolveApiKey('kimi-coding', s.profile()))],
    ['CONTEXT_CLOSED', {}, async (s) => s.frame(0)(() => s.instance()?.config.resolveApiKey(ROUTE, s.profile()))],
    ['NOT_IN_OWN_STEP', {}, async (s) => s.seen[0]?.frame(() => s.instance()?.config.resolveApiKey(ROUTE, s.profile()))],
    ['KEY_ALREADY_ISSUED', { keyTwice: true }, async (s) => drain(s.inner.attempt(keyOf('A'), () => {}).stream(request('twice'))).then((r) => { throw r.thrown })],
    ['MISSING_CREDENTIAL', {}, async (s) => drain(s.inner.attempt('', () => {}).stream(request('empty'))).then((r) => { throw r.thrown })],
    ['NOT_A_STREAM_CONTEXT', {}, async (s, hooks) => {
      /** @type {unknown} */
      let caught = null
      hooks.resolveModel = async () => { await s.instance()?.config.resolveApiKey(ROUTE, s.profile()).catch((error) => { caught = error }) }
      await s.inner.resolveModel(ROUTE, MODEL)
      delete hooks.resolveModel
      throw caught
    }],
    ['DUPLICATE_FETCH', {}, async (s) => s.seen[0]?.frame(() => fetchWith(s, keyOf('A')))],
    ['KEY_MISMATCH', {}, async (s) => {
      const index = s.instance()?.frames.length ?? 0
      const it = s.inner.attempt(keyOf('M'), () => {}).stream(request('mismatch'))[Symbol.asyncIterator]()
      try {
        await s.frame(index)(() => fetchWith(s, keyOf('M')))
      } finally {
        await it.return?.()
      }
    }],
  ]
  for (const [code, variant, provoke] of cases) {
    /** @type {Hooks} */
    const hooks = {}
    const hold = gate()
    const s = setup({
      variant: { ...variant, hooks },
      upstream: (entry) => upstreamResponse(textSpec('held', { hold: entry.text === 'tag:live' ? hold.promise : Promise.resolve() }), entry.signal),
    })
    // 准备：一个结束了的（帧 0）、一个活着的（罐头 fetch 第一个请求的帧）
    if (variant.keyTwice !== true) {
      await drain(s.inner.attempt(keyOf('Z'), () => {}).stream(request('done')))
      s.seen.length = 0
      const live = s.inner.attempt(keyOf('A'), () => {}).stream(request('live'))[Symbol.asyncIterator]()
      await live.next()
      await waitUntil(() => s.seen.length === 1, '活的请求到上游')
      const warnBefore = s.warnings.length
      assert.deepEqual(s.inner.stats().refused, {}, code + '：准备时没有拒绝')
      const error = await provoke(s, hooks).then(() => null, (e) => e)
      assertRefusal(error, code)
      assert.deepEqual(s.inner.stats().refused, { [code]: 1 }, code)
      assert.equal(s.warnings.length, warnBefore + 1, code + '：恰好一行日志')
      const line = String(s.warnings.at(-1))
      assert.ok(line.includes(code) && line.includes('kimi/key'), line)
      assert.ok(!/sk-kimi/.test(line), line)
      hold.open()
      await live.return?.()
    } else {
      const error = await provoke(s, hooks).then(() => null, (e) => e)
      assertRefusal(error, code)
      assert.deepEqual(s.inner.stats().refused, { [code]: 1 }, code)
      assert.equal(s.warnings.length, 1, code + '：恰好一行日志')
      assert.ok(String(s.warnings[0]).includes(code) && !/sk-kimi/.test(String(s.warnings[0])))
    }
  }
  // describeRefusals
  const quiet = setup()
  assert.equal(describeRefusals(quiet.inner.stats()), null)
  const sentence = describeRefusals({ constructions: 1, openStreamContexts: 0, refused: { DUPLICATE_FETCH: 2, KEY_MISMATCH: 1 }, replayDegraded: 0, replayDegradeNoContext: 0 })
  assert.ok(sentence !== null && sentence.includes('DUPLICATE_FETCH 2 次') && sentence.includes('KEY_MISMATCH 1 次'), String(sentence))
  // FOREIGN_FETCH 不说成本插件的缺陷（types/kimi-route.d.ts）：另写一句 DSH 变了；和缺陷一起时两句都写
  const stats = (/** @type {Partial<Record<KimiRefusalCode, number>>} */ refused) => ({ constructions: 1, openStreamContexts: 0, refused, replayDegraded: 0, replayDegradeNoContext: 0 })
  assert.equal(describeRefusals(stats({ FOREIGN_FETCH: 2 })), 'forge-kimi 的内层拒绝过 DSH 自己交来上游请求函数的请求：FOREIGN_FETCH 2 次（DSH 变了，本插件不替换、也不转交它）')
  assert.equal(describeRefusals(stats({ KEY_MISMATCH: 1, FOREIGN_FETCH: 1 })), 'forge-kimi 的内层拒绝过请求：KEY_MISMATCH 1 次（本插件的缺陷，请报告）；forge-kimi 的内层拒绝过 DSH 自己交来上游请求函数的请求：FOREIGN_FETCH 1 次（DSH 变了，本插件不替换、也不转交它）')
  assert.equal(describeRefusals(stats({ FOREIGN_FETCH: 0 })), null)
  // onReplayDegrade
  const replay = setup()
  const result = await drain(replay.inner.attempt(keyOf('A'), () => {}).stream(request('replay', { fakeReplayDegrade: 'replay state from another build' })))
  assert.equal(textOf(result.chunks), 'answer replay')
  assert.equal(replay.inner.stats().replayDegraded, 1)
  assert.equal(replay.warnings.length, 1)
  assert.match(String(replay.warnings[0]), /replay state from another build/)
  replay.instance()?.config.onReplayDegrade({ provider: ROUTE, model: MODEL, reason: 'outside' })
  assert.equal(replay.inner.stats().replayDegradeNoContext, 1)
  assert.equal(replay.inner.stats().replayDegraded, 1)
  assert.deepEqual(replay.inner.stats().refused, {})
})

test('P12b 拒绝交给 DSH 的码不随上下文序号变：DSH 把失败原文里单独的三位数当 HTTP 状态码（stream.ts 的 classifyPiAiError：401、403 是 AUTH，429 是 RATE_LIMIT，400、413 是 INVALID_REQUEST，5xx 是 SERVER）——在第 1、400、401、403、413、429、500、503 个上下文里各引出一次旁观 fetch 的 KEY_MISMATCH 与建流时的 FOREIGN_FETCH：DSH 给的码每次都一样（TRANSPORT、PI_AI_ERROR），拒绝的消息里没有单独的三位数', async () => {
  const targets = [1, 400, 401, 403, 413, 429, 500, 503]
  /** @type {Array<[KimiRefusalCode, FakeDshPiOptions, string]>} */
  const cases = [
    // 旁观 fetch 的拒绝经 SDK 包成「Connection error.: <拒绝的消息>」
    ['KEY_MISMATCH', { swapAuthorization: keyOf('other') }, 'TRANSPORT'],
    // 建流时的拒绝变成 pi-ai 的 error 事件，原文就是拒绝的消息
    ['FOREIGN_FETCH', { passFetch: async () => { throw new Error('DSH 自己的 fetch 不该被调') } }, 'PI_AI_ERROR'],
  ]
  for (const [code, variant, expected] of cases) {
    const s = setup({ variant })
    let opened = 0
    /** @type {Array<[number, unknown]>} */
    const codes = []
    for (const n of targets) {
      // 目录调用每次开一个上下文：推到第 n - 1 个，下一次尝试就是第 n 个
      while (opened < n - 1) {
        await s.inner.resolveModel(ROUTE, MODEL)
        opened += 1
      }
      const result = await drain(s.inner.attempt(keyOf('A'), () => {}).stream(request('n' + n)))
      opened += 1
      const failure = result.chunks.at(-1)?.reason?.failure
      assert.match(String(failure?.message), new RegExp(code), code + ' #' + n)
      const line = String(s.warnings.at(-1))
      assert.match(line, new RegExp('#c?' + n + '）'), code + '：拒绝的是第 ' + n + ' 个上下文：' + line)
      assert.doesNotMatch(line, /\b\d{3}\b/, code + ' #' + n + '：拒绝的消息里有单独的三位数：' + line)
      assert.doesNotMatch(String(failure?.message), /\b\d{3}\b/, code + ' #' + n + '：交给 DSH 的原文里有单独的三位数')
      codes.push([n, failure?.code])
    }
    assert.deepEqual(codes, targets.map((n) => [n, expected]), code)
    assert.deepEqual(s.inner.stats().refused, { [code]: targets.length }, code)
    assert.equal(s.inner.stats().openStreamContexts, 0)
    assert.deepEqual(s.seen, [], code + '：罐头 fetch 一次没调')
  }
})

test('P13 外来帧的混乱：三个池、60 次尝试，每一次 next / return / throw 从外来帧发起（别人的活帧、诱饵的帧、定时器、微任务、setImmediate、分离的 .then），有的停一会儿再恢复、有的同一刻调两次 next()，随机取消，罐头 fetch 随机同步抛、异步拒、回 500、正文读到一半出错', async (t) => {
  if (IN_ALS_CHILD) assert.ok(process.execArgv.includes('--no-async-context-frame'), '子进程里用的是 async_hooks 那一套')
  const seed = 6120
  const rnd = seeded(seed)
  /** @template T @param {readonly T[]} list @returns {T} */
  const pick = (list) => /** @type {T} */ (list[Math.floor(rnd() * list.length)])
  const MODES = ['ok', 'ok', 'slow', 'quota', 'busy', 'server', 'syncThrow', 'asyncReject', 'bodyError']
  /**
   * @typedef {{
   *   tag: string, pool: number, key: string, mode: string, retryAfter: string, observed: Observed[], requests: Seen[],
   *   done: boolean, cancelled: boolean, chunks: InnerChunk[], thrown: unknown, live: FakeFrame['run'] | null,
   * }} ChaosAttempt
   */
  /** @type {Map<string, ChaosAttempt>} */
  const byTag = new Map()
  /** @type {Upstream} */
  const upstream = (entry) => {
    const attempt = /** @type {ChaosAttempt} */ (byTag.get(entry.text.replace(/^tag:/, '')))
    attempt.requests.push(entry)
    attempt.live = entry.frame
    const ra = attempt.retryAfter
    switch (attempt.mode) {
      case 'syncThrow': throw new Error('canned upstream threw synchronously')
      case 'asyncReject': return sleep(1).then(() => { throw new Error('canned upstream rejected') })
      case 'quota': return upstreamResponse(jsonSpec(429, QUOTA_BODY, ra), entry.signal)
      case 'busy': return upstreamResponse(jsonSpec(429, BUSY_BODY, ra), entry.signal)
      case 'server': return upstreamResponse(jsonSpec(500, { error: { message: 'internal error', type: 'server_error' } }, ra), entry.signal)
      case 'bodyError': return upstreamResponse({ ...DSH_FAILURES.afterOutput.destroy.upstream, retryAfter: ra }, entry.signal)
      case 'slow': return sleep(20 + Math.floor(rnd() * 60)).then(() => upstreamResponse(textSpec('answer ' + attempt.tag, { retryAfter: ra }), entry.signal))
      default: return upstreamResponse(textSpec('answer ' + attempt.tag, { retryAfter: ra }), entry.signal)
    }
  }
  const pools = [1, 2, 3].map((n) => setup({ pool: 'chaos-' + n, upstream }))
  // 每池两个诱饵：建了流、一直不取（开着、带着自己的 key），帧是 stream() 里取的
  const decoys = pools.map((s, n) => [0, 1].map((d) => {
    const index = s.instance()?.frames.length ?? 0
    const iterator = s.inner.attempt(keyOf('decoy-' + n + '-' + d), () => {}).stream(request('decoy'))[Symbol.asyncIterator]()
    return { iterator, frame: s.frame(index) }
  }))
  /** @type {ChaosAttempt[]} */
  const attempts = []
  for (let i = 0; i < 60; i += 1) {
    const pool = i % 3
    const attempt = {
      tag: 'c' + i, pool, key: keyOf('chaos-' + pool + '-' + (rnd() < 0.5 ? 'A' : 'B')), mode: pick(MODES), retryAfter: String(7000 + i),
      observed: [], requests: [], done: false, cancelled: false, chunks: [], thrown: null, live: null,
    }
    attempts.push(attempt)
    byTag.set(attempt.tag, attempt)
  }
  let nonVacuous = 0
  /** 挑一个环境：同池别人的活帧、同池诱饵、别池的帧、或不在任何环境里；记下「同池、别人开着、带别的 key」的次数。 @param {ChaosAttempt} self */
  const pickFrame = (self) => {
    const roll = rnd()
    if (roll < 0.45) {
      nonVacuous += 1 // 诱饵：同池、开着、带着别的 key
      return pick(/** @type {{ frame: FakeFrame['run'] }[]} */ (decoys[self.pool])).frame
    }
    if (roll < 0.75) {
      const others = attempts.filter((other) => other !== self && other.pool === self.pool && !other.done && other.live !== null)
      if (others.length > 0) {
        const other = pick(others)
        if (other.key !== self.key) nonVacuous += 1
        return /** @type {FakeFrame['run']} */ (other.live)
      }
    }
    if (roll < 0.85) return pick(decoys[(self.pool + 1) % 3] ?? []).frame
    return null
  }
  const WAYS = ['sync', 'setTimeout', 'queueMicrotask', 'setImmediate', 'detached promise']
  /** @param {ChaosAttempt} attempt */
  const drive = async (attempt) => {
    await sleep(Math.floor(rnd() * 10))
    const controller = new AbortController()
    const s = /** @type {ReturnType<typeof setup>} */ (pools[attempt.pool])
    const iterator = s.inner.attempt(attempt.key, (o) => attempt.observed.push(o)).stream(request(attempt.tag, { signal: controller.signal }))[Symbol.asyncIterator]()
    /** @template T @param {() => Promise<T>} call @returns {Promise<T>} */
    const viaForeign = (call) => /** @type {Promise<T>} */ (new Promise((resolve, reject) => {
      const frame = pickFrame(attempt)
      const way = pick(WAYS)
      const enter = frame ?? ((/** @type {() => any} */ f) => f())
      const go = () => { call().then(resolve, reject) }
      if (way === 'sync') enter(go)
      else if (way === 'setTimeout') enter(() => setTimeout(go, Math.floor(rnd() * 3)))
      else if (way === 'queueMicrotask') enter(() => queueMicrotask(go))
      else if (way === 'setImmediate') enter(() => setImmediate(go))
      else enter(() => { void Promise.resolve().then(go) })
    }))
    try {
      for (let step = 0; ; step += 1) {
        if (rnd() < 0.15) await sleep(20 + Math.floor(rnd() * 80))
        const roll = rnd()
        if (step > 0 && roll < 0.05) {
          attempt.cancelled = true
          await viaForeign(() => /** @type {any} */ (iterator).return(undefined))
          break
        }
        if (step > 0 && roll < 0.08) {
          attempt.cancelled = true
          await viaForeign(() => /** @type {any} */ (iterator).throw(new Error('chaos consumer threw'))).catch(() => {})
          break
        }
        if (step > 0 && roll < 0.11) {
          attempt.cancelled = true
          const frame = pickFrame(attempt)
          if (frame === null) controller.abort()
          else frame(() => controller.abort())
        }
        if (rnd() < 0.1) {
          // 同一刻两次 next()：两条路谁先真正调到 next() 不一定，生成器按调用的先后答，所以按调用的先后收
          let calls = 0
          const tagged = () => { const at = calls++; return iterator.next().then((result) => ({ at, result })) }
          const both = (await Promise.all([viaForeign(tagged), viaForeign(tagged)])).sort((x, y) => x.at - y.at)
          for (const { result } of both) if (result.done !== true) attempt.chunks.push(result.value)
          if (both.some(({ result }) => result.done === true)) break
          continue
        }
        const result = await viaForeign(() => iterator.next())
        if (result.done === true) break
        attempt.chunks.push(result.value)
      }
    } catch (error) {
      attempt.thrown = error
    } finally {
      attempt.done = true
    }
  }
  await Promise.all(attempts.map(drive))
  for (const set of decoys) for (const decoy of set) await decoy.iterator.return?.()
  const expected = /** @type {Record<string, number>} */ ({ ok: 200, slow: 200, bodyError: 200, quota: 429, busy: 429, server: 500 })
  for (const attempt of attempts) {
    const label = attempt.tag + '（' + attempt.mode + (attempt.cancelled ? '，取消' : '') + '，seed ' + seed + '；块 ' + attempt.chunks.map((chunk) => chunk.type).join(',') + '；抛出 ' + String(codeOf(attempt.thrown) ?? attempt.thrown) + '）'
    assert.ok(attempt.requests.length <= 1, label + '：至多一个罐头请求')
    for (const entry of attempt.requests) assert.equal(entry.authorization, 'Bearer ' + attempt.key, label + '：带的是这次尝试的 key')
    assert.ok(attempt.observed.length <= 1, label + '：至多一个观察')
    for (const seenOne of attempt.observed) assert.deepEqual(seenOne, { status: expected[attempt.mode], retryAfter: attempt.retryAfter }, label + '：观察是自己的')
    if (attempt.mode === 'syncThrow' || attempt.mode === 'asyncReject') assert.deepEqual(attempt.observed, [], label)
    if (!attempt.cancelled) {
      if (attempt.mode === 'ok' || attempt.mode === 'slow') assert.equal(textOf(attempt.chunks), 'answer ' + attempt.tag, label + '：回答是自己的')
      else assert.equal(attempt.chunks.at(-1)?.reason?.kind, 'error', label + '：以 finish{error} 结束')
      assert.equal(attempt.thrown, null, label)
      assert.equal(attempt.requests.length, 1, label)
    }
  }
  for (const [n, s] of pools.entries()) {
    assert.deepEqual(s.inner.stats().refused, {}, 'chaos-' + (n + 1) + ' 的拒绝计数')
    assert.equal(s.inner.stats().openStreamContexts, 0, 'chaos-' + (n + 1) + ' 结束时开着的上下文')
    assert.equal(s.inner.stats().constructions, 1)
  }
  assert.ok(nonVacuous >= 100, '非空验：调用时本池环境是别人开着、带别的 key 的上下文的次数是 ' + nonVacuous)
  t.diagnostic('非空验 ' + nonVacuous + ' 次；取消 ' + attempts.filter((attempt) => attempt.cancelled).length + ' 次；上游请求 '
    + attempts.reduce((sum, attempt) => sum + attempt.requests.length, 0) + ' 个；' + (process.execArgv.includes('--no-async-context-frame') ? 'async_hooks' : 'AsyncContextFrame'))
})

test('P14 两种 ALS 实现：以 --no-async-context-frame 起子进程，再跑本文件的 P2、P4、P13', { skip: IN_ALS_CHILD }, async () => {
  const file = fileURLToPath(import.meta.url)
  const child = spawn(process.execPath, ['--no-async-context-frame', '--test-reporter=tap', '--test-name-pattern=^P(2|4|13) ', file], {
    // NODE_TEST_CONTEXT 是外层 node --test 设给本文件的：带着它，子进程会改用测试运行器之间的序列化格式，不出 TAP
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'NODE_TEST_CONTEXT')), FORGE_KIMI_ALS_CHILD: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  const code = await new Promise((resolve) => child.on('close', resolve))
  assert.equal(code, 0, output.slice(-4000))
  assert.match(output, /^# pass 3$/m, output.slice(-2000))
  assert.match(output, /^# fail 0$/m)
  for (const name of ['P2 ', 'P4 ', 'P13 ']) assert.match(output, new RegExp('^ok \\d+ - ' + name, 'm'), name)
})

// ── 端口契约：真类加假的 DSH 模块对象（假模块照 0.2.3-alpha.2 写，所以只对第一套夹具跑；各版真的那一份由 tools/dsh-contract/ 跑） ──

runInnerContract({ test, assert }, 'DshPiInner（假的 DSH 模块对象）', async () => {
  /** @type {Map<string, KimiStep[]>} */
  const queues = new Map()
  const s = setup({
    upstream: (entry) => {
      const key = (entry.authorization ?? '').replace(/^Bearer /, '')
      const step = queues.get(key)?.shift()
      if (step === undefined) throw new Error('契约：没给这把 key 排回答')
      if ('text' in step) return upstreamResponse(textSpec(step.text), entry.signal)
      if ('failure' in step) return upstreamResponse(DSH_FAILURES.beforeOutput[step.failure].upstream, entry.signal)
      if ('failureAfterFirst' in step) return upstreamResponse(DSH_FAILURES.afterOutput[step.failureAfterFirst].upstream, entry.signal)
      if ('stall' in step) return untilAborted(entry.signal)
      throw new Error('契约：DshPiInner 的台子不排 throw 这一步')
    },
  })
  /** @type {KimiInnerHarness} */
  const harness = {
    inner: s.inner,
    answer: (apiKey, step) => { queues.set(apiKey, [...(queues.get(apiKey) ?? []), step]) },
    seen: () => s.seen.map((entry) => ({ authorization: entry.authorization ?? '' })),
    close: async () => {
      assert.deepEqual(s.inner.stats().refused, {}, '契约跑完没有拒绝')
      assert.ok(s.inner.stats().constructions <= 1)
    },
  }
  return harness
}, SETS[0])

// ── 载入自查的判定 ──

/** 验过的几对（DSH 的 pi 包、pi-ai）：在这里再写一遍，package.json 的表改了这里要跟着改。 @type {Array<[string, string]>} */
const TESTED = [['0.2.3-alpha.2', '1.6.0'], ['0.3.0-rc.4', '1.11.0'], ['0.4.0-alpha.1', '1.11.0'], ['0.4.0-rc.1', '1.12.0']]

/** 一份载入的东西：假模块、解析路径在一个装着 DSH 的地方。 @param {FakeDshPiOptions} [variant] @param {Partial<Parameters<typeof checkLoaded>[0]>} [over] */
async function judge(variant = {}, over = {}) {
  const fake = createFakeDshPi(variant)
  const pluginRoot = fileURLToPath(ROOT).replace(/\/$/, '')
  const state = await checkLoaded({
    modules: fake.modules,
    resolved: { dshPi: '/opt/dsh/node_modules/@scope/pi/lib/index.js', piKimi: '/opt/dsh/node_modules/pi/dist/k.js', piVersion: '/opt/dsh/node_modules/pi/dist/v.js' },
    pluginRoot, installRoot: '/opt/dsh', tested: [{ ...FAKE_VERSIONS }],
    fetch: () => async () => { throw new Error('正式内层在判定里不该发请求') },
    logger: { warn: () => {} },
    ...over,
  })
  return { state, fake }
}

test('自查判定：全对——{ ok: true }，没有告警，stats 全 0、正式实例还没建；自查只建了它自己那一个临时实例，用的地址是 127.0.0.1:0', async () => {
  const { state, fake } = await judge()
  assert.equal(state.ok, true, state.ok ? '' : state.reason)
  if (!state.ok) return
  assert.deepEqual(state.versions, FAKE_VERSIONS)
  assert.deepEqual(state.warnings, [])
  assert.deepEqual(state.stats(), { constructions: 0, openStreamContexts: 0, refused: {}, replayDegraded: 0, replayDegradeNoContext: 0 })
  assert.equal(fake.instances.length, 1, '自查的临时实例')
  assert.equal(fake.providers.length, 2, '临时池与正式内层各取了一次提供方')
  assert.equal(fake.instances[0]?.config.profiles().get(ROUTE)?.piProvider.baseUrl, 'http://127.0.0.1:0/coding/v1')
  assert.ok(state.inner instanceof DshPiInner)
})

test('自查判定：形状不对、解析结果在插件目录下（3a）——{ ok: false }，原因写明', async () => {
  const shapes = /** @type {Array<[string, (m: Record<string, unknown>) => void]>} */ ([
    ['没有 PiAiAdapter', (m) => { m.PiAiAdapter = undefined }],
    ['原型上少 resolveModel', (m) => { m.PiAiAdapter = class { stream() {} listModels() {} } }],
    ['没有 kimiCodingProvider', (m) => { m.kimiCodingProvider = {} }],
    ['读不到 DSH 的 pi 包的版本', (m) => { m.dshPiVersion = undefined }],
    ['读不到 pi-ai 的版本', (m) => { m.piAiVersion = '' }],
  ])
  for (const [label, spoil] of shapes) {
    const fake = createFakeDshPi()
    const modules = /** @type {Record<string, unknown>} */ ({ ...fake.modules })
    spoil(modules)
    const { state } = await judge({}, { modules: /** @type {any} */ (modules) })
    assert.equal(state.ok, false, label)
    if (!state.ok) assert.ok(state.reason.length > 0, label)
    assert.equal(fake.instances.length, 0, label + '：没走到干跑')
  }
  const root = fileURLToPath(ROOT).replace(/\/$/, '')
  const inPlugin = await judge({}, { resolved: { dshPi: root + '/node_modules/@deepseek-pi/lib/index.js', piKimi: '/opt/dsh/node_modules/pi/k.js', piVersion: '/opt/dsh/node_modules/pi/v.js' } })
  assert.equal(inPlugin.state.ok, false)
  if (!inPlugin.state.ok) assert.match(inPlugin.state.reason, /本插件目录/)
})

test('自查判定：只有版本不对、或只有不在安装根下（3b）——{ ok: true } 带告警；没写测过的版本也只告警', async () => {
  const versions = await judge({}, { tested: [{ dshPi: '0.2.3-alpha.1', piAi: '1.5.0' }, { dshPi: '0.2.2', piAi: '1.4.0' }] })
  assert.equal(versions.state.ok, true)
  if (versions.state.ok) assert.deepEqual(versions.state.warnings, ['DSH 的 pi 包是 0.2.3-alpha.2 配 pi-ai 1.6.0，forge-kimi 只在 0.2.3-alpha.1 配 pi-ai 1.5.0、0.2.2 配 pi-ai 1.4.0 上验过'])
  const outside = await judge({}, { installRoot: '/srv/other-dsh' })
  assert.equal(outside.state.ok, true)
  if (outside.state.ok) assert.match(outside.state.warnings.join('\n'), /不在 DSH 的安装里/)
  const noRoot = await judge({}, { installRoot: null })
  assert.equal(noRoot.state.ok, true)
  if (noRoot.state.ok) assert.match(noRoot.state.warnings.join('\n'), /找不到 DSH 的安装根/)
  const untested = await judge({}, { tested: [] })
  assert.equal(untested.state.ok, true)
  if (untested.state.ok) assert.deepEqual(untested.state.warnings, ['本插件的 package.json 里没有写测过的版本，没法核对 DSH 的 pi 包（0.2.3-alpha.2）与 pi-ai（1.6.0）'])
})

test('验过的版本（package.json 的 forgeKimiTested，经 loadDshPi 真读）：三对各自不打版本提示；不在表里的一对——版本新了、或两个版本各在表里却不是一对——打一行，写明装着的与验过的，仍然可用', async () => {
  /** 用假模块装成这一对，走真的 loadDshPi；不在安装根下的那句告警（测试进程不是 DSH）去掉。 @param {string} dshPi @param {string} piAi */
  const warningsOf = async (dshPi, piAi) => {
    const fake = createFakeDshPi()
    const state = await loadDshPi({
      fetch: () => async () => { throw new Error('正式内层在判定里不该发请求') },
      logger: { warn: () => {} },
      load: async () => ({
        modules: /** @type {any} */ ({ ...fake.modules, dshPiVersion: dshPi, piAiVersion: piAi }),
        resolved: { dshPi: '/opt/dsh/node_modules/a.js', piKimi: '/opt/dsh/node_modules/b.js', piVersion: '/opt/dsh/node_modules/c.js' },
      }),
    })
    assert.equal(state.ok, true, dshPi + ' 配 ' + piAi + '：' + (state.ok ? '' : state.reason))
    return state.ok ? state.warnings.filter((line) => !/不在 DSH 的安装里/.test(line)) : []
  }
  for (const [dshPi, piAi] of TESTED) assert.deepEqual(await warningsOf(dshPi, piAi), [], dshPi + ' 配 ' + piAi)
  const known = '0.2.3-alpha.2 配 pi-ai 1.6.0、0.3.0-rc.4 配 pi-ai 1.11.0、0.4.0-alpha.1 配 pi-ai 1.11.0、0.4.0-rc.1 配 pi-ai 1.12.0'
  for (const [dshPi, piAi] of [['0.4.0-alpha.2', '1.11.0'], ['0.3.0-rc.4', '1.12.0'], ['0.3.0-rc.4', '1.6.0']]) {
    assert.deepEqual(await warningsOf(dshPi, piAi), ['DSH 的 pi 包是 ' + dshPi + ' 配 pi-ai ' + piAi + '，forge-kimi 只在 ' + known + ' 上验过'])
  }
})

test('自查判定：DSH 或 pi-ai 变了的几种——各自 { ok: false }，原因写明是哪一段', async () => {
  /** @type {Array<[string, FakeDshPiOptions, RegExp]>} */
  const cases = [
    ['resolveApiKey 前多一个 await', { awaitBeforeKey: true }, /S1（文字干跑）.*NOT_IN_OWN_STEP/],
    ['同一步里要两次 key', { keyTwice: true }, /S1（文字干跑）.*KEY_ALREADY_ISSUED/],
    ['不用 options.fetch', { ignoreFetch: true }, /S1（文字干跑）/],
    ['构造时就要 key', { keyAtConstruction: true }, /S1（文字干跑）.*拒绝计数是NO_REQUEST_CONTEXT 1/],
    ['stream() 同步抛错', { throwInStream: true }, /S1（文字干跑）/],
    ['发请求时换了 authorization', { swapAuthorization: keyOf('other') }, /S1（文字干跑）.*KEY_MISMATCH/],
    ['回非 2xx 时再发一次（像 SDK 重试）', { retryOnce: true }, /第 6 条（额度干跑）/],
    ['DSH 在请求选项里交了自己的 fetch', { passFetch: async () => { throw new Error('DSH 自己的 fetch 不该被调') } }, /S1（文字干跑）.*FOREIGN_FETCH/],
    ['同一把 key 共用泵', { sharedPump: 'per-key' }, /S5（两个上下文、同一把 key）/],
    ['整个提供方共用泵', { sharedPump: 'global' }, /载入自查不过/],
    ['resolveModel 里发请求', { fetchInResolveModel: true }, /S4（目录上下文）.*NOT_A_STREAM_CONTEXT/],
    ['listModels 不要 key', { listModelsNoKey: true }, /S4（目录上下文）.*LISTED/],
  ]
  for (const [label, variant, reason] of cases) {
    const { state } = await judge(variant)
    assert.equal(state.ok, false, label)
    if (!state.ok) assert.match(state.reason, reason, label + '：' + state.reason)
  }
})

test('自查判定第 6 条的 failure：恰好 code、message 两个键（0.2.3-alpha.2 的样子）与再带 status 429、providerRetryAfterMs 1000、requestId（0.3 的样子）、再带 traceId（0.4 的类型里有）都过；多一个不认识的键、四项的值或类型不对、code 或 message 不是字符串都不过', async () => {
  /** @type {Array<[string, Record<string, unknown> | undefined]>} */
  const pass = [
    ['恰好两个键', undefined],
    ['带这三个键', { status: 429, providerRetryAfterMs: 1000, requestId: 'req-self-check-1' }],
    ['四个键都带', { status: 429, providerRetryAfterMs: 1000, requestId: 'req-self-check-1', traceId: 'trace-self-check-1' }],
    ['只多带 traceId', { traceId: 'trace-self-check-1' }],
    ['只带 status 与 providerRetryAfterMs（罐头应答没有请求号）', { status: 429, providerRetryAfterMs: 1000 }],
  ]
  for (const [label, failureFields] of pass) {
    const { state, fake } = await judge(failureFields === undefined ? {} : { failureFields })
    assert.equal(state.ok, true, label + '：' + (state.ok ? '' : state.reason))
    assert.equal(fake.instances.length, 1, label)
  }
  /** @type {Array<[string, Record<string, unknown>, RegExp]>} */
  const fail = [
    ['带一个不认识的键', { retryable: true }, /不认识的键 retryable/],
    ['带这三个键再加一个不认识的', { status: 429, providerRetryAfterMs: 1000, requestId: 'req-self-check-1', headers: {} }, /不认识的键 headers/],
    ['status 不是 429', { status: 500 }, /status 是 500/],
    ['status 是字符串', { status: '429' }, /status 是 "429"/],
    ['providerRetryAfterMs 不是 1000', { providerRetryAfterMs: 1 }, /providerRetryAfterMs 是 1，/],
    ['requestId 是空串', { requestId: '' }, /requestId 不是不空的字符串/],
    ['requestId 不是字符串', { requestId: 7 }, /requestId 不是不空的字符串/],
    ['traceId 是空串', { traceId: '' }, /traceId 不是不空的字符串/],
    ['traceId 不是字符串', { traceId: 7 }, /traceId 不是不空的字符串/],
    ['带 traceId 再加一个不认识的', { traceId: 'trace-self-check-1', spanId: 'x' }, /不认识的键 spanId/],
    ['code 不是字符串', { code: 429 }, /code、message 不在或不是字符串/],
    ['message 不是字符串', { message: null }, /code、message 不在或不是字符串/],
  ]
  for (const [label, failureFields, reason] of fail) {
    const { state } = await judge({ failureFields })
    assert.equal(state.ok, false, label)
    if (!state.ok) assert.match(state.reason, new RegExp('第 6 条（额度干跑）：.*' + reason.source), label + '：' + state.reason)
  }
})

test('自查判定：超时（5 秒内没跑完）——{ ok: false }', async () => {
  const started = Date.now()
  // 第一个请求睡 6.5 秒：时限（5 秒）先到；之后自查在后台跑完，不再有人要它的结果
  const { state } = await judge({ hang: 6_500 })
  assert.equal(state.ok, false)
  if (!state.ok) assert.match(state.reason, /5 秒内没跑完/)
  const took = Date.now() - started
  assert.ok(took >= 4_900 && took < 6_400, '用了 ' + took + ' ms')
})

test('loadDshPi：注入一个会抛的 load——{ ok: false }，原因带码；不抛、不留未处理的 rejection', async () => {
  const state = await loadDshPi({
    fetch: () => globalThis.fetch, logger: { warn: () => {} },
    load: async () => { throw Object.assign(new Error('Cannot find package'), { code: 'ERR_MODULE_NOT_FOUND' }) },
  })
  assert.equal(state.ok, false)
  if (!state.ok) assert.match(state.reason, /^载不到 DSH 的 pi 包（ERR_MODULE_NOT_FOUND Cannot find package）$/)
})

test('loadDshPi：在测试进程里真调（缺省的载入，node --test 里没有 DSH 的包）——两次都回 { ok: false }，原因不为空、两次相同', async (t) => {
  const first = await loadDshPi({ fetch: () => globalThis.fetch, logger: { warn: () => {} } })
  const second = await loadDshPi({ fetch: () => globalThis.fetch, logger: { warn: () => {} } })
  assert.equal(first.ok, false)
  assert.equal(second.ok, false)
  if (first.ok || second.ok) return
  assert.ok(first.reason.length > 0)
  assert.equal(second.reason, first.reason)
  assert.match(first.reason, /^载不到 DSH 的 pi 包（/)
  // 不断言是哪个码：解析会往上找祖先目录的 node_modules，换一台机器不一定（第 5 节）；只报出来
  t.diagnostic('载不到的码：' + (/\bERR_[A-Z_]+\b/.exec(first.reason)?.[0] ?? '（原因里没有 ERR_ 码）'))
})

// ── 守门（静态） ──

/** @param {string} rel */
async function parse(rel) {
  const text = await readFile(new URL(rel, ROOT), 'utf8')
  const kind = rel.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kind)
}
/** 去掉注释之后的代码（字符串原样留着）。 @param {ts.SourceFile} source */
function codeOnly(source) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, source.languageVariant, source.text)
  const parts = []
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) parts.push(scanner.getTokenText())
  return parts.join(' ')
}
/** @param {ts.Node} node @param {(node: ts.Node) => void} visit */
function walk(node, visit) {
  visit(node)
  ts.forEachChild(node, (child) => walk(child, visit))
}
/** 最近一层有名字的函数或方法（没有是 null）。 @param {ts.Node} node */
function enclosingName(node) {
  for (let at = node.parent; at !== undefined; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name !== undefined) return at.name.getText()
    if (ts.isVariableDeclaration(at) && at.initializer !== undefined && (ts.isArrowFunction(at.initializer) || ts.isFunctionExpression(at.initializer))) return at.name.getText()
  }
  return null
}
/** 一个目录下的文件（递归）。 @param {string} rel @param {(name: string) => boolean} keep @returns {Promise<string[]>} */
async function filesUnder(rel, keep) {
  /** @type {string[]} */
  const out = []
  for (const entry of await readdir(new URL(rel, ROOT), { withFileTypes: true })) {
    const path = rel + entry.name
    if (entry.isDirectory()) out.push(...await filesUnder(path + '/', keep))
    else if (keep(entry.name)) out.push(path)
  }
  return out
}

test('守门：本模块从不往请求上写头、不传标识——providers/kimi/、providers/opencode/ 与 plugin.js 去掉注释后没有 identity、prepareHeaders、headers.set/append/delete；对象键 headers 只在 cannedResponse 里；user-agent 只在自查里读一次；authorization 只在旁观 fetch 守门（读 new Headers(init?.headers) 这个副本）与罐头 fetch 里读', async () => {
  const files = [...(await filesUnder('providers/kimi/', (name) => name.endsWith('.js'))), ...(await filesUnder('providers/opencode/', (name) => name.endsWith('.js'))), 'plugin.js']
  assert.ok(files.includes('providers/kimi/dsh-pi.js') && files.includes('providers/kimi/failures.js'))
  for (const rel of files) {
    const source = await parse(rel)
    const code = codeOnly(source)
    assert.ok(!/identity/i.test(code), rel + '：identity')
    assert.ok(!/prepareHeaders/i.test(code), rel + '：prepareHeaders')
    /** @type {string[]} */
    const keys = []
    /** @type {Array<{ text: string, where: string | null, call: string | null, receiver: string | null }>} */
    const sensitive = []
    walk(source, (node) => {
      if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) || ts.isMethodDeclaration(node)) && node.name.getText().replace(/['"]/g, '').toLowerCase() === 'headers') {
        keys.push(String(enclosingName(node)))
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ['set', 'append', 'delete'].includes(node.expression.name.text)) {
        const target = node.expression.expression.getText()
        assert.ok(!/headers/i.test(target), rel + '：' + node.getText())
      }
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && /user-agent|authorization/i.test(node.text)) {
        const call = ts.isCallExpression(node.parent) && ts.isPropertyAccessExpression(node.parent.expression) ? node.parent.expression : null
        sensitive.push({ text: node.text.toLowerCase(), where: enclosingName(node), call: call === null ? null : call.name.text, receiver: call === null ? null : call.expression.getText() })
      }
    })
    if (rel === 'providers/kimi/dsh-pi.js') {
      assert.deepEqual(keys, ['cannedResponse'], rel + '：对象键 headers 只在 cannedResponse 里')
      assert.deepEqual(sensitive.filter((entry) => entry.text === 'user-agent'), [{ text: 'user-agent', where: 'canned', call: 'get', receiver: 'request' }])
      const auth = sensitive.filter((entry) => entry.text === 'authorization')
      assert.deepEqual(auth, [
        { text: 'authorization', where: '#observe', call: 'get', receiver: 'new Headers(init?.headers)' },
        { text: 'authorization', where: 'canned', call: 'get', receiver: 'request' },
      ])
      assert.equal(sensitive.length, 3)
      // 罐头 fetch（canned）只在自查 selfCheck 里，request 是 new Headers(init?.headers) 这个副本
      assert.match(source.text, /async function selfCheck\([\s\S]*const canned = async \(_url, init\) => \{\s*const request = new Headers\(init\?\.headers\)/)
    } else {
      assert.deepEqual(keys, [], rel + '：对象键 headers')
      assert.deepEqual(sensitive, [], rel + '：user-agent / authorization')
    }
  }
})

test('守门：只有 providers/kimi/dsh-pi.js 写 DSH 的包名与 pi-ai 的包名（宿主半部去掉注释后），它用常量 import；package.json 的 dependencies、devDependencies 里没有它们，写了 peer 只能是那两个、都标 optional；锁文件里没有装它们', async () => {
  const host = [
    'plugin.js',
    ...(await filesUnder('host/', (name) => /\.(m?js)$/.test(name))),
    ...(await filesUnder('core/', (name) => /\.(m?js)$/.test(name))),
    ...(await filesUnder('providers/', (name) => /\.(m?js)$/.test(name))),
    ...(await filesUnder('store/', (name) => /\.(m?js)$/.test(name))),
    ...(await filesUnder('types/', (name) => name.endsWith('.d.ts'))),
  ]
  assert.ok(host.length > 20)
  /** @type {string[]} */
  const naming = []
  for (const rel of host) {
    const code = codeOnly(await parse(rel))
    if (/@deepseek-ai\/dsh-|@earendil-works\//.test(code)) naming.push(rel)
  }
  assert.deepEqual(naming, ['providers/kimi/dsh-pi.js'])
  const source = await parse('providers/kimi/dsh-pi.js')
  /** @type {string[]} */
  const imports = []
  walk(source, (node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) imports.push(/** @type {ts.Expression} */ (node.arguments[0]).getText())
    if (ts.isImportDeclaration(node)) assert.ok(!/@deepseek-ai|@earendil-works/.test(node.moduleSpecifier.getText()), node.getText())
  })
  assert.deepEqual(imports, ['PI_KIMI', 'PI_OPENCODE_GO', 'DSH_PI', 'DSH_PI_PACKAGE', 'PI_VERSION'], '五个 import(常量)：两家的提供方各一个，一次载入只用其中一个')
  const manifest = JSON.parse(await readFile(new URL('package.json', ROOT), 'utf8'))
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    for (const name of Object.keys(manifest[field] ?? {})) assert.ok(!/^@earendil-works\/|^@deepseek-ai\//.test(name), field + '：' + name)
  }
  const peers = Object.keys(manifest.peerDependencies ?? {})
  for (const name of peers) {
    assert.ok(['@deepseek-ai/dsh-llm-pi-ai', '@earendil-works/pi-ai'].includes(name), name)
    assert.equal(manifest.peerDependenciesMeta?.[name]?.optional, true, name + ' 标 optional')
  }
  const lock = JSON.parse(await readFile(new URL('package-lock.json', ROOT), 'utf8'))
  const installed = Object.keys(lock.packages ?? {}).filter((path) => /^node_modules\/@earendil-works\/|^node_modules\/@deepseek-ai\//.test(path))
  assert.deepEqual(installed, [])
  await assert.rejects(stat(new URL('node_modules/@earendil-works', ROOT)), { code: 'ENOENT' })
  await assert.rejects(stat(new URL('node_modules/@deepseek-ai', ROOT)), { code: 'ENOENT' })
})

test('守门：package.json 的 forgeKimiTested 是验过的那几对，那两个可选 peer 的范围恰好是表里的版本（逐个写明，不多不少）；锁文件的根条目带着与 package.json 一致的 peerDependencies、peerDependenciesMeta 两段，锁文件里没有这两个包、也没有别的条目依赖它们', async () => {
  const manifest = JSON.parse(await readFile(new URL('package.json', ROOT), 'utf8'))
  assert.deepEqual(manifest.forgeKimiTested, TESTED.map(([dshPi, piAi]) => ({ dshPi, piAi })))
  // 范围只许是「确切版本 || 确切版本 …」：npm 照这个写法恰好认这几个版本，不带 ^、~、>= 就不会多盖
  assert.deepEqual(manifest.peerDependencies, {
    '@deepseek-ai/dsh-llm-pi-ai': [...new Set(TESTED.map(([dshPi]) => dshPi))].join(' || '),
    '@earendil-works/pi-ai': [...new Set(TESTED.map(([, piAi]) => piAi))].join(' || '),
  })
  assert.deepEqual(manifest.peerDependenciesMeta, { '@deepseek-ai/dsh-llm-pi-ai': { optional: true }, '@earendil-works/pi-ai': { optional: true } })
  const lock = JSON.parse(await readFile(new URL('package-lock.json', ROOT), 'utf8'))
  const root = lock.packages?.['']
  assert.deepEqual(root?.engines, manifest.engines)
  assert.deepEqual(root?.peerDependencies, manifest.peerDependencies)
  assert.deepEqual(root?.peerDependenciesMeta, manifest.peerDependenciesMeta)
  // 写进 peer 不许让锁文件多出任何东西：两个包自己不在里面（上一条守门也查），别的条目也不把它们列成依赖。
  // 早先这里拿锁文件与写 peer 之前的那个提交（c60dd0c）逐项比；之后桥接装了别的可选依赖，锁文件理应不同，那种比法不再成立。
  const PI = /^@earendil-works\/|^@deepseek-ai\//
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    assert.ok(!/(^|\/)node_modules\/(@earendil-works|@deepseek-ai)\//.test(path), '锁文件里不该有 ' + path)
    if (path === '') continue
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']) {
      for (const name of Object.keys(/** @type {any} */ (entry)[field] ?? {})) assert.ok(!PI.test(name), path + ' 的 ' + field + ' 里有 ' + name)
    }
  }
})

test('守门：按池复用只有两个口子——dsh-pi.js 去掉注释后 new PiAiAdapter( 只一处（懒建实例那里），.run( 只在 #streamIn（建迭代器、step）与 #enter 里，没有 enterWith；导出里没有实例、AsyncLocalStorage、上下文', async () => {
  const source = await parse('providers/kimi/dsh-pi.js')
  const code = codeOnly(source)
  assert.ok(!/enterWith/.test(code))
  /** @type {Array<string | null>} */
  const constructs = []
  /** @type {Array<string | null>} */
  const runs = []
  walk(source, (node) => {
    if (ts.isNewExpression(node) && node.expression.getText() === 'PiAiAdapter') constructs.push(enclosingName(node))
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'run') runs.push(enclosingName(node))
  })
  assert.deepEqual(constructs, ['#instance'])
  assert.deepEqual(runs, ['#streamIn', 'step', '#enter'])
  assert.match(source.text, /#streamIn\(context, options\) \{[\s\S]*const step = \(call\) => this\.#als\.run\(context/, 'step 定义在 #streamIn 里')
  assert.deepEqual(Object.keys(dshPiExports).sort(), ['DshPiInner', 'cannedResponse', 'checkLoaded', 'describeRefusals', 'loadDshPi'])
  assert.deepEqual(Object.getOwnPropertyNames(DshPiInner.prototype).sort(), ['attempt', 'cloneModel', 'constructor', 'describeModels', 'listModels', 'resolveModel', 'setExtraModels', 'stats'])
  assert.deepEqual(Object.getOwnPropertyNames(DshPiInner).sort(), ['length', 'name', 'prototype'])
  const inner = setup().inner
  assert.deepEqual(Object.keys(inner), [])
})

test('守门：不登录 Kimi——providers/kimi/ 去掉注释后没有 login、oauth（不分大小写）', async () => {
  for (const rel of await filesUnder('providers/kimi/', (name) => name.endsWith('.js'))) {
    const code = codeOnly(await parse(rel))
    assert.ok(!/login|oauth/i.test(code), rel)
  }
})
