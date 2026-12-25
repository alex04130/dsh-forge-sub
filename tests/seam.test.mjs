// 给 Forge 的接缝，版本 3（host/seam.js、host/seam-log.js、types/seam.d.ts）。
// 台子同 key 池的测试（tests/kimi-harness.mjs）：真实的状态文件、假凭据库、拨得动的钟、假上游；key 都是编的，一个请求也不出去。
// 不进 tsconfig 的 include：起整个服务（同 tests/kimi-pool.test.mjs）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, readdir, writeFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MINUTE, START, fakeKey, kimiId, kimiRecord, kimiService } from './kimi-harness.mjs'
import { KIMI_USAGE_URL } from '../providers/key/index.js'
import { accountIdFor } from '../core/ids.js'
import { MIN_CONTEXT_WINDOW } from '../core/model-settings.js'
import { SEAM_METHODS } from '../host/seam.js'
import { MAX_EVENTS, createEventLog } from '../host/seam-log.js'

const MODEL = 'kimi-for-coding'
const [REF_A, REF_B] = ['KIMI_CODING_API_KEY', 'KIMI_API_KEY']
const [A, B] = [kimiId(REF_A), kimiId(REF_B)]
const QUOTA = { code: 'ACCOUNT_QUOTA', message: 'limit reached for someone@example.com with ' + fakeKey('leak'), retryAfterMs: 10 * MINUTE }
const llm = { listModels: async (route) => (route === 'forge-kimi' ? [{ id: MODEL }, { id: 'k3' }] : []), resolveModelInfo: async (_route, model) => ({ context: { contextWindow: model === 'k3' ? 1_000_000 : undefined } }) }

/** 两把 key 的 Kimi 池，A 是当前；读数由 usage 定（剩余百分比；'fail' 是读不到、'auth' 是被拒）。 */
async function twoKeys(t, options = {}) {
  /** @type {Record<string, number | 'fail' | 'auth'>} */
  const usage = { a: 80, b: 60 }
  /** 假上游收到的查额度请求，记是哪把 key。 @type {string[]} */
  const asked = []
  const reset = { at: new Date(START + 60 * MINUTE).toISOString() }
  const h = await kimiService(t, {
    secrets: { [REF_A]: fakeKey('a'), [REF_B]: fakeKey('b') },
    files: { accounts: { version: 1, accounts: [kimiRecord(REF_A, { pinned: true, label: '甲 someone@example.com' }), kimiRecord(REF_B)], removed: [] }, ...options.files },
    deps: {
      ownRoutes: ['forge-kimi', 'forge-opencode'], recordEvents: true, llm: () => llm,
      fetch: async (url, init) => {
        const key = String(init?.headers?.authorization ?? init?.headers?.Authorization ?? '')
        if (String(url) !== KIMI_USAGE_URL) throw new TypeError('假上游不认识：' + url)
        const which = key.includes('FAKE-a-') ? 'a' : 'b'
        asked.push(which)
        const left = usage[which]
        if (left === 'auth') return Response.json({ error: { message: 'invalid key' } }, { status: 401 })
        if (left === 'fail') return Response.json({}, { status: 503 })
        return Response.json({ usages: { limit_5h: { used_ratio: (100 - left) / 100, reset_time: reset.at } } })
      },
      ...options.deps,
    },
  })
  const seen = []
  /** 听到一条事件的那一刻，盘上已经有没有它。 */
  const onDisk = []
  const listen = async () => h.service.seam.onEvent((event) => {
    seen.push(event)
    onDisk.push(readFile(join(h.dir, 'events.json'), 'utf8').then((text) => JSON.parse(text).events.some((entry) => entry.id === event.id)))
  })
  let off = await listen()
  t.after(async () => { off(); await h.service.close() })
  return {
    ...h, usage, asked, reset, seen, onDisk,
    get seam() { return h.service.seam }, get service() { return h.service }, get state() { return h.state },
    pool: () => h.service.keyPools.kimi,
    events: async () => (await h.service.seam.events({})).events,
    async restart() { off(); await h.service.close(); await h.reload(); off = await listen() },
  }
}

