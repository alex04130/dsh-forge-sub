// @ts-check
// bridge/chunks：一个 DSH 流的块写出（MB §3.0「chunks.js」、§2.4 第 5–7 步、§6.2；claude-bridge 方案 4.1）。纯逻辑：不 await、不碰原生，
// 由 bridge/stream.js 把信箱里的原生事件（types/runtime-driver.d.ts 的 NativeEvent）一个个交进来，拿回要交给 DSH 的块与「这个流到头了没有」。
//
// 规矩：
//   - 块编号在一个 DSH 流里从 0 起连续；文字、推理块把增量攒起来，block-end 交出整块；一个原生 tool-call 写成 block-start、一条
//     tool-call-delta（参数是 JSON 字符串）、block-end 三件。
//   - usage 不随到随交：只记最后一次（一个流跨两次采样时只报最后一次），到收尾时紧挨在 finish 前面交出；finish 是最后一块。
//     原生没报输入或输出数的那一次不交 usage 块（查不到不显示成 0）。
//   - 采样结束（sampling-end）：带调用的以 finish tool-calls 收尾；不带调用的不收尾，接着读下一次采样（回合结束由 turn-end 说）。
//   - 半截流（G39）：原生在一次采样里没交 usage 就交了 sampling-end（Claude 是 CLI 断流后自己补发的、前面没有 message_delta 的
//     message_stop，驱动照常把它写成 sampling-end）。这个 DSH 流已出过块：以 STREAM_CLOSED 结束（stream.js 随后中断并关掉原生，dead）；
//     没出过块：什么都不交，丢掉这次采样的半截状态，接着读 CLI 的流式重发。
//   - turn-end stop、max-tokens 照原样收尾；interrupted（不是桥要的中断）、dead、failure 都以失败结束，不交 usage。
//   - heartbeat、quota 不出块（quota 由 bridge/pump.js 交给号池）。
// 失败只给码与给人看的话，错误对象由 stream.js 造。

/** @import { NativeEvent } from '../types/runtime-driver.js' */

/**
 * DSH 的块（DSH llm 包的 StreamChunk，只写本模块会交出的几种；形状归 DSH 管）。
 * @typedef {{ inputTokens: number, outputTokens: number, cacheReadTokens?: number, cacheWriteTokens?: number }} TokenUsage
 * @typedef {{ type: 'text', text: string } | { type: 'reasoning', text: string } | { type: 'tool-call', id: string, name: string, arguments: string }} ContentBlock
 * @typedef {{ kind: 'stop' } | { kind: 'tool-calls' } | { kind: 'max-tokens' }} FinishReason
 * @typedef {| { type: 'block-start', index: number, blockType: 'text' | 'reasoning' | 'tool-call' }
 *   | { type: 'text-delta', index: number, text: string }
 *   | { type: 'reasoning-delta', index: number, text: string }
 *   | { type: 'tool-call-delta', index: number, id: string, name: string, argumentsDelta: string }
 *   | { type: 'block-end', index: number, block: ContentBlock }
 *   | { type: 'usage', usage: TokenUsage }
 *   | { type: 'finish', reason: FinishReason, replayState?: { response: Record<string, unknown> } }} StreamChunk
 * @typedef {{ code: string, message: string, retryAfterMs?: number, scope?: 'account' | 'model' | null }} ChunkFailure
 *   scope：原生 failure 的 scope 原样带上（适配器交给号池时用：额度用尽挡住的是整号还是这个模型）
 * @typedef {{ chunks: StreamChunk[], end: null | 'finish' | ChunkFailure }} WriteResult
 *   end：null 是还没到头；'finish' 是 chunks 以 finish 收尾；失败时 chunks 是空的。
 */

/** 出块的那几种（首个内容块之前要 commit）。 @param {StreamChunk} chunk */
export const isContentChunk = (chunk) => chunk.type !== 'usage' && chunk.type !== 'finish'

/** @param {string} code @param {string} message @returns {WriteResult} */
const failed = (code, message) => ({ chunks: [], end: { code, message } })

export class ChunkWriter {
  #nextIndex = 0
  /** 开着的文字或推理块。 @type {{ index: number, kind: 'text' | 'reasoning', parts: string[] } | null} */
  #open = null
  /** 这个流里最后一次的用量。 @type {TokenUsage | undefined} */
  #usage
  /** 这次采样交过 usage 没有（半截流的判据）。 */
  #samplingUsage = false
  /** 这个流里已出过块。 */
  #emitted = false
  /** 到头了（收尾或失败）；之后再交事件是用错。 */
  #ended = false

