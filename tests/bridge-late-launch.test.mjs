// @ts-check
// 孤儿防护体面收尾之后一个 CLI 都不起（claude-bridge 方案第 10 节「补三」，C3）：bridge/orphan-guard.js 的 accepting() 与驱动
// （bridge/drivers/claude.js）里问它的两处——把选项交给 SDK 之前、spawnClaudeCodeProcess 里。
// ① 收尾之后调 spawnClaudeCodeProcess（看守进程起不来的防护也一样）：不起、抛会话表拒收晚到原生的那个错；SDK 起进程时才撞上收尾的，open 以同一个错失败；
// ② 开会话停在取令牌、写种子文件的等待里，防护先收尾再放行：开会话失败，不碰 SDK、不起 CLI，名额与选号放掉，不换号、不记冷却，没有没人接的 rejection；
// ③ 一次性的那条路同样；④ 看守进程起不来（unavailable）时照旧起 CLI；⑤ 不带防护时照旧。
// SDK、起 CLI 与起看守进程的函数都是假的：不起进程、不连网；种子文件只写在测试自己的临时目录里，测完就删。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import fsPromises, { mkdtemp, readdir, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BridgeAdapter, CLAUDE_ROUTE } from '../bridge/adapter.js'
import { ClaudeDriver, ClaudeSession, EFFORTS } from '../bridge/drivers/claude.js'
import { createOrphanGuard } from '../bridge/orphan-guard.js'
import { BridgeRegistry } from '../bridge/registry.js'
import { BridgeStreamError } from '../bridge/stream.js'
import { toolNameTable } from '../bridge/tools.js'
import { FAKE_TOKEN_ACCOUNT, createScriptedClaudeSdk, fakeSpawn, resultSuccess, textSampling } from './fakes/scripted-claude-sdk.js'
import { MemoryRuntimePool } from './fakes/memory-runtime-pool.js'

/** @import { OrphanGuard } from '../bridge/orphan-guard.js' */
/** @import { OpenSpec } from '../types/runtime-driver.js' */

const MODEL = 'claude-sonnet-5-5'
const ACCOUNT_A = 'claude:fake-a'
const ACCOUNT_B = 'claude:fake-b'
const WAIT_MS = 2000
const CLOSED = '订阅桥已关闭'
const PARENT = Object.freeze({ PATH: '/usr/bin:/bin', HOME: '/nonexistent/home' })

/** 一份防护，看守进程是假的（broken：起不来）。 @param {{ broken?: boolean }} [o] */
function guardOf(o = {}) {
  let watchers = 0
  const guard = createOrphanGuard({
    parentEnv: PARENT, platform: 'linux', electron: false,
    spawn: () => {
      if (o.broken === true) throw new Error('EAGAIN')
      watchers += 1
      const child = /** @type {any} */ (new EventEmitter())
      child.pid = 900_000 + watchers
      child.unref = () => {}
      child.stdin = Object.assign(new EventEmitter(), { write: () => true, unref: () => {} })
      return child
    },
  })
  return { guard, watchers: () => watchers }
}

/** 会话表拒收晚到的原生时抛的那个错：类、码（自有的 code 与 failure 一致）、原话。 @param {unknown} error */
function isClosedError(error) {
  assert.ok(error instanceof BridgeStreamError, '抛的不是 BridgeStreamError：' + String(error))
  const thrown = /** @type {any} */ (error)
  assert.deepEqual([thrown.code, thrown.failure.code, thrown.message], ['TRANSPORT', 'TRANSPORT', CLOSED])
  return true
}

/** 这段时间里没人接的 rejection。 @param {import('node:test').TestContext} t */
function unhandledIn(t) {
  /** @type {string[]} */
  const seen = []
  const on = (/** @type {any} */ reason) => { seen.push(String(reason?.message ?? reason)) }
  process.on('unhandledRejection', on)
  t.after(() => { process.off('unhandledRejection', on) })
  return seen
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

/** 限时等。 @template T @param {Promise<T>} promise @param {string} what @returns {Promise<T>} */
async function within(promise, what) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('等不到：' + what)), WAIT_MS) })
  return /** @type {T} */ (await Promise.race([promise, late]).finally(() => clearTimeout(timer)))
}

