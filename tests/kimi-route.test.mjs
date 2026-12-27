// @ts-check
// forge-kimi 的发送一侧（kimi-key-route-plan 第 5 节）：端口 KimiInner 的契约对假内层 ScriptedKimiInner 跑；失败夹具本身干净；
// 失败的认法（providers/kimi/failures.js）对夹具里的 13 段与几种写法；路由（providers/kimi/adapter.js）对假内层与假号池（MemoryKeyPool），
// 或真的号池（CredentialKeyPool 包 AutoSwitch，临时状态目录、假凭据库）；换号空隙那一条的内层是真的 DshPiInner 接假的 DSH 模块与罐头 fetch。
// 没有一样东西连 Kimi：内层是假的，key 都是编的（sk-kimi-FAKE-…），这个文件里 globalThis.fetch 一调就抛。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { run as runInnerContract } from './contracts/kimi-inner.contract.js'
import { ScriptedKimiInner } from './fakes/scripted-kimi-inner.js'
import { MemoryKeyPool } from './fakes/memory-key-pool.js'
import { createFakeDshPi, jsonSpec, lastUserText, textSpec, upstreamResponse } from './fakes/fake-dsh-pi.js'
import { SETS } from './fixtures/kimi/sets.mjs'
import { classifyKimiFailure, parseRetryAfter, toKeyFailure } from '../providers/kimi/failures.js'
import { KIMI_ROUTE, KimiRouteError, createKimiAdapter, kimiCatalog, kimiRouteStatus, kimiStatus } from '../providers/kimi/adapter.js'
import { DshPiInner } from '../providers/kimi/dsh-pi.js'
import { RETRY_POLICY } from '../providers/retry-policy.js'
import { CredentialKeyPool, keyFailureKind } from '../host/key-pool.js'
import { AutoSwitch } from '../host/auto-switch.js'
import { createSelector, currentOfPool } from '../core/selection.js'
import { ServiceError } from '../core/errors.js'
import { accountIdFor, poolOf } from '../core/ids.js'
import { KEY_PROVIDERS } from '../providers/key/index.js'
import { openState, pinAccount } from '../store/state.js'

/** @import { KimiStep, KimiInnerHarness } from './contracts/kimi-inner.contract.js' */
/** @import { InnerChunk, Observed, KimiInner, KimiInnerState, KimiInnerStats } from '../types/kimi-route.js' */
/** @import { KeyPool } from '../types/state.js' */
/** @import { KimiFixtureSet } from './fixtures/kimi/sets.mjs' */

globalThis.fetch = () => { throw new Error('测试里不许真的联网') }

/** @param {string} label */
const keyOf = (label) => 'sk-kimi-FAKE-route-' + label + '-0000000000'

/** 不挑版本的测试用第一套夹具（0.2.3-alpha.2）；契约、夹具的形状与逐个样本的归类对 SETS 每一套都跑。 */
const DSH_FAILURES = SETS[0].failures
/** 测试名里写明是哪一套。 @param {Readonly<KimiFixtureSet>} set */
const setName = (set) => '［夹具 ' + set.dshPi + ' 配 pi-ai ' + set.piAi + '］'

/** 假内层的 harness：answer 给每把 key 排队，seen 就是假内层记下的请求；set 是照哪一套夹具交。 @param {Readonly<KimiFixtureSet>} [set] @returns {KimiInnerHarness & { fake: ScriptedKimiInner }} */
function fakeHarness(set = SETS[0]) {
  /** @type {Map<string, KimiStep[]>} */
  const queues = new Map()
  const fake = new ScriptedKimiInner({ set, answers: (apiKey) => queues.get(apiKey)?.shift() })
  return {
    fake,
    inner: fake,
    answer: (apiKey, step) => { queues.set(apiKey, [...(queues.get(apiKey) ?? []), step]) },
    seen: () => fake.requests.map((entry) => ({ authorization: 'Bearer ' + entry.apiKey })),
  }
}

for (const set of SETS) runInnerContract({ test, assert }, 'ScriptedKimiInner' + setName(set), async () => fakeHarness(set), set)

// ── 假内层自己的几条（路由的测试靠它们） ──

