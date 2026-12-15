// @ts-check
// 桥的会话表（claude-bridge 方案 4.1、B10；03 §3.1–3.3、§4.2、§4.5；MB §6.1；EX E5-4、E5-5）对 ScriptedDriver 跑：
// 软上限 8、硬上限 16，闲置 10 分钟、挂起 30 分钟回收，受保护的会话不被挤（流式中、有一次性调用排着、挂在委派工具上，含 PTC 嵌套），
// 一次性调用排队至多 2 分钟，切号回调关旧号上 idle、suspended 的原生（to 为 null 同样关），session/disposed 关那个会话的原生，
// 此刻表在首块写、原生关时删。会话表的计时都经注入的可拨时钟；泵与流的收尾用真计时器、短时限。不起进程、不连网、不写盘。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ScriptedDriver } from './fakes/scripted-driver.js'
import { MemoryRuntimePool } from './fakes/memory-runtime-pool.js'
import {
  BridgeRegistry, DELEGATING_TOOLS, FULL_RETRY_AFTER_MS, HARD_CAP, IDLE_MS, MAIN_WAIT_MS, ONE_SHOT_WAIT_MS, SOFT_CAP, SUSPEND_MS,
} from '../bridge/registry.js'
import { BridgeStreamError } from '../bridge/stream.js'

/** @import { OpenSpec } from '../types/runtime-driver.js' */
/** @import { ScriptStep, ScriptedSession } from './fakes/scripted-driver.js' */
/** @import { StreamChunk } from '../bridge/chunks.js' */
/** @import { BridgeStream, BridgeStreamOptions } from '../bridge/stream.js' */
/** @import { BridgeSession, RegistryOptions, Slot } from '../bridge/registry.js' */

const ROUTE = 'forge-claude'
const MODEL = 'claude-sonnet-4-6'
const ACCOUNT_A = 'claude:fake-a'
const ACCOUNT_B = 'claude:fake-b'
/** 该落定的最多等这么久（真时间）。 */
const WAIT_MS = 2000

/** @param {string} accountId @returns {OpenSpec} */
const specOf = (accountId) => ({
  account: { accountId, configDir: '/nonexistent/claude-slots/' + accountId.replace(':', '-'), auth: 'login' },
  model: MODEL,
  system: '会话表：系统提示',
  tools: [],
  seed: [],
  start: { prompt: [{ type: 'text', text: '会话表：第一句' }] },
})

/** @type {ScriptStep[]} */
const ANSWER = [
  { type: 'block-start', block: 'text' }, { type: 'text', delta: '好' }, { type: 'block-end' },
  { type: 'usage', inputTokens: 5, outputTokens: 1 }, { type: 'turn-end', reason: 'stop' },
]
/** @param {string} callId @param {string} name @returns {ScriptStep[]} */
const toolSampling = (callId, name) => [
  { type: 'tool-call', id: callId, name, args: {} },
  { type: 'usage', inputTokens: 5, outputTokens: 1 }, { type: 'sampling-end', callIds: [callId] },
]
/** 出一块文字之后沉默（流式中）。 @type {ScriptStep[]} */
const TEXT_THEN_SILENT = [{ type: 'block-start', block: 'text' }, { type: 'text', delta: '半' }, { pause: 'silent' }]
/** 什么都不出（首块之前）。 @type {ScriptStep[]} */
const SILENT = [{ pause: 'silent' }]

/** 可拨的时钟：setTimeout 只在 advance 时照到点的先后跑。 */
class ManualClock {
  #now = 1_000_000
  #seq = 0
  /** @type {Map<number, { at: number, fn: () => void }>} */
  #timers = new Map()
  now = () => this.#now
  /** @param {() => void} fn @param {number} ms */
  setTimeout = (fn, ms) => {
    this.#seq += 1
    this.#timers.set(this.#seq, { at: this.#now + ms, fn })
    return this.#seq
  }
  /** @param {unknown} handle */
  clearTimeout = (handle) => { this.#timers.delete(/** @type {number} */ (handle)) }
  /** @param {number} ms */
  advance(ms) {
    const end = this.#now + ms
    // 每一轮跑掉一个到点的计时器；计时器有限（测试里至多几十个），给个上界。
    for (let i = 0; i < 10_000; i += 1) {
      /** @type {[number, { at: number, fn: () => void }] | null} */
      let next = null
      for (const entry of this.#timers) if (entry[1].at <= end && (next === null || entry[1].at < next[1].at)) next = entry
      if (next === null) break
      this.#timers.delete(next[0])
      this.#now = next[1].at
      next[1].fn()
    }
    this.#now = end
  }
  get pending() {
    return this.#timers.size
  }
}

/**
 * 限时等一个承诺（计时器总会清掉）。
 * @template T @param {Promise<T>} pending @param {string} what @returns {Promise<T>}
 */
async function within(pending, what) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new assert.AssertionError({ message: what + '：' + WAIT_MS + ' ms 内没有落定' })), WAIT_MS) })
  try {
    return /** @type {T} */ (await Promise.race([pending, late]))
  } finally {
    clearTimeout(timer)
  }
}

