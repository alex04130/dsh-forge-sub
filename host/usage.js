// @ts-check
// host/usage：从装上那天起记的用量（models-page-plan 2.6）。包住 DSH 的 llm/stream，所有路由都记，DSH 自带的也算。
//
// 只记次数与 token：日期（本机）× 路由/模型。不记内容、会话号、账号，也不估价钱。一次＝DSH 向一条路由发起的一次模型调用：
// DSH 自己的重试、会话标题这类辅助请求各算一次；本模块在一次调用里换号重发只算一次。
//   calls       全部次数（含失败、取消的）
//   failed      以错误结束的（取消不算）
//   noUsage     没失败（含取消的）、但上游没报 token 的：没有 usage 块，或块里的几项全是 0（DSH 的 pi 适配器总交一个 usage 块，
//               上游没报时里面是初始的 0）。页上不能把它们当成 0
//   input 等    照 DSH 的 TokenUsage 原样相加；input 不含缓存，缓存读、写另记
//
// 记录出任何错都不影响流：块原样转交，消费者提前停时把 return() 传下去。
// 先在内存里攒，约 5 秒落一次盘（usage.json，留 90 天）。几个 DSH 进程共用一个状态目录：落盘时拿锁、重读文件、把自己这一段的增量加上去，不整份盖。
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const FLUSH_MS = 5_000
const KEEP_DAYS = 90
/** 锁放了这么久还在，就是拿着它的进程死了。 */
const STALE_LOCK_MS = 10_000
const LOCK_WAIT_MS = 3_000
const LOCK_STEP_MS = 25
const DAY_MS = 24 * 60 * 60_000
/** 一次调用要加的几项；token 的四加一项对应 DSH TokenUsage 的键。 */
const TOKENS = Object.freeze({ input: 'inputTokens', output: 'outputTokens', cacheRead: 'cacheReadTokens', cacheWrite: 'cacheWriteTokens', reasoning: 'reasoningTokens' })
export const USAGE_FIELDS = Object.freeze(['calls', 'failed', 'noUsage', ...Object.keys(TOKENS)])

/**
 * @typedef {Record<string, number>} UsageCounts  USAGE_FIELDS 那几项；没有的键是 0
 * @typedef {Record<string, Record<string, UsageCounts>>} UsageDays  日期 → 路由/模型 → 计数
 * @typedef {{ version: 1, since: number, days: UsageDays }} UsageFile  since：记下第一次的时刻
 */

/** @param {unknown} value @returns {value is Record<string, any>} */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
/** @param {unknown} value */
const count = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
/** 上游报了 token 没有：一次真的调用不会输入、输出、缓存全是 0。 @param {Record<string, any> | null} tokens */
const reported = (tokens) => tokens !== null && [TOKENS.input, TOKENS.output, TOKENS.cacheRead, TOKENS.cacheWrite].some((key) => count(tokens[key]) > 0)

/** 本机日期 YYYY-MM-DD。 @param {number} at */
export function dayOf(at) {
  const date = new Date(at)
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
}
/** 从今天往回数 days 天（含今天）的头一天。 @param {number} at @param {number} days */
function firstDay(at, days) {
  const date = new Date(at)
  date.setHours(12, 0, 0, 0)
  date.setDate(date.getDate() - (days - 1))
  return dayOf(date.getTime())
}

/** 把 more 加进 into（改 into）。认不出的行、不是数的值不加。 @param {UsageDays} into @param {unknown} more */
function addDays(into, more) {
  if (!isObject(more)) return
  for (const [day, rows] of Object.entries(more)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !isObject(rows)) continue
    const target = (into[day] ??= Object.create(null))
    for (const [key, counts] of Object.entries(rows)) {
      if (!isObject(counts)) continue
      const row = (target[key] ??= {})
      for (const field of USAGE_FIELDS) if (count(counts[field]) > 0) row[field] = count(row[field]) + count(counts[field])
    }
  }
}

/**
 * @param {{ file: string, now?: () => number, flushMs?: number, logger?: { warn: (...args: unknown[]) => void } }} options
 */
