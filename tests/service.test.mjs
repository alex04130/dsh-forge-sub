// 服务层贯通测试：真实的状态文件（临时目录）+ 假的凭据、fetch、官方 CLI。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { API_METHODS, createService } from '../host/service.js'
import { BASE, routeTable, toFetchHandler } from '../host/routes.js'
import { normalizeConfig } from '../host/config.js'
import { KEY_PROVIDERS, parseDeepseekBalance, parseKimiUsage, parseOpencodeUsage } from '../providers/key/index.js'
import { parseAgyModels, parseAgyUsage } from '../providers/runtime/agy-usage.js'
import { parseClaudeAccount, parseClaudeModels, parseClaudeRateLimits } from '../providers/runtime/claude-sdk.js'
import { openState, resolveStateDir, dshHome } from '../store/state.js'
import { openJsonStore } from '../store/json-store.js'
import { accountIdFor, PROVIDER_IDS } from '../core/ids.js'

const fixture = (name) => readFileSync(fileURLToPath(new URL('./fixtures/' + name, import.meta.url)), 'utf8')
const START = Date.parse('2026-11-25T10:00:00Z')
const MIN = 60_000

/** 搭一个可控的服务：时钟、凭据、上游响应、agy 输出都由测试给。 */
async function harness(t, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-'))
  // 盘点会在后台触发刷新并写状态文件：清理前先让这些写入落定。
  let opened = null
  t.after(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    await opened?.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const clock = { now: START }
  const secrets = { DEEPSEEK_API_KEY: 'sk-deepseek', KIMI_CODING_API_KEY: 'sk-kimi', ...(overrides.secrets ?? {}) }
  const upstream = {
    'https://api.deepseek.com/user/balance': () => Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '12.50', granted_balance: '2.50', topped_up_balance: '10.00' }] }),
    'https://api.kimi.com/coding/v1/usages': () => Response.json({ usages: { limit_5h: { used_ratio: 0.25, reset_time: '2026-11-25T14:00:00Z' }, limit_7d: { used_ratio: 0.5, reset_time: '2026-12-01T00:00:00Z' } } }),
    ...(overrides.upstream ?? {}),
  }
  const calls = []
  const agy = { slots: ['default'], usage: JSON.parse(fixture('agy-usage.json')), models: fixture('agy-models.tsv'), ...(overrides.agy ?? {}) }
  const state = await openState({ stateDir: dir, now: () => clock.now })
  opened = state
  const service = createService({
    state,
    now: () => clock.now,
    keyProviders: KEY_PROVIDERS,
    runtimeProviders: {
      claude: { id: 'claude', kind: 'runtime', capabilities: { quota: 'unknown' }, unavailable: 'runtime-not-connected', discoverSlots: async () => ['default'], loginCommand: () => ({ command: 'claude auth login', note: 'n' }) },
      chatgpt: { id: 'chatgpt', kind: 'runtime', capabilities: { quota: 'unknown' }, unavailable: 'runtime-not-connected', discoverSlots: async () => [], loginCommand: () => ({ command: 'codex login', note: 'n' }) },
      agy: {
        id: 'agy', kind: 'runtime', capabilities: { quota: 'live', models: true },
        discoverSlots: async () => agy.slots,
        loginCommand: (slot) => ({ command: 'agy acp --login' + (slot === 'default' ? '' : ' --app-data-dir ' + slot), note: 'n' }),
        quota: async (slot) => { calls.push('agy:usage:' + slot); if (agy.usageError) throw agy.usageError; return parseAgyUsage(agy.usage) },
        models: async (slot) => { calls.push('agy:models:' + slot); return parseAgyModels(agy.models) },
      },
      ...(overrides.runtime ?? {}),
    },
    credentials: () => (overrides.noCredentials ? undefined : { resolve: async (ref) => (secrets[ref] === undefined ? undefined : { value: secrets[ref], source: 'test' }) }),
    llm: () => overrides.llm,
    fetch: async (url, init) => {
      calls.push(String(url))
      assert.match(init.headers.authorization, /^Bearer sk-/)
      const handler = upstream[String(url)]
      if (handler === undefined) throw new TypeError('fetch failed')
      return handler()
    },
    config: normalizeConfig({}).value,
    version: '0.0.0-test',
  })
  return { dir, clock, calls, secrets, upstream, agy, state, service, api: service.api }
}

