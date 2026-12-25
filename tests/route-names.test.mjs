// 路由在 DSH 模型选择器里的名字（主人 2026-12-05：「forge-kimi 在模型选择器里的名字，就叫做forge-kimi。模型系列就做forge-xxx」）：
// 本模块的每条路由都叫 forge-<系列>，规则只在 core/ids.js 的 routeDisplayName 一处。路由 id 不变；面板上的池名、页名也不变。
// 订阅桥的 forge-claude（B11）：bridge.claude.enabled 开着才登记（缺省关时没有），SDK 载不到也照样登记、不列模型、写明原因；
// 起插件入口时开着桥一律交假的 SDK 加载器（守门的规矩 2a），这里从不载入官方 SDK、不起任何 claude 进程。
// 孤儿防护的接线那一条起一个假 CLI（node 空等 0.3 s 自己退出）与插件的看守进程，收尾时杀掉还在的。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BridgeRegistry } from '../bridge/registry.js'
import { MANIFESTS_OFF_ENV, manifestsOffWarning } from '../bridge/drivers/claude.js'
import { ScriptedDriver } from './fakes/scripted-driver.js'
import { FAKE_CALL_TOOL, FAKE_LIST_TOOLS, FakeMcpServer } from './fakes/scripted-claude-sdk.js'
import { POOLS, accountIdFor, poolInfo, routeDisplayName, ROUTE_SERIES } from '../core/ids.js'
import { GROK_ROUTE, GROK_ROUTE_NAME } from '../providers/grok/index.js'
import { CODEX_ROUTE, CODEX_ROUTE_NAME } from '../providers/chatgpt/index.js'
import { isolateRuntimes, NO_CLAUDE_SDK, runtimeAccountsOf } from './kimi-harness.mjs'

const FORM = /^forge-[a-z][a-z0-9]*$/

test('routeDisplayName：forge-<系列>；Grok 叫 forge-grok，ChatGPT 叫 forge-chatgpt，Kimi 叫 forge-kimi；路由 id 不跟着改；认不出的路由不猜', () => {
  assert.equal(routeDisplayName('forge-grok'), 'forge-grok')
  assert.equal(routeDisplayName('forge-chatgpt-codex'), 'forge-chatgpt')
  assert.equal(routeDisplayName('forge-kimi'), 'forge-kimi')
  for (const [route, series] of Object.entries(ROUTE_SERIES)) assert.equal(routeDisplayName(route), 'forge-' + series, route)
  for (const route of Object.keys(ROUTE_SERIES)) assert.match(routeDisplayName(route), FORM, route)
  // 本模块的每条路由（Grok 的、每个池的）都有系列。
  for (const pools of Object.values(POOLS)) for (const info of Object.values(pools)) assert.match(routeDisplayName(info.route), FORM, info.route)
  assert.deepEqual([GROK_ROUTE, CODEX_ROUTE, poolInfo('kimi', 'key')?.route, poolInfo('opencode', 'key')?.route], ['forge-grok', 'forge-chatgpt-codex', 'forge-kimi', 'forge-opencode'])
  assert.deepEqual([GROK_ROUTE_NAME, CODEX_ROUTE_NAME], ['forge-grok', 'forge-chatgpt'])
  for (const route of ['kimi-coding', 'forge-deepseek', '', undefined]) assert.throws(() => routeDisplayName(route), TypeError, String(route))
  // 面板上的池名不变（它们不是选择器里的名字）。
  assert.deepEqual([poolInfo('chatgpt', 'codex')?.name, poolInfo('chatgpt', 'siwc')?.name], ['ChatGPT（常规登录）', 'ChatGPT（SIWC）'])
})

test('插件登记给 DSH 的每条路由，选择器里的名字都是 forge-<系列>（照 routeDisplayName）；路由 id 照旧', async (t) => {
  const { apply } = await import('../plugin.js')
  const dir = await mkdtemp(join(tmpdir(), 'fsub-route-names-'))
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new TypeError('测试里不许联网') }
  // 不起这台机器上主人的官方 CLI（agy、Claude Code）：今天这条测试不盘点，以后改它的人加一次盘点也起不了（同 kimi-plugin.test.mjs）
  const isolated = isolateRuntimes(dir)
  /** @type {Array<() => unknown>} */
  const disposers = []
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose?.()
    globalThis.fetch = realFetch
    isolated.restore()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const registered = []
  /** @type {string[]} */
  const ons = []
  const services = { llm: { registerAdapter: (routes, adapter) => { registered.push({ routes, adapter }); return () => {} }, listProviders: () => [], listModels: async () => [] } }
  const ctx = {
    logger: () => ({ warn: () => {}, info: () => {} }),
    get: (name) => services[name],
    provide: (name, value) => { services[name] = value },
    effect: (fn) => { disposers.push(fn()) },
    emit: () => {},
    on: (name) => { ons.push(name); return () => {} },
    inject: (deps, callback) => { if (deps.every((name) => services[name] !== undefined)) callback({ ...ctx, ...services }) },
  }
  apply(ctx, { stateDir: dir, commands: isolated.commands })
  assert.ok(registered.length > 0)
  // forge-kimi 在测试里载不到 DSH 的 pi 包，也照样登记（不列模型）。
  // 订阅桥缺省关着：没有 forge-claude（G34），也没为它挂 DSH 的会话事件。
  assert.deepEqual(registered.flatMap((entry) => entry.routes), ['forge-grok', 'forge-chatgpt-codex', 'forge-kimi', 'forge-opencode'])
  assert.deepEqual(ons.filter((name) => name.startsWith('session/')), [])
  for (const { routes, adapter } of registered) {
    for (const route of routes) {
      const info = adapter.providerInfo(route)
      assert.equal(info.id, route)
      assert.equal(info.name, routeDisplayName(route), route)
      assert.match(info.name, FORM, route)
    }
  }
  // 设置目录在后台读：等它就绪再收尾，免得收尾时还有写盘。
  await services.forgeSubscription.describe()
})

