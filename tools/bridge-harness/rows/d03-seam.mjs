// d03 行（接缝版本 3；只在 DSH 0.4 上跑，Forge 只收 0.4）：订阅模块与真的 Forge 装在同一个 DSH 里，Forge 问得到额度、切得了号。
// 要带 --forge <Forge 的工作树>：run.mjs 把它只读链进 profile，接缝小样也用那一棵的。假模型是接缝小样的，上游是回环上的假上游，key 现编。
//   - 两个插件都起得来：Forge 的 system.health 是 ready、日志里没有抛错；订阅模块的 describe() 报 seam 3。
//   - Leader 会话里的模型调 forge_quota：回给它的有假账号的窗口读数，不是查不到；没有邮箱、key、引用名。
//   - 调 forge_account_switch：当前号真的换了，真请求用的就是那把 key；切号记录、events.json、Forge 的审计都记着是 leader、哪个会话。
//   - 被拒的带码：没有这个号、停用的 key。目标号在冷却时照设，写明落到哪。
//   - 额度用尽：events.json 里一条 quota.exhausted，不自动换号（开关是关的）；重载插件之后日志读得回。
// --row-config '{"tools":false}'：那一版 Forge 还没有两件工具（master），只看起得来、问得到接缝、日志没抛错。
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ERRORS } from '../../../tests/fixtures/opencode/replies.mjs'
import { ANSWER, installRedirect, vendorUpstream } from '../lib/d03.mjs'
import { config, endView, reloadModule, sayAndWait, stateJson, until } from '../lib/inside.mjs'

export const meta = { id: 'd03-seam', title: '接缝版本 3：Forge 查得到额度、切得了号', timeoutMs: 300_000 }

const ROUTE = 'forge-opencode'
const MODEL = 'glm-5.3'
const [QUOTA, SWITCH] = ['forge_quota', 'forge_account_switch']

