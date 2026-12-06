// E0 附带：同一个长驻 query 里接着推第二条 user，看 CLI 进程活不活到第二个回合（桥的长驻原生会话靠它）。
// 第一回合照 e0-turn（一次工具调用、答完）；第二回合只答一句话。看两个回合是不是同一个 claude 进程、第二回合的请求带着第一回合的历史。
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export const meta = { id: 'e0-two-turns', title: '同一个长驻 query 里两个回合，CLI 进程不换' }

const FULL = 'mcp__dsh__lookup'

function claudePids() {
  const out = []
  for (const n of readdirSync('/proc')) {
    if (!/^\d+$/.test(n)) continue
    try { if (readFileSync(`/proc/${n}/cmdline`, 'utf8').split('\0')[0]?.endsWith('/claude')) out.push(Number(n)) } catch {}
  }
  return out
}

export async function run(b) {
  const calls = []
  const server = b.dshServer({
    tools: [{ name: 'lookup', description: 'Look up a bench value by key.', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }],
    onCall: async (call) => { calls.push(call); return { content: [{ type: 'text', text: 'alpha = 42' }] } },
  })
  b.upstream.script(b.queue(b.hasTool(FULL), [
    { label: 'tool_use', toolUse: { name: FULL, input: { key: 'alpha' } } },
    { label: 'final-1', text: 'alpha is 42.' },
    { label: 'final-2', text: 'Second turn answered.' },
  ]))
  const input = b.input()
  const q = b.sdk.query({ prompt: input, options: b.options({ mcpServers: { dsh: server } }) })
  input.push(b.user('Turn one: look up alpha.'))
  const r1 = await b.drain(q, { timeoutMs: 60_000 })
  const pidsAfter1 = claudePids()
  await b.sleep(1500) // 给 CLI 时间：它若在回合结束后退出，这里就看得到
  const pidsLater = claudePids()
  input.push(b.user('Turn two: just say something.'))
  const r2 = await b.drain(q, { timeoutMs: 60_000 })
  const pidsAfter2 = claudePids()
  input.end()
  q.close()

  const res1 = r1.messages.find((m) => m.type === 'result')
  const res2 = r2.messages.find((m) => m.type === 'result')
  const recs = [...b.upstream.records].sort((x, y) => x.seq - y.seq)
  const second = recs.find((r) => r.outcome === 'answered:final-2')
  let secondBody = null
  try { secondBody = JSON.parse(readFileSync(join(b.resultsDir, second.bodyFile), 'utf8')) } catch {}
  const roles = secondBody?.messages?.map((m) => m.role) ?? null
  const inits = [...r1.messages, ...r2.messages].filter((m) => m.type === 'system' && m.subtype === 'init').length

  b.check('第一回合 result success', res1?.subtype === 'success' && res1?.result === 'alpha is 42.', { how: r1.how, result: res1?.result })
  b.check('第二回合 result success', res2?.subtype === 'success' && res2?.result === 'Second turn answered.', { how: r2.how, result: res2?.result, terminal_reason: res2?.terminal_reason })
  b.check('两个回合是同一个 claude 进程（回合之间 1.5 s 里没有退出）', pidsAfter1.length === 1 && pidsLater.length === 1 && pidsAfter2.length === 1 && pidsAfter1[0] === pidsAfter2[0], { pidsAfter1, pidsLater, pidsAfter2 })
  b.check('第二回合的请求带着第一回合的历史（user、assistant、user、assistant、user）', JSON.stringify(roles) === JSON.stringify(['user', 'assistant', 'user', 'assistant', 'user']), { roles })
  b.check('工具恰好调了一次', calls.length === 1, { calls: calls.length })
  b.evidence('observed', { inits, upstreamTimeline: recs.map((r) => ({ seq: r.seq, t: r.t, method: r.method, path: r.path, reqClass: r.reqClass, outcome: r.outcome })), sdkMessageTypes: [...r1.messages, ...r2.messages].map((m) => (m.type === 'stream_event' ? null : m.subtype ? `${m.type}/${m.subtype}` : m.type)).filter(Boolean) })
}
