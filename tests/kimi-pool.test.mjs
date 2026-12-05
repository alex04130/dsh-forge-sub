// Kimi key 池：成员、多把 key、当前 key（kimi-key-route-plan 4.1 前半、4.3）。全用假凭据库与假上游，没有一样东西连 Kimi。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { KIMI_REFS, MINUTE, START, fakeKey, kimiId, kimiRecord, kimiService } from './kimi-harness.mjs'
import { POOLS, canonicalProviderId, keyPoolOf, poolOf, poolOfRoute } from '../core/ids.js'

/** @param {any} inventory @param {string} id */
const byId = (inventory, id) => inventory.providers.find((/** @type {any} */ provider) => provider.id === id)
/** @param {any} inventory */
const kimiOf = (inventory) => byId(inventory, 'kimi')
/** 切号记录去掉时刻（时刻另外断言）。 @param {any} file */
const switchesOf = (file) => (Array.isArray(file.switches) ? file.switches : []).map((/** @type {any} */ { at: _at, ...entry }) => entry)

test('池：Kimi 有一个收 key 的池 key，路由 forge-kimi 归到 kimi；key 账号由家推出属于它，Grok、DeepSeek、OpenCode 的 key 照旧不属于任何池', () => {
  assert.deepEqual(POOLS.kimi.key, { id: 'key', name: POOLS.kimi.key.name, route: 'forge-kimi', rotation: 'auto', keys: true })
  assert.equal(keyPoolOf('kimi'), 'key')
  for (const provider of ['grok', 'deepseek', 'opencode', 'chatgpt', 'claude', 'toString', undefined]) assert.equal(keyPoolOf(provider), null, String(provider))
  assert.equal(canonicalProviderId('forge-kimi'), 'kimi')
  assert.deepEqual(poolOfRoute('forge-kimi'), { provider: 'kimi', pool: 'key' })
  assert.equal(poolOf(kimiRecord('KIMI_CODING_API_KEY')), 'key')
  // 引用名不在那六个里的旧记录也一样：池由家推出，不看引用名。
  assert.equal(poolOf(kimiRecord('KIMI_API_KEY')), 'key')
  for (const provider of ['grok', 'deepseek', 'opencode']) assert.equal(poolOf({ provider, source: { kind: 'credential-ref', ref: 'X' } }), null, provider)
  // Kimi 的登录账号（以前的，加载时拿掉）不进 key 池。
  assert.equal(poolOf({ provider: 'kimi', source: { kind: 'runtime-slot', slot: 'default' } }), null)
})

test('多把 key：六个引用名，发现时各算一个账号；空位按引用名的先后取第一个空着的；放满了就不能再加', async (t) => {
  const h = await kimiService(t, { secrets: { KIMI_CODING_API_KEY: fakeKey('a'), KIMI_CODING_API_KEY_3: fakeKey('c') } })
  assert.deepEqual(KIMI_REFS, ['KIMI_CODING_API_KEY', 'KIMI_CODING_API_KEY_2', 'KIMI_CODING_API_KEY_3', 'KIMI_CODING_API_KEY_4', 'KIMI_CODING_API_KEY_5', 'KIMI_CODING_API_KEY_6'])
  const first = kimiOf(await h.api.inventory())
  // 第一个引用名的账号 id 不变（读数、冷却、allowlist 都按它记）。
  assert.deepEqual(first.accounts.map((/** @type {any} */ account) => [account.accountId, account.label, account.pool]), [[kimiId('KIMI_CODING_API_KEY'), 'KIMI_CODING_API_KEY', 'key'], [kimiId('KIMI_CODING_API_KEY_3'), 'KIMI_CODING_API_KEY_3', 'key']])
  assert.equal(first.login.canAdd, true)
  assert.deepEqual(first.pools, [{ id: 'key', name: POOLS.kimi.key.name, route: 'forge-kimi', rotation: 'auto', current: null }])
  const added = await h.api.credentialsSet({ provider: 'kimi', value: fakeKey('b') })
  assert.equal(added.accountId, kimiId('KIMI_CODING_API_KEY_2'))
  assert.equal(h.secrets.KIMI_CODING_API_KEY_2, fakeKey('b'))
  for (const tag of ['d', 'e', 'f']) await h.api.credentialsSet({ provider: 'kimi', value: fakeKey(tag) })
  assert.deepEqual(Object.keys(h.secrets).sort(), [...KIMI_REFS].sort())
  const full = kimiOf(await h.api.inventory())
  assert.equal(full.accounts.length, 6)
  assert.equal(full.login.canAdd, false)
  await assert.rejects(h.api.credentialsSet({ provider: 'kimi', value: fakeKey('g') }), { code: 'BAD_REQUEST', message: '这家能放的 key 已经放满了' })
  // 返回、盘点里都没有 key。
  assert.ok(!JSON.stringify(full).includes('sk-kimi-FAKE'))
  assert.deepEqual(h.leaked, [])
})

