// Grok 流式请求的压力测试（grok-memory-leak-postmortem.md 第 4 条）：本机起一个真的 HTTP 服务，慢慢地发一段很长的 SSE，
// 客户端走开以后它也不停，直到连接被关掉；对它跑几千个回合，其中大部分中途放弃（有一种是拿了块就走开、既不 return() 也不取消，
// 只能靠空闲时限收场）。断言：每个被放弃的请求，连接都很快被客户端关掉（被丢下的在空闲时限之后）；
// 活动句柄回到基线；跨回合共用的长期 AbortSignal 上没有残留监听；强制回收后堆不随回合数增长（要 --expose-gc，npm test 带着）。
// 只连 127.0.0.1，不碰任何 xAI 主机。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { getEventListeners } from 'node:events'
import { buildRequest, streamTurn } from '../providers/grok/wire.js'

const TURNS = 2000
const CHECKPOINT = 500
const CONCURRENCY = 16
const MODES = /** @type {const} */ (['full', 'break', 'abort', 'abort-headers', 'throw', 'return-early', 'drop'])
const FULL_DELTAS = 24
// 被放弃的请求，连接必须在这么久之内被客户端关掉。
const CLOSE_BOUND_MS = 1000
// 被丢下的回合的空闲时限（别的回合用 10 秒）。
const DROP_IDLE_MS = 300
// 两个检查点之间允许的堆增量（固定值，不随回合数放大）。
const HEAP_TOLERANCE_BYTES = 4 * 1024 * 1024
// 服务端自己的保险：一个请求最多发这么久，超时算「客户端没关」。
const SERVER_CAP_MS = 15_000

const frame = (/** @type {unknown} */ value) => `data: ${JSON.stringify(value)}\n\n`
const CREATED = frame({ type: 'response.created', sequence_number: 0, response: { id: 'resp_soak', model: 'grok-4.6', status: 'in_progress', output: [] } })
const delta = (/** @type {number} */ n) => frame({ type: 'response.output_text.delta', sequence_number: n + 1, item_id: 'msg_soak', output_index: 0, content_index: 0, delta: `第 ${n} 段：一段不算短的回答文字，带点 emoji 🚀 让它跨字节。 ` })
const fullText = Array.from({ length: FULL_DELTAS }, (_, n) => `第 ${n} 段：一段不算短的回答文字，带点 emoji 🚀 让它跨字节。 `).join('')
const COMPLETED = frame({ type: 'response.completed', sequence_number: FULL_DELTAS + 1, response: { id: 'resp_soak', model: 'grok-4.6', status: 'completed', output: [{ type: 'message', id: 'msg_soak', role: 'assistant', content: [{ type: 'output_text', text: fullText }] }], usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } } })

/** @param {number} ms */
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

function resourceCounts() {
  /** @type {Record<string, number>} */
  const counts = {}
  for (const name of process.getActiveResourcesInfo()) counts[name] = (counts[name] ?? 0) + 1
  return counts
}

/** @param {Record<string, number>} baseline */
function exceedsBaseline(baseline) {
  const now = resourceCounts()
  return Object.entries(now).filter(([name, count]) => count > (baseline[name] ?? 0)).map(([name, count]) => `${name} ${baseline[name] ?? 0}→${count}`)
}

/**
 * 强制回收之后的三个读数：V8 堆、ArrayBuffer（Buffer、Uint8Array 的底层内存）与 external（含前者）。
 * 只看 heapUsed 看不见读进来的块这类不在 V8 堆里的内存。没有 --expose-gc 是 undefined。
 * @returns {Promise<{ heapUsed: number, arrayBuffers: number, external: number } | undefined>}
 */
async function settledMemory() {
  const gc = /** @type {(() => void) | undefined} */ (globalThis.gc)
  if (gc === undefined) return undefined
  for (let round = 0; round < 6; round++) {
    gc()
    await sleep(15)
  }
  const { heapUsed, arrayBuffers, external } = process.memoryUsage()
  return { heapUsed, arrayBuffers, external }
}

