// E2：重建时 CLI 实际交给模型什么（MB §4.3、P-C1(a)(c)(g)）。种入照 G17 乙：种子写进夹具账号目录的
// projects/<CLAUDE_CODE_PROJECT_DIR_NAME>/<uuid>.jsonl，再 resume 它。每一段一个新的 claude 进程，假上游记下每个请求体。
//
//   cresume      种子以一个工具结果结尾，CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1、不推 prompt：续跑话在不在请求里、在哪
//   nrr          同一份种子，不设续跑开关，推一条 user：「No response requested.」在不在请求里、在哪
//   cresume3     种子以一条消息三个调用、三个结果（乱序，各自一行）结尾，C-resume（P-C1(a)）
//   merged-tail  种子最后一行 user 里同时放工具结果与 T 的文字，C-resume（P-C1(c) 试躲开 NRR 的种法）
//   mid-push     全新会话，模型调一次工具；MCP 调用挂着时推一条 priority:'next' 的 user（MB §2.3 continue 的投递法），再交结果：
//                下一个主请求里有没有这条 user、被包成什么样、在哪个角色里
//   maxtok       全新会话，回答里一个完整的 tool_use、stop_reason max_tokens，MCP 调用挂 holdMs（缺省 30 s）才答（P-C1(g)）
//   maxtok-cut   同上，但第二个 tool_use 只发了一半就 max_tokens
//   maxtok-text  回答只有文字、stop_reason max_tokens（没有完整调用）
//
// --args '{"parts":["cresume","nrr"]}' 只跑其中几段；不给就全跑。
export const meta = { id: 'e2-seeds', title: 'E2：续跑话、NRR、三个乱序结果的 C-resume、躲 NRR 的种法、max_tokens 时挂着的调用' }

const ALL = ['cresume', 'nrr', 'cresume3', 'merged-tail', 'mid-push', 'maxtok', 'maxtok-cut', 'maxtok-text']
const PROJECT = 'forge-bridge-e2bench'

