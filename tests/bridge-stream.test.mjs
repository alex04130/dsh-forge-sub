// @ts-check
// 显式迭代器、泵与块写出（claude-bridge 方案 4.1、B5；MB §6.2、G39、G20）对 ScriptedDriver 跑：每条退出路一条，
// 另测块的形状（usage 在 finish 前、finish 后立即 done、跨两次采样只报最后一次 usage）、半截流、有界信箱、没人接的产出，
// 以及泵从不跳出 for await（E0-7：跳出就是关掉原生）。
// 时限都用短的构造参数（收尾每步 20 ms、停滞 30 ms），缺省的 5 s 用 node:test 的假计时器拨过去；不起进程、不连网、不写盘。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { ScriptedDriver } from './fakes/scripted-driver.js'
import { CLEANUP_STEP_MS, MAILBOX_BYTES, Pump } from '../bridge/pump.js'
import { BridgeStreamError, STALL_MS, bridgeStream } from '../bridge/stream.js'

/** @import { OpenSpec } from '../types/runtime-driver.js' */
/** @import { ScriptStep, ScriptedSession, ScriptedDriverOptions } from './fakes/scripted-driver.js' */
/** @import { StreamChunk } from '../bridge/chunks.js' */
/** @import { BridgeStream, BridgeStreamOptions, FinishWhy } from '../bridge/stream.js' */
/** @import { PumpOptions } from '../bridge/pump.js' */

/** @type {OpenSpec} */
const SPEC = {
  account: { accountId: 'claude:fake-0', configDir: '/nonexistent/claude-slots/fake-0', auth: 'login' },
  model: 'claude-sonnet-4-6',
  system: '流：系统提示',
  tools: [{ name: 'read', description: '读一个文件', inputSchema: { type: 'object' } }],
  seed: [],
  start: { prompt: [{ type: 'text', text: '流：第一句' }] },
}

/** 测试里的收尾每步时限与停滞时限（短的）。 */
const STEP_MS = 20
const STALL_TEST_MS = 30
/** 该落定的最多等这么久。 */
const WAIT_MS = 2000

/** @type {ScriptStep[]} */
const ANSWER = [
  { type: 'block-start', block: 'text' }, { type: 'text', delta: '你' }, { type: 'text', delta: '好' }, { type: 'block-end' },
  { type: 'usage', inputTokens: 12, outputTokens: 3 }, { type: 'turn-end', reason: 'stop' },
]
/** @type {ScriptStep[]} */
const TOOL_SAMPLING = [
  { type: 'block-start', block: 'reasoning' }, { type: 'reasoning', delta: '先读' }, { type: 'block-end' },
  { type: 'tool-call', id: 'call-1', name: 'read', args: { path: 'a.txt' } },
  { type: 'usage', inputTokens: 40, outputTokens: 9, cacheReadTokens: 100 }, { type: 'sampling-end', callIds: ['call-1'] },
]
/** 出了一块文字之后沉默。 @type {ScriptStep[]} */
const TEXT_THEN_SILENT = [{ type: 'block-start', block: 'text' }, { type: 'text', delta: '半' }, { pause: 'silent' }]

/**
 * 限时等一个承诺（计时器总会清掉）。
 * @template T @param {Promise<T>} pending @param {string} what @param {number} [ms] @returns {Promise<T>}
 */
async function within(pending, what, ms = WAIT_MS) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new assert.AssertionError({ message: what + '：' + ms + ' ms 内没有落定' })), ms) })
  try {
    return await Promise.race([pending, late])
  } finally {
    clearTimeout(timer)
  }
}

/** 让已排好的事件都走完（泵读、进信箱）。 */
const settle = () => new Promise((resolve) => setImmediate(resolve))

/**
 * 开一个原生会话、起泵、挂第一个流，三件在同一拍里做（泵在下一拍才读到事件，流已经挂上）。
 * @param {import('node:test').TestContext} t
 * @param {Partial<ScriptedDriverOptions> & { turns: ScriptStep[][] }} script
 * @param {{ pump?: PumpOptions, stream?: BridgeStreamOptions }} [options]
 */
