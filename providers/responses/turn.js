// providers/responses/turn：一次请求从发出到收尾的全部资源（从 providers/grok/wire.js 的 TurnResources / streamTurn 分叉）。
//
// 对应 grok-memory-leak-postmortem.md 的四条：
//   1. 没有中间队列：生成器一次只向上游读一块，这一块里的事件交完、下游又要下一个时才读下一块；
//   2. 消费者一走，上游立刻停：每次上游请求一个自己的 AbortController，调用方的信号上只挂一个监听、收尾时摘掉，
//      正常结束 / return() / 抛错 / 取消四条路走同一个收尾；取消与空闲超时当场取消读取器、中止请求；
//   3. 收尾不吞异常：每一步独立执行，失败交给 report；
//   4. 由 soak 测试证明（tests/chatgpt-soak.test.mjs）。
// 比 Grok 那份多的：发送策略（发出前现做请求体，如 zstd；第一次的特定失败后换个做法再发一次——两次上游请求仍是 DSH 眼里的
// 一个请求、一个收尾），以及每次拿到响应头时同步调用的 onResponseHeaders（额度读数从这里取，不留着响应对象）。
import { ResponsesWireError, headerValue, isObject, nonEmptyString, redact, userText } from './errors.js'
import { SseParser } from './sse.js'
import { ResponseTranslator } from './translate.js'

export const DEFAULT_MAX_ERROR_BODY_BYTES = 64 * 1024
/** 状态码到了以后，错误体最多再等这么久（与空闲计时器分开）。 */
export const DEFAULT_ERROR_BODY_TIMEOUT_MS = 5_000
/** 一次 DSH 请求最多开几次上游请求（第一次，加上发送策略要求的一次重发）。 */
export const MAX_ATTEMPTS = 2

/**
 * @typedef {import('./translate.js').WireDialect} WireDialect
 * @typedef {import('./translate.js').ReplayTag} ReplayTag
 * @typedef {(error: unknown, step: string) => void} CleanupReporter
 * @typedef {{ url: string, headers: Record<string, string>, body?: string | Uint8Array, model?: string, replay?: ReplayTag }} WireRequest
 *   发出的请求；有发送策略时 body 由策略给，这里的 body 不用
 * @typedef {{ body: string | Uint8Array, headers?: Record<string, string>, info?: Record<string, unknown> }} PreparedBody
 *   一次上游请求的体与额外的头；info 交给错误表与重发判断（比如压缩方式与字节数），不含请求体本身
 * @typedef {{
 *   prepare(attempt: number): Promise<PreparedBody>,
 *   resend?(status: number, bodyText: string, info: Record<string, unknown> | undefined): boolean,
 *   release?(): void,
 * }} SendPolicy
 *   prepare 可以抛（比如体积预检不过）；resend 只在第一次的非 2xx 之后问一次；release 在流开始后与收尾时调用，放掉请求体
 */

/** 还握着连接、计时器或监听的回合数（只用来诊断与测试：被取消、超时或收尾后就减掉）。 */
let live = 0

/** 还握着资源的回合数。 */
export function liveTurns() {
  return live
}

/**
 * @param {WireDialect} dialect
 * @returns {CleanupReporter}
 */
function warningReporter(dialect) {
  return (error, step) => {
    const detail = error instanceof Error ? error.message : String(error)
    process.emitWarning(`${dialect.label} 请求收尾时「${step}」失败：${detail}`, { code: dialect.warningCode ?? 'FORGE_RESPONSES_CLEANUP' })
  }
}

/** @param {unknown} error */
function describeTransport(error) {
  const cause = /** @type {any} */ (error)?.cause
  const code = nonEmptyString(cause?.code) ?? nonEmptyString(/** @type {any} */ (error)?.code)
  if (code !== undefined) return code
  return nonEmptyString(cause?.message) ?? nonEmptyString(/** @type {any} */ (error)?.message) ?? '未知原因'
}

/**
 * 一次 DSH 请求的全部句柄：当前这次上游请求的 AbortController、调用方信号上的一个监听、空闲计时器、响应体读取器。
 * 取消与超时都直接取消读取器并中止请求，所以挂着的 read 会立刻醒来；close() 是四种退出共用的唯一收尾。
 */
