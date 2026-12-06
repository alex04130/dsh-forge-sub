// kb-bypass：独立核查，在真 DSH 里（seams 沙箱，DSH 端口 3247，假上游 3246）看「两道关」到底独立不独立。
// 变体的笔记说（r-context-lost）：resolveApiKey 与旁观 fetch 是两道独立的关，外层写错（没进上下文）会明着失败，永远不会用错 key；
// L9 用的是「外层忘了进上下文、调用方环境里也没有上下文」。这里换成「外层忘了进上下文、调用方环境里恰好是本池另一个还在飞的请求的上下文」：
//   W  请求 Y（选 B）在飞、停在出第一块之后；打开变体自带的 testBypassContext（模拟包装写错），请求 X（选 A）的第一次 next()
//      分别在 Y 的帧里同步调 / Y 的帧里建的定时器 / 微任务 / setImmediate / 分离的 promise / EventEmitter / Y 的帧里建的 worker 的消息里调。
//      对照：X0 同样写错但环境里没有上下文（= 变体的 L9）；X7 写对（streamIn）但在 Y 的帧里推；X8 写错、环境是目录上下文；X9 写错、环境是已结束的上下文。
//   G4 只包第一次 next() 的包装（笔记说在这一版里也能过）：之后的每一次 next() 和 return() 都在别的活请求的帧里调。
//   S  streamIn 同步抛错（profiles() 抛）：上下文是不是还开着、key 还在（I4 有没有漏）。
// 只用变体自带的开关与控制面，变体的文件一个字不改。
import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import { Worker } from 'node:worker_threads'
import {
  startKbUpstream, kbEnv, NO_TITLE_PATCH, PROBE_LINK, KB_KEYS, KIMI_MODEL,
  trackContexts, installFetchTap, guardDelta, snapStats, openOuter, textOf, sleep, labelOf,
} from './kb-lib.mjs'
import { probe } from '../kr-lib.mjs'

