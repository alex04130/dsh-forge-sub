// providers/chatgpt/codex-version：常规线请求里发的 Codex 客户端版本号（推理的 version 头、/codex/models 的 client_version、
// wham/usage 的 version 头）。
//
// 主人 2026-11-27 定：「当然是用codex正常的版本号啦，只是不用锁死在我现在的这个。」——发 Codex CLI 正常发布过的版本号，
// 并且跟着 Codex 的正式发布往前走，不锁死在这台机器上现在装的那一个。后端拿这个数和每个模型的最低客户端版本比，
// 太旧就少列模型（实测：发 0.1.0 时目录是空的）。生效的版本按这个顺序定：
//   1. 配置项 codexClientVersion 写了（x.y.z）：就用它，什么也不去查；
//   2. 否则用插件查到的 Codex CLI 最新正式版（只采用比此刻生效的高的，所以不会低于内置底线）；
//   3. 否则用内置底线 CODEX_BASELINE_VERSION（wire.js）。
// 最新正式版：Codex CLI 在 npm 上以 @openai/codex 发布，正式版是 dist-tag latest。读
// GET https://registry.npmjs.org/-/package/@openai%2fcodex/dist-tags（一个 JSON 对象；2026-11-27 实测 200、13,572 字节、latest 是 0.172.0）。
// 请求里除了一个只写本插件名字与版本的 User-Agent，不带任何账号、令牌或本机的信息。
//
// 规矩：
//   - 不拖慢、不弄坏任何模型请求：current() 同步给出已经知道的值，从不等网络；查询在后台跑——启动后稍等一会儿查第一次，之后最多一天一次；
//   - 同一时间只有一次查询；有时限、有响应体上限（providers/responses/http.js 的 boundedFetch，不跟随重定向）；
//   - 查不到或回答不对：保留现在的值，至少一小时后再试；不是 x.y.z 的、比此刻生效的低的值都不采用；
//   - 同一种失败只记一次日志；
//   - dispose 停掉计时器、中止进行中的查询；计时器都 unref，不会让进程因为它多活。
import { boundedFetch } from '../responses/http.js'
import { isObject } from '../responses/errors.js'
import { CODEX_BASELINE_VERSION, ORIGINATOR, PLUGIN_VERSION, validateClientVersion } from './wire.js'

/** Codex CLI 在 npm 上的 dist-tags（latest 是正式版；alpha 之类是预览版，不看）。 */
export const CODEX_DIST_TAGS_URL = 'https://registry.npmjs.org/-/package/@openai%2fcodex/dist-tags'
/** 启动后等这么久再查第一次：不和宿主启动抢网络，装上随即卸掉的插件（例如测试里的插件入口）也不白发一次请求。 */
export const VERSION_FIRST_CHECK_DELAY_MS = 30_000
/** 查到了（采用与否都算）之后，隔这么久再查：最多一天一次。 */
export const VERSION_CHECK_INTERVAL_MS = 24 * 60 * 60_000
/** 查不到或回答不对之后，隔这么久再试。 */
export const VERSION_RETRY_MS = 60 * 60_000
/** 一次查询的时限。 */
export const VERSION_TIMEOUT_MS = 10_000
/** 响应体上限。2026-11-27 实测 13,572 字节：latest 之外还有一百多个预览版的 tag，会随发布慢慢变长，所以留足余量。 */
export const MAX_DIST_TAGS_BYTES = 256 * 1024

const VERSION_SHAPE = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/

/** boundedFetch 的失败 → 日志里的一句话（不带地址以外的任何东西）。 */
const FETCH_PROBLEMS = Object.freeze({
  cancelled: '查询被中止',
  timeout: '查询超时',
  network: '连不上 npm',
  'too-large': 'npm 的回答超过上限',
  unreadable: 'npm 的回答读不出来',
})

/**
 * 比较两个 x.y.z 版本号。
 * @param {string} a @param {string} b
 * @returns {number} a 小于、等于、大于 b 时分别为负、零、正
 */
export function compareVersions(a, b) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) - (right[i] ?? 0)
  return 0
}

