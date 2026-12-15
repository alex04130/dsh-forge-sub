// 第 26 行（方案 4.6；E5 V3d、03:373）：PTC 会话停在 run_code 上，程序里的 wait_agent 在途；进程到硬上限。
// run.mjs 带 --bridge-config '{"softCap":1,"hardCap":1}' 起（硬上限 1：一个原生就到顶）。这一行要放在一次运行的最前面（别的行留下的原生会占名额）。
// 甲：ptc 会话，模型调 run_code，程序先 wait_agent（没有子代理，等满 WAIT_MS），再调一个不委派的慢工具 h1_slow（SLOW_MS）。
// 乙：standard 会话，在 wait_agent 开始后 ASK_AFTER_MS 说一句。
// 预期：wait_agent 在途时甲不被挤（甲的 CLI 活着，乙的请求在等）；wait_agent 结束（tool/ptc-dispatch）之后照常可挤：甲被挤掉、乙接着答完；
//   乙等名额的时间不到主请求的 30 s 上限，不以 SERVER 失败。之后甲的 run_code 结果回来、重建（乙这时闲着，被挤），甲这一轮答完。
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { anyToolResult, queue, userTexts } from '../lib/upstream.mjs'
import { clearCooldowns, config, endView, mainSpawns, prepare, product, servingView, spawnBrief, until, ROUTE } from '../lib/inside.mjs'

export const meta = { id: 'r26-ptc-squeeze', title: '第 26 行：PTC 的 wait_agent 在途时不被挤，结束后照常可挤', timeoutMs: 300_000 }

const TAG = { p: 'H1 row 26 ptc session', t: 'H1 row 26 other session' }
const WAIT_MS = 15_000
const SLOW_MS = 15_000
const ASK_AFTER_MS = 3_000
const SLOW_TOOL = 'h1_slow'

