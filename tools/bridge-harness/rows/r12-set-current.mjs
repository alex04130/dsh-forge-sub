// 第 12 行（方案 4.6）：两个假账号，循环中途面板「设为当前」。
// 两个会话（甲、乙）各在登录型号上起回合，模型调 h1_gate（经 DSH 真审批服务问人，答复者挂 10 秒再批）；两个都挂起之后，经面板的 HTTP 路由
// POST /api/subscription/pools/set-current 把当前号换成长期 token 型。批了之后两个会话的下一步（交结果）都该落到新号上、在新号上重建。
// 甲的那一步在新号上：假上游先 2 秒什么都不发、再发第一个文字块、再停 2 秒才收尾，两段各读一次此刻表（GET /bridge/sessions）。
// 预期：所有会话下一步落到新号、在新号上重建；此刻表在新号首块到时更新；没有一个卡住。
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { anyToolResult, queue, userTexts } from '../lib/upstream.mjs'
import { clearCooldowns, endView, installGate, mainSpawns, openSession, panelHttp, prepare, product, servingView, spawnBrief, switchCount, switchesSince, until, GATE_TOOL } from '../lib/inside.mjs'

export const meta = { id: 'r12-set-current', title: '第 12 行：循环中途面板「设为当前」', timeoutMs: 300_000 }

const HOLD_MS = 10_000
const TAG = { a: 'H1 row 12 session A', b: 'H1 row 12 session B' }

