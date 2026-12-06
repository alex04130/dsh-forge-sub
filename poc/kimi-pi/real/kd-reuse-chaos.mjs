// kd-reuse-chaos（第 12 步，4.7 按池复用的第十项，kb-chaos 的 A–F）：三个池——插件登记的 forge-kimi（真路由 + 正式内层），加实验自建的
// p2（C、D）、p3（E、F）（副本里的 DshPiInner，记录子类）。每个请求一个独一无二的 retry-after（200 也带）。外层每一次 next() / return() / throw()
// 都从「别人家」的异步上下文里调（kb-lib 的那几种：别的活请求的帧——包在 globalThis.fetch 外的那一层在旁观 fetch 放行之后拍的、定时器、
// setImmediate、微任务、分离的 .then、EventEmitter、worker 消息、实验自建池里开着没迭代的诱饵上下文、两个池的诱饵套在一起）。
// forge-kimi 的请求从池的当前 key 起步：一批里一半在当前 key 是 A 时开始，到了上游之后 setCurrent B 再开始另一半；p2、p3 的请求自己给 key。
//   A 外来帧推每一次 next()（有的停 50–300 ms 再从别的帧恢复，有的同一刻从两个帧各调一次 next()），90 个。
//   B 取消与上游乱来：return() / throw() 在任意一步、abort 在任意时刻，都从别人家的帧里发；上游停在响应头前、第一块后停住、响应头后断、
//     第一块后断、流里报错、500、慢的 ok；90 个。真模块的空闲看门狗是 300 秒，所以停住的请求都配一个取消。「中途改配置让快照重建」不适用：
//     本模块的 profile 建一次不变，没有让快照重建的路（4.3），照实记成不适用。
//   D 目录风暴：300 次目录调用（登记的适配器对象的 listModels、resolveModel、prepareCall、imageRequestTarget，DSH 的 llm.listModels，
//     p2/p3 的 listModels、resolveModel）都从外来帧发起，同时 60 个 stream；forge-kimi 的当前 key 在 A、B 间轮转，A 的值在 A、A2 间换。
//   E 回调里抛错：包在 globalThis.fetch 外的那一层同步抛 / 异步拒 / 读到一半出错；上游 500；流里报错；p2 上给空 key（外层写错），
//     与同一把 key 上的健康请求同时。
//   F 真会话回合从外来帧发起 12 个，同时 24 个直接请求。
// 每段核对：上游每个请求带的都是它那次的 key（forge-kimi：开始时的当前 key；D 段轮转时在允许的几把里）；p2/p3 每次尝试的观察是自己的
// （或没有）；每个请求至多一个上游请求；目录调用一个上游请求也没发；拒绝计数不动（forge-kimi 看 describe()，p2/p3 看 stats()，E 段空 key
// 引出的 MISSING_CREDENTIAL 恰好等于空 key 的次数）；p2/p3 的上下文都关了。非空验：调 next/return/throw 时环境是别人开着的 stream 上下文
// （别人还在飞的请求的帧，或诱饵）的次数不少于 100。
import {
  SANDBOX, PROFILE, ENV, ROUTE, KIMI_MODEL, KEYS, REFS,
  startUpstream, installRedirect, installFrameTap, makeCaller, makeDecoys, FOREIGN_MODES, prepare, kimiWarnings, registeredAdapter,
  experimentInner, innerRequest, openSession, sayAndWait, refusedDelta, sleep, rand, pick, labelOf, headerOf, barrier, installedParts, liveCount,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-reuse-chaos',
  item: '4.7 kd-reuse-chaos（kb-chaos 的 A–F）',
  title: '真模块与实验自建的两个池：各种交错、取消、上游乱来、目录风暴、回调抛错、外来帧发起的会话下，key 与观察都不串、计数不动',
  timeoutMs: 420_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
}