/** @param {AsyncIterable<InnerChunk>} iterable */
async function drain(iterable) {
  /** @type {InnerChunk[]} */
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

test('ScriptedKimiInner：记下每次尝试的 key、stream 收到的 options（同一个对象）、交出去的块（就是交出去的对象）与 observe 收到的', async () => {
  const h = fakeHarness()
  const key = keyOf('rec')
  h.answer(key, { failure: 'n429-concurrency' })
  const options = { provider: 'forge-kimi', model: 'kimi-for-coding', messages: [] }
  /** @type {Observed[]} */
  const observed = []
  const chunks = await drain(h.inner.attempt(key, (o) => observed.push(o)).stream(options))
  const [record] = h.fake.attempts
  assert.ok(record !== undefined)
  assert.equal(record.apiKey, key)
  assert.equal(record.n, 1)
  assert.deepEqual(record.step, { failure: 'n429-concurrency' })
  assert.equal(record.options, options)
  assert.equal(record.yielded.length, chunks.length)
  for (const [index, chunk] of chunks.entries()) assert.equal(record.yielded[index], chunk)
  assert.deepEqual(record.observed, observed)
  assert.deepEqual(observed, [{ status: 429, retryAfter: '1' }])
  assert.equal(record.thrown, null)
})

test('ScriptedKimiInner：交来的块是夹具的副本，改了它不影响夹具与下一次', async () => {
  const h = fakeHarness()
  const key = keyOf('copy')
  h.answer(key, { failure: 'q429-5h' })
  h.answer(key, { failure: 'q429-5h' })
  const first = await drain(h.inner.attempt(key, () => {}).stream({}))
  assert.notEqual(first[1], DSH_FAILURES.beforeOutput['q429-5h'].chunks[1])
  /** @type {any} */
  const finish = first[1]
  finish.reason.failure.message = 'changed'
  const second = await drain(h.inner.attempt(key, () => {}).stream({}))
  assert.deepEqual(second, DSH_FAILURES.beforeOutput['q429-5h'].chunks)
})

test('ScriptedKimiInner：throw 一步抛一个带自有 code 与 failure 的错误（同一个对象记下），不交块、不调 observe', async () => {
  const h = fakeHarness()
  const key = keyOf('throw')
  h.answer(key, { throw: { code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 1500ms' } })
  /** @type {Observed[]} */
  const observed = []
  const error = await drain(h.inner.attempt(key, (o) => observed.push(o)).stream({})).then(() => null, (/** @type {unknown} */ e) => e)
  assert.ok(error instanceof Error)
  assert.equal(Object.getOwnPropertyDescriptor(error, 'code')?.value, 'TIMEOUT')
  assert.deepEqual(Object.getOwnPropertyDescriptor(error, 'failure')?.value, { message: 'pi-ai stream idle timeout after 1500ms', code: 'TIMEOUT' })
  assert.equal(h.fake.attempts[0]?.thrown, error)
  assert.deepEqual(h.fake.attempts[0]?.yielded, [])
  assert.deepEqual(observed, [])
  assert.equal(h.fake.requests.length, 1)
})

test('ScriptedKimiInner：signal 在发出之前就已中止——交来 usage 与 finish{aborted}，不算请求、不用掉排好的回答', async () => {
  const h = fakeHarness()
  const key = keyOf('pre-abort')
  h.answer(key, { text: 'still queued' })
  const controller = new AbortController()
  controller.abort()
  const chunks = await drain(h.inner.attempt(key, () => {}).stream({ signal: controller.signal }))
  assert.deepEqual(chunks.map((chunk) => [chunk.type, chunk.reason?.kind ?? null]), [['usage', null], ['finish', 'aborted']])
  assert.deepEqual(h.fake.requests, [])
  const next = await drain(h.inner.attempt(key, () => {}).stream({}))
  assert.equal(next.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join(''), 'still queued')
})

test('ScriptedKimiInner：没给这把 key 排回答时这个请求以错误结束；同一次尝试 stream 两次直接报错', async () => {
  const h = fakeHarness()
  const key = keyOf('none')
  await assert.rejects(drain(h.inner.attempt(key, () => {}).stream({})), /没有给这把 key 排第 1 个请求的回答/)
  h.answer(key, { text: 'once' })
  const attempt = h.inner.attempt(key, () => {})
  await drain(attempt.stream({}))
  assert.throws(() => attempt.stream({}), /只能 stream 一次/)
})

test('ScriptedKimiInner：resolveModel 不认得的模型抛 UNKNOWN_MODEL；listModels 只列这个 provider 的', async () => {
  const h = fakeHarness()
  await assert.rejects(h.inner.resolveModel('forge-kimi', 'no-such-model'), (/** @type {any} */ error) => error.code === 'UNKNOWN_MODEL')
  assert.deepEqual(await h.inner.listModels('kimi-coding'), [])
  assert.equal((await h.inner.listModels('forge-kimi')).length, 6)
})

// ── 夹具 ──

/**
 * failure 除 code、message 外该多出哪几个键（llm-pi-ai 的 stream.ts，responseFacts）：0.2.3 一个不多；0.3 起 HTTP 状态不是 2xx 时带 status，
 * 上游给了 retry-after 时再带 providerRetryAfterMs。按 DSH 的 pi 包版本查，每加一套加一行；查不到就算失败，不猜。
 * @type {Record<string, (upstream: { status: number, retryAfter: string | null }) => Record<string, number>>}
 */
const FAILURE_EXTRAS = {
  '0.2.3-alpha.2': () => ({}),
  '0.3.0-rc.4': responseFacts,
  '0.4.0-alpha.1': responseFacts,
  '0.4.0-rc.1': responseFacts,
}

/** @param {{ status: number, retryAfter: string | null }} upstream @returns {Record<string, number>} */
function responseFacts({ status, retryAfter }) {
  if (status >= 200 && status < 300) return {}
  return { status, ...(retryAfter === null ? {} : { providerRetryAfterMs: Number(retryAfter) * 1000 }) }
}

for (const set of SETS) {
  const { beforeOutput, afterOutput } = set.failures
  test('失败夹具' + setName(set) + '：11 种出内容前、2 种出内容后；每段有上游回的、旁观 fetch 看到的、DSH 交来的块与探针的归类；failure 的键照这一版的规矩、一个不多；出内容前的两块是 usage 全 0 加 finish{error}', () => {
    assert.equal(Object.keys(beforeOutput).length, 11)
    assert.equal(Object.keys(afterOutput).length, 2)
    const extrasOf = FAILURE_EXTRAS[set.dshPi]
    if (extrasOf === undefined) assert.fail('没写 ' + set.dshPi + ' 的 failure 有哪些键：在 FAILURE_EXTRAS 加一行')
    for (const [name, sample] of [...Object.entries(beforeOutput), ...Object.entries(afterOutput)]) {
      assert.equal(sample.upstream.status, sample.observed.status, name)
      assert.equal(sample.upstream.retryAfter, sample.observed.retryAfter, name)
      assert.ok((sample.upstream.body === null) !== (sample.upstream.events === null), name + '：正文与 SSE 事件恰好有一样')
      const last = /** @type {InnerChunk} */ (sample.chunks.at(-1))
      assert.equal(last.type, 'finish', name)
      assert.equal(last.reason?.kind, 'error', name)
      const { code, message, ...extras } = /** @type {{ code: string, message: string }} */ (last.reason?.failure)
      assert.equal(typeof code, 'string', name)
      assert.equal(typeof message, 'string', name)
      assert.deepEqual(extras, extrasOf(sample.upstream), name + '：code、message 之外的键')
      assert.ok(['quota', 'key-rejected', 'other'].includes(sample.probeVerdict), name)
    }
    for (const [name, sample] of Object.entries(beforeOutput)) {
      assert.deepEqual(sample.chunks[0], { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }, name)
      assert.equal(sample.chunks.length, 2, name)
    }
  })
}

test('夹具干净：tests/fixtures/kimi/ 与它的子目录里没有 /tmp/、/home/，也没有不是 sk-kimi-FAKE- 开头的 key 样子的字符串', async () => {
  const dir = new URL('./fixtures/kimi/', import.meta.url)
  const names = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => !entry.isDirectory())
    .map((entry) => relative(fileURLToPath(dir), join(entry.parentPath, entry.name)))
  for (const set of SETS) for (const file of ['dsh-failures.json', 'dsh-models.json']) assert.ok(names.includes(join(set.dshPi + '_' + set.piAi, file)), set.dshPi + ' 的 ' + file)
  for (const name of names) {
    const text = await readFile(new URL(name, dir), 'utf8')
    assert.ok(!text.includes('/tmp/'), name + ' 含 /tmp/')
    assert.ok(!text.includes('/home/'), name + ' 含 /home/')
    for (const match of text.matchAll(/sk-[A-Za-z0-9_-]{8,}/g)) assert.ok(match[0].startsWith('sk-kimi-FAKE-'), name + ' 含像 key 的 ' + match[0].slice(0, 12) + '…')
  }
})

// ── 认法：providers/kimi/failures.js（3.4、4.4） ──

const NOW = Date.parse('2026-12-05T10:00:00Z')
/** 夹具里一段的 failure（最后一块 finish 里的）。 @param {{ chunks: ReadonlyArray<unknown> }} sample */
const failureOf = (sample) => /** @type {{ message: string, code: string }} */ (/** @type {InnerChunk} */ (sample.chunks.at(-1)).reason?.failure)
/** 一段夹具照 DSH 交来的与旁观到的去认。 @param {{ chunks: ReadonlyArray<unknown>, observed: Observed }} sample */
const classifySample = (sample) => classifyKimiFailure(failureOf(sample), sample.observed, NOW)

/** 13 段夹具各认作什么（d-failure-surface、d-after-output）：出内容前 7 段额度用尽、1 段 key 被拒、3 段别的；出内容后流里的额度用尽、断连接是别的。 */
const EXPECTED_VERDICTS = {
  beforeOutput: {
    'q429-5h': { kind: 'quota', status: 429, inStream: false, type: 'exceeded_current_quota_error', code: null, retryAfterMs: 30_000 },
    'q403-weekly': { kind: 'quota', status: 403, inStream: false, type: 'permission_error', code: null },
    'q429-credit': { kind: 'quota', status: 429, inStream: false, type: 'exceeded_current_quota_error', code: null },
    'q403-monthly': { kind: 'quota', status: 403, inStream: false, type: 'permission_error', code: null },
    'x1-sse-quota': { kind: 'quota', status: 200, inStream: true, type: null, code: null },
    'x2-429-no-envelope': { kind: 'quota', status: 429, inStream: false, type: null, code: 'exceeded_current_quota_error' },
    'x3-429-plain-text': { kind: 'quota', status: 429, inStream: false, type: null, code: null },
    'n429-concurrency': { kind: 'other', status: 429, inStream: false, type: 'rate_limit_reached_error', code: null },
    'n429-overloaded': { kind: 'other', status: 429, inStream: false, type: 'engine_overloaded_error', code: null },
    'n401-invalid-key': { kind: 'key-rejected', status: 401, inStream: false, type: 'invalid_authentication_error', code: null },
    'n403-terminated': { kind: 'other', status: 403, inStream: false, type: 'access_terminated_error', code: null },
  },
  afterOutput: {
    destroy: { kind: 'other', status: 200, inStream: true, type: null, code: null },
    'sse-quota': { kind: 'quota', status: 200, inStream: true, type: null, code: null },
  },
}

for (const set of SETS) {
  const { failures } = set
  test('认法' + setName(set) + '：夹具里 13 段原文全部照 d-failure-surface 归类——出内容前 7 段额度用尽、1 段 key 被拒、3 段别的；出内容后流里的额度用尽认作额度用尽、断连接认作别的', () => {
    /** @type {Record<string, number>} */
    const counts = {}
    for (const [name, sample] of Object.entries(failures.beforeOutput)) {
      const verdict = classifySample(sample)
      assert.deepEqual(verdict, EXPECTED_VERDICTS.beforeOutput[/** @type {keyof typeof EXPECTED_VERDICTS.beforeOutput} */ (name)], name)
      assert.equal(verdict.kind, sample.probeVerdict, name + '：同探针当时的归类')
      counts[verdict.kind] = (counts[verdict.kind] ?? 0) + 1
    }
    assert.deepEqual(counts, { quota: 7, 'key-rejected': 1, other: 3 })
    for (const [name, sample] of Object.entries(failures.afterOutput)) {
      const verdict = classifySample(sample)
      assert.deepEqual(verdict, EXPECTED_VERDICTS.afterOutput[/** @type {keyof typeof EXPECTED_VERDICTS.afterOutput} */ (name)], name)
      assert.equal(verdict.kind, sample.probeVerdict, name + '：同探针当时的归类')
    }
  })
}

for (const set of SETS) {
  const { failures } = set
  test('认法' + setName(set) + '：DSH 的 failure.code 不拿来认——同一段原文配上哪个码结论都一样；限并发的原文配上 ACCOUNT_QUOTA 也还是别的', () => {
    for (const [name, sample] of [...Object.entries(failures.beforeOutput), ...Object.entries(failures.afterOutput)]) {
      const expected = classifySample(sample)
      for (const code of ['RATE_LIMIT', 'AUTH', 'PI_AI_ERROR', 'ACCOUNT_QUOTA', 'TRANSPORT', '']) {
        assert.deepEqual(classifyKimiFailure({ ...failureOf(sample), code }, sample.observed, NOW), expected, name + ' / ' + code)
      }
    }
  })
}

test('认法：额度原文的几种写法——直撇号、弯撇号、You have，不分大小写；5 小时、周（7 天）、月、余额不足', () => {
  const quota = [
    ['403: {"message":"You’ve reached your weekly (7-day) usage limit","type":"permission_error"}', 403],
    ['403: {"message":"You have reached your monthly usage limit","type":"permission_error"}', 403],
    ['429 You’ve reached your 5-hour usage limit', 429],
    ['429 You have reached your 5-hour usage limit', 429],
    ['403: {"message":"you\'VE REACHED your weekly usage limit","type":"permission_error"}', 403],
    ['403: {"error":{"message":"Your credit balance is insufficient","type":"permission_error"}}', 403],
    ['You’ve reached your 5-hour usage limit', 200],
    ['You have reached your weekly (7-day) usage limit', 200],
  ]
  for (const [message, status] of quota) {
    const verdict = classifyKimiFailure({ message: String(message), code: 'RATE_LIMIT' }, { status: Number(status), retryAfter: null }, NOW)
    assert.equal(verdict.kind, 'quota', String(message))
  }
  const notQuota = [
    ['429: {"message":"You’ve reached your concurrent request limit","type":"rate_limit_reached_error"}', 'other'],
    ['429: {"message":"You have reached your daily usage limit","type":"permission_error"}', 'other'],
    ['429 You reached the 5-hour usage limit', 'other'],
    ['401: {"message":"You’ve reached your 5-hour usage limit","type":"invalid_authentication_error"}', 'key-rejected'],
    ['500: {"message":"You’ve reached your 5-hour usage limit","type":"server_error"}', 'other'],
    ['500: {"message":"x","type":"exceeded_current_quota_error"}', 'other'],
  ]
  for (const [message, kind] of notQuota) {
    assert.equal(classifyKimiFailure({ message: String(message), code: 'RATE_LIMIT' }, null, NOW).kind, kind, String(message))
  }
})

test('认法：正文的几种样子——type、code 先看顶层再看 error 里面；冒号后面不是 JSON 当原文；没有 message 字段时看整段；状态码先看原文开头，没有再看旁观到的', () => {
  const nested = classifyKimiFailure({ message: '429: {"error":{"code":"exceeded_current_quota_error","message":"limit"}}', code: 'RATE_LIMIT' }, null, NOW)
  assert.deepEqual(nested, { kind: 'quota', status: 429, inStream: false, type: null, code: 'exceeded_current_quota_error' })
  const topWins = classifyKimiFailure({ message: '429: {"type":"rate_limit_reached_error","error":{"type":"exceeded_current_quota_error"}}', code: 'RATE_LIMIT' }, null, NOW)
  assert.equal(topWins.kind, 'other')
  assert.equal(topWins.type, 'rate_limit_reached_error')
  const nonStringTop = classifyKimiFailure({ message: '429: {"type":7,"error":{"type":"exceeded_current_quota_error"}}', code: 'RATE_LIMIT' }, null, NOW)
  assert.equal(nonStringTop.kind, 'quota')
  assert.equal(classifyKimiFailure({ message: "429: You've reached your 5-hour usage limit", code: 'RATE_LIMIT' }, null, NOW).kind, 'quota')
  assert.equal(classifyKimiFailure({ message: '429: {"detail":"You have reached your monthly usage limit"}', code: 'RATE_LIMIT' }, null, NOW).kind, 'quota')
  assert.equal(classifyKimiFailure({ message: '429: [1,2]', code: 'RATE_LIMIT' }, null, NOW).kind, 'other')
  // 原文开头的状态码优先；没有时用旁观到的；都没有是 null
  assert.equal(classifyKimiFailure({ message: '403: {"type":"permission_error","message":"x"}', code: 'AUTH' }, { status: 429, retryAfter: null }, NOW).status, 403)
  assert.deepEqual(classifyKimiFailure({ message: 'Invalid Authentication', code: 'AUTH' }, { status: 401, retryAfter: null }, NOW), { kind: 'key-rejected', status: 401, inStream: true, type: null, code: null })
  assert.deepEqual(classifyKimiFailure({ message: 'Connection error.', code: 'TRANSPORT' }, null, NOW), { kind: 'other', status: null, inStream: true, type: null, code: null })
  // 流里报的：旁观到 200，不算 429
  assert.deepEqual(classifyKimiFailure({ message: 'The engine is currently overloaded', code: 'PI_AI_ERROR' }, { status: 200, retryAfter: '5' }, NOW), { kind: 'other', status: 200, inStream: true, type: null, code: null })
  // 交来的不像样：没有 failure、message 不是字符串
  assert.deepEqual(classifyKimiFailure(undefined, null, NOW), { kind: 'other', status: null, inStream: true, type: null, code: null })
  assert.equal(classifyKimiFailure(/** @type {any} */ ({ message: 42, code: 'X' }), { status: 401, retryAfter: null }, NOW).kind, 'key-rejected')
})

test('认法：retry-after 两种写法都认（秒数、HTTP 日期的三种写法），换成毫秒；不合法、0、已过去的不给；只有额度用尽带它', () => {
  assert.equal(parseRetryAfter('30', NOW), 30_000)
  assert.equal(parseRetryAfter(' 1 ', NOW), 1_000)
  assert.equal(parseRetryAfter(new Date(NOW + 90_000).toUTCString(), NOW), 90_000)
  assert.equal(parseRetryAfter('Sat, 05 Dec 2026 10:02:00 GMT', NOW), 120_000)
  assert.equal(parseRetryAfter('Saturday, 05-Dec-26 10:02:00 GMT', NOW), 120_000)
  assert.equal(parseRetryAfter('Sat Dec  5 10:02:00 2026', NOW), 120_000)
  assert.equal(parseRetryAfter('Sat Dec 05 10:02:00 2026', NOW), 120_000)
  for (const bad of [null, undefined, '', 'soon', '-5', '1.5', '30s', '0', '00', 'Sat, 05 Dec 2026 09:59:00 GMT', 'Sat, 31 Feb 2026 10:02:00 GMT',
    '2026-12-05T10:02:00Z', 'Sat, 05 Dec 2026 10:02:00 UTC', 'Sat, 05 Dec 2026 10:02:60 GMT', '99999999999999999999']) {
    assert.equal(parseRetryAfter(bad, NOW), undefined, String(bad))
  }
  const quota = failureOf(DSH_FAILURES.beforeOutput['q429-5h'])
  assert.equal(classifyKimiFailure(quota, { status: 429, retryAfter: '30' }, NOW).kind === 'quota' && /** @type {any} */ (classifyKimiFailure(quota, { status: 429, retryAfter: '30' }, NOW)).retryAfterMs, 30_000)
  const dated = classifyKimiFailure(quota, { status: 429, retryAfter: 'Sat, 05 Dec 2026 10:00:45 GMT' }, NOW)
  assert.deepEqual(dated, { kind: 'quota', status: 429, inStream: false, type: 'exceeded_current_quota_error', code: null, retryAfterMs: 45_000 })
  const noHeader = classifyKimiFailure(quota, { status: 429, retryAfter: null }, NOW)
  assert.ok(!('retryAfterMs' in noHeader))
  const badHeader = classifyKimiFailure(quota, { status: 429, retryAfter: 'later' }, NOW)
  assert.ok(!('retryAfterMs' in badHeader))
  const concurrency = classifySample(DSH_FAILURES.beforeOutput['n429-concurrency'])
  assert.equal(DSH_FAILURES.beforeOutput['n429-concurrency'].observed.retryAfter, '1')
  assert.ok(!('retryAfterMs' in concurrency), '限并发带的 retry-after 不进结论（不交给号池，也不交给 DSH）')
})

/**
 * 同一个应答在 DSH 0.3 上交来的 failure：原文与码不变，照失败的那个回应补上 status 与 providerRetryAfterMs（llm-pi-ai 的 responseFacts）；
 * 200 之后在流里报的不带。 @param {{ chunks: ReadonlyArray<unknown>, observed: Observed }} sample
 */
const handedFailure = (sample) => {
  const { status, retryAfter } = sample.observed
  const failure = failureOf(sample)
  if (status < 400) return failure
  return { ...failure, status, ...(retryAfter === null ? {} : { providerRetryAfterMs: Number(retryAfter) * 1000 }) }
}

for (const set of SETS) {
  const { failures } = set
  test('认法' + setName(set) + '：DSH 0.3 的 failure 带 status、providerRetryAfterMs 时用它们，0.2.3-alpha.2 不带时用旁观到的——13 段夹具两条路的结论逐项相同（额度、限速、key 被拒、上游忙都在里面）', () => {
    for (const [name, sample] of [...Object.entries(failures.beforeOutput), ...Object.entries(failures.afterOutput)]) {
      const old = classifySample(sample)
      const handed = handedFailure(sample)
      assert.equal('status' in handed, sample.observed.status >= 400, name)
      // 带着的时候不靠旁观：旁观什么也没看到，结论一样（流里报的 0.3 也不带，照旧要旁观）
      if ('status' in handed) assert.deepEqual(classifyKimiFailure(handed, null, NOW), old, name + '：没有旁观')
      assert.deepEqual(classifyKimiFailure(handed, sample.observed, NOW), old, name + '：两样都有')
    }
    const kinds = Object.fromEntries((/** @type {const} */ (['q429-5h', 'n429-concurrency', 'n401-invalid-key', 'n429-overloaded'])).map((name) => [name, classifyKimiFailure(handedFailure(failures.beforeOutput[name]), null, NOW).kind]))
    assert.deepEqual(kinds, { 'q429-5h': 'quota', 'n429-concurrency': 'other', 'n401-invalid-key': 'key-rejected', 'n429-overloaded': 'other' })
  })
}

test('认法：failure.status 先于原文开头与旁观到的状态码，providerRetryAfterMs 先于旁观到的 retry-after；不像样的（不是整数、0、负数、太大）当没带，用后备；光有 429 不算额度用尽', () => {
  const bare = 'Invalid Authentication'
  assert.equal(classifyKimiFailure({ message: bare, code: 'AUTH', status: 401 }, { status: 200, retryAfter: null }, NOW).kind, 'key-rejected')
  assert.equal(classifyKimiFailure({ message: '403: {"type":"permission_error","message":"x"}', code: 'AUTH', status: 401 }, { status: 403, retryAfter: null }, NOW).status, 401)
  for (const status of [undefined, null, '401', 401.5, Number.NaN]) {
    assert.equal(classifyKimiFailure(/** @type {any} */ ({ message: bare, code: 'AUTH', status }), { status: 401, retryAfter: null }, NOW).status, 401, String(status))
    assert.equal(classifyKimiFailure(/** @type {any} */ ({ message: bare, code: 'AUTH', status }), null, NOW).status, null, String(status))
  }
  const quota = failureOf(DSH_FAILURES.beforeOutput['q429-5h'])
  const seen = { status: 429, retryAfter: '30' }
  /** @param {unknown} providerRetryAfterMs @param {Observed | null} observed */
  const waitOf = (providerRetryAfterMs, observed) => /** @type {any} */ (classifyKimiFailure(/** @type {any} */ ({ ...quota, status: 429, providerRetryAfterMs }), observed, NOW)).retryAfterMs
  assert.equal(waitOf(45_000, seen), 45_000)
  assert.equal(waitOf(1500.2, seen), 1501, '小数向上取整')
  for (const bad of [undefined, null, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, 1e23]) {
    assert.equal(waitOf(bad, seen), 30_000, String(bad) + '：用旁观到的')
    assert.equal(waitOf(bad, null), undefined, String(bad) + '：都没有就不给')
  }
  // 状态码换了来源，额度用尽要的证据不变：正文没有额度标记、原文不是那几句的 429 / 403 都是别的
  for (const status of [429, 403]) {
    assert.deepEqual(classifyKimiFailure({ message: status + ' Too many requests', code: 'RATE_LIMIT', status, providerRetryAfterMs: 1000 }, null, NOW), { kind: 'other', status, inStream: false, type: null, code: null })
  }
  assert.equal(classifyKimiFailure({ message: '500: {"message":"x","type":"exceeded_current_quota_error"}', code: 'SERVER', status: 500 }, null, NOW).kind, 'other')
})

for (const set of SETS) {
  const { failures } = set
  test('toKeyFailure' + setName(set) + '：只为额度用尽（ACCOUNT_QUOTA，带 retryAfterMs）与 key 被拒（AUTH）给出，别的给 null；message 里没有上游原文', () => {
    assert.deepEqual(toKeyFailure(classifySample(failures.beforeOutput['q429-5h'])), { code: 'ACCOUNT_QUOTA', message: 'Kimi：明确的额度用尽', retryAfterMs: 30_000 })
    assert.deepEqual(toKeyFailure(classifySample(failures.beforeOutput['q403-weekly'])), { code: 'ACCOUNT_QUOTA', message: 'Kimi：明确的额度用尽' })
    assert.deepEqual(toKeyFailure(classifySample(failures.beforeOutput['n401-invalid-key'])), { code: 'AUTH', message: 'Kimi：key 被拒（HTTP 401）' })
    for (const [name, sample] of [...Object.entries(failures.beforeOutput), ...Object.entries(failures.afterOutput)]) {
      const verdict = classifySample(sample)
      const given = toKeyFailure(verdict)
      if (verdict.kind === 'other') {
        assert.equal(given, null, name)
        continue
      }
      assert.ok(given !== null, name)
      const upstream = failureOf(sample).message
      assert.ok(!given.message.includes(upstream), name)
      for (const piece of ['usage limit', 'credit balance', 'Invalid Authentication', 'exceeded_current_quota_error', 'permission_error', 'invalid_authentication_error', '{', '429', '403']) {
        assert.ok(!given.message.includes(piece), name + '：message 里有 ' + piece)
      }
    }
  })
}

test('号池收到的照真的 keyFailureKind 归类：额度用尽是 quota、key 被拒是 credential；限并发那段（含 rate_limit_reached_error）认作别的，toKeyFailure 不给；就算有人把它以 RATE_LIMIT 交过去，号池也归 other，不冷却、不换', () => {
  assert.deepEqual(keyFailureKind(/** @type {any} */ (toKeyFailure(classifySample(DSH_FAILURES.beforeOutput['q429-5h']))), 'kimi'), { kind: 'quota', reason: 'QUOTA_EXCEEDED' })
  assert.deepEqual(keyFailureKind(/** @type {any} */ (toKeyFailure(classifySample(DSH_FAILURES.afterOutput['sse-quota']))), 'kimi'), { kind: 'quota', reason: 'QUOTA_EXCEEDED' })
  assert.deepEqual(keyFailureKind(/** @type {any} */ (toKeyFailure(classifySample(DSH_FAILURES.beforeOutput['n401-invalid-key']))), 'kimi'), { kind: 'credential', reason: 'AUTH' })
  const concurrency = DSH_FAILURES.beforeOutput['n429-concurrency']
  assert.ok(failureOf(concurrency).message.includes('rate_limit_reached_error'))
  assert.equal(classifySample(concurrency).kind, 'other')
  assert.equal(toKeyFailure(classifySample(concurrency)), null)
  assert.equal(keyFailureKind({ code: 'RATE_LIMIT', message: failureOf(concurrency).message }, 'kimi').kind, 'other')
  assert.equal(keyFailureKind({ code: 'RATE_LIMIT', message: failureOf(DSH_FAILURES.beforeOutput['n429-overloaded']).message }, 'kimi').kind, 'other')
  // 403 不认客户端：DSH 的码是 AUTH，原样交给号池就会被当成 key 被拒去冷却——所以别的失败一律不交
  const terminated = DSH_FAILURES.beforeOutput['n403-terminated']
  assert.equal(keyFailureKind(failureOf(terminated), 'kimi').kind, 'credential')
  assert.equal(toKeyFailure(classifySample(terminated)), null)
})

// ── 路由：providers/kimi/adapter.js（3.3–3.7、4.5；第 5 节「路由」） ──

const MODEL = 'kimi-for-coding'
const QUOTA_BODY = { error: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } }
const ZERO_USAGE = Object.freeze({ inputTokens: 0, outputTokens: 0, totalTokens: 0 })
/** 交给路由的一个请求（DSH 的 GenerateOptions 那种）：最后一句话是「tag:<标签>」。 @param {string} tag @param {Record<string, unknown>} [extra] */
const request = (tag, extra = {}) => ({ provider: KIMI_ROUTE, model: MODEL, messages: [{ role: 'user', content: [{ type: 'text', text: 'tag:' + tag }] }], ...extra })
/** 请求里的标签。 @param {unknown} options */
const tagOf = (options) => {
  const messages = /** @type {{ messages?: Array<{ content?: Array<{ text?: unknown }> }> }} */ (options)?.messages ?? []
  return String(messages.at(-1)?.content?.[0]?.text ?? '').replace(/^tag:/, '')
}
/** @param {InnerChunk[]} chunks */
const textOf = (chunks) => chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => String(chunk.text)).join('')
/** @param {unknown} error */
const codeOf = (error) => (typeof error === 'object' && error !== null ? /** @type {{ code?: unknown }} */ (error).code ?? null : null)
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

/** 取完一次 stream()：交出的块与抛出的错误（没抛是 null）。 @param {AsyncIterable<InnerChunk>} iterable */
async function collect(iterable) {
  /** @type {InnerChunk[]} */
  const chunks = []
  try {
    for await (const chunk of iterable) chunks.push(chunk)
  } catch (error) {
    return { chunks, thrown: /** @type {unknown} */ (error) }
  }
  return { chunks, thrown: /** @type {unknown} */ (null) }
}

/** 能用的内层（载入自查过了的那种结果）。 @param {KimiInner} inner @param {Partial<KimiInnerStats>} [stats] @param {string[]} [warnings] @returns {KimiInnerState} */
function readyState(inner, stats = {}, warnings = []) {
  return {
    ok: true, inner, versions: { dshPi: '0.2.3-alpha.2', piAi: '1.6.0' }, warnings,
    stats: () => ({ constructions: 1, openStreamContexts: 0, refused: {}, replayDegraded: 0, replayDegradeNoContext: 0, ...stats }),
  }
}

/** 号池的每一次调用记下来（方法与参数），行为照原样。 @param {KeyPool} pool */
function spyPool(pool) {
  /** @type {Array<[string, ...unknown[]]>} */
  const log = []
  /** @type {KeyPool} */
  const spied = {
    accounts: () => { log.push(['accounts']); return pool.accounts() },
    usableModels: (models) => { log.push(['usableModels', models]); return pool.usableModels(models) },
    acquire: (req) => { log.push(['acquire', req]); return pool.acquire(req) },
    resolveKey: (accountId) => { log.push(['resolveKey', accountId]); return pool.resolveKey(accountId) },
    failBeforeOutput: (bindingId, f) => { log.push(['failBeforeOutput', f]); return pool.failBeforeOutput(bindingId, f) },
    failAfterOutput: (bindingId, f) => { log.push(['failAfterOutput', f]); return pool.failAfterOutput(bindingId, f) },
    commit: (bindingId) => { log.push(['commit']); return pool.commit(bindingId) },
    release: (bindingId) => { log.push(['release', bindingId]); return pool.release(bindingId) },
    reportAuthLost: (accountId, message) => { log.push(['reportAuthLost', accountId, message]); return pool.reportAuthLost(accountId, message) },
  }
  return { pool: spied, log }
}
/** 号池的失败方法被调过的那几次。 @param {Array<[string, ...unknown[]]>} log */
const failureCalls = (log) => log.filter(([method]) => method === 'failBeforeOutput' || method === 'failAfterOutput' || method === 'reportAuthLost')

/**
 * 假号池（MemoryKeyPool，记下每次调用）加假内层（ScriptedKimiInner）上的路由。key 依次叫 A、B、C……
 * @param {{ keys?: number, current?: number | null, autoSwitch?: boolean, inner?: KimiInner }} [options]
 */
function memoryRoute(options = {}) {
  const count = options.keys ?? 2
  const ids = Array.from({ length: count }, (_, index) => 'm' + String(index).padStart(11, '0'))
  const keys = ids.map((_, index) => keyOf(String.fromCharCode(65 + index)))
  const memory = new MemoryKeyPool({
    keys: ids.map((accountId, index) => ({ accountId, key: keys[index] })),
    current: options.current === null ? null : ids[options.current ?? 0],
    autoSwitch: () => options.autoSwitch ?? true,
    now: () => NOW,
  })
  const { pool, log } = spyPool(memory)
  /** @type {Map<string, KimiStep[]>} */
  const queues = new Map()
  const scripted = new ScriptedKimiInner({ answers: (apiKey) => queues.get(apiKey)?.shift() })
  /** @type {string[]} */
  const warnings = []
  const adapter = createKimiAdapter({ pool, inner: async () => readyState(options.inner ?? scripted), now: () => NOW, logger: { warn: (...args) => { warnings.push(args.map(String).join(' ')) } } })
  return {
    memory, pool, log, scripted, adapter, ids, keys, warnings,
    /** @param {string} apiKey @param {KimiStep} step */
    answer: (apiKey, step) => { queues.set(apiKey, [...(queues.get(apiKey) ?? []), step]) },
    current: async () => (await memory.accounts()).find((entry) => entry.current)?.accountId ?? null,
  }
}

/**
 * 只交给定块的内层：夹具里没有的样子（PI_AI_ERROR 的非额度、SERVER）用它。
 * @param {(apiKey: string) => { observed: Observed | null, chunks: InnerChunk[] }} answer
 */
function chunkInner(answer) {
  /** @type {Array<{ apiKey: string, options: unknown, yielded: InnerChunk[] }>} */
  const attempts = []
  /** @type {KimiInner} */
  const inner = {
    attempt: (apiKey, observe) => ({
      stream: (options) => (async function* () {
        const { observed, chunks } = answer(apiKey)
        attempts.push({ apiKey, options, yielded: chunks })
        if (observed !== null) observe(observed)
        for (const chunk of chunks) yield chunk
      })(),
    }),
    listModels: async () => [],
    resolveModel: async (provider, model) => ({ provider, id: model, name: model, inputModalities: ['text'] }),
  }
  return { inner, attempts }
}

/**
 * 真的号池：临时状态目录里登记几把 Kimi key（引用名照 KIMI_CODING_API_KEY…），假凭据库，真的选号引擎，外面包 AutoSwitch（同 tests/key-pool.test.mjs）。
 * onResolve：凭据库每次 resolve 时先同步调它（换号空隙那一条在这里动手）。
 * @param {import('node:test').TestContext} t
 * @param {{ keys: number, current: number, autoSwitch: boolean, onResolve?: (ref: string) => void }} setup
 */
async function realPool(t, setup) {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-kimi-route-'))
  const refs = KEY_PROVIDERS.kimi.credentialRefs.slice(0, setup.keys)
  const ids = refs.map((ref) => accountIdFor('kimi', 'ref:' + ref))
  const accounts = refs.map((ref, index) => ({
    provider: 'kimi', accountId: ids[index], identity: 'ref:' + ref, label: 'Kimi ' + (index + 1),
    enabled: true, pinned: setup.current === index, multiplier: 1, source: { kind: 'credential-ref', ref }, createdAt: index + 1,
  }))
  await writeFile(join(dir, 'accounts.json'), JSON.stringify({ version: 1, accounts, removed: [] }) + '\n')
  const state = await openState({ stateDir: dir, now: () => NOW })
  t.after(async () => { await state.flush(); await rm(dir, { recursive: true, force: true }) })
  /** @type {Record<string, string>} */
  const secrets = Object.fromEntries(refs.map((ref, index) => [ref, keyOf(String.fromCharCode(65 + index))]))
  const selector = createSelector({ now: () => NOW, autoSwitch: () => setup.autoSwitch })
  const candidates = () => state.accounts.get().accounts.filter((account) => account.provider === 'kimi')
    .map((account) => ({ accountId: account.accountId, enabled: account.enabled, pinned: account.pinned, multiplier: account.multiplier, pool: poolOf(account), windows: [] }))
  const inner = new CredentialKeyPool({
    provider: 'kimi', pool: 'key', selector, autoSwitch: () => setup.autoSwitch,
    accounts: () => state.accounts.get().accounts, candidates,
    credentials: () => ({ resolve: async (ref) => { setup.onResolve?.(ref); return secrets[ref] === undefined ? undefined : { value: secrets[ref] } } }),
    allowlist: () => ({}), limits: () => ({}), isModelEnabled: () => true, reportAuthLost: async () => {},
  })
  const auto = new AutoSwitch({
    inner, provider: 'kimi', pool: 'key', enabled: () => setup.autoSwitch, accounts: state.accounts, candidates,
    cooldowns: () => selector.cooldowns(), allowlist: () => ({}), limits: () => ({}), now: () => NOW,
  })
  return {
    auto, ids, refs, state, selector,
    keys: refs.map((ref) => /** @type {string} */ (secrets[ref])),
    current: () => currentOfPool(state.accounts.get().accounts, 'kimi', 'key')?.accountId ?? null,
    switches: () => (state.accounts.get().switches ?? []).map(({ at: _at, ...entry }) => entry),
    /** @param {number} index */
    setCurrent: (index) => state.accounts.update((file) => pinAccount(file, { provider: 'kimi', accountId: ids[index] }, { by: 'panel', at: NOW })),
  }
}

test('路由：每次请求的 key 跟着池的当前 key 走——当前 key 依次 A、B、A，attempt 收到的 key 跟着变；同一个 sessionId 也一样', async () => {
  const h = memoryRoute({ keys: 2, current: 0 })
  for (const key of [h.keys[0], h.keys[1], h.keys[0]]) h.answer(key, { text: 'hi' })
  for (const index of [0, 1, 0]) {
    h.memory.setCurrent(h.ids[index])
    const out = await collect(h.adapter.stream(request('same', { sessionId: 'session-1' })))
    assert.equal(out.thrown, null)
    assert.equal(textOf(out.chunks), 'hi')
  }
  assert.deepEqual(h.scripted.attempts.map((entry) => entry.apiKey), [h.keys[0], h.keys[1], h.keys[0]])
  // 会话 id 只供观察（接缝的 servingSessions），不参与选号：上面的 key 照样跟着当前号变
  assert.deepEqual(h.log.filter(([method]) => method === 'acquire').map(([, req]) => req), Array(3).fill({ model: MODEL, sessionId: 'session-1' }))
})

const QUOTA_SAMPLES = /** @type {const} */ (['q429-5h', 'q403-weekly', 'q429-credit', 'q403-monthly', 'x1-sse-quota', 'x2-429-no-envelope', 'x3-429-plain-text'])

test('路由：开着自动切换、七种额度用尽、池里有 B——同一次 stream() 里 attempt 两次（A、B）；交出的只有 B 的块，A 的 usage 与 finish 一块也没交；号池收到 ACCOUNT_QUOTA（q429-5h 带 retryAfterMs 30000）', async () => {
  for (const sample of QUOTA_SAMPLES) {
    const h = memoryRoute({ keys: 2, current: 0, autoSwitch: true })
    h.answer(h.keys[0], { failure: sample })
    h.answer(h.keys[1], { text: 'from B' })
    const out = await collect(h.adapter.stream(request(sample)))
    assert.equal(out.thrown, null, sample)
    assert.deepEqual(h.scripted.attempts.map((entry) => entry.apiKey), [h.keys[0], h.keys[1]], sample)
    const [first, second] = h.scripted.attempts
    assert.ok(first !== undefined && second !== undefined)
    assert.equal(out.chunks.length, second.yielded.length, sample)
    for (const [index, chunk] of out.chunks.entries()) assert.equal(chunk, second.yielded[index], sample + '：交出的是 B 那次尝试交来的同一个对象')
    for (const chunk of first.yielded) assert.ok(!out.chunks.includes(chunk), sample + '：A 的块不交')
    assert.equal(textOf(out.chunks), 'from B')
    const expected = sample === 'q429-5h' ? { code: 'ACCOUNT_QUOTA', message: 'Kimi：明确的额度用尽', retryAfterMs: 30_000 } : { code: 'ACCOUNT_QUOTA', message: 'Kimi：明确的额度用尽' }
    assert.deepEqual(failureCalls(h.log), [['failBeforeOutput', expected]], sample)
    assert.equal(h.log.filter(([method]) => method === 'release').length, 1, sample)
  }
})

test('路由：十个同时撞上（真的号池包 AutoSwitch，三把 key，当前 A，开着）——十次都交出 B 的文字、没有一块 A 的；attempt 共 20 次，每次 stream() 恰好 A、B 各一次；当前 key 是 B；切号记录恰好一条', async (t) => {
  const h = await realPool(t, { keys: 3, current: 0, autoSwitch: true })
  const [keyA, keyB] = h.keys
  const scripted = new ScriptedKimiInner({ answers: (apiKey) => (apiKey === keyA ? { failure: 'q429-5h' } : apiKey === keyB ? { text: 'from B' } : undefined) })
  const adapter = createKimiAdapter({ pool: h.auto, inner: async () => readyState(scripted), now: () => NOW })
  const requests = Array.from({ length: 10 }, (_, index) => request('ten-' + index))
  const outcomes = await Promise.all(requests.map((options) => collect(adapter.stream(options))))
  for (const [index, out] of outcomes.entries()) {
    assert.equal(out.thrown, null, String(index))
    assert.equal(textOf(out.chunks), 'from B', String(index))
    const mine = scripted.attempts.filter((entry) => entry.options === requests[index])
    assert.deepEqual(mine.map((entry) => entry.apiKey), [keyA, keyB], String(index))
    const [onA, onB] = mine
    assert.ok(onA !== undefined && onB !== undefined)
    for (const chunk of out.chunks) assert.ok(onB.yielded.includes(chunk) && !onA.yielded.includes(chunk), String(index))
  }
  assert.equal(scripted.attempts.length, 20)
  assert.equal(h.current(), h.ids[1])
  assert.deepEqual(h.switches(), [{ by: 'auto', provider: 'kimi', pool: 'key', from: h.ids[0], to: h.ids[1], reason: 'quota-exhausted' }])
  assert.equal(h.selector.stats().bindings, 0, '十个绑定都放掉了')
})

// 上面十个的快照都是 A、B、C，不跟上也落在 B：这一条让快照与池的当前 key 不一样，跟上（key-pool 交 prefer、引擎先看它）一缺就红。
test('路由：跟上——A 的请求在途时人把当前 key 设成 C，A 额度用尽：这一次跟上到 C 重发（不是快照里的下一把 B）；当前 key 仍是 C，切号记录只有人设的那一条', async (t) => {
  const h = await realPool(t, { keys: 3, current: 0, autoSwitch: true })
  const [keyA, keyB, keyC] = h.keys
  const scripted = new ScriptedKimiInner({ answers: (apiKey) => (apiKey === keyA ? { failure: 'q429-5h' } : apiKey === keyB ? { text: 'from B' } : apiKey === keyC ? { text: 'from C' } : undefined) })
  let handSet = false
  /** 选好 A、A 的请求发出之前，人在面板上把当前 key 设成 C。 @type {KimiInner} */
  const inner = {
    attempt: (apiKey, observe) => {
      const attempt = scripted.attempt(apiKey, observe)
      return {
        stream: (options) => (async function* () {
          if (apiKey === keyA && !handSet) {
            handSet = true
            await h.setCurrent(2)
          }
          yield* attempt.stream(options)
        })(),
      }
    },
    listModels: (provider) => scripted.listModels(provider),
    resolveModel: (provider, model, signal) => scripted.resolveModel(provider, model, signal),
  }
  const adapter = createKimiAdapter({ pool: h.auto, inner: async () => readyState(inner), now: () => NOW })
  const out = await collect(adapter.stream(request('follow')))
  assert.equal(out.thrown, null)
  assert.equal(textOf(out.chunks), 'from C')
  assert.deepEqual(scripted.attempts.map((entry) => entry.apiKey), [keyA, keyC])
  assert.equal(h.current(), h.ids[2])
  assert.deepEqual(h.switches(), [{ by: 'panel', provider: 'kimi', pool: 'key', from: h.ids[0], to: h.ids[2] }])
  assert.equal(h.selector.stats().bindings, 0)
})

test('路由：关着自动切换、额度用尽——attempt 只一次，抛 ACCOUNT_QUOTA，消息里带原文；当前 key 不动，不重发', async () => {
  const h = memoryRoute({ keys: 2, current: 0, autoSwitch: false })
  h.answer(h.keys[0], { failure: 'q429-5h' })
  const out = await collect(h.adapter.stream(request('off')))
  assert.ok(out.thrown instanceof KimiRouteError)
  assert.equal(codeOf(out.thrown), 'ACCOUNT_QUOTA')
  assert.ok(String(/** @type {Error} */ (out.thrown).message).includes("You've reached your 5-hour usage limit"))
  // 用面板上的叫法「主动换号」，指到 Kimi 页
  assert.match(String(/** @type {Error} */ (out.thrown).message), /「主动换号」关着，不换别的 key：在「订阅与余额」的 Kimi 页换当前 key，或打开「主动换号」/)
  assert.equal(Object.getOwnPropertyDescriptor(out.thrown, 'failure')?.value.code, 'ACCOUNT_QUOTA')
  assert.equal(Object.getOwnPropertyDescriptor(out.thrown, 'failure')?.value.providerRetryAfterMs, undefined)
  assert.deepEqual(out.chunks, [])
  assert.deepEqual(h.scripted.attempts.map((entry) => entry.apiKey), [h.keys[0]])
  assert.equal(await h.current(), h.ids[0])
  assert.equal(h.log.filter(([method]) => method === 'release').length, 1)
  // 下一次请求：当前 key 在额度冷却、关着 → 选号照实失败，ACCOUNT_QUOTA（不改成可重试的 RATE_LIMIT），attempt 不调
  const again = await collect(h.adapter.stream(request('off-again')))
  assert.equal(codeOf(again.thrown), 'ACCOUNT_QUOTA')
  assert.equal(h.scripted.attempts.length, 1)
})

test('路由：开着、两把都用尽——A、B 各一次；最早恢复在 120 秒内抛带 providerRetryAfterMs 的 RATE_LIMIT，更久抛 ACCOUNT_QUOTA；紧接着再调一次，两把都在冷却：attempt 一次也不调，抛同样映射的码', async () => {
  for (const [sample, code, wait] of /** @type {const} */ ([['q429-5h', 'RATE_LIMIT', 30_000], ['q429-credit', 'ACCOUNT_QUOTA', undefined]])) {
    const h = memoryRoute({ keys: 2, current: 0, autoSwitch: true })
    h.answer(h.keys[0], { failure: sample })
    h.answer(h.keys[1], { failure: sample })
    const out = await collect(h.adapter.stream(request('both')))
    assert.deepEqual(h.scripted.attempts.map((entry) => entry.apiKey), [h.keys[0], h.keys[1]], sample)
    assert.equal(codeOf(out.thrown), code, sample)
    const failure = Object.getOwnPropertyDescriptor(out.thrown, 'failure')?.value
    assert.equal(failure?.providerRetryAfterMs, wait, sample)
    assert.ok(String(failure?.message).includes(sample === 'q429-5h' ? "You've reached your 5-hour usage limit" : 'Your credit balance is insufficient'), sample + '：原文照带')
    assert.deepEqual(out.chunks, [], sample)
    const again = await collect(h.adapter.stream(request('both-again')))
    assert.equal(h.scripted.attempts.length, 2, sample + '：两把都在冷却，attempt 不调')
    assert.equal(codeOf(again.thrown), code, sample)
    assert.equal(Object.getOwnPropertyDescriptor(again.thrown, 'failure')?.value.providerRetryAfterMs, wait, sample)
    // 第二次在选号时就失败了：没有绑定，也就没有要放掉的
    assert.deepEqual(h.log.filter(([method]) => method === 'acquire' || method === 'release').map(([method]) => method), ['acquire', 'release', 'acquire'], sample)
  }
})

test('路由：别的失败（限并发、上游忙、401、403、PI_AI_ERROR 非额度、SERVER）——交出的两块就是内层交来的那两个对象；attempt 一次；当前 key 不动；只有 401 调了 failBeforeOutput({code:AUTH}) 与 reportAuthLost；每次都放掉了绑定', async () => {
  for (const sample of /** @type {const} */ (['n429-concurrency', 'n429-overloaded', 'n401-invalid-key', 'n403-terminated'])) {
    const h = memoryRoute({ keys: 2, current: 0, autoSwitch: true })
    h.answer(h.keys[0], { failure: sample })
    const out = await collect(h.adapter.stream(request(sample)))
    assert.equal(out.thrown, null, sample)
    const [only] = h.scripted.attempts
    assert.equal(h.scripted.attempts.length, 1, sample)
    assert.ok(only !== undefined)
    assert.equal(out.chunks.length, 2, sample)
    assert.equal(out.chunks[0], only.yielded[0], sample)
    assert.equal(out.chunks[1], only.yielded[1], sample)
    assert.equal(await h.current(), h.ids[0], sample)
    const expected = sample === 'n401-invalid-key'
      ? [['failBeforeOutput', { code: 'AUTH', message: 'Kimi：key 被拒（HTTP 401）' }], ['reportAuthLost', h.ids[0], 'Kimi：key 被拒（HTTP 401）']]
      : []
    assert.deepEqual(failureCalls(h.log), expected, sample)
    assert.equal(h.log.filter(([method]) => method === 'release').length, 1, sample)
    if (sample === 'n401-invalid-key') assert.deepEqual(h.memory.authLost(), { [h.ids[0]]: 'Kimi：key 被拒（HTTP 401）' })
  }
  const extra = {
    'pi-ai-other': { observed: { status: 200, retryAfter: null }, failure: { message: 'The engine is currently overloaded, please try again later', code: 'PI_AI_ERROR' } },
    server: { observed: { status: 500, retryAfter: '3' }, failure: { message: '500: {"error":{"message":"internal error","type":"server_error"}}', code: 'SERVER' } },
  }
  for (const [name, spec] of Object.entries(extra)) {
    /** @type {InnerChunk[]} */
    const chunks = [{ type: 'usage', usage: { ...ZERO_USAGE } }, { type: 'finish', reason: { kind: 'error', failure: spec.failure } }]
    const fake = chunkInner(() => ({ observed: spec.observed, chunks }))
    const h = memoryRoute({ keys: 2, current: 0, autoSwitch: true, inner: fake.inner })
    const out = await collect(h.adapter.stream(request(name)))
    assert.equal(out.thrown, null, name)
    assert.equal(fake.attempts.length, 1, name)
    assert.equal(out.chunks[0], chunks[0], name)
    assert.equal(out.chunks[1], chunks[1], name)
    assert.equal(out.chunks.length, 2, name)
    assert.deepEqual(failureCalls(h.log), [], name)
    assert.equal(await h.current(), h.ids[0], name)
    assert.equal(h.log.filter(([method]) => method === 'release').length, 1, name)
  }
})

test('路由：坏工具参数（内层交出工具调用的几块之后抛 INVALID_TOOL_ARGUMENTS）——原样抛出同一个对象，这个码在交给 DSH 的重试名单里；号池的失败方法一个都没被调；DSH 重发同一请求时还是同一把 key，当前 key 不动（开着自动切换、池里有 B）', async () => {
  const thrown = Object.assign(new Error('Tool call "bash": bad arguments'), { code: 'INVALID_TOOL_ARGUMENTS', failure: { message: 'Tool call "bash": bad arguments', code: 'INVALID_TOOL_ARGUMENTS' } })
  /** @type {string[]} */
  const used = []
  /** @type {InnerChunk[]} */
  const good = [{ type: 'text-delta', index: 0, text: 'again' }, { type: 'finish', reason: { kind: 'stop' } }]
  /** @type {KimiInner} */
  const inner = {
    attempt: (apiKey, observe) => ({
      stream: () => (async function* () {
        used.push(apiKey)
        observe({ status: 200, retryAfter: null })
        if (used.length > 1) {
          yield* good
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'bash', argumentsDelta: '{"command": nope' }
        yield { type: 'usage', usage: { ...ZERO_USAGE } }
        throw thrown
      })(),
    }),
    listModels: async () => [],
    resolveModel: async (provider, model) => ({ provider, id: model, name: model, inputModalities: ['text'] }),
  }
  const h = memoryRoute({ keys: 2, current: 0, autoSwitch: true, inner })
  const options = request('bad-args')
  const first = await collect(h.adapter.stream(options))
  assert.equal(first.thrown, thrown)
  const policy = h.adapter.providerRetryPolicy(KIMI_ROUTE)
  assert.equal(policy.mode, 'normal')
  assert.ok(policy.retryableCodes.includes(String(codeOf(first.thrown))))
  const second = await collect(h.adapter.stream(options))
  assert.equal(second.thrown, null)
  assert.equal(textOf(second.chunks), 'again')
  assert.deepEqual(used, [h.keys[0], h.keys[0]])
  assert.equal(await h.current(), h.ids[0])
  assert.deepEqual(failureCalls(h.log), [])
  assert.equal(h.log.filter(([method]) => method === 'release').length, 2)
})

test('路由：非额度的 429 带 retry-after（DSH 0.3 的 failure.providerRetryAfterMs）——原样交给 DSH，不碰号池：120 秒以内在 DSH 照办的范围里；超过 120 秒大过重试策略的 maxDelayMs，DSH 当场放弃（llm-retry：normal 模式不再退避），本模块不截短、不改码', async () => {
  for (const [providerRetryAfterMs, honoured] of /** @type {const} */ ([[2_000, true], [120_000, true], [120_001, false], [180_000, false]])) {
    const failure = { message: '429: {"message":"You\'ve reached your concurrent request limit","type":"rate_limit_reached_error"}', code: 'RATE_LIMIT', status: 429, providerRetryAfterMs }
    const kept = structuredClone(failure)
    /** @type {InnerChunk[]} */
    const chunks = [{ type: 'usage', usage: { ...ZERO_USAGE } }, { type: 'finish', reason: { kind: 'error', failure } }]
    const fake = chunkInner(() => ({ observed: { status: 429, retryAfter: String(providerRetryAfterMs / 1000) }, chunks }))
    const h = memoryRoute({ keys: 2, current: 0, autoSwitch: true, inner: fake.inner })
    const out = await collect(h.adapter.stream(request('wait-' + providerRetryAfterMs)))
    assert.equal(out.thrown, null)
    assert.equal(out.chunks[1], chunks[1])
    assert.deepEqual(out.chunks[1]?.reason?.failure, kept)
    assert.equal(fake.attempts.length, 1)
    assert.deepEqual(failureCalls(h.log), [])
    assert.equal(await h.current(), h.ids[0])
    const policy = h.adapter.providerRetryPolicy(KIMI_ROUTE)
    assert.equal(policy.mode, 'normal')
    assert.ok(policy.retryableCodes.includes('RATE_LIMIT'))
    assert.equal(providerRetryAfterMs <= policy.maxDelayMs, honoured, String(providerRetryAfterMs))
  }
})

test('路由：额度用尽的冷却时长先用 DSH 交来的 providerRetryAfterMs——内层交来 45 秒、旁观到 30 秒，号池收到 45000', async () => {
  /** @type {InnerChunk[]} */
  const chunks = [{ type: 'usage', usage: { ...ZERO_USAGE } }, { type: 'finish', reason: { kind: 'error', failure: { ...failureOf(DSH_FAILURES.beforeOutput['q429-5h']), status: 429, providerRetryAfterMs: 45_000 } } }]
  const fake = chunkInner(() => ({ observed: { status: 429, retryAfter: '30' }, chunks }))
  const h = memoryRoute({ keys: 2, current: 0, autoSwitch: false, inner: fake.inner })
  const out = await collect(h.adapter.stream(request('handed')))
  assert.equal(codeOf(out.thrown), 'ACCOUNT_QUOTA')
  assert.deepEqual(failureCalls(h.log), [['failBeforeOutput', { code: 'ACCOUNT_QUOTA', message: 'Kimi：明确的额度用尽', retryAfterMs: 45_000 }]])
})

test('路由：出内容后（断连接、流里报额度）——块原样交出，不重发；commit 恰好一次，在第一个内容块交出之前；流里报额度时 failAfterOutput 收到 ACCOUNT_QUOTA，断连接时号池的失败方法一个都没被调', async () => {
  for (const sample of /** @type {const} */ (['destroy', 'sse-quota'])) {
    const h = memoryRoute({ keys: 2, current: 0, autoSwitch: true })
    h.answer(h.keys[0], { failureAfterFirst: sample })
    /** @type {string[]} */
    const order = []
    const iterator = h.adapter.stream(request(sample))
    /** @type {InnerChunk[]} */
    const chunks = []
    const commit = h.pool.commit
    h.pool.commit = (bindingId) => { order.push('commit'); return commit(bindingId) }
    for (;;) {
      const result = await iterator.next()
      if (result.done === true) break
      order.push('yield:' + result.value.type)
      chunks.push(result.value)
    }
    const [only] = h.scripted.attempts
    assert.equal(h.scripted.attempts.length, 1, sample)
    assert.ok(only !== undefined)
    assert.deepEqual(chunks, only.yielded, sample)
    for (const [index, chunk] of chunks.entries()) assert.equal(chunk, only.yielded[index], sample)
    assert.deepEqual(order, ['commit', 'yield:block-start', 'yield:text-delta', 'yield:usage', 'yield:finish'], sample)
    const expected = sample === 'sse-quota' ? [['failAfterOutput', { code: 'ACCOUNT_QUOTA', message: 'Kimi：明确的额度用尽' }]] : []
    assert.deepEqual(failureCalls(h.log), expected, sample)
    assert.equal(h.log.filter(([method]) => method === 'release').length, 1, sample)
  }
})

test('路由：内层抛出的（看门狗的 TIMEOUT、内层的拒绝码 NOT_IN_OWN_STEP、DUPLICATE_FETCH）原样抛出同一个对象，不告诉号池，绑定放掉', async () => {
  for (const [code, message] of [['TIMEOUT', 'pi-ai stream idle timeout after 1500ms'], ['NOT_IN_OWN_STEP', 'forge-kimi 的内层拒绝了（NOT_IN_OWN_STEP）'], ['DUPLICATE_FETCH', 'forge-kimi 的内层拒绝了（DUPLICATE_FETCH）']]) {
    const h = memoryRoute({ keys: 2, current: 0, autoSwitch: true })
    h.answer(h.keys[0], { throw: { code, message } })
    const out = await collect(h.adapter.stream(request(code)))
    assert.equal(out.thrown, h.scripted.attempts[0]?.thrown, code + '：同一个对象')
    assert.equal(codeOf(out.thrown), code)
    assert.deepEqual(failureCalls(h.log), [], code)
    assert.equal(h.log.filter(([method]) => method === 'release').length, 1, code)
    assert.equal(h.scripted.attempts.length, 1, code)
  }
})

test('路由：按停止——换下一把之前 signal 已中止：抛 ABORTED，B 的 attempt 没被调；停住时中止：交出内层的 usage 与 finish{aborted}（同一个对象）', async () => {
  const h = memoryRoute({ keys: 2, current: 0, autoSwitch: true })
  const controller = new AbortController()
  // A 回额度用尽的那一刻（内层调 observe 时）中止：路由在换 B 之前看 signal
  /** @type {KimiInner} */
  const aborting = {
    attempt: (apiKey, observe) => h.scripted.attempt(apiKey, (seen) => { observe(seen); if (apiKey === h.keys[0]) controller.abort('用户按了停止') }),
    listModels: (provider) => h.scripted.listModels(provider),
    resolveModel: (provider, model, signal) => h.scripted.resolveModel(provider, model, signal),
  }
  const stopping = createKimiAdapter({ pool: h.pool, inner: async () => readyState(aborting), now: () => NOW })
  h.answer(h.keys[0], { failure: 'q429-5h' })
  h.answer(h.keys[1], { text: 'never' })
  const out = await collect(stopping.stream(request('stop', { signal: controller.signal })))
  assert.equal(codeOf(out.thrown), 'ABORTED')
  assert.deepEqual(h.scripted.attempts.map((entry) => entry.apiKey), [h.keys[0]])
  assert.deepEqual(out.chunks, [])
  assert.equal(h.log.filter(([method]) => method === 'release').length, 1)
  // 停住时中止
  const s = memoryRoute({ keys: 2, current: 0, autoSwitch: true })
  s.answer(s.keys[0], { stall: true })
  const stall = new AbortController()
  const pending = collect(s.adapter.stream(request('stall', { signal: stall.signal })))
  await waitUntil(() => s.scripted.requests.length === 1, '请求发出')
  stall.abort('用户按了停止')
  const stopped = await pending
  assert.equal(stopped.thrown, null)
  assert.deepEqual(stopped.chunks.map((chunk) => [chunk.type, chunk.reason?.kind ?? null]), [['usage', null], ['finish', 'aborted']])
  assert.equal(stopped.chunks[1], s.scripted.attempts[0]?.yielded[1])
  assert.deepEqual(failureCalls(s.log), [])
  // 请求还没开始就已中止：不选号
  const early = new AbortController()
  early.abort()
  assert.equal(codeOf((await collect(s.adapter.stream(request('early', { signal: early.signal })))).thrown), 'ABORTED')
  assert.equal(s.log.filter(([method]) => method === 'acquire').length, 1)
})

test('路由：取不到 key——attempt 一次也不调；号池收到 MISSING_CREDENTIAL；抛的错误有自有的 code 与 failure，里面既没有 key 也没有引用名', async () => {
  const h = memoryRoute({ keys: 2, current: 0, autoSwitch: true })
  h.memory.setKey(h.ids[0], null)
  const out = await collect(h.adapter.stream(request('missing')))
  assert.equal(h.scripted.attempts.length, 0)
  assert.deepEqual(failureCalls(h.log), [['failBeforeOutput', { code: 'MISSING_CREDENTIAL', message: 'Kimi：取不到当前 key' }]])
  const error = /** @type {Error} */ (out.thrown)
  assert.equal(Object.getOwnPropertyDescriptor(error, 'code')?.value, 'MISSING_CREDENTIAL')
  assert.equal(Object.getOwnPropertyDescriptor(error, 'code')?.writable, false)
  assert.deepEqual(Object.getOwnPropertyDescriptor(error, 'failure')?.value, { message: 'forge-kimi：取不到当前 key（它可能刚被删掉）', code: 'MISSING_CREDENTIAL' })
  const text = error.message + JSON.stringify(Object.getOwnPropertyDescriptor(error, 'failure')?.value)
  assert.ok(!/sk-kimi/.test(text) && !/KIMI_CODING_API_KEY/.test(text))
  assert.equal(h.log.filter(([method]) => method === 'release').length, 1)
  // 真的号池：凭据库里没有这把的值，同样
  const t2 = memoryRoute({ keys: 1, current: 0, autoSwitch: true })
  t2.memory.setKey(t2.ids[0], '')
  assert.equal(codeOf((await collect(t2.adapter.stream(request('empty')))).thrown), 'MISSING_CREDENTIAL')
})

test('路由：DSH 的凭据服务一时读不到（resolve 抛了）——这一次照实失败、说是凭据服务，不记冷却、不标这把 key；服务回来以后下一次请求照常用 A（真的号池）', async (t) => {
  let broken = 1
  const h = await realPool(t, { keys: 2, current: 0, autoSwitch: true, onResolve: () => { if (broken > 0) { broken -= 1; throw new Error('凭据库读 KIMI_CODING_API_KEY 失败') } } })
  const scripted = new ScriptedKimiInner({ answers: (apiKey) => (apiKey === h.keys[0] ? { text: 'from A' } : undefined) })
  const adapter = createKimiAdapter({ pool: h.auto, inner: async () => readyState(scripted), now: () => NOW })
  const first = await collect(adapter.stream(request('service-down')))
  assert.equal(codeOf(first.thrown), 'MISSING_CREDENTIAL')
  const said = String(/** @type {Error} */ (first.thrown).message)
  assert.match(said, /凭据服务/)
  assert.ok(!/删掉|KIMI_CODING_API_KEY|sk-kimi/.test(said), said)
  assert.equal(scripted.attempts.length, 0)
  assert.deepEqual(h.selector.cooldowns(), [], '不记冷却')
  const second = await collect(adapter.stream(request('service-back')))
  assert.equal(second.thrown, null)
  assert.equal(textOf(second.chunks), 'from A')
  assert.deepEqual(scripted.attempts.map((entry) => entry.apiKey), [h.keys[0]])
  assert.equal(h.current(), h.ids[0])
})

test('路由：块是纯数据——每块 JSON 来回一趟与原来相等；外层没给任何块加属性', async () => {
  const h = memoryRoute({ keys: 1, current: 0 })
  h.answer(h.keys[0], { text: 'plain data' })
  /** @type {Array<string[]>} */
  const keysBefore = []
  const out = await collect(h.adapter.stream(request('plain')))
  for (const chunk of h.scripted.attempts[0]?.yielded ?? []) keysBefore.push(Object.getOwnPropertyNames(chunk))
  assert.ok(out.chunks.length >= 5)
  for (const [index, chunk] of out.chunks.entries()) {
    assert.deepEqual(JSON.parse(JSON.stringify(chunk)), chunk)
    assert.deepEqual(Object.getOwnPropertyNames(chunk), keysBefore[index])
    assert.equal(Object.getOwnPropertySymbols(chunk).length, 0)
  }
})

test('路由：回放（R1）——options 原样交给内层（同一个对象），外层不碰 replayState', async () => {
  const h = memoryRoute({ keys: 1, current: 0 })
  h.answer(h.keys[0], { text: 'replayed' })
  const replayState = { response: { kind: 'pi-ai', version: 2, api: 'openai-completions', provider: KIMI_ROUTE, model: MODEL, stopReason: 'stop' }, blocks: [{ type: 'thinking', thinking: 'earlier', signature: null }] }
  const options = request('replay', { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'before' }], source: { replayState } }, { role: 'user', content: [{ type: 'text', text: 'tag:replay' }] }] })
  const before = structuredClone(options)
  await collect(h.adapter.stream(options))
  assert.equal(h.scripted.attempts[0]?.options, options)
  assert.deepEqual(options, before)
})

