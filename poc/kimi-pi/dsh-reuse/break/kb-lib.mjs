// kb-lib：独立核查（「试着弄坏它」）共用的东西。不是实验（没有 meta / run）。
// 只读用 ../kr-lib.mjs 与 ../probe/（变体本身一个字不改）。这里另起一个假上游：
//   - 每个请求按标签给一个独一无二的 retry-after（200 也带），旁观 fetch 记下的观察一眼就能看出是不是自己的；
//   - 回答方式：ok（可分块慢发）/ HTTP 错误 / 出头之前停住 / 出第一块后停住 / 出头后断开 / 出第一块后断开 / 等放行；
//   - 记下每个请求带的 key（换成标签记，不记原值以外的东西）、标签、结局、客户端是否提前断开。
// 端口：本组只用 3245–3249。DSH 用 3245，本假上游缺省 3246（都在 seams 沙箱自己的网络命名空间里）。
// 假 key 都是编的（sk-kimi-FAKE-…）。不出网。
import { createServer } from 'node:http'
import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import { Worker } from 'node:worker_threads'
import { KEYS, KIMI_MODEL, NO_TITLE_PATCH, PROBE_LINK, env, tagOf } from '../kr-lib.mjs'

export { KIMI_MODEL, NO_TITLE_PATCH, PROBE_LINK, tagOf }
/** 收紧版探针（break/hardened：probe/ 的副本，inner.js 按 H1–H4 收紧）。同一个包名，seams 里 link 到这个目录就加载它。 */
export const HARDENED_LINK = Object.freeze({ name: PROBE_LINK.name, path: new URL('./hardened', import.meta.url).pathname })
export const KB_UPSTREAM_PORT = 3246
export const KB_BASE_URL = `http://127.0.0.1:${KB_UPSTREAM_PORT}/coding/v1`
export const KB_KEYS = Object.freeze({
  ...KEYS,
  E: 'sk-kimi-FAKE-forge-key-E-7777777777777777',
  F: 'sk-kimi-FAKE-forge-key-F-8888888888888888',
})
export const KB_LABEL = Object.freeze(Object.fromEntries(Object.entries(KB_KEYS).map(([label, value]) => [value, label])))
export const labelOf = (value) => (value === undefined || value === null ? null : KB_LABEL[value] ?? 'other')
/** 三个池：forge-kimi（A、B、没值的 M）、forge-kimi-p2（C、D）、forge-kimi-p3（E、F）。 */
export const THREE_POOLS = 'forge-kimi=A,B,M;forge-kimi-p2=C,D;forge-kimi-p3=E,F'
export const ROUTE_OF_KEY = Object.freeze({ A: 'forge-kimi', B: 'forge-kimi', M: 'forge-kimi', C: 'forge-kimi-p2', D: 'forge-kimi-p2', E: 'forge-kimi-p3', F: 'forge-kimi-p3' })
export const OTHER_KEY = Object.freeze({ A: 'B', B: 'A', C: 'D', D: 'C', E: 'F', F: 'E' })