function startServer() {
  const records = {
    served: new Uint8Array(TURNS),
    closedByClient: new Uint8Array(TURNS),
    closedAt: new Float64Array(TURNS),
    /** @type {Map<number, () => void>} */
    seen: new Map(),
  }
  const server = http.createServer((request, response) => {
    const turn = Number(request.headers['x-soak-turn'])
    const mode = String(request.headers['x-soak-mode'])
    request.resume()
    records.served[turn] = 1
    let stoppedByServer = false
    /** @type {NodeJS.Timeout | undefined} */
    let timer
    const cap = setTimeout(() => {
      stoppedByServer = true
      response.destroy()
    }, SERVER_CAP_MS)
    response.on('close', () => {
      clearTimeout(timer)
      clearTimeout(cap)
      if (!response.writableFinished && !stoppedByServer) {
        records.closedByClient[turn] = 1
        records.closedAt[turn] = performance.now()
      }
    })
    response.on('error', () => { /* 客户端走了以后写失败是预期的；是否关闭由 close 事件记录 */ })
    const seen = records.seen.get(turn)
    records.seen.delete(turn)
    seen?.()
    // 这一种不发响应头，一直等到客户端走开。
    if (mode === 'abort-headers') return
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    response.write(CREATED)
    let sent = 0
    // 每个计时器周期一帧。
    const pump = () => {
      if (response.destroyed) return
      if (mode === 'full' && sent >= FULL_DELTAS) {
        response.write(COMPLETED)
        response.end('data: [DONE]\n\n')
        clearTimeout(cap)
        return
      }
      // 其余几种永远发下去：客户端走了也不停，直到连接被关掉。
      if (!response.write(delta(sent++))) {
        response.once('drain', () => { timer = setTimeout(pump, 1) })
        return
      }
      timer = setTimeout(pump, 1)
    }
    pump()
  })
  return { server, records }
}