/** @param {any} h */
export async function run(h) {
  const cfg = config().bridgeConfig ?? {}
  h.check('台子给的硬上限是 1（--bridge-config hardCap 1、softCap 1）', cfg.hardCap === 1 && cfg.softCap === 1, { softCap: cfg.softCap ?? null, hardCap: cfg.hardCap ?? null })
  await clearCooldowns(h)
  const p = await prepare(h)
  const prod = await product()
  /** @type {any[]} */
  const slowCalls = []
  h.registerTool({
    name: SLOW_TOOL,
    description: 'H1 harness: waits the given number of milliseconds, then returns.',
    parameters: { type: 'object', properties: { ms: { type: 'integer', description: 'milliseconds' } }, required: ['ms'], additionalProperties: false },
    execute: async (/** @type {any} */ args, /** @type {any} */ exec) => {
      const entry = { startedAt: p.now(), endedAt: /** @type {number | null} */ (null) }
      slowCalls.push(entry)
      await new Promise((resolve) => { const t = setTimeout(resolve, Math.min(Number(args.ms) || 0, 60_000)); exec.signal?.addEventListener?.('abort', () => { clearTimeout(t); resolve(null) }, { once: true }) })
      entry.endedAt = p.now()
      return 'slept'
    },
  })
  /** @type {Array<{ sessionId: string, type: string, name: string | null, subCallId: string | null, t: number }>} */
  const dispatch = []
  h.on('session/event', (/** @type {any} */ session, /** @type {any} */ event) => {
    if (event?.type === 'tool/ptc-dispatch-start' || event?.type === 'tool/ptc-dispatch') dispatch.push({ sessionId: session?.id, type: event.type, name: event.data?.name ?? null, subCallId: event.data?.subCallId ?? null, t: p.now() })
  })
  const code = `inspect(await tools.wait_agent({ timeout_ms: ${WAIT_MS} })); inspect(await tools.${SLOW_TOOL}({ ms: ${SLOW_MS} }))`
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => {
      const texts = userTexts(req.body)
      if (texts.includes(TAG.p)) return anyToolResult(req.body) ? { text: 'H1 row 26 ptc session done.', label: 'p-done' } : { text: 'Running a program.', toolUse: { name: NATIVE_PREFIX + prod.toNative('run_code'), input: { code, description: 'wait then sleep' } }, label: 'p-run-code' }
      if (texts.includes(TAG.t)) return { text: 'H1 row 26 other session answered.', label: 't-answer' }
      return { text: 'H1 row 26: not this row.', label: 'foreign' }
    },
  }))
  const { sessionId: P } = await h.createSession({ preset: 'ptc', cwd: h.layout.work })
  ;(await h.agent(P)).model.select({ provider: ROUTE, model: p.c.model })
  const { sessionId: T } = await h.createSession({ preset: 'standard', cwd: h.layout.work })
  ;(await h.agent(T)).model.select({ provider: ROUTE, model: p.c.model })

  const beforeP = h.lastSeq(P)
  await h.say(P, TAG.p + ': run the program.')
  const waitStart = await until(() => dispatch.find((d) => d.sessionId === P && d.type === 'tool/ptc-dispatch-start' && d.name === 'wait_agent'), { timeoutMs: 120_000, what: '甲的 wait_agent 开始' })
  const pSpawn = mainSpawns(p.spawns()).find((s) => s.stdin.some((/** @type {any} */ f) => f.type === 'user' && String(f.text).includes(TAG.p))) ?? null
  await h.sleep(ASK_AFTER_MS)
  const beforeT = h.lastSeq(T)
  const askedAt = p.now()
  await h.say(T, TAG.t + ': say something.')
  const waitEnd = await until(() => dispatch.find((d) => d.sessionId === P && d.type === 'tool/ptc-dispatch' && d.subCallId === waitStart.subCallId), { timeoutMs: WAIT_MS + 30_000, what: '甲的 wait_agent 结束' })
  // wait_agent 在途时（乙说话之后到它结束之前）甲的 CLI 一直活着、乙没有上游请求
  const pExitDuringWait = pSpawn?.exit !== null && pSpawn?.exit !== undefined && pSpawn.exit.t < waitEnd.t
  const tMains = () => p.mains().filter((r) => userTexts(p.body(r)).includes(TAG.t))
  const tFirstAt = await until(() => tMains()[0]?.t ?? null, { timeoutMs: 40_000, what: '乙的第一个上游请求' }).catch(() => null)
  const tEnd = await h.waitTurnEnd(T, { afterSeq: beforeT, timeoutMs: 120_000 }).catch(() => null)
  const pEnd = await h.waitTurnEnd(P, { afterSeq: beforeP, timeoutMs: 120_000 }).catch(() => null)
  await h.waitIdle(T, { timeoutMs: 30_000 }).catch(() => null)
  await h.waitIdle(P, { timeoutMs: 30_000 }).catch(() => null)
  const tSpawns = mainSpawns(p.spawns()).filter((s) => s.stdin.some((/** @type {any} */ f) => f.type === 'user' && String(f.text).includes(TAG.t)))
  const tSpawnAt = tSpawns[0]?.t ?? null
  // 甲的进程按它的 CLI 会话 id 认（p.own）：重建若走 C-resume，CLI 的 stdin 上一条 user 都不推，按 stdin 里的话认不出（H1b 第一次跑时就这样漏数）
  const pSpawns = mainSpawns(p.own(TAG.p).spawns)
  const tRequests = p.requests().filter((r) => r.sessionId === T)
  const pServing = (await servingView(h)).sessions.find((/** @type {any} */ s) => s.sessionId === P) ?? null
  const obs = {
    waitStartAt: waitStart.t, askedAt, waitEndAt: waitEnd.t, tSpawnAt, tFirstAt, pExitAt: pSpawn?.exit?.t ?? null,
    tEnd: tEnd === null ? null : endView(tEnd), pEnd: pEnd === null ? null : endView(pEnd),
    pSpawns: pSpawns.length, tSpawns: tSpawns.length, slowCalls, dispatch: dispatch.filter((d) => d.sessionId === P),
    pLastRebuild: pServing?.lastRebuild ?? null, tRequests: tRequests.length, tRequestEnds: tRequests.map((r) => r.end),
  }
  h.check('甲：run_code 里的 wait_agent 开始时 DSH 当即报了 tool/ptc-dispatch-start（甲有一个主路径 CLI）', pSpawn !== null && waitStart !== null, { waitStartAt: waitStart.t, pSpawn: pSpawn === null ? null : spawnBrief(pSpawn) })
  h.check('wait_agent 在途时甲不被挤：甲的 CLI 活到 wait_agent 结束之后，乙的 CLI 在 wait_agent 结束之前没起', !pExitDuringWait && (tSpawnAt === null || tSpawnAt >= waitEnd.t), obs)
  h.check('wait_agent 结束后照常可挤：甲的 CLI 退了、乙起了 CLI 并答完（等名额不到 30 s，不是 SERVER）',
    pSpawn?.exit !== null && pSpawn?.exit !== undefined && tSpawnAt !== null && tSpawnAt >= waitEnd.t && obs.tEnd?.kind === 'completed' && tSpawnAt - askedAt < 30_000, obs)
  h.check('甲之后照常答完（run_code 的结果回来时重建：甲新起了进程，此刻表记着重建原因）', obs.pEnd?.kind === 'completed' && pSpawns.length >= 2 && typeof obs.pLastRebuild === 'string', obs)
  h.evidence('observations', obs)
  h.evidence('spawns', [...pSpawns, ...tSpawns].map(spawnBrief))
  return { waitEndAt: waitEnd.t, tSpawnAt }
}
