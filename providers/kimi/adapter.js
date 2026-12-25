// @ts-check
// providers/kimi/adapter：forge-kimi 交给 DSH 的模型适配器（kimi-key-route-plan 3.3–3.7、4.5）。一个普通对象，带 DSH 调用的八个方法，同 Grok、
// ChatGPT 的适配器；不 import 任何 DSH 包（DSH 认错误对象上不可改的自有 code 与 failure，见 ../responses/errors.js）。
//
// 请求由内层发出（端口 KimiInner；真的是 dsh-pi.js：DSH 自带的 pi 适配器，一个号池一个、复用）。本文件不写、不传、不设任何请求头或客户端标识
// （主人 2026-12-05：「上报dsh自己的名字」），交给内层的 options 就是 DSH 交来的那个对象（回放状态原样，不碰）。
//
// 一次 stream()：
//   - 从 Kimi 的 key 池选号（pool.acquire：不交会话，每个请求都从池的当前 key 起步），每次尝试从 DSH 凭据库现取 key（pool.resolveKey），
//     inner.attempt(key, observe).stream(options) 发出。
//   - 出内容之前：usage 块先扣下；第一个既不是 usage 也不是 finish 的块到了才算出了内容——先 commit，再照原顺序交出扣下的。
//     以 finish{error} 结束时读 DSH 交来的 failure（原文，0.3 起还有状态码与 retry-after），没带的用旁观到的，认出是哪一类（failures.js）：
//       明确的额度用尽 → 交给号池。号池答 switch（这家开着自动切换、池里有下一把）就在同一次 stream() 里换那一把重发（重发前先看 signal），
//         扣下的 usage 与那块 finish 丢掉，DSH 看不见；答 throw 就抛 quotaFailure（关着：ACCOUNT_QUOTA；开着而没有下一把：120 秒内恢复给带
//         等待的 RATE_LIMIT，否则 ACCOUNT_QUOTA；消息照带上游原文）。
//       key 被拒（401）→ 记进号池（冷却一小时）并标出这把 key 要更换；这一次不换，交来的两块原样交出。
//       别的（限并发、上游忙、不认客户端、服务端、断流……）→ 不碰号池，交来的两块原样交出。0.3 的 failure 带着 providerRetryAfterMs：
//         120 秒以内 DSH 照它等了再重试，更长的 DSH 当场放弃（0.2.3-alpha.2 不带，DSH 用自己的退避）。
//     主人 2026-12-05：「换号一直都是明确额度错误」——只有明确的额度用尽能让这一次请求用上别的 key。
//   - 出内容之后：从不重发。以 finish{error} 结束时，额度用尽、key 被拒才记进号池（开着自动切换时号池换当前 key），块原样交出。
//   - 内层抛出的（空闲看门狗的 TIMEOUT、ABORTED、坏工具参数的 INVALID_TOOL_ARGUMENTS、内层的拒绝码）原样抛出同一个对象，不告诉号池；
//     能重试的由 DSH 重试，还是用池的当前 key。
//   - 交给 DSH 的块就是内层交来的那些对象本身：不包、不改、不挂属性。
//   - 每一种退出都在 finally 里放掉选号；for await 正常走完、break、return、抛出都经内层包装迭代器的 next / return，内层的上下文跟着关。
// 号池的调用失败：决定这一次怎样走的（选号、出内容前额度用尽交给号池、commit）抛 UNKNOWN，消息写明哪一步；只是记一笔的（key 被拒与取不到的
// 冷却、标出被拒的 key、出内容后的失败、放掉选号）写一行日志，DSH 照样拿到真正的失败。
// 内层由插件入口在加载时开始载入（dsh-pi.js 的 loadDshPi）；载不到或自查不过时这条路由照样登记，但不列模型，stream 与 resolveModel 抛 NO_ADAPTER，
// 消息写原因（主人：「查不到就是查不到」）。
// 这一整套流程按「家」给参数（createKeyRouteAdapter，models-page-plan 2.1）：forge-kimi（createKimiAdapter 是薄壳）与 forge-opencode 共用，
// 家与家不同的只有名字、文案里的称呼、失败怎样认（types/kimi-route.d.ts 的 KeyRouteFamily）。上面写 Kimi 的地方对 OpenCode 同样成立。
import { ResponsesWireError } from '../responses/errors.js'
import { routeDisplayName } from '../../core/ids.js'
import { EXCLUSION, FAILURE, NEXT_KEY_BLOCKED, NO_CURRENT_ACCOUNT, ROTATION } from '../../core/selection.js'
import { RETRY_AFTER_CAP_MS, RETRY_POLICY } from '../retry-policy.js'
import { describeRefusals } from './dsh-pi.js'
import { KIMI_FAMILY } from './family.js'
import { effortsOf } from '../../core/models.js'

