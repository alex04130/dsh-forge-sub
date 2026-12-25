// Kimi 与 Grok：Kimi 只有 API key（没有官方登录）；Grok 是「一家既有 API key 账号又有登录账号」，看服务层在这时的行为。
// Grok 是插件原生接入（见 tests/grok-adapter.test.mjs），这里只用一个假的 secret 型供应商看服务层：登录结果进凭据库、账号登记里只有引用名。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntimeProviders } from '../providers/runtime/index.js'
import { createService } from '../host/service.js'
import { normalizeConfig } from '../host/config.js'
import { KEY_PROVIDERS } from '../providers/key/index.js'
import { openState } from '../store/state.js'
import { accountIdFor } from '../core/ids.js'
import { NO_CLAUDE_SDK, NO_RUNTIME_COMMANDS, isolateRuntimes } from './kimi-harness.mjs'

test('供应商表：Kimi 没有官方登录（只用 API key）；grok 是原生接入，不要 CLI、没有目录', async () => {
  const { kimi, grok } = createRuntimeProviders({ commands: NO_RUNTIME_COMMANDS, loadClaudeSdk: NO_CLAUDE_SDK })
  assert.equal(kimi, undefined)
  // 配置里还写着 kimi 命令或 Kimi 登录的地区：明确报出来，而不是悄悄忽略。
  const command = normalizeConfig({ commands: { kimi: '/opt/kimi' } }).issues
  assert.deepEqual(command.map((issue) => issue.path), [['commands', 'kimi']])
  assert.match(command[0].message, /不再使用/)
  const region = normalizeConfig({ kimiRegion: 'global' }).issues
  assert.deepEqual(region.map((issue) => issue.path), [['kimiRegion']])
  assert.match(region[0].message, /不再使用/)
  assert.equal(grok.storage, 'secret')
  assert.equal(await grok.login.ready(), true)
  assert.deepEqual(grok.login.methods, [{ id: 'device', label: '登录' }])
  assert.deepEqual(await grok.discoverSlots(), [])
  assert.equal(grok.loginCommand, undefined)
  // 没有交来凭据读写口：说明需要登录，不发任何请求。
  await assert.rejects(grok.quota('a1b2', { timeoutMs: 500 }), { code: 'QUOTA_AUTH_REQUIRED' })
  // 配置里还写着 grok 命令：明确报出来，而不是悄悄忽略。
  assert.match(normalizeConfig({ commands: { grok: '/opt/grok' } }).issues[0].message, /不再使用/)
})

/** 一个只关心 kimi / grok 的小服务。experimental：grok 的登录声明为实验性（看服务层怎么排、怎么标）。 */
async function service(t, { ready = true, experimental = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-kg-'))
  const state = await openState({ stateDir: dir })
  t.after(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); await state.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })
  const secrets = { KIMI_CODING_API_KEY: 'sk-kimi', XAI_API_KEY: 'xai-key' }
  const reads = []
  const forgotten = []
  let finish = () => {}
  let starts = 0
  const flow = (label) => ({
    ...(experimental ? { experimental: true } : {}),
    ready: async () => ready,
    methods: [{ id: 'device', label }],
    start: async () => { starts++; return { done: new Promise((resolve) => { finish = resolve }), cancel: () => finish({ ok: false, state: 'cancelled', message: '已取消' }) } },
  })
  const created = createService({
    state,
    keyProviders: KEY_PROVIDERS,
    runtimeProviders: {
      // secret 型：没有目录，登录结果整份进凭据库；读额度时交来绑定到那一条的读写口。
      grok: {
        id: 'grok', kind: 'runtime', storage: 'secret', capabilities: { quota: 'live' }, discoverSlots: async () => [], login: flow('登录'),
        quota: async (slot, options) => {
          reads.push({ slot, stored: await options.accessor.read(), accountKey: options.accountKey })
          await options.accessor.write('{"bundle":"rotated-secret-value"}')
          return { windows: [{ kind: 'weekly', usedPercent: 25 }], account: { email: 'me@example.com', plan: 'SuperGrok' } }
        },
        forget: (accountKey) => forgotten.push(accountKey),
      },
    },
    credentials: () => ({ resolve: async (ref) => (secrets[ref] === undefined ? undefined : { value: secrets[ref] }), set: async (ref, value) => { secrets[ref] = value }, unset: async (ref) => { delete secrets[ref] } }),
    accountsDir: join(dir, 'accounts'),
    llm: () => undefined,
    fetch: async (url) => (String(url).includes('kimi') ? Response.json({ usages: { limit_5h: { used_ratio: 0.25 } } }) : Response.json({}, { status: 404 })),
    config: normalizeConfig({}).value,
  })
  return { dir, state, secrets, forgotten, api: created.api, native: created.native, reads, finish: (result) => finish(result), starts: () => starts }
}
const byId = (inventory, id) => inventory.providers.find((provider) => provider.id === id)
/**
 * 等到 check() 为真：每 5 ms 看一次，最多 5 秒。不用固定的等待（原来是 15 ms），负载下登录驱动起得慢、收尾慢也不偶发失败。
 * @param {() => boolean | Promise<boolean>} check
 * @param {string} what
 */
