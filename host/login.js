// host/login：登录会话。一次登录 = 一个会话：宿主调起官方工具的登录流程（驱动在 providers/runtime/login.js；
// Grok、ChatGPT 是插件自己的驱动，在 providers/grok/oauth.js、providers/chatgpt/codex-oauth.js），
// 面板轮询会话状态、贴回代码、取消。会话只活在内存里——登录中途 DSH 重启，就重新发起。
//
// 状态：starting →（拿到链接）pending →（贴回代码或回调地址）verifying → authorized | failed
//       任何未结束的状态都可以 → cancelled | expired。结束后保留一段时间供面板读取结果，然后丢弃。
//       贴回的回调地址收下之后没换成令牌（暂时失败）时，驱动让它回到 pending 并带一句原因（可以再贴）。
// 贴回的代码与回调地址都只经过这里交给驱动：不存进会话、不进视图、不进错误信息。
// 回调地址交给驱动的 relay：眼下只有插件原生的驱动（chatgpt 的 codex-browser）收它，自己校验、换令牌。
// 会话另带两样给面板看的：hint（等待这种登录时的一句说明，由登录方式声明）、pool（这次登录的账号进哪个池）。
import { randomBytes } from 'node:crypto'
import { ERROR_CODES, ServiceError } from '../core/errors.js'
import { cleanCode } from '../providers/runtime/login.js'

export const LOGIN_TTL_MS = 15 * 60 * 1000
export const LOGIN_RETAIN_MS = 10 * 60 * 1000
const ENDED = new Set(['authorized', 'failed', 'cancelled', 'expired'])

/**
 * @typedef {import('../providers/runtime/login.js').LoginDriver} LoginDriver
 * @typedef {import('../providers/runtime/login.js').LoginPatch} LoginPatch
 * @typedef {import('../providers/runtime/login.js').LoginResult} LoginResult
 *
 * @typedef {{
 *   id: string, provider: string, method: string, accountId: string | null, key: string,
 *   state: 'starting' | 'pending' | 'verifying' | 'authorized' | 'failed' | 'cancelled' | 'expired',
 *   url: string | null, userCode: string | null, needsCode: boolean, acceptsCallback: boolean, message: string | null,
 *   hint: string | null, pool: string | null,
 *   expiresAt: number, endedAt: number | null, inventory: unknown,
 *   driver: LoginDriver | null, timer: ReturnType<typeof setTimeout> | null,
 * }} LoginSession
 */

/**
 * @param {{
 *   now?: () => number,
 *   ttlMs?: number,
 *   retainMs?: number,
 *   setTimeout?: typeof setTimeout,
 *   clearTimeout?: typeof clearTimeout,
 *   logger?: { warn: (...args: unknown[]) => void },
 * }} [options]
 */