/** @import { KeyRouteFamily, KimiInnerState, InnerChunk, InnerFailure, Observed, ModelInfo } from '../../types/kimi-route.js' */
/** @import { KeyPool, KeyFailure } from '../../types/state.js' */

/** forge-kimi 的路由名（core/ids 的 POOLS.kimi.key）；选择器里的名字另由 routeDisplayName 给（也是 forge-kimi）。 */
export const KIMI_ROUTE = KIMI_FAMILY.route

/** key 池路由抛给 DSH 的失败：码与 failure 都是不可改的自有属性（同 ChatGPT 的 ChatgptWireError）。 */
export class KeyRouteError extends ResponsesWireError {}
/** forge-kimi 抛的那一种。 */
export class KimiRouteError extends KeyRouteError {}

const INPUT_MODALITIES = Object.freeze(['text'])

/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error))

/** @param {any} options @returns {AbortSignal | undefined} */
const signalOf = (options) => (options?.signal instanceof AbortSignal ? options.signal : undefined)

/** 还要等多少秒（给人看，向上取整）。 @param {number} ms */
const seconds = (ms) => Math.ceil(ms / 1000)

/**
 * @typedef {{ action: 'throw', code: string, earliestRecoveryMs?: number }} ThrowDecision
 * @typedef {{ warn: (...args: unknown[]) => void }} Logger
 */

/**
 * 插件入口给 describe() 告警的那一句（4.5）：还没载完是「forge-kimi 载入中」；不可用写原因；可用时把载入自查的告警（3.8 第 3b、4 条）与内层的
 * 拒绝计数（dsh-pi.js 的 describeRefusals）合成一句；都没有回 null。
 * @param {KeyRouteFamily} family @param {KimiInnerState | null} state 载入的结果（还没兑现是 null）
 * @returns {string | null}
 */
export function keyRouteWarning(family, state) {
  if (state === null) return family.route + ' 载入中'
  if (!state.ok) return family.route + ' 不可用：' + state.reason
  const parts = [...state.warnings]
  const refused = describeRefusals(state.stats(), family.route)
  if (refused !== null) parts.push(refused)
  return parts.length === 0 ? null : parts.join('；')
}
/** @param {KimiInnerState | null} state */
export const kimiStatus = (state) => keyRouteWarning(KIMI_FAMILY, state)

/**
 * 这条路由此刻的状态，进盘点里这一家的 routeStatus（契约 §1）：面板在它的页写「forge-kimi 不可用：<原因>」。
 * 载入中不是出错；自查的告警、内层的拒绝计数不算不可用（它们进 describe() 的告警，见 keyRouteWarning）。
 * @param {KeyRouteFamily} family @param {KimiInnerState | null} state
 * @returns {{ route: string, state: 'loading' | 'available' } | { route: string, state: 'unavailable', reason: string }}
 */
export function keyRouteState(family, state) {
  if (state === null) return { route: family.route, state: 'loading' }
  if (!state.ok) return { route: family.route, state: 'unavailable', reason: state.reason }
  return { route: family.route, state: 'available' }
}
/** @param {KimiInnerState | null} state */
export const kimiRouteStatus = (state) => keyRouteState(KIMI_FAMILY, state)