/**
 * 起插件入口用的假 ctx（同上一条）：记下登记的路由、ctx.on 挂的处理函数、effect 的收尾；可选地给 agents、workingDirectory 两个服务。
 * @param {Record<string, unknown>} [extra]
 */
function pluginCtx(extra = {}) {
  /** @type {Array<{ routes: string[], adapter: any }>} */
  const registered = []
  /** @type {Array<() => unknown>} */
  const disposers = []
  /** @type {Map<string, Array<(...args: any[]) => void>>} */
  const handlers = new Map()
  /** @type {unknown[][]} */
  const emitted = []
  /** @type {Record<string, any>} */
  const services = { llm: { registerAdapter: (/** @type {string[]} */ routes, /** @type {any} */ adapter) => { registered.push({ routes, adapter }); return () => {} }, listProviders: () => [], listModels: async () => [] }, ...extra }
  /** @type {any} */
  const ctx = {
    logger: () => ({ warn: () => {}, info: () => {} }),
    get: (/** @type {string} */ name) => services[name],
    provide: (/** @type {string} */ name, /** @type {unknown} */ value) => { services[name] = value },
    effect: (/** @type {() => unknown} */ fn) => { const dispose = fn(); disposers.push(() => (typeof dispose === 'function' ? dispose() : undefined)) },
    emit: (/** @type {unknown[]} */ ...args) => { emitted.push(args) },
    on: (/** @type {string} */ name, /** @type {(...args: any[]) => void} */ handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler])
      return () => handlers.set(name, (handlers.get(name) ?? []).filter((entry) => entry !== handler))
    },
    inject: (/** @type {string[]} */ deps, /** @type {(scoped: any) => void} */ callback) => { if (deps.every((name) => services[name] !== undefined)) callback({ ...ctx, ...services }) },
  }
  return { ctx, services, registered, disposers, handlers, emitted }
}

/** DSH 的会话事件到没到会话表：BridgeRegistry 的两个入口记一笔（收尾时接回原样）。 @param {Array<() => unknown>} cleanups */
function spyRegistry(cleanups) {
  /** @type {unknown[][]} */
  const calls = []
  const proto = /** @type {any} */ (BridgeRegistry.prototype)
  for (const name of ['sessionDisposed', 'sessionEvent']) {
    const original = proto[name]
    proto[name] = function (/** @type {unknown[]} */ ...args) { calls.push([name, ...args]); return original.apply(this, args) }
    cleanups.push(() => { proto[name] = original })
  }
  return calls
}

/** 一个 claude 账号（槽目录在测试的临时目录里），槽目录下放一个早已陈旧的、别的实例留下的会话目录（G17 的清扫会删它）。 @param {string} dir */
async function seedClaudeSlot(dir) {
  const slot = join(dir, 'claude-slot')
  // 主人进程已不在（进程号比 Linux 能给的都大）的实例：名字是 p<进程号>-s<陈旧时限>-<随机>。
  const stale = join(slot, 'projects', 'forge-bridge-p2147483647-s2400000-oldinstance')
  await mkdir(stale, { recursive: true })
  await writeFile(join(stale, 'x.jsonl'), '{}\n')
  const old = new Date(Date.now() - 48 * 3600_000)
  await utimes(join(stale, 'x.jsonl'), old, old)
  await utimes(stale, old, old)
  const state = join(dir, 'state')
  await mkdir(state, { recursive: true })
  const accountId = accountIdFor('claude', 'fake-identity-a')
  await writeFile(join(state, 'accounts.json'), JSON.stringify({ version: 1, removed: [], accounts: [{ provider: 'claude', accountId, identity: 'fake-identity-a', label: 'C', enabled: true, pinned: false, multiplier: 1, source: { kind: 'runtime-slot', slot, auth: 'oauth' }, createdAt: 1 }] }))
  return { stateDir: state, stale }
}

/** @param {string} path */
const exists = (path) => stat(path).then(() => true, () => false)

/** 临时状态目录与断网；收尾时倒着跑 cleanups，再接回 fetch、删目录（isolateRuntimes 由测试自己调，守门要看得见）。 @param {import('node:test').TestContext} t @param {string} label */
async function sandboxFor(t, label) {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-' + label + '-'))
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new TypeError('测试里不许联网') }
  /** @type {Array<() => unknown>} */
  const cleanups = []
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup()
    globalThis.fetch = realFetch
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  return { dir, cleanups }
}

