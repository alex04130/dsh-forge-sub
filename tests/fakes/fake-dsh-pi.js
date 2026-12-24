// @ts-check
// 假的 DSH 模块对象（kimi-key-route-plan 第 5 节「假的 DSH 模块对象」）：给 providers/kimi/dsh-pi.js 在 node --test 里用，不连任何地方。
// FakePiAiAdapter 照 DSH 0.2.3-alpha.2 的 PiAiAdapter 在 3.8「按池复用另靠的」R1–R11 里写到的时序，只做那些：
//   - 构造时只存下构造参数，把自己记进实例表（测试据此拿到实例与构造参数，模拟外层写错；产品代码拿不到）；
//   - stream(options) 同步调 profiles()、按 Map 的身份认快照，回一个异步生成器；函数体在第一个 await 之前同步调 resolveApiKey，
//     之后调 profile 里提供方的 streamSimple(model, context, { apiKey, maxRetries: 0, headers: { 'user-agent': … }, signal })，
//     把 pi 的事件翻成 DSH 形状的块（失败交 usage 加 finish{error}），finally 里中止自己的控制器；onReplayDegrade 在函数体里同步调；
//   - listModels 在 Promise.resolve().then 里要 key；resolveModel 不要 key、不发请求。
// fakeKimiCodingProvider() 照 pi-ai 提供方的形状：六个模型（带 input: ['text', 'image']），auth 带 apiKey 与 oauth；
// streamSimple 在被调时起一个分离的 async 任务，任务里调 options.fetch，事件用 promise 等待者交付（不用 EventEmitter）。
// 每次 stream / listModels / resolveModel 取快照时记下 AsyncLocalStorage.snapshot()（frames），测试拿它在那一刻的环境里调东西。
// 坏变体（createFakeDshPi 的选项）各模拟一种 DSH 或 pi-ai 变了、或写错了的样子，看 dsh-pi.js 的规矩与载入自查拦不拦得住。
// 线上的样子（失败的 message 与 code）照 tests/fixtures/kimi/0.2.3-alpha.2_1.6.0/dsh-failures.json 里 DSH 真交来的拼：「<状态码>: <error 对象的 JSON>」、
// 「<状态码>: <整个正文的 JSON>」、「<状态码> <原文>」，流里报的只剩原文；码照 DSH 的 classifyPiAiError 的几条。
import { AsyncLocalStorage } from 'node:async_hooks'
import DSH_MODELS from '../fixtures/kimi/0.2.3-alpha.2_1.6.0/dsh-models.json' with { type: 'json' }

/** @import { InnerChunk } from '../../types/kimi-route.js' */
/** @import { DshPiAdapterOptions, DshPiLoaded, DshPiParts, DshPiProfile, PiModel, PiProvider, PiStreamOptions } from '../../types/kimi-route.js' */