/**
 * 宿主 GET /models（服务的 models()）里 Kimi 一栏的目录（3.7）：内层可用时就是内层的目录（不按号池过滤：停用的模型也列着，好启用回来）；
 * 不可用时是 { error: 「forge-kimi 不可用：…」}，那一栏是查不到（state 'unknown'，reason 就是这一句）。OpenCode 的另见 ../opencode/catalog.js。
 * @param {KimiInnerState} state
 * @returns {Promise<{ models: import('../../core/models.js').RawModel[] } | { error: string }>}
 */
export async function kimiCatalog(state) {
  if (!state.ok) return { error: 'forge-kimi 不可用：' + state.reason }
  try {
    const models = await state.inner.listModels(KIMI_ROUTE)
    // 上限、收不收温度来自模型表，推理档位问 DSH 的适配器；内层没给（假内层）或读不到就不写，不编
    const known = new Map((state.inner.describeModels?.() ?? []).map((model) => [model.id, model]))
    return { models: await Promise.all(models.map(async (model) => {
      const row = { id: model.id, label: typeof model.name === 'string' && model.name !== '' ? model.name : model.id }
      const facts = known.get(model.id)
      if (facts === undefined) return row
      const info = await state.inner.resolveModel(KIMI_ROUTE, model.id).catch(() => null)
      return { ...row, contextWindow: facts.contextWindow, maxOutput: facts.maxOutput, supportsTemperature: facts.supportsTemperature, ...(info === null ? {} : effortsOf(info)) }
    })) }
  } catch (error) {
    return { error: 'forge-kimi 的模型目录读不到（' + messageOf(error) + '）' }
  }
}

/**
 * 人手动加的 Kimi 模型：照目录里那个模型的样子拼好交给内层，之后列得出、解析得出、发得出。Kimi 没有匿名的线上清单可对，
 * 填错的 id 由上游报不认识。窗口必须是人填的（接口就要求）：设置里没有窗口的那一条不拼，照抄别的模型的窗口会让 DSH 按假窗口算压缩。
 * @param {{ inner: () => Promise<KimiInnerState>, locals: () => ReadonlyArray<{ id: string, contextWindow?: number }> }} options locals：每次现读
 */
export function createKimiLocals({ inner, locals }) {
  /** 照此刻的设置换掉内层多出来的那几条；回模型表变了没有。从不抛。 */
  const sync = async () => {
    try {
      const state = await inner()
      if (!state.ok || state.inner.cloneModel === undefined) return false
      const extra = locals().flatMap((entry) => (entry.contextWindow === undefined ? [] : state.inner.cloneModel?.(entry.id, { contextWindow: entry.contextWindow }) ?? []))
      return state.inner.setExtraModels?.(extra) ?? false
    } catch {
      return false
    }
  }
  return {
    settingsChanged: sync,
    /** 解析或发一个模型之前（刚启动、设置才打开）。 @param {string} model */
    ensure: async (model) => { if (locals().some((entry) => entry.id === model)) await sync() },
  }
}

/** forge-kimi 的适配器。参数见 createKeyRouteAdapter。 @param {KeyRouteAdapterOptions} options */
export const createKimiAdapter = (options) => createKeyRouteAdapter(KIMI_FAMILY, { RouteError: KimiRouteError, ...options })

/**
 * @typedef {{
 *   pool: KeyPool,
 *   inner: () => Promise<KimiInnerState>,
 *   retryPolicy?: typeof RETRY_POLICY,
 *   now?: () => number,
 *   logger?: Logger,
 *   RouteError?: typeof KeyRouteError,
 *   offered?: (ids: string[]) => Iterable<string>,
 *   ensureModel?: (model: string) => Promise<void>,
 * }} KeyRouteAdapterOptions
 *   pool：Kimi 的 key 池（插件入口给的是等服务就绪再转给 keyPools.kimi 的那一层）；inner：内层的载入结果（插件加载时开始的那一个 promise）；
 *   retryPolicy：交给 DSH 的重试策略（缺省是 providers/retry-policy.js 的那一份）；now：时钟；logger：只记一笔的号池调用失败时写日志；
 *   RouteError：抛给 DSH 的错误类；offered：选择器里再筛一道（只看已经在手的，不等联网；不给是全列）；ensureModel：解析或发一个模型之前
 *   先等它就位（opencode 里人自己加的模型要线上清单才拼得出来；不给是不等）。
 */