const byId = (inventory, id) => inventory.providers.find((provider) => provider.id === id)

test('方法名单与实际方法表一致', async (t) => {
  const { api } = await harness(t)
  assert.deepEqual(Object.keys(api).sort(), [...API_METHODS].sort())
})

test('首次盘点：七家都在；能发现的账号出现但还没读数；随后刷新得到真实数据', async (t) => {
  const { api, calls } = await harness(t)
  const first = await api.inventory()
  assert.deepEqual(first.providers.map((p) => p.id), PROVIDER_IDS)
  assert.equal(byId(first, 'deepseek').accounts.length, 1)
  assert.equal(byId(first, 'deepseek').accounts[0].state, 'unknown')
  assert.equal(byId(first, 'deepseek').accounts[0].label, 'DEEPSEEK_API_KEY')
  assert.equal(byId(first, 'opencode').state, 'unknown')
  assert.match(byId(first, 'opencode').reason, /OPENCODE_API_KEY/)
  assert.equal(byId(first, 'chatgpt').reason, '没有找到已登录的官方 runtime')
  // claude 有账号，但这一阶段读不到额度：如实说明原因，不是 blocked。
  const claude = byId(first, 'claude').accounts[0]
  assert.equal(claude.state, 'unknown')
  assert.equal(claude.quotaErrorCode, 'runtime-not-connected')
  assert.equal(claude.quotaSource, 'unavailable')
  // grok 没配 key：没有账号。
  assert.deepEqual(byId(first, 'grok').accounts, [])

  const refreshed = await api.refresh()
  assert.equal(refreshed.ok, true)
  assert.deepEqual(refreshed.refreshed.map((r) => r.provider).sort(), ['agy', 'deepseek', 'kimi'])
  assert.deepEqual(refreshed.skipped.map((r) => r.provider), ['claude'])
  const deepseek = byId(refreshed.inventory, 'deepseek').accounts[0]
  assert.equal(deepseek.state, 'available')
  assert.equal(deepseek.quotaSource, 'live')
  assert.deepEqual(deepseek.balances, { CNY: { total: 12.5, granted: 2.5, toppedUp: 10 } })
  const kimi = byId(refreshed.inventory, 'kimi').accounts[0]
  assert.deepEqual(kimi.windows.map((w) => [w.kind, w.usedPercent]), [['5h', 25], ['weekly', 50]])
  const agy = byId(refreshed.inventory, 'agy').accounts[0]
  assert.equal(agy.windows.length, 4)
  assert.equal(agy.windows[0].scope, 'Gemini Models')
  assert.equal(refreshed.inventory.availableCount, 3)
  assert.ok(calls.includes('agy:usage:default'))
})

