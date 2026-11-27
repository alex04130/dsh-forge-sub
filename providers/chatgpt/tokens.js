// providers/chatgpt/tokens：每个 ChatGPT 账号的令牌管理——给出能用的 access token，该刷新时刷新。
//
// 从 providers/grok/tokens.js 复制改写，没有直接引用它：那份从 ./oauth.js 直接引 xAI 的刷新与凭据包，没有注入的口子；
// 而且两家的重试规则不同（xAI 有约 60 秒的轮换宽限期，同一把 refresh token 在时限内重试是安全的；OpenAI 没有公开的宽限期）。
// 单飞、与调用方脱钩、先写回、写队列不被卡死、失败冷却这几条保证与 Grok 那份相同，测试也照它写。
// 凭据包的读写与刷新请求经 codec 注入（缺省是常规登录的 codexTokenCodec），以后 SIWC 换一套 codec 即可。
//
// OpenAI 的 refresh token 是一次性的：用过就作废，再用会回 refresh_token_reused。所以：
//   - 每个账号同时只有一次刷新在跑，后来的调用加入它；刷新开始时重读一次存储，别人已经换过就直接用。
//   - 刷新与调用方脱钩：调用方取消只是自己不再等，刷新照常跑完、照常写回；它有自己的时限。
//   - 一次刷新只发一个请求，不盲目重试：断网、超时、读不出的响应都可能是服务端已经换了令牌而我们没收到，
//     拿旧的再发一次只会撞上 refresh_token_reused、把账号弄成要重新登录。失败就冷却，凭据保留，冷却过后下一次取令牌再试。
//     服务端明确没处理的（429、5xx、挑战页）在 maxAttempts 大于 1 时可以在同一次里再试；缺省 1。
//   - refresh_token_reused 先重读存储：存储里已经是另一把（别的进程、或一次迟到的写刚换过），就采用它，不算失败。
//   - 服务端换了 refresh token 却没给能用的 access token：新的那把先存下来，再用它试一次（换了一把令牌，不算盲目重试）。
//   - 轮换出来的一对令牌先经 accessor 写回，再放等待者继续。
//   - 提前刷新时手里的 access token 若还能撑过一次刷新的总时限，调用方不等：刷新在后台跑完并写回。快到期了才等。
//   - 刷新失败而手里的 access token 还能用（至少还有几秒）时，照样把它给出去。
//   - 401 之后的强制刷新先比对存储：存的已经不是被拒的那个，就说明别人刷新过了，不再刷第二次。
//
// 写回失败怎么办（服务端已经换了令牌，旧的那把 refresh token 已经作废）：
//   新的一对留在本进程内存里（pending），之后取令牌都用它，并在取令牌时补写；同一时间只有一次补写在跑，
//   上一次失败了（卡住超时、或存储直接拒绝）就隔一段再试（间隔逐次加倍），存储一直坏着时也不会每一步都去写。同一对只告警一次。
//   一次写入卡住不会堵死这个账号之后的写：过了时限，写队列照常往下走。
//   存储里一旦出现不是本进程写的凭据（比如用户重新登录了），或者宿主说这一条已经不归这个账号，以存储为准，丢掉内存里的。
//   进程在写成之前退出，这次轮换就丢了，这个账号之后需要重新登录——这是唯一会丢的情形，会经 logger 告警。
//
// 读存储也有时限，而且同一账号同时只有一次读在跑：存储卡住时，挂着不回的读不随取令牌的次数增长（见 readStored）。
// 取令牌时顺带交出凭据包里不是秘密的账号 id（codec.accountId，请求头要它），调用方不必为它再读一次存储。
//
// 本模块不直接碰存储：每个账号给一个 accessor { read(), write(value) }，绑定到 DSH 凭据库里这个账号的那一条。
// 内存里按账号只留：进行中的刷新与读、未写回的那一对、冷却时间，以及若干 refresh token 的指纹（SHA-256 前缀，不是令牌本身）。
// 存储里没有这个账号的凭据（移除之后迟到的一步、还没登录）时，内存里也不为它留任何东西。
import { createHash } from 'node:crypto'
import { codexTokenCodec, serverText } from './codex-oauth.js'

export const CHATGPT_AUTH_CODES = Object.freeze({
  NEEDS_LOGIN: 'NEEDS_LOGIN',
  TEMPORARILY_UNAVAILABLE: 'TEMPORARILY_UNAVAILABLE',
})

/**
 * 取令牌失败。code 是稳定的（CHATGPT_AUTH_CODES 之一）；消息与字段里不带任何令牌，也不带服务端原文。
 */
