// E3 的几个 case 共用的帮手（沙箱里由 case 用动态 import 载入：import(new URL('./lib/e3-common.mjs', import.meta.url))）。
// 只用 Node 自带的模块。
import { spawn } from 'node:child_process'

/**
 * 给 spawnClaudeCodeProcess 用的起进程函数（官方选项）：照 SDK 给的命令、参数、环境、signal 原样起，只记下子进程，
 * 好在 close() 之后单独等这一个 CLI 退出（同一个沙箱里有几个 query 并行，不能等「全部 claude 进程消失」）。
 */
export function trackingSpawner(holder) {
  return (o) => {
    const child = spawn(o.command, o.args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'], signal: o.signal, windowsHide: true })
    holder.child = child
    holder.pid = child.pid
    holder.exited = null
    child.on('exit', (code, signal) => { holder.exited = { at: Date.now(), code, signal } })
    child.on('error', () => {})
    child.stderr?.on('data', () => {}) // 只为不让管道塞满；debug 日志写在 debugFile 里
    return child
  }
}

/** close() 之后等这一个 CLI 退出（至多 ms），回用时。 */
export async function closeOne(q, input, holder, ms = 6000) {
  const t = Date.now()
  try { input?.end() } catch {}
  try { q.close() } catch {}
  while (Date.now() - t < ms && !holder.exited) await new Promise((r) => setTimeout(r, 25))
  return { closeToExitMs: holder.exited ? holder.exited.at - t : null, exited: holder.exited ? { code: holder.exited.code, signal: holder.exited.signal } : null }
}

/** 一条 SDK 消息的短摘要（带时刻）：时间线与停滞计时要的字段。 */
export function summ(m, t, clip = (s) => s) {
  const o = { t, type: m.type }
  if (m.subtype) o.subtype = m.subtype
  if (m.type === 'stream_event') { o.ev = m.event?.type; if (m.event?.delta?.type) o.delta = m.event.delta.type; if (m.event?.content_block?.type) o.block = m.event.content_block.type }
  else if (m.type === 'system' && m.subtype === 'api_retry') Object.assign(o, { attempt: m.attempt, max_retries: m.max_retries, retry_delay_ms: m.retry_delay_ms, error_status: m.error_status, error: m.error, no_response: m.no_response ?? null })
  else if (m.type === 'assistant') Object.assign(o, { error: m.error ?? null, stop_reason: m.message?.stop_reason ?? null, content: (m.message?.content ?? []).map((c) => (c.type === 'text' ? { text: clip(c.text) } : c.type === 'tool_use' ? { tool_use: c.name, id: c.id } : { type: c.type })) })
  else if (m.type === 'user') { const c = m.message?.content; o.content = Array.isArray(c) ? c.map((x) => (x.type === 'tool_result' ? { tool_result: x.tool_use_id, is_error: x.is_error ?? null, text: clip(typeof x.content === 'string' ? x.content : (x.content ?? []).map((p) => p.text ?? '').join('')) } : { type: x.type, text: x.text ? clip(x.text) : undefined })) : clip(String(c ?? '')); if (m.isReplay) o.isReplay = true; if (m.priority) o.priority = m.priority }
  else if (m.type === 'result') Object.assign(o, { is_error: m.is_error, terminal_reason: m.terminal_reason ?? null, stop_reason: m.stop_reason ?? null, num_turns: m.num_turns, api_error_status: m.api_error_status ?? null, result: clip(m.result ?? ''), errors: m.errors ?? null, duration_ms: m.duration_ms, duration_api_ms: m.duration_api_ms, user_message_uuids: m.user_message_uuids?.length ?? null })
  else if (m.type === 'system' && m.subtype === 'init') Object.assign(o, { model: m.model, tools: m.tools, permissionMode: m.permissionMode })
  else {
    for (const [k, v] of Object.entries(m)) {
      if (['type', 'subtype', 'uuid', 'session_id', 'parent_tool_use_id'].includes(k)) continue
      o[k] = typeof v === 'string' ? clip(v) : v
    }
  }
  return o
}

/**
 * 停滞计时的读法：在 [from, to] 里，相邻两条 SDK 消息之间最长隔了多久，哪些间隔达到 limitMs（桥的停滞计时，缺省 5 分钟）。
 * MB §5.1：桥的计时「流式中 N 分钟没有任何原生事件……`api_retry` 和心跳都算事件」，所以这里任何一条 SDK 消息都算。
 */
export function gaps(msgs, from, to, limitMs = 300_000) {
  const ts = [from, ...msgs.map((m) => m.t).filter((t) => t >= from && t <= to), to].sort((a, b) => a - b)
  let max = { ms: 0, from: null, to: null }
  const over = []
  for (let i = 1; i < ts.length; i += 1) {
    const d = ts[i] - ts[i - 1]
    if (d > max.ms) max = { ms: d, from: ts[i - 1], to: ts[i] }
    if (d >= limitMs) over.push({ from: ts[i - 1], to: ts[i], ms: d, timerWouldFireAt: ts[i - 1] + limitMs })
  }
  return { max, over, count: ts.length - 2 }
}

/** 自己写回答（假上游的 handler 步）用的 SSE 片段。 */
export function sse(res, name, data) {
  if (res.destroyed || res.writableEnded) return false
  try { res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`); return true } catch { return false }
}

export function messageStart(model, id, inputTokens = 100) {
  return { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }
}

/** 一段完整的文字回答（流式）。 */
export function writeTextStream(res, { model, id, text, startAlreadySent = false, blockAlreadyStarted = false, index = 0 }) {
  if (!startAlreadySent) sse(res, 'message_start', messageStart(model, id))
  if (!blockAlreadyStarted) sse(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
  sse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text } })
  sse(res, 'content_block_stop', { type: 'content_block_stop', index })
  sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } })
  sse(res, 'message_stop', { type: 'message_stop' })
  try { res.end() } catch {}
}

/** 非流式回答（CLI 的 non-streaming fallback 发 stream:false 时）。 */
export function writeJsonMessage(res, { model, id, text }) {
  if (res.destroyed || res.writableEnded) return false
  const body = JSON.stringify({ id, type: 'message', role: 'assistant', model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 100, output_tokens: 12, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } })
  try { res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'request-id': `req_bench_${id}` }); res.end(body); return true } catch { return false }
}

/** 等 ms，或连接先被对方关掉（回 'closed'）。 */
export function waitOrClose(res, ms) {
  return new Promise((resolve) => {
    if (res.destroyed) return resolve('closed')
    const timer = setTimeout(() => { res.off?.('close', onClose); resolve('waited') }, ms)
    const onClose = () => { clearTimeout(timer); resolve('closed') }
    res.once('close', onClose)
  })
}
