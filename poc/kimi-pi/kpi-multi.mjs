// kpi-multi：k-multiprocess。同一个 DSH_HOME 上两个 DSH 进程，各装一份探针、各自登记 forge-kimi；当前号放在 DSH_HOME 下的一个文件里，两个进程每次请求前都现读。
//   1. 当前号 A：主进程一轮用 A；第二个进程一轮也用 A。
//   2. 主进程这一轮 A 在出内容前额度用尽 → 主进程换号（写文件）并在同一次 stream() 里用 B 重发。
//   3. 第二个进程下一轮：自己没遇到任何失败，第一次尝试就用 B（从文件里读到的）。
// 探针的池子只是「读文件 / 写临时文件再 rename」，不是 02 §3.1 的锁；这里只看「共读盘上的当前号」这一件。
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { startUpstream, turnOn, probe, headerOf, KIMI_CODING_PATCH, NO_TITLE_PATCH, PROBE_LINK, ENV, HERE } from './kpi-lib.mjs'

export const meta = {
  id: 'kpi-multi',
  item: 'k-multiprocess',
  title: '两个 DSH 进程共用一个 DSH_HOME，各自的 forge-kimi 从盘上同一个文件读当前号',
  timeoutMs: 200_000,
  profile: { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: ENV,
}

const PEER = `${HERE}/kpi-multi-peer.mjs`
const QUOTA = { httpError: { status: 429, body: { error: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } } } }

export async function run(h) {
  const data = {}
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const control = probe()
  const dir = join(h.layout.runDir, 'kpi-multi')
  mkdirSync(dir, { recursive: true })
  control.pool.set('A', 'kpi-multi start')
  up.setPlan(({ keyLabel }) => ({ ok: { text: `served by ${keyLabel}` } }))
  h.createProfile('kpisecond', { links: [PROBE_LINK], patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH] })
  let child
  try {
    child = await h.startProcess({ label: 'second', profile: 'kpisecond', port: 3232, experiments: [PEER], timeoutMs: 60_000 })
    const waitStep = async (step) => {
      writeFileSync(join(dir, `go-${step}`), new Date().toISOString())
      const file = join(dir, `done-${step}.json`)
      const deadline = Date.now() + 60_000
      while (!existsSync(file) && Date.now() < deadline) await h.sleep(50)
      return JSON.parse(readFileSync(file, 'utf8'))
    }
    // 1
    let n = up.records.length
    const m1 = await turnOn(h, 'forge-kimi', 'k-multiprocess main turn 1')
    data.main1 = { turnEnd: m1.endReason, upstream: up.since(n).map((r) => r.keyLabel) }
    n = up.records.length
    data.second1 = { ...(await waitStep('p1')), upstream: up.since(n).map((r) => ({ key: r.keyLabel, userAgent: headerOf(r, 'user-agent') })) }
    // 2
    up.setPlan(({ keyLabel }) => (keyLabel === 'A' ? QUOTA : { ok: { text: `served by ${keyLabel}` } }))
    n = up.records.length
    const callsBefore = control.calls.length
    const m2 = await turnOn(h, 'forge-kimi', 'k-multiprocess main turn 2 (A exhausted)')
    data.main2 = { turnEnd: m2.endReason, upstream: up.since(n).map((r) => r.keyLabel), attempts: control.calls.slice(callsBefore).flatMap((c) => c.attempts.map((a) => `${a.key}:${a.outcome}`)) }
    data.fileAfterSwitch = control.pool.read()
    // 3
    n = up.records.length
    data.second2 = { ...(await waitStep('p2')), upstream: up.since(n).map((r) => ({ key: r.keyLabel, userAgent: headerOf(r, 'user-agent') })) }
    await child.waitDone({ timeoutMs: 30_000 })
    data.peerResult = child.result('kpi-multi-peer')
  } finally {
    if (child !== undefined) await child.stop()
  }
  data.peerPid = data.peerResult?.data?.pid
  data.mainPid = process.pid
  data.stateFile = { main: control.config.stateFile, second: data.peerResult?.data?.stateFile }
  h.evidence('k-multiprocess', data)
  h.check('两个进程是不同的进程，读的是 DSH_HOME 下同一个文件', data.peerPid !== undefined && data.peerPid !== data.mainPid && data.stateFile.main === data.stateFile.second, { pids: [data.mainPid, data.peerPid], stateFile: data.stateFile })
  h.check('1：当前号 A，主进程与第二个进程各一轮都用 A', JSON.stringify(data.main1.upstream) === '["A"]' && JSON.stringify(data.second1.upstream.map((u) => u.key)) === '["A"]' && data.second1.calls[0]?.attempts?.[0]?.key === 'A', { main1: data.main1, second1: data.second1 })
  h.check('2：主进程 A 额度用尽 → 换到 B 并重发，文件里当前号变成 B', JSON.stringify(data.main2.upstream) === '["A","B"]' && data.fileAfterSwitch.current === 'B' && data.main2.turnEnd.kind === 'completed', { main2: data.main2, file: data.fileAfterSwitch })
  h.check('3：第二个进程下一轮第一次尝试就用 B（没有先撞 A），上游只收到 B', data.second2.currentSeenBeforeTurn === 'B' && JSON.stringify(data.second2.upstream.map((u) => u.key)) === '["B"]' && data.second2.calls[0]?.attempts?.length === 1 && data.second2.calls[0].attempts[0].key === 'B', data.second2)
  return data
}
