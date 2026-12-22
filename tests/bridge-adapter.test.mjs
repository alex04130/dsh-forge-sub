// @ts-check
// BridgeAdapter（claude-bridge 方案 B11；03 §2.1、§4.1–§4.5；MB §2.6、§5.2）对 ScriptedDriver 与内存号池跑：路由（主路径 rebuild → new-turn、
// 带 purpose 或没有 sessionId 的走一次性路径）、选号失败的映射（含没有当前号）、首块之前额度用尽换号与首块之后不换、别的失败原样交、
// 已取消的 signal 不选号不起进程、一次性的 compaction 与 session-title、一次性选项的互斥（经 ClaudeDriver 接假 SDK）、G13 的目录与
// resolveModel、重试策略（含 TRANSPORT）、插件重载时在途的流以 TRANSPORT 结束（G38）、SDK 载不到（G24）、起原生与挂流之间的竞争
// （取消后重发、取消落在挂流之前、session/disposed），以及 bridge 配置段的校验。
// 不起进程、不连网、不载入真 SDK、不写盘；账号、令牌、路径都是编的。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BridgeAdapter, CLAUDE_ROUTE, DEFAULT_CONTEXT_WINDOW, catalogModels } from '../bridge/adapter.js'
import { BridgeRegistry } from '../bridge/registry.js'
import { BRIDGE_RETRY_POLICY } from '../bridge/retry-policy.js'
import { ClaudeDriver, EFFORTS, MAX_OUTPUT_ENV, ONE_SHOT_OPTION_KEYS, assertOneShotOptions, claudeOneShotOptions } from '../bridge/drivers/claude.js'
import { ServiceError } from '../core/errors.js'
import { NO_CURRENT_ACCOUNT } from '../core/selection.js'
import { DEFAULTS, normalizeConfig } from '../host/config.js'
import { AGY_TRAITS, CLAUDE_TRAITS, ScriptedDriver } from './fakes/scripted-driver.js'
import { MemoryRuntimePool } from './fakes/memory-runtime-pool.js'
import { createScriptedClaudeSdk, fakeSpawn, textSampling, resultSuccess } from './fakes/scripted-claude-sdk.js'

/** @import { RuntimeDriver, OpenSpec, OneShotSpec } from '../types/runtime-driver.js' */
/** @import { ScriptStep, ScriptedSession } from './fakes/scripted-driver.js' */
/** @import { StreamChunk } from '../bridge/chunks.js' */
/** @import { DshMessage } from '../bridge/ledger.js' */
/** @import { CatalogEntry } from '../bridge/adapter.js' */

const MODEL = 'claude-sonnet-5-5'
const ACCOUNT_A = 'claude:fake-a'
const ACCOUNT_B = 'claude:fake-b'
/** 该落定的最多等这么久（真时间）。 */
const WAIT_MS = 2000

// —— DSH 形状的消息 ——

/** @param {string} id @param {string} text @returns {DshMessage} */
const sys = (id, text) => ({ id, role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } })
/** @param {string} id @param {string} text @returns {DshMessage} */
const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
/** @param {string} id @param {{ text?: string, calls?: string[], nonce?: string }} o @returns {DshMessage} */
const asst = (id, o) => ({
  id,
  role: 'assistant',
  content: [
    ...(o.text === undefined ? [] : [{ type: 'text', text: o.text }]),
    ...(o.calls ?? []).map((callId) => ({ type: 'tool-call', id: callId, name: 'read', arguments: JSON.stringify({ path: callId }) })),
  ],
  source: { kind: 'model', provider: CLAUDE_ROUTE, model: MODEL, ...(o.nonce === undefined ? {} : { replayState: { response: { nonce: o.nonce } } }) },
})
/** @param {string} id @param {string} callId @param {string} text @returns {DshMessage} */
const result = (id, callId, text) => ({ id, role: 'tool', toolCallId: callId, isError: false, content: [{ type: 'text', text }], source: { kind: 'tool', callId } })

const TOOLS = [{ name: 'read', description: '读一个文件', parameters: { type: 'object', properties: { path: { type: 'string' } } } }]

// —— 剧本 ——

/** @param {string} text @returns {ScriptStep[]} */
const answer = (text) => [
  { type: 'block-start', block: 'text' }, { type: 'text', delta: text }, { type: 'block-end' },
  { type: 'usage', inputTokens: 5, outputTokens: 1 }, { type: 'turn-end', reason: 'stop' },
]
/** @param {number} [retryAfterMs] @returns {ScriptStep[]} */
const quotaBeforeOutput = (retryAfterMs = 60_000) => [{ type: 'failure', code: 'ACCOUNT_QUOTA', message: '额度用完（编的）', scope: 'account', retryAfterMs }]

/** 每打开一个会话用下一份剧本的运行时（ScriptedDriver 每个会话都从头演同一份剧本，换号要两份）。 @param {ScriptStep[][][]} scripts */
function multiDriver(scripts) {
  const drivers = scripts.map((turns) => new ScriptedDriver({ turns }))
  let next = 0
  const pick = () => drivers[Math.min(next++, drivers.length - 1)]
  const driver = {
    id: /** @type {const} */ ('claude'),
    traits: CLAUDE_TRAITS,
    ready: async () => {},
    /** @param {OpenSpec} spec */
    open: (spec) => pick().open(spec),
    /** @param {OneShotSpec} spec */
    oneShot: (spec) => pick().oneShot(spec),
  }
  return { driver: /** @type {RuntimeDriver} */ (driver), sessions: () => drivers.flatMap((entry) => entry.sessions) }
}

/** @type {CatalogEntry[]} */
const CATALOG = [
  { id: 'sonnet', label: 'Sonnet 5.5', resolved: MODEL, efforts: ['low', 'medium', 'high', 'turbo'] },
  { id: 'opus', label: 'Opus 5.5', resolved: 'claude-opus-5-5', efforts: ['max', 'low'] },
  // 同一个带版本的 id 又出现一次（另一个账号的目录）：档位并起来，名字取先见到的。
  { id: 'claude-opus-5-5', label: '另一个名字', resolved: 'claude-opus-5-5', efforts: ['xhigh'] },
  // 没有带版本的 id：不列。
  { id: 'haiku', label: 'Haiku' },
]

/**
 * 一套适配器：会话表、号池、运行时都是假的。
 * @param {import('node:test').TestContext} t
 * @param {{ driver?: RuntimeDriver, scripts?: ScriptStep[][][], turns?: ScriptStep[][], autoSwitch?: boolean, current?: string | null,
 *   pool?: (pool: MemoryRuntimePool) => any, catalog?: () => Promise<CatalogEntry[]>, contextWindows?: Record<string, number>,
 *   caps?: { softCap: number, hardCap: number } }} [o]
 */
