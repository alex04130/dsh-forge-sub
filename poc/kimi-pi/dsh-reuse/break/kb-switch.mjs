// kb-switch：独立核查，换号的那段空隙（seams 沙箱，DSH 端口 3248，假上游 3246；自动切换开着，0 次重试）。
// 一次 stream() 在 A 上撞到额度用尽（出内容前），关掉 A 的上下文、经凭据服务取 B 的值、建 B 的上下文、在同一个实例上再发。
// 在这段空隙里同时做这些事：
//   - 新请求进来（在「正在取 B 的值」的那一刻、在凭据服务回调里同步发起，也从别人家活请求的帧里经 setImmediate 发起）；
//   - 把池的当前号瞬间翻回 A 再翻回 B（让后到的请求有的选 A、撞额度、再跟号）；
//   - 取消正在换号的请求：abort（从别人家的帧里发）、外层迭代器的 return()；
//   - 一组请求的 abort 按「上游收到它的 A 请求之后 0 / 微任务 / setImmediate / 1 / 2 / 3 / 5 / 8 / 12 / 20 ms」扫一遍，落在 A 回答前、A 与 B 之间、B 在飞时；
//   - listModels 与这些同时。
// 核对：上游第 k 个带某标签的请求，key 正是那次 stream() 第 k 次尝试的上下文建时的 key；没有标签多出尝试数；
// 被 abort 的请求要么没发 B、要么发的 B 带的是 B；上游请求数 = 旁观 fetch 放行数；哨兵没动；上下文都关了、key 清了；观察都是自己的。
import {
  startKbUpstream, kbEnv, NO_TITLE_PATCH, PROBE_LINK, KIMI_MODEL,
  trackContexts, installFetchTap, makeCaller, makeDecoys, FOREIGN_MODES, guardDelta, snapStats, quiet,
  openOuter, textOf, sleep, rand, pick,
} from './kb-lib.mjs'
import { probe } from '../kr-lib.mjs'

