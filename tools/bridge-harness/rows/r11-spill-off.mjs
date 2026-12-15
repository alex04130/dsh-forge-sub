// 第 11 行（方案 4.6）：去掉 spill-policy 的档案（run.mjs 带 --profile-patch '[{"id":"spill-policy","disabled":true}]'）。三段，各一个新会话：
//   甲 300k：模型调台子登记的 h1_big，返回 30 万字符 → 这份结果原样到上游（DSH 交来的工具结果没被裁，线上的与它逐项相同）；
//   乙 600k：模型调 DSH 自带的 bash，cat 一个 60 万字符的文件 → DSH 先裁（DSH 交来的工具结果短于 60 万字符），线上的与 DSH 交来的逐项相同；
//   丙 假工具 60 万字符：模型调 h1_big 返回 60 万字符（DSH 不按工具裁登记工具的结果）。
// H1b 在真 DSH 0.2.3 上看到、与方案写的不同（真 DSH 为准）：
//   - DSH 的 bash 自己把输出截在约 6.4 万字符（去掉 spill-policy 也一样），所以 30 万字符的那一段改用登记的工具；
//   - 60 万字符的登记工具结果不走溢出：压力一到，DSH 的 toolResultPruner 先把刚到的这份结果遮掉（compaction/prune，换成一段短的说明），
//     请求就小了，没有溢出、没有摘要；只裁刚到的结果，桥照规矩不重建（同第 17 行的规则），这一轮照常完成。
// 第 1、3、11 行另在 claude-sonnet-4-6 上跑一遍（两族的请求形状不同）。
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { queue, userTexts } from '../lib/upstream.mjs'
import { clearCooldowns, compareStep, config, endView, openSession, prepare, product, sayAndWait, servingView, spawnBrief } from '../lib/inside.mjs'

export const meta = { id: 'r11-spill-off', title: '第 11 行：去掉 spill-policy：30 万、60 万字符的结果，假工具返回 60 万字符', timeoutMs: 900_000 }

/** n 个字符的纯文字（每行 100 字符，行首带编号，好认）。 @param {string} tag @param {number} n */
function blob(tag, n) {
  let out = ''
  for (let line = 0; out.length < n; line += 1) out += `${tag} line ${String(line).padStart(5, '0')} `.padEnd(99, 'abcdefghij') + '\n'
  return out.slice(0, n)
}

/** DSH 交来的请求里最后一个工具结果（role tool）的文字。 @param {any} req */
const lastResultText = (req) => {
  const m = [...(req?.messages ?? [])].reverse().find((/** @type {any} */ x) => x.role === 'tool')
  return m === undefined ? null : (m.content ?? []).filter((/** @type {any} */ b) => b.type === 'text').map((/** @type {any} */ b) => b.text).join('\n')
}

