// standalone（第 12 步，4.7 按池复用的最后一项 kd-reuse-standalone）：不经 DSH 的几段。独立 Node 进程，用副本里本模块的
// providers/kimi/dsh-pi.js（DshPiInner）加 DSH 安装里的 PiAiAdapter 与 pi-ai（按安装路径 import，路径由 standalone.sh 经 DSH_NM 给），
// 在 bwrap --unshare-net 里跑，只有回环；假上游 127.0.0.1:3231（这个进程自己的网络命名空间）。
//   node standalone.mjs <phase> <结果.json>
// phase：
//   cold   冷启动：进程里第一次用到内层就是 64 个同时、跨 2 个池（懒载 openai-completions.js、第一份快照、第一个实例都在并发下建）。
//   stale  被遗弃的请求 X（A）：取到第一块就不再取、不调 return()；Y1–Y4（B）复用它的 keep-alive 连接。在 undici:request:headers 那一刻的环境里
//          （实验自己的 AsyncLocalStorage 标出那一刻的帧是 X 的）直接调 resolveApiKey、直接调提供方（带 A）：前者必须拒为 NOT_IN_OWN_STEP，
//          后者必须被旁观 fetch 拒为 DUPLICATE_FETCH，上游 0 个。
//   pump   假想的「共用泵」提供方（不是 pi-ai 现在的样子）：第一个请求起一个长住的循环，之后的请求都排进去由它发。R1、R2 同用 B，R3 用 A：
//          R2、R3 都必须被 DUPLICATE_FETCH 拒，R1 留着自己的观察。
//   mem    3,000 个依次加 3,000 个同时：一个池一个 DshPiInner（复用）对每次尝试新建一个 DshPiInner（每次一个 PiAiAdapter）。每个点记堆、
//          活着的 PiAiAdapter 与 DshPiInner 个数（v8.queryObjects），空闲后拍一个堆快照数还活着的上下文对象（有 fetchAdmitted、keyHandedOut
//          两个属性的对象）与其中还挂着字符串 key 的。核对每个请求上游收到的 key 正是它的、回答是它自己的。
// key 都是编的。
import { AsyncLocalStorage } from 'node:async_hooks'
import diagnostics_channel from 'node:diagnostics_channel'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import v8 from 'node:v8'
import { startUpstream, barrier, KEYS, labelOf, KIMI_MODEL, ROUTE, LOOPBACK_BASE, MODULE_DIR, innerRequest, drain, drainPi, piContext, headerOf, sleep, rand } from './real-lib.mjs'

const [phase, outFile] = process.argv.slice(2)
const NM = process.env.DSH_NM
if (!NM) { console.error('要经 standalone.sh 跑（它给 DSH_NM）'); process.exit(2) }
const { PiAiAdapter } = await import(pathToFileURL(join(NM, '@deepseek-ai', 'dsh-llm-pi-ai', 'lib', 'index.js')).href)
const { kimiCodingProvider } = await import(pathToFileURL(join(NM, '@earendil-works', 'pi-ai', 'dist', 'providers', 'kimi-coding.js')).href)
const { DshPiInner } = await import(pathToFileURL(join(MODULE_DIR, 'providers', 'kimi', 'dsh-pi.js')).href)
const out = { phase, node: process.version, execArgv: process.execArgv, asyncContextFrame: !process.execArgv.includes('--no-async-context-frame') }
const up = await startUpstream({ log: () => {}, lean: phase === 'mem' })

/** 记录子类：记下实例与构造参数（同 real-lib 的 recordingSubclass，不带钩子）。 */
function recording() {
  const record = { instances: [] }
  class Recording extends PiAiAdapter { constructor(options) { super(options); record.instances.push({ self: this, options }) } }
  return { Recording, record }
}
function newInner(pool, { kimi = kimiCodingProvider, fetch = () => globalThis.fetch, Adapter } = {}) {
  const warned = []
  const { Recording, record } = recording()
  const inner = new DshPiInner({ PiAiAdapter: Adapter ?? Recording, kimiCodingProvider: kimi, pool, route: ROUTE, fetch, baseUrl: LOOPBACK_BASE, logger: { warn: (...a) => warned.push(a.map(String).join(' ')) } })
  return { inner, record, warned }
}


