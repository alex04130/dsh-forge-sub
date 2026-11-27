// providers/responses/translate：一次 Responses 流 → DSH 的 StreamChunk（从 providers/grok/wire.js 的 ResponseTranslator 分叉）。
//
// 与 Grok 那份的差别（chatgpt-native-wire.md 第 3.4、4.4 节）：
//   - response.output_item.done 交来的是完整条目，ChatGPT 的终止事件里 output 可以是空的，定稿以它为准、终止输出只用来补缺；
//   - response.done 与 response.completed 同义（Pi 的做法）；
//   - 不认识的 error 事件照 Codex 当作通知、不中断（方言可以改）；流随后断掉时把它的说明写进 STREAM_CLOSED；
//   - incomplete 按契约：max_output_tokens 截断、content_filter 拒答；其它原因（interrupted 也在内）不算答完：
//     出了完整的工具调用就照 tool-calls 收尾（DSH 执行之后接着采样，等于 Codex 见 end_turn:false 时的再采样），
//     否则没出内容是 SERVER、出了内容是 STREAM_CLOSED（两个都可重试）。Codex 把 interrupted 当成 end_turn:false 的完成、
//     随后再采样一次，并不是「照常收尾」；DSH 没有「接着采样」这种收尾，只能靠重试。
//     completed 带 end_turn:false 而只有文字时照常 stop（OpenCode 也不看 end_turn），实测清单第 21 项看它出不出现；
//   - replayState 带 { v, wire, accountKey, model } 与按输出顺序的回放骨架（推理密文、消息与调用的条目 id）。
// 块的规矩不变：块在第一次出现时开启；block-end 一律等终止事件到了再发，内容以定稿为准（DSH 的组装器「第一次关闭为准」）。
import { isObject, nonEmptyString, redact, userText } from './errors.js'

export const REPLAY_STATE_VERSION = 1

// 只说明连接还活着、不算内容的事件。
const HEARTBEAT_TYPES = new Set([
  'response.created', 'response.in_progress', 'response.queued', 'response.doom_loop_check',
  'response.metadata', 'codex.response.metadata', 'codex.rate_limits',
])
const REASON_SHAPE = /^[a-z0-9_.-]{1,64}$/i

/**
 * @typedef {import('./errors.js').WireFailure} WireFailure
 * @typedef {import('./sse.js').SseEvent} SseEvent
 * @typedef {{ type: string, [key: string]: any }} Block  DSH 的 ContentBlock
 * @typedef {{
 *   new (message: string, code: string, options?: { status?: number, providerRetryAfterMs?: number, requestId?: string, cause?: unknown }): Error & { code: string, failure: WireFailure },
 *   fromFailure(failure: WireFailure, options?: { cause?: unknown }): Error & { code: string, failure: WireFailure },
 * }} WireErrorClass
 * @typedef {{
 *   label: string,
 *   Error: WireErrorClass,
 *   mapHttpError(status: number, headers: any, bodyText: string, secrets: readonly string[], context: Record<string, unknown>): WireFailure,
 *   mapStreamError(payload: unknown, secrets: readonly string[], context: Record<string, unknown>): WireFailure,
 *   errorEvent?(payload: unknown, secrets: readonly string[], context: Record<string, unknown>): WireFailure | undefined,
 *   liveOnAnyFrame?: boolean,
 *   warningCode?: string,
 * }} WireDialect
 *   一家的方言：家名、错误类、HTTP 与流内错误表；errorEvent 返回 undefined 表示这条 error 事件只是通知；
 *   liveOnAnyFrame 为真时任何一帧都算活着（Codex 的空闲计时就是这样），否则心跳不算
 * @typedef {{ wire: string, accountKey?: string }} ReplayTag  写进 replayState 的线路名与账号键
 * @typedef {object} OpenBlock
 * @property {number} index
 * @property {'text' | 'reasoning' | 'tool-call'} type
 * @property {string[]} parts  流过来的增量（定稿里没有对应项时用它拼出结果）
 * @property {'summary' | 'content'} [kind] 推理块流的是摘要还是正文
 * @property {number} [summaryIndex]
 * @property {string} [callId]
 * @property {string} [name]
 */

