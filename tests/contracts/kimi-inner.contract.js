// @ts-check
// KimiInner 的契约（types/kimi-route.d.ts；kimi-key-route-plan 4.2）：假的（tests/fakes/scripted-kimi-inner.js 的 ScriptedKimiInner）在 node --test 里跑，
// 真的（providers/kimi/dsh-pi.js，经 DSH 自带的 pi 适配器）在第 12 步由接缝实验在真 DSH 里、对回环上的假上游跑。
// 所以这个文件不 import node:test：测试函数与断言由调用方给（run 的第一个参数）。node --test 里给 node:test 的 test 与 node:assert/strict；
// 第 12 步给一层包装：test(name, fn) 依次 await fn()，抛出的断言错误记成一条不过的检查，没抛记成一条过的。
// 只查端口上看得到的：交来的块（与 DSH 的形状一样，失败照夹具 dsh-failures.json）、observe 收到什么、上游收到几个请求、
// 每个请求带的是哪把 key、目录（夹具 dsh-models.json）。
// 夹具由调用方给（run 的第四个参数，必给）：每一对验过的版本一套，tests/fixtures/kimi/sets.mjs 的 SETS 里挑；这里不载入、也没有缺省的一套。
// 内层的 DSH 适配器每次尝试新建一个，还是一个号池建一个之后复用，端口不规定。复用的实现要额外守住的这里一并查，每次新建的实现自然满足：
// 几次尝试同时在跑、交错着取块（每一次 next() 都由这里发起，不在任何一次尝试自己的调用里），先建的后用、倒着用、半路丢下，
// 每次尝试都只用它自己的 key，它的 observe 只收到它自己的回应，别的尝试看不到。

/** @import { KimiInner, InnerChunk, Observed } from '../../types/kimi-route.js' */
/** @import { BeforeOutputSample, AfterOutputSample, KimiFixtureSet } from '../fixtures/kimi/sets.mjs' */

/**
 * @typedef {{ text: string }
 *   | { failure: BeforeOutputSample }
 *   | { failureAfterFirst: AfterOutputSample }
 *   | { stall: true }
 *   | { throw: { code: string, message: string } }} KimiStep
 *   给一把 key 的一个请求排的回答：一句文字；夹具里出内容前的一种失败（上游照夹具的 upstream 回）；出第一块内容之后的一种失败；
 *   停住、直到请求被中止；抛一个带自有 code、failure 的错误（模拟空闲看门狗，契约本身不用，路由的测试用）。
 * @typedef {{
 *   inner: KimiInner,
 *   answer: (apiKey: string, step: KimiStep) => void,
 *   seen: () => Array<{ authorization: string }>,
 *   close?: () => Promise<void>,
 * }} KimiInnerHarness
 *   answer：给这把 key 的下一个请求排回答，同一把 key 排几次就按请求到达的先后答；假的排给假实现，第 12 步排给回环上的假上游。
 *   seen：上游按到达的先后收到的请求，各带它的 authorization 头。close：这一条用完时收拾（可以不给）。
 * @typedef {() => Promise<KimiInnerHarness>} MakeKimiInnerHarness  每一条测试各搭一个
 * @typedef {(name: string, fn: () => Promise<void>) => unknown} ContractTest
 * @typedef {typeof import('node:assert/strict')} ContractAssert
 * @typedef {{ chunks: InnerChunk[], thrown: unknown }} Drained  一次尝试交来的全部块，与抛出的错误（没抛是 null）
 */

const MODEL = 'kimi-for-coding'
/** 编的 key（契约用）。 @param {string} label */
const keyOf = (label) => 'sk-kimi-FAKE-inner-contract-' + label + '-0000000000'
/** @param {string} apiKey */
const bearer = (apiKey) => 'Bearer ' + apiKey

/**
 * 一个请求：DSH 交给路由的那种（provider、model、messages），原样交给内层。
 * @param {string} provider
 * @param {{ signal?: AbortSignal, text?: string }} [extra]
 */
