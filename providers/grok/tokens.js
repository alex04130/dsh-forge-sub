// providers/grok/tokens：每个 Grok 账号的令牌管理——给出能用的 access token，该刷新时刷新。
//
// xAI 的 refresh token 是一次性的：用过即作废，过了大约 60 秒的宽限期再用，整串令牌都会被吊销。所以：
//   - 每个账号同时只有一次刷新在跑，后来的调用加入它；刷新开始时重读一次存储，别人已经换过就直接用。
//   - 刷新与调用方脱钩：调用方取消只是自己不再等，刷新照常跑完、照常写回；它有自己的总时限（30 秒，远在宽限期内）。
//   - 轮换出来的一对令牌先经 accessor 写回，再放等待者继续。
//   - 提前刷新时手里的 access token 若还能撑过一次刷新的总时限，调用方不等：刷新在后台跑，这次先用旧的
//     （令牌接口慢或卡住时，不至于每一步都陪着等满 30 秒）。快到期了才等。
//   - 只有 invalid_grant / invalid_client 算「需要重新登录」；429、5xx、挑战页、断网都保留凭据，冷却一会儿再试。
//     刷新失败而手里的 access token 还能用（至少还有几秒）时，照样把它给出去。
//   - 401 之后的强制刷新先比对存储：存的已经不是被拒的那个，就说明别人刷新过了，不再刷第二次。
//
// 写回失败怎么办（服务器已经换了令牌，旧的那把 refresh token 已经作废）：
//   新的一对留在本进程内存里（pending），之后取令牌都用它，并在取令牌时补写；同一时间只有一次补写在跑，
//   上一次卡住超时了就隔一段再试（间隔逐次加倍），存储一直卡着时也不会越堆越多。同一对只告警一次。
//   一次写入卡住不会堵死这个账号之后的写：过了时限，写队列照常往下走。
//   存储里一旦出现不是本进程写的凭据（比如用户重新登录了），或者宿主说这一条已经不归这个账号，以存储为准，丢掉内存里的。
//   进程在写成之前退出，这次轮换就丢了，这个账号之后需要重新登录——这是唯一会丢的情形，会经 logger 告警。
//
// 本模块不直接碰存储：每个账号给一个 accessor { read(), write(value) }，绑定到 DSH 凭据库里这个账号的那一条。
// 内存里按账号只留：进行中的刷新、未写回的那一对、冷却时间，以及若干 refresh token 的指纹（SHA-256 前缀，不是令牌本身）。
import { createHash } from 'node:crypto'
import { buildBundle, parseBundle, refreshTokens, resolveIssuer, serverText } from './oauth.js'

export const GROK_AUTH_CODES = Object.freeze({
  NEEDS_LOGIN: 'NEEDS_LOGIN',
  TEMPORARILY_UNAVAILABLE: 'TEMPORARILY_UNAVAILABLE',
})

/**
 * 取令牌失败。code 是稳定的（GROK_AUTH_CODES 之一）；消息与字段里不带任何令牌。
 */
export class GrokAuthError extends Error {
  /**
   * @param {'NEEDS_LOGIN' | 'TEMPORARILY_UNAVAILABLE'} code
   * @param {string} message
   * @param {{ status?: number | null, oauthError?: string | null, outcome?: 'needs-login' | 'retry' | 'unknown', retryAfterMs?: number }} [details]
   */
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'GrokAuthError'
    this.code = code
    if (typeof details.status === 'number') this.status = details.status
    if (typeof details.oauthError === 'string') this.oauthError = details.oauthError
    if (details.outcome !== undefined) this.outcome = details.outcome
    if (typeof details.retryAfterMs === 'number') this.retryAfterMs = details.retryAfterMs
  }
}

/** @param {unknown} error @returns {error is GrokAuthError} */
export const isGrokAuthError = (error) => error instanceof GrokAuthError

/**
 * accessor.write 以带这个 code 的错误拒绝，表示这一条凭据已经不归这个账号了（账号被移除、或重新登录写进了新凭据）。
 * 当作「存储里已经换了人」处理：不再重试，丢掉内存里的那一对。
 */
