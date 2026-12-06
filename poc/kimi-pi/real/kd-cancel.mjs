// kd-cancel（第 12 步，4.7 表 kd-cancel 与 kd-reuse-cancel）：真模块，开着自动切换（C1–C4），关着（R1–R3）。
//   kd-cancel：人按停止（agent.cancel({kind:'user'})）时，正在进行的上游请求被中止（假上游看到客户端先断开）。
//     C1 上游连响应头都没回：两条路由各一次。C2 上游出第一块后停住：两条路由各一次。
//     C3 forge-kimi：A 过 1.5 秒才回额度错误，停止在那之前按下 → A 的请求被中止，之后没有 B 的请求，当前 key 仍是 A。
//     C4 forge-kimi：A 立刻回额度错误、换到 B，B 停住不回 → 按停止，B 的请求被中止，这一轮 aborted。
//   kd-reuse-cancel：几个请求同时在池里那一个实例上飞，只停其中一个。
//     R1 四个会话（A、B、A、B：两个在当前 key 是 A 时开始，setCurrent B 后再开始两个），上游出第一块后停住等放行：停第 2 个 →
//        只有它的上游连接被断开；放行后另外三个照常完成、各拿各的回答。
//     R2 四个会话，上游连响应头都还没回：停第 3 个 → 只有它的连接断开；放行后另外三个完成。
//     R3 经 llm 服务八个（各带自己的 AbortSignal；一半在 A、一半在 B），出第一块后停住：中止第 4 个 → 只有它的连接断开；另外七个完成。
import {
  SANDBOX, PROFILE, ENV, ROUTE, BUILTIN,
  startUpstream, installRedirect, prepare, kimiWarnings, turnOn, openSession, sayAndWait, llmStreamOnce,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-cancel',
  item: '4.7 kd-cancel / kd-reuse-cancel',
  title: '真模块：按停止时中止上游请求（也在两把 key 之间）；同时飞的几个请求里停一个只断它自己',
  timeoutMs: 300_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
}

const QUOTA = { httpError: { status: 429, body: { error: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } } } }

