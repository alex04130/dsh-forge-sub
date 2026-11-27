// ChatGPT 常规登录流式请求的压力测试（grok-memory-leak-postmortem.md 第 4 条，chatgpt-native-wire.md 第 6.1 节）：
// 本机起一个真的 HTTP 服务，它把 zstd 请求体解压、核对请求，再慢慢地发一段很长的 SSE，客户端走开以后它也不停，直到连接被关掉。
// 跑几千个回合，大部分中途放弃：break、取消、等响应头时取消、消费方抛错、return()、拿了块就走开（既不 return() 也不取消，只能靠空闲时限收场）；
// 另有五种走「一次 DSH 请求开两次上游」的路：第一次收到确切的 zstd 400（未压缩体 > 128 KiB），不压缩重发一次，
// 再在两次之间取消、第二次等响应头时取消、第二次读到一半 break 或走开、或者读完。每次响应头都交给额度解析（不留响应对象）。
// 断言：每个被放弃的请求，连接都很快被客户端关掉（被丢下的在空闲时限之后）；两次之间取消的不发第二次；活动句柄回到基线；
// 跨回合共用的长期 AbortSignal 上没有残留监听；还握着资源的回合数回到 0；强制回收后 V8 堆、ArrayBuffer 与 external 都不随回合数增长
// （要 --expose-gc，npm test 带着；Buffer 的底层内存不在 V8 堆里，只看 heapUsed 看不见压缩后的请求体与读进来的块）。
// 重发的那几种用一百四十 KB 不好压缩的历史（压缩后仍有七十多 KB）：每回合留下一份请求体或压缩结果，几百回合就看得出来。
// 只连 127.0.0.1，不碰任何 OpenAI / ChatGPT 主机。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import zlib from 'node:zlib'
import { getEventListeners } from 'node:events'
import { randomBytes } from 'node:crypto'
import { buildRequest, streamTurn } from '../providers/chatgpt/wire.js'
import { FALLBACK_MODELS } from '../providers/chatgpt/catalog.js'
import { quotaFromHeaders } from '../providers/chatgpt/quota.js'
import { liveTurns } from '../providers/responses/turn.js'

const TURNS = 2400
const CHECKPOINT = 600
const CONCURRENCY = 16
const MODES = /** @type {const} */ ([
  'full', 'break', 'abort', 'abort-headers', 'throw', 'return-early', 'drop',
  'resend-full', 'resend-between', 'resend-headers', 'resend-break', 'resend-drop',
])
const FULL_DELTAS = 24
// 被放弃的请求，连接必须在这么久之内被客户端关掉。
const CLOSE_BOUND_MS = 1000
// 被丢下的回合的空闲时限（别的回合用 10 秒）。
const DROP_IDLE_MS = 300
// 两个检查点之间允许的内存增量：一份固定的抖动余量，加上每回合 512 字节（随回合数放大）。
const MEMORY_NOISE_BYTES = 2 * 1024 * 1024
const MEMORY_PER_TURN_BYTES = 512
// 服务端自己的保险：一个请求最多发这么久，超时算「客户端没关」。
const SERVER_CAP_MS = 15_000
const TOKEN = 'soak-access-token-' + 'c'.repeat(24)

