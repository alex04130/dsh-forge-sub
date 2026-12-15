// 第 32 行（方案 4.6；G20、G39）：上游在第一段文字后停住不动，与连接在 message_delta 之前断开，各一次（各一个新会话）。
// 第一个主循环请求照那样答，之后的照常答。stream:false 的请求一律 500（G20 的 CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK 生效就不该有）。
// 预期：字节看门狗 180 s（停住）或断流之后，这一步已出块：以 STREAM_CLOSED 结束、原生 dead；DSH 整步重发、一次重建（新起一个进程）；
// 没有 stream:false 的请求；桥的停滞计时（660 s）不开火。只跑一次（停住那一段约 3 分钟）。
import { holdHandler, queue } from '../lib/upstream.mjs'
import { clearCooldowns, endView, mainSpawns, openSession, prepare, sayAndWait, spawnBrief } from '../lib/inside.mjs'

export const meta = { id: 'r32-stall-cut', title: '第 32 行：第一段文字后停住；message_delta 之前断开', timeoutMs: 900_000 }

/** @param {any} h @param {'stall-after-text' | 'cut-before-delta'} kind */
async function part(h, kind) {
  await clearCooldowns(h)
  const p = await prepare(h)
  /** @type {any[]} */
  const log = []
  p.up.script(queue([{ handler: holdHandler(kind, { text: `H1 row 32 ${kind} partial`, maxMs: 600_000, now: p.now, log }), label: kind }], { after: { text: `H1 row 32 ${kind}: answered after the retry.`, label: 'after' } }))
  const sessionId = await openSession(h, p.c.model)
  const t = await sayAndWait(h, sessionId, `H1 row 32 (${kind}): say something.`, { timeoutMs: 600_000 })
  const dsh = p.requests().filter((r) => r.sessionId === sessionId)
  const spawns = mainSpawns(p.spawns())
  const messages = p.records().filter((r) => r.path?.startsWith('/v1/messages'))
  const nonStreaming = messages.filter((r) => r.stream === false).map((r) => ({ seq: r.seq, t: r.t, outcome: r.outcome }))
  const first = dsh[0]
  const firstSpawn = spawns[0]
  const firstEndMs = first?.end ? first.end.t - (log[0]?.at ?? first.t) : null
  const r = {
    end: endView(t.end), text: t.text, dsh: dsh.map((x) => ({ n: x.n, t: x.t, chunks: x.chunks.map((/** @type {any} */ c) => c.type), end: x.end })), log, nonStreaming,
    spawns: spawns.map(spawnBrief), firstEndAfterUpstreamMs: firstEndMs,
    firstSpawnStdoutTail: firstSpawn?.stdout.filter((/** @type {any} */ f) => f.type !== 'stream_event').slice(-6) ?? [],
  }
  h.check(`${kind}：第一步已出块后以 STREAM_CLOSED 结束`, first !== undefined && first.chunks.some((/** @type {any} */ c) => c.type === 'block-start' || c.type === 'text-delta') && first.end?.kind === 'threw' && first.end.code === 'STREAM_CLOSED', r.dsh[0] ?? null)
  h.check(`${kind}：原生 dead（第一个进程退了）；DSH 整步重发、一次重建（第二个进程），这一轮照常答完`, firstSpawn?.exit !== null && firstSpawn?.exit !== undefined && spawns.length === 2 && dsh.length === 2 && r.end.kind === 'completed' && t.text.includes('answered after the retry'),
    { end: r.end, dsh: dsh.length, spawns: r.spawns })
  h.check(`${kind}：没有 stream:false 的请求`, nonStreaming.length === 0, { nonStreaming })
  h.check(`${kind}：桥的停滞计时不开火（第一步的结束不是停滞，且在 660 s 之前）`, first?.end !== null && !/停滞|stall/i.test(String(first?.end?.message ?? '')) && firstEndMs !== null && firstEndMs < 600_000, { end: first?.end ?? null, firstEndMs })
  h.evidence(`part-${kind}`, r)
  return r
}

/** @param {any} h */
export async function run(h) {
  const cut = await part(h, 'cut-before-delta')
  const stall = await part(h, 'stall-after-text')
  return { cut: cut.firstEndAfterUpstreamMs, stall: stall.firstEndAfterUpstreamMs }
}