/** 号池选号时抛的错误（同 core/selection 与 host/key-pool 拼的那样）。 @param {string} code @param {Record<string, unknown>} [details] */
const selectionError = (code, details = {}) => new ServiceError(/** @type {any} */ (code), '号池说：' + code, details)

test('路由：选号失败的映射——没有当前 key、额度冷却（关着 / 开着 120 秒内 / 开着更久）、当前 key 额度用完而下一把被拒或取不到、新鲜读数显示用尽、被拒、取不到、认不出、MODEL_NO_ALLOWED_ACCOUNT、UNKNOWN_MODEL', async () => {
  const A = 'aaaaaaaaaaaa'
  const B = 'bbbbbbbbbbbb'
  const cases = [
    ['没有当前 key', selectionError('POOL_EXHAUSTED', { rotation: 'none', reason: 'NO_CURRENT_ACCOUNT', excluded: [], cooling: [] }), 'MISSING_CREDENTIAL', undefined, /还没有设为当前的 key.*设为当前/],
    ['额度冷却、关着', selectionError('POOL_EXHAUSTED', { rotation: 'none', excluded: [{ accountId: A, reason: 'COOLDOWN' }], cooling: [{ accountId: A, reason: 'QUOTA_EXCEEDED' }, { accountId: B, reason: 'AUTH' }], earliestRecoveryMs: NOW + 30_000 }), 'ACCOUNT_QUOTA', undefined, /最早 30 秒后恢复.*「主动换号」关着.*「订阅与余额」的 Kimi 页换当前 key，或打开「主动换号」/],
    ['额度冷却、开着、120 秒内', selectionError('POOL_EXHAUSTED', { excluded: [{ accountId: A, reason: 'COOLDOWN' }, { accountId: B, reason: 'COOLDOWN' }], cooling: [{ accountId: A, reason: 'QUOTA_EXCEEDED' }, { accountId: B, reason: 'QUOTA_EXCEEDED' }], earliestRecoveryMs: NOW + 90_000 }), 'RATE_LIMIT', 90_000, /最早 90 秒后恢复/],
    ['额度冷却、开着、更久', selectionError('POOL_EXHAUSTED', { excluded: [{ accountId: A, reason: 'COOLDOWN' }], cooling: [{ accountId: A, reason: 'QUOTA_EXCEEDED' }], earliestRecoveryMs: NOW + 300_000 }), 'ACCOUNT_QUOTA', undefined, /最早 300 秒后恢复/],
    // 开着、当前 key 只因额度不能用、排在下一把的 B 被拒或取不到（号池不跳过 B，reason NEXT_KEY_BLOCKED）：照 B 的原因说，不说「额度都用完了」
    ['开着、当前 key 额度用完、下一把被拒', selectionError('POOL_EXHAUSTED', { reason: 'NEXT_KEY_BLOCKED', excluded: [{ accountId: B, reason: 'COOLDOWN' }], cooling: [{ accountId: A, reason: 'QUOTA_EXCEEDED' }, { accountId: B, reason: 'AUTH' }], earliestRecoveryMs: NOW + 3_600_000 }), 'AUTH', undefined, /当前 key 额度用完.*下一把 key 被拒（HTTP 401），60 分钟内不再用它.*换掉那把 key/],
    ['开着、当前 key 额度用完、下一把取不到', selectionError('POOL_EXHAUSTED', { reason: 'NEXT_KEY_BLOCKED', excluded: [{ accountId: B, reason: 'COOLDOWN' }], cooling: [{ accountId: A, reason: 'QUOTA_EXCEEDED' }, { accountId: B, reason: 'MISSING_CREDENTIAL' }], earliestRecoveryMs: NOW + 3_600_000 }), 'MISSING_CREDENTIAL', undefined, /当前 key 额度用完.*下一把 key 取不到.*重新填那把 key/],
    ['新鲜读数显示用尽、关着', selectionError('POOL_EXHAUSTED', { rotation: 'none', excluded: [{ accountId: A, reason: 'QUOTA_EXHAUSTED:5h' }], cooling: [] }), 'ACCOUNT_QUOTA', undefined, /额度用完了/],
    ['新鲜读数显示用尽、开着', selectionError('POOL_EXHAUSTED', { excluded: [{ accountId: A, reason: 'QUOTA_EXHAUSTED:5h' }], cooling: [] }), 'ACCOUNT_QUOTA', undefined, /额度都用完了/],
    ['被拒、关着', selectionError('POOL_EXHAUSTED', { rotation: 'none', excluded: [{ accountId: A, reason: 'COOLDOWN' }], cooling: [{ accountId: A, reason: 'AUTH' }], earliestRecoveryMs: NOW + 3_600_000 }), 'AUTH', undefined, /被拒（HTTP 401），60 分钟内不再用它.*换掉这把 key/],
    ['被拒、开着（当前 key 因被拒在冷却时号池只按当前 key 选）', selectionError('POOL_EXHAUSTED', { rotation: 'none', excluded: [{ accountId: A, reason: 'COOLDOWN' }], cooling: [{ accountId: A, reason: 'INVALID_CREDENTIAL' }], earliestRecoveryMs: NOW + 3_600_000 }), 'AUTH', undefined, /被拒/],
    ['被拒、没有 rotation', selectionError('POOL_EXHAUSTED', { excluded: [{ accountId: A, reason: 'COOLDOWN' }], cooling: [{ accountId: A, reason: 'AUTH' }] }), 'AUTH', undefined, /被拒/],
    ['取不到', selectionError('POOL_EXHAUSTED', { rotation: 'none', excluded: [{ accountId: A, reason: 'COOLDOWN' }], cooling: [{ accountId: A, reason: 'MISSING_CREDENTIAL' }], earliestRecoveryMs: NOW + 3_600_000 }), 'MISSING_CREDENTIAL', undefined, /取不到当前 key.*重新填这把 key/],
    ['认不出', selectionError('POOL_EXHAUSTED', { excluded: [{ accountId: A, reason: 'DISABLED' }, { accountId: B, reason: 'WEIRD' }], cooling: [] }), 'UNKNOWN', undefined, /没有可用的 key（号池说：POOL_EXHAUSTED）/],
    ['MODEL_NO_ALLOWED_ACCOUNT', selectionError('MODEL_NO_ALLOWED_ACCOUNT', {}), 'MISSING_CREDENTIAL', undefined, /号池说：MODEL_NO_ALLOWED_ACCOUNT/],
    ['UNKNOWN_MODEL', selectionError('UNKNOWN_MODEL', {}), 'UNKNOWN_MODEL', undefined, /号池说：UNKNOWN_MODEL/],
    ['号池出错', new Error('服务没就绪'), 'UNKNOWN', undefined, /号池选号时出错（服务没就绪）/],
  ]
  for (const [name, error, code, wait, words] of /** @type {Array<[string, Error, string, number | undefined, RegExp]>} */ (cases)) {
    let attempted = 0
    /** @type {KeyPool} */
    const pool = {
      accounts: async () => [], usableModels: async () => [], acquire: async () => { throw error },
      resolveKey: async () => { attempted += 1; return 'x' },
      failBeforeOutput: async () => ({ action: 'throw', code: 'x' }), failAfterOutput: async () => {}, commit: async () => {}, release: async () => {}, reportAuthLost: async () => {},
    }
    const adapter = createKimiAdapter({ pool, inner: async () => readyState(new ScriptedKimiInner({ answers: () => undefined })), now: () => NOW })
    const out = await collect(adapter.stream(request(name)))
    assert.ok(out.thrown instanceof KimiRouteError, name)
    assert.equal(codeOf(out.thrown), code, name)
    const failure = Object.getOwnPropertyDescriptor(out.thrown, 'failure')?.value
    assert.equal(failure?.providerRetryAfterMs, wait, name)
    assert.match(String(failure?.message), words, name)
    assert.equal(attempted, 0, name)
  }
})