/** 让已排好的事件都走完。 */
const settle = () => new Promise((resolve) => setImmediate(resolve))

/** 一个承诺此刻落定了没有。 @param {Promise<unknown>} promise */
async function isSettled(promise) {
  let settled = false
  promise.then(() => { settled = true }, () => { settled = true })
  await settle()
  return settled
}

/** @param {import('node:test').TestContext} t @param {RegistryOptions} [options] */
function setup(t, options = {}) {
  const clock = new ManualClock()
  /** @type {string[]} */
  const warnings = []
  const registry = new BridgeRegistry({ clock, cleanupStepMs: 50, logger: { warn: (text) => { warnings.push(text) } }, ...options })
  t.after(() => registry.closeAll('test-end'))
  return { clock, registry, warnings }
}

/**
 * 主请求起一个新原生并挂上流（同 BridgeAdapter 的 rebuild：begin、reserve、open、attach）。
 * @param {BridgeRegistry} registry @param {string} sessionId @param {ScriptStep[][]} turns
 * @param {{ accountId?: string, route?: string, stream?: BridgeStreamOptions }} [options]
 */
async function openMain(registry, sessionId, turns, options = {}) {
  const accountId = options.accountId ?? ACCOUNT_A
  const driver = new ScriptedDriver({ turns })
  const session = await registry.begin(sessionId, options.route ?? ROUTE)
  const slot = await registry.reserve({ kind: 'main', sessionId })
  const native = /** @type {ScriptedSession} */ (await driver.open(specOf(accountId)))
  const stream = registry.attach(session, {
    native, slot, binding: { provider: 'claude', accountId, model: MODEL }, rebuild: { reason: 'no-session' }, ...options.stream ? { stream: options.stream } : {},
  })
  return { session, native, stream }
}

/** 读到 done。 @param {BridgeStream} stream @returns {Promise<StreamChunk[]>} */
async function drain(stream) {
  /** @type {StreamChunk[]} */
  const chunks = []
  for (let i = 0; i < 100; i += 1) {
    const result = await within(stream.next(), '读流')
    if (result.done === true) return chunks
    chunks.push(result.value)
  }
  throw new Error('流 100 块还没完')
}

/** 读到抛错为止（已写出的块先交完）。 @param {BridgeStream} stream @returns {Promise<any>} */
async function nextError(stream) {
  for (let i = 0; i < 100; i += 1) {
    const result = await within(stream.next().then((r) => ({ r }), (error) => ({ error })), '读流')
    if ('error' in result) return result.error
    if (result.r.done === true) return null
  }
  throw new Error('流 100 块还没完')
}

/** 一个答完了的会话（idle）。 @param {BridgeRegistry} registry @param {string} sessionId @param {string} [accountId] */
async function idleSession(registry, sessionId, accountId = ACCOUNT_A) {
  const opened = await openMain(registry, sessionId, [ANSWER, ANSWER], { accountId })
  await drain(opened.stream)
  assert.equal(opened.session.status, 'idle')
  return opened
}

/** 停在一个调用上的会话（suspended）。 @param {BridgeRegistry} registry @param {string} sessionId @param {string} [name] @param {string} [accountId] */
async function suspendedSession(registry, sessionId, name = 'read', accountId = ACCOUNT_A) {
  const opened = await openMain(registry, sessionId, [toolSampling(sessionId + '-call', name)], { accountId })
  await drain(opened.stream)
  assert.equal(opened.session.status, 'suspended')
  return opened
}

/** 流式中、已出了首块的会话。 @param {BridgeRegistry} registry @param {string} sessionId @param {string} [accountId] */
async function streamingSession(registry, sessionId, accountId = ACCOUNT_A) {
  const opened = await openMain(registry, sessionId, [TEXT_THEN_SILENT], { accountId })
  const first = await within(opened.stream.next(), '首块')
  assert.equal(first.done, false)
  assert.equal(opened.session.status, 'streaming')
  return opened
}

/** 原生被关掉了（泵先中断、再发 close，各隔几个微任务，所以先让它们走完）。 @param {ScriptedSession} native */
async function closed(native) {
  await settle()
  return native.closes > 0
}

test('状态：答完是 idle、停在调用上是 suspended（挂起集合是这个流里的调用）、流式中是 streaming；交给 reconcile 的形状', async (t) => {
  const { registry } = setup(t)
  const idle = await idleSession(registry, 's-idle')
  assert.deepEqual(idle.session.state, { kind: 'idle' })
  const suspended = await suspendedSession(registry, 's-sus', 'read')
  assert.deepEqual(suspended.session.state, { kind: 'suspended', pending: ['s-sus-call'] })
  const streaming = await streamingSession(registry, 's-str')
  assert.deepEqual(streaming.session.state, { kind: 'streaming' })
  assert.equal(registry.liveNatives, 3)
  // 接着用活原生：不带 native，同一个原生，new-turn 之后又是 idle。
  const again = await within(registry.begin('s-idle', ROUTE), 'begin')
  assert.equal(again, idle.session)
  const stream = registry.attach(again)
  await idle.native.push([{ type: 'text', text: '再来' }])
  await drain(stream)
  assert.equal(again.status, 'idle')
  assert.equal(idle.native.closes, 0)
  assert.equal(registry.liveNatives, 3)
})