/** @param {any} h */
export async function run(h) {
  const c = config()
  if (c.forgeDir === null) throw new Error('要带 --forge <Forge 的工作树>')
  /** @param {string} name */
  const lib = (name) => import(pathToFileURL(join(c.seamsDir, 'experiments', name)).href)
  const [{ openStage }, { forgeCall }, { mainLog }] = await Promise.all([lib('forge-subagent-lib.mjs'), lib('forge-http-lib.mjs'), lib('presets-routes-lib.mjs')])
  const vendor = await vendorUpstream()
  installRedirect(vendor.origin)
  const api = h.ctx.get('forgeSubscription')
  const forge = (/** @type {string} */ verb, args = {}) => forgeCall({ logFile: mainLog(h) }, verb, args)
  const events = () => stateJson(h, 'events.json')?.events ?? []

  // ── 起得来 ──
  const health = await until(async () => { const r = await forge('system.health'); return r.envelope?.ok === true && r.envelope.data?.state === 'ready' ? r.envelope.data : null }, { timeoutMs: 60_000, intervalMs: 500, what: 'Forge 的 system.health 是 ready' })
  h.evidence('health', health)
  h.check('Forge 起来了：system.health 是 ready', health !== null, { state: health.state, features: health.features, instance: health.instance })
  const described = await api.describe()
  h.check('订阅模块报接缝版本 3，带着登记了的路由', described.seam === 3 && described.routes.some((/** @type {any} */ r) => r.route === ROUTE && r.kind === 'key'), { seam: described.seam, routes: described.routes })

  // ── 假账号：OpenCode 两把、Kimi 一把 ──
  const keys = { A: 'sk-opencode-FAKE-a-' + randomBytes(12).toString('hex'), B: 'sk-opencode-FAKE-b-' + randomBytes(12).toString('hex'), K: 'sk-kimi-FAKE-k-' + randomBytes(12).toString('hex') }
  const a = (await api.credentialsSet({ provider: 'opencode', value: keys.A })).accountId
  const b = (await api.credentialsSet({ provider: 'opencode', value: keys.B })).accountId
  await api.credentialsSet({ provider: 'kimi', value: keys.K })
  await api.setCurrent({ provider: 'opencode', pool: 'key', accountId: a, by: 'panel' })
  /** @type {any[]} */
  const heard = []
  const off = await api.onEvent((/** @type {any} */ e) => { heard.push({ id: e.id, onDisk: events().some((/** @type {any} */ x) => x.id === e.id) }) })
  const models = await until(async () => { const rows = await api.models().catch(() => []); return rows.some((/** @type {any} */ r) => r.route === ROUTE && r.model === MODEL) ? rows : null }, { timeoutMs: 30_000, intervalMs: 250, what: '接缝的 models() 列出 ' + MODEL })
  h.evidence('models', models)
  h.check('models() 是数组：每行有路由、池、窗口与能不能用', models.every((/** @type {any} */ r) => typeof r.contextWindow === 'number' && r.contextWindow > 0 && typeof r.usableNow === 'boolean' && r.route.startsWith('forge-')), models.slice(0, 3))
  const reading = await api.readingFor({ route: ROUTE, model: MODEL })
  h.check('readingFor：A 的实时读数，5 小时剩 80%', reading.state === 'live' && reading.accountId === a && reading.windows.some((/** @type {any} */ w) => w.kind === '5h' && w.remainingPercent === 80), reading)

  // ── Forge 的 Leader 预设跑在本模块的路由上：每轮的简报与动态压缩都要问接缝 ──
  const { PRESETS } = await import(pathToFileURL(join(c.forgeDir, 'types', 'presets.js')).href)
  const { sessionId: onRoute } = await h.createSession({ preset: PRESETS.leader.id, cwd: h.layout.work })
  ;(await h.agent(onRoute)).model.select({ provider: ROUTE, model: MODEL })
  for (const n of [1, 2]) {
    const r = await sayAndWait(h, onRoute, `seam: leader turn ${n}`, { timeoutMs: 90_000 })
    h.check(`Leader 预设的会话跑在 ${ROUTE} 上，第 ${n} 轮答完`, endView(r.end).kind === 'completed' && r.text.includes(ANSWER.opencode), { end: endView(r.end), text: r.text.slice(0, 200) })
  }

  // system.health 的 features.forgeSubscription 只说服务在不在；接缝接没接上看成员的额度：没接上（旧版、不答）是 unknown/SUBSCRIPTION_ABSENT。
  const members = await until(async () => { const r = await forge('member.list'); return r.envelope?.ok === true ? r.envelope.data : null }, { timeoutMs: 30_000, what: 'Forge 的 member.list' })
  h.evidence('member-list', members)
  const mine = members.members?.find((/** @type {any} */ m) => m.sessionId === onRoute)
  h.check('Forge 的 member.list：这个 Leader 的额度是经接缝读的，live，5 小时剩 80%', mine?.quota?.state === 'live' && mine.quota.value.source === 'forgeSubscription' && mine.quota.value.accountId === a
    && mine.quota.value.windows.some((/** @type {any} */ w) => w.kind === '5h' && w.remainingPercent === 80), mine?.quota ?? members)

  if (c.rowConfig.tools !== false) await tools()
  async function tools() {
    const s = await openStage(h)
    const L = await s.open(PRESETS.leader.id)
    const leader = async (/** @type {string} */ name, args = {}) => (await s.run(L, [[name, args]]))[0]
    const current = async () => (await api.currentAccount({ provider: 'opencode', pool: 'key' })).current?.accountId
    /** 真发一句，回这一句用的是哪把 key。 */
    const speak = async (/** @type {any} */ answer = null) => {
      /** @type {string[]} */
      const used = []
      vendor.scriptOpencode((/** @type {any} */ req) => { used.push(Object.entries(keys).find(([, value]) => value === req.apiKey)?.[0] ?? 'other'); return answer })
      const { sessionId } = await h.createSession({ preset: 'standard', cwd: h.layout.work })
      ;(await h.agent(sessionId)).model.select({ provider: ROUTE, model: MODEL })
      const r = await sayAndWait(h, sessionId, 'seam: say the fixed phrase', { timeoutMs: 90_000 })
      vendor.scriptOpencode(null)
      return { sessionId, used: [...new Set(used)].join(''), text: r.text, end: endView(r.end) }
    }

    // ── 查额度 ──
    const look = await leader(QUOTA)
    h.evidence('forge_quota', look)
    const pool = (/** @type {any} */ answer, /** @type {string} */ id) => answer.value?.pools?.find((/** @type {any} */ p) => p.pool === id)
    const left = (/** @type {any} */ account) => Object.fromEntries((account?.windows ?? []).map((/** @type {any} */ w) => [w.kind, w.remainingPercent]))
    const row = pool(look, 'opencode/key')
    h.check('forge_quota：OpenCode 两把 key 的三个窗口都有数（剩 80、70、60），当前是 A，没有一句查不到', look.ok && row?.current?.accountId === a && row.accounts.length === 2
      && row.accounts.every((/** @type {any} */ x) => x.state === 'live' && JSON.stringify(left(x)) === JSON.stringify({ '5h': 80, weekly: 70, monthly: 60 })) && look.value.note === undefined, look.value)
    h.check('forge_quota：Kimi 的池也有数', pool(look, 'kimi/key')?.accounts?.[0]?.state === 'live' && pool(look, 'kimi/key').accounts[0].windows.length > 0, pool(look, 'kimi/key'))

    // ── 切号 ──
    const switched = await leader(SWITCH, { provider: 'opencode', pool: 'key', accountId: b, reason: '甲号留着晚上用' })
    const spoke = await speak()
    const record = (stateJson(h, 'accounts.json')?.switches ?? []).at(-1)
    const event = events().findLast((/** @type {any} */ e) => e.type === 'account.switched')
    h.evidence('switch', { switched, record, event, spoke })
    h.check('forge_account_switch：当前号真的换成 B，真请求用的是 B', switched.ok && switched.value.usableNow === true && await current() === b && spoke.used === 'B' && spoke.text.includes(ANSWER.opencode), { switched, spoke })
    h.check('切号记录与 account.switched 都记着是 leader 的这个会话切的，从 A 到 B', record?.by === 'leader' && record.actorSessionId === L && record.from === a && record.to === b
      && event?.by === 'leader' && event.reason === 'manual' && event.actorSessionId === L && event.from.accountId === a && event.to.accountId === b, { record, event })
    const again = await leader(QUOTA, { provider: 'opencode', includeSessions: true })
    h.check('再查：最近的切号头一条是 leader 切的；刚说话的会话列在 B 上', again.value?.switches?.[0]?.by === 'leader' && again.value.switches[0].to.accountId === b && again.value.switches[0].actorSessionId === L
      && again.value.servingSessions.some((/** @type {any} */ x) => x.sessionId === spoke.sessionId && x.accountId === b), again.value)

    // ── 额度用尽：开关是关的，不换号 ──
    const spent = await speak({ status: ERRORS.quota.status, body: ERRORS.quota.body, retryAfter: '600', label: 'seam quota' })
    const exhausted = await until(() => events().findLast((/** @type {any} */ e) => e.type === 'quota.exhausted'), { timeoutMs: 10_000, what: 'quota.exhausted 落盘' })
    const cooled = await leader(QUOTA, { provider: 'opencode' })
    const onB = pool(cooled, 'opencode/key')?.accounts.find((/** @type {any} */ x) => x.accountId === b)
    h.check('B 被明确拒了额度：一条 quota.exhausted，当前还是 B，没换到 A 重发；forge_quota 里 B 带着冷却', spent.used === 'B' && spent.end.kind === 'error' && await current() === b && exhausted.accountId === b && exhausted.evidence === 'request' && exhausted.wasCurrent === true && onB?.cooldowns?.length === 1, { spent, exhausted, onB })
    await api.setAutoSwitch({ provider: 'opencode', enabled: true })
    await leader(SWITCH, { provider: 'opencode', pool: 'key', accountId: a, reason: '先用甲' })
    const back = await leader(SWITCH, { provider: 'opencode', pool: 'key', accountId: b, reason: '切到冷却中的' })
    h.check('切到冷却中的 B（开着自动切换）：照设，写明此刻用不了、何时恢复、恢复之前落到 A', back.ok && back.value.usableNow === false && typeof back.value.earliestRecoveryAt === 'string' && back.value.note.includes(a), back)

    // ── 被拒 ──
    const nobody = await leader(SWITCH, { provider: 'opencode', pool: 'key', accountId: 'nobody', reason: '试' })
    const stranger = await leader(SWITCH, { provider: 'no-such', accountId: a, reason: '试' })
    await api.accountAction('disable', { provider: 'opencode', accountId: a })
    const disabled = await leader(SWITCH, { provider: 'opencode', pool: 'key', accountId: a, reason: '试' })
    h.evidence('refused', { nobody, stranger, disabled })
    const code = (/** @type {any} */ o) => /^([A-Z][A-Z_]+)/.exec(o.caught?.message ?? o.message ?? '')?.[1] ?? null
    h.check('被拒的都带码，当前号没动', [nobody, stranger, disabled].every((o) => !o.ok && code(o) !== null && code(o) !== 'INTERNAL') && code(nobody) === 'NOT_FOUND' && code(disabled) === 'ACTION_UNSUPPORTED' && await current() === b, [nobody, stranger, disabled].map((o) => ({ code: code(o), text: o.text })))

    // ── 模型看得到的、日志里写下的，都没有凭据 ──
    const said = JSON.stringify(h.events(L)) + JSON.stringify(events())
    const refs = (stateJson(h, 'accounts.json')?.accounts ?? []).map((/** @type {any} */ x) => x.source.ref).filter((/** @type {any} */ x) => typeof x === 'string')
    h.check('Leader 会话与事件日志里没有 key、引用名、邮箱', refs.length >= 3 && [...Object.values(keys), ...refs].every((secret) => !said.includes(secret)) && !/[\w.]+@[\w-]+\.[a-z]{2,}/i.test(JSON.stringify(events())), { refs: refs.length })
  }

  // ── 事件：先落盘后提醒；重载之后读得回 ──
  off()
  h.check('听到每一条事件的时候，它已经在 events.json 里', heard.every((x) => x.onDisk) && (c.rowConfig.tools === false || heard.length >= 4), heard)
  const before = await api.events({})
  await reloadModule(h)
  const after = await until(() => h.ctx.get('forgeSubscription')?.events({}), { timeoutMs: 30_000, what: '重载之后的 events()' })
  h.check('插件重载之后：同一个 epoch，事件都读得回', after.epoch === before.epoch && before.events.every((/** @type {any} */ e, /** @type {number} */ i) => after.events[i]?.id === e.id), { before: before.events.length, after: after.events.length })
  const still = await until(async () => { const r = await forge('system.health'); return r.envelope?.data?.state === 'ready' ? r.envelope.data : null }, { timeoutMs: 30_000, what: '重载之后 Forge 还是 ready' })
  h.check('订阅模块重载之后 Forge 还是 ready', still !== null, { state: still.state })
  if (c.rowConfig.tools !== false) {
    const seen = await until(async () => { const r = await forge('quota.inventory', { provider: 'opencode' }); return r.envelope?.data?.pools?.length > 0 ? r.envelope.data : null }, { timeoutMs: 30_000, what: '重载之后 Forge 又问得到额度' })
    h.check('订阅模块重载之后 Forge 又接上了接缝：额度照样问得到', seen.pools[0].accounts.every((/** @type {any} */ x) => x.windows?.length > 0), seen)
  }

  // Forge 的事件里也没有出错的：除了导入的 quota.*（用尽本来就带原因），带 error 的一条都没有；system.degraded 只有可选服务来去那一种
  const said = (await forge('event.list', { filter: {}, limit: 200 })).envelope
  h.evidence('forge-events', said)
  const bad = (said?.data?.events ?? []).filter((/** @type {any} */ e) => ((e.error ?? null) !== null && !e.type.startsWith('quota.')) || (e.type === 'system.degraded' && e.data?.reason !== 'optional-service'))
  h.check('Forge 的事件里没有出错的', said?.ok === true && said.data.events?.length > 0 && bad.length === 0, { bad, count: said?.data?.events?.length ?? said })

  const lines = readFileSync(mainLog(h), 'utf8').split('\n')
  const thrown = lines.filter((l) => /Unhandled|uncaught|TypeError|ReferenceError|^\s+at /i.test(l)).map((l) => l.slice(0, 400))
  h.check('DSH 日志里没有抛错', thrown.length === 0, { thrown })
  h.evidence('dsh-log', lines.filter((l) => /forge|subscription|warn|error/i.test(l)).map((l) => l.replace(/token=[^&\s"']*/g, 'token=…').slice(0, 400)).slice(0, 80))
  return { events: after.events.length }
}
