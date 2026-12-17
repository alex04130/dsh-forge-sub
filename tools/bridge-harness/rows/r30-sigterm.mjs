// 第 30 行（方案 4.6；3.6；EX E5-3）：两个会话各有活着的原生（一个在采样中、一个闲着），对 DSH 发 SIGTERM。
// 同一个沙箱、同一个测试 home 上另起一个 DSH（甲，h.startProcess）：会话一答完一轮闲着，会话二说一句后假上游回第一段文字就停住（采样中）。
// 主进程对甲发 SIGTERM（startProcess 的 stop），记甲多久退出；之后 5 s 内（照 E0 的 0.6 s 加余量）沙箱里不该有甲起的 Claude Code 进程。
// 预期：DSH 体面退出（E5：约 129 ms，退出码 0）；5 s 内没有残留 claude 进程。有残留就照 3.6 改用 spawnClaudeCodeProcess 记下子进程（改产品，
// 配离线测试）。顺带记：每个 CLI 从 SIGTERM 到退出用了多久（问题：经 spawnClaudeCodeProcess 交出的子进程关的时候及不及时发 exit）。
// C1 加（方案第 10 节第 4 条）：甲有一个看守进程；SIGTERM 之后它收到体面收尾，同一个窗口里也退出（宽限 2 s，CLI 先自己退了它就提前退）。
import { holdHandler, queue, userTexts } from '../lib/upstream.mjs'
import { alive, childProfile, clearCooldowns, orphanWatchers, prepare, startChild, until, waitChildState } from '../lib/inside.mjs'

export const meta = { id: 'r30-sigterm', title: '第 30 行：对 DSH 发 SIGTERM，原生都收掉', timeoutMs: 300_000 }

const TAG = { idle: 'H1 row 30 idle session', busy: 'H1 row 30 sampling session' }
const RESIDUE_WINDOW_MS = 5_000

/** @param {any} h */
export async function run(h) {
  await clearCooldowns(h)
  const p = await prepare(h)
  /** @type {any[]} */
  const stallLog = []
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => {
      const texts = userTexts(req.body)
      if (texts.includes(TAG.busy)) return { handler: holdHandler('stall-after-text', { text: 'H1 row 30 partial', maxMs: 120_000, now: p.now, log: stallLog }), label: 'busy-stall' }
      if (texts.includes(TAG.idle)) return { text: 'H1 row 30 idle session answered.', label: 'idle' }
      return { text: 'H1 row 30: not this row.', label: 'foreign' }
    },
  }))
  childProfile(h, 'h1r30')
  const a = await startChild(h, { label: 'r30a', profile: 'h1r30', offset: 1, plan: [
    { op: 'prepare' }, { op: 'open', as: 'idle' }, { op: 'say', as: 'idle', text: TAG.idle + ': answer.', wait: 'turn' },
    { op: 'open', as: 'busy' }, { op: 'say', as: 'busy', text: TAG.busy + ': start talking.', wait: 'stream' },
    { op: 'hold', ms: 500 }, { op: 'state', name: 'live' }, { op: 'hold', ms: 600_000 },
  ] })
  const live = await waitChildState(h, 'r30a', 'live', 180_000)
  const natives = live.spawns.filter((/** @type {any} */ s) => s.alive && String(s.projectDir).startsWith('forge-bridge-'))
  const watchers = orphanWatchers(live.pid)
  const termAt = p.now()
  const exit = await a.stop({ graceMs: 20_000 })
  const exitedAt = p.now()
  /** @type {Record<string, number | null>} */
  const goneAt = Object.fromEntries(natives.map((/** @type {any} */ s) => [String(s.pid), alive(s.pid) ? null : exitedAt]))
  await until(() => {
    for (const s of natives) if (goneAt[String(s.pid)] === null && !alive(s.pid)) goneAt[String(s.pid)] = p.now()
    return natives.every((/** @type {any} */ s) => goneAt[String(s.pid)] !== null)
  }, { timeoutMs: RESIDUE_WINDOW_MS, intervalMs: 50, what: '甲起的 CLI 都退出' }).catch(() => null)
  const residue = natives.filter((/** @type {any} */ s) => alive(s.pid)).map((/** @type {any} */ s) => ({ pid: s.pid, projectDir: s.projectDir }))
  const watcherGoneMs = await until(() => watchers.every((w) => !alive(w.pid)), { timeoutMs: RESIDUE_WINDOW_MS, intervalMs: 20, what: '看守进程退出' }).then(() => p.now() - termAt, () => null)
  for (const w of watchers) if (alive(w.pid)) { try { process.kill(w.pid, 'SIGKILL') } catch { /* 已退 */ } }
  // 窗口过了还有残留：再等它们自己退（有上限），记下多久，再收掉（台子不留进程）
  if (residue.length > 0) {
    await until(() => residue.every((x) => !alive(x.pid)), { timeoutMs: 60_000, intervalMs: 250, what: '残留的 CLI 自己退出' }).catch(() => null)
    for (const x of residue) if (alive(x.pid)) { try { process.kill(x.pid, 'SIGKILL') } catch { /* 已退 */ } }
  }
  const perCli = natives.map((/** @type {any} */ s) => ({ users: s.users.length, afterTermMs: goneAt[String(s.pid)] === null ? null : /** @type {number} */ (goneAt[String(s.pid)]) - termAt }))
  h.check('甲有两个活着的原生（一个闲着、一个在采样中）', natives.length === 2 && stallLog.length === 1, { natives: natives.length, stallLog })
  h.check('DSH 体面退出（SIGTERM 之后退出码 0）', exit?.code === 0, { exit, exitMs: exitedAt - termAt })
  h.check(`之后 ${RESIDUE_WINDOW_MS / 1000} s 内沙箱里没有残留的 claude 进程`, residue.length === 0, { residue, perCli })
  h.check('C1：甲有一个看守进程，SIGTERM 之后它在同一个窗口里退出', watchers.length === 1 && watcherGoneMs !== null, { watchers: watchers.length, watcherGoneMs })
  h.evidence('observations', { exitMs: exitedAt - termAt, exit, perCli, stallLog, watchers: watchers.length, watcherGoneMs })
  return { exitMs: exitedAt - termAt, perCli }
}
