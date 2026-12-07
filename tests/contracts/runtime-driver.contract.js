// @ts-check
// RuntimeDriver 的契约（types/runtime-driver.d.ts；03 §2.7）：假的（tests/fakes/scripted-driver.js 的 ScriptedDriver）与真的
// （bridge/drivers/claude.js 的 ClaudeDriver 接假 SDK）跑同一组断言。只测接口上看得到的：traits 的取值、一个回合的事件怎样成形、
// 调用要等答、中断之后不再出内容、关了就结束（跳出 for await 也是关）。
// 被测的一方由 make 按剧本名搭好（各自把剧本写成自己的原生消息序列）：
//   text：每个回合答一段文字、以 turn-end stop 收尾，至少两个回合；
//   tool：第一个回合交出一个调用（sampling-end 带它的 id）然后等答，答了之后出一段文字、以 turn-end stop 收尾；
//   silent：第一个回合什么都不发，直到被中断。
// 等待都有上限（WAIT_MS）；「这段时间里不该来」用 QUIET_MS 的短窗口看，看过的那次读留给下一次，不丢事件。
import { test } from 'node:test'
import assert from 'node:assert/strict'

/** @import { RuntimeDriver, NativeSession, NativeEvent, OpenSpec } from '../../types/runtime-driver.js' */

/**
 * @typedef {'text' | 'tool' | 'silent'} DriverScenario
 * @typedef {{ driver: RuntimeDriver, spec: OpenSpec }} DriverUnderTest
 * @typedef {(t: import('node:test').TestContext, scenario: DriverScenario) => Promise<DriverUnderTest>} MakeDriver
 */

/** 该来的事件最多等这么久。 */
const WAIT_MS = 2000
/** 「不该来」的窗口。 */
const QUIET_MS = 30
/** 一个回合最多读这么多事件（防剧本写错时读不完）。 */
const MAX_EVENTS = 10_000
/** 回合之间、等答的时候可以来的（不算内容）。 */
const IDLE_OK = new Set(['heartbeat', 'quota'])

/**
 * 限时等一个承诺：到点没落定就判不过（计时器总会清掉）。
 * @template T @param {Promise<T>} pending @param {number} ms @param {string} what @returns {Promise<T>}
 */
async function within(pending, ms, what) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new assert.AssertionError({ message: what + '：' + ms + ' ms 内没有落定' })), ms) })
  try {
    return await Promise.race([pending, late])
  } finally {
    clearTimeout(timer)
  }
}

/** 一个会话的读者：next 限时读下一个；poll 在短窗口里看有没有，没有就把那次读留给下一次。 @param {NativeSession} session */
function reader(session) {
  const iterator = session.events[Symbol.asyncIterator]()
  /** @type {Promise<IteratorResult<NativeEvent>> | null} */
  let pending = null
  const take = () => (pending ??= iterator.next())
  return {
    iterator,
    /** @param {string} what */
    async next(what) {
      const result = await within(take(), WAIT_MS, what)
      pending = null
      return result
    },
    /** @returns {Promise<IteratorResult<NativeEvent> | null>} */
    async poll() {
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let timer
      const quiet = new Promise((resolve) => { timer = setTimeout(() => resolve(null), QUIET_MS) })
      const result = await Promise.race([take(), quiet])
      clearTimeout(timer)
      if (result !== null) pending = null
      return /** @type {IteratorResult<NativeEvent> | null} */ (result)
    },
    /** 读到 stop（含）为止。 @param {(event: NativeEvent) => boolean} stop @param {string} what */
    async until(stop, what) {
      /** @type {NativeEvent[]} */
      const events = []
      for (let i = 0; i < MAX_EVENTS; i += 1) {
        const result = await this.next(what)
        assert.equal(result.done, false, what + '：事件在 ' + JSON.stringify(events.map((event) => event.type)) + ' 之后就结束了')
        events.push(result.value)
        if (stop(result.value)) return events
      }
      throw new assert.AssertionError({ message: what + '：读了 ' + MAX_EVENTS + ' 个事件还没到头' })
    },
    /** 短窗口里不该来内容（心跳、额度事件可以来）。 @param {string} what */
    async quiet(what) {
      for (let i = 0; i < MAX_EVENTS; i += 1) {
        const result = await this.poll()
        if (result === null) return
        assert.ok(!result.done && IDLE_OK.has(result.value.type), what + '：不该来的 ' + JSON.stringify(result.done ? 'done' : result.value))
      }
    },
  }
}

