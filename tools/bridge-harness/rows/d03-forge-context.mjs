// d03 行（与真的 Forge 装在一起；只在 DSH 0.4 上跑）：Forge 的动态压缩、额度事件、简报与额度池订阅，都对着真的订阅模块走一遍。
// 要带 --forge <Forge 的工作树>，那一棵要有第 10.4、11.2 步。上游是回环上的假上游，两把 key 现编，甲的名字起成一个编的邮箱。
//   1  动态压缩：主代理预设的会话跑在 forge-opencode 上，上一轮换成摘要；断言同 Forge 的 forge-dyncompact，比的是线上请求体里的 messages；
//      Forge 的适配经接缝读到的窗口是目录里那个，不是缺省值，与 DSH 记进会话的一样
//   2  额度低：假上游报甲只剩 7%，现查一次；正在用这条路由的恰读到一条，空闲的不读、不醒
//   3  简报里的池是真模块的读数；订了池的 Leader 在自动换号、池用尽、恢复时各恰醒一次，没订的不醒；
//      Leader 自己跑在假模型上：它订的那个池用尽时，叫醒它的那一轮还答得出
//   4  看不了额度的主代理：清单里没有剩余，查事件是「查不到」，没有查额度、订额度池的工具
//   5  导进 Forge 的与 events.json 一条对一条，游标在末尾；重载订阅模块、当场再切一次号，不重不漏
//   6  会话、Forge 的事件与信件、事件日志、发给上游的请求体、DSH 日志里没有 key、引用名、邮箱；日志里没有抛错
// OpenCode 的回答头里没有额度，所以 quota.low 只在读一次用量之后才有：真用起来是有人在看时至多每 5 分钟读一次，这里直接叫它读。
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ERRORS, textSse, toolSse } from '../../../tests/fixtures/opencode/replies.mjs'
import { ANSWER, installRedirect, vendorUpstream } from '../lib/d03.mjs'
import { config, endView, reloadModule, sayAndWait, stateJson, until } from '../lib/inside.mjs'

export const meta = { id: 'd03-forge-context', title: '真订阅模块上的 Forge：动态压缩、额度事件、简报与额度池订阅', timeoutMs: 420_000 }

const ROUTE = 'forge-opencode'
const MODEL = 'glm-5.3'
const REF = Object.freeze({ provider: 'opencode', pool: 'key' })
const POOL = 'opencode/key'
const EMAIL = 'x9-owner@example.com'
const LOW_NOTICE = '[Forge 系统通知] 你在用的额度快没了。'
/** 不该发生的给它这么久露面。 */
const HUSH_MS = 6_500
/** 乙被拒之后多少秒能再用。 */
const COOL_S = 12
const TAGS = ['r1', 'r2', 'r3', 'r4', 'r5']
const same = (/** @type {unknown} */ a, /** @type {unknown} */ b) => JSON.stringify(a) === JSON.stringify(b)

