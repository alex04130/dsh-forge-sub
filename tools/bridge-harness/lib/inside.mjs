// 整机台子在 DSH 进程里的那一半（claude-bridge 方案 4.6、H1a）：各行实验共用。不是实验（没有 meta / run）。
// 实验由接缝小样的探针插件在真 DSH 里跑（run.mjs 起它）；本模块的副本 link 在测试 profile 里、bridge.claude.enabled 开着，真二进制由产品代码自己起。
// 这里只旁观、不顶替 DSH 或产品（主人 2026-12-07：不为 DSH 造替身）：
//   - 假上游（lib/upstream.mjs）：一个进程一份，第一个实验起、DSH 退出时随进程收掉；每个实验换自己的剧本、按记录的序号分自己的那一段。
//   - 起进程的旁观：node:child_process 的 spawn 包一层、syncBuiltinESMExports 让产品与 SDK 的 import 绑定都看到它，原样起进程，
//     只记下 Claude Code 子进程的起时、参数里有没有令牌、环境变量的名字（不记值）、stdin 的控制帧与 user（含 priority）、stdout 的消息种类、退出。
//   - forge-claude 适配器的旁观：登记在 DSH llm 服务里的那个对象的 stream 包一层，记下 DSH 交来的请求（消息、工具、模型）与 signal 何时中止，原样交给产品。
//   - 审批：登记一个经 DSH 真审批服务问人的工具 h1_gate，在 approval/request 瀑布最前面挂一个只答它的答复者（按实验给的计划挂多久、答什么）。
import cp from 'node:child_process'
import { readFileSync, existsSync, statSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createUpstream } from './upstream.mjs'
import { compareTools, dshItems, firstDifference, systemBlocks, wireItems } from './pure.mjs'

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

/** 这个进程的假上游（第一次要时起）。 */
export async function upstream() {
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
/** 一行 JSON 的摘要：stdout 的消息。 @param {any} f */
function stdoutFrame(f) {
  const out = { type: f?.type ?? null, subtype: f?.subtype ?? null }
  if (f?.type === 'stream_event') Object.assign(out, { event: f.event?.type ?? null, ...(f.event?.delta?.stop_reason ? { stopReason: f.event.delta.stop_reason } : {}) })
  if (f?.type === 'control_request') Object.assign(out, { request: f.request?.subtype ?? null, method: f.request?.message?.method ?? null, toolUseId: f.request?.message?.params?._meta?.['claudecode/toolUseId'] ?? null })
  if (f?.type === 'control_response') Object.assign(out, { response: f.response?.subtype ?? null, parked: f.response?.response?.sdk_mcp_manifests_parked ?? null })
  if (f?.type === 'result') Object.assign(out, { isError: f.is_error ?? null, terminalReason: f.terminal_reason ?? null, stopReason: f.stop_reason ?? null })
  if (f?.type === 'system' && f.subtype === 'init') Object.assign(out, { tools: Array.isArray(f.tools) ? f.tools.length : null, model: f.model ?? null, permissionMode: f.permissionMode ?? null })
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
    }
    tap.requests.push(rec)
    const signal = request?.signal
    if (signal instanceof AbortSignal) {
      if (signal.aborted) rec.abortedAt = rec.t
      else signal.addEventListener('abort', () => { rec.abortedAt = Date.now() - c.t0 }, { once: true })
    }
    return original.call(this, request)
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
  const up = await upstream()
  const spawns = spawnTap()
  const requests = adapterTap(h)
  const f = forge(h)
  const account = options.account ?? c.account
  await f.setCurrent(account)
  const mark = { records: up.records.length, spawns: spawns.spawns.length, requests: requests.requests.length, t: Date.now() - c.t0 }
  return {
    c, up, f, account, mark,
    now: () => Date.now() - c.t0,
    /** 这个实验以来的上游记录 / 子进程 / DSH 请求。 */
    records: () => up.records.slice(mark.records),
    spawns: () => spawns.spawns.slice(mark.spawns),
    requests: () => requests.requests.slice(mark.requests),
    /** 这个实验以来的 Messages 主循环请求（带工具的 main）。 */
    mains: () => up.records.slice(mark.records).filter((r) => r.path?.startsWith('/v1/messages') && r.reqClass === 'main' && r.toolCount > 0),
    /** 请求体（运行目录里的那一份）。 @param {any} rec */
    body: (rec) => JSON.parse(readFileSync(join(c.resultsDir, rec.bodyFile), 'utf8')),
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
 * DSH 交给桥的一次请求与它引出的那一次 Messages 请求逐项对：消息（去掉头部 system 后照桥的投法摊开）、system（去掉 system[0] 的归属块）、工具表。
 * @param {Awaited<ReturnType<typeof product>>} prod @param {any} dshReq adapterTap 的一条 @param {any} wireBody 假上游收到的请求体
 */
export function compareStep(prod, dshReq, wireBody) {
  const split = prod.splitRequest({ messages: dshReq.messages, tools: dshReq.tools, model: dshReq.model, effort: undefined, accountId: 'h1' })
  const expected = dshItems(split.body, prod.toNative)
  const wire = wireItems(wireBody, expected.filter((item) => item.k === 'user-text').map((item) => /** @type {{ text: string }} */ (item).text))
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
    clientApp: s.clientApp, oauthEnv: s.oauthEnv, autoBackgroundTasks: s.autoBackgroundTasks, proxySet: s.proxy !== null, cwdInRun: s.cwdInRun,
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