test('软上限 8：主请求占到名额后挤到不超，先挤闲置最久的 idle，再挤挂起最久的 suspended', async (t) => {
  const { registry, clock } = setup(t)
  assert.equal(SOFT_CAP, 8)
  const sus = await suspendedSession(registry, 's-sus-old')
  clock.advance(1000)
  /** @type {Awaited<ReturnType<typeof idleSession>>[]} */
  const idles = []
  for (let i = 0; i < 7; i += 1) {
    idles.push(await idleSession(registry, 's-idle-' + i))
    clock.advance(1000)
  }
  assert.equal(registry.processes, 8)
  // 第 9 个：挤掉闲置最久的 idle（s-idle-0），挂起得更久的 suspended 不先挤。
  await openMain(registry, 's-new-1', [SILENT])
  assert.equal(registry.processes, 8)
  assert.ok(await closed(idles[0].native), '闲置最久的 idle 被关')
  assert.equal(idles[0].session.status, 'none')
  assert.ok(!(await closed(sus.native)), 'suspended 排在 idle 后面')
  for (const other of idles.slice(1)) assert.ok(!(await closed(other.native)))
  // idle 都挤完了才挤 suspended。
  for (let i = 2; i <= 7; i += 1) await openMain(registry, 's-new-' + i, [SILENT])
  assert.ok(!(await closed(sus.native)), '还有 idle 时不挤 suspended')
  await openMain(registry, 's-new-8', [SILENT])
  assert.ok(await closed(sus.native), 'idle 没了才挤 suspended')
  assert.equal(registry.processes, 8)
})

test('软上限：挂起的按挂起最久的先挤', async (t) => {
  const { registry, clock } = setup(t, { softCap: 2 })
  const older = await suspendedSession(registry, 's-a')
  clock.advance(1000)
  const newer = await suspendedSession(registry, 's-b')
  await openMain(registry, 's-c', [SILENT])
  assert.ok(await closed(older.native))
  assert.ok(!(await closed(newer.native)))
})

test('一次性调用不因超软上限挤掉：8 个 idle 时要一次性名额，谁都不关，进程数到 9', async (t) => {
  const { registry } = setup(t)
  /** @type {ScriptedSession[]} */
  const natives = []
  for (let i = 0; i < 8; i += 1) natives.push((await idleSession(registry, 's-' + i)).native)
  const slot = await within(registry.reserve({ kind: 'one-shot', sessionId: 's-0', purpose: 'session-title' }), '一次性名额')
  assert.equal(registry.processes, 9)
  for (const native of natives) assert.equal(native.closes, 0)
  slot.release()
  assert.equal(registry.processes, 8)
})

test('硬上限 16：全受保护时主请求等 30 s，到点以 SERVER 失败、带 providerRetryAfterMs、写明本机订阅桥进程已满', async (t) => {
  const { registry, clock, warnings } = setup(t)
  assert.equal(HARD_CAP, 16)
  assert.equal(MAIN_WAIT_MS, 30_000)
  for (let i = 0; i < 16; i += 1) await streamingSession(registry, 's-' + i)
  assert.equal(registry.processes, 16)
  const waiting = registry.reserve({ kind: 'main', sessionId: 's-new' })
  clock.advance(MAIN_WAIT_MS - 1)
  assert.equal(await isSettled(waiting), false, '30 s 之前还在等')
  clock.advance(1)
  const error = await within(waiting.then(() => null, (e) => e), '主请求失败')
  assert.equal(error instanceof BridgeStreamError, true)
  assert.equal(error.code, 'SERVER')
  assert.equal(error.failure.providerRetryAfterMs, FULL_RETRY_AFTER_MS)
  assert.match(error.message, /本机订阅桥进程已满/)
  assert.equal(registry.processes, 16)
  assert.ok(warnings.some((text) => text.includes('进程已满')))
})

test('硬上限：等的时候有一个会话答完变 idle，就挤掉它把名额给排着的主请求', async (t) => {
  const { registry, clock } = setup(t)
  /** @type {Awaited<ReturnType<typeof streamingSession>>[]} */
  const sessions = []
  for (let i = 0; i < 15; i += 1) sessions.push(await streamingSession(registry, 's-' + i))
  const finishing = await openMain(registry, 's-last', [ANSWER])
  const waiting = registry.reserve({ kind: 'main', sessionId: 's-new' })
  clock.advance(1000)
  assert.equal(await isSettled(waiting), false)
  await drain(finishing.stream)
  const slot = await within(waiting, '名额')
  assert.equal(slot.kind, 'main')
  assert.ok(await closed(finishing.native), '答完的被挤')
  for (const s of sessions) assert.ok(!(await closed(s.native)), '流式中的不挤')
  slot.release()
})

