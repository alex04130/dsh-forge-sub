// 沙箱里跑的那一半：先证明隔离，再起假上游、载入 SDK、跑一个 case。由 run.mjs 在 bwrap 里起，不要直接运行。
// 配置从 BENCH_CONFIG 指的 JSON 读（run.mjs 写的，在运行目录里）。
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { preflight } from './preflight.mjs'
import { createUpstream, queue, hasTool } from './upstream.mjs'
import { makeScrubber, clip as rawClip } from './sanitize.mjs'

const cfg = JSON.parse(readFileSync(process.env.BENCH_CONFIG, 'utf8'))
const results = cfg.resultsDir
mkdirSync(results, { recursive: true })
const t0 = Date.now()
const scrub = makeScrubber([[cfg.runDir, '<run>'], [cfg.ownerHome, '<owner-home>'], [cfg.sdkDir, '<sdk>'], [cfg.credential.value, '<fixture-credential>']])
/** 先去掉布局与凭据值再截断，免得截断把路径切成半截、换不掉。 */
const clip = (s, head, tail) => rawClip(typeof s === 'string' ? scrub(s) : s, head, tail)
const write = (name, data) => writeFileSync(join(results, name), JSON.stringify(scrub(data), null, 2) + '\n')
const logLine = (file, data) => appendFileSync(join(results, file), JSON.stringify(scrub({ t: Date.now() - t0, ...data })) + '\n')

const checks = []
const iterators = new WeakMap()
const notes = []
let explicitVerdict = null

