// @ts-check
// forge-kimi 的发送一侧（kimi-key-route-plan 第 5 节）：端口 KimiInner 的契约对假内层 ScriptedKimiInner 跑；失败夹具本身干净。
// 没有一样东西连 Kimi：内层是假的，key 都是编的（sk-kimi-FAKE-…），这个文件里 globalThis.fetch 一调就抛。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { run as runInnerContract } from './contracts/kimi-inner.contract.js'
import { ScriptedKimiInner } from './fakes/scripted-kimi-inner.js'
import DSH_FAILURES from './fixtures/kimi/dsh-failures.json' with { type: 'json' }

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