/** 一道闸：走到了就让 reached 落定，open 了才放行。 */
function gateOf() {
  /** @type {() => void} */
  let arrive = () => {}
  /** @type {() => void} */
  let open = () => {}
  const reached = new Promise((resolve) => { arrive = () => resolve(undefined) })
  const opened = new Promise((resolve) => { open = () => resolve(undefined) })
  return { reached, open: () => open(), pass: async () => { arrive(); await opened } }
}

/** @param {Partial<OpenSpec>} [over] @returns {OpenSpec} */
const specOf = (over = {}) => ({
  account: { accountId: ACCOUNT_A, configDir: '/nonexistent/claude-slots/fake-a', auth: 'login' }, model: MODEL, system: '测试：系统提示', tools: [], seed: [],
  start: { prompt: [{ type: 'text', text: '测试：第一句' }] }, ...over,
})
const SPAWN_OPTIONS = Object.freeze({ command: '/nonexistent/claude', args: ['--a'], cwd: '/nonexistent/cwd', env: { PATH: '/usr/bin' }, signal: new AbortController().signal })

// ── ① ──

test('防护收尾之后调 spawnClaudeCodeProcess：不起 CLI，抛会话表拒收晚到原生的那个错；看守进程起过、没起过都一样', () => {
  for (const started of [false, true]) {
    const g = guardOf()
    if (started) g.guard.beforeSpawn()
    const cli = fakeSpawn()
    const session = new ClaudeSession(toolNameTable([]), cli.spawn, null, 'fresh', g.guard)
    assert.equal(g.guard.accepting(), true)
    g.guard.shutdown()
    assert.equal(g.guard.accepting(), false)
    assert.throws(() => session.spawnClaudeCodeProcess(SPAWN_OPTIONS), isClosedError)
    assert.equal(cli.calls.length, 0)
    assert.equal(g.watchers(), started ? 1 : 0, '也没有为它再起看守进程')
  }
})

test('SDK 真要起 CLI 时防护才收尾（前一问已经过了）：query() 当场抛出去，open 以同一个错失败，不起 CLI，没有没人接的 rejection', async (t) => {
  const unhandled = unhandledIn(t)
  const g = guardOf()
  const cli = fakeSpawn()
  const inner = createScriptedClaudeSdk({ turns: [[...textSampling('不该交出'), resultSuccess()]] })
  let queries = 0
  const driver = new ClaudeDriver({
    loadSdk: async () => {
      const sdk = await inner.loadSdk()
      return { ...sdk, query: (params) => { queries += 1; g.guard.shutdown(); return sdk.query(params) } }
    },
    resolveToken: async () => 'fixture-token-not-used', instanceId: 'inst-0001', runtimeCwd: '/nonexistent/forge-state/runtime-cwd', parentEnv: { ...PARENT }, spawn: cli.spawn, orphanGuard: g.guard,
  })
  await assert.rejects(within(driver.open(specOf()), 'open 落定'), isClosedError)
  await settle()
  assert.equal(queries, 1)
  assert.equal(cli.calls.length, 0)
  assert.deepEqual(unhandled, [])
})

test('看守进程起不来（unavailable）的防护，收尾之后同样不收：收尾之前照旧起 CLI，之后不起、抛同一个错，也不再试着起看守进程', () => {
  const g = guardOf({ broken: true })
  const cli = fakeSpawn()
  const session = new ClaudeSession(toolNameTable([]), cli.spawn, null, 'fresh', g.guard)
  session.spawnClaudeCodeProcess(SPAWN_OPTIONS)
  assert.equal(cli.calls.length, 1, '收尾之前照旧起')
  assert.equal(g.guard.status().state, 'unavailable')
  assert.equal(g.guard.accepting(), true)
  g.guard.shutdown()
  assert.equal(g.guard.accepting(), false)
  assert.throws(() => session.spawnClaudeCodeProcess(SPAWN_OPTIONS), isClosedError)
  assert.equal(cli.calls.length, 1, '收尾之后不起')
  assert.deepEqual(g.guard.status(), { state: 'idle' }, '没有再去起看守进程（再试会又写成 unavailable）')
})

// ── ②③：经适配器、会话表与号池 ──