export const meta = {
  id: 'kb-bypass',
  item: 'break/one-per-pool',
  title: '独立核查：外层写错时，环境里另一个活请求的上下文会不会让两道关都放行、把别人的 key 带上线',
  timeoutMs: 200_000,
  profile: { patch: [NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: kbEnv({ autoSwitch: false }),
}

/** 同一个 run 也给 kb-bypass-hardened.mjs 用（link 到 break/hardened 的收紧版，KB_HARDENED=1）：那时期望是「被拒」。 */
const HARDENED = process.env.KB_HARDENED === '1'

export async function run(h) {
  const control = probe()
  h.note(HARDENED ? '这一遍加载的是 break/hardened（H1–H4 收紧版）' : '这一遍加载的是变体本身的 probe/')
  const up = await startKbUpstream({ log: h.log })
  h.defer(() => up.close())
  const tracker = trackContexts(control)
  h.defer(() => tracker.restore())
  const tap = installFetchTap(control)
  h.defer(() => tap.restore())
  const want = new Map()
  control.configure({ chooseKey: (o) => want.get(o.sessionId) })
  const P1 = control.pool('forge-kimi')
  const uniq = new Map()
  let seq = 2000
  // Y：出第一块后停住（stall-after-first），一直开着；最后靠取消收尾
  up.setPlan(async ({ tag }) => (tag === 'Y' ? { mode: 'stall-after-first', retryAfter: uniq.get(tag) } : { mode: 'ok', pieces: 2, retryAfter: uniq.get(tag) }))
  const callsOf = (sid) => control.calls.filter((c) => c.sessionId === sid)
  const req = (tag, key) => { const sid = `kb-bypass-${tag}`; want.set(sid, key); uniq.set(tag, String(++seq)); return { tag, sid } }

  // ── Y 起来，停在第一块之后 ──
  const Y = req('Y', 'B')
  const yAc = new AbortController()
  const yIt = openOuter(control, { route: 'forge-kimi', sid: Y.sid, tag: Y.tag, signal: yAc.signal })
  const yFirst = await yIt.next()
  const yFrame = tap.frames.find((f) => f.tag === 'Y')
  const yCall = callsOf(Y.sid)[0]
  const yCtx = tracker.byId(yCall.attempts[0].contextId)
  h.check(HARDENED ? 'W 前提（收紧版）：Y（选 B）在飞，停在第一块之后；拍到了 Y 的帧（帧里是 Y 的上下文，开着；收紧版在放行 Y 的上游请求后已把 key 从上下文里清掉）' : 'W 前提：Y（选 B）在飞，停在第一块之后；拍到了 Y 的帧（帧里是 Y 的上下文，开着、带 B）',
    yFirst.done === false && yFrame !== undefined && yFrame.ctxIds['forge-kimi'] === yCtx.ctx.id && !yCtx.ctx.closed && labelOf(yCtx.ctx.apiKey) === (HARDENED ? null : 'B'),
    { yFirst: yFirst.value?.type, yFrameCtx: yFrame?.ctxIds, yCtx: yCtx.ctx.id })

  async function drain(it, firstCall) {
    const chunks = []
    let thrown = null
    try {
      let r = await firstCall(() => it.next())
      while (!r.done) { chunks.push(r.value); r = await it.next() }
    } catch (error) { thrown = { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 300) } }
    return { chunks, thrown }
  }
  const ways = {
    'frame-sync': (fn) => yFrame.run(fn),
    'frame-timer': (fn) => new Promise((res, rej) => yFrame.run(() => setTimeout(() => fn().then(res, rej), 1))),
    'frame-microtask': (fn) => new Promise((res, rej) => yFrame.run(() => queueMicrotask(() => fn().then(res, rej)))),
    'frame-immediate': (fn) => new Promise((res, rej) => yFrame.run(() => setImmediate(() => fn().then(res, rej)))),
    'frame-detached': (fn) => yFrame.run(() => Promise.resolve().then(fn)),
    'frame-emitter': (fn) => { const e = new EventEmitter(); const p = new Promise((res, rej) => e.once('go', () => fn().then(res, rej))); yFrame.run(() => e.emit('go')); return p },
    // worker：回声线程在 Y 的帧里建，'message' 监听器里推 X
    'worker-message': (fn) => new Promise((res, rej) => {
      const w = yFrame.run(() => new Worker("const { parentPort } = require('node:worker_threads'); parentPort.on('message', (m) => parentPort.postMessage(m))", { eval: true }))
      w.once('message', () => { fn().then(res, rej).finally(() => w.terminate()) })
      w.postMessage('go')
    }),
  }
  /** 推 X 的那一刻，本池环境里是谁的上下文（每种方式各记一次）。 */
  const ambientAt = {}
  for (const [way, call] of Object.entries(ways)) ways[way] = (fn) => call(() => { ambientAt[way] = P1.inner.currentContextId(); return fn() })

  // ── W：写错的外层，在 Y 的帧里推 ──
  const before = snapStats(control)
  const yFetchesBefore = yCall.attempts[0].fetches.length
  const n0 = up.records.length
  const rows = []
  control.configure({ testBypassContext: true })
  // X0：写错、环境里没有上下文（= 变体的 L9）
  {
    const X = req('X0', 'A')
    const it = openOuter(control, { route: 'forge-kimi', sid: X.sid, tag: X.tag })
    const r = await drain(it, (fn) => fn())
    rows.push({ name: 'X0 bypass, no ambient context', tag: X.tag, chose: 'A', ...summarize(X, r) })
  }
  let i = 1
  for (const [way, call] of Object.entries(ways)) {
    const X = req(`X${i++}`, 'A')
    const it = openOuter(control, { route: 'forge-kimi', sid: X.sid, tag: X.tag })
    const r = await drain(it, call)
    rows.push({ name: `bypass, first next() via ${way} in Y's frame`, tag: X.tag, chose: 'A', ...summarize(X, r) })
  }
  // X8：写错、环境是目录上下文（目录上下文里放着当前号的值）
  {
    const X = req('X8', 'A')
    const catalogCtx = P1.inner.newContext({ kind: 'catalog', keyId: 'A', apiKey: KB_KEYS.A })
    const catalogFrame = P1.inner.run(catalogCtx, () => AsyncLocalStorage.snapshot())
    const it = openOuter(control, { route: 'forge-kimi', sid: X.sid, tag: X.tag })
    const r = await drain(it, (fn) => catalogFrame(fn))
    P1.inner.close(catalogCtx)
    rows.push({ name: 'bypass, ambient = catalog context', tag: X.tag, chose: 'A', ...summarize(X, r) })
  }
  // X9：写错、环境是已结束的上下文
  {
    const X = req('X9', 'A')
    const deadCtx = P1.inner.newContext({ kind: 'stream', keyId: 'B', apiKey: KB_KEYS.B })
    const deadFrame = P1.inner.run(deadCtx, () => AsyncLocalStorage.snapshot())
    P1.inner.close(deadCtx)
    const it = openOuter(control, { route: 'forge-kimi', sid: X.sid, tag: X.tag })
    const r = await drain(it, (fn) => deadFrame(fn))
    rows.push({ name: 'bypass, ambient = closed context', tag: X.tag, chose: 'A', ...summarize(X, r) })
  }
  control.configure({ testBypassContext: false })
  // XOK：写对（streamIn），同样在 Y 的帧里推
  {
    const X = req('XOK', 'A')
    const it = openOuter(control, { route: 'forge-kimi', sid: X.sid, tag: X.tag })
    const r = await drain(it, ways['frame-sync'])
    rows.push({ name: 'correct wrapper (streamIn), first next() in Y\'s frame', tag: X.tag, chose: 'A', ...summarize(X, r) })
  }
  const delta = guardDelta(before, snapStats(control))
  const yFetchesAfter = yCall.attempts[0].fetches.length
  const yObservedNow = { ...yCall.attempts[0].observed }

  function summarize(X, r) {
    const recs = up.records.filter((rec) => rec.tag === X.tag)
    const call = callsOf(X.sid)[0]
    const a = call?.attempts[0]
    return {
      upstream: recs.map((rec) => ({ key: rec.keyLabel, retryAfter: rec.retryAfter })),
      xText: textOf(r.chunks), xFinish: r.chunks.find((c) => c.type === 'finish')?.reason ?? null, xThrown: r.thrown,
      xObserved: a?.observed ?? null, xFetchesInOwnRecord: a?.fetches.length ?? null, xOwnContext: a?.contextId ?? null,
      ownUniq: uniq.get(X.tag),
    }
  }
  const bypassRows = rows.filter((r) => r.name.includes("in Y's frame") && r.name.startsWith('bypass'))
  for (const r of rows) { const way = Object.keys(ways).find((w) => r.name.includes(`via ${w} `)); if (way) r.ambientAtFirstNext = ambientAt[way] ?? null }
  h.evidence('W-bypass-under-live-frame', { rows, guardDelta: delta, y: { ctx: yCtx.ctx.id, fetchesBefore: yFetchesBefore, fetchesAfter: yFetchesAfter, observedNow: yObservedNow, ownUniq: uniq.get('Y') }, upstream: up.since(n0).map((r) => ({ n: r.n, tag: r.tag, key: r.keyLabel, retryAfter: r.retryAfter })) })
  h.check('W 对照 X0（写错、环境里没上下文，= 变体 L9）：NO_REQUEST_CONTEXT，上游 0 个',
    rows[0].upstream.length === 0 && rows[0].xThrown?.code === 'NO_REQUEST_CONTEXT', rows[0])
  if (!HARDENED) {
    h.check('W 打破：写错的外层只要第一次 next() 落在 Y（本池另一个活请求）的帧里——同步、定时器、微任务、setImmediate、分离 promise、EventEmitter、worker 消息七种都一样——X 选的是 A，上游收到的却是 Y 的 B；resolveApiKey 没抛、旁观 fetch 的 key 核对放行，两道关都没拦',
      bypassRows.length === 7 && bypassRows.every((r) => r.ambientAtFirstNext === yCtx.ctx.id && r.upstream.length === 1 && r.upstream[0].key === 'B' && r.xThrown === null && r.xFinish?.kind === 'stop'),
      bypassRows.map((r) => ({ name: r.name, ambient: r.ambientAtFirstNext, chose: r.chose, upstream: r.upstream, thrown: r.xThrown })))
    h.check('W 打破：X 的观察记到了 Y 的记录上——X 自己的记录里 0 次 fetch、观察为空；Y 的记录多了 7 次 fetch，观察被最后一个 X 的回答覆盖（retry-after 不是 Y 自己的）',
      bypassRows.every((r) => r.xObserved === null && r.xFetchesInOwnRecord === 0) && yFetchesAfter - yFetchesBefore === 7 && yObservedNow.retryAfter !== uniq.get('Y'),
      { yFetchesBefore, yFetchesAfter, yObservedNow, yOwn: uniq.get('Y'), xOwn: bypassRows.map((r) => r.ownUniq) })
    h.check('W 唯一的信号：forge-kimi 的 resolveRepeatInContext 涨了 7（同一个上下文第二次交出 key 只计数、不拒绝）；fetchRefused 没涨',
      delta['forge-kimi'].resolveRepeatInContext === 7 && (delta['forge-kimi'].fetchRefused.KEY_MISMATCH ?? 0) === 0,
      delta['forge-kimi'])
  } else {
    h.check('W（收紧版）同样七种「写错的外层在 Y 的活帧里推」：resolveApiKey 抛 NOT_IN_OWN_STEP（不是 Y 自己的包装步），X 一个都没到上游',
      bypassRows.length === 7 && bypassRows.every((r) => r.ambientAtFirstNext === yCtx.ctx.id && r.upstream.length === 0 && r.xThrown?.code === 'NOT_IN_OWN_STEP'),
      bypassRows.map((r) => ({ name: r.name, ambient: r.ambientAtFirstNext, upstream: r.upstream, thrown: r.xThrown })))
    h.check('W（收紧版）Y 的记录没被碰：fetch 次数不变，观察仍是 Y 自己的（或还没有）；fetchRefused 没涨',
      yFetchesAfter === yFetchesBefore && (yObservedNow.retryAfter === undefined || yObservedNow.retryAfter === uniq.get('Y')) && Object.keys(delta['forge-kimi'].fetchRefused).every((k) => k === 'NOT_A_STREAM_CONTEXT'),
      { yFetchesBefore, yFetchesAfter, yObservedNow, delta: delta['forge-kimi'] })
  }
  const x8 = rows.find((r) => r.tag === 'X8'); const x9 = rows.find((r) => r.tag === 'X9'); const x7 = rows.find((r) => r.tag === 'XOK')
  h.check('W 对照：环境是目录上下文时 resolveApiKey 照样交出 key，但 fetch 拒绝（NOT_A_STREAM_CONTEXT），上游 0 个；环境是已结束的上下文时 CONTEXT_CLOSED，上游 0 个；写对的 streamIn 在 Y 的帧里推，上游是 A、观察记在 X 自己的记录上',
    x8.upstream.length === 0 && /NOT_A_STREAM_CONTEXT/.test(JSON.stringify(x8.xFinish ?? x8.xThrown)) && x9.upstream.length === 0 && x9.xThrown?.code === 'CONTEXT_CLOSED'
      && x7.upstream.length === 1 && x7.upstream[0].key === 'A' && x7.xObserved?.retryAfter === x7.ownUniq,
    { x7, x8, x9 })

  // ── G4：只包第一次 next() 的包装，之后在别人家的活帧里推 ──
  {
    const tag = 'G4'
    uniq.set(tag, String(++seq))
    const ctx = P1.inner.newContext({ kind: 'stream', keyId: 'A', apiKey: KB_KEYS.A })
    const inner = P1.inner.getInstance()
    const options = { provider: 'forge-kimi', model: KIMI_MODEL, messages: [{ role: 'user', content: [{ type: 'text', text: `kb tag=${tag}` }] }] }
    const it = P1.inner.run(ctx, () => inner.stream(options)[Symbol.asyncIterator]())
    const g4n0 = up.records.length
    const statsG4 = snapStats(control)
    const chunks = []
    let g4thrown = null
    try {
      let r = await P1.inner.run(ctx, () => it.next())
      while (!r.done) { chunks.push(r.value); r = await yFrame.run(() => it.next()) }
    } catch (error) { g4thrown = error?.code ?? String(error) }
    P1.inner.close(ctx)
    // 第二个：拿到第一块就在 Y 的帧里 return()
    const tag2 = 'G4r'
    uniq.set(tag2, String(++seq))
    const ctx2 = P1.inner.newContext({ kind: 'stream', keyId: 'A', apiKey: KB_KEYS.A })
    const it2 = P1.inner.run(ctx2, () => inner.stream({ ...options, messages: [{ role: 'user', content: [{ type: 'text', text: `kb tag=${tag2}` }] }] })[Symbol.asyncIterator]())
    let first2 = null; let ret2 = null; let g4rthrown = null
    try { first2 = await P1.inner.run(ctx2, () => it2.next()); ret2 = await yFrame.run(() => it2.return(undefined)) } catch (error) { g4rthrown = error?.code ?? String(error) }
    P1.inner.close(ctx2)
    await sleep(50)
    const recs = up.since(g4n0)
    const d = guardDelta(statsG4, snapStats(control))['forge-kimi']
    h.evidence('G4-first-next-only', { recs: recs.map((x) => ({ tag: x.tag, key: x.keyLabel, retryAfter: x.retryAfter, outcome: x.outcome, clientClosedEarly: x.clientClosedEarly })), text: textOf(chunks), guardDelta: d, first2: first2?.value?.type ?? null, ret2, g4thrown, g4rthrown })
    if (HARDENED) h.check('G4（收紧版）不经 streamIn、自己 run(ctx) 再 next() 的包装：被拒（NOT_IN_OWN_STEP），上游 0 个——收紧版只认 streamIn 这一个入口',
      recs.length === 0 && g4thrown === 'NOT_IN_OWN_STEP' && g4rthrown === 'NOT_IN_OWN_STEP', { recs: recs.length, g4thrown, g4rthrown })
    else h.check('G4 只包第一次 next() 的包装，之后每一次 next()/return() 都在 Y 的活帧里调：仍然带 A、拿到自己的回答；哨兵没动（笔记说这种错写法在这一版测不出来——这里在敌意的帧下也测不出来）',
      recs.length === 2 && recs.every((x) => x.keyLabel === 'A') && textOf(chunks).includes(`tag=${tag} key=A `) && d.resolveRepeatInContext === 0 && Object.keys(d.fetchRefused).length === 0,
      { recs: recs.map((x) => ({ tag: x.tag, key: x.keyLabel })), text: textOf(chunks), guardDelta: d })
  }

  // ── S：streamIn 同步抛错时上下文还开着吗 ──
  {
    const tag = 'S1'
    const sid = `kb-bypass-${tag}`
    want.set(sid, 'A')
    const savedPolicy = control.config.retryPolicy
    control.configure({ retryPolicy: null }) // profiles() 里算签名时读 retryPolicy.maxRetries → TypeError，在 streamIn 里同步抛
    const nS = up.records.length
    let thrown = null
    try { for await (const _ of openOuter(control, { route: 'forge-kimi', sid, tag })) { /* nothing */ } } catch (error) { thrown = { name: error?.name, code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 200) } }
    control.configure({ retryPolicy: savedPolicy })
    const call = callsOf(sid)[0]
    const a = call?.attempts[0]
    const e = a?.contextId ? tracker.byId(a.contextId) : null
    const leftOpen = e === null ? null : { id: e.ctx.id, closed: e.ctx.closed, keyStillInContext: labelOf(e.ctx.apiKey) }
    h.evidence('S-sync-throw-in-streamIn', { thrown, attempt: a === undefined ? null : { key: a.key, contextId: a.contextId, outcome: a.outcome, thrown: a.thrown }, callOutcome: call?.outcome ?? null, leftOpen, upstream: up.since(nS).length })
    if (!HARDENED) h.check('S 漏洞（I4）：streamIn 里同步抛错（这里是 profiles() 抛 TypeError）时，外层的 try/finally 还没进去——这次尝试的上下文一直开着、key 还在里面；尝试记录里 outcome 也是空的；上游 0 个',
      thrown !== null && leftOpen !== null && leftOpen.closed === false && leftOpen.keyStillInContext === 'A' && (a.outcome === null) && up.since(nS).length === 0,
      { thrown, leftOpen, attemptOutcome: a?.outcome ?? null })
    else h.check('S（收紧版）streamIn 同步抛错时就地关了上下文、清了 key（H4）；上游 0 个',
      thrown !== null && leftOpen !== null && leftOpen.closed === true && leftOpen.keyStillInContext === null && up.since(nS).length === 0,
      { thrown, leftOpen })
  }

  // 收尾：取消 Y
  yAc.abort('kb done')
  try { await yIt.return(undefined) } catch { /* ignore */ }
  await sleep(100)
  h.evidence('final', { innerStats: control.innerStats(), stillOpen: tracker.stillOpen() })
}
