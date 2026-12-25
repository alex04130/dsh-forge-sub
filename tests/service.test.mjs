// 服务层贯通测试：真实的状态文件（临时目录）+ 假的凭据、fetch、官方 CLI。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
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
    credentials: () => (overrides.noCredentials ? undefined : {
      resolve: async (ref) => (secrets[ref] === undefined ? undefined : { value: secrets[ref], source: 'test' }),
      ...(overrides.readOnlyCredentials ? {} : {
        set: async (ref, value) => { calls.push('credentials.set:' + ref); secrets[ref] = value },
        unset: async (ref) => { calls.push('credentials.unset:' + ref); delete secrets[ref] },
      }),
    }),
    accountsDir: join(dir, 'accounts'),
    ...(overrides.spawnTerminal ? { spawnTerminal: () => overrides.spawnTerminal } : {}),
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
  // 还没有账号不是故障：只说现状，不罗列凭据引用名。
  assert.equal(byId(first, 'opencode').reason, '还没有账号')
  assert.equal(byId(first, 'chatgpt').reason, '还没有登录')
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

/** 一个受测试控制的登录驱动：测试决定它何时给出链接、何时结束。 */
function fakeLogin() {
  const log = []
  let finish = () => {}
  let announce = () => {}
  const login = {
    methods: [{ id: 'oauth', label: '登录' }, { id: 'token', label: '长期 token', needs: 'terminal' }],
    start: async (slot, method, update, extras) => {
      log.push({ slot, method, terminal: typeof extras.spawnTerminal })
      announce = update
      return {
        done: new Promise((resolve) => { finish = resolve }),
        submit: (code) => { log.push({ submit: code }); update({ state: 'verifying', message: null }) },
        cancel: () => { log.push('cancel'); finish({ ok: false, state: 'cancelled', message: '已取消' }) },
      }
    },
  }
  return { login, log, finish: (result) => finish(result), announce: (patch) => announce(patch), last: () => log.filter((entry) => typeof entry === 'object' && 'slot' in entry).pop() }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 15))

test('面板登录：新增账号走官方流程，成功后登记账号、读一次确认；目录由插件自己建', async (t) => {
  const fake = fakeLogin()
  const quota = { windows: [{ kind: '5h', usedPercent: 10, resetsAt: START + 60 * MIN }], account: { email: 'second@example.com', plan: 'max' } }
  const h = await harness(t, { runtime: { claude: { id: 'claude', kind: 'runtime', capabilities: { quota: 'live' }, discoverSlots: async () => ['default'], loginCommand: () => ({ command: 'claude auth login', note: 'n' }), login: fake.login, quota: async (slot) => { h.calls.push('claude:quota:' + slot); return quota } } } })
  const first = await h.api.inventory()
  // 没有宿主终端时，不提供长期 token 这种方式。
  assert.deepEqual(byId(first, 'claude').login, { methods: [{ id: 'oauth', label: '登录', kind: 'oauth' }], canAdd: true })
  assert.ok(byId(first, 'claude').accounts[0].actions.includes('relogin'))

  const started = await h.api.loginStart({ provider: 'claude' })
  assert.equal(started.login.state, 'starting')
  assert.equal(started.login.accountId, null)
  await settle()
  const slot = fake.last().slot
  assert.ok(slot.startsWith(join(h.dir, 'accounts', 'claude') + '/'))
  assert.equal((await stat(slot)).isDirectory(), true)
  // 链接还没出来：贴代码被拒绝。
  await assert.rejects(async () => h.api.loginSubmit({ id: started.login.id, code: 'abc' }), { code: 'BAD_REQUEST' })
  // 官方工具给出链接：面板轮询时看到它，并知道要贴回代码。
  fake.announce({ state: 'pending', url: 'https://claude.ai/oauth/authorize?x', needsCode: true })
  const pending = (await h.api.loginStatus({ id: started.login.id })).login
  assert.deepEqual([pending.state, pending.url, pending.needsCode, pending.inventory], ['pending', 'https://claude.ai/oauth/authorize?x', true, null])
  await assert.rejects(async () => h.api.loginSubmit({ id: started.login.id, code: 'two\nlines' }), { code: 'BAD_REQUEST' })
  const verifying = await h.api.loginSubmit({ id: started.login.id, code: '  code#state  ' })
  assert.equal(verifying.login.state, 'verifying')
  assert.deepEqual(fake.log.at(-1), { submit: 'code#state' })
  // 官方工具说代码不对并继续等：回到 pending，带上它的原话。
  fake.announce({ state: 'pending', message: 'That does not look like the full code.' })
  assert.deepEqual([(await h.api.loginStatus({ id: started.login.id })).login.state, (await h.api.loginStatus({ id: started.login.id })).login.message], ['pending', 'That does not look like the full code.'])

  // 成功：账号被登记，并立刻读了一次。
  fake.log.length = 0
  const again = await h.api.loginStart({ provider: 'claude', label: '副号' })
  await settle()
  const slot2 = fake.last().slot
  fake.finish({ ok: true })
  await settle()
  const done = (await h.api.loginStatus({ id: again.login.id })).login
  assert.equal(done.state, 'authorized')
  const accounts = byId(done.inventory, 'claude').accounts
  const added = accounts.find((account) => account.accountId === done.accountId)
  assert.deepEqual([added.label, added.email, added.plan, added.origin, added.auth, added.quotaSource], ['副号', 'second@example.com', 'max', 'managed', 'oauth', 'live'])
  assert.ok(h.calls.includes('claude:quota:' + slot2))
  // 同一家再发起「新增」会先取消上一次；被取消的那次，它的空目录被删掉。
  await settle()
  await assert.rejects(stat(slot), { code: 'ENOENT' })
  assert.equal((await h.api.loginStatus({ id: started.login.id })).login.state, 'cancelled')
  // 状态文件里没有任何秘密，只有目录与登录方式。
  await h.state.flush()
  const saved = JSON.parse(await readFile(join(h.dir, 'accounts.json'), 'utf8')).accounts.find((account) => account.accountId === done.accountId)
  assert.deepEqual(saved.source, { kind: 'runtime-slot', slot: slot2, auth: 'oauth', managed: true })

  // 移除面板加的账号：连目录一起删。
  await h.api.accountAction('remove', { accountId: done.accountId })
  await assert.rejects(stat(slot2), { code: 'ENOENT' })
})

