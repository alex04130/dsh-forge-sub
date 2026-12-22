// C2（claude-bridge 方案第 10 节「补」）：主人平常怎么停 DSH——在终端里按 Ctrl+C（一下、连按两下）、关终端窗口；再加一个未捕获的 rejection。
// 同一个沙箱、同一个测试 home 上一次次另起 DSH（共用一个端口，前一个死了才起下一个）：
//   - Ctrl+C 与关终端：DSH 起在一个伪终端上，摆成终端 → 交互 shell → 前台作业 DSH 的样子（lib/inside.mjs 的 startTtyChild、lib/pty-host.py）。
//     Ctrl+C 是往伪终端的主端写 ^C，由行规程把 SIGINT 发给终端的前台进程组（不是只发给 DSH 一个 pid：那是第 30 行）；
//     关终端是关掉主端，内核挂断，shell 那一层收到 SIGHUP 照 bash 的做法转发给前台作业。
//   - 未捕获的 rejection：普通另起的 DSH（startChild），探针在里面造一个没人接的 rejection。
// 每次停之前从 /proc 记下这个实例的 CLI（经桥起的原生）与它们的后代、看守进程、DSH 自己别的子孙（盘点与读数起的 Claude 进程之类），
// 以及各自在哪个会话（setsid 之后不在终端的会话里，终端的信号打不到）。每次记：
//   - DSH 的退出码或信号、离信号多久退出；
//   - 从信号到 CLI 与后代全部消失用了多久（报最大值）、看守进程多久退出、别的子孙各活了多久；
//   - 信号之后假上游新开始的、带这一次暗号的 Messages 请求有几个（目标 0），同一段时间里别的记录各是什么。
// 各部分（parts）：
//   once    按一下 Ctrl+C，三种时刻（suspended：挂起等工具结果；sampling：CLI 正在采样；idle：原生闲着）。要求：退出码 130；CLI 与后代在
//           宽限（看守进程的 2 s）加 1 s 之内全部消失；之后冷启动、发消息，会话照常接上（每种时刻的第一个）。
//   twice   连按两下，第二下落在收尾还没完的时候：探针挂一个 slowCleanupMs 的慢收尾，第二下在第一下之后 secondAfterMs 毫秒。
//           要求：DSH 被强退（慢收尾开始了、DSH 在第二下之后、慢收尾结束之前退出）；CLI 与后代照样在宽限加 1 s 之内消失；之后冷启动照常。
//   hup     关终端：DSH 不收尾直接死（SIGHUP）；CLI 与后代 1 s 之内消失；看守进程不在终端的会话里，没有跟着终端一起死，是它收掉的 CLI。
//   twice0  （C2b，第 10 节「补二」第 2 条）连按两下，两下在同一毫秒里发出（伪终端那一层两次写 ^C 之间不睡），不挂慢收尾：强退有机会赶在插件的收尾之前。
//           每次照实记是哪条路收掉 CLI 的：插件的收尾已经把体面收尾发给看守进程（path graceful），还是没发出就被强退、看守进程因管道到头动手（path eof）。
//           判断靠两份记录：DSH 里看守进程管道的旁观（每行当场落盘，强退也留得下）；伪终端那一层当收养者，CLI 过继过来时收尸报出的退出状态。
//           DSH 里另记停的时候做了什么（lib/inside.mjs 的 processTap）：收到了几个 SIGINT（两下挨得太近时内核把还没递出去的第二个并进第一个，
//           DSH 只走体面收尾）、'exit' 事件的时刻、给 CLI 的 kill。
//           twice0GapMs 可以把两下拉开几毫秒（不是同一毫秒了，照实标出），看强退赶在收尾之前时是哪条路。
//           体面收尾没发出时再照每个 CLI 是怎么没的分：看守进程因管道到头动手（path eof，CLI 死于 SIGKILL）；SDK 挂在 process 'exit' 上的 killAll
//           给它发了 SIGTERM（path exit-hook：强退走的是 process.exit，这个钩子照样跑）；'exit' 之前插件收尾里的会话表已经关掉了它（path closed）。
//           要求同 twice 的消失、请求、看守进程三条与退出码 130；另外凡是体面收尾没发出的那几次：每个 CLI 都有人收（自己退的不算），
//           CLI 与后代在信号之后 1 s 之内消失（同关终端），看守进程在 DSH 的 'exit' 之后才退。一次也没赶上就照实写「没赶上」与次数。
//           相隔超过 1 ms 的那几次（机器忙时两次写之间会被抢走 CPU）标成 sameMs false：照样核收得干不干净，但不算进「同一毫秒里赶上几次」；
//           每种时刻至少要有一次真是同一毫秒。
//           诱饵（lib/inside.mjs 的 registerDecoy）：停之前另起一个 SDK 不认识的进程，照 CLI 的写法登记给看守进程。体面收尾没发出的那几次，
//           它必须死于看守进程的 SIGKILL、1 s 之内：看守进程不理管道到头时，CLI 多半已被 SDK 的 exit 钩子收掉、看不出来，诱饵每次都看得出来。
//           另外每一次都核：看守进程离开时 CLI 与后代都已在死（C1 的设计：看守进程要么等它们退完，要么先 SIGKILL 整组再退）。
//           「在死」= 不在了、僵尸、正在退出（stat 的 PF_EXITING），或 SIGKILL 已经挂上（status 的 SigPnd/ShdPnd：kill 当场就挂上，
//           早于它真退出——一个 200 MB 的 CLI 被 SIGKILL 之后到变僵尸可以晚过看守进程退出 30 ms，只看消失会误判）。
//           每轮先看看守进程、再看 CLI：看守进程已经走了而 CLI 还没在死，就记下（cliAliveAfterWatcher）。看守进程不理管道到头时，
//           SDK 的 exit 钩子发的 SIGTERM 没赶在 DSH 死之前收掉的那个 CLI 就会这样。
//   reject  未捕获的 rejection：DSH 退出码 1；CLI 与后代消失（宽限加 1 s 之内）。
// once、twice、twice0、reject 另各核一条（C2b，「补二」第 1 条）：停之前记下的 CLI 都不在 DSH 的进程组里、在 DSH 的会话之外（C1 让 CLI 自领进程组）。
//   C1 之前的代码上这一条照预期不成立（对照只记不求）。
// 在 C1 之前的代码上（第 5 条，只作对照）只跑 once：那时 CLI 在 DSH 的进程组里，自己也收到 SIGINT；各项照实记，不要求成立。
// 每次的上限：消失等 goneWaitMs；到了还在的照实记下，再由台子收掉（整组 SIGKILL），不留进程。
// rowConfig：parts（缺省 ['once','twice','twice0','hup','reject']）、moments（缺省三种）、once（每种时刻几次，缺省 5）、twice0（缺省 5）、twice、hup、reject（缺省各 3）、
//   resume（缺省 true）、slowCleanupMs（缺省 3000）、secondAfterMs（缺省 300）、twice0GapMs（twice0 两下之间，缺省 0）、goneWaitMs（缺省 20000）。
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { holdHandler, queue, userTexts } from '../lib/upstream.mjs'
import { childProfile, claudeProcesses, clearCooldowns, config, prepare, product, signalChild, startChild, startTtyChild, until, waitChildState, GATE_TOOL } from '../lib/inside.mjs'

