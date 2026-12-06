// E2：同样的 system 与工具表经桥之后，CLI 实际发给模型什么、多少字节。用 DSH 自己第一次主请求的样子
// （e2/run-capture.mjs 在接缝小样里录的，放在本机夹具 fixtures/e2-local/dsh-request.json，不进仓库）：
// DSH 的 system 作自定义 system，DSH 的工具作进程内 MCP 的工具，DSH 的四条 user 作本回合的输入。
// 模型（假上游）先调一次工具，拿到约 2 KB 的结果，再答完。模型由 --model 给（产品用 CLI 目录里带版本的 id，G13）。
//
//   standard-4push        standard 预设；四条 user 各推一条 SDKUserMessage（MB §2.3 的投递法）
//   standard-1push        同上，四条合成一条 SDKUserMessage（四个文字块）
//   standard-nometa       对照：同 1push，但 tools/list 里的工具不带 _meta（没有 anthropic/alwaysLoad）
//   standard-notoolsearch 同 1push，子进程另设 ENABLE_TOOL_SEARCH=false（变量页 :499）
//   ptc-1push             ptc 预设（system 大、只有 run_code 一个工具）
//
// 证据里只留大小、来历与 CLI 自己加的文字；DSH 的系统提示与工具说明只留开头几十个字符。
export const meta = { id: 'e2-shape', title: 'E2：CLI 实际发给模型的东西与字节（DSH 真实的 system、工具表、首轮 user）' }

const ALL = ['standard-4push', 'standard-1push', 'standard-nometa', 'standard-notoolsearch', 'ptc-1push']