async function until(check, what) {
  const deadline = Date.now() + 5_000
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail('等了 5 秒还没有：' + what)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
/** 第 count 次登录的驱动起来了（h.finish 指向它）。 */
const driverUp = (h, count) => until(() => h.starts() === count, '第 ' + count + ' 次登录的驱动起来')
/** 这次登录收尾了（host/login.js 的四种结局之一）。 */
const loginEnded = (h, id) => until(async () => ['authorized', 'failed', 'cancelled', 'expired'].includes((await h.api.loginStatus({ id })).login.state), '登录 ' + id + ' 收尾')

test('一家两种账号：grok 先给登录、再给 API key；kimi 只有 API key；各自的账号按各自的办法读', async (t) => {
  const h = await service(t)
  const first = await h.api.inventory()
  // 每种方式带上种类（面板按它写按钮名）。grok 的条目没写种类，按 id 认。
  assert.deepEqual(byId(first, 'kimi').login.methods, [{ id: 'api-key', label: 'API key', kind: 'api-key' }])
  assert.deepEqual(byId(first, 'grok').login.methods, [{ id: 'device', label: '登录', kind: 'device' }, { id: 'api-key', label: 'API key', kind: 'api-key' }])
  // kimi 的 key 号池有六个位置，只占了一个：还能再加 key；没有登录流程可走。
  assert.equal(byId(first, 'kimi').login.canAdd, true)
  assert.deepEqual(byId(first, 'kimi').accounts.map((account) => [account.origin, account.auth]), [['credential', 'api-key']])
  await assert.rejects(h.api.loginStart({ provider: 'kimi' }), { code: 'ACTION_UNSUPPORTED' })
  // xAI 的 key 没有可查额度的官方接口：这个账号没有「刷新」，原因如实给出；它不妨碍这家别的账号去读。
  const keyAccount = byId(first, 'grok').accounts[0]
  assert.deepEqual([keyAccount.origin, keyAccount.auth, keyAccount.actions.includes('refresh'), keyAccount.quotaErrorCode], ['credential', 'api-key', false, 'not-queryable'])
  await assert.rejects(h.api.loginStart({ provider: 'grok', method: 'api-key' }), { code: 'BAD_REQUEST' })

  const started = await h.api.loginStart({ provider: 'grok' })
  await driverUp(h, 1)
  // secret 型的登录必须给出凭据；没给就算失败，不留下账号。
  h.finish({ ok: true })
  await loginEnded(h, started.login.id)
  assert.equal((await h.api.loginStatus({ id: started.login.id })).login.state, 'failed')
  assert.equal(byId(await h.api.inventory(), 'grok').accounts.length, 1)

  const again = await h.api.loginStart({ provider: 'grok' })
  await driverUp(h, 2)
  h.finish({ ok: true, secret: '{"bundle":"login-secret-value"}', account: { email: 'me@example.com' } })
  await loginEnded(h, again.login.id)
  const done = (await h.api.loginStatus({ id: again.login.id })).login
  assert.equal(done.state, 'authorized')
  const accounts = byId(done.inventory, 'grok').accounts
  assert.equal(accounts.length, 2)
  const added = accounts.find((account) => account.accountId === done.accountId)
  assert.deepEqual([added.origin, added.auth, added.email, added.plan, added.quotaSource, added.actions.includes('refresh'), added.actions.includes('relogin')], ['managed', 'device', 'me@example.com', 'SuperGrok', 'live', true, true])
  // 登录结果只在凭据库里，引用名带插件前缀；读额度时供应商经读写口读到它、并把轮换出的新凭据写回同一条。
  await h.state.flush()
  const record = JSON.parse(await readFile(join(h.dir, 'accounts.json'), 'utf8')).accounts.find((account) => account.accountId === done.accountId)
  assert.match(record.source.tokenRef, /^FORGE_SUBSCRIPTION_GROK_[0-9A-F]{12}$/)
  assert.deepEqual(Object.keys(record.source).sort(), ['auth', 'kind', 'managed', 'slot', 'tokenRef'])
  const grokReads = h.reads.filter((entry) => entry.accountKey !== undefined)
  assert.deepEqual(grokReads, [{ slot: record.source.slot, stored: '{"bundle":"login-secret-value"}', accountKey: done.accountId }])
  assert.equal(h.secrets[record.source.tokenRef], '{"bundle":"rotated-secret-value"}')
  assert.deepEqual(h.forgotten, [done.accountId])
  for (const file of await readdir(h.dir)) {
    if (!file.endsWith('.json')) continue
    const text = await readFile(join(h.dir, file), 'utf8')
    assert.ok(!text.includes('secret-value'), file + ' 里出现了凭据')
  }
  assert.ok(!JSON.stringify(done).includes('secret-value'))
  // 进程内的读写口：只给 secret 型的账号。
  assert.equal(await h.native.accessor('grok', done.accountId).read(), '{"bundle":"rotated-secret-value"}')
  assert.equal(h.native.accessor('grok', accountIdFor('grok', 'ref:XAI_API_KEY')), undefined)
  assert.deepEqual(h.native.accounts('grok').map((account) => account.accountId), [done.accountId])
  // key 账号重新登录走不了登录流程，只能换 key。
  await assert.rejects(h.api.loginStart({ accountId: accountIdFor('grok', 'ref:XAI_API_KEY') }), { code: 'ACTION_UNSUPPORTED' })
  assert.ok(keyAccount.actions.includes('set-key'))
  // 整家刷新：只读得了的那个账号被读，另一个被如实跳过。
  const refreshed = await h.api.refresh({ provider: 'grok' })
  assert.deepEqual([refreshed.refreshed.length, refreshed.skipped.length], [1, 1])
  // 重新登录覆盖同一条；移除连同凭据库里那一条一起删掉。
  const relogin = await h.api.loginStart({ accountId: done.accountId })
  await driverUp(h, 3)
  h.finish({ ok: true, secret: '{"bundle":"second-login-value"}' })
  await loginEnded(h, relogin.login.id)
  assert.equal((await h.api.loginStatus({ id: relogin.login.id })).login.state, 'authorized')
  assert.equal(h.secrets[record.source.tokenRef], '{"bundle":"rotated-secret-value"}')
  assert.equal(Object.keys(h.secrets).filter((ref) => ref.startsWith('FORGE_SUBSCRIPTION_GROK_')).length, 1)
  await h.api.accountAction('remove', { accountId: done.accountId })
  assert.equal(h.secrets[record.source.tokenRef], undefined)
  assert.deepEqual(h.forgotten, [done.accountId, done.accountId, done.accountId])
  assert.equal(h.native.accessor('grok', done.accountId), undefined)
})

test('声明为实验性的登录：排在 API key 后面，每种方式都带 experimental（眼下没有哪一家这样声明，契约留着这个标记）', async (t) => {
  const h = await service(t, { experimental: true })
  const inventory = await h.api.inventory()
  assert.deepEqual(byId(inventory, 'grok').login.methods, [{ id: 'api-key', label: 'API key', kind: 'api-key' }, { id: 'device', label: '登录', kind: 'device', experimental: true }])
  assert.deepEqual(byId(inventory, 'kimi').login.methods, [{ id: 'api-key', label: 'API key', kind: 'api-key' }])
})

test('官方 CLI 没装：不提供它的登录方式，发起时说明原因；API key 照常可用', async (t) => {
  const h = await service(t, { ready: false })
  const inventory = await h.api.inventory()
  assert.deepEqual(byId(inventory, 'kimi').login.methods, [{ id: 'api-key', label: 'API key', kind: 'api-key' }])
  assert.deepEqual(byId(inventory, 'grok').login.methods, [{ id: 'api-key', label: 'API key', kind: 'api-key' }])
  await assert.rejects(h.api.loginStart({ provider: 'grok' }), { code: 'ACTION_UNSUPPORTED', message: '这台机器上没有装这家的官方 CLI' })
})

/**
 * 用一个假的 ctx 装上插件入口，等它起来（setAutoSwitch 回的是只读快照：不发现、不起任何官方 CLI）。
 * @param {string} dir 状态目录
 * @param {{ agy: string, claude: string }} commands 官方 runtime 的命令：给 isolateRuntimes 回的那一份（指到不存在的路径）
 */
async function loadPlugin(dir, commands) {
  const { apply } = await import('../plugin.js')
  const logged = []
  const disposers = []
  const services = {}
  const ctx = {
    logger: () => ({ info: (...args) => logged.push(['info', ...args]), warn: (...args) => logged.push(['warn', ...args]) }),
    get: (name) => services[name],
    provide: (name, value) => { services[name] = value },
    effect: (fn) => { disposers.push(fn()) },
    emit: () => {},
    on: () => () => {},
    inject: (deps, callback) => { if (deps.every((name) => services[name] !== undefined)) callback({ ...ctx, ...services }) },
  }
  apply(ctx, { stateDir: dir, commands })
  const { inventory } = await services.forgeSubscription.setAutoSwitch({ provider: 'kimi', enabled: true })
  return {
    inventory,
    /** 记下的日志：[级别, 原文]。 */
    logged: () => logged.map(([level, message]) => [level, String(message)]),
    unload: async () => { for (const dispose of disposers.reverse()) await dispose?.() },
  }
}

const KIMI_KEY_RECORD = Object.freeze({ provider: 'kimi', accountId: accountIdFor('kimi', 'ref:KIMI_CODING_API_KEY'), identity: 'ref:KIMI_CODING_API_KEY', label: 'KIMI_CODING_API_KEY', enabled: true, pinned: false, multiplier: 1, source: Object.freeze({ kind: 'credential-ref', ref: 'KIMI_CODING_API_KEY' }), createdAt: 1 })

test('插件入口：加载时拿掉以前经官方 Kimi Code CLI 登录的 Kimi 账号和插件为它建的目录，记一行日志；Kimi 只剩 API key 账号；不发网络请求', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-plugin-kimi-'))
  const attempted = []
  const guard = globalThis.fetch
  globalThis.fetch = async (url) => { attempted.push(String(url)); throw new TypeError('测试里不许联网') }
  // 不起这台机器上主人的官方 CLI：HOME、CLAUDE_CONFIG_DIR 指到临时目录，命令指到不存在的路径（同 kimi-plugin.test.mjs）
  const isolated = isolateRuntimes(dir)
  t.after(() => { globalThis.fetch = guard; isolated.restore(); return rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })
  const home = join(dir, 'accounts', 'kimi', 'abcd1234')
  await mkdir(home, { recursive: true })
  await writeFile(join(home, 'config.toml'), 'region = "x"\n')
  const key = { ...KIMI_KEY_RECORD }
  const login = { provider: 'kimi', accountId: 'bbbbbbbbbbbb', identity: 'slot:' + home, label: 'Kimi 2', enabled: true, pinned: true, multiplier: 1, source: { kind: 'runtime-slot', slot: home, auth: 'device', managed: true }, createdAt: 2 }
  await writeFile(join(dir, 'accounts.json'), JSON.stringify({ version: 1, accounts: [key, login], removed: [] }, null, 2) + '\n')
  const plugin = await loadPlugin(dir, isolated.commands)
  const kimi = byId(plugin.inventory, 'kimi')
  assert.deepEqual(kimi.accounts.map((account) => [account.accountId, account.origin, account.auth]), [[key.accountId, 'credential', 'api-key']])
  await assert.rejects(readdir(home), { code: 'ENOENT' })
  assert.deepEqual(await readdir(join(dir, 'accounts', 'kimi')), [])
  assert.deepEqual(plugin.logged(), [['info', 'forge-subscription: Kimi 只用 API key，清理以前经官方 Kimi Code CLI 登录留下的账号与目录：拿掉 1 个账号及其读数、冷却与会话游标，删掉 accounts/kimi/ 下的目录 1 个']])
  await plugin.unload()
  // key 记录只多了一样：它是 Kimi key 池里唯一的一把 key，加载时被置顶为当前（kimi-pool.test.mjs 测这一步本身）。
  const written = JSON.parse(await readFile(join(dir, 'accounts.json'), 'utf8'))
  assert.deepEqual(written.accounts, [{ ...key, pinned: true }])
  assert.deepEqual(written.switches.map(({ at: _at, ...entry }) => entry), [{ by: 'auto', provider: 'kimi', pool: 'key', from: null, to: key.accountId, reason: 'only-key' }])
  assert.deepEqual(attempted, [])
})