export const CREDENTIAL_SUPERSEDED = 'CREDENTIAL_SUPERSEDED'

/**
 * @typedef {{ read(): Promise<string | undefined>, write(value: string): Promise<void> }} CredentialAccessor
 * @typedef {import('./oauth.js').GrokBundle} GrokBundle
 * @typedef {{ ok: true, accessToken: string } | { ok: false, error: GrokAuthError }} FlightResult
 * @typedef {{
 *   flight: Promise<FlightResult> | null,
 *   flightMode: 'expiring' | 'forced' | null,
 *   pending: GrokBundle | null,
 *   latest: GrokBundle | null,
 *   writes: Promise<unknown>,
 *   retrying: boolean,
 *   retryAt: number,
 *   retryGap: number,
 *   warned: GrokBundle | null,
 *   lineage: string[],
 *   dead: string[],
 *   coolUntil: number,
 *   lastFailure: GrokAuthError | null,
 *   forgotten: boolean,
 * }} AccountState
 *   latest：本进程最近轮换出的一对（一次超时的旧写入事后才落地时，据此把它补写回去）。
 *   retrying / retryAt / retryGap：补写 pending 的节流（同时只有一次；卡住超时后间隔逐次加倍）。
 *   warned：已经为哪一对告过警（同一对只告一次）。
 */

const LINEAGE_LIMIT = 8
const DEAD_LIMIT = 16
const MAX_RETRY_GAP_MS = 10 * 60_000
const STORAGE_TIMEOUT = 'STORAGE_TIMEOUT'

/** refresh token 的指纹：用来比对「存储里是不是这一把」，内存里不必再留令牌本身。 @param {string} token */
const fingerprint = (token) => createHash('sha256').update(token).digest('hex').slice(0, 32)
/** 一整对的指纹：服务器不轮换 refresh token 时，新的一对只有 access token 不同。 @param {GrokBundle} bundle */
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

/** 退避：200 毫秒起翻倍、上限 2 秒，带 ±50% 抖动（与 Grok Build 的刷新重试同量级）。 @param {number} attempt @param {() => number} random */
const backoff = (attempt, random) => Math.min(2000, Math.max(200, Math.round(200 * 2 ** (attempt - 1) * (0.5 + random()))))

/**
 * @param {{
 *   fetch?: import('./oauth.js').FetchLike,
 *   now?: () => number,
 *   monotonic?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 *   random?: () => number,
 *   accessorFor?: (accountKey: string) => CredentialAccessor,
 *   refreshMarginMs?: number,
 *   sendHorizonMs?: number,
 *   refreshTimeoutMs?: number,
 *   attemptTimeoutMs?: number,
 *   maxAttempts?: number,
 *   failureCooldownMs?: number,
 *   storageTimeoutMs?: number,
 *   issuer?: string,
 *   userAgent?: string,
 *   logger?: { warn: (...args: unknown[]) => void },
 * }} [options]
 *   refreshMarginMs：剩余寿命少于它就刷新（默认 5 分钟）。
 *   sendHorizonMs：刷新失败时，旧 access token 至少还剩这么久才照样给出去（默认 5 秒，同 Grok Build）。
 *   refreshTimeoutMs：一次刷新（含重试）的总时限（默认 30 秒）；attemptTimeoutMs：每次请求的时限（默认 15 秒）。
 *   failureCooldownMs：刷新暂时失败后，这么久之内不再去打令牌接口（默认 15 秒；Retry-After 更长时以它为准）。
 */
