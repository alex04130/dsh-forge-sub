// 压力（claude-bridge 方案 4.6 的 H2；MB §6.4）的纯函数：rows/h2-stress.mjs 用。不起进程、不碰文件、不连网、不读真时钟（可拨时钟除外：它只记数）。
//   - 5000 次的配比（mixCounts）与排法（planStress）：每一类的次数照 MB §6.4 第 3 条算准，按种子洗过，分给各个工人、切成批；
//   - 可拨时钟（ManualClock）：给会话表用，计时只在 advance 时到点（MB §6.4「假时钟下……归零」）；
//   - 判数的几样：毫秒的分布、活资源的增减、GC 后的堆随请求数的走向。
// tests/harness-stress.test.mjs 钉住这些。

/**
 * 每一类请求（MB §6.4 第 3 条）：
 *   returnAbort 中途 return() 加 abort；signalWaiting 只用 signal、在 next() 等着时取消（原生一直不出声）；signalMid 只用 signal、出过内容之后取消；
 *   returnOnly 只 return()、不 abort（原生一直不出声）；preAborted 进来时 signal 已中止；finishInMailbox 原生采样完、finish 还在信箱里时中止；
 *   returnAfterFinish finish 之后、done 之前 return()；suspendAbandon 挂起后不再回来；rebuild 触发重建（活原生上换工具表）；
 *   oneShot 一次性调用（摘要、标题、auto-review），与同一工人的下一个主请求并发；normal 其余正常跑完。
 */
export const KINDS = Object.freeze(['returnAbort', 'signalWaiting', 'signalMid', 'returnOnly', 'preAborted', 'finishInMailbox', 'returnAfterFinish', 'suspendAbandon', 'rebuild', 'oneShot', 'normal'])

/** 百分比（signal 的 15% 两半各一半；normal 是其余）。 */
export const MIX = Object.freeze({
  returnAbort: 20, signal: 15, returnOnly: 10, preAborted: 5, finishInMailbox: 5, returnAfterFinish: 10, suspendAbandon: 5, rebuild: 10, oneShot: 10,
})

/** 一次性调用轮着用的 purpose（translation 是 DSH 0.4 的翻译包新用的）。 */
export const ONE_SHOT_PURPOSES = Object.freeze(['compaction', 'session-title', 'auto-review', 'translation'])

/**
 * n 次请求里每一类几次：各类照百分比向下取整，signal 的两半各一半（单数时多的一个给在 next() 等着的那一半），剩下的都是 normal。
 * normal 不少于 rebuild（每个 rebuild 紧跟在一个 normal 之后：它要一个闲着的活原生）。
 * @param {number} n @returns {Record<string, number>}
 */
export function mixCounts(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('n 要是非负整数')
  const pct = (/** @type {number} */ p) => Math.floor((n * p) / 100)
  const signal = pct(MIX.signal)
  /** @type {Record<string, number>} */
  const counts = {
    returnAbort: pct(MIX.returnAbort), signalWaiting: Math.ceil(signal / 2), signalMid: Math.floor(signal / 2), returnOnly: pct(MIX.returnOnly),
    preAborted: pct(MIX.preAborted), finishInMailbox: pct(MIX.finishInMailbox), returnAfterFinish: pct(MIX.returnAfterFinish),
    suspendAbandon: pct(MIX.suspendAbandon), rebuild: pct(MIX.rebuild), oneShot: pct(MIX.oneShot),
  }
  counts.normal = n - Object.values(counts).reduce((a, b) => a + b, 0)
  if (counts.normal < counts.rebuild) throw new RangeError('n 太小：normal 比 rebuild 少，配不成对')
  return counts
}

/** 带种子的伪随机（mulberry32），同一个种子同一串数。 @param {number} seed */
export function prng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * @typedef {{ n: number, kind: string, purpose?: string, worker: number, batch: number }} PlanItem
 *   n：在全部请求里的序号（从 0 起）；purpose 只有 oneShot 有
 * @typedef {{ items: PlanItem[], workers: PlanItem[][], batches: number, counts: Record<string, number> }} StressPlan
 *   workers[w] 是工人 w 依次要发的请求（跨批连着）
 */

