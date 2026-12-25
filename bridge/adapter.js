// @ts-check
// bridge/adapter：BridgeAdapter，订阅桥交给 DSH 的 LlmAdapter（claude-bridge 方案 3.2、4.1、B11；03 §2.1、§4.1–§4.5；MB §2.3–§2.6、§5.2、§6.2）。
// 一个普通对象，带 DSH 调用的那几个方法（同 Grok、ChatGPT、Kimi 的适配器）；不 import 任何 DSH 包，交给 DSH 的错误都带不可改的自有 code 与 failure。
// 中立：只经构造参数拿驱动（RuntimeDriver）、会话表（BridgeRegistry）与号池（RuntimePool），不按家分支、不比驱动 id。
//
// 一次 stream()（3.2 每一步）：
//   1. 进来先查 signal.aborted（已中止：不选号、不起进程，抛 ABORTED）；适配器已收尾（插件重载）抛 TRANSPORT；运行时载不到（G24）抛 NO_ADAPTER。
//      选号、起原生（driver.open/oneShot 可能要等到初始化时限）的等待里按停：当场抛 ABORTED；signal 也交给驱动（推第一条之前查），
//      随后才起好的原生由会话表拒收、关掉，选号与名额放回。
//   2. 选号 pool.acquire({ model, purpose?, sessionId? })：sessionId 只供观察（接缝的 servingSessions），不参与选号。选不出号的映射见 selectionFailure（没有当前号 → MISSING_CREDENTIAL，G8 那一套）。
//   3. 带 purpose 或没有 sessionId 的走一次性路径（MB §2.6）：照 transcript.js 的 oneShot 把历史写成一段文字，driver.oneShot 起临时进程，
//      会话表给一次性名额（registry.reserve one-shot），临时进程关掉之后才放名额。
//   4. 主路径：registry.begin → reconcile(账本, 状态, 请求)，plan.ledger 存回会话。rebuild：先关旧原生，占主请求名额，号池 launch 给槽目录，
//      driver.open（失败就放名额），attach 新原生（带此刻表的绑定与重建原因 <规则>/<startKind>），之后才推；continue：attach 后先推结果后面的
//      system/user、再答挂起的调用；new-turn：attach 后把 R 合成一条推。
//   5. 第一个内容块之前 commit（stream.js 做），此后不换号；交出 finish 时给它带上 replayState { response: { nonce } }，并在账本末尾记占位
//      （withPlaceholder：DSH 还没给这条助手消息分配 id）。
// 失败（主人 2026-12-05：「换号一直都是明确额度错误」；G3、G8）：
//   - 出内容之前的额度用尽（ACCOUNT_QUOTA）交号池 failBeforeOutput：答 switch（这家开着自动切换、还有下一个号）就在同一次 stream() 里换那个号
//     重建重发；答 throw：开关关着 → ACCOUNT_QUOTA；开着而没有下一个号 → 120 秒内恢复给带等待的 RATE_LIMIT，否则 ACCOUNT_QUOTA。
//   - 登录失效（ACCOUNT_SIGN_IN_REQUIRED）只经 reportAuthLost 标出（面板红字），不冷却、不换号。
//   - 别的（限流、上游忙、服务端、断流、停滞、拒答、上下文超长、认不出的）原码原样交给 DSH：不碰号池、不换号、不在别的号上重发。
//   - 出内容之后从不重发：交 failAfterOutput（号池只记额度），原样抛出。
//   - 回合收尾而一块内容都没有：EMPTY_RESPONSE（可重试），原生关掉。
// 插件重载（G38，EX E5-3）：dispose() 让本对象所有在途的流以 TRANSPORT 结束（DSH 约 570 ms 后重试、落到新实例），之后本对象不再交出任何东西：
//   停在 next() 上的那一次当场以 TRANSPORT 落定，之后的 next() 一律 done；新来的 stream() 抛 TRANSPORT，listModels 是空的。关原生由插件
//   入口随后调 registry.closeAll('reload')。
// 目录（G13）：只列带版本的 id（目录的 resolvedModel），名字用 displayName；取启用账号目录的并集（catalog 给），再经号池 usableModels 照
//   allowlist 与启停过滤；档位取目录的 supportedEffortLevels 里驱动收的；resolveModel 报窗口（缺省 200000，可按模型覆盖）与 inputModalities
//   ['text']，**不声明 defaultMaxTokens**（E5-2：报 CLI 的 128000 会让 DSH 的压力压缩整个不跑）。
import { routeDisplayName } from '../core/ids.js'
import { EXCLUSION, FAILURE, NO_CURRENT_ACCOUNT } from '../core/selection.js'
import { BridgeError, DSH_CODES, noCurrentAccountError, poolAction, toRuntimeFailure } from './failures.js'
import { withPlaceholder } from './ledger.js'
import { Pump } from './pump.js'
import { reconcile } from './reconcile.js'
import { BRIDGE_RETRY_AFTER_CAP_MS, BRIDGE_RETRY_POLICY } from './retry-policy.js'
import { bridgeStream } from './stream.js'
import { oneShot as oneShotText, toItems, toSeed } from './transcript.js'

/** @import { RuntimeDriver, NativeSession, OpenAccount, ToolSpec, Item } from '../types/runtime-driver.js' */
/** @import { RuntimePool, RuntimeFailure } from '../types/runtime-pool.js' */
/** @import { BridgeRegistry, BridgeSession } from './registry.js' */
/** @import { BridgeStream, BridgeStreamOptions, FinishWhy } from './stream.js' */
/** @import { StreamChunk } from './chunks.js' */
/** @import { DshMessage } from './ledger.js' */

