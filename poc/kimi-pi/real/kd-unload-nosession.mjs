// kd-unload-nosession（第 12 步 kd-unload 的对照）：kd-new 里卸掉本模块之后，正式内层的 PiAiAdapter 实例过了 6 秒还活着（v8.queryObjects 先 GC 再数）。
// 这里换一个进程、一个会话都不在 forge-kimi 上跑：只经 DSH 的 llm 服务直接发一次（让实例建起来），再卸掉，看实例收不收得掉。
// 收得掉，说明 kd-new 里拉住它的是那几个在 forge-kimi 上跑过的会话（DSH 留着它们的 prepareCall / 适配器引用）【推断】；收不掉，就是插件自己留着。
import {
  SANDBOX, PROFILE, ENV, ROUTE, MODULE_PACKAGE,
  startUpstream, installRedirect, prepare, llmStreamOnce, installedParts, liveCount, settledLiveCount, sleep,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-unload-nosession',
  item: '4.7 kd-unload（对照：没有会话在 forge-kimi 上跑过）',
  title: '真模块：不经会话只经 llm 服务用过 forge-kimi，卸掉之后正式内层的实例收不收得掉',
  timeoutMs: 120_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
}

export async function run(h) {
  const data = {}
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  await prepare(h, { autoSwitch: false })
  up.setPlan(({ keyLabel }) => ({ ok: { text: `answer key=${keyLabel}` } }))
  const parts = await installedParts()
  data.before = await settledLiveCount(parts.PiAiAdapter)
  const r = await llmStreamOnce(h.service('llm'), { text: 'kd-unload-nosession tag=direct', sessionId: 'kd-unload-direct' })
  data.direct = { finish: r.finish?.kind ?? null, text: r.text }
  data.afterUse = liveCount(parts.PiAiAdapter)
  const entry = [...h.ctx.get('loader').entries()].find((e) => e.options?.name === MODULE_PACKAGE)
  await entry.update({ disabled: true })
  await sleep(1000)
  data.afterUnload = liveCount(parts.PiAiAdapter)
  await sleep(6000)
  data.afterIdle = liveCount(parts.PiAiAdapter)
  data.providers = h.service('llm').listProviders().map((p) => p.id).filter((id) => /kimi/.test(id))
  data.openUpstreamSockets = up.sockets.size
  h.evidence('kd-unload-nosession', data)
  h.check('前提：直接经 llm 服务用一次 forge-kimi，完成；之前活着的 PiAiAdapter 1 个（自带 kimi-coding 的），之后 2 个；卸掉之后 forge-kimi 不在了',
    data.direct.finish === 'stop' && data.before === 1 && data.afterUse === 2 && !data.providers.includes(ROUTE), data)
  h.note(`没有会话用过 forge-kimi：卸掉后 1 秒活着的 PiAiAdapter ${data.afterUnload} 个，再过 6 秒 ${data.afterIdle} 个；到假上游的连接 ${data.openUpstreamSockets}`)
}