test('面板登录：官方工具说失败就原话交回；说成功但随后仍说没登录也算失败；都不留下账号和目录', async (t) => {
  const fake = fakeLogin()
  let quota = async () => { throw Object.assign(new Error('Claude Code 尚未登录'), { code: 'QUOTA_AUTH_REQUIRED' }) }
  const h = await harness(t, { runtime: { claude: { id: 'claude', kind: 'runtime', capabilities: { quota: 'live' }, discoverSlots: async () => [], loginCommand: () => ({ command: 'x', note: 'n' }), login: fake.login, quota: (slot) => quota(slot) } } })
  const failed = await h.api.loginStart({ provider: 'claude' })
  await settle()
  const slot = fake.last().slot
  fake.finish({ ok: false, state: 'failed', message: 'Invalid authorization code' })
  await settle()
  assert.deepEqual([(await h.api.loginStatus({ id: failed.login.id })).login.state, (await h.api.loginStatus({ id: failed.login.id })).login.message], ['failed', 'Invalid authorization code'])
  await assert.rejects(stat(slot), { code: 'ENOENT' })

  const lied = await h.api.loginStart({ provider: 'claude' })
  await settle()
  const slot2 = fake.last().slot
  fake.finish({ ok: true })
  await settle()
  const status = (await h.api.loginStatus({ id: lied.login.id })).login
  assert.equal(status.state, 'failed')
  assert.match(status.message, /仍然说没有登录/)
  assert.equal(byId(await h.api.inventory(), 'claude').accounts.length, 0)
  await assert.rejects(stat(slot2), { code: 'ENOENT' })

  // 读得到账号、只是额度读不了（长期 token 就是这样）：登录算成功。
  quota = async () => { throw Object.assign(new Error('这个登录没有套餐额度可读'), { code: 'QUOTA_UNAVAILABLE' }) }
  const ok = await h.api.loginStart({ provider: 'claude' })
  await settle()
  fake.finish({ ok: true })
  await settle()
  const authorized = (await h.api.loginStatus({ id: ok.login.id })).login
  assert.equal(authorized.state, 'authorized')
  const account = byId(authorized.inventory, 'claude').accounts[0]
  assert.equal(account.quotaError, '这个登录没有套餐额度可读')
  assert.equal(account.needsLogin, false)
})

test('面板登录：长期 token 只在宿主有终端时提供；token 进凭据库，状态里只有引用名；读取时现取', async (t) => {
  const fake = fakeLogin()
  const tokens = []
  const h = await harness(t, {
    spawnTerminal: async () => ({}),
    runtime: { claude: { id: 'claude', kind: 'runtime', capabilities: { quota: 'live' }, discoverSlots: async () => ['default'], loginCommand: () => ({ command: 'x', note: 'n' }), login: fake.login, quota: async (slot, options) => { tokens.push(options.oauthToken); if (options.oauthToken) throw Object.assign(new Error('这个登录没有套餐额度可读'), { code: 'QUOTA_UNAVAILABLE' }); return { windows: [{ kind: '5h', usedPercent: 1 }] } } } },
  })
  const inventory = await h.api.inventory()
  assert.deepEqual(byId(inventory, 'claude').login.methods.map((m) => m.id), ['oauth', 'token'])
  // 缺省账号重新登录时不给长期 token（那会让两种登录混在一个目录里）。
  const defaultId = accountIdFor('claude', 'slot:default')
  await assert.rejects(h.api.loginStart({ accountId: defaultId, method: 'token' }), { code: 'BAD_REQUEST' })

  const started = await h.api.loginStart({ provider: 'claude', method: 'token' })
  await settle()
  assert.equal(fake.last().terminal, 'function')
  fake.finish({ ok: true, secret: 'sk-ant-oat01-' + 'x'.repeat(40) })
  await settle()
  const done = (await h.api.loginStatus({ id: started.login.id })).login
  assert.equal(done.state, 'authorized')
  // 返回给面板的东西里没有 token。
  assert.ok(!JSON.stringify(done).includes('sk-ant-oat01'))
  const ref = h.calls.find((call) => call.startsWith('credentials.set:FORGE_SUBSCRIPTION_CLAUDE_TOKEN_')).slice('credentials.set:'.length)
  assert.match(ref, /^[A-Za-z_][A-Za-z0-9_]*$/)
  assert.equal(h.secrets[ref], 'sk-ant-oat01-' + 'x'.repeat(40))
  assert.equal(tokens.at(-1), h.secrets[ref])
  await h.state.flush()
  const text = await readFile(join(h.dir, 'accounts.json'), 'utf8')
  assert.ok(!text.includes('sk-ant-oat01'))
  assert.equal(JSON.parse(text).accounts.find((account) => account.accountId === done.accountId).source.tokenRef, ref)
  const account = byId(done.inventory, 'claude').accounts.find((entry) => entry.accountId === done.accountId)
  assert.deepEqual([account.auth, account.origin], ['token', 'managed'])
  // token 账号重新登录只能再用 token。
  await assert.rejects(h.api.loginStart({ accountId: done.accountId, method: 'oauth' }), { code: 'BAD_REQUEST' })
  // 移除：token 也从凭据库里删掉。
  await h.api.accountAction('remove', { accountId: done.accountId })
  assert.equal(h.secrets[ref], undefined)
})