function requestFor(provider, extra = {}) {
  return {
    provider,
    model: MODEL,
    messages: [{ role: 'user', content: [{ type: 'text', text: extra.text ?? 'kimi inner contract' }] }],
    ...(extra.signal === undefined ? {} : { signal: extra.signal }),
  }
}

/** 取完一次尝试的块；抛出的错误接住记下。 @param {AsyncIterable<InnerChunk>} iterable @returns {Promise<Drained>} */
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

/**
 * 几次尝试一轮一轮同时取下一块，直到都取完。每一轮的 next() 都由这里一起发起：第一轮几个请求同时发出，之后交错着取，
 * 哪一次尝试的块都不在它自己的调用里取。
 * @param {Array<AsyncIterable<InnerChunk>>} iterables
 * @returns {Promise<Drained[]>}
 */
async function interleave(iterables) {
  const iterators = iterables.map((iterable) => iterable[Symbol.asyncIterator]())
  const out = iterators.map(() => ({ chunks: /** @type {InnerChunk[]} */ ([]), thrown: /** @type {unknown} */ (null), done: false }))
  while (out.some((entry) => !entry.done)) {
    await Promise.all(iterators.map(async (iterator, index) => {
      const entry = out[index]
      if (entry === undefined || entry.done) return
      try {
        const result = await iterator.next()
        if (result.done === true) entry.done = true
        else entry.chunks.push(result.value)
      } catch (error) {
        entry.thrown = error
        entry.done = true
      }
    }))
  }
  return out.map(({ chunks, thrown }) => ({ chunks, thrown }))
}

/** observe 收到的，只比状态码与 retry-after。 @param {Observed[]} list */
const observedOf = (list) => list.map((entry) => ({ status: entry.status, retryAfter: entry.retryAfter }))
/** @param {InnerChunk[]} chunks */
const textOf = (chunks) => chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => String(chunk.text)).join('')
/** @param {KimiInnerHarness} h */
const authorizations = (h) => h.seen().map((entry) => entry.authorization)

