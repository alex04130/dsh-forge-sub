// 另起的 DSH 里跑的实验（第 6、24、27、30 行用 lib/inside.mjs 的 startChild 起；不是 4.6 表的一行，run.mjs 不单独跑它）。
// 照环境变量 CHILD_PLAN（JSON 数组）一步步做，状态写进运行目录的 procs/<label>-<名字>.json 给主进程的那一行看；主进程写 procs/<label>-go-<名字>
// 叫它往下走。这个 DSH 里没有假上游：它的 CLI 经同一个 HTTPS_PROXY 用主进程的那一份，剧本由主进程的那一行定。
// 一步（op）：
//   prepare            起两种旁观（不改当前号：当前号是两个进程共用的状态）
//   gate               登记 h1_gate，答复者一直挂到 DSH 取消（untilAbort）
//   open {as}          新会话（standard），选到 forge-claude 的模型
//   resume {as, sessionId}  已有的会话（别的 DSH 进程建的，从测试 home 的落盘日志恢复）
//   say {as, text, wait}    说一句；wait：turn（这一轮结束并静下来）、gate（问到审批）、stream（CLI 转出第一段文字）、none
//   state {name}       写一份状态：会话 id、这个进程起的 CLI（pid、项目目录名、退出）、交给桥的请求（消息、工具、模型、档位）、会话的结束
//   await {name, maxMs}     等主进程写 procs/<label>-go-<name>（有上限，到了照样往下走、记一笔）
//   reload {claude}    重载本进程里的插件（Loader 行 update）
//   hold {ms}          停一会儿（有上限）
//   slowCleanup {ms}   C2：在探针的作用域上挂一个慢的收尾（DSH 卸应用树时它等这么久；开始时写 procs/<label>-slow-start），让「连按两下」的第二下一定落在收尾里
//   reject             C2：写一份状态 rejecting（带时刻），然后造一个没人接的 rejection（DSH 的 installFailLoud 接手）
//   pipeTap            C2b：看守进程管道的旁观（lib/inside.mjs 的 watcherPipeTap），每行当场追加到 procs/<label>-watcher-pipe.jsonl；
//                      再记这个进程停的时候做了什么（processTap：收到的 SIGINT、'exit' 事件、给子进程的 kill），当场追加到 procs/<label>-process.jsonl
//   decoy              C2b：起一个诱饵登记给看守进程（lib/inside.mjs 的 registerDecoy；要在 pipeTap 与第一句话之后），pid 写在状态的 decoy 里
//   killCli            C3：SIGKILL 本进程最后起的那个还活着的 CLI（经桥起的），等它退出：那个会话下一句要重建、写种子
//   lateSeed {afterMs, maxMs}  C3：让下一次写种子文件停到体面收尾之后（lib/inside.mjs 的 lateSeed；要在 pipeTap 之后），记录在 procs/<label>-late.jsonl
//   lateWaiting        C3：等到写种子文件那一步停住了
// 每份状态带这个进程里跑的 DSH 的版本（入口往上找 @deepseek-ai/dsh 的 package.json；只出版本号）。
import { dirname, join } from 'node:path'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { adapterTap, alive, lateSeed, processTap, registerDecoy, watcherPipeTap, config, endView, installGate, moduleEntry, openSession, prepare, reloadModule, spawnTap, until } from '../../lib/inside.mjs'

export const meta = { id: 'child-agent', title: '另起的 DSH：照 CHILD_PLAN 做', timeoutMs: 1_500_000 }

const MAX_HOLD_MS = 1_200_000

/** 这个进程里跑的 DSH 的版本（只读包清单）；认不出给 null。 */
function dshVersion() {
  try {
    let dir = dirname(realpathSync(process.argv[1] ?? ''))
    for (let i = 0; i < 4; i++) {
      const manifest = join(dir, 'package.json')
      if (existsSync(manifest)) {
        const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
        if (pkg.name === '@deepseek-ai/dsh') return String(pkg.version ?? '')
      }
      dir = dirname(dir)
    }
  } catch { /* 认不出 */ }
  return null
}

