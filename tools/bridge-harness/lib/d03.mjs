// d03 各行（DSH 0.3 升级的核对，UT4 从试探分支收编；不是产品代码）共用。在 DSH 进程里、沙箱的回环上。
//   - 一个假的厂商上游（Kimi 的 /coding/v1、Grok 的 cli-chat-proxy、ChatGPT 的 backend-api、OpenCode Go 的 /inference/go 与 /zen/go、两家的 auth），只答这几行要的几条路径，
//     每个请求记下原始请求头（Authorization 一类只记长度）与请求体（zstd 解开），给「线上的请求长什么样」用。
//   - 改指：包一层 globalThis.fetch，把这几家的 https 地址改指这个上游（同 poc/kimi-pi/real/real-lib.mjs 的 installRedirect，
//     init 原样转交）；本模块与 DSH 的 pi 适配器每次请求都现取 globalThis.fetch，所以都会经过它。别的地址原样放过，记下。
//   - 夹具账号：Grok、ChatGPT 各一个原生登录型的号（凭据包现编，经 DSH 的凭据服务写进临时 home），记录写进 accounts.json 后重载插件。
// key 与令牌都是现编的，从不是真值。
import http from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { zstdDecompressSync, gunzipSync, brotliDecompressSync, inflateSync } from 'node:zlib'
import { PROTOCOLS, keyOfRequest, protocolOfPath, textSse } from '../../../tests/fixtures/opencode/replies.mjs'
import { config, moduleEntry, stateJson, stateDir } from './inside.mjs'

const SENSITIVE = new Set(['authorization', 'x-api-key', 'cookie', 'proxy-authorization'])
/** 改指的几家：前缀 → 上游里的路径前缀。 */
export const VENDOR_BASES = Object.freeze([
  ['https://api.kimi.com/', '/kimi/'],
  ['https://opencode.ai/', '/opencode/'],
  ['https://cli-chat-proxy.grok.com/', '/grok/'],
  ['https://chatgpt.com/', '/chatgpt/'],
  ['https://auth.x.ai/', '/xai-auth/'],
  ['https://accounts.x.ai/', '/xai-accounts/'],
  ['https://auth.openai.com/', '/openai-auth/'],
])
export const ANSWER = Object.freeze({ kimi: 'd03 kimi ok', grok: 'd03 grok ok', chatgpt: 'd03 chatgpt ok', opencode: 'd03 opencode ok' })

const b64 = (/** @type {unknown} */ value) => Buffer.from(JSON.stringify(value)).toString('base64url')
/** 像 JWT 的令牌（不验签，载荷能读）。 @param {Record<string, unknown>} claims */
export const jwt = (claims) => b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ ...claims, d03: randomBytes(6).toString('hex') }) + '.d03sig' + randomBytes(8).toString('hex')

