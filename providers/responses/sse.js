// providers/responses/sse：字节层面的 SSE 解析（从 providers/grok/wire.js 的 SseParser 分叉，只把错误的造法与措辞参数化）。
//
// 先按 CR / LF / CRLF 切行，再把整行一次解码成字符串，所以多字节字符跨块被切开也没关系，也不会有「小切片拽住大字符串」的情况；
// 未完成的半行拷进自己的缓冲区，不引用上游的块。单帧（以及单行）超过上限就报错。事件按需逐个交出，不预先攒成数组。
import { ResponsesWireError } from './errors.js'

/** 终止帧带着整段输出和加密推理，比普通帧大得多；上限只防失控，不卡正常回答。 */
export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024

const LF = 0x0a
const CR = 0x0d
const EMPTY_BYTES = new Uint8Array(0)

/**
 * @typedef {{ event: string | undefined, data: string }} SseEvent
 * @typedef {(message: string, code: string) => Error} MakeError
 */

/** 一个 SSE 解析器只管一个响应体，用完即弃。 */
export class SseParser {
  #max
  #makeError
  #label
  #decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  #buffer = EMPTY_BYTES
  #length = 0
  #skipLF = false
  #firstLine = true
  /** @type {string[]} */
  #data = []
  #dataBytes = 0
  /** @type {string | undefined} */
  #event = undefined

  /**
   * @param {{ maxFrameBytes?: number, makeError?: MakeError, label?: string }} [options]
   *   makeError 缺省造 ResponsesWireError；label 是写进错误文字的家名（如「ChatGPT」）
   */
  constructor(options = {}) {
    this.#max = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES
    this.#makeError = options.makeError ?? ((message, code) => new ResponsesWireError(message, code))
    this.#label = options.label ?? '服务端'
  }

  /**
   * 喂一块字节，按需逐个交出这一块里完成的事件。
   * @param {Uint8Array} chunk
   * @returns {Generator<SseEvent>}
   */
  *push(chunk) {
    const end = chunk.length
    if (end === 0) return
    let position = 0
    if (this.#skipLF) {
      this.#skipLF = false
      if (chunk[0] === LF) position = 1
    }
    let nextLF = chunk.indexOf(LF, position)
    let nextCR = chunk.indexOf(CR, position)
    while (position < end) {
      if (nextLF !== -1 && nextLF < position) nextLF = chunk.indexOf(LF, position)
      if (nextCR !== -1 && nextCR < position) nextCR = chunk.indexOf(CR, position)
      const lineEnd = nextLF === -1 ? nextCR : nextCR === -1 ? nextLF : Math.min(nextLF, nextCR)
      if (lineEnd === -1) {
        this.#append(chunk, position, end)
        return
      }
      const bytes = this.#length + (lineEnd - position)
      const text = this.#takeLine(chunk, position, lineEnd)
      if (chunk[lineEnd] === CR) {
        if (lineEnd + 1 < end) {
          position = chunk[lineEnd + 1] === LF ? lineEnd + 2 : lineEnd + 1
        } else {
          this.#skipLF = true
          position = end
        }
      } else {
        position = lineEnd + 1
      }
      const event = this.#line(text, bytes)
      if (event !== undefined) yield event
    }
  }

  /**
   * 流结束：没有换行的半行丢掉（不完整），已经完整的 data 行即使缺了结尾空行也算一帧。
   * @returns {Generator<SseEvent>}
   */
  *end() {
    this.#length = 0
    this.#buffer = EMPTY_BYTES
    const event = this.#dispatch()
    if (event !== undefined) yield event
  }

  /** @param {number} size */
  #tooLarge(size) {
    if (size > this.#max) throw this.#makeError(`${this.#label} 的一帧超过了 ${Math.round(this.#max / 1024)} KiB 上限`, 'MALFORMED_RESPONSE')
  }

  /** @param {Uint8Array} chunk @param {number} from @param {number} to */
  #append(chunk, from, to) {
    const size = this.#length + (to - from)
    this.#tooLarge(size)
    if (size > this.#buffer.length) {
      const grown = new Uint8Array(Math.min(Math.max(size, this.#buffer.length * 2, 256), this.#max))
      grown.set(this.#buffer.subarray(0, this.#length))
      this.#buffer = grown
    }
    this.#buffer.set(chunk.subarray(from, to), this.#length)
    this.#length = size
  }

  /** @param {Uint8Array} chunk @param {number} from @param {number} to */
  #takeLine(chunk, from, to) {
    if (this.#length === 0) return from === to ? '' : this.#decoder.decode(chunk.subarray(from, to))
    this.#append(chunk, from, to)
    const text = this.#decoder.decode(this.#buffer.subarray(0, this.#length))
    this.#length = 0
    // 为一帧大数据长大的缓冲区不留着。
    if (this.#buffer.length > 64 * 1024) this.#buffer = EMPTY_BYTES
    return text
  }

  /** @param {string} line @param {number} bytes */
  #line(line, bytes) {
    if (this.#firstLine) {
      this.#firstLine = false
      if (line.charCodeAt(0) === 0xfeff) line = line.slice(1)
    }
    if (line === '') return this.#dispatch()
    if (line.charCodeAt(0) === 0x3a) return undefined
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    const value = colon === -1 ? '' : line.slice(colon + (line.charCodeAt(colon + 1) === 0x20 ? 2 : 1))
    if (field === 'data') {
      this.#dataBytes += bytes
      this.#tooLarge(this.#dataBytes)
      this.#data.push(value)
    } else if (field === 'event') {
      this.#event = value
    }
    // id、retry 与未知字段对这个接口没有意义。
    return undefined
  }

  #dispatch() {
    const event = this.#event
    this.#event = undefined
    if (this.#data.length === 0) return undefined
    const data = this.#data.length === 1 ? this.#data[0] : this.#data.join('\n')
    this.#data = []
    this.#dataBytes = 0
    return { event, data }
  }
}
