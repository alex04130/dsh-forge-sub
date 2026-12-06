// kb-standalone：独立核查里不经 DSH 的几段（独立 Node，用 DSH 安装里的 @deepseek-ai/dsh-llm-pi-ai 与 pi-ai，经 kb-standalone.sh 软链；
// 在 bwrap --unshare-net 里跑，只有回环；假上游 127.0.0.1:3247）。
//   node break/kb-standalone.mjs <phase> <variant | hardened> <结果.json>
// phase：
//   cold   冷启动：进程里第一次用到内层就是 64 个请求同时（懒载 openai-completions.js、第一次建快照、第一次建实例都在并发里），两个池。
//   stale  被遗弃的请求 X（选 A）：消费方拿到第一块就不再拉、也不 return()；X 的回答照样收完，keep-alive 连接空出来。
//          之后 Y1..Y4（选 B）依次复用这条连接。用 diagnostics_channel 记下 undici 处理 Y 的各个时刻，环境里是谁的上下文；
//          并在「Y 的回应头到了」那一刻（undici:request:headers），就在那个环境里：
//            (a) 调内层实例的 resolveApiKey（DSH 的回调本身）看交出什么；
//            (b) 直接调 profile 里的 pi 提供方（带 (a) 交出的 key）看旁观 fetch 放不放行、上游收到什么。
//   pump   假想的「共用泵」提供方（不是 pi-ai 现在的样子）：第一个请求起一个长住的循环，之后的请求都排进去由它发。
//          R1、R2 同一把 key B，R3 用 A；看旁观 fetch 的 key 核对能不能发现「R2 的请求在 R1 的上下文里发出」。
//   suite  收紧版的正常回归：并发 64、换号、取消、目录、streamIn 同步抛错、载入自查、写错外层在活帧里推。
// 假 key 都是编的。
import { writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import diagnostics_channel from 'node:diagnostics_channel'
import { startKbUpstream, KB_KEYS, labelOf, KIMI_MODEL, trackContexts, gate, sleep, rand, openOuter, textOf, guardDelta, snapStats } from './kb-lib.mjs'

const [phase, flavor = 'variant', outFile] = process.argv.slice(2)
const PORT = 3247
process.env.FORGE_KIMI_PROBE_BASE_URL = `http://127.0.0.1:${PORT}/coding/v1`
const routeMod = flavor === 'hardened' ? await import('./hardened/route.js') : await import('../probe/route.js')
const innerMod = flavor === 'hardened' ? await import('./hardened/inner.js') : await import('../probe/inner.js')
const VALUES = Object.fromEntries(['A', 'B', 'C', 'D', 'E', 'F'].map((k) => [`FORGE_KIMI_KEY_${k}`, KB_KEYS[k]]))
const creds = { resolve: async (ref) => (VALUES[ref] === undefined ? undefined : { value: VALUES[ref] }) }
const out = { phase, flavor, node: process.version, execArgv: process.execArgv, asyncContextFrame: !process.execArgv.includes('--no-async-context-frame') }
const up = await startKbUpstream({ port: PORT })
const newControl = (pools) => {
  const control = routeMod.createKimiRoute({ credentials: () => creds, dshHome: mkdtempSync(join(tmpdir(), 'kb-sa-')), pools, label: `kb-${phase}` })
  const want = new Map()
  control.configure({ chooseKey: (o) => want.get(o.sessionId) })
  return { control, want }
}
const describeCtx = (tracker, control, poolId) => {
  const id = control.pool(poolId).inner.currentContextId()
  if (id === null) return { ctx: null }
  const e = tracker.byId(id)
  return { ctx: id, kind: e?.kind ?? '?', closed: e?.ctx.closed ?? null, keyInContext: labelOf(e?.ctx.apiKey) }
}
const authOf = (request) => {
  const h = request?.headers
  if (typeof h === 'string') return /authorization:\s*Bearer\s+(\S+)/i.exec(h)?.[1] ?? null
  if (Array.isArray(h)) { for (let i = 0; i < h.length; i += 2) if (String(h[i]).toLowerCase() === 'authorization') return String(h[i + 1]).replace(/^Bearer\s+/i, '') }
  return null
}
async function drainOuter(it) {
  const chunks = []
  let thrown = null
  try { for (;;) { const r = await it.next(); if (r.done) break; chunks.push(r.value) } } catch (error) { thrown = { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 240) } }
  return { text: textOf(chunks), finish: chunks.find((c) => c.type === 'finish')?.reason ?? null, thrown }
}

