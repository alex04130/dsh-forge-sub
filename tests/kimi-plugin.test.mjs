// forge-kimi 接进插件入口与服务（kimi-key-route-plan 4.5、第 5 节「插件入口」与 host/service.js 的两条）。
// 插件入口在测试里载不到 DSH 的 pi 包（node --test 里没有它们）：forge-kimi 照样登记，不列模型，stream 抛 NO_ADAPTER 并写明原因。
// 没有一样东西连 Kimi：globalThis.fetch 换成一调就抛的函数（只记下被拦住的地址），key 都是编的（sk-kimi-FAKE-…）。
// 不进 tsconfig 的 include：起整个插件入口与服务（同 tests/kimi-pool.test.mjs，见 tsconfig.json 开头的说明）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeKey, isolateRuntimes, kimiRecord, kimiService, runtimeAccountsOf } from './kimi-harness.mjs'
import { KIMI_USAGE_URL } from '../providers/key/index.js'
import { kimiStatus } from '../providers/kimi/adapter.js'

const MODEL = 'kimi-for-coding'

/** @param {AsyncIterable<any>} iterable */
async function collect(iterable) {
  const chunks = []
  try {
    for await (const chunk of iterable) chunks.push(chunk)
  } catch (error) {
    return { chunks, thrown: error }
  }
  return { chunks, thrown: null }
}

