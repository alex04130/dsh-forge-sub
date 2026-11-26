// poc/bridge-codex-v2.mjs: second probe of the "suspended tool call" bridge on the official `codex app-server` (0.172.0),
// DIRECT function mode only (local model catalog with tool_mode:null, see bridge-codex.md). Settles, for model-bridge.md:
//   A  the end-of-sampling signal before any tool is answered (one call, two calls, text + call, raw events off)
//   B  what usage is available before the answer
//   C  C-resume on a persistent thread: inject a transcript ending in a function call, continue without user input,
//      restart the process, thread/resume, dynamicTools still callable
//   D  RSS per loaded idle thread, which call unloads a thread, idle app-server cost      (zero model turns)
//   E  interrupt with a pending call, stale answers, what the next turn sees, thread/revert
//
// Protocol: stdio, one JSON object per line, {id, method, params}; initialize with capabilities.experimentalApi:true.
// The logged-in account is used by codex itself from CODEX_HOME; this script never reads, sends or prints a token.
// Every built-in approval is declined, requestUserInput gets empty answers, other server requests get an error.
// Each process runs in a new empty cwd under the run directory with sandbox read-only and approvalPolicy untrusted.
//
// Usage (--only takes a comma list; every scenario except d and d2 starts model turns):
//   d   zero-turn: idle cost, RSS with 1/5/20 idle threads, which call unloads, three load/unload waves
//   d2  zero-turn: the same RSS ladder with the reviewer's minimal flags and with code mode, for attribution
//   a1 one call · a3 text then call · a4 one call with raw events off · a2b/a2/a2c two-call prompts
//       (a2/a2c use --catalog-parallel, a copy with supports_parallel_tool_calls:true for gpt-6-luna)
//   c   persistent thread: inject a dangling call, toolOutput turn, inject a full step, empty-input turn,
//       new process + thread/resume + recall + dynamic tool;  e (with c): interrupt, stale answers, revert, unload
//   er  interrupt and stale answers on a thread with raw events, then unload + resume in the same process
//   rv  raw events after interrupt/revert/resume, checked by the raw echo of thread/inject_items
//   --catalog <file> / --catalog-parallel <file>  direct-mode catalogs (default: bridge-probe-v2/codex/cfg/)
//   --dry  with c: thread/start + inject only, then delete (note: the first dry run also sent an empty-input turn)
// Logs: <scratchpad>/bridge-probe-v2/codex/run-*/ (events.jsonl, timeline.txt, report.json).
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'

const argv = process.argv.slice(2)
const opt = (name, fallback) => { const i = argv.indexOf(name); return i === -1 ? fallback : argv[i + 1] }
const has = (name) => argv.includes(name)

const SCRATCH = '/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad'
const BASE = join(SCRATCH, 'bridge-probe-v2', 'codex')
const CATALOG = opt('--catalog', join(BASE, 'cfg', 'catalog-direct.json'))
const CATALOG_PAR = opt('--catalog-parallel', join(BASE, 'cfg', 'catalog-direct-parallel.json'))
const RUN = join(BASE, 'run-' + new Date().toISOString().replace(/[:.]/g, '-'))
const MODEL = 'gpt-6-luna'
const EFFORT = 'low'

