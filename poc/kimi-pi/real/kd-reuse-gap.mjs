// kd-reuse-gap（第 12 步，4.7 按池复用的第五项，kb-switch）：真模块，开着自动切换。一次 stream() 在 A 上撞到额度用尽（出内容前），
// 路由交给号池、号池答 switch，路由经凭据服务取 B 的值，再开 B 的尝试。在凭据服务的 resolve 第一次查 B 的引用名那一刻
// （A 的上下文已关、B 的还没建）同时做：
//   - 同步起 8 个新请求，经 setImmediate 从别人家的帧里再起 8 个；
//   - 把池的当前 key 翻到 A、3 ms 后翻回 B（setCurrent）；
//   - 从别人家的帧里中止 3 个，对 2 个调外层迭代器的 return()；
//   - 起 20 个 listModels（登记的适配器对象，从别人家的帧里）。
// 另有 10 个请求在上游收到它的 A 请求之后按 同步 / 微任务 / setImmediate / 1 / 2 / 3 / 5 / 8 / 12 / 20 ms 中止。
// 请求都直接经插件登记的适配器对象（不经会话），外层每一次 next() 都从随机的「别的异步上下文」里推（kb-lib 的那几种；别人家的帧是包在
// globalThis.fetch 外的那一层在别的请求的上游请求发出时拍下的）。每个请求的上游回答带一个独一无二的 retry-after。
// 真模块的尝试记录、上下文、观察都在路由与内层里面，不交出来；所以「每个标签的第 k 个上游请求带的是第 k 次尝试的 key」照两把 key 的结构核：
// 每个标签的上游请求至多 2 个、同一把 key 至多一次、只有 A、A→B、B 三种次序（B 不会失败，所以不会有 B→A），被中止的请求在 B 上带的就是 B。
import {
  SANDBOX, PROFILE, ENV, ROUTE, KIMI_MODEL, REFS,
  startUpstream, installRedirect, installFrameTap, makeCaller, FOREIGN_MODES, prepare, kimiWarnings, switchesFile, registeredAdapter, sleep, rand, pick,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-reuse-gap',
  item: '4.7 kd-reuse-gap（kb-switch）',
  title: '真模块：换号空隙里的新请求、翻号、取消、扫时刻的 abort、listModels——key 不串、listModels 只回 6 个、拒绝计数 0',
  timeoutMs: 200_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
}

