#!/usr/bin/env node
// Probe for the "model bridge" idea on the Claude Agent SDK (official runtime, logged-in account).
// Only fake tools defined here are offered; built-in tools are removed (tools: []) and anything
// else that asks for permission is denied. Each run gets a fresh empty cwd under the scratch dir.
// No credential file is read; e-mail addresses are masked in everything written.
//
//   node poc/bridge-claude.mjs tools     5 tools in one message, held answers (130 s), a 3 s server timeout, an isError result
//   node poc/bridge-claude.mjs cancel    interrupt() while an external tool call is pending, then a follow-up turn
//   node poc/bridge-claude.mjs kill      SIGKILL the CLI while an external tool call is pending (persisted session)
//   node poc/bridge-claude.mjs defer     PreToolUse 'defer' ends the turn at the tool call; a NEW process resumes (in-process MCP server)
//   node poc/bridge-claude.mjs defer-resume [--stdio] --session <id> --cwd <dir>   resume a deferred call; --stdio serves the tool
//                                        from a stdio MCP server with alwaysLoad (the in-process server loses the race)
//   node poc/bridge-claude.mjs seed      resume from a synthesized transcript supplied through a SessionStore
//   node poc/bridge-claude.mjs resume --session <id> --cwd <dir> [--prompt ...]   resume a persisted session with one prompt
//   node poc/bridge-claude.mjs dump --session <id> --cwd <dir>   raw transcript entries of a persisted session (no model call)
//   node poc/bridge-claude.mjs cleanup --session <id> --cwd <dir> delete a persisted probe session (no model call)
//   (stdio-server is internal: the MCP server process used by defer-resume --stdio)
//
// Logs (JSON) and run directories go to BRIDGE_PROBE_DIR (default: this session's scratch dir), never into the repo.
// Sessions persisted by defer/kill/resume land in the default CLAUDE_CONFIG_DIR; remove them with 'cleanup'.
//
// Flags: --hold <s> (tools: how long wait_a is held, default 130), --model (default haiku), --effort (default low)

import { mkdir, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { query, deleteSession, importSessionToStore, getSessionMessages } from '@anthropic-ai/claude-agent-sdk'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

// Run directories and JSON logs go to a scratch area outside the repo (override with BRIDGE_PROBE_DIR).
const SCRATCH = process.env.BRIDGE_PROBE_DIR ?? '/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad/bridge-probe/claude'
const OUT_DIR = join(SCRATCH, 'out')

// ------------------------------------------------------------------ small helpers

function parseArgs(argv) {
  const [mode = 'tools', ...rest] = argv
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
  : v.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => `${m[0]}***@${m.split('@')[1]}`))

function redact(value, key = '') {
  if (typeof value === 'string') {
    if (/token|secret|password|api_?key$|signature/i.test(key) && value.length > 12) return `<hidden ${value.length} chars>`
    return maskText(value)
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, key))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]))
  return value
}

function childEnv() {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) if (!/^(CLAUDE|ANTHROPIC)/i.test(k)) env[k] = v
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'forge-subscription-bridge-probe/0.1.0'
  return env
}

async function freshCwd(mode) {
  const dir = join(SCRATCH, `${mode}-${new Date().toISOString().replace(/[:.]/g, '-')}`)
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

const userMessage = (text, extra = {}) => ({
  type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, uuid: randomUUID(), ...extra,
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function childProcesses() {
  try {
    return execFileSync('ps', ['--ppid', String(process.pid), '-o', 'pid=,rss=,etimes=,comm='], { encoding: 'utf8' })
      .trim().split('\n').filter(Boolean).map((l) => {
        const [pid, rss, etimes, comm] = l.trim().split(/\s+/)
        return { pid: Number(pid), rssMB: Math.round(Number(rss) / 1024), etimes: Number(etimes), comm }
      }).filter((p) => p.comm !== 'ps')
  } catch { return [] }
}

// ------------------------------------------------------------------ the fake "DSH tools" as a raw MCP server

/** A low-level MCP Server with raw JSON-Schema tools (what DSH would hand over), not zod. */
function makeServer(name, tools, log, answer) {
  const server = new Server({ name, version: '0.0.1' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name, description: t.description, inputSchema: t.parameters,
      ...(t.annotations ? { annotations: t.annotations } : {}),
      _meta: { 'anthropic/alwaysLoad': true },
    })),
  }))
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const call = {
      server: name, tool: req.params.name, args: req.params.arguments,
      toolUseId: req.params._meta?.['claudecode/toolUseId'] ?? extra?._meta?.['claudecode/toolUseId'],
      metaKeys: Object.keys(req.params._meta ?? {}), extraKeys: Object.keys(extra ?? {}),
      mcpRequestId: extra?.requestId,
    }
    log('tool-call-arrived', call)
    extra?.signal?.addEventListener('abort', () => log('tool-call-signal-aborted', { tool: call.tool, toolUseId: call.toolUseId, reason: String(extra.signal.reason ?? '') }))
    const result = await answer(call, extra)
    log('tool-call-answered', { tool: call.tool, toolUseId: call.toolUseId, result })
    return result
  })
  return server
}

