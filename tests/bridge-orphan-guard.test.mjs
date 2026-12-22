// @ts-check
// 孤儿防护（claude-bridge 方案第 10 节，C1）：bridge/orphan-guard.js（DSH 这一半）与 bridge/orphan-watcher.js（看守进程）。
// 真进程的几条：看守脚本当真子进程跑（经真的 createOrphanGuard 起），「DSH」是 tests/fakes/orphan-host.mjs，被看守的是它起的假进程（各带一个孙进程，
//   照 CLI 的样子自领进程组），不起任何厂商的东西、不连网。父进程被 SIGKILL → 登记的整组消失、没登记的不动；体面收尾的宽限内自己退的不杀、到点还在的杀；
//   看守进程被杀后重起并重新登记；起不来时假进程照常起、状态写 unavailable；起了看守进程的「DSH」照样自己退（没有多出不退的句柄）。
// 假件的几条：startWatcher 的读、杀、计时换成假的（启动时刻对不上的不杀、注销过的不动、Windows 只看给 taskkill 的参数形状——没在真 Windows 上证过）；
//   createOrphanGuard 的 spawn 换成假的（环境只有中立白名单、懒起、重起、起不来、体面收尾）；驱动带着防护时 CLI 自领进程组、起来就登记。
// 每条测试收尾时杀掉自己起的、还在的进程（按 pid，连进程组），不留进程、不写文件。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { PASS_THROUGH, passesThrough } from '../core/child-env.js'
import { createOrphanGuard, DEFAULT_GRACE_MS, WATCHER_FILE } from '../bridge/orphan-guard.js'
import { MAX_GRACE_MS, parseLine, startWatcher, taskkillArgs } from '../bridge/orphan-watcher.js'
import { ClaudeSession } from '../bridge/drivers/claude.js'
import { toolNameTable } from '../bridge/tools.js'

const HOST = fileURLToPath(new URL('./fakes/orphan-host.mjs', import.meta.url))
const linux = process.platform === 'linux'

// ── 真进程 ──

/** /proc 里一个进程的父进程与状态；没了给 null。 @param {number} pid */
function procStat(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const f = text.slice(text.lastIndexOf(')') + 2).split(' ')
    return { state: f[0], ppid: Number(f[1]), pgrp: Number(f[2]) }
  } catch { return null }
}
/** 还在（僵尸算不在）。 @param {number} pid */
const alive = (pid) => { const s = procStat(pid); return s !== null && s.state !== 'Z' }
/** 父进程是 host 的看守进程。 @param {number} host */
function watchersOf(host) {
  const out = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    const s = procStat(Number(name))
    if (s === null || s.ppid !== host || s.state === 'Z') continue
    try { if (readFileSync(`/proc/${name}/cmdline`, 'utf8').includes('orphan-watcher.js')) out.push(Number(name)) } catch { /* 刚退 */ }
  }
  return out
}
/** 等到条件成立（每 10 ms 看一次，有上限），回用了多久；到了上限回 null。 @param {() => boolean} fn @param {number} limitMs */
async function within(fn, limitMs) {
  const t0 = Date.now()
  for (;;) {
    if (fn()) return Date.now() - t0
    if (Date.now() - t0 > limitMs) return null
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/**
 * 起一个「DSH」（tests/fakes/orphan-host.mjs），读它的第一行；收尾时杀掉它与记下的全部进程。
 * @param {import('node:test').TestContext} t @param {Record<string, unknown>} cfg
 */
async function host(t, cfg) {
  const child = spawn(process.execPath, [HOST], { env: { ORPHAN_HOST: JSON.stringify(cfg) }, stdio: ['pipe', 'pipe', 'inherit'] })
  /** 收尾要杀的：pid（连进程组）。 @type {Set<number>} */
  const pids = new Set()
  t.after(() => {
    for (const pid of [...pids, child.pid ?? 0]) {
      if (pid <= 0 || !alive(pid)) continue
      try { process.kill(-pid, 'SIGKILL') } catch { /* 不是组长 */ }
      try { process.kill(pid, 'SIGKILL') } catch { /* 已退 */ }
    }
  })
  /** @type {any[]} */
  const lines = []
  /** @type {Array<() => void>} */
  const waiting = []
  let buffer = ''
  child.stdout.on('data', (chunk) => {
    buffer += String(chunk)
    for (let at = buffer.indexOf('\n'); at !== -1; at = buffer.indexOf('\n')) {
      lines.push(JSON.parse(buffer.slice(0, at)))
      buffer = buffer.slice(at + 1)
      for (const w of waiting.splice(0)) w()
    }
  })
  /** 下一行（有上限）。 */
  const next = async () => {
    const seen = lines.length
    await within(() => lines.length > seen || false, 0).then(() => {})
    if (lines.length === seen) await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('「DSH」10 s 内没回话')), 10_000); waiting.push(() => { clearTimeout(timer); resolve(undefined) }) })
    return lines[seen]
  }
  const first = lines.length > 0 ? lines[0] : await next()
  const remember = (/** @type {any} */ x) => { pids.add(x.pid); pids.add(x.grandchild) }
  for (const x of first.targets ?? []) remember(x)
  const watchers = watchersOf(/** @type {number} */ (child.pid))
  for (const w of watchers) pids.add(w)
  return {
    child, first, watchers, remember, pids,
    /** @param {string} line */
    send: async (line) => { child.stdin.write(line + '\n'); return next() },
    kill: () => { child.kill('SIGKILL') },
  }
}