const endsTurn = (/** @type {NativeEvent} */ event) => event.type === 'turn-end' || event.type === 'dead'
const CONTENT = new Set(['block-start', 'text', 'reasoning', 'tool-call', 'block-end', 'sampling-end'])

/**
 * 一段事件成形：块成对、不嵌套，文字与推理只在同种的块里，调用不在块里，sampling-end 的 id 都是这次采样前面交过的调用，块都关了。
 * @param {NativeEvent[]} events @param {string} what
 */
function assertWellFormed(events, what) {
  /** @type {'text' | 'reasoning' | null} */
  let open = null
  /** @type {Set<string>} */
  let calls = new Set()
  for (const [index, event] of events.entries()) {
    const at = what + '：第 ' + index + ' 个事件 ' + JSON.stringify(event)
    if (event.type === 'block-start') {
      assert.equal(open, null, at + ' 前一个块还没关')
      open = event.block
    } else if (event.type === 'text' || event.type === 'reasoning') {
      assert.equal(open, event.type, at + ' 不在同种的块里')
      assert.equal(typeof event.delta, 'string', at)
    } else if (event.type === 'block-end') {
      assert.notEqual(open, null, at + ' 没有开着的块')
      open = null
    } else if (event.type === 'tool-call') {
      assert.equal(open, null, at + ' 调用不该在块里')
      assert.ok(typeof event.id === 'string' && event.id !== '' && typeof event.name === 'string' && event.name !== '', at)
      calls.add(event.id)
    } else if (event.type === 'sampling-end') {
      assert.equal(open, null, at + ' 块还没关')
      for (const callId of event.callIds) assert.ok(calls.has(callId), at + ' 带了没交过的调用 ' + callId)
      calls = new Set()
    } else if (event.type === 'turn-end' || event.type === 'dead') {
      assert.equal(open, null, at + ' 块还没关')
    }
  }
}

/** 这段事件里的文字。 @param {NativeEvent[]} events */
const textOf = (events) => events.map((event) => (event.type === 'text' ? event.delta : '')).join('')

/**
 * 对一种实现跑整组契约。
 * @param {string} name 实现的名字（进测试名）
 * @param {MakeDriver} make
 */