test('插件入口：登记 forge-kimi（选择器里叫 forge-kimi）；测试里载不到 DSH 的 pi 包——不列模型，stream 与 resolveModel 抛 NO_ADAPTER 写明载不到，describe() 的告警与日志写同一句；填第一把 Kimi key、改 allowlist 之后发 llm/models-updated(forge-kimi)；卸载后不再发', async (t) => {
  const { apply } = await import('../plugin.js')
  const dir = await mkdtemp(join(tmpdir(), 'fsub-kimi-plugin-'))
  const attempted = []
  const guard = globalThis.fetch
  globalThis.fetch = async (url) => { attempted.push(String(url)); throw new TypeError('测试里不许联网') }
  // 不起这台机器上主人的官方 CLI（agy、Claude Code）：HOME、CLAUDE_CONFIG_DIR 指到临时目录，命令指到不存在的路径
  const isolated = isolateRuntimes(dir)
  const disposers = []
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose?.()
    globalThis.fetch = guard
    isolated.restore()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const registered = []
  const emitted = []
  const logged = []
  const secrets = {}
  /** 登记到共享通道上的 HTTP 路由，按「方法 路径」收。 @type {Map<string, (request: Request) => Promise<Response>>} */
  const http = new Map()
  const services = {
    connection: { fetch: { register: (spec) => { for (const method of spec.methods) http.set(method + ' ' + spec.path, spec.fetch); return () => {} } } },
    llm: { registerAdapter: (routes, adapter) => { registered.push({ routes, adapter }); return () => {} }, listProviders: () => [], listModels: async () => [] },
    credentials: {
      resolve: async (ref) => (secrets[ref] === undefined ? undefined : { value: secrets[ref] }),
      set: async (ref, value) => { secrets[ref] = value },
      unset: async (ref) => { delete secrets[ref] },
    },
  }
  const ctx = {
    logger: () => ({ warn: (...args) => logged.push(args.map(String).join(' ')), info: () => {} }),
    get: (name) => services[name],
    provide: (name, value) => { services[name] = value },
    effect: (fn) => { disposers.push(fn()) },
    emit: (...args) => { emitted.push(args) },
    on: () => () => {},
    inject: (deps, callback) => { if (deps.every((name) => services[name] !== undefined)) callback({ ...ctx, ...services }) },
  }
  apply(ctx, { stateDir: dir, commands: isolated.commands })
  const entry = registered.find((item) => item.routes.includes('forge-kimi'))
  assert.ok(entry, 'forge-kimi 登记了')
  assert.deepEqual(entry.routes, ['forge-kimi'])
  const { adapter } = entry
  assert.deepEqual(adapter.providerInfo('forge-kimi'), { id: 'forge-kimi', name: 'forge-kimi' })
  for (const method of ['providerInfo', 'providerRetryPolicy', 'imageRequestPricing', 'imageRequestTarget', 'listModels', 'resolveModel', 'prepareCall', 'stream', 'dispose']) assert.equal(typeof adapter[method], 'function', method)
  // 列模型等载入的结果：载不到就不列
  assert.deepEqual(await adapter.listModels('forge-kimi'), [])
  const out = await collect(adapter.stream({ provider: 'forge-kimi', model: MODEL, messages: [] }))
  assert.equal(out.thrown?.code, 'NO_ADAPTER')
  assert.equal(Object.getOwnPropertyDescriptor(out.thrown, 'failure')?.value.code, 'NO_ADAPTER')
  const sentence = String(out.thrown?.message)
  assert.match(sentence, /^forge-kimi 不可用：载不到 DSH 的 pi 包（.+）$/)
  await assert.rejects(adapter.resolveModel('forge-kimi', MODEL), (error) => error.code === 'NO_ADAPTER' && error.message === sentence)
  const described = await services.forgeSubscription.describe()
  assert.ok(described.warnings.includes(sentence), JSON.stringify(described.warnings))
  assert.ok(logged.includes('forge-subscription: ' + sentence), JSON.stringify(logged))
  assert.equal(logged.filter((line) => line.includes('forge-kimi')).length, 1, '只记一行')
  // GET /models 里 Kimi 一栏：查不到，原因同一句（面板不读它，人看到的是盘点的 routeStatus）；进程内的 models() 是接缝的数组
  const models = await (await http.get('GET /api/subscription/models')(new Request('http://127.0.0.1/api/subscription/models'))).json()
  assert.deepEqual(await services.forgeSubscription.models(), [])
  const kimi = models.providers.find((provider) => provider.id === 'kimi')
  assert.deepEqual([kimi.state, kimi.reason], ['unknown', sentence])
  // 启停在哪里照办：本模块登记的三条路由各归各家；别的家（只有 DSH 自己的路由或官方 runtime）只是登记
  assert.equal('enforcement' in models, false)
  assert.deepEqual(Object.fromEntries(models.providers.map((provider) => [provider.id, provider.enforcedOn])), Object.fromEntries(models.providers.map((provider) => [provider.id,
    { grok: ['forge-grok'], chatgpt: ['forge-chatgpt-codex'], kimi: ['forge-kimi'], opencode: ['forge-opencode'] }[provider.id] ?? []])))
  assert.deepEqual(registered.flatMap((item) => item.routes).sort(), ['forge-chatgpt-codex', 'forge-grok', 'forge-kimi', 'forge-opencode'], '写的就是登记了的那几条')
  // 面板填第一把 Kimi key：让 DSH 重新列 forge-kimi
  emitted.length = 0
  const filled = await services.forgeSubscription.credentialsSet({ provider: 'kimi', value: fakeKey('plugin') })
  assert.ok(emitted.some(([name, route]) => name === 'llm/models-updated' && route === 'forge-kimi'), JSON.stringify(emitted))
  // 盘点（models() 与填 key 都做过）里官方 runtime 一个账号也没有：没有起任何官方 CLI
  assert.deepEqual(runtimeAccountsOf(filled.inventory), [])
  // 盘点里 kimi 一家带着 forge-kimi 不可用的原因（面板在 Kimi 页写同一句）
  assert.deepEqual(filled.inventory.providers.find((provider) => provider.id === 'kimi').routeStatus, { route: 'forge-kimi', state: 'unavailable', reason: sentence.replace(/^forge-kimi 不可用：/, '') })
  // allowlist 一变也重新列（同原生路由）
  emitted.length = 0
  await services.forgeSubscription.setPolicy({ allowlist: { [MODEL]: [] } })
  assert.ok(emitted.some(([name, route]) => name === 'llm/models-updated' && route === 'forge-kimi'), JSON.stringify(emitted))
  // 卸载：路由撤掉，之后的账号变化不再为它发通知；stream 照样 NO_ADAPTER
  for (const dispose of disposers.splice(0).reverse()) await dispose?.()
  emitted.length = 0
  await services.forgeSubscription.setPolicy({ allowlist: {} })
  assert.ok(!emitted.some(([, route]) => route === 'forge-kimi'), JSON.stringify(emitted))
  assert.equal((await collect(adapter.stream({ provider: 'forge-kimi', model: MODEL, messages: [] }))).thrown?.code, 'NO_ADAPTER')
  assert.deepEqual(await adapter.listModels('forge-kimi'), [])
  // 只有填 key 时读额度那一次碰到了被拦住的 fetch（Kimi 的 /usages）；forge-kimi 自己一个请求也没发
  assert.ok(attempted.every((url) => url === KIMI_USAGE_URL), JSON.stringify(attempted))
})

test('服务：models() 里 Kimi 一栏取 keyRoutes.kimi.catalog——可用时就是它给的目录（停用的模型也列着、标成停用）；不可用时写「forge-kimi 不可用：…」，是查不到不是没有模型；它抛出也是查不到', async (t) => {
  let catalog = { models: [{ id: MODEL, label: 'Kimi for Coding' }, { id: 'k3', label: 'K3' }] }
  const h = await kimiService(t, {
    secrets: { KIMI_CODING_API_KEY: fakeKey('a') },
    files: { accounts: { version: 1, accounts: [kimiRecord('KIMI_CODING_API_KEY', { pinned: true })], removed: [] } },
    deps: { keyRoutes: { kimi: { route: 'forge-kimi', catalog: async () => { if (catalog === null) throw new Error('内层坏了'); return catalog } } } },
  })
  await h.api.setModel({ provider: 'kimi', model: 'k3' }, false).catch(() => {})
  const listed = (await h.api.models()).providers.find((provider) => provider.id === 'kimi')
  assert.equal(listed.state, 'available')
  assert.deepEqual(listed.models.map((model) => [model.id, model.enabled]), [[MODEL, true], ['k3', false]])
  catalog = { error: 'forge-kimi 不可用：载不到 DSH 的 pi 包（ERR_MODULE_NOT_FOUND）' }
  const missing = (await h.api.models()).providers.find((provider) => provider.id === 'kimi')
  assert.deepEqual([missing.state, missing.reason, missing.models.length], ['unknown', 'forge-kimi 不可用：载不到 DSH 的 pi 包（ERR_MODULE_NOT_FOUND）', 0])
  catalog = null
  const thrown = (await h.api.models()).providers.find((provider) => provider.id === 'kimi')
  assert.deepEqual([thrown.state, thrown.reason], ['unknown', '读取模型目录失败：内层坏了'])
  // 没给 catalog 的老接法照旧看 DSH 的路由（这里没有 llm：查不到）
  const plain = await kimiService(t)
  assert.equal((await plain.api.models()).providers.find((provider) => provider.id === 'kimi').reason, 'DSH 的模型服务不可用')
})