/**
 * 发版本号的地方只认这两样：current() 同步给出此刻生效的版本；onChange 在它变了之后通知（返回取消订阅的函数）。
 * @typedef {{ current(): string, onChange(listener: (version: string, previous: string) => void): () => void }} CodexVersion
 */

/**
 * 一个不变的版本（构造参数给了固定版本、或者没有接查询时）。
 * @param {string} version
 * @returns {CodexVersion}
 */
export function fixedCodexVersion(version) {
  const value = validateClientVersion(version)
  return Object.freeze({ current: () => value, onChange: () => () => {} })
}

/**
 * 跟着 Codex 正式发布走的版本号。插件入口建一个，交给 createChatgptProvider（codexVersion），start() 之后才会去查。
 * @param {{
 *   pinned?: string | null,
 *   baseline?: string,
 *   fetch?: typeof globalThis.fetch,
 *   url?: string,
 *   logger?: { warn: (...args: unknown[]) => void, info?: (...args: unknown[]) => void },
 *   now?: () => number,
 *   timers?: { setTimeout: (callback: () => void, ms: number) => any, clearTimeout: (handle: any) => void },
 *   firstCheckDelayMs?: number,
 *   intervalMs?: number,
 *   retryMs?: number,
 *   timeoutMs?: number,
 *   maxBytes?: number,
 * }} [options]
 *   pinned：配置项 codexClientVersion（不给、null 或空串就是没写）。写了就只用它，start() 什么也不做。
 *   baseline：缺省 CODEX_BASELINE_VERSION。timers、now 与几个时长：测试用。
 */
