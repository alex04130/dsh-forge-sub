// 整机台子在 DSH 进程里的那一半（claude-bridge 方案 4.6、H1a）：各行实验共用。不是实验（没有 meta / run）。
// 实验由接缝小样的探针插件在真 DSH 里跑（run.mjs 起它）；本模块的副本 link 在测试 profile 里、bridge.claude.enabled 开着，真二进制由产品代码自己起。
// 这里只旁观、不顶替 DSH 或产品（主人 2026-12-07：不为 DSH 造替身）：
//   - 假上游（lib/upstream.mjs）：一个进程一份，第一个实验起、DSH 退出时随进程收掉；每个实验换自己的剧本、按记录的序号分自己的那一段。
//   - 起进程的旁观：node:child_process 的 spawn 包一层、syncBuiltinESMExports 让产品与 SDK 的 import 绑定都看到它，原样起进程，
//     只记下 Claude Code 子进程的起时、参数里有没有令牌、环境变量的名字（不记值）、stdin 的控制帧与 user（含 priority）、stdout 的消息种类、退出。
//   - forge-claude 适配器的旁观：登记在 DSH llm 服务里的那个对象的 stream 包一层，记下 DSH 交来的请求（消息、工具、模型）与 signal 何时中止，原样交给产品。
//   - 审批：登记一个经 DSH 真审批服务问人的工具 h1_gate，在 approval/request 瀑布最前面挂一个只答它的答复者（按实验给的计划挂多久、答什么）。
import cp from 'node:child_process'
import net from 'node:net'
import { readFileSync, existsSync, statSync, readdirSync, writeFileSync, mkdirSync, realpathSync, openSync, closeSync, appendFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createUpstream, userTexts } from './upstream.mjs'
import { compareTools, dshItems, firstDifference, instanceOfDir, pathView as pureView, placeReadings, systemBlocks, wireItems } from './pure.mjs'

/** 本模块的路由与那一家。 */
export const ROUTE = 'forge-claude'
export const PROVIDER = 'claude'
/** 经 DSH 审批服务问人的那个工具的名字。 */
export const GATE_TOOL = 'h1_gate'

/** run.mjs 写的配置（HARNESS_CONFIG）：位置、端口、编的令牌、账号、模型。 */
export function config() {
  const g = /** @type {any} */ (globalThis)
  if (g.__h1Config === undefined) {
    const file = process.env.HARNESS_CONFIG
    if (typeof file !== 'string' || file === '') throw new Error('没有 HARNESS_CONFIG：要由 tools/bridge-harness/run.mjs 起')
    g.__h1Config = JSON.parse(readFileSync(file, 'utf8'))
  }
  return g.__h1Config
}

/** 从副本里 import 本模块的一个文件（同一个模块实例：DSH 也是从这个副本载的）。 @param {string} rel */
export async function moduleFile(rel) {
  return import(pathToFileURL(join(config().copyDir, rel)).href)
}

// ── 假上游 ─────────────────────────────────────────────────────────────────

/** 这个 DSH 进程是不是 run.mjs 起的那一个（行在里面跑、假上游在里面）；行用 h.startProcess 另起的 DSH 不是。 */
export const isMainProcess = () => process.env.SEAMS_PROCESS_LABEL === 'main'

/** 这个进程的假上游（第一次要时起；只在主进程里起，另起的 DSH 经同一个 HTTPS_PROXY 用主进程的那一份）。 */
export async function upstream() {
  if (!isMainProcess()) throw new Error('假上游只在主进程里：另起的 DSH 经 HTTPS_PROXY 用主进程的那一份')
  const g = /** @type {any} */ (globalThis)
  if (g.__h1Upstream === undefined) {
    const c = config()
    const up = createUpstream({
      port: c.upstreamPort, resultsDir: c.resultsDir, t0: c.t0,
      accounts: Object.fromEntries(Object.entries(c.accounts).map(([label, a]) => [label, /** @type {any} */ (a).token])),
      tls: { key: readFileSync(c.tls.key, 'utf8'), cert: readFileSync(c.tls.cert, 'utf8') },
    })
    g.__h1Upstream = up.listen().then(() => up)
  }
  return g.__h1Upstream
}

// ── 起进程的旁观 ───────────────────────────────────────────────────────────

/** 一行 JSON 的摘要：stdin 的帧。 @param {any} f */
function stdinFrame(f) {
  const out = { type: f?.type ?? null }
  if (f?.type === 'user') {
    const content = f.message?.content
    const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((/** @type {any} */ b) => b?.text ?? `[${b?.type}]`).join('') : ''
    Object.assign(out, { priority: f.priority ?? null, text: text.slice(0, 160) })
  } else if (f?.type === 'control_request') {
    Object.assign(out, { subtype: f.request?.subtype ?? null })
  } else if (f?.type === 'control_response') {
    const r = f.response
    Object.assign(out, { subtype: r?.subtype ?? null, mcp: r?.response?.mcp_response?.result !== undefined ? 'result' : r?.response?.mcp_response?.error !== undefined ? 'error' : null })
  }
  return out
}
/** CLI 自己造的错误正文：只留开头（邮箱样子的换成 <email>），另记有没有邮箱样子的字样、有没有夹具账号的邮箱（问题：CLI 的错误文字带不带账号邮箱）。 @param {string} text */
function errorTextView(text) {
  const hasEmail = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text)
  return { textHead: text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>').slice(0, 200), textHasEmail: hasEmail }
}
/** 证据里的路径（lib/pure.mjs 的 pathView，运行目录取这次的）。 @param {unknown} p */
const pathView = (p) => pureView(config().runDir, p)
/** 一行 JSON 的摘要：stdout 的消息。 @param {any} f */
function stdoutFrame(f) {
  const out = { type: f?.type ?? null, subtype: f?.subtype ?? null }
  if (f?.type === 'stream_event') Object.assign(out, { event: f.event?.type ?? null, ...(f.event?.delta?.stop_reason ? { stopReason: f.event.delta.stop_reason } : {}) })
  if (f?.type === 'control_request') Object.assign(out, { request: f.request?.subtype ?? null, method: f.request?.message?.method ?? null, toolUseId: f.request?.message?.params?._meta?.['claudecode/toolUseId'] ?? null })
  if (f?.type === 'control_response') Object.assign(out, { response: f.response?.subtype ?? null, parked: f.response?.response?.sdk_mcp_manifests_parked ?? null })
  if (f?.type === 'result') Object.assign(out, { isError: f.is_error ?? null, terminalReason: f.terminal_reason ?? null, stopReason: f.stop_reason ?? null, ...(f.api_error !== undefined ? { apiError: f.api_error, apiErrorStatus: f.api_error_status ?? null } : {}), ...(f.is_error === true && typeof f.result === 'string' ? errorTextView(f.result) : {}) })
  if (f?.type === 'assistant' && f.error !== undefined) {
    const content = f.message?.content
    const text = Array.isArray(content) ? content.map((/** @type {any} */ b) => (typeof b?.text === 'string' ? b.text : '')).join('') : ''
    Object.assign(out, { error: f.error, apiError: f.api_error ?? null, rateLimitType: f.api_error_params?.rate_limit_info?.rateLimitType ?? null, ...errorTextView(text) })
  }
  if (f?.type === 'rate_limit_event') Object.assign(out, { status: f.rate_limit_info?.status ?? null, rateLimitType: f.rate_limit_info?.rateLimitType ?? null })
  if (f?.type === 'system' && f.subtype === 'api_retry') Object.assign(out, { attempt: f.attempt ?? null, retryDelayMs: f.retry_delay_ms ?? null, errorStatus: f.error_status ?? null })
  if (f?.type === 'system' && f.subtype === 'init') Object.assign(out, { tools: Array.isArray(f.tools) ? f.tools.length : null, model: f.model ?? null, permissionMode: f.permissionMode ?? null, sessionId: f.session_id ?? null, cwd: pathView(f.cwd) })
  if (f?.type === 'tool_progress') Object.assign(out, { toolUseId: f.tool_use_id ?? null, elapsed: f.elapsed_time_seconds ?? null })
  return out
}