test('接缝的形状：types/seam.d.ts 与 Forge 那份副本逐字一致；声明的方法与 SEAM_METHODS 一一对应、都是函数；describe() 才报 seam 3', async (t) => {
  const text = await readFile(new URL('../types/seam.d.ts', import.meta.url), 'utf8')
  // Forge 的 types/external/forge-subscription-v3.d.ts 是它的带版本副本：改它就要与 Forge 一起改
  assert.equal(createHash('sha256').update(text).digest('hex'), 'ac80b6bf2b80adae378b6204e40448ecbefa2bd3f7662473165ed87e1090660d')
  const body = text.slice(text.indexOf('interface ForgeSubscriptionSeamV3'))
  assert.deepEqual([...body.matchAll(/^ {2}(\w+): \(/gm)].map((match) => match[1]).sort(), [...SEAM_METHODS].sort())
  const h = await twoKeys(t)
  assert.deepEqual(Object.keys(h.seam).sort(), [...SEAM_METHODS].sort())
  for (const name of SEAM_METHODS) assert.equal(typeof h.seam[name], 'function', name)
  const described = await h.seam.describe()
  assert.equal(described.seam, 3)
  assert.deepEqual(described.routes, [{ route: 'forge-kimi', provider: 'kimi', pool: 'key', kind: 'key' }, { route: 'forge-opencode', provider: 'opencode', pool: 'key', kind: 'key' }])
  assert.deepEqual(described.sessionOptions, [])
  assert.equal('seam' in h.service.api.describe(), false, 'HTTP 那一侧的形状不变')
})

test('readingFor：读过才有数，没读过、没有号、不归本模块管的各写原因，读数不补 0；routeOf 只认本模块的路由名', async (t) => {
  const h = await twoKeys(t)
  assert.deepEqual(await h.seam.readingFor({ route: 'kimi-coding', model: MODEL }), { state: 'unknown', at: null, reason: 'NOT_COVERED', route: 'kimi-coding' })
  assert.deepEqual(await h.seam.readingFor({ route: 'forge-opencode', model: 'glm-5.3' }), { state: 'unknown', at: null, reason: 'NO_ACCOUNT', route: 'forge-opencode', provider: 'opencode', pool: 'key' })
  h.usage.a = 'fail'
  await h.seam.refresh({ provider: 'kimi', accountId: A }).catch(() => {})
  const failed = await h.seam.readingFor({ route: 'forge-kimi', model: MODEL })
  assert.deepEqual([failed.state, failed.at, failed.reason, 'windows' in failed, failed.accountId, failed.usableNow], ['unknown', null, 'REFRESH_FAILED', false, A, true])
  h.usage.a = 80
  await h.seam.refresh({ provider: 'kimi', accountId: A })
  assert.deepEqual(await h.seam.readingFor({ route: 'forge-kimi', model: MODEL }), {
    state: 'live', at: START, route: 'forge-kimi', provider: 'kimi', pool: 'key', accountId: A, label: '甲 [邮箱]', usableNow: true, earliestRecoveryAt: null,
    windows: [{ kind: '5h', scope: null, remainingPercent: 80, resetsAt: START + 60 * MINUTE }],
  })
  h.clock.now += 3 * 60 * MINUTE
  assert.equal((await h.seam.readingFor({ route: 'forge-kimi', model: MODEL })).state, 'stale')
  assert.deepEqual(await h.seam.routeOf({ provider: 'forge-kimi', model: MODEL }), { route: 'forge-kimi', pool: 'key' })
  assert.equal(await h.seam.routeOf({ provider: 'kimi-coding', model: MODEL }), null)
})

test('models() 是数组：窗口照 DSH 看到的，查不到的写 fallback-min；目录整个读不到是抛错，不是空表', async (t) => {
  const h = await twoKeys(t)
  const rows = await h.seam.models()
  assert.deepEqual(rows.map((row) => [row.route, row.model, row.contextWindow, row.contextWindowSource, row.usableNow]), [['forge-kimi', MODEL, MIN_CONTEXT_WINDOW, 'fallback-min', true], ['forge-kimi', 'k3', 1_000_000, 'catalog', true]])
  assert.deepEqual([rows[0].provider, rows[0].pool, rows[0].routeKind, rows[0].sessionOptions, rows[0].earliestRecoveryAt], ['kimi', 'key', 'key', [], null])
  const broken = await twoKeys(t, { deps: { llm: () => ({ listModels: async () => { throw new Error('坏了') } }) } })
  await assert.rejects(broken.seam.models(), { code: 'QUOTA_UNAVAILABLE' })
})

test('设为当前：leader 经接缝切，切号记录与 account.switched 都记着 leader 与会话；事件先落盘后提醒，重启后读得回；同一个号再设一次不多记', async (t) => {
  const h = await twoKeys(t)
  const result = await h.seam.setCurrent({ provider: 'kimi', pool: 'key', accountId: B, by: 'leader', actor: { sessionId: 's-leader' } })
  assert.deepEqual([result.from, result.current, result.usableNow, result.earliestRecoveryAt], [{ accountId: A, label: '甲 [邮箱]' }, { accountId: B, label: 'Kimi' }, true, null])
  assert.deepEqual((await h.seam.currentAccount({ provider: 'kimi', pool: 'key' })).current, { accountId: B, label: 'Kimi' })
  const events = await h.seam.events({})
  assert.equal(events.events.length, 1)
  const [event] = events.events
  assert.deepEqual([event.type, event.by, event.reason, event.actorSessionId, event.from.accountId, event.to.accountId, event.causeEventId, event.route], ['account.switched', 'leader', 'manual', 's-leader', A, B, null, 'forge-kimi'])
  assert.equal(event.id, event.epoch + ':' + event.seq)
  assert.deepEqual(h.seen, [event])
  assert.deepEqual(await Promise.all(h.onDisk), [true])
  assert.deepEqual((h.state.accounts.get().switches ?? []).map((entry) => [entry.by, entry.actorSessionId]), [['leader', 's-leader']])
  assert.deepEqual(await h.seam.switches({}), [event])
  assert.deepEqual(await h.seam.switches({ after: event.at }), [])
  await h.seam.setCurrent({ provider: 'kimi', pool: 'key', accountId: B, by: 'leader' })
  assert.equal((await h.events()).length, 1)

  await h.restart()
  const again = await h.seam.events({})
  assert.deepEqual([again.epoch, again.events, again.last, again.epochChanged], [events.epoch, [event], { epoch: event.epoch, seq: event.seq }, false])
  assert.deepEqual((await h.seam.events({ after: again.last })).events, [])
  const other = await h.seam.events({ after: { epoch: 'someone-else', seq: 99 } })
  assert.deepEqual([other.epochChanged, other.events.length], [true, 1])
})

test('设为当前被拒：各带各的码，什么也没变', async (t) => {
  const h = await twoKeys(t)
  const ask = (/** @type {any} */ q) => h.seam.setCurrent({ provider: 'kimi', pool: 'key', accountId: B, by: 'leader', ...q })
  await assert.rejects(ask({ provider: 'nobody' }), { code: 'UNKNOWN_PROVIDER' })
  await assert.rejects(ask({ accountId: 'nothere' }), { code: 'UNKNOWN_ACCOUNT' })
  await assert.rejects(ask({ pool: 'siwc' }), { code: 'BAD_REQUEST' })
  await assert.rejects(ask({ by: 'someone' }), { code: 'BAD_REQUEST' })
  await assert.rejects(ask({ actor: { sessionId: 7 } }), { code: 'BAD_REQUEST' })
  await h.service.api.accountAction('disable', { provider: 'kimi', accountId: B })
  await assert.rejects(ask({}), (/** @type {any} */ error) => typeof error.code === 'string' && error.code !== '')
  assert.equal((await h.seam.currentAccount({ provider: 'kimi', pool: 'key' })).current.accountId, A)
  assert.deepEqual(await h.events(), [])
})

/** Grok 与 ChatGPT 的常规池：甲、丙是原生登录（甲是当前），key 是 XAI_API_KEY，cli 是旧版经官方 CLI 登记的。运行时是只声明了存法的假条目。 */
async function nativePools(t) {
  const slot = (/** @type {string} */ provider, /** @type {string} */ id, fields = {}, source = {}) => ({
    provider, accountId: id, identity: 'slot:' + id, label: id, enabled: true, pinned: false, multiplier: 1, createdAt: 1, ...fields,
    source: { kind: 'runtime-slot', slot: id, managed: true, tokenRef: 'FORGE_SUBSCRIPTION_' + provider.toUpperCase() + '_' + id.toUpperCase(), ...source },
  })
  const key = accountIdFor('grok', 'ref:XAI_API_KEY')
  const h = await kimiService(t, {
    files: { accounts: { version: 1, removed: [], accounts: [
      slot('grok', 'g1', { pinned: true }), slot('grok', 'g2'), slot('grok', 'cli', {}, { tokenRef: undefined }),
      { provider: 'grok', accountId: key, identity: 'ref:XAI_API_KEY', label: 'XAI_API_KEY', enabled: true, pinned: false, multiplier: 1, source: { kind: 'credential-ref', ref: 'XAI_API_KEY' }, createdAt: 1 },
      slot('chatgpt', 'c1', { pinned: true }, { pool: 'codex' }), slot('chatgpt', 'c2', {}, { pool: 'codex' }),
    ] } },
    deps: { ownRoutes: ['forge-grok', 'forge-chatgpt-codex'], recordEvents: true, runtimeProviders: { grok: { id: 'grok', storage: 'secret' }, chatgpt: { id: 'chatgpt', storage: 'secret' } } },
  })
  t.after(() => h.service.close())
  return { ...h, key, seam: h.service.seam }
}

test('设为当前：停用的号在哪个池都被拒（Grok、ChatGPT 常规池也是），原当前号不动，一条事件也不多；启用了就能设', async (t) => {
  const h = await nativePools(t)
  for (const [q, current, other] of /** @type {const} */ ([[{ provider: 'grok' }, 'g1', 'g2'], [{ provider: 'chatgpt', pool: 'codex' }, 'c1', 'c2']])) {
    await h.api.accountAction('disable', { provider: q.provider, accountId: other })
    const before = (await h.seam.events({})).events.length
    await assert.rejects(h.seam.setCurrent({ ...q, accountId: other, by: 'leader' }), { code: 'ACTION_UNSUPPORTED' })
    assert.equal((await h.seam.currentAccount(q)).current?.accountId, current)
    assert.equal(h.state.accounts.get().accounts.find((account) => account.accountId === current)?.pinned, true)
    assert.equal((await h.seam.events({})).events.length, before)
    await h.api.accountAction('enable', { provider: q.provider, accountId: other })
    const done = await h.seam.setCurrent({ ...q, accountId: other, by: 'leader' })
    assert.deepEqual([done.from?.accountId, done.current?.accountId, done.usableNow], [current, other, true])
  }
  assert.deepEqual((await h.seam.events({})).events.map((event) => [event.type, event.by]), [['account.switched', 'leader'], ['account.switched', 'leader']])
})

test('设为当前：这条路由用不上的号（Grok 的 API key、旧版经官方 CLI 登记的）被拒；面板把 key 置顶了，currentAccount 与池快照一样说没有当前号', async (t) => {
  const h = await nativePools(t)
  for (const accountId of [h.key, 'cli']) await assert.rejects(h.seam.setCurrent({ provider: 'grok', accountId, by: 'leader' }), { code: 'ACTION_UNSUPPORTED' })
  assert.equal((await h.seam.currentAccount({ provider: 'grok' })).current?.accountId, 'g1')
  assert.deepEqual((await h.seam.events({})).events, [])
  const pool = async () => (await h.seam.poolSnapshot({ pools: [{ provider: 'grok', pool: null }] }))[0]
  assert.deepEqual([(await pool()).current?.accountId, (await pool()).accounts.map((account) => account.accountId)], ['g1', ['g1', 'g2']])
  await h.api.accountAction('pin', { provider: 'grok', accountId: h.key })
  assert.deepEqual([(await h.seam.currentAccount({ provider: 'grok' })).current, (await pool()).current], [null, null])
})

test('到点重查跳过停用的号：不发请求、不记次数、不发事件；启用之后照样查', async (t) => {
  const h = await twoKeys(t)
  h.usage.a = 0
  await h.seam.refresh({ provider: 'kimi', accountId: A })
  assert.equal((await h.events()).at(-1).type, 'quota.exhausted')
  await h.service.api.accountAction('disable', { provider: 'kimi', accountId: A })
  const before = (await h.events()).length
  h.asked.length = 0
  for (let n = 0; n < 12; n += 1) { h.clock.now += 65 * MINUTE; await h.service.recheck() }
  assert.deepEqual([h.asked, (await h.events()).length], [[], before])
  await h.service.api.accountAction('enable', { provider: 'kimi', accountId: A })
  h.usage.a = 90
  h.reset.at = new Date(h.clock.now + 300 * MINUTE).toISOString()
  await h.service.recheck()
  assert.deepEqual([h.asked, (await h.events()).at(-1).type], [['a'], 'quota.reset'])
})

test('请求被明确拒了额度：一回用尽只记一条；开着开关换到 B，account.switched 指着那一条；到点重查真好了才发 quota.reset；事件里没有邮箱、key、引用名', async (t) => {
  const h = await twoKeys(t)
  await h.service.api.setAutoSwitch({ provider: 'kimi', enabled: true })
  const binding = await h.pool().acquire({ model: MODEL, sessionId: 's1', purpose: 'turn' })
  assert.deepEqual((await h.seam.servingSessions({ provider: 'kimi' })).active, [{ sessionId: 's1', route: 'forge-kimi', provider: 'kimi', pool: 'key', accountId: A, model: MODEL, kind: 'request', state: 'waiting-output', since: START, purpose: 'turn' }])
  assert.equal((await h.pool().failBeforeOutput(binding.bindingId, QUOTA)).action, 'switch')
  await h.pool().commit(binding.bindingId)
  assert.equal((await h.seam.servingSessions({ sessionId: 's1' })).active[0].accountId, B)
  await h.pool().release(binding.bindingId)
  assert.deepEqual(await h.seam.servingSessions({ sessionId: 's1' }), { active: [], last: [{ sessionId: 's1', provider: 'kimi', pool: 'key', accountId: B, model: MODEL, at: START }] })

  const [spent, moved, ...rest] = await h.events()
  assert.deepEqual(rest, [])
  assert.deepEqual([spent.type, spent.accountId, spent.evidence, spent.resetSource, spent.untilMs, spent.outputStarted, spent.wasCurrent, spent.poolExhausted, spent.sessionId], ['quota.exhausted', A, 'request', 'server', START + 10 * MINUTE, false, true, false, 's1'])
  assert.deepEqual([moved.type, moved.by, moved.reason, moved.causeEventId, moved.to.accountId], ['account.switched', 'auto', 'quota-exhausted', spent.id, B])
  const [pool] = await h.seam.poolSnapshot({})
  assert.deepEqual([pool.provider, pool.current.accountId, pool.accounts.map((account) => [account.accountId, account.tier, account.usableNow])], ['kimi', B, [[A, 'exhausted', false], [B, 'unknown', true]]])
  assert.deepEqual((await h.seam.cooldowns()).map((entry) => [entry.accountId, entry.reason]), [[A, 'QUOTA_EXCEEDED']])

  await h.service.recheck()
  assert.equal((await h.events()).length, 2, '没到点不查')
  h.clock.now += 11 * MINUTE
  // 池快照刚在后台读过一次，等它写完：搭上那一次的不算到点之后读的
  await new Promise((resolve) => setTimeout(resolve, 20))
  await h.service.recheck()
  const reset = (await h.events()).at(-1)
  assert.deepEqual([reset.type, reset.exhaustedEventId, reset.verified, reset.remainingPercent, reset.poolUsableNow], ['quota.reset', spent.id, true, 80, true])
  await h.service.recheck()
  assert.equal((await h.events()).length, 3)
  const disk = await readFile(join(h.dir, 'events.json'), 'utf8')
  const said = JSON.stringify([await h.seam.inventory(), await h.seam.poolSnapshot({}), await h.seam.switches({})])
  for (const secret of ['someone@example.com', 'sk-kimi', REF_A, REF_B]) for (const text of [disk, said]) assert.ok(!text.includes(secret), secret)
})

test('读数引出的事件：低额度一个周期只说一次；用尽、到点读数还在用尽就接着查，查到头发 gave_up 只一次', async (t) => {
  const h = await twoKeys(t)
  h.usage.a = 8
  await h.seam.refresh({ provider: 'kimi', accountId: A })
  h.clock.now += MINUTE
  await h.seam.refresh({ provider: 'kimi', accountId: A })
  const [low, ...more] = await h.events()
  assert.deepEqual([low.type, low.remainingPercent, low.thresholdPercent, low.window, low.isCurrent, more.length], ['quota.low', 8, 10, { kind: '5h', scope: null }, true, 0])
  h.usage.a = 0
  h.clock.now += MINUTE
  await h.seam.refresh({ provider: 'kimi', accountId: A })
  const spent = (await h.events()).at(-1)
  assert.deepEqual([spent.type, spent.evidence, spent.resetSource, spent.untilMs, spent.poolExhausted], ['quota.exhausted', 'reading', 'reading', START + 60 * MINUTE, true])
  assert.deepEqual((await h.seam.readingFor({ route: 'forge-kimi', model: MODEL })).usableNow, false)
  // 重置时刻不往后走
  for (let n = 0; n < 12; n += 1) { h.clock.now += 65 * MINUTE; await h.service.recheck() }
  const gaveUp = (await h.events()).filter((event) => event.type === 'quota.recheck.gave_up')
  assert.deepEqual(gaveUp.map((event) => [event.exhaustedEventId, event.reason, event.resetSource]), [[spent.id, 'reset-not-advancing', 'suspect']])
  // 放弃之后读数自己好了，照样收尾
  h.usage.a = 90
  h.reset.at = new Date(h.clock.now + 300 * MINUTE).toISOString()
  await h.seam.refresh({ provider: 'kimi', accountId: A })
  assert.deepEqual((await h.events()).at(-1).type, 'quota.reset')
})

test('登录失效与恢复成对；移除当前号有 to 为 null 的一条', async (t) => {
  const h = await twoKeys(t)
  h.usage.a = 'auth'
  await assert.rejects(h.seam.refresh({ provider: 'kimi', accountId: A }), (/** @type {any} */ error) => typeof error.code === 'string')
  await h.seam.refresh({ provider: 'kimi', accountId: A }).catch(() => {})
  assert.equal((await h.seam.readingFor({ route: 'forge-kimi', model: MODEL })).reason, 'NEEDS_LOGIN')
  h.usage.a = 50
  h.clock.now += 5 * MINUTE
  await h.seam.refresh({ provider: 'kimi', accountId: A })
  const [lost, back, ...rest] = await h.events()
  assert.deepEqual([lost.type, lost.isCurrent, lost.source, back.type, back.needsLoginEventId, back.downMs, rest.length], ['account.needs_login', true, 'refresh', 'account.login_restored', lost.id, 5 * MINUTE, 0])
  await h.service.api.accountAction('remove', { provider: 'kimi', accountId: A })
  const gone = (await h.events()).filter((event) => event.type === 'account.switched')
  assert.deepEqual(gone.map((event) => [event.from.accountId, event.to, event.reason]).at(0), [A, null, 'account-removed'])
})

test('池变了才提醒，修订号往上走；退订之后不再提醒；监听者抛错不碍事', async (t) => {
  const h = await twoKeys(t)
  const changes = []
  const offBad = await h.seam.onPoolChange(() => { throw new Error('监听者坏了') })
  const off = await h.seam.onPoolChange((change) => changes.push(change))
  const [before] = await h.seam.poolSnapshot({ pools: [{ provider: 'kimi', pool: 'key' }] })
  await h.seam.setCurrent({ provider: 'kimi', pool: 'key', accountId: B, by: 'panel' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(changes, [{ provider: 'kimi', pool: 'key', revision: before.revision + 1 }])
  off(); offBad()
  await h.seam.setCurrent({ provider: 'kimi', pool: 'key', accountId: A, by: 'panel' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(changes.length, 1)
})

test('会话选项此刻一个也没有：设哪个都是 UNKNOWN_OPTION，已中止是 ABORTED；清与读照样回答', async (t) => {
  const h = await twoKeys(t)
  await assert.rejects(h.seam.setSessionOptions({ sessionId: 's', options: { speed: 'fast' } }), { code: 'UNKNOWN_OPTION' })
  await assert.rejects(h.seam.setSessionOptions({ sessionId: 's', options: { speed: 'fast' }, signal: AbortSignal.abort() }), { code: 'ABORTED' })
  assert.deepEqual([await h.seam.setSessionOptions({ sessionId: 's', options: {} }), await h.seam.clearSessionOptions({ sessionId: 's' }), await h.seam.sessionOptionsOf({ sessionId: 's' })], [{ ok: true, options: {} }, { ok: true }, {}])
})

test('事件日志：两个进程各追加、接着编号；同一个 dedupKey 只记一次；写不成的不交出来、下一次补上；坏文件改名留底；只留最近那些', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-seam-log-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'events.json')
  const draft = (/** @type {string} */ key) => /** @type {any} */ ({ type: 'quota.low', at: START, provider: 'kimi', pool: 'key', route: null, accountId: A, accountLabel: null, dedupKey: key })
  const [one, two] = [createEventLog({ file }), createEventLog({ file })]
  await Promise.all([one.append([draft('x'), draft('y')]), two.append([draft('y'), draft('z')])])
  const { epoch, events } = await two.read()
  assert.deepEqual([events.map((event) => event.seq), events.map((event) => event.dedupKey).sort()], [[1, 2, 3], ['x', 'y', 'z']])
  assert.deepEqual(await one.append([draft('x')]), [])

  // 目录的位置上是个文件：写不成
  await writeFile(join(dir, 'later'), '')
  const missing = createEventLog({ file: join(dir, 'later', 'events.json') })
  await assert.rejects(missing.append([draft('p')]))
  await rm(join(dir, 'later'))
  assert.deepEqual((await missing.append([draft('q')])).map((event) => event.dedupKey), ['p', 'q'])

  await one.append(Array.from({ length: MAX_EVENTS }, (_, n) => draft('n' + n)))
  const full = (await two.read()).events
  assert.deepEqual([full.length, full.at(-1)?.seq], [MAX_EVENTS, MAX_EVENTS + 3])

  await writeFile(file, '{ 坏了')
  const anew = await one.read()
  assert.notEqual(anew.epoch, epoch)
  assert.deepEqual(anew.events, [])
  assert.ok((await readdir(dir)).some((name) => name.startsWith('events.json.corrupt-')))
})

test('没人听、没开记录（0.2.3、0.3 上没有 Forge）：不起定时器，不写 events.json', async (t) => {
  const h = await kimiService(t, { secrets: { [REF_A]: fakeKey('a') }, deps: { ownRoutes: ['forge-kimi'] } })
  await h.service.api.inventory()
  await h.service.api.setCurrent({ provider: 'kimi', pool: 'key', accountId: A }).catch(() => {})
  await h.service.close()
  assert.ok(!(await readdir(h.dir)).includes('events.json'))
})
