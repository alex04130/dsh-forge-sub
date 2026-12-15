// 第 7 行（方案 4.6；G38，EX E5-3）：回合中重载插件。
// 两个会话：甲在采样中（假上游回第一段文字后停住），乙挂在 h1_gate 上（答复者挂 15 秒再批）。两个都到位之后，重载本进程里的插件
// （Loader 行 entry.update，同 E5 V3b 的重载法）。
// 预期：甲在途的流以 TRANSPORT 结束，DSH 在新实例上重试、这一轮照常完成，旧对象之后不再交出任何东西；重载之后此刻表全空（全部 none）；
// 乙批了之后交结果那一步在新实例上重建，以结果结尾的用续跑话重建（C-resume：CLI 在结果后面加「Continue from where you left off.」）；
// 新实例 id（重载后起的 CLI 的项目目录名不同），旧实例的 forge-bridge-<id>/ 被它自己收尾时删掉。
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { holdHandler, queue, userTexts } from '../lib/upstream.mjs'
import { adapterTap, bridgeDirs, clearCooldowns, config, endView, installGate, openSession, prepare, product, reloadModule, servingView, spawnBrief, until, GATE_TOOL, ROUTE } from '../lib/inside.mjs'

export const meta = { id: 'r07-reload-mid-turn', title: '第 7 行：回合中重载插件', timeoutMs: 300_000 }

const TAG = { a: 'H1 row 7 session A', b: 'H1 row 7 session B' }
const RESUME = 'Continue from where you left off.'

