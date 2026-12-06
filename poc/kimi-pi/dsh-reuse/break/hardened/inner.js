// inner.js：一个 key 池一个内层 PiAiAdapter（DSH 自己的 pi 适配器），建一次、所有请求复用。
//
// 内层的 resolveApiKey(provider, profile) 只知道路由和 profile，不知道是哪一次请求；「只旁观的 fetch」挂在 profile 的 pi 提供方上，
// 也是所有请求共用一个。所以「这一次选的 key」和「这一次的观察记到哪里」随请求走：每个池一个 AsyncLocalStorage，
// 外层每次尝试建一个请求上下文，对内层的每一次调用都在 als.run(上下文, …) 里进入。
//
// 不变式（本文件的 streamIn / enter 就是它的实现，外层只经这两个口子碰内层）：
//   I1  一个内层迭代器只属于一个请求上下文：stream() 本身，以及它的每一次 next() / return() / throw()，都在 als.run(这次请求的上下文) 里调；
//       listModels / resolveModel / imageRequestTarget 也一样（用「目录」上下文）。
//   I2  resolveApiKey 只从当前上下文取 key：没有上下文、上下文不属于本池/本路由、上下文已结束、上下文里没有 key，一律抛错；
//       永不返回 undefined，永不退到别的 key、缺省值或进程环境。
//   I3  旁观 fetch 只把观察记进当前上下文：没有上下文或上下文已结束就拒绝发出；发出前核对 authorization 正是当前上下文的 key（只读不改），
//       不是就拒绝发出（哨兵）。
//   I4  一次尝试结束（正常、失败、取消都算）就把上下文标成已结束、清掉里面的 key。
//
// 探针用，不是本模块的代码。
//
// ── break/hardened 的改动（独立核查提的收紧，只在这个副本里；变体的 probe/inner.js 没动） ──
//   H1  resolveApiKey 只在「这个上下文自己的包装步」里同步被调时才交 key：streamIn 的 next/return/throw 在 als.run 里把 context.inStep
//       加一、同步部分跑完再减一；DSH 0.2.3 在第一次 next() 的同步部分里调 resolveApiKey（adapter.ts:436 之前没有 await）。
//       别处（写错的外层、别人家帧里的定时器/监听器、被 keep-alive 连接拉住的旧帧）就算环境里是一个开着的 stream 上下文，也拿不到 key。
//   H2  一个 stream 上下文只交一次 key（第二次抛 KEY_ALREADY_ISSUED，不再只是计数）。
//   H3  一个 stream 上下文只放行一次上游请求；放行后立刻把 key 从上下文里清掉（之后的 fetch 抛 DUPLICATE_FETCH）。
//       于是被遗弃（消费方不再拉、也不 return）的请求、被连接拉住的旧帧里都不再有能用的 key。
//   H4  streamIn 自己同步抛错时就地关上下文（外层的 try/finally 还没进去）。
import { AsyncLocalStorage } from 'node:async_hooks'

/** 本探针自己抛的错：普通 Error，带自有的 code 与 failure（DSH 的 normalizeLlmFailure 认这两个自有属性）。 */
export function coded(code, message) {
  const error = new Error(message)
  error.code = code
  error.failure = { message, code }
  return error
}

