// providers/chatgpt/adapter：DSH 的模型适配器。一个账号池一个实例、一条路由（常规登录的池 codex → forge-chatgpt-codex；
// SIWC 的池以后另起一个实例），所以一个池的请求在构造上就落不到别的池的账号上，replayState 也不会交错。
// 一个普通对象，带 DSH 调用的八个方法；不 import 任何 DSH 包（DSH 只信错误对象上自有的 code 与 failure，见 ../responses/errors.js）。
// 从 providers/grok/adapter.js 分叉，形状照它。
//
// 每一步：在这个池里选号 → 令牌管理给出能用的 access token，凭据包给出 chatgpt-account-id → wire.streamTurn 发请求并逐块交出。
//   - 产出第一个内容块之前失败：告诉选号服务（它决定冷却、换不换号：常规池照这家的自动切换开关，不换号的池一律不换）；
//     401 先强制刷新一次、重发一次，再不行就以 AUTH 失败。用量块不算内容：它先留着（只留这一个），跟第一个内容块一起交出。
//   - 产出第一个内容块之后：不重试、不换号，失败只记进选号服务，原样抛给 DSH。
//   - 没有中间队列：DSH 要下一块时才向上游要下一块。正常结束、DSH 调 return()、抛错、取消信号四条路都走到同一处收尾
//     （streamTurn 自己的收尾：取消读取器、中止请求、摘掉取消监听），这里只另外释放选号。
//     调用方既不 return() 也不取消、就此丢下迭代器时，空闲计时器到点那一刻由 streamTurn 通知这里，选号照样放掉。
//   - 每次上游响应头一到：x-codex-* 额度解析成一个小对象交给服务层（它限频落盘），X-Models-Etag 交给目录；不留响应对象。
// 每一步的开销只有内存里的查找：账号表与读数在服务层的内存里，目录有按账号的缓存，凭据经 DSH 凭据库按引用名现取。
// prepareCall 从不等网络：有缓存（过期了也算）就用，刷新放到后台；从没读到过目录时直接用内置目录（按套餐与客户端版本筛过）。
// resolveModel 总是给出上下文窗口（认不出的模型用目录里最小的窗口）：没有它 DSH 切不到这条路由，压力压缩也不跑。
// version 头发的 Codex 版本每一步现取（codex-version.js 的 current，从不等网络）；它换了（查到了新的正式版）就在后台按新版本重读目录，
// 列出来的模型变了才经 onModelsChanged 让 DSH 重新列这条路由。
import { CODEX_BASELINE_VERSION, DEFAULT_BASE_URL, DEFAULT_IDLE_TIMEOUT_MS, RETRY_AFTER_CAP_MS, ChatgptWireError, buildRequest, streamTurn } from './wire.js'
import { DEFAULT_CONTEXT_WINDOW, FALLBACK_MODELS, awaitWithSignal, fallbackRows, listable, modelInfo } from './catalog.js'
import { fixedCodexVersion } from './codex-version.js'
import { quotaFromHeaders } from './quota.js'
import { CHATGPT_AUTH_CODES, isChatgptAuthError } from './tokens.js'
import { ResponsesWireError } from '../responses/errors.js'
import { poolInfo, routeDisplayName } from '../../core/ids.js'
import { EXCLUSION, NO_CURRENT_ACCOUNT } from '../../core/selection.js'

/** 选号服务里的供应商 id。 */
export const CHATGPT_PROVIDER = 'chatgpt'
/** 常规登录的池（core/ids 的 POOLS.chatgpt.codex）。 */
export const CODEX_POOL = 'codex'
export const CODEX_ROUTE = /** @type {string} */ (poolInfo(CHATGPT_PROVIDER, CODEX_POOL)?.route)
/** DSH 模型选择器里这条路由的名字（core/ids 的 routeDisplayName：forge-chatgpt）；面板上的池名另是 POOLS 里的 name，不跟着改。 */
export const CODEX_ROUTE_NAME = routeDisplayName(CODEX_ROUTE)

