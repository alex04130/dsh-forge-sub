// 第 33 行（方案 4.6；G20；E3 的 pre6slow）：上游第一次不回响应头（6 分钟内什么都不回），CLI 约 181 s 后自己重发，重发的那次 400 s 后才回。
// 预期：这一步照常答完（约 582 s），桥的 11 分钟停滞计时不开火（G20），DSH 只交给桥一次、一个进程、没有 stream:false 的请求。只跑一次（约 10 分钟）。
import { holdHandler, queue } from '../lib/upstream.mjs'
import { clearCooldowns, endView, mainSpawns, openSession, prepare, sayAndWait, spawnBrief } from '../lib/inside.mjs'

export const meta = { id: 'r33-pre6slow', title: '第 33 行：第一次不回响应头，重发的那次 400 s 后才回', timeoutMs: 1_200_000 }

/** @param {any} h */
export async function run(h) {
  await clearCooldowns(h)
  const p = await prepare(h)
  /** @type {any[]} */
  const log = []
  p.up.script(queue([
    { handler: holdHandler('no-headers', { text: 'H1 row 33 late #1 (should not be read)', maxMs: 360_000, now: p.now, log }), label: 'no-headers-1' },
    { handler: holdHandler('no-headers', { text: 'H1 row 33 answered after 400 s.', maxMs: 400_000, now: p.now, log }), label: 'no-headers-2' },
  ], { after: { text: 'H1 row 33: unexpected third request.', label: 'unexpected' } }))
  const sessionId = await openSession(h, p.c.model)
  const startedAt = p.now()
  const t = await sayAndWait(h, sessionId, 'H1 row 33: say something.', { timeoutMs: 1_000_000 })
  const tookMs = p.now() - startedAt
  const dsh = p.requests().filter((r) => r.sessionId === sessionId)
  const spawns = mainSpawns(p.spawns())
  const messages = p.records().filter((r) => r.path?.startsWith('/v1/messages')).map((r) => ({ seq: r.seq, t: r.t, stream: r.stream, outcome: r.outcome }))
  const retries = spawns[0]?.stdout.filter((/** @type {any} */ f) => f.type === 'system' && f.subtype === 'api_retry') ?? []
  const r = { end: endView(t.end), text: t.text, tookMs, dsh: dsh.map((x) => ({ n: x.n, end: x.end })), log, messages, apiRetries: retries, spawns: spawns.map(spawnBrief) }
  h.check('这一步照常答完（答的是重发的那一次），DSH 只交给桥一次、一个进程', r.end.kind === 'completed' && t.text.includes('answered after 400 s') && dsh.length === 1 && spawns.length === 1, { end: r.end, text: t.text, dsh: dsh.length, spawns: spawns.length })
  h.check('上游：第一次没回响应头被 CLI 放弃、重发一次，都是流式', messages.length === 2 && messages.every((m) => m.stream !== false) && log[0]?.endedBy === 'client-closed', { messages, log })
  h.check('用时约 582 s（在 540–660 s 之间：CLI 约 181 s 重发，重发的那次 400 s 后才回）', tookMs >= 540_000 && tookMs <= 660_000, { tookMs })
  h.check('桥的 11 分钟停滞计时不开火（DSH 交来的那一次以 done 结束）', dsh[0]?.end?.kind === 'done', { end: dsh[0]?.end ?? null })
  h.evidence('result', r)
  return { tookMs }
}
