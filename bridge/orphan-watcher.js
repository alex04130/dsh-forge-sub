// @ts-check
// 看守进程（claude-bridge 方案第 10 节，C1）：DSH 没来得及收尾就死了（SIGKILL、崩溃）时，把它起的 Claude Code 连同后代立刻收掉。
// 由 bridge/orphan-guard.js 用 process.execPath 跑这个文件起（只用 node 自带的模块，不带任何依赖）。标准输入是 DSH 攥着的一根管道，别的输入输出都没有。
// 管道上一行一条 JSON（行的格式，C1 定）：
//   {"op":"register","pid":<CLI 的 pid>}      登记一个 CLI（Linux 上这时读一次它的启动时刻）
//   {"op":"unregister","pid":<pid>}            注销（CLI 自己退出了）
//   {"op":"graceful","ms":<宽限毫秒>}           体面收尾：等登记的 CLI 自己退，宽限到点还在的才杀，然后退出（宽限有上限 MAX_GRACE_MS）
//   {"op":"config","taskkill":"<路径>"}         只在 Windows 上：taskkill 的位置（DSH 那边按 SystemRoot 算好交来）
// 认不出的行不理。管道到头（DSH 不管怎么死，内核都会关这根管道）而之前没收到 graceful：立刻把登记在册、还活着的 CLI 连同后代全部 SIGKILL，然后退出。
// 连同后代：POSIX 上 CLI 自己领一个进程组（DSH 起它时 detached），对整组发 SIGKILL；Windows 上用 taskkill /PID <pid> /T /F（按进程树收，
//   Windows 没有进程组可用）。
// 防误杀：Linux 上登记时读一次 /proc/<pid>/stat 的启动时刻，动手前再读一次，对不上（或读不到：已经没了）就不杀。别的系统没有这一道（没有 /proc）。
// 这个文件既是脚本（直接跑时 main()），也给测试 import（startWatcher 的读、杀、计时都能换成假的）。
import { readFileSync, realpathSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

/** 体面收尾的宽限上限（毫秒）：DSH 那边给多大都按这个算，不无限等。 */
export const MAX_GRACE_MS = 10_000
/** 宽限里多久看一次登记的 CLI 退了没有（有上限：到点就停）。 */
export const GRACE_POLL_MS = 50
/** Windows 上等 taskkill 收完的上限（毫秒）。 */
export const TASKKILL_WAIT_MS = 5_000

/**
 * Linux 上一个进程的启动时刻（/proc/<pid>/stat 的第 22 项）；没了、是僵尸、读不到给 null。
 * @param {number} pid @returns {string | null}
 */
export function linuxStartTime(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = text.slice(text.lastIndexOf(')') + 2).split(' ')
    if (fields[0] === 'Z') return null
    return fields[19] ?? null
  } catch {
    return null
  }
}

/** 给 taskkill 的参数（按进程树、强制）。 @param {number} pid */
export const taskkillArgs = (pid) => ['/PID', String(pid), '/T', '/F']

/**
 * 解析一行；认不出的给 null。
 * @param {string} line
 * @returns {{ op: 'register' | 'unregister', pid: number } | { op: 'graceful', ms: number } | { op: 'config', taskkill: string } | null}
 */
export function parseLine(line) {
  /** @type {any} */
  let msg
  try { msg = JSON.parse(line) } catch { return null }
  if (msg === null || typeof msg !== 'object') return null
  if ((msg.op === 'register' || msg.op === 'unregister') && Number.isInteger(msg.pid) && msg.pid > 0) return { op: msg.op, pid: msg.pid }
  if (msg.op === 'graceful' && typeof msg.ms === 'number' && Number.isFinite(msg.ms)) return { op: 'graceful', ms: Math.min(Math.max(0, Math.floor(msg.ms)), MAX_GRACE_MS) }
  if (msg.op === 'config' && typeof msg.taskkill === 'string' && msg.taskkill !== '') return { op: 'config', taskkill: msg.taskkill }
  return null
}

/**
 * @typedef {{
 *   platform: string,
 *   readStart: (pid: number) => string | null,
 *   signal: (pid: number, signal: NodeJS.Signals | 0) => void,
 *   runTaskkill: (command: string, args: string[]) => Promise<void>,
 *   setTimer: (fn: () => void, ms: number) => unknown,
 *   clearTimer: (timer: unknown) => void,
 *   exit: () => void,
 * }} WatcherIo
 *   platform：process.platform；readStart：Linux 的启动时刻（别的系统不用）；signal：process.kill；runTaskkill：Windows 上起 taskkill 并等它结束；
 *   exit：收完之后退出。
 */