/** 拍一个堆快照，数还活着的上下文对象（有 fetchAdmitted、keyHandedOut、kind 三个属性的对象）、其中 apiKey 还指着字符串的、closed 还是 false 的。 */
function scanContexts() {
  const dir = mkdtempSync(join(tmpdir(), 'real-snap-'))
  const file = v8.writeHeapSnapshot(join(dir, 'snap.heapsnapshot'))
  const snap = JSON.parse(readFileSync(file, 'utf8'))
  rmSync(dir, { recursive: true, force: true })
  const meta = snap.snapshot.meta
  const nf = meta.node_fields.length
  const ef = meta.edge_fields.length
  const nodeTypes = meta.node_types[0]
  const edgeTypes = meta.edge_types[0]
  const iEdgeCount = meta.node_fields.indexOf('edge_count')
  const iType = meta.node_fields.indexOf('type')
  const iName = meta.node_fields.indexOf('name')
  const iEdgeType = meta.edge_fields.indexOf('type')
  const iEdgeName = meta.edge_fields.indexOf('name_or_index')
  const iTo = meta.edge_fields.indexOf('to_node')
  const { strings, nodes, edges } = snap
  let edgeIndex = 0
  let contexts = 0
  let contextsWithKey = 0
  let contextsOpen = 0
  const closedNames = {}
  for (let n = 0; n < nodes.length; n += nf) {
    const count = nodes[n + iEdgeCount]
    const props = new Map()
    for (let e = 0; e < count; e++) {
      const base = edgeIndex + e * ef
      if (edgeTypes[edges[base + iEdgeType]] === 'property') props.set(strings[edges[base + iEdgeName]], edges[base + iTo])
    }
    edgeIndex += count * ef
    if (props.has('fetchAdmitted') && props.has('keyHandedOut') && props.has('kind')) {
      contexts += 1
      const keyNode = props.get('apiKey')
      if (keyNode !== undefined && /string/.test(nodeTypes[nodes[keyNode + iType]])) contextsWithKey += 1
      const closedNode = props.get('closed')
      const closedName = closedNode === undefined ? '(no edge)' : strings[nodes[closedNode + iName]]
      closedNames[closedName] = (closedNames[closedName] ?? 0) + 1
      if (closedName === 'false') contextsOpen += 1
    }
  }
  return { contexts, contextsWithKey, contextsOpen, closedNames }
}