const text = (s, isError = false) => ({ content: [{ type: 'text', text: s }], ...(isError ? { isError: true } : {}) })

// ------------------------------------------------------------------ event recorder

function recorder() {
  const t0 = Date.now()
  const events = []
  const log = (kind, data) => {
    const e = { t: Date.now() - t0, kind, ...data }
    events.push(e)
    process.stderr.write(`${String(e.t).padStart(7)} ${kind} ${JSON.stringify(redact(data)).slice(0, 260)}\n`)
  }
  const onMessage = (m) => {
    const base = { type: m.type, subtype: m.subtype }
    switch (m.type) {
      case 'stream_event': {
        const ev = m.event
        const d = { ev: ev.type }
        if (ev.type === 'message_start') Object.assign(d, { model: ev.message?.model, usage: ev.message?.usage, ttft_ms: m.ttft_ms })
        if (ev.type === 'content_block_start') Object.assign(d, { index: ev.index, block: ev.content_block?.type, id: ev.content_block?.id, name: ev.content_block?.name })
        if (ev.type === 'content_block_delta') Object.assign(d, { index: ev.index, delta: ev.delta?.type, chunk: (ev.delta?.text ?? ev.delta?.partial_json ?? ev.delta?.thinking ?? (ev.delta?.signature ? '<sig>' : '')).slice(0, 120) })
        if (ev.type === 'content_block_stop') d.index = ev.index
        if (ev.type === 'message_delta') Object.assign(d, { stop_reason: ev.delta?.stop_reason, usage: ev.usage })
        return log('stream_event', d)
      }
      case 'assistant':
        return log('assistant', {
          uuid: m.uuid, msgId: m.message?.id, model: m.message?.model, stop_reason: m.message?.stop_reason, error: m.error, aborted: m.aborted,
          blocks: (m.message?.content ?? []).map((b) => (b.type === 'text' ? { text: b.text.slice(0, 300) }
            : b.type === 'tool_use' ? { tool_use: b.name, id: b.id, input: b.input }
              : b.type === 'thinking' ? { thinking: (b.thinking ?? '').slice(0, 200) } : { type: b.type })),
        })
      case 'user': {
        const c = m.message?.content
        return log('user', {
          uuid: m.uuid, isReplay: m.isReplay, isSynthetic: m.isSynthetic, tool_use_result: m.tool_use_result,
          content: typeof c === 'string' ? c.slice(0, 300) : (c ?? []).map((b) => (b.type === 'tool_result'
            ? { tool_result: b.tool_use_id, is_error: b.is_error, content: b.content } : b.type === 'text' ? { text: b.text?.slice(0, 300) } : { type: b.type })),
        })
      }
      case 'result':
        return log('result', {
          ...base, is_error: m.is_error, stop_reason: m.stop_reason, terminal_reason: m.terminal_reason, num_turns: m.num_turns,
          duration_ms: m.duration_ms, usage: m.usage, modelUsage: m.modelUsage, total_cost_usd: m.total_cost_usd,
          deferred_tool_use: m.deferred_tool_use, permission_denials: m.permission_denials, errors: m.errors,
          api_error_status: m.api_error_status, result: typeof m.result === 'string' ? m.result.slice(0, 400) : undefined,
          session_id: m.session_id, user_message_uuids: m.user_message_uuids,
        })
      case 'system':
        if (m.subtype === 'init') {
          return log('system/init', {
            model: m.model, tools: m.tools, mcp_servers: m.mcp_servers, permissionMode: m.permissionMode,
            apiKeySource: m.apiKeySource, session_id: m.session_id, capabilities: m.capabilities,
          })
        }
        return log(`system/${m.subtype}`, Object.fromEntries(Object.entries(m).filter(([k]) => !['type', 'subtype', 'uuid'].includes(k))))
      case 'rate_limit_event':
        return log('rate_limit_event', { status: m.rate_limit_info?.status, rateLimitType: m.rate_limit_info?.rateLimitType })
      default:
        return log(m.type, { keys: Object.keys(m), state: m.state })
    }
  }
  return { events, log, onMessage, t0 }
}