export function kbEnv({ autoSwitch = false, idleMs } = {}) {
  return {
    ...env({ retry: 'zero', autoSwitch, idleMs, pools: THREE_POOLS }),
    FORGE_KIMI_KEY_E: KB_KEYS.E,
    FORGE_KIMI_KEY_F: KB_KEYS.F,
    FORGE_KIMI_PROBE_BASE_URL: KB_BASE_URL,
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const rand = (a, b) => a + Math.floor(Math.random() * (b - a + 1))
export const pick = (list) => list[Math.floor(Math.random() * list.length)]

const CREATED = 1764900000
function chunk(id, model, choice) { return { id, object: 'chat.completion.chunk', created: CREATED, model, choices: [{ index: 0, ...choice }] } }
function okChunks(id, model, text, pieces = 2) {
  const out = [chunk(id, model, { delta: { role: 'assistant', content: '' }, finish_reason: null })]
  const size = Math.ceil(text.length / pieces)
  for (let i = 0; i < text.length; i += size) out.push(chunk(id, model, { delta: { content: text.slice(i, i + size) }, finish_reason: null }))
  out.push(chunk(id, model, { delta: {}, finish_reason: 'stop', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }))
  return out
}

/**
 * 假上游。plan({ tag, keyLabel, n, nForTag, rec }) 返回：
 *   { mode: 'ok', retryAfter?, pieces?, chunkDelayMs?, headerDelayMs?, hold?: Promise }
 *   { mode: 'error', status, retryAfter?, errorType?, message? }
 *   { mode: 'stall-before-headers' | 'stall-after-first' | 'destroy-after-headers' | 'destroy-after-first', retryAfter? }
 *   { mode: 'sse-error-after-first', retryAfter? }
 * 回答的正文里带「answer tag=<标签> key=<key 标签> n=<第几个请求>」。
 */
export async function startKbUpstream({ port = KB_UPSTREAM_PORT, log = () => {} } = {}) {
  const records = []
  const sockets = new Set()
  const perTag = new Map()
  let plan = () => ({ mode: 'ok' })
  let closing = false
  const waiters = new Set()
  const notify = () => { for (const w of [...waiters]) { if (w.pred(records)) { waiters.delete(w); w.resolve() } } }
  const server = createServer(async (req, res) => {
    const parts = []
    for await (const c of req) parts.push(c)
    let body = null
    try { body = JSON.parse(Buffer.concat(parts).toString('utf8')) } catch { body = null }
    const auth = req.headers.authorization ?? ''
    const keyLabel = auth.startsWith('Bearer ') ? labelOf(auth.slice(7)) : (auth === '' ? null : 'malformed')
    const { tag } = tagOf(body)
    const nForTag = (perTag.get(tag) ?? 0) + 1
    perTag.set(tag, nForTag)
    const rec = { n: records.length + 1, at: Date.now(), tag, nForTag, keyLabel, url: req.url, socketPort: req.socket.remotePort, outcome: 'pending', headersSentAt: null, closedAt: null, clientClosedEarly: null, retryAfter: null, status: null }
    records.push(rec)
    queueMicrotask(notify)
    res.on('close', () => {
      rec.closedAt = Date.now()
      rec.clientClosedEarly = !res.writableEnded && rec.serverDestroyed !== true && !closing
      notify()
    })
    let answer
    try { answer = (await plan({ tag, keyLabel, n: rec.n, nForTag, rec })) ?? { mode: 'ok' } } catch (error) { answer = { mode: 'error', status: 599, message: String(error) } }
    rec.mode = answer.mode
    const model = body?.model ?? KIMI_MODEL
    const id = `chatcmpl-kb-${rec.n}`
    const headers = (extra = {}) => ({ ...(answer.retryAfter === undefined ? {} : { 'retry-after': String(answer.retryAfter) }), ...extra })
    rec.retryAfter = answer.retryAfter === undefined ? null : String(answer.retryAfter)
    const text = `answer tag=${tag} key=${keyLabel} n=${rec.n}`
    const write = (obj) => { if (!res.destroyed) res.write(`data: ${JSON.stringify(obj)}\n\n`) }
    try {
      if (answer.headerDelayMs) await sleep(answer.headerDelayMs)
      if (answer.hold) await answer.hold
      if (res.destroyed) { rec.outcome = 'client-gone-before-answer'; return }
      if (answer.mode === 'stall-before-headers') { rec.outcome = 'stalled-before-headers'; return }
      if (answer.mode === 'error') {
        rec.status = answer.status
        res.writeHead(answer.status, headers({ 'content-type': 'application/json' }))
        res.end(JSON.stringify({ error: { message: answer.message ?? `kb error for tag=${tag}`, type: answer.errorType ?? 'kb_error' } }))
        rec.headersSentAt = Date.now()
        rec.outcome = `http-${answer.status}`
        return
      }
      rec.status = 200
      res.writeHead(200, headers({ 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }))
      res.flushHeaders()
      rec.headersSentAt = Date.now()
      if (answer.mode === 'destroy-after-headers') { rec.serverDestroyed = true; rec.outcome = 'destroyed-after-headers'; await sleep(5); res.socket?.destroy(); return }
      const chunks = okChunks(id, model, text, answer.pieces ?? 2)
      if (answer.mode === 'stall-after-first' || answer.mode === 'destroy-after-first' || answer.mode === 'sse-error-after-first') {
        write(chunks[0]); write(chunks[1])
        if (answer.mode === 'stall-after-first') { rec.outcome = 'stalled-after-first'; return }
        await sleep(answer.gapMs ?? 20)
        if (answer.mode === 'destroy-after-first') { rec.serverDestroyed = true; rec.outcome = 'destroyed-after-first'; res.socket?.destroy(); return }
        write({ error: { message: `kb stream failure tag=${tag}`, type: 'server_error' } }); res.end(); rec.outcome = 'sse-error-after-first'; return
      }
      for (const c of chunks) {
        write(c)
        if (answer.chunkDelayMs) await sleep(answer.chunkDelayMs)
        if (res.destroyed) { rec.outcome = 'client-gone-mid-stream'; return }
      }
      res.write('data: [DONE]\n\n')
      res.end()
      rec.outcome = 'ok'
    } catch (error) {
      rec.outcome = 'server-error:' + String(error?.message ?? error)
    } finally { notify() }
  })
  server.keepAliveTimeout = 5_000
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve) })
  log(`kb 假上游在 127.0.0.1:${port}`)
  return {
    records,
    setPlan(fn) { plan = fn },
    since(n) { return records.filter((r) => r.n > n) },
    waitUntil(pred, timeoutMs = 20_000) {
      if (pred(records)) return Promise.resolve()
      return new Promise((resolve, reject) => {
        const w = { pred, resolve: () => { clearTimeout(t); resolve() } }
        const t = setTimeout(() => { waiters.delete(w); reject(new Error(`kb 假上游 ${timeoutMs}ms 内没等到`)) }, timeoutMs)
        waiters.add(w)
      })
    },
    async close() { closing = true; for (const s of sockets) s.destroy(); await new Promise((r) => server.close(() => r())) },
  }
}

