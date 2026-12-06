// kr-concurrent：r-concurrent-keys、r-observation。两个池（forge-kimi：A、B；forge-kimi-p2：C、D），0 次重试，自动切换关着。
// 假上游「等齐了再乱序回」：一批 N 个请求全部到了上游才开始回答，回答顺序随机打乱，所以 N 个请求同时都在飞、并且交错结束。
//   K  同时 N 个（一半选 A、一半选 B），都经池里那一个内层实例：
//      经真会话 N = 2、8、32；经 DSH 的 llm 服务 N = 8、32、128；经登记的适配器对象、跨两个池 N = 64（A、B、C、D 各四分之一）。
//      每个上游请求带的正是它那次请求选的 key；每个会话 / 每次调用拿到的是自己的回答；旁观 fetch 的核对一次都没拦。
//   B  三个同时（A 回 429 额度 + retry-after 30；B 回 200；另一个也用 B、回 429 限并发 + retry-after 1），乱序回答：
//      每次请求记下的观察（状态码与 retry-after）是它自己的，不是邻居的。经真会话 10 轮（每轮角色随机），经 llm 服务一次 90 个。
import {
  startUpstream, probe, openSession, sayAndWait, llmStreamOnce, shuffledRelease, shuffled,
  KIMI_CODING_PATCH, NO_TITLE_PATCH, PROBE_LINK, env, TWO_POOLS,
} from './kr-lib.mjs'

