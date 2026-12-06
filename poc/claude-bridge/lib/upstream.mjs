// 假上游：回环上的 Anthropic Messages 端点，两种装法。只用 Node 自带的模块。
//
//   base-url：普通 HTTP 服务，CLI 由 ANTHROPIC_BASE_URL 指过来。
//   proxy   ：HTTP 代理（HTTPS_PROXY 指过来）。CONNECT 到 Anthropic 一族主机的隧道用夹具 CA 签的证书终结，
//             里面照 base-url 一样答；CONNECT 到别的主机一律 403；明文的代理请求（绝对 URI）一律 404。
//
// 只答 POST /v1/messages（流式 SSE）。别的一律拒：固定 404，HEAD /api/hello 与 count_tokens 也一样，只是记下的结局不同。
// 每个请求按到达顺序记一行：方法、主机、路径、请求种类（x-claude-code-request-class）、结局、凭据是否等于夹具值。
// 凭据的值不记；请求体另存一份（运行目录里，不进仓库）。
import http from 'node:http'
import https from 'node:https'
import { appendFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const NOT_SERVED = JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'bench upstream: only POST /v1/messages is served' } })
const SENSITIVE = new Set(['authorization', 'x-api-key', 'cookie', 'proxy-authorization'])
/** 代理路上终结 TLS 的主机（与 run.mjs 签的证书的 SAN 一致）；别的主机 CONNECT 一律 403。 */
export const TLS_HOSTS = ['api.anthropic.com', '*.anthropic.com', 'anthropic.com', 'claude.ai', '*.claude.ai', 'claude.com', '*.claude.com']

function hostMatches(host) {
  const h = String(host).toLowerCase()
  return TLS_HOSTS.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.split('.').length === p.split('.').length : h === p))
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * @param {{ way: 'base-url'|'proxy', port: number, resultsDir: string, credential: { kind: 'oauth'|'apikey', value: string }, tls?: { key: string, cert: string }, t0?: number }} o
 */