class TurnResources {
  /**
   * @param {{ dialect: WireDialect, signal?: AbortSignal, idleTimeoutMs: number, report: CleanupReporter, onHalt?: (kind: 'aborted' | 'timeout') => void }} options
   */
  constructor(options) {
    live++
    this.released = false
    this.dialect = options.dialect
    this.callerSignal = options.signal
    this.idleTimeoutMs = options.idleTimeoutMs
    this.report = options.report
    this.onHalt = options.onHalt
    this.controller = new AbortController()
    /** @type {ReadableStreamDefaultReader<Uint8Array> | undefined} */
    this.reader = undefined
    this.readerSettled = false
    /** @type {Promise<void> | undefined} */
    this.cancelling = undefined
    /** @type {'aborted' | 'timeout' | undefined} */
    this.stop = undefined
    /** @type {unknown} */
    this.stopReason = undefined
    this.listening = false
    this.onAbort = () => this.halt('aborted', this.callerSignal?.reason)
    this.timer = setTimeout(() => this.halt('timeout'), this.idleTimeoutMs)
    if (this.callerSignal?.aborted) {
      this.halt('aborted', this.callerSignal.reason)
    } else if (this.callerSignal !== undefined) {
      this.callerSignal.addEventListener('abort', this.onAbort, { once: true })
      this.listening = true
    }
  }

  /** 有内容到达：重新计空闲时间。 */
  touch() {
    if (this.stop === undefined) this.timer.refresh()
  }

  /** @param {'aborted' | 'timeout'} kind @param {unknown} [reason] */
  halt(kind, reason) {
    if (this.stop !== undefined) return
    this.stop = kind
    this.stopReason = reason
    // 能同步做的收尾现在就做：即使调用方从此再也不碰这个迭代器，连接、计时器和监听也都放掉了。
    this.#step('停止计时器', () => clearTimeout(this.timer))
    this.#detach()
    void this.cancelReader(this.stopError())
    this.#step('中止请求', () => this.controller.abort(this.stopError()))
    this.#release()
    // 调用方若已不再拉这个迭代器，它自己的收尾永远不会跑：让它借这个时机放掉它挂在别处的东西（比如选号）。
    const onHalt = this.onHalt
    if (onHalt !== undefined) this.#step('通知已停止', () => onHalt(kind))
  }

  #release() {
    if (this.released) return
    this.released = true
    live--
  }

  #detach() {
    if (!this.listening) return
    this.listening = false
    this.#step('移除取消监听', () => this.callerSignal?.removeEventListener('abort', this.onAbort))
  }

  /** @param {string} step @param {() => void} action */
  #step(step, action) {
    try {
      action()
    } catch (error) {
      this.report(error, step)
    }
  }

  stopError() {
    if (this.stop === 'timeout') {
      return new this.dialect.Error(`${this.dialect.label} 在 ${Math.round(this.idleTimeoutMs / 1000)} 秒内没有任何输出`, 'TIMEOUT')
    }
    return new this.dialect.Error('请求已取消', 'ABORTED', this.stopReason === undefined ? {} : { cause: this.stopReason })
  }

  check() {
    if (this.stop !== undefined) throw this.stopError()
  }

  /**
   * 先接上读取器再检查是否已停：fetch 在我们停下之后才返回时，响应体也要由收尾取消掉。
   * @param {ReadableStream<Uint8Array> | null | undefined} body
   */
  attach(body) {
    if (body !== null && body !== undefined) this.reader = body.getReader()
    this.check()
    return this.reader !== undefined
  }

  /** @returns {Promise<Uint8Array | undefined>} 结束时是 undefined */
  async read() {
    this.check()
    const reader = /** @type {ReadableStreamDefaultReader<Uint8Array>} */ (this.reader)
    /** @type {ReadableStreamReadResult<Uint8Array>} */
    let result
    try {
      result = await reader.read()
    } catch (error) {
      this.readerSettled = true
      throw this.failure(error)
    }
    this.check()
    if (result.done) {
      this.readerSettled = true
      return undefined
    }
    const value = result.value
    if (value instanceof Uint8Array) return value
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    throw new this.dialect.Error(`${this.dialect.label} 的响应体不是字节流`, 'MALFORMED_RESPONSE')
  }

  /** 读取或连接失败：先看是不是我们自己停的，否则就是网络问题。@param {unknown} error */
  failure(error) {
    if (this.stop !== undefined) {
      const stopped = this.stopError()
      return new this.dialect.Error(stopped.message, /** @type {any} */ (stopped).code, { cause: this.stopReason ?? error })
    }
    if (error instanceof ResponsesWireError) return error
    return new this.dialect.Error(`与 ${this.dialect.label} 的连接中断：${describeTransport(error)}`, 'TRANSPORT', { cause: error })
  }

  /** 取消读取器只做一次；已经读完或已经出错的流不再取消（那只会拿回旧错误）。@param {unknown} reason */
  cancelReader(reason) {
    const reader = this.reader
    if (reader === undefined || this.readerSettled) return Promise.resolve()
    if (this.cancelling !== undefined) return this.cancelling
    const controller = this.controller
    this.cancelling = reader.cancel(reason).then(
      () => undefined,
      (error) => {
        // 我们先中止了请求、响应体因此带着那个原因出错（响应头刚到、还没读体就取消时）：再取消只会拿回它，不是收尾失败。
        if (controller.signal.aborted && error === controller.signal.reason) return
        this.report(error, '取消读取器')
      },
    )
    return this.cancelling
  }

  /** 放掉当前这次上游请求的读取器与连接（每一步独立）。@param {string} why */
  async #endAttempt(why) {
    await this.cancelReader(new this.dialect.Error(why, 'ABORTED'))
    const reader = this.reader
    this.reader = undefined
    if (reader !== undefined) this.#step('释放读取器', () => reader.releaseLock())
    const controller = this.controller
    this.#step('中止请求', () => {
      if (!controller.signal.aborted) controller.abort(new this.dialect.Error(why, 'ABORTED'))
    })
  }

  /** 换下一次上游请求：上一次的响应体与连接先收掉，再换一个新的 AbortController。 */
  async nextAttempt() {
    await this.#endAttempt('这次请求将换个做法重发')
    this.check()
    this.readerSettled = false
    this.cancelling = undefined
    this.controller = new AbortController()
    this.touch()
  }

  async close() {
    this.#step('停止计时器', () => clearTimeout(this.timer))
    this.#detach()
    await this.#endAttempt('请求已结束')
    this.#release()
  }
}

