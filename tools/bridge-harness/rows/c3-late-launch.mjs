// C3（claude-bridge 方案第 10 节「补三」）：插件收尾与一次正在开的会话撞上——孤儿防护体面收尾之后，一个 Claude Code 都不再起。
// 窗口怎样造的：另起的 DSH 里先答一轮（看守进程起来了，这个原生留着、闲着），第二个会话答一轮之后杀掉它的 CLI，再说一句：要重建，开会话停在写种子文件那一步
// （lib/inside.mjs 的 lateSeed 只让探针这边的 writeFile 慢下来，产品一字不改），直到插件给看守进程发了体面收尾才放行。各部分（parts）：
//   term    停住之后对 DSH 发 SIGTERM（照第 30 行）：体面收尾一发就放行。DSH 随后几十毫秒就退，放行时它可能已经退了，照实记放没放行、离退出多久。
//           DSH 收尾先中止在途的回合，所以这一句多半以 ABORTED 结束、驱动查 signal 那一步就停了（lateEnd 照实记）。试过在探针上挂 3 s 的慢收尾
//           想让 DSH 多活一会儿：慢收尾跑完才轮到本插件收尾，窗口没有变宽，不留这一种。
//   reload  停住之后重载插件，DSH 一直活着：旧实例上晚到的那次开会话。DSH 随后在新实例上重试，那一句照常答完。
//   sdk     本进程里：真 SDK 遇到 spawnClaudeCodeProcess 抛错。产品在把选项交给 SDK 之前先问一次防护，上面两种走不到 SDK；这里用副本里的 ClaudeDriver、
//           createOrphanGuard 与真 SDK，在 query() 正要跑时才收尾（只包 loadSdk 交出的 query），主路径与一次性各一次。
// 每 5 ms 从 /proc 看一次有没有这个实例（项目目录名同停住的那个）新的 Claude Code 进程；DSH 里的旁观另记停住之后起过的 CLI、没人接的 rejection。
// 预期：旧实例没有新的 CLI 进程；DSH 体面退出（退出码 0，用时同第 30 行一个量级）；没有没人接的 rejection；种子文件不留下；没有残留进程。
// 对照（C3 之前的产品）：把 bd7fdc0 用 git archive 展开到临时目录，换上现在的 tools/bridge-harness/，git init 之后从那里跑同一行。
// rowConfig：parts（缺省三种都跑）、times（term、reload 各几次，缺省 3）、afterMs（reload 里体面收尾之后多久放行，缺省 200）。
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { queue, userTexts } from '../lib/upstream.mjs'
import { alive, bridgeDirs, childProfile, claudeProcesses, clearCooldowns, config, moduleFile, orphanWatchers, prepare, signalChild, startChild, until, waitChildState } from '../lib/inside.mjs'

export const meta = { id: 'c3-late-launch', title: 'C3：插件收尾撞上正在开的会话，不再起 Claude Code', timeoutMs: 600_000 }

const CLOSED = '订阅桥已关闭'
/** 收尾之后再看这么久有没有晚到的 CLI、残留的进程。 */
const WATCH_MS = 5_000
/** 不拖慢收尾时，DSH 从 SIGTERM 到退出的上限（第 30 行量到 0.1–0.6 s）。 */
const EXIT_LIMIT_MS = 2_000

/** 一个进程的进程组。 @param {number} pid */
const groupOf = (pid) => {
  try { const t = readFileSync(`/proc/${pid}/stat`, 'utf8'); return Number(t.slice(t.lastIndexOf(')') + 2).split(' ')[2]) } catch { return null }
}
/** @param {string} file @returns {any[]} */
const jsonl = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])