test('订阅桥开着（bridge.claude.enabled）：登记 forge-claude，选择器里叫 forge-claude；挂上 session/disposed、session/event；可选的 workingDirectory、agents 读得到', async (t) => {
  const { apply } = await import('../plugin.js')
  const { dir, cleanups } = await sandboxFor(t, 'bridge-on')
  const isolated = isolateRuntimes(dir)
  cleanups.push(() => isolated.restore())
  /** 能载入的假 SDK（钉住的 CLI 版本、query 与 MCP 都在）：从不调 query，也没起任何进程。 */
  let loads = 0
  const sdk = { query: () => { throw new Error('这条测试不该起 query') }, mcp: { Server: class {}, ListToolsRequestSchema: {}, CallToolRequestSchema: {} }, claudeCodeVersion: '2.1.332' }
  const workspace = { id: 'ws-1' }
  const { ctx, services, registered, disposers, handlers, emitted } = pluginCtx({
    agents: { currentInitiator: () => undefined, get: (/** @type {string} */ id) => (id === 's1' ? workspace : undefined) },
    workingDirectory: { get: (/** @type {unknown} */ session) => (session === workspace ? '/nonexistent/project' : undefined) },
  })
  cleanups.push(async () => { for (const dispose of disposers.reverse()) await dispose() })
  const toRegistry = spyRegistry(cleanups)
  apply(ctx, { stateDir: dir, commands: isolated.commands, bridge: { claude: { enabled: true } } }, { loadClaudeSdk: async () => { loads += 1; return /** @type {any} */ (sdk) } })
  assert.deepEqual(registered.flatMap((entry) => entry.routes), ['forge-grok', 'forge-chatgpt-codex', 'forge-kimi', 'forge-opencode', 'forge-claude'])
  const claude = /** @type {{ routes: string[], adapter: any }} */ (registered.find((entry) => entry.routes.includes('forge-claude')))
  assert.deepEqual(claude.adapter.providerInfo('forge-claude'), { id: 'forge-claude', name: 'forge-claude' })
  assert.equal(routeDisplayName('forge-claude'), 'forge-claude')
  assert.equal(claude.adapter.providerRetryPolicy('forge-claude').retryableCodes.includes('TRANSPORT'), true)
  // 还没有 Claude 账号：目录读不到，不列模型（查不到就是查不到）；SDK 只载一次。
  assert.deepEqual(await claude.adapter.listModels('forge-claude'), [])
  assert.equal(loads, 1)
  assert.equal(handlers.get('session/disposed')?.length, 1)
  assert.equal(handlers.get('session/event')?.length, 1)
  // 会话表收这两种事件（没有那个会话也照常收）。
  for (const handler of handlers.get('session/disposed') ?? []) handler({ id: 's1' })
  const dispatch = { type: 'tool/ptc-dispatch-start', data: { subCallId: 'x', name: 'subagent', rootCallId: 'r', parentCallId: 'p' } }
  for (const handler of handlers.get('session/event') ?? []) handler({ id: 's1' }, dispatch)
  assert.deepEqual(toRegistry, [['sessionDisposed', 's1'], ['sessionEvent', 's1', dispatch]], '两种事件都交到了会话表')
  assert.equal(claude.adapter.sessionDirectory('s1'), '/nonexistent/project')
  assert.equal(claude.adapter.sessionDirectory('s2'), null)
  delete services.workingDirectory
  assert.equal(claude.adapter.sessionDirectory('s1'), null, '没有 workingDirectory 服务就是 null')
  // SDK 载得到：describe() 不为 forge-claude 告警，盘点里 claude 一家的 routeStatus 是可用。
  const described = await services.forgeSubscription.describe()
  assert.ok(!described.warnings.some((/** @type {string} */ line) => line.includes('forge-claude')), JSON.stringify(described.warnings))
  const inventory = await services.forgeSubscription.inventory()
  assert.deepEqual(inventory.providers.find((/** @type {any} */ provider) => provider.id === 'claude').routeStatus, { route: 'forge-claude', state: 'available' })
  // claude 的模型设置一变（allowlist）：让 DSH 重新列 forge-claude。
  emitted.length = 0
  await services.forgeSubscription.setPolicy({ allowlist: { 'claude-sonnet-5-5': [] } })
  assert.ok(emitted.some(([name, route]) => name === 'llm/models-updated' && route === 'forge-claude'), JSON.stringify(emitted))

  // 收尾（插件重载）：旧适配器不再交出任何东西，事件处理函数摘掉。
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  assert.deepEqual(await claude.adapter.listModels('forge-claude'), [])
  await assert.rejects(claude.adapter.stream({ sessionId: 's1', model: 'claude-sonnet-5-5', messages: [] }).next(), { code: 'TRANSPORT' })
  assert.equal(handlers.get('session/disposed')?.length, 0)
  assert.equal(handlers.get('session/event')?.length, 0)
  // 收尾之后账号变化不再为 forge-claude 发通知。
  emitted.length = 0
  await services.forgeSubscription.setPolicy({ allowlist: {} })
  assert.ok(!emitted.some(([, route]) => route === 'forge-claude'), JSON.stringify(emitted))
})

