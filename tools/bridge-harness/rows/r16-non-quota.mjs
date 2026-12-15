// 第 16 行（方案 4.6；G3、G6、G9）：非额度失败。「主动换号」开着（这样「不换号」才有意义），当前号是登录型，每段一个新会话、一直这样答：
//   无额度头的 429、529、500、断流（第一段文字后、message_delta 之前掐断）：都不换号、不冷却；DSH 在同一个号上重试，每次一次重建，每步至多 3 次
//     （CLI 内部的 10 次重试每次约 3 分钟，retry-after 只是下限，照实等）；
//   401：交 ACCOUNT_SIGN_IN_REQUIRED（CLI 先自己重试），不重试、不换号、不冷却，面板标「重新登录」；
//   在用超额（200 上带 unified-status: rejected 与 overage-status: allowed）：照常答完，只写读数（overage 在用）；
//   组织策略（不带 claim、带 overage-disabled-reason: org_service_level_disabled）：落 UNKNOWN 带原文，不换号、不冷却。
// 顺带记：CLI 的错误文字带不带账号邮箱（只记有没有，正文里的邮箱换成 <email>）。很长：只跑一次。
import { holdHandler, queue, unified } from '../lib/upstream.mjs'
import { clearCooldowns, cooldownView, endView, forge, mainSpawns, openSession, prepare, sayAndWait, spawnBrief, stateJson, switchCount, switchesSince } from '../lib/inside.mjs'

export const meta = { id: 'r16-non-quota', title: '第 16 行：非额度失败不换号、不冷却', timeoutMs: 3_600_000 }

const HOUR = 3600
const err = (/** @type {number} */ status, /** @type {string} */ type, /** @type {string} */ message, /** @type {Record<string, string>} */ headers = {}) => ({ error: { status, type, message, headers }, label: `${status}-${type}` })

/** @type {Array<{ key: string, step: (p: any, log: any[]) => any, expect: { code: string | null, attempts: number }, retried: boolean }>} */
const CASES = [
  { key: 'overage-in-use', retried: false, expect: { code: null, attempts: 1 }, step: () => ({ text: 'H1 row 16 overage in use: answered.', label: 'overage-in-use', headers: unified({ status: 'rejected', claim: 'five_hour', retryAfter: false, w5h: { status: 'rejected', u: 1.0 }, w7d: { status: 'allowed', u: 0.5, reset: Math.floor(Date.now() / 1000) + 5 * 24 * HOUR }, overage: { status: 'allowed', reset: 25 * 24 * HOUR, inUse: true } }) }) },
  { key: 'org-policy', retried: false, expect: { code: 'UNKNOWN', attempts: 1 }, step: () => ({ error: { status: 429, type: 'rate_limit_error', message: "This request would exceed your account's rate limit. Please try again later.", headers: unified({ resetIn: 2 * HOUR, overage: { status: 'rejected', reason: 'org_service_level_disabled' } }) }, label: 'org-policy' }) },
  { key: '401', retried: false, expect: { code: 'ACCOUNT_SIGN_IN_REQUIRED', attempts: 1 }, step: () => err(401, 'authentication_error', 'Invalid bearer token') },
  { key: 'cut', retried: true, expect: { code: 'STREAM_CLOSED', attempts: 3 }, step: (p, log) => ({ handler: holdHandler('cut-before-delta', { text: 'H1 row 16 partial', now: p.now, log }), label: 'cut' }) },
  { key: '529', retried: true, expect: { code: 'SERVER', attempts: 3 }, step: () => err(529, 'overloaded_error', 'Overloaded') },
  { key: '500', retried: true, expect: { code: 'SERVER', attempts: 3 }, step: () => err(500, 'api_error', 'Internal server error') },
  { key: '429-plain', retried: true, expect: { code: 'RATE_LIMIT', attempts: 3 }, step: () => err(429, 'rate_limit_error', 'Number of request tokens has exceeded your per-minute rate limit. Please try again later.', { 'retry-after': '1' }) },
]

