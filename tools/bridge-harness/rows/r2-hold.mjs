// 第 2 行（方案 4.6）：审批挂 12 分钟再批。模型调 h1_gate（经 DSH 真审批服务问人），答复者挂 12 分钟后批；之后一句话收尾。只跑一次（实打实 12 分钟）。
// 预期：尾部多一条时间读数（standard 预设的 time-context，缺省每 10 分钟一条）、走 continue；挂起中上游 0 个 Messages 请求，
// CLI 每 30 s 一条 tool_progress（E3）。CLAUDE_AUTO_BACKGROUND_TASKS 由 run.mjs 的 --dsh-env 放进 DSH 进程的环境：白名单不让它进子进程。
// 读数在线上的位置照这一版 DSH（US3，lib/pure.mjs 的 readingPlacement）：0.2.3-alpha.2 的读数不带外框，CLI 把它当插话放进交结果的那条 user 消息；
// 0.2.3-alpha.3 起（含 0.3）DSH 给读数套了 <system-reminder> 外框，CLI 把它放成工具结果之后单独一条 role:'system' 消息。外框产品不剥、位置产品不改。
import { NATIVE_PREFIX, REMINDER_PREFIX, gaps, pushedReading, readingOnWire, readingPlacement, readingWhereExpected } from '../lib/pure.mjs'
import { queue } from '../lib/upstream.mjs'
import { compareStep, installGate, mainSpawns, openSession, prepare, product, runningDshVersion, saveRequests, sayAndWait, spawnBrief, GATE_TOOL } from '../lib/inside.mjs'

export const meta = { id: 'r2-hold', title: '第 2 行：审批挂 12 分钟再批', timeoutMs: 16 * 60_000 }

const HOLD_MS = 12 * 60_000
const PROGRESS = { everyMs: 30_000, slackMs: 5_000 }
const TIME_KIND = 'time-context'

