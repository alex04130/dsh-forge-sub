// @ts-check
// 孤儿防护的 DSH 这一半（claude-bridge 方案第 10 节，C1）：DSH 没来得及收尾就死了（SIGKILL、崩溃）时，它起的 Claude Code 连同后代要立刻被收掉。
// 桥在本进程第一次起 CLI 之前起一个看守进程（bridge/orphan-watcher.js，用 process.execPath 跑，不带任何依赖），它的标准输入是这里攥着的一根管道，
// 别的输入输出都不要；路由没开、没起过 CLI 时不起它（插件加载时什么都不起）。一个防护（一个插件实例）同一时刻最多一个看守进程。
//   - 每个经 spawnClaudeCodeProcess 起来的 CLI 登记给它（一行一条 JSON，见看守脚本的文件头）；CLI 退出时注销。
//   - POSIX 上 CLI 自己领一个进程组（detached，交给驱动的 spawnOptions），看守进程对整组发信号；Windows 上不用 detached，看守进程用 taskkill /T。
//   - 看守进程自己也领一个进程组（POSIX：有人对 DSH 的整组发 SIGKILL 时它不跟着死）；它和那根管道都 unref，DSH 的退出一毫秒也不为它等。
//   - 它的环境只给 core/child-env.js 中立白名单上的名字；Electron 里跑时加 ELECTRON_RUN_AS_NODE=1【这台机器上证不了】。命令行只有脚本路径。
//   - 看守进程在 DSH 还活着时自己死了（被人杀、被系统回收）：'exit' 事件或管道写出错时发现，此刻表写 unavailable 与原因；下一次起 CLI 之前重起一个，
//     并把还活着的 CLI 重新登记进去。
//   - 起不来（spawn 抛错、没有 pid）：路由照常工作（和以前一样没有这道防护），记一行日志，此刻表写 unavailable 与原因，不装作有；下一次起 CLI 前再试。
//   - 体面收尾（插件的 ctx.effect 收尾：SIGTERM、插件重载）：shutdown 告诉看守进程「宽限 N 毫秒」（缺省 2000），它等登记的 CLI 自己退，到点还在的才杀，
//     然后退出；这之后本防护不再起看守进程、不再登记，也不再收新的 CLI（accepting() 为否，C3）：那时起的 CLI 自领进程组又没人登记，DSH 再被强杀就没人收它，
//     所以驱动问过它就一个都不起，那一次照「起不来」失败。现有的关原生的逻辑一行不改。
// 状态（此刻表的 orphanGuard）：idle（还没起：路由开着、还没起过 CLI，或体面收尾之后）、active（看守进程在、管道通着）、unavailable（起不来或死了，带原因）。
import { spawn as nodeSpawn } from 'node:child_process'
import { win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { childEnv } from '../core/child-env.js'

/** 体面收尾时给看守进程的宽限（毫秒；E0、E4 量到 close() 是 0.04–0.6 s）。看守进程那边另有上限。 */
export const DEFAULT_GRACE_MS = 2_000
/** 看守脚本的位置。 */
export const WATCHER_FILE = fileURLToPath(new URL('./orphan-watcher.js', import.meta.url))

/**
 * @typedef {'idle' | 'active' | 'unavailable'} OrphanGuardState
 * @typedef {{ state: OrphanGuardState, reason?: string }} OrphanGuardStatus
 * @typedef {{ write: (chunk: string) => unknown, on: (event: 'error', fn: (error: unknown) => void) => unknown, unref?: () => unknown }} WatcherInput
 * @typedef {{
 *   pid?: number | undefined, stdin: WatcherInput | null,
 *   once: (event: 'exit' | 'error', fn: (...args: any[]) => void) => unknown, unref: () => unknown,
 * }} WatcherProcess
 * @typedef {(command: string, args: string[], options: { env: Record<string, string>, stdio: ['pipe', 'ignore', 'ignore'], detached: boolean, windowsHide: true }) => WatcherProcess} WatcherSpawn
 * @typedef {{ pid?: number | undefined, once: (event: 'exit', fn: () => void) => unknown }} GuardedChild
 * @typedef {{
 *   spawn?: WatcherSpawn,
 *   execPath?: string,
 *   watcherFile?: string,
 *   parentEnv?: Record<string, string | undefined>,
 *   platform?: string,
 *   electron?: boolean,
 *   logger?: { warn: (message: string) => void } | undefined,
 * }} OrphanGuardOptions
 *   spawn：起看守进程的函数（缺省 node 的 spawn；测试换成假的看参数）；parentEnv：白名单从它取（缺省 process.env）；electron：是不是在 Electron 里
 *   （缺省看 process.versions.electron）。
 */

/**
 * 一份孤儿防护（插件入口每个桥一份，交给 ClaudeDriver）。
 * @param {OrphanGuardOptions} [options]
 */
export function createOrphanGuard(options = {}) {
  const spawn = options.spawn ?? /** @type {WatcherSpawn} */ (/** @type {unknown} */ (nodeSpawn))
  const execPath = options.execPath ?? process.execPath
  const watcherFile = options.watcherFile ?? WATCHER_FILE
  const parentEnv = options.parentEnv ?? process.env
  const platform = options.platform ?? process.platform
  const electron = options.electron ?? typeof process.versions.electron === 'string'
  const windows = platform === 'win32'
  /** 还活着、登记过的 CLI：pid（看守进程重起时重新登记它们）。 @type {Set<number>} */
  const clis = new Set()
  /** 此刻的看守进程（只认这一个的事件）。 @type {{ child: WatcherProcess, input: WatcherInput } | null} */
  let watcher = null
  /** @type {OrphanGuardState} */
  let state = 'idle'
  /** @type {string | null} */
  let reason = null
  let closed = false

  /** 进 unavailable，记一行日志（同一个原因只记一次）。 @param {string} why */
  const unavailable = (why) => {
    if (state !== 'unavailable' || reason !== why) options.logger?.warn('forge-claude 孤儿防护不可用：' + why)
    state = 'unavailable'
    reason = why
  }
  /** 当前的看守进程没了（死了、管道断了）：不再往里写，下一次起 CLI 前重起。 @param {WatcherProcess} child @param {string} why */
  const lost = (child, why) => {
    if (watcher === null || watcher.child !== child) return
    watcher = null
    if (closed) { state = 'idle'; reason = null; return }
    unavailable(why)
  }
  /** 写一行；写不进去算看守进程没了。 @param {Record<string, unknown>} message */
  const send = (message) => {
    const current = watcher
    if (current === null) return
    try {
      current.input.write(JSON.stringify(message) + '\n')
    } catch (error) {
      lost(current.child, '写不进看守进程的管道：' + messageOf(error))
    }
  }

  /** 起一个看守进程，把还活着的 CLI 都登记进去。 */
  const start = () => {
    /** @type {WatcherProcess} */
    let child
    try {
      child = spawn(execPath, [watcherFile], {
        env: childEnv(parentEnv, electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        stdio: ['pipe', 'ignore', 'ignore'],
        detached: !windows,
        windowsHide: true,
      })
    } catch (error) {
      unavailable('起不来看守进程：' + messageOf(error))
      return
    }
    // 起不来的 spawn 不抛、没有 pid，随后发 'error'：接住它，不让它变成未处理的错误
    child.once('error', (error) => lost(child, '看守进程出错：' + messageOf(error)))
    const input = child.stdin
    if (child.pid === undefined || input === null) {
      unavailable('起不来看守进程（没有进程号或管道）')
      return
    }
    input.on('error', (error) => lost(child, '看守进程的管道断了：' + messageOf(error)))
    child.once('exit', (code, signal) => lost(child, '看守进程退出了（' + (signal ?? 'code ' + String(code)) + '）：下一次起 CLI 之前重起'))
    // DSH 的退出一毫秒也不为它等
    child.unref()
    input.unref?.()
    watcher = { child, input }
    state = 'active'
    reason = null
    if (windows) send({ op: 'config', taskkill: win32.join(parentEnv.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe') })
    for (const pid of clis) send({ op: 'register', pid })
  }

  return {
    /** 起 CLI 的选项里要加的（POSIX 上 CLI 自己领一个进程组）。 */
    detached: !windows,
    /** 还收不收新的 CLI（C3）：体面收尾之后不收。看守进程起不来（unavailable）时仍然收：路由照常，只是没有这道防护。 */
    accepting() {
      return !closed
    },
    /** 起 CLI 之前：还没有看守进程（第一次、死了、起不来过）就起一个。体面收尾之后不起。 */
    beforeSpawn() {
      if (closed || watcher !== null) return
      start()
    },
    /**
     * 登记一个刚起的 CLI；它退出时注销。没有 pid 的（起不来）不登记。
     * @param {GuardedChild} child
     */
    track(child) {
      const pid = child.pid
      if (closed || pid === undefined) return
      clis.add(pid)
      send({ op: 'register', pid })
      child.once('exit', () => {
        clis.delete(pid)
        if (!closed) send({ op: 'unregister', pid })
      })
    },
    /**
     * 体面收尾（插件的 ctx.effect 收尾）：告诉看守进程宽限 graceMs，之后本防护不再起看守进程、不再登记、不再收新的 CLI。
     * @param {number} [graceMs]
     */
    shutdown(graceMs = DEFAULT_GRACE_MS) {
      if (closed) return
      send({ op: 'graceful', ms: graceMs })
      closed = true
      if (watcher === null) { state = 'idle'; reason = null }
    },
    /** 此刻的状态（此刻表的 orphanGuard）。 @returns {OrphanGuardStatus} */
    status() {
      return reason === null ? { state } : { state, reason }
    },
  }
}

/** @typedef {ReturnType<typeof createOrphanGuard>} OrphanGuard */

/** @param {unknown} error */
const messageOf = (error) => String(/** @type {{ message?: unknown }} */ (error)?.message ?? error)