/**
 * @typedef {{
 *   awaitBeforeKey?: boolean,
 *   keyTwice?: boolean,
 *   keyAtConstruction?: boolean,
 *   throwInStream?: boolean,
 *   listModelsNoKey?: boolean,
 *   fetchInResolveModel?: boolean,
 *   ignoreFetch?: boolean,
 *   swapAuthorization?: string,
 *   sharedPump?: 'global' | 'per-key',
 *   retryOnce?: boolean,
 *   passFetch?: (url: string | URL | Request, init?: RequestInit) => Promise<Response>,
 *   hang?: number,
 *   failureFields?: Record<string, unknown>,
 *   hooks?: { resolveModel?: () => Promise<void> | void },
 * }} FakeDshPiOptions
 *   坏变体：awaitBeforeKey resolveApiKey 之前多一个 await；keyTwice 在同一步里同步调两次 resolveApiKey；keyAtConstruction 构造时就要 key；
 *   throwInStream stream() 在 profiles() 之后同步抛错；listModelsNoKey listModels 不要 key；fetchInResolveModel resolveModel 里发请求；
 *   ignoreFetch 提供方不用 options.fetch（用 globalThis.fetch）；swapAuthorization 发请求时 authorization 换成这把 key；
 *   sharedPump 提供方共用一个泵（global：整个提供方一个；per-key：同一把 key 一个），第一个请求起一个长活的循环，之后的请求排队由它发；
 *   retryOnce 回非 2xx 时再发一次（像 SDK 重试）；passFetch DSH 在交给提供方的请求选项里放了它自己的这个 fetch；hang 提供方的第一个请求先睡这么多毫秒再发（载入自查的时限用；之后的不睡）。
 *   failureFields：finish{error} 的 failure 在 message、code 之外再并进这几项（DSH 0.3 的 pi 适配器多带 status、providerRetryAfterMs、
 *   requestId 的样子，或多一个不认识的键；载入自查第 6 条用）。
 *   hooks.resolveModel：resolveModel 在目录上下文里、回结果之前调它并等它（测试在那一刻的环境里探东西）。
 * @typedef {{ op: 'stream' | 'listModels' | 'resolveModel', run: <R>(fn: () => R) => R }} FakeFrame
 * @typedef {{ stream: number, resolveApiKey: number, listModels: number, resolveModel: number }} FakeCalls
 * @typedef {{ type: string, [key: string]: any }} PiEvent
 * @typedef {PiProvider & { auth: { apiKey: unknown, oauth: unknown }, requests: number, optionsSeen: PiStreamOptions[] }} FakeKimiProvider
 *   requests：发出过几个请求（调过几次 fetch 之前的那一步）；optionsSeen：stream / streamSimple 收到的选项（同一个对象），按先后。
 */

export const FAKE_UA = 'deepseek-harness/0.0.0-fake (+fake) dsh-profile/test'
export const FAKE_VERSIONS = Object.freeze({ dshPi: '0.2.3-alpha.2', piAi: '1.6.0' })
/** 假提供方自己的地址：.invalid 永远解析不了；测试总给 baseUrl，罐头 fetch 也从不连它。 */
export const FAKE_BASE_URL = 'https://fake-kimi.invalid/coding/v1'
const ZERO_USAGE = Object.freeze({ inputTokens: 0, outputTokens: 0, totalTokens: 0 })

/** 带自有 code、failure 的错误（同 DSH 的 LlmError 被认的样子）。 @param {string} code @param {string} message */
export function fakeLlmError(code, message) {
  const error = new Error(message)
  error.name = 'LlmError'
  Object.defineProperty(error, 'code', { value: code, enumerable: true })
  Object.defineProperty(error, 'failure', { value: Object.freeze({ message, code }), enumerable: true })
  return error
}

/** DSH 的 classifyPiAiError 里与夹具有关的几条（L/llm-pi-ai/src/stream.ts:49-76）。 @param {string} message */
function classify(message) {
  const status = /^[45]\d\d\b/.exec(message)?.[0] ?? message
  if (/\b(?:401|403)\b/.test(status)) return 'AUTH'
  if (/\b429\b/.test(status) || /rate.?limit/i.test(message)) return 'RATE_LIMIT'
  if (/\b(?:400|413)\b/.test(status) || /invalid.?request/i.test(message)) return 'INVALID_REQUEST'
  if (/\b5\d\d\b/.test(status)) return 'SERVER'
  if (/stream ended (?:before|without)\b/i.test(message)) return 'TRANSPORT'
  if (/\b(?:network|connection|socket|fetch)\b|\bterminated\b/i.test(message)) return 'TRANSPORT'
  return 'PI_AI_ERROR'
}