/**
 * 排法：normal 与 rebuild 配成一对（rebuild 紧跟在 normal 之后、同一工人，中间没有别的），其余各自一个；这些单位按种子洗过，
 * 依次装进批（每批装到不少于 batchSize 个请求为止，一对不拆开），批里每个单位交给这一批里请求最少的工人。
 * @param {{ n: number, workers: number, batchSize: number, seed: number }} o @returns {StressPlan}
 */
export function planStress(o) {
  if (!Number.isSafeInteger(o.workers) || o.workers < 1) throw new RangeError('workers 要是正整数')
  if (!Number.isSafeInteger(o.batchSize) || o.batchSize < 1) throw new RangeError('batchSize 要是正整数')
  const counts = mixCounts(o.n)
  const random = prng(o.seed)
  /** @type {Array<Array<{ kind: string, purpose?: string }>>} */
  const units = []
  let shots = 0
  for (const kind of KINDS) {
    if (kind === 'rebuild') continue
    let left = counts[kind] ?? 0
    if (kind === 'normal') {
      for (let i = 0; i < counts.rebuild; i++) units.push([{ kind: 'normal' }, { kind: 'rebuild' }])
      left -= counts.rebuild
    }
    for (let i = 0; i < left; i++) {
      units.push(kind === 'oneShot' ? [{ kind, purpose: /** @type {string} */ (ONE_SHOT_PURPOSES[shots++ % ONE_SHOT_PURPOSES.length]) }] : [{ kind }])
    }
  }
  for (let i = units.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const swap = /** @type {Array<{ kind: string, purpose?: string }>} */ (units[i])
    units[i] = /** @type {Array<{ kind: string, purpose?: string }>} */ (units[j])
    units[j] = swap
  }
  /** @type {PlanItem[]} */
  const items = []
  /** @type {PlanItem[][]} */
  const workers = Array.from({ length: o.workers }, () => [])
  let batch = 0
  let inBatch = 0
  /** @type {number[]} */
  let load = new Array(o.workers).fill(0)
  for (const unit of units) {
    if (inBatch >= o.batchSize) {
      batch += 1
      inBatch = 0
      load = new Array(o.workers).fill(0)
    }
    let worker = 0
    for (let w = 1; w < o.workers; w++) if (/** @type {number} */ (load[w]) < /** @type {number} */ (load[worker])) worker = w
    const list = /** @type {PlanItem[]} */ (workers[worker])
    for (const step of unit) {
      const item = { n: items.length, ...step, worker, batch }
      items.push(item)
      list.push(item)
    }
    load[worker] = /** @type {number} */ (load[worker]) + unit.length
    inBatch += unit.length
  }
  return { items, workers, batches: items.length === 0 ? 0 : batch + 1, counts }
}

/**
 * 可拨时钟（会话表的 Clock）：now 是真时间加上拨过的量；setTimeout 只记下到点的时刻（真时间走过去也不触发），advance 时按到点先后触发。
 * 从不设真的计时器。
 */
export class ManualClock {
  #offset = 0
  #seq = 0
  /** @type {Map<number, { due: number, fn: () => void }>} */
  #timers = new Map()
  /** @type {() => number} */
  #base

  /** @param {() => number} [base] 真时间（缺省 Date.now） */
  constructor(base = Date.now) {
    this.#base = base
  }

  now = () => this.#base() + this.#offset

  /** @param {() => void} fn @param {number} ms */
  setTimeout = (fn, ms) => {
    const id = ++this.#seq
    this.#timers.set(id, { due: this.now() + Math.max(0, ms), fn })
    return id
  }

  /** @param {unknown} id */
  clearTimeout = (id) => {
    this.#timers.delete(/** @type {number} */ (id))
  }

  /** 还没到点的计时有几个。 */
  get pending() {
    return this.#timers.size
  }