function baseOptions(flags, cwd, rec, extra = {}) {
  return {
    cwd,
    env: childEnv(),
    model: String(flags.model ?? 'haiku'),
    effort: String(flags.effort ?? 'low'),
    thinking: { type: 'adaptive', display: 'summarized' },
    settingSources: [],
    strictMcpConfig: true,
    tools: [],
    persistSession: false,
    includePartialMessages: true,
    permissionMode: 'default',
    systemPrompt: 'You are a bridge probe. You can only act through the tools you are given. Follow the user instruction literally and keep text to the minimum asked for.',
    canUseTool: async (toolName, input, opts) => {
      const ok = /^mcp__(dsh|short)__/.test(toolName)
      rec.log('canUseTool', { toolName, toolUseID: opts.toolUseID, decision: ok ? 'allow' : 'deny' })
      return ok ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'Only the probe tools are allowed.' }
    },
    stderr: (line) => rec.log('stderr', { line: maskText(String(line)).slice(0, 300) }),
    ...extra,
  }
}

async function save(name, data) {
  await mkdir(OUT_DIR, { recursive: true })
  const file = join(OUT_DIR, `${name}.json`)
  await writeFile(file, `${JSON.stringify(redact(data), null, 2)}\n`)
  return file
}

// ------------------------------------------------------------------ tools: parallel calls, long hold, timeout, isError

async function runTools(flags) {
  const rec = recorder()
  const cwd = await freshCwd('tools')
  const holdA = Number(flags.hold ?? 130) * 1000
  const schema = { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false }
  const answer = async (call) => {
    if (call.tool === 'wait_a') { await sleep(holdA); return text(`A-OK label=${call.args.label} held=${holdA / 1000}s`) }
    if (call.tool === 'wait_b') { await sleep(25000); return text(`B-OK label=${call.args.label}`) }
    if (call.tool === 'wait_c') { await sleep(25000); return text(`C-OK label=${call.args.label}`) }
    if (call.tool === 'fail_now') return text(`fail_now refused label=${call.args.label}`, true)
    if (call.tool === 'slow_short') { await sleep(10000); return text('SHORT-OK (should have timed out)') }
    return text('unknown tool', true)
  }
  const dsh = makeServer('dsh', [
    { name: 'wait_a', description: 'Returns a confirmation for the label (may take a while).', parameters: schema, annotations: { readOnlyHint: true } },
    { name: 'wait_b', description: 'Returns a confirmation for the label (may take a while).', parameters: schema, annotations: { readOnlyHint: true } },
    { name: 'wait_c', description: 'Returns a confirmation for the label (may take a while). Not read-only.', parameters: schema },
    { name: 'fail_now', description: 'Always fails, reporting the label.', parameters: schema },
  ], rec.log, answer)
  const short = makeServer('short', [
    { name: 'slow_short', description: 'Returns a confirmation for the label.', parameters: schema, annotations: { readOnlyHint: true } },
  ], rec.log, answer)
  const input = inputQueue()
  const options = baseOptions(flags, cwd, rec, {
    mcpServers: { dsh: { type: 'sdk', name: 'dsh', instance: dsh }, short: { type: 'sdk', name: 'short', instance: short, timeout: 3000 } },
  })
  const q = query({ prompt: input, options })
  const out = { mode: 'tools', cwd, holdA }
  try {
    const init = await q.initializationResult()
    rec.log('initializationResult', { models: init.models?.length, account: { subscriptionType: init.account?.subscriptionType } })
    try { const cu = await q.getContextUsage({ detail: 'full' }); rec.log('contextUsage', { categories: cu.categories, totalTokens: cu.totalTokens, model: cu.model }) } catch (e) { rec.log('contextUsage-error', { e: String(e) }) }
    input.push(userMessage('In ONE single message, call these five tools together, in this order: dsh wait_a (label "a"), dsh wait_b (label "b"), short slow_short (label "s"), dsh wait_c (label "c"), dsh fail_now (label "f"). Once all results are in, reply with one line per tool: tool name, then the exact result text or error text you received.'))
    rec.log('procs-after-send', { procs: childProcesses() })
    for await (const m of q) {
      rec.onMessage(m)
      if (m.type === 'result') break
    }
  } catch (e) {
    rec.log('error', { e: maskText(String(e?.stack ?? e)) })
  } finally {
    input.end(); q.close()
  }
  out.events = rec.events
  return out
}

