// kr-one：r-one-instance、r-catalog、r-context-lost，外加探针载入自查在 DSH 进程里跑一遍。
// 两个池：forge-kimi（A、B，另有没有值的 M）与 forge-kimi-p2（C、D），各登记一条路由。0 次重试，自动切换关着。
//   O  12 轮（8 轮依次 + 4 轮同时），四个会话各选一把 key：每个池的内层 PiAiAdapter 只建一次；每轮的上游 key 是它选的那把；
//      key 的值每次尝试都经 DSH 的凭据服务现取（数 resolve 调用；中途经凭据服务把 A 的值换成 A2，下一轮带的就是 A2，撤掉后又回到 A）。
//   C  listModels / resolveModel 经同一个内层实例（目录上下文）：当前号有值时列 6 个、与 kimi-coding 逐项相同；当前号是没有值的 M 时不列；实例仍只建过一次。
//   L  在任何上下文之外直接调内层：stream()、listModels() 在发出前以 NO_REQUEST_CONTEXT 失败（进程环境里有 KIMI_API_KEY 也不用）；
//      绕过 resolveApiKey 直接调 profile 里的 pi 提供方并塞一把 key：旁观 fetch 拒绝发出（没有上下文 / 上下文已结束 / 目录上下文 / key 不是上下文选的）；
//      上下文里没有 key → MISSING_CREDENTIAL；别的池的上下文 → CONTEXT_MISMATCH；外层「忘了」进上下文时，DSH 的这一轮以 NO_REQUEST_CONTEXT 结束、上游 0 个请求。
import {
  startUpstream, probe, openSession, sayAndWait, catalogSnapshot,
  KIMI_CODING_PATCH, NO_TITLE_PATCH, PROBE_LINK, env, TWO_POOLS, KEYS, KIMI_MODEL,
} from './kr-lib.mjs'