// 标着的缺省（high）在厂商的次序里、排好之后都不在头尾：取错成哪一头都看得见
const GROK_MODELS = [
  { id: 'grok-4.6', model: 'grok-4.6', name: 'Grok 4.6', context_window: 500000, api_backend: 'responses', max_completion_tokens: 64000, reasoning_efforts: [{ value: 'xhigh' }, { value: 'high', label: 'High Effort', default: true }, { value: 'medium' }, { value: 'low' }] },
]
const GROK_BILLING = { config: { creditUsagePercent: 25, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-12-14T00:00:00Z', end: '2099-11-28T00:00:00Z' }, prepaidBalance: {}, onDemandCap: { val: '1000' } }, subscription_tier: 'SuperGrok' }
const CHATGPT_MODELS = [
  { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', context_window: 500000, default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }], visibility: 'list', use_responses_lite: true, priority: 1 },
]
const resetIn = (/** @type {number} */ s) => Math.floor(Date.now() / 1000) + s
const WHAM = () => ({
  plan_type: 'plus',
  rate_limit: { allowed: true, limit_reached: false,
    primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_after_seconds: 3600, reset_at: resetIn(3600) },
    secondary_window: { used_percent: 40, limit_window_seconds: 604800, reset_after_seconds: 86400, reset_at: resetIn(86400) } },
  credits: { has_credits: false, unlimited: false, balance: '0' },
})
/** OpenCode Go 的用量：三个窗口各用了多少（5 小时、一周、一个月），不给就是 20、30、40。 @param {{ rolling?: number, weekly?: number, monthly?: number }} [used] */
const GO_USAGE = ({ rolling = 20, weekly = 30, monthly = 40 } = {}) => {
  const row = (/** @type {number} */ percent, /** @type {number} */ inSeconds) => ({ percent, status: 'ok', resetsAt: new Date(resetIn(inSeconds) * 1000).toISOString() })
  return { usage: { rolling: row(rolling, 3600), weekly: row(weekly, 86400), monthly: row(monthly, 864000) } }
}
const RESP_USAGE = { input_tokens: 50, output_tokens: 5, total_tokens: 55, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } }
/** Responses 的一段文字回答（同 tests/grok-adapter.test.mjs、chatgpt-adapter.test.mjs 的 textTurn）。 @param {string} text @param {string} model */
const responsesText = (text, model) => [
  { type: 'response.created', response: { id: 'resp_d03', status: 'in_progress', output: [] } },
  { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_d03', role: 'assistant', status: 'in_progress', content: [] } },
  { type: 'response.output_text.delta', item_id: 'msg_d03', output_index: 0, content_index: 0, delta: text },
  { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_d03', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] } },
  { type: 'response.completed', response: { id: 'resp_d03', status: 'completed', model, usage: RESP_USAGE, output: [{ type: 'message', id: 'msg_d03', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }] } },
]
/** OpenAI Chat Completions 的一段文字回答（Kimi，同 poc/kimi-pi 的 okChunks 的样子）。 @param {string} text @param {string} model */
const completionChunks = (text, model) => {
  const base = { id: 'chatcmpl-d03', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model }
  return [
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 4, total_tokens: 44 } },
  ]
}

/** OpenAI Chat Completions 的一次工具调用，参数原样照给的字串发（d03-kimi-retry 用它造坏参数）。 @param {string} name @param {string} args @param {string} model */
export const toolCallChunks = (name, args, model) => {
  const base = { id: 'chatcmpl-d03-tool', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model }
  return [
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_d03_1', type: 'function', function: { name, arguments: '' } }] }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args } }] }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 40, completion_tokens: 6, total_tokens: 46 } },
  ]
}
/** @typedef {{ label: string, events: unknown[], status?: undefined, body?: undefined, retryAfter?: undefined } | { label: string, status: number, body: unknown, retryAfter?: string, events?: undefined }} KimiAnswer 剧本里的一次回答 */

/** @typedef {{ label: string, sse: string, status?: undefined } | { label: string, status: number, body: unknown, retryAfter?: string, sse?: undefined }} OpencodeAnswer 同上，OpenCode 的（sse 是整段回答） */

/** 请求体：按 content-encoding 解开，能读成 JSON 就读。 @param {Buffer} raw @param {string | undefined} encoding */
function decodeBody(raw, encoding) {
  let buf = raw
  try {
    if (encoding === 'zstd') buf = zstdDecompressSync(raw)
    else if (encoding === 'gzip') buf = gunzipSync(raw)
    else if (encoding === 'br') buf = brotliDecompressSync(raw)
    else if (encoding === 'deflate') buf = inflateSync(raw)
  } catch (error) { return { text: null, json: null, decodeError: String(/** @type {any} */ (error)?.message ?? error) } }
  const text = buf.toString('utf8')
  let json = null
  try { json = JSON.parse(text) } catch { /* 表单或空 */ }
  return { text, json, decodeError: null }
}

/** 请求体的形状：顶层键、模型、消息数、工具数、有没有 stream，不带全文。 @param {any} json */
export function bodyShape(json) {
  if (json === null || typeof json !== 'object') return null
  return {
    keys: Object.keys(json).sort(), model: json.model ?? null, stream: json.stream ?? null,
    messages: Array.isArray(json.messages) ? json.messages.length : null, input: Array.isArray(json.input) ? json.input.length : null,
    tools: Array.isArray(json.tools) ? json.tools.length : null,
    // responses 协议里 pi 对新的 GPT 把工具放进 input 的 additional_tools 一项，顶层没有 tools
    additionalTools: Array.isArray(json.input) ? json.input.filter((/** @type {any} */ x) => x?.type === 'additional_tools').reduce((/** @type {number} */ n, /** @type {any} */ x) => n + (x.tools?.length ?? 0), 0) : null,
    toolNames: Array.isArray(json.tools) ? json.tools.map((/** @type {any} */ t) => t?.name ?? t?.function?.name ?? null) : null,
    roles: Array.isArray(json.messages) ? json.messages.map((/** @type {any} */ m) => m?.role ?? null) : Array.isArray(json.input) ? json.input.map((/** @type {any} */ m) => m?.role ?? m?.type ?? null) : null,
    streamOptions: json.stream_options ?? null, reasoning: json.reasoning ?? json.reasoning_effort ?? null, store: json.store ?? null,
    include: json.include ?? null, promptCacheKey: typeof json.prompt_cache_key === 'string' ? '<set>' : null, toolChoice: json.tool_choice ?? null,
    maxTokens: json.max_tokens ?? json.max_completion_tokens ?? json.max_output_tokens ?? null, thinking: json.thinking ?? null,
  }
}

/** 原始请求头（名字保留大小写与顺序），敏感的只记长度。 @param {string[]} raw */
const safeRawHeaders = (raw) => {
  /** @type {Array<[string, string]>} */
  const out = []
  for (let i = 0; i < raw.length; i += 2) out.push([raw[i], SENSITIVE.has(raw[i].toLowerCase()) ? `<${raw[i + 1].length} chars${raw[i + 1].startsWith('Bearer ') ? ', Bearer' : ''}>` : raw[i + 1]])
  return out
}

/** 这个进程的假厂商上游（第一次要时起，端口是 DSH 端口 + 5，在沙箱自己的网络命名空间里）。 */
export async function vendorUpstream() {
  const g = /** @type {any} */ (globalThis)
  if (g.__d03Vendor !== undefined) return g.__d03Vendor
  const c = config()
  const port = c.port + 5
  /** @type {any[]} */
  const records = []
  /** Kimi 推理请求的剧本（d03-kimi-retry 用）：回 null 就照缺省答。 @type {((req: { apiKey: string, model: string }) => KimiAnswer | null) | null} */
  let kimiScript = null
  /** OpenCode 推理请求的剧本（d03-opencode 用）：回 null 就照缺省答一句；body 是请求体，回 Promise 就等它（停在这一步的模型流里）。 @type {((req: { apiKey: string | null, keyHeader: string | null, protocol: string, model: string, body: any }) => OpencodeAnswer | null | Promise<OpencodeAnswer | null>) | null} */
  let opencodeScript = null
  /** 各把 key 用了多少（d03-forge-context 用）；没给的照缺省。 @type {((apiKey: string | null) => { rolling?: number, weekly?: number, monthly?: number } | undefined) | null} */
  let opencodeUsage = null
  mkdirSync(join(c.resultsDir, 'bodies'), { recursive: true })
  const server = http.createServer((req, res) => { handle(req, res).catch((error) => { try { res.writeHead(500); res.end(String(error?.message ?? error)) } catch { /* 已关 */ } }) })
  const handle = async (/** @type {http.IncomingMessage} */ req, /** @type {http.ServerResponse} */ res) => {
    res.on('error', () => {})
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks)
    const decoded = decodeBody(raw, /** @type {string | undefined} */ (req.headers['content-encoding']))
    const url = new URL(req.url ?? '/', 'http://placeholder')
    const [, vendor] = url.pathname.split('/')
    const path = url.pathname.slice(vendor.length + 1) + url.search
    const rec = {
      n: records.length + 1, t: Date.now() - c.t0, vendor, method: req.method, path, httpVersion: req.httpVersion,
      rawHeaders: safeRawHeaders(req.rawHeaders), bodyBytes: raw.length, bodyShape: bodyShape(decoded.json), decodeError: decoded.decodeError,
      status: 0, answered: '', scripted: /** @type {string | null} */ (null),
    }
    records.push(rec)
    writeFileSync(join(c.resultsDir, 'bodies', `d03-${String(rec.n).padStart(3, '0')}-${vendor}.txt`), decoded.text ?? raw.toString('base64'))
    const json = (/** @type {number} */ status, /** @type {unknown} */ body, /** @type {Record<string, string>} */ extra = {}) => { rec.status = status; rec.answered = 'json'; const s = JSON.stringify(body); res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s), ...extra }); res.end(s) }
    const sse = (/** @type {unknown[]} */ events, /** @type {boolean} */ done) => {
      rec.status = 200; rec.answered = 'sse'
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      for (const e of events) res.write('data: ' + JSON.stringify(e) + '\n\n')
      if (done) res.write('data: [DONE]\n\n')
      res.end()
    }
    const model = decoded.json?.model ?? 'unknown'
    if (vendor === 'kimi') {
      if (req.method === 'GET' && path.startsWith('/coding/v1/usages')) return json(200, JSON.parse(readFileSync(join(c.copyDir, 'tests', 'fixtures', 'kimi', 'usages-2026-12-03.json'), 'utf8')))
      if (req.method === 'POST' && path === '/coding/v1/chat/completions') {
        const answer = kimiScript?.({ apiKey: String(req.headers.authorization ?? '').replace(/^Bearer /, ''), model }) ?? null
        if (answer === null) return sse(completionChunks(ANSWER.kimi, model), true)
        // 剧本只记它自己给的标签（哪把 key、第几段），key 的值不进记录
        rec.scripted = answer.label
        if (answer.events !== undefined) return sse(answer.events, true)
        return json(answer.status, answer.body, answer.retryAfter === undefined ? {} : { 'retry-after': answer.retryAfter })
      }
    }
    if (vendor === 'opencode') {
      if (req.method === 'GET' && path === '/inference/go/v1/models') return json(200, JSON.parse(readFileSync(join(c.copyDir, 'tests', 'fixtures', 'opencode', 'models-2026-12-25.json'), 'utf8')))
      if (req.method === 'GET' && path === '/zen/go/v1/usage') {
        const key = keyOfRequest((name) => { const value = req.headers[name]; return typeof value === 'string' ? value : null })
        return json(200, GO_USAGE(opencodeUsage?.(key?.apiKey ?? null)))
      }
      const protocol = req.method === 'POST' ? protocolOfPath(path.split('?')[0]) : null
      if (protocol !== null) {
        const key = keyOfRequest((name) => { const value = req.headers[name]; return typeof value === 'string' ? value : null })
        const answer = await opencodeScript?.({ apiKey: key?.apiKey ?? null, keyHeader: key?.header ?? null, protocol, model, body: decoded.json }) ?? null
        if (answer !== null) rec.scripted = answer.label
        if (answer !== null && answer.sse === undefined) return json(answer.status, answer.body, answer.retryAfter === undefined ? {} : { 'retry-after': answer.retryAfter })
        // key 不在该在的头里：照真的那样拒
        if (key?.header !== PROTOCOLS[protocol].keyHeader) return json(401, { type: 'error', error: { type: 'AuthError', message: 'Missing API key.' } })
        rec.status = 200; rec.answered = 'sse'
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        return void res.end(answer?.sse ?? textSse(protocol, ANSWER.opencode, model))
      }
    }
    if (vendor === 'grok') {
      if (req.method === 'GET' && path === '/v1/models') return json(200, { data: GROK_MODELS })
      if (req.method === 'GET' && path === '/v1/billing?format=credits') return json(200, GROK_BILLING)
      if (req.method === 'GET' && path === '/v1/user?include=subscription') return json(200, { subscriptionTier: 'SuperGrok', email: 'd03-fixture@example.invalid' })
      if (req.method === 'POST' && path === '/v1/responses') return sse(responsesText(ANSWER.grok, model), true)
    }
    if (vendor === 'chatgpt') {
      if (req.method === 'GET' && path.startsWith('/backend-api/codex/models?')) return json(200, { models: CHATGPT_MODELS })
      if (req.method === 'GET' && path === '/backend-api/wham/usage') return json(200, WHAM())
      if (req.method === 'POST' && path === '/backend-api/codex/responses') return sse(responsesText(ANSWER.chatgpt, model), false)
    }
    return json(404, { error: { message: 'd03 fake upstream: not served', path } })
  }
  g.__d03Vendor = new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve({ port, records, scriptKimi: (/** @type {typeof kimiScript} */ fn) => { kimiScript = fn }, scriptOpencode: (/** @type {typeof opencodeScript} */ fn) => { opencodeScript = fn }, usageOpencode: (/** @type {typeof opencodeUsage} */ fn) => { opencodeUsage = fn }, origin: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r(undefined))) }))
  })
  return g.__d03Vendor
}

