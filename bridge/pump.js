// @ts-check
// bridge/pump：每个原生会话一个事件泵与有界信箱（MB §6.2「泵与信箱」；claude-bridge 方案 4.1）。
//
// 泵：会话开着就一直读 native.events（Claude 的驱动在里面 for await SDK 的迭代器），读的循环从不跳出——跳出 for await 就是迭代器的
// return()，SDK 当场关掉 CLI（EX E0-7，types/runtime-driver.d.ts 的 NativeSession.events）。所以循环体（#route）不抛、不 break、不 return；
// 要关原生只经 kill()：interrupt、close，事件随之自己结束，循环才走完。
// 有流挂着时事件进它的信箱（quota 除外，quota 交给 onQuota，即号池）；没有流挂着时只收 heartbeat、quota，别的都是没人接的产出：
// 中断、关掉、dead。信箱有上限（缺省 8 MB，按事件的 JSON 字节数算），超了以 TRANSPORT 结束这个流并关掉原生。
// kill 的每一步（interrupt、close）各有时限（cleanupStepMs，缺省 CLEANUP_STEP_MS 5 s）；close 到点没落定就是子进程卡死：写日志、
// 调 forceKill（驱动给的强杀，SIGKILL）。时限只为卡死的子进程设；0.6 s 是绝不能更低的下限（台子上 close 到进程消失最长约 578 ms），
// 不是够用的值。

/** @import { NativeSession, NativeEvent } from '../types/runtime-driver.js' */

/** 信箱上限（字节，MB §6.2）。 */
export const MAILBOX_BYTES = 8 * 1024 * 1024
/** 收尾每一步的时限（MB §6.2 的 CLEANUP_STEP_MS）。 */
export const CLEANUP_STEP_MS = 5000

/**
 * @typedef {{ code: string, message: string }} MailboxEnd
 * @typedef {{ event: NativeEvent } | { end: MailboxEnd }} Taken
 * @typedef {{ warn: (text: string) => void }} Logger
 * @typedef {{
 *   mailboxBytes?: number,
 *   cleanupStepMs?: number,
 *   forceKill?: () => void,
 *   onQuota?: (info: unknown) => void,
 *   logger?: Logger,
 * }} PumpOptions
 *   forceKill：收尾超时之后强杀原生子进程（驱动给）；onQuota：原生的额度事件原样交出（号池的 reportRateLimit）。
 */

/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error))

/**
 * 限时等一步：落定是 'ok'，抛出是 'error'，到点没落定是 'timeout'（计时器总会清掉，那一步自己接着挂着）。
 * @param {() => unknown} step @param {number} ms @returns {Promise<{ outcome: 'ok' | 'timeout' } | { outcome: 'error', error: unknown }>}
 */
export async function bounded(step, ms) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ outcome: 'timeout' }), ms) })
  try {
    const done = Promise.resolve().then(step).then(() => ({ outcome: 'ok' }), (error) => ({ outcome: 'error', error }))
    return /** @type {{ outcome: 'ok' | 'timeout' } | { outcome: 'error', error: unknown }} */ (await Promise.race([done, late]))
  } finally {
    clearTimeout(timer)
  }
}

/** 估一个事件占多少字节。 @param {NativeEvent} event */
function sizeOf(event) {
  try {
    return Buffer.byteLength(JSON.stringify(event) ?? '')
  } catch {
    return 0
  }
}

/** 一个流的信箱：泵往里放，流取。只有一个读者。 */
export class Mailbox {
  /** @type {Array<{ event: NativeEvent, bytes: number }>} */
  #items = []
  #bytes = 0
  #limit
  /** @type {MailboxEnd | null} */
  #end = null
  /** @type {((taken: Taken) => void) | null} */
  #waiter = null

  /** @param {number} limit */
  constructor(limit) {
    this.#limit = limit
  }

  /** 此刻攒着的字节数。 */
  get bytes() {
    return this.#bytes
  }

