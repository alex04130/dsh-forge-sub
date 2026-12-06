// E2（N4，G14）：permissionMode 不写、'default'、'dontAsk'+allowedTools 三种（另加 'auto' 作对照）下，
// system/init 报的模式、canUseTool 问不问、CLI 多不多发请求（分类器之类）。每种一个新的 claude 进程，同一个回合：
// 模型（假上游）调一次 mcp__dsh__lookup，拿到结果，答完。
export const meta = { id: 'e2-permission', title: 'E2：permissionMode 三种（加 auto 对照）下的 system/init 与额外请求数' }

const MODES = [
  { name: 'omitted', set: (o) => { delete o.permissionMode } },
  { name: 'default', set: (o) => { o.permissionMode = 'default' } },
  { name: 'dontAsk+allowedTools', set: (o) => { o.permissionMode = 'dontAsk'; o.allowedTools = ['mcp__dsh'] } },
  { name: 'auto (对照)', set: (o) => { o.permissionMode = 'auto' } },
]

export async function run(b) {
  const E = await import(new URL('./lib/e2-common.mjs', import.meta.url))
  const tool = { name: 'lookup', description: 'Look up a bench value by key.', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } }
  const out = {}
  for (const mode of MODES) {
    const calls = []
    const asked = []
    const server = b.dshServer({ tools: [tool], onCall: async (c) => { calls.push(c.toolUseId); return { content: [{ type: 'text', text: 'alpha = 42' }] } } })
    let n = 0
    b.upstream.script((req) => (req.reqClass === 'main' ? (++n === 1 ? { label: 'tool_use', toolUse: { name: 'mcp__dsh__lookup', input: { key: 'alpha' } } } : { label: `main-${n}`, text: 'alpha is 42.' }) : { label: `other:${req.reqClass ?? 'none'}`, text: 'ok' }))
    const before = b.upstream.records.length
    const input = b.input()
    const opts = b.options({ mcpServers: { dsh: server } })
    const baseCanUse = opts.canUseTool
    opts.canUseTool = async (toolName, inp, extra) => { asked.push(toolName); return baseCanUse(toolName, inp, extra) }
    mode.set(opts)
    const t0 = b.now()
    const q = b.sdk.query({ prompt: input, options: opts })
    input.push(b.user('What is the bench value for alpha? Use the lookup tool.'))
    const { how, messages } = await b.drain(q, { timeoutMs: 60_000 })
    const facts = await E.initFacts(q, messages, E.withTimeout)
    const closed = await E.closeAndWait(q, input)
    const recs = b.upstream.records.slice(before).sort((x, y) => x.seq - y.seq)
    const msgs = recs.filter(E.isMessages)
    const result = messages.find((m) => m.type === 'result')
    const denials = messages.filter((m) => m.type === 'user').flatMap((m) => (Array.isArray(m.message?.content) ? m.message.content : [])).filter((c) => c.type === 'tool_result' && c.is_error).map((c) => b.clip(JSON.stringify(c.content), 200, 40))
    out[mode.name] = {
      how,
      initPermissionMode: facts.init?.permissionMode ?? null,
      canUseToolAsked: asked,
      mcpCalls: calls.length,
      messagesRequests: msgs.map((r) => ({ t: r.t - t0, reqClass: r.reqClass, outcome: r.outcome, toolNames: r.toolNames, systemHead: b.clip(JSON.stringify(E.bodyOf(b, r)?.system?.slice?.(-1)?.[0]?.text ?? ''), 120, 0) })),
      mainCount: msgs.filter((r) => r.reqClass === 'main').length,
      nonMainMessagesCount: msgs.filter((r) => r.reqClass !== 'main').length,
      allRequests: recs.filter((r) => r.method !== 'CONNECT').map((r) => `${r.method} ${r.path?.replace(/\?.*$/, '')} ${r.reqClass ?? ''} ${r.outcome}`),
      deniedToolResults: denials,
      result: result ? { subtype: result.subtype, is_error: result.is_error, terminal_reason: result.terminal_reason, result: b.clip(result.result ?? '', 200, 40), num_turns: result.num_turns, permission_denials: result.permission_denials ?? null } : null,
      sdkTypes: messages.filter((m) => m.type !== 'stream_event').map((m) => (m.subtype ? `${m.type}/${m.subtype}` : m.type)),
      close: closed,
    }
  }
  b.evidence('e2-permission', out)
  const d = out.default
  b.check("'default'：system/init 报 default，canUseTool 被问一次、只问 mcp__dsh__lookup，调用到达，主请求 2 个、没有别的 Messages 请求",
    d.initPermissionMode === 'default' && d.canUseToolAsked.length === 1 && d.canUseToolAsked[0] === 'mcp__dsh__lookup' && d.mcpCalls === 1 && d.mainCount === 2 && d.nonMainMessagesCount === 0, d)
  const o = out.omitted
  b.note(`不写：system/init 报 ${o.initPermissionMode}，canUseTool 问了 ${o.canUseToolAsked.length} 次，MCP 调用 ${o.mcpCalls} 次，主请求 ${o.mainCount}、别的 Messages 请求 ${o.nonMainMessagesCount}`)
  const k = out['dontAsk+allowedTools']
  b.note(`dontAsk+allowedTools：system/init 报 ${k.initPermissionMode}，canUseTool 问了 ${k.canUseToolAsked.length} 次，MCP 调用 ${k.mcpCalls} 次，主请求 ${k.mainCount}、别的 Messages 请求 ${k.nonMainMessagesCount}`)
  const a = out['auto (对照)']
  b.note(`auto（对照）：system/init 报 ${a.initPermissionMode}，canUseTool 问了 ${a.canUseToolAsked.length} 次，MCP 调用 ${a.mcpCalls} 次，主请求 ${a.mainCount}、别的 Messages 请求 ${a.nonMainMessagesCount}（${a.messagesRequests.filter((r) => r.reqClass !== 'main').map((r) => r.reqClass).join(',')}）`)
}
