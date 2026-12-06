// kr-switch：r-switch。池 forge-kimi（A、B、M），0 次重试，自动切换开着。A 出内容前回 429 额度用尽（retry-after 30），B 正常回答。
//   W1  一个会话：同一次 stream() 里先 A 后 B，两次尝试用的是同一个内层实例、两个不同的上下文；DSH 只见一次模型请求（没有 llm/retry）。
//   W2  十个会话同时撞上已用尽的 A（上游等十个都到了才一起回 429、乱序），都在同一次 stream() 里换到 B 完成（B 也等齐了乱序回）：
//       上游正好 20 个请求，每个请求的 (标签, key) 只出现一次；每个上游请求的 key 正是发出它的那次尝试选的。
//   W3  经 llm 服务一次 32 个：16 个选 A（已用尽）、16 个一开始就选 B。选 A 的都是 A 一次、B 一次；选 B 的只有 B 一次——A 从没出现在没选它的请求上。
import {
  startUpstream, probe, openSession, sayAndWait, llmStreamOnce, shuffledRelease,
  KIMI_CODING_PATCH, NO_TITLE_PATCH, PROBE_LINK, env,
} from './kr-lib.mjs'

export const meta = {
  id: 'kr-switch',
  item: 'r-switch',
  title: '出内容前额度用尽：同一次 stream() 里经同一个内层实例换到 B；十个、三十二个同时撞上也一样，key 不串',
  timeoutMs: 300_000,
  profile: { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: env({ retry: 'zero', autoSwitch: true }),
}

const QUOTA = { httpError: { status: 429, body: { error: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } }, headers: { 'retry-after': '30' } } }