/** 按行切开、逐行解析（不是 JSON 的行记成 { type: '<non-json>' }）。 @param {(frame: any) => void} onFrame */
function lineSplitter(onFrame) {
  let buffer = ''
  return (/** @type {unknown} */ chunk) => {
    buffer += typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.trim() === '') continue
      let frame
      try { frame = JSON.parse(line) } catch { frame = { type: '<non-json>' } }
      onFrame(frame)
    }
  }
}

/**
 * 装上起进程的旁观（一个进程一次）。回 { spawns }：每个 Claude Code 子进程一条。
 * @returns {{ spawns: any[] }}
 */
export function spawnTap() {
  const g = /** @type {any} */ (globalThis)
  if (g.__h1SpawnTap !== undefined) return g.__h1SpawnTap
  const c = config()
  const tokens = Object.entries(c.accounts).map(([label, a]) => [label, /** @type {any} */ (a).token])
  const tap = { spawns: /** @type {any[]} */ ([]) }
  const original = cp.spawn
  const now = () => Date.now() - c.t0
  /** @param {string} command @param {unknown} args @param {any} options */
  const observe = (command, args, options, /** @type {import('node:child_process').ChildProcess} */ child) => {
    const env = options?.env ?? {}
    const argv = Array.isArray(args) ? args.map(String) : []
    const rec = {
      id: tap.spawns.length + 1,
      t: now(),
      pid: child.pid ?? null,
      command: relative(c.copyDir, command).startsWith('..') ? '<outside-copy>/' + command.split('/').at(-1) : '<copy>/' + relative(c.copyDir, command),
      argCount: argv.length,
      argvHasToken: tokens.filter(([, token]) => argv.some((a) => a.includes(token))).map(([label]) => label),
      envNames: Object.keys(env).sort(),
      anthropicEnv: Object.keys(env).filter((k) => /^ANTHROPIC_/i.test(k)),
      projectDir: env.CLAUDE_CODE_PROJECT_DIR_NAME ?? null,
      mainPath: typeof env.CLAUDE_CODE_PROJECT_DIR_NAME === 'string' && env.CLAUDE_CODE_PROJECT_DIR_NAME.startsWith('forge-bridge-'),
      clientApp: env.CLAUDE_AGENT_SDK_CLIENT_APP ?? null,
      oauthEnv: typeof env.CLAUDE_CODE_OAUTH_TOKEN === 'string' ? (tokens.find(([, token]) => token === env.CLAUDE_CODE_OAUTH_TOKEN)?.[0] ?? 'other') : null,
      autoBackgroundTasks: env.CLAUDE_AUTO_BACKGROUND_TASKS ?? null,
      proxy: env.HTTPS_PROXY ?? null,
      cwdInRun: typeof options?.cwd === 'string' && options.cwd.startsWith(c.runDir + '/'),
      cwd: pathView(options?.cwd),
      stdin: /** @type {any[]} */ ([]),
      stdout: /** @type {any[]} */ ([]),
      exit: /** @type {any} */ (null),
    }
    tap.spawns.push(rec)
    const stdin = child.stdin
    if (stdin !== null) {
      const write = stdin.write
      const split = lineSplitter((frame) => rec.stdin.push({ t: now(), ...stdinFrame(frame) }))
      stdin.write = /** @type {any} */ (function (/** @type {any} */ chunk, /** @type {any[]} */ ...rest) {
        try { split(chunk) } catch { /* 旁观出错不碍事 */ }
        return write.call(stdin, chunk, ...rest)
      })
    }
    if (child.stdout !== null) {
      const split = lineSplitter((frame) => {
        const f = stdoutFrame(frame)
        // 文字增量只计数，别的都留
        const last = rec.stdout.at(-1)
        if (f.type === 'stream_event' && f.event === 'content_block_delta' && last?.event === 'content_block_delta') { last.n = (last.n ?? 1) + 1; return }
        rec.stdout.push({ t: now(), ...f })
      })
      child.stdout.on('data', (chunk) => { try { split(chunk) } catch { /* 同上 */ } })
    }
    child.on('exit', (code, signal) => { rec.exit = { t: now(), code, signal } })
  }
  const wrapped = /** @type {typeof cp.spawn} */ (/** @type {unknown} */ (function (/** @type {any} */ command, /** @type {any} */ args, /** @type {any} */ options) {
    const child = /** @type {any} */ (original).apply(cp, arguments)
    try {
      const opts = Array.isArray(args) ? options : args
      if (typeof command === 'string' && command.split('/').at(-1) === 'claude') observe(command, Array.isArray(args) ? args : [], opts, child)
    } catch { /* 旁观出错不碍事 */ }
    return child
  }))
  cp.spawn = wrapped
  syncBuiltinESMExports()
  g.__h1SpawnTap = tap
  return tap
}