test('新加的 Kimi key 名字是「Kimi 2」这样（不拿引用名当名字）；DeepSeek、OpenCode 新加的照旧用引用名；发现来的 key 照旧用引用名；已有的名字不动', async (t) => {
  const h = await kimiService(t, { secrets: { KIMI_CODING_API_KEY: fakeKey('a') } })
  await h.api.inventory()
  const second = await h.api.credentialsSet({ provider: 'kimi', value: fakeKey('b') })
  const third = await h.api.credentialsSet({ provider: 'kimi', value: fakeKey('c') })
  const kimi = kimiOf(third.inventory)
  assert.deepEqual(kimi.accounts.map((/** @type {any} */ account) => [account.accountId, account.label]), [
    [kimiId('KIMI_CODING_API_KEY'), 'KIMI_CODING_API_KEY'],
    [second.accountId, 'Kimi 2'],
    [third.accountId, 'Kimi 3'],
  ])
  // 换 key 不改名字。
  await h.api.accountAction('rename', { provider: 'kimi', accountId: second.accountId, label: '工作' })
  const replaced = await h.api.credentialsSet({ accountId: second.accountId, value: fakeKey('b2') })
  assert.equal(kimiOf(replaced.inventory).accounts.find((/** @type {any} */ account) => account.accountId === second.accountId).label, '工作')
  // 别家照旧。
  const deepseek = await h.api.credentialsSet({ provider: 'deepseek', value: 'sk-deepseek-FAKE-0000' })
  const opencode = await h.api.credentialsSet({ provider: 'opencode', value: 'sk-opencode-FAKE-0000' })
  assert.equal(byId(deepseek.inventory, 'deepseek').accounts[0].label, 'DEEPSEEK_API_KEY')
  assert.equal(byId(opencode.inventory, 'opencode').accounts[0].label, 'OPENCODE_API_KEY')
  // 凭据库里另有人放进去的 key：发现时照旧以引用名为名。
  h.secrets.KIMI_CODING_API_KEY_5 = fakeKey('e')
  const found = kimiOf(await h.api.inventory()).accounts.find((/** @type {any} */ account) => account.accountId === kimiId('KIMI_CODING_API_KEY_5'))
  assert.equal(found.label, 'KIMI_CODING_API_KEY_5')
})

test('当前 key：第一把 key 进空池就是当前（记 by login）；第二把不动当前；被拒的新 key 撤掉，不留置顶也不留切号记录', async (t) => {
  const h = await kimiService(t)
  const before = kimiOf(await h.api.inventory())
  assert.deepEqual([before.accounts.length, before.login.canAdd], [0, true])
  // 被拒的新 key：撤掉，不留账号、不置顶。
  await assert.rejects(h.api.credentialsSet({ provider: 'kimi', value: fakeKey('BAD') }), { code: 'QUOTA_AUTH_REQUIRED' })
  assert.deepEqual([Object.keys(h.secrets), h.state.accounts.get().accounts.length, switchesOf(h.state.accounts.get())], [[], 0, []])
  const first = await h.api.credentialsSet({ provider: 'kimi', value: fakeKey('a') })
  const second = await h.api.credentialsSet({ provider: 'kimi', value: fakeKey('b') })
  const kimi = kimiOf(second.inventory)
  assert.equal(kimi.pools[0].current, first.accountId)
  assert.deepEqual(kimi.accounts.map((/** @type {any} */ account) => [account.label, account.pinned]), [['Kimi 1', true], ['Kimi 2', false]])
  assert.deepEqual(switchesOf(h.state.accounts.get()), [{ by: 'login', provider: 'kimi', pool: 'key', from: null, to: first.accountId }])
  assert.equal(h.state.accounts.get().switches?.[0].at, START)
  // 设为当前要带池；带了就照常（就是改置顶），记一条切号记录。
  await assert.rejects(h.api.setCurrent({ provider: 'kimi', accountId: second.accountId }), { code: 'BAD_REQUEST' })
  await assert.rejects(h.api.currentAccount({ provider: 'kimi' }), { code: 'BAD_REQUEST' })
  await assert.rejects(h.api.setCurrent({ provider: 'kimi', pool: 'codex', accountId: second.accountId }), { code: 'BAD_REQUEST' })
  const set = await h.api.setCurrent({ provider: 'kimi', pool: 'key', accountId: second.accountId, by: 'panel' })
  assert.deepEqual([set.from, set.current?.accountId], [first.accountId, second.accountId])
  assert.equal((await h.api.currentAccount({ provider: 'kimi', pool: 'key' })).current?.accountId, second.accountId)
  assert.deepEqual(switchesOf(h.state.accounts.get()).at(-1), { by: 'panel', provider: 'kimi', pool: 'key', from: first.accountId, to: second.accountId })
})

