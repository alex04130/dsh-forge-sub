// kpi-identity-peer：在不装探针插件的第二个 DSH 进程里跑（kpi-identity 经 h.startProcess 起它）。
// 同样的 kimi-coding 设置（地址指向主进程里的假上游，同一沙箱的回环）：列目录，再在 kimi-coding 上跑一轮。这是「之前」。
import { turnOn, catalogSnapshot, briefEvent } from './kpi-lib.mjs'

export const meta = { id: 'kpi-identity-peer', item: 'k-builtin-untouched', title: '没装探针的进程里 kimi-coding 的目录与一轮', timeoutMs: 60_000 }

export async function run(h) {
  const out = {}
  out.catalog = await catalogSnapshot(h)
  const t = await turnOn(h, 'kimi-coding', 'k-identity: one request on the built-in route')
  out.turn = { endReason: t.endReason, events: t.events.map(briefEvent) }
  out.envSuffix = process.env.DSH_USER_AGENT_SUFFIX ?? null
  h.check('没装探针：kimi-coding 一轮正常结束', t.endReason.kind === 'completed', out.turn)
  return out
}