/** pi-ai 的事件流：生产者兑现消费者在等的 promise（PI/dist/utils/event-stream.js 的写法，不用 EventEmitter）。 */
class FakeEventStream {
  /** @type {PiEvent[]} */
  #queue = []
  /** @type {Array<(result: IteratorResult<PiEvent>) => void>} */
  #waiting = []
  #done = false
  /** @param {PiEvent} event */
  push(event) {
    if (this.#done) return
    const waiter = this.#waiting.shift()
    if (waiter === undefined) this.#queue.push(event)
    else waiter({ value: event, done: false })
  }
  end() {
    this.#done = true
    for (const waiter of this.#waiting.splice(0)) waiter({ value: undefined, done: true })
  }
  /** @returns {AsyncIterator<PiEvent>} */
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        const event = this.#queue.shift()
        if (event !== undefined) return Promise.resolve({ value: event, done: false })
        if (this.#done) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => { this.#waiting.push(resolve) })
      },
      return: () => Promise.resolve({ value: undefined, done: true }),
    }
  }
}

/** 一个非 2xx 回应在 pi-ai 里的 message。 @param {number} status @param {string} text */
function httpMessage(status, text) {
  /** @type {unknown} */
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return status + ' ' + text
  }
  const inner = typeof body === 'object' && body !== null && 'error' in body ? /** @type {{ error: unknown }} */ (body).error : body
  return status + ': ' + JSON.stringify(inner)
}

/** 一个被接住的错误在 pi-ai 里的 message：带 cause 的照 undici 的样子拼。 @param {unknown} error */
function errorMessage(error) {
  if (!(error instanceof Error)) return String(error)
  const cause = /** @type {{ message?: unknown, code?: unknown } | undefined} */ (error.cause)
  if (cause !== undefined && typeof cause.message === 'string') return error.message + ': ' + cause.message + (typeof cause.code === 'string' ? ' (' + cause.code + ')' : '')
  return error.message
}

/** @param {unknown} value @returns {value is Record<string, any>} */
const isRecord = (value) => typeof value === 'object' && value !== null

/**
 * 读一段 SSE 正文，每个 data 交给 onData；[DONE] 就停。
 * @param {Response} response @param {(data: Record<string, any>) => void} onData
 */
async function readSse(response, onData) {
  if (response.body === null) return
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return
    buffer += decoder.decode(value, { stream: true })
    let cut
    while ((cut = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, cut)
      buffer = buffer.slice(cut + 2)
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data: ')) continue
        const data = line.slice(6)
        if (data === '[DONE]') {
          void reader.cancel().catch(() => {})
          return
        }
        onData(JSON.parse(data))
      }
    }
  }
}

/**
 * 假的 pi-ai Kimi 提供方。
 * @param {FakeDshPiOptions} variant
 * @returns {FakeKimiProvider}
 */