test('加载时：唯一的一把 key、没有当前、池里没有切号记录 → 置顶并记 { by: auto, reason: only-key }；再加载不再写；取消置顶之后再加载不置顶回去', async (t) => {
  const record = kimiRecord('KIMI_CODING_API_KEY')
  const h = await kimiService(t, { secrets: { KIMI_CODING_API_KEY: fakeKey('a') }, files: { accounts: { version: 1, accounts: [record], removed: [] } } })
  // 服务一建好（不等发现）就做了。
  assert.equal(h.state.accounts.get().accounts[0].pinned, true)
  assert.deepEqual(switchesOf(h.state.accounts.get()), [{ by: 'auto', provider: 'kimi', pool: 'key', from: null, to: record.accountId, reason: 'only-key' }])
  assert.equal(h.state.accounts.get().switches?.[0].at, START)
  assert.equal((await h.api.currentAccount({ provider: 'kimi', pool: 'key' })).current?.accountId, record.accountId)
  await h.state.flush()
  const written = await readFile(join(h.dir, 'accounts.json'), 'utf8')
  // 再加载一次：已经有当前，什么也不写。
  h.clock.now += MINUTE
  await h.reload()
  await h.state.flush()
  assert.equal(await readFile(join(h.dir, 'accounts.json'), 'utf8'), written)
  // 人取消置顶（不记切号记录），再加载：池里已经有过切号记录，不置顶回去。
  await h.api.accountAction('unpin', { provider: 'kimi', accountId: record.accountId })
  await h.reload()
  assert.equal(h.state.accounts.get().accounts[0].pinned, false)
  assert.equal((await h.api.currentAccount({ provider: 'kimi', pool: 'key' })).current, null)
  assert.equal(switchesOf(h.state.accounts.get()).length, 1)
})

test('加载时不置顶的几种：两把启用的 key；已经有当前；池里有过切号记录（含有池之前记下的 pool 为 null 的）；没有 key；只有停用的 key', async (t) => {
  const a = kimiRecord('KIMI_CODING_API_KEY')
  const b = kimiRecord('KIMI_CODING_API_KEY_2', { createdAt: 2 })
  const cases = [
    { name: '两把', accounts: [a, b], switches: [] },
    { name: '已有当前', accounts: [{ ...a, pinned: true }, b], switches: [] },
    { name: '有过切号记录', accounts: [a], switches: [{ at: 1, by: 'panel', provider: 'kimi', pool: 'key', from: null, to: a.accountId }] },
    { name: '有池之前的切号记录', accounts: [a], switches: [{ at: 1, by: 'leader', provider: 'kimi', pool: null, from: 'aaaaaaaaaaaa', to: a.accountId }] },
    { name: '没有 key', accounts: [], switches: [] },
    { name: '只有停用的', accounts: [{ ...a, enabled: false }], switches: [] },
  ]
  for (const row of cases) {
    const file = { version: 1, accounts: row.accounts, removed: [], switches: row.switches }
    const h = await kimiService(t, { files: { accounts: file } })
    assert.deepEqual(h.state.accounts.get(), file, row.name)
  }
  // 一把启用、一把停用：启用的那把是唯一的一把。
  const h = await kimiService(t, { files: { accounts: { version: 1, accounts: [a, { ...b, enabled: false }], removed: [] } } })
  assert.deepEqual(h.state.accounts.get().accounts.map((account) => account.pinned), [true, false])
  // 别家的切号记录不算。
  const other = await kimiService(t, { files: { accounts: { version: 1, accounts: [a], removed: [], switches: [{ at: 1, by: 'panel', provider: 'grok', pool: null, from: null, to: 'cccccccccccc' }] } } })
  assert.equal(other.state.accounts.get().accounts[0].pinned, true)
})

