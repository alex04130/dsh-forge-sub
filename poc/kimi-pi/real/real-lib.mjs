// real-lib：第 12 步（kimi-key-route-plan 4.7）的接缝实验共用的东西。不是实验（没有 meta / run）。
// 和探针那几组（../dsh/kd-lib.mjs、../dsh-reuse/kr-lib.mjs、../dsh-reuse/break/kb-lib.mjs）不同的口径：
//   - 被测的是本模块自己：run-real.sh 把 HEAD 用 git archive 解到 ~/.dsh 以外的副本（<副本>/module），以 link: 装进测试 profile
//     （连同它的 cordis.patch.yml），不跑 npm install。实验文件在 <副本>/real/ 下，所以模块在 ../module。
//   - key：编的 key 放进沙箱里 DSH 的进程环境，名字就是本模块的引用名 KIMI_CODING_API_KEY、KIMI_CODING_API_KEY_2；
//     DSH 自带 kimi-coding 照旧用 KIMI_API_KEY，baseURL 指回环。
//   - 上游：实验在 DSH 进程里包一层 globalThis.fetch，把 https://api.kimi.com/coding/v1/ 开头的请求改指回环上的假上游
//     （本模块的旁观 fetch 每次现取 globalThis.fetch，读额度也经 globalThis.fetch）；别的原样放过。这一层只改地址，不碰 init。
//   - 控制与读状态都经 ctx.forgeSubscription（inventory、setCurrent、setAutoSwitch、currentAccount、clearCooldown、credentialsSet）。
//   - 要碰内层里面的几项：实验自己 import 副本里的 providers/kimi/dsh-pi.js，另建 DshPiInner，PiAiAdapter 给 DSH 安装里那一份的
//     一个子类（记下 this 与构造参数；钩子缺省为空，空着时与基类一模一样）。
// 只用 Node 自带模块。key 都是编的（sk-kimi-FAKE-…）。不出网：DSH 在 seams 沙箱里（--unshare-net），假上游在沙箱自己的回环上。
import { createServer } from 'node:http'
import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import { Worker } from 'node:worker_threads'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import v8 from 'node:v8'

export const HERE = dirname(fileURLToPath(import.meta.url))
/** 本模块的副本（run-real.sh 用 git archive HEAD 解出来的），实验文件的上一级的 module/。 */
export const MODULE_DIR = resolve(HERE, '..', 'module')
export const MODULE_PACKAGE = '@forge/subscription'
export const MODULE_LINK = Object.freeze({ name: MODULE_PACKAGE, path: MODULE_DIR })
/** 假上游在沙箱自己的网络命名空间里用 3231（同 ../dsh/ 的写法）；第二个 DSH 用 3232。这两个都不能给 runner 的 --port。 */
export const UPSTREAM_PORT = 3231
export const SECOND_DSH_PORT = 3232
export const LOOPBACK_BASE = `http://127.0.0.1:${UPSTREAM_PORT}/coding/v1`
/** 本模块与 pi-ai 目录里 Kimi 编码端点的地址（实验把它改指回环）。 */
export const KIMI_BASE = 'https://api.kimi.com/coding/v1'
export const ROUTE = 'forge-kimi'
export const BUILTIN = 'kimi-coding'
export const KIMI_MODEL = 'kimi-for-coding'

/** 编的 key。BUILTIN 给 DSH 自带的 kimi-coding；A、B 是本模块号池里的两把（两个引用名）；A2 是换过值的 A；C–F 给实验自建的池；STRAY 不属于任何请求。 */
export const KEYS = Object.freeze({
  BUILTIN: 'sk-kimi-FAKE-builtin-route-000000000000',
  A: 'sk-kimi-FAKE-forge-key-A-1111111111111111',
  B: 'sk-kimi-FAKE-forge-key-B-2222222222222222',
  A2: 'sk-kimi-FAKE-forge-key-A-rotated-33333333',
  A3: 'sk-kimi-FAKE-forge-key-A-replaced-4444444',
  C: 'sk-kimi-FAKE-forge-key-C-4444444444444444',
  D: 'sk-kimi-FAKE-forge-key-D-5555555555555555',
  E: 'sk-kimi-FAKE-forge-key-E-7777777777777777',
  F: 'sk-kimi-FAKE-forge-key-F-8888888888888888',
  STRAY: 'sk-kimi-FAKE-stray-key-666666666666666666',
})
export const KEY_LABEL = Object.freeze(Object.fromEntries(Object.entries(KEYS).map(([label, value]) => [value, label])))
export const labelOf = (value) => (value === undefined || value === null ? null : KEY_LABEL[value] ?? 'other')
/** 本模块的引用名（providers/key/index.js 的 Kimi credentialRefs 前两个）。 */
export const REFS = Object.freeze({ A: 'KIMI_CODING_API_KEY', B: 'KIMI_CODING_API_KEY_2' })
/** 账号 id：同 core/ids.js 的 accountIdFor('kimi', 'ref:' + 引用名)。 */
export const accountIdOf = (ref) => createHash('sha256').update('kimi:ref:' + ref).digest('hex').slice(0, 12)
export const ACCOUNT = Object.freeze({ A: accountIdOf(REFS.A), B: accountIdOf(REFS.B) })
export const ACCOUNT_LABEL = Object.freeze({ [ACCOUNT.A]: 'A', [ACCOUNT.B]: 'B' })

