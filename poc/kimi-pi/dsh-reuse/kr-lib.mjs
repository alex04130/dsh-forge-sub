// kr-lib：一个池一个内层 DSH pi 适配器的接缝实验（kr-*）共用的东西。不是实验（没有 meta / run）。
// 从 ../dsh/kd-lib.mjs 复制来改的：探针换成 dsh-reuse/probe，端口换成 3241，key 多了几把，
// 假上游认得请求里的标签（tag=… want=…），回答可以「等齐了再乱序回」「出第一块后等放行」。
//   - 假上游：本机回环上的一个小 HTTP 服务，照 Kimi 编码端点的样子说 OpenAI Chat Completions（SSE 流式、
//     reasoning_content、tool_calls、Moonshot 写法的 choice.usage 带顶层 cached_tokens），逐个记下收到的请求（rawHeaders 原样、请求体），
//     按 key 脚本化：正常回答 / 出内容前的 HTTP 错误（JSON 或纯文字正文）/ 200 之后出内容前在流里报错 / 出第一块内容后失败 / 停住。
//   - 实验共用的 profile 补丁、环境变量、端口、假 key。
// 只用 Node 自带模块。假 key 都是编的字符串。
import { createServer } from 'node:http'

export const HERE = new URL('.', import.meta.url).pathname.replace(/\/$/, '')
export const PROBE_DIR = `${HERE}/probe`
/** 本组只用 3240–3249：runner 的 --port 3240，假上游 3241（在沙箱自己的网络命名空间里）。 */
export const UPSTREAM_PORT = 3241
export const BASE_URL = `http://127.0.0.1:${UPSTREAM_PORT}/coding/v1`
/** 假 key（编的）。BUILTIN 给 DSH 自带的 kimi-coding；A、B 是 forge-kimi 池里的；A2 是换过值的 A；C、D 是第二个池的；STRAY 是不属于任何请求的。 */
export const KEYS = Object.freeze({
  BUILTIN: 'sk-kimi-FAKE-builtin-route-000000000000',
  A: 'sk-kimi-FAKE-forge-key-A-1111111111111111',
  B: 'sk-kimi-FAKE-forge-key-B-2222222222222222',
  A2: 'sk-kimi-FAKE-forge-key-A-rotated-33333333',
  C: 'sk-kimi-FAKE-forge-key-C-4444444444444444',
  D: 'sk-kimi-FAKE-forge-key-D-5555555555555555',
  STRAY: 'sk-kimi-FAKE-stray-key-666666666666666666',
})
export const KEY_LABEL = Object.freeze(Object.fromEntries(Object.entries(KEYS).map(([label, value]) => [value, label])))
export const KIMI_MODEL = 'kimi-for-coding'

