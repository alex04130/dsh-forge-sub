// kd-identity：d-identity、d-key-per-request、d-models、d-builtin-untouched。同一个 DSH 进程里：
//   1. DSH 自带的 kimi-coding（地址经路由设置 baseURL 改到假上游，key 在进程环境 KIMI_API_KEY 里，假的）发一次：每个请求头原样记下。
//   2. forge-kimi（包一层 DSH 的 PiAiAdapter，每次请求由探针从两把假 key 里选）：A → 一轮，B → 一轮，同一会话再换回 A → 一轮；
//      再关掉「只旁观的 fetch」跑一轮。每次的头与第 1 步逐个比。
//   3. 没有 key：当前号的引用名没有值 → 请求在发出之前失败、上游收不到，进程环境里的 KIMI_API_KEY 没被拿来用；
//      内层适配器的 resolveApiKey 给 undefined 时（探针自己不会这样做）pi 也不读进程环境。
//   4. 模型目录：forge-kimi 列的模型、每个模型的信息，和 kimi-coding 的逐项比；选择器里两条路由的显示名。
//   5. 在同一沙箱里起一个不装探针的 DSH（同样的 kimi-coding 设置）作「之前」：目录、上游收到的头与请求体逐个比。
//   另：静态扫一遍探针源码里所有提到 user-agent 的地方。
import { readFileSync } from 'node:fs'
import {
  startUpstream, turnOn, catalogSnapshot, headerPairs, headerOf, diffHeaders, jsonDiff, probe, briefEvent,
  KIMI_CODING_PATCH, NO_TITLE_PATCH, PROBE_LINK, PROBE_DIR, ENV, KEYS, HERE,
} from './kd-lib.mjs'

