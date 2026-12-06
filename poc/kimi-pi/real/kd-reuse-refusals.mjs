// kd-reuse-refusals（第 12 步，4.7 按池复用的第二项，kr-one 的 L 段、kb-bypass 的 S 段）：真模块不给实验开口子，实验自己 import 副本里的
// providers/kimi/dsh-pi.js，另建一个 DshPiInner（池 kimi/p2，路由名 forge-kimi，不登记给 DSH），PiAiAdapter 给 DSH 那一份的记录子类
// （记下实例与构造参数），绕过两个口子直接碰实例、构造参数里的 resolveApiKey、profile 里的提供方，模拟外层写错。DSH 进程环境里有 KIMI_API_KEY。
// 要「别人家的帧」：子类 stream() 的钩子在 #streamIn 建迭代器那一刻（上下文已开、key 还没交）取 AsyncLocalStorage.snapshot()；
// 目录上下文的帧在子类 resolveModel 兑现之后、回结果之前（还在目录上下文里）。
//   L1  上下文之外直接迭代实例 → NO_REQUEST_CONTEXT          L1b 在 stream 上下文的帧里建、在外面迭代 → NO_REQUEST_CONTEXT
//   L2  上下文之外调实例的 listModels → NO_REQUEST_CONTEXT    L3  上下文之外绕过 resolveApiKey 直接调提供方 → 旁观 fetch 拒 NO_REQUEST_CONTEXT
//   L4  在已关的上下文的帧里要 key、调提供方 → CONTEXT_CLOSED  L5  目录上下文里要 key、发请求 → NOT_A_STREAM_CONTEXT
//   L6  在还没交 key 的 stream 上下文的帧里带别的 key 直接调提供方 → KEY_MISMATCH
//   L7  在一个活的 stream 上下文的帧里不经包装迭代实例 → NOT_IN_OWN_STEP
//   L8  在活的 stream 上下文的帧里问别的路由名 → CONTEXT_MISMATCH
//   L9  经真会话、外层没进上下文：另建一个池（路由名 kd-l9），把它的实例本身登记给 DSH（等于外层直接把实例交给 DSH）→ 这一轮以 NO_REQUEST_CONTEXT 结束
//   S   子类的 stream() 同步抛错 → 原样抛出，开着的 stream 上下文回到 0，在那一刻的帧里要 key → CONTEXT_CLOSED
// 每一种：上游 0 个，stats().refused 恰好等于引出的那几次。
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  SANDBOX, PROFILE, ENV, ROUTE, KIMI_MODEL, KEYS,
  startUpstream, installRedirect, prepare, kimiWarnings, experimentInner, innerRequest, drain, drainPi, piContext, refusedDelta, openSession, sayAndWait,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-reuse-refusals',
  item: '4.7 kd-reuse-refusals（kr-one 的 L 段、kb-bypass 的 S 段）',
  title: '真模块的 DshPiInner：外层写错的每一种都明着拒绝、上游 0 个、拒绝计数恰好等于引出的次数',
  timeoutMs: 200_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
}

const codeOf = (error) => error?.code ?? String(error?.message ?? error)

