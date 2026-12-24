// 压力（claude-bridge 方案 4.6 的 H2；MB §6.4）的纯函数：tools/bridge-harness/lib/stress.mjs。不起进程、不碰文件、不连网。
// 台子的压力行（rows/h2-stress.mjs）靠它们排 5000 次、拨会话表的时钟、判数；这里钉住配比、排法、时钟与几样判数。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { KINDS, ManualClock, ONE_SHOT_PURPOSES, distribution, heapTrend, minCounts, mixCounts, planStress, prng, resourceCounts, resourcesAbove } from '../tools/bridge-harness/lib/stress.mjs'

test('配比：5000 次照 MB §6.4 第 3 条，各类次数一个不差', () => {
  assert.deepEqual(mixCounts(5000), {
    returnAbort: 1000, signalWaiting: 375, signalMid: 375, returnOnly: 500, preAborted: 250, finishInMailbox: 250, returnAfterFinish: 500,
    suspendAbandon: 250, rebuild: 500, oneShot: 500, normal: 500,
  })
})

test('配比：零头都给 normal，总数不变；signal 单数时多的给在 next() 等着的那一半；太小配不成对时报错', () => {
  const c = mixCounts(130)
  assert.equal(Object.values(c).reduce((a, b) => a + b, 0), 130)
  assert.equal(c.signalWaiting, 10)
  assert.equal(c.signalMid, 9)
  assert.ok(c.normal >= c.rebuild)
  assert.throws(() => mixCounts(-1), RangeError)
  assert.throws(() => mixCounts(1.5), RangeError)
})

test('排法：每个请求恰好一次、序号连着，各类次数与配比相同，一次性调用的 purpose 四种轮着', () => {
  const plan = planStress({ n: 5000, workers: 24, batchSize: 500, seed: 7 })
  assert.equal(plan.items.length, 5000)
  assert.deepEqual(plan.items.map((i) => i.n), [...Array(5000).keys()])
  /** @type {Record<string, number>} */
  const seen = {}
  for (const item of plan.items) seen[item.kind] = (seen[item.kind] ?? 0) + 1
  assert.deepEqual(seen, mixCounts(5000))
  const purposes = plan.items.filter((i) => i.kind === 'oneShot').map((i) => i.purpose)
  for (const purpose of ONE_SHOT_PURPOSES) assert.equal(purposes.filter((p) => p === purpose).length, 125, purpose)
  assert.ok(plan.items.filter((i) => i.kind !== 'oneShot').every((i) => i.purpose === undefined))
  assert.deepEqual(KINDS.toSorted(), Object.keys(mixCounts(5000)).toSorted())
})

test('一次性调用的 purpose 恰好这四种：摘要、标题、auto-review，与 DSH 0.4 新用的翻译', () => {
  assert.deepEqual([...ONE_SHOT_PURPOSES], ['compaction', 'session-title', 'auto-review', 'translation'])
})

test('排法：每个 rebuild 紧跟在同一工人、同一批的一个 normal 之后（它要一个闲着的活原生）', () => {
  const plan = planStress({ n: 5000, workers: 24, batchSize: 500, seed: 11 })
  for (const list of plan.workers) {
    list.forEach((item, i) => {
      if (item.kind !== 'rebuild') return
      const before = list[i - 1]
      assert.equal(before?.kind, 'normal', `第 ${item.n} 个 rebuild 前面不是 normal`)
      assert.equal(before?.batch, item.batch)
      assert.equal(before?.n, item.n - 1)
    })
  }
})