/** @param {any} h */
export async function run(h) {
  const c = config()
  h.check('台子去掉了 spill-policy（--profile-patch）', (c.profilePatch ?? []).some((/** @type {any} */ x) => x.id === 'spill-policy' && x.disabled === true), { profilePatch: c.profilePatch })
  await clearCooldowns(h)
  const p = await prepare(h)
  const prod = await product()
  const files = { b: join(h.layout.work, 'h1-r11-600k.txt') }
  writeFileSync(files.b, blob('r11b', 600_000))
  h.registerTool({
    name: 'h1_big',
    description: 'H1 harness: returns a large block of plain text.',
    parameters: { type: 'object', properties: { chars: { type: 'number' } }, required: ['chars'], additionalProperties: false },
    execute: async (/** @type {any} */ args) => blob('r11c', Number(args.chars)),
  })
  const cases = [
    { key: '300k', tag: 'H1 row 11 case A', call: { name: NATIVE_PREFIX + prod.toNative('h1_big'), input: { chars: 300_000 } } },
    { key: '600k', tag: 'H1 row 11 case B', call: { name: NATIVE_PREFIX + prod.toNative('bash'), input: { command: `cat ${files.b}`, description: 'print the 600k file' } } },
    { key: 'big-tool', tag: 'H1 row 11 case C', call: { name: NATIVE_PREFIX + prod.toNative('h1_big'), input: { chars: 600_000 } } },
  ]
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => {
      const texts = userTexts(req.body)
      const cs = cases.find((x) => texts.includes(x.tag))
      if (cs === undefined) return { text: 'H1 row 11: not this row.', label: 'foreign' }
      return JSON.stringify(req.body.messages).includes('"tool_result"') ? { text: `H1 row 11 ${cs.key} done.`, label: 'end-' + cs.key } : { text: 'Calling the tool.', toolUse: cs.call, label: 'call-' + cs.key }
    },
    other: { text: 'H1 row 11 summary (retain 0).', label: 'one-shot' },
  }))
  const out = []
  for (const cs of cases) {
    const sessionId = await openSession(h, c.model)
    const t = await sayAndWait(h, sessionId, `${cs.tag}: call the tool once.`, { timeoutMs: 300_000 })
    const dsh = p.requests().filter((r) => r.sessionId === sessionId)
    const own = p.own(cs.tag)
    const resultStep = dsh.find((r) => lastResultText(r) !== null) ?? null
    const dshText = lastResultText(resultStep)
    // 交结果那一步在线上的请求：最后一个带 tool_result 的主循环请求（重建时 C-resume 也一样带着）
    const wireRec = own.mains.filter((r) => JSON.stringify(p.body(r).messages).includes('"tool_result"')).at(0) ?? null
    const wire = wireRec === null ? null : p.body(wireRec)
    const wireText = wire === null ? null : (() => {
      const blocks = wire.messages.flatMap((/** @type {any} */ m) => (Array.isArray(m.content) ? m.content : [])).filter((/** @type {any} */ b) => b.type === 'tool_result')
      const last = blocks.at(-1)
      return last === undefined ? null : (typeof last.content === 'string' ? last.content : (last.content ?? []).filter((/** @type {any} */ b) => b.type === 'text').map((/** @type {any} */ b) => b.text).join('\n'))
    })()
    const step = resultStep === null || wire === null ? null : compareStep(prod, resultStep, wire)
    const events = h.events(sessionId).filter((/** @type {any} */ e) => e.seq > t.before)
    const compaction = events.filter((/** @type {any} */ e) => String(e.type).startsWith('compaction/')).map((/** @type {any} */ e) => ({ type: e.type, data: JSON.stringify(e.data ?? null).slice(0, 400) }))
    const serving = (await servingView(h)).sessions.find((/** @type {any} */ s) => s.sessionId === sessionId) ?? null
    const r = {
      key: cs.key, end: endView(t.end), dshRequests: dsh.length, dshResultChars: dshText?.length ?? null, wireResultChars: wireText?.length ?? null,
      sameOnWire: step?.items.firstDifference === null, firstDifference: step?.items.firstDifference ?? null, cliAdded: step?.cliAdded ?? null,
      compaction, spawns: own.spawns.map(spawnBrief), lastRebuild: serving?.lastRebuild ?? null,
      oneShots: p.records().filter((x) => x.path?.startsWith('/v1/messages') && x.toolCount === 0 && x.t > (dsh[0]?.t ?? 0)).length,
    }
    out.push(r)
    h.evidence(`case-${cs.key}`, r)
    if (cs.key === '300k') {
      h.check('300k：这一轮照常答完；DSH 交来的结果没被裁（≥ 30 万字符），原样到上游（线上与 DSH 逐项相同）', r.end.kind === 'completed' && (r.dshResultChars ?? 0) >= 300_000 && r.sameOnWire && compaction.length === 0, { ...r, spawns: r.spawns.length })
    } else if (cs.key === '600k') {
      h.check('600k：这一轮照常答完；DSH 先裁（交来的结果短于 60 万字符），线上与 DSH 交来的逐项相同', r.end.kind === 'completed' && r.dshResultChars !== null && r.dshResultChars < 600_000 && r.sameOnWire, { ...r, spawns: r.spawns.length })
    } else {
      h.check('假工具 60 万字符：DSH 先把刚到的结果遮掉（compaction/prune，没有摘要），交来的短于 60 万字符、线上与它逐项相同；只裁刚到的结果，桥不重建（这个会话只一个 CLI），这一轮照常完成',
        r.end.kind === 'completed' && compaction.some((e) => e.type === 'compaction/prune') && !compaction.some((e) => e.type === 'compaction/summary') && r.dshResultChars !== null && r.dshResultChars < 600_000 && r.sameOnWire && own.spawns.length === 1,
        { ...r, spawns: r.spawns.length })
    }
  }
  return out.map((r) => ({ key: r.key, dshResultChars: r.dshResultChars, wireResultChars: r.wireResultChars, compaction: r.compaction.map((e) => e.type), spawns: r.spawns.length, lastRebuild: r.lastRebuild }))
}