export function createUsage(options) {
  const now = options.now ?? Date.now
  const { file } = options
  const lock = file + '.lock'
  /** 还没落盘的增量。 @type {UsageDays} */
  let pending = {}
  /** 增量里最早那一次的时刻。 @type {number | null} */
  let since = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null
  /** 落盘一次一次来。 @type {Promise<void>} */
  let tail = Promise.resolve()
  let warned = false
  let seq = 0

  /** @param {string} step @param {unknown} error */
  const report = (step, error) => {
    try {
      if (!warned) options.logger?.warn('forge-subscription: 用量统计' + step + '失败（不影响模型调用）', error)
    } catch { /* 日志也写不了 */ }
    warned = true
  }

  /** @returns {Promise<UsageFile | null>} 没有是 null；读得出但认不出的改名留底，从头记 */
  async function load() {
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'ENOENT') return null
      throw error
    }
    try {
      const value = JSON.parse(text)
      if (!isObject(value) || !isObject(value.days) || typeof value.since !== 'number') throw new TypeError('内容不符合预期的结构')
      return /** @type {UsageFile} */ (value)
    } catch (error) {
      await rename(file, file + '.corrupt-' + now())
      report('的文件读不出来，已改名留底、从头记；上一份', error)
      return null
    }
  }

  /** 拿着锁做一件事。别的进程拿着就等，等过头抛。 @param {() => Promise<void>} act */
  async function locked(act) {
    await mkdir(dirname(file), { recursive: true })
    const deadline = Date.now() + LOCK_WAIT_MS
    for (;;) {
      try {
        await (await open(lock, 'wx', 0o600)).close()
        break
      } catch (error) {
        if (/** @type {any} */ (error)?.code !== 'EEXIST') throw error
        const held = await stat(lock).catch(() => null)
        if (held !== null && Date.now() - held.mtimeMs > STALE_LOCK_MS) {
          await rm(lock, { force: true })
          continue
        }
        if (Date.now() > deadline) throw new Error('等不到 usage.json 的锁')
        await new Promise((resolve) => setTimeout(resolve, LOCK_STEP_MS))
      }
    }
    try {
      await act()
    } finally {
      await rm(lock, { force: true })
    }
  }

  async function write() {
    if (since === null) return
    const batch = { days: pending, since }
    pending = {}
    since = null
    try {
      await locked(async () => {
        const stored = await load()
        /** @type {UsageDays} */
        const days = {}
        addDays(days, stored?.days)
        addDays(days, batch.days)
        const oldest = firstDay(now(), KEEP_DAYS)
        for (const day of Object.keys(days)) if (day < oldest) delete days[day]
        const tmp = file + '.tmp-' + process.pid + '-' + (seq += 1)
        await writeFile(tmp, JSON.stringify({ version: 1, since: Math.min(stored?.since ?? batch.since, batch.since), days }) + '\n', { mode: 0o600 })
        await rename(tmp, file)
      })
    } catch (error) {
      // 没写成：退回去，下一次一起写
      addDays(pending, batch.days)
      since = since === null ? batch.since : Math.min(since, batch.since)
      report('写盘', error)
    }
  }

  /** 现在就落盘（插件卸载时也调）。从不抛。 */
  function flush() {
    if (timer !== null) clearTimeout(timer)
    timer = null
    tail = tail.then(write)
    return tail
  }

  /**
   * 记一次。
   * @param {{ route: unknown, model: unknown }} call @param {'done' | 'failed' | 'aborted'} outcome @param {unknown} usage 上游报的 TokenUsage（没报是 null）
   */
  function record(call, outcome, usage) {
    const at = now()
    const tokens = isObject(usage) ? usage : null
    const counts = {
      calls: 1,
      failed: outcome === 'failed' ? 1 : 0,
      noUsage: outcome !== 'failed' && !reported(tokens) ? 1 : 0,
      ...Object.fromEntries(Object.entries(TOKENS).map(([field, key]) => [field, tokens?.[key]])),
    }
    addDays(pending, { [dayOf(at)]: { [String(call.route) + '/' + String(call.model)]: counts } })
    since ??= at
    if (timer === null) {
      timer = setTimeout(() => { timer = null; void flush() }, options.flushMs ?? FLUSH_MS)
      timer.unref?.()
    }
  }

  return {
    /**
     * 包住一次 llm/stream：块照样原样转交，看到 finish（或没到 finish 就停了、断了）记一次。没人来拉就不开始、也不记。
     * @template C @param {unknown} request DSH 的 GenerateOptions @param {AsyncIterable<C>} stream @returns {AsyncGenerator<C, void, undefined>}
     */
    async* watch(request, stream) {
      /** @type {unknown} */
      let usage = null
      /** 没走到 finish 就停了的是消费者走开（取消）。 @type {'done' | 'failed' | 'aborted'} */
      let outcome = 'aborted'
      let recorded = false
      const settle = () => {
        if (recorded) return
        recorded = true
        try {
          const { provider, model } = /** @type {any} */ (request)
          record({ route: provider, model }, outcome, usage)
        } catch (error) {
          report('记录', error)
        }
      }
      try {
        for await (const chunk of stream) {
          const seen = /** @type {any} */ (chunk)
          if (seen?.type === 'usage') usage = seen.usage
          else if (seen?.type === 'finish') {
            outcome = seen.reason?.kind === 'error' ? 'failed' : seen.reason?.kind === 'aborted' ? 'aborted' : 'done'
            settle()
          }
          yield chunk
        }
      } catch (error) {
        outcome = 'failed'
        throw error
      } finally {
        settle()
      }
    },
    /**
     * 最近几天（含今天）的合计，每个「路由/模型」一行。since 是开始记的时刻，一次都没记过是 null。
     * @param {number} days
     * @returns {Promise<{ since: number | null, days: number, from: string, rows: Array<{ route: string, model: string } & UsageCounts> }>}
     */
    async read(days) {
      // 先把攒着的落盘，别的进程记的也在文件里；没写成的还在 pending 里
      await flush()
      const stored = await load()
      /** @type {UsageDays} */
      const all = {}
      for (const part of [stored?.days, pending]) addDays(all, part)
      const from = firstDay(now(), days)
      /** @type {UsageDays} */
      const total = {}
      for (const [day, rows] of Object.entries(all)) if (day >= from) addDays(total, { '0000-00-00': rows })
      const starts = [stored?.since, since].filter((at) => typeof at === 'number')
      return {
        // 只留 90 天：更早开始的，数只从留着的头一天算起
        since: starts.length === 0 ? null : Math.max(Math.min(...starts), now() - KEEP_DAYS * DAY_MS),
        days,
        from,
        rows: Object.entries(total['0000-00-00'] ?? {}).map(([key, counts]) => {
          const cut = key.indexOf('/')
          return /** @type {any} */ ({ route: key.slice(0, cut), model: key.slice(cut + 1), ...Object.fromEntries(USAGE_FIELDS.map((field) => [field, count(counts[field])])) })
        }),
      }
    },
    flush,
  }
}
