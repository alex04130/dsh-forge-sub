// 第 4 行（方案 4.6）：采样中按停止。假上游答第一个 Messages 请求时发出 message_start 与一段文字增量，然后停住（不收尾），
// 等 DSH 收到那段文字后按停止（agent.cancel({ kind: 'user' })，与网页的停止按钮同一条路）。
// 预期：原生在 signal 后 10 ms 内中断（stdin 上 interrupt 控制帧的时刻减 DSH 交给桥的 signal 中止的时刻）；之后不起进程。
// 顺带记观察 1（中断之后 CLI 还发不发 result）。
import { queue } from '../lib/upstream.mjs'
import { mainSpawns, openSession, prepare, saveRequests, spawnBrief, until } from '../lib/inside.mjs'

export const meta = { id: 'r4-stop-sampling', title: '第 4 行：采样中按停止', timeoutMs: 180_000 }

const STALL_LIMIT_MS = 60_000
const WATCH_AFTER_MS = 5_000

/** @param {any} h */
export async function run(h) {
  const p = await prepare(h)
  /** @type {{ closedAt: number | null, endedBy: string | null }} */
  const stall = { closedAt: null, endedBy: null }
  const stallHandler = (/** @type {any} */ req, /** @type {import('node:http').ServerResponse} */ res) => {
    const model = req.body?.model ?? 'harness-model'
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': 'req_h1_stall' })
    const send = (/** @type {string} */ name, /** @type {any} */ data) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
    send('message_start', { type: 'message_start', message: { id: 'msg_h1_stall', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } })
    send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'H1 row 4 partial' } })
    // 停住：连接被关（CLI 中断）就收手；兜底 STALL_LIMIT_MS 后自己收尾
    const timer = setTimeout(() => { stall.endedBy = 'limit'; res.end() }, STALL_LIMIT_MS)
    res.on('close', () => { clearTimeout(timer); stall.closedAt ??= p.now(); stall.endedBy ??= 'client-closed' })
  }
  p.up.script(queue([{ handler: stallHandler, label: 'stall' }]))

  const sessionId = await openSession(h, p.c.model)
  const before = h.lastSeq(sessionId)
  await h.say(sessionId, 'H1 row 4: start talking, you will be stopped.')
  await p.up.waitFor((r) => r.outcome === 'answered:stall', 90_000)
  // DSH 那边收到了那段文字（会话事件里出现助手的增量，或 CLI 的 stdout 上有文字增量）再按停
  await until(() => mainSpawns(p.spawns())[0]?.stdout.some((/** @type {any} */ f) => f.type === 'stream_event' && f.event === 'content_block_delta'), { timeoutMs: 30_000, what: 'CLI 转出文字增量' })
  await h.sleep(500)
  const cancelAt = p.now()
  ;(await h.agent(sessionId)).cancel({ kind: 'user' })
  const end = await h.waitTurnEnd(sessionId, { afterSeq: before, timeoutMs: 60_000 })
  await h.waitIdle(sessionId, { timeoutMs: 60_000 })
  await h.sleep(WATCH_AFTER_MS)

  const spawns = p.spawns()
  const main = mainSpawns(spawns)
  const dsh = p.requests().filter((r) => r.sessionId === sessionId)
  saveRequests(dsh)
  const abortedAt = dsh[0]?.abortedAt ?? null
  const interrupt = main[0]?.stdin.find((/** @type {any} */ f) => f.type === 'control_request' && f.subtype === 'interrupt') ?? null
  const lagMs = interrupt !== null && abortedAt !== null ? interrupt.t - abortedAt : null
  h.check('DSH 交给桥的 signal 中止了（按停之后）', abortedAt !== null && abortedAt >= cancelAt, { cancelAt, abortedAt })
  h.check('原生在 signal 后 10 ms 内中断（stdin 上的 interrupt 控制帧）', lagMs !== null && lagMs >= 0 && lagMs <= 10, { abortedAt, interruptAt: interrupt?.t ?? null, lagMs })
  h.check('之后不起进程：整段只有一个主路径进程，按停之后没有新起的 Claude Code 进程', main.length === 1 && spawns.filter((s) => s.t > cancelAt).length === 0,
    { spawns: spawns.map(spawnBrief), cancelAt })
  h.check('DSH 只交给桥一次（按停之后没有再采样）', dsh.length === 1, { dsh: dsh.map((r) => ({ n: r.n, t: r.t, abortedAt: r.abortedAt })) })
  h.check('这一轮以取消结束', /cancel|abort|interrupt/i.test(JSON.stringify(end.data?.reason ?? null)), { reason: end.data?.reason ?? null })

  const after = interrupt === null ? [] : (main[0]?.stdout ?? []).filter((/** @type {any} */ f) => f.t >= interrupt.t)
  const observations = {
    o1_resultAfterInterrupt: after.filter((/** @type {any} */ f) => f.type === 'result').map((/** @type {any} */ f) => ({ t: f.t, subtype: f.subtype, isError: f.isError, terminalReason: f.terminalReason })),
    stdoutAfterInterrupt: after.map((/** @type {any} */ f) => `${f.type}${f.subtype ? '/' + f.subtype : ''}${f.event ? ':' + f.event : ''}`),
    upstreamStall: stall,
    childExit: main[0]?.exit ?? null,
  }
  h.evidence('observations', observations)
  h.evidence('spawns', spawns.map(spawnBrief))
  return { lagMs, observations }
}
