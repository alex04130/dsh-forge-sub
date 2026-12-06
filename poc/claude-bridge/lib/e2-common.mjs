// E2 的几个 case 共用的帮手（沙箱里由 case 用动态 import 载入：import(new URL('./lib/e2-common.mjs', import.meta.url))）。
// 只用 Node 自带的模块；SDK、MCP SDK 的位置从 BENCH_CONFIG 读（与 inside.mjs 同一份配置）。
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'

const cfg = JSON.parse(readFileSync(process.env.BENCH_CONFIG, 'utf8'))
export const bytes = (v) => Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v ?? null))

/** SDK 包里写的二进制版本（种子行的 version 用它）。 */
export const claudeCodeVersion = () => JSON.parse(readFileSync(join(cfg.sdkDir, 'package.json'), 'utf8')).claudeCodeVersion

/**
 * 种子行（CLI 转写的内部行格式），照 POC/bridge-claude-v2.mjs 的 rowFactory 与 E0 里 CLI 自己写的行。
 * 时间戳一律当前时刻（续跑有时限）。助手行的 model 缺省写一个外家模型名（MB §3.1：「外家模型名实测可收」）。
 */
export function rowFactory(sessionId, cwd, version) {
  let parent = null
  let n = 0
  const base = () => ({ parentUuid: parent, isSidechain: false, uuid: randomUUID(), timestamp: new Date().toISOString(), userType: 'external', entrypoint: 'sdk-ts', cwd, sessionId, version })
  const push = (row) => { parent = row.uuid; return row }
  return {
    user: (content) => push({ type: 'user', ...base(), message: { role: 'user', content } }),
    assistant: (content, { model = 'deepseek-v4-flash', stop = 'end_turn' } = {}) => push({
      type: 'assistant', ...base(),
      message: { id: `msg_seed_${String(++n).padStart(4, '0')}`, type: 'message', role: 'assistant', model, content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    }),
    /** 一个工具结果一行（MB §3.1「每个工具结果 → 各自一行 user tool_result」）。 */
    result: (toolUseId, text, sourceUuid, extraBlocks = []) => push({
      type: 'user', ...base(), ...(sourceUuid ? { sourceToolAssistantUUID: sourceUuid } : {}), toolUseResult: [{ type: 'text', text }],
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: [{ type: 'text', text }] }, ...extraBlocks] },
    }),
  }
}