/** 本模块的 Claude 路由（03 §2.1；core/ids 的 ROUTE_SERIES 有它的系列）。 */
export const CLAUDE_ROUTE = 'forge-claude'
/** 号池那一家。 */
export const CLAUDE_PROVIDER = 'claude'
/** 报给 DSH 的缺省窗口（03 §2.1：SDK 的目录没有窗口字段）。 */
export const DEFAULT_CONTEXT_WINDOW = 200_000
/** 这条路由只收文字。 */
export const INPUT_MODALITIES = Object.freeze(['text'])
/** 一次 stream() 里最多重建几次（每次额度用尽、号池答 switch 一次；号池每个号至多给一次，这里只是兜底的上界）。 */
export const MAX_ATTEMPTS = 16

/**
 * 目录的一项（服务层从官方 runtime 读到的，providers/runtime/claude-sdk.js 的 parseClaudeModels）：id 是目录里的值（可能是别名），
 * resolved 是它指向的带版本的 id，efforts 是 supportedEffortLevels，adaptiveThinking 是 supportsAdaptiveThinking。
 * @typedef {{ id: string, label?: string, resolved?: string, efforts?: readonly string[], adaptiveThinking?: boolean }} CatalogEntry
 * @typedef {{ id: string, name: string, efforts: string[] }} CatalogModel
 * @typedef {{ warn: (...args: unknown[]) => void }} Logger
 * @typedef {{
 *   route: string,
 *   provider: string,
 *   driver: RuntimeDriver,
 *   registry: BridgeRegistry,
 *   pool: () => Promise<RuntimePool>,
 *   autoSwitch: () => boolean | Promise<boolean>,
 *   catalog: () => Promise<readonly CatalogEntry[]>,
 *   efforts: readonly string[],
 *   contextWindow?: number,
 *   contextWindows?: Readonly<Record<string, number>>,
 *   stallMs?: number,
 *   cleanupStepMs?: number,
 *   now?: () => number,
 *   nonce?: () => string,
 *   logger?: Logger,
 *   sessionDirectory?: (sessionId: string) => string | null,
 * }} BridgeAdapterOptions
 *   pool：这一家的号池（插件入口给的是等服务就绪再交 runtimePools.claude 的那一层）；autoSwitch：这家的自动切换开关（额度失败的映射看它）；
 *   catalog：启用账号目录的并集；efforts：驱动收的档位；stallMs、cleanupStepMs：一次性路径的流用（主路径的由会话表给）。
 *   sessionDirectory：DSH 会话此刻的工作目录（插件入口经可选的 workingDirectory、agents 读，G23）。G23 的两个条件（H1 证明工作目录的东西
 *   不进请求、CLI 不往工作目录与 HOME 写；主人对 A2 点头）还没齐：CLI 照旧在 runtime-cwd/ 起，这里只接上读法，不交给驱动。
 */

/**
 * 桥的公共部分支持的驱动 traits（G30）：只有这一组（claude 的）。AGY 的取值（one、180000、text、none）过了 G1 再加分支。
 * @type {Readonly<{ callsPerSampling: 'many', holdLimitMs: null, seed: 'structured', resultsTail: 'meta-line' }>}
 */
export const SUPPORTED_TRAITS = Object.freeze({ callsPerSampling: 'many', holdLimitMs: null, seed: 'structured', resultsTail: 'meta-line' })

/** @type {IteratorResult<StreamChunk, undefined>} */
const DONE = Object.freeze({ done: true, value: undefined })
/** #untilAborted 里取消信号先到的记号。 */
const ABORTED_FIRST = Symbol('aborted')

/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error))
/** @param {unknown} error @returns {string} */
const codeOf = (error) => {
  const code = /** @type {{ code?: unknown }} */ (error)?.code
  return typeof code === 'string' && code !== '' ? code : DSH_CODES.UNKNOWN
}
/** 交给 DSH 的码：DSH_CODES 里的与这几样，别的（号池、选号引擎自己的码）一律 UNKNOWN。 */
const PASSED_CODES = new Set([...Object.values(DSH_CODES), 'ABORTED', 'NO_ADAPTER', 'UNKNOWN_MODEL'])
/** 带码的错误（DSH 认的形状：自有的 code 与 failure）原样交，别的包成 BridgeError（码不是 DSH 的就是 UNKNOWN）。 @param {unknown} error @param {string} step */
const asDshError = (error, step) => {
  if (error instanceof Error && typeof (/** @type {{ failure?: unknown }} */ (error).failure) === 'object' && typeof (/** @type {{ code?: unknown }} */ (error).code) === 'string') return error
  const code = codeOf(error)
  return new BridgeError('forge-claude：' + step + '时出错（' + messageOf(error) + '）', PASSED_CODES.has(code) ? code : DSH_CODES.UNKNOWN, { cause: error })
}
/**
 * 等一个承诺，和取消信号赛跑：信号先到就以 ABORTED 拒绝（那个承诺照常走完，它的失败接住不交）。
 * @template T @param {Promise<T>} promise @param {AbortSignal | undefined} signal @returns {Promise<T>}
 */
function raceSignal(promise, signal) {
  if (signal === undefined) return promise
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {})
      reject(new BridgeError('请求已取消', 'ABORTED', { cause: signal.reason }))
    }
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}
/** 还要等多少秒（给人看，向上取整）。 @param {number} ms */
const seconds = (ms) => Math.ceil(ms / 1000)
let nonceCounter = 0
/** 缺省的 nonce：进程内唯一就够（只用来认领占位）。 */
const defaultNonce = () => 'fb-' + Date.now().toString(36) + '-' + (nonceCounter += 1).toString(36)

/**
 * G13：目录 → 列给 DSH 的模型。只留带版本的 id（resolved），名字用 label；同一个 id 只留第一次见到的，档位取并集里驱动收的。
 * @param {readonly CatalogEntry[]} entries @param {readonly string[]} efforts 驱动收的档位
 * @returns {CatalogModel[]}
 */