  /**
   * 拨快 ms 毫秒：时间一段段往前走，每到一个计时的到点就停在那一刻触发它（触发里再设的、到点不晚于拨到的，同一次里照样触发），最后停在拨到的那一刻。
   * 回触发了几个。每一轮触发一个、拿掉一个，计时有限，所以有界。
   * @param {number} ms
   */
  advance(ms) {
    const target = this.now() + Math.max(0, ms)
    let fired = 0
    for (;;) {
      let next = null
      for (const [id, timer] of this.#timers) if (timer.due <= target && (next === null || timer.due < next[1].due)) next = [id, timer]
      if (next === null) break
      this.#timers.delete(/** @type {number} */ (next[0]))
      if (next[1].due > this.now()) this.#offset = next[1].due - this.#base()
      fired += 1
      next[1].fn()
    }
    if (target > this.now()) this.#offset = target - this.#base()
    return fired
  }
}

/**
 * 一组毫秒数的分布：个数、最大、中位、p99，超过 limit 的个数（给了 limit 才有）。空的各项是 null（查不到不当 0）。
 * @param {readonly number[]} values @param {number} [limit]
 */
export function distribution(values, limit) {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (/** @type {number} */ q) => (sorted.length === 0 ? null : /** @type {number} */ (sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]))
  const round = (/** @type {number | null} */ v) => (v === null ? null : Math.round(v * 1000) / 1000)
  return {
    n: sorted.length, max: round(sorted.length === 0 ? null : /** @type {number} */ (sorted.at(-1))), p50: round(at(0.5)), p99: round(at(0.99)),
    ...(limit === undefined ? {} : { over: sorted.filter((v) => v > limit).length, limit }),
  }
}

/** process.getActiveResourcesInfo() 的一份：类型 → 个数。 @param {readonly string[]} list @returns {Record<string, number>} */
export function resourceCounts(list) {
  /** @type {Record<string, number>} */
  const out = {}
  for (const type of list) out[type] = (out[type] ?? 0) + 1
  return out
}

/** 几次取样里每种类型取最少的那次（滤掉 DSH 自己一闪而过的）。 @param {ReadonlyArray<Record<string, number>>} samples @returns {Record<string, number>} */
export function minCounts(samples) {
  /** @type {Record<string, number>} */
  const out = {}
  const types = new Set(samples.flatMap((s) => Object.keys(s)))
  for (const type of types) out[type] = Math.min(...samples.map((s) => s[type] ?? 0))
  return out
}

/** 和基线比，比基线多的类型与多几个（少的不算）。 @param {Record<string, number>} baseline @param {Record<string, number>} now @returns {Record<string, number>} */
export function resourcesAbove(baseline, now) {
  /** @type {Record<string, number>} */
  const out = {}
  for (const [type, count] of Object.entries(now)) if (count > (baseline[type] ?? 0)) out[type] = count - (baseline[type] ?? 0)
  return out
}

/**
 * GC 后的堆随请求数的走向：最小二乘的斜率（字节 / 请求），与从第 from 个样本到最后一个的增量。样本不到两个时都是 null。
 * @param {ReadonlyArray<{ requests: number, heapUsed: number }>} samples @param {number} [from]
 */
export function heapTrend(samples, from = 0) {
  const s = samples.slice(from)
  if (s.length < 2) return { slope: null, growth: null, samples: s.length }
  const mx = s.reduce((a, p) => a + p.requests, 0) / s.length
  const my = s.reduce((a, p) => a + p.heapUsed, 0) / s.length
  let num = 0
  let den = 0
  for (const p of s) {
    num += (p.requests - mx) * (p.heapUsed - my)
    den += (p.requests - mx) ** 2
  }
  return { slope: den === 0 ? null : Math.round((num / den) * 10) / 10, growth: /** @type {{ heapUsed: number }} */ (s.at(-1)).heapUsed - /** @type {{ heapUsed: number }} */ (s[0]).heapUsed, samples: s.length }
}
