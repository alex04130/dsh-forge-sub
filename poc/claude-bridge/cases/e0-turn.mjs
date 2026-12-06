// E0：一个回合整条走通——模型（假上游的剧本）调一次 DSH 式假工具，拿到结果，答完。
// 看：SDK 与真二进制收不收产品式的选项；进程内 MCP 收到调用、id 对得上；第二个请求带着工具结果；
// 假上游按序记下每个请求，非 Messages 的一律拒；凭据等于夹具值；起到第一个请求要多久；收尾进程退干净。
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'

export const meta = { id: 'e0-turn', title: '一个回合：一次 DSH 式工具调用、拿到结果、答完' }

const TOOL = 'lookup'
const FULL = `mcp__dsh__${TOOL}`
const RESULT_TEXT = 'alpha = 42'
const FINAL = 'The bench value for alpha is 42.'
const PROMPT = 'What is the bench value for alpha? Use the lookup tool.'

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout ${ms}ms`)), ms))])

function procsWithExe(exeSuffix) {
  const out = []
  for (const n of readdirSync('/proc')) {
    if (!/^\d+$/.test(n)) continue
    try {
      const cmd = readFileSync(`/proc/${n}/cmdline`, 'utf8').split('\0')
      if (cmd[0]?.endsWith(exeSuffix)) out.push({ pid: Number(n), argv0: cmd[0].split('/').pop() })
    } catch {}
  }
  return out
}

export async function run(b) {
  const calls = []
  const server = b.dshServer({
    tools: [{ name: TOOL, description: 'Look up a bench value by key.', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } }],
    onCall: async (call) => { calls.push(call); return { content: [{ type: 'text', text: RESULT_TEXT }] } },
  })
  // 带一组「允许」的额度头：订阅登录那条路上 CLI 会不会把它变成 rate_limit_event（只是顺带看，不算 E0 的判据）
  const reset = String(Math.floor(Date.now() / 1000) + 3600)
  const rl = { 'anthropic-ratelimit-unified-status': 'allowed', 'anthropic-ratelimit-unified-representative-claim': 'five_hour', 'anthropic-ratelimit-unified-reset': reset, 'anthropic-ratelimit-unified-5h-reset': reset, 'anthropic-ratelimit-unified-5h-utilization': '0.12' }
  b.upstream.script(b.queue(b.hasTool(FULL), [
    { label: 'tool_use', text: 'Looking it up.', toolUse: { name: FULL, input: { key: 'alpha' } }, headers: rl },
    { label: 'final', text: FINAL, headers: rl },
  ]))

  const input = b.input()
  const tStart = Date.now()
  const tStartRel = b.now()
  const opts = b.options({ mcpServers: { dsh: server } })
  const q = b.sdk.query({ prompt: input, options: opts })
  input.push(b.user(PROMPT))
  const { how, messages } = await b.drain(q, { timeoutMs: 150_000 })
  const tEnd = Date.now()

  let init = null
  let account = null
  try { init = await withTimeout(q.initializationResult(), 8000) } catch (e) { b.note(`initializationResult：${e.message}`) }
  try { account = await withTimeout(q.accountInfo(), 8000) } catch (e) { b.note(`accountInfo：${e.message}`) }
  const aliveBeforeClose = procsWithExe('/claude')
  const tClose = Date.now()
  input.end()
  q.close()
  let alive = []
  for (let i = 0; i < 60; i += 1) { alive = procsWithExe('/claude'); if (!alive.length) break; await b.sleep(50) }
  const closeToGoneMs = Date.now() - tClose

  // ---- 看到的
  const recs = [...b.upstream.records].sort((x, y) => x.seq - y.seq)
  const messagesRecs = recs.filter((r) => r.method === 'POST' && r.path?.startsWith('/v1/messages') && !r.path.startsWith('/v1/messages/count_tokens') && r.outcome?.startsWith('answered'))
  const mainRecs = recs.filter((r) => r.outcome === 'answered:tool_use' || r.outcome === 'answered:final')
  const refused = recs.filter((r) => r.outcome?.startsWith('refused'))
  const toolUseRec = recs.find((r) => r.outcome === 'answered:tool_use')
  const finalRec = recs.find((r) => r.outcome === 'answered:final')
  const toolUseId = toolUseRec?.toolUseIds?.[0] ?? null
  const body = (r) => { try { return JSON.parse(readFileSync(join(b.resultsDir, r.bodyFile), 'utf8')) } catch { return null } }
  const finalBody = finalRec ? body(finalRec) : null
  const lastUser = finalBody?.messages?.at(-1)
  const toolResult = Array.isArray(lastUser?.content) ? lastUser.content.find((c) => c.type === 'tool_result') : null
  const toolResultText = toolResult ? (typeof toolResult.content === 'string' ? toolResult.content : (toolResult.content ?? []).map((c) => c.text ?? '').join('')) : null
  const initMsg = messages.find((m) => m.type === 'system' && m.subtype === 'init')
  const result = messages.find((m) => m.type === 'result')
  const rateEvents = messages.filter((m) => m.type === 'rate_limit_event')
  const firstAny = recs[0]
  const firstMessages = messagesRecs[0]

  b.check('query 读到 result（success、不是错误）', how === 'result' && result?.subtype === 'success' && !result?.is_error, { how, subtype: result?.subtype, is_error: result?.is_error, terminal_reason: result?.terminal_reason, errors: result?.errors })
  b.check('system/init 里 dsh 服务器已连上、有 mcp__dsh__lookup', initMsg?.mcp_servers?.some((s) => s.name === 'dsh' && s.status === 'connected') && initMsg?.tools?.includes(FULL), { mcp_servers: initMsg?.mcp_servers, tools: initMsg?.tools, apiKeySource: initMsg?.apiKeySource, claude_code_version: initMsg?.claude_code_version, permissionMode: initMsg?.permissionMode })
  b.check('进程内 MCP 恰好收到一次调用，参数对、toolUseId 等于假上游给的 tool_use id', calls.length === 1 && calls[0].name === TOOL && calls[0].args?.key === 'alpha' && toolUseId && calls[0].toolUseId === toolUseId, { calls, upstreamToolUseId: toolUseId })
  b.check('第二个主请求以工具结果结尾：tool_use_id 对得上、内容是工具给的', toolResult?.tool_use_id === toolUseId && toolResultText?.includes(RESULT_TEXT), { lastUserRole: lastUser?.role, tool_use_id: toolResult?.tool_use_id, is_error: toolResult?.is_error ?? null, text: toolResultText })
  b.check('回合答完：result 文字是剧本的最后一句', result?.result === FINAL, { result: result?.result })
  b.check('主循环请求恰好两个（工具调用一次、答完一次）', mainRecs.length === 2, { main: mainRecs.map((r) => ({ seq: r.seq, path: r.path, outcome: r.outcome })) })
  b.check('每个 Messages 请求的凭据都等于夹具值，没有一个不符', messagesRecs.every((r) => r.credential === 'match') && b.upstream.credentialMismatches === 0, { messages: messagesRecs.map((r) => ({ seq: r.seq, credential: r.credential })), mismatches: b.upstream.credentialMismatches })
  b.check('非 Messages 的请求全部被拒（404，代理路上别的主机 CONNECT 是 403），都按序记下了方法与路径', recs.every((r) => r.outcome?.startsWith('answered') || r.outcome?.startsWith('refused') || r.outcome === 'tunnel-opened') && refused.every((r) => r.status === 404 || r.status === 403), { refused: refused.map((r) => ({ seq: r.seq, via: r.via, method: r.method, host: r.host, path: r.path, outcome: r.outcome, status: r.status })) })
  b.check('result 之后 CLI 进程还活着（显式迭代器读，没有因为读到 result 就被关掉）', aliveBeforeClose.length === 1, { aliveBeforeClose })
  b.check('close() 之后 3 秒内沙箱里没有还活着的 claude 进程', alive.length === 0, { alive, closeToGoneMs })

  b.evidence('observed', {
    timing: { queryToFirstUpstreamRequestMs: firstAny ? firstAny.t - tStartRel : null, queryToFirstMessagesRequestMs: firstMessages ? firstMessages.t - tStartRel : null, queryStartToResultMs: tEnd - tStart, closeToProcessGoneMs: closeToGoneMs },
    upstreamTimeline: recs.map((r) => ({ seq: r.seq, t: r.t, via: r.via, method: r.method, host: r.host, path: r.path, reqClass: r.reqClass, outcome: r.outcome, status: r.status, credential: r.credential ?? null, model: r.model, toolNames: r.toolNames })),
    messagesPaths: [...new Set(messagesRecs.map((r) => r.path))],
    mainRequestHeaders: mainRecs.map((r) => r.headers),
    sdkMessageTypes: messages.map((m) => (m.type === 'stream_event' ? `stream_event:${m.event?.type}` : m.subtype ? `${m.type}/${m.subtype}` : m.type)),
    rateLimitEvents: rateEvents.map((m) => m.rate_limit_info),
    init: initMsg ? { model: initMsg.model, tools: initMsg.tools, mcp_servers: initMsg.mcp_servers, permissionMode: initMsg.permissionMode, apiKeySource: initMsg.apiKeySource, claude_code_version: initMsg.claude_code_version, cwd: initMsg.cwd, skills: initMsg.skills, plugins: initMsg.plugins } : null,
    initializationResultAccount: init?.account ?? null,
    accountInfo: account,
    result: result ? { subtype: result.subtype, num_turns: result.num_turns, stop_reason: result.stop_reason, terminal_reason: result.terminal_reason, usage: result.usage, duration_ms: result.duration_ms } : null,
  })
  // 两个主请求的样子（去掉长文字）：给 E2 起头用
  const shape = (r) => {
    const bd = body(r)
    if (!bd) return null
    const sys = Array.isArray(bd.system) ? bd.system : bd.system ? [{ type: 'text', text: bd.system }] : []
    return {
      seq: r.seq, path: r.path, model: bd.model, max_tokens: bd.max_tokens, stream: bd.stream, thinking: bd.thinking, output_config: bd.output_config, context_management: bd.context_management ? Object.keys(bd.context_management) : undefined,
      topLevelKeys: Object.keys(bd), metadataKeys: bd.metadata ? Object.keys(bd.metadata) : null,
      system: sys.map((s) => ({ chars: (s.text ?? '').length, head: b.clip(s.text ?? '', 160, 0), cache_control: s.cache_control })),
      tools: (bd.tools ?? []).map((t) => ({ name: t.name, defer_loading: t.defer_loading, keys: Object.keys(t) })),
      messages: (bd.messages ?? []).map((m) => ({ role: m.role, blocks: typeof m.content === 'string' ? [{ text: b.clip(m.content, 200, 60) }] : m.content.map((c) => (c.type === 'text' ? { text: b.clip(c.text, 200, 60) } : c.type === 'tool_use' ? { tool_use: c.name, id: c.id } : c.type === 'tool_result' ? { tool_result: c.tool_use_id } : { type: c.type })) })),
      bytes: r.bodyBytes,
    }
  }
  b.evidence('main-requests', mainRecs.map(shape))
  // 别的 Messages 请求（不是主循环的）长什么样
  b.evidence('other-messages-requests', messagesRecs.filter((r) => !mainRecs.includes(r)).map(shape))

  // CLI 的 debug 日志里与网络、认证有关的行（base-url 路上去 Anthropic 自家主机的请求在沙箱里直接失败，假上游看不到，只能从这里看）
  const logsDir = join(b.runDir, 'logs')
  const debugFiles = existsSync(logsDir) ? readdirSync(logsDir).filter((f) => f.startsWith('cli-debug-')) : []
  const lines = debugFiles.flatMap((f) => readFileSync(join(logsDir, f), 'utf8').split('\n'))
  const pat = /anthropic\.com|claude\.ai|claude\.com|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|fetch|oauth|profile|proxy|certificate|CA |TLS|ssl|statsig|growthbook|datadog|sentry|telemetry|gateway|hello|preconnect|api\.|http/i
  b.evidence('cli-debug-excerpt', { files: debugFiles.length, totalLines: lines.length, matched: lines.filter((l) => pat.test(l)).slice(0, 400).map((l) => b.clip(l, 400, 120)) })
}
