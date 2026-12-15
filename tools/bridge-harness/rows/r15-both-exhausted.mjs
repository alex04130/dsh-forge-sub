// 第 15 行（方案 4.6）：两个号都用尽。「主动换号」开着：登录型首块前 five_hour 用尽 → 换到长期 token 型重发 → 它也 five_hour 用尽，没有下一个号。
// 预期（这一行核的是之后）：再发一条，选号处失败（ACCOUNT_QUOTA），不起进程、上游 0 个，会话的模型不变。
import { quota429, queue, unified } from '../lib/upstream.mjs'
import { clearCooldowns, cooldownView, endView, forge, openSession, prepare, sayAndWait, spawnBrief } from '../lib/inside.mjs'

export const meta = { id: 'r15-both-exhausted', title: '第 15 行：两个号都用尽', timeoutMs: 300_000 }

/** @param {any} h */
export async function run(h) {
  await clearCooldowns(h)
  const p = await prepare(h, { account: 'login' })
  await p.f.api.setAutoSwitch({ provider: 'claude', enabled: true })
  const q = (/** @type {any} */ req) => quota429(unified({ claim: 'five_hour', minimal: true, resetIn: 2 * 3600 }), 'quota-five_hour-' + req.account)
  p.up.script(queue([q, q], { after: { text: 'H1 row 15: should never be asked.', label: 'unexpected' } }))
  const sessionId = await openSession(h, p.c.model)
  const t1 = await sayAndWait(h, sessionId, 'H1 row 15: say something.', { timeoutMs: 120_000 })
  const mains1 = p.mains().map((r) => ({ seq: r.seq, account: r.account, outcome: r.outcome }))
  const cooling = await cooldownView(h)
  const spawns1 = p.spawns().length
  const records1 = p.records().length
  const t2 = await sayAndWait(h, sessionId, 'H1 row 15: once more.', { timeoutMs: 120_000 })
  const spawns = p.spawns()
  const newRecords = p.records().slice(records1)
  const model = (await h.agent(sessionId)).model.current()

  h.check('造出两个号都用尽：登录型、长期 token 型各撞一次 five_hour，这一轮以额度失败结束', mains1.length === 2 && mains1[0].account === 'login' && mains1[1].account === 'token' && endView(t1.end).kind === 'error',
    { mains1, end: endView(t1.end) })
  h.check('两个号的这个模型都在额度冷却里', ['login', 'token'].every((a) => cooling.some((e) => e.account === a && e.model === p.c.model && /QUOTA/.test(String(e.reason)))), cooling)
  h.check('再发一条：选号处失败（ACCOUNT_QUOTA）', endView(t2.end).kind === 'error' && endView(t2.end).code === 'ACCOUNT_QUOTA', endView(t2.end))
  h.check('不起进程、上游 0 个请求', spawns.length === spawns1 && newRecords.length === 0, { spawnsBefore: spawns1, spawnsAfter: spawns.length, newRecords })
  h.check('会话的模型不变', model?.provider === 'forge-claude' && model?.model === p.c.model, { model })
  h.evidence('spawns', spawns.map(spawnBrief))
  await forge(h).api.setAutoSwitch({ provider: 'claude', enabled: false })
  return { mains1, ends: [endView(t1.end), endView(t2.end)], cooling }
}
