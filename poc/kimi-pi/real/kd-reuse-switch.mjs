// kd-reuse-switch（第 12 步，4.7 按池复用的第四项，kr-switch 的 W1–W3）：真模块，开着自动切换；A 出内容前回 429 额度用尽（retry-after 30），
// B 正常回答。每一段开头清掉 A、B 的冷却、当前 key 设回 A。
//   W1 一个会话：一次 stream() 里 A、B 两次尝试；DSH 只见一次请求，没有 llm/retry；当前 key 换成 B，切号一条；实例没多建（v8.queryObjects）。
//   W2 十个会话同时撞上 A（上游等十个都到了才一起回 429、乱序；B 上也等齐了乱序回）：十轮都由 B 完成，上游正好 20 个，每个（请求, key）一次；
//      池只换一次、切号记录一条（第 6 节第三处「跟上」）。
//   W3 llm 服务 32 个：16 个在当前 key 是 A 时开始；池换到 B 之后再开始 16 个。前者上游 A、B 各一次，后者只有 B——A 从没出现在开始时当前已是 B 的请求上。
import {
  SANDBOX, PROFILE, ENV, ROUTE,
  startUpstream, installRedirect, prepare, kimiWarnings, switchesFile, openSession, sayAndWait, llmStreamOnce, shuffledRelease, installedParts, liveCount, settledLiveCount,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-reuse-switch',
  item: '4.7 kd-reuse-switch（kr-switch 的 W1–W3）',
  title: '真模块：出内容前额度用尽，同一次 stream() 里经同一个内层实例换到 B；十个、三十二个同时撞上也一样，池只换一次、key 不串',
  timeoutMs: 300_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
}

const QUOTA = { httpError: { status: 429, body: { error: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } }, headers: { 'retry-after': '30' } } }