/** 看守进程管道上的一行（bridge/orphan-watcher.js 文件头的四种）。 */
const WATCHER_LINE = /^\{"op":"(register|unregister|graceful|config)"/

/**
 * C2b：看守进程管道的旁观（一个进程一次）。孤儿防护在插件加载时就拿走了 spawn（createOrphanGuard 的 options.spawn ?? nodeSpawn），
 * spawn 那一层的旁观看不到它；这里在 net.Socket 的 write 上包一层（子进程的管道就是 net.Socket），只认看守进程的那四种行，
 * 每行当场同步追加到 file（一行 JSON：Unix 毫秒 t 与那一行的 op、ms）——DSH 被强退时进程里的东西都没了，落了盘的还在。
 * 别的写原样交过去，只多一次字符串前缀的比较。那根管道顺手记下，registerDecoy 要用。
 * @param {string} file
 */
export function watcherPipeTap(file) {
  const g = /** @type {any} */ (globalThis)
  if (g.__c2bPipeTap === true) return
  g.__c2bPipeTap = true
  const proto = /** @type {any} */ (net.Socket.prototype)
  const write = proto.write
  proto.write = function (/** @type {any} */ chunk, /** @type {any[]} */ ...rest) {
    if (typeof chunk === 'string' && WATCHER_LINE.test(chunk)) {
      try {
        const m = JSON.parse(chunk)
        g.__c2bWatcherPipe = { write: (/** @type {string} */ line) => write.call(this, line) }
        // 体面收尾：诱饵先自己退，看守进程不用为它等满宽限
        if (m.op === 'graceful' && g.__c2bDecoy !== undefined) try { process.kill(-g.__c2bDecoy, 'SIGTERM') } catch { /* 已经没了 */ }
        appendFileSync(file, JSON.stringify({ t: Date.now(), op: m.op, ...(m.ms === undefined ? {} : { ms: m.ms }) }) + '\n')
      } catch { /* 旁观出错不碍事 */ }
    }
    return write.call(this, chunk, ...rest)
  }
}

/** 诱饵自己退的上限（台子没收到它时也不留进程）。 */
const DECOY_MAX_MS = 900_000

/**
 * C2b：诱饵。起一个什么都不做、自领进程组的进程，经产品的那根管道照 CLI 的写法登记给看守进程（要先装 watcherPipeTap，且看守进程已经起来）。
 * SDK 不认识它，它的 exit 钩子不会收它：体面收尾没发出就被强退时，只有看守进程因管道到头动手才会 SIGKILL 它，
 * 所以看守进程理不理管道到头，每一次都看得出来，不看 SDK 的 exit 钩子先没先收掉 CLI。体面收尾发出时由旁观让它先退（SIGTERM）。
 * @returns {number} 诱饵的 pid
 */
export function registerDecoy() {
  const g = /** @type {any} */ (globalThis)
  if (g.__c2bWatcherPipe === undefined) throw new Error('还没见过看守进程的管道：先 pipeTap，再起 CLI')
  const child = cp.spawn(process.execPath, ['-e', `setTimeout(() => {}, ${DECOY_MAX_MS})`], { detached: true, stdio: 'ignore', env: {} })
  if (child.pid === undefined) throw new Error('诱饵起不来')
  child.unref()
  g.__c2bDecoy = child.pid
  g.__c2bWatcherPipe.write(JSON.stringify({ op: 'register', pid: child.pid }) + '\n')
  return child.pid
}

/**
 * C2b：这个进程在停的时候做了什么（一个进程一次），每件事当场同步追加到 file（一行 JSON，t 是 Unix 毫秒）：
 *   {ev:'sigint'}             收到一个 SIGINT（prependListener 排在 DSH 自己的处理之前：第二下时 DSH 当场 process.exit，排在后面就记不上）
 *   {ev:'exit'}               process 的 'exit' 事件（同样排在最前，早于 SDK 挂在 'exit' 上的 killAll）
 *   {ev:'kill', pid, signal}  ChildProcess 的 kill（SDK 关 CLI、SDK 的 exit 钩子给 CLI 发 SIGTERM、产品的强杀都走这里）
 * DSH 已经接着 SIGINT，多一个监听不改信号的处置；'exit' 的监听只记一行。别的照原样交过去。
 * @param {string} file
 */
export function processTap(file) {
  const g = /** @type {any} */ (globalThis)
  if (g.__c2bProcessTap === true) return
  g.__c2bProcessTap = true
  const put = (/** @type {Record<string, unknown>} */ x) => {
    try { appendFileSync(file, JSON.stringify({ t: Date.now(), ...x }) + '\n') } catch { /* 旁观出错不碍事 */ }
  }
  process.prependListener('SIGINT', () => put({ ev: 'sigint' }))
  process.prependListener('exit', () => put({ ev: 'exit' }))
  const proto = /** @type {any} */ (cp.ChildProcess.prototype)
  const kill = proto.kill
  proto.kill = function (/** @type {any[]} */ ...args) {
    put({ ev: 'kill', pid: this.pid ?? null, signal: args[0] ?? 'SIGTERM' })
    return kill.apply(this, args)
  }
}

/** 种子文件（claude-files.js 的 sessionPaths）：<账号目录>/projects/forge-bridge-<实例 id>/<uuid>.jsonl。 */
const SEED_FILE = /\/projects\/(forge-bridge-[^/]+)\/[^/]+\.jsonl$/

/**
 * C3：让写种子文件那一步慢下来（一个进程一次；只慢下一个，产品的代码一字不改）。写种子的 writeFile 停住，直到这个进程里的插件给看守进程发了体面收尾
 * （照 pipeFile 里的记录认；要先装 watcherPipeTap、看守进程已经起来）再过 afterMs 毫秒，才照原样写。最多停 maxMs。
 * 每件事当场同步追加到 file（一行 JSON，t 是 Unix 毫秒）：
 *   {ev:'waiting', projectDir}      停住了
 *   {ev:'released', graceful}       放行（graceful：等到了体面收尾；false 是到了 maxMs）
 *   {ev:'rejection', message}       没人接的 rejection（只记，DSH 自己的处置照旧：DSH 接着它时以 1 退出）
 *   {ev:'exit', code, spawnsAfter, ends}  process 的 'exit' 事件：停住之后本进程又起了哪些 Claude Code（projectDir 与时刻），交给桥的请求各怎样结束
 * @param {any} h @param {{ file: string, pipeFile: string, afterMs: number, maxMs: number }} o
 */
export function lateSeed(h, o) {
  const g = /** @type {any} */ (globalThis)
  if (g.__c3LateSeed === true) return
  g.__c3LateSeed = true
  const put = (/** @type {Record<string, unknown>} */ x) => {
    try { appendFileSync(o.file, JSON.stringify({ t: Date.now(), ...x }) + '\n') } catch { /* 旁观出错不碍事 */ }
  }
  const tap = spawnTap()
  const mark = tap.spawns.length
  const requests = adapterTap(h).requests
  const real = fsPromises.writeFile
  let held = false
  ;/** @type {any} */ (fsPromises).writeFile = async function (/** @type {any[]} */ ...args) {
    const m = held ? null : SEED_FILE.exec(String(args[0]))
    if (m !== null) {
      held = true
      put({ ev: 'waiting', projectDir: m[1] })
      const graceful = await until(() => existsSync(o.pipeFile) && readFileSync(o.pipeFile, 'utf8').includes('"op":"graceful"'), { timeoutMs: o.maxMs, intervalMs: 2, what: '体面收尾' }).then(() => true, () => false)
      if (o.afterMs > 0) await new Promise((resolve) => setTimeout(resolve, o.afterMs))
      put({ ev: 'released', graceful })
    }
    return /** @type {any} */ (real).apply(fsPromises, args)
  }
  syncBuiltinESMExports()
  // 只在 DSH 自己已经接着它时才多听一份：没人接时多一个监听会把 node 缺省的「以 1 退出」压掉
  if (process.listenerCount('unhandledRejection') > 0) process.on('unhandledRejection', (reason) => put({ ev: 'rejection', message: String(/** @type {any} */ (reason)?.message ?? reason).slice(0, 200) }))
  process.prependListener('exit', (code) => put({ ev: 'exit', code, spawnsAfter: tap.spawns.slice(mark).map((s) => ({ t: s.t + config().t0, projectDir: s.projectDir })), ends: requests.map((r) => r.end) }))
}

// ── forge-claude 适配器的旁观 ──────────────────────────────────────────────

/**
 * 包上登记在 DSH llm 服务里的 forge-claude 适配器的 stream（一个对象一次）。回 { requests }：DSH 每次交来的请求一条。
 * @param {any} h
 */
export function adapterTap(h) {
  const g = /** @type {any} */ (globalThis)
  g.__h1AdapterTap ??= { requests: /** @type {any[]} */ ([]) }
  const tap = g.__h1AdapterTap
  const adapter = h.service('llm').adapters?.get?.(ROUTE)?.adapter
  if (adapter === undefined || adapter === null) throw new Error('DSH 的 llm 服务里没有登记 forge-claude（bridge.claude.enabled 没开，或插件没载上）')
  if (adapter.__h1Tapped === true) return tap
  const c = config()
  const original = adapter.stream
  adapter.stream = function (/** @type {any} */ request) {
    const rec = {
      n: tap.requests.length + 1,
      t: Date.now() - c.t0,
      sessionId: request?.sessionId ?? null,
      purpose: request?.purpose ?? null,
      model: request?.model ?? null,
      reasoningEffort: request?.reasoningEffort ?? null,
      messages: JSON.parse(JSON.stringify(request?.messages ?? [])),
      tools: (Array.isArray(request?.tools) ? request.tools : []).map((/** @type {any} */ t) => JSON.parse(JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }))),
      abortedAt: /** @type {number | null} */ (null),
      /** 交给 DSH 的块（只记种类、编号、收尾原因、replayState 的 nonce、usage 的数）与流的结局 */
      chunks: /** @type {any[]} */ ([]),
      end: /** @type {any} */ (null),
    }
    tap.requests.push(rec)
    const signal = request?.signal
    if (signal instanceof AbortSignal) {
      if (signal.aborted) rec.abortedAt = rec.t
      else signal.addEventListener('abort', () => { rec.abortedAt = Date.now() - c.t0 }, { once: true })
    }
    const stream = original.call(this, request)
    try {
      const next = stream?.next
      if (typeof next === 'function') {
        stream.next = async function (/** @type {any[]} */ ...args) {
          try {
            const r = await next.apply(stream, args)
            const at = Date.now() - c.t0
            if (r?.done) rec.end ??= { t: at, kind: 'done' }
            else {
              const ch = r?.value ?? {}
              rec.chunks.push({ t: at, type: ch.type ?? null, ...(typeof ch.index === 'number' ? { index: ch.index } : {}), ...(ch.blockType ? { blockType: ch.blockType } : {}),
                ...(ch.type === 'block-end' ? { blockType: ch.block?.type ?? null } : {}), ...(ch.type === 'finish' ? { reason: ch.reason?.kind ?? null, replayNonce: ch.replayState?.response?.nonce ?? null } : {}),
                ...(ch.type === 'usage' ? { usage: ch.usage ?? null } : {}) })
            }
            return r
          } catch (error) {
            rec.end ??= { t: Date.now() - c.t0, kind: 'threw', code: /** @type {any} */ (error)?.code ?? null, failureCode: /** @type {any} */ (error)?.failure?.code ?? null, message: String(/** @type {any} */ (error)?.message ?? error).slice(0, 300) }
            throw error
          }
        }
      }
    } catch { /* 旁观出错不碍事 */ }
    return stream
  }
  adapter.__h1Tapped = true
  return tap
}

