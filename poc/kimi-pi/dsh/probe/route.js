// route.js：探针路由 forge-kimi，包一层 DSH 自己的 pi 适配器。
//
// 请求由 DSH 的 PiAiAdapter（@deepseek-ai/dsh-llm-pi-ai，DSH 安装里那份，经 peerDependencies 拿到）发出：
//   - 每一次尝试 new 一个 PiAiAdapter，resolveApiKey 只返回这一次选好的 key（构造参数是 DSH 公开导出的 PiAiAdapterOptions）；
//   - 它要的 ResolvedPiAiProviderProfile 由这里手拼（DSH 不导出 resolveProfiles），pi 的提供方用 DSH 安装里那份 pi-ai 的 kimiCodingProvider()，
//     模型的 provider 改成路由名、baseUrl 改成配置的地址——与 DSH 给不加 models 设置的 kimi-coding 路由拼出来的模型相同；
//   - 本文件不写任何请求头、不传 identity、不传 prepareHeaders：线上的 User-Agent 是 DSH 的适配器自己盖的（attributionHeaders()）。
//   - 可选的「只旁观的 fetch」：经手拼的 pi 提供方塞进 pi-ai 的请求选项，只读回应的状态码与 retry-after，不改请求。
// 出内容之前：DSH 的适配器把失败翻成 usage + finish{error}，这里扣下不交；只有明确的额度用尽（且自动切换开着）才换当前号、
// 在同一次 stream() 里用新 key 再调一次；别的失败（限并发、上游忙、401、403、服务端、传输、超时……）原样交给 DSH，当前号不动。
// 出内容之后：一律原样交出；额度用尽且自动切换开着时只换当前号，不重发。
//
// 探针用，不是本模块的代码：选号是两行的小池子，不是 core/selection.js。
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { kimiCodingProvider } from '@earendil-works/pi-ai/providers/kimi-coding'

export const ROUTE = 'forge-kimi'
/** 模型选择器里显示的名字（主人 2026-12-05：就叫 forge-kimi）。 */
export const DISPLAY_NAME = 'forge-kimi'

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

/** 空凭据库：pi 的 Models 读不到任何存着的凭据（也就用不上 pi 里 Kimi 的 OAuth）。 */
const EMPTY_STORE = Object.freeze({ read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} })
/** 环境查询一律答「没有」：resolveApiKey 万一给了 undefined，pi 也不会去读进程环境里的 KIMI_API_KEY。 */
const NO_AMBIENT = Object.freeze({ env: async () => undefined, fileExists: async () => false })
const AUTH = Object.freeze({ credentials: EMPTY_STORE, authContext: NO_AMBIENT })

/**
 * ResolvedPiAiProviderProfile 里 DSH 自己会补上的缺省值（照抄 DSH 0.2.3-alpha.2 的
 * packages/llm/llm-pi-ai/src/config.ts:47-72；resolveProfiles 不导出，只能手抄）。
 */
const PROFILE_DEFAULTS = Object.freeze({
  maxRequestImageBytes: 20 * 1024 * 1024,
  maxRequestImages: 50,
  imageOffloadCountQuantum: 10,
  requestImageBudgetCount: 20,
  requestImagePixelBudget: 2048 * 2048,
})
const DEFAULT_IDLE_MS = 300_000

/** Kimi 的额度用尽：429 + exceeded_current_quota_error（type 或 code 字段），或 403/429 带这几句原文；200 之后流里报的只看原文。 */
const QUOTA_MARKER = 'exceeded_current_quota_error'
const QUOTA_TEXT = /You've reached your (?:5-hour|weekly(?: \(7-day\))?|monthly) usage limit|Your credit balance is insufficient/i

/**
 * 从 DSH 的适配器交来的失败（finish.reason.failure）认「明确的额度用尽」。DSH 的 failure 只有 message 与 code，
 * 状态码只在 message 开头（"429: {…}" 或 "429 原文"），没有 retry-after。
 * @param {{ message?: string, code?: string }} failure
 */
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