async function main() {
  const pf = await preflight({ covers: cfg.covers, ownerHome: cfg.ownerHome, ownerDshHome: cfg.ownerDshHome, runDir: cfg.runDir })
  write('preflight.json', { at: new Date().toISOString(), ...pf })
  if (!pf.ok) return finish('not-run', '隔离证明不成立，没有起二进制')
  if (cfg.preflightOnly) return finish('not-run', '只做了隔离证明（--preflight-only），没有起二进制')

  const tls = cfg.way === 'proxy' ? { key: readFileSync(cfg.tls.key), cert: readFileSync(cfg.tls.cert) } : undefined
  const upstream = createUpstream({ way: cfg.way, port: cfg.port, resultsDir: results, credential: cfg.credential, tls, t0 })
  await upstream.listen()

  const sdk = await import(pathToFileURL(join(cfg.sdkDir, 'sdk.mjs')).href)
  const { Server } = await import(pathToFileURL(join(cfg.mcpSdkDir, 'dist/esm/server/index.js')).href)
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import(pathToFileURL(join(cfg.mcpSdkDir, 'dist/esm/types.js')).href)
  const caseMod = await import(pathToFileURL(cfg.casePath).href)

  let configDirs = 0
  let cwds = 0
  const b = {
    config: { way: cfg.way, cred: cfg.credential.kind, port: cfg.port, model: cfg.model, label: cfg.label },
    /** --args 给的 JSON（缺省 {}） */
    args: cfg.caseArgs ?? {},
    /** 本目录 fixtures/ 在运行目录里的副本（没有 fixtures/ 时是 null） */
    fixturesDir: cfg.fixturesDir ?? null,
    runDir: cfg.runDir,
    resultsDir: results,
    upstream,
    queue,
    hasTool,
    sdk,
    scrub,
    clip,
    /** 每次一个新的空 CLAUDE_CONFIG_DIR（运行目录里）。 */
    newConfigDir() { const d = join(cfg.runDir, 'claude-config', String(++configDirs)); mkdirSync(d, { recursive: true }); return d },
    /** 每次一个新的空工作目录（运行目录里）。 */
    newCwd() { const d = join(cfg.runDir, 'runtime-cwd', String(++cwds)); mkdirSync(d, { recursive: true }); return d },
    /** 子进程环境：从零拼，不继承这个进程的环境。way、凭据、台子的固定项都在这里；extra 覆盖（值为 undefined 的键删掉）。 */
    childEnv(extra = {}, configDir = b.newConfigDir()) {
      const env = {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        LANG: process.env.LANG ?? 'C.UTF-8',
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
        XDG_DATA_HOME: process.env.XDG_DATA_HOME,
        XDG_STATE_HOME: process.env.XDG_STATE_HOME,
        CLAUDE_CONFIG_DIR: configDir,
        CLAUDE_AGENT_SDK_CLIENT_APP: 'forge-subscription-bench/0.0.0',
        CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1',
        CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING: '1',
        // 3.3 表里产品要设的几项（后面的实验按需覆盖）
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
        CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0',
        CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: '1',
        MAX_MCP_OUTPUT_TOKENS: '200000',
        ...(cfg.way === 'base-url'
          ? { ANTHROPIC_BASE_URL: `http://127.0.0.1:${cfg.port}` }
          : { HTTPS_PROXY: `http://127.0.0.1:${cfg.port}`, NODE_EXTRA_CA_CERTS: cfg.tls.ca }),
        ...(cfg.credential.kind === 'oauth' ? { CLAUDE_CODE_OAUTH_TOKEN: cfg.credential.value } : { ANTHROPIC_API_KEY: cfg.credential.value }),
      }
      for (const [k, v] of Object.entries(extra)) if (v === undefined) delete env[k]; else env[k] = v
      return env
    },
    /** DSH 式的进程内 MCP 服务器：低层 Server，工具参数是 JSON Schema（G15）。onCall({name, args, toolUseId}, extra) → MCP 结果。 */
    dshServer({ name = 'dsh', tools, onCall, timeout }) {
      const server = new Server({ name, version: '0.0.0' }, { capabilities: { tools: {} } })
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters, annotations: { readOnlyHint: t.readOnly ?? true }, _meta: { 'anthropic/alwaysLoad': true, 'anthropic/maxResultSizeChars': 500000 } })),
      }))
      server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
        const call = { name: req.params.name, args: req.params.arguments, toolUseId: req.params._meta?.['claudecode/toolUseId'] ?? null }
        logLine('events.jsonl', { event: 'mcp-call', call })
        const out = await onCall(call, extra)
        logLine('events.jsonl', { event: 'mcp-answered', name: call.name, toolUseId: call.toolUseId })
        return out
      })
      return { type: 'sdk', name, instance: server, ...(timeout ? { timeout } : {}) }
    },
    /** 产品式的 query 选项（3.3 与 MB §3.1 的骨架）；over 覆盖同名键，over.env 与 over.settings 合并。 */
    options(over = {}) {
      const { env: envOver, settings: settingsOver, configDir, ...rest } = over
      return {
        cwd: b.newCwd(),
        env: b.childEnv(envOver, configDir),
        model: cfg.model,
        thinking: { type: 'adaptive', display: 'summarized' },
        tools: [],
        settingSources: [],
        skills: [],
        strictMcpConfig: true,
        permissionMode: 'default',
        includePartialMessages: true,
        systemPrompt: { type: 'custom', prompt: 'You are the forge bench model. Use the tools you are given.', snapshot: false },
        title: 'forge bench',
        settings: { autoCompactEnabled: false, autoMemoryEnabled: false, switchModelsOnFlag: false, autoContinueAtUsageLimit: false, ...(settingsOver ?? {}) },
        canUseTool: async (toolName, input) => {
          const ok = /^mcp__dsh__/.test(toolName)
          logLine('events.jsonl', { event: 'canUseTool', toolName, decision: ok ? 'allow' : 'deny' })
          return ok ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'only mcp__dsh__* tools are allowed' }
        },
        stderr: (line) => logLine('cli-stderr.jsonl', { line: clip(String(line), 600, 200) }),
        ...(cfg.debugFile ? { debugFile: join(cfg.runDir, 'logs', `cli-debug-${randomUUID().slice(0, 8)}.log`) } : {}),
        ...rest,
      }
    },
    /** 长驻输入（AsyncIterable<SDKUserMessage>）。 */
    input() {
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
    },
    user(content, extra = {}) { return { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, uuid: randomUUID(), ...extra } },
    /**
     * 读一个 query，直到 result（untilResult）、迭代器结束或超时。用显式迭代器读（MB §6.2）：不用 for await，
     * 因为跳出 for await 会调 return()，SDK 就把 CLI 关掉了。同一个 query 可以多次 drain（多回合），超时没读到的那一条留给下一次。
     * 每条 SDK 消息记进 sdk-messages.jsonl。
     */
    async drain(q, { untilResult = true, timeoutMs = 120_000, onMessage } = {}) {
      let state = iterators.get(q)
      if (!state) { state = { it: q[Symbol.asyncIterator](), pending: null }; iterators.set(q, state) }
      const messages = []
      const TIMEOUT = Symbol('timeout')
      let timer
      const timeout = new Promise((r) => { timer = setTimeout(() => r(TIMEOUT), timeoutMs) })
      try {
        for (;;) {
          state.pending ??= state.it.next()
          const r = await Promise.race([state.pending, timeout])
          if (r === TIMEOUT) return { how: 'timeout', messages }
          state.pending = null
          if (r.done) return { how: 'iterator-ended', messages }
          const m = r.value
          messages.push(m)
          logLine('sdk-messages.jsonl', summarize(m))
          if (onMessage && (await onMessage(m)) === 'stop') return { how: 'stopped', messages }
          if (untilResult && m.type === 'result') return { how: 'result', messages }
        }
      } catch (e) {
        state.pending = null
        logLine('sdk-messages.jsonl', { type: 'iterator-threw', error: clip(String(e?.message ?? e), 800, 200) })
        return { how: 'threw', messages }
      } finally { clearTimeout(timer) }
    },
    check(name, ok, details) { checks.push({ name, ok: Boolean(ok), details: scrub(details) }); return Boolean(ok) },
    note(text) { notes.push(scrub(text)) },
    evidence(name, data) { write(`${name}.json`, data) },
    verdict(v, why) { explicitVerdict = { verdict: v, why } },
    log(...a) { logLine('events.jsonl', { event: 'log', text: a.map(String).join(' ') }) },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    /** 与假上游记录里的 t 同一个零点（毫秒）。 */
    now: () => Date.now() - t0,
  }

  const timeoutMs = cfg.caseTimeoutMs
  let caseTimer
  try {
    await Promise.race([
      caseMod.run(b),
      new Promise((_, rej) => { caseTimer = setTimeout(() => rej(new Error(`case 超时（${timeoutMs} ms）`)), timeoutMs) }),
    ])
  } catch (e) {
    notes.push(scrub(`case 抛错：${e?.stack ?? e}`))
    if (!explicitVerdict) explicitVerdict = { verdict: 'not-run', why: scrub(String(e?.message ?? e)) }
  } finally {
    clearTimeout(caseTimer)
    await upstream.close().catch(() => {})
  }
  write('upstream-records.json', [...upstream.records].sort((a, b2) => a.seq - b2.seq))
  // 运行目录里 CLI 写下的东西（只列名字），给后面的实验参考
  const configRoot = join(cfg.runDir, 'claude-config')
  write('config-dirs.json', existsSync(configRoot) ? listTree(configRoot, 4) : null)
  return finish(explicitVerdict?.verdict, explicitVerdict?.why)
}

