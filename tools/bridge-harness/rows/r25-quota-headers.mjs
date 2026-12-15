// 第 25 行（方案 4.6）：带额度头的回答之后（200，unified-status allowed_warning，5 小时 95%、一周 40%；CLI 由此发 rate_limit_event，E4 的 ok-warning）。
//   登录型账号：两个会话（两个 CLI 进程，一个进程只在额度状态变了时发一次事件）各答一次带头的回答 → 两次事件只触发一次去抖后的刷新
//   （读数子进程一个、假上游拒 usage 请求），读数写「查不到」与原因，不写 0；
//   长期 token 型账号：一轮带头的回答 → 读数由事件写进，窗口名已转换（five_hour → 5h、seven_day → weekly）、时刻是 ISO。
// 要放在一次运行的第一行：CLI 对不带额度头的回答也发 rate_limit_event（H1b 看到的），前面的行在登录型上答过就已经刷新过、在去抖时限里。
import { queue, unified } from '../lib/upstream.mjs'
import { clearCooldowns, endView, openSession, prepare, readingsView, sayAndWait, spawnBrief, until } from '../lib/inside.mjs'

export const meta = { id: 'r25-quota-headers', title: '第 25 行：带额度头的回答之后的读数', timeoutMs: 300_000 }

const HOUR = 3600

/** @param {any} h */
export async function run(h) {
  await clearCooldowns(h)
  const now = Math.floor(Date.now() / 1000)
  const reset5h = now + 4 * HOUR
  const reset7d = now + 5 * 24 * HOUR
  const headers = () => unified({ status: 'allowed_warning', claim: 'five_hour', w5h: { status: 'allowed_warning', u: 0.95, reset: reset5h }, w7d: { status: 'allowed', u: 0.4, reset: reset7d }, retryAfter: false })
  const answer = (/** @type {string} */ text) => ({ text, label: 'with-quota-headers', headers: headers() })

  // 登录型：两轮
  const p = await prepare(h, { account: 'login' })
  p.up.script(queue([answer('H1 row 25 login, turn one.'), answer('H1 row 25 login, turn two.')]))
  const s1 = await openSession(h, p.c.model)
  const a1 = await sayAndWait(h, s1, 'H1 row 25: login account, session one.')
  const readersAfterFirst = () => p.spawns().filter((s) => !s.mainPath)
  await until(() => readersAfterFirst().length > 0 && readersAfterFirst().every((s) => s.exit !== null), { timeoutMs: 60_000, what: '登录型的读数子进程起来并退出' }).catch(() => null)
  const s1b = await openSession(h, p.c.model)
  const a2 = await sayAndWait(h, s1b, 'H1 row 25: login account, session two.')
  await h.sleep(5_000)
  const mainLogin = p.spawns().filter((s) => s.mainPath)
  const events = mainLogin.flatMap((s) => s.stdout.filter((/** @type {any} */ f) => f.type === 'rate_limit_event').map((/** @type {any} */ f) => ({ spawn: s.id, ...f })))
  // 插件加载时的那一轮读数（运行开头）不算：只看第一次事件之后起的读数子进程与 usage 请求
  const firstEventAt = events.length > 0 ? Math.min(...events.map((e) => e.t)) : Infinity
  const loginReaders = p.spawns().filter((s) => !s.mainPath && s.t >= firstEventAt)
  const usageRequests = p.records().filter((r) => typeof r.path === 'string' && /usage/.test(r.path) && r.t >= firstEventAt).map((r) => ({ seq: r.seq, t: r.t, host: r.host, path: r.path, status: r.status, outcome: r.outcome, account: r.account }))
  const loginView = (await readingsView(h)).login

  h.check('登录型：两个会话都照常答完，两个 CLI 进程各交出了 rate_limit_event', endView(a1.end).kind === 'completed' && endView(a2.end).kind === 'completed' && mainLogin.length === 2 && mainLogin.every((s) => events.some((e) => e.spawn === s.id)), { ends: [endView(a1.end), endView(a2.end)], events })
  h.check('登录型：两次事件只触发一次去抖后的刷新（一个读数子进程，退出了）', loginReaders.length === 1 && loginReaders[0].exit !== null && loginReaders[0].oauthEnv === null, { readers: loginReaders.map(spawnBrief), events })
  h.check('登录型：刷新经假上游读 usage 被拒（非 Messages 的路径一律 404），只一次', usageRequests.length === 1 && usageRequests.every((r) => r.status === 404), { usageRequests, events })
  h.check('登录型：读数写「查不到」与原因，不写 0（没有窗口、有原因）', loginView !== null && loginView.windows.length === 0 && typeof loginView.quotaError === 'string' && loginView.quotaError !== '' && loginView.quotaSource !== null,
    loginView)

  // 长期 token 型：一轮
  const q = await prepare(h, { account: 'token' })
  q.up.script(queue([answer('H1 row 25 token, turn one.')]))
  const s2 = await openSession(h, q.c.model)
  const b1 = await sayAndWait(h, s2, 'H1 row 25: token account.')
  await h.sleep(2_000)
  const tokenReaders = q.spawns().filter((s) => !s.mainPath)
  const tokenView = (await readingsView(h)).token
  const w5 = tokenView?.windows.find((/** @type {any} */ w) => w.kind === '5h' && w.scope === null) ?? null
  const w7 = tokenView?.windows.find((/** @type {any} */ w) => w.kind === 'weekly' && w.scope === null) ?? null
  const iso = (/** @type {number} */ s) => new Date(s * 1000).toISOString()
  h.check('长期 token 型：照常答完，不起读数子进程', endView(b1.end).kind === 'completed' && tokenReaders.length === 0, { end: endView(b1.end), readers: tokenReaders.map(spawnBrief) })
  h.check('长期 token 型：读数由事件写进，窗口名已转换（5h），百分比与 ISO 重置时刻对得上', w5 !== null && w5.usedPercent === 95 && w5.resetsAt === iso(reset5h), { w5, expectedReset: iso(reset5h), windows: tokenView?.windows })
  h.evidence('observations', {
    weeklyFromEvent: w7, eventWindowNames: (tokenView?.windows ?? []).map((/** @type {any} */ w) => `${w.kind}${w.scope ? '/' + w.scope : ''}`),
    loginReading: loginView, tokenReading: tokenView, usageRequests, events,
  })
  h.evidence('spawns', p.spawns().map(spawnBrief))
  return { loginView, tokenView }
}
