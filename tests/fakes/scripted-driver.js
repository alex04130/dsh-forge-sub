// @ts-check
// 共用的假运行时（types/runtime-driver.d.ts 的 RuntimeDriver；03 §2.7、§6）：不起进程、不连任何地方，按排好的回合交出原生事件。
// 和真的那一份（bridge/drivers/claude.js 接假 SDK）跑同一组契约（tests/contracts/runtime-driver.contract.js）。
//
// 剧本：turns 是一串回合，每个打开的会话从头照它演。open 开始第一个回合，之后每次 push（回合之间）开始下一个；回合里的一步是一个事件，
// 或 { pause: 'silent' }（从这里起什么都不发，直到 interrupt 或 close）。交出 sampling-end 且 callIds 不空时停下，等这些调用都 answer 过再往下演。
// 正常时：interrupt 丢掉这一回合剩下的、交出 turn-end interrupted；close 丢掉没读的、事件结束；跳出 for await（迭代器 return）就是 close。
// 三种不守规矩的样子（契约只对正常的跑，这三种给桥的测试用，03:168）：
//   - 沉默：剧本里写 { pause: 'silent' }；
//   - 卡死（hang）：interrupt、close 交出的承诺一直不落定，事件也不结束，直到测试调 kill()（等于收尾超时之后 SIGKILL）；
//   - 被丢弃后继续发送（leakAfterDiscard）：interrupt、close 之后照样把这一回合剩下的事件交出来（不停顿、不等调用），交完才结束。
// 每个会话记下收到的 spec、push、answer 与 interrupt、close 的次数，给测试断言。

/** @import { RuntimeDriver, NativeSession, NativeEvent, OpenSpec, OneShotSpec, Item, DriverTraits } from '../../types/runtime-driver.js' */

/**
 * @typedef {NativeEvent | { pause: 'silent' }} ScriptStep
 * @typedef {{
 *   id?: 'claude' | 'agy',
 *   traits?: DriverTraits,
 *   turns: ScriptStep[][],
 *   hang?: boolean,
 *   leakAfterDiscard?: boolean,
 *   rss?: number,
 *   openError?: Error,
 *   readyError?: Error,
 * }} ScriptedDriverOptions
 *   traits 不给就照 id（claude 或 agy）的取值；rss：会话开着时 rss() 交的数；openError：给了就让 open、oneShot 以它拒绝；
 *   readyError：给了就让 ready、open、oneShot 都以它拒绝（运行时载不到的样子）。oneShot 的会话照同一份剧本演，spec 是 OneShotSpec。
 */

/** claude 的取值（MB §3.0）。 @type {DriverTraits} */
export const CLAUDE_TRAITS = Object.freeze({ callsPerSampling: 'many', holdLimitMs: null, seed: 'structured', resultsTail: 'meta-line' })
/** agy 的取值（MB §3.0）。 @type {DriverTraits} */
export const AGY_TRAITS = Object.freeze({ callsPerSampling: 'one', holdLimitMs: 180_000, seed: 'text', resultsTail: 'none' })

const DEFAULT_RSS = 64 * 1024 * 1024

/** @param {ScriptStep} step @returns {step is { pause: 'silent' }} */
const isPause = (step) => 'pause' in step

/** @implements {NativeSession} */
export class ScriptedSession {
  /** @type {ScriptStep[][]} */
  #turns
  #nextTurn = 0
  /** 这一回合还没演的。 @type {ScriptStep[]} */
  #steps = []
  /** 这一回合是否还在（开始了、还没交出 turn-end）。 */
  #inTurn = false
  #paused = false
  /** 等着 answer 的调用。 @type {Set<string>} */
  #pending = new Set()
  /** 交出去还没被读的。 @type {NativeEvent[]} */
  #buffer = []
  /** 在等下一个事件的 next()。 @type {Array<(result: IteratorResult<NativeEvent, undefined>) => void>} */
  #readers = []
  #closed = false
  #ended = false
  /** leak 时 close 了：buffer 读空就结束。 */
  #endWhenDrained = false
  /** 卡死时挂着的 interrupt、close。 @type {Array<() => void>} */
  #hung = []
  /** @type {{ hang: boolean, leak: boolean, rss: number }} */
  #mode

  /** open（或 oneShot）收到的。 @type {OpenSpec | OneShotSpec} */
  spec
  /** @type {Item[][]} */
  pushed = []
  /** @type {Array<{ callId: string, result: { text: string, isError: boolean } }>} */
  answered = []
  interrupts = 0
  closes = 0
  /** 读的一方跳出了 for await（迭代器 return）。 */
  returned = false
  /** 测试调过 kill()。 */
  killed = false

  /** @param {OpenSpec | OneShotSpec} spec @param {ScriptStep[][]} turns @param {{ hang: boolean, leak: boolean, rss: number }} mode */
  constructor(spec, turns, mode) {
    this.spec = spec
    this.#turns = turns.map((turn) => [...turn])
    this.#mode = mode
    this.#startTurn()
  }

  /** 交出一个事件（已结束的就丢掉）。 @param {NativeEvent} event */
  #emit(event) {
    if (this.#ended) return
    const reader = this.#readers.shift()
    if (reader !== undefined) reader({ value: event, done: false })
    else this.#buffer.push(event)
  }

  /** 事件结束：没读的丢掉（leak 时先交完），在等的 next() 都给 done。 */
  #end() {
    if (this.#ended) return
    this.#ended = true
    this.#buffer = []
    for (const reader of this.#readers.splice(0)) reader({ value: undefined, done: true })
  }

  #startTurn() {
    const turn = this.#turns[this.#nextTurn]
    if (turn === undefined) return
    this.#nextTurn += 1
    this.#steps = [...turn]
    this.#inTurn = true
    this.#paused = false
    this.#play()
  }

