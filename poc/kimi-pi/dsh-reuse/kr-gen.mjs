// kr-gen：r-generators 在 DSH 里的那一半。独立的那一半是 gen-standalone.mjs（不经 DSH）。
// 内层是 DSH 的 PiAiAdapter.stream()（异步生成器）。我们看不到它的函数体，但它在函数体里调我们的回调：
//   resolveApiKey（第一次 next() 里、第一个 await 之前）、profile 里 pi 提供方的 streamSimple（几个 await 之后）、
//   旁观 fetch（更多 await 之后，在 pi-ai 起的后台任务里）、fetch 的回应（网络回来之后）。
// 记下这些点上 AsyncLocalStorage 里是哪个上下文，就知道函数体在那一刻看到的是谁。
//   G1  建与每一次 next() 都在 run(ctx) 里（不变式的写法）：所有点都是 ctx。
//   G2  在 run(ctx) 里建、在外面迭代：resolveApiKey 看到「没有」，抛 NO_REQUEST_CONTEXT，没有 fetch。
//   G3  第一次 next() 在 run(ctx1) 里，之后的 next() 在 run(ctx2) 里（ctx2 选的是另一把 key）：所有点都是 ctx1，上游带 ctx1 的 key；ctx2 没被任何点看到。
//   G4  第一次 next() 在 run(ctx1) 里，之后在任何上下文之外：照样完成——在这一版里，我们的回调全发生在第一次 next() 起的那条链上。
//   G5  排队的 next()：run(ctx1) 里的第一次 next() 还没完，就在 run(ctx2) 里再调一次：所有点都是 ctx1。
//   G6  目录：listModels / resolveModel 在 run(目录上下文) 里调：profiles 与 resolveApiKey（在 .then 回调里，隔了一个微任务）看到的都是目录上下文。
//   G7  经包装（streamIn）跑四个真会话同时：每次尝试的 resolveApiKey → provider.streamSimple → fetch → fetch-response 都在它自己的上下文里，
//       中间没有一个点看到「没有」或别人的上下文。
import {
  startUpstream, probe, openSession, sayAndWait, shuffledRelease,
  KIMI_CODING_PATCH, NO_TITLE_PATCH, PROBE_LINK, env, KEYS, KIMI_MODEL,
} from './kr-lib.mjs'