test('删掉当前 key：池里没有当前 key，不记切号记录；之后的选号落到排序第一的那把', async (t) => {
  const h = await kimiService(t, { secrets: { KIMI_CODING_API_KEY: fakeKey('a'), KIMI_CODING_API_KEY_2: fakeKey('b'), KIMI_CODING_API_KEY_3: fakeKey('c') } })
  await h.api.inventory()
  const [a, b, c] = ['KIMI_CODING_API_KEY', 'KIMI_CODING_API_KEY_2', 'KIMI_CODING_API_KEY_3'].map(kimiId)
  await h.api.setCurrent({ provider: 'kimi', pool: 'key', accountId: b })
  const switches = switchesOf(h.state.accounts.get()).length
  const removed = await h.api.credentialsUnset({ provider: 'kimi', accountId: b })
  assert.equal(h.secrets.KIMI_CODING_API_KEY_2, undefined)
  assert.equal(kimiOf(removed.inventory).pools[0].current, null)
  assert.equal(switchesOf(h.state.accounts.get()).length, switches)
  // 没有读数的几把分数一样：按登记的先后。
  const binding = await h.api.acquire({ provider: 'kimi', pool: 'key', model: 'kimi-for-coding' })
  assert.deepEqual([binding.accountId, binding.candidates], [a, [a, c]])
  await h.api.release(binding.bindingId)
})

test('换 key：这个号凭据类的冷却（key 被拒、取不到）清掉，额度的冷却照旧；DeepSeek 换 key 照旧不清', async (t) => {
  const h = await kimiService(t, { secrets: { KIMI_CODING_API_KEY: fakeKey('a'), DEEPSEEK_API_KEY: 'sk-deepseek-FAKE-0000' } })
  const inventory = await h.api.inventory()
  const kimi = kimiId('KIMI_CODING_API_KEY')
  const deepseek = byId(inventory, 'deepseek').accounts[0].accountId
  h.api.reportFailure({ provider: 'kimi', accountId: kimi, model: 'kimi-for-coding' }, { code: 'AUTH' })
  h.api.reportFailure({ provider: 'kimi', accountId: kimi, model: 'kimi-for-coding' }, { code: 'ACCOUNT_QUOTA', retryAfterMs: 30 * MINUTE })
  h.api.reportFailure({ provider: 'deepseek', accountId: deepseek, model: 'deepseek-chat' }, { code: 'AUTH' })
  // 额度与登录失效在同一个 scope（整个号）里只留最新的一条：分开记在两个时刻也一样，这里只看清掉的是哪一种。
  const reasons = () => h.api.cooldowns().filter((/** @type {any} */ entry) => entry.untilMs > h.clock.now).map((/** @type {any} */ entry) => [entry.provider, entry.reason])
  assert.deepEqual(reasons(), [['kimi', 'QUOTA_EXCEEDED'], ['deepseek', 'AUTH']])
  h.api.reportFailure({ provider: 'kimi', accountId: kimi, model: 'kimi-for-coding' }, { code: 'AUTH' })
  assert.deepEqual(reasons(), [['deepseek', 'AUTH'], ['kimi', 'AUTH']])
  await h.api.credentialsSet({ accountId: kimi, value: fakeKey('a2') })
  await h.api.credentialsSet({ accountId: deepseek, value: 'sk-deepseek-FAKE-0001' })
  assert.deepEqual(reasons(), [['deepseek', 'AUTH']])
  // 额度的冷却：换 key 不清。
  h.api.reportFailure({ provider: 'kimi', accountId: kimi, model: 'kimi-for-coding' }, { code: 'ACCOUNT_QUOTA', retryAfterMs: 30 * MINUTE })
  await h.api.credentialsSet({ accountId: kimi, value: fakeKey('a3') })
  assert.deepEqual(reasons(), [['deepseek', 'AUTH'], ['kimi', 'QUOTA_EXCEEDED']])
})