export function createCodexVersionSource(options = {}) {
  const pinned = options.pinned === undefined || options.pinned === null || options.pinned === '' ? undefined : validateClientVersion(options.pinned)
  const baseline = validateClientVersion(options.baseline ?? CODEX_BASELINE_VERSION)
  const fetch = options.fetch ?? ((/** @type {any} */ url, /** @type {any} */ init) => globalThis.fetch(url, init))
  const url = options.url ?? CODEX_DIST_TAGS_URL
  const now = options.now ?? Date.now
  const timers = options.timers ?? { setTimeout: (callback, ms) => setTimeout(callback, ms), clearTimeout: (handle) => clearTimeout(handle) }
  const firstCheckDelayMs = options.firstCheckDelayMs ?? VERSION_FIRST_CHECK_DELAY_MS
  const intervalMs = options.intervalMs ?? VERSION_CHECK_INTERVAL_MS
  const retryMs = options.retryMs ?? VERSION_RETRY_MS
  const timeoutMs = options.timeoutMs ?? VERSION_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? MAX_DIST_TAGS_BYTES
  const logger = options.logger
  // 只写本插件的名字与版本：推理请求的 User-Agent 照 Codex 带着系统与架构，这里不要这些本机信息。
  const headers = Object.freeze({ accept: 'application/json', 'user-agent': `${ORIGINATOR}/${PLUGIN_VERSION}` })

  let effective = pinned ?? baseline
  /** @type {'config' | 'npm' | 'baseline'} */
  let origin = pinned === undefined ? 'baseline' : 'config'
  /** @type {Set<(version: string, previous: string) => void>} */
  const listeners = new Set()
  /** @type {any} */
  let timer = null
  /** @type {number | null} */
  let nextCheckAt = null
  /** @type {Promise<void> | null} */
  let flight = null
  /** @type {AbortController | null} */
  let controller = null
  /** @type {number | null} */
  let checkedAt = null
  /** @type {string | null} */
  let lastProblem = null
  /** 已经记过日志的失败（种类是有限的几种，加上 HTTP 状态码）。 @type {Set<string>} */
  const logged = new Set()
  let started = false
  let disposed = false

  /** @param {number} delayMs */
  function schedule(delayMs) {
    if (disposed) return
    if (timer !== null) timers.clearTimeout(timer)
    nextCheckAt = now() + delayMs
    timer = timers.setTimeout(() => {
      timer = null
      nextCheckAt = null
      void check()
    }, delayMs)
    // 不让进程因为这个计时器多活。
    timer?.unref?.()
  }

  /**
   * 问一次 npm。从不抛错：给出 { version }，或 { problem, message }（problem 是失败的种类，用来去重日志）。
   * @param {AbortSignal} signal
   * @returns {Promise<{ version: string } | { problem: string, message: string }>}
   */
  async function ask(signal) {
    const result = await boundedFetch({ fetch, url, headers, timeoutMs, maxBytes, signal })
    if (!result.ok) return { problem: result.failure, message: FETCH_PROBLEMS[result.failure] }
    if (result.status < 200 || result.status >= 300) return { problem: 'http-' + result.status, message: `npm 回了 HTTP ${result.status}` }
    /** @type {unknown} */
    let body
    try {
      body = JSON.parse(result.text)
    } catch {
      return { problem: 'not-json', message: 'npm 的回答不是 JSON' }
    }
    const latest = isObject(body) ? body.latest : undefined
    if (typeof latest !== 'string' || !VERSION_SHAPE.test(latest)) return { problem: 'bad-latest', message: 'npm 上 @openai/codex 的 latest 不是 x.y.z 形式的正式版号' }
    return { version: latest }
  }

  /** 生效的版本往上换：记一行日志，通知订阅者（订阅者出错只记日志）。 @param {string} version */
  function adopt(version) {
    const previous = effective
    effective = version
    origin = 'npm'
    logger?.info?.(`forge-subscription: ChatGPT 请求里的 Codex 版本号从 ${previous} 换成 ${version}（npm 上 @openai/codex 的最新正式版）`)
    for (const listener of [...listeners]) {
      try {
        listener(version, previous)
      } catch (error) {
        logger?.warn(`forge-subscription: Codex 版本号换了之后通知失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /** 查一次（只由计时器调用；同一时间只有一次）。从不拒绝。 */
  function check() {
    if (disposed || pinned !== undefined) return Promise.resolve()
    if (flight !== null) return flight
    const abort = new AbortController()
    controller = abort
    /** @type {Promise<void>} */
    const run = ask(abort.signal)
      .catch((error) => ({ problem: 'unexpected', message: '查询出错：' + (error instanceof Error ? error.message : String(error)) }))
      .then((outcome) => {
        if (disposed) return
        checkedAt = now()
        if ('version' in outcome) {
          lastProblem = null
          // 比此刻生效的低（npm 把 latest 往回挪了，或者底线已经抬过它）：不采用，照常一天后再查。
          if (compareVersions(outcome.version, effective) > 0) adopt(outcome.version)
          schedule(intervalMs)
          return
        }
        lastProblem = outcome.message
        if (!logged.has(outcome.problem)) {
          logged.add(outcome.problem)
          logger?.warn(`forge-subscription: 查 Codex CLI 的最新正式版没成（${outcome.message}），ChatGPT 请求继续用 ${effective}，约 ${Math.max(1, Math.round(retryMs / 60_000))} 分钟后再试`)
        }
        schedule(retryMs)
      })
      .finally(() => {
        if (flight === run) {
          flight = null
          controller = null
        }
      })
    flight = run
    return run
  }

  return {
    /** 此刻生效的版本（同步，从不等网络）。 */
    current: () => effective,
    /**
     * 生效的版本变了之后调用 listener(新版本, 旧版本)。返回取消订阅的函数。
     * @param {(version: string, previous: string) => void} listener
     */
    onChange(listener) {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** 开始在后台查（配置里写了版本就什么也不做）。重复调用无效。 */
    start() {
      if (started || disposed || pinned !== undefined) return
      started = true
      schedule(firstCheckDelayMs)
    },
    /** 进行中的那次查询结束时兑现（没有在查就立即兑现）。测试与诊断用。 */
    idle: () => (flight === null ? Promise.resolve() : flight.then(() => {})),
    /** 诊断：此刻的版本、来源（config / npm / baseline）、上次查询的时刻、下次查询的时刻、最近一次失败的说法。 */
    describe: () => ({ version: effective, origin, baseline, checkedAt, nextCheckAt, problem: lastProblem }),
    /** 插件卸载：停掉计时器、中止进行中的查询，不再通知任何人。 */
    dispose() {
      if (disposed) return
      disposed = true
      if (timer !== null) timers.clearTimeout(timer)
      timer = null
      nextCheckAt = null
      controller?.abort(new Error('插件已卸载'))
      listeners.clear()
    },
  }
}