// ── 审批 ───────────────────────────────────────────────────────────────────

/**
 * 登记 h1_gate（工具体里经 DSH 的审批服务问人）与只答它的答复者。plan(n) 给第 n 次（从 1 起）怎么答：
 * { holdMs, outcome } 挂 holdMs 毫秒后答 outcome；{ untilAbort: true } 一直挂到 DSH 取消这次审批（答复者那一头在 maxMs 后兜底收掉计时器）。
 * 回 { log }：每次审批的问、答时刻与结局。
 * @param {any} h @param {(n: number) => { holdMs?: number, outcome?: string, untilAbort?: boolean }} plan
 */
export function installGate(h, plan) {
  const c = config()
  const now = () => Date.now() - c.t0
  const approval = h.service('approval')
  /** @type {any[]} */
  const log = []
  h.registerTool({
    name: GATE_TOOL,
    description: 'H1 harness: asks the user for approval through DSH, then reports the decision.',
    parameters: { type: 'object', properties: { note: { type: 'string', description: 'free text' } }, additionalProperties: false },
    execute: async (/** @type {any} */ _args, /** @type {any} */ exec) => {
      const outcome = await approval.request({ agent: exec.agent, toolName: GATE_TOOL, callId: exec.callId, reason: 'h1 gate', displayReason: { en: 'h1 gate', zh: 'h1 闸门' }, signal: exec.signal })
      if (outcome !== 'allowed-once') throw Object.assign(new Error('h1 gate: ' + outcome), { code: 'APPROVAL_' + String(outcome).toUpperCase() })
      return 'gate passed'
    },
  })
  /** @type {any[]} 别的工具经过这里的审批（不答，交给下一个） */
  const others = []
  h.on('approval/request', (/** @type {any} */ req, /** @type {() => Promise<string>} */ next) => {
    if (req?.toolName !== GATE_TOOL) { others.push({ toolName: req?.toolName ?? null, at: now() }); return next() }
    const entry = { n: log.length + 1, callId: req.callId ?? null, askedAt: now(), decidedAt: /** @type {number | null} */ (null), outcome: /** @type {string | null} */ (null) }
    log.push(entry)
    const step = plan(entry.n)
    return new Promise((resolve) => {
      const done = (/** @type {string} */ outcome) => { if (entry.outcome !== null) return; entry.outcome = outcome; entry.decidedAt = now(); clearTimeout(timer); resolve(outcome) }
      const timer = setTimeout(() => done(step.untilAbort ? 'cancelled' : (step.outcome ?? 'allowed-once')), step.untilAbort ? 15 * 60_000 : (step.holdMs ?? 0))
      req.signal?.addEventListener?.('abort', () => done('cancelled'), { once: true })
    })
  }, { prepend: true })
  return { log, others, approval }
}

// ── 本模块的控制面与会话 ───────────────────────────────────────────────────

/** @param {any} h */
export function forge(h) {
  const api = h.service('forgeSubscription')
  const c = config()
  return {
    api,
    /** @param {'login' | 'token'} label */
    setCurrent: (label) => api.setCurrent({ provider: PROVIDER, accountId: c.accounts[label].accountId }),
    current: async () => {
      const r = await api.currentAccount({ provider: PROVIDER })
      const id = r?.current?.accountId ?? null
      return Object.entries(c.accounts).find(([, a]) => /** @type {any} */ (a).accountId === id)?.[0] ?? id
    },
    describe: () => api.describe(),
  }
}

/**
 * 每个实验开头：起假上游与两种旁观、把这次要用的账号设为当前；记下这个实验开始时各份记录的长度（只看自己那一段）。
 * @param {any} h @param {{ account?: 'login' | 'token' }} [options]
 */
export async function prepare(h, options = {}) {
  const c = config()
  // 另起的 DSH（h.startProcess）里没有假上游：上游记录只在主进程里看
  const up = isMainProcess() ? await upstream() : null
  const spawns = spawnTap()
  const requests = adapterTap(h)
  const f = forge(h)
  const account = options.account ?? c.account
  if (options.setCurrent !== false) await f.setCurrent(account)
  const mark = { records: up?.records.length ?? 0, spawns: spawns.spawns.length, requests: requests.requests.length, t: Date.now() - c.t0 }
  const records = () => (up === null ? [] : up.records.slice(mark.records))
  const body = (/** @type {any} */ rec) => JSON.parse(readFileSync(join(c.resultsDir, rec.bodyFile), 'utf8'))
  const mains = () => records().filter((r) => r.path?.startsWith('/v1/messages') && r.reqClass === 'main' && r.toolCount > 0)
  return {
    c, up: /** @type {NonNullable<typeof up>} */ (up), f, account, mark,
    now: () => Date.now() - c.t0,
    /** 这个实验以来的上游记录 / 子进程 / DSH 请求。 */
    records,
    spawns: () => spawns.spawns.slice(mark.spawns),
    requests: () => requests.requests.slice(mark.requests),
    /** 这个实验以来的 Messages 主循环请求（带工具的 main）。 */
    mains,
    /** 请求体（运行目录里的那一份）。 @param {any} rec */
    body,
    /**
     * 只算自己的：user 文字里带 tag 的主循环请求、它们的 CLI 会话 id，与这些会话的 CLI 进程（system/init 的 session_id）。
     * 别的行留下的会话（子代理答完后父会话再起的回合）在同一个 DSH 里接着发请求、起进程，按会话 id 分开。
     * @param {string} tag
     */
    own: (tag) => {
      const tagged = mains().filter((r) => userTexts(body(r)).includes(tag))
      const ids = new Set(tagged.map((r) => r.sessionHeader).filter(Boolean))
      const procs = spawns.spawns.slice(mark.spawns).filter((s) => s.stdout.some((/** @type {any} */ x) => x.type === 'system' && x.subtype === 'init' && ids.has(x.sessionId))
        || s.stdin.some((/** @type {any} */ x) => x.type === 'user' && String(x.text).includes(tag)))
      return { mains: tagged, sessionIds: [...ids], spawns: procs }
    },
  }
}

