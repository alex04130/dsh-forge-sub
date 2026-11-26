#!/usr/bin/env node
// Second Claude probe for the model bridge (Agent SDK 0.3.332 / bundled Claude Code 2.1.332).
// Settles: C-resume (continue a native turn from a host-supplied transcript that ends in tool results),
// seeding fidelity, large MCP results, one-shot auxiliary calls, iterator shutdown, and small stream facts.
// Official runtime and login only; only fake tools defined here; built-in tools removed (tools: []);
// every permission request except the probe's own MCP tools is denied. Each run gets a new empty cwd.
// No credential file is read. E-mail addresses are masked and thinking signatures hidden in everything written.
//
//   node poc/bridge-claude-v2.mjs asyncgen                 E: plain Node, no API: return() on a parked generator vs an explicit iterator
//   node poc/bridge-claude-v2.mjs capture [--thinking adaptive]  a real turn (lookup, then a second lookup stopped by PreToolUse
//                                        'defer'); keeps the CLI-written rows. haiku/low never produced thinking here.
//   node poc/bridge-claude-v2.mjs cresume --route R [--thinking real|tampered|unsigned] [--canary] [--blocking]
//        R = noprompt  seed ends in tool_result, resume with no prompt
//            auto      same, child env CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1 (+ --canary: CLAUDE_CODE_RESUME_PROMPT)
//            push      seed ends at the tool_use; push a user message that carries only the tool_result block
//            defer     seed ends at the tool_use plus a hook_deferred_tool marker; resume, the hook allows, the
//                      in-process MCP server answers with the host's result (--blocking: MCP_CONNECTION_NONBLOCKING=false). NOT RUN in v2.
//        --thinking real|tampered|unsigned: the seeded tool_use message carries a thinking block taken from an earlier run's
//            CLI-written rows (thinking-rows.json), the same with edited text, or plain text without a signature
//   node poc/bridge-claude-v2.mjs rows30                   ~30 seeded rows: swapped parallel results, foreign-model rows
//   node poc/bridge-claude-v2.mjs large                    MAX_MCP_OUTPUT_TOKENS=60000; ~160k and ~300k-char results, one with _meta anthropic/maxResultSizeChars
//   node poc/bridge-claude-v2.mjs oneshot-text             persistSession:false, no tools, custom system prompt, history as text
//   node poc/bridge-claude-v2.mjs oneshot-seed [--run]     persistSession:false + sessionStore (no sampling); --run adds a seeded one-shot
//   node poc/bridge-claude-v2.mjs sdk-return               E: explicit iterator over the SDK query; return() while a tool call is pending
//   node poc/bridge-claude-v2.mjs maxtok                   CLAUDE_CODE_MAX_OUTPUT_TOKENS small: max_tokens after a dispatched tool_use
//   node poc/bridge-claude-v2.mjs leftovers                list (names only) what probe sessions left under ~/.claude/projects
//
// Logs: <scratch>/bridge-probe-v2/claude/out/<mode>[-tag].json. Flags: --model (haiku), --effort (low), --tag.

import { mkdir, writeFile, readFile, readdir, stat, chmod } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { query, deleteSession, getSessionMessages } from '@anthropic-ai/claude-agent-sdk'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const SCRATCH = process.env.BRIDGE_PROBE_DIR ?? '/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad/bridge-probe-v2/claude'
const OUT_DIR = join(SCRATCH, 'out')
const CAPTURE_FILE = join(SCRATCH, 'captured-rows.json') // CLI-written rows of the capture run (signature kept, file mode 600)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ------------------------------------------------------------------ helpers

function parseArgs(argv) {
  const [mode = 'asyncgen', ...rest] = argv
  const flags = {}
  for (let i = 0; i < rest.length; i += 1) {
    const key = rest[i]
    if (!key.startsWith('--')) continue
    const next = rest[i + 1]
    if (next === undefined || next.startsWith('--')) flags[key.slice(2)] = true
    else { flags[key.slice(2)] = next; i += 1 }
  }
  return { mode, flags }
}

const maskText = (v) => (typeof v !== 'string' ? v
  : v.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => `***@${m.split('@')[1]}`))

function redact(value, key = '') {
  if (typeof value === 'string') {
    if (/token$|secret|password|api_?key$|signature/i.test(key) && value.length > 12) return `<hidden ${value.length} chars>`
    return maskText(value)
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, key))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]))
  return value
}

/** Child env: drop everything that steers the CLI (CLAUDE*, ANTHROPIC*, MCP_*, MAX_MCP_*, ENABLE_MCP_*), then add what the run sets. */
function childEnv(extra = {}) {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) if (!/^(CLAUDE|ANTHROPIC|MCP_|MAX_MCP_|ENABLE_MCP_)/i.test(k)) env[k] = v
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'forge-subscription-bridge-probe/0.2.0'
  return { ...env, ...extra }
}