function rig(t, o = {}) {
  let now = 1_000_000
  const clock = { now: () => now, advance: (/** @type {number} */ ms) => { now += ms } }
  const switchOn = { value: o.autoSwitch ?? false }
  const memory = new MemoryRuntimePool({
    accounts: [{ accountId: ACCOUNT_A }, { accountId: ACCOUNT_B }],
    current: o.current === undefined ? ACCOUNT_A : o.current,
    autoSwitch: () => switchOn.value,
    now: clock.now,
  })
  const pool = o.pool === undefined ? memory : o.pool(memory)
  const scripted = o.driver === undefined && o.scripts === undefined ? new ScriptedDriver({ turns: o.turns ?? [answer('好')] }) : null
  const multi = o.scripts === undefined ? null : multiDriver(o.scripts)
  const driver = o.driver ?? multi?.driver ?? /** @type {ScriptedDriver} */ (scripted)
  const registry = new BridgeRegistry({ cleanupStepMs: 50, ...o.caps })
  let nonces = 0
  const adapter = new BridgeAdapter({
    route: CLAUDE_ROUTE,
    provider: 'claude',
    driver,
    registry,
    pool: async () => pool,
    autoSwitch: () => switchOn.value,
    catalog: o.catalog ?? (async () => CATALOG),
    efforts: EFFORTS,
    ...(o.contextWindows === undefined ? {} : { contextWindows: o.contextWindows }),
    cleanupStepMs: 50,
    now: clock.now,
    nonce: () => 'nonce-' + (nonces += 1),
    logger: { warn: () => {} },
  })
  t.after(async () => {
    adapter.dispose()
    await registry.closeAll('test')
  })
  /** @type {() => ScriptedSession[]} */
  const sessions = () => (scripted !== null ? scripted.sessions : multi !== null ? /** @type {ScriptedSession[]} */ (multi.sessions()) : [])
  return { adapter, registry, memory, pool, scripted, sessions, clock, switchOn }
}

/**
 * 读完一个流（限时）：交出的块与结束时的错误。
 * @param {AsyncIterableIterator<StreamChunk>} stream
 * @returns {Promise<{ chunks: StreamChunk[], error: any }>}
 */
async function drain(stream) {
  /** @type {StreamChunk[]} */
  const chunks = []
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('流在 ' + WAIT_MS + ' ms 内没有结束')), WAIT_MS) })
  try {
    await Promise.race([(async () => { for await (const chunk of stream) chunks.push(chunk) })(), timeout])
    return { chunks, error: null }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('流在 ')) throw error
    return { chunks, error }
  } finally {
    clearTimeout(timer)
  }
}

/** @param {StreamChunk[]} chunks */
const textOf = (chunks) => chunks.map((chunk) => (chunk.type === 'text-delta' ? chunk.text : '')).join('')

/** 主路径的请求。 @param {DshMessage[]} messages @param {Record<string, unknown>} [over] */
const mainRequest = (messages, over = {}) => ({ sessionId: 's1', model: MODEL, messages, tools: TOOLS, ...over })

// ── 路由 ──

test('路由：有 sessionId、没有 purpose 走主路径（从 none 起 rebuild 起原生），下一回合 new-turn 推给同一个原生；finish 带 replayState.response.nonce', async (t) => {
  const r = rig(t, { turns: [answer('好'), answer('再见')] })
  // DSH 带了档位就照传给原生（G13）。
  const first = await drain(r.adapter.stream(mainRequest([sys('s0', '你是助手。'), user('u1', '你好')], { reasoningEffort: 'high' })))
  assert.equal(first.error, null)
  assert.equal(textOf(first.chunks), '好')
  const finish = first.chunks.at(-1)
  assert.deepEqual(finish, { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { nonce: 'nonce-1' } } })
  assert.equal(r.sessions().length, 1)
  const spec = /** @type {OpenSpec} */ (r.sessions()[0].spec)
  assert.equal(spec.model, MODEL)
  assert.equal(spec.effort, 'high')
  assert.equal(spec.account.accountId, ACCOUNT_A)
  assert.equal(spec.account.configDir, '/nonexistent/claude-slots/' + ACCOUNT_A)
  assert.deepEqual(spec.tools.map((tool) => tool.name), ['read'])
  assert.ok('prompt' in spec.start)
  assert.equal(r.scripted?.oneShots.length, 0)

  // DSH 带着 nonce 回来（占位认领），再加一句：同一个原生上开新回合。
  const second = await drain(r.adapter.stream(mainRequest([sys('s0', '你是助手。'), user('u1', '你好'), asst('a1', { text: '好', nonce: 'nonce-1' }), user('u2', '再说一句')], { reasoningEffort: 'high' })))
  assert.equal(second.error, null)
  assert.equal(textOf(second.chunks), '再见')
  assert.equal(r.sessions().length, 1, '没有重建')
  assert.deepEqual(r.sessions()[0].pushed.map((items) => items.map((item) => item.text).join('|')), ['再说一句'])
})

test('路由：带 purpose 的、没有 sessionId 的都走一次性路径（driver.oneShot），不碰会话表里这个会话的原生', async (t) => {
  const r = rig(t, { turns: [answer('标题')] })
  const titled = await drain(r.adapter.stream({ sessionId: 's1', purpose: 'session-title', model: MODEL, messages: [user('u1', '帮我写个排序')] }))
  assert.equal(titled.error, null)
  assert.equal(textOf(titled.chunks), '标题')
  const bare = await drain(r.adapter.stream({ model: MODEL, messages: [user('u1', '没有会话的一次性调用')] }))
  assert.equal(bare.error, null)
  assert.equal(r.scripted?.oneShots.length, 2)
  assert.equal(r.registry.get('s1', CLAUDE_ROUTE), undefined, '一次性路径不建会话表项')
})

// ── 选号失败 ──

