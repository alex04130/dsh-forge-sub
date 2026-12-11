// 第 1 行（方案 4.6）：多轮带工具（continue、new-turn）。
// 第一轮：模型调 read（DSH 自带的工具）→ 结果 → 一句话收尾；第二轮（同一会话再说一句）：再调 read → 结果 → 收尾。共 4 次 Messages 主循环请求。
// 预期：一个进程、0 次重建；DSH 交给桥的每一次请求与它引出的那一次 Messages 请求对得上（system 去掉 system[0] 的归属块）；tools 只有 mcp__dsh__*、
// 没有 defer_loading；每个工具的 input_schema 与 DSH 给的 JSON Schema 逐字相同、只多 CLI 加的 eager_input_streaming。
// 顺带记观察 2（初始化先于第一条 user？）、3（tools/call 与 message_delta 的先后）、5（request/header 的形状）、6（说明有没有被截）、7（名字上限）。
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { queue } from '../lib/upstream.mjs'
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { compareStep, dispatchOrder, initOrder, mainSpawns, openSession, prepare, product, saveRequests, sayAndWait, shapeOf, spawnBrief, ROUTE } from '../lib/inside.mjs'

export const meta = { id: 'r1-tools', title: '第 1 行：多轮带工具（continue、new-turn）', timeoutMs: 300_000 }

const READ = NATIVE_PREFIX + 'read'