async function freshCwd(mode) {
  const dir = join(SCRATCH, 'runs', `${mode}-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  await mkdir(dir, { recursive: true })
  return dir
}

function inputQueue() {
  const items = []
  let wake = null
  let done = false
  return {
    push(m) { items.push(m); wake?.() },
    end() { done = true; wake?.() },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (items.length) yield items.shift()
        if (done) return
        await new Promise((r) => { wake = r })
        wake = null
      }
    },
  }
}

const userMessage = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, uuid: randomUUID(), ...extra })

function childProcesses() {
  try {
    return execFileSync('ps', ['--ppid', String(process.pid), '-o', 'pid=,rss=,comm='], { encoding: 'utf8' })
      .trim().split('\n').filter(Boolean).map((l) => { const [pid, rss, comm] = l.trim().split(/\s+/); return { pid: Number(pid), rssMB: Math.round(Number(rss) / 1024), comm } })
      .filter((p) => p.comm !== 'ps')
  } catch { return [] }
}

const text = (s, isError = false) => ({ content: [{ type: 'text', text: s }], ...(isError ? { isError: true } : {}) })

/** Raw MCP server with JSON-Schema tools (what DSH would hand over). */
function makeServer(name, tools, log, answer) {
  const server = new Server({ name, version: '0.0.1' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters, ...(t.annotations ? { annotations: t.annotations } : {}), _meta: { 'anthropic/alwaysLoad': true, ...(t.meta ?? {}) } })),
  }))
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const call = { tool: req.params.name, args: req.params.arguments, toolUseId: req.params._meta?.['claudecode/toolUseId'] }
    log('tool-call-arrived', call)
    extra?.signal?.addEventListener('abort', () => log('tool-call-signal-aborted', { tool: call.tool, reason: String(extra.signal.reason ?? '') }))
    const result = await answer(call, extra)
    log('tool-call-answered', { tool: call.tool, size: JSON.stringify(result).length })
    return result
  })
  return server
}

// ------------------------------------------------------------------ recorder

const clip = (s, head = 300, tail = 160) => (typeof s !== 'string' ? s : s.length <= head + tail + 20 ? s : `${s.slice(0, head)} …[${s.length} chars]… ${s.slice(-tail)}`)

function blockView(b) {
  if (b.type === 'text') return { text: clip(b.text) }
  if (b.type === 'tool_use') return { tool_use: b.name, id: b.id, input: clip(JSON.stringify(b.input), 200, 60) }
  if (b.type === 'thinking') return { thinking: clip(b.thinking ?? '', 160, 40), sig: b.signature ? `<${b.signature.length} chars>` : undefined }
  if (b.type === 'tool_result') {
    const t = typeof b.content === 'string' ? b.content : (b.content ?? []).map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n')
    return { tool_result: b.tool_use_id, is_error: b.is_error, chars: t.length, content: clip(t, 700, 300) }
  }
  return { type: b.type }
}

function recorder() {
  const t0 = Date.now()
  const events = []
  const log = (kind, data = {}) => {
    const e = { t: Date.now() - t0, kind, ...data }
    events.push(e)
    process.stderr.write(`${String(e.t).padStart(7)} ${kind} ${JSON.stringify(redact(data)).slice(0, 320)}\n`)
  }
  let lastResult = null
  const onMessage = (m) => {
    switch (m.type) {
      case 'stream_event': {
        const ev = m.event
        const d = { ev: ev.type }
        if (ev.type === 'message_start') Object.assign(d, { model: ev.message?.model, usage: ev.message?.usage })
        if (ev.type === 'content_block_start') Object.assign(d, { index: ev.index, block: ev.content_block?.type, id: ev.content_block?.id, name: ev.content_block?.name })
        if (ev.type === 'content_block_delta') { if (ev.delta?.type === 'input_json_delta' || ev.delta?.type === 'signature_delta') return; Object.assign(d, { index: ev.index, delta: ev.delta?.type, chunk: (ev.delta?.text ?? ev.delta?.thinking ?? '').slice(0, 80) }) }
        if (ev.type === 'content_block_stop') d.index = ev.index
        if (ev.type === 'message_delta') Object.assign(d, { stop_reason: ev.delta?.stop_reason, usage: ev.usage })
        return log('stream', d)
      }
      case 'assistant':
        return log('assistant', { msgId: m.message?.id, model: m.message?.model, stop_reason: m.message?.stop_reason, error: m.error, blocks: (m.message?.content ?? []).map(blockView) })
      case 'user': {
        const c = m.message?.content
        return log('user', { isSynthetic: m.isSynthetic, isReplay: m.isReplay, content: typeof c === 'string' ? clip(c) : (c ?? []).map(blockView) })
      }
      case 'result':
        lastResult = m
        return log('result', {
          subtype: m.subtype, is_error: m.is_error, stop_reason: m.stop_reason, terminal_reason: m.terminal_reason, num_turns: m.num_turns,
          usage: m.usage && { input: m.usage.input_tokens, output: m.usage.output_tokens, cache_read: m.usage.cache_read_input_tokens, cache_write: m.usage.cache_creation_input_tokens },
          modelUsage: m.modelUsage, total_cost_usd: m.total_cost_usd, deferred_tool_use: m.deferred_tool_use, errors: m.errors,
          api_error_status: m.api_error_status, result: typeof m.result === 'string' ? clip(m.result, 500, 200) : undefined, session_id: m.session_id, resume_reason: m.resume_reason,
        })
      case 'system':
        if (m.subtype === 'init') return log('system/init', { model: m.model, tools: m.tools, mcp_servers: m.mcp_servers, session_id: m.session_id })
        return log(`system/${m.subtype}`, Object.fromEntries(Object.entries(m).filter(([k]) => !['type', 'subtype', 'uuid', 'session_id'].includes(k)).map(([k, v]) => [k, typeof v === 'string' ? clip(v) : v])))
      case 'rate_limit_event':
        return log('rate_limit_event', { status: m.rate_limit_info?.status, rateLimitType: m.rate_limit_info?.rateLimitType })
      default:
        return log(m.type, { keys: Object.keys(m) })
    }
  }
  return { events, log, onMessage, t0, get lastResult() { return lastResult } }
}

const SYSTEM = 'You are a bridge probe. You can only act through the tools you are given. Follow the user instruction literally and keep text to the minimum asked for.'

function baseOptions(flags, cwd, rec, extra = {}) {
  return {
    cwd,
    env: childEnv(extra.envExtra),
    model: String(flags.model ?? 'haiku'),
    effort: String(flags.effort ?? 'low'),
    thinking: { type: 'adaptive', display: 'summarized' },
    settingSources: [],
    strictMcpConfig: true,
    tools: [],
    persistSession: false,
    includePartialMessages: true,
    permissionMode: 'default',
    systemPrompt: SYSTEM,
    canUseTool: async (toolName, input, opts) => {
      const ok = /^mcp__dsh__/.test(toolName)
      rec.log('canUseTool', { toolName, decision: ok ? 'allow' : 'deny' })
      return ok ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'Only the probe tools are allowed.' }
    },
    stderr: (line) => rec.log('stderr', { line: maskText(String(line)).slice(0, 300) }),
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'envExtra')),
  }
}

async function save(name, data) {
  await mkdir(OUT_DIR, { recursive: true })
  const file = join(OUT_DIR, `${name}.json`)
  await writeFile(file, `${JSON.stringify(redact(data), null, 2)}\n`)
  return file
}

/** Drain a query until a result (or the iterator ends / a timeout), logging everything. */
async function drain(q, rec, { stopOnResult = true, timeoutMs = 120000, onMessage } = {}) {
  let timer
  const timeout = new Promise((r) => { timer = setTimeout(() => r('timeout'), timeoutMs) })
  const pump = (async () => {
    try {
      for await (const m of q) {
        rec.onMessage(m)
        if (onMessage && (await onMessage(m)) === 'stop') return 'stopped'
        if (stopOnResult && m.type === 'result') return 'result'
      }
      return 'iterator-ended'
    } catch (e) { rec.log('iterator-threw', { e: maskText(String(e?.message ?? e)) }); return 'threw' }
  })()
  const how = await Promise.race([pump, timeout])
  clearTimeout(timer)
  rec.log('drain-end', { how })
  return how
}

// ------------------------------------------------------------------ seeded transcripts (CLI-internal JSONL row shape)

function rowFactory(sessionId, cwd) {
  let parent = null
  const base = () => ({ uuid: randomUUID(), parentUuid: parent, sessionId, timestamp: new Date().toISOString(), cwd, isSidechain: false, userType: 'external', entrypoint: 'sdk-ts', version: '2.1.332' })
  const push = (row) => { parent = row.uuid; return row }
  let n = 0
  return {
    user: (content) => push({ type: 'user', ...base(), message: { role: 'user', content } }),
    assistant: (content, model = 'deepseek-v4-flash', stop = 'end_turn') => push({ type: 'assistant', ...base(), message: { id: `msg_seed_${String(++n).padStart(4, '0')}`, type: 'message', role: 'assistant', model, content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }),
    result: (toolUseId, s, sourceUuid) => push({ type: 'user', ...base(), ...(sourceUuid ? { sourceToolAssistantUUID: sourceUuid } : {}), toolUseResult: [{ type: 'text', text: s }], message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: [{ type: 'text', text: s }] }] } }),
    deferMarker: (toolUseId, toolName, toolInput) => push({ type: 'attachment', ...base(), attachment: { type: 'hook_deferred_tool', toolUseID: toolUseId, toolName, toolInput, hookName: 'settings', hookEvent: 'PreToolUse', permissionMode: 'default' } }),
    get parent() { return parent },
    set parent(v) { parent = v },
  }
}

function makeStore(seeds, rec) {
  const appended = []
  return {
    appended,
    store: {
      load: async (key) => { rec.log('store.load', { key }); return key.subpath ? null : (seeds.get(key.sessionId) ?? null) },
      append: async (key, entries) => { appended.push(...entries.map((e) => ({ subpath: key.subpath, ...e }))) },
      listSubkeys: async () => [],
      delete: async () => {},
    },
  }
}

const THINKING_FILE = join(SCRATCH, 'thinking-rows.json') // a real signed thinking block written by the CLI (file mode 600)
async function keepThinking(appended, from) {
  const rows = appended.filter((e) => e.type === 'assistant' && e.message?.content?.some((b) => b.type === 'thinking' && b.signature))
  if (!rows.length) return
  await writeFile(THINKING_FILE, JSON.stringify({ from, rows }, null, 1)); await chmod(THINKING_FILE, 0o600)
}

const rowView = (e) => ({
  type: e.type, uuid: e.uuid?.slice(0, 8), parent: e.parentUuid?.slice(0, 8), isMeta: e.isMeta, sub: e.subtype ?? e.attachment?.type ?? e.operation,
  content: typeof e.message?.content === 'string' ? clip(e.message.content, 300, 80) : Array.isArray(e.message?.content) ? e.message.content.map(blockView) : undefined,
})

const lookupSchema = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false }
const labelSchema = { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false }
const PROMPT_LOOKUP = "Look up the key 'otter' with the dsh lookup tool, then reply with exactly one line: VALUE=<the value it returned>."
const HOST_RESULT = 'OTTER-7731'

// ------------------------------------------------------------------ E: plain Node, no API cost

async function runAsyncgen() {
  const out = { mode: 'asyncgen', node: process.version, naive: [], fixed: [] }
  // (1) naive: an async generator parked on `await mailbox.next()`
  {
    const t0 = Date.now(); const L = (s) => out.naive.push(`${Date.now() - t0}ms ${s}`)
    let deliver; const mailbox = { next: () => new Promise((r) => { deliver = r }) }
    async function* gen() { try { yield 'first'; for (;;) { const ev = await mailbox.next(); yield ev } } finally { L('finally ran (would interrupt the native turn here)') } }
    const it = gen(); await it.next()
    const pending = it.next().then((r) => L(`pending next() settled ${JSON.stringify(r)}`))
    setTimeout(() => { L('consumer calls return()'); it.return().then((r) => L(`return() settled ${JSON.stringify(r)}`)) }, 100)
    setTimeout(() => { L('native side finally emits an event'); deliver('late-event') }, 2000)
    await sleep(2300); await pending
  }
  // (2) fixed: an explicit AsyncIterator; return()/abort run cleanup at once and settle the pending next()
  {
    const t0 = Date.now(); const L = (s) => out.fixed.push(`${Date.now() - t0}ms ${s}`)
    let deliver; const mailbox = { next: () => new Promise((r) => { deliver = r }) }
    const it = bridgeIterator({ firstChunk: 'first', source: { next: () => mailbox.next().then((v) => ({ done: false, value: v })) }, cleanup: async (why) => L(`cleanup(${why}) ran (would interrupt the native turn here)`) })
    await it.next()
    const pending = it.next().then((r) => L(`pending next() settled ${JSON.stringify(r)}`))
    setTimeout(() => { L('consumer calls return()'); it.return().then((r) => L(`return() settled ${JSON.stringify(r)}`)) }, 100)
    setTimeout(() => { L('native side finally emits an event (ignored)'); deliver('late-event') }, 2000)
    await sleep(2300); await pending
    // abort-signal path
    const ac = new AbortController(); const t1 = Date.now(); const L2 = (s) => out.fixed.push(`[signal] ${Date.now() - t1}ms ${s}`)
    let d2; const mb2 = { next: () => new Promise((r) => { d2 = r }) }
    const it2 = bridgeIterator({ source: { next: () => mb2.next().then((v) => ({ done: false, value: v })) }, signal: ac.signal, cleanup: async (why) => L2(`cleanup(${why}) ran`) })
    const p2 = it2.next().then((r) => L2(`pending next() settled ${JSON.stringify(r)}`))
    setTimeout(() => { L2('signal aborted'); ac.abort() }, 100)
    await sleep(300); await p2
  }
  // (3) the fixed iterator behind an outer generator shaped like dsh-llm's wrapper (await iterator.next(); finally iterator.return())
  out.wrapped = []
  for (const withSignal of [false, true]) {
    const t0 = Date.now(); const L = (s) => out.wrapped.push(`[${withSignal ? 'return+abort' : 'return only'}] ${Date.now() - t0}ms ${s}`)
    const ac = new AbortController()
    let deliver; const mailbox = { next: () => new Promise((r) => { deliver = r }) }
    const inner = bridgeIterator({ firstChunk: 'first', signal: ac.signal, source: { next: () => mailbox.next().then((v) => ({ done: false, value: v })) }, cleanup: async (why) => L(`inner cleanup(${why}) ran`) })
    async function* outer() { let completed = false; try { for (;;) { const n = await inner.next(); if (n.done) { completed = true; return } yield n.value } } finally { if (!completed) { L('outer finally -> inner.return()'); await inner.return() } } }
    const it = outer(); await it.next()
    const pending = it.next().then((r) => L(`outer pending next() settled ${JSON.stringify(r)}`))
    setTimeout(() => { L('consumer calls outer.return()'); it.return().then((r) => L(`outer.return() settled ${JSON.stringify(r)}`)); if (withSignal) { L('runtime aborts the signal'); ac.abort() } }, 100)
    setTimeout(() => { L('native side finally emits an event'); deliver('late-event') }, 2000)
    await sleep(2300); await pending
  }
  for (const l of [...out.naive, '--', ...out.fixed, '--', ...out.wrapped]) console.error(l)
  return out
}

/**
 * The pattern for the bridge's stream(): an explicit AsyncIterator (not an async generator), so return() is never
 * queued behind a pending next(). return(), throw(), the abort signal and the source ending all go through one
 * cleanup that runs once; a next() that is pending at that moment settles with { done: true } immediately.
 */
function bridgeIterator({ source, cleanup, signal, firstChunk }) {
  let finished = false
  let cleanupP = null
  let wakeEnd
  const ended = new Promise((r) => { wakeEnd = r })
  const finish = (why) => {
    if (cleanupP) return cleanupP
    finished = true
    wakeEnd({ done: true, value: undefined })
    signal?.removeEventListener('abort', onAbort)
    cleanupP = Promise.resolve().then(() => cleanup(why))
    return cleanupP
  }
  const onAbort = () => { void finish('abort') }
  if (signal?.aborted) void finish('abort'); else signal?.addEventListener('abort', onAbort, { once: true })
  let first = firstChunk
  return {
    [Symbol.asyncIterator]() { return this },
    async next() {
      if (finished) return { done: true, value: undefined }
      if (first !== undefined) { const v = first; first = undefined; return { done: false, value: v } }
      const pendingSource = source.next()
      pendingSource.catch(() => {}) // the source may reject after cleanup; never leave that unhandled
      const r = await Promise.race([pendingSource, ended])
      if (r.done && !finished) await finish('source-ended')
      return r.done ? { done: true, value: undefined } : r
    },
    async return(value) { await finish('return'); return { done: true, value } },
    async throw(err) { await finish('throw'); throw err },
  }
}

// ------------------------------------------------------------------ capture: a real turn with thinking, stopped at the tool call by 'defer'

async function runCapture(flags) {
  const rec = recorder()
  const cwd = await freshCwd('capture')
  const { appended, store } = makeStore(new Map(), rec)
  // first call (key otter) is answered and points to a second key; the second call is deferred, so the CLI-written
  // rows end with an assistant message produced after a tool result (where thinking was seen in the first probe)
  const dsh = makeServer('dsh', [{ name: 'lookup', description: 'Returns the stored value for a key.', parameters: lookupSchema }], rec.log, async (call) => text(call.args?.key === 'otter' ? 'not stored here; the value is stored under the key: badger' : 'CAPTURE SHOULD NOT RUN'))
  const hooks = { PreToolUse: [{ matcher: 'mcp__dsh__lookup', hooks: [async (inp) => { const decision = inp.tool_input?.key === 'otter' ? 'allow' : 'defer'; rec.log('PreToolUse', { tool_use_id: inp.tool_use_id, key: inp.tool_input?.key, decision }); return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision } } }] }] }
  const input = inputQueue()
  const thinking = flags.thinking === 'adaptive' ? { type: 'adaptive', display: 'summarized' } : { type: 'enabled', budgetTokens: 1024, display: 'summarized' }
  const q = query({ prompt: input, options: baseOptions(flags, cwd, rec, { thinking, persistSession: true, sessionStore: store, hooks, mcpServers: { dsh: { type: 'sdk', name: 'dsh', instance: dsh } } }) })
  const out = { mode: 'capture', cwd, thinking }
  input.push(userMessage("Look up the key 'otter' with the dsh lookup tool. If the result names another key, look that one up too. Then reply with exactly one line: VALUE=<the final value>."))
  await drain(q, rec)
  input.end(); q.close()
  await sleep(1500)
  out.sessionId = rec.lastResult?.session_id
  out.rows = appended.map(rowView)
  await writeFile(CAPTURE_FILE, JSON.stringify({ sessionId: out.sessionId, cwd, rows: appended }, null, 1)); await chmod(CAPTURE_FILE, 0o600)
  out.localFiles = await projectFilesFor(cwd)
  if (out.sessionId) { try { await deleteSession(out.sessionId, { dir: cwd }); out.deleted = true } catch (e) { out.deleteError = String(e) } }
  out.localFilesAfterDelete = await projectFilesFor(cwd)
  out.events = rec.events
  return out
}

// ------------------------------------------------------------------ A: C-resume routes

async function capturedSeed(sessionId, cwd, variant) {
  const cap = JSON.parse(await readFile(CAPTURE_FILE, 'utf8'))
  // keep the chain up to and including the assistant tool_use row; rewrite session ids; drop the defer marker and later rows
  const rows = cap.rows.filter((r) => r.uuid && (r.type === 'user' || r.type === 'assistant' || r.type === 'attachment'))
  const lastToolUse = rows.findLastIndex((r) => r.type === 'assistant' && r.message?.content?.some((b) => b.type === 'tool_use'))
  let kept = rows.slice(0, lastToolUse + 1).map((r) => ({ ...structuredClone(r), sessionId, cwd }))
  const tu = kept[lastToolUse].message.content.find((b) => b.type === 'tool_use')
  if (variant === 'none') {
    const drop = new Set(kept.filter((r) => r.type === 'assistant' && r.message.content.every((b) => b.type === 'thinking')).map((r) => r.uuid))
    kept = kept.filter((r) => !drop.has(r.uuid))
    for (let i = 1; i < kept.length; i += 1) if (drop.has(kept[i].parentUuid) || !kept.some((k) => k.uuid === kept[i].parentUuid)) kept[i].parentUuid = kept[i - 1].uuid
  }
  if (variant === 'tampered') {
    for (const r of kept) for (const b of r.message?.content ?? []) if (b.type === 'thinking') b.thinking = `${b.thinking} (edited by the host)`
  }
  const thinkingRows = kept.filter((r) => r.message?.content?.some?.((b) => b.type === 'thinking')).length
  const f = rowFactory(sessionId, cwd)
  f.parent = kept.at(-1).uuid
  const res = f.result(tu.id, HOST_RESULT, kept.at(-1).uuid)
  return { entries: [...kept, res], toolUseId: tu.id, thinkingRows, origSession: cap.sessionId }
}

async function runCresume(flags) {
  const route = String(flags.route ?? 'auto')
  const rec = recorder()
  const cwd = await freshCwd(`cresume-${route}`)
  const sessionId = randomUUID()
  const f = rowFactory(sessionId, cwd)
  const out = { mode: 'cresume', route, cwd, sessionId, thinking: flags.thinking ?? 'none-synthetic', canary: Boolean(flags.canary) }
  let entries; let toolUseId = 'toolu_seed_otter_0001'
  if (['real', 'tampered', 'unsigned'].includes(flags.thinking)) {
    // the seeded assistant tool_use message carries a thinking block: a real signed one written by the CLI in an
    // earlier run (relocated here), the same with its text edited, or DSH-style reasoning text with no signature
    const th = JSON.parse(await readFile(THINKING_FILE, 'utf8'))
    const block = structuredClone(th.rows[0].message.content.find((b) => b.type === 'thinking'))
    if (flags.thinking === 'tampered') block.thinking = `${block.thinking}(edited by the host)`
    if (flags.thinking === 'unsigned') { delete block.signature; block.thinking = 'I should look the key up with the lookup tool.' }
    out.thinkingFrom = th.from
    const u1 = f.user(PROMPT_LOOKUP)
    const a1 = f.assistant([block, { type: 'tool_use', id: toolUseId, name: 'mcp__dsh__lookup', input: { key: 'otter' } }], 'claude-haiku-5-5', 'tool_use')
    entries = [u1, a1, f.result(toolUseId, HOST_RESULT, a1.uuid)]
  } else if (flags.thinking === 'captured') {
    const s = await capturedSeed(sessionId, cwd, 'real')
    entries = s.entries; toolUseId = s.toolUseId; out.thinkingRows = s.thinkingRows; out.capturedFrom = s.origSession
  } else {
    const u1 = f.user(PROMPT_LOOKUP)
    const a1 = f.assistant([{ type: 'tool_use', id: toolUseId, name: 'mcp__dsh__lookup', input: { key: 'otter' } }], 'deepseek-v4-flash', 'tool_use')
    entries = [u1, a1]
    if (route === 'noprompt' || route === 'auto') entries.push(f.result(toolUseId, HOST_RESULT, a1.uuid))
    if (route === 'defer') entries.push(f.deferMarker(toolUseId, 'mcp__dsh__lookup', { key: 'otter' }))
  }
  out.seeded = entries.map(rowView)
  const { appended, store } = makeStore(new Map([[sessionId, entries]]), rec)
  const envExtra = {}
  if (route === 'auto') envExtra.CLAUDE_CODE_RESUME_INTERRUPTED_TURN = '1'
  if (flags.canary) envExtra.CLAUDE_CODE_RESUME_PROMPT = 'Continue from where you left off. Also end your reply with the word WALRUS.'
  if (flags.blocking) envExtra.MCP_CONNECTION_NONBLOCKING = 'false'
  out.envExtra = envExtra
  const dsh = makeServer('dsh', [{ name: 'lookup', description: 'Returns the stored value for a key.', parameters: lookupSchema }], rec.log, async () => text(HOST_RESULT))
  const hooks = route === 'defer' ? { PreToolUse: [{ matcher: 'mcp__dsh__lookup', hooks: [async (inp) => { rec.log('PreToolUse', { tool_use_id: inp.tool_use_id, decision: 'allow' }); return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } } }] }] } : undefined
  const input = inputQueue()
  const q = query({ prompt: input, options: baseOptions(flags, cwd, rec, { envExtra, persistSession: true, resume: sessionId, sessionStore: store, ...(hooks ? { hooks } : {}), mcpServers: { dsh: { type: 'sdk', name: 'dsh', instance: dsh } } }) })
  try {
    await q.initializationResult()
    rec.log('initialized', {})
    if (route === 'push') {
      input.push(userMessage([{ type: 'tool_result', tool_use_id: toolUseId, content: [{ type: 'text', text: HOST_RESULT }] }]))
      rec.log('pushed-tool-result-only-message', {})
      await drain(q, rec, { timeoutMs: 90000 })
    } else {
      // no prompt at all: watch for 8 s with the input open, then close it (as a resumed deferred call needs)
      const watch = drain(q, rec, { timeoutMs: 120000 })
      await Promise.race([watch, sleep(8000)])
      rec.log('closing-input', {})
      input.end()
      await watch
    }
  } catch (e) { rec.log('error', { e: maskText(String(e?.stack ?? e)) }) } finally { input.end(); q.close() }
  await sleep(1500)
  out.appended = appended.map(rowView)
  await keepThinking(appended, `cresume-${route}`)
  out.localFiles = await projectFilesFor(cwd)
  try { await deleteSession(sessionId, { dir: cwd }); out.deleted = true } catch (e) { out.deleteError = String(e?.message ?? e) }
  out.localFilesAfterDelete = await projectFilesFor(cwd)
  out.events = rec.events
  return out
}

// ------------------------------------------------------------------ B: ~30 rows, swapped parallel results, foreign models

async function runRows30(flags) {
  const rec = recorder()
  const cwd = await freshCwd('rows30')
  const sessionId = randomUUID()
  const f = rowFactory(sessionId, cwd)
  const e = []
  e.push(f.user('Code word for this session: HERON-55. Reply "ok".'))
  e.push(f.assistant([{ type: 'text', text: 'ok' }], 'deepseek-v4-flash'))
  for (let i = 1; i <= 5; i += 1) {
    e.push(f.user(`Fact ${i}: the lamp number ${i} is ${['red', 'green', 'blue', 'amber', 'violet'][i - 1]}. Reply "noted".`))
    e.push(f.assistant([{ type: 'text', text: 'noted' }], i % 2 ? 'gpt-6-luna' : 'gemini-3-flash'))
  }
  e.push(f.user('Look up the keys alpha and beta with the dsh lookup tool, both in one message.'))
  const pa = f.assistant([{ type: 'text', text: 'Looking both up.' }, { type: 'tool_use', id: 'toolu_seed_alpha_01', name: 'mcp__dsh__lookup', input: { key: 'alpha' } }, { type: 'tool_use', id: 'toolu_seed_beta_002', name: 'mcp__dsh__lookup', input: { key: 'beta' } }], 'deepseek-v4-flash', 'tool_use')
  e.push(pa)
  e.push(f.result('toolu_seed_beta_002', 'BETA-202', pa.uuid)) // results deliberately in swapped order, one row each
  e.push(f.result('toolu_seed_alpha_01', 'ALPHA-101', pa.uuid))
  e.push(f.assistant([{ type: 'text', text: 'alpha and beta are looked up.' }], 'deepseek-v4-flash'))
  for (let i = 6; i <= 12; i += 1) {
    e.push(f.user(`Fact ${i}: the lamp number ${i} is ${['teal', 'pink', 'black', 'white', 'gold', 'silver', 'olive'][i - 6]}. Reply "noted".`))
    e.push(f.assistant([{ type: 'text', text: 'noted' }], i % 3 ? 'claude-haiku-5-5' : 'qwen-4-max'))
  }
  rec.log('seeded-rows', { n: e.length })
  const { appended, store } = makeStore(new Map([[sessionId, e]]), rec)
  const dsh = makeServer('dsh', [{ name: 'lookup', description: 'Returns the stored value for a key.', parameters: lookupSchema }], rec.log, async () => text('SHOULD-NOT-RUN'))
  const input = inputQueue()
  const q = query({ prompt: input, options: baseOptions(flags, cwd, rec, { persistSession: true, resume: sessionId, sessionStore: store, mcpServers: { dsh: { type: 'sdk', name: 'dsh', instance: dsh } } }) })
  const out = { mode: 'rows30', cwd, sessionId, seededRows: e.length, seeded: e.map(rowView) }
  input.push(userMessage('Without calling any tool, answer in one line: the code word; the value returned for alpha; the value returned for beta; the colour of lamp 1; the colour of lamp 12.'))
  await drain(q, rec)
  input.end(); q.close()
  await sleep(1500)
  out.appended = appended.map(rowView)
  try { out.sessionMessages = (await getSessionMessages(sessionId, { dir: cwd })).map((m) => ({ type: m.type, uuid: m.uuid?.slice(0, 8), content: Array.isArray(m.message?.content) ? m.message.content.map(blockView) : clip(m.message?.content), model: m.message?.model })) } catch (err) { out.sessionMessagesError = String(err?.message ?? err) }
  out.localFiles = await projectFilesFor(cwd)
  try { await deleteSession(sessionId, { dir: cwd }); out.deleted = true } catch (err) { out.deleteError = String(err?.message ?? err) }
  out.localFilesAfterDelete = await projectFilesFor(cwd)
  out.events = rec.events
  return out
}

// ------------------------------------------------------------------ C: large MCP results

function bigText(tag, chars) {
  const lines = []
  let n = 0
  lines.push(`HEAD-CANARY-${tag}`)
  while (lines.join('\n').length < chars) { n += 1; lines.push(`row ${String(n).padStart(5, '0')}: ${tag.toLowerCase()} payload segment with ordinary words to fill space ${n * 7919 % 10007}`) }
  lines.push(`TAIL-CANARY-${tag}`)
  return lines.join('\n')
}

async function runLarge(flags) {
  // One sampling only: the model calls three tools at once; the input is closed as soon as all three tool_result
  // messages are out, so what the CLI hands the model is read from those messages (no second sampling).
  // Child env MAX_MCP_OUTPUT_TOKENS=60000 (the bridge would set it); results: ~36k tokens without _meta,
  // ~75k tokens without _meta, ~75k tokens with _meta anthropic/maxResultSizeChars=400000.
  const rec = recorder()
  const cwd = await freshCwd('large')
  const sizes = { mid_plain: 160000, huge_plain: 300000, huge_meta: 300000 }
  const tools = [
    { name: 'mid_plain', description: 'Returns a large document.', parameters: labelSchema, annotations: { readOnlyHint: true } },
    { name: 'huge_plain', description: 'Returns a large document.', parameters: labelSchema, annotations: { readOnlyHint: true } },
    { name: 'huge_meta', description: 'Returns a large document.', parameters: labelSchema, annotations: { readOnlyHint: true }, meta: { 'anthropic/maxResultSizeChars': 400000 } },
  ]
  const dsh = makeServer('dsh', tools, rec.log, async (call) => text(bigText(call.tool.toUpperCase(), sizes[call.tool])))
  const envExtra = { MAX_MCP_OUTPUT_TOKENS: String(flags.limit ?? 60000) }
  const input = inputQueue()
  const q = query({ prompt: input, options: baseOptions(flags, cwd, rec, { envExtra, persistSession: true, mcpServers: { dsh: { type: 'sdk', name: 'dsh', instance: dsh } } }) })
  const out = { mode: 'large', cwd, sizes, envExtra, toolResults: [] }
  input.push(userMessage('Call dsh mid_plain (label "a"), dsh huge_plain (label "b") and dsh huge_meta (label "c") together in one message. Then reply with the last line of each result.'))
  await drain(q, rec, {
    onMessage: (m) => {
      if (m.type === 'user' && Array.isArray(m.message?.content)) {
        for (const b of m.message.content.filter((x) => x.type === 'tool_result')) {
          const t = typeof b.content === 'string' ? b.content : (b.content ?? []).map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n')
          out.toolResults.push({ id: b.tool_use_id, chars: t.length, head: t.slice(0, 160), tail: t.slice(-1200), hasTailCanary: /TAIL-CANARY-/.test(t) })
        }
        if (out.toolResults.length >= tools.length) return 'stop'
      }
      return undefined
    },
  })
  input.end(); q.close()
  await sleep(1500)
  out.sessionId = rec.events.find((e) => e.kind === 'system/init')?.session_id
  out.localFiles = await projectFilesFor(cwd)
  if (out.sessionId) { try { await deleteSession(out.sessionId, { dir: cwd }); out.deleted = true } catch (err) { out.deleteError = String(err?.message ?? err) } }
  out.localFilesAfterDelete = await projectFilesFor(cwd)
  out.events = rec.events
  return out
}

// ------------------------------------------------------------------ D: one-shot auxiliary calls

const HISTORY_TEXT = [
  'user: Please rename the function parseDate to parseIsoDate in utils.js.',
  'assistant: [tool call rename_symbol {"from":"parseDate","to":"parseIsoDate","file":"utils.js"}]',
  'tool rename_symbol: renamed 3 occurrences',
  'assistant: Done: parseDate is now parseIsoDate (3 occurrences).',
].join('\n')

async function runOneshotText(flags) {
  const rec = recorder()
  const cwd = await freshCwd('oneshot-text')
  const before = await projectFilesFor(cwd)
  const prompt = `<conversation>\n${HISTORY_TEXT}\n</conversation>\nWrite a title of at most four words for this conversation. Then, on a second line, write today's date exactly as your context states it, or UNKNOWN if your context does not state it.`
  const q = query({ prompt, options: baseOptions(flags, cwd, rec, { systemPrompt: 'You write short, plain titles for conversations.', persistSession: false, maxTurns: 1, title: 'probe one-shot', verbatimPrompts: Boolean(flags.verbatim), canUseTool: async () => ({ behavior: 'deny', message: 'no tools' }) }) })
  const out = { mode: 'oneshot-text', cwd, verbatimPrompts: Boolean(flags.verbatim), before }
  await drain(q, rec)
  q.close()
  await sleep(1500)
  out.after = await projectFilesFor(cwd)
  out.events = rec.events
  return out
}

async function runOneshotSeed(flags) {
  const rec = recorder()
  const cwd = await freshCwd('oneshot-seed')
  const out = { mode: 'oneshot-seed', cwd }
  // (a) the combination the reviewer flagged: persistSession:false + sessionStore. No prompt is sent.
  {
    const sid = randomUUID()
    const { store } = makeStore(new Map([[sid, []]]), rec)
    try {
      const q0 = query({ prompt: inputQueue(), options: baseOptions(flags, cwd, rec, { persistSession: false, sessionStore: store, resume: sid }) })
      const r = await Promise.race([q0.initializationResult().then(() => 'initialized'), sleep(15000).then(() => 'timeout')])
      out.persistFalsePlusStore = r
      q0.close()
    } catch (e) { out.persistFalsePlusStore = `threw: ${maskText(String(e?.message ?? e))}` }
    rec.log('persistSession:false+sessionStore', { outcome: out.persistFalsePlusStore })
  }
  if (!flags.run) { out.events = rec.events; return out } // (b) costs one sampling; the rows30/cresume runs already cover it
  // (b) persistSession:true + sessionStore seed + resume + one prompt, no tools, custom system prompt, then deleteSession
  const sessionId = randomUUID()
  const f = rowFactory(sessionId, cwd)
  const seed = [
    f.user('Please rename the function parseDate to parseIsoDate in utils.js.'),
    f.assistant([{ type: 'text', text: 'Done: parseDate is now parseIsoDate (3 occurrences).' }], 'deepseek-v4-flash'),
  ]
  const { appended, store } = makeStore(new Map([[sessionId, seed]]), rec)
  out.before = await projectFilesFor(cwd)
  const input = inputQueue()
  const q = query({ prompt: input, options: baseOptions(flags, cwd, rec, { systemPrompt: 'You write short, plain titles for conversations.', persistSession: true, sessionStore: store, resume: sessionId, maxTurns: 1, title: 'probe one-shot seed', canUseTool: async () => ({ behavior: 'deny', message: 'no tools' }) }) })
  input.push(userMessage('Write a title of at most four words for the conversation above.'))
  await drain(q, rec)
  input.end(); q.close()
  await sleep(1500)
  out.appended = appended.map(rowView)
  out.afterRun = await projectFilesFor(cwd)
  try { await deleteSession(sessionId, { dir: cwd }); out.deleted = true } catch (e) { out.deleteError = String(e?.message ?? e) }
  out.afterDelete = await projectFilesFor(cwd)
  out.events = rec.events
  return out
}

// ------------------------------------------------------------------ E: the explicit iterator over the SDK query

async function runSdkReturn(flags) {
  const rec = recorder()
  const cwd = await freshCwd('sdk-return')
  let arrived
  const arrivedP = new Promise((r) => { arrived = r })
  const dsh = makeServer('dsh', [{ name: 'wait_a', description: 'Returns a confirmation for the label (may take a while).', parameters: labelSchema }], rec.log, async (call, extra) => {
    arrived()
    await new Promise((r) => { extra?.signal?.addEventListener('abort', r); setTimeout(r, 300000) })
    return text('late')
  })
  const input = inputQueue()
  const q = query({ prompt: input, options: baseOptions(flags, cwd, rec, { mcpServers: { dsh: { type: 'sdk', name: 'dsh', instance: dsh } } }) })
  const out = { mode: 'sdk-return', cwd }
  const sdkIt = q[Symbol.asyncIterator]()
  const procsAtStart = []
  const stream = bridgeIterator({
    source: { next: () => sdkIt.next() },
    cleanup: async (why) => {
      rec.log('cleanup-start', { why })
      const errors = []
      const t = Date.now()
      try { const receipt = await q.interrupt(); rec.log('interrupt-resolved', { ms: Date.now() - t, receipt }) } catch (e) { errors.push(`interrupt: ${e?.message ?? e}`) }
      try { input.end(); q.close(); rec.log('closed', { ms: Date.now() - t }) } catch (e) { errors.push(`close: ${e?.message ?? e}`) }
      if (errors.length) rec.log('cleanup-errors', { errors }) // recorded, not swallowed
    },
  })
  input.push(userMessage('Call dsh wait_a with label "z", then reply with exactly what it returned.'))
  procsAtStart.push(...childProcesses())
  const consumer = (async () => { for (;;) { const r = await stream.next(); if (r.done) { rec.log('consumer-next-done', {}); return } rec.onMessage(r.value) } })()
  await arrivedP
  await sleep(2000)
  rec.log('consumer-calls-return-while-next-pending', { procs: childProcesses() })
  const tr = Date.now()
  await stream.return()
  rec.log('return-settled', { ms: Date.now() - tr })
  await consumer
  for (let i = 0; i < 6; i += 1) { rec.log('procs', { after_ms: Date.now() - tr, procs: childProcesses() }); if (!childProcesses().some((p) => p.comm === 'claude')) break; await sleep(500) }
  const late = await Promise.race([sdkIt.next().then((r) => `sdk-next: ${JSON.stringify(r).slice(0, 80)}`, (e) => `sdk-next threw: ${e?.message}`), sleep(3000).then(() => 'sdk-next pending after 3 s')])
  rec.log('sdk-iterator-after-close', { late })
  out.procsAtStart = procsAtStart
  out.events = rec.events
  return out
}

// ------------------------------------------------------------------ F: max_tokens after a dispatched tool_use

async function runMaxtok(flags) {
  const rec = recorder()
  const cwd = await freshCwd('maxtok')
  const dsh = makeServer('dsh', [
    { name: 'wait_a', description: 'Returns a confirmation for the label.', parameters: labelSchema, annotations: { readOnlyHint: true } },
    { name: 'wait_b', description: 'Returns a confirmation for the label.', parameters: labelSchema, annotations: { readOnlyHint: true } },
  ], rec.log, async (call) => text(`OK ${call.tool}`))
  const envExtra = { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(flags.max ?? 200) }
  // also F/title: a NEW persisted session with the SDK 'title' option; the store shows whether an ai-title row is written
  const { appended, store } = makeStore(new Map(), rec)
  const input = inputQueue()
  const q = query({ prompt: input, options: baseOptions(flags, cwd, rec, { envExtra, thinking: { type: 'disabled' }, maxTurns: 3, persistSession: true, sessionStore: store, title: 'probe fixed title', mcpServers: { dsh: { type: 'sdk', name: 'dsh', instance: dsh } } }) })
  const out = { mode: 'maxtok', cwd, envExtra }
  input.push(userMessage('In ONE message and with no text before the calls: first call dsh wait_a with label "a"; then call dsh wait_b with a label made of the word otter repeated 300 times, separated by spaces.'))
  let samplings = 0
  await drain(q, rec, { onMessage: (m) => { if (m.type === 'stream_event' && m.event.type === 'message_start') { samplings += 1; if (samplings > 2) return 'stop' } return undefined } })
  await sleep(5000) // give a title request time to land
  input.end(); q.close()
  await sleep(1500)
  out.samplings = samplings
  out.appended = appended.map(rowView)
  out.titleRows = appended.filter((e) => /title/i.test(e.type)).map((e) => ({ type: e.type, title: e.aiTitle ?? e.customTitle ?? e.title }))
  out.sessionId = rec.events.find((e) => e.kind === 'system/init')?.session_id
  out.localFiles = await projectFilesFor(cwd)
  if (out.sessionId) { try { await deleteSession(out.sessionId, { dir: cwd }); out.deleted = true } catch (err) { out.deleteError = String(err?.message ?? err) } }
  out.localFilesAfterDelete = await projectFilesFor(cwd)
  out.events = rec.events
  return out
}

// ------------------------------------------------------------------ local leftovers (names only)

async function projectFilesFor(cwd) {
  const root = join(homedir(), '.claude', 'projects')
  const slug = cwd.replace(/[^A-Za-z0-9]/g, '-')
  const out = []
  let names = []
  try { names = await readdir(root) } catch { return out }
  for (const n of names.filter((x) => x === slug || x.startsWith(slug.slice(0, 180)))) {
    const walk = async (p, rel) => {
      let st; try { st = await stat(p) } catch { return }
      if (st.isDirectory()) { out.push(`${rel}/`); for (const c of await readdir(p)) await walk(join(p, c), `${rel}/${c}`) } else out.push(`${rel} (${st.size} B)`)
    }
    await walk(join(root, n), n)
  }
  return out
}

async function runLeftovers() {
  const root = join(homedir(), '.claude', 'projects')
  const names = (await readdir(root)).filter((n) => n.includes('bridge-probe-v2'))
  const out = { mode: 'leftovers', dirs: {} }
  for (const n of names) out.dirs[n] = await readdir(join(root, n)).catch(() => [])
  return out
}

// ------------------------------------------------------------------ main

const { mode, flags } = parseArgs(process.argv.slice(2))
const runners = {
  asyncgen: runAsyncgen, capture: runCapture, cresume: runCresume, rows30: runRows30,
  large: runLarge,
  'oneshot-text': runOneshotText, 'oneshot-seed': runOneshotSeed, 'sdk-return': runSdkReturn, maxtok: runMaxtok, leftovers: runLeftovers,
}
if (!runners[mode]) { console.error(`unknown mode ${mode}`); process.exit(2) }
const result = await runners[mode](flags)
const tag = flags.tag ? `-${flags.tag}` : mode === 'cresume' ? `-${flags.route ?? 'auto'}${flags.thinking ? `-${flags.thinking}` : ''}${flags.canary ? '-canary' : ''}${flags.blocking ? '-blocking' : ''}` : ''
const file = await save(`v2-${mode}${tag}`, result)
console.error(`\nwritten ${file}`)
process.exit(0)
