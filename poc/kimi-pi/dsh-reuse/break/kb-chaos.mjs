// kb-chaos：独立核查，在真 DSH 里直接对登记的适配器对象下手（seams 沙箱，DSH 端口 3245，假上游 3246）。
// 目的：让一个请求带上别人的 key、记下别人的观察、或者不带上下文到达上游。四段：
//   A  外层迭代器的每一次 next() 都从「别人家」的异步上下文里调：别的活请求的帧（同步 / 定时器 / setImmediate / 微任务 /
//      分离的 promise / EventEmitter）、本池开着的诱饵上下文（带本池另一把 key）、两个池的诱饵套在一起；中途停下再接着拉；
//      同一时刻从两个不同的帧各调一次 next()。三个池、90 个请求、上游等齐了乱序回，每个请求一个独一无二的 retry-after。
//   B  取消与上游乱来：return() / throw() 在任意一步、从别人家的帧里调；abort 在任意时刻、从别人家的帧里发；上游停住、出头后断、
//      出第一块后断、流里报错、500；中途改配置让 profiles() 换新快照。
//   D  目录风暴：300 个 listModels / resolveModel / prepareCall / imageRequestTarget / llm.listModels 与 60 个流同时，
//      当前号在 A、B、没值的 M 之间来回换，A 的值在 A 与 A2 之间来回换。
//   E  回调里抛错：fetch 同步抛 / 异步拒绝 / 回应正文中途出错、上游 500 / 流里报错、选到没值的 key，与正常请求同时、同一把 key。
//   F  真会话的回合从别人家的活帧里发起（DSH 整条回合机器继承那个环境），与直接请求同时。
//   「别人家的上下文」另有 worker 线程的消息监听器（线程在别人家的帧里建）。
// 每段都核对：上游每个请求带的 key 正是那次尝试的上下文建时的 key；每次尝试记下的观察是它自己的（retry-after 独一无二）；
// 每个上下文都关了、key 清了；变体自己的哨兵计数没有动；上游请求数 = 旁观 fetch 放行数。
import {
  startKbUpstream, kbEnv, NO_TITLE_PATCH, PROBE_LINK, KB_KEYS, ROUTE_OF_KEY, KIMI_MODEL,
  trackContexts, installFetchTap, makeCaller, makeDecoys, FOREIGN_MODES, guardDelta, snapStats, quiet,
  openOuter, textOf, gate, sleep, rand, pick, labelOf,
} from './kb-lib.mjs'
import { probe, openSession, sayAndWait } from '../kr-lib.mjs'

