// route.js：探针路由 forge-kimi。请求由 pi 库（插件自己 node_modules 里的那份，代替本模块自己的 npm 依赖）发出；
// 每次请求由插件自己选 key（两把假 key 的小池子，「当前号」放在盘上的一个文件里，几个进程共读）；
// 出内容之前的额度失败：换当前号，在同一次 stream() 里用新当前号重发；出内容之后：换号、不重发，失败原样交给 DSH。
//
// 写法上照 a2：不 import 任何 DSH 包；不给 pi 传 identity，也不传任何请求头（User-Agent 由 pi 自己报）；
// 给 pi 一个空的凭据库和一个什么都答「没有」的环境查询，漏给 key 时不会退回到进程环境里的 KIMI_API_KEY。
//
// 探针用，不是本模块的代码：选号是两行的小池子，不是 core/selection.js。
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { toPiContext, toStreamChunks, conversationUpdates, reasoningInfo, resolveReasoningLevel, llmError } from './translate.js'

export const ROUTE = 'forge-kimi'

/** 和实验里给 kimi-coding 配的 { mode:'normal', maxRetries:0 } 解析出来的一样，免得两条路由的重试行为不同。 */
export const RETRY_POLICY = Object.freeze({
  mode: 'normal', maxRetries: 0, retryableCodes: Object.freeze(['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']),
  initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1,
})

/** 空凭据库：pi 的 Models 读不到任何存着的凭据。 */
const EMPTY_STORE = Object.freeze({
  read: async () => undefined,
  list: async () => [],
  modify: async () => undefined,
  delete: async () => {},
})
/** 环境查询一律答「没有」：pi 不会去读进程环境里的 KIMI_API_KEY。 */
const NO_AMBIENT = Object.freeze({ env: async () => undefined, fileExists: async () => false })

/** Kimi 的额度用尽（kimi-oauth-plan §6.8 的认法）：429 + exceeded_current_quota_error，或 403/429 带这几句。 */
const QUOTA_TEXT = /You've reached your (?:5-hour|weekly(?: \(7-day\))?|monthly) usage limit|Your credit balance is insufficient/i

/** 认一次出内容前（或后）的失败：只用 pi 交出来的 errorMessage（"<状态码>: <正文里 error 对象的 JSON>"）与旁观到的状态码。 */
export function classifyKimiFailure(message, observedStatus) {
  const match = /^(\d{3}): ([\s\S]*)$/.exec(message ?? '')
  const status = match ? Number(match[1]) : observedStatus ?? null
  let body = null
  if (match) { try { body = JSON.parse(match[2]) } catch { body = null } }
  const type = body?.type ?? body?.error?.type ?? null
  const text = body?.message ?? body?.error?.message ?? message ?? ''
  const base = { status, type, text }
  if (/concurrent request limit/i.test(text)) return { ...base, action: 'pass', why: 'concurrency-limit' }
  if (type === 'access_terminated_error' || /only available for Coding Agents/i.test(text)) return { ...base, action: 'pass', why: 'client-rejected' }
  // 状态码 403/429 带这几句；或者流里（HTTP 200 之后）报的错——那时 pi 只交出正文里的 message，没有状态码前缀，也没有 type
  const inStream = match === null && (observedStatus === 200 || observedStatus === null || observedStatus === undefined)
  if ((status === 429 && type === 'exceeded_current_quota_error') || ((status === 403 || status === 429 || inStream) && QUOTA_TEXT.test(text))) return { ...base, inStream, action: 'switch', why: 'quota' }
  if (status === 401) return { ...base, action: 'switch', why: 'auth' }
  return { ...base, action: 'pass', why: 'other' }
}