export const meta = {
  id: 'kr-gen',
  item: 'r-generators',
  title: 'DSH 的 PiAiAdapter.stream() 函数体在各个点上看到的是哪个 AsyncLocalStorage 上下文',
  timeoutMs: 180_000,
  profile: { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: env({ retry: 'zero', autoSwitch: false }),
}

export async function run(h) {
  const data = {}
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const control = probe()
  const P1 = control.pool('forge-kimi')
  const inner = P1.inner.getInstance()
  up.setPlan(({ tag, keyLabel }) => ({ ok: { text: `answer tag=${tag} key=${keyLabel}`, chunkDelayMs: 5 } }))
  const request = (tag) => ({ provider: 'forge-kimi', model: KIMI_MODEL, messages: [{ role: 'user', content: [{ type: 'text', text: `tag=${tag}` }] }] })
  const ctx = (keyId) => P1.inner.newContext({ kind: 'stream', keyId, apiKey: KEYS[keyId] })
  const view = (trace) => trace.map((t) => `${t.point}@${t.context ?? '∅'}`)

  async function pattern(name, fn) {
    const n0 = up.records.length
    const trace = P1.inner.startTrace()
    let result
    try { result = await fn() } catch (error) { result = { thrown: error?.code ?? String(error) } }
    await h.sleep(50)
    P1.inner.stopTrace()
    data[name] = { result, trace: [...trace], view: view(trace), upstream: up.since(n0).map((r) => ({ tag: r.tag, want: r.want, key: r.keyLabel })) }
    return data[name]
  }
  const drainVia = async (it, call) => {
    const types = []
    for (;;) {
      const r = await call(() => it.next())
      if (r.done) break
      types.push(r.value.type)
    }
    return types
  }

  const g1ctx = ctx('A')
  const G1 = await pattern('G1-all-inside', async () => {
    const types = []
    for await (const c of P1.inner.streamIn(g1ctx, request('G1'))) types.push(c.type)
    P1.inner.close(g1ctx)
    return { last: types.at(-1) }
  })
  const pointsOf = (g, id) => g.trace.filter((t) => t.context === id).map((t) => t.point)
  h.check('G1 建与每次 next() 都在 run(ctx) 里：profiles、resolveApiKey、provider.streamSimple（几个 await 之后）、fetch、fetch-response 全是 ctx，没有一个点是「没有」',
    G1.trace.length > 0 && G1.trace.every((t) => t.context === g1ctx.id) && ['resolveApiKey', 'provider.streamSimple', 'fetch', 'fetch-response'].every((p) => pointsOf(G1, g1ctx.id).includes(p)) && G1.upstream.length === 1 && G1.upstream[0].key === 'A', G1.view)

  const g2ctx = ctx('A')
  const G2 = await pattern('G2-created-inside-iterated-outside', async () => {
    const it = P1.inner.run(g2ctx, () => inner.stream(request('G2'))[Symbol.asyncIterator]())
    return { types: await drainVia(it, (f) => f()) }
  })
  P1.inner.close(g2ctx)
  h.check('G2 在 run(ctx) 里建、在外面 next()：profiles 在建的时候（同步）看到 ctx，但 resolveApiKey 在第一次 next() 里看到「没有」→ NO_REQUEST_CONTEXT；没有 fetch，上游 0 个',
    G2.result.thrown === 'NO_REQUEST_CONTEXT' && G2.trace.some((t) => t.point === 'resolveApiKey' && t.context === null) && !G2.trace.some((t) => t.point === 'fetch') && G2.upstream.length === 0, G2.view)

  const g3a = ctx('A'); const g3b = ctx('B')
  const G3 = await pattern('G3-first-next-ctx1-rest-ctx2', async () => {
    const it = inner.stream(request('G3'))[Symbol.asyncIterator]()
    let first = true
    const types = await drainVia(it, (f) => { const c = first ? g3a : g3b; first = false; return P1.inner.run(c, f) })
    return { types }
  })
  P1.inner.close(g3a); P1.inner.close(g3b)
  h.check('G3 第一次 next() 在 ctx1（A）里、之后都在 ctx2（B）里：resolveApiKey、provider.streamSimple、fetch、fetch-response 全是 ctx1，上游带 A；ctx2 没被任何一个点看到',
    G3.trace.filter((t) => t.point !== 'profiles').every((t) => t.context === g3a.id) && !G3.trace.some((t) => t.context === g3b.id) && G3.upstream.length === 1 && G3.upstream[0].key === 'A' && G3.result.types?.at(-1) === 'finish', G3.view)

  const g4 = ctx('A')
  const G4 = await pattern('G4-first-next-ctx1-rest-outside', async () => {
    const it = inner.stream(request('G4'))[Symbol.asyncIterator]()
    let first = true
    return { types: await drainVia(it, (f) => { if (first) { first = false; return P1.inner.run(g4, f) } return f() }) }
  })
  P1.inner.close(g4)
  h.check('G4 只有第一次 next() 在上下文里、之后都在外面：照样完成、上游带 A——这一版里我们的回调全在第一次 next() 起的那条链上（所以「之后的 next() 也要进上下文」在这一版靠不变式守，不靠哪里出错来发现）',
    G4.result.types?.at(-1) === 'finish' && G4.trace.filter((t) => t.point !== 'profiles').every((t) => t.context === g4.id) && G4.upstream.length === 1 && G4.upstream[0].key === 'A', G4.view)

  const g5a = ctx('A'); const g5b = ctx('B')
  const G5 = await pattern('G5-queued-next', async () => {
    const it = inner.stream(request('G5'))[Symbol.asyncIterator]()
    const p1 = P1.inner.run(g5a, () => it.next())
    const p2 = P1.inner.run(g5b, () => it.next()) // 排队
    const r = await Promise.all([p1, p2])
    const types = r.map((x) => x.value?.type)
    for (;;) { const x = await P1.inner.run(g5a, () => it.next()); if (x.done) break; types.push(x.value.type) }
    return { types }
  })
  P1.inner.close(g5a); P1.inner.close(g5b)
  h.check('G5 ctx1 里的第一次 next() 还没完、ctx2 里又排了一次 next()：所有点仍是 ctx1，上游带 A（排队的 next() 不换函数体的上下文）',
    G5.trace.filter((t) => t.point !== 'profiles').every((t) => t.context === g5a.id) && G5.upstream.length === 1 && G5.upstream[0].key === 'A', G5.view)

  const g6 = P1.inner.newContext({ kind: 'catalog', keyId: 'A', apiKey: KEYS.A })
  const G6 = await pattern('G6-catalog', async () => {
    const models = await P1.inner.run(g6, () => inner.listModels('forge-kimi'))
    const info = await P1.inner.run(g6, () => inner.resolveModel('forge-kimi', KIMI_MODEL))
    return { models: models.length, info: info.id }
  })
  P1.inner.close(g6)
  h.check('G6 listModels 与 resolveModel 在 run(目录上下文) 里调：profiles 与 resolveApiKey（在 Promise.resolve().then 回调里）看到的都是目录上下文；列出 6 个模型',
    G6.result.models === 6 && G6.result.info === KIMI_MODEL && G6.trace.length > 0 && G6.trace.every((t) => t.context === g6.id) && G6.trace.some((t) => t.point === 'resolveApiKey'), G6.view)

  // ── G7：经包装跑四个真会话同时 ──
  {
    const choice = new Map()
    control.configure({ chooseKey: (o) => choice.get(o.sessionId) })
    const rel = shuffledRelease(4, { stepMs: 20 })
    up.setPlan(async ({ tag, keyLabel }) => { await rel.hold(tag); return { ok: { text: `answer tag=${tag} key=${keyLabel}`, chunkDelayMs: 5 } } })
    const sids = []
    for (let i = 0; i < 4; i++) { const S = await openSession(h, 'forge-kimi'); choice.set(S, i % 2 === 0 ? 'A' : 'B'); sids.push(S) }
    const callsBefore = control.calls.length
    const G7 = await pattern('G7-sessions', () => Promise.all(sids.map((S, i) => sayAndWait(h, S, `r-gen tag=G7-${i} want=${i % 2 === 0 ? 'A' : 'B'}`).then((t) => ({ end: t.endReason.kind, text: t.text })))))
    control.configure({ chooseKey: undefined })
    const attempts = control.calls.slice(callsBefore).flatMap((c) => c.attempts.map((a) => ({ contextId: a.contextId, key: a.key })))
    const perAttempt = attempts.map((a) => ({ ...a, points: pointsOf(G7, a.contextId) }))
    G7.perAttempt = perAttempt
    h.check('G7 经包装、四个会话同时（A、B、A、B，乱序回答）：每次尝试都按 resolveApiKey → provider.streamSimple → fetch → fetch-response 走完，每个点看到的都是它自己的上下文；整段期间没有一个点看到「没有」上下文',
      G7.result.every((r) => r.end === 'completed') && perAttempt.length === 4
        && perAttempt.every((a) => ['resolveApiKey', 'provider.streamSimple', 'fetch', 'fetch-response'].every((p, i, arr) => a.points.indexOf(p) >= 0 && (i === 0 || a.points.indexOf(p) > a.points.indexOf(arr[i - 1]))))
        && G7.trace.filter((t) => t.point !== 'profiles').every((t) => t.context !== null) && G7.upstream.length === 4 && G7.upstream.every((u) => u.key === u.want), { perAttempt, view: G7.view })
  }
  h.evidence('generators-in-dsh', data)
  return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.view]))
}
