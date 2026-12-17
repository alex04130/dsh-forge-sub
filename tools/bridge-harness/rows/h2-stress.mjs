// H2 第一部分（claude-bridge 方案 4.6 的 H2；MB §6.4）：一条测试路由挂 ScriptedDriver，经真 DSH 的 llm stream() 包装层跑 5000 次与各专项。
// 测试路由就是产品的 BridgeAdapter 与 BridgeRegistry（从副本载，接法同 plugin.js），只把驱动换成 tests/fakes 的 ScriptedDriver、号池换成
// tests/fakes 的 MemoryRuntimePool（不起进程、不连网）；会话表用可拨时钟（lib/stress.mjs 的 ManualClock），停滞计时 2 s、收尾每步 1 s。
// 请求一律经 DSH 的 llm 服务 stream() 发出（adapterStream 那一层：await iterator.next() 不和 signal 赛跑，return() 只在 finally 里），
// 这里是读的一方：照各类的读法调外层迭代器的 next()、return() 与 signal。
//
// 5000 次（lib/stress.mjs 的 planStress，配比照 MB §6.4 第 3 条）：24 个工人，每批 500 次，批间 GC 后记堆。每个工人一个会话接着一个会话地发，
//   原生按请求里的暗号 [h2 #n] 认出是哪一次起的，剧本取这个工人往后的各次（rebuild 前面那个 normal 留下的活原生，新一轮照下一次的剧本演）。
//   一次性调用与同一工人的下一个主请求并发。先跑 130 次热身、拨钟收干净，再取基线。
// 专项（各用自己的路由、会话表与可拨时钟）：
//   1. 一个挂起的主会话上同时来 10 个 auto-review（硬上限 4）；
//   2. 父会话挂在委派调用（subagent）上时起 4 个分叉子会话，各带标题调用（硬上限 5）；
//   3. 硬上限被挂在委派调用上的会话占满时来一个摘要调用（硬上限 4）；
//   卡死：原生不理中断与关闭，背后是一个真的、不理 SIGTERM 的子进程，收尾超时后由 forceKill 发 SIGKILL（取消、只 return、抢占、一次性四种）；
//   重载：在途的流（停在 next() 上、出过块没读完、等名额、已交出 finish）在 dispose + closeAll('reload') 之后以 TRANSPORT 结束（已交出 finish
//     的是 done），之后旧对象不再交出东西；换上新对象后照常答。
// 断言照 MB §6.4 第 4 条，数照测到的写进证据；时限不够的不重跑，照实报。
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn } from 'node:child_process'
import { getEventListeners } from 'node:events'
import { existsSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { setImmediate as tick } from 'node:timers/promises'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { config, moduleFile, openSession, orphanWatchers, prepare, sayAndWait } from '../lib/inside.mjs'
import { queue } from '../lib/upstream.mjs'
import { ManualClock, distribution, heapTrend, minCounts, planStress, resourceCounts, resourcesAbove } from '../lib/stress.mjs'

export const meta = { id: 'h2-stress', title: 'H2：经真 DSH 的 llm 包装层跑 MB §6.4 的 5000 次与各专项', timeoutMs: 2_400_000 }

const MODEL = 'h2-scripted-model'
const ACCOUNT = 'h2-scripted-account'
/** 停滞计时（MB §6.4：测试里设 2 s）与收尾每一步的时限（卡死专项的强杀在两步之后）。 */
const STALL_MS = 2000
const CLEANUP_STEP_MS = 1000
/** signal 取消后中断该在多久内被调（MB §6.4 第 4 条）。 */
const ABORT_LIMIT_MS = 10
/** 一个请求最多等这么久（等不到就记成卡住、往下走）。 */
const REQUEST_LIMIT_MS = 15_000
/** 一个会话最多发这么多次就换新会话（历史不无限长）。 */
const SESSION_REQUESTS = 12
/** 堆「不随请求数增长」的读法：跑到 1000 次之后到最后，GC 后的堆增量不超过这么多。 */
const HEAP_GROWTH_LIMIT = 2 * 1024 * 1024
const ONE_SHOT_WAIT_MS = 120_000
const TOOLS_A = Object.freeze([{ name: 'read', description: 'H2: read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }])
const TOOLS_B = Object.freeze([...TOOLS_A, { name: 'write', description: 'H2: write a file', parameters: { type: 'object', properties: { path: { type: 'string' }, text: { type: 'string' } } } }])
const SYSTEM = Object.freeze({ id: 'h2-sys', role: 'system', content: [{ type: 'text', text: 'H2 stress: scripted route, no network.' }], source: { kind: 'system-prompt' } })

const als = new AsyncLocalStorage()
const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms))
const CONTENT = new Set(['block-start', 'text-delta', 'reasoning-delta', 'tool-call-delta', 'block-end'])

// ── 剧本 ──

/** @param {number} n */
const answer = (n) => [
  { type: 'block-start', block: 'text' }, { type: 'text', delta: 'H2 scripted ' }, { type: 'text', delta: `answer #${n}.` }, { type: 'block-end' },
  { type: 'usage', inputTokens: 7, outputTokens: 3 }, { type: 'turn-end', reason: 'stop' },
]
/** @param {number} n */
const textThenSilent = (n) => [{ type: 'block-start', block: 'text' }, { type: 'text', delta: `H2 partial #${n} ` }, { type: 'text', delta: 'more ' }, { pause: 'silent' }]
const silent = () => [{ pause: 'silent' }]
/** 调一个工具、停下等结果；结果来了接着答一句收尾。 @param {number} n @param {string} name */
const toolCall = (n, name) => [
  { type: 'block-start', block: 'text' }, { type: 'text', delta: 'Calling.' }, { type: 'block-end' },
  { type: 'tool-call', id: `call-${n}`, name, args: { path: `h2-${n}` } }, { type: 'usage', inputTokens: 7, outputTokens: 3 }, { type: 'sampling-end', callIds: [`call-${n}`] },
  ...answer(n),
]
/** 一类请求起的（或轮到它的）原生回合演什么。 @param {{ n: number, kind: string }} item */
function scriptFor(item) {
  switch (item.kind) {
    case 'returnAbort': case 'signalMid': return textThenSilent(item.n)
    case 'signalWaiting': case 'returnOnly': return silent()
    case 'suspendAbandon': return toolCall(item.n, 'read')
    default: return answer(item.n)
  }
}

/** 请求里的暗号。 @param {number} n */
const marker = (n) => `[h2 #${n}]`
/** 一段文字里最后一个暗号的序号（没有是 null）。 @param {string} text */
function lastMarker(text) {
  const all = [...text.matchAll(/\[h2 #(\d+)\]/g)]
  return all.length === 0 ? null : Number(/** @type {RegExpMatchArray} */ (all.at(-1))[1])
}
/** 驱动收到的这一次的文字（主路径：开头推的、或种子里的 user；一次性：整段提示）。 @param {'open' | 'oneShot'} how @param {any} spec */
function specText(how, spec) {
  if (how === 'oneShot') return String(spec.prompt ?? '')
  const prompt = spec.start?.prompt ?? []
  if (prompt.length > 0) return prompt.map((/** @type {any} */ i) => i.text).join('\n')
  return (spec.seed ?? []).filter((/** @type {any} */ s) => s.kind === 'user').flatMap((/** @type {any} */ s) => s.content.map((/** @type {any} */ c) => c.text)).join('\n')
}

// ── DSH 形状的消息 ──

let messageSeq = 0
/** @param {string} text */
const user = (text) => ({ id: `h2-m${++messageSeq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
/** 交出的块拼成 DSH 会记下的助手消息。 @param {string} route @param {any[]} chunks */
function assistantOf(route, chunks) {
  const content = chunks.filter((c) => c.type === 'block-end').map((c) => (c.block.type === 'tool-call' ? { type: 'tool-call', id: c.block.id, name: c.block.name, arguments: c.block.arguments } : { type: c.block.type, text: c.block.text }))
  const finish = chunks.find((c) => c.type === 'finish')
  return { id: `h2-m${++messageSeq}`, role: 'assistant', content, source: { kind: 'model', provider: route, model: MODEL, ...(finish?.replayState === undefined ? {} : { replayState: finish.replayState }) } }
}

// ── 测试路由 ──

/**
 * 产品的 BridgeAdapter + BridgeRegistry 接 ScriptedDriver 与 MemoryRuntimePool，登记进 DSH 的 llm 服务。
 * scripts(n, how) 给第 n 次起的原生演什么；hang 时原生不理中断与关闭，背后起一个不理 SIGTERM 的真子进程，forceKill 发 SIGKILL。
 * keepRecs：按序号留下每个原生的记录（专项用；5000 次不留，免得记录本身让堆随请求数涨）。
 * @param {any} h @param {any} lib @param {{ route: string, softCap: number, hardCap: number, scripts: (n: number, how: 'open' | 'oneShot') => any[], hang?: boolean, keepRecs?: boolean }} o
 */
async function makeRoute(h, lib, o) {
  const clock = new ManualClock()
  /** @type {string[]} */
  const warnings = []
  const logger = { warn: (/** @type {string} */ text) => { warnings.push(String(text)) } }
  const registry = new lib.BridgeRegistry({ softCap: o.softCap, hardCap: o.hardCap, stallMs: STALL_MS, cleanupStepMs: CLEANUP_STEP_MS, clock, logger })
  const pool = new lib.MemoryRuntimePool({ accounts: [{ accountId: ACCOUNT, auth: 'login' }], current: ACCOUNT })
  /** bindingId → 这一次的记录（放掉时删）。 @type {Map<string, any>} */
  const bindings = new Map()
  const acquire = pool.acquire
  pool.acquire = async (/** @type {any} */ req) => {
    const ctx = als.getStore()
    if (ctx !== undefined) ctx.acquires += 1
    const got = await acquire(req)
    bindings.set(got.bindingId, ctx ?? null)
    if (ctx !== undefined) ctx.bindingIds.push(got.bindingId)
    return got
  }
  const release = pool.release
  pool.release = async (/** @type {string} */ bindingId) => {
    const ctx = bindings.get(bindingId)
    bindings.delete(bindingId)
    if (ctx !== null && ctx !== undefined) ctx.releasedAt ??= performance.now()
    return release(bindingId)
  }
  const stats = { opened: 0, oneShots: 0, maxProcesses: 0, maxLive: 0, forceKills: /** @type {any[]} */ ([]) }
  /** 还没关完的原生。 @type {Set<any>} */
  const live = new Set()
  /** 原生会话 → 它的记录。 @type {WeakMap<object, any>} */
  const recOf = new WeakMap()
  /** 序号 → 记录（keepRecs 时）。 @type {Map<number | null, any>} */
  const byN = new Map()
  const sample = () => {
    stats.maxProcesses = Math.max(stats.maxProcesses, registry.processes)
    stats.maxLive = Math.max(stats.maxLive, live.size)
  }
  /** @param {'open' | 'oneShot'} how @param {any} spec */
  const start = async (how, spec) => {
    sample()
    const n = lastMarker(specText(how, spec))
    const ctx = als.getStore()
    if (ctx !== undefined) { if (how === 'open') ctx.opens += 1; else ctx.oneShots += 1 }
    const turns = n === null ? [answer(-1)] : o.scripts(n, how)
    const driver = new lib.ScriptedDriver({ turns, hang: o.hang === true })
    const session = await (how === 'open' ? driver.open(spec) : driver.oneShot(spec))
    const rec = { n, how, openedAt: performance.now(), interruptAt: /** @type {number | null} */ (null), closeAt: /** @type {number | null} */ (null), closedAt: /** @type {number | null} */ (null), turnEnd: false, child: /** @type {any} */ (null), ctxN: ctx?.n ?? null }
    if (how === 'open') stats.opened += 1; else stats.oneShots += 1
    live.add(rec)
    recOf.set(session, rec)
    if (o.keepRecs === true) byN.set(n, rec)
    const done = () => { rec.closedAt ??= performance.now(); live.delete(rec) }
    const interrupt = session.interrupt
    session.interrupt = () => { rec.interruptAt ??= performance.now(); return interrupt() }
    const close = session.close
    session.close = () => { rec.closeAt ??= performance.now(); const p = close(); void p.then(done, done); return p }
    const events = session.events
    session.events = {
      [Symbol.asyncIterator]: () => {
        const it = events[Symbol.asyncIterator]()
        return {
          next: async () => { const r = await it.next(); if (r.done !== true && r.value?.type === 'turn-end') rec.turnEnd = true; return r },
          return: async () => /** @type {any} */ (it).return?.() ?? { done: true, value: undefined },
        }
      },
    }
    if (o.hang === true) {
      // 卡死的原生背后真有一个子进程：不理 SIGTERM、SIGINT，只有 SIGKILL 收得掉
      const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});process.on('SIGINT',()=>{});setInterval(()=>{},60000)"], { stdio: 'ignore' })
      const exit = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal, at: performance.now() })))
      rec.child = { pid: child.pid ?? null, exit, exited: /** @type {any} */ (null) }
      void exit.then((e) => { rec.child.exited = e })
      const native = /** @type {any} */ (session)
      native.forceKill = () => {
        stats.forceKills.push({ n: rec.n, at: performance.now() })
        child.kill('SIGKILL')
        session.kill()
        done()
      }
    }
    sample()
    return session
  }
  const driver = { id: 'claude', traits: lib.CLAUDE_TRAITS, ready: async () => {}, open: (/** @type {any} */ spec) => start('open', spec), oneShot: (/** @type {any} */ spec) => start('oneShot', spec) }
  const adapter = new lib.BridgeAdapter({
    route: o.route, provider: 'claude', driver, registry, pool: async () => pool, autoSwitch: () => false,
    catalog: async () => [{ id: MODEL, resolved: MODEL, label: 'H2 scripted model', efforts: [] }], efforts: ['low', 'medium', 'high'],
    stallMs: STALL_MS, cleanupStepMs: CLEANUP_STEP_MS, logger,
  })
  // 测试路由不在本模块的路由表里：DSH 登记时要的显示名这里给（产品的 providerInfo 只认本模块的路由）
  adapter.providerInfo = (/** @type {string} */ provider) => ({ id: provider, name: 'H2 scripted ' + provider })
  const llm = h.service('llm')
  const handle = llm.registerAdapter([o.route], adapter)
  return { route: o.route, clock, registry, pool, adapter, handle, bindings, live, recOf, byN, stats, warnings, sample, llm }
}

/** 这个会话此刻挂着的原生的记录。 @param {any} route @param {string} sessionId */
const nativeRec = (route, sessionId) => {
  const native = route.registry.get(sessionId, route.route)?.native
  return native === null || native === undefined ? null : route.recOf.get(native) ?? null
}

/** 等到条件成立（每一拍看一次），最多 ms 毫秒；回用了多久，没等到是 null。 @param {() => boolean} pred @param {number} ms */
async function waitFor(pred, ms) {
  const t0 = performance.now()
  while (!pred()) {
    if (performance.now() - t0 > ms) return null
    await tick()
  }
  return performance.now() - t0
}

/** 限时等：{ ok, value } 或 { ok: false }（那个承诺照常走，它的失败接住）。 @template T @param {Promise<T>} p @param {number} ms */
async function bounded(p, ms) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false }), ms) })
  try {
    return /** @type {{ ok: true, value: T } | { ok: false }} */ (await Promise.race([p.then((value) => ({ ok: true, value }), (error) => ({ ok: true, value: { thrown: error } })), late]))
  } finally {
    clearTimeout(timer)
  }
}

/** 一次请求：经 DSH 的 llm.stream() 起，带自己的 signal 与 ALS 记录。 @param {any} route @param {{ n: number, sessionId: string, messages: any[], tools?: readonly any[], purpose?: string, preAbort?: boolean }} o */
function request(route, o) {
  const controller = new AbortController()
  if (o.preAbort === true) controller.abort()
  const ctx = { n: o.n, acquires: 0, opens: 0, oneShots: 0, bindingIds: /** @type {string[]} */ ([]), releasedAt: /** @type {number | null} */ (null) }
  const it = als.run(ctx, () => route.llm.stream({
    provider: route.route, model: MODEL, sessionId: o.sessionId, messages: o.messages, ...(o.tools === undefined ? {} : { tools: o.tools }),
    ...(o.purpose === undefined ? {} : { purpose: o.purpose }), signal: controller.signal,
  })[Symbol.asyncIterator]())
  /** 在这次的 ALS 里调外层迭代器。 @param {'next' | 'return'} what */
  const call = (what) => als.run(ctx, () => (what === 'next' ? it.next() : it.return()))
  return { controller, ctx, it, next: () => call('next'), ret: () => call('return') }
}

/** 读到 done（或 finish 之后再读一次）；回块与结局。 @param {ReturnType<typeof request>} r @param {{ until?: (chunk: any) => boolean, delayMs?: number }} [o] */
async function read(r, o = {}) {
  /** @type {any[]} */
  const chunks = []
  for (let i = 0; i < 200; i++) {
    const got = await bounded(r.next(), REQUEST_LIMIT_MS)
    if (!got.ok) return { chunks, end: 'stuck' }
    const value = /** @type {any} */ (got.value)
    if (value?.thrown !== undefined) return { chunks, end: 'threw', error: String(value.thrown?.message ?? value.thrown).slice(0, 200) }
    if (value.done === true) return { chunks, end: 'done' }
    chunks.push(value.value)
    if (o.until?.(value.value) === true) return { chunks, end: 'until' }
    if (o.delayMs !== undefined) await sleep(o.delayMs)
  }
  return { chunks, end: 'too-many' }
}
const finishOf = (/** @type {any[]} */ chunks) => chunks.find((c) => c.type === 'finish') ?? null
const textOf = (/** @type {any[]} */ chunks) => chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')

// ── GC、活资源 ──

/** @returns {(() => void) | null} */
function exposeGc() {
  try {
    setFlagsFromString('--expose-gc')
    const gc = runInNewContext('gc')
    return typeof gc === 'function' ? gc : null
  } catch {
    return null
  }
}
/** GC 两遍后的堆。 @param {(() => void) | null} gc */
async function heapAfterGc(gc) {
  if (gc === null) return null
  for (let i = 0; i < 3; i++) { gc(); await tick() }
  return process.memoryUsage().heapUsed
}
/** 活资源：5 次（相隔 100 ms）里每种取最少。 */
async function resources() {
  const samples = []
  for (let i = 0; i < 5; i++) { samples.push(resourceCounts(process.getActiveResourcesInfo())); await sleep(100) }
  return minCounts(samples)
}

// ── 5000 次 ──

/**
 * 跑一份排法。工人一个会话接着一个会话；每次请求的结局按类核对，记进 stats。
 * @param {any} route @param {import('../lib/stress.mjs').StressPlan} plan @param {{ onBatch?: (b: number, done: number) => Promise<void> }} o
 */
async function runPlan(route, plan, o) {
  const stats = {
    byKind: /** @type {Record<string, { n: number, ok: number, bad: any[] }>} */ ({}),
    abortToInterrupt: /** @type {number[]} */ ([]), abortToRelease: /** @type {number[]} */ ([]), keyHeldAfterAbort: 0,
    returnToInterrupt: /** @type {number[]} */ ([]), preAbortedWork: 0, notInterrupted: 0, finishInMailboxNotClosed: 0, finishInMailboxSeen: 0,
    listenersLeft: 0, stuck: 0, paths: /** @type {Record<string, number>} */ ({}), rebuildReasons: /** @type {Record<string, number>} */ ({}), suspendedThenEvicted: 0, sessions: 0,
  }
  /** @param {any} item @param {boolean} ok @param {any} [why] */
  const note = (item, ok, why) => {
    const k = (stats.byKind[item.kind] ??= { n: 0, ok: 0, bad: [] })
    k.n += 1
    if (ok) k.ok += 1
    else if (k.bad.length < 8) k.bad.push({ n: item.n, ...why })
  }
  /** 这个工人的会话。 @type {Array<{ id: string, history: any[], tools: readonly any[], requests: number } | null>} */
  const sessions = plan.workers.map(() => null)
  /** @param {number} w */
  const session = (w) => {
    let s = sessions[w]
    if (s === null || s === undefined) {
      stats.sessions += 1
      s = { id: `h2-w${w}-s${stats.sessions}`, history: [SYSTEM], tools: TOOLS_A, requests: 0 }
      sessions[w] = s
    }
    return s
  }
  /** 请求做完：signal 上不该再有监听（下一拍再看一次）。 @param {AbortSignal} signal */
  const listeners = async (signal) => {
    await tick()
    if (getEventListeners(signal, 'abort').length > 0) stats.listenersLeft += 1
  }

  /** @param {number} w @param {any} item */
  const runMain = async (w, item) => {
    let s = session(w)
    if (s.requests >= SESSION_REQUESTS && item.kind !== 'rebuild') { sessions[w] = null; s = session(w) }
    s.requests += 1
    if (item.kind === 'rebuild') s.tools = s.tools === TOOLS_A ? TOOLS_B : TOOLS_A
    const messages = [...s.history, user(`${marker(item.n)} ${item.kind}`)]
    s.history = messages
    const before = nativeRec(route, s.id)
    const r = request(route, { n: item.n, sessionId: s.id, messages, tools: s.tools, preAbort: item.kind === 'preAborted' })
    const kind = item.kind
    /** 取消（abort）那一刻：中断与放掉键、选号的时刻。 @param {any} rec */
    const abortNow = (rec) => {
      const t = performance.now()
      r.controller.abort()
      const entry = route.registry.get(s.id, route.route)
      if (entry?.stream !== null && entry?.stream !== undefined) stats.keyHeldAfterAbort += 1
      return { t, rec }
    }
    /** @param {{ t: number, rec: any }} a */
    const afterAbort = async (a) => {
      await waitFor(() => a.rec?.interruptAt !== null && r.ctx.releasedAt !== null, 1000)
      if (a.rec?.interruptAt === null || a.rec === null) { stats.notInterrupted += 1; return false }
      stats.abortToInterrupt.push(a.rec.interruptAt - a.t)
      if (r.ctx.releasedAt !== null) stats.abortToRelease.push(r.ctx.releasedAt - a.t)
      return true
    }
    if (kind === 'preAborted') {
      const got = await read(r)
      const f = finishOf(got.chunks)
      const work = r.ctx.acquires + r.ctx.opens + r.ctx.oneShots
      if (work > 0) stats.preAbortedWork += 1
      note(item, got.end === 'done' && got.chunks.length === 1 && f?.reason?.kind === 'aborted' && work === 0, { end: got.end, chunks: got.chunks.map((c) => c.type), finish: f?.reason ?? null, work })
    } else if (kind === 'returnAbort' || kind === 'signalMid' || kind === 'finishInMailbox') {
      const got = await read(r, { until: (c) => CONTENT.has(c.type) })
      const rec = nativeRec(route, s.id)
      if (got.end !== 'until' || rec === null) { note(item, false, { end: got.end, rec: rec !== null }); if (got.end === 'stuck') stats.stuck += 1 }
      else {
        if (kind === 'finishInMailbox') {
          const waited = await waitFor(() => rec.turnEnd === true, 2000)
          if (waited !== null) stats.finishInMailboxSeen += 1
        }
        const a = abortNow(rec)
        let rest = null
        if (kind === 'returnAbort' || kind === 'finishInMailbox') await bounded(r.ret(), REQUEST_LIMIT_MS)
        else rest = await read(r)
        const interrupted = await afterAbort(a)
        let closed = true
        if (kind === 'finishInMailbox') {
          closed = (await waitFor(() => rec.closeAt !== null, 1000)) !== null
          if (!closed) stats.finishInMailboxNotClosed += 1
        }
        const restOk = rest === null || (rest.end === 'done' && rest.chunks.every((c) => c.type === 'finish' && c.reason?.kind === 'aborted'))
        note(item, interrupted && closed && restOk, { interrupted, closed, rest: rest === null ? null : { end: rest.end, chunks: rest.chunks.map((c) => c.type + ':' + (c.reason?.kind ?? '')) } })
      }
    } else if (kind === 'signalWaiting' || kind === 'returnOnly') {
      const pending = r.next()
      const attached = await waitFor(() => route.registry.get(s.id, route.route)?.status === 'streaming' && nativeRec(route, s.id) !== null, 5000)
      const rec = nativeRec(route, s.id)
      if (attached === null || rec === null) { note(item, false, { attached: attached !== null }); r.controller.abort(); await bounded(pending, REQUEST_LIMIT_MS) }
      else if (kind === 'signalWaiting') {
        const a = abortNow(rec)
        const got = await bounded(pending, REQUEST_LIMIT_MS)
        const v = got.ok ? /** @type {any} */ (got.value) : null
        const interrupted = await afterAbort(a)
        const settledOk = v !== null && v.thrown === undefined && (v.done === true || v.value?.reason?.kind === 'aborted')
        const tail = settledOk && v.done !== true ? await read(r) : null
        if (!got.ok) stats.stuck += 1
        note(item, interrupted && settledOk && (tail === null || tail.end === 'done'), { interrupted, settled: v === null ? 'stuck' : v.done === true ? 'done' : (v.value?.type + ':' + (v.value?.reason?.kind ?? '')) })
      } else {
        // 只 return、不 abort：DSH 的外层生成器把 return() 排在还没落定的 next() 后面；桥的停滞计时到点才中断原生
        const t = performance.now()
        const returning = r.ret()
        const got = await bounded(Promise.all([pending, returning]), STALL_MS + 5000)
        const first = got.ok ? /** @type {any} */ (got.value)?.[0] : null
        if (rec.interruptAt !== null) stats.returnToInterrupt.push(rec.interruptAt - t)
        else stats.notInterrupted += 1
        if (!got.ok) stats.stuck += 1
        const code = first?.value?.reason?.failure?.code ?? null
        note(item, got.ok && rec.interruptAt !== null && rec.interruptAt - t <= STALL_MS + 1000 && first?.value?.type === 'finish' && code === 'TIMEOUT',
          { interruptMs: rec.interruptAt === null ? null : Math.round(rec.interruptAt - t), first: first?.value?.type ?? (first?.done === true ? 'done' : null), code })
      }
    } else if (kind === 'returnAfterFinish') {
      const got = await read(r, { until: (c) => c.type === 'finish' })
      const rec = nativeRec(route, s.id)
      if (got.end !== 'until' || rec === null) { note(item, false, { end: got.end }); if (got.end === 'stuck') stats.stuck += 1 }
      else {
        s.history = [...s.history, assistantOf(route.route, got.chunks)]
        await bounded(r.ret(), REQUEST_LIMIT_MS)
        const ok = (await waitFor(() => rec.interruptAt !== null && rec.closeAt !== null, 1000)) !== null
        if (!ok) stats.notInterrupted += 1
        note(item, ok && route.registry.get(s.id, route.route)?.status === 'none', { interrupted: rec.interruptAt !== null, closed: rec.closeAt !== null })
      }
    } else {
      // normal、rebuild、suspendAbandon：读完
      const got = await read(r)
      const f = finishOf(got.chunks)
      if (got.end === 'stuck') stats.stuck += 1
      const entry = route.registry.get(s.id, route.route)
      if (r.ctx.opens > 0) { const reason = String(entry?.lastRebuild?.reason ?? 'none').split('/')[0]; stats.paths[reason] = (stats.paths[reason] ?? 0) + 1 }
      else stats.paths['live'] = (stats.paths['live'] ?? 0) + 1
      if (kind === 'suspendAbandon') {
        // 挂起之后、读的一方拿到 done 之前，别的工人占名额时可能已把它挤掉（挂起的不受保护）：那就是 none、原生关了
        const suspended = entry?.status === 'suspended' && entry.pending.some((/** @type {any} */ c) => c.id === `call-${item.n}`)
        const evicted = entry?.status === 'none' && entry.native === null
        if (evicted) stats.suspendedThenEvicted += 1
        note(item, got.end === 'done' && f?.reason?.kind === 'tool-calls' && (suspended || evicted), { end: got.end, finish: f?.reason ?? null, status: entry?.status ?? null })
        sessions[w] = null
      } else {
        const textOk = textOf(got.chunks) === `H2 scripted answer #${item.n}.`
        let rebuildOk = true
        if (kind === 'rebuild') {
          // 前面那个 normal 留下的原生还活着时，换了工具表就重建（head:tools，旧原生关掉）；它在两次之间被别的工人的请求挤掉了，就是 no-session 重建
          const reason = String(entry?.lastRebuild?.reason ?? '')
          rebuildOk = r.ctx.opens === 1 && ((reason === 'head:tools' && before !== null && before.closeAt !== null) || (reason === 'no-session' && (before === null || before.closeAt !== null)))
          stats.rebuildReasons[reason] = (stats.rebuildReasons[reason] ?? 0) + 1
        }
        note(item, got.end === 'done' && f?.reason?.kind === 'stop' && textOk && rebuildOk, { end: got.end, finish: f?.reason ?? null, textOk, rebuildOk, reason: entry?.lastRebuild?.reason ?? null, opens: r.ctx.opens })
        if (got.end === 'done') s.history = [...s.history, assistantOf(route.route, got.chunks)]
      }
    }
    await listeners(r.controller.signal)
    route.sample()
  }

  /** @param {number} w @param {any} item */
  const runOneShot = async (w, item) => {
    const s = session(w)
    const r = request(route, { n: item.n, sessionId: s.id, messages: [...s.history, user(`${marker(item.n)} one-shot ${item.purpose}`)], purpose: item.purpose })
    const got = await read(r)
    const f = finishOf(got.chunks)
    if (got.end === 'stuck') stats.stuck += 1
    note(item, got.end === 'done' && f?.reason?.kind === 'stop' && textOf(got.chunks) === `H2 scripted answer #${item.n}.` && r.ctx.oneShots === 1,
      { end: got.end, finish: f?.reason ?? null, oneShots: r.ctx.oneShots, purpose: item.purpose })
    await listeners(r.controller.signal)
    route.sample()
  }

  /** @param {number} w @param {number} batch */
  const runWorker = async (w, batch) => {
    const list = /** @type {any[]} */ (plan.workers[w]).filter((i) => i.batch === batch)
    for (let i = 0; i < list.length; i++) {
      const item = list[i]
      const next = list[i + 1]
      if (item.kind === 'oneShot' && next !== undefined && next.kind !== 'oneShot') {
        await Promise.all([runOneShot(w, item), runMain(w, next)])
        i += 1
      } else if (item.kind === 'oneShot') await runOneShot(w, item)
      else await runMain(w, item)
    }
  }

  let done = 0
  for (let b = 0; b < plan.batches; b++) {
    await Promise.all(plan.workers.map((_, w) => runWorker(w, b)))
    done += plan.items.filter((i) => i.batch === b).length
    await o.onBatch?.(b, done)
  }
  return stats
}

/** 拨钟把闲着、挂起的原生都回收掉，再等收尾走完。 @param {any} route */
async function drain(route) {
  route.clock.advance(1_800_000 + 600_000 + 1)
  await waitFor(() => route.live.size === 0 && route.registry.processes === 0, 3000)
  await sleep(50)
}

// ── 专项 ──

/** @param {any} h @param {any} lib */
async function specialOne(h, lib) {
  /** @type {Map<number, any[]>} */
  const scripts = new Map()
  const route = await makeRoute(h, lib, { route: 'forge-h2-sp1', softCap: 4, hardCap: 4, keepRecs: true, scripts: (n) => [/** @type {any[]} */ (scripts.get(n) ?? answer(n))] })
  try {
    const sid = 'h2-sp1-main'
    let n = 100_000
    const main = n++
    scripts.set(main, toolCall(main, 'read'))
    const history = [SYSTEM, user(`${marker(main)} special one`)]
    const first = await read(request(route, { n: main, sessionId: sid, messages: history, tools: TOOLS_A }))
    const mainRec = nativeRec(route, sid)
    const suspended = route.registry.get(sid, route.route)?.status === 'suspended'
    const t0 = performance.now()
    const reviews = Array.from({ length: 10 }, () => n++).map(async (k) => {
      const r = request(route, { n: k, sessionId: sid, messages: [...history, assistantOf(route.route, first.chunks), user(`${marker(k)} auto-review`)], purpose: 'auto-review' })
      const got = await read(r, { delayMs: 5 })
      return { k, end: got.end, finish: finishOf(got.chunks)?.reason?.kind ?? null, text: textOf(got.chunks) === `H2 scripted answer #${k}.` }
    })
    const all = await bounded(Promise.all(reviews), 30_000)
    const results = all.ok ? /** @type {any[]} */ (all.value) : []
    const mainAlive = mainRec !== null && mainRec.closeAt === null && route.registry.get(sid, route.route)?.status === 'suspended'
    // 之后交上结果，同一个原生接着答（没有被挤掉、也还能用）
    const cont = await read(request(route, { n: n++, sessionId: sid, tools: TOOLS_A, messages: [...history, assistantOf(route.route, first.chunks), { id: 'h2-sp1-result', role: 'tool', toolCallId: `call-${main}`, isError: false, content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool', callId: `call-${main}` } }] }))
    const sameNative = nativeRec(route, sid) === mainRec
    await drain(route)
    return {
      suspended, mainAlive, sameNative, continued: finishOf(cont.chunks)?.reason?.kind ?? null, allDone: all.ok && results.every((x) => x.end === 'done' && x.finish === 'stop' && x.text),
      maxProcesses: route.stats.maxProcesses, hardCap: 4, oneShots: route.stats.oneShots, wallMs: Math.round(performance.now() - t0), results: results.map((x) => ({ end: x.end, finish: x.finish, text: x.text })),
      afterDrain: { processes: route.registry.processes, live: route.live.size, bindings: route.bindings.size },
    }
  } finally {
    route.handle()
  }
}

/** @param {any} h @param {any} lib */
async function specialTwo(h, lib) {
  /** @type {Map<number, any[]>} */
  const scripts = new Map()
  const route = await makeRoute(h, lib, { route: 'forge-h2-sp2', softCap: 5, hardCap: 5, keepRecs: true, scripts: (n) => [/** @type {any[]} */ (scripts.get(n) ?? answer(n))] })
  try {
    let n = 200_000
    const parent = 'h2-sp2-parent'
    const p = n++
    scripts.set(p, toolCall(p, 'subagent'))
    const history = [SYSTEM, user(`${marker(p)} parent delegates`)]
    const first = await read(request(route, { n: p, sessionId: parent, messages: history, tools: TOOLS_A }))
    const parentRec = nativeRec(route, parent)
    const parentHistory = [...history, assistantOf(route.route, first.chunks)]
    const t0 = performance.now()
    /** @type {any[]} */
    const titles = []
    const children = [1, 2, 3, 4].map(async (c) => {
      const sid = `h2-sp2-child-${c}`
      const k = n++
      const t = n++
      const forkHistory = [...parentHistory, user(`${marker(k)} child ${c}`)]
      const title = (async () => {
        const r = request(route, { n: t, sessionId: sid, messages: [...forkHistory, user(`${marker(t)} session title`)], purpose: 'session-title' })
        const got = await read(r, { delayMs: 5 })
        const out = { c, end: got.end, finish: finishOf(got.chunks)?.reason?.kind ?? null, text: textOf(got.chunks) === `H2 scripted answer #${t}.`, doneAt: performance.now() }
        titles.push(out)
        return out
      })()
      const mainGot = await read(request(route, { n: k, sessionId: sid, messages: forkHistory, tools: TOOLS_A }), { delayMs: 5 })
      return { c, main: { end: mainGot.end, finish: finishOf(mainGot.chunks)?.reason?.kind ?? null }, title }
    })
    const mains = await bounded(Promise.all(children), 30_000)
    // 4 个子会话的标题调用都排着、子会话自己受保护、父会话挂在委派调用上：等 1 s 还有没拿到名额的，就把可拨时钟拨过一次性调用的排队时限（2 分钟）
    const settled = await waitFor(() => titles.length === 4, 1000)
    let advancedMs = 0
    if (settled === null) { advancedMs = ONE_SHOT_WAIT_MS; route.clock.advance(ONE_SHOT_WAIT_MS) }
    const titlesDone = await waitFor(() => titles.length === 4, 10_000)
    const parentAlive = parentRec !== null && parentRec.closeAt === null && route.registry.get(parent, route.route)?.status === 'suspended'
    const out = {
      mainsDone: mains.ok && /** @type {any[]} */ (mains.value).every((m) => m.main.end === 'done' && m.main.finish === 'stop'),
      titlesDone: titlesDone !== null && titles.every((x) => x.end === 'done' && x.finish === 'stop' && x.text), titlesBeforeAdvance: settled !== null, advancedMs,
      parentAlive, maxProcesses: route.stats.maxProcesses, hardCap: 5, wallMs: Math.round(performance.now() - t0), warnings: route.warnings.filter((w) => w.includes('已满')).length,
    }
    await drain(route)
    return { ...out, afterDrain: { processes: route.registry.processes, live: route.live.size, bindings: route.bindings.size } }
  } finally {
    route.handle()
  }
}

/** @param {any} h @param {any} lib */
async function specialThree(h, lib) {
  /** @type {Map<number, any[]>} */
  const scripts = new Map()
  const route = await makeRoute(h, lib, { route: 'forge-h2-sp3', softCap: 4, hardCap: 4, keepRecs: true, scripts: (n) => [/** @type {any[]} */ (scripts.get(n) ?? answer(n))] })
  try {
    let n = 300_000
    /** @type {any[]} */
    const held = []
    for (let i = 1; i <= 4; i++) {
      const sid = `h2-sp3-s${i}`
      const k = n++
      scripts.set(k, toolCall(k, 'subagent'))
      const history = [SYSTEM, user(`${marker(k)} delegating ${i}`)]
      const got = await read(request(route, { n: k, sessionId: sid, messages: history, tools: TOOLS_A }))
      held.push({ sid, history: [...history, assistantOf(route.route, got.chunks)], rec: nativeRec(route, sid), status: route.registry.get(sid, route.route)?.status ?? null })
    }
    const full = route.registry.processes
    const target = /** @type {any} */ (held[1])
    const k = n++
    const t0 = performance.now()
    const r = request(route, { n: k, sessionId: target.sid, messages: [...target.history, user(`${marker(k)} compact`)], purpose: 'compaction' })
    const got = await read(r)
    const wallMs = performance.now() - t0
    const others = held.filter((x) => x !== target)
    const out = {
      suspendedAll: held.every((x) => x.status === 'suspended'), full, hardCap: 4,
      compactionDone: got.end === 'done' && finishOf(got.chunks)?.reason?.kind === 'stop', wallMs: Math.round(wallMs),
      servedClosed: target.rec?.closeAt !== null, othersAlive: others.every((x) => x.rec?.closeAt === null && route.registry.get(x.sid, route.route)?.status === 'suspended'),
      maxProcesses: route.stats.maxProcesses, clockAdvanced: false,
    }
    await drain(route)
    return { ...out, afterDrain: { processes: route.registry.processes, live: route.live.size, bindings: route.bindings.size } }
  } finally {
    route.handle()
  }
}

/** 卡死专项：四种收尾路径各一次，原生都不理中断与关闭。 @param {any} h @param {any} lib */
async function specialStuck(h, lib) {
  /** @type {Map<number, any[]>} */
  const scripts = new Map()
  const route = await makeRoute(h, lib, { route: 'forge-h2-stuck', softCap: 8, hardCap: 16, hang: true, keepRecs: true, scripts: (n) => [/** @type {any[]} */ (scripts.get(n) ?? textThenSilent(n))] })
  /** @type {any[]} */
  const cases = []
  /** @param {string} name @param {any} rec @param {number} t @param {number} limit @param {number} consumerMs */
  const judge = async (name, rec, t, limit, consumerMs) => {
    const exited = rec?.child === null || rec?.child === undefined ? null : await bounded(rec.child.exit, limit + 5000)
    const e = exited?.ok ? /** @type {any} */ (exited.value) : null
    cases.push({ name, signal: e?.signal ?? null, killMs: e === null ? null : Math.round(e.at - t), limitMs: limit, consumerMs: Math.round(consumerMs), gone: rec?.child?.pid != null && !existsSync(`/proc/${rec.child.pid}`) })
  }
  try {
    let n = 400_000
    // 1. 取消（出过内容之后）
    {
      const k = n++
      const r = request(route, { n: k, sessionId: 'h2-stuck-abort', messages: [SYSTEM, user(`${marker(k)} stuck abort`)], tools: TOOLS_A })
      await read(r, { until: (c) => CONTENT.has(c.type) })
      const rec = nativeRec(route, 'h2-stuck-abort')
      const t = performance.now()
      r.controller.abort()
      await bounded(r.ret(), 10_000)
      await judge('abort', rec, t, 2 * CLEANUP_STEP_MS + 500, performance.now() - t)
    }
    // 2. 只 return（原生一直不出声，停滞计时到点）
    {
      const k = n++
      scripts.set(k, silent())
      const r = request(route, { n: k, sessionId: 'h2-stuck-return', messages: [SYSTEM, user(`${marker(k)} stuck return`)], tools: TOOLS_A })
      const pending = r.next()
      await waitFor(() => nativeRec(route, 'h2-stuck-return') !== null, 5000)
      const rec = nativeRec(route, 'h2-stuck-return')
      const t = performance.now()
      await bounded(Promise.all([pending, r.ret()]), 15_000)
      await judge('return-only', rec, t, STALL_MS + 2 * CLEANUP_STEP_MS + 500, performance.now() - t)
    }
    // 3. 抢占：同一会话来了新的主请求，前一个流还挂着
    {
      const a = n++
      const b = n++
      const first = request(route, { n: a, sessionId: 'h2-stuck-preempt', messages: [SYSTEM, user(`${marker(a)} stuck preempt one`)], tools: TOOLS_A })
      await read(first, { until: (c) => CONTENT.has(c.type) })
      const recA = nativeRec(route, 'h2-stuck-preempt')
      const t = performance.now()
      const second = request(route, { n: b, sessionId: 'h2-stuck-preempt', messages: [SYSTEM, user(`${marker(a)} stuck preempt one`), user(`${marker(b)} stuck preempt two`)], tools: TOOLS_A })
      await read(second, { until: (c) => CONTENT.has(c.type) })
      await judge('preempt', recA, t, 2 * CLEANUP_STEP_MS + 500, performance.now() - t)
      const recB = nativeRec(route, 'h2-stuck-preempt')
      const t2 = performance.now()
      second.controller.abort()
      await bounded(second.ret(), 10_000)
      await bounded(first.ret(), 10_000)
      await judge('preempt-second-abort', recB, t2, 2 * CLEANUP_STEP_MS + 500, performance.now() - t2)
    }
    // 4. 一次性调用：交出 finish 之后关临时进程，关不掉强杀，之后才放名额；DSH 取 done 的那一次 next() 等着这一段收尾
    {
      const k = n++
      scripts.set(k, answer(k))
      const r = request(route, { n: k, sessionId: 'h2-stuck-oneshot', messages: [SYSTEM, user(`${marker(k)} stuck title`)], purpose: 'session-title' })
      const got = await read(r, { until: (c) => c.type === 'finish' })
      const rec = route.byN.get(k) ?? null
      const t = performance.now()
      const tail = await bounded(r.next(), 10_000)
      const consumerMs = performance.now() - t
      await judge('one-shot', rec, t, 2 * CLEANUP_STEP_MS + 500, consumerMs)
      const last = /** @type {any} */ (cases.at(-1))
      last.answered = finishOf(got.chunks)?.reason?.kind ?? null
      last.doneAfter = tail.ok && /** @type {any} */ (tail.value)?.done === true
      last.slotFreed = (await waitFor(() => route.registry.processes === 0, 3000)) !== null
    }
    await waitFor(() => route.live.size === 0, 5000)
    const reported = route.warnings.filter((w) => w.includes('卡死')).length
    return { cases, forceKills: route.stats.forceKills.length, reported, afterAll: { processes: route.registry.processes, live: route.live.size, bindings: route.bindings.size } }
  } finally {
    route.handle()
  }
}

/** 重载专项（G38）：在途的流以 TRANSPORT 结束，旧对象之后不再交出东西。 @param {any} h @param {any} lib */
async function specialReload(h, lib) {
  /** @type {Map<number, any[]>} */
  const scripts = new Map()
  const name = 'forge-h2-reload'
  const route = await makeRoute(h, lib, { route: name, softCap: 6, hardCap: 6, scripts: (n) => [/** @type {any[]} */ (scripts.get(n) ?? answer(n))] })
  /** @type {any} */
  let fresh = null
  try {
    let n = 500_000
    /** @type {Array<{ kind: string, r: any, pending: Promise<any> | null, sid: string }>} */
    const flows = []
    for (let i = 0; i < 3; i++) {
      const k = n++
      scripts.set(k, silent())
      const sid = `h2-reload-wait-${i}`
      const r = request(route, { n: k, sessionId: sid, messages: [SYSTEM, user(`${marker(k)} waiting`)], tools: TOOLS_A })
      flows.push({ kind: 'waiting', r, pending: r.next(), sid })
    }
    for (let i = 0; i < 2; i++) {
      const k = n++
      scripts.set(k, textThenSilent(k))
      const sid = `h2-reload-mid-${i}`
      const r = request(route, { n: k, sessionId: sid, messages: [SYSTEM, user(`${marker(k)} mid`)], tools: TOOLS_A })
      await read(r, { until: (c) => CONTENT.has(c.type) })
      flows.push({ kind: 'mid', r, pending: null, sid })
    }
    {
      const k = n++
      const sid = 'h2-reload-finished'
      const r = request(route, { n: k, sessionId: sid, messages: [SYSTEM, user(`${marker(k)} finished`)], tools: TOOLS_A })
      await read(r, { until: (c) => c.type === 'finish' })
      flows.push({ kind: 'finish-given', r, pending: null, sid })
    }
    await waitFor(() => flows.filter((f) => f.kind === 'waiting').every((f) => route.registry.get(f.sid, name)?.status === 'streaming'), 5000)
    for (let i = 0; i < 2; i++) {
      const k = n++
      const sid = `h2-reload-queued-${i}`
      const r = request(route, { n: k, sessionId: sid, messages: [SYSTEM, user(`${marker(k)} queued`)], tools: TOOLS_A })
      flows.push({ kind: 'queued', r, pending: r.next(), sid })
    }
    const queuedWaiting = await waitFor(() => flows.filter((f) => f.kind === 'queued').every((f) => f.r.ctx.acquires === 1 && f.r.ctx.opens === 0) && route.registry.processes === 6, 5000)
    await sleep(50)
    const opensBefore = route.stats.opened
    // 插件收尾（plugin.js 的那一段）：适配器先 dispose，再 closeAll('reload')
    const t = performance.now()
    route.adapter.dispose()
    void route.registry.closeAll('reload')
    const ends = await Promise.all(flows.map(async (f) => {
      const got = await bounded(f.pending ?? f.r.next(), 5000)
      const v = got.ok ? /** @type {any} */ (got.value) : null
      const first = v === null ? 'stuck' : v.thrown !== undefined ? 'threw' : v.done === true ? 'done' : `${v.value?.type}:${v.value?.reason?.kind ?? ''}:${v.value?.reason?.failure?.code ?? ''}`
      const settledMs = performance.now() - t
      const after = await read(f.r)
      return { kind: f.kind, first, settledMs: Math.round(settledMs), afterChunks: after.chunks.length, afterEnd: after.end }
    }))
    // 旧对象上再来一次（DSH 那边旧登记还在）：一块内容都没有
    const k = n++
    const late = await read(request(route, { n: k, sessionId: 'h2-reload-late', messages: [SYSTEM, user(`${marker(k)} late`)], tools: TOOLS_A }))
    const lateFinish = finishOf(late.chunks)
    await waitFor(() => route.live.size === 0, 3000)
    const old = { opensAfterDispose: route.stats.opened - opensBefore, processes: route.registry.processes, live: route.live.size, bindings: route.bindings.size }
    // 换上新对象（重载后的新实例）：同一条路由照常答
    route.handle()
    await waitFor(() => !route.llm.listProviders().some((/** @type {any} */ p) => p.id === name), 2000)
    fresh = await makeRoute(h, lib, { route: name, softCap: 6, hardCap: 6, scripts: (m) => [answer(m)] })
    const k2 = n++
    const again = await read(request(fresh, { n: k2, sessionId: 'h2-reload-wait-0', messages: [SYSTEM, user(`${marker(k2)} after reload`)], tools: TOOLS_A }))
    await drain(fresh)
    return {
      queuedWaiting: queuedWaiting !== null, ends,
      late: { contentChunks: late.chunks.filter((c) => CONTENT.has(c.type)).length, finish: lateFinish?.reason?.kind ?? null, code: lateFinish?.reason?.failure?.code ?? null },
      old, fresh: { finish: finishOf(again.chunks)?.reason?.kind ?? null, text: textOf(again.chunks) === `H2 scripted answer #${k2}.` },
    }
  } finally {
    try { route.handle() } catch { /* 已经撤了 */ }
    fresh?.handle()
  }
}

// ── 主体 ──

/** @param {any} h */
export async function run(h) {
  const rowConfig = config().rowConfig ?? {}
  const N = Number(rowConfig.n ?? 5000)
  const WORKERS = Number(rowConfig.workers ?? 24)
  const BATCH = Number(rowConfig.batch ?? 250)
  const SEED = Number(rowConfig.seed ?? 20261215)
  const only = Array.isArray(rowConfig.only) ? rowConfig.only : null
  const want = (/** @type {string} */ part) => only === null || only.includes(part)
  const lib = {
    ...(await moduleFile('bridge/adapter.js')), ...(await moduleFile('bridge/registry.js')),
    ...(await moduleFile('tests/fakes/scripted-driver.js')), ...(await moduleFile('tests/fakes/memory-runtime-pool.js')),
  }
  const gc = exposeGc()
  h.check('强制 GC 可用（v8 标志 --expose-gc 加 vm 取 gc）', gc !== null)
  // C1（方案第 10 节第 4 条）：withGuard 时先经 forge-claude 真答一轮（真 CLI 对假上游），本进程的看守进程起来了，再取基线、跑各段
  /** @type {any} */
  let guard = null
  if (rowConfig.withGuard === true) {
    const p = await prepare(h)
    p.up.script(queue([], { after: () => ({ text: 'H2 with the orphan guard: ok.', label: 'guard-warmup' }) }))
    const sid = await openSession(h, config().model)
    const turn = await sayAndWait(h, sid, 'H2 orphan guard warm-up: answer.')
    guard = { turn: turn.end?.data?.reason?.kind ?? null, watchers: orphanWatchers(process.pid).map((w) => w.pid) }
    h.check('withGuard：先经 forge-claude 答完一轮，本进程有且只有一个看守进程', guard.watchers.length === 1, guard)
  }
  const baseline0 = { resources: await resources(), heap: await heapAfterGc(gc) }
  const t0 = performance.now()

  if (want('mix')) {
    const plan = planStress({ n: N, workers: WORKERS, batchSize: BATCH, seed: SEED })
    // 剧本：这一次的，加这个工人往后会落到同一个原生上的各次（一次性调用与进来就中止的不落到原生上）
    const position = new Map(plan.workers.flatMap((list) => list.map((item, i) => /** @type {[number, [any[], number]]} */ ([item.n, [list, i]]))))
    /** @param {Map<number, [any[], number]>} where @param {number} n @param {'open' | 'oneShot'} how */
    const lookahead = (where, n, how) => {
      const at = where.get(n)
      if (how === 'oneShot' || at === undefined) return [answer(n)]
      const [list, i] = at
      const turns = [scriptFor(list[i])]
      for (let j = i + 1; j < list.length && turns.length < 10; j++) if (list[j].kind !== 'oneShot' && list[j].kind !== 'preAborted') turns.push(scriptFor(list[j]))
      return turns
    }
    // 热身：另一份小排法（序号错开），跑完拨钟收干净，再取基线
    const warmPlan = planStress({ n: 130, workers: 8, batchSize: 130, seed: SEED + 1 })
    for (const item of warmPlan.items) item.n += 1_000_000
    const warmPosition = new Map(warmPlan.workers.flatMap((list) => list.map((item, i) => /** @type {[number, [any[], number]]} */ ([item.n, [list, i]]))))
    const route = await makeRoute(h, lib, { route: 'forge-h2-scripted', softCap: 8, hardCap: 16, scripts: (n, how) => (n >= 1_000_000 ? lookahead(warmPosition, n, how) : lookahead(position, n, how)) })
    try {
      const warm = await runPlan(route, warmPlan, {})
      await drain(route)
      const baseline = { resources: await resources(), heap: await heapAfterGc(gc), liveAfterWarm: route.live.size, processesAfterWarm: route.registry.processes }
      const maxBeforeMain = { processes: route.stats.maxProcesses, live: route.stats.maxLive }
      route.stats.maxProcesses = 0
      route.stats.maxLive = 0
      /** @type {Array<{ requests: number, heapUsed: number, processes: number, live: number }>} */
      const heap = []
      const tMix = performance.now()
      const stats = await runPlan(route, plan, {
        onBatch: async (_b, done) => {
          const used = await heapAfterGc(gc)
          heap.push({ requests: done, heapUsed: used ?? -1, processes: route.registry.processes, live: route.live.size })
        },
      })
      const mixMs = performance.now() - tMix
      const beforeDrain = { processes: route.registry.processes, live: route.live.size, bindings: route.bindings.size, clockTimers: route.clock.pending }
      await drain(route)
      const final = { resources: await resources(), heap: await heapAfterGc(gc) }
      const sessionsNone = stats.sessions
      const leftNotNone = []
      for (let w = 0; w < WORKERS; w++) for (let s = 1; s <= stats.sessions; s++) {
        const e = route.registry.get(`h2-w${w}-s${s}`, route.route)
        if (e !== undefined && (e.status !== 'none' || e.native !== null || e.stream !== null)) leftNotNone.push(`h2-w${w}-s${s}`)
      }
      // 观察：会话表里还留着几个表项（DSH 不给顶层会话发 session/disposed，表项只在 disposed、closeAll 时删），全部 disposed 之后堆回落多少
      const ids = []
      for (let w = 0; w < WORKERS; w++) for (let s = 1; s <= stats.sessions; s++) if (route.registry.get(`h2-w${w}-s${s}`, route.route) !== undefined) ids.push(`h2-w${w}-s${s}`)
      for (const id of ids) route.registry.sessionDisposed(id)
      const heapAfterDisposed = await heapAfterGc(gc)
      const registryEntries = { kept: ids.length, heapBefore: final.heap, heapAfterDisposed, freed: final.heap === null || heapAfterDisposed === null ? null : final.heap - heapAfterDisposed }
      const byKind = Object.fromEntries(Object.entries(stats.byKind).map(([k, v]) => [k, { n: v.n, ok: v.ok }]))
      const bad = Object.fromEntries(Object.entries(stats.byKind).filter(([, v]) => v.bad.length > 0).map(([k, v]) => [k, v.bad]))
      const total = Object.values(stats.byKind).reduce((a, v) => a + v.n, 0)
      const okTotal = Object.values(stats.byKind).reduce((a, v) => a + v.ok, 0)
      const above = resourcesAbove(baseline.resources, final.resources)
      const fromIndex = Math.max(0, heap.findIndex((x) => x.requests >= Math.min(1000, N / 2)))
      const trend = heapTrend(heap.filter((x) => x.heapUsed >= 0), fromIndex)
      const summary = {
        n: N, workers: WORKERS, batch: BATCH, seed: SEED, wallMs: Math.round(mixMs), counts: plan.counts, byKind, bad,
        abortToInterruptMs: distribution(stats.abortToInterrupt, ABORT_LIMIT_MS), abortToReleaseMs: distribution(stats.abortToRelease, ABORT_LIMIT_MS), keyHeldAfterAbort: stats.keyHeldAfterAbort,
        returnToInterruptMs: distribution(stats.returnToInterrupt, STALL_MS + 1000), notInterrupted: stats.notInterrupted, preAbortedWork: stats.preAbortedWork,
        finishInMailbox: { seen: stats.finishInMailboxSeen, notClosed: stats.finishInMailboxNotClosed }, listenersLeft: stats.listenersLeft, stuck: stats.stuck, paths: stats.paths, rebuildReasons: stats.rebuildReasons, suspendedThenEvicted: stats.suspendedThenEvicted, sessions: sessionsNone,
        natives: { opened: route.stats.opened, oneShots: route.stats.oneShots }, maxProcesses: route.stats.maxProcesses, maxLive: route.stats.maxLive, hardCap: 16, maxBeforeMain,
        warm: { byKind: Object.fromEntries(Object.entries(warm.byKind).map(([k, v]) => [k, { n: v.n, ok: v.ok }])), stuck: warm.stuck },
        baseline0, baseline, final, resourcesAbove: above, heap, heapTrendFromSecond: trend, beforeDrain, registryEntries,
        afterDrain: { processes: route.registry.processes, live: route.live.size, bindings: route.bindings.size, rows: route.registry.rows().length, clockTimers: route.clock.pending, notNone: leftNotNone.length },
        warnings: route.warnings.length, warningSamples: [...new Set(route.warnings.map((w) => w.slice(0, 80)))].slice(0, 10),
      }
      h.evidence('mix', summary)
      h.check(`${N} 次：${total} 次都照各类的预期结束（${okTotal} 次成立），没有卡住的`, total === N && okTotal === N && stats.stuck === 0, { byKind, bad, stuck: stats.stuck })
      h.check('signal 取消后 10 ms 内中断被调，键当场放掉（取消与 return 加 abort、出过内容后取消、在 next() 上等着时取消、finish 在信箱里时取消）',
        stats.abortToInterrupt.length === plan.counts.returnAbort + plan.counts.signalWaiting + plan.counts.signalMid + plan.counts.finishInMailbox
          && stats.abortToInterrupt.every((ms) => ms <= ABORT_LIMIT_MS) && stats.keyHeldAfterAbort === 0,
        { interrupt: summary.abortToInterruptMs, release: summary.abortToReleaseMs, keyHeldAfterAbort: stats.keyHeldAfterAbort })
      h.check(`只 return、原生沉默：停滞计时（${STALL_MS} ms）加 1 s 内中断被调`, stats.returnToInterrupt.length === plan.counts.returnOnly && stats.returnToInterrupt.every((ms) => ms <= STALL_MS + 1000), summary.returnToInterruptMs)
      h.check('进来时 signal 已中止的：没选号、没起任何原生', stats.preAbortedWork === 0 && (stats.byKind.preAborted?.ok ?? 0) === plan.counts.preAborted, { preAbortedWork: stats.preAbortedWork })
      h.check('每个被丢弃的进行中回合都中断了；采样完但 finish 没被取走的，原生被关掉', stats.notInterrupted === 0 && stats.finishInMailboxNotClosed === 0 && stats.finishInMailboxSeen === plan.counts.finishInMailbox,
        { notInterrupted: stats.notInterrupted, finishInMailbox: summary.finishInMailbox })
      h.check('signal 上没有残留的监听', stats.listenersLeft === 0, { listenersLeft: stats.listenersLeft })
      // 进程数按产品的算法（会话表的 processes：活原生 + 占着的名额；名额在关原生开始时就放出，不等关完）。还没关完的原生（含正在关的）另记成观察。
      h.check('进程数从不超过硬上限 16（会话表的进程数：活原生 + 占着的名额）', route.stats.maxProcesses <= 16, { maxProcesses: route.stats.maxProcesses, stillClosingIncludedMax: route.stats.maxLive })
      h.check('可拨时钟拨过回收时限后：名额、选号、此刻表、原生、会话表项、计时都归零',
        route.registry.processes === 0 && route.live.size === 0 && route.bindings.size === 0 && route.registry.rows().length === 0 && route.clock.pending === 0 && leftNotNone.length === 0, summary.afterDrain)
      h.check('getActiveResourcesInfo 回到基线（每种取 5 次里最少的）', Object.keys(above).length === 0, { baseline: baseline.resources, final: final.resources, above })
      h.check(`强制 GC 后堆不随请求数增长（跑到 1000 次之后到最后，增量 ≤ ${HEAP_GROWTH_LIMIT} 字节）`, trend.growth !== null && trend.growth <= HEAP_GROWTH_LIMIT, { trend, heap })
    } finally {
      route.handle()
    }
    // 观察：撤掉测试路由之后再 GC，堆与热身后的基线比
    await sleep(100)
    h.evidence('mix-after-unregister', { heapAfterUnregister: await heapAfterGc(gc) })
  }

  /** @type {Record<string, any>} */
  const specials = {}
  if (want('special1')) {
    const s = specials.one = await specialOne(h, lib)
    h.check('专项 1：挂起的主会话上同时来 10 个 auto-review：都答完、主会话没被挤（之后照常续答）、进程数不超过硬上限 4',
      s.suspended && s.allDone && s.mainAlive && s.sameNative && s.continued === 'stop' && s.maxProcesses <= 4 && s.afterDrain.processes === 0 && s.afterDrain.bindings === 0, s)
  }
  if (want('special2')) {
    const s = specials.two = await specialTwo(h, lib)
    h.check('专项 2：父会话挂在委派调用上时 4 个分叉子会话各带标题调用：父会话没被挤，子会话与标题都答完，排队的标题调用在 2 分钟（可拨时钟）内拿到名额，进程数不超过硬上限 5',
      s.mainsDone && s.titlesDone && s.parentAlive && s.advancedMs <= ONE_SHOT_WAIT_MS && s.maxProcesses <= 5 && s.afterDrain.processes === 0 && s.afterDrain.bindings === 0, s)
  }
  if (want('special3')) {
    const s = specials.three = await specialThree(h, lib)
    h.check('专项 3：硬上限被挂在委派调用上的会话占满时来一个摘要：当场关掉它所服务的会话、拿到名额答完（不拨钟），别的会话不动',
      s.suspendedAll && s.full === 4 && s.compactionDone && s.servedClosed && s.othersAlive && s.maxProcesses <= 4 && s.afterDrain.processes === 0, s)
  }
  if (want('stuck')) {
    const s = specials.stuck = await specialStuck(h, lib)
    h.check('卡死专项：不理中断与关闭的子进程都在时限内被 SIGKILL（进程不在了），且有上报；名额放出',
      s.cases.length === 5 && s.cases.every((/** @type {any} */ c) => c.signal === 'SIGKILL' && c.killMs !== null && c.killMs <= c.limitMs && c.gone) && s.forceKills === 5 && s.reported >= 5 && s.afterAll.processes === 0 && s.afterAll.live === 0, s)
  }
  if (want('reload')) {
    const s = specials.reload = await specialReload(h, lib)
    const transport = s.ends.filter((/** @type {any} */ e) => e.kind !== 'finish-given')
    h.check('重载：在途的流（停在 next() 上 3、出过块没读完 2、等名额 2）都以 TRANSPORT 结束，已交出 finish 的是 done；之后旧对象一块都不再交出',
      s.queuedWaiting && transport.length === 7 && transport.every((/** @type {any} */ e) => e.first === 'finish:error:TRANSPORT' && e.afterChunks === 0 && e.afterEnd === 'done')
        && s.ends.filter((/** @type {any} */ e) => e.kind === 'finish-given').every((/** @type {any} */ e) => e.first === 'done' && e.afterChunks === 0)
        && s.late.contentChunks === 0 && s.late.finish === 'error' && s.old.opensAfterDispose === 0 && s.old.processes === 0 && s.old.live === 0 && s.old.bindings === 0, s)
    h.check('重载：换上新对象后同一条路由照常答', s.fresh.finish === 'stop' && s.fresh.text, s.fresh)
  }
  h.evidence('specials', specials)
  const end = { resources: await resources(), heap: await heapAfterGc(gc), wallMs: Math.round(performance.now() - t0) }
  h.evidence('end', { baseline0, end, resourcesAboveBaseline0: resourcesAbove(baseline0.resources, end.resources) })
  if (want('mix') && only === null) h.check('全部做完后 getActiveResourcesInfo 回到这一行开始时的基线', Object.keys(resourcesAbove(baseline0.resources, end.resources)).length === 0, { baseline0: baseline0.resources, end: end.resources })
  if (guard !== null) {
    const now = orphanWatchers(process.pid).map((w) => w.pid)
    h.check('withGuard：跑完各段，看守进程还是开头那一个（一直在）', now.length === 1 && now[0] === guard.watchers[0], { before: guard.watchers, after: now })
  }
  return { wallMs: end.wallMs }
}