test('闲置 10 分钟、挂起 30 分钟回收；回收后状态 none、此刻表没有它', async (t) => {
  const { registry, clock } = setup(t)
  assert.equal(IDLE_MS, 600_000)
  assert.equal(SUSPEND_MS, 1_800_000)
  const idle = await idleSession(registry, 's-idle')
  const sus = await suspendedSession(registry, 's-sus')
  assert.equal(registry.rows().length, 2)
  clock.advance(IDLE_MS - 1)
  assert.ok(!(await closed(idle.native)))
  clock.advance(1)
  assert.ok(await closed(idle.native), 'idle 满 10 分钟关')
  assert.equal(idle.session.status, 'none')
  assert.ok(!(await closed(sus.native)), 'suspended 10 分钟不关')
  clock.advance(SUSPEND_MS - IDLE_MS - 1)
  assert.ok(!(await closed(sus.native)))
  clock.advance(1)
  assert.ok(await closed(sus.native), 'suspended 满 30 分钟关')
  assert.equal(sus.session.status, 'none')
  assert.deepEqual(registry.rows(), [])
  assert.equal(registry.processes, 0)
})

test('回收计时只在 idle、suspended 时走：又挂上流就停，答完重新算', async (t) => {
  const { registry, clock } = setup(t)
  const idle = await idleSession(registry, 's-1')
  clock.advance(IDLE_MS - 10)
  const stream = registry.attach(await registry.begin('s-1', ROUTE))
  await idle.native.push([{ type: 'text', text: '再来' }])
  await drain(stream)
  clock.advance(IDLE_MS - 1)
  assert.ok(!(await closed(idle.native)))
  clock.advance(1)
  assert.ok(await closed(idle.native))
})

test('受保护：流式中的不挤（首块前也一样）', async (t) => {
  const { registry } = setup(t, { softCap: 2, hardCap: 3 })
  const a = await streamingSession(registry, 's-a')
  const b = await openMain(registry, 's-b', [SILENT])
  await openMain(registry, 's-c', [SILENT])
  assert.ok(!(await closed(a.native)) && !(await closed(b.native)))
  assert.equal(registry.processes, 3)
})

test('受保护：有一次性调用排着或跑着的会话不挤，放掉之后就能挤', async (t) => {
  const { registry } = setup(t, { softCap: 1 })
  const sus = await suspendedSession(registry, 's-a')
  const slot = await within(registry.reserve({ kind: 'one-shot', sessionId: 's-a', purpose: 'compaction' }), '一次性名额')
  await openMain(registry, 's-b', [SILENT])
  assert.ok(!(await closed(sus.native)), '有一次性调用跑着，不挤')
  slot.release()
  await openMain(registry, 's-c', [SILENT])
  assert.ok(await closed(sus.native), '一次性调用放掉之后可挤')
})

test('受保护：挂在委派工具上（缺省 subagent、subagent_fork、forge_agent_spawn、wait_agent）的不挤，别的工具上的挤', async (t) => {
  assert.deepEqual([...DELEGATING_TOOLS], ['subagent', 'subagent_fork', 'forge_agent_spawn', 'wait_agent'])
  for (const name of DELEGATING_TOOLS) {
    const { registry } = setup(t, { softCap: 1 })
    const sus = await suspendedSession(registry, 's-a', name)
    await openMain(registry, 's-b', [SILENT])
    assert.ok(!(await closed(sus.native)), name + ' 上挂着的不挤')
  }
  const { registry } = setup(t, { softCap: 1 })
  const sus = await suspendedSession(registry, 's-a', 'read')
  await openMain(registry, 's-b', [SILENT])
  assert.ok(await closed(sus.native), 'read 上挂着的可挤')
  // 可配置：改了名的部署照改。
  const custom = setup(t, { softCap: 1, delegatingTools: ['my_spawn'] })
  const mine = await suspendedSession(custom.registry, 's-a', 'my_spawn')
  await openMain(custom.registry, 's-b', [SILENT])
  assert.ok(!(await closed(mine.native)))
})

