// kd-multiprocess（第 12 步，4.7 表最后一行；预期**不成立**，是已知缺口）：同一个 DSH_HOME 上两个 DSH，都装本模块，开着自动切换。
// 本模块的状态以内存为准（store/json-store.js 文件头），一个进程切了 key，另一个看不到。跑一次把现状记下（写进 README，等 02 §3.1 的锁一起做）。
//   1 主进程：当前 key A、开着自动切换；起第二个进程（同一个临时 home 里另拼一个 profile，也 link 本模块），等它起来、记下它看到的当前 key。
//   2 主进程一轮：A 额度用尽 → 换到 B（主进程的内存与 accounts.json 都写了切号）。
//   3 第二个进程：读它此刻的当前 key，再在 forge-kimi 上跑一轮：上游带的是哪一把。
//   4 两个进程都写过之后 accounts.json 里是什么。
// 这里的「成立」指的是：看到的正是方案写的那个缺口（第二个进程看不到切号，仍用 A）。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  SANDBOX, PROFILE, ENV, ROUTE, HERE, MODULE_LINK, KIMI_CODING_PATCH, NO_TITLE_PATCH, SECOND_DSH_PORT,
  startUpstream, installRedirect, prepare, switchesFile, turnOn, sleep,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-multiprocess',
  item: '4.7 kd-multiprocess（预期不成立，已知缺口）',
  title: '同一个 DSH_HOME 上两个 DSH、开着自动切换：一个进程切了 key，另一个看不看得到（记下现状）',
  timeoutMs: 240_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
}

const QUOTA = { httpError: { status: 429, body: { error: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } }, headers: { 'retry-after': '30' } } }

export async function run(h) {
  const data = {}
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const f = await prepare(h, { autoSwitch: true })
  up.setPlan(({ tag, keyLabel }) => (tag === 'mp-main' && keyLabel === 'A' ? QUOTA : { ok: { text: `answer tag=${tag} key=${keyLabel}` } }))
  const dir = join(h.layout.runDir, 'kd-mp')
  mkdirSync(dir, { recursive: true })
  h.createProfile('kdmp', { links: [MODULE_LINK], patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH] })
  let child
  try {
    child = await h.startProcess({ label: 'second', profile: 'kdmp', port: SECOND_DSH_PORT, experiments: [join(HERE, 'kd-multiprocess-peer.mjs')], timeoutMs: 60_000 })
    const deadline = Date.now() + 60_000
    while (!existsSync(join(dir, 'ready.json')) && Date.now() < deadline) await sleep(100)
    data.peerReady = existsSync(join(dir, 'ready.json')) ? JSON.parse(readFileSync(join(dir, 'ready.json'), 'utf8')) : null
    // 2 主进程一轮：A 额度用尽 → B
    const n0 = up.records.length
    const t = await turnOn(h, ROUTE, 'kd-multiprocess: main turn tag=mp-main')
    data.main = { end: t.endReason, upstream: up.since(n0).map((r) => r.keyLabel), current: await f.current(), autoSwitches: switchesFile(h).filter((s) => s.by === 'auto') }
    writeFileSync(join(dir, 'go.json'), JSON.stringify({ mainCurrent: data.main.current }))
    // 3 第二个进程
    const deadline2 = Date.now() + 90_000
    while (!existsSync(join(dir, 'result.json')) && Date.now() < deadline2) await sleep(100)
    data.peer = existsSync(join(dir, 'result.json')) ? JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) : null
    data.peerUpstream = up.records.filter((r) => r.tag === 'mp-peer').map((r) => r.keyLabel)
    await child.waitDone({ timeoutMs: 30_000 }).catch(() => null)
  } catch (error) {
    data.error = String(error?.message ?? error)
  } finally {
    if (child !== undefined) await child.stop()
  }
  await sleep(300)
  // 4 两个进程都写过之后
  data.accountsFile = { switches: switchesFile(h) }
  data.mainCurrentAtEnd = await f.current()
  h.evidence('kd-multiprocess', data)
  h.check('前提：两个进程都起来了；第二个进程起来时看到的当前 key 是 A；主进程这一轮 A 额度用尽后在 B 上完成，主进程的当前 key 换成 B，记了一条 by:auto 的切号',
    data.error === undefined && data.peerReady?.startCurrent === 'A' && data.main?.end?.kind === 'completed' && JSON.stringify(data.main.upstream) === '["A","B"]' && data.main.current === 'B'
      && data.main.autoSwitches.length === 1, data)
  h.check('已知缺口（方案预期「不成立」，这里看到的正是它）：主进程切到 B 之后，第二个进程的当前 key 仍是 A，它的下一轮上游带的是 A',
    data.peer?.currentAfterMainSwitched === 'A' && JSON.stringify(data.peerUpstream) === '["A"]', { peer: data.peer, peerUpstream: data.peerUpstream })
  h.note(`两个进程都写过之后 accounts.json 的切号记录：${JSON.stringify(data.accountsFile.switches.map((s) => `${s.by}:${s.from}→${s.to}`))}；主进程结束时当前 key ${data.mainCurrentAtEnd}`)
}