function listTree(dir, depth) {
  const out = []
  const walk = (d, rel, n) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      out.push(e.isDirectory() ? `${r}/` : r)
      if (e.isDirectory() && n > 1) walk(join(d, e.name), r, n - 1)
    }
  }
  walk(dir, '', depth)
  return out
}

function summarize(m) {
  const base = { type: m.type, subtype: m.subtype }
  if (m.type === 'stream_event') {
    const ev = m.event ?? {}
    return { ...base, event: ev.type, index: ev.index, block: ev.content_block?.type, delta: ev.delta?.type, stop_reason: ev.delta?.stop_reason }
  }
  if (m.type === 'system' && m.subtype === 'init') {
    return { ...base, model: m.model, tools: m.tools, mcp_servers: m.mcp_servers, permissionMode: m.permissionMode, apiKeySource: m.apiKeySource, claude_code_version: m.claude_code_version, cwd: m.cwd, output_style: m.output_style, skills: m.skills, plugins: m.plugins, slash_commands: m.slash_commands?.length }
  }
  if (m.type === 'assistant') {
    return { ...base, error: m.error, content: (m.message?.content ?? []).map((c) => (c.type === 'text' ? { text: clip(c.text, 300, 80) } : c.type === 'tool_use' ? { tool_use: c.name, id: c.id, input: c.input } : { type: c.type })), model: m.message?.model, stop_reason: m.message?.stop_reason }
  }
  if (m.type === 'user') {
    const content = m.message?.content
    return { ...base, content: Array.isArray(content) ? content.map((c) => (c.type === 'tool_result' ? { tool_result: c.tool_use_id, is_error: c.is_error, content: clip(JSON.stringify(c.content), 300, 80) } : { type: c.type })) : clip(String(content), 200, 40) }
  }
  if (m.type === 'result') {
    return { ...base, is_error: m.is_error, num_turns: m.num_turns, stop_reason: m.stop_reason, terminal_reason: m.terminal_reason, result: clip(m.result ?? '', 300, 80), usage: m.usage, errors: m.errors, duration_ms: m.duration_ms, duration_api_ms: m.duration_api_ms, api_error_status: m.api_error_status }
  }
  if (m.type === 'rate_limit_event') return { ...base, rate_limit_info: m.rate_limit_info }
  const rest = Object.fromEntries(Object.entries(m).filter(([k]) => !['type', 'subtype', 'uuid', 'session_id'].includes(k)).map(([k, v]) => [k, typeof v === 'string' ? clip(v, 300, 80) : v]))
  return { ...base, ...rest }
}

function finish(verdict, why) {
  const v = verdict ?? (checks.length && checks.every((c) => c.ok) ? 'holds' : checks.length ? 'does-not-hold' : 'not-run')
  write('result.json', { label: cfg.label, way: cfg.way, cred: cfg.credential.kind, verdict: v, why: why ?? null, checks, notes, ms: Date.now() - t0 })
  return v
}

main().then((v) => process.exit(v === 'holds' ? 0 : v === 'does-not-hold' ? 2 : 1), (e) => {
  try { writeFileSync(join(results, 'inside-crash.txt'), scrub(String(e?.stack ?? e))) } catch {}
  process.exit(3)
})
