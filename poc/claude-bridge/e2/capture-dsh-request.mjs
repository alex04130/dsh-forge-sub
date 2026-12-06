// E2 附带：在接缝小样里录下 DSH 自己第一次主请求的样子（system、工具表、消息），给 E2 量「桥的前缀」用。
// 用接缝小样的假路由 seams-fake，不起 claude、不联网。由 e2/run-capture.mjs 复制到临时目录后交给接缝小样的 run.mjs 跑
// （接缝小样的沙箱看不见主人的 DSH 目录，所以不能从这里直接跑）。
//
// 录下的东西只留在临时目录：DSH 的系统提示与工具说明不进本仓库（e2/run-capture.mjs 只把大小、条数、摘要抄出来）。
import { homedir } from 'node:os'
import { join } from 'node:path'

export const meta = {
  id: 'e2-capture-dsh-request',
  title: 'E2 附带：DSH 第一次主请求的 system、工具表与消息（standard、ptc 两个预设）',
  timeoutMs: 120_000,
  // 主人 HOME 下厂商 CLI 的登录目录再盖一层（只盖存在的；DSH 的 HOME 本来就在运行目录里，这只是保险）
  sandbox: { tmpfs: ['.claude', '.codex', '.gemini', '.config/anthropic'].map((d) => join(homedir(), d)) },
}

export async function run(h) {
  const out = {}
  for (const preset of ['standard', 'ptc']) {
    let sessionId
    try {
      ({ sessionId } = await h.createSession({ preset, cwd: h.layout.work }))
    } catch (e) {
      out[preset] = { error: String(e?.message ?? e) }
      continue
    }
    h.fake.script(sessionId, [{ text: 'ok' }])
    const before = h.lastSeq(sessionId)
    await h.say(sessionId, 'Say ok.')
    const end = await h.waitTurnEnd(sessionId, { afterSeq: before, timeoutMs: 60_000 })
    h.check(`${preset}：回合正常结束`, end.data?.reason?.kind === 'completed', end.data)
    const main = h.fake.requests({ sessionId }).filter((r) => !r.purpose)
    const first = main[0]
    h.check(`${preset}：录到主请求`, Boolean(first), { mainRequests: main.length })
    if (!first) continue
    out[preset] = {
      model: first.model,
      reasoningEffort: first.reasoningEffort,
      maxTokens: first.maxTokens,
      system: first.system,
      messages: first.messages,
      tools: first.tools,
    }
  }
  h.evidence('dsh-first-request', out)
}