/** 活着的上下文与内层实例的普查（FinalizationRegistry；gc 之后才准）。 */
export function createCensus() {
  const created = { context: 0, instance: 0 }
  const finalized = { context: 0, instance: 0 }
  const registry = new FinalizationRegistry((kind) => { finalized[kind] += 1 })
  /** keepWeakRefs 打开时（r-memory）另存 WeakRef：gc 之后马上能数出还活着的，不用等终结回调。 */
  const refs = { context: [], instance: [] }
  const census = {
    keepWeakRefs: false,
    track(kind, object) {
      created[kind] += 1
      registry.register(object, kind)
      if (census.keepWeakRefs) refs[kind].push(new WeakRef(object))
    },
    snapshot() {
      return {
        created: { ...created },
        finalized: { ...finalized },
        live: { context: created.context - finalized.context, instance: created.instance - finalized.instance },
      }
    },
    /** 还活着的（WeakRef 还解得出来的）；sample 给出前几个活着的对象的摘要（不含 key）。 */
    weakLive() {
      const alive = (kind) => refs[kind].map((r) => r.deref()).filter((o) => o !== undefined)
      const ctx = alive('context')
      return {
        tracked: { context: refs.context.length, instance: refs.instance.length },
        live: { context: ctx.length, instance: alive('instance').length },
        sample: ctx.slice(0, 5).map((c) => ({ id: c.id, kind: c.kind, closed: c.closed, keyCleared: c.apiKey === undefined })),
      }
    },
  }
  return census
}

let instanceSerial = 0
/** 每个内层实例一个序号（看「每次请求用的是不是同一个实例」）。 */
const serials = new WeakMap()
export function serialOf(instance) { return serials.get(instance) ?? null }
export function nameInstance(instance) { serials.set(instance, ++instanceSerial); return instanceSerial }

/**
 * 一个池的内层。
 * @param {{
 *   poolId: string, route: string,
 *   PiAiAdapter: any,                                    // DSH 安装里那份的类
 *   buildProfiles: (fetch: Function, note?: Function) => ReadonlyMap<string, any>,  // 同样的配置要返回同一个 Map（DSH 的 current() 按身份认快照）；note 给 r-generators 记点
 *   auth: any,
 *   baseFetch?: Function,                                // 旁观 fetch 最后交给谁（缺省 globalThis.fetch；自查时换成罐头）
 *   census?: ReturnType<typeof createCensus>,
 * }} spec
 */