export class ChatgptAuthError extends Error {
  /**
   * @param {'NEEDS_LOGIN' | 'TEMPORARILY_UNAVAILABLE'} code
   * @param {string} message
   * @param {{ status?: number | null, oauthError?: string | null, outcome?: 'needs-login' | 'retry' | 'unknown', retryAfterMs?: number }} [details]
   */
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'ChatgptAuthError'
    this.code = code
    if (typeof details.status === 'number') this.status = details.status
    if (typeof details.oauthError === 'string') this.oauthError = details.oauthError
    if (details.outcome !== undefined) this.outcome = details.outcome
    if (typeof details.retryAfterMs === 'number') this.retryAfterMs = details.retryAfterMs
  }
}

/** @param {unknown} error @returns {error is ChatgptAuthError} */
export const isChatgptAuthError = (error) => error instanceof ChatgptAuthError

/**
 * accessor.write 以带这个 code 的错误拒绝，表示这一条凭据已经不归这个账号了（账号被移除、或重新登录写进了新凭据）。
 * 当作「存储里已经换了人」处理：不再重试，丢掉内存里的那一对。与 host/service.js 的读写口、Grok 那份用同一个码。
 */
export const CREDENTIAL_SUPERSEDED = 'CREDENTIAL_SUPERSEDED'

/**
 * 一套令牌编解码。凭据包至少有 accessToken、refreshToken、expiresAt（毫秒时间戳）。
 * refresh 只发一次请求、从不抛错，结果形状同 codex-oauth.js 的 RefreshResult；merge 把成功的结果并进凭据包。
 * accountId（可选）：凭据包里请求要带、但不是秘密的账号 id（常规登录是 chatgpt-account-id），随令牌一起交出。
 * @template {{ accessToken: string, refreshToken: string, expiresAt: number }} B
 * @typedef {{
 *   label: string,
 *   parse: (text: unknown) => B | null,
 *   build: (bundle: B) => string,
 *   refresh: (input: { bundle: B, fetch: import('./codex-oauth.js').FetchLike, now: () => number, timeoutMs: number }) => Promise<import('./codex-oauth.js').RefreshResult>,
 *   merge: (bundle: B, result: Extract<import('./codex-oauth.js').RefreshResult, { ok: true }>, at: number) => { bundle: B, warning?: string },
 *   accountId?: (bundle: B) => string | undefined,
 * }} TokenCodec
 */

/**
 * @typedef {{ read(): Promise<string | undefined>, write(value: string): Promise<void> }} CredentialAccessor
 * @typedef {{ accessToken: string, refreshToken: string, expiresAt: number }} Bundle
 * @typedef {{ accessToken: string, accountId?: string }} Grant  交给调用方的：access token 与（codec 给得出时）账号 id
 * @typedef {{ ok: true, grant: Grant } | { ok: false, error: ChatgptAuthError }} FlightResult
 * @typedef {{
 *   flight: Promise<FlightResult> | null,
 *   flightMode: 'expiring' | 'forced' | null,
 *   read: { promise: Promise<string | undefined>, startedAt: number } | null,
 *   readGap: number,
 *   pending: Bundle | null,
 *   latest: Bundle | null,
 *   writes: Promise<unknown>,
 *   retrying: boolean,
 *   retryAt: number,
 *   retryGap: number,
 *   warned: Bundle | null,
 *   lineage: string[],
 *   dead: string[],
 *   coolUntil: number,
 *   lastFailure: ChatgptAuthError | null,
 *   forgotten: boolean,
 * }} AccountState
 *   read / readGap：在跑的那一次读存储，以及它卡住之后隔多久才许另起一次（见 readStored）。
 *   latest：本进程最近轮换出的一对（一次超时的旧写入事后才落地时，据此把它补写回去）。
 *   lineage：本进程用过或写过的 refresh token 的指纹；dead：确认作废的。
 *   retrying / retryAt / retryGap：补写 pending 的节流（同时只有一次；失败后间隔逐次加倍）。
 *   warned：已经为哪一对告过警（同一对只告一次）。
 */

const LINEAGE_LIMIT = 8
const DEAD_LIMIT = 16
const MAX_RETRY_GAP_MS = 10 * 60_000
const STORAGE_TIMEOUT = 'STORAGE_TIMEOUT'

/** refresh token 的指纹：用来比对「存储里是不是这一把」，内存里不必再留令牌本身。 @param {string} token */
const fingerprint = (token) => createHash('sha256').update(token).digest('hex').slice(0, 32)
/** 一整对的指纹：服务端不轮换 refresh token 时，新的一对只有 access token 不同。 @param {Bundle} bundle */
const pairPrint = (bundle) => fingerprint(bundle.accessToken + '\n' + bundle.refreshToken)

/** @param {string[]} list @param {string} item @param {number} limit */
function remember(list, item, limit) {
  if (list.includes(item)) return
  list.push(item)
  if (list.length > limit) list.shift()
}