// ------------------------------------------------------------------ cancel: interrupt while the external tool call is pending

async function runCancel(flags) {
  const rec = recorder()
  const cwd = await freshCwd('cancel')
  const schema = { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false }
  let arrived
  const arrivedP = new Promise((r) => { arrived = r })
  const answer = async (call, extra) => {
    arrived(call)
    // Never answers on its own; only returns once the MCP request is cancelled (or after 10 min).
    await new Promise((r) => { extra?.signal?.addEventListener('abort', r); setTimeout(r, 600000) })
    return text('late answer after cancel')
  }
  const dsh = makeServer('dsh', [{ name: 'wait_a', description: 'Returns a confirmation for the label (may take a while).', parameters: schema }], rec.log, answer)
  const input = inputQueue()
  const q = query({ prompt: input, options: baseOptions(flags, cwd, rec, { mcpServers: { dsh: { type: 'sdk', name: 'dsh', instance: dsh } } }) })
  const out = { mode: 'cancel', cwd }
  let results = 0
  const pump = (async () => {
    for await (const m of q) {
      rec.onMessage(m)
      if (m.type === 'result') {
        results += 1
        rec.log('procs-after-result', { procs: childProcesses() })
        if (results === 1) {
          await sleep(3000)
          rec.log('procs-3s-after-first-result', { procs: childProcesses() })
          input.push(userMessage('One line: did the wait_a call return anything? Quote it if so.'))
        } else break
      }
    }
  })()
  try {
    input.push(userMessage('Call dsh wait_a with label "gamma", then reply with exactly what it returned.'))
    await arrivedP
    await sleep(5000)
    rec.log('interrupt-sent', {})
    const receipt = await q.interrupt()
    rec.log('interrupt-resolved', { receipt })
    await Promise.race([pump, sleep(120000)])
  } catch (e) {
    rec.log('error', { e: maskText(String(e?.stack ?? e)) })
  } finally {
    input.end(); q.close()
    await sleep(2500)
    rec.log('procs-after-close', { procs: childProcesses() })
  }
  out.events = rec.events
  return out
}

// ------------------------------------------------------------------ kill: process dies while the external call is pending

async function runKill(flags) {
  const rec = recorder()
  const cwd = await freshCwd('kill')
  const schema = { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false }
  let arrived
  const arrivedP = new Promise((r) => { arrived = r })
  const answer = async (call, extra) => {
    arrived(call)
    await new Promise((r) => { extra?.signal?.addEventListener('abort', r); setTimeout(r, 120000) })
    return text('answer after kill')
  }
  const dsh = makeServer('dsh', [{ name: 'wait_a', description: 'Returns a confirmation for the label (may take a while).', parameters: schema }], rec.log, answer)
  const input = inputQueue()
  const q = query({ prompt: input, options: baseOptions(flags, cwd, rec, { persistSession: true, mcpServers: { dsh: { type: 'sdk', name: 'dsh', instance: dsh } } }) })
  const out = { mode: 'kill', cwd }
  const pump = (async () => {
    try { for await (const m of q) { rec.onMessage(m); if (m.type === 'system' && m.subtype === 'init') out.sessionId = m.session_id } rec.log('iterator-ended', {}) } catch (e) { rec.log('iterator-threw', { e: maskText(String(e?.message ?? e)), name: e?.name }) }
  })()
  try {
    input.push(userMessage('Call dsh wait_a with label "kappa", then reply with exactly what it returned.'))
    await arrivedP
    await sleep(2000)
    const procs = childProcesses()
    rec.log('procs-before-kill', { procs })
    for (const p of procs) { try { process.kill(p.pid, 'SIGKILL') } catch {} }
    rec.log('sigkill-sent', { pids: procs.map((p) => p.pid) })
    await Promise.race([pump, sleep(30000)])
    if (out.sessionId) {
      try { out.transcriptAfterKill = (await getSessionMessages(out.sessionId, { dir: cwd })).map((m) => ({ type: m.type, uuid: m.uuid, content: m.message?.content })) } catch (e) { out.transcriptError = String(e) }
    }
  } finally {
    input.end(); try { q.close() } catch {}
  }
  out.events = rec.events
  return out
}