test('面板登录：key 型供应商不走登录流程；relogin 动作就是发起登录', async (t) => {
  const fake = fakeLogin()
  const h = await harness(t, { runtime: { claude: { id: 'claude', kind: 'runtime', capabilities: { quota: 'live' }, discoverSlots: async () => ['default'], loginCommand: () => ({ command: 'x', note: 'n' }), login: fake.login, quota: async () => ({ windows: [{ kind: '5h', usedPercent: 1 }] }) } } })
  await h.api.inventory()
  await assert.rejects(h.api.loginStart({ provider: 'deepseek' }), { code: 'ACTION_UNSUPPORTED' })
  await assert.rejects(h.api.loginStart({ accountId: accountIdFor('deepseek', 'ref:DEEPSEEK_API_KEY') }), { code: 'ACTION_UNSUPPORTED' })
  await assert.rejects(h.api.loginStart({ provider: 'claude', method: 'nope' }), { code: 'BAD_REQUEST' })
  const defaultId = accountIdFor('claude', 'slot:default')
  const relogin = await h.api.accountAction('relogin', { accountId: defaultId })
  assert.equal(relogin.login.accountId, defaultId)
  await settle()
  // 缺省账号重新登录用官方工具的缺省目录，不新建目录。
  assert.equal(fake.last().slot, 'default')
  const cancelled = await h.api.loginCancel({ id: relogin.login.id })
  assert.equal(cancelled.login.state, 'cancelled')
  assert.ok(fake.log.includes('cancel'))
  await assert.rejects(async () => h.api.loginStatus({ id: 'lg_missing' }), { code: 'NOT_FOUND' })
})

test('API key：面板里填的 key 进 DSH 凭据库并读一次确认；被拒绝的新 key 撤掉；没有空位或凭据库只读时如实拒绝', async (t) => {
  const h = await harness(t, { secrets: { KIMI_CODING_API_KEY: undefined, DEEPSEEK_API_KEY: undefined } })
  delete h.secrets.KIMI_CODING_API_KEY
  delete h.secrets.DEEPSEEK_API_KEY
  const before = await h.api.inventory()
  assert.deepEqual(byId(before, 'kimi').login, { methods: [{ id: 'api-key', label: 'API key', kind: 'api-key' }], canAdd: true })
  assert.equal(byId(before, 'kimi').accounts.length, 0)

  const added = await h.api.credentialsSet({ provider: 'kimi', value: '  sk-kimi-new-key  ' })
  assert.equal(h.secrets.KIMI_CODING_API_KEY, 'sk-kimi-new-key')
  const account = byId(added.inventory, 'kimi').accounts[0]
  assert.deepEqual([account.accountId, account.origin, account.auth, account.quotaSource], [added.accountId, 'credential', 'api-key', 'live'])
  assert.ok(account.actions.includes('set-key'))
  // 返回里没有 key。
  assert.ok(!JSON.stringify(added).includes('sk-kimi-new-key'))
  // kimi 的 key 号池有六个位置：放了一把还能再放（放满之后如实拒绝，见 kimi-pool.test.mjs）。
  assert.equal(byId(added.inventory, 'kimi').login.canAdd, true)
  await assert.rejects(h.api.credentialsSet({ provider: 'kimi', value: 'has space' }), { code: 'BAD_REQUEST' })
  await assert.rejects(h.api.credentialsSet({ provider: 'claude', value: 'sk-whatever-1' }), { code: 'ACTION_UNSUPPORTED' })

  // 这家明确拒绝的新 key：撤掉，不留账号。
  h.upstream['https://api.deepseek.com/user/balance'] = () => Response.json({ error: { message: 'Authentication Fails' } }, { status: 401 })
  await assert.rejects(h.api.credentialsSet({ provider: 'deepseek', value: 'sk-deepseek-bad' }), { code: 'QUOTA_AUTH_REQUIRED' })
  assert.equal(h.secrets.DEEPSEEK_API_KEY, undefined)
  assert.equal(byId(await h.api.inventory(), 'deepseek').accounts.length, 0)

  // 删掉 key。
  const removed = await h.api.credentialsUnset({ accountId: added.accountId })
  assert.equal(h.secrets.KIMI_CODING_API_KEY, undefined)
  assert.equal(byId(removed.inventory, 'kimi').accounts.length, 0)

  const readOnly = await harness(t, { readOnlyCredentials: true })
  assert.deepEqual(byId(await readOnly.api.inventory(), 'kimi').login, { methods: [], canAdd: false })
  await assert.rejects(readOnly.api.credentialsSet({ provider: 'kimi', value: 'sk-kimi-new-key' }), { code: 'ACTION_UNSUPPORTED' })
})

