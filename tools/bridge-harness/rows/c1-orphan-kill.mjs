// C1（claude-bridge 方案第 10 节）：DSH 没来得及收尾就死了（SIGKILL），它起的 Claude Code 连同后代要立刻被收掉。
// 同一个沙箱、同一个测试 home 上一次次另起 DSH（h.startProcess 跑 rows/child/agent.mjs，共用一个端口，前一个死了才起下一个），
// 在四种时刻 SIGKILL 它，每次记：
//   - 从发出 SIGKILL 到这个实例的 CLI 与它的后代（SIGKILL 前从 /proc 记下的子孙与同一进程组的）全部消失用了多久（要求 1 s 之内）；
//   - 假上游在 SIGKILL 之后新开始的、带这一次暗号的 Messages 请求有几个（目标 0）；同一段时间里假上游别的记录（CONNECT 之类）另数；
//   - 看守进程（命令行里有 bridge/orphan-watcher.js、父进程是这个 DSH）在不在、多久退出。
// （C1 第三个提交起另记 SIGKILL 的时刻与之后别的记录各是什么：第一次在改之前跑时只记了个数。）
// 时刻（第 10 节第 1、2、5 条）：
//   suspended：原生挂起着等工具结果（模型调 h1_gate，审批一直挂着）；被杀之后孤儿再来问，假上游回一句话收尾（同第 6 行）。
//   sampling：CLI 正在采样（假上游回第一段文字后停住 STALL_MS，再收尾）。
//   idle：原生常驻、没有回合在跑（答完一轮）。
//   loop：同 suspended，但被杀之后假上游一直回工具调用（那 9589 次的情形）；之后 LOOP_WATCH_MS 里请求数还涨不涨。
//   rewatch：会话一挂起（看守进程登记了它）→ 主进程 SIGKILL 看守进程 → 会话二说一句（起第二个 CLI 之前桥要重起看守进程、把会话一的 CLI 重新登记）
//            → SIGKILL DSH：两个 CLI 都要被收掉。
// 第 3 条（强杀后冷启动、发消息照第 6 行重建）：resume 给了时，第一次 suspended 被杀之后另起一个 DSH 恢复这个会话说一句：这一轮答完、起了一个新 CLI、
//   线上多一条 NRR（第 6 行与第 24 行本身另跑）。
// 每次的上限：消失等 GONE_WAIT_MS；到了还在的照实记下，再由台子收掉（整组 SIGKILL），不留进程。
// rowConfig：moments（缺省 ['suspended','sampling','idle']）、kills（每种时刻几次，缺省 10）、loopKills（缺省 1）、rewatch（缺省 1）、resume（缺省 true）、
//   goneWaitMs（缺省 20000）。改之前的代码上跑（第 6 条）：没有看守进程，消失要等孤儿自己退，预期第 1 条不成立。
import { readFileSync, readdirSync } from 'node:fs'
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { holdHandler, queue, userTexts } from '../lib/upstream.mjs'
import { childProfile, claudeProcesses, clearCooldowns, config, prepare, product, signalChild, startChild, until, waitChildState, GATE_TOOL } from '../lib/inside.mjs'

export const meta = { id: 'c1-orphan-kill', title: 'C1：强杀 DSH 后它起的 CLI 连同后代立刻被收掉', timeoutMs: 3_000_000 }

const GONE_LIMIT_MS = 1_000
const DEFAULT_GONE_WAIT_MS = 20_000
/** 采样时刻：假上游回第一段文字后停这么久再收尾（改之前的孤儿要等它）。 */
const STALL_MS = 6_000
/** loop：被杀之后看这么久请求数还涨不涨。 */
const LOOP_WATCH_MS = 10_000
/** 被杀之后再看这么久，数假上游新开始的请求（消失之后也接着数一会儿）。 */
const AFTER_GONE_WATCH_MS = 2_000
const WATCHER_SCRIPT = 'bridge/orphan-watcher.js'
/** 台子收尾时等最后一个体面停的 DSH 留下的 CLI 与看守进程退出的窗口（同第 30 行的 5 s：宽限 2 s 加余量）。 */
const SETTLE_WINDOW_MS = 5_000
const NRR = 'No response requested.'

/** /proc/<pid>/stat 里 ) 之后的字段：[状态, 父进程, 进程组, …]。读不到给 null。 @param {number} pid */
function statOf(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const f = text.slice(text.lastIndexOf(')') + 2).split(' ')
    return { state: f[0], ppid: Number(f[1]), pgrp: Number(f[2]), start: f[19] }
  } catch { return null }
}