/** 本模块的 RETRY_POLICY（providers/retry-policy.js）写成 DSH 路由设置的样子，给 kimi-coding 用：两边在同一个策略下比。 */
export const MODULE_RETRY_CONFIG = Object.freeze({
  mode: 'normal', maxRetries: 5, retryableCodes: ['SERVER', 'TRANSPORT', 'TIMEOUT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'RATE_LIMIT'],
  backoff: { initialDelayMs: 500, maxDelayMs: 120_000, jitterRatio: 0.1 },
})
/** DSH 自带 kimi-coding 路由的配置：地址指向假上游，key 引用名 KIMI_API_KEY，重试策略同本模块。 */
export function kimiCodingPatch({ streamIdleTimeoutMs } = {}) {
  return {
    id: 'llm-pi-ai',
    config: {
      providers: {
        'kimi-coding': {
          apiKeyEnv: 'KIMI_API_KEY', baseURL: LOOPBACK_BASE, retryPolicy: MODULE_RETRY_CONFIG,
          ...(streamIdleTimeoutMs === undefined ? {} : { streamIdleTimeoutMs }),
        },
      },
    },
  }
}
export const KIMI_CODING_PATCH = Object.freeze(kimiCodingPatch())
/** 关掉会话标题的模型请求（除 kd-title 外都关）：不关的话第一次主请求会同时发一个 purpose:'session-title' 的请求到同一条路由。 */
export const NO_TITLE_PATCH = Object.freeze({ id: 'session-title-llm', disabled: true })
/** DSH 进程的环境：三把编的 key（自带路由一把，本模块号池两把）。 */
export function env(extra = {}) {
  return { KIMI_API_KEY: KEYS.BUILTIN, [REFS.A]: KEYS.A, [REFS.B]: KEYS.B, ...extra }
}
export const ENV = Object.freeze(env())
/** 缺省 profile：自带路由指回环、关标题、link 本模块。 */
export const PROFILE = Object.freeze({ patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH], links: [MODULE_LINK] })

/** 主人的用户目录：读 passwd，不看 HOME（沙箱里 DSH 的 HOME 是运行目录里的 os-home；runner 在宿主机上读 meta 时两者相同）。 */
export const OWNER_HOME = userInfo().homedir
/**
 * 主人的厂商 CLI 目录：每个实验的 meta.sandbox 用空 tmpfs 盖住（seams 的 lib/home.mjs 的 bwrapArgs，只盖存在的目录）。
 * seams 把主人的用户目录整个只读挂进沙箱、只盖住 ~/.dsh。沙箱里 DSH 的 HOME 是运行目录、PATH 里没有 ~/.local/bin、没有 CLAUDE_CONFIG_DIR，
 * 所以本模块今天发现官方 runtime 时够不着这些（2026-12-06 量过：findExecutable、discoverSlots 都是空的）；可这些目录、登录文件与
 * claude、agy 本身在沙箱里读得到，哪个实验的配置或环境一指过去，插件就会用主人的登录起他的 agy 或 Claude Code（沙箱没有网，出不去，但不该起）。
 * ~/node_modules 里有 Claude Agent SDK 与它自带的 claude，从副本往上解析得到，一起盖住。
 * ~/.claude.json 是文件，seams 的 tmpfs 只盖目录，盖不了（要盖得在 seams 里加「文件用 /dev/null 盖」）；本模块不读它。
 */
export const OWNER_COVERS = Object.freeze(['.claude', '.codex', '.gemini', '.local/bin', 'node_modules', '.cache/claude', '.cache/claude-cli-nodejs', '.local/state/claude', '.local/share/claude', '.config/anthropic']
  .map((rel) => join(OWNER_HOME, rel)))
/** 每个实验的 meta.sandbox。 */
export const SANDBOX = Object.freeze({ tmpfs: OWNER_COVERS })
/**
 * 沙箱里看那几层遮盖（只看在不在、挂的是什么文件系统、目录里有几项；不列名字、不读内容）。路径写成 ~/…。
 * @returns {Array<{ path: string, exists: boolean, fstype?: string | null, entries?: number | null }>}
 */
export function ownerCoversView() {
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n').filter(Boolean).map((line) => {
    const [left, right] = line.split(' - ')
    return { point: String(left).split(' ')[4], fstype: String(right ?? '').split(' ')[0] }
  })
  return OWNER_COVERS.map((path) => {
    const label = '~' + path.slice(OWNER_HOME.length)
    if (!existsSync(path)) return { path: label, exists: false }
    const dir = statSync(path).isDirectory()
    return { path: label, exists: true, fstype: mounts.filter((m) => m.point === path).at(-1)?.fstype ?? null, entries: dir ? readdirSync(path).length : null }
  })
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const CREATED = 1764900000

// ── 假上游 ──────────────────────────────────────────────────────────────────

/** 请求里最后一条 user 消息的文字。 */
export function lastUserText(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : []
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user')
  if (lastUser === undefined) return ''
  return typeof lastUser.content === 'string' ? lastUser.content : (lastUser.content ?? []).map((p) => p.text ?? '').join('')
}
/** 请求里的标签「tag=xxx want=A」：取最后一条带标签的 user 消息（会话第一轮 DSH 会在用户那句话后再放一条 user 消息）。 */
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

