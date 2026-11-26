// host/dsh-account：DeepSeek 一栏里「DSH 自己登录的 DeepSeek 账号」那一行（只读）。
//
// 用户的决定（docs/reference/owner-decisions.md 2026-11-26 第二轮）：DSH 登录着 DeepSeek 账号时 DeepSeek 一栏多一行，
// 名字固定「DeepSeek 账号」，下面是平台打码后的邮箱或手机号，余额总额 = 充值 + 赠金；DSH 没登录就没有这一行，
// 也不提示去登录；面板不发起、不退出这个登录；不另起计数，不和 API key 去重。
//
// 这一行不进账号登记表（accounts.json），读数也只在内存里：选号的候选只来自登记表，所以它永远不会被当成可切换的账号；
// 插件重启后第一次读盘点就重新读一次。读数的新鲜度规则和其它账号一样（core/freshness：5 分钟有效期、过期后读盘点时
// 后台再读、刷新按钮现读）。DSH 的凭据一变（登录、退出、被平台拒绝），旧读数和联系方式一起丢掉，旧的失败冷却也忘掉。
import { ERROR_CODES } from '../core/errors.js'
import { DSH_ACCOUNT_ID, DSH_ACCOUNT_LABEL, asDeepseekAccountService, walletBalances } from '../providers/deepseek-account/index.js'

/** DSH 自己对平台请求有 30 秒的上限；这里再留一点余量，只防它的承诺永远不落定（那会让这一行永远不再刷新）。 */
export const DSH_CALL_TIMEOUT_MS = 45_000
/** getState 只读本地凭据记录：发现时等它的上限短得多（盘点要等发现）。 */
export const DSH_STATE_TIMEOUT_MS = 5_000

/**
 * 调一次 DSH 的方法，带上限。同步抛出的错误也变成失败的承诺。
 * @template T
 * @param {() => Promise<T> | T} call @param {number} ms
 * @returns {Promise<T>}
 */
function withTimeout(call, ms) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('DSH 的 DeepSeek 账号服务没有在限定时间内回应'), { code: ERROR_CODES.QUOTA_UPSTREAM_UNREACHABLE })), ms)
    timer.unref?.()
  })
  return /** @type {Promise<T>} */ (Promise.race([Promise.resolve().then(call), timeout]).finally(() => clearTimeout(timer)))
}

/** @param {unknown} error */
const messageOf = (error) => String(/** @type {any} */ (error)?.message ?? error)

/**
 * DSH 的 getState 只在「凭据记录在、但不是它认得的样子」时抛 PlatformAuthError('storage')（消息 'account: storage'）：
 * 那说明记录确实在。别的失败（超时、DSH 内部出错）说明不了登没登录。
 * @param {unknown} error
 */
const isStoredButUnreadable = (error) => /** @type {any} */ (error)?.code === 'storage' || /** @type {any} */ (error)?.message === 'account: storage'

/**
 * @param {{
 *   service: () => unknown,
 *   client: () => import('../providers/deepseek-account/index.js').AccountClient,
 *   now: () => number,
 *   onChanged?: () => void,
 *   timeoutMs?: number,
 * }} deps service：现取 ctx.get('deepseekAccount')（可能不在）。onChanged：凭据变了之后调用（服务层据此忘掉失败冷却）。
 */