async function start(t, script, options = {}) {
  const driver = new ScriptedDriver(script)
  const native = /** @type {ScriptedSession} */ (await driver.open(SPEC))
  /** @type {string[]} */
  const warnings = []
  /** @type {unknown[]} */
  const quotas = []
  const logger = { warn: (/** @type {string} */ text) => { warnings.push(text) } }
  const pump = new Pump(native, {
    cleanupStepMs: STEP_MS, logger, forceKill: () => native.kill(), onQuota: (info) => { quotas.push(info) }, ...options.pump,
  })
  /** @type {FinishWhy[]} */
  const whys = []
  /** @type {string[]} */
  const order = []
  /** @param {BridgeStreamOptions} [more] */
  const open = (more = {}) => bridgeStream(pump, {
    cleanupStepMs: STEP_MS, stallMs: STALL_TEST_MS, logger,
    commit: () => { order.push('commit') }, release: () => { order.push('release') }, onFinish: (why) => { whys.push(why) },
    ...options.stream, ...more,
  })
  const stream = open()
  // 收尾：没关的原生关掉（卡死的强杀），泵走完。
  t.after(async () => {
    if (native.killed) return
    if (script.hang === true) native.kill()
    else await native.close()
    await within(pump.finished, '泵在原生关掉之后走完')
  })
  return { driver, native, pump, stream, open, warnings, quotas, whys, order }
}

/** 读到 done 为止（最多 max 块），记下读到的每一块。 @param {BridgeStream} stream @param {StreamChunk[]} [seen] */
async function drain(stream, seen = [], max = 200) {
  for (let i = 0; i < max; i += 1) {
    const result = await within(stream.next(), '读下一块')
    if (result.done === true) return seen
    seen.push(result.value)
  }
  throw new assert.AssertionError({ message: '读了 ' + max + ' 块还没到 done' })
}

/** 读 n 块。 @param {BridgeStream} stream @param {number} n */
async function read(stream, n) {
  /** @type {StreamChunk[]} */
  const chunks = []
  for (let i = 0; i < n; i += 1) {
    const result = await within(stream.next(), '读第 ' + (i + 1) + ' 块')
    assert.equal(result.done, false, '第 ' + (i + 1) + ' 块之前就 done 了')
    chunks.push(/** @type {StreamChunk} */ (result.value))
  }
  return chunks
}

/**
 * BridgeStreamError 的码与 failure 是构造时定的自有属性，类型里没有，这里写出来。
 * @typedef {BridgeStreamError & { code: string, failure: { code: string, message: string, providerRetryAfterMs?: number } }} Thrown
 */

/** 读到抛出为止，交出抛的东西。 @param {BridgeStream} stream @returns {Promise<Thrown>} */
async function failure(stream, max = 200) {
  for (let i = 0; i < max; i += 1) {
    /** @type {IteratorResult<StreamChunk>} */
    let result
    try {
      result = await within(stream.next(), '读到失败')
    } catch (error) {
      assert.ok(error instanceof BridgeStreamError, '抛的不是 BridgeStreamError：' + String(error))
      return /** @type {Thrown} */ (error)
    }
    assert.equal(result.done, false, '没有失败就 done 了')
  }
  throw new assert.AssertionError({ message: '读了 ' + max + ' 块还没失败' })
}

/** 原生活着：没被中断、没被关、没被跳出 for await，泵也没判 dead。 @param {ScriptedSession} native @param {Pump} pump */
function assertAlive(native, pump) {
  assert.equal(native.returned, false, '泵跳出了 for await（E0-7：那就是关掉原生）')
  assert.equal(native.interrupts, 0, '原生被中断了')
  assert.equal(native.closes, 0, '原生被关了')
  assert.equal(pump.dead, null, '泵判了 dead')
}

/** 原生被中断并关掉，泵判 dead；关原生走的是 close，不是跳出 for await。 @param {ScriptedSession} native @param {Pump} pump @param {string} why */
function assertKilled(native, pump, why) {
  assert.equal(native.returned, false, '泵跳出了 for await；关原生只能经 close')
  assert.ok(native.interrupts >= 1, '原生没被中断')
  assert.ok(native.closes >= 1, '原生没被关')
  assert.equal(pump.dead, why)
}

