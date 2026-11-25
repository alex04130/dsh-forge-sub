#!/usr/bin/env node
// poc/agy-acp-probe：和官方 `agy acp`（Agent Client Protocol，stdio 上的 JSON-RPC 2.0）对话的探针。
// 登录状态由 agy 自己从应用数据目录里取；这里不读、不传任何 token，initialize 时如实报出自己的名字。
//
//   node poc/agy-acp-probe.mjs handshake                      initialize + session/new（不发消息，不消耗额度）
//   node poc/agy-acp-probe.mjs prompt --text "/usage"         在会话里发一条消息并记录所有更新
//   node poc/agy-acp-probe.mjs steer                          回合进行中再发一条消息，看它怎么处理
//
// 可选：--app-data-dir <名字>（相对 ~/.gemini 的另一个账号目录）、--model <id>、--timeout <秒>
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const [mode = 'handshake', ...rest] = process.argv.slice(2)
const flags = {}
for (let i = 0; i < rest.length; i += 1) {
  if (!rest[i].startsWith('--')) continue
  const next = rest[i + 1]
  if (next === undefined || next.startsWith('--')) flags[rest[i].slice(2)] = true
  else { flags[rest[i].slice(2)] = next; i += 1 }
}

const maskText = (value) => (typeof value === 'string' ? value.replace(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '***@$1') : value)
const redact = (value) => JSON.parse(JSON.stringify(value, (key, v) => (typeof v === 'string' ? (/token|secret|password/i.test(key) && v.length > 12 ? `<已隐去 ${v.length} 字符>` : maskText(v)) : v)))

const args = ['acp', ...(flags['app-data-dir'] ? ['--app-data-dir', String(flags['app-data-dir'])] : [])]
const child = spawn('agy', args, { stdio: ['pipe', 'pipe', 'pipe'], cwd: flags.cwd ? resolve(String(flags.cwd)) : process.cwd() })
let stderr = ''
child.stderr.on('data', (chunk) => { if (stderr.length < 4000) stderr += chunk })

const startedAt = Date.now()
const pending = new Map()
const log = []
let seq = 0
/** 收到服务端请求（权限询问等）时的应答：一律如实拒绝，探针不放行任何工具。 */
const serverRequests = []
createInterface({ input: child.stdout }).on('line', (line) => {
  let message
  try { message = JSON.parse(line) } catch { log.push({ t: Date.now() - startedAt, nonJson: line.slice(0, 200) }); return }
  if (message.id !== undefined && message.method === undefined) {
    const waiter = pending.get(message.id)
    if (waiter) { pending.delete(message.id); message.error ? waiter.reject(Object.assign(new Error(message.error.message ?? 'rpc error'), { rpc: message.error })) : waiter.resolve(message.result) }
    return
  }
  if (message.id !== undefined) {
    serverRequests.push({ t: Date.now() - startedAt, method: message.method, params: message.params })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'probe does not implement ' + message.method } }) + '\n')
    return
  }
  log.push({ t: Date.now() - startedAt, method: message.method, params: message.params })
})

const request = (method, params) => new Promise((resolvePromise, reject) => {
  const id = ++seq
  pending.set(id, { resolve: resolvePromise, reject })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
})
const timeoutMs = Number(flags.timeout ?? 90) * 1000
const timer = setTimeout(() => { console.error('超时，关闭'); finish({ error: 'timeout' }) }, timeoutMs)

/** 把 session/update 压成一行：类型 + 文本片段。 */
function summarizeUpdates() {
  const out = []
  let text = ''
  for (const entry of log) {
    if (entry.method !== 'session/update') { out.push({ t: entry.t, method: entry.method, keys: entry.params ? Object.keys(entry.params) : [] }); continue }
    const update = entry.params?.update ?? {}
    const kind = update.sessionUpdate
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const piece = update.content?.text ?? ''
      if (kind === 'agent_message_chunk') text += piece
      const last = out[out.length - 1]
      if (last && last.kind === kind) { last.chunks += 1; last.tEnd = entry.t; continue }
      out.push({ t: entry.t, kind, chunks: 1 })
      continue
    }
    if (kind === 'available_commands_update') { out.push({ t: entry.t, kind, commands: (update.availableCommands ?? []).map((c) => c.name) }); continue }
    out.push({ t: entry.t, kind, update: JSON.stringify(update).slice(0, 600) })
  }
  return { updates: out, text }
}

async function finish(extra) {
  clearTimeout(timer)
  const { updates, text } = summarizeUpdates()
  const out = redact({ mode, args, ...extra, updates, text: text.slice(0, 4000), serverRequests, stderr: stderr.split('\n').filter(Boolean).slice(0, 12) })
  await mkdir(join(HERE, 'out'), { recursive: true })
  const file = join(HERE, 'out', `agy-acp-${mode}${flags.tag ? '-' + flags.tag : ''}.json`)
  await writeFile(file, JSON.stringify(out, null, 2) + '\n')
  console.log(JSON.stringify(out, null, 2))
  console.error('\n已写入 ' + file)
  try { child.stdin.end(); child.kill() } catch {}
  process.exit(0)
}

try {
  const init = await request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'forge-subscription', title: 'dsh-forge subscription', version: '0.1.0' },
  })
  const result = { initialize: init }
  let session
  try {
    session = await request('session/new', { cwd: flags.cwd ? resolve(String(flags.cwd)) : process.cwd(), mcpServers: [] })
    result.session = session
  } catch (error) {
    result.sessionError = { message: error.message, rpc: error.rpc }
  }
  if (mode === 'handshake' || !session) {
    // 给异步到达的 available_commands_update 一点时间。
    await new Promise((r) => setTimeout(r, 1500))
    await finish(result)
  }
  const sessionId = session.sessionId
  if (flags.model) {
    try { result.setModel = await request('session/set_model', { sessionId, modelId: String(flags.model) }) } catch (error) { result.setModelError = { message: error.message, rpc: error.rpc } }
  }
  if (mode === 'prompt') {
    const text = String(flags.text ?? '/usage')
    const t0 = Date.now()
    try { result.prompt = { text, response: await request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }), ms: Date.now() - t0 } } catch (error) { result.promptError = { message: error.message, rpc: error.rpc } }
    await finish(result)
  }
  if (mode === 'steer') {
    const first = request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Count from 1 to 60, one number per line, nothing else.' }] })
    // 等第一段输出出现，再发第二条。
    const waitChunk = async () => { for (;;) { if (log.some((e) => e.method === 'session/update' && e.params?.update?.sessionUpdate === 'agent_message_chunk')) return; await new Promise((r) => setTimeout(r, 50)) } }
    await waitChunk()
    result.secondSentAtMs = Date.now() - startedAt
    const second = request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Stop counting. Reply with the single word STEERED.' }] })
    const settle = async (promise) => { const t0 = Date.now(); try { return { response: await promise, atMs: t0 - startedAt, doneMs: Date.now() - startedAt } } catch (error) { return { error: { message: error.message, rpc: error.rpc }, doneMs: Date.now() - startedAt } } }
    const [a, b] = await Promise.all([settle(first), settle(second)])
    result.first = a
    result.second = b
    await finish(result)
  }
  await finish(result)
} catch (error) {
  await finish({ error: error.message, rpc: error.rpc })
}
