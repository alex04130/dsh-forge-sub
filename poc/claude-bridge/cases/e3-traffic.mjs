// E3（N8）：CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC 设与不设，CLI 发出的全部请求与行为差在哪。
// 同一个沙箱里依次跑（不并行，好按时间窗把每个请求归给一次运行）：每次一个 query，模型调一次工具、挂 holdMs、交结果、答完、关掉。
// 代理路上 CLI 去 Anthropic 一族主机的请求全都经假上游（Messages 以外一律 404），别的主机的 CONNECT 一律 403，所以假上游的记录就是全部出站请求。
//   node run.mjs cases/e3-traffic.mjs --way proxy --model claude-sonnet-5-5 --timeout 900 --args '{"reps":2,"holdMs":90000}'
export const meta = { id: 'e3-traffic', title: 'E3：DISABLE_NONESSENTIAL_TRAFFIC 设与不设的请求差（N8）' }

export async function run(b) {
  const E2 = await import(new URL('./lib/e2-common.mjs', import.meta.url))
  const E3 = await import(new URL('./lib/e3-common.mjs', import.meta.url))
  const reps = Number(b.args.reps ?? 2)
  const holdMs = Number(b.args.holdMs ?? 90_000)
  const order = b.args.order ?? ['unset', 'set']
  const clipT = (s) => b.clip(String(s ?? ''), 200, 80)
  let cur = null
  b.upstream.script((req) => {
    if (!cur || req.reqClass !== 'main') return { text: 'ok', label: 'other' }
    cur.main += 1
    return cur.main === 1 ? { toolUse: { name: 'mcp__dsh__hold', input: {} }, label: `${cur.name}:call` } : { text: `done ${cur.name}`, label: `${cur.name}:text` }
  })

  const runs = []
  for (let rep = 1; rep <= reps; rep += 1) {
    for (const setting of order) {
      const name = `${setting}-${rep}`
      const st = { name, setting, rep, main: 0, sdk: [] }
      cur = st
      const proc = {}
      const input = b.input()
      const server = b.dshServer({ tools: [{ name: 'hold', description: 'Waits (bench).', parameters: { type: 'object', properties: {} } }], timeout: 40 * 60_000, onCall: async () => { st.callAt = b.now(); await b.sleep(holdMs); st.answeredAt = b.now(); return { content: [{ type: 'text', text: 'held' }] } } })
      const env = setting === 'set' ? { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } : {}
      st.from = b.now()
      const q = b.sdk.query({ prompt: input, options: b.options({ mcpServers: { dsh: server }, env, spawnClaudeCodeProcess: E3.trackingSpawner(proc) }) })
      input.push(b.user(`[e3-traffic:${name}] call the hold tool once`))
      const r = await b.drain(q, { timeoutMs: holdMs + 120_000, onMessage: (m) => st.sdk.push(E3.summ(m, b.now(), clipT)) })
      st.resultAt = b.now()
      st.result = r.messages.filter((m) => m.type === 'result').map((m) => [m.subtype, m.is_error, m.terminal_reason, clipT(m.result)])
      await b.sleep(3000)
      st.closeAt = b.now()
      st.close = await E3.closeOne(q, input, proc, 8000)
      await b.sleep(4000)
      st.to = b.now()
      cur = null
      const recs = b.upstream.records.filter((x) => x.t >= st.from && x.t < st.to)
      const key = (x) => `${x.method} ${(x.host ?? '').replace(/:443$/, '')}${(x.path ?? '').replace(/\?.*$/, '').replace(/sdk-[A-Za-z0-9]+/, 'sdk-<id>')}${x.reqClass ? ` [${x.reqClass}]` : ''} → ${String(x.outcome ?? '').startsWith('answered') ? 'answered' : x.outcome}`
      const by = {}
      for (const x of recs) by[key(x)] = (by[key(x)] ?? 0) + 1
      const firstMsg = recs.find((x) => E2.isMessages(x))
      const phase = (x) => (st.callAt == null || x.t < st.callAt ? 'start' : st.answeredAt == null || x.t < st.answeredAt ? 'hold' : x.t < st.closeAt ? 'after' : 'close')
      const byPhase = {}
      for (const x of recs) { const k = `${phase(x)} ${key(x)}`; byPhase[k] = (byPhase[k] ?? 0) + 1 }
      runs.push({
        name, setting, rep, result: st.result, requests: recs.length, messagesRequests: recs.filter((x) => E2.isMessages(x)).length,
        byPath: by, byPhase, firstMessagesSinceQueryMs: firstMsg ? firstMsg.t - st.from : null,
        closeToExitMs: st.close.closeToExitMs, exited: st.close.exited,
        timeline: recs.map((x) => ({ sinceQuery: x.t - st.from, method: x.method, host: x.host, path: (x.path ?? '').replace(/\?.*$/, ''), reqClass: x.reqClass, outcome: x.outcome })),
        sdkTypes: [...new Set(st.sdk.map((m) => `${m.type}${m.subtype ? '/' + m.subtype : ''}`))],
      })
      await b.sleep(1000)
    }
  }
  const union = [...new Set(runs.flatMap((r) => Object.keys(r.byPath)))].sort()
  const table = union.map((k) => ({ request: k, ...Object.fromEntries(runs.map((r) => [r.name, r.byPath[k] ?? 0])) }))
  const onlyUnset = union.filter((k) => runs.filter((r) => r.setting === 'unset').some((r) => r.byPath[k]) && !runs.filter((r) => r.setting === 'set').some((r) => r.byPath[k]))
  const onlySet = union.filter((k) => runs.filter((r) => r.setting === 'set').some((r) => r.byPath[k]) && !runs.filter((r) => r.setting === 'unset').some((r) => r.byPath[k]))
  b.evidence('e3-traffic', { reps, holdMs, runs, table, onlyUnset, onlySet })
  for (const r of runs) b.note(`${r.name}：请求 ${r.requests} 个（Messages ${r.messagesRequests}）；首个 Messages ${r.firstMessagesSinceQueryMs} ms；关到退出 ${r.closeToExitMs} ms；result ${JSON.stringify(r.result)}`)
  b.note(`只在不设时出现：${JSON.stringify(onlyUnset)}`)
  b.note(`只在设了时出现：${JSON.stringify(onlySet)}`)
  for (const r of runs) b.check(`${r.name}：答完了（同一回合 completed）`, r.result.length === 1 && r.result[0][0] === 'success' && r.result[0][2] === 'completed', { result: r.result })
}