export const meta = {
  id: 'kb-switch',
  item: 'break/one-per-pool',
  title: '独立核查：换号空隙里的新请求、翻号、取消、扫时刻的 abort、listModels',
  timeoutMs: 200_000,
  profile: { patch: [NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: kbEnv({ autoSwitch: true }),
}

export async function run(h) {
  const control = probe()
  const up = await startKbUpstream({ log: h.log })
  h.defer(() => up.close())
  const tracker = trackContexts(control)
  h.defer(() => tracker.restore())
  const tap = installFetchTap(control)
  h.defer(() => tap.restore())
  const decoys = makeDecoys(control)
  const callIn = makeCaller({ tap, decoys })
  const P1 = control.pool('forge-kimi')
  control.configure({ chooseKey: undefined })
  const credentials = h.service('credentials')
  const uniqOf = (tag, k) => `${tag.replace(/\D/g, '').padStart(3, '0')}${k}${tag.charCodeAt(0)}`
  const results = []
  const acs = new Map()
  const its = new Map()
  const sweep = new Map() // tag → offset
  const OFFSETS = ['sync', 'microtask', 'immediate', 1, 2, 3, 5, 8, 12, 20]
  const events = []

  up.setPlan(async ({ tag, keyLabel, nForTag }) => {
    const retryAfter = uniqOf(tag, nForTag)
    if (keyLabel === 'A') {
      const off = sweep.get(tag)
      if (off !== undefined) {
        const ac = acs.get(tag)
        const fire = () => { ac?.abort('kb sweep abort'); events.push({ at: Date.now(), what: 'sweep-abort', tag, off }) }
        if (off === 'sync') fire()
        else if (off === 'microtask') queueMicrotask(fire)
        else if (off === 'immediate') setImmediate(fire)
        else setTimeout(fire, off)
      }
      await sleep(rand(0, 10))
      return { mode: 'error', status: 429, errorType: 'exceeded_current_quota_error', message: "You've reached your 5-hour usage limit", retryAfter }
    }
    await sleep(rand(5, 40))
    return { mode: 'ok', pieces: 4, chunkDelayMs: rand(0, 6), retryAfter }
  })

  async function drive(tag, { modes = ['plain'], cancel } = {}) {
    const sid = `kb-sw-${tag}`
    const ac = new AbortController()
    acs.set(tag, ac)
    const it = openOuter(control, { route: 'forge-kimi', sid, tag, signal: ac.signal })
    its.set(tag, it)
    const chunks = []
    let thrown = null
    let step = 0
    try {
      for (;;) {
        const r = callIn(modes[step % modes.length], () => it.next(), { tag, pool: 'forge-kimi' })
        const res = await r.promise
        if (res.done) break
        chunks.push(res.value)
        step += 1
      }
    } catch (error) { thrown = { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 200) } }
    const out = { tag, sid, chunks: chunks.length, text: textOf(chunks), finish: chunks.find((c) => c.type === 'finish')?.reason ?? null, thrown }
    results.push(out)
    return out
  }

  // 第一个取 B 的值的时刻：就是「A 已关、B 还没建」的空隙
  const originalResolve = credentials.resolve
  let inGapFired = false
  const gapLaunched = []
  const catalogResults = []
  credentials.resolve = function (ref) {
    if (ref === 'FORGE_KIMI_KEY_B' && !inGapFired) {
      inGapFired = true
      events.push({ at: Date.now(), what: 'gap-open (first resolve of B)' })
      // 同步：新请求、翻号、取消、目录
      for (let i = 0; i < 8; i++) { const t = `G${i}`; gapLaunched.push(drive(t, { modes: [pick(FOREIGN_MODES), pick(FOREIGN_MODES)] })) }
      P1.state.set('A', 'kb-flip')
      setTimeout(() => P1.state.set('B', 'kb-flip-back'), 3)
      for (let i = 0; i < 8; i++) { const t = `H${i}`; setImmediate(() => { const f = tap.foreignFrame(null); const go = () => gapLaunched.push(drive(t, { modes: [pick(FOREIGN_MODES)] })); if (f) f.run(go); else go() }) }
      for (const t of ['W2', 'W5', 'W9']) { const r = callIn(pick(FOREIGN_MODES), async () => { acs.get(t)?.abort('kb gap abort'); return null }, { tag: t, pool: 'forge-kimi' }); events.push({ what: 'gap-abort', tag: t, used: r.used }) }
      for (const t of ['W3', 'W7']) { const r = callIn(pick(FOREIGN_MODES), () => its.get(t).return(undefined), { tag: t, pool: 'forge-kimi' }); events.push({ what: 'gap-return', tag: t, used: r.used }); r.promise.catch(() => {}) }
      for (let i = 0; i < 20; i++) { const r = callIn(pick(FOREIGN_MODES), () => control.adapter.listModels('forge-kimi'), { tag: `L${i}`, pool: 'forge-kimi' }); gapLaunched.push(Promise.resolve(r.promise).then((v) => catalogResults.push(v.length), (e) => catalogResults.push(`error:${e?.code}`))) }
    }
    return originalResolve.call(this, ref)
  }
  h.defer(() => { delete credentials.resolve })

  P1.state.set('A', 'kb-start')
  const before = snapStats(control)
  const n0 = up.records.length
  // 第一波：16 个都选当前号 A；另 10 个扫 abort 时刻
  const wave = []
  for (let i = 0; i < 16; i++) wave.push(drive(`W${i}`, { modes: [pick(FOREIGN_MODES), pick(FOREIGN_MODES)] }))
  for (let i = 0; i < OFFSETS.length; i++) { const t = `S${i}`; sweep.set(t, OFFSETS[i]); wave.push(drive(t, { modes: [pick(FOREIGN_MODES)] })) }
  await Promise.all(wave)
  for (let i = 0; i < 50 && gapLaunched.length < 36; i++) await sleep(20)
  await Promise.all(gapLaunched)
  await sleep(200)
  const recs = up.since(n0)
  const delta = guardDelta(before, snapStats(control))

  // 核对
  const problems = []
  const callOf = (tag) => control.calls.find((c) => c.sessionId === `kb-sw-${tag}`)
  for (const rec of recs) {
    const call = callOf(rec.tag)
    const a = call?.attempts[rec.nForTag - 1]
    const e = a?.contextId ? tracker.byId(a.contextId) : null
    if (a === undefined) problems.push({ kind: 'upstream-without-attempt', tag: rec.tag, nForTag: rec.nForTag, key: rec.keyLabel })
    else if (e === null || rec.keyLabel !== e.keyLabelAtCreate || a.key !== rec.keyLabel) problems.push({ kind: 'upstream-key-not-its-attempt', tag: rec.tag, nForTag: rec.nForTag, key: rec.keyLabel, attemptKey: a.key, contextKey: e?.keyLabelAtCreate ?? null })
  }
  const attempts = control.calls.filter((c) => c.sessionId.startsWith('kb-sw-')).flatMap((c) => c.attempts.map((a, k) => ({ tag: c.sessionId.slice(6), k, a, call: c })))
  for (const x of attempts) {
    const o = x.a.observed
    if (o !== null && o !== undefined && o.retryAfter !== uniqOf(x.tag, x.k + 1)) problems.push({ kind: 'observation-not-own', tag: x.tag, k: x.k, observed: o, own: uniqOf(x.tag, x.k + 1) })
    if (x.a.fetches.length > 1) problems.push({ kind: 'more-than-one-fetch-in-context', tag: x.tag, k: x.k })
  }
  for (const c of control.calls.filter((cc) => cc.sessionId.startsWith('kb-sw-'))) {
    const tag = c.sessionId.slice(6)
    const n = recs.filter((r) => r.tag === tag).length
    if (n > c.attempts.length) problems.push({ kind: 'more-upstream-than-attempts', tag, upstream: n, attempts: c.attempts.length })
  }
  const ctxIds = new Set(attempts.map((x) => x.a.contextId).filter(Boolean))
  const ctxOpen = tracker.all.filter((e) => ctxIds.has(e.ctx.id) && !e.ctx.closed).map((e) => e.ctx.id)
  const ctxKeyKept = tracker.all.filter((e) => ctxIds.has(e.ctx.id) && e.ctx.apiKey !== undefined).map((e) => e.ctx.id)
  const sweepRows = [...sweep.entries()].map(([tag, off]) => {
    const call = callOf(tag)
    const r = results.find((x) => x.tag === tag)
    return { tag, off, attempts: call?.attempts.map((a) => ({ key: a.key, outcome: a.outcome, observed: a.observed?.status ?? null })) ?? [], upstream: recs.filter((x) => x.tag === tag).map((x) => x.keyLabel), finish: r?.finish?.kind ?? null, thrown: r?.thrown?.code ?? null, callOutcome: call?.outcome ?? null }
  })
  const summary = {
    requests: results.length, upstream: recs.length, fetchKeyMatched: Object.values(delta).reduce((s, d) => s + d.fetchKeyMatched, 0),
    byPattern: Object.entries(control.calls.filter((c) => c.sessionId.startsWith('kb-sw-')).reduce((m, c) => { const k = `${c.attempts.map((a) => a.key).join('→')}:${c.outcome}`; m[k] = (m[k] ?? 0) + 1; return m }, {})),
    switches: P1.state.read().switches.slice(-10), marks: P1.state.read().marks.length,
    catalog: catalogResults, events,
  }
  h.evidence('switch-gap', { summary, problems, guardDelta: delta, sweepRows, ctxOpen, ctxKeyKept, results: results.map((r) => ({ tag: r.tag, finish: r.finish?.kind ?? null, thrown: r.thrown, text: r.text })), upstream: recs.map((r) => ({ n: r.n, tag: r.tag, nForTag: r.nForTag, key: r.keyLabel, retryAfter: r.retryAfter, outcome: r.outcome, clientClosedEarly: r.clientClosedEarly })) })
  h.check('C 换号空隙里（A 已关、B 未建的那一刻）同步与经别人家的帧发起 16 个新请求、翻号 A→B、abort 三个、return() 两个、20 个 listModels，另 10 个请求的 abort 按时刻扫过 A 前/A 与 B 之间/B 在飞：上游第 k 个带某标签的请求的 key 都是那次 stream() 第 k 次尝试的上下文建时的 key，没有标签多出尝试数，观察都是自己的',
    inGapFired && problems.length === 0 && results.length >= 42,
    { inGapFired, problems: problems.slice(0, 8), requests: results.length, upstream: recs.length, byPattern: summary.byPattern })
  h.check('C 哨兵没动；上游请求数 = 旁观 fetch 放行数；所有尝试的上下文都关了、key 清了；listModels 只回 6 或 0',
    quiet(delta) && summary.fetchKeyMatched === recs.length && ctxOpen.length === 0 && ctxKeyKept.length === 0 && catalogResults.length === 20 && catalogResults.every((v) => v === 6 || v === 0),
    { guardDelta: delta, fetchKeyMatched: summary.fetchKeyMatched, upstream: recs.length, ctxOpen, ctxKeyKept, catalog: catalogResults })
  h.check('C 扫时刻的 abort：被 abort 的请求要么在 A 上就结束、要么根本没发 B、要么发的 B 带的就是 B（没有一个把 A 带到 B 的尝试上，也没有不带上下文的）',
    sweepRows.every((r) => r.upstream.every((k, i) => r.attempts[i]?.key === k)) && sweepRows.every((r) => r.upstream.length <= 2),
    sweepRows)
  decoys.closeAll()
}
