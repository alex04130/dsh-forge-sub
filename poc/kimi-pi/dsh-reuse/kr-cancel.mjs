// kr-cancel：r-cancel。池 forge-kimi（A、B、M），0 次重试，自动切换关着。几个请求同时在一个内层实例上飞，只停其中一个：
//   C1  四个会话（A、B、A、B），上游出第一块内容后停住等放行：停第 2 个 → 只有它的上游连接被断开；放行后另外三个照常完成、各拿各的回答。
//   C2  四个会话，上游连响应头都还没回：停第 3 个 → 只有它的连接断开；放行后另外三个完成。
//   C3  经 llm 服务八个（各带自己的 AbortSignal），出第一块后停住：中止第 4 个 → 只有它的连接断开；另外七个完成。
import {
  startUpstream, probe, openSession, sayAndWait, llmStreamOnce,
  KIMI_CODING_PATCH, NO_TITLE_PATCH, PROBE_LINK, env,
} from './kr-lib.mjs'

export const meta = {
  id: 'kr-cancel',
  item: 'r-cancel',
  title: '一个内层实例上同时飞的几个请求，停一个只断它自己的上游连接',
  timeoutMs: 240_000,
  profile: { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: env({ retry: 'zero', autoSwitch: false }),
}

export async function run(h) {
  const data = {}
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const control = probe()
  const llm = h.service('llm')
  const choice = new Map()
  control.configure({ chooseKey: (o) => choice.get(o.sessionId) })

  async function sessionCase(label, { stage, cancelIndex }) {
    const n = 4
    let release
    const released = new Promise((r) => { release = r })
    up.setPlan(async ({ tag, keyLabel }) => {
      if (stage === 'before-headers') { await released; return { ok: { text: `answer tag=${tag} key=${keyLabel}` } } }
      return { okAfterRelease: { text: `answer tag=${tag} key=${keyLabel}`, release: released } }
    })
    const items = []
    for (let i = 0; i < n; i++) {
      const want = i % 2 === 0 ? 'A' : 'B'
      const sid = await openSession(h, 'forge-kimi')
      choice.set(sid, want)
      items.push({ i, want, sid, tag: `${label}-${i}` })
    }
    const n0 = up.records.length
    const inFlight = (tag) => up.waitFor((r) => r.n > n0 && r.tag === tag && (stage === 'before-headers' || r.outcome.startsWith('holding-after-first')), 20_000)
    let cancelAt = null
    const turns = items.map((it) => sayAndWait(h, it.sid, `r-cancel tag=${it.tag} want=${it.want}`, {
      timeoutMs: 60_000,
      during: it.i !== cancelIndex ? undefined : async () => {
        await Promise.all(items.map((x) => inFlight(x.tag)))
        await h.sleep(150)
        cancelAt = Date.now()
        ;(await h.agent(it.sid)).cancel({ kind: 'user' }, { keepInbox: true })
        await h.sleep(500)
        const snapshot = up.since(n0).map((r) => ({ tag: r.tag, key: r.keyLabel, outcome: r.outcome, clientClosedEarly: r.clientClosedEarly, closedAfterCancelMs: r.closedAt === null ? null : r.closedAt - cancelAt }))
        release()
        return snapshot
      },
    }).then((t) => ({ tag: it.tag, want: it.want, end: t.endReason.kind, text: t.text, during: t.during })))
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
    h.check(`${label}（${stage}）停第 ${cancelIndex + 1} 个：500 ms 内只有它的上游连接被客户端断开（停止后 ${t?.closedAfterCancelMs} ms），另外三个那时都还开着`,
      atCancel.length === n && t?.clientClosedEarly === true && t.closedAfterCancelMs !== null && t.closedAfterCancelMs < 500 && others.every((r) => r.clientClosedEarly !== true && r.closedAfterCancelMs === null), atCancel)
    h.check(`${label}（${stage}）停的那一轮 aborted；放行之后另外三轮完成，各拿自己的回答（标签与 key 对得上）`,
      out.results[cancelIndex].end === 'aborted' && out.results.filter((r) => r.tag !== target).every((r) => r.end === 'completed' && r.text.includes(`tag=${r.tag} `) && r.text.includes(`key=${r.want}`))
        && out.upstreamFinal.filter((r) => r.tag !== target).every((r) => r.clientClosedEarly === false), out.results)
  }
  await sessionCase('C1-after-first', { stage: 'after-first', cancelIndex: 1 })
  await sessionCase('C2-before-headers', { stage: 'before-headers', cancelIndex: 2 })

  // ── C3：经 llm 服务 ──
  {
    const n = 8
    const cancelIndex = 3
    let release
    const released = new Promise((r) => { release = r })
    up.setPlan(async ({ tag, keyLabel }) => ({ okAfterRelease: { text: `answer tag=${tag} key=${keyLabel}`, release: released } }))
    const items = Array.from({ length: n }, (_, i) => ({ i, want: i % 2 === 0 ? 'A' : 'B', sid: `direct-cancel-${i}`, tag: `C3-${i}`, controller: new AbortController() }))
    for (const it of items) choice.set(it.sid, it.want)
    const n0 = up.records.length
    const runs = items.map((it) => llmStreamOnce(llm, { provider: 'forge-kimi', text: `r-cancel tag=${it.tag} want=${it.want}`, sessionId: it.sid, signal: it.controller.signal }))
    await Promise.all(items.map((it) => up.waitFor((r) => r.n > n0 && r.tag === it.tag && r.outcome.startsWith('holding-after-first'), 20_000)))
    await h.sleep(150)
    const cancelAt = Date.now()
    items[cancelIndex].controller.abort('kr-cancel C3')
    await h.sleep(500)
    const atCancel = up.since(n0).map((r) => ({ tag: r.tag, key: r.keyLabel, outcome: r.outcome, clientClosedEarly: r.clientClosedEarly, closedAfterCancelMs: r.closedAt === null ? null : r.closedAt - cancelAt }))
    release()
    const results = await Promise.all(runs)
    const out = { atCancel, results: items.map((it, i) => ({ tag: it.tag, want: it.want, finish: results[i].finish, text: results[i].text, thrown: results[i].thrown })) }
    data.C3 = out
    h.evidence('C3-llm', out)
    const target = items[cancelIndex].tag
    h.check(`C3 llm 服务八个同时、出第一块后停住，中止第 4 个：只有它的上游连接断开（${atCancel.find((r) => r.tag === target)?.closedAfterCancelMs} ms），它以 aborted 结束；另外七个完成、各拿自己的回答`,
      atCancel.find((r) => r.tag === target)?.clientClosedEarly === true && atCancel.filter((r) => r.tag !== target).every((r) => r.clientClosedEarly !== true)
        && out.results[cancelIndex].finish?.kind === 'aborted' && out.results.filter((r) => r.tag !== target).every((r) => r.finish?.kind === 'stop' && r.text.includes(`tag=${r.tag} `)), out)
  }
  const st = control.innerStats()['forge-kimi']
  h.evidence('final-stats', { innerStats: control.innerStats(), perRequestStats: control.perRequestStats })
  h.check('整个实验只有一个内层实例；停止之后没有任何回调在已结束的上下文或上下文之外要 key、发请求', st.constructions === 1 && Object.keys(st.resolveThrew).length === 0 && Object.keys(st.fetchRefused).length === 0, st)
  return { C1: data['C1-after-first'].atCancel, C2: data['C2-before-headers'].atCancel }
}