export function createPoolInner(spec) {
  const { poolId, route, PiAiAdapter, buildProfiles, auth, census } = spec
  const baseFetch = spec.baseFetch ?? ((url, init) => globalThis.fetch(url, init))
  const als = new AsyncLocalStorage()
  let instance = null
  /** 计数都是看得见的事实，实验直接读。 */
  const stats = {
    constructions: 0,
    resolveCalls: 0, resolveReturnedString: 0, resolveThrew: {}, resolveRepeatInContext: 0,
    fetchCalls: 0, fetchRefused: {}, fetchKeyMatched: 0,
    replayDegradeNoContext: 0,
  }
  /** r-generators 用：记下内层在各个点上看到的上下文（只记 id，不记 key）。 */
  let trace = null
  const note = (point, extra) => {
    if (trace === null) return
    const c = als.getStore()
    trace.push({ point, context: c === undefined ? null : c.id, kind: c?.kind ?? null, ...extra })
  }
  const bump = (bag, code) => { bag[code] = (bag[code] ?? 0) + 1 }

  function refuse(bag, code, message) {
    bump(bag, code)
    throw coded(code, message)
  }

  /** I2 */
  async function resolveApiKey(provider, _profile) {
    stats.resolveCalls += 1
    note('resolveApiKey')
    const c = als.getStore()
    if (c === undefined) refuse(stats.resolveThrew, 'NO_REQUEST_CONTEXT', `forge-kimi: the inner adapter of pool ${poolId} asked for a key outside any request`)
    if (c.pool !== poolId || provider !== route) refuse(stats.resolveThrew, 'CONTEXT_MISMATCH', `forge-kimi: a request context of pool ${c.pool} reached the inner adapter of pool ${poolId} (provider ${provider})`)
    if (c.closed) refuse(stats.resolveThrew, 'CONTEXT_CLOSED', `forge-kimi: the inner adapter asked for a key for request ${c.id} after it ended`)
    if (c.kind === 'stream') {
      // H1：只在这个上下文自己的包装步里（同步）交 key
      if (c.inStep <= 0) refuse(stats.resolveThrew, 'NOT_IN_OWN_STEP', `forge-kimi: request ${c.id}'s key was asked for outside its own wrapper step`)
      // H2：只交一次
      if (c.keyHandedOut >= 1) { stats.resolveRepeatInContext += 1; refuse(stats.resolveThrew, 'KEY_ALREADY_ISSUED', `forge-kimi: request ${c.id} already issued its key`) }
    }
    if (typeof c.apiKey !== 'string' || c.apiKey.length === 0) refuse(stats.resolveThrew, 'MISSING_CREDENTIAL', `forge-kimi: request ${c.id} has no key`)
    c.keyHandedOut += 1
    if (c.keyHandedOut > 1) stats.resolveRepeatInContext += 1
    stats.resolveReturnedString += 1
    return c.apiKey
  }

  /** I3 */
  function observerFetch(url, init) {
    stats.fetchCalls += 1
    note('fetch')
    const c = als.getStore()
    if (c === undefined) refuse(stats.fetchRefused, 'NO_REQUEST_CONTEXT', `forge-kimi: an upstream request of pool ${poolId} started outside any request`)
    if (c.closed) refuse(stats.fetchRefused, 'CONTEXT_CLOSED', `forge-kimi: an upstream request started for request ${c.id} after it ended`)
    if (c.kind !== 'stream') refuse(stats.fetchRefused, 'NOT_A_STREAM_CONTEXT', `forge-kimi: an upstream request started under a ${c.kind} context`)
    // H3：一个上下文只放行一次
    if (c.fetchAdmitted) refuse(stats.fetchRefused, 'DUPLICATE_FETCH', `forge-kimi: a second upstream request appeared under request ${c.id}`)
    const authorization = new Headers(init?.headers).get('authorization')
    if (typeof c.apiKey !== 'string' || authorization !== `Bearer ${c.apiKey}`) refuse(stats.fetchRefused, 'KEY_MISMATCH', `forge-kimi: request ${c.id} would have sent a key it did not choose`)
    c.fetchAdmitted = true
    c.apiKey = undefined // H3：放行后 key 不再留在上下文里
    stats.fetchKeyMatched += 1
    c.attempt.fetches.push({ at: Date.now(), keyMatchesContext: true })
    return Promise.resolve(baseFetch(url, init)).then((res) => {
      note('fetch-response', { status: res.status })
      c.attempt.observed = { status: res.status, retryAfter: res.headers.get('retry-after'), contentType: res.headers.get('content-type') }
      return res
    })
  }

  function onReplayDegrade(detail) {
    const c = als.getStore()
    if (c === undefined) { stats.replayDegradeNoContext += 1; return }
    c.attempt.replayDegraded.push(detail.reason)
  }

  /** 内层实例：第一次用到时建，之后一直是它。 */
  function getInstance() {
    if (instance === null) {
      stats.constructions += 1
      instance = new PiAiAdapter({
        profiles: () => { note('profiles'); return buildProfiles(observerFetch, note) },
        resolveApiKey,
        auth,
        onReplayDegrade,
      })
      nameInstance(instance)
      census?.track('instance', instance)
    }
    return instance
  }

  let contextSeq = 0
  /** 一次尝试（kind 'stream'）或一次目录调用（kind 'catalog'）的上下文。attempt 是外层的记录（只记观察，不放 key）。 */
  function newContext({ kind, keyId, apiKey, attempt = null, call = null }) {
    const context = {
      id: `${poolId}#${++contextSeq}`, kind, pool: poolId, route, keyId, apiKey,
      attempt: attempt ?? { fetches: [], observed: null, replayDegraded: [] },
      call, closed: false, keyHandedOut: 0, inStep: 0, fetchAdmitted: false,
    }
    census?.track('context', context)
    return context
  }
  /** I4 */
  function close(context) { context.closed = true; context.apiKey = undefined }

  /** I1：目录类调用（listModels / resolveModel / imageRequestTarget）。 */
  function enter(context, fn) { return als.run(context, () => fn(getInstance())) }

  /** I1：内层 stream()，返回的可迭代对象每一步都在这次请求的上下文里进入内层。 */
  function streamIn(context, options) {
    let iterator
    try {
      const inner = getInstance()
      context.instanceSerial = serialOf(inner)
      iterator = als.run(context, () => inner.stream(options)[Symbol.asyncIterator]())
    } catch (error) {
      close(context) // H4
      throw error
    }
    // H1：每一步在 als.run 里，并在同步部分标记「这是这个上下文自己的包装步」
    const step = (fn) => als.run(context, () => { context.inStep += 1; try { return fn() } finally { context.inStep -= 1 } })
    return {
      [Symbol.asyncIterator]() { return this },
      next: (value) => step(() => iterator.next(value)),
      return: (value) => step(() => (typeof iterator.return === 'function' ? iterator.return(value) : Promise.resolve({ done: true, value }))),
      throw: (error) => step(() => (typeof iterator.throw === 'function' ? iterator.throw(error) : Promise.reject(error))),
    }
  }

  return {
    poolId, route, stats, newContext, close, enter, streamIn, getInstance,
    /** 实验用：现在的实例（没建过就是 null，不会因为问一句就建出来）。 */
    peekInstance: () => instance,
    /** 实验用：在指定上下文里直接跑（模拟外层写错，或故意在上下文之外调）。 */
    run: (context, fn) => als.run(context, fn),
    currentContextId: () => als.getStore()?.id ?? null,
    startTrace() { trace = []; return trace },
    stopTrace() { const t = trace; trace = null; return t },
    /** 实验用：内层 profile 里那个 pi 提供方（绕过 resolveApiKey 直接调它，看旁观 fetch 挡不挡）。 */
    profileProvider: () => buildProfiles(observerFetch, note).get(route)?.piProvider,
  }
}

