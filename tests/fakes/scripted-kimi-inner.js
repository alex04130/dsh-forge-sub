// @ts-check
// 共用的假内层（types/kimi-route.d.ts 的 KimiInner）：不连任何地方。按 key 排好的回答，交来与 DSH 的 pi 适配器一样形状的块——
// 失败照夹具 dsh-failures.json 原样交来，observe 收到夹具的状态码与 retry-after；目录照夹具 dsh-models.json，只收文字。
// 夹具按版本各一套（tests/fixtures/kimi/sets.mjs 的 SETS）：用哪一套由选项 set 给，不给是第一套。
// 和真的那一份跑同一组契约（tests/contracts/kimi-inner.contract.js）。
// 一个实例给所有尝试用：每次尝试的 key 与 observe 只在它自己的记录里，几次尝试交错着取块也不串。
// 第一次取块时算向上游发出一个请求（这时才按 key 取排好的回答、调 observe），同 DSH 的适配器在第一次 next() 里才取 key、发请求。
// 记下每次尝试（key、stream 收到的 options、交出去的块、observe 收到的、抛出的错误）与每个请求的先后，给测试断言。
import { SETS } from '../fixtures/kimi/sets.mjs'

/** @import { KimiInner, InnerChunk, Observed, ModelInfo } from '../../types/kimi-route.js' */
/** @import { KimiStep } from '../contracts/kimi-inner.contract.js' */
/** @import { KimiFixtureSet, KimiModels } from '../fixtures/kimi/sets.mjs' */

/**
 * @typedef {{
 *   apiKey: string,
 *   n: number | null,
 *   step: KimiStep | null,
 *   options: unknown,
 *   observed: Observed[],
 *   yielded: InnerChunk[],
 *   thrown: unknown,
 * }} ScriptedAttempt
 *   一次尝试的记录。n：这把 key 的第几个请求（从 1 起；还没发出是 null）；step：排给它的回答；options：stream 收到的（同一个对象，没调 stream 是 undefined）；
 *   observed：它的 observe 收到的；yielded：交出去的块（就是交出去的那些对象）；thrown：抛出的错误（没抛是 null）。
 */

const ZERO_USAGE = Object.freeze({ inputTokens: 0, outputTokens: 0, totalTokens: 0 })
/** DSH 的适配器在中止时交来的（d-cancel；stream.ts 的错误事件先交 usage 再交 finish）。 */
const ABORTED_FAILURE = Object.freeze({ message: 'Request aborted', code: 'ABORTED' })

/** 夹具的六个模型：provider 是 forge-kimi，这一轮只收文字。 @param {KimiModels} fixture @returns {ModelInfo[]} */
function fixtureModels(fixture) {
  return fixture.models.map((model) => ({ provider: fixture.provider, id: model.id, name: model.name, inputModalities: ['text'] }))
}

/** 一句文字的块，同 DSH 的适配器把 pi-ai 的事件翻过来的（文字长于 3 个字时分两段 text-delta）。 @param {string} text @param {unknown} model @param {string} provider @returns {InnerChunk[]} */
function textChunks(text, model, provider) {
  const cut = text.length <= 3 ? text.length : Math.ceil(text.length / 2)
  const pieces = [text.slice(0, cut), text.slice(cut)].filter((piece) => piece !== '')
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...pieces.map((piece) => ({ type: 'text-delta', index: 0, text: piece })),
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } },
    {
      type: 'finish',
      reason: { kind: 'stop' },
      replayState: {
        response: { kind: 'pi-ai', version: 2, api: 'openai-completions', provider, model: typeof model === 'string' ? model : 'kimi-for-coding', stopReason: 'stop' },
        blocks: [{ type: 'text' }],
      },
    },
  ]
}

/** 中止时交来的两块。 @returns {InnerChunk[]} */
function abortedChunks() {
  return [{ type: 'usage', usage: { ...ZERO_USAGE } }, { type: 'finish', reason: { kind: 'aborted', failure: { ...ABORTED_FAILURE } } }]
}

/** @param {unknown} options @returns {AbortSignal | undefined} */
function signalOf(options) {
  const signal = typeof options === 'object' && options !== null ? /** @type {{ signal?: unknown }} */ (options).signal : undefined
  return signal instanceof AbortSignal ? signal : undefined
}

/** 等到中止（没有 signal 就一直等）。 @param {AbortSignal | undefined} signal @returns {Promise<void>} */
function abortOf(signal) {
  if (signal === undefined) return new Promise(() => {})
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
}

/** 带自有 code、failure 的错误（DSH 认这两个自有属性，同 DSH 的 LlmError；模拟空闲看门狗）。 @param {{ code: string, message: string }} spec */
function codedError(spec) {
  const error = new Error(spec.message)
  error.name = 'LlmError'
  Object.defineProperty(error, 'code', { value: spec.code, enumerable: true, writable: false, configurable: false })
  Object.defineProperty(error, 'failure', { value: Object.freeze({ message: spec.message, code: spec.code }), enumerable: true, writable: false, configurable: false })
  return error
}