test('插件：面板路由 GET /bridge/sessions 登记在 /api/subscription 下（同别的面板路由，只放行 owner 由这条通道管）；桥关着、还没有会话是空表，有会话时交出会话表的行，带 scope this-process', async (t) => {
  const { apply } = await import('../plugin.js')
  const { dir, cleanups } = await sandboxFor(t, 'bridge-sessions')
  const isolated = isolateRuntimes(dir)
  cleanups.push(() => isolated.restore())
  /** 一份插件：登记到共享通道上的 HTTP 路由按「方法 路径」收起来。 @param {string} stateDir @param {boolean} bridgeOn */
  const load = (stateDir, bridgeOn) => {
    /** @type {Map<string, (request: Request) => Promise<Response>>} */
    const routes = new Map()
    const connection = { fetch: { register: (/** @type {any} */ spec) => { for (const method of spec.methods) routes.set(method + ' ' + spec.path, spec.fetch); return () => {} } } }
    const { ctx, services, disposers } = pluginCtx({ connection })
    cleanups.push(async () => { for (const dispose of disposers.splice(0).reverse()) await dispose() })
    if (bridgeOn) apply(ctx, { stateDir, commands: isolated.commands, bridge: { claude: { enabled: true } } }, { loadClaudeSdk: NO_CLAUDE_SDK })
    else apply(ctx, { stateDir, commands: isolated.commands }, { loadClaudeSdk: NO_CLAUDE_SDK })
    const get = async () => {
      const handler = routes.get('GET /api/subscription/bridge/sessions')
      assert.ok(handler, 'GET /api/subscription/bridge/sessions 没有登记')
      const response = await handler(new Request('http://127.0.0.1/api/subscription/bridge/sessions'))
      return { status: response.status, body: await response.json() }
    }
    return { routes, services, get }
  }
  const empty = { status: 200, body: { scope: 'this-process', sessions: [] } }
  // 桥关着（缺省）：照样登记、照样回答，空表不是错误。
  const off = load(join(dir, 'off'), false)
  assert.deepEqual(await off.get(), empty)
  assert.ok(!off.routes.has('POST /api/subscription/bridge/sessions'), '只认 GET')
  assert.deepEqual(await off.services.forgeSubscription.servingSessions({}), { active: [], last: [] }, '进程内的是接缝那一个，形状另是一种')
  // 官方 runtime 一个账号也没盘点到：没有起任何官方 CLI。
  assert.deepEqual(runtimeAccountsOf(await off.services.forgeSubscription.inventory()), [])

  // 桥开着（SDK 载不到也一样，这条测试不载官方 SDK）、还没有会话：空表；带上孤儿防护的状态 idle（C1：加载时不起看守进程）。
  const on = load(join(dir, 'on'), true)
  assert.deepEqual(await on.get(), { status: 200, body: { ...empty.body, orphanGuard: 'idle' } })
  // 会话表此刻有两行（替换 rows 的返回，不起原生）：两行原样经服务、路由交出去。
  const rows = [
    { sessionId: 's1', route: 'forge-claude', provider: 'claude', pool: null, model: 'claude-sonnet-5-5', accountId: 'aaaaaaaaaaaa', kind: 'bridge', state: 'streaming', since: 1 },
    { sessionId: 's2', route: 'forge-claude', provider: 'claude', pool: null, model: 'claude-sonnet-5-5', accountId: 'aaaaaaaaaaaa', kind: 'bridge', state: 'idle', since: 2, lastRebuild: { reason: 'account-changed', at: 3 } },
  ]
  const proto = /** @type {any} */ (BridgeRegistry.prototype)
  const original = proto.rows
  proto.rows = () => rows.map((row) => ({ ...row }))
  cleanups.push(() => { proto.rows = original })
  assert.deepEqual(await on.get(), { status: 200, body: { scope: 'this-process', sessions: rows, orphanGuard: 'idle' } })
})