export function run(name, make) {
  /** 开一个会话，测试完一定关掉。 @param {import('node:test').TestContext} t @param {DriverScenario} scenario */
  async function openFor(t, scenario) {
    const { driver, spec } = await make(t, scenario)
    const session = await within(driver.open(spec), WAIT_MS, 'open')
    t.after(() => within(session.close(), WAIT_MS, '收尾的 close'))
    return { driver, session, events: reader(session) }
  }

  test(name + '：id 与 traits 只取 03 §2.7 列出的值', async (t) => {
    const { driver } = await make(t, 'text')
    assert.ok(['claude', 'agy'].includes(driver.id), String(driver.id))
    assert.ok(['many', 'one'].includes(driver.traits.callsPerSampling))
    assert.ok(driver.traits.holdLimitMs === null || (Number.isInteger(driver.traits.holdLimitMs) && driver.traits.holdLimitMs > 0))
    assert.ok(['structured', 'text'].includes(driver.traits.seed))
    assert.ok(['meta-line', 'none'].includes(driver.traits.resultsTail))
  })

  test(name + '：一个回合是成形的事件序列，以 turn-end stop 收尾；回合之间不出内容；push 开始下一个回合', async (t) => {
    const { session, events } = await openFor(t, 'text')
    const first = await events.until(endsTurn, '第一个回合')
    assertWellFormed(first, '第一个回合')
    assert.deepEqual(first.at(-1), { type: 'turn-end', reason: 'stop' })
    assert.notEqual(textOf(first), '', '第一个回合没有文字')
    await events.quiet('回合之间')
    await within(session.push([{ type: 'text', text: '契约：下一句' }]), WAIT_MS, 'push')
    const second = await events.until(endsTurn, '第二个回合')
    assertWellFormed(second, '第二个回合')
    assert.deepEqual(second.at(-1), { type: 'turn-end', reason: 'stop' })
    assert.notEqual(textOf(second), '', '第二个回合没有文字')
  })

  test(name + '：调用交出之后、答之前不出内容；不认得的 callId 拒绝；答了之后回合接着走完，同一个调用不能答两次', async (t) => {
    const { session, events } = await openFor(t, 'tool')
    const sampling = await events.until((event) => event.type === 'sampling-end' || endsTurn(event), '到 sampling-end')
    assertWellFormed(sampling, '第一次采样')
    const end = sampling.at(-1)
    assert.equal(end?.type, 'sampling-end', '回合没等答就结束了：' + JSON.stringify(end))
    const call = sampling.find((event) => event.type === 'tool-call')
    assert.ok(call?.type === 'tool-call' && end?.type === 'sampling-end' && end.callIds.includes(call.id), '没有交出调用，或 sampling-end 没带它')
    await events.quiet('等答的时候')
    await assert.rejects(within(session.answer('契约-不存在的调用', { text: 'x', isError: false }), WAIT_MS, '答不认得的调用'))
    await within(session.answer(call.id, { text: '契约：结果', isError: false }), WAIT_MS, 'answer')
    const rest = await events.until(endsTurn, '答了之后')
    assertWellFormed(rest, '答了之后')
    assert.deepEqual(rest.at(-1), { type: 'turn-end', reason: 'stop' })
    assert.notEqual(textOf(rest), '', '答了之后没有文字')
    await assert.rejects(within(session.answer(call.id, { text: 'again', isError: false }), WAIT_MS, '再答一次'))
  })

  test(name + '：中断之后这一回合不再出内容，以 turn-end 或 dead 收尾', async (t) => {
    const { session, events } = await openFor(t, 'silent')
    await events.quiet('沉默的回合')
    await within(session.interrupt(), WAIT_MS, 'interrupt')
    const tail = await events.until(endsTurn, '中断之后')
    const content = tail.filter((event) => CONTENT.has(event.type))
    assert.deepEqual(content, [], '中断之后还出了内容')
    await events.quiet('中断收尾之后')
  })

  test(name + '：close 之后事件结束、push 与 answer 拒绝、rss 是 null；重复 close 不出错；开着时 rss 是 null 或非负的数', async (t) => {
    const { session, events } = await openFor(t, 'text')
    const rss = session.rss()
    assert.ok(rss === null || (Number.isFinite(rss) && rss >= 0), String(rss))
    await within(session.close(), WAIT_MS, 'close')
    await within(session.close(), WAIT_MS, '第二次 close')
    // 关之前已经交出、还没读的可以读到；之后一定结束。
    for (let i = 0; i < MAX_EVENTS; i += 1) {
      const result = await events.next('关了之后的事件')
      if (result.done) break
    }
    await assert.rejects(within(session.push([{ type: 'text', text: '契约：关了' }]), WAIT_MS, '关了之后 push'))
    await assert.rejects(within(session.answer('契约-任何调用', { text: 'x', isError: false }), WAIT_MS, '关了之后 answer'))
    assert.equal(session.rss(), null)
  })

  test(name + '：跳出 for await（迭代器 return）就是关掉会话', async (t) => {
    const { session } = await openFor(t, 'text')
    let seen = 0
    for await (const event of session.events) {
      assert.equal(typeof event.type, 'string')
      seen += 1
      break
    }
    assert.equal(seen, 1)
    await assert.rejects(within(session.push([{ type: 'text', text: '契约：跳出之后' }]), WAIT_MS, '跳出之后 push'))
    assert.equal(session.rss(), null)
  })
}