/** @param {any} h */
export async function run(h) {
  const rc = config().rowConfig ?? {}
  const parts = /** @type {string[]} */ (rc.parts ?? ['term', 'reload', 'sdk'])
  const times = Number(rc.times ?? 3)
  const afterMs = Number(rc.afterMs ?? 200)
  await clearCooldowns(h)
  const p = await prepare(h)
  p.up.script(queue([], { after: (/** @type {any} */ req) => ({ text: 'C3 answered.', label: userTexts(req.body).includes('C3 late') ? 'late' : 'c3' }) }))
  childProfile(h, 'c3')
  /** @type {any[]} */
  const rows = []
  let n = 0

  /** @param {'term' | 'reload'} kind */
  const once = async (kind) => {
    n += 1
    const label = `c3n${n}`
    const child = await startChild(h, { label, profile: 'c3', offset: 1, plan: [
      { op: 'prepare' }, { op: 'pipeTap' },
      { op: 'open', as: 'idle' }, { op: 'say', as: 'idle', text: `C3 idle ${n}: answer.`, wait: 'turn' },
      { op: 'open', as: 'late' }, { op: 'say', as: 'late', text: `C3 first ${n}: answer.`, wait: 'turn' },
      { op: 'killCli' }, { op: 'hold', ms: 500 },
      { op: 'lateSeed', afterMs: kind === 'term' ? 0 : afterMs, maxMs: 60_000 },
      { op: 'say', as: 'late', text: `C3 late ${n}: answer.`, wait: 'none' }, { op: 'lateWaiting' }, { op: 'state', name: 'ready' },
      ...(kind === 'reload' ? [{ op: 'await', name: 'reload', maxMs: 60_000 }, { op: 'reload', claude: { idleMs: 601_000 } }, { op: 'hold', ms: 8_000 }, { op: 'state', name: 'after' }] : []),
      { op: 'hold', ms: 600_000 },
    ] })
    const ready = await waitChildState(h, label, 'ready', 180_000)
    const lateFile = join(h.layout.procs, `${label}-late.jsonl`)
    const waiting = jsonl(lateFile).find((x) => x.ev === 'waiting')
    const dir = waiting?.projectDir ?? null
    const before = new Set(claudeProcesses().map((c) => c.pid))
    const watchers = orphanWatchers(ready.pid)
    /** 晚到的 CLI（同一个实例的项目目录、信号之前没有的）。 @type {Map<number, any>} */
    const late = new Map()
    let watching = true
    const signalAt = Date.now()
    const look = () => {
      const now = Date.now()
      for (const c of claudeProcesses()) if (c.projectDir === dir && !before.has(c.pid) && !late.has(c.pid)) late.set(c.pid, { atMs: now - signalAt, ownGroup: groupOf(c.pid) === c.pid, ppid: c.ppid === ready.pid ? 'dsh' : 'other', goneMs: null })
      for (const [pid, x] of late) if (x.goneMs === null && !alive(pid)) x.goneMs = now - signalAt
    }
    const watch = (async () => { while (watching && Date.now() - signalAt < 60_000) { look(); await new Promise((r) => setTimeout(r, 5)) } })()
    let exit = /** @type {any} */ (null)
    let exitMs = /** @type {number | null} */ (null)
    let after = /** @type {any} */ (null)
    if (kind === 'reload') {
      signalChild(h, label, 'reload')
      after = await waitChildState(h, label, 'after', 60_000)
      watching = false
      await watch
      exit = await child.stop({ graceMs: 20_000 })
    } else {
      exit = await child.stop({ graceMs: 20_000 })
      exitMs = Date.now() - signalAt
      await until(() => watchers.every((w) => !alive(w.pid)) && !claudeProcesses().some((c) => c.projectDir === dir), { timeoutMs: WATCH_MS, intervalMs: 20, what: 'CLI 与看守进程退出' }).catch(() => null)
      watching = false
      await watch
    }
    await until(() => watchers.every((w) => !alive(w.pid)) && !claudeProcesses().some((c) => ready.spawns.some((/** @type {any} */ s) => s.projectDir === c.projectDir)), { timeoutMs: WATCH_MS, intervalMs: 20, what: '都退出' }).catch(() => null)
    look()
    const events = jsonl(lateFile)
    const at = (/** @type {string} */ ev) => { const e = events.find((x) => x.ev === ev); return e === undefined ? null : e.t - signalAt }
    const exitEvent = events.find((x) => x.ev === 'exit') ?? null
    const pipe = jsonl(join(h.layout.procs, `${label}-watcher-pipe.jsonl`)).map((x) => ({ op: x.op, ms: x.t - signalAt }))
    const residue = claudeProcesses().filter((c) => c.projectDir === dir)
    for (const x of residue) { try { process.kill(x.pid, 'SIGKILL') } catch { /* 已退 */ } }
    const row = {
      n, kind, dshVersion: ready.dshVersion, exit, exitMs, watchers: watchers.length,
      waitingMs: at('waiting'), gracefulMs: pipe.find((x) => x.op === 'graceful')?.ms ?? null, releasedMs: at('released'), releasedAfterGraceful: events.find((x) => x.ev === 'released')?.graceful ?? null,
      exitEventMs: at('exit'), lateClis: [...late.values()],
      // DSH 里的旁观：停住之后同一个实例起过的 CLI（/proc 那边 5 ms 看一次，活得比这短的靠它）
      spawnsOnOldInstance: (exitEvent?.spawnsAfter ?? []).filter((/** @type {any} */ s) => s.projectDir === dir).length,
      rejections: events.filter((x) => x.ev === 'rejection').map((x) => x.message), lateEnd: exitEvent?.ends?.at(kind === 'reload' ? 2 : -1) ?? null,
      retried: after === null ? null : { newInstanceClis: after.spawns.filter((/** @type {any} */ s) => String(s.projectDir).startsWith('forge-bridge-') && s.projectDir !== dir).length },
      seedDirLeft: bridgeDirs().filter((d) => d.dir === dir && d.files > 0).length, residue: residue.length,
    }
    rows.push(row)
    h.note(`#${n} ${kind}：退出 ${JSON.stringify(exit)}（${exitMs} ms）；体面收尾 ${row.gracefulMs} ms，放行 ${row.releasedMs} ms，DSH 的 exit 事件 ${row.exitEventMs} ms；晚到的 CLI ${late.size} 个 ${JSON.stringify(row.lateClis)}`)
  }
  for (const kind of /** @type {Array<'term' | 'reload'>} */ (['term', 'reload'])) if (parts.includes(kind)) for (let k = 0; k < times; k++) await once(kind)

  for (const kind of ['term', 'reload']) {
    const rs = rows.filter((r) => r.kind === kind)
    if (rs.length === 0) continue
    const all = (/** @type {(r: any) => boolean} */ f) => rs.every(f)
    h.check(`${kind}：窗口造出来了——开会话停在写种子文件里，插件体面收尾之后才放行${kind === 'term' ? '（DSH 先退了的照实记）' : ''}`,
      all((r) => r.waitingMs !== null && r.waitingMs <= 0 && r.watchers === 1 && r.gracefulMs !== null && (r.releasedAfterGraceful === true || (kind === 'term' && r.releasedMs === null))),
      rs.map((r) => ({ waitingMs: r.waitingMs, gracefulMs: r.gracefulMs, releasedMs: r.releasedMs, exitEventMs: r.exitEventMs })))
    h.check(`${kind}：收尾之后旧实例没有起新的 Claude Code`, all((r) => r.lateClis.length === 0 && r.spawnsOnOldInstance === 0), rs.map((r) => ({ lateClis: r.lateClis, spawns: r.spawnsOnOldInstance })))
    h.check(`${kind}：没有没人接的 rejection，DSH 体面退出（退出码 0）`, all((r) => r.rejections.length === 0 && r.exit?.code === 0), rs.map((r) => ({ exit: r.exit, exitMs: r.exitMs, rejections: r.rejections, lateEnd: r.lateEnd })))
    if (kind !== 'reload') h.check(`${kind}：DSH 从 SIGTERM 到退出不过 ${EXIT_LIMIT_MS} ms`, all((r) => r.exitMs !== null && r.exitMs <= EXIT_LIMIT_MS), rs.map((r) => r.exitMs))
    else h.check('reload：DSH 在新实例上重试，那一句重新起了 CLI', all((r) => r.retried !== null && r.retried.newInstanceClis === 1), rs.map((r) => r.retried))
    h.check(`${kind}：写到一半的种子文件没留下，没有残留的 Claude Code`, all((r) => r.seedDirLeft === 0 && r.residue === 0), rs.map((r) => ({ seedDirLeft: r.seedDirLeft, residue: r.residue })))
  }
  if (parts.includes('sdk')) await sdkThrows(h, p)
  h.evidence('late-launch', rows)
  return { rows: rows.length }
}