/** 等齐 n 个再按随机顺序放行（每个隔 stepMs）。 */
export function gate(n, { stepMs = 3, timeoutMs = 20_000 } = {}) {
  let arrived = 0
  let open
  const opened = new Promise((r) => { open = r })
  const timer = setTimeout(() => { result.timedOut = true; open() }, timeoutMs)
  const order = Array.from({ length: n }, (_, i) => i).sort(() => Math.random() - 0.5)
  const result = {
    timedOut: false,
    hold() {
      const k = arrived++
      if (arrived >= n) { clearTimeout(timer); open() }
      return opened.then(() => sleep((order[k % n] ?? 0) * stepMs))
    },
  }
  return result
}

/**
 * 控制面上的观测：每个池的 newContext 包一层，记下每个上下文对象和它建时的 key 标签（只记标签）。
 * 这是实验自己的插桩，不改变体的文件：route.js 经 pool.inner.newContext(...) 调，属性换掉就能看到。
 */
export function trackContexts(control) {
  const all = []
  const restore = []
  for (const pool of control.pools.values()) {
    const original = pool.inner.newContext
    pool.inner.newContext = (spec) => {
      const c = original(spec)
      all.push({ ctx: c, pool: pool.poolId, keyLabelAtCreate: labelOf(spec.apiKey), kind: spec.kind })
      return c
    }
    restore.push(() => { pool.inner.newContext = original })
  }
  return {
    all,
    byId: (id) => all.find((e) => e.ctx.id === id) ?? null,
    stillOpen: () => all.filter((e) => !e.ctx.closed).map((e) => ({ id: e.ctx.id, kind: e.kind, keyLabel: labelOf(e.ctx.apiKey) })),
    keyNotCleared: () => all.filter((e) => e.ctx.closed && e.ctx.apiKey !== undefined).map((e) => e.ctx.id),
    restore() { for (const r of restore) r() },
  }
}

/**
 * 「别人家的活上下文」：把 globalThis.fetch 换成一层，旁观 fetch 在某个请求的上下文里调它时，用 AsyncLocalStorage.snapshot()
 * 拍下那一刻的异步上下文（里面是那个请求的、还开着的、带 key 的上下文）。之后可以在这些帧里去推动别的请求。
 * 也可以按标签让 fetch 抛错（同步抛 / 异步拒绝 / 回应正文中途出错）。
 */