/** @param {unknown} value */
function count(value) {
  return Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0 ? /** @type {number} */ (value) : undefined
}

/**
 * 线上用量 → DSH TokenUsage。DSH 的计数互不重叠：缓存命中（与缓存写入）从输入里扣出来单列；推理 token 是输出的一部分
 * （DSH 要求 reasoningTokens ≤ outputTokens）；总数用线上给的 total_tokens，对不上就按输入加输出算——否则 DSH 会把整条用量丢掉。
 * @param {unknown} usage
 */
export function mapUsage(usage) {
  if (!isObject(usage)) return undefined
  const input = count(usage.input_tokens)
  const output = count(usage.output_tokens)
  if (input === undefined || output === undefined) return undefined
  const details = isObject(usage.input_tokens_details) ? usage.input_tokens_details : {}
  const cached = Math.min(count(details.cached_tokens) ?? 0, input)
  const written = count(details.cache_write_tokens)
  const write = written === undefined ? undefined : Math.min(written, input - cached)
  const reasoning = count(isObject(usage.output_tokens_details) ? usage.output_tokens_details.reasoning_tokens : undefined)
  const total = count(usage.total_tokens)
  return {
    inputTokens: input - cached - (write ?? 0),
    outputTokens: output,
    cacheReadTokens: cached,
    ...(write === undefined ? {} : { cacheWriteTokens: write }),
    ...(reasoning !== undefined && reasoning <= output ? { reasoningTokens: reasoning } : {}),
    // 同时报了缓存读与写时，DSH 要求总数恰好等于输入加输出。
    totalTokens: write === undefined && total !== undefined && total >= input + output ? total : input + output,
  }
}

/**
 * 只有带密文的推理项才值得回放：请求是 store:false，服务端没存过这个 id，只剩摘要的推理项核对不了，送回去只会被拒或搅乱缓存。
 * @param {unknown} item
 */
export const replayableReasoning = (item) => isObject(item) && item.type === 'reasoning' && typeof item.encrypted_content === 'string' && item.encrypted_content !== ''

/**
 * 回放用的推理项：只留 id、摘要与密文（照 Codex：带推理正文的 content 不回放，status 不回放）。
 * @param {Record<string, any>} item
 */
export function replayReasoningItem(item) {
  return {
    type: 'reasoning',
    ...(nonEmptyString(item.id) === undefined ? {} : { id: item.id }),
    summary: Array.isArray(item.summary)
      ? item.summary.filter(part => isObject(part) && typeof part.text === 'string').map(part => ({ type: 'summary_text', text: part.text }))
      : [],
    encrypted_content: item.encrypted_content,
  }
}

/** @param {Record<string, any>} payload @returns {string[]} 同一个项可能用到的键 */
function itemKeys(payload) {
  /** @type {string[]} */
  const keys = []
  if (Number.isSafeInteger(payload.output_index) && payload.output_index >= 0) keys.push('o' + payload.output_index)
  if (nonEmptyString(payload.item_id) !== undefined) keys.push('i' + payload.item_id)
  if (keys.length === 0) keys.push('-')
  return keys
}

/** @param {Record<string, any>} item @returns {string | undefined} 没有任何文字段时是 undefined */
function messageText(item) {
  if (!Array.isArray(item.content)) return undefined
  /** @type {string[]} */
  const parts = []
  for (const part of item.content) {
    if (!isObject(part)) continue
    if (part.type === 'output_text' && typeof part.text === 'string') parts.push(part.text)
    // 拒答也是给用户的话；只丢掉它会变成空回答被反复重试。
    else if (part.type === 'refusal' && typeof part.refusal === 'string') parts.push(part.refusal)
  }
  return parts.length === 0 ? undefined : parts.join('\n')
}

