// 第 9 行（方案 4.6；MB §7 第 1 期第 7 项）：剧本路由（接缝小样的 seams-fake）↔ forge-claude，含回合中途。
// run.mjs 带 --bridge-config '{"contextWindow":100000,"contextWindows":{"claude-sonnet-4-6":200000}}' 起。
// DSH 0.2.3 的 compaction-basic（H1b 第一次跑时读到）：阈值 = min(0.8×窗口, 窗口 − 预留 − 65536)，留尾 = 0.16×(窗口 − 预留)；换模型时
// 只有尾部之前还有可压的才压得下去，最早那条就是大段文字时报 MODEL_SWITCH_COMPACTION_FAILED（「no safe compaction range」）。所以大段文字后面
// 再跟一条比留尾长的中段文字，四个模型各取所需的窗口：
//   进桥：剧本路由的 roomy（20 万窗口，不压）上 A1（20 万字符）、A2（6.6 万字符），换到 forge-claude 的 claude-sonnet-5-5（10 万窗口）
//     再说一句 → 换模型时压缩，摘要请求打到换走之前的剧本路由；
//   出桥（回合中途）：换到 forge-claude 的 claude-sonnet-4-6（20 万窗口，不压）上 C1（20 万字符）、C1b（6.6 万字符），再一轮里模型调 h1_gate，
//     挂起中换到剧本路由的 tight（10 万窗口）→ 交结果那一步之前压缩，摘要请求打到 forge-claude，走一次性路径（purpose compaction，
//     起一个一次性进程）；这一步落到剧本路由上答完。
// 预期：两个方向都不报 MODEL_SWITCH_COMPACTION_FAILED；摘要请求打到换走之前的路由（换出桥时走一次性路径）。
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { anyToolResult, queue } from '../lib/upstream.mjs'
import { clearCooldowns, config, endView, installGate, openSession, prepare, product, sayAndWait, spawnBrief, until, GATE_TOOL, ROUTE } from '../lib/inside.mjs'

export const meta = { id: 'r09-route-switch', title: '第 9 行：剧本路由 ↔ forge-claude，含回合中途', timeoutMs: 420_000 }

const FAKE = 'seams-fake'
const ROOMY = 'roomy'
const TIGHT = 'tight'
const WIDE_BRIDGE_MODEL = 'claude-sonnet-4-6'
const BIG = 200_000
const MID = 66_000
/** 一次性进程：system/init 里没有工具。 @param {any} s */
const isOneShot = (s) => s.stdout.some((/** @type {any} */ f) => f.type === 'system' && f.subtype === 'init' && f.tools === 0)
const big = (/** @type {string} */ tag, n = BIG) => `${tag} ` + 'lorem ipsum dolor sit amet '.repeat(Math.ceil(n / 27)).slice(0, n)