test('真进程：「DSH」被 SIGKILL → 登记的假进程连同孙进程 1 s 内全部消失，没登记的不动；看守进程收完自己退出', { skip: !linux && '只在 Linux 上（读 /proc）' }, async (t) => {
  const h = await host(t, { tracked: 2, untracked: 1 })
  assert.deepEqual(h.first.status, { state: 'active' })
  assert.equal(h.watchers.length, 1, '起了一个看守进程，父进程是「DSH」')
  const tracked = h.first.targets.filter((/** @type {any} */ x) => x.tracked)
  const untracked = h.first.targets.filter((/** @type {any} */ x) => !x.tracked)
  // 假进程照 CLI 的样子自领进程组，孙进程在同一组里
  for (const x of tracked) assert.equal(procStat(x.grandchild)?.pgrp, x.pid)
  h.kill()
  const family = /** @type {number[]} */ (tracked.flatMap((/** @type {any} */ x) => [x.pid, x.grandchild]))
  const goneMs = await within(() => family.every((pid) => !alive(pid)), 3_000)
  assert.ok(goneMs !== null && goneMs <= 1_000, `登记的整组 ${goneMs} ms 才消失（要 1 s 内）`)
  assert.ok(await within(() => h.watchers.every((pid) => !alive(pid)), 3_000) !== null, '看守进程收完要自己退出')
  // 没登记的：还活着（等一会儿再看）
  await new Promise((resolve) => setTimeout(resolve, 300))
  for (const x of untracked) assert.ok(alive(x.pid) && alive(x.grandchild), '没登记的不该被杀')
})