/** @param {any} h */
export async function run(h) {
  const p = await prepare(h)
  const prod = await product()
  const note = join(h.layout.work, 'h1-note.txt')
  writeFileSync(note, 'h1 harness note: line one\nline two\n')
  /** 按线上的工具表取 read 的名字（没有就照样发，让 CLI 答「没有这个工具」，下面的核对会红） */
  const readCall = (/** @type {any} */ req) => ({ text: 'Reading the note.', toolUse: { name: req.body.tools.find((/** @type {any} */ t) => t.name === READ)?.name ?? READ, input: { file_path: note } }, label: 'read' })
  p.up.script(queue([readCall, { text: 'H1 turn one done.', label: 'end-1' }, readCall, { text: 'H1 turn two done.', label: 'end-2' }]))

  const sessionId = await openSession(h, p.c.model)
  const t1 = await sayAndWait(h, sessionId, 'H1 row 1, turn one: read the note.')
  const t2 = await sayAndWait(h, sessionId, 'H1 row 1, turn two: read it again.')

  const spawns = p.spawns()
  const mains = p.mains()
  const dsh = p.requests().filter((r) => r.sessionId === sessionId)
  const main = mainSpawns(spawns)
  const headers = [...new Set(mains.map((r) => r.sessionHeader))]
  h.check('两轮都正常结束，助手的话对上剧本', t1.text.includes('H1 turn one done.') && t2.text.includes('H1 turn two done.'), { reasons: [t1.reason, t2.reason], texts: [t1.text, t2.text] })
  h.check('一个主路径进程（0 次重建）', main.length === 1, { spawns: spawns.map(spawnBrief) })
  h.check('4 次 Messages 主循环请求、同一个 CLI 会话、都在当前号上、模型对', mains.length === 4 && headers.length === 1 && mains.every((r) => r.account === p.account && r.model === p.c.model),
    { mains: mains.map((r) => ({ seq: r.seq, account: r.account, model: r.model, outcome: r.outcome, toolCount: r.toolCount })), distinctSessionHeaders: headers.length })
  h.check('DSH 交给桥 4 次', dsh.length === 4, { dsh: dsh.map((r) => ({ n: r.n, purpose: r.purpose, model: r.model, messages: r.messages.length, tools: r.tools.length })) })

  saveRequests(dsh)
  const steps = dsh.slice(0, 4).map((r, i) => (mains[i] === undefined ? null : compareStep(prod, r, p.body(mains[i]))))
  h.evidence('steps', steps)
  steps.forEach((s, i) => {
    if (s === null) { h.check(`第 ${i + 1} 步：有对应的 Messages 请求`, false); return }
    h.check(`第 ${i + 1} 步：消息逐项对上`, s.items.firstDifference === null, s.items)
    h.check(`第 ${i + 1} 步：system 的最后一块与 DSH 的头部 system 逐字相同（之前是归属块与 CLI 的固定块）`, s.system.equal, s.system)
    h.check(`第 ${i + 1} 步：tools 只有 mcp__dsh__*、没有 defer_loading、一个不多一个不少`, s.tools.onlyDshTools && s.tools.deferLoading.length === 0 && s.tools.extra.length === 0 && s.tools.missing.length === 0,
      { wireCount: s.tools.wireCount, dshCount: s.tools.dshCount, deferLoading: s.tools.deferLoading, extra: s.tools.extra, missing: s.tools.missing })
    // 键：name、description、input_schema，至多另有 CLI 加的 eager_input_streaming（方案写的是「只多它」；2.1.332 上 5.5 一族看到连它也没有，记进观察）
    h.check(`第 ${i + 1} 步：每个 input_schema 与 DSH 的 JSON Schema 逐字相同、键至多多一个 eager_input_streaming`,
      s.tools.schemaMismatch.length === 0 && s.tools.keySets.every((k) => k === 'description,input_schema,name' || k === 'description,eager_input_streaming,input_schema,name'),
      { schemaMismatch: s.tools.schemaMismatch, keySets: s.tools.keySets, eagerAll: s.tools.eagerAll })
  })
  // 4.x 一族：交结果的两步（第 2、4 步）线上的工具结果里有 CLI 的提醒块、结果文字末尾多一个 \n（E2-4，上面逐项对时已按它去掉）
  if (/-4-/.test(p.c.model)) {
    h.check('4.x：交结果的两步，工具结果里都有 CLI 的提醒块、结果文字末尾多一个 \\n', [steps[1], steps[3]].every((s) => s !== null && s.cliAdded.resultReminders >= 1 && s.cliAdded.resultTrailingNewlines >= 1),
      { cliAdded: [steps[1]?.cliAdded ?? null, steps[3]?.cliAdded ?? null] })
  }
  // 步与路径：第 1 步起进程（prompt），第 2 步交结果（continue），第 3 步新一轮（new-turn），第 4 步交结果（continue）
  const spawn0 = main[0]
  const users = spawn0 === undefined ? [] : spawn0.stdin.filter((/** @type {any} */ f) => f.type === 'user')
  h.check('stdin 上的 user：起回合一条、新一轮一条（新一轮不带 priority）', users.length === 2 && users[1]?.priority === null, { users })

  // 观察（不是预期，只记）
  const headerEvents = h.events(sessionId).filter((/** @type {any} */ e) => e.type === 'request/header')
  const s1 = steps[0]
  const observations = {
    o2_initBeforeFirstUser: spawn0 === undefined ? null : initOrder(spawn0),
    o3_dispatchVsMessageDelta: spawn0 === undefined ? null : dispatchOrder(spawn0),
    o5_requestHeader: { count: headerEvents.length, shape: headerEvents.length === 0 ? null : shapeOf(headerEvents[0], 4), providerIsRoute: headerEvents.map((/** @type {any} */ e) => e.data?.header?.config?.provider === ROUTE) },
    o6_descriptionsCut: s1 === null ? null : s1.tools.descriptionMismatch,
    eagerInputStreaming: steps.map((s) => s?.tools.eagerAll ?? null),
    cliSystemBlocks: s1 === null ? null : s1.system.cliBlocks,
    o7_nameLimit: s1 === null ? null : { maxWireNameLength: s1.tools.maxWireNameLength, limit: 64, nativeMax: prod.maxNameLength },
    cliAdded: steps.map((s) => s?.cliAdded ?? null),
    turnEndReasons: [t1.reason, t2.reason],
  }
  h.evidence('observations', observations)
  h.evidence('spawns', p.spawns().map(spawnBrief))
  return { mains: mains.length, spawns: main.length, observations }
}