/**
 * 载入自查（不联网）：用罐头 fetch 建一个临时的池内层，看不变式在这一版 DSH / pi-ai / openai SDK / Node 上还成立。
 *   S1 在上下文里跑一次完整的 stream()：resolveApiKey 调一次，fetch 在同一个上下文里，authorization 是上下文的 key，块序列正常；
 *   S2 不进上下文直接 next()：抛 NO_REQUEST_CONTEXT，罐头 fetch 没被调；
 *   S3 两个上下文同时跑、key 不同，罐头 fetch 故意倒着回答：各自的 fetch 看到各自的 key，各自的观察记在各自的上下文；
 *   S4 目录上下文里 listModels 列出模型；上下文之外 listModels 抛错。
 * 内层实例只建一个（S1–S4 共用）。
 * @param {{ PiAiAdapter: any, buildProfilesWith: (baseUrl: string) => (fetch: Function) => ReadonlyMap<string, any>, auth: any, route: string, model: string }} deps
 */
export async function selfCheckInvariant(deps) {
  const { PiAiAdapter, buildProfilesWith, auth, route, model } = deps
  const out = { checkedAt: new Date().toISOString(), node: process.version, execArgv: process.execArgv }
  const chunk = (id, choice) => ({ id, object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, ...choice }] })
  const sse = (id, text) => [
    chunk(id, { delta: { role: 'assistant', content: '' }, finish_reason: null }),
    chunk(id, { delta: { content: text }, finish_reason: null }),
    chunk(id, { delta: {}, finish_reason: 'stop', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
  ].map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
  const seen = []
  /** 按请求里的话定延迟（s3a 慢、s3b 快，回答顺序与发出顺序相反）。 */
  const delays = { s3a: 60, s3b: 5 }
  const canned = async (url, init) => {
    const authorization = new Headers(init?.headers).get('authorization')
    const body = JSON.parse(init.body)
    const last = body.messages.at(-1).content
    const text = typeof last === 'string' ? last : JSON.stringify(last)
    seen.push({ authorization, text })
    const delay = Object.entries(delays).find(([k]) => text.includes(k))?.[1] ?? 0
    if (delay > 0) await new Promise((r) => setTimeout(r, delay))
    return new Response(sse('self-check', `echo ${authorization}`), { status: 200, headers: { 'content-type': 'text/event-stream', 'retry-after': String(delay) } })
  }
  const pool = createPoolInner({ poolId: 'self-check', route, PiAiAdapter, buildProfiles: buildProfilesWith('http://self-check.invalid/coding/v1'), auth, baseFetch: canned })
  const request = (text) => ({ provider: route, model, messages: [{ role: 'user', content: [{ type: 'text', text }] }] })
  const drain = async (iterable) => {
    const chunks = []
    for await (const c of iterable) chunks.push(c)
    return chunks
  }
  const textOf = (chunks) => chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  try {
    // S1
    const c1 = pool.newContext({ kind: 'stream', keyId: 'S1', apiKey: 'sk-kimi-FAKE-self-check-1' })
    const s1 = await drain(pool.streamIn(c1, request('s1')))
    pool.close(c1)
    out.s1 = { finish: s1.at(-1)?.reason?.kind ?? null, text: textOf(s1), resolveCalls: pool.stats.resolveCalls, fetchKeyMatched: pool.stats.fetchKeyMatched, observed: c1.attempt.observed?.status ?? null }
    out.s1.ok = out.s1.finish === 'stop' && out.s1.text === 'echo Bearer sk-kimi-FAKE-self-check-1' && out.s1.resolveCalls === 1 && out.s1.fetchKeyMatched === 1 && out.s1.observed === 200
    // S2
    const fetchesBefore = seen.length
    let s2error = null
    try { await drain(pool.getInstance().stream(request('s2'))) } catch (error) { s2error = error?.code ?? String(error) }
    out.s2 = { thrown: s2error, cannedFetchCalls: seen.length - fetchesBefore }
    out.s2.ok = s2error === 'NO_REQUEST_CONTEXT' && out.s2.cannedFetchCalls === 0
    // S3
    const c3a = pool.newContext({ kind: 'stream', keyId: 'S3a', apiKey: 'sk-kimi-FAKE-self-check-3a' })
    const c3b = pool.newContext({ kind: 'stream', keyId: 'S3b', apiKey: 'sk-kimi-FAKE-self-check-3b' })
    const [r3a, r3b] = await Promise.all([drain(pool.streamIn(c3a, request('s3a'))), drain(pool.streamIn(c3b, request('s3b')))])
    pool.close(c3a); pool.close(c3b)
    out.s3 = {
      textA: textOf(r3a), textB: textOf(r3b),
      observedRetryAfter: { a: c3a.attempt.observed?.retryAfter ?? null, b: c3b.attempt.observed?.retryAfter ?? null },
    }
    out.s3.ok = out.s3.textA === 'echo Bearer sk-kimi-FAKE-self-check-3a' && out.s3.textB === 'echo Bearer sk-kimi-FAKE-self-check-3b'
      && out.s3.observedRetryAfter.a === '60' && out.s3.observedRetryAfter.b === '5'
    // S4
    const c4 = pool.newContext({ kind: 'catalog', keyId: 'S4', apiKey: 'sk-kimi-FAKE-self-check-4' })
    const models = await pool.enter(c4, (inner) => inner.listModels(route))
    pool.close(c4)
    let s4error = null
    try { await pool.getInstance().listModels(route) } catch (error) { s4error = error?.code ?? String(error) }
    out.s4 = { models: models.length, outsideThrown: s4error }
    out.s4.ok = models.length > 0 && s4error === 'NO_REQUEST_CONTEXT'
  } catch (error) {
    out.error = { code: error?.code ?? null, message: String(error?.message ?? error) }
  }
  out.constructions = pool.stats.constructions
  out.ok = out.error === undefined && [out.s1, out.s2, out.s3, out.s4].every((s) => s?.ok === true) && out.constructions === 1
  return out
}