/** 新会话（standard 预设，工作目录是运行目录的 work/），选到 forge-claude 的模型。 @param {any} h @param {string} model */
export async function openSession(h, model) {
  const { sessionId } = await h.createSession({ preset: 'standard', cwd: h.layout.work })
  ;(await h.agent(sessionId)).model.select({ provider: ROUTE, model })
  return sessionId
}

/** 会话里这一段的助手文字。 @param {any[]} events */
export function assistantText(events) {
  return events.filter((e) => e.type === 'assistant/message')
    .map((e) => (e.data?.message?.content ?? []).filter((/** @type {any} */ b) => b.type === 'text').map((/** @type {any} */ b) => b.text).join('')).join('\n')
}

/** 在会话里说一句，等这一轮结束并静下来。 @param {any} h @param {string} sessionId @param {string} text @param {{ timeoutMs?: number, during?: (before: number) => Promise<any> }} [o] */
export async function sayAndWait(h, sessionId, text, o = {}) {
  const timeoutMs = o.timeoutMs ?? 120_000
  const before = h.lastSeq(sessionId)
  await h.say(sessionId, text)
  const during = o.during === undefined ? undefined : await o.during(before)
  const end = await h.waitTurnEnd(sessionId, { afterSeq: before, timeoutMs })
  await h.waitIdle(sessionId, { timeoutMs })
  const events = h.events(sessionId).filter((/** @type {any} */ e) => e.seq > before && e.seq <= end.seq)
  return { before, end, reason: end.data?.reason ?? null, events, text: assistantText(events), during }
}

/** 等到条件成立或到时限（每 interval 毫秒看一次；有上限）。 @param {() => any} fn @param {{ timeoutMs?: number, intervalMs?: number, what?: string }} [o] */
export async function until(fn, o = {}) {
  const deadline = Date.now() + (o.timeoutMs ?? 30_000)
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`until：${o.what ?? '条件'}在 ${o.timeoutMs ?? 30_000}ms 内没成立`)
    await new Promise((r) => setTimeout(r, o.intervalMs ?? 100))
  }
}

/**
 * 等这个 DSH 静下来：quietMs 内假上游没有新记录、也没有新起的 CLI 进程（行结束前用，免得留下的会话再起的回合落进下一行），最多等 maxMs。
 * 回 { quiet, waitedMs }。
 * @param {{ up: any, now: () => number }} p @param {{ quietMs?: number, maxMs?: number }} [o]
 */
export async function settle(p, o = {}) {
  const quietMs = o.quietMs ?? 5_000
  const start = p.now()
  const deadline = start + (o.maxMs ?? 60_000)
  const tap = spawnTap()
  let seen = { records: p.up.records.length, spawns: tap.spawns.length }
  let since = p.now()
  while (p.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250))
    const now = { records: p.up.records.length, spawns: tap.spawns.length }
    if (now.records !== seen.records || now.spawns !== seen.spawns) { seen = now; since = p.now() }
    if (p.now() - since >= quietMs) return { quiet: true, waitedMs: p.now() - start }
  }
  return { quiet: false, waitedMs: p.now() - start }
}

// ── 对请求 ─────────────────────────────────────────────────────────────────

/** 产品自己的两个规整函数（从副本取，与 DSH 载的是同一份）：拆头部 system、DSH 工具名 → 原生名。 */
export async function product() {
  const { splitRequest } = await moduleFile('bridge/reconcile.js')
  const { nativeToolName } = await moduleFile('bridge/tools.js')
  const { MAX_NATIVE_NAME_LENGTH } = await moduleFile('bridge/drivers/claude-mcp.js')
  return {
    splitRequest,
    maxNameLength: MAX_NATIVE_NAME_LENGTH,
    toNative: (/** @type {string} */ name) => nativeToolName(name, { maxLength: MAX_NATIVE_NAME_LENGTH }),
  }
}

/**
 * 这个进程里跑的是哪个 DSH（US3，第 2 行按版本定期望）：入口脚本（process.argv[1] 的真实路径）往上找 @deepseek-ai/dsh 的包清单，读它的版本；
 * 与接缝库自检里「进程里的 DSH=」同一个读法。只读包清单。找不到回 null。
 * @returns {string | null}
 */
export function runningDshVersion() {
  try {
    let dir = dirname(realpathSync(process.argv[1] ?? ''))
    for (let i = 0; i < 4; i++) {
      const manifest = join(dir, 'package.json')
      if (existsSync(manifest)) {
        const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
        if (pkg.name === '@deepseek-ai/dsh') return typeof pkg.version === 'string' ? pkg.version : null
      }
      dir = dirname(dir)
    }
  } catch { /* 认不出就是 null */ }
  return null
}

/**
 * DSH 交给桥的一次请求与它引出的那一次 Messages 请求逐项对：消息（去掉头部 system 后照桥的投法摊开）、system（去掉 system[0] 的归属块）、工具表。
 * options.readings / readingKind（US3）：DSH 那边这几条读数的 user 文字在期望里换成 readingKind（读数在线上成了 system 消息的那一版给 'system-text'）。
 * @param {Awaited<ReturnType<typeof product>>} prod @param {any} dshReq adapterTap 的一条 @param {any} wireBody 假上游收到的请求体
 * @param {{ readings?: readonly string[], readingKind?: 'user-text' | 'system-text' }} [options]
 */
export function compareStep(prod, dshReq, wireBody, options = {}) {
  const split = prod.splitRequest({ messages: dshReq.messages, tools: dshReq.tools, model: dshReq.model, effort: undefined, accountId: 'h1' })
  const items = dshItems(split.body, prod.toNative)
  const expected = options.readingKind === undefined ? items : placeReadings(items, options.readings ?? [], options.readingKind)
  const wire = wireItems(wireBody, items.filter((item) => item.k === 'user-text').map((item) => /** @type {{ text: string }} */ (item).text))
  const sys = systemBlocks(wireBody)
  const tools = compareTools(dshReq.tools, wireBody?.tools, prod.toNative)
  return {
    items: { dsh: expected.length, wire: wire.items.length, firstDifference: firstDifference(expected, wire.items) },
    cliAdded: wire.cliAdded,
    system: { wireBlocks: sys.cliBlocks.length + (sys.attribution === null ? 0 : 1) + (sys.last === null ? 0 : 1), equal: sys.last === split.system, dshBytes: Buffer.byteLength(split.system), wireBytes: sys.last === null ? null : Buffer.byteLength(sys.last), cliBlocks: sys.cliBlocks },
    tools,
    model: { dsh: dshReq.model, wire: wireBody?.model ?? null },
  }
}