test('订阅桥开着、插件层的两处接线（G38、B10）：当前号经 setCurrent 变了，插件的会话表关掉旧号上闲着的原生、新号上的不动；收尾（插件重载）关掉表里全部原生', async (t) => {
  const { apply } = await import('../plugin.js')
  const { dir, cleanups } = await sandboxFor(t, 'bridge-wiring')
  const isolated = isolateRuntimes(dir)
  cleanups.push(() => isolated.restore())
  // 两个 claude 登录账号，第一个是当前号（置顶）。
  const state = join(dir, 'state')
  await mkdir(state, { recursive: true })
  const [first, second] = ['fake-identity-a', 'fake-identity-b'].map((identity) => accountIdFor('claude', identity))
  const record = (/** @type {string} */ accountId, /** @type {string} */ identity, /** @type {boolean} */ pinned, /** @type {number} */ at) => ({
    provider: 'claude', accountId, identity, label: identity, enabled: true, pinned, multiplier: 1, source: { kind: 'runtime-slot', slot: join(dir, 'slot-' + identity), auth: 'oauth' }, createdAt: at,
  })
  await writeFile(join(state, 'accounts.json'), JSON.stringify({ version: 1, removed: [], accounts: [record(first, 'fake-identity-a', true, 1), record(second, 'fake-identity-b', false, 2)] }))
  const sdk = { query: () => { throw new Error('这条测试不该起 query') }, mcp: { Server: class {}, ListToolsRequestSchema: {}, CallToolRequestSchema: {} }, claudeCodeVersion: '2.1.332' }
  const { ctx, services, handlers, disposers } = pluginCtx()
  cleanups.push(async () => { for (const dispose of disposers.reverse()) await dispose() })
  // 插件自己建的那一份会话表：经 session/disposed 交到表上时记下它（不碰 watch、closeAll 本身）。
  /** @type {BridgeRegistry[]} */
  const tables = []
  const proto = /** @type {any} */ (BridgeRegistry.prototype)
  const original = proto.sessionDisposed
  proto.sessionDisposed = function (/** @type {unknown[]} */ ...args) { tables.push(this); return original.apply(this, args) }
  cleanups.push(() => { proto.sessionDisposed = original })
  apply(ctx, { stateDir: state, commands: isolated.commands, bridge: { claude: { enabled: true } } }, { loadClaudeSdk: async () => /** @type {any} */ (sdk) })
  await services.forgeSubscription.describe()
  for (const handler of handlers.get('session/disposed') ?? []) handler({ id: 'probe' })
  assert.equal(tables.length, 1, '会话表收到了 session/disposed')
  const table = tables[0]
  /** 在插件的表上挂一个答完了的原生（同适配器 rebuild 的 begin、reserve、open、attach），读完流，交回原生。 @param {string} sessionId @param {string} accountId */
  const idleOn = async (sessionId, accountId) => {
    const answer = [{ type: 'block-start', block: 'text' }, { type: 'text', delta: '好' }, { type: 'block-end' }, { type: 'turn-end', reason: 'stop' }]
    const driver = new ScriptedDriver({ turns: [/** @type {any} */ (answer)] })
    const session = await table.begin(sessionId, 'forge-claude')
    const slot = await table.reserve({ kind: 'main', sessionId })
    const native = /** @type {any} */ (await driver.open({
      account: { accountId, configDir: '/nonexistent/claude-slots/x', auth: 'login' }, model: 'claude-sonnet-5-5', system: '接线：系统提示', tools: [], seed: [], start: { prompt: [{ type: 'text', text: '接线' }] },
    }))
    const stream = table.attach(session, { native, slot, binding: { provider: 'claude', accountId, model: 'claude-sonnet-5-5' }, rebuild: { reason: 'no-session' } })
    for (let i = 0; i < 20 && (await stream.next()).done !== true; i += 1) { /* 读到 done */ }
    assert.equal(session.status, 'idle', sessionId)
    return native
  }
  /** 泵先中断、再发 close（隔几个微任务）。 */
  const settled = () => new Promise((resolve) => setImmediate(resolve))
  const onFirst = await idleOn('s-first', first)
  const onSecond = await idleOn('s-second', second)
  // 当前号改成第二个：插件经 table.watch 接上的回调关第一个号上闲着的原生。
  await services.forgeSubscription.setCurrent({ provider: 'claude', accountId: second, by: 'panel' })
  for (let i = 0; i < 5; i += 1) await settled()
  assert.ok(onFirst.closes > 0, '旧号上闲着的原生没关（table.watch 没接上号池）')
  assert.equal(onSecond.closes, 0, '新号上的不动')
  // 收尾（插件重载）：插件的 effect 关掉表里全部原生（closeAll）。
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  for (let i = 0; i < 5; i += 1) await settled()
  assert.ok(onSecond.closes > 0, '收尾没关表里的原生（closeAll）')
  assert.equal(table.processes, 0)
})

test('订阅桥开着而 SDK 载不到（G24）：forge-claude 照样登记，不列模型，stream 与 resolveModel 抛 NO_ADAPTER 写明原因', async (t) => {
  const { apply } = await import('../plugin.js')
  const { dir, cleanups } = await sandboxFor(t, 'bridge-no-sdk')
  const isolated = isolateRuntimes(dir)
  cleanups.push(() => isolated.restore())
  const { ctx, services, registered, disposers } = pluginCtx()
  cleanups.push(async () => { for (const dispose of disposers.reverse()) await dispose() })
  apply(ctx, { stateDir: dir, commands: isolated.commands, bridge: { claude: { enabled: true } } }, { loadClaudeSdk: NO_CLAUDE_SDK })
  const claude = registered.find((entry) => entry.routes.includes('forge-claude'))
  assert.ok(claude !== undefined, '照样登记')
  assert.equal(claude.adapter.providerInfo('forge-claude').name, 'forge-claude')
  assert.deepEqual(await claude.adapter.listModels('forge-claude'), [])
  await assert.rejects(claude.adapter.stream({ sessionId: 's1', model: 'claude-sonnet-5-5', messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }] }).next(), (error) => {
    assert.equal(/** @type {any} */ (error).code, 'NO_ADAPTER')
    assert.equal(/** @type {any} */ (error).failure.code, 'NO_ADAPTER')
    assert.match(/** @type {Error} */ (error).message, /测试里不载入官方 Claude Agent SDK/)
    return true
  })
  await assert.rejects(claude.adapter.resolveModel('forge-claude', 'claude-sonnet-5-5'), { code: 'NO_ADAPTER' })
  // describe() 的告警与盘点里 claude 一家的 routeStatus 写明原因（同 forge-kimi）。
  const described = await services.forgeSubscription.describe()
  const warning = described.warnings.find((/** @type {string} */ line) => line.startsWith('forge-claude 不可用：'))
  assert.match(String(warning), /测试里不载入官方 Claude Agent SDK/)
  const inventory = await services.forgeSubscription.inventory()
  const status = inventory.providers.find((/** @type {any} */ provider) => provider.id === 'claude').routeStatus
  assert.equal(status?.state, 'unavailable')
  assert.equal('forge-claude 不可用：' + status.reason, warning)
})