/** @param {any} h */
export async function run(h) {
  const label = String(process.env.SEAMS_PROCESS_LABEL)
  const plan = JSON.parse(String(process.env.CHILD_PLAN ?? '[]'))
  /** @type {Record<string, string>} */
  const sessions = {}
  /** @type {Record<string, any>} */
  const ends = {}
  /** @type {any[]} */
  const log = []
  /** @type {any} */
  let gate = null
  let decoy = /** @type {number | null} */ (null)
  const t0 = Date.now()
  const now = () => Date.now() - t0
  const write = (/** @type {string} */ name) => {
    const tap = spawnTap()
    const requests = adapterTap(h).requests
    writeFileSync(join(h.layout.procs, `${label}-${name}.json`), JSON.stringify({
      label, pid: process.pid, at: Date.now(), dshVersion: dshVersion(), sessions, ends, log, decoy,
      gate: gate?.log ?? [],
      spawns: tap.spawns.map((s) => ({ id: s.id, pid: s.pid, projectDir: s.projectDir, oauthEnv: s.oauthEnv, argvHasToken: s.argvHasToken, exit: s.exit, alive: s.pid !== null && s.exit === null && alive(s.pid),
        users: s.stdin.filter((/** @type {any} */ f) => f.type === 'user').map((/** @type {any} */ f) => f.text), init: s.stdout.find((/** @type {any} */ f) => f.type === 'system' && f.subtype === 'init') ?? null })),
      requests: requests.map((r) => ({ n: r.n, sessionId: r.sessionId, purpose: r.purpose, model: r.model, reasoningEffort: r.reasoningEffort, messages: r.messages, tools: r.tools, end: r.end })),
      instance: moduleEntry(h) === null ? null : 'loaded',
    }, null, 2) + '\n')
  }
  for (const step of plan) {
    log.push({ t: now(), op: step.op, ...(step.name ? { name: step.name } : {}) })
    if (step.op === 'prepare') await prepare(h, { setCurrent: false })
    else if (step.op === 'gate') gate = installGate(h, () => ({ untilAbort: true }))
    else if (step.op === 'open') sessions[step.as] = await openSession(h, step.model ?? config().model)
    else if (step.op === 'resume') sessions[step.as] = step.sessionId
    else if (step.op === 'say') {
      const sid = sessions[step.as]
      const before = h.lastSeq(sid)
      const gatesBefore = gate?.log.length ?? 0
      const sayAt = Date.now() - config().t0
      await h.say(sid, step.text)
      if (step.wait === 'turn') {
        const end = await h.waitTurnEnd(sid, { afterSeq: before, timeoutMs: step.timeoutMs ?? 240_000 })
        await h.waitIdle(sid, { timeoutMs: 60_000 })
        ends[step.as] = endView(end)
      } else if (step.wait === 'gate') {
        await until(() => (gate?.log.length ?? 0) > gatesBefore, { timeoutMs: step.timeoutMs ?? 120_000, what: '问到审批' })
      } else if (step.wait === 'stream') {
        // 说完之后哪个 CLI 转出了文字增量（旁观把连着的增量并成一条，记的是第一段的时刻）
        await until(() => spawnTap().spawns.some((s) => s.stdout.some((/** @type {any} */ f) => f.type === 'stream_event' && f.event === 'content_block_delta' && f.t >= sayAt)),
          { timeoutMs: step.timeoutMs ?? 120_000, what: 'CLI 转出文字' })
      }
    } else if (step.op === 'state') write(step.name)
    else if (step.op === 'await') {
      const file = join(h.layout.procs, `${label}-go-${step.name}`)
      const ok = await until(() => existsSync(file), { timeoutMs: Math.min(step.maxMs ?? 300_000, MAX_HOLD_MS), intervalMs: 200, what: `主进程叫 ${step.name}` }).then(() => true, () => false)
      log.push({ t: now(), op: 'awaited', name: step.name, signalled: ok })
    } else if (step.op === 'reload') {
      let outcome
      try { outcome = await reloadModule(h, step.claude ?? {}) } catch (error) { outcome = String(/** @type {any} */ (error)?.message ?? error) }
      log.push({ t: now(), op: 'reloaded', outcome })
    } else if (step.op === 'hold') await h.sleep(Math.min(Number(step.ms ?? 0), MAX_HOLD_MS))
    else if (step.op === 'slowCleanup') {
      const ms = Math.min(Number(step.ms ?? 0), MAX_HOLD_MS)
      h.ctx.effect(() => () => {
        writeFileSync(join(h.layout.procs, `${label}-slow-start`), String(Date.now()))
        return new Promise((resolve) => setTimeout(resolve, ms))
      }, 'C2: slow cleanup')
    } else if (step.op === 'pipeTap') {
      watcherPipeTap(join(h.layout.procs, `${label}-watcher-pipe.jsonl`))
      processTap(join(h.layout.procs, `${label}-process.jsonl`))
    } else if (step.op === 'decoy') decoy = registerDecoy()
    else if (step.op === 'killCli') {
      const cli = spawnTap().spawns.filter((s) => s.mainPath && s.exit === null && s.pid !== null).at(-1)
      if (cli === undefined) throw new Error('没有活着的 CLI 可杀')
      process.kill(cli.pid, 'SIGKILL')
      await until(() => cli.exit !== null, { timeoutMs: 10_000, what: 'CLI 退出' })
    } else if (step.op === 'lateSeed') {
      lateSeed(h, { file: join(h.layout.procs, `${label}-late.jsonl`), pipeFile: join(h.layout.procs, `${label}-watcher-pipe.jsonl`), afterMs: Number(step.afterMs ?? 0), maxMs: Math.min(Number(step.maxMs ?? 60_000), MAX_HOLD_MS) })
    } else if (step.op === 'lateWaiting') {
      await until(() => existsSync(join(h.layout.procs, `${label}-late.jsonl`)), { timeoutMs: 60_000, what: '写种子文件那一步停住' })
    }
    else if (step.op === 'reject') {
      write('rejecting')
      setTimeout(() => { void Promise.reject(new Error('C2: probe-made uncaught rejection')) }, 0)
    } else throw new Error('不认识的一步：' + JSON.stringify(step))
  }
  h.check('照计划做完了', true, { steps: plan.length })
  return { sessions, ends }
}