test('路由：目录与名字——providerInfo 的名字是 forge-kimi；重试策略就是 providers/retry-policy.js 的；listModels 是目录 ∩ usableModels、只收文字，号池没有可用的模型时是 []', async () => {
  const h = memoryRoute({ keys: 2, current: 0 })
  assert.deepEqual(h.adapter.providerInfo(KIMI_ROUTE), { id: KIMI_ROUTE, name: 'forge-kimi' })
  assert.equal(h.adapter.providerRetryPolicy(KIMI_ROUTE), RETRY_POLICY)
  assert.equal(h.adapter.imageRequestPricing(KIMI_ROUTE, MODEL), undefined)
  assert.deepEqual(h.adapter.imageRequestTarget(KIMI_ROUTE, MODEL, { width: 10, height: 20, bytes: 30 }), { width: 10, height: 20, maxImageBytes: 30, imageTargetBytes: 30 })
  const listed = await h.adapter.listModels(KIMI_ROUTE)
  assert.equal(listed.length, 6)
  for (const model of listed) {
    assert.equal(model.provider, KIMI_ROUTE)
    assert.deepEqual(model.inputModalities, ['text'])
  }
  assert.deepEqual(h.log.filter(([method]) => method === 'usableModels').map(([, models]) => models), [listed.map((model) => model.id)])
  // 号池只放行其中两个
  /** @type {KeyPool} */
  const narrow = { ...h.pool, usableModels: async (models) => models.filter((id) => id === 'k3' || id === MODEL) }
  const some = createKimiAdapter({ pool: narrow, inner: async () => readyState(h.scripted), now: () => NOW })
  assert.deepEqual((await some.listModels(KIMI_ROUTE)).map((model) => model.id).sort(), ['k3', MODEL].sort())
  // 没有启用的 key：空
  h.memory.removeKey(h.ids[0])
  h.memory.removeKey(h.ids[1])
  assert.deepEqual(await h.adapter.listModels(KIMI_ROUTE), [])
  // resolveModel 交给内层
  assert.deepEqual(await some.resolveModel(KIMI_ROUTE, MODEL), await h.scripted.resolveModel(KIMI_ROUTE, MODEL))
  const prepared = await some.prepareCall(KIMI_ROUTE, MODEL)
  assert.equal(prepared.model.id, MODEL)
  assert.equal(typeof prepared.stream, 'function')
})

