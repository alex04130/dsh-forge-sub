// kpi-identity：k-identity、k-key-per-request、k-builtin-untouched。
//   1. DSH 自带的 kimi-coding 路由（llm-pi-ai，地址经路由设置 baseURL 改到本机假上游，key 在进程环境 KIMI_API_KEY 里，假的）
//      真的发一次：假上游收到的每一个请求头原样记下。这就是「DSH 发出的 pi 的标识」实际的样子。
//   2. 探针插件登记的 forge-kimi（请求经插件自己那份 pi 库发出、每次请求由插件从两把假 key 里选）：
//      当前号 A → 一轮，换成 B → 一轮，同一会话再换回 A → 一轮；上游看到的 Authorization 跟着选的走，其余头与第 1 步逐个比。
//   3. forge-kimi 登记着的时候，kimi-coding 照样列出来、照样能用；再在同一沙箱里起一个不装探针的 DSH（同样的 kimi-coding 设置）作「之前」，
//      两边的目录、上游收到的头与请求体逐个比。
//   另：pi 那份库自己不加任何设置时报的标识（formatUserAgent()），以及漏给 key 时 pi 会不会退回进程环境里的 KIMI_API_KEY。
import {
  startUpstream, turnOn, catalogSnapshot, headerPairs, headerOf, diffHeaders, jsonDiff, probe, briefEvent,
  KIMI_CODING_PATCH, NO_TITLE_PATCH, PROBE_LINK, ENV, KEYS, KIMI_MODEL, HERE,
} from './kpi-lib.mjs'

