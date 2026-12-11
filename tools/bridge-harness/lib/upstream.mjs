// 整机台子的假上游（claude-bridge 方案 4.6；照 poc/claude-bridge/lib/upstream.mjs 的代理路，E0 定的装法）：在 DSH 进程里、沙箱自己的回环上。
//   - HTTP 代理：DSH 进程环境里的 HTTPS_PROXY 指过来（MB §3.0 的白名单把它交给 CLI，产品接线一字不改）。CONNECT 到 Anthropic 一族主机
//     （与 run.mjs 签的证书的 SAN 一致：登录账号刷新另经 platform.claude.com，不收窄成只放 api.anthropic.com）的隧道用夹具 CA 签的证书终结，
//     里面答 Messages；CONNECT 到别的主机一律 403；明文的代理请求一律 404。
//   - 只答 POST /v1/messages（api.anthropic.com 上）：流式 SSE，stream:false 回一条 JSON（E4 踩过）。别的路径一律固定 404 并记下，
//     other(fn) 给了处理函数时照它答。
//   - 两个假账号：按 Authorization: Bearer 的令牌分辨（登录型与长期 token 型各一个编的值），记 account = 标签 / 'other' / 'absent'，不记值。
// 每个请求按到达顺序记一行（方法、主机、路径、请求种类、账号、结局），Messages 的请求体另存一份到运行目录（不进证据）。只用 Node 自带模块。
import http from 'node:http'
import https from 'node:https'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const NOT_SERVED = JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'harness upstream: only POST /v1/messages is served' } })
const SENSITIVE = new Set(['authorization', 'x-api-key', 'cookie', 'proxy-authorization'])
/** 终结 TLS 的主机（与 run.mjs 签的证书的 SAN 一致）。 */
export const TLS_HOSTS = Object.freeze(['api.anthropic.com', '*.anthropic.com', 'anthropic.com', 'claude.ai', '*.claude.ai', 'claude.com', '*.claude.com'])

/** @param {string} host */
function hostMatches(host) {
  const h = String(host).toLowerCase()
  return TLS_HOSTS.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.split('.').length === p.split('.').length : h === p))
}

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms))

/**
 * @param {{ port: number, resultsDir: string, accounts: Record<string, string>, tls: { key: string, cert: string }, t0: number }} o
 *   accounts：标签 → 编的令牌（Bearer 的值）
 */
