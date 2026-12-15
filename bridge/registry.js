// @ts-check
// bridge/registry：本进程的桥会话表（claude-bridge 方案 4.1、B10；03 §3.1–3.3、§4.2、§4.5；MB §2.2、§2.7、§6.1）。纯逻辑：
// 不起进程、不读写文件，只管驱动交来的原生会话、它们的泵（bridge/pump.js）与流（bridge/stream.js），计时一律经注入的时钟。
//
// BridgeSession（键 = DSH 会话 id + 路由）：状态 none / streaming / suspended / idle（MB §2.2；dead 是「原生当场关掉」，落定后就是 none），
// 另记账号绑定、账本（调用方存 reconcile 交回的 plan.ledger）、挂起的调用、原生开始的时间、最近一次重建。
//   - 一个原生一个泵；新原生的泵与第一个流在 attach 的同一拍里建好、挂上（泵在构造时就开始读，没有流挂着时来的内容会关掉原生）。
//   - 流以 done 结束：交出的最后一块是 finish tool-calls 就是 suspended（挂起集合是这个流里的调用），否则 idle；别的结束一律关原生，none。
//   - 原生自己没了（泵读完了）：none。
// 上限（MB §6.1，按进程算，一次性进程也算）：活的原生 + 已占的名额（主请求起原生之前、一次性调用跑着时）。
//   - 受保护、不被挤：streaming；同一 sessionId 有一次性调用排着或跑着；挂在委派工具上——挂起集合里有 delegatingTools 里的名字，
//     或挂起集合里有一个调用（run_code）而 DSH 的 session/event 报了它下面一个委派类嵌套调用已开始（tool/ptc-dispatch-start）、
//     还没结束（同 subCallId 的 tool/ptc-dispatch）。E5 V3d：start 在工具体开始前 0.3–2 ms 到，所以只按它判，不按「原生的调用名」退路。
//   - 挤的次序：不受保护的 idle 里闲置最久的，再是不受保护的 suspended 里挂起最久的。
//   - 超软上限：主请求占到名额后挤到不超为止（没有可挤的就算了）；一次性调用不因超软上限挤。
//   - 到硬上限：先挤一个；摘要（purpose 'compaction'）没得挤就关它所服务的会话的原生（不关正在流式的）；
//     其它一次性调用排队至多 oneShotWaitMs（2 分钟），到点挤它所服务的会话，还没有名额以 SERVER 失败；
//     主请求排队至多 mainWaitMs（30 s），到点以 SERVER 失败，带 providerRetryAfterMs，写明「本机订阅桥进程已满」（不经选号，不记冷却）。
// 回收：idle 满 idleMs（10 分钟）、suspended 满 suspendMs（30 分钟）关原生。
// 切号回调（03 §4.2）：当前号变了，关掉绑在旧号（from）上、idle 或 suspended 的原生；to 为 null（取消置顶、停用、移除）同样关；streaming 的
//   让这次采样做完。
// DSH 事件：session/disposed 关这个会话（各路由）的原生并删掉表项（E5 V3c：子代理驻留结束、关机时来；顶层会话靠闲置回收）；
//   session/event 的 tool/ptc-dispatch-start、tool/ptc-dispatch 记委派类嵌套调用；request/header 换到别的路由时关这个会话 idle、suspended 的原生。
// 此刻表（03 §3.2，ServingRow）：原生的第一个内容块交出前 commit 成功时写行，原生关掉时删行；只含本进程。

import { Pump } from './pump.js'
import { BridgeStreamError, bridgeStream } from './stream.js'

/** @import { NativeSession } from '../types/runtime-driver.js' */
/** @import { CurrentChange, RuntimePool, ServingRow } from '../types/runtime-pool.js' */
/** @import { Logger, PumpOptions } from './pump.js' */
/** @import { BridgeStream, BridgeStreamOptions, FinishWhy } from './stream.js' */
/** @import { StreamChunk } from './chunks.js' */
/** @import { BridgeState } from './reconcile.js' */
/** @import { Ledger } from './ledger.js' */