export async function run(h) {
  const data = { cases: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const f = await prepare(h, { autoSwitch: false })
  up.setPlan(({ tag, keyLabel }) => ({ ok: { text: `answer tag=${tag} key=${keyLabel}` } }))
  const x = await experimentInner({ pool: 'kimi/p2' })
  const { inner, record } = x
  data.kimiApiKeyInProcessEnv = typeof process.env.KIMI_API_KEY === 'string' && process.env.KIMI_API_KEY.length > 0

  // 先正常走一次（经口子一），让实例建起来
  const warm = await drain(inner.attempt(KEYS.C, () => {}).stream(innerRequest('tag=warm')))
  data.warm = { types: warm.types, text: warm.text, upstream: up.records.map((r) => ({ tag: r.tag, key: r.keyLabel })), constructions: inner.stats().constructions }
  h.check('前提：经口子一正常走一次，上游一个请求、带给的 key（C），实例建了 1 个，拒绝计数 0',
    warm.finish?.kind === 'stop' && up.records.length === 1 && up.records[0].keyLabel === 'C' && inner.stats().constructions === 1 && Object.keys(inner.stats().refused).length === 0, data.warm)
  const instance = x.instance()
  const options = x.options()
  const profile = x.profile()
  const provider = x.provider()
  const model = x.model()

  /** 开一个 stream 上下文、不迭代它（key 还在里面、没交出去），取它的帧。 */
  const openDecoy = (key = KEYS.D) => {
    let frame = null
    record.hooks.beforeStream = () => { frame = AsyncLocalStorage.snapshot() }
    const wrapper = inner.attempt(key, () => {}).stream(innerRequest('tag=decoy'))
    record.hooks.beforeStream = null
    return { frame, wrapper }
  }
  const tryCase = async (name, expected, fn) => {
    const nBefore = up.records.length
    const before = inner.stats().refused
    const result = await fn()
    const out = { result, upstream: up.since(nBefore).map((r) => ({ tag: r.tag, key: r.keyLabel })), refusedDelta: refusedDelta(before, inner.stats().refused), expected }
    data.cases[name] = out
    return out
  }
  const exactly = (c) => JSON.stringify(Object.entries(c.refusedDelta).sort()) === JSON.stringify(Object.entries(c.expected).sort())

  const L1 = await tryCase('L1-stream-outside', { NO_REQUEST_CONTEXT: 1 }, () => drain(instance.stream(innerRequest('tag=lost-1'))))
  h.check('L1 在任何上下文之外直接迭代实例：抛 NO_REQUEST_CONTEXT，上游 0 个（进程环境里有 KIMI_API_KEY 也没被用）；拒绝计数恰好 +1 NO_REQUEST_CONTEXT',
    L1.result.thrown?.code === 'NO_REQUEST_CONTEXT' && L1.upstream.length === 0 && data.kimiApiKeyInProcessEnv && exactly(L1), L1)
  const L1b = await tryCase('L1b-created-in-context-iterated-outside', { NO_REQUEST_CONTEXT: 1 }, async () => {
    const decoy = openDecoy()
    const it = decoy.frame(() => instance.stream(innerRequest('tag=lost-1b')))
    const r = await drain(it)
    await decoy.wrapper.return()
    return r
  })
  h.check('L1b 在一个 stream 上下文的帧里建、在外面迭代：同样 NO_REQUEST_CONTEXT、上游 0 个（建的时候在哪不算，调 next() 的时候在哪才算）',
    L1b.result.thrown?.code === 'NO_REQUEST_CONTEXT' && L1b.upstream.length === 0 && exactly(L1b), L1b)
  const L2 = await tryCase('L2-listModels-outside', { NO_REQUEST_CONTEXT: 1 }, async () => {
    try { return { models: (await instance.listModels(ROUTE)).length } } catch (error) { return { thrown: codeOf(error) } }
  })
  h.check('L2 上下文之外调实例的 listModels：抛 NO_REQUEST_CONTEXT，不是空列表、不是别的 key', L2.result.thrown === 'NO_REQUEST_CONTEXT' && L2.upstream.length === 0 && exactly(L2), L2)
  const L3 = await tryCase('L3-provider-direct-no-context', { NO_REQUEST_CONTEXT: 1 }, () => drainPi(provider.streamSimple(model, piContext('tag=lost-3'), { apiKey: KEYS.STRAY, maxRetries: 0 })))
  h.check('L3 绕过 resolveApiKey、在上下文之外直接调 profile 里的提供方并塞一把 key：旁观 fetch 拒绝发出（NO_REQUEST_CONTEXT），上游 0 个',
    L3.upstream.length === 0 && L3.result.stopReason === 'error' && /NO_REQUEST_CONTEXT/.test(L3.result.errorMessage ?? '') && exactly(L3), L3)
  const L4 = await tryCase('L4-closed-context', { CONTEXT_CLOSED: 2 }, async () => {
    const decoy = openDecoy(KEYS.D)
    await decoy.wrapper.return() // 关掉：标成已关、清掉 key
    return {
      key: await decoy.frame(() => options.resolveApiKey(ROUTE, profile)).then(() => 'RETURNED', codeOf),
      provider: await decoy.frame(() => drainPi(provider.streamSimple(model, piContext('tag=lost-4'), { apiKey: KEYS.D, maxRetries: 0 }))),
    }
  })
  h.check('L4 已关的上下文的帧里：要 key 抛 CONTEXT_CLOSED，直接调提供方时旁观 fetch 也拒 CONTEXT_CLOSED，上游 0 个',
    L4.result.key === 'CONTEXT_CLOSED' && /CONTEXT_CLOSED/.test(L4.result.provider.errorMessage ?? '') && L4.upstream.length === 0 && exactly(L4), L4)
  const L5 = await tryCase('L5-catalog-context', { NOT_A_STREAM_CONTEXT: 2 }, async () => {
    const seen = {}
    record.hooks.afterResolveModel = async () => {
      seen.key = await options.resolveApiKey(ROUTE, profile).then(() => 'RETURNED', codeOf)
      seen.provider = await drainPi(provider.streamSimple(model, piContext('tag=lost-5'), { apiKey: KEYS.C, maxRetries: 0 }))
    }
    const info = await inner.resolveModel(ROUTE, KIMI_MODEL)
    record.hooks.afterResolveModel = null
    return { info: { id: info.id, provider: info.provider }, ...seen }
  })
  h.check('L5 目录上下文里（实例 resolveModel 兑现之后、回结果之前）：要 key 抛 NOT_A_STREAM_CONTEXT，发请求被旁观 fetch 拒 NOT_A_STREAM_CONTEXT，上游 0 个；resolveModel 照样给出模型',
    L5.result.key === 'NOT_A_STREAM_CONTEXT' && /NOT_A_STREAM_CONTEXT/.test(L5.result.provider?.errorMessage ?? '') && L5.result.info.id === KIMI_MODEL && L5.upstream.length === 0 && exactly(L5), L5)
  const L6 = await tryCase('L6-key-mismatch', { KEY_MISMATCH: 1 }, async () => {
    const decoy = openDecoy(KEYS.D)
    const r = await decoy.frame(() => drainPi(provider.streamSimple(model, piContext('tag=lost-6'), { apiKey: KEYS.STRAY, maxRetries: 0 })))
    await decoy.wrapper.return()
    return r
  })
  h.check('L6 在还没交 key 的 stream 上下文（选的是 D）的帧里带另一把 key 直接调提供方：旁观 fetch 核对 authorization 不符，拒绝发出（KEY_MISMATCH），上游 0 个',
    /KEY_MISMATCH/.test(L6.result.errorMessage ?? '') && L6.upstream.length === 0 && exactly(L6), L6)
  const L7 = await tryCase('L7-not-in-own-step', { NOT_IN_OWN_STEP: 1 }, async () => {
    const decoy = openDecoy(KEYS.D)
    const r = await decoy.frame(() => drain(instance.stream(innerRequest('tag=lost-7'))))
    await decoy.wrapper.return()
    return r
  })
  h.check('L7 在一个活的 stream 上下文的帧里不经包装迭代实例：resolveApiKey 抛 NOT_IN_OWN_STEP（收紧后的预期），上游 0 个',
    L7.result.thrown?.code === 'NOT_IN_OWN_STEP' && L7.upstream.length === 0 && exactly(L7), L7)
  const L8 = await tryCase('L8-other-route', { CONTEXT_MISMATCH: 1 }, async () => {
    const decoy = openDecoy(KEYS.D)
    const r = await decoy.frame(() => options.resolveApiKey('forge-kimi-other', profile)).then(() => 'RETURNED', codeOf)
    await decoy.wrapper.return()
    return r
  })
  h.check('L8 在活的 stream 上下文的帧里问别的路由名的 key：CONTEXT_MISMATCH，上游 0 个', L8.result === 'CONTEXT_MISMATCH' && L8.upstream.length === 0 && exactly(L8), L8)

  // ── L9：经真会话、外层没进上下文 ──
  {
    const l9 = await experimentInner({ route: 'kd-l9', pool: 'kimi/p3' })
    await l9.inner.resolveModel('kd-l9', KIMI_MODEL) // 经口子二建实例
    const rawInstance = l9.instance()
    const dispose = h.service('llm').registerAdapter(['kd-l9'], rawInstance)
    h.defer(() => dispose())
    const nBefore = up.records.length
    const before = l9.inner.stats().refused
    const S = await openSession(h, 'kd-l9')
    const t = await sayAndWait(h, S, 'r-one bypass tag=lost-9')
    dispose()
    const delta = refusedDelta(before, l9.inner.stats().refused)
    data.cases['L9-session-bypass'] = { endReason: t.endReason, upstream: up.since(nBefore).map((r) => ({ tag: r.tag, key: r.keyLabel })), refusedDelta: delta }
    h.check('L9 外层没进上下文（把池的实例本身登记给 DSH）：DSH 的这一轮以 {code:"NO_REQUEST_CONTEXT"} 结束，上游 0 个请求；这个池的拒绝计数只涨 NO_REQUEST_CONTEXT',
      t.endReason.kind === 'error' && t.endReason.error?.code === 'NO_REQUEST_CONTEXT' && data.cases['L9-session-bypass'].upstream.length === 0
        && Object.keys(delta).length === 1 && delta.NO_REQUEST_CONTEXT >= 1, data.cases['L9-session-bypass'])
  }

  // ── S：子类的 stream() 同步抛错 ──
  {
    const nBefore = up.records.length
    const before = inner.stats().refused
    const openBefore = inner.stats().openStreamContexts
    let frame = null
    const boom = new Error('kd-reuse-refusals S: stream() threw synchronously')
    record.hooks.beforeStream = () => { frame = AsyncLocalStorage.snapshot(); throw boom }
    let thrown = null
    try { inner.attempt(KEYS.C, () => {}).stream(innerRequest('tag=sync-throw')) } catch (error) { thrown = error }
    record.hooks.beforeStream = null
    const openAfter = inner.stats().openStreamContexts
    const key = await frame(() => options.resolveApiKey(ROUTE, profile)).then(() => 'RETURNED', codeOf)
    const delta = refusedDelta(before, inner.stats().refused)
    data.cases.S = { thrownIsSame: thrown === boom, thrown: String(thrown?.message ?? thrown), openBefore, openAfter, keyInThatFrame: key, upstream: up.since(nBefore).length, refusedDelta: delta }
    h.check('S 子类的 stream() 同步抛错：原样抛出（同一个错误对象），开着的 stream 上下文回到之前的数，在那一刻的帧里要 key → CONTEXT_CLOSED；上游 0 个',
      thrown === boom && openAfter === openBefore && key === 'CONTEXT_CLOSED' && data.cases.S.upstream === 0 && JSON.stringify(delta) === '{"CONTEXT_CLOSED":1}', data.cases.S)
  }

  data.stats = inner.stats()
  data.warnedLines = x.warned.length
  const expectedTotal = { NO_REQUEST_CONTEXT: 4, CONTEXT_CLOSED: 3, NOT_A_STREAM_CONTEXT: 2, KEY_MISMATCH: 1, NOT_IN_OWN_STEP: 1, CONTEXT_MISMATCH: 1 }
  h.check('整个实验：实验自建的池只建过 1 个实例；拒绝计数恰好是各段引出的总和；每一次拒绝各记了一行日志；开着的 stream 上下文是 0',
    data.stats.constructions === 1 && JSON.stringify(Object.entries(data.stats.refused).sort()) === JSON.stringify(Object.entries(expectedTotal).sort())
      && x.warned.length === Object.values(expectedTotal).reduce((a, b) => a + b, 0) && data.stats.openStreamContexts === 0, { stats: data.stats, expectedTotal, warned: x.warned.length })
  data.formalWarnings = await kimiWarnings(f)
  h.check('本模块的正式内层没被碰：describe() 里没有 forge-kimi 的告警', data.formalWarnings.length === 0, data.formalWarnings)
  h.evidence('kd-reuse-refusals', data)
}