// ------------------------------------------------------------------ defer: official "pause at a tool call, resume later"

async function runDefer(flags) {
  const rec = recorder()
  const cwd = await freshCwd('defer')
  const schema = { type: 'object', properties: {}, additionalProperties: false }
  const out = { mode: 'defer', cwd }
  const answers = { phase1: () => text('PHASE1 SHOULD NOT RUN'), phase2: () => text('DSH-RESULT-4242 (answered by the host after a process restart)') }
  let phase = 'phase1'
  const mk = () => makeServer('dsh', [{ name: 'now', description: 'Returns the current time as text.', parameters: schema }], rec.log, async () => answers[phase]())
  const hook = (decision) => ({
    PreToolUse: [{
      matcher: 'mcp__dsh__now',
      hooks: [async (inp) => {
        rec.log('PreToolUse-hook', { tool_name: inp.tool_name, tool_use_id: inp.tool_use_id, decision })
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision } }
      }],
    }],
  })

  // Process 1: the model calls the tool; the hook defers; the turn ends.
  const input1 = inputQueue()
  const q1 = query({ prompt: input1, options: baseOptions(flags, cwd, rec, { persistSession: true, hooks: hook('defer'), mcpServers: { dsh: { type: 'sdk', name: 'dsh', instance: mk() } } }) })
  try {
    input1.push(userMessage('Call dsh now exactly once, then reply with exactly the text it returned.'))
    for await (const m of q1) {
      rec.onMessage(m)
      if (m.type === 'system' && m.subtype === 'init') out.sessionId = m.session_id
      if (m.type === 'result') { out.result1 = { stop_reason: m.stop_reason, deferred_tool_use: m.deferred_tool_use, terminal_reason: m.terminal_reason }; break }
    }
    rec.log('procs-after-deferred-result', { procs: childProcesses() })
  } catch (e) {
    rec.log('error', { e: maskText(String(e?.stack ?? e)) })
  } finally {
    input1.end(); q1.close()
  }
  await sleep(2500)
  rec.log('procs-after-close-1', { procs: childProcesses() })
  if (!out.sessionId) { out.events = rec.events; return out }

  // Process 2: resume the persisted session with NO prompt (input stream closed at once); the hook now allows.
  phase = 'phase2'
  rec.log('phase2-start', { resume: out.sessionId })
  const q2 = query({
    prompt: (async function* () {})(),
    options: baseOptions(flags, cwd, rec, { persistSession: true, resume: out.sessionId, hooks: hook('allow'), mcpServers: { dsh: { type: 'sdk', name: 'dsh', instance: mk() } } }),
  })
  const stop = setTimeout(() => { rec.log('phase2-timeout', {}); q2.close() }, 90000)
  try {
    for await (const m of q2) { rec.onMessage(m); if (m.type === 'result') out.result2 = { stop_reason: m.stop_reason, result: m.result, usage: m.usage } }
    rec.log('phase2-iterator-ended', {})
  } catch (e) {
    rec.log('phase2-error', { e: maskText(String(e?.stack ?? e)) })
  } finally {
    clearTimeout(stop); q2.close()
  }
  out.events = rec.events
  return out
}

