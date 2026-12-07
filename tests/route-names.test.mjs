// 路由在 DSH 模型选择器里的名字（主人 2026-12-05：「forge-kimi 在模型选择器里的名字，就叫做forge-kimi。模型系列就做forge-xxx」）：
// 本模块的每条路由都叫 forge-<系列>，规则只在 core/ids.js 的 routeDisplayName 一处。路由 id 不变；面板上的池名、页名也不变。
// 订阅桥的 forge-claude（B11）：bridge.claude.enabled 开着才登记（缺省关时没有），SDK 载不到也照样登记、不列模型、写明原因；
// 起插件入口时开着桥一律交假的 SDK 加载器（守门的规矩 2a），这里从不载入官方 SDK、不起任何 claude 进程。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { POOLS, poolInfo, routeDisplayName, ROUTE_SERIES } from '../core/ids.js'
import { GROK_ROUTE, GROK_ROUTE_NAME } from '../providers/grok/index.js'
import { CODEX_ROUTE, CODEX_ROUTE_NAME } from '../providers/chatgpt/index.js'
import { isolateRuntimes, NO_CLAUDE_SDK } from './kimi-harness.mjs'

const FORM = /^forge-[a-z][a-z0-9]*$/

test('routeDisplayName：forge-<系列>；Grok 叫 forge-grok，ChatGPT 叫 forge-chatgpt，Kimi 叫 forge-kimi；路由 id 不跟着改；认不出的路由不猜', () => {
  assert.equal(routeDisplayName('forge-grok'), 'forge-grok')
  assert.equal(routeDisplayName('forge-chatgpt-codex'), 'forge-chatgpt')
  assert.equal(routeDisplayName('forge-kimi'), 'forge-kimi')
  for (const [route, series] of Object.entries(ROUTE_SERIES)) assert.equal(routeDisplayName(route), 'forge-' + series, route)
  for (const route of Object.keys(ROUTE_SERIES)) assert.match(routeDisplayName(route), FORM, route)
  // 本模块的每条路由（Grok 的、每个池的）都有系列。
  for (const pools of Object.values(POOLS)) for (const info of Object.values(pools)) assert.match(routeDisplayName(info.route), FORM, info.route)
  assert.deepEqual([GROK_ROUTE, CODEX_ROUTE, poolInfo('kimi', 'key')?.route], ['forge-grok', 'forge-chatgpt-codex', 'forge-kimi'])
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
  assert.deepEqual(registered.flatMap((entry) => entry.routes), ['forge-grok', 'forge-chatgpt-codex', 'forge-kimi'])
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
  /** @type {Record<string, any>} */
  const services = { llm: { registerAdapter: (/** @type {string[]} */ routes, /** @type {any} */ adapter) => { registered.push({ routes, adapter }); return () => {} }, listProviders: () => [], listModels: async () => [] }, ...extra }
  /** @type {any} */
  const ctx = {
    logger: () => ({ warn: () => {}, info: () => {} }),
    get: (/** @type {string} */ name) => services[name],
    provide: (/** @type {string} */ name, /** @type {unknown} */ value) => { services[name] = value },
    effect: (/** @type {() => unknown} */ fn) => { const dispose = fn(); disposers.push(() => (typeof dispose === 'function' ? dispose() : undefined)) },
    emit: () => {},
    on: (/** @type {string} */ name, /** @type {(...args: any[]) => void} */ handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler])
      return () => handlers.set(name, (handlers.get(name) ?? []).filter((entry) => entry !== handler))
    },
    inject: (/** @type {string[]} */ deps, /** @type {(scoped: any) => void} */ callback) => { if (deps.every((name) => services[name] !== undefined)) callback({ ...ctx, ...services }) },
  }
  return { ctx, services, registered, disposers, handlers }
}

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
  const { ctx, services, registered, disposers, handlers } = pluginCtx({
    agents: { currentInitiator: () => undefined, get: (/** @type {string} */ id) => (id === 's1' ? workspace : undefined) },
    workingDirectory: { get: (/** @type {unknown} */ session) => (session === workspace ? '/nonexistent/project' : undefined) },
  })
  cleanups.push(async () => { for (const dispose of disposers.reverse()) await dispose() })
  apply(ctx, { stateDir: dir, commands: isolated.commands, bridge: { claude: { enabled: true } } }, { loadClaudeSdk: async () => { loads += 1; return /** @type {any} */ (sdk) } })
  assert.deepEqual(registered.flatMap((entry) => entry.routes), ['forge-grok', 'forge-chatgpt-codex', 'forge-kimi', 'forge-claude'])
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
  for (const handler of handlers.get('session/event') ?? []) handler({ id: 's1' }, { type: 'tool/ptc-dispatch-start', data: { subCallId: 'x', name: 'subagent', rootCallId: 'r', parentCallId: 'p' } })
  assert.equal(claude.adapter.sessionDirectory('s1'), '/nonexistent/project')
  assert.equal(claude.adapter.sessionDirectory('s2'), null)
  delete services.workingDirectory
  assert.equal(claude.adapter.sessionDirectory('s1'), null, '没有 workingDirectory 服务就是 null')
  await services.forgeSubscription.describe()

  // 收尾（插件重载）：旧适配器不再交出任何东西，事件处理函数摘掉。
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  assert.deepEqual(await claude.adapter.listModels('forge-claude'), [])
  await assert.rejects(claude.adapter.stream({ sessionId: 's1', model: 'claude-sonnet-5-5', messages: [] }).next(), { code: 'TRANSPORT' })
  assert.equal(handlers.get('session/disposed')?.length, 0)
  assert.equal(handlers.get('session/event')?.length, 0)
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
  await services.forgeSubscription.describe()
})
