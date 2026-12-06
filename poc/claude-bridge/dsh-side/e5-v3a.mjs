// e5-v3a：03 §8 V3 第一件——200000 窗口下，每步一个 10 / 30 / 50 KB 的工具结果、各 150 步，DSH 交给适配器的请求
// 什么时候不再是「上一请求 + 追加」（那一步桥就得重建），越线时只裁剪还是摘要，越线后请求尾部是什么形状。
//
// 做法：探针路由 e5-win（窗口 200000，不报 defaultMaxTokens），模型每步调一次 e5_blob（返回 N KB 文字），一回合 150 步。
// 每个请求记下每条消息「模型看得到的部分」的指纹（角色、内容、工具调用 id；不含消息 id）与 token-meter 当时的读数。
// 相邻两个请求比：前一个的全部消息都原样在后一个的开头就是「只追加」（桥 continue）；否则「对不上」（桥 rebuild），
// 记下第一处不同、那之间的 compaction 事件、被裁的结果有没有已经交给过模型、尾部形状。
// usage 报得很小，压力按 DSH 自己的估价算（lib.mjs 的说明）。缺省档案（dsh-base 的 cordis.patch.yml）照旧：
// spill-policy maxInlineTokens 12500、tool-result-pruner 8192 / 4096 / 1024、compaction-basic 缺省（阈值比 0.8、headroom 65536）。
// 附加一组（不在方案的表里）：30 KB、模型报 defaultMaxTokens 32000，看阈值怎样跟着变。
import { createProbeRoute, proveIsolation, brief } from './lib.mjs'

export const meta = { id: 'e5-v3a', item: 'E5/V3a', title: 'E5 V3a：200000 窗口下 10/30/50 KB × 150 步的越线与尾部形状', timeoutMs: 1_700_000 }

const RUNS = [
  { label: '10kb', kb: 10, model: 'w200k' },
  { label: '30kb', kb: 30, model: 'w200k' },
  { label: '50kb', kb: 50, model: 'w200k' },
  { label: '30kb-max32k', kb: 30, model: 'w200k-max32k', extra: true },
]
const STEPS = 150
// MB §4.2 的模拟（W = 200000、阈值 134464、保留尾部 32000、基础 2 万 token、每步助手 300 token）给的第一轮重建步
const SIMULATED = {
  10: [42, 59, 66, 69, 70],
  30: [16, 28, 37, 44, 50, 55, 59, 62, 64, 66, 70],
  50: [10, 18, 25, 31, 37, 42, 46, 50, 53, 56, 58, 60, 62, 64, 70],
}

function blob(kb, k) {
  const total = kb * 1024
  const filler = 'abcdefghijklmnopqrstuvwxyz 0123456789 ABCDEFGHIJKLMNOPQRSTUVWXYZ the quick brown fox jumps over the lazy dog '
  let out = ''
  let line = 0
  while (out.length < total) {
    const head = `e5 ${kb}KB blob k=${k} line ${String(line).padStart(4, '0')}: `
    out += (head + filler).slice(0, 99) + '\n'
    line++
  }
  return out.slice(0, total)
}

const isCompaction = (e) => e.type.startsWith('compaction/')