/** 一次正常回答的 SSE 块（Kimi 的写法：用量放在最后一块的 choice.usage 里，缓存命中是顶层 cached_tokens）。 */
export function okChunks(spec, model, n) {
  const id = spec.id ?? `chatcmpl-real-${n}`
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

/** 读额度的回答：缺省是本模块夹具里那一份（usages-2026-12-03.json）。 */
export function usagesFixture() {
  return JSON.parse(readFileSync(join(MODULE_DIR, 'tests', 'fixtures', 'kimi', 'usages-2026-12-03.json'), 'utf8'))
}
/** 5 小时窗口已用满的读数（重置在一小时以后）。 */
export function exhaustedUsages(now = Date.now()) {
  const reset = new Date(now + 3_600_000).toISOString()
  const week = new Date(now + 3 * 86_400_000).toISOString()
  return { usage: { limit: '100', used: '40', remaining: '60', resetTime: week }, limits: [], usages: { limit_5h: { used_ratio: 1, reset_time: reset }, limit_7d: { used_ratio: 0.4, reset_time: week } } }
}

/**
 * 起假上游。plan({ key, keyLabel, n, nForKey, tag, want, body, headers, rec }) 返回这一次怎样答（可以是 promise，回答前可以 await 任何东西）：
 *   { ok: { reasoning?, text?, toolCalls?, usage?, finish?, chunkDelayMs?, id? }, retryAfter? }  正常回答（retryAfter 也写进 200 的头）
 *   { httpError: { status, body | rawBody, contentType?, headers? }, delayMs? }                出内容之前的 HTTP 错误
 *   { sseErrorBeforeContent: { message, type } }                                               HTTP 200 之后、出内容前在流里报错
 *   { failAfterFirst: { text, how: 'destroy' | 'sse-error', error?, gapMs? } }                 出第一块内容之后失败
 *   { stall: 'before-headers' | 'after-headers' | 'after-first', text? }                       停住，直到客户端断开
 *   { okAfterRelease: { text, release: Promise } }                                             出第一块后等放行，再发完
 *   { spec: { status, contentType, retryAfter, body, events, end } }                           照 tests/fixtures/kimi/ 下各套 dsh-failures.json 的 upstream 回
 * GET /coding/v1/usages 另由 usages({ keyLabel }) 答（缺省夹具），记在 usageRecords 里。
 */
export async function startUpstream({ port = UPSTREAM_PORT, log = () => {}, lean = false } = {}) {
  const records = []
  const usageRecords = []
  const sockets = new Set()
  const waiters = new Set()
  let plan = () => ({ ok: { text: 'ok' } })
  let usages = () => ({ status: 200, body: usagesFixture() })
  let closing = false
  const perKey = new Map()
  const notify = () => { for (const w of [...waiters]) { const hit = records.find(w.pred); if (hit) { waiters.delete(w); w.resolve(hit) } } }
  const countWaiters = new Set()
  const notifyCount = () => { for (const w of [...countWaiters]) { if (w.pred(records)) { countWaiters.delete(w); w.resolve() } } }

  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks).toString('utf8')
    let body = null
    try { body = JSON.parse(raw) } catch { body = raw }
    const auth = req.headers.authorization ?? ''
    const key = auth.startsWith('Bearer ') ? auth.slice(7) : null
    const keyLabel = key === null ? null : KEY_LABEL[key] ?? 'other'
    if (req.method === 'GET' && (req.url ?? '').startsWith('/coding/v1/usages')) {
      usageRecords.push({ n: usageRecords.length + 1, at: Date.now(), url: req.url, keyLabel, rawHeaders: [...req.rawHeaders] })
      const answer = await usages({ keyLabel })
      res.writeHead(answer.status ?? 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(answer.body))
      return
    }
    const nForKey = (perKey.get(keyLabel) ?? 0) + 1
    perKey.set(keyLabel, nForKey)
    const { tag, want } = tagOf(body)
    const rec = {
      n: records.length + 1, at: Date.now(), method: req.method, url: req.url, httpVersion: req.httpVersion, socketPort: req.socket.remotePort,
      rawHeaders: [...req.rawHeaders], keyLabel, nForKey, tag, want, body, answer: null, outcome: 'pending', clientClosedEarly: null, closedAt: null,
    }
    if (lean) { rec.rawHeaders = []; rec.body = null }
    records.push(rec)
    queueMicrotask(() => { notify(); notifyCount() })
    res.on('close', () => {
      rec.closedAt = Date.now()
      rec.clientClosedEarly = !res.writableEnded && rec.serverDestroyed !== true && !closing
      if (rec.clientClosedEarly) rec.outcome += '+client-closed'
      notify()
      notifyCount()
    })
    let answer
    try { answer = await plan({ key, keyLabel, n: rec.n, nForKey, tag, want, body: lean ? null : body, headers: req.headers, rec }) } catch (error) { answer = { httpError: { status: 500, body: { error: { message: String(error), type: 'real_plan_error' } } } } }
    answer ??= { ok: { text: 'ok' } }
    rec.answer = answer.okAfterRelease ? { okAfterRelease: { text: answer.okAfterRelease.text } } : answer
    rec.answeredAt = Date.now()
    notify()
    const model = typeof body === 'object' && body !== null ? body.model : 'unknown'
    try {
      if (answer.delayMs) await sleep(answer.delayMs)
      if (res.destroyed) { rec.outcome = 'client-gone-before-answer'; return }
      const extraHeaders = answer.retryAfter === undefined ? {} : { 'retry-after': String(answer.retryAfter) }
      rec.retryAfter = answer.retryAfter ?? answer.httpError?.headers?.['retry-after'] ?? answer.spec?.retryAfter ?? null
      if (answer.spec) {
        const s = answer.spec
        res.writeHead(s.status, { 'content-type': s.contentType, ...(s.retryAfter === null || s.retryAfter === undefined ? {} : { 'retry-after': s.retryAfter }) })
        if (s.events === null || s.events === undefined) {
          res.end(s.body ?? '')
          rec.outcome = `spec-${s.status}`
        } else {
          res.flushHeaders()
          for (const event of s.events) { res.write(`data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`); await sleep(10) }
          if (s.end === 'destroy') { rec.serverDestroyed = true; rec.outcome = 'spec-destroyed'; res.socket.destroy() } else { res.end(); rec.outcome = `spec-${s.status}-events` }
        }
      } else if (answer.httpError) {
        const { status, body: errBody, rawBody, contentType = 'application/json', headers = {} } = answer.httpError
        res.writeHead(status, { 'content-type': contentType, ...headers })
        res.end(rawBody ?? JSON.stringify(errBody))
        rec.outcome = `http-${status}`
      } else if (answer.sseErrorBeforeContent) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...extraHeaders })
        res.flushHeaders()
        res.write(`data: ${JSON.stringify(okChunks({}, model, rec.n)[0])}\n\n`)
        await sleep(20)
        res.write(`data: ${JSON.stringify({ error: answer.sseErrorBeforeContent })}\n\n`)
        res.end()
        rec.outcome = 'sse-error-before-content'
      } else if (answer.stall === 'before-headers') {
        rec.outcome = 'stalled-before-headers'
      } else {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...extraHeaders })
        res.flushHeaders()
        const write = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
        if (answer.stall === 'after-headers') { rec.outcome = 'stalled-after-headers'; return }
        if (answer.stall === 'destroy-after-headers') { await sleep(10); rec.outcome = 'destroyed-after-headers'; rec.serverDestroyed = true; res.socket.destroy(); return }
        if (answer.okAfterRelease) {
          const all = okChunks({ text: answer.okAfterRelease.text }, model, rec.n)
          write(all[0])
          write(all[1])
          rec.firstSentAt = Date.now()
          rec.outcome = 'holding-after-first'
          notify()
          await answer.okAfterRelease.release
          if (res.destroyed || res.writableEnded) return
          for (const c of all.slice(2)) write(c)
          res.write('data: [DONE]\n\n')
          res.end()
          rec.outcome = 'ok-after-release'
          return
        }
        if (answer.stall === 'after-first' || answer.failAfterFirst) {
          const text = answer.failAfterFirst?.text ?? answer.text ?? 'partial'
          const all = okChunks({ text }, model, rec.n)
          write(all[0])
          write(all[1])
          rec.firstSentAt = Date.now()
          if (answer.stall === 'after-first') { rec.outcome = 'stalled-after-first'; notify(); return }
          await sleep(answer.failAfterFirst.gapMs ?? 50)
          if (answer.failAfterFirst.how === 'sse-error') {
            write({ error: answer.failAfterFirst.error ?? { message: 'real upstream failure after first content', type: 'server_error' } })
            res.end()
            rec.outcome = 'sse-error-after-first'
          } else {
            rec.outcome = 'destroyed-after-first'
            rec.serverDestroyed = true
            res.socket.destroy()
          }
          return
        }
        for (const c of okChunks(answer.ok ?? { text: 'ok' }, model, rec.n)) {
          write(c)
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
      notifyCount()
    }
  })
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolveListen) })
  log(`假上游在 127.0.0.1:${port}`)
  return {
    url: `http://127.0.0.1:${port}`,
    records,
    usageRecords,
    sockets,
    setPlan(fn) { plan = fn },
    setUsages(fn) { usages = fn },
    since(n) { return records.filter((r) => r.n > n) },
    last() { return records[records.length - 1] },
    /** 等到某个请求到达（谓词针对单个记录）。 */
    waitFor(pred, timeoutMs = 20_000) {
      const hit = records.find(pred)
      if (hit) return Promise.resolve(hit)
      return new Promise((resolveWait, reject) => {
        const w = { pred, resolve: (v) => { clearTimeout(t); resolveWait(v) } }
        const t = setTimeout(() => { waiters.delete(w); reject(new Error(`假上游 ${timeoutMs}ms 内没等到符合条件的请求`)) }, timeoutMs)
        waiters.add(w)
      })
    },
    /** 等到整个记录表满足谓词（如「到了 n 个」）。 */
    waitUntil(pred, timeoutMs = 20_000) {
      if (pred(records)) return Promise.resolve()
      return new Promise((resolveWait, reject) => {
        const w = { pred, resolve: () => { clearTimeout(t); resolveWait() } }
        const t = setTimeout(() => { countWaiters.delete(w); reject(new Error(`假上游 ${timeoutMs}ms 内没等到`)) }, timeoutMs)
        countWaiters.add(w)
      })
    },
    async close() {
      closing = true
      for (const s of sockets) s.destroy()
      await new Promise((r) => server.close(() => r()))
    },
  }
}

