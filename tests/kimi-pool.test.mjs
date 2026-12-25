// Kimi key 池：成员、多把 key、当前 key（kimi-key-route-plan 4.1 前半、4.3）。全用假凭据库与假上游，没有一样东西连 Kimi。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { KIMI_REFS, MINUTE, START, fakeKey, isolateRuntimes, kimiId, kimiRecord, kimiService, runtimeAccountsOf } from './kimi-harness.mjs'
import { POOLS, accountIdFor, canonicalProviderId, keyPoolOf, poolOf, poolOfRoute } from '../core/ids.js'
import { MAX_SWITCHES } from '../store/state.js'

/** @param {any} inventory @param {string} id */
const byId = (inventory, id) => inventory.providers.find((/** @type {any} */ provider) => provider.id === id)
/** @param {any} inventory */
const kimiOf = (inventory) => byId(inventory, 'kimi')
/** 切号记录去掉时刻（时刻另外断言）。 @param {any} file */
const switchesOf = (file) => (Array.isArray(file.switches) ? file.switches : []).map((/** @type {any} */ { at: _at, ...entry }) => entry)

test('池：Kimi 有一个收 key 的池 key，路由 forge-kimi 归到 kimi；key 账号由家推出属于它，OpenCode 也有一个（forge-opencode），Grok、DeepSeek 的 key 照旧不属于任何池', () => {
  assert.deepEqual(POOLS.kimi.key, { id: 'key', name: POOLS.kimi.key.name, route: 'forge-kimi', rotation: 'auto', keys: true })
  assert.equal(keyPoolOf('kimi'), 'key')
  for (const provider of ['grok', 'deepseek', 'chatgpt', 'claude', 'toString', undefined]) assert.equal(keyPoolOf(provider), null, String(provider))
  assert.deepEqual(POOLS.opencode.key, { id: 'key', name: POOLS.opencode.key.name, route: 'forge-opencode', rotation: 'auto', keys: true })
  assert.equal(keyPoolOf('opencode'), 'key')
  assert.equal(canonicalProviderId('forge-opencode'), 'opencode')
  assert.deepEqual(poolOfRoute('forge-opencode'), { provider: 'opencode', pool: 'key' })
  assert.equal(poolOf({ provider: 'opencode', source: { kind: 'credential-ref', ref: 'OPENCODE_API_KEY' } }), 'key')
  assert.equal(canonicalProviderId('forge-kimi'), 'kimi')
  assert.deepEqual(poolOfRoute('forge-kimi'), { provider: 'kimi', pool: 'key' })
  assert.equal(poolOf(kimiRecord('KIMI_CODING_API_KEY')), 'key')
  // 引用名不在那六个里的旧记录也一样：池由家推出，不看引用名。
  assert.equal(poolOf(kimiRecord('KIMI_API_KEY')), 'key')
  for (const provider of ['grok', 'deepseek']) assert.equal(poolOf({ provider, source: { kind: 'credential-ref', ref: 'X' } }), null, provider)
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

test('新加的 Kimi key 名字是「Kimi 2」这样（不拿引用名当名字），OpenCode 同样；DeepSeek 新加的照旧用引用名；发现来的 key 照旧用引用名；已有的名字不动', async (t) => {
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
  assert.equal(byId(opencode.inventory, 'opencode').accounts[0].label, 'OpenCode 1')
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
  assert.deepEqual(h.state.accounts.get().currentCleared, ['kimi/key'])
})

/** 别家（grok）的切号记录写满日志，足够把 kimi 的那条挤掉。 @param {any} h */
const crowdOut = (h) => h.state.accounts.update((/** @type {any} */ file) => ({
  ...file,
  switches: [...(file.switches ?? []), ...Array.from({ length: MAX_SWITCHES }, (_, index) => ({ at: START + index, by: 'panel', provider: 'grok', pool: null, from: null, to: 'fake-grok-' + (index % 2) }))].slice(-MAX_SWITCHES),
}))
/** @param {any} h */
const pinnedOf = (h) => h.state.accounts.get().accounts.filter((/** @type {any} */ account) => account.provider === 'kimi').map((/** @type {any} */ account) => account.pinned)

test('加载时：人取消置顶、停用、移除当前 key 之后再加载不置顶任何 key，池的切号记录被别家的记录挤出日志、或当前 key 本来就没有切号记录时也一样', async (t) => {
  const a = kimiRecord('KIMI_CODING_API_KEY')
  const b = kimiRecord('KIMI_CODING_API_KEY_2', { createdAt: 2 })
  const secrets = { KIMI_CODING_API_KEY: fakeKey('a'), KIMI_CODING_API_KEY_2: fakeKey('b') }
  // 加载时置顶过，人取消置顶，之后别家写满日志：池里的那条 only-key 记录没了，再加载也不置顶回去。
  const h = await kimiService(t, { secrets: { KIMI_CODING_API_KEY: secrets.KIMI_CODING_API_KEY }, files: { accounts: { version: 1, accounts: [a], removed: [] } } })
  assert.deepEqual(pinnedOf(h), [true])
  await h.api.accountAction('unpin', { provider: 'kimi', accountId: a.accountId })
  await crowdOut(h)
  assert.ok(!switchesOf(h.state.accounts.get()).some((/** @type {any} */ entry) => entry.provider === 'kimi'))
  await h.reload()
  assert.deepEqual(pinnedOf(h), [false], '挤出日志之后')
  assert.equal((await h.api.currentAccount({ provider: 'kimi', pool: 'key' })).current, null)
  assert.ok(!switchesOf(h.state.accounts.get()).some((/** @type {any} */ entry) => entry.provider === 'kimi'))
  // 当前 key 没有切号记录（有切号记录之前就置顶的），人取消置顶、停用、移除它、或在面板上删掉这把 key（credentialsUnset），
  // 再加载都不置顶（停用、移除、删掉时剩下的那一把也不）。
  for (const action of ['unpin', 'disable', 'remove', 'credentialsUnset']) {
    const accounts = action === 'unpin' ? [{ ...a, pinned: true }] : [{ ...a, pinned: true }, b]
    const other = await kimiService(t, { secrets: { ...secrets }, files: { accounts: { version: 1, accounts, removed: [] } } })
    if (action === 'credentialsUnset') await other.api.credentialsUnset({ provider: 'kimi', accountId: a.accountId })
    else await other.api.accountAction(action, { provider: 'kimi', accountId: a.accountId })
    await other.reload()
    assert.deepEqual(pinnedOf(other), action === 'disable' ? [false, false] : [false], action)
    assert.equal((await other.api.currentAccount({ provider: 'kimi', pool: 'key' })).current, null, action)
    assert.deepEqual(switchesOf(other.state.accounts.get()), [], action)
    assert.deepEqual(other.state.accounts.get().currentCleared, ['kimi/key'], action)
  }
})

test('「人取消过当前 key」的记号：记在池上（kimi/key）；之后人再设当前 key 记号也留着（同 claude）；动的不是当前 key、Grok 的 key、ChatGPT 的号都不记；别的池的记号不挡', async (t) => {
  const a = kimiRecord('KIMI_CODING_API_KEY')
  const b = kimiRecord('KIMI_CODING_API_KEY_2', { createdAt: 2 })
  const grok = { provider: 'grok', accountId: accountIdFor('grok', 'ref:XAI_API_KEY'), identity: 'ref:XAI_API_KEY', label: 'XAI_API_KEY', enabled: true, pinned: true, multiplier: 1, source: { kind: 'credential-ref', ref: 'XAI_API_KEY' }, createdAt: 1 }
  const chatgpt = { provider: 'chatgpt', accountId: 'fakechatgpt1', identity: 'fake-identity', label: 'fake', enabled: true, pinned: true, multiplier: 1, source: { kind: 'runtime-slot', slot: 'fake-slot', pool: 'codex' }, createdAt: 1 }
  const h = await kimiService(t, { files: { accounts: { version: 1, accounts: [{ ...a, pinned: true }, b, grok, chatgpt], removed: [] } } })
  // 不是当前 key 的那一把：取消置顶、停用都不记。
  await h.api.accountAction('unpin', { provider: 'kimi', accountId: b.accountId })
  await h.api.accountAction('disable', { provider: 'kimi', accountId: b.accountId })
  await h.api.accountAction('enable', { provider: 'kimi', accountId: b.accountId })
  // Grok 的 key、ChatGPT 的号是它们那一家（池）的当前号，取消置顶、停用也不记。
  for (const record of [grok, chatgpt]) {
    await h.api.accountAction('unpin', { provider: record.provider, accountId: record.accountId })
    await h.api.accountAction('disable', { provider: record.provider, accountId: record.accountId })
  }
  assert.equal(h.state.accounts.get().currentCleared, undefined)
  assert.equal(h.state.accounts.get().accounts.find((/** @type {any} */ account) => account.provider === 'grok').pinned, false)
  // 取消当前 key：记 kimi/key；再取消一次不重复记。
  await h.api.accountAction('unpin', { provider: 'kimi', accountId: a.accountId })
  assert.deepEqual(h.state.accounts.get().currentCleared, ['kimi/key'])
  // 人之后再设当前 key：照常设，记号留着；之后再取消当前 key、别家写满日志，再加载也不置顶。
  await h.api.setCurrent({ provider: 'kimi', pool: 'key', accountId: b.accountId, by: 'panel' })
  assert.deepEqual(h.state.accounts.get().currentCleared, ['kimi/key'])
  await h.api.accountAction('disable', { provider: 'kimi', accountId: b.accountId })
  assert.deepEqual(h.state.accounts.get().currentCleared, ['kimi/key'])
  await crowdOut(h)
  await h.reload()
  assert.deepEqual(pinnedOf(h), [false, false])
  // 别的池的记号（claude 的）不挡 kimi 的 only-key 置顶。
  const fresh = await kimiService(t, { files: { accounts: { version: 1, accounts: [a], removed: [], currentCleared: ['claude'] } } })
  assert.deepEqual(pinnedOf(fresh), [true])
  assert.deepEqual(switchesOf(fresh.state.accounts.get()), [{ by: 'auto', provider: 'kimi', pool: 'key', from: null, to: a.accountId, reason: 'only-key' }])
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

test('设为当前：停用的 key 不给「设为当前」，面板与 leader 设它都回 ACTION_UNSUPPORTED——当前 key 不动、不记切号，forge-kimi 照旧用当前 key；启用之后才能设', async (t) => {
  const h = await kimiService(t, { secrets: { KIMI_CODING_API_KEY: fakeKey('a'), KIMI_CODING_API_KEY_2: fakeKey('b') } })
  await h.api.inventory()
  const [a, b] = [kimiId('KIMI_CODING_API_KEY'), kimiId('KIMI_CODING_API_KEY_2')]
  await h.api.setCurrent({ provider: 'kimi', pool: 'key', accountId: a })
  await h.api.accountAction('disable', { accountId: b })
  const actionsOf = async (/** @type {string} */ id) => kimiOf(await h.api.inventory()).accounts.find((/** @type {any} */ account) => account.accountId === id).actions
  assert.ok(!(await actionsOf(b)).includes('pin'), JSON.stringify(await actionsOf(b)))
  assert.ok((await actionsOf(b)).includes('enable'))
  const before = switchesOf(h.state.accounts.get()).length
  await assert.rejects(h.api.accountAction('pin', { accountId: b }), (/** @type {any} */ error) => error.code === 'ACTION_UNSUPPORTED' && /已停用/.test(error.message))
  await assert.rejects(h.api.setCurrent({ provider: 'kimi', pool: 'key', accountId: b }), (/** @type {any} */ error) => error.code === 'ACTION_UNSUPPORTED')
  assert.equal(kimiOf(await h.api.inventory()).pools[0].current, a)
  assert.equal(switchesOf(h.state.accounts.get()).length, before)
  const pool = h.service.keyPools.kimi
  const binding = await pool.acquire({ model: 'kimi-for-coding' })
  assert.equal(binding.accountId, a)
  await pool.release(binding.bindingId)
  // 启用之后就能设
  await h.api.accountAction('enable', { accountId: b })
  assert.ok((await actionsOf(b)).includes('pin'))
  await h.api.accountAction('pin', { accountId: b })
  assert.equal(kimiOf(await h.api.inventory()).pools[0].current, b)
})

// ── 服务里的 key 池：keyPools.kimi（CredentialKeyPool 外面包 AutoSwitch），只在进程内 ────────────────

const QUOTA ={ code: 'ACCOUNT_QUOTA', message: 'Kimi：额度用尽', retryAfterMs: 30 * MINUTE }
const TWO_KEYS = { secrets: { KIMI_CODING_API_KEY: fakeKey('a'), KIMI_CODING_API_KEY_2: fakeKey('b') } }

test('服务：Kimi 与 OpenCode 有 key 池；它们不进 ctx.forgeSubscription 的方法表；key 每次从凭据库现取，删了就取不到', async (t) => {
  const h = await kimiService(t, TWO_KEYS)
  assert.deepEqual(Object.keys(h.service.keyPools), ['opencode', 'kimi'])
  assert.ok(!Object.keys(h.api).some((name) => name === 'keyPools' || name === 'resolveKey'))
  await h.api.inventory()
  const pool = h.service.keyPools.kimi
  const [a, b] = [kimiId('KIMI_CODING_API_KEY'), kimiId('KIMI_CODING_API_KEY_2')]
  assert.deepEqual((await pool.accounts()).map((entry) => [entry.accountId, entry.label, entry.enabled, entry.current]), [[a, 'KIMI_CODING_API_KEY', true, false], [b, 'KIMI_CODING_API_KEY_2', true, false]])
  // 两把都是发现来的、没有当前 key：选号照实失败（还没有设为当前的 key），不挑一把来用。
  await assert.rejects(pool.acquire({ model: 'kimi-for-coding' }), (/** @type {any} */ error) => error.code === 'POOL_EXHAUSTED' && error.details?.reason === 'NO_CURRENT_ACCOUNT')
  await h.api.setCurrent({ provider: 'kimi', pool: 'key', accountId: a })
  const binding = await pool.acquire({ model: 'kimi-for-coding' })
  assert.equal(await pool.resolveKey(binding.accountId), fakeKey('a'))
  h.secrets.KIMI_CODING_API_KEY = fakeKey('a2')
  assert.equal(await pool.resolveKey(binding.accountId), fakeKey('a2'))
  await h.api.credentialsUnset({ provider: 'kimi', accountId: a })
  await assert.rejects(pool.resolveKey(a), { code: 'MISSING_CREDENTIAL' })
  await pool.release(binding.bindingId)
  assert.deepEqual(h.leaked, [])
})

test('服务：开着自动切换时，当前 key 出内容前额度用尽 → 当前 key 换到下一把、落盘、通知 DSH；面板的「当前」跟着换', async (t) => {
  const h = await kimiService(t, TWO_KEYS)
  await h.api.inventory()
  const [a, b] = [kimiId('KIMI_CODING_API_KEY'), kimiId('KIMI_CODING_API_KEY_2')]
  await h.api.setAutoSwitch({ provider: 'kimi', enabled: true })
  await h.api.setCurrent({ provider: 'kimi', pool: 'key', accountId: a, by: 'panel' })
  h.notified.length = 0
  const pool = h.service.keyPools.kimi
  const binding = await pool.acquire({ model: 'kimi-for-coding' })
  assert.equal(binding.accountId, a)
  assert.deepEqual(await pool.failBeforeOutput(binding.bindingId, QUOTA), { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: b })
  await pool.commit(binding.bindingId)
  await pool.release(binding.bindingId)
  assert.deepEqual(h.notified, ['kimi'])
  const kimi = kimiOf(await h.api.inventory())
  assert.equal(kimi.pools[0].current, b)
  assert.equal(kimi.accounts.find((/** @type {any} */ account) => account.accountId === a).cooldownUntil, new Date(START + 30 * MINUTE).toISOString())
  await h.state.flush()
  const file = JSON.parse(await readFile(join(h.dir, 'accounts.json'), 'utf8'))
  assert.deepEqual(switchesOf(file).at(-1), { by: 'auto', provider: 'kimi', pool: 'key', from: a, to: b, reason: 'quota-exhausted' })
  assert.equal((await h.api.currentAccount({ provider: 'kimi', pool: 'key' })).current?.accountId, b)
})

test('服务：关着自动切换时额度用尽照样记冷却，当前 key 不动、这一次不换；key 被拒（401）不换 key，照旧冷却并标成要更换 key；之后的请求都从当前 key 起步，不落到别的 key 上', async (t) => {
  const h = await kimiService(t, TWO_KEYS)
  await h.api.inventory()
  const a = kimiId('KIMI_CODING_API_KEY')
  await h.api.setAutoSwitch({ provider: 'kimi', enabled: false })
  await h.api.setCurrent({ provider: 'kimi', pool: 'key', accountId: a })
  const pool = h.service.keyPools.kimi
  const quota = await pool.acquire({ model: 'kimi-for-coding' })
  assert.deepEqual(await pool.failBeforeOutput(quota.bindingId, QUOTA), { action: 'throw', code: 'QUOTA_EXCEEDED' })
  await pool.release(quota.bindingId)
  assert.equal((await h.api.currentAccount({ provider: 'kimi', pool: 'key' })).current?.accountId, a)
  assert.equal(switchesOf(h.state.accounts.get()).filter((/** @type {any} */ entry) => entry.by === 'auto').length, 0)
  assert.deepEqual(h.api.cooldowns().map((/** @type {any} */ entry) => [entry.accountId, entry.reason]), [[a, 'QUOTA_EXCEEDED']])
  // 下一次请求是 POOL_EXHAUSTED，不是 b：关着自动切换只用当前 key。
  const afterQuota = await pool.acquire({ model: 'kimi-for-coding' }).then(() => null, (/** @type {any} */ error) => error)
  assert.equal(afterQuota?.code, 'POOL_EXHAUSTED')
  assert.deepEqual(afterQuota.details?.cooling, [{ accountId: a, reason: 'QUOTA_EXCEEDED' }])
  // 开着也一样：401 不换当前 key，这一次也不换。
  await h.api.setAutoSwitch({ provider: 'kimi', enabled: true })
  h.api.clearCooldown({ provider: 'kimi', accountId: a })
  // 过了一分钟（被拒晚于上一次读数，面板才把它当成「要更换 key」）。
  h.clock.now += MINUTE
  const rejected = await pool.acquire({ model: 'kimi-for-coding' })
  assert.equal(rejected.accountId, a)
  assert.deepEqual(await pool.failBeforeOutput(rejected.bindingId, { code: 'AUTH', message: 'Kimi：key 被拒（HTTP 401）' }), { action: 'throw', code: 'AUTH' })
  await pool.reportAuthLost(a, 'Kimi：key 被拒（HTTP 401）')
  await pool.release(rejected.bindingId)
  const kimi = kimiOf(await h.api.inventory())
  const account = kimi.accounts.find((/** @type {any} */ entry) => entry.accountId === a)
  assert.deepEqual([account.needsLogin, account.quotaErrorCode, account.cooldownUntil], [true, 'QUOTA_AUTH_REQUIRED', new Date(START + 61 * MINUTE).toISOString()])
  assert.ok(account.actions.includes('set-key'))
  assert.equal(kimi.pools[0].current, a)
  // 之后的请求也不落到 b 上：当前 key 因被拒在冷却 → POOL_EXHAUSTED，当前 key 还是 a。
  const afterAuth = await pool.acquire({ model: 'kimi-for-coding' }).then(() => null, (/** @type {any} */ error) => error)
  assert.equal(afterAuth?.code, 'POOL_EXHAUSTED')
  assert.deepEqual(afterAuth.details?.cooling, [{ accountId: a, reason: 'AUTH' }])
  assert.equal((await h.api.currentAccount({ provider: 'kimi', pool: 'key' })).current?.accountId, a)
  assert.equal(switchesOf(h.state.accounts.get()).filter((/** @type {any} */ entry) => entry.by === 'auto').length, 0)
  // 换掉被拒的 key 的值：凭据类的冷却清掉（7b9845d），下一次请求又落在 a 上。
  await h.api.credentialsSet({ accountId: a, value: fakeKey('a2') })
  const replaced = await pool.acquire({ model: 'kimi-for-coding' })
  assert.equal(replaced.accountId, a)
  await pool.release(replaced.bindingId)
})

test('服务：填 key、删 key 之后告诉 DSH 模型变了（含新 key 被拒、撤回的那一支）；OpenCode 同样；DeepSeek 照旧不通知', async (t) => {
  const h = await kimiService(t)
  await h.api.inventory()
  const first = await h.api.credentialsSet({ provider: 'kimi', value: fakeKey('a') })
  assert.deepEqual(h.notified, ['kimi'])
  await assert.rejects(h.api.credentialsSet({ provider: 'kimi', value: fakeKey('BAD') }), { code: 'QUOTA_AUTH_REQUIRED' })
  assert.deepEqual(h.notified, ['kimi', 'kimi'])
  await h.api.credentialsSet({ accountId: first.accountId, value: fakeKey('a2') })
  assert.deepEqual(h.notified, ['kimi', 'kimi', 'kimi'])
  await h.api.credentialsUnset({ provider: 'kimi', accountId: first.accountId })
  assert.deepEqual(h.notified, ['kimi', 'kimi', 'kimi', 'kimi'])
  const deepseek = await h.api.credentialsSet({ provider: 'deepseek', value: 'sk-deepseek-FAKE-0000' })
  await h.api.credentialsSet({ provider: 'opencode', value: 'sk-opencode-FAKE-0000' })
  await h.api.credentialsUnset({ provider: 'deepseek', accountId: deepseek.accountId })
  assert.deepEqual(h.notified, ['kimi', 'kimi', 'kimi', 'kimi', 'opencode'])
})

test('服务：自动切换缺省是关（主人 2026-12-05）——没设过开关时，当前 key 额度用尽只记冷却，当前 key 不动，这一次不换', async (t) => {
  const h = await kimiService(t, TWO_KEYS)
  await h.api.inventory()
  const a = kimiId('KIMI_CODING_API_KEY')
  assert.equal(kimiOf(await h.api.inventory()).autoSwitch, false)
  await h.api.setCurrent({ provider: 'kimi', pool: 'key', accountId: a })
  h.notified.length = 0
  const pool = h.service.keyPools.kimi
  const binding = await pool.acquire({ model: 'kimi-for-coding' })
  assert.deepEqual(await pool.failBeforeOutput(binding.bindingId, QUOTA), { action: 'throw', code: 'QUOTA_EXCEEDED' })
  await pool.release(binding.bindingId)
  assert.equal((await h.api.currentAccount({ provider: 'kimi', pool: 'key' })).current?.accountId, a)
  assert.deepEqual(switchesOf(h.state.accounts.get()).map((/** @type {any} */ entry) => entry.by), ['leader'])
  assert.deepEqual(h.api.cooldowns().map((/** @type {any} */ entry) => [entry.accountId, entry.reason]), [[a, 'QUOTA_EXCEEDED']])
  assert.deepEqual(h.notified, [])
})

// ── 面板的「最近切号」：GET /switches（只经 HTTP 路由，进程内服务里没有这个方法） ────────────────

test('GET /switches：切号记录旧的在前，时刻是 ISO；名字取账号现在的 label，账号移除了是 null（不拿引用名补）；原因原样带出；不进 ctx.forgeSubscription', async (t) => {
  const { routeTable, toFetchHandler, BASE } = await import('../host/routes.js')
  const { API_METHODS } = await import('../host/service.js')
  const h = await kimiService(t)
  await h.api.inventory()
  const first = await h.api.credentialsSet({ provider: 'kimi', value: fakeKey('a') })
  h.clock.now += MINUTE
  const second = await h.api.credentialsSet({ provider: 'kimi', value: fakeKey('b') })
  await h.api.setAutoSwitch({ provider: 'kimi', enabled: true })
  // 出内容前额度用尽：当前 key 从第一把换到第二把，记 { by: auto, reason: quota-exhausted }。
  h.clock.now += MINUTE
  const pool = h.service.keyPools.kimi
  const binding = await pool.acquire({ model: 'kimi-for-coding' })
  assert.deepEqual(await pool.failBeforeOutput(binding.bindingId, QUOTA), { action: 'switch', code: 'QUOTA_EXCEEDED', accountId: second.accountId })
  await pool.release(binding.bindingId)
  // 面板改名、再设回第一把、然后把第一把删掉。
  h.clock.now += MINUTE
  await h.api.accountAction('rename', { provider: 'kimi', accountId: second.accountId, label: '备用' })
  await h.api.accountAction('pin', { provider: 'kimi', accountId: first.accountId })
  await h.api.credentialsUnset({ provider: 'kimi', accountId: first.accountId })

  const table = routeTable(h.api, h.service.panel)
  const route = table.find((entry) => entry.method === 'GET' && entry.path === '/switches')
  assert.ok(route)
  const response = await toFetchHandler(/** @type {any} */ (route), { warn: () => {} })(new Request('http://127.0.0.1' + BASE + '/switches'))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body, {
    switches: [
      { at: new Date(START).toISOString(), by: 'login', provider: 'kimi', pool: 'key', from: null, to: { accountId: first.accountId, label: null } },
      { at: new Date(START + 2 * MINUTE).toISOString(), by: 'auto', provider: 'kimi', pool: 'key', from: { accountId: first.accountId, label: null }, to: { accountId: second.accountId, label: '备用' }, reason: 'quota-exhausted' },
      { at: new Date(START + 3 * MINUTE).toISOString(), by: 'panel', provider: 'kimi', pool: 'key', from: { accountId: second.accountId, label: '备用' }, to: { accountId: first.accountId, label: null } },
    ],
  })
  // 回答里没有 key，也没有引用名（账号记录的名字不是引用名时）。
  assert.ok(!JSON.stringify(body).includes('sk-kimi-FAKE'))
  assert.ok(!JSON.stringify(body).includes('KIMI_CODING_API_KEY'))
  // 只有路由：进程内服务的方法表里没有它。
  assert.ok(!API_METHODS.includes('switches'))
  assert.ok(!Object.keys(h.api).includes('switches'))
  assert.deepEqual(h.leaked, [])
})

test('GET /switches：盘上形状不对的条目（不是对象、没有 to）不交出去；时刻、来源读不出来的照样交出、写成 null；reason 只在 by 是 auto 时交出（契约 §4）', async (t) => {
  const record = kimiRecord('KIMI_CODING_API_KEY')
  const switches = [
    null,
    'x',
    { at: START, by: 'panel', provider: 'kimi', pool: 'key', from: null },
    { at: 'yesterday', by: 7, provider: 'kimi', pool: null, from: '', to: record.accountId },
    // 盘上不是 auto 却带着 reason（本模块不这样写；手改过、或别的版本写的）：reason 不交出去
    { at: START, by: 'panel', provider: 'kimi', pool: 'key', from: null, to: record.accountId, reason: 'quota-exhausted' },
    { at: START, by: 7, provider: 'kimi', pool: 'key', from: null, to: record.accountId, reason: 'only-key' },
    { at: START, by: 'auto', provider: 'kimi', pool: 'key', from: null, to: record.accountId, reason: 'only-key' },
  ]
  const h = await kimiService(t, { secrets: { KIMI_CODING_API_KEY: fakeKey('a') }, files: { accounts: { version: 1, accounts: [{ ...record, pinned: true }], removed: [], switches } } })
  const to = { accountId: record.accountId, label: 'KIMI_CODING_API_KEY' }
  const at = new Date(START).toISOString()
  assert.deepEqual(h.service.panel.switches(), {
    switches: [
      { at: null, by: null, provider: 'kimi', pool: null, from: null, to },
      { at, by: 'panel', provider: 'kimi', pool: 'key', from: null, to },
      { at, by: null, provider: 'kimi', pool: 'key', from: null, to },
      { at, by: 'auto', provider: 'kimi', pool: 'key', from: null, to, reason: 'only-key' },
    ],
  })
})

test('插件：面板的两条路由登记在 /api/subscription 下——GET /switches 等服务就绪后回答；POST /providers/auto-switch 打开、关上 Kimi 的「主动换号」，没设过是关', async (t) => {
  const { apply } = await import('../plugin.js')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(join(tmpdir(), 'fsub-panel-routes-'))
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new TypeError('测试里不许联网') }
  // 不起这台机器上主人的官方 CLI（agy、Claude Code）：GET /inventory 会盘点各家官方 runtime 并在后台读额度
  const isolated = isolateRuntimes(dir)
  /** @type {Array<() => unknown>} */
  const disposers = []
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose?.()
    globalThis.fetch = realFetch
    isolated.restore()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  /** @type {Map<string, (request: Request) => Promise<Response>>} */
  const routes = new Map()
  /** @type {Record<string, any>} */
  const services = {
    connection: { fetch: { register: (/** @type {any} */ spec) => { for (const method of spec.methods) routes.set(method + ' ' + spec.path, spec.fetch); return () => {} } } },
  }
  const ctx = {
    logger: () => ({ warn: () => {}, info: () => {} }),
    get: (/** @type {string} */ name) => services[name],
    provide: (/** @type {string} */ name, /** @type {any} */ value) => { services[name] = value },
    effect: (/** @type {() => unknown} */ fn) => { disposers.push(/** @type {any} */ (fn())) },
    emit: () => {},
    on: () => () => {},
    inject: (/** @type {string[]} */ deps, /** @type {(scoped: any) => void} */ callback) => { if (deps.every((name) => services[name] !== undefined)) callback({ ...ctx, ...services }) },
  }
  apply(ctx, { stateDir: dir, commands: isolated.commands })
  const call = async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body) => {
    const handler = routes.get(method + ' /api/subscription' + path)
    assert.ok(handler, method + ' ' + path + ' 没有登记')
    const response = await handler(new Request('http://127.0.0.1/api/subscription' + path, body === undefined ? { method } : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
    return { status: response.status, body: await response.json() }
  }
  assert.deepEqual(await call('GET', '/switches'), { status: 200, body: { switches: [] } })
  const kimiAutoSwitch = (/** @type {any} */ inventory) => kimiOf(inventory).autoSwitch
  const listed = (await call('GET', '/inventory')).body
  assert.equal(kimiAutoSwitch(listed), false)
  // 官方 runtime 一个账号也没盘点到：没有起任何官方 CLI，也没有后台读数在测试结束之后再写回临时目录
  assert.deepEqual(runtimeAccountsOf(listed), [])
  const on = await call('POST', '/providers/auto-switch', { provider: 'kimi', enabled: true })
  assert.deepEqual([on.status, on.body.ok, on.body.provider, on.body.autoSwitch, kimiAutoSwitch(on.body.inventory)], [200, true, 'kimi', true, true])
  const off = await call('POST', '/providers/auto-switch', { provider: 'kimi', enabled: false })
  assert.deepEqual([off.body.autoSwitch, kimiAutoSwitch(off.body.inventory)], [false, false])
  const bad = await call('POST', '/providers/auto-switch', { provider: 'kimi', enabled: 'yes' })
  assert.deepEqual([bad.status, bad.body.ok, bad.body.error.code], [400, false, 'BAD_REQUEST'])
  // 进程内的 switches() 是接缝那一个（数组），不是面板路由的 { switches }
  assert.deepEqual(await services.forgeSubscription.switches({}), [])
})
