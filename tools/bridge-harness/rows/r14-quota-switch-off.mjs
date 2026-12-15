// 第 14 行（方案 4.6）：「主动换号」关着（缺省），首块前整号额度用尽（five_hour，只带三个额度头）。
// 预期：这一轮 ACCOUNT_QUOTA；当前号不动、没有切号记录；同模型的下一次请求在选号处失败、不起进程、上游 0 个。
import { quota429, queue, unified } from '../lib/upstream.mjs'
import { clearCooldowns, cooldownView, endView, mainSpawns, openSession, prepare, sayAndWait, spawnBrief, switchCount, switchesSince } from '../lib/inside.mjs'

export const meta = { id: 'r14-quota-switch-off', title: '第 14 行：开关关（缺省），额度用尽', timeoutMs: 300_000 }

/** @param {any} h */
export async function run(h) {
  await clearCooldowns(h)
  const p = await prepare(h, { account: 'login' })
  await p.f.api.setAutoSwitch({ provider: 'claude', enabled: false })
  const describe = await p.f.describe()
  const autoSwitch = (describe?.providers ?? []).find((/** @type {any} */ x) => x.id === 'claude')?.autoSwitch ?? null
  const switchesBefore = switchCount(h)
  p.up.script(queue([quota429(unified({ claim: 'five_hour', minimal: true, resetIn: 2 * 3600 }), 'quota-five_hour')], { after: { text: 'H1 row 14: should never be asked.', label: 'unexpected' } }))
  const sessionId = await openSession(h, p.c.model)
  const t1 = await sayAndWait(h, sessionId, 'H1 row 14: say something.', { timeoutMs: 120_000 })
  const mains1 = p.mains().map((r) => ({ seq: r.seq, account: r.account, outcome: r.outcome }))
  const spawns1 = p.spawns().length
  const current1 = await p.f.current()
  const cooling = await cooldownView(h)
  const records1 = p.records().length
  const t2 = await sayAndWait(h, sessionId, 'H1 row 14: once more, same model.', { timeoutMs: 120_000 })
  const spawns = p.spawns()
  const newRecords = p.records().slice(records1)
  const current2 = await p.f.current()
  const switches = switchesSince(h, switchesBefore)
  const model = (await h.agent(sessionId)).model.current()

  h.check('「主动换号」这一家是关着的', autoSwitch === false, { autoSwitch })
  h.check('这一轮以 ACCOUNT_QUOTA 结束', endView(t1.end).kind === 'error' && endView(t1.end).code === 'ACCOUNT_QUOTA', endView(t1.end))
  h.check('上游只有登录型上的那一个 429（没有在别的号上重发）', mains1.length === 1 && mains1[0].account === 'login', { mains1 })
  h.check('当前号不动、没有切号记录', current1 === 'login' && current2 === 'login' && switches.length === 0, { current1, current2, switches })
  h.check('额度冷却照记在登录型的这个模型上', cooling.some((e) => e.account === 'login' && e.model === p.c.model && /QUOTA/.test(String(e.reason))), cooling)
  h.check('同模型的下一次请求在选号处失败（ACCOUNT_QUOTA）、不起进程、上游 0 个请求', endView(t2.end).kind === 'error' && endView(t2.end).code === 'ACCOUNT_QUOTA' && spawns.length === spawns1 && newRecords.length === 0,
    { end: endView(t2.end), spawnsBefore: spawns1, spawnsAfter: spawns.length, newRecords })
  h.check('会话的模型没变', model?.provider === 'forge-claude' && model?.model === p.c.model, { model })
  h.evidence('spawns', spawns.map(spawnBrief))
  h.evidence('main-stdout', mainSpawns(spawns).map((s) => s.stdout.filter((/** @type {any} */ f) => f.type !== 'stream_event')))
  return { mains1, ends: [endView(t1.end), endView(t2.end)], cooling }
}