test('真进程：体面收尾的宽限内自己退的不杀（它留下的孙进程还在），到点还在的整组被杀，然后看守进程退出', { skip: !linux && '只在 Linux 上（读 /proc）' }, async (t) => {
  const h = await host(t, { tracked: 2 })
  const [slow, stuck] = h.first.targets
  const grace = 1_500
  const at = Date.now()
  h.child.stdin.write(`shutdown ${grace} 0\n`)
  // 「DSH」100 ms 后就退了：管道到头，但收到过体面收尾，看守进程照宽限走
  assert.ok(await within(() => !alive(/** @type {number} */ (h.child.pid)), 3_000) !== null)
  await new Promise((resolve) => setTimeout(resolve, 700 - (Date.now() - at)))
  assert.ok(alive(stuck.pid) && alive(stuck.grandchild), '宽限没到就杀了')
  const goneMs = await within(() => !alive(stuck.pid) && !alive(stuck.grandchild), 3_000)
  const elapsed = Date.now() - at
  assert.ok(goneMs !== null, '宽限到点还在的没被杀')
  assert.ok(elapsed >= grace - 50 && elapsed <= grace + 1_000, `到点才杀：收尾后 ${elapsed} ms`)
  // 自己退了的那个：进程不在了，但它留下的孙进程还在——看守进程没对它的组动手
  assert.ok(!alive(slow.pid), '慢退的那个应该自己退了')
  assert.ok(alive(slow.grandchild), '宽限内自己退的不该被杀（它的孙进程被一起杀了）')
  assert.ok(await within(() => h.watchers.every((pid) => !alive(pid)), 3_000) !== null, '看守进程收完要退出')
})

test('真进程：看守进程在「DSH」活着时被杀 → 状态 unavailable 写原因；下一次起之前重起一个，还活着的重新登记，再 SIGKILL「DSH」两个都被收掉', { skip: !linux && '只在 Linux 上（读 /proc）' }, async (t) => {
  const h = await host(t, { tracked: 1 })
  const [old] = h.watchers
  process.kill(old, 'SIGKILL')
  assert.ok(await within(() => !alive(old), 3_000) !== null)
  // 父进程发现它没了（exit 事件到达有先后，看几次）
  /** @type {any} */
  let status = null
  for (let i = 0; i < 50 && status?.state !== 'unavailable'; i++) status = (await h.send('status')).status
  assert.equal(status.state, 'unavailable')
  assert.match(status.reason, /看守进程退出了/)
  const spawned = await h.send('spawn')
  h.remember(spawned.spawned)
  assert.deepEqual(spawned.status, { state: 'active' })
  const now = watchersOf(/** @type {number} */ (h.child.pid))
  assert.equal(now.length, 1)
  assert.notEqual(now[0], old, '是新起的看守进程')
  h.pids.add(now[0])
  h.kill()
  const family = [h.first.targets[0].pid, h.first.targets[0].grandchild, spawned.spawned.pid, spawned.spawned.grandchild]
  const goneMs = await within(() => family.every((pid) => !alive(pid)), 3_000)
  assert.ok(goneMs !== null && goneMs <= 1_000, `重新登记的与新起的 ${goneMs} ms 才消失`)
})

test('真进程：看守进程起不来（可执行文件不在）→ 假进程照常起来，状态 unavailable 写原因，记一行日志', { skip: !linux && '只在 Linux 上（读 /proc）' }, async (t) => {
  const h = await host(t, { tracked: 2, execPath: '/nonexistent/forge-orphan-guard-node' })
  assert.equal(h.first.status.state, 'unavailable')
  assert.match(h.first.status.reason, /起不来看守进程|看守进程出错/)
  assert.equal(h.watchers.length, 0)
  for (const x of h.first.targets) assert.ok(alive(x.pid), '假进程照常起来')
  const again = await h.send('status')
  assert.equal(again.logs.length, 1, '同一个原因只记一行：' + JSON.stringify(again.logs))
})

test('真进程：起了看守进程的「DSH」没有多出拦着它退出的句柄（看守进程与管道都 unref），自己退出后看守进程跟着退', { skip: !linux && '只在 Linux 上（读 /proc）' }, async (t) => {
  const h = await host(t, { idle: true })
  assert.deepEqual(h.first.status, { state: 'active' })
  assert.deepEqual(h.first.after, h.first.before, 'getActiveResourcesInfo 里多了东西')
  const exitMs = await within(() => !alive(/** @type {number} */ (h.child.pid)), 5_000)
  assert.ok(exitMs !== null, '「DSH」不自己退出')
  assert.ok(await within(() => h.watchers.every((pid) => !alive(pid)), 3_000) !== null, '看守进程没跟着退')
})

