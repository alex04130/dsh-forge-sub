// 第 13 行（方案 4.6）：「主动换号」开着，首块前额度用尽。在真二进制上跑（E0-4）；假上游的 429 只带 unified-status: rejected、-reset、
// -representative-claim 三个头（E4 的 minimal）。三段，每段一个新会话、当前号先设回登录型、两个号的冷却清掉：
//   整号（five_hour）：换号、同一请求重发、当前号改、一条切号记录（by auto、quota-exhausted），DSH 只见一次请求；
//   分模型（seven_day_opus；seven_day_overage_included 各一段）：只冷却那个模型、当前号不动、没有切号记录，那个模型的下一次请求落到另一个号。
// 每段同时核类型外的 api_error: 'usage_limit_reached' 还在（G6 的哨兵：CLI 的 result 与 assistant 上）。
// 主人 2026-12-11 的裁定（只有不分项的 5 小时读数在请求之前排除一个号）与这一行不冲突：这里换号都由明确的额度错误与它记下的冷却引起。
import { quota429, queue, unified } from '../lib/upstream.mjs'
import { clearCooldowns, cooldownView, endView, forge, mainSpawns, openSession, prepare, sayAndWait, spawnBrief, switchCount, switchesSince } from '../lib/inside.mjs'

export const meta = { id: 'r13-quota-switch-on', title: '第 13 行：开关开，首块前整号 / 分模型额度用尽', timeoutMs: 420_000 }

/** @param {any} h @param {string} claim @param {boolean} accountWide */
async function part(h, claim, accountWide) {
  await clearCooldowns(h)
  const p = await prepare(h, { account: 'login' })
  await p.f.api.setAutoSwitch({ provider: 'claude', enabled: true })
  const switchesBefore = switchCount(h)
  p.up.script(queue([
    (/** @type {any} */ req) => (req.account === 'login' ? quota429(unified({ claim, minimal: true, resetIn: 2 * 3600 }), 'quota-' + claim) : { text: 'unexpected account', label: 'unexpected' }),
    { text: `H1 row 13 ${claim}: answered after the switch.`, label: 'after-switch' },
    { text: `H1 row 13 ${claim}: next request.`, label: 'next-request' },
  ]))
  const sessionId = await openSession(h, p.c.model)
  const t1 = await sayAndWait(h, sessionId, `H1 row 13 (${claim}): say something.`, { timeoutMs: 120_000 })
  const firstMains = p.mains().map((r) => ({ seq: r.seq, account: r.account, outcome: r.outcome }))
  const dsh1 = p.requests().filter((r) => r.sessionId === sessionId).length
  const currentAfter = await p.f.current()
  const switches = switchesSince(h, switchesBefore)
  const cooling = await cooldownView(h)
  // 下一次请求（同一会话、同一模型）
  const t2 = await sayAndWait(h, sessionId, `H1 row 13 (${claim}): once more.`, { timeoutMs: 120_000 })
  const allMains = p.mains().map((r) => ({ seq: r.seq, account: r.account, outcome: r.outcome }))
  const spawns = p.spawns()
  const main = mainSpawns(spawns)
  const failed = main[0]
  const sentinel = {
    result: failed?.stdout.filter((/** @type {any} */ f) => f.type === 'result').map((/** @type {any} */ f) => ({ apiError: f.apiError ?? null, apiErrorStatus: f.apiErrorStatus ?? null, isError: f.isError, textHasEmail: f.textHasEmail ?? null })) ?? [],
    assistant: failed?.stdout.filter((/** @type {any} */ f) => f.type === 'assistant' && f.error !== undefined).map((/** @type {any} */ f) => ({ error: f.error, apiError: f.apiError, rateLimitType: f.rateLimitType, textHead: f.textHead, textHasEmail: f.textHasEmail })) ?? [],
    rateLimitEvents: failed?.stdout.filter((/** @type {any} */ f) => f.type === 'rate_limit_event').map((/** @type {any} */ f) => ({ status: f.status, rateLimitType: f.rateLimitType })) ?? [],
  }
  const tag = accountWide ? '整号' : '分模型'
  h.check(`${claim}（${tag}）：这一轮照常答完（换号重发之后）`, endView(t1.end).kind === 'completed' && t1.text.includes('answered after the switch'), { end: endView(t1.end), text: t1.text })
  h.check(`${claim}：同一请求在登录型上撞上 429、在长期 token 型上重发并答完；DSH 只交给桥一次`, firstMains.length === 2 && firstMains[0].account === 'login' && firstMains[0].outcome === `answered:quota-${claim}` && firstMains[1].account === 'token' && dsh1 === 1,
    { firstMains, dshRequests: dsh1 })
  h.check(`${claim}：类型外的 api_error: 'usage_limit_reached' 还在（G6 的哨兵），窗口名对得上`, sentinel.result.some((r) => r.apiError === 'usage_limit_reached') && sentinel.assistant.some((a) => a.apiError === 'usage_limit_reached' && a.rateLimitType === claim), sentinel)
  if (accountWide) {
    h.check(`${claim}：当前号改成长期 token 型，一条切号记录（by auto、quota-exhausted、登录型 → 长期 token 型）`, currentAfter === 'token' && JSON.stringify(switches) === JSON.stringify([{ by: 'auto', reason: 'quota-exhausted', from: 'login', to: 'token' }]), { currentAfter, switches })
  } else {
    h.check(`${claim}：当前号不动（还是登录型），没有切号记录`, currentAfter === 'login' && switches.length === 0, { currentAfter, switches })
    h.check(`${claim}：只冷却登录型的这个模型（额度原因），长期 token 型不冷却`, cooling.length === 1 && cooling[0].account === 'login' && cooling[0].model === p.c.model && /QUOTA/.test(String(cooling[0].reason)), cooling)
    h.check(`${claim}：这个模型的下一次请求落到长期 token 型`, endView(t2.end).kind === 'completed' && allMains.length === 3 && allMains[2].account === 'token', { end: endView(t2.end), allMains })
  }
  h.evidence(`part-${claim}`, { firstMains, allMains, dsh1, currentAfter, switches, cooling, sentinel, spawns: spawns.map(spawnBrief), ends: [endView(t1.end), endView(t2.end)] })
  return { claim, firstMains, allMains, currentAfter, switches, cooling }
}

/** @param {any} h */
export async function run(h) {
  const out = []
  out.push(await part(h, 'five_hour', true))
  out.push(await part(h, 'seven_day_opus', false))
  out.push(await part(h, 'seven_day_overage_included', false))
  await forge(h).api.setAutoSwitch({ provider: 'claude', enabled: false })
  await clearCooldowns(h)
  return out
}