test('受保护：PTC 嵌套——停在 run_code 上，按 tool/ptc-dispatch-start 认出在途的委派类嵌套调用，同 subCallId 的 tool/ptc-dispatch 之后可挤', async (t) => {
  const { registry } = setup(t, { softCap: 1 })
  const sus = await suspendedSession(registry, 's-a', 'run_code')
  const runCode = 's-a-call'
  // 只看原生的调用名（run_code）不算挂在委派工具上：没有嵌套调用时照样可挤，见下一条。
  registry.sessionEvent('s-a', { type: 'tool/ptc-dispatch-start', data: { rootCallId: runCode, parentCallId: runCode, subCallId: runCode + ':ptc:1', name: 'forge_agent_spawn', arguments: {} } })
  await openMain(registry, 's-b', [SILENT])
  assert.ok(!(await closed(sus.native)), '程序里有在途的 forge_agent_spawn，不挤')
  registry.sessionEvent('s-a', { type: 'tool/ptc-dispatch', data: { rootCallId: runCode, parentCallId: runCode, subCallId: runCode + ':ptc:1', name: 'forge_agent_spawn', arguments: {}, isError: false, content: [] } })
  await openMain(registry, 's-c', [SILENT])
  assert.ok(await closed(sus.native), '嵌套调用结束之后可挤')
})

test('受保护：PTC 多层嵌套——委派类调用由程序里的嵌套 run_code 派出（parentCallId 是上一层的 subCallId），按 rootCallId 认到挂起的 run_code', async (t) => {
  const { registry } = setup(t, { softCap: 1 })
  const sus = await suspendedSession(registry, 's-a', 'run_code')
  const runCode = 's-a-call'
  const inner = runCode + ':ptc:1'
  // DSH 的 PTC：subCallId 是「父调用 id:ptc:n」，parentCallId 是派它的那个 run_code（顶层或嵌套的），rootCallId 总是顶层那个。
  registry.sessionEvent('s-a', { type: 'tool/ptc-dispatch-start', data: { rootCallId: runCode, parentCallId: runCode, subCallId: inner, name: 'run_code', arguments: {} } })
  registry.sessionEvent('s-a', { type: 'tool/ptc-dispatch-start', data: { rootCallId: runCode, parentCallId: inner, subCallId: inner + ':ptc:1', name: 'wait_agent', arguments: {} } })
  await openMain(registry, 's-b', [SILENT])
  assert.ok(!(await closed(sus.native)), '嵌套 run_code 里有在途的 wait_agent，不挤')
  registry.sessionEvent('s-a', { type: 'tool/ptc-dispatch', data: { rootCallId: runCode, parentCallId: inner, subCallId: inner + ':ptc:1', name: 'wait_agent', arguments: {}, isError: false, content: [] } })
  await openMain(registry, 's-c', [SILENT])
  assert.ok(await closed(sus.native), '委派类嵌套调用结束之后可挤')
})

test('受保护：停在 run_code 上而程序里没有委派类嵌套调用（或只有 read 这种）的，照样可挤', async (t) => {
  const { registry } = setup(t, { softCap: 1 })
  const sus = await suspendedSession(registry, 's-a', 'run_code')
  registry.sessionEvent('s-a', { type: 'tool/ptc-dispatch-start', data: { rootCallId: 's-a-call', parentCallId: 's-a-call', subCallId: 's-a-call:ptc:1', name: 'read', arguments: {} } })
  // 别的会话的嵌套调用不算这个会话的。
  registry.sessionEvent('s-other', { type: 'tool/ptc-dispatch-start', data: { rootCallId: 's-a-call', parentCallId: 's-a-call', subCallId: 'x:ptc:1', name: 'wait_agent', arguments: {} } })
  await openMain(registry, 's-b', [SILENT])
  assert.ok(await closed(sus.native))
})

test('一次性调用到硬上限时排队至多 2 分钟，到点挤掉它所服务的会话、拿到名额', async (t) => {
  const { registry, clock } = setup(t)
  assert.equal(ONE_SHOT_WAIT_MS, 120_000)
  for (let i = 0; i < 15; i += 1) await streamingSession(registry, 's-' + i)
  const served = await suspendedSession(registry, 's-served', 'read')
  const waiting = registry.reserve({ kind: 'one-shot', sessionId: 's-served', purpose: 'session-title' })
  clock.advance(ONE_SHOT_WAIT_MS - 1)
  assert.equal(await isSettled(waiting), false, '2 分钟之前排着')
  assert.ok(!(await closed(served.native)), '排着的时候它所服务的会话受保护')
  clock.advance(1)
  const slot = await within(waiting, '一次性名额')
  assert.equal(slot.kind, 'one-shot')
  assert.ok(await closed(served.native), '到点挤掉它所服务的会话')
  assert.equal(registry.processes, 16)
  slot.release()
})

