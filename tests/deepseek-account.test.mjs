// DSH 自己登录的 DeepSeek 账号（只读的那一行）：金额换算、调用方身份、服务层的那一行、插件入口听的两个事件。
// DSH 的 deepseekAccount 服务用假的代替（方法名与返回形状照 DSH 源码 packages/account/deepseek-account/src/）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createService } from '../host/service.js'
import { normalizeConfig } from '../host/config.js'
import { KEY_PROVIDERS } from '../providers/key/index.js'
import { openState } from '../store/state.js'
import { LOGIN_KINDS, accountIdFor } from '../core/ids.js'
import {
  DSH_ACCOUNT_CREDENTIAL_KEY, DSH_ACCOUNT_ID, DSH_ACCOUNT_LABEL, accountClientMetadata, addDecimals, decimalToNumber, dshVersionFrom, parseDecimal, walletBalances,
} from '../providers/deepseek-account/index.js'

const START = Date.parse('2026-11-26T10:00:00Z')
const MIN = 60_000
const settle = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms))
const byId = (inventory, id) => inventory.providers.find((provider) => provider.id === id)
const dshRow = (inventory) => byId(inventory, 'deepseek').accounts.find((account) => account.accountId === DSH_ACCOUNT_ID)

/** 本机实测（2026-11-26）读到的形状：USD 充值 3.41…，CNY 充值是负的，USD 赠金 0。 */
const MEASURED = { status: 'ready', value: [{ currency: 'USD', balance: '3.4119164200000000' }, { currency: 'CNY', balance: '-0.0442252400000000' }], bonusWallets: [{ currency: 'USD', balance: '0' }] }

/** 假的 deepseekAccount：只实现读方法；登录、退出、带 token 的方法一调就记下来（测试断言它们从没被调过）。 */
function fakeAccount(initial = {}) {
  const calls = []
  const forbidden = []
  const account = {
    status: 'credential-stored',
    stateError: null,
    stateHang: false,
    profile: { status: 'ready', value: { id: 'u-14', name: '某人', contact: '***@example.com', avatarUrl: null } },
    balance: MEASURED,
    ...initial,
  }
  const answer = async (value) => {
    const result = typeof value === 'function' ? await value() : value
    if (result instanceof Error) throw result
    return result
  }
  const service = {
    getState: async () => {
      calls.push('getState')
      if (account.stateHang) return new Promise(() => {})
      if (account.stateError !== null) throw account.stateError
      return { status: account.status, links: { usageUrl: 'https://platform.example/usage', topUpUrl: 'https://platform.example/top_up' }, attempt: null }
    },
    getProfile: async (client) => { calls.push(['getProfile', client]); return answer(account.profile) },
    getBalance: async (client) => { calls.push(['getBalance', client]); return answer(account.balance) },
  }
  for (const name of ['startSignIn', 'cancelSignIn', 'signOut', 'getPlatformSession', 'resolveRequestCredential', 'getNotifications', 'hasRunningAccountTasks']) {
    service[name] = () => { forbidden.push(name); throw new Error('不许调用 ' + name) }
  }
  const count = (name) => calls.filter((call) => (Array.isArray(call) ? call[0] : call) === name).length
  return { account, service, calls, forbidden, count }
}

/** 一个只有 key 型供应商的服务：时钟、凭据、DeepSeek 的 API key 余额接口、DSH 的账号服务都由测试给。 */
async function harness(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-dsa-'))
  let opened = null
  t.after(async () => {
    await settle(20)
    await opened?.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const clock = { now: START }
  const secrets = { ...(options.secrets ?? {}) }
  const fake = fakeAccount(options.account)
  const holder = { service: options.noService ? undefined : fake.service }
  const state = await openState({ stateDir: dir, now: () => clock.now })
  opened = state
  const created = createService({
    state,
    now: () => clock.now,
    keyProviders: KEY_PROVIDERS,
    runtimeProviders: {},
    credentials: () => ({
      resolve: async (ref) => (secrets[ref] === undefined ? undefined : { value: secrets[ref], source: 'test' }),
      set: async (ref, value) => { secrets[ref] = value },
      unset: async (ref) => { delete secrets[ref] },
    }),
    accountsDir: join(dir, 'accounts'),
    llm: () => undefined,
    fetch: async (url) => {
      if (String(url) === 'https://api.deepseek.com/user/balance') return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '12.50', granted_balance: '2.50', topped_up_balance: '10.00' }] })
      throw new TypeError('fetch failed')
    },
    config: normalizeConfig({}).value,
    version: '0.0.0-test',
    deepseekAccount: () => holder.service,
    ...(options.dshCallTimeoutMs === undefined ? {} : { dshCallTimeoutMs: options.dshCallTimeoutMs }),
  })
  return { dir, clock, state, fake, holder, api: created.api, changed: created.deepseekAccountChanged }
}