test('刷新失败：保留旧读数、标 stale、带原因；单账号刷新直接失败，不把旧值包装成成功', async (t) => {
  const h = await harness(t)
  await h.api.refresh()
  h.clock.now += MIN
  h.upstream['https://api.kimi.com/coding/v1/usages'] = () => new Response('slow down', { status: 429, headers: { 'retry-after': '120' } })
  const kimiId = accountIdFor('kimi', 'ref:KIMI_CODING_API_KEY')
  await assert.rejects(h.api.refresh({ provider: 'kimi', accountId: kimiId }), (error) => {
    assert.equal(error.code, 'QUOTA_RATE_LIMITED')
    return true
  })
  const kimi = byId(await h.api.inventory(), 'kimi').accounts[0]
  assert.equal(kimi.state, 'available')
  assert.equal(kimi.quotaSource, 'stale')
  assert.equal(kimi.quotaErrorCode, 'QUOTA_RATE_LIMITED')
  assert.equal(kimi.ageMs, MIN)
  // 批量刷新：逐个上报，不整体假装成功。
  const bulk = await h.api.refresh({ provider: 'kimi' })
  assert.equal(bulk.ok, false)
  assert.equal(bulk.failures[0].code, 'QUOTA_RATE_LIMITED')
  // 查不了的账号单独刷新：明确报「查不了」。
  const claudeId = accountIdFor('claude', 'slot:default')
  await assert.rejects(h.api.refresh({ accountId: claudeId }), { code: 'QUOTA_UNAVAILABLE' })
  await assert.rejects(h.api.refresh({ accountId: 'ffffffffffff' }), { code: 'UNKNOWN_ACCOUNT' })
  await assert.rejects(h.api.refresh({ provider: 'nope' }), { code: 'UNKNOWN_PROVIDER' })
})

test('密钥不落盘：状态目录里只有引用名', async (t) => {
  const h = await harness(t)
  await h.api.refresh()
  await h.state.flush()
  for (const file of await readdir(h.dir)) {
    const text = await readFile(join(h.dir, file), 'utf8')
    assert.ok(!text.includes('sk-deepseek') && !text.includes('sk-kimi'), file + ' 里出现了密钥')
  }
  const accounts = JSON.parse(await readFile(join(h.dir, 'accounts.json'), 'utf8'))
  assert.deepEqual(accounts.accounts.find((a) => a.provider === 'deepseek').source, { kind: 'credential-ref', ref: 'DEEPSEEK_API_KEY' })
})

test('凭据消失后账号仍在，原因是「找不到凭据」；换 key 不换账号', async (t) => {
  const h = await harness(t)
  await h.api.refresh()
  const before = byId(await h.api.inventory(), 'kimi').accounts[0].accountId
  h.secrets.KIMI_CODING_API_KEY = 'sk-rotated'
  assert.equal(byId(await h.api.inventory(), 'kimi').accounts[0].accountId, before)
  delete h.secrets.KIMI_CODING_API_KEY
  const kimi = byId(await h.api.inventory(), 'kimi').accounts[0]
  assert.equal(kimi.accountId, before)
  assert.match(kimi.quotaError, /找不到 KIMI_CODING_API_KEY/)
})

test('账号动作：置顶每家唯一、停用仍显示、改名与倍数、移除后不被重新发现', async (t) => {
  const h = await harness(t, { secrets: { OPENCODE_API_KEY: 'sk-oc1', OPENCODE_API_KEY_2: 'sk-oc2' }, upstream: { 'https://opencode.ai/zen/go/v1/usage': () => Response.json({ usage: { weekly: { percent: 40, status: 'ok' }, rolling: { percent: 5, status: 'ok' } } }) } })
  await h.api.refresh()
  const [a, b] = byId(await h.api.inventory(), 'opencode').accounts.map((account) => account.accountId)
  await h.api.accountAction('pin', { accountId: a })
  await h.api.accountAction('pin', { provider: 'opencode', accountId: b })
  let accounts = byId(await h.api.inventory(), 'opencode').accounts
  assert.deepEqual(accounts.map((account) => account.pinned), [false, true])
  await h.api.accountAction('rename', { accountId: a, label: '主力', multiplier: 5 })
  await h.api.accountAction('disable', { accountId: b })
  accounts = byId(await h.api.inventory(), 'opencode').accounts
  assert.equal(accounts[0].label, '主力')
  assert.equal(accounts[0].multiplier, 5)
  assert.equal(accounts[1].enabled, false)
  assert.equal(accounts[1].pinned, false)
  assert.equal(byId(await h.api.inventory(), 'opencode').availableCount, 1)
  await h.api.accountAction('remove', { accountId: b })
  accounts = byId(await h.api.inventory(), 'opencode').accounts
  assert.deepEqual(accounts.map((account) => account.accountId), [a])
  await assert.rejects(h.api.accountAction('rename', { accountId: a, label: '' }), { code: 'BAD_REQUEST' })
  await assert.rejects(h.api.accountAction('pin', {}), { code: 'BAD_REQUEST' })
  await assert.rejects(h.api.accountAction('explode', { accountId: a }), { code: 'BAD_REQUEST' })
})