/**
 * 真的适配器、会话表与驱动，假 SDK、假 spawn、内存号池（「主动换号」开着、另有一个可用的号：这种失败也不许换）。
 * @param {import('node:test').TestContext} t
 * @param {{ guard: OrphanGuard | null, auth: 'login' | 'token', configDir: string, token?: () => Promise<void> }} o
 */
function adapterRig(t, o) {
  const sdk = createScriptedClaudeSdk({ turns: [[...textSampling('好'), resultSuccess()]], ...(o.auth === 'token' ? { account: FAKE_TOKEN_ACCOUNT } : {}) })
  const cli = fakeSpawn()
  const memory = new MemoryRuntimePool({
    accounts: [{ accountId: ACCOUNT_A, auth: o.auth, token: 'fixture-a' }, { accountId: ACCOUNT_B, auth: o.auth, token: 'fixture-b' }], current: ACCOUNT_A, autoSwitch: () => true,
  })
  /** 号池上发生的事。 @type {string[]} */
  const asked = []
  const pool = /** @type {any} */ ({
    ...memory,
    acquire: async (/** @type {any} */ req) => { const got = await memory.acquire(req); asked.push('acquire:' + got.accountId); return got },
    release: async (/** @type {string} */ id) => { asked.push('release'); return memory.release(id) },
    launch: async (/** @type {string} */ id) => ({ ...(await memory.launch(id)), configDir: o.configDir }),
    failBeforeOutput: async (/** @type {string} */ id, /** @type {any} */ f) => { asked.push('failBeforeOutput'); return memory.failBeforeOutput(id, f) },
    failAfterOutput: async (/** @type {string} */ id, /** @type {any} */ f) => { asked.push('failAfterOutput'); return memory.failAfterOutput(id, f) },
    reportAuthLost: async (/** @type {string} */ id, /** @type {string} */ m) => { asked.push('reportAuthLost'); return memory.reportAuthLost(id, m) },
  })
  /** query() 被调的次数（假 SDK 自己只记起成了的）。 */
  const walked = { queries: 0 }
  const driver = new ClaudeDriver({
    loadSdk: async () => {
      const loaded = await sdk.loadSdk()
      return { ...loaded, query: (params) => { walked.queries += 1; return loaded.query(params) } }
    },
    resolveToken: async () => { await o.token?.(); return 'fixture-token-value' }, instanceId: 'inst-0001', runtimeCwd: '/nonexistent/forge-state/runtime-cwd',
    parentEnv: { ...PARENT }, spawn: cli.spawn, orphanGuard: o.guard,
  })
  const registry = new BridgeRegistry({ cleanupStepMs: 50 })
  const adapter = new BridgeAdapter({
    route: CLAUDE_ROUTE, provider: 'claude', driver, registry, pool: async () => pool, autoSwitch: () => true, catalog: async () => [], efforts: EFFORTS, cleanupStepMs: 50, logger: { warn: () => {} },
  })
  t.after(async () => {
    adapter.dispose()
    await registry.closeAll('test')
  })
  return { walked, cli, memory, asked, registry, adapter }
}

const user = (/** @type {string} */ id, /** @type {string} */ text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const said = (/** @type {string} */ id, /** @type {string} */ text) => ({ id, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: CLAUDE_ROUTE, model: MODEL } })
/** 要写种子的（历史里已有一轮）、不写种子的、一次性的。 */
const REQUESTS = {
  seeded: { sessionId: 's1', model: MODEL, tools: [], messages: [user('u1', '你好'), said('a1', '好'), user('u2', '再说一句')] },
  fresh: { sessionId: 's1', model: MODEL, tools: [], messages: [user('u1', '你好')] },
  oneShot: { sessionId: 's1', purpose: 'compaction', model: MODEL, messages: [user('u1', '你好')] },
}

/** 种子文件那一步的等待：写 dir 下的文件之前先过闸（真的 writeFile 照常写）。 @param {import('node:test').TestContext} t @param {string} dir @param {() => Promise<void>} pass */
function gateSeedWrites(t, dir, pass) {
  const real = fsPromises.writeFile
  /** @param {Parameters<typeof real>} args */
  const gated = async (...args) => {
    if (String(args[0]).startsWith(dir)) await pass()
    return real(...args)
  }
  /** @type {any} */ (fsPromises).writeFile = gated
  syncBuiltinESMExports()
  t.after(() => { /** @type {any} */ (fsPromises).writeFile = real; syncBuiltinESMExports() })
}