export const meta = { id: 'c2-terminal-stop', title: 'C2：在终端里停 DSH（Ctrl+C 一下、两下、关终端、未捕获的 rejection）', timeoutMs: 3_000_000 }

/** 看守进程体面收尾的宽限（产品缺省，bridge/orphan-guard.js 的 shutdown）。 */
const GRACE_MS = 2_000
/** 体面的几种停法（Ctrl+C、两下、rejection）：CLI 与后代在宽限加 1 s 之内消失。 */
const GRACEFUL_LIMIT_MS = GRACE_MS + 1_000
/** 关终端：DSH 不收尾，CLI 与后代 1 s 之内消失（同 C1 的强杀）。 */
const HUP_LIMIT_MS = 1_000
const DEFAULT_GONE_WAIT_MS = 20_000
/** 采样时刻：假上游回第一段文字后停这么久再收尾。 */
const STALL_MS = 6_000
/** 消失之后再看这么久，数假上游新开始的请求。 */
const AFTER_GONE_WATCH_MS = 2_000
/** 两次写 ^C 之间不睡也可能跨过毫秒的边界：相差 1 ms 以内算同一毫秒。 */
const SAME_MS = 1
/** 关终端之后等伪终端那一层退出的上限。 */
const TTY_DONE_WAIT_MS = 10_000
const WATCHER_SCRIPT = 'bridge/orphan-watcher.js'
/** 台子收尾时等最后一个体面停的 DSH 留下的 CLI 与看守进程退出的窗口（同 C1 行）。 */
const SETTLE_WINDOW_MS = 5_000
const NRR = 'No response requested.'

/** /proc/<pid>/stat 里 ) 之后的字段：状态、父进程、进程组、会话、启动时刻。读不到给 null。 @param {number} pid */
function statOf(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const f = text.slice(text.lastIndexOf(')') + 2).split(' ')
    return { state: f[0], ppid: Number(f[1]), pgrp: Number(f[2]), sid: Number(f[3]), start: f[19] }
  } catch { return null }
}

/** 沙箱里此刻所有进程（pid → stat 与命令行）。 */
function table() {
  /** @type {Map<number, { state: string, ppid: number, pgrp: number, sid: number, start: string, cmd: string[] }>} */
  const out = new Map()
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    const st = statOf(pid)
    if (st === null) continue
    let cmd = /** @type {string[]} */ ([])
    try { cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean) } catch { /* 刚退 */ }
    out.set(pid, { ...st, cmd })
  }
  return out
}

/** 一组根进程的子孙（按父进程链）与同一进程组的，连根本身；每个带启动时刻（防 pid 复用）与会话。 @param {ReturnType<typeof table>} t @param {number[]} roots */
function familyOf(t, roots) {
  const set = new Set(roots.filter((pid) => t.has(pid)))
  for (let grew = true; grew;) {
    grew = false
    for (const [pid, p] of t) if (!set.has(pid) && (set.has(p.ppid) || roots.includes(p.pgrp))) { set.add(pid); grew = true }
  }
  return [...set].map((pid) => { const p = /** @type {any} */ (t.get(pid)); return { pid, start: p.start, sid: p.sid, pgrp: p.pgrp, root: roots.includes(pid) } })
}

/** 这个进程还在（同一个启动时刻、不是僵尸）。 @param {{ pid: number, start: string }} x */
const stillThere = (x) => { const st = statOf(x.pid); return st !== null && st.start === x.start && st.state !== 'Z' }

/** stat 的 flags 里「正在退出」那一位（include/linux/sched.h）。 */
const PF_EXITING = 0x4
/** SIGKILL（9）在挂起信号掩码里的那一位。 */
const SIGKILL_BIT = 1n << 8n