test('一个回合：块编号从 0 连续、文字攒成整块、usage 紧挨在 finish 前、首个内容块之前 commit；finish 后的下一次 next() 立即 done，不 await 原生，原生活着', async (t) => {
  // hang：原生的 interrupt、close 一碰就卡死。done 这条路一样都不碰，所以照样立即 done。
  const h = await start(t, { turns: [ANSWER], hang: true })
  const chunks = []
  for (let i = 0; i < 6; i += 1) {
    const result = await within(h.stream.next(), '读块')
    assert.equal(result.done, false)
    h.order.push('chunk:' + result.value?.type)
    chunks.push(result.value)
  }
  assert.deepEqual(chunks, [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '你' },
    { type: 'text-delta', index: 0, text: '好' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '你好' } },
    { type: 'usage', usage: { inputTokens: 12, outputTokens: 3 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.deepEqual(h.order.slice(0, 2), ['commit', 'chunk:block-start'], 'commit 要在第一个内容块交出之前')
  assert.equal(h.order.filter((x) => x === 'commit').length, 1)
  const t0 = performance.now()
  assert.deepEqual(await within(h.stream.next(), 'finish 之后的 next()', 200), { done: true, value: undefined })
  assert.ok(performance.now() - t0 < 50, 'finish 之后的 next() 等了原生')
  assert.deepEqual(h.whys, ['done'])
  assert.equal(h.order.at(-1), 'release')
  assertAlive(h.native, h.pump)
  assert.deepEqual(await h.stream.next(), { done: true, value: undefined })
})

test('只有 done 让原生活下去：工具调用那一步 done 之后原生挂着调用活着，泵接着读；下一个流挂上、答了调用，同一个原生接着出块；再下一回合也是', async (t) => {
  const h = await start(t, { turns: [[...TOOL_SAMPLING, ...ANSWER], ANSWER] })
  const first = await drain(h.stream)
  assert.deepEqual(first, [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '先读' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: '先读' } },
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: 'call-1', name: 'read', argumentsDelta: '{"path":"a.txt"}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"a.txt"}' } },
    { type: 'usage', usage: { inputTokens: 40, outputTokens: 9, cacheReadTokens: 100 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
  await settle()
  assertAlive(h.native, h.pump)
  assert.deepEqual(h.native.pendingCalls(), ['call-1'], '原生该挂着这个调用')

  const second = h.open()
  await h.native.answer('call-1', { text: 'a 的内容', isError: false })
  const chunks = await drain(second)
  assert.deepEqual(chunks.map((c) => c.type), ['block-start', 'text-delta', 'text-delta', 'block-end', 'usage', 'finish'])
  assert.equal(/** @type {any} */ (chunks[0]).index, 0, '新流的块编号从 0 起')
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })

  const third = h.open()
  await h.native.push([{ type: 'text', text: '流：第二回合' }])
  assert.deepEqual((await drain(third)).at(-1), { type: 'finish', reason: { kind: 'stop' } })
  await settle()
  assert.deepEqual(h.whys, ['done', 'done', 'done'])
  assertAlive(h.native, h.pump)
})

test('一个流跨两次采样时 usage 只报最后一次，紧挨在 finish 前', async (t) => {
  const h = await start(t, { turns: [[
    { type: 'block-start', block: 'text' }, { type: 'text', delta: '一' }, { type: 'block-end' },
    { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'sampling-end', callIds: [] },
    { type: 'block-start', block: 'text' }, { type: 'text', delta: '二' }, { type: 'block-end' },
    { type: 'usage', inputTokens: 20, outputTokens: 7, cacheWriteTokens: 5 }, { type: 'turn-end', reason: 'stop' },
  ]] })
  const chunks = await drain(h.stream)
  const usages = chunks.filter((c) => c.type === 'usage')
  assert.deepEqual(usages, [{ type: 'usage', usage: { inputTokens: 20, outputTokens: 7, cacheWriteTokens: 5 } }])
  assert.equal(chunks.at(-2)?.type, 'usage')
  assert.deepEqual(chunks.filter((c) => c.type === 'block-start').map((c) => /** @type {any} */ (c).index), [0, 1])
  assertAlive(h.native, h.pump)
})

