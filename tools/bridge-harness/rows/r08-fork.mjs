// 第 8 行（方案 4.6）：回合结束分叉；父会话挂在 subagent_fork 上起分叉子代理。
//   甲：父会话答完一轮（原生闲着），DSH 的 sessionController.fork 分出一个会话，在分出的会话里说一句。
//   乙：父会话（新的）模型调 subagent_fork（DSH 自带的工具），分叉子代理在 forge-claude 上答一句；父会话挂在这个调用上，子代理答完才交结果。
// 预期：子会话（分出的、分叉子代理）重建（新起一个主路径进程，原因 no-session）；父会话不动（还是原来那一个进程，没被关、没重建，
// 乙里父会话交结果那一步是 continue：没有新进程）。
import { anyToolResult, queue, userTexts } from '../lib/upstream.mjs'
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { clearCooldowns, endView, mainSpawns, openSession, prepare, product, sayAndWait, servingView, settle, spawnBrief, until } from '../lib/inside.mjs'

export const meta = { id: 'r08-fork', title: '第 8 行：回合结束分叉；父会话挂在 subagent_fork 上起分叉子代理', timeoutMs: 360_000 }

const TAG = { forkTurn: 'H1 row 8 forked session says', child: 'TAG:h1-r8-fork-child' }

/** @param {any} h */
export async function run(h) {
  await clearCooldowns(h)
  const p = await prepare(h)
  const prod = await product()
  const forkTool = NATIVE_PREFIX + prod.toNative('subagent_fork')
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => {
      const texts = userTexts(req.body)
      if (texts.includes(TAG.child)) return { text: 'H1 row 8 fork child done.', label: 'child' }
      if (texts.includes(TAG.forkTurn)) return { text: 'H1 row 8 forked session answered.', label: 'forked-turn' }
      if (texts.includes('H1 row 8 parent B') && !anyToolResult(req.body)) {
        return { text: 'Forking a worker.', toolUse: { name: forkTool, input: { description: 'h1 fork worker', name: 'h1fork', prompt: TAG.child + ' answer in one line' } }, label: 'parent-fork-call' }
      }
      return { text: 'H1 row 8 parent done.', label: 'parent' }
    },
  }))

  // 甲：回合结束分叉
  const parentA = await openSession(h, p.c.model)
  const a1 = await sayAndWait(h, parentA, 'H1 row 8 parent A: say something.')
  const parentSpawn = mainSpawns(p.spawns())[0]
  const forked = (await h.service('sessionController').fork({ sessionId: parentA })).sessionId
  const markForked = mainSpawns(p.spawns()).length
  const a2 = await sayAndWait(h, forked, TAG.forkTurn + ' hello.')
  const forkSpawns = mainSpawns(p.spawns()).slice(markForked)
  const servingA = await servingView(h)
  const rowOf = (/** @type {any} */ v, /** @type {string} */ sid) => v.sessions.find((/** @type {any} */ s) => s.sessionId === sid) ?? null
  h.check('甲：父会话答完、分出的会话也答完', endView(a1.end).kind === 'completed' && endView(a2.end).kind === 'completed', { parent: endView(a1.end), forked: endView(a2.end) })
  h.check('甲：分出的会话重建（新起一个主路径进程，原因 no-session）', forkSpawns.length === 1 && String(rowOf(servingA, forked)?.lastRebuild ?? '').startsWith('no-session'), { forkSpawns: forkSpawns.map(spawnBrief), row: rowOf(servingA, forked) })
  h.check('甲：父会话不动（原来那个进程还活着，stdin 上没有多出 user）', parentSpawn !== undefined && parentSpawn.exit === null && parentSpawn.stdin.filter((/** @type {any} */ f) => f.type === 'user').length === 1,
    { parent: parentSpawn === undefined ? null : spawnBrief(parentSpawn), row: rowOf(servingA, parentA) })

  // 乙：父会话挂在 subagent_fork 上
  const markB = mainSpawns(p.spawns()).length
  const parentB = await openSession(h, p.c.model)
  const before = h.lastSeq(parentB)
  await h.say(parentB, 'H1 row 8 parent B: fork a worker.')
  const child = await until(() => p.requests().find((r) => r.sessionId !== parentB && r.sessionId !== parentA && r.sessionId !== forked && JSON.stringify(r.messages).includes(TAG.child))?.sessionId, { timeoutMs: 120_000, what: '分叉子代理的第一次请求' }).catch(() => null)
  const endB = await h.waitTurnEnd(parentB, { afterSeq: before, timeoutMs: 180_000 })
  await h.waitIdle(parentB, { timeoutMs: 60_000 })
  const spawnsB = mainSpawns(p.spawns()).slice(markB)
  const dshParent = p.requests().filter((r) => r.sessionId === parentB)
  const dshChild = child === null ? [] : p.requests().filter((r) => r.sessionId === child)
  const servingB = await servingView(h)
  h.check('乙：分叉子代理起来了、在 forge-claude 上答了；父会话这一轮照常答完', child !== null && dshChild.length >= 1 && endView(endB).kind === 'completed', { child: child !== null, dshChild: dshChild.length, end: endView(endB) })
  h.check('乙：父会话一个进程、子代理一个进程（子会话重建，父会话没重建）', spawnsB.length === 2, { spawns: spawnsB.map(spawnBrief) })
  h.check('乙：父会话交结果那一步是 continue（父会话的此刻表行没有重建原因以外的变化：最近一次重建还是起会话那一次）', dshParent.length === 2 && String(rowOf(servingB, parentB)?.lastRebuild ?? '').startsWith('no-session') && spawnsB[0]?.stdin.filter((/** @type {any} */ f) => f.type === 'control_response').length >= 1,
    { dshParent: dshParent.length, row: rowOf(servingB, parentB) })
  h.evidence('serving', { a: servingA, b: servingB })
  // 分叉子代理答完之后父会话还会再起回合（DSH 投子代理结束的通知）：等它们静下来再交给下一行
  const quiet = await settle(p, { quietMs: 8_000, maxMs: 90_000 })
  h.evidence('spawns', p.spawns().map(spawnBrief))
  h.evidence('afterRow', { quiet, upstreamAfterChecks: p.records().filter((r) => r.path?.startsWith('/v1/messages')).length })
  return { forkSpawns: forkSpawns.length, spawnsB: spawnsB.length }
}
