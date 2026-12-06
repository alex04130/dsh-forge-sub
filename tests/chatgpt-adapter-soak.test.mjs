// 模型路由 forge-chatgpt-codex 的压力测试（grok-memory-leak-postmortem.md 第 4 条，走完整条路：池内选号 → 令牌 → 账号 id → 目录行 → wire）。
// 本机起一个真的 HTTP 服务充当 OpenAI 的令牌接口与 ChatGPT 订阅后端（解开 zstd 请求体、核对身份头），慢慢地发一段很长的 SSE，
// 客户端走开以后它也不停，直到连接被关掉；响应头里带 x-codex-* 额度与 X-Models-Etag。
// 跑一千多个回合，大部分中途放弃，其中一种是拿了块就走开、既不 return() 也不取消（只能靠空闲时限收场）；
// 另有两种在一个生成器里先后开两个上游：401 → 强制刷新 → 重发，和出内容之前明确的额度用尽（429 usage_limit_reached）→ 换到池里另一个号
// （只有额度用尽换号，主人 2026-12-05）。
// 两个账号都在常规池里；每个回合带自己的会话 id（比游标上限多）；令牌一直处在提前刷新的区间里，后台刷新几乎每一步都在跑
// （refresh token 一次性）；prepareCall 与 stream 都带同一个长期信号。
// 有两种是「大回合」：历史一百多 KB（不好压缩，压缩后仍有几十 KB），回答几十 KB；一种读完，一种读几块就 break。
// 每回合若留下请求体、压缩后的 Buffer、响应文字或回放状态，几十个大回合就看得出来。
// 断言：被放弃的请求连接都按时关掉；每次选号都释放了；选号、令牌、目录、响应头额度、在跑的回合各张内部表不随回合数增长；
// 活动句柄回到基线；共用的长期信号上没有残留监听；收尾步骤没有失败；强制回收后 V8 堆、ArrayBuffer 与 external 都不随回合数增长
// （Buffer 的底层内存不在 V8 堆里，只看 heapUsed 看不见它）。只连 127.0.0.1。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { getEventListeners } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { randomBytes } from 'node:crypto'
import { createService } from '../host/service.js'
import { normalizeConfig } from '../host/config.js'
import { openState, upsertDiscovered } from '../store/state.js'
import { accountIdFor } from '../core/ids.js'
import { buildCodexBundle, createChatgptProvider, CODEX_ROUTE } from '../providers/chatgpt/index.js'
import { liveTurns } from '../providers/responses/turn.js'

const TURNS = 1350
const CHECKPOINT = 450
const CONCURRENCY = 12
const MODES = /** @type {const} */ (['full', 'break', 'abort', 'abort-headers', 'throw', 'return-early', 'drop', 'auth-retry', 'switch', 'big', 'big-break'])
/** 调用方中途走开的几种（服务端看得到连接被关）。 */
const ABANDONED = new Set(['break', 'abort', 'abort-headers', 'throw', 'return-early', 'drop', 'big-break'])
const FULL_DELTAS = 16
const CLOSE_BOUND_MS = 1000
// 拿了块就走开的回合只能等空闲时限收场：时限设短，好让它们在测试里收得完。
const IDLE_TIMEOUT_MS = 1500
// 会话 id 的个数，比选号的游标上限（500）多。
const SESSIONS = 700
// 两个检查点之间允许的内存增量：一份固定的抖动余量，加上每回合 512 字节（随回合数放大）。
// 一个每回合留下一份大回合请求体（压缩前一百多 KB、压缩后几十 KB）或回答的回归，几十个大回合就超了。
const MEMORY_NOISE_BYTES = 2 * 1024 * 1024
const MEMORY_PER_TURN_BYTES = 512
const SERVER_CAP_MS = 15_000
const MODEL = 'gpt-6.2-sol'
const ACCOUNTS = Object.freeze([
  { slot: 'soak-a', chatgptAccountId: 'acc-soak-a', userId: 'user-soak-a' },
  { slot: 'soak-b', chatgptAccountId: 'acc-soak-b', userId: 'user-soak-b' },
])