test('服务：setPolicy 改了 allowlist 也通知有 key 池的家（kimi）；只改额度池不通知', async (t) => {
  const h = await kimiService(t)
  await h.api.setPolicy({ limits: {} })
  assert.ok(!h.notified.includes('kimi'))
  await h.api.setPolicy({ allowlist: { [MODEL]: [] } })
  assert.ok(h.notified.includes('kimi'), JSON.stringify(h.notified))
})

test('服务：describe() 的告警带上 keyRoutes[家].status 那一句——内层的拒绝计数写出码与次数；没什么可说时不加；读它出错也写成一句', async (t) => {
  const stats = { constructions: 1, openStreamContexts: 0, refused: { NOT_IN_OWN_STEP: 2, KEY_MISMATCH: 1 }, replayDegraded: 0, replayDegradeNoContext: 0 }
  const state = { ok: true, inner: null, versions: { dshPi: '0.2.3-alpha.2', piAi: '1.6.0' }, warnings: [], stats: () => stats }
  const h = await kimiService(t, { deps: { keyRoutes: { kimi: { route: 'forge-kimi', status: () => kimiStatus(state) } } } })
  assert.ok(h.api.describe().warnings.includes('forge-kimi 的内层拒绝过请求：NOT_IN_OWN_STEP 2 次、KEY_MISMATCH 1 次（本插件的缺陷，请报告）'), JSON.stringify(h.api.describe().warnings))
  const quiet = await kimiService(t, { deps: { keyRoutes: { kimi: { route: 'forge-kimi', status: () => null } } } })
  assert.deepEqual(quiet.api.describe().warnings, [])
  const loading = await kimiService(t, { deps: { keyRoutes: { kimi: { route: 'forge-kimi', status: () => kimiStatus(null) } } } })
  assert.deepEqual(loading.api.describe().warnings, ['forge-kimi 载入中'])
  const broken = await kimiService(t, { deps: { keyRoutes: { kimi: { route: 'forge-kimi', status: () => { throw new Error('坏了') } } } } })
  assert.deepEqual(broken.api.describe().warnings, ['forge-kimi 的状态读不到（坏了）'])
})

test('服务：盘点里 kimi 一家带 routeStatus（插件入口的 keyRoutes.kimi.state：载入中、可用、不可用带原因），别家不带；不给、或它回的形状不对、读它出错时不带（面板不下结论）', async (t) => {
  const kimiOf = (inventory) => inventory.providers.find((provider) => provider.id === 'kimi')
  for (const status of [{ route: 'forge-kimi', state: 'loading' }, { route: 'forge-kimi', state: 'available' }, { route: 'forge-kimi', state: 'unavailable', reason: '载不到 DSH 的 pi 包（ERR_MODULE_NOT_FOUND）' }]) {
    const h = await kimiService(t, { deps: { keyRoutes: { kimi: { route: 'forge-kimi', state: () => status } } } })
    const inventory = await h.api.inventory()
    assert.deepEqual(kimiOf(inventory).routeStatus, status, status.state)
    assert.ok(inventory.providers.filter((provider) => provider.id !== 'kimi').every((provider) => !('routeStatus' in provider)), status.state + '：别家不带')
  }
  for (const [label, deps] of /** @type {const} */ ([['不给', {}], ['形状不对', { keyRoutes: { kimi: { route: 'forge-kimi', state: () => ({ route: 'forge-kimi', state: 'broken' }) } } }], ['读它出错', { keyRoutes: { kimi: { route: 'forge-kimi', state: () => { throw new Error('坏了') } } } }]])) {
    const h = await kimiService(t, { deps })
    assert.ok(!('routeStatus' in kimiOf(await h.api.inventory())), label)
  }
})

// 守门「起真插件入口的测试都先隔离官方 runtime」原来在这里（ea38f1d），只认单引号的 '../plugin.js' 与不带嵌套花括号的 apply(ctx, {…})；
// 换成 tests/isolation-guard.test.mjs：读语法树，跟着 helper 走，认不出的都算不过，守门本身也有一张表测着。