/** 抛出的错误原样描述（自有的 code / failure 两个数据属性是 DSH 认的）。 */
function describeThrown(error) {
  const own = (k) => { try { const d = Object.getOwnPropertyDescriptor(error, k); return d && 'value' in d ? d.value : undefined } catch { return undefined } }
  return {
    name: error?.name ?? null,
    constructor: error?.constructor?.name ?? null,
    code: own('code') ?? null,
    failure: own('failure') ?? null,
    message: String(error?.message ?? error),
  }
}

/** 本探针自己抛的错：普通 Error，带自有的 code 与 failure（DSH 的 normalizeLlmFailure 认这两个自有属性）。 */
function coded(code, message) {
  const error = new Error(message)
  error.code = code
  error.failure = { message, code }
  return error
}

/** 块的摘要（记在尝试里，看 DSH 的适配器交来了什么）。finish 的 reason 原样留。 */
function summarize(chunk) {
  if (chunk.type === 'finish') return { type: 'finish', reason: chunk.reason, failureFields: chunk.reason?.failure === undefined ? null : Object.keys(chunk.reason.failure), hasReplayState: chunk.replayState !== undefined }
  if (chunk.type === 'usage') return { type: 'usage', usage: chunk.usage }
  if (chunk.type === 'block-start') return { type: chunk.type, index: chunk.index, blockType: chunk.blockType }
  if (chunk.type === 'block-end') return { type: chunk.type, index: chunk.index, blockType: chunk.block?.type }
  return { type: chunk.type, index: chunk.index }
}