// ── 金额换算与调用方身份 ─────────────────────────────────────────────────

test('金额：十进制字符串精确相加，只在最后转成数字；DSH 接受的写法都认，病态的不认', () => {
  assert.equal(decimalToNumber(parseDecimal('3.4119164200000000')), 3.41191642)
  assert.equal(decimalToNumber(parseDecimal('-0.0442252400000000')), -0.04422524)
  // 浮点逐个相加会得到 0.30000000000000004；这里不会。
  assert.equal(decimalToNumber(addDecimals(parseDecimal('0.1'), parseDecimal('0.2'))), 0.3)
  assert.equal(decimalToNumber(addDecimals(parseDecimal('1.10'), parseDecimal('-1.1'))), 0)
  for (const [text, value] of [['5.', 5], ['.5', 0.5], ['1e+3', 1000], ['1E3', 1000], ['2.5e-2', 0.025], ['0E-16', 0], ['-0.000', 0], ['00012.3400', 12.34]]) {
    assert.equal(decimalToNumber(parseDecimal(text)), value, text)
  }
  for (const bad of ['', 'abc', '1,000', '+1', '1e', '..1', ' 1', '1e999999', '9'.repeat(100), 12, null]) assert.equal(parseDecimal(bad), null, String(bad))
})

test('余额：每个币种总额 = 充值 + 赠金，两部分都留着；负数照实；同币种多个钱包先相加；读不懂就整份读不懂', () => {
  // 本机实测的那一份：USD 有赠金 0，CNY 只有充值（另一边不写）。
  assert.deepEqual(walletBalances(MEASURED), {
    CNY: { total: -0.04422524, toppedUp: -0.04422524 },
    USD: { total: 3.41191642, toppedUp: 3.41191642, granted: 0 },
  })
  assert.deepEqual(walletBalances({ status: 'ready', value: [{ currency: 'CNY', balance: '10.1' }, { currency: 'CNY', balance: '0.2' }], bonusWallets: [{ currency: 'CNY', balance: '2.5' }, { currency: 'USD', balance: '1' }] }), {
    CNY: { total: 12.8, toppedUp: 10.3, granted: 2.5 },
    USD: { total: 1, granted: 1 },
  })
  // 充值与赠金按十进制相加：0.1 + 0.2 是 0.3，不是 0.30000000000000004。
  assert.deepEqual(walletBalances({ status: 'ready', value: [{ currency: 'CNY', balance: '0.1' }], bonusWallets: [{ currency: 'CNY', balance: '0.2' }] }), {
    CNY: { total: 0.3, toppedUp: 0.1, granted: 0.2 },
  })
  // 两边都空：没有余额（不编 0）。
  assert.equal(walletBalances({ status: 'ready', value: [], bonusWallets: [] }), null)
  assert.throws(() => walletBalances({ status: 'ready', value: [{ currency: 'CNY', balance: 'NaN' }], bonusWallets: [] }), { code: 'QUOTA_UPSTREAM_ERROR', message: 'DSH 给出的余额金额读不懂' })
  assert.throws(() => walletBalances({ status: 'failed' }), { code: 'QUOTA_UPSTREAM_ERROR' })
})