/** @param {any} h */
export async function run(h) {
  const p = await prepare(h)
  const prod = await product()
  const gate = installGate(h, () => ({ holdMs: HOLD_MS, outcome: 'allowed-once' }))
  const gateName = NATIVE_PREFIX + prod.toNative(GATE_TOOL)
  p.up.script(queue([{ text: 'Asking for approval.', toolUse: { name: gateName, input: { note: 'h1 row 2' } }, label: 'gate' }, { text: 'H1 row 2 done.', label: 'end' }]))

  const sessionId = await openSession(h, p.c.model)
  const turn = await sayAndWait(h, sessionId, 'H1 row 2: pass the gate, it takes a while.', { timeoutMs: 15 * 60_000 })

  const spawns = p.spawns()
  const main = mainSpawns(spawns)
  const mains = p.mains()
  const dsh = p.requests().filter((r) => r.sessionId === sessionId)
  saveRequests(dsh)
  const headers = [...new Set(mains.map((r) => r.sessionHeader))]
  const g = gate.log[0]
  h.check('这一轮正常结束，助手的话对上剧本', turn.reason?.kind === 'completed' && turn.text.includes('H1 row 2 done.'), { reason: turn.reason, text: turn.text })
  h.check('审批问了一次、挂满 12 分钟后批了', gate.log.length === 1 && g?.outcome === 'allowed-once' && g.decidedAt - g.askedAt >= HOLD_MS - 50, { gate: gate.log })

  const during = p.records().filter((r) => typeof r.path === 'string' && r.path.startsWith('/v1/messages') && r.t > g.askedAt && r.t < g.decidedAt)
  h.check('挂起中上游 0 个 Messages 请求', during.length === 0, { during: during.map((r) => ({ seq: r.seq, t: r.t, reqClass: r.reqClass })) })

  const progress = (main[0]?.stdout ?? []).filter((/** @type {any} */ f) => f.type === 'tool_progress' && f.t > g.askedAt && f.t <= g.decidedAt + 1_000)
  const between = gaps(progress.map((/** @type {any} */ f) => f.t))
  const want = Math.floor(HOLD_MS / PROGRESS.everyMs) - 2
  h.check('挂起中 CLI 每 30 s 一条 tool_progress', progress.length >= want && between.every((d) => Math.abs(d - PROGRESS.everyMs) <= PROGRESS.slackMs),
    { count: progress.length, atLeast: want, gapsMs: { min: Math.min(...between), max: Math.max(...between) }, firstAfterAskMs: progress.length === 0 ? null : progress[0].t - g.askedAt, lastElapsed: progress.at(-1)?.elapsed ?? null })

  h.check('CLAUDE_AUTO_BACKGROUND_TASKS 在 DSH 进程的环境里，白名单不让它进主路径子进程', process.env.CLAUDE_AUTO_BACKGROUND_TASKS === '1' && main.length > 0 && main.every((s) => s.autoBackgroundTasks === null && !s.envNames.includes('CLAUDE_AUTO_BACKGROUND_TASKS')),
    { inDshProcess: process.env.CLAUDE_AUTO_BACKGROUND_TASKS ?? null, inChildren: main.map((s) => s.autoBackgroundTasks) })

  h.check('continue：一个主路径进程、两次 Messages 主循环请求、同一个 CLI 会话，第二次在批了之后', main.length === 1 && mains.length === 2 && headers.length === 1 && mains[1].t > g.decidedAt,
    { spawns: spawns.map(spawnBrief), mains: mains.map((r) => ({ seq: r.seq, t: r.t, account: r.account, outcome: r.outcome })), distinctSessionHeaders: headers.length })

  const timeReadings = (/** @type {any} */ r) => r.messages.filter((/** @type {any} */ m) => m.role === 'user' && m.source?.kind === TIME_KIND).length
  const lastTool = dsh[1] === undefined ? -1 : dsh[1].messages.findLastIndex((/** @type {any} */ m) => m.role === 'tool')
  const tail = dsh[1] === undefined ? [] : dsh[1].messages.slice(lastTool + 1)
  h.check('交结果那一步的尾部多一条时间读数（工具结果之后）', dsh.length === 2 && timeReadings(dsh[1]) === timeReadings(dsh[0]) + 1 && tail.some((/** @type {any} */ m) => m.source?.kind === TIME_KIND),
    { readings: dsh.map(timeReadings), tail: tail.map((/** @type {any} */ m) => ({ role: m.role, kind: m.source?.kind ?? null })) })

  // 找推送按 DSH 尾部那条读数的原文（UT4）：DSH 0.3 的读数带 <system-reminder> 外框，不再以 `Time sampled` 开头
  const users = main[0]?.stdin.filter((/** @type {any} */ f) => f.type === 'user') ?? []
  const readings = tail.filter((/** @type {any} */ m) => m.source?.kind === TIME_KIND)
    .map((/** @type {any} */ m) => (Array.isArray(m.content) ? m.content : []).filter((/** @type {any} */ b) => b?.type === 'text').map((/** @type {any} */ b) => String(b.text ?? '')).join(''))
  const pushed = pushedReading(users, readings)
  const dshVersion = runningDshVersion()
  const placement = readingPlacement(dshVersion)
  h.check('时间读数推给同一个原生、priority:\'next\'，带不带外框照这一版 DSH', pushed?.priority === 'next' && placement !== null && readings.length > 0 && readings.every((r) => r.startsWith(REMINDER_PREFIX) === placement.framed),
    { found: pushed !== null, dshVersion, placement, framed: readings.map((r) => r.startsWith(REMINDER_PREFIX)), users: users.map((/** @type {any} */ u) => ({ t: u.t, priority: u.priority, head: u.text.slice(0, 48) })) })

  const body2 = mains[1] !== undefined ? p.body(mains[1]) : null
  const step2 = dsh[1] !== undefined && body2 !== null ? compareStep(prod, dsh[1], body2, { readings, readingKind: placement?.k ?? 'user-text' }) : null
  const where = body2 === null || readings.length !== 1 ? null : readingOnWire(body2, /** @type {string} */ (readings[0]))
  h.evidence('step2', step2 === null ? null : { ...step2, dshVersion, placement, readingOnWire: where })
  const inSystem = placement?.role === 'system' ? 1 : 0
  h.check('交结果的那次请求与 DSH 的请求逐项对上，时间读数在这一版该在的地方（0.2.3-alpha.2：交结果那条 user 里的插话；0.3：结果之后单独一条 system 消息，原文连外框）',
    step2 !== null && step2.items.firstDifference === null && step2.cliAdded.midTurnWrapped === 1 && step2.cliAdded.midTurnInSystem === inSystem && readingWhereExpected(where, placement),
    { dshVersion, placement, items: step2?.items, cliAdded: step2?.cliAdded, readingOnWire: where })
  h.evidence('spawns', spawns.map(spawnBrief))
  return { gate: gate.log, progress: progress.length }
}
