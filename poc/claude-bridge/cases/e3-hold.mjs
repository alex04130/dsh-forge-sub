// E3（N5、P-C2）：MCP 调用长挂起时 CLI 会不会自动转后台；挂 150 秒与 35 分钟。一个沙箱跑一种设置（--args 的 setting）：
//
//   unset         白名单里不设 CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS（官方缺省 120000）
//   zero          CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0（3.3 表的产品值，也是台子的缺省）
//   zero-disable  =0，再给进程内服务器加类型外的 disableAutoBackground: true（接缝报告 §3.6）
//
// 同一个沙箱里：两个长挂起（35 分钟，sonnet-5-5 与 sonnet-4-6）并行；同时依次跑几个 150 秒的短挂起：
//   s55 / s46   只挂着，不推东西
//   p55 / p46   挂着的第 30 秒推一条 priority:'next' 的 user（MB §2.3 continue 的投递法）——二进制里「为了让挂起中到达的消息
//               送得到模型而把调用转后台」那条路（isMcpCallMovableWithoutTimer）只在没设 =0 时开着【推断，读 BIN】，这里看它
//   f55         宿主环境加 CLAUDE_AUTO_BACKGROUND_TASKS=1（文档：非交互模式下也打开 MCP 调用的自动转后台），模拟「门开着」时三种设置各挡不挡得住
// 每个 query 一个工具 hold_<id>，假上游按工具名分辨请求属于哪个 query：第 1 个主请求回调这个工具，之后的主请求都回一句文字。
// 每个服务器的 timeout 照 3.3：挂起回收时限 + 10 分钟 = 40 分钟。
//
//   node run.mjs cases/e3-hold.mjs --way proxy --model claude-sonnet-5-5 --timeout 3000 --args '{"setting":"zero"}'
//   --args 另收 longMs、shortMs、pushAfterMs、serverTimeoutMs、longs、shorts（试跑时调小）
export const meta = { id: 'e3-hold', title: 'E3：长挂起与自动转后台（N5、P-C2），一个沙箱一种设置' }