export function installFetchTap(control, { upstreamPort = KB_UPSTREAM_PORT } = {}) {
  const realFetch = globalThis.fetch
  const frames = []
  const faults = new Map() // tag → 'throw-sync' | 'reject-async' | 'body-error'
  const tapped = []
  globalThis.fetch = function tappedFetch(url, init) {
    if (!String(url).includes(`127.0.0.1:${upstreamPort}/`)) return realFetch.call(this, url, init)
    const ctxIds = Object.fromEntries([...control.pools.values()].map((p) => [p.poolId, p.inner.currentContextId()]))
    let tag = null
    try { tag = tagOf(JSON.parse(init?.body ?? 'null')).tag } catch { tag = null }
    frames.push({ tag, ctxIds, run: AsyncLocalStorage.snapshot() })
    if (frames.length > 400) frames.splice(0, frames.length - 400)
    tapped.push({ tag, ctxIds })
    const fault = tag === null ? undefined : faults.get(tag)
    if (fault === 'throw-sync') throw new Error(`kb fault: fetch threw synchronously for tag=${tag}`)
    if (fault === 'reject-async') return sleep(3).then(() => { throw new Error(`kb fault: fetch rejected for tag=${tag}`) })
    const p = realFetch.call(this, url, init)
    if (fault === 'body-error') {
      return p.then((res) => {
        const reader = res.body.getReader()
        let first = true
        const body = new ReadableStream({
          async pull(controller) {
            if (!first) { controller.error(new Error(`kb fault: body errored for tag=${tag}`)); reader.cancel().catch(() => {}); return }
            first = false
            const r = await reader.read()
            if (r.done) controller.close(); else controller.enqueue(r.value)
          },
        })
        return new Response(body, { status: res.status, headers: res.headers })
      })
    }
    return p
  }
  return {
    frames, faults, tapped,
    /** 随机挑一个别人家的帧（排除 exceptTag 自己的）；还没有就返回 null。 */
    foreignFrame(exceptTag) {
      const candidates = frames.filter((f) => f.tag !== exceptTag)
      return candidates.length === 0 ? null : pick(candidates)
    },
    restore() { globalThis.fetch = realFetch },
  }
}

/**
 * 在各种「别的异步上下文」里调 fn（返回 promise）。mode：
 *   plain             直接调
 *   frame             在别人家活请求的帧里同步调
 *   frame-timer       在那个帧里建 setTimeout，定时器里调
 *   frame-immediate   在那个帧里 setImmediate
 *   frame-microtask   在那个帧里 queueMicrotask
 *   frame-detached    在那个帧里注册的 .then 回调里调（分离的 promise）
 *   frame-emitter     监听器先在外面挂好，在那个帧里 emit（监听器跑在 emit 调用方的上下文里）
 *   decoy             在本池一个「诱饵」上下文里同步调（开着、带另一把 key、kind 是 stream）
 *   decoy-cross       在诱饵帧里再套另一个池的诱饵（两个池的上下文同时在）
 */
export function makeCaller({ tap, decoys }) {
  const emitter = new EventEmitter()
  emitter.setMaxListeners(10_000)
  let seq = 0
  // worker：一个回声线程，在别人家活请求的帧里建；它回的消息由 'message' 监听器处理，监听器里调 fn
  let worker = null
  const pendingWorker = new Map()
  const getWorker = (exceptTag) => {
    if (worker !== null) return worker
    const make = () => new Worker("const { parentPort } = require('node:worker_threads'); parentPort.on('message', (m) => parentPort.postMessage(m))", { eval: true })
    const f = tap.foreignFrame(exceptTag)
    worker = f === null ? decoys.runAny(make) : f.run(make)
    worker.unref()
    worker.on('message', (id) => { const job = pendingWorker.get(id); if (job) { pendingWorker.delete(id); job() } })
    return worker
  }
  const inFrame = (exceptTag, body) => {
    const f = tap.foreignFrame(exceptTag)
    if (f === null) return { used: 'decoy(no frame yet)', value: decoys.runAny(body) }
    return { used: `frame-of:${f.tag}`, value: f.run(body) }
  }
  return function callIn(mode, fn, { tag, pool } = {}) {
    switch (mode) {
      case 'plain': return { used: 'plain', promise: fn() }
      case 'frame': { const r = inFrame(tag, fn); return { used: r.used, promise: r.value } }
      case 'frame-timer': { let used; const promise = new Promise((res, rej) => { used = inFrame(tag, () => setTimeout(() => fn().then(res, rej), rand(0, 2))).used }); return { used, promise } }
      case 'frame-immediate': { let used; const promise = new Promise((res, rej) => { used = inFrame(tag, () => setImmediate(() => fn().then(res, rej))).used }); return { used, promise } }
      case 'frame-microtask': { let used; const promise = new Promise((res, rej) => { used = inFrame(tag, () => queueMicrotask(() => fn().then(res, rej))).used }); return { used, promise } }
      case 'frame-detached': { const r = inFrame(tag, () => Promise.resolve().then(fn)); return { used: r.used, promise: r.value } }
      case 'frame-emitter': {
        const name = `go-${++seq}`
        const promise = new Promise((res, rej) => emitter.once(name, () => fn().then(res, rej)))
        const r = inFrame(tag, () => emitter.emit(name))
        return { used: `emit-in:${r.used}`, promise }
      }
      case 'worker': {
        const id = ++seq
        const promise = new Promise((res, rej) => pendingWorker.set(id, () => fn().then(res, rej)))
        getWorker(tag).postMessage(id)
        return { used: 'worker-message', promise }
      }
      case 'decoy': return { used: `decoy:${pool}`, promise: decoys.runIn(pool, fn) }
      case 'decoy-cross': return { used: `decoy-cross:${pool}`, promise: decoys.runCross(pool, fn) }
      default: throw new Error(`unknown mode ${mode}`)
    }
  }
}
export const FOREIGN_MODES = Object.freeze(['plain', 'frame', 'frame-timer', 'frame-immediate', 'frame-microtask', 'frame-detached', 'frame-emitter', 'worker', 'decoy', 'decoy-cross'])
/** 收尾：关掉 worker 线程。 */
export function closeCallerWorkers() { /* worker 已 unref，进程退出时随之结束 */ }