/** Resume a session that ended with tool_deferred; close the (empty) input only once the SDK MCP server is connected. */
async function runDeferResume(flags) {
  const rec = recorder()
  const cwd = String(flags.cwd)
  const sessionId = String(flags.session)
  const out = { mode: 'defer-resume', cwd, sessionId }
  const schema = { type: 'object', properties: {}, additionalProperties: false }
  const dsh = makeServer('dsh', [{ name: 'now', description: 'Returns the current time as text.', parameters: schema }], rec.log,
    async () => text('DSH-RESULT-4242 (answered by the host after a process restart)'))
  const hooks = {
    PreToolUse: [{
      matcher: 'mcp__dsh__now',
      hooks: [async (inp) => {
        rec.log('PreToolUse-hook', { tool_name: inp.tool_name, tool_use_id: inp.tool_use_id, decision: 'allow' })
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } }
      }],
    }],
  }
  // --stdio: serve the same tool from a stdio MCP server (this file in 'stdio-server' mode) with alwaysLoad,
  // which the CLI connects itself before the first turn, instead of the in-process SDK server.
  const server = flags.stdio
    ? { type: 'stdio', command: process.execPath, args: [fileURLToPath(import.meta.url), 'stdio-server'], env: { PATH: process.env.PATH, DSH_ANSWER: 'DSH-RESULT-4242 (answered by the host after a process restart)' }, alwaysLoad: true }
    : { type: 'sdk', name: 'dsh', instance: dsh }
  out.server = flags.stdio ? 'stdio+alwaysLoad' : 'sdk'
  const input = inputQueue()
  const q = query({ prompt: input, options: baseOptions(flags, cwd, rec, { persistSession: true, resume: sessionId, hooks, mcpServers: { dsh: server } }) })
  const stop = setTimeout(() => { rec.log('timeout', {}); q.close() }, 90000)
  const pump = (async () => {
    try { for await (const m of q) { rec.onMessage(m); if (m.type === 'result') out.result = { stop_reason: m.stop_reason, result: m.result } } rec.log('iterator-ended', {}) } catch (e) { rec.log('iterator-error', { e: maskText(String(e?.message ?? e)) }) }
  })()
  try {
    await q.initializationResult()
    for (let i = 0; i < 50; i += 1) {
      const st = await q.mcpServerStatus()
      rec.log('mcpServerStatus', { st: st.map((s) => ({ name: s.name, status: s.status, tools: s.tools?.length })) })
      if (st.some((s) => s.name === 'dsh' && s.status === 'connected')) break
      await sleep(200)
    }
    input.end() // no prompt: "resume without a prompt until the hook returns allow or deny"
    rec.log('input-ended', {})
    await pump
  } finally {
    clearTimeout(stop); q.close()
  }
  out.events = rec.events
  return out
}

// ------------------------------------------------------------------ seed: start from a transcript the host supplies

/**
 * Builds a minimal transcript in the CLI's (internal, undocumented) JSONL entry shape — only user and
 * assistant rows, chained by parentUuid — as if it came from DSH history produced by ANOTHER model,
 * including a tool call and its result, and resumes it through SessionStore.load().
 */