test('硬上限：一次性名额放掉时当场叫醒排着的主请求，它所服务的会话不再受保护', async (t) => {
  const { registry, clock } = setup(t)
  /** @type {Awaited<ReturnType<typeof streamingSession>>[]} */
  const sessions = []
  for (let i = 0; i < 14; i += 1) sessions.push(await streamingSession(registry, 's-' + i))
  const served = await suspendedSession(registry, 's-served', 'read')
  const oneShot = await within(registry.reserve({ kind: 'one-shot', sessionId: 's-served', purpose: 'session-title' }), '一次性名额')
  assert.equal(registry.processes, 16)
  const waiting = registry.reserve({ kind: 'main', sessionId: 's-new' })
  clock.advance(1000)
  assert.equal(await isSettled(waiting), false, '全受保护时排着')
  assert.ok(!(await closed(served.native)), '一次性调用跑着，它所服务的会话不挤')
  oneShot.release()
  // 不拨时钟：放掉就该拿到，不等 30 s。
  const slot = await within(waiting, '主名额')
  assert.equal(slot.kind, 'main')
  assert.ok(await closed(served.native), '保护解除，超软上限时挤掉它')
  for (const s of sessions) assert.ok(!(await closed(s.native)), '流式中的不挤')
  slot.release()
})

test('一次性调用排满 2 分钟、它所服务的会话没有能关的原生：以 SERVER 失败', async (t) => {
  const { registry, clock } = setup(t)
  for (let i = 0; i < 16; i += 1) await streamingSession(registry, 's-' + i)
  const waiting = registry.reserve({ kind: 'one-shot', sessionId: 's-0', purpose: 'session-title' })
  clock.advance(ONE_SHOT_WAIT_MS)
  const error = await within(waiting.then(() => null, (e) => e), '一次性失败')
  assert.equal(error instanceof BridgeStreamError, true)
  assert.equal(error.code, 'SERVER')
})

test('摘要到硬上限、没有可挤的：直接关它所服务的会话的原生，把名额让给摘要', async (t) => {
  const { registry } = setup(t)
  for (let i = 0; i < 15; i += 1) await streamingSession(registry, 's-' + i)
  const served = await suspendedSession(registry, 's-served', 'wait_agent')
  const slot = await within(registry.reserve({ kind: 'one-shot', sessionId: 's-served', purpose: 'compaction' }), '摘要名额')
  assert.ok(await closed(served.native))
  assert.equal(registry.processes, 16)
  slot.release()
})

test('到硬上限时一次性调用先挤不受保护的，不动它所服务的会话', async (t) => {
  const { registry } = setup(t, { softCap: 16 })
  for (let i = 0; i < 14; i += 1) await streamingSession(registry, 's-' + i)
  const served = await suspendedSession(registry, 's-served', 'read')
  const other = await idleSession(registry, 's-other')
  const slot = await within(registry.reserve({ kind: 'one-shot', sessionId: 's-served', purpose: 'compaction' }), '名额')
  assert.ok(await closed(other.native))
  assert.ok(!(await closed(served.native)))
  slot.release()
})

test('排队时 signal 中止：以 ABORTED 拒绝，它所服务的会话不再受保护', async (t) => {
  const { registry } = setup(t, { softCap: 16 })
  for (let i = 0; i < 15; i += 1) await streamingSession(registry, 's-' + i)
  const served = await suspendedSession(registry, 's-served', 'read')
  const controller = new AbortController()
  const waiting = registry.reserve({ kind: 'one-shot', sessionId: 's-served', purpose: 'session-title', signal: controller.signal })
  controller.abort()
  const error = await within(waiting.then(() => null, (e) => e), '中止')
  assert.equal(error.code, 'ABORTED')
  // 不再受保护：下一个主请求挤得掉它。
  const slot = await within(registry.reserve({ kind: 'main', sessionId: 's-new' }), '主名额')
  assert.ok(await closed(served.native))
  slot.release()
})

test('切号回调：关掉旧号上 idle、suspended 的原生；streaming 的、别的号上的不动；经 watch 接号池', async (t) => {
  const { registry } = setup(t)
  const pool = new MemoryRuntimePool({ accounts: [{ accountId: ACCOUNT_A }, { accountId: ACCOUNT_B }], current: ACCOUNT_A })
  const unwatch = registry.watch(pool)
  t.after(unwatch)
  const idleA = await idleSession(registry, 's-idle-a', ACCOUNT_A)
  const susA = await suspendedSession(registry, 's-sus-a', 'read', ACCOUNT_A)
  const strA = await streamingSession(registry, 's-str-a', ACCOUNT_A)
  const idleB = await idleSession(registry, 's-idle-b', ACCOUNT_B)
  pool.setCurrent(ACCOUNT_B, 'panel')
  assert.ok(await closed(idleA.native), '旧号上的 idle 关')
  assert.ok(await closed(susA.native), '旧号上的 suspended 关')
  assert.ok(!(await closed(strA.native)), 'streaming 的让这次采样做完')
  assert.ok(!(await closed(idleB.native)), '新号上的不动')
  assert.equal(idleA.session.status, 'none')
  assert.deepEqual(registry.rows().map((row) => row.sessionId).sort(), ['s-idle-b', 's-str-a'])
  // 别家的切号不动 claude 的会话。
  registry.currentChanged({ provider: 'grok', from: ACCOUNT_B, to: null, by: null })
  assert.ok(!(await closed(idleB.native)))
})

