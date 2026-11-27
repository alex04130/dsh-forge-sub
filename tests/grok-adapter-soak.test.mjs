// 模型路由 forge-grok 的压力测试（grok-memory-leak-postmortem.md 第 4 条，走完整条路：选号 → 令牌 → 目录行 → wire）。
// 本机起一个真的 HTTP 服务充当代理与令牌接口，慢慢地发一段很长的 SSE，客户端走开以后它也不停，直到连接被关掉；
// 跑一千多个回合，大部分中途放弃，其中一种是拿了块就走开、既不 return() 也不取消（只能靠空闲时限收场）。
// 每个回合带自己的会话 id（比游标上限多）；令牌一直处在提前刷新的区间里，后台刷新几乎每一步都在跑（refresh token 一次性）；
// prepareCall 与 stream 都带同一个长期信号。
// 断言：被放弃的请求连接都按时关掉；每次选号都释放了；选号、令牌、目录各张内部表的大小不随回合数增长；
// 活动句柄回到基线；共用的长期信号上没有残留监听；强制回收后堆不随回合数增长。只连 127.0.0.1。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { getEventListeners } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createService } from '../host/service.js'
import { normalizeConfig } from '../host/config.js'
import { openState, upsertDiscovered } from '../store/state.js'
import { accountIdFor } from '../core/ids.js'
import { buildBundle, createGrokProvider, GROK_ROUTE } from '../providers/grok/index.js'

const TURNS = 1200
const CHECKPOINT = 300
const CONCURRENCY = 12
const MODES = /** @type {const} */ (['full', 'break', 'abort', 'abort-headers', 'throw', 'return-early', 'drop'])
const FULL_DELTAS = 16
const CLOSE_BOUND_MS = 1000
// 拿了块就走开的回合只能等空闲时限收场：时限设短，好让它们在测试里收得完。
const IDLE_TIMEOUT_MS = 1500
// 会话 id 的个数，比选号的游标上限（500）多。
const SESSIONS = 700
const HEAP_TOLERANCE_BYTES = 4 * 1024 * 1024
const SERVER_CAP_MS = 15_000
const TOKEN = 'soak-access-token-' + 'a'.repeat(24)
const REFRESH = 'soak-refresh-' + 'r'.repeat(24)

const frame = (/** @type {unknown} */ value) => `data: ${JSON.stringify(value)}\n\n`
const CREATED = frame({ type: 'response.created', response: { id: 'resp_soak', model: 'grok-4.6', status: 'in_progress', output: [] } })
const piece = (/** @type {number} */ n) => `第 ${n} 段：一段不算短的回答文字 🚀 `
const delta = (/** @type {number} */ n) => frame({ type: 'response.output_text.delta', item_id: 'msg_soak', output_index: 0, delta: piece(n) })
const COMPLETED = frame({ type: 'response.completed', response: { id: 'resp_soak', model: 'grok-4.6', status: 'completed', output: [{ type: 'message', id: 'msg_soak', role: 'assistant', content: [{ type: 'output_text', text: Array.from({ length: FULL_DELTAS }, (_, n) => piece(n)).join('') }] }], usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } } })

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

function startProxy() {
  const records = { served: new Uint8Array(TURNS), closedAt: new Float64Array(TURNS), /** @type {Map<number, () => void>} */ seen: new Map(), models: 0, refreshes: 0, reused: 0 }
  // 代理认这些 access token；refresh token 一次性，用过的再来就是 invalid_grant。
  const valid = new Set([TOKEN])
  const unused = new Set([REFRESH])
  let minted = 0
  const server = http.createServer((request, response) => {
    if (request.url === '/oauth2/token') {
      let form = ''
      request.setEncoding('utf8')
      request.on('data', (chunk) => { form += chunk })
      request.on('end', () => {
        const presented = new URLSearchParams(form).get('refresh_token') ?? ''
        records.refreshes++
        if (!unused.delete(presented)) { records.reused++; response.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"invalid_grant"}'); return }
        minted++
        const access = 'soak-access-' + minted + '-' + 'a'.repeat(24)
        const refresh = 'soak-refresh-' + minted + '-' + 'r'.repeat(24)
        valid.add(access)
        unused.add(refresh)
        // 新令牌的寿命仍在提前刷新的区间里（5 分钟以内）：下一步又会在后台刷新。
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: access, refresh_token: refresh, expires_in: 290, token_type: 'Bearer' }))
      })
      return
    }
    if (!valid.has(String(request.headers.authorization).replace(/^Bearer /, ''))) { response.writeHead(401).end('{"error":"bad token"}'); return }
    if (request.url === '/v1/models') {
      records.models++
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'grok-4.6', name: 'Grok 4.6', context_window: 500000, api_backend: 'responses' }] }))
      return
    }
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk) => { raw += chunk })
    request.on('end', () => {
      // 回合号与模式写在用户消息里（适配器自己组请求，不能加自定义头）。
      const [, turnText, mode] = /^turn (\d+) (\S+)$/.exec(JSON.parse(raw).input.at(-1).content) ?? []
      const turn = Number(turnText)
      records.served[turn] = 1
      let stoppedByServer = false
      /** @type {NodeJS.Timeout | undefined} */
      let timer
      const cap = setTimeout(() => { stoppedByServer = true; response.destroy() }, SERVER_CAP_MS)
      response.on('close', () => {
        clearTimeout(timer)
        clearTimeout(cap)
        if (!response.writableFinished && !stoppedByServer) records.closedAt[turn] = performance.now()
      })
      response.on('error', () => { /* 客户端走了以后写失败是预期的 */ })
      const seen = records.seen.get(turn)
      records.seen.delete(turn)
      seen?.()
      if (mode === 'abort-headers') return
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(CREATED)
      let sent = 0
      const pump = () => {
        if (response.destroyed) return
        if (mode === 'full' && sent >= FULL_DELTAS) {
          response.write(COMPLETED)
          response.end('data: [DONE]\n\n')
          clearTimeout(cap)
          return
        }
        if (!response.write(delta(sent++))) { response.once('drain', () => { timer = setTimeout(pump, 1) }); return }
        timer = setTimeout(pump, 1)
      }
      pump()
    })
  })
  return { server, records }
}