/**
 * 非 2xx 的响应体按上限读出来，剩下的不读（收尾时取消）。状态码已经到手，错误体只等 timeoutMs：
 * 体发了一半就停住时，用已经读到的那一段——不能让空闲计时器把它变成一个不带状态码的 TIMEOUT
 * （那样 401 就不会触发刷新重发，429 的重置时刻与额度判断也丢了）。
 * @param {TurnResources} resources
 * @param {ReadableStream<Uint8Array> | null} body
 * @param {number} maxBytes
 * @param {number} timeoutMs
 */
async function readCappedText(resources, body, maxBytes, timeoutMs) {
  if (!resources.attach(body)) return ''
  const decoder = new TextDecoder()
  /** @type {string[]} */
  const pieces = []
  let total = 0
  // 取消读取器会让挂着的 read 以「读完」醒来。
  const timer = setTimeout(() => { void resources.cancelReader(new resources.dialect.Error(`${resources.dialect.label} 的错误体没在时限内读完`, 'TIMEOUT')) }, timeoutMs)
  try {
    while (total < maxBytes) {
      /** @type {Uint8Array | undefined} */
      let chunk
      try {
        chunk = await resources.read()
      } catch (error) {
        // 调用方取消照常抛出；空闲超时或连接断了，已经读到的就是全部。
        if (resources.stop === 'aborted') throw error
        break
      }
      if (chunk === undefined) break
      resources.touch()
      const take = chunk.length > maxBytes - total ? chunk.subarray(0, maxBytes - total) : chunk
      pieces.push(decoder.decode(take, { stream: true }))
      total += take.length
    }
  } finally {
    clearTimeout(timer)
  }
  pieces.push(decoder.decode())
  return pieces.join('')
}

/**
 * 200 的响应体读完了却一个事件都没有：多半是把错误当成 JSON 发回来了（或者标错了类型的别的东西）。
 * @param {Response} response
 * @param {Uint8Array[]} head 开头那一段原文
 * @param {WireDialect} dialect
 * @param {readonly string[]} secrets
 * @param {number} now
 */
function notEventStream(response, head, dialect, secrets, now) {
  const text = redact(new TextDecoder().decode(Buffer.concat(head)), secrets)
  const contentType = headerValue(response.headers, 'content-type') ?? '没有 Content-Type'
  /** @type {unknown} */
  let value
  try {
    value = JSON.parse(text)
  } catch {
    value = undefined
  }
  if (isObject(value) && (value.error !== undefined || value.code !== undefined || typeof value.message === 'string' || value.detail !== undefined)) {
    const failure = dialect.mapStreamError(value, secrets, { now })
    return new dialect.Error(`${failure.message}（HTTP ${response.status} 的响应是错误体，不是事件流）`, failure.code, {
      status: response.status,
      ...(failure.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: failure.providerRetryAfterMs }),
    })
  }
  const said = userText(text)
  return new dialect.Error(`${dialect.label} 返回的不是事件流（${contentType}）${said === '' ? '' : '：' + said}`, 'MALFORMED_RESPONSE', { status: response.status })
}