test('选号失败的映射：没有当前号 → MISSING_CREDENTIAL（开关两种情形一样），停用的模型 UNKNOWN_MODEL，allowlist 不放行 MISSING_CREDENTIAL，别的 UNKNOWN', async (t) => {
  for (const autoSwitch of [false, true]) {
    const r = rig(t, { current: null, autoSwitch })
    const { error } = await drain(r.adapter.stream(mainRequest([user('u1', '你好')])))
    assert.equal(error?.code, 'MISSING_CREDENTIAL', 'autoSwitch=' + autoSwitch)
    assert.equal(error?.failure?.code, 'MISSING_CREDENTIAL')
    assert.match(error.message, /还没有设为当前的账号/)
    assert.equal(r.sessions().length, 0)
  }
  /** @type {Array<[unknown, string]>} */
  const cases = [
    [new ServiceError('POOL_EXHAUSTED', '没有当前号', { reason: NO_CURRENT_ACCOUNT }), 'MISSING_CREDENTIAL'],
    [new ServiceError('UNKNOWN_MODEL', '这个模型已被停用：' + MODEL), 'UNKNOWN_MODEL'],
    [new ServiceError('MODEL_NO_ALLOWED_ACCOUNT', 'allowlist 不放行'), 'MISSING_CREDENTIAL'],
    [new ServiceError('POOL_EXHAUSTED', '都停用了', { excluded: [{ accountId: ACCOUNT_A, reason: 'DISABLED' }] }), 'UNKNOWN'],
    [new Error('号池里出了别的事'), 'UNKNOWN'],
  ]
  for (const [thrown, code] of cases) {
    const r = rig(t, { pool: (memory) => ({ ...memory, acquire: async () => { throw thrown } }) })
    const { error } = await drain(r.adapter.stream(mainRequest([user('u1', '你好')])))
    assert.equal(error?.code, code, String(/** @type {Error} */ (thrown).message))
    assert.equal(error?.failure?.code, code)
  }
})

test('选号时因额度选不出：开关关着 → ACCOUNT_QUOTA；开着而 120 秒内恢复 → 带等待的 RATE_LIMIT；更久 → ACCOUNT_QUOTA', async (t) => {
  // 开关关着：当前号冷却中。
  const off = rig(t, { turns: [quotaBeforeOutput(60_000)] })
  const failed = await drain(off.adapter.stream(mainRequest([user('u1', '你好')])))
  assert.equal(failed.error?.code, 'ACCOUNT_QUOTA')
  const again = await drain(off.adapter.stream(mainRequest([user('u1', '你好')], { sessionId: 's2' })))
  assert.equal(again.error?.code, 'ACCOUNT_QUOTA')
  assert.match(again.error.message, /「主动换号」关着/)

  // 开着：两个号都冷却，最早 60 秒后恢复。
  const soon = rig(t, { autoSwitch: true, scripts: [[quotaBeforeOutput(60_000)], [quotaBeforeOutput(90_000)]] })
  const both = await drain(soon.adapter.stream(mainRequest([user('u1', '你好')])))
  assert.equal(both.error?.code, 'RATE_LIMIT')
  assert.equal(both.error?.failure?.providerRetryAfterMs, 60_000)
  const next = await drain(soon.adapter.stream(mainRequest([user('u1', '你好')], { sessionId: 's2' })))
  assert.equal(next.error?.code, 'RATE_LIMIT', '选号时选不出也照同一规矩')
  assert.equal(next.error?.failure?.providerRetryAfterMs, 60_000)

  // 开着：最早也要 10 分钟后。
  const late = rig(t, { autoSwitch: true, scripts: [[quotaBeforeOutput(600_000)], [quotaBeforeOutput(700_000)]] })
  const far = await drain(late.adapter.stream(mainRequest([user('u1', '你好')])))
  assert.equal(far.error?.code, 'ACCOUNT_QUOTA')
  assert.equal(far.error?.failure?.providerRetryAfterMs, undefined)
})

// ── 首块之前、之后 ──

test('首块之前额度用尽、开着自动切换：同一次 stream() 里换下一个号重建重发，旧号记冷却；关着就照实 ACCOUNT_QUOTA、不换', async (t) => {
  const r = rig(t, { autoSwitch: true, scripts: [[quotaBeforeOutput()], [answer('换号后')]] })
  const { chunks, error } = await drain(r.adapter.stream(mainRequest([user('u1', '你好')])))
  assert.equal(error, null)
  assert.equal(textOf(chunks), '换号后')
  assert.deepEqual(r.sessions().map((session) => /** @type {OpenSpec} */ (session.spec).account.accountId), [ACCOUNT_A, ACCOUNT_B])
  assert.ok((r.memory.cooldownOf(ACCOUNT_A) ?? 0) > r.clock.now())

  const off = rig(t, { autoSwitch: false, scripts: [[quotaBeforeOutput()], [answer('不该到这里')]] })
  const failed = await drain(off.adapter.stream(mainRequest([user('u1', '你好')])))
  assert.equal(failed.error?.code, 'ACCOUNT_QUOTA')
  assert.equal(off.sessions().length, 1, '关着不换号')
})

test('首块之后额度用尽：从不重发、不换号，原样交 ACCOUNT_QUOTA；号池只记冷却', async (t) => {
  const r = rig(t, {
    autoSwitch: true,
    scripts: [[[{ type: 'block-start', block: 'text' }, { type: 'text', delta: '半句' }, { type: 'failure', code: 'ACCOUNT_QUOTA', message: '额度用完（编的）', scope: 'account', retryAfterMs: 60_000 }]], [answer('不该到这里')]],
  })
  const { chunks, error } = await drain(r.adapter.stream(mainRequest([user('u1', '你好')])))
  assert.equal(textOf(chunks), '半句')
  assert.equal(error?.code, 'ACCOUNT_QUOTA')
  assert.equal(r.sessions().length, 1)
  assert.ok((r.memory.cooldownOf(ACCOUNT_A) ?? 0) > r.clock.now())
})

test('别的失败（限流、上游忙、服务端）首块之前也原码原样交：不换号、不记冷却；登录失效只标出', async (t) => {
  for (const code of ['RATE_LIMIT', 'SERVER', 'OVERLOADED', 'ACCOUNT_SIGN_IN_REQUIRED']) {
    const r = rig(t, { autoSwitch: true, scripts: [[[{ type: 'failure', code, message: '编的失败', scope: null }]], [answer('不该到这里')]] })
    const { error } = await drain(r.adapter.stream(mainRequest([user('u1', '你好')])))
    assert.equal(error?.code, code)
    assert.equal(r.sessions().length, 1, code + '：不换号')
    assert.equal(r.memory.cooldownOf(ACCOUNT_A), null, code + '：不记冷却')
    if (code === 'ACCOUNT_SIGN_IN_REQUIRED') assert.ok(ACCOUNT_A in r.memory.authLost())
    else assert.deepEqual(r.memory.authLost(), {})
  }
})

test('回合收尾而一块内容都没有：EMPTY_RESPONSE（可重试）', async (t) => {
  const r = rig(t, { turns: [[{ type: 'usage', inputTokens: 5, outputTokens: 0 }, { type: 'turn-end', reason: 'stop' }]] })
  const { error } = await drain(r.adapter.stream(mainRequest([user('u1', '你好')])))
  assert.equal(error?.code, 'EMPTY_RESPONSE')
  assert.ok(BRIDGE_RETRY_POLICY.retryableCodes.includes('EMPTY_RESPONSE'))
})

