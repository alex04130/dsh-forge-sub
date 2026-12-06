// kd-reuse-concurrent（第 12 步，4.7 按池复用的第三项，kr-concurrent 的 K、B 段）：真模块，自动切换关着。假上游「等齐了再乱序回」：
// 一批 N 个请求全部到了上游才开始回，回答顺序随机打乱，所以 N 个同时在飞、交错结束。真模块每个请求都从池的当前 key 起步，所以一批里
// 一半在当前 key 是 A 时开始，到了上游之后 setCurrent B 再开始另一半（标签里写着 want=A / want=B）。
//   K  会话 N=2、8、32；llm 服务 N=8、32、128；登记的适配器对象 N=64（32 个经插件登记的 forge-kimi，一半 A、一半 B；32 个经实验自建的
//      池 p2，C、D 各半）：每个上游请求带的正是它那次开始时的当前 key（p2 是它自己给的 key），A/B 只在 forge-kimi 的请求上、C/D 只在 p2 的上；
//      每个会话 / 每次调用拿到自己的回答；forge-kimi 一个实例（v8.queryObjects 数活着的 PiAiAdapter）；拒绝计数 0（describe() 与 p2 的 stats()）。
//   B  三种回答同时乱序：A 429 额度（retry-after 30）、B 200、B 429 限并发（retry-after 1）。
//      经真会话 10 轮（每轮三个，角色顺序随机；每轮开头清掉 A 的冷却）、经 llm 服务一次 90 个：DSH 那边每个的结局与消息都是它自己的。
//      真模块的 observe 只在路由里面用，看不到；所以「观察各是各的」另在 p2 上一次 90 个看：每个请求一个独一无二的 retry-after（200 也带），
//      每次尝试的 observe 只收到它自己那个。
import {
  SANDBOX, PROFILE, ENV, ROUTE, KIMI_MODEL, KEYS,
  startUpstream, installRedirect, prepare, kimiWarnings, openSession, sayAndWait, llmStreamOnce, shuffledRelease, shuffled, registeredAdapter,
  installedParts, liveCount, settledLiveCount, experimentInner, innerRequest, drain,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-reuse-concurrent',
  item: '4.7 kd-reuse-concurrent（kr-concurrent 的 K、B 段）',
  title: '真模块：一个内层实例上同时飞的请求各带各的 key、各拿各的回答、各记各的观察',
  timeoutMs: 600_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
}

const err = (status, type, message, headers = {}) => ({ httpError: { status, body: { error: { message, type } }, headers } })
const ANSWERS = {
  quota: { answer: (ra = '30') => err(429, 'exceeded_current_quota_error', "You've reached your 5-hour usage limit", { 'retry-after': ra }), status: 429 },
  ok: { answer: () => null, status: 200 },
  concurrency: { answer: (ra = '1') => err(429, 'rate_limit_reached_error', "You've reached your concurrent request limit", { 'retry-after': ra }), status: 429 },
}