export async function run(h) {
  await proveIsolation(h)
  const probe = createProbeRoute(h, {
    route: 'e5-win',
    models: { w200k: { contextWindow: 200_000 }, 'w200k-max32k': { contextWindow: 200_000, defaultMaxTokens: 32_000 } },
    digest: true,
    onRequest: (rec) => {
      if (rec.sessionId === null) return
      rec.eventSeq = h.lastSeq(rec.sessionId)
      try { rec.pressure = h.ctx.get('tokenMeter').measure(h.ctx.get('agents').get(rec.sessionId).session).totalTokens } catch (error) { rec.pressure = `error: ${error?.message}` }
    },
  }).install()
  h.registerTool({
    name: 'e5_blob',
    description: 'Return a block of plain text of the requested size in KB.',
    parameters: { type: 'object', properties: { kb: { type: 'number' }, k: { type: 'number' } }, required: ['kb', 'k'] },
    execute: async ({ kb, k }) => blob(kb, k),
  })

  const out = {}
  for (const { label, kb, model, extra } of RUNS) {
    const S = await probe.session({ preset: 'standard', model })
    let n = 0
    probe.script(S, () => {
      n++
      return n <= STEPS ? { text: `step ${n}`, toolCalls: [{ name: 'e5_blob', args: { kb, k: n } }] } : { text: `done after ${STEPS} blobs` }
    })
    const before = h.lastSeq(S)
    const t0 = Date.now()
    await h.say(S, `[e5-v3a ${label}] read ${STEPS} blobs, one per step`)
    const end = await h.waitTurnEnd(S, { afterSeq: before, timeoutMs: 900_000 })
    await h.waitIdle(S, { timeoutMs: 120_000 })
    const ms = Date.now() - t0

    const reqs = probe.of({ sessionId: S, purpose: null })
    const events = h.events(S)
    const bySeq = new Map(events.map((e) => [e.seq, e]))
    const callIdOfSeq = (seq) => { const e = bySeq.get(seq); return e?.data?.message?.toolCallId ?? e?.data?.message?.source?.callId ?? null }
    const steps = []
    for (let i = 1; i < reqs.length; i++) {
      const prev = reqs[i - 1].digest
      const cur = reqs[i].digest
      let common = 0
      while (common < prev.length && common < cur.length && prev[common].hash === cur[common].hash) common++
      const between = events.filter((e) => e.seq > reqs[i - 1].eventSeq && e.seq <= reqs[i].eventSeq)
      const prunes = between.filter((e) => e.type === 'compaction/prune')
      const sentCallIds = new Set(prev.filter((m) => m.role === 'tool').map((m) => m.callId))
      const prunedCallIds = prunes.flatMap((e) => (e.data?.shadowedSeqs ?? []).map(callIdOfSeq))
      const prunedAlreadySent = prunedCallIds.filter((id) => sentCallIds.has(id)).length
      const summary = between.some((e) => e.type === 'compaction/summary')
      const crossing = common < prev.length
      if (!crossing && prunes.length === 0 && !summary) continue
      const span = Math.min(prev.length, cur.length)
      const changed = []
      for (let j = 0; j < span; j++) if (prev[j].hash !== cur[j].hash) changed.push(j)
      steps.push({
        step: i + 1, // 本回合第几个主请求（第 1 个带着人话，第 k 个带着 k-1 个结果）
        crossing,
        pressureBefore: reqs[i - 1].pressure,
        pressureNow: reqs[i].pressure,
        pruned: prunedCallIds.length,
        prunedAlreadySent,
        summary,
        firstDiff: crossing ? common : null,
        firstDiffWas: crossing ? { role: prev[common]?.role ?? null, kind: prev[common]?.kind ?? null, chars: prev[common]?.chars ?? null } : null,
        prevCount: prev.length,
        curCount: cur.length,
        changedInPlace: changed.length,
        changedRoles: [...new Set(changed.map((j) => prev[j].role))],
        systemChanged: prev[0]?.hash !== cur[0]?.hash,
        tail: reqs[i].last,
        lastFour: cur.slice(-4).map((m) => `${m.role}:${m.kind ?? ''}`),
      })
    }
    const crossings = steps.filter((s) => s.crossing)
    const crossingSteps = crossings.map((s) => s.step)
    const firstSummary = crossings.find((s) => s.summary)?.step ?? Infinity
    const firstToolReq = reqs.find((r) => r.digest.some((m) => m.role === 'tool'))
    const unexplained = crossings.filter((s) => s.pruned === 0 && !s.summary)
    const prunedSentNoCrossing = steps.filter((s) => !s.crossing && s.prunedAlreadySent > 0)
    const prunedFreshOnly = steps.filter((s) => !s.crossing && s.pruned > 0 && s.prunedAlreadySent === 0).map((s) => s.step)
    const crossingWithoutSentPrune = crossings.filter((s) => !s.summary && s.prunedAlreadySent === 0)
    const compactionEvents = events.filter((e) => ['compaction/start', 'compaction/summary', 'compaction/end'].includes(e.type)).map((e) => {
      const b = brief(e)
      if (e.type === 'compaction/summary') b.data = { shadowedSeqCount: e.data.shadowedSeqs?.length, shadowedTokenCount: e.data.shadowedTokenCount, provider: e.data.provider, model: e.data.model, maxTokens: e.data.maxTokens ?? null }
      return b
    })
    const d = {
      label,
      extra: extra === true,
      model,
      sessionId: S,
      turnEnd: end.data.reason,
      durationMs: ms,
      mainRequests: reqs.length,
      summaryRequests: probe.of({ sessionId: S, purpose: 'compaction' }).length,
      // 自动压缩的摘要请求（一次性调用）里，stream() 拿不拿得到发起者与工作目录（G23 的一次性一侧）
      summaryRequestViews: probe.of({ sessionId: S, purpose: 'compaction' }).map((r) => ({ initiatorIsSession: r.initiator === S, cwdReadable: r.initiatorCwd !== null })),
      toolCharsAtModel: firstToolReq?.digest.find((m) => m.role === 'tool')?.chars ?? null,
      crossingCount: crossings.length,
      crossingSteps,
      firstCrossing: crossingSteps[0] ?? null,
      firstRoundSteps: crossingSteps.filter((s) => s <= firstSummary),
      simulatedFirstRound: extra ? null : SIMULATED[kb],
      summarySteps: crossings.filter((s) => s.summary).map((s) => s.step),
      pruneOnlyCrossingSteps: crossings.filter((s) => !s.summary).map((s) => s.step),
      prunedFreshOnlySteps: prunedFreshOnly,
      gaps: crossingSteps.slice(1).map((s, i) => s - crossingSteps[i]),
      tails: crossings.reduce((acc, s) => { const key = `${s.summary ? 'summary' : 'prune'} → ${s.tail?.role}:${s.tail?.kind ?? ''}`; acc[key] = (acc[key] ?? 0) + 1; return acc }, {}),
      maxPressureSeen: Math.max(...reqs.map((r) => (typeof r.pressure === 'number' ? r.pressure : 0))),
      pressureSeries: reqs.map((r, i) => [i + 1, r.pressure, r.digest.length]),
      compactionEvents,
      steps,
    }
    out[label] = d
    h.evidence(`v3a-${label}`, d)
    h.check(`[${label}] 一回合跑满 ${STEPS} 次工具调用、正常结束`, reqs.length === STEPS + 1 && end.data.reason?.kind === 'completed', { mainRequests: reqs.length, reason: end.data.reason })
    h.check(`[${label}] 每一处「对不上」都由 compaction 引起（裁了已交给模型的结果，或摘要）；不越线就只追加`, unexplained.length === 0 && crossingWithoutSentPrune.length === 0, { unexplained: unexplained.map((s) => s.step), crossingWithoutSentPrune: crossingWithoutSentPrune.map((s) => s.step) })
    h.check(`[${label}] 裁了已交给模型的结果，下一个请求一定对不上`, prunedSentNoCrossing.length === 0, { prunedSentNoCrossing: prunedSentNoCrossing.map((s) => s.step) })
    h.note(`${label}：主请求 ${reqs.length}，对不上 ${crossings.length} 次，首次第 ${crossingSteps[0] ?? '-'} 步；第一轮 ${JSON.stringify(d.firstRoundSteps)}${extra ? '' : `（模拟 ${JSON.stringify(SIMULATED[kb])}）`}；摘要在 ${JSON.stringify(d.summarySteps)}；只裁了最新结果、不用重建的步 ${prunedFreshOnly.length} 个；结果到模型时 ${d.toolCharsAtModel} 字符；尾部 ${JSON.stringify(d.tails)}；最高读数 ${d.maxPressureSeen}；用时 ${(ms / 1000).toFixed(1)}s`)
  }
  return Object.fromEntries(Object.entries(out).map(([k, d]) => [k, { crossingSteps: d.crossingSteps, summarySteps: d.summarySteps, tails: d.tails }]))
}
