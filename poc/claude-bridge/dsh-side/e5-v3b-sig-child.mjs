// e5-v3b-sig-child：e5-v3b 的 SIGTERM 一段在第二个 DSH 进程里跑的部分。两个会话都在 e5-plug（夹具插件的路由）上：
//   B 先跑完一回合（夹具直接回答），它的扮原生的子进程留着（扮 idle 的原生，只有插件收尾能关它）；
//   A 停在采样里（扮 streaming 的原生）。
// 都就位后写 stalled.json 告诉主进程，然后一直等着被 SIGTERM。
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { until } from './lib.mjs'

export const meta = { id: 'e5-v3b-sig-child', item: 'E5/V3b', title: 'E5 V3b SIGTERM 段（第二进程）', timeoutMs: 300_000 }

export async function run(h) {
  const S = globalThis.__e5route
  const B = (await h.createSession({ preset: 'standard', cwd: h.layout.work })).sessionId
  ;(await h.agent(B)).model.select({ provider: 'e5-plug', model: 'plug' })
  S.plan[B] = 'answer'
  const beforeB = h.lastSeq(B)
  await h.say(B, '[e5-v3b sigterm] idle native')
  await h.waitTurnEnd(B, { afterSeq: beforeB, timeoutMs: 30_000 })
  const idleNative = S.log.find((e) => e.what === 'native-spawned' && e.sessionId === B)

  const A = (await h.createSession({ preset: 'standard', cwd: h.layout.work })).sessionId
  ;(await h.agent(A)).model.select({ provider: 'e5-plug', model: 'plug' })
  await h.say(A, '[e5-v3b sigterm] stall here')
  const spawned = await until(() => S.log.find((e) => e.what === 'native-spawned' && e.sessionId === A), { timeoutMs: 60_000, what: 'native-spawned' })
  writeFileSync(join(h.resultsDir, 'stalled.json'), JSON.stringify({ sessionId: A, nativePid: spawned.nativePid, idleSessionId: B, idleNativePid: idleNative?.nativePid ?? null, dshPid: process.pid, at: Date.now() }) + '\n')
  h.check('第二进程：B 的原生闲着、A 停在采样里', idleNative !== undefined, { A, B })
  await h.sleep(280_000)
}