/** 本模块别的路由声明的重试策略（providers/grok/adapter.js:23-30，HEAD 8ef6bd6），写成 DSH 路由设置的样子给 kimi-coding 用。 */
export const MODULE_RETRY_CONFIG = Object.freeze({
  mode: 'normal', maxRetries: 5, retryableCodes: ['SERVER', 'TRANSPORT', 'TIMEOUT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'RATE_LIMIT'],
  backoff: { initialDelayMs: 500, maxDelayMs: 120_000, jitterRatio: 0.1 },
})
/** DSH 自带 kimi-coding 路由的配置：地址指向假上游，key 引用名 KIMI_API_KEY（值在进程环境里）。retry：'zero'（0 次）或 'module'（同本模块）。 */
export function kimiCodingPatch({ retry = 'zero', streamIdleTimeoutMs } = {}) {
  return {
    id: 'llm-pi-ai',
    config: {
      providers: {
        'kimi-coding': {
          apiKeyEnv: 'KIMI_API_KEY', baseURL: BASE_URL,
          retryPolicy: retry === 'module' ? MODULE_RETRY_CONFIG : { mode: 'normal', maxRetries: 0 },
          ...(streamIdleTimeoutMs === undefined ? {} : { streamIdleTimeoutMs }),
        },
      },
    },
  }
}
export const KIMI_CODING_PATCH = Object.freeze(kimiCodingPatch())
/** 关掉会话标题的模型请求：否则第一次主请求会另发一个 purpose:'session-title' 的请求到同一条路由，搅乱计数。 */
export const NO_TITLE_PATCH = Object.freeze({ id: 'session-title-llm', disabled: true })
export const PROBE_LINK = Object.freeze({ name: '@forge/kimi-dsh-pi-reuse-probe', path: PROBE_DIR })
/** 两个池：forge-kimi（A、B，外加没有值的 M）与 forge-kimi-p2（C、D）。 */
export const TWO_POOLS = 'forge-kimi=A,B,M;forge-kimi-p2=C,D'
/** DSH 进程的环境：假 key、探针的上游地址；探针的重试策略、自动切换、内层做法、池由 FORGE_KIMI_* 定。 */
export function env({ retry = 'zero', autoSwitch = false, idleMs, inner = 'pool', pools } = {}) {
  return {
    KIMI_API_KEY: KEYS.BUILTIN,
    FORGE_KIMI_KEY_A: KEYS.A,
    FORGE_KIMI_KEY_B: KEYS.B,
    FORGE_KIMI_KEY_C: KEYS.C,
    FORGE_KIMI_KEY_D: KEYS.D,
    FORGE_KIMI_PROBE_BASE_URL: BASE_URL,
    FORGE_KIMI_RETRY: retry,
    FORGE_KIMI_AUTO_SWITCH: autoSwitch ? '1' : '0',
    FORGE_KIMI_INNER: inner,
    ...(pools === undefined ? {} : { FORGE_KIMI_POOLS: pools }),
    ...(idleMs === undefined ? {} : { FORGE_KIMI_IDLE_MS: String(idleMs) }),
  }
}
export const ENV = Object.freeze(env())

/** 探针路由的控制面（plugin.js 放在 globalThis 上）。 */
export function probe() {
  const control = globalThis[Symbol.for('forge-kimi-dsh-reuse-probe')]
  if (control === undefined) throw new Error('forge-kimi 复用探针插件没有加载（profile 里没有 @forge/kimi-dsh-pi-reuse-probe？）')
  return control
}

/** 请求里最后一条 user 消息的文字（DSH 发来的 content 可能是字符串或分块）。 */
export function lastUserText(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : []
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user')
  if (lastUser === undefined) return ''
  return typeof lastUser.content === 'string' ? lastUser.content : (lastUser.content ?? []).map((p) => p.text ?? '').join('')
}
/**
 * 请求里的标签：「tag=xxx want=A」。取最后一条带标签的 user 消息（会话第一轮 DSH 会在用户那句话后面再放一条 user 消息，
 * 所以不能只看最后一条；之前各轮的标签在更早的消息里）。
 */
export function tagOf(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : []
  for (const m of [...msgs].reverse()) {
    if (m.role !== 'user') continue
    const text = typeof m.content === 'string' ? m.content : (m.content ?? []).map((p) => p.text ?? '').join('')
    const tag = /\btag=([\w.-]+)/.exec(text)?.[1]
    if (tag !== undefined) return { tag, want: /\bwant=(\w+)/.exec(text)?.[1] ?? null }
  }
  return { tag: null, want: null }
}

/** 等齐 n 个再一起放：arrive() 在第 n 个到达时全部 resolve（超时也放，记下超时）。 */
export function barrier(n, { timeoutMs = 20_000 } = {}) {
  const waiting = []
  let timedOut = false
  let released = false
  const release = () => { if (released) return; released = true; for (const w of waiting.splice(0)) w() }
  const timer = setTimeout(() => { timedOut = true; release() }, timeoutMs)
  return {
    arrive() {
      return new Promise((resolve) => {
        if (released) { resolve(); return }
        waiting.push(resolve)
        if (waiting.length >= n) { clearTimeout(timer); release() }
      })
    },
    get timedOut() { return timedOut },
    get arrived() { return waiting.length },
  }
}
/** 0..n-1 的一个随机排列。 */
export function shuffled(n) {
  const a = Array.from({ length: n }, (_, i) => i)
  for (let i = n - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]] }
  return a
}
/** 「等齐了再乱序回」：n 个请求都到了才开始回，第 k 个到的在 order[k] * stepMs 之后回。返回 plan 用的 hold(rec) 与记下的回答顺序。 */
export function shuffledRelease(n, { stepMs = 15, timeoutMs = 20_000 } = {}) {
  const gate = barrier(n, { timeoutMs })
  let order = shuffled(n)
  // 打乱后碰巧还是到达顺序（n=2 时一半机会）就倒过来：保证回答顺序与到达顺序不同
  if (n >= 2 && order.every((v, i) => v === i)) order = order.reverse()
  let arrivals = 0
  const answered = []
  return {
    order,
    answered,
    gate,
    async hold(tag) {
      const k = arrivals++
      await gate.arrive()
      await new Promise((r) => setTimeout(r, (order[k % n] ?? 0) * stepMs))
      answered.push(tag)
    },
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const CREATED = 1764900000

/** 一次正常回答的 SSE 块（Kimi 的写法：用量放在最后一块的 choice.usage 里，缓存命中是顶层 cached_tokens）。 */
function okChunks(spec, model, n) {
  const id = spec.id ?? `chatcmpl-kpi-${n}`
  const base = (choice) => ({ id, object: 'chat.completion.chunk', created: CREATED, model: spec.model ?? model, choices: [{ index: 0, ...choice }] })
  const out = [base({ delta: { role: 'assistant', content: '' }, finish_reason: null })]
  const pieces = (s) => (s.length <= 3 ? [s] : [s.slice(0, Math.ceil(s.length / 2)), s.slice(Math.ceil(s.length / 2))])
  if (spec.reasoning) for (const p of pieces(spec.reasoning)) out.push(base({ delta: { reasoning_content: p }, finish_reason: null }))
  if (spec.text) for (const p of pieces(spec.text)) out.push(base({ delta: { content: p }, finish_reason: null }))
  for (const [i, call] of (spec.toolCalls ?? []).entries()) {
    out.push(base({ delta: { tool_calls: [{ index: i, id: call.id, type: 'function', function: { name: call.name, arguments: '' } }] }, finish_reason: null }))
    for (const p of pieces(JSON.stringify(call.args ?? {}))) out.push(base({ delta: { tool_calls: [{ index: i, function: { arguments: p } }] }, finish_reason: null }))
  }
  const usage = spec.usage ?? { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
  const finish = spec.finish ?? ((spec.toolCalls ?? []).length > 0 ? 'tool_calls' : 'stop')
  out.push(base({ delta: {}, finish_reason: finish, usage }))
  return out
}

/**
 * 起假上游。plan({ key, keyLabel, n, nForKey, body, headers }) 返回这一次怎样答：
 *   { ok: { reasoning?, text?, toolCalls?: [{ id, name, args }], usage?, finish?, chunkDelayMs? } }
 *   { httpError: { status, body | rawBody, contentType?, headers? }, delayMs? }  出内容之前的 HTTP 错误
 *   { sseErrorBeforeContent: { message, type } }                       HTTP 200 之后、出内容前在流里报错
 *   { failAfterFirst: { text, how: 'destroy' | 'sse-error', error? } }  出第一块内容之后失败
 *   { stall: 'before-headers' | 'after-headers' | 'after-first', text? } 停住，直到客户端断开
 */
export async function startUpstream({ port = UPSTREAM_PORT, log = () => {}, lean = false } = {}) {
  const records = []
  const sockets = new Set()
  const waiters = new Set()
  let plan = () => ({ ok: { text: 'ok' } })
  let closing = false
  const perKey = new Map()
  const notify = () => { for (const w of [...waiters]) { const hit = records.find(w.pred); if (hit) { waiters.delete(w); w.resolve(hit) } } }

  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks).toString('utf8')
    let body = null
    try { body = JSON.parse(raw) } catch { body = raw }
    const auth = req.headers.authorization ?? ''
    const key = auth.startsWith('Bearer ') ? auth.slice(7) : null
    const keyLabel = key === null ? null : KEY_LABEL[key] ?? 'other'
    const nForKey = (perKey.get(keyLabel) ?? 0) + 1
    perKey.set(keyLabel, nForKey)
    const { tag, want } = tagOf(body)
    const rec = {
      n: records.length + 1, at: Date.now(), method: req.method, url: req.url, httpVersion: req.httpVersion,
      rawHeaders: [...req.rawHeaders], keyLabel, nForKey, tag, want, body, answer: null, outcome: 'pending', clientClosedEarly: null, closedAt: null,
    }
    if (lean) { rec.rawHeaders = []; rec.body = null } // r-memory：只留 key、标签、结局，不留请求体（记录本身不能算进内存）
    records.push(rec)
    queueMicrotask(notify) // 到达本身也唤醒等待者（回答还压着的请求也要等得到）
    res.on('close', () => {
      rec.closedAt = Date.now()
      rec.clientClosedEarly = !res.writableEnded && rec.serverDestroyed !== true && !closing
      if (rec.clientClosedEarly) rec.outcome += '+client-closed'
      notify()
    })
    let answer
    try { answer = await plan({ key, keyLabel, n: rec.n, nForKey, tag, want, body: lean ? null : body, headers: req.headers, rec }) } catch (error) { answer = { httpError: { status: 500, body: { error: { message: String(error), type: 'kpi_plan_error' } } } } }
    answer ??= { ok: { text: 'ok' } }
    rec.answer = answer.okAfterRelease ? { okAfterRelease: { text: answer.okAfterRelease.text } } : answer
    rec.answeredAt = Date.now()
    notify()
    const model = typeof body === 'object' && body !== null ? body.model : 'unknown'
    try {
      if (answer.delayMs) await sleep(answer.delayMs)
      if (res.destroyed) return
      if (answer.httpError) {
        const { status, body: errBody, rawBody, contentType = 'application/json', headers = {} } = answer.httpError
        res.writeHead(status, { 'content-type': contentType, ...headers })
        res.end(rawBody ?? JSON.stringify(errBody))
        rec.outcome = `http-${status}`
      } else if (answer.sseErrorBeforeContent) {
        // HTTP 200，SSE 先发 role 块（没有内容），隔一会儿在任何内容之前报错
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.flushHeaders()
        res.write(`data: ${JSON.stringify(okChunks({}, model, rec.n)[0])}\n\n`)
        await sleep(20)
        res.write(`data: ${JSON.stringify({ error: answer.sseErrorBeforeContent })}\n\n`)
        res.end()
        rec.outcome = 'sse-error-before-content'
      } else if (answer.stall === 'before-headers') {
        rec.outcome = 'stalled-before-headers'
      } else {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.flushHeaders()
        const write = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
        if (answer.stall === 'after-headers') { rec.outcome = 'stalled-after-headers'; return }
        if (answer.okAfterRelease) {
          // 出第一块内容后等放行，再把剩下的发完（看「停一个、别的照常」）
          const chunks = okChunks({ text: answer.okAfterRelease.text }, model, rec.n)
          write(chunks[0])
          write(chunks[1])
          rec.firstSentAt = Date.now()
          rec.outcome = 'holding-after-first'
          notify()
          await answer.okAfterRelease.release
          if (res.destroyed || res.writableEnded) return
          for (const chunk of chunks.slice(2)) write(chunk)
          res.write('data: [DONE]\n\n')
          res.end()
          rec.outcome = 'ok-after-release'
          return
        }
        if (answer.stall === 'after-first' || answer.failAfterFirst) {
          const text = answer.failAfterFirst?.text ?? answer.text ?? 'partial'
          const [first] = okChunks({ text }, model, rec.n)
          write(first)
          write(okChunks({ text }, model, rec.n)[1])
          if (answer.stall === 'after-first') { rec.outcome = 'stalled-after-first'; return }
          await sleep(answer.failAfterFirst.gapMs ?? 50)
          if (answer.failAfterFirst.how === 'sse-error') {
            write({ error: answer.failAfterFirst.error ?? { message: 'kpi upstream failure after first content', type: 'server_error' } })
            res.end()
            rec.outcome = 'sse-error-after-first'
          } else {
            rec.outcome = 'destroyed-after-first'
            rec.serverDestroyed = true
            res.socket.destroy()
          }
          return
        }
        for (const chunk of okChunks(answer.ok ?? { text: 'ok' }, model, rec.n)) {
          write(chunk)
          if (answer.ok?.chunkDelayMs) await sleep(answer.ok.chunkDelayMs)
        }
        res.write('data: [DONE]\n\n')
        res.end()
        rec.outcome = 'ok'
      }
    } catch (error) {
      rec.outcome = 'server-error:' + String(error?.message ?? error)
    } finally {
      notify()
    }
  })
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve) })
  log(`假上游在 127.0.0.1:${port}`)
  return {
    url: `http://127.0.0.1:${port}`,
    records,
    setPlan(fn) { plan = fn },
    resetCounts() { perKey.clear() },
    since(n) { return records.filter((r) => r.n > n) },
    last() { return records[records.length - 1] },
    waitFor(pred, timeoutMs = 20_000) {
      const hit = records.find(pred)
      if (hit) return Promise.resolve(hit)
      return new Promise((resolve, reject) => {
        const w = { pred, resolve: (v) => { clearTimeout(t); resolve(v) } }
        const t = setTimeout(() => { waiters.delete(w); reject(new Error(`假上游 ${timeoutMs}ms 内没等到符合条件的请求`)) }, timeoutMs)
        waiters.add(w)
      })
    },
    async close() {
      closing = true
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

/** rawHeaders → [[名字, 值], …]（原样的大小写与顺序）。 */
export function headerPairs(rec) {
  const out = []
  for (let i = 0; i < rec.rawHeaders.length; i += 2) out.push([rec.rawHeaders[i], rec.rawHeaders[i + 1]])
  return out
}

/** 两次请求的头逐个比：名字不分大小写，列出不同的。 */
export function diffHeaders(a, b, { ignore = [] } = {}) {
  const map = (rec) => new Map(headerPairs(rec).map(([k, v]) => [k.toLowerCase(), v]))
  const ma = map(a)
  const mb = map(b)
  const names = [...new Set([...ma.keys(), ...mb.keys()])].filter((n) => !ignore.includes(n))
  const diffs = names.filter((n) => ma.get(n) !== mb.get(n)).map((n) => ({ header: n, a: ma.get(n) ?? null, b: mb.get(n) ?? null }))
  const orderA = headerPairs(a).map(([k]) => k.toLowerCase())
  const orderB = headerPairs(b).map(([k]) => k.toLowerCase())
  return { diffs, sameOrder: JSON.stringify(orderA) === JSON.stringify(orderB), orderA, orderB }
}

/** 深比较两个 JSON 值，列出路径不同的地方（最多 limit 条）。 */
export function jsonDiff(a, b, path = '$', out = [], limit = 200) {
  if (out.length >= limit) return out
  if (Object.is(a, b)) return out
  const ta = Array.isArray(a) ? 'array' : a === null ? 'null' : typeof a
  const tb = Array.isArray(b) ? 'array' : b === null ? 'null' : typeof b
  if (ta !== tb || (ta !== 'object' && ta !== 'array')) { out.push({ path, a, b }); return out }
  if (ta === 'array') {
    if (a.length !== b.length) out.push({ path: path + '.length', a: a.length, b: b.length })
    for (let i = 0; i < Math.min(a.length, b.length); i++) jsonDiff(a[i], b[i], `${path}[${i}]`, out, limit)
    return out
  }
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!(key in a)) out.push({ path: `${path}.${key}`, a: '(absent)', b: b[key] })
    else if (!(key in b)) out.push({ path: `${path}.${key}`, a: a[key], b: '(absent)' })
    else jsonDiff(a[key], b[key], `${path}.${key}`, out, limit)
  }
  return out
}