try {
  if (phase === 'cold') {
    const { control, want } = newControl('forge-kimi=A,B;forge-kimi-p2=C,D')
    const tracker = trackContexts(control)
    const N = 64
    const g = gate(N, { stepMs: 2 })
    const uniq = new Map()
    up.setPlan(async ({ tag }) => { await g.hold(); return { mode: 'ok', retryAfter: uniq.get(tag), pieces: 3, chunkDelayMs: rand(0, 4) } })
    out.constructionsBefore = Object.fromEntries([...control.pools.values()].map((p) => [p.poolId, p.inner.stats.constructions]))
    const keys = ['A', 'B', 'C', 'D']
    const before = snapStats(control)
    const t0 = Date.now()
    const results = await Promise.all(Array.from({ length: N }, (_, i) => {
      const k = keys[i % 4]; const route = k <= 'B' ? 'forge-kimi' : 'forge-kimi-p2'; const sid = `cold-${i}`; const tag = `C${i}`
      want.set(sid, k); uniq.set(tag, String(5000 + i))
      return drainOuter(openOuter(control, { route, sid, tag })).then((r) => ({ tag, sid, want: k, route, ...r }))
    }))
    out.ms = Date.now() - t0
    const recs = up.records
    const mismatch = recs.filter((r) => results.find((x) => x.tag === r.tag)?.want !== r.keyLabel).map((r) => ({ tag: r.tag, key: r.keyLabel }))
    const wrong = results.filter((r) => !(r.finish?.kind === 'stop' && r.text.includes(`tag=${r.tag} key=${r.want} `))).map((r) => ({ tag: r.tag, finish: r.finish, thrown: r.thrown }))
    const obsWrong = control.calls.filter((c) => c.sessionId.startsWith('cold-')).filter((c) => c.attempts[0]?.observed?.retryAfter !== uniq.get(results.find((r) => r.sid === c.sessionId).tag)).map((c) => ({ sid: c.sessionId, observed: c.attempts[0]?.observed }))
    out.result = {
      gateTimedOut: g.timedOut, upstream: recs.length, mismatch, wrong, obsWrong,
      guardDelta: guardDelta(before, snapStats(control)), innerStats: control.innerStats(), stillOpen: tracker.stillOpen(),
    }
    out.holds = !g.timedOut && recs.length === N && mismatch.length === 0 && wrong.length === 0 && obsWrong.length === 0 && Object.values(control.innerStats()).every((s) => s.constructions === 1 && s.fetchKeyMatched === N / 2 && Object.keys(s.fetchRefused).length === 0 && Object.keys(s.resolveThrew).length === 0) && tracker.stillOpen().length === 0
  }

  if (phase === 'stale') {
    const { control, want } = newControl('forge-kimi=A,B')
    const tracker = trackContexts(control)
    const P1 = control.pool('forge-kimi')
    up.setPlan(async ({ tag }) => (tag === 'X' ? { mode: 'ok', pieces: 6, chunkDelayMs: 15, retryAfter: '7001' } : { mode: 'ok', pieces: 2, retryAfter: tag === 'STALE' ? '7999' : String(7100 + Number(tag.slice(1))) }))
    // X：拿到第一块就遗弃
    want.set('sX', 'A')
    let it = openOuter(control, { route: 'forge-kimi', sid: 'sX', tag: 'X' })
    const first = await it.next()
    it = null
    await up.waitUntil((recs) => recs.some((r) => r.tag === 'X' && r.outcome === 'ok'))
    await sleep(60)
    if (typeof globalThis.gc === 'function') { for (let i = 0; i < 3; i++) { globalThis.gc(); await sleep(20) } }
    const xAttempt = control.calls.find((c) => c.sessionId === 'sX').attempts[0]
    const xEntry = tracker.byId(xAttempt.contextId)
    out.x = { firstChunk: first.value?.type, upstream: up.records.filter((r) => r.tag === 'X').map((r) => ({ key: r.keyLabel, outcome: r.outcome, port: r.socketPort })), ctx: xEntry.ctx.id, closedAfterUpstreamDone: xEntry.ctx.closed, keyInContextAfterUpstreamDone: labelOf(xEntry.ctx.apiKey), attemptOutcome: xAttempt.outcome }
    // diagnostics：undici 处理每个请求的各个时刻，环境里是谁
    const seen = []
    let attacked = false
    const attack = {}
    const statsBefore = snapStats(control)
    const onMsg = (name) => (msg) => {
      const key = labelOf(authOf(msg.request))
      const amb = describeCtx(tracker, control, 'forge-kimi')
      seen.push({ name, requestKey: key, ambient: amb })
      if (name === 'undici:request:headers' && key === 'B' && !attacked) {
        attacked = true
        attack.ambient = amb
        // (a) DSH 的回调本身：PiAiAdapter 构造时拿到的 resolveApiKey（实例的 config 在 JS 里看得见）
        const instance = P1.inner.getInstance()
        const profile = P1.inner.profileProvider() && instance.config.profiles().get('forge-kimi')
        attack.resolveApiKey = instance.config.resolveApiKey('forge-kimi', profile).then((v) => ({ returned: labelOf(v) }), (e) => ({ threw: e?.code ?? String(e) }))
        // (b) 直接调 profile 里的 pi 提供方，带 (a) 会交出的那把 key（A）；旁观 fetch 在这个环境里核对
        const provider = P1.inner.profileProvider()
        const model = provider.getModels().find((m) => m.id === KIMI_MODEL)
        const events = provider.streamSimple(model, { messages: [{ role: 'user', content: 'kb tag=STALE', timestamp: Date.now() }] }, { apiKey: KB_KEYS.A, maxRetries: 0 })
        attack.provider = (async () => { const types = []; let err = null; for await (const e of events) { types.push(e.type); if (e.type === 'error') err = e.error?.errorMessage ?? null } return { types: [...new Set(types)], error: err } })()
      }
    }
    const names = ['undici:request:create', 'undici:client:sendHeaders', 'undici:request:headers', 'undici:request:trailers']
    const handlers = names.map((n) => [n, onMsg(n)])
    for (const [n, f] of handlers) diagnostics_channel.subscribe(n, f)
    const ys = []
    for (let i = 1; i <= 4; i++) { const sid = `sY${i}`; want.set(sid, 'B'); ys.push({ tag: `Y${i}`, ...(await drainOuter(openOuter(control, { route: 'forge-kimi', sid, tag: `Y${i}` }))) }) }
    for (const [n, f] of handlers) diagnostics_channel.unsubscribe(n, f)
    attack.resolveApiKey = await attack.resolveApiKey
    attack.provider = await attack.provider
    await sleep(50)
    attack.upstreamStale = up.records.filter((r) => r.tag === 'STALE').map((r) => ({ key: r.keyLabel, outcome: r.outcome }))
    const xAfter = tracker.byId(xAttempt.contextId)
    out.y = ys.map((y) => ({ tag: y.tag, finish: y.finish?.kind ?? null, text: y.text, thrown: y.thrown }))
    out.upstream = up.records.map((r) => ({ n: r.n, tag: r.tag, key: r.keyLabel, port: r.socketPort, outcome: r.outcome }))
    out.diagnostics = seen.map((s) => ({ name: s.name, requestKey: s.requestKey, ambientCtx: s.ambient.ctx, ambientKind: s.ambient.kind ?? null, ambientClosed: s.ambient.closed ?? null, ambientKey: s.ambient.keyInContext ?? null }))
    out.attack = attack
    out.xObservedNow = xAttempt.observed
    out.xFetches = xAttempt.fetches.length
    out.xCtxAtEnd = { closed: xAfter.ctx.closed, keyInContext: labelOf(xAfter.ctx.apiKey) }
    out.guardDelta = guardDelta(statsBefore, snapStats(control))
    const ambientX = out.diagnostics.filter((d) => d.requestKey === 'B' && d.ambientCtx === xEntry.ctx.id)
    out.summary = {
      xLeftOpen: out.x.closedAfterUpstreamDone === false,
      xKeyLeftInContext: out.x.keyInContextAfterUpstreamDone,
      yEventsUnderXsContext: ambientX.length,
      yEventsUnderXsContextByName: ambientX.reduce((m, d) => { m[d.name] = (m[d.name] ?? 0) + 1; return m }, {}),
      sameSocket: new Set(up.records.filter((r) => r.tag !== 'STALE').map((r) => r.port)).size === 1,
      attackResolveApiKey: attack.resolveApiKey,
      attackUpstream: attack.upstreamStale,
    }
  }

  if (phase === 'pump') {
    const { PiAiAdapter } = await import('@deepseek-ai/dsh-llm-pi-ai')
    const { kimiCodingProvider } = await import('@earendil-works/pi-ai/providers/kimi-coding')
    const { AssistantMessageEventStream } = await import('@earendil-works/pi-ai/utils/event-stream')
    const kimi = kimiCodingProvider()
    const baseUrl = process.env.FORGE_KIMI_PROBE_BASE_URL
    const models = kimi.getModels().map((m) => ({ ...m, provider: 'forge-kimi', baseUrl }))
    // 假想的共用泵：第一个调用起一个长住循环（带着第一个调用的异步上下文），之后的调用排进去由它发
    const queue = []
    let wake = null
    let started = false
    const pumpStreamSimple = (fetch) => (m, c, o) => {
      const outStream = new AssistantMessageEventStream()
      queue.push({ m, c, o, outStream })
      if (!started) {
        started = true
        ;(async () => {
          for (;;) {
            while (queue.length > 0) {
              const job = queue.shift()
              ;(async () => { for await (const e of kimi.streamSimple(job.m, job.c, { ...job.o, fetch })) job.outStream.push(e); job.outStream.end() })()
            }
            await new Promise((r) => { wake = r })
          }
        })()
      } else if (wake !== null) { const w = wake; wake = null; w() }
      return outStream
    }
    let cached = null
    const buildProfiles = (observerFetch) => {
      if (cached?.fetch === observerFetch) return cached.map
      const piProvider = { id: 'forge-kimi', name: 'forge-kimi', baseUrl, auth: { apiKey: kimi.auth.apiKey }, getModels: () => models, stream: (m, c, o) => kimi.stream(m, c, { ...o, fetch: observerFetch }), streamSimple: pumpStreamSimple(observerFetch) }
      const profile = { provider: 'forge-kimi', displayName: 'forge-kimi', maxRequestImageBytes: 20 * 1024 * 1024, maxRequestImages: 50, imageOffloadCountQuantum: 10, requestImageBudgetCount: 20, requestImagePixelBudget: 2048 * 2048, streamIdleTimeoutMs: 300_000, retryPolicy: routeMod.ZERO_RETRY_POLICY, piProvider, modelErrors: new Map(), configuredMaxTokens: new Map() }
      cached = { fetch: observerFetch, map: new Map([['forge-kimi', profile]]) }
      return cached.map
    }
    const pool = innerMod.createPoolInner({ poolId: 'forge-kimi', route: 'forge-kimi', PiAiAdapter, buildProfiles, auth: routeMod.AUTH })
    // R1 等 R2 到了上游就回 200；R2 隔 80 ms 才回 429（限并发，retry-after 8002）——R2 的观察最后落在谁的记录上？
    up.setPlan(async ({ tag }) => {
      if (tag === 'R1') { await up.waitUntil((recs) => recs.some((r) => r.tag === 'R2'), 1500).catch(() => {}); return { mode: 'ok', retryAfter: '8001' } }
      if (tag === 'R2') return { mode: 'error', status: 429, errorType: 'rate_limit_reached_error', message: "You've reached your concurrent request limit", retryAfter: '8002', headerDelayMs: 80 }
      return { mode: 'ok', retryAfter: '8003' }
    })
    const request = (tag) => ({ provider: 'forge-kimi', model: KIMI_MODEL, messages: [{ role: 'user', content: [{ type: 'text', text: `kb tag=${tag}` }] }] })
    const runOne = async (tag, keyLabel) => {
      const ctx = pool.newContext({ kind: 'stream', keyId: keyLabel, apiKey: KB_KEYS[keyLabel] })
      const chunks = []
      let thrown = null
      try { for await (const c of pool.streamIn(ctx, request(tag))) chunks.push(c) } catch (error) { thrown = { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 200) } } finally { pool.close(ctx) }
      const finish = chunks.find((c) => c.type === 'finish')?.reason ?? null
      return { tag, keyLabel, ctx: ctx.id, ctxObject: ctx, finish: finish?.kind ?? null, failure: finish?.failure?.message?.slice(0, 200) ?? null, thrown, text: textOf(chunks), observedWhenItEnded: ctx.attempt.observed }
    }
    const p1 = runOne('R1', 'B')
    await up.waitUntil((recs) => recs.some((r) => r.tag === 'R1'))
    const p2 = runOne('R2', 'B')
    const p3 = runOne('R3', 'A')
    const rows = await Promise.all([p1, p2, p3])
    await sleep(200)
    // 结束后再读一遍记录：迟到的回应（闭包带着的上下文）会在请求结束后才写进去
    for (const r of rows) { r.observed = r.ctxObject.attempt.observed; r.fetchesInOwnRecord = r.ctxObject.attempt.fetches.length; delete r.ctxObject }
    out.rows = rows
    out.upstream = up.records.map((r) => ({ tag: r.tag, key: r.keyLabel, retryAfter: r.retryAfter, outcome: r.outcome }))
    out.stats = structuredClone(pool.stats)
    const r1 = rows[0]; const r2 = rows[1]; const r3 = rows[2]
    out.summary = {
      r2ReachedUpstream: out.upstream.some((u) => u.tag === 'R2'),
      r2Observed: r2.observed, r2FetchesInOwnRecord: r2.fetchesInOwnRecord,
      r1Observed: r1.observed, r1FetchesInOwnRecord: r1.fetchesInOwnRecord,
      r3ReachedUpstream: out.upstream.some((u) => u.tag === 'R3'), r3Failure: r3.failure,
      fetchRefused: pool.stats.fetchRefused,
    }
  }

  if (phase === 'suite') {
    const results = {}
    // 1 并发 64，两个池
    {
      const { control, want } = newControl('forge-kimi=A,B;forge-kimi-p2=C,D')
      const tracker = trackContexts(control)
      const N = 64
      const g = gate(N, { stepMs: 2 })
      const uniq = new Map()
      up.setPlan(async ({ tag }) => { await g.hold(); return { mode: 'ok', retryAfter: uniq.get(tag), pieces: 3 } })
      const n0 = up.records.length
      const keys = ['A', 'B', 'C', 'D']
      const rs = await Promise.all(Array.from({ length: N }, (_, i) => { const k = keys[i % 4]; const route = k <= 'B' ? 'forge-kimi' : 'forge-kimi-p2'; const sid = `s1-${i}`; const tag = `K${i}`; want.set(sid, k); uniq.set(tag, String(6000 + i)); return drainOuter(openOuter(control, { route, sid, tag })).then((r) => ({ tag, sid, want: k, ...r })) }))
      const recs = up.since(n0)
      results.concurrent = {
        upstream: recs.length, mismatch: recs.filter((r) => rs.find((x) => x.tag === r.tag)?.want !== r.keyLabel).length,
        wrong: rs.filter((r) => !(r.finish?.kind === 'stop' && r.text.includes(`tag=${r.tag} key=${r.want} `))).length,
        obsWrong: control.calls.filter((c) => c.attempts[0]?.observed?.retryAfter !== uniq.get(rs.find((r) => r.sid === c.sessionId).tag)).length,
        innerStats: control.innerStats(), stillOpen: tracker.stillOpen().length,
      }
      results.concurrent.holds = recs.length === N && results.concurrent.mismatch === 0 && results.concurrent.wrong === 0 && results.concurrent.obsWrong === 0 && Object.values(control.innerStats()).every((s) => s.constructions === 1 && Object.keys(s.resolveThrew).length === 0 && Object.keys(s.fetchRefused).length === 0)
      // 2 写错外层在活帧里推（W）
      const P1 = control.pool('forge-kimi')
      want.set('wY', 'B'); want.set('wX', 'A')
      up.setPlan(async ({ tag }) => (tag === 'WY' ? { mode: 'stall-after-first', retryAfter: '6901' } : { mode: 'ok', retryAfter: '6902' }))
      let yFrame = null
      const realFetch = globalThis.fetch
      globalThis.fetch = function (url, init) { if (String(init?.body ?? '').includes('tag=WY')) yFrame = AsyncLocalStorage.snapshot(); return realFetch.call(this, url, init) }
      const yAc = new AbortController()
      const yIt = openOuter(control, { route: 'forge-kimi', sid: 'wY', tag: 'WY', signal: yAc.signal })
      await yIt.next()
      globalThis.fetch = realFetch
      const statsW = snapStats(control)
      control.configure({ testBypassContext: true })
      const n1 = up.records.length
      const xIt = openOuter(control, { route: 'forge-kimi', sid: 'wX', tag: 'WX' })
      const xr = await (async () => { try { const r = await yFrame(() => xIt.next()); const rest = await drainOuter(xIt); return { first: r.value?.type ?? null, ...rest } } catch (error) { return { thrown: { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 200) } } } })()
      control.configure({ testBypassContext: false })
      yAc.abort('kb done'); try { await yIt.return(undefined) } catch { /* ignore */ }
      results.bypassUnderLiveFrame = { x: xr, upstreamForX: up.since(n1).filter((r) => r.tag === 'WX').map((r) => r.keyLabel), guardDelta: guardDelta(statsW, snapStats(control))['forge-kimi'] }
      results.bypassUnderLiveFrame.refused = results.bypassUnderLiveFrame.upstreamForX.length === 0 && /NOT_IN_OWN_STEP|KEY_ALREADY_ISSUED/.test(JSON.stringify(xr))
      // 3 streamIn 同步抛错（profiles() 抛）
      const saved = control.config.retryPolicy
      control.configure({ retryPolicy: null })
      want.set('sS', 'A')
      const sr = await drainOuter(openOuter(control, { route: 'forge-kimi', sid: 'sS', tag: 'SS' }))
      control.configure({ retryPolicy: saved })
      const sAttempt = control.calls.find((c) => c.sessionId === 'sS').attempts[0]
      const sCtx = tracker.byId(sAttempt.contextId)
      results.syncThrow = { thrown: sr.thrown, ctxClosed: sCtx.ctx.closed, keyInContext: labelOf(sCtx.ctx.apiKey) }
      // 4 目录
      results.catalog = { listModels: (await control.adapter.listModels('forge-kimi')).length, resolveModel: (await control.adapter.resolveModel('forge-kimi', KIMI_MODEL)).id }
      // 5 载入自查
      results.selfCheck = await control.selfCheck()
      results.selfCheckOk = results.selfCheck.ok
      // 6 取消：出第一块后停住，return()
      want.set('cC', 'A')
      up.setPlan(async () => ({ mode: 'stall-after-first', retryAfter: '6950' }))
      const n2 = up.records.length
      const cIt = openOuter(control, { route: 'forge-kimi', sid: 'cC', tag: 'CC' })
      await cIt.next()
      await cIt.return(undefined)
      await sleep(100)
      const cRec = up.since(n2)[0]
      const cAttempt = control.calls.find((c) => c.sessionId === 'cC').attempts[0]
      results.cancel = { clientClosedEarly: cRec?.clientClosedEarly ?? null, ctxClosed: tracker.byId(cAttempt.contextId).ctx.closed }
      results.stillOpenAtEnd = tracker.stillOpen()
    }
    // 7 换号：A 额度用尽 → B，十个同时
    {
      const { control } = newControl('forge-kimi=A,B')
      control.configure({ chooseKey: undefined, autoSwitch: true })
      control.pool('forge-kimi').state.set('A', 'kb')
      const tracker = trackContexts(control)
      const g = gate(10, { stepMs: 2 })
      up.setPlan(async ({ keyLabel }) => (keyLabel === 'A' ? (await g.hold(), { mode: 'error', status: 429, errorType: 'exceeded_current_quota_error', message: "You've reached your 5-hour usage limit", retryAfter: '30' }) : { mode: 'ok', retryAfter: '1', pieces: 2 }))
      const n0 = up.records.length
      const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => drainOuter(openOuter(control, { route: 'forge-kimi', sid: `sw-${i}`, tag: `SW${i}` })).then((r) => ({ tag: `SW${i}`, ...r }))))
      const recs = up.since(n0)
      results.switch = {
        completedOnB: rs.filter((r) => r.finish?.kind === 'stop' && r.text.includes('key=B ')).length,
        upstream: recs.length, perTag: Object.entries(recs.reduce((m, r) => { (m[r.tag] ??= []).push(r.keyLabel); return m }, {})).every(([, ks]) => ks.join('') === 'AB'),
        innerStats: control.innerStats()['forge-kimi'], stillOpen: tracker.stillOpen().length,
      }
    }
    out.results = results
    out.holds = results.concurrent.holds && results.bypassUnderLiveFrame.refused && results.syncThrow.ctxClosed === true && results.syncThrow.keyInContext === null
      && results.catalog.listModels === 6 && results.selfCheckOk === true && results.cancel.clientClosedEarly === true && results.cancel.ctxClosed === true
      && results.switch.completedOnB === 10 && results.switch.upstream === 20 && results.switch.perTag && results.stillOpenAtEnd.length === 0
  }
} catch (error) {
  out.error = { message: String(error?.message ?? error), stack: String(error?.stack ?? '').split('\n').slice(0, 6) }
}
await up.close()
if (outFile) writeFileSync(outFile, JSON.stringify(out, null, 2) + '\n')
console.log(JSON.stringify(out.summary ?? { holds: out.holds, error: out.error }, null, 0))
process.exit(0)
