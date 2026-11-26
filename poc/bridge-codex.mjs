// poc/bridge-codex.mjs：「挂起的工具调用」桥的实测探针——官方 `codex app-server`（codex 0.172.0）。
//
// 只用官方协议（`codex app-server generate-json-schema --experimental` 生成的 schema）：stdio 逐行 JSON，
// 请求 { id, method, params? }，没有 jsonrpc 字段；initialize（capabilities.experimentalApi: true）后发 initialized 通知。
// 登录状态由 codex 自己从 CODEX_HOME 读取；本脚本不读、不传、不打印任何 token，邮箱一律掩码。
//
// 宿主自己的工具走 thread/start 的 dynamicTools（实验字段），调用以服务端请求 item/tool/call 到达，
// 由本脚本按场景延迟作答。内置工具：进程级 -c 关掉 shell/web/apps/plugins 等，沙箱 read-only，
// 审批 untrusted，所有审批类请求一律拒绝；只有本脚本自己的假 MCP 服务器（--mcp-server 模式）的调用会被放行。
//
// 用法：
//   node poc/bridge-codex.mjs --out <目录> --dry            只握手、建线程、注入历史，不发起任何回合（不耗额度）
//   node poc/bridge-codex.mjs --out <目录> [--only s1,s2,…] [--thread <id>] [--keep]
//     s1 并行两个慢工具调用（各挂 25 s）           s2 挂起 100 s + 挂起期间 turn/steer
//     s3 挂起期间 turn/interrupt，之后迟答           s4 换新进程 thread/resume 后续问
//     s5 新线程 + thread/inject_items 播种历史       s6 自定义模型目录（直接函数工具）+ 假 MCP 服务器超时
//     s7 工具以 success:false 作答（code mode）       s8 挂起时 SIGKILL app-server，新进程 resume/read/fork
//     s9 工具以 success:false 作答（直接函数工具）
//   --catalog <文件>  s6/s9 用的自定义模型目录（`codex debug models` 的输出，去掉该模型的 tool_mode/multi_agent_version）
//   --thread <id>  只做收尾时删除这个此前留下的持久线程（配合 --only none）
//   --keep 不删除 s1 建的持久线程（缺省在结束时 thread/delete）
//   node poc/bridge-codex.mjs --mcp-server <日志文件> [挂起毫秒]   （由 codex 以 stdio MCP 服务器方式拉起）
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const SELF = fileURLToPath(import.meta.url)
const argv = process.argv.slice(2)
const opt = (name, fallback) => { const i = argv.indexOf(name); return i === -1 ? fallback : argv[i + 1] }
const has = (name) => argv.includes(name)

const mask = (s) => String(s).replace(/([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '$1***@$2')
const maskDeep = (value) => JSON.parse(JSON.stringify(value ?? null, (_k, v) => (typeof v === 'string' ? mask(v) : v)))
const trim = (s, n = 200) => { const t = typeof s === 'string' ? s : JSON.stringify(s); return t === undefined ? '' : (t.length > n ? t.slice(0, n) + `…(${t.length})` : t) }

// ───────────────────────── 假 MCP 服务器（stdio）：一个先等待再回声的工具 ─────────────────────────
async function mcpServer(logFile, holdMs) {
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js')
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js')
  const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js')
  const note = (line) => { try { appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...line }) + '\n') } catch { /* 日志失败不影响 */ } }
  const server = new Server({ name: 'bridge-probe', version: '0.0.1' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    note({ ev: 'tools/list' })
    return { tools: [{ name: 'mcp_wait', description: 'Waits a while, then echoes the text back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] }
  })
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const text = String(request.params.arguments?.text ?? '')
    note({ ev: 'call', text, holdMs })
    const aborted = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), holdMs)
      extra.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(true) }, { once: true })
    })
    note({ ev: aborted ? 'cancelled-by-client' : 'answered', text })
    return { content: [{ type: 'text', text: 'mcp-echo: ' + text }] }
  })
  await server.connect(new StdioServerTransport())
  note({ ev: 'started', pid: process.pid })
}