test('已取消的 signal：不选号、不起进程，抛 ABORTED', async (t) => {
  /** @type {string[]} */
  const asked = []
  const r = rig(t, { pool: (memory) => ({ ...memory, acquire: async (/** @type {any} */ req) => { asked.push(req.model); return memory.acquire(req) } }) })
  const controller = new AbortController()
  controller.abort()
  for (const over of [{}, { purpose: 'compaction' }]) {
    const { error } = await drain(r.adapter.stream(mainRequest([user('u1', '你好')], { signal: controller.signal, ...over })))
    assert.equal(error?.code, 'ABORTED')
  }
  assert.deepEqual(asked, [])
  assert.equal(r.sessions().length, 0)
  assert.equal(r.scripted?.readies, 0)
})

// ── 一次性路径 ──

test('一次性 compaction：整段历史写成一段文字交给 driver.oneShot（system、调用、结果、maxTokens），临时进程用完就关', async (t) => {
  const r = rig(t, { turns: [answer('摘要')] })
  const messages = [
    sys('s0', '你是助手。'), user('u1', '读一下 a'), asst('a1', { text: '好', calls: ['c1'] }), result('t1', 'c1', '文件内容'), user('u2', '总结一下'),
  ]
  const { chunks, error } = await drain(r.adapter.stream({ sessionId: 's1', purpose: 'compaction', model: MODEL, messages, maxTokens: 2000, reasoningEffort: 'high' }))
  assert.equal(error, null)
  assert.equal(textOf(chunks), '摘要')
  const session = /** @type {ScriptedSession} */ (r.scripted?.oneShots[0])
  const spec = /** @type {OneShotSpec} */ (session.spec)
  assert.equal(spec.system, '你是助手。')
  assert.equal(spec.prompt, '[user]\n  读一下 a\n\n[assistant]\n  好\n[tool call c1] read {"path":"c1"}\n\n[tool result c1]\n  文件内容\n\n[user]\n  总结一下')
  assert.equal(spec.maxTokens, 2000)
  assert.equal(spec.effort, 'high')
  assert.equal(spec.account.accountId, ACCOUNT_A)
  // 流结束就关临时进程（下一拍）。
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(session.closes >= 1 || session.returned)
  assert.equal(r.registry.get('s1', CLAUDE_ROUTE), undefined)
})

test('一次性 session-title：只有一句 user 时 prompt 就是那一句，没有 maxTokens 就不带', async (t) => {
  const r = rig(t, { turns: [answer('排序函数')] })
  const { chunks, error } = await drain(r.adapter.stream({ sessionId: 's1', purpose: 'session-title', model: MODEL, system: '起一个短标题。', messages: [user('u1', '帮我写个排序')] }))
  assert.equal(error, null)
  assert.equal(textOf(chunks), '排序函数')
  const spec = /** @type {OneShotSpec} */ (r.scripted?.oneShots[0].spec)
  assert.equal(spec.system, '起一个短标题。')
  assert.equal(spec.prompt, '[user]\n  帮我写个排序')
  assert.equal('maxTokens' in spec, false)
  assert.equal('effort' in spec, false)
})

test('一次性选项（经 ClaudeDriver 接假 SDK）：persistSession:false、maxTurns 1、tools []、没有 mcpServers 与 resume、MAX_OUTPUT_TOKENS 进环境；不收另一种存法', async (t) => {
  const sdk = createScriptedClaudeSdk({ turns: [[...textSampling('标题'), resultSuccess()]] })
  const spawn = fakeSpawn()
  const driver = new ClaudeDriver({
    loadSdk: sdk.loadSdk, resolveToken: async () => 'fixture-token-not-used', instanceId: 'inst-0001', runtimeCwd: '/nonexistent/forge-state/runtime-cwd',
    parentEnv: { PATH: '/usr/bin:/bin', HOME: '/nonexistent/home' }, spawn: spawn.spawn,
  })
  const session = await driver.oneShot({
    account: { accountId: ACCOUNT_A, configDir: '/nonexistent/claude-slots/fake-a', auth: 'login' }, model: MODEL, system: '起一个短标题。', prompt: '[user]\n帮我写个排序', maxTokens: 64,
  })
  t.after(() => session.close())
  const options = /** @type {Record<string, any>} */ (sdk.queries[0].options)
  assert.equal(options.persistSession, false)
  assert.equal(options.maxTurns, 1)
  assert.deepEqual(options.tools, [])
  assert.equal('mcpServers' in options, false)
  assert.equal('resume' in options, false)
  assert.equal('sessionStore' in options, false)
  assert.equal(options.env[MAX_OUTPUT_ENV], '64')
  assert.deepEqual(Object.keys(options).filter((key) => !ONE_SHOT_OPTION_KEYS.includes(key)), [])
  // 守门：两种存法互斥（persistSession:false 与 sessionStore 不能同在），也不许把持久化打开、不许多给轮数。
  assert.doesNotThrow(() => assertOneShotOptions(/** @type {any} */ (options)))
  assert.throws(() => assertOneShotOptions(/** @type {any} */ ({ ...options, sessionStore: {} })), { code: 'UNKNOWN' })
  assert.throws(() => assertOneShotOptions(/** @type {any} */ ({ ...options, persistSession: true })), { code: 'UNKNOWN' })
  assert.throws(() => assertOneShotOptions(/** @type {any} */ ({ ...options, maxTurns: 2 })), { code: 'UNKNOWN' })
  assert.throws(() => assertOneShotOptions(/** @type {any} */ ({ ...options, mcpServers: {} })), { code: 'UNKNOWN' })
  assert.throws(() => assertOneShotOptions(/** @type {any} */ ({ ...options, env: { ...options.env, [MAX_OUTPUT_ENV]: 'lots' } })), { code: 'UNKNOWN' })
  assert.throws(() => claudeOneShotOptions(/** @type {any} */ ({ spec: { model: MODEL, system: 's', effort: 'turbo' }, env: options.env, cwd: '/x', canUseTool: async () => ({}), spawnClaudeCodeProcess: () => ({}) })))
})

// ── 目录与 resolveModel（G13） ──