const frame = (/** @type {unknown} */ value) => `data: ${JSON.stringify(value)}\n\n`
const CREATED = frame({ type: 'response.created', response: { id: 'resp_soak', model: MODEL, status: 'in_progress', output: [] } })
const ADDED = frame({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_soak', role: 'assistant', status: 'in_progress', content: [] } })
const piece = (/** @type {number} */ n) => `第 ${n} 段：一段不算短的回答文字 🚀 `
const delta = (/** @type {number} */ n) => frame({ type: 'response.output_text.delta', item_id: 'msg_soak', output_index: 0, content_index: 0, delta: piece(n) })
const FULL_TEXT = Array.from({ length: FULL_DELTAS }, (_, n) => piece(n)).join('')
const DONE = frame({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_soak', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: FULL_TEXT }] } })
const COMPLETED = frame({ type: 'response.completed', response: { id: 'resp_soak', model: MODEL, status: 'completed', output: [], usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } } })
// 大回合：二十条交替的历史，每条 5200 个十六进制字符（一共一百多 KB，zstd 也只能压到一半左右）；回答 40 段、每段约 1 KB。
const BIG_HISTORY = Object.freeze(Array.from({ length: 20 }, (_, n) => {
  const role = n % 2 === 0 ? 'user' : 'assistant'
  return { id: 'h' + n, role, content: [{ type: 'text', text: randomBytes(2600).toString('hex') }], source: { kind: role } }
}))
const BIG_HISTORY_BYTES = BIG_HISTORY.reduce((sum, message) => sum + message.content[0].text.length, 0)
const BIG_DELTAS = 40
const BIG_FILLER = randomBytes(500).toString('hex')
const bigPiece = (/** @type {number} */ n) => `第 ${n} 段 ${BIG_FILLER} `
const bigDelta = (/** @type {number} */ n) => frame({ type: 'response.output_text.delta', item_id: 'msg_soak', output_index: 0, content_index: 0, delta: bigPiece(n) })
const BIG_TEXT = Array.from({ length: BIG_DELTAS }, (_, n) => bigPiece(n)).join('')
const BIG_DONE = frame({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_soak', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: BIG_TEXT }] } })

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

/** 读完一个请求体。 @param {http.IncomingMessage} request @returns {Promise<Buffer>} */
function readAll(request) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const parts = []
    request.on('data', (chunk) => parts.push(chunk))
    request.on('end', () => resolve(Buffer.concat(parts)))
    request.on('error', reject)
  })
}

function startOpenAI() {
  const records = {
    served: new Uint8Array(TURNS),
    attempts: new Uint8Array(TURNS),
    closedAt: new Float64Array(TURNS),
    /** @type {Map<number, () => void>} */ seen: new Map(),
    models: 0, refreshes: 0, reused: 0, unauthorized: 0, expired: 0, limited: 0,
    /** @type {string[]} */ problems: [],
    /** 每个账号收到的推理请求数。 @type {Record<string, number>} */ byAccount: {},
  }
  /** 后端认的 access token → chatgpt-account-id。 @type {Map<string, string>} */
  const valid = new Map()
  /** 还没用过的 refresh token → chatgpt-account-id。 @type {Map<string, string>} */
  const unused = new Map()
  let minted = 0
  /** @param {string} account */
  const mint = (account) => {
    minted++
    const access = `soak-access-${minted}-${'a'.repeat(24)}`
    const refresh = `soak-refresh-${minted}-${'r'.repeat(24)}`
    valid.set(access, account)
    unused.set(refresh, account)
    return { access, refresh }
  }
  const server = http.createServer((request, response) => {
    response.on('error', () => { /* 客户端走了以后写失败是预期的 */ })
    if (request.url === '/oauth/token' && request.method === 'POST') {
      readAll(request).then((raw) => {
        records.refreshes++
        const presented = JSON.parse(raw.toString('utf8')).refresh_token ?? ''
        const account = unused.get(presented)
        if (account === undefined) { records.reused++; response.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"invalid_grant"}'); return }
        unused.delete(presented)
        const next = mint(account)
        // 新令牌的寿命仍在提前刷新的区间里（5 分钟以内）：下一步又会在后台刷新。
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: next.access, refresh_token: next.refresh, expires_in: 290, token_type: 'Bearer' }))
      }, () => response.destroy())
      return
    }
    const token = String(request.headers.authorization).replace(/^Bearer /, '')
    const owner = valid.get(token)
    if (owner === undefined || request.headers['chatgpt-account-id'] !== owner) { records.unauthorized++; response.writeHead(401, { 'content-type': 'application/json' }).end('{"detail":"Unauthorized"}'); return }
    if (request.url === '/backend-api/codex/models?client_version=0.172.0') {
      records.models++
      response.writeHead(200, { 'content-type': 'application/json', 'x-models-etag': 'etag-1' }).end(JSON.stringify({ models: [{ slug: MODEL, display_name: 'GPT-6.2-Sol', context_window: 500000, visibility: 'list', use_responses_lite: true, supported_reasoning_levels: [{ effort: 'low' }], default_reasoning_level: 'low' }] }))
      return
    }
    if (request.url !== '/backend-api/codex/responses') { response.writeHead(404).end(); return }
    readAll(request).then((raw) => {
      /** @type {any} */
      let body
      try {
        body = JSON.parse((request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(raw) : raw).toString('utf8'))
      } catch {
        records.problems.push('请求体解不开')
        response.writeHead(400).end()
        return
      }
      // 回合号与模式写在用户消息里（适配器自己组请求，不能加自定义头）。
      const [, turnText, mode] = /^turn (\d+) (\S+)$/.exec(String(body.input?.at(-1)?.content?.[0]?.text)) ?? []
      const turn = Number(turnText)
      if (!Number.isInteger(turn)) { records.problems.push('认不出回合'); response.writeHead(400).end(); return }
      const attempt = ++records.attempts[turn]
      records.byAccount[owner] = (records.byAccount[owner] ?? 0) + 1
      const big = mode === 'big' || mode === 'big-break'
      if (big && (raw.length > BIG_HISTORY_BYTES || JSON.stringify(body.input).length < BIG_HISTORY_BYTES)) records.problems.push(`回合 ${turn}：大回合的历史没带全，或没有压缩`)
      if (request.headers.originator !== 'forge_subscription' || request.headers['content-encoding'] !== 'zstd' || 'instructions' in body || body.store !== false) records.problems.push(`回合 ${turn}：请求头或体不对`)
      // 一个生成器里的第一个上游：401（适配器强制刷新后重发），或明确的额度用尽（适配器换到池里另一个号）。
      if (mode === 'auth-retry' && attempt === 1) { records.expired++; response.writeHead(401, { 'content-type': 'application/json' }).end('{"detail":"token expired"}'); return }
      if (mode === 'switch' && attempt === 1) {
        records.limited++
        response.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', resets_at: Math.floor(Date.now() / 1000) + 3600 } }))
        return
      }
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
      const seen = records.seen.get(turn)
      records.seen.delete(turn)
      seen?.()
      if (mode === 'abort-headers') return
      // 额度头慢慢变（每一百个回合涨一个百分点）：服务层限频落盘。
      response.writeHead(200, {
        'content-type': 'text/event-stream', 'x-models-etag': 'etag-1',
        'x-codex-primary-used-percent': String(10 + Math.floor(turn / 100)), 'x-codex-primary-window-minutes': '300',
        'x-codex-primary-reset-at': String(Math.floor(Date.now() / 1000) + 3600),
      })
      response.write(CREATED)
      response.write(ADDED)
      let sent = 0
      const completes = mode === 'full' || mode === 'auth-retry' || mode === 'switch' || mode === 'big'
      const pump = () => {
        if (response.destroyed) return
        if (completes && sent >= (big ? BIG_DELTAS : FULL_DELTAS)) {
          response.write(big ? BIG_DONE : DONE)
          response.write(COMPLETED)
          response.end()
          clearTimeout(cap)
          return
        }
        if (!response.write((big ? bigDelta : delta)(sent++))) { response.once('drain', () => { timer = setTimeout(pump, 1) }); return }
        timer = setTimeout(pump, 1)
      }
      pump()
    }, () => response.destroy())
  })
  return { server, records, mint }
}