function makeKimiProvider(variant) {
  const models = DSH_MODELS.models.map((entry) => ({
    id: entry.id, name: entry.name, provider: 'kimi-coding', baseUrl: FAKE_BASE_URL, api: 'openai-completions',
    input: ['text', 'image'], reasoning: true, contextWindow: 262144, maxTokens: 32768,
  }))
  /** hang：只让第一个请求睡。 */
  let hangFirst = variant.hang
  /** @typedef {{ queue: Array<() => Promise<void>>, wake: (() => void) | null }} Pump */
  /** @type {Map<string, Pump>} */
  const pumps = new Map()
  /** @param {Pump} pump */
  const runPump = async (pump) => {
    for (;;) {
      const job = pump.queue.shift()
      if (job === undefined) {
        await new Promise((resolve) => { pump.wake = () => resolve(undefined) })
        pump.wake = null
        continue
      }
      void job()
    }
  }
  /** 第一个请求起泵（在它自己的环境里），之后的排队由泵发。 @param {string} key @param {() => Promise<void>} job */
  const enqueue = (key, job) => {
    const pump = pumps.get(key)
    if (pump === undefined) {
      const created = { queue: [job], wake: null }
      pumps.set(key, created)
      void runPump(created)
      return
    }
    pump.queue.push(job)
    pump.wake?.()
  }

  /** @type {FakeKimiProvider} */
  const provider = {
    id: 'kimi-coding',
    name: 'Kimi For Coding',
    baseUrl: FAKE_BASE_URL,
    auth: { apiKey: { kind: 'fake-env-api-key', env: ['KIMI_API_KEY'] }, oauth: { kind: 'fake-oauth', name: 'Kimi Code (subscription)' } },
    requests: 0,
    optionsSeen: [],
    getModels: () => models.map((model) => ({ ...model, input: [...model.input] })),
    stream: (model, context, options) => provider.streamSimple(model, context, options),
    streamSimple: (model, context, options) => {
      provider.optionsSeen.push(options)
      const events = new FakeEventStream()
      const job = () => request(model, /** @type {{ messages?: unknown }} */ (context), options, events)
      if (variant.sharedPump === undefined) void job()
      else enqueue(variant.sharedPump === 'global' ? '*' : String(options.apiKey), job)
      return events
    },
  }

  /**
   * 一个请求：调 fetch，把回应翻成 pi 的事件。和 pi-ai 一样从不抛，失败都是 error 事件。
   * @param {PiModel} model @param {{ messages?: unknown }} context @param {PiStreamOptions} options @param {FakeEventStream} events
   */
  async function request(model, context, options, events) {
    const signal = options.signal instanceof AbortSignal ? options.signal : undefined
    const output = { role: 'assistant', content: /** @type {Array<{ type: 'text', text: string }>} */ ([]), usage: /** @type {{ inputTokens: number, outputTokens: number, totalTokens: number }} */ ({ ...ZERO_USAGE }), stopReason: 'stop', errorMessage: /** @type {string | undefined} */ (undefined), model: model.id }
    try {
      if (hangFirst !== undefined) {
        const ms = hangFirst
        hangFirst = undefined
        await new Promise((resolve) => setTimeout(resolve, ms))
      }
      const fetch = variant.ignoreFetch === true || typeof options.fetch !== 'function' ? globalThis.fetch : options.fetch
      const apiKey = variant.swapAuthorization ?? String(options.apiKey)
      const head = /** @type {Record<string, string> | undefined} */ (options.headers)
      const init = {
        method: 'POST',
        headers: { accept: 'application/json', authorization: 'Bearer ' + apiKey, 'user-agent': head?.['user-agent'] ?? 'fake-pi-ai', 'content-type': 'application/json' },
        body: JSON.stringify({ model: model.id, messages: context.messages ?? [], stream: true }),
        ...(signal === undefined ? {} : { signal }),
      }
      const url = model.baseUrl + '/chat/completions'
      provider.requests += 1
      let response
      try {
        response = await fetch(url, init)
        if (!response.ok && variant.retryOnce === true) response = await fetch(url, init)
      } catch (error) {
        if (signal?.aborted === true) throw error
        throw new Error('Connection error.', { cause: error })
      }
      events.push({ type: 'start', partial: output })
      if (!response.ok) throw new Error(httpMessage(response.status, await response.text()))
      let open = false
      let finished = false
      await readSse(response, (data) => {
        if (isRecord(data.error)) throw new Error(String(data.error.message))
        const choice = Array.isArray(data.choices) ? data.choices[0] : undefined
        const text = isRecord(choice) && isRecord(choice.delta) && typeof choice.delta.content === 'string' ? choice.delta.content : ''
        if (text !== '') {
          if (!open) {
            open = true
            output.content.push({ type: 'text', text: '' })
            events.push({ type: 'text_start', contentIndex: 0, partial: output })
          }
          const block = /** @type {{ type: 'text', text: string }} */ (output.content[0])
          block.text += text
          events.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: output })
        }
        if (isRecord(data.usage)) {
          output.usage = { inputTokens: Number(data.usage.prompt_tokens ?? 0), outputTokens: Number(data.usage.completion_tokens ?? 0), totalTokens: Number(data.usage.total_tokens ?? 0) }
        }
        if (isRecord(choice) && typeof choice.finish_reason === 'string') finished = true
      })
      if (!finished) throw new Error('Stream ended without finish_reason')
      if (open) events.push({ type: 'text_end', contentIndex: 0, content: output.content[0]?.text ?? '', partial: output })
      events.push({ type: 'done', reason: 'stop', message: output })
    } catch (error) {
      output.stopReason = signal?.aborted === true ? 'aborted' : 'error'
      output.errorMessage = signal?.aborted === true ? 'Request was aborted' : errorMessage(error)
      events.push({ type: 'error', reason: output.stopReason, error: output })
    } finally {
      events.end()
    }
  }
  return provider
}

