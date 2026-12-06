// kd-reuse-gen（第 12 步，4.7 按池复用的第八项，kr-gen）：DSH 的 PiAiAdapter.stream() 函数体在各个点上看到的是谁的上下文。
// 真模块的上下文与 AsyncLocalStorage 是 DshPiInner 的私有字段，看不到；所以用实验自建的池（kimi/p2，记录子类），每个请求一把独一无二的 key，
// 由真内层自己的行为认出它在那一点用的是哪个上下文：
//   resolveApiKey  记录子类在它外面同步包一层（只记点、原样转交）：返回的 key 就是内层在那一刻从它的 AsyncLocalStorage 里取到的上下文的 key；
//   提供方         实验给的 kimiCodingProvider 包一层 streamSimple：DSH 交下来的 apiKey；
//   旁观 fetch     实验给的 fetch：旁观 fetch 放行之后才调它，authorization 就是那个上下文交出去的 key；
//   回应           fetch 的 .then：之后调到的是哪一次尝试的 observe。
// 另有实验自己的 AsyncLocalStorage（tagAls），在每一次进内层的调用外面设成这个请求的标签：各点上读它，看那一刻的帧是从谁那里来的（只是帧的来路）。
//   G1 经口子一建与迭代：四个点都是自己的 key、自己的帧。
//   G2 在一个 stream 上下文的帧里建、在外面迭代 → NO_REQUEST_CONTEXT、上游 0。
//   G3–G5 不经包装、跨上下文推实例的 next()（第一次 next() 在别人开着的 stream 上下文的帧里；之后在另一个的帧里 / 在外面 / 排着的第二次在另一个的帧里）→
//      现在都被拒为 NOT_IN_OWN_STEP、上游 0。
//   G6 目录上下文在实例 resolveModel 的 .then 里看得见（实例的 listModels 在真模块里不经实例），那里要 key → NOT_A_STREAM_CONTEXT。
//   G7 经包装、四个请求同时、交错着推 next()、乱序回答：各点都是自己的 key、自己的帧，整段没有一点是「没有」，拒绝计数 0。
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  SANDBOX, PROFILE, ENV, ROUTE, KIMI_MODEL,
  startUpstream, installRedirect, prepare, kimiWarnings, experimentInner, innerRequest, refusedDelta, shuffledRelease, makeDecoys, headerOf,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-reuse-gen',
  item: '4.7 kd-reuse-gen（kr-gen）',
  title: '真模块的 DshPiInner：DSH 的 PiAiAdapter.stream() 在 resolveApiKey、提供方、旁观 fetch、回应四个点上用的都是这次尝试自己的上下文；跨上下文推实例被拒',
  timeoutMs: 180_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
}

const keyFor = (tag) => `sk-kimi-FAKE-gen-${tag}-0000000000000000`
const tagOfKey = (key) => (typeof key === 'string' ? /^(?:Bearer )?sk-kimi-FAKE-gen-([\w-]+?)-0{16}$/.exec(key)?.[1] ?? 'other' : null)