  /** 往下演，直到停顿、等调用或回合演完。 */
  #play() {
    while (this.#steps.length > 0 && !this.#paused && this.#pending.size === 0) {
      const step = /** @type {ScriptStep} */ (this.#steps.shift())
      if (isPause(step)) {
        this.#paused = true
        return
      }
      this.#emit(step)
      if (step.type === 'turn-end') this.#inTurn = false
      if (step.type === 'sampling-end') for (const callId of step.callIds) this.#pending.add(callId)
    }
  }

  /** 被丢弃之后照样交出这一回合剩下的事件（不停顿、不等调用）。 */
  #leakRest() {
    for (const step of this.#steps.splice(0)) if (!isPause(step)) this.#emit(step)
    this.#pending.clear()
    this.#paused = false
    this.#inTurn = false
  }

  /** 卡死：一直不落定，直到 kill()。 @returns {Promise<void>} */
  #hang() {
    return new Promise((resolve) => { this.#hung.push(resolve) })
  }

  #iterator = {
    /** @returns {Promise<IteratorResult<NativeEvent, undefined>>} */
    next: () => {
      const event = this.#buffer.shift()
      if (event !== undefined) {
        if (this.#buffer.length === 0 && this.#endWhenDrained) this.#end()
        return Promise.resolve({ value: event, done: false })
      }
      if (this.#ended) return Promise.resolve({ value: undefined, done: true })
      return new Promise((resolve) => { this.#readers.push(resolve) })
    },
    /** 跳出 for await：就是关掉（卡死时 close 落不了定，这里不等它）。 @returns {Promise<IteratorResult<NativeEvent, undefined>>} */
    return: async () => {
      this.returned = true
      const closing = this.close()
      if (!this.#mode.hang) await closing
      return { value: undefined, done: true }
    },
  }

  /** @type {AsyncIterable<NativeEvent>} */
  events = { [Symbol.asyncIterator]: () => this.#iterator }

  /** @param {Item[]} items */
  push = async (items) => {
    if (this.#closed) throw new Error('原生会话已经关了')
    this.pushed.push(items)
    if (!this.#inTurn) this.#startTurn()
  }

  /** @param {string} callId @param {{ text: string, isError: boolean }} result */
  answer = async (callId, result) => {
    if (this.#closed) throw new Error('原生会话已经关了')
    if (!this.#pending.has(callId)) throw new Error('没有在等这个调用：' + callId)
    this.#pending.delete(callId)
    this.answered.push({ callId, result })
    this.#play()
  }

  interrupt = async () => {
    this.interrupts += 1
    if (this.#mode.hang) return this.#hang()
    if (this.#mode.leak) return this.#leakRest()
    if (!this.#inTurn) return
    this.#steps = []
    this.#pending.clear()
    this.#paused = false
    this.#inTurn = false
    this.#emit({ type: 'turn-end', reason: 'interrupted' })
  }

  close = async () => {
    this.closes += 1
    if (this.#mode.hang && !this.killed) return this.#hang()
    if (this.#closed) return
    this.#closed = true
    if (this.#mode.leak) {
      this.#leakRest()
      // 交完剩下的才结束：已读完的就地结束，没读完的等读的一方取完。
      if (this.#buffer.length === 0) this.#end()
      else this.#endWhenDrained = true
      return
    }
    this.#end()
  }

  rss = () => (this.#closed ? null : this.#mode.rss)

  // ── 只给测试用的控制 ──

  /** 卡死之后收尾超时、SIGKILL：挂着的 interrupt、close 都落定，事件结束，会话关掉。 */
  kill() {
    this.killed = true
    this.#closed = true
    this.#end()
    for (const resolve of this.#hung.splice(0)) resolve()
  }

  /** 还在等 answer 的调用。 */
  pendingCalls() {
    return [...this.#pending]
  }
}

/** @implements {RuntimeDriver} */
export class ScriptedDriver {
  /** @type {'claude' | 'agy'} */
  id
  /** @type {DriverTraits} */
  traits
  /** 打开过的会话，先后照 open。 @type {ScriptedSession[]} */
  sessions = []
  /** @type {ScriptedDriverOptions} */
  #options

  /** @param {ScriptedDriverOptions} options */
  constructor(options) {
    this.id = options.id ?? 'claude'
    this.traits = options.traits ?? (this.id === 'agy' ? AGY_TRAITS : CLAUDE_TRAITS)
    this.#options = options
  }

  /** ready 调过几次。 */
  readies = 0
  /** oneShot 起过的会话，先后照调用（也在 sessions 里）。 @type {ScriptedSession[]} */
  oneShots = []

  ready = async () => {
    this.readies += 1
    if (this.#options.readyError !== undefined) throw this.#options.readyError
  }

  /** @param {OneShotSpec} spec */
  oneShot = async (spec) => {
    const session = await this.#start(spec)
    this.oneShots.push(session)
    return session
  }

  /** @param {OpenSpec} spec */
  open = (spec) => this.#start(spec)

  /** @param {OpenSpec | OneShotSpec} spec */
  #start = async (spec) => {
    if (this.#options.readyError !== undefined) throw this.#options.readyError
    if (this.#options.openError !== undefined) throw this.#options.openError
    const session = new ScriptedSession(spec, this.#options.turns, {
      hang: this.#options.hang === true,
      leak: this.#options.leakAfterDiscard === true,
      rss: this.#options.rss ?? DEFAULT_RSS,
    })
    this.sessions.push(session)
    return session
  }
}
