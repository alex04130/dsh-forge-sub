// 路由在 DSH 模型选择器里的名字（主人 2026-12-05：「forge-kimi 在模型选择器里的名字，就叫做forge-kimi。模型系列就做forge-xxx」）：
// 本模块的每条路由都叫 forge-<系列>，规则只在 core/ids.js 的 routeDisplayName 一处。路由 id 不变；面板上的池名、页名也不变。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { POOLS, poolInfo, routeDisplayName, ROUTE_SERIES } from '../core/ids.js'
import { GROK_ROUTE, GROK_ROUTE_NAME } from '../providers/grok/index.js'
import { CODEX_ROUTE, CODEX_ROUTE_NAME } from '../providers/chatgpt/index.js'
import { isolateRuntimes } from './kimi-harness.mjs'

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
  const services = { llm: { registerAdapter: (routes, adapter) => { registered.push({ routes, adapter }); return () => {} }, listProviders: () => [], listModels: async () => [] } }
  const ctx = {
    logger: () => ({ warn: () => {}, info: () => {} }),
    get: (name) => services[name],
    provide: (name, value) => { services[name] = value },
    effect: (fn) => { disposers.push(fn()) },
    emit: () => {},
    on: () => () => {},
    inject: (deps, callback) => { if (deps.every((name) => services[name] !== undefined)) callback({ ...ctx, ...services }) },
  }
  apply(ctx, { stateDir: dir, commands: isolated.commands })
  assert.ok(registered.length > 0)
  // forge-kimi 在测试里载不到 DSH 的 pi 包，也照样登记（不列模型）。
  assert.deepEqual(registered.flatMap((entry) => entry.routes), ['forge-grok', 'forge-chatgpt-codex', 'forge-kimi'])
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
