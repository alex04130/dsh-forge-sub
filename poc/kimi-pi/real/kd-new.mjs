// kd-new（第 12 步，4.7 表新的两行 kd-images、kd-unload；预期都是【推断】，不成立就照实记下、先停、报给主人）：真模块。
//   kd-images：会话先在 kimi-coding（模型收图）上投一条带一张图的 user 消息（图经 DSH 的附件服务存进临时 home），这一轮完成后把会话的模型换成
//     forge-kimi（只收文字），再说一句。预期：请求发出、图片在发给 forge-kimi 的请求里换成文字引用，不以 UNSUPPORTED_CONTENT 失败。记下实际。
//   kd-unload：经 DSH 的 Loader 把本模块那一行设成 disabled（卸掉）。预期：forge-kimi 不在登记的适配器与选择器里了，kimi-coding 照旧能用；
//     卸载后没有本模块的定时器或连接留着（记下 process.getActiveResourcesInfo() 与回环上假上游的连接）。正式内层的「开着的 stream 上下文」
//     不交出来，只能看 forge-kimi 的回合都结束了、到假上游的连接都关了（记下）；实例被不被回收不好直接看，记下普查（v8.queryObjects）。
import {
  SANDBOX, PROFILE, ENV, ROUTE, BUILTIN, KIMI_MODEL, MODULE_PACKAGE,
  startUpstream, installRedirect, prepare, kimiWarnings, turnOn, openSession, sayAndWait, catalogSnapshot, installedParts, liveCount, sleep, lastUserText,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-new',
  item: '4.7 kd-images / kd-unload',
  title: '真模块：历史里带图的会话换到 forge-kimi 说一句；卸掉本模块之后 forge-kimi 不在了、kimi-coding 照旧、不留定时器与连接',
  timeoutMs: 200_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
}

/** 一张 1×1 的 PNG。 */
const PNG_1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