/** 软上限、硬上限（每个 DSH 进程的 CLI 进程数，含一次性进程；03 §3.3）。 */
export const SOFT_CAP = 8
export const HARD_CAP = 16
/** idle 满 10 分钟、suspended 满 30 分钟回收（03 §3.3）。 */
export const IDLE_MS = 600_000
export const SUSPEND_MS = 1_800_000
/** 到硬上限时主请求最多等 30 s、一次性调用最多排队 2 分钟（MB §6.1）。 */
export const MAIN_WAIT_MS = 30_000
export const ONE_SHOT_WAIT_MS = 120_000
/** 主请求等不到名额时交给 DSH 的 providerRetryAfterMs。 */
export const FULL_RETRY_AFTER_MS = 30_000
/** 挂在这些工具上的会话不被挤（03 §3.3 的 delegatingTools 缺省）。 */
export const DELEGATING_TOOLS = Object.freeze(['subagent', 'subagent_fork', 'forge_agent_spawn', 'wait_agent'])

/**
 * @typedef {{ now: () => number, setTimeout: (fn: () => void, ms: number) => unknown, clearTimeout: (handle: unknown) => void }} Clock
 * @typedef {{
 *   softCap?: number, hardCap?: number, idleMs?: number, suspendMs?: number,
 *   mainWaitMs?: number, oneShotWaitMs?: number, fullRetryAfterMs?: number,
 *   delegatingTools?: readonly string[],
 *   stallMs?: number, cleanupStepMs?: number, mailboxBytes?: number,
 *   clock?: Clock, logger?: Logger,
 * }} RegistryOptions
 *   stallMs、cleanupStepMs、mailboxBytes 原样交给泵与流（不给就用它们的缺省）。
 * @typedef {{ provider: string, accountId: string, model: string }} Binding
 *   原生所在的账号与模型；provider 是号池那一家（切号回调按它筛）。
 * @typedef {{ kind: 'main' | 'one-shot', sessionId?: string, purpose?: string, signal?: AbortSignal }} SlotRequest
 * @typedef {{
 *   native?: NativeSession,
 *   slot?: Slot,
 *   binding?: Binding,
 *   rebuild?: { reason: string },
 *   pump?: Pick<PumpOptions, 'forceKill' | 'onQuota'>,
 *   stream?: Omit<BridgeStreamOptions, 'stallMs' | 'cleanupStepMs' | 'logger'>,
 * }} AttachOptions
 *   新原生（rebuild）给 native、主请求的 slot、binding，可给 rebuild 的原因；接着用活原生（continue、new-turn）都不给。
 * @typedef {{ id: string, name: string }} PendingCall
 * @typedef {{ rootCallId: string, parentCallId: string, name: string }} NestedCall
 * @typedef {{
 *   request: SlotRequest,
 *   resolve: (slot: Slot) => void,
 *   reject: (error: unknown) => void,
 *   timer: unknown,
 *   onAbort: (() => void) | null,
 * }} Waiter
 */

/** @param {string} sessionId @param {string} route */
const keyOf = (sessionId, route) => sessionId + '\u0000' + route

/** 缺省时钟：真的计时器，不拖住进程退出。 @type {Clock} */
const REAL_CLOCK = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms)
    handle.unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(/** @type {ReturnType<typeof setTimeout>} */ (handle)),
}

/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error))

/** 一个名额：主请求的由 attach 接过去（变成活原生），一次性调用的跑完 release。 */
export class Slot {
  /** @type {(slot: Slot) => void} */
  #onRelease
  /** @type {'main' | 'one-shot'} */
  kind
  /** @type {string | undefined} */
  sessionId

  /** @param {'main' | 'one-shot'} kind @param {string | undefined} sessionId @param {(slot: Slot) => void} onRelease */
  constructor(kind, sessionId, onRelease) {
    this.kind = kind
    this.sessionId = sessionId
    this.#onRelease = onRelease
  }

  /** 放掉（一次性调用跑完、主请求起原生失败）；已经放过、已经被 attach 接走的是空操作。 */
  release() {
    this.#onRelease(this)
  }
}

export class BridgeSession {
  /** @type {string} */
  sessionId
  /** @type {string} */
  route
  /** 调用方（BridgeAdapter）存 reconcile 交回的 plan.ledger；原生关掉时清成 null。 @type {Ledger | null} */
  ledger = null
  /** @type {'none' | 'streaming' | 'suspended' | 'idle'} */
  status = 'none'
  /** 挂起的调用（suspended 时）。 @type {PendingCall[]} */
  pending = []
  /** @type {Binding | null} */
  binding = null
  /** 这个原生开始的时间（此刻表的 since）。 @type {number | null} */
  since = null
  /** 进入眼下这个状态的时间（挤的次序）。 */
  changedAt = 0
  /** @type {{ reason: string, at: number } | null} */
  lastRebuild = null