test('路由：内层不可用——listModels 回 []，stream 与 resolveModel 抛 NO_ADAPTER、消息带原因，号池碰都不碰；卸载之后同样（能用的内层也是）', async () => {
  const h = memoryRoute({ keys: 2, current: 0 })
  const reason = '载不到 DSH 的 pi 包（ERR_MODULE_NOT_FOUND Cannot find package）'
  const broken = createKimiAdapter({ pool: h.pool, inner: async () => ({ ok: false, reason }), now: () => NOW })
  assert.deepEqual(await broken.listModels(KIMI_ROUTE), [])
  const out = await collect(broken.stream(request('broken')))
  assert.equal(codeOf(out.thrown), 'NO_ADAPTER')
  assert.equal(String(/** @type {Error} */ (out.thrown).message), 'forge-kimi 不可用：' + reason)
  await assert.rejects(broken.resolveModel(KIMI_ROUTE, MODEL), (/** @type {any} */ error) => error.code === 'NO_ADAPTER' && error.message.includes(reason))
  assert.equal(h.log.length, 0, '号池碰都不碰')
  // 载入本身出错（promise 被拒）也是不可用，不抛别的
  const rejected = createKimiAdapter({ pool: h.pool, inner: () => Promise.reject(new Error('坏了')), now: () => NOW })
  assert.deepEqual(await rejected.listModels(KIMI_ROUTE), [])
  assert.equal(codeOf((await collect(rejected.stream(request('rejected')))).thrown), 'NO_ADAPTER')
  // 卸载之后
  h.answer(h.keys[0], { text: 'before dispose' })
  assert.equal(textOf((await collect(h.adapter.stream(request('alive')))).chunks), 'before dispose')
  h.adapter.dispose()
  assert.deepEqual(await h.adapter.listModels(KIMI_ROUTE), [])
  const gone = await collect(h.adapter.stream(request('gone')))
  assert.equal(codeOf(gone.thrown), 'NO_ADAPTER')
  await assert.rejects(h.adapter.resolveModel(KIMI_ROUTE, MODEL), { code: 'NO_ADAPTER' })
  assert.equal(h.log.filter(([method]) => method === 'acquire').length, 1)
})