test('relogin：只给官方登录命令，不代办；不带 accountId 时新增一个 runtime 账号槽', async (t) => {
  const h = await harness(t)
  await h.api.inventory()
  const agyId = accountIdFor('agy', 'slot:default')
  const existing = await h.api.accountAction('relogin', { accountId: agyId })
  assert.equal(existing.login.kind, 'official-login')
  assert.equal(existing.login.command, 'agy acp --login')
  const key = await h.api.accountAction('relogin', { accountId: accountIdFor('deepseek', 'ref:DEEPSEEK_API_KEY') })
  assert.deepEqual([key.login.kind, key.login.ref], ['credential', 'DEEPSEEK_API_KEY'])
  const added = await h.api.accountAction('relogin', { provider: 'agy', slot: 'antigravity-cli-2', label: '副号' })
  assert.equal(added.created, true)
  assert.equal(added.login.command, 'agy acp --login --app-data-dir antigravity-cli-2')
  const accounts = byId(await h.api.inventory(), 'agy').accounts
  assert.deepEqual(accounts.map((account) => account.label), ['Antigravity', '副号'])
  await assert.rejects(h.api.accountAction('relogin', { provider: 'agy', slot: '../escape' }), { code: 'BAD_REQUEST' })
  await assert.rejects(h.api.accountAction('relogin', { provider: 'deepseek', slot: 'x' }), { code: 'ACTION_UNSUPPORTED' })
  await assert.rejects(h.api.accountAction('relogin', { provider: 'claude', slot: 'relative/dir' }), { code: 'BAD_REQUEST' })
})

test('自动切换按供应商开关，并且落盘', async (t) => {
  const h = await harness(t)
  const result = await h.api.setAutoSwitch({ provider: 'claude', enabled: false })
  assert.equal(result.inventory.autoSwitch.claude, false)
  assert.equal(result.inventory.autoSwitch.chatgpt, true)
  await h.state.flush()
  assert.deepEqual(JSON.parse(await readFile(join(h.dir, 'settings.json'), 'utf8')).autoSwitch, { claude: false })
  await assert.rejects(h.api.setAutoSwitch({ provider: 'claude', enabled: 'no' }), { code: 'BAD_REQUEST' })
})

test('模型目录：key 型取自 DSH 路由、agy 取自官方 CLI、未接入的如实说明；启停只是登记', async (t) => {
  const llm = {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }, { id: 'kimi-coding', name: 'Kimi' }, { id: 'anthropic', name: 'Anthropic' }],
    listModels: async (route) => (route === 'deepseek-official' ? [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] : route === 'kimi-coding' ? [] : [{ id: 'should-not-appear' }]),
  }
  const h = await harness(t, { llm })
  // 不先刷新：模型面板首次打开时也要能推导出额度池。
  const models = await h.api.models()
  assert.ok(h.calls.includes('agy:usage:default'))
  assert.equal(models.enforcement, 'recorded-only')
  const of = (id) => models.providers.find((provider) => provider.id === id)
  assert.deepEqual(of('deepseek').models.map((m) => [m.id, m.label, m.source]), [['deepseek-chat', 'DeepSeek Chat', 'catalog']])
  assert.equal(of('agy').models.length, 27)
  assert.equal(of('agy').state, 'available')
  assert.equal(of('claude').state, 'unknown')
  assert.equal(of('claude').reason, '官方 runtime 尚未接入，暂时读不到模型目录')
  assert.equal(of('grok').reason, 'DSH 里没有配置这家的模型路由')
  // 路由在但目录是空的：是「查不到」并说明原因，不是「可用但没有模型」。
  assert.equal(of('kimi').state, 'unknown')
  assert.match(of('kimi').reason, /没有列出任何模型/)
  // agy 的额度池由官方输出推导：Claude 模型吃「Claude and GPT models」的池，不吃 Gemini 的。
  assert.ok(models.limits['weekly@Claude and GPT models'].models.includes('claude-opus-5-5-high'))
  assert.ok(!models.limits['weekly@Gemini Models'].models.includes('claude-opus-5-5-high'))
  const disabled = await h.api.setModel({ provider: 'agy', model: 'gemini-4-neon-high' }, false)
  assert.equal(disabled.models.providers.find((p) => p.id === 'agy').models.find((m) => m.id === 'gemini-4-neon-high').enabled, false)
  assert.equal(await h.api.isModelEnabled('agy', 'gemini-4-neon-high'), false)
  assert.equal(await h.api.isModelEnabled('antigravity', 'gemini-4-neon-low'), true)
  await assert.rejects(h.api.acquire({ provider: 'agy', model: 'gemini-4-neon-high' }), { code: 'UNKNOWN_MODEL' })
  const noLlm = await (await harness(t)).api.models()
  assert.equal(noLlm.providers.find((p) => p.id === 'kimi').reason, 'DSH 的模型服务不可用')
})