export async function run(b) {
  const E = await import(new URL('./lib/e2-common.mjs', import.meta.url))
  const { readFileSync, existsSync } = await import('node:fs')
  const { join } = await import('node:path')
  const fx = join(b.fixturesDir ?? '/nonexistent', 'e2-local', 'dsh-request.json')
  if (!existsSync(fx)) { b.verdict('not-run', '没有本机夹具 fixtures/e2-local/dsh-request.json：先跑 e2/run-capture.mjs'); return }
  const captured = JSON.parse(readFileSync(fx, 'utf8'))
  const parts = Array.isArray(b.args.parts) ? b.args.parts : ALL
  const textOf = (m) => (typeof m.content === 'string' ? m.content : (m.content ?? []).map((c) => c.text ?? '').join(''))
  const head = (s) => (typeof s === 'string' && s.length > 48 ? `${s.slice(0, 48)}…[${s.length} chars]` : s)
  const RESULT = 'line of the bench file\n'.repeat(90) // 约 2 KB 的工具结果
  const out = { model: b.config.model, way: b.config.way, parts: {} }

  for (const part of parts) {
    const preset = part.startsWith('ptc') ? 'ptc' : 'standard'
    const req = captured[preset]
    if (!req?.messages) { out.parts[part] = { skipped: `夹具里没有 ${preset}` }; continue }
    const systemText = req.messages.filter((m) => m.role === 'system').map(textOf).join('')
    const userTexts = req.messages.filter((m) => m.role === 'user').map(textOf)
    const tools = req.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))
    // DSH 直连 Anthropic 时这几样的字节（Messages API 的工具形状：name、description、input_schema）
    const dshDirect = { system: E.bytes(systemText), tools: E.bytes(tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }))), users: userTexts.reduce((n, t) => n + E.bytes(t), 0) }

    const calls = []
    const server = b.dshServer({ tools, onCall: async (c) => { calls.push(c.name); return { content: [{ type: 'text', text: RESULT }] } } })
    if (part === 'standard-nometa') {
      const { ListToolsRequestSchema } = await E.mcpTypes()
      server.instance.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters, annotations: { readOnlyHint: true } })) }))
    }
    const readTool = preset === 'ptc' ? 'mcp__dsh__run_code' : 'mcp__dsh__read'
    const readInput = preset === 'ptc' ? { code: 'print(1)' } : { file_path: '/work/notes.txt' }
    let n = 0
    b.upstream.script((r) => (r.reqClass === 'main' ? (++n === 1 ? { label: 'tool_use', toolUse: { name: readTool, input: readInput } } : { label: `main-${n}`, text: `done ${n}` }) : { label: `other:${r.reqClass ?? 'none'}`, text: 'ok' }))
    const before = b.upstream.records.length
    const input = b.input()
    const t0 = b.now()
    const env = part === 'standard-notoolsearch' ? { ENABLE_TOOL_SEARCH: 'false' } : {}
    const q = b.sdk.query({ prompt: input, options: b.options({ mcpServers: { dsh: server }, systemPrompt: { type: 'custom', prompt: systemText, snapshot: false }, env }) })
    if (part === 'standard-4push') for (const t of userTexts) input.push(b.user(t, { priority: 'next' }))
    else input.push(b.user(userTexts.map((t) => ({ type: 'text', text: t }))))
    let drained = await b.drain(q, { timeoutMs: 60_000 })
    const messages = [...drained.messages]
    // 4push：四条可能各起一个回合，读到没有新回合为止
    while (part === 'standard-4push' && drained.how === 'result') { drained = await b.drain(q, { timeoutMs: 3_000 }); messages.push(...drained.messages) }
    const facts = await E.initFacts(q, messages)
    const closed = await E.closeAndWait(q, input)
    const recs = b.upstream.records.slice(before).sort((x, y) => x.seq - y.seq)
    const main = recs.filter(E.isMain)
    const anat = main.map((r) => E.anatomy(E.bodyOf(b, r), { known: [...userTexts, RESULT], clip: (s) => head(s) }))
    const first = anat[0]
    const sum = (blocks, pred) => blocks.reduce((acc, x) => acc + (pred(x) ? x.bytes : 0), 0)
    const firstBlocks = first ? first.messages.flatMap((m) => m.blocks.map((x) => ({ ...x, role: m.role }))) : []
    const cliText = firstBlocks.filter((x) => x.type === 'text' && String(x.origin).startsWith('cli'))
    const nonInputKeys = ['model', 'max_tokens', 'thinking', 'metadata', 'context_management', 'output_config', 'diagnostics', 'stream', 'temperature']
    const placeholder = first ? first.tools.nonDsh.filter((t) => t.defer_loading) : []
    const ledger = first ? {
      requestJsonBytes: first.totalJsonBytes,
      notModelInputBytes: Object.fromEntries(nonInputKeys.filter((k) => first.topLevelBytes[k] !== undefined).map((k) => [k, first.topLevelBytes[k]])),
      system: first.system.map((s) => ({ kind: s.kind, textBytes: s.textBytes, cache_control: s.cache_control })),
      toolsJsonBytes: first.tools.jsonBytes,
      deferredToolsJsonBytes: E.bytes(placeholder),
      messagesJsonBytes: first.topLevelBytes.messages,
      cliAddedTextInFirstRequest: { bytes: cliText.reduce((x, c) => x + c.bytes, 0), blocks: cliText.map((x) => ({ role: x.role, origin: x.origin, bytes: x.bytes })) },
      dshDirect,
      perToolExtra: first.tools.count ? { namePrefixBytes: E.bytes('mcp__dsh__') - 2, eagerInputStreaming: first.tools.keys.includes('eager_input_streaming') ? E.bytes(',"eager_input_streaming":true') - 2 : 0, tools: first.tools.count, toolsJsonMinusDshDirect: first.tools.jsonBytes - dshDirect.tools } : null,
      identityBytes: first.system.filter((s) => s.kind === 'cli:identity').reduce((x, s) => x + s.textBytes, 0),
      attributionBytes: first.system.filter((s) => s.kind === 'attribution').reduce((x, s) => x + s.textBytes, 0),
      // 模型输入（不含请求参数）里桥比 DSH 直连多出的字节：身份块 + 归属块 + 工具表差 + CLI 加的文字（不计 defer_loading 的工具）
      bridgeExtraModelInputBytes: null,
    } : null
    if (ledger) ledger.bridgeExtraModelInputBytes = ledger.identityBytes + ledger.attributionBytes + (ledger.toolsJsonBytes - ledger.deferredToolsJsonBytes - dshDirect.tools) + ledger.cliAddedTextInFirstRequest.bytes
    // 第二个主请求比第一个多了什么（工具调用与结果之外 CLI 加的）
    const second = anat[1]
    const secondTail = second ? second.messages.slice(first?.messages.length ?? 0) : null
    // 每条 DSH user 落在哪个主请求、哪个角色、顶层块还是工具结果里（4push 时后三条是排队进来的）
    const userPlacement = userTexts.map((t, k) => ({ k, bytes: E.bytes(t), hits: main.map((r, ri) => E.findText(E.bodyOf(b, r), t.slice(0, 60)).map((h) => ({ req: ri, role: h.role, in: h.in.replace(/\(.*\)/, ''), wrapped: h.text.trim() !== t.trim() })) ).flat() }))
    out.parts[part] = {
      preset, how: drained.how, init: facts, userPlacement,
      mainRequests: main.length, mainAt: main.map((r) => r.t - t0), mcpCalls: calls,
      otherRequests: recs.filter((r) => r.method !== 'CONNECT' && !E.isMain(r)).map((r) => `${r.method} ${r.path?.replace(/\?.*$/, '')} ${r.reqClass ?? ''} ${r.outcome}`),
      ledger,
      firstRequest: first ? { system: first.system.map((s) => (s.kind === 'attribution' ? { ...s, text: undefined, fields: E.attributionFields(s.text) } : s)), tools: { count: first.tools.count, deferLoading: first.tools.deferLoading, nonDsh: first.tools.nonDsh, dshDeferred: first.tools.dshDeferred, keys: first.tools.keys, jsonBytes: first.tools.jsonBytes }, messages: first.messages, params: first.params, topLevelBytes: first.topLevelBytes } : null,
      secondRequestTail: secondTail,
      laterRequests: anat.slice(1).map((a) => ({ totalJsonBytes: a.totalJsonBytes, messages: a.messages.length, roles: a.messages.map((m) => m.role), system: a.system.map((s) => ({ kind: s.kind, textBytes: s.textBytes, fields: s.kind === 'attribution' ? E.attributionFields(s.text) : undefined })) })),
      close: closed,
    }
  }
  b.evidence('e2-shape', out)

  const want = captured.standard.tools.length
  for (const p of ['standard-1push', 'standard-4push', 'standard-nometa', 'standard-notoolsearch']) {
    const s = out.parts[p]
    if (!s?.firstRequest) continue
    const t = s.firstRequest.tools
    b.check(`${p}：DSH 的 ${want} 个工具都以 mcp__dsh__<名> 在首个请求里，没有一个被 defer_loading`, t.count - t.nonDsh.length === want && t.dshDeferred.length === 0, { count: t.count, nonDsh: t.nonDsh.map((x) => x.name), dshDeferred: t.dshDeferred })
    b.note(`${p}：首个请求的工具表 ${t.nonDsh.length ? `另有非 DSH 工具 ${JSON.stringify(t.nonDsh.map((x) => `${x.name}${x.defer_loading ? '(defer_loading)' : ''}`))}` : '只有 mcp__dsh__*'}；defer_loading ${JSON.stringify(t.deferLoading)}`)
  }
  const s1 = out.parts['standard-1push']
  if (s1?.firstRequest) b.check('standard-1push：一次工具往返（调用到达 MCP，主请求 2 个）', s1.mcpCalls.length === 1 && s1.mainRequests === 2, { mcpCalls: s1.mcpCalls, mainRequests: s1.mainRequests })
  const nt = out.parts['standard-notoolsearch']
  if (nt?.firstRequest) b.check('standard-notoolsearch：工具表只有 mcp__dsh__*、没有 defer_loading（方案 E2 行的字面要求）', nt.firstRequest.tools.nonDsh.length === 0 && nt.firstRequest.tools.deferLoading.length === 0, nt.firstRequest.tools)
  const s4 = out.parts['standard-4push']
  if (s4) b.note(`standard-4push：四条 user 分开推，主请求 ${s4.mainRequests} 个（${s4.mainAt.join(',')} ms）；首个请求里的消息数 ${s4.firstRequest?.messages.length}；各条落点 ${JSON.stringify(s4.userPlacement.map((u) => ({ k: u.k, first: u.hits.filter((h) => h.req === 0).map((h) => `${h.role}:${h.in}${h.wrapped ? '(包过)' : ''}`), second: u.hits.filter((h) => h.req === 1).map((h) => `${h.role}:${h.in}${h.wrapped ? '(包过)' : ''}`) })))}`)
}