test('订阅桥开着、DSH 进程的环境里关了 SDK 的 MCP 清单预送（CLAUDE_AGENT_SDK_DISABLE_MCP_MANIFESTS）：describe() 告警一句（3.3 表「子进程环境」）；去掉就没有', async (t) => {
  assert.equal(MANIFESTS_OFF_ENV, 'CLAUDE_AGENT_SDK_DISABLE_MCP_MANIFESTS')
  // 同 SDK 认的真值：去掉首尾空白、不分大小写的 1、true、yes、on。
  for (const value of ['1', 'true', ' TRUE ', 'yes', 'On']) assert.match(String(manifestsOffWarning({ [MANIFESTS_OFF_ENV]: value })), /CLAUDE_AGENT_SDK_DISABLE_MCP_MANIFESTS/, value)
  for (const value of [undefined, '', '0', 'false', 'off', 'no']) assert.equal(manifestsOffWarning({ [MANIFESTS_OFF_ENV]: value }), null, String(value))
  const { apply } = await import('../plugin.js')
  const { dir, cleanups } = await sandboxFor(t, 'bridge-manifests')
  const isolated = isolateRuntimes(dir)
  cleanups.push(() => isolated.restore())
  const before = process.env[MANIFESTS_OFF_ENV]
  cleanups.push(() => { if (before === undefined) delete process.env[MANIFESTS_OFF_ENV]; else process.env[MANIFESTS_OFF_ENV] = before })
  const sdk = { query: () => { throw new Error('这条测试不该起 query') }, mcp: { Server: class {}, ListToolsRequestSchema: {}, CallToolRequestSchema: {} }, claudeCodeVersion: '2.1.332' }
  const { ctx, services, disposers } = pluginCtx()
  cleanups.push(async () => { for (const dispose of disposers.reverse()) await dispose() })
  apply(ctx, { stateDir: dir, commands: isolated.commands, bridge: { claude: { enabled: true } } }, { loadClaudeSdk: async () => /** @type {any} */ (sdk) })
  process.env[MANIFESTS_OFF_ENV] = '1'
  const on = await services.forgeSubscription.describe()
  const lines = on.warnings.filter((/** @type {string} */ line) => line.includes('forge-claude'))
  assert.deepEqual(lines, [manifestsOffWarning(process.env)], JSON.stringify(on.warnings))
  // SDK 载得到，这一句之外不为 forge-claude 告警；路由照样可用（G33 的退路兜着）。
  const inventory = await services.forgeSubscription.inventory()
  assert.deepEqual(inventory.providers.find((/** @type {any} */ provider) => provider.id === 'claude').routeStatus, { route: 'forge-claude', state: 'available' })
  delete process.env[MANIFESTS_OFF_ENV]
  const off = await services.forgeSubscription.describe()
  assert.ok(!off.warnings.some((/** @type {string} */ line) => line.includes('forge-claude')), JSON.stringify(off.warnings))
})