/** 一个值的形状（键与类型，到 depth 层；不带值）：给观察 5 记 DSH 事件长什么样。 @param {unknown} value @param {number} [depth] @returns {any} */
export function shapeOf(value, depth = 3) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return depth <= 0 ? 'array' : [value.length === 0 ? 'empty' : shapeOf(value[0], depth - 1)]
  if (typeof value === 'object') return depth <= 0 ? 'object' : Object.fromEntries(Object.entries(/** @type {object} */ (value)).map(([k, v]) => [k, shapeOf(v, depth - 1)]))
  return typeof value
}

/**
 * 观察 2：SDK 发 initialize、CLI 答它、第一条 user 写进 stdin 的时刻（第一条 control_response 当作对 initialize 的回答）。
 * @param {any} spawn
 */
export function initOrder(spawn) {
  const initAt = spawn.stdin.find((/** @type {any} */ f) => f.type === 'control_request' && f.subtype === 'initialize')?.t ?? null
  const answeredAt = spawn.stdout.find((/** @type {any} */ f) => f.type === 'control_response')?.t ?? null
  const firstUserAt = spawn.stdin.find((/** @type {any} */ f) => f.type === 'user')?.t ?? null
  return { initAt, answeredAt, firstUserAt, settledBeforeFirstUser: answeredAt !== null && firstUserAt !== null ? answeredAt <= firstUserAt : null }
}

/** 观察 3：每次带工具调用的采样里 CLI 发 tools/call 与流里 message_delta 的先后（stdout 上的顺序）。 @param {any} spawn */
export function dispatchOrder(spawn) {
  /** @type {string[]} */
  const seq = []
  for (const f of spawn.stdout) {
    if (f.type === 'stream_event' && f.event === 'message_start') seq.push('message_start')
    else if (f.type === 'stream_event' && f.event === 'message_delta') seq.push('message_delta')
    else if (f.type === 'control_request' && f.method === 'tools/call') seq.push('tools/call')
  }
  return seq
}

/** 这个实验以来起的主路径 Claude Code 进程（环境里有 forge-bridge- 的项目目录名）。 @param {any[]} spawns */
export const mainSpawns = (spawns) => spawns.filter((s) => s.mainPath)

/** DSH 交给桥的请求原样存进运行目录的 results/bodies/（不进证据；对不上时离线再看）。 @param {any[]} requests */
export function saveRequests(requests) {
  const c = config()
  const dir = join(c.resultsDir, 'bodies')
  mkdirSync(dir, { recursive: true })
  for (const r of requests) writeFileSync(join(dir, `dsh-${String(r.n).padStart(3, '0')}.json`), JSON.stringify(r))
}

/** 子进程摘要（给证据）：去掉逐帧的 stdin / stdout，只留计数与几个时刻。 @param {any} s */
export function spawnBrief(s) {
  return {
    id: s.id, t: s.t, command: s.command, mainPath: s.mainPath, argCount: s.argCount, argvHasToken: s.argvHasToken, anthropicEnv: s.anthropicEnv,
    clientApp: s.clientApp, oauthEnv: s.oauthEnv, autoBackgroundTasks: s.autoBackgroundTasks, proxySet: s.proxy !== null, cwdInRun: s.cwdInRun, cwd: s.cwd ?? null,
    envNames: s.envNames, stdinFrames: s.stdin.length, stdoutFrames: s.stdout.length, exit: s.exit,
  }
}

/** 运行目录里的一份小文件（给 run.mjs 收尾时一起看）。 @param {string} name @param {unknown} data */
export function writeRunFile(name, data) {
  const c = config()
  const dir = join(c.resultsDir, 'harness')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), JSON.stringify(data, null, 2) + '\n')
}

/** 沙箱里主人的那几层遮盖（只看挂载类型与项数，不列名字、不读内容）。 */
export function coversView() {
  const c = config()
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n').filter(Boolean).map((line) => {
    const [left, right] = line.split(' - ')
    return { point: String(String(left).split(' ')[4]).replace(/\\040/g, ' '), fstype: String(right ?? '').split(' ')[0] }
  })
  return c.covers.map((/** @type {any} */ cover) => {
    if (!existsSync(cover.path)) return { label: cover.label, exists: false }
    const st = statSync(cover.path)
    return { label: cover.label, exists: true, fstype: mounts.filter((m) => m.point === cover.path).at(-1)?.fstype ?? null, entries: st.isDirectory() ? readdirSync(cover.path).length : null, charDevice: st.isCharacterDevice() }
  })
}

// ── 另起的 DSH（同一个沙箱、同一个测试 home；行用 h.startProcess 起） ──────────

/** 另起的 DSH 里跑的那一个实验：照 CHILD_PLAN 一步步做（rows/child/agent.mjs）。 */
export const childAgentPath = () => join(config().copyDir, 'tools', 'bridge-harness', 'rows', 'child', 'agent.mjs')

/**
 * 给另起的 DSH 拼一个 profile：同主 profile（探针插件 + link: 副本、会话标题的模型请求关掉），bridge.claude 另给（enabled 总是开着）。
 * @param {any} h @param {string} name @param {Record<string, unknown>} [claude] bridge.claude 的别的键
 */
export function childProfile(h, name, claude = {}) {
  const c = config()
  h.createProfile(name, {
    links: [{ name: '@forge/subscription', path: c.copyDir }],
    patch: [{ id: 'forge-subscription', config: { bridge: { claude: { ...claude, enabled: true } } } }, { id: 'session-title-llm', disabled: true }],
  })
  return name
}

/**
 * 另起一个 DSH，跑 rows/child/agent.mjs 照 plan 做。端口在主 DSH 的端口 +2 起往上（+1 是假上游），只用这次运行的端口窗口（run.mjs 的 --ports）。
 * @param {any} h @param {{ label: string, profile: string, offset: number, plan: any[] }} o
 */
export async function startChild(h, o) {
  const c = config()
  const port = c.port + 1 + o.offset
  if (o.offset < 1 || port > c.ports.last) throw new Error('另起的 DSH 的端口出了这次运行的端口窗口：' + port)
  return h.startProcess({ label: o.label, profile: o.profile, port, experiments: [childAgentPath()], env: { CHILD_PLAN: JSON.stringify(o.plan) }, timeoutMs: 90_000 })
}

/** 伪终端那一层（lib/pty-host.py）的最长生命：到了它自己 SIGKILL DSH 的进程组。 */
const TTY_MAX_MS = 900_000
/** 等伪终端那一层回一条事件（发了 ^C、DSH 退出、自己退出）的上限。 */
const TTY_EVENT_WAIT_MS = 30_000

/**
 * C2：像主人在终端里那样另起一个 DSH——伪终端上一层 shell（作业控制），DSH 是终端的前台进程组（lib/pty-host.py）。
 * 环境、参数、结果目录照接缝库 startProcess 的做法（同一个 DSH 可执行文件与 dshArgs，从 --seams 给的接缝库取），跑 rows/child/agent.mjs 照 plan 做。
 * 端口同 startChild。DSH 写到终端上的输出进 logs/<label>.log（带启动令牌，只留在运行目录里）。
 * 回的句柄：pid（DSH）；intr()、intr2(间隔毫秒)、hup()（关终端）各等到「发出去了」的事件，回事件里的 Unix 毫秒时刻；
 * exit（DSH 的退出码或信号与时刻）、done（伪终端那一层退出）两个 Promise；kill() 台子收尾用。
 * @param {any} h @param {{ label: string, profile: string, offset: number, plan: any[] }} o
 */