test('G13 的目录：只列带版本的 id、名字用目录的显示名、档位取驱动收的（照驱动的次序）；号池不放行的不列', async (t) => {
  assert.deepEqual(catalogModels(CATALOG, EFFORTS), [
    { id: MODEL, name: 'Sonnet 5.5', efforts: ['low', 'medium', 'high'] },
    { id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['low', 'xhigh', 'max'] },
  ])
  const r = rig(t, { pool: (memory) => ({ ...memory, usableModels: async (/** @type {string[]} */ models) => models.filter((id) => id !== 'claude-opus-5-5') }) })
  assert.deepEqual(await r.adapter.listModels(CLAUDE_ROUTE), [{ provider: CLAUDE_ROUTE, id: MODEL, name: 'Sonnet 5.5', inputModalities: ['text'] }])
  // 目录读不到：查不到就是查不到，不列。
  const unread = rig(t, { catalog: async () => { throw new Error('读不到目录') } })
  assert.deepEqual(await unread.adapter.listModels(CLAUDE_ROUTE), [])
})

test('resolveModel：窗口缺省 200000（可按模型覆盖）、只收文字、档位映射；不声明 defaultMaxTokens', async (t) => {
  const r = rig(t, { contextWindows: { 'claude-opus-5-5': 1_000_000 } })
  const sonnet = await r.adapter.resolveModel(CLAUDE_ROUTE, MODEL)
  assert.deepEqual(sonnet, {
    provider: CLAUDE_ROUTE, id: MODEL, name: 'Sonnet 5.5', inputModalities: ['text'], context: { contextWindow: DEFAULT_CONTEXT_WINDOW },
    reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'medium', name: 'medium' }, { id: 'high', name: 'high' }] },
  })
  assert.equal(DEFAULT_CONTEXT_WINDOW, 200_000)
  assert.equal('defaultMaxTokens' in sonnet, false)
  assert.equal('defaultMaxTokens' in sonnet.context, false)
  const opus = await r.adapter.resolveModel(CLAUDE_ROUTE, 'claude-opus-5-5')
  assert.equal(opus.context.contextWindow, 1_000_000)
  const prepared = await r.adapter.prepareCall(CLAUDE_ROUTE, MODEL)
  assert.deepEqual(prepared.model, sonnet)
})

test('重试策略照 03:113：normal、2 次、含 TRANSPORT 与 RATE_LIMIT，最长等 120 秒；不含 ACCOUNT_QUOTA', async (t) => {
  const r = rig(t)
  assert.deepEqual(r.adapter.providerRetryPolicy(CLAUDE_ROUTE), {
    mode: 'normal', maxRetries: 2, retryableCodes: ['SERVER', 'TRANSPORT', 'TIMEOUT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'RATE_LIMIT', 'INVALID_TOOL_ARGUMENTS'],
    initialDelayMs: 500, maxDelayMs: 120_000, jitterRatio: 0.1,
  })
  assert.equal(r.adapter.providerRetryPolicy(CLAUDE_ROUTE).retryableCodes.includes('ACCOUNT_QUOTA'), false)
  assert.deepEqual(r.adapter.providerInfo(CLAUDE_ROUTE), { id: CLAUDE_ROUTE, name: 'forge-claude' })
})

// ── 运行时载不到（G24）与插件重载（G38） ──

test('SDK 载不到（G24）：不列模型，stream 与 resolveModel 抛 NO_ADAPTER 带原因；不选号、不起进程', async (t) => {
  const reason = new Error('forge-claude 用不了：载不到 Agent SDK（编的原因）')
  const driver = new ScriptedDriver({ turns: [answer('不该到这里')], readyError: reason })
  const r = rig(t, { driver })
  assert.deepEqual(await r.adapter.listModels(CLAUDE_ROUTE), [])
  const { error } = await drain(r.adapter.stream(mainRequest([user('u1', '你好')])))
  assert.equal(error?.code, 'NO_ADAPTER')
  assert.match(error.message, /编的原因/)
  await assert.rejects(r.adapter.resolveModel(CLAUDE_ROUTE, MODEL), { code: 'NO_ADAPTER', message: /编的原因/ })
  assert.equal(driver.sessions.length, 0)
})

test('插件重载（G38）：停在 next() 上的在途流当场以 TRANSPORT 结束，之后旧对象一律不再交出东西；收尾关掉全部原生', async (t) => {
  const r = rig(t, { turns: [[{ type: 'block-start', block: 'text' }, { type: 'text', delta: '半' }, { pause: 'silent' }], answer('不该到这里')] })
  const waiting = r.adapter.stream(mainRequest([user('u1', '你好')]))
  const between = r.adapter.stream(mainRequest([user('u1', '你好')], { sessionId: 's2' }))
  // 一个流交出了第一块、又停在 next() 上（原生沉默）；另一个交出了第一块之后没再读。
  assert.equal((await waiting.next()).value?.type, 'block-start')
  assert.equal((await waiting.next()).value?.type, 'text-delta')
  assert.equal((await between.next()).value?.type, 'block-start')
  const pending = waiting.next().then((value) => ({ value, error: null }), (error) => ({ value: null, error }))
  await new Promise((resolve) => setTimeout(resolve, 10))
  r.adapter.dispose()
  const closing = r.registry.closeAll('reload')
  const settled = await pending
  assert.equal(settled.error?.code, 'TRANSPORT')
  assert.equal(settled.error?.failure?.code, 'TRANSPORT')
  assert.deepEqual(await waiting.next(), { done: true, value: undefined })
  // 重载时没停在 next() 上的那一个：下一次 next() 以 TRANSPORT 结束，再之后 done。
  await assert.rejects(between.next(), { code: 'TRANSPORT' })
  assert.deepEqual(await between.next(), { done: true, value: undefined })
  await closing
  for (const session of r.sessions()) assert.ok(session.closes >= 1 || session.returned, '原生都关了')
  // 新来的 stream() 抛 TRANSPORT，列模型是空的。
  const { error } = await drain(r.adapter.stream(mainRequest([user('u1', '你好')], { sessionId: 's3' })))
  assert.equal(error?.code, 'TRANSPORT')
  assert.deepEqual(await r.adapter.listModels(CLAUDE_ROUTE), [])
  assert.equal(r.sessions().length, 2)
})

test('插件重载（G38）落在交出 finish 之后、DSH 取 done 之前：之后的 next() 是 done，不再抛 TRANSPORT（DSH 会拿它再记一个错误的收尾，丢掉答完的回答）', async (t) => {
  const r = rig(t)
  const stream = r.adapter.stream(mainRequest([user('u1', '你好')]))
  /** @type {string[]} */
  const types = []
  for (;;) {
    const { value } = await stream.next()
    types.push(String(value?.type))
    if (value?.type === 'finish') break
  }
  assert.deepEqual(types, ['block-start', 'text-delta', 'block-end', 'usage', 'finish'])
  r.adapter.dispose()
  await r.registry.closeAll('reload')
  assert.deepEqual(await stream.next(), { done: true, value: undefined })
  assert.deepEqual(await stream.next(), { done: true, value: undefined })
})

test('插件重载（G38）落在起原生的等待里（一次性 driver.oneShot、主路径 driver.open 还没回来）：停着的 next() 以 TRANSPORT 结束，随后起好的原生关掉，不对已放掉的绑定 commit，没有未处理的 rejection', async (t) => {
  /** @type {unknown[]} */
  const unhandled = []
  const onUnhandled = (/** @type {unknown} */ reason) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => { process.off('unhandledRejection', onUnhandled) })
  for (const path of /** @type {const} */ (['one-shot', 'main'])) {
    const inner = new ScriptedDriver({ turns: [answer('不该交出')] })
    /** @type {() => void} */
    let open = () => {}
    const gate = new Promise((resolve) => { open = () => resolve(undefined) })
    const driver = /** @type {RuntimeDriver} */ ({
      id: 'claude', traits: CLAUDE_TRAITS, ready: async () => {},
      open: async (/** @type {OpenSpec} */ spec) => { if (path === 'main') await gate; return inner.open(spec) },
      oneShot: async (/** @type {OneShotSpec} */ spec) => { if (path === 'one-shot') await gate; return inner.oneShot(spec) },
    })
    /** @type {string[]} */
    const commits = []
    const r = rig(t, { driver, pool: (memory) => ({ ...memory, commit: async (/** @type {string} */ id) => { commits.push(id); return memory.commit(id) } }) })
    const request = path === 'one-shot' ? { sessionId: 's1', purpose: 'compaction', model: MODEL, messages: [user('u1', '你好')] } : mainRequest([user('u1', '你好')])
    const stream = r.adapter.stream(request)
    const pending = stream.next().then((value) => ({ value, error: null }), (error) => ({ value: null, error }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    r.adapter.dispose()
    await r.registry.closeAll('reload')
    open()
    const settled = await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve('卡住'), WAIT_MS))])
    assert.notEqual(settled, '卡住', path)
    assert.equal(/** @type {any} */ (settled).error?.code, 'TRANSPORT', path)
    assert.deepEqual(await stream.next(), { done: true, value: undefined }, path)
    await new Promise((resolve) => setTimeout(resolve, 200))
    const sessions = path === 'one-shot' ? inner.oneShots : inner.sessions
    assert.equal(sessions.length, 1, path)
    assert.ok(sessions[0].closes >= 1 || sessions[0].returned, path + '：随后起好的原生关掉了')
    assert.deepEqual(commits, [], path + '：重载之后不 commit')
  }
  assert.deepEqual(unhandled.map((reason) => String(/** @type {any} */ (reason)?.message ?? reason)), [])
})