test('压力：几千个回合（大部分中途放弃）之后连接、句柄、监听与堆都回到原样', { timeout: 120_000 }, async (t) => {
  const { server, records } = startServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const address = /** @type {import('node:net').AddressInfo} */ (server.address())
  const base = buildRequest({
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    accessToken: 'soak-test-token',
    model: { id: 'grok-4.6' },
    options: { messages: [{ role: 'user', content: [{ type: 'text', text: '讲个长故事' }] }] },
  })
  const shared = new AbortController()
  const abandonedAt = new Float64Array(TURNS)
  /** @type {string[]} */
  const problems = []
  /** @type {unknown[]} */
  const cleanupFailures = []
  const outcome = Object.fromEntries(MODES.map(mode => [mode, 0]))
  const mark = (/** @type {number} */ turn) => { abandonedAt[turn] = performance.now() }

  /** @param {number} turn */
  async function runTurn(turn) {
    const mode = MODES[turn % MODES.length]
    const request = { ...base, headers: { ...base.headers, 'x-soak-turn': String(turn), 'x-soak-mode': mode } }
    const own = mode === 'abort' || mode === 'abort-headers' ? new AbortController() : undefined
    const signal = own?.signal ?? shared.signal
    const stream = streamTurn({ request, signal, idleTimeoutMs: mode === 'drop' ? DROP_IDLE_MS : 10_000, report: (error) => cleanupFailures.push(error) })
    let count = 0
    try {
      switch (mode) {
        case 'full': {
          /** @type {any} */
          let last
          for await (const chunk of stream) last = chunk
          if (last?.type !== 'finish' || last.reason.kind !== 'stop') problems.push(`回合 ${turn}：没有正常结束`)
          break
        }
        case 'break':
          for await (const _ of stream) {
            if (++count === 3) {
              mark(turn)
              break
            }
          }
          break
        case 'abort':
          try {
            for await (const _ of stream) {
              if (++count === 3) {
                mark(turn)
                own?.abort()
              }
            }
            problems.push(`回合 ${turn}：取消后流没有报错`)
          } catch (error) {
            if (/** @type {any} */ (error).code !== 'ABORTED') throw error
          }
          break
        case 'abort-headers': {
          const seen = new Promise(resolve => records.seen.set(turn, () => resolve(undefined)))
          const running = (async () => {
            for await (const _ of stream) problems.push(`回合 ${turn}：没有响应头却收到了块`)
          })()
          await seen
          mark(turn)
          own?.abort()
          await running.then(() => problems.push(`回合 ${turn}：取消后没有报错`), (error) => {
            if (error.code !== 'ABORTED') throw error
          })
          break
        }
        case 'throw':
          try {
            for await (const _ of stream) {
              if (++count === 3) {
                mark(turn)
                throw new Error('消费方出错')
              }
            }
          } catch (error) {
            if (/** @type {Error} */ (error).message !== '消费方出错') throw error
          }
          break
        case 'return-early': {
          const iterator = stream[Symbol.asyncIterator]()
          const first = await iterator.next()
          if (first.value?.type !== 'block-start') problems.push(`回合 ${turn}：第一个块不对`)
          mark(turn)
          await iterator.return(undefined)
          break
        }
        case 'drop': {
          // 拿了第一块就把迭代器丢下：既不 return() 也不取消。
          const first = await stream[Symbol.asyncIterator]().next()
          if (first.value?.type !== 'block-start') problems.push(`回合 ${turn}：第一个块不对`)
          mark(turn)
          break
        }
      }
      outcome[mode]++
    } catch (error) {
      problems.push(`回合 ${turn}（${mode}）：${/** @type {Error} */ (error).message}`)
    }
    if (own !== undefined && getEventListeners(own.signal, 'abort').length !== 0) problems.push(`回合 ${turn}：自己的信号上还挂着监听`)
  }

  /** @param {number} from @param {number} to */
  async function runRange(from, to) {
    let next = from
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (next < to) await runTurn(next++)
    }))
  }

  /** 等这一段里每个被放弃的请求在服务端看到连接关闭（最多等 CLOSE_BOUND_MS 再加一点）。@param {number} from @param {number} to */
  async function awaitCloses(from, to) {
    const deadline = performance.now() + DROP_IDLE_MS + CLOSE_BOUND_MS + 500
    while (performance.now() < deadline) {
      let open = 0
      for (let turn = from; turn < to; turn++) if (MODES[turn % MODES.length] !== 'full' && records.closedAt[turn] === 0) open++
      if (open === 0) return
      await sleep(10)
    }
  }

  /** 关掉服务端剩下的连接（只剩完整读完、留在连接池里的），等句柄回到基线。@param {Record<string, number>} baseline */
  async function quiesce(baseline) {
    server.closeAllConnections()
    const deadline = performance.now() + 5000
    while (exceedsBaseline(baseline).length > 0 && performance.now() < deadline) await sleep(20)
    return exceedsBaseline(baseline)
  }

  const baselineResources = resourceCounts()
  const started = performance.now()
  // 每批跑完、还没强制回收时就看监听：undici 挂在信号上的监听要等 GC 才摘，回收以后再看就看不出来了。
  // 被丢下的回合要等空闲时限到了才摘，所以在连接都关掉之后看。
  const sharedListeners = []
  await runRange(0, CHECKPOINT)
  await awaitCloses(0, CHECKPOINT)
  sharedListeners.push(getEventListeners(shared.signal, 'abort').length)
  await quiesce(baselineResources)
  const heapAtCheckpoint = await settledMemory()
  await runRange(CHECKPOINT, TURNS)
  await awaitCloses(CHECKPOINT, TURNS)
  sharedListeners.push(getEventListeners(shared.signal, 'abort').length)
  const leftover = await quiesce(baselineResources)
  const heapAtEnd = await settledMemory()
  const elapsed = performance.now() - started

  /** @type {number[]} */
  const latencies = []
  /** 被丢下的回合：从丢下到连接关闭（含空闲时限）。 @type {number[]} */
  const dropLatencies = []
  /** @type {string[]} */
  const unclosed = []
  for (let turn = 0; turn < TURNS; turn++) {
    if (records.served[turn] !== 1) {
      problems.push(`回合 ${turn}：服务端没收到请求`)
      continue
    }
    const mode = MODES[turn % MODES.length]
    if (mode === 'full') continue
    if (records.closedByClient[turn] !== 1) unclosed.push(String(turn))
    else (mode === 'drop' ? dropLatencies : latencies).push(records.closedAt[turn] - abandonedAt[turn])
  }
  latencies.sort((a, b) => a - b)
  dropLatencies.sort((a, b) => a - b)
  const percentile = (/** @type {number} */ p) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))]
  t.diagnostic(`回合 ${TURNS}，并发 ${CONCURRENCY}，用时 ${(elapsed / 1000).toFixed(1)} 秒；各模式完成数 ${JSON.stringify(outcome)}`)
  t.diagnostic(`被放弃的 ${latencies.length} 个请求：连接关闭延迟 p50 ${percentile(0.5)?.toFixed(2)} ms，p99 ${percentile(0.99)?.toFixed(2)} ms，最大 ${latencies.at(-1)?.toFixed(2)} ms；被丢下的 ${dropLatencies.length} 个：空闲时限 ${DROP_IDLE_MS} ms 之后关闭，最大 ${dropLatencies.at(-1)?.toFixed(0)} ms`)
  if (heapAtCheckpoint !== undefined && heapAtEnd !== undefined) {
    const line = (/** @type {'heapUsed' | 'arrayBuffers' | 'external'} */ key) => `${key} ${(heapAtCheckpoint[key] / 1048576).toFixed(2)} → ${(heapAtEnd[key] / 1048576).toFixed(2)} MiB（差 ${((heapAtEnd[key] - heapAtCheckpoint[key]) / 1024).toFixed(0)} KiB）`
    t.diagnostic(`强制回收后，${CHECKPOINT} → ${TURNS} 回合：${line('heapUsed')}；${line('arrayBuffers')}；${line('external')}`)
  }

  await new Promise(resolve => server.close(() => resolve(undefined)))

  assert.deepEqual(problems.slice(0, 10), [])
  assert.deepEqual(cleanupFailures, [], '收尾步骤不应失败')
  assert.deepEqual(unclosed.slice(0, 10), [], '每个被放弃的请求，连接都要被客户端关掉')
  assert.ok((latencies.at(-1) ?? 0) < CLOSE_BOUND_MS, `最慢的一个过了 ${latencies.at(-1)} ms 才关`)
  assert.ok(dropLatencies.length > 0 && (dropLatencies.at(-1) ?? 0) < DROP_IDLE_MS + CLOSE_BOUND_MS, `被丢下的回合最慢过了 ${dropLatencies.at(-1)} ms 才关`)
  assert.deepEqual(leftover, [], '活动句柄回到基线')
  assert.deepEqual(sharedListeners, [0, 0], '共用的长期信号上没有残留监听（不靠 GC）')
  assert.equal(getEventListeners(shared.signal, 'abort').length, 0)
  for (const [index, mode] of MODES.entries()) assert.equal(outcome[mode], Math.ceil((TURNS - index) / MODES.length), mode)

  await t.test('强制回收后 V8 堆、ArrayBuffer、external 都不随回合数增长', { skip: heapAtCheckpoint === undefined ? '没有 --expose-gc，跳过内存检查（npm test 会带上它）' : false }, () => {
    for (const key of /** @type {const} */ (['heapUsed', 'arrayBuffers', 'external'])) {
      const grew = /** @type {any} */ (heapAtEnd)[key] - /** @type {any} */ (heapAtCheckpoint)[key]
      assert.ok(grew < HEAP_TOLERANCE_BYTES, `${key}：${CHECKPOINT} 回合后 ${/** @type {any} */ (heapAtCheckpoint)[key]}，${TURNS} 回合后 ${/** @type {any} */ (heapAtEnd)[key]}，多了 ${grew}`)
    }
  })
})