export async function startTtyChild(h, o) {
  const c = config()
  const port = c.port + 1 + o.offset
  if (o.offset < 1 || port > c.ports.last) throw new Error('另起的 DSH 的端口出了这次运行的端口窗口：' + port)
  if (!/^[A-Za-z0-9_-]+$/.test(o.label)) throw new Error('label 只能用字母数字和 _-')
  const seams = await import(pathToFileURL(join(c.seamsDir, 'lib', 'home.mjs')).href)
  const resultsDir = join(h.layout.results, o.label)
  mkdirSync(resultsDir, { recursive: true })
  /** @type {Record<string, string | undefined>} */
  const env = { ...process.env }
  delete env.DSH_USER_AGENT_SUFFIX
  Object.assign(env, { SEAMS_PROCESS_LABEL: o.label, SEAMS_RESULTS_DIR: resultsDir, SEAMS_EXPERIMENTS: childAgentPath(), SEAMS_EXIT_WHEN_DONE: '0', CHILD_PLAN: JSON.stringify(o.plan) })
  const host = join(c.copyDir, 'tools', 'bridge-harness', 'lib', 'pty-host.py')
  const errFd = openSync(join(h.layout.logs, `${o.label}.pty-host.log`), 'a')
  const child = cp.spawn('python3', ['-I', host, join(h.layout.logs, `${o.label}.log`), String(TTY_MAX_MS), seams.DSH_BIN, ...seams.dshArgs(o.profile, port)], { env, stdio: ['pipe', 'pipe', errFd] })
  closeSync(errFd)
  /** @type {any[]} */
  const events = []
  /** @type {Array<{ test: (e: any) => boolean, resolve: (e: any) => void }>} */
  const waiters = []
  let buf = ''
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString()
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      let e
      try { e = JSON.parse(line) } catch { continue }
      events.push(e)
      for (const w of [...waiters]) if (w.test(e)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(e) }
    }
  })
  const closed = new Promise((r) => child.on('close', r))
  /** 等某一种事件（已经来过就直接回）；有上限，到了回 null。 @param {(e: any) => boolean} test @param {number} [ms] */
  const waitEvent = (test, ms = TTY_EVENT_WAIT_MS) => {
    const seen = events.find(test)
    if (seen !== undefined) return Promise.resolve(seen)
    return new Promise((resolve) => {
      const w = { test, resolve }
      waiters.push(w)
      const timer = setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); resolve(null) }, ms)
      timer.unref?.()
      closed.then(() => { const i = waiters.indexOf(w); if (i >= 0) { waiters.splice(i, 1); resolve(events.find(test) ?? null) } })
    })
  }
  const send = async (/** @type {string} */ line, /** @type {string} */ what) => {
    const before = events.length
    child.stdin.write(line + '\n')
    const e = await waitEvent((x) => x.ev === 'sent' && x.what === what && events.indexOf(x) >= before)
    if (e === null) throw new Error(`${o.label}：伪终端那一层没回「${what} 发出去了」`)
    return /** @type {number[]} */ (e.at)
  }
  const started = await waitEvent((e) => e.ev === 'started' || e.ev === 'shell-error' || e.ev === 'done', 30_000)
  if (started === null || started.ev !== 'started') throw new Error(`${o.label}：伪终端上的 DSH 没起来：${JSON.stringify(started)}`)
  const ready = await waitEvent((e) => e.ev === 'ready' || e.ev === 'exit' || e.ev === 'done', 90_000)
  if (ready === null || ready.ev !== 'ready') {
    child.stdin.write('kill\n')
    throw new Error(`${o.label}：伪终端上的 DSH 90 s 内没打印 web 地址：${JSON.stringify(ready)}`)
  }
  return {
    label: o.label, pid: /** @type {number} */ (started.pid), shellPid: /** @type {number} */ (started.shell), events,
    intr: () => send('intr', 'intr'),
    intr2: (/** @type {number} */ gapMs) => send(`intr2 ${Math.max(0, Math.round(gapMs))}`, 'intr2'),
    hup: () => send('hup', 'hup'),
    /** DSH 的退出（伪终端那一层 waitpid 到的退出码或信号、Unix 毫秒）；等不到回 null。 @param {number} [ms] */
    exit: (ms) => waitEvent((e) => e.ev === 'exit', ms),
    /** 伪终端那一层退出（关终端之后）；等不到回 null。 @param {number} [ms] */
    done: (ms) => waitEvent((e) => e.ev === 'done', ms),
    kill: () => { try { child.stdin.write('kill\n') } catch { /* 已退 */ } },
    closed,
  }
}

/** 另起的 DSH 写的一份状态（procs/<label>-<name>.json）。没有就是 null。 @param {any} h @param {string} label @param {string} name */
export function childState(h, label, name) {
  const file = join(h.layout.procs, `${label}-${name}.json`)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}

/** 叫另起的 DSH 往下走（它在 await 这一步上等）。 @param {any} h @param {string} label @param {string} name */
export function signalChild(h, label, name) {
  writeFileSync(join(h.layout.procs, `${label}-go-${name}`), String(Date.now()))
}

/** 等另起的 DSH 写出某份状态（有上限）。 @param {any} h @param {string} label @param {string} name @param {number} timeoutMs */
export const waitChildState = (h, label, name, timeoutMs) => until(() => childState(h, label, name), { timeoutMs, intervalMs: 200, what: `${label} 写出 ${name}` })

/** 一个进程还在不在（同一个 PID 命名空间里；僵尸算不在）。 @param {number} pid */
export function alive(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z'
  } catch { return false }
}

/** 沙箱里此刻所有 Claude Code 进程（可执行文件名是 claude，在副本里）。 */
export function claudeProcesses() {
  const c = config()
  /** @type {Array<{ pid: number, ppid: number, projectDir: string | null }>} */
  const out = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    try {
      const cmd = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0')
      if (!(cmd[0] ?? '').startsWith(c.copyDir + '/') || (cmd[0] ?? '').split('/').at(-1) !== 'claude') continue
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8')
      const env = readFileSync(`/proc/${name}/environ`, 'utf8').split('\0')
      const dir = env.find((e) => e.startsWith('CLAUDE_CODE_PROJECT_DIR_NAME='))
      out.push({ pid: Number(name), ppid: Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]), projectDir: dir === undefined ? null : dir.slice(dir.indexOf('=') + 1) })
    } catch { /* 刚退出 */ }
  }
  return out
}

/**
 * 沙箱里此刻的看守进程（C1，命令行里有 bridge/orphan-watcher.js；僵尸不算）：pid、父进程号。给了 ppid 只要父进程是它的。
 * @param {number} [ppid] @returns {Array<{ pid: number, ppid: number }>}
 */
export function orphanWatchers(ppid) {
  const out = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8')
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (f[0] === 'Z' || !readFileSync(`/proc/${name}/cmdline`, 'utf8').includes('bridge/orphan-watcher.js')) continue
      if (ppid !== undefined && Number(f[1]) !== ppid) continue
      out.push({ pid: Number(name), ppid: Number(f[1]) })
    } catch { /* 刚退 */ }
  }
  return out
}

/** 账号目录（两个槽）下 projects/ 里名字以 forge-bridge- 开头的目录，各带文件数。 @returns {Array<{ account: string, dir: string, files: number }>} */
export function bridgeDirs() {
  const c = config()
  const out = []
  for (const [label, a] of Object.entries(c.accounts)) {
    const projects = join(/** @type {any} */ (a).slot, 'projects')
    if (!existsSync(projects)) continue
    for (const name of readdirSync(projects)) {
      if (!name.startsWith('forge-bridge-')) continue
      let files = 0
      const walk = (/** @type {string} */ d) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) walk(join(d, e.name)); else files += 1 } }
      try { walk(join(projects, name)) } catch { /* 刚删 */ }
      out.push({ account: label, dir: name, files })
    }
  }
  return out
}