// ── 看守的逻辑（假的读、杀、计时） ──

/**
 * 假 io：启动时刻表、发出去的信号、taskkill 的调用、可拨的计时。
 * @param {string} platform @param {Record<number, string | null>} starts
 */
function fakeIo(platform, starts) {
  /** @type {Array<[number, string | number]>} */
  const signals = []
  /** @type {Array<{ command: string, args: string[] }>} */
  const taskkills = []
  /** @type {Array<{ fn: () => void, at: number }>} */
  let timers = []
  let now = 0
  let exited = 0
  /** 不是组长的 pid（对 -pid 发信号会抛）。 @type {Set<number>} */
  const noGroup = new Set()
  /** @type {import('../bridge/orphan-watcher.js').WatcherIo} */
  const io = {
    platform,
    readStart: (pid) => starts[pid] ?? null,
    signal: (pid, sig) => {
      if (sig === 0) { if ((starts[pid] ?? null) === null) throw new Error('ESRCH'); return }
      if (pid < 0 && noGroup.has(-pid)) throw new Error('ESRCH')
      signals.push([pid, sig])
    },
    runTaskkill: async (command, args) => { taskkills.push({ command, args }) },
    setTimer: (fn, ms) => { const t = { fn, at: now + ms }; timers.push(t); return t },
    clearTimer: (timer) => { timers = timers.filter((t) => t !== timer) },
    exit: () => { exited += 1 },
  }
  /** 拨钟 ms 毫秒，跑到点的计时。 @param {number} ms */
  const advance = async (ms) => {
    const end = now + ms
    for (;;) {
      const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0]
      if (due === undefined) break
      timers = timers.filter((t) => t !== due)
      now = due.at
      due.fn()
      await Promise.resolve()
    }
    now = end
    await new Promise((resolve) => setImmediate(resolve))
  }
  return { io, signals, taskkills, advance, noGroup, exited: () => exited, pending: () => timers.length }
}
const settle = () => new Promise((resolve) => setImmediate(resolve))

test('看守：管道到头而没收到体面收尾 → 登记着、启动时刻对得上的整组 SIGKILL；注销过的、启动时刻对不上的、登记时就读不到的都不动；然后退出', async () => {
  const starts = /** @type {Record<number, string | null>} */ ({ 101: 's101', 102: 's102', 103: 's103', 104: null })
  const f = fakeIo('linux', starts)
  const w = startWatcher(f.io)
  for (const pid of [101, 102, 103, 104]) w.line(JSON.stringify({ op: 'register', pid }))
  assert.deepEqual(w.registered(), [101, 102, 103], '登记时就读不到的不记')
  w.line(JSON.stringify({ op: 'unregister', pid: 102 }))
  starts[103] = 's103-reused'
  w.end()
  await settle()
  assert.deepEqual(f.signals, [[-101, 'SIGKILL']])
  assert.equal(f.exited(), 1)
})

test('看守：不是组长的（对整组发信号失败）只杀它自己；别的系统没有启动时刻这一道，kill(pid, 0) 还在就杀', async () => {
  const f = fakeIo('darwin', { 201: 'x', 202: 'y' })
  f.noGroup.add(202)
  const w = startWatcher(f.io)
  w.line(JSON.stringify({ op: 'register', pid: 201 }))
  w.line(JSON.stringify({ op: 'register', pid: 202 }))
  w.line(JSON.stringify({ op: 'register', pid: 203 }))
  w.end()
  await settle()
  assert.deepEqual(f.signals, [[-201, 'SIGKILL'], [202, 'SIGKILL']])
})