/** 盘上的「当前号」：每次请求现读；换号写临时文件再 rename（写前重读，当前号已不是出错的号就不动）。 */
function createPool(getConfig, label) {
  const read = () => {
    const { stateFile, keys } = getConfig()
    try {
      const value = JSON.parse(readFileSync(stateFile, 'utf8'))
      if (keys.some((k) => k.id === value.current)) return value
    } catch { /* 没有文件：第一把 */ }
    return { current: keys[0].id, switches: [] }
  }
  const write = (value) => {
    const { stateFile } = getConfig()
    mkdirSync(dirname(stateFile), { recursive: true })
    const tmp = `${stateFile}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n')
    renameSync(tmp, stateFile)
  }
  return {
    read,
    current: () => read().current,
    set(id, why = 'manual') {
      const value = read()
      write({ current: id, switches: [...(value.switches ?? []), { from: value.current, to: id, why, at: new Date().toISOString(), by: label }] })
    },
    /** 从 from 换到下一把（tried 里的不选）；写前重读，别人已经换过就不动。 */
    switchFrom(from, why, tried) {
      const { keys } = getConfig()
      const value = read()
      if (value.current !== from) return { switched: false, current: value.current, reason: 'already-switched' }
      const next = keys.find((k) => k.id !== from && !tried.has(k.id))
      if (next === undefined) return { switched: false, current: from, reason: 'pool-exhausted' }
      write({ current: next.id, switches: [...(value.switches ?? []), { from, to: next.id, why, at: new Date().toISOString(), by: label }] })
      return { switched: true, current: next.id }
    },
  }
}

/** 把插件自己的那份 pi 库载进来（懒载：第一次用到时）。 */
async function loadPi() {
  const [models, kimi, overflow, identity, version] = await Promise.all([
    import('@earendil-works/pi-ai/models'),
    import('@earendil-works/pi-ai/providers/kimi-coding'),
    import('@earendil-works/pi-ai/utils/overflow'),
    import('@earendil-works/pi-ai/utils/identity'),
    import('@earendil-works/pi-ai/utils/version'),
  ])
  return {
    namespaces: { models, kimi },
    createModels: models.createModels,
    kimiCodingProvider: kimi.kimiCodingProvider,
    isContextOverflow: overflow.isContextOverflow,
    formatUserAgent: identity.formatUserAgent,
    version: version.PI_AI_VERSION,
    resolvedFrom: import.meta.resolve('@earendil-works/pi-ai/models'),
  }
}

/**
 * @param {{ credentials: () => any, label?: string, log?: (...a: unknown[]) => void, dshHome?: string }} env
 */
export function createKimiRoute(env) {
  const label = env.label ?? `pid-${process.pid}`
  const log = env.log ?? (() => {})
  const config = {
    baseUrl: process.env.FORGE_KIMI_PROBE_BASE_URL ?? 'http://127.0.0.1:3231/coding/v1',
    keys: [{ id: 'A', ref: 'FORGE_KIMI_KEY_A' }, { id: 'B', ref: 'FORGE_KIMI_KEY_B' }],
    stateFile: join(env.dshHome ?? process.env.DSH_HOME ?? '.', 'forge-kimi-probe', 'current.json'),
    observeFetch: true,
  }
  const pool = createPool(() => config, label)
  const calls = []
  let seq = 0
  let piPromise
  let built = null // { baseUrl, collection, models }
  const pi = () => (piPromise ??= loadPi())

  /** 这一份配置下的 pi 集合：只有一个提供方 forge-kimi，模型是 pi 的 Kimi 目录、provider 改成路由名、地址换成配置的。 */
  async function collection() {
    const lib = await pi()
    if (built?.baseUrl === config.baseUrl) return { lib, ...built }
    const kimi = lib.kimiCodingProvider()
    const models = kimi.getModels().map((m) => ({ ...m, provider: ROUTE, baseUrl: config.baseUrl }))
    const provider = {
      id: ROUTE,
      name: 'Kimi (forge, via pi)',
      baseUrl: config.baseUrl,
      auth: { apiKey: kimi.auth.apiKey },
      getModels: () => models,
      stream: (model, context, options) => kimi.stream(model, context, options),
      streamSimple: (model, context, options) => kimi.streamSimple(model, context, options),
    }
    const coll = lib.createModels({ credentials: EMPTY_STORE, authContext: NO_AMBIENT })
    coll.setProvider(provider)
    built = { baseUrl: config.baseUrl, collection: coll, models }
    return { lib, ...built }
  }

  async function modelOf(id) {
    const { models } = await collection()
    const model = models.find((m) => m.id === id)
    if (model === undefined) throw llmError('UNKNOWN_MODEL', `forge-kimi has no model "${id}"`)
    return model
  }

  function modelInfo(provider, model) {
    return {
      provider, id: model.id, name: model.name, inputModalities: [...model.input],
      context: { contextWindow: model.contextWindow },
      ...reasoningInfo(model, undefined),
      ...conversationUpdates(model),
    }
  }

  async function resolveKey(ref) {
    const credentials = env.credentials()
    const resolved = credentials === undefined ? undefined : await credentials.resolve(ref)
    const value = typeof resolved === 'string' ? resolved : resolved?.value
    if (typeof value !== 'string' || value.length === 0) throw llmError('MISSING_CREDENTIAL', `forge-kimi: credential ${ref} has no value`)
    return value
  }

  async function* stream(options) {
    if (options.stop !== undefined) throw llmError('UNSUPPORTED_OPTION', 'forge-kimi does not support GenerateOptions.stop')
    const { lib, collection: coll } = await collection()
    const model = await modelOf(options.model)
    const updates = conversationUpdates(model)
    const reasoning = resolveReasoningLevel(model, options.reasoningEffort)
    const degraded = []
    const context = toPiContext(options, updates.systemPromptUpdate === 'in-history', (reason) => degraded.push(reason))
    const call = { n: ++seq, by: label, sessionId: options.sessionId ?? null, purpose: options.purpose ?? null, model: options.model, startedAt: Date.now(), attempts: [], degraded, outcome: null }
    calls.push(call)
    const tried = new Set()
    for (;;) {
      if (options.signal?.aborted) {
        call.outcome = 'aborted-before-send'
        throw llmError('ABORTED', 'forge-kimi: aborted by caller before sending')
      }
      const keyId = pool.current()
      if (tried.has(keyId)) { call.outcome = 'no-untried-key'; throw llmError('ACCOUNT_QUOTA', 'forge-kimi: every key in the pool failed before output') }
      tried.add(keyId)
      const ref = config.keys.find((k) => k.id === keyId).ref
      const apiKey = await resolveKey(ref)
      const attempt = { key: keyId, at: Date.now(), status: null, responseHeaders: null, outcome: null }
      call.attempts.push(attempt)
      const consumer = new AbortController()
      const signal = options.signal === undefined ? consumer.signal : AbortSignal.any([options.signal, consumer.signal])
      const observer = config.observeFetch
        ? (url, init) => globalThis.fetch(url, init).then((res) => {
          attempt.status = res.status
          attempt.responseHeaders = { 'retry-after': res.headers.get('retry-after'), 'content-type': res.headers.get('content-type') }
          return res
        })
        : undefined
      const events = coll.streamSimple(model, context, {
        apiKey,
        maxRetries: 0,
        signal,
        ...(reasoning === undefined || reasoning === 'off' ? {} : { reasoning }),
        ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
        ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
        ...(options.sessionId === undefined ? {} : { sessionId: String(options.sessionId) }),
        ...(observer === undefined ? {} : { fetch: observer }),
      })
      const chunks = toStreamChunks(events, { contextWindow: model.contextWindow, callerSignal: options.signal, requestedModel: model.id, isContextOverflow: lib.isContextOverflow })
      const held = []
      let emitted = false
      let resend = false
      let exhausted = false
      try {
        for await (const chunk of chunks) {
          if (!emitted) {
            if (chunk.type === 'usage') { held.push(chunk); continue }
            if (chunk.type === 'finish') {
              if (chunk.reason.kind === 'error') {
                const decision = classifyKimiFailure(chunk.reason.failure.message, attempt.status)
                attempt.outcome = 'failed-before-output'
                attempt.failure = chunk.reason.failure
                attempt.decision = decision
                if (decision.action === 'switch') {
                  attempt.switch = pool.switchFrom(keyId, decision.why, tried)
                  if (attempt.switch.current !== keyId && !tried.has(attempt.switch.current)) { resend = true; break }
                }
              } else {
                attempt.outcome = chunk.reason.kind === 'aborted' ? 'aborted-before-output' : `finish-${chunk.reason.kind}-before-output`
              }
              call.outcome = attempt.outcome
              for (const h of held) yield h
              yield chunk
              exhausted = true
              return
            }
            emitted = true
            attempt.firstOutputAt = Date.now()
            for (const h of held) yield h
            held.length = 0
          }
          if (chunk.type === 'finish') {
            if (chunk.reason.kind === 'error') {
              const decision = classifyKimiFailure(chunk.reason.failure.message, attempt.status)
              attempt.outcome = 'failed-after-output'
              attempt.failure = chunk.reason.failure
              attempt.decision = decision
              if (decision.action === 'switch') attempt.switch = pool.switchFrom(keyId, `${decision.why}-after-output`, tried)
            } else {
              attempt.outcome = chunk.reason.kind === 'aborted' ? 'aborted-after-output' : 'ok'
            }
            call.outcome = attempt.outcome
          }
          yield chunk
        }
        exhausted = true
      } finally {
        if (!exhausted && !resend) consumer.abort('forge-kimi stream consumer stopped')
      }
      if (!resend) return
      log(`forge-kimi: ${keyId} failed before output (${attempt.decision.why}), resending with ${pool.current()} in the same stream() call`)
    }
  }

  const adapter = {
    providerInfo(provider) { return { id: provider, name: 'Kimi (forge, via pi)' } },
    providerRetryPolicy() { return RETRY_POLICY },
    imageRequestPricing() { return undefined },
    imageRequestTarget(_p, _m, image) { return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes } },
    async listModels(provider) {
      const { models } = await collection()
      return models.map((m) => ({ provider, id: m.id, name: m.name, inputModalities: [...m.input] }))
    },
    async resolveModel(provider, model) { return modelInfo(provider, await modelOf(model)) },
    async prepareCall(provider, model) {
      const info = modelInfo(provider, await modelOf(model))
      return { model: info, stream: (request) => stream(request) }
    },
    stream(request) { return stream(request) },
  }

  return {
    route: ROUTE,
    adapter,
    pool,
    calls,
    config,
    configure(next) { Object.assign(config, next); return { ...config } },
    reset() { calls.length = 0 },
    /** 这份 pi 库在哪、报什么标识（不加任何设置时）。 */
    async piInfo() {
      const lib = await pi()
      return { resolvedFrom: lib.resolvedFrom, version: lib.version, defaultUserAgent: lib.formatUserAgent(undefined) }
    },
    /** 载入的 pi 模块对象本身（kpi-load 用来比是不是同一份）。 */
    async piModules() { return (await pi()).namespaces },
    /** 不给 apiKey 直接经同一个 pi 集合发：应当报错、不去读进程环境里的 KIMI_API_KEY、上游收不到请求。 */
    async sendWithoutKey(modelId = 'kimi-for-coding') {
      const { collection: coll } = await collection()
      const model = await modelOf(modelId)
      const events = coll.streamSimple(model, { messages: [{ role: 'user', content: 'no key', timestamp: 0 }] }, { maxRetries: 0 })
      const seen = []
      for await (const event of events) seen.push({ type: event.type, ...(event.type === 'error' ? { errorMessage: event.error.errorMessage, stopReason: event.error.stopReason } : {}) })
      return seen
    },
  }
}