async function runSeed(flags) {
  const rec = recorder()
  const cwd = await freshCwd('seed')
  const sessionId = randomUUID()
  const ts = () => new Date().toISOString()
  const base = (uuid, parentUuid) => ({ uuid, parentUuid, sessionId, timestamp: ts(), cwd, isSidechain: false, userType: 'external', entrypoint: 'sdk-ts', version: '2.1.332' })
  const [u1, a1, u2, a2] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
  const foreign = 'deepseek-v4-flash' // pretend the earlier turns came from a different model
  const entries = [
    { type: 'user', ...base(u1, null), message: { role: 'user', content: 'Remember the code word ZEBRA-7, then tell me the time using the now tool.' } },
    { type: 'assistant', ...base(a1, u1), message: { id: 'msg_seed_0001', type: 'message', role: 'assistant', model: foreign, content: [{ type: 'text', text: 'Code word noted. Checking the time.' }, { type: 'tool_use', id: 'toolu_seed_0001', name: 'mcp__dsh__now', input: {} }], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } },
    { type: 'user', ...base(u2, a1), sourceToolAssistantUUID: a1, toolUseResult: [{ type: 'text', text: '2020-02-02T02:02:02Z' }], message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_seed_0001', content: [{ type: 'text', text: '2020-02-02T02:02:02Z' }] }] } },
    { type: 'assistant', ...base(a2, u2), message: { id: 'msg_seed_0002', type: 'message', role: 'assistant', model: foreign, content: [{ type: 'text', text: 'It is 2020-02-02T02:02:02Z.' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } },
  ]
  const appended = []
  const store = {
    load: async (key) => { rec.log('store.load', { key }); return key.sessionId === sessionId && !key.subpath ? entries : null },
    append: async (key, batch) => { appended.push(...batch.map((e) => e.type)); },
    listSubkeys: async () => [],
  }
  const schema = { type: 'object', properties: {}, additionalProperties: false }
  const dsh = makeServer('dsh', [{ name: 'now', description: 'Returns the current time as text.', parameters: schema }], rec.log, async () => text('2099-09-09T09:09:09Z'))
  const input = inputQueue()
  const q = query({ prompt: input, options: baseOptions(flags, cwd, rec, { persistSession: true, resume: sessionId, sessionStore: store, mcpServers: { dsh: { type: 'sdk', name: 'dsh', instance: dsh } } }) })
  const out = { mode: 'seed', cwd, sessionId, seeded: entries }
  try {
    input.push(userMessage('Without calling any tool, answer in one line: the code word, the tool you called earlier, and the exact value it returned.'))
    for await (const m of q) { rec.onMessage(m); if (m.type === 'system' && m.subtype === 'init') out.initSession = m.session_id; if (m.type === 'result') break }
  } catch (e) {
    rec.log('error', { e: maskText(String(e?.stack ?? e)) })
  } finally {
    input.end(); q.close()
  }
  out.appendedTypes = appended
  out.events = rec.events
  return out
}

/** Resume a persisted session (e.g. the one 'kill' left with a dangling tool call) with one prompt. */
async function runResume(flags) {
  const rec = recorder()
  const cwd = String(flags.cwd)
  const schema = { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false }
  const dsh = makeServer('dsh', [{ name: 'wait_a', description: 'Returns a confirmation for the label (may take a while).', parameters: schema }], rec.log, async () => text('resumed-run answer'))
  const input = inputQueue()
  const q = query({ prompt: input, options: baseOptions(flags, cwd, rec, { persistSession: true, resume: String(flags.session), mcpServers: { dsh: { type: 'sdk', name: 'dsh', instance: dsh } } }) })
  const out = { mode: 'resume', cwd, session: flags.session }
  try {
    input.push(userMessage(String(flags.prompt ?? 'Without calling any tool, one line: did your wait_a call return anything? Quote exactly what you got for it.')))
    for await (const m of q) { rec.onMessage(m); if (m.type === 'result') break }
    out.transcript = (await getSessionMessages(String(flags.session), { dir: cwd })).map((m) => ({ type: m.type, uuid: m.uuid, content: m.message?.content }))
  } catch (e) {
    rec.log('error', { e: maskText(String(e?.stack ?? e)) })
  } finally {
    input.end(); q.close()
  }
  out.events = rec.events
  return out
}

// ------------------------------------------------------------------ dump / cleanup (no model call)

async function runDump(flags) {
  const out = { mode: 'dump', session: flags.session, batches: [] }
  const store = { append: async (key, entries) => { out.batches.push({ key, entries }) }, load: async () => null }
  await importSessionToStore(String(flags.session), store, { dir: String(flags.cwd) })
  return out
}

async function runCleanup(flags) {
  await deleteSession(String(flags.session), { dir: String(flags.cwd) })
  return { mode: 'cleanup', deleted: flags.session }
}

// ------------------------------------------------------------------ main

const { mode, flags } = parseArgs(process.argv.slice(2))
if (mode === 'stdio-server') {
  // Minimal stdio MCP server used by defer-resume --stdio. Writes nothing to stdout except protocol.
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js')
  const s = makeServer('dsh', [{ name: 'now', description: 'Returns the current time as text.', parameters: { type: 'object', properties: {}, additionalProperties: false } }],
    (k, d) => process.stderr.write(`[stdio-server] ${k} ${JSON.stringify(d).slice(0, 300)}\n`), async () => text(process.env.DSH_ANSWER ?? 'no answer'))
  await s.connect(new StdioServerTransport())
  await new Promise(() => {})
}
const runners = { tools: runTools, cancel: runCancel, kill: runKill, defer: runDefer, 'defer-resume': runDeferResume, resume: runResume, seed: (f) => runSeed(f), dump: runDump, cleanup: runCleanup }
if (!runners[mode]) { console.error(`unknown mode ${mode}`); process.exit(2) }
const out = await runners[mode](flags)
const file = await save(`bridge-claude-${mode}${flags.tag ? `-${flags.tag}` : ''}`, out)
console.error(`\nwritten ${file}`)
process.exit(0)