test('看守：体面收尾——宽限内自己退的不杀，到点还在的杀；管道到头不提前动手；宽限有上限；之后的行不理', async () => {
  const starts = /** @type {Record<number, string | null>} */ ({ 301: 'a', 302: 'b' })
  const f = fakeIo('linux', starts)
  const w = startWatcher(f.io)
  w.line(JSON.stringify({ op: 'register', pid: 301 }))
  w.line(JSON.stringify({ op: 'register', pid: 302 }))
  w.line(JSON.stringify({ op: 'graceful', ms: 2_000 }))
  w.end()
  await settle()
  assert.deepEqual(f.signals, [], '管道到头时还在宽限里')
  await f.advance(500)
  starts[301] = null // 自己退了
  w.line(JSON.stringify({ op: 'register', pid: 303 }))
  await f.advance(1_400)
  assert.deepEqual(f.signals, [], '宽限没到')
  assert.equal(f.exited(), 0)
  await f.advance(200)
  assert.deepEqual(f.signals, [[-302, 'SIGKILL']])
  assert.equal(f.exited(), 1)
  assert.equal(f.pending(), 0, '计时都收了')
  assert.equal(parseLine(JSON.stringify({ op: 'graceful', ms: 10 * MAX_GRACE_MS }))?.op, 'graceful')
  assert.deepEqual(parseLine(JSON.stringify({ op: 'graceful', ms: 10 * MAX_GRACE_MS })), { op: 'graceful', ms: MAX_GRACE_MS })
  for (const bad of ['', 'x', '{"op":"register","pid":-1}', '{"op":"register","pid":1.5}', '{"op":"graceful"}', '{"op":"kill","pid":1}', 'null']) assert.equal(parseLine(bad), null, bad)
})

test('看守：体面收尾时登记的都已经退了 → 当场退出；宽限里登记的都自己退了 → 不等到点就退出，谁都不杀', async () => {
  const f = fakeIo('linux', { 401: null })
  const w = startWatcher(f.io)
  w.line(JSON.stringify({ op: 'graceful', ms: 2_000 }))
  await settle()
  assert.equal(f.exited(), 1)
  assert.deepEqual(f.signals, [])
  const starts = /** @type {Record<number, string | null>} */ ({ 402: 'p' })
  const g = fakeIo('linux', starts)
  const w2 = startWatcher(g.io)
  w2.line(JSON.stringify({ op: 'register', pid: 402 }))
  w2.line(JSON.stringify({ op: 'graceful', ms: 2_000 }))
  await g.advance(100)
  assert.equal(g.exited(), 0)
  starts[402] = null
  await g.advance(100)
  assert.equal(g.exited(), 1, '登记的都退了还在等宽限')
  assert.deepEqual(g.signals, [])
})

test('看守（Windows，只测参数形状，没在真 Windows 上证过）：用交来的 taskkill 路径，参数是 /PID <pid> /T /F，不对进程组发信号', async () => {
  const f = fakeIo('win32', { 501: 'w' })
  const w = startWatcher(f.io)
  w.line(JSON.stringify({ op: 'config', taskkill: 'C:\\Windows\\System32\\taskkill.exe' }))
  w.line(JSON.stringify({ op: 'register', pid: 501 }))
  w.end()
  await settle()
  assert.deepEqual(f.taskkills, [{ command: 'C:\\Windows\\System32\\taskkill.exe', args: ['/PID', '501', '/T', '/F'] }])
  assert.deepEqual(taskkillArgs(7), ['/PID', '7', '/T', '/F'])
  assert.deepEqual(f.signals, [])
  assert.equal(f.exited(), 1)
})

// ── DSH 这一半（假的 spawn） ──