/** G17 乙：种子写进 <configDir>/projects/<projectDirName>/<sessionId>.jsonl，起进程时设 CLAUDE_CODE_PROJECT_DIR_NAME 并 resume 它。 */
export function writeSeed(configDir, projectDirName, sessionId, rows) {
  const dir = join(configDir, 'projects', projectDirName)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${sessionId}.jsonl`)
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  return file
}

/** 转写文件里的全部行（只看本运行目录里的夹具账号目录）。 */
export function transcriptRows(configDir, projectDirName, sessionId) {
  const file = join(configDir, 'projects', projectDirName, `${sessionId}.jsonl`)
  if (!existsSync(file)) return null
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return { unparsable: l.slice(0, 200) } } })
}

export function listDir(dir) {
  if (!existsSync(dir)) return null
  const out = []
  const walk = (d, rel) => { for (const e of readdirSync(d, { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; out.push(e.isDirectory() ? `${r}/` : r); if (e.isDirectory()) walk(join(d, e.name), r) } }
  walk(dir, '')
  return out
}

/** 假上游记下的请求体（运行目录 results/bodies/，不进 --save）。 */
export function bodyOf(b, rec) {
  if (!rec?.bodyFile) return null
  try { return JSON.parse(readFileSync(join(b.resultsDir, rec.bodyFile), 'utf8')) } catch { return null }
}

/** Messages 请求；主循环的 Messages 请求（CLI 给每个主请求带 x-claude-code-request-class: main）。 */
export const isMessages = (r) => r.method === 'POST' && /^\/v1\/messages(\?|$)/.test(r.path ?? '') && r.bodyFile
export const isMain = (r) => isMessages(r) && r.reqClass === 'main'

/** MCP SDK 的 ListTools 请求 schema：做「工具不带 _meta」的对照时，用它把 b.dshServer 的 tools/list 换掉。 */
export async function mcpTypes() {
  return import(pathToFileURL(join(cfg.mcpSdkDir, 'dist/esm/types.js')).href)
}

/**
 * 一块文字的来历。CLI 加的上下文有两种装法（E2 看到的）：4.6 一族放在第一条 user 前面的几个 <system-reminder> 里；
 * 5.5 一族放进一条 role:'system' 的会话中途消息里（一块文字，环境、模型名、日期连在一起）。按内容分类，known 是 DSH 给的文字。
 */
export function classifyText(text, known = []) {
  const t = String(text ?? '')
  if (known.some((k) => k === t || k.trim() === t.trim())) return 'dsh'
  if (/The user sent a new message while you were working/.test(t)) return 'cli:mid-turn-wrapper+user-text'
  if (/Continue from where you left off/.test(t)) return 'cli:continue'
  if (/^No response requested\.?$/.test(t.trim())) return 'cli:nrr'
  if (/Output token limit hit/.test(t)) return 'cli:max-tokens-recovery'
  if (/# Environment/.test(t)) return /You are powered by the model/.test(t) ? 'cli:environment+model+date' : 'cli:environment'
  if (/You are powered by the model/.test(t)) return 'cli:model'
  if (/<total_tokens>/.test(t)) return 'cli:total_tokens'
  if (/Today's date is/.test(t)) return 'cli:date'
  if (t.startsWith('<system-reminder>')) return 'cli:other-reminder'
  return 'other'
}

/** 工具表：名字、哪些 defer_loading、哪些不是 DSH 的、每个工具的键。 */
export function toolsOf(body) {
  const tools = Array.isArray(body?.tools) ? body.tools : []
  return {
    count: tools.length,
    jsonBytes: bytes(tools),
    names: tools.map((t) => t.name ?? t.type),
    deferLoading: tools.filter((t) => t.defer_loading).map((t) => t.name ?? t.type),
    nonDsh: tools.filter((t) => !/^mcp__dsh__/.test(t.name ?? '')).map((t) => ({ name: t.name ?? t.type, defer_loading: t.defer_loading ?? null, description: t.description ?? null, input_schema: t.input_schema ?? null })),
    dshDeferred: tools.filter((t) => /^mcp__dsh__/.test(t.name ?? '') && t.defer_loading).map((t) => t.name),
    keys: [...new Set(tools.flatMap((t) => Object.keys(t)))],
  }
}

/** 请求体里所有消息块，压平带上消息序号与角色。 */
export const flat = (body) => (body?.messages ?? []).flatMap((m, i) => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content ?? []).map((c) => ({ ...c, mi: i, role: m.role })))
/** 请求体里哪些地方含 needle：顶层文字块，或工具结果里的文字（4.x 一族把挂起中推的 user 折进工具结果里）。system 也查。 */
export function findText(body, needle) {
  const hits = []
  for (const c of flat(body)) {
    if (c.type === 'text' && c.text.includes(needle)) hits.push({ mi: c.mi, role: c.role, in: 'text-block', text: c.text })
    if (c.type === 'tool_result') for (const p of (typeof c.content === 'string' ? [{ type: 'text', text: c.content }] : c.content ?? [])) if (p.type === 'text' && p.text.includes(needle)) hits.push({ mi: c.mi, role: c.role, in: `tool_result(${c.tool_use_id})`, text: p.text })
  }
  for (const [i, s] of (Array.isArray(body?.system) ? body.system : []).entries()) if (String(s.text ?? '').includes(needle)) hits.push({ mi: null, role: 'system-param', in: `system[${i}]`, text: s.text })
  return hits
}
export const textOfResult = (c) => (typeof c.content === 'string' ? c.content : (c.content ?? []).map((p) => p.text ?? '').join(''))

/** 一条请求体的结构与字节：system 各块、工具表、每条消息的每一块（带来历）、其余顶层字段。 */
export function anatomy(body, { known = [], clip = (s) => s, fullCli = true } = {}) {
  if (!body) return null
  const sys = Array.isArray(body.system) ? body.system : body.system ? [{ type: 'text', text: body.system }] : []
  const sysKind = (t, i) => (/^x-anthropic-billing-header:/.test(t) ? 'attribution' : /Claude Agent SDK|You are Claude Code/.test(t) && i <= 2 && t.length < 200 ? 'cli:identity' : 'custom')
  const top = {}
  for (const [k, v] of Object.entries(body)) top[k] = bytes(v)
  return {
    totalJsonBytes: bytes(body),
    topLevelBytes: top,
    system: sys.map((s, i) => ({ kind: sysKind(s.text ?? '', i), textBytes: bytes(s.text ?? ''), cache_control: s.cache_control ?? null, text: sysKind(s.text ?? '', i) === 'custom' ? clip(s.text ?? '', 80, 0) : s.text })),
    tools: toolsOf(body),
    messages: (body.messages ?? []).map((m, mi) => ({
      i: mi, role: m.role,
      extraKeys: Object.fromEntries(Object.entries(m).filter(([k]) => k !== 'role' && k !== 'content')),
      blocks: (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content ?? []).map((c) => {
        if (c.type === 'text') {
          const origin = classifyText(c.text, known)
          return { type: 'text', origin, bytes: bytes(c.text), text: origin.startsWith('cli') && fullCli ? c.text : clip(c.text, 160, 60), cache_control: c.cache_control }
        }
        if (c.type === 'tool_use') return { type: 'tool_use', id: c.id, name: c.name, input: c.input, bytes: bytes(c) }
        if (c.type === 'tool_result') {
          const parts = typeof c.content === 'string' ? [{ type: 'text', text: c.content }] : c.content ?? []
          return { type: 'tool_result', tool_use_id: c.tool_use_id, is_error: c.is_error ?? null, bytes: bytes(c), parts: parts.map((p) => ({ type: p.type, origin: p.type === 'text' ? classifyText(p.text, known) : null, bytes: bytes(p.text ?? p), text: p.type === 'text' ? (classifyText(p.text, known).startsWith('cli') ? p.text : clip(p.text, 120, 40)) : undefined })) }
        }
        if (c.type === 'thinking' || c.type === 'redacted_thinking') return { type: c.type, bytes: bytes(c) }
        return { type: c.type, bytes: bytes(c) }
      }),
    })),
    params: { model: body.model, max_tokens: body.max_tokens, thinking: body.thinking, output_config: body.output_config, context_management: body.context_management, stream: body.stream, metadataKeys: body.metadata ? Object.keys(body.metadata) : null, diagnostics: body.diagnostics ?? null },
  }
}

/** 归属块（system[0]）的字段名与哪些字段每次请求都变（值本身不进证据：cch、cc_prompt_id 是会话指纹）。 */
export function attributionFields(text) {
  if (!/^x-anthropic-billing-header:/.test(String(text ?? ''))) return null
  return String(text).replace(/^x-anthropic-billing-header:\s*/, '').split(';').map((s) => s.trim()).filter(Boolean).map((kv) => {
    const [k, ...v] = kv.split('=')
    const val = v.join('=')
    return { key: k, value: ['cc_version', 'cc_entrypoint', 'cc_turn_origin', 'cc_prompt_index', 'cc_turn_index'].includes(k) ? val : `<${val.length} chars>` }
  })
}

/** 一个 query 的 system/init 与 initialize 的回答里桥关心的几项。 */
export async function initFacts(q, messages, withTimeoutFn = withTimeout) {
  const init = messages.find((m) => m.type === 'system' && m.subtype === 'init')
  let ir = null
  try { ir = await withTimeoutFn(q.initializationResult(), 5000) } catch { /* 记 null */ }
  return {
    init: init ? { permissionMode: init.permissionMode, tools: init.tools, mcp_servers: init.mcp_servers, apiKeySource: init.apiKeySource, model: init.model } : null,
    sdk_mcp_manifests_parked: ir?.sdk_mcp_manifests_parked ?? null,
    mcp_servers_applied: ir?.mcp_servers_applied ?? null,
  }
}

export const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout ${ms}ms`)), ms))])