test('自动切换按供应商开关，并且落盘', async (t) => {
  const h = await harness(t)
  const result = await h.api.setAutoSwitch({ provider: 'claude', enabled: false })
  assert.equal(result.inventory.autoSwitch.claude, false)
  // 没设过的是关（主人 2026-12-05：「自动切换默认是关，但是可以打开」）。
  assert.equal(result.inventory.autoSwitch.chatgpt, false)
  const opened = await h.api.setAutoSwitch({ provider: 'chatgpt', enabled: true })
  assert.deepEqual([opened.autoSwitch, opened.inventory.autoSwitch.chatgpt], [true, true])
  await h.state.flush()
  assert.deepEqual(JSON.parse(await readFile(join(h.dir, 'settings.json'), 'utf8')).autoSwitch, { claude: false, chatgpt: true })
  await assert.rejects(h.api.setAutoSwitch({ provider: 'claude', enabled: 'no' }), { code: 'BAD_REQUEST' })
})

test('自动切换的设置：没设过的是关；settings.json 里明写的 true、false 照旧；不是布尔值的当没设过', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-autoswitch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ version: 1, autoSwitch: { grok: true, chatgpt: false, kimi: 'yes' }, disabledModels: {}, limits: {}, allowlist: {}, localModels: {} }) + '\n')
  const state = await openState({ stateDir: dir })
  assert.deepEqual(['grok', 'chatgpt', 'kimi', 'opencode', 'deepseek', 'claude', 'agy'].map((provider) => state.autoSwitch(provider)), [true, false, false, false, false, false, false])
  await state.flush()
})

test('自动切换缺省是关：没设过的每一家在盘点与 describe 里都是关；对外的 acquire 出内容前失败只记冷却、原样抛回，不换号', async (t) => {
  const h = await harness(t, {
    secrets: { OPENCODE_API_KEY: 'sk-oc1', OPENCODE_API_KEY_2: 'sk-oc2' },
    upstream: { 'https://opencode.ai/zen/go/v1/usage': () => Response.json({ usage: { weekly: { percent: 40, status: 'ok' } } }) },
  })
  const inventory = await h.api.inventory()
  assert.deepEqual(inventory.autoSwitch, Object.fromEntries(PROVIDER_IDS.map((id) => [id, false])))
  assert.ok(inventory.providers.every((provider) => provider.autoSwitch === false))
  assert.ok(h.api.describe().providers.every((provider) => provider.autoSwitch === false))
  const binding = await h.api.acquire({ provider: 'opencode', model: 'm', sessionId: 's1' })
  assert.equal(binding.candidates.length, 2)
  // 撞上额度用尽（唯一会换号的那种失败）：关着也不换，额度冷却照记。
  const failed = await h.api.failBeforeOutput(binding.bindingId, { code: 'ACCOUNT_QUOTA', retryAfterMs: 10 * MIN })
  assert.deepEqual([failed.action, failed.suppressed, 'accountId' in failed], ['throw', true, false])
  assert.deepEqual(h.api.cooldowns().map((entry) => [entry.accountId, entry.reason]), [[binding.accountId, 'QUOTA_EXCEEDED']])
  h.api.release(binding.bindingId)
})

test('模型目录：key 型取自 DSH 路由、agy 取自官方 CLI、未接入的如实说明；没有本模块的路由时启停只是登记（每家的 enforcedOn 都是空的，不再有一律写 recorded-only 的 enforcement）', async (t) => {
  const llm = {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }, { id: 'kimi-coding', name: 'Kimi' }, { id: 'anthropic', name: 'Anthropic' }],
    listModels: async (route) => (route === 'deepseek-official' ? [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] : route === 'kimi-coding' ? [] : [{ id: 'should-not-appear' }]),
  }
  const h = await harness(t, { llm })
  // 不先刷新：模型面板首次打开时也要能推导出额度池。
  const models = await h.api.models()
  assert.ok(h.calls.includes('agy:usage:default'))
  assert.equal('enforcement' in models, false)
  for (const provider of models.providers) assert.deepEqual(provider.enforcedOn, [], provider.id)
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

test('选号贯通：按读数选号 → 出内容前额度用尽换号 → 冷却进盘点并落盘 → 重启后仍在', async (t) => {
  const h = await harness(t, {
    secrets: { OPENCODE_API_KEY: 'sk-oc1', OPENCODE_API_KEY_2: 'sk-oc2' },
    upstream: { 'https://opencode.ai/zen/go/v1/usage': () => Response.json({ usage: { weekly: { percent: 40, status: 'ok' } } }) },
  })
  await h.api.refresh()
  // 这家开着自动切换（缺省是关，见上一条）。
  await h.api.setAutoSwitch({ provider: 'opencode', enabled: true })
  const binding = await h.api.acquire({ provider: 'opencode', model: 'm', sessionId: 's1' })
  assert.equal(binding.candidates.length, 2)
  const failed = await h.api.failBeforeOutput(binding.bindingId, { code: 'ACCOUNT_QUOTA', retryAfterMs: 10 * MIN })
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
    accountsDir: join(h.dir, 'accounts'),
  })
  assert.equal((await reopened.api.acquire({ provider: 'opencode', model: 'm', sessionId: 's1' })).accountId, binding.candidates[1])
  const cleared = await reopened.api.clearCooldown({ accountId: binding.candidates[0] })
  assert.equal(cleared.cleared, 1)
})