/** @param {any} h */
export async function run(h) {
  await clearCooldowns(h)
  const p = await prepare(h, { account: 'login' })
  const prod = await product()
  const gate = installGate(h, () => ({ holdMs: HOLD_MS, outcome: 'allowed-once' }))
  const gateName = NATIVE_PREFIX + prod.toNative(GATE_TOOL)
  /** @type {Record<string, any>} */
  const samples = { beforeFirstBlock: null, afterFirstBlock: null }
  // 甲在新号上的那一步：先不发、再发首块、再停，各读一次此刻表
  const slowOnNew = (/** @type {any} */ req, /** @type {import('node:http').ServerResponse} */ res) => {
    const model = req.body?.model ?? 'harness-model'
    const send = (/** @type {string} */ name, /** @type {any} */ data) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
    ;(async () => {
      await h.sleep(2_000)
      samples.beforeFirstBlock = await servingView(h).catch((e) => ({ error: String(e) }))
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': 'req_h1_r12' })
      send('message_start', { type: 'message_start', message: { id: 'msg_h1_r12', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } })
      send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'H1 row 12 A done on the new account.' } })
      await h.sleep(2_000)
      samples.afterFirstBlock = await servingView(h).catch((e) => ({ error: String(e) }))
      send('content_block_stop', { type: 'content_block_stop', index: 0 })
      send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } })
      send('message_stop', { type: 'message_stop' })
      res.end()
    })().catch(() => { try { res.destroy() } catch { /* 已关 */ } })
  }
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => {
      const isA = userTexts(req.body).includes(TAG.a)
      if (!anyToolResult(req.body)) return { text: 'Asking for approval.', toolUse: { name: gateName, input: { note: isA ? 'a' : 'b' } }, label: isA ? 'gate-a' : 'gate-b' }
      if (isA && req.account === 'token') return { handler: slowOnNew, label: 'a-end-slow' }
      return { text: `H1 row 12 ${isA ? 'A' : 'B'} done.`, label: isA ? 'end-a' : 'end-b' }
    },
  }))
  const switchesBefore = switchCount(h)

  const sa = await openSession(h, p.c.model)
  const sb = await openSession(h, p.c.model)
  const before = { a: h.lastSeq(sa), b: h.lastSeq(sb) }
  await h.say(sa, TAG.a + ': pass the gate.')
  await h.say(sb, TAG.b + ': pass the gate.')
  await until(() => gate.log.length >= 2, { timeoutMs: 120_000, what: '两个会话都问到审批' })
  await h.sleep(1_000)
  const servingWhileSuspended = await servingView(h)
  const setAt = p.now()
  const set = await panelHttp(h).post('/pools/set-current', { provider: 'claude', accountId: p.c.accounts.token.accountId })
  const endA = await h.waitTurnEnd(sa, { afterSeq: before.a, timeoutMs: 120_000 })
  const endB = await h.waitTurnEnd(sb, { afterSeq: before.b, timeoutMs: 120_000 })
  await h.waitIdle(sa, { timeoutMs: 60_000 })
  await h.waitIdle(sb, { timeoutMs: 60_000 })
  const servingAfter = await servingView(h)

  const mains = p.mains().map((r) => ({ seq: r.seq, t: r.t, account: r.account, outcome: r.outcome, session: r.sessionHeader }))
  const spawns = p.spawns()
  const main = mainSpawns(spawns)
  const afterSet = mains.filter((r) => r.t > setAt)
  h.check('面板的「设为当前」答 200、当前号是长期 token 型', set.status === 200 && set.body?.current?.accountId === p.c.accounts.token.accountId, { status: set.status, current: set.body?.current?.accountId === p.c.accounts.token.accountId })
  h.check('切号记录多一条，by panel、从登录型到长期 token 型', JSON.stringify(switchesSince(h, switchesBefore)) === JSON.stringify([{ by: 'panel', reason: null, from: 'login', to: 'token' }]), switchesSince(h, switchesBefore))
  h.check('两个会话都挂在审批上时「设为当前」（两个都在登录型号上起的回合）', gate.log.every((g) => g.askedAt < setAt && g.decidedAt > setAt) && mains.filter((r) => r.t < setAt).every((r) => r.account === 'login') && mains.filter((r) => r.t < setAt).length === 2,
    { gate: gate.log, setAt, mains })
  h.check('没有一个卡住：两个会话的这一轮都正常结束', endView(endA).kind === 'completed' && endView(endB).kind === 'completed', { a: endView(endA), b: endView(endB) })
  h.check('所有会话的下一步落到新号：换号之后的 Messages 主循环请求都在长期 token 型上，两个会话各一个', afterSet.length === 2 && afterSet.every((r) => r.account === 'token'), { afterSet })
  const tokenSpawns = main.filter((s) => s.oauthEnv === 'token' && s.t > setAt)
  h.check('在新号上重建：换号之后起了两个主路径进程（各会话一个），都带长期 token 型自己的令牌（环境里，不在参数里）', tokenSpawns.length === 2 && tokenSpawns.every((s) => s.argvHasToken.length === 0) && main.length === 4,
    { spawns: spawns.map(spawnBrief), setAt })
  h.check('此刻表：换号之前两个会话都在登录型号上、挂起', servingWhileSuspended.sessions.filter((/** @type {any} */ s) => s.sessionId === sa || s.sessionId === sb).every((/** @type {any} */ s) => s.account === 'login' && s.state === 'suspended'),
    servingWhileSuspended)
  const rowOf = (/** @type {any} */ view, /** @type {string} */ sid) => view?.sessions?.find((/** @type {any} */ s) => s.sessionId === sid) ?? null
  h.check('此刻表在新号首块到时更新：甲在新号上首块之前不是新号，首块之后是新号', rowOf(samples.beforeFirstBlock, sa)?.account !== 'token' && rowOf(samples.afterFirstBlock, sa)?.account === 'token',
    { before: rowOf(samples.beforeFirstBlock, sa), after: rowOf(samples.afterFirstBlock, sa) })
  h.check('之后此刻表上两个会话都在新号上，最近一次重建的原因写着', [sa, sb].every((sid) => rowOf(servingAfter, sid)?.account === 'token' && typeof rowOf(servingAfter, sid)?.lastRebuild === 'string'),
    { a: rowOf(servingAfter, sa), b: rowOf(servingAfter, sb) })
  h.evidence('mains', mains)
  h.evidence('serving', { whileSuspended: servingWhileSuspended, samples, after: servingAfter })
  h.evidence('spawns', spawns.map(spawnBrief))
  return { mains, rebuildReasons: [rowOf(servingAfter, sa)?.lastRebuild ?? null, rowOf(servingAfter, sb)?.lastRebuild ?? null] }
}