/** 等齐 n 个再一起放；超时也放（记下超时）。 */
export function barrier(n, { timeoutMs = 20_000 } = {}) {
  const waiting = []
  let timedOut = false
  let released = false
  const release = () => { if (released) return; released = true; for (const w of waiting.splice(0)) w() }
  const timer = setTimeout(() => { timedOut = true; release() }, timeoutMs)
  return {
    arrive() {
      return new Promise((r) => {
        if (released) { r(); return }
        waiting.push(r)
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
/** 「等齐了再乱序回」：n 个都到了才开始回，第 k 个到的在 order[k] * stepMs 之后回。 */
export function shuffledRelease(n, { stepMs = 15, timeoutMs = 20_000 } = {}) {
  const gate = barrier(n, { timeoutMs })
  let order = shuffled(n)
  if (n >= 2 && order.every((v, i) => v === i)) order = order.reverse()
  let arrivals = 0
  const answered = []
  return {
    order, answered, gate,
    async hold(tag) {
      const k = arrivals++
      await gate.arrive()
      await sleep((order[k % n] ?? 0) * stepMs)
      answered.push(tag)
    },
  }
}

// ── 把 Kimi 端点改指回环（实验在 DSH 进程里装、结束撤掉） ─────────────────────────

/**
 * 包一层 globalThis.fetch：https://api.kimi.com/coding/v1/ 开头的改指回环，别的原样放过。init 原样转交（同一个对象）。
 * 记下改指了几次、URL 是什么类型（字符串 / URL / Request）。
 */
export function installRedirect() {
  const original = globalThis.fetch
  const seen = { redirected: 0, passed: 0, inputKinds: {} }
  const wrapper = function fetch(input, init) {
    const kind = typeof input === 'string' ? 'string' : input instanceof URL ? 'URL' : input instanceof Request ? 'Request' : typeof input
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
    if (typeof url === 'string' && url.startsWith(KIMI_BASE + '/')) {
      seen.redirected += 1
      seen.inputKinds[kind] = (seen.inputKinds[kind] ?? 0) + 1
      const target = LOOPBACK_BASE + url.slice(KIMI_BASE.length)
      if (kind === 'Request') return original.call(this, new Request(target, input), init)
      return original.call(this, target, init)
    }
    seen.passed += 1
    return original.call(this, input, init)
  }
  globalThis.fetch = wrapper
  return { seen, wrapper, original, restore() { if (globalThis.fetch === wrapper) globalThis.fetch = original } }
}

/**
 * 「别人家的活上下文」：再包一层 globalThis.fetch（装在 installRedirect 之后，所以在它外面）。发往 Kimi 端点或回环假上游的请求，
 * 在调用的那一刻用 AsyncLocalStorage.snapshot() 拍下当时的异步上下文：本模块的旁观 fetch 放行之后才调它，所以帧里是那个请求的、
 * 还开着的 stream 上下文（key 已在放行时清掉）。之后可以在这些帧里去推别的请求。也可以按标签让 fetch 出错。只拍帧、不改请求。
 */
export function installFrameTap() {
  const below = globalThis.fetch
  const frames = []
  const faults = new Map() // tag → 'throw-sync' | 'reject-async' | 'body-error'
  const wrapper = function tappedFetch(url, init) {
    const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url?.url
    if (!(typeof href === 'string' && (href.startsWith(KIMI_BASE + '/') || href.startsWith(LOOPBACK_BASE + '/')))) return below.call(this, url, init)
    let tag = null
    try { tag = tagOf(JSON.parse(typeof init?.body === 'string' ? init.body : 'null')).tag } catch { tag = null }
    frames.push({ tag, run: AsyncLocalStorage.snapshot() })
    if (frames.length > 400) frames.splice(0, frames.length - 400)
    const fault = tag === null ? undefined : faults.get(tag)
    if (fault === 'throw-sync') throw new Error(`real fault: fetch threw synchronously for tag=${tag}`)
    if (fault === 'reject-async') return sleep(3).then(() => { throw new Error(`real fault: fetch rejected for tag=${tag}`) })
    const p = below.call(this, url, init)
    if (fault === 'body-error') {
      return p.then((res) => {
        const reader = res.body.getReader()
        let first = true
        const body = new ReadableStream({
          async pull(controller) {
            if (!first) { controller.error(new Error(`real fault: body errored for tag=${tag}`)); reader.cancel().catch(() => {}); return }
            first = false
            const r = await reader.read()
            if (r.done) controller.close(); else controller.enqueue(r.value)
          },
        })
        return new Response(body, { status: res.status, headers: res.headers })
      })
    }
    return p
  }
  globalThis.fetch = wrapper
  return {
    frames, faults,
    foreignFrame(exceptTag) { const c = frames.filter((f) => f.tag !== exceptTag); return c.length === 0 ? null : c[Math.floor(Math.random() * c.length)] },
    restore() { if (globalThis.fetch === wrapper) globalThis.fetch = below },
  }
}
export const rand = (a, b) => a + Math.floor(Math.random() * (b - a + 1))
export const pick = (list) => list[Math.floor(Math.random() * list.length)]
/**
 * 在各种「别的异步上下文」里调 fn（返回 promise），同 ../dsh-reuse/break/kb-lib.mjs 的 makeCaller：
 *   plain / frame / frame-timer / frame-immediate / frame-microtask / frame-detached / frame-emitter / worker / decoy / decoy-cross。
 * decoys：{ runIn(pool, fn), runCross(pool, fn), runAny(fn) }（实验自建池里开着、没迭代的 stream 上下文的帧）；没有就退到 frame。
 */
export function makeCaller({ tap, decoys }) {
  const emitter = new EventEmitter()
  emitter.setMaxListeners(10_000)
  let seq = 0
  let worker = null
  const pendingWorker = new Map()
  const inFrame = (exceptTag, body) => {
    const fr = tap.foreignFrame(exceptTag)
    if (fr === null) return decoys === undefined ? { used: 'plain(no frame yet)', value: body() } : { used: 'decoy(no frame yet)', value: decoys.runAny(body) }
    return { used: `frame-of:${fr.tag}`, value: fr.run(body) }
  }
  const getWorker = (exceptTag) => {
    if (worker !== null) return worker
    const make = () => new Worker("const { parentPort } = require('node:worker_threads'); parentPort.on('message', (m) => parentPort.postMessage(m))", { eval: true })
    worker = inFrame(exceptTag, make).value
    worker.unref()
    worker.on('message', (id) => { const job = pendingWorker.get(id); if (job) { pendingWorker.delete(id); job() } })
    return worker
  }
  const callIn = function callIn(mode, fn, { tag, pool } = {}) {
    switch (mode) {
      case 'plain': return { used: 'plain', promise: fn() }
      case 'frame': { const r = inFrame(tag, fn); return { used: r.used, promise: r.value } }
      case 'frame-timer': { let used; const promise = new Promise((res, rej) => { used = inFrame(tag, () => setTimeout(() => fn().then(res, rej), rand(0, 2))).used }); return { used, promise } }
      case 'frame-immediate': { let used; const promise = new Promise((res, rej) => { used = inFrame(tag, () => setImmediate(() => fn().then(res, rej))).used }); return { used, promise } }
      case 'frame-microtask': { let used; const promise = new Promise((res, rej) => { used = inFrame(tag, () => queueMicrotask(() => fn().then(res, rej))).used }); return { used, promise } }
      case 'frame-detached': { const r = inFrame(tag, () => Promise.resolve().then(fn)); return { used: r.used, promise: r.value } }
      case 'frame-emitter': {
        const name = `go-${++seq}`
        const promise = new Promise((res, rej) => emitter.once(name, () => fn().then(res, rej)))
        const r = inFrame(tag, () => emitter.emit(name))
        return { used: `emit-in:${r.used}`, promise }
      }
      case 'worker': {
        const id = ++seq
        const promise = new Promise((res, rej) => pendingWorker.set(id, () => fn().then(res, rej)))
        getWorker(tag).postMessage(id)
        return { used: 'worker-message', promise }
      }
      case 'decoy': return decoys === undefined ? callIn('frame', fn, { tag, pool }) : { used: `decoy:${pool}`, promise: decoys.runIn(pool, fn) }
      case 'decoy-cross': return decoys === undefined ? callIn('frame', fn, { tag, pool }) : { used: `decoy-cross:${pool}`, promise: decoys.runCross(pool, fn) }
      default: throw new Error(`unknown mode ${mode}`)
    }
  }
  return callIn
}
export const FOREIGN_MODES = Object.freeze(['plain', 'frame', 'frame-timer', 'frame-immediate', 'frame-microtask', 'frame-detached', 'frame-emitter', 'worker', 'decoy', 'decoy-cross'])
/** 实验自建池的诱饵：开一个 stream 上下文、不迭代它（key 还在、没交出），取它的帧；closeAll 用 return() 关掉。 */
export function makeDecoys(pools, keyOf) {
  const made = new Map()
  for (const [name, x] of Object.entries(pools)) {
    let frame = null
    x.record.hooks.beforeStream = () => { frame = AsyncLocalStorage.snapshot() }
    const wrapper = x.inner.attempt(keyOf[name], () => {}).stream(innerRequest('tag=decoy-' + name))
    x.record.hooks.beforeStream = null
    made.set(name, { frame, wrapper })
  }
  const names = [...made.keys()]
  return {
    made,
    runIn(name, fn) { const d = made.get(name) ?? made.get(pick(names)); return d.frame(fn) },
    runCross(name, fn) { const other = names.find((n) => n !== name) ?? name; return made.get(other).frame(() => (made.get(name) ?? made.get(other)).frame(fn)) },
    runAny(fn) { return made.get(pick(names)).frame(fn) },
    async closeAll() { for (const d of made.values()) await d.wrapper.return() },
  }
}

// ── 本模块的控制面（ctx.forgeSubscription） ─────────────────────────────────────

/** 本模块在 DSH 里的服务与几样常用操作。 */
export function forge(h) {
  const api = h.service('forgeSubscription')
  const scope = { provider: 'kimi', pool: 'key' }
  return {
    api,
    inventory: () => api.inventory(),
    setCurrent: (label, by) => api.setCurrent({ ...scope, accountId: ACCOUNT[label], ...(by === undefined ? {} : { by }) }),
    async current() { const r = await api.currentAccount(scope); const id = r?.current?.accountId ?? null; return id === null ? null : ACCOUNT_LABEL[id] ?? id },
    setAutoSwitch: (enabled) => api.setAutoSwitch({ provider: 'kimi', enabled }),
    clearCooldown: (label) => api.clearCooldown({ provider: 'kimi', accountId: ACCOUNT[label] }),
    async cooldowns() { return (await api.cooldowns()).filter((c) => c.provider === 'kimi').map((c) => ({ key: ACCOUNT_LABEL[c.accountId] ?? c.accountId, reason: c.reason, untilInMs: typeof c.untilMs === 'number' ? c.untilMs - Date.now() : null, scope: c.scope ?? null, model: c.model ?? null })) },
    describe: () => api.describe(),
  }
}
/** 盘点里 Kimi 的两把 key（A、B）各一条：needsLogin（面板据此提示更换 key）、冷却等，原样留下要紧的几个字段。 */
export async function kimiAccountsView(f) {
  const inv = await f.inventory()
  const found = []
  const walk = (v) => {
    if (Array.isArray(v)) { v.forEach(walk); return }
    if (v === null || typeof v !== 'object') return
    if (typeof v.accountId === 'string' && ACCOUNT_LABEL[v.accountId] !== undefined) { found.push(v); return }
    Object.values(v).forEach(walk)
  }
  walk(inv)
  return found.map((a) => ({
    key: ACCOUNT_LABEL[a.accountId],
    needsLogin: a.needsLogin ?? null,
    ...Object.fromEntries(Object.entries(a).filter(([k]) => /cool|current|pinned|status|error|enabled/i.test(k))),
  }))
}
/** 本模块的切号记录（临时 home 里本模块的 accounts.json；不是主人的状态目录）。 */
export function switchesFile(h) {
  const file = join(h.layout.home, 'state', 'forge-subscription', 'accounts.json')
  if (!existsSync(file)) return []
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  return (Array.isArray(parsed.switches) ? parsed.switches : []).map((s) => ({ ...s, from: ACCOUNT_LABEL[s.from] ?? s.from, to: ACCOUNT_LABEL[s.to] ?? s.to }))
}
/** describe() 里 forge-kimi 的那几句告警。 */
export async function kimiWarnings(f) {
  const d = await f.describe()
  return (d?.warnings ?? []).map(String).filter((w) => /forge-kimi|DSH 的 pi|pi-ai/.test(w))
}
/** 每个实验开头：发现账号（号池只看已登记的 key），把 A 设为当前；自动切换照 autoSwitch 设。 */
export async function prepare(h, { autoSwitch = false, current = 'A' } = {}) {
  const f = forge(h)
  await f.inventory()
  if (current !== null) await f.setCurrent(current)
  await f.setAutoSwitch(autoSwitch)
  return f
}

// ── DSH 侧的小工具 ──────────────────────────────────────────────────────────

/** 新会话、选到某条路由的模型、说一句、等这一轮结束并静下来。 */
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
/** 新建一个会话并选到某条路由的模型。 */
export async function openSession(h, provider, { model = KIMI_MODEL } = {}) {
  const { sessionId } = await h.createSession({ preset: 'standard', cwd: h.layout.work })
  ;(await h.agent(sessionId)).model.select({ provider, model })
  return sessionId
}
/** 会话里助手说的话。 */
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
export async function llmStreamOnce(llm, { provider = ROUTE, model = KIMI_MODEL, text, sessionId, signal }) {
  const chunks = []
  let thrown = null
  try {
    for await (const c of llm.stream({ provider, model, messages: [{ role: 'user', content: [{ type: 'text', text }] }], ...(sessionId === undefined ? {} : { sessionId }), ...(signal === undefined ? {} : { signal }) })) chunks.push(c)
  } catch (error) { thrown = { code: error?.code ?? null, message: String(error?.message ?? error) } }
  const finish = chunks.find((c) => c.type === 'finish') ?? null
  return { thrown, finish: finish?.reason ?? null, text: chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), chunkTypes: chunks.map((c) => c.type) }
}
/** 登记在 DSH 的 llm 服务里的那个适配器对象（读的是 LlmRuntime 的私有字段 adapters，只为实验）。 */
export function registeredAdapter(h, route = ROUTE) {
  return h.service('llm').adapters?.get?.(route)?.adapter ?? null
}
/** 这个进程里 DSH 给人看的 Kimi 两条路由：登记的适配器、模型选择器、可配置的提供方。 */
export async function catalogSnapshot(h, ids = [BUILTIN, ROUTE]) {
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
      modelInfos: infos,
    }
  }
  return { providers, groups: groups.map((g) => ({ id: g.id, name: g.name })), watch: out }
}

/** rawHeaders → [[名字, 值], …]（原样的大小写与顺序）。 */
export function headerPairs(rec) {
  const out = []
  for (let i = 0; i < rec.rawHeaders.length; i += 2) out.push([rec.rawHeaders[i], rec.rawHeaders[i + 1]])
  return out
}
/** 头逐个比：名字不分大小写，列出不同的；顺序另比。 */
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
/** 一次请求里某个头的值（名字不分大小写）。 */
export function headerOf(rec, name) {
  return headerPairs(rec).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1] ?? null
}
/** 头原样，只把 authorization 换成 key 的标签（证据里不留 key 的原值，虽然是编的）。 */
export function maskedHeaders(rec) {
  return headerPairs(rec).map(([k, v]) => [k, k.toLowerCase() === 'authorization' ? `Bearer <${labelOf(String(v).replace(/^Bearer /, ''))}>` : v])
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
/** DSH 写进 user 消息的取样时刻精确到秒：两条路由先后跑会不同，比之前换成占位。 */
export const TIME_SAMPLED = /(Time sampled while preparing turn \d+, step \d+: )[^\n"]*/g
export function maskTimeSampled(s) { return s.replace(TIME_SAMPLED, '$1<time>') }
export function normalizeBody(v) {
  if (typeof v === 'string') return maskTimeSampled(v)
  if (Array.isArray(v)) return v.map(normalizeBody)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalizeBody(x)]))
  return v
}
/** 会话事件去掉每次运行都会变的东西，路由名换成占位。 */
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
/** 事件精简成类型与要紧字段。 */
export function briefEvent(e) {
  const d = e.data ?? {}
  const out = { seq: e.seq, type: e.type }
  if (e.type === 'turn/end') out.reason = d.reason
  if (e.type === 'request/header') out.config = { provider: d.header?.config?.provider, model: d.header?.config?.model }
  if (e.type === 'assistant/message') out.message = { content: (d.message?.content ?? []).map((b) => ({ type: b.type, text: b.text, name: b.name })), source: d.message?.source }
  if (e.type === 'llm/retry') out.retry = { provider: d.provider, retry: d.retry, code: d.failure?.code, delayMs: d.delayMs }
  return out
}
/** 一轮事件的摘要：llm/retry、assistant/attempt、request/header、助手说的话。 */
export function turnSummary(t) {
  const of = (type) => t.events.filter((e) => e.type === type)
  return {
    end: t.endReason,
    llmRetry: of('llm/retry').map((e) => ({ retry: e.data.retry, delayMs: e.data.delayMs, code: e.data.failure?.code, providerRetryAfterMs: e.data.failure?.providerRetryAfterMs ?? null })),
    assistantAttempts: of('assistant/attempt').length,
    requestHeaders: of('request/header').length,
    text: assistantText(t.events),
  }
}