/**
 * DSH 写进 user 消息的取样时刻（「Time sampled while preparing turn 1, step 1: 2026-12-05T02:19:38+00:00[UTC]」）精确到秒：
 * 两条路由先后跑，跨了秒就不同。逐字段比之前换成占位（会话事件与请求体都用它）。
 */
export const TIME_SAMPLED = /(Time sampled while preparing turn \d+, step \d+: )[^\n"]*/g
export function maskTimeSampled(s) { return s.replace(TIME_SAMPLED, '$1<time>') }

/** 请求体里的字符串照上面换掉取样时刻，别的不动。 */
export function normalizeBody(v) {
  if (typeof v === 'string') return maskTimeSampled(v)
  if (Array.isArray(v)) return v.map(normalizeBody)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalizeBody(x)]))
  return v
}

/** 会话事件去掉每次运行都会变的东西（会话 id、时间、uuid、DSH 写进消息的取样时刻），路由名换成占位，好逐字段比。 */
export function normalizeEvents(events, { route, sessionId }) {
  const uuid = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
  const ids = new Map()
  const stable = (s) => s.replace(uuid, (m) => { if (!ids.has(m)) ids.set(m, `<id${ids.size + 1}>`); return ids.get(m) })
  const walk = (v, key) => {
    if (typeof v === 'string') {
      let s = v.split(sessionId).join('<session>')
      s = s.split(route).join('<route>')
      return stable(maskTimeSampled(s))
    }
    if (typeof v === 'number' && /(^at$|At$|time|Time|Ms$|ms$|^ts$|^dt$|timestamp|duration|elapsed|latency)/.test(key ?? '')) return '<num>'
    if (key === 'dt' && Array.isArray(v)) return '<timing>'
    if (Array.isArray(v)) return v.map((x) => walk(x))
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]))
    return v
  }
  return events.map((e) => walk(e))
}