/**
 * @param {Response} response 2xx 的响应
 * @param {TurnResources} resources
 * @param {{ dialect: WireDialect, model?: string, replay?: ReplayTag, maxFrameBytes?: number, maxErrorBodyBytes?: number, secrets: readonly string[], now: () => number }} options
 * @returns {AsyncGenerator<any>}
 */
async function* translateStream(response, resources, options) {
  const { dialect, secrets } = options
  const maxErrorBodyBytes = options.maxErrorBodyBytes ?? DEFAULT_MAX_ERROR_BODY_BYTES
  // 不看 Content-Type：直连的 SSE 可能根本不带它（DevKit 的注释），代理也可能标错；按 SSE 读，读不出事件再说。
  if (!resources.attach(response.body)) throw new dialect.Error(`${dialect.label} 返回了空的响应体`, 'STREAM_CLOSED')
  const parser = new SseParser({ maxFrameBytes: options.maxFrameBytes, makeError: (message, code) => new dialect.Error(message, code), label: dialect.label })
  const translator = new ResponseTranslator({ dialect, model: options.model, secrets, replay: options.replay, now: options.now })
  // 第一个事件出来之前留着开头一小段原文（拷贝，不引用上游的块），读完都没有事件时据此给出像样的错误；有了事件就丢掉。
  /** @type {Uint8Array[] | null} */
  let head = []
  let headBytes = 0
  while (true) {
    const chunk = await resources.read()
    if (head !== null && chunk !== undefined && headBytes < maxErrorBodyBytes) {
      const take = chunk.slice(0, maxErrorBodyBytes - headBytes)
      head.push(take)
      headBytes += take.length
    }
    const frames = chunk === undefined ? parser.end() : parser.push(chunk)
    for (const frame of frames) {
      head = null
      for (const output of translator.frame(frame, resources)) yield output
      if (translator.done) return
    }
    if (chunk === undefined) {
      if (head !== null && headBytes > 0) throw notEventStream(response, head, dialect, secrets, options.now())
      throw translator.closedEarly()
    }
  }
}

/** @param {Record<string, string>} headers */
function bearerSecrets(headers) {
  const bearer = headerValue(headers, 'authorization')?.replace(/^Bearer\s+/i, '')
  return bearer === undefined || bearer === '' ? [] : [bearer]
}

/**
 * 把一个已经拿到的响应翻成 DSH 块（测试与夹具用）。读取器、计时器和 signal 上的监听都在这里收尾；请求本身归调用方。
 * 非 2xx 按错误表给出。
 * @param {Response} response
 * @param {{ dialect: WireDialect, signal?: AbortSignal, idleTimeoutMs: number, model?: string, replay?: ReplayTag, maxFrameBytes?: number,
 *   maxErrorBodyBytes?: number, errorBodyTimeoutMs?: number, secrets?: readonly string[], report?: CleanupReporter, now?: () => number }} options
 * @returns {AsyncGenerator<any, void, unknown>} DSH StreamChunk
 */
export async function* streamResponse(response, options) {
  const dialect = options.dialect
  const now = options.now ?? Date.now
  const secrets = options.secrets ?? []
  const resources = new TurnResources({ dialect, signal: options.signal, idleTimeoutMs: options.idleTimeoutMs, report: options.report ?? warningReporter(dialect) })
  try {
    if (!response.ok) {
      const text = await readCappedText(resources, response.body, options.maxErrorBodyBytes ?? DEFAULT_MAX_ERROR_BODY_BYTES, options.errorBodyTimeoutMs ?? DEFAULT_ERROR_BODY_TIMEOUT_MS)
      throw dialect.Error.fromFailure(dialect.mapHttpError(response.status, response.headers, text, secrets, { now: now() }))
    }
    yield* translateStream(response, resources, { ...options, secrets, now })
  } finally {
    await resources.close()
  }
}