/**
 * 看守的逻辑（不碰标准输入）：回 { line, end }，调用方把读到的每一行、管道到头交进来。
 * @param {WatcherIo} io
 */
export function startWatcher(io) {
  const linux = io.platform === 'linux'
  const windows = io.platform === 'win32'
  /** 登记着的 CLI：pid → 登记时读到的启动时刻（Linux 以外是 null）。 @type {Map<number, string | null>} */
  const registered = new Map()
  let taskkill = 'taskkill'
  /** 收到过体面收尾（之后的行一概不理，管道到头也照宽限走完）。 */
  let graceful = false
  let done = false
  /** @type {unknown} */
  let pollTimer = null

  /** 还在：Linux 上启动时刻对得上；别处 kill(pid, 0) 不抛。 @param {number} pid @param {string | null} start */
  const alive = (pid, start) => {
    if (linux) return start !== null && io.readStart(pid) === start
    try { io.signal(pid, 0); return true } catch { return false }
  }

  /** 把还活着的都杀掉（连同后代）。 */
  const killAll = async () => {
    /** @type {Promise<void>[]} */
    const waits = []
    for (const [pid, start] of registered) {
      if (!alive(pid, start)) continue
      if (windows) { waits.push(io.runTaskkill(taskkill, taskkillArgs(pid)).catch(() => {})); continue }
      try {
        io.signal(-pid, 'SIGKILL')
      } catch {
        // 不是组长（没有自己的进程组）：只杀它自己
        try { io.signal(pid, 'SIGKILL') } catch { /* 已经没了 */ }
      }
    }
    registered.clear()
    await Promise.all(waits)
  }

  const finish = async () => {
    if (done) return
    done = true
    if (pollTimer !== null) io.clearTimer(pollTimer)
    await killAll()
    io.exit()
  }

  /** 宽限里：登记的都自己退了就提前退出；到点由 finish 收掉剩下的。 @param {number} left */
  const poll = (left) => {
    if (done) return
    for (const [pid, start] of registered) if (!alive(pid, start)) registered.delete(pid)
    if (registered.size === 0) { void finish(); return }
    if (left <= 0) { void finish(); return }
    pollTimer = io.setTimer(() => poll(left - GRACE_POLL_MS), Math.min(GRACE_POLL_MS, left))
  }

  return {
    /** @param {string} text */
    line(text) {
      if (done || graceful) return
      const msg = parseLine(text)
      if (msg === null) return
      if (msg.op === 'register') {
        const start = linux ? io.readStart(msg.pid) : null
        // Linux 上登记时就读不到：已经没了，不记（以后同一个 pid 换了人也不会被杀）
        if (linux && start === null) return
        registered.set(msg.pid, start)
      } else if (msg.op === 'unregister') {
        registered.delete(msg.pid)
      } else if (msg.op === 'config') {
        taskkill = msg.taskkill
      } else if (msg.op === 'graceful') {
        graceful = true
        poll(msg.ms)
      }
    },
    /** 管道到头：收到过 graceful 就照宽限走完；没有就立刻收掉。 */
    end() {
      if (done || graceful) return
      void finish()
    },
    /** 测试看：此刻登记着的 pid。 */
    registered: () => Array.from(registered.keys()),
  }
}

/** 直接跑时：读标准输入的行，交给 startWatcher。 */
function main() {
  const watcher = startWatcher({
    platform: process.platform,
    readStart: linuxStartTime,
    signal: (pid, sig) => { process.kill(pid, sig) },
    runTaskkill: (command, args) => new Promise((resolve) => {
      const child = spawn(command, args, { env: {}, stdio: 'ignore', windowsHide: true })
      const timer = setTimeout(resolve, TASKKILL_WAIT_MS)
      const done = () => { clearTimeout(timer); resolve() }
      child.once('exit', done)
      child.once('error', done)
    }),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (timer) => clearTimeout(/** @type {NodeJS.Timeout} */ (timer)),
    exit: () => process.exit(0),
  })
  let buffer = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    for (let at = buffer.indexOf('\n'); at !== -1; at = buffer.indexOf('\n')) {
      watcher.line(buffer.slice(0, at))
      buffer = buffer.slice(at + 1)
    }
  })
  process.stdin.on('end', () => watcher.end())
  process.stdin.on('error', () => watcher.end())
}

/** 这个文件是不是直接跑的那个（经符号链接起的也认：两边都取真实路径）。 */
function isEntry() {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntry()) main()
