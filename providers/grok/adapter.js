// providers/grok/adapter：DSH 的模型适配器，路由 forge-grok。一个普通对象，带 DSH 调用的八个方法；不 import 任何 DSH 包
// （DSH 不检查基类，只信错误对象上自有的 code 与 failure 两个数据属性，见 wire.js 的 GrokWireError）。
//
// 每一步：从插件自己的选号服务里挑一个账号 → 令牌管理给出能用的 access token → wire.streamTurn 发请求并逐块交出。
//   - 产出第一个块之前失败：告诉选号服务（它决定冷却、换不换号）；401 先强制刷新一次、重发一次，再不行就以 AUTH 失败。
//   - 产出第一个块之后：不重试、不换号，失败只记进选号服务，原样抛给 DSH。
//   - 没有中间队列：DSH 要下一块时才向上游要下一块。正常结束、DSH 调 return()、抛错、取消信号四条路都走到同一处收尾
//     （streamTurn 自己的收尾：取消读取器、中止请求、摘掉取消监听），这里只另外释放选号。
//     调用方既不 return() 也不取消、就此丢下迭代器时，空闲计时器到点那一刻由 streamTurn 通知这里，选号照样放掉。
// 每一步的开销只有内存里的查找：账号表与读数在选号服务的内存里，目录有按账号的缓存，凭据经 DSH 凭据库按引用名现取。
// 每一步的 prepareCall 不等实时目录：有缓存（过期了也算）就用，刷新放到后台；只有从没读到过目录时才等一小会儿。
import { DEFAULT_BASE_URL, DEFAULT_CLIENT_VERSION, DEFAULT_IDLE_TIMEOUT_MS, RETRY_AFTER_CAP_MS, GrokWireError, buildRequest, streamTurn } from './wire.js'
import { FALLBACK_MODELS, awaitWithSignal, effortName, usableRow } from './catalog.js'
import { GROK_AUTH_CODES, isGrokAuthError } from './tokens.js'
import { routeDisplayName } from '../../core/ids.js'

export const GROK_ROUTE = 'forge-grok'
/** DSH 模型选择器里这条路由的名字（core/ids 的 routeDisplayName：forge-grok）。 */
export const GROK_ROUTE_NAME = routeDisplayName(GROK_ROUTE)
/** 选号服务里的供应商 id。 */
export const GROK_PROVIDER = 'grok'

