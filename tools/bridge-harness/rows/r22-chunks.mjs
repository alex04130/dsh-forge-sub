// 第 22 行（方案 4.6；03:372；MB §7 离线第 2 项）：chunk 协议过 DSH 的 BlockAssembler 与 token-meter。
// 一轮两步：第一步文字 + 调 read（两个块），第二步一句话收尾。旁观 forge-claude 交给 DSH 的每一块（adapterTap 的 chunks）与 DSH 记下的助手消息。
// 预期：replayState 被带回（第二步 DSH 交来的历史里，第一步那条助手消息带着第一步 finish 的 nonce）；块数对得上（每一步 block-end 的个数 =
// DSH 记下的那条助手消息的块数 = 假上游答的块数）；usage 只报单次采样、在 finish 前（每个流恰好一块、紧挨在 finish 前面）；finish 后立即结束。
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { queue } from '../lib/upstream.mjs'
import { clearCooldowns, endView, mainSpawns, openSession, prepare, sayAndWait, shapeOf, spawnBrief } from '../lib/inside.mjs'

export const meta = { id: 'r22-chunks', title: '第 22 行：chunk 协议过 DSH 的 BlockAssembler 与 token-meter', timeoutMs: 240_000 }

/** finish 之后 DSH 下一次取块就该是 done：这里给的余量（DSH 自己处理 finish 的时间也在里面）。 */
const FINISH_TO_DONE_MS = 250

/** @param {any} h */
export async function run(h) {
  await clearCooldowns(h)
  const p = await prepare(h)
  const note = join(h.layout.work, 'h1-r22-note.txt')
  writeFileSync(note, 'h1 row 22 note\n')
  p.up.script(queue([
    (/** @type {any} */ req) => ({ text: 'Reading the note for row 22.', toolUse: { name: req.body.tools.find((/** @type {any} */ t) => t.name === NATIVE_PREFIX + 'read')?.name ?? NATIVE_PREFIX + 'read', input: { file_path: note } }, label: 'text+read' }),
    { text: 'H1 row 22 done.', label: 'end' },
  ]))
  const sessionId = await openSession(h, p.c.model)
  const t = await sayAndWait(h, sessionId, 'H1 row 22: read the note.')
  const dsh = p.requests().filter((r) => r.sessionId === sessionId)
  const events = h.events(sessionId).filter((/** @type {any} */ e) => e.seq > t.before)
  const assistantEvents = events.filter((/** @type {any} */ e) => e.type === 'assistant/message')
  const assistants = assistantEvents.map((/** @type {any} */ e) => e.data?.message ?? null)

  const streams = dsh.map((r) => {
    const types = r.chunks.map((/** @type {any} */ ch) => ch.type)
    const finish = r.chunks.find((/** @type {any} */ ch) => ch.type === 'finish') ?? null
    return {
      n: r.n, types, blockEnds: types.filter((/** @type {string} */ x) => x === 'block-end').length, usageCount: types.filter((/** @type {string} */ x) => x === 'usage').length,
      usageRightBeforeFinish: types.length >= 2 && types.at(-1) === 'finish' && types.at(-2) === 'usage', finish, end: r.end,
      finishToEndMs: finish !== null && r.end !== null ? r.end.t - finish.t : null,
      usage: r.chunks.find((/** @type {any} */ ch) => ch.type === 'usage')?.usage ?? null,
    }
  })
  h.check('这一轮正常结束，DSH 交给桥两次', endView(t.end).kind === 'completed' && dsh.length === 2, { end: endView(t.end), dsh: dsh.length })
  h.check('块数对得上：第一步两个块（文字、调用）、第二步一个块；DSH 记下的两条助手消息块数相同', streams.length === 2 && streams[0].blockEnds === 2 && streams[1].blockEnds === 1
    && assistants.length === 2 && (assistants[0]?.content?.length ?? -1) === 2 && (assistants[1]?.content?.length ?? -1) === 1,
  { streams: streams.map((s) => ({ types: s.types, blockEnds: s.blockEnds })), assistantBlocks: assistants.map((m) => (m?.content ?? []).map((/** @type {any} */ b) => b.type)) })
  h.check('usage 只报单次采样：每个流恰好一块 usage，紧挨在 finish 前面，finish 是最后一块', streams.every((s) => s.usageCount === 1 && s.usageRightBeforeFinish), streams.map((s) => ({ types: s.types })))
  h.check(`finish 后立即结束：每个流交出 finish 之后下一次取块就是 done（${FINISH_TO_DONE_MS} ms 内）`, streams.every((s) => s.end?.kind === 'done' && s.finishToEndMs !== null && s.finishToEndMs <= FINISH_TO_DONE_MS),
    streams.map((s) => ({ finish: s.finish, end: s.end, finishToEndMs: s.finishToEndMs })))
  const nonce = streams[0]?.finish?.replayNonce ?? null
  // DSH 把 replayState 记在助手消息的 source 上（message.source.replayState），下一步原样交回
  const carried = (dsh[1]?.messages ?? []).filter((/** @type {any} */ m) => m?.role === 'assistant').map((/** @type {any} */ m) => m?.source?.replayState?.response?.nonce ?? null)
  h.check('replayState 被带回：第二步 DSH 交来的历史里，第一步的助手消息带着第一步 finish 的 nonce', typeof nonce === 'string' && carried.includes(nonce), { nonce, carried })
  // token-meter：DSH 记下的这一步的用量与桥交出的 usage 块
  const usageEvents = events.filter((/** @type {any} */ e) => JSON.stringify(e.data ?? {}).includes('inputTokens')).map((/** @type {any} */ e) => ({ type: e.type, shape: shapeOf(e.data, 3) }))
  // DSH 记在 assistant/message 事件上的用量（data.usage）
  const recorded = assistantEvents.map((/** @type {any} */ e) => e.data?.usage ?? null)
  h.check('token-meter：DSH 记下的每条助手消息的用量就是桥交出的那一块 usage', recorded.length === 2 && recorded.every((u, i) => u !== null && u.inputTokens === streams[i]?.usage?.inputTokens && u.outputTokens === streams[i]?.usage?.outputTokens),
    { recorded, fromChunks: streams.map((s) => s.usage), usageEvents })
  h.evidence('streams', streams)
  h.evidence('spawns', mainSpawns(p.spawns()).map(spawnBrief))
  // 观察：假上游的回答不带额度头时 CLI 发不发 rate_limit_event（第 25 行要知道）
  h.evidence('rateLimitEventsWithoutHeaders', mainSpawns(p.spawns()).map((s) => s.stdout.filter((/** @type {any} */ f) => f.type === 'rate_limit_event')))
  return { streams }
}