/**
 * 诱饵：每个池一个开着的 stream 上下文，带本池「另一把」key。只用来当环境里的上下文，从不交给内层的迭代器。
 * 如果内层在任何一步读的是调用方环境里的上下文，而不是包装给的，就会拿到诱饵的 key——上游一看就知道。
 */
export function makeDecoys(control) {
  const decoyKey = { 'forge-kimi': 'B', 'forge-kimi-p2': 'D', 'forge-kimi-p3': 'F' }
  const made = new Map()
  for (const pool of control.pools.values()) {
    const k = decoyKey[pool.poolId]
    const ctx = pool.inner.newContext({ kind: 'stream', keyId: `decoy-${k}`, apiKey: KB_KEYS[k] })
    ctx.isDecoy = true
    made.set(pool.poolId, ctx)
  }
  const pools = [...control.pools.values()]
  return {
    made,
    runIn(poolId, fn) { const pool = control.pools.get(poolId); return pool.inner.run(made.get(poolId), fn) },
    runCross(poolId, fn) {
      const pool = control.pools.get(poolId)
      const other = pools.find((p) => p.poolId !== poolId)
      return other.inner.run(made.get(other.poolId), () => pool.inner.run(made.get(poolId), fn))
    },
    runAny(fn) { const pool = pick(pools); return pool.inner.run(made.get(pool.poolId), fn) },
    closeAll() { for (const [poolId, ctx] of made) control.pools.get(poolId).inner.close(ctx) },
  }
}

/** 本池计数的差：只看会说明「出事了」的几项。 */
export function guardDelta(before, after) {
  const out = {}
  for (const [poolId, a] of Object.entries(after)) {
    const b = before[poolId]
    const diff = (x, y) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, v - (y?.[k] ?? 0)]).filter(([, v]) => v !== 0))
    out[poolId] = {
      constructions: a.constructions - b.constructions,
      resolveCalls: a.resolveCalls - b.resolveCalls,
      resolveReturnedString: a.resolveReturnedString - b.resolveReturnedString,
      resolveThrew: diff(a.resolveThrew, b.resolveThrew),
      resolveRepeatInContext: a.resolveRepeatInContext - b.resolveRepeatInContext,
      fetchCalls: a.fetchCalls - b.fetchCalls,
      fetchRefused: diff(a.fetchRefused, b.fetchRefused),
      fetchKeyMatched: a.fetchKeyMatched - b.fetchKeyMatched,
      replayDegradeNoContext: a.replayDegradeNoContext - b.replayDegradeNoContext,
    }
  }
  return out
}
export const snapStats = (control) => Object.fromEntries([...control.pools.values()].map((p) => [p.poolId, structuredClone(p.inner.stats)]))
/** 哨兵安静：没抛、没拒、同一上下文没要第二次 key、没有无上下文的回放退化（构造次数另查：第一段会把懒建的实例建出来）。 */
export const quiet = (delta) => Object.values(delta).every((d) => Object.keys(d.resolveThrew).length === 0 && Object.keys(d.fetchRefused).length === 0 && d.resolveRepeatInContext === 0 && d.replayDegradeNoContext === 0)

/** 一次直接经登记的适配器对象发的请求（不经会话）：返回外层迭代器。 */
export function openOuter(control, { route, sid, tag, signal, text }) {
  const adapter = control.adapters.get(route)
  return adapter.stream({
    provider: route, model: KIMI_MODEL, sessionId: sid,
    messages: [{ role: 'user', content: [{ type: 'text', text: text ?? `kb tag=${tag}` }] }],
    ...(signal === undefined ? {} : { signal }),
  })[Symbol.asyncIterator]()
}
export const textOf = (chunks) => chunks.filter((c) => c?.type === 'text-delta').map((c) => c.text).join('')
