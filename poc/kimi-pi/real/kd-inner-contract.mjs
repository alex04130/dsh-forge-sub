// kd-inner-contract（第 12 步，4.7 表新的一行）：端口 KimiInner 的契约（副本里的 tests/contracts/kimi-inner.contract.js）在真 DSH 里
// 对真内层跑。内层是副本里 providers/kimi/dsh-pi.js 的 loadDshPi({ baseUrl: 回环 }) 给的（DSH 安装里那一份 PiAiAdapter 与 pi-ai，
// 每一条契约各载一次、各有自己的内层）。harness.answer 给回环上的假上游排回答：
//   { text } → 一段正常的 SSE；{ failure: 样本 } / { failureAfterFirst: 样本 } → 照载入到的那一对版本的夹具（tests/fixtures/kimi/sets.mjs 的 SETS）的 upstream 回（状态码、
//   content-type、retry-after、正文或 SSE 事件、之后正常结束还是断开）；{ stall } → 连响应头都不回，直到客户端断开。
// harness.seen 是这一条契约开始以来上游按到达先后收到的请求的 authorization。
// test(name, fn)：依次 await fn()，抛出的断言错误记成一条不过的检查，没抛记成一条过的。
// 契约里「出内容前的失败」那 11 条就是「11 种失败交来的 message、code 与夹具逐字相同」（块逐块 deepEqual 夹具）。
import assert from 'node:assert/strict'
import { SANDBOX, PROFILE, ENV, LOOPBACK_BASE, startUpstream, moduleFile, headerOf } from './real-lib.mjs'

export const meta = {
  id: 'kd-inner-contract',
  item: '4.7 kd-inner-contract',
  title: '端口 KimiInner 的契约在真 DSH 里对真内层（loadDshPi，DSH 的 PiAiAdapter 与 pi-ai）跑；11 种失败与夹具逐字相同',
  timeoutMs: 240_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
}

export async function run(h) {
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const dshPi = await moduleFile('providers/kimi/dsh-pi.js')
  const contract = await moduleFile('tests/contracts/kimi-inner.contract.js')
  // 先载一次看装着的是哪一对版本，再挑那一对的夹具；没有这一套就记一条不过，不拿别的套顶
  const { SETS } = await moduleFile('tests/fixtures/kimi/sets.mjs')
  const probe = await dshPi.loadDshPi({ fetch: () => globalThis.fetch, logger: { warn: () => {} }, baseUrl: LOOPBACK_BASE })
  const versions = probe.ok ? probe.versions : null
  const set = SETS.find((entry) => entry.dshPi === versions?.dshPi && entry.piAi === versions?.piAi)
  h.check('载入到的这一对版本有自己的一套夹具', set !== undefined, { versions, reason: probe.ok ? null : probe.reason, sets: SETS.map((entry) => entry.dshPi + '_' + entry.piAi) })
  if (set === undefined) return
  const fixtures = set.failures
  /** key → 排好的回答（同一把 key 按到达先后答）。 */
  const queues = new Map()
  up.setPlan(({ key }) => {
    const step = queues.get(key)?.shift()
    if (step === undefined) return { httpError: { status: 500, body: { error: { message: 'kd-inner-contract: nothing scripted for this key', type: 'unscripted' } } } }
    if ('text' in step) return { ok: { text: step.text } }
    if ('failure' in step) return { spec: fixtures.beforeOutput[step.failure].upstream }
    if ('failureAfterFirst' in step) return { spec: fixtures.afterOutput[step.failureAfterFirst].upstream }
    if ('stall' in step) return { stall: 'before-headers' }
    return { httpError: { status: 500, body: { error: { message: 'kd-inner-contract: unknown step', type: 'unscripted' } } } }
  })
  const loads = []
  const makeHarness = async () => {
    queues.clear()
    const from = up.records.length
    const warned = []
    const state = await dshPi.loadDshPi({ fetch: () => globalThis.fetch, logger: { warn: (...a) => warned.push(a.map(String).join(' ')) }, baseUrl: LOOPBACK_BASE })
    loads.push(state.ok ? { ok: true, warnings: state.warnings, versions: state.versions } : { ok: false, reason: state.reason })
    if (!state.ok) throw new Error('loadDshPi 不可用：' + state.reason)
    return {
      inner: state.inner,
      answer: (apiKey, step) => { if (!queues.has(apiKey)) queues.set(apiKey, []); queues.get(apiKey).push(step) },
      seen: () => up.records.slice(from).map((r) => ({ authorization: headerOf(r, 'authorization') ?? '' })),
      close: async () => {
        const stats = state.inner.stats()
        if (Object.keys(stats.refused).length > 0 || stats.openStreamContexts !== 0 || warned.length > 0) {
          throw new Error('这一条用完时内层的计数不干净：' + JSON.stringify({ refused: stats.refused, openStreamContexts: stats.openStreamContexts, warned }))
        }
      },
    }
  }
  const tests = []
  contract.run({ test: (name, fn) => { tests.push({ name, fn }) }, assert }, '真内层（DSH 的 PiAiAdapter，经 loadDshPi）', makeHarness, set)
  const results = []
  for (const t of tests) {
    const t0 = Date.now()
    try {
      await t.fn()
      results.push({ name: t.name, ok: true, ms: Date.now() - t0 })
      h.check(t.name, true, null)
    } catch (error) {
      results.push({ name: t.name, ok: false, ms: Date.now() - t0, error: String(error?.message ?? error).slice(0, 2000) })
      h.check(t.name, false, { error: String(error?.message ?? error).slice(0, 2000), actual: error?.actual, expected: error?.expected })
    }
  }
  h.evidence('contract', { tests: results, loads: loads.map((l) => (l.ok ? { ok: true, warnings: l.warnings } : l)), upstreamRequests: up.records.length })
  h.note(`契约 ${results.length} 条，过 ${results.filter((r) => r.ok).length} 条；每条各载一次内层（${loads.length} 次，都 ok：${loads.every((l) => l.ok && l.warnings.length === 0)}）`)
}