export async function run(h) {
  const data = { sections: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const tap = installFrameTap()
  h.defer(() => tap.restore())
  const f = await prepare(h, { autoSwitch: false })
  const adapter = registeredAdapter(h)
  const llm = h.service('llm')
  const credentials = h.service('credentials')
  const parts = await installedParts()
  const liveBefore = liveCount(parts.PiAiAdapter)
  const pools = { p2: await experimentInner({ pool: 'kimi/p2' }), p3: await experimentInner({ pool: 'kimi/p3' }) }
  const decoys = makeDecoys(pools, { p2: KEYS.D, p3: KEYS.F })
  const callIn = makeCaller({ tap, decoys })
  const uniq = new Map()
  let uniqSeq = 1000
  const observed = new Map()
  const active = new Set()
  const ambient = {}
  const noteAmbient = (section, used) => {
    const bag = (ambient[section] ??= {})
    const m = /^(?:emit-in:)?frame-of:(.+)$/.exec(used ?? '')
    const kind = m !== null ? (active.has(m[1]) ? 'open-other' : 'ended-other') : /decoy/.test(used ?? '') ? 'decoy-open-other-key' : used
    bag[kind] = (bag[kind] ?? 0) + 1
  }
  const p2p3Refused = () => Object.fromEntries(Object.entries(pools).map(([n, x]) => [n, x.inner.stats().refused]))

  async function drive(spec) {
    const { tag, pool, section } = spec
    const ac = new AbortController()
    if (spec.abortBeforeStart) ac.abort('kd abort before start')
    const text = `kd chaos tag=${tag} want=${spec.want}`
    observed.set(tag, [])
    active.add(tag)
    const it = pool === ROUTE
      ? adapter.stream({ provider: ROUTE, model: KIMI_MODEL, sessionId: `kd-chaos-${tag}`, messages: [{ role: 'user', content: [{ type: 'text', text }] }], signal: ac.signal })[Symbol.asyncIterator]()
      : pools[pool].inner.attempt(spec.key ?? KEYS[spec.want], (o) => observed.get(tag).push(o)).stream(innerRequest(text, { signal: ac.signal }))
    const chunks = []
    const used = []
    let thrown = null
    let cancelled = null
    let step = 0
    let timer = null
    if (spec.abortAfterMs !== undefined) timer = setTimeout(() => { const r = callIn(spec.abortMode ?? 'frame', async () => { ac.abort('kd abort timer'); return null }, { tag, pool }); used.push(`abort@timer:${r.used}`) }, spec.abortAfterMs)
    try {
      for (;;) {
        if (spec.cancel !== undefined && step === spec.cancel.atStep && cancelled === null) {
          const { how, mode } = spec.cancel
          if (how === 'abort') { const r = callIn(mode, async () => { ac.abort('kd abort at step'); return null }, { tag, pool }); used.push(`abort:${r.used}`); noteAmbient(section, r.used); await r.promise; cancelled = 'abort' }
          if (how === 'return' || how === 'throw') {
            const r = callIn(mode, () => (how === 'return' ? it.return(undefined) : it.throw(new Error('kd throw'))), { tag, pool })
            used.push(`${how}:${r.used}`)
            noteAmbient(section, r.used)
            try { await r.promise } catch (error) { thrown = { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 160) } }
            cancelled = how
            break
          }
        }
        if (spec.pauseAt === step) await sleep(spec.pauseMs)
        if (spec.doubleAt === step) {
          // 两个 next() 从两个帧里各调一次：真正调到 it.next() 的先后由各自的方式定（定时器的晚、同步的早），生成器按调用的先后交块
          const called = []
          const r1 = callIn(pick(FOREIGN_MODES), () => { called.push(0); return it.next() }, { tag, pool })
          const r2 = callIn(pick(FOREIGN_MODES), () => { called.push(1); return it.next() }, { tag, pool })
          used.push(`double:${r1.used}|${r2.used}`)
          noteAmbient(section, r1.used); noteAmbient(section, r2.used)
          const both = await Promise.all([r1.promise, r2.promise])
          for (const k of called) if (!both[k].done) chunks.push(both[k].value)
          if (both.some((x) => x.done)) break
          step += 1
          continue
        }
        const r = callIn(spec.modes[step % spec.modes.length], () => it.next(), { tag, pool })
        used.push(r.used)
        noteAmbient(section, r.used)
        const res = await r.promise
        if (res.done) break
        chunks.push(res.value)
        step += 1
      }
    } catch (error) {
      thrown = { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 160) }
    } finally {
      if (timer !== null) clearTimeout(timer)
      active.delete(tag)
    }
    return { tag, pool, want: spec.want, used, cancelled, thrown, text: chunks.filter((c) => c?.type === 'text-delta').map((c) => c.text).join(''), finish: chunks.find((c) => c?.type === 'finish')?.reason ?? null }
  }
  const newReq = (section, i, pool, want) => { const tag = `${section}${i}`; uniq.set(tag, String(++uniqSeq)); return { tag, section, pool, want } }
  /** forge-kimi 的 want 为 A 的先开始、到了上游再 setCurrent B 开始 want 为 B 的；p2/p3 直接开始。 */
  async function launch(specs, n0, { waitA = true } = {}) {
    await f.setCurrent('A')
    const out = new Array(specs.length)
    specs.forEach((s, i) => { if (!(s.pool === ROUTE && s.want === 'B')) out[i] = drive(s) })
    const nA = specs.filter((s) => s.pool === ROUTE && s.want === 'A' && !s.abortBeforeStart && s.reaches !== false).length
    if (waitA && nA > 0) await up.waitUntil((recs) => recs.filter((r) => r.n > n0 && r.want === 'A').length >= nA, 30_000).catch(() => {})
    await f.setCurrent('B')
    specs.forEach((s, i) => { if (s.pool === ROUTE && s.want === 'B') out[i] = drive(s) })
    return Promise.all(out)
  }
  /** 核对一段。 */
  function audit(section, results, recs, refusedBefore, { allowNoUpstream = () => false, statusOf = () => 200, observedExpected = () => true, allowedKeys } = {}) {
    const problems = []
    for (const r of results) {
      const mine = recs.filter((x) => x.tag === r.tag)
      if (mine.length > 1) problems.push({ kind: 'more-than-one-upstream', tag: r.tag, n: mine.length })
      for (const x of mine) {
        const ok = allowedKeys !== undefined && r.pool === ROUTE ? allowedKeys.includes(x.keyLabel) : x.keyLabel === r.want
        if (!ok) problems.push({ kind: 'upstream-key-not-own', tag: r.tag, want: r.want, key: x.keyLabel })
      }
      if (mine.length === 0 && !allowNoUpstream(r)) problems.push({ kind: 'no-upstream', tag: r.tag, finish: r.finish, thrown: r.thrown })
      if (r.pool !== ROUTE) {
        const o = observed.get(r.tag) ?? []
        if (o.length > 1) problems.push({ kind: 'observed-more-than-once', tag: r.tag, observed: o })
        if (o.length === 1 && (o[0].retryAfter !== uniq.get(r.tag) || o[0].status !== statusOf(r.tag))) problems.push({ kind: 'observation-not-own', tag: r.tag, observed: o[0], own: uniq.get(r.tag) })
        if (o.length === 0 && mine.length === 1 && observedExpected(r.tag)) problems.push({ kind: 'observation-missing', tag: r.tag })
      }
    }
    const strays = recs.filter((x) => !results.some((r) => r.tag === x.tag)).map((x) => ({ tag: x.tag, key: x.keyLabel }))
    const refusedNow = p2p3Refused()
    const refused = Object.fromEntries(Object.keys(pools).map((n) => [n, refusedDelta(refusedBefore[n], refusedNow[n])]))
    return { section, problems, problemCount: problems.length, strays, upstream: recs.length, refused }
  }
  const results = {}

  // ── A ──
  {
    const N = 90
    const g = barrier(N, { timeoutMs: 40_000 })
    const planned = new Map()
    up.setPlan(async ({ tag, keyLabel }) => { await g.arrive(); await sleep(rand(0, 30)); return planned.get(tag) === 'error' ? { httpError: { status: 429, body: { error: { message: "You've reached your concurrent request limit", type: 'rate_limit_reached_error' } }, headers: { 'retry-after': uniq.get(tag) } } } : { ok: { text: `answer tag=${tag} key=${keyLabel}`, chunkDelayMs: rand(0, 8) }, retryAfter: uniq.get(tag) } })
    const specs = Array.from({ length: N }, (_, i) => {
      const pool = [ROUTE, 'p2', 'p3'][i % 3]
      const want = pool === ROUTE ? (i < 45 ? 'A' : 'B') : pool === 'p2' ? pick(['C', 'D']) : pick(['E', 'F'])
      const s = newReq('A', i, pool, want)
      planned.set(s.tag, i % 6 === 5 ? 'error' : 'ok')
      return { ...s, modes: Array.from({ length: 4 }, () => pick(FOREIGN_MODES)), ...(i % 5 === 0 ? { pauseAt: rand(1, 3), pauseMs: rand(50, 300) } : {}), ...(i % 7 === 0 ? { doubleAt: rand(1, 3) } : {}) }
    })
    const refusedBefore = p2p3Refused()
    const n0 = up.records.length
    const rs = await launch(specs, n0)
    await sleep(100)
    const a = audit('A', rs, up.since(n0), refusedBefore, { statusOf: (tag) => (planned.get(tag) === 'error' ? 429 : 200) })
    a.gateTimedOut = g.timedOut
    a.wrongText = rs.filter((r) => planned.get(r.tag) === 'ok' && !(r.finish?.kind === 'stop' && r.text.includes(`tag=${r.tag} key=${r.want}`))).map((r) => ({ tag: r.tag, want: r.want, finish: r.finish, thrown: r.thrown, text: r.text }))
    a.thrown = rs.filter((r) => r.thrown !== null).map((r) => ({ tag: r.tag, thrown: r.thrown }))
    data.sections.A = a
    results.A = rs
    h.evidence('A-foreign-drive', { audit: a, results: rs.map((r) => ({ tag: r.tag, pool: r.pool, want: r.want, used: r.used, finish: r.finish?.kind ?? null, thrown: r.thrown, text: r.text })) })
    h.check('A 90 个请求（三个池）每一步 next() 都从别人家的上下文里调（别的活请求的帧、诱饵、两池诱饵套叠、定时器/微任务/setImmediate/分离 promise/EventEmitter/worker、中途停、同一刻两次 next）：上游每个请求的 key 都是它那次的 key，p2/p3 的观察都是自己的，回答都是自己的；p2/p3 拒绝计数不动',
      !g.timedOut && a.problemCount === 0 && a.strays.length === 0 && a.wrongText.length === 0 && a.thrown.length === 0 && a.upstream === N && Object.values(a.refused).every((d) => Object.keys(d).length === 0),
      { problems: a.problems.slice(0, 5), wrongText: a.wrongText.slice(0, 3), thrown: a.thrown.slice(0, 3), upstream: a.upstream, refused: a.refused })
  }

  // ── B ──
  {
    const N = 90
    const planned = new Map()
    const modesB = ['ok', 'ok', 'ok', 'slow-ok', 'stall-after-first', 'stall-before-headers', 'destroy-after-headers', 'destroy-after-first', 'sse-error-after-first', 'error500']
    const cancels = ['none', 'none', 'return', 'throw', 'abort', 'abort-timer', 'abort-before-start']
    const specs = Array.from({ length: N }, (_, i) => {
      const pool = [ROUTE, 'p2', 'p3'][i % 3]
      const want = pool === ROUTE ? (i < 45 ? 'A' : 'B') : pool === 'p2' ? pick(['C', 'D']) : pick(['E', 'F'])
      const s = newReq('B', i, pool, want)
      const m = pick(modesB)
      planned.set(s.tag, m)
      let c = pick(cancels)
      if ((m === 'stall-after-first' || m === 'stall-before-headers') && c === 'none') c = 'abort-timer' // 看门狗 300 秒：停住的都配一个取消
      const spec = { ...s, modes: Array.from({ length: 4 }, () => pick(FOREIGN_MODES)), cancelKind: c, reaches: c !== 'abort-before-start' }
      if (c === 'return' || c === 'throw' || c === 'abort') spec.cancel = { how: c, atStep: rand(0, 3), mode: pick(FOREIGN_MODES) }
      if (c === 'abort-timer') { spec.abortAfterMs = rand(0, 120); spec.abortMode = pick(FOREIGN_MODES) }
      if (c === 'abort-before-start') spec.abortBeforeStart = true
      return spec
    })
    up.setPlan(async ({ tag, keyLabel }) => {
      const m = planned.get(tag)
      const ra = uniq.get(tag)
      await sleep(rand(0, 20))
      if (m === 'ok') return { ok: { text: `answer tag=${tag} key=${keyLabel}`, chunkDelayMs: rand(0, 6) }, retryAfter: ra }
      if (m === 'slow-ok') return { ok: { text: `answer tag=${tag} key=${keyLabel}`, chunkDelayMs: rand(10, 30) }, retryAfter: ra }
      if (m === 'stall-after-first') return { stall: 'after-first', text: 'partial', retryAfter: ra }
      if (m === 'stall-before-headers') return { stall: 'before-headers' }
      if (m === 'destroy-after-headers') return { stall: 'destroy-after-headers', retryAfter: ra }
      if (m === 'destroy-after-first') return { failAfterFirst: { text: 'partial then cut', how: 'destroy' }, retryAfter: ra }
      if (m === 'sse-error-after-first') return { failAfterFirst: { text: 'partial then error', how: 'sse-error' }, retryAfter: ra }
      return { httpError: { status: 500, body: { error: { message: 'kd chaos 500', type: 'server_error' } }, headers: { 'retry-after': ra } } }
    })
    const refusedBefore = p2p3Refused()
    const n0 = up.records.length
    const rs = await launch(specs, n0, { waitA: false })
    await sleep(300)
    const recs = up.since(n0)
    const cancelled = new Set(specs.filter((s) => s.cancelKind !== 'none').map((s) => s.tag))
    const stalls = new Set(specs.filter((s) => planned.get(s.tag).startsWith('stall')).map((s) => s.tag))
    const a = audit('B', rs, recs, refusedBefore, {
      allowNoUpstream: (r) => cancelled.has(r.tag),
      statusOf: (tag) => (planned.get(tag) === 'error500' ? 500 : 200),
      observedExpected: (tag) => !cancelled.has(tag) && planned.get(tag) !== 'stall-before-headers',
      allowedKeys: ['A', 'B'],
    })
    a.forgeKeysOwn = rs.filter((r) => r.pool === ROUTE).every((r) => recs.filter((x) => x.tag === r.tag).every((x) => ['A', 'B'].includes(x.keyLabel)))
    a.closedEarlyUnrelated = recs.filter((x) => x.clientClosedEarly && !cancelled.has(x.tag) && !stalls.has(x.tag)).map((x) => ({ tag: x.tag, outcome: x.outcome }))
    a.beforeStartReached = recs.filter((x) => specs.find((s) => s.tag === x.tag)?.abortBeforeStart).map((x) => x.tag)
    a.uncancelledOkWrong = rs.filter((r) => !cancelled.has(r.tag) && ['ok', 'slow-ok'].includes(planned.get(r.tag)) && !(r.finish?.kind === 'stop' && r.text.includes(`tag=${r.tag} `))).map((r) => ({ tag: r.tag, finish: r.finish, thrown: r.thrown, text: r.text }))
    a.outcomes = Object.entries(rs.reduce((m, r) => { const k = `${specs.find((s) => s.tag === r.tag).cancelKind}/${planned.get(r.tag)}→${r.thrown?.code ?? r.finish?.kind ?? (r.cancelled ?? 'none')}`; m[k] = (m[k] ?? 0) + 1; return m }, {}))
    a.snapshotRebuild = '不适用：本模块的 profile 建一次不变，没有让快照重建的路（4.3）'
    data.sections.B = a
    results.B = rs
    h.evidence('B-cancel-and-upstream-chaos', { audit: a, results: rs.map((r) => ({ tag: r.tag, pool: r.pool, want: r.want, cancel: specs.find((s) => s.tag === r.tag).cancelKind, upstreamMode: planned.get(r.tag), used: r.used, finish: r.finish?.kind ?? null, thrown: r.thrown, text: r.text })), upstream: recs.map((x) => ({ tag: x.tag, key: x.keyLabel, outcome: x.outcome, clientClosedEarly: x.clientClosedEarly, retryAfter: x.retryAfter })) })
    h.check('B 90 个请求：return()/throw() 在任意一步、abort 在任意时刻，都从别人家的上下文里发；上游停住/出头后断/出第一块后断/流里报错/500/慢的 ok：每个请求至多一个上游请求、带的是它那次的 key（forge-kimi 在 A、B 里），p2/p3 记下的观察要么没有、要么是自己的；abort-before-start 的一个都没到上游；p2/p3 拒绝计数不动',
      a.problemCount === 0 && a.strays.length === 0 && a.beforeStartReached.length === 0 && a.forgeKeysOwn && Object.values(a.refused).every((d) => Object.keys(d).length === 0),
      { problems: a.problems.slice(0, 5), beforeStartReached: a.beforeStartReached, refused: a.refused })
    h.check('B 被客户端提前断开的上游连接只属于被取消或停住的请求；没被取消的正常请求都完成、拿到自己的回答',
      a.closedEarlyUnrelated.length === 0 && a.uncancelledOkWrong.length === 0, { closedEarlyUnrelated: a.closedEarlyUnrelated, uncancelledOkWrong: a.uncancelledOkWrong.slice(0, 5), outcomes: a.outcomes })
  }

  // ── D：目录风暴 ──
  {
    const NS = 60
    const g = barrier(NS, { timeoutMs: 40_000 })
    up.setPlan(async ({ tag, keyLabel }) => { await g.arrive(); return { ok: { text: `answer tag=${tag} key=${keyLabel}`, chunkDelayMs: rand(0, 5) }, retryAfter: uniq.get(tag) } })
    const specs = Array.from({ length: NS }, (_, i) => {
      const pool = [ROUTE, 'p2', 'p3'][i % 3]
      const want = pool === ROUTE ? 'any' : pool === 'p2' ? pick(['C', 'D']) : pick(['E', 'F'])
      return { ...newReq('D', i, pool, want), modes: Array.from({ length: 3 }, () => pick(FOREIGN_MODES)) }
    })
    const refusedBefore = p2p3Refused()
    const n0 = up.records.length
    let rotating = true
    const rotations = []
    const rotator = (async () => {
      let k = 0
      while (rotating) {
        k += 1
        if (k % 2 === 0) await f.setCurrent(k % 4 === 0 ? 'A' : 'B').then(() => rotations.push(`current:${k % 4 === 0 ? 'A' : 'B'}`))
        else if (k % 3 === 0) await credentials.set(REFS.A, KEYS.A2).then(() => rotations.push('A=A2'))
        else await credentials.unset(REFS.A).then(() => rotations.push('A=A'))
        await sleep(rand(1, 6))
      }
    })()
    const catalog = []
    const catalogCalls = []
    const ops = [
      () => adapter.listModels(ROUTE).then((v) => `list:${v.length}`),
      () => adapter.resolveModel(ROUTE, KIMI_MODEL).then((v) => `resolve:${v.id}`),
      () => adapter.prepareCall(ROUTE, KIMI_MODEL).then((v) => `prepare:${v.model.id}`),
      () => Promise.resolve(adapter.imageRequestTarget(ROUTE, KIMI_MODEL, { width: 100, height: 100, bytes: 1000 })).then((v) => `image:${v.width}`),
      () => llm.listModels(ROUTE).then((v) => `llm.list:${v.length}`),
      () => pools.p2.inner.listModels(ROUTE).then((v) => `p2.list:${v.length}`),
      () => pools.p3.inner.resolveModel(ROUTE, KIMI_MODEL).then((v) => `p3.resolve:${v.id}`),
    ]
    for (let i = 0; i < 300; i++) {
      const op = ops[i % ops.length]
      const r = callIn(pick(FOREIGN_MODES), op, { tag: `cat${i}`, pool: pick(['p2', 'p3']) })
      noteAmbient('D', r.used)
      catalogCalls.push(Promise.resolve(r.promise).then((v) => catalog.push(v), (e) => catalog.push(`error:${e?.code ?? e?.message}`)))
    }
    const rs = await Promise.all(specs.map((s) => drive(s)))
    await Promise.all(catalogCalls)
    rotating = false
    await rotator
    await credentials.unset(REFS.A)
    await f.setCurrent('A')
    const recs = up.since(n0)
    const a = audit('D', rs.map((r) => (r.pool === ROUTE ? { ...r, want: 'any' } : r)), recs, refusedBefore, { allowedKeys: ['A', 'A2', 'B'] })
    a.catalogSummary = Object.entries(catalog.reduce((m, v) => { m[v] = (m[v] ?? 0) + 1; return m }, {}))
    a.badCatalog = catalog.filter((v) => !/^(list:6|resolve:kimi-for-coding|prepare:kimi-for-coding|image:100|llm\.list:6|p2\.list:6|p3\.resolve:kimi-for-coding)$/.test(v))
    a.wrongText = rs.filter((r) => !(r.finish?.kind === 'stop' && r.text.includes(`tag=${r.tag} `))).map((r) => ({ tag: r.tag, finish: r.finish, thrown: r.thrown }))
    a.rotations = rotations.length
    data.sections.D = a
    h.evidence('D-catalog-storm', { audit: a, rotations })
    h.check('D 300 个目录调用（从别人家的上下文里发）与 60 个 stream 同时，当前 key 在 A/B 间轮转、A 的值在 A/A2 间换：上游只收到 60 个 stream 请求（目录调用一个也没发），forge-kimi 的带的是 A、A2、B 之一，p2/p3 的带的是自己给的 key、观察是自己的；回答都是自己的',
      !g.timedOut && a.upstream === NS && a.problemCount === 0 && a.strays.length === 0 && a.wrongText.length === 0 && Object.values(a.refused).every((d) => Object.keys(d).length === 0),
      { upstream: a.upstream, problems: a.problems.slice(0, 5), strays: a.strays.slice(0, 5), wrongText: a.wrongText.slice(0, 3), refused: a.refused, rotations: rotations.length })
    h.check('D listModels 都回 6 个，resolveModel / prepareCall 都回 kimi-for-coding，imageRequestTarget 照常；p2/p3 拒绝计数不动',
      catalog.length === 300 && a.badCatalog.length === 0, { catalogSummary: a.catalogSummary, badCatalog: a.badCatalog.slice(0, 10) })
  }

  // ── E：回调里抛错 ──
  {
    const faultsOf = new Map()
    const specs = []
    let i = 0
    for (const fault of ['throw-sync', 'reject-async', 'body-error', 'error500', 'sse-error', 'healthy', 'healthy', 'healthy']) {
      for (const pool of [ROUTE, 'p2']) {
        for (let k = 0; k < 3; k++) {
          const want = pool === ROUTE ? 'A' : 'C'
          const s = newReq('E', i++, pool, want)
          faultsOf.set(s.tag, fault)
          if (['throw-sync', 'reject-async', 'body-error'].includes(fault)) tap.faults.set(s.tag, fault)
          specs.push({ ...s, modes: [pick(FOREIGN_MODES), pick(FOREIGN_MODES)] })
        }
      }
    }
    for (let k = 0; k < 3; k++) { const s = newReq('E', i++, 'p2', 'C'); faultsOf.set(s.tag, 'empty-key'); specs.push({ ...s, key: '', modes: ['plain'] }) }
    up.setPlan(async ({ tag, keyLabel }) => {
      const fault = faultsOf.get(tag)
      const ra = uniq.get(tag)
      if (fault === 'error500') return { httpError: { status: 500, body: { error: { message: 'kd chaos 500', type: 'server_error' } }, headers: { 'retry-after': ra } } }
      if (fault === 'sse-error') return { failAfterFirst: { text: 'partial then error', how: 'sse-error' }, retryAfter: ra }
      return { ok: { text: `answer tag=${tag} key=${keyLabel}`, chunkDelayMs: rand(0, 4) }, retryAfter: ra }
    })
    const refusedBefore = p2p3Refused()
    const n0 = up.records.length
    await f.setCurrent('A')
    const rs = await Promise.all(specs.map((s) => drive(s)))
    await sleep(200)
    const recs = up.since(n0)
    const a = audit('E', rs, recs, refusedBefore, {
      allowNoUpstream: (r) => ['throw-sync', 'reject-async', 'empty-key'].includes(faultsOf.get(r.tag)),
      statusOf: (tag) => (faultsOf.get(tag) === 'error500' ? 500 : 200),
      observedExpected: (tag) => !['throw-sync', 'reject-async', 'empty-key'].includes(faultsOf.get(tag)),
    })
    a.healthyWrong = rs.filter((r) => faultsOf.get(r.tag) === 'healthy' && !(r.finish?.kind === 'stop' && r.text.includes(`tag=${r.tag} key=${r.want}`))).map((r) => ({ tag: r.tag, finish: r.finish, thrown: r.thrown }))
    a.fetchFaultReached = recs.filter((x) => ['throw-sync', 'reject-async'].includes(faultsOf.get(x.tag))).map((x) => x.tag)
    a.emptyKey = rs.filter((r) => faultsOf.get(r.tag) === 'empty-key').map((r) => ({ tag: r.tag, thrown: r.thrown, finish: r.finish }))
    a.faultyOutcomes = rs.filter((r) => faultsOf.get(r.tag) !== 'healthy').map((r) => ({ tag: r.tag, pool: r.pool, fault: faultsOf.get(r.tag), finish: r.finish?.kind ?? null, code: r.finish?.failure?.code ?? r.thrown?.code ?? null }))
    data.sections.E = a
    h.evidence('E-callback-faults', a)
    for (const tag of faultsOf.keys()) tap.faults.delete(tag)
    h.check('E 回调里抛错（fetch 同步抛/异步拒/正文中途出错、上游 500、流里报错）与同一把 key 上的健康请求同时：健康的都完成、拿自己的回答（p2 的观察也是自己的）；出错的只坏它自己；fetch 抛错的没到上游；每个请求至多一个上游请求',
      a.problemCount === 0 && a.strays.length === 0 && a.healthyWrong.length === 0 && a.fetchFaultReached.length === 0, { problems: a.problems.slice(0, 5), healthyWrong: a.healthyWrong, fetchFaultReached: a.fetchFaultReached, faultyOutcomes: a.faultyOutcomes })
    h.check('E p2 上给空 key（外层写错）：三次都以 MISSING_CREDENTIAL 被拒、没到上游；p2 的拒绝计数恰好只多这三次 MISSING_CREDENTIAL，p3 不动',
      a.emptyKey.every((r) => r.thrown?.code === 'MISSING_CREDENTIAL') && JSON.stringify(a.refused.p2) === '{"MISSING_CREDENTIAL":3}' && Object.keys(a.refused.p3).length === 0, { emptyKey: a.emptyKey, refused: a.refused })
  }

  // ── F：真会话回合从外来帧发起，与直接请求同时 ──
  {
    up.setPlan(async ({ tag, keyLabel }) => { await sleep(rand(5, 30)); return { ok: { text: `answer tag=${tag} key=${keyLabel}`, chunkDelayMs: rand(0, 5) }, retryAfter: uniq.get(tag) } })
    await f.setCurrent('A')
    const refusedBefore = p2p3Refused()
    const n0 = up.records.length
    const sessionRuns = []
    const fModes = ['frame', 'frame-timer', 'frame-detached', 'frame-emitter', 'worker', 'decoy']
    for (let i = 0; i < 12; i++) {
      const tag = `F${i}`
      uniq.set(tag, String(++uniqSeq))
      const sid = await openSession(h, ROUTE)
      const r = callIn(fModes[i % fModes.length], () => sayAndWait(h, sid, `kd chaos session tag=${tag} want=A`, { timeoutMs: 90_000 }), { tag, pool: 'p2' })
      noteAmbient('F', r.used)
      sessionRuns.push(r.promise.then((t) => ({ tag, used: r.used, end: t.endReason.kind, text: t.text })))
    }
    const direct = Array.from({ length: 24 }, (_, i) => {
      const pool = [ROUTE, 'p2', 'p3'][i % 3]
      const want = pool === ROUTE ? 'A' : pool === 'p2' ? pick(['C', 'D']) : pick(['E', 'F'])
      return drive({ ...newReq('Fd', i, pool, want), modes: [pick(FOREIGN_MODES), pick(FOREIGN_MODES)] })
    })
    const sessions = await Promise.all(sessionRuns)
    const rs = await Promise.all(direct)
    await sleep(100)
    const recs = up.since(n0)
    const a = audit('F', rs, recs.filter((x) => !/^F\d+$/.test(x.tag ?? '')), refusedBefore)
    a.sessions = sessions
    a.sessionUpstream = recs.filter((x) => /^F\d+$/.test(x.tag ?? '')).map((x) => ({ tag: x.tag, key: x.keyLabel }))
    a.directWrong = rs.filter((r) => !(r.finish?.kind === 'stop' && r.text.includes(`tag=${r.tag} key=${r.want}`))).map((r) => ({ tag: r.tag, finish: r.finish, thrown: r.thrown }))
    data.sections.F = a
    h.evidence('F-sessions-from-foreign-frames', a)
    h.check('F 12 个真会话的回合从别人家的活帧（同步/定时器/分离 promise/EventEmitter/worker 消息/诱饵）里发起、与 24 个直接请求同时：会话都完成、拿到自己的回答，上游各一个请求、都带 A；直接请求的 key、回答、p2/p3 的观察都是自己的；p2/p3 拒绝计数不动',
      sessions.every((s) => s.end === 'completed' && s.text.includes(`tag=${s.tag} key=A`)) && a.sessionUpstream.length === 12 && a.sessionUpstream.every((x) => x.key === 'A')
        && a.problemCount === 0 && a.directWrong.length === 0 && Object.values(a.refused).every((d) => Object.keys(d).length === 0),
      { sessions, sessionUpstream: a.sessionUpstream, problems: a.problems.slice(0, 5), directWrong: a.directWrong, refused: a.refused })
  }

  // ── 收尾 ──
  await decoys.closeAll()
  await sleep(200)
  const openOther = Object.values(ambient).reduce((s, bag) => s + (bag['open-other'] ?? 0) + (bag['decoy-open-other-key'] ?? 0), 0)
  data.ambient = ambient
  h.check(`非空验：调 next()/return()/throw()（与 F 段发起会话）的那一刻，环境是别人开着的 stream 上下文（别人还在飞的请求的帧，或带另一把 key 的诱饵）共 ${openOther} 次，不少于 100`,
    openOther >= 100, ambient)
  data.final = {
    p2: pools.p2.inner.stats(), p3: pools.p3.inner.stats(), warnings: await kimiWarnings(f),
    liveBefore, liveAll: liveCount(parts.PiAiAdapter), liveP2: liveCount(pools.p2.record.instances[0]?.self?.constructor ?? Object), liveP3: liveCount(pools.p3.record.instances[0]?.self?.constructor ?? Object),
    redirect: redirect.seen,
  }
  h.evidence('final', data.final)
  h.check('全程：forge-kimi 的拒绝计数 0（describe() 没有 forge-kimi 的告警）；p2、p3 各只建过 1 个实例，开着的 stream 上下文都回到 0，拒绝计数只有 E 段空 key 的 3 次 MISSING_CREDENTIAL',
    data.final.warnings.length === 0 && data.final.p2.constructions === 1 && data.final.p3.constructions === 1 && data.final.p2.openStreamContexts === 0 && data.final.p3.openStreamContexts === 0
      && JSON.stringify(data.final.p2.refused) === '{"MISSING_CREDENTIAL":3}' && Object.keys(data.final.p3.refused).length === 0, data.final)
  void labelOf; void headerOf
}
