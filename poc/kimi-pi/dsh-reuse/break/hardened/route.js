// break/hardened/route.js：probe/route.js 的原样副本（只为让它 import 同目录里收紧过的 inner.js）。独立核查用，变体的 probe/ 没动。
// route.js：探针路由（一个 key 池一条路由），包一层 DSH 自己的 pi 适配器；一个池一个内层实例，建一次、复用。
//
// 与 ../../dsh/probe/route.js（每次尝试 new 一个 PiAiAdapter）的差别只在「内层怎样拿到 key、观察记到哪里」：
//   - 每个池一个内层 PiAiAdapter，第一次用到时建，之后所有请求、所有 key 都用它（inner.js 的 createPoolInner）；
//   - 「这一次选的 key」与「这一次的观察」放在请求上下文里，对内层的每一次调用都在 als.run(上下文, …) 里进入；
//   - key 的值仍然每次尝试经 DSH 的凭据服务现取（ctx.credentials.resolve(引用名)），放进这次的上下文，尝试结束就清掉。
// 其余照抄 ../../dsh/probe/route.js：手拼的 profile、空凭据库与空环境查询、不写任何请求头、出内容前额度用尽在同一次 stream() 里换 key。
//
// FORGE_KIMI_INNER=per-request 时退回每次尝试 new 一个（只给 r-memory、r-pass 对照用）。
// 探针用，不是本模块的代码：选号是每池一个小文件，不是 core/selection.js。
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { kimiCodingProvider } from '@earendil-works/pi-ai/providers/kimi-coding'
import { coded, createCensus, createPoolInner, nameInstance, selfCheckInvariant, serialOf } from './inner.js'

export const DEFAULT_ROUTE = 'forge-kimi'
export const KIMI_MODEL = 'kimi-for-coding'