export function catalogModels(entries, efforts) {
  /** @type {Map<string, CatalogModel>} */
  const byId = new Map()
  for (const entry of Array.isArray(entries) ? entries : []) {
    const id = typeof entry?.resolved === 'string' ? entry.resolved.trim() : ''
    if (id === '') continue
    const known = (Array.isArray(entry.efforts) ? entry.efforts : []).filter((/** @type {unknown} */ effort) => typeof effort === 'string' && efforts.includes(effort))
    const seen = byId.get(id)
    if (seen !== undefined) {
      for (const effort of known) if (!seen.efforts.includes(effort)) seen.efforts.push(effort)
      continue
    }
    const name = typeof entry.label === 'string' && entry.label.trim() !== '' ? entry.label.trim() : id
    byId.set(id, { id, name, efforts: [...known] })
  }
  // 档位照驱动的次序（DSH 要从低到高）。
  for (const model of byId.values()) model.efforts.sort((a, b) => efforts.indexOf(a) - efforts.indexOf(b))
  return [...byId.values()]
}

/** DSH 的工具 → 原生那边的 ToolSpec（名字由驱动规整）。 @param {unknown} tools @returns {ToolSpec[]} */
function toolSpecs(tools) {
  if (!Array.isArray(tools)) return []
  return tools.map((tool) => ({
    name: String(tool?.name ?? ''),
    description: typeof tool?.description === 'string' ? tool.description : '',
    inputSchema: tool?.parameters !== null && typeof tool?.parameters === 'object' ? tool.parameters : { type: 'object', properties: {} },
  }))
}

/** 一条工具结果交给原生的文字（与种子里的写法一样）。 @param {DshMessage} message */
function resultText(message) {
  const item = toSeed([message])[0]
  return item !== undefined && item.kind === 'tool-result' ? { callId: item.callId, text: item.text, isError: item.isError } : null
}

/** @implements {AsyncIterableIterator<StreamChunk>} */
class BridgeRun {
  /** @type {BridgeAdapter} */
  #adapter
  /** DSH 的 GenerateOptions。 @type {any} */
  #request
  /** @type {AbortSignal | undefined} */
  #signal
  /** 当前这一次尝试的流。 @type {BridgeStream | null} */
  #inner = null
  /** @type {RuntimePool | null} */
  #pool = null
  /** @type {{ bindingId: string, accountId: string } | null} */
  #binding = null
  #released = false
  /** 这一次尝试的流结束的方式（stream.js 的 onFinish）。 @type {FinishWhy | null} */
  #finishWhy = null
  #committed = false
  /** 已经交出过内容块。 */
  #emitted = false
  /** 已经把 finish 交给 DSH（之后的重载不再抛 TRANSPORT：DSH 会把它当第二个收尾，丢掉答完的回答）。 */
  #finishGiven = false
  #done = false
  #reloaded = false
  /** 重载那一刻：停在 next() 上的那一次当场落定。 @type {(() => void) | null} */
  #wakeReload = null
  /** 一次性路径：关掉临时进程、放名额（只跑一次）。 @type {(() => Promise<void>) | null} */
  #closeOneShot = null
  /** 主路径：这次挂着的会话表项（交出 finish 时记占位）。 @type {BridgeSession | null} */
  #session = null
  /** 这次交出的文字块与调用（占位认领用）。 @type {string[]} */
  #texts = []
  /** @type {string[]} */
  #callIds = []
  #nonce
  #attempts = 0

  /** @param {BridgeAdapter} adapter @param {any} request */
  constructor(adapter, request) {
    this.#adapter = adapter
    this.#request = request
    this.#signal = request?.signal instanceof AbortSignal ? request.signal : undefined
    this.#nonce = adapter.newNonce()
  }

  get oneShot() {
    const purpose = this.#request?.purpose
    const sessionId = this.#request?.sessionId
    return (typeof purpose === 'string' && purpose !== '') || typeof sessionId !== 'string' || sessionId === ''
  }

  [Symbol.asyncIterator]() {
    return this
  }