test('压力：经适配器跑一千多个回合（大部分中途放弃，另有 401 重发与出内容前换号），连接、选号、令牌、句柄、监听与堆都回到原样', { timeout: 180_000 }, async (t) => {
  const { server, records, mint } = startOpenAI()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
  const dir = await mkdtemp(join(tmpdir(), 'fsub-chatgpt-soak-'))
  const state = await openState({ stateDir: dir })
  t.after(async () => { await state.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })

  // 两个已经登录好的常规池账号：凭据包在凭据库里，令牌还有 4 分钟（已经在提前刷新的区间里，但撑得过一次刷新，调用方不等）。
  /** @type {Record<string, string>} */
  const secrets = {}
  /** @type {string[]} */
  const ids = []
  for (const [index, account] of ACCOUNTS.entries()) {
    const ref = 'FORGE_SUBSCRIPTION_CHATGPT_' + account.slot.toUpperCase().replace(/-/g, '_')
    const tokens = mint(account.chatgptAccountId)
    secrets[ref] = buildCodexBundle({ chatgptAccountId: account.chatgptAccountId, chatgptUserId: account.userId, plan: 'plus', email: null, accessToken: tokens.access, refreshToken: tokens.refresh, idToken: null, expiresAt: Date.now() + 4 * 60_000 })
    const accountId = accountIdFor('chatgpt', 'slot:' + account.slot)
    ids.push(accountId)
    await state.accounts.update((file) => {
      const next = upsertDiscovered(file, { provider: 'chatgpt', accountId, identity: 'slot:' + account.slot, label: 'ChatGPT ' + (index + 1), source: { kind: 'runtime-slot', slot: account.slot, auth: 'codex-browser', managed: true, tokenRef: ref, pool: 'codex' } }, Date.now())
      // 第一个是当前号（置顶）。
      return index === 0 ? { ...next, accounts: next.accounts.map((entry) => (entry.accountId === accountId ? { ...entry, pinned: true } : entry)) } : next
    })
  }
  const chatgpt = createChatgptProvider({ baseUrl: `http://127.0.0.1:${port}/backend-api`, issuer: `http://127.0.0.1:${port}` })
  const service = createService({
    state, keyProviders: {}, runtimeProviders: { chatgpt: chatgpt.runtime },
    credentials: () => ({ resolve: async (name) => (secrets[name] === undefined ? undefined : { value: secrets[name] }), set: async (name, value) => { secrets[name] = value }, unset: async (name) => { delete secrets[name] } }),
    accountsDir: join(dir, 'accounts'), llm: () => undefined, fetch: async () => { throw new Error('unused') }, config: normalizeConfig({}).value,
  })
  // 出内容前额度用尽要换号（switch 那一种回合）：打开这一家的自动切换（缺省是关，主人 2026-12-05）。
  await service.api.setAutoSwitch({ provider: 'chatgpt', enabled: true })
  const counts = { acquire: 0, release: 0, quota: 0, cleared: 0 }
  const native = service.native
  const host = {
    accounts: async (provider, pool) => native.accounts(provider, pool),
    accessor: async (provider, id) => native.accessor(provider, id),
    usableModels: async (provider, models, pool) => native.usableModels(provider, models, pool),
    acquire: async (request) => { counts.acquire++; return native.acquire(request) },
    // 额度用尽换号会给前一个号记额度冷却（到重置时刻）：在同一个同步段里当场清掉、记下条数，两个号在并发的回合里就一直都在池里
    // （不清的话，下一个 switch 回合先落到另一个号上撞额度，就没有号可换了）。条数在最后核对。
    failBeforeOutput: async (id, error) => {
      const decision = native.failBeforeOutput(id, error)
      if (decision.cooldown?.reason === 'QUOTA_EXCEEDED') counts.cleared += service.api.clearCooldown({ provider: 'chatgpt', accountId: decision.cooldown.accountId }).cleared
      return decision
    },
    failAfterOutput: async (id, error) => native.failAfterOutput(id, error),
    commit: async (id) => native.commit(id),
    release: async (id) => { counts.release++; return native.release(id) },
    cooldowns: async () => native.cooldowns(),
    reportAuthLost: async (provider, id, message) => native.reportAuthLost(provider, id, message),
    reportQuota: async (provider, id, quota) => { counts.quota++; return native.reportQuota(provider, id, quota) },
  }
  /** @type {unknown[]} */
  const cleanupFailures = []
  const adapter = chatgpt.createAdapter({ host, pool: 'codex', idleTimeoutMs: IDLE_TIMEOUT_MS, logger: { warn: (message) => cleanupFailures.push(message) } })
  const shared = new AbortController()
  // DSH 每一步先 prepareCall（读目录）再 stream；目录只用置顶的（没有就第一个启用的）那一个账号读，而且只该读一次。
  // prepareCall 从不等网络：第一次先给内置目录。
  await adapter.prepareCall(CODEX_ROUTE, MODEL, shared.signal)
  for (let i = 0; i < 200 && records.models < 1; i++) await sleep(5)

  const abandonedAt = new Float64Array(TURNS)
  /** @type {string[]} */
  const problems = []
  const outcome = Object.fromEntries(MODES.map((mode) => [mode, 0]))
  const mark = (/** @type {number} */ turn) => { abandonedAt[turn] = performance.now() }

  /** @param {number} turn */
  async function runTurn(turn) {
    const mode = MODES[turn % MODES.length]
    const own = mode === 'abort' || mode === 'abort-headers' ? new AbortController() : undefined
    const prepared = await adapter.prepareCall(CODEX_ROUTE, MODEL, shared.signal)
    if (prepared.model.context?.contextWindow !== 500000) problems.push(`回合 ${turn}：模型信息没有上下文窗口`)
    const history = mode === 'big' || mode === 'big-break' ? BIG_HISTORY : []
    const stream = prepared.stream({ provider: CODEX_ROUTE, model: MODEL, sessionId: 'soak-session-' + (turn % SESSIONS), messages: [...history, { id: 'u', role: 'user', content: [{ type: 'text', text: `turn ${turn} ${mode}` }], source: { kind: 'user' } }], signal: own?.signal ?? shared.signal })
    let count = 0
    try {
      switch (mode) {
        case 'full':
        case 'auth-retry':
        case 'switch':
        case 'big': {
          /** @type {any} */
          let last
          let text = ''
          for await (const chunk of stream) {
            last = chunk
            if (chunk.type === 'block-end' && chunk.block.type === 'text') text += chunk.block.text
          }
          if (last?.type !== 'finish' || last.reason.kind !== 'stop' || text !== (mode === 'big' ? BIG_TEXT : FULL_TEXT)) problems.push(`回合 ${turn}（${mode}）：没有正常结束`)
          break
        }
        case 'break':
        case 'big-break':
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
      problems.push(`回合 ${turn}（${mode}）：${/** @type {any} */ (error).code ?? ''} ${/** @type {Error} */ (error).message}`)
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
      for (let turn = from; turn < to; turn++) if (ABANDONED.has(MODES[turn % MODES.length]) && records.closedAt[turn] === 0) open++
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
  const refreshing = () => ids.some((id) => chatgpt.tokens.inspect(id).refreshing)
  /** 等被丢下的回合靠空闲时限收场、选号放掉，以及后台的刷新跑完。 */
  async function settle() {
    const deadline = performance.now() + IDLE_TIMEOUT_MS + 3000
    while ((counts.release < counts.acquire || refreshing() || liveTurns() > 0) && performance.now() < deadline) await sleep(20)
    await state.flush()
  }
  /** 各张内部表的大小：都不该随回合数增长。 */
  const sizes = () => ({ ...native.stats(), ...chatgpt.sizes(), live: liveTurns() })

  const baseline = resourceCounts()
  const started = performance.now()
  const sharedListeners = []
  await runRange(0, CHECKPOINT)
  await awaitCloses(0, CHECKPOINT)
  await settle()
  sharedListeners.push(getEventListeners(shared.signal, 'abort').length)
  const sizesAtCheckpoint = sizes()
  await quiesce(baseline)
  const memoryAtCheckpoint = await settledMemory()
  await runRange(CHECKPOINT, TURNS)
  await awaitCloses(CHECKPOINT, TURNS)
  await settle()
  sharedListeners.push(getEventListeners(shared.signal, 'abort').length)
  const sizesAtEnd = sizes()
  const leftover = await quiesce(baseline)
  const memoryAtEnd = await settledMemory()

  /** @type {number[]} */
  const latencies = []
  /** 被丢下的回合：从丢下到连接关闭（含空闲时限）。 @type {number[]} */
  const dropLatencies = []
  /** @type {string[]} */
  const unclosed = []
  for (let turn = 0; turn < TURNS; turn++) {
    const mode = MODES[turn % MODES.length]
    if (records.served[turn] !== 1) { problems.push(`回合 ${turn}：服务端没收到请求`); continue }
    const expectedAttempts = mode === 'auth-retry' || mode === 'switch' ? 2 : 1
    if (records.attempts[turn] !== expectedAttempts) problems.push(`回合 ${turn}（${mode}）：上游请求 ${records.attempts[turn]} 次`)
    if (!ABANDONED.has(mode)) continue
    if (records.closedAt[turn] === 0) unclosed.push(String(turn))
    else (mode === 'drop' ? dropLatencies : latencies).push(records.closedAt[turn] - abandonedAt[turn])
  }
  latencies.sort((a, b) => a - b)
  dropLatencies.sort((a, b) => a - b)
  const quotaReading = state.readings.get().readings['chatgpt:' + ids[0]]
  t.diagnostic(`回合 ${TURNS}，并发 ${CONCURRENCY}，用时 ${((performance.now() - started) / 1000).toFixed(1)} 秒；各模式完成数 ${JSON.stringify(outcome)}`)
  t.diagnostic(`目录请求 ${records.models} 次；令牌刷新 ${records.refreshes} 次（重用作废的 refresh token ${records.reused} 次）；回 401 让它刷新重发 ${records.expired} 次（令牌对不上的 401 ${records.unauthorized} 次）；额度用尽换号 ${records.limited} 次（当场清掉的额度冷却 ${counts.cleared} 条）；各账号推理请求 ${JSON.stringify(records.byAccount)}；响应头额度交出 ${counts.quota} 次`)
  t.diagnostic(`被放弃的 ${latencies.length} 个请求：连接关闭延迟 p50 ${latencies[Math.floor(latencies.length / 2)]?.toFixed(2)} ms，p99 ${latencies[Math.floor(latencies.length * 0.99)]?.toFixed(2)} ms，最大 ${latencies.at(-1)?.toFixed(2)} ms；被丢下的 ${dropLatencies.length} 个：空闲时限 ${IDLE_TIMEOUT_MS} ms 之后关闭，最大 ${dropLatencies.at(-1)?.toFixed(0)} ms`)
  t.diagnostic(`内部表：${CHECKPOINT} 回合 ${JSON.stringify(sizesAtCheckpoint)}，${TURNS} 回合 ${JSON.stringify(sizesAtEnd)}`)
  const memoryLimit = MEMORY_NOISE_BYTES + MEMORY_PER_TURN_BYTES * (TURNS - CHECKPOINT)
  if (memoryAtCheckpoint !== undefined && memoryAtEnd !== undefined) {
    const line = (/** @type {'heapUsed' | 'arrayBuffers' | 'external'} */ key) => `${key} ${(memoryAtCheckpoint[key] / 1048576).toFixed(2)} → ${(memoryAtEnd[key] / 1048576).toFixed(2)} MiB（每回合 ${((memoryAtEnd[key] - memoryAtCheckpoint[key]) / (TURNS - CHECKPOINT)).toFixed(0)} B）`
    t.diagnostic(`强制回收后，${CHECKPOINT} → ${TURNS} 回合：${line('heapUsed')}；${line('arrayBuffers')}；${line('external')}；上限 ${(memoryLimit / 1048576).toFixed(2)} MiB`)
  }
  await new Promise((resolve) => server.close(() => resolve(undefined)))

  assert.deepEqual([...problems, ...records.problems].slice(0, 10), [])
  assert.deepEqual(cleanupFailures, [], '收尾步骤不应失败')
  assert.deepEqual(unclosed.slice(0, 10), [], '每个被放弃的请求，连接都要被客户端关掉')
  assert.ok((latencies.at(-1) ?? 0) < CLOSE_BOUND_MS, `最慢的一个过了 ${latencies.at(-1)} ms 才关`)
  assert.ok(dropLatencies.length > 0 && (dropLatencies.at(-1) ?? 0) < IDLE_TIMEOUT_MS + CLOSE_BOUND_MS, `被丢下的回合最慢过了 ${dropLatencies.at(-1)} ms 才关`)
  assert.deepEqual(leftover, [], '活动句柄回到基线')
  assert.deepEqual(sharedListeners, [0, 0], '共用的长期信号上没有残留监听')
  assert.deepEqual([counts.acquire, counts.release], [TURNS, TURNS], '每次选号都释放了（包括被丢下的）')
  assert.equal(records.models, 1, '目录只用一个账号读（不替池里别的号去读），一千多步只读了一次')
  assert.equal(native.cooldowns().length, 0, '消费方走开、401 后刷新成功都不留冷却；额度用尽换号记下的冷却由上面的选号外壳当场清掉')
  // 出内容之前撞上额度的回合都换到了另一个号：两个账号都收到过请求；每一次都记了一条额度冷却（当场清掉）。
  assert.equal(records.limited, outcome.switch)
  assert.equal(counts.cleared, outcome.switch)
  assert.equal(records.expired, outcome['auth-retry'])
  assert.equal(records.unauthorized, 0, '没有一次带着服务端不认的令牌或对不上的账号 id')
  assert.ok(ACCOUNTS.every((account) => (records.byAccount[account.chatgptAccountId] ?? 0) >= outcome.switch), JSON.stringify(records.byAccount))
  // 内部表：绑定全放掉；游标封顶；令牌、目录、响应头额度各只有这两个账号；没有在跑的回合。
  for (const at of [sizesAtCheckpoint, sizesAtEnd]) {
    assert.equal(at.bindings, 0)
    assert.ok(at.cursors <= 500, `游标 ${at.cursors} 个`)
    assert.equal(at.cooldowns, 0)
    assert.ok(at.tokens <= ACCOUNTS.length && at.catalog <= ACCOUNTS.length && at.headerQuota <= ACCOUNTS.length, JSON.stringify(at))
    assert.equal(at.live, 0)
  }
  assert.equal(sizesAtEnd.cursors, 500, '会话比上限多，游标停在上限')
  // 响应头里的额度：每一步都交出去了，读数是最近的值（限频只少写盘，不丢最新的明显变化）。
  assert.ok(counts.quota >= TURNS - outcome['abort-headers'], `只交出了 ${counts.quota} 次`)
  assert.equal(quotaReading?.windows?.[0]?.usedPercent, 10 + Math.floor((TURNS - 1) / 100))
  // 令牌一直在后台轮换：单飞、先写回再用，从没把用过的 refresh token 再交出去；最后存着的就是最新的一对。
  assert.ok(records.refreshes >= 10, `令牌只刷新了 ${records.refreshes} 次`)
  assert.equal(records.reused, 0, '没有重用作废的 refresh token')
  for (const id of ids) assert.equal(chatgpt.tokens.inspect(id).unsaved, false)
  for (const [index, mode] of MODES.entries()) assert.equal(outcome[mode], Math.ceil((TURNS - index) / MODES.length), mode)

  await t.test('强制回收后 V8 堆、ArrayBuffer、external 都不随回合数增长', { skip: memoryAtCheckpoint === undefined ? '没有 --expose-gc，跳过内存检查（npm test 会带上它）' : false }, () => {
    for (const key of /** @type {const} */ (['heapUsed', 'arrayBuffers', 'external'])) {
      const grew = /** @type {any} */ (memoryAtEnd)[key] - /** @type {any} */ (memoryAtCheckpoint)[key]
      assert.ok(grew < memoryLimit, `${key}：${CHECKPOINT} 回合后 ${/** @type {any} */ (memoryAtCheckpoint)[key]}，${TURNS} 回合后 ${/** @type {any} */ (memoryAtEnd)[key]}，多了 ${grew}，上限 ${memoryLimit}`)
    }
  })
})