const frame = (/** @type {unknown} */ value) => `data: ${JSON.stringify(value)}\n\n`
const CREATED = frame({ type: 'response.created', sequence_number: 0, response: { id: 'resp_soak', model: 'gpt-6.2-sol', status: 'in_progress', output: [] } })
const piece = (/** @type {number} */ n) => `第 ${n} 段：一段不算短的回答文字，带点 emoji 🚀 让它跨字节。 `
const delta = (/** @type {number} */ n) => frame({ type: 'response.output_text.delta', sequence_number: n + 1, item_id: 'msg_soak', output_index: 0, content_index: 0, delta: piece(n) })
const fullText = Array.from({ length: FULL_DELTAS }, (_, n) => piece(n)).join('')
const ITEM_DONE = frame({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_soak', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: fullText }] } })
const COMPLETED = frame({ type: 'response.completed', response: { id: 'resp_soak', model: 'gpt-6.2-sol', status: 'completed', output: [], usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 40 }, output_tokens: 50, total_tokens: 150 } } })
const RATE_HEADERS = {
  'x-codex-primary-used-percent': '12.5', 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': '1795602889',
  'x-codex-secondary-used-percent': '40', 'x-codex-secondary-window-minutes': '10080', 'x-codex-secondary-reset-at': '1796057956',
}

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
  return Object.entries(resourceCounts()).filter(([name, count]) => count > (baseline[name] ?? 0)).map(([name, count]) => `${name} ${baseline[name] ?? 0}→${count}`)
}

/**
 * 强制回收之后的三个读数：V8 堆、ArrayBuffer（Buffer、Uint8Array 的底层内存）与 external（含前者）。没有 --expose-gc 是 undefined。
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

/** @param {string} mode */
const resends = (mode) => mode.startsWith('resend-')