/** 等到 pred 成立（每 5 ms 看一次），超时就抛。 @param {() => boolean} pred @param {string} what @param {number} [timeoutMs] */
async function waitUntil(pred, what, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('契约：' + timeoutMs + ' ms 内没等到' + what)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/**
 * 对一种实现跑整组契约。
 * @param {{ test: ContractTest, assert: ContractAssert }} deps 测试函数与断言（node --test 里是 node:test 的 test 与 node:assert/strict）
 * @param {string} name 实现的名字（进测试名）
 * @param {MakeKimiInnerHarness} makeHarness
 * @param {Readonly<KimiFixtureSet>} set 对着哪一套夹具核（SETS 的一项）；不给就抛错，不落到某一套上
 */
export function run(deps, name, makeHarness, set) {
  if (set?.failures === undefined || set.models === undefined) throw new Error('KimiInner 的契约：没给夹具（第四个参数，tests/fixtures/kimi/sets.mjs 的 SETS 里的一套）')
  const DSH_FAILURES = set.failures
  const DSH_MODELS = set.models
  const PROVIDER = DSH_MODELS.provider
  const BEFORE_OUTPUT = /** @type {BeforeOutputSample[]} */ (Object.keys(DSH_FAILURES.beforeOutput))
  const AFTER_OUTPUT = /** @type {AfterOutputSample[]} */ (Object.keys(DSH_FAILURES.afterOutput))
  /** @param {{ signal?: AbortSignal, text?: string }} [extra] */
  const request = (extra) => requestFor(PROVIDER, extra)
  const test = deps.test
  /** @type {ContractAssert} */
  const assert = deps.assert

  /** 搭一个 harness 跑 fn，用完收拾。 @param {(h: KimiInnerHarness) => Promise<void>} fn */
  const withHarness = async (fn) => {
    const h = await makeHarness()
    try {
      await fn(h)
    } finally {
      await h.close?.()
    }
  }

  /** 一次尝试正常回完一句文字：块的种类依次含这几样，文字对。 @param {Drained} drained @param {string} text @param {string} label */
  const assertText = (drained, text, label) => {
    assert.equal(drained.thrown, null, label + '：不该抛出')
    const kinds = drained.chunks.map((chunk) => chunk.type)
    let at = 0
    for (const kind of kinds) if (kind === ['block-start', 'text-delta', 'block-end', 'usage', 'finish'][at]) at += 1
    assert.equal(at, 5, label + '：块的种类应依次含 block-start、text-delta、block-end、usage、finish，实际 ' + JSON.stringify(kinds))
    const last = drained.chunks.at(-1)
    assert.equal(last?.type, 'finish', label)
    assert.equal(last?.reason?.kind, 'stop', label)
    assert.equal(textOf(drained.chunks), text, label + '：文字')
    const end = drained.chunks.find((chunk) => chunk.type === 'block-end')
    assert.deepEqual(end?.block, { type: 'text', text }, label + '：block-end 带整段文字')
  }

  /** 一次尝试交来的与夹具逐块相同。 @param {Drained} drained @param {ReadonlyArray<unknown>} expected @param {string} label */
  const assertChunks = (drained, expected, label) => {
    assert.equal(drained.thrown, null, label + '：不该抛出')
    assert.deepEqual(drained.chunks, expected, label + '：交来的块应与夹具逐块相同')
  }

  test(name + '：一句文字——块的种类依次含 block-start、text-delta、block-end、usage、finish{stop}，文字对；observe 收到一次 200；上游恰好一个请求，带这把 key', async () => {
    await withHarness(async (h) => {
      const key = keyOf('text')
      h.answer(key, { text: 'Hello from the contract' })
      /** @type {Observed[]} */
      const observed = []
      const drained = await drain(h.inner.attempt(key, (o) => observed.push(o)).stream(request()))
      assertText(drained, 'Hello from the contract', '文字')
      assert.deepEqual(observedOf(observed), [{ status: 200, retryAfter: null }])
      assert.deepEqual(authorizations(h), [bearer(key)])
    })
  })

  for (const sample of BEFORE_OUTPUT) {
    const fixture = DSH_FAILURES.beforeOutput[sample]
    test(name + '：出内容前的失败 ' + sample + '——恰好交来两块（usage 全 0、finish{error}），failure 的键恰好同这一套夹具、值也同；observe 收到夹具的状态码与 retry-after；上游恰好一个请求', async () => {
      await withHarness(async (h) => {
        const key = keyOf('fail')
        h.answer(key, { failure: sample })
        /** @type {Observed[]} */
        const observed = []
        const drained = await drain(h.inner.attempt(key, (o) => observed.push(o)).stream(request()))
        assertChunks(drained, fixture.chunks, sample)
        assert.equal(drained.chunks.length, 2, sample)
        assert.deepEqual(drained.chunks[0], { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }, sample)
        assert.equal(drained.chunks[1]?.reason?.kind, 'error', sample)
        assert.deepEqual(Object.keys(drained.chunks[1]?.reason?.failure ?? {}).sort(), Object.keys(fixture.chunks[1]?.reason?.failure ?? {}).sort(), sample + '：failure 的键同夹具')
        assert.deepEqual(observedOf(observed), [fixture.observed], sample + '：observe')
        assert.deepEqual(authorizations(h), [bearer(key)], sample + '：上游请求')
      })
    })
  }

  test(name + '：attempt(key) 只用这把 key——每次尝试上游恰好一个请求、authorization 是给的那把，可重试的失败也不另发（没有 SDK 重试）', async () => {
    await withHarness(async (h) => {
      const [a, b] = [keyOf('A'), keyOf('B')]
      h.answer(a, { failure: 'n429-overloaded' })
      h.answer(b, { failure: 'q429-5h' })
      h.answer(a, { text: 'A again' })
      const first = await drain(h.inner.attempt(a, () => {}).stream(request()))
      assertChunks(first, DSH_FAILURES.beforeOutput['n429-overloaded'].chunks, 'A 第一次')
      assert.deepEqual(authorizations(h), [bearer(a)])
      const second = await drain(h.inner.attempt(b, () => {}).stream(request()))
      assertChunks(second, DSH_FAILURES.beforeOutput['q429-5h'].chunks, 'B')
      assert.deepEqual(authorizations(h), [bearer(a), bearer(b)])
      const third = await drain(h.inner.attempt(a, () => {}).stream(request()))
      assertText(third, 'A again', 'A 第二次')
      assert.deepEqual(authorizations(h), [bearer(a), bearer(b), bearer(a)])
    })
  })

  test(name + '：停住时中止——交来 finish{aborted}（码 ABORTED，之前至多一块 usage）或抛 ABORTED；上游恰好一个请求', async () => {
    await withHarness(async (h) => {
      const key = keyOf('stall')
      h.answer(key, { stall: true })
      const controller = new AbortController()
      const pending = drain(h.inner.attempt(key, () => {}).stream(request({ signal: controller.signal })))
      await waitUntil(() => h.seen().length === 1, '上游收到请求')
      controller.abort()
      const drained = await pending
      if (drained.thrown !== null) {
        assert.equal(/** @type {{ code?: unknown }} */ (drained.thrown).code, 'ABORTED')
      } else {
        const last = drained.chunks.at(-1)
        assert.equal(last?.type, 'finish')
        assert.equal(last?.reason?.kind, 'aborted')
        assert.equal(last?.reason?.failure?.code, 'ABORTED')
        assert.ok(drained.chunks.slice(0, -1).every((chunk) => chunk.type === 'usage') && drained.chunks.length <= 2, JSON.stringify(drained.chunks))
      }
      assert.deepEqual(authorizations(h), [bearer(key)])
    })
  })

  test(name + '：目录——listModels 回夹具 dsh-models.json 的六个模型，provider 都是 forge-kimi，只收文字；resolveModel 同样；不需要 key，上游一个请求也没有', async () => {
    await withHarness(async (h) => {
      const models = await h.inner.listModels(PROVIDER)
      assert.deepEqual(models.map((model) => model.id).sort(), DSH_MODELS.models.map((model) => model.id).sort())
      for (const model of models) {
        const expected = DSH_MODELS.models.find((entry) => entry.id === model.id)
        assert.equal(model.name, expected?.name, model.id)
        assert.equal(model.provider, PROVIDER, model.id)
        assert.deepEqual(model.inputModalities, ['text'], model.id)
      }
      const one = await h.inner.resolveModel(PROVIDER, MODEL)
      assert.equal(one.id, MODEL)
      assert.equal(one.provider, PROVIDER)
      assert.deepEqual(one.inputModalities, ['text'])
      assert.deepEqual(h.seen(), [])
    })
  })

  for (const sample of AFTER_OUTPUT) {
    const fixture = DSH_FAILURES.afterOutput[sample]
    test(name + '：出第一块内容之后失败 ' + sample + '——内容块照常，然后 usage 与 finish{error}，与夹具逐块相同；observe 收到一次 200；上游恰好一个请求', async () => {
      await withHarness(async (h) => {
        const key = keyOf('after')
        h.answer(key, { failureAfterFirst: sample })
        /** @type {Observed[]} */
        const observed = []
        const drained = await drain(h.inner.attempt(key, (o) => observed.push(o)).stream(request()))
        assertChunks(drained, fixture.chunks, sample)
        assert.equal(drained.chunks.at(-1)?.reason?.kind, 'error', sample)
        assert.deepEqual(observedOf(observed), [fixture.observed], sample + '：observe')
        assert.deepEqual(authorizations(h), [bearer(key)], sample + '：上游请求')
      })
    })
  }

  // ── 下面几条：内层的 DSH 适配器复用时要守住的（每次新建的实现自然满足） ──

  test(name + '：几次尝试同时在跑、交错着取块——各用各的 key（各拿到给自己那把排的回答），observe 各收各的回应', async () => {
    await withHarness(async (h) => {
      const [a, b, c, d] = ['A', 'B', 'C', 'D'].map(keyOf)
      h.answer(a, { failure: 'q429-5h' })
      h.answer(b, { text: 'Only B gets this' })
      h.answer(c, { failure: 'n429-concurrency' })
      h.answer(d, { failureAfterFirst: 'sse-quota' })
      /** @type {Record<string, Observed[]>} */
      const observed = { a: [], b: [], c: [], d: [] }
      const attempts = [
        h.inner.attempt(a, (o) => observed.a?.push(o)),
        h.inner.attempt(b, (o) => observed.b?.push(o)),
        h.inner.attempt(c, (o) => observed.c?.push(o)),
        h.inner.attempt(d, (o) => observed.d?.push(o)),
      ]
      // 倒着调 stream，再一起交错着取
      const streams = [...attempts].reverse().map((attempt) => attempt.stream(request())).reverse()
      const [ra, rb, rc, rd] = await interleave(streams)
      assertChunks(/** @type {Drained} */ (ra), DSH_FAILURES.beforeOutput['q429-5h'].chunks, 'A')
      assertText(/** @type {Drained} */ (rb), 'Only B gets this', 'B')
      assertChunks(/** @type {Drained} */ (rc), DSH_FAILURES.beforeOutput['n429-concurrency'].chunks, 'C')
      assertChunks(/** @type {Drained} */ (rd), DSH_FAILURES.afterOutput['sse-quota'].chunks, 'D')
      assert.deepEqual(observedOf(observed.a ?? []), [{ status: 429, retryAfter: '30' }], 'A 的 observe')
      assert.deepEqual(observedOf(observed.b ?? []), [{ status: 200, retryAfter: null }], 'B 的 observe')
      assert.deepEqual(observedOf(observed.c ?? []), [{ status: 429, retryAfter: '1' }], 'C 的 observe')
      assert.deepEqual(observedOf(observed.d ?? []), [{ status: 200, retryAfter: null }], 'D 的 observe')
      assert.deepEqual(authorizations(h).sort(), [a, b, c, d].map(bearer).sort(), '每把 key 恰好一个请求')
    })
  })

  test(name + '：同一时刻很多次尝试（4 把 key、各 4 次，一起取）——每次尝试都拿到自己那把 key 的回答与回应', async () => {
    await withHarness(async (h) => {
      const keys = ['P', 'Q', 'R', 'S'].map(keyOf)
      /** @type {Array<{ step: KimiStep, observed: Observed }>} */
      const plans = [
        { step: { failure: 'q429-5h' }, observed: { status: 429, retryAfter: '30' } },
        { step: { failure: 'n429-concurrency' }, observed: { status: 429, retryAfter: '1' } },
        { step: { failure: 'n401-invalid-key' }, observed: { status: 401, retryAfter: null } },
        { step: { text: 'Answer for key S' }, observed: { status: 200, retryAfter: null } },
      ]
      const runs = []
      for (let round = 0; round < 4; round += 1) {
        for (const [index, key] of keys.entries()) {
          const plan = /** @type {{ step: KimiStep, observed: Observed }} */ (plans[index])
          h.answer(key, plan.step)
          /** @type {Observed[]} */
          const observed = []
          runs.push({ index, observed, stream: h.inner.attempt(key, (o) => observed.push(o)).stream(request()) })
        }
      }
      const results = await Promise.all(runs.map((entry) => drain(entry.stream)))
      for (const [n, entry] of runs.entries()) {
        const result = /** @type {Drained} */ (results[n])
        const plan = /** @type {{ step: KimiStep, observed: Observed }} */ (plans[entry.index])
        const label = '第 ' + (n + 1) + ' 次（key ' + 'PQRS'[entry.index] + '）'
        if ('text' in plan.step) assertText(result, plan.step.text, label)
        else if ('failure' in plan.step) assertChunks(result, DSH_FAILURES.beforeOutput[plan.step.failure].chunks, label)
        assert.deepEqual(observedOf(entry.observed), [plan.observed], label + '：observe')
      }
      const counts = keys.map((key) => authorizations(h).filter((value) => value === bearer(key)).length)
      assert.deepEqual(counts, [4, 4, 4, 4], '每把 key 恰好 4 个请求')
    })
  })

  test(name + '：先建的后用、倒着用——建好 A、B 两次尝试与它们的流，先把 B 取完再取 A：各用各的 key，observe 各收各的', async () => {
    await withHarness(async (h) => {
      const [a, b] = [keyOf('A'), keyOf('B')]
      h.answer(a, { text: 'Built first, read last' })
      h.answer(b, { failure: 'n401-invalid-key' })
      /** @type {Observed[]} */
      const observedA = []
      /** @type {Observed[]} */
      const observedB = []
      const attemptA = h.inner.attempt(a, (o) => observedA.push(o))
      const attemptB = h.inner.attempt(b, (o) => observedB.push(o))
      const streamA = attemptA.stream(request())
      const streamB = attemptB.stream(request())
      const rb = await drain(streamB)
      assertChunks(rb, DSH_FAILURES.beforeOutput['n401-invalid-key'].chunks, 'B')
      assert.deepEqual(observedOf(observedB), [{ status: 401, retryAfter: null }])
      assert.deepEqual(observedA, [], 'A 还没取，它的 observe 什么也没收到')
      const ra = await drain(streamA)
      assertText(ra, 'Built first, read last', 'A')
      assert.deepEqual(observedOf(observedA), [{ status: 200, retryAfter: null }])
      assert.deepEqual(observedOf(observedB), [{ status: 401, retryAfter: null }], 'B 的 observe 没收到 A 的回应')
      assert.deepEqual(authorizations(h), [bearer(b), bearer(a)])
    })
  })

  test(name + '：一次尝试的回应别的尝试看不到——A 回 429（retry-after 30）之后 B 回 200，A 的 observe 里只有自己的，B 的里没有 A 的；半路丢下的尝试之后也收不到别人的', async () => {
    await withHarness(async (h) => {
      const [a, b, c] = [keyOf('A'), keyOf('B'), keyOf('C')]
      h.answer(a, { failure: 'q429-5h' })
      h.answer(b, { text: 'B after A' })
      h.answer(c, { failureAfterFirst: 'destroy' })
      h.answer(b, { failure: 'q429-credit' })
      /** @type {Observed[]} */
      const observedA = []
      /** @type {Observed[]} */
      const observedB = []
      /** @type {Observed[]} */
      const observedC = []
      /** @type {Observed[]} */
      const observedB2 = []
      assertChunks(await drain(h.inner.attempt(a, (o) => observedA.push(o)).stream(request())), DSH_FAILURES.beforeOutput['q429-5h'].chunks, 'A')
      assertText(await drain(h.inner.attempt(b, (o) => observedB.push(o)).stream(request())), 'B after A', 'B')
      assert.deepEqual(observedOf(observedA), [{ status: 429, retryAfter: '30' }], 'A 的 observe')
      assert.deepEqual(observedOf(observedB), [{ status: 200, retryAfter: null }], 'B 的 observe')
      // C 取到第一块就丢下（return），之后 B 再来一次
      const iteratorC = h.inner.attempt(c, (o) => observedC.push(o)).stream(request())[Symbol.asyncIterator]()
      const firstC = await iteratorC.next()
      assert.equal(firstC.done, false)
      await iteratorC.return?.()
      assertChunks(await drain(h.inner.attempt(b, (o) => observedB2.push(o)).stream(request())), DSH_FAILURES.beforeOutput['q429-credit'].chunks, 'B 第二次')
      assert.deepEqual(observedOf(observedB2), [{ status: 429, retryAfter: null }], 'B 第二次的 observe')
      assert.deepEqual(observedOf(observedC), [{ status: 200, retryAfter: null }], '丢下的 C 只有自己那一次回应')
      assert.deepEqual(observedOf(observedA), [{ status: 429, retryAfter: '30' }], 'A 的 observe 没多出别人的')
      assert.deepEqual(observedOf(observedB), [{ status: 200, retryAfter: null }], 'B 第一次的 observe 没多出别人的')
      assert.deepEqual(authorizations(h), [bearer(a), bearer(b), bearer(c), bearer(b)])
    })
  })
}