  /** @type {NativeSession | null} */
  native = null
  /** @type {Pump | null} */
  pump = null
  /** @type {BridgeStream | null} */
  stream = null
  /** 此刻表里有它（commit 过）。 */
  serving = false
  /** 回收计时。 @type {unknown} */
  timer = null

  /** @param {string} sessionId @param {string} route */
  constructor(sessionId, route) {
    this.sessionId = sessionId
    this.route = route
  }

  /** 交给 reconcile 的状态。 @returns {BridgeState} */
  get state() {
    if (this.status === 'suspended') return { kind: 'suspended', pending: this.pending.map((call) => call.id) }
    return { kind: this.status }
  }
}

export class BridgeRegistry {
  #softCap
  #hardCap
  #idleMs
  #suspendMs
  #mainWaitMs
  #oneShotWaitMs
  #fullRetryAfterMs
  /** @type {ReadonlySet<string>} */
  #delegating
  /** @type {RegistryOptions} */
  #options
  /** @type {Clock} */
  #clock
  /** @type {Map<string, BridgeSession>} */
  #sessions = new Map()
  /** 占着、还没变成活原生的名额。 @type {Set<Slot>} */
  #reserved = new Set()
  /** sessionId → 排着或跑着的一次性调用数。 @type {Map<string, number>} */
  #oneShots = new Map()
  /** sessionId → subCallId → 在途的委派类嵌套调用。 @type {Map<string, Map<string, NestedCall>>} */
  #nested = new Map()
  /** 排队等名额的，先来先得。 @type {Waiter[]} */
  #waiters = []
  #waking = false
  #wakeAgain = false
  #closed = false

  /** @param {RegistryOptions} [options] */
  constructor(options = {}) {
    this.#options = options
    this.#softCap = options.softCap ?? SOFT_CAP
    this.#hardCap = options.hardCap ?? HARD_CAP
    this.#idleMs = options.idleMs ?? IDLE_MS
    this.#suspendMs = options.suspendMs ?? SUSPEND_MS
    this.#mainWaitMs = options.mainWaitMs ?? MAIN_WAIT_MS
    this.#oneShotWaitMs = options.oneShotWaitMs ?? ONE_SHOT_WAIT_MS
    this.#fullRetryAfterMs = options.fullRetryAfterMs ?? FULL_RETRY_AFTER_MS
    this.#delegating = new Set(options.delegatingTools ?? DELEGATING_TOOLS)
    this.#clock = options.clock ?? REAL_CLOCK
  }

  // ── 会话表 ──

  /** 已有的表项（没有是 undefined）。 @param {string} sessionId @param {string} route */
  get(sessionId, route) {
    return this.#sessions.get(keyOf(sessionId, route))
  }

  /**
   * 一个主请求开始：取（没有就建）这个键的表项；同一键上还挂着流，说明前一个流被丢下了：以 preempted 结束它（关原生）再交出。
   * @param {string} sessionId @param {string} route @returns {Promise<BridgeSession>}
   */
  async begin(sessionId, route) {
    const key = keyOf(sessionId, route)
    let session = this.#sessions.get(key)
    if (session === undefined) {
      session = new BridgeSession(sessionId, route)
      this.#sessions.set(key, session)
    }
    if (session.stream !== null) await session.stream.preempt()
    return session
  }

  /** 关掉这个会话的原生（重建前、或别的理由），状态 none；没有原生是空操作。 @param {BridgeSession} session @param {string} why */
  close(session, why) {
    return this.#close(session, why)
  }

