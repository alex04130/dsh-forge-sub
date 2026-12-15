// 第 27 行（方案 4.6；G17）：两个 DSH 进程共用一个账号目录，各跑一个桥接会话，其中一个重载插件。
// 主进程（这一行所在的 DSH）与另起的甲（同一个测试 home、同一个状态目录、同一个登录型槽目录）各在 forge-claude 上答完一轮（原生闲着，
// 转写在各自实例的 projects/forge-bridge-<实例 id>/ 下）。先让甲重载插件，甲在新实例上再答一轮；再重载主进程这边的插件。
// 预期：互不删对方的文件——甲重载（旧实例收尾、新实例加载时清扫）之后主进程的目录与文件都在；主进程重载之后甲新实例的目录与文件都在。
// 顺带记：各自旧实例的目录是不是被它自己收尾时删掉（第 7 行的预期）。
import { queue, userTexts } from '../lib/upstream.mjs'
import { bridgeDirs, childProfile, clearCooldowns, config, endView, openSession, prepare, reloadModule, sayAndWait, signalChild, startChild, waitChildState } from '../lib/inside.mjs'

export const meta = { id: 'r27-shared-account-dir', title: '第 27 行：两个 DSH 共用账号目录，一个重载插件', timeoutMs: 420_000 }

const TAG = { main: 'H1 row 27 main process', a: 'H1 row 27 process A', a2: 'H1 row 27 process A after reload' }

/** 只看某个实例的目录（项目目录名）。 @param {ReturnType<typeof bridgeDirs>} dirs @param {string | null} name */
const dirOf = (dirs, name) => dirs.find((d) => d.dir === name) ?? null

/** @param {any} h */
export async function run(h) {
  await clearCooldowns(h)
  const p = await prepare(h, { account: 'login' })
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => {
      const texts = userTexts(req.body)
      for (const tag of [TAG.a2, TAG.a, TAG.main]) if (texts.includes(tag)) return { text: `${tag}: answered.`, label: tag.split(' ').slice(3).join('-') }
      return { text: 'H1 row 27: not this row.', label: 'foreign' }
    },
  }))
  const s1 = await openSession(h, p.c.model)
  const t1 = await sayAndWait(h, s1, TAG.main + ': answer.')
  const mainDir = p.own(TAG.main).spawns[0]?.projectDir ?? null
  childProfile(h, 'h1r27')
  await startChild(h, { label: 'r27a', profile: 'h1r27', offset: 1, plan: [
    { op: 'prepare' }, { op: 'open', as: 's2' }, { op: 'say', as: 's2', text: TAG.a + ': answer.', wait: 'turn' }, { op: 'state', name: 'idle' },
    { op: 'await', name: 'reload', maxMs: 120_000 }, { op: 'reload', claude: { idleMs: 601_000 } }, { op: 'hold', ms: 3_000 },
    { op: 'open', as: 's3' }, { op: 'say', as: 's3', text: TAG.a2 + ': answer.', wait: 'turn' }, { op: 'state', name: 'after-reload' },
    { op: 'await', name: 'end', maxMs: 300_000 },
  ] })
  const idle = await waitChildState(h, 'r27a', 'idle', 180_000)
  const aDir = idle.spawns.find((/** @type {any} */ s) => String(s.projectDir).startsWith('forge-bridge-'))?.projectDir ?? null
  const before = bridgeDirs()
  // 甲重载
  signalChild(h, 'r27a', 'reload')
  const afterA = await waitChildState(h, 'r27a', 'after-reload', 180_000)
  await h.sleep(2_000)
  const aNewDir = afterA.spawns.filter((/** @type {any} */ s) => String(s.projectDir).startsWith('forge-bridge-') && s.projectDir !== aDir).at(-1)?.projectDir ?? null
  const dirsAfterA = bridgeDirs()
  // 主进程重载（加载时清扫一次）
  const reloaded = await reloadModule(h, { idleMs: (config().bridgeConfig?.idleMs ?? 600_000) + 2_000 })
  await h.sleep(5_000)
  const dirsAfterMain = bridgeDirs()
  signalChild(h, 'r27a', 'end')

  h.check('两边各答完一轮（主进程、甲各一个原生，转写各在自己实例的目录里）', endView(t1.end).kind === 'completed' && idle.ends.s2?.kind === 'completed' && mainDir !== null && aDir !== null && mainDir !== aDir
    && dirOf(before, mainDir) !== null && dirOf(before, aDir) !== null, { main: endView(t1.end), a: idle.ends.s2, mainDir, aDir, before })
  h.check('甲重载之后：主进程的目录与文件都在（文件数不少于之前）', (dirOf(dirsAfterA, mainDir)?.files ?? -1) >= (dirOf(before, mainDir)?.files ?? Infinity), { before: dirOf(before, mainDir), after: dirOf(dirsAfterA, mainDir) })
  h.check('甲在新实例上答完一轮（新实例 id、目录在）', afterA.ends.s3?.kind === 'completed' && aNewDir !== null && dirOf(dirsAfterA, aNewDir) !== null, { end: afterA.ends.s3, aNewDir, dirsAfterA, log: afterA.log })
  h.check('主进程重载之后：甲新实例的目录与文件都在', reloaded === 'ok' && (dirOf(dirsAfterMain, aNewDir)?.files ?? -1) >= (dirOf(dirsAfterA, aNewDir)?.files ?? Infinity), { reloaded, before: dirOf(dirsAfterA, aNewDir), after: dirOf(dirsAfterMain, aNewDir) })
  h.evidence('dirs', { before, dirsAfterA, dirsAfterMain, mainDir, aDir, aNewDir, oldDirsGone: { aOld: dirOf(dirsAfterA, aDir) === null, mainOld: dirOf(dirsAfterMain, mainDir) === null } })
  return { oldDirsGone: { aOld: dirOf(dirsAfterA, aDir) === null, mainOld: dirOf(dirsAfterMain, mainDir) === null } }
}