export async function run(h) {
  const data = {}
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const f = await prepare(h, { autoSwitch: false })
  up.setPlan(({ tag, keyLabel, body }) => ({ ok: { text: `answer key=${keyLabel} tag=${tag ?? 'none'} saw=${JSON.stringify(lastUserText(body)).slice(0, 40)}` } }))

  // ── kd-images ──
  {
    const out = {}
    try {
      const [ref] = await h.service('attachments').saveImages([{ data: new Uint8Array(PNG_1x1), mediaType: 'image/png', name: 'kd-image.png' }])
      out.attachment = { mediaType: ref.mediaType, width: ref.width, height: ref.height, bytes: ref.bytes }
      const S = await openSession(h, BUILTIN)
      const before = h.lastSeq(S)
      const n0 = up.records.length
      await h.deliver(S, h.message({ content: [{ type: 'text', text: 'kd-images: here is a picture tag=img-1' }, { type: 'image', attachment: ref }] }), 'followup')
      const end1 = await h.waitTurnEnd(S, { afterSeq: before, timeoutMs: 60_000 })
      await h.waitIdle(S, { timeoutMs: 60_000 })
      const r1 = up.since(n0)
      const imagePartsOf = (rec) => (rec?.body?.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => p.type === 'image_url').length
      const textMentionsOf = (rec) => JSON.stringify(rec?.body?.messages ?? []).match(/kd-image\.png|\[image[^\]]*\]|image/gi)?.slice(0, 5) ?? []
      out.builtinTurn = { end: end1.data.reason, upstream: r1.length, imageParts: imagePartsOf(r1[0]) }
      ;(await h.agent(S)).model.select({ provider: ROUTE, model: KIMI_MODEL })
      const n1 = up.records.length
      const t2 = await sayAndWait(h, S, 'kd-images: now on forge-kimi tag=img-2')
      const r2 = up.since(n1)
      const userParts = (r2[0]?.body?.messages ?? []).filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? [{ type: 'text', text: m.content.slice(0, 300) }] : (m.content ?? []).map((p) => (p.type === 'text' ? { type: 'text', text: String(p.text).slice(0, 300) } : { type: p.type }))))
      out.forgeTurn = { end: t2.endReason, upstream: r2.length, keys: r2.map((r) => r.keyLabel), imageParts: imagePartsOf(r2[0]), textMentions: textMentionsOf(r2[0]), userParts }
    } catch (error) {
      out.error = String(error?.stack ?? error).slice(0, 1500)
    }
    data.images = out
    h.evidence('kd-images', out)
    const ok = out.forgeTurn?.end?.kind === 'completed' && out.forgeTurn.upstream === 1 && out.forgeTurn.imageParts === 0 && out.forgeTurn.end.error?.code !== 'UNSUPPORTED_CONTENT'
    h.check('kd-images（预期是【推断】）：历史里带一张图的会话换到 forge-kimi 说一句——请求发出（上游一个请求、带 A），请求里没有 image_url（图换成了文字引用），这一轮完成、不以 UNSUPPORTED_CONTENT 失败',
      ok, out)
  }

  // ── kd-unload ──
  {
    const out = {}
    const parts = await installedParts()
    const n0 = up.records.length
    const t = await turnOn(h, ROUTE, 'kd-unload: last turn before unload tag=pre-unload')
    out.beforeTurn = { end: t.endReason, upstream: up.since(n0).map((r) => r.keyLabel) }
    await sleep(300)
    out.before = {
      providers: h.service('llm').listProviders().map((p) => p.id).filter((id) => /kimi/.test(id)),
      livePiAiAdapter: liveCount(parts.PiAiAdapter),
      openUpstreamSockets: up.sockets.size,
      upstreamOpenRequests: up.records.filter((r) => r.closedAt === null).length,
      activeResources: process.getActiveResourcesInfo().reduce((m, k) => { m[k] = (m[k] ?? 0) + 1; return m }, {}),
      warnings: await kimiWarnings(f),
    }
    const loader = h.ctx.get('loader')
    const entry = [...loader.entries()].find((e) => e.options?.name === MODULE_PACKAGE)
    out.entry = entry === undefined ? null : { id: entry.id, disabledBefore: entry.disabled }
    let unloadError = null
    try { await entry.update({ disabled: true }) } catch (error) { unloadError = String(error?.message ?? error) }
    await sleep(1500)
    const snap = await catalogSnapshot(h)
    const n1 = up.records.length
    const tb = await turnOn(h, BUILTIN, 'kd-unload: kimi-coding after unload tag=post-unload')
    await sleep(300)
    out.after = {
      unloadError, disabledAfter: entry?.disabled ?? null,
      providers: h.service('llm').listProviders().map((p) => p.id).filter((id) => /kimi/.test(id)),
      forgeInPicker: snap.watch[ROUTE].inPicker, forgeRegistered: snap.watch[ROUTE].adapterRegistered,
      builtin: { inPicker: snap.watch[BUILTIN].inPicker, models: snap.watch[BUILTIN].pickerModels.length, turn: tb.endReason, upstream: up.since(n1).map((r) => r.keyLabel) },
      forgeSubscriptionService: h.ctx.get('forgeSubscription') === undefined ? 'gone' : 'still-there',
      livePiAiAdapter: liveCount(parts.PiAiAdapter),
      openUpstreamSockets: up.sockets.size,
      upstreamOpenRequests: up.records.filter((r) => r.closedAt === null).length,
      activeResources: process.getActiveResourcesInfo().reduce((m, k) => { m[k] = (m[k] ?? 0) + 1; return m }, {}),
    }
    // 再等 6 秒（undici 的 keep-alive 缺省 4 秒）再数一次：卸掉时还挂着的连接关了之后，正式内层的实例是不是就收掉了
    await sleep(6000)
    out.afterIdle = {
      livePiAiAdapter: liveCount(parts.PiAiAdapter),
      openUpstreamSockets: up.sockets.size,
      activeResources: process.getActiveResourcesInfo().reduce((m, k) => { m[k] = (m[k] ?? 0) + 1; return m }, {}),
    }
    data.unload = out
    h.evidence('kd-unload', out)
    h.check('kd-unload：卸掉之前 forge-kimi 的最后一轮完成；卸掉后 forge-kimi 不在登记的适配器里、不在选择器里，本模块的进程内服务也撤了',
      out.beforeTurn.end.kind === 'completed' && unloadError === null && !out.after.providers.includes(ROUTE) && out.after.forgeInPicker === false && out.after.forgeRegistered === false && out.after.forgeSubscriptionService === 'gone', out)
    h.check('kd-unload：kimi-coding 照旧——在选择器里、6 个模型，卸掉之后一轮正常完成、用它自己的 key',
      out.after.builtin.inPicker && out.after.builtin.models === 6 && out.after.builtin.turn.kind === 'completed' && JSON.stringify(out.after.builtin.upstream) === '["BUILTIN"]', out.after.builtin)
    h.check('kd-unload（【推断】的那一半，照实记下）：卸掉前后到假上游都没有还开着的请求；卸掉之后活着的 PiAiAdapter 个数、活动资源见证据',
      out.before.upstreamOpenRequests === 0 && out.after.upstreamOpenRequests === 0, { before: out.before, after: out.after })
    h.note(`卸载前后：活着的 PiAiAdapter ${out.before.livePiAiAdapter} → ${out.after.livePiAiAdapter} → 再过 6 秒 ${out.afterIdle.livePiAiAdapter}；到假上游的连接再过 6 秒 ${out.afterIdle.openUpstreamSockets}；到假上游的连接 ${out.before.openUpstreamSockets} → ${out.after.openUpstreamSockets}；活动资源 ${JSON.stringify(out.before.activeResources)} → ${JSON.stringify(out.after.activeResources)}`)
  }
}