test('选号贯通：按读数选号 → 出内容前失败换号 → 冷却进盘点并落盘 → 重启后仍在', async (t) => {
  const h = await harness(t, {
    secrets: { OPENCODE_API_KEY: 'sk-oc1', OPENCODE_API_KEY_2: 'sk-oc2' },
    upstream: { 'https://opencode.ai/zen/go/v1/usage': () => Response.json({ usage: { weekly: { percent: 40, status: 'ok' } } }) },
  })
  await h.api.refresh()
  const binding = await h.api.acquire({ provider: 'opencode', model: 'm', sessionId: 's1' })
  assert.equal(binding.candidates.length, 2)
  const failed = await h.api.failBeforeOutput(binding.bindingId, { code: 'RATE_LIMIT', retryAfterMs: 10 * MIN })
  assert.equal(failed.action, 'switch')
  assert.equal(failed.accountId, binding.candidates[1])
  await h.api.commit(binding.bindingId)
  await h.api.release(binding.bindingId)
  const opencode = byId(await h.api.inventory(), 'opencode')
  const cooled = opencode.accounts.find((account) => account.accountId === binding.candidates[0])
  assert.equal(cooled.cooldownUntil, new Date(START + 10 * MIN).toISOString())
  assert.equal(opencode.availableCount, 1)
  await h.state.flush()
  const saved = JSON.parse(await readFile(join(h.dir, 'selection.json'), 'utf8'))
  assert.equal(saved.cooldowns.length, 1)
  assert.deepEqual(saved.cursors, { s1: 'opencode/' + binding.candidates[1] + '/m' })
  // 用同一个状态目录重建服务：冷却与游标仍然生效。
  const reopened = createService({
    state: await openState({ stateDir: h.dir, now: () => h.clock.now }), now: () => h.clock.now, keyProviders: KEY_PROVIDERS, runtimeProviders: {},
    credentials: () => ({ resolve: async (ref) => ({ value: h.secrets[ref] }) }), llm: () => undefined, fetch: async () => { throw new Error('unused') }, config: normalizeConfig({}).value,
  })
  assert.equal((await reopened.api.acquire({ provider: 'opencode', model: 'm', sessionId: 's1' })).accountId, binding.candidates[1])
  const cleared = await reopened.api.clearCooldown({ accountId: binding.candidates[0] })
  assert.equal(cleared.cleared, 1)
})