export const meta = {
  id: 'kr-one',
  item: 'r-one-instance / r-catalog / r-context-lost',
  title: '一个池一个内层 PiAiAdapter：只建一次、key 的值每次现取；目录经同一个实例；上下文之外的调用发不出去',
  timeoutMs: 240_000,
  profile: { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: env({ retry: 'zero', autoSwitch: false, pools: TWO_POOLS }),
}

const drain = async (iterable) => {
  const chunks = []
  let thrown = null
  try { for await (const c of iterable) chunks.push(c) } catch (error) { thrown = { code: error?.code ?? null, message: String(error?.message ?? error) } }
  return { thrown, types: chunks.map((c) => c.type), finish: chunks.find((c) => c.type === 'finish')?.reason ?? null }
}
const drainPi = async (events) => {
  const out = []
  for await (const e of events) out.push(e)
  const last = out.at(-1)
  return { types: out.map((e) => e.type), stopReason: last?.error?.stopReason ?? last?.message?.stopReason ?? null, errorMessage: last?.error?.errorMessage ?? null }
}

export async function run(h) {
  const data = { one: {}, catalog: {}, lost: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const control = probe()
  const P1 = control.pool('forge-kimi')
  const P2 = control.pool('forge-kimi-p2')
  const credentials = h.service('credentials')
  up.setPlan(({ tag, keyLabel }) => ({ ok: { text: `answer tag=${tag} key=${keyLabel}` } }))
  data.process = { node: process.version, execArgv: process.execArgv, nodeOptions: process.env.NODE_OPTIONS ?? null }
  data.atStart = control.innerStats()

  // ── S：载入自查在 DSH 进程里 ──
  const sc = await control.selfCheck()
  h.evidence('self-check', sc)
  h.check('S 载入自查（罐头 fetch，不联网）S1–S4 都过：上下文里一次完整 stream、上下文外发不出、两个上下文并发各拿各的 key 与观察、目录上下文列模型', sc.ok === true, sc)

  // 数凭据服务的 resolve（在服务实例上盖一层，实验结束撤掉）
  const resolveCalls = []
  const originalResolve = credentials.resolve
  credentials.resolve = function (ref) { resolveCalls.push({ ref, at: Date.now() }); return originalResolve.call(this, ref) }
  h.defer(() => { delete credentials.resolve })

  // ── O：四个会话，各选一把 key ──
  const choice = new Map()
  control.configure({ chooseKey: (o) => choice.get(o.sessionId) })
  const sessions = {}
  for (const [want, route] of [['A', 'forge-kimi'], ['B', 'forge-kimi'], ['C', 'forge-kimi-p2'], ['D', 'forge-kimi-p2']]) {
    const S = await openSession(h, route)
    choice.set(S, want)
    sessions[want] = { sessionId: S, route }
  }
  const turns = []
  const resolveBefore = resolveCalls.length
  const n0 = up.records.length
  const callsBefore = control.calls.length
  let k = 0
  for (const want of ['A', 'B', 'A', 'B', 'C', 'D', 'C', 'D']) {
    const t = await sayAndWait(h, sessions[want].sessionId, `r-one sequential tag=one-${++k} want=${want}`)
    turns.push({ tag: `one-${k}`, want, end: t.endReason.kind, text: t.text })
  }
  const parallel = await Promise.all(['A', 'B', 'C', 'D'].map((want) => {
    const tag = `one-par-${want}`
    return sayAndWait(h, sessions[want].sessionId, `r-one parallel tag=${tag} want=${want}`).then((t) => ({ tag, want, end: t.endReason.kind, text: t.text }))
  }))
  turns.push(...parallel)
  const reqs = up.since(n0)
  const attempts = control.calls.slice(callsBefore).flatMap((c) => c.attempts.map((a) => ({ call: c.n, pool: c.pool, chosen: c.chosen, key: a.key, instanceSerial: a.instanceSerial, contextId: a.contextId, outcome: a.outcome, fetches: a.fetches.length })))
  data.one.turns = turns
  data.one.upstream = reqs.map((r) => ({ n: r.n, tag: r.tag, want: r.want, key: r.keyLabel, outcome: r.outcome }))
  data.one.attempts = attempts
  data.one.credentialResolves = resolveCalls.slice(resolveBefore).map((c) => c.ref)
  data.one.innerStats = control.innerStats()
  data.one.perRequestStats = control.perRequestStats
  const serials = (pool) => [...new Set(attempts.filter((a) => a.pool === pool).map((a) => a.instanceSerial))]
  data.one.serials = { 'forge-kimi': serials('forge-kimi'), 'forge-kimi-p2': serials('forge-kimi-p2') }
  h.evidence('one-instance', data.one)
  h.check('O 12 轮都正常结束，每个会话收到的是自己那一轮的回答（tag 对得上）',
    turns.length === 12 && turns.every((t) => t.end === 'completed' && t.text.includes(`tag=${t.tag} `)), turns)
  h.check('O 上游 12 个请求，每个带的正是它那一轮选的 key（A/B 走 forge-kimi，C/D 走 forge-kimi-p2）',
    reqs.length === 12 && reqs.every((r) => r.keyLabel === r.want), data.one.upstream)
  h.check('O 每个池的内层 PiAiAdapter 只建了一次（forge-kimi 1、forge-kimi-p2 1），12 次尝试用的都是本池那一个实例，两个池的实例不同；没有按请求建的',
    data.one.innerStats['forge-kimi'].constructions === 1 && data.one.innerStats['forge-kimi-p2'].constructions === 1
      && data.one.serials['forge-kimi'].length === 1 && data.one.serials['forge-kimi-p2'].length === 1
      && data.one.serials['forge-kimi'][0] !== data.one.serials['forge-kimi-p2'][0] && control.perRequestStats.constructions === 0,
    { innerStats: data.one.innerStats, serials: data.one.serials, perRequestStats: control.perRequestStats })
  const expectRefs = turns.map((t) => `FORGE_KIMI_KEY_${t.want}`).sort()
  h.check('O key 的值每次尝试都经 DSH 的凭据服务现取：12 轮，凭据服务的 resolve 被调 12 次，引用名正是各轮选的那把',
    JSON.stringify([...data.one.credentialResolves].sort()) === JSON.stringify(expectRefs), { resolves: data.one.credentialResolves, expect: expectRefs })

  // 中途换值：经凭据服务把 A 的值换成 A2，下一轮带 A2；撤掉后回到环境里的 A
  const rot = {}
  const rotBefore = { constructions: P1.inner.stats.constructions, n: up.records.length }
  await credentials.set('FORGE_KIMI_KEY_A', KEYS.A2)
  const r1 = await sayAndWait(h, sessions.A.sessionId, 'r-one rotate tag=rot-1 want=A')
  await credentials.unset('FORGE_KIMI_KEY_A')
  const r2 = await sayAndWait(h, sessions.A.sessionId, 'r-one rotate tag=rot-2 want=A')
  rot.upstream = up.since(rotBefore.n).map((r) => ({ tag: r.tag, key: r.keyLabel }))
  rot.ends = [r1.endReason.kind, r2.endReason.kind]
  rot.constructions = { before: rotBefore.constructions, after: P1.inner.stats.constructions }
  data.one.rotation = rot
  h.evidence('key-rotation', rot)
  h.check('O 两轮之间经凭据服务换了 A 的值：下一轮上游收到的是新值（A2），撤掉后再下一轮又是原值（A）；内层实例没有重建',
    JSON.stringify(rot.upstream) === JSON.stringify([{ tag: 'rot-1', key: 'A2' }, { tag: 'rot-2', key: 'A' }]) && rot.ends.every((e) => e === 'completed') && rot.constructions.after === rot.constructions.before && rot.constructions.after === 1, rot)

  // ── C：目录经同一个实例 ──
  control.configure({ chooseKey: undefined })
  P1.state.set('A', 'kr-one catalog')
  const llm = h.service('llm')
  const statsBeforeCatalog = { ...P1.inner.stats }
  const snapWithKey = await catalogSnapshot(h, ['kimi-coding', 'forge-kimi', 'forge-kimi-p2'])
  P1.state.set('M', 'kr-one catalog: current key has no value')
  let listMissing
  try { listMissing = (await llm.listModels('forge-kimi')).map((m) => m.id) } catch (error) { listMissing = { error: String(error?.message ?? error) } }
  let infoMissing
  try { infoMissing = await llm.resolveModelInfo('forge-kimi', KIMI_MODEL) } catch (error) { infoMissing = { error: String(error?.message ?? error) } }
  const directMissing = await control.adapters.get('forge-kimi').listModels('forge-kimi')
  P1.state.set('A', 'kr-one catalog done')
  const directWithKey = await control.adapters.get('forge-kimi').listModels('forge-kimi')
  const strip = (info) => (info && typeof info === 'object' ? { ...info, provider: '<route>' } : info)
  const kc = snapWithKey.watch['kimi-coding']
  const fk = snapWithKey.watch['forge-kimi']
  data.catalog = {
    withKey: { kimiCoding: kc.listModels, forgeKimi: fk.listModels, forgeKimiP2: snapWithKey.watch['forge-kimi-p2'].listModels, inPicker: { forgeKimi: fk.inPicker, p2: snapWithKey.watch['forge-kimi-p2'].inPicker } },
    modelInfoDiffs: Object.keys(kc.modelInfos ?? {}).filter((id) => JSON.stringify(strip(kc.modelInfos[id])) !== JSON.stringify(strip(fk.modelInfos?.[id]))),
    missing: { llmListModels: listMissing, directListModels: directMissing.map((m) => m.id), resolveModelInfo: infoMissing },
    directWithKey: directWithKey.map((m) => m.id),
    innerStatsDelta: Object.fromEntries(Object.entries(P1.inner.stats).filter(([k, v]) => typeof v === 'number').map(([k, v]) => [k, v - statsBeforeCatalog[k]])),
    constructions: P1.inner.stats.constructions,
  }
  h.evidence('catalog', { ...data.catalog, snapshot: snapWithKey })
  const ids = (list) => (Array.isArray(list) ? list.map((m) => m.id) : list)
  h.check('C 当前号有值：forge-kimi 经池里那一个内层实例列出 6 个模型，id 与 kimi-coding 相同；每个模型的信息除 provider 外逐项相同；两条 forge 路由都在选择器里',
    Array.isArray(fk.listModels) && fk.listModels.length === 6 && JSON.stringify(ids(fk.listModels)) === JSON.stringify(ids(kc.listModels)) && data.catalog.modelInfoDiffs.length === 0 && fk.inPicker === true, data.catalog)
  h.check('C 当前号是没有值的 M：不列模型（DSH 的 listModels 与外层的都回 []），resolveModel 照样给出模型信息',
    Array.isArray(listMissing) && listMissing.length === 0 && directMissing.length === 0 && infoMissing?.id === KIMI_MODEL && data.catalog.directWithKey.length === 6, data.catalog.missing)
  h.check('C 目录调用都经同一个内层实例：前后实例只建过 1 次；目录里的 resolveApiKey 都在上下文里、都返回了 key（没有一次抛错）',
    data.catalog.constructions === 1 && data.catalog.innerStatsDelta.resolveCalls > 0 && data.catalog.innerStatsDelta.resolveCalls === data.catalog.innerStatsDelta.resolveReturnedString, data.catalog.innerStatsDelta)

  // ── L：上下文之外 ──
  const lost = {}
  lost.kimiApiKeyInProcessEnv = typeof process.env.KIMI_API_KEY === 'string' && process.env.KIMI_API_KEY.length > 0
  const inner = P1.inner.getInstance()
  const request = (text) => ({ provider: 'forge-kimi', model: KIMI_MODEL, messages: [{ role: 'user', content: [{ type: 'text', text }] }] })
  const tryCase = async (name, fn) => {
    const nBefore = up.records.length
    const statsBefore = JSON.parse(JSON.stringify(P1.inner.stats))
    const result = await fn()
    lost[name] = { result, upstream: up.since(nBefore).map((r) => ({ tag: r.tag, key: r.keyLabel })), resolveThrew: diffBag(statsBefore.resolveThrew, P1.inner.stats.resolveThrew), fetchRefused: diffBag(statsBefore.fetchRefused, P1.inner.stats.fetchRefused) }
    return lost[name]
  }
  const L1 = await tryCase('L1-stream-outside', () => drain(inner.stream(request('tag=lost-1'))))
  h.check('L1 在任何上下文之外直接迭代内层 stream()：发出前抛 NO_REQUEST_CONTEXT，上游 0 个请求（进程环境里有 KIMI_API_KEY 也没被用）',
    L1.result.thrown?.code === 'NO_REQUEST_CONTEXT' && L1.upstream.length === 0 && lost.kimiApiKeyInProcessEnv, L1)
  const L1b = await tryCase('L1b-created-inside-iterated-outside', () => {
    const c = P1.inner.newContext({ kind: 'stream', keyId: 'A', apiKey: KEYS.A })
    const it = P1.inner.run(c, () => inner.stream(request('tag=lost-1b'))) // 在上下文里建，在外面迭代
    return drain(it)
  })
  h.check('L1b 在上下文里建的 stream()、在上下文之外迭代：同样 NO_REQUEST_CONTEXT、上游 0 个（建的时候在哪不算，调 next() 的时候在哪才算）',
    L1b.result.thrown?.code === 'NO_REQUEST_CONTEXT' && L1b.upstream.length === 0, L1b)
  const L2 = await tryCase('L2-listModels-outside', async () => {
    try { return { models: (await inner.listModels('forge-kimi')).length } } catch (error) { return { thrown: error?.code ?? String(error) } }
  })
  h.check('L2 上下文之外调内层 listModels：抛 NO_REQUEST_CONTEXT，不是空列表、不是别的 key', L2.result.thrown === 'NO_REQUEST_CONTEXT', L2)
  const piProvider = P1.inner.profileProvider()
  const piModel = piProvider.getModels().find((m) => m.id === KIMI_MODEL)
  const piContext = (tag) => ({ messages: [{ role: 'user', content: `tag=${tag}`, timestamp: Date.now() }] })
  const L3 = await tryCase('L3-provider-direct-no-context', () => drainPi(piProvider.streamSimple(piModel, piContext('lost-3'), { apiKey: KEYS.STRAY, maxRetries: 0 })))
  h.check('L3 绕过 resolveApiKey、在上下文之外直接调 profile 里的 pi 提供方并塞一把 key：旁观 fetch 拒绝发出（NO_REQUEST_CONTEXT），上游 0 个请求',
    L3.upstream.length === 0 && L3.fetchRefused.NO_REQUEST_CONTEXT === 1 && L3.result.stopReason === 'error', L3)
  const closedCtx = P1.inner.newContext({ kind: 'stream', keyId: 'A', apiKey: KEYS.A })
  P1.inner.close(closedCtx)
  const L4 = await tryCase('L4-closed-context', async () => ({
    stream: await P1.inner.run(closedCtx, () => drain(inner.stream(request('tag=lost-4')))),
    provider: await P1.inner.run(closedCtx, () => drainPi(piProvider.streamSimple(piModel, piContext('lost-4b'), { apiKey: KEYS.A, maxRetries: 0 }))),
  }))
  h.check('L4 已结束的上下文（尝试结束后标记、key 已清）：内层要 key 抛 CONTEXT_CLOSED，直接调提供方时旁观 fetch 也拒绝，上游 0 个',
    L4.result.stream.thrown?.code === 'CONTEXT_CLOSED' && L4.fetchRefused.CONTEXT_CLOSED === 1 && L4.upstream.length === 0, L4)
  const catalogCtx = P1.inner.newContext({ kind: 'catalog', keyId: 'A', apiKey: KEYS.A })
  const L5 = await tryCase('L5-catalog-context-fetch', () => P1.inner.run(catalogCtx, () => drainPi(piProvider.streamSimple(piModel, piContext('lost-5'), { apiKey: KEYS.A, maxRetries: 0 }))))
  P1.inner.close(catalogCtx)
  h.check('L5 目录上下文里冒出一个上游请求：旁观 fetch 拒绝（NOT_A_STREAM_CONTEXT），上游 0 个', L5.fetchRefused.NOT_A_STREAM_CONTEXT === 1 && L5.upstream.length === 0, L5)
  const ctxA = P1.inner.newContext({ kind: 'stream', keyId: 'A', apiKey: KEYS.A })
  const L6 = await tryCase('L6-key-not-chosen', () => P1.inner.run(ctxA, () => drainPi(piProvider.streamSimple(piModel, piContext('lost-6'), { apiKey: KEYS.STRAY, maxRetries: 0 }))))
  P1.inner.close(ctxA)
  h.check('L6 上下文选的是 A，请求却要带另一把 key：旁观 fetch 核对 authorization 不符，拒绝发出（KEY_MISMATCH），上游 0 个', L6.fetchRefused.KEY_MISMATCH === 1 && L6.upstream.length === 0, L6)
  const noKeyCtx = P1.inner.newContext({ kind: 'stream', keyId: 'A', apiKey: undefined })
  const L7 = await tryCase('L7-context-without-key', () => P1.inner.run(noKeyCtx, () => drain(inner.stream(request('tag=lost-7')))))
  P1.inner.close(noKeyCtx)
  h.check('L7 上下文在、里面没有 key：resolveApiKey 抛 MISSING_CREDENTIAL（不返回 undefined），上游 0 个', L7.result.thrown?.code === 'MISSING_CREDENTIAL' && L7.upstream.length === 0, L7)
  const foreign = P2.inner.newContext({ kind: 'stream', keyId: 'C', apiKey: KEYS.C })
  const L8 = await tryCase('L8-other-pool-context', () => P1.inner.run(foreign, () => drain(inner.stream(request('tag=lost-8')))))
  P2.inner.close(foreign)
  h.check('L8 别的池的上下文进了本池的内层：CONTEXT_MISMATCH，上游 0 个', L8.result.thrown?.code === 'CONTEXT_MISMATCH' && L8.upstream.length === 0, L8)

  // 外层「忘了」进上下文：DSH 里这一轮是什么样
  const S = await openSession(h, 'forge-kimi')
  control.configure({ testBypassContext: true })
  const nBypass = up.records.length
  const tb = await sayAndWait(h, S, 'r-one bypass tag=lost-9 want=A')
  control.configure({ testBypassContext: false })
  lost.L9 = { endReason: tb.endReason, upstream: up.since(nBypass).map((r) => ({ tag: r.tag, key: r.keyLabel })) }
  h.check('L9 外层「忘了」进上下文（模拟包装写错）：DSH 的这一轮以错误结束，消息是 NO_REQUEST_CONTEXT 那一句，上游 0 个请求',
    tb.endReason.kind === 'error' && JSON.stringify(tb.endReason).includes('outside any request') && lost.L9.upstream.length === 0, lost.L9)

  // 整个实验里：resolveApiKey 每次不是返回字符串就是抛错
  const all = control.innerStats()
  const threw = (s) => Object.values(s.resolveThrew).reduce((a, b) => a + b, 0)
  lost.resolveAccounting = Object.fromEntries(Object.entries(all).map(([pool, s]) => [pool, { calls: s.resolveCalls, returnedString: s.resolveReturnedString, threw: s.resolveThrew, otherOutcome: s.resolveCalls - s.resolveReturnedString - threw(s), repeatInContext: s.resolveRepeatInContext }]))
  data.lost = lost
  h.evidence('context-lost', lost)
  h.check('L 整个实验里两个池的 resolveApiKey：每一次不是返回了上下文里的字符串 key 就是抛错，没有一次返回 undefined；同一个上下文里没有被调过第二次',
    Object.values(lost.resolveAccounting).every((a) => a.otherOutcome === 0 && a.repeatInContext === 0), lost.resolveAccounting)
  data.finalInnerStats = control.innerStats()
  data.census = control.census.snapshot()
  h.evidence('final-stats', { innerStats: data.finalInnerStats, census: data.census, atStart: data.atStart, process: data.process })
  return data
}

function diffBag(before, after) {
  const out = {}
  for (const [k, v] of Object.entries(after)) if (v !== (before[k] ?? 0)) out[k] = v - (before[k] ?? 0)
  return out
}