export async function run(h) {
  const data = { keys: {}, observation: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const f = await prepare(h, { autoSwitch: false })
  const llm = h.service('llm')
  const parts = await installedParts()
  // 实验自建的池在登记的适配器那一批之前才建（建它时会多一个子类，v8.queryObjects 数 PiAiAdapter 时子类的原型也算一个）
  let p2 = null
  let batchPlan = null
  up.setPlan(async (ctx) => (batchPlan === null ? { ok: { text: `answer tag=${ctx.tag} key=${ctx.keyLabel}` } } : batchPlan(ctx)))

  /**
   * 一批：items = [{ tag, want, start: () => Promise }]；want 为 A 的先开始，到了上游之后 setCurrent B 再开始 want 为 B 的；C、D 直接开始。
   * 上游等齐 n 个再乱序回。planFor(tag) 可给这一个的回答（不给就正常回答）。
   */
  async function batch(label, items, { planFor, stepMs } = {}) {
    await f.clearCooldown('A')
    await f.clearCooldown('B')
    await f.setCurrent('A')
    const release = shuffledRelease(items.length, { stepMs: stepMs ?? (items.length > 40 ? 3 : 15), timeoutMs: 40_000 })
    const n0 = up.records.length
    const p2Before = p2 === null ? {} : p2.inner.stats().refused
    batchPlan = async ({ tag, keyLabel, nForKey }) => {
      await release.hold(tag)
      const custom = planFor?.(tag)
      if (custom !== undefined && custom !== null) return custom
      return { ok: { text: `answer tag=${tag} key=${keyLabel}` } }
    }
    const t0 = Date.now()
    const running = new Array(items.length)
    const startAll = (pred) => items.forEach((it, i) => { if (pred(it)) running[i] = it.start(it.tag) })
    startAll((it) => it.want !== 'B')
    const firstWave = items.filter((it) => it.want === 'A').length
    if (firstWave > 0) await up.waitUntil((recs) => recs.filter((r) => r.n > n0 && r.want === 'A').length >= firstWave, 40_000)
    await f.setCurrent('B')
    startAll((it) => it.want === 'B')
    const results = await Promise.all(running)
    batchPlan = null
    const reqs = up.since(n0)
    const out = {
      label, n: items.length, ms: Date.now() - t0, gateTimedOut: release.gate.timedOut,
      inOrder: JSON.stringify(reqs.slice(0, items.length).map((r) => r.tag)) === JSON.stringify(release.answered.slice(0, items.length)),
      upstream: reqs.map((r) => ({ n: r.n, tag: r.tag, want: r.want, key: r.keyLabel, outcome: r.outcome })),
      results: items.map((it, i) => ({ tag: it.tag, want: it.want, route: it.route ?? ROUTE, ...results[i] })),
      p2RefusedDelta: p2 === null ? {} : Object.fromEntries(Object.entries(p2.inner.stats().refused).filter(([k, v]) => v !== (p2Before[k] ?? 0))),
    }
    return out
  }
  const firstPerTag = (b) => { const seen = new Set(); return b.upstream.filter((r) => { if (seen.has(r.tag)) return false; seen.add(r.tag); return true }) }
  const keysOk = (b) => b.upstream.length === b.n && b.upstream.every((r) => r.key === r.want) && new Set(b.upstream.map((r) => r.tag)).size === b.n
  const answersOk = (b) => b.results.every((r) => r.text.includes(`tag=${r.tag} `) && r.text.includes(`key=${r.want}`))
  data.liveBefore = await settledLiveCount(parts.PiAiAdapter)

  // ── K：经真会话 ──
  for (const n of [2, 8, 32]) {
    const items = []
    for (let i = 0; i < n; i++) {
      const want = i < n / 2 ? 'A' : 'B'
      const sid = await openSession(h, ROUTE)
      items.push({ tag: `K${n}-s${i}`, want, start: (tag) => sayAndWait(h, sid, `r-concurrent tag=${tag} want=${want}`, { timeoutMs: 90_000 }).then((t) => ({ end: t.endReason.kind, text: t.text })) })
    }
    const b = await batch(`sessions-N${n}`, items)
    data.keys[b.label] = b
    h.evidence(`keys-${b.label}`, b)
    h.check(`K 会话 N=${n}：${n} 个同时在上游（等齐了才回，没有超时），回答顺序已打乱（${b.inOrder ? '碰巧没乱' : '乱了'}）；上游每个请求带的正是它那一轮开始时的当前 key；每个会话拿到自己那一轮的回答`,
      !b.gateTimedOut && keysOk(b) && answersOk(b) && b.results.every((r) => r.end === 'completed'), { upstream: b.upstream.map((r) => `${r.tag}:${r.key}`), results: b.results.map((r) => ({ tag: r.tag, end: r.end, text: r.text })) })
  }
  data.liveAfterSessions = liveCount(parts.PiAiAdapter)

  // ── K：经 DSH 的 llm 服务 ──
  for (const n of [8, 32, 128]) {
    const items = []
    for (let i = 0; i < n; i++) {
      const want = i < n / 2 ? 'A' : 'B'
      items.push({ tag: `L${n}-r${i}`, want, start: (tag) => llmStreamOnce(llm, { text: `r-concurrent tag=${tag} want=${want}`, sessionId: `direct-llm-${n}-${i}` }) })
    }
    const b = await batch(`llm-N${n}`, items)
    data.keys[b.label] = { ...b, results: b.results.map((r) => ({ tag: r.tag, want: r.want, finish: r.finish?.kind, text: r.text, thrown: r.thrown })) }
    h.evidence(`keys-${b.label}`, data.keys[b.label])
    h.check(`K llm 服务 N=${n}：${n} 个同时在上游、乱序回答；每个上游请求带的正是它开始时的当前 key；每次调用拿到自己的回答`,
      !b.gateTimedOut && keysOk(b) && answersOk(b) && b.results.every((r) => r.finish?.kind === 'stop'),
      { upstreamMismatch: b.upstream.filter((r) => r.key !== r.want), wrongAnswers: b.results.filter((r) => !r.text.includes(`tag=${r.tag} `)).map((r) => r.tag), gateTimedOut: b.gateTimedOut })
  }

  data.liveAfterLlm = liveCount(parts.PiAiAdapter)
  // ── K：登记的适配器对象（forge-kimi）与实验自建的 p2，同时 64 个 ──
  p2 = await experimentInner({ pool: 'kimi/p2' })
  {
    const adapter = registeredAdapter(h)
    const items = []
    for (let i = 0; i < 64; i++) {
      const want = ['A', 'B', 'C', 'D'][Math.floor(i / 16)]
      const route = want === 'A' || want === 'B' ? ROUTE : 'p2'
      const tag = `X64-r${i}`
      const text = `r-concurrent tag=${tag} want=${want}`
      items.push({
        tag, want, route,
        start: route === ROUTE
          ? async () => { const r = await drain(adapter.stream({ provider: ROUTE, model: KIMI_MODEL, sessionId: `direct-adapter-${i}`, messages: [{ role: 'user', content: [{ type: 'text', text }] }] })); return { finish: r.finish, text: r.text, thrown: r.thrown } }
          : async () => { const r = await drain(p2.inner.attempt(KEYS[want], () => {}).stream(innerRequest(text))); return { finish: r.finish, text: r.text, thrown: r.thrown } },
      })
    }
    const b = await batch('adapter-and-p2-N64', items)
    data.keys[b.label] = b
    h.evidence(`keys-${b.label}`, b)
    const routeOfTag = Object.fromEntries(items.map((it) => [it.tag, it.route]))
    h.check('K 登记的适配器对象 32 个（A、B 各 16）与实验自建的池 p2 32 个（C、D 各 16）同时：每个上游请求带的正是它那次的 key，A/B 只在 forge-kimi 的请求上、C/D 只在 p2 的上；每次调用拿到自己的回答；p2 拒绝计数 0',
      !b.gateTimedOut && keysOk(b) && answersOk(b) && b.results.every((r) => r.finish?.kind === 'stop')
        && b.upstream.every((r) => (routeOfTag[r.tag] === ROUTE ? ['A', 'B'].includes(r.key) : ['C', 'D'].includes(r.key))) && Object.keys(b.p2RefusedDelta).length === 0,
      { upstreamMismatch: b.upstream.filter((r) => r.key !== r.want), p2RefusedDelta: b.p2RefusedDelta })
  }
  data.p2Constructions = p2.inner.stats().constructions
  h.check('K 会话与 llm 服务那几批：forge-kimi 只有一个实例（活着的 PiAiAdapter：用之前 1 个，会话那几批之后、llm 服务那几批之后都是 2 个）；实验自建的 p2 只建过 1 个',
    data.liveBefore === 1 && data.liveAfterSessions === 2 && data.liveAfterLlm === 2 && data.p2Constructions === 1, { liveBefore: data.liveBefore, liveAfterSessions: data.liveAfterSessions, liveAfterLlm: data.liveAfterLlm, p2Constructions: data.p2Constructions })

  // ── B：观察各是各的（经真会话 10 轮）──
  const keyOfRole = { quota: 'A', ok: 'B', concurrency: 'B' }
  const endOk = (role, end, message) => (role === 'ok' ? end === 'completed'
    : end === 'error' && (role === 'quota' ? /5-hour usage limit/ : /concurrent request limit/).test(message ?? ''))
  {
    const rounds = []
    for (let round = 0; round < 10; round++) {
      const roles = shuffled(3).map((i) => ['quota', 'ok', 'concurrency'][i])
      const items = []
      const roleOfTag = {}
      for (const role of roles) {
        const sid = await openSession(h, ROUTE)
        const tag = `B${round}-${role}`
        roleOfTag[tag] = role
        items.push({ tag, want: keyOfRole[role], start: (t) => sayAndWait(h, sid, `r-observation tag=${t} want=${keyOfRole[role]}`, { timeoutMs: 90_000 }).then((x) => ({ end: x.endReason.kind, code: x.endReason.error?.code ?? null, message: x.endReason.error?.message ?? null, text: x.text })) })
      }
      const b = await batch(`observation-round-${round}`, items, { planFor: (tag) => ANSWERS[roleOfTag[tag]]?.answer() })
      rounds.push({ label: b.label, gateTimedOut: b.gateTimedOut, first: firstPerTag(b).map((u) => ({ tag: u.tag, want: u.want, key: u.key })), perRequest: b.results.map((r) => ({ tag: r.tag, role: roleOfTag[r.tag], end: r.end, code: r.code, message: r.message })) })
    }
    data.observation.sessions = rounds
    h.evidence('observation-sessions', rounds)
    const ok = rounds.every((r) => !r.gateTimedOut && r.first.every((u) => u.key === u.want) && r.perRequest.every((p) => endOk(p.role, p.end, p.message)))
    h.check('B 会话 10 轮，每轮三个同时、乱序回答（A：429 额度 retry-after 30；B：200；B：429 限并发 retry-after 1）：每个的第一个上游请求带它开始时的当前 key；DSH 那边每个会话的结局与消息都是它自己的（额度→ACCOUNT_QUOTA 带额度原文，限并发→RATE_LIMIT 带限并发原文，200→完成）',
      ok && rounds.every((r) => r.perRequest.every((p) => p.role !== 'quota' || p.code === 'ACCOUNT_QUOTA')), rounds.map((r) => r.perRequest.map((p) => `${p.tag}:${p.end}/${p.code}`).join(' ')))
  }
  // ── B：经 llm 服务一次 90 个 ──
  {
    const n = 90
    const perm = shuffled(n)
    const roleOfTag = {}
    const items = []
    for (let i = 0; i < n; i++) {
      const role = ['quota', 'ok', 'concurrency'][perm[i] % 3]
      const tag = `O${i}-${role}`
      roleOfTag[tag] = role
      items.push({ tag, want: keyOfRole[role], start: (t) => llmStreamOnce(llm, { text: `r-observation tag=${t} want=${keyOfRole[role]}`, sessionId: `direct-obs-${i}` }) })
    }
    const b = await batch(`observation-llm-N${n}`, items, { planFor: (tag) => ANSWERS[roleOfTag[tag]]?.answer() })
    const per = b.results.map((r) => {
      const role = roleOfTag[r.tag]
      const failure = r.finish?.failure ?? r.thrown ?? null
      const end = r.finish?.kind === 'stop' ? 'completed' : 'error'
      return { tag: r.tag, role, end, code: failure?.code ?? null, message: failure?.message ?? null }
    })
    data.observation.llm = { gateTimedOut: b.gateTimedOut, first: firstPerTag(b).filter((u) => u.key !== u.want), perRequest: per }
    h.evidence('observation-llm', data.observation.llm)
    const wrong = per.filter((p) => !endOk(p.role, p.end, p.message))
    h.check(`B llm 服务一次 ${n} 个同时（三种回答各 30），乱序回答：每个的第一个上游请求带它开始时的当前 key；每次调用交出的结局与失败都是它自己的，没有一个串到邻居`,
      !b.gateTimedOut && data.observation.llm.first.length === 0 && wrong.length === 0, { wrong, keyMismatch: data.observation.llm.first })
  }
  // ── B：观察各是各的（实验自建的 p2，observe 看得见）──
  {
    const n = 90
    const perm = shuffled(n)
    const roleOfTag = {}
    const uniq = {}
    const observed = {}
    const items = []
    for (let i = 0; i < n; i++) {
      const role = ['quota', 'ok', 'concurrency'][perm[i] % 3]
      const want = role === 'quota' ? 'C' : 'D'
      const tag = `P${i}-${role}`
      roleOfTag[tag] = role
      uniq[tag] = String(9000 + i)
      observed[tag] = []
      items.push({ tag, want, route: 'p2', start: (t) => drain(p2.inner.attempt(KEYS[want], (o) => observed[t].push(o)).stream(innerRequest(`r-observation tag=${t} want=${want}`))) })
    }
    const b = await batch(`observation-p2-N${n}`, items, { planFor: (tag) => (roleOfTag[tag] === 'ok' ? { ok: { text: `answer tag=${tag}` }, retryAfter: uniq[tag] } : ANSWERS[roleOfTag[tag]].answer(uniq[tag])) })
    const wrong = items.filter((it) => {
      const o = observed[it.tag]
      return o.length !== 1 || o[0].status !== ANSWERS[roleOfTag[it.tag]].status || o[0].retryAfter !== uniq[it.tag]
    }).map((it) => ({ tag: it.tag, observed: observed[it.tag], own: uniq[it.tag] }))
    data.observation.p2 = { gateTimedOut: b.gateTimedOut, wrong, refusedDelta: b.p2RefusedDelta, sample: items.slice(0, 6).map((it) => ({ tag: it.tag, observed: observed[it.tag], own: uniq[it.tag] })) }
    h.evidence('observation-p2', data.observation.p2)
    h.check(`B 实验自建的 p2 一次 ${n} 个同时（C 上 429 额度、D 上 200、D 上 429 限并发，每个请求一个独一无二的 retry-after），乱序回答：每次尝试的 observe 恰好收到一次、就是它自己的状态码与 retry-after；p2 拒绝计数 0`,
      !b.gateTimedOut && wrong.length === 0 && keysOk(b) && Object.keys(b.p2RefusedDelta).length === 0, data.observation.p2)
  }
  data.final = { p2: p2.inner.stats(), warnings: await kimiWarnings(f), p2Warned: p2.warned }
  h.evidence('final', data.final)
  h.check('整个实验：forge-kimi 的拒绝计数 0（describe() 没有 forge-kimi 的告警）；p2 只建过 1 个实例、拒绝计数 0、开着的上下文 0',
    data.final.warnings.length === 0 && data.final.p2.constructions === 1 && Object.keys(data.final.p2.refused).length === 0 && data.final.p2.openStreamContexts === 0 && p2.warned.length === 0, data.final)
}