test('路由：号池的调用失败——决定怎样走的（出内容前额度用尽交给号池、commit）抛 UNKNOWN 写明哪一步；只记一笔的（放掉选号）写一行日志，不顶替结果', async () => {
  const h = memoryRoute({ keys: 2, current: 0, autoSwitch: true })
  h.answer(h.keys[0], { failure: 'q429-5h' })
  h.pool.failBeforeOutput = async () => { throw new Error('没有这个绑定：m-1') }
  const out = await collect(h.adapter.stream(request('pool-broken')))
  assert.equal(codeOf(out.thrown), 'UNKNOWN')
  assert.match(String(/** @type {Error} */ (out.thrown).message), /forge-kimi：号池记额度用尽时出错（没有这个绑定：m-1）/)
  const c = memoryRoute({ keys: 1, current: 0 })
  c.answer(c.keys[0], { text: 'x' })
  c.pool.commit = async () => { throw new Error('服务没就绪') }
  c.pool.release = async () => { throw new Error('放不掉') }
  const committed = await collect(c.adapter.stream(request('commit-broken')))
  assert.equal(codeOf(committed.thrown), 'UNKNOWN')
  assert.match(String(/** @type {Error} */ (committed.thrown).message), /号池记开始出内容时出错（服务没就绪）/)
  assert.deepEqual(committed.chunks, [])
  assert.ok(c.warnings.some((line) => line.includes('号池放掉选号时出错（放不掉）')))
})