test('订阅桥关着（G34）：不载入桥的 SDK 加载器、不清扫 Claude 账号目录、不挂会话事件、不为 forge-claude 告警或发通知、不给唯一的 Claude 账号置顶（G5）；开着时同一份状态下这几样都有', async (t) => {
  const { apply } = await import('../plugin.js')
  for (const enabled of [false, true]) {
    const { dir, cleanups } = await sandboxFor(t, 'bridge-' + (enabled ? 'on' : 'off') + '-g34')
    const isolated = isolateRuntimes(dir)
    cleanups.push(() => isolated.restore())
    const { stateDir, stale } = await seedClaudeSlot(dir)
    const { ctx, services, registered, disposers, handlers, emitted } = pluginCtx()
    cleanups.push(async () => { for (const dispose of disposers.reverse()) await dispose() })
    // 桥与盘点各交一个加载器、各记各的：只数桥的那一个才说得清桥载没载（盘点读 Claude 用量也载 SDK，和桥无关）。
    let loads = 0
    let inventoryLoads = 0
    apply(ctx, { stateDir, commands: isolated.commands, bridge: { claude: { enabled } } }, {
      loadClaudeSdk: async () => { inventoryLoads += 1; throw new Error('测试里不载入官方 Claude Agent SDK') },
      loadBridgeSdk: async () => { loads += 1; throw new Error('测试里不载入官方 Claude Agent SDK') },
    })
    const described = await services.forgeSubscription.describe()
    await services.forgeSubscription.setPolicy({ allowlist: { 'claude-sonnet-5-5': [] } })
    // 清扫起来的话，第一轮就在这段时间里跑完。
    for (let round = 0; round < 40 && enabled && await exists(stale); round += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    await new Promise((resolve) => setTimeout(resolve, 50))
    const label = enabled ? '开着' : '关着'
    assert.equal(registered.some((entry) => entry.routes.includes('forge-claude')), enabled, label)
    assert.equal(loads > 0, enabled, label + '：载没载桥的 SDK 加载器')
    assert.equal(await exists(stale), !enabled, label + '：陈旧会话目录在不在')
    assert.equal(handlers.has('session/disposed') && handlers.has('session/event'), enabled, label)
    assert.equal(described.warnings.some((/** @type {string} */ line) => line.includes('forge-claude')), enabled, label)
    assert.equal(emitted.some(([, route]) => route === 'forge-claude'), enabled, label)
    // 置顶只经插件交给服务的开关：关着时账号登记里唯一的 Claude 账号不置顶、没有 only-account 的切号记录。
    // 盘点读 Claude 用量经它自己的加载器：桥的计数不跟着变。
    const bridgeLoadsBefore = loads
    await services.forgeSubscription.inventory()
    // 盘点在后台读 Claude 用量（有界：至多 40 轮，每轮 10 毫秒）。
    for (let round = 0; round < 40 && inventoryLoads === 0; round += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.ok(inventoryLoads > 0, label + '：盘点读 Claude 用量经它自己的那一份载入 SDK（' + inventoryLoads + ' 次）')
    assert.equal(loads, bridgeLoadsBefore, label + '：盘点不经桥的加载器')
    assert.equal(loads > 0, enabled, label + '：盘点之后，桥载没载 SDK 加载器')
    const accounts = JSON.parse(await readFile(join(stateDir, 'accounts.json'), 'utf8'))
    const claude = accounts.accounts.find((/** @type {any} */ account) => account.provider === 'claude')
    assert.equal(claude?.pinned, enabled, label + '：唯一的 Claude 账号置没置顶')
    const switches = Array.isArray(accounts.switches) ? accounts.switches : []
    assert.equal(switches.some((/** @type {any} */ entry) => entry?.provider === 'claude' && entry?.reason === 'only-account'), enabled, label + '：only-account 的切号记录')
  }
})

test('订阅桥开着：第一次起原生之前没刷过任何读数，CLI 的工作目录（状态目录下的 runtime-cwd）也已经在了', async (t) => {
  const { apply } = await import('../plugin.js')
  const { dir, cleanups } = await sandboxFor(t, 'bridge-cwd')
  const isolated = isolateRuntimes(dir)
  cleanups.push(() => isolated.restore())
  const { stateDir } = await seedClaudeSlot(dir)
  // 这个号是当前号（置顶），不经 setCurrent（免得它顺手刷一次读数）。
  const accounts = JSON.parse(await readFile(join(stateDir, 'accounts.json'), 'utf8'))
  accounts.accounts[0].pinned = true
  await writeFile(join(stateDir, 'accounts.json'), JSON.stringify(accounts))
  /** 假 SDK 的 query：记下交来的 cwd 在不在，然后当场失败（不起任何进程）。 @type {Array<{ cwd: unknown, present: boolean }>} */
  const seen = []
  const sdk = {
    query: (/** @type {any} */ input) => {
      const cwd = input?.options?.cwd
      seen.push({ cwd, present: typeof cwd === 'string' && existsSync(cwd) })
      throw new Error('探针：不起 query')
    },
    mcp: { Server: FakeMcpServer, ListToolsRequestSchema: FAKE_LIST_TOOLS, CallToolRequestSchema: FAKE_CALL_TOOL }, claudeCodeVersion: '2.1.332',
  }
  const { ctx, registered, disposers } = pluginCtx()
  cleanups.push(async () => { for (const dispose of disposers.reverse()) await dispose() })
  apply(ctx, { stateDir, commands: isolated.commands, bridge: { claude: { enabled: true } } }, { loadClaudeSdk: async () => /** @type {any} */ (sdk) })
  const claude = /** @type {{ routes: string[], adapter: any }} */ (registered.find((entry) => entry.routes.includes('forge-claude')))
  const stream = claude.adapter.stream({ sessionId: 's-cwd', model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }] })
  const failure = await stream.next().then(() => null, (error) => error)
  assert.equal(seen.length > 0, true, '请求没走到 query：' + String(failure?.code) + ' ' + String(failure?.message))
  assert.equal(seen[0]?.cwd, join(stateDir, 'runtime-cwd'))
  assert.equal(seen[0]?.present, true, '起原生时 CLI 的工作目录还不存在')
})