/** 假的看守进程：记写进管道的行，可以叫它退出、让写出错。 */
function fakeWatcherSpawn() {
  /** @type {Array<{ command: string, args: string[], options: any, lines: any[], child: any }>} */
  const calls = []
  /** @type {import('../bridge/orphan-guard.js').WatcherSpawn} */
  const spawnFn = (command, args, options) => {
    const child = /** @type {any} */ (new EventEmitter())
    const lines = /** @type {any[]} */ ([])
    child.pid = 9000 + calls.length
    child.unrefs = 0
    child.unref = () => { child.unrefs += 1 }
    const stdin = /** @type {any} */ (new EventEmitter())
    stdin.unrefs = 0
    stdin.unref = () => { stdin.unrefs += 1 }
    stdin.write = (/** @type {string} */ chunk) => { if (stdin.broken) throw new Error('EPIPE'); lines.push(JSON.parse(chunk)); return true }
    child.stdin = stdin
    calls.push({ command, args, options, lines, child })
    return child
  }
  return { spawn: spawnFn, calls }
}
/** 假 CLI：只有 pid 与 exit。 @param {number} pid */
function fakeCli(pid) {
  const child = /** @type {any} */ (new EventEmitter())
  child.pid = pid
  return child
}
/** 带一堆不该交出去的变量的父环境。 */
const HOSTILE = Object.freeze({ PATH: '/usr/bin', HOME: '/nonexistent/home', LANG: 'C.UTF-8', LC_ALL: 'C', TMPDIR: '/nonexistent/tmp', ANTHROPIC_API_KEY: 'sk-invented', CLAUDE_CODE_OAUTH_TOKEN: 'invented-token', DSH_TOKEN: 'invented', SECRET_THING: 'x', NODE_OPTIONS: '--require /nonexistent/x.js', SystemRoot: 'D:\\Win' })

test('防护：建的时候什么都不起（idle）；第一次起 CLI 之前才起看守进程，之后不再起；环境只有中立白名单，命令行只有脚本路径；看守进程与管道都 unref', () => {
  const s = fakeWatcherSpawn()
  const guard = createOrphanGuard({ spawn: s.spawn, parentEnv: HOSTILE, platform: 'linux', electron: false, execPath: '/nonexistent/node' })
  assert.deepEqual(guard.status(), { state: 'idle' })
  assert.equal(s.calls.length, 0, '建的时候不起')
  guard.beforeSpawn()
  guard.beforeSpawn()
  assert.equal(s.calls.length, 1)
  const call = /** @type {any} */ (s.calls[0])
  assert.equal(call.command, '/nonexistent/node')
  assert.deepEqual(call.args, [WATCHER_FILE])
  assert.deepEqual(call.options.stdio, ['pipe', 'ignore', 'ignore'])
  assert.equal(call.options.detached, true, 'POSIX 上看守进程自领进程组')
  assert.ok(Object.keys(call.options.env).every((name) => passesThrough(name)), '环境里有白名单以外的：' + Object.keys(call.options.env).join(','))
  assert.deepEqual(Object.keys(call.options.env).sort(), ['HOME', 'LANG', 'LC_ALL', 'PATH', 'TMPDIR'])
  assert.ok(PASS_THROUGH.includes('PATH'))
  assert.equal(call.child.unrefs, 1)
  assert.equal(call.child.stdin.unrefs, 1)
  assert.deepEqual(guard.status(), { state: 'active' })
  assert.equal(guard.detached, true)
})

test('防护：Electron 里加 ELECTRON_RUN_AS_NODE=1（这台机器上证不了真 Electron）；Windows 上不 detached，先交 taskkill 的路径', () => {
  const e = fakeWatcherSpawn()
  createOrphanGuard({ spawn: e.spawn, parentEnv: HOSTILE, platform: 'linux', electron: true }).beforeSpawn()
  assert.equal(/** @type {any} */ (e.calls[0]).options.env.ELECTRON_RUN_AS_NODE, '1')
  assert.deepEqual(Object.keys(/** @type {any} */ (e.calls[0]).options.env).filter((name) => !passesThrough(name)), ['ELECTRON_RUN_AS_NODE'])
  const w = fakeWatcherSpawn()
  const guard = createOrphanGuard({ spawn: w.spawn, parentEnv: HOSTILE, platform: 'win32', electron: false })
  assert.equal(guard.detached, false)
  guard.beforeSpawn()
  assert.equal(/** @type {any} */ (w.calls[0]).options.detached, false)
  assert.deepEqual(/** @type {any} */ (w.calls[0]).lines, [{ op: 'config', taskkill: 'D:\\Win\\System32\\taskkill.exe' }])
})

