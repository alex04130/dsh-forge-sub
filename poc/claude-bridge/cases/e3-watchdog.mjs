// E3（N7）：上游停滞与暂时性失败时，CLI 自己的看门狗与内部重试怎样做，桥的 5 分钟停滞计时（MB §5.1：任何一条 SDK 消息都算事件）
// 误不误判。每个情景一个 query，并行跑；假上游按工具名 scn_<情景> 分辨请求属于哪个情景，按「这个情景的第几次主请求」答：
//
//   pre6          第 1 次：6 分钟不回响应头，之后照常答；第 2 次起照常答
//   start6        第 1 次：回响应头与 message_start，然后 6 分钟什么都不发，之后发完；第 2 次起照常答
//   block6        第 1 次：回到第一个文字块的第一段 delta，然后 6 分钟什么都不发，之后发完；第 2 次起照常答
//   ping6         同 block6，但停的 6 分钟里每 15 秒发一个 SSE ping（真上游长思考时的样子）
//   prePersist    每一次都不回响应头（停 30 分钟）：CLI 什么时候放弃、交出什么
//   blockPersist  每一次都在第一段 delta 之后停 30 分钟
//   pingPersist   每一次都在第一段 delta 之后停 30 分钟，其间每 15 秒一个 ping：有 ping 时 CLI 最多等多久
//   pre6slow      第 1 次 6 分钟不回响应头；第 2 次（CLI 的 no_response 重试）slowMs（缺省 400 秒）之后才回，然后照常答：
//                 CLI 自己等得到，桥的计时（api_retry 之后 300 秒没有消息）会不会先开火
//   block6nf      同 block6，子进程另设 CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=1（对照：不让 CLI 回退成非流式时它怎样恢复）
//   r429x3        前 3 次 429 rate_limit_error（无额度头，retry-after: 5），第 4 次照常
//   r429all       每次都是这样的 429
//   o529x3        前 3 次 529 overloaded_error，第 4 次照常
//   o529all       每次 529
//   x500all       每次 500 api_error
//
// CLI 回退成非流式（stream:false）时照样答 JSON（停滞情景里非流式那次也照这个情景的规矩停）。
//   node run.mjs cases/e3-watchdog.mjs --way proxy --model claude-sonnet-5-5 --timeout 1800 --args '{"scenarios":["pre6","start6"]}'
//   --args 另收 stallMs（缺省 360000）、persistMs（1800000）、pingEveryMs（15000）、maxWaitMs（1560000）、limitMs（300000，桥的停滞计时）
export const meta = { id: 'e3-watchdog', title: 'E3：上游停滞、429、529 时 CLI 的看门狗与内部重试，桥的停滞计时误不误判（N7）' }

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

