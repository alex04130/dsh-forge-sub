// mem.mjs：r-memory（独立 Node 进程，不经 DSH；用 DSH 安装里那两个包，经 mem-run.sh 软链过来）。不联网：上游是本进程里回环上的假服务。
//   node --expose-gc mem.mjs <pool | per-request> <结果.json> [DSH_HOME 临时目录]
// 同一条外层路径（route.js 的 adapter.stream），内层要么是一个池一个实例（pool），要么每次尝试 new 一个（per-request）：
//   预热 100 个 → gc → 基线；3,000 个依次 → gc；3,000 个同时（一次全发出去）→ gc；再空闲 6 秒（让 keep-alive 连接关掉）→ gc。
// 每个点记堆（heapUsed / external / arrayBuffers / rss）、活着的请求上下文与内层实例（FinalizationRegistry 计数 + WeakRef 普查），
// 并核对每个请求上游收到的 key 正是它选的、回答是它自己的。
import { createKimiRoute } from './probe/route.js'
import { startUpstream, KEYS, KIMI_MODEL } from './kr-lib.mjs'

if (typeof globalThis.gc !== 'function') { console.error('要用 node --expose-gc 跑'); process.exit(2) }
const mode = process.argv[2] === 'per-request' ? 'per-request' : 'pool'
const outFile = process.argv[3]
const dshHome = process.argv[4] ?? `/tmp/kr-mem-${process.pid}`
const N = Number(process.env.KR_MEM_N ?? 3000)

const VALUES = { FORGE_KIMI_KEY_A: KEYS.A, FORGE_KIMI_KEY_B: KEYS.B }
const control = createKimiRoute({ credentials: () => ({ resolve: async (ref) => (VALUES[ref] === undefined ? undefined : { value: VALUES[ref] }) }), dshHome, inner: mode, pools: 'forge-kimi=A,B' })
control.census.keepWeakRefs = true
control.configure({ keepCalls: 0, chooseKey: (o) => (Number(String(o.sessionId).slice(4)) % 2 === 0 ? 'A' : 'B') })
const up = await startUpstream({ lean: true })
up.setPlan(({ tag, keyLabel }) => ({ ok: { text: `t=${tag} k=${keyLabel}`, chunkDelayMs: 1 } }))
const adapter = control.adapters.get('forge-kimi')

let wrongAnswers = 0
let thrown = 0
async function one(i) {
  const want = i % 2 === 0 ? 'A' : 'B'
  let text = ''
  try {
    for await (const c of adapter.stream({ provider: 'forge-kimi', model: KIMI_MODEL, sessionId: `mem-${i}`, messages: [{ role: 'user', content: [{ type: 'text', text: `tag=m${i} want=${want}` }] }] })) {
      if (c.type === 'text-delta') text += c.text
    }
  } catch { thrown += 1 }
  if (!(text.includes(`t=m${i} `) && text.endsWith(`k=${want}`))) wrongAnswers += 1
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function settle() { for (let i = 0; i < 6; i++) { globalThis.gc(); await sleep(60) } }
function checkUpstream() {
  const recs = up.records.splice(0)
  return { requests: recs.length, keyMismatch: recs.filter((r) => r.keyLabel !== r.want).length, clientClosedEarly: recs.filter((r) => r.clientClosedEarly).length }
}
async function point(label, extra = {}) {
  await settle()
  const m = process.memoryUsage()
  if (process.env.KR_MEM_SNAPSHOT_DIR) {
    // 先量再拍：快照只给 retainers.mjs 找「谁拉住了还活着的上下文」
    // （在 weakLive() 之前拍：deref() 会让对象在本轮任务里保持存活，先 deref 再拍会把它们算成被拉住）
    const { writeHeapSnapshot } = await import('node:v8')
    writeHeapSnapshot(`${process.env.KR_MEM_SNAPSHOT_DIR}/${label}.heapsnapshot`)
  }
  return {
    label, at: Date.now(),
    heapUsedMB: +(m.heapUsed / 1048576).toFixed(2), externalMB: +(m.external / 1048576).toFixed(2), arrayBuffersMB: +(m.arrayBuffers / 1048576).toFixed(2), rssMB: +(m.rss / 1048576).toFixed(1),
    census: control.census.snapshot(), weak: control.census.weakLive(),
    innerConstructions: mode === 'pool' ? control.innerStats()['forge-kimi'].constructions : control.perRequestStats.constructions,
    ...extra,
  }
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
const stats = mode === 'pool' ? control.innerStats() : null
await up.close()
points.push(await point('after-upstream-closed'))
const result = {
  mode, n: N, node: process.version, execArgv: process.execArgv, asyncContextFrame: !process.execArgv.includes('--no-async-context-frame'),
  totalMs: Date.now() - t0, wrongAnswers, thrown, points, innerStats: stats, perRequestStats: control.perRequestStats,
}
const { writeFileSync } = await import('node:fs')
if (outFile) writeFileSync(outFile, JSON.stringify(result, null, 2) + '\n')
const fmt = (p) => `${p.label.padEnd(26)} heap ${String(p.heapUsedMB).padStart(7)} MB  ext ${String(p.externalMB).padStart(6)}  rss ${String(p.rssMB).padStart(6)}  live ctx ${p.weak.live.context}/${p.weak.tracked.context} (fin ${p.census.finalized.context})  live inst ${p.weak.live.instance}/${p.weak.tracked.instance}  constructions ${p.innerConstructions}${p.upstream ? `  upstream ${p.upstream.requests} mismatch ${p.upstream.keyMismatch}` : ''}${p.ms ? `  ${p.ms} ms` : ''}`
console.log(`mode=${mode} n=${N} acf=${result.asyncContextFrame} wrongAnswers=${wrongAnswers} thrown=${thrown} total=${result.totalMs}ms`)
for (const p of points) console.log(fmt(p), p.weak.sample.length > 0 ? `  e.g. ${p.weak.sample.map((s) => `${s.id}${s.closed ? '(closed' : '(OPEN'}${s.keyCleared ? ',no key)' : ',HAS KEY)'}`).join(' ')}` : '')