function startServer() {
  const records = {
    /** 每个回合服务端收到的上游请求数。 */
    requests: new Uint8Array(TURNS),
    /** 流式响应（不是 400 的那一次）被客户端关掉。 */
    closedByClient: new Uint8Array(TURNS),
    closedAt: new Float64Array(TURNS),
    /** @type {string[]} */
    problems: [],
    /** 服务端看到某回合的第 n 次请求时叫一声。 @type {Map<string, () => void>} */
    seen: new Map(),
  }
  const server = http.createServer((request, response) => {
    const turn = Number(request.headers['x-soak-turn'])
    const mode = String(request.headers['x-soak-mode'])
    const attempt = ++records.requests[turn]
    const zstd = request.headers['content-encoding'] === 'zstd'
    /** @type {Buffer[]} */
    const parts = []
    request.on('data', (part) => parts.push(part))
    request.on('error', () => { /* 客户端在上传途中走了 */ })
    let stoppedByServer = false
    /** @type {NodeJS.Timeout | undefined} */
    let timer
    const cap = setTimeout(() => {
      stoppedByServer = true
      response.destroy()
    }, SERVER_CAP_MS)
    const streaming = !(resends(mode) && attempt === 1)
    response.on('close', () => {
      clearTimeout(timer)
      clearTimeout(cap)
      if (streaming && !response.writableFinished && !stoppedByServer) {
        records.closedByClient[turn] = 1
        records.closedAt[turn] = performance.now()
      }
    })
    response.on('error', () => { /* 客户端走了以后写失败是预期的；是否关闭由 close 事件记录 */ })
    const key = turn + ':' + attempt
    const seen = records.seen.get(key)
    records.seen.delete(key)
    seen?.()
    request.on('end', () => {
      // 核对请求：解压、是 JSON、身份头是本插件自己的名字；重发的那一次不压缩。
      try {
        const raw = Buffer.concat(parts)
        const json = JSON.parse((zstd ? zlib.zstdDecompressSync(raw) : raw).toString('utf8'))
        if (json.model !== 'gpt-6.2-sol' || json.stream !== true || json.store !== false) records.problems.push(`回合 ${turn}：请求体不对`)
        if (request.headers.originator !== 'forge_subscription' || request.headers['chatgpt-account-id'] !== 'soak-account') records.problems.push(`回合 ${turn}：身份头不对`)
        if (resends(mode) && zstd !== (attempt === 1)) records.problems.push(`回合 ${turn}：第 ${attempt} 次的编码不对`)
      } catch (error) {
        records.problems.push(`回合 ${turn}：请求体读不出：${/** @type {Error} */ (error).message}`)
      }
      if (resends(mode) && attempt === 1) {
        // 后端那个确切的 zstd 400。
        clearTimeout(cap)
        response.writeHead(400, { 'content-type': 'application/json', server: 'cloudflare', ...RATE_HEADERS })
        response.end('{"detail":"Bad Request"}')
        return
      }
      // 这两种不发响应头，一直等到客户端走开。
      if (mode === 'abort-headers' || mode === 'resend-headers') return
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...RATE_HEADERS })
      response.write(CREATED)
      let sent = 0
      const pump = () => {
        if (response.destroyed) return
        if ((mode === 'full' || mode === 'resend-full') && sent >= FULL_DELTAS) {
          response.write(ITEM_DONE)
          response.end(COMPLETED)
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
  })
  return { server, records }
}

test('压力：几千个回合（大部分中途放弃，五分之二走 zstd 400 的一次重发）之后连接、句柄、监听、内部表与堆都回到原样', { timeout: 240_000 }, async (t) => {
  const { server, records } = startServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const address = /** @type {import('node:net').AddressInfo} */ (server.address())
  const row = FALLBACK_MODELS.find(model => model.id === 'gpt-6.2-sol')
  /** @param {string} text */
  const base = (text) => buildRequest({
    baseUrl: `http://127.0.0.1:${address.port}/backend-api`,
    accessToken: TOKEN,
    accountId: 'soak-account',
    accountKey: 'soak',
    model: row,
    options: { sessionId: 'session-soak', messages: [{ role: 'system', content: [{ type: 'text', text: 'You are DSH.' }], source: {} }, { role: 'user', content: [{ type: 'text', text }], source: {} }] },
  })
  const small = base('讲个长故事')
  // 未压缩 > 128 KiB（zstd 400 只在这时出现）；十六进制的随机文字，压缩后仍有一半左右（每回合的压缩结果是几十 KB 的 Buffer）。
  const large = base(randomBytes(70_000).toString('hex'))
  assert.ok(Buffer.byteLength(large.body) > 131_072)
  assert.ok(zlib.zstdCompressSync(large.body).length > 60_000)
  const shared = new AbortController()
  const abandonedAt = new Float64Array(TURNS)
  /** @type {string[]} */
  const problems = []
  /** @type {unknown[]} */
  const cleanupFailures = []
  const outcome = Object.fromEntries(MODES.map(mode => [mode, 0]))
  let headerReadings = 0
  const mark = (/** @type {number} */ turn) => { abandonedAt[turn] = performance.now() }

  /** @param {number} turn */
  async function runTurn(turn) {
    const mode = MODES[turn % MODES.length]
    const template = resends(mode) ? large : small
    const request = { ...template, headers: { ...template.headers, 'x-soak-turn': String(turn), 'x-soak-mode': mode } }
    const own = mode === 'abort' || mode === 'abort-headers' || mode === 'resend-between' || mode === 'resend-headers' ? new AbortController() : undefined
    const signal = own?.signal ?? shared.signal
    const stream = streamTurn({
      request,
      signal,
      idleTimeoutMs: mode === 'drop' || mode === 'resend-drop' ? DROP_IDLE_MS : 10_000,
      report: (error) => cleanupFailures.push(error),
      onResponseHeaders: (status, headers) => {
        if (quotaFromHeaders(headers) !== null) headerReadings++
        // 两次请求之间取消：第一次的 400 一到就走。
        if (mode === 'resend-between' && status === 400) {
          mark(turn)
          own?.abort()
        }
      },
    })
    let count = 0
    try {
      switch (mode) {
        case 'full': case 'resend-full': {
          /** @type {any} */
          let last
          let text = ''
          for await (const chunk of stream) {
            last = chunk
            if (chunk.type === 'block-end' && chunk.block.type === 'text') text = chunk.block.text
          }
          if (last?.type !== 'finish' || last.reason.kind !== 'stop' || text !== fullText) problems.push(`回合 ${turn}：没有正常结束`)
          break
        }
        case 'break': case 'resend-break':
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
        case 'abort-headers': case 'resend-headers': {
          const seen = new Promise(resolve => records.seen.set(turn + ':' + (mode === 'resend-headers' ? 2 : 1), () => resolve(undefined)))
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
        case 'resend-between':
          try {
            for await (const _ of stream) problems.push(`回合 ${turn}：两次之间取消了却收到了块`)
            problems.push(`回合 ${turn}：两次之间取消后没有报错`)
          } catch (error) {
            if (/** @type {any} */ (error).code !== 'ABORTED') throw error
          }
          break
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
        case 'drop': case 'resend-drop': {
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

  /** 等这一段里每个被放弃的流式请求在服务端看到连接关闭。@param {number} from @param {number} to */
  async function awaitCloses(from, to) {
    const deadline = performance.now() + DROP_IDLE_MS + CLOSE_BOUND_MS + 500
    while (performance.now() < deadline) {
      let open = 0
      for (let turn = from; turn < to; turn++) if (expectsClose(MODES[turn % MODES.length]) && records.closedAt[turn] === 0) open++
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
  // 每批跑完、还没强制回收时就看监听（undici 挂在信号上的监听要等 GC 才摘，回收以后再看就看不出来了）；被丢下的回合要等空闲时限，所以在连接都关掉之后看。
  const sharedListeners = []
  const live = []
  await runRange(0, CHECKPOINT)
  await awaitCloses(0, CHECKPOINT)
  sharedListeners.push(getEventListeners(shared.signal, 'abort').length)
  live.push(liveTurns())
  await quiesce(baselineResources)
  const memoryAtCheckpoint = await settledMemory()
  await runRange(CHECKPOINT, TURNS)
  await awaitCloses(CHECKPOINT, TURNS)
  sharedListeners.push(getEventListeners(shared.signal, 'abort').length)
  live.push(liveTurns())
  const leftover = await quiesce(baselineResources)
  const memoryAtEnd = await settledMemory()
  const elapsed = performance.now() - started

  /** @type {number[]} */
  const latencies = []
  /** 被丢下的回合：从丢下到连接关闭（含空闲时限）。 @type {number[]} */
  const dropLatencies = []
  /** @type {string[]} */
  const unclosed = []
  /** @type {string[]} */
  const wrongCounts = []
  let upstream = 0
  for (let turn = 0; turn < TURNS; turn++) {
    const mode = MODES[turn % MODES.length]
    upstream += records.requests[turn]
    // 每回合的上游请求数：不重发的一次；重发的两次；两次之间取消的只有一次（不发第二次）。
    const expected = !resends(mode) || mode === 'resend-between' ? 1 : 2
    if (records.requests[turn] !== expected) wrongCounts.push(`${turn}(${mode}) ${records.requests[turn]}≠${expected}`)
    if (!expectsClose(mode)) continue
    if (records.closedByClient[turn] !== 1) unclosed.push(`${turn}(${mode})`)
    else (mode === 'drop' || mode === 'resend-drop' ? dropLatencies : latencies).push(records.closedAt[turn] - abandonedAt[turn])
  }
  latencies.sort((a, b) => a - b)
  dropLatencies.sort((a, b) => a - b)
  const percentile = (/** @type {number} */ p) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))]
  t.diagnostic(`回合 ${TURNS}，上游请求 ${upstream}，并发 ${CONCURRENCY}，用时 ${(elapsed / 1000).toFixed(1)} 秒；各模式完成数 ${JSON.stringify(outcome)}`)
  t.diagnostic(`被放弃的 ${latencies.length} 个流：连接关闭延迟 p50 ${percentile(0.5)?.toFixed(2)} ms，p99 ${percentile(0.99)?.toFixed(2)} ms，最大 ${latencies.at(-1)?.toFixed(2)} ms；被丢下的 ${dropLatencies.length} 个：空闲时限 ${DROP_IDLE_MS} ms 之后关闭，最大 ${dropLatencies.at(-1)?.toFixed(0)} ms`)
  t.diagnostic(`响应头里读到额度 ${headerReadings} 次；还握着资源的回合数 ${JSON.stringify(live)}；共用信号上的监听 ${JSON.stringify(sharedListeners)}`)
  const memoryLimit = MEMORY_NOISE_BYTES + MEMORY_PER_TURN_BYTES * (TURNS - CHECKPOINT)
  if (memoryAtCheckpoint !== undefined && memoryAtEnd !== undefined) {
    const line = (/** @type {'heapUsed' | 'arrayBuffers' | 'external'} */ key) => `${key} ${(memoryAtCheckpoint[key] / 1048576).toFixed(2)} → ${(memoryAtEnd[key] / 1048576).toFixed(2)} MiB（每回合 ${((memoryAtEnd[key] - memoryAtCheckpoint[key]) / (TURNS - CHECKPOINT)).toFixed(0)} B）`
    t.diagnostic(`强制回收后，${CHECKPOINT} → ${TURNS} 回合：${line('heapUsed')}；${line('arrayBuffers')}；${line('external')}；上限 ${(memoryLimit / 1048576).toFixed(2)} MiB`)
  }

  await new Promise(resolve => server.close(() => resolve(undefined)))

  assert.deepEqual(problems.slice(0, 10), [])
  assert.deepEqual(records.problems.slice(0, 10), [], '服务端核对请求')
  assert.deepEqual(cleanupFailures, [], '收尾步骤不应失败')
  assert.deepEqual(wrongCounts.slice(0, 10), [], '每回合的上游请求数（重发恰好一次，两次之间取消的不发第二次）')
  assert.deepEqual(unclosed.slice(0, 10), [], '每个被放弃的流，连接都要被客户端关掉')
  assert.ok((latencies.at(-1) ?? 0) < CLOSE_BOUND_MS, `最慢的一个过了 ${latencies.at(-1)} ms 才关`)
  assert.ok(dropLatencies.length > 0 && (dropLatencies.at(-1) ?? 0) < DROP_IDLE_MS + CLOSE_BOUND_MS, `被丢下的回合最慢过了 ${dropLatencies.at(-1)} ms 才关`)
  assert.deepEqual(leftover, [], '活动句柄回到基线')
  assert.deepEqual(sharedListeners, [0, 0], '共用的长期信号上没有残留监听（不靠 GC）')
  assert.deepEqual(live, [0, 0], '还握着资源的回合数回到 0')
  assert.equal(getEventListeners(shared.signal, 'abort').length, 0)
  // 等响应头时取消的那一次没有响应头可读。
  const headless = Array.from({ length: TURNS }, (_, turn) => MODES[turn % MODES.length]).filter(mode => mode === 'abort-headers' || mode === 'resend-headers').length
  assert.equal(headerReadings, upstream - headless, '每次到了的上游响应头都交给了额度解析')
  for (const [index, mode] of MODES.entries()) assert.equal(outcome[mode], Math.ceil((TURNS - index) / MODES.length), mode)

  await t.test('强制回收后 V8 堆、ArrayBuffer、external 都不随回合数增长', { skip: memoryAtCheckpoint === undefined ? '没有 --expose-gc，跳过内存检查（npm test 会带上它）' : false }, () => {
    for (const key of /** @type {const} */ (['heapUsed', 'arrayBuffers', 'external'])) {
      const grew = /** @type {any} */ (memoryAtEnd)[key] - /** @type {any} */ (memoryAtCheckpoint)[key]
      assert.ok(grew < memoryLimit, `${key}：${CHECKPOINT} 回合后 ${/** @type {any} */ (memoryAtCheckpoint)[key]}，${TURNS} 回合后 ${/** @type {any} */ (memoryAtEnd)[key]}，多了 ${grew}，上限 ${memoryLimit}`)
    }
  })
})

/** 这种模式的流式响应应当由客户端关掉（完整读完的、和两次之间就走了的没有要关的流）。 @param {string} mode */
function expectsClose(mode) {
  return mode !== 'full' && mode !== 'resend-full' && mode !== 'resend-between'
}
