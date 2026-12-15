// 第 20 行（方案 4.6；照 E5 V3c）：session/disposed。run.mjs 带 --bridge-config '{"idleMs":20000,…}' 起（闲置回收 20 秒，看得到）。
//   子代理三种（standard 父会话的 subagent spawn、subagent_fork，ptc 父会话在 run_code 里派的 tools.subagent），各在 forge-claude 上答一句：
//   子代理驻留结束时 DSH 发 session/disposed，桥关掉它的原生（子代理的 Claude Code 进程退出，不等闲置回收）；
//   顶层会话：答完一轮闲着 3 秒、再归档（workspaceRegistry.archiveSession）都收不到 session/disposed，原生还活着，到闲置时限才被回收（进程退出）。
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { anyToolResult, queue, userTexts } from '../lib/upstream.mjs'
import { clearCooldowns, config, endView, mainSpawns, prepare, product, sayAndWait, spawnBrief, until, ROUTE } from '../lib/inside.mjs'

export const meta = { id: 'r20-disposed', title: '第 20 行：session/disposed', timeoutMs: 420_000 }

/** 子代理的进程在收到 disposed 之后多久内该退（关原生是当场的，留余量）。 */
const CLOSE_WITHIN_MS = 10_000

/** @param {any} h */
export async function run(h) {
  const idleMs = config().bridgeConfig?.idleMs ?? null
  h.check('台子给的闲置回收时限短（--bridge-config idleMs ≤ 30000）', typeof idleMs === 'number' && idleMs <= 30_000, { idleMs })
  await clearCooldowns(h)
  const p = await prepare(h)
  const prod = await product()
  /** @type {Array<{ sessionId: string, t: number }>} */
  const disposed = []
  h.on('session/disposed', (/** @type {any} */ session) => { disposed.push({ sessionId: session.id, t: p.now() }) })
  const call = (/** @type {string} */ tool, /** @type {any} */ input) => ({ text: 'Delegating.', toolUse: { name: NATIVE_PREFIX + prod.toNative(tool), input }, label: 'call-' + tool })
  const cases = [
    { key: 'spawn', preset: 'standard', tag: 'TAG:h1-r20-sp', step: () => call('subagent', { description: 'h1 spawn worker', name: 'h1sp', prompt: 'TAG:h1-r20-sp answer in one line' }) },
    { key: 'fork', preset: 'standard', tag: 'TAG:h1-r20-fk', step: () => call('subagent_fork', { description: 'h1 fork worker', name: 'h1fk', prompt: 'TAG:h1-r20-fk answer in one line' }) },
    { key: 'ptc', preset: 'ptc', tag: 'TAG:h1-r20-pt', step: () => call('run_code', { code: "inspect(await tools.subagent({ description: 'h1 ptc worker', name: 'h1pt', prompt: 'TAG:h1-r20-pt answer in one line' }))", description: 'spawn a worker' }) },
  ]
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => {
      const last = req.body?.messages?.at(-1)
      // 最后一条 user 里的文字块（不看工具结果里的内容）：子代理的第一步，最后一条就是它的提示（带暗号）
      const lastTexts = (typeof last?.content === 'string' ? [last.content] : (last?.content ?? []).filter((/** @type {any} */ b) => b?.type === 'text').map((/** @type {any} */ b) => String(b.text))).join('\n')
      const lastIsResult = Array.isArray(last?.content) && last.content.some((/** @type {any} */ b) => b?.type === 'tool_result')
      for (const c of cases) if (lastTexts.includes(c.tag)) return { text: `H1 row 20 ${c.key} child done.`, label: 'child-' + c.key }
      const texts = userTexts(req.body)
      for (const c of cases) if (texts.includes(`H1 row 20 parent ${c.key}`)) return lastIsResult || anyToolResult(req.body) ? { text: `H1 row 20 parent ${c.key} done.`, label: 'parent-' + c.key } : c.step()
      return { text: 'H1 row 20 top-level answer.', label: 'top' }
    },
  }))
  const results = []
  for (const c of cases) {
    const { sessionId: parent } = await h.createSession({ preset: c.preset, cwd: h.layout.work })
    ;(await h.agent(parent)).model.select({ provider: ROUTE, model: p.c.model })
    const mark = p.spawns().length
    const t = await sayAndWait(h, parent, `H1 row 20 parent ${c.key}: delegate one task.`, { timeoutMs: 180_000 })
    const child = p.requests().find((r) => r.sessionId !== parent && JSON.stringify(r.messages).includes(c.tag))?.sessionId ?? null
    const seen = await until(() => disposed.find((d) => d.sessionId === child), { timeoutMs: 30_000, what: `${c.key} 子代理的 session/disposed` }).catch(() => null)
    const childSpawn = child === null ? null : (() => {
      // 子代理的主路径进程：第一条 user 带着它的暗号
      const mine = mainSpawns(p.spawns().slice(mark)).filter((s) => s.stdin.some((/** @type {any} */ f) => f.type === 'user' && String(f.text).includes(c.tag)))
      return mine.at(-1) ?? null
    })()
    await until(() => childSpawn?.exit, { timeoutMs: CLOSE_WITHIN_MS + 5_000, what: `${c.key} 子代理的进程退出` }).catch(() => null)
    const parentDisposed = disposed.some((d) => d.sessionId === parent)
    const r = { key: c.key, parentEnd: endView(t.end), child: child !== null, disposedAt: seen?.t ?? null, childExit: childSpawn?.exit ?? null, closeAfterDisposedMs: seen && childSpawn?.exit ? childSpawn.exit.t - seen.t : null, parentDisposed }
    results.push(r)
    h.check(`${c.key}：子代理在 forge-claude 上答了，驻留结束时收到 session/disposed，桥关掉它的原生（进程在 ${CLOSE_WITHIN_MS} ms 内退出，没等闲置回收）`,
      r.parentEnd.kind === 'completed' && r.child && seen !== null && childSpawn !== null && childSpawn.exit !== null && r.closeAfterDisposedMs !== null && r.closeAfterDisposedMs >= 0 && r.closeAfterDisposedMs <= CLOSE_WITHIN_MS && !parentDisposed,
      { ...r, childSpawn: childSpawn === null ? null : spawnBrief(childSpawn) })
  }

  // 顶层会话：闲着、归档都收不到，靠闲置回收
  const { sessionId: top } = await h.createSession({ preset: 'standard', cwd: h.layout.work })
  ;(await h.agent(top)).model.select({ provider: ROUTE, model: p.c.model })
  const markTop = p.spawns().length
  const tt = await sayAndWait(h, top, 'H1 row 20 top-level: one answer.')
  const topSpawn = mainSpawns(p.spawns().slice(markTop))[0] ?? null
  const idleSince = p.now()
  await h.sleep(3_000)
  const disposedWhileIdle = disposed.some((d) => d.sessionId === top)
  let archived = null
  try { await h.service('workspaceRegistry').archiveSession(top); archived = 'ok' } catch (error) { archived = String(/** @type {any} */ (error)?.message ?? error).slice(0, 200) }
  await h.sleep(3_000)
  const disposedAfterArchive = disposed.some((d) => d.sessionId === top)
  const aliveAfterArchive = topSpawn !== null && topSpawn.exit === null
  await until(() => topSpawn?.exit, { timeoutMs: (idleMs ?? 20_000) + 30_000, what: '顶层会话的原生被闲置回收' }).catch(() => null)
  const reclaimedAfterMs = topSpawn?.exit ? topSpawn.exit.t - idleSince : null
  const top_ = { end: endView(tt.end), disposedWhileIdle, archived, disposedAfterArchive, aliveAfterArchive, reclaimedAfterMs, idleMs }
  h.check('顶层会话：闲着 3 秒、归档之后都没收到 session/disposed，原生还活着', top_.end.kind === 'completed' && !disposedWhileIdle && archived === 'ok' && !disposedAfterArchive && aliveAfterArchive, top_)
  h.check('顶层会话：原生靠闲置回收（闲置时限之后、时限加 30 秒之内进程退出）', reclaimedAfterMs !== null && idleMs !== null && reclaimedAfterMs >= idleMs - 1_000 && reclaimedAfterMs <= idleMs + 30_000, top_)
  h.evidence('results', { children: results, top: top_ })
  h.evidence('spawns', p.spawns().map(spawnBrief))
  return { results, top: top_ }
}