test('插件重载（G38）落在排队等名额里：dispose 收掉在途的流放出的名额先叫醒了排着的主请求与一次性调用，它们不再起原生、以 TRANSPORT 结束，名额放回（H2）', async (t) => {
  for (const path of /** @type {const} */ (['main', 'one-shot'])) {
    const r = rig(t, { turns: [[{ type: 'block-start', block: 'text' }, { type: 'text', delta: '半' }, { pause: 'silent' }]], caps: { softCap: 1, hardCap: 1 } })
    const holding = r.adapter.stream(mainRequest([user('u1', '你好')]))
    assert.equal((await holding.next()).value?.type, 'block-start')
    const held = holding.next().then((value) => ({ value, error: null }), (error) => ({ value: null, error }))
    const request = path === 'main' ? mainRequest([user('u1', '你好')], { sessionId: 's2' }) : { sessionId: 's2', purpose: 'session-title', model: MODEL, messages: [user('u1', '你好')] }
    const queued = r.adapter.stream(request)
    const pending = queued.next().then((value) => ({ value, error: null }), (error) => ({ value: null, error }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(r.sessions().length, 1, path + '：排着的还没起原生')
    assert.equal(r.registry.processes, 1)
    r.adapter.dispose()
    const closing = r.registry.closeAll('reload')
    const settled = await bounded(pending)
    assert.notEqual(settled, '卡住', path)
    assert.equal(/** @type {any} */ (settled).error?.code, 'TRANSPORT', path)
    assert.equal((await bounded(held)) === '卡住', false, path)
    await closing
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(r.sessions().length, 1, path + '：重载之后不再起原生')
    assert.equal(r.registry.processes, 0, path + '：名额放回')
  }
})

// ── 起原生与挂流之间的竞争 ──

/** 第一次 open 停在闸上（原生已经起好、拿到了第一条），放闸才交出；之后的 open 不等。 @param {ScriptStep[][]} turns */
function gatedDriver(turns) {
  const inner = new ScriptedDriver({ turns })
  /** @type {() => void} */
  let release = () => {}
  const gate = new Promise((resolve) => { release = () => resolve(undefined) })
  let opens = 0
  const driver = /** @type {RuntimeDriver} */ ({
    id: 'claude', traits: CLAUDE_TRAITS, ready: async () => {},
    open: async (/** @type {OpenSpec} */ spec) => {
      const first = opens++ === 0
      const native = await inner.open(spec)
      if (first) await gate
      return native
    },
    oneShot: (/** @type {OneShotSpec} */ spec) => inner.oneShot(spec),
  })
  return { driver, inner, release }
}

/** @template T @param {Promise<T>} promise @returns {Promise<{ value: T | null, error: any }>} */
const settle = (promise) => promise.then((value) => ({ value, error: null }), (error) => ({ value: null, error }))
/** @template T @param {Promise<T>} promise @returns {Promise<T | '卡住'>} */
const bounded = (promise) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve('卡住'), WAIT_MS))]).then((value) => /** @type {T | '卡住'} */ (value))
/** @param {number} ms */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('重建时停在 driver.open 里被取消、同一会话又来的请求先挂上了流：先起好的原生关掉、名额放回，账本仍是后来那个的', async (t) => {
  const g = gatedDriver([[{ type: 'block-start', block: 'text' }, { type: 'text', delta: '半' }, { pause: 'silent' }]])
  const r = rig(t, { driver: g.driver })
  const controller = new AbortController()
  const a = r.adapter.stream(mainRequest([user('u1', '你好')], { signal: controller.signal }))
  const pendingA = settle(a.next())
  await pause(20)
  // 用户按停，又重发：B 起自己的原生、挂上流、在流式。
  controller.abort()
  const b = r.adapter.stream(mainRequest([user('u1', '你好')]))
  assert.equal((await b.next()).value?.type, 'block-start')
  const session = /** @type {any} */ (r.registry.get('s1', CLAUDE_ROUTE))
  const ledgerB = session.ledger
  assert.notEqual(ledgerB, null)
  // A 的 open 这时才回来。
  g.release()
  const settled = await bounded(pendingA)
  assert.notEqual(settled, '卡住')
  assert.notEqual(/** @type {any} */ (settled).error, null, 'A 以错误结束')
  await pause(100)
  const [nativeA, nativeB] = g.inner.sessions
  assert.ok(nativeA.closes >= 1, 'A 起好的原生关掉了')
  assert.equal(nativeB.closes, 0, 'B 的原生不动')
  assert.equal(session.ledger, ledgerB, '账本没被 A 覆盖')
  assert.equal(r.registry.processes, 1, 'A 的名额放回了')
  assert.equal(r.registry.liveNatives, 1)
  await b.return?.()
  assert.equal(r.registry.processes, 0)
})