test('kimiStatus 与 kimiCatalog（插件入口给 describe() 与 models() 里 Kimi 一栏的）：载入中、不可用写原因、可用时告警与拒绝计数合成一句、都没有是 null；目录不可用写「forge-kimi 不可用：…」', async () => {
  const scripted = new ScriptedKimiInner({ answers: () => undefined })
  assert.equal(kimiStatus(null), 'forge-kimi 载入中')
  assert.equal(kimiStatus({ ok: false, reason: '载不到 DSH 的 pi 包（ERR_MODULE_NOT_FOUND）' }), 'forge-kimi 不可用：载不到 DSH 的 pi 包（ERR_MODULE_NOT_FOUND）')
  assert.equal(kimiStatus(readyState(scripted)), null)
  assert.equal(kimiStatus(readyState(scripted, { refused: { NOT_IN_OWN_STEP: 0 } })), null)
  const warned = kimiStatus(readyState(scripted, { refused: { NOT_IN_OWN_STEP: 2, DUPLICATE_FETCH: 1 } }, ['DSH 的 pi 包是 0.2.4，forge-kimi 只在 0.2.3-alpha.2 上验过']))
  assert.equal(warned, 'DSH 的 pi 包是 0.2.4，forge-kimi 只在 0.2.3-alpha.2 上验过；forge-kimi 的内层拒绝过请求：NOT_IN_OWN_STEP 2 次、DUPLICATE_FETCH 1 次（本插件的缺陷，请报告）')
  const catalog = await kimiCatalog(readyState(scripted))
  assert.ok('models' in catalog)
  assert.deepEqual(catalog.models.map((model) => model.id).sort(), (await scripted.listModels(KIMI_ROUTE)).map((model) => model.id).sort())
  assert.ok(catalog.models.every((model) => typeof model.label === 'string' && model.label !== ''))
  assert.deepEqual(await kimiCatalog({ ok: false, reason: '载入自查不过：S1' }), { error: 'forge-kimi 不可用：载入自查不过：S1' })
})