/**
 * 这个进程在死了：不在了（或 pid 换了人）、僵尸、正在退出，或 SIGKILL 已经挂上（kill 当场挂上，不等它被调度）。
 * @param {{ pid: number, start: string }} x
 */
function dying(x) {
  try {
    const text = readFileSync(`/proc/${x.pid}/stat`, 'utf8')
    const f = text.slice(text.lastIndexOf(')') + 2).split(' ')
    if (f[19] !== x.start || f[0] === 'Z' || f[0] === 'X' || (Number(f[6]) & PF_EXITING) !== 0) return true
    const status = readFileSync(`/proc/${x.pid}/status`, 'utf8')
    for (const key of ['SigPnd', 'ShdPnd']) {
      const m = new RegExp(`^${key}:\\s*([0-9a-f]+)`, 'm').exec(status)
      if (m !== null && (BigInt('0x' + m[1]) & SIGKILL_BIT) !== 0n) return true
    }
    return false
  } catch { return true }
}

/** 台子收尾：还在的整组 SIGKILL（不留进程）。 @param {Array<{ pid: number, start: string }>} xs */
function reap(xs) {
  for (const x of xs) {
    if (!stillThere(x)) continue
    try { process.kill(-x.pid, 'SIGKILL') } catch { /* 不是组长 */ }
    try { process.kill(x.pid, 'SIGKILL') } catch { /* 已退 */ }
  }
}

/** 沙箱里全部看守进程（不论父进程）。 */
const allWatchers = () => [...table()].filter(([, p]) => p.cmd.join(' ').includes(WATCHER_SCRIPT) && p.state !== 'Z').map(([pid, p]) => ({ pid, start: p.start }))

/** @param {number[]} xs */
const maxOrNull = (xs) => (xs.length === 0 ? null : Math.max(...xs))