test('接着用活原生（new-turn）时 signal 在选号之后、挂流之前中止：以 ABORTED 结束，什么都不推给原生；重发照常在同一个原生上开新回合', async (t) => {
  /** @type {AbortController | null} */
  let abortAfterAcquire = null
  const r = rig(t, {
    turns: [answer('好'), answer('再见')],
    pool: (memory) => ({
      ...memory,
      acquire: async (/** @type {any} */ request) => {
        const binding = await memory.acquire(request)
        abortAfterAcquire?.abort()
        return binding
      },
    }),
  })
  const history = [user('u1', '你好')]
  const first = await drain(r.adapter.stream(mainRequest(history)))
  assert.equal(first.error, null)
  const nonce = /** @type {any} */ (first.chunks.at(-1)).replayState.response.nonce
  const messages = [...history, asst('a1', { text: '好', nonce }), user('u2', '再说一句')]
  const controller = new AbortController()
  abortAfterAcquire = controller
  const aborted = await drain(r.adapter.stream(mainRequest(messages, { signal: controller.signal })))
  abortAfterAcquire = null
  assert.equal(aborted.error?.code, 'ABORTED')
  const [native] = r.sessions()
  assert.equal(native.pushed.length, 0, '取消了就不推')
  assert.equal(native.closes, 0)
  assert.equal(r.registry.get('s1', CLAUDE_ROUTE)?.status, 'idle')
  // 账本没前进：重发同一份，在同一个原生上开新回合。
  const again = await drain(r.adapter.stream(mainRequest(messages)))
  assert.equal(again.error, null)
  assert.equal(textOf(again.chunks), '再见')
  assert.equal(r.sessions().length, 1, '没有重建')
  assert.deepEqual(native.pushed.map((items) => items.map((item) => item.text).join('|')), ['再说一句'])
})

/** 停在一个调用上的一段剧本（这一步以 tool-calls 收尾，会话 suspended）。 @param {string} callId @returns {ScriptStep[]} */
const callTurn = (callId) => [
  { type: 'tool-call', id: callId, name: 'read', args: { path: callId } },
  { type: 'usage', inputTokens: 5, outputTokens: 1 }, { type: 'sampling-end', callIds: [callId] },
]

for (const variant of /** @type {const} */ (['idle', 'suspended'])) {
  test('重建时停在 driver.open 里被取消、重发先答完了（' + variant + '）：已取消的那次起好的原生不顶掉后来那个的活原生，关掉它、名额放回，账本仍是后来那个的', async (t) => {
    const g = gatedDriver([variant === 'idle' ? answer('好') : callTurn('call-1')])
    const r = rig(t, { driver: g.driver })
    const controller = new AbortController()
    const a = r.adapter.stream(mainRequest([user('u1', '你好')], { signal: controller.signal }))
    const pendingA = settle(a.next())
    await pause(20)
    // 用户按停，又重发：B 起自己的原生，答完（或停在调用上）。
    controller.abort()
    const b = await drain(r.adapter.stream(mainRequest([user('u1', '你好')])))
    assert.equal(b.error, null)
    const session = /** @type {any} */ (r.registry.get('s1', CLAUDE_ROUTE))
    assert.equal(session.status, variant)
    const ledgerB = session.ledger
    assert.notEqual(ledgerB, null)
    // A 的 open 这时才回来。
    g.release()
    const settled = await bounded(pendingA)
    assert.notEqual(settled, '卡住')
    assert.equal(/** @type {any} */ (settled).error?.code, 'ABORTED')
    await pause(100)
    const [nativeA, nativeB] = g.inner.sessions
    assert.ok(nativeA.closes >= 1, 'A 起好的原生关掉了')
    assert.equal(nativeB.closes, 0, 'B 的 ' + variant + ' 原生不该被一个已取消的请求关掉')
    assert.equal(session.status, variant)
    assert.equal(session.ledger, ledgerB, '账本没被动')
    assert.equal(r.registry.liveNatives, 1)
    assert.equal(r.registry.processes, 1, 'A 的名额放回了')
  })
}

test('重建时停在 driver.open 里按停：next() 当场以 ABORTED 结束，不等 open 回来；open 拿到了 signal，回来的原生关掉、名额与选号放回', async (t) => {
  const g = gatedDriver([answer('不该交出')])
  /** @type {OpenSpec[]} */
  const specs = []
  const driver = /** @type {RuntimeDriver} */ ({ ...g.driver, open: (/** @type {OpenSpec} */ spec) => { specs.push(spec); return g.driver.open(spec) } })
  /** @type {string[]} */
  const released = []
  const r = rig(t, { driver, pool: (memory) => ({ ...memory, release: async (/** @type {string} */ id) => { released.push(id); return memory.release(id) } }) })
  const controller = new AbortController()
  const stream = r.adapter.stream(mainRequest([user('u1', '你好')], { signal: controller.signal }))
  const pending = settle(stream.next())
  await pause(20)
  controller.abort()
  const settled = await bounded(pending)
  assert.notEqual(settled, '卡住', '按停之后 next() 要当场落定')
  assert.equal(/** @type {any} */ (settled).error?.code, 'ABORTED')
  assert.equal(specs[0].signal, controller.signal, 'open 拿到了 signal')
  // open 这时才回来：起好的原生关掉，名额、选号放回，什么都没推。
  g.release()
  await pause(100)
  const [native] = g.inner.sessions
  assert.ok(native.closes >= 1)
  assert.equal(r.registry.processes, 0)
  assert.equal(released.length, 1, '选号放回了一次')
  assert.equal(r.registry.get('s1', CLAUDE_ROUTE)?.ledger ?? null, null)
})