// ───────────────────────── app-server 客户端 + 日志 ─────────────────────────
const T0 = Date.now()
const OUT = opt('--out', join(tmpdir(), 'bridge-codex'))
const RUN = join(OUT, 'run-' + new Date().toISOString().replace(/[:.]/g, '-'))
let LOG_FILE = ''
const timeline = []

function log(proc, kind, method, payload, extra = {}) {
  const t = ((Date.now() - T0) / 1000).toFixed(1)
  const entry = { t: Number(t), proc, kind, method, ...extra, payload: maskDeep(payload) }
  if (LOG_FILE !== '') appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n')
  const line = `${t.padStart(7)}s ${proc} ${kind.padEnd(4)} ${method ?? ''} ${brief(method, payload)}`
  timeline.push({ key: deltaKey(method, payload), line })
}

const deltaKey = (method, p) => (typeof method === 'string' && /Delta$|delta$/.test(method) ? method + ':' + (p?.itemId ?? '') : null)

function brief(method, p) {
  if (p === undefined || p === null) return ''
  const item = p.item
  switch (method) {
    case 'item/started': case 'item/completed': {
      const x = item ?? {}
      const base = `${x.type} id=${trim(x.id, 40)}`
      if (x.type === 'dynamicToolCall') return `${base} ${x.namespace ?? ''}.${x.tool} args=${trim(x.arguments, 80)} status=${x.status} success=${x.success} out=${trim(x.contentItems, 120)} ms=${x.durationMs}`
      if (x.type === 'mcpToolCall') return `${base} ${x.server}.${x.tool} status=${x.status} result=${trim(x.result, 120)} error=${trim(x.error, 160)} ms=${x.durationMs}`
      if (x.type === 'agentMessage') return `${base} text=${trim(x.text, 200)}`
      if (x.type === 'userMessage') return `${base} content=${trim(x.content?.map((c) => c.text ?? c.type), 160)}`
      if (x.type === 'reasoning') return `${base} summary=${trim(x.summary, 120)} content=${trim(x.content, 60)}`
      return `${base} ${trim(x, 260)}`
    }
    case 'rawResponseItem/completed': {
      const x = item ?? {}
      return `${x.type} ${x.namespace ? x.namespace + '.' : ''}${x.name ?? x.role ?? ''} call_id=${x.call_id ?? ''} ${trim(x.arguments ?? x.input ?? x.output ?? x.content ?? x.summary, 260)}`
    }
    case 'rawResponse/completed': return `usage=${trim(p.usage, 260)}`
    case 'thread/tokenUsage/updated': return `last=${trim(p.tokenUsage?.last, 220)}`
    case 'turn/started': return `turn=${p.turn?.id} status=${p.turn?.status}`
    case 'turn/completed': return `turn=${p.turn?.id} status=${p.turn?.status} error=${trim(p.turn?.error, 300)}`
    case 'item/tool/call': return `callId=${p.callId} ${p.namespace ?? ''}.${p.tool} args=${trim(p.arguments, 120)} turn=${p.turnId}`
    case 'error': return `willRetry=${p.willRetry} ${trim(p.error, 300)}`
    case 'account/rateLimits/updated': return trim(p, 200)
    default: return trim(p, 260)
  }
}

function printTimeline() {
  const lines = []
  for (let i = 0; i < timeline.length; i++) {
    const { key, line } = timeline[i]
    if (key === null) { lines.push(line); continue }
    let j = i
    while (j + 1 < timeline.length && timeline[j + 1].key === key) j++
    lines.push(j === i ? line : `${line}   [+${j - i} more ${key.split(':')[0]}]`)
    i = j
  }
  return lines.join('\n')
}