// ── DSH 的安装与包 ──────────────────────────────────────────────────────────

/** DSH 的安装根：从 DSH 入口脚本（process.argv[1]）的真实路径往上，第一个 package.json 名为 @deepseek-ai/dsh 的目录。 */
export function installRoot() {
  const entry = process.argv[1] ?? null
  let real = null
  try { real = entry === null ? null : realpathSync(entry) } catch { /* null */ }
  let dir = real === null ? null : dirname(real)
  while (dir !== null && dir !== dirname(dir)) {
    const file = join(dir, 'package.json')
    if (existsSync(file)) {
      try { if (JSON.parse(readFileSync(file, 'utf8')).name === '@deepseek-ai/dsh') return { entry, entryReal: real, root: dir } } catch { /* 往上 */ }
    }
    dir = dirname(dir)
  }
  return { entry, entryReal: real, root: null }
}
/** 按安装路径直接 import 的 DSH 那两样（与插件经 peer 拿到的是同一个模块对象，kd-load 核对）。 */
export async function installedParts(root = installRoot().root) {
  const nm = join(root, 'node_modules')
  const dshPi = await import(pathToFileURL(join(nm, '@deepseek-ai', 'dsh-llm-pi-ai', 'lib', 'index.js')).href)
  const kimi = await import(pathToFileURL(join(nm, '@earendil-works', 'pi-ai', 'dist', 'providers', 'kimi-coding.js')).href)
  return { PiAiAdapter: dshPi.PiAiAdapter, kimiCodingProvider: kimi.kimiCodingProvider, nm }
}
/** 副本里本模块的一个文件（与插件载的是同一个模块实例：同一个真实路径的 URL）。 */
export async function moduleFile(rel) {
  return import(pathToFileURL(join(MODULE_DIR, rel)).href)
}
/** v8 里活着的某个类的对象个数（会先做一次完整 GC）。只为普查实例，不改任何东西。 */
export function liveCount(ctor) {
  try { return v8.queryObjects(ctor, { format: 'count' }) } catch (error) { return { error: String(error?.message ?? error) } }
}