test('切号回调：to 为 null（取消置顶、停用、移除当前号）同样关旧号上 idle、suspended 的原生', async (t) => {
  const { registry } = setup(t)
  const pool = new MemoryRuntimePool({ accounts: [{ accountId: ACCOUNT_A }], current: ACCOUNT_A })
  t.after(registry.watch(pool))
  const idle = await idleSession(registry, 's-idle')
  const sus = await suspendedSession(registry, 's-sus')
  const str = await streamingSession(registry, 's-str')
  pool.setEnabled(ACCOUNT_A, false)
  assert.ok(await closed(idle.native))
  assert.ok(await closed(sus.native))
  assert.ok(!(await closed(str.native)))
})

test('session/disposed：关那个会话（各路由）的原生，流式中的也关、流以 STREAM_CLOSED 结束；别的会话不动', async (t) => {
  const { registry } = setup(t)
  const idle = await idleSession(registry, 's-a')
  const other = await idleSession(registry, 's-b')
  const otherRoute = await streamingSession(registry, 's-a-sub')
  const sameOtherRoute = await openMain(registry, 's-a', [TEXT_THEN_SILENT], { route: 'forge-agy' })
  await within(sameOtherRoute.stream.next(), '首块')
  registry.sessionDisposed('s-a')
  assert.ok(await closed(idle.native))
  assert.equal(registry.get('s-a', ROUTE), undefined, '表项删掉')
  assert.equal(registry.get('s-a', 'forge-agy'), undefined)
  const error = await nextError(sameOtherRoute.stream)
  assert.equal(error.code, 'STREAM_CLOSED')
  assert.ok(await closed(sameOtherRoute.native))
  assert.ok(!(await closed(other.native)))
  assert.ok(!(await closed(otherRoute.native)))
  assert.deepEqual(registry.rows().map((row) => row.sessionId).sort(), ['s-a-sub', 's-b'])
})

test('request/header 换到别的路由：关这个会话 idle、suspended 的原生；还是本路由的不动', async (t) => {
  const { registry } = setup(t)
  const idle = await idleSession(registry, 's-a')
  registry.sessionEvent('s-a', { type: 'request/header', data: { header: { config: { provider: ROUTE, model: MODEL } }, reason: 'change' } })
  assert.ok(!(await closed(idle.native)))
  registry.sessionEvent('s-b', { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'x' } }, reason: 'change' } })
  assert.ok(!(await closed(idle.native)), '别的会话的头不算')
  registry.sessionEvent('s-a', { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'x' } }, reason: 'change' } })
  assert.ok(await closed(idle.native))
  assert.equal(idle.session.status, 'none')
})

test('此刻表：首块（commit 之后）才写，字段照 ServingRow；状态随流变；原生关时删', async (t) => {
  const { registry, clock } = setup(t)
  /** @type {string[]} */
  const order = []
  const opened = await openMain(registry, 's-a', [TEXT_THEN_SILENT], { stream: { commit: () => { order.push('commit:' + registry.rows().length) } } })
  assert.deepEqual(registry.rows(), [], '首块之前没有行')
  const since = clock.now()
  clock.advance(5)
  const first = await within(opened.stream.next(), '首块')
  assert.equal(first.done, false)
  assert.deepEqual(order, ['commit:0'])
  assert.deepEqual(registry.rows(), [{
    sessionId: 's-a', route: ROUTE, provider: 'claude', pool: null, model: MODEL, accountId: ACCOUNT_A, kind: 'bridge',
    state: 'streaming', since, lastRebuild: { reason: 'no-session', at: since },
  }])
  await opened.stream.return()
  assert.deepEqual(registry.rows(), [], 'return 关原生，行删掉')
  assert.ok(await closed(opened.native))
  // 答完是 idle 的行；回收时删。
  const idle = await idleSession(registry, 's-b')
  assert.equal(registry.rows()[0]?.state, 'idle')
  const sus = await suspendedSession(registry, 's-c')
  assert.equal(registry.rows().find((row) => row.sessionId === 's-c')?.state, 'suspended')
  registry.close(idle.session, 'test')
  registry.close(sus.session, 'test')
  assert.deepEqual(registry.rows(), [])
})

test('此刻表：commit 出错、首块前就失败的原生不写行', async (t) => {
  const { registry } = setup(t)
  const failing = await openMain(registry, 's-a', [ANSWER], { stream: { commit: () => { throw new Error('选号确认失败') } } })
  const error = await within(failing.stream.next().then(() => null, (e) => e), '失败')
  assert.equal(error.code, 'UNKNOWN')
  assert.deepEqual(registry.rows(), [])
  const refused = await openMain(registry, 's-b', [[{ type: 'failure', code: 'ACCOUNT_QUOTA', message: '额度用尽', scope: 'account' }]])
  const quota = await within(refused.stream.next().then(() => null, (e) => e), '额度失败')
  assert.equal(quota.code, 'ACCOUNT_QUOTA')
  assert.deepEqual(registry.rows(), [])
  assert.equal(registry.processes, 0)
})