export function createDshAccountRow(deps) {
  const timeoutMs = deps.timeoutMs ?? DSH_CALL_TIMEOUT_MS
  const stateTimeoutMs = Math.min(timeoutMs, DSH_STATE_TIMEOUT_MS)
  /**
   * present：上一轮发现时 DSH 说登录着（或凭据记录读不了，那也不是「没登录」）。
   * generation：凭据每变一次加一；读到一半变了的结果不算数。
   * @type {{
   *   present: boolean, stateError: string | null, generation: number,
   *   reading: { fetchedAt: number | null, windows: [], balances?: Record<string, any>, lastError: { code: string, message: string, at: number } | null } | null,
   *   contact: string | null, profileWanted: boolean,
   * }}
   */
  const row = { present: false, stateError: null, generation: 0, reading: null, contact: null, profileWanted: true }
  const service = () => asDeepseekAccountService(deps.service())

  /** DSH 的这个登录变了（登录、退出、被拒、换人）：旧读数与联系方式都不再属于现在的登录。 */
  function changed() {
    row.generation += 1
    row.reading = null
    row.contact = null
    row.profileWanted = true
    try { deps.onChanged?.() } catch { /* 通知失败不影响状态 */ }
  }

  /** 发现：只读本地登录状态（getState 不联网）。没有服务、没登录 → 没有这一行。 */
  async function discover() {
    const account = service()
    if (account === undefined) {
      if (row.present || row.reading !== null) changed()
      row.present = false
      row.stateError = null
      return
    }
    try {
      const view = await withTimeout(() => account.getState(), stateTimeoutMs)
      if (view?.status === 'credential-stored') {
        row.present = true
        row.stateError = null
      } else {
        if (row.present || row.reading !== null) changed()
        row.present = false
        row.stateError = null
      }
    } catch (error) {
      // 凭据记录在、但读不了（DSH 自己也读不了）：行留着，原因原样给出；余额读起来也会是同一个错。
      if (isStoredButUnreadable(error)) {
        row.present = true
        row.stateError = messageOf(error)
      }
      // 超时或别的失败：不知道登没登录，这一轮维持上一轮的判断（没登录时不会因此冒出这一行）。
    }
  }

  /** @param {string} code @param {string} message @param {number} generation */
  function fail(code, message, generation) {
    if (generation === row.generation) {
      row.reading = { ...(row.reading ?? { fetchedAt: null, windows: /** @type {[]} */ ([]) }), lastError: { code, message, at: deps.now() } }
    }
    return Object.assign(new Error(message), { code })
  }

  /**
   * 读一次资料，只为联系方式（平台打码后的手机号或邮箱）。别的不受影响。
   * 读到了（ready）就照它写，平台说没有联系方式就不写；没读到（failed、抛错、超时）就留着这个登录上一次读到的——
   * 同一个登录的联系方式不会因为一次没读到就变成未知（本机实测资料接口常回 403）；登录一变（changed）它才丢掉。
   * @param {NonNullable<ReturnType<typeof service>>} account @param {any} client @param {number} generation
   */
  async function readProfile(account, client, generation) {
    if (typeof account.getProfile !== 'function') return
    /** @type {any} */
    let result
    try {
      result = await withTimeout(() => /** @type {any} */ (account).getProfile(client), timeoutMs)
    } catch {
      return
    }
    // null：没登录，或读的途中凭据变了；交给下一轮。failed：这次没读到。
    if (result?.status !== 'ready') return
    const value = result.value?.contact
    const contact = typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, 200) : null
    if (generation === row.generation) row.contact = contact
  }

  /**
   * 现读一次余额（需要时顺带读资料），写进内存里的读数。失败时留着旧余额、记下原因，再把错误抛回。
   * 原因原样给出：DSH 抛的错误用它自己的话；DSH 说没读到（failed）时它不给原因，只能如实说没读到。
   */
  async function fetch() {
    const account = service()
    if (account === undefined) throw Object.assign(new Error('这个 DSH 没有 DeepSeek 账号服务'), { code: ERROR_CODES.QUOTA_UNAVAILABLE })
    const generation = row.generation
    const client = deps.client()
    const profile = row.profileWanted ? readProfile(account, client, generation) : Promise.resolve()
    row.profileWanted = false
    let balance
    try {
      balance = await withTimeout(() => account.getBalance(client), timeoutMs)
    } catch (error) {
      await profile
      if (generation !== row.generation) throw Object.assign(new Error('DSH 的 DeepSeek 账号刚刚变了，这次没有读到'), { code: ERROR_CODES.QUOTA_REFRESH_FAILED, retryNow: true })
      throw fail(typeof /** @type {any} */ (error)?.code === 'string' && /** @type {any} */ (error).code in ERROR_CODES ? /** @type {any} */ (error).code : ERROR_CODES.QUOTA_UPSTREAM_ERROR, messageOf(error), generation)
    }
    await profile
    if (balance === null || balance === undefined) {
      // DSH：没登录，或读的途中凭据变了。看一眼现在的登录状态；两种都不算这个账号的失败（不进失败冷却）。
      const view = await withTimeout(() => account.getState(), stateTimeoutMs).catch(() => null)
      if (view?.status === 'signed-out') {
        changed()
        row.present = false
        throw Object.assign(new Error('DSH 已经退出 DeepSeek 账号'), { code: ERROR_CODES.UNKNOWN_ACCOUNT, retryNow: true })
      }
      throw Object.assign(new Error('DSH 的 DeepSeek 账号刚刚变了，这次没有读到'), { code: ERROR_CODES.QUOTA_REFRESH_FAILED, retryNow: true })
    }
    // 读的途中登录变了（事件已经把旧的一切丢掉）：这次的结果属于上一个登录，不写。
    if (generation !== row.generation) throw Object.assign(new Error('DSH 的 DeepSeek 账号刚刚变了，这次没有读到'), { code: ERROR_CODES.QUOTA_REFRESH_FAILED, retryNow: true })
    if (balance?.status === 'failed') throw fail(ERROR_CODES.QUOTA_UPSTREAM_ERROR, 'DSH 没有从 DeepSeek 平台读到余额', generation)
    let balances
    try {
      balances = walletBalances(balance)
    } catch (error) {
      throw fail(ERROR_CODES.QUOTA_UPSTREAM_ERROR, messageOf(error), generation)
    }
    row.reading = { fetchedAt: deps.now(), windows: /** @type {[]} */ ([]), ...(balances === null ? {} : { balances }), lastError: null }
  }

  /** 交给 inventory 归一的原始形状（core/inventory 的 RawAccount）。 */
  function raw() {
    const reading = row.reading === null
      ? (row.stateError === null ? null : { unavailable: row.stateError })
      : { ...row.reading, ...(row.stateError === null ? {} : { unavailable: row.stateError }) }
    return {
      accountId: DSH_ACCOUNT_ID,
      label: DSH_ACCOUNT_LABEL,
      email: row.contact,
      plan: null,
      enabled: true,
      pinned: false,
      multiplier: 1,
      reading,
      origin: /** @type {const} */ ('dsh'),
      auth: 'dsh',
      actions: ['refresh'],
    }
  }

  return {
    discover,
    fetch,
    raw,
    changed,
    /** 下一次读余额时顺带重读资料（刷新按钮）。 */
    wantProfile: () => { row.profileWanted = true },
    present: () => row.present,
    available: () => service() !== undefined,
    fetchedAt: () => row.reading?.fetchedAt ?? null,
  }
}