test('排法：切成批、批里各工人分得匀；同一种子同一个排法，换种子就换', () => {
  const plan = planStress({ n: 5000, workers: 24, batchSize: 500, seed: 3 })
  assert.equal(plan.batches, 10)
  for (let b = 0; b < plan.batches; b++) {
    const inBatch = plan.items.filter((i) => i.batch === b)
    // 一对不拆开，所以一批可能多一个；最后一批收零头
    const low = b === plan.batches - 1 ? 490 : 500
    assert.ok(inBatch.length >= low && inBatch.length <= 501, `第 ${b} 批 ${inBatch.length} 个`)
    const per = plan.workers.map((list) => list.filter((i) => i.batch === b).length)
    assert.ok(Math.max(...per) - Math.min(...per) <= 2, JSON.stringify(per))
  }
  for (const [w, list] of plan.workers.entries()) {
    assert.ok(list.every((i) => i.worker === w))
    assert.ok(list.every((item, i) => i === 0 || item.n > /** @type {{ n: number }} */ (list[i - 1]).n))
  }
  const again = planStress({ n: 5000, workers: 24, batchSize: 500, seed: 3 })
  assert.deepEqual(again.items, plan.items)
  const other = planStress({ n: 5000, workers: 24, batchSize: 500, seed: 4 })
  assert.notDeepEqual(other.items.map((i) => i.kind), plan.items.map((i) => i.kind))
  assert.throws(() => planStress({ n: 10, workers: 0, batchSize: 5, seed: 1 }), RangeError)
})

test('伪随机：同一个种子同一串，落在 [0, 1)', () => {
  const a = prng(42)
  const b = prng(42)
  const xs = Array.from({ length: 1000 }, () => a())
  assert.deepEqual(xs, Array.from({ length: 1000 }, () => b()))
  assert.ok(xs.every((x) => x >= 0 && x < 1))
})

test('可拨时钟：不拨不触发（真时间走过去也不）；拨到了按到点先后触发，清掉的不触发，触发里再设的到点在拨到之前的同一次里触发', () => {
  let real = 1000
  const clock = new ManualClock(() => real)
  /** @type {Array<[string, number]>} */
  const fired = []
  clock.setTimeout(() => fired.push(['b', clock.now()]), 200)
  clock.setTimeout(() => { fired.push(['a', clock.now()]); clock.setTimeout(() => fired.push(['a2', clock.now()]), 50) }, 100)
  const gone = clock.setTimeout(() => fired.push(['x', clock.now()]), 150)
  clock.clearTimeout(gone)
  clock.setTimeout(() => fired.push(['late', clock.now()]), 10_000)
  assert.equal(clock.advance(200), 3)
  assert.deepEqual(fired, [['a', 1100], ['a2', 1150], ['b', 1200]])
  assert.equal(clock.now(), 1200)
  assert.equal(clock.pending, 1)
  real += 20_000
  assert.equal(clock.now(), 21_200)
  assert.equal(fired.length, 3)
  assert.equal(clock.advance(0), 1)
  assert.deepEqual(fired.at(-1), ['late', 21_200])
  assert.equal(clock.pending, 0)
})

test('分布：个数、最大、中位、p99 与超限个数；空的是 null', () => {
  const values = Array.from({ length: 100 }, (_, i) => i + 1)
  assert.deepEqual(distribution(values, 98), { n: 100, max: 100, p50: 50, p99: 99, over: 2, limit: 98 })
  assert.deepEqual(distribution([]), { n: 0, max: null, p50: null, p99: null })
})

test('活资源：按类型计数，多次取样取最少，比基线多的才报', () => {
  assert.deepEqual(resourceCounts(['Timeout', 'TCPServerWrap', 'Timeout']), { Timeout: 2, TCPServerWrap: 1 })
  assert.deepEqual(minCounts([{ Timeout: 3, FSReqCallback: 1 }, { Timeout: 2 }]), { Timeout: 2, FSReqCallback: 0 })
  assert.deepEqual(resourcesAbove({ Timeout: 2, TTYWrap: 1 }, { Timeout: 3, TTYWrap: 1, PipeWrap: 1 }), { Timeout: 1, PipeWrap: 1 })
  assert.deepEqual(resourcesAbove({ Timeout: 4 }, { Timeout: 2 }), {})
})

test('堆的走向：斜率（字节 / 请求）与增量；平的是 0，涨的报出来；样本不够是 null', () => {
  const flat = [500, 1000, 1500, 2000].map((requests) => ({ requests, heapUsed: 10_000_000 }))
  assert.deepEqual(heapTrend(flat), { slope: 0, growth: 0, samples: 4 })
  const rising = [500, 1000, 1500, 2000].map((requests) => ({ requests, heapUsed: 10_000_000 + requests * 300 }))
  assert.deepEqual(heapTrend(rising, 1), { slope: 300, growth: 300_000, samples: 3 })
  assert.deepEqual(heapTrend(rising.slice(0, 1)), { slope: null, growth: null, samples: 1 })
})