/** 沙箱里此刻所有进程（pid → stat 与命令行）。 */
function table() {
  /** @type {Map<number, { state: string, ppid: number, pgrp: number, start: string, cmd: string }>} */
  const out = new Map()
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    const st = statOf(pid)
    if (st === null) continue
    let cmd = ''
    try { cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ') } catch { /* 刚退 */ }
    out.set(pid, { ...st, cmd })
  }
  return out
}

/** 一组根进程的子孙（按父进程链）与同一进程组的，连根本身；每个带启动时刻（防 pid 复用）。 @param {number[]} roots */
function familyOf(roots) {
  const t = table()
  const set = new Set(roots.filter((pid) => t.has(pid)))
  for (let grew = true; grew;) {
    grew = false
    for (const [pid, p] of t) if (!set.has(pid) && (set.has(p.ppid) || roots.includes(p.pgrp))) { set.add(pid); grew = true }
  }
  return [...set].map((pid) => ({ pid, start: /** @type {any} */ (t.get(pid)).start, root: roots.includes(pid) }))
}

/** 这个进程还在（同一个启动时刻、不是僵尸）。 @param {{ pid: number, start: string }} x */
const stillThere = (x) => { const st = statOf(x.pid); return st !== null && st.start === x.start && st.state !== 'Z' }

/** 父进程是 dshPid 的看守进程。 @param {number} dshPid */
const watchersOf = (dshPid) => [...table()].filter(([, p]) => p.ppid === dshPid && p.cmd.includes(WATCHER_SCRIPT) && p.state !== 'Z').map(([pid, p]) => ({ pid, start: p.start }))
/** 沙箱里全部看守进程（不论父进程）。 */
const allWatchers = () => [...table()].filter(([, p]) => p.cmd.includes(WATCHER_SCRIPT) && p.state !== 'Z').map(([pid, p]) => ({ pid, ppid: p.ppid, start: p.start }))

/** 台子收尾：还在的整组 SIGKILL（不留进程）。 @param {Array<{ pid: number, start: string }>} xs */
function reap(xs) {
  for (const x of xs) {
    if (!stillThere(x)) continue
    try { process.kill(-x.pid, 'SIGKILL') } catch { /* 不是组长 */ }
    try { process.kill(x.pid, 'SIGKILL') } catch { /* 已退 */ }
  }
}

