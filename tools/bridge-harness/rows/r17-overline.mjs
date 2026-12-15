// 第 17 行（方案 4.6；MB §4.2；E5 V3a）：越线频率短版。缺省档案（spill-policy 照旧），一个会话、一回合 60 步：模型每步调台子登记的 h1_blob
// （返回 30 KB 文字），假上游报很小的 usage（让 DSH 用自己的估价，同 E5）。
// 记每一步 DSH 交来的请求是不是「上一请求 + 追加」（E5 的比法：前一个的全部消息原样在后一个的开头），与桥在这一步有没有重建（这个会话新起 CLI）。
// 预期：重建次数 = 裁剪碰了已交过结果的压缩次数 + 摘要次数 + 头部变化 + 回收 + 整步重发；只裁刚到的结果不重建——这里按「DSH 的请求不是只追加的那一步」
// 数（不再分是哪一种），每一个这样的步桥都重建、别的步都不重建。按 E5 V3a 应是第 18、32、43、52、60 步共 5 次【推断：同预设、同阈值 134464】。
// 另核【推断】：越线只由 DSH 的压缩驱动——60 步都在 CLI 上答完，没有一步以 blocking_limit / prompt_too_long 结束。
// 不成立的（次数或步数不同、CLI 先判超长）照实记下：照方案改第 6 节 L-e，不停建造。
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { queue } from '../lib/upstream.mjs'
import { clearCooldowns, endView, openSession, prepare, product, sayAndWait, spawnBrief } from '../lib/inside.mjs'

export const meta = { id: 'r17-overline', title: '第 17 行：越线频率短版（30 KB × 60 步）', timeoutMs: 1_500_000 }

const TAG = 'H1 row 17 overline'
const STEPS = 60
const KB = 30
const EXPECTED = [18, 32, 43, 52, 60]
/** 报给 DSH 的 usage：很小（DSH 就按自己的估价算压力）。 */
const TINY = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }

/** 30 KB 文字（同 E5 的 blob 的样子）。 @param {number} k */
function blob(k) {
  const total = KB * 1024
  const filler = 'abcdefghijklmnopqrstuvwxyz 0123456789 ABCDEFGHIJKLMNOPQRSTUVWXYZ the quick brown fox jumps over the lazy dog '
  let out = ''
  for (let line = 0; out.length < total; line += 1) out += (`h1 ${KB}KB blob k=${k} line ${String(line).padStart(4, '0')}: ` + filler).slice(0, 99) + '\n'
  return out.slice(0, total)
}

/** DSH 一次请求里模型看得到的部分的指纹（角色、内容、调用 id；不含消息 id）。 @param {any} m */
const print = (m) => JSON.stringify({ role: m.role, content: m.content, toolCallId: m.toolCallId ?? null, isError: m.isError ?? null })

/** @param {any} h */
export async function run(h) {
  await clearCooldowns(h)
  const p = await prepare(h)
  const prod = await product()
  h.registerTool({
    name: 'h1_blob',
    description: 'H1 harness: return a block of plain text of the requested size.',
    parameters: { type: 'object', properties: { k: { type: 'number' } }, required: ['k'], additionalProperties: false },
    execute: async (/** @type {any} */ args) => blob(Number(args.k)),
  })
  const blobName = NATIVE_PREFIX + prod.toNative('h1_blob')
  let k = 0
  // 这一行的请求：带着起头的话、摘要、或 blob 的文字（压缩之后起头的话可能被摘要掉）
  const mine = (/** @type {any} */ body) => { const s = JSON.stringify(body?.messages ?? []); return s.includes(TAG) || s.includes('H1 row 17 summary') || s.includes(`h1 ${KB}KB blob`) }
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => {
      if (!mine(req.body)) return { text: 'H1 row 17: not this row.', label: 'foreign', usage: TINY }
      k += 1
      return k <= STEPS ? { text: `Step ${k}.`, toolUse: { name: blobName, input: { k } }, label: 'blob-' + k, usage: TINY } : { text: 'H1 row 17 done.', label: 'end', usage: TINY }
    },
    other: { text: 'H1 row 17 summary.', label: 'one-shot', usage: TINY },
  }))
  const sessionId = await openSession(h, p.c.model)
  const t = await sayAndWait(h, sessionId, `${TAG}: call h1_blob ${STEPS} times, one call per step.`, { timeoutMs: 1_200_000 })
  const dsh = p.requests().filter((r) => r.sessionId === sessionId && r.purpose === null)
  const ids = new Set(p.mains().filter((r) => mine(p.body(r))).map((r) => r.sessionHeader))
  // 这个会话的长驻 CLI（一次性进程的 system/init 里没有工具，不算）
  const init = (/** @type {any} */ s) => s.stdout.find((/** @type {any} */ f) => f.type === 'system' && f.subtype === 'init')
  const own = { spawns: p.spawns().filter((s) => init(s)?.tools !== 0 && (ids.has(init(s)?.sessionId) || s.stdin.some((/** @type {any} */ f) => f.type === 'user' && String(f.text).includes(TAG)))) }
  // 每一步：DSH 的请求是不是只追加；这一步之前（上一个请求之后）这个会话有没有新起 CLI
  const steps = dsh.map((r, i) => {
    const prev = dsh[i - 1]
    const a = (prev?.messages ?? []).map(print)
    const b = r.messages.map(print)
    const appendOnly = i === 0 ? null : a.length <= b.length && a.every((x, j) => x === b[j])
    // 这一步交给桥之后、下一步之前，这个会话新起的 CLI（重建就在交来之后起）
    const spawned = own.spawns.filter((s) => s.t >= r.t - 50 && s.t < (dsh[i + 1]?.t ?? Infinity)).length
    return { step: i + 1, t: r.t, messages: r.messages.length, appendOnly, spawned, end: r.end?.kind ?? null, endCode: r.end?.code ?? r.end?.failureCode ?? null }
  })
  const notAppend = steps.filter((s) => s.appendOnly === false).map((s) => s.step)
  const rebuilt = steps.filter((s) => s.step > 1 && s.spawned > 0).map((s) => s.step)
  const blocking = own.spawns.flatMap((s) => s.stdout.filter((/** @type {any} */ f) => f.type === 'result' && /blocking_limit|prompt_too_long/.test(String(f.terminalReason))))
  const compaction = h.events(sessionId).filter((/** @type {any} */ e) => String(e.type).startsWith('compaction/')).map((/** @type {any} */ e) => e.type)
  h.check('这一回合照常完成（60 步都在 CLI 上答完）', endView(t.end).kind === 'completed' && k >= STEPS + 1, { end: endView(t.end), stepsAnswered: k })
  h.check('越线只由 DSH 的压缩驱动：没有一步以 blocking_limit / prompt_too_long 结束', blocking.length === 0, { blocking })
  h.check('重建的步 = DSH 的请求不是只追加的步（只追加的步都不重建）', JSON.stringify(rebuilt) === JSON.stringify(notAppend), { rebuilt, notAppend })
  h.check(`按 E5 V3a 推断：第 ${EXPECTED.join('、')} 步共 ${EXPECTED.length} 次【推断】`, JSON.stringify(rebuilt) === JSON.stringify(EXPECTED), { rebuilt, expected: EXPECTED })
  h.evidence('steps', steps)
  h.evidence('observations', { rebuilt, notAppend, compaction, spawns: own.spawns.map(spawnBrief), dshRequests: dsh.length })
  return { rebuilt, notAppend }
}