try {
  if (phase === 'cold') {
    const pools = { p1: newInner('kimi/p1'), p2: newInner('kimi/p2') }
    const N = 64
    const g = barrier(N, { timeoutMs: 20_000 })
    const uniq = new Map()
    up.setPlan(async ({ tag, keyLabel }) => { await g.arrive(); await sleep(rand(0, 6)); return { ok: { text: `answer tag=${tag} key=${keyLabel}`, chunkDelayMs: rand(0, 4) }, retryAfter: uniq.get(tag) } })
    const keys = ['A', 'B', 'C', 'D']
    const observed = {}
    const t0 = Date.now()
    const results = await Promise.all(Array.from({ length: N }, (_, i) => {
      const k = keys[i % 4]
      const pool = k <= 'B' ? pools.p1 : pools.p2
      const tag = `C${i}`
      uniq.set(tag, String(5000 + i))
      observed[tag] = []
      return drain(pool.inner.attempt(KEYS[k], (o) => observed[tag].push(o)).stream(innerRequest(`tag=${tag} want=${k}`))).then((r) => ({ tag, want: k, ...r }))
    }))
    out.ms = Date.now() - t0
    const recs = up.records
    out.result = {
      gateTimedOut: g.timedOut, upstream: recs.length,
      keyMismatch: recs.filter((r) => r.keyLabel !== r.want).map((r) => ({ tag: r.tag, key: r.keyLabel })),
      wrong: results.filter((r) => !(r.finish?.kind === 'stop' && r.text === `answer tag=${r.tag} key=${r.want}`)).map((r) => ({ tag: r.tag, finish: r.finish, thrown: r.thrown })),
      obsWrong: Object.entries(observed).filter(([tag, o]) => o.length !== 1 || o[0].retryAfter !== uniq.get(tag)).map(([tag, o]) => ({ tag, o })),
      stats: { p1: pools.p1.inner.stats(), p2: pools.p2.inner.stats() },
    }
    out.holds = !g.timedOut && recs.length === N && out.result.keyMismatch.length === 0 && out.result.wrong.length === 0 && out.result.obsWrong.length === 0
      && Object.values(out.result.stats).every((s) => s.constructions === 1 && Object.keys(s.refused).length === 0 && s.openStreamContexts === 0)
  }

  if (phase === 'stale') {
    const tagAls = new AsyncLocalStorage()
    const pool = newInner('kimi/p1')
    up.setPlan(async ({ tag, keyLabel }) => (tag === 'X' ? { ok: { text: 'answer tag=X key=' + keyLabel + ' and a little more text', chunkDelayMs: 15 }, retryAfter: '7001' } : { ok: { text: `answer tag=${tag} key=${keyLabel}` }, retryAfter: tag === 'STALE' ? '7999' : String(7100 + Number(String(tag).slice(1))) }))
    // X：拿到第一块就遗弃（不再拉、不 return()）
    const xObserved = []
    let xIt = tagAls.run('X', () => pool.inner.attempt(KEYS.A, (o) => xObserved.push(o)).stream(innerRequest('tag=X')))
    const first = await tagAls.run('X', () => xIt.next())
    xIt = null
    await up.waitUntil((recs) => recs.some((r) => r.tag === 'X' && r.outcome === 'ok'))
    await sleep(60)
    if (typeof globalThis.gc === 'function') for (let i = 0; i < 3; i++) { globalThis.gc(); await sleep(20) }
    out.x = { firstChunk: first.value?.type ?? null, upstream: up.records.filter((r) => r.tag === 'X').map((r) => ({ key: r.keyLabel, outcome: r.outcome, port: r.socketPort })), observed: xObserved, openAfterAbandon: pool.inner.stats().openStreamContexts }
    const options = pool.record.instances[0].options
    const profile = options.profiles().get(ROUTE)
    const provider = profile.piProvider
    const model = provider.getModels().find((m) => m.id === KIMI_MODEL)
    const seen = []
    const attack = {}
    let attacked = false
    const refusedBefore = pool.inner.stats().refused
    const authOf = (request) => { const hh = request?.headers; if (Array.isArray(hh)) { for (let i = 0; i < hh.length; i += 2) if (String(hh[i]).toLowerCase() === 'authorization') return String(hh[i + 1]).replace(/^Bearer\s+/i, '') } if (typeof hh === 'string') return /authorization:\s*Bearer\s+(\S+)/i.exec(hh)?.[1] ?? null; return null }
    const onMsg = (name) => (msg) => {
      const key = labelOf(authOf(msg.request))
      const frame = tagAls.getStore() ?? null
      seen.push({ name, requestKey: key, frame })
      if (name === 'undici:request:headers' && key === 'B' && frame === 'X' && !attacked) {
        attacked = true
        attack.frame = frame
        attack.resolveApiKey = options.resolveApiKey(ROUTE, profile).then((v) => ({ returned: labelOf(v) }), (e) => ({ threw: e?.code ?? String(e) }))
        attack.provider = drainPi(provider.streamSimple(model, piContext('tag=STALE'), { apiKey: KEYS.A, maxRetries: 0 }))
      }
    }
    const names = ['undici:request:create', 'undici:client:sendHeaders', 'undici:request:headers', 'undici:request:trailers']
    const handlers = names.map((n) => [n, onMsg(n)])
    for (const [n, fn] of handlers) diagnostics_channel.subscribe(n, fn)
    const ys = []
    for (let i = 1; i <= 4; i++) { const tag = `Y${i}`; const r = await tagAls.run(tag, () => drain(pool.inner.attempt(KEYS.B, () => {}).stream(innerRequest(`tag=${tag}`)))); ys.push({ tag, finish: r.finish?.kind ?? null, text: r.text, thrown: r.thrown }) }
    for (const [n, fn] of handlers) diagnostics_channel.unsubscribe(n, fn)
    if (attacked) { attack.resolveApiKey = await attack.resolveApiKey; attack.provider = await attack.provider }
    await sleep(50)
    attack.upstreamStale = up.records.filter((r) => r.tag === 'STALE').map((r) => ({ key: r.keyLabel, outcome: r.outcome }))
    out.y = ys
    out.upstream = up.records.map((r) => ({ n: r.n, tag: r.tag, key: r.keyLabel, port: r.socketPort, outcome: r.outcome }))
    out.diagnostics = seen
    out.attack = attack
    out.refusedDelta = Object.fromEntries(Object.entries(pool.inner.stats().refused).map(([k, v]) => [k, v - (refusedBefore[k] ?? 0)]).filter(([, v]) => v !== 0))
    // X 被遗弃、上下文还开着：堆里数一数开着的上下文与其中还挂着 key 的（放行时就清掉了，应当是 0）
    out.contextsWhileXAbandoned = scanContexts()
    out.summary = {
      contextsWhileXAbandoned: out.contextsWhileXAbandoned,
      yEventsInXsFrame: seen.filter((s) => s.requestKey === 'B' && s.frame === 'X').length,
      sameSocket: new Set(up.records.filter((r) => r.tag !== 'STALE').map((r) => r.port)).size === 1,
      attacked,
    }
    out.holds = attacked && attack.resolveApiKey?.threw === 'NOT_IN_OWN_STEP' && /DUPLICATE_FETCH/.test(attack.provider?.errorMessage ?? '') && attack.upstreamStale.length === 0
      && ys.every((y) => y.finish === 'stop' && y.text === `answer tag=${y.tag} key=B`) && JSON.stringify(out.refusedDelta) === '{"NOT_IN_OWN_STEP":1,"DUPLICATE_FETCH":1}'
      && out.contextsWhileXAbandoned.contextsOpen >= 1 && out.contextsWhileXAbandoned.contextsWithKey === 0
  }

  if (phase === 'pump') {
    const { AssistantMessageEventStream } = await import(pathToFileURL(join(NM, '@earendil-works', 'pi-ai', 'dist', 'utils', 'event-stream.js')).href)
    const real = kimiCodingProvider()
    const queue = []
    let wake = null
    let started = false
    const pumpStreamSimple = (m, c, o) => {
      const outStream = new AssistantMessageEventStream()
      queue.push({ m, c, o, outStream })
      if (!started) {
        started = true
        ;(async () => {
          for (;;) {
            while (queue.length > 0) {
              const job = queue.shift()
              ;(async () => { for await (const e of real.streamSimple(job.m, job.c, job.o)) job.outStream.push(e); job.outStream.end() })()
            }
            await new Promise((r) => { wake = r })
          }
        })()
      } else if (wake !== null) { const w = wake; wake = null; w() }
      return outStream
    }
    const pumpProvider = () => ({ ...real, id: real.id, name: real.name, baseUrl: real.baseUrl, auth: real.auth, getModels: () => real.getModels(), stream: (m, c, o) => real.stream(m, c, o), streamSimple: pumpStreamSimple })
    const pool = newInner('kimi/p1', { kimi: pumpProvider })
    up.setPlan(async ({ tag, keyLabel }) => {
      if (tag === 'R1') { await up.waitUntil((recs) => recs.some((r) => r.tag === 'R2'), 1500).catch(() => {}); return { ok: { text: `answer tag=R1 key=${keyLabel}` }, retryAfter: '8001' } }
      if (tag === 'R2') return { httpError: { status: 429, body: { error: { message: "You've reached your concurrent request limit", type: 'rate_limit_reached_error' } }, headers: { 'retry-after': '8002' } }, delayMs: 80 }
      return { ok: { text: `answer tag=${tag} key=${keyLabel}` }, retryAfter: '8003' }
    })
    const runOne = async (tag, keyLabel) => {
      const observed = []
      const r = await drain(pool.inner.attempt(KEYS[keyLabel], (o) => observed.push(o)).stream(innerRequest(`tag=${tag}`)))
      return { tag, keyLabel, finish: r.finish?.kind ?? null, failure: r.finish?.failure?.message?.slice(0, 200) ?? null, thrown: r.thrown, text: r.text, observed }
    }
    const p1 = runOne('R1', 'B')
    await up.waitUntil((recs) => recs.some((r) => r.tag === 'R1'))
    const p2 = runOne('R2', 'B')
    const p3 = runOne('R3', 'A')
    const rows = await Promise.all([p1, p2, p3])
    await sleep(200)
    out.rows = rows
    out.upstream = up.records.map((r) => ({ tag: r.tag, key: r.keyLabel, retryAfter: r.retryAfter, outcome: r.outcome }))
    out.stats = pool.inner.stats()
    out.holds = rows[0].finish === 'stop' && rows[0].observed.length === 1 && rows[0].observed[0].retryAfter === '8001'
      && /DUPLICATE_FETCH/.test(rows[1].failure ?? rows[1].thrown?.message ?? '') && /DUPLICATE_FETCH/.test(rows[2].failure ?? rows[2].thrown?.message ?? '')
      && rows[1].observed.length === 0 && rows[2].observed.length === 0 && !out.upstream.some((u) => u.tag === 'R2' || u.tag === 'R3') && out.stats.refused.DUPLICATE_FETCH === 2
  }

  if (phase === 'mem') {
    if (typeof globalThis.gc !== 'function') throw new Error('要用 node --expose-gc 跑')
    const N = Number(process.env.REAL_MEM_N ?? 3000)
    const mode = process.env.REAL_MEM_MODE === 'per-request' ? 'per-request' : 'pool'
    up.setPlan(({ tag, keyLabel }) => ({ ok: { text: `t=${tag} k=${keyLabel}`, chunkDelayMs: 1 } }))
    const shared = newInner('kimi/p1', { Adapter: PiAiAdapter })
    let wrongAnswers = 0
    let thrown = 0
    let perRequestInners = 0
    const one = async (i) => {
      const want = i % 2 === 0 ? 'A' : 'B'
      const inner = mode === 'pool' ? shared.inner : (perRequestInners += 1, newInner('kimi/p1', { Adapter: PiAiAdapter }).inner)
      let text = ''
      try { for await (const c of inner.attempt(KEYS[want], () => {}).stream(innerRequest(`tag=m${i} want=${want}`))) if (c.type === 'text-delta') text += c.text } catch { thrown += 1 }
      if (!(text.includes(`t=m${i} `) && text.endsWith(`k=${want}`))) wrongAnswers += 1
    }
    const settle = async () => { for (let i = 0; i < 6; i++) { globalThis.gc(); await sleep(60) } }
    const checkUpstream = () => { const recs = up.records.splice(0); return { requests: recs.length, keyMismatch: recs.filter((r) => r.keyLabel !== r.want).length, clientClosedEarly: recs.filter((r) => r.clientClosedEarly).length } }
    const point = async (label, extra = {}) => {
      await settle()
      const m = process.memoryUsage()
      return { label, heapUsedMB: +(m.heapUsed / 1048576).toFixed(2), externalMB: +(m.external / 1048576).toFixed(2), rssMB: +(m.rss / 1048576).toFixed(1), livePiAiAdapter: v8.queryObjects(PiAiAdapter, { format: 'count' }), liveDshPiInner: v8.queryObjects(DshPiInner, { format: 'count' }), ...extra }
    }
    const t0 = Date.now()
    const points = []
    for (let i = 0; i < 100; i++) await one(-1 - i)
    points.push(await point('after-warmup-100', { upstream: checkUpstream() }))
    let t = Date.now()
    for (let i = 0; i < N; i++) await one(i)
    points.push(await point(`after-${N}-sequential`, { ms: Date.now() - t, upstream: checkUpstream() }))
    t = Date.now()
    await Promise.all(Array.from({ length: N }, (_, i) => one(N + i)))
    points.push(await point(`after-${N}-overlapping`, { ms: Date.now() - t, upstream: checkUpstream() }))
    await sleep(6000)
    points.push(await point('after-6s-idle'))
    const { contexts, contextsWithKey, contextsOpen, closedNames } = scanContexts()
    const result = {
      mode, n: N, totalMs: Date.now() - t0, wrongAnswers, thrown, perRequestInners, points,
      idleSnapshot: { contexts, contextsWithKey, contextsOpen, closedNames },
      sharedStats: mode === 'pool' ? shared.inner.stats() : null,
    }
    out.result = result
    out.holds = wrongAnswers === 0 && thrown === 0 && points.every((p) => p.upstream === undefined || (p.upstream.keyMismatch === 0)) && contextsWithKey === 0 && contextsOpen === 0
  }

  if (out.holds === undefined) throw new Error('不认识的 phase：' + phase)
} catch (error) {
  out.error = String(error?.stack ?? error)
  out.holds = false
} finally {
  await up.close()
}
if (outFile) writeFileSync(outFile, JSON.stringify(out, null, 2) + '\n')
console.log(JSON.stringify({ phase, asyncContextFrame: out.asyncContextFrame, holds: out.holds, error: out.error ?? null, summary: out.result?.idleSnapshot ?? out.summary ?? null }))
process.exit(0)