export function createLoginManager(options = {}) {
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? LOGIN_TTL_MS
  const retainMs = options.retainMs ?? LOGIN_RETAIN_MS
  const later = options.setTimeout ?? setTimeout
  const forget = options.clearTimeout ?? clearTimeout
  /** @type {Map<string, LoginSession>} */
  const sessions = new Map()

  const sweep = () => {
    const at = now()
    for (const [id, session] of sessions) if (session.endedAt !== null && at - session.endedAt > retainMs) sessions.delete(id)
  }

  /** 给面板看的样子：不带驱动、不带任何秘密。 @param {LoginSession} session */
  const view = (session) => ({
    id: session.id,
    provider: session.provider,
    method: session.method,
    accountId: session.accountId,
    state: session.state,
    ...(session.url === null ? {} : { url: session.url }),
    ...(session.userCode === null ? {} : { userCode: session.userCode }),
    needsCode: session.needsCode && !ENDED.has(session.state),
    acceptsCallback: session.acceptsCallback && !ENDED.has(session.state),
    message: session.message,
    ...(session.hint === null ? {} : { hint: session.hint }),
    ...(session.pool === null ? {} : { pool: session.pool }),
    expiresAt: new Date(session.expiresAt).toISOString(),
    inventory: session.state === 'authorized' ? session.inventory : null,
  })

  /** @param {LoginSession} session @param {LoginSession['state']} state @param {string | null} message */
  const end = (session, state, message) => {
    if (ENDED.has(session.state)) return
    session.state = state
    session.message = message
    session.endedAt = now()
    if (session.timer !== null) { forget(session.timer); session.timer = null }
  }

  /** @param {unknown} id */
  const requireSession = (id) => {
    sweep()
    const session = typeof id === 'string' ? sessions.get(id) : undefined
    if (session === undefined) throw new ServiceError(ERROR_CODES.NOT_FOUND, '没有这次登录（可能已经结束太久）')
    return session
  }

  /**
   * 发起一次登录。同一个 key（同一个账号，或同一家的「新增」）同时只有一次在进行：先取消上一次。
   * @param {{
   *   provider: string, method: string, accountId: string | null, key: string, hint?: string, pool?: string,
   *   start: (update: (patch: LoginPatch) => void) => LoginDriver | Promise<LoginDriver>,
   *   complete: (result: Extract<LoginResult, { ok: true }>) => Promise<{ accountId: string, inventory: unknown }>,
   *   abandon?: () => Promise<void> | void,
   * }} spec complete：官方工具说成功之后的收尾（登记账号、存 token、读一次额度确认）；它抛错就算登录失败。
   *              abandon：没成功时的清理（比如删掉为新账号建的空目录）。
   *              hint：等待时给用户看的一句说明；pool：这次登录的账号进哪个池（都只是带给面板看）。
   */
  function start(spec) {
    sweep()
    for (const other of sessions.values()) if (other.key === spec.key && !ENDED.has(other.state)) cancel(other.id)
    /** @type {LoginSession} */
    const session = {
      id: 'lg_' + randomBytes(6).toString('hex'),
      provider: spec.provider, method: spec.method, accountId: spec.accountId, key: spec.key,
      state: 'starting', url: null, userCode: null, needsCode: false, acceptsCallback: false, message: null,
      hint: typeof spec.hint === 'string' && spec.hint !== '' ? spec.hint : null,
      pool: typeof spec.pool === 'string' && spec.pool !== '' ? spec.pool : null,
      expiresAt: now() + ttlMs, endedAt: null, inventory: null, driver: null, timer: null,
    }
    sessions.set(session.id, session)

    const update = (/** @type {LoginPatch} */ patch) => {
      if (ENDED.has(session.state)) return
      if (patch.url !== undefined) session.url = patch.url
      if (patch.userCode !== undefined) session.userCode = patch.userCode
      if (patch.needsCode !== undefined) session.needsCode = patch.needsCode
      if (patch.acceptsCallback !== undefined) session.acceptsCallback = patch.acceptsCallback
      if (patch.message !== undefined) session.message = patch.message
      if (patch.state !== undefined) session.state = patch.state
    }
    const abandon = () => Promise.resolve().then(() => spec.abandon?.()).catch((error) => options.logger?.warn('forge-subscription: 清理未完成的登录失败', error))

    session.timer = later(() => {
      session.timer = null
      if (ENDED.has(session.state)) return
      end(session, 'expired', '登录超时')
      try { session.driver?.cancel() } catch { /* 驱动已经结束 */ }
    }, ttlMs)
    session.timer.unref?.()

    // 驱动可能要先找到官方 CLI 才能起来，所以允许异步给出。
    Promise.resolve().then(() => spec.start(update)).then((driver) => {
      session.driver = driver
      // 驱动还没起来时就被取消或超时了：起来之后立刻收掉。
      if (ENDED.has(session.state)) { try { driver.cancel() } catch { /* 驱动已经结束 */ } }
      return driver.done
    }).then(async (result) => {
      if (ENDED.has(session.state)) { await abandon(); return }
      if (!result.ok) { end(session, result.state, result.message); await abandon(); return }
      session.state = 'verifying'
      session.message = null
      try {
        const completed = await spec.complete(result)
        if (ENDED.has(session.state)) { await abandon(); return }
        session.accountId = completed.accountId
        session.inventory = completed.inventory
        end(session, 'authorized', null)
      } catch (/** @type {any} */ error) {
        end(session, 'failed', String(error?.message ?? error))
        await abandon()
      }
    }, async (/** @type {any} */ error) => {
      end(session, 'failed', String(error?.message ?? error))
      await abandon()
    }).catch((error) => options.logger?.warn('forge-subscription: 登录会话收尾出错', error))
    return view(session)
  }

  /** @param {unknown} id */
  function status(id) {
    return view(requireSession(id))
  }

  /** @param {unknown} id @param {unknown} code */
  function submit(id, code) {
    const session = requireSession(id)
    if (ENDED.has(session.state)) throw new ServiceError(ERROR_CODES.BAD_REQUEST, '这次登录已经结束')
    if (!session.needsCode || typeof session.driver?.submit !== 'function') throw new ServiceError(ERROR_CODES.BAD_REQUEST, '这次登录不需要贴回代码')
    if (session.state !== 'pending') throw new ServiceError(ERROR_CODES.BAD_REQUEST, session.state === 'verifying' ? '上一段代码还在校验' : '登录链接还没准备好')
    const clean = cleanCode(code)
    if (clean === null) throw new ServiceError(ERROR_CODES.BAD_REQUEST, '代码不能为空，也不能带换行')
    session.driver.submit(clean)
    return view(session)
  }

  /**
   * 贴回浏览器最后停在的回调地址（浏览器方式，回调地址指向本机回环、浏览器却在别的机器上时）。
   * 驱动校验它对不对得上这次登录（插件原生的驱动核对 state、再自己换令牌）。驱动同步回答收不收；收下之后会话进 verifying，结果由驱动报出。
   * 地址里有授权码：只交给驱动，不存、不回显，拒绝的原因里也不带它的任何部分。
   * @param {unknown} id @param {unknown} callbackUrl
   */
  function relay(id, callbackUrl) {
    const session = requireSession(id)
    if (ENDED.has(session.state)) throw new ServiceError(ERROR_CODES.BAD_REQUEST, '这次登录已经结束')
    if (!session.acceptsCallback || typeof session.driver?.relay !== 'function') throw new ServiceError(ERROR_CODES.BAD_REQUEST, '这次登录不接受贴回地址')
    if (session.state !== 'pending') throw new ServiceError(ERROR_CODES.BAD_REQUEST, session.state === 'verifying' ? '上一次贴回的地址还在处理，等它的结果' : '登录链接还没准备好')
    const answer = session.driver.relay(callbackUrl)
    if (answer?.ok !== true) throw new ServiceError(ERROR_CODES.BAD_REQUEST, typeof answer?.message === 'string' && answer.message !== '' ? answer.message : '贴回的不是这次登录的回调地址')
    return view(session)
  }

  /** @param {unknown} id */
  function cancel(id) {
    const session = requireSession(id)
    if (!ENDED.has(session.state)) {
      end(session, 'cancelled', null)
      try { session.driver?.cancel() } catch { /* 驱动已经结束 */ }
    }
    return view(session)
  }

  /** 插件卸载时：结束所有进行中的登录（子进程随之退出）。 */
  function close() {
    for (const session of sessions.values()) {
      if (ENDED.has(session.state)) continue
      end(session, 'cancelled', null)
      try { session.driver?.cancel() } catch { /* 驱动已经结束 */ }
    }
  }

  return { start, status, submit, relay, cancel, close, active: () => [...sessions.values()].filter((session) => !ENDED.has(session.state)).map(view) }
}