/** @param {any} h */
export async function run(h) {
  const c = config()
  if (c.forgeDir === null) throw new Error('要带 --forge <Forge 的工作树>')
  const lib = (/** @type {string} */ name) => import(pathToFileURL(join(c.seamsDir, 'experiments', name)).href)
  const own = (/** @type {string} */ name) => import(pathToFileURL(join(c.forgeDir, name)).href)
  const [{ openStage, outcomesOf }, { forgeCall }, { mainLog }, dyn, { statesOf, stateIn }, { heardIn }, { PRESETS }, { SubscriptionSeamV3 }] = await Promise.all([
    lib('forge-subagent-lib.mjs'), lib('forge-http-lib.mjs'), lib('presets-routes-lib.mjs'), lib('forge-dyncompact-lib.mjs'), lib('forge-attach-lib.mjs'), lib('forge-outbox-peer.mjs'),
    own('types/presets.js'), own('lib/subscription/seam-v3.js'),
  ])
  const vendor = await vendorUpstream()
  installRedirect(vendor.origin)
  const api = () => h.ctx.get('forgeSubscription')
  const s = await openStage(h)
  const call = async (/** @type {string} */ verb, args = {}) => {
    const { envelope } = await forgeCall({ logFile: mainLog(h) }, verb, args)
    if (envelope?.ok !== true) throw new Error(`${verb}：${JSON.stringify(envelope?.error ?? envelope)}`)
    return envelope.data
  }
  const logged = () => stateJson(h, 'events.json')?.events ?? []
  const imported = () => s.db.events().filter((/** @type {any} */ e) => e.dedup_key?.startsWith('sub:'))
  const caughtUp = () => until(() => imported().length === logged().length, { timeoutMs: 20_000, what: '事件都导进了 Forge' })

  // ── 两把 key，甲的名字是一个邮箱 ──
  const keys = { A: 'sk-opencode-FAKE-a-' + randomBytes(12).toString('hex'), B: 'sk-opencode-FAKE-b-' + randomBytes(12).toString('hex') }
  const nameOf = (/** @type {string | null} */ key) => Object.entries(keys).find(([, value]) => value === key)?.[0] ?? 'other'
  await until(() => s.db.rows('ev_sub_cursor').length > 0, { timeoutMs: 30_000, what: 'Forge 记下事件日志的起点' })
  const a = (await api().credentialsSet({ provider: 'opencode', value: keys.A })).accountId
  const b = (await api().credentialsSet({ provider: 'opencode', value: keys.B })).accountId
  await api().accountAction('rename', { provider: 'opencode', accountId: a, label: EMAIL })
  await api().accountAction('rename', { provider: 'opencode', accountId: b, label: '乙' })
  await until(async () => (await api().models().catch(() => [])).some((/** @type {any} */ r) => r.route === ROUTE && r.model === MODEL), { timeoutMs: 30_000, intervalMs: 250, what: '接缝列出 ' + MODEL })

  // ── 假上游照会话答：会话由它说的话里的 `who:<名字>` 认 ──
  /** @type {Map<string, any[]>} */
  const queues = new Map()
  /** @type {Array<{ who: string, key: string, body: any }>} */
  const sent = []
  /** 这把 key 此刻怎么拒；null 是照常答。 @type {(key: string) => any} */
  let refuse = () => null
  vendor.scriptOpencode(async (/** @type {any} */ req) => {
    const key = nameOf(req.apiKey)
    const who = /who:([\w-]+)/.exec(JSON.stringify(req.body?.messages ?? []))?.[1] ?? 'other'
    sent.push({ who, key, body: req.body })
    const n = sent.length
    const no = refuse(key)
    if (no !== null) return { label: `${who}#${n} key ${key} refused`, ...no }
    let step = queues.get(who)?.shift() ?? { text: ANSWER.opencode }
    if (typeof step === 'function') step = await step()
    const sse = step.code === undefined ? textSse(req.protocol, step.text, req.model) : toolSse(req.protocol, 'run_code', { code: step.code, description: 'x9 program' }, req.model).replaceAll('call_opencode_1', 'call_x9_' + n)
    return { label: `${who}#${n} key ${key}`, sse }
  })
  /** @type {string[]} */
  const all = []
  /** 主代理预设、跑在这条路由上的会话；等它入了成员表。 @param {string} who */
  const open = async (who) => {
    const { sessionId: id } = await h.createSession({ preset: PRESETS.main.id, cwd: h.layout.work })
    ;(await h.agent(id)).model.select({ provider: ROUTE, model: MODEL })
    await until(() => s.db.rows('org_members').some((/** @type {any} */ r) => r.session_id === id), { what: who + ' 入表' })
    all.push(id)
    return { who, id }
  }
  /** 说一句，照 steps 答；回这一轮。 @param {{ who: string, id: string }} m @param {any[]} [steps] */
  const say = async (m, steps = [{ text: ANSWER.opencode }]) => {
    queues.set(m.who, [...steps])
    const from = sent.length
    const r = await sayAndWait(h, m.id, `who:${m.who} 做几步`, { timeoutMs: 90_000 })
    return { end: endView(r.end), events: r.events, before: r.before, requests: sent.slice(from).filter((x) => x.who === m.who) }
  }
  const tool = async (/** @type {{ who: string, id: string }} */ m, /** @type {string} */ name, args = {}) => {
    const r = await say(m, [{ code: `await tools.${name}(${JSON.stringify(args)}).catch(() => {})\n'done'` }, { text: '好' }])
    return outcomesOf(h, m.id, r.before, [name])[0]
  }
  const part = async (/** @type {string} */ name, /** @type {() => Promise<unknown>} */ fn) => {
    try { h.evidence('part-' + name, await fn()) } catch (/** @type {any} */ error) { h.check(`${name} 没有抛错`, false, String(error?.stack ?? error)) }
  }

  // ── 1 动态压缩 ──
  const wire = (/** @type {any} */ body) => ({ messages: (body?.messages ?? []).map((/** @type {any} */ m) => ({ ...m, content: typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content ?? [] })) })
  /** 两次请求的 messages 开头有几条逐字节相同（线上的原样，连工具调用 id）。 @param {any} x @param {any} y */
  const shared = (x, y) => { let n = 0; while (n < x.messages.length && n < y.messages.length && same(x.messages[n], y.messages[n])) n++; return n }
  const five = TAGS.map((tag, i) => ({ code: i === 0 ? dyn.code(tag) : dyn.code(tag, { prev: dyn.sum(TAGS[i - 1]) }) }))
  const rounds = async (/** @type {{ who: string, id: string }} */ m) => {
    // 头一步等「附带送到了」记下再答：假上游几毫秒一步，要不要摘要就看谁先到
    const settled = async () => { await until(async () => { const p = await call('state.preview', { target: m.id }); return p.baseline === null || p.baseline.pending === null }, { timeoutMs: 10_000, what: '附带记下' }).catch(() => {}); return five[0] }
    const r = await say(m, [settled, ...five.slice(1), { text: '做完了' }])
    const bodies = r.requests.map((x) => x.body)
    return {
      end: r.end.kind, rounds: dyn.roundsOf(r.events), count: bodies.map((x) => x.messages.length), shared: bodies.slice(1).map((x, i) => shared(bodies[i], x)),
      heads: bodies.map((x) => JSON.stringify({ ...x, messages: 0 })), texts: bodies.map((x) => JSON.stringify(x.messages)), notes: bodies.map((x) => dyn.noteIn(wire(x)).length),
      prunes: r.events.map((/** @type {any} */ e) => String(e.type)).filter((/** @type {string} */ t) => t.startsWith('compaction/')),
    }
  }
  const slim = (/** @type {any} */ { heads, texts, ...r }) => ({ ...r, chars: texts.map((/** @type {string} */ t) => t.length), heads: new Set(heads).size })
  await part('1 动态压缩', async () => {
    const off = await rounds(await open('plain'))
    await call('settings.set', { key: dyn.KEY(PRESETS.main.id), value: 'on' })
    const m = await open('dyn')
    const on = await rounds(m)
    const rows = s.db.rows('pre_dynamic_round').filter((/** @type {any} */ r) => r.session_id === m.id).sort((/** @type {any} */ x, /** @type {any} */ y) => x.carrier_seq - y.carrier_seq)
    await call('settings.set', { key: dyn.KEY(PRESETS.main.id), value: 'off' })
    const got = { off: slim(off), on: slim(on), rows }
    h.check('1 开关关着：没有说明、不改写，线上的请求只往后接（对照）', off.end === 'completed' && off.count.length === 6 && off.notes.every((n) => n === 0) && off.prunes.length === 0 && off.shared.every((n, i) => n === off.count[i]), got.off)
    h.check('1 打开之后五轮都跑了，说明恰一条；记了四行，都是 rewritten，没有当成桥路由跳过', on.end === 'completed' && on.rounds.length === 5 && on.rounds.every((/** @type {any} */ r) => r.ran && r.code === null) && on.notes.every((n) => n === 1)
      && same(rows.map((/** @type {any} */ r) => r.outcome), Array(4).fill('rewritten')) && same(on.prunes, Array(4).fill('compaction/prune')), got)
    const right = on.texts.every((t, k) => TAGS.every((tag, i) => (i === k - 1 ? t.includes(`<<${tag}>> lorem`) : !t.includes(`<<${tag}>> lorem`) && (i > k - 1 || t.includes(dyn.sum(tag))))))
    h.check('1 每次请求里只有上一轮是原文，更早的都是摘要', right && (on.texts.at(-1)?.split(dyn.MARK).length ?? 0) - 1 >= 4, got.on)
    h.check('1 线上两次请求逐字节相同，直到被换掉的那一轮；messages 以外的（模型、工具表）一个字节没变', on.shared[0] === on.count[0] && on.shared.length === 5 && on.shared.slice(1).every((n, i) => n === on.count[i + 1] - 2) && new Set(on.heads).size === 1, got.on)
    const grown = (/** @type {any} */ r) => r.texts.at(-1).length - r.texts[0].length
    h.check('1 五轮下来请求长了不到没开的一半', grown(on) < grown(off) / 2, { on: grown(on), off: grown(off) })

    const seam = await SubscriptionSeamV3.open(api(), { liveClock: { now: () => Date.now(), wakeAt: (/** @type {number} */ at, /** @type {() => void} */ fn) => { const t = setTimeout(fn, at - Date.now()); return () => clearTimeout(t) } }, redactor: { redact: (/** @type {string} */ x) => x }, serviceLimitMs: 10_000 }, new Set())
    const row = (await seam.models()).find((/** @type {any} */ r) => r.route === ROUTE && r.model === MODEL)
    await seam.close()
    const context = h.events(m.id).findLast((/** @type {any} */ e) => e.type === 'request/context')?.data ?? null
    h.check('1 Forge 的适配经接缝读到的窗口是目录里的，不是缺省值；与 DSH 记进这个会话的一样', row?.contextWindowSource === 'catalog' && row.routeKind === 'key' && row.contextWindow > 200_000 && JSON.stringify(context).includes(String(row.contextWindow)), { row, context })
    return { ...got, row, context }
  })

  // ── 开场：Leader 在假模型上，两个主代理在这条路由上 ──
  const leader = await s.open(PRESETS.leader.id)
  const busy = await open('busy')
  const idle = await open('idle')
  all.push(leader)
  for (const m of [busy, idle]) await say(m)
  const leaderTool = async (/** @type {string} */ name, args = {}) => { const [o] = await s.run(leader, [[name, args]]); if (!o.ok) throw new Error(`${name}：${o.code} ${o.text}`); return o.value }
  const turns = (/** @type {string} */ id) => h.events(id).filter((/** @type {any} */ e) => e.type === 'turn/start').length

  // ── 2 额度低 ──
  await part('2 额度低', async () => {
    const seen = Promise.withResolvers()
    const hold = Promise.withResolvers()
    queues.set('busy', [async () => { seen.resolve(undefined); await hold.promise; return { text: '停完了' } }, { text: '读到了' }])
    const from = sent.length
    const [was, before] = [turns(idle.id), h.lastSeq(busy.id)]
    await h.say(busy.id, 'who:busy 停在这一步')
    await seen.promise
    vendor.usageOpencode((key) => (key === keys.A ? { rolling: 93 } : undefined))
    await api().refresh({ provider: 'opencode', accountId: a })
    await api().refresh({ provider: 'opencode', accountId: a })
    const lows = await until(() => { const l = imported().filter((/** @type {any} */ e) => e.type === 'quota.low'); return l.length > 0 ? l : null }, { timeoutMs: 15_000, what: 'quota.low 进了 Forge' })
    await until(() => s.db.rows('ev_outbox_item').some((/** @type {any} */ r) => r.recipient === busy.id && r.state === 'enqueued'), { timeoutMs: 15_000, what: '提醒进了收件箱' })
    hold.resolve(undefined)
    await h.waitTurnEnd(busy.id, { afterSeq: before, timeoutMs: 60_000 })
    await h.sleep(1_500)
    await h.waitIdle(busy.id)
    const notices = (/** @type {string} */ id) => h.events(id).filter((/** @type {any} */ e) => e.type === 'user/message' && e.data?.source?.kind === 'forge-system').map((/** @type {any} */ e) => e.data.content.map((/** @type {any} */ x) => x.text).join(''))
    const got = { lows: lows.map((/** @type {any} */ e) => e.data), busy: notices(busy.id), idle: notices(idle.id), idleTurns: turns(idle.id) - was, wire: sent.slice(from).filter((x) => x.who === 'busy').map((x) => JSON.stringify(x.body.messages).split('额度快没了').length - 1) }
    h.check('2 甲只剩 7%：真模块发一条 quota.low（再查一次不重发），进了 Forge', got.lows.length === 1 && got.lows[0].remainingPercent === 7 && got.lows[0].accountId === a && got.lows[0].isCurrent === true, got.lows)
    h.check('2 正在用这条路由的下一步恰读到一条；空闲的没有，也没醒', got.busy.length === 1 && got.busy[0].startsWith(LOW_NOTICE) && got.busy[0].includes('只剩 7%') && got.wire[0] === 0 && got.wire.at(-1) === 1 && got.idle.length === 0 && got.idleTurns === 0, got)
    return got
  })

  // ── 3 简报、订池、叫醒 ──
  const texts = (/** @type {string} */ id) => heardIn(h, id).heard.map((/** @type {any} */ m) => m.text)
  /** 做一件事，看 Leader 与两个主代理各多了几条叫醒。 @param {() => Promise<any>} act */
  const woke = async (act) => {
    // 信与轮数都从落了盘的日志数：内存里的先到，混着数会差一轮
    const [was, idleWas] = [heardIn(h, leader), turns(idle.id)]
    const did = await act()
    await h.sleep(HUSH_MS)
    await h.waitIdle(leader)
    const now = heardIn(h, leader)
    return { did, texts: now.heard.slice(was.heard.length).map((/** @type {any} */ m) => m.text), turns: now.turns - was.turns, idleTurns: turns(idle.id) - idleWas, others: [busy, idle].map((m) => texts(m.id).length) }
  }
  const once = (/** @type {any} */ w, /** @type {string[]} */ ...says) => w.texts.length === 1 && w.turns === 1 && w.idleTurns === 0 && same(w.others, [0, 0]) && says.every((x) => w.texts[0].includes(x))
  /** 明确的额度用尽，过这么多秒再来。 */
  const no = (/** @type {number} */ seconds) => ({ status: ERRORS.quota.status, body: ERRORS.quota.body, retryAfter: String(seconds) })
  await part('3 简报与订阅', async () => {
    const brief = async () => { const from = h.lastSeq(leader); await s.say(leader, '说一句'); return statesOf(h.events(leader).filter((/** @type {any} */ e) => e.seq > from)).map((/** @type {any} */ x) => x.text).join('\n') }
    const low = await brief()
    h.check('3 Leader 简报里的池是真模块的读数：低于门槛、剩 7%、当前号盖掉邮箱；两个主代理挂在这个池下', new RegExp(`额度池 ${POOL}：低于门槛，最紧的 5h 窗口剩 7%`).test(low) && low.includes('[邮箱]') && low.split(`（${ROUTE}/${MODEL}，`).length - 1 >= 2, low)
    const answer = await leaderTool('forge_quota_subscribe', { pools: [POOL] })
    h.check('3 订得上真模块的池，当场回它此刻的样子', answer.pools?.length === 1 && answer.pools[0].tier === 'low', answer)
    vendor.usageOpencode(null)
    const calm = await woke(() => api().refresh({ provider: 'opencode', accountId: a }))
    h.check('3 低于门槛又回来：不叫醒', calm.texts.length === 0 && calm.turns === 0, calm)
    await api().setAutoSwitch({ provider: 'opencode', enabled: true })
    refuse = (key) => (key === 'A' ? no(900) : null)
    const moved = await woke(async () => { const r = await say(busy); return { end: r.end, keys: r.requests.map((x) => x.key).join('') } })
    h.check('3 甲被明确拒了额度、自动换到乙：这一轮答完，订了池的 Leader 恰醒一次，说的是换号', moved.did.keys === 'AB' && moved.did.end.kind === 'completed' && once(moved, `额度池 ${POOL} 的当前号换了`, '→ 乙（原来的用尽了，自动）', '现在：此刻可用'), moved)
    // 几秒后就有号恢复的，真模块报限速、带着等多久，DSH 自己等着重试几次（一分多钟）才以错误结束
    refuse = () => no(COOL_S)
    const spent = await woke(async () => { const r = await say(busy); return { end: r.end, keys: r.requests.map((x) => x.key).join(''), at: Date.now() } })
    const after = await brief()
    h.check('3 乙也被拒：池用尽，Leader 恰再醒一次，正文是用尽、何时恢复；DSH 等着重试、反复被拒的那几次不另算', spent.did.end.code === 'RATE_LIMIT' && /^BB+$/.test(spent.did.keys) && once(spent, `额度池 ${POOL} 用尽了`, '现在：用尽', '恢复', '订阅模块说'), spent)
    h.check('3 用尽时的简报：这个池写用尽', after.includes(`额度池 ${POOL}：用尽`), after)
    refuse = () => null
    // 到点之后，模块每 30 秒看一次的那一回可能抢在这一句前头查出恢复：等的那一段也算在内，两条路合起来仍只醒一次
    const back = await woke(async () => { await h.sleep(Math.max(0, spent.did.at + COOL_S * 1_000 + 1_000 - Date.now())); const r = await say(busy); return { end: r.end, keys: r.requests.map((x) => x.key).join('') } })
    h.check('3 冷却到点又发成了一次：恢复，Leader 恰醒一次（不管是谁先看出来的）', back.did.keys === 'B' && once(back, `额度池 ${POOL} 恢复了`, '现在：此刻可用'), back)
    return { low, answer, calm, moved, spent, after, back }
  })

  // ── 4 看不了额度的 ──
  await part('4 看不了额度的', async () => {
    const asked = await tool(idle, 'forge_event_query', { filter: { type: 'quota.low' } })
    const boss = await leaderTool('forge_event_query', { filter: { type: 'quota.low' } })
    const last = sent.filter((x) => x.who === 'idle').at(-1)?.body
    const board = statesOf(h.events(idle.id)).map((/** @type {any} */ x) => x.text)
    const got = { main: asked?.value?.events?.map((/** @type {any} */ e) => e.data.remainingPercent) ?? asked, leader: boss.events.map((/** @type {any} */ e) => e.data.remainingPercent), board }
    h.check('4 查 quota.low：主代理是查不到与原因，Leader 看得到 7', same(got.main, [{ unknown: 'QUOTA_NOT_SHOWN' }]) && same(got.leader, [7]), got)
    const wireText = JSON.stringify(last ?? {})
    h.check('4 主代理的协作清单里没有额度池、没有剩余；看不到查额度、订额度池的工具', board.length > 0 && board.every((/** @type {string} */ t) => t.includes('协作状态') && !/额度池|剩\s*\d|\d%/.test(t)) && wireText.includes('forge_event_query') && !/forge_quota|forge_account_switch/.test(wireText) && stateIn(wire(last)).length > 0, { board })
    return got
  })

  // ── 5 一条对一条，重载 ──
  await part('5 导入与重载', async () => {
    await caughtUp()
    const view = () => ({ module: logged().map((/** @type {any} */ e) => [e.type, 'sub:' + e.dedupKey]), forge: imported().map((/** @type {any} */ e) => [e.type, e.dedup_key]), cursor: s.db.rows('ev_sub_cursor').map((/** @type {any} */ r) => Number(r.seq)), last: logged().at(-1)?.seq })
    const before = view()
    const types = before.module.map((/** @type {any} */ [t]) => t)
    h.check('5 真模块记的事件一条对一条进了 Forge，次序相同；低、用尽两回、自动换号、恢复都在', same(before.module, before.forge) && types.filter((t) => t === 'quota.exhausted').length === 2 && ['quota.low', 'account.switched', 'quota.reset'].every((t) => types.includes(t)), before)
    h.check('5 游标落了库，停在末一条', same(before.cursor, [before.last]), before)
    // 换到模型看得到的那一头：event.list 也读得到
    const listed = await call('event.list', { filter: { type: ['quota.exhausted', 'account.switched'] }, limit: 200 })
    h.check('5 event.list 读得到用尽与换号', listed.events.length === types.filter((t) => t === 'quota.exhausted' || t === 'account.switched').length && listed.events.length >= 3, listed.events.map((/** @type {any} */ e) => ({ type: e.type, data: e.data })))
    const reloaded = await woke(async () => {
      await reloadModule(h)
      const service = await until(() => api(), { timeoutMs: 30_000, what: '订阅模块重载好' })
      // 新的一份刚到就切：Forge 可能还没接上它
      await service.setCurrent({ ...REF, accountId: a, by: 'panel' })
    })
    await caughtUp()
    const after = view()
    const fresh = after.forge.slice(before.forge.length)
    h.check('5 重载订阅模块、当场切一次号：先前的不重导，这一条不漏，没有记缺口', same(after.module, after.forge) && after.module.length > before.module.length && fresh.some(([t]) => t === 'account.switched') && same(after.cursor, [after.last]) && !s.db.events().some((/** @type {any} */ e) => e.type === 'quota.events.gap'), after)
    h.check('5 重载前订的池还算数：人换号，Leader 恰醒一次', once(reloaded, `额度池 ${POOL} 的当前号换了`, '人在面板上换的', '现在：当前号用尽，池里还有别的号能用') && !reloaded.texts[0].includes('查不到'), reloaded)
    return { before, after, reloaded }
  })

  // ── 6 凭据与日志 ──
  await part('6 凭据与日志', async () => {
    const log = readFileSync(mainLog(h), 'utf8')
    const refs = (stateJson(h, 'accounts.json')?.accounts ?? []).filter((/** @type {any} */ x) => x.provider === 'opencode').map((/** @type {any} */ x) => x.source.ref)
    const places = {
      sessions: JSON.stringify(all.map((id) => h.events(id))), forgeEvents: JSON.stringify(s.db.events()), letters: JSON.stringify(s.db.rows('ev_outbox_item')), audit: JSON.stringify(s.db.audit()),
      moduleEvents: JSON.stringify(logged()), wire: JSON.stringify(sent.map((x) => x.body)), log,
    }
    const leaks = Object.entries(places).flatMap(([place, text]) => [...Object.values(keys), ...refs, EMAIL].filter((secret) => text.includes(secret)).map((secret) => [place, secret === EMAIL ? '邮箱' : refs.includes(secret) ? '引用名' : 'key']))
    h.check('6 会话、Forge 的事件与信件与审计、事件日志、发给上游的、DSH 日志里没有 key、引用名、邮箱', refs.length === 2 && all.length === 5 && leaks.length === 0, { refs: refs.length, leaks })
    const thrown = log.split('\n').filter((l) => /Unhandled|uncaught|TypeError|ReferenceError|^\s+at /i.test(l)).map((l) => l.slice(0, 400))
    h.check('6 DSH 日志里没有抛错', thrown.length === 0, { thrown })
    const bad = s.db.events().filter((/** @type {any} */ e) => e.type === 'system.degraded' && e.data?.reason !== 'optional-service')
    h.check('6 Forge 没有记下自己出毛病（可选服务来去不算）', bad.length === 0, bad)
    return log.split('\n').filter((l) => /forge|subscription|warn|error/i.test(l)).map((l) => l.replace(/token=[^&\s"']*/g, 'token=…').slice(0, 400)).slice(0, 80)
  })
  vendor.scriptOpencode(null)
  return { events: logged().length, requests: sent.length }
}