/** @param {any} h */
export async function run(h) {
  const out = []
  for (const c of CASES) {
    await clearCooldowns(h)
    const p = await prepare(h, { account: 'login' })
    await p.f.api.setAutoSwitch({ provider: 'claude', enabled: true })
    const switchesBefore = switchCount(h)
    /** @type {any[]} */
    const log = []
    p.up.script(queue([], { after: () => c.step(p, log) }))
    const sessionId = await openSession(h, p.c.model)
    const startedAt = p.now()
    const t = await sayAndWait(h, sessionId, `H1 row 16 (${c.key}): say something.`, { timeoutMs: 3_000_000 })
    const tookMs = p.now() - startedAt
    const dsh = p.requests().filter((r) => r.sessionId === sessionId)
    const spawns = mainSpawns(p.spawns())
    const mains = p.records().filter((r) => r.path?.startsWith('/v1/messages')).map((r) => ({ seq: r.seq, t: r.t, account: r.account, stream: r.stream, outcome: r.outcome }))
    const cooling = await cooldownView(h)
    const current = await p.f.current()
    const switches = switchesSince(h, switchesBefore)
    const inventory = await p.f.api.inventory()
    const row = ((inventory?.providers ?? []).find((/** @type {any} */ x) => x.id === 'claude')?.accounts ?? []).find((/** @type {any} */ a) => a.accountId === p.c.accounts.login.accountId) ?? null
    const reading = stateJson(h, 'readings.json')?.readings?.[`claude:${p.c.accounts.login.accountId}`] ?? null
    const errorFrames = spawns.flatMap((s) => s.stdout.filter((/** @type {any} */ f) => (f.type === 'assistant' && f.error !== undefined) || (f.type === 'result' && f.isError === true)))
      .map((/** @type {any} */ f) => ({ type: f.type, error: f.error ?? null, apiError: f.apiError ?? null, textHead: f.textHead ?? null, textHasEmail: f.textHasEmail ?? null }))
    const retries = spawns.map((s) => s.stdout.filter((/** @type {any} */ f) => f.type === 'system' && f.subtype === 'api_retry').length)
    const end = endView(t.end)
    const r = {
      key: c.key, end: { kind: end.kind, code: end.code, message: String(end.reason?.error?.message ?? '').replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>').slice(0, 300) }, tookMs,
      attempts: dsh.length, spawns: spawns.length, mains: mains.length, accounts: [...new Set(mains.map((m) => m.account))], nonStreaming: mains.filter((m) => m.stream === false).length,
      cooling, current, switches, retriesPerSpawn: retries, errorFrames: errorFrames.slice(0, 6), errorTextHasEmail: errorFrames.some((f) => f.textHasEmail === true),
      panel: row === null ? null : { needsLogin: row.needsLogin ?? null, actions: row.actions ?? null, quotaError: row.quotaError ?? null }, overage: reading?.overage ?? null, bridgeAuthLost: reading?.bridgeAuthLost ?? null,
    }
    out.push(r)
    h.check(`${c.key}：不换号、不冷却（所有请求都在登录型上，当前号不动，没有切号记录，没有冷却）`, r.accounts.length === 1 && r.accounts[0] === 'login' && current === 'login' && switches.length === 0 && cooling.length === 0, r)
    if (c.expect.code === null) {
      h.check(`${c.key}：照常答完，只写读数（overage 在用）`, end.kind === 'completed' && r.attempts === 1 && r.overage?.using === true, r)
    } else {
      h.check(`${c.key}：这一步以 ${c.expect.code} 结束`, end.kind === 'error' && end.code === c.expect.code, r.end)
      h.check(`${c.key}：DSH 交给桥 ${c.expect.attempts} 次（${c.retried ? '同一个号上重试，每步至多 3 次' : '不重试'}），每次一次重建（每次一个新进程）`, r.attempts === c.expect.attempts && r.spawns === c.expect.attempts, { attempts: r.attempts, spawns: r.spawns })
    }
    if (c.key === '401') h.check('401：面板标「重新登录」（盘点里这个号要重新登录，桥记了登录失效）', r.panel?.needsLogin === true || r.bridgeAuthLost !== null, { panel: r.panel, bridgeAuthLost: r.bridgeAuthLost })
    if (c.key === 'org-policy') h.check('组织策略：UNKNOWN 带原文（「This service is disabled for your org」）', /This service is disabled for your org/.test(r.end.message), r.end)
    h.check(`${c.key}：没有 stream:false 的请求`, r.nonStreaming === 0, { nonStreaming: r.nonStreaming })
    h.evidence(`case-${c.key}`, { ...r, spawnBriefs: p.spawns().map(spawnBrief) })
  }
  await forge(h).api.setAutoSwitch({ provider: 'claude', enabled: false })
  await clearCooldowns(h)
  h.evidence('summary', out.map((r) => ({ key: r.key, end: r.end.kind + ':' + r.end.code, attempts: r.attempts, spawns: r.spawns, mains: r.mains, tookMs: r.tookMs, retriesPerSpawn: r.retriesPerSpawn, errorTextHasEmail: r.errorTextHasEmail })))
  return out.map((r) => ({ key: r.key, attempts: r.attempts, tookMs: r.tookMs }))
}