export function createTokenManager(options = {}) {
  const fetch = options.fetch ?? globalThis.fetch
  const now = options.now ?? Date.now
  const monotonic = options.monotonic ?? (() => performance.now())
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const random = options.random ?? Math.random
  const refreshMarginMs = options.refreshMarginMs ?? 5 * 60_000
  const sendHorizonMs = options.sendHorizonMs ?? 5_000
  const refreshTimeoutMs = options.refreshTimeoutMs ?? 30_000
  const attemptTimeoutMs = options.attemptTimeoutMs ?? 15_000
  const maxAttempts = options.maxAttempts ?? 3
  const failureCooldownMs = options.failureCooldownMs ?? 15_000
  const storageTimeoutMs = options.storageTimeoutMs ?? 10_000
  const minAttemptMs = Math.min(1000, attemptTimeoutMs)
  const { logger } = options
  // 配置错了在构造时就报，不要等到第一次刷新才在后台悄悄失败。
  const issuer = resolveIssuer(options.issuer)

  /** @type {Map<string, AccountState>} */
  const accounts = new Map()

  /** @param {string} accountKey */
  function stateOf(accountKey) {
    let state = accounts.get(accountKey)
    if (state === undefined) {
      state = {
        flight: null, flightMode: null, pending: null, latest: null, writes: Promise.resolve(),
        retrying: false, retryAt: 0, retryGap: storageTimeoutMs, warned: null,
        lineage: [], dead: [], coolUntil: 0, lastFailure: null, forgotten: false,
      }
      accounts.set(accountKey, state)
    }
    state.forgotten = false
    return state
  }

  /** @param {string} accountKey @param {CredentialAccessor | undefined} accessor */
  function accessorOf(accountKey, accessor) {
    const resolved = accessor ?? options.accessorFor?.(accountKey)
    if (resolved === undefined || typeof resolved.read !== 'function' || typeof resolved.write !== 'function') throw new TypeError('Grok 令牌管理需要这个账号的凭据 accessor')
    return resolved
  }

  /** 告警里抹掉相关令牌（存储层的错误文字里万一带了值）。 @param {string} accountKey @param {string} text @param {unknown} [error] @param {GrokBundle[]} [bundles] */
  const warn = (accountKey, text, error, bundles = []) => {
    const secrets = bundles.flatMap((bundle) => [bundle.accessToken, bundle.refreshToken])
    logger?.warn(`forge-subscription: Grok 账号 ${accountKey} ${text}` + (error === undefined ? '' : '：' + (serverText(String(/** @type {any} */ (error)?.message ?? error), secrets) ?? '未知错误')))
  }

  /**
   * 把一对令牌写回存储。按账号排队，保证写入顺序就是发起顺序；写之前重读一次：
   * 存储里的若不是本进程经手过的凭据（别人写了新的，比如重新登录），就不覆盖。
   * @returns {Promise<'written' | 'superseded'>}
   */
  function commit(/** @type {AccountState} */ state, /** @type {CredentialAccessor} */ accessor, /** @type {GrokBundle} */ bundle) {
    const run = state.writes.then(async () => {
      const stored = parseBundle(await accessor.read())
      if (stored !== null && pairPrint(stored) === pairPrint(bundle)) return 'written'
      if (stored === null || !state.lineage.includes(fingerprint(stored.refreshToken))) return 'superseded'
      // 先记进谱系再写：一次超时的写入事后仍可能落地，到时要认得出那是自己写的。
      remember(state.lineage, fingerprint(bundle.refreshToken), LINEAGE_LIMIT)
      try {
        await accessor.write(buildBundle(bundle))
      } catch (error) {
        if (/** @type {any} */ (error)?.code === CREDENTIAL_SUPERSEDED) return 'superseded'
        throw error
      }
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
   * @param {string} accountKey @param {AccountState} state @param {CredentialAccessor} accessor @param {GrokBundle} bundle
   */
  async function save(accountKey, state, accessor, bundle) {
    state.pending = bundle
    state.latest = bundle
    try {
      const outcome = await withTimeout(commit(state, accessor, bundle), storageTimeoutMs, '写回凭据')
      if (state.pending === bundle) state.pending = null
      if (outcome === 'superseded') warn(accountKey, '的凭据在刷新期间被别处更新了，以存储里的为准')
    } catch (error) {
      state.warned = bundle
      warn(accountKey, '刷新出的新令牌没能写回凭据库，先留在内存里，之后取令牌时再写', error, [bundle])
    }
  }

  /**
   * 补写内存里那一对。不等它：令牌照用。同一时间只有一次在跑；上一次卡住超时了就隔一段再试，间隔逐次加倍，
   * 存储一直卡着时挂起的写入也不会越堆越多。同一对只告警一次。
   * @param {string} accountKey @param {AccountState} state @param {CredentialAccessor} accessor @param {GrokBundle} pending
   */
  function retryWrite(accountKey, state, accessor, pending) {
    if (state.retrying || monotonic() < state.retryAt) return
    state.retrying = true
    withTimeout(commit(state, accessor, pending), storageTimeoutMs, '写回凭据').then((outcome) => {
      state.retryGap = storageTimeoutMs
      if (state.pending === pending) state.pending = null
      if (outcome === 'superseded') warn(accountKey, '的凭据已被别处更新，丢掉内存里未写回的那一对')
    }, (error) => {
      if (/** @type {any} */ (error)?.code === STORAGE_TIMEOUT) {
        state.retryAt = monotonic() + state.retryGap
        state.retryGap = Math.min(state.retryGap * 2, MAX_RETRY_GAP_MS)
      }
      if (state.warned === pending) return
      state.warned = pending
      warn(accountKey, '未写回的新令牌仍没能写回凭据库，之后取令牌时再试', error, [pending])
    }).finally(() => { state.retrying = false })
  }

  /**
   * 读出当前该用的凭据：存储里的，或者存储落后于本进程时内存里那一对（顺便再试着写回一次）。
   * @param {string} accountKey @param {AccountState} state @param {CredentialAccessor} accessor
   * @returns {Promise<GrokBundle>}
   */
  async function load(accountKey, state, accessor) {
    /** @type {string | undefined} */
    let raw
    try {
      raw = await withTimeout(Promise.resolve(accessor.read()), storageTimeoutMs, '读取凭据')
    } catch (error) {
      warn(accountKey, '的凭据读不出来', error, state.pending === null ? [] : [state.pending])
      throw new GrokAuthError(GROK_AUTH_CODES.TEMPORARILY_UNAVAILABLE, '读取 Grok 凭据失败')
    }
    if (raw === undefined || raw === null || raw === '') {
      state.pending = null
      throw new GrokAuthError(GROK_AUTH_CODES.NEEDS_LOGIN, '没有 Grok 登录凭据，需要登录')
    }
    const stored = parseBundle(raw)
    if (stored === null) {
      state.pending = null
      throw new GrokAuthError(GROK_AUTH_CODES.NEEDS_LOGIN, '保存的 Grok 凭据无法解析，需要重新登录')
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
    if (state.dead.includes(fingerprint(current.refreshToken))) throw new GrokAuthError(GROK_AUTH_CODES.NEEDS_LOGIN, 'Grok 登录已失效，需要重新登录', { outcome: 'needs-login' })
    return current
  }

  /**
   * 刷新，带重试：每次请求有自己的时限，总时长不超过 refreshTimeoutMs（远在轮换宽限期内，重试旧的 refresh token 是安全的）。
   * @param {string} accountKey @param {AccountState} state @param {CredentialAccessor} accessor @param {GrokBundle} start
   */
  async function refreshWithRetries(accountKey, state, accessor, start) {
    const began = monotonic()
    let current = start
    /** @type {import('./oauth.js').RefreshResult | null} */
    let last = null
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const remaining = refreshTimeoutMs - (monotonic() - began)
      if (remaining <= 0) break
      remember(state.lineage, fingerprint(current.refreshToken), LINEAGE_LIMIT)
      last = await refreshTokens({
        fetch, now, refreshToken: current.refreshToken,
        ...(current.principalType === undefined ? {} : { principalType: current.principalType, principalId: current.principalId }),
        timeoutMs: Math.min(attemptTimeoutMs, remaining), issuer, userAgent: options.userAgent,
      })
      if (last.ok) return { result: last, current }
      if (last.refreshToken !== undefined) {
        // 服务器换了 refresh token 却没给能用的 access token：新的这把也得先存下来，旧的已经作废。
        current = { ...current, refreshToken: last.refreshToken, expiresAt: 0 }
        await save(accountKey, state, accessor, current)
      }
      if (last.kind === 'needs-login' || attempt === maxAttempts) break
      const wait = last.retryAfterMs ?? backoff(attempt, random)
      if (refreshTimeoutMs - (monotonic() - began) - wait < minAttemptMs) break
      await sleep(wait)
    }
    return { result: last, current }
  }

  /**
   * 一次刷新（单飞）。与调用方完全脱钩，从不拒绝：结果是 { ok, accessToken } 或 { ok: false, error }。
   * @param {string} accountKey @param {AccountState} state @param {CredentialAccessor} accessor
   * @param {'expiring' | 'forced'} mode @param {string | undefined} rejected forced 时被服务器拒掉的那个 access token
   * @returns {Promise<FlightResult>}
   */
  async function fly(accountKey, state, accessor, mode, rejected) {
    const current = await load(accountKey, state, accessor)
    // 重读之后再判断一次：等待期间别人可能已经刷新过了。
    if (mode === 'expiring' && current.expiresAt - now() > refreshMarginMs) return { ok: true, accessToken: current.accessToken }
    if (mode === 'forced' && current.accessToken !== rejected) return { ok: true, accessToken: current.accessToken }

    const coolLeft = state.coolUntil - monotonic()
    if (coolLeft > 0) {
      if (mode === 'expiring' && current.expiresAt - now() > sendHorizonMs) return { ok: true, accessToken: current.accessToken }
      const reason = state.lastFailure?.message ?? 'Grok 令牌刷新暂时失败'
      return { ok: false, error: new GrokAuthError(GROK_AUTH_CODES.TEMPORARILY_UNAVAILABLE, reason + '（稍后自动重试）', { retryAfterMs: Math.ceil(coolLeft), ...(state.lastFailure?.outcome === undefined ? {} : { outcome: state.lastFailure.outcome }) }) }
    }

    const { result, current: latest } = await refreshWithRetries(accountKey, state, accessor, current)
    if (result !== null && result.ok) {
      // 身份不跟着新 id_token 变（与 Grok Build 一致）；没给新 refresh token 就沿用旧的。
      const next = { ...latest, accessToken: result.accessToken, refreshToken: result.refreshToken ?? latest.refreshToken, expiresAt: result.expiresAt }
      await save(accountKey, state, accessor, next)
      state.coolUntil = 0
      state.lastFailure = null
      return { ok: true, accessToken: next.accessToken }
    }

    if (result !== null && result.kind === 'needs-login') {
      // 这一串里的每一把都已作废（用过的、或被服务器明确拒绝的）：再遇到它们就直接要求登录，不再去打令牌接口。
      for (const print of [...state.lineage, fingerprint(latest.refreshToken)]) remember(state.dead, print, DEAD_LIMIT)
      state.pending = null
      return { ok: false, error: new GrokAuthError(GROK_AUTH_CODES.NEEDS_LOGIN, 'Grok 登录已失效，需要重新登录：' + result.message, { status: result.status, oauthError: result.error, outcome: 'needs-login' }) }
    }

    const error = result === null
      ? new GrokAuthError(GROK_AUTH_CODES.TEMPORARILY_UNAVAILABLE, 'Grok 令牌刷新超出时限')
      : new GrokAuthError(GROK_AUTH_CODES.TEMPORARILY_UNAVAILABLE, 'Grok 令牌刷新暂时失败：' + result.message, {
        status: result.status, oauthError: result.error, outcome: result.kind,
        retryAfterMs: Math.max(failureCooldownMs, result.retryAfterMs ?? 0),
      })
    state.coolUntil = monotonic() + Math.max(failureCooldownMs, result?.ok === false ? (result.retryAfterMs ?? 0) : 0)
    state.lastFailure = error
    if (mode === 'expiring' && latest.expiresAt - now() > sendHorizonMs) {
      warn(accountKey, '刷新令牌失败，先用还没过期的旧 access token', error)
      return { ok: true, accessToken: latest.accessToken }
    }
    return { ok: false, error }
  }

  /** @param {string} accountKey @param {AccountState} state @param {CredentialAccessor} accessor @param {'expiring' | 'forced'} mode @param {string} [rejected] */
  function startFlight(accountKey, state, accessor, mode, rejected) {
    /** @type {Promise<FlightResult>} */
    const flight = fly(accountKey, state, accessor, mode, rejected).catch((/** @type {any} */ error) => {
      if (isGrokAuthError(error)) return { ok: false, error }
      warn(accountKey, '刷新令牌时出了意外的错', error)
      return { ok: false, error: new GrokAuthError(GROK_AUTH_CODES.TEMPORARILY_UNAVAILABLE, 'Grok 令牌刷新出错') }
    })
    state.flight = flight
    state.flightMode = mode
    flight.then(() => {
      if (state.flight === flight) { state.flight = null; state.flightMode = null }
      if (state.forgotten && state.flight === null && accounts.get(accountKey) === state) accounts.delete(accountKey)
    })
    return flight
  }

  /** @param {FlightResult} result */
  const unwrap = (result) => {
    if (result.ok) return result.accessToken
    throw result.error
  }

  /**
   * 给出一个能用的 access token；剩余寿命少于 refreshMarginMs 时刷新。手里这个还能撑过一次刷新的总时限
   * （refreshTimeoutMs + sendHorizonMs）时不等刷新，它在后台跑完并写回；快到期了才等。
   * signal 只管调用方自己的等待：取消后这里立刻以 signal.reason 拒绝，进行中的刷新不受影响。
   * @param {string} accountKey
   * @param {CredentialAccessor} [accessor] 不给时用 options.accessorFor(accountKey)
   * @param {{ signal?: AbortSignal }} [callOptions]
   * @returns {Promise<string>}
   */
  async function getValid(accountKey, accessor, callOptions = {}) {
    const { signal } = callOptions
    signal?.throwIfAborted()
    const resolved = accessorOf(accountKey, accessor)
    const state = stateOf(accountKey)
    // 强制刷新在跑：存着的那个刚被服务端拒过，等它的结果。
    if (state.flight !== null && state.flightMode === 'forced') return unwrap(await awaitWithSignal(state.flight, signal))
    const current = await awaitWithSignal(load(accountKey, state, resolved), signal)
    const left = current.expiresAt - now()
    if (left > refreshMarginMs && state.flight === null) return current.accessToken
    const flight = state.flight ?? startFlight(accountKey, state, resolved, 'expiring')
    if (left > refreshTimeoutMs + sendHorizonMs && state.flightMode !== 'forced') return current.accessToken
    return unwrap(await awaitWithSignal(flight, signal))
  }

  /**
   * 收到 401 之后调用：强制刷新一次。若存储里的 access token 已经不是被拒的那个（别人刷新过了），直接给出它，不再刷新。
   * 只在 401 时调用：403（额度、权限）不是令牌的问题，刷新只会白白轮换一次一次性的 refresh token。
   * @param {string} accountKey
   * @param {string} rejectedAccessToken 刚被服务器拒绝的 access token
   * @param {CredentialAccessor} [accessor]
   * @param {{ signal?: AbortSignal }} [callOptions]
   * @returns {Promise<string>}
   */
  async function forceRefresh(accountKey, rejectedAccessToken, accessor, callOptions = {}) {
    const { signal } = callOptions
    signal?.throwIfAborted()
    if (typeof rejectedAccessToken !== 'string' || rejectedAccessToken === '') throw new TypeError('forceRefresh 需要刚被拒绝的那个 access token')
    const resolved = accessorOf(accountKey, accessor)
    const state = stateOf(accountKey)
    // 先等进行中的刷新结束，再起自己的：自己的那次开头会重读存储并比对，别人已经换过就不会再打令牌接口。
    while (state.flight !== null) await awaitWithSignal(state.flight, signal)
    return unwrap(await awaitWithSignal(startFlight(accountKey, state, resolved, 'forced', rejectedAccessToken), signal))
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
    Object.assign(state, { pending: null, latest: null, warned: null, lineage: [], dead: [], coolUntil: 0, lastFailure: null, forgotten: true })
  }

  return { getValid, forceRefresh, inspect, forget, size: () => accounts.size }
}