/** 一份请求停在等待里、防护收尾之后才放行，核它怎样收场。 @param {import('node:test').TestContext} t @param {{ request: any, wait: 'token' | 'seed', reload: boolean }} o */
async function lateLaunch(t, o) {
  const unhandled = unhandledIn(t)
  const configDir = await mkdtemp(join(tmpdir(), 'forge-late-launch-'))
  t.after(() => rm(configDir, { recursive: true, force: true }))
  const gate = gateOf()
  const g = guardOf()
  if (o.wait === 'seed') gateSeedWrites(t, configDir, gate.pass)
  const r = adapterRig(t, { guard: g.guard, auth: o.wait === 'token' ? 'token' : 'login', configDir, ...(o.wait === 'token' ? { token: gate.pass } : {}) })
  const stream = r.adapter.stream(o.request)
  const first = stream.next().then((value) => ({ value, error: null }), (error) => ({ value: null, error }))
  await within(gate.reached, '停在等待里')
  assert.equal(r.registry.processes, 1, '占着一个名额')
  if (o.reload) {
    // 插件入口收尾的次序：适配器、会话表，再是防护。
    r.adapter.dispose()
    void r.registry.closeAll('reload')
  }
  g.guard.shutdown()
  gate.open()
  const got = await within(first, '第一次 next() 落定')
  await settle()
  if (o.reload) assert.equal(got.error?.code, 'TRANSPORT', '收尾了的适配器照旧以 TRANSPORT 结束在途的流')
  else isClosedError(got.error)
  assert.deepEqual(await stream.next(), { done: true, value: undefined })
  assert.equal(r.walked.queries, 0, '不碰 SDK')
  assert.equal(r.cli.calls.length, 0, '不起 CLI')
  assert.equal(g.watchers(), 0)
  assert.equal(r.registry.processes, 0, '名额放掉了')
  assert.deepEqual(r.asked, ['acquire:' + ACCOUNT_A, 'release'], '只选一次号、放掉一次，不换号、不交失败')
  assert.equal(await r.memory.current(), ACCOUNT_A)
  assert.equal(r.memory.cooldownOf(ACCOUNT_A, MODEL), null)
  assert.deepEqual(unhandled, [])
  if (o.wait === 'seed') {
    const projects = join(configDir, 'projects')
    assert.deepEqual(existsSync(projects) ? await readdir(projects) : [], [], '写好的种子文件删掉了')
  }
}

for (const reload of [false, true]) {
  const order = reload ? '插件收尾（适配器、会话表、防护依次收）' : '只有防护收尾'
  test(`开会话停在取令牌里、${order}之后才放行：失败，不碰 SDK、不起 CLI，名额与选号放掉，不换号、不记冷却`, (t) => lateLaunch(t, { request: REQUESTS.fresh, wait: 'token', reload }))
  test(`开会话停在写种子文件里、${order}之后才放行：同样失败，写好的种子文件删掉`, (t) => lateLaunch(t, { request: REQUESTS.seeded, wait: 'seed', reload }))
  test(`一次性调用停在取令牌里、${order}之后才放行：同样失败`, (t) => lateLaunch(t, { request: REQUESTS.oneShot, wait: 'token', reload }))
}

// ── ④⑤ ──

test('看守进程起不来（unavailable）时照旧收、照旧起 CLI；不带防护时照旧；带着好的防护、没收尾时照旧', async (t) => {
  const broken = guardOf({ broken: true })
  for (const [name, guard] of /** @type {Array<[string, OrphanGuard | null]>} */ ([['unavailable', broken.guard], ['没有防护', null], ['active', guardOf().guard]])) {
    for (const request of [REQUESTS.fresh, REQUESTS.oneShot]) {
      const r = adapterRig(t, { guard, auth: 'login', configDir: '/nonexistent/claude-slots/fake-a' })
      let text = ''
      await within((async () => { for await (const chunk of r.adapter.stream(request)) if (chunk.type === 'text-delta') text += chunk.text })(), name + ' 答完')
      assert.equal(text, '好', name)
      assert.equal(r.cli.calls.length, 1, name)
    }
  }
  assert.equal(broken.guard.status().state, 'unavailable')
  assert.equal(broken.guard.accepting(), true, '起不来看守进程不等于不收')
})