// ── DSH 侧的小工具（只用 h 给的东西） ───────────────────────────────────────
/** 新会话、选到某条路由的模型、说一句、等这一轮结束并静下来。cancelAfter(h, S, before) 可以在中途按停止。 */
export async function turnOn(h, provider, text, { model = KIMI_MODEL, reasoningEffort, sessionId, timeoutMs = 60_000, during } = {}) {
  const S = sessionId ?? (await h.createSession({ preset: 'standard', cwd: h.layout.work })).sessionId
  if (sessionId === undefined) (await h.agent(S)).model.select({ provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) })
  const before = h.lastSeq(S)
  const t0 = Date.now()
  await h.say(S, text)
  let duringResult
  if (during !== undefined) duringResult = await during(S, before, t0)
  const end = await h.waitTurnEnd(S, { afterSeq: before, timeoutMs })
  await h.waitIdle(S, { timeoutMs })
  const events = h.events(S).filter((e) => e.seq > before && e.seq <= end.seq)
  return { sessionId: S, before, end, endReason: end.data.reason, ms: Date.now() - t0, events, during: duringResult }
}

/** 这个进程里 DSH 给人看的 Kimi 两条路由：登记的适配器、模型选择器、可配置的提供方。 */
export async function catalogSnapshot(h, ids = ['kimi-coding', 'forge-kimi']) {
  const llm = h.service('llm')
  const providers = llm.listProviders().map((p) => p.id)
  let catalog
  try { catalog = await h.service('sessionController').modelCatalog() } catch (error) { catalog = { error: String(error?.message ?? error) } }
  const groups = (catalog.groups ?? []).map((g) => ({ id: g.id, name: g.name, models: g.models.map((m) => m.id) }))
  const configurable = (llm.listConfigurableProviders?.() ?? []).map((p) => p.provider)
  const providerInfos = llm.listProviders()
  const out = {}
  for (const id of ids) {
    let models = null
    try { models = providers.includes(id) ? (await llm.listModels(id)).map((m) => ({ id: m.id, name: m.name, inputModalities: m.inputModalities })) : null } catch (error) { models = { error: String(error?.message ?? error) } }
    let info = null
    try { info = providers.includes(id) ? await llm.resolveModelInfo?.(id, KIMI_MODEL) : null } catch (error) { info = { error: String(error?.message ?? error) } }
    const infos = {}
    if (Array.isArray(models)) {
      for (const m of models) {
        try { infos[m.id] = await llm.resolveModelInfo(id, m.id) } catch (error) { infos[m.id] = { error: String(error?.message ?? error) } }
      }
    }
    out[id] = {
      adapterRegistered: providers.includes(id),
      providerName: providerInfos.find((p) => p.id === id)?.name ?? null,
      inPicker: groups.some((g) => g.id === id),
      pickerGroupName: groups.find((g) => g.id === id)?.name ?? null,
      pickerModels: groups.find((g) => g.id === id)?.models ?? [],
      pickerFailure: (catalog.failures ?? []).find((f) => f.id === id)?.message ?? null,
      configurable: configurable.includes(id),
      listModels: models,
      modelInfo: info,
      modelInfos: infos,
    }
  }
  return { providers, groups: groups.map((g) => ({ id: g.id, name: g.name })), watch: out }
}

