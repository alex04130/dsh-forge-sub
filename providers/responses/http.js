// providers/responses/http：有上限地读完（或取消）每个响应体的小请求：模型目录、额度、登录与刷新都用它
// （从 providers/grok/oauth.js 的 readBodyBounded / postForm 分叉，合成一个通用的 boundedFetch）。
//
// 超时与调用方的取消各自独立：超时用自己的控制器，调用方的信号只挂一个监听、结束时摘掉，不用 AbortSignal.any。
// 不抛异常：失败一律以 { ok:false, failure } 交回，由调用方配上自己的固定文案（错误里不会带出地址、请求体或服务端原文）。

export const DEFAULT_MAX_ERROR_BYTES = 64 * 1024

/** 响应体超过上限。 */
export class BodyTooLarge extends Error {}

/**
 * 读完响应体（UTF-8）。truncate 为假时超过上限就取消并抛 BodyTooLarge（解码严格）；为真时只留前 maxBytes 字节、其余取消（解码宽松，
 * 给错误体用）。任何没读完的路径都会取消读取器；signal 中止时也取消，挂着的 read 立刻醒来。
 * @param {Response} response
 * @param {number} maxBytes
 * @param {{ truncate?: boolean, signal?: AbortSignal }} [options]
 */
export async function readBodyBounded(response, maxBytes, options = {}) {
  const body = response.body
  if (body === null || body === undefined) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: options.truncate !== true })
  const signal = options.signal
  const onAbort = () => { reader.cancel(signal?.reason).catch(() => { /* 已经出错的流 */ }) }
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  /** @type {string[]} */
  const pieces = []
  let size = 0
  let finished = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) { finished = true; break }
      if (signal?.aborted) throw signal.reason
      if (size + value.byteLength > maxBytes) {
        if (options.truncate !== true) throw new BodyTooLarge('响应体超过上限')
        pieces.push(decoder.decode(value.subarray(0, maxBytes - size), { stream: true }))
        size = maxBytes
        break
      }
      size += value.byteLength
      pieces.push(decoder.decode(value, { stream: true }))
    }
    pieces.push(decoder.decode())
    if (signal?.aborted) throw signal.reason
    return pieces.join('')
  } finally {
    signal?.removeEventListener('abort', onAbort)
    // 流已出错时 cancel 会以同一个错误拒绝，而那个错误此刻正在往外抛，不需要再报一次。
    if (!finished) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/**
 * 等 fetch 给出响应，但中止后不再等——就算某个 fetch 实现不理会中止信号，超时也照样生效。放弃之后才到的响应，把它的响应体取消掉。
 * @param {Promise<Response>} pending @param {AbortSignal} signal
 * @returns {Promise<Response>}
 */
function settleOrAbort(pending, signal) {
  return new Promise((resolve, reject) => {
    let abandoned = false
    const onAbort = () => { abandoned = true; reject(signal.reason) }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    pending.then((response) => {
      signal.removeEventListener('abort', onAbort)
      if (!abandoned) return resolve(response)
      return response.body?.cancel().catch(() => { /* 已经出错的流 */ })
    }, (error) => {
      signal.removeEventListener('abort', onAbort)
      if (!abandoned) reject(error)
    })
  })
}

/**
 * @typedef {{ ok: true, status: number, headers: Headers, text: string }
 *   | { ok: false, failure: 'cancelled' | 'timeout' | 'network' | 'too-large' | 'unreadable', status?: number, headers?: Headers }} BoundedResult
 *   ok 表示拿到了响应并读完了体（任何状态码都算）；非 2xx 的体只留前 maxErrorBytes 字节
 */

/**
 * 发一次请求并有上限地读完响应体。不跟随重定向（令牌不会被带去别处）。
 * @param {{
 *   fetch: typeof globalThis.fetch, url: string, method?: string, headers?: Record<string, string>, body?: string | Uint8Array,
 *   timeoutMs: number, maxBytes: number, maxErrorBytes?: number, signal?: AbortSignal,
 * }} input
 * @returns {Promise<BoundedResult>}
 */
export async function boundedFetch(input) {
  const { signal } = input
  if (signal?.aborted) return { ok: false, failure: 'cancelled' }
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort(new DOMException('请求超时', 'TimeoutError')) }, input.timeoutMs)
  const onAbort = () => controller.abort(signal?.reason)
  signal?.addEventListener('abort', onAbort, { once: true })
  const failure = (/** @type {'network' | 'too-large' | 'unreadable'} */ kind) => (signal?.aborted ? 'cancelled' : timedOut ? 'timeout' : kind)
  try {
    /** @type {Response} */
    let response
    try {
      response = await settleOrAbort(input.fetch(input.url, {
        method: input.method ?? 'GET',
        headers: input.headers,
        ...(input.body === undefined ? {} : { body: input.body }),
        redirect: 'error',
        signal: controller.signal,
      }), controller.signal)
    } catch {
      return { ok: false, failure: failure('network') }
    }
    const success = response.status >= 200 && response.status < 300
    try {
      const text = await readBodyBounded(response, success ? input.maxBytes : (input.maxErrorBytes ?? DEFAULT_MAX_ERROR_BYTES), { truncate: !success, signal: controller.signal })
      return { ok: true, status: response.status, headers: response.headers, text }
    } catch (error) {
      return { ok: false, failure: failure(error instanceof BodyTooLarge ? 'too-large' : 'unreadable'), status: response.status, headers: response.headers }
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * 表单 POST（登录与刷新用）：Content-Type 与 Accept 由这里定，其余头由调用方给。
 * @param {{ fetch: typeof globalThis.fetch, url: string, form: Record<string, string>, headers?: Record<string, string>, timeoutMs: number, maxBytes: number, signal?: AbortSignal }} input
 * @returns {Promise<BoundedResult>}
 */
export function postForm(input) {
  return boundedFetch({
    fetch: input.fetch,
    url: input.url,
    method: 'POST',
    headers: { ...input.headers, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(input.form).toString(),
    timeoutMs: input.timeoutMs,
    maxBytes: input.maxBytes,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
}

/**
 * JSON POST（Codex 的刷新与设备码用）：Content-Type 与 Accept 由这里定，其余头由调用方给。
 * @param {{ fetch: typeof globalThis.fetch, url: string, json: unknown, headers?: Record<string, string>, timeoutMs: number, maxBytes: number, signal?: AbortSignal }} input
 * @returns {Promise<BoundedResult>}
 */
export function postJson(input) {
  return boundedFetch({
    fetch: input.fetch,
    url: input.url,
    method: 'POST',
    headers: { ...input.headers, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(input.json),
    timeoutMs: input.timeoutMs,
    maxBytes: input.maxBytes,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
}