export function createUpstream(o) {
  const bodiesDir = join(o.resultsDir, 'bodies')
  mkdirSync(bodiesDir, { recursive: true })
  const logFile = join(o.resultsDir, 'upstream.jsonl')
  writeFileSync(logFile, '')
  const byToken = new Map(Object.entries(o.accounts).map(([label, token]) => ['Bearer ' + token, label]))
  /** @type {any[]} */
  const records = []
  /** @type {Array<{ pred: (row: any) => boolean, resolve: (row: any) => void, timer: NodeJS.Timeout }>} */
  const waiters = []
  let seq = 0
  let msgSeq = 0
  let toolSeq = 0
  /** @type {((req: any) => any) | null} */
  let script = null
  /** @type {((req: any) => any) | null} */
  let otherScript = null

  /** @param {http.IncomingHttpHeaders} headers */
  const accountOf = (headers) => {
    const got = headers.authorization
    if (got === undefined) return 'absent'
    return byToken.get(String(got)) ?? 'other'
  }
  /** @param {http.IncomingHttpHeaders} headers */
  const safeHeaders = (headers) => Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, SENSITIVE.has(k) ? `<${String(v).length} chars>` : v]))

  /** @param {any} entry */
  function record(entry) {
    const row = { seq: entry.seq ?? ++seq, t: entry.t ?? Date.now() - o.t0, ...entry }
    records.push(row)
    appendFileSync(logFile, JSON.stringify(row) + '\n')
    for (const w of [...waiters]) if (w.pred(row)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(row) }
    return row
  }
  /** @param {http.ServerResponse} res @param {any} entry @param {string} outcome */
  function refuse(res, entry, outcome) {
    record({ ...entry, status: 404, outcome })
    res.writeHead(404, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(NOT_SERVED) })
    res.end(NOT_SERVED)
  }
  /** @param {http.IncomingMessage} req */
  async function readBody(req) {
    const chunks = []
    for await (const c of req) chunks.push(c)
    return Buffer.concat(chunks)
  }

  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} via @param {string | null} tunnelHost */
  async function handle(req, res, via, tunnelHost) {
    const arrival = { seq: ++seq, t: Date.now() - o.t0 }
    const url = new URL(req.url ?? '/', 'http://placeholder')
    const host = tunnelHost ?? req.headers.host ?? null
    const raw = await readBody(req)
    const entry = {
      ...arrival, via, method: req.method, host, path: url.pathname + url.search,
      reqClass: req.headers['x-claude-code-request-class'] ?? null,
      sessionHeader: req.headers['x-claude-code-session-id'] ?? null,
      account: accountOf(req.headers), headers: safeHeaders(req.headers), bodyBytes: raw.length,
    }
    if (via === 'proxy-http') return refuse(res, entry, 'refused:plain-proxy-request')
    const isMessages = req.method === 'POST' && url.pathname === '/v1/messages' && String(host).toLowerCase().split(':')[0] === 'api.anthropic.com'
    if (!isMessages) {
      if (otherScript) {
        let parsed = null
        try { parsed = JSON.parse(raw.toString('utf8')) } catch { /* 表单或空 */ }
        let step
        try { step = await otherScript({ seq: entry.seq, method: req.method, host, path: entry.path, body: parsed, account: entry.account }) } catch { step = undefined }
        if (step) {
          const payload = JSON.stringify(step.json ?? {})
          record({ ...entry, status: step.status ?? 200, outcome: `answered-other:${step.label ?? 'other'}` })
          res.writeHead(step.status ?? 200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...(step.headers ?? {}) })
          return res.end(payload)
        }
      }
      return refuse(res, entry, 'refused:not-messages')
    }
    let body = null
    try { body = JSON.parse(raw.toString('utf8')) } catch { /* 照答 */ }
    const bodyFile = `bodies/${String(entry.seq).padStart(4, '0')}.json`
    writeFileSync(join(o.resultsDir, bodyFile), raw)
    Object.assign(entry, { bodyFile, model: body?.model ?? null, stream: body?.stream ?? null, toolCount: Array.isArray(body?.tools) ? body.tools.length : null })
    if (entry.account === 'other' || entry.account === 'absent') {
      record({ ...entry, status: 401, outcome: 'credential-mismatch' })
      const err = JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'harness upstream: credential is not a fixture value' } })
      res.writeHead(401, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(err) })
      return res.end(err)
    }
    const request = { seq: entry.seq, path: entry.path, reqClass: entry.reqClass, account: entry.account, sessionHeader: entry.sessionHeader, body, bodyFile }
    let step
    try { step = script ? await script(request) : undefined } catch (e) { step = { error: { status: 500, type: 'api_error', message: `harness script threw: ${/** @type {any} */ (e)?.message ?? e}` } } }
    step ??= { text: 'ok', label: 'default' }
    await answer(res, request, step, entry)
  }

  /** @param {http.ServerResponse} res @param {any} request @param {any} step @param {any} entry */
  async function answer(res, request, step, entry) {
    if (step.stallMs) await sleep(step.stallMs)
    if (step.handler) { record({ ...entry, status: null, outcome: `answered:${step.label ?? 'handler'}` }); return step.handler(request, res) }
    if (step.error) {
      const e = step.error
      const payload = e.body ?? JSON.stringify({ type: 'error', error: { type: e.type ?? 'api_error', message: e.message ?? 'harness error' } })
      record({ ...entry, status: e.status ?? 500, outcome: `answered:${step.label ?? 'error'}` })
      res.writeHead(e.status ?? 500, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...(e.headers ?? {}) })
      return res.end(payload)
    }
    const blocks = (step.blocks ?? [
      ...(step.text !== undefined ? [{ type: 'text', text: step.text }] : []),
      ...(step.toolUse ? [{ type: 'tool_use', ...step.toolUse }] : []),
    ]).map((/** @type {any} */ b) => ({ ...b }))
    for (const b of blocks) if (b.type === 'tool_use' && !b.id) b.id = `toolu_h1_${String(++toolSeq).padStart(4, '0')}`
    const stopReason = step.stop_reason ?? (blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn')
    const msgId = `msg_h1_${String(++msgSeq).padStart(4, '0')}`
    const usage = { input_tokens: Math.max(1, Math.round((entry.bodyBytes ?? 0) / 4)), output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
    const model = request.body?.model ?? 'harness-model'
    record({ ...entry, status: 200, outcome: `answered:${step.label ?? (stopReason === 'tool_use' ? 'tool_use' : 'text')}`, messageId: msgId, toolUseIds: blocks.filter((b) => b.type === 'tool_use').map((b) => b.id) })
    if (request.body?.stream === false) {
      const content = blocks.map((b) => (b.type === 'tool_use' ? { type: 'tool_use', id: b.id, name: b.name, input: b.input ?? {} } : { type: 'text', text: b.text }))
      const payload = JSON.stringify({ id: msgId, type: 'message', role: 'assistant', model, content, stop_reason: stopReason, stop_sequence: null, usage: { ...usage, output_tokens: 12 } })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...(step.headers ?? {}) })
      return res.end(payload)
    }
    /** @type {Array<[string, any]>} */
    const events = [['message_start', { type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage } }]]
    blocks.forEach((b, index) => {
      if (b.type === 'text') {
        events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }])
        events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } }])
      } else if (b.type === 'tool_use') {
        events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } }])
        events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input ?? {}) } }])
      }
      events.push(['content_block_stop', { type: 'content_block_stop', index }])
    })
    events.push(['message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 12 } }])
    events.push(['message_stop', { type: 'message_stop' }])
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': `req_h1_${String(msgSeq).padStart(4, '0')}`, ...(step.headers ?? {}) })
    for (const [name, data] of events) {
      if (res.destroyed) break
      res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    res.end()
  }

  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set()
  const track = (/** @type {import('node:net').Socket} */ s) => { sockets.add(s); s.on('close', () => sockets.delete(s)) }
  const inner = https.createServer({ key: o.tls.key, cert: o.tls.cert }, (req, res) => {
    res.on('error', () => {})
    handle(req, res, 'tunnel', /** @type {any} */ (req.socket).servername ?? /** @type {any} */ (req.socket).__connectHost ?? null).catch((e) => { try { res.destroy(e) } catch { /* 已关 */ } })
  })
  inner.on('tlsClientError', (err, socket) => record({ via: 'tunnel', method: 'TLS', host: /** @type {any} */ (socket)?.__connectHost ?? null, path: null, outcome: 'tls-error', error: String(/** @type {any} */ (err)?.code ?? err?.message ?? err) }))
  const front = http.createServer((req, res) => { handle(req, res, 'proxy-http', null).catch((e) => { try { res.destroy(e) } catch { /* 已关 */ } }) })
  front.on('connect', (req, socket, head) => {
    track(/** @type {any} */ (socket))
    socket.on('error', () => {})
    const [host] = String(req.url).split(':')
    if (!hostMatches(String(host))) {
      record({ via: 'connect', method: 'CONNECT', host: req.url, path: null, account: accountOf(req.headers), status: 403, outcome: 'refused:connect-host' })
      socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n')
      return
    }
    record({ via: 'connect', method: 'CONNECT', host: req.url, path: null, status: 200, outcome: 'tunnel-opened' })
    ;/** @type {any} */ (socket).__connectHost = host
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head?.length) socket.unshift(head)
    inner.emit('connection', socket)
  })
  front.on('connection', track)

  return {
    records,
    /** fn(request) → 一步；不给或回 undefined 时答一句 'ok'。 @param {((req: any) => any) | null} fn */
    script(fn) { script = fn },
    /** @param {((req: any) => any) | null} fn */
    other(fn) { otherScript = fn },
    /** @param {(row: any) => boolean} pred @param {number} [timeoutMs] */
    waitFor(pred, timeoutMs = 60_000) {
      const hit = records.find(pred)
      if (hit) return Promise.resolve(hit)
      return new Promise((resolve, reject) => {
        const w = { pred, resolve, timer: setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error('upstream.waitFor 超时')) }, timeoutMs) }
        waiters.push(w)
      })
    },
    listen() { return new Promise((resolve, reject) => { front.once('error', reject); front.listen(o.port, '127.0.0.1', () => resolve(undefined)) }) },
    async close() {
      for (const w of waiters.splice(0)) clearTimeout(w.timer)
      for (const s of sockets) s.destroy()
      await new Promise((r) => front.close(() => r(undefined)))
      await new Promise((r) => inner.close(() => r(undefined)))
    },
  }
}

/**
 * 常用的编排：主循环请求（请求种类 main、带工具）依次取 steps（取完答 after），别的请求答 other。一步可以是函数：拿这次请求算出那一步。
 * @param {Array<object | ((req: any) => object)>} steps @param {{ after?: object, other?: object, isMain?: (req: any) => boolean }} [rest]
 */
export function queue(steps, rest = {}) {
  const left = [...steps]
  const isMain = rest.isMain ?? ((/** @type {any} */ req) => req.reqClass === 'main' && Array.isArray(req.body?.tools) && req.body.tools.length > 0)
  return (/** @type {any} */ req) => {
    if (isMain(req)) {
      const step = left.length ? left.shift() : (rest.after ?? { text: '[harness: no step left]', label: 'no-step-left' })
      return typeof step === 'function' ? step(req) : step
    }
    return rest.other ?? { text: 'ok', label: 'other' }
  }
}
