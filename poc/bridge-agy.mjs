#!/usr/bin/env node
// poc/bridge-agy: probes whether `agy acp` (Antigravity's official ACP server) can carry the
// "suspended external tool call" model bridge. The probe hosts its own MCP servers (one streamable
// HTTP server in this process, whose tool calls the probe answers whenever it decides, and one stdio
// server that agy spawns), drives `agy acp` over stdio JSON-RPC, and records every message.
//
// Login is agy's own (its app-data dir); nothing here reads or passes tokens. session/new asks for
// built-in tools to be disabled (agy 1.5.18 ignores that for the default agent, see bridge-agy.md), and
// every permission request that is not for a probe tool is refused.
//
//   node poc/bridge-agy.mjs <scenario> [--model gemini-4-neon-low] [--hold 25] [--tag x] [--meta both|camel|snake]
//   scenarios: handshake | tool | parallel | timeout | cancel | steer | kill | load | seed | noauth
//   options:   --custom-agent [--agent-tools "a, b"] [--agent-mcp list] [--keep-default-components]
//              --process-per-session, --kill-worker, --progress <s>, --cancel-after <s>, --home <dir>,
//              --no-stdio, --no-http, --session <id> --cwd <dir> [--resume] [--ask <text>]
//   internal:  node poc/bridge-agy.mjs mcp-stdio --log <file> --delay <s>
//
// Output: <scratch>/bridge-probe/agy/out/<scenario>[-tag].json (set BRIDGE_PROBE_DIR to change <scratch>/bridge-probe/agy).
import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createServer } from 'node:http'
import { mkdir, writeFile, appendFile, readFile } from 'node:fs/promises'
import { mkdtempSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const SELF = fileURLToPath(import.meta.url)
const [mode = 'handshake', ...rest] = process.argv.slice(2)
const flags = {}
for (let i = 0; i < rest.length; i += 1) {
  if (!rest[i].startsWith('--')) continue
  const next = rest[i + 1]
  if (next === undefined || next.startsWith('--')) flags[rest[i].slice(2)] = true
  else { flags[rest[i].slice(2)] = next; i += 1 }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------------------------------------------------------------------------------------------
// Internal mode: a stdio MCP server that agy spawns. Its one tool answers after a fixed delay.
if (mode === 'mcp-stdio') {
  const logFile = String(flags.log)
  const delay = Number(flags.delay ?? 2)
  const log = (entry) => appendFile(logFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
  const server = new Server({ name: 'probe-stdio', version: '0.1.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async (_req, extra) => {
    await log({ ev: 'tools/list', meta: extra._meta })
    return { tools: [{ name: 'stdio_echo', description: `Echoes the given text back, prefixed with "stdio:". Takes ${delay} seconds.`, inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, _meta: { 'antigravity/alwaysLoad': true } }] }
  })
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    await log({ ev: 'tools/call', name: req.params.name, args: req.params.arguments, meta: req.params._meta, requestId: extra.requestId })
    extra.signal.addEventListener('abort', () => { log({ ev: 'aborted', requestId: extra.requestId }) })
    await sleep(delay * 1000)
    await log({ ev: 'answered', requestId: extra.requestId })
    return { content: [{ type: 'text', text: 'stdio:' + String(req.params.arguments?.text ?? '') }] }
  })
  server.oninitialized = () => { log({ ev: 'initialized', client: server.getClientVersion(), caps: server.getClientCapabilities() }) }
  await log({ ev: 'start', pid: process.pid, ppid: process.ppid, cwd: process.cwd() })
  await server.connect(new StdioServerTransport())
  process.stdin.on('end', () => { log({ ev: 'stdin-end' }).then(() => process.exit(0)) })
} else {
  await main()
}

async function main() {
  const baseDir = resolve(process.env.BRIDGE_PROBE_DIR ?? '/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad/bridge-probe/agy')
  await mkdir(join(baseDir, 'out'), { recursive: true })
  const runDir = mkdtempSync(join(baseDir, `run-${mode}-`))
  const workDir = join(runDir, 'work') // agy's cwd: new and empty (except the optional agent file below)
  await mkdir(workDir)
  const stdioLog = join(runDir, 'mcp-stdio.log')
  const agyLog = join(runDir, 'agy-acp.log')
  const startedAt = Date.now()
  const now = () => Date.now() - startedAt
  const events = [] // everything, in arrival order
  const note = (entry) => { events.push({ t: now(), ...entry }) }

  const maskText = (v) => (typeof v === 'string' ? v.replace(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '***@$1') : v)
  const redact = (value) => JSON.parse(JSON.stringify(value, (key, v) => (typeof v === 'string' ? (/token|secret|password|authorization|cookie/i.test(key) && v.length > 12 ? `<hidden ${v.length} chars>` : maskText(v)) : v)))

  // ---- in-process streamable-HTTP MCP server: tool calls wait until the probe releases them ----
  const held = new Map() // callKey -> { name, args, t, release(result) }
  let callSeq = 0
  const holdPolicy = { mode: 'timer', seconds: Number(flags.hold ?? 25) } // scenarios may change this
  const onCallStarted = [] // listeners
  const bigText = Array.from({ length: 1200 }, (_, i) => `line ${String(i).padStart(4, '0')} filler filler filler`).join('\n') + '\nEND-MARKER: KIWI-93'
  const toolDefs = [
    { name: 'probe_slow_echo', description: 'Echoes the given text back. It is slow: it may take a long time to answer. Always use it when asked to echo.', inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'Text to echo' } }, required: ['text'], additionalProperties: false } },
    { name: 'probe_time', description: 'Returns the current UTC time.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    { name: 'probe_fail', description: 'Always fails with an error message. Use only when asked.', inputSchema: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] } },
    { name: 'probe_big', description: 'Returns a long document. Use only when asked.', inputSchema: { type: 'object', properties: {} } },
  ].map((t) => (flags['no-always-load'] ? t : { ...t, _meta: { 'antigravity/alwaysLoad': true } }))
  const mcpSessions = new Map()
  const makeMcpServer = () => {
    const server = new Server({ name: 'probe-http', version: '0.1.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async (req, extra) => { note({ src: 'mcp-http', ev: 'tools/list', sessionId: extra.sessionId, meta: req.params?._meta }); return { tools: toolDefs } })
    server.setRequestHandler(CallToolRequestSchema, (req, extra) => new Promise((resolveCall) => {
      const key = ++callSeq
      const entry = { key, name: req.params.name, args: req.params.arguments, t: now(), requestId: extra.requestId, released: false }
      note({ src: 'mcp-http', ev: 'tools/call', key, name: entry.name, args: entry.args, meta: req.params._meta, requestId: extra.requestId, inFlight: held.size + 1 })
      extra.signal.addEventListener('abort', () => { note({ src: 'mcp-http', ev: 'call-aborted', key, reason: String(extra.signal.reason ?? '') }); held.delete(key) })
      const progressToken = req.params._meta?.progressToken
      entry.progress = async (n, message) => { if (progressToken === undefined) return false; await extra.sendNotification({ method: 'notifications/progress', params: { progressToken, progress: n, message } }); return true }
      entry.release = (result) => { if (entry.released) return; entry.released = true; held.delete(key); note({ src: 'mcp-http', ev: 'tools/result', key, heldMs: now() - entry.t, isError: !!result.isError, text: result.content?.[0]?.text?.slice(0, 80) }); resolveCall(result) }
      held.set(key, entry)
      if (entry.name === 'probe_time') return entry.release({ content: [{ type: 'text', text: new Date().toISOString() }] })
      if (entry.name === 'probe_fail') return entry.release({ isError: true, content: [{ type: 'text', text: 'probe_fail: deliberate failure (' + String(entry.args?.reason ?? '') + ')' }] })
      if (entry.name === 'probe_big') return entry.release({ content: [{ type: 'text', text: bigText }] })
      const answer = () => entry.release({ content: [{ type: 'text', text: 'ECHO:' + String(entry.args?.text ?? '') + ` (answered after ${Math.round((now() - entry.t) / 1000)}s)` }] })
      if (holdPolicy.mode === 'timer') setTimeout(answer, holdPolicy.seconds * 1000)
      entry.answer = answer
      for (const fn of onCallStarted) fn(entry)
    }))
    return server
  }
  const http = createServer(async (req, res) => {
    const sid = req.headers['mcp-session-id']
    note({ src: 'mcp-http', ev: 'http', path: req.url, method: req.method, sid: sid ? String(sid).slice(0, 8) : undefined, ua: req.headers['user-agent'] })
    try {
      let transport = sid ? mcpSessions.get(sid) : undefined
      if (!transport) {
        if (req.method !== 'POST') { res.writeHead(400).end('no session'); return }
        transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), onsessioninitialized: (id) => { mcpSessions.set(id, transport); note({ src: 'mcp-http', ev: 'session-initialized', sid: id.slice(0, 8) }) } })
        transport.onclose = () => { note({ src: 'mcp-http', ev: 'transport-closed' }) }
        await makeMcpServer().connect(transport)
      }
      await transport.handleRequest(req, res)
    } catch (error) { note({ src: 'mcp-http', ev: 'http-error', message: error.message }); if (!res.headersSent) res.writeHead(500).end() }
  })
  await new Promise((r) => http.listen(0, '127.0.0.1', r))
  const mcpUrl = `http://127.0.0.1:${http.address().port}/mcp`
  if (flags['custom-agent']) {
    // A project-scoped Markdown custom agent: the only official way found to drop built-in tools and the
    // default prompt sections. Its body is the system prompt.
    flags.agent = 'dsh-bridge'
    const front = ['---', 'name: dsh-bridge', 'description: Probe agent whose only tools come from the host MCP servers.', 'mainAgent: true', 'subagent: false', `excludeDefaultComponents: ${flags['keep-default-components'] ? 'false' : 'true'}`, 'inheritMcp: true', 'inheritCustomizations: false']
    if (flags['agent-tools'] !== undefined) front.push(`tools: [${flags['agent-tools'] === true ? '' : String(flags['agent-tools'])}]`)
    const agentUrl = mcpUrl.replace('/mcp', '/mcp-agent')
    const agentTimeout = Number(flags['agent-mcp-timeout'] ?? 3600)
    const forms = {
      map: ['mcpServers:', '  probe-agent:', `    url: ${agentUrl}`, `    timeoutSeconds: ${agentTimeout}`],
      mapServerUrl: ['mcpServers:', '  probe-agent:', `    serverUrl: ${agentUrl}`],
      mapUrlOnly: ['mcpServers:', '  probe-agent:', `    url: ${agentUrl}`],
      list: ['mcpServers:', '  - name: probe-agent', `    url: ${agentUrl}`, `    timeoutSeconds: ${agentTimeout}`],
      names: ['mcpServers: [probe-http]'],
      nested: ['mcpServers:', '  mcpServers:', '    probe-agent:', `      url: ${agentUrl}`],
    }
    if (flags['agent-mcp']) front.push(...forms[flags['agent-mcp'] === true ? 'map' : String(flags['agent-mcp'])])
    front.push('---', '# Probe system prompt', 'You are a probe agent run by a test harness. Your codename is OKAPI. Answer briefly. Use only the tools you are given.', '')
    await mkdir(join(workDir, '.agents', 'agents'), { recursive: true })
    await writeFile(join(workDir, '.agents', 'agents', 'dsh-bridge.md'), front.join('\n'))
  }

  // ---- agy acp process ----
  const agyArgs = ['acp', '--log-file', agyLog, ...(flags['process-per-session'] ? ['--process-per-session'] : []), ...(flags.agent ? ['--agent', String(flags.agent)] : [])]
  const env = { ...process.env }
  if (flags.home) env.HOME = String(flags.home)
  let child
  let stderr = ''
  const pending = new Map()
  let seq = 0
  const serverRequests = []
  let childExit = null
  const startAgy = () => {
    child = spawn('agy', agyArgs, { stdio: ['pipe', 'pipe', 'pipe'], cwd: workDir, env })
    note({ src: 'probe', ev: 'spawn', pid: child.pid, args: agyArgs })
    child.stderr.on('data', (chunk) => { if (stderr.length < 6000) stderr += chunk })
    child.on('exit', (code, signal) => { childExit = { code, signal, t: now() }; note({ src: 'probe', ev: 'agy-exit', code, signal }); for (const [, w] of pending) w.reject(Object.assign(new Error('agy exited'), { rpc: { exit: { code, signal } } })); pending.clear() })
    createInterface({ input: child.stdout }).on('line', onLine)
  }
  const send = (obj) => { child.stdin.write(JSON.stringify(obj) + '\n') }
  const request = (method, params) => new Promise((resolvePromise, reject) => {
    const id = ++seq
    pending.set(id, { resolve: resolvePromise, reject, method })
    note({ src: 'client', ev: 'request', id, method, params: method === 'session/prompt' ? { prompt: params.prompt.map((p) => p.text?.slice(0, 200) ?? p.type) } : params })
    send({ jsonrpc: '2.0', id, method, params })
  })
  const notify = (method, params) => { note({ src: 'client', ev: 'notify', method, params }); send({ jsonrpc: '2.0', method, params }) }
  const ourTools = new Set([...toolDefs.map((t) => t.name), 'stdio_echo'])
  function decidePermission(params) {
    // Allow only calls of the probe's own MCP tools; refuse everything else (built-in tools).
    const tc = params?.toolCall ?? {}
    const hay = [tc.title, tc._meta && JSON.stringify(tc._meta), tc.rawInput && JSON.stringify(tc.rawInput)].filter(Boolean).join(' ')
    const named = [...ourTools].some((n) => (tc.title ?? '').includes(n) || JSON.stringify(tc._meta ?? {}).includes(n))
    const dangerous = ['execute', 'edit', 'delete', 'move', 'fetch'].includes(tc.kind)
    const allow = named && !dangerous && !flags['deny-all']
    const options = params?.options ?? []
    const pick = options.find((o) => o.kind === (allow ? 'allow_once' : 'reject_once')) ?? options.find((o) => String(o.kind).startsWith(allow ? 'allow' : 'reject'))
    return { allow, hay: hay.slice(0, 200), outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } }
  }
  function onLine(line) {
    let message
    try { message = JSON.parse(line) } catch { note({ src: 'agy', ev: 'non-json', line: line.slice(0, 200) }); return }
    if (message.id !== undefined && message.method === undefined) {
      const waiter = pending.get(message.id)
      note({ src: 'agy', ev: 'response', id: message.id, method: waiter?.method, result: message.result, error: message.error })
      if (waiter) { pending.delete(message.id); message.error ? waiter.reject(Object.assign(new Error(message.error.message ?? 'rpc error'), { rpc: message.error })) : waiter.resolve(message.result) }
      return
    }
    if (message.id !== undefined) {
      note({ src: 'agy', ev: 'server-request', id: message.id, method: message.method, params: message.params })
      serverRequests.push({ t: now(), method: message.method, params: message.params })
      if (message.method === 'session/request_permission') {
        const d = decidePermission(message.params)
        note({ src: 'client', ev: 'permission-answer', allow: d.allow, outcome: d.outcome })
        send({ jsonrpc: '2.0', id: message.id, result: { outcome: d.outcome } })
        return
      }
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'probe does not implement ' + message.method } })
      return
    }
    note({ src: 'agy', ev: 'notification', method: message.method, params: message.params })
  }

  const processTree = () => {
    try {
      const rows = execFileSync('ps', ['-eo', 'pid=,ppid=,rss=,args='], { encoding: 'utf8' }).split('\n').filter(Boolean).map((l) => { const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/); return m && { pid: +m[1], ppid: +m[2], rssMB: Math.round(+m[3] / 1024), args: m[4].slice(0, 120) } }).filter(Boolean)
      const out = []
      const walk = (pid, depth) => { for (const r of rows.filter((x) => x.ppid === pid)) { out.push({ depth, ...r }); walk(r.pid, depth + 1) } }
      const self = rows.find((r) => r.pid === child?.pid)
      if (self) { out.push({ depth: 0, ...self }); walk(self.pid, 1) }
      return out
    } catch (error) { return [{ error: error.message }] }
  }

  const result = { mode, flags, workDir, mcpUrl }
  let finished = false
  async function finish(extra = {}) {
    if (finished) return
    finished = true
    clearTimeout(globalTimer)
    for (const [, e] of held) e.release?.({ content: [{ type: 'text', text: 'probe shutting down' }] })
    let stdioEvents = []
    try { stdioEvents = (await readFile(stdioLog, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch {}
    const out = redact({ ...result, ...extra, childExit, events: compact(events), stdioEvents, stderr: stderr.split('\n').filter(Boolean).slice(-20), agyLog })
    const file = join(baseDir, 'out', `${mode}${flags.tag ? '-' + flags.tag : ''}.json`)
    await writeFile(file, JSON.stringify(out, null, 2) + '\n')
    console.log(file)
    try { child.stdin.end() } catch {}
    await sleep(1500)
    try { child.kill() } catch {}
    http.close()
    process.exit(0)
  }
  // Merge consecutive text/thought chunks so the log stays readable; keep the first chunk verbatim.
  function compact(list) {
    const out = []
    for (const e of list) {
      const u = e.ev === 'notification' && e.method === 'session/update' ? e.params?.update : undefined
      const kind = u?.sessionUpdate
      if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk' || kind === 'user_message_chunk') {
        const last = out[out.length - 1]
        const piece = u.content?.text ?? JSON.stringify(u.content)
        if (last && last.kind === kind) { last.chunks += 1; last.tEnd = e.t; last.text += piece; continue }
        out.push({ t: e.t, kind, chunks: 1, first: u, text: piece })
        continue
      }
      if (kind === 'available_commands_update') { out.push({ t: e.t, kind, names: (u.availableCommands ?? []).map((c) => c.name) }); continue }
      out.push(e)
    }
    return out.map((e) => (e.text && e.text.length > 1500 ? { ...e, text: e.text.slice(0, 700) + ` …[${e.text.length} chars]… ` + e.text.slice(-500) } : e))
  }
  const globalTimer = setTimeout(() => { note({ src: 'probe', ev: 'global-timeout' }); finish({ error: 'global timeout' }) }, Number(flags.timeout ?? 240) * 1000)
  process.on('SIGINT', () => finish({ error: 'SIGINT' }))

  const appendText = 'Probe instruction: end every final reply with the exact word PAPAYA.'
  const metaVariant = String(flags.meta ?? 'both')
  const sessionMeta = () => {
    const meta = { antigravity: { systemPrompt: { append: appendText } } }
    if (metaVariant === 'both' || metaVariant === 'snake') meta.disable_built_in_tools = true
    return meta
  }
  const mcpServers = () => [
    ...(flags['no-http'] ? [] : [{ type: 'http', name: 'probe-http', url: mcpUrl, headers: [] }]),
    ...(flags['no-stdio'] ? [] : [{ name: 'probe-stdio', command: process.execPath, args: [SELF, 'mcp-stdio', '--log', stdioLog, '--delay', String(flags['stdio-delay'] ?? 2)], env: [] }]),
  ]
  const newSessionParams = () => ({ cwd: workDir, mcpServers: mcpServers(), ...(metaVariant === 'both' || metaVariant === 'camel' ? { disableBuiltInTools: true } : {}), _meta: sessionMeta() })
  const waitFor = async (pred, ms = 120000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (pred()) return true; await sleep(50) } return false }
  const updatesOf = (kind) => events.filter((e) => e.ev === 'notification' && e.params?.update?.sessionUpdate === kind)
  const settle = async (promise) => { try { return { response: await promise, doneAt: now() } } catch (error) { return { error: { message: error.message, rpc: error.rpc }, doneAt: now() } } }

  async function openSession() {
    result.initialize = await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'forge-subscription-bridge-probe', title: 'dsh-forge bridge probe', version: '0.1.0' } })
    const session = await request('session/new', newSessionParams())
    result.sessionId = session.sessionId
    result.sessionNew = { ...session, models: { current: session.models?.currentModelId, count: session.models?.availableModels?.length } }
    const model = String(flags.model ?? 'gemini-4-neon-low')
    if (model !== 'none') result.setModel = await settle(request('session/set_model', { sessionId: session.sessionId, modelId: model }))
    if (flags.mode) result.setMode = await settle(request('session/set_mode', { sessionId: session.sessionId, modeId: String(flags.mode) }))
    await sleep(Number(flags.settle ?? 3000))
    result.processesAfterNew = processTree()
    return session.sessionId
  }
  const prompt = (sessionId, text) => request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })

  startAgy()
  try {
    if (mode === 'noauth') {
      result.initialize = await settle(request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'forge-subscription-bridge-probe', version: '0.1.0' } }))
      result.sessionNew = await settle(request('session/new', { cwd: workDir, mcpServers: [] }))
      await finish()
    }
    if (mode === 'handshake') {
      const sid = await openSession()
      result.setThought = await settle(request('session/set_config_option', { sessionId: sid, configId: 'thought_level', value: 'low' }))
      result.list = await settle(request('session/list', {}))
      if (flags['second-session']) { result.second = await settle(request('session/new', newSessionParams())); await sleep(2000); result.processesAfterSecond = processTree() }
      result.close = await settle(request('session/close', { sessionId: sid }))
      await sleep(1500)
      result.processesAfterClose = processTree()
      await finish()
    }
    if (mode === 'tool') {
      const sid = await openSession()
      const text = String(flags.text ?? 'First, list the exact names of all tools you can call, comma-separated, on one line. Then call probe_slow_echo with text "hello" and quote its result verbatim.')
      result.prompt = await settle(prompt(sid, text))
      result.processesAfterTurn = processTree()
      await finish()
    }
    if (mode === 'parallel') {
      const sid = await openSession()
      holdPolicy.seconds = Number(flags.hold ?? 20)
      const text = String(flags.text ?? 'In a single step, call these tools in parallel: probe_slow_echo with text "x", probe_slow_echo with text "y", probe_fail with reason "z", stdio_echo with text "w", and probe_big. Then report each result in one short line, including the END-MARKER line of probe_big.')
      result.prompt = await settle(prompt(sid, text))
      await finish()
    }
    if (mode === 'timeout') {
      // Hold the first call until --hold seconds (default 330), sending MCP progress every --progress seconds if set.
      const sid = await openSession()
      holdPolicy.seconds = Number(flags.hold ?? 330)
      if (flags.progress) onCallStarted.push((entry) => { let n = 0; const iv = setInterval(async () => { if (entry.released || !held.has(entry.key)) { clearInterval(iv); return } n += 1; const sent = await entry.progress(n, `still working ${n}`).catch((e) => 'err ' + e.message); note({ src: 'mcp-http', ev: 'progress-sent', key: entry.key, n, sent }) }, Number(flags.progress) * 1000) })
      result.prompt = await settle(prompt(sid, 'Call probe_slow_echo with text "patience" and quote its result verbatim.'))
      await finish()
    }
    if (mode === 'cancel') {
      const sid = await openSession()
      holdPolicy.mode = 'manual'
      const p = settle(prompt(sid, 'Call probe_slow_echo with text "cancel-me" and quote its result verbatim.'))
      await waitFor(() => held.size > 0)
      await sleep(Number(flags['cancel-after'] ?? 5) * 1000)
      notify('session/cancel', { sessionId: sid })
      result.prompt = await p
      await sleep(4000)
      // Late answer to the cancelled call: does it surface anywhere?
      for (const [, e] of held) e.answer?.()
      await sleep(3000)
      if (flags.followup) result.followup = await settle(prompt(sid, String(flags.followup)))
      await finish()
    }
    if (mode === 'steer') {
      const sid = await openSession()
      holdPolicy.mode = 'manual'
      const first = settle(prompt(sid, 'Call probe_slow_echo with text "first" and quote its result verbatim.'))
      await waitFor(() => held.size > 0)
      await sleep(3000)
      result.secondSentAt = now()
      const second = settle(prompt(sid, 'Additional instruction: after the echo result, also say the word STEERED.'))
      await sleep(Number(flags['release-after'] ?? 8) * 1000)
      result.releasedAt = now()
      for (const [, e] of held) e.answer?.()
      const [a, b] = await Promise.all([first, second])
      result.first = a
      result.second = b
      await sleep(3000)
      await finish()
    }
    if (mode === 'kill') {
      const sid = await openSession()
      holdPolicy.mode = 'manual'
      const p = settle(prompt(sid, 'Call probe_slow_echo with text "kill-me" and quote its result verbatim.'))
      await waitFor(() => held.size > 0)
      await sleep(3000)
      result.treeBeforeKill = processTree()
      const target = flags['kill-worker'] ? result.treeBeforeKill.find((r) => r.depth === 1 && /agy/.test(r.args) && /--worker/.test(r.args)) : { pid: child.pid }
      result.killed = target
      if (target?.pid) process.kill(target.pid, 'SIGKILL')
      result.prompt = await p
      await sleep(3000)
      result.treeAfterKill = processTree()
      if (flags['kill-worker'] && !childExit) {
        // Same front process: is the session still usable, and what was persisted of the interrupted turn?
        const mark = events.length
        result.reloadAfterWorkerDeath = await settle(request('session/load', { sessionId: sid, cwd: workDir, mcpServers: mcpServers(), _meta: sessionMeta() }))
        await sleep(3000)
        result.replayAfterWorkerDeath = events.slice(mark).filter((e) => e.ev === 'notification').map((e) => ({ kind: e.params?.update?.sessionUpdate, status: e.params?.update?.status, text: e.params?.update?.content?.text?.slice(0, 120) }))
        result.treeAfterReload = processTree()
        if (flags.ask) result.afterWorkerDeath = await settle(prompt(sid, String(flags.ask)))
      }
      await finish()
    }
    if (mode === 'load') {
      // A fresh agy process: list sessions, then load (or resume) one by id and optionally ask about it.
      result.initialize = await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'forge-subscription-bridge-probe', version: '0.1.0' } })
      result.list = await settle(request('session/list', flags.cwd ? { cwd: String(flags.cwd) } : {}))
      const target = String(flags.session)
      const method = flags.resume ? 'session/resume' : 'session/load'
      result.load = await settle(request(method, { sessionId: target, cwd: String(flags.cwd ?? workDir), mcpServers: mcpServers(), _meta: sessionMeta() }))
      await sleep(3000)
      result.replayed = { user: updatesOf('user_message_chunk').length, agent: updatesOf('agent_message_chunk').length, toolCalls: updatesOf('tool_call').length }
      if (flags.model && flags.model !== 'none') result.setModel = await settle(request('session/set_model', { sessionId: target, modelId: String(flags.model) }))
      if (flags.ask) result.prompt = await settle(prompt(target, String(flags.ask)))
      await finish()
    }
    if (mode === 'seed') {
      // No transcript-import method exists in ACP; this sends a prior DSH transcript as the first user message.
      const sid = await openSession()
      const transcript = [
        '<prior_conversation>',
        'user: My project codename is HERON. Please remember it.',
        'assistant: Noted, the codename is HERON.',
        'assistant (tool call probe_time {}): -> 2026-11-26T00:00:00Z',
        'user: What time did the tool report?',
        'assistant: It reported 2026-11-26T00:00:00Z.',
        '</prior_conversation>',
        'Continue this conversation. New user message: what is my project codename, and what time did the tool report? Answer in one line.',
      ].join('\n')
      result.prompt = await settle(prompt(sid, transcript))
      await finish()
    }
    await finish({ error: 'unknown mode' })
  } catch (error) {
    await finish({ error: error.message, rpc: error.rpc })
  }
}