export async function run(h) {
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const tap = installFrameTap()
  h.defer(() => tap.restore())
  const f = await prepare(h, { autoSwitch: true })
  const adapter = registeredAdapter(h)
  const callIn = makeCaller({ tap })
  const modes = FOREIGN_MODES.filter((m) => !m.startsWith('decoy'))
  const credentials = h.service('credentials')
  const uniqOf = (tag, k) => `${tag.replace(/\D/g, '').padStart(3, '0')}${k}${tag.charCodeAt(0)}`
  const results = []
  const acs = new Map()
  const its = new Map()
  const sweep = new Map()
  const OFFSETS = ['sync', 'microtask', 'immediate', 1, 2, 3, 5, 8, 12, 20]
  const events = []
  const perTagN = new Map()

  up.setPlan(async ({ tag, keyLabel }) => {
    const k = (perTagN.get(tag) ?? 0) + 1
    perTagN.set(tag, k)
    const retryAfter = uniqOf(tag, k)
    if (keyLabel === 'A') {
      const off = sweep.get(tag)
      if (off !== undefined) {
        const ac = acs.get(tag)
        const fire = () => { ac?.abort('kd sweep abort'); events.push({ at: Date.now(), what: 'sweep-abort', tag, off }) }
        if (off === 'sync') fire()
        else if (off === 'microtask') queueMicrotask(fire)
        else if (off === 'immediate') setImmediate(fire)
        else setTimeout(fire, off)
      }
      await sleep(rand(0, 10))
      return { httpError: { status: 429, body: { error: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } }, headers: { 'retry-after': retryAfter } } }
    }
    await sleep(rand(5, 40))
    return { ok: { text: `answer tag=${tag} key=${keyLabel}`, chunkDelayMs: rand(0, 6) }, retryAfter }
  })

  async function drive(tag, { useModes = [pick(modes), pick(modes)] } = {}) {
    const ac = new AbortController()
    acs.set(tag, ac)
    const it = adapter.stream({ provider: ROUTE, model: KIMI_MODEL, sessionId: `kd-gap-${tag}`, messages: [{ role: 'user', content: [{ type: 'text', text: `kd gap tag=${tag}` }] }], signal: ac.signal })[Symbol.asyncIterator]()
    its.set(tag, it)
    const chunks = []
    let thrown = null
    let step = 0
    try {
      for (;;) {
        const r = callIn(useModes[step % useModes.length], () => it.next(), { tag })
        const res = await r.promise
        if (res.done) break
        chunks.push(res.value)
        step += 1
      }
    } catch (error) { thrown = { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 200) } }
    const out = { tag, chunks: chunks.length, text: chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), finish: chunks.find((c) => c.type === 'finish')?.reason ?? null, thrown }
    results.push(out)
    return out
  }

  // 第一次取 B 的值：就是「A 已关、B 还没建」的空隙
  const originalResolve = credentials.resolve
  let inGapFired = false
  const gapLaunched = []
  const catalogResults = []
  credentials.resolve = function (ref) {
    if (ref === REFS.B && !inGapFired) {
      inGapFired = true
      events.push({ at: Date.now(), what: 'gap-open (first resolve of B)' })
      for (let i = 0; i < 8; i++) gapLaunched.push(drive(`G${i}`))
      void f.setCurrent('A').then(() => events.push({ at: Date.now(), what: 'flip to A' }))
      setTimeout(() => { void f.setCurrent('B').then(() => events.push({ at: Date.now(), what: 'flip back to B' })) }, 3)
      for (let i = 0; i < 8; i++) { const t = `H${i}`; setImmediate(() => { const fr = tap.foreignFrame(null); const go = () => gapLaunched.push(drive(t)); if (fr) fr.run(go); else go() }) }
      for (const t of ['W2', 'W5', 'W9']) { const r = callIn(pick(modes), async () => { acs.get(t)?.abort('kd gap abort'); return null }, { tag: t }); events.push({ what: 'gap-abort', tag: t, used: r.used }) }
      for (const t of ['W3', 'W7']) { const r = callIn(pick(modes), () => its.get(t).return(undefined), { tag: t }); events.push({ what: 'gap-return', tag: t, used: r.used }); r.promise.catch(() => {}) }
      for (let i = 0; i < 20; i++) { const r = callIn(pick(modes), () => adapter.listModels(ROUTE), { tag: `L${i}` }); gapLaunched.push(Promise.resolve(r.promise).then((v) => catalogResults.push(v.length), (e) => catalogResults.push(`error:${e?.code}`))) }
    }
    return originalResolve.call(this, ref)
  }
  h.defer(() => { if (credentials.resolve !== originalResolve) delete credentials.resolve })

  const sw0 = switchesFile(h).filter((s) => s.by === 'auto').length
  const n0 = up.records.length
  const wave = []
  for (let i = 0; i < 16; i++) wave.push(drive(`W${i}`))
  for (let i = 0; i < OFFSETS.length; i++) { const t = `S${i}`; sweep.set(t, OFFSETS[i]); wave.push(drive(t, { useModes: [pick(modes)] })) }
  await Promise.all(wave)
  for (let i = 0; i < 100 && gapLaunched.length < 36; i++) await sleep(20)
  await Promise.all(gapLaunched)
  await sleep(300)
  delete credentials.resolve
  const recs = up.since(n0)

  const problems = []
  const tags = [...new Set(results.map((r) => r.tag))]
  const seqOf = (tag) => recs.filter((r) => r.tag === tag).map((r) => r.keyLabel)
  for (const tag of tags) {
    const s = seqOf(tag)
    const ok = s.length === 0 || JSON.stringify(s) === '["A"]' || JSON.stringify(s) === '["A","B"]' || JSON.stringify(s) === '["B"]'
    if (!ok) problems.push({ kind: 'key-sequence-not-allowed', tag, keys: s })
  }
  const unknown = recs.filter((r) => !tags.includes(r.tag))
  for (const r of results) {
    if (r.finish?.kind === 'stop' && !(r.text.includes(`tag=${r.tag} `) && r.text.includes('key=B'))) problems.push({ kind: 'answer-not-own', tag: r.tag, text: r.text })
  }
  const sweepRows = [...sweep.entries()].map(([tag, off]) => { const r = results.find((x) => x.tag === tag); return { tag, off, upstream: seqOf(tag), finish: r?.finish?.kind ?? null, thrown: r?.thrown?.code ?? null } })
  const summary = {
    requests: results.length, upstream: recs.length,
    byPattern: Object.entries(tags.reduce((m, t) => { const r = results.find((x) => x.tag === t); const k = `${seqOf(t).join('→') || '-'}:${r.finish?.kind ?? r.thrown?.code ?? '?'}`; m[k] = (m[k] ?? 0) + 1; return m }, {})),
    autoSwitches: switchesFile(h).filter((s) => s.by === 'auto').slice(sw0),
    catalog: catalogResults, events, framesTaken: tap.frames.length,
    clientClosedEarly: recs.filter((r) => r.clientClosedEarly).map((r) => ({ tag: r.tag, key: r.keyLabel })),
  }
  const warnings = await kimiWarnings(f)
  h.evidence('switch-gap', { summary, problems, sweepRows, unknownUpstream: unknown.map((r) => r.tag), warnings, results: results.map((r) => ({ tag: r.tag, finish: r.finish?.kind ?? null, failure: r.finish?.failure ?? null, thrown: r.thrown, text: r.text })), upstream: recs.map((r) => ({ n: r.n, tag: r.tag, key: r.keyLabel, retryAfter: r.retryAfter, outcome: r.outcome, clientClosedEarly: r.clientClosedEarly })) })
  h.check('换号空隙里（A 已关、B 未建的那一刻）同步与经别人家的帧起 16 个新请求、翻号 A→B、中止三个、return() 两个、20 个 listModels，另 10 个按时刻扫 abort：每个标签的上游请求只有 A、A→B、B 三种次序（至多 2 个、同一把 key 至多一次），没有不属于任何请求的上游请求；完成的都拿到自己的回答、来自 B',
    inGapFired && problems.length === 0 && unknown.length === 0 && results.length >= 42, { inGapFired, problems: problems.slice(0, 8), requests: results.length, upstream: recs.length, byPattern: summary.byPattern })
  h.check('listModels 在空隙里从别人家的帧里调 20 次，都回 6 个（目录调用不发上游请求）；拒绝计数 0（describe() 没有 forge-kimi 的告警）',
    catalogResults.length === 20 && catalogResults.every((v) => v === 6) && warnings.length === 0, { catalog: catalogResults, warnings })
  h.check('扫时刻的 abort：被 abort 的请求要么在 A 上就结束、要么根本没发 B、要么发的 B 带的就是 B（没有一个把 A 带到第二次尝试上）',
    sweepRows.every((r) => r.upstream.length <= 2 && (r.upstream[1] === undefined || r.upstream[1] === 'B') && (r.upstream[0] === undefined || r.upstream[0] === 'A' || r.upstream[0] === 'B')), sweepRows)
  h.note(`空隙：${summary.events.filter((e) => /gap|flip/.test(e.what)).map((e) => e.what).join('，')}；次序分布 ${JSON.stringify(summary.byPattern)}；自动切号 ${summary.autoSwitches.length} 条；拍到别人家的帧 ${summary.framesTaken} 个`)
}