/** @param {any} h */
export async function run(h) {
  await clearCooldowns(h)
  const p = await prepare(h)
  const prod = await product()
  const gate = installGate(h, () => ({ holdMs: 15_000, outcome: 'allowed-once' }))
  const gateName = NATIVE_PREFIX + prod.toNative(GATE_TOOL)
  /** @type {any[]} */
  const stallLog = []
  let aAsked = 0
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => {
      const texts = userTexts(req.body)
      if (texts.includes(TAG.a)) {
        aAsked += 1
        return aAsked === 1 ? { handler: holdHandler('stall-after-text', { text: 'H1 row 7 A partial', maxMs: 90_000, now: p.now, log: stallLog }), label: 'a-stall' } : { text: 'H1 row 7 A answered on the new instance.', label: 'a-retry' }
      }
      if (texts.includes(TAG.b)) return JSON.stringify(req.body.messages).includes('"tool_result"') ? { text: 'H1 row 7 B done after the rebuild.', label: 'b-end' } : { text: 'Asking for approval.', toolUse: { name: gateName, input: { note: 'r7' } }, label: 'b-gate' }
      return { text: 'H1 row 7: not this row.', label: 'foreign' }
    },
  }))
  const sa = await openSession(h, p.c.model)
  const sb = await openSession(h, p.c.model)
  const before = { a: h.lastSeq(sa), b: h.lastSeq(sb) }
  await h.say(sb, TAG.b + ': pass the gate.')
  await until(() => gate.log.length >= 1, { timeoutMs: 120_000, what: '乙问到审批' })
  await h.say(sa, TAG.a + ': start talking.')
  await p.up.waitFor((r) => r.outcome === 'answered:a-stall', 120_000)
  await until(() => p.own(TAG.a).spawns.some((s) => s.stdout.some((/** @type {any} */ f) => f.type === 'stream_event' && f.event === 'content_block_delta')), { timeoutMs: 30_000, what: '甲的 CLI 转出文字' })
  await h.sleep(500)
  const tap = adapterTap(h)
  const oldRequests = tap.requests.filter((r) => r.sessionId === sa || r.sessionId === sb)
  const dirsBefore = bridgeDirs()
  const servingBefore = await servingView(h)
  const projectBefore = [...new Set(p.spawns().map((s) => s.projectDir).filter(Boolean))]
  const reloadAt = p.now()
  const reloaded = await reloadModule(h, { idleMs: (config().bridgeConfig?.idleMs ?? 600_000) + 1_000 })
  // 新实例的适配器登记好之后再包一层旁观（旧对象的那一层还在，看它之后交不交东西）
  await until(() => h.service('llm').adapters?.get?.(ROUTE)?.adapter?.__h1Tapped !== true, { timeoutMs: 30_000, what: '新实例登记了 forge-claude' }).catch(() => null)
  adapterTap(h)
  const servingRightAfter = await servingView(h).catch((e) => ({ error: String(e) }))
  const endA = await h.waitTurnEnd(sa, { afterSeq: before.a, timeoutMs: 120_000 })
  const endB = await h.waitTurnEnd(sb, { afterSeq: before.b, timeoutMs: 120_000 })
  await h.waitIdle(sa, { timeoutMs: 60_000 })
  await h.waitIdle(sb, { timeoutMs: 60_000 })
  await h.sleep(2_000)
  const dirsAfter = bridgeDirs()

  const aReqs = tap.requests.filter((r) => r.sessionId === sa)
  const oldA = aReqs.find((r) => r.t < reloadAt) ?? null
  const chunksAfter = oldRequests.flatMap((r) => r.chunks.filter((/** @type {any} */ ch) => ch.t > (oldA?.end?.t ?? reloadAt)))
  const projectAfter = [...new Set(p.spawns().filter((s) => s.t > reloadAt).map((s) => s.projectDir).filter(Boolean))]
  const bMains = p.own(TAG.b).mains
  const bLast = bMains.at(-1) === undefined ? null : p.body(/** @type {any} */ (bMains.at(-1)))
  // 5.x 一族最后一条是 CLI 的 role:system（环境）：看最后一条 user
  const bLastUser = (bLast?.messages ?? []).filter((/** @type {any} */ m) => m.role === 'user').at(-1) ?? null
  const bResume = JSON.stringify(bLastUser ?? '').includes(RESUME)
  const bSpawnsAfter = p.own(TAG.b).spawns.filter((s) => s.t > reloadAt)
  const oldDir = dirsBefore.map((d) => d.dir).filter((d) => projectBefore.includes(d))

  h.check('重载答 ok', reloaded === 'ok', { reloaded })
  h.check('甲在途的流以 TRANSPORT 结束（重载之后）', oldA !== null && oldA.end?.kind === 'threw' && (oldA.end.code === 'TRANSPORT' || oldA.end.failureCode === 'TRANSPORT') && oldA.end.t >= reloadAt, { oldA: oldA === null ? null : { t: oldA.t, end: oldA.end, chunks: oldA.chunks.map((/** @type {any} */ c) => c.type) } })
  // 重试那一次可能在新实例的适配器被包上旁观之前就交来了：按假上游的记录（a-retry 在重载之后答出）与重载之后起的 CLI 认
  const aRetry = p.records().filter((r) => r.outcome === 'answered:a-retry' && r.t > reloadAt)
  const aSpawnsAfter = p.own(TAG.a).spawns.filter((s) => s.t > reloadAt)
  h.check('DSH 在新实例上重试，甲这一轮照常完成', endView(endA).kind === 'completed' && aRetry.length === 1 && aSpawnsAfter.length === 1 && aSpawnsAfter[0].projectDir !== null && !projectBefore.includes(aSpawnsAfter[0].projectDir)
    && JSON.stringify(h.events(sa)).includes('H1 row 7 A answered on the new instance.'),
    { end: endView(endA), aRetry: aRetry.map((r) => ({ seq: r.seq, t: r.t })), aSpawnsAfter: aSpawnsAfter.map(spawnBrief), aReqsTapped: aReqs.map((r) => ({ n: r.n, t: r.t, end: r.end })) })
  h.check('旧对象之后不再交出任何东西', chunksAfter.length === 0, { chunksAfter })
  h.check('重载之后此刻表全空（全部 none）', Array.isArray(/** @type {any} */ (servingRightAfter).sessions) && /** @type {any} */ (servingRightAfter).sessions.filter((/** @type {any} */ s) => s.sessionId === sa || s.sessionId === sb).length === 0,
    { before: servingBefore, rightAfter: servingRightAfter })
  h.check('乙：批了之后在新实例上重建，以结果结尾的用续跑话重建，这一轮照常完成', endView(endB).kind === 'completed' && bSpawnsAfter.length === 1 && bResume,
    { end: endView(endB), bSpawnsAfter: bSpawnsAfter.map(spawnBrief), bLastUserHead: JSON.stringify(bLastUser ?? '').slice(0, 300) })
  h.check('新实例 id：重载之后起的 CLI 的项目目录名与之前的不同', projectBefore.length >= 1 && projectAfter.length >= 1 && projectAfter.every((d) => !projectBefore.includes(d)), { projectBefore, projectAfter })
  h.check('旧实例目录里的会话文件被它自己收尾时删掉（文件数 0）', oldDir.length >= 1 && oldDir.every((d) => (dirsAfter.find((x) => x.dir === d)?.files ?? 0) === 0), { oldDir, dirsAfter })
  h.check('旧实例的 forge-bridge-<id>/ 被它自己收尾时删掉', oldDir.length >= 1 && oldDir.every((d) => !dirsAfter.some((x) => x.dir === d)), { dirsBefore, dirsAfter, oldDir })
  h.evidence('observations', { stallLog, reloadAt, gate: gate.log, oldRequests: oldRequests.map((r) => ({ n: r.n, t: r.t, sessionA: r.sessionId === sa, end: r.end, chunks: r.chunks.length })) })
  h.evidence('spawns', p.spawns().map(spawnBrief))
  return { projectBefore, projectAfter }
}