  /** 这个 DSH 流里已出过块（交给 DSH 的内容块，不算 usage、finish）。 */
  get emitted() {
    return this.#emitted
  }

  /** @param {NativeEvent} event @returns {WriteResult} */
  write(event) {
    if (this.#ended) throw new Error('块写出已经到头了，不能再交事件：' + event.type)
    const result = this.#write(event)
    if (result.end !== null) this.#ended = true
    return result
  }

  /** @param {NativeEvent} event @returns {WriteResult} */
  #write(event) {
    /** @type {StreamChunk[]} */
    const chunks = []
    switch (event.type) {
      case 'block-start':
        this.#close(chunks)
        this.#start(event.block, chunks)
        break
      case 'text':
      case 'reasoning':
        if (this.#open?.kind !== event.type) {
          this.#close(chunks)
          this.#start(event.type, chunks)
        }
        {
          const open = /** @type {{ index: number, kind: 'text' | 'reasoning', parts: string[] }} */ (this.#open)
          open.parts.push(event.delta)
          chunks.push(event.type === 'text'
            ? { type: 'text-delta', index: open.index, text: event.delta }
            : { type: 'reasoning-delta', index: open.index, text: event.delta })
        }
        break
      case 'block-end':
        this.#close(chunks)
        break
      case 'tool-call': {
        this.#close(chunks)
        const index = this.#nextIndex++
        const args = JSON.stringify(event.args ?? {})
        this.#emitted = true
        chunks.push(
          { type: 'block-start', index, blockType: 'tool-call' },
          { type: 'tool-call-delta', index, id: event.id, name: event.name, argumentsDelta: args },
          { type: 'block-end', index, block: { type: 'tool-call', id: event.id, name: event.name, arguments: args } },
        )
        break
      }
      case 'usage':
        // 输入、输出缺一样就是这次读不到：不报（DSH 当查不到，不当 0），也不拿前一次采样的顶替。
        this.#usage = event.inputTokens === undefined || event.outputTokens === undefined ? undefined : {
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          ...(event.cacheReadTokens === undefined ? {} : { cacheReadTokens: event.cacheReadTokens }),
          ...(event.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: event.cacheWriteTokens }),
        }
        this.#samplingUsage = true
        break
      case 'sampling-end':
        if (!this.#samplingUsage) {
          // 半截流（G39）。没出过块时也没有开着的块，什么都不用丢，接着读重发。
          if (this.#emitted) return failed('STREAM_CLOSED', '原生的流半截断了：采样在交出用量之前就结束了，已出的内容不完整')
          break
        }
        this.#samplingUsage = false
        if (event.callIds.length > 0) return this.#finish(chunks, { kind: 'tool-calls' })
        this.#close(chunks)
        break
      case 'turn-end':
        if (event.reason === 'interrupted') return failed('STREAM_CLOSED', '原生的回合被中断了')
        return this.#finish(chunks, { kind: event.reason })
      case 'failure':
        return { chunks: [], end: { code: event.code, message: event.message, ...(event.scope == null ? {} : { scope: event.scope }), ...(event.retryAfterMs === undefined ? {} : { retryAfterMs: event.retryAfterMs }) } }
      case 'dead':
        return failed('STREAM_CLOSED', '原生会话没了：' + event.reason)
      case 'heartbeat':
      case 'quota':
        break
    }
    return { chunks, end: null }
  }

  /** @param {'text' | 'reasoning'} kind @param {StreamChunk[]} chunks */
  #start(kind, chunks) {
    const index = this.#nextIndex++
    this.#open = { index, kind, parts: [] }
    this.#emitted = true
    chunks.push({ type: 'block-start', index, blockType: kind })
  }

  /** @param {StreamChunk[]} chunks */
  #close(chunks) {
    const open = this.#open
    if (open === null) return
    this.#open = null
    chunks.push({ type: 'block-end', index: open.index, block: { type: open.kind, text: open.parts.join('') } })
  }

  /** usage 紧挨在 finish 前面，finish 是最后一块。 @param {StreamChunk[]} chunks @param {FinishReason} reason @returns {WriteResult} */
  #finish(chunks, reason) {
    this.#close(chunks)
    if (this.#usage !== undefined) chunks.push({ type: 'usage', usage: this.#usage })
    chunks.push({ type: 'finish', reason })
    return { chunks, end: 'finish' }
  }
}