export const meta = {
  id: 'kpi-identity',
  item: 'k-identity / k-key-per-request / k-builtin-untouched',
  title: 'DSH 自带 kimi-coding 实际发什么头；forge-kimi 经 pi 库、每次请求选 key；forge-kimi 在时 kimi-coding 照旧',
  timeoutMs: 240_000,
  profile: { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: ENV,
}

const PEER = `${HERE}/kpi-identity-peer.mjs`

export async function run(h) {
  const data = { items: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  up.setPlan(({ keyLabel }) => ({ ok: { text: `identity ok (${keyLabel})` } }))
  const control = probe()
  data.pi = await control.piInfo()
  data.envSuffix = process.env.DSH_USER_AGENT_SUFFIX ?? null

  // ── 目录：forge-kimi 登记着 ──
  data.catalogWith = await catalogSnapshot(h)
  h.evidence('catalog-with-probe', data.catalogWith)

  // ── 1. k-identity：DSH 自带 kimi-coding 发一次 ──
  const n0 = up.records.length
  const builtin = await turnOn(h, 'kimi-coding', 'k-identity: one request on the built-in route')
  const builtinReqs = up.since(n0)
  data.builtin = { endReason: builtin.endReason, requests: builtinReqs.length, events: builtin.events.map(briefEvent) }
  const idRec = builtinReqs[0]
  data.identity = idRec === undefined ? null : {
    method: idRec.method, url: idRec.url, httpVersion: idRec.httpVersion,
    headersVerbatim: headerPairs(idRec),
    userAgent: headerOf(idRec, 'user-agent'),
    authorizationIsBuiltinKey: headerOf(idRec, 'authorization') === `Bearer ${KEYS.BUILTIN}`,
    bodyKeys: Object.keys(idRec.body ?? {}),
  }
  h.evidence('k-identity-builtin-request', { headersVerbatim: data.identity?.headersVerbatim, method: idRec?.method, url: idRec?.url, body: idRec?.body })
  h.check('k-identity 自带路由一轮正常结束，假上游收到恰好一个请求', builtin.endReason.kind === 'completed' && builtinReqs.length === 1, data.builtin)
  h.check('k-identity 请求用的是进程环境里那把假 key', data.identity?.authorizationIsBuiltinKey === true, data.identity?.headersVerbatim)
  h.note(`自带 kimi-coding 线上 user-agent：${data.identity?.userAgent}`)
  h.note(`pi 库不加设置时自己报的：${data.pi.defaultUserAgent}`)
  data.identityIsPiDefault = data.identity?.userAgent === data.pi.defaultUserAgent

  // ── 2. k-key-per-request：forge-kimi ──
  control.pool.set('A', 'experiment: start on A')
  const n1 = up.records.length
  const t1 = await turnOn(h, 'forge-kimi', 'k-key-per-request: turn 1 (current A)')
  control.pool.set('B', 'experiment: switch to B between turns')
  const t2 = await turnOn(h, 'forge-kimi', 'k-key-per-request: turn 2 (current B)')
  control.pool.set('A', 'experiment: back to A')
  const t3 = await turnOn(h, 'forge-kimi', 'k-key-per-request: turn 3 (same session as turn 2, current A)', { sessionId: t2.sessionId })
  const forgeReqs = up.since(n1)
  data.forge = {
    turns: [t1, t2, t3].map((t) => ({ sessionId: t.sessionId, endReason: t.endReason })),
    requests: forgeReqs.map((r) => ({ n: r.n, key: r.keyLabel, authorization: headerOf(r, 'authorization'), userAgent: headerOf(r, 'user-agent'), outcome: r.outcome })),
    calls: control.calls.map((c) => ({ n: c.n, sessionId: c.sessionId, attempts: c.attempts.map((a) => ({ key: a.key, status: a.status, outcome: a.outcome })) })),
    headerDiffsVsBuiltin: forgeReqs.map((r) => diffHeaders(idRec, r)),
    assistantTexts: [t1, t2, t3].map((t) => t.events.filter((e) => e.type === 'assistant/message').map((e) => (e.data.message?.content ?? []).map((b) => b.text ?? '').join(''))),
  }
  h.evidence('k-key-per-request-forge-requests', forgeReqs.map((r) => ({ n: r.n, key: r.keyLabel, headersVerbatim: headerPairs(r), body: r.body })))
  h.evidence('k-key-per-request-header-diffs', data.forge.headerDiffsVsBuiltin)
  h.check('k-key-per-request 三轮都正常结束，上游各收到一个请求，key 依次是 A、B、A（同一会话的第 2、3 轮之间也换了）',
    [t1, t2, t3].every((t) => t.endReason.kind === 'completed') && JSON.stringify(forgeReqs.map((r) => r.keyLabel)) === JSON.stringify(['A', 'B', 'A']), data.forge.requests)
  const allowed = new Set(['user-agent', 'authorization', 'content-length'])
  const unexpected = data.forge.headerDiffsVsBuiltin.flatMap((d) => d.diffs.filter((x) => !allowed.has(x.header)))
  data.forge.unexpectedHeaderDiffs = unexpected
  h.check('k-key-per-request 除 user-agent、authorization、content-length 外，每个头的名字与值都与自带路由那一次相同', unexpected.length === 0, { unexpected, sameOrder: data.forge.headerDiffsVsBuiltin.map((d) => d.sameOrder) })
  h.check('k-key-per-request forge-kimi 线上的 user-agent 就是这份 pi 库不加设置时报的 formatUserAgent()', forgeReqs.every((r) => headerOf(r, 'user-agent') === data.pi.defaultUserAgent), { forge: forgeReqs.map((r) => headerOf(r, 'user-agent')), piDefault: data.pi.defaultUserAgent })

  // 漏给 key：同一个 pi 集合不带 apiKey 发，不应退回到进程环境里的 KIMI_API_KEY（DSH 进程里确有这个变量）
  const n2 = up.records.length
  data.noKey = { events: await control.sendWithoutKey(), upstreamRequests: up.since(n2).length, processHasKimiApiKey: typeof process.env.KIMI_API_KEY === 'string' }
  h.check('漏给 key：pi 报「没配置」、上游一个请求都没收到（进程环境里的 KIMI_API_KEY 没被读来用）', data.noKey.upstreamRequests === 0 && data.noKey.events.some((e) => e.type === 'error') && data.noKey.processHasKimiApiKey, data.noKey)

  // ── 3. k-builtin-untouched ──
  data.catalogWithAfter = await catalogSnapshot(h)
  h.createProfile('kpinoprobe', { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH] })
  let child
  const n3 = up.records.length
  try {
    child = await h.startProcess({ label: 'without-probe', profile: 'kpinoprobe', port: 3232, experiments: [PEER], timeoutMs: 60_000 })
    await child.waitDone({ timeoutMs: 90_000 })
    data.peer = child.result('kpi-identity-peer')
  } catch (error) {
    data.peer = { error: String(error?.message ?? error) }
  } finally {
    if (child !== undefined) await child.stop()
  }
  const peerReqs = up.since(n3)
  const peerRec = peerReqs[0]
  data.untouched = {
    withProbe: data.catalogWith.watch['kimi-coding'],
    withoutProbe: data.peer?.data?.catalog?.watch?.['kimi-coding'] ?? null,
    peerProviders: data.peer?.data?.catalog?.providers ?? null,
    peerTurn: data.peer?.data?.turn ?? null,
    peerRequests: peerReqs.length,
    headerDiff: peerRec === undefined || idRec === undefined ? null : diffHeaders(idRec, peerRec),
    bodyDiff: peerRec === undefined || idRec === undefined ? null : jsonDiff(idRec.body, peerRec.body),
  }
  h.evidence('k-builtin-untouched', { ...data.untouched, peerHeadersVerbatim: peerRec === undefined ? null : headerPairs(peerRec), peerBody: peerRec?.body ?? null })
  const w = data.untouched.withProbe
  const wo = data.untouched.withoutProbe
  h.check('k-builtin-untouched forge-kimi 在时：kimi-coding 有适配器、在模型选择器里、列出 6 个模型；forge-kimi 也在选择器里',
    w.adapterRegistered && w.inPicker && w.pickerModels.length === 6 && data.catalogWith.watch['forge-kimi'].inPicker, data.catalogWith.watch)
  h.check('k-builtin-untouched 不装探针的进程（之前）里 kimi-coding 的目录与装了探针时相同（选择器里的模型、listModels、模型信息），且那边没有 forge-kimi',
    wo !== null && JSON.stringify(w.pickerModels) === JSON.stringify(wo.pickerModels) && JSON.stringify(w.listModels) === JSON.stringify(wo.listModels) && JSON.stringify(w.modelInfo) === JSON.stringify(wo.modelInfo)
      && Array.isArray(data.untouched.peerProviders) && !data.untouched.peerProviders.includes('forge-kimi'),
    { withProbe: w, withoutProbe: wo, peerProviders: data.untouched.peerProviders })
  const hdiff = data.untouched.headerDiff?.diffs ?? null
  data.untouched.unexpectedHeaderDiffs = hdiff === null ? null : hdiff.filter((d) => !['content-length'].includes(d.header) && !(d.header === 'user-agent' && String(d.a).replace(/dsh-profile\/\S+/, '') === String(d.b).replace(/dsh-profile\/\S+/, '')))
  h.check('k-builtin-untouched 两边的 kimi-coding 一轮都正常结束；上游收到的头除 content-length 与 user-agent 末尾的 profile 名外逐个相同',
    builtin.endReason.kind === 'completed' && data.untouched.peerTurn?.endReason?.kind === 'completed' && peerReqs.length === 1 && data.untouched.unexpectedHeaderDiffs?.length === 0,
    { peerTurn: data.untouched.peerTurn, headerDiff: data.untouched.headerDiff })
  h.note(`两边请求体的差别（jsonDiff，${data.untouched.bodyDiff?.length ?? 'n/a'} 处）见 k-builtin-untouched.json`)
  return data
}
