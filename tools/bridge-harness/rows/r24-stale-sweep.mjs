// 第 24 行（方案 4.6；G17）：挂起中杀 DSH，不重启；另起一个 DSH 加载插件（claude.suspendMs 调小）。
// 另起的甲（profile 里 suspendMs 30 s、idleMs 1 s：甲自己的陈旧时限是 30 s + 10 分钟）：会话挂在 h1_gate 上，SIGKILL 甲。
// 之后另起的 DSH 都用 suspendMs、idleMs 各 1 s 的 profile（陈旧时限 1 s + 10 分钟；两边取较长的，按甲的算）：
//   乙紧接着起（加载时清扫一次）；丙在陈旧时限之前约 60 s 起；丁在陈旧时限之后起。每个起来、等清扫跑完就停掉。
// 预期：被杀实例的 forge-bridge-<实例 id>/ 到了陈旧时限才被删（丁那次），之前（乙、丙）不删。陈旧时限从这个目录里最新文件的修改时间算。
// 很长（约 11 分钟）：只跑一次。
// H1b 第一次跑时看到（同第 6 行）：被杀实例的孤儿 CLI 把挂着的调用当成失败、接着往下跑，假上游一直回调用它就一直跑、一直往转写里写，
// 目录的修改时间一直在往后挪，到「陈旧时限」也不陈旧（清扫照规矩不删正在被写的目录）。所以被杀之后假上游对这个会话改回一句话收尾，
// 等孤儿退了（有上限）再从目录里最新的修改时间算陈旧时限。
import { statSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { queue, userTexts } from '../lib/upstream.mjs'
import { alive, bridgeDirs, childProfile, clearCooldowns, config, instancePid, prepare, product, startChild, until, waitChildState, GATE_TOOL } from '../lib/inside.mjs'

export const meta = { id: 'r24-stale-sweep', title: '第 24 行：被杀实例的目录到陈旧时限才被别的实例删', timeoutMs: 1_500_000 }

const TAG = 'H1 row 24 suspended then killed'
const A_SUSPEND_MS = 30_000
/** 清扫在加载、服务就绪之后跑：起来之后给它这么久（目录小，一轮几毫秒）。 */
const SWEEP_WAIT_MS = 8_000

/** 目录里（连它自己）最新的修改时间。 @param {string} dir */
function newest(dir) {
  let t = statSync(dir).mtimeMs
  for (const e of readdirSync(dir, { withFileTypes: true })) t = Math.max(t, e.isDirectory() ? newest(join(dir, e.name)) : statSync(join(dir, e.name)).mtimeMs)
  return t
}

/** @param {any} h */
export async function run(h) {
  await clearCooldowns(h)
  const p = await prepare(h, { account: 'login' })
  const prod = await product()
  const gateName = NATIVE_PREFIX + prod.toNative(GATE_TOOL)
  let killedFlag = false
  let orphanAsks = 0
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => {
      if (!userTexts(req.body).includes(TAG)) return { text: 'H1 row 24: not this row.', label: 'foreign' }
      if (killedFlag) { orphanAsks += 1; return { text: 'H1 row 24: the tool failed, stopping here.', label: 'orphan-end' } }
      return { text: 'Asking for approval.', toolUse: { name: gateName, input: { note: 'r24' } }, label: 'gate' }
    },
  }))
  childProfile(h, 'h1r24a', { suspendMs: A_SUSPEND_MS, idleMs: 1_000 })
  childProfile(h, 'h1r24b', { suspendMs: 1_000, idleMs: 1_000 })
  const a = await startChild(h, { label: 'r24a', profile: 'h1r24a', offset: 1, plan: [
    { op: 'prepare' }, { op: 'gate' }, { op: 'open', as: 's' }, { op: 'say', as: 's', text: TAG + ': pass the gate.', wait: 'gate' },
    { op: 'hold', ms: 1_500 }, { op: 'state', name: 'suspended' }, { op: 'hold', ms: 600_000 },
  ] })
  const suspended = await waitChildState(h, 'r24a', 'suspended', 180_000)
  const killedDir = suspended.spawns.find((/** @type {any} */ s) => s.alive && String(s.projectDir).startsWith('forge-bridge-'))?.projectDir ?? null
  const owner = instancePid(killedDir)
  const natives = suspended.spawns.filter((/** @type {any} */ s) => s.alive)
  const killedAt = p.now()
  killedFlag = true
  await a.kill()
  // 甲的孤儿 CLI 退了之后目录才不再变（它还会接着问模型、写转写）
  await until(() => natives.every((/** @type {any} */ s) => !alive(s.pid)), { timeoutMs: 300_000, intervalMs: 250, what: '甲的 CLI 退出' }).catch(() => null)
  const orphanGoneMs = natives.every((/** @type {any} */ s) => !alive(s.pid)) ? p.now() - killedAt : null
  await h.sleep(1_000)
  const located = bridgeDirs().find((d) => d.dir === killedDir) ?? null
  const dirPath = located === null ? null : join(/** @type {any} */ (config().accounts)[located.account].slot, 'projects', /** @type {string} */ (killedDir))
  const newestAt = dirPath === null ? null : newest(dirPath)
  const staleMs = Math.max(owner?.staleMs ?? 0, 1_000 + 10 * 60_000)
  const staleAt = newestAt === null ? null : newestAt + staleMs
  const exists = () => bridgeDirs().some((d) => d.dir === killedDir)
  /** @type {any[]} */
  const sweeps = []
  const sweepOnce = async (/** @type {string} */ label, /** @type {number} */ offset) => {
    const child = await startChild(h, { label, profile: 'h1r24b', offset, plan: [{ op: 'prepare' }, { op: 'hold', ms: 600_000 }] })
    await h.sleep(SWEEP_WAIT_MS)
    const row = { label, at: Date.now(), beforeStaleMs: staleAt === null ? null : staleAt - Date.now(), dirStillThere: exists() }
    await child.stop()
    sweeps.push(row)
    return row
  }
  // 乙、丙、丁一个停了才起下一个：共用一个端口（这样 3255 起的运行也够用）
  const b = await sweepOnce('r24b', 2)
  // 丙：陈旧时限之前约 60 s
  if (staleAt !== null) await h.sleep(Math.max(0, staleAt - 60_000 - Date.now()))
  const c = await sweepOnce('r24c', 2)
  // 丁：陈旧时限之后
  if (staleAt !== null) await h.sleep(Math.max(0, staleAt + 5_000 - Date.now()))
  const d = await sweepOnce('r24d', 2)

  h.check('甲挂起时被 SIGKILL，它的 forge-bridge-<实例 id>/ 在账号目录里（实例 id 带着甲的进程号与陈旧时限）', killedDir !== null && owner !== null && dirPath !== null && natives.length >= 1,
    { killedDir: killedDir === null ? null : 'forge-bridge-p<pid>-s' + owner?.staleMs + '-…', ownerStaleMs: owner?.staleMs ?? null, killedAt })
  h.check('甲的孤儿 CLI 退了（之后目录不再被写，陈旧时限从这时的最新修改时间算）', orphanGoneMs !== null, { orphanGoneMs, orphanAsks })
  h.check('乙（紧接着加载）、丙（陈旧时限之前约 60 s 加载）都不删它', b.dirStillThere && c.dirStillThere && (c.beforeStaleMs ?? 0) > 0, { b, c })
  h.check('丁（陈旧时限之后加载）删掉了它', !d.dirStillThere && (d.beforeStaleMs ?? 1) < 0, { d })
  h.evidence('observations', { staleMs, ownerStaleMs: owner?.staleMs ?? null, sweeps, newestToStaleMs: staleAt === null || newestAt === null ? null : staleAt - newestAt, nativesExited: natives.every((/** @type {any} */ s) => !alive(s.pid)), orphanGoneMs, orphanAsks })
  return { sweeps }
}
