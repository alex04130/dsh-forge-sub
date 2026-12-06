// kd-reuse-wiring（第 12 步，4.7 按池复用的第九项，kb-bypass 的 W、G4）：破坏复核的情形 W（写错的外层碰上环境里另一个活请求的上下文，
// 两道关都放行、把别人的 key 带上线）对真模块的 DshPiInner 跑——现在必须被拒。实验自建的池（kimi/p2，记录子类）：
//   Y（key B）经口子一，上游出第一块后停住等放行、上下文开着；Y 的帧在实验给的 fetch 里拍（旁观 fetch 放行之后才调它，帧里是 Y 的上下文）。
//   X 选 A：X 的第一次 next() 不经包装（直接迭代实例），在 Y 的帧里用七种方式调（同步、定时器、微任务、setImmediate、分离的 promise、
//   EventEmitter、worker 消息）→ 七种都抛 NOT_IN_OWN_STEP，上游 0 个，Y 的观察不动，Y 放行后照常完成。
//   对照：X0 没有环境上下文 → NO_REQUEST_CONTEXT；X8 环境是目录上下文 → NOT_A_STREAM_CONTEXT；X9 环境是已关的上下文 → CONTEXT_CLOSED；
//   XOK 经包装（口子一）、在 Y 的帧里推 → 带 A、观察是自己的。
//   G4：只在第一次 next() 经包装、之后直接推实例的生成器（记录子类记下的那一个），在 Y 的帧里推 → 照旧带 A、拿到自己的回答、计数不动：
//   照实记下「这一种测不出」（4.3）。
import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import { Worker } from 'node:worker_threads'
import {
  SANDBOX, PROFILE, ENV, ROUTE, KIMI_MODEL, KEYS,
  startUpstream, installRedirect, prepare, kimiWarnings, experimentInner, innerRequest, refusedDelta, labelOf, headerOf, sleep,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-reuse-wiring',
  item: '4.7 kd-reuse-wiring（kb-bypass 的 W、G4）',
  title: '真模块的 DshPiInner：写错的外层在本池另一个活请求的帧里推实例——七种方式都被拒为 NOT_IN_OWN_STEP；只包第一次 next() 的那种照实记下测不出',
  timeoutMs: 200_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
}