test('return()：停在 next() 上时 1 ms 内收尾，停着的那次以 done 落定；原生被中断并关掉（流式中途被丢下）', async (t) => {
  const h = await start(t, { turns: [TEXT_THEN_SILENT] })
  await read(h.stream, 2)
  const pending = h.stream.next()
  await settle()
  const t0 = performance.now()
  await h.stream.return()
  const elapsed = performance.now() - t0
  assert.ok(elapsed < 1, 'return() 用了 ' + elapsed.toFixed(3) + ' ms')
  assert.deepEqual(await within(pending, '停着的 next()', 50), { done: true, value: undefined })
  assert.deepEqual(h.whys, ['return'])
  assertKilled(h.native, h.pump, 'return')
  assert.equal(h.order.at(-1), 'release')
  assert.deepEqual(await h.stream.next(), { done: true, value: undefined })
})

test('return() 落在 finish 之后、done 之前：DSH 没记下这一步的调用，关原生', async (t) => {
  const h = await start(t, { turns: [TOOL_SAMPLING] })
  const chunks = await read(h.stream, 8)
  assert.equal(chunks.at(-1)?.type, 'finish')
  await h.stream.return()
  assert.deepEqual(h.whys, ['returned-after-finish'])
  assertKilled(h.native, h.pump, 'returned-after-finish')
})

test('原生已采样完、usage 与 finish 还在信箱里 DSH 就走了：关原生', async (t) => {
  const h = await start(t, { turns: [TOOL_SAMPLING] })
  await read(h.stream, 1)
  await settle()
  await h.stream.return()
  assert.deepEqual(h.whys, ['return'])
  assertKilled(h.native, h.pump, 'return')
})

test('signal 中止：停着的 next() 立即以 done 落定，原生被关；进来时已经中止的不挂信箱、不碰原生，第一次 next() 抛 ABORTED', async (t) => {
  const controller = new AbortController()
  const h = await start(t, { turns: [TEXT_THEN_SILENT] }, { stream: { signal: controller.signal } })
  await read(h.stream, 2)
  const pending = h.stream.next()
  await settle()
  controller.abort()
  assert.deepEqual(await within(pending, '中止后停着的 next()', 50), { done: true, value: undefined })
  await within(h.pump.kill('x'), '收尾')
  assert.deepEqual(h.whys, ['abort'])
  assertKilled(h.native, h.pump, 'abort')

  const g = await start(t, { turns: [[{ pause: 'silent' }]] }, { stream: { signal: AbortSignal.abort() } })
  await assert.rejects(g.stream.next(), (error) => error instanceof BridgeStreamError && /** @type {Thrown} */ (error).code === 'ABORTED')
  assert.deepEqual(await g.stream.next(), { done: true, value: undefined })
  assert.deepEqual(g.whys, [])
  assertAlive(g.native, g.pump)
  // 没挂信箱：同一个泵上照样能挂（已有流挂着时 attach 会抛）。
  g.pump.attach()
})

test('throw()：收尾、关原生，把错误原样抛回', async (t) => {
  const h = await start(t, { turns: [TEXT_THEN_SILENT] })
  await read(h.stream, 1)
  const error = new Error('DSH 那边出错')
  await assert.rejects(h.stream.throw(error), (thrown) => thrown === error)
  assert.deepEqual(h.whys, ['throw'])
  assertKilled(h.native, h.pump, 'throw')
})

test('preempted：同一键来了新的主请求，旧流不等就收尾、停着的 next() 以 done 落定、原生被关；之后挂上的流以 STREAM_CLOSED 结束', async (t) => {
  const h = await start(t, { turns: [TEXT_THEN_SILENT] })
  await read(h.stream, 2)
  const pending = h.stream.next()
  await settle()
  await within(h.stream.preempt(), '抢占')
  assert.deepEqual(await within(pending, '被抢占的 next()', 50), { done: true, value: undefined })
  assert.deepEqual(h.whys, ['preempted'])
  assertKilled(h.native, h.pump, 'preempted')
  const error = await failure(h.open())
  assert.equal(error.code, 'STREAM_CLOSED')
})