export async function run(h) {
  const data = {}
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const control = probe()
  const P1 = control.pool('forge-kimi')
  const llm = h.service('llm')
  const callsOf = (sid) => control.calls.filter((c) => c.sessionId === sid)
  const attemptView = (c) => c.attempts.map((a) => ({ key: a.key, contextId: a.contextId, instanceSerial: a.instanceSerial, outcome: a.outcome, observed: a.observed, switch: a.switch, yielded: a.yielded }))

  // ── W1 ──
  {
    P1.state.set('A', 'kr-switch W1')
    up.setPlan(({ keyLabel, tag }) => (keyLabel === 'A' ? QUOTA : { ok: { text: `answer tag=${tag} key=${keyLabel}` } }))
    const S = await openSession(h, 'forge-kimi')
    const n0 = up.records.length
    const t = await sayAndWait(h, S, 'r-switch tag=W1 want=A')
    const calls = callsOf(S)
    data.W1 = {
      end: t.endReason, text: t.text, upstream: up.since(n0).map((r) => ({ tag: r.tag, key: r.keyLabel, outcome: r.outcome })),
      calls: calls.map((c) => ({ n: c.n, outcome: c.outcome, attempts: attemptView(c) })),
      dsh: { llmRetry: t.events.filter((e) => e.type === 'llm/retry').length, requestError: t.events.filter((e) => e.type === 'request-error').length, agentRequest: t.events.filter((e) => e.type === 'agent/request').length, assistantMessages: t.events.filter((e) => e.type === 'assistant/message').length },
      current: P1.state.current(),
    }
    h.evidence('W1', data.W1)
    const a = calls[0]?.attempts ?? []
    h.check('W1 一次 stream() 里两次尝试：A（429 额度，旁观到 429 / retry-after 30，一块没交）→ B（正常）；两次用的是同一个内层实例、两个不同的上下文；这一轮完成、回答来自 B；上游 A、B 各一次；DSH 没有重发',
      calls.length === 1 && a.length === 2 && a[0].key === 'A' && a[0].outcome === 'quota-before-output-switched' && a[0].yielded === 0 && a[0].observed?.status === 429 && a[0].observed?.retryAfter === '30'
        && a[1].key === 'B' && a[1].instanceSerial === a[0].instanceSerial && a[1].contextId !== a[0].contextId
        && t.endReason.kind === 'completed' && t.text.includes('key=B') && JSON.stringify(data.W1.upstream.map((u) => u.key)) === '["A","B"]' && data.W1.dsh.llmRetry === 0 && data.W1.current === 'B', data.W1)
  }

  // ── W2：十个会话同时 ──
  {
    const n = 10
    P1.state.set('A', 'kr-switch W2')
    const marksBefore = P1.state.read().marks.length
    const switchesBefore = P1.state.read().switches.length
    const relA = shuffledRelease(n, { stepMs: 10 })
    const relB = shuffledRelease(n, { stepMs: 10 })
    up.setPlan(async ({ keyLabel, tag }) => {
      if (keyLabel === 'A') { await relA.hold(tag); return QUOTA }
      await relB.hold(tag)
      return { ok: { text: `answer tag=${tag} key=${keyLabel}` } }
    })
    const sids = []
    for (let i = 0; i < n; i++) sids.push(await openSession(h, 'forge-kimi'))
    const statsBefore = structuredClone(P1.inner.stats)
    const n0 = up.records.length
    const results = await Promise.all(sids.map((S, i) => sayAndWait(h, S, `r-switch tag=W2-${i} want=A`, { timeoutMs: 90_000 }).then((t) => ({ tag: `W2-${i}`, sid: S, end: t.endReason.kind, text: t.text, llmRetry: t.events.filter((e) => e.type === 'llm/retry').length }))))
    const reqs = up.since(n0)
    const perTag = Object.fromEntries(results.map((r) => [r.tag, reqs.filter((q) => q.tag === r.tag).map((q) => q.keyLabel)]))
    const calls = Object.fromEntries(results.map((r) => [r.tag, callsOf(r.sid).map((c) => attemptView(c))]))
    const st = P1.inner.stats
    data.W2 = {
      gate: { aTimedOut: relA.gate.timedOut, bTimedOut: relB.gate.timedOut }, results, perTag, calls,
      upstream: reqs.map((q) => ({ n: q.n, tag: q.tag, key: q.keyLabel, outcome: q.outcome })),
      pool: { marks: P1.state.read().marks.length - marksBefore, switches: P1.state.read().switches.slice(switchesBefore) },
      inner: { constructions: st.constructions, resolveCalls: st.resolveCalls - statsBefore.resolveCalls, fetchKeyMatched: st.fetchKeyMatched - statsBefore.fetchKeyMatched, fetchRefused: st.fetchRefused, resolveThrew: st.resolveThrew },
    }
    h.evidence('W2', data.W2)
    const pairs = reqs.map((q) => `${q.tag}|${q.keyLabel}`)
    // 上游第 k 个带某标签的请求 ↔ 那次 stream() 的第 k 次尝试：key 必须相同
    const sentByChooser = results.every((r) => {
      const attempts = calls[r.tag][0] ?? []
      const sent = reqs.filter((q) => q.tag === r.tag)
      return sent.length === attempts.length && sent.every((q, k) => q.keyLabel === attempts[k].key)
    })
    h.check('W2 十个会话同时撞上已用尽的 A（A 与 B 上都等齐了才乱序回）：十轮都完成、回答来自 B、各是各的标签；DSH 都没有重发',
      !relA.gate.timedOut && !relB.gate.timedOut && results.every((r) => r.end === 'completed' && r.text.includes(`tag=${r.tag} `) && r.text.includes('key=B') && r.llmRetry === 0), results)
    h.check('W2 上游正好 20 个请求，每个 (请求, key) 只出现一次：每个标签恰好 A 一次、B 一次；每个上游请求的 key 正是发出它的那次尝试选的；20 次都经旁观 fetch 的核对放行',
      reqs.length === 2 * n && new Set(pairs).size === pairs.length && Object.values(perTag).every((keys) => JSON.stringify(keys) === '["A","B"]') && sentByChooser
        && data.W2.inner.fetchKeyMatched === 2 * n && data.W2.inner.resolveCalls === 2 * n, { perTag, inner: data.W2.inner })
    h.check('W2 十个请求各在同一次 stream() 里换号，用的都是同一个内层实例；池只真换了一次号（A→B），另外九个跟上已换好的 B；A 记了十个额度标记',
      Object.values(calls).every((cs) => cs.length === 1 && cs[0].length === 2 && cs[0][0].instanceSerial === cs[0][1].instanceSerial)
        && new Set(Object.values(calls).flatMap((cs) => cs[0].map((a) => a.instanceSerial))).size === 1
        && data.W2.pool.switches.length === 1 && data.W2.pool.marks === n
        && Object.values(calls).filter((cs) => cs[0][0].switch?.switched === true).length === 1
        && Object.values(calls).filter((cs) => cs[0][0].switch?.follow === true).length === n - 1 && data.W2.inner.constructions === 1, { pool: data.W2.pool, calls })
  }

  // ── W3：经 llm 服务，一半选 A、一半选 B ──
  {
    const n = 32
    P1.state.set('A', 'kr-switch W3')
    const choice = new Map()
    control.configure({ chooseKey: (o) => choice.get(o.sessionId) })
    const nA = n / 2
    const relA = shuffledRelease(nA, { stepMs: 5 })
    const relB = shuffledRelease(n, { stepMs: 5 })
    up.setPlan(async ({ keyLabel, tag }) => {
      if (keyLabel === 'A') { await relA.hold(tag); return QUOTA }
      await relB.hold(tag)
      return { ok: { text: `answer tag=${tag} key=${keyLabel}` } }
    })
    const items = Array.from({ length: n }, (_, i) => ({ i, want: i % 2 === 0 ? 'A' : 'B', sid: `direct-switch-${i}`, tag: `W3-${i}` }))
    for (const it of items) choice.set(it.sid, it.want)
    const statsBefore = structuredClone(P1.inner.stats)
    const n0 = up.records.length
    const results = await Promise.all(items.map((it) => llmStreamOnce(llm, { provider: 'forge-kimi', text: `r-switch tag=${it.tag} want=${it.want}`, sessionId: it.sid }).then((x) => ({ ...it, finish: x.finish?.kind, text: x.text, thrown: x.thrown }))))
    control.configure({ chooseKey: undefined })
    const reqs = up.since(n0)
    const perTag = Object.fromEntries(items.map((it) => [it.tag, reqs.filter((q) => q.tag === it.tag).map((q) => q.keyLabel)]))
    const st = P1.inner.stats
    data.W3 = {
      gate: { aTimedOut: relA.gate.timedOut, bTimedOut: relB.gate.timedOut }, perTag,
      results: results.map((r) => ({ tag: r.tag, want: r.want, finish: r.finish, text: r.text })),
      inner: { constructions: st.constructions, resolveCalls: st.resolveCalls - statsBefore.resolveCalls, fetchKeyMatched: st.fetchKeyMatched - statsBefore.fetchKeyMatched },
    }
    h.evidence('W3', data.W3)
    h.check('W3 llm 服务一次 32 个（16 个选已用尽的 A、16 个一开始就选 B）：32 个都完成、回答来自 B；选 A 的上游恰好 A、B 各一次，选 B 的只有 B 一次——A 没出现在任何没选它的请求上；上游共 48 个请求，一个内层实例',
      !relA.gate.timedOut && !relB.gate.timedOut && results.every((r) => r.finish === 'stop' && r.text.includes(`tag=${r.tag} `) && r.text.includes('key=B'))
        && items.every((it) => JSON.stringify(perTag[it.tag]) === (it.want === 'A' ? '["A","B"]' : '["B"]')) && reqs.length === nA * 2 + (n - nA)
        && data.W3.inner.fetchKeyMatched === reqs.length && data.W3.inner.constructions === 1, data.W3)
  }
  data.final = { innerStats: control.innerStats(), perRequestStats: control.perRequestStats }
  h.evidence('final-stats', data.final)
  return { W1: data.W1.upstream, W2: Object.keys(data.W2.perTag).length, W3: Object.keys(data.W3.perTag).length }
}
