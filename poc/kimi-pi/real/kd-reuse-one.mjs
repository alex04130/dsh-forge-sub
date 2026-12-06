// kd-reuse-one（第 12 步，4.7 按池复用的第一项，kr-one 的 O、C 段）：真模块经 DSH，两把 key、四个会话，依次 8 轮、同时 4 轮；
// 中途经 DSH 的凭据服务给 A 换值，再撤掉。
//   - 每个请求都从池的当前 key 起步：依次的 8 轮前各 setCurrent 一次（A、B 交替）；同时的 4 轮里两个在当前 key 是 A 时开始，到了上游之后
//     setCurrent B 再开始两个（上游等齐 4 个才乱序回）。上游每个请求的 key 就是它那一轮开始时的当前 key，每个会话拿到自己那一轮的回答。
//   - 正式内层的实例只建一次：v8.queryObjects 数进程里活着的 PiAiAdapter（先 GC），第一次用之前 1 个（自带 kimi-coding 的），之后一直 2 个；
//     resolveModel 经同一个实例（DSH 的 resolveModelInfo 走 forge-kimi 的 resolveModel），个数不涨。正式内层的 stats() 不交出来，所以数实例。
//   - 换值：credentials.set(A 的引用名, A2) 之后下一轮上游收到 A2，credentials.unset 之后回到进程环境里的 A；实例没重建。
//   - 拒绝计数 0：describe() 里没有 forge-kimi 那一句（有拒绝就会写「forge-kimi 的内层拒绝过请求：…」）。
import {
  SANDBOX, PROFILE, ENV, ROUTE, KIMI_MODEL, KEYS, REFS,
  startUpstream, installRedirect, prepare, kimiWarnings, openSession, sayAndWait, shuffledRelease, installedParts, liveCount, catalogSnapshot,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-reuse-one',
  item: '4.7 kd-reuse-one（kr-one 的 O、C 段）',
  title: '真模块：一个号池一个内层实例——12 轮都用它、key 跟着各轮开始时的当前 key；换 key 的值不重建；目录经同一个实例',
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
  const f = await prepare(h, { autoSwitch: false })
  const parts = await installedParts()
  const credentials = h.service('credentials')
  const settled = async () => { const seq = [liveCount(parts.PiAiAdapter)]; for (let i = 0; i < 8; i++) { await h.sleep(250); seq.push(liveCount(parts.PiAiAdapter)); if (seq.at(-1) === seq.at(-2)) break } return seq.at(-1) }
  data.liveBefore = await settled()
  let release = null
  up.setPlan(async ({ tag, keyLabel }) => {
    if (release !== null && /^par-/.test(tag ?? '')) await release.hold(tag)
    return { ok: { text: `answer tag=${tag} key=${keyLabel}` } }
  })
  const sessions = []
  for (let i = 0; i < 4; i++) sessions.push(await openSession(h, ROUTE))

  // ── 依次 8 轮 ──
  const turns = []
  const n0 = up.records.length
  for (let k = 1; k <= 8; k++) {
    const want = k % 2 === 1 ? 'A' : 'B'
    await f.setCurrent(want)
    const t = await sayAndWait(h, sessions[(k - 1) % 4], `r-one sequential tag=seq-${k} want=${want}`)
    turns.push({ tag: `seq-${k}`, want, end: t.endReason.kind, text: t.text })
  }
  data.liveAfterSequential = liveCount(parts.PiAiAdapter)
  // ── 同时 4 轮 ──
  release = shuffledRelease(4, { stepMs: 15 })
  await f.setCurrent('A')
  const par = []
  const startPar = (i, want) => sayAndWait(h, sessions[i], `r-one parallel tag=par-${i} want=${want}`).then((t) => ({ tag: `par-${i}`, want, end: t.endReason.kind, text: t.text }))
  par.push(startPar(0, 'A'), startPar(1, 'A'))
  await up.waitUntil((recs) => recs.filter((r) => r.tag === 'par-0' || r.tag === 'par-1').length === 2)
  await f.setCurrent('B')
  par.push(startPar(2, 'B'), startPar(3, 'B'))
  turns.push(...(await Promise.all(par)))
  data.parallelGate = { timedOut: release.gate.timedOut, answered: release.answered }
  release = null
  const reqs = up.since(n0)
  data.turns = turns
  data.upstream = reqs.map((r) => ({ n: r.n, tag: r.tag, want: r.want, key: r.keyLabel, outcome: r.outcome }))
  data.liveAfterParallel = liveCount(parts.PiAiAdapter)
  h.check('O 12 轮（8 轮依次 + 4 轮同时）都正常结束，每个会话收到的是自己那一轮的回答（tag 对得上）',
    turns.length === 12 && turns.every((t) => t.end === 'completed' && t.text.includes(`tag=${t.tag} `)), turns)
  h.check('O 上游 12 个请求，每个带的正是它那一轮开始时的当前 key（依次 A、B 交替；同时的 4 个里两个 A、两个 B，等齐了才乱序回）',
    reqs.length === 12 && reqs.every((r) => r.keyLabel === r.want) && !data.parallelGate.timedOut, { upstream: data.upstream, gate: data.parallelGate })
  h.check('O 正式内层只建了一个实例：第一次用之前活着的 PiAiAdapter 是 1 个（自带 kimi-coding 的），依次 8 轮之后、同时 4 轮之后都是 2 个',
    data.liveBefore === 1 && data.liveAfterSequential === 2 && data.liveAfterParallel === 2, { before: data.liveBefore, afterSequential: data.liveAfterSequential, afterParallel: data.liveAfterParallel })

  // ── 中途换值：A → A2，再撤掉 ──
  await f.setCurrent('A')
  const rotN = up.records.length
  await credentials.set(REFS.A, KEYS.A2)
  const r1 = await sayAndWait(h, sessions[0], 'r-one rotate tag=rot-1 want=A')
  await credentials.unset(REFS.A)
  const r2 = await sayAndWait(h, sessions[0], 'r-one rotate tag=rot-2 want=A')
  data.rotation = { upstream: up.since(rotN).map((r) => ({ tag: r.tag, key: r.keyLabel })), ends: [r1.endReason.kind, r2.endReason.kind], live: liveCount(parts.PiAiAdapter) }
  h.check('O 两轮之间经凭据服务换了 A 的值：下一轮上游收到的是新值（A2），撤掉后再下一轮又是原值（A）；实例没有重建（活着的还是 2 个）',
    JSON.stringify(data.rotation.upstream) === JSON.stringify([{ tag: 'rot-1', key: 'A2' }, { tag: 'rot-2', key: 'A' }]) && data.rotation.ends.every((e) => e === 'completed') && data.rotation.live === 2, data.rotation)

  // ── C：目录经同一个实例 ──
  const llm = h.service('llm')
  const infos = []
  for (let i = 0; i < 5; i++) {
    try { const info = await llm.resolveModelInfo(ROUTE, KIMI_MODEL); infos.push({ id: info.id, provider: info.provider, inputModalities: info.inputModalities }) } catch (error) { infos.push({ error: String(error?.message ?? error) }) }
  }
  const snap = await catalogSnapshot(h)
  data.catalog = { infos, forge: { listModels: snap.watch[ROUTE].listModels, inPicker: snap.watch[ROUTE].inPicker }, live: liveCount(parts.PiAiAdapter), upstreamDuringCatalog: up.records.length - rotN - 2 }
  h.check('C resolveModel 经同一个实例（DSH 的 resolveModelInfo 五次、目录快照一次）：都给出 kimi-for-coding、只收文字；活着的实例还是 2 个；目录调用一个上游请求也没发',
    infos.every((x) => x.id === KIMI_MODEL && x.provider === ROUTE && JSON.stringify(x.inputModalities) === '["text"]') && data.catalog.live === 2 && data.catalog.upstreamDuringCatalog === 0
      && Array.isArray(data.catalog.forge.listModels) && data.catalog.forge.listModels.length === 6, data.catalog)
  data.warnings = await kimiWarnings(f)
  h.check('拒绝计数 0：describe() 里没有 forge-kimi 的告警', data.warnings.length === 0, data.warnings)
  h.evidence('kd-reuse-one', data)
}