/** 与实验里给 kimi-coding 配的 { mode:'normal', maxRetries:0 } 解析出来的一样。 */
export const ZERO_RETRY_POLICY = Object.freeze({
  mode: 'normal', maxRetries: 0, retryableCodes: Object.freeze(['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']),
  initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1,
})
/** 本模块别的路由声明的重试策略（照抄 providers/grok/adapter.js:23-30，HEAD 8ef6bd6）。 */
export const MODULE_RETRY_POLICY = Object.freeze({
  mode: 'normal', maxRetries: 5, retryableCodes: Object.freeze(['SERVER', 'TRANSPORT', 'TIMEOUT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'RATE_LIMIT']),
  initialDelayMs: 500, maxDelayMs: 120_000, jitterRatio: 0.1,
})

const EMPTY_STORE = Object.freeze({ read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} })
const NO_AMBIENT = Object.freeze({ env: async () => undefined, fileExists: async () => false })
export const AUTH = Object.freeze({ credentials: EMPTY_STORE, authContext: NO_AMBIENT })

/** 照抄 DSH 0.2.3-alpha.2 packages/llm/llm-pi-ai/src/config.ts:47-72。 */
const PROFILE_DEFAULTS = Object.freeze({
  maxRequestImageBytes: 20 * 1024 * 1024,
  maxRequestImages: 50,
  imageOffloadCountQuantum: 10,
  requestImageBudgetCount: 20,
  requestImagePixelBudget: 2048 * 2048,
})
const DEFAULT_IDLE_MS = 300_000

const QUOTA_MARKER = 'exceeded_current_quota_error'
const QUOTA_TEXT = /You've reached your (?:5-hour|weekly(?: \(7-day\))?|monthly) usage limit|Your credit balance is insufficient/i

/** 同 ../../dsh/probe/route.js 的 classifyFailure。 */
export function classifyFailure(failure) {
  const message = typeof failure?.message === 'string' ? failure.message : ''
  const m = /^(\d{3})(: | )([\s\S]*)$/.exec(message)
  const status = m ? Number(m[1]) : null
  let body = null
  if (m && m[2] === ': ') { try { body = JSON.parse(m[3]) } catch { body = null } }
  const pick = (k) => {
    const v = body?.[k] ?? body?.error?.[k]
    return typeof v === 'string' ? v : null
  }
  const type = pick('type')
  const code = pick('code')
  const text = pick('message') ?? (m ? m[3] : message)
  const inStream = m === null
  const marker = type === QUOTA_MARKER || code === QUOTA_MARKER
  const words = QUOTA_TEXT.test(text)
  const base = { status, type, code, text, inStream, dshCode: failure?.code ?? null }
  if ((status === 429 && (marker || words)) || (status === 403 && (marker || words)) || (inStream && (marker || words))) return { ...base, kind: 'quota' }
  if (status === 401) return { ...base, kind: 'key-rejected' }
  return { ...base, kind: 'other' }
}

function describeThrown(error) {
  const own = (k) => { try { const d = Object.getOwnPropertyDescriptor(error, k); return d && 'value' in d ? d.value : undefined } catch { return undefined } }
  return { name: error?.name ?? null, constructor: error?.constructor?.name ?? null, code: own('code') ?? null, failure: own('failure') ?? null, message: String(error?.message ?? error) }
}

function summarize(chunk) {
  if (chunk.type === 'finish') return { type: 'finish', reason: chunk.reason, hasReplayState: chunk.replayState !== undefined }
  if (chunk.type === 'usage') return { type: 'usage', usage: chunk.usage }
  if (chunk.type === 'block-start') return { type: chunk.type, index: chunk.index, blockType: chunk.blockType }
  if (chunk.type === 'block-end') return { type: chunk.type, index: chunk.index, blockType: chunk.block?.type }
  return { type: chunk.type, index: chunk.index }
}

/** 「FORGE_KIMI_POOLS=forge-kimi=A,B,M;forge-kimi-p2=C,D」→ [{ poolId, route, keys }]。key 的引用名是 FORGE_KIMI_KEY_<id>。 */
export function parsePools(text) {
  return String(text ?? `${DEFAULT_ROUTE}=A,B,M`).split(';').filter(Boolean).map((part) => {
    const [route, ids] = part.split('=')
    const keys = ids.split(',').filter(Boolean).map((id) => ({ id, ref: id === 'M' ? 'FORGE_KIMI_KEY_MISSING' : `FORGE_KIMI_KEY_${id}` }))
    return { poolId: route, route, keys }
  })
}

/** 每池一个盘上的「当前号」，每次请求现读；换号写临时文件再 rename。 */
function createPoolState(getConfig, poolDef, label) {
  const stateFile = () => join(getConfig().stateDir, `${poolDef.poolId}.json`)
  const read = () => {
    try {
      const value = JSON.parse(readFileSync(stateFile(), 'utf8'))
      if (poolDef.keys.some((k) => k.id === value.current)) return { switches: [], marks: [], ...value }
    } catch { /* 没有文件：第一把 */ }
    return { current: poolDef.keys[0].id, switches: [], marks: [] }
  }
  const write = (value) => {
    mkdirSync(dirname(stateFile()), { recursive: true })
    const tmp = `${stateFile()}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n')
    renameSync(tmp, stateFile())
  }
  const keep = (list) => list.slice(-200)
  return {
    read,
    current: () => read().current,
    set(id, why = 'manual') {
      const value = read()
      write({ ...value, current: id, switches: keep([...value.switches, { from: value.current, to: id, why, at: new Date().toISOString(), by: label }]) })
    },
    mark(id, what, detail) {
      const value = read()
      const entry = { key: id, what, status: detail?.status ?? null, at: new Date().toISOString(), by: label }
      write({ ...value, marks: keep([...value.marks, entry]) })
      return entry
    },
    /**
     * 从 from 换到下一把（tried 里的不选）；写前重读。别人已经换过：当前号没试过就接着用它（同时撞上额度用尽的几个请求都落到同一把新 key 上），
     * 试过了就不动。
     */
    switchFrom(from, why, tried) {
      const value = read()
      if (value.current !== from) {
        return tried.has(value.current)
          ? { switched: false, current: value.current, reason: 'already-switched-to-tried' }
          : { switched: false, follow: true, current: value.current, reason: 'already-switched' }
      }
      const next = poolDef.keys.find((k) => k.id !== from && !tried.has(k.id))
      if (next === undefined) return { switched: false, current: from, reason: 'pool-exhausted' }
      write({ ...value, current: next.id, switches: keep([...value.switches, { from, to: next.id, why, at: new Date().toISOString(), by: label }]) })
      return { switched: true, current: next.id }
    },
  }
}

/**
 * @param {{ credentials: () => any, label?: string, log?: (...a: unknown[]) => void, dshHome?: string, pools?: string, inner?: 'pool' | 'per-request' }} env
 */
export function createKimiRoute(env) {
  const label = env.label ?? `pid-${process.pid}`
  const log = env.log ?? (() => {})
  const config = {
    baseUrl: process.env.FORGE_KIMI_PROBE_BASE_URL ?? 'http://127.0.0.1:3241/coding/v1',
    stateDir: join(env.dshHome ?? process.env.DSH_HOME ?? '.', 'forge-kimi-reuse-probe'),
    autoSwitch: process.env.FORGE_KIMI_AUTO_SWITCH === '1',
    retryPolicy: process.env.FORGE_KIMI_RETRY === 'module' ? MODULE_RETRY_POLICY : ZERO_RETRY_POLICY,
    streamIdleTimeoutMs: Number(process.env.FORGE_KIMI_IDLE_MS ?? DEFAULT_IDLE_MS),
    /** 'pool'：一个池一个内层实例，复用；'per-request'：每次尝试 new 一个（对照）。 */
    inner: env.inner ?? (process.env.FORGE_KIMI_INNER === 'per-request' ? 'per-request' : 'pool'),
    replayKeyBinding: false,
    /** 实验用：按请求选 key（缺省是池的当前号）。返回 undefined 就用当前号。 */
    chooseKey: undefined,
    /** 实验用：外层「忘了」进上下文、直接迭代内层（模拟包装写错）。 */
    testBypassContext: false,
    /** 记多少条调用（r-memory 设 0：记录本身不能算进内存）。 */
    keepCalls: 5000,
  }
  const census = createCensus()
  const calls = []
  let seq = 0
  let kimiCache = null
  const perRequestStats = { constructions: 0, catalogConstructions: 0 }

  function kimiFor(baseUrl) {
    if (kimiCache?.baseUrl === baseUrl) return kimiCache
    const kimi = kimiCodingProvider()
    kimiCache = { baseUrl, kimi, modelsFor: new Map() }
    return kimiCache
  }
  /** 手拼的 pi 提供方：模型的 provider 是这条路由、baseUrl 是配置的地址；fetch 给了就塞进 pi-ai 的请求选项。 */
  function piProviderFor(route, baseUrl, fetch, note) {
    const cache = kimiFor(baseUrl)
    let models = cache.modelsFor.get(route)
    if (models === undefined) {
      models = cache.kimi.getModels().map((m) => ({ ...m, provider: route, baseUrl }))
      cache.modelsFor.set(route, models)
    }
    const withFetch = (o) => (fetch === undefined ? o : { ...o, fetch })
    return {
      id: route,
      name: route,
      baseUrl,
      auth: { apiKey: cache.kimi.auth.apiKey },
      getModels: () => models,
      stream: (m, c, o) => cache.kimi.stream(m, c, withFetch(o)),
      streamSimple: (m, c, o) => { note?.('provider.streamSimple'); return cache.kimi.streamSimple(m, c, withFetch(o)) },
    }
  }
  function profileFor(route, piProvider) {
    return {
      provider: route,
      displayName: route,
      ...PROFILE_DEFAULTS,
      streamIdleTimeoutMs: config.streamIdleTimeoutMs,
      retryPolicy: config.retryPolicy,
      piProvider,
      modelErrors: new Map(),
      configuredMaxTokens: new Map(),
    }
  }
  /** 池内层用的 profiles()：配置不变就返回同一个 Map（DSH 的 current() 认身份，快照不重建）。 */
  function poolProfilesBuilder(route, baseUrlOverride) {
    let cached = null
    return (observerFetch, note) => {
      const baseUrl = baseUrlOverride ?? config.baseUrl
      const sig = `${baseUrl}|${config.streamIdleTimeoutMs}|${config.retryPolicy.maxRetries}`
      if (cached?.sig === sig && cached.fetch === observerFetch) return cached.map
      cached = { sig, fetch: observerFetch, map: new Map([[route, profileFor(route, piProviderFor(route, baseUrl, observerFetch, note))]]) }
      return cached.map
    }
  }

  const pools = new Map()
  for (const def of parsePools(env.pools ?? process.env.FORGE_KIMI_POOLS)) {
    const state = createPoolState(() => config, def, label)
    const inner = createPoolInner({ poolId: def.poolId, route: def.route, PiAiAdapter, buildProfiles: poolProfilesBuilder(def.route), auth: AUTH, census })
    pools.set(def.poolId, { ...def, state, inner, perRequestCatalog: null })
  }
  const poolOfRoute = (route) => [...pools.values()].find((p) => p.route === route)

  // ── 每次尝试 new 一个（对照） ──
  function perRequestAdapter(pool, apiKey, attempt) {
    perRequestStats.constructions += 1
    const observer = (url, init) => globalThis.fetch(url, init).then((res) => {
      attempt.observed = { status: res.status, retryAfter: res.headers.get('retry-after'), contentType: res.headers.get('content-type') }
      return res
    })
    const profiles = new Map([[pool.route, profileFor(pool.route, piProviderFor(pool.route, config.baseUrl, observer))]])
    const adapter = new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => apiKey, auth: AUTH, onReplayDegrade: (d) => attempt.replayDegraded.push(d.reason) })
    nameInstance(adapter)
    census.track('instance', adapter)
    return adapter
  }
  function perRequestCatalog(pool) {
    if (pool.perRequestCatalog?.baseUrl === config.baseUrl) return pool.perRequestCatalog.adapter
    perRequestStats.catalogConstructions += 1
    const profiles = new Map([[pool.route, profileFor(pool.route, piProviderFor(pool.route, config.baseUrl))]])
    const adapter = new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => undefined, auth: AUTH })
    pool.perRequestCatalog = { baseUrl: config.baseUrl, adapter }
    return adapter
  }

  async function resolveKey(ref) {
    const credentials = env.credentials()
    const resolved = credentials === undefined ? undefined : await credentials.resolve(ref)
    const value = typeof resolved === 'string' ? resolved : resolved?.value
    if (typeof value !== 'string' || value.length === 0) throw coded('MISSING_CREDENTIAL', `forge-kimi: credential ${ref} has no value`)
    return value
  }
  const refOf = (pool, keyId) => pool.keys.find((k) => k.id === keyId).ref

  function wrapReplay(chunk, keyId) {
    if (!config.replayKeyBinding || chunk.type !== 'finish' || chunk.replayState === undefined) return chunk
    const { response, blocks } = chunk.replayState
    return { ...chunk, replayState: { response: { forgeKimiKey: keyId, inner: response }, ...(blocks === undefined ? {} : { blocks }) } }
  }
  function historyFor(options, keyId, attempt) {
    if (!config.replayKeyBinding) return options
    let changed = false
    const messages = options.messages.map((message) => {
      if (message.role !== 'assistant') return message
      const state = message.source?.replayState
      const response = state?.response
      if (response === null || typeof response !== 'object' || !('forgeKimiKey' in response)) return message
      changed = true
      if (response.forgeKimiKey === keyId) return { ...message, source: { ...message.source, replayState: { response: response.inner, ...(state.blocks === undefined ? {} : { blocks: state.blocks }) } } }
      attempt.replayDropped.push({ messageId: message.id ?? null, producedBy: response.forgeKimiKey })
      const { replayState: _dropped, ...source } = message.source
      return { ...message, source }
    })
    return changed ? { ...options, messages } : options
  }

  function record(call) {
    if (config.keepCalls <= 0) return
    calls.push(call)
    if (calls.length > config.keepCalls) calls.splice(0, calls.length - config.keepCalls)
  }

  async function* stream(pool, options) {
    const call = {
      n: ++seq, by: label, pool: pool.poolId, inner: config.inner, sessionId: options.sessionId ?? null, purpose: options.purpose ?? null,
      model: options.model, autoSwitch: config.autoSwitch, startedAt: Date.now(), attempts: [], outcome: null,
    }
    record(call)
    const tried = new Set()
    let keyId = config.chooseKey?.(options, pool.poolId) ?? pool.state.current()
    call.chosen = keyId
    for (;;) {
      if (options.signal?.aborted) {
        call.outcome = 'aborted-before-send'
        throw coded('ABORTED', 'forge-kimi: aborted by caller before sending')
      }
      tried.add(keyId)
      const attempt = {
        key: keyId, at: Date.now(), received: [], thrown: null, observed: null, decision: null, mark: null, switch: null, outcome: null,
        yielded: 0, yieldedSameObjects: true, replayDegraded: [], replayDropped: [], fetches: [], contextId: null, instanceSerial: null,
      }
      call.attempts.push(attempt)
      let apiKey
      try {
        apiKey = await resolveKey(refOf(pool, keyId))
      } catch (error) {
        attempt.thrown = describeThrown(error)
        attempt.outcome = call.outcome = 'no-key'
        throw error
      }
      let steps
      let context = null
      if (config.inner === 'pool') {
        context = pool.inner.newContext({ kind: 'stream', keyId, apiKey, attempt, call: call.n })
        attempt.contextId = context.id
        steps = config.testBypassContext
          ? pool.inner.getInstance().stream(historyFor(options, keyId, attempt))
          : pool.inner.streamIn(context, historyFor(options, keyId, attempt))
        attempt.instanceSerial = context.instanceSerial ?? serialOf(pool.inner.peekInstance())
      } else {
        const adapter = perRequestAdapter(pool, apiKey, attempt)
        attempt.instanceSerial = serialOf(adapter)
        steps = adapter.stream(historyFor(options, keyId, attempt))
      }
      apiKey = undefined
      const held = []
      let emitted = false
      let next = null
      const pass = (chunk) => {
        const out = wrapReplay(chunk, keyId)
        attempt.yielded += 1
        if (out !== chunk) attempt.yieldedSameObjects = false
        return out
      }
      try {
        for await (const chunk of steps) {
          attempt.received.push(summarize(chunk))
          if (!emitted) {
            if (chunk.type === 'usage') { held.push(chunk); continue }
            if (chunk.type === 'finish') {
              if (chunk.reason.kind === 'error') {
                const decision = classifyFailure(chunk.reason.failure)
                attempt.decision = decision
                if (decision.kind === 'quota') {
                  attempt.mark = pool.state.mark(keyId, 'quota', decision)
                  if (config.autoSwitch) {
                    attempt.switch = pool.state.switchFrom(keyId, 'quota', tried)
                    if (attempt.switch.switched || attempt.switch.follow) {
                      attempt.outcome = 'quota-before-output-switched'
                      next = attempt.switch.current
                      break
                    }
                  }
                } else if (decision.kind === 'key-rejected') {
                  attempt.mark = pool.state.mark(keyId, 'key-rejected', decision)
                }
              }
              attempt.outcome = call.outcome = `finish-${chunk.reason.kind}-before-output`
              for (const h of held) yield pass(h)
              yield pass(chunk)
              return
            }
            emitted = true
            attempt.firstOutputAt = Date.now()
            for (const h of held) yield pass(h)
            held.length = 0
          }
          if (chunk.type === 'finish') {
            if (chunk.reason.kind === 'error') {
              const decision = classifyFailure(chunk.reason.failure)
              attempt.decision = decision
              if (decision.kind === 'quota') {
                attempt.mark = pool.state.mark(keyId, 'quota-after-output', decision)
                if (config.autoSwitch) attempt.switch = pool.state.switchFrom(keyId, 'quota-after-output', tried)
              } else if (decision.kind === 'key-rejected') {
                attempt.mark = pool.state.mark(keyId, 'key-rejected', decision)
              }
              attempt.outcome = call.outcome = 'failed-after-output'
            } else {
              attempt.outcome = call.outcome = chunk.reason.kind === 'aborted' ? 'aborted-after-output' : 'ok'
            }
          }
          yield pass(chunk)
        }
      } catch (error) {
        attempt.thrown = describeThrown(error)
        attempt.outcome = call.outcome = emitted ? 'threw-after-output' : 'threw-before-output'
        throw error
      } finally {
        if (context !== null) pool.inner.close(context)
      }
      if (next === null) { call.outcome ??= 'ended-without-finish'; return }
      log(`${pool.route}: ${keyId} quota before output, resending with ${next} in the same stream() call`)
      keyId = next
    }
  }

  /** 目录类调用：池内层在「目录」上下文里进；对照模式用一个与 key 无关的实例。 */
  async function catalogCall(pool, op, fn, { needKey }) {
    if (config.inner !== 'pool') return fn(perRequestCatalog(pool))
    const keyId = pool.state.current()
    let apiKey
    if (needKey) apiKey = await resolveKey(refOf(pool, keyId))
    const context = pool.inner.newContext({ kind: 'catalog', keyId, apiKey })
    context.op = op
    try { return await pool.inner.enter(context, fn) } finally { pool.inner.close(context) }
  }

  function adapterFor(pool) {
    return {
      providerInfo(provider) { return { id: provider, name: pool.route } },
      providerRetryPolicy() { return config.retryPolicy },
      imageRequestPricing() { return undefined },
      imageRequestTarget(provider, model, image) {
        if (config.inner !== 'pool') return perRequestCatalog(pool).imageRequestTarget(provider, model, image)
        const context = pool.inner.newContext({ kind: 'catalog', keyId: null, apiKey: undefined })
        context.op = 'imageRequestTarget'
        try { return pool.inner.enter(context, (inner) => inner.imageRequestTarget(provider, model, image)) } finally { pool.inner.close(context) }
      },
      async listModels(provider) {
        // 和 DSH 的适配器一样：当前号解析不出 key 时不列模型。
        try {
          return await catalogCall(pool, 'listModels', async (inner) => {
            if (config.inner !== 'pool') await resolveKey(refOf(pool, pool.state.current()))
            return inner.listModels(provider)
          }, { needKey: true })
        } catch (error) {
          if (error?.code === 'MISSING_CREDENTIAL') return []
          throw error
        }
      },
      resolveModel(provider, model, signal) { return catalogCall(pool, 'resolveModel', (inner) => inner.resolveModel(provider, model, signal), { needKey: false }) },
      async prepareCall(provider, model, signal) {
        const info = await catalogCall(pool, 'prepareCall', (inner) => inner.resolveModel(provider, model, signal), { needKey: false })
        return { model: info, stream: (request) => stream(pool, request) }
      },
      stream(request) { return stream(pool, request) },
    }
  }
  const adapters = new Map([...pools.values()].map((p) => [p.route, adapterFor(p)]))

  /** 载入自查：不联网，见 inner.js 的 selfCheckInvariant。 */
  async function selfCheck() {
    const out = await selfCheckInvariant({
      PiAiAdapter,
      auth: AUTH,
      route: DEFAULT_ROUTE,
      model: KIMI_MODEL,
      buildProfilesWith: (baseUrl) => poolProfilesBuilder(DEFAULT_ROUTE, baseUrl),
    })
    out.resolved = {
      dshPi: import.meta.resolve('@deepseek-ai/dsh-llm-pi-ai'),
      piKimi: import.meta.resolve('@earendil-works/pi-ai/providers/kimi-coding'),
    }
    try {
      out.dshPiVersion = (await import('@deepseek-ai/dsh-llm-pi-ai/package.json', { with: { type: 'json' } })).default.version
    } catch (error) { out.dshPiVersion = { error: String(error?.message ?? error) } }
    return out
  }

  return {
    pools,
    adapters,
    adapter: adapters.get(DEFAULT_ROUTE) ?? [...adapters.values()][0],
    pool: (poolId = DEFAULT_ROUTE) => pools.get(poolId),
    poolOfRoute,
    calls,
    config,
    census,
    perRequestStats,
    configure(nextConfig) { Object.assign(config, nextConfig); for (const p of pools.values()) p.perRequestCatalog = null; return { ...config } },
    reset() { calls.length = 0 },
    selfCheck,
    modules: { PiAiAdapter, kimiCodingProvider },
    /** 全部池的内层计数（实验直接读）。 */
    innerStats() { return Object.fromEntries([...pools.values()].map((p) => [p.poolId, { ...structuredClone(p.inner.stats), instanceSerial: serialOf(p.inner.peekInstance()) }])) },
  }
}