/** 包一层 globalThis.fetch：那几家的地址改指假上游，别的原样放过（都记下）。一个进程只装一次。 @param {string} origin */
export function installRedirect(origin) {
  const g = /** @type {any} */ (globalThis)
  if (g.__d03Redirect !== undefined) return g.__d03Redirect
  const original = globalThis.fetch
  const seen = { redirected: /** @type {Record<string, number>} */ ({}), passed: /** @type {string[]} */ ([]) }
  const wrapper = function fetch(/** @type {any} */ input, /** @type {any} */ init) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
    if (typeof url === 'string') {
      for (const [from, to] of VENDOR_BASES) {
        if (url.startsWith(from)) {
          const target = origin + to + url.slice(from.length)
          seen.redirected[from] = (seen.redirected[from] ?? 0) + 1
          // @ts-ignore
          if (input instanceof Request) return original.call(this, new Request(target, input), init)
          // @ts-ignore
          return original.call(this, target, init)
        }
      }
      if (!url.startsWith('http://127.0.0.1')) seen.passed.push(url.replace(/token=[^&]*/g, 'token=…').slice(0, 160))
    }
    // @ts-ignore
    return original.call(this, input, init)
  }
  globalThis.fetch = /** @type {any} */ (wrapper)
  g.__d03Redirect = { seen, restore() { if (globalThis.fetch === /** @type {any} */ (wrapper)) globalThis.fetch = original } }
  return g.__d03Redirect
}