/**
 * 一条 key 池路由交给 DSH 的适配器。
 * @param {KeyRouteFamily} family @param {KeyRouteAdapterOptions} options
 */
export function createKeyRouteAdapter(family, options) {
  const { pool } = options
  const { route, name } = family
  const { ensureModel } = options
  const RouteError = options.RouteError ?? KeyRouteError
  /** 交给号池的话（本模块自己的，不带上游原文）。 */
  const KEY_REJECTED = name + '：key 被拒（HTTP 401）'
  /** @type {KeyFailure} */
  const KEY_MISSING = Object.freeze({ code: FAILURE.MISSING_CREDENTIAL, message: name + '：取不到当前 key' })
  /** @param {unknown} reason */
  const aborted = (reason) => new RouteError('请求已取消', 'ABORTED', reason === undefined ? {} : { cause: reason })
  /** 内层从哪来；卸载时丢掉。 @type {(() => Promise<KimiInnerState>) | null} */
  let source = options.inner
  const retryPolicy = options.retryPolicy ?? RETRY_POLICY
  const now = options.now ?? Date.now
  const pickerName = routeDisplayName(route)
  let disposed = false

  /** 只记一笔的号池调用失败：写日志，不吞，也不顶替真正的失败。 @param {unknown} error @param {string} step */
  const report = (error, step) => {
    const text = route + '：号池' + step + '时出错（' + messageOf(error) + '）'
    if (options.logger !== undefined) options.logger.warn('forge-subscription: ' + text)
    else process.emitWarning(text, { code: family.poolWarningCode })
  }

  /**
   * 决定这一次怎样走的号池调用：失败就抛 UNKNOWN，消息写明哪一步（已经带码的原样抛）。
   * @template T @param {() => Promise<T>} call @param {string} step @returns {Promise<T>}
   */
  async function poolCall(call, step) {
    try {
      return await call()
    } catch (error) {
      if (error instanceof ResponsesWireError) throw error
      throw new RouteError(route + '：号池' + step + '时出错（' + messageOf(error) + '）', 'UNKNOWN', { cause: error })
    }
  }

  /** 只记一笔的号池调用：失败写一行日志。 @param {() => Promise<unknown>} call @param {string} step */
  async function note(call, step) {
    try {
      await call()
    } catch (error) {
      report(error, step)
    }
  }

  /** 内层的载入结果（载入本身出错也是一个不可用的结果，不抛）。 @returns {Promise<KimiInnerState | null>} 已卸载是 null */
  async function settled() {
    if (disposed || source === null) return null
    /** @type {KimiInnerState} */
    let state
    try {
      state = await source()
    } catch (error) {
      state = { ok: false, reason: '载入出错（' + messageOf(error) + '）' }
    }
    return disposed ? null : state
  }

  /** 能用的内层；已卸载、不可用抛 NO_ADAPTER（消息写原因）。 */
  async function usable() {
    const state = await settled()
    if (state === null) throw new RouteError(route + ' 路由已经卸载', 'NO_ADAPTER')
    if (!state.ok) throw new RouteError(route + ' 不可用：' + state.reason, 'NO_ADAPTER')
    return state.inner
  }

  /**
   * 明确的额度用尽、号池答 throw → 交给 DSH 的失败（4.5 quotaFailure；第 7 节第 4 条的缺省）。原文照带。
   * @param {ThrowDecision} decision @param {InnerFailure | undefined} failure
   */
  function quotaFailure(decision, failure) {
    const original = typeof failure?.message === 'string' ? failure.message : ''
    const earliest = decision.earliestRecoveryMs
    if (typeof earliest === 'number' && Number.isFinite(earliest)) {
      const wait = Math.max(1000, earliest - now())
      const text = route + ' 的 key 额度都用完了，最早 ' + seconds(wait) + ' 秒后恢复（' + original + '）'
      if (wait <= RETRY_AFTER_CAP_MS) return new RouteError(text, 'RATE_LIMIT', { providerRetryAfterMs: wait })
      return new RouteError(text, 'ACCOUNT_QUOTA')
    }
    return new RouteError(route + ' 当前 key 额度用完（' + original + '）；「主动换号」关着，不换别的 key：在「订阅与余额」的 ' + name + ' 页换当前 key，或打开「主动换号」', 'ACCOUNT_QUOTA')
  }

  /**
   * 号池选不出 key（POOL_EXHAUSTED）→ 交给 DSH 的失败（4.5 selectionFailure）。原因两处都看：details.cooling（只看被排除的那几把的冷却原因）
   * 与 details.excluded 里新鲜读数显示的用尽（QUOTA_EXHAUSTED:<窗口>，不在冷却表里、没有恢复时刻）。details.rotation 是 'none' 时这一次只按
   * 当前 key 选（关着自动切换，或当前 key 因被拒、取不到在冷却），额度不改成可重试的 RATE_LIMIT，不让 DSH 去撞用尽的 key。
   * details.reason 是 NEXT_KEY_BLOCKED 时：开着、当前 key 只因额度不能用，排在下一把的 key 被拒或取不到，号池不跳过它——照那一把的原因给 AUTH 或 MISSING_CREDENTIAL。
   * @param {any} details @param {string} said 号池的原话
   */
  function exhaustedFailure(details, said) {
    if (details?.reason === NO_CURRENT_ACCOUNT) {
      return new RouteError(route + ' 还没有设为当前的 key：请在「订阅与余额」里选一把点「设为当前」', 'MISSING_CREDENTIAL')
    }
    /** @type {any[]} */
    const excluded = Array.isArray(details?.excluded) ? details.excluded : []
    const blocked = new Set(excluded.map((entry) => String(entry?.accountId ?? '')))
    /** @type {any[]} */
    const coolingList = Array.isArray(details?.cooling) ? details.cooling : []
    const cooling = coolingList.filter((entry) => blocked.has(String(entry?.accountId ?? ''))).map((entry) => String(entry?.reason ?? ''))
    const byReading = excluded.some((entry) => String(entry?.reason ?? '').startsWith(EXCLUSION.exhausted + ':'))
    const quota = byReading || cooling.includes(FAILURE.QUOTA_EXCEEDED)
    const rejected = cooling.includes(FAILURE.AUTH) || cooling.includes(FAILURE.INVALID_CREDENTIAL)
    const missing = cooling.includes(FAILURE.MISSING_CREDENTIAL)
    const onlyCurrent = details?.rotation === ROTATION.none
    const earliest = Number(details?.earliestRecoveryMs)
    const wait = Number.isFinite(earliest) ? Math.max(1000, earliest - now()) : undefined
    const after = wait === undefined ? '' : '，最早 ' + seconds(wait) + ' 秒后恢复'
    const minutes = wait === undefined ? '' : '，' + Math.ceil(wait / 60_000) + ' 分钟内不再用它'
    // 开着、当前 key 只因额度不能用，排在下一把的 key 被拒或取不到（号池不跳过它）：照那一把的原因说，不说「额度都用完了」。
    if (details?.reason === NEXT_KEY_BLOCKED) {
      if (missing) return new RouteError(route + ' 当前 key 额度用完，排在下一把 key 取不到（它可能刚被删掉）' + minutes + '：在「订阅与余额」里重新填那把 key，或等当前 key 的额度恢复', 'MISSING_CREDENTIAL')
      return new RouteError(route + ' 当前 key 额度用完，排在下一把 key 被拒（HTTP 401）' + minutes + '：在「订阅与余额」里换掉那把 key，或等当前 key 的额度恢复', 'AUTH')
    }
    if (quota && onlyCurrent) {
      return new RouteError(route + ' 当前 key 的额度用完了' + after + '；「主动换号」关着，不换别的 key：在「订阅与余额」的 ' + name + ' 页换当前 key，或打开「主动换号」', 'ACCOUNT_QUOTA')
    }
    if (quota) {
      if (wait !== undefined && wait <= RETRY_AFTER_CAP_MS) return new RouteError(route + ' 的 key 额度都用完了' + after, 'RATE_LIMIT', { providerRetryAfterMs: wait })
      return new RouteError(route + ' 的 key 额度都用完了' + after + '：在「订阅与余额」里加一把别的账号的 key，或等额度恢复', 'ACCOUNT_QUOTA')
    }
    if (rejected) return new RouteError(route + ' 的当前 key 被拒（HTTP 401）' + minutes + '：在「订阅与余额」里换掉这把 key，或把别的设为当前', 'AUTH')
    if (missing) return new RouteError(route + ' 取不到当前 key（它可能刚被删掉）' + minutes + '：在「订阅与余额」里重新填这把 key，或把别的设为当前', 'MISSING_CREDENTIAL')
    return new RouteError(route + ' 没有可用的 key（' + said + '）' + after, 'UNKNOWN')
  }

  /** 选号失败 → 交给 DSH 的失败。 @param {any} error */
  function selectionFailure(error) {
    if (error instanceof ResponsesWireError) return error
    const said = messageOf(error)
    switch (error?.code) {
      case 'UNKNOWN_MODEL':
        return new RouteError(said, 'UNKNOWN_MODEL')
      case 'MODEL_NO_ALLOWED_ACCOUNT':
        return new RouteError(said, 'MISSING_CREDENTIAL')
      case 'POOL_EXHAUSTED':
        return exhaustedFailure(error.details, said)
      default:
        return new RouteError(route + '：号池选号时出错（' + said + '）', 'UNKNOWN', { cause: error })
    }
  }

  /**
   * 一次模型调用（4.5 的循环）。见文件头。
   * @param {any} options DSH 的 GenerateOptions（原样交给内层）
   * @returns {AsyncGenerator<InnerChunk, void, undefined>}
   */
  async function* run(options) {
    const signal = signalOf(options)
    const inner = await usable()
    if (signal?.aborted) throw aborted(signal.reason)
    const model = String(options?.model)
    await ensureModel?.(model)
    /** @type {{ bindingId: string, accountId: string }} */
    let binding
    try {
      // 不和取消信号赛跑：拿到的绑定必须由下面的 finally 放掉。
      binding = await pool.acquire({ model, ...(typeof options?.purpose === 'string' ? { purpose: options.purpose } : {}), ...(typeof options?.sessionId === 'string' ? { sessionId: options.sessionId } : {}) })
    } catch (error) {
      throw selectionFailure(error)
    }
    const { bindingId } = binding
    try {
      let accountId = binding.accountId
      for (;;) {
        if (signal?.aborted) throw aborted(signal.reason)
        /** @type {string} */
        let apiKey
        try {
          apiKey = await pool.resolveKey(accountId)
        } catch (error) {
          // 号池的错误里没有 key，也没有引用名；这里也不带它的原话。
          // 只有引用名没有值（MISSING_CREDENTIAL）才记进号池（冷却一小时）；DSH 的凭据服务一时读不到不是这把 key 的事，不记，下一次请求照常用它。
          if (error instanceof Error && /** @type {{ code?: unknown }} */ (error).code === FAILURE.MISSING_CREDENTIAL) {
            await note(() => pool.failBeforeOutput(bindingId, KEY_MISSING), '记取不到 key')
            throw new RouteError(route + '：取不到当前 key（它可能刚被删掉）', 'MISSING_CREDENTIAL')
          }
          throw new RouteError(route + '：DSH 的凭据服务此刻读不到当前 key（不记冷却，下一次请求照常用它）', 'MISSING_CREDENTIAL')
        }
        /** 旁观的 fetch 看到的这一次尝试的回应。 @type {Observed | null} */
        let observed = null
        const attempt = inner.attempt(apiKey, (seen) => { observed = seen })
        /** 出内容之前扣下的 usage 块。 @type {InnerChunk[]} */
        let held = []
        let emitted = false
        /** 号池给的下一把（额度用尽、开着自动切换）。 @type {string | null} */
        let next = null
        for await (const chunk of attempt.stream(options)) {
          if (!emitted) {
            if (chunk.type === 'usage') {
              held.push(chunk)
              continue
            }
            if (chunk.type === 'finish') {
              if (chunk.reason?.kind === 'error') {
                const failure = chunk.reason.failure
                const verdict = family.classify(failure, observed, now())
                const given = family.toKeyFailure(verdict)
                if (verdict.kind === 'quota' && given !== null) {
                  const decision = await poolCall(() => pool.failBeforeOutput(bindingId, given), '记额度用尽')
                  if (decision.action === 'switch') {
                    next = decision.accountId
                    break
                  }
                  throw quotaFailure(decision, failure)
                }
                if (verdict.kind === 'key-rejected' && given !== null) {
                  await note(() => pool.failBeforeOutput(bindingId, given), '记 key 被拒')
                  await note(() => pool.reportAuthLost(accountId, KEY_REJECTED), '标出被拒的 key')
                }
              }
              for (const kept of held) yield kept
              yield chunk
              return
            }
            // 第一个内容块：从此不再换 key、不再重发。
            emitted = true
            await poolCall(() => pool.commit(bindingId), '记开始出内容')
            const kept = held
            held = []
            for (const entry of kept) yield entry
            yield chunk
            continue
          }
          if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
            const verdict = family.classify(chunk.reason.failure, observed, now())
            const given = family.toKeyFailure(verdict)
            if (given !== null) {
              await note(() => pool.failAfterOutput(bindingId, given), '记出内容之后的失败')
              if (verdict.kind === 'key-rejected') await note(() => pool.reportAuthLost(accountId, KEY_REJECTED), '标出被拒的 key')
            }
          }
          yield chunk
        }
        if (next === null) {
          // 内层没交 finish 就结束了：扣下的照样交出（DSH 的适配器总以 finish 结束或抛出，这里只是不丢东西）。
          for (const kept of held) yield kept
          return
        }
        accountId = next
      }
    } finally {
      await note(() => pool.release(bindingId), '放掉选号')
    }
  }

  /** 经内层（在池里那一个实例的目录上下文里）。 @param {string} provider @param {string} model @param {AbortSignal} [signal] @returns {Promise<ModelInfo>} */
  async function resolveModel(provider, model, signal) {
    const inner = await usable()
    await ensureModel?.(model)
    return inner.resolveModel(provider, model, signal)
  }

  return {
    /** @param {string} provider */
    providerInfo(provider) {
      return { id: provider, name: pickerName }
    },
    /** @param {string} _provider */
    providerRetryPolicy(_provider) {
      return retryPolicy
    },
    /** @param {string} _provider @param {string} _model */
    imageRequestPricing(_provider, _model) {
      return undefined
    },
    /** 只声明文字输入，DSH 不会把图片交过来；保持归一后的尺寸（同 Grok）。 @param {string} _provider @param {string} _model @param {{ width: number, height: number, bytes: number }} image */
    imageRequestTarget(_provider, _model, image) {
      return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
    },
    /**
     * 选择器里能选的模型：内层的目录 ∩ 号池此刻放行的（没在插件里停用、allowlist 放行了至少一把启用的 key；没有启用的 key 就是空的）。
     * 内层不可用或已卸载回 []。不在这里取 key 的值。
     * @param {string} provider
     */
    async listModels(provider) {
      const state = await settled()
      if (state === null || !state.ok) return []
      const models = await state.inner.listModels(provider)
      if (models.length === 0) return []
      const allowed = new Set(await poolCall(() => pool.usableModels(models.map((model) => model.id)), '读可用的模型'))
      const offered = options.offered === undefined || allowed.size === 0 ? allowed : new Set(options.offered(models.map((model) => model.id)))
      return models.filter((model) => allowed.has(model.id) && offered.has(model.id)).map((model) => ({ ...model, inputModalities: [...INPUT_MODALITIES] }))
    },
    resolveModel,
    /** @param {string} provider @param {string} model @param {AbortSignal} [signal] */
    async prepareCall(provider, model, signal) {
      return { model: await resolveModel(provider, model, signal), stream: (/** @type {any} */ request) => run(request) }
    },
    /** @param {any} request DSH 的 GenerateOptions */
    stream(request) {
      return run(request)
    },
    /** 插件卸载时调用：撤掉对内层的引用，之后的调用直接失败（列模型是空的）；进行中的流各自照常收尾。 */
    dispose() {
      disposed = true
      source = null
    },
  }
}