  /** @returns {Promise<IteratorResult<StreamChunk, undefined>>} */
  async next() {
    // 重载先看：重载那一刻没停在 next() 上的，下一次 next() 照样以 TRANSPORT 结束（之后一律 done）。
    if (this.#reloaded) return this.#endReloaded()
    if (this.#done) return DONE
    try {
      // 选号、起原生的等待和取消信号赛跑：按停当场以 ABORTED 结束（还在起的那一次随后由 #collectLate 收掉）。
      if (this.#inner === null) await this.#untilAborted(this.#begin())
      // 每一轮要么交出一块、要么结束、要么（出内容之前额度用尽、号池答 switch）换一个号重建；重建次数有上界。
      for (;;) {
        // 重载可能落在 #begin、换号重建的等待里（launch、driver.open/oneShot 还没回来）：那时起的流一块也不读（读了会对已放掉的绑定 commit），
        // 由 #endReloaded 收掉。
        if (this.#reloaded) return this.#endReloaded()
        const inner = /** @type {BridgeStream} */ (this.#inner)
        /** @type {IteratorResult<StreamChunk, undefined> | 'reloaded'} */
        let result
        try {
          result = await this.#raceReload(inner.next())
        } catch (error) {
          if (this.#reloaded) return this.#endReloaded()
          await this.#untilAborted(this.#onFailure(error))
          continue
        }
        if (result === 'reloaded' || this.#reloaded) return this.#endReloaded()
        if (result.done === true) {
          await this.#end()
          return DONE
        }
        const chunk = result.value
        if (chunk.type === 'finish' && !this.#emitted) {
          // 回合收尾而一块内容都没有：空回答（可重试），关掉原生。
          await inner.return()
          await this.#untilAborted(this.#onFailure(new BridgeError('forge-claude 的原生回合收尾了，但一块内容都没有交出', DSH_CODES.EMPTY_RESPONSE)))
          continue
        }
        return { done: false, value: this.#observe(chunk) }
      }
    } catch (error) {
      await this.#end()
      if (this.#reloaded) return this.#endReloaded()
      throw error
    }
  }

  /** @returns {Promise<IteratorResult<StreamChunk, undefined>>} */
  async return() {
    if (!this.#done) {
      const inner = this.#inner
      if (inner !== null) await inner.return().catch(() => DONE)
      await this.#end()
    }
    return DONE
  }

  /** @param {unknown} error @returns {Promise<IteratorResult<StreamChunk, undefined>>} */
  async throw(error) {
    await this.return()
    throw error
  }

  // ── 开始 ──

  async #begin() {
    const adapter = this.#adapter
    if (this.#signal?.aborted) throw new BridgeError('请求已取消', 'ABORTED', { cause: this.#signal.reason })
    if (adapter.disposed) throw adapter.reloadError()
    await adapter.usable()
    this.#pool = await adapter.poolNow()
    const model = String(this.#request?.model ?? '')
    const purpose = this.#request?.purpose
    if (this.#signal?.aborted) throw new BridgeError('请求已取消', 'ABORTED', { cause: this.#signal.reason })
    try {
      // 不和取消信号赛跑：拿到的绑定由 #end 放掉。
      this.#binding = await this.#pool.acquire({ model, ...(typeof purpose === 'string' && purpose !== '' ? { purpose } : {}), ...(typeof this.#request?.sessionId === 'string' ? { sessionId: this.#request.sessionId } : {}) })
    } catch (error) {
      throw await adapter.selectionFailure(error)
    }
    await this.#attempt()
  }

  /** 在绑定此刻的号上起一次尝试（主路径或一次性）。起不来按出内容之前的失败处置（额度可以换号）。 */
  async #attempt() {
    if (++this.#attempts > MAX_ATTEMPTS) throw new BridgeError('forge-claude 一次请求里换号重建超过 ' + MAX_ATTEMPTS + ' 次', DSH_CODES.UNKNOWN)
    if (this.#adapter.disposed) throw this.#adapter.reloadError()
    this.#finishWhy = null
    this.#texts = []
    this.#callIds = []
    try {
      this.#inner = this.oneShot ? await this.#oneShotAttempt() : await this.#mainAttempt()
    } catch (error) {
      this.#inner = null
      await this.#onFailure(error)
    }
  }

  /** 交给流的选项：首块前 commit；只有「失败」那种结束先不放选号（号池还要看这个绑定），由 #onFailure 处置完再放。 @returns {Omit<BridgeStreamOptions, 'stallMs' | 'cleanupStepMs' | 'logger'>} */
  #streamOptions() {
    const binding = /** @type {{ bindingId: string }} */ (this.#binding)
    const pool = /** @type {RuntimePool} */ (this.#pool)
    return {
      ...(this.#signal === undefined ? {} : { signal: this.#signal }),
      commit: async () => {
        // 重载之后绑定已经放掉：不再 commit，这一块也不交出（流以 TRANSPORT 结束）。
        if (this.#reloaded) throw this.#adapter.reloadError()
        this.#committed = true
        await pool.commit(binding.bindingId)
      },
      release: async () => {
        if (this.#finishWhy === 'failed') return
        await this.#release()
      },
      onFinish: (why) => { this.#finishWhy = why },
    }
  }

  /** @returns {Promise<BridgeStream>} */
  async #mainAttempt() {
    const adapter = this.#adapter
    const registry = adapter.registry
    const request = this.#request
    const pool = /** @type {RuntimePool} */ (this.#pool)
    const accountId = /** @type {{ accountId: string }} */ (this.#binding).accountId
    const sessionId = String(request.sessionId)
    const model = String(request.model)
    const effort = typeof request.reasoningEffort === 'string' && request.reasoningEffort !== '' ? request.reasoningEffort : undefined
    /** @type {DshMessage[]} */
    const messages = Array.isArray(request.messages) ? request.messages : []
    const session = await registry.begin(sessionId, adapter.route)
    this.#session = session
    const plan = reconcile(session.ledger, session.state, { messages, tools: Array.isArray(request.tools) ? request.tools : undefined, model, effort, accountId })
    const onQuota = (/** @type {unknown} */ info) => { void pool.reportRateLimit(accountId, info).catch((error) => adapter.warn('额度事件交给号池时出错', error)) }
    if (plan.kind === 'rebuild') {
      if (plan.start === 'unknown') throw new BridgeError('forge-claude：' + plan.failure.message, DSH_CODES.UNKNOWN)
      // 先关旧原生（名额当场放出），再占名额起新的。
      void registry.close(session, 'rebuild:' + plan.reason)
      const slot = await registry.reserve({ kind: 'main', sessionId, ...(this.#signal === undefined ? {} : { signal: this.#signal }) })
      // 排着等名额时插件重载了：dispose 收掉在途的流时放出的名额会先叫醒排着的（closeAll 随后才拒），这时不再起原生（H2 看到）。
      if (adapter.disposed) {
        slot.release()
        throw adapter.reloadError()
      }
      /** @type {NativeSession} */
      let native
      try {
        const launch = await pool.launch(accountId)
        /** @type {OpenAccount} */
        const account = { accountId, configDir: launch.configDir, auth: launch.auth }
        /** @type {Item[]} */
        const prompt = plan.tail.flatMap((message) => toItems(message))
        native = await adapter.driver.open({
          account, model, ...(effort === undefined ? {} : { effort }), system: plan.system, tools: toolSpecs(request.tools), seed: toSeed(plan.seed),
          start: plan.start === 'prompt' ? { prompt } : { resumeAtResults: true },
          ...(this.#signal === undefined ? {} : { signal: this.#signal }),
        })
      } catch (error) {
        slot.release()
        throw error
      }
      const startKind = /** @type {{ startKind?: unknown }} */ (native).startKind
      // attach 拒绝时自己关掉新原生、放掉名额；账本只在新原生真挂上了流之后才换（取消了的，attach 当场关掉新原生）。
      const stream = registry.attach(session, {
        native, slot, binding: { provider: adapter.provider, accountId, model },
        rebuild: { reason: plan.reason + (typeof startKind === 'string' ? '/' + startKind : '') },
        pump: { onQuota, ...(native.forceKill === undefined ? {} : { forceKill: native.forceKill }) },
        stream: this.#streamOptions(),
      })
      if (session.stream === stream) session.ledger = plan.ledger
      return stream
    }
    const native = /** @type {NativeSession} */ (session.native)
    const stream = registry.attach(session, { stream: this.#streamOptions() })
    // 挂流时 signal 已中止：交回的流不挂信箱，它的 next() 以 ABORTED 结束；这一步不交给原生，账本也不前进。
    if (session.stream !== stream) return stream
    session.ledger = plan.ledger
    try {
      if (plan.kind === 'continue') {
        // 结果后面的 system/user 先于结果投递（挂起中的插话，驱动用 priority 'next'）。
        const items = plan.inputs.flatMap((message) => toItems(message))
        if (items.length > 0) await native.push(items)
        for (const message of plan.results) {
          const result = resultText(message)
          if (result === null) throw new BridgeError('工具结果缺少 toolCallId', DSH_CODES.UNSUPPORTED_CONTENT)
          await native.answer(result.callId, { text: result.text, isError: result.isError })
        }
      } else {
        // 回合开头 DSH 的多条 system/user 合成一条推。
        await native.push(plan.inputs.flatMap((message) => toItems(message)))
      }
    } catch (error) {
      await stream.return()
      if (error instanceof BridgeError) throw error
      throw new BridgeError('forge-claude 把这一步交给原生时出错（' + messageOf(error) + '）', DSH_CODES.STREAM_CLOSED, { cause: error })
    }
    return stream
  }

  /** 一次性路径（MB §2.6）：一次性名额、临时进程、自己的泵与流；临时进程关掉之后才放名额。 @returns {Promise<BridgeStream>} */
  async #oneShotAttempt() {
    const adapter = this.#adapter
    const request = this.#request
    const pool = /** @type {RuntimePool} */ (this.#pool)
    const accountId = /** @type {{ accountId: string }} */ (this.#binding).accountId
    const sessionId = typeof request.sessionId === 'string' && request.sessionId !== '' ? request.sessionId : undefined
    const purpose = typeof request.purpose === 'string' && request.purpose !== '' ? request.purpose : undefined
    const effort = typeof request.reasoningEffort === 'string' && request.reasoningEffort !== '' ? request.reasoningEffort : undefined
    const maxTokens = Number.isSafeInteger(request.maxTokens) && request.maxTokens > 0 ? /** @type {number} */ (request.maxTokens) : undefined
    const slot = await adapter.registry.reserve({
      kind: 'one-shot', ...(sessionId === undefined ? {} : { sessionId }), ...(purpose === undefined ? {} : { purpose }),
      ...(this.#signal === undefined ? {} : { signal: this.#signal }),
    })
    // 同主路径：排着等名额时插件重载了，不再起临时进程。
    if (adapter.disposed) {
      slot.release()
      throw adapter.reloadError()
    }
    /** @type {NativeSession} */
    let native
    try {
      const launch = await pool.launch(accountId)
      const text = oneShotText({ ...(typeof request.system === 'string' ? { system: request.system } : {}), messages: Array.isArray(request.messages) ? request.messages : [] })
      native = await adapter.driver.oneShot({
        account: { accountId, configDir: launch.configDir, auth: launch.auth }, model: String(request.model),
        ...(effort === undefined ? {} : { effort }), system: text.system, prompt: text.prompt, ...(maxTokens === undefined ? {} : { maxTokens }),
        ...(this.#signal === undefined ? {} : { signal: this.#signal }),
      })
    } catch (error) {
      slot.release()
      throw error
    }
    const onQuota = (/** @type {unknown} */ info) => { void pool.reportRateLimit(accountId, info).catch((error) => adapter.warn('额度事件交给号池时出错', error)) }
    // 泵在构造时就开始读：同一拍里挂上流。
    const pump = new Pump(native, {
      onQuota, ...(native.forceKill === undefined ? {} : { forceKill: native.forceKill }),
      ...(adapter.cleanupStepMs === undefined ? {} : { cleanupStepMs: adapter.cleanupStepMs }),
      ...(adapter.logger === undefined ? {} : { logger: adapter.logger }),
    })
    /** @type {Promise<void> | null} */
    let closing = null
    const close = () => {
      closing ??= pump.kill('one-shot-closed').catch((error) => adapter.warn('一次性调用关临时进程时出错', error)).finally(() => slot.release())
      return closing
    }
    this.#closeOneShot = close
    const options = this.#streamOptions()
    return bridgeStream(pump, {
      ...options,
      ...(adapter.stallMs === undefined ? {} : { stallMs: adapter.stallMs }),
      ...(adapter.cleanupStepMs === undefined ? {} : { cleanupStepMs: adapter.cleanupStepMs }),
      ...(adapter.logger === undefined ? {} : { logger: adapter.logger }),
      // 流一结束（不论怎样结束、读的一方还在不在）就关临时进程、放名额。
      onFinish: (why) => {
        options.onFinish?.(why)
        void Promise.resolve().then(close)
      },
    })
  }

  // ── 交出 ──

  /** @param {StreamChunk} chunk @returns {StreamChunk} */
  #observe(chunk) {
    if (chunk.type === 'block-end') {
      this.#emitted = true
      if (chunk.block.type === 'text') this.#texts.push(chunk.block.text)
      else if (chunk.block.type === 'tool-call') this.#callIds.push(chunk.block.id)
      return chunk
    }
    if (chunk.type === 'block-start' || chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') {
      this.#emitted = true
      return chunk
    }
    if (chunk.type !== 'finish') return chunk
    this.#finishGiven = true
    const session = this.#session
    if (session !== null && session.ledger !== null) {
      session.ledger = withPlaceholder(session.ledger, { nonce: this.#nonce, callIds: this.#callIds, text: this.#texts.join('') })
    }
    return { ...chunk, replayState: { response: { nonce: this.#nonce } } }
  }

  // ── 失败 ──

  /**
   * 一次尝试失败了（流抛出、或起不来）。出内容之前的额度用尽交号池：switch 就换号再起一次尝试（这里返回，next 接着读新的流）；
   * 别的照上面文件开头的规矩处置后抛出。
   * @param {unknown} error
   */
  async #onFailure(error) {
    const adapter = this.#adapter
    const pool = this.#pool
    const binding = this.#binding
    const code = codeOf(error)
    if (pool === null || binding === null || code === 'ABORTED' || code === 'TRANSPORT' && adapter.disposed) {
      await this.#release()
      throw asDshError(error, '处理请求')
    }
    const scope = /** @type {{ scope?: unknown }} */ (error)?.scope
    const after = /** @type {{ failure?: { providerRetryAfterMs?: unknown } }} */ (error)?.failure?.providerRetryAfterMs
    const failure = toRuntimeFailure({ code, scope, retryAfterMs: after })
    const action = poolAction(failure)
    if (action === 'auth-lost') await adapter.note(() => pool.reportAuthLost(binding.accountId, failure.message), '标出登录失效')
    if (this.#committed) {
      await adapter.note(() => pool.failAfterOutput(binding.bindingId, failure), '记出内容之后的失败')
      await this.#release()
      throw asDshError(error, '处理请求')
    }
    if (action !== 'quota') {
      await this.#release()
      throw asDshError(error, '处理请求')
    }
    /** @type {Awaited<ReturnType<RuntimePool['failBeforeOutput']>>} */
    let decision
    try {
      decision = await pool.failBeforeOutput(binding.bindingId, failure)
    } catch (poolError) {
      await this.#release()
      throw new BridgeError('forge-claude：号池记额度用尽时出错（' + messageOf(poolError) + '）', DSH_CODES.UNKNOWN, { cause: poolError })
    }
    if (decision.action === 'switch') {
      binding.accountId = decision.accountId
      await this.#closeAttempt()
      await this.#attempt()
      return
    }
    await this.#release()
    throw await adapter.quotaFailure(decision, messageOf(error))
  }

  /** 换号前收掉这一次尝试：一次性路径关临时进程、放名额。 */
  async #closeAttempt() {
    const close = this.#closeOneShot
    this.#closeOneShot = null
    if (close !== null) await close()
  }

  // ── 收尾 ──

  /** 放掉选号（只一次）。 */
  async #release() {
    if (this.#released || this.#binding === null || this.#pool === null) return
    this.#released = true
    const { bindingId } = this.#binding
    const pool = this.#pool
    await this.#adapter.note(() => pool.release(bindingId), '放掉选号')
  }

  /** 这次 stream() 结束了：放选号、关一次性的临时进程，不再挂在适配器上。 */
  async #end() {
    if (this.#done) return
    this.#done = true
    this.#adapter.runs.delete(this)
    await this.#release()
    await this.#closeAttempt()
  }

  /**
   * 起尝试的那一段（选号、起原生；换号重建）和取消信号赛跑（DSH 按停只看 signal，而 driver.open 可能要等到初始化时限）。信号先到就当场抛
   * ABORTED；还在起的那一次照常走完（驱动在推第一条之前查 signal、会话表不收已取消的新原生），之后由 #collectLate 收掉，它的失败接住不交。
   * @param {Promise<void>} promise
   */
  async #untilAborted(promise) {
    const signal = this.#signal
    if (signal === undefined) return promise
    /** @type {() => void} */
    let onAbort = () => {}
    const aborted = new Promise((resolve) => {
      onAbort = () => resolve(ABORTED_FIRST)
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      if ((await Promise.race([promise, aborted])) !== ABORTED_FIRST) return
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
    void promise.then(() => this.#collectLate(), () => this.#collectLate()).catch((error) => this.#adapter.warn('收掉按停之后才起好的尝试时出错', error))
    throw new BridgeError('请求已取消', 'ABORTED', { cause: signal.reason })
  }

  /** 按停之后才起好的尝试：流收掉，放选号（按停那一刻还没选到的这时才放），一次性路径关临时进程、放名额。 */
  async #collectLate() {
    const inner = this.#inner
    if (inner !== null) await inner.return().catch(() => DONE)
    await this.#release()
    await this.#closeAttempt()
  }

  /** @template T @param {Promise<T>} promise @returns {Promise<T | 'reloaded'>} */
  #raceReload(promise) {
    if (this.#reloaded) {
      // 不读它的结果也要接住，免得成为未处理的 rejection（DSH 会因此退出整个进程）。
      promise.catch(() => {})
      return Promise.resolve('reloaded')
    }
    return Promise.race([promise, new Promise((resolve) => { this.#wakeReload = () => resolve('reloaded') })]).finally(() => { this.#wakeReload = null })
  }

  /** 插件重载（G38）：停在 next() 上的那一次当场以 TRANSPORT 落定；流收掉（关原生由会话表的 closeAll）。 */
  reload() {
    if (this.#reloaded) return
    this.#reloaded = true
    this.#wakeReload?.()
    const inner = this.#inner
    if (inner !== null) void inner.return().catch(() => DONE)
    void this.#end()
  }

  /** 重载之后：第一次 next() 抛 TRANSPORT，之后一律 done；已经交出 finish 的，一律 done。 @returns {Promise<IteratorResult<StreamChunk, undefined>>} */
  async #endReloaded() {
    await this.#end()
    // 重载那一刻还没起好的尝试（#begin、换号重建还在等）随后才挂上：收掉它的流，一次性路径关临时进程、放名额（#end 那时没有可关的）。
    const inner = this.#inner
    if (inner !== null) await inner.return().catch(() => DONE)
    await this.#closeAttempt()
    if (this.#reloadReported || this.#finishGiven) return DONE
    this.#reloadReported = true
    throw this.#adapter.reloadError()
  }

  #reloadReported = false
}

/** DSH 的 LlmAdapter：见文件开头。 */
export class BridgeAdapter {
  /** @type {BridgeAdapterOptions} */
  #options
  /** 在途的 stream()。 @type {Set<BridgeRun>} */
  runs = new Set()
  disposed = false

  /** @param {BridgeAdapterOptions} options */
  constructor(options) {
    if (typeof options?.route !== 'string' || options.route === '') throw new TypeError('BridgeAdapter 要 route')
    // G30：公共部分只写了这一组 traits 的路径；别的取值（AGY 的）没有分支，构造时就拒绝登记。
    const traits = /** @type {Record<string, unknown> | null | undefined} */ (options.driver?.traits)
    if (traits === null || typeof traits !== 'object') throw new TypeError('BridgeAdapter：驱动没有 traits')
    for (const [key, value] of Object.entries(SUPPORTED_TRAITS)) {
      if (traits[key] !== value) throw new TypeError('BridgeAdapter：桥不支持驱动的 traits.' + key + '＝' + String(traits[key]) + '（只支持 ' + String(value) + '，G30）')
    }
    this.#options = options
  }

  get route() { return this.#options.route }
  get provider() { return this.#options.provider }
  get driver() { return this.#options.driver }
  get registry() { return this.#options.registry }
  get stallMs() { return this.#options.stallMs }
  get cleanupStepMs() { return this.#options.cleanupStepMs }
  get logger() { return this.#options.logger }
  newNonce() { return (this.#options.nonce ?? defaultNonce)() }
  /** G23 的读法（见 BridgeAdapterOptions）：读不到、出错都是 null。眼下没有调用方把它交给驱动。 @param {string} sessionId */
  sessionDirectory(sessionId) {
    try {
      const dir = this.#options.sessionDirectory?.(sessionId)
      return typeof dir === 'string' && dir !== '' ? dir : null
    } catch {
      return null
    }
  }
  now() { return (this.#options.now ?? Date.now)() }

  /** @param {string} what @param {unknown} [error] */
  warn(what, error) {
    const text = 'forge-subscription: ' + this.route + '：' + what + (error === undefined ? '' : '（' + messageOf(error) + '）')
    if (this.#options.logger !== undefined) this.#options.logger.warn(text)
    else process.emitWarning(text, { code: 'FORGE_BRIDGE' })
  }

  /** 只记一笔的号池调用：失败写一行日志，不顶替真正的失败。 @param {() => Promise<unknown>} call @param {string} step */
  async note(call, step) {
    try {
      await call()
    } catch (error) {
      this.warn('号池' + step + '时出错', error)
    }
  }

  reloadError() {
    return new BridgeError(this.route + ' 的插件刚重载：这一轮的流在旧实例上结束了，请在新实例上重试', DSH_CODES.TRANSPORT)
  }

  /** 运行时能不能用（G24）；不能用抛 NO_ADAPTER，消息写原因。 */
  async usable() {
    try {
      await this.#options.driver.ready()
    } catch (error) {
      throw new BridgeError(messageOf(error), codeOf(error) === DSH_CODES.UNKNOWN ? 'NO_ADAPTER' : codeOf(error), { cause: error })
    }
  }

  async poolNow() {
    try {
      return await this.#options.pool()
    } catch (error) {
      throw new BridgeError('forge-claude：号池不可用（' + messageOf(error) + '）', DSH_CODES.UNKNOWN, { cause: error })
    }
  }

  /** @returns {Promise<boolean>} */
  async #autoSwitchOn() {
    try {
      return (await this.#options.autoSwitch()) === true
    } catch {
      return false
    }
  }

  /**
   * 出内容之前额度用尽、号池答 throw（G8）：开关关着 → ACCOUNT_QUOTA；开着而没有下一个号 → 120 秒内恢复给带等待的 RATE_LIMIT，否则 ACCOUNT_QUOTA。
   * @param {{ earliestRecoveryMs?: number }} decision @param {string} original 原生的原话
   */
  async quotaFailure(decision, original) {
    if (!(await this.#autoSwitchOn())) {
      return new BridgeError(this.route + ' 当前账号的额度用完了（' + original + '）；「主动换号」关着，不换别的号：在「订阅与余额」里换当前号，或打开「主动换号」', DSH_CODES.ACCOUNT_QUOTA)
    }
    return this.#exhausted(decision.earliestRecoveryMs, original)
  }

  /** 开着而没有可换的号：120 秒内恢复给带等待的 RATE_LIMIT，否则（或不知道何时恢复）ACCOUNT_QUOTA。 @param {unknown} earliest @param {string} original */
  #exhausted(earliest, original) {
    if (typeof earliest === 'number' && Number.isFinite(earliest)) {
      const wait = Math.max(1000, earliest - this.now())
      const text = this.route + ' 的账号额度都用完了，最早 ' + seconds(wait) + ' 秒后恢复（' + original + '）'
      if (wait <= BRIDGE_RETRY_AFTER_CAP_MS) return new BridgeError(text, DSH_CODES.RATE_LIMIT, { providerRetryAfterMs: wait })
      return new BridgeError(text, DSH_CODES.ACCOUNT_QUOTA)
    }
    return new BridgeError(this.route + ' 的账号额度都用完了（' + original + '）', DSH_CODES.ACCOUNT_QUOTA)
  }

  /**
   * 选号失败（号池 acquire 抛的）→ 交给 DSH 的失败。没有当前号 → MISSING_CREDENTIAL（noCurrentAccountError，开关两种情形一样）；
   * 因额度选不出（冷却或新鲜读数用尽）照 quotaFailure 的规矩；停用的模型 UNKNOWN_MODEL；allowlist 不放行 MISSING_CREDENTIAL；别的 UNKNOWN。
   * @param {unknown} error
   */
  async selectionFailure(error) {
    const said = messageOf(error)
    const code = /** @type {{ code?: unknown }} */ (error)?.code
    const details = /** @type {{ details?: any }} */ (error)?.details
    if (code === 'UNKNOWN_MODEL') return new BridgeError(said, 'UNKNOWN_MODEL')
    if (code === 'MODEL_NO_ALLOWED_ACCOUNT') return new BridgeError(said, DSH_CODES.MISSING_CREDENTIAL)
    if (code !== 'POOL_EXHAUSTED') return new BridgeError(this.route + '：号池选号时出错（' + said + '）', DSH_CODES.UNKNOWN, { cause: error })
    if (details?.reason === NO_CURRENT_ACCOUNT) return noCurrentAccountError(this.route)
    /** @type {any[]} */
    const excluded = Array.isArray(details?.excluded) ? details.excluded : []
    /** @type {any[]} */
    const cooling = Array.isArray(details?.cooling) ? details.cooling : []
    const quota = excluded.some((entry) => String(entry?.reason ?? '').startsWith(EXCLUSION.exhausted)) || cooling.some((entry) => entry?.reason === FAILURE.QUOTA_EXCEEDED)
    if (!quota) return new BridgeError(this.route + ' 没有可用的账号（' + said + '）', DSH_CODES.UNKNOWN)
    if (!(await this.#autoSwitchOn())) {
      return new BridgeError(this.route + ' 当前账号的额度用完了（' + said + '）；「主动换号」关着，不换别的号：在「订阅与余额」里换当前号，或打开「主动换号」', DSH_CODES.ACCOUNT_QUOTA)
    }
    return this.#exhausted(Number(details?.earliestRecoveryMs), said)
  }

  /** G13 的目录（并集，未过滤）。 */
  async #catalog() {
    return catalogModels(await this.#options.catalog(), this.#options.efforts)
  }

  // ── DSH 调的方法 ──

  /** @param {string} provider */
  providerInfo(provider) {
    return { id: provider, name: routeDisplayName(this.route) }
  }

  /** @param {string} _provider */
  providerRetryPolicy(_provider) {
    return BRIDGE_RETRY_POLICY
  }

  /** @param {string} _provider @param {string} _model */
  imageRequestPricing(_provider, _model) {
    return undefined
  }

  /** 只声明文字输入，DSH 不会把图片交过来；保持归一后的尺寸（同 Kimi）。 @param {string} _provider @param {string} _model @param {{ width: number, height: number, bytes: number }} image */
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
  }

  /**
   * 选择器里能选的模型（G13）：目录里带版本的 id ∩ 号池此刻放行的。运行时载不到（G24）、已收尾、目录读不到都是空的。
   * @param {string} provider
   */
  async listModels(provider) {
    if (this.disposed) return []
    try {
      await this.#options.driver.ready()
    } catch {
      return []
    }
    /** @type {CatalogModel[]} */
    let models
    try {
      models = await this.#catalog()
    } catch (error) {
      this.warn('读模型目录时出错', error)
      return []
    }
    if (models.length === 0) return []
    const pool = await this.poolNow()
    const allowed = new Set(await pool.usableModels(models.map((model) => model.id)))
    return models.filter((model) => allowed.has(model.id)).map((model) => ({ provider, id: model.id, name: model.name, inputModalities: [...INPUT_MODALITIES] }))
  }

  /**
   * 一个模型的信息：窗口（缺省 200000，可按模型覆盖）、inputModalities、档位；不声明 defaultMaxTokens（E5-2）。DSH 每一步都调它：等目录时
   * 按停当场以 ABORTED 结束（目录的现读由服务层合并、读不到时在缓存时限内不再现读）。
   * @param {string} provider @param {string} model @param {AbortSignal} [signal]
   */
  async resolveModel(provider, model, signal) {
    if (this.disposed) throw new BridgeError(this.route + ' 路由已经卸载', 'NO_ADAPTER')
    const stop = signal instanceof AbortSignal ? signal : undefined
    await this.usable()
    /** @type {CatalogModel | undefined} */
    let entry
    try {
      entry = (await raceSignal(this.#catalog(), stop)).find((item) => item.id === model)
    } catch (error) {
      if (stop?.aborted) throw asDshError(error, '读模型目录')
      this.warn('读模型目录时出错', error)
    }
    const windows = this.#options.contextWindows ?? {}
    const contextWindow = Object.prototype.hasOwnProperty.call(windows, model) ? /** @type {number} */ (windows[model]) : this.#options.contextWindow ?? DEFAULT_CONTEXT_WINDOW
    const efforts = entry?.efforts ?? []
    return {
      provider, id: model, name: entry?.name ?? model, inputModalities: [...INPUT_MODALITIES], context: { contextWindow },
      ...(efforts.length === 0 ? {} : { reasoning: { efforts: efforts.map((id) => ({ id, name: id })) } }),
    }
  }

  /** @param {string} provider @param {string} model @param {AbortSignal} [signal] */
  async prepareCall(provider, model, signal) {
    return { model: await this.resolveModel(provider, model, signal), stream: (/** @type {any} */ request) => this.stream(request) }
  }

  /** @param {any} request DSH 的 GenerateOptions @returns {AsyncIterableIterator<StreamChunk>} */
  stream(request) {
    const run = new BridgeRun(this, request)
    if (!this.disposed) this.runs.add(run)
    return run
  }

  /**
   * 插件收尾（G38）：本对象所有在途的流以 TRANSPORT 结束，之后不再交出任何东西；新来的 stream() 抛 TRANSPORT。关原生由插件入口随后调
   * registry.closeAll('reload')。
   */
  dispose() {
    this.disposed = true
    for (const run of [...this.runs]) run.reload()
    this.runs.clear()
  }
}
