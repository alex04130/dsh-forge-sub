// e5-v3a-maxtokens：附加（不在方案 E5 的表里）。e5-v3a 的 30kb-max32k 那组看到：模型目录报的 defaultMaxTokens 会进
// compaction-basic 的阈值（compaction-basic/src/config.ts:191：min(窗口 × 0.8, 窗口 − 预留输出 − headroom 65536)）。
// CLI 自己每次请求带 max_tokens 128000（方案 G27），桥的目录若照报，阈值会怎样、DSH 怎样表现。
// 每组 10 KB × 40 步，窗口 200000，defaultMaxTokens 分别不报、32000、64000、128000。
import { createProbeRoute, proveIsolation, brief } from './lib.mjs'

export const meta = { id: 'e5-v3a-maxtokens', item: 'E5/V3a（附加）', title: 'E5 V3a 附加：目录报的 defaultMaxTokens 对压缩阈值的影响', timeoutMs: 300_000 }

const VARIANTS = [['none', undefined], ['32k', 32_000], ['64k', 64_000], ['128k', 128_000]]
const STEPS = 40
const blob = (k) => (`e5 10KB blob k=${k} ` + 'abcdefghijklmnopqrstuvwxyz 0123456789 the quick brown fox jumps over the lazy dog\n'.repeat(140)).slice(0, 10 * 1024)

export async function run(h) {
  await proveIsolation(h)
  const models = Object.fromEntries(VARIANTS.map(([k, v]) => [`m-${k}`, { contextWindow: 200_000, ...(v === undefined ? {} : { defaultMaxTokens: v }) }]))
  const probe = createProbeRoute(h, { route: 'e5-mt', models, onRequest: (rec) => { if (rec.sessionId === null) return; try { rec.pressure = h.ctx.get('tokenMeter').measure(h.ctx.get('agents').get(rec.sessionId).session).totalTokens } catch { rec.pressure = null } } }).install()
  h.registerTool({ name: 'e5_blob10', description: 'Return 10 KB of text.', parameters: { type: 'object', properties: { k: { type: 'number' } }, required: ['k'] }, execute: async ({ k }) => blob(k) })
  const data = {}
  for (const [k] of VARIANTS) {
    const S = await probe.session({ preset: 'standard', model: `m-${k}` })
    let n = 0
    probe.script(S, () => (++n <= STEPS ? { text: `s${n}`, toolCalls: [{ name: 'e5_blob10', args: { k: n } }] } : { text: 'done' }))
    const before = h.lastSeq(S)
    await h.say(S, `[e5-v3a-maxtokens ${k}] go`)
    const end = await h.waitTurnEnd(S, { afterSeq: before, timeoutMs: 120_000 }).then((e) => e.data.reason).catch((e) => ({ notEnded: String(e.message) }))
    await h.waitIdle(S, { timeoutMs: 30_000 }).catch(() => null)
    const ev = h.events(S).filter((e) => e.seq > before)
    const reqs = probe.of({ sessionId: S, purpose: null })
    data[k] = {
      turnEnd: end,
      mainRequests: reqs.length,
      summaries: ev.filter((e) => e.type === 'compaction/summary').length,
      compactionErrors: ev.filter((e) => e.type === 'compaction/end' && e.data?.error).map((e) => String(e.data.error).slice(0, 300)),
      prunes: ev.filter((e) => e.type === 'compaction/prune').length,
      maxPressure: Math.max(...reqs.map((r) => r.pressure ?? 0)),
      turnEndEvents: ev.filter((e) => e.type === 'turn/end').map(brief),
    }
    h.note(`${k}：${JSON.stringify({ turnEnd: data[k].turnEnd, mainRequests: data[k].mainRequests, summaries: data[k].summaries, prunes: data[k].prunes, maxPressure: data[k].maxPressure, compactionErrors: data[k].compactionErrors.length })}`)
  }
  h.evidence('v3a-maxtokens', data)
  h.check('四组都跑完并记下了结果', Object.keys(data).length === VARIANTS.length, data)
  return data
}