/** @param {Record<string, any>} item @param {'summary' | 'content' | undefined} kind */
function reasoningText(item, kind) {
  /** @param {unknown} list */
  const join = (list) => Array.isArray(list) ? list.filter(part => isObject(part) && typeof part.text === 'string').map(part => part.text).join('\n\n') : ''
  const summary = join(item.summary)
  const content = join(item.content)
  return kind === 'content' ? content || summary : summary || content
}

/** @param {unknown} value */
function argumentsText(value) {
  if (typeof value === 'string') return value
  return value === undefined || value === null ? '' : JSON.stringify(value)
}

/**
 * 定稿：先看 output_item.done 交来的条目，再用终止输出补缺（推理密文只在终止输出里时补上）。
 * @param {Record<string, any>} done @param {Record<string, any>} terminal
 */
function mergeItem(done, terminal) {
  if (done.type === 'reasoning' && typeof done.encrypted_content !== 'string' && typeof terminal.encrypted_content === 'string') {
    return { ...done, encrypted_content: terminal.encrypted_content }
  }
  return done
}

/**
 * 一次响应的翻译状态。一个响应体一个，用完即弃。
 */
export class ResponseTranslator {
  /**
   * @param {{ dialect: WireDialect, model?: string, secrets?: readonly string[], replay?: ReplayTag, now?: () => number }} options
   *   model 是请求里的线上模型名（记进 replayState）；secrets 是这次请求带的令牌（服务端文字若回显，先抹掉）
   */
  constructor(options) {
    this.dialect = options.dialect
    this.model = options.model
    this.secrets = options.secrets ?? []
    this.replay = options.replay
    this.now = options.now ?? Date.now
    this.nextIndex = 0
    /** @type {OpenBlock[]} */
    this.blocks = []
    /** @type {Map<string, OpenBlock>} */
    this.byKey = new Map()
    /** output_item.done 交来的完整条目。 @type {Map<string, { at: number, order: number, item: Record<string, any> }>} */
    this.doneItems = new Map()
    this.doneOrder = 0
    this.done = false
    /** 最近一条当作通知的 error 事件的说明（已抹掉令牌、截短）。 @type {string | undefined} */
    this.notice = undefined
  }