/** 连数几次（每次先 GC），直到两次相同：DSH 刚起来时可能还有没收掉的临时实例（插件载入自查那个临时池的实例，kd-load 看到过）。 */
export async function settledLiveCount(ctor, { tries = 10, gapMs = 300 } = {}) {
  const seq = [liveCount(ctor)]
  for (let i = 0; i < tries; i++) { await sleep(gapMs); seq.push(liveCount(ctor)); if (seq.at(-1) === seq.at(-2)) break }
  return seq.at(-1)
}

/**
 * DSH 那一份 PiAiAdapter 的子类：构造时记下 this 与构造参数；stream / resolveModel 记下返回的对象。钩子缺省为空，空着时与基类的行为一样。
 *   hooks.beforeStream(options)：stream() 里、调基类之前同步调（kd-reuse-refusals 的 S 用它同步抛错，kd-reuse-gen 用它记点）；
 *   hooks.afterResolveModel()：基类 resolveModel 兑现之后、回结果之前调（还在目录上下文里；X8、G6 用它拿目录上下文的帧）。
 *   hooks.traceResolveApiKey(call)：建实例之前设了才有，见构造函数。
 */
export function recordingSubclass(PiAiAdapter) {
  const record = { instances: [], streams: [], hooks: { beforeStream: null, afterResolveModel: null, traceResolveApiKey: null } }
  class RecordingPiAiAdapter extends PiAiAdapter {
    constructor(options) {
      // traceResolveApiKey（只有 kd-reuse-gen 用，建实例之前设）：在 resolveApiKey 外面同步包一层，只记点，原样转交、原样返回
      const trace = record.hooks.traceResolveApiKey
      super(trace === null ? options : { ...options, resolveApiKey: (provider, profile) => trace(() => options.resolveApiKey(provider, profile)) })
      record.instances.push({ self: this, options })
    }
    stream(options) {
      record.hooks.beforeStream?.(options)
      const iterable = super.stream(options)
      record.streams.push(iterable)
      return iterable
    }
    resolveModel(provider, model, signal) {
      const pending = super.resolveModel(provider, model, signal)
      const hook = record.hooks.afterResolveModel
      return hook === null ? pending : pending.then(async (info) => { await hook(info); return info })
    }
  }
  return { RecordingPiAiAdapter, record }
}