test('压力：经适配器跑一千多个回合（大部分中途放弃），连接、选号、句柄、监听与堆都回到原样', { timeout: 120_000 }, async (t) => {
  const { server, records } = startProxy()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
  const dir = await mkdtemp(join(tmpdir(), 'fsub-grok-soak-'))
  const state = await openState({ stateDir: dir })
  t.after(async () => { await state.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })

  // 一个已经登录好的账号：凭据包在凭据库里，令牌还有 4 分钟（已经在提前刷新的区间里，但撑得过一次刷新，调用方不等）。
  const ref = 'FORGE_SUBSCRIPTION_GROK_SOAK'
  const secrets = { [ref]: buildBundle({ sub: 'soak', email: null, accessToken: TOKEN, refreshToken: REFRESH, expiresAt: Date.now() + 4 * 60_000 }) }
  const accountId = accountIdFor('grok', 'slot:soak')
  await state.accounts.update((file) => upsertDiscovered(file, { provider: 'grok', accountId, identity: 'slot:soak', label: 'Grok', source: { kind: 'runtime-slot', slot: 'soak', auth: 'device', managed: true, tokenRef: ref } }, Date.now()))
  const grok = createGrokProvider({ baseUrl: `http://127.0.0.1:${port}/v1`, issuer: `http://127.0.0.1:${port}` })
  const service = createService({
    state, keyProviders: {}, runtimeProviders: { grok: grok.runtime },
    credentials: () => ({ resolve: async (name) => (secrets[name] === undefined ? undefined : { value: secrets[name] }), set: async (name, value) => { secrets[name] = value }, unset: async (name) => { delete secrets[name] } }),
    accountsDir: join(dir, 'accounts'), llm: () => undefined, fetch: async () => { throw new Error('unused') }, config: normalizeConfig({}).value,
  })
  const counts = { acquire: 0, release: 0 }
  const native = service.native
  const host = {
    accounts: async (provider) => native.accounts(provider),
    accessor: async (provider, id) => native.accessor(provider, id),
    usableModels: async (provider, models) => native.usableModels(provider, models),
    acquire: async (request) => { counts.acquire++; return native.acquire(request) },
    failBeforeOutput: async (id, error) => native.failBeforeOutput(id, error),
    failAfterOutput: async (id, error) => native.failAfterOutput(id, error),
    commit: async (id) => native.commit(id),
    release: async (id) => { counts.release++; return native.release(id) },
    cooldowns: async () => native.cooldowns(),
    reportAuthLost: async (provider, id, message) => native.reportAuthLost(provider, id, message),
  }
  /** @type {unknown[]} */
  const cleanupFailures = []
  const adapter = grok.createAdapter({ host, idleTimeoutMs: IDLE_TIMEOUT_MS, logger: { warn: (message) => cleanupFailures.push(message) } })
  const shared = new AbortController()
  // DSH 每一步先 prepareCall（读目录）再 stream；目录只该被读一次。
  await adapter.prepareCall(GROK_ROUTE, 'grok-4.6', shared.signal)

  const abandonedAt = new Float64Array(TURNS)
  /** @type {string[]} */
  const problems = []
  const outcome = Object.fromEntries(MODES.map((mode) => [mode, 0]))
  const mark = (/** @type {number} */ turn) => { abandonedAt[turn] = performance.now() }

  /** @param {number} turn */
  async function runTurn(turn) {
    const mode = MODES[turn % MODES.length]
    const own = mode === 'abort' || mode === 'abort-headers' ? new AbortController() : undefined
    const prepared = await adapter.prepareCall(GROK_ROUTE, 'grok-4.6', shared.signal)
    const stream = prepared.stream({ provider: GROK_ROUTE, model: 'grok-4.6', sessionId: 'soak-session-' + (turn % SESSIONS), messages: [{ id: 'u', role: 'user', content: [{ type: 'text', text: `turn ${turn} ${mode}` }], source: { kind: 'user' } }], signal: own?.signal ?? shared.signal })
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
          for await (const _ of stream) if (++count === 3) { mark(turn); break }
          break
        case 'abort':
          try {
            for await (const _ of stream) if (++count === 3) { mark(turn); own?.abort() }
            problems.push(`回合 ${turn}：取消后流没有报错`)
          } catch (error) {
            if (/** @type {any} */ (error).code !== 'ABORTED') throw error
          }
          break
        case 'abort-headers': {
          const seen = new Promise((resolve) => records.seen.set(turn, () => resolve(undefined)))
          const running = (async () => { for await (const _ of stream) problems.push(`回合 ${turn}：没有响应头却收到了块`) })()
          await seen
          mark(turn)
          own?.abort()
          await running.then(() => problems.push(`回合 ${turn}：取消后没有报错`), (error) => { if (error.code !== 'ABORTED') throw error })
          break
        }
        case 'throw':
          try {
            for await (const _ of stream) if (++count === 3) { mark(turn); throw new Error('消费方出错') }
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
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => { while (next < to) await runTurn(next++) }))
  }
  /** @param {number} from @param {number} to */
  async function awaitCloses(from, to) {
    const deadline = performance.now() + IDLE_TIMEOUT_MS + CLOSE_BOUND_MS + 500
    while (performance.now() < deadline) {
      let open = 0
      for (let turn = from; turn < to; turn++) if (MODES[turn % MODES.length] !== 'full' && records.closedAt[turn] === 0) open++
      if (open === 0) return
      await sleep(10)
    }
  }
  /** @param {Record<string, number>} baseline */
  async function quiesce(baseline) {
    server.closeAllConnections()
    const deadline = performance.now() + 5000
    while (exceedsBaseline(baseline).length > 0 && performance.now() < deadline) await sleep(20)
    return exceedsBaseline(baseline)
  }

  /** 等被丢下的回合靠空闲时限收场、选号放掉，以及后台那次刷新跑完。 */
  async function settle() {
    const deadline = performance.now() + IDLE_TIMEOUT_MS + 3000
    while ((counts.release < counts.acquire || grok.tokens.inspect(accountId).refreshing) && performance.now() < deadline) await sleep(20)
  }
  /** 各张内部表的大小：都不该随回合数增长。 */
  const sizes = () => ({ ...native.stats(), tokens: grok.tokens.size(), catalog: grok.catalog.size() })

  const baseline = resourceCounts()
  const started = performance.now()
  const sharedListeners = []
  await runRange(0, CHECKPOINT)
  await awaitCloses(0, CHECKPOINT)
  await settle()
  sharedListeners.push(getEventListeners(shared.signal, 'abort').length)
  const sizesAtCheckpoint = sizes()
  await quiesce(baseline)
  const heapAtCheckpoint = await settledMemory()
  await runRange(CHECKPOINT, TURNS)
  await awaitCloses(CHECKPOINT, TURNS)
  await settle()
  sharedListeners.push(getEventListeners(shared.signal, 'abort').length)
  const sizesAtEnd = sizes()
  const leftover = await quiesce(baseline)
  const heapAtEnd = await settledMemory()

  /** @type {number[]} */
  const latencies = []
  /** 被丢下的回合：从丢下到连接关闭（含空闲时限）。 @type {number[]} */
  const dropLatencies = []
  /** @type {string[]} */
  const unclosed = []
  for (let turn = 0; turn < TURNS; turn++) {
    if (records.served[turn] !== 1) { problems.push(`回合 ${turn}：服务端没收到请求`); continue }
    const mode = MODES[turn % MODES.length]
    if (mode === 'full') continue
    if (records.closedAt[turn] === 0) unclosed.push(String(turn))
    else (mode === 'drop' ? dropLatencies : latencies).push(records.closedAt[turn] - abandonedAt[turn])
  }
  latencies.sort((a, b) => a - b)
  dropLatencies.sort((a, b) => a - b)
  t.diagnostic(`回合 ${TURNS}，并发 ${CONCURRENCY}，用时 ${((performance.now() - started) / 1000).toFixed(1)} 秒；各模式完成数 ${JSON.stringify(outcome)}；目录请求 ${records.models} 次；令牌刷新 ${records.refreshes} 次（重用作废的 refresh token ${records.reused} 次）`)
  t.diagnostic(`被放弃的 ${latencies.length} 个请求：连接关闭延迟 p50 ${latencies[Math.floor(latencies.length / 2)]?.toFixed(2)} ms，最大 ${latencies.at(-1)?.toFixed(2)} ms；被丢下的 ${dropLatencies.length} 个：空闲时限 ${IDLE_TIMEOUT_MS} ms 之后关闭，最大 ${dropLatencies.at(-1)?.toFixed(0)} ms`)
  t.diagnostic(`内部表：${CHECKPOINT} 回合 ${JSON.stringify(sizesAtCheckpoint)}，${TURNS} 回合 ${JSON.stringify(sizesAtEnd)}`)
  if (heapAtCheckpoint !== undefined && heapAtEnd !== undefined) {
    const line = (/** @type {'heapUsed' | 'arrayBuffers' | 'external'} */ key) => `${key} ${(heapAtCheckpoint[key] / 1048576).toFixed(2)} → ${(heapAtEnd[key] / 1048576).toFixed(2)} MiB（差 ${((heapAtEnd[key] - heapAtCheckpoint[key]) / 1024).toFixed(0)} KiB）`
    t.diagnostic(`强制回收后，${CHECKPOINT} → ${TURNS} 回合：${line('heapUsed')}；${line('arrayBuffers')}；${line('external')}`)
  }
  await new Promise((resolve) => server.close(() => resolve(undefined)))

  assert.deepEqual(problems.slice(0, 10), [])
  assert.deepEqual(cleanupFailures, [], '收尾步骤不应失败')
  assert.deepEqual(unclosed.slice(0, 10), [], '每个被放弃的请求，连接都要被客户端关掉')
  assert.ok((latencies.at(-1) ?? 0) < CLOSE_BOUND_MS, `最慢的一个过了 ${latencies.at(-1)} ms 才关`)
  assert.ok(dropLatencies.length > 0 && (dropLatencies.at(-1) ?? 0) < IDLE_TIMEOUT_MS + CLOSE_BOUND_MS, `被丢下的回合最慢过了 ${dropLatencies.at(-1)} ms 才关`)
  assert.deepEqual(leftover, [], '活动句柄回到基线')
  assert.deepEqual(sharedListeners, [0, 0], '共用的长期信号上没有残留监听')
  assert.deepEqual([counts.acquire, counts.release], [TURNS, TURNS], '每次选号都释放了（包括被丢下的）')
  assert.equal(records.models, 1, '目录按账号缓存，一千多步只读了一次')
  assert.equal(native.cooldowns().length, 0, '消费方走开不算账号的失败')
  // 内部表：绑定全放掉；游标封顶；令牌与目录各只有这一个账号。
  for (const at of [sizesAtCheckpoint, sizesAtEnd]) {
    assert.equal(at.bindings, 0)
    assert.ok(at.cursors <= 500, `游标 ${at.cursors} 个`)
    assert.equal(at.tokens, 1)
    assert.ok(at.catalog <= 2)
  }
  assert.equal(sizesAtEnd.cursors, 500, '会话比上限多，游标停在上限')
  // 令牌一直在后台轮换：单飞、先写回再用，从没把用过的 refresh token 再交出去；最后存着的就是最新的一对。
  assert.ok(records.refreshes >= 10, `令牌只刷新了 ${records.refreshes} 次`)
  assert.equal(records.reused, 0, '没有重用作废的 refresh token')
  assert.equal(grok.tokens.inspect(accountId).unsaved, false)
  for (const [index, mode] of MODES.entries()) assert.equal(outcome[mode], Math.ceil((TURNS - index) / MODES.length), mode)

  await t.test('强制回收后 V8 堆、ArrayBuffer、external 都不随回合数增长', { skip: heapAtCheckpoint === undefined ? '没有 --expose-gc，跳过内存检查（npm test 会带上它）' : false }, () => {
    for (const key of /** @type {const} */ (['heapUsed', 'arrayBuffers', 'external'])) {
      const grew = /** @type {any} */ (heapAtEnd)[key] - /** @type {any} */ (heapAtCheckpoint)[key]
      assert.ok(grew < HEAP_TOLERANCE_BYTES, `${key}：${CHECKPOINT} 回合后 ${/** @type {any} */ (heapAtCheckpoint)[key]}，${TURNS} 回合后 ${/** @type {any} */ (heapAtEnd)[key]}，多了 ${grew}`)
    }
  })
})