test('防护：登记与注销一行一条；看守进程死了 → unavailable 写原因（只记一行日志）；下一次起之前重起，把还活着的重新登记，退了的不登记', () => {
  const s = fakeWatcherSpawn()
  /** @type {string[]} */
  const logs = []
  const guard = createOrphanGuard({ spawn: s.spawn, parentEnv: HOSTILE, platform: 'linux', electron: false, logger: { warn: (m) => { logs.push(m) } } })
  guard.beforeSpawn()
  const a = fakeCli(11)
  const b = fakeCli(12)
  guard.track(a)
  guard.track(b)
  b.emit('exit', 0, null)
  const first = /** @type {any} */ (s.calls[0])
  assert.deepEqual(first.lines, [{ op: 'register', pid: 11 }, { op: 'register', pid: 12 }, { op: 'unregister', pid: 12 }])
  first.child.emit('exit', null, 'SIGKILL')
  assert.equal(guard.status().state, 'unavailable')
  assert.match(String(guard.status().reason), /看守进程退出了（SIGKILL）/)
  assert.equal(logs.length, 1)
  guard.track(fakeCli(13))
  guard.beforeSpawn()
  assert.equal(s.calls.length, 2)
  assert.deepEqual(/** @type {any} */ (s.calls[1]).lines, [{ op: 'register', pid: 11 }, { op: 'register', pid: 13 }])
  assert.deepEqual(guard.status(), { state: 'active' })
  // 旧的那个后来的事件不算
  first.child.emit('error', new Error('late'))
  assert.deepEqual(guard.status(), { state: 'active' })
  // 管道写出错也算没了
  const second = /** @type {any} */ (s.calls[1])
  second.child.stdin.broken = true
  guard.track(fakeCli(14))
  assert.equal(guard.status().state, 'unavailable')
  assert.match(String(guard.status().reason), /写不进看守进程的管道/)
})

test('防护：起不来（spawn 抛错、没有 pid）→ unavailable 写原因，同一个原因只记一行；登记照常不抛（路由照常）；下一次再试', () => {
  /** @type {string[]} */
  const logs = []
  let throws = true
  const s = fakeWatcherSpawn()
  const guard = createOrphanGuard({
    spawn: (command, args, options) => { if (throws) throw new Error('EACCES'); return s.spawn(command, args, options) },
    parentEnv: HOSTILE, platform: 'linux', electron: false, logger: { warn: (m) => { logs.push(m) } },
  })
  guard.beforeSpawn()
  assert.deepEqual(guard.status(), { state: 'unavailable', reason: '起不来看守进程：EACCES' })
  assert.doesNotThrow(() => guard.track(fakeCli(21)))
  guard.beforeSpawn()
  assert.equal(logs.length, 1)
  throws = false
  guard.beforeSpawn()
  assert.deepEqual(guard.status(), { state: 'active' })
  assert.deepEqual(/** @type {any} */ (s.calls[0]).lines, [{ op: 'register', pid: 21 }])
  // 没有 pid（node 的 spawn 起不来时这样，随后发 error）
  const noPid = createOrphanGuard({ spawn: (command, args, options) => { const c = s.spawn(command, args, options); /** @type {any} */ (c).pid = undefined; return c }, parentEnv: HOSTILE, platform: 'linux', electron: false })
  noPid.beforeSpawn()
  assert.equal(noPid.status().state, 'unavailable')
  assert.doesNotThrow(() => /** @type {any} */ (s.calls.at(-1)).child.emit('error', new Error('ENOENT')))
})