/** 沙箱里还活着的 claude 进程（argv0 以 /claude 结尾）。沙箱有自己的 PID 空间，看到的只是这次运行起的。 */
export function claudeProcs() {
  const out = []
  for (const n of readdirSync('/proc')) {
    if (!/^\d+$/.test(n)) continue
    try { const cmd = readFileSync(`/proc/${n}/cmdline`, 'utf8').split('\0'); if (cmd[0]?.endsWith('/claude')) out.push(Number(n)) } catch {}
  }
  return out
}

/** close() 之后等 claude 进程都退出（至多 ms），回用时。 */
export async function closeAndWait(q, input, ms = 4000) {
  const t = Date.now()
  try { input?.end() } catch {}
  try { q.close() } catch {}
  while (Date.now() - t < ms) { if (claudeProcs().length === 0) break; await new Promise((r) => setTimeout(r, 40)) }
  return { closeToGoneMs: Date.now() - t, stillAlive: claudeProcs() }
}

/**
 * 给 spawnClaudeCodeProcess 用的起进程函数（官方选项）：照 SDK 给的命令、参数、环境原样起，只把写进 CLI stdin 的
 * 控制帧抄一份交给 onFrame（解析成 JSON 的一行一帧）。只用来看 initialize 帧，计数的那些 C-resume 不用它。
 */
export function teeSpawner(onFrame) {
  return (o) => {
    const child = spawn(o.command, o.args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'] })
    child.stderr.on('data', () => {})
    let buf = ''
    const write = child.stdin.write.bind(child.stdin)
    child.stdin.write = (chunk, ...rest) => {
      try {
        buf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        let i
        while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) { try { onFrame(JSON.parse(line)) } catch { onFrame({ unparsable: line.slice(0, 200) }) } } }
      } catch { /* 只是旁听，不影响写 */ }
      return write(chunk, ...rest)
    }
    return child
  }
}

export { cfg as benchConfig }