  /** 放一个事件；超了上限回 false（这个事件不收）。 @param {NativeEvent} event */
  put(event) {
    if (this.#end !== null) return true
    if (this.#waiter !== null) {
      const waiter = this.#waiter
      this.#waiter = null
      waiter({ event })
      return true
    }
    const bytes = sizeOf(event)
    if (this.#bytes + bytes > this.#limit) return false
    this.#items.push({ event, bytes })
    this.#bytes += bytes
    return true
  }

  /** 结束：drop 为真时没取的丢掉、读者马上拿到结束；否则先取完再结束。 @param {MailboxEnd} end @param {boolean} [drop] */
  end(end, drop = false) {
    if (this.#end !== null) return
    this.#end = end
    if (drop) {
      this.#items = []
      this.#bytes = 0
    }
    if (this.#waiter !== null && this.#items.length === 0) {
      const waiter = this.#waiter
      this.#waiter = null
      waiter({ end })
    }
  }

  /** 取出还没取的（泵在流走后重新看一遍它们）。 @returns {NativeEvent[]} */
  drain() {
    const events = this.#items.map((item) => item.event)
    this.#items = []
    this.#bytes = 0
    return events
  }

  /** @returns {Promise<Taken>} */
  take() {
    const item = this.#items.shift()
    if (item !== undefined) {
      this.#bytes -= item.bytes
      return Promise.resolve({ event: item.event })
    }
    if (this.#end !== null) return Promise.resolve({ end: this.#end })
    if (this.#waiter !== null) return Promise.reject(new Error('信箱只有一个读者'))
    return new Promise((resolve) => { this.#waiter = resolve })
  }
}

export class Pump {
  /** @type {NativeSession} */
  #native
  #mailboxBytes
  #cleanupStepMs
  /** @type {PumpOptions} */
  #options
  /** @type {Mailbox | null} */
  #mailbox = null
  /** @type {string | null} */
  #dead = null
  /** @type {Promise<void> | null} */
  #killing = null

  /** 读的循环走完了（原生的事件结束）。从不拒绝。 @type {Promise<void>} */
  finished

  /** @param {NativeSession} native @param {PumpOptions} [options] */
  constructor(native, options = {}) {
    this.#native = native
    this.#options = options
    this.#mailboxBytes = options.mailboxBytes ?? MAILBOX_BYTES
    this.#cleanupStepMs = options.cleanupStepMs ?? CLEANUP_STEP_MS
    this.finished = this.#run()
  }

  /** dead 的原因；还活着是 null。 */
  get dead() {
    return this.#dead
  }

  async #run() {
    try {
      // 从不跳出（E0-7）：#route 不抛，循环体里没有 break、return。
      for await (const event of this.#native.events) this.#route(event)
      this.#lost('原生的事件结束了')
    } catch (error) {
      this.#lost('读原生事件时出错：' + messageOf(error))
    }
  }

  /** 一个原生事件该去哪。不抛。 @param {NativeEvent} event */
  #route(event) {
    try {
      if (this.#dead !== null) return // 关的时候原生照样交出来的（被丢弃后继续发送）一律不收
      if (event.type === 'quota') {
        this.#options.onQuota?.(event.info)
        return
      }
      const mailbox = this.#mailbox
      if (mailbox !== null) {
        if (!mailbox.put(event)) {
          void this.#kill('mailbox-overflow', { code: 'TRANSPORT', message: '桥的信箱超过上限 ' + this.#mailboxBytes + ' 字节，流已结束' })
        }
        return
      }
      if (event.type === 'heartbeat') return
      void this.kill('unclaimed:' + event.type)
    } catch (error) {
      this.#options.logger?.warn('forge-claude 泵处理原生事件出错：' + messageOf(error))
      void this.kill('pump-error')
    }
  }

  /** 事件自己结束了（不是 kill 关的）：dead，挂着的流以 STREAM_CLOSED 结束，照样关一遍原生。 @param {string} message */
  #lost(message) {
    if (this.#dead !== null) return
    const mailbox = this.#mailbox
    this.#mailbox = null
    mailbox?.end({ code: 'STREAM_CLOSED', message })
    void this.kill('ended')
  }

  /** 挂一个流的信箱。已经有流挂着是用错（先抢占）；原生已没了，交一个已结束的信箱。 */
  attach() {
    if (this.#mailbox !== null) throw new Error('这个原生会话已经有流挂着')
    const mailbox = new Mailbox(this.#mailboxBytes)
    if (this.#dead !== null) mailbox.end({ code: 'STREAM_CLOSED', message: '原生会话已经没了（' + this.#dead + '）' })
    else this.#mailbox = mailbox
    return mailbox
  }

  /** 流走了（只有 done 走这里而不 kill）：信箱里没取的照「没有流挂着」重新看一遍。 @param {Mailbox} mailbox */
  detach(mailbox) {
    if (this.#mailbox !== mailbox) return
    this.#mailbox = null
    const left = mailbox.drain()
    mailbox.end({ code: 'STREAM_CLOSED', message: '流已经走了' })
    for (const event of left) this.#route(event)
  }

  /** 中断并关掉原生，dead（可以重复调，同一个承诺）。从不拒绝。 @param {string} why */
  kill(why) {
    return this.#kill(why, { code: 'STREAM_CLOSED', message: '原生会话被关掉了（' + why + '）' })
  }

  /** @param {string} why @param {MailboxEnd} end @returns {Promise<void>} */
  #kill(why, end) {
    if (this.#killing !== null) return this.#killing
    this.#dead ??= why
    const mailbox = this.#mailbox
    this.#mailbox = null
    mailbox?.end(end, true)
    this.#killing = this.#shutdown()
    return this.#killing
  }

  async #shutdown() {
    const logger = this.#options.logger
    const ms = this.#cleanupStepMs
    const interrupted = await bounded(() => this.#native.interrupt(), ms)
    if (interrupted.outcome === 'timeout') logger?.warn('forge-claude 中断原生在 ' + ms + ' ms 内没有落定（' + this.#dead + '）')
    else if (interrupted.outcome === 'error') logger?.warn('forge-claude 中断原生出错：' + messageOf(interrupted.error))
    const closed = await bounded(() => this.#native.close(), ms)
    if (closed.outcome === 'ok') return
    if (closed.outcome === 'error') logger?.warn('forge-claude 关原生出错，强杀：' + messageOf(closed.error))
    else logger?.warn('forge-claude 原生子进程卡死：关闭在 ' + ms + ' ms 内没有完成，强杀（' + this.#dead + '）')
    const forceKill = this.#options.forceKill
    if (forceKill === undefined) {
      logger?.warn('forge-claude 没有强杀原生子进程的办法')
      return
    }
    try {
      forceKill()
    } catch (error) {
      logger?.warn('forge-claude 强杀原生子进程出错：' + messageOf(error))
    }
  }
}