test(`防护：体面收尾发 graceful（缺省 ${DEFAULT_GRACE_MS} ms），之后不再起看守进程、不再登记注销；看守进程随后退出时状态回 idle`, () => {
  const s = fakeWatcherSpawn()
  const guard = createOrphanGuard({ spawn: s.spawn, parentEnv: HOSTILE, platform: 'linux', electron: false })
  guard.shutdown()
  guard.beforeSpawn()
  assert.equal(s.calls.length, 0, '没起过就不起，收尾之后也不起')
  assert.deepEqual(guard.status(), { state: 'idle' })
  const g2 = createOrphanGuard({ spawn: s.spawn, parentEnv: HOSTILE, platform: 'linux', electron: false })
  g2.beforeSpawn()
  const cli = fakeCli(31)
  g2.track(cli)
  g2.shutdown()
  g2.shutdown(5)
  cli.emit('exit', 0, null)
  g2.track(fakeCli(32))
  g2.beforeSpawn()
  assert.equal(s.calls.length, 1)
  assert.deepEqual(/** @type {any} */ (s.calls[0]).lines, [{ op: 'register', pid: 31 }, { op: 'graceful', ms: DEFAULT_GRACE_MS }])
  const only = /** @type {any} */ (s.calls[0])
  only.child.emit('exit', 0, null)
  assert.deepEqual(g2.status(), { state: 'idle' })
  // 看守进程宽限走完退了之后（插件重载时旧实例上还有晚到的起 CLI）：也不再起一个没人收尾的看守进程
  g2.beforeSpawn()
  g2.track(fakeCli(33))
  assert.equal(s.calls.length, 1, '收尾之后看守进程退了，晚到的起 CLI 又起了一个')
  assert.deepEqual(g2.status(), { state: 'idle' })
})

// ── 驱动 ──

test('驱动带着防护：起 CLI 之前备好看守进程，CLI 自领进程组（detached），起来就登记；命令、参数、环境照 SDK 给的原样；不带防护时选项照旧', () => {
  const names = toolNameTable([])
  /** @type {any[]} */
  const cliCalls = []
  /** @type {import('../bridge/drivers/claude.js').ClaudeSpawn} */
  const cliSpawn = (command, args, options) => { cliCalls.push({ command, args, options }); return /** @type {any} */ (fakeCli(4242)) }
  /** @type {string[]} */
  const order = []
  const w = fakeWatcherSpawn()
  const real = createOrphanGuard({ spawn: w.spawn, parentEnv: HOSTILE, platform: 'linux', electron: false })
  const guard = /** @type {import('../bridge/orphan-guard.js').OrphanGuard} */ ({
    detached: real.detached, accepting: real.accepting, status: real.status, shutdown: real.shutdown,
    beforeSpawn: () => { order.push('before'); real.beforeSpawn() },
    track: (child) => { order.push('track:' + child.pid); real.track(child) },
  })
  const signal = new AbortController().signal
  const env = { CLAUDE_CONFIG_DIR: '/nonexistent/slot', PATH: '/usr/bin' }
  const spawnOptions = { command: '/nonexistent/claude', args: ['--a', 'b'], cwd: '/nonexistent/cwd', env, signal }
  new ClaudeSession(names, cliSpawn, null, 'fresh', guard).spawnClaudeCodeProcess(spawnOptions)
  assert.deepEqual(order, ['before', 'track:4242'])
  assert.equal(cliCalls[0].options.detached, true)
  assert.equal(cliCalls[0].command, '/nonexistent/claude')
  assert.deepEqual(cliCalls[0].args, ['--a', 'b'])
  assert.equal(cliCalls[0].options.env, env, '环境原样交出')
  assert.deepEqual(/** @type {any} */ (w.calls[0]).lines, [{ op: 'register', pid: 4242 }])
  new ClaudeSession(names, cliSpawn).spawnClaudeCodeProcess(spawnOptions)
  assert.deepEqual(Object.keys(cliCalls[1].options).sort(), ['cwd', 'env', 'signal', 'stdio', 'windowsHide'])
})