/** 有时限地等一个存储操作；超时只是不再等，操作本身不会被打断。 @template T @param {Promise<T>} promise @param {number} ms @param {string} what @returns {Promise<T>} */
function withTimeout(promise, ms, what) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error(what + '超时'), { code: STORAGE_TIMEOUT })), ms)
    promise.then((value) => { clearTimeout(timer); resolve(value) }, (error) => { clearTimeout(timer); reject(error) })
  })
}

/**
 * 等一个共享的结果，但调用方取消时只让自己离开；监听在结束时摘掉。
 * @template T @param {Promise<T>} promise @param {AbortSignal | undefined} signal @returns {Promise<T>}
 */
function awaitWithSignal(promise, signal) {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then((value) => { signal.removeEventListener('abort', onAbort); resolve(value) }, (error) => { signal.removeEventListener('abort', onAbort); reject(error) })
  })
}

/** 退避：200 毫秒起翻倍、上限 2 秒，带 ±50% 抖动。 @param {number} attempt @param {() => number} random */
const backoff = (attempt, random) => Math.min(2000, Math.max(200, Math.round(200 * 2 ** (attempt - 1) * (0.5 + random()))))

/**
 * @param {{
 *   codec?: TokenCodec<any>,
 *   fetch?: import('./codex-oauth.js').FetchLike,
 *   now?: () => number,
 *   monotonic?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 *   random?: () => number,
 *   accessorFor?: (accountKey: string) => CredentialAccessor | undefined,
 *   refreshMarginMs?: number,
 *   sendHorizonMs?: number,
 *   refreshTimeoutMs?: number,
 *   attemptTimeoutMs?: number,
 *   maxAttempts?: number,
 *   failureCooldownMs?: number,
 *   storageTimeoutMs?: number,
 *   issuer?: string,
 *   userAgent?: string,
 *   originator?: string,
 *   logger?: { warn: (...args: unknown[]) => void },
 * }} [options]
 *   codec：不给时用常规登录的 codexTokenCodec({ issuer, userAgent, originator })。
 *   refreshMarginMs：剩余寿命少于它就刷新（默认 5 分钟，同 Codex）。
 *   sendHorizonMs：刷新失败时，旧 access token 至少还剩这么久才照样给出去（默认 5 秒）。
 *   refreshTimeoutMs：一次刷新（含读存储、重读与换一把令牌再试）的总时限（默认 45 秒，同 Codex 的刷新请求时限）；
 *   attemptTimeoutMs：每个请求的时限（默认 30 秒）。
 *   maxAttempts：同一次刷新里，对服务端明确没处理的失败（429、5xx、挑战页）最多发几次（默认 1，即不重试）。
 *   failureCooldownMs：刷新失败后，这么久之内不再去打令牌接口（默认 15 秒；Retry-After 更长时以它为准）。
 */