  /** 活的原生数（含已关、收尾还没走完的不算）。 */
  get liveNatives() {
    let n = 0
    for (const session of this.#sessions.values()) if (session.pump !== null) n += 1
    return n
  }

  /** 此刻占着的 CLI 进程数：活原生加占着的名额。 */
  get processes() {
    return this.liveNatives + this.#reserved.size
  }

  // ── 名额 ──

  /**
   * 要一个名额（起原生之前）。主请求拿到后挤到不超软上限；到硬上限时照文件开头的次序挤、排队或失败。一次性调用带 sessionId 时，
   * 从排队起那个会话就受保护，直到 release。signal 中止以 ABORTED 拒绝；closeAll 之后以 TRANSPORT 拒绝。
   * @param {SlotRequest} request @returns {Promise<Slot>}
   */
  reserve(request) {
    if (this.#closed) return Promise.reject(new BridgeStreamError('订阅桥已关闭', 'TRANSPORT'))
    if (request.signal?.aborted) return Promise.reject(new BridgeStreamError('请求已取消', 'ABORTED', { cause: request.signal.reason }))
    if (request.kind === 'one-shot') this.#protectOneShot(request.sessionId, 1)
    if (this.#tryMakeRoom(request)) {
      const slot = this.#grant(request)
      this.#wake()
      return Promise.resolve(slot)
    }
    return new Promise((resolve, reject) => {
      /** @type {Waiter} */
      const waiter = { request, resolve, reject, timer: null, onAbort: null }
      const wait = request.kind === 'main' ? this.#mainWaitMs : this.#oneShotWaitMs
      waiter.timer = this.#clock.setTimeout(() => this.#waitedOut(waiter), wait)
      const signal = request.signal
      if (signal !== undefined) {
        waiter.onAbort = () => this.#drop(waiter, new BridgeStreamError('请求已取消', 'ABORTED', { cause: signal.reason }))
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.#waiters.push(waiter)
    })
  }

  /** @param {string | undefined} sessionId @param {number} delta */
  #protectOneShot(sessionId, delta) {
    if (sessionId === undefined) return
    const n = (this.#oneShots.get(sessionId) ?? 0) + delta
    if (n > 0) this.#oneShots.set(sessionId, n)
    else this.#oneShots.delete(sessionId)
  }

  /**
   * 腾得出名额就腾（挤不受保护的；摘要再关它服务的会话），腾出来回 true。这里关原生不叫醒排队的（腾出的名额归这个请求），
   * 由调用方之后叫醒。
   * @param {SlotRequest} request
   */
  #tryMakeRoom(request) {
    // 每一轮关掉一个原生，原生有限，所以有界。
    while (this.processes >= this.#hardCap) {
      const victim = this.#victim()
      if (victim === null) break
      void this.#close(victim, 'evicted', false)
    }
    if (this.processes < this.#hardCap) return true
    if (request.kind === 'one-shot' && request.purpose === 'compaction' && request.sessionId !== undefined) {
      this.#closeServed(request.sessionId, 'compaction')
    }
    return this.processes < this.#hardCap
  }

  /** 关掉一次性调用所服务的会话的原生（正在流式的不关）。 @param {string} sessionId @param {string} why */
  #closeServed(sessionId, why) {
    for (const session of [...this.#sessions.values()]) {
      if (session.sessionId === sessionId && session.pump !== null && session.status !== 'streaming') void this.#close(session, why, false)
    }
  }

  /** @param {SlotRequest} request */
  #grant(request) {
    const slot = new Slot(request.kind, request.sessionId, (released) => this.#release(released))
    this.#reserved.add(slot)
    if (request.kind === 'main') this.#trimSoft()
    return slot
  }

  /** 超软上限：挤到不超（没有可挤的就算了）。每一轮关掉一个原生，所以有界。 */
  #trimSoft() {
    while (this.processes > this.#softCap) {
      const victim = this.#victim()
      if (victim === null) return
      void this.#close(victim, 'evicted', false)
    }
  }

  /** @param {Slot} slot */
  #release(slot) {
    if (!this.#reserved.delete(slot)) return
    if (slot.kind === 'one-shot') this.#protectOneShot(slot.sessionId, -1)
    this.#wake()
  }

  /** 排到点了。 @param {Waiter} waiter */
  #waitedOut(waiter) {
    if (!this.#waiters.includes(waiter)) return
    const { request } = waiter
    if (request.kind === 'one-shot' && request.sessionId !== undefined) {
      // 2 分钟还没名额：挤掉它所服务的那个会话（代价一次重建），不让两边互相等。
      this.#closeServed(request.sessionId, 'one-shot-waited')
      if (this.#tryMakeRoom(request)) {
        this.#take(waiter)
        waiter.resolve(this.#grant(request))
        this.#wake()
        return
      }
    }
    const wait = request.kind === 'main' ? this.#mainWaitMs : this.#oneShotWaitMs
    this.#options.logger?.warn('forge-claude 本机订阅桥进程已满：等了 ' + wait + ' ms 没有名额（硬上限 ' + this.#hardCap + '）')
    this.#drop(waiter, new BridgeStreamError('本机订阅桥进程已满（硬上限 ' + this.#hardCap + ' 个），' + wait + ' ms 内没有空出名额', 'SERVER',
      { providerRetryAfterMs: this.#fullRetryAfterMs }))
  }

  /** 从队里拿掉（计时、signal 监听一并摘）。 @param {Waiter} waiter */
  #take(waiter) {
    const at = this.#waiters.indexOf(waiter)
    if (at >= 0) this.#waiters.splice(at, 1)
    this.#clock.clearTimeout(waiter.timer)
    if (waiter.onAbort !== null) waiter.request.signal?.removeEventListener('abort', waiter.onAbort)
  }

  /** 以失败拿掉一个排队的。 @param {Waiter} waiter @param {unknown} error */
  #drop(waiter, error) {
    if (!this.#waiters.includes(waiter)) return
    this.#take(waiter)
    if (waiter.request.kind === 'one-shot') this.#protectOneShot(waiter.request.sessionId, -1)
    waiter.reject(error)
    this.#wake()
  }

  /** 名额或保护变了：排队的照先后再试一遍。 */
  #wake() {
    if (this.#waking) {
      this.#wakeAgain = true
      return
    }
    this.#waking = true
    try {
      // 再来一轮只因上一轮关了原生；原生有限，轮数以会话数为界。
      for (let round = 0; round <= this.#sessions.size; round += 1) {
        this.#wakeAgain = false
        for (const waiter of [...this.#waiters]) {
          if (!this.#waiters.includes(waiter)) continue
          if (!this.#tryMakeRoom(waiter.request)) continue
          this.#take(waiter)
          waiter.resolve(this.#grant(waiter.request))
        }
        if (!this.#wakeAgain || this.#waiters.length === 0) break
      }
    } finally {
      this.#waking = false
    }
  }

  // ── 保护与挤 ──

  /** @param {BridgeSession} session */
  #isProtected(session) {
    if (session.status === 'streaming') return true
    if ((this.#oneShots.get(session.sessionId) ?? 0) > 0) return true
    return session.status === 'suspended' && this.#isDelegating(session)
  }

  /** 挂在委派工具上：挂起的调用名在 delegatingTools 里，或挂起的调用下面有在途的委派类嵌套调用。 @param {BridgeSession} session */
  #isDelegating(session) {
    if (session.pending.some((call) => this.#delegating.has(call.name))) return true
    const nested = this.#nested.get(session.sessionId)
    if (nested === undefined) return false
    const ids = new Set(session.pending.map((call) => call.id))
    for (const call of nested.values()) if (ids.has(call.rootCallId) || ids.has(call.parentCallId)) return true
    return false
  }

  /** 挤谁：有活原生、不受保护的里，idle 先于 suspended，同一种里进入这个状态最早的；没有是 null。 @returns {BridgeSession | null} */
  #victim() {
    /** @param {BridgeSession} session */
    const rank = (session) => (session.status === 'idle' ? 0 : 1)
    /** @type {BridgeSession | null} */
    let victim = null
    for (const session of this.#sessions.values()) {
      if (session.pump === null || this.#isProtected(session)) continue
      if (victim === null || rank(session) < rank(victim) || (rank(session) === rank(victim) && session.changedAt < victim.changedAt)) victim = session
    }
    return victim
  }

  // ── 原生与流 ──

  /**
   * 挂一个流：新原生（rebuild）给 native 与主请求的 slot，泵与流在这一拍里建好、挂上；接着用活原生的什么都不给。调用方之后才 push、answer。
   * 交出的流结束时（bridge/stream.js 的 finish）这里跟着改状态；第一个内容块之前的 commit 成功后写此刻表。
   * @param {BridgeSession} session @param {AttachOptions} [options] @returns {BridgeStream}
   */
  attach(session, options = {}) {
    const { native, slot } = options
    // 下面每一种拒绝都不收新原生：当场关掉它（它可能已经拿到第一条在跑）、放掉名额，不留没人读的子进程和占着的名额。
    /** @param {Error} error */
    const refuse = (error) => {
      if (native !== undefined) this.#discard(native, options)
      slot?.release()
      return error
    }
    // 会话表已关（插件收尾）之后才起好的新原生：同样经泵关掉、放掉它在 closeAll 之前占到的名额（H2 看到：不放，旧会话表的进程数一直多算）。
    if (this.#closed) throw refuse(new BridgeStreamError('订阅桥已关闭', 'TRANSPORT'))
    // 起原生的等待里 DSH 发了 session/disposed：表项已删，挂上去就成了会话表、上限与 closeAll 都看不到的原生。
    if (this.#sessions.get(keyOf(session.sessionId, session.route)) !== session) throw refuse(new BridgeStreamError('这个会话已在 DSH 里释放', 'STREAM_CLOSED'))
    if (session.stream !== null) throw refuse(new Error('这个会话已经有流挂着（先 begin）'))
    if (native !== undefined) {
      if (slot === undefined || slot.kind !== 'main' || !this.#reserved.has(slot)) throw refuse(new Error('新原生要带一个主请求占到的名额'))
      if (options.binding === undefined) throw refuse(new Error('新原生要带账号绑定'))
      // 起原生的等待里请求已取消：不顶掉这个会话此刻的原生（可能是后来那次重发答完留下的 idle、suspended），新原生当场关掉。
      if (options.stream?.signal?.aborted) throw refuse(new BridgeStreamError('请求已取消', 'ABORTED', { cause: options.stream.signal.reason }))
      if (session.pump !== null) void this.#close(session, 'replaced')
      this.#reserved.delete(slot)
      this.#adopt(session, native, options.binding, options)
    } else if (session.pump === null) {
      throw new Error('这个会话没有活的原生')
    }
    const pump = /** @type {Pump} */ (session.pump)
    const streamOptions = options.stream ?? {}
    // 接着用活原生而已取消：bridgeStream 不挂信箱、不碰原生（新原生已在上面拒掉）。
    if (streamOptions.signal?.aborted) return bridgeStream(pump, { signal: streamOptions.signal })
    return this.#stream(session, pump, streamOptions)
  }

  /** @param {BridgeSession} session @param {NativeSession} native @param {Binding} binding @param {AttachOptions} options */
  #adopt(session, native, binding, options) {
    const now = this.#clock.now()
    const pump = new Pump(native, {
      ...options.pump,
      ...this.#options.mailboxBytes === undefined ? {} : { mailboxBytes: this.#options.mailboxBytes },
      ...this.#options.cleanupStepMs === undefined ? {} : { cleanupStepMs: this.#options.cleanupStepMs },
      ...this.#options.logger === undefined ? {} : { logger: this.#options.logger },
    })
    session.native = native
    session.pump = pump
    session.binding = { ...binding }
    session.since = now
    session.serving = false
    if (options.rebuild !== undefined) session.lastRebuild = { reason: options.rebuild.reason, at: now }
    // 原生自己没了（事件结束、没人接的产出）：泵读完时落定。
    void pump.finished.then(() => {
      if (session.pump !== pump) return
      this.#forget(session)
      this.#wake()
    })
  }

  /** 不收的新原生：经一个不挂流的泵关掉（中断、关，各步限时，卡死强杀），和表里的原生一样收尾。 @param {NativeSession} native @param {AttachOptions} options */
  #discard(native, options) {
    const pump = new Pump(native, {
      ...options.pump,
      ...this.#options.cleanupStepMs === undefined ? {} : { cleanupStepMs: this.#options.cleanupStepMs },
      ...this.#options.logger === undefined ? {} : { logger: this.#options.logger },
    })
    void pump.kill('refused')
  }

  /** @param {BridgeSession} session @param {Pump} pump @param {NonNullable<AttachOptions['stream']>} streamOptions @returns {BridgeStream} */
  #stream(session, pump, streamOptions) {
    /** 这个流里的调用与最后一块 finish。 @type {PendingCall[]} */
    const calls = []
    /** @type {string | null} */
    let finishKind = null
    const inner = bridgeStream(pump, {
      ...streamOptions,
      ...this.#options.stallMs === undefined ? {} : { stallMs: this.#options.stallMs },
      ...this.#options.cleanupStepMs === undefined ? {} : { cleanupStepMs: this.#options.cleanupStepMs },
      ...this.#options.logger === undefined ? {} : { logger: this.#options.logger },
      commit: async () => {
        await streamOptions.commit?.()
        // 此刻表在首块写：账号到这里才算定。
        if (session.pump === pump) session.serving = true
      },
      onFinish: (why) => {
        this.#finished(session, pump, why, finishKind === 'tool-calls' ? calls : null)
        streamOptions.onFinish?.(why)
      },
    })
    /** @param {StreamChunk} chunk */
    const observe = (chunk) => {
      if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') calls.push({ id: chunk.block.id, name: chunk.block.name })
      else if (chunk.type === 'finish') finishKind = chunk.reason.kind
    }
    /** @type {BridgeStream} */
    const it = {
      async next() {
        const result = await inner.next()
        if (result.done !== true) observe(result.value)
        return result
      },
      return: () => inner.return(),
      throw: (error) => inner.throw(error),
      preempt: () => inner.preempt(),
      [Symbol.asyncIterator]() { return it },
    }
    this.#clearTimer(session)
    session.status = 'streaming'
    session.pending = []
    session.changedAt = this.#clock.now()
    session.stream = it
    return it
  }

  /**
   * 流结束了（finish 开头调）：done 而原生还活着就是 suspended 或 idle，别的原生正被流关掉，none。
   * @param {BridgeSession} session @param {Pump} pump @param {FinishWhy} why @param {PendingCall[] | null} calls
   */
  #finished(session, pump, why, calls) {
    if (session.pump !== pump) return
    session.stream = null
    if (why === 'done' && pump.dead === null) {
      session.status = calls !== null && calls.length > 0 ? 'suspended' : 'idle'
      session.pending = calls ?? []
      session.changedAt = this.#clock.now()
      const ms = session.status === 'idle' ? this.#idleMs : this.#suspendMs
      const reason = session.status === 'idle' ? 'idle-reclaim' : 'suspend-reclaim'
      session.timer = this.#clock.setTimeout(() => {
        session.timer = null
        void this.#close(session, reason)
      }, ms)
    } else {
      this.#forget(session)
    }
    this.#wake()
  }

  /** @param {BridgeSession} session */
  #clearTimer(session) {
    if (session.timer === null) return
    this.#clock.clearTimeout(session.timer)
    session.timer = null
  }

  /** 原生不再算数：状态 none、删此刻表的行、放出名额（关原生由调用方）。 @param {BridgeSession} session */
  #forget(session) {
    this.#clearTimer(session)
    session.native = null
    session.pump = null
    session.stream = null
    session.binding = null
    session.since = null
    session.serving = false
    session.status = 'none'
    session.pending = []
    session.ledger = null
    session.changedAt = this.#clock.now()
  }

  /**
   * 关原生（中断、关掉，泵各步限时、卡死强杀）。挂着的流随之以 STREAM_CLOSED 结束。名额当场放出（不等子进程退完）。
   * @param {BridgeSession} session @param {string} why @param {boolean} [wake] 关完叫醒排队的
   */
  #close(session, why, wake = true) {
    const pump = session.pump
    if (pump === null) return Promise.resolve()
    this.#forget(session)
    const killing = pump.kill(why)
    if (wake) this.#wake()
    else this.#wakeAgain = true
    return killing
  }

  // ── 切号与 DSH 事件 ──

  /**
   * 当前号变了（RuntimePool.onCurrentChanged）：关掉这一家绑在旧号上、idle 或 suspended 的原生；to 为 null 同样关。streaming 的不动。
   * @param {CurrentChange} change
   */
  currentChanged(change) {
    if (change.from === null || change.from === change.to) return
    for (const session of [...this.#sessions.values()]) {
      const binding = session.binding
      if (binding === null || binding.provider !== change.provider || binding.accountId !== change.from) continue
      if (session.status === 'idle' || session.status === 'suspended') void this.#close(session, 'account-switched')
    }
  }

  /** 订阅号池的切号回调；返回取消订阅的函数。 @param {Pick<RuntimePool, 'onCurrentChanged'>} pool */
  watch(pool) {
    return pool.onCurrentChanged((change) => this.currentChanged(change))
  }

  /** DSH 的 session/disposed：关这个会话各路由的原生（在流式的也关），删掉表项。 @param {string} sessionId */
  sessionDisposed(sessionId) {
    for (const [key, session] of [...this.#sessions]) {
      if (session.sessionId !== sessionId) continue
      void this.#close(session, 'disposed')
      this.#sessions.delete(key)
    }
    this.#nested.delete(sessionId)
    this.#wake()
  }

  /**
   * DSH 的 session/event（只看三种）：tool/ptc-dispatch-start、tool/ptc-dispatch 记委派类嵌套调用的开始与结束；
   * request/header 的路由（header.config.provider）不是某个表项的路由时，关那个表项 idle、suspended 的原生。
   * @param {string} sessionId @param {{ type: string, data?: unknown }} event
   */
  sessionEvent(sessionId, event) {
    const data = /** @type {Record<string, any> | undefined} */ (event.data !== null && typeof event.data === 'object' ? event.data : undefined)
    if (data === undefined) return
    if (event.type === 'tool/ptc-dispatch-start') {
      if (typeof data.subCallId !== 'string' || typeof data.name !== 'string' || !this.#delegating.has(data.name)) return
      let nested = this.#nested.get(sessionId)
      if (nested === undefined) {
        nested = new Map()
        this.#nested.set(sessionId, nested)
      }
      nested.set(data.subCallId, { rootCallId: String(data.rootCallId), parentCallId: String(data.parentCallId), name: data.name })
      return
    }
    if (event.type === 'tool/ptc-dispatch') {
      const nested = this.#nested.get(sessionId)
      if (nested === undefined || !nested.delete(String(data.subCallId))) return
      if (nested.size === 0) this.#nested.delete(sessionId)
      this.#wake()
      return
    }
    if (event.type === 'request/header') {
      const route = data.header?.config?.provider
      if (typeof route !== 'string') return
      for (const session of [...this.#sessions.values()]) {
        if (session.sessionId !== sessionId || session.route === route) continue
        if (session.status === 'idle' || session.status === 'suspended') void this.#close(session, 'route-changed')
      }
    }
  }

  // ── 此刻表与收尾 ──

  /** 此刻表（ServingRow，只含本进程）：commit 过、原生还活着的会话。 @returns {ServingRow[]} */
  rows() {
    /** @type {ServingRow[]} */
    const rows = []
    for (const session of this.#sessions.values()) {
      // serving 只在 commit 之后、原生还活着时为真（#forget 清掉），所以 binding、since 都在，状态不是 none。
      if (!session.serving) continue
      const binding = /** @type {Binding} */ (session.binding)
      const since = /** @type {number} */ (session.since)
      rows.push({
        sessionId: session.sessionId, route: session.route, provider: binding.provider, pool: null, model: binding.model,
        accountId: binding.accountId, kind: 'bridge', state: /** @type {ServingRow['state']} */ (session.status), since,
        ...session.lastRebuild === null ? {} : { lastRebuild: { ...session.lastRebuild } },
      })
    }
    return rows
  }

  /**
   * 宿主退出、插件收尾：对每个原生同步发 close()（DSH 很快就退，不等也先发出去），再照常经泵关掉；排队的以 TRANSPORT 拒绝，
   * 之后再要名额、再挂原生都以 TRANSPORT 拒绝。返回全部关完的承诺（从不拒绝）。
   * @param {string} [why]
   */
  closeAll(why = 'shutdown') {
    this.#closed = true
    for (const waiter of [...this.#waiters]) this.#drop(waiter, new BridgeStreamError('订阅桥已关闭', 'TRANSPORT'))
    /** @type {Promise<void>[]} */
    const closing = []
    for (const session of [...this.#sessions.values()]) {
      const native = session.native
      if (native !== null) {
        try {
          void native.close().catch((error) => this.#options.logger?.warn('forge-claude 收尾关原生出错：' + messageOf(error)))
        } catch (error) {
          this.#options.logger?.warn('forge-claude 收尾关原生出错：' + messageOf(error))
        }
      }
      closing.push(this.#close(session, why))
    }
    this.#sessions.clear()
    this.#nested.clear()
    return Promise.all(closing).then(() => {})
  }
}
