// kd-identity（第 12 步，4.7 表 kd-identity、kd-key-per-request、kd-models、kd-builtin-untouched）。同一个 DSH 进程里：
//   1. DSH 自带的 kimi-coding（baseURL 经路由设置改到假上游，key 在进程环境 KIMI_API_KEY 里，编的）发一次：每个请求头原样记下。
//   2. forge-kimi（真模块）：当前 key A → 一轮；setCurrent B → 一轮；同一会话 setCurrent A → 一轮。每次的头与第 1 步逐个比。
//   3. 取不到 key：在进程里包一层 ctx.credentials.resolve，让 A 的引用名回空 → 这一轮以 MISSING_CREDENTIAL 结束，上游 0 个，不换 B；
//      进程环境里的 KIMI_API_KEY 没被拿来用。之后撤掉包装、清掉 A 因「取不到」记的冷却。
//   4. 模型目录：forge-kimi 列的模型、每个模型的信息与 kimi-coding 的逐项比；选择器里的显示名。
//   5. 同一沙箱里起一个不装本模块的 DSH（同样的 kimi-coding 设置）作「之前」：kimi-coding 的目录、上游收到的头逐个比。
//   另：静态扫一遍本模块发送一侧的源码里所有提到 user-agent / identity 的地方（只作证据）。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  SANDBOX, PROFILE, ENV, MODULE_DIR, ROUTE, BUILTIN, KEYS, REFS, SECOND_DSH_PORT, KIMI_CODING_PATCH, NO_TITLE_PATCH, HERE,
  startUpstream, installRedirect, prepare, kimiWarnings, turnOn, catalogSnapshot, headerPairs, headerOf, diffHeaders, jsonDiff, maskedHeaders, normalizeBody,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-identity',
  item: '4.7 kd-identity / kd-key-per-request / kd-models / kd-builtin-untouched',
  title: '真模块：forge-kimi 经 DSH 的 pi 适配器发出的头与自带 kimi-coding 逐个比；key 跟着当前 key 走；取不到 key；模型目录；自带路由照旧',
  timeoutMs: 240_000,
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
  up.setPlan(({ keyLabel }) => ({ ok: { text: `identity ok (${keyLabel})` } }))
  const f = await prepare(h, { autoSwitch: false })
  data.envSuffix = process.env.DSH_USER_AGENT_SUFFIX ?? null

  // 本模块发送一侧的源码里提到 user-agent / identity 的每一处（证据）
  data.uaMentions = []
  for (const file of ['providers/kimi/dsh-pi.js', 'providers/kimi/adapter.js', 'providers/kimi/failures.js', 'plugin.js']) {
    readFileSync(join(MODULE_DIR, file), 'utf8').split('\n').forEach((line, i) => {
      if (/user-agent|useragent|identity|prepareHeaders/i.test(line)) data.uaMentions.push({ file, line: i + 1, text: line.trim().slice(0, 200) })
    })
  }

  // ── 目录（forge-kimi 登记着）──
  data.catalogWith = await catalogSnapshot(h)

  // ── 1. 自带 kimi-coding 发一次 ──
  const n0 = up.records.length
  const builtin = await turnOn(h, BUILTIN, 'kd-identity: one request')
  const builtinReqs = up.since(n0)
  const idRec = builtinReqs[0]
  data.builtin = { endReason: builtin.endReason, requests: builtinReqs.length, headersVerbatim: idRec === undefined ? null : maskedHeaders(idRec) }
  h.check('自带 kimi-coding 一轮正常结束，上游收到恰好一个请求，用的是进程环境里那把编的 key',
    builtin.endReason.kind === 'completed' && builtinReqs.length === 1 && headerOf(idRec, 'authorization') === `Bearer ${KEYS.BUILTIN}`, data.builtin)

  // ── 2. forge-kimi：A、B、同一会话再 A ──
  const n1 = up.records.length
  await f.setCurrent('A')
  const t1 = await turnOn(h, ROUTE, 'kd-identity: one request')
  await f.setCurrent('B')
  const t2 = await turnOn(h, ROUTE, 'kd-identity: one request')
  await f.setCurrent('A')
  const t3 = await turnOn(h, ROUTE, 'kd-identity: turn three', { sessionId: t2.sessionId })
  const forgeReqs = up.since(n1)
  data.forge = {
    turns: [t1, t2, t3].map((t) => ({ sessionId: t.sessionId, endReason: t.endReason })),
    requests: forgeReqs.map((r) => ({ n: r.n, key: r.keyLabel, headersVerbatim: maskedHeaders(r) })),
    headerDiffsVsBuiltin: forgeReqs.map((r) => { const d = diffHeaders(idRec, r); return { ...d, diffs: d.diffs.map((x) => (x.header === 'authorization' ? { header: 'authorization', a: '<BUILTIN>', b: `<${r.keyLabel}>` } : x)) } }),
    bodyDiffVsBuiltinFirst: forgeReqs[0] === undefined ? null : jsonDiff(normalizeBody(idRec.body), normalizeBody(forgeReqs[0].body)).map((d) => d.path),
  }
  h.check('d-key-per-request：三轮都正常结束，上游各收到一个请求，key 依次是 A、B、A（第 2、3 轮是同一个会话，换 key 只经 setCurrent）',
    [t1, t2, t3].every((t) => t.endReason.kind === 'completed') && JSON.stringify(forgeReqs.map((r) => r.keyLabel)) === '["A","B","A"]', data.forge.requests.map((r) => r.key))
  // 前两个请求和自带路由那一次一样是新会话的第一轮；第三个是同一会话的第二轮，正文多了第一轮的历史，content-length 自然不同
  const unexpected = data.forge.headerDiffsVsBuiltin.flatMap((d, i) => d.diffs.filter((x) => x.header !== 'authorization' && !(i === 2 && x.header === 'content-length')))
  data.forge.unexpectedHeaderDiffs = unexpected
  const names = idRec === undefined ? [] : headerPairs(idRec).map(([k]) => k.toLowerCase())
  data.headerCount = names.length
  h.check(`d-identity：forge-kimi 每个请求的头（${names.length} 个）名字、顺序与自带路由那一次相同；新会话第一轮的两个请求值也逐个相同、只差 authorization（含 user-agent、content-length）；同一会话第二轮的那个另差 content-length（正文带了上一轮的历史）`,
    unexpected.length === 0 && data.forge.headerDiffsVsBuiltin.every((d) => d.sameOrder) && data.forge.headerDiffsVsBuiltin.slice(0, 2).every((d) => d.diffs.length === 1 && d.diffs[0].header === 'authorization'),
    { unexpected, diffs: data.forge.headerDiffsVsBuiltin.map((d) => d.diffs) })
  const ua = headerOf(idRec, 'user-agent')
  h.check('d-identity：线上 user-agent 是 DSH 自己的名字 deepseek-harness/<版本> (+url) dsh-profile/<profile>，两条路由完全相同',
    typeof ua === 'string' && ua === `deepseek-harness/0.2.3-alpha.2 (+https://github.com/deepseek-ai/deepseek-harness) ${data.envSuffix}` && forgeReqs.every((r) => headerOf(r, 'user-agent') === ua), { builtin: ua, forge: forgeReqs.map((r) => headerOf(r, 'user-agent')) })
  h.note(`forge-kimi 第一个请求体与自带路由的差别（取样时刻换成占位后）：${JSON.stringify(data.forge.bodyDiffVsBuiltinFirst)}`)

  // ── 3. 取不到 key ──
  const credentials = h.service('credentials')
  const originalResolve = credentials.resolve
  const resolveCalls = []
  credentials.resolve = function (ref) { resolveCalls.push(ref); if (ref === REFS.A) return Promise.resolve(undefined); return originalResolve.call(this, ref) }
  h.defer(() => { if (credentials.resolve !== originalResolve) delete credentials.resolve })
  await f.setCurrent('A')
  const n2 = up.records.length
  const tn = await turnOn(h, ROUTE, 'kd-key-per-request: no key')
  const tn2 = await turnOn(h, ROUTE, 'kd-key-per-request: no key, next turn')
  delete credentials.resolve
  data.noKey = {
    turnEnd: tn.endReason,
    nextTurnEnd: tn2.endReason,
    upstreamRequests: up.since(n2).map((r) => r.keyLabel),
    resolveCalls: resolveCalls.filter((r) => r.startsWith('KIMI')),
    currentAfter: await f.current(),
    cooldowns: await f.cooldowns(),
    processHasKimiApiKey: typeof process.env.KIMI_API_KEY === 'string' && process.env.KIMI_API_KEY.length > 0,
  }
  await f.clearCooldown('A')
  const n3 = up.records.length
  const tr = await turnOn(h, ROUTE, 'kd-key-per-request: key back')
  data.noKey.afterRestore = { end: tr.endReason, upstream: up.since(n3).map((r) => r.keyLabel) }
  h.check('取不到 key：这一轮以 MISSING_CREDENTIAL 结束，上游 0 个请求，没换到 B，进程环境里有 KIMI_API_KEY 也没被拿来用；当前 key 仍是 A',
    tn.endReason.kind === 'error' && tn.endReason.error?.code === 'MISSING_CREDENTIAL' && data.noKey.upstreamRequests.length === 0 && data.noKey.processHasKimiApiKey && data.noKey.currentAfter === 'A', data.noKey)
  h.check('取不到 key 之后的下一轮（A 因「取不到」在冷却）：同样 MISSING_CREDENTIAL、上游 0 个、不落到 B；撤掉包装、清掉冷却后下一轮又用 A',
    tn2.endReason.kind === 'error' && tn2.endReason.error?.code === 'MISSING_CREDENTIAL' && data.noKey.cooldowns.some((c) => c.key === 'A' && c.reason === 'MISSING_CREDENTIAL')
      && tr.endReason.kind === 'completed' && JSON.stringify(data.noKey.afterRestore.upstream) === '["A"]', data.noKey)

  // ── 4. 模型目录 ──
  const cw = data.catalogWith.watch
  const strip = (info) => (info && typeof info === 'object' ? { ...info, provider: '<route>', inputModalities: '<modalities>' } : info)
  data.models = {
    builtinList: cw[BUILTIN].listModels,
    forgeList: cw[ROUTE].listModels,
    listDiffs: jsonDiff((cw[BUILTIN].listModels ?? []).map((m) => ({ id: m.id, name: m.name })), (cw[ROUTE].listModels ?? []).map((m) => ({ id: m.id, name: m.name }))),
    modalities: { builtin: (cw[BUILTIN].listModels ?? []).map((m) => m.inputModalities), forge: (cw[ROUTE].listModels ?? []).map((m) => m.inputModalities) },
    infoDiffs: Object.keys(cw[BUILTIN].modelInfos).map((id) => ({ id, diffs: jsonDiff(cw[BUILTIN].modelInfos[id], cw[ROUTE].modelInfos[id]).map((d) => d.path) })),
    infoDiffsBeyondProviderAndModalities: Object.keys(cw[BUILTIN].modelInfos).map((id) => ({ id, diffs: jsonDiff(strip(cw[BUILTIN].modelInfos[id]), strip(cw[ROUTE].modelInfos[id])) })),
    names: { builtin: { providerName: cw[BUILTIN].providerName, pickerGroupName: cw[BUILTIN].pickerGroupName }, forge: { providerName: cw[ROUTE].providerName, pickerGroupName: cw[ROUTE].pickerGroupName, inPicker: cw[ROUTE].inPicker, pickerModels: cw[ROUTE].pickerModels } },
  }
  h.check('d-models：forge-kimi 列 6 个模型，id 与名字与 kimi-coding 的逐项相同；forge-kimi 的输入模态都只有文字',
    Array.isArray(data.models.forgeList) && data.models.forgeList.length === 6 && data.models.listDiffs.length === 0 && data.models.modalities.forge.every((m) => JSON.stringify(m) === '["text"]'), data.models)
  h.check('d-models：每个模型的信息（上下文、推理档位、systemPromptUpdate、toolUpdate…）除 provider 与 inputModalities 外逐项相同',
    data.models.infoDiffsBeyondProviderAndModalities.every((d) => d.diffs.length === 0), data.models.infoDiffs)
  h.check('d-models：选择器里 forge-kimi 这一组在，显示名是「forge-kimi」，6 个模型；kimi-coding 的照旧',
    data.models.names.forge.pickerGroupName === 'forge-kimi' && data.models.names.forge.providerName === 'forge-kimi' && data.models.names.forge.inPicker && data.models.names.forge.pickerModels.length === 6, data.models.names)

  // ── 5. 不装本模块的进程（之前）──
  h.createProfile('kdnomodule', { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH] })
  let child
  const n4 = up.records.length
  try {
    child = await h.startProcess({ label: 'without-module', profile: 'kdnomodule', port: SECOND_DSH_PORT, experiments: [join(HERE, 'kd-identity-peer.mjs')], timeoutMs: 60_000 })
    await child.waitDone({ timeoutMs: 90_000 })
    data.peer = child.result('kd-identity-peer')
  } catch (error) {
    data.peer = { error: String(error?.message ?? error) }
  } finally {
    if (child !== undefined) await child.stop()
  }
  const peerReqs = up.since(n4)
  const peerRec = peerReqs[0]
  const w = cw[BUILTIN]
  const wo = data.peer?.data?.catalog?.watch?.[BUILTIN] ?? null
  const pick = (x) => (x === null ? null : { inPicker: x.inPicker, pickerGroupName: x.pickerGroupName, providerName: x.providerName, pickerModels: x.pickerModels, listModels: x.listModels, modelInfos: x.modelInfos })
  const hdiff = peerRec === undefined ? null : diffHeaders(idRec, peerRec)
  data.untouched = {
    withModule: pick(w), withoutModule: pick(wo),
    peerProviders: data.peer?.data?.catalog?.providers ?? null, peerTurn: data.peer?.data?.turn?.endReason ?? null, peerError: data.peer?.error ?? null,
    peerRequests: peerReqs.length,
    headerDiff: hdiff?.diffs ?? null, sameOrder: hdiff?.sameOrder ?? null,
    peerHeadersVerbatim: peerRec === undefined ? null : maskedHeaders(peerRec),
  }
  data.untouched.unexpectedHeaderDiffs = hdiff === null ? null : hdiff.diffs.filter((d) => !['content-length'].includes(d.header) && !(d.header === 'user-agent' && String(d.a).replace(/dsh-profile\/\S+/, '') === String(d.b).replace(/dsh-profile\/\S+/, '')))
  h.check('d-builtin-untouched：本模块在时 kimi-coding 有适配器、在选择器里、6 个模型；与不装本模块的进程相比，显示名、选择器模型、listModels、每个模型的信息逐项相同；那边没有 forge-kimi',
    w.adapterRegistered && w.inPicker && w.pickerModels.length === 6 && wo !== null && JSON.stringify(pick(w)) === JSON.stringify(pick(wo))
      && Array.isArray(data.untouched.peerProviders) && !data.untouched.peerProviders.includes(ROUTE), data.untouched)
  h.check('d-builtin-untouched：两边的 kimi-coding 一轮都正常结束、用它自己的 key；上游收到的头除 content-length 与 user-agent 末尾的 profile 名外逐个相同、顺序相同',
    data.untouched.peerTurn?.kind === 'completed' && peerReqs.length === 1 && headerOf(peerRec, 'authorization') === `Bearer ${KEYS.BUILTIN}` && data.untouched.unexpectedHeaderDiffs?.length === 0 && hdiff?.sameOrder === true,
    data.untouched)
  data.warnings = await kimiWarnings(f)
  h.check('整个实验里 describe() 没有 forge-kimi 的告警（内层拒绝计数为 0）', data.warnings.length === 0, data.warnings)
  h.evidence('kd-identity', { ...data, catalogWith: undefined, catalogWithIds: { groups: data.catalogWith.groups, providers: data.catalogWith.providers } })
  h.evidence('d-models', data.models)
  h.evidence('d-builtin-untouched', data.untouched)
}