/** accountIdFor（同 core/ids.js）。 */
const accountIdFor = (/** @type {string} */ provider, /** @type {string} */ identity) => createHash('sha256').update(provider + ':' + identity).digest('hex').slice(0, 12)

/**
 * Grok、ChatGPT 各一个原生登录型的夹具号：凭据包（现编的令牌，过期时间在一天后）经 DSH 的凭据服务写进临时 home，
 * 记录照 host/service.js 登录成功时的写法（runtime-slot、tokenRef 带本插件的前缀、ChatGPT 带池 codex）并进 accounts.json，再重载插件。
 * @param {any} h
 */
export async function seedNativeAccounts(h) {
  const credentials = h.ctx.get('credentials')
  if (typeof credentials?.set !== 'function') throw new Error('DSH 的凭据服务不能写（ctx.get("credentials").set 不在）')
  const { buildBundle } = await import(pathToFileURL(join(config().copyDir, 'providers', 'grok', 'oauth.js')).href)
  const { buildCodexBundle } = await import(pathToFileURL(join(config().copyDir, 'providers', 'chatgpt', 'codex-oauth.js')).href)
  const expiresAt = Date.now() + 24 * 3600_000
  const out = {}
  const now = Date.now()
  /** @type {any[]} */
  const records = []
  for (const provider of ['grok', 'chatgpt']) {
    const slot = randomBytes(6).toString('hex')
    const tokenRef = ('FORGE_SUBSCRIPTION_' + provider + '_').toUpperCase() + slot.toUpperCase()
    const accessToken = jwt(provider === 'grok' ? { sub: 'd03-grok-user', exp: Math.floor(expiresAt / 1000) } : { exp: Math.floor(expiresAt / 1000), 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-d03-0001' } })
    const refreshToken = 'rt_d03_' + randomBytes(20).toString('hex')
    const bundle = provider === 'grok'
      ? buildBundle({ accessToken, refreshToken, expiresAt, sub: 'd03-grok-user', email: null })
      : buildCodexBundle({ accessToken, refreshToken, expiresAt, chatgptAccountId: 'acc-d03-0001', chatgptUserId: 'user-d03', plan: 'plus', email: null, idToken: null, lastRefresh: now })
    await credentials.set(tokenRef, bundle)
    const identity = 'slot:' + slot
    const accountId = accountIdFor(provider, identity)
    records.push({
      provider, accountId, identity, label: 'd03 ' + provider, enabled: true, pinned: false, multiplier: 1,
      source: { kind: 'runtime-slot', slot, auth: provider === 'grok' ? 'device' : 'codex-device', managed: true, tokenRef, ...(provider === 'chatgpt' ? { pool: 'codex' } : {}) },
      createdAt: now,
    })
    ;/** @type {any} */ (out)[provider] = { accountId, tokenRef: '<FORGE_SUBSCRIPTION_' + provider.toUpperCase() + '_slot>' }
  }
  const file = join(stateDir(h), 'accounts.json')
  const current = stateJson(h, 'accounts.json') ?? { version: 1, accounts: [], removed: [], switches: [] }
  writeFileSync(file, JSON.stringify({ ...current, accounts: [...current.accounts, ...records] }, null, 2) + '\n')
  const entry = moduleEntry(h)
  if (entry === null) throw new Error('找不到 @forge/subscription 的 Loader 行')
  const config0 = entry.options.config ?? {}
  const idleMs = (config0.bridge?.claude?.idleMs ?? 600_000) + 1_000
  await entry.update({ config: { ...config0, bridge: { ...(config0.bridge ?? {}), claude: { ...(config0.bridge?.claude ?? {}), idleMs, enabled: true } } } })
  return out
}
