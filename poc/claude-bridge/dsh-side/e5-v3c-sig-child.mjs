// e5-v3c-sig-child：e5-v3c 的关机一段在第二个 DSH 进程里跑的部分。建一个 standard、一个 ptc 顶层会话，各在 e5-plug 上
// 跑完一回合（夹具直接回答），写 ready.json，然后一直等着被 SIGTERM。主进程读夹具插件记下的 session/disposed。
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const meta = { id: 'e5-v3c-sig-child', item: 'E5/V3c', title: 'E5 V3c 关机段（第二进程）', timeoutMs: 300_000 }

export async function run(h) {
  globalThis.__e5route.plan.__answerAll = true
  const out = {}
  for (const preset of ['standard', 'ptc']) {
    const S = (await h.createSession({ preset, cwd: h.layout.work })).sessionId
    ;(await h.agent(S)).model.select({ provider: 'e5-plug', model: 'plug' })
    const before = h.lastSeq(S)
    await h.say(S, `[e5-v3c shutdown ${preset}] one answer`)
    await h.waitTurnEnd(S, { afterSeq: before, timeoutMs: 30_000 })
    out[preset] = S
  }
  writeFileSync(join(h.resultsDir, 'ready.json'), JSON.stringify(out) + '\n')
  h.check('第二进程：两个顶层会话都跑完一回合', true, out)
  await h.sleep(280_000)
}
