// @ts-check
// 桥的两组契约对假实现跑（claude-bridge 方案 4.1、B1）：RuntimeDriver 对 ScriptedDriver，RuntimePool 对 MemoryRuntimePool。
// 真实现各在自己的测试里跑同一组（ClaudeDriver 接假 SDK：tests/claude-driver.test.mjs；SlotRuntimePool 加 RuntimeAutoSwitch：tests/runtime-pool.test.mjs）。
// 另测 ScriptedDriver 那三种不守规矩的样子（沉默、卡死、被丢弃后继续发送）真像说的那样，桥的测试要靠它们。
// 不起进程、不连网、不写盘；令牌都是编的。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { run as runDriverContract } from './contracts/runtime-driver.contract.js'
import { run as runPoolContract } from './contracts/runtime-pool.contract.js'
import { AGY_TRAITS, CLAUDE_TRAITS, ScriptedDriver } from './fakes/scripted-driver.js'
import { MemoryRuntimePool } from './fakes/memory-runtime-pool.js'

/** @import { OpenSpec, NativeEvent } from '../types/runtime-driver.js' */
/** @import { ScriptStep } from './fakes/scripted-driver.js' */
/** @import { DriverScenario } from './contracts/runtime-driver.contract.js' */

const NOW = Date.UTC(2026, 11, 7, 12)

/** @type {OpenSpec} */
const SPEC = {
  account: { accountId: 'claude:fake-0', configDir: '/nonexistent/claude-slots/fake-0', auth: 'login' },
  model: 'claude-sonnet-4-6',
  system: '契约：系统提示',
  tools: [{ name: 'read', description: '读一个文件', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }],
  seed: [],
  start: { prompt: [{ type: 'text', text: '契约：第一句' }] },
}

/** @param {string} text @returns {ScriptStep[]} */
const answerWith = (text) => [
  { type: 'block-start', block: 'text' }, { type: 'text', delta: text.slice(0, 2) }, { type: 'text', delta: text.slice(2) }, { type: 'block-end' },
  { type: 'usage', inputTokens: 12, outputTokens: 3 }, { type: 'turn-end', reason: 'stop' },
]

/** 契约的三个剧本写成 ScriptedDriver 的回合。 @type {Record<DriverScenario, ScriptStep[][]>} */
const SCENARIOS = {
  text: [answerWith('契约：第一段'), answerWith('契约：第二段')],
  tool: [[
    { type: 'block-start', block: 'reasoning' }, { type: 'reasoning', delta: '先读文件' }, { type: 'block-end' },
    { type: 'tool-call', id: 'call-1', name: 'read', args: { path: 'a.txt' } }, { type: 'sampling-end', callIds: ['call-1'] },
    ...answerWith('契约：读完了'),
  ]],
  silent: [[{ pause: 'silent' }, ...answerWith('契约：不该出来')]],
}

runDriverContract('ScriptedDriver', async (_t, scenario) => ({ driver: new ScriptedDriver({ turns: SCENARIOS[scenario] }), spec: SPEC }))

runPoolContract('MemoryRuntimePool', async (_t, setup) => {
  const ids = Array.from({ length: setup.accounts }, (_, index) => 'claude:fake-' + index)
  const tokens = ids.map((_, index) => ((setup.tokens ?? []).includes(index) ? 'sk-ant-oat01-FAKE-contract-' + index + '-0000000000' : null))
  const pool = new MemoryRuntimePool({
    accounts: ids.map((accountId, index) => ({ accountId, auth: tokens[index] === null ? 'login' : 'token', token: tokens[index], enabled: !(setup.disabled ?? []).includes(index) })),
    current: setup.current === undefined || setup.current === null ? null : ids[setup.current],
    autoSwitch: () => setup.autoSwitch,
    now: () => NOW,
  })
  return { pool, ids, tokens, setToken: async (accountId, value) => { pool.setToken(accountId, value) }, now: NOW }
})

/** 短窗口里落没落定（计时器总会清掉）。 @param {Promise<unknown>} pending @param {number} [ms] */
async function settles(pending, ms = 30) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms) })
  const result = await Promise.race([pending.then(() => true, () => true), late])
  clearTimeout(timer)
  return result
}

/** 该落定的承诺最多等这么久（假实现写坏时测试照样在这里停下，不挂到整个测试的超时）。 @template T @param {Promise<T>} pending @param {number} [ms] @returns {Promise<T>} */
async function bounded(pending, ms = 2000) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(ms + ' ms 内没有落定')), ms) })
  try {
    return await Promise.race([pending, late])
  } finally {
    clearTimeout(timer)
  }
}

/** 读完一个会话的事件（至多 limit 个）。 @param {AsyncIterable<NativeEvent>} events @param {number} [limit] */
async function drain(events, limit = 1000) {
  const seen = []
  const iterator = events[Symbol.asyncIterator]()
  for (let i = 0; i < limit; i += 1) {
    const result = await bounded(iterator.next())
    if (result.done) return seen
    seen.push(result.value)
  }
  throw new Error('读了 ' + limit + ' 个还没完')
}