test('原生自己没了（idle 时没人接的产出被泵关掉）：状态 none、行删、名额放出', async (t) => {
  const { registry } = setup(t)
  // 回合结束之后原生还交出内容：流 done 之后没人接，泵关掉原生。
  const opened = await openMain(registry, 's-a', [[...ANSWER, { type: 'block-start', block: 'text' }]])
  await drain(opened.stream)
  await within((async () => { for (let i = 0; i < 50 && opened.session.status !== 'none'; i += 1) await settle() })(), '原生没了')
  assert.equal(opened.session.status, 'none')
  assert.ok(await closed(opened.native))
  assert.deepEqual(registry.rows(), [])
  assert.equal(registry.processes, 0)
})

test('同一键来了第二个主请求：begin 以 preempted 结束旧流、关原生', async (t) => {
  const { registry } = setup(t)
  /** @type {string[]} */
  const finishes = []
  const opened = await openMain(registry, 's-a', [TEXT_THEN_SILENT], { stream: { onFinish: (why) => { finishes.push(why) } } })
  await within(opened.stream.next(), '首块')
  const session = await within(registry.begin('s-a', ROUTE), 'begin')
  assert.equal(session, opened.session)
  assert.deepEqual(finishes, ['preempted'])
  assert.equal(session.status, 'none')
  assert.ok(await closed(opened.native))
  assert.equal((await within(opened.stream.next(), 'done')).done, true)
})

test('attach 的用法错：新原生不带主名额、活原生上再挂流、没有原生又不给，都抛', async (t) => {
  const { registry } = setup(t)
  const driver = new ScriptedDriver({ turns: [SILENT] })
  const session = await registry.begin('s-a', ROUTE)
  const native = await driver.open(specOf(ACCOUNT_A))
  assert.throws(() => registry.attach(session), /没有活的原生/)
  const oneShot = await registry.reserve({ kind: 'one-shot', sessionId: 's-a' })
  assert.throws(() => registry.attach(session, { native, slot: oneShot, binding: { provider: 'claude', accountId: ACCOUNT_A, model: MODEL } }), /主请求/)
  oneShot.release()
  const slot = await registry.reserve({ kind: 'main', sessionId: 's-a' })
  registry.attach(session, { native, slot, binding: { provider: 'claude', accountId: ACCOUNT_A, model: MODEL } })
  assert.throws(() => registry.attach(session), /已经有流挂着/)
})

test('起原生失败时放掉主名额；一次性名额放两次只算一次', async (t) => {
  const { registry } = setup(t)
  const slot = await registry.reserve({ kind: 'main', sessionId: 's-a' })
  assert.equal(registry.processes, 1)
  slot.release()
  slot.release()
  assert.equal(registry.processes, 0)
  const one = await registry.reserve({ kind: 'one-shot' })
  one.release()
  one.release()
  assert.equal(registry.processes, 0)
})

test('closeAll 之后才起好的新原生（主名额在 closeAll 之前占到）：attach 以 TRANSPORT 拒绝，经泵关掉新原生、放掉名额（H2）', async (t) => {
  const { registry } = setup(t)
  const session = await registry.begin('s-a', ROUTE)
  const slot = await registry.reserve({ kind: 'main', sessionId: 's-a' })
  assert.equal(registry.processes, 1)
  await registry.closeAll('reload')
  const native = /** @type {ScriptedSession} */ (await new ScriptedDriver({ turns: [[{ pause: 'silent' }]] }).open(specOf(ACCOUNT_A)))
  assert.throws(() => registry.attach(session, { native, slot, binding: { provider: 'claude', accountId: ACCOUNT_A, model: MODEL } }), { code: 'TRANSPORT' })
  assert.equal(registry.processes, 0, '名额放掉')
  await settle()
  await settle()
  assert.ok(native.interrupts >= 1 && native.closes >= 1, '新原生经泵中断、关掉')
})

test('closeAll：每个原生都同步发了 close，排着的以 TRANSPORT 拒绝，之后再要名额也是 TRANSPORT', async (t) => {
  const { registry } = setup(t, { hardCap: 2, softCap: 2 })
  const a = await streamingSession(registry, 's-a')
  const b = await streamingSession(registry, 's-b')
  const waiting = registry.reserve({ kind: 'main', sessionId: 's-c' })
  const done = registry.closeAll('reload')
  assert.ok(a.native.closes >= 1 && b.native.closes >= 1, '同一拍里已发出 close')
  const error = await within(waiting.then(() => null, (e) => e), '排着的被拒')
  assert.equal(error.code, 'TRANSPORT')
  await within(done, '全部关完')
  const later = await registry.reserve({ kind: 'main' }).then(() => null, (e) => e)
  assert.equal(later.code, 'TRANSPORT')
  assert.equal(registry.processes, 0)
  assert.deepEqual(registry.rows(), [])
})
