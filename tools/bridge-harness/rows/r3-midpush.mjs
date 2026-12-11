// 第 3 行（方案 4.6）：挂起中插话。模型调 h1_gate（经 DSH 真审批服务问人，答复者挂 20 秒再批）；问到之后 5 秒，人以 steer 说一句。
// 预期：continue；插话并进交结果之后那次请求，带 CLI 的包装话「The user sent a new message while you were working: …」（5.x 是文字块，
// 4.x 在工具结果里面，E2-11）；推的是 priority:'next'。
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { queue } from '../lib/upstream.mjs'
import { compareStep, installGate, mainSpawns, openSession, prepare, product, saveRequests, spawnBrief, until, GATE_TOOL } from '../lib/inside.mjs'

export const meta = { id: 'r3-midpush', title: '第 3 行：挂起中插话', timeoutMs: 300_000 }

const INTERJECTION = 'H1 row 3 interjection: also mention the colour blue.'
const HOLD_MS = 20_000

/** @param {any} h */
export async function run(h) {
  const p = await prepare(h)
  const prod = await product()
  const gate = installGate(h, () => ({ holdMs: HOLD_MS, outcome: 'allowed-once' }))
  const gateName = NATIVE_PREFIX + prod.toNative(GATE_TOOL)
  p.up.script(queue([{ text: 'Asking for approval.', toolUse: { name: gateName, input: { note: 'h1 row 3' } }, label: 'gate' }, { text: 'H1 row 3 done.', label: 'end' }]))

  const sessionId = await openSession(h, p.c.model)
  const before = h.lastSeq(sessionId)
  await h.say(sessionId, 'H1 row 3: pass the gate.')
  await until(() => gate.log.length > 0, { timeoutMs: 90_000, what: '审批问到' })
  await h.sleep(5_000)
  const saidAt = p.now()
  await h.say(sessionId, INTERJECTION, { mode: 'steer' })
  const end = await h.waitTurnEnd(sessionId, { afterSeq: before, timeoutMs: 120_000 })
  await h.waitIdle(sessionId, { timeoutMs: 60_000 })

  const spawns = p.spawns()
  const main = mainSpawns(spawns)
  const mains = p.mains()
  const dsh = p.requests().filter((r) => r.sessionId === sessionId)
  saveRequests(dsh)
  const headers = [...new Set(mains.map((r) => r.sessionHeader))]
  const g = gate.log[0]
  h.check('这一轮正常结束', end.data?.reason?.kind === 'completed', { reason: end.data?.reason ?? null })
  h.check('审批问了一次、挂约 20 秒后批了、插话在挂起当中', gate.log.length === 1 && g?.outcome === 'allowed-once' && g.decidedAt - g.askedAt >= HOLD_MS - 50 && saidAt > g.askedAt && saidAt < g.decidedAt,
    { gate: gate.log, saidAt })
  h.check('continue：一个主路径进程、两次 Messages 主循环请求、同一个 CLI 会话', main.length === 1 && mains.length === 2 && headers.length === 1,
    { spawns: spawns.map(spawnBrief), mains: mains.map((r) => ({ seq: r.seq, t: r.t, account: r.account, outcome: r.outcome })), distinctSessionHeaders: headers.length })
  h.check('交结果的那一步之前上游没有别的 Messages 请求（插话没有单独起一次采样）', mains.length === 2 && mains[1].t > g.decidedAt, { decidedAt: g?.decidedAt, mainsAt: mains.map((r) => r.t) })

  const users = main[0]?.stdin.filter((/** @type {any} */ f) => f.type === 'user') ?? []
  const pushed = users.find((/** @type {any} */ f) => f.text.includes(INTERJECTION))
  h.check('插话推给原生用的是 priority:\'next\'', pushed?.priority === 'next', { users })

  const step2 = dsh[1] !== undefined && mains[1] !== undefined ? compareStep(prod, dsh[1], p.body(mains[1])) : null
  h.evidence('step2', step2)
  const family4 = /-4-/.test(p.c.model)
  h.check('插话并进交结果之后那次请求、带 CLI 的包装话', step2 !== null && step2.cliAdded.midTurnWrapped === 1, step2?.cliAdded)
  h.check(family4 ? '4.x：包装话在工具结果里面' : '5.x：包装话是一个文字块（不在工具结果里面）', step2 !== null && step2.cliAdded.midTurnInResult === (family4 ? 1 : 0), step2?.cliAdded)
  h.check('交结果的那次请求与 DSH 的请求逐项对上（去掉包装后插话在结果之后）', step2 !== null && step2.items.firstDifference === null, step2?.items)
  h.evidence('spawns', spawns.map(spawnBrief))
  return { gate: gate.log, users }
}
