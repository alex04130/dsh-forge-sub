// @ts-check
// bridge/stream：交给 DSH 的显式迭代器与收尾（MB §6.2；claude-bridge 方案 4.1）。不用 async function*：停在 await 信箱上的生成器，
// return() 要等下一个事件到了才跑 finally，原生安静时收尾就一直不发生。
//
// bridgeStream(pump, options) 把一个原生会话的泵（bridge/pump.js）挂到一个 DSH 流上：next() 从信箱取原生事件，经 bridge/chunks.js
// 写成块交出。所有结束都到 finish(why)，只跑一次：
//   - done：交出 finish 之后的下一次 next()。不再 await 原生，只摘信箱、放掉选号；只有这一种让原生活下去。
//   - 别的一律中断并关掉原生（dead）：return（含 finish 交出后、done 之前的 return）、throw、signal 中止、preempted（同一键来了新的
//     主请求，由会话表调 preempt()）、stalled（等原生事件超过 stallMs）、failed（原生失败、半截流、信箱超限、commit 出错）。
//     这些窗口里原生可能挂着 DSH 没记下的调用。
//   - return()、signal、preempt 时，停在 next() 上的那一次马上以 done 落定（泵关原生时同一拍结束信箱），不等原生。
//   - signal 在进来时已经中止：不挂信箱、不碰原生，第一次 next() 抛 ABORTED。
// 收尾各步独立、各有时限：摘监听、关原生（泵自己的 interrupt、close 各 cleanupStepMs，卡死就强杀）、摘信箱、放掉选号（cleanupStepMs）；
// 失败或超时写日志，不吞。
// 停滞计时（stallMs，缺省 660000，G20：排在 CLI 自己的看门狗之后）只在 next() 等原生事件时走，任何原生事件（含 heartbeat）都让它重来；
// 到点以 TIMEOUT 结束。
// 第一个内容块交出之前先 await commit()（号池：此后不换号）；commit 出错以 UNKNOWN 结束。

import { ResponsesWireError } from '../providers/responses/errors.js'
import { ChunkWriter, isContentChunk } from './chunks.js'
import { CLEANUP_STEP_MS, bounded } from './pump.js'

/** @import { Pump, Mailbox, MailboxEnd, Logger } from './pump.js' */
/** @import { StreamChunk, ChunkFailure } from './chunks.js' */

/** 等原生事件最多这么久（G20：stallMs 缺省 11 分钟）。 */
export const STALL_MS = 660_000

/**
 * 桥抛给 DSH 的失败：码与 failure 是不可改的自有属性（同 providers/responses/errors.js）。原生的失败另带 scope（不可枚举，DSH 不看）：
 * 适配器交给号池时据它分整号、分模型（G7）；别的失败是 null。
 */
export class BridgeStreamError extends ResponsesWireError {
  /**
   * @param {string} message @param {string} code
   * @param {{ providerRetryAfterMs?: number, cause?: unknown, scope?: 'account' | 'model' | null }} [options]
   */
  constructor(message, code, options = {}) {
    const { scope, ...rest } = options
    super(message, code, rest)
    /** @type {'account' | 'model' | null} */
    this.scope = scope ?? null
    Object.defineProperty(this, 'scope', { value: scope ?? null, enumerable: false, writable: false, configurable: false })
  }
}

/**
 * @typedef {'done' | 'return' | 'returned-after-finish' | 'throw' | 'abort' | 'preempted' | 'stalled' | 'failed'} FinishWhy
 * @typedef {{
 *   signal?: AbortSignal,
 *   commit?: () => unknown,
 *   release?: () => unknown,
 *   stallMs?: number,
 *   cleanupStepMs?: number,
 *   logger?: Logger,
 *   onFinish?: (why: FinishWhy) => void,
 * }} BridgeStreamOptions
 *   commit：第一个内容块交出之前调一次；release：收尾时放掉选号；onFinish：finish 开始时告诉会话表是怎样结束的。
 * @typedef {AsyncIterableIterator<StreamChunk> & {
 *   return: () => Promise<IteratorResult<StreamChunk, undefined>>,
 *   throw: (error?: unknown) => Promise<IteratorResult<StreamChunk, undefined>>,
 *   preempt: () => Promise<void>,
 * }} BridgeStream
 */

/** @type {IteratorResult<StreamChunk, undefined>} */
const DONE = Object.freeze({ done: true, value: undefined })

/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error))

/** @param {unknown} reason */
const abortedError = (reason) => new BridgeStreamError('请求已取消', 'ABORTED', reason === undefined ? {} : { cause: reason })

/** @param {ChunkFailure | MailboxEnd} failure */
const failureError = (failure) => new BridgeStreamError(failure.message, failure.code, {
  ...'retryAfterMs' in failure && failure.retryAfterMs !== undefined ? { providerRetryAfterMs: failure.retryAfterMs } : {},
  ...'scope' in failure && failure.scope !== undefined ? { scope: failure.scope } : {},
})