export async function run(h) {
  const data = { rows: [] }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const f = await prepare(h, { autoSwitch: false })
  let releaseY
  const yReleased = new Promise((r) => { releaseY = r })
  up.setPlan(async ({ tag, keyLabel }) => (tag === 'Y' ? { okAfterRelease: { text: `answer tag=Y key=${keyLabel}`, release: yReleased } } : { ok: { text: `answer tag=${tag} key=${keyLabel}` } }))
  const frames = new Map()
  const tapFetch = (url, init) => {
    let tag = null
    try { tag = /\btag=([\w.-]+)/.exec(JSON.stringify(JSON.parse(init?.body ?? 'null')?.messages ?? []))?.[1] ?? null } catch { tag = null }
    if (tag !== null && !frames.has(tag)) frames.set(tag, AsyncLocalStorage.snapshot())
    return globalThis.fetch(url, init)
  }
  const x = await experimentInner({ pool: 'kimi/p2', fetch: () => tapFetch })
  const { inner, record } = x

  // ── Y 起来，停在第一块之后 ──
  const yObserved = []
  const yIt = inner.attempt(KEYS.B, (o) => yObserved.push(o)).stream(innerRequest('kd wiring tag=Y'))
  const yChunks = []
  const yFirst = await yIt.next()
  yChunks.push(yFirst.value)
  await up.waitFor((r) => r.tag === 'Y' && r.outcome === 'holding-after-first')
  const yFrame = frames.get('Y')
  const instance = x.instance()
  h.check('W 前提：Y（选 B）经口子一在飞，停在第一块之后；拍到了 Y 的帧；Y 的 observe 收到一次 200',
    yFirst.done === false && typeof yFrame === 'function' && yObserved.length === 1 && yObserved[0].status === 200, { yFirst: yFirst.value?.type, yObserved })

  const ways = {
    'frame-sync': (fn) => yFrame(fn),
    'frame-timer': (fn) => new Promise((res, rej) => yFrame(() => setTimeout(() => fn().then(res, rej), 1))),
    'frame-microtask': (fn) => new Promise((res, rej) => yFrame(() => queueMicrotask(() => fn().then(res, rej)))),
    'frame-immediate': (fn) => new Promise((res, rej) => yFrame(() => setImmediate(() => fn().then(res, rej)))),
    'frame-detached': (fn) => yFrame(() => Promise.resolve().then(fn)),
    'frame-emitter': (fn) => { const e = new EventEmitter(); const p = new Promise((res, rej) => e.once('go', () => fn().then(res, rej))); yFrame(() => e.emit('go')); return p },
    'worker-message': (fn) => new Promise((res, rej) => {
      const w = yFrame(() => new Worker("const { parentPort } = require('node:worker_threads'); parentPort.on('message', (m) => parentPort.postMessage(m))", { eval: true }))
      w.once('message', () => { fn().then(res, rej).finally(() => w.terminate()) })
      w.postMessage('go')
    }),
  }
  const firstNext = (it) => it.next().then((r) => ({ done: r.done, type: r.value?.type ?? null }), (e) => ({ thrown: e?.code ?? String(e) }))
  const before = inner.stats().refused
  const n0 = up.records.length
  const yObservedBefore = yObserved.length

  // X0：不经包装、环境里没有上下文
  {
    const it = instance.stream(innerRequest('kd wiring tag=X0'))[Symbol.asyncIterator]()
    data.rows.push({ name: 'X0 bypass, no ambient context', tag: 'X0', result: await firstNext(it) })
  }
  // 七种：不经包装、第一次 next() 在 Y 的帧里
  let i = 1
  for (const [way, call] of Object.entries(ways)) {
    const tag = `X${i++}`
    const it = instance.stream(innerRequest(`kd wiring tag=${tag}`))[Symbol.asyncIterator]()
    data.rows.push({ name: `bypass, first next() via ${way} in Y's frame`, tag, result: await call(() => firstNext(it)) })
  }
  // X8：环境是目录上下文
  {
    let result = null
    record.hooks.afterResolveModel = async () => {
      const it = instance.stream(innerRequest('kd wiring tag=X8'))[Symbol.asyncIterator]()
      result = await firstNext(it)
    }
    await inner.resolveModel(ROUTE, KIMI_MODEL)
    record.hooks.afterResolveModel = null
    data.rows.push({ name: 'bypass, ambient = catalog context', tag: 'X8', result })
  }
  // X9：环境是已关的上下文
  {
    let frame = null
    record.hooks.beforeStream = () => { frame = AsyncLocalStorage.snapshot() }
    const w = inner.attempt(KEYS.D, () => {}).stream(innerRequest('kd wiring tag=decoy'))
    record.hooks.beforeStream = null
    await w.return()
    const it = instance.stream(innerRequest('kd wiring tag=X9'))[Symbol.asyncIterator]()
    data.rows.push({ name: 'bypass, ambient = closed context', tag: 'X9', result: await frame(() => firstNext(it)) })
  }
  // XOK：经包装，在 Y 的帧里推每一次 next()
  {
    const obs = []
    const it = inner.attempt(KEYS.A, (o) => obs.push(o)).stream(innerRequest('kd wiring tag=XOK'))
    const chunks = []
    for (;;) { const r = await yFrame(() => it.next()); if (r.done) break; chunks.push(r.value) }
    data.rows.push({ name: "correct wrapper (streamIn), every next() in Y's frame", tag: 'XOK', result: { text: chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), observed: obs } })
  }
  const delta = refusedDelta(before, inner.stats().refused)
  const upstreamOf = (tag) => up.records.filter((r) => r.tag === tag).map((r) => labelOf(String(headerOf(r, 'authorization')).replace(/^Bearer /, '')))
  for (const r of data.rows) r.upstream = upstreamOf(r.tag)
  data.guardDelta = delta
  data.yObservedDuringW = yObserved.slice(yObservedBefore)
  const bypass = data.rows.filter((r) => r.name.startsWith('bypass') && r.name.includes("in Y's frame"))
  h.check('W 七种「写错的外层在 Y 的活帧里推」（同步、定时器、微任务、setImmediate、分离 promise、EventEmitter、worker 消息）：resolveApiKey 都抛 NOT_IN_OWN_STEP，X 一个都没到上游',
    bypass.length === 7 && bypass.every((r) => r.result?.thrown === 'NOT_IN_OWN_STEP' && r.upstream.length === 0), bypass)
  const byTag = (t) => data.rows.find((r) => r.tag === t)
  h.check('W 对照：X0 没有环境上下文 → NO_REQUEST_CONTEXT；X8 环境是目录上下文 → NOT_A_STREAM_CONTEXT；X9 环境是已关的上下文 → CONTEXT_CLOSED；三个上游都是 0',
    byTag('X0').result?.thrown === 'NO_REQUEST_CONTEXT' && byTag('X8').result?.thrown === 'NOT_A_STREAM_CONTEXT' && byTag('X9').result?.thrown === 'CONTEXT_CLOSED'
      && ['X0', 'X8', 'X9'].every((t) => byTag(t).upstream.length === 0), { X0: byTag('X0'), X8: byTag('X8'), X9: byTag('X9') })
  h.check('W 对照 XOK：经包装、每一次 next() 都在 Y 的帧里推：上游是 A，拿到自己的回答，观察只有自己的一次',
    JSON.stringify(byTag('XOK').upstream) === '["A"]' && byTag('XOK').result.text === 'answer tag=XOK key=A' && byTag('XOK').result.observed.length === 1, byTag('XOK'))
  h.check('W 拒绝计数恰好是引出的：NOT_IN_OWN_STEP 7、NO_REQUEST_CONTEXT 1、NOT_A_STREAM_CONTEXT 1、CONTEXT_CLOSED 1；Y 的观察没被碰（这段时间里 Y 的 observe 一次没收到）',
    JSON.stringify(Object.entries(delta).sort()) === JSON.stringify(Object.entries({ NOT_IN_OWN_STEP: 7, NO_REQUEST_CONTEXT: 1, NOT_A_STREAM_CONTEXT: 1, CONTEXT_CLOSED: 1 }).sort()) && data.yObservedDuringW.length === 0,
    { delta, yObservedDuringW: data.yObservedDuringW })

  // ── G4：只在第一次 next() 经包装，之后直接推实例的生成器（在 Y 的帧里）──
  {
    const beforeG4 = inner.stats().refused
    const obs = []
    const w = inner.attempt(KEYS.A, (o) => obs.push(o)).stream(innerRequest('kd wiring tag=G4'))
    const raw = record.streams.at(-1)
    const chunks = []
    const first = await w.next()
    chunks.push(first.value)
    for (;;) { const r = await yFrame(() => raw.next()); if (r.done) break; chunks.push(r.value) }
    await w.return()
    const d = refusedDelta(beforeG4, inner.stats().refused)
    data.G4 = { upstream: upstreamOf('G4'), text: chunks.filter((c) => c?.type === 'text-delta').map((c) => c.text).join(''), observed: obs, refusedDelta: d, openAfter: inner.stats().openStreamContexts }
    h.check('G4 只在第一次 next() 经包装、之后每一次 next() 直接推实例的生成器（在 Y 的活帧里）：照旧带 A、拿到自己的回答、拒绝计数不动——照实记下「这一种测不出」（4.3：只靠口子一是唯一入口与评审守）',
      JSON.stringify(data.G4.upstream) === '["A"]' && data.G4.text === 'answer tag=G4 key=A' && obs.length === 1 && Object.keys(d).length === 0, data.G4)
  }

  // 收尾：放行 Y，Y 照常完成
  releaseY()
  for (;;) { const r = await yIt.next(); if (r.done) break; yChunks.push(r.value) }
  await sleep(50)
  data.y = { text: yChunks.filter((c) => c?.type === 'text-delta').map((c) => c.text).join(''), finish: yChunks.at(-1)?.reason?.kind ?? null, observed: yObserved, upstream: upstreamOf('Y') }
  data.stats = inner.stats()
  h.check('Y 放行后照常完成：回答是自己的、带 B，observe 只收到自己的一次；实验自建的池开着的 stream 上下文回到 0、只建过 1 个实例',
    data.y.text === 'answer tag=Y key=B' && data.y.finish === 'stop' && yObserved.length === 1 && JSON.stringify(data.y.upstream) === '["B"]' && data.stats.openStreamContexts === 0 && data.stats.constructions === 1, data.y)
  data.formalWarnings = await kimiWarnings(f)
  h.check('本模块的正式内层没被碰：describe() 没有 forge-kimi 的告警', data.formalWarnings.length === 0, data.formalWarnings)
  h.evidence('kd-reuse-wiring', data)
}