export async function run(b) {
  const E = await import(new URL('./lib/e2-common.mjs', import.meta.url))
  const { randomUUID } = await import('node:crypto')
  const version = E.claudeCodeVersion()
  const parts = Array.isArray(b.args.parts) ? b.args.parts : ALL
  const holdMs = Number(b.args.holdMs ?? 30_000)
  const out = { version, model: b.config.model, way: b.config.way, holdMs, parts: {} }

  const lookupTool = { name: 'lookup', description: 'Look up a bench value by key.', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } }
  const VALUES = { otter: 'OTTER-7731', alpha: 'ALPHA-101', beta: 'BETA-202', gamma: 'GAMMA-303' }

  /** 起一个 query：可带种子（resume）、额外环境、推的 user；读到 result 或超时；收尾。 */
  async function session(name, { rows, env = {}, push = [], script, onCall, drainMs = 40_000, holdAfterResultMs = 0, extraKnown = [], withInput, extraDrainMs = 0 }) {
    const calls = []
    const server = b.dshServer({ tools: [lookupTool], onCall: async (call) => { calls.push({ ...call, t: b.now() }); const v = onCall ? await onCall(call) : null; return v ?? { content: [{ type: 'text', text: VALUES[call.args?.key] ?? 'NOT-FOUND' }] } } })
    const configDir = b.newConfigDir()
    const cwd = b.newCwd()
    const sessionId = randomUUID()
    let seedFile = null
    if (rows) seedFile = E.writeSeed(configDir, PROJECT, sessionId, rows(E.rowFactory(sessionId, cwd, version)))
    const before = b.upstream.records.length
    b.upstream.script(script)
    const input = b.input()
    withInput?.(input)
    const t0 = b.now()
    const q = b.sdk.query({ prompt: input, options: b.options({ cwd, configDir, mcpServers: { dsh: server }, ...(rows ? { resume: sessionId } : {}), env: { CLAUDE_CODE_PROJECT_DIR_NAME: PROJECT, ...env } }) })
    for (const p of push) input.push(b.user(p))
    const first = await b.drain(q, { timeoutMs: drainMs })
    const how = first.how
    const messages = [...first.messages]
    // 推进去的 user 也可能另起一个回合：再读一会儿，有新回合就一直读到没有为止
    if (extraDrainMs && how === 'result') for (;;) { const more = await b.drain(q, { timeoutMs: extraDrainMs }); messages.push(...more.messages); if (more.how !== 'result') break }
    if (holdAfterResultMs) await b.sleep(holdAfterResultMs)
    const facts = await E.initFacts(q, messages, E.withTimeout)
    const closed = await E.closeAndWait(q, input)
    const recs = b.upstream.records.slice(before).sort((x, y) => x.seq - y.seq)
    const main = recs.filter(E.isMain)
    const known = [...push, ...Object.values(VALUES)]
    const result = messages.find((m) => m.type === 'result')
    // 种入的会话读种子那个文件；全新会话的 id 由 CLI 起，读项目目录里唯一的那个转写
    const freshId = rows ? null : (E.listDir(`${configDir}/projects/${PROJECT}`) ?? []).find((f) => /^[0-9a-f-]{36}\.jsonl$/.test(f))?.replace(/\.jsonl$/, '')
    const rowsAfter = E.transcriptRows(configDir, PROJECT, rows ? sessionId : freshId)
    const seededCount = rows ? rows(E.rowFactory(sessionId, cwd, version)).length : 0
    const view = {
      how, sessionId: '<session>', seedFile: seedFile ? `<config>/projects/${PROJECT}/<session>.jsonl` : null,
      timeline: recs.map((r) => ({ seq: r.seq, t: r.t - t0, method: r.method, path: r.path, reqClass: r.reqClass, outcome: r.outcome, toolNames: r.toolNames })),
      mainRequests: main.map((r) => ({ t: r.t - t0, anatomy: E.anatomy(E.bodyOf(b, r), { known: [...known, ...extraKnown], clip: b.clip }) })),
      mcpCalls: calls.map((c) => ({ name: c.name, args: c.args, toolUseId: c.toolUseId, t: c.t - t0 })),
      sdkMessages: messages.map((m) => (m.type === 'stream_event' ? `stream_event:${m.event?.type}${m.event?.delta?.stop_reason ? `(${m.event.delta.stop_reason})` : ''}` : m.subtype ? `${m.type}/${m.subtype}` : m.type)),
      assistantTexts: messages.filter((m) => m.type === 'assistant').flatMap((m) => (m.message?.content ?? []).map((c) => (c.type === 'text' ? { text: b.clip(c.text, 300, 80) } : { type: c.type, name: c.name, id: c.id }))),
      userEchoes: messages.filter((m) => m.type === 'user').map((m) => ({ isMeta: m.isMeta ?? null, isSynthetic: m.isSynthetic ?? null, content: typeof m.message?.content === 'string' ? b.clip(m.message.content, 300, 80) : (m.message?.content ?? []).map((c) => (c.type === 'text' ? { text: b.clip(c.text, 200, 60) } : { type: c.type, tool_use_id: c.tool_use_id })) })),
      result: result ? { subtype: result.subtype, is_error: result.is_error, num_turns: result.num_turns, stop_reason: result.stop_reason, terminal_reason: result.terminal_reason, result: b.clip(result.result ?? '', 300, 80), errors: result.errors } : null,
      cliRowsAfterSeed: rowsAfter ? rowsAfter.slice(seededCount).map((r) => ({ type: r.type, isMeta: r.isMeta ?? null, sub: r.attachment?.type ?? r.subtype ?? r.operation ?? null, role: r.message?.role ?? null, attachmentText: typeof (r.attachment?.prompt ?? r.attachment?.text ?? r.content) === 'string' ? b.clip(r.attachment?.prompt ?? r.attachment?.text ?? r.content, 160, 40) : undefined, content: typeof r.message?.content === 'string' ? b.clip(r.message.content, 240, 60) : Array.isArray(r.message?.content) ? r.message.content.map((c) => (c.type === 'text' ? { text: b.clip(c.text, 200, 60) } : c.type === 'tool_result' ? { tool_result: c.tool_use_id } : c.type === 'tool_use' ? { tool_use: c.name, id: c.id } : { type: c.type })) : undefined })) : null,
      init: facts,
      close: closed,
    }
    out.parts[name] = view
    return { view, main, recs, calls, messages, result, body: (i) => E.bodyOf(b, main[i]) }
  }

  const mainOnly = (fn) => (req) => (req.reqClass === 'main' ? fn(req) : { text: 'ok', label: 'other' })
  const { flat, textOfResult } = E
  /** 首个主请求的工具表：DSH 的工具在、没被 defer；另记非 DSH 的工具（5.5 一族的 DeferredToolPlaceholder）。 */
  const toolCheck = (name, body) => {
    const t = E.toolsOf(body)
    b.check(`${name}：首个主请求带 mcp__dsh__lookup，DSH 工具没有被 defer_loading`, t.names.includes('mcp__dsh__lookup') && t.dshDeferred.length === 0, { tools: t.names, deferLoading: t.deferLoading })
    if (t.nonDsh.length) b.note(`${name}：首个主请求另有非 DSH 工具 ${JSON.stringify(t.nonDsh.map((x) => `${x.name}${x.defer_loading ? '(defer_loading)' : ''}`))}`)
  }

  const seedOne = (f) => {
    const u = f.user("Look up the key 'otter' with the lookup tool, then reply with exactly one line: VALUE=<value>.")
    const a = f.assistant([{ type: 'tool_use', id: 'toolu_seed_otter_0001', name: 'mcp__dsh__lookup', input: { key: 'otter' } }], { stop: 'tool_use' })
    return [u, a, f.result('toolu_seed_otter_0001', VALUES.otter, a.uuid)]
  }

  // ---------------------------------------------------------------- cresume
  if (parts.includes('cresume')) {
    const s = await session('cresume', { rows: seedOne, env: { CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1' }, script: mainOnly(() => ({ text: `VALUE=${VALUES.otter}`, label: 'final' })) })
    const blocks = flat(s.body(0))
    const tr = blocks.find((c) => c.type === 'tool_result' && c.tool_use_id === 'toolu_seed_otter_0001')
    const cont = blocks.find((c) => c.type === 'text' && /Continue from where you left off/.test(c.text))
    b.check('cresume：起了一次采样（假上游收到主请求），回合答完', s.main.length >= 1 && s.result?.subtype === 'success', { main: s.main.length, result: s.view.result })
    b.check('cresume：首个主请求带着种子的工具结果（OTTER-7731）', tr && textOfResult(tr).includes(VALUES.otter), { tool_result: tr ? { mi: tr.mi, text: textOfResult(tr) } : null })
    b.check('cresume：续跑话「Continue from where you left off.」在首个主请求里（模型看得到）', Boolean(cont), { cont: cont ? { mi: cont.mi, role: cont.role, sameMessageAsToolResult: tr ? tr.mi === cont.mi : null, text: cont.text } : null })
    toolCheck('cresume', s.body(0))
  }

  // ---------------------------------------------------------------- nrr
  if (parts.includes('nrr')) {
    const T = 'Now reply with the value only.'
    const s = await session('nrr', { rows: seedOne, push: [T], script: mainOnly(() => ({ text: VALUES.otter, label: 'final' })) })
    const body = s.body(0)
    const blocks = flat(body)
    const nrr = blocks.find((c) => c.type === 'text' && /No response requested/.test(c.text))
    const tr = blocks.find((c) => c.type === 'tool_result')
    const t = blocks.find((c) => c.type === 'text' && c.text === T)
    const cont = blocks.find((c) => c.type === 'text' && /Continue from where you left off/.test(c.text))
    b.check('nrr：恰好一次主请求，回合答完', s.main.length === 1 && s.result?.subtype === 'success', { main: s.main.length, result: s.view.result })
    b.check('nrr：「No response requested.」作为助手块进了模型输入，位置在工具结果与推入的 user 之间', Boolean(nrr && tr && t && nrr.role === 'assistant' && tr.mi < nrr.mi && nrr.mi < t.mi), { nrr: nrr ? { mi: nrr.mi, role: nrr.role, text: nrr.text } : null, toolResultAt: tr?.mi ?? null, userAt: t?.mi ?? null })
    b.check('nrr：没有续跑话', !cont, { cont: cont?.text ?? null })
  }

  // ---------------------------------------------------------------- cresume3
  if (parts.includes('cresume3')) {
    const ids = { alpha: 'toolu_seed_alpha_0001', beta: 'toolu_seed_beta_00002', gamma: 'toolu_seed_gamma_0003' }
    const rows = (f) => {
      const u = f.user('Look up alpha, beta and gamma with the lookup tool, all three in one message, then list the three values.')
      const a = f.assistant([{ type: 'text', text: 'Looking all three up.' }, ...['alpha', 'beta', 'gamma'].map((k) => ({ type: 'tool_use', id: ids[k], name: 'mcp__dsh__lookup', input: { key: k } }))], { stop: 'tool_use' })
      // 结果乱序：gamma、alpha、beta，各自一行
      return [u, a, f.result(ids.gamma, VALUES.gamma, a.uuid), f.result(ids.alpha, VALUES.alpha, a.uuid), f.result(ids.beta, VALUES.beta, a.uuid)]
    }
    const s = await session('cresume3', { rows, env: { CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1' }, script: mainOnly(() => ({ text: `${VALUES.alpha} ${VALUES.beta} ${VALUES.gamma}`, label: 'final' })) })
    const body = s.body(0)
    const blocks = flat(body)
    const trs = blocks.filter((c) => c.type === 'tool_result')
    const cont = blocks.find((c) => c.type === 'text' && /Continue from where you left off/.test(c.text))
    const toolUses = blocks.filter((c) => c.type === 'tool_use')
    b.check('cresume3：起了一次采样，回合答完', s.main.length >= 1 && s.result?.subtype === 'success', { main: s.main.length, result: s.view.result })
    b.check('cresume3：三个调用都在、三个结果都在、id 与内容一一对上', toolUses.length === 3 && trs.length === 3 && ['alpha', 'beta', 'gamma'].every((k) => trs.some((c) => c.tool_use_id === ids[k] && textOfResult(c).includes(VALUES[k]))), { toolUses: toolUses.map((c) => c.id), results: trs.map((c) => ({ id: c.tool_use_id, mi: c.mi, text: textOfResult(c) })) })
    b.note(`cresume3：结果在请求里的次序 ${trs.map((c) => Object.entries(ids).find(([, v]) => v === c.tool_use_id)?.[0]).join(',')}；所在消息 ${[...new Set(trs.map((c) => c.mi))].join(',')}；续跑话所在消息 ${cont?.mi ?? '无'}`)
    b.check('cresume3：续跑话在请求里', Boolean(cont), { cont: cont ? { mi: cont.mi, role: cont.role } : null })
    toolCheck('cresume3', body)
  }

  // ---------------------------------------------------------------- merged-tail
  if (parts.includes('merged-tail')) {
    const T = 'Now reply with the value only.'
    const rows = (f) => {
      const u = f.user("Look up the key 'otter' with the lookup tool.")
      const a = f.assistant([{ type: 'tool_use', id: 'toolu_seed_otter_0001', name: 'mcp__dsh__lookup', input: { key: 'otter' } }], { stop: 'tool_use' })
      return [u, a, f.result('toolu_seed_otter_0001', VALUES.otter, a.uuid, [{ type: 'text', text: T }])]
    }
    const s = await session('merged-tail', { rows, env: { CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1' }, script: mainOnly(() => ({ text: VALUES.otter, label: 'final' })), drainMs: 20_000 })
    const blocks = flat(s.body(0))
    b.note(`merged-tail：主请求 ${s.main.length} 个；续跑话 ${blocks.some((c) => c.type === 'text' && /Continue from where you left off/.test(c.text)) ? '有' : '无'}；NRR ${blocks.some((c) => c.type === 'text' && /No response requested/.test(c.text)) ? '有' : '无'}；T 的文字 ${blocks.some((c) => c.type === 'text' && c.text.trim() === T) ? '在（与工具结果同一条 user）' : '不在'}；drain ${s.view.how}`)
  }

  // ---------------------------------------------------------------- mid-push：挂起中推一条 user，再交结果
  // --args 的 midPush: { priorities: ['next', ...], runs: N }；'none' 表示不给 priority。计数的是 'next'（MB §2.3 的投递法）。
  if (parts.includes('mid-push')) {
    const priorities = b.args.midPush?.priorities ?? ['next']
    const runs = Number(b.args.midPush?.runs ?? 1)
    const summary = []
    for (const prio of priorities) {
      for (let i = 0; i < runs; i += 1) {
        const tag = `MIDPUSH-${5150 + summary.length}`
        const T2 = `${tag}: also tell me the word kiwi.`
        let n = 0
        let inputRef = null
        let pushedAt = null
        const name = `mid-push-${prio}-${i}`
        const s = await session(name, {
          push: ["Look up the key 'otter' with the lookup tool, then reply VALUE=<value>."],
          extraKnown: [T2],
          withInput: (input) => { inputRef = input },
          script: mainOnly(() => (++n === 1 ? { label: 'tool_use', toolUse: { name: 'mcp__dsh__lookup', input: { key: 'otter' } } } : { text: `VALUE=${VALUES.otter} kiwi`, label: `after-${n}` })),
          onCall: async () => { await b.sleep(800); pushedAt = b.now(); inputRef.push(b.user(T2, prio === 'none' ? {} : { priority: prio })); await b.sleep(1500); return null },
          drainMs: 40_000,
          extraDrainMs: 4000,
        })
        const where = s.main.map((_, k) => E.findText(s.body(k), tag).map((h) => ({ ...h, text: h.text.length > 700 ? b.clip(h.text, 500, 160) : h.text })))
        const second = s.body(1)
        const row = { name, priority: prio, mainRequests: s.main.length, pushedAt, where, secondRequestLastMessage: second ? JSON.parse(b.scrub(JSON.stringify(second.messages.at(-1)))) : null, inSecondRequest: (where[1]?.length ?? 0) > 0, inAnyRequest: where.some((w) => w.length > 0), userMessageUuids: s.messages.filter((m) => m.type === 'result').map((m) => m.user_message_uuids?.length ?? null), transcript: (s.view.cliRowsAfterSeed ?? []).filter((r) => r.sub === 'queued_command' || (r.type === 'user' && JSON.stringify(r.content ?? '').includes(tag))).map((r) => ({ type: r.type, sub: r.sub, attachmentText: r.attachmentText })) }
        summary.push(row)
        out.parts[name].midPush = row
      }
    }
    out.midPushSummary = summary
    for (const prio of priorities) {
      const rs = summary.filter((r) => r.priority === prio)
      b.note(`mid-push priority ${prio}：${rs.length} 次里 ${rs.filter((r) => r.inSecondRequest).length} 次进了交结果之后的主请求，${rs.filter((r) => r.inAnyRequest).length} 次进了任一主请求；位置 ${JSON.stringify([...new Set(rs.flatMap((r) => r.where.flatMap((w, k) => w.map((h) => `req${k}:${h.role}:${h.in}`))))])}；主请求数 ${JSON.stringify(rs.map((r) => r.mainRequests))}；user_message_uuids ${JSON.stringify(rs.map((r) => r.userMessageUuids))}`)
    }
    const nx = summary.filter((r) => r.priority === 'next')
    if (nx.length) b.check(`mid-push：挂起中推的 priority:'next' user 每次都进了交结果之后的那个主请求（${nx.length} 次，模型看得到）`, nx.every((r) => r.inSecondRequest), nx.map((r) => ({ name: r.name, where: r.where, transcript: r.transcript })))
  }

  // ---------------------------------------------------------------- maxtok：完整的 tool_use + max_tokens，调用挂 holdMs
  if (parts.includes('maxtok')) {
    let n = 0
    const s = await session('maxtok', {
      push: ["Look up the key 'otter' with the lookup tool, then reply VALUE=<value>."],
      script: mainOnly(() => (++n === 1 ? { label: 'max_tokens-with-call', blocks: [{ type: 'text', text: 'Looking it up.' }, { type: 'tool_use', name: 'mcp__dsh__lookup', input: { key: 'otter' } }], stop_reason: 'max_tokens' } : { text: `VALUE=${VALUES.otter}`, label: `after-${n}` })),
      onCall: async () => { await b.sleep(holdMs); return null },
      drainMs: holdMs + 40_000,
    })
    const hold = s.view.mcpCalls[0] // t 与 timeline 同一个零点（这个 query 起的时刻）
    const during = s.view.timeline.filter((r) => hold && r.t > hold.t && r.t < hold.t + holdMs && r.method !== 'CONNECT')
    b.note(`maxtok：MCP 调用 ${s.calls.length} 次；挂起的 ${holdMs / 1000} s 里假上游收到 ${during.length} 个请求（${during.map((r) => `${r.method} ${r.path} ${r.reqClass ?? ''}:${r.outcome}`).join(', ') || '无'}）；主请求共 ${s.main.length} 个`)
    const second = s.body(1)
    const blocks = flat(second)
    b.check(`maxtok：唯一的完整调用被派发给 MCP，且挂起的 ${holdMs / 1000} s 里 CLI 不发任何 Messages 请求`, s.calls.length === 1 && during.filter((r) => /^\/v1\/messages/.test(r.path ?? '')).length === 0, { calls: s.view.mcpCalls, during })
    b.check('maxtok：答复之后的下一个主请求以这个调用的结果结尾', blocks.some((c) => c.type === 'tool_result' && textOfResult(c).includes(VALUES.otter)), { secondRequest: s.view.mainRequests[1]?.anatomy?.messages?.slice(-2) ?? null })
    b.note(`maxtok：第二个主请求里 CLI 另加的文字：${JSON.stringify(blocks.filter((c) => c.type === 'text' && !/^<system-reminder>/.test(c.text) && c.role === 'user').map((c) => b.clip(c.text, 160, 40)))}`)
  }

  // ---------------------------------------------------------------- maxtok-cut：第二个 tool_use 只发了一半
  if (parts.includes('maxtok-cut')) {
    let n = 0
    const cutHandler = (req, res) => {
      const ev = (name, data) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': 'req_bench_cut' })
      ev('message_start', { type: 'message_start', message: { id: 'msg_bench_cut1', type: 'message', role: 'assistant', model: req.body?.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } })
      ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_bench_cutA', name: 'mcp__dsh__lookup', input: {} } })
      ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"key":"alpha"}' } })
      ev('content_block_stop', { type: 'content_block_stop', index: 0 })
      ev('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_bench_cutB', name: 'mcp__dsh__lookup', input: {} } })
      ev('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"key":"be' } })
      ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { output_tokens: 32000 } })
      ev('message_stop', { type: 'message_stop' })
      res.end()
    }
    const s = await session('maxtok-cut', {
      push: ['Look up alpha and beta with the lookup tool, both in one message.'],
      script: mainOnly(() => (++n === 1 ? { label: 'max_tokens-cut-second-call', handler: cutHandler } : { text: `done ${n}`, label: `after-${n}` })),
      drainMs: 40_000,
    })
    b.note(`maxtok-cut：MCP 调用 ${JSON.stringify(s.view.mcpCalls.map((c) => c.toolUseId))}；主请求 ${s.main.length} 个；result ${JSON.stringify(s.view.result)}`)
    b.check('maxtok-cut：只派发了完整的那个调用（toolu_bench_cutA），半截的那个没派发', s.calls.length === 1 && s.calls[0].toolUseId === 'toolu_bench_cutA', { calls: s.view.mcpCalls })
    const blocks = flat(s.body(1))
    b.note(`maxtok-cut：第二个主请求里有没有半截调用 toolu_bench_cutB：tool_use ${blocks.some((c) => c.type === 'tool_use' && c.id === 'toolu_bench_cutB') ? '有' : '无'}，tool_result ${blocks.some((c) => c.type === 'tool_result' && c.tool_use_id === 'toolu_bench_cutB') ? '有' : '无'}`)
  }

  // ---------------------------------------------------------------- maxtok-text：只有文字，max_tokens
  if (parts.includes('maxtok-text')) {
    let n = 0
    const s = await session('maxtok-text', {
      push: ['Write a long essay.'],
      script: mainOnly(() => (++n === 1 ? { label: 'max_tokens-text-only', text: 'This essay begins and is cut off mid', stop_reason: 'max_tokens' } : { text: `continued ${n}`, label: `after-${n}` })),
      drainMs: 40_000,
    })
    const blocks = flat(s.body(1))
    b.note(`maxtok-text：主请求 ${s.main.length} 个；第二个主请求末尾的 user 文字：${JSON.stringify(blocks.filter((c) => c.role === 'user' && c.type === 'text').slice(-2).map((c) => b.clip(c.text, 200, 40)))}；第二个请求的 max_tokens ${s.body(1)?.max_tokens ?? '无'}（第一个 ${s.body(0)?.max_tokens}）`)
  }

  b.evidence('e2-seeds', out)
}