export const meta = {
  id: 'kd-identity',
  item: 'd-identity / d-key-per-request / d-models / d-builtin-untouched',
  title: 'forge-kimi 经 DSH 的 pi 适配器发出的头与自带 kimi-coding 逐个比；每次请求选 key；模型目录；forge-kimi 在时 kimi-coding 照旧',
  timeoutMs: 240_000,
  profile: { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: ENV,
}

const PEER = `${HERE}/kd-identity-peer.mjs`

export async function run(h) {
  const data = {}
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  up.setPlan(({ keyLabel }) => ({ ok: { text: `identity ok (${keyLabel})` } }))
  const control = probe()
  data.envSuffix = process.env.DSH_USER_AGENT_SUFFIX ?? null
  data.config = { autoSwitch: control.config.autoSwitch, observeFetch: control.config.observeFetch, retryPolicy: control.config.retryPolicy }

  // 探针源码里提到 user-agent 的每一处（应当只有自查里「读」的那几处，没有一处「写」）
  data.uaMentions = []
  for (const file of ['route.js', 'plugin.js', 'package.json', 'cordis.patch.yml']) {
    readFileSync(`${PROBE_DIR}/${file}`, 'utf8').split('\n').forEach((line, i) => {
      if (/user-agent|useragent|identity/i.test(line)) data.uaMentions.push({ file, line: i + 1, text: line.trim().slice(0, 200) })
    })
  }

  // ── 目录（forge-kimi 登记着）──
  data.catalogWith = await catalogSnapshot(h)
  h.evidence('catalog-with-probe', data.catalogWith)

  // ── 1. 自带 kimi-coding 发一次 ──
  const n0 = up.records.length
  const builtin = await turnOn(h, 'kimi-coding', 'd-identity: one request')
  const builtinReqs = up.since(n0)
  const idRec = builtinReqs[0]
  data.builtin = { endReason: builtin.endReason, requests: builtinReqs.length, headersVerbatim: idRec === undefined ? null : headerPairs(idRec), body: idRec?.body ?? null }
  h.evidence('builtin-request', data.builtin)
  h.check('自带 kimi-coding 一轮正常结束，上游收到恰好一个请求，用的是进程环境里那把假 key',
    builtin.endReason.kind === 'completed' && builtinReqs.length === 1 && headerOf(idRec, 'authorization') === `Bearer ${KEYS.BUILTIN}`, data.builtin.headersVerbatim)

  // ── 2. forge-kimi：A、B、同一会话再 A；再关掉旁观 fetch 跑一轮 ──
  control.pool.set('A', 'experiment: start on A')
  const n1 = up.records.length
  const t1 = await turnOn(h, 'forge-kimi', 'd-identity: one request')
  control.pool.set('B', 'experiment: switch to B between turns')
  const t2 = await turnOn(h, 'forge-kimi', 'd-identity: one request')
  control.pool.set('A', 'experiment: back to A (same session)')
  const t3 = await turnOn(h, 'forge-kimi', 'd-identity: turn three', { sessionId: t2.sessionId })
  control.configure({ observeFetch: false })
  const t4 = await turnOn(h, 'forge-kimi', 'd-identity: one request')
  control.configure({ observeFetch: true })
  const forgeReqs = up.since(n1)
  data.forge = {
    turns: [t1, t2, t3, t4].map((t) => ({ sessionId: t.sessionId, endReason: t.endReason })),
    requests: forgeReqs.map((r) => ({ n: r.n, key: r.keyLabel, headersVerbatim: headerPairs(r) })),
    calls: control.calls.map((c) => ({ n: c.n, sessionId: c.sessionId, attempts: c.attempts.map((a) => ({ key: a.key, observed: a.observed, outcome: a.outcome })) })),
    headerDiffsVsBuiltin: forgeReqs.map((r) => diffHeaders(idRec, r)),
    bodyDiffVsBuiltinFirst: forgeReqs[0] === undefined ? null : jsonDiff(idRec.body, forgeReqs[0].body),
  }
  h.evidence('forge-requests', data.forge)
  h.check('d-key-per-request：四轮都正常结束，上游各收到一个请求，key 依次是 A、B、A（第 2、3 轮是同一个会话）、A',
    [t1, t2, t3, t4].every((t) => t.endReason.kind === 'completed') && JSON.stringify(forgeReqs.map((r) => r.keyLabel)) === JSON.stringify(['A', 'B', 'A', 'A']), data.forge.requests.map((r) => r.key))
  const allowed = new Set(['authorization', 'content-length'])
  const unexpected = data.forge.headerDiffsVsBuiltin.flatMap((d) => d.diffs.filter((x) => !allowed.has(x.header)))
  data.forge.unexpectedHeaderDiffs = unexpected
  h.check('d-identity：除 authorization、content-length 外，forge-kimi 每个请求的头名字、值、顺序都与自带路由那一次相同（含 user-agent，含关掉旁观 fetch 的那一轮）',
    unexpected.length === 0 && data.forge.headerDiffsVsBuiltin.every((d) => d.sameOrder), { unexpected, diffs: data.forge.headerDiffsVsBuiltin.map((d) => d.diffs) })
  const ua = headerOf(idRec, 'user-agent')
  h.check('d-identity：线上 user-agent 是 DSH 自己的名字 deepseek-harness/<版本> (+url) dsh-profile/seams，两条路由完全相同',
    typeof ua === 'string' && ua === `deepseek-harness/0.2.3-alpha.2 (+https://github.com/deepseek-ai/deepseek-harness) ${data.envSuffix}` && forgeReqs.every((r) => headerOf(r, 'user-agent') === ua), { builtin: ua, forge: forgeReqs.map((r) => headerOf(r, 'user-agent')) })
  h.check('d-identity：探针源码里没有一处写 user-agent 或 identity（提到的地方都只是注释或自查里读头）',
    data.uaMentions.every((m) => /^\s*(\/\/|\*|\/\*|#)/.test(m.text) || /headers\.get\('user-agent'\)|seen\.userAgent|startsWith\('deepseek-harness\/'\)|"description"/.test(m.text)), data.uaMentions)

  // ── 3. 没有 key ──
  control.configure({ keys: [{ id: 'A', ref: 'FORGE_KIMI_KEY_MISSING' }, { id: 'B', ref: 'FORGE_KIMI_KEY_B' }] })
  control.pool.set('A', 'experiment: current A has no value')
  const n2 = up.records.length
  const callsBefore = control.calls.length
  const tn = await turnOn(h, 'forge-kimi', 'd-key-per-request: no key')
  let listWithoutKey
  try { listWithoutKey = (await h.service('llm').listModels('forge-kimi')).map((m) => m.id) } catch (error) { listWithoutKey = { error: String(error?.message ?? error) } }
  control.configure({ keys: [{ id: 'A', ref: 'FORGE_KIMI_KEY_A' }, { id: 'B', ref: 'FORGE_KIMI_KEY_B' }] })
  data.noKey = {
    turnEnd: tn.endReason,
    upstreamRequests: up.since(n2).length,
    attempts: control.calls.slice(callsBefore).flatMap((c) => c.attempts.map((a) => ({ key: a.key, outcome: a.outcome, thrown: a.thrown }))),
    currentAfter: control.pool.current(),
    listModelsWithoutKey: listWithoutKey,
    processHasKimiApiKey: typeof process.env.KIMI_API_KEY === 'string' && process.env.KIMI_API_KEY.length > 0,
  }
  const n3 = up.records.length
  data.noKey.innerResolveApiKeyUndefined = { received: await control.innerWithoutKey(), upstreamRequests: up.since(n3).length }
  h.evidence('no-key', data.noKey)
  h.check('没有 key：这一轮以 MISSING_CREDENTIAL 结束，上游 0 个请求，没换到 B，进程环境里确有 KIMI_API_KEY 也没被拿来用；当前号没有 key 时 forge-kimi 不列模型',
    tn.endReason.kind === 'error' && tn.endReason.error?.code === 'MISSING_CREDENTIAL' && data.noKey.upstreamRequests === 0 && data.noKey.attempts.length === 1 && data.noKey.processHasKimiApiKey
      && Array.isArray(listWithoutKey) && listWithoutKey.length === 0, data.noKey)
  const inner = data.noKey.innerResolveApiKeyUndefined
  h.check('内层 resolveApiKey 给 undefined：pi 回「Provider is not configured: forge-kimi」，上游 0 个请求（空环境查询挡住了进程环境里的 KIMI_API_KEY）',
    inner.upstreamRequests === 0 && inner.received.some((c) => c.type === 'finish' && /Provider is not configured: forge-kimi/.test(c.reason?.failure?.message ?? '')), inner)

  // ── 4. 模型目录 ──
  const cw = data.catalogWith.watch
  const strip = (info) => (info && typeof info === 'object' ? { ...info, provider: '<route>' } : info)
  data.models = {
    builtinList: cw['kimi-coding'].listModels,
    forgeList: cw['forge-kimi'].listModels,
    listEqual: JSON.stringify(cw['kimi-coding'].listModels) === JSON.stringify(cw['forge-kimi'].listModels),
    infoDiffs: Object.keys(cw['kimi-coding'].modelInfos).map((id) => ({ id, diffs: jsonDiff(strip(cw['kimi-coding'].modelInfos[id]), strip(cw['forge-kimi'].modelInfos[id])) })),
    names: { builtin: { providerName: cw['kimi-coding'].providerName, pickerGroupName: cw['kimi-coding'].pickerGroupName }, forge: { providerName: cw['forge-kimi'].providerName, pickerGroupName: cw['forge-kimi'].pickerGroupName } },
    forgeInfoKimiForCoding: cw['forge-kimi'].modelInfos['kimi-for-coding'],
  }
  h.evidence('d-models', data.models)
  h.check('d-models：forge-kimi 列的模型（id、名字、输入模态）与 kimi-coding 的逐项相同，6 个', data.models.listEqual && Array.isArray(data.models.forgeList) && data.models.forgeList.length === 6, { builtin: data.models.builtinList, forge: data.models.forgeList })
  h.check('d-models：每个模型的信息（上下文、推理档位、systemPromptUpdate、toolUpdate…）除 provider 外逐项相同', data.models.infoDiffs.every((d) => d.diffs.length === 0), data.models.infoDiffs)
  h.check('d-models：选择器里 forge-kimi 的显示名是「forge-kimi」，kimi-coding 的照旧', data.models.names.forge.pickerGroupName === 'forge-kimi' && data.models.names.forge.providerName === 'forge-kimi', data.models.names)

  // ── 5. 不装探针的进程（之前）──
  data.catalogAfter = await catalogSnapshot(h)
  h.createProfile('kdnoprobe', { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH] })
  let child
  const n4 = up.records.length
  try {
    child = await h.startProcess({ label: 'without-probe', profile: 'kdnoprobe', port: 3232, experiments: [PEER], timeoutMs: 60_000 })
    await child.waitDone({ timeoutMs: 90_000 })
    data.peer = child.result('kd-identity-peer')
  } catch (error) {
    data.peer = { error: String(error?.message ?? error) }
  } finally {
    if (child !== undefined) await child.stop()
  }
  const peerReqs = up.since(n4)
  const peerRec = peerReqs[0]
  const w = cw['kimi-coding']
  const wo = data.peer?.data?.catalog?.watch?.['kimi-coding'] ?? null
  data.untouched = {
    withProbe: w,
    withoutProbe: wo,
    peerProviders: data.peer?.data?.catalog?.providers ?? null,
    peerTurn: data.peer?.data?.turn ?? null,
    peerRequests: peerReqs.length,
    headerDiff: peerRec === undefined ? null : diffHeaders(idRec, peerRec),
    bodyDiff: peerRec === undefined ? null : jsonDiff(idRec.body, peerRec.body),
    peerHeadersVerbatim: peerRec === undefined ? null : headerPairs(peerRec),
  }
  h.evidence('d-builtin-untouched', data.untouched)
  const pick = (x) => (x === null ? null : { inPicker: x.inPicker, pickerGroupName: x.pickerGroupName, providerName: x.providerName, pickerModels: x.pickerModels, listModels: x.listModels, modelInfos: x.modelInfos })
  h.check('d-builtin-untouched：forge-kimi 在时 kimi-coding 有适配器、在选择器里、6 个模型；与不装探针的进程相比，显示名、选择器模型、listModels、每个模型的信息逐项相同；那边没有 forge-kimi',
    w.adapterRegistered && w.inPicker && w.pickerModels.length === 6 && wo !== null && JSON.stringify(pick(w)) === JSON.stringify(pick(wo))
      && Array.isArray(data.untouched.peerProviders) && !data.untouched.peerProviders.includes('forge-kimi'), { withProbe: pick(w), withoutProbe: pick(wo) })
  const hdiff = data.untouched.headerDiff?.diffs ?? null
  data.untouched.unexpectedHeaderDiffs = hdiff === null ? null : hdiff.filter((d) => !['content-length'].includes(d.header) && !(d.header === 'user-agent' && String(d.a).replace(/dsh-profile\/\S+/, '') === String(d.b).replace(/dsh-profile\/\S+/, '')))
  h.check('d-builtin-untouched：两边的 kimi-coding 一轮都正常结束、用它自己的 key；上游收到的头除 content-length 与 user-agent 末尾的 profile 名外逐个相同',
    data.untouched.peerTurn?.endReason?.kind === 'completed' && peerReqs.length === 1 && headerOf(peerRec, 'authorization') === `Bearer ${KEYS.BUILTIN}` && data.untouched.unexpectedHeaderDiffs?.length === 0,
    { peerTurn: data.untouched.peerTurn, headerDiff: data.untouched.headerDiff })
  h.note(`两边 kimi-coding 请求体的差别（jsonDiff）：${JSON.stringify((data.untouched.bodyDiff ?? []).map((d) => d.path))}`)
  return data
}