export function createUpstream(o) {
  const t0 = o.t0 ?? Date.now()
  const bodiesDir = join(o.resultsDir, 'bodies')
  mkdirSync(bodiesDir, { recursive: true })
  const logFile = join(o.resultsDir, 'requests.jsonl')
  writeFileSync(logFile, '')
  const records = []
  const waiters = []
  let seq = 0
  let msgSeq = 0
  let toolSeq = 0
  let script = null
  let otherScript = null
  let credentialMismatches = 0

  function credentialOf(headers) {
    const want = o.credential.kind === 'oauth' ? `Bearer ${o.credential.value}` : o.credential.value
    const got = o.credential.kind === 'oauth' ? headers.authorization : headers['x-api-key']
    if (got === undefined) return 'absent'
    return got === want ? 'match' : 'mismatch'
  }

  function safeHeaders(headers) {
    const out = {}
    for (const [k, v] of Object.entries(headers)) out[k] = SENSITIVE.has(k) ? `<${k === 'authorization' && String(v).startsWith('Bearer ') ? 'Bearer ' : ''}${String(v).length} chars>` : v
    return out
  }

  /** entry.seq 在请求到达时就分好（到达顺序）；CONNECT、TLS 错误这类没有分的，记的时候分。 */
  function record(entry) {
    const row = { seq: entry.seq ?? ++seq, t: entry.t ?? Date.now() - t0, ...entry }
    records.push(row)
    appendFileSync(logFile, JSON.stringify(row) + '\n')
    for (const w of [...waiters]) if (w.pred(row)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(row) }
    return row
  }

  function refuse(res, entry, outcome) {
    record({ ...entry, status: 404, outcome })
    res.writeHead(404, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(NOT_SERVED) })
    res.end(NOT_SERVED)
  }

  async function readBody(req) {
    const chunks = []
    for await (const c of req) chunks.push(c)
    return Buffer.concat(chunks)
  }

  /** 一个 HTTP 请求（base-url 直连，或代理隧道里终结之后）。 */
  async function handle(req, res, via, tunnelHost) {
    const arrival = { seq: ++seq, t: Date.now() - t0 }
    const url = new URL(req.url, 'http://placeholder')
    const host = tunnelHost ?? req.headers.host ?? null
    const raw = await readBody(req)
    const entry = {
      ...arrival, via, method: req.method, host, path: url.pathname + url.search,
      reqClass: req.headers['x-claude-code-request-class'] ?? null,
      credential: credentialOf(req.headers), headers: safeHeaders(req.headers), bodyBytes: raw.length,
    }
    if (o.way === 'proxy' && via === 'proxy-http') return refuse(res, entry, 'refused:plain-proxy-request')
    if (url.pathname === '/api/hello') return refuse(res, entry, 'refused:hello')
    if (url.pathname === '/v1/messages/count_tokens') return refuse(res, entry, 'refused:count_tokens')
    const isMessagesHost = o.way === 'base-url' || String(host).toLowerCase().split(':')[0] === 'api.anthropic.com'
    if (!(req.method === 'POST' && url.pathname === '/v1/messages' && isMessagesHost)) {
      // 非 Messages 的路径缺省一律拒；case 用 other(fn) 给了处理函数、它回了一步 { status, json, headers?, label? } 时才照答（E4 起）。
      // 请求体不记（刷新请求里有刷新 token）；交给 fn 的只有方法、主机、路径与解析过的 JSON 正文。
      if (otherScript) {
        let parsed = null
        try { parsed = JSON.parse(raw.toString('utf8')) } catch { /* 表单或空 */ }
        let step
        try { step = await otherScript({ seq: entry.seq, method: req.method, host, path: entry.path, body: parsed }) } catch { step = undefined }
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
    try { body = JSON.parse(raw.toString('utf8')) } catch { /* 记下，照答 */ }
    const bodyFile = `bodies/${String(entry.seq).padStart(3, '0')}.json`
    writeFileSync(join(o.resultsDir, bodyFile), raw)
    entry.bodyFile = bodyFile
    entry.model = body?.model ?? null
    entry.stream = body?.stream ?? null
    entry.toolNames = Array.isArray(body?.tools) ? body.tools.map((t) => t.name ?? t.type) : null
    if (entry.credential !== 'match') {
      credentialMismatches += 1
      record({ ...entry, status: 401, outcome: 'credential-mismatch' })
      const err = JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'bench upstream: credential is not the fixture value' } })
      res.writeHead(401, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(err) })
      return res.end(err)
    }
    const request = { seq: entry.seq, method: req.method, path: entry.path, headers: req.headers, reqClass: entry.reqClass, body, via }
    let step
    try { step = script ? await script(request) : undefined } catch (e) { step = { error: { status: 500, type: 'api_error', message: `bench script threw: ${e?.message ?? e}` } } }
    step ??= { text: 'ok', label: 'default' }
    await answer(res, request, step, entry)
  }

  async function answer(res, request, step, entry) {
    if (step.stallMs) await sleep(step.stallMs)
    if (step.handler) { record({ ...entry, status: null, outcome: `answered:${step.label ?? 'handler'}` }); return step.handler(request, res) }
    if (step.error) {
      const e = step.error
      const payload = e.body ?? JSON.stringify({ type: 'error', error: { type: e.type ?? 'api_error', message: e.message ?? 'bench error' } })
      record({ ...entry, status: e.status ?? 500, outcome: `answered:${step.label ?? 'error'}` })
      res.writeHead(e.status ?? 500, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'request-id': `req_bench_e${String(entry.seq).padStart(4, '0')}`, ...(e.headers ?? {}) })
      return res.end(payload)
    }
    const blocks = step.blocks ?? [
      ...(step.text !== undefined ? [{ type: 'text', text: step.text }] : []),
      ...(step.toolUse ? [{ type: 'tool_use', ...step.toolUse }] : []),
    ]
    for (const b of blocks) if (b.type === 'tool_use' && !b.id) b.id = `toolu_bench_${String(++toolSeq).padStart(4, '0')}`
    const stopReason = step.stop_reason ?? (blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn')
    const msgId = `msg_bench_${String(++msgSeq).padStart(4, '0')}`
    const inputTokens = Math.max(1, Math.round((entry.bodyBytes ?? 0) / 4))
    const usage = { input_tokens: inputTokens, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, ...(step.usage ?? {}) }
    const events = [['message_start', { type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: request.body?.model ?? 'bench-model', content: [], stop_reason: null, stop_sequence: null, usage } }]]
    blocks.forEach((b, index) => {
      if (b.type === 'text') {
        events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }])
        events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } }])
      } else if (b.type === 'thinking') {
        events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } }])
        events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: b.thinking } }])
        events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: b.signature ?? 'bench-signature' } }])
      } else if (b.type === 'tool_use') {
        events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } }])
        events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input ?? {}) } }])
      }
      events.push(['content_block_stop', { type: 'content_block_stop', index }])
    })
    events.push(['message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: step.outputTokens ?? 12 } }])
    events.push(['message_stop', { type: 'message_stop' }])
    const cut = step.cutAfter ?? events.length
    record({ ...entry, status: 200, outcome: `answered:${step.label ?? (stopReason === 'tool_use' ? 'tool_use' : 'text')}`, messageId: msgId, toolUseIds: blocks.filter((b) => b.type === 'tool_use').map((b) => b.id), eventsSent: Math.min(cut, events.length) })
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': `req_bench_${String(msgSeq).padStart(4, '0')}`, ...(step.headers ?? {}) })
    for (const [name, data] of events.slice(0, cut)) {
      res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
      if (step.eventDelayMs) await sleep(step.eventDelayMs)
    }
    res.end()
  }

  const sockets = new Set()
  const track = (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)) }
  let front
  let inner = null
  if (o.way === 'base-url') {
    front = http.createServer((req, res) => { handle(req, res, 'direct').catch((e) => { try { res.destroy(e) } catch {} }) })
  } else {
    if (!o.tls) throw new Error('proxy 装法要夹具证书')
    inner = https.createServer({ key: o.tls.key, cert: o.tls.cert }, (req, res) => {
      handle(req, res, 'tunnel', req.socket.servername ?? req.socket.__benchConnectHost ?? null).catch((e) => { try { res.destroy(e) } catch {} })
    })
    inner.on('tlsClientError', (err, socket) => record({ via: 'tunnel', method: 'TLS', host: socket?.__benchConnectHost ?? null, path: null, outcome: 'tls-error', error: String(err?.code ?? err?.message ?? err) }))
    front = http.createServer((req, res) => { handle(req, res, 'proxy-http').catch((e) => { try { res.destroy(e) } catch {} }) })
    front.on('connect', (req, socket, head) => {
      track(socket)
      const [host, port] = String(req.url).split(':')
      const credential = credentialOf(req.headers)
      if (!hostMatches(host)) {
        record({ via: 'connect', method: 'CONNECT', host: req.url, path: null, credential, status: 403, outcome: 'refused:connect-host' })
        socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n')
        return
      }
      record({ via: 'connect', method: 'CONNECT', host: req.url, path: null, credential, status: 200, outcome: 'tunnel-opened' })
      socket.__benchConnectHost = host
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) socket.unshift(head)
      inner.emit('connection', socket)
      void port
    })
  }
  front.on('connection', track)

  return {
    records,
    get credentialMismatches() { return credentialMismatches },
    /** fn(request) → 一步（见 README）；不给或回 undefined 时答一句 'ok'。 */
    script(fn) { script = fn },
    /** 非 Messages 路径的处理：fn({ seq, method, host, path, body }) → { status, json, headers?, label? } 或 undefined（照旧拒）。缺省不设，一律拒。 */
    other(fn) { otherScript = fn },
    waitFor(pred, timeoutMs = 60_000) {
      const hit = records.find(pred)
      if (hit) return Promise.resolve(hit)
      return new Promise((resolve, reject) => {
        const w = { pred, resolve, timer: setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error('waitFor timeout')) }, timeoutMs) }
        waiters.push(w)
      })
    },
    listen() { return new Promise((resolve, reject) => { front.once('error', reject); front.listen(o.port, '127.0.0.1', () => resolve()) }) },
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise((r) => front.close(() => r()))
      if (inner) await new Promise((r) => inner.close(() => r()))
    },
  }
}

/**
 * 常用的编排：满足 pred 的请求依次取 steps（取完之后答 after），别的请求答 other。
 * @param {(req: any) => boolean} pred
 * @param {object[]} steps
 * @param {{ after?: object, other?: object }} [rest]
 */
export function queue(pred, steps, rest = {}) {
  const left = [...steps]
  return (req) => {
    if (pred(req)) return left.length ? left.shift() : (rest.after ?? { text: '[bench: no step left]', label: 'no-step-left' })
    return rest.other ?? { text: 'ok', label: 'other' }
  }
}

/** 请求里有没有某个名字的工具（主循环请求才带 DSH 的工具）。 */
export const hasTool = (name) => (req) => Array.isArray(req.body?.tools) && req.body.tools.some((t) => t.name === name)