// normal 模式：只重试这几类暂时性失败（同 Grok）；maxDelayMs 放到 120 秒，服务端 120 秒以内的等待才会被照办（更长的 DSH 会直接放弃）。
// 坏工具参数（INVALID_TOOL_ARGUMENTS）在同一个号上重发，不换号。
// 用量上限（ACCOUNT_QUOTA）、套餐不含、工作区无权、内容拒绝、推理内容不兼容都不重试。
export const RETRY_POLICY = Object.freeze({
  mode: /** @type {const} */ ('normal'),
  maxRetries: 5,
  retryableCodes: Object.freeze(['SERVER', 'TRANSPORT', 'TIMEOUT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'RATE_LIMIT', 'INVALID_TOOL_ARGUMENTS']),
  initialDelayMs: 500,
  maxDelayMs: RETRY_AFTER_CAP_MS,
  jitterRatio: 0.1,
})

const INPUT_MODALITIES = Object.freeze(['text'])
/** 登录失效一类的冷却原因。 */
const LOGIN_REASONS = new Set(['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL'])

/**
 * 适配器向插件要的东西（只在进程内，不经 ctx.forgeSubscription，也不经任何路由）。
 * @typedef {{ read(): Promise<string | undefined>, write(value: string): Promise<void> }} CredentialAccessor
 * @typedef {{ accountId: string, enabled: boolean, pinned: boolean, plan?: string | null }} PoolAccount
 * @typedef {{
 *   accounts(provider: string, pool?: string): Promise<PoolAccount[]>,
 *   accessor(provider: string, accountId: string): Promise<CredentialAccessor | undefined>,
 *   usableModels(provider: string, models: string[], pool: string): Promise<string[]>,
 *   acquire(request: { provider: string, pool: string, model: string, sessionId?: string }): Promise<{ bindingId: string, accountId: string, candidates: string[] }>,
 *   failBeforeOutput(bindingId: string, error: { code: string, message: string, retryAfterMs?: number }): Promise<{ action: 'switch' | 'throw', accountId?: string }>,
 *   failAfterOutput(bindingId: string, error: { code: string, message: string, retryAfterMs?: number }): Promise<unknown>,
 *   commit(bindingId: string): Promise<void> | void,
 *   release(bindingId: string): Promise<void> | void,
 *   cooldowns(): Promise<Array<{ provider: string, accountId: string, reason: string, untilMs: number }>>,
 *   reportAuthLost(provider: string, accountId: string, message: string): Promise<void>,
 *   reportQuota(provider: string, accountId: string, quota: import('./quota.js').HeaderQuota): Promise<void> | void,
 * }} ChatgptHost
 * @typedef {import('./catalog.js').ChatgptModelRow} ChatgptModelRow
 * @typedef {import('./wire.js').AuthSource} AuthSource
 */

/** @param {unknown} error @param {string} fallback */
function asWireError(error, fallback) {
  if (error instanceof ResponsesWireError) return error
  const message = typeof /** @type {any} */ (error)?.message === 'string' && /** @type {any} */ (error).message !== '' ? /** @type {any} */ (error).message : fallback
  return new ChatgptWireError(message, 'UNKNOWN', { cause: error })
}

/** @param {unknown} reason */
const aborted = (reason) => new ChatgptWireError('请求已取消', 'ABORTED', reason === undefined ? {} : { cause: reason })

/**
 * 等服务层的一次调用；它失败（没就绪、绑定已被外面放掉）也给 DSH 一个带码与 failure 的错误，不让一个裸 Error 变成没有说明的 UNKNOWN。
 * 传进来的是函数：服务层同步抛的错也接得住。
 * @template T @param {() => Promise<T> | T} call @param {string} what
 * @returns {Promise<T>}
 */
async function hostCall(call, what) {
  try {
    return await call()
  } catch (error) {
    throw asWireError(error, `ChatGPT 路由${what}失败`)
  }
}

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

/** @param {ResponsesWireError} error */
const selectorError = (error) => ({
  code: error.code,
  message: error.message,
  ...(error.failure.providerRetryAfterMs === undefined ? {} : { retryAfterMs: error.failure.providerRetryAfterMs }),
})

/** 目录与内置表都不认得的模型的信息：窗口是猜的。 @type {WeakSet<object>} */
const guessed = new WeakSet()
/** 这份模型信息（resolveModel、prepareCall 给的那个对象）里的窗口是不是猜的。 @param {object} info */
export const windowGuessed = (info) => guessed.has(info)

/**
 * 一行目录 → DSH 的精确模型信息（见 catalog.js 的 modelInfo）。认不出的模型也给上下文窗口：用目录里最小的那个。
 * @param {string} provider DSH 路由名 @param {string} model @param {ChatgptModelRow | undefined} row
 */
export function resolvedInfo(provider, model, row) {
  if (row !== undefined) return modelInfo(provider, row)
  const info = { provider, id: model, name: model, inputModalities: INPUT_MODALITIES, context: { contextWindow: DEFAULT_CONTEXT_WINDOW } }
  guessed.add(info)
  return info
}

/**
 * @param {{
 *   host: ChatgptHost,
 *   tokens: { getValid: Function, forceRefresh: Function },
 *   catalog: ReturnType<typeof import('./catalog.js').createCatalog>,
 *   authOf: (accountKey: string, accessor: CredentialAccessor) => AuthSource,
 *   pool?: string,
 *   fetch?: typeof globalThis.fetch,
 *   baseUrl?: string,
 *   codexVersion?: import('./codex-version.js').CodexVersion,
 *   clientVersion?: string,
 *   onModelsChanged?: () => void,
 *   idleTimeoutMs?: number,
 *   firstListingWaitMs?: number,
 *   route?: string,
 *   name?: string,
 *   now?: () => number,
 *   logger?: { warn: (...args: unknown[]) => void },
 * }} options
 *   pool：这个实例服务的池（缺省 codex）；路由名与报错里的池名缺省取 core/ids 的 POOLS，模型选择器里的显示名取 core/ids 的 routeDisplayName。
 *   codexVersion：发版本号用的来源（每一步现取）；不给就是固定的 clientVersion，再不给是内置底线。
 *   onModelsChanged：生效的 Codex 版本换了、按新版本重读出来的目录与之前不同时调用（插件入口在这里让 DSH 重新列这条路由）。
 *   firstListingWaitMs：从没读到过目录时，一步最多等实时目录这么久（缺省 0：不等，直接用内置目录）。
 */
export function createChatgptAdapter(options) {
  const { host, catalog, authOf } = options
  const pool = options.pool ?? CODEX_POOL
  const info = poolInfo(CHATGPT_PROVIDER, pool)
  if (info === null) throw new TypeError('ChatGPT 没有这个账号池：' + String(pool))
  const fetch = options.fetch ?? ((...args) => globalThis.fetch(...args))
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL
  /** 生效的 Codex 版本：每一步、每次用内置目录时现取。 */
  const codexVersion = options.codexVersion ?? fixedCodexVersion(options.clientVersion ?? CODEX_BASELINE_VERSION)
  const versionOf = () => codexVersion.current()
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  // routeName：报错与日志里怎么称呼这个池（面板上的池名）；pickerName：DSH 模型选择器里这条路由的名字（forge-<系列>）。
  const routeName = options.name ?? info.name
  const pickerName = options.name ?? routeDisplayName(info.route)
  const now = options.now ?? Date.now
  const firstListingWaitMs = options.firstListingWaitMs ?? 0
  const pinnedOnly = info.rotation === 'none'
  /** 最近一次列出的目录（stream 只读它和各账号的缓存，从不在请求路径上再去取目录）。 @type {readonly ChatgptModelRow[]} */
  let listing = []
  /** 进行中的那一次目录刷新。 @type {Promise<readonly ChatgptModelRow[]> | null} */
  let refreshing = null
  /** 上一次「目录读不到、改用别的」的原因：同样的原因只告警一次。 @type {string | null} */
  let lastListingProblem = null
  let disposed = false

  /** 收尾步骤失败：交给日志，不吞掉。 @param {unknown} error @param {string} step */
  const report = (error, step) => {
    const detail = error instanceof Error ? error.message : String(error)
    if (options.logger !== undefined) options.logger.warn(`forge-subscription: ${routeName} 请求收尾时「${step}」失败：${detail}`)
    else process.emitWarning(`${routeName} 请求收尾时「${step}」失败：${detail}`, { code: 'FORGE_CHATGPT_CLEANUP' })
  }

  /**
   * 能用来读目录的账号：常规池是启用的、置顶的在前；不换号的池只有设为当前的那一个（池里别的号一概不碰）。
   * 目录缓存是这家几个池共用的：只清掉这家已经没有的账号，不按本池清（否则两个池的路由会互相清掉对方的缓存）。
   * @returns {Promise<PoolAccount[]>}
   */
  async function readyAccounts() {
    const [all, everyPool] = await Promise.all([host.accounts(CHATGPT_PROVIDER, pool), host.accounts(CHATGPT_PROVIDER)])
    catalog.retain(everyPool.map((account) => account.accountId))
    if (pinnedOnly) {
      const current = all.filter((account) => account.enabled && account.pinned)
      return current.length === 1 ? current : []
    }
    return all.filter((account) => account.enabled).sort((a, b) => Number(b.pinned) - Number(a.pinned))
  }

  /** 各账号缓存里第一个有目录的（过期了也算；置顶的在前）。 @param {PoolAccount[]} accounts */
  const peekRows = (accounts) => accounts.map((account) => catalog.peek(account.accountId)).find((rows) => rows !== undefined)

  /** 内置目录：按（置顶在前的）第一个账号的套餐与此刻生效的 Codex 版本筛。 @param {PoolAccount[]} accounts */
  const fallbackFor = (accounts) => fallbackRows({ plan: accounts[0]?.plan ?? null, clientVersion: versionOf() })

  /**
   * 重新确定路由的目录：只用一个账号读——置顶的、没有就第一个启用的（契约 5.5；Codex、OpenCode、OpenClaw 也只用正在用的那个号读）。
   * 它读不到才轮到下一个，一次一个；不在后台替池里别的号去读目录、刷新令牌。
   * 都读不到就用缓存里上一次成功的，再没有就用内置目录。同一时间只有一次；从不拒绝。
   * @param {PoolAccount[]} accounts
   * @returns {Promise<readonly ChatgptModelRow[]>}
   */
  function refreshListing(accounts) {
    if (refreshing !== null) return refreshing
    const run = (async () => {
      /** @type {unknown} */
      let problem
      for (const account of accounts) {
        try {
          const accessor = await host.accessor(CHATGPT_PROVIDER, account.accountId)
          if (accessor === undefined) throw new Error('没有可用的账号凭据')
          listing = await catalog.rows(account.accountId, authOf(account.accountId, accessor))
          lastListingProblem = null
          return listing
        } catch (error) {
          problem ??= error
        }
      }
      const stale = peekRows(accounts)
      const text = String(/** @type {any} */ (problem)?.message ?? '没有可用的账号凭据')
      if (text !== lastListingProblem) {
        lastListingProblem = text
        options.logger?.warn(`forge-subscription: 读不到 ${routeName} 的实时模型目录（${text}），先用${stale === undefined ? '内置目录' : '上一次读到的目录'}`)
      }
      listing = stale ?? fallbackFor(accounts)
      return listing
    })()
    refreshing = run
    run.finally(() => { if (refreshing === run) refreshing = null }).catch(() => {})
    return run
  }

  /** 选择器看得到的那几样（id、名字、窗口、档位、是不是内置目录）：比较前后两份目录用。 @param {readonly ChatgptModelRow[]} rows */
  const listingKey = (rows) => JSON.stringify(rows.filter(listable).map((row) => [
    row.id, row.name, row.contextWindow, (row.reasoningEfforts ?? []).map((option) => option.value), row.defaultReasoningEffort ?? null, row.fallback === true,
  ]))

  /**
   * 生效的 Codex 版本换了（查到了新的正式版）：按旧版本读的目录不再算数。在后台按新版本重读一次（目录缓存自己认得每份是按哪个版本读的；
   * 进行中的那次刷新先让它落地），列出来的模型和换版本之前不一样才通知 DSH 重新列这条路由。池里没有能用的账号就什么也不做。
   */
  function versionChanged() {
    if (disposed) return
    const before = listingKey(listing)
    const settled = refreshing === null ? Promise.resolve() : refreshing.then(() => {}, () => {})
    settled.then(async () => {
      if (disposed) return
      const accounts = await readyAccounts()
      if (accounts.length === 0 || disposed) return
      const after = await refreshListing(accounts)
      if (!disposed && listingKey(after) !== before) options.onModelsChanged?.()
    }).catch((error) => {
      options.logger?.warn(`forge-subscription: Codex 版本号换了之后重读 ${routeName} 的目录失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }
  const unsubscribe = codexVersion.onChange?.(() => versionChanged()) ?? (() => {})

  /** 列模型用的目录（不在每一步上）：等这一次刷新的结果。没有能用的账号就是空目录。 */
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
   * 从没读到过任何目录时（缺省）也不等：先用内置目录，刷新在后台继续，结束时换掉它。
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<readonly ChatgptModelRow[]>}
   */
  async function stepRows(signal) {
    const accounts = await readyAccounts()
    if (accounts.length === 0) {
      listing = []
      return listing
    }
    const cached = peekRows(accounts) ?? (listing.length > 0 ? listing : undefined)
    // 只看读目录的那个号（置顶的或第一个）到没到期：别的号的缓存到期不触发任何请求。
    if (cached !== undefined && !catalog.due(accounts[0].accountId)) return cached
    const pending = refreshListing(accounts)
    if (cached !== undefined) return cached
    if (firstListingWaitMs > 0) {
      const rows = await settleWithin(pending, firstListingWaitMs, signal)
      if (rows !== undefined) return rows
    }
    const fallback = fallbackFor(accounts)
    if (listing.length === 0) listing = fallback
    return fallback
  }

  /**
   * stream 里用的目录行：这个账号缓存里的，其次是路由目录里的，再次是内置目录；都没有就只有一个 id（由服务端决定认不认）。
   * @param {string} model @param {string} accountId
   * @returns {ChatgptModelRow | { id: string }}
   */
  function rowFor(model, accountId) {
    return catalog.peek(accountId)?.find((row) => row.id === model)
      ?? listing.find((row) => row.id === model)
      ?? FALLBACK_MODELS.find((row) => row.id === model)
      ?? { id: model }
  }

  /**
   * 选号失败 → DSH 失败。
   *   - 不换号的池里没有设为当前的号：MISSING_CREDENTIAL（不重试，等人去设）。
   *   - 不换号的池：额度冷却一律 ACCOUNT_QUOTA（剩余不到 120 秒也不改成可重试的 RATE_LIMIT，不让 DSH 反复去撞同一个用尽的号）；
   *     要重新登录是 AUTH。
   *   - 常规池（同 Grok）：都在冷却且 120 秒内会恢复 → RATE_LIMIT 带等待时间（DSH 会等）；更久的按原因给出不重试的码。
   * @param {any} error
   */
  async function selectionFailure(error) {
    switch (error?.code) {
      case 'UNKNOWN_MODEL':
        return new ChatgptWireError(String(error.message), 'UNKNOWN_MODEL')
      case 'MODEL_NO_ALLOWED_ACCOUNT':
        return new ChatgptWireError(String(error.message), 'MISSING_CREDENTIAL')
      case 'POOL_EXHAUSTED': {
        const details = error.details ?? {}
        if (details.reason === NO_CURRENT_ACCOUNT) {
          return new ChatgptWireError(`${routeName} 还没有设为当前的账号：请在「订阅与余额」里选一个账号点「设为当前」`, 'MISSING_CREDENTIAL')
        }
        const earliest = Number(details.earliestRecoveryMs)
        const wait = Number.isFinite(earliest) ? Math.max(1000, earliest - now()) : undefined
        const after = wait === undefined ? '' : `，最早 ${Math.ceil(wait / 1000)} 秒后恢复`
        const extra = wait === undefined ? {} : { providerRetryAfterMs: wait }
        /** @type {Array<{ accountId?: unknown, reason?: unknown }>} */
        const excludedList = Array.isArray(details.excluded) ? details.excluded : []
        const ids = new Set(excludedList.map((entry) => String(entry?.accountId ?? '')))
        const excluded = excludedList.map((entry) => String(entry?.reason ?? ''))
        const cooling = (await host.cooldowns()).filter((entry) => entry.provider === CHATGPT_PROVIDER && ids.has(entry.accountId) && entry.untilMs > now()).map((entry) => entry.reason)
        const quota = excluded.some((reason) => reason.startsWith(EXCLUSION.exhausted)) || cooling.includes('QUOTA_EXCEEDED')
        const login = excluded.includes(EXCLUSION.needsLogin) || (cooling.length > 0 && cooling.every((reason) => LOGIN_REASONS.has(reason)))
        if (pinnedOnly) {
          if (quota) return new ChatgptWireError(`这个 ChatGPT 账号的额度用完了${after}；这个池不自动换号，等它重置，或在「订阅与余额」里换一个账号设为当前`, 'ACCOUNT_QUOTA', extra)
          if (login) return new ChatgptWireError(`${routeName} 设为当前的账号需要重新登录`, 'AUTH', extra)
        }
        if (wait !== undefined && wait <= RETRY_AFTER_CAP_MS) return new ChatgptWireError(`${routeName} 的账号都在冷却中${after}`, 'RATE_LIMIT', { providerRetryAfterMs: wait })
        if (quota) return new ChatgptWireError(`${routeName} 账号的额度都已用完${after}`, 'ACCOUNT_QUOTA', extra)
        if (login) return new ChatgptWireError(`${routeName} 账号的登录都不可用${after}，请在「订阅与余额」里重新登录`, 'AUTH', extra)
        return new ChatgptWireError(`${routeName} 没有可用的账号${after}`, 'RATE_LIMIT', extra)
      }
      default:
        return asWireError(error, `${routeName} 选号失败`)
    }
  }

  /**
   * 取令牌失败 → DSH 失败。NEEDS_LOGIN 是 AUTH（并把账号标成需要重新登录）；刷新暂时不可用是可重试的 TRANSPORT。
   * @param {unknown} error @param {AbortSignal | undefined} signal
   */
  function tokenFailure(error, signal) {
    if (signal?.aborted) return aborted(signal.reason)
    if (isChatgptAuthError(error)) {
      if (error.code === CHATGPT_AUTH_CODES.NEEDS_LOGIN) return new ChatgptWireError(error.message, 'AUTH')
      return new ChatgptWireError(error.message, 'TRANSPORT', error.retryAfterMs === undefined ? {} : { providerRetryAfterMs: error.retryAfterMs })
    }
    if (error instanceof ResponsesWireError) return error
    return new ChatgptWireError('取 ChatGPT 访问令牌失败：' + String(/** @type {any} */ (error)?.message ?? error), 'AUTH', { cause: error })
  }

  /** @param {string} accountId @param {string} message */
  async function markLoginLost(accountId, message) {
    try {
      await host.reportAuthLost(CHATGPT_PROVIDER, accountId, message)
    } catch (error) {
      report(error, '记录登录失效')
    }
  }

  /**
   * 上游响应头一到（同步调用，含错误响应与被重发的那一次）：额度交给服务层，目录的 ETag 交给目录。只读几个头，不留着 headers。
   * @param {string} accountId @param {Headers} headers
   */
  function noteHeaders(accountId, headers) {
    catalog.noteEtag(accountId, headers.get('x-models-etag'))
    const quota = quotaFromHeaders(headers)
    if (quota === null) return
    Promise.resolve().then(() => host.reportQuota(CHATGPT_PROVIDER, accountId, quota)).catch((error) => report(error, '记录响应头里的额度'))
  }

  /**
   * 一次模型调用。见文件头：账号循环只在产出第一个内容块之前转；之后一律原样交出或原样抛出。
   * @param {any} options DSH 的 GenerateOptions
   * @returns {AsyncGenerator<any, void, unknown>}
   */
  async function* run(options) {
    const signal = /** @type {AbortSignal | undefined} */ (options.signal)
    if (disposed) throw new ChatgptWireError(`${routeName} 路由已经卸载`, 'NO_ADAPTER')
    if (signal?.aborted) throw aborted(signal.reason)
    const model = String(options.model)
    const accounts = await hostCall(() => host.accounts(CHATGPT_PROVIDER, pool), '读账号表')
    if (accounts.length === 0) throw new ChatgptWireError(`还没有登录 ${routeName} 的账号：请在「订阅与余额」里登录`, 'AUTH')
    /** @type {{ bindingId: string, accountId: string }} */
    let binding
    try {
      // 不和取消信号赛跑：拿到的绑定必须由下面的 finally 释放。
      binding = await host.acquire({ provider: CHATGPT_PROVIDER, pool, model, ...(typeof options.sessionId === 'string' ? { sessionId: options.sessionId } : {}) })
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
        /** @type {ResponsesWireError | undefined} */
        let failure
        const accessor = await hostCall(() => host.accessor(CHATGPT_PROVIDER, accountId), '取账号凭据的读写口')
        /** @type {AuthSource | undefined} */
        let source
        /** @type {{ accessToken: string, accountId: string } | undefined} */
        let auth
        if (accessor === undefined) {
          failure = new ChatgptWireError('这个 ChatGPT 账号没有保存的登录凭据，需要重新登录', 'AUTH')
        } else {
          source = authOf(accountId, accessor)
          try {
            auth = await source.get({ signal })
          } catch (error) {
            failure = tokenFailure(error, signal)
            if (failure.code === 'AUTH') await markLoginLost(accountId, failure.message)
          }
        }
        let resent = false
        while (failure === undefined && source !== undefined && auth !== undefined) {
          const account = accountId
          try {
            const request = buildRequest({ accessToken: auth.accessToken, accountId: auth.accountId, accountKey: account, model: rowFor(model, account), options, baseUrl, clientVersion: versionOf() })
            upstream = streamTurn({ fetch, request, signal, idleTimeoutMs, report, onHalt, onResponseHeaders: (_status, headers) => noteHeaders(account, headers) })
          } catch (error) {
            failure = asWireError(error, 'ChatGPT 请求组不起来')
            break
          }
          /** 第一个内容块之前到的用量块（只留一个）。 @type {any} */
          let usage
          /** @type {IteratorResult<any, void>} */
          let first
          try {
            for (;;) {
              first = await upstream.next()
              if (first.done === true || first.value?.type !== 'usage') break
              usage = first.value
            }
          } catch (error) {
            upstream = null
            const wire = asWireError(error, 'ChatGPT 请求失败')
            if (wire.code === 'AUTH' && wire.failure.status === 401 && !resent) {
              // 401 只会出现在流开始之前：强制刷新一次，用新令牌重发一次。
              resent = true
              try {
                auth = await source.refresh(auth.accessToken, { signal })
                continue
              } catch (refreshError) {
                failure = tokenFailure(refreshError, signal)
                if (failure.code === 'AUTH') await markLoginLost(account, failure.message)
                break
              }
            }
            failure = wire
            if (wire.code === 'AUTH' && resent) await markLoginLost(account, 'ChatGPT 在刷新令牌之后仍然拒绝这个账号（HTTP 401），需要重新登录')
            break
          }
          if (first.done === true) {
            upstream = null
            failure = new ChatgptWireError('ChatGPT 没有返回任何内容', 'STREAM_CLOSED')
            break
          }
          // 第一个内容块：从此不再换号、不再重发。
          await hostCall(() => host.commit(binding.bindingId), '记录开始产出')
          if (usage !== undefined) {
            parked = true
            yield usage
            parked = false
          }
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
            const wire = asWireError(error, 'ChatGPT 请求失败')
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
        const final = /** @type {ResponsesWireError} */ (failure)
        if (signal?.aborted || final.code === 'ABORTED') throw signal?.aborted ? aborted(signal.reason) : final
        /** @type {{ action: 'switch' | 'throw', accountId?: string }} */
        let decision
        try {
          decision = await host.failBeforeOutput(binding.bindingId, selectorError(final))
        } catch (recordError) {
          // 记不下（绑定已被放掉、服务没就绪）：不换号，把上游的失败原样交给 DSH。
          report(recordError, '记录产出之前的失败')
          throw final
        }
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
    return resolvedInfo(provider, model, rows.find((entry) => entry.id === model) ?? FALLBACK_MODELS.find((entry) => entry.id === model))
  }

  return {
    /** @param {string} provider */
    providerInfo(provider) {
      return { id: provider, name: pickerName }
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
    /** 选择器里能选的模型：池里没有能用的账号、在插件里被停用、或 allowlist 不放行任何启用账号的模型不列。 @param {string} provider */
    async listModels(provider) {
      if (disposed) return []
      const rows = (await listingRows()).filter(listable)
      const allowed = new Set(rows.length === 0 ? [] : await host.usableModels(CHATGPT_PROVIDER, rows.map((row) => row.id), pool))
      return rows.filter((row) => allowed.has(row.id)).map((row) => {
        const resolved = modelInfo(provider, row)
        return { provider, id: resolved.id, name: resolved.name, ...(resolved.description === undefined ? {} : { description: resolved.description }), inputModalities: INPUT_MODALITIES }
      })
    },
    resolveModel,
    /** 模型信息与之后的 stream 绑在同一个适配器上（这个适配器没有会换代的连接配置）。 @param {string} provider @param {string} model @param {AbortSignal} [signal] */
    async prepareCall(provider, model, signal) {
      const resolved = await resolveModel(provider, model, signal)
      return { model: resolved, stream: (/** @type {any} */ request) => run(request) }
    },
    /** @param {any} request DSH 的 GenerateOptions */
    stream(request) {
      return run(request)
    },
    /** 插件卸载时调用：之后的调用直接失败；进行中的流各自照常收尾；不再听版本变化。 */
    dispose() {
      disposed = true
      unsubscribe()
      listing = []
    },
  }
}