/** 进来时 signal 已经中止：什么都不碰，第一次 next() 抛 ABORTED。 @param {AbortSignal} signal @returns {BridgeStream} */
function abortedStream(signal) {
  let thrown = false
  /** @type {BridgeStream} */
  const it = {
    async next() {
      if (thrown) return DONE
      thrown = true
      throw abortedError(signal.reason)
    },
    async return() { thrown = true; return DONE },
    async throw(error) { thrown = true; throw error },
    async preempt() { thrown = true },
    [Symbol.asyncIterator]() { return it },
  }
  return it
}

/** @param {Pump} pump @param {BridgeStreamOptions} [options] @returns {BridgeStream} */
export function bridgeStream(pump, options = {}) {
  const { signal, logger } = options
  // 已经中止的 signal 上 addEventListener 永远不会触发，所以先查。
  if (signal?.aborted) return abortedStream(signal)
  const stallMs = options.stallMs ?? STALL_MS
  const cleanupStepMs = options.cleanupStepMs ?? CLEANUP_STEP_MS

  const mailbox = /** @type {Mailbox} */ (pump.attach())
  const writer = new ChunkWriter()
  /** 写出来还没交的块。 @type {StreamChunk[]} */
  const outbox = []
  let committed = false
  /** 已经交出 finish、还没交出 done。 */
  let finishYielded = false
  /** @type {Promise<void> | null} */
  let finishing = null
  const onAbort = () => { void finish('abort') }
  signal?.addEventListener('abort', onAbort, { once: true })

  /** 只跑一次。 @param {FinishWhy} why @returns {Promise<void>} */
  function finish(why) {
    if (finishing !== null) return finishing
    finishing = (async () => {
      try {
        options.onFinish?.(why)
      } catch (error) {
        logger?.warn('forge-claude 流收尾的回调出错：' + messageOf(error))
      }
      signal?.removeEventListener('abort', onAbort)
      // 只有 done 让原生活下去；别的先关原生：泵在关的那一刻（同一拍）就摘掉信箱并结束它，停在 next() 上的那一次随之以 done 落定，
      // 不等原生；之后再摘信箱是空操作。
      if (why !== 'done') await pump.kill(why)
      pump.detach(mailbox)
      const release = options.release
      if (release !== undefined) {
        const released = await bounded(release, cleanupStepMs)
        if (released.outcome === 'timeout') logger?.warn('forge-claude 放掉选号在 ' + cleanupStepMs + ' ms 内没有落定（' + why + '）')
        else if (released.outcome === 'error') logger?.warn('forge-claude 放掉选号出错（' + why + '）：' + messageOf(released.error))
      }
    })()
    return finishing
  }

  /** 以失败结束：先收尾（关原生），再抛。 @param {BridgeStreamError} error @returns {Promise<never>} */
  async function fail(error) {
    await finish('failed')
    throw error
  }

  /** 等下一个原生事件，等的时候停滞计时在走。 @returns {Promise<import('./pump.js').Taken | 'stalled'>} */
  async function take() {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    const stalled = new Promise((resolve) => { timer = setTimeout(() => resolve('stalled'), stallMs) })
    try {
      return /** @type {import('./pump.js').Taken | 'stalled'} */ (await Promise.race([mailbox.take(), stalled]))
    } finally {
      clearTimeout(timer)
    }
  }

  /** @param {StreamChunk} chunk @returns {Promise<IteratorResult<StreamChunk, undefined>>} */
  async function deliver(chunk) {
    if (!committed && isContentChunk(chunk)) {
      committed = true
      if (options.commit !== undefined) {
        try {
          await options.commit()
        } catch (error) {
          return fail(new BridgeStreamError('确认选号出错：' + messageOf(error), 'UNKNOWN', { cause: error }))
        }
        if (finishing !== null) return DONE
      }
    }
    if (chunk.type === 'finish') finishYielded = true
    return { done: false, value: chunk }
  }

  /** @type {BridgeStream} */
  const it = {
    async next() {
      if (finishing !== null) return DONE
      // 硬规矩 1：交出 finish 之后不再 await 原生，下一次 next() 直接 done。
      if (finishYielded) {
        await finish('done')
        return DONE
      }
      const queued = outbox.shift()
      if (queued !== undefined) return deliver(queued)
      // 每一轮等一个原生事件；等不到由停滞计时、signal、抢占或 return() 结束，所以这个循环有界。
      for (;;) {
        const taken = await take()
        if (taken === 'stalled') return fail(new BridgeStreamError('原生 ' + stallMs + ' ms 没有任何事件', 'TIMEOUT'))
        if (finishing !== null) return DONE
        if ('end' in taken) return fail(failureError(taken.end))
        const { chunks, end } = writer.write(taken.event)
        if (end !== null && end !== 'finish') return fail(failureError(end))
        outbox.push(...chunks)
        const first = outbox.shift()
        if (first !== undefined) return deliver(first)
      }
    },
    async return() {
      await finish(finishYielded ? 'returned-after-finish' : 'return')
      return DONE
    },
    async throw(error) {
      await finish('throw')
      throw error
    },
    preempt() {
      return finish('preempted')
    },
    [Symbol.asyncIterator]() { return it },
  }
  return it
}