/** 一次请求里某个头的值（名字不分大小写）。 */
export function headerOf(rec, name) {
  return headerPairs(rec).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1] ?? null
}

/** 事件精简成类型与要紧字段（看结构用）。 */
export function briefEvent(e) {
  const d = e.data ?? {}
  const out = { seq: e.seq, type: e.type }
  if (e.type === 'turn/end') out.reason = d.reason
  if (e.type === 'request/header') out.config = { provider: d.header?.config?.provider, model: d.header?.config?.model }
  if (e.type === 'assistant/message') out.message = { content: (d.message?.content ?? []).map((b) => ({ type: b.type, text: b.text, name: b.name, arguments: b.arguments })), source: d.message?.source }
  if (e.type === 'llm/retry') out.retry = { provider: d.provider, retry: d.retry, code: d.failure?.code }
  return out
}

// ── 多会话并发（kr-* 用） ───────────────────────────────────────────────────
/** 新建一个会话并选到某条路由的模型。 */
export async function openSession(h, provider, { model = KIMI_MODEL } = {}) {
  const { sessionId } = await h.createSession({ preset: 'standard', cwd: h.layout.work })
  ;(await h.agent(sessionId)).model.select({ provider, model })
  return sessionId
}
/** 会话里助手说的话（assistant/message 的 text 块拼起来）。 */
export function assistantText(events) {
  return events.filter((e) => e.type === 'assistant/message')
    .map((e) => (e.data?.message?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('')).join('\n')
}
/** 在一个已开的会话里说一句、等这一轮结束并静下来。 */
export async function sayAndWait(h, sessionId, text, { timeoutMs = 60_000, during } = {}) {
  const before = h.lastSeq(sessionId)
  const t0 = Date.now()
  await h.say(sessionId, text)
  let duringResult
  if (during !== undefined) duringResult = await during(sessionId, before, t0)
  const end = await h.waitTurnEnd(sessionId, { afterSeq: before, timeoutMs })
  await h.waitIdle(sessionId, { timeoutMs })
  const events = h.events(sessionId).filter((e) => e.seq > before && e.seq <= end.seq)
  return { sessionId, endReason: end.data.reason, ms: Date.now() - t0, events, text: assistantText(events), during: duringResult }
}
/** 经 DSH 的 llm 服务（不经会话）直接发一次，收完全部块。 */
export async function llmStreamOnce(llm, { provider, model = KIMI_MODEL, text, sessionId, signal }) {
  const chunks = []
  let thrown = null
  try {
    for await (const c of llm.stream({ provider, model, messages: [{ role: 'user', content: [{ type: 'text', text }] }], ...(sessionId === undefined ? {} : { sessionId }), ...(signal === undefined ? {} : { signal }) })) chunks.push(c)
  } catch (error) { thrown = { code: error?.code ?? null, message: String(error?.message ?? error) } }
  const finish = chunks.find((c) => c.type === 'finish') ?? null
  return { thrown, finish: finish?.reason ?? null, text: chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), chunkTypes: chunks.map((c) => c.type) }
}