const mask = (s) => String(s).replace(/([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '***@$2')
const maskDeep = (value) => JSON.parse(JSON.stringify(value ?? null, (_k, v) => (typeof v === 'string' ? mask(v) : v)))
const trim = (s, n = 200) => { const t = typeof s === 'string' ? s : JSON.stringify(s); return t === undefined ? '' : (t.length > n ? t.slice(0, n) + `…(${t.length})` : t) }

const T0 = performance.now()
const now = () => performance.now() - T0
let LOG_FILE = ''
const TIMELINE = []

function brief(method, p) {
  if (p === undefined || p === null) return ''
  const x = p.item ?? {}
  switch (method) {
    case 'item/started': case 'item/completed':
      if (x.type === 'dynamicToolCall') return `dynamicToolCall id=${x.id} ${x.namespace ?? ''}.${x.tool} args=${trim(x.arguments, 60)} status=${x.status} out=${trim(x.contentItems, 80)}`
      if (x.type === 'agentMessage') return `agentMessage id=${trim(x.id, 24)} phase=${x.phase ?? ''} text=${trim(x.text, 100)}`
      if (x.type === 'userMessage') return `userMessage content=${trim(x.content?.map((c) => c.text ?? c.type), 100)}`
      return `${x.type} ${trim(x, 160)}`
    case 'rawResponseItem/completed':
      if (x.type === 'function_call') return `function_call ${x.namespace ? x.namespace + '.' : ''}${x.name} call_id=${x.call_id} args=${trim(x.arguments, 60)}`
      if (x.type === 'function_call_output') return `function_call_output call_id=${x.call_id} output=${trim(x.output, 120)}`
      if (x.type === 'message') return `message ${x.role}${x.phase ? ' phase=' + x.phase : ''} ${trim(x.content?.map((c) => c.text ?? c.type).join(' | '), 140)}`
      return `${x.type} ${trim(x, 120)}`
    case 'rawResponse/completed': return `responseId=${trim(p.responseId, 24)} usage=${trim(p.usage, 200)}`
    case 'thread/tokenUsage/updated': return `last=${trim(p.tokenUsage?.last, 160)}`
    case 'turn/started': return `turn=${p.turn?.id}`
    case 'turn/completed': return `turn=${p.turn?.id} status=${p.turn?.status} error=${trim(p.turn?.error, 200)}`
    case 'item/tool/call': return `callId=${p.callId} ${p.namespace ?? ''}.${p.tool} args=${trim(p.arguments, 60)} turn=${p.turnId}`
    case 'item/agentMessage/delta': return JSON.stringify(p.delta)
    case 'account/rateLimits/updated': return `primary=${p.rateLimits?.primary?.usedPercent} secondary=${p.rateLimits?.secondary?.usedPercent}`
    default: return trim(p, 220)
  }
}

class AppServer {
  constructor(label, flags, cwd) {
    this.label = label
    this.all = []          // every message in order: {at, kind, method, id, payload}
    this.pending = new Map()
    this.waiters = new Set()
    this.seq = 0
    this.toolCall = null
    this.child = spawn('codex', ['app-server', '--strict-config', ...flags], { cwd, env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'] })
    this.pid = this.child.pid
    this.child.stderr.on('data', (d) => appendFileSync(join(RUN, `${label}.stderr.txt`), mask(String(d))))
    this.child.stdin.on('error', () => { /* process gone; exit is logged */ })
    createInterface({ input: this.child.stdout }).on('line', (line) => this.#line(line))
    this.exited = new Promise((resolve) => this.child.on('exit', (code, signal) => { this.#log('exit', 'process', undefined, { code, signal }); resolve({ code, signal }) }))
  }

  #log(kind, method, id, payload) {
    const entry = { at: now(), proc: this.label, kind, method, ...(id === undefined ? {} : { id }), payload: maskDeep(payload) }
    this.all.push(entry)
    if (LOG_FILE !== '') appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n')
    TIMELINE.push(`${(entry.at / 1000).toFixed(3).padStart(9)}s ${this.label} ${kind.padEnd(4)} ${method ?? ''}${id === undefined ? '' : ' #' + id} ${brief(method, entry.payload)}`)
    for (const w of this.waiters) w(entry)
  }

  #line(line) {
    let msg
    try { msg = JSON.parse(line) } catch { this.#log('raw', 'non-json', undefined, line.slice(0, 200)); return }
    if (msg.id !== undefined && msg.method === undefined) {
      const w = this.pending.get(msg.id)
      this.#log('res', w?.method ?? '?', msg.id, msg.error ?? msg.result)
      if (w === undefined) return
      this.pending.delete(msg.id)
      clearTimeout(w.timer)
      if (msg.error !== undefined) w.reject(Object.assign(new Error(`${w.method}: ${msg.error.message}`), { rpc: msg.error }))
      else w.resolve(msg.result)
    } else if (msg.id !== undefined) {
      this.#log('sreq', msg.method, msg.id, msg.method === 'account/chatgptAuthTokens/refresh' ? '(not logged)' : msg.params)
      this.#serverRequest(msg)
    } else {
      this.#log('ntf', msg.method, undefined, msg.params)
    }
  }

  #serverRequest(msg) {
    switch (msg.method) {
      case 'item/tool/call':
        if (this.toolCall !== null) return this.toolCall(msg)
        return this.respond(msg.id, text('no handler', false))
      case 'item/commandExecution/requestApproval': case 'item/fileChange/requestApproval':
        return this.respond(msg.id, { decision: 'decline' })
      case 'execCommandApproval': case 'applyPatchApproval':
        return this.respond(msg.id, { decision: { denied: { rejection: 'probe declines built-in tools' } } })
      case 'item/tool/requestUserInput':
        return this.respond(msg.id, { answers: {} })
      case 'mcpServer/elicitation/request':
        return this.respond(msg.id, { action: 'decline', content: null, _meta: null })
      default:
        return this.respondError(msg.id, -32601, 'not supported by probe client')
    }
  }

  request(method, params, timeoutMs = 60_000) {
    const id = ++this.seq
    this.#log('req', method, id, params)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(method + ' timed out')) }, timeoutMs)
      this.pending.set(id, { method, resolve, reject, timer })
      this.child.stdin.write(JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) }) + '\n')
    })
  }

  notify(method, params) { this.#log('cntf', method, undefined, params); this.child.stdin.write(JSON.stringify({ method, ...(params === undefined ? {} : { params }) }) + '\n') }
  respond(id, result) { this.#log('sres', 'result', id, result); this.child.stdin.write(JSON.stringify({ id, result }) + '\n') }
  respondError(id, code, message) { this.#log('sres', 'error', id, { code, message }); this.child.stdin.write(JSON.stringify({ id, error: { code, message } }) + '\n') }
  note(what, payload) { this.#log('note', what, undefined, payload) }

  /** First entry from index `from` on that matches; waits for new ones until timeoutMs. */
  waitFor(pred, timeoutMs, what, from = 0) {
    for (let i = from; i < this.all.length; i++) if (pred(this.all[i])) return Promise.resolve(this.all[i])
    return new Promise((resolve, reject) => {
      const w = (e) => { if (pred(e)) { this.waiters.delete(w); clearTimeout(timer); resolve(e) } }
      const timer = setTimeout(() => { this.waiters.delete(w); reject(new Error('timeout waiting for ' + what)) }, timeoutMs)
      this.waiters.add(w)
    })
  }

  async init() {
    const res = await this.request('initialize', { clientInfo: { name: 'forge-subscription-bridge-probe', title: 'dsh-forge bridge probe v2', version: '0.0.2' }, capabilities: { experimentalApi: true, requestAttestation: false } })
    this.notify('initialized')
    return res
  }

  async close() {
    try { this.child.stdin.end() } catch { /* already closed */ }
    const done = await Promise.race([this.exited, sleep(5000).then(() => null)])
    if (done === null) { try { this.child.kill() } catch { /* already gone */ } await this.exited }
  }
}

const text = (t, success = true) => ({ contentItems: [{ type: 'inputText', text: t }], success })
const textInput = (t) => [{ type: 'text', text: t, text_elements: [] }]
const tolerant = async (fn) => { try { return await fn() } catch (e) { return { error: mask(e.message), rpc: maskDeep(e.rpc) } } }

// ───────── /proc readings (status and stat of the app-server pid only) ─────────
function procInfo(pid) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8')
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')
    let children = ''
    try { children = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim() } catch { /* none */ }
    const kb = (k) => Number(new RegExp(k + ':\\s+(\\d+)').exec(status)?.[1] ?? NaN)
    return { rssMB: +(kb('VmRSS') / 1024).toFixed(1), anonMB: +(kb('RssAnon') / 1024).toFixed(1), osThreads: kb('Threads'), cpuTicks: Number(stat[11]) + Number(stat[12]), children }
  } catch { return null }
}

// ───────── configuration ─────────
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
]
const flagsFor = ({ catalog = CATALOG, extra = [] } = {}) => [...BASE_FLAGS, `model_catalog_json="${catalog}"`, ...extra].flatMap((kv) => ['-c', kv])

const BASE_INSTRUCTIONS = 'You are a terse test assistant inside a protocol probe. When asked to use the dsh tools, call them exactly as asked. Answer in one short line.'
const DYNAMIC_TOOLS = [{
  type: 'namespace', name: 'dsh', description: 'Tools provided by the host program.',
  tools: [
    { type: 'function', name: 'slow_echo', description: 'Echo the given text back. It may take a while to answer.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } },
    { type: 'function', name: 'clock_now', description: 'Return the current time as an ISO string.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  ],
}]
const threadParams = (cwd, extra = {}) => ({ model: MODEL, cwd, sandbox: 'read-only', approvalPolicy: 'untrusted', baseInstructions: BASE_INSTRUCTIONS, dynamicTools: DYNAMIC_TOOLS, experimentalRawEvents: true, ...extra })
const resumeParams = (threadId, cwd) => ({ threadId, model: MODEL, cwd, sandbox: 'read-only', approvalPolicy: 'untrusted', excludeTurns: true })
const echoOf = (params) => params.tool === 'clock_now' ? new Date().toISOString() : 'echo: ' + String(params.arguments?.text ?? '')

const report = { run: RUN, model: MODEL, effort: EFFORT, turnStarts: 0, samplings: 0, scenarios: {} }
const keep = (k, v) => { report.scenarios[k] = maskDeep(v) }

// Compact ordered trace of entries [from, to) relative to the first one; consecutive text deltas are merged.
function trace(srv, from, to = srv.all.length) {
  const rows = []
  const base = srv.all[from]?.at ?? 0
  for (let i = from; i < to; i++) {
    const e = srv.all[i]
    if (e.method === 'item/agentMessage/delta') {
      let j = i; let joined = ''
      while (j < to && srv.all[j].method === 'item/agentMessage/delta') { joined += srv.all[j].payload?.delta ?? ''; j++ }
      rows.push(`+${(e.at - base).toFixed(1)}ms ntf item/agentMessage/delta x${j - i} ${JSON.stringify(trim(joined, 80))}`)
      i = j - 1
      continue
    }
    if (e.method === 'account/rateLimits/updated' || e.method === 'thread/settings/updated') { rows.push(`+${(e.at - base).toFixed(1)}ms ${e.kind} ${e.method}`); continue }
    rows.push(`+${(e.at - base).toFixed(1)}ms ${e.kind} ${e.method ?? ''}${e.id === undefined ? '' : ' #' + e.id} ${brief(e.method, e.payload)}`)
  }
  return rows
}

/** turn/start, wait for turn/completed (or an error response), return the trace. */
async function runTurn(srv, params, { timeoutMs = 300_000, settleMs = 0 } = {}) {
  const from = srv.all.length
  let res
  try { res = await srv.request('turn/start', { model: MODEL, effort: EFFORT, summary: 'concise', ...params }) } catch (e) { return { error: mask(e.message), rpc: maskDeep(e.rpc), trace: trace(srv, from) } }
  report.turnStarts++
  const turnId = res.turn.id
  const done = await srv.waitFor((e) => e.kind === 'ntf' && e.method === 'turn/completed' && e.payload?.turn?.id === turnId, timeoutMs, 'turn/completed ' + turnId, from)
  if (settleMs > 0) await sleep(settleMs)
  const samplings = srv.all.slice(from).filter((e) => e.method === 'rawResponse/completed' && e.payload?.turnId === turnId).length
  report.samplings += samplings
  const finalText = srv.all.slice(from).filter((e) => e.method === 'item/completed' && e.payload?.item?.type === 'agentMessage').map((e) => e.payload.item.text)
  return { turnId, status: done.payload.turn.status, error: done.payload.turn.error, samplings, finalText, trace: trace(srv, from) }
}

/** Answer every dynamic call holdMs after it arrives (each call independently). */
const holdEach = (srv, holdMs, log) => (msg) => {
  log.push({ at: +now().toFixed(1), id: msg.id, callId: msg.params.callId, tool: msg.params.tool, args: msg.params.arguments })
  setTimeout(() => srv.respond(msg.id, text(echoOf(msg.params))), holdMs)
}

// ───────── A + B: end-of-sampling signal in direct mode ─────────
async function scenarioA(only) {
  const HOLD = 6000
  if (['a1', 'a3', 'a2b'].some((k) => only.has(k))) {
    const cwd = join(RUN, 'cwd-a'); mkdirSync(cwd)
    const PA = new AppServer('PA', flagsFor(), cwd)
    try {
      await PA.init()
      const t = await PA.request('thread/start', threadParams(cwd, { ephemeral: true }))
      const tid = t.thread.id
      if (only.has('a1')) {
        const calls = []; PA.toolCall = holdEach(PA, HOLD, calls)
        keep('a1_one_call', { ...(await runTurn(PA, { threadId: tid, input: textInput("Call dsh.slow_echo with text 'a1', then reply with exactly what it returned.") })), calls })
      }
      if (only.has('a3')) {
        const calls = []; PA.toolCall = holdEach(PA, HOLD, calls)
        keep('a3_text_then_call', { ...(await runTurn(PA, { threadId: tid, input: textInput("In the same response: first write the sentence 'Checking now.' to me as a visible message, then call dsh.slow_echo with text 'a3'. After it returns, reply with exactly what it returned.") })), calls })
      }
      if (only.has('a2b')) {
        const calls = []; PA.toolCall = holdEach(PA, HOLD, calls)
        keep('a2b_parallel_prompt_default_catalog', { ...(await runTurn(PA, { threadId: tid, input: textInput(PARALLEL_PROMPT('b1', 'b2')) })), calls })
      }
      keep('procA', procInfo(PA.pid))
    } finally { await PA.close() }
  }
  if (only.has('a4')) {
    const cwd = join(RUN, 'cwd-b'); mkdirSync(cwd)
    const PB = new AppServer('PB', flagsFor(), cwd)
    try {
      await PB.init()
      const t = await PB.request('thread/start', threadParams(cwd, { ephemeral: true, experimentalRawEvents: false }))
      const calls = []; PB.toolCall = holdEach(PB, HOLD, calls)
      keep('a4_one_call_raw_events_off', { ...(await runTurn(PB, { threadId: t.thread.id, input: textInput("Call dsh.slow_echo with text 'a4', then reply with exactly what it returned.") })), calls })
      // rawResponse/completed is not counted when raw events are off; count tokenUsage instead
      report.samplings += PB.all.filter((e) => e.method === 'thread/tokenUsage/updated').length
    } finally { await PB.close() }
  }
  if (only.has('a2') || only.has('a2c')) {
    const cwd = join(RUN, 'cwd-p'); mkdirSync(cwd)
    const PC = new AppServer('PC', flagsFor({ catalog: CATALOG_PAR }), cwd)
    try {
      await PC.init()
      const t = await PC.request('thread/start', threadParams(cwd, { ephemeral: true }))
      if (only.has('a2')) {
        const calls = []; PC.toolCall = holdEach(PC, HOLD, calls)
        keep('a2_parallel_catalog_flag', { ...(await runTurn(PC, { threadId: t.thread.id, input: textInput(PARALLEL_PROMPT('p1', 'p2')) })), calls })
      }
      if (only.has('a2c')) {
        // two different, independent tools: the case models most often batch
        const calls = []; PC.toolCall = holdEach(PC, HOLD, calls)
        keep('a2c_parallel_two_tools', { ...(await runTurn(PC, { threadId: t.thread.id, input: textInput("These two calls are independent, so emit both function calls together in one response before seeing any result: dsh.clock_now, and dsh.slow_echo with text 'p3'. Then reply with both results in one line.") })), calls })
      }
    } finally { await PC.close() }
  }
}
const PARALLEL_PROMPT = (a, b) => `Issue two dsh.slow_echo function calls in this same response, as parallel tool calls: one with text '${a}' and one with text '${b}'. Do not wait for the first result before issuing the second. After both return, reply with both results.`

// ───────── C + E: persistent thread, inject, continue without user input, restart, interrupt, stale answers, revert ─────────
const SEED = [
  { type: 'message', role: 'user', content: [{ type: 'input_text', text: "Remember: my code word is ZEBRA-42. Now call dsh.slow_echo with text 'kiwi', then reply with exactly what it returned followed by my code word." }] },
  { type: 'function_call', name: 'slow_echo', namespace: 'dsh', arguments: '{"text":"kiwi"}', call_id: 'call_seed_kiwi_1' },
]
const SEED_OUTPUT = { type: 'function_call_output', call_id: 'call_seed_kiwi_1', output: 'echo: kiwi MANGO-7' }
// A complete step that ends with the tool output: the shape DSH sends when it resumes after a tool result.
const SEED2 = [
  { type: 'message', role: 'user', content: [{ type: 'input_text', text: "Next: call dsh.slow_echo with text 'lime', then reply with exactly what it returned." }] },
  { type: 'function_call', name: 'slow_echo', namespace: 'dsh', arguments: '{"text":"lime"}', call_id: 'call_seed_lime_2' },
  { type: 'function_call_output', call_id: 'call_seed_lime_2', output: 'echo: lime PEAR-9' },
]

async function scenarioCE(only) {
  const cwd = join(RUN, 'cwd-c'); mkdirSync(cwd)
  let threadId = null
  const P1 = new AppServer('PD1', flagsFor(), cwd)
  try {
    await P1.init()
    report.rateLimitsBefore = await tolerant(() => P1.request('account/rateLimits/read'))
    const t = await P1.request('thread/start', threadParams(cwd, { ephemeral: false }))
    threadId = t.thread.id
    report.persistentThreads = [threadId]
    const from0 = P1.all.length
    keep('c0_inject_dangling_call', { result: await P1.request('thread/inject_items', { threadId, items: SEED }), trace: trace(P1, from0) })
    if (has('--dry')) { keep('cleanup', { deleted: await tolerant(() => P1.request('thread/delete', { threadId })) }); return }
    const calls = []; P1.toolCall = holdEach(P1, 500, calls)
    // C1: "only the outputs": a turn started by turn/start.toolOutput for the dangling call, no user input
    const c1 = await runTurn(P1, { threadId, input: [], toolOutput: { name: 'slow_echo', namespace: 'dsh', output: SEED_OUTPUT.output, retain: true } }, { settleMs: 500 })
    keep('c1_toolOutput_turn', { ...c1, calls: [...calls] })
    // Only when the toolOutput turn was refused. (The 16:55 run checked `error !== undefined`, which is also true for a
    // completed turn's `error: null`, so that run injected this output once more after C1; see bridge-codex-v2.md.)
    if (c1.turnId === undefined) await P1.request('thread/inject_items', { threadId, items: [SEED_OUTPUT] })
    // C2: inject a complete step ending in function_call_output, then turn/start with empty input
    const from2 = P1.all.length
    await P1.request('thread/inject_items', { threadId, items: SEED2 })
    keep('c2_inject_complete_step', { trace: trace(P1, from2) })
    keep('c2_empty_input_turn', { ...(await runTurn(P1, { threadId, input: [] }, { settleMs: 500 })), calls: [...calls] })
    keep('c2_read', await tolerant(() => P1.request('thread/read', { threadId, includeTurns: true })))
  } catch (error) {
    if (threadId !== null) keep('cleanup', { deletedAfterError: await tolerant(() => P1.request('thread/delete', { threadId })) })
    throw error
  } finally { await P1.close() }

  // C3: new process, resume, check persisted injected history and dynamicTools in direct mode
  const P2 = new AppServer('PD2', flagsFor({ extra: ['thread_unload_delay_secs=2'] }), cwd)
  try {
    await P2.init()
    keep('c3_resume', await tolerant(() => P2.request('thread/resume', resumeParams(threadId, cwd))))
    keep('c3_read_after_resume', await tolerant(() => P2.request('thread/read', { threadId, includeTurns: true })))
    const calls = []; P2.toolCall = holdEach(P2, 500, calls)
    keep('c3_turn_after_resume', { ...(await runTurn(P2, { threadId, input: textInput("Call dsh.clock_now. Then, in one line, tell me my code word and exactly what slow_echo returned for 'kiwi' and for 'lime' earlier.") }, { settleMs: 500 })), calls })

    if (!only.has('e')) return
    // E1: interrupt while a call is pending, then answer it late
    let stale = null
    let interrupted = null
    P2.toolCall = (msg) => {
      stale = { id: msg.id, callId: msg.params.callId }
      setTimeout(async () => { interrupted = await tolerant(() => P2.request('turn/interrupt', { threadId, turnId: msg.params.turnId })) }, 3000)
    }
    const e1 = await runTurn(P2, { threadId, input: textInput("Call dsh.slow_echo with text 'zulu', then reply with exactly what it returned.") })
    const fromLate = P2.all.length
    await sleep(2000)
    if (stale !== null) P2.respond(stale.id, text('LATE-ZULU-STALE'))
    await sleep(3000)
    keep('e1_interrupt_pending', { ...e1, stale, interrupted, afterLateAnswer: trace(P2, fromLate) })

    // E2: next turn; answer the stale id again while a new call is pending, then the new call
    const calls2 = []
    P2.toolCall = (msg) => {
      calls2.push({ at: +now().toFixed(1), id: msg.id, callId: msg.params.callId, args: msg.params.arguments })
      if (calls2.length === 1 && stale !== null) P2.respond(stale.id, text('STALE-R1-AGAIN'))
      setTimeout(() => P2.respond(msg.id, text(echoOf(msg.params))), 1500)
    }
    keep('e2_next_turn', { ...(await runTurn(P2, { threadId, input: textInput("Before anything else: did your previous dsh.slow_echo call (text 'zulu') return a result? If you saw one, quote it exactly; otherwise say NO-RESULT. Then call dsh.slow_echo with text 'yankee' and reply with what it returned.") }, { settleMs: 1000 })), calls: calls2 })

    // E3: revert to before E1 (drops E1 and E2), then ask what the model still sees
    const fromRevert = P2.all.length
    const revert = await tolerant(() => P2.request('thread/revert', { threadId, beforeTurnId: e1.turnId }))
    await sleep(500)
    keep('e3_revert', { revert, trace: trace(P2, fromRevert), read: await tolerant(() => P2.request('thread/read', { threadId, includeTurns: true })) })
    const calls3 = []; P2.toolCall = holdEach(P2, 500, calls3)
    if (revert?.error === undefined) keep('e3_turn_after_revert', { ...(await runTurn(P2, { threadId, input: textInput('Without calling any tool: list, in order, every text you have passed to dsh.slow_echo in this conversation, then my code word. One line.') })), calls: calls3 })

    // Unload: unsubscribe with thread_unload_delay_secs=2, resume again in the same process, then delete
    const fromU = P2.all.length
    const loadedBefore = await P2.request('thread/loaded/list', {})
    const unsub = await P2.request('thread/unsubscribe', { threadId })
    const closed = await tolerant(() => P2.waitFor((e) => e.method === 'thread/closed' && e.payload?.threadId === threadId, 15_000, 'thread/closed', fromU))
    const loadedAfter = await P2.request('thread/loaded/list', {})
    const resumedAgain = await tolerant(() => P2.request('thread/resume', resumeParams(threadId, cwd)))
    const loadedAfterResume = await P2.request('thread/loaded/list', {})
    keep('d_unload_persistent', { loadedBefore, unsub, closedAt: closed?.at, loadedAfter, resumedAgain: resumedAgain?.error ?? { threadId: resumedAgain?.thread?.id, status: resumedAgain?.thread?.status }, loadedAfterResume, proc: procInfo(P2.pid) })
  } finally {
    if (threadId !== null && !has('--keep')) {
      const del = await tolerant(() => P2.request('thread/delete', { threadId }))
      await sleep(500)
      const listed = await tolerant(() => P2.request('thread/list', { includedThreadIds: [threadId] }))
      const listedArchived = await tolerant(() => P2.request('thread/list', { includedThreadIds: [threadId], archived: true }))
      keep('cleanup', { deleted: del, listed: listed?.data?.length ?? listed, listedArchived: listedArchived?.data?.length ?? listedArchived })
    }
    report.rateLimits = await tolerant(() => P2.request('account/rateLimits/read'))
    await P2.close()
  }
}

// ───────── E with raw events: what the model-visible history gets on interrupt; do raw events survive an in-process resume ─────────
async function scenarioERaw() {
  const cwd = join(RUN, 'cwd-e'); mkdirSync(cwd)
  const P = new AppServer('PE', flagsFor({ extra: ['thread_unload_delay_secs=2'] }), cwd)
  let threadId = null
  try {
    await P.init()
    const t = await P.request('thread/start', threadParams(cwd, { ephemeral: false }))
    threadId = t.thread.id
    report.persistentThreads = [...(report.persistentThreads ?? []), threadId]
    let stale = null
    let interrupted = null
    P.toolCall = (msg) => {
      stale = { id: msg.id, callId: msg.params.callId }
      setTimeout(async () => { interrupted = await tolerant(() => P.request('turn/interrupt', { threadId, turnId: msg.params.turnId })) }, 3000)
    }
    const e1 = await runTurn(P, { threadId, input: textInput("Call dsh.slow_echo with text 'zulu', then reply with exactly what it returned.") })
    const fromLate = P.all.length
    await sleep(2000)
    if (stale !== null) P.respond(stale.id, text('LATE-ZULU-STALE'))
    await sleep(3000)
    keep('e1r_interrupt_pending_raw', { ...e1, stale, interrupted, afterLateAnswer: trace(P, fromLate) })
    // unload and resume in the same process, then the next turn
    const fromU = P.all.length
    await P.request('thread/unsubscribe', { threadId })
    const closed = await tolerant(() => P.waitFor((e) => e.method === 'thread/closed' && e.payload?.threadId === threadId, 15_000, 'thread/closed', fromU))
    const resumed = await tolerant(() => P.request('thread/resume', resumeParams(threadId, cwd)))
    keep('e1r_unload_resume_same_process', { closedAt: closed?.at ?? closed, resumed: resumed?.error ?? 'ok', trace: trace(P, fromU) })
    const calls2 = []
    P.toolCall = (msg) => {
      calls2.push({ at: +now().toFixed(1), id: msg.id, callId: msg.params.callId, args: msg.params.arguments })
      if (calls2.length === 1 && stale !== null) P.respond(stale.id, text('STALE-R1-AGAIN'))
      setTimeout(() => P.respond(msg.id, text(echoOf(msg.params))), 1500)
    }
    keep('e2r_next_turn_after_resume', { ...(await runTurn(P, { threadId, input: textInput("Before anything else: did your previous dsh.slow_echo call (text 'zulu') return a result? If you saw one, quote it exactly; otherwise say NO-RESULT. Then call dsh.slow_echo with text 'yankee' and reply with what it returned.") }, { settleMs: 1000 })), calls: calls2 })
  } finally {
    if (threadId !== null) {
      const del = await tolerant(() => P.request('thread/delete', { threadId }))
      await sleep(500)
      const listed = await tolerant(() => P.request('thread/list', { includedThreadIds: [threadId] }))
      keep('cleanup_e', { deleted: del, listed: listed?.data?.length ?? listed })
    }
    report.rateLimits = await tolerant(() => P.request('account/rateLimits/read'))
    await P.close()
  }
}

// ───────── D: zero-turn memory and unload checks ─────────
async function scenarioD() {
  const cwd = join(RUN, 'cwd-d'); mkdirSync(cwd)
  const M = new AppServer('PM', flagsFor(), cwd)
  const d = {}
  try {
    await M.init()
    await sleep(2000)
    d.afterInit = procInfo(M.pid)
    const idleFrom = M.all.length
    await sleep(60_000)
    d.after60sIdle = procInfo(M.pid)
    d.idleCpuSeconds = (d.after60sIdle.cpuTicks - d.afterInit.cpuTicks) / 100
    d.idleMessages = M.all.slice(idleFrom).map((e) => e.method)
    const ids = []
    d.loadedRss = {}
    for (const n of [1, 5, 20]) {
      while (ids.length < n) ids.push((await M.request('thread/start', threadParams(cwd, { ephemeral: true }))).thread.id)
      await sleep(2000)
      d.loadedRss[n] = procInfo(M.pid)
    }
    // unsubscribe with the default thread_unload_delay_secs
    const fromU = M.all.length
    d.unsubscribeResult = await M.request('thread/unsubscribe', { threadId: ids[0] })
    for (const id of ids.slice(1)) await M.request('thread/unsubscribe', { threadId: id })
    await sleep(30_000)
    d.defaultDelay = { loadedAfter30s: (await M.request('thread/loaded/list', {})).data.length, closedEvents: M.all.slice(fromU).filter((e) => e.method === 'thread/closed').length, rss: procInfo(M.pid) }
    // per-thread config override on thread/start
    const fromPer = M.all.length
    const per = await tolerant(() => M.request('thread/start', threadParams(cwd, { ephemeral: true, config: { thread_unload_delay_secs: 1 } })))
    if (per?.thread) {
      d.perThreadUnsub = await M.request('thread/unsubscribe', { threadId: per.thread.id })
      await sleep(5000)
      const loaded = (await M.request('thread/loaded/list', {})).data
      d.perThreadConfig = { stillLoaded: loaded.includes(per.thread.id), closed: M.all.slice(fromPer).some((e) => e.method === 'thread/closed' && e.payload?.threadId === per.thread.id) }
    } else d.perThreadConfig = per
    // persistent threads with no turns: archive / delete / unsubscribe
    const pids = []
    for (let i = 0; i < 3; i++) pids.push((await M.request('thread/start', threadParams(cwd, { ephemeral: false }))).thread.id)
    report.persistentThreads = [...(report.persistentThreads ?? []), ...pids]
    const fromP = M.all.length
    const loadedHas = async () => { const l = (await M.request('thread/loaded/list', {})).data; return pids.map((p) => l.includes(p)) }
    d.persist = { loaded0: await loadedHas() }
    d.persist.archive = await tolerant(() => M.request('thread/archive', { threadId: pids[0] }))
    d.persist.delete = await tolerant(() => M.request('thread/delete', { threadId: pids[1] }))
    await sleep(3000)
    d.persist.loaded1 = await loadedHas()
    d.persist.events = M.all.slice(fromP).filter((e) => e.kind === 'ntf').map((e) => `${e.method} ${trim(e.payload, 120)}`)
    d.persist.cleanup = [await tolerant(() => M.request('thread/delete', { threadId: pids[0] })), await tolerant(() => M.request('thread/delete', { threadId: pids[2] }))]
    d.persist.listed = await tolerant(async () => (await M.request('thread/list', { includedThreadIds: pids })).data.length)
    d.persist.listedArchived = await tolerant(async () => (await M.request('thread/list', { includedThreadIds: pids, archived: true })).data.length)
    d.persist.loaded2 = await loadedHas()
  } finally { await M.close() }

  // second process: thread_unload_delay_secs=1, three waves of 20 threads
  const cwd2 = join(RUN, 'cwd-d2'); mkdirSync(cwd2)
  const N = new AppServer('PN', flagsFor({ extra: ['thread_unload_delay_secs=1'] }), cwd2)
  try {
    await N.init()
    await sleep(2000)
    d.waves = [{ afterInit: procInfo(N.pid) }]
    for (let wave = 1; wave <= 3; wave++) {
      const ids = []
      for (let i = 0; i < 20; i++) ids.push((await N.request('thread/start', threadParams(cwd2, { ephemeral: true }))).thread.id)
      await sleep(2000)
      const loaded = procInfo(N.pid)
      if (wave === 3) { d.waves.push({ wave, loaded }); break }
      const fromW = N.all.length
      for (const id of ids) await N.request('thread/unsubscribe', { threadId: id })
      let left = -1
      for (let k = 0; k < 20; k++) { await sleep(1000); left = (await N.request('thread/loaded/list', {})).data.length; if (left === 0) break }
      await sleep(3000)
      d.waves.push({ wave, loaded, loadedLeft: left, closedEvents: N.all.slice(fromW).filter((e) => e.method === 'thread/closed').length, afterUnload: procInfo(N.pid) })
    }
  } finally { await N.close() }
  keep('d_memory', d)
}

// RV: do raw events survive thread/revert and thread/resume? thread/inject_items echoes rawResponseItem/completed
// only when raw events are on, so an inject after each step tells without a model turn. The one turn is interrupted
// as soon as it starts, so that there is a turn id to revert to.
async function scenarioRevertRaw() {
  const cwd = join(RUN, 'cwd-rv'); mkdirSync(cwd)
  const P = new AppServer('PR', flagsFor({ extra: ['thread_unload_delay_secs=1'] }), cwd)
  let threadId = null
  const echoed = async (label) => {
    const from = P.all.length
    await P.request('thread/inject_items', { threadId, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'marker ' + label }] }] })
    await sleep(300)
    return P.all.slice(from).filter((e) => e.method === 'rawResponseItem/completed').length
  }
  try {
    await P.init()
    threadId = (await P.request('thread/start', threadParams(cwd, { ephemeral: false }))).thread.id
    report.persistentThreads = [...(report.persistentThreads ?? []), threadId]
    const out = { afterStart: await echoed('after-start') }
    const from = P.all.length
    const started = await P.request('turn/start', { threadId, input: textInput('Reply with OK.'), model: MODEL, effort: EFFORT })
    report.turnStarts++
    out.interrupt = await tolerant(() => P.request('turn/interrupt', { threadId, turnId: started.turn.id }))
    await P.waitFor((e) => e.method === 'turn/completed' && e.payload?.turn?.id === started.turn.id, 60_000, 'turn/completed', from)
    out.turnTrace = trace(P, from)
    out.samplingsInInterruptedTurn = P.all.slice(from).filter((e) => e.method === 'rawResponse/completed').length
    report.samplings += out.samplingsInInterruptedTurn
    out.afterInterrupt = await echoed('after-interrupt')
    out.revert = await tolerant(async () => { const r = await P.request('thread/revert', { threadId, beforeTurnId: started.turn.id }); return { turns: r.thread?.turns?.length, historyMode: r.thread?.historyMode } })
    await sleep(300)
    out.afterRevert = await echoed('after-revert')
    const fromU = P.all.length
    await P.request('thread/unsubscribe', { threadId })
    await tolerant(() => P.waitFor((e) => e.method === 'thread/closed' && e.payload?.threadId === threadId, 15_000, 'thread/closed', fromU))
    await P.request('thread/resume', resumeParams(threadId, cwd))
    out.afterResume = await echoed('after-resume')
    keep('rv_raw_events_after_revert_resume', out)
  } finally {
    if (threadId !== null) {
      const del = await tolerant(() => P.request('thread/delete', { threadId }))
      await sleep(500)
      const listed = await tolerant(() => P.request('thread/list', { includedThreadIds: [threadId] }))
      keep('cleanup_rv', { deleted: del, listed: listed?.data?.length ?? listed })
    }
    report.rateLimits = await tolerant(() => P.request('account/rateLimits/read'))
    await P.close()
  }
}

// D2: the same 1/5/20 idle-thread measurement with other process flags, to attribute per-thread cost (zero turns)
async function scenarioD2() {
  const variants = {
    reviewerFlags: ['-c', 'features.shell_tool=false', '-c', 'features.unified_exec=false', '-c', 'web_search="disabled"'],
    bridgeFlagsCodeMode: BASE_FLAGS.flatMap((kv) => ['-c', kv]),
  }
  const out = {}
  for (const [name, flags] of Object.entries(variants)) {
    const cwd = join(RUN, 'cwd-' + name); mkdirSync(cwd)
    const S = new AppServer('P-' + name, flags, cwd)
    try {
      await S.init()
      await sleep(2000)
      out[name] = { afterInit: procInfo(S.pid) }
      let n = 0
      for (const target of [1, 5, 20]) {
        while (n < target) { await S.request('thread/start', threadParams(cwd, { ephemeral: true })); n++ }
        await sleep(2000)
        out[name][target] = procInfo(S.pid)
      }
      out[name].children = procInfo(S.pid)?.children
    } finally { await S.close() }
  }
  keep('d2_flags_attribution', out)
}

async function main() {
  mkdirSync(RUN, { recursive: true })
  LOG_FILE = join(RUN, 'events.jsonl')
  const only = new Set(opt('--only', 'd').split(','))
  try {
    if (only.has('d')) await scenarioD()
    if (only.has('d2')) await scenarioD2()
    if (['a1', 'a2', 'a2b', 'a2c', 'a3', 'a4'].some((k) => only.has(k))) await scenarioA(only)
    if (only.has('c') || only.has('e')) await scenarioCE(only)
    if (only.has('er')) await scenarioERaw()
    if (only.has('rv')) await scenarioRevertRaw()
  } catch (error) {
    report.error = { message: mask(error.message), stack: mask(error.stack ?? ''), rpc: maskDeep(error.rpc) }
  } finally {
    writeFileSync(join(RUN, 'report.json'), JSON.stringify(maskDeep(report), null, 2))
    writeFileSync(join(RUN, 'timeline.txt'), TIMELINE.join('\n') + '\n')
    console.log(JSON.stringify(maskDeep(report), null, 2))
    console.log('\nRUN DIR:', RUN)
  }
}

await main()