/** @param {any} h */
export async function run(h) {
  h.check(`台子给 forge-claude 的窗口：缺省 100000，${WIDE_BRIDGE_MODEL} 200000（--bridge-config）`, config().bridgeConfig?.contextWindow === 100_000 && config().bridgeConfig?.contextWindows?.[WIDE_BRIDGE_MODEL] === 200_000, { bridgeConfig: config().bridgeConfig })
  await clearCooldowns(h)
  const p = await prepare(h)
  const prod = await product()
  const gate = installGate(h, () => ({ holdMs: 8_000, outcome: 'allowed-once' }))
  const gateName = NATIVE_PREFIX + prod.toNative(GATE_TOOL)
  h.fake.defineModel(ROOMY, { contextWindow: 200_000 })
  h.fake.defineModel(TIGHT, { contextWindow: 100_000 })
  h.fake.onPurpose('compaction', { text: 'H1 row 9 summary written by the scripted route.' })
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => (anyToolResult(req.body) && !/H1 row 9 C2/.test(JSON.stringify(req.body?.messages?.at(-1) ?? {}))
      ? { text: 'H1 row 9 bridge after gate (should not be asked: the step moved to the scripted route).', label: 'unexpected-after-gate' }
      : /H1 row 9 C2/.test(JSON.stringify(req.body?.messages?.at(-1) ?? {})) ? { text: 'Asking for approval.', toolUse: { name: gateName, input: { note: 'r9' } }, label: 'gate' }
        : { text: 'H1 row 9 bridge answer.', label: 'bridge' }),
    other: { text: 'H1 row 9 summary written by the bridge (one-shot).', label: 'one-shot' },
  }))

  // 进桥
  const { sessionId } = await h.createSession({ preset: 'standard', cwd: h.layout.work })
  const agent = await h.agent(sessionId)
  agent.model.select({ provider: FAKE, model: ROOMY })
  h.fake.script(sessionId, [{ text: 'A1 ok' }, { text: 'A2 ok' }, { text: 'H1 row 9 C2 done on the scripted route.' }])
  const a1 = await sayAndWait(h, sessionId, big('H1 row 9 A1'))
  const a2 = await sayAndWait(h, sessionId, big('H1 row 9 A2', MID))
  const fakeSummariesBefore = h.fake.requests({ purpose: 'compaction' }).length
  const bridgeCompactionBefore = p.requests().filter((r) => r.purpose === 'compaction').length
  agent.model.select({ provider: ROUTE, model: p.c.model })
  const b = await sayAndWait(h, sessionId, 'H1 row 9 B: now on the bridge.', { timeoutMs: 180_000 })
  const fakeSummariesIn = h.fake.requests({ purpose: 'compaction' }).length - fakeSummariesBefore
  const bridgeCompactionIn = p.requests().filter((r) => r.purpose === 'compaction').length - bridgeCompactionBefore
  const eventsB = h.events(sessionId).filter((/** @type {any} */ e) => e.seq > b.before)
  h.check('进桥：这一轮照常答完（不报 MODEL_SWITCH_COMPACTION_FAILED），答的是桥', endView(a1.end).kind === 'completed' && endView(a2.end).kind === 'completed' && endView(b.end).kind === 'completed' && b.text.includes('H1 row 9 bridge answer'),
    { ends: [endView(a1.end), endView(a2.end), endView(b.end)], text: b.text })
  h.check('进桥：真的压缩了，摘要请求打到换走之前的剧本路由（桥上没有 compaction 请求）', fakeSummariesIn === 1 && bridgeCompactionIn === 0 && eventsB.some((/** @type {any} */ e) => e.type === 'compaction/summary'),
    { fakeSummariesIn, bridgeCompactionIn, compactionEvents: eventsB.filter((/** @type {any} */ e) => String(e.type).startsWith('compaction/')).map((/** @type {any} */ e) => e.type) })

  // 出桥（回合中途）：先在桥里换到窗口大的模型（不压），再放大段文字
  agent.model.select({ provider: ROUTE, model: WIDE_BRIDGE_MODEL })
  const c1 = await sayAndWait(h, sessionId, big('H1 row 9 C1'), { timeoutMs: 180_000 })
  const c1b = await sayAndWait(h, sessionId, big('H1 row 9 C1b', MID), { timeoutMs: 180_000 })
  const shotsBefore = p.spawns().filter(isOneShot).length
  const fakeSummariesBeforeOut = h.fake.requests({ purpose: 'compaction' }).length
  const before = h.lastSeq(sessionId)
  await h.say(sessionId, 'H1 row 9 C2: pass the gate.')
  await until(() => gate.log.length >= 1, { timeoutMs: 120_000, what: '问到审批' })
  await h.sleep(1_000)
  agent.model.select({ provider: FAKE, model: TIGHT })
  const endC2 = await h.waitTurnEnd(sessionId, { afterSeq: before, timeoutMs: 180_000 })
  await h.waitIdle(sessionId, { timeoutMs: 60_000 })
  const eventsC = h.events(sessionId).filter((/** @type {any} */ e) => e.seq > before)
  const bridgeSummaries = p.requests().filter((r) => r.purpose === 'compaction')
  const shots = p.spawns().filter(isOneShot).slice(shotsBefore)
  const fakeSummariesOut = h.fake.requests({ purpose: 'compaction' }).length - fakeSummariesBeforeOut
  const failures = h.events(sessionId).filter((/** @type {any} */ e) => JSON.stringify(e.data ?? {}).includes('MODEL_SWITCH_COMPACTION_FAILED')).length
  h.check('出桥：大段文字那一轮在桥上答完；回合中途换回剧本路由后这一轮照常答完、最后一步落在剧本路由上', endView(c1.end).kind === 'completed' && endView(c1b.end).kind === 'completed' && endView(endC2).kind === 'completed'
    && JSON.stringify(eventsC).includes('H1 row 9 C2 done on the scripted route.'), { c1: endView(c1.end), c1b: endView(c1b.end), c2: endView(endC2) })
  h.check('出桥：摘要请求打到换走之前的 forge-claude，走一次性路径（purpose compaction、起了一个一次性进程、用完退了），剧本路由上没有摘要请求',
    bridgeSummaries.length === 1 && shots.length === 1 && shots[0].exit !== null && fakeSummariesOut === 0 && eventsC.some((/** @type {any} */ e) => e.type === 'compaction/summary'),
    { bridgeSummaries: bridgeSummaries.map((r) => ({ purpose: r.purpose, sessionId: r.sessionId === sessionId, messages: r.messages.length })), shots: shots.map(spawnBrief), fakeSummariesOut })
  h.check('整段没有 MODEL_SWITCH_COMPACTION_FAILED', failures === 0, { failures })
  h.evidence('spawns', p.spawns().map(spawnBrief))
  h.evidence('mains', p.records().filter((r) => r.path?.startsWith('/v1/messages')).map((r) => ({ seq: r.seq, outcome: r.outcome, toolCount: r.toolCount, bodyBytes: r.bodyBytes })))
  return { fakeSummariesIn, bridgeSummaries: bridgeSummaries.length }
}