/**
 * pi-ai 的 lazyStream（dist/api/lazy.js）里与这里有关的一点：建流时抛的错误不往外抛，变成一个 error 事件（errorMessage 是它的 message）。
 * @param {PiModel} model @param {() => AsyncIterable<PiEvent>} setup @returns {AsyncIterable<PiEvent>}
 */
function lazyEvents(model, setup) {
  try {
    return setup()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return (async function* () {
      yield { type: 'error', reason: 'error', error: { role: 'assistant', content: [], usage: { ...ZERO_USAGE }, stopReason: 'error', errorMessage: message, model: model.id } }
    })()
  }
}

/**
 * pi 的事件翻成 DSH 的块（L/llm-pi-ai/src/stream.ts 的 toStreamChunks 里文字与结束的几种）。
 * @param {AsyncIterable<PiEvent>} events @param {AbortSignal | undefined} callerSignal @param {string} model
 * @param {Record<string, unknown>} [failureFields] 并进 finish{error} 的 failure 的几项（见 FakeDshPiOptions）
 * @returns {AsyncGenerator<InnerChunk>}
 */
async function* toStreamChunks(events, callerSignal, model, failureFields = {}) {
  for await (const event of events) {
    switch (event.type) {
      case 'text_start':
        yield { type: 'block-start', index: event.contentIndex, blockType: 'text' }
        break
      case 'text_delta':
        yield { type: 'text-delta', index: event.contentIndex, text: event.delta }
        break
      case 'text_end':
        yield { type: 'block-end', index: event.contentIndex, block: { type: 'text', text: event.content } }
        break
      case 'done':
        yield { type: 'usage', usage: { ...event.message.usage } }
        yield {
          type: 'finish',
          reason: { kind: 'stop' },
          replayState: { response: { kind: 'pi-ai', version: 2, api: 'openai-completions', provider: 'fake', model, stopReason: 'stop' }, blocks: [{ type: 'text' }] },
        }
        return
      case 'error': {
        yield { type: 'usage', usage: { ...ZERO_USAGE } }
        const aborted = callerSignal?.aborted === true || event.error.stopReason === 'aborted'
        const message = String(event.error.errorMessage ?? (aborted ? 'pi-ai stream aborted' : 'pi-ai stream error'))
        yield { type: 'finish', reason: aborted ? { kind: 'aborted', failure: { message, code: 'ABORTED' } } : { kind: 'error', failure: { message, code: classify(message), ...failureFields } } }
        return
      }
      default:
        break
    }
  }
  throw fakeLlmError('STREAM_CLOSED', 'pi-ai event stream ended without done/error')
}

/**
 * 一套假的 DSH 模块对象。每次调都是新的一套（实例表、提供方表各自一份）。
 * @param {FakeDshPiOptions} [variant]
 */