  /** @param {string} message @param {string} code */
  #error(message, code) {
    return new this.dialect.Error(message, code)
  }

  /** @param {OpenBlock['type']} type @param {string[]} keys */
  #open(type, keys) {
    /** @type {OpenBlock} */
    const block = { index: this.nextIndex++, type, parts: [] }
    this.blocks.push(block)
    for (const key of keys) if (!this.byKey.has(type + ':' + key)) this.byKey.set(type + ':' + key, block)
    return block
  }

  /** @param {OpenBlock['type']} type @param {string[]} keys */
  #find(type, keys) {
    for (const key of keys) {
      const block = this.byKey.get(type + ':' + key)
      if (block !== undefined) return block
    }
    return undefined
  }

  /**
   * 流断在终止事件之前时给调用方的说明（带上最近一条当作通知的 error 事件）。
   * @returns {Error & { code: string }}
   */
  closedEarly() {
    const said = this.notice === undefined ? '' : `；最近一条服务端消息：${this.notice}`
    return /** @type {any} */ (this.#error(`${this.dialect.label} 的流在终止事件之前就断了${said}`, 'STREAM_CLOSED'))
  }

  /**
   * @param {SseEvent} frame
   * @param {{ touch(): void }} liveness
   * @returns {Generator<any>} DSH StreamChunk
   */
  *frame(frame, liveness) {
    if (this.dialect.liveOnAnyFrame === true) liveness.touch()
    const label = this.dialect.label
    const data = frame.data
    if (data.length < 16 && data.trim() === '[DONE]') throw this.#error(`${label} 的流在终止事件之前就结束了（[DONE]）`, 'STREAM_CLOSED')
    /** @type {unknown} */
    let payload
    try {
      payload = JSON.parse(data)
    } catch (error) {
      throw new this.dialect.Error(`${label} 的流里有一帧不是 JSON`, 'MALFORMED_RESPONSE', { cause: error })
    }
    if (!isObject(payload)) throw this.#error(`${label} 的流里有一帧不是 JSON 对象`, 'MALFORMED_RESPONSE')
    const context = { now: this.now() }
    if (typeof payload.type !== 'string' && payload.error !== undefined) {
      throw this.dialect.Error.fromFailure(this.dialect.mapStreamError(payload, this.secrets, context))
    }
    const type = typeof payload.type === 'string' ? payload.type : frame.event
    if (type === undefined || HEARTBEAT_TYPES.has(type)) return
    switch (type) {
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        yield* this.#textDelta(payload, liveness)
        return
      case 'response.reasoning_summary_text.delta':
        yield* this.#reasoningDelta(payload, 'summary', liveness)
        return
      case 'response.reasoning_text.delta':
        yield* this.#reasoningDelta(payload, 'content', liveness)
        return
      case 'response.output_item.added':
        liveness.touch()
        yield* this.#itemAdded(payload)
        return
      case 'response.output_item.done':
        liveness.touch()
        this.#itemDone(payload)
        return
      case 'response.function_call_arguments.delta':
        yield* this.#argumentsDelta(payload, liveness)
        return
      case 'response.completed':
      case 'response.done':
        yield* this.#terminal(payload, 'completed')
        return
      case 'response.incomplete':
        yield* this.#terminal(payload, 'incomplete')
        return
      case 'response.failed':
        throw this.dialect.Error.fromFailure(this.dialect.mapStreamError(
          isObject(payload.response) && isObject(payload.response.error) ? payload.response.error : payload, this.secrets, context))
      case 'error': {
        const classify = this.dialect.errorEvent ?? this.dialect.mapStreamError
        const failure = classify(payload, this.secrets, context)
        if (failure !== undefined) throw this.dialect.Error.fromFailure(failure)
        this.notice = this.#noticeOf(payload)
        return
      }
      default:
        // 不认识的事件（新版本可能会加）不报错，但说明它还在产出。
        liveness.touch()
        return
    }
  }

  /** @param {Record<string, any>} payload */
  #noticeOf(payload) {
    const source = isObject(payload.error) ? payload.error : payload
    const code = typeof source.code === 'string' && REASON_SHAPE.test(source.code) ? source.code : ''
    const message = userText(redact(typeof source.message === 'string' ? source.message : '', this.secrets))
    const text = [code, message].filter(part => part !== '').join(': ')
    return text === '' ? undefined : text
  }

  /** @param {Record<string, any>} payload @param {{ touch(): void }} liveness */
  *#textDelta(payload, liveness) {
    const delta = payload.delta
    if (typeof delta !== 'string' || delta === '') return
    liveness.touch()
    const keys = itemKeys(payload)
    let block = this.#find('text', keys)
    if (block === undefined) {
      block = this.#open('text', keys)
      yield { type: 'block-start', index: block.index, blockType: 'text' }
    }
    block.parts.push(delta)
    yield { type: 'text-delta', index: block.index, text: delta }
  }

  /** @param {Record<string, any>} payload @param {'summary' | 'content'} kind @param {{ touch(): void }} liveness */
  *#reasoningDelta(payload, kind, liveness) {
    const delta = payload.delta
    if (typeof delta !== 'string' || delta === '') return
    liveness.touch()
    const keys = itemKeys(payload)
    let block = this.#find('reasoning', keys)
    if (block === undefined) {
      block = this.#open('reasoning', keys)
      block.kind = kind
      yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
    }
    let text = delta
    if (kind === 'summary') {
      const summaryIndex = Number.isSafeInteger(payload.summary_index) ? payload.summary_index : 0
      // 摘要分段时与定稿的拼法一致（段间空一行），免得两段话粘在一起。
      if (block.summaryIndex !== undefined && summaryIndex !== block.summaryIndex && block.parts.length > 0) text = '\n\n' + delta
      block.summaryIndex = summaryIndex
    }
    block.parts.push(text)
    yield { type: 'reasoning-delta', index: block.index, text }
  }

  /** @param {Record<string, any>} payload */
  *#itemAdded(payload) {
    const item = payload.item
    if (!isObject(item) || item.type !== 'function_call') return
    const callId = nonEmptyString(item.call_id) ?? nonEmptyString(item.id)
    if (callId === undefined) return
    const keys = itemKeys(payload)
    if (nonEmptyString(item.id) !== undefined) keys.push('i' + item.id)
    if (this.#find('tool-call', keys) !== undefined) return
    const block = this.#open('tool-call', keys)
    block.callId = callId
    block.name = typeof item.name === 'string' ? item.name : ''
    const initial = typeof item.arguments === 'string' ? item.arguments : ''
    block.parts.push(initial)
    yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: block.index, id: callId, name: block.name, argumentsDelta: initial }
  }

  /** 完整条目先记下，块等终止事件再定稿。 @param {Record<string, any>} payload */
  #itemDone(payload) {
    const item = payload.item
    if (!isObject(item)) return
    const at = Number.isSafeInteger(payload.output_index) && payload.output_index >= 0 ? payload.output_index : undefined
    const id = nonEmptyString(item.id)
    const key = at !== undefined ? 'o' + at : id !== undefined ? 'i' + id : 'n' + this.doneOrder
    this.doneItems.set(key, { at: at ?? Number.MAX_SAFE_INTEGER, order: this.doneOrder++, item })
  }

  /** @param {Record<string, any>} payload @param {{ touch(): void }} liveness */
  *#argumentsDelta(payload, liveness) {
    const delta = payload.delta
    if (typeof delta !== 'string' || delta === '') return
    liveness.touch()
    const block = this.#find('tool-call', itemKeys(payload))
    // 没有先来 output_item.added 的参数片段：丢掉，工具调用以定稿为准。
    if (block === undefined || block.callId === undefined) return
    block.parts.push(delta)
    yield { type: 'tool-call-delta', index: block.index, id: block.callId, argumentsDelta: delta }
  }

  /**
   * 定稿的输出：终止输出按位置排好，output_item.done 的条目按 id（其次按位置）覆盖上去，补不上的另加。
   * @param {unknown} terminal
   * @returns {{ at: number, order: number, item: Record<string, any> }[]}
   */
  #finalOutput(terminal) {
    /** @type {{ at: number, order: number, item: Record<string, any> }[]} */
    const entries = []
    /** @type {Map<string, { at: number, order: number, item: Record<string, any> }>} */
    const byId = new Map()
    /** @type {Map<number, { at: number, order: number, item: Record<string, any> }>} */
    const byAt = new Map()
    const list = Array.isArray(terminal) ? terminal : []
    for (let at = 0; at < list.length; at++) {
      const item = list[at]
      if (!isObject(item)) continue
      const entry = { at, order: -1, item }
      entries.push(entry)
      byAt.set(at, entry)
      const id = nonEmptyString(item.id)
      if (id !== undefined) byId.set(id, entry)
    }
    for (const done of this.doneItems.values()) {
      const id = nonEmptyString(done.item.id)
      const same = (id === undefined ? undefined : byId.get(id)) ?? byAt.get(done.at)
      if (same !== undefined) same.item = mergeItem(done.item, same.item)
      else entries.push({ ...done })
    }
    this.doneItems.clear()
    return entries.sort((a, b) => a.at - b.at || a.order - b.order)
  }

  /**
   * 终止事件：给每个块定稿（先按输出位置、再按项 id、最后按出现顺序配对），只在定稿里出现的工具调用与文字另开新块；
   * 然后是用量与 finish。
   * @param {Record<string, any>} payload
   * @param {'completed' | 'incomplete'} eventKind
   */
  *#terminal(payload, eventKind) {
    this.done = true
    const label = this.dialect.label
    const response = isObject(payload.response) ? payload.response : {}
    const status = response.status === 'completed' || response.status === 'incomplete' ? response.status : eventKind
    const output = this.#finalOutput(response.output)
    /** @type {Map<OpenBlock, Block>} */
    const finals = new Map()
    /** @type {{ at: number, order: number, block: Block }[]} */
    const fresh = []
    /** @type {{ entry: { at: number, order: number, item: Record<string, any> }, type: 'text' | 'reasoning', text: string, block: Block, slot?: { record: Record<string, unknown>, kept: boolean } }[]} */
    const unpaired = []
    /** 回放骨架，按输出顺序；消息项只在它的文字真的进了某个块时才留下。 @type {{ record: Record<string, unknown>, kept: boolean }[]} */
    const skeleton = []
    /** @type {string[]} */
    const callIds = []
    /** @param {OpenBlock | undefined} block */
    const free = (block) => block !== undefined && !finals.has(block) ? block : undefined

    for (const entry of output) {
      const item = entry.item
      const itemId = nonEmptyString(item.id)
      const keys = ['o' + entry.at, ...(itemId === undefined ? [] : ['i' + itemId])]
      if (item.type === 'function_call') {
        const id = nonEmptyString(item.call_id) ?? itemId
        if (id === undefined) throw this.#error(`${label} 的输出里有一个工具调用没有 call_id`, 'MALFORMED_RESPONSE')
        callIds.push(id)
        const block = { type: 'tool-call', id, name: typeof item.name === 'string' ? item.name : '', arguments: argumentsText(item.arguments) }
        const open = free(this.blocks.find(candidate => candidate.type === 'tool-call' && candidate.callId === id)) ?? free(this.#find('tool-call', keys))
        if (open !== undefined) finals.set(open, block)
        else fresh.push({ at: entry.at, order: entry.order, block })
        skeleton.push({ record: { type: 'function_call', ...(itemId === undefined ? {} : { id: itemId }), call_id: id }, kept: true })
      } else if (item.type === 'message') {
        const text = messageText(item)
        if (text === undefined) continue
        const phase = nonEmptyString(item.phase)
        const slot = { record: { type: 'message', ...(itemId === undefined ? {} : { id: itemId }), ...(phase === undefined ? {} : { phase }), n: text.length }, kept: false }
        skeleton.push(slot)
        const open = free(this.#find('text', keys))
        if (open !== undefined) {
          finals.set(open, { type: 'text', text })
          slot.kept = true
        } else {
          unpaired.push({ entry, type: 'text', text, block: { type: 'text', text }, slot })
        }
      } else if (item.type === 'reasoning') {
        if (replayableReasoning(item)) skeleton.push({ record: replayReasoningItem(item), kept: true })
        const open = free(this.#find('reasoning', keys))
        if (open !== undefined) {
          finals.set(open, { type: 'reasoning', text: reasoningText(item, open.kind) || open.parts.join('') })
        } else {
          const text = reasoningText(item, 'summary')
          if (text !== '') unpaired.push({ entry, type: 'reasoning', text, block: { type: 'reasoning', text } })
        }
      }
    }
    // 流里的项 id 与定稿可能不一致，位置也可能错开：按出现顺序把剩下的配上。
    for (const pending of unpaired) {
      const open = this.blocks.find(candidate => candidate.type === pending.type && !finals.has(candidate))
      if (open !== undefined) {
        if (pending.type === 'reasoning') pending.block.text = reasoningText(pending.entry.item, open.kind) || pending.text
        finals.set(open, pending.block)
        if (pending.slot !== undefined) pending.slot.kept = true
      } else if (pending.text !== '') {
        fresh.push({ at: pending.entry.at, order: pending.entry.order, block: pending.block })
        if (pending.slot !== undefined) pending.slot.kept = true
      }
    }
    // 流里开了、定稿里却没有的工具调用：被截断的半截调用，绝不能交给 DSH 去执行。
    const orphans = this.blocks.filter(block => block.type === 'tool-call' && !finals.has(block))
    for (const block of this.blocks) {
      if (finals.has(block)) continue
      const text = block.parts.join('')
      finals.set(block, block.type === 'tool-call'
        ? { type: 'tool-call', id: /** @type {string} */ (block.callId), name: block.name ?? '', arguments: text }
        : { type: block.type, text })
    }
    fresh.sort((a, b) => a.at - b.at || a.order - b.order)

    const hasCalls = callIds.length > 0
    const hasText = [...finals.values(), ...fresh.map(entry => entry.block)].some(block => block.type === 'text' && block.text !== '')
    const usage = mapUsage(response.usage)
    const rawWhy = isObject(response.incomplete_details) ? response.incomplete_details.reason : undefined
    const why = typeof rawWhy === 'string' && REASON_SHAPE.test(rawWhy) ? rawWhy : undefined
    /** @type {any} */
    let reason
    /** @type {Error | undefined} */
    let failure
    if (status === 'incomplete') {
      // 不算答完。interrupted 在 Codex 里是「end_turn:false 的完成」：它记下已出的条目、再采样一次。
      // 已出完整的工具调用（定稿里有、没有半截的）就照 tool-calls 收尾，DSH 执行之后本来就会再采样；
      // 别的情形 DSH 没法「接着采样」，只能失败重试：没出内容 SERVER，出了内容 STREAM_CLOSED。
      if (why === 'content_filter') failure = this.#error(`${label} 的内容过滤截断了这次回答`, 'CONTENT_REFUSED')
      else if (why === 'max_output_tokens') reason = { kind: 'max-tokens' }
      else if (why === 'interrupted' && hasCalls && orphans.length === 0) reason = { kind: 'tool-calls' }
      else if (this.blocks.length === 0) failure = this.#error(`${label} 没有完成这次回答（${why ?? '没有说明原因'}）`, 'SERVER')
      else failure = this.#error(`${label} 的回答中途停了（${why ?? '没有说明原因'}）`, 'STREAM_CLOSED')
    } else if (orphans.length > 0) {
      failure = this.#error(`${label} 流里开始的工具调用没有出现在定稿里`, 'MALFORMED_RESPONSE')
    } else if (hasCalls) {
      reason = { kind: 'tool-calls' }
    } else if (hasText) {
      reason = { kind: 'stop' }
    } else {
      failure = this.#error(`${label} 这次回答是空的（没有文字也没有工具调用）`, 'EMPTY_RESPONSE')
    }
    if (failure !== undefined) {
      if (usage !== undefined) yield { type: 'usage', usage }
      throw failure
    }

    for (const block of this.blocks) yield { type: 'block-end', index: block.index, block: finals.get(block) }
    for (const { block } of fresh) {
      const index = this.nextIndex++
      yield { type: 'block-start', index, blockType: block.type }
      if (block.type === 'tool-call') yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
      else yield { type: block.type === 'text' ? 'text-delta' : 'reasoning-delta', index, text: block.text }
      yield { type: 'block-end', index, block }
    }
    if (usage !== undefined) yield { type: 'usage', usage }
    const items = skeleton.filter(slot => slot.kept).map(slot => slot.record)
    const model = this.model ?? nonEmptyString(response.model)
    const tag = this.replay
    yield {
      type: 'finish',
      reason,
      // 只放响应级的状态、不放逐块条目：逐块条目数一旦与块数对不上，DSH 会把整份丢掉。
      ...(items.length > 0 && model !== undefined
        ? {
          replayState: {
            response: {
              v: REPLAY_STATE_VERSION,
              ...(tag === undefined ? {} : { wire: tag.wire, ...(nonEmptyString(tag.accountKey) === undefined ? {} : { accountKey: tag.accountKey }) }),
              model,
              items,
              calls: callIds,
            },
          },
        }
        : {}),
    }
  }
}
