// kpi-multi-peer：kpi-multi 起的第二个 DSH 进程里跑（同一个 DSH_HOME，也装了探针插件）。
// 等主进程放下 go-<步> 文件，就在 forge-kimi 上跑一轮，把本进程探针路由的记录写成 done-<步>.json。
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { turnOn, probe } from './kpi-lib.mjs'

export const meta = { id: 'kpi-multi-peer', item: 'k-multiprocess', title: '第二个进程：按主进程的信号在 forge-kimi 上跑轮', timeoutMs: 120_000 }

export async function run(h) {
  const dir = join(h.layout.runDir, 'kpi-multi')
  mkdirSync(dir, { recursive: true })
  const control = probe()
  const out = { pid: process.pid, dshHome: process.env.DSH_HOME, stateFile: control.config.stateFile, steps: {} }
  for (const step of ['p1', 'p2']) {
    const deadline = Date.now() + 60_000
    while (!existsSync(join(dir, `go-${step}`)) && Date.now() < deadline) await h.sleep(50)
    const before = control.calls.length
    const currentSeen = control.pool.current()
    const t = await turnOn(h, 'forge-kimi', `k-multiprocess second process ${step}`)
    const calls = control.calls.slice(before).map((c) => ({ by: c.by, outcome: c.outcome, attempts: c.attempts.map((a) => ({ key: a.key, status: a.status, outcome: a.outcome })) }))
    out.steps[step] = { currentSeenBeforeTurn: currentSeen, turnEnd: t.endReason, calls }
    writeFileSync(join(dir, `done-${step}.json`), JSON.stringify(out.steps[step], null, 2) + '\n')
  }
  h.check('第二个进程两轮都正常结束', Object.values(out.steps).every((s) => s.turnEnd.kind === 'completed'), out.steps)
  return out
}