/** @param {any} h */
export async function run(h) {
  const rc = config().rowConfig ?? {}
  const parts = /** @type {string[]} */ (rc.parts ?? ['once', 'twice', 'twice0', 'hup', 'reject'])
  const moments = /** @type {string[]} */ (rc.moments ?? ['suspended', 'sampling', 'idle'])
  /** @type {Record<string, number>} */
  const counts = { once: Number(rc.once ?? 5), twice: Number(rc.twice ?? 3), twice0: Number(rc.twice0 ?? 5), hup: Number(rc.hup ?? 3), reject: Number(rc.reject ?? 3) }
  const resume = rc.resume !== false
  const slowCleanupMs = Number(rc.slowCleanupMs ?? 3_000)
  const secondAfterMs = Number(rc.secondAfterMs ?? 300)
  const twice0GapMs = Number(rc.twice0GapMs ?? 0)
  const goneWaitMs = Number(rc.goneWaitMs ?? DEFAULT_GONE_WAIT_MS)
  const t0 = config().t0
  await clearCooldowns(h)
  const p = await prepare(h)
  const prod = await product()
  const gateName = NATIVE_PREFIX + prod.toNative(GATE_TOOL)
  /** 每个暗号的状态：stopped 之后再来问的照 orphan-end 答。 @type {Map<string, { mode: string, stopped: boolean, asks: number[] }>} */
  const tags = new Map()
  /** @type {any[]} */
  const stallLog = []
  const tagOf = (/** @type {string} */ texts) => [...tags.keys()].find((t) => texts.includes(t)) ?? null
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => {
      const texts = userTexts(req.body)
      if (texts.includes('C2 after restart')) return { text: 'C2 answered after the restart.', label: 'after-restart' }
      const tag = tagOf(texts)
      if (tag === null) return { text: 'C2: not this row.', label: 'foreign' }
      const s = /** @type {any} */ (tags.get(tag))
      if (s.stopped) {
        s.asks.push(p.now())
        return { text: 'C2: the tool failed, stopping here.', label: 'after-stop' }
      }
      if (s.mode === 'sampling') return { handler: holdHandler('stall-after-text', { text: 'C2 partial', maxMs: STALL_MS, now: p.now, log: stallLog }), label: 'stall' }
      if (s.mode === 'idle') return { text: 'C2 idle session answered.', label: 'idle' }
      return { text: 'Asking for approval.', toolUse: { name: gateName, input: { note: 'c2' } }, label: 'gate' }
    },
  }))
  childProfile(h, 'c2')

  /** @type {any[]} */
  const results = []
  /** @type {string[]} */
  const versions = []
  let n = 0
  /** 伪终端那一层还没退的（台子收尾时收掉）。 @type {any[]} */
  const ttys = []

  /**
   * 起一个 DSH 到给的时刻，照 kind 停它，量。
   * @param {string} kind @param {string} mode @param {number} k
   */
  const once = async (kind, mode, k) => {
    n += 1
    const label = `c2n${n}`
    const tag = `C2 ${kind} ${mode} ${k} [${n}]`
    tags.set(tag, { mode, stopped: false, asks: [] })
    const say = mode === 'idle' ? { wait: 'turn' } : mode === 'sampling' ? { wait: 'stream' } : { wait: 'gate' }
    const plan = [
      { op: 'prepare' }, { op: 'pipeTap' }, { op: 'gate' }, { op: 'open', as: 's' }, { op: 'say', as: 's', text: tag + ': go.', ...say }, { op: 'hold', ms: mode === 'sampling' ? 300 : 1_000 },
      ...(kind === 'twice' ? [{ op: 'slowCleanup', ms: slowCleanupMs }] : []),
      ...(kind === 'twice0' ? [{ op: 'decoy' }] : []),
      { op: 'state', name: 'ready' },
      ...(kind === 'reject' ? [{ op: 'await', name: 'reject', maxMs: 600_000 }, { op: 'reject' }] : []),
      { op: 'hold', ms: 600_000 },
    ]
    const tty = kind === 'reject' ? null : await startTtyChild(h, { label, profile: 'c2', offset: 1, plan })
    if (tty !== null) ttys.push(tty)
    const plain = kind === 'reject' ? await startChild(h, { label, profile: 'c2', offset: 1, plan }) : null
    const ready = await waitChildState(h, label, 'ready', 240_000)
    if (ready.dshVersion !== null && !versions.includes(ready.dshVersion)) versions.push(ready.dshVersion)
    const dshPid = /** @type {number} */ (ready.pid)
    const t = table()
    const dsh = { pid: dshPid, start: /** @type {any} */ (t.get(dshPid))?.start, sid: /** @type {any} */ (t.get(dshPid))?.sid, pgrp: /** @type {any} */ (t.get(dshPid))?.pgrp }
    const natives = ready.spawns.filter((/** @type {any} */ s) => s.alive && String(s.projectDir).startsWith('forge-bridge-'))
    const roots = natives.map((/** @type {any} */ s) => s.pid)
    const family = familyOf(t, roots)
    const watchers = [...t].filter(([, x]) => x.ppid === dshPid && x.cmd.join(' ').includes(WATCHER_SCRIPT) && x.state !== 'Z').map(([pid, x]) => ({ pid, start: x.start, sid: x.sid }))
    // DSH 别的子孙（不是原生一家、不是看守进程）：名字只记可执行文件的文件名
    const decoy = ready.decoy === null ? null : { pid: ready.decoy, start: /** @type {any} */ (t.get(ready.decoy))?.start }
    const skip = new Set([dshPid, ...(decoy === null ? [] : [decoy.pid]), ...family.map((x) => x.pid), ...watchers.map((w) => w.pid)])
    const others = familyOf(t, [dshPid]).filter((x) => !skip.has(x.pid) && !family.some((f) => f.pid === x.pid))
      .map((x) => ({ ...x, name: basename(/** @type {any} */ (t.get(x.pid)).cmd[0] ?? '?'), claude: claudeProcesses().some((c) => c.pid === x.pid) }))
    const recordsBefore = p.up.records.length
    const s = tags.get(tag)
    if (s !== undefined) s.stopped = true
    // 停
    /** @type {number[]} */
    let sentAt = []
    if (tty !== null && kind === 'once') sentAt = await tty.intr()
    else if (tty !== null && kind === 'twice') sentAt = await tty.intr2(secondAfterMs)
    else if (tty !== null && kind === 'twice0') sentAt = await tty.intr2(twice0GapMs)
    else if (tty !== null && kind === 'hup') sentAt = await tty.hup()
    else signalChild(h, label, 'reject')
    // 消失：每 10 ms 看一次，有上限（时刻先记成 Unix 毫秒，知道信号时刻之后再换算）
    /** @type {Map<number, number>} */
    const goneAt = new Map()
    /** @type {Map<number, number>} */
    const watchersGoneAt = new Map()
    /** @type {Map<number, number>} */
    const othersGoneAt = new Map()
    let dshGoneAt = /** @type {number | null} */ (null)
    let decoyGoneAt = /** @type {number | null} */ (null)
    const seeDecoy = () => { if (decoy !== null && decoyGoneAt === null && !stillThere(decoy)) decoyGoneAt = Date.now() }
    /** 看守进程都走了之后还没在死的 CLI 与后代（pid → 第一次看到的时刻）。 @type {Map<number, number>} */
    const aliveAfterWatcher = new Map()
    await until(() => {
      const at = Date.now()
      // 先看看守进程、再看 CLI：反过来会把「看 CLI 时还活着、看看守进程之前刚挨了 SIGKILL」误记成看守进程先走
      if (watchers.length > 0 && watchers.every((w) => watchersGoneAt.has(w.pid) || !stillThere(w))) {
        for (const x of family) if (!aliveAfterWatcher.has(x.pid) && !dying(x)) aliveAfterWatcher.set(x.pid, at)
      }
      for (const x of family) if (!goneAt.has(x.pid) && !stillThere(x)) goneAt.set(x.pid, at)
      for (const w of watchers) if (!watchersGoneAt.has(w.pid) && !stillThere(w)) watchersGoneAt.set(w.pid, at)
      for (const o of others) if (!othersGoneAt.has(o.pid) && !stillThere(o)) othersGoneAt.set(o.pid, at)
      seeDecoy()
      if (dshGoneAt === null && !stillThere(dsh)) dshGoneAt = at
      return goneAt.size === family.length && watchersGoneAt.size === watchers.length && othersGoneAt.size === others.length && dshGoneAt !== null
    }, { timeoutMs: goneWaitMs, intervalMs: 10, what: '这个实例的 DSH、CLI 与后代消失' }).catch(() => null)
    // 诱饵不进上面的等：没人收它时（看守进程不理管道到头）再等它 1 s 就照实记
    if (decoy !== null) await until(() => { seeDecoy(); return decoyGoneAt !== null }, { timeoutMs: HUP_LIMIT_MS, intervalMs: 10, what: '诱饵消失' }).catch(() => null)
    const left = family.filter((x) => stillThere(x))
    // 信号时刻：伪终端那一层写 ^C／关主端的时刻；rejection 是探针造它之前写下的时刻
    const rejecting = kind === 'reject' ? await waitChildState(h, label, 'rejecting', 10_000).catch(() => null) : null
    const signalAt = kind === 'reject' ? (rejecting?.at ?? null) : sentAt[0]
    const rel = (/** @type {number | undefined | null} */ at) => (at === undefined || at === null || signalAt === null ? null : at - signalAt)
    // DSH 的退出：伪终端那一层 waitpid 到的；普通另起的从 startProcess 的句柄取
    let exit = /** @type {any} */ (null)
    if (tty !== null) exit = await tty.exit(goneWaitMs)
    else { const e = await Promise.race([/** @type {any} */ (plain).waitExit(), h.sleep(goneWaitMs).then(() => null)]); exit = e === null ? null : { ...e, at: dshGoneAt } }
    await h.sleep(AFTER_GONE_WATCH_MS)
    const signalRel = signalAt === null ? null : signalAt - t0
    const asks = (tags.get(tag)?.asks ?? []).filter((x) => signalRel !== null && x >= signalRel)
    const othersRecords = p.up.records.slice(recordsBefore).filter((/** @type {any} */ r) => signalRel !== null && r.t >= signalRel && !(r.path?.startsWith('/v1/messages') && userTexts(p.body(r)).includes(tag)))
      .map((/** @type {any} */ r) => ({ dt: r.t - /** @type {number} */ (signalRel), method: r.method, path: r.path === null || r.path === undefined ? null : String(r.path).split('?')[0], outcome: r.outcome }))
    const slowStart = existsSync(join(h.layout.procs, `${label}-slow-start`)) ? Number(readFileSync(join(h.layout.procs, `${label}-slow-start`), 'utf8')) : null
    // 关终端（还开着的）、等伪终端那一层退出；收掉还在的
    if (tty !== null) {
      if (kind !== 'hup') await tty.hup().catch(() => null)
      if (await tty.done(TTY_DONE_WAIT_MS) === null) tty.kill()
      await Promise.race([tty.closed, h.sleep(TTY_DONE_WAIT_MS)])
    }
    const stillLeft = [...family, ...others, ...watchers, ...(decoy === null ? [] : [decoy])].filter((x) => stillThere(x))
    reap(stillLeft)
    // 看守进程的管道（DSH 里的旁观落的盘）：信号之后的行；体面收尾发出的时刻
    const pipeFile = join(h.layout.procs, `${label}-watcher-pipe.jsonl`)
    const pipe = existsSync(pipeFile) ? readFileSync(pipeFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
    const graceful = pipe.find((x) => x.op === 'graceful') ?? null
    const gracefulMs = graceful === null ? null : rel(graceful.t)
    // 过继给伪终端那一层、由它收尸的进程（DSH 先死了的那些）：退出码或信号
    const reaped = tty === null ? null : new Map(tty.events.filter((e) => e.ev === 'reaped').map((e) => [e.pid, { code: e.code, signal: e.signal }]))
    const exitOf = (/** @type {number} */ pid) => (reaped === null ? null : reaped.get(pid) ?? 'reaped-by-dsh-or-later')
    // DSH 的进程停的时候做了什么（DSH 里的旁观当场落的盘）：收到的 SIGINT、'exit' 事件、给子进程的 kill
    const procFile = join(h.layout.procs, `${label}-process.jsonl`)
    const proc = existsSync(procFile) ? readFileSync(procFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
    const sigints = proc.filter((x) => x.ev === 'sigint').map((x) => rel(x.t))
    const exitEvent = proc.find((x) => x.ev === 'exit') ?? null
    const exitEventMs = exitEvent === null ? null : rel(exitEvent.t)
    // 每个 CLI 是怎么没的：
    //   watcher    死于 SIGKILL（伪终端那一层收尸读到的），DSH 没给它发过 SIGKILL：看守进程动的手
    //   dsh-kill   DSH 给它发过 SIGKILL（产品收尾卡死时的强杀）
    //   exit-hook  DSH 在 'exit' 事件之后给它发了 kill：SDK 挂在 process 'exit' 上的 killAll（强退的 process.exit 也触发它）
    //   closed     'exit' 之前 DSH 给它发过 kill，或 'exit' 之前就没了：插件收尾里会话表关掉的（SDK 的 close）
    //   none       都不是：DSH 退了之后它自己退的，没人收它
    const cliHow = roots.map((pid) => {
      const e = exitOf(pid)
      const kills = proc.filter((x) => x.ev === 'kill' && x.pid === pid)
      if (e !== null && typeof e === 'object' && e.signal === 'SIGKILL') return kills.some((x) => x.signal === 'SIGKILL') ? 'dsh-kill' : 'watcher'
      if (exitEvent !== null && kills.some((x) => x.t >= exitEvent.t)) return 'exit-hook'
      // 插件收尾里 SDK 的 close 给它发过 kill（SDK 的 exit 钩子就跳过它），或 'exit' 之前就没了
      if (kills.length > 0) return 'closed'
      const at = goneAt.get(pid)
      if (at !== undefined && (exitEvent === null || at <= exitEvent.t)) return 'closed'
      return 'none'
    })
    const cliKillsMs = roots.map((pid) => proc.filter((x) => x.ev === 'kill' && x.pid === pid).map((x) => ({ ms: rel(x.t), signal: x.signal })))
    // 这一次是哪条路：体面收尾发出了（graceful）；没发出时照 CLI 是怎么没的：eof（看守进程因管道到头收的）、exit-hook、closed
    const path = tty === null ? null : graceful !== null ? 'graceful' : cliHow.includes('watcher') ? 'eof' : cliHow.includes('exit-hook') ? 'exit-hook' : 'closed'
    const goneMs = family.length === 0 || left.length > 0 ? null : Math.max(...family.map((x) => /** @type {number} */ (rel(goneAt.get(x.pid)))))
    const row = {
      n, kind, mode, k, dshVersion: ready.dshVersion,
      exit: exit === null ? null : { code: exit.code ?? null, signal: exit.signal ?? null }, exitMs: exit === null ? null : rel(exit.at),
      ...(kind === 'twice' ? { secondMs: sentAt.length > 1 ? sentAt[1] - sentAt[0] : null, slowStartMs: rel(slowStart), slowCleanupMs } : {}),
      ...(kind === 'twice0' ? { secondMs: sentAt.length > 1 ? sentAt[1] - sentAt[0] : null, sameMs: sentAt.length > 1 && sentAt[1] - sentAt[0] <= SAME_MS,
        // 诱饵：离信号多久消失（台子收它之前看到的；没消失是 null）、死于什么
        decoy: decoy === null ? null : { goneMs: rel(decoyGoneAt), exit: exitOf(decoy.pid) } } : {}),
      // C2b：是哪条路收掉的 CLI；体面收尾离信号多久发出（没发出是 null）；各 CLI 与看守进程的退出状态（伪终端那一层收尸时读到的）
      path, gracefulMs, pipeOps: pipe.map((x) => x.op), sigintsMs: sigints,
      exitEventMs, cliExits: roots.map((pid) => exitOf(pid)), cliHow, cliKillsMs, watcherExits: watchers.map((w) => exitOf(w.pid)),
      clis: roots.length, family: family.length, descendants: family.filter((x) => !x.root).length,
      goneMs, leftAfterWait: left.length, leftAtEnd: stillLeft.length,
      watchers: watchers.length, watcherGoneMs: maxOrNull(watchers.map((w) => rel(watchersGoneAt.get(w.pid)) ?? -1)),
      // C2b：看守进程走了之后还没在死的 CLI 与后代（第一次看到的时刻，离信号多少毫秒）
      cliAliveAfterWatcher: [...aliveAfterWatcher.values()].map((at) => rel(at)),
      // 会话：终端的信号只打到 DSH 那个会话里的前台进程组
      sessions: { nativesOutsideDshSession: family.filter((x) => x.root).every((x) => x.sid !== dsh.sid), nativesInDshGroup: family.filter((x) => x.root && x.pgrp === dsh.pgrp).length,
        watchersOutsideDshSession: watchers.every((w) => w.sid !== dsh.sid) },
      others: others.map((o) => ({ name: o.name, claude: o.claude, inDshGroup: o.pgrp === dsh.pgrp, goneMs: rel(othersGoneAt.get(o.pid)) })),
      asksAfterSignal: asks.length, asksAfterSignalMs: signalRel === null ? [] : asks.map((x) => x - signalRel),
      otherRecordsAfterSignal: othersRecords,
      sessionId: ready.sessions.s,
    }
    results.push(row)
    h.note(`#${n} ${kind}/${mode}：DSH ${row.exit === null ? '没等到退出' : row.exit.signal ?? `退出码 ${row.exit.code}`}（${row.exitMs} ms）；${path === null ? '' : `收到 SIGINT ${sigints.length} 个，路 ${path}（体面收尾 ${gracefulMs} ms），CLI 退出 ${JSON.stringify(row.cliExits)}；`}CLI ${row.clis} 个、后代 ${row.descendants} 个，${goneMs === null ? `${goneWaitMs} ms 内没全部消失（还剩 ${left.length}）` : `${goneMs} ms 全部消失`}；`
      + `看守进程 ${row.watchers} 个${row.watcherGoneMs === null ? '' : `（${row.watcherGoneMs} ms 后退出）`}；之后新开始的请求 ${asks.length} 个；别的子孙 ${others.length} 个`)
    return row
  }

  try {
    for (const kind of parts) for (const mode of moments) for (let k = 1; k <= (counts[kind] ?? 0); k++) await once(kind, mode, k)
  } finally {
    for (const tty of ttys) tty.kill()
  }

  // 停过之后冷启动、恢复会话说一句：once、twice 与 twice0 每种时刻的第一个
  /** @type {any[]} */
  const after = []
  if (resume) {
    for (const kind of ['once', 'twice', 'twice0']) for (const mode of moments) {
      const victim = results.find((r) => r.kind === kind && r.mode === mode) ?? null
      if (victim === null) continue
      const label = `c2r${after.length + 1}`
      const markRecords = p.up.records.length
      const b = await startChild(h, { label, profile: 'c2', offset: 1, plan: [
        { op: 'prepare' }, { op: 'resume', as: 's', sessionId: victim.sessionId }, { op: 'say', as: 's', text: `C2 after restart ${label}: say something.`, wait: 'turn' }, { op: 'state', name: 'after' },
      ] })
      const st = await waitChildState(h, label, 'after', 240_000).catch(() => null)
      await b.stop()
      const mains = p.up.records.slice(markRecords).filter((/** @type {any} */ r) => r.path?.startsWith('/v1/messages') && r.reqClass === 'main' && r.toolCount > 0 && userTexts(p.body(r)).includes(`C2 after restart ${label}`))
      const wire = mains[0] === undefined ? null : p.body(mains[0])
      const wireNrr = (wire?.messages ?? []).filter((/** @type {any} */ m) => m.role === 'assistant' && JSON.stringify(m.content).includes(NRR)).length
      after.push({ of: victim.n, kind, mode, ends: st?.ends.s ?? null, newClis: (st?.spawns ?? []).filter((/** @type {any} */ s) => String(s.projectDir).startsWith('forge-bridge-')).length, mains: mains.length, wireNrr })
    }
  }

  const pick = (/** @type {string} */ kind, /** @type {string} */ mode) => results.filter((r) => r.kind === kind && r.mode === mode)
  const maxGone = (/** @type {any[]} */ rs) => (rs.some((r) => r.goneMs === null) ? null : maxOrNull(rs.map((r) => r.goneMs)))
  /** @type {Record<string, any>} */
  const summary = {}
  for (const kind of parts) for (const mode of moments) {
    const rs = pick(kind, mode)
    if (rs.length === 0) continue
    summary[`${kind}/${mode}`] = { stops: rs.length, exits: rs.map((r) => r.exit), exitMs: rs.map((r) => r.exitMs), maxGoneMs: maxGone(rs), goneMs: rs.map((r) => r.goneMs),
      watcherGoneMs: rs.map((r) => r.watcherGoneMs), asksAfterSignal: rs.map((r) => r.asksAfterSignal), totalAsks: rs.reduce((a, r) => a + r.asksAfterSignal, 0),
      descendants: rs.map((r) => r.descendants), others: rs.map((r) => r.others.length),
      paths: rs.map((r) => r.path), sigints: rs.map((r) => r.sigintsMs.length), gracefulMs: rs.map((r) => r.gracefulMs), cliExits: rs.map((r) => r.cliExits),
      cliAliveAfterWatcher: rs.map((r) => r.cliAliveAfterWatcher.length),
      ...(kind === 'twice0' ? { secondMs: rs.map((r) => r.secondMs), sameMs: rs.filter((r) => r.sameMs).length, beatSameMs: rs.filter((r) => r.sameMs && r.gracefulMs === null).length,
        beat: rs.filter((r) => r.gracefulMs === null).length, decoys: rs.map((r) => r.decoy) } : {}) }
  }
  const limitOf = (/** @type {string} */ kind) => (kind === 'hup' ? HUP_LIMIT_MS : GRACEFUL_LIMIT_MS)
  for (const kind of parts) for (const mode of moments) {
    const rs = pick(kind, mode)
    if (rs.length === 0) continue
    const sm = summary[`${kind}/${mode}`]
    const limit = limitOf(kind)
    h.check(`${kind}/${mode}：${rs.length} 次，每次 CLI 与后代在 ${limit} ms 内全部消失（最大 ${sm.maxGoneMs} ms）`, rs.every((r) => r.clis >= 1 && r.goneMs !== null && r.goneMs <= limit), sm.goneMs)
    h.check(`${kind}/${mode}：信号之后假上游没有新开始的请求（共 ${sm.totalAsks} 个）`, sm.totalAsks === 0, sm.asksAfterSignal)
    h.check(`${kind}/${mode}：每次有且只有一个看守进程，在同一个上限内退出`, rs.every((r) => r.watchers === 1 && r.watcherGoneMs !== null && r.watcherGoneMs >= 0 && r.watcherGoneMs <= limit), sm.watcherGoneMs)
    if (kind === 'once') h.check(`once/${mode}：按一下 Ctrl+C，DSH 退出码 130`, rs.every((r) => r.exit?.code === 130), sm.exits)
    if (kind === 'once' || kind === 'twice' || kind === 'twice0' || kind === 'reject') {
      h.check(`${kind}/${mode}：停之前记下的 CLI 都不在 DSH 的进程组里、在 DSH 的会话之外（CLI 自领进程组）`,
        rs.every((r) => r.clis >= 1 && r.sessions.nativesInDshGroup === 0 && r.sessions.nativesOutsideDshSession), rs.map((r) => r.sessions))
    }
    if (kind === 'twice0') {
      // 相隔多少是机器说了算（忙的时候差过 3 ms）：超过 1 ms 的只是不算同一毫秒，不算产品不成立
      const same = rs.filter((r) => r.sameMs)
      const gaps = rs.map((r) => ({ exit: r.exit, secondMs: r.secondMs, sameMs: r.sameMs, sigintsMs: r.sigintsMs }))
      h.check(`twice0/${mode}：连按两下，DSH 退出码 130`, rs.every((r) => r.exit?.code === 130 && r.secondMs !== null), gaps)
      if (twice0GapMs === 0) h.check(`twice0/${mode}：${rs.length} 次里 ${same.length} 次两下在同一毫秒里（相差不过 ${SAME_MS} ms），至少一次；其中强退赶在体面收尾之前 ${same.filter((r) => r.gracefulMs === null).length} 次`, same.length >= 1, gaps)
      const beat = rs.filter((r) => r.gracefulMs === null)
      h.check(`twice0/${mode}：强退赶在体面收尾之前的 ${beat.length} 次，登记给看守进程的诱饵每次都被它在 ${HUP_LIMIT_MS} ms 内 SIGKILL（看守进程理管道到头）`,
        beat.every((r) => r.decoy !== null && r.decoy.goneMs !== null && r.decoy.goneMs <= HUP_LIMIT_MS && r.decoy.exit?.signal === 'SIGKILL'),
        rs.map((r) => ({ n: r.n, path: r.path, gracefulMs: r.gracefulMs, decoy: r.decoy, watcherGoneMs: r.watcherGoneMs })))
      const byPath = (/** @type {string} */ x) => beat.filter((r) => r.path === x).length
      h.check(`twice0/${mode}：强退赶在体面收尾之前的 ${beat.length} 次（共 ${rs.length} 次${beat.length === 0 ? '，没赶上' : `：看守进程收的 ${byPath('eof')} 次、SDK 的 exit 钩子收的 ${byPath('exit-hook')} 次、插件已关掉的 ${byPath('closed')} 次`}），`
        + `每个 CLI 都有人收（看守进程、SDK 的 exit 钩子或插件的收尾，没有自己退的），CLI 与后代 ${HUP_LIMIT_MS} ms 内消失，看守进程在 DSH 的 'exit' 之后才退`,
        beat.every((r) => r.cliHow.every((/** @type {string} */ x) => x !== 'none') && r.goneMs !== null && r.goneMs <= HUP_LIMIT_MS
          && r.watcherGoneMs !== null && r.exitEventMs !== null && r.watcherGoneMs >= r.exitEventMs),
        rs.map((r) => ({ n: r.n, path: r.path, sigintsMs: r.sigintsMs, gracefulMs: r.gracefulMs, exitEventMs: r.exitEventMs, exitMs: r.exitMs, watcherGoneMs: r.watcherGoneMs, goneMs: r.goneMs,
          cliExits: r.cliExits, cliHow: r.cliHow, cliKillsMs: r.cliKillsMs })))
      h.check(`twice0/${mode}：每次看守进程离开时 CLI 与后代都已在死（不在了、僵尸、正在退出或 SIGKILL 已挂上；看守进程不丢下活着的 CLI）`,
        rs.every((r) => r.cliAliveAfterWatcher.length === 0),
        rs.map((r) => ({ n: r.n, path: r.path, cliAliveAfterWatcher: r.cliAliveAfterWatcher, watcherGoneMs: r.watcherGoneMs, goneMs: r.goneMs, cliExits: r.cliExits })))
    }
    if (kind === 'twice') {
      h.check(`twice/${mode}：第二下落在收尾里，DSH 被强退（慢收尾开始了；DSH 在第二下之后、慢收尾结束之前退出；退出码 130）`,
        rs.every((r) => r.exit?.code === 130 && r.slowStartMs !== null && r.secondMs !== null && r.slowStartMs <= r.secondMs && r.exitMs !== null && r.exitMs >= r.secondMs && r.exitMs < r.slowStartMs + slowCleanupMs),
        rs.map((r) => ({ exit: r.exit, exitMs: r.exitMs, secondMs: r.secondMs, slowStartMs: r.slowStartMs })))
    }
    if (kind === 'hup') {
      h.check(`hup/${mode}：关终端，DSH 不收尾直接死（SIGHUP）`, rs.every((r) => r.exit?.signal === 'SIGHUP'), sm.exits)
      // 看守进程发完 SIGKILL 就退，CLI 的地址空间拆完（变僵尸）可能比它晚几毫秒：比的是它活过了 DSH，不是活过了 CLI
      // （第一次在 0.2.3 上跑时照「看守进程比 CLI 晚退」核，hup/idle 有一次 CLI 晚 10 ms 消失，不成立；证据 c2-dsh023-20261217-224043 留着）
      h.check(`hup/${mode}：原生与看守进程都不在终端的会话里（终端挂断打不到它们），看守进程活过了 DSH（没有跟着终端一起死）`,
        rs.every((r) => r.sessions.nativesOutsideDshSession && r.sessions.watchersOutsideDshSession && r.watcherGoneMs !== null && r.exitMs !== null && r.watcherGoneMs >= r.exitMs),
        rs.map((r) => ({ sessions: r.sessions, exitMs: r.exitMs, goneMs: r.goneMs, watcherGoneMs: r.watcherGoneMs })))
    }
    if (kind === 'reject') h.check(`reject/${mode}：未捕获的 rejection，DSH 退出码 1`, rs.every((r) => r.exit?.code === 1), sm.exits)
  }
  for (const a of after) {
    h.check(`${a.kind}/${a.mode} 之后冷启动、恢复会话说一句：这一轮答完，起了一个新 CLI，线上有这一句的主请求（NRR ${a.wireNrr} 条，照实记）`,
      a.ends?.kind === 'completed' && a.newClis === 1 && a.mains === 1, a)
  }
  h.check('伪终端上与另起的 DSH 都是同一个版本', versions.length === 1, versions)
  // 台子收尾：最后一个 DSH（冷启动那几个是体面停的）的看守进程还在宽限里；照 C1 行的窗口等它们退（有上限），记下等了多久
  const settleAt = p.now()
  const settled = await until(() => claudeProcesses().length === 0 && allWatchers().length === 0, { timeoutMs: SETTLE_WINDOW_MS, intervalMs: 20, what: '收尾时的 CLI 与看守进程退出' })
    .then(() => p.now() - settleAt, () => null)
  const leftovers = { clis: claudeProcesses().length, watchers: allWatchers().length, settledMs: settled, windowMs: SETTLE_WINDOW_MS }
  h.check(`台子收尾：${SETTLE_WINDOW_MS / 1000} s 内沙箱里没有留下本行的 CLI 与看守进程`, settled !== null && leftovers.clis === 0 && leftovers.watchers === 0, leftovers)
  reap(allWatchers())
  h.evidence('stops', results)
  h.evidence('summary', { versions, summary, after, stallLog: stallLog.length, config: { parts, moments, counts, slowCleanupMs, secondAfterMs, twice0GapMs, goneWaitMs } })
  return { versions, summary, after }
}