test('kimiRouteStatus（插件入口给盘点里 kimi 一家的 routeStatus，面板在 Kimi 页写「forge-kimi 不可用：<原因>」）：载入中、不可用带原因、可用；自查告警与拒绝计数不算不可用', () => {
  const scripted = new ScriptedKimiInner({ answers: () => undefined })
  assert.deepEqual(kimiRouteStatus(null), { route: 'forge-kimi', state: 'loading' })
  assert.deepEqual(kimiRouteStatus({ ok: false, reason: '载不到 DSH 的 pi 包（ERR_MODULE_NOT_FOUND）' }), { route: 'forge-kimi', state: 'unavailable', reason: '载不到 DSH 的 pi 包（ERR_MODULE_NOT_FOUND）' })
  assert.deepEqual(kimiRouteStatus(readyState(scripted)), { route: 'forge-kimi', state: 'available' })
  assert.deepEqual(kimiRouteStatus(readyState(scripted, { refused: { KEY_MISMATCH: 1 } }, ['版本告警'])), { route: 'forge-kimi', state: 'available' })
})

/**
 * 等 ms 毫秒；signal 中止就以 AbortError 拒（同 fetch 被中止时）。
 * @param {number} ms @param {AbortSignal | null | undefined} signal @returns {Promise<void>}
 */
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new DOMException('This operation was aborted', 'AbortError')) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve() }, ms)
    if (signal?.aborted === true) abort()
    else signal?.addEventListener('abort', abort, { once: true })
  })
}

test('路由：换号空隙（kb-switch 的单测版；真的号池包 AutoSwitch，内层是 DshPiInner 接假的 DSH 模块，开着）——A 撞额度、在 A 已关 B 未建的那一刻起新请求、翻当前 key、从别人家的帧里中止与 return()、起 20 个 listModels，另 10 个按时刻扫中止：每个标签的第 k 个上游请求带的是那次 stream() 第 k 次尝试的 key，没有多出尝试数，观察都是自己的，拒绝 0、上下文全关', async (t) => {
  const random = seeded(20261206)
  /** @param {readonly string[]} list */
  const pick = (list) => /** @type {string} */ (list[Math.floor(random() * list.length)])
  /** @type {(ref: string) => void} */
  let onResolve = () => {}
  const h = await realPool(t, { keys: 2, current: 0, autoSwitch: true, onResolve: (ref) => onResolve(ref) })
  const [keyA] = h.keys
  /** 每个标签一个序号；retry-after 由它与这个标签的第几个上游请求定，独一无二。 @type {Map<string, number>} */
  const tagIndex = new Map()
  /** @param {string} tag @param {number} n */
  const uniq = (tag, n) => String(1000 + (tagIndex.get(tag) ?? 0) * 10 + n)
  /** 罐头 fetch 收到的请求，按到达的先后；frame 是它被调那一刻的环境（别的请求从这里「从别人家的帧里」发起）。 @type {Array<{ tag: string, n: number, key: string, frame: (fn: () => any) => any }>} */
  const canned = []
  /** @type {Map<string, number>} */
  const perTag = new Map()
  /** @type {Map<string, AbortController>} */
  const controllers = new Map()
  /** 扫时刻的中止：标签 → 罐头 fetch 收到它的 A 请求之后多久中止。 @type {Map<string, number | string>} */
  const sweep = new Map()
  /** @param {any} _url @param {RequestInit | undefined} init */
  const upstream = async (_url, init) => {
    const key = (new Headers(init?.headers).get('Authorization') ?? '').replace(/^Bearer /, '')
    const tag = lastUserText(init).replace(/^tag:/, '')
    const n = (perTag.get(tag) ?? 0) + 1
    perTag.set(tag, n)
    canned.push({ tag, n, key, frame: AsyncLocalStorage.snapshot() })
    const signal = init?.signal
    if (key === keyA) {
      const offset = sweep.get(tag)
      if (offset !== undefined) {
        const fire = () => controllers.get(tag)?.abort('换号空隙：扫时刻的中止')
        if (offset === 'sync') fire()
        else if (offset === 'microtask') queueMicrotask(fire)
        else if (offset === 'immediate') setImmediate(fire)
        else setTimeout(fire, Number(offset))
      }
      await pause(Math.floor(random() * 10), signal)
      return upstreamResponse(jsonSpec(429, QUOTA_BODY, uniq(tag, n)), signal)
    }
    await pause(5 + Math.floor(random() * 35), signal)
    return upstreamResponse(textSpec('answer ' + tag, { retryAfter: uniq(tag, n) }), signal)
  }
  const fake = createFakeDshPi()
  /** @type {string[]} */
  const warnings = []
  const dshInner = new DshPiInner({
    ...fake.parts, pool: 'kimi/key', route: KIMI_ROUTE, fetch: () => upstream, baseUrl: 'http://127.0.0.1:9/coding/v1',
    logger: { warn: (...args) => { warnings.push(args.map(String).join(' ')) } },
  })
  /** 每次尝试：属于哪个标签（stream 时定）、用的哪把 key、observe 收到的。 @type {Map<string, Array<{ key: string, observed: Observed[] }>>} */
  const attempts = new Map()
  /** @type {KimiInner} */
  const recording = {
    attempt: (apiKey, observe) => {
      /** @type {{ key: string, observed: Observed[] }} */
      const record = { key: apiKey, observed: [] }
      const real = dshInner.attempt(apiKey, (seen) => { record.observed.push(seen); observe(seen) })
      return {
        stream: (options) => {
          const tag = tagOf(options)
          attempts.set(tag, [...(attempts.get(tag) ?? []), record])
          return real.stream(options)
        },
      }
    },
    listModels: (provider) => dshInner.listModels(provider),
    resolveModel: (provider, model, signal) => dshInner.resolveModel(provider, model, signal),
  }
  const adapter = createKimiAdapter({ pool: h.auto, inner: async () => ({ ...readyState(recording), stats: () => dshInner.stats() }), now: () => NOW })

  /** 一个别人家的帧（罐头 fetch 收到某个请求那一刻的环境）；还没有就是 null。 */
  const foreign = () => (canned.length === 0 ? null : /** @type {{ frame: (fn: () => any) => any }} */ (canned[Math.floor(random() * canned.length)]).frame)
  const MODES = Object.freeze(['direct', 'frame', 'timer', 'immediate', 'microtask'])
  /**
   * 照一种方式调 fn：直接调、在别人家的帧里同步调、在那个帧里排的定时器 / setImmediate / 微任务里调。fn 同步抛的变成被拒。
   * @param {string} mode @param {() => any} fn @returns {Promise<any>}
   */
  const callIn = (mode, fn) => {
    const call = async () => fn()
    const frame = foreign()
    /** @param {() => Promise<any>} go */
    const inFrame = (go) => (frame === null ? go() : frame(go))
    if (mode === 'direct') return call()
    if (mode === 'frame') return inFrame(call)
    if (mode === 'timer') return inFrame(() => new Promise((resolve) => { setTimeout(() => resolve(call()), 0) }))
    if (mode === 'immediate') return inFrame(() => new Promise((resolve) => { setImmediate(() => resolve(call())) }))
    return inFrame(() => new Promise((resolve) => { queueMicrotask(() => resolve(call())) }))
  }
  /** @type {Map<string, { chunks: InnerChunk[], thrown: unknown }>} */
  const results = new Map()
  /** @type {Map<string, AsyncGenerator<InnerChunk, void, undefined>>} */
  const iterators = new Map()
  /** 一个请求：每一次 next() 照 modes 轮着换方式调。 @param {string} tag @param {string[]} modes */
  const drive = async (tag, modes) => {
    tagIndex.set(tag, tagIndex.size + 1)
    const controller = new AbortController()
    controllers.set(tag, controller)
    const iterator = adapter.stream(request(tag, { signal: controller.signal }))
    iterators.set(tag, iterator)
    /** @type {InnerChunk[]} */
    const chunks = []
    /** @type {unknown} */
    let thrown = null
    try {
      for (let step = 0; ; step += 1) {
        const result = await callIn(/** @type {string} */ (modes[step % modes.length]), () => iterator.next())
        if (result.done === true) break
        chunks.push(result.value)
      }
    } catch (error) {
      thrown = error
    }
    results.set(tag, { chunks, thrown })
  }

  // 第一次去凭据库取 B 的值：就是「A 的上下文已关、B 的还没建」的那一刻
  let gapOpened = false
  /** @type {Promise<unknown>[]} */
  const gapLaunched = []
  /** @type {Array<number | string>} */
  const catalog = []
  onResolve = (ref) => {
    if (ref !== h.refs[1] || gapOpened) return
    gapOpened = true
    for (let i = 0; i < 8; i += 1) gapLaunched.push(drive('G' + i, [pick(MODES), pick(MODES)]))
    void h.setCurrent(0)
    setTimeout(() => { void h.setCurrent(1) }, 3)
    for (let i = 0; i < 8; i += 1) {
      setImmediate(() => {
        const go = () => { gapLaunched.push(drive('H' + i, [pick(MODES)])) }
        const frame = foreign()
        if (frame === null) go()
        else frame(go)
      })
    }
    for (const tag of ['W2', 'W5', 'W9']) void callIn(pick(MODES), () => controllers.get(tag)?.abort('换号空隙：从别人家的帧里中止'))
    for (const tag of ['W3', 'W7']) void callIn(pick(MODES), () => iterators.get(tag)?.return(undefined)).catch(() => {})
    for (let i = 0; i < 20; i += 1) {
      gapLaunched.push(callIn(pick(MODES), () => adapter.listModels(KIMI_ROUTE)).then((models) => { catalog.push(models.length) }, (error) => { catalog.push('error:' + String(codeOf(error))) }))
    }
  }

  const OFFSETS = Object.freeze(['sync', 'microtask', 'immediate', 1, 2, 3, 5, 8, 12, 20])
  /** @type {Promise<void>[]} */
  const wave = []
  for (let i = 0; i < 16; i += 1) wave.push(drive('W' + i, [pick(MODES), pick(MODES)]))
  OFFSETS.forEach((offset, i) => {
    sweep.set('S' + i, offset)
    wave.push(drive('S' + i, [pick(MODES)]))
  })
  await Promise.all(wave)
  await waitUntil(() => gapLaunched.length >= 36, '空隙里起的 16 个请求与 20 个 listModels')
  await Promise.all(gapLaunched)
  await sleep(30)

  assert.ok(gapOpened, '空隙开过')
  assert.equal(results.size, 42)
  /** @type {unknown[]} */
  const problems = []
  for (const record of canned) {
    const attempt = attempts.get(record.tag)?.[record.n - 1]
    if (attempt === undefined) problems.push({ kind: '上游请求没有对应的尝试', tag: record.tag, n: record.n })
    else if (attempt.key !== record.key) problems.push({ kind: '上游请求带的不是这次尝试的 key', tag: record.tag, n: record.n })
  }
  for (const [tag, list] of attempts) {
    const sent = canned.filter((record) => record.tag === tag).length
    if (sent > list.length) problems.push({ kind: '上游请求多于尝试', tag, sent, attempts: list.length })
    list.forEach((attempt, k) => {
      if (attempt.observed.length > 1 || attempt.observed.some((seen) => seen.retryAfter !== uniq(tag, k + 1))) problems.push({ kind: '观察不是自己的', tag, k, observed: attempt.observed })
    })
  }
  assert.deepEqual(problems, [])
  assert.equal(catalog.length, 20)
  assert.ok(catalog.every((count) => count === 6), JSON.stringify(catalog))
  const stats = dshInner.stats()
  assert.deepEqual(stats.refused, {}, warnings.join('\n'))
  assert.equal(stats.openStreamContexts, 0)
  assert.equal(stats.constructions, 1)
  assert.equal(h.selector.stats().bindings, 0, '每一个请求都放掉了选号')
  // 不是空验：确实有请求在 A 上撞了额度、在 B 上完成，扫时刻的中止里有在 A 上就结束的，也有发过 B 才结束的
  const switched = [...attempts.values()].filter((list) => list.length === 2 && list[0]?.key === keyA && list[1]?.key !== keyA)
  assert.ok(switched.length >= 10, '换过 key 的请求 ' + switched.length + ' 个')
  const completed = [...results.entries()].filter(([, out]) => out.thrown === null && /^answer /.test(textOf(out.chunks)))
  assert.ok(completed.length >= 20, '在 B 上完成的 ' + completed.length + ' 个')
  for (const [tag, out] of completed) assert.equal(textOf(out.chunks), 'answer ' + tag)
  assert.ok(canned.length > results.size, '上游请求 ' + canned.length + ' 个')
})