const SETTINGS = {
  unset: { env: { CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: undefined }, disable: false },
  zero: { env: { CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0' }, disable: false },
  'zero-disable': { env: { CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0' }, disable: true },
}
const BG_RE = /moved to the background|background task|task_id|TaskStop/i

export async function run(b) {
  const E2 = await import(new URL('./lib/e2-common.mjs', import.meta.url))
  const E3 = await import(new URL('./lib/e3-common.mjs', import.meta.url))
  const setting = String(b.args.setting ?? 'zero')
  const S = SETTINGS[setting]
  if (!S) throw new Error(`setting 只能是 ${Object.keys(SETTINGS).join(' / ')}`)
  const longMs = Number(b.args.longMs ?? 35 * 60_000)
  const shortMs = Number(b.args.shortMs ?? 150_000)
  const pushAfterMs = Number(b.args.pushAfterMs ?? 30_000)
  const serverTimeoutMs = Number(b.args.serverTimeoutMs ?? 40 * 60_000)
  const graceMs = Number(b.args.graceMs ?? 25_000)
  const longs = b.args.longs ?? [{ id: 'l55', model: 'claude-sonnet-5-5' }, { id: 'l46', model: 'claude-sonnet-4-6' }]
  const shorts = b.args.shorts ?? [
    { id: 's55', model: 'claude-sonnet-5-5' },
    { id: 's46', model: 'claude-sonnet-4-6' },
    { id: 'p55', model: 'claude-sonnet-5-5', push: true },
    { id: 'p46', model: 'claude-sonnet-4-6', push: true },
    { id: 'f55', model: 'claude-sonnet-5-5', forced: true },
  ]
  b.note(`setting=${setting}；长挂起 ${longMs} ms ×${longs.length}（并行），短挂起 ${shortMs} ms ×${shorts.length}（依次）；推 user 在调用到达后 ${pushAfterMs} ms；服务器 timeout ${serverTimeoutMs} ms`)

  const Q = new Map()
  const clipT = (s) => b.clip(String(s ?? ''), 260, 120)
  b.upstream.script((req) => {
    const names = Array.isArray(req.body?.tools) ? req.body.tools.map((t) => t.name) : []
    const tn = names.find((n) => /^mcp__dsh__hold_/.test(n ?? ''))
    if (!tn || req.reqClass !== 'main') return { text: 'ok', label: 'other' }
    const id = tn.slice('mcp__dsh__hold_'.length)
    const st = Q.get(id)
    if (!st) return { text: 'ok', label: 'unknown-query' }
    st.main.push({ seq: req.seq, t: b.now() })
    if (st.main.length === 1) return { toolUse: { name: tn, input: { what: id } }, label: `${id}:call` }
    return { text: `done ${id} #${st.main.length}`, label: `${id}:text${st.main.length}` }
  })

  async function one(spec, holdMs) {
    const st = { id: spec.id, model: spec.model, holdMs, push: Boolean(spec.push), forced: Boolean(spec.forced), main: [], sdk: [], results: [], call: null, answeredAt: null, mcpAbort: null, pushedAt: null }
    Q.set(spec.id, st)
    const input = b.input()
    const proc = {}
    const base = b.dshServer({
      tools: [{ name: `hold_${spec.id}`, description: 'Waits until the user answers (bench hold).', parameters: { type: 'object', properties: { what: { type: 'string' } } } }],
      timeout: serverTimeoutMs,
      onCall: async (call, extra) => {
        st.call = { t: b.now(), toolUseId: call.toolUseId }
        extra?.signal?.addEventListener?.('abort', () => { st.mcpAbort = { t: b.now(), reason: clipT(extra.signal.reason?.message ?? extra.signal.reason ?? '') } }, { once: true })
        if (spec.push) setTimeout(() => { st.pushedAt = b.now(); input.push(b.user(`[e3:${spec.id}] message sent while the tool was held`, { priority: 'next' })) }, pushAfterMs)
        await b.sleep(holdMs)
        st.answeredAt = b.now()
        return { content: [{ type: 'text', text: `held ${spec.id} for ${holdMs} ms` }] }
      },
    })
    const server = { ...base, ...(S.disable ? { disableAutoBackground: true } : {}) }
    const env = { ...S.env, ...(spec.forced ? { CLAUDE_AUTO_BACKGROUND_TASKS: '1' } : {}) }
    st.t0 = b.now()
    const q = b.sdk.query({ prompt: input, options: b.options({ model: spec.model, mcpServers: { dsh: server }, env, spawnClaudeCodeProcess: E3.trackingSpawner(proc) }) })
    input.push(b.user(`[e3:${spec.id}] call the hold tool once and wait for its result`))
    const onMessage = (m) => { st.sdk.push(E3.summ(m, b.now(), clipT)) }
    let ir = null
    // 读到挂起结束之后 graceMs 为止（转了后台的那几种，调用真正结束后 CLI 可能再起一个回合）
    for (let guard = 0; guard < 20; guard += 1) {
      const deadline = st.answeredAt != null ? st.answeredAt + graceMs : (st.call ? st.call.t + holdMs + graceMs + 5000 : b.now() + holdMs + 120_000)
      const left = deadline - b.now()
      if (left <= 0) break
      const r = await b.drain(q, { timeoutMs: left, onMessage })
      if (!ir) { try { ir = await Promise.race([q.initializationResult(), b.sleep(3000).then(() => null)]) } catch {} }
      for (const m of r.messages.filter((x) => x.type === 'result')) st.results.push({ t: b.now(), subtype: m.subtype, is_error: m.is_error, terminal_reason: m.terminal_reason ?? null, num_turns: m.num_turns, stop_reason: m.stop_reason ?? null, result: clipT(m.result) })
      if (r.how === 'timeout' || r.how === 'iterator-ended' || r.how === 'threw') { st.endedBy = r.how; break }
    }
    st.close = await E3.closeOne(q, input, proc)
    st.serverTimeoutApplied = ir?.mcp_servers_applied ?? null
    return analyze(st)
  }

  function analyze(st) {
    const holdFrom = st.call?.t ?? null
    const holdTo = st.answeredAt ?? null
    const recs = b.upstream.records.filter((r) => E2.isMain(r) && (r.toolNames ?? []).includes(`mcp__dsh__hold_${st.id}`)).sort((a, c) => a.seq - c.seq)
    const mains = recs.map((r) => {
      const body = E2.bodyOf(b, r)
      const last = body?.messages?.at(-1)
      const toolResults = (Array.isArray(last?.content) ? last.content : []).filter((c) => c.type === 'tool_result').map((c) => ({ tool_use_id: c.tool_use_id, is_error: c.is_error ?? null, text: clipT(E2.textOfResult(c)) }))
      const bg = E2.findText(body, 'moved to the background').length > 0 || E2.findText(body, 'still running after').length > 0
      const pushHits = E2.findText(body, `[e3:${st.id}] message sent while`).map((h) => ({ role: h.role, in: h.in }))
      const notif = E2.findText(body, 'task-notification').length + E2.findText(body, '<task').length
      return { seq: r.seq, t: r.t, duringHold: holdFrom != null && r.t > holdFrom && (holdTo == null || r.t < holdTo), outcome: r.outcome, messages: body?.messages?.length ?? null, lastRole: last?.role ?? null, toolResults, backgroundText: bg, pushHits, notificationHits: notif }
    })
    const mainDuringHold = mains.filter((m) => m.duringHold)
    const backgrounded = mains.some((m) => m.backgroundText) || st.sdk.some((m) => m.type === 'user' && Array.isArray(m.content) && m.content.some((c) => BG_RE.test(c.text ?? '')))
    const sdkDuringHold = holdFrom == null ? [] : st.sdk.filter((m) => m.t > holdFrom && (holdTo == null || m.t < holdTo))
    const countBy = (xs) => Object.entries(xs.reduce((a, m) => { const k = `${m.type}${m.subtype ? '/' + m.subtype : ''}${m.ev ? ':' + m.ev : ''}`; a[k] = (a[k] ?? 0) + 1; return a }, {})).map(([k, n]) => `${k}×${n}`)
    const afterAnswer = mains.filter((m) => holdTo != null && m.t >= holdTo)
    const firstAfter = afterAnswer[0] ?? null
    return {
      id: st.id, model: st.model, setting, holdMs: st.holdMs, push: st.push, forced: st.forced,
      queryAt: st.t0, callAt: holdFrom, answeredAt: holdTo, heldMs: holdFrom != null && holdTo != null ? holdTo - holdFrom : null, pushedAt: st.pushedAt,
      mcpAbort: st.mcpAbort,
      mainRequests: mains.length, mains,
      mainDuringHold: mainDuringHold.map((m) => ({ seq: m.seq, t: m.t, toolResults: m.toolResults, pushHits: m.pushHits })),
      backgrounded,
      firstMainAfterAnswer: firstAfter ? { seq: firstAfter.seq, t: firstAfter.t, toolResults: firstAfter.toolResults, pushHits: firstAfter.pushHits } : null,
      pushFirstSeenIn: (() => { const m = mains.find((x) => x.pushHits.length); return m ? { seq: m.seq, t: m.t, duringHold: m.duringHold, where: m.pushHits } : null })(),
      sdkDuringHold: countBy(sdkDuringHold),
      taskMessages: st.sdk.filter((m) => m.type === 'system' && /task|background/.test(m.subtype ?? '')),
      results: st.results,
      endedBy: st.endedBy ?? null,
      close: st.close,
      serverTimeoutApplied: st.serverTimeoutApplied,
      sdkTimeline: st.sdk.filter((m) => m.type !== 'stream_event' || ['message_start', 'message_stop'].includes(m.ev)),
    }
  }

  const longP = Promise.all(longs.map((s) => one(s, longMs)))
  const shortRows = []
  for (const s of shorts) shortRows.push(await one(s, shortMs))
  const longRows = await longP
  const rows = [...longRows, ...shortRows]

  // 长挂起窗口里，假上游收到的 Messages 以外的请求（不分 query：遥测一类没有 query 的标记）
  const windows = longRows.filter((r) => r.callAt != null).map((r) => {
    const inWin = b.upstream.records.filter((x) => x.t > r.callAt && x.t < (r.answeredAt ?? Infinity))
    const by = {}
    for (const x of inWin) { const k = `${x.method} ${x.host ?? ''}${(x.path ?? '').replace(/\?.*$/, '')} → ${x.outcome}`; by[k] = (by[k] ?? 0) + 1 }
    return { id: r.id, from: r.callAt, to: r.answeredAt, requests: inWin.length, messagesRequests: inWin.filter((x) => E2.isMessages(x)).length, byPath: by }
  })
  b.evidence('e3-hold', { setting, longMs, shortMs, pushAfterMs, serverTimeoutMs, rows, longWindows: windows })

  // 结论（每个 query 一行，写进 notes；判定只在 check 里）
  for (const r of rows) {
    b.note(`${r.id}（${r.model}${r.push ? '，挂起中推 user' : ''}${r.forced ? '，CLAUDE_AUTO_BACKGROUND_TASKS=1' : ''}）：挂了 ${r.heldMs} ms；挂起中主请求 ${r.mainDuringHold.length} 个；转后台 ${r.backgrounded}；MCP 调用被 CLI 取消 ${r.mcpAbort ? JSON.stringify(r.mcpAbort) : '没有'}；主请求共 ${r.mainRequests} 个；result ${JSON.stringify(r.results.map((x) => [x.subtype, x.terminal_reason, x.num_turns, x.result]))}；挂起中的 SDK 消息 ${JSON.stringify(r.sdkDuringHold)}；推的 user 首次出现在 ${JSON.stringify(r.pushFirstSeenIn)}；关到退出 ${r.close?.closeToExitMs} ms`)
  }
  for (const w of windows) b.note(`长挂起 ${w.id} 的窗口（${w.from}–${w.to} ms）里假上游收到 ${w.requests} 个请求，Messages ${w.messagesRequests} 个：${JSON.stringify(w.byPath)}`)

  for (const r of rows) {
    b.check(`${r.id}：调用挂满了 ${r.holdMs} ms、CLI 没有取消它，之后有 result`, r.heldMs != null && r.heldMs >= r.holdMs - 1000 && !r.mcpAbort && r.results.length >= 1, { heldMs: r.heldMs, mcpAbort: r.mcpAbort, results: r.results })
  }
  if (setting !== 'unset') {
    for (const r of rows) {
      const okShape = r.mainDuringHold.length === 0 && !r.backgrounded && r.firstMainAfterAnswer?.toolResults?.some((t) => t.text.includes(`held ${r.id}`) && !t.is_error) && r.results.length === 1 && r.results[0].subtype === 'success' && !r.results[0].is_error && r.results[0].terminal_reason === 'completed'
      b.check(`${r.id}（${setting}）：挂起中 0 个主请求、没有转后台，交结果后的主请求以「held」结果结尾，同一回合 completed`, okShape, { mainDuringHold: r.mainDuringHold, backgrounded: r.backgrounded, firstMainAfterAnswer: r.firstMainAfterAnswer, results: r.results })
      if (r.push) b.check(`${r.id}（${setting}）：挂起中推的 user 没有提前进请求，进的是交结果之后的那个主请求`, r.pushFirstSeenIn && !r.pushFirstSeenIn.duringHold && r.pushFirstSeenIn.seq === r.firstMainAfterAnswer?.seq, { pushFirstSeenIn: r.pushFirstSeenIn, firstMainAfterAnswer: r.firstMainAfterAnswer })
    }
  }
}