test('路由：表里的地址与方法；JSON 往返；错误收敛成 { ok:false, error } 与对应状态码', async (t) => {
  const h = await harness(t)
  const table = routeTable(h.api)
  assert.equal(BASE, '/api/subscription')
  assert.deepEqual(table.map((route) => route.method + ' ' + route.path), [
    'GET /describe', 'GET /inventory', 'POST /refresh',
    'POST /accounts/pin', 'POST /accounts/unpin', 'POST /accounts/rename', 'POST /accounts/disable', 'POST /accounts/enable', 'POST /accounts/relogin', 'POST /accounts/remove',
    'POST /providers/auto-switch', 'POST /cooldown/clear', 'POST /models/policy', 'GET /models', 'POST /models/enable', 'POST /models/disable',
  ])
  const logger = { warn: () => {} }
  const call = async (path, method, body, headers = { 'content-type': 'application/json' }) => {
    const route = table.find((entry) => entry.path === path && entry.method === method)
    const response = await toFetchHandler(route, logger)(new Request('http://127.0.0.1' + BASE + path, method === 'GET' ? {} : { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }))
    return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') }
  }
  const inventory = await call('/inventory', 'GET')
  assert.equal(inventory.status, 200)
  assert.equal(inventory.cache, 'no-store')
  assert.equal(inventory.body.providers.length, 7)
  const ok = await call('/providers/auto-switch', 'POST', { provider: 'agy', enabled: false })
  assert.deepEqual([ok.status, ok.body.ok, ok.body.autoSwitch], [200, true, false])
  const unknown = await call('/accounts/pin', 'POST', { accountId: 'ffffffffffff' })
  assert.deepEqual([unknown.status, unknown.body], [404, { ok: false, error: { code: 'UNKNOWN_ACCOUNT', message: '没有这个账号：ffffffffffff' } }])
  assert.equal((await call('/refresh', 'POST', { provider: 'nope' })).status, 404)
  assert.equal((await call('/refresh', 'POST', {}, { 'content-type': 'text/plain' })).status, 415)
  const route = table.find((entry) => entry.path === '/refresh')
  const bad = await toFetchHandler(route, logger)(new Request('http://127.0.0.1/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' }))
  assert.equal(bad.status, 400)
  const describe = await call('/describe', 'GET')
  assert.equal(describe.body.name, '@forge/subscription')
  assert.equal(describe.body.providers.find((p) => p.id === 'grok').capabilities.quota, 'unknown')
})

test('key 型解析：各家响应的归一与「结构不对就报错」', () => {
  assert.deepEqual(parseDeepseekBalance({ is_available: true, balance_infos: [{ currency: 'usd', total_balance: 3 }, { currency: 'CNY', total_balance: 'x' }] }), { windows: [], balances: { USD: { total: 3 } } })
  assert.throws(() => parseDeepseekBalance({}), { code: 'QUOTA_UPSTREAM_ERROR' })
  const kimi = parseKimiUsage({ limits: [{ window: { timeUnit: 'TIME_UNIT_MINUTE', duration: 300 }, detail: { limit: '100', used: '25', resetTime: '2026-11-25T14:00:00Z' } }], usage: { limit: 1000, used: 100 } })
  assert.deepEqual(kimi.windows.map((w) => [w.kind, w.usedPercent]), [['5h', 25], ['weekly', 10]])
  assert.throws(() => parseKimiUsage({ usages: {} }), { code: 'QUOTA_UPSTREAM_ERROR' })
  const opencode = parseOpencodeUsage({ usage: { monthly: { percent: 10 }, weekly: { percent: 100, status: 'rate-limited', resetsAt: '2026-12-01T00:00:00Z' }, rolling: { percent: 250 } } })
  assert.deepEqual(opencode.windows.map((w) => [w.kind, w.usedPercent, w.status]), [['rolling', 100, null], ['weekly', 100, 'rate-limited'], ['monthly', 10, null]])
  assert.throws(() => parseOpencodeUsage({ usage: {} }), { code: 'QUOTA_UPSTREAM_ERROR' })
  assert.equal(KEY_PROVIDERS.grok.quota, undefined)
})