class AppServer {
  constructor(label, flags, cwd) {
    this.label = label
    this.notes = []
    this.pending = new Map()
    this.seq = 0
    this.waiters = new Set()
    this.toolCall = null
    this.child = spawn('codex', ['app-server', '--strict-config', ...flags], { cwd, env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'] })
    this.pid = this.child.pid
    const errFile = join(RUN, `${label}.stderr.txt`)
    this.child.stderr.on('data', (d) => appendFileSync(errFile, mask(String(d))))
    this.child.stdin.on('error', () => {})
    createInterface({ input: this.child.stdout }).on('line', (line) => this.#line(line))
    this.exited = new Promise((resolve) => this.child.on('exit', (code, signal) => { log(this.label, 'exit', 'process', { code, signal }); resolve({ code, signal }) }))
  }

  #line(line) {
    let msg
    try { msg = JSON.parse(line) } catch { log(this.label, 'raw', 'non-json', line.slice(0, 200)); return }
    if (msg.id !== undefined && msg.method === undefined) {
      const w = this.pending.get(msg.id)
      log(this.label, 'res', w?.method ?? '?', msg.error ?? summarizeResult(w?.method, msg.result), { id: msg.id, error: msg.error !== undefined })
      if (w === undefined) return
      this.pending.delete(msg.id)
      clearTimeout(w.timer)
      if (msg.error !== undefined) w.reject(Object.assign(new Error(`${w.method}: ${msg.error.message}`), { rpc: msg.error }))
      else w.resolve(msg.result)
    } else if (msg.id !== undefined) {
      log(this.label, 'sreq', msg.method, msg.method === 'account/chatgptAuthTokens/refresh' ? '(not logged)' : msg.params, { id: msg.id })
      this.#serverRequest(msg)
    } else {
      this.notes.push({ at: Date.now(), msg })
      log(this.label, 'ntf', msg.method, msg.params)
      for (const w of this.waiters) w(msg)
    }
  }

  // 服务端请求：宿主工具交给场景处理；其余一律拒绝（不放行任何内置工具）。
  #serverRequest(msg) {
    const p = msg.params ?? {}
    switch (msg.method) {
      case 'item/tool/call':
        if (this.toolCall !== null) return this.toolCall(msg)
        return this.respond(msg.id, { contentItems: [{ type: 'inputText', text: 'no handler' }], success: false })
      case 'item/commandExecution/requestApproval': case 'item/fileChange/requestApproval':
        return this.respond(msg.id, { decision: 'decline' })
      case 'execCommandApproval': case 'applyPatchApproval':
        return this.respond(msg.id, { decision: { denied: { rejection: 'probe declines built-in tools' } } })
      case 'item/tool/requestUserInput':
        return this.respond(msg.id, { answers: {} })
      case 'mcpServer/elicitation/request':
        return this.respond(msg.id, p.serverName === 'probe' ? { action: 'accept', content: {}, _meta: null } : { action: 'decline', content: null, _meta: null })
      default:
        return this.respondError(msg.id, -32601, 'not supported by probe client')
    }
  }

  request(method, params, timeoutMs = 60_000) {
    const id = ++this.seq
    log(this.label, 'req', method, params, { id })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(method + ' timed out')) }, timeoutMs)
      this.pending.set(id, { method, resolve, reject, timer })
      this.child.stdin.write(JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) }) + '\n')
    })
  }

  notify(method, params) {
    log(this.label, 'cntf', method, params)
    this.child.stdin.write(JSON.stringify({ method, ...(params === undefined ? {} : { params }) }) + '\n')
  }

  respond(id, result) { log(this.label, 'sres', 'result', result, { id }); this.child.stdin.write(JSON.stringify({ id, result }) + '\n') }
  respondError(id, code, message) { log(this.label, 'sres', 'error', { code, message }, { id }); this.child.stdin.write(JSON.stringify({ id, error: { code, message } }) + '\n') }

  /** 从 fromIndex 起找第一条满足条件的通知（先查已收到的，再等新的）。 */
  waitFor(pred, timeoutMs, what, fromIndex = 0) {
    for (let i = fromIndex; i < this.notes.length; i++) if (pred(this.notes[i].msg)) return Promise.resolve(this.notes[i].msg)
    return new Promise((resolve, reject) => {
      const w = (msg) => { if (pred(msg)) { this.waiters.delete(w); clearTimeout(timer); resolve(msg) } }
      const timer = setTimeout(() => { this.waiters.delete(w); reject(new Error('timeout waiting for ' + what)) }, timeoutMs)
      this.waiters.add(w)
    })
  }

  async init() {
    const res = await this.request('initialize', {
      clientInfo: { name: 'forge-subscription-bridge-probe', title: 'dsh-forge bridge probe', version: '0.0.1' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    this.notify('initialized')
    return res
  }

  async close() {
    try { this.child.stdin.end() } catch { /* 已关 */ }
    const done = await Promise.race([this.exited, sleep(5000).then(() => null)])
    if (done === null) { try { this.child.kill() } catch { /* 已退出 */ } await this.exited }
  }
}

function summarizeResult(method, r) {
  if (r === undefined || r === null) return r
  if (method === 'model/list') return { models: (r.data ?? []).map((m) => `${m.id}[${(m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort ?? e).join('/')}]${m.isDefault ? '*' : ''}`) }
  if (method === 'thread/start' || method === 'thread/resume' || method === 'thread/fork') {
    const { thread, ...rest } = r
    return { thread: { id: thread?.id, status: thread?.status, ephemeral: thread?.ephemeral, turns: thread?.turns?.length }, ...rest }
  }
  if (method === 'thread/read') return { id: r.thread?.id, turns: (r.thread?.turns ?? []).map((t) => ({ id: t.id, status: t.status, error: t.error, items: (t.items ?? []).map((i) => `${i.type}${i.tool ? ':' + i.tool : ''}${i.status ? '(' + i.status + ')' : ''}${i.text ? '=' + trim(i.text, 60) : ''}`) })) }
  if (method === 'account/rateLimits/read') return { primary: r.rateLimits?.primary, secondary: r.rateLimits?.secondary, reached: r.rateLimits?.rateLimitReachedType ?? null }
  return r
}

// 进程与内存：app-server 及其子进程（/proc 读取，不读任何文件内容之外的东西）
function procTree(pid) {
  const rows = []
  const visit = (p, depth) => {
    let status = ''
    try { status = readFileSync(`/proc/${p}/status`, 'utf8') } catch { return }
    const rss = /VmRSS:\s+(\d+)/.exec(status)?.[1]
    let cmd = ''
    try { cmd = readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0').filter(Boolean).slice(0, 3).join(' ') } catch { /* 进程已退出 */ }
    rows.push(`${'  '.repeat(depth)}${p} rss=${rss ? Math.round(rss / 1024) + 'MB' : '?'} ${trim(cmd, 90)}`)
    let children = ''
    try { children = readFileSync(`/proc/${p}/task/${p}/children`, 'utf8') } catch { /* 无 */ }
    for (const c of children.trim().split(/\s+/).filter(Boolean)) visit(Number(c), depth + 1)
  }
  visit(pid, 0)
  return rows
}

// ───────────────────────── 配置 ─────────────────────────
const MODEL = opt('--model', 'gpt-6-luna')
const EFFORT = opt('--effort', 'low')
// 进程级覆盖：先用 `codex debug prompt-input` 离线渲染核对过（见 bridge-codex.md）。
const BASE_FLAGS = [
  'web_search="disabled"',
  'features.shell_tool=false', 'features.unified_exec=false', 'features.apps=false', 'features.plugins=false',
  'features.multi_agent=false', 'features.multi_agent_v2.enabled=false', 'features.sleep_tool=false', 'features.view_image=false',
  'features.image_generation=false', 'features.computer_use=false', 'features.browser_use=false', 'features.in_app_browser=false',
  'features.goals=false', 'features.tool_suggest=false', 'features.skill_search=false', 'features.hooks=false',
  'features.default_mode_request_user_input=false',
  'include_permissions_instructions=false', 'include_environment_context=false',
  'include_collaboration_mode_instructions=false', 'include_apps_instructions=false', 'project_doc_max_bytes=0',
  'features.code_mode.excluded_tool_namespaces=["functions","clock","collaboration"]',
].flatMap((kv) => ['-c', kv])

const BASE_INSTRUCTIONS = 'You are a terse test assistant inside a protocol probe. When asked to use the dsh tools, call them exactly as asked. Answer in one short line.'
const DYNAMIC_TOOLS = [{
  type: 'namespace', name: 'dsh', description: 'Tools provided by the host program.',
  tools: [
    { type: 'function', name: 'slow_echo', description: 'Echo the given text back. It may take a while to answer.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } },
    { type: 'function', name: 'clock_now', description: 'Return the current time as an ISO string.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  ],
}]

// s6 的进程：可选自定义模型目录（--catalog <文件>）+ 本脚本自己的 stdio MCP 服务器（工具挂起 75 s）
const flagsC = (mcpLog) => {
  const catalog = opt('--catalog', null)
  return [...BASE_FLAGS, ...(catalog ? ['-c', `model_catalog_json="${catalog}"`] : []),
    '-c', 'mcp_servers.probe.command="node"', '-c', `mcp_servers.probe.args=["${SELF}","--mcp-server","${mcpLog}","75000"]`,
    // 只放行本脚本自己的假工具；tool_timeout_sec 故意不设，看缺省超时
    '-c', 'mcp_servers.probe.default_tools_approval_mode="approve"']
}

const threadParams = (cwd, extra = {}) => ({
  model: MODEL, cwd, sandbox: 'read-only', approvalPolicy: 'untrusted',
  baseInstructions: BASE_INSTRUCTIONS, dynamicTools: DYNAMIC_TOOLS, experimentalRawEvents: true, ...extra,
})

const textInput = (text) => [{ type: 'text', text, text_elements: [] }]
const tolerant = async (fn) => { try { return await fn() } catch (e) { return { error: e.message } } }

function answerFor(params) {
  if (params.tool === 'clock_now') return { contentItems: [{ type: 'inputText', text: new Date().toISOString() }], success: true }
  return { contentItems: [{ type: 'inputText', text: 'echo: ' + String(params.arguments?.text ?? '') }], success: true }
}

async function runTurn(srv, threadId, text, { timeoutMs = 420_000, extra = {} } = {}) {
  const from = srv.notes.length
  const res = await srv.request('turn/start', { threadId, input: textInput(text), model: MODEL, effort: EFFORT, summary: 'concise', ...extra })
  const turnId = res.turn.id
  const done = await srv.waitFor((m) => m.method === 'turn/completed' && m.params?.turn?.id === turnId, timeoutMs, 'turn/completed ' + turnId, from)
  const samplings = srv.notes.slice(from).filter((n) => n.msg.method === 'rawResponse/completed' && n.msg.params?.turnId === turnId).length
  return { turnId, turn: done.params.turn, samplings }
}

// ───────────────────────── 场景 ─────────────────────────
async function main() {
  mkdirSync(RUN, { recursive: true })
  LOG_FILE = join(RUN, 'events.jsonl')
  const cwdA = join(RUN, 'cwd'); mkdirSync(cwdA)
  const only = new Set((opt('--only', 's1,s2,s3,s4,s5,s6,s7,s8,s9')).split(','))
  const report = { run: RUN, model: MODEL, effort: EFFORT, turnsStarted: 0, scenarios: {} }
  const note = (k, v) => { report.scenarios[k] = maskDeep(v) }
  let threadId = opt('--thread', null)
  let A = null; let B = null

  try {
    A = new AppServer('A', has('--dry') && has('--with-mcp') ? flagsC(join(RUN, 'mcp.log')) : BASE_FLAGS, cwdA)
    report.initialize = summarizeResult('initialize', await A.init())
    report.models = summarizeResult('model/list', await A.request('model/list', { includeHidden: false }))
    report.rateLimitsBefore = summarizeResult('account/rateLimits/read', await A.request('account/rateLimits/read'))

    if (has('--dry')) {
      const t = await A.request('thread/start', threadParams(cwdA, { ephemeral: true }))
      report.dryThreadStart = summarizeResult('thread/start', t)
      await A.request('thread/inject_items', { threadId: t.thread.id, items: seedItems() })
      report.dryRead = await tolerant(() => A.request('thread/read', { threadId: t.thread.id }))
      report.dryItems = await tolerant(() => A.request('thread/items/list', { threadId: t.thread.id }))
      report.loaded = await A.request('thread/loaded/list', {})
      report.procs = procTree(A.pid)
      return
    }

    if (only.has('s1') || (threadId === null && ['s2', 's3', 's4'].some((s) => only.has(s)))) {
      const t = await A.request('thread/start', threadParams(cwdA, { ephemeral: false }))
      threadId = t.thread.id
      report.threadA = summarizeResult('thread/start', t)
    }

    if (only.has('s1')) {
      const calls = []
      A.toolCall = (msg) => { calls.push({ at: Date.now() - T0, callId: msg.params.callId, tool: msg.params.tool, args: msg.params.arguments }); setTimeout(() => A.respond(msg.id, answerFor(msg.params)), 25_000) }
      const r = await runTurn(A, threadId, "Call dsh slow_echo twice at the same time (in parallel): once with text 'a' and once with text 'b'. Then reply with both results.")
      report.turnsStarted++
      note('s1', { ...r, turn: { status: r.turn.status, error: r.turn.error }, calls, procs: procTree(A.pid) })
    }

    if (only.has('s2')) {
      const calls = []
      let steered = null
      A.toolCall = (msg) => {
        const first = calls.length === 0
        calls.push({ at: Date.now() - T0, callId: msg.params.callId, tool: msg.params.tool, args: msg.params.arguments })
        if (!first) return setTimeout(() => A.respond(msg.id, answerFor(msg.params)), 1000)
        setTimeout(async () => {
          try { steered = await A.request('turn/steer', { threadId, expectedTurnId: msg.params.turnId, input: textInput('Also end your reply with the word PINEAPPLE.') }) } catch (e) { steered = { error: e.message, rpc: e.rpc } }
        }, 5000)
        setTimeout(() => A.respond(msg.id, answerFor(msg.params)), 70_000)
      }
      const r = await runTurn(A, threadId, "Call dsh slow_echo with text 'c', then reply with its result.")
      report.turnsStarted++
      note('s2', { ...r, turn: { status: r.turn.status, error: r.turn.error }, calls, steered, procs: procTree(A.pid) })
    }

    if (only.has('s3')) {
      const calls = []
      let interrupted = null
      let lateAnswerAt = null
      A.toolCall = (msg) => {
        calls.push({ at: Date.now() - T0, callId: msg.params.callId, tool: msg.params.tool, args: msg.params.arguments })
        setTimeout(async () => { try { interrupted = await A.request('turn/interrupt', { threadId, turnId: msg.params.turnId }) } catch (e) { interrupted = { error: e.message, rpc: e.rpc } } }, 10_000)
        setTimeout(() => { lateAnswerAt = Date.now() - T0; A.respond(msg.id, answerFor(msg.params)) }, 25_000)
      }
      const r = await runTurn(A, threadId, "Call dsh slow_echo with text 'd', then reply with its result.")
      report.turnsStarted++
      await sleep(22_000) // 等迟到的回答发出，看服务端怎么处理
      const read = summarizeResult('thread/read', await A.request('thread/read', { threadId, includeTurns: true }))
      note('s3', { ...r, turn: { status: r.turn.status, error: r.turn.error }, calls, interrupted, lateAnswerAt, read })
    }

    // s4：关掉 A，换一个新进程按 threadId 恢复
    if (only.has('s4') || only.has('s5')) {
      report.procsBeforeCloseA = procTree(A.pid)
      await A.close(); A = null
      B = new AppServer('B', BASE_FLAGS, cwdA)
      await B.init()
    }

    if (only.has('s4')) {
      const resumed = await B.request('thread/resume', { threadId, model: MODEL, cwd: cwdA, sandbox: 'read-only', approvalPolicy: 'untrusted', excludeTurns: true })
      const calls = []
      B.toolCall = (msg) => { calls.push({ at: Date.now() - T0, tool: msg.params.tool, args: msg.params.arguments }); B.respond(msg.id, answerFor(msg.params)) }
      const r = await runTurn(B, threadId, 'Call dsh clock_now. Then, in one line, list every text you passed to slow_echo earlier in this conversation.')
      report.turnsStarted++
      note('s4', { resumed: summarizeResult('thread/resume', resumed), ...r, turn: { status: r.turn.status, error: r.turn.error }, calls })
    }

    if (only.has('s5')) {
      const cwdS = join(RUN, 'cwd-seed'); mkdirSync(cwdS)
      const t = await B.request('thread/start', threadParams(cwdS, { ephemeral: true }))
      const seedThread = t.thread.id
      const injected = await B.request('thread/inject_items', { threadId: seedThread, items: seedItems() })
      const before = await tolerant(() => B.request('thread/items/list', { threadId: seedThread }))
      const calls = []
      B.toolCall = (msg) => { calls.push({ tool: msg.params.tool, args: msg.params.arguments }); B.respond(msg.id, answerFor(msg.params)) }
      const r = await runTurn(B, seedThread, 'Without calling any tool: what is my code word, and what did slow_echo return earlier? One line.')
      report.turnsStarted++
      const loaded = await B.request('thread/loaded/list', {})
      note('s5', { seedThread, injected, before, ...r, turn: { status: r.turn.status, error: r.turn.error }, calls, loaded, procs: procTree(B.pid) })
    }

    if (only.has('s6')) {
      // 自定义模型目录：同一份 `codex debug models` 输出，仅把该模型的 tool_mode / multi_agent_version 置空 → 直接函数工具
      const catalog = opt('--catalog', null)
      const mcpLog = join(RUN, 'mcp.log')
      if (B !== null) { await B.close(); B = null }
      const cwdC = join(RUN, 'cwd-c'); mkdirSync(cwdC)
      const C = new AppServer('C', flagsC(mcpLog), cwdC)
      try {
        await C.init()
        const t = await C.request('thread/start', threadParams(cwdC, { ephemeral: true }))
        const calls = []
        C.toolCall = (msg) => { calls.push({ at: Date.now() - T0, tool: msg.params.tool, args: msg.params.arguments }); setTimeout(() => C.respond(msg.id, answerFor(msg.params)), 130_000) }
        const r = await runTurn(C, t.thread.id, "Call these two tools at the same time (in parallel): dsh slow_echo with text 'x', and the probe MCP tool mcp_wait with text 'y'. Then reply with both results.")
        report.turnsStarted++
        let mcpEvents = []
        try { mcpEvents = readFileSync(mcpLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) } catch { /* 没起来 */ }
        note('s6', { catalog: catalog !== null, ...r, turn: { status: r.turn.status, error: r.turn.error }, calls, mcpEvents, procs: procTree(C.pid) })
        report.rateLimitsAfter = summarizeResult('account/rateLimits/read', await C.request('account/rateLimits/read'))
      } finally { await C.close() }
    }
    if (only.has('s7') || only.has('s8')) {
      if (A !== null) { await A.close(); A = null }
      if (B !== null) { await B.close(); B = null }
      const D = new AppServer('D', BASE_FLAGS, cwdA)
      await D.init()
      const t = await D.request('thread/start', threadParams(cwdA, { ephemeral: false }))
      const tid = t.thread.id
      // s7：宿主工具以 success:false 作答，看模型（code mode 下的 JS）看到什么
      D.toolCall = (msg) => setTimeout(() => D.respond(msg.id, { contentItems: [{ type: 'inputText', text: 'boom: disk full' }], success: false }), 1000)
      const r7 = await runTurn(D, tid, "Call dsh slow_echo with text 'e', then reply with exactly what it returned or the error it raised.")
      report.turnsStarted++
      note('s7', { ...r7, turn: { status: r7.turn.status, error: r7.turn.error } })
      // s8：工具调用挂起期间 SIGKILL app-server，再用新进程恢复并读回线程
      let killedAt = null
      if (only.has('s8')) {
        D.toolCall = (msg) => { killedAt = Date.now() - T0; D.child.kill('SIGKILL') }
        const started = await D.request('turn/start', { threadId: tid, input: textInput("Call dsh slow_echo with text 'f', then reply with its result."), model: MODEL, effort: EFFORT })
        report.turnsStarted++
        // 模型若没调工具，2 分钟后照样杀掉，避免挂住
        const exit = await Promise.race([D.exited, sleep(120_000, undefined, { ref: false }).then(() => { D.child.kill('SIGKILL'); return D.exited })])
        const E = new AppServer('E', BASE_FLAGS, cwdA)
        try {
          await E.init()
          const resumed = summarizeResult('thread/resume', await E.request('thread/resume', { threadId: tid, model: MODEL, cwd: cwdA, sandbox: 'read-only', approvalPolicy: 'untrusted', excludeTurns: true }))
          const read = summarizeResult('thread/read', await E.request('thread/read', { threadId: tid, includeTurns: true }))
          const fork = await tolerant(async () => summarizeResult('thread/fork', await E.request('thread/fork', { threadId: tid, lastTurnId: r7.turnId, ephemeral: true })))
          note('s8', { killedTurn: started.turn.id, killedAt, exit, resumed, read, fork })
          report.deletedS7 = await tolerant(() => E.request('thread/delete', { threadId: tid }))
        } finally { await E.close() }
      } else {
        report.deletedS7 = await tolerant(() => D.request('thread/delete', { threadId: tid }))
        await D.close()
      }
    }

    if (only.has('s9')) {
      // s9：直接函数工具（自定义目录）下 success:false 的模型可见形式
      const cwdF = join(RUN, 'cwd-f'); mkdirSync(cwdF)
      const catalog = opt('--catalog', null)
      const F = new AppServer('F', [...BASE_FLAGS, ...(catalog ? ['-c', `model_catalog_json="${catalog}"`] : [])], cwdF)
      try {
        await F.init()
        const t = await F.request('thread/start', threadParams(cwdF, { ephemeral: true }))
        F.toolCall = (msg) => setTimeout(() => F.respond(msg.id, { contentItems: [{ type: 'inputText', text: 'boom: disk full' }], success: false }), 1000)
        const r9 = await runTurn(F, t.thread.id, "Call dsh slow_echo with text 'g', then reply with exactly what it returned or the error it raised.")
        report.turnsStarted++
        note('s9', { ...r9, turn: { status: r9.turn.status, error: r9.turn.error } })
        report.rateLimitsAfter = summarizeResult('account/rateLimits/read', await F.request('account/rateLimits/read'))
      } finally { await F.close() }
    }
  } catch (error) {
    report.error = { message: mask(error.message), rpc: maskDeep(error.rpc) }
  } finally {
    let live = A ?? B
    // 进程都已关掉时另起一个（不发回合）做收尾：读额度、删 s1 的持久线程
    const persisted = threadId !== null && !has('--keep') && !has('--dry') && (only.has('s1') || opt('--thread', null) !== null)
    if (live === null && persisted) { try { live = new AppServer('Z', BASE_FLAGS, cwdA); await live.init() } catch { live = null } }
    if (live !== null) {
      try { if (report.rateLimitsAfter === undefined) report.rateLimitsAfter = summarizeResult('account/rateLimits/read', await live.request('account/rateLimits/read')) } catch { /* 忽略 */ }
      if (persisted) { try { report.deleted = await live.request('thread/delete', { threadId }) } catch (e) { report.deleted = { error: e.message } } }
      await live.close()
    }
    writeFileSync(join(RUN, 'report.json'), JSON.stringify(maskDeep(report), null, 2))
    writeFileSync(join(RUN, 'timeline.txt'), printTimeline())
    console.log(JSON.stringify(maskDeep(report), null, 2))
    console.log('\nRUN DIR:', RUN)
  }
}

// 播种用的历史：Responses API 原始条目（thread/inject_items 的 items 字段）
function seedItems() {
  return [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Remember this: my code word is ZEBRA-42.' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Noted, your code word is ZEBRA-42.' }] },
    { type: 'function_call', name: 'slow_echo', namespace: 'dsh', arguments: '{"text":"kiwi"}', call_id: 'call_seed_1' },
    { type: 'function_call_output', call_id: 'call_seed_1', output: 'echo: kiwi' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'slow_echo returned: echo: kiwi' }] },
  ]
}

// 入口放在最后：上面的 const 都已初始化。
if (argv[0] === '--mcp-server') await mcpServer(argv[1], Number(argv[2] ?? 75000))
else await main()