/** @implements {KimiInner} */
export class ScriptedKimiInner {
  /** @type {Readonly<KimiFixtureSet>} */
  #set
  /** @type {ModelInfo[]} */
  #models
  /** @type {(apiKey: string, n: number) => KimiStep | undefined} */
  #answers
  /** 每把 key 已发出几个请求。 @type {Map<string, number>} */
  #perKey = new Map()
  /** 每次尝试的记录，按 attempt 的先后。 @type {ScriptedAttempt[]} */
  attempts = []
  /** 上游按到达的先后收到的请求。 @type {Array<{ apiKey: string, n: number }>} */
  requests = []

  /**
   * @param {{ set?: Readonly<KimiFixtureSet>, models?: ModelInfo[], answers: (apiKey: string, n: number) => KimiStep | undefined }} options
   *   set：照哪一套夹具交失败与目录（SETS 的一项，不给是第一套）；models：目录（不给就是夹具的六个，只收文字）；answers：这把 key 的第 n 个请求（从 1 起）怎样答，没排就回 undefined（这个请求以错误结束）。
   */
  constructor(options) {
    this.#set = options.set ?? SETS[0]
    this.#models = options.models ?? fixtureModels(this.#set.models)
    this.#answers = options.answers
  }

  /** @param {string} apiKey @param {(o: Observed) => void} observe */
  attempt(apiKey, observe) {
    /** @type {ScriptedAttempt} */
    const record = { apiKey, n: null, step: null, options: undefined, observed: [], yielded: [], thrown: null }
    this.attempts.push(record)
    let streamed = false
    return {
      /** @param {unknown} options */
      stream: (options) => {
        if (streamed) throw new Error('ScriptedKimiInner：同一次尝试只能 stream 一次')
        streamed = true
        record.options = options
        return this.#run(record, observe, options)
      },
    }
  }

  /** @param {string} provider */
  async listModels(provider) {
    return this.#models.filter((model) => model.provider === provider).map((model) => ({ ...model, inputModalities: [...model.inputModalities] }))
  }

  /** @param {string} provider @param {string} model @param {AbortSignal} [signal] */
  async resolveModel(provider, model, signal) {
    signal?.throwIfAborted()
    const found = this.#models.find((entry) => entry.provider === provider && entry.id === model)
    if (found === undefined) throw codedError({ code: 'UNKNOWN_MODEL', message: 'ScriptedKimiInner：没有这个模型 ' + provider + '/' + model })
    return { ...found, inputModalities: [...found.inputModalities] }
  }

  /**
   * 一次尝试的流。
   * @param {ScriptedAttempt} record @param {(o: Observed) => void} observe @param {unknown} options
   * @returns {AsyncGenerator<InnerChunk, void, undefined>}
   */
  async *#run(record, observe, options) {
    const signal = signalOf(options)
    /** @param {InnerChunk} chunk */
    const give = (chunk) => {
      record.yielded.push(chunk)
      return chunk
    }
    try {
      if (signal?.aborted === true) {
        for (const chunk of abortedChunks()) yield give(chunk)
        return
      }
      const n = (this.#perKey.get(record.apiKey) ?? 0) + 1
      this.#perKey.set(record.apiKey, n)
      record.n = n
      this.requests.push({ apiKey: record.apiKey, n })
      const step = this.#answers(record.apiKey, n)
      if (step === undefined) throw new Error('ScriptedKimiInner：没有给这把 key 排第 ' + n + ' 个请求的回答')
      record.step = step
      /** @param {Observed} o */
      const see = (o) => {
        record.observed.push(o)
        observe(o)
      }
      if ('text' in step) {
        see({ status: 200, retryAfter: null })
        const model = typeof options === 'object' && options !== null ? /** @type {{ model?: unknown }} */ (options).model : undefined
        for (const chunk of textChunks(step.text, model, this.#set.models.provider)) yield give(chunk)
        return
      }
      if ('failure' in step || 'failureAfterFirst' in step) {
        const sample = 'failure' in step ? this.#set.failures.beforeOutput[step.failure] : this.#set.failures.afterOutput[step.failureAfterFirst]
        see({ status: sample.observed.status, retryAfter: sample.observed.retryAfter })
        for (const chunk of /** @type {InnerChunk[]} */ (structuredClone(sample.chunks))) yield give(chunk)
        return
      }
      if ('stall' in step) {
        await abortOf(signal)
        for (const chunk of abortedChunks()) yield give(chunk)
        return
      }
      throw codedError(step.throw)
    } catch (error) {
      record.thrown = error
      throw error
    }
  }
}