export async function run(h) {
  const data = { cases: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const f = await prepare(h, { autoSwitch: true })
  const llm = h.service('llm')
  const reset = async (autoSwitch) => { for (const k of ['A', 'B']) await f.clearCooldown(k); await f.setCurrent('A'); await f.setAutoSwitch(autoSwitch) }

  // ── kd-cancel C1–C4 ──
  async function cancelCase(label, route, plan, { waitKey, afterMs = 300, watchMs = 2000 } = {}) {
    await reset(true)
    const n0 = up.records.length
    up.setPlan(plan)
    const t = await turnOn(h, route, `d-cancel (${label})`, {
      during: async (S) => {
        const target = await up.waitFor((r) => r.n > n0 && (waitKey === undefined || r.keyLabel === waitKey), 20_000)
        await h.sleep(afterMs)
        const cancelAt = Date.now()
        ;(await h.agent(S)).cancel({ kind: 'user' }, { keepInbox: true })
        return { cancelAt, targetN: target.n }
      },
    })
    await h.sleep(watchMs)
    const reqs = up.since(n0)
    const target = reqs.find((r) => r.n === t.during.targetN)
    const out = {
      label, route, turnEnd: t.endReason,
      upstream: reqs.map((r) => ({ n: r.n, key: r.keyLabel, outcome: r.outcome, clientClosedEarly: r.clientClosedEarly, closedAfterCancelMs: r.closedAt === null ? null : r.closedAt - t.during.cancelAt })),
      target: target === undefined ? null : { key: target.keyLabel, clientClosedEarly: target.clientClosedEarly, closedAfterCancelMs: target.closedAt === null ? null : target.closedAt - t.during.cancelAt },
      currentAfter: route === ROUTE ? await f.current() : null,
    }
    h.evidence(`cancel-${label}`, out)
    data.cases[label] = out
    return out
  }
  for (const route of [BUILTIN, ROUTE]) {
    const c1 = await cancelCase(`C1-${route}`, route, () => ({ stall: 'before-headers' }))
    h.check(`C1 ${route}：上游一直不回时按停止 → 这一轮 aborted，上游看到客户端断开（停止后 ${c1.target?.closedAfterCancelMs} ms），上游一个请求`,
      c1.turnEnd.kind === 'aborted' && c1.target?.clientClosedEarly === true && c1.upstream.length === 1, c1)
    const c2 = await cancelCase(`C2-${route}`, route, () => ({ stall: 'after-first', text: 'partial then stall' }))
    h.check(`C2 ${route}：出了第一块内容后停住时按停止 → aborted，上游看到客户端断开（停止后 ${c2.target?.closedAfterCancelMs} ms），上游一个请求`,
      c2.turnEnd.kind === 'aborted' && c2.target?.clientClosedEarly === true && c2.upstream.length === 1, c2)
  }
  const c3 = await cancelCase('C3-forge-before-switch', ROUTE, ({ keyLabel }) => (keyLabel === 'A' ? { ...QUOTA, delayMs: 1500 } : { ok: { text: 'B should never be asked' } }), { waitKey: 'A' })
  h.check('C3 forge-kimi（开着）：A 的额度错误还没到就按停止 → A 的请求被中止，此后没有 B 的请求，当前 key 仍是 A',
    c3.turnEnd.kind === 'aborted' && c3.target?.clientClosedEarly === true && c3.upstream.every((u) => u.key === 'A') && c3.currentAfter === 'A', c3)
  const c4 = await cancelCase('C4-forge-after-switch', ROUTE, ({ keyLabel }) => (keyLabel === 'A' ? QUOTA : { stall: 'before-headers' }), { waitKey: 'B' })
  h.check('C4 forge-kimi（开着）：A 额度用尽、已在同一次 stream() 里换到 B，B 不回时按停止 → B 的请求被中止，这一轮 aborted；上游 A、B 各一个',
    c4.turnEnd.kind === 'aborted' && c4.target?.key === 'B' && c4.target?.clientClosedEarly === true && JSON.stringify(c4.upstream.map((u) => u.key)) === '["A","B"]', c4)

  // ── kd-reuse-cancel R1、R2：四个会话（A、B、A、B），停一个 ──
  async function sessionCase(label, { stage, cancelIndex }) {
    await reset(false)
    const n = 4
    let release
    const released = new Promise((r) => { release = r })
    up.setPlan(async ({ tag, keyLabel }) => {
      if (stage === 'before-headers') { await released; return { ok: { text: `answer tag=${tag} key=${keyLabel}` } } }
      return { okAfterRelease: { text: `answer tag=${tag} key=${keyLabel}`, release: released } }
    })
    const items = []
    for (let i = 0; i < n; i++) items.push({ i, want: i % 2 === 0 ? 'A' : 'B', sid: await openSession(h, ROUTE), tag: `${label}-${i}` })
    const n0 = up.records.length
    const inFlight = (tag) => up.waitFor((r) => r.n > n0 && r.tag === tag && (stage === 'before-headers' || r.outcome.startsWith('holding-after-first')), 20_000)
    let cancelAt = null
    let gotAll
    const allInFlight = new Promise((r) => { gotAll = r })
    const startOne = (it) => sayAndWait(h, it.sid, `r-cancel tag=${it.tag} want=${it.want}`, {
      timeoutMs: 60_000,
      during: it.i !== cancelIndex ? undefined : async () => {
        await allInFlight
        await h.sleep(150)
        cancelAt = Date.now()
        ;(await h.agent(it.sid)).cancel({ kind: 'user' }, { keepInbox: true })
        await h.sleep(500)
        const snapshot = up.since(n0).map((r) => ({ tag: r.tag, key: r.keyLabel, outcome: r.outcome, clientClosedEarly: r.clientClosedEarly, closedAfterCancelMs: r.closedAt === null ? null : r.closedAt - cancelAt }))
        release()
        return snapshot
      },
    }).then((t) => ({ tag: it.tag, want: it.want, end: t.endReason.kind, text: t.text, during: t.during }))
    // 当前 key 是 A 时开始 0、2，到了上游之后 setCurrent B，再开始 1、3（每个请求都从池的当前 key 起步）
    const turns = []
    for (const it of items.filter((x) => x.want === 'A')) turns[it.i] = startOne(it)
    await Promise.all(items.filter((x) => x.want === 'A').map((x) => inFlight(x.tag)))
    await f.setCurrent('B')
    for (const it of items.filter((x) => x.want === 'B')) turns[it.i] = startOne(it)
    await Promise.all(items.map((x) => inFlight(x.tag)))
    gotAll()
    const results = await Promise.all(turns)
    await h.sleep(300)
    const atCancel = results[cancelIndex].during
    const out = {
      label, stage, cancelIndex, atCancel,
      results: results.map(({ during: _d, ...r }) => r),
      upstreamFinal: up.since(n0).map((r) => ({ tag: r.tag, key: r.keyLabel, outcome: r.outcome, clientClosedEarly: r.clientClosedEarly, closedAfterCancelMs: r.closedAt === null ? null : r.closedAt - cancelAt })),
    }
    data[label] = out
    h.evidence(label, out)
    const target = items[cancelIndex].tag
    const t = atCancel.find((r) => r.tag === target)
    const others = atCancel.filter((r) => r.tag !== target)
    h.check(`${label}（${stage}）四个同时在飞（上游 key 依次是各自开始时的当前 key），停第 ${cancelIndex + 1} 个：500 ms 内只有它的上游连接被客户端断开（停止后 ${t?.closedAfterCancelMs} ms），另外三个那时都还开着`,
      atCancel.length === n && atCancel.every((r) => r.key === items.find((x) => x.tag === r.tag)?.want) && t?.clientClosedEarly === true && t.closedAfterCancelMs !== null && t.closedAfterCancelMs < 500
        && others.every((r) => r.clientClosedEarly !== true && r.closedAfterCancelMs === null), atCancel)
    h.check(`${label}（${stage}）停的那一轮 aborted；放行之后另外三轮完成，各拿自己的回答（标签与 key 对得上）`,
      out.results[cancelIndex].end === 'aborted' && out.results.filter((r) => r.tag !== target).every((r) => r.end === 'completed' && r.text.includes(`tag=${r.tag} `) && r.text.includes(`key=${r.want}`))
        && out.upstreamFinal.filter((r) => r.tag !== target).every((r) => r.clientClosedEarly === false), out.results)
  }
  await sessionCase('R1-after-first', { stage: 'after-first', cancelIndex: 1 })
  await sessionCase('R2-before-headers', { stage: 'before-headers', cancelIndex: 2 })

  // ── kd-reuse-cancel R3：经 llm 服务八个 ──
  {
    await reset(false)
    const n = 8
    const cancelIndex = 3
    let release
    const released = new Promise((r) => { release = r })
    up.setPlan(async ({ tag, keyLabel }) => ({ okAfterRelease: { text: `answer tag=${tag} key=${keyLabel}`, release: released } }))
    const items = Array.from({ length: n }, (_, i) => ({ i, want: i < n / 2 ? 'A' : 'B', sid: `direct-cancel-${i}`, tag: `R3-${i}`, controller: new AbortController() }))
    const n0 = up.records.length
    const holding = (it) => up.waitFor((r) => r.n > n0 && r.tag === it.tag && r.outcome.startsWith('holding-after-first'), 20_000)
    const runs = []
    for (const it of items.slice(0, n / 2)) runs[it.i] = llmStreamOnce(llm, { text: `r-cancel tag=${it.tag} want=${it.want}`, sessionId: it.sid, signal: it.controller.signal })
    await Promise.all(items.slice(0, n / 2).map(holding))
    await f.setCurrent('B')
    for (const it of items.slice(n / 2)) runs[it.i] = llmStreamOnce(llm, { text: `r-cancel tag=${it.tag} want=${it.want}`, sessionId: it.sid, signal: it.controller.signal })
    await Promise.all(items.map(holding))
    await h.sleep(150)
    const cancelAt = Date.now()
    items[cancelIndex].controller.abort('kd-reuse-cancel R3')
    await h.sleep(500)
    const atCancel = up.since(n0).map((r) => ({ tag: r.tag, key: r.keyLabel, outcome: r.outcome, clientClosedEarly: r.clientClosedEarly, closedAfterCancelMs: r.closedAt === null ? null : r.closedAt - cancelAt }))
    release()
    const results = await Promise.all(runs)
    const out = { atCancel, results: items.map((it, i) => ({ tag: it.tag, want: it.want, finish: results[i].finish, text: results[i].text, thrown: results[i].thrown })) }
    data.R3 = out
    h.evidence('R3-llm', out)
    const target = items[cancelIndex].tag
    h.check(`R3 llm 服务八个同时（四个 A、四个 B）、出第一块后停住，中止第 4 个：只有它的上游连接断开（${atCancel.find((r) => r.tag === target)?.closedAfterCancelMs} ms），它以 aborted 结束（或抛 ABORTED）；另外七个完成、各拿自己的回答`,
      atCancel.every((r) => r.key === items.find((x) => x.tag === r.tag)?.want) && atCancel.find((r) => r.tag === target)?.clientClosedEarly === true && atCancel.filter((r) => r.tag !== target).every((r) => r.clientClosedEarly !== true)
        && (out.results[cancelIndex].finish?.kind === 'aborted' || out.results[cancelIndex].thrown?.code === 'ABORTED')
        && out.results.filter((r) => r.tag !== target).every((r) => r.finish?.kind === 'stop' && r.text.includes(`tag=${r.tag} `) && r.text.includes(`key=${r.want}`)), out)
  }
  data.warnings = await kimiWarnings(f)
  h.check('整个实验里 describe() 没有 forge-kimi 的告警：停止之后没有任何回调在已结束的上下文或上下文之外要 key、发请求（内层拒绝计数为 0）', data.warnings.length === 0, data.warnings)
}