/**
 * 实验自建的一个池内层：副本里的 DshPiInner，PiAiAdapter 给 DSH 那一份的记录子类，提供方是 DSH 装着的 pi-ai 的 kimiCodingProvider()
 * （kimiWrap 给了就包一层，只记点、不改东西），地址是回环。池名用 p2、p3…；fetch 缺省每次现取 globalThis.fetch。
 * 实例第一次进口子时才建：instance() / options() / provider() 在那之后才有。
 */
export async function experimentInner({ route = ROUTE, pool = 'kimi/p2', fetch, kimiWrap } = {}) {
  const parts = await installedParts()
  const { RecordingPiAiAdapter, record } = recordingSubclass(parts.PiAiAdapter)
  const { DshPiInner } = await moduleFile('providers/kimi/dsh-pi.js')
  const warned = []
  const inner = new DshPiInner({
    PiAiAdapter: RecordingPiAiAdapter,
    kimiCodingProvider: kimiWrap === undefined ? parts.kimiCodingProvider : () => kimiWrap(parts.kimiCodingProvider()),
    pool, route, fetch: fetch ?? (() => globalThis.fetch), baseUrl: LOOPBACK_BASE,
    logger: { warn: (...a) => warned.push(a.map(String).join(' ')) },
  })
  const options = () => record.instances[0]?.options
  const profile = () => options()?.profiles().get(route)
  return {
    inner, record, warned, parts, route,
    instance: () => record.instances[0]?.self,
    options,
    profile,
    provider: () => profile()?.piProvider,
    model: () => profile()?.piProvider.getModels().find((m) => m.id === KIMI_MODEL),
  }
}
/** pi 提供方直接调时给的上下文（一句 user 消息）。 */
export const piContext = (text) => ({ messages: [{ role: 'user', content: text, timestamp: Date.now() }] })