test('调用方身份：版本号用运行中的 DSH 的，找不到时如实写本插件自己的；时区是东经为正的秒数', async (t) => {
  const client = accountClientMetadata({ dshVersion: '0.2.3-alpha.2', pluginVersion: '0.1.0', now: START })
  assert.deepEqual(Object.keys(client).sort(), ['locale', 'timezoneOffsetSeconds', 'version'])
  assert.equal(client.version, '0.2.3-alpha.2')
  assert.equal(client.locale, 'zh-CN')
  assert.equal(client.timezoneOffsetSeconds, (-new Date(START).getTimezoneOffset() * 60) || 0)
  assert.equal(accountClientMetadata({ dshVersion: null, pluginVersion: '0.1.0' }).version, 'forge-subscription/0.1.0')
  // 进请求头的值不许带空白或控制字符。
  assert.equal(accountClientMetadata({ dshVersion: '0.2.3\nx: y', pluginVersion: 'bad version' }).version, 'forge-subscription/0')

  // 从入口脚本往上找 @deepseek-ai/dsh 的包清单（入口通常是 /usr/local/bin/dsh 这样的符号链接）。
  const root = await mkdtemp(join(tmpdir(), 'fsub-dshv-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'dsh', 'lib'), { recursive: true })
  await writeFile(join(root, 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.3-alpha.2' }))
  await writeFile(join(root, 'dsh', 'lib', 'bin.js'), '')
  await symlink(join(root, 'dsh', 'lib', 'bin.js'), join(root, 'dsh-link'))
  assert.equal(dshVersionFrom(join(root, 'dsh-link')), '0.2.3-alpha.2')
  await writeFile(join(root, 'other.js'), '')
  assert.equal(dshVersionFrom(join(root, 'other.js')), null)
  assert.equal(dshVersionFrom(join(root, 'missing.js')), null)
  assert.equal(dshVersionFrom(undefined), null)
})

// ── 服务层的那一行 ───────────────────────────────────────────────────────

test('DSH 登录着：DeepSeek 一栏最前面多一行「DeepSeek 账号」，只能刷新；联系方式是平台打码后的；余额进汇总，和 API key 照常相加', async (t) => {
  const h = await harness(t, { secrets: { DEEPSEEK_API_KEY: 'sk-deepseek' } })
  const first = await h.api.inventory()
  const deepseek = byId(first, 'deepseek')
  assert.equal(deepseek.accounts.length, 2)
  assert.equal(deepseek.accounts[0].accountId, DSH_ACCOUNT_ID)
  assert.equal(DSH_ACCOUNT_ID, accountIdFor('deepseek', 'dsh-account:deepseek-account-platform/default'))
  const row = deepseek.accounts[0]
  assert.deepEqual([row.label, row.origin, row.auth, row.enabled, row.pinned, row.needsLogin, row.actions], [DSH_ACCOUNT_LABEL, 'dsh', 'dsh', true, false, false, ['refresh']])
  // 还没读到：查不到就是查不到。
  assert.deepEqual([row.state, row.quotaSource, row.ageMs, row.balances, row.email], ['unknown', 'unavailable', null, undefined, undefined])
  // 读盘点时顺手在后台读了一次（余额与资料）。
  await settle()
  const second = await h.api.inventory()
  const read = dshRow(second)
  assert.deepEqual(read.balances, { CNY: { total: -0.04422524, toppedUp: -0.04422524 }, USD: { total: 3.41191642, toppedUp: 3.41191642, granted: 0 } })
  assert.deepEqual([read.state, read.quotaSource, read.ageMs, read.email, read.windows, read.quotaError], ['available', 'live', 0, '***@example.com', [], null])
  // 汇总：和 API key 的余额相加（不去重）；数量里它就是一个账号（不另起计数）。
  await h.api.refresh({ provider: 'deepseek' })
  const both = byId(await h.api.inventory(), 'deepseek')
  assert.deepEqual(both.aggregate.balances, [{ unit: 'CNY', amount: 12.46 }, { unit: 'USD', amount: 3.41 }])
  assert.deepEqual([both.aggregate.totalCount, both.availableCount, both.state], [2, 2, 'available'])
  // 登录入口仍然只有 API key。
  assert.deepEqual(both.login.methods.map((method) => method.id), ['api-key'])
  // 交给 DSH 的 client 只有它要的三项；只调过读方法。
  const balanceCall = h.fake.calls.find((call) => Array.isArray(call) && call[0] === 'getBalance')
  assert.deepEqual(Object.keys(balanceCall[1]).sort(), ['locale', 'timezoneOffsetSeconds', 'version'])
  assert.equal(balanceCall[1].version, 'forge-subscription/0.0.0-test')
  assert.deepEqual(h.fake.forbidden, [])
  // 不进登记表、不进读数表：选号的候选里没有它。
  await h.state.flush()
  for (const file of ['accounts.json', 'readings.json']) {
    const text = await readFile(join(h.dir, file), 'utf8')
    assert.ok(!text.includes(DSH_ACCOUNT_ID), file)
    assert.ok(!text.includes('***@example.com'), file)
  }
  const binding = await h.api.acquire({ provider: 'deepseek', model: 'deepseek-flash' })
  assert.equal(binding.accountId, accountIdFor('deepseek', 'ref:DEEPSEEK_API_KEY'))
  // 每家的登录方式都带种类。
  for (const provider of second.providers) for (const method of provider.login.methods) assert.ok(LOGIN_KINDS.includes(method.kind), provider.id + ':' + method.id)
})

test('DSH 没登录、或没有账号服务：没有这一行，也不提示去登录；只有它一个时选号如实说没有账号', async (t) => {
  const out = await harness(t, { account: { status: 'signed-out' } })
  const inventory = await out.api.inventory()
  assert.deepEqual(byId(inventory, 'deepseek').accounts, [])
  assert.equal(byId(inventory, 'deepseek').reason, '还没有账号')
  assert.deepEqual(byId(inventory, 'deepseek').login.methods, [{ id: 'api-key', label: 'API key', kind: 'api-key' }])
  assert.equal(out.fake.count('getBalance'), 0)
  await assert.rejects(out.api.refresh({ accountId: DSH_ACCOUNT_ID }), { code: 'UNKNOWN_ACCOUNT' })

  const none = await harness(t, { noService: true })
  assert.deepEqual(byId(await none.api.inventory(), 'deepseek').accounts, [])

  // 登录着、后来退出了：下一次盘点这一行就没了（getState 只读本地）。
  const later = await harness(t)
  await later.api.refresh({ accountId: DSH_ACCOUNT_ID })
  assert.ok(dshRow(await later.api.inventory()) !== undefined)
  await assert.rejects(later.api.acquire({ provider: 'deepseek', model: 'deepseek-flash' }), { code: 'POOL_EXHAUSTED' })
  later.fake.account.status = 'signed-out'
  assert.equal(dshRow(await later.api.inventory()), undefined)
  // 服务被卸载（比如 DSH 重载账号插件的那一刻）：同样没有这一行，插件照常工作。
  later.fake.account.status = 'credential-stored'
  later.holder.service = undefined
  assert.equal(dshRow(await later.api.inventory()), undefined)
  later.holder.service = later.fake.service
  assert.ok(dshRow(await later.api.inventory()) !== undefined)
})

test('读不到余额：行留着，原因原样给出（不当成 0）；资料读不到只是少了联系方式', async (t) => {
  const h = await harness(t, { account: { balance: { status: 'failed' }, profile: { status: 'failed' } } })
  await h.api.inventory()
  await assert.rejects(h.api.refresh({ accountId: DSH_ACCOUNT_ID }), { code: 'QUOTA_UPSTREAM_ERROR', message: 'DSH 没有从 DeepSeek 平台读到余额' })
  let row = dshRow(await h.api.inventory())
  assert.deepEqual([row.state, row.quotaError, row.quotaErrorCode, row.balances, row.email, row.needsLogin], ['unknown', 'DSH 没有从 DeepSeek 平台读到余额', 'custom', undefined, undefined, false])

  // DSH 抛的错误用它自己的话。
  h.fake.account.balance = Object.assign(new Error('account: storage'), { code: 'storage' })
  await assert.rejects(h.api.refresh({ accountId: DSH_ACCOUNT_ID }), { message: 'account: storage' })
  assert.equal(dshRow(await h.api.inventory()).quotaError, 'account: storage')

  // 余额读到了、资料还是读不到（本机实测 users/current 回 403）：只有名字，没有联系方式。
  h.fake.account.balance = MEASURED
  await h.api.refresh({ accountId: DSH_ACCOUNT_ID })
  row = dshRow(await h.api.inventory())
  assert.deepEqual([row.state, row.quotaError, row.email, row.label], ['available', null, undefined, DSH_ACCOUNT_LABEL])
  // 资料读取抛错也一样。
  h.fake.account.profile = new Error('account: network')
  await h.api.refresh({ accountId: DSH_ACCOUNT_ID })
  assert.equal(dshRow(await h.api.inventory()).email, undefined)

  // 有过读数之后再失败：旧余额照常显示，来源标 stale，原因带出来。
  h.clock.now += MIN
  h.fake.account.balance = { status: 'failed' }
  await assert.rejects(h.api.refresh({ provider: 'deepseek', accountId: DSH_ACCOUNT_ID }))
  row = dshRow(await h.api.inventory())
  assert.deepEqual([row.state, row.quotaSource, row.ageMs, row.quotaError], ['available', 'stale', MIN, 'DSH 没有从 DeepSeek 平台读到余额'])
  assert.equal(row.balances.USD.total, 3.41191642)

  // 凭据记录损坏（getState 也读不了，DSH 抛 PlatformAuthError('storage')）：行留着，原因原样。
  const storage = () => Object.assign(new Error('account: storage'), { code: 'storage' })
  const broken = await harness(t, { account: { stateError: storage(), balance: storage() } })
  const brokenRow = dshRow(await broken.api.inventory())
  assert.deepEqual([brokenRow.state, brokenRow.quotaError, brokenRow.actions], ['unknown', 'account: storage', ['refresh']])
})

test('联系方式：读到了照写；之后某次没读到（failed、抛错）留着上一次的；平台说没有就不写；登录一变才丢掉', async (t) => {
  const h = await harness(t)
  await h.api.refresh({ accountId: DSH_ACCOUNT_ID })
  assert.equal(dshRow(await h.api.inventory()).email, '***@example.com')
  // 刷新按钮会重读资料：这次资料接口回 failed（本机实测常见 403）、下次抛错：联系方式还是这个登录的那一个。
  h.fake.account.profile = { status: 'failed' }
  await h.api.refresh({ accountId: DSH_ACCOUNT_ID })
  assert.equal(dshRow(await h.api.inventory()).email, '***@example.com')
  h.fake.account.profile = new Error('account: network')
  await h.api.refresh({ accountId: DSH_ACCOUNT_ID })
  assert.equal(dshRow(await h.api.inventory()).email, '***@example.com')
  assert.equal(h.fake.count('getProfile'), 3)
  // 读到了、但平台说没有联系方式：不写。
  h.fake.account.profile = { status: 'ready', value: { id: 'u-14', name: null, contact: '', avatarUrl: null } }
  await h.api.refresh({ accountId: DSH_ACCOUNT_ID })
  assert.equal(dshRow(await h.api.inventory()).email, undefined)
  // 读到新的：照写；登录一变：丢掉，之后读不到就没有。
  h.fake.account.profile = { status: 'ready', value: { id: 'u-14', name: null, contact: '138****5678', avatarUrl: null } }
  await h.api.refresh({ accountId: DSH_ACCOUNT_ID })
  assert.equal(dshRow(await h.api.inventory()).email, '138****5678')
  h.fake.account.profile = { status: 'failed' }
  h.changed()
  await h.api.refresh({ accountId: DSH_ACCOUNT_ID })
  assert.equal(dshRow(await h.api.inventory()).email, undefined)
})

test('发现：getState 超时或出了别的错说明不了登没登录——没登录时不冒出这一行，登录着时这一行留着；只有凭据记录读不了才算「在」', async (t) => {
  // 第一次发现就超时：没有这一行。
  const slow = await harness(t, { dshCallTimeoutMs: 30, account: { stateHang: true } })
  assert.equal(dshRow(await slow.api.inventory()), undefined)
  // 别的错（不是 storage）也一样。
  slow.fake.account.stateHang = false
  slow.fake.account.stateError = new Error('credential store unavailable')
  assert.equal(dshRow(await slow.api.inventory()), undefined)
  // 登录着、读到过余额，之后某一轮 getState 超时：这一行和它的读数都留着，不报错。
  slow.fake.account.stateError = null
  await slow.api.refresh({ accountId: DSH_ACCOUNT_ID })
  assert.equal(dshRow(await slow.api.inventory()).quotaSource, 'live')
  slow.fake.account.stateHang = true
  const kept = dshRow(await slow.api.inventory())
  assert.deepEqual([kept.quotaSource, kept.quotaError, kept.balances.USD.total], ['live', null, 3.41191642])
  // 回过神来说已经退出：这一行没了。
  slow.fake.account.stateHang = false
  slow.fake.account.status = 'signed-out'
  assert.equal(dshRow(await slow.api.inventory()), undefined)
})

test('新鲜度：5 分钟内是实时读数，过期后读盘点时后台再读；刷新按钮现读并重读联系方式', async (t) => {
  const h = await harness(t)
  await h.api.inventory()
  await settle()
  assert.deepEqual([h.fake.count('getBalance'), h.fake.count('getProfile')], [1, 1])
  // 有效期内：不再读。
  h.clock.now += 4 * MIN
  let row = dshRow(await h.api.inventory())
  await settle()
  assert.deepEqual([row.quotaSource, row.ageMs, h.fake.count('getBalance')], ['live', 4 * MIN, 1])
  // 过期：这一份标 stale、年龄如实，同时后台再读一次（资料不跟着重读）。
  h.clock.now += 2 * MIN
  row = dshRow(await h.api.inventory())
  assert.deepEqual([row.quotaSource, row.ageMs], ['stale', 6 * MIN])
  await settle()
  assert.deepEqual([h.fake.count('getBalance'), h.fake.count('getProfile')], [2, 1])
  assert.deepEqual([dshRow(await h.api.inventory()).quotaSource, dshRow(await h.api.inventory()).ageMs], ['live', 0])
  // 刷新按钮：现读，连联系方式一起。
  const refreshed = await h.api.refresh({ accountId: DSH_ACCOUNT_ID })
  assert.deepEqual(refreshed.refreshed, [{ provider: 'deepseek', accountId: DSH_ACCOUNT_ID }])
  assert.deepEqual([h.fake.count('getBalance'), h.fake.count('getProfile')], [3, 2])
  // 不带范围的刷新也包括它。
  const all = await h.api.refresh()
  assert.ok(all.refreshed.some((target) => target.accountId === DSH_ACCOUNT_ID))
})

test('DSH 的登录变了：旧读数与联系方式一起丢掉，旧的失败冷却也忘掉；读到一半变了的结果不算数，也不进冷却', async (t) => {
  const h = await harness(t)
  await h.api.refresh({ accountId: DSH_ACCOUNT_ID })
  assert.equal(dshRow(await h.api.inventory()).email, '***@example.com')
  await settle()

  // 读余额失败 → 进失败冷却：冷却期内读盘点不再去读。
  h.clock.now += 6 * MIN
  h.fake.account.balance = { status: 'failed' }
  await h.api.inventory()
  await settle()
  const afterFailure = h.fake.count('getBalance')
  h.clock.now += MIN
  await h.api.inventory()
  await settle()
  assert.equal(h.fake.count('getBalance'), afterFailure)

  // 换了一个人登录（DSH 发 credentials/record-updated）：旧的一切丢掉，立刻重读，不等冷却。
  h.fake.account.balance = { status: 'ready', value: [{ currency: 'CNY', balance: '88' }], bonusWallets: [{ currency: 'CNY', balance: '12' }] }
  h.fake.account.profile = { status: 'ready', value: { id: 'u-99', name: null, contact: '138****5678', avatarUrl: null } }
  h.changed()
  const blank = dshRow(await h.api.inventory())
  assert.deepEqual([blank.balances, blank.email, blank.quotaSource, blank.quotaError], [undefined, undefined, 'unavailable', '还没有读到过额度'])
  await settle()
  const fresh = dshRow(await h.api.inventory())
  assert.deepEqual([fresh.balances, fresh.email, fresh.quotaSource], [{ CNY: { total: 100, toppedUp: 88, granted: 12 } }, '138****5678', 'live'])

  // 读到一半，DSH 退出了登录：getBalance 回 null。这一行没了，错误如实，但不算这个账号的失败（不进冷却）。
  let release = () => {}
  h.fake.account.balance = () => new Promise((resolve) => { release = () => resolve(null) })
  const pending = h.api.refresh({ accountId: DSH_ACCOUNT_ID })
  await settle()
  h.fake.account.status = 'signed-out'
  h.changed()
  release()
  await assert.rejects(pending, { code: 'UNKNOWN_ACCOUNT', message: 'DSH 已经退出 DeepSeek 账号' })
  assert.equal(dshRow(await h.api.inventory()), undefined)
  // 又登录回来：马上就读（没有冷却挡着）。
  h.fake.account.status = 'credential-stored'
  h.fake.account.balance = MEASURED
  const before = h.fake.count('getBalance')
  h.changed()
  await h.api.inventory()
  await settle()
  assert.equal(h.fake.count('getBalance'), before + 1)
  assert.equal(dshRow(await h.api.inventory()).quotaSource, 'live')

  // 读到一半凭据换了，DSH 却照样回了 ready（那是上一个登录的余额）：不写，也不进冷却。
  h.fake.account.balance = async () => { h.changed(); return { status: 'ready', value: [{ currency: 'CNY', balance: '999' }], bonusWallets: [] } }
  await assert.rejects(h.api.refresh({ accountId: DSH_ACCOUNT_ID }), { code: 'QUOTA_REFRESH_FAILED', message: 'DSH 的 DeepSeek 账号刚刚变了，这次没有读到' })
  assert.equal(dshRow(await h.api.inventory()).balances, undefined)
  await settle()

  // 读到一半凭据换了（getBalance 回 null，但仍是登录着）：这次不写，下一次照常读。
  h.fake.account.balance = async () => { h.changed(); return null }
  await assert.rejects(h.api.refresh({ accountId: DSH_ACCOUNT_ID }), { code: 'QUOTA_REFRESH_FAILED' })
  h.fake.account.balance = MEASURED
  await h.api.inventory()
  await settle()
  assert.equal(dshRow(await h.api.inventory()).quotaSource, 'live')
  assert.deepEqual(h.fake.forbidden, [])
})

test('DSH 的服务迟迟不回：按超时如实失败，这一行不会因此永远不再刷新', async (t) => {
  const h = await harness(t, { dshCallTimeoutMs: 30, account: { balance: () => new Promise(() => {}) } })
  await h.api.inventory()
  await assert.rejects(h.api.refresh({ accountId: DSH_ACCOUNT_ID }), { code: 'QUOTA_UPSTREAM_UNREACHABLE' })
  assert.equal(dshRow(await h.api.inventory()).quotaError, 'DSH 的 DeepSeek 账号服务没有在限定时间内回应')
  h.fake.account.balance = MEASURED
  await h.api.refresh({ accountId: DSH_ACCOUNT_ID })
  assert.equal(dshRow(await h.api.inventory()).state, 'available')
})

test('这一行的动作只有刷新：置顶、停用、改名、移除、重新登录、换 key、清冷却都如实拒绝', async (t) => {
  const h = await harness(t)
  await h.api.inventory()
  for (const action of ['pin', 'unpin', 'disable', 'enable', 'rename', 'remove', 'relogin']) {
    await assert.rejects(h.api.accountAction(action, { accountId: DSH_ACCOUNT_ID, label: 'x' }), { code: 'ACTION_UNSUPPORTED' }, action)
  }
  await assert.rejects(h.api.accountAction('remove', { provider: 'deepseek', accountId: DSH_ACCOUNT_ID }), { code: 'ACTION_UNSUPPORTED' })
  await assert.rejects(h.api.loginStart({ accountId: DSH_ACCOUNT_ID }), { code: 'ACTION_UNSUPPORTED' })
  await assert.rejects(h.api.credentialsSet({ accountId: DSH_ACCOUNT_ID, value: 'sk-deepseek-xyz' }), { code: 'ACTION_UNSUPPORTED' })
  await assert.rejects(h.api.credentialsUnset({ accountId: DSH_ACCOUNT_ID }), { code: 'ACTION_UNSUPPORTED' })
  assert.throws(() => h.api.clearCooldown({ accountId: DSH_ACCOUNT_ID }), { code: 'ACTION_UNSUPPORTED' })
  // 面板不发起、也不退出这个登录。
  await assert.rejects(h.api.loginStart({ provider: 'deepseek' }), { code: 'ACTION_UNSUPPORTED' })
  assert.ok(dshRow(await h.api.inventory()) !== undefined)
  assert.deepEqual(h.fake.forbidden, [])
})

// ── 插件入口 ───────────────────────────────────────────────────────────

test('插件入口：deepseekAccount 是可选依赖（ctx.get 现取）；听 DSH 的两个事件，别的凭据键不理', async (t) => {
  const { apply } = await import('../plugin.js')
  const dir = await mkdtemp(join(tmpdir(), 'fsub-plugin-dsa-'))
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new TypeError('测试里不许联网') }
  t.after(() => { globalThis.fetch = realFetch; return rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })
  const fake = fakeAccount()
  const services = { deepseekAccount: fake.service }
  /** @type {Map<string, Function[]>} */
  const listeners = new Map()
  const disposers = []
  const ctx = {
    logger: () => ({ warn: () => {} }),
    get: (name) => services[name],
    provide: (name, value) => { services[name] = value },
    effect: (fn) => { disposers.push(fn()) },
    emit: () => {},
    on: (name, listener) => { listeners.set(name, [...(listeners.get(name) ?? []), listener]); return () => {} },
    inject: (deps, callback) => { if (deps.every((name) => services[name] !== undefined)) callback({ ...ctx, ...services }) },
  }
  apply(ctx, { stateDir: dir, commands: { agy: '/nonexistent/agy', claude: '/nonexistent/claude', codex: '/nonexistent/codex', kimi: '/nonexistent/kimi' } })
  assert.deepEqual([...listeners.keys()].sort(), ['credentials/record-updated', 'deepseek-account/signed-out'])
  const api = services.forgeSubscription
  // 只刷新这一行：盘点不读任何官方 CLI。
  await api.refresh({ accountId: DSH_ACCOUNT_ID })
  const rowOf = async () => dshRow((await api.setAutoSwitch({ provider: 'deepseek', enabled: true })).inventory)
  assert.equal((await rowOf()).balances.USD.total, 3.41191642)
  // 测试进程的入口不是 DSH：版本号如实写成本插件自己的。
  const client = fake.calls.find((call) => Array.isArray(call) && call[0] === 'getBalance')[1]
  assert.match(client.version, /^forge-subscription\//)
  // 别的凭据键变了：不理。
  for (const listener of listeners.get('credentials/record-updated')) listener('deepseek-official/api-key')
  await settle()
  assert.ok((await rowOf()).balances !== undefined)
  // 这个登录的凭据变了：旧读数丢掉。
  for (const listener of listeners.get('credentials/record-updated')) listener(DSH_ACCOUNT_CREDENTIAL_KEY)
  await settle()
  assert.equal((await rowOf()).balances, undefined)
  await api.refresh({ accountId: DSH_ACCOUNT_ID })
  assert.ok((await rowOf()).balances !== undefined)
  for (const listener of listeners.get('deepseek-account/signed-out')) listener()
  await settle()
  assert.equal((await rowOf()).balances, undefined)
  assert.deepEqual(fake.forbidden, [])
  for (const dispose of disposers.reverse()) await dispose?.()
})