test('路由：表里的地址与方法；JSON 往返；错误收敛成 { ok:false, error } 与对应状态码', async (t) => {
  const h = await harness(t)
  const table = routeTable(h.api, h.service.panel)
  assert.equal(BASE, '/api/subscription')
  assert.deepEqual(table.map((route) => route.method + ' ' + route.path), [
    'GET /describe', 'GET /inventory', 'POST /refresh',
    'POST /accounts/pin', 'POST /accounts/unpin', 'POST /accounts/rename', 'POST /accounts/disable', 'POST /accounts/enable', 'POST /accounts/relogin', 'POST /accounts/remove',
    'POST /providers/auto-switch', 'POST /cooldown/clear', 'POST /models/policy', 'GET /models', 'POST /models/enable', 'POST /models/disable',
    'POST /models/settings', 'POST /models/mapping', 'POST /models/custom', 'POST /settings/auto-switch', 'GET /usage',
    'POST /login/start', 'POST /login/status', 'POST /login/submit', 'POST /login/cancel', 'POST /credentials/set', 'POST /credentials/unset',
    'POST /pools/current', 'POST /pools/set-current', 'POST /pools/sessions', 'GET /switches', 'GET /bridge/sessions',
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
  // 切号记录：GET 回 { switches }，没有记录是空表，不缓存。
  const switches = await call('/switches', 'GET')
  assert.deepEqual([switches.status, switches.body, switches.cache], [200, { switches: [] }, 'no-store'])
  // 桥的此刻表：桥关着、没有会话是空表，带 scope。
  const sessions = await call('/bridge/sessions', 'GET')
  assert.deepEqual([sessions.status, sessions.body, sessions.cache], [200, { scope: 'this-process', sessions: [] }, 'no-store'])
})

test('key 型解析：各家响应的归一与「结构不对就报错」', () => {
  assert.deepEqual(parseDeepseekBalance({ is_available: true, balance_infos: [{ currency: 'usd', total_balance: 3 }, { currency: 'CNY', total_balance: 'x' }] }), { windows: [], balances: { USD: { total: 3 } } })
  assert.throws(() => parseDeepseekBalance({}), { code: 'QUOTA_UPSTREAM_ERROR' })
  const kimi = parseKimiUsage({ limits: [{ window: { timeUnit: 'TIME_UNIT_MINUTE', duration: 300 }, detail: { limit: '100', used: '25', resetTime: '2026-11-25T14:00:00Z' } }], usage: { limit: 1000, used: 100 } })
  assert.deepEqual(kimi.windows.map((w) => [w.kind, w.usedPercent]), [['5h', 25], ['weekly', 10]])
  assert.throws(() => parseKimiUsage({ usages: {} }), { code: 'QUOTA_UPSTREAM_ERROR' })
  const opencode = parseOpencodeUsage({ usage: { monthly: { percent: 10 }, weekly: { percent: 100, status: 'rate-limited', resetsAt: '2026-12-01T00:00:00Z' }, rolling: { percent: 250 } } })
  assert.deepEqual(opencode.windows.map((w) => [w.kind, w.usedPercent, w.status]), [['5h', 100, null], ['weekly', 100, 'rate-limited'], ['monthly', 10, null]])
  assert.throws(() => parseOpencodeUsage({ usage: {} }), { code: 'QUOTA_UPSTREAM_ERROR' })
  assert.equal(KEY_PROVIDERS.grok.quota, undefined)
})

// Kimi 用量接口的两种写法。下面的响应是照主人 2026-12-02 给的描述（取自第三方项目的问题报告与 Kimi 帮助中心）拼出来的，
// 不是从真实响应里截下来的：字段名与含义以那份描述为准，还没有对过真实响应。
const KIMI_NEW_PLAN = Object.freeze({
  usages: {
    limit_5h: { used_ratio: 0.25, reset_time: '2026-11-25T14:00:00Z' },
    limit_7d: { used_ratio: 0.5, reset_time: '2026-12-01T00:00:00Z' },
    limit_month_total: { used_ratio: 0.3, reset_time: '2026-12-25T00:00:00Z' },
    limit_month_code: { used_ratio: 0.125, reset_time: '2026-12-25T00:00:00Z' },
  },
})
const KIMI_OLD_PLAN = Object.freeze({
  usage: { limit: '1000', used: '100', resetTime: '2026-12-01T00:00:00Z' },
  limits: [{ window: { timeUnit: 'TIME_UNIT_MINUTE', duration: 300 }, detail: { limit: '100', used: '25', resetTime: '2026-11-25T14:00:00Z' } }],
})
/** @param {Array<{ kind: string, scope?: string, usedPercent: number }>} windows */
const kindsOf = (windows) => windows.map((w) => [w.kind, w.scope ?? null, w.usedPercent])

test('Kimi 用量的两种写法：新套餐的 5 小时、7 天与两个月度窗口；旧套餐只有 5 小时与 7 天；混在一起时旧写法只补没报的；没报的不出，认不出就是读不到', () => {
  // 新套餐四样都报：月度总额度不带 scope，code 的月度额度带 scope 'code'。
  assert.deepEqual(parseKimiUsage(KIMI_NEW_PLAN).windows, [
    { kind: '5h', usedPercent: 25, resetsAt: '2026-11-25T14:00:00Z' },
    { kind: 'weekly', usedPercent: 50, resetsAt: '2026-12-01T00:00:00Z' },
    { kind: 'monthly', usedPercent: 30, resetsAt: '2026-12-25T00:00:00Z' },
    { kind: 'monthly', scope: 'code', usedPercent: 12.5, resetsAt: '2026-12-25T00:00:00Z' },
  ])
  // 新会员的规则没有周额度：没有 limit_7d 就没有周窗口（不是 0%，也不是空条）。
  const { limit_7d: _weekly, ...withoutWeekly } = KIMI_NEW_PLAN.usages
  const monthlyOnly = parseKimiUsage({ usages: withoutWeekly }).windows
  assert.deepEqual(kindsOf(monthlyOnly), [['5h', null, 25], ['monthly', null, 30], ['monthly', 'code', 12.5]])
  assert.ok(!monthlyOnly.some((w) => w.kind === 'weekly'))
  // 字段在、但没有数：那一条不出，别的照常。
  const noNumber = parseKimiUsage({ usages: { ...withoutWeekly, limit_month_code: { reset_time: '2026-12-25T00:00:00Z' }, limit_month_total: { used_ratio: null } } }).windows
  assert.deepEqual(kindsOf(noNumber), [['5h', null, 25]])
  // 比例写成字符串的数也认（和旧写法的 limit、used 一样）；写不成数的不认。
  assert.deepEqual(kindsOf(parseKimiUsage({ usages: { limit_5h: { used_ratio: '0.25' }, limit_month_total: { used_ratio: '0.3' }, limit_month_code: { used_ratio: 'n/a' } } }).windows), [['5h', null, 25], ['monthly', null, 30]])
  // 0 是真读数（一点没用），1 是用满：都照出；没给 reset_time 的重置时刻是 null。
  assert.deepEqual(parseKimiUsage({ usages: { limit_5h: { used_ratio: 0 }, limit_month_total: { used_ratio: 1 }, limit_month_code: { used_ratio: '0' } } }).windows, [
    { kind: '5h', usedPercent: 0, resetsAt: null },
    { kind: 'monthly', usedPercent: 100, resetsAt: null },
    { kind: 'monthly', scope: 'code', usedPercent: 0, resetsAt: null },
  ])
  // 旧套餐：5 小时与 7 天（数可以是字符串）；接口不报月度额度，也不推算。
  const old = parseKimiUsage(KIMI_OLD_PLAN).windows
  assert.deepEqual(old, [{ kind: '5h', usedPercent: 25, resetsAt: '2026-11-25T14:00:00Z' }, { kind: 'weekly', usedPercent: 10, resetsAt: '2026-12-01T00:00:00Z' }])
  assert.ok(!old.some((w) => w.kind === 'monthly'))
  // 两种写法混在一个响应里：旧写法补上 usages 没报的那几种窗口（报了的窗口不丢），同一种两边都报了以 usages 为准。
  // 周窗口例外：usages 报出了窗口而没有 limit_7d，就是没有周额度（2026-12-24 起新老套餐都取消了），旧写法的周不拿来补。
  const mixed = { usage: { limit: '100', used: '50' }, limits: [{ window: { timeUnit: 'TIME_UNIT_MINUTE', duration: 300 }, detail: { limit: '100', used: '20' } }] }
  assert.deepEqual(kindsOf(parseKimiUsage({ ...mixed, usages: { limit_month_total: { used_ratio: 0.3 } } }).windows), [['monthly', null, 30], ['5h', null, 20]])
  assert.deepEqual(kindsOf(parseKimiUsage({ usage: mixed.usage, usages: { limit_5h: { used_ratio: 0.1 } } }).windows), [['5h', null, 10]])
  // limits[] 里 10080 分钟（7 天）那一条同样不补；usages 是空的（一个窗口也没报）时整个响应照旧写法认。
  const weekInLimits = { limits: [{ window: { timeUnit: 'TIME_UNIT_MINUTE', duration: 10080 }, detail: { limit: '100', used: '50' } }] }
  assert.deepEqual(kindsOf(parseKimiUsage({ ...weekInLimits, usages: { limit_5h: { used_ratio: 0.1 } } }).windows), [['5h', null, 10]])
  assert.deepEqual(kindsOf(parseKimiUsage({ ...weekInLimits, usages: {} }).windows), [['weekly', null, 50]])
  assert.deepEqual(kindsOf(parseKimiUsage({ usage: mixed.usage, usages: {} }).windows), [['weekly', null, 50]])
  assert.deepEqual(kindsOf(parseKimiUsage({ ...mixed, usages: { limit_5h: { used_ratio: 0.1 }, limit_7d: { used_ratio: 0.9 } } }).windows), [['5h', null, 10], ['weekly', null, 90]])
  // 两种写法都认不出：读不到（服务层把原因记进 lastError，面板写「查不到」），不当成 0。
  for (const payload of [{}, { usages: {} }, { usages: { limit_month_total: {} } }, { usage: null, limits: [] }, { code: 'x', message: 'y' }]) {
    assert.throws(() => parseKimiUsage(payload), { code: 'QUOTA_UPSTREAM_ERROR', message: 'Kimi：用量响应里没有可识别的额度窗口' }, JSON.stringify(payload))
  }
  assert.throws(() => parseKimiUsage(null), { code: 'QUOTA_UPSTREAM_ERROR' })
})

// 省零：Kimi 不写值为 0 的计数字段，用量为 0 时 used 整个省掉，只剩 limit 与 remaining。
// KIMI_LIVE_1203 是 2026-12-03 实读的老套餐原始回答（tests/fixtures/kimi/usages-2026-12-03.json）：
// 身份字段都在 booster_wallet 里，整块去掉了，别的照原样。
const KIMI_LIVE_1203 = Object.freeze(JSON.parse(fixture('kimi/usages-2026-12-03.json')))
const FIVE_HOURS = Object.freeze({ timeUnit: 'TIME_UNIT_MINUTE', duration: 300 })
const NOT_RECOGNIZED = Object.freeze({ code: 'QUOTA_UPSTREAM_ERROR', message: 'Kimi：用量响应里没有可识别的额度窗口' })

test('Kimi 省零 1：12-03 的回答原样读，5 小时 0%、周 3.43%（两种写法都报，以 usages 为准）', () => {
  assert.deepEqual(parseKimiUsage(KIMI_LIVE_1203).windows, [
    { kind: '5h', usedPercent: 0, resetsAt: '2026-12-03T03:59:32Z' },
    { kind: 'weekly', usedPercent: 3.43, resetsAt: '2026-12-04T06:59:33Z' },
  ])
})

test('Kimi 省零 2：同一份去掉 usages，旧写法给出 5 小时 0%（detail 里没有 used，只有 remaining）和周 3%', () => {
  const { usages: _usages, ...oldOnly } = KIMI_LIVE_1203
  assert.deepEqual(parseKimiUsage(oldOnly).windows, [
    { kind: '5h', usedPercent: 0, resetsAt: '2026-12-03T03:59:33.816139Z' },
    { kind: 'weekly', usedPercent: 3, resetsAt: '2026-12-04T06:59:33.816139Z' },
  ])
})

test('Kimi 取消周额度之后（12-25 的样子）：usages 只有 5 小时与两个月度，顶层 usage 的空壳不再带出「周 0%」', () => {
  // 形状照 2026-12-25 主人的号在面板上读到的拼的：周那一条的重置时刻带小数秒，是顶层 usage 的写法，
  // usages 里已经没有 limit_7d；数是拼的，没有拿到原始回答。
  const payload = {
    usage: { limit: '100', remaining: '100', resetTime: '2027-01-01T06:59:33.816139Z' },
    limits: [{ window: FIVE_HOURS, detail: { limit: '100', remaining: '100', resetTime: '2026-12-25T10:59:33.816139Z' } }],
    usages: {
      limit_5h: { used_ratio: 0, reset_time: '2026-12-25T10:59:33Z' },
      limit_month_total: { used_ratio: 0.0001, reset_time: '2027-01-21T00:00:00Z' },
      limit_month_code: { used_ratio: 0.0001, reset_time: '2027-01-21T00:00:00Z' },
    },
  }
  assert.deepEqual(parseKimiUsage(payload).windows, [
    { kind: '5h', usedPercent: 0, resetsAt: '2026-12-25T10:59:33Z' },
    { kind: 'monthly', usedPercent: 0.01, resetsAt: '2027-01-21T00:00:00Z' },
    { kind: 'monthly', scope: 'code', usedPercent: 0.01, resetsAt: '2027-01-21T00:00:00Z' },
  ])
  // 同一份若 usages 还报 limit_7d（上游又报了），照它显示。
  const withWeek = { ...payload, usages: { ...payload.usages, limit_7d: { used_ratio: 0.2, reset_time: '2027-01-01T06:59:33Z' } } }
  assert.deepEqual(kindsOf(parseKimiUsage(withWeek).windows), [['5h', null, 0], ['weekly', null, 20], ['monthly', null, 0.01], ['monthly', 'code', 0.01]])
})

test('Kimi 省零 3：12-05 的样子，顶层 usage 只有 limit、remaining、resetTime，给出周 0%', () => {
  // 形状照 12-05 实读（周用量为 0 时顶层 usage 没有 used）；数是拼的。
  const usage = { limit: '100', remaining: '100', resetTime: '2026-12-11T06:59:33.816139Z' }
  // 旁边有一个照常读得出的 5 小时窗口：周窗口不丢。
  const limits = [{ window: FIVE_HOURS, detail: { limit: '100', used: '1', remaining: '99', resetTime: '2026-12-05T05:59:33.816139Z' } }]
  assert.deepEqual(kindsOf(parseKimiUsage({ usage, limits }).windows), [['5h', null, 1], ['weekly', null, 0]])
  // 只有它一个：也是周 0%，不是读不到。
  assert.deepEqual(parseKimiUsage({ usage }).windows, [{ kind: 'weekly', usedPercent: 0, resetsAt: '2026-12-11T06:59:33.816139Z' }])
})

test('Kimi 省零 4：used 与 remaining 对不上时以 used 为准；remaining 大于 limit 给 0%；写成字符串的数照认', () => {
  /** @param {object} detail */
  const fiveHour = (detail) => kindsOf(parseKimiUsage({ limits: [{ window: FIVE_HOURS, detail }] }).windows)
  assert.deepEqual(fiveHour({ limit: '100', used: '30', remaining: '50' }), [['5h', null, 30]])
  assert.deepEqual(fiveHour({ limit: '100', used: '0', remaining: '40' }), [['5h', null, 0]])
  assert.deepEqual(fiveHour({ limit: 100, remaining: 150 }), [['5h', null, 0]])
  assert.deepEqual(fiveHour({ limit: '200', remaining: '150' }), [['5h', null, 25]])
  assert.deepEqual(fiveHour({ limit: 200, remaining: 150 }), [['5h', null, 25]])
  // 顶层 usage 用同一条规则。
  assert.deepEqual(kindsOf(parseKimiUsage({ usage: { limit: '100', used: '10', remaining: '20' } }).windows), [['weekly', null, 10]])
  assert.deepEqual(kindsOf(parseKimiUsage({ usage: { limit: '100', remaining: '250' } }).windows), [['weekly', null, 0]])
})

test('Kimi 省零 5：只有 limit 的那一条不出；整份只剩这样的条目时报「没有可识别的额度窗口」，不当成 0', () => {
  const limitOnly = { window: FIVE_HOURS, detail: { limit: '100', resetTime: '2026-12-05T05:59:33.816139Z' } }
  assert.deepEqual(kindsOf(parseKimiUsage({ limits: [limitOnly], usage: { limit: '100', remaining: '97' } }).windows), [['weekly', null, 3]])
  for (const payload of [
    { limits: [limitOnly] },
    { usage: { limit: '100' } },
    { limits: [limitOnly], usage: { limit: '100', resetTime: '2026-12-11T06:59:33.816139Z' } },
    { limits: [limitOnly], usage: { limit: '100', remaining: 'n/a' } },
    // limit 缺、或 ≤ 0：查不到（同以前），remaining 在也一样。
    { usage: { remaining: '100' } },
    { usage: { limit: '0', remaining: '0' } },
  ]) {
    assert.throws(() => parseKimiUsage(payload), NOT_RECOGNIZED, JSON.stringify(payload))
  }
})

test('Kimi 省零 6：limits[] 里 7 天那一项（10080 分钟）只有 remaining 时出周窗口，顶层 usage 不再重复补', () => {
  const payload = {
    usage: { limit: '100', used: '50', resetTime: '2026-12-11T06:59:33.816139Z' },
    limits: [{ window: { timeUnit: 'TIME_UNIT_MINUTE', duration: 10080 }, detail: { limit: '100', remaining: '90', resetTime: '2026-12-11T06:59:00Z' } }],
  }
  assert.deepEqual(parseKimiUsage(payload).windows, [{ kind: 'weekly', usedPercent: 10, resetsAt: '2026-12-11T06:59:00Z' }])
})

test('Kimi 用量换了写法：读到的窗口整份换掉，旧写法的窗口不留；汇总按 scope 分开', async (t) => {
  const h = await harness(t, { upstream: { 'https://api.kimi.com/coding/v1/usages': () => Response.json({ usages: { limit_5h: KIMI_NEW_PLAN.usages.limit_5h, limit_month_total: KIMI_NEW_PLAN.usages.limit_month_total, limit_month_code: KIMI_NEW_PLAN.usages.limit_month_code } }) } })
  const first = byId((await h.api.refresh({ provider: 'kimi' })).inventory, 'kimi')
  assert.deepEqual(first.accounts[0].windows.map((w) => [w.kind, w.usedPercent, w.scope ?? null]), [['5h', 25, null], ['monthly', 30, null], ['monthly', 12.5, 'code']])
  assert.deepEqual(first.aggregate.windows.map((w) => [w.kind, w.remainingPercent, w.scope]), [['5h', 75, null], ['monthly', 70, null], ['monthly', 87.5, 'code']])
  // 换成旧套餐的写法：周窗口回来，月度窗口不再出现（不拿上一次的旧窗口凑）。
  h.upstream['https://api.kimi.com/coding/v1/usages'] = () => Response.json(KIMI_OLD_PLAN)
  const second = byId((await h.api.refresh({ provider: 'kimi' })).inventory, 'kimi')
  assert.deepEqual(second.accounts[0].windows.map((w) => [w.kind, w.usedPercent, w.scope ?? null]), [['5h', 25, null], ['weekly', 10, null]])
  assert.deepEqual(second.aggregate.windows.map((w) => w.kind), ['5h', 'weekly'])
})

test('DeepSeek 只有 API key 账号：没有 DSH 自己登录的那一行，那一行以前的 id 就是不认识的账号', async (t) => {
  const h = await harness(t)
  // 服务交出的东西里没有 DSH 账号那一份（keyPools 是 Kimi key 池给它自己的路由用的，runtimePools 是桥的号池，bridge 是桥另要的几样，都只在进程内；panel 只给面板路由；seam 是进程内服务用的接缝，recheck 给测试拨钟用）。
  assert.deepEqual(Object.keys(h.service).sort(), ['api', 'bridge', 'close', 'keyPools', 'native', 'panel', 'recheck', 'runtimePools', 'seam'])
  const deepseek = byId(await h.api.inventory(), 'deepseek')
  assert.deepEqual(deepseek.accounts.map((account) => [account.origin, account.auth, account.label]), [['credential', 'api-key', 'DEEPSEEK_API_KEY']])
  assert.deepEqual(deepseek.login.methods, [{ id: 'api-key', label: 'API key', kind: 'api-key' }])
  await assert.rejects(h.api.refresh({ provider: 'deepseek', accountId: '7048b184f128' }), { code: 'UNKNOWN_ACCOUNT', message: '没有这个账号：7048b184f128' })
  await assert.rejects(h.api.accountAction('pin', { provider: 'deepseek', accountId: '7048b184f128' }), { code: 'UNKNOWN_ACCOUNT' })
})

test('配置：缺省值、校验、拒绝不认识的键；状态目录解析', () => {
  const ok = normalizeConfig({ requestTimeoutMs: 5000, commands: { agy: '/opt/agy' } })
  assert.equal(ok.value.requestTimeoutMs, 5000)
  assert.equal(ok.value.commands.agy, '/opt/agy')
  assert.equal(ok.value.commands.claude, 'claude')
  // ChatGPT 不再经官方 codex、Kimi 只用 API key：命令表里没有 codex、kimi；配置里还写着 codex 就明确报出来，而不是悄悄忽略。
  assert.deepEqual(Object.keys(normalizeConfig({}).value.commands).sort(), ['agy', 'claude'])
  const codex = normalizeConfig({ commands: { codex: '/opt/codex' } })
  assert.deepEqual(codex.issues.map((issue) => issue.path), [['commands', 'codex']])
  assert.match(codex.issues[0].message, /不再使用/)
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