/** @param {any} h */
export async function run(h) {
  const rc = config().rowConfig ?? {}
  const moments = /** @type {string[]} */ (rc.moments ?? ['suspended', 'sampling', 'idle'])
  const kills = Number(rc.kills ?? 10)
  const loopKills = Number(rc.loopKills ?? 1)
  const rewatchKills = Number(rc.rewatch ?? 1)
  const resume = rc.resume !== false
  const goneWaitMs = Number(rc.goneWaitMs ?? DEFAULT_GONE_WAIT_MS)
  await clearCooldowns(h)
  const p = await prepare(h)
  const prod = await product()
  const gateName = NATIVE_PREFIX + prod.toNative(GATE_TOOL)
  /** 每个暗号的状态：killed 之后孤儿来问的照 mode 答。 @type {Map<string, { mode: string, killed: boolean, asks: number[] }>} */
  const tags = new Map()
  /** @type {any[]} */
  const stallLog = []
  const tagOf = (/** @type {string} */ texts) => [...tags.keys()].find((t) => texts.includes(t)) ?? null
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => {
      const texts = userTexts(req.body)
      if (texts.includes('C1 after restart')) return { text: 'C1 answered after the restart.', label: 'after-restart' }
      const tag = tagOf(texts)
      if (tag === null) return { text: 'C1: not this row.', label: 'foreign' }
      const s = /** @type {any} */ (tags.get(tag))
      if (s.killed) {
        s.asks.push(p.now())
        if (s.mode === 'loop') return { text: 'Calling the tool again.', toolUse: { name: gateName, input: { note: 'c1-loop' } }, label: 'orphan-loop' }
        return { text: 'C1: the tool failed, stopping here.', label: 'orphan-end' }
      }
      if (s.mode === 'sampling') return { handler: holdHandler('stall-after-text', { text: 'C1 partial', maxMs: STALL_MS, now: p.now, log: stallLog }), label: 'stall' }
      if (s.mode === 'idle') return { text: 'C1 idle session answered.', label: 'idle' }
      // suspended、loop、rewatch 的会话一：调 h1_gate，审批一直挂着
      if (s.mode === 'rewatch-second') return { text: 'C1 second session answered.', label: 'rewatch-second' }
      return { text: 'Asking for approval.', toolUse: { name: gateName, input: { note: 'c1' } }, label: 'gate' }
    },
  }))
  childProfile(h, 'c1')

  /** @type {any[]} */
  const results = []
  let n = 0
  /**
   * 起一个 DSH 到给的时刻，SIGKILL 它，量。
   * @param {string} mode @param {number} k
   */
  const once = async (mode, k) => {
    n += 1
    const label = `c1n${n}`
    const tag = `C1 ${mode} kill ${k} [${n}]`
    const second = `C1 rewatch second ${k} [${n}]`
    tags.set(tag, { mode, killed: false, asks: [] })
    if (mode === 'rewatch') tags.set(second, { mode: 'rewatch-second', killed: false, asks: [] })
    const say = mode === 'idle' ? { wait: 'turn' } : mode === 'sampling' ? { wait: 'stream' } : { wait: 'gate' }
    const plan = [
      { op: 'prepare' }, { op: 'gate' }, { op: 'open', as: 's' }, { op: 'say', as: 's', text: tag + ': go.', ...say }, { op: 'hold', ms: mode === 'sampling' ? 300 : 1_000 },
      ...(mode === 'rewatch' ? [{ op: 'state', name: 'first' }, { op: 'await', name: 'second', maxMs: 60_000 }, { op: 'open', as: 's2' }, { op: 'say', as: 's2', text: second + ': answer.', wait: 'turn' }, { op: 'hold', ms: 1_000 }] : []),
      { op: 'state', name: 'ready' }, { op: 'hold', ms: 600_000 },
    ]
    const a = await startChild(h, { label, profile: 'c1', offset: 1, plan })
    /** @type {any} */
    let watcherKill = null
    if (mode === 'rewatch') {
      const first = await waitChildState(h, label, 'first', 180_000)
      const before = watchersOf(a.pid)
      const firstCli = first.spawns.filter((/** @type {any} */ s) => s.alive && String(s.projectDir).startsWith('forge-bridge-')).map((/** @type {any} */ s) => s.pid)
      for (const w of before) { try { process.kill(w.pid, 'SIGKILL') } catch { /* 已退 */ } }
      const goneW = await until(() => before.every((w) => !stillThere(w)), { timeoutMs: 5_000, intervalMs: 20, what: '看守进程被杀' }).then(() => true, () => false)
      watcherKill = { before: before.map((w) => w.pid), gone: goneW, firstCli }
      signalChild(h, label, 'second')
    }
    const ready = await waitChildState(h, label, 'ready', 240_000)
    const natives = ready.spawns.filter((/** @type {any} */ s) => s.alive && String(s.projectDir).startsWith('forge-bridge-'))
    const roots = natives.map((/** @type {any} */ s) => s.pid)
    const family = familyOf(roots)
    const watchers = watchersOf(a.pid)
    if (watcherKill !== null) watcherKill.after = watchers.map((w) => w.pid)
    const recordsBefore = p.up.records.length
    for (const t of [tag, second]) { const s = tags.get(t); if (s !== undefined) s.killed = true }
    const killedAt = p.now()
    const killed = await a.kill()
    // 消失：每 10 ms 看一次，有上限
    /** @type {Map<number, number>} */
    const goneAt = new Map()
    const watchersGoneAt = new Map()
    await until(() => {
      for (const x of family) if (!goneAt.has(x.pid) && !stillThere(x)) goneAt.set(x.pid, p.now() - killedAt)
      for (const w of watchers) if (!watchersGoneAt.has(w.pid) && !stillThere(w)) watchersGoneAt.set(w.pid, p.now() - killedAt)
      return goneAt.size === family.length && watchersGoneAt.size === watchers.length
    }, { timeoutMs: goneWaitMs, intervalMs: 10, what: '这个实例的 CLI 与后代消失' }).catch(() => null)
    const left = family.filter((x) => stillThere(x))
    // 消失之后再看一会儿（loop 看得更久），数被杀之后新开始的请求
    await h.sleep(mode === 'loop' ? LOOP_WATCH_MS : AFTER_GONE_WATCH_MS)
    const asks = [...(tags.get(tag)?.asks ?? []), ...(tags.get(second)?.asks ?? [])].filter((t) => t >= killedAt)
    const loopAsksLastHalf = mode === 'loop' ? asks.filter((t) => t >= killedAt + LOOP_WATCH_MS / 2).length : null
    // 别的记录（CONNECT、遥测、引导一类，不是 Messages）：方法、去掉查询串的路径、结局、离 SIGKILL 多久
    const others = p.up.records.slice(recordsBefore).filter((/** @type {any} */ r) => r.t >= killedAt && !(r.path?.startsWith('/v1/messages')))
      .map((/** @type {any} */ r) => ({ dt: r.t - killedAt, method: r.method, path: r.path === null || r.path === undefined ? null : String(r.path).split('?')[0], outcome: r.outcome }))
    const otherRecords = others.length
    const stillLeft = family.filter((x) => stillThere(x))
    reap(stillLeft)
    reap(watchers)
    const goneMs = family.length === 0 ? null : left.length > 0 ? null : Math.max(...family.map((x) => /** @type {number} */ (goneAt.get(x.pid))))
    const row = {
      n, mode, k, killedSignal: killed?.signal ?? null, clis: roots.length, family: family.length,
      descendants: family.filter((x) => !x.root).length,
      goneMs, leftAfterWait: left.length, leftAtEnd: stillLeft.length,
      killedAt, asksAfterKill: asks.length, asksAfterKillMs: asks.map((t) => t - killedAt), loopAsksLastHalf, otherRecordsAfterKill: otherRecords, othersAfterKill: others,
      watchers: watchers.length, watcherGoneMs: watchers.length === 0 ? null : Math.max(...watchers.map((w) => watchersGoneAt.get(w.pid) ?? -1)),
      ...(watcherKill === null ? {} : { watcherKill: { killedOld: watcherKill.before.length, oldGone: watcherKill.gone, newWatcher: watcherKill.after.length === 1 && !watcherKill.before.includes(watcherKill.after[0]), firstCliStillListed: watcherKill.firstCli.every((/** @type {number} */ pid) => roots.includes(pid)) } }),
      sessionId: ready.sessions.s,
    }
    results.push(row)
    h.note(`#${n} ${mode}：CLI ${row.clis} 个、后代 ${row.descendants} 个；${goneMs === null ? `${goneWaitMs} ms 内没全部消失（还剩 ${left.length}）` : `SIGKILL 后 ${goneMs} ms 全部消失`}；之后新开始的请求 ${asks.length} 个；看守进程 ${watchers.length} 个${row.watcherGoneMs === null ? '' : `（${row.watcherGoneMs} ms 后退出）`}`)
    return row
  }

  for (const mode of moments) for (let k = 1; k <= kills; k++) await once(mode, k)
  for (let k = 1; k <= loopKills; k++) await once('loop', k)
  for (let k = 1; k <= rewatchKills; k++) await once('rewatch', k)

  // 第 3 条：第一次 suspended 被杀之后冷启动、恢复那个会话说一句
  /** @type {any} */
  let after = null
  if (resume) {
    const victim = results.find((r) => r.mode === 'suspended') ?? null
    if (victim !== null) {
      const markRecords = p.up.records.length
      const b = await startChild(h, { label: 'c1resume', profile: 'c1', offset: 1, plan: [
        { op: 'prepare' }, { op: 'resume', as: 's', sessionId: victim.sessionId }, { op: 'say', as: 's', text: 'C1 after restart: say something.', wait: 'turn' }, { op: 'state', name: 'after' },
      ] })
      const st = await waitChildState(h, 'c1resume', 'after', 240_000)
      await b.stop()
      const mains = p.up.records.slice(markRecords).filter((/** @type {any} */ r) => r.path?.startsWith('/v1/messages') && r.reqClass === 'main' && r.toolCount > 0 && userTexts(p.body(r)).includes('C1 after restart'))
      const wire = mains[0] === undefined ? null : p.body(mains[0])
      const wireNrr = (wire?.messages ?? []).filter((/** @type {any} */ m) => m.role === 'assistant' && JSON.stringify(m.content).includes(NRR)).length
      after = { ends: st.ends.s ?? null,
        newClis: st.spawns.filter((/** @type {any} */ s) => String(s.projectDir).startsWith('forge-bridge-')).length, mains: mains.length, wireNrr }
    }
  }

  const byMode = (/** @type {string} */ m) => results.filter((r) => r.mode === m)
  const maxOf = (/** @type {any[]} */ rs) => (rs.some((r) => r.goneMs === null) ? null : Math.max(...rs.map((r) => r.goneMs)))
  const summary = Object.fromEntries([...moments, 'loop', 'rewatch'].filter((m) => byMode(m).length > 0).map((m) => [m, {
    kills: byMode(m).length, maxGoneMs: maxOf(byMode(m)), goneMs: byMode(m).map((r) => r.goneMs), asksAfterKill: byMode(m).map((r) => r.asksAfterKill),
    totalAsksAfterKill: byMode(m).reduce((s, r) => s + r.asksAfterKill, 0), descendants: byMode(m).map((r) => r.descendants), watchers: byMode(m).map((r) => r.watchers),
  }]))
  for (const m of moments) {
    const rs = byMode(m)
    h.check(`第 1 条（${m}）：${rs.length} 次强杀，每次 CLI 与后代在 ${GONE_LIMIT_MS} ms 内全部消失（最大 ${maxOf(rs)} ms）`, rs.length >= 1 && rs.every((r) => r.clis >= 1 && r.goneMs !== null && r.goneMs <= GONE_LIMIT_MS), summary[m])
    h.check(`第 1 条（${m}）：强杀之后假上游没有新开始的请求（共 ${summary[m].totalAsksAfterKill} 个）`, summary[m].totalAsksAfterKill === 0, summary[m].asksAfterKill)
  }
  if (loopKills > 0) {
    const rs = byMode('loop')
    h.check('第 2 条（一直回工具调用）：强杀后请求不再增加、进程消失', rs.every((r) => r.goneMs !== null && r.goneMs <= GONE_LIMIT_MS && r.loopAsksLastHalf === 0),
      rs.map((r) => ({ goneMs: r.goneMs, asksAfterKill: r.asksAfterKill, asksInLastHalf: r.loopAsksLastHalf, leftAfterWait: r.leftAfterWait })))
  }
  if (rewatchKills > 0) {
    const rs = byMode('rewatch')
    h.check('第 5 条：DSH 活着时杀掉看守进程、再起一个原生：新的看守进程起来了，两个 CLI 在强杀 DSH 后照样在 1 s 内被收掉、没有新请求',
      rs.every((r) => r.watcherKill?.killedOld === 1 && r.watcherKill.oldGone && r.watcherKill.newWatcher && r.watcherKill.firstCliStillListed && r.clis === 2 && r.goneMs !== null && r.goneMs <= GONE_LIMIT_MS && r.asksAfterKill === 0),
      rs.map((r) => ({ watcherKill: r.watcherKill, clis: r.clis, goneMs: r.goneMs, asksAfterKill: r.asksAfterKill })))
  }
  h.check('看守进程：每个被杀的 DSH 都有且只有一个，收完之后自己退出（1 s 内）', results.every((r) => r.watchers === 1 && r.watcherGoneMs !== null && r.watcherGoneMs >= 0 && r.watcherGoneMs <= GONE_LIMIT_MS),
    results.map((r) => ({ n: r.n, watchers: r.watchers, watcherGoneMs: r.watcherGoneMs })))
  if (after !== null) {
    h.check('第 3 条：强杀之后冷启动、恢复会话说一句：这一轮答完，起了一个新 CLI，线上多一条 NRR', after.ends?.kind === 'completed' && after.newClis === 1 && after.mains === 1 && after.wireNrr === 1, after)
  }
  // 台子收尾：最后一个 DSH（第 3 条的 c1resume，体面停的）退了之后，它的看守进程还在宽限里等 CLI 自己退（宽限 2 s、每 50 ms 看一次），
  // 刚 stop 完就读进程表会读到它。照第 30 行的窗口等它们退（有上限），记下等了多久；窗口过了还在的才算留下，再由台子收掉。
  const settleAt = p.now()
  const settled = await until(() => claudeProcesses().length === 0 && allWatchers().length === 0, { timeoutMs: SETTLE_WINDOW_MS, intervalMs: 20, what: '收尾时的 CLI 与看守进程退出' })
    .then(() => p.now() - settleAt, () => null)
  const leftovers = { clis: claudeProcesses().length, watchers: allWatchers().length, settledMs: settled, windowMs: SETTLE_WINDOW_MS }
  h.check(`台子收尾：${SETTLE_WINDOW_MS / 1000} s 内沙箱里没有留下本行的 CLI 与看守进程`, settled !== null && leftovers.clis === 0 && leftovers.watchers === 0, leftovers)
  reap(allWatchers())
  h.evidence('kills', results)
  h.evidence('summary', { summary, after, stallLog: stallLog.length })
  return { summary, after }
}