/** 盘上的「当前号」：每次请求现读；换号写临时文件再 rename。另记额度用尽与 key 被拒（给面板看的那种标记）。 */
function createPool(getConfig, label) {
  const read = () => {
    const { stateFile, keys } = getConfig()
    try {
      const value = JSON.parse(readFileSync(stateFile, 'utf8'))
      if (keys.some((k) => k.id === value.current)) return { switches: [], marks: [], ...value }
    } catch { /* 没有文件：第一把 */ }
    return { current: keys[0].id, switches: [], marks: [] }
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
      write({ ...value, current: id, switches: [...value.switches, { from: value.current, to: id, why, at: new Date().toISOString(), by: label }] })
    },
    mark(id, what, detail) {
      const value = read()
      const entry = { key: id, what, status: detail?.status ?? null, at: new Date().toISOString(), by: label }
      write({ ...value, marks: [...value.marks, entry] })
      return entry
    },
    /** 从 from 换到下一把（tried 里的不选）；写前重读，别人已经换过就不动。 */
    switchFrom(from, why, tried) {
      const { keys } = getConfig()
      const value = read()
      if (value.current !== from) return { switched: false, current: value.current, reason: 'already-switched' }
      const next = keys.find((k) => k.id !== from && !tried.has(k.id))
      if (next === undefined) return { switched: false, current: from, reason: 'pool-exhausted' }
      write({ ...value, current: next.id, switches: [...value.switches, { from, to: next.id, why, at: new Date().toISOString(), by: label }] })
      return { switched: true, current: next.id }
    },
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
    stateFile: join(env.dshHome ?? process.env.DSH_HOME ?? '.', 'forge-kimi-dsh-probe', 'current.json'),
    /** 自动切换：缺省关（主人 2026-12-05）。实验要测换号时显式打开。 */
    autoSwitch: process.env.FORGE_KIMI_AUTO_SWITCH === '1',
    retryPolicy: process.env.FORGE_KIMI_RETRY === 'module' ? MODULE_RETRY_POLICY : ZERO_RETRY_POLICY,
    streamIdleTimeoutMs: Number(process.env.FORGE_KIMI_IDLE_MS ?? DEFAULT_IDLE_MS),
    observeFetch: process.env.FORGE_KIMI_OBSERVE_FETCH !== '0',
    /** 回放状态外面包一层 key 标识，换了 key 就不还给 DSH 的适配器（02 §4.1 的做法；缺省关，实验里开着看效果）。 */
    replayKeyBinding: false,
  }
  const pool = createPool(() => config, label)
  const calls = []
  let seq = 0
  let kimiCache = null // { baseUrl, kimi, models }
  let catalogCache = null // { baseUrl, adapter }

  /** DSH 安装里那份 pi-ai 的 Kimi 提供方与它的模型目录（地址换成配置的、provider 换成路由名）。 */
  function kimiFor(baseUrl) {
    if (kimiCache?.baseUrl === baseUrl) return kimiCache
    const kimi = kimiCodingProvider()
    const models = kimi.getModels().map((m) => ({ ...m, provider: ROUTE, baseUrl }))
    kimiCache = { baseUrl, kimi, models }
    return kimiCache
  }

  /** 手拼的 pi 提供方（DSH 给 kimi-coding 拼的是 reuseCatalogProvider，这里照那个样子，只是 auth 只留 apiKey 一种）。 */
  function piProviderFor(baseUrl, fetch) {
    const { kimi, models } = kimiFor(baseUrl)
    const withFetch = (o) => (fetch === undefined ? o : { ...o, fetch })
    return {
      id: ROUTE,
      name: DISPLAY_NAME,
      baseUrl,
      auth: { apiKey: kimi.auth.apiKey },
      getModels: () => models,
      stream: (m, c, o) => kimi.stream(m, c, withFetch(o)),
      streamSimple: (m, c, o) => kimi.streamSimple(m, c, withFetch(o)),
    }
  }

  /** 手拼的 ResolvedPiAiProviderProfile：DSH 对不加别的设置的路由解析出来的那些字段。不设 headers、cacheRetention、reasoning、transport、timeoutMs。 */
  function profileFor(piProvider) {
    return {
      provider: ROUTE,
      displayName: DISPLAY_NAME,
      ...PROFILE_DEFAULTS,
      streamIdleTimeoutMs: config.streamIdleTimeoutMs,
      retryPolicy: config.retryPolicy,
      piProvider,
      modelErrors: new Map(),
      configuredMaxTokens: new Map(),
    }
  }

  /** 列模型、解析模型信息用的那一个内层适配器（与 key 无关）。 */
  function catalogAdapter() {
    if (catalogCache?.baseUrl === config.baseUrl) return catalogCache.adapter
    const profiles = new Map([[ROUTE, profileFor(piProviderFor(config.baseUrl))]])
    const adapter = new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => undefined, auth: AUTH })
    catalogCache = { baseUrl: config.baseUrl, adapter }
    return adapter
  }

  /** 一次尝试用的内层适配器：resolveApiKey 只给这一次选好的 key。 */
  function attemptAdapter(apiKey, attempt) {
    const observer = config.observeFetch
      ? (url, init) => globalThis.fetch(url, init).then((res) => {
        attempt.observed = { status: res.status, retryAfter: res.headers.get('retry-after'), contentType: res.headers.get('content-type') }
        return res
      })
      : undefined
    const profiles = new Map([[ROUTE, profileFor(piProviderFor(config.baseUrl, observer))]])
    return new PiAiAdapter({
      profiles: () => profiles,
      resolveApiKey: async () => apiKey,
      auth: AUTH,
      onReplayDegrade: (d) => attempt.replayDegraded.push(d.reason),
    })
  }

  async function resolveKey(ref) {
    const credentials = env.credentials()
    const resolved = credentials === undefined ? undefined : await credentials.resolve(ref)
    const value = typeof resolved === 'string' ? resolved : resolved?.value
    if (typeof value !== 'string' || value.length === 0) throw coded('MISSING_CREDENTIAL', `forge-kimi: credential ${ref} has no value`)
    return value
  }

  // ── 回放状态带 key 标识（可选）──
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
      if (response.forgeKimiKey === keyId) {
        return { ...message, source: { ...message.source, replayState: { response: response.inner, ...(state.blocks === undefined ? {} : { blocks: state.blocks }) } } }
      }
      attempt.replayDropped.push({ messageId: message.id ?? null, producedBy: response.forgeKimiKey })
      const { replayState: _dropped, ...source } = message.source
      return { ...message, source }
    })
    return changed ? { ...options, messages } : options
  }

  async function* stream(options) {
    const call = {
      n: ++seq, by: label, sessionId: options.sessionId ?? null, purpose: options.purpose ?? null, model: options.model,
      reasoningEffort: options.reasoningEffort ?? null, autoSwitch: config.autoSwitch, startedAt: Date.now(), attempts: [], outcome: null,
    }
    calls.push(call)
    const tried = new Set()
    for (;;) {
      if (options.signal?.aborted) {
        call.outcome = 'aborted-before-send'
        throw coded('ABORTED', 'forge-kimi: aborted by caller before sending')
      }
      const keyId = pool.current()
      tried.add(keyId)
      const attempt = {
        key: keyId, at: Date.now(), received: [], thrown: null, observed: null, decision: null, mark: null, switch: null, outcome: null,
        yielded: 0, yieldedSameObjects: true, replayDegraded: [], replayDropped: [],
      }
      call.attempts.push(attempt)
      let apiKey
      try {
        apiKey = await resolveKey(config.keys.find((k) => k.id === keyId).ref)
      } catch (error) {
        attempt.thrown = describeThrown(error)
        attempt.outcome = call.outcome = 'no-key'
        throw error
      }
      const inner = attemptAdapter(apiKey, attempt)
      const held = []
      let emitted = false
      let resend = false
      const pass = (chunk) => {
        const out = wrapReplay(chunk, keyId)
        attempt.yielded += 1
        if (out !== chunk) attempt.yieldedSameObjects = false
        return out
      }
      try {
        for await (const chunk of inner.stream(historyFor(options, keyId, attempt))) {
          attempt.received.push(summarize(chunk))
          if (!emitted) {
            if (chunk.type === 'usage') { held.push(chunk); continue }
            if (chunk.type === 'finish') {
              if (chunk.reason.kind === 'error') {
                const decision = classifyFailure(chunk.reason.failure)
                attempt.decision = decision
                if (decision.kind === 'quota') {
                  attempt.mark = pool.mark(keyId, 'quota', decision)
                  if (config.autoSwitch) {
                    attempt.switch = pool.switchFrom(keyId, 'quota', tried)
                    if (attempt.switch.switched) { attempt.outcome = 'quota-before-output-switched'; resend = true; break }
                  }
                } else if (decision.kind === 'key-rejected') {
                  attempt.mark = pool.mark(keyId, 'key-rejected', decision)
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
                attempt.mark = pool.mark(keyId, 'quota-after-output', decision)
                if (config.autoSwitch) attempt.switch = pool.switchFrom(keyId, 'quota-after-output', tried)
              } else if (decision.kind === 'key-rejected') {
                attempt.mark = pool.mark(keyId, 'key-rejected', decision)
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
      }
      if (!resend) { call.outcome ??= 'ended-without-finish'; return }
      log(`forge-kimi: ${keyId} quota before output, resending with ${pool.current()} in the same stream() call`)
    }
  }

  const adapter = {
    providerInfo(provider) { return { id: provider, name: DISPLAY_NAME } },
    providerRetryPolicy() { return config.retryPolicy },
    imageRequestPricing(provider, model) { return catalogAdapter().imageRequestPricing(provider, model) },
    imageRequestTarget(provider, model, image) { return catalogAdapter().imageRequestTarget(provider, model, image) },
    async listModels(provider) {
      // 和 DSH 的适配器一样：当前号解析不出 key 时不列模型。
      try { await resolveKey(config.keys.find((k) => k.id === pool.current()).ref) } catch { return [] }
      return catalogAdapter().listModels(provider)
    },
    resolveModel(provider, model, signal) { return catalogAdapter().resolveModel(provider, model, signal) },
    async prepareCall(provider, model, signal) {
      const info = await catalogAdapter().resolveModel(provider, model, signal)
      return { model: info, stream: (request) => stream(request) }
    },
    stream(request) { return stream(request) },
  }

  /** 载入自查（不联网）：导出在、构造参数收、手拼的 profile 收；经一个罐头 fetch 跑一次完整的 stream()，看块序列与线上头。 */
  async function selfCheck() {
    const out = { checkedAt: new Date().toISOString() }
    const methods = ['stream', 'prepareCall', 'listModels', 'resolveModel', 'providerInfo', 'providerRetryPolicy', 'imageRequestTarget']
    out.exportShape = typeof PiAiAdapter === 'function' && methods.every((m) => typeof PiAiAdapter.prototype[m] === 'function')
    try {
      const pkg = (await import('@deepseek-ai/dsh-llm-pi-ai/package.json', { with: { type: 'json' } })).default
      out.dshPiVersion = pkg.version
      out.dshPiDependsOnPi = pkg.dependencies?.['@earendil-works/pi-ai'] ?? null
    } catch (error) { out.dshPiVersion = { error: String(error?.message ?? error) } }
    out.resolved = {
      dshPi: import.meta.resolve('@deepseek-ai/dsh-llm-pi-ai'),
      piKimi: import.meta.resolve('@earendil-works/pi-ai/providers/kimi-coding'),
    }
    const nm = (u) => u.slice(0, u.lastIndexOf('/node_modules/') + '/node_modules/'.length)
    out.sameNodeModulesRoot = nm(out.resolved.dshPi) === nm(out.resolved.piKimi)
    const seen = {}
    const chunk = (choice) => ({ id: 'self-check', object: 'chat.completion.chunk', created: 0, model: 'kimi-for-coding', choices: [{ index: 0, ...choice }] })
    const sse = [
      chunk({ delta: { role: 'assistant', content: '' }, finish_reason: null }),
      chunk({ delta: { content: 'self-check ok' }, finish_reason: null }),
      chunk({ delta: {}, finish_reason: 'stop', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
    ].map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
    const canned = async (url, init) => {
      const headers = new Headers(init?.headers)
      seen.url = String(url)
      seen.headerNames = [...headers.keys()]
      seen.userAgent = headers.get('user-agent')
      seen.authorizationIsSelfCheckKey = headers.get('authorization') === 'Bearer sk-kimi-FAKE-self-check'
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    try {
      const profiles = new Map([[ROUTE, profileFor(piProviderFor('http://self-check.invalid/coding/v1', canned))]])
      const inner = new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => 'sk-kimi-FAKE-self-check', auth: AUTH })
      const chunks = []
      for await (const c of inner.stream({ provider: ROUTE, model: 'kimi-for-coding', messages: [{ role: 'user', content: [{ type: 'text', text: 'self-check' }] }] })) chunks.push(c)
      out.chunkTypes = chunks.map((c) => c.type)
      out.finish = chunks.at(-1)?.reason ?? null
      out.text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
      out.wire = seen
    } catch (error) {
      out.dryRunError = describeThrown(error)
    }
    out.ok = out.exportShape === true && out.sameNodeModulesRoot === true && out.finish?.kind === 'stop' && out.text === 'self-check ok'
      && typeof seen.userAgent === 'string' && seen.userAgent.startsWith('deepseek-harness/') && seen.authorizationIsSelfCheckKey === true
    return out
  }

  return {
    route: ROUTE,
    adapter,
    pool,
    calls,
    config,
    configure(next) { Object.assign(config, next); catalogCache = null; return { ...config } },
    reset() { calls.length = 0 },
    selfCheck,
    /** 载到的模块对象本身（kd-load 拿来和 DSH 自己用的比是不是同一个）。 */
    modules: { PiAiAdapter, kimiCodingProvider },
    /** 内层适配器的 resolveApiKey 给 undefined 时（本探针自己不会这样做）：pi 应当报「没配置」、不去读进程环境里的 KIMI_API_KEY。 */
    async innerWithoutKey(modelId = 'kimi-for-coding') {
      const profiles = new Map([[ROUTE, profileFor(piProviderFor(config.baseUrl))]])
      const inner = new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => undefined, auth: AUTH })
      const out = []
      try {
        for await (const c of inner.stream({ provider: ROUTE, model: modelId, messages: [{ role: 'user', content: [{ type: 'text', text: 'no key' }] }] })) out.push(summarize(c))
      } catch (error) { out.push({ thrown: describeThrown(error) }) }
      return out
    },
  }
}