test('信箱上限：DSH 不取、原生一直出，超了上限以 TRANSPORT 结束并关原生；同一剧本在缺省上限下照常读完', async (t) => {
  /** @type {ScriptStep[]} */
  const flood = [{ type: 'block-start', block: 'text' }]
  for (let i = 0; i < 40; i += 1) flood.push({ type: 'text', delta: '字'.repeat(10) })
  flood.push({ type: 'block-end' }, { type: 'usage', inputTokens: 1, outputTokens: 40 }, { type: 'turn-end', reason: 'stop' })

  const h = await start(t, { turns: [flood] }, { pump: { mailboxBytes: 500 } })
  await settle()
  await settle()
  const error = await failure(h.stream)
  assert.equal(error.code, 'TRANSPORT')
  assert.match(error.message, /500/)
  assert.deepEqual(h.whys, ['failed'])
  assertKilled(h.native, h.pump, 'mailbox-overflow')

  assert.equal(MAILBOX_BYTES, 8 * 1024 * 1024)
  const g = await start(t, { turns: [flood] })
  await settle()
  await settle()
  const chunks = await drain(g.stream)
  assert.equal(chunks.filter((c) => c.type === 'text-delta').length, 40)
  assertAlive(g.native, g.pump)
})

test('收尾超时就强杀：原生卡死时 interrupt、close 各等 cleanupStepMs，close 到点没完成就 forceKill，写一行「卡死」', async (t) => {
  const h = await start(t, { turns: [TEXT_THEN_SILENT], hang: true })
  await read(h.stream, 2)
  const t0 = performance.now()
  await within(h.stream.return(), '卡死时的 return()', 1000)
  const elapsed = performance.now() - t0
  assert.ok(elapsed >= 2 * STEP_MS - 2, '没有等满两步的时限：' + elapsed.toFixed(1) + ' ms')
  assert.equal(h.native.killed, true, '没有强杀')
  assert.ok(h.warnings.some((w) => w.includes('卡死')), '没有写「卡死」：' + JSON.stringify(h.warnings))
  assertKilled(h.native, h.pump, 'return')
})

test('收尾每步的时限缺省是 MB 的 CLEANUP_STEP_MS 5 s（0.6 s 只是不能更低的下限）：拨钟拨到 5 s 前一刻还没强杀，到 10 s（两步）才强杀', async (t) => {
  assert.equal(CLEANUP_STEP_MS, 5000)
  const driver = new ScriptedDriver({ turns: [TEXT_THEN_SILENT], hang: true })
  const native = /** @type {ScriptedSession} */ (await driver.open(SPEC))
  t.after(() => { native.kill() })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  /** @type {string[]} */
  const warnings = []
  const pump = new Pump(native, { forceKill: () => native.kill(), logger: { warn: (text) => { warnings.push(text) } } })
  await settle()
  const killing = pump.kill('return')
  await settle()
  t.mock.timers.tick(CLEANUP_STEP_MS - 1)
  await settle()
  assert.equal(native.closes, 0, 'interrupt 的时限还没到就去关了')
  t.mock.timers.tick(1)
  await settle()
  assert.equal(native.closes, 1, 'interrupt 到点之后该去关')
  t.mock.timers.tick(CLEANUP_STEP_MS - 1)
  await settle()
  assert.equal(native.killed, false, '还没到时限就强杀了')
  t.mock.timers.tick(1)
  await settle()
  await killing
  assert.equal(native.killed, true)
  assert.ok(warnings.some((w) => w.includes('卡死')))
})

test('停滞：next() 等原生事件超过 stallMs 以 TIMEOUT 结束、关原生；缺省 stallMs 是 G20 的 660000', async (t) => {
  assert.equal(STALL_MS, 660_000)
  const h = await start(t, { turns: [TEXT_THEN_SILENT] })
  await read(h.stream, 2)
  const error = await failure(h.stream)
  assert.equal(error.code, 'TIMEOUT')
  assert.deepEqual(h.whys, ['failed'])
  assertKilled(h.native, h.pump, 'failed')
})