export const meta = {
  id: 'kb-chaos',
  item: 'break/one-per-pool',
  title: '独立核查：一个池一个内层实例，在各种交错下能不能让请求带错 key、记错观察、或不带上下文到达上游',
  timeoutMs: 400_000,
  profile: { patch: [NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: kbEnv({ autoSwitch: false }),
}

export async function run(h) {
  const control = probe()
  const up = await startKbUpstream({ log: h.log })
  h.defer(() => up.close())
  const tracker = trackContexts(control)
  h.defer(() => tracker.restore())
  const tap = installFetchTap(control)
  h.defer(() => tap.restore())
  const want = new Map()
  control.configure({ chooseKey: (o) => want.get(o.sessionId) })
  const decoys = makeDecoys(control)
  const callIn = makeCaller({ tap, decoys })
  const uniq = new Map()
  let uniqSeq = 1000
  const credentials = h.service('credentials')
  const llm = h.service('llm')

  const callOf = (sid) => control.calls.filter((c) => c.sessionId === sid)
  const attemptCtx = (a) => tracker.byId(a.contextId)
  /** 调 next() 的那一刻，本池环境里是什么上下文（证明「别人家的帧」真的是别人家的、开着、带别的 key）。 */
  const ambientCounts = {}
  function noteAmbient(route, chosen, section) {
    const id = control.pool(route).inner.currentContextId()
    const e = id === null ? null : tracker.byId(id)
    const kind = e === null ? 'none' : e.ctx.closed ? 'closed' : e.kind !== 'stream' ? 'catalog' : labelOf(e.ctx.apiKey) === chosen ? 'open-same-key' : 'open-other-key'
    const bag = (ambientCounts[section] ??= {})
    bag[kind] = (bag[kind] ?? 0) + 1
  }

  /** 一个请求：每一步用 modes 里的一种上下文调 next()。 */
  async function drive(spec) {
    const { tag, sid, route } = spec
    const ac = new AbortController()
    if (spec.abortBeforeStart) ac.abort('kb abort before start')
    const it = openOuter(control, { route, sid, tag, signal: ac.signal })
    const chunks = []
    const used = []
    let thrown = null
    let cancelled = null
    let step = 0
    let timer = null
    if (spec.abortAfterMs !== undefined) {
      timer = setTimeout(() => { const r = callIn(spec.abortMode ?? 'frame', async () => { ac.abort('kb abort timer'); return null }, { tag, pool: route }); used.push(`abort@timer:${r.used}`) }, spec.abortAfterMs)
    }
    try {
      for (;;) {
        if (spec.cancel !== undefined && step === spec.cancel.atStep && cancelled === null) {
          const { how, mode } = spec.cancel
          if (how === 'abort') {
            const r = callIn(mode, async () => { ac.abort('kb abort at step'); return null }, { tag, pool: route })
            used.push(`abort:${r.used}`); await r.promise; cancelled = 'abort'
          } else if (how === 'return') {
            const r = callIn(mode, () => { noteAmbient(route, want.get(sid), spec.section); return it.return(undefined) }, { tag, pool: route })
            used.push(`return:${r.used}`); await r.promise; cancelled = 'return'; break
          } else {
            const r = callIn(mode, () => { noteAmbient(route, want.get(sid), spec.section); return it.throw(new Error('kb consumer threw')) }, { tag, pool: route })
            used.push(`throw:${r.used}`); cancelled = 'throw'
            try { await r.promise } catch (error) { thrown = { code: error?.code ?? null, message: String(error?.message ?? error) } }
            break
          }
        }
        if (spec.doubleAt === step) {
          const m1 = pick(FOREIGN_MODES); const m2 = pick(FOREIGN_MODES)
          // 两个 next() 真正被调的先后由各自的方式决定（定时器的晚）：记下先后，按调用顺序收块
          let seqCall = 0; let o1 = 0; let o2 = 0
          const r1 = callIn(m1, () => { o1 = ++seqCall; noteAmbient(route, want.get(sid), spec.section); return it.next() }, { tag, pool: route }); const r2 = callIn(m2, () => { o2 = ++seqCall; noteAmbient(route, want.get(sid), spec.section); return it.next() }, { tag, pool: route })
          used.push(`double:${r1.used}|${r2.used}`)
          const [x, y] = await Promise.all([r1.promise, r2.promise])
          const ordered = o1 < o2 ? [x, y] : [y, x]
          for (const r of ordered) if (!r.done) chunks.push(r.value)
          if (x.done || y.done) break
          step += 2
          continue
        }
        const mode = spec.modes[step % spec.modes.length]
        const r = callIn(mode, () => { noteAmbient(route, want.get(sid), spec.section); return it.next() }, { tag, pool: route })
        used.push(r.used)
        const res = await r.promise
        if (res.done) break
        chunks.push(res.value)
        step += 1
        if (spec.pauseAt === step) await sleep(spec.pauseMs ?? 100)
      }
    } catch (error) {
      thrown ??= { code: error?.code ?? null, message: String(error?.message ?? error) }
    } finally { if (timer !== null) clearTimeout(timer) }
    const finish = chunks.find((c) => c?.type === 'finish')?.reason ?? null
    return { tag, sid, route, want: want.get(sid), used, chunks: chunks.length, text: textOf(chunks), finish, thrown, cancelled }
  }

  /** 每段收尾的核对。expectFor(tag) → { status, observedExpected: bool } */
  function audit(label, results, recs, statsBefore, { expectFor, allowNoUpstream = () => false } = {}) {
    const statsAfter = snapStats(control)
    const delta = guardDelta(statsBefore, statsAfter)
    const sids = new Set(results.map((r) => r.sid))
    const calls = control.calls.filter((c) => sids.has(c.sessionId))
    const attempts = calls.flatMap((c) => c.attempts.map((a, k) => ({ sid: c.sessionId, tag: results.find((r) => r.sid === c.sessionId)?.tag, k, a })))
    const problems = []
    // 上游：每个请求的标签认得，key 等于那次尝试的上下文建时的 key（第 k 个带这个标签的请求对第 k 次尝试）
    for (const rec of recs) {
      const res = results.find((r) => r.tag === rec.tag)
      if (res === undefined) { problems.push({ kind: 'upstream-unknown-tag', rec }); continue }
      const ats = attempts.filter((x) => x.tag === rec.tag)
      const at = ats[rec.nForTag - 1]
      const ctxLabel = at === undefined ? null : attemptCtx(at.a)?.keyLabelAtCreate ?? null
      const valueOfId = (label) => (label === 'A2' ? 'A' : label)
      if (at === undefined) problems.push({ kind: 'upstream-without-attempt', tag: rec.tag, n: rec.n, key: rec.keyLabel })
      else if (rec.keyLabel !== ctxLabel) problems.push({ kind: 'upstream-key-not-its-context', tag: rec.tag, n: rec.n, key: rec.keyLabel, contextKey: ctxLabel })
      else if (valueOfId(ctxLabel) !== at.a.key) problems.push({ kind: 'context-key-not-attempt-key', tag: rec.tag, contextKey: ctxLabel, attemptKey: at.a.key })
      else if (at.k === 0 && at.a.key !== res.want) problems.push({ kind: 'first-attempt-not-chosen-key', tag: rec.tag, attemptKey: at.a.key, chosen: res.want })
      if (rec.keyLabel !== null && ROUTE_OF_KEY[rec.keyLabel === 'A2' ? 'A' : rec.keyLabel] !== res.route) problems.push({ kind: 'upstream-key-other-pool', tag: rec.tag, key: rec.keyLabel, route: res.route })
    }
    // 观察：记下来的只能是自己的（retry-after 独一无二）
    for (const x of attempts) {
      const o = x.a.observed
      const exp = expectFor?.(x.tag)
      if (o !== null && o !== undefined) {
        if (o.retryAfter !== uniq.get(x.tag)) problems.push({ kind: 'observation-not-own', tag: x.tag, observed: o, own: uniq.get(x.tag) })
        else if (exp?.status !== undefined && o.status !== exp.status) problems.push({ kind: 'observation-status', tag: x.tag, observed: o, expected: exp.status })
      } else if (exp?.observedExpected) problems.push({ kind: 'observation-missing', tag: x.tag, outcome: x.a.outcome })
      if (x.a.fetches.length > 1) problems.push({ kind: 'more-than-one-fetch-in-context', tag: x.tag, fetches: x.a.fetches.length })
    }
    // 上下文：这段建的都关了、key 清了
    const ctxIds = new Set(attempts.map((x) => x.a.contextId).filter(Boolean))
    const ctxOpen = tracker.all.filter((e) => ctxIds.has(e.ctx.id) && !e.ctx.closed).map((e) => e.ctx.id)
    const ctxKeyKept = tracker.all.filter((e) => ctxIds.has(e.ctx.id) && e.ctx.apiKey !== undefined).map((e) => e.ctx.id)
    // 每个标签上游最多出现的次数 = 它的尝试数
    for (const r of results) {
      const n = recs.filter((rec) => rec.tag === r.tag).length
      const ats = attempts.filter((x) => x.tag === r.tag).length
      if (n > ats) problems.push({ kind: 'more-upstream-than-attempts', tag: r.tag, upstream: n, attempts: ats })
      if (n === 0 && ats > 0 && !allowNoUpstream(r)) problems.push({ kind: 'attempt-never-reached-upstream', tag: r.tag, outcome: attempts.find((x) => x.tag === r.tag)?.a.outcome })
    }
    const matched = Object.values(delta).reduce((s, d) => s + d.fetchKeyMatched, 0)
    const out = {
      label, requests: results.length, upstream: recs.length, fetchKeyMatched: matched, guardDelta: delta, guardsQuiet: quiet(delta),
      contextsOpen: ctxOpen, contextsKeyKept: ctxKeyKept, problems: problems.slice(0, 50), problemCount: problems.length,
      modesUsed: Object.fromEntries(Object.entries(results.flatMap((r) => r.used.map((u) => u.split(':')[0])).reduce((m, k) => { m[k] = (m[k] ?? 0) + 1; return m }, {}))),
    }
    return out
  }

  const pools = ['forge-kimi', 'forge-kimi-p2', 'forge-kimi-p3']
  const keysOf = { 'forge-kimi': ['A', 'B'], 'forge-kimi-p2': ['C', 'D'], 'forge-kimi-p3': ['E', 'F'] }
  let sidSeq = 0
  const newReq = (prefix, i) => {
    const route = pools[i % 3]
    const key = keysOf[route][Math.floor(i / 3) % 2]
    const sid = `kb-${prefix}-${++sidSeq}`
    want.set(sid, key)
    const tag = `${prefix}${i}`
    uniq.set(tag, String(++uniqSeq))
    return { tag, sid, route }
  }

  // ── A：外层从别人家的上下文里推 ──
  {
    const N = 90
    const g = gate(N, { stepMs: 2, timeoutMs: 30_000 })
    const planned = new Map()
    up.setPlan(async ({ tag }) => {
      await g.hold()
      const p = planned.get(tag) ?? { mode: 'ok' }
      return { ...p, retryAfter: uniq.get(tag) }
    })
    const specs = Array.from({ length: N }, (_, i) => {
      const base = newReq('A', i)
      const errorish = i % 6 === 5
      planned.set(base.tag, errorish ? { mode: 'error', status: 429, errorType: 'rate_limit_reached_error', message: "You've reached your concurrent request limit" } : { mode: 'ok', pieces: 4, chunkDelayMs: rand(0, 8) })
      const modes = Array.from({ length: 4 }, () => pick(FOREIGN_MODES))
      return { ...base, section: 'A', modes, ...(i % 5 === 0 ? { pauseAt: rand(1, 3), pauseMs: rand(50, 300) } : {}), ...(i % 7 === 0 ? { doubleAt: rand(1, 3) } : {}) }
    })
    const before = snapStats(control)
    const n0 = up.records.length
    const results = await Promise.all(specs.map((s) => drive(s)))
    await sleep(100)
    const recs = up.since(n0)
    const a = audit('A-foreign-drive', results, recs, before, { expectFor: (tag) => ({ status: planned.get(tag).mode === 'error' ? 429 : 200, observedExpected: true }) })
    a.gateTimedOut = g.timedOut
    a.completed = results.filter((r) => r.finish?.kind === 'stop').length
    a.errorFinish = results.filter((r) => r.finish?.kind === 'error').length
    a.thrown = results.filter((r) => r.thrown !== null).map((r) => ({ tag: r.tag, thrown: r.thrown }))
    a.wrongText = results.filter((r) => planned.get(r.tag).mode === 'ok' && !r.text.includes(`tag=${r.tag} key=${r.want} `)).map((r) => ({ tag: r.tag, want: r.want, text: r.text }))
    h.evidence('A-foreign-drive', { audit: a, results: results.map((r) => ({ tag: r.tag, route: r.route, want: r.want, used: r.used, finish: r.finish?.kind ?? null, thrown: r.thrown, text: r.text })), upstream: recs.map((r) => ({ n: r.n, tag: r.tag, key: r.keyLabel, retryAfter: r.retryAfter, outcome: r.outcome })) })
    h.check('A 90 个请求（三个池）每一步 next() 都从别人家的上下文里调（别的活请求的帧、诱饵上下文、两池诱饵套叠、定时器/微任务/setImmediate/分离 promise/EventEmitter、中途停、同时两次 next）：上游每个请求的 key 都是它那次尝试的上下文的 key，观察都是自己的，回答都是自己的',
      !g.timedOut && a.problemCount === 0 && a.wrongText.length === 0 && a.thrown.length === 0 && a.upstream === N && a.completed + a.errorFinish === N,
      { problemCount: a.problemCount, problems: a.problems.slice(0, 5), wrongText: a.wrongText.slice(0, 3), thrown: a.thrown.slice(0, 3), upstream: a.upstream, modesUsed: a.modesUsed })
    h.check('A 变体自己的哨兵一个没动（resolveApiKey 没抛、fetch 没拒、同一上下文没要第二次 key）；上游请求数 = 旁观 fetch 放行数；这段的上下文全部关了、key 清了；每个池仍只有一个实例',
      a.guardsQuiet && a.fetchKeyMatched === a.upstream && a.contextsOpen.length === 0 && a.contextsKeyKept.length === 0,
      { guardDelta: a.guardDelta, fetchKeyMatched: a.fetchKeyMatched, contextsOpen: a.contextsOpen.length })
  }

  // ── B：取消与上游乱来（中途改配置换快照） ──
  {
    const N = 90
    const planned = new Map()
    const reaches = new Map()
    const modesB = ['ok', 'ok', 'ok', 'stall-after-first', 'stall-before-headers', 'destroy-after-headers', 'destroy-after-first', 'sse-error-after-first', 'error500']
    const cancels = ['none', 'none', 'none', 'return', 'throw', 'abort', 'abort-timer', 'abort-before-start']
    const specs = Array.from({ length: N }, (_, i) => {
      const base = newReq('B', i)
      const m = pick(modesB)
      planned.set(base.tag, m === 'error500' ? { mode: 'error', status: 500 } : m === 'ok' ? { mode: 'ok', pieces: 6, chunkDelayMs: rand(5, 25) } : { mode: m })
      const c = pick(cancels)
      const modes = Array.from({ length: 4 }, () => pick(FOREIGN_MODES))
      const spec = { ...base, section: 'B', modes }
      if (c === 'return' || c === 'throw' || c === 'abort') spec.cancel = { how: c, atStep: rand(0, 3), mode: pick(FOREIGN_MODES) }
      if (c === 'abort-timer') { spec.abortAfterMs = rand(0, 80); spec.abortMode = pick(FOREIGN_MODES) }
      if (c === 'abort-before-start') spec.abortBeforeStart = true
      spec.cancelKind = c
      reaches.set(base.tag, c !== 'abort-before-start')
      return spec
    })
    up.setPlan(async ({ tag }) => ({ ...(planned.get(tag) ?? { mode: 'ok' }), retryAfter: uniq.get(tag), headerDelayMs: rand(0, 20) }))
    control.configure({ streamIdleTimeoutMs: 1500 })
    const before = snapStats(control)
    const n0 = up.records.length
    // 一半先发；发出后改配置（空闲超时 1.5 → 1.2 秒，profiles() 换新 Map、换新快照，在飞的请求留在旧快照上），再发另一半
    const first = specs.slice(0, 45).map((s) => drive(s))
    await sleep(30)
    const constructionsBefore = control.pool('forge-kimi').inner.stats.constructions
    control.configure({ streamIdleTimeoutMs: 1200 })
    const second = specs.slice(45).map((s) => drive(s))
    const results = await Promise.all([...first, ...second])
    await sleep(300)
    const recs = up.since(n0)
    const cancelledTags = new Set(specs.filter((s) => s.cancelKind !== 'none').map((s) => s.tag))
    const stallTags = new Set(specs.filter((s) => ['stall-after-first', 'stall-before-headers'].includes(planned.get(s.tag).mode)).map((s) => s.tag))
    const a = audit('B-cancel-and-upstream-chaos', results, recs, before, {
      expectFor: (tag) => {
        const p = planned.get(tag)
        const status = p.mode === 'error' ? p.status : 200
        const observedExpected = !cancelledTags.has(tag) && p.mode !== 'stall-before-headers'
        return { status, observedExpected }
      },
      allowNoUpstream: (r) => !reaches.get(r.tag) || cancelledTags.has(r.tag),
    })
    const closedEarlyUnrelated = recs.filter((r) => r.clientClosedEarly && !cancelledTags.has(r.tag) && !stallTags.has(r.tag)).map((r) => ({ tag: r.tag, mode: r.mode, outcome: r.outcome }))
    const beforeStartReached = recs.filter((r) => specs.find((s) => s.tag === r.tag)?.abortBeforeStart).map((r) => r.tag)
    const uncancelledOkWrong = results.filter((r) => !cancelledTags.has(r.tag) && planned.get(r.tag).mode === 'ok' && !(r.finish?.kind === 'stop' && r.text.includes(`tag=${r.tag} key=${r.want} `))).map((r) => ({ tag: r.tag, finish: r.finish, thrown: r.thrown, text: r.text }))
    const stallsNotEnded = results.filter((r) => stallTags.has(r.tag) && !cancelledTags.has(r.tag) && r.thrown?.code !== 'TIMEOUT' && r.finish?.kind !== 'error').map((r) => ({ tag: r.tag, finish: r.finish, thrown: r.thrown }))
    a.closedEarlyUnrelated = closedEarlyUnrelated
    a.beforeStartReached = beforeStartReached
    a.uncancelledOkWrong = uncancelledOkWrong
    a.stallsNotEnded = stallsNotEnded
    a.snapshotRebuiltMidFlight = { constructionsBefore, constructionsAfter: control.pool('forge-kimi').inner.stats.constructions }
    a.outcomes = Object.entries(results.reduce((m, r) => { const k = `${specs.find((s) => s.tag === r.tag).cancelKind}/${planned.get(r.tag).mode}→${r.thrown?.code ?? r.finish?.kind ?? (r.cancelled ?? 'none')}`; m[k] = (m[k] ?? 0) + 1; return m }, {}))
    h.evidence('B-cancel-and-upstream-chaos', { audit: a, results: results.map((r) => ({ tag: r.tag, route: r.route, want: r.want, cancel: specs.find((s) => s.tag === r.tag).cancelKind, upstreamMode: planned.get(r.tag).mode, used: r.used, finish: r.finish?.kind ?? null, thrown: r.thrown, text: r.text })), upstream: recs.map((r) => ({ n: r.n, tag: r.tag, key: r.keyLabel, mode: r.mode, outcome: r.outcome, clientClosedEarly: r.clientClosedEarly, retryAfter: r.retryAfter })) })
    h.check('B 90 个请求：return()/throw() 在任意一步、abort 在任意时刻，都从别人家的上下文里发；上游停住/出头后断/出第一块后断/流里报错/500；中途改配置换快照：上游每个请求的 key 都是它那次尝试的上下文的 key，记下的观察要么没有、要么是自己的',
      a.problemCount === 0 && a.beforeStartReached.length === 0,
      { problemCount: a.problemCount, problems: a.problems.slice(0, 5), beforeStartReached: a.beforeStartReached })
    h.check('B 被客户端提前断开的上游连接只属于被取消或停住超时的请求；没被取消的正常请求都完成、拿到自己的回答；停住而没被取消的都以超时结束',
      a.closedEarlyUnrelated.length === 0 && a.uncancelledOkWrong.length === 0 && a.stallsNotEnded.length === 0,
      { closedEarlyUnrelated: a.closedEarlyUnrelated, uncancelledOkWrong: a.uncancelledOkWrong.slice(0, 5), stallsNotEnded: a.stallsNotEnded.slice(0, 5), outcomes: a.outcomes })
    // 放行了却没到上游的：只能是被取消的（放行之后、连上或写出之前被 abort/return/throw 掐掉）
    const sidOf = new Map(specs.map((s) => [s.sid, s.tag]))
    const admittedNotArrived = control.calls.filter((c) => sidOf.has(c.sessionId)).flatMap((c) => c.attempts.filter((x) => x.fetches.length > 0).map(() => sidOf.get(c.sessionId))).filter((tag) => !recs.some((r) => r.tag === tag))
    a.admittedNotArrived = admittedNotArrived
    h.check('B 哨兵一个没动；上游请求数 = 旁观 fetch 放行数，差的只能是被取消的请求（放行后、发出前被掐掉）；取消、超时、出错的上下文也全部关了、key 清了；改配置后实例没有重建',
      a.guardsQuiet && a.fetchKeyMatched === a.upstream + admittedNotArrived.length && admittedNotArrived.every((t) => cancelledTags.has(t)) && a.contextsOpen.length === 0 && a.contextsKeyKept.length === 0 && a.snapshotRebuiltMidFlight.constructionsAfter === a.snapshotRebuiltMidFlight.constructionsBefore,
      { guardDelta: a.guardDelta, fetchKeyMatched: a.fetchKeyMatched, upstream: a.upstream, admittedNotArrived: admittedNotArrived.map((t) => ({ tag: t, cancel: specs.find((s) => s.tag === t).cancelKind })), contextsOpen: a.contextsOpen, contextsKeyKept: a.contextsKeyKept, snapshot: a.snapshotRebuiltMidFlight })
    control.configure({ streamIdleTimeoutMs: 300_000 })
  }

  // ── D：目录风暴 ──
  {
    const NS = 60
    const g = gate(NS, { stepMs: 2, timeoutMs: 30_000 })
    up.setPlan(async ({ tag }) => { await g.hold(); return { mode: 'ok', retryAfter: uniq.get(tag), pieces: 3, chunkDelayMs: rand(0, 5) } })
    const specs = Array.from({ length: NS }, (_, i) => ({ ...newReq('D', i), section: 'D', modes: Array.from({ length: 3 }, () => pick(FOREIGN_MODES)) }))
    const before = snapStats(control)
    const n0 = up.records.length
    const ctx0 = tracker.all.length
    let stop = false
    const P1 = control.pool('forge-kimi')
    const toggler = (async () => { const seq = ['A', 'B', 'M']; let i = 0; while (!stop) { P1.state.set(seq[i++ % 3], 'kb-toggle'); await sleep(rand(1, 6)) } })()
    const rotations = []
    const rotator = (async () => { let on = false; while (!stop) { on = !on; if (on) await credentials.set('FORGE_KIMI_KEY_A', KB_KEYS.A2); else await credentials.unset('FORGE_KIMI_KEY_A'); rotations.push(on ? 'A2' : 'A'); await sleep(rand(2, 8)) } })()
    const catalogResults = []
    const catalogOps = Array.from({ length: 300 }, (_, i) => async () => {
      const route = pick(pools)
      const adapter = control.adapters.get(route)
      const kind = pick(['listModels', 'resolveModel', 'prepareCall', 'imageRequestTarget', 'llm.listModels'])
      const mode = pick(FOREIGN_MODES)
      const r = callIn(mode, async () => {
        if (kind === 'listModels') return (await adapter.listModels(route)).length
        if (kind === 'resolveModel') return (await adapter.resolveModel(route, KIMI_MODEL)).id
        if (kind === 'prepareCall') return (await adapter.prepareCall(route, KIMI_MODEL)).model.id
        if (kind === 'imageRequestTarget') return JSON.stringify(adapter.imageRequestTarget(route, KIMI_MODEL, { id: 'att-kb', mediaType: 'image/png', width: 64, height: 64, bytes: 100 }))?.slice(0, 40) ?? null
        return (await llm.listModels(route)).length
      }, { tag: `cat${i}`, pool: route })
      try { catalogResults.push({ i, kind, route, used: r.used, value: await r.promise }) } catch (error) { catalogResults.push({ i, kind, route, used: r.used, error: { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 200) } }) }
    })
    // 流的发出摊开在整场风暴里（A 的值在 A/A2 间换的时候也有流在取 key）
    const streamsP = (async () => { const ps = []; for (const s of specs) { ps.push(drive(s)); await sleep(rand(0, 4)) } return Promise.all(ps) })()
    const catalogsP = (async () => { const running = []; for (const op of catalogOps) { running.push(op()); if (running.length % 10 === 0) await sleep(rand(0, 3)) } await Promise.all(running) })()
    const [results] = await Promise.all([streamsP, catalogsP])
    stop = true
    await Promise.all([toggler, rotator])
    await credentials.unset('FORGE_KIMI_KEY_A')
    P1.state.set('A', 'kb-reset')
    await sleep(100)
    const recs = up.since(n0)
    const a = audit('D-catalog-storm', results, recs, before, { expectFor: () => ({ status: 200, observedExpected: true }) })
    const catalogCtx = tracker.all.slice(ctx0).filter((e) => e.kind === 'catalog')
    a.catalog = {
      ops: catalogResults.length,
      byKind: Object.fromEntries(['listModels', 'resolveModel', 'prepareCall', 'imageRequestTarget', 'llm.listModels'].map((k) => [k, {
        n: catalogResults.filter((c) => c.kind === k).length,
        values: [...new Set(catalogResults.filter((c) => c.kind === k).map((c) => (c.error ? `error:${c.error.code}` : String(c.value))))].slice(0, 6),
      }])),
      contexts: catalogCtx.length,
      contextsOpen: catalogCtx.filter((e) => !e.ctx.closed).length,
      contextsKeyKept: catalogCtx.filter((e) => e.ctx.apiKey !== undefined).length,
      rotations: rotations.length,
    }
    a.a2Used = recs.filter((r) => r.keyLabel === 'A2').length
    a.wrongText = results.filter((r) => !(r.finish?.kind === 'stop' && r.text.includes(`tag=${r.tag} key=`))).map((r) => ({ tag: r.tag, finish: r.finish, thrown: r.thrown }))
    const listBad = catalogResults.filter((c) => (c.kind === 'listModels' || c.kind === 'llm.listModels') && !(c.value === 6 || c.value === 0))
    const resolveBad = catalogResults.filter((c) => (c.kind === 'resolveModel' || c.kind === 'prepareCall') && c.value !== KIMI_MODEL)
    h.evidence('D-catalog-storm', { audit: a, listBad, resolveBad, catalogSample: catalogResults.slice(0, 40), upstream: recs.map((r) => ({ n: r.n, tag: r.tag, key: r.keyLabel, retryAfter: r.retryAfter })) })
    h.check('D 300 个目录调用（从别人家的上下文里发）与 60 个流同时，当前号在 A/B/M 间来回换、A 的值在 A/A2 间来回换：上游只收到 60 个流请求，每个的 key 都是它那次尝试的上下文建时的值，观察是自己的；目录调用一个上游请求都没发',
      !g.timedOut && a.problemCount === 0 && a.upstream === NS && a.wrongText.length === 0 && !('NOT_A_STREAM_CONTEXT' in Object.values(a.guardDelta).reduce((m, d) => ({ ...m, ...d.fetchRefused }), {})),
      { problemCount: a.problemCount, problems: a.problems.slice(0, 5), upstream: a.upstream, a2Used: a.a2Used, wrongText: a.wrongText.slice(0, 3) })
    h.check('D listModels 只回 6 个或空（当前号是没值的 M 时），resolveModel/prepareCall 都回本模型；目录上下文全部关了、key 清了；哨兵没动',
      listBad.length === 0 && resolveBad.length === 0 && a.catalog.contextsOpen === 0 && a.catalog.contextsKeyKept === 0 && a.guardsQuiet && a.contextsOpen.length === 0,
      { listBad: listBad.slice(0, 5), resolveBad: resolveBad.slice(0, 5), catalog: a.catalog, guardDelta: a.guardDelta })
  }

  // ── E：回调里抛错 ──
  {
    const N = 60
    const faultsOf = ['none', 'none', 'none', 'throw-sync', 'reject-async', 'body-error', 'sse-error', 'error500', 'no-key']
    const specs = []
    const planned = new Map()
    for (let i = 0; i < N; i++) {
      const route = i % 2 === 0 ? 'forge-kimi' : 'forge-kimi-p2'
      const key = route === 'forge-kimi' ? (i % 4 === 0 ? 'A' : 'B') : (i % 4 === 1 ? 'C' : 'D')
      const sid = `kb-E-${++sidSeq}`
      const tag = `E${i}`
      uniq.set(tag, String(++uniqSeq))
      const f = pick(faultsOf)
      if (f === 'no-key' && route === 'forge-kimi') want.set(sid, 'M'); else want.set(sid, key)
      const fault = f === 'no-key' && route !== 'forge-kimi' ? 'none' : f
      planned.set(tag, fault)
      if (fault === 'throw-sync' || fault === 'reject-async' || fault === 'body-error') tap.faults.set(tag, fault)
      specs.push({ tag, sid, route, section: 'E', modes: Array.from({ length: 3 }, () => pick(FOREIGN_MODES)) })
    }
    const reaching = specs.filter((s) => !['throw-sync', 'reject-async', 'no-key'].includes(planned.get(s.tag))).length
    const g = gate(reaching, { stepMs: 2, timeoutMs: 30_000 })
    up.setPlan(async ({ tag }) => {
      await g.hold()
      const f = planned.get(tag)
      if (f === 'sse-error') return { mode: 'sse-error-after-first', retryAfter: uniq.get(tag) }
      if (f === 'error500') return { mode: 'error', status: 500, retryAfter: uniq.get(tag) }
      return { mode: 'ok', pieces: 4, chunkDelayMs: rand(0, 5), retryAfter: uniq.get(tag) }
    })
    const before = snapStats(control)
    const n0 = up.records.length
    const results = await Promise.all(specs.map((s) => drive(s)))
    await sleep(100)
    const recs = up.since(n0)
    const a = audit('E-errors-in-callbacks', results, recs, before, {
      expectFor: (tag) => {
        const f = planned.get(tag)
        if (f === 'throw-sync' || f === 'reject-async' || f === 'no-key') return { observedExpected: false }
        return { status: f === 'error500' ? 500 : 200, observedExpected: true }
      },
      allowNoUpstream: (r) => ['throw-sync', 'reject-async', 'no-key'].includes(planned.get(r.tag)),
    })
    const byFault = {}
    for (const r of results) {
      const f = planned.get(r.tag)
      const k = `${f}→${r.thrown?.code ?? r.finish?.kind ?? 'none'}`
      byFault[k] = (byFault[k] ?? 0) + 1
    }
    const healthyWrong = results.filter((r) => planned.get(r.tag) === 'none' && !(r.finish?.kind === 'stop' && r.text.includes(`tag=${r.tag} key=${r.want} `))).map((r) => ({ tag: r.tag, finish: r.finish, thrown: r.thrown, text: r.text }))
    const faultReachedUpstream = recs.filter((r) => ['throw-sync', 'reject-async', 'no-key'].includes(planned.get(r.tag))).map((r) => r.tag)
    const noKeyCtx = results.filter((r) => planned.get(r.tag) === 'no-key').flatMap((r) => callOf(r.sid).flatMap((c) => c.attempts.map((x) => x.contextId))).filter(Boolean)
    a.byFault = byFault
    h.evidence('E-errors-in-callbacks', { audit: a, healthyWrong, faultReachedUpstream, noKeyCtx, results: results.map((r) => ({ tag: r.tag, route: r.route, want: r.want, fault: planned.get(r.tag), finish: r.finish, thrown: r.thrown, text: r.text })), upstream: recs.map((r) => ({ n: r.n, tag: r.tag, key: r.keyLabel, mode: r.mode, outcome: r.outcome, retryAfter: r.retryAfter })) })
    h.check('E 回调里抛错（fetch 同步抛/异步拒绝/正文中途出错、上游 500/流里报错、选到没值的 key）与正常请求同时、用同一把 key：正常的都完成、拿自己的回答与观察；出错的只坏它自己；fetch 抛错的、没值的都没到上游，没值的连上下文都没建',
      !g.timedOut && a.problemCount === 0 && healthyWrong.length === 0 && faultReachedUpstream.length === 0 && noKeyCtx.length === 0,
      { problemCount: a.problemCount, problems: a.problems.slice(0, 5), healthyWrong: healthyWrong.slice(0, 3), byFault })
    h.check('E 哨兵没动；上游请求数 = 旁观 fetch 放行数 −（被 fetch 故障吞掉的）；上下文全部关了、key 清了',
      a.guardsQuiet && a.fetchKeyMatched === a.upstream + results.filter((r) => ['throw-sync', 'reject-async'].includes(planned.get(r.tag))).length && a.contextsOpen.length === 0 && a.contextsKeyKept.length === 0,
      { guardDelta: a.guardDelta, fetchKeyMatched: a.fetchKeyMatched, upstream: a.upstream })
  }

  // ── F：真会话的回合从别人家的活帧里发起（DSH 整条回合机器都继承那个环境），与直接请求同时 ──
  {
    const NS = 12
    const ND = 24
    const g = gate(NS + ND, { stepMs: 2, timeoutMs: 30_000 })
    up.setPlan(async ({ tag }) => { await g.hold(); return { mode: 'ok', retryAfter: uniq.get(tag), pieces: 3, chunkDelayMs: rand(0, 5) } })
    const before = snapStats(control)
    const n0 = up.records.length
    const sessions = []
    for (let i = 0; i < NS; i++) {
      const route = pools[i % 3]
      const key = keysOf[route][Math.floor(i / 3) % 2]
      const sid = await openSession(h, route)
      want.set(sid, key)
      const tag = `F${i}`
      uniq.set(tag, String(++uniqSeq))
      sessions.push({ tag, sid, route })
    }
    const direct = Array.from({ length: ND }, (_, i) => ({ ...newReq('Fd', i), section: 'F', modes: Array.from({ length: 3 }, () => pick(FOREIGN_MODES)) }))
    const directP = direct.map((s) => drive(s))
    await sleep(5)
    const sessionP = sessions.map((s) => {
      const mode = pick(['frame', 'frame-timer', 'frame-detached', 'frame-emitter', 'worker', 'decoy', 'decoy-cross'])
      const r = callIn(mode, () => { noteAmbient(s.route, want.get(s.sid), 'F-session-start'); return sayAndWait(h, s.sid, `kb session tag=${s.tag}`, { timeoutMs: 60_000 }) }, { tag: s.tag, pool: s.route })
      return Promise.resolve(r.promise).then((x) => ({ ...s, used: [r.used], end: x.endReason.kind, text: x.text }), (e) => ({ ...s, used: [r.used], end: 'threw', text: String(e?.message ?? e) }))
    })
    const [dres, sres] = await Promise.all([Promise.all(directP), Promise.all(sessionP)])
    await sleep(100)
    const recs = up.since(n0)
    const sessionResults = sres.map((s) => ({ ...s, want: want.get(s.sid), finish: s.end === 'completed' ? { kind: 'stop' } : { kind: s.end }, thrown: null, chunks: 0 }))
    const a = audit('F-sessions-from-foreign-frames', [...dres, ...sessionResults], recs, before, { expectFor: () => ({ status: 200, observedExpected: true }) })
    a.sessionsWrong = sres.filter((s) => !(s.end === 'completed' && s.text.includes(`tag=${s.tag} key=${want.get(s.sid)} `))).map((s) => ({ tag: s.tag, end: s.end, text: s.text.slice(0, 120) }))
    a.directWrong = dres.filter((r) => !(r.finish?.kind === 'stop' && r.text.includes(`tag=${r.tag} key=${r.want} `))).map((r) => ({ tag: r.tag, finish: r.finish, thrown: r.thrown }))
    h.evidence('F-sessions-from-foreign-frames', { audit: a, sessions: sres.map((s) => ({ tag: s.tag, route: s.route, want: want.get(s.sid), used: s.used, end: s.end, text: s.text })), upstream: recs.map((r) => ({ n: r.n, tag: r.tag, key: r.keyLabel, retryAfter: r.retryAfter })) })
    h.check('F 12 个真会话的回合从别人家的活帧（同步/定时器/分离 promise/EventEmitter/worker 消息/诱饵）里发起、与 24 个直接请求同时：上游每个请求的 key 都是它那次尝试的上下文的 key，会话与请求都拿到自己的回答，观察是自己的；哨兵没动',
      !g.timedOut && a.problemCount === 0 && a.sessionsWrong.length === 0 && a.directWrong.length === 0 && a.upstream === NS + ND && a.guardsQuiet && a.contextsOpen.length === 0,
      { problemCount: a.problemCount, problems: a.problems.slice(0, 5), sessionsWrong: a.sessionsWrong, directWrong: a.directWrong.slice(0, 3), upstream: a.upstream, guardDelta: a.guardDelta })
  }

  h.evidence('ambient-at-next', ambientCounts)
  const otherKeyTotal = Object.values(ambientCounts).reduce((n, b) => n + (b['open-other-key'] ?? 0), 0)
  h.check('非空验：调 next()/return()/throw() 的那一刻，本池环境里确实常常是别人家开着、带别的 key 的 stream 上下文（不是空的，也不只是已关的）',
    otherKeyTotal >= 100, { ambientCounts, otherKeyTotal })
  decoys.closeAll()
  const finalStats = control.innerStats()
  h.evidence('final-stats', { innerStats: finalStats, stillOpen: tracker.stillOpen(), tappedFrames: tap.frames.length })
  h.check('全程每个池的内层 PiAiAdapter 只建了 1 次（三个池三个实例）；结束时没有开着的上下文',
    Object.values(finalStats).every((s) => s.constructions === 1) && new Set(Object.values(finalStats).map((s) => s.instanceSerial)).size === 3 && tracker.stillOpen().length === 0,
    { constructions: Object.fromEntries(Object.entries(finalStats).map(([k, v]) => [k, v.constructions])), stillOpen: tracker.stillOpen() })
}