test('配置：缺省值、校验、拒绝不认识的键；状态目录解析', () => {
  const ok = normalizeConfig({ requestTimeoutMs: 5000, commands: { agy: '/opt/agy' } })
  assert.equal(ok.value.requestTimeoutMs, 5000)
  assert.equal(ok.value.commands.agy, '/opt/agy')
  assert.equal(ok.value.commands.claude, 'claude')
  assert.equal(normalizeConfig(undefined).value.cliTimeoutMs, 30_000)
  assert.equal(normalizeConfig({ requestTimeoutMs: 10 }).issues[0].path[0], 'requestTimeoutMs')
  assert.equal(normalizeConfig({ apiKey: 'nope' }).issues[0].path[0], 'apiKey')
  assert.equal(dshHome({ DSH_HOME: '  ' }).endsWith('.dsh'), true)
  assert.equal(resolveStateDir({ env: { DSH_HOME: '/data/dsh' } }), '/data/dsh/state/forge-subscription')
  assert.equal(resolveStateDir({ stateDir: '/custom', env: { DSH_HOME: '/data/dsh' } }), '/custom')
})

test('状态文件：原子写入；损坏时改名留底并告警，不静默当成空', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-store-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'x.json')
  const store = await openJsonStore({ file, initial: () => ({ n: 0 }), now: () => 42 })
  await Promise.all([1, 2, 3].map((n) => store.update((current) => ({ n: current.n + n }))))
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { n: 6 })
  assert.deepEqual((await readdir(dir)).sort(), ['x.json'])
  await writeFile(file, '{broken')
  const reopened = await openJsonStore({ file, initial: () => ({ n: 0 }), now: () => 42 })
  assert.deepEqual(reopened.get(), { n: 0 })
  assert.equal(reopened.warnings.length, 1)
  assert.ok((await readdir(dir)).includes('x.json.corrupt-42'))
})

test('Claude：一次读取给出账号、窗口与模型目录；按模型分项的周额度只约束对应的模型', async (t) => {
  const recorded = JSON.parse(fixture('claude-usage.json'))
  const reads = []
  const h = await harness(t, {
    runtime: {
      claude: {
        id: 'claude', kind: 'runtime', capabilities: { quota: 'live', models: true },
        discoverSlots: async () => ['default'],
        loginCommand: () => ({ command: 'claude auth login', note: 'n' }),
        quota: async (slot) => {
          reads.push('quota:' + slot)
          return {
            windows: parseClaudeRateLimits(recorded.usageMethod.rate_limits),
            account: parseClaudeAccount(recorded.init.account, recorded.usageMethod.subscription_type),
            models: parseClaudeModels(recorded.init.models),
          }
        },
        models: async (slot) => { reads.push('models:' + slot); return parseClaudeModels(recorded.init.models) },
      },
    },
  })
  const refreshed = await h.api.refresh({ provider: 'claude' })
  assert.equal(refreshed.ok, true)
  const account = byId(refreshed.inventory, 'claude').accounts[0]
  assert.equal(account.quotaSource, 'live')
  assert.equal(account.email, 'someone@example.com')
  assert.equal(account.plan, 'team')
  assert.deepEqual(account.windows.map((w) => [w.kind, w.scope ?? null, w.usedPercent]), [['5h', null, 4], ['weekly', null, 27], ['weekly', 'fable', 16]])
  assert.equal(account.windows[0].resetsAt, '2026-11-25T19:49:59.906Z')

  const models = await h.api.models()
  // 额度读取已经顺带拿到目录：不再为目录另起一次读取。
  assert.deepEqual(reads, ['quota:default'])
  const claude = models.providers.find((provider) => provider.id === 'claude')
  assert.equal(claude.state, 'available')
  assert.ok(!claude.models.some((model) => model.id === 'default'))
  assert.deepEqual([...models.limits['weekly@fable'].models].sort(), ['claude-fable-5', 'claude-fable-5-1', 'fable'])
  // 5 小时与全模型周额度没有被点名：约束所有模型。
  assert.equal(models.limits['5h'], undefined)
  assert.equal(models.limits.weekly, undefined)
})