test('插件入口：accounts/kimi/ 下的目录删不掉时记一条告警（带路径与原因）；下次加载再删，删掉之后再加载什么也不记', { skip: process.getuid?.() === 0 ? '以 root 运行时只读目录挡不住删除' : false }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-plugin-kimi-fail-'))
  const parent = join(dir, 'accounts', 'kimi')
  const attempted = []
  const guard = globalThis.fetch
  globalThis.fetch = async (url) => { attempted.push(String(url)); throw new TypeError('测试里不许联网') }
  const isolated = isolateRuntimes(dir)
  t.after(async () => { globalThis.fetch = guard; isolated.restore(); await chmod(parent, 0o755).catch(() => {}); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })
  // 写完账号登记、还没删目录时进程被杀留下的样子：记录已经没了，目录（里面是官方 CLI 的登录令牌）还在。
  const home = join(parent, 'abcd1234')
  await mkdir(join(home, 'credentials'), { recursive: true })
  await writeFile(join(home, 'credentials', 'kimi-code.json'), '{}\n')
  await writeFile(join(dir, 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ ...KIMI_KEY_RECORD }], removed: [] }, null, 2) + '\n')
  const accountsText = await readFile(join(dir, 'accounts.json'), 'utf8')
  // 父目录只读：目录里的东西删得掉，目录本身从 accounts/kimi 里拿不掉。
  await chmod(parent, 0o555)
  const first = await loadPlugin(dir, isolated.commands)
  assert.deepEqual(first.logged(), [['warn', 'forge-subscription: Kimi 只用 API key，清理以前经官方 Kimi Code CLI 登录留下的账号与目录：有 1 个没删掉（下次加载再删）：' + home + '：EACCES']])
  await first.unload()
  assert.deepEqual(await readdir(parent), ['abcd1234'])
  // 没有要拿掉的记录：清理这一步不碰账号登记。登记里只多了加载时给 Kimi 唯一的一把 key 的置顶与它那条切号记录（kimi-pool.test.mjs）。
  const pinnedText = await readFile(join(dir, 'accounts.json'), 'utf8')
  const pinned = JSON.parse(pinnedText)
  assert.deepEqual(pinned.accounts, JSON.parse(accountsText).accounts.map((account) => ({ ...account, pinned: true })))
  assert.deepEqual(pinned.switches.map(({ at: _at, ...entry }) => entry), [{ by: 'auto', provider: 'kimi', pool: 'key', from: null, to: KIMI_KEY_RECORD.accountId, reason: 'only-key' }])
  await chmod(parent, 0o755)
  const second = await loadPlugin(dir, isolated.commands)
  assert.deepEqual(second.logged(), [['info', 'forge-subscription: Kimi 只用 API key，清理以前经官方 Kimi Code CLI 登录留下的账号与目录：删掉 accounts/kimi/ 下的目录 1 个']])
  await second.unload()
  assert.deepEqual(await readdir(parent), [])
  const third = await loadPlugin(dir, isolated.commands)
  assert.deepEqual(third.logged(), [])
  await third.unload()
  // 之后的加载不再写账号登记。
  assert.equal(await readFile(join(dir, 'accounts.json'), 'utf8'), pinnedText)
  assert.deepEqual(attempted, [])
})