// normal 模式：只重试这几类暂时性失败；maxDelayMs 放到 120 秒，服务端 120 秒以内的 Retry-After 才会被照办
// （更长的 DSH 会直接放弃）。坏工具参数（INVALID_TOOL_ARGUMENTS）在同一个号上重发，不换号。额度用完、403、426、推理内容不兼容都不重试。
export const RETRY_POLICY = Object.freeze({
  mode: /** @type {const} */ ('normal'),
  maxRetries: 5,
  retryableCodes: Object.freeze(['SERVER', 'TRANSPORT', 'TIMEOUT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'RATE_LIMIT', 'INVALID_TOOL_ARGUMENTS']),
  initialDelayMs: 500,
  maxDelayMs: RETRY_AFTER_CAP_MS,
  jitterRatio: 0.1,
})

const INPUT_MODALITIES = Object.freeze(['text'])
/** 推理档位从低到高的次序。 */
const EFFORT_ORDER = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
/** 不认识的档排在所有认识的之后。 @param {string} value */
const effortRank = (value) => EFFORT_ORDER.includes(value) ? EFFORT_ORDER.indexOf(value) : EFFORT_ORDER.length
const FALLBACK_NOTE = '内置目录：这次没读到 Grok 的实时模型目录'
/** 从没读到过任何目录时，解析模型最多等实时目录这么久；等不到先用内置目录，刷新在后台继续。 */
export const FIRST_LISTING_WAIT_MS = 5_000

/**
 * 适配器向插件要的东西（只在进程内，不经 ctx.forgeSubscription，也不经任何路由）。
 * @typedef {{ read(): Promise<string | undefined>, write(value: string): Promise<void> }} CredentialAccessor
 * @typedef {{
 *   accounts(provider: string): Promise<Array<{ accountId: string, enabled: boolean, pinned: boolean }>>,
 *   accessor(provider: string, accountId: string): Promise<CredentialAccessor | undefined>,
 *   usableModels(provider: string, models: string[]): Promise<string[]>,
 *   acquire(request: { provider: string, model: string, sessionId?: string }): Promise<{ bindingId: string, accountId: string, candidates: string[] }>,
 *   failBeforeOutput(bindingId: string, error: { code: string, message: string, retryAfterMs?: number }): Promise<{ action: 'switch' | 'throw', accountId?: string }>,
 *   failAfterOutput(bindingId: string, error: { code: string, message: string, retryAfterMs?: number }): Promise<unknown>,
 *   commit(bindingId: string): Promise<void> | void,
 *   release(bindingId: string): Promise<void> | void,
 *   cooldowns(): Promise<Array<{ provider: string, accountId: string, reason: string, untilMs: number }>>,
 *   reportAuthLost(provider: string, accountId: string, message: string): Promise<void>,
 * }} GrokHost
 * @typedef {import('./catalog.js').GrokModelRow} GrokModelRow
 */

/** @param {unknown} error @param {string} fallback */
function asWireError(error, fallback) {
  if (error instanceof GrokWireError) return error
  const message = typeof /** @type {any} */ (error)?.message === 'string' && /** @type {any} */ (error).message !== '' ? /** @type {any} */ (error).message : fallback
  return new GrokWireError(message, 'UNKNOWN', { cause: error })
}

/** @param {unknown} reason */
const aborted = (reason) => new GrokWireError('请求已取消', 'ABORTED', reason === undefined ? {} : { cause: reason })

/**
 * 等一个结果，最多等 ms；到点就给 undefined（结果本身照常算完）。调用方取消立即拒绝；计时器与监听都在结束时摘掉。
 * @template T @param {Promise<T>} promise @param {number} ms @param {AbortSignal | undefined} signal @returns {Promise<T | undefined>}
 */
function settleWithin(promise, ms, signal) {
  if (signal?.aborted) return Promise.reject(aborted(signal.reason))
  return new Promise((resolve, reject) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
    const onAbort = () => { done(); reject(aborted(signal?.reason)) }
    const timer = setTimeout(() => { done(); resolve(undefined) }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then((value) => { done(); resolve(value) }, (error) => { done(); reject(error) })
  })
}

/** @param {GrokWireError} error */
const selectorError = (error) => ({
  code: error.code,
  message: error.message,
  ...(error.failure.providerRetryAfterMs === undefined ? {} : { retryAfterMs: error.failure.providerRetryAfterMs }),
})

/**
 * 一行目录 → DSH 的精确模型信息。上下文窗口、缺省输出上限、推理档位都来自目录；不声明 toolUpdate / systemPromptUpdate
 * （每次都发完整工具表、只有一条开头的 system），不声明图片输入（DSH 会把图片换成文字占位）。
 * 档位从低到高交（DSH 这样定义那张表，会话标题这类「要最低一档」的辅助请求取第一项）；厂商给的次序不一定是这样，不认识的档放最后，不让它成了最低一档。只排副本：
 * 缺省档是目录照厂商的次序算好的，不跟着这里的次序变。
 * @param {string} provider @param {GrokModelRow} row
 */
export function resolvedInfo(provider, row) {
  const description = row.fallback === true ? FALLBACK_NOTE : row.description
  const efforts = [...(row.reasoningEfforts ?? [])].sort((a, b) => effortRank(a.value) - effortRank(b.value))
  return {
    provider,
    id: row.id,
    name: row.name || row.id,
    ...(description === undefined ? {} : { description }),
    inputModalities: INPUT_MODALITIES,
    context: { contextWindow: row.contextWindow },
    ...(row.maxCompletionTokens === undefined ? {} : { defaultMaxTokens: row.maxCompletionTokens }),
    ...(efforts.length === 0 ? {} : {
      reasoning: {
        efforts: efforts.map((option) => ({ id: option.value, name: effortName(option), ...(option.description === undefined ? {} : { description: option.description }) })),
        ...(row.defaultReasoningEffort === undefined ? {} : { defaultEffort: row.defaultReasoningEffort }),
      },
    }),
  }
}

/**
 * @param {{
 *   host: GrokHost,
 *   tokens: { getValid: Function, forceRefresh: Function },
 *   catalog: ReturnType<typeof import('./catalog.js').createCatalog>,
 *   fetch?: typeof globalThis.fetch,
 *   baseUrl?: string,
 *   clientVersion?: string,
 *   idleTimeoutMs?: number,
 *   firstListingWaitMs?: number,
 *   route?: string,
 *   name?: string,
 *   now?: () => number,
 *   logger?: { warn: (...args: unknown[]) => void },
 * }} options
 */
export function createGrokAdapter(options) {
  const { host, tokens, catalog } = options
  const fetch = options.fetch ?? ((...args) => globalThis.fetch(...args))
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL
  const clientVersion = options.clientVersion ?? DEFAULT_CLIENT_VERSION
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  const routeName = options.name ?? GROK_ROUTE_NAME
  const now = options.now ?? Date.now
  const firstListingWaitMs = options.firstListingWaitMs ?? FIRST_LISTING_WAIT_MS
  /** 最近一次列出的目录（stream 只读它和各账号的缓存，从不在请求路径上再去取目录）。 @type {readonly GrokModelRow[]} */
  let listing = []
  /** 进行中的那一次目录刷新。 @type {Promise<readonly GrokModelRow[]> | null} */
  let refreshing = null
  /** 上一次「目录读不到、改用别的」的原因：同样的原因只告警一次。 @type {string | null} */
  let lastListingProblem = null
  let disposed = false

  /** 收尾步骤失败：交给日志，不吞掉。 @param {unknown} error @param {string} step */
  const report = (error, step) => {
    const detail = error instanceof Error ? error.message : String(error)
    if (options.logger !== undefined) options.logger.warn(`forge-subscription: Grok 请求收尾时「${step}」失败：${detail}`)
    else process.emitWarning(`Grok 请求收尾时「${step}」失败：${detail}`, { code: 'FORGE_GROK_CLEANUP' })
  }

  /** 能用来读目录的账号：启用的，置顶的在前。 */
  async function readyAccounts() {
    const all = await host.accounts(GROK_PROVIDER)
    catalog.retain(all.map((account) => account.accountId))
    return all.filter((account) => account.enabled).sort((a, b) => Number(b.pinned) - Number(a.pinned))
  }

  /** 各账号缓存里第一个有目录的（过期了也算）。 @param {Array<{ accountId: string }>} accounts */
  const peekRows = (accounts) => accounts.map((account) => catalog.peek(account.accountId)).find((rows) => rows !== undefined)

  /**
   * 重新确定路由的目录：各账号并行读（每个账号自己缓存、单飞、负缓存，所以多数时候是现成的），按置顶顺序取第一个读到的；
   * 都读不到就用缓存里上一次成功的，再没有就用内置兜底。同一时间只有一次；从不拒绝。
   * @param {Array<{ accountId: string }>} accounts 启用的账号，置顶的在前
   * @returns {Promise<readonly GrokModelRow[]>}
   */
  function refreshListing(accounts) {
    if (refreshing !== null) return refreshing
    const run = (async () => {
      const results = await Promise.allSettled(accounts.map(async (account) => {
        const accessor = await host.accessor(GROK_PROVIDER, account.accountId)
        if (accessor === undefined) throw new Error('没有可用的账号凭据')
        return catalog.rows(account.accountId, accessor)
      }))
      const found = results.find((result) => result.status === 'fulfilled')
      if (found !== undefined && found.status === 'fulfilled') {
        listing = found.value
        lastListingProblem = null
        return listing
      }
      const problem = results.find((result) => result.status === 'rejected')
      const stale = peekRows(accounts)
      const text = String(/** @type {any} */ (problem?.status === 'rejected' ? problem.reason : undefined)?.message ?? '没有可用的账号凭据')
      if (text !== lastListingProblem) {
        lastListingProblem = text
        options.logger?.warn(`forge-subscription: 读不到 Grok 的实时模型目录（${text}），先用${stale === undefined ? '内置目录' : '上一次读到的目录'}`)
      }
      listing = stale ?? FALLBACK_MODELS
      return listing
    })()
    refreshing = run
    run.finally(() => { if (refreshing === run) refreshing = null }).catch(() => {})
    return run
  }

  /**
   * 列模型用的目录（不在每一步上）：等这一次刷新的结果。没有账号就是空目录。
   * @returns {Promise<readonly GrokModelRow[]>}
   */
  async function listingRows() {
    const accounts = await readyAccounts()
    if (accounts.length === 0) {
      listing = []
      return listing
    }
    return refreshListing(accounts)
  }

  /**
   * 每一步解析模型用的目录：有缓存（过期了也算）就直接用，该刷新时放到后台刷新，不让这一步等上游；
   * 从没读到过任何目录时才等一小会儿，等不到先用内置目录。
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<readonly GrokModelRow[]>}
   */
  async function stepRows(signal) {
    const accounts = await readyAccounts()
    if (accounts.length === 0) {
      listing = []
      return listing
    }
    const cached = peekRows(accounts) ?? (listing.length > 0 ? listing : undefined)
    if (cached !== undefined && !accounts.some((account) => catalog.due(account.accountId))) return cached
    const pending = refreshListing(accounts)
    if (cached !== undefined) return cached
    const rows = await settleWithin(pending, firstListingWaitMs, signal)
    if (rows !== undefined) return rows
    // 等不到：先用内置目录，并把它当作路由眼下的目录，后面的步骤不再陪着等同一次刷新（刷新结束时换掉它）。
    if (listing.length === 0) listing = FALLBACK_MODELS
    return FALLBACK_MODELS
  }

  /**
   * stream 里用的目录行：这个账号缓存里的，其次是路由目录里的，再次是内置兜底；都没有就只有一个 id（由服务端决定认不认）。
   * @param {string} model @param {string} accountId
   * @returns {GrokModelRow | { id: string }}
   */
  function rowFor(model, accountId) {
    return catalog.peek(accountId)?.find((row) => row.id === model)
      ?? listing.find((row) => row.id === model)
      ?? FALLBACK_MODELS.find((row) => row.id === model)
      ?? { id: model }
  }

  /**
   * 选号失败 → DSH 失败。都在冷却且 120 秒内会恢复：RATE_LIMIT 带等待时间（DSH 会等）；更久的按原因给出不重试的码。
   * @param {any} error
   */
  async function selectionFailure(error) {
    switch (error?.code) {
      case 'UNKNOWN_MODEL':
        return new GrokWireError(String(error.message), 'UNKNOWN_MODEL')
      case 'MODEL_NO_ALLOWED_ACCOUNT':
        return new GrokWireError(String(error.message), 'MISSING_CREDENTIAL')
      case 'POOL_EXHAUSTED': {
        const earliest = Number(error.details?.earliestRecoveryMs)
        const wait = Number.isFinite(earliest) ? Math.max(1000, earliest - now()) : undefined
        const after = wait === undefined ? '' : `，最早 ${Math.ceil(wait / 1000)} 秒后恢复`
        if (wait !== undefined && wait <= RETRY_AFTER_CAP_MS) return new GrokWireError(`Grok 的账号都在冷却中${after}`, 'RATE_LIMIT', { providerRetryAfterMs: wait })
        /** @type {string[]} */
        const excluded = Array.isArray(error.details?.excluded) ? error.details.excluded.map((entry) => String(entry?.reason ?? '')) : []
        const cooling = (await host.cooldowns()).filter((entry) => entry.provider === GROK_PROVIDER && entry.untilMs > now()).map((entry) => entry.reason)
        const extra = wait === undefined ? {} : { providerRetryAfterMs: wait }
        if (excluded.some((reason) => reason.startsWith('QUOTA_EXHAUSTED')) || cooling.includes('QUOTA_EXCEEDED')) {
          return new GrokWireError(`Grok 账号的额度都已用完${after}`, 'ACCOUNT_QUOTA', extra)
        }
        if (cooling.length > 0 && cooling.every((reason) => reason === 'AUTH' || reason === 'INVALID_CREDENTIAL' || reason === 'MISSING_CREDENTIAL')) {
          return new GrokWireError(`Grok 账号的登录都不可用${after}，请在「订阅与余额」里重新登录`, 'AUTH', extra)
        }
        return new GrokWireError(`Grok 没有可用的账号${after}`, 'RATE_LIMIT', extra)
      }
      default:
        return asWireError(error, 'Grok 选号失败')
    }
  }

  /**
   * 取令牌失败 → DSH 失败。NEEDS_LOGIN 是 AUTH（并把账号标成需要重新登录）；刷新暂时不可用是可重试的 TRANSPORT。
   * @param {unknown} error @param {AbortSignal | undefined} signal
   */
  function tokenFailure(error, signal) {
    if (signal?.aborted) return aborted(signal.reason)
    if (isGrokAuthError(error)) {
      if (error.code === GROK_AUTH_CODES.NEEDS_LOGIN) return new GrokWireError(error.message, 'AUTH')
      return new GrokWireError(error.message, 'TRANSPORT', error.retryAfterMs === undefined ? {} : { providerRetryAfterMs: error.retryAfterMs })
    }
    if (error instanceof GrokWireError) return error
    return new GrokWireError('取 Grok 访问令牌失败：' + String(/** @type {any} */ (error)?.message ?? error), 'AUTH', { cause: error })
  }

  /** @param {string} accountId @param {string} message */
  async function markLoginLost(accountId, message) {
    try {
      await host.reportAuthLost(GROK_PROVIDER, accountId, message)
    } catch (error) {
      report(error, '记录登录失效')
    }
  }

  /**
   * 一次模型调用。见文件头：账号循环只在产出第一个块之前转；之后一律原样交出或原样抛出。
   * @param {any} options DSH 的 GenerateOptions
   * @returns {AsyncGenerator<any, void, unknown>}
   */
  async function* run(options) {
    const signal = /** @type {AbortSignal | undefined} */ (options.signal)
    if (disposed) throw new GrokWireError('Grok 路由已经卸载', 'NO_ADAPTER')
    if (signal?.aborted) throw aborted(signal.reason)
    const model = String(options.model)
    const mode = options.purpose === undefined ? 'interactive' : 'headless'
    const accounts = await host.accounts(GROK_PROVIDER)
    if (accounts.length === 0) throw new GrokWireError('还没有登录 Grok 账号：请在「订阅与余额」里登录', 'AUTH')
    /** @type {{ bindingId: string, accountId: string }} */
    let binding
    try {
      // 不和取消信号赛跑：拿到的绑定必须由下面的 finally 释放。
      binding = await host.acquire({ provider: GROK_PROVIDER, model, ...(typeof options.sessionId === 'string' ? { sessionId: options.sessionId } : {}) })
    } catch (error) {
      throw await selectionFailure(error)
    }
    /** @type {AsyncGenerator<any, void, unknown> | null} */
    let upstream = null
    let released = false
    const release = async () => {
      if (released) return
      released = true
      try {
        await host.release(binding.bindingId)
      } catch (error) {
        report(error, '释放选号')
      }
    }
    // 停在 yield 上、等调用方来拉下一块。这时上游若被取消或空闲超时，说明调用方已经不拉了（拉的话这里会在等上游）：
    // 它既没 return() 也没取消就走开时，下面的 finally 永远不会跑，只能借这一刻放掉选号。不记失败——走开的是调用方，不是账号。
    let parked = false
    const onHalt = () => { if (parked) void release() }
    try {
      let accountId = binding.accountId
      for (;;) {
        if (signal?.aborted) throw aborted(signal.reason)
        /** @type {GrokWireError | undefined} */
        let failure
        const accessor = await host.accessor(GROK_PROVIDER, accountId)
        /** @type {string | undefined} */
        let token
        if (accessor === undefined) {
          failure = new GrokWireError('这个 Grok 账号没有保存的登录凭据，需要重新登录', 'AUTH')
        } else {
          try {
            token = await tokens.getValid(accountId, accessor, { signal })
          } catch (error) {
            failure = tokenFailure(error, signal)
            if (failure.code === 'AUTH') await markLoginLost(accountId, failure.message)
          }
        }
        let resent = false
        while (failure === undefined && accessor !== undefined && token !== undefined) {
          const request = buildRequest({ baseUrl, clientVersion, accessToken: token, model: rowFor(model, accountId), options, mode })
          upstream = streamTurn({ fetch, request, signal, idleTimeoutMs, report, onHalt })
          /** @type {IteratorResult<any, void>} */
          let first
          try {
            first = await upstream.next()
          } catch (error) {
            upstream = null
            const wire = asWireError(error, 'Grok 请求失败')
            if (wire.code === 'AUTH' && wire.failure.status === 401 && !resent) {
              // 401 只会出现在流开始之前：强制刷新一次，用新令牌重发一次。
              resent = true
              try {
                token = await tokens.forceRefresh(accountId, token, accessor, { signal })
                continue
              } catch (refreshError) {
                failure = tokenFailure(refreshError, signal)
                if (failure.code === 'AUTH') await markLoginLost(accountId, failure.message)
                break
              }
            }
            failure = wire
            if (wire.code === 'AUTH' && resent) await markLoginLost(accountId, 'Grok 在刷新令牌之后仍然拒绝这个账号（HTTP 401），需要重新登录')
            break
          }
          if (first.done === true) {
            upstream = null
            failure = new GrokWireError('Grok 没有返回任何内容', 'STREAM_CLOSED')
            break
          }
          // 第一个块：从此不再换号、不再重发。
          await host.commit(binding.bindingId)
          parked = true
          yield first.value
          parked = false
          try {
            for (;;) {
              const next = await upstream.next()
              if (next.done === true) break
              parked = true
              yield next.value
              parked = false
            }
          } catch (error) {
            const wire = asWireError(error, 'Grok 请求失败')
            // 选号已经因为调用方走开放掉了（之后它又回来拉）：没有可记的了。
            if (wire.code !== 'ABORTED' && !signal?.aborted && !released) {
              try {
                await host.failAfterOutput(binding.bindingId, selectorError(wire))
              } catch (recordError) {
                report(recordError, '记录产出之后的失败')
              }
            }
            throw wire
          }
          upstream = null
          return
        }
        const final = /** @type {GrokWireError} */ (failure)
        if (signal?.aborted || final.code === 'ABORTED') throw signal?.aborted ? aborted(signal.reason) : final
        const decision = await host.failBeforeOutput(binding.bindingId, selectorError(final))
        if (decision.action !== 'switch' || typeof decision.accountId !== 'string') throw final
        accountId = decision.accountId
      }
    } finally {
      // 四种退出都到这里。上游若还挂在第一个块上（DSH 在拿到它之后就走了），由它自己的收尾取消读取器、中止请求。
      if (upstream !== null) {
        try {
          await upstream.return(undefined)
        } catch (error) {
          report(error, '关闭上游')
        }
      }
      await release()
    }
  }

  /** 每一步都会调（DSH 的 prepareCall）：不等上游目录，见 stepRows。 @param {string} provider @param {string} model @param {AbortSignal} [signal] */
  async function resolveModel(provider, model, signal) {
    const rows = await awaitWithSignal(stepRows(signal), signal)
    const row = rows.find((entry) => entry.id === model) ?? FALLBACK_MODELS.find((entry) => entry.id === model)
    return row === undefined ? { provider, id: model, name: model, inputModalities: INPUT_MODALITIES } : resolvedInfo(provider, row)
  }

  return {
    /** @param {string} provider */
    providerInfo(provider) {
      return { id: provider, name: routeName }
    },
    /** @param {string} _provider */
    providerRetryPolicy(_provider) {
      return RETRY_POLICY
    },
    /** @param {string} _provider @param {string} _model */
    imageRequestPricing(_provider, _model) {
      return undefined
    },
    /** 不声明图片输入，DSH 不会把图片交过来；保持归一后的尺寸。 @param {string} _provider @param {string} _model @param {{ width: number, height: number, bytes: number }} image */
    imageRequestTarget(_provider, _model, image) {
      return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
    },
    /** 选择器里能选的模型：在插件里被停用、或 allowlist 不放行任何启用账号的模型不列（列了也只会被选号拒绝）。 @param {string} provider */
    async listModels(provider) {
      if (disposed) return []
      const rows = (await listingRows()).filter((row) => row.hidden !== true && usableRow(row))
      const allowed = new Set(rows.length === 0 ? [] : await host.usableModels(GROK_PROVIDER, rows.map((row) => row.id)))
      return rows.filter((row) => allowed.has(row.id)).map((row) => {
        const info = resolvedInfo(provider, row)
        return { provider, id: info.id, name: info.name, ...(info.description === undefined ? {} : { description: info.description }), inputModalities: INPUT_MODALITIES }
      })
    },
    resolveModel,
    /** 模型信息与之后的 stream 绑在同一个适配器上（这个适配器没有会换代的连接配置）。 @param {string} provider @param {string} model @param {AbortSignal} [signal] */
    async prepareCall(provider, model, signal) {
      const info = await resolveModel(provider, model, signal)
      return { model: info, stream: (/** @type {any} */ request) => run(request) }
    },
    /** @param {any} request DSH 的 GenerateOptions */
    stream(request) {
      return run(request)
    },
    /** 插件卸载时调用：之后的调用直接失败；进行中的流各自照常收尾。 */
    dispose() {
      disposed = true
      listing = []
    },
  }
}