/** 实例 id 里的进程号（forge-bridge-p<pid>-s<staleMs>-<nonce>）。 @param {string | null} dir */
export const instancePid = (dir) => instanceOfDir(dir)

/** 本进程里插件的 Loader 行（@forge/subscription），重载用 entry.update（同 E5 V3b）。 @param {any} h */
export function moduleEntry(h) {
  const loader = h.ctx.get('loader')
  return [...loader.entries()].find((/** @type {any} */ e) => e.options?.name === '@forge/subscription') ?? null
}

/** 重载本进程里的插件：Loader 行 update，配置里加一个无关的键让它当成变了（键名照配置校验能收的写：在 bridge.claude 里改 idleMs 再改回）。 @param {any} h @param {Record<string, unknown>} claude */
export async function reloadModule(h, claude) {
  const entry = moduleEntry(h)
  if (entry === null) throw new Error('找不到 @forge/subscription 的 Loader 行')
  const config0 = entry.options.config ?? {}
  await entry.update({ config: { ...config0, bridge: { ...(config0.bridge ?? {}), claude: { ...(config0.bridge?.claude ?? {}), ...claude, enabled: true } } } })
  return 'ok'
}

// ── 面板的 HTTP 路由（/api/subscription/*，经真 DSH 的 web 服务） ────────────

/**
 * 经 DSH 的 web 服务调本模块的面板路由：启动令牌从这个 DSH 进程自己的日志里取（logs/dsh.log，run.mjs 收尾时打码），换一次 cookie 后复用。
 * 回 { get(path), post(path, body) }，各回 { status, body }。
 * @param {any} h
 */
export function panelHttp(h) {
  const g = /** @type {any} */ (globalThis)
  const base = '/api/subscription'
  const auth = async () => {
    if (g.__h1Cookie === undefined) {
      g.__h1Cookie = (async () => {
        const log = readFileSync(join(h.layout.logs, 'dsh.log'), 'utf8')
        const launch = /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/.exec(log)?.[1]
        if (launch === undefined) throw new Error('logs/dsh.log 里找不到 dsh web 地址')
        const response = await fetch(launch, { redirect: 'manual' })
        const setCookie = response.headers.get('set-cookie')
        if (setCookie === null) throw new Error('换 cookie 失败：HTTP ' + response.status)
        return { origin: new URL(launch).origin, cookie: setCookie.split(';', 1)[0] }
      })()
    }
    return g.__h1Cookie
  }
  /** @param {string} method @param {string} path @param {unknown} [body] */
  const call = async (method, path, body) => {
    const a = await auth()
    const response = await fetch(a.origin + base + path, {
      method, headers: { cookie: a.cookie, origin: a.origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    let parsed = null
    try { parsed = JSON.parse(text) } catch { parsed = { nonJson: text.slice(0, 200) } }
    return { status: response.status, body: parsed, raw: text }
  }
  return { get: (/** @type {string} */ path) => call('GET', path), post: (/** @type {string} */ path, /** @type {unknown} */ body) => call('POST', path, body ?? {}) }
}

/** 测试 home 里本模块的状态目录。 @param {any} h */
export const stateDir = (h) => join(h.layout.home, 'state', 'forge-subscription')

/** 状态目录里的一份 JSON（没有就是 null）。 @param {any} h @param {string} name */
export function stateJson(h, name) {
  const file = join(stateDir(h), name)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}

/** accounts.json 的切号记录，序号从 from 起（给每行只看自己的那一段）。 @param {any} h @param {number} [from] */
export function switchesSince(h, from = 0) {
  const c = config()
  const label = (/** @type {string} */ id) => Object.entries(c.accounts).find(([, a]) => /** @type {any} */ (a).accountId === id)?.[0] ?? id
  const list = stateJson(h, 'accounts.json')?.switches ?? []
  return list.slice(from).map((/** @type {any} */ s) => ({ by: s.by ?? null, reason: s.reason ?? null, from: s.from ? label(s.from) : null, to: s.to ? label(s.to) : null }))
}

/** 切号记录此刻有几条。 @param {any} h */
export const switchCount = (h) => (stateJson(h, 'accounts.json')?.switches ?? []).length

/** 这一家的冷却（账号换成标签）。 @param {any} h */
export async function cooldownView(h) {
  const c = config()
  const label = (/** @type {string} */ id) => Object.entries(c.accounts).find(([, a]) => /** @type {any} */ (a).accountId === id)?.[0] ?? id
  const list = await h.service('forgeSubscription').cooldowns()
  return (Array.isArray(list) ? list : []).filter((/** @type {any} */ e) => e.provider === PROVIDER).map((/** @type {any} */ e) => ({ account: label(e.accountId), model: e.model ?? null, reason: e.reason ?? null, untilInMs: typeof e.untilMs === 'number' ? e.untilMs - Date.now() : null }))
}

/** 清掉这一家两个号的冷却（每行开头用，免得上一行留下的冷却挡路）。 @param {any} h */
export async function clearCooldowns(h) {
  const c = config()
  const api = h.service('forgeSubscription')
  for (const a of Object.values(c.accounts)) await api.clearCooldown({ provider: PROVIDER, accountId: /** @type {any} */ (a).accountId })
}

/** 盘点里这一家每个号的读数（标签 → 状态、来源、原因、窗口）。 @param {any} h */
export async function readingsView(h) {
  const c = config()
  const inventory = await h.service('forgeSubscription').inventory()
  const claude = (inventory?.providers ?? []).find((/** @type {any} */ x) => x.id === PROVIDER)
  /** @type {Record<string, any>} */
  const out = {}
  for (const [label, a] of Object.entries(c.accounts)) {
    const row = (claude?.accounts ?? []).find((/** @type {any} */ x) => x.accountId === /** @type {any} */ (a).accountId)
    out[label] = row === undefined ? null : {
      quotaErrorCode: row.quotaErrorCode ?? null, quotaSource: row.quotaSource ?? null, quotaError: row.quotaError ?? null, needsLogin: row.needsLogin === true,
      windows: (Array.isArray(row.windows) ? row.windows : []).map((/** @type {any} */ w) => ({ kind: w.kind ?? null, scope: w.scope ?? null, usedPercent: w.usedPercent ?? null, resetsAt: w.resetsAt ?? null, status: w.status ?? null })),
      checkedAt: row.checkedAt ?? row.quotaCheckedAt ?? null,
    }
  }
  return out
}

/** 会话这一轮的结束（turn/end 的 reason）与其中的失败码。 @param {any} end */
export function endView(end) {
  const reason = end?.data?.reason ?? null
  const code = reason?.error?.code ?? reason?.failure?.code ?? reason?.code ?? null
  return { kind: reason?.kind ?? null, code, reason }
}

/** 本 DSH 进程里的 forge-claude 会话行（此刻表），账号换成标签。 @param {any} h */
export async function servingView(h) {
  const c = config()
  const label = (/** @type {string} */ id) => Object.entries(c.accounts).find(([, a]) => /** @type {any} */ (a).accountId === id)?.[0] ?? id
  const r = await panelHttp(h).get('/bridge/sessions')
  return { status: r.status, scope: r.body?.scope ?? null, sessions: (r.body?.sessions ?? []).map((/** @type {any} */ s) => ({ sessionId: s.sessionId, account: label(s.accountId), model: s.model, state: s.state, lastRebuild: s.lastRebuild?.reason ?? null })) }
}