/** 真 SDK 遇到 spawnClaudeCodeProcess 抛错：主路径（open）与一次性（oneShot）各一次。 @param {any} h @param {any} p */
async function sdkThrows(h, p) {
  const { ClaudeDriver } = await moduleFile('bridge/drivers/claude.js')
  const { createOrphanGuard } = await moduleFile('bridge/orphan-guard.js')
  const { loadClaudeSdk } = await moduleFile('bridge/drivers/claude-sdk-load.js')
  const account = { accountId: p.c.accounts.login.accountId, configDir: p.c.accounts.login.slot, auth: 'login' }
  const cwd = join(h.layout.work, 'c3-runtime-cwd')
  mkdirSync(cwd, { recursive: true })
  /** @type {string[]} */
  const rejections = []
  const listening = process.listenerCount('unhandledRejection') > 0
  const onRejection = (/** @type {any} */ reason) => { rejections.push(String(reason?.message ?? reason).slice(0, 200)) }
  if (listening) process.on('unhandledRejection', onRejection)
  /** @type {any[]} */
  const out = []
  for (const path of ['open', 'oneShot']) {
    const guard = createOrphanGuard()
    let queries = 0
    const driver = new ClaudeDriver({
      loadSdk: async () => { const sdk = await loadClaudeSdk(); return { ...sdk, query: (/** @type {any} */ params) => { queries += 1; guard.shutdown(); return sdk.query(params) } } },
      resolveToken: async () => { throw new Error('登录型的号不取令牌') }, instanceId: 'c3-sdk-' + path.toLowerCase(), runtimeCwd: cwd, orphanGuard: guard,
    })
    const before = p.spawns().length
    const startAt = Date.now()
    const base = { account, model: p.c.model, system: 'C3 fixture.' }
    const outcome = await (path === 'open' ? driver.open({ ...base, tools: [], seed: [], start: { prompt: [{ type: 'text', text: 'C3 sdk' }] } }) : driver.oneShot({ ...base, prompt: 'C3 sdk' }))
      .then(async (/** @type {any} */ session) => { await session.close(); return { opened: true } }, (/** @type {any} */ error) => ({ code: error?.code ?? null, failure: error?.failure?.code ?? null, closed: error?.message === CLOSED, message: String(error?.message ?? error).slice(0, 200) }))
    out.push({ path, queries, outcome, ms: Date.now() - startAt, spawned: p.spawns().length - before })
  }
  await h.sleep(2_000)
  if (listening) process.off('unhandledRejection', onRejection)
  h.check('sdk：真 SDK 的 query() 遇到 spawnClaudeCodeProcess 抛错，开会话与一次性都以「订阅桥已关闭」（TRANSPORT）失败，没起 CLI',
    out.every((x) => x.queries === 1 && x.outcome.closed === true && x.outcome.code === 'TRANSPORT' && x.outcome.failure === 'TRANSPORT' && x.spawned === 0), out)
  h.check('sdk：之后 2 s 内没有没人接的 rejection', rejections.length === 0, { rejections, listening })
  h.evidence('sdk-throw', { out, rejections, listening })
}