export async function run(b) {
  const E2 = await import(new URL('./lib/e2-common.mjs', import.meta.url))
  const E3 = await import(new URL('./lib/e3-common.mjs', import.meta.url))
  const scenarios = b.args.scenarios ?? ['pre6', 'start6', 'block6', 'ping6', 'prePersist', 'blockPersist', 'r429x3', 'r429all', 'o529x3', 'o529all', 'x500all']
  const stallMs = Number(b.args.stallMs ?? 360_000)
  const persistMs = Number(b.args.persistMs ?? 1_800_000)
  const pingEveryMs = Number(b.args.pingEveryMs ?? 15_000)
  const maxWaitMs = Number(b.args.maxWaitMs ?? 1_560_000)
  const limitMs = Number(b.args.limitMs ?? 300_000)
  const slowMs = Number(b.args.slowMs ?? 400_000)
  const clipT = (s) => b.clip(String(s ?? ''), 260, 120)
  b.note(`情景 ${scenarios.join(', ')}；停 ${stallMs} ms；持续停 ${persistMs} ms；ping 每 ${pingEveryMs} ms；每个情景至多等 ${maxWaitMs} ms；桥的停滞计时按 ${limitMs} ms 算`)

  const ST = new Map()
  const okAnswer = (st, n) => ({ label: `${st.id}:ok${n}`, handler: (req, res) => answerOk(st, n, req, res) })
  function answerOk(st, n, req, res) {
    const a = { n, seq: req.seq, t: b.now(), stream: req.body?.stream ?? null, kind: 'ok' }
    st.attempts.push(a)
    const id = `msg_e3_${st.id}_${n}`
    if (req.body?.stream === false) return E3.writeJsonMessage(res, { model: req.body?.model, id, text: `recovered ${st.id} #${n}` })
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': `req_${id}` })
    E3.writeTextStream(res, { model: req.body?.model, id, text: `recovered ${st.id} #${n}` })
  }
  /** kind: 'pre' 不回响应头；'start' 回到 message_start；'block' 回到第一段文字 delta。停 ms（每 pingMs 发 ping），没被关掉就把这次答完。 */
  async function stall(st, n, req, res, kind, ms, pingMs = 0) {
    const a = { n, seq: req.seq, t: b.now(), stream: req.body?.stream ?? null, kind, closedAt: null, finished: false, pings: 0 }
    st.attempts.push(a)
    let finishing = false
    res.on('close', () => { if (!finishing) a.closedAt = b.now() })
    res.on('error', () => {})
    const id = `msg_e3_${st.id}_${n}`
    const model = req.body?.model
    if (req.body?.stream === false) {
      const w = await E3.waitOrClose(res, ms)
      if (w === 'closed') return
      finishing = true
      E3.writeJsonMessage(res, { model, id, text: `late ${st.id} #${n}` })
      a.finished = b.now()
      return
    }
    if (kind === 'pre') {
      const w = await E3.waitOrClose(res, ms)
      if (w === 'closed') return
      finishing = true
      try { res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': `req_${id}` }) } catch { return }
      E3.writeTextStream(res, { model, id, text: `late ${st.id} #${n}` })
      a.finished = b.now()
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': `req_${id}` })
    E3.sse(res, 'message_start', E3.messageStart(model, id))
    if (kind === 'block') {
      E3.sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      E3.sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `partial ${st.id} #${n} ` } })
    }
    a.headAt = b.now()
    const until = b.now() + ms
    while (b.now() < until) {
      const step = pingMs > 0 ? Math.min(pingMs, until - b.now()) : until - b.now()
      const w = await E3.waitOrClose(res, step)
      if (w === 'closed') return
      if (pingMs > 0 && b.now() < until) { if (E3.sse(res, 'ping', { type: 'ping' })) a.pings += 1 }
    }
    finishing = true
    E3.writeTextStream(res, { model, id, text: `late ${st.id} #${n}`, startAlreadySent: true, blockAlreadyStarted: kind === 'block' })
    a.finished = b.now()
  }
  const err = (st, n, status, type, headers = {}) => ({ label: `${st.id}:${status}#${n}`, error: { status, type, message: `bench ${type} (${st.id} #${n})`, headers }, _n: n })
  const PLAN = {
    pre6: (st, n) => (n === 1 ? { label: `${st.id}:stall#1`, handler: (q, r) => stall(st, n, q, r, 'pre', stallMs) } : okAnswer(st, n)),
    start6: (st, n) => (n === 1 ? { label: `${st.id}:stall#1`, handler: (q, r) => stall(st, n, q, r, 'start', stallMs) } : okAnswer(st, n)),
    block6: (st, n) => (n === 1 ? { label: `${st.id}:stall#1`, handler: (q, r) => stall(st, n, q, r, 'block', stallMs) } : okAnswer(st, n)),
    ping6: (st, n) => (n === 1 ? { label: `${st.id}:stall#1`, handler: (q, r) => stall(st, n, q, r, 'block', stallMs, pingEveryMs) } : okAnswer(st, n)),
    prePersist: (st, n) => ({ label: `${st.id}:stall#${n}`, handler: (q, r) => stall(st, n, q, r, 'pre', persistMs) }),
    blockPersist: (st, n) => ({ label: `${st.id}:stall#${n}`, handler: (q, r) => stall(st, n, q, r, 'block', persistMs) }),
    pingPersist: (st, n) => ({ label: `${st.id}:stall#${n}`, handler: (q, r) => stall(st, n, q, r, 'block', persistMs, pingEveryMs) }),
    pre6slow: (st, n) => (n === 1 ? { label: `${st.id}:stall#1`, handler: (q, r) => stall(st, n, q, r, 'pre', stallMs) } : n === 2 ? { label: `${st.id}:slow#2`, handler: (q, r) => stall(st, n, q, r, 'pre', slowMs) } : okAnswer(st, n)),
    block6nf: (st, n) => (n === 1 ? { label: `${st.id}:stall#1`, handler: (q, r) => stall(st, n, q, r, 'block', stallMs) } : okAnswer(st, n)),
    r429x3: (st, n) => (n <= 3 ? err(st, n, 429, 'rate_limit_error', { 'retry-after': '5' }) : okAnswer(st, n)),
    r429all: (st, n) => err(st, n, 429, 'rate_limit_error', { 'retry-after': '5' }),
    o529x3: (st, n) => (n <= 3 ? err(st, n, 529, 'overloaded_error') : okAnswer(st, n)),
    o529all: (st, n) => err(st, n, 529, 'overloaded_error'),
    x500all: (st, n) => err(st, n, 500, 'api_error'),
  }
  for (const s of scenarios) if (!PLAN[s]) throw new Error(`没有这个情景：${s}`)
  /** 个别情景的子进程环境（其余照台子缺省，即 3.3 的产品值） */
  const ENV = { block6nf: { CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1' } }

  b.upstream.script((req) => {
    const names = Array.isArray(req.body?.tools) ? req.body.tools.map((t) => t.name) : []
    const tn = names.find((n) => /^mcp__dsh__scn_/.test(n ?? ''))
    if (!tn) return { text: 'ok', label: 'other' }
    const st = ST.get(tn.slice('mcp__dsh__scn_'.length))
    if (!st) return { text: 'ok', label: 'unknown-scenario' }
    st.requests.push({ seq: req.seq, t: b.now(), reqClass: req.reqClass, stream: req.body?.stream ?? null })
    if (req.reqClass !== 'main') return { text: 'ok', label: `${st.id}:non-main` }
    st.n += 1
    const step = PLAN[st.id](st, st.n)
    if (step.error) st.attempts.push({ n: st.n, seq: req.seq, t: b.now(), stream: req.body?.stream ?? null, kind: `error ${step.error.status}` })
    return step
  })

  async function one(id) {
    const st = { id, n: 0, attempts: [], requests: [], sdk: [], results: [] }
    ST.set(id, st)
    const proc = {}
    const input = b.input()
    const server = b.dshServer({ tools: [{ name: `scn_${id}`, description: 'Bench scenario marker; do not call.', parameters: { type: 'object', properties: {} } }], timeout: 40 * 60_000, onCall: async () => ({ content: [{ type: 'text', text: 'unused' }] }) })
    const debugFile = join(b.runDir, 'logs', `cli-debug-${id}.log`)
    st.t0 = b.now()
    const q = b.sdk.query({ prompt: input, options: b.options({ mcpServers: { dsh: server }, env: ENV[id] ?? {}, debugFile, spawnClaudeCodeProcess: E3.trackingSpawner(proc) }) })
    input.push(b.user(`[scn:${id}] say hi`))
    st.pushedAt = b.now()
    const r = await b.drain(q, { timeoutMs: maxWaitMs, onMessage: (m) => { st.sdk.push(E3.summ(m, b.now(), clipT)) } })
    st.endedBy = r.how
    st.endedAt = b.now()
    for (const m of r.messages.filter((x) => x.type === 'result')) st.results.push({ t: b.now(), subtype: m.subtype, is_error: m.is_error, terminal_reason: m.terminal_reason ?? null, api_error_status: m.api_error_status ?? null, num_turns: m.num_turns, result: clipT(m.result), errors: m.errors ?? null })
    st.close = await E3.closeOne(q, input, proc)
    // debug 日志里与看门狗、重试、超时有关的行（只摘关键词所在的行，去布局）
    st.debug = []
    if (existsSync(debugFile)) {
      const re = /watchdog|idle|stall|first.?byte|no data|timed? ?out|timeout|retry|retrying|attempt|overloaded|529|429|non-?streaming|fallback|abort/i
      for (const line of readFileSync(debugFile, 'utf8').split('\n')) if (re.test(line) && !/event_logging|growthbook|statsig|\/api\/eval/i.test(line)) st.debug.push(b.clip(b.scrub(line), 300, 120))
      st.debug = st.debug.slice(0, 120)
    }
    return analyze(st)
  }

  function analyze(st) {
    const end = st.results[0]?.t ?? st.endedAt
    const g = E3.gaps(st.sdk, st.pushedAt, end, limitMs)
    // 对照：桥若不把 ping 当事件（CLI 会转发上游的 ping，也会在非流式回退时自己发 ping）
    const gNoPing = E3.gaps(st.sdk.filter((m) => !(m.type === 'stream_event' && m.ev === 'ping')), st.pushedAt, end, limitMs)
    const retries = st.sdk.filter((m) => m.type === 'system' && m.subtype === 'api_retry')
    const assistantErrors = st.sdk.filter((m) => m.type === 'assistant' && m.error).map((m) => ({ t: m.t, error: m.error, content: m.content }))
    const res = st.results[0] ?? null
    const recovered = Boolean(res && !res.is_error && /recovered|late|partial/.test(res.result ?? ''))
    const firstMain = st.attempts[0]?.t ?? null
    return {
      id: st.id, pushedAt: st.pushedAt, endedBy: st.endedBy, endedAt: st.endedAt,
      result: res, recovered, resultAfterMs: res ? res.t - st.pushedAt : null,
      attempts: st.attempts.map((a) => ({ ...a, sincePush: a.t - st.pushedAt, closedAfterMs: a.closedAt ? a.closedAt - (a.headAt ?? a.t) : null, closedSincePush: a.closedAt ? a.closedAt - st.pushedAt : null })),
      mainAttempts: st.attempts.length, nonMainRequests: st.requests.filter((r) => r.reqClass !== 'main').length,
      apiRetries: retries.map((m) => ({ sincePush: m.t - st.pushedAt, attempt: m.attempt, max_retries: m.max_retries, retry_delay_ms: m.retry_delay_ms, error_status: m.error_status, error: m.error, no_response: m.no_response })),
      assistantErrors,
      sdkGapMax: { ms: g.max.ms, fromSincePush: g.max.from != null ? g.max.from - st.pushedAt : null, toSincePush: g.max.to != null ? g.max.to - st.pushedAt : null },
      bridgeTimerWouldFire: g.over.map((o) => ({ atSincePush: o.timerWouldFireAt - st.pushedAt, gapMs: o.ms })),
      // 误判：桥的计时会在 CLI 自己交出结局之前开火，而那次结局是成功（CLI 本来能自己恢复）
      misjudge: g.over.length > 0 && recovered,
      ignoringPings: { gapMax: gNoPing.max.ms, wouldFire: gNoPing.over.map((o) => ({ atSincePush: o.timerWouldFireAt - st.pushedAt, gapMs: o.ms })), misjudge: gNoPing.over.length > 0 && recovered },
      firstMainSincePush: firstMain != null ? firstMain - st.pushedAt : null,
      close: st.close,
      sdkTimeline: st.sdk.filter((m) => m.type !== 'stream_event' || !['content_block_delta'].includes(m.ev)).map((m) => ({ ...m, sincePush: m.t - st.pushedAt })),
      debug: st.debug,
    }
  }

  const rows = await Promise.all(scenarios.map((s) => one(s)))
  b.evidence('e3-watchdog', { stallMs, persistMs, pingEveryMs, maxWaitMs, limitMs, rows })
  for (const r of rows) {
    b.note(`${r.id}：主请求 ${r.mainAttempts} 次 ${JSON.stringify(r.attempts.map((a) => [a.kind, a.stream, Math.round(a.sincePush / 100) / 10, a.closedSincePush != null ? Math.round(a.closedSincePush / 100) / 10 : null]))}（[种类, stream, 到达 s, 被 CLI 关掉 s]）；api_retry ${JSON.stringify(r.apiRetries.map((x) => [Math.round(x.sincePush / 100) / 10, x.attempt, x.max_retries, x.retry_delay_ms, x.error_status, x.error, x.no_response]))}；result ${r.result ? JSON.stringify([r.result.subtype, r.result.is_error, r.result.terminal_reason, r.result.api_error_status, r.result.result]) : r.endedBy} 在 ${r.resultAfterMs} ms；SDK 消息最长间隔 ${r.sdkGapMax.ms} ms（${r.sdkGapMax.fromSincePush}–${r.sdkGapMax.toSincePush}）；桥 ${limitMs} ms 计时会开火 ${JSON.stringify(r.bridgeTimerWouldFire)}；误判 ${r.misjudge}`)
  }
  for (const r of rows) b.check(`${r.id}：跑完了（拿到 result，或到了至多等的时限并已关掉）`, r.result != null || r.endedBy === 'timeout', { endedBy: r.endedBy, result: r.result })
}