/**
 * 发出一次请求并逐块交出 DSH 块，这次请求的全部资源都归它：每次上游请求一个自己的 AbortController（调用方的 signal
 * 从不直接交给 fetch，也不和别的信号合并）、调用方 signal 上只加一次并在收尾时摘掉的监听、读取器、四种退出共用的一个收尾，
 * 以及按上限读或直接取消的错误体。第一次 next() 时才发请求；401 以带 status 401 的 AUTH 之类的失败抛出，且一定在第一个块之前。
 * 有发送策略时：体由策略现做（发出后立即放掉引用）；第一次的非 2xx 若策略要求重发，先收掉第一次的响应体与连接，再发第二次。
 * @param {object} input
 * @param {WireDialect} input.dialect
 * @param {WireRequest} input.request
 * @param {SendPolicy} [input.policy] 不给就原样发 request.body，只发一次
 * @param {typeof globalThis.fetch} [input.fetch]
 * @param {AbortSignal} [input.signal] 调用方的取消信号（可以是长期存活、跨很多回合的那种）
 * @param {number} input.idleTimeoutMs 等响应头、以及两次有内容的事件之间最多等多久
 * @param {number} [input.maxFrameBytes]
 * @param {number} [input.maxErrorBodyBytes]
 * @param {number} [input.errorBodyTimeoutMs] 非 2xx 时错误体最多等多久（缺省 5 秒）
 * @param {CleanupReporter} [input.report] 收尾步骤失败时的去处；缺省发 process 警告
 * @param {(kind: 'aborted' | 'timeout') => void} [input.onHalt] 取消或空闲超时的那一刻同步调用（不论调用方还在不在拉）
 * @param {(status: number, headers: Headers) => void} [input.onResponseHeaders] 每次上游响应头到了就同步调用（含错误响应与被重发的那一次）
 * @param {() => number} [input.now]
 * @returns {AsyncGenerator<any, void, unknown>} DSH StreamChunk
 */
export async function* streamTurn(input) {
  const { dialect, request, policy } = input
  const fetchImpl = input.fetch ?? globalThis.fetch
  const now = input.now ?? Date.now
  if (input.signal?.aborted) throw new dialect.Error('请求已取消', 'ABORTED', { cause: input.signal.reason })
  // 服务端若在错误文字里回显令牌，进错误信息之前抹掉。
  const secrets = bearerSecrets(request.headers)
  const report = input.report ?? warningReporter(dialect)
  const resources = new TurnResources({ dialect, signal: input.signal, idleTimeoutMs: input.idleTimeoutMs, report, ...(input.onHalt === undefined ? {} : { onHalt: input.onHalt }) })
  try {
    for (let attempt = 1; ; attempt++) {
      if (attempt > 1) await resources.nextAttempt()
      /** @type {PreparedBody | undefined} */
      let prepared
      try {
        prepared = policy === undefined ? { body: request.body ?? '' } : await policy.prepare(attempt)
      } catch (error) {
        // 做体的时候调用方已经走了：以取消为准，不报体积之类的错。
        resources.check()
        throw error
      }
      resources.check()
      const info = prepared.info
      /** @type {string | Uint8Array | undefined} */
      let body = prepared.body
      const headers = prepared.headers === undefined ? request.headers : { ...request.headers, ...prepared.headers }
      prepared = undefined
      /** @type {Response} */
      let response
      try {
        response = await fetchImpl(request.url, { method: 'POST', headers, body, signal: resources.controller.signal, redirect: 'error' })
      } catch (error) {
        throw resources.failure(error)
      } finally {
        body = undefined
      }
      resources.touch()
      if (input.onResponseHeaders !== undefined) {
        try {
          input.onResponseHeaders(response.status, response.headers)
        } catch (error) {
          report(error, '处理响应头')
        }
      }
      if (!response.ok) {
        const text = await readCappedText(resources, response.body, input.maxErrorBodyBytes ?? DEFAULT_MAX_ERROR_BODY_BYTES, input.errorBodyTimeoutMs ?? DEFAULT_ERROR_BODY_TIMEOUT_MS)
        if (attempt < MAX_ATTEMPTS && policy?.resend?.(response.status, text, info) === true) continue
        throw dialect.Error.fromFailure(dialect.mapHttpError(response.status, response.headers, text, secrets, { now: now(), ...info }))
      }
      policy?.release?.()
      yield* translateStream(response, resources, {
        dialect,
        model: request.model,
        replay: request.replay,
        maxFrameBytes: input.maxFrameBytes,
        maxErrorBodyBytes: input.maxErrorBodyBytes,
        secrets,
        now,
      })
      return
    }
  } finally {
    try {
      policy?.release?.()
    } catch (error) {
      report(error, '放掉请求体')
    }
    await resources.close()
  }
}
