// 第 5 行（方案 4.6）：审批中按停止再发消息。模型调 h1_gate，答复者一直挂着；问到之后按停止（agent.cancel({ kind: 'user' })，与网页的停止按钮同一条路），
// 这一轮结束后人再说一句。
// 预期：continue（交错误结果、推新 user）：不另起进程，同一个 CLI 会话里下一次 Messages 请求带着出错的工具结果与新的 user。
// 顺带记观察 1（审批中按停时 CLI 发不发 result：这时原生不在采样，桥不中断它）。
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { queue } from '../lib/upstream.mjs'
import { compareStep, installGate, mainSpawns, openSession, prepare, product, saveRequests, sayAndWait, spawnBrief, until, GATE_TOOL } from '../lib/inside.mjs'

export const meta = { id: 'r5-stop-approval', title: '第 5 行：审批中按停止再发消息', timeoutMs: 240_000 }

const FOLLOW_UP = 'H1 row 5: after the stop, carry on.'

/** @param {any} h */
export async function run(h) {
  const p = await prepare(h)
  const prod = await product()
  const gate = installGate(h, () => ({ untilAbort: true }))
  const gateName = NATIVE_PREFIX + prod.toNative(GATE_TOOL)
  p.up.script(queue([{ text: 'Asking for approval.', toolUse: { name: gateName, input: { note: 'h1 row 5' } }, label: 'gate' }, { text: 'H1 row 5 done.', label: 'end' }]))

  const sessionId = await openSession(h, p.c.model)
  const before = h.lastSeq(sessionId)
  await h.say(sessionId, 'H1 row 5: pass the gate.')
  await until(() => gate.log.length > 0, { timeoutMs: 90_000, what: '审批问到' })
  await h.sleep(1_000)
  const cancelAt = p.now()
  ;(await h.agent(sessionId)).cancel({ kind: 'user' })
  const end1 = await h.waitTurnEnd(sessionId, { afterSeq: before, timeoutMs: 60_000 })
  await h.waitIdle(sessionId, { timeoutMs: 60_000 })
  const t2 = await sayAndWait(h, sessionId, FOLLOW_UP)

  const spawns = p.spawns()
  const main = mainSpawns(spawns)
  const mains = p.mains()
  const dsh = p.requests().filter((r) => r.sessionId === sessionId)
  saveRequests(dsh)
  const headers = [...new Set(mains.map((r) => r.sessionHeader))]
  const callId = mains[0]?.toolUseIds?.[0] ?? null
  h.check('审批被取消（按停）、第一轮以取消结束', gate.log.length === 1 && gate.log[0].outcome === 'cancelled' && gate.log[0].decidedAt >= cancelAt && /cancel|abort|interrupt/i.test(JSON.stringify(end1.data?.reason ?? null)),
    { gate: gate.log, cancelAt, reason: end1.data?.reason ?? null })
  h.check('第二轮正常结束，助手的话对上剧本', t2.reason?.kind === 'completed' && t2.text.includes('H1 row 5 done.'), { reason: t2.reason, text: t2.text })
  h.check('continue：一个主路径进程、两次 Messages 主循环请求、同一个 CLI 会话', main.length === 1 && mains.length === 2 && headers.length === 1,
    { spawns: spawns.map(spawnBrief), mains: mains.map((r) => ({ seq: r.seq, t: r.t, account: r.account, outcome: r.outcome })), distinctSessionHeaders: headers.length })

  const step2 = dsh.at(-1) !== undefined && mains[1] !== undefined ? compareStep(prod, /** @type {any} */ (dsh.at(-1)), p.body(mains[1])) : null
  h.evidence('step2', step2)
  const wire = mains[1] === undefined ? null : p.body(mains[1])
  const lastUser = wire?.messages?.at(-1)
  const blocks = Array.isArray(lastUser?.content) ? lastUser.content : []
  const result = blocks.find((/** @type {any} */ b) => b.type === 'tool_result' && b.tool_use_id === callId)
  h.check('交出的是出错的工具结果（对着那次 h1_gate 调用）', result !== undefined && result.is_error === true, { callId, resultIsError: result?.is_error ?? null, blockTypes: blocks.map((/** @type {any} */ b) => b.type) })
  const users = main[0]?.stdin.filter((/** @type {any} */ f) => f.type === 'user') ?? []
  h.check('新 user 推给了同一个原生', users.some((/** @type {any} */ f) => f.text.includes(FOLLOW_UP)), { users })
  h.check('交结果的那次请求与 DSH 的请求逐项对上', step2 !== null && step2.items.firstDifference === null, step2?.items)

  const after = (main[0]?.stdout ?? []).filter((/** @type {any} */ f) => f.t >= cancelAt && f.t < (mains[1]?.t ?? Infinity))
  h.evidence('observations', {
    o1_resultBetweenStopAndNextRequest: after.filter((/** @type {any} */ f) => f.type === 'result').map((/** @type {any} */ f) => ({ t: f.t, subtype: f.subtype, terminalReason: f.terminalReason })),
    interruptFrames: (main[0]?.stdin ?? []).filter((/** @type {any} */ f) => f.type === 'control_request' && f.subtype === 'interrupt').length,
    cliAdded: step2?.cliAdded ?? null,
  })
  h.evidence('spawns', spawns.map(spawnBrief))
  return { gate: gate.log, users }
}