export async function run(h) {
  const data = {}
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const f = await prepare(h, { autoSwitch: true })
  const llm = h.service('llm')
  const parts = await installedParts()
  const autoSwitches = () => switchesFile(h).filter((s) => s.by === 'auto')
  const reset = async () => { await f.clearCooldown('A'); await f.clearCooldown('B'); await f.setCurrent('A'); await f.setAutoSwitch(true) }
  const agentRequests = []
  h.on('agent/request', async (payload, next) => { const config = await next(); agentRequests.push(payload.agent.id); return config }, { global: true })
  data.liveBefore = await settledLiveCount(parts.PiAiAdapter)

  // ── W1 ──
  {
    await reset()
    const sw0 = autoSwitches().length
    up.setPlan(({ keyLabel, tag }) => (keyLabel === 'A' ? QUOTA : { ok: { text: `answer tag=${tag} key=${keyLabel}` } }))
    const S = await openSession(h, ROUTE)
    const n0 = up.records.length
    const t = await sayAndWait(h, S, 'r-switch tag=W1 want=A')
    data.W1 = {
      end: t.endReason, text: t.text, upstream: up.since(n0).map((r) => ({ tag: r.tag, key: r.keyLabel, outcome: r.outcome })),
      dsh: { llmRetry: t.events.filter((e) => e.type === 'llm/retry').length, agentRequests: agentRequests.filter((x) => x === S).length },
      current: await f.current(), autoSwitches: autoSwitches().slice(sw0), live: liveCount(parts.PiAiAdapter),
    }
    h.evidence('W1', data.W1)
    h.check('W1 一次 stream() 里两次尝试：上游 A（429 额度）→ B（正常），各一次；这一轮完成、回答来自 B；DSH 只见一次请求、没有重发；当前 key 换成 B，切号一条；实例没多建（活着的 PiAiAdapter 用之前 1 个、之后 2 个）',
      t.endReason.kind === 'completed' && t.text.includes('key=B') && JSON.stringify(data.W1.upstream.map((u) => u.key)) === '["A","B"]' && data.W1.dsh.llmRetry === 0 && data.W1.dsh.agentRequests === 1
        && data.W1.current === 'B' && data.W1.autoSwitches.length === 1 && data.liveBefore === 1 && data.W1.live === 2, { ...data.W1, liveBefore: data.liveBefore })
  }

  // ── W2：十个会话同时 ──
  {
    await reset()
    const n = 10
    const sw0 = autoSwitches().length
    const relA = shuffledRelease(n, { stepMs: 10 })
    const relB = shuffledRelease(n, { stepMs: 10 })
    up.setPlan(async ({ keyLabel, tag }) => {
      if (keyLabel === 'A') { await relA.hold(tag); return QUOTA }
      await relB.hold(tag)
      return { ok: { text: `answer tag=${tag} key=${keyLabel}` } }
    })
    const sids = []
    for (let i = 0; i < n; i++) sids.push(await openSession(h, ROUTE))
    const n0 = up.records.length
    const results = await Promise.all(sids.map((S, i) => sayAndWait(h, S, `r-switch tag=W2-${i} want=A`, { timeoutMs: 90_000 }).then((t) => ({ tag: `W2-${i}`, end: t.endReason.kind, text: t.text, llmRetry: t.events.filter((e) => e.type === 'llm/retry').length }))))
    const reqs = up.since(n0)
    const perTag = Object.fromEntries(results.map((r) => [r.tag, reqs.filter((q) => q.tag === r.tag).map((q) => q.keyLabel)]))
    const pairs = reqs.map((q) => `${q.tag}|${q.keyLabel}`)
    data.W2 = { gate: { aTimedOut: relA.gate.timedOut, bTimedOut: relB.gate.timedOut }, results, perTag, upstream: reqs.length, autoSwitches: autoSwitches().slice(sw0), current: await f.current(), live: liveCount(parts.PiAiAdapter) }
    h.evidence('W2', data.W2)
    h.check('W2 十个会话同时撞上已用尽的 A（A 与 B 上都等齐了才乱序回）：十轮都完成、回答来自 B、各是各的标签；DSH 都没有重发',
      !relA.gate.timedOut && !relB.gate.timedOut && results.every((r) => r.end === 'completed' && r.text.includes(`tag=${r.tag} `) && r.text.includes('key=B') && r.llmRetry === 0), results)
    h.check('W2 上游正好 20 个请求，每个（请求, key）只出现一次：每个标签恰好 A 一次、然后 B 一次',
      reqs.length === 2 * n && new Set(pairs).size === pairs.length && Object.values(perTag).every((keys) => JSON.stringify(keys) === '["A","B"]'), perTag)
    h.check('W2 池只真换了一次（切号记录一条 by:auto，A→B），当前 key 是 B；实例没多建（活着的 PiAiAdapter 还是 2 个）',
      data.W2.autoSwitches.length === 1 && data.W2.autoSwitches[0].from === 'A' && data.W2.autoSwitches[0].to === 'B' && data.W2.current === 'B' && data.W2.live === 2, { autoSwitches: data.W2.autoSwitches, current: data.W2.current, live: data.W2.live })
  }

  // ── W3：经 llm 服务，16 个在 A 时开始，16 个在池换到 B 之后才开始 ──
  {
    await reset()
    const n = 32
    const half = n / 2
    const sw0 = autoSwitches().length
    const relA = shuffledRelease(half, { stepMs: 5 })
    const relB = shuffledRelease(n, { stepMs: 5, timeoutMs: 40_000 })
    up.setPlan(async ({ keyLabel, tag }) => {
      if (keyLabel === 'A') { await relA.hold(tag); return QUOTA }
      await relB.hold(tag)
      return { ok: { text: `answer tag=${tag} key=${keyLabel}` } }
    })
    const items = Array.from({ length: n }, (_, i) => ({ i, early: i < half, tag: `W3-${i}` }))
    const n0 = up.records.length
    const runs = []
    for (const it of items.filter((x) => x.early)) runs[it.i] = llmStreamOnce(llm, { text: `r-switch tag=${it.tag} want=A`, sessionId: `direct-switch-${it.i}` })
    // 等池换到 B（第一个 A 的额度用尽交给号池之后）
    const deadline = Date.now() + 30_000
    while ((await f.current()) !== 'B' && Date.now() < deadline) await h.sleep(5)
    data.W3switchedAt = { current: await f.current(), aArrived: up.since(n0).filter((r) => r.keyLabel === 'A').length }
    for (const it of items.filter((x) => !x.early)) runs[it.i] = llmStreamOnce(llm, { text: `r-switch tag=${it.tag} want=B`, sessionId: `direct-switch-${it.i}` })
    const results = await Promise.all(runs)
    const reqs = up.since(n0)
    const perTag = Object.fromEntries(items.map((it) => [it.tag, reqs.filter((q) => q.tag === it.tag).map((q) => q.keyLabel)]))
    data.W3 = {
      gate: { aTimedOut: relA.gate.timedOut, bTimedOut: relB.gate.timedOut }, perTag, upstream: reqs.length,
      results: items.map((it, i) => ({ tag: it.tag, early: it.early, finish: results[i].finish?.kind, text: results[i].text, thrown: results[i].thrown })),
      autoSwitches: autoSwitches().slice(sw0), live: liveCount(parts.PiAiAdapter), switchedAt: data.W3switchedAt,
    }
    h.evidence('W3', data.W3)
    h.check('W3 llm 服务 32 个（16 个在当前 key 是 A 时开始，16 个在池换到 B 之后才开始）：32 个都完成、回答来自 B；前者上游恰好 A、B 各一次，后者只有 B 一次——A 没出现在开始时当前已是 B 的请求上；上游共 48 个；池只换一次；实例没多建',
      !relA.gate.timedOut && !relB.gate.timedOut && data.W3.results.every((r) => r.finish === 'stop' && r.text.includes(`tag=${r.tag} `) && r.text.includes('key=B'))
        && items.every((it) => JSON.stringify(perTag[it.tag]) === (it.early ? '["A","B"]' : '["B"]')) && reqs.length === half * 2 + half && data.W3.autoSwitches.length === 1 && data.W3.live === 2, data.W3)
  }
  data.warnings = await kimiWarnings(f)
  h.check('整个实验 describe() 没有 forge-kimi 的告警（内层拒绝计数为 0）', data.warnings.length === 0, data.warnings)
}
