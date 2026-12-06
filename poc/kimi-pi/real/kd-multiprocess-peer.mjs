// kd-multiprocess-peer：在同一个 DSH_HOME 上的第二个 DSH 进程里跑（kd-multiprocess 经 h.startProcess 起它，profile 也 link 了本模块）。
// 两个进程经运行目录里的文件对话：ready.json（这边起来时的当前 key）→ 等 go.json（主进程已经切过号）→ 读这边此刻的当前 key、
// 在 forge-kimi 上跑一轮（上游是主进程里的假上游，同一沙箱的回环）→ result.json。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROUTE, installRedirect, forge, turnOn, sleep } from './real-lib.mjs'

export const meta = { id: 'kd-multiprocess-peer', item: 'kd-multiprocess', title: '同一个 DSH_HOME 上的第二个进程：看不看得到主进程的切号', timeoutMs: 120_000 }

export async function run(h) {
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const dir = join(h.layout.runDir, 'kd-mp')
  mkdirSync(dir, { recursive: true })
  const f = forge(h)
  await f.inventory()
  const out = { startCurrent: await f.current(), autoSwitch: null }
  writeFileSync(join(dir, 'ready.json'), JSON.stringify(out))
  const deadline = Date.now() + 90_000
  while (!existsSync(join(dir, 'go.json')) && Date.now() < deadline) await sleep(100)
  out.go = existsSync(join(dir, 'go.json')) ? JSON.parse(readFileSync(join(dir, 'go.json'), 'utf8')) : null
  out.currentAfterMainSwitched = await f.current()
  const t = await turnOn(h, ROUTE, 'kd-multiprocess: peer turn tag=mp-peer')
  out.turn = t.endReason
  out.currentAfterTurn = await f.current()
  writeFileSync(join(dir, 'result.json'), JSON.stringify(out))
  h.check('第二个进程跑完了这一轮（结局与 key 见主进程的证据）', true, out)
  return out
}