/** 一个 DshPiInner 的普通请求（DSH 交给路由的那种）。 */
export const innerRequest = (text, extra = {}) => ({ provider: ROUTE, model: KIMI_MODEL, messages: [{ role: 'user', content: [{ type: 'text', text }] }], ...extra })
/** 取完一个异步可迭代对象；抛出的接住（码与消息）。 */
export async function drain(iterable) {
  const chunks = []
  let thrown = null
  try { for await (const c of iterable) chunks.push(c) } catch (error) { thrown = { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 300) } }
  return { chunks, thrown, types: chunks.map((c) => c.type), text: chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), finish: chunks.find((c) => c.type === 'finish')?.reason ?? null }
}
/** 取完 pi 的事件流（直接调提供方时）。 */
export async function drainPi(events) {
  const out = []
  try { for await (const e of events) out.push(e) } catch (error) { return { types: out.map((e) => e.type), thrown: { code: error?.code ?? null, message: String(error?.message ?? error) } } }
  const last = out.at(-1)
  return { types: out.map((e) => e.type), stopReason: last?.error?.stopReason ?? last?.message?.stopReason ?? null, errorMessage: last?.error?.errorMessage ?? null }
}
/** 两份拒绝计数之差。 */
export function refusedDelta(before, after) {
  const out = {}
  for (const [k, v] of Object.entries(after ?? {})) if ((v ?? 0) !== (before?.[k] ?? 0)) out[k] = (v ?? 0) - (before?.[k] ?? 0)
  return out
}