test('不给 stallMs 时停滞计时用的是 STALL_MS（G20）：拨钟拨到 660000 ms 前一刻还在等，到点才以 TIMEOUT 结束', async (t) => {
  const driver = new ScriptedDriver({ turns: [TEXT_THEN_SILENT] })
  const native = /** @type {ScriptedSession} */ (await driver.open(SPEC))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pump = new Pump(native, { forceKill: () => native.kill(), logger: { warn: () => {} } })
  t.after(async () => {
    if (!native.killed) await native.close()
    await pump.finished
  })
  const stream = bridgeStream(pump)
  for (let i = 0; i < 2; i += 1) assert.equal((await stream.next()).done, false)
  let settled = false
  const waiting = stream.next().then(
    (result) => { settled = true; return result },
    (/** @type {unknown} */ error) => { settled = true; return error },
  )
  await settle()
  t.mock.timers.tick(STALL_MS - 1)
  await settle()
  assert.equal(settled, false, '没到 STALL_MS 就不等了')
  t.mock.timers.tick(1)
  // 钟拨住了，不能用 within 限时：转几拍，没落定就判失败，不挂住整个测试。
  for (let i = 0; i < 50 && !settled; i += 1) await settle()
  assert.equal(settled, true, '到了 STALL_MS 还在等')
  const error = await waiting
  assert.ok(error instanceof BridgeStreamError, '到了 STALL_MS 没有以失败结束：' + JSON.stringify(error))
  assert.equal(/** @type {Thrown} */ (error).code, 'TIMEOUT')
  assertKilled(native, pump, 'failed')
})

test('半截流（G39）已出块：前面没有 usage 的 sampling-end（CLI 补发的、前面没有 message_delta 的 message_stop）以 STREAM_CLOSED 结束，中断并关掉原生', async (t) => {
  const h = await start(t, { turns: [[
    { type: 'block-start', block: 'text' }, { type: 'text', delta: '半截' }, { type: 'block-end' }, { type: 'sampling-end', callIds: [] },
    { type: 'block-start', block: 'text' }, { type: 'text', delta: '重发' }, { type: 'block-end' },
    { type: 'usage', inputTokens: 5, outputTokens: 2 }, { type: 'turn-end', reason: 'stop' },
  ]] })
  const chunks = await read(h.stream, 3)
  assert.deepEqual(chunks.map((c) => c.type), ['block-start', 'text-delta', 'block-end'])
  const error = await failure(h.stream)
  assert.equal(error.code, 'STREAM_CLOSED')
  assert.deepEqual(h.whys, ['failed'])
  assertKilled(h.native, h.pump, 'failed')
})