/** 读到这一种事件（含）为止（至多 limit 个）。 @param {AsyncIterator<NativeEvent>} iterator @param {NativeEvent['type']} type @param {number} [limit] */
async function readUntil(iterator, type, limit = 1000) {
  const seen = []
  for (let i = 0; i < limit; i += 1) {
    const result = await bounded(iterator.next())
    assert.equal(result.done, false, '没读到 ' + type + ' 就结束了')
    seen.push(result.value)
    if (result.value.type === type) return seen
  }
  throw new Error('读了 ' + limit + ' 个还没读到 ' + type)
}

test('ScriptedDriver：traits 不给就照 id 取 claude 或 agy 的值；open 收到的 spec 原样记下', async () => {
  assert.deepEqual(new ScriptedDriver({ turns: [] }).traits, CLAUDE_TRAITS)
  const agy = new ScriptedDriver({ id: 'agy', turns: [] })
  assert.deepEqual(agy.traits, AGY_TRAITS)
  const session = await agy.open(SPEC)
  assert.equal(agy.sessions[0], session)
  assert.equal(session.spec, SPEC)
  await session.close()
})

test('ScriptedDriver：openError 让 open 以它拒绝，不留会话', async () => {
  const error = new Error('契约：起不来')
  const driver = new ScriptedDriver({ turns: [], openError: error })
  await assert.rejects(driver.open(SPEC), (thrown) => thrown === error)
  assert.equal(driver.sessions.length, 0)
})

test('ScriptedDriver 沉默：停顿之后什么都不发，中断了以 turn-end interrupted 收尾、剩下的不出来', async () => {
  const session = await new ScriptedDriver({ turns: SCENARIOS.silent }).open(SPEC)
  const iterator = session.events[Symbol.asyncIterator]()
  const first = iterator.next()
  assert.equal(await settles(first), false)
  await session.interrupt()
  assert.deepEqual(await bounded(first), { value: { type: 'turn-end', reason: 'interrupted' }, done: false })
  await session.close()
  assert.deepEqual(await bounded(iterator.next()), { value: undefined, done: true })
})

test('ScriptedDriver 卡死：interrupt、close 一直不落定，事件也不结束，直到 kill()；kill 之后都落定、事件结束', async () => {
  const session = await new ScriptedDriver({ turns: SCENARIOS.silent, hang: true }).open(SPEC)
  const iterator = session.events[Symbol.asyncIterator]()
  const next = iterator.next()
  const interrupting = session.interrupt()
  const closing = session.close()
  assert.equal(await settles(interrupting), false)
  assert.equal(await settles(closing), false)
  assert.equal(await settles(next), false)
  assert.notEqual(session.rss(), null)
  session.kill()
  assert.equal(await settles(interrupting), true)
  assert.equal(await settles(closing), true)
  assert.deepEqual(await bounded(next), { value: undefined, done: true })
  assert.equal(session.rss(), null)
  assert.equal(session.killed, true)
})

test('ScriptedDriver 被丢弃后继续发送：close 之后照样交出这一回合剩下的事件（不停顿、不等调用），交完才结束', async () => {
  const session = await new ScriptedDriver({ turns: SCENARIOS.tool, leakAfterDiscard: true }).open(SPEC)
  const iterator = session.events[Symbol.asyncIterator]()
  await readUntil(iterator, 'sampling-end')
  assert.deepEqual(session.pendingCalls(), ['call-1'])
  await session.close()
  const after = await drain({ [Symbol.asyncIterator]: () => iterator })
  assert.deepEqual(after.map((event) => event.type), ['block-start', 'text', 'text', 'block-end', 'usage', 'turn-end'])
  await assert.rejects(session.push([{ type: 'text', text: '关了' }]))
})

test('ScriptedDriver 被丢弃后继续发送：interrupt 之后不收尾，照样把剩下的交出来', async () => {
  const session = await new ScriptedDriver({ turns: SCENARIOS.silent, leakAfterDiscard: true }).open(SPEC)
  await session.interrupt()
  await session.close()
  const events = await drain(session.events)
  assert.deepEqual(events.map((event) => event.type), ['block-start', 'text', 'text', 'block-end', 'usage', 'turn-end'])
  assert.ok(!events.some((event) => event.type === 'turn-end' && event.reason === 'interrupted'))
})

test('ScriptedDriver：记下 push、answer、interrupt、close 的次数；回合中的 push 只记下、不另开回合', async () => {
  const session = await new ScriptedDriver({ turns: SCENARIOS.tool }).open(SPEC)
  const iterator = session.events[Symbol.asyncIterator]()
  await readUntil(iterator, 'sampling-end')
  await session.push([{ type: 'text', text: '插话' }])
  await session.answer('call-1', { text: '内容', isError: false })
  const rest = await readUntil(iterator, 'turn-end')
  assert.equal(rest.filter((event) => event.type === 'block-start').length, 1, '回合中的 push 不该另开回合')
  assert.equal(await settles(iterator.next()), false, '回合之间不该再有事件')
  assert.deepEqual(session.pushed, [[{ type: 'text', text: '插话' }]])
  assert.deepEqual(session.answered, [{ callId: 'call-1', result: { text: '内容', isError: false } }])
  await session.interrupt()
  await session.close()
  await session.close()
  assert.equal(session.interrupts, 1)
  assert.equal(session.closes, 2)
})
