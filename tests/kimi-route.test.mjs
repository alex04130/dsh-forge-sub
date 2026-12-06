// @ts-check
// forge-kimi 的发送一侧（kimi-key-route-plan 第 5 节）：端口 KimiInner 的契约对假内层 ScriptedKimiInner 跑；失败夹具本身干净；
// 失败的认法（providers/kimi/failures.js）对夹具里的 13 段与几种写法。
// 没有一样东西连 Kimi：内层是假的，key 都是编的（sk-kimi-FAKE-…），这个文件里 globalThis.fetch 一调就抛。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { run as runInnerContract } from './contracts/kimi-inner.contract.js'
import { ScriptedKimiInner } from './fakes/scripted-kimi-inner.js'
import DSH_FAILURES from './fixtures/kimi/dsh-failures.json' with { type: 'json' }
import { classifyKimiFailure, parseRetryAfter, toKeyFailure } from '../providers/kimi/failures.js'
import { keyFailureKind } from '../host/key-pool.js'

/** @import { KimiStep, KimiInnerHarness } from './contracts/kimi-inner.contract.js' */
/** @import { InnerChunk, Observed } from '../types/kimi-route.js' */

globalThis.fetch = () => { throw new Error('测试里不许真的联网') }

/** @param {string} label */
const keyOf = (label) => 'sk-kimi-FAKE-route-' + label + '-0000000000'

/** 假内层的 harness：answer 给每把 key 排队，seen 就是假内层记下的请求。 @returns {KimiInnerHarness & { fake: ScriptedKimiInner }} */
function fakeHarness() {
  /** @type {Map<string, KimiStep[]>} */
  const queues = new Map()
  const fake = new ScriptedKimiInner({ answers: (apiKey) => queues.get(apiKey)?.shift() })
  return {
    fake,
    inner: fake,
    answer: (apiKey, step) => { queues.set(apiKey, [...(queues.get(apiKey) ?? []), step]) },
    seen: () => fake.requests.map((entry) => ({ authorization: 'Bearer ' + entry.apiKey })),
  }
}

runInnerContract({ test, assert }, 'ScriptedKimiInner', async () => fakeHarness())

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

test('失败夹具：11 种出内容前、2 种出内容后；每段有上游回的、旁观 fetch 看到的、DSH 交来的块与探针的归类；出内容前的两块是 usage 全 0 加 finish{error}', () => {
  assert.equal(Object.keys(DSH_FAILURES.beforeOutput).length, 11)
  assert.equal(Object.keys(DSH_FAILURES.afterOutput).length, 2)
  for (const [name, sample] of [...Object.entries(DSH_FAILURES.beforeOutput), ...Object.entries(DSH_FAILURES.afterOutput)]) {
    assert.equal(sample.upstream.status, sample.observed.status, name)
    assert.equal(sample.upstream.retryAfter, sample.observed.retryAfter, name)
    assert.ok((sample.upstream.body === null) !== (sample.upstream.events === null), name + '：正文与 SSE 事件恰好有一样')
    const last = /** @type {InnerChunk} */ (sample.chunks.at(-1))
    assert.equal(last.type, 'finish', name)
    assert.equal(last.reason?.kind, 'error', name)
    assert.deepEqual(Object.keys(last.reason?.failure ?? {}).sort(), ['code', 'message'], name)
    assert.ok(['quota', 'key-rejected', 'other'].includes(sample.probeVerdict), name)
  }
  for (const [name, sample] of Object.entries(DSH_FAILURES.beforeOutput)) {
    assert.deepEqual(sample.chunks[0], { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }, name)
    assert.equal(sample.chunks.length, 2, name)
  }
})

test('夹具干净：tests/fixtures/kimi/ 里没有 /tmp/、/home/，也没有不是 sk-kimi-FAKE- 开头的 key 样子的字符串', async () => {
  const dir = new URL('./fixtures/kimi/', import.meta.url)
  const names = await readdir(dir)
  assert.ok(names.includes('dsh-failures.json') && names.includes('dsh-models.json'))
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

test('认法：夹具里 13 段原文全部照 d-failure-surface 归类——出内容前 7 段额度用尽、1 段 key 被拒、3 段别的；出内容后流里的额度用尽认作额度用尽、断连接认作别的', () => {
  /** @type {Record<string, number>} */
  const counts = {}
  for (const [name, sample] of Object.entries(DSH_FAILURES.beforeOutput)) {
    const verdict = classifySample(sample)
    assert.deepEqual(verdict, EXPECTED_VERDICTS.beforeOutput[/** @type {keyof typeof EXPECTED_VERDICTS.beforeOutput} */ (name)], name)
    assert.equal(verdict.kind, sample.probeVerdict, name + '：同探针当时的归类')
    counts[verdict.kind] = (counts[verdict.kind] ?? 0) + 1
  }
  assert.deepEqual(counts, { quota: 7, 'key-rejected': 1, other: 3 })
  for (const [name, sample] of Object.entries(DSH_FAILURES.afterOutput)) {
    const verdict = classifySample(sample)
    assert.deepEqual(verdict, EXPECTED_VERDICTS.afterOutput[/** @type {keyof typeof EXPECTED_VERDICTS.afterOutput} */ (name)], name)
    assert.equal(verdict.kind, sample.probeVerdict, name + '：同探针当时的归类')
  }
})

test('认法：DSH 的 failure.code 不拿来认——同一段原文配上哪个码结论都一样；限并发的原文配上 ACCOUNT_QUOTA 也还是别的', () => {
  for (const [name, sample] of [...Object.entries(DSH_FAILURES.beforeOutput), ...Object.entries(DSH_FAILURES.afterOutput)]) {
    const expected = classifySample(sample)
    for (const code of ['RATE_LIMIT', 'AUTH', 'PI_AI_ERROR', 'ACCOUNT_QUOTA', 'TRANSPORT', '']) {
      assert.deepEqual(classifyKimiFailure({ message: failureOf(sample).message, code }, sample.observed, NOW), expected, name + ' / ' + code)
    }
  }
})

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

test('toKeyFailure：只为额度用尽（ACCOUNT_QUOTA，带 retryAfterMs）与 key 被拒（AUTH）给出，别的给 null；message 里没有上游原文', () => {
  assert.deepEqual(toKeyFailure(classifySample(DSH_FAILURES.beforeOutput['q429-5h'])), { code: 'ACCOUNT_QUOTA', message: 'Kimi：明确的额度用尽', retryAfterMs: 30_000 })
  assert.deepEqual(toKeyFailure(classifySample(DSH_FAILURES.beforeOutput['q403-weekly'])), { code: 'ACCOUNT_QUOTA', message: 'Kimi：明确的额度用尽' })
  assert.deepEqual(toKeyFailure(classifySample(DSH_FAILURES.beforeOutput['n401-invalid-key'])), { code: 'AUTH', message: 'Kimi：key 被拒（HTTP 401）' })
  for (const [name, sample] of [...Object.entries(DSH_FAILURES.beforeOutput), ...Object.entries(DSH_FAILURES.afterOutput)]) {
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