test('半截流（G39）没出块：不出块，接着读 CLI 的流式重发，交出的只有重发的那些，原生活着', async (t) => {
  const h = await start(t, { turns: [[
    { type: 'heartbeat' }, { type: 'sampling-end', callIds: [] },
    { type: 'block-start', block: 'text' }, { type: 'text', delta: '重发' }, { type: 'block-end' },
    { type: 'usage', inputTokens: 5, outputTokens: 2 }, { type: 'turn-end', reason: 'stop' },
  ]] })
  assert.deepEqual(await drain(h.stream), [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '重发' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '重发' } },
    { type: 'usage', usage: { inputTokens: 5, outputTokens: 2 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.deepEqual(h.whys, ['done'])
  assertAlive(h.native, h.pump)
})

test('原生交来的失败、dead、不是桥要的中断、事件自己结束：各以对应的码结束并关原生；失败的 retryAfterMs 交给 DSH', async (t) => {
  /** @type {Array<[string, ScriptStep, string]>} */
  const cases = [
    ['failure', { type: 'failure', code: 'RATE_LIMIT', message: '上游限流', scope: null, retryAfterMs: 3000 }, 'RATE_LIMIT'],
    ['dead', { type: 'dead', reason: '子进程退出' }, 'STREAM_CLOSED'],
    ['interrupted', { type: 'turn-end', reason: 'interrupted' }, 'STREAM_CLOSED'],
  ]
  for (const [name, step, code] of cases) {
    const h = await start(t, { turns: [[{ type: 'block-start', block: 'text' }, { type: 'text', delta: '一' }, step]] })
    const error = await failure(h.stream)
    assert.equal(error.code, code, name)
    if (name === 'failure') assert.equal(error.failure.providerRetryAfterMs, 3000)
    assertKilled(h.native, h.pump, 'failed')
  }
  // 原生的事件自己结束了（进程没了）：泵判 dead，挂着的流以 STREAM_CLOSED 结束。
  const h = await start(t, { turns: [TEXT_THEN_SILENT] })
  await read(h.stream, 2)
  h.native.kill()
  const error = await failure(h.stream)
  assert.equal(error.code, 'STREAM_CLOSED')
  assert.equal(h.pump.dead, 'ended')
  await within(h.pump.finished, '泵走完')
})

test('没有流挂着时：heartbeat、quota 不碰原生（quota 交给 onQuota），别的产出没人接就中断、关掉、dead；有流挂着时 quota 也不进块', async (t) => {
  const quota = { type: /** @type {const} */ ('quota'), info: { status: 'allowed', window: 'five_hour' } }
  const h = await start(t, { turns: [[quota, ...ANSWER], [quota, { type: 'heartbeat' }, { pause: 'silent' }]] })
  const chunks = await drain(h.stream)
  assert.ok(chunks.every((c) => c.type !== /** @type {string} */ ('quota')))
  assert.deepEqual(h.quotas, [quota.info])
  await h.native.push([{ type: 'text', text: '没有流挂着' }])
  await settle()
  assert.deepEqual(h.quotas, [quota.info, quota.info])
  assertAlive(h.native, h.pump)
  // 这一回合在没有流挂着时交出 turn-end（别人中断的）：没人接的产出。
  await h.native.interrupt()
  await settle()
  assert.equal(h.pump.dead, 'unclaimed:turn-end')
  assert.equal(h.native.returned, false)
  assert.equal(h.native.closes, 1)

  // 下一回合在没有流挂着时出块：同样。
  const g = await start(t, { turns: [ANSWER, ANSWER] })
  await drain(g.stream)
  await g.native.push([{ type: 'text', text: '没有流挂着' }])
  await settle()
  assert.equal(g.pump.dead, 'unclaimed:block-start')
  assert.equal(g.native.returned, false)
  assert.equal(g.native.closes, 1)
})

test('commit 出错：以 UNKNOWN 结束，不交出内容块，关原生', async (t) => {
  const h = await start(t, { turns: [ANSWER] }, { stream: { commit: () => { throw new Error('号池不在了') } } })
  const error = await failure(h.stream)
  assert.equal(error.code, 'UNKNOWN')
  assertKilled(h.native, h.pump, 'failed')
})

test('泵读原生事件从不跳出 for await（E0-7）：给事件套一层记账的迭代器，done、各种关法下都没有调过它的 return()，关掉之后循环自己走完', async (t) => {
  for (const end of ['done', 'return', 'failed']) {
    const driver = new ScriptedDriver({ turns: [end === 'failed' ? [{ type: 'block-start', block: 'text' }, { type: 'dead', reason: 'x' }] : ANSWER, ANSWER] })
    const native = /** @type {ScriptedSession} */ (await driver.open(SPEC))
    let returns = 0
    const inner = native.events[Symbol.asyncIterator]()
    const counted = {
      events: {
        [Symbol.asyncIterator]: () => ({
          next: () => inner.next(),
          return: async () => { returns += 1; return inner.return?.() ?? { done: true, value: undefined } },
        }),
      },
    }
    const wrapped = /** @type {ScriptedSession} */ (/** @type {unknown} */ ({ ...native, ...counted,
      push: native.push, answer: native.answer, interrupt: native.interrupt, close: native.close, rss: native.rss }))
    const pump = new Pump(wrapped, { cleanupStepMs: STEP_MS, forceKill: () => native.kill() })
    const stream = bridgeStream(pump, { cleanupStepMs: STEP_MS, stallMs: STALL_TEST_MS })
    if (end === 'done') {
      await drain(stream)
      await native.push([{ type: 'text', text: '第二回合' }])
      await settle()
      assert.equal(pump.dead, 'unclaimed:block-start')
    } else if (end === 'return') {
      await read(stream, 1)
      await stream.return()
    } else {
      await failure(stream)
    }
    await within(pump.finished, end + '：关掉之后泵走完')
    assert.equal(returns, 0, end + '：泵调了事件迭代器的 return()')
    assert.equal(native.returned, false, end)
    assert.ok(native.closes >= 1, end + '：原生没关')
  }
})