export async function run(h) {
  const data = {}
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const f = await prepare(h, { autoSwitch: false })
  const tagAls = new AsyncLocalStorage()
  const trace = []
  const mark = (point, key) => trace.push({ point, frame: tagAls.getStore() ?? null, key: tagOfKey(key) })
  const observed = {}
  let release = null
  up.setPlan(async ({ tag }) => {
    if (release !== null && /^G7-/.test(tag ?? '')) await release.hold(tag)
    return { ok: { text: `answer tag=${tag}`, chunkDelayMs: 5 } }
  })
  const tracingFetch = (url, init) => {
    mark('fetch', new Headers(init?.headers).get('authorization'))
    return globalThis.fetch(url, init).then((res) => { mark('response', new Headers(init?.headers).get('authorization')); return res })
  }
  const x = await experimentInner({
    pool: 'kimi/p2',
    fetch: () => tracingFetch,
    kimiWrap: (real) => ({ ...real, id: real.id, name: real.name, baseUrl: real.baseUrl, auth: real.auth, getModels: () => real.getModels(), stream: (m, c, o) => { mark('provider', o?.apiKey); return real.stream(m, c, o) }, streamSimple: (m, c, o) => { mark('provider', o?.apiKey); return real.streamSimple(m, c, o) } }),
  })
  x.record.hooks.traceResolveApiKey = (call) => {
    const at = trace.length
    trace.push({ point: 'resolveApiKey', frame: tagAls.getStore() ?? null, key: null })
    let result
    try { result = call() } catch (error) { trace[at].key = 'threw:' + (error?.code ?? '?'); throw error }
    return Promise.resolve(result).then((key) => { trace[at].key = tagOfKey(key); return key }, (error) => { trace[at].key = 'threw:' + (error?.code ?? '?'); throw error })
  }
  const { inner, record } = x
  /** 经口子一的一次尝试，每一次进内层都在 tagAls.run(tag) 里。 */
  const wrapped = (tag) => {
    observed[tag] = []
    const it = tagAls.run(tag, () => inner.attempt(keyFor(tag), (o) => observed[tag].push(o)).stream(innerRequest(`tag=${tag}`)))
    return { next: () => tagAls.run(tag, () => it.next()), return: () => tagAls.run(tag, () => it.return()) }
  }
  const drainWrapped = async (w) => { const chunks = []; for (;;) { const r = await w.next(); if (r.done) break; chunks.push(r.value) } return chunks }
  const pointsOf = (tag) => trace.filter((t) => t.frame === tag || t.key === tag)
  const ownAt = (tag) => ['resolveApiKey', 'provider', 'fetch', 'response'].every((p) => { const hit = trace.filter((t) => t.point === p && t.key === tag); return hit.length === 1 && hit[0].frame === tag })

  // ── G1 ──
  {
    const t0 = trace.length
    const chunks = await drainWrapped(wrapped('G1'))
    data.G1 = { trace: trace.slice(t0), text: chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), observed: observed.G1, upstream: up.records.filter((r) => r.tag === 'G1').map((r) => tagOfKey(headerOf(r, 'authorization'))) }
    h.check('G1 经口子一建与迭代：resolveApiKey 交出的、提供方收到的、旁观 fetch 放行的都是这次尝试自己的 key，四个点的帧都是它自己的；回应只进它自己的 observe；上游一个请求带它的 key',
      ownAt('G1') && data.G1.observed.length === 1 && JSON.stringify(data.G1.upstream) === '["G1"]' && data.G1.text === 'answer tag=G1', data.G1)
  }
  const instance = x.instance()
  const decoys = makeDecoys({ d1: x }, { d1: keyFor('D1') })
  const decoys2 = makeDecoys({ d2: x }, { d2: keyFor('D2') })
  const d1 = decoys.made.get('d1').frame
  const d2 = decoys2.made.get('d2').frame
  const caseOf = async (name, fn) => {
    const n0 = up.records.length
    const before = inner.stats().refused
    const t0 = trace.length
    const result = await fn()
    return { result, upstream: up.since(n0).length, refusedDelta: refusedDelta(before, inner.stats().refused), trace: trace.slice(t0) }
  }
  const firstNext = (it) => it.next().then(() => 'NEXT_RESOLVED', (e) => e?.code ?? String(e))

  // ── G2 ──
  data.G2 = await caseOf('G2', async () => {
    const it = d1(() => instance.stream(innerRequest('tag=G2'))[Symbol.asyncIterator]())
    return firstNext(it)
  })
  h.check('G2 在一个 stream 上下文（诱饵 D1）的帧里建、在外面迭代：resolveApiKey 在第一次 next() 里看到「没有」→ NO_REQUEST_CONTEXT；没有 fetch，上游 0 个',
    data.G2.result === 'NO_REQUEST_CONTEXT' && data.G2.upstream === 0 && JSON.stringify(data.G2.refusedDelta) === '{"NO_REQUEST_CONTEXT":1}', data.G2)
  // ── G3–G5 ──
  data.G3 = await caseOf('G3', async () => {
    const it = instance.stream(innerRequest('tag=G3'))[Symbol.asyncIterator]()
    const first = await d1(() => firstNext(it))
    const later = await d2(() => firstNext(it))
    return { first, later }
  })
  data.G4 = await caseOf('G4', async () => {
    const it = instance.stream(innerRequest('tag=G4'))[Symbol.asyncIterator]()
    const first = await d1(() => firstNext(it))
    const later = await firstNext(it)
    return { first, later }
  })
  data.G5 = await caseOf('G5', async () => {
    const it = instance.stream(innerRequest('tag=G5'))[Symbol.asyncIterator]()
    const p1 = d1(() => firstNext(it))
    const p2 = d2(() => firstNext(it))
    return { first: await p1, queued: await p2 }
  })
  h.check('G3–G5 不经包装、第一次 next() 在别人开着的 stream 上下文（诱饵 D1）的帧里推（之后在 D2 的帧里 / 在外面 / 排着的第二次在 D2 的帧里）：第一次都被拒为 NOT_IN_OWN_STEP，上游 0 个；之后的 next() 只是生成器已结束（没有再要 key）',
    [data.G3, data.G4, data.G5].every((c) => c.result.first === 'NOT_IN_OWN_STEP' && c.upstream === 0 && JSON.stringify(c.refusedDelta) === '{"NOT_IN_OWN_STEP":1}'),
    { G3: data.G3, G4: data.G4, G5: data.G5 })
  // ── G6 ──
  data.G6 = await caseOf('G6', async () => {
    let inCatalog = null
    record.hooks.afterResolveModel = async () => { inCatalog = await tagAls.run('G6-then', () => x.options().resolveApiKey(ROUTE, x.profile())).then(() => 'RETURNED', (e) => e?.code ?? String(e)) }
    const info = await tagAls.run('G6', () => inner.resolveModel(ROUTE, KIMI_MODEL))
    record.hooks.afterResolveModel = null
    return { info: { id: info.id, provider: info.provider }, inCatalog }
  })
  h.check('G6 目录上下文在实例 resolveModel 的 .then 回调里看得见：那里要 key 被拒为 NOT_A_STREAM_CONTEXT；resolveModel 照样给出模型，上游 0 个',
    data.G6.result.inCatalog === 'NOT_A_STREAM_CONTEXT' && data.G6.result.info.id === KIMI_MODEL && data.G6.upstream === 0 && JSON.stringify(data.G6.refusedDelta) === '{"NOT_A_STREAM_CONTEXT":1}', data.G6)
  await decoys.closeAll()
  await decoys2.closeAll()

  // ── G7：四个同时、交错着推 next()、乱序回答 ──
  {
    release = shuffledRelease(4, { stepMs: 20 })
    const tags = ['G7-a', 'G7-b', 'G7-c', 'G7-d']
    const before = inner.stats().refused
    const t0 = trace.length
    const ws = tags.map((t) => wrapped(t))
    const chunks = Object.fromEntries(tags.map((t) => [t, []]))
    const live = new Set(tags)
    while (live.size > 0) {
      const round = [...live]
      const results = await Promise.all(round.map((t, i) => ws[tags.indexOf(t)].next().then((r) => [t, r])))
      for (const [t, r] of results) { if (r.done) live.delete(t); else chunks[t].push(r.value) }
    }
    release = null
    const g7trace = trace.slice(t0)
    data.G7 = {
      trace: g7trace, gateTimedOut: false,
      texts: Object.fromEntries(tags.map((t) => [t, chunks[t].filter((c) => c.type === 'text-delta').map((c) => c.text).join('')])),
      observed: Object.fromEntries(tags.map((t) => [t, observed[t].length])),
      noneFrame: g7trace.filter((t) => t.frame === null).length,
      refusedDelta: refusedDelta(before, inner.stats().refused),
    }
    h.check('G7 经包装、四个请求同时（交错着推 next()，上游等齐了乱序回）：每一个都按 resolveApiKey → 提供方 → 旁观 fetch → 回应走完，每个点的 key 与帧都是它自己的；整段没有一点的帧是「没有」；回应各进各的 observe；拒绝计数 0',
      tags.every((t) => ownAt(t) && data.G7.texts[t] === `answer tag=${t}` && data.G7.observed[t] === 1) && data.G7.noneFrame === 0 && Object.keys(data.G7.refusedDelta).length === 0, data.G7)
  }
  data.stats = inner.stats()
  data.formalWarnings = await kimiWarnings(f)
  h.check('整个实验：实验自建的池只建过 1 个实例，开着的 stream 上下文 0；本模块的正式内层没被碰（describe() 没有 forge-kimi 的告警）',
    data.stats.constructions === 1 && data.stats.openStreamContexts === 0 && data.formalWarnings.length === 0, { stats: data.stats, formalWarnings: data.formalWarnings })
  void pointsOf
  h.evidence('kd-reuse-gen', data)
}