test('订阅桥开着、插件层的孤儿防护接线（C1，方案第 10 节）：经插件起的 CLI 交给了看守进程（此刻表 orphanGuard 变 active）；插件收尾发了体面收尾，看守进程随后自己退出（回 idle）', async (t) => {
  const { apply } = await import('../plugin.js')
  const { dir, cleanups } = await sandboxFor(t, 'bridge-orphan')
  const isolated = isolateRuntimes(dir)
  cleanups.push(() => isolated.restore())
  const { stateDir } = await seedClaudeSlot(dir)
  const accounts = JSON.parse(await readFile(join(stateDir, 'accounts.json'), 'utf8'))
  accounts.accounts[0].pinned = true
  await writeFile(join(stateDir, 'accounts.json'), JSON.stringify(accounts))
  /** 假 SDK 的 query 经驱动的 spawnClaudeCodeProcess 起的假 CLI（node 空等 0.3 s 自己退出，不是任何厂商的东西；驱动关会话时等它退）。 @type {number[]} */
  const clis = []
  // 收尾：杀掉假 CLI 与本进程起的看守进程（还在的，连进程组），不留进程。
  cleanups.push(() => {
    const watchers = process.platform !== 'linux' ? [] : readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map(Number).filter((pid) => {
      try {
        const text = readFileSync(`/proc/${pid}/stat`, 'utf8')
        return Number(text.slice(text.lastIndexOf(')') + 2).split(' ')[1]) === process.pid && readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('orphan-watcher.js')
      } catch { return false }
    })
    for (const pid of [...clis, ...watchers]) {
      try { process.kill(-pid, 'SIGKILL') } catch { /* 不是组长 */ }
      try { process.kill(pid, 'SIGKILL') } catch { /* 已退 */ }
    }
  })
  const sdk = {
    query: (/** @type {any} */ input) => {
      const child = input.options.spawnClaudeCodeProcess({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 300)'], cwd: input.options.cwd, env: {}, signal: new AbortController().signal })
      if (typeof child.pid === 'number') clis.push(child.pid)
      throw new Error('探针：起了假 CLI，不起 query')
    },
    mcp: { Server: FakeMcpServer, ListToolsRequestSchema: FAKE_LIST_TOOLS, CallToolRequestSchema: FAKE_CALL_TOOL }, claudeCodeVersion: '2.1.332',
  }
  /** @type {Map<string, (request: Request) => Promise<Response>>} */
  const routes = new Map()
  const connection = { fetch: { register: (/** @type {any} */ spec) => { for (const method of spec.methods) routes.set(method + ' ' + spec.path, spec.fetch); return () => {} } } }
  const { ctx, registered, disposers } = pluginCtx({ connection })
  cleanups.push(async () => { for (const dispose of disposers.splice(0).reverse()) await dispose() })
  apply(ctx, { stateDir, commands: isolated.commands, bridge: { claude: { enabled: true } } }, { loadClaudeSdk: async () => /** @type {any} */ (sdk) })
  const handler = routes.get('GET /api/subscription/bridge/sessions')
  assert.ok(handler, 'GET /api/subscription/bridge/sessions 没有登记')
  const guardState = async () => (await (await handler(new Request('http://127.0.0.1/api/subscription/bridge/sessions'))).json()).orphanGuard
  assert.equal(await guardState(), 'idle', '加载时不起看守进程')
  const claude = /** @type {{ routes: string[], adapter: any }} */ (registered.find((entry) => entry.routes.includes('forge-claude')))
  const stream = claude.adapter.stream({ sessionId: 's-orphan', model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }] })
  const failure = await stream.next().then(() => null, (error) => error)
  assert.ok(clis.length > 0, '请求没走到 spawnClaudeCodeProcess：' + String(failure?.code) + ' ' + String(failure?.message))
  // 插件把防护交给了驱动：起 CLI 之前起了看守进程。
  assert.equal(await guardState(), 'active', '经插件起的 CLI 没有交给看守进程（ClaudeDriver 的 orphanGuard 没接上）')
  // 假 CLI 这时已自己退了（同原生 close 之后 CLI 自己退）：收尾时看守进程手上没有要等的，收到体面收尾就当场退出。
  // 插件收尾（插件重载，本进程还活着、管道没断）：插件的 effect 告诉看守进程体面收尾，它随后自己退出，此刻表回 idle。
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  let state = await guardState()
  for (let i = 0; i < 100 && state !== 'idle'; i += 1) { await new Promise((resolve) => setTimeout(resolve, 50)); state = await guardState() }
  assert.equal(state, 'idle', '插件收尾之后看守进程 5 s 内没退（收尾没发体面收尾）')
})

test('订阅桥开着、回收时限配得极大（当「永不回收」用）：插件照样加载，五条路由都登记；超出计时器上限的按上限算并告警', async (t) => {
  const { apply } = await import('../plugin.js')
  const { dir, cleanups } = await sandboxFor(t, 'bridge-huge-ms')
  const isolated = isolateRuntimes(dir)
  cleanups.push(() => isolated.restore())
  /** @type {string[]} */
  const warnings = []
  const sdk = { query: () => { throw new Error('这条测试不该起 query') }, mcp: { Server: FakeMcpServer, ListToolsRequestSchema: FAKE_LIST_TOOLS, CallToolRequestSchema: FAKE_CALL_TOOL }, claudeCodeVersion: '2.1.332' }
  const { ctx, registered, disposers } = pluginCtx()
  ctx.logger = () => ({ warn: (/** @type {unknown} */ line) => { warnings.push(String(line)) }, info: () => {} })
  cleanups.push(async () => { for (const dispose of disposers.reverse()) await dispose() })
  const huge = Number.MAX_SAFE_INTEGER
  apply(ctx, { stateDir: join(dir, 'state'), commands: isolated.commands, bridge: { claude: { enabled: true, suspendMs: huge, idleMs: huge } } }, { loadClaudeSdk: async () => /** @type {any} */ (sdk) })
  assert.deepEqual(registered.flatMap((entry) => entry.routes), ['forge-grok', 'forge-chatgpt-codex', 'forge-kimi', 'forge-opencode', 'forge-claude'])
  assert.ok(warnings.some((line) => line.includes('suspendMs')) && warnings.some((line) => line.includes('idleMs')), JSON.stringify(warnings))
})