test('一次性调用停在 driver.oneShot 里按停：next() 当场以 ABORTED 结束；oneShot 拿到了 signal，回来的临时进程关掉、名额放回', async (t) => {
  const inner = new ScriptedDriver({ turns: [answer('不该交出')] })
  /** @type {() => void} */
  let open = () => {}
  const gate = new Promise((resolve) => { open = () => resolve(undefined) })
  /** @type {OneShotSpec[]} */
  const specs = []
  const driver = /** @type {RuntimeDriver} */ ({
    id: 'claude', traits: CLAUDE_TRAITS, ready: async () => {},
    open: (/** @type {OpenSpec} */ spec) => inner.open(spec),
    oneShot: async (/** @type {OneShotSpec} */ spec) => { specs.push(spec); const native = await inner.oneShot(spec); await gate; return native },
  })
  const r = rig(t, { driver })
  const controller = new AbortController()
  const stream = r.adapter.stream({ ...mainRequest([user('u1', '起个标题')]), purpose: 'session-title', signal: controller.signal })
  const pending = settle(stream.next())
  await pause(20)
  controller.abort()
  const settled = await bounded(pending)
  assert.notEqual(settled, '卡住', '按停之后 next() 要当场落定')
  assert.equal(/** @type {any} */ (settled).error?.code, 'ABORTED')
  assert.equal(specs[0].signal, controller.signal, 'oneShot 拿到了 signal')
  open()
  await pause(100)
  const [native] = inner.sessions
  assert.ok(native.closes >= 1)
  assert.equal(r.registry.processes, 0)
})

test('resolveModel：目录读得慢时按停当场以 ABORTED 结束，不等目录', async (t) => {
  const r = rig(t, { catalog: () => new Promise(() => {}) })
  const controller = new AbortController()
  const pending = settle(r.adapter.resolveModel(CLAUDE_ROUTE, MODEL, controller.signal))
  await pause(20)
  controller.abort()
  const settled = await bounded(pending)
  assert.notEqual(settled, '卡住')
  assert.equal(/** @type {any} */ (settled).error?.code, 'ABORTED')
})

test('重建时停在 driver.open 里、DSH 发来 session/disposed：起好的原生不挂到已删的表项上，当场关掉、名额放回，流以 STREAM_CLOSED 结束', async (t) => {
  const g = gatedDriver([answer('不该交出')])
  const r = rig(t, { driver: g.driver })
  const stream = r.adapter.stream(mainRequest([user('u1', '你好')]))
  const pending = settle(stream.next())
  await pause(20)
  r.registry.sessionDisposed('s1')
  g.release()
  const settled = await bounded(pending)
  assert.notEqual(settled, '卡住')
  assert.equal(/** @type {any} */ (settled).error?.code, 'STREAM_CLOSED')
  await pause(100)
  const [native] = g.inner.sessions
  assert.ok(native.closes >= 1, '起好的原生关掉了')
  assert.equal(r.registry.processes, 0, '名额放回了')
  assert.equal(r.registry.get('s1', CLAUDE_ROUTE), undefined)
  assert.deepEqual(r.registry.rows(), [])
})

// ── bridge 配置段 ──

test('bridge 配置段：缺省关、stallMs 660000；claude.enabled 只收布尔；不认识的键报错；数值照范围', () => {
  const plain = normalizeConfig({})
  assert.ok('value' in plain)
  assert.equal(plain.value.bridge.claude.enabled, false)
  assert.equal(plain.value.bridge.stallMs, 660_000)
  assert.deepEqual(DEFAULTS.bridge.claude, { enabled: false, softCap: 8, hardCap: 16, idleMs: 600_000, suspendMs: 1_800_000, contextWindow: 200_000, contextWindows: {} })
  assert.deepEqual(DEFAULTS.bridge.delegatingTools, ['subagent', 'subagent_fork', 'forge_agent_spawn', 'wait_agent'])
  const on = normalizeConfig({ bridge: { claude: { enabled: true, contextWindows: { [MODEL]: 1_000_000 } }, stallMs: 30_000 } })
  assert.ok('value' in on)
  assert.equal(on.value.bridge.claude.enabled, true)
  assert.equal(on.value.bridge.claude.softCap, 8)
  assert.equal(on.value.bridge.stallMs, 30_000)
  assert.deepEqual(on.value.bridge.claude.contextWindows, { [MODEL]: 1_000_000 })
  /** @type {Array<[unknown, string[]]>} */
  const bad = [
    [{ bridge: { claude: { enabled: 'yes' } } }, ['bridge', 'claude', 'enabled']],
    [{ bridge: { claude: { enabeld: true } } }, ['bridge', 'claude', 'enabeld']],
    [{ bridge: { agy: {} } }, ['bridge', 'agy']],
    [{ bridge: { stallMs: 10 } }, ['bridge', 'stallMs']],
    [{ bridge: { claude: { softCap: 20, hardCap: 16 } } }, ['bridge', 'claude', 'softCap']],
    [{ bridge: { claude: { contextWindow: 65_536 } } }, ['bridge', 'claude', 'contextWindow']],
    [{ bridge: { delegatingTools: ['subagent', ''] } }, ['bridge', 'delegatingTools']],
    [{ bridge: true }, ['bridge']],
  ]
  for (const [input, path] of bad) {
    const out = normalizeConfig(input)
    assert.ok('issues' in out, JSON.stringify(input))
    assert.ok(out.issues.some((issue) => JSON.stringify(issue.path) === JSON.stringify(path)), JSON.stringify(input) + ' → ' + JSON.stringify(out.issues))
  }
})

test('G30：BridgeAdapter 只收 traits 是桥支持的那一组的驱动（claude 的：many、null、structured、meta-line）；AGY 的取值、混着一项不同的、没有 traits 的，构造时就拒绝登记', () => {
  const registry = new BridgeRegistry({ cleanupStepMs: 50 })
  /** @param {unknown} traits */
  const build = (traits) => new BridgeAdapter({
    route: CLAUDE_ROUTE, provider: 'claude', registry,
    driver: /** @type {any} */ ({ id: 'claude', ...(traits === undefined ? {} : { traits }), ready: async () => {}, open: async () => { throw new Error('不起') }, oneShot: async () => { throw new Error('不起') } }),
    pool: async () => { throw new Error('不选号') }, autoSwitch: () => false, catalog: async () => [], efforts: EFFORTS,
  })
  assert.equal(build(CLAUDE_TRAITS).route, CLAUDE_ROUTE)
  assert.equal(build({ ...CLAUDE_TRAITS }).route, CLAUDE_ROUTE, '同样的取值、另一个对象也收')
  assert.throws(() => build(AGY_TRAITS), TypeError)
  for (const [key, value] of Object.entries(AGY_TRAITS)) {
    assert.throws(() => build({ ...CLAUDE_TRAITS, [key]: value }), (/** @type {any} */ error) => error instanceof TypeError && error.message.includes(key), key)
  }
  assert.throws(() => build(undefined), TypeError)
  assert.throws(() => build(null), TypeError)
})
