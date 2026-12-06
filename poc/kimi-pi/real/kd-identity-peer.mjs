// kd-identity-peer：在不装本模块的第二个 DSH 进程里跑（kd-identity 经 h.startProcess 起它）。
// 同样的 kimi-coding 设置（地址指向主进程里的假上游，同一沙箱的回环）：列目录，再在 kimi-coding 上跑一轮。这是「之前」。
import { turnOn, catalogSnapshot, briefEvent, BUILTIN } from './real-lib.mjs'

export const meta = { id: 'kd-identity-peer', item: 'kd-builtin-untouched', title: '没装本模块的进程里 kimi-coding 的目录与一轮', timeoutMs: 60_000 }

export async function run(h) {
  const out = {}
  out.catalog = await catalogSnapshot(h)
  const t = await turnOn(h, BUILTIN, 'kd-identity: one request')
  out.turn = { endReason: t.endReason, events: t.events.map(briefEvent) }
  out.envSuffix = process.env.DSH_USER_AGENT_SUFFIX ?? null
  h.check('没装本模块：kimi-coding 一轮正常结束', t.endReason.kind === 'completed', out.turn)
  return out
}