export function createFakeDshPi(variant = {}) {
  /** @type {FakePiAiAdapter[]} */
  const instances = []
  /** @type {Array<ReturnType<typeof makeKimiProvider>>} */
  const providers = []

  class FakePiAiAdapter {
    /** @type {DshPiAdapterOptions} */
    config
    /** @type {FakeFrame[]} */
    frames = []
    /** @type {FakeCalls} */
    calls = { stream: 0, resolveApiKey: 0, listModels: 0, resolveModel: 0 }
    /** 建过几份快照（profiles() 回了不同的 Map 才建）。 */
    snapshots = 0
    /** stream() 同步抛出的错误（throwInStream 变体），同一个对象。 @type {unknown[]} */
    thrownInStream = []
    /** @type {{ profiles: ReadonlyMap<string, DshPiProfile> } | undefined} */
    #snapshot

    /** @param {DshPiAdapterOptions} config */
    constructor(config) {
      this.config = config
      instances.push(this)
      if (variant.keyAtConstruction === true) {
        const profile = /** @type {DshPiProfile} */ (config.profiles().values().next().value)
        try {
          void Promise.resolve(this.#resolveApiKey(profile.provider, profile)).catch(() => {})
        } catch {
          // 同步抛的也吞掉：这一变体只看「构造时要 key」有没有被计数
        }
      }
    }

    /** @param {FakeFrame['op']} op */
    #current(op) {
      const profiles = this.config.profiles()
      this.frames.push({ op, run: AsyncLocalStorage.snapshot() })
      if (this.#snapshot?.profiles === profiles) return this.#snapshot
      this.snapshots += 1
      this.#snapshot = { profiles }
      return this.#snapshot
    }

    /** @param {string} provider @param {DshPiProfile} profile */
    #resolveApiKey(provider, profile) {
      this.calls.resolveApiKey += 1
      return this.config.resolveApiKey(provider, profile)
    }

    /** @param {{ profiles: ReadonlyMap<string, DshPiProfile> }} snapshot @param {string} provider @param {string} model */
    #lookup(snapshot, provider, model) {
      const profile = snapshot.profiles.get(provider)
      if (profile === undefined) throw fakeLlmError('NO_ADAPTER', 'pi-ai adapter does not own provider "' + provider + '"')
      const found = profile.piProvider.getModels().find((entry) => entry.id === model)
      if (found === undefined) throw fakeLlmError('UNKNOWN_MODEL', 'pi-ai provider "' + provider + '" has no configured model "' + model + '"')
      return { profile, model: found }
    }

    /** @param {any} options @returns {AsyncIterable<InnerChunk>} */
    stream(options) {
      this.calls.stream += 1
      const snapshot = this.#current('stream')
      if (variant.throwInStream === true) {
        const error = new TypeError('fake PiAiAdapter: stream() threw after profiles()')
        this.thrownInStream.push(error)
        throw error
      }
      return this.#streamWithSnapshot(options, snapshot)
    }

    /** @param {any} options @param {{ profiles: ReadonlyMap<string, DshPiProfile> }} snapshot @returns {AsyncGenerator<InnerChunk>} */
    async *#streamWithSnapshot(options, snapshot) {
      const { profile, model } = this.#lookup(snapshot, options.provider, options.model)
      if (variant.awaitBeforeKey === true) await null
      // keyTwice：同一步里同步要两次（像 Promise.all），第二次落在同一个包装步里
      const [apiKey] = variant.keyTwice === true
        ? await Promise.all([this.#resolveApiKey(options.provider, profile), this.#resolveApiKey(options.provider, profile)])
        : [await this.#resolveApiKey(options.provider, profile)]
      const consumer = new AbortController()
      const callerSignal = options.signal instanceof AbortSignal ? options.signal : undefined
      const upstream = callerSignal === undefined ? consumer.signal : AbortSignal.any([callerSignal, consumer.signal])
      try {
        if (typeof options.fakeReplayDegrade === 'string') {
          this.config.onReplayDegrade({ provider: options.provider, model: options.model, reason: options.fakeReplayDegrade })
        }
        // 同 pi-ai 的 Models.streamSimple（lazyStream）：提供方在建流时抛的，变成一个 error 事件，不往外抛
        const events = lazyEvents(model, () => /** @type {AsyncIterable<PiEvent>} */ (profile.piProvider.streamSimple(model, { messages: options.messages }, {
          apiKey, maxRetries: 0, headers: { 'user-agent': FAKE_UA }, signal: upstream,
          ...(variant.passFetch === undefined ? {} : { fetch: variant.passFetch }),
        })))
        const iterator = toStreamChunks(events, callerSignal, model.id, variant.failureFields)[Symbol.asyncIterator]()
        let exhausted = false
        try {
          for (;;) {
            const result = await iterator.next()
            if (isRecord(options.fakeThrow)) throw fakeLlmError(String(options.fakeThrow.code), String(options.fakeThrow.message))
            if (result.done === true) {
              exhausted = true
              return
            }
            yield result.value
          }
        } finally {
          if (!exhausted) {
            consumer.abort('pi-ai stream consumer stopped')
            void iterator.return(undefined).catch(() => {})
          }
        }
      } catch (error) {
        if (callerSignal?.aborted === true) throw fakeLlmError('ABORTED', 'pi-ai request aborted by caller')
        throw error
      } finally {
        consumer.abort('pi-ai stream consumer stopped')
      }
    }

    /** @param {string} provider */
    listModels(provider) {
      this.calls.listModels += 1
      return Promise.resolve().then(async () => {
        const snapshot = this.#current('listModels')
        const profile = snapshot.profiles.get(provider)
        if (profile === undefined) throw fakeLlmError('NO_ADAPTER', 'pi-ai adapter does not own provider "' + provider + '"')
        if (variant.listModelsNoKey !== true) await this.#resolveApiKey(provider, profile)
        return profile.piProvider.getModels().map((model) => ({ provider, id: model.id, name: model.name, inputModalities: [...model.input] }))
      })
    }

    /** @param {string} provider @param {string} model @param {AbortSignal} [_signal] */
    resolveModel(provider, model, _signal) {
      this.calls.resolveModel += 1
      return Promise.resolve().then(async () => {
        const snapshot = this.#current('resolveModel')
        const found = this.#lookup(snapshot, provider, model)
        if (variant.fetchInResolveModel === true) {
          const events = /** @type {AsyncIterable<PiEvent>} */ (found.profile.piProvider.streamSimple(found.model, { messages: [] }, { apiKey: 'sk-kimi-FAKE-catalog-probe-0000', maxRetries: 0, headers: { 'user-agent': FAKE_UA } }))
          for await (const _event of events) { /* 取完 */ }
        }
        await variant.hooks?.resolveModel?.()
        return { provider, id: found.model.id, name: found.model.name, inputModalities: [...found.model.input], context: { contextWindow: Number(found.model.contextWindow) } }
      })
    }
  }

  const kimiCodingProvider = () => {
    const provider = makeKimiProvider(variant)
    providers.push(provider)
    return provider
  }
  /** @type {DshPiParts} */
  const parts = { PiAiAdapter: FakePiAiAdapter, kimiCodingProvider }
  /** @type {DshPiLoaded['modules']} */
  const modules = { ...parts, dshPiVersion: FAKE_VERSIONS.dshPi, piAiVersion: FAKE_VERSIONS.piAi }
  return { parts, modules, instances, providers }
}

// ── 罐头上游：测试的 fetch 回这些（测试从不碰网络，这里的回应头是假上游的，不是本模块发出去的请求） ──

/** 一句文字的 SSE 事件（同 openai 兼容接口的流）。 @param {string} text */
export function textEvents(text) {
  /** @param {Record<string, unknown>} choice */
  const chunk = (choice) => ({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: 'kimi-for-coding', choices: [{ index: 0, ...choice }] })
  return [
    chunk({ delta: { role: 'assistant', content: '' }, finish_reason: null }),
    chunk({ delta: { content: text }, finish_reason: null }),
    chunk({ delta: {}, finish_reason: 'stop', usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
    '[DONE]',
  ]
}

/** hold 停在第几个事件之后：头两个（role、第一段文字）先交，消费方拿得到第一块。 */
const HOLD_AFTER = 2

/** 被中止时 fetch 抛的。 */
function abortError() {
  return new DOMException('This operation was aborted', 'AbortError')
}

/**
 * @typedef {{
 *   status: number, contentType: string, retryAfter: string | null,
 *   body: string | null, events: ReadonlyArray<unknown> | null,
 *   end: string, hold?: Promise<void>,
 * }} UpstreamSpec
 *   上游回什么（同 tests/fixtures/kimi/ 下各套 dsh-failures.json 的 upstream）：body 是整段正文；events 是 SSE 事件（对象写成 data: JSON，'[DONE]' 原样）；
 *   end：close 正常结束、destroy 断开连接（undici 的 terminated / other side closed）、stall 停在最后一个事件之后直到被中止；
 *   hold：先交出头两个事件（role 与第一段文字，消费方拿得到第一块），等它兑现再交其余的。
 */

/**
 * 照 spec 造一个回应。
 * @param {UpstreamSpec} spec @param {AbortSignal | null | undefined} signal
 * @returns {Response}
 */
export function upstreamResponse(spec, signal) {
  const init = { status: spec.status, headers: { 'content-type': spec.contentType, ...(spec.retryAfter === null ? {} : { 'retry-after': spec.retryAfter }) } }
  const events = spec.events
  if (events === null) return new Response(spec.body ?? '', init)
  const encoder = new TextEncoder()
  /** @param {unknown} event */
  const frame = (event) => encoder.encode('data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\n\n')
  // 拉一次交一个事件：交完才照 end 收尾，所以断开（destroy）落在消费方读完前面那些之后；hold 停在第 HOLD_AFTER 个事件之后
  let index = 0
  let held = spec.hold === undefined
  /** @type {() => void} */
  let onAbort = () => {}
  const body = new ReadableStream({
    start(controller) {
      onAbort = () => { try { controller.error(abortError()) } catch { /* 已经结束 */ } }
      if (signal?.aborted === true) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
    },
    async pull(controller) {
      if (!held && index === HOLD_AFTER) {
        held = true
        await spec.hold
      }
      if (signal?.aborted === true) return onAbort()
      if (index < events.length) {
        controller.enqueue(frame(events[index]))
        index += 1
        return
      }
      if (spec.end === 'destroy') {
        const cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
        controller.error(new TypeError('terminated', { cause }))
      } else if (spec.end === 'stall') {
        await new Promise(() => {}) // 一直停着，直到被中止（onAbort 让读的一方出错）
      } else {
        signal?.removeEventListener('abort', onAbort)
        controller.close()
      }
    },
  }, { highWaterMark: 0 })
  return new Response(body, init)
}

/** 一句文字的 spec。 @param {string} text @param {{ retryAfter?: string | null, end?: string, hold?: Promise<void> }} [extra] @returns {UpstreamSpec} */
export function textSpec(text, extra = {}) {
  return {
    status: 200, contentType: 'text/event-stream', retryAfter: extra.retryAfter ?? null, body: null, events: textEvents(text),
    end: extra.end ?? 'close', ...(extra.hold === undefined ? {} : { hold: extra.hold }),
  }
}

/** 一个 JSON 正文的失败 spec。 @param {number} status @param {unknown} body @param {string | null} retryAfter @returns {UpstreamSpec} */
export function jsonSpec(status, body, retryAfter) {
  return { status, contentType: 'application/json', retryAfter, body: JSON.stringify(body), events: null, end: 'close' }
}

/** 等到 signal 中止就拒（没有 signal 就一直等）。 @param {AbortSignal | null | undefined} signal @returns {Promise<never>} */
export function untilAborted(signal) {
  return new Promise((_resolve, reject) => {
    if (signal === null || signal === undefined) return
    if (signal.aborted) reject(abortError())
    else signal.addEventListener('abort', () => reject(abortError()), { once: true })
  })
}

/** 请求正文里最后一句用户的话。 @param {RequestInit | undefined} init */
export function lastUserText(init) {
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
  const messages = isRecord(body) && Array.isArray(body.messages) ? body.messages : []
  const last = messages.at(-1)
  const content = isRecord(last) ? last.content : undefined
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : '')).join('')
  return ''
}