export const meta = {
  id: 'kr-concurrent',
  item: 'r-concurrent-keys / r-observation',
  title: '一个内层实例上同时飞的请求：各带各的 key、各拿各的回答、各记各的观察',
  timeoutMs: 420_000,
  profile: { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: env({ retry: 'zero', autoSwitch: false, pools: TWO_POOLS }),
}

const err = (status, type, message, headers = {}) => ({ httpError: { status, body: { error: { message, type } }, headers } })
const ANSWERS = {
  quota: { answer: err(429, 'exceeded_current_quota_error', "You've reached your 5-hour usage limit", { 'retry-after': '30' }), status: 429, retryAfter: '30' },
  ok: { answer: null, status: 200, retryAfter: null },
  concurrency: { answer: err(429, 'rate_limit_reached_error', "You've reached your concurrent request limit", { 'retry-after': '1' }), status: 429, retryAfter: '1' },
}

export async function run(h) {
  const data = { keys: {}, observation: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const control = probe()
  const llm = h.service('llm')
  const choice = new Map()
  control.configure({ chooseKey: (o) => choice.get(o.sessionId) })
  const callsOf = (sid) => control.calls.filter((c) => c.sessionId === sid)

  /** 一批：items = [{ id, want, route, run(tag) }]，上游等齐 n 个再乱序回。 */
  async function batch(label, items, { planFor } = {}) {
    const release = shuffledRelease(items.length, { stepMs: items.length > 40 ? 3 : 15, timeoutMs: 30_000 })
    const n0 = up.records.length
    const callsBefore = control.calls.length
    const fetchBefore = Object.fromEntries([...control.pools.values()].map((p) => [p.poolId, structuredClone(p.inner.stats)]))
    up.setPlan(async ({ tag, keyLabel }) => {
      await release.hold(tag)
      const custom = planFor?.(tag)
      if (custom !== undefined && custom !== null) return custom
      return { ok: { text: `answer tag=${tag} key=${keyLabel}` } }
    })
    const t0 = Date.now()
    const results = await Promise.all(items.map((it) => it.run(it.tag)))
    const reqs = up.since(n0)
    const fetchAfter = Object.fromEntries([...control.pools.values()].map((p) => [p.poolId, p.inner.stats]))
    const out = {
      label, n: items.length, ms: Date.now() - t0, gateTimedOut: release.gate.timedOut,
      arrivalOrder: reqs.map((r) => r.tag), answerOrder: release.answered,
      upstream: reqs.map((r) => ({ n: r.n, tag: r.tag, want: r.want, key: r.keyLabel, outcome: r.outcome })),
      results: items.map((it, i) => ({ tag: it.tag, want: it.want, route: it.route, ...results[i] })),
      attempts: control.calls.slice(callsBefore).map((c) => ({ sessionId: c.sessionId, pool: c.pool, chosen: c.chosen, attempts: c.attempts.map((a) => ({ key: a.key, instanceSerial: a.instanceSerial, observed: a.observed, fetches: a.fetches.length, outcome: a.outcome })) })),
      innerDelta: Object.fromEntries(Object.keys(fetchAfter).map((p) => [p, {
        constructions: fetchAfter[p].constructions,
        fetchKeyMatched: fetchAfter[p].fetchKeyMatched - fetchBefore[p].fetchKeyMatched,
        fetchRefused: JSON.stringify(fetchAfter[p].fetchRefused) === JSON.stringify(fetchBefore[p].fetchRefused) ? 0 : fetchAfter[p].fetchRefused,
        resolveThrew: JSON.stringify(fetchAfter[p].resolveThrew) === JSON.stringify(fetchBefore[p].resolveThrew) ? 0 : fetchAfter[p].resolveThrew,
        resolveRepeatInContext: fetchAfter[p].resolveRepeatInContext - fetchBefore[p].resolveRepeatInContext,
      }])),
    }
    out.inOrder = JSON.stringify(out.arrivalOrder) === JSON.stringify(out.answerOrder)
    return out
  }
  const keysOk = (b) => b.upstream.length === b.n && b.upstream.every((r) => r.key === r.want) && new Set(b.upstream.map((r) => r.tag)).size === b.n
  const answersOk = (b) => b.results.every((r) => r.text.includes(`tag=${r.tag} `) && r.text.includes(`key=${r.want}`))
  const guardsQuiet = (b) => Object.values(b.innerDelta).every((d) => d.fetchRefused === 0 && d.resolveThrew === 0 && d.resolveRepeatInContext === 0)
  const oneInstance = (b) => Object.values(b.innerDelta).every((d) => d.constructions <= 1)
    && [...new Set(b.attempts.map((c) => c.pool))].every((p) => new Set(b.attempts.filter((c) => c.pool === p).flatMap((c) => c.attempts.map((a) => a.instanceSerial))).size === 1)

  // ── K：经真会话 ──
  for (const n of [2, 8, 32]) {
    const items = []
    for (let i = 0; i < n; i++) {
      const want = i % 2 === 0 ? 'A' : 'B'
      const sid = await openSession(h, 'forge-kimi')
      choice.set(sid, want)
      items.push({ tag: `K${n}-s${i}`, want, route: 'forge-kimi', sid, run: (tag) => sayAndWait(h, sid, `r-concurrent tag=${tag} want=${want}`, { timeoutMs: 90_000 }).then((t) => ({ end: t.endReason.kind, text: t.text })) })
    }
    const b = await batch(`sessions-N${n}`, items)
    data.keys[b.label] = b
    h.evidence(`keys-${b.label}`, b)
    h.check(`K 会话 N=${n}：${n} 个同时在上游（等齐了才回，没有超时），回答顺序已打乱（${b.inOrder ? '碰巧没乱' : '乱了'}）；上游每个请求带的正是它那一轮选的 key；每个会话拿到自己那一轮的回答`,
      !b.gateTimedOut && keysOk(b) && answersOk(b) && b.results.every((r) => r.end === 'completed'), { upstream: b.upstream, results: b.results.map((r) => ({ tag: r.tag, end: r.end, text: r.text })) })
    h.check(`K 会话 N=${n}：只有池里那一个内层实例；旁观 fetch 的 key 核对放行 ${n} 次、一次没拦；resolveApiKey 没有抛错、没有同一上下文调两次`,
      oneInstance(b) && guardsQuiet(b) && b.innerDelta['forge-kimi'].fetchKeyMatched === n, b.innerDelta)
  }

  // ── K：经 DSH 的 llm 服务 ──
  for (const n of [8, 32, 128]) {
    const items = []
    for (let i = 0; i < n; i++) {
      const want = i % 2 === 0 ? 'A' : 'B'
      const sid = `direct-llm-${n}-${i}`
      choice.set(sid, want)
      items.push({ tag: `L${n}-r${i}`, want, route: 'forge-kimi', run: (tag) => llmStreamOnce(llm, { provider: 'forge-kimi', text: `r-concurrent tag=${tag} want=${want}`, sessionId: sid }) })
    }
    const b = await batch(`llm-N${n}`, items)
    data.keys[b.label] = b
    h.evidence(`keys-${b.label}`, { ...b, results: b.results.map((r) => ({ tag: r.tag, want: r.want, finish: r.finish?.kind, text: r.text, thrown: r.thrown })) })
    h.check(`K llm 服务 N=${n}：${n} 个同时在上游、乱序回答；每个上游请求带的正是它选的 key；每次调用拿到自己的回答；一个内层实例、旁观 fetch 一次没拦`,
      !b.gateTimedOut && keysOk(b) && answersOk(b) && b.results.every((r) => r.finish?.kind === 'stop') && oneInstance(b) && guardsQuiet(b),
      { upstreamMismatch: b.upstream.filter((r) => r.key !== r.want), wrongAnswers: b.results.filter((r) => !r.text.includes(`tag=${r.tag} `)).map((r) => r.tag), innerDelta: b.innerDelta, gateTimedOut: b.gateTimedOut })
  }

  // ── K：经登记的适配器对象，跨两个池 ──
  {
    const n = 64
    const items = []
    const wants = ['A', 'B', 'C', 'D']
    for (let i = 0; i < n; i++) {
      const want = wants[i % 4]
      const route = want === 'A' || want === 'B' ? 'forge-kimi' : 'forge-kimi-p2'
      const sid = `direct-adapter-${i}`
      choice.set(sid, want)
      const adapter = control.adapters.get(route)
      items.push({ tag: `X${n}-r${i}`, want, route, run: async (tag) => {
        const chunks = []
        for await (const c of adapter.stream({ provider: route, model: 'kimi-for-coding', sessionId: sid, messages: [{ role: 'user', content: [{ type: 'text', text: `r-concurrent tag=${tag} want=${want}` }] }] })) chunks.push(c)
        return { finish: chunks.at(-1)?.reason, text: chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('') }
      } })
    }
    const b = await batch(`adapter-two-pools-N${n}`, items)
    data.keys[b.label] = b
    h.evidence(`keys-${b.label}`, b)
    const serialByPool = Object.fromEntries(['forge-kimi', 'forge-kimi-p2'].map((p) => [p, [...new Set(b.attempts.filter((c) => c.pool === p).flatMap((c) => c.attempts.map((a) => a.instanceSerial)))]]))
    h.check('K 登记的适配器对象、两个池同时 N=64（A、B、C、D 各 16）：每个上游请求带的正是它选的 key，A/B 只出现在 forge-kimi 的请求上、C/D 只出现在 forge-kimi-p2 的；每次调用拿到自己的回答；每个池各用自己那一个实例',
      !b.gateTimedOut && keysOk(b) && answersOk(b) && b.results.every((r) => r.finish?.kind === 'stop') && oneInstance(b) && guardsQuiet(b)
        && serialByPool['forge-kimi'].length === 1 && serialByPool['forge-kimi-p2'].length === 1 && serialByPool['forge-kimi'][0] !== serialByPool['forge-kimi-p2'][0],
      { serialByPool, innerDelta: b.innerDelta, upstreamMismatch: b.upstream.filter((r) => r.key !== r.want) })
  }

  // ── B：观察各是各的 ──
  const observationOk = (b, roleOf) => b.attempts.every((c) => {
    const tag = b.results.find((r) => r.sid === c.sessionId)?.tag
    const role = roleOf(tag)
    const a = c.attempts[0]
    return a !== undefined && a.observed?.status === ANSWERS[role].status && a.observed?.retryAfter === ANSWERS[role].retryAfter
  }) && b.attempts.length === b.n
  {
    const rounds = []
    for (let round = 0; round < 10; round++) {
      // 三个角色随机分给三个会话；quota 用 A，ok 与 concurrency 都用 B（同一把 key 上一成一败，只能靠「这一次」分开）
      const perm = shuffled(3)
      const roles = ['quota', 'ok', 'concurrency']
      const keyOfRole = { quota: 'A', ok: 'B', concurrency: 'B' }
      const items = []
      const roleOfTag = {}
      for (let i = 0; i < 3; i++) {
        const role = roles[perm[i]]
        const want = keyOfRole[role]
        const sid = await openSession(h, 'forge-kimi')
        choice.set(sid, want)
        const tag = `B${round}-${role}`
        roleOfTag[tag] = role
        items.push({ tag, want, route: 'forge-kimi', sid, run: (t) => sayAndWait(h, sid, `r-observation tag=${t} want=${want}`, { timeoutMs: 90_000 }).then((x) => ({ sid, end: x.endReason.kind, endReason: x.endReason, text: x.text })) })
      }
      const b = await batch(`observation-round-${round}`, items, { planFor: (tag) => ANSWERS[roleOfTag[tag]]?.answer })
      b.results = b.results.map((r, i) => ({ ...r, sid: items[i].sid, role: roleOfTag[r.tag] }))
      rounds.push({ ...b, roleOfTag })
    }
    data.observation.sessions = rounds.map((b) => ({
      label: b.label, gateTimedOut: b.gateTimedOut, arrivalOrder: b.arrivalOrder, answerOrder: b.answerOrder,
      perRequest: b.results.map((r) => {
        const c = b.attempts.find((x) => x.sessionId === r.sid)
        return { tag: r.tag, role: r.role, want: r.want, end: r.end, observed: c?.attempts[0]?.observed ?? null, upstreamKey: b.upstream.find((u) => u.tag === r.tag)?.key ?? null, endMessage: r.endReason?.error?.message ?? null }
      }),
    }))
    h.evidence('observation-sessions', data.observation.sessions)
    const allOk = rounds.every((b) => !b.gateTimedOut && b.upstream.every((u) => u.key === u.want) && observationOk(b, (tag) => b.roleOfTag[tag]))
    const endsOk = data.observation.sessions.every((r) => r.perRequest.every((p) => (p.role === 'ok' ? p.end === 'completed' && p.observed?.status === 200 : p.end === 'error' && (p.role === 'quota' ? /5-hour usage limit/ : /concurrent request limit/).test(p.endMessage ?? ''))))
    h.check('B 会话 10 轮，每轮三个同时、乱序回答（A：429 额度 retry-after 30；B：200；B：429 限并发 retry-after 1）：每次请求记下的状态码与 retry-after 都是它自己的；DSH 那边每个会话的结局与消息也是它自己的',
      allOk && endsOk, data.observation.sessions.map((r) => r.perRequest.map((p) => `${p.tag}:${p.observed?.status}/${p.observed?.retryAfter}/${p.end}`).join(' ')))
  }
  {
    const n = 90
    const roles = ['quota', 'ok', 'concurrency']
    const keyOfRole = { quota: 'A', ok: 'B', concurrency: 'B' }
    const items = []
    const roleOfTag = {}
    const perm = shuffled(n)
    for (let i = 0; i < n; i++) {
      const role = roles[perm[i] % 3]
      const want = keyOfRole[role]
      const sid = `direct-obs-${i}`
      choice.set(sid, want)
      const tag = `O${i}-${role}`
      roleOfTag[tag] = role
      items.push({ tag, want, route: 'forge-kimi', sid, run: (t) => llmStreamOnce(llm, { provider: 'forge-kimi', text: `r-observation tag=${t} want=${want}`, sessionId: sid }).then((x) => ({ sid, ...x })) })
    }
    const b = await batch(`observation-llm-N${n}`, items, { planFor: (tag) => ANSWERS[roleOfTag[tag]]?.answer })
    b.results = b.results.map((r) => ({ ...r, role: roleOfTag[r.tag] }))
    const per = b.results.map((r) => {
      const c = b.attempts.find((x) => x.sessionId === r.sid)
      return { tag: r.tag, role: r.role, observed: c?.attempts[0]?.observed ?? null, finish: r.finish?.kind ?? null, message: r.finish?.failure?.message ?? null }
    })
    data.observation.llm = { label: b.label, gateTimedOut: b.gateTimedOut, perRequest: per, innerDelta: b.innerDelta }
    h.evidence('observation-llm', data.observation.llm)
    const wrong = per.filter((p) => p.observed?.status !== ANSWERS[p.role].status || p.observed?.retryAfter !== ANSWERS[p.role].retryAfter
      || (p.role === 'ok' ? p.finish !== 'stop' : p.finish !== 'error' || !(p.role === 'quota' ? /5-hour usage limit/ : /concurrent request limit/).test(p.message ?? '')))
    h.check(`B llm 服务一次 ${n} 个同时（三种回答各 30，A/B 两把 key），乱序回答：每次请求记下的观察与交出的失败都是它自己的，没有一个串到邻居`,
      !b.gateTimedOut && wrong.length === 0 && b.upstream.every((u) => u.key === u.want) && guardsQuiet(b), { wrong, innerDelta: b.innerDelta })
  }
  data.finalInnerStats = control.innerStats()
  data.perRequestStats = control.perRequestStats
  h.evidence('final-stats', { innerStats: data.finalInnerStats, perRequestStats: data.perRequestStats, census: control.census.snapshot() })
  h.check('整个实验：两个池各只建过 1 个内层实例，没有按请求建的', data.finalInnerStats['forge-kimi'].constructions === 1 && data.finalInnerStats['forge-kimi-p2'].constructions === 1 && data.perRequestStats.constructions === 0, data.finalInnerStats)
  return { summary: Object.fromEntries(Object.entries(data.keys).map(([k, b]) => [k, { n: b.n, ms: b.ms, inOrder: b.inOrder, gateTimedOut: b.gateTimedOut }])) }
}