export function createTokenManager(options = {}) {
  const fetch = options.fetch ?? globalThis.fetch
  const now = options.now ?? Date.now
  const monotonic = options.monotonic ?? (() => performance.now())
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const random = options.random ?? Math.random
  const refreshMarginMs = options.refreshMarginMs ?? 5 * 60_000
  const sendHorizonMs = options.sendHorizonMs ?? 5_000
  const refreshTimeoutMs = options.refreshTimeoutMs ?? 45_000
  const attemptTimeoutMs = options.attemptTimeoutMs ?? 30_000
  const maxAttempts = options.maxAttempts ?? 1
  const failureCooldownMs = options.failureCooldownMs ?? 15_000
  const storageTimeoutMs = options.storageTimeoutMs ?? 10_000
  const minAttemptMs = Math.min(1000, attemptTimeoutMs)
  const { logger } = options
  // 配置错了在构造时就报（issuer、originator 不合格时 codexTokenCodec 抛 TypeError）。
  /** @type {TokenCodec<any>} */
  const codec = options.codec ?? codexTokenCodec({ issuer: options.issuer, userAgent: options.userAgent, originator: options.originator })
  const label = codec.label

  /** @type {Map<string, AccountState>} */
  const accounts = new Map()

  /** @param {string} accountKey */
  function stateOf(accountKey) {
    let state = accounts.get(accountKey)
    if (state === undefined) {
      state = {
        flight: null, flightMode: null, read: null, readGap: storageTimeoutMs, pending: null, latest: null, writes: Promise.resolve(),
        retrying: false, retryAt: 0, retryGap: storageTimeoutMs, warned: null,
        lineage: [], dead: [], coolUntil: 0, lastFailure: null, forgotten: false,
      }
      accounts.set(accountKey, state)
    }
    state.forgotten = false
    return state
  }

  /** 交给调用方的那一份：access token，加上 codec 给得出的账号 id。 @param {Bundle} bundle @returns {Grant} */
  function grantOf(bundle) {
    const accountId = codec.accountId?.(bundle)
    return { accessToken: bundle.accessToken, ...(typeof accountId === 'string' && accountId !== '' ? { accountId } : {}) }
  }

  /**
   * 存储里没有这个账号能用的凭据（移除之后迟到的一步、还没登录、凭据坏了）：内存里也不为它留东西。
   * 刷新还在跑时只做个记号，它结束时随之删掉（同 forget）。
   * @param {string} accountKey @param {AccountState} state
   */
  function vacate(accountKey, state) {
    state.pending = null
    state.latest = null
    if (state.flight === null) {
      if (accounts.get(accountKey) === state) accounts.delete(accountKey)
    } else state.forgotten = true
  }

  /**
   * 读一次存储（load 与 adoptStored 用）。同一账号同时只有一次读在跑，后来的加入它，各自最多等 storageTimeoutMs。
   * 存储卡住不回时，挂着的读不随调用次数增长：在跑的那一次过了 readGap 还没回，才另起一次，readGap 随之加倍（上限 10 分钟）；
   * 任何一次读回来了（成功或报错）就恢复。since：只加入这个时刻之后才开始的读（refresh_token_reused 之后要看刷新之后的存储）。
   * 本进程写回之后与 forget 之后，在跑的那一次作废：之后的读看得到刚写的。
   * @param {AccountState} state @param {CredentialAccessor} accessor @param {number} [since]
   * @returns {Promise<string | undefined>}
   */
  function readStored(state, accessor, since = Number.NEGATIVE_INFINITY) {
    const at = monotonic()
    let shared = state.read
    if (shared === null || shared.startedAt < since || at - shared.startedAt >= state.readGap) {
      if (shared !== null && shared.startedAt >= since) state.readGap = Math.min(state.readGap * 2, MAX_RETRY_GAP_MS)
      /** @type {Promise<string | undefined>} */
      let promise
      try {
        promise = Promise.resolve(accessor.read())
      } catch (error) {
        promise = Promise.reject(error)
      }
      const entry = { promise, startedAt: at }
      state.read = entry
      shared = entry
      const settled = () => {
        if (state.read === entry) state.read = null
        state.readGap = storageTimeoutMs
      }
      promise.then(settled, settled)
    }
    return withTimeout(shared.promise, storageTimeoutMs, '读取凭据')
  }

  /** @param {string} accountKey @param {CredentialAccessor | undefined} accessor */
  function accessorOf(accountKey, accessor) {
    const resolved = accessor ?? options.accessorFor?.(accountKey)
    if (resolved === undefined || typeof resolved.read !== 'function' || typeof resolved.write !== 'function') throw new TypeError(label + ' 令牌管理需要这个账号的凭据 accessor')
    return resolved
  }

  /** 告警里抹掉相关令牌（存储层的错误文字里万一带了值）。 @param {string} accountKey @param {string} text @param {unknown} [error] @param {Bundle[]} [bundles] */
  const warn = (accountKey, text, error, bundles = []) => {
    const secrets = bundles.flatMap((bundle) => [bundle.accessToken, bundle.refreshToken])
    logger?.warn(`forge-subscription: ${label} 账号 ${accountKey} ${text}` + (error === undefined ? '' : '：' + (serverText(String(/** @type {any} */ (error)?.message ?? error), secrets) ?? '未知错误')))
  }

  /**
   * 把一对令牌写回存储。按账号排队，保证写入顺序就是发起顺序；写之前重读一次：
   * 存储里的若不是本进程经手过的凭据（别人写了新的，比如重新登录），就不覆盖。
   * @returns {Promise<'written' | 'superseded'>}
   */
  function commit(/** @type {AccountState} */ state, /** @type {CredentialAccessor} */ accessor, /** @type {Bundle} */ bundle) {
    const run = state.writes.then(async () => {
      const stored = codec.parse(await accessor.read())
      if (stored !== null && pairPrint(stored) === pairPrint(bundle)) return 'written'
      if (stored === null || !state.lineage.includes(fingerprint(stored.refreshToken))) return 'superseded'
      // 先记进谱系再写：一次超时的写入事后仍可能落地，到时要认得出那是自己写的。
      remember(state.lineage, fingerprint(bundle.refreshToken), LINEAGE_LIMIT)
      try {
        await accessor.write(codec.build(bundle))
      } catch (error) {
        if (/** @type {any} */ (error)?.code === CREDENTIAL_SUPERSEDED) return 'superseded'
        throw error
      }
      // 写之前开始的那次读可能还是旧值：之后取令牌的另起一次。
      state.read = null
      // 这一对若不是最新的（它超时之后才落地，盖住了后来轮换出的那一对），把最新的再写一遍。
      const latest = state.latest
      if (latest !== null && pairPrint(latest) !== pairPrint(bundle)) commit(state, accessor, latest).catch(() => {})
      return 'written'
    })
    // 一次读写卡住（存储层一直不回）不能堵死这个账号之后的写：过了时限队列照常往下走。
    // 之后的写入照样先重读再决定，凭据库自己也按先后落盘，所以顺序仍然安全。
    state.writes = withTimeout(run, storageTimeoutMs, '写回凭据').catch(() => {})
    return /** @type {Promise<'written' | 'superseded'>} */ (run)
  }

  /**
   * 保存一对新令牌：先放进内存，再写回；写不成就留在内存里，之后再写。从不抛错。
   * 结果：written 写成了；superseded 存储里已经不是这一串（账号被移除、或重新登录写进了新的），没写；unsaved 没写成、留在内存里。
   * @param {string} accountKey @param {AccountState} state @param {CredentialAccessor} accessor @param {Bundle} bundle
   * @returns {Promise<'written' | 'superseded' | 'unsaved'>}
   */
  async function save(accountKey, state, accessor, bundle) {
    state.pending = bundle
    state.latest = bundle
    try {
      const outcome = await withTimeout(commit(state, accessor, bundle), storageTimeoutMs, '写回凭据')
      if (state.pending === bundle) state.pending = null
      if (outcome === 'superseded') warn(accountKey, '的凭据在刷新期间被别处更新了，以存储里的为准')
      return outcome
    } catch (error) {
      state.warned = bundle
      warn(accountKey, '刷新出的新令牌没能写回凭据库，先留在内存里，之后取令牌时再写', error, [bundle])
      return 'unsaved'
    }
  }

  /**
   * 补写内存里那一对。不等它：令牌照用。同一时间只有一次在跑；上一次失败了（卡住超时，或存储直接拒绝：磁盘满、没权限）
   * 就隔一段再试，间隔从 storageTimeoutMs 起逐次加倍、上限 10 分钟，写成了再复原。同一对只告警一次。
   * @param {string} accountKey @param {AccountState} state @param {CredentialAccessor} accessor @param {Bundle} pending
   */
  function retryWrite(accountKey, state, accessor, pending) {
    if (state.retrying || monotonic() < state.retryAt) return
    state.retrying = true
    withTimeout(commit(state, accessor, pending), storageTimeoutMs, '写回凭据').then((outcome) => {
      state.retryAt = 0
      state.retryGap = storageTimeoutMs
      if (state.pending === pending) state.pending = null
      if (outcome === 'superseded') warn(accountKey, '的凭据已被别处更新，丢掉内存里未写回的那一对')
    }, (error) => {
      state.retryAt = monotonic() + state.retryGap
      state.retryGap = Math.min(state.retryGap * 2, MAX_RETRY_GAP_MS)
      if (state.warned === pending) return
      state.warned = pending
      warn(accountKey, '未写回的新令牌仍没能写回凭据库，之后取令牌时再试', error, [pending])
    }).finally(() => { state.retrying = false })
  }

  /**
   * 读出当前该用的凭据：存储里的，或者存储落后于本进程时内存里那一对（顺便再试着写回一次）。
   * @param {string} accountKey @param {AccountState} state @param {CredentialAccessor} accessor
   * @param {number} [since] 只认这个时刻之后才开始的读（见 readStored）
   * @returns {Promise<Bundle>}
   */
  async function load(accountKey, state, accessor, since) {
    /** @type {string | undefined} */
    let raw
    try {
      raw = await readStored(state, accessor, since)
    } catch (error) {
      warn(accountKey, '的凭据读不出来', error, state.pending === null ? [] : [state.pending])
      throw new ChatgptAuthError(CHATGPT_AUTH_CODES.TEMPORARILY_UNAVAILABLE, '读取 ' + label + ' 凭据失败')
    }
    if (raw === undefined || raw === null || raw === '') {
      vacate(accountKey, state)
      throw new ChatgptAuthError(CHATGPT_AUTH_CODES.NEEDS_LOGIN, '没有 ' + label + ' 登录凭据，需要登录')
    }
    const stored = codec.parse(raw)
    if (stored === null) {
      vacate(accountKey, state)
      throw new ChatgptAuthError(CHATGPT_AUTH_CODES.NEEDS_LOGIN, '保存的 ' + label + ' 凭据无法解析，需要重新登录')
    }
    let current = stored
    const pending = state.pending
    if (pending !== null) {
      if (pairPrint(stored) === pairPrint(pending)) state.pending = null
      else if (state.lineage.includes(fingerprint(stored.refreshToken))) {
        current = pending
        retryWrite(accountKey, state, accessor, pending)
      } else state.pending = null
    }
    if (state.dead.includes(fingerprint(current.refreshToken))) throw new ChatgptAuthError(CHATGPT_AUTH_CODES.NEEDS_LOGIN, label + ' 登录已失效，需要重新登录', { outcome: 'needs-login' })
    return current
  }

  /**
   * refresh_token_reused 之后重读存储：存储里是一把本进程没用过也没写过、也没作废的 refresh token（别的进程、或别处刚换过），
   * 就以它为准。读不出、读到的还是这一把或本进程经手过的旧的，返回 null。
   * @param {string} accountKey @param {AccountState} state @param {CredentialAccessor} accessor
   * @param {number} since 只认这个时刻之后才开始的读（刷新请求发出之前的读看不到别处的轮换）
   * @returns {Promise<Bundle | null>}
   */
  async function adoptStored(accountKey, state, accessor, since) {
    /** @type {string | undefined} */
    let raw
    try {
      raw = await readStored(state, accessor, since)
    } catch (error) {
      warn(accountKey, '的凭据在 refresh_token_reused 之后重读失败', error)
      return null
    }
    const stored = codec.parse(raw)
    if (stored === null) return null
    const print = fingerprint(stored.refreshToken)
    if (state.lineage.includes(print) || state.dead.includes(print)) return null
    // 以存储为准：本进程手里那一对（未写回的、最近轮换的）都已过时，不再补写。
    state.pending = null
    state.latest = null
    return stored
  }

  /**
   * 一次刷新的请求部分：缺省只发一个请求；服务端明确没处理（retry 类）且 maxAttempts 大于 1 时退避再试。
   * 服务端换了 refresh token 却没给 access token：先存下新的那把，再用它试一次（只此一次）。
   * @param {string} accountKey @param {AccountState} state @param {CredentialAccessor} accessor @param {Bundle} start @param {number} began
   * @returns {Promise<{ result: import('./codex-oauth.js').RefreshResult | null, current: Bundle }>}
   */
  async function requestRefresh(accountKey, state, accessor, start, began) {
    let current = start
    /** @type {import('./codex-oauth.js').RefreshResult | null} */
    let last = null
    let attempt = 0
    let switched = false
    for (;;) {
      const remaining = refreshTimeoutMs - (monotonic() - began)
      if (remaining <= 0) break
      attempt += 1
      remember(state.lineage, fingerprint(current.refreshToken), LINEAGE_LIMIT)
      last = await codec.refresh({ bundle: current, fetch, now, timeoutMs: Math.min(attemptTimeoutMs, remaining) })
      if (last.ok) return { result: last, current }
      if (last.refreshToken !== undefined) {
        // 旧的那把已经作废：新的这把先存下来。
        current = { ...current, refreshToken: last.refreshToken, expiresAt: 0 }
        await save(accountKey, state, accessor, current)
        if (switched) break
        switched = true
        continue
      }
      if (last.kind !== 'retry' || attempt >= maxAttempts) break
      const wait = last.retryAfterMs ?? backoff(attempt, random)
      if (refreshTimeoutMs - (monotonic() - began) - wait < minAttemptMs) break
      await sleep(wait)
    }
    return { result: last, current }
  }

  /**
   * 一次刷新（单飞）。与调用方完全脱钩，从不拒绝：结果是 { ok, accessToken } 或 { ok: false, error }。
   * @param {string} accountKey @param {AccountState} state @param {CredentialAccessor} accessor
   * @param {'expiring' | 'forced'} mode @param {string | undefined} rejected forced 时被服务端拒掉的那个 access token
   * @returns {Promise<FlightResult>}
   */
  async function fly(accountKey, state, accessor, mode, rejected) {
    const current = await load(accountKey, state, accessor)
    // 重读之后再判断一次：等待期间别人可能已经刷新过了。
    if (mode === 'expiring' && current.expiresAt - now() > refreshMarginMs) return { ok: true, grant: grantOf(current) }
    if (mode === 'forced' && current.accessToken !== rejected) return { ok: true, grant: grantOf(current) }

    const coolLeft = state.coolUntil - monotonic()
    if (coolLeft > 0) {
      if (mode === 'expiring' && current.expiresAt - now() > sendHorizonMs) return { ok: true, grant: grantOf(current) }
      const reason = state.lastFailure?.message ?? label + ' 令牌刷新暂时失败'
      return { ok: false, error: new ChatgptAuthError(CHATGPT_AUTH_CODES.TEMPORARILY_UNAVAILABLE, reason + '（稍后自动重试）', { retryAfterMs: Math.ceil(coolLeft), ...(state.lastFailure?.outcome === undefined ? {} : { outcome: state.lastFailure.outcome }) }) }
    }

    // 时限从真正要发请求时算起（读存储有它自己的时限）；refresh_token_reused 之后换一把再试也算在这一次里。
    const began = monotonic()
    let { result, current: latest } = await requestRefresh(accountKey, state, accessor, current, began)
    if (result !== null && !result.ok && result.kind === 'needs-login' && result.error === 'refresh_token_reused') {
      const adopted = await adoptStored(accountKey, state, accessor, began)
      if (adopted !== null) {
        const usable = adopted.expiresAt - now() > (mode === 'expiring' ? refreshMarginMs : sendHorizonMs) && (mode !== 'forced' || adopted.accessToken !== rejected)
        if (usable) {
          state.coolUntil = 0
          state.lastFailure = null
          return { ok: true, grant: grantOf(adopted) }
        }
        ;({ result, current: latest } = await requestRefresh(accountKey, state, accessor, adopted, began))
      }
    }

    if (result !== null && result.ok) {
      const merged = codec.merge(latest, result, now())
      if (merged.warning !== undefined) warn(accountKey, merged.warning)
      const saved = await save(accountKey, state, accessor, merged.bundle)
      state.coolUntil = 0
      state.lastFailure = null
      if (saved === 'superseded') {
        // 刷新期间账号被移除、或重新登录写进了新的：轮换出的这一对不交出去（不能拿它在已移除的账号上发请求），
        // 以存储为准——空了就是要登录，换了一串就用新的那一串。只认写回之后才开始的读。
        // 存储里若还是本进程刚轮换掉的那一串（宿主说这一条已不归这个账号、存储却还没变），它已经用过，不能再交出去。
        const stored = await load(accountKey, state, accessor, monotonic())
        if (state.lineage.includes(fingerprint(stored.refreshToken))) {
          return { ok: false, error: new ChatgptAuthError(CHATGPT_AUTH_CODES.NEEDS_LOGIN, label + ' 的这条凭据已经不归这个账号了（账号被移除或重新登录过）', { outcome: 'needs-login' }) }
        }
        return { ok: true, grant: grantOf(stored) }
      }
      return { ok: true, grant: grantOf(merged.bundle) }
    }

    if (result !== null && result.kind === 'needs-login') {
      // 这一串里的每一把都已作废（用过的、或被服务端明确拒绝的）：再遇到它们就直接要求登录，不再去打令牌接口。
      for (const print of [...state.lineage, fingerprint(latest.refreshToken)]) remember(state.dead, print, DEAD_LIMIT)
      state.pending = null
      return { ok: false, error: new ChatgptAuthError(CHATGPT_AUTH_CODES.NEEDS_LOGIN, label + ' 登录已失效，需要重新登录：' + result.message, { status: result.status, oauthError: result.error, outcome: 'needs-login' }) }
    }

    const error = result === null
      ? new ChatgptAuthError(CHATGPT_AUTH_CODES.TEMPORARILY_UNAVAILABLE, label + ' 令牌刷新超出时限', { retryAfterMs: failureCooldownMs })
      : new ChatgptAuthError(CHATGPT_AUTH_CODES.TEMPORARILY_UNAVAILABLE, label + ' 令牌刷新暂时失败：' + result.message, {
        status: result.status, oauthError: result.error, outcome: result.kind,
        retryAfterMs: Math.max(failureCooldownMs, result.retryAfterMs ?? 0),
      })
    state.coolUntil = monotonic() + Math.max(failureCooldownMs, result?.ok === false ? (result.retryAfterMs ?? 0) : 0)
    state.lastFailure = error
    if (mode === 'expiring' && latest.expiresAt - now() > sendHorizonMs) {
      warn(accountKey, '刷新令牌失败，先用还没过期的旧 access token', error)
      return { ok: true, grant: grantOf(latest) }
    }
    return { ok: false, error }
  }

  /** @param {string} accountKey @param {AccountState} state @param {CredentialAccessor} accessor @param {'expiring' | 'forced'} mode @param {string} [rejected] */
  function startFlight(accountKey, state, accessor, mode, rejected) {
    /** @type {Promise<FlightResult>} */
    const flight = fly(accountKey, state, accessor, mode, rejected).catch((/** @type {any} */ error) => {
      if (isChatgptAuthError(error)) return { ok: false, error }
      warn(accountKey, '刷新令牌时出了意外的错', error)
      return { ok: false, error: new ChatgptAuthError(CHATGPT_AUTH_CODES.TEMPORARILY_UNAVAILABLE, label + ' 令牌刷新出错') }
    })
    state.flight = flight
    state.flightMode = mode
    flight.then(() => {
      if (state.flight === flight) { state.flight = null; state.flightMode = null }
      if (state.forgotten && state.flight === null && accounts.get(accountKey) === state) accounts.delete(accountKey)
    })
    return flight
  }

  /** @param {FlightResult} result @returns {Grant} */
  const unwrap = (result) => {
    if (result.ok) return result.grant
    throw result.error
  }

  /**
   * 给出一个能用的 access token（连同 codec 给得出的账号 id）；剩余寿命少于 refreshMarginMs 时刷新。手里这个还能撑过一次刷新的总时限
   * （refreshTimeoutMs + sendHorizonMs）时不等刷新，它在后台跑完并写回；快到期了才等。
   * signal 只管调用方自己的等待：取消后这里立刻以 signal.reason 拒绝，进行中的刷新与读存储不受影响。
   * @param {string} accountKey
   * @param {CredentialAccessor} [accessor] 不给时用 options.accessorFor(accountKey)
   * @param {{ signal?: AbortSignal }} [callOptions]
   * @returns {Promise<Grant>}
   */
  async function getAuth(accountKey, accessor, callOptions = {}) {
    const { signal } = callOptions
    signal?.throwIfAborted()
    const resolved = accessorOf(accountKey, accessor)
    const state = stateOf(accountKey)
    // 强制刷新在跑：存着的那个刚被服务端拒过，等它的结果。
    if (state.flight !== null && state.flightMode === 'forced') return unwrap(await awaitWithSignal(state.flight, signal))
    const current = await awaitWithSignal(load(accountKey, state, resolved), signal)
    const left = current.expiresAt - now()
    if (left > refreshMarginMs && state.flight === null) return grantOf(current)
    const flight = state.flight ?? startFlight(accountKey, state, resolved, 'expiring')
    if (left > refreshTimeoutMs + sendHorizonMs && state.flightMode !== 'forced') return grantOf(current)
    return unwrap(await awaitWithSignal(flight, signal))
  }

  /**
   * 同 getAuth，只给 access token。
   * @param {string} accountKey @param {CredentialAccessor} [accessor] @param {{ signal?: AbortSignal }} [callOptions]
   * @returns {Promise<string>}
   */
  async function getValid(accountKey, accessor, callOptions = {}) {
    return (await getAuth(accountKey, accessor, callOptions)).accessToken
  }

  /**
   * 收到 401 之后调用：强制刷新一次。若存储里的 access token 已经不是被拒的那个（别人刷新过了），直接给出它，不再刷新。
   * 只在 401 时调用：403、429（额度、权限、工作区）不是令牌的问题，刷新只会白白轮换一次一次性的 refresh token。
   * @param {string} accountKey
   * @param {string} rejectedAccessToken 刚被服务端拒绝的 access token
   * @param {CredentialAccessor} [accessor]
   * @param {{ signal?: AbortSignal }} [callOptions]
   * @returns {Promise<Grant>}
   */
  async function refreshAuth(accountKey, rejectedAccessToken, accessor, callOptions = {}) {
    const { signal } = callOptions
    signal?.throwIfAborted()
    if (typeof rejectedAccessToken !== 'string' || rejectedAccessToken === '') throw new TypeError('forceRefresh 需要刚被拒绝的那个 access token')
    const resolved = accessorOf(accountKey, accessor)
    const state = stateOf(accountKey)
    // 先等进行中的刷新结束，再起自己的：自己的那次开头会重读存储并比对，别人已经换过就不会再打令牌接口。
    while (state.flight !== null) await awaitWithSignal(state.flight, signal)
    return unwrap(await awaitWithSignal(startFlight(accountKey, state, resolved, 'forced', rejectedAccessToken), signal))
  }

  /**
   * 同 refreshAuth，只给 access token。
   * @param {string} accountKey @param {string} rejectedAccessToken @param {CredentialAccessor} [accessor] @param {{ signal?: AbortSignal }} [callOptions]
   * @returns {Promise<string>}
   */
  async function forceRefresh(accountKey, rejectedAccessToken, accessor, callOptions = {}) {
    return (await refreshAuth(accountKey, rejectedAccessToken, accessor, callOptions)).accessToken
  }

  /** 不含任何秘密的状态，给诊断与面板用。 @param {string} accountKey */
  function inspect(accountKey) {
    const state = accounts.get(accountKey)
    if (state === undefined) return { refreshing: false, unsaved: false, coolingDownMs: 0 }
    return { refreshing: state.flight !== null, unsaved: state.pending !== null, coolingDownMs: Math.max(0, Math.ceil(state.coolUntil - monotonic())) }
  }

  /**
   * 账号被移除或重新登录（新凭据已写入）之后调用，丢掉这个账号在内存里的一切，包括未写回的那一对。
   * 刷新还在跑时留下它和写队列，让它照常结束：它写回前会重读存储，发现已经换了就不覆盖；结束后这一项随之删掉。
   * @param {string} accountKey
   */
  function forget(accountKey) {
    const state = accounts.get(accountKey)
    if (state === undefined) return
    if (state.flight === null) { accounts.delete(accountKey); return }
    // 在跑的那一次读也作废：之后的读要看到新登录写进去的。
    Object.assign(state, { read: null, pending: null, latest: null, warned: null, lineage: [], dead: [], coolUntil: 0, lastFailure: null, forgotten: true })
  }

  return { getAuth, getValid, refreshAuth, forceRefresh, inspect, forget, size: () => accounts.size }
}
