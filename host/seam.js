// @ts-check
// host/seam：给 Forge 的接缝，版本 3（types/seam.d.ts；Forge 的设计 02 §2.1、§2.3）。plugin.js 把它与 host/service.js 的 api 合成进程内服务
// ctx.forgeSubscription；HTTP 路由不经这里，形状照旧。
//
//   - 交出去的东西不带邮箱、凭据引用名、账号目录、key：名字经 alias，文字经 scrub。
//   - 查不到就是查不到：readingFor 给 unknown 与原因，读数给 null，从不补 0。
//   - 「此刻会落在哪个号上」问的是真选号（probe：开一个绑定、立刻放掉），不另写一份排序。
//   - 事件从各份状态的变化派生，不在每个动作里各写一句：切号看账号登记，用尽看刚记下的冷却与新鲜读数，登录失效看读数。
//     一条事件先进日志（host/seam-log.js），成了才提醒监听者；都排在一条队里，次序同发生的次序。
//   - 到点重查额度（recheck）与定时器只在有人听事件时才有：没有 Forge 的 DSH 上这里不起计时器、不多发请求。
// 没照设计做的：跨进程只共用事件日志（别的进程写的事件不推给本进程的监听者，读得到）；低额度门槛固定 10%；冷却到点后号照旧回到候选里，
// 重查只管发 quota.reset / quota.recheck.gave_up。本模块此刻没有按会话的选项（主人的号没有高速权限）：sessionOptions 是空表。
import { ERROR_CODES, ServiceError } from '../core/errors.js'
import { CHATGPT_POLL_MS, sourceOf } from '../core/freshness.js'
import { ROUTES, poolOf, poolRotation, providerInfo } from '../core/ids.js'
import { MIN_CONTEXT_WINDOW } from '../core/model-settings.js'
import { FAILURE, MAX_CURSORS, currentOfPool, windowKey } from '../core/selection.js'
import { readingKey } from '../store/state.js'

/** @import { ForgeSubscriptionSeamV3, SubAccountRef, SubDescribe, SubEvent, SubModelRow, SubPoolSnapshot, SubReading, SubServing } from '../types/seam.js' */
/** @import { AccountRecord, AccountsFile, SwitchEntry } from '../store/state.js' */
/** @import { Candidate, CooldownEntry, Trace } from '../core/selection.js' */
/** @import { EventDraft, createEventLog } from './seam-log.js' */

export const SEAM_VERSION = 3
/** 接缝的全部方法（types/seam.d.ts 的 ForgeSubscriptionSeamV3）。齐了 describe() 才报 seam。 @type {ReadonlyArray<keyof ForgeSubscriptionSeamV3>} */
export const SEAM_METHODS = Object.freeze(/** @type {const} */ ([
  'describe', 'inventory', 'readingFor', 'models', 'routeOf', 'isModelEnabled', 'currentAccount', 'setCurrent', 'servingSessions', 'cooldowns', 'refresh',
  'switches', 'events', 'onEvent', 'poolSnapshot', 'onPoolChange', 'setSessionOptions', 'clearSessionOptions', 'sessionOptionsOf',
]))
/** 最紧窗口剩余不高于它就是「低」。 */
export const LOW_PERCENT = 10
/** 有人听事件时，多久看一次有没有到点该重查的。 */
const TICK_MS = 30_000
/** 重查没查出结果（读不到、重置时刻没往后走）时最多再查几次，间隔 1、2、4…分钟，至多一小时。 */
const MAX_CHECKS = 7
const MINUTE = 60_000
/** 会话的「上一步」至多这么久写一次盘（号、模型变了当场写）。 */
const SERVED_WRITE_MS = 60_000
const DISCOVER_MS = 5 * MINUTE
/** @type {ReadonlySet<string>} */
const CREDENTIAL_REASONS = new Set([FAILURE.AUTH, FAILURE.INVALID_CREDENTIAL, FAILURE.MISSING_CREDENTIAL])
const EMAIL = /[^\s@<>()"'，。：；（）]+@[^\s@<>()"'，。：；（）]+\.[A-Za-z]{2,}/gu
const SECRET = /\b(?:Bearer\s+\S+|sk-[\w-]{6,}|eyJ[\w-]+\.[\w.-]+)/giu

/** 账号的读数（store/state 的 ReadingRecord，多几项桥记的）。 @typedef {any} Reading */
/** @typedef {Extract<SubEvent, { type: 'account.switched' }>} SwitchedEvent */
/** @typedef {Extract<SubEvent, { type: 'quota.exhausted' }>} ExhaustedEvent */
/** @typedef {{ provider: string, pool: string | null }} PoolRef */
/** @typedef {{ kind: string, scope: string | null, remaining: number | null, resetsAt: number | null, exhausted: boolean, drained: boolean, wide: boolean }} WindowView  wide：约束整个账号，不只几个模型；drained：打满了，重置时刻过了也算（服务端说已到点却还是满的） */

/**
 * @typedef {{
 *   now: () => number,
 *   warn: (message: string, error?: unknown) => void,
 *   state: { accounts: Store<AccountsFile>, readings: Store<any>, selection: Store<any> },
 *   log: ReturnType<typeof createEventLog>,
 *   record: boolean,
 *   ownRoutes: readonly string[],
 *   llm: () => any,
 *   describe: () => object,
 *   inventory: () => Promise<any>,
 *   snapshot: () => any,
 *   discover: () => Promise<void>,
 *   touch: (accounts: readonly AccountRecord[]) => void,
 *   refresh: (scope: any, skip?: (record: AccountRecord) => boolean) => Promise<any>,
 *   forceFresh: (target: { provider: string, accountId: string }) => Promise<unknown>,
 *   canFetch: (provider: string, accountId: string) => boolean,
 *   readingOf: (provider: string, accountId: string) => Reading | null,
 *   needsLogin: (reading: Reading) => boolean,
 *   candidates: (provider: string) => Candidate[],
 *   blockingCandidates: (provider: string) => Candidate[],
 *   limits: () => Record<string, { models?: string[] }>,
 *   isRouteAccount: (record: AccountRecord) => boolean,
 *   autoSwitch: (provider: string) => boolean,
 *   probe: (route: string, model: string) => Promise<{ accountId: string | null, recoveryAt: number | null }>,
 *   poolScope: (body: any) => PoolRef,
 *   setCurrent: (body: any, actorSessionId?: string) => Promise<{ provider: string, pool: string | null, from: string | null }>,
 *   isModelEnabled: (provider: string, model: string) => boolean,
 *   cooldowns: () => CooldownEntry[],
 *   active: () => Array<{ sessionId: string, provider: string, pool: string | null, accountId: string, model: string, committed: boolean, since: number, purpose?: string }>,
 *   bridgeRows: () => ReadonlyArray<import('../types/runtime-pool.js').ServingRow>,
 * }} SeamHost  服务层给的那几样；blockingCandidates 是真选号用的那一份（桥只认 5 小时窗口用尽）
 */
/** @template T @typedef {{ get: () => T, update: (fn: (current: T) => T) => Promise<T>, watch: (watcher: (next: T, previous: T) => void) => () => void }} Store */

/** @param {SeamHost} host */
export function createSeam(host) {
  const { now, warn, state, log } = host
  /** 此刻登记给 DSH 的本模块路由。 */
  const routes = host.ownRoutes.filter((route) => Object.hasOwn(ROUTES, route)).map((route) => ({ route, ...ROUTES[route] }))
  /** @param {string} provider @param {string | null} pool */
  const routeNameOf = (provider, pool) => routes.find((entry) => entry.provider === provider && entry.pool === pool)?.route ?? null
  const accounts = () => state.accounts.get().accounts
  /** @param {string} provider @param {string | null | undefined} accountId */
  const find = (provider, accountId) => accounts().find((account) => account.provider === provider && account.accountId === accountId)
  /** 整数毫秒；不是时刻就是 null。 @param {unknown} value */
  const ms = (value) => {
    const at = typeof value === 'string' ? Date.parse(value) : value
    return typeof at === 'number' && Number.isFinite(at) ? at : null
  }

  // ── 名字与文字 ─────────────────────────────────────────────────────────

  /** 去掉邮箱、像 key 的一串、凭据引用名与账号目录。 @param {unknown} text */
  function scrub(text) {
    let out = String(text ?? '').replace(SECRET, '[密钥]').replace(EMAIL, '[邮箱]')
    for (const { source } of accounts()) {
      const names = source.kind === 'credential-ref' ? [source.ref] : [source.tokenRef, source.slot.includes('/') ? source.slot : undefined]
      for (const name of names) if (typeof name === 'string' && name !== '') out = out.replaceAll(name, '[凭据]')
    }
    return out
  }

  /** 一个号的别名：人起的名字；名字就是引用名、带着目录的（发现时的缺省名），只写家名。 @param {AccountRecord} record */
  function alias(record) {
    const { label, source } = record
    const raw = source.kind === 'credential-ref' ? label === source.ref : label.includes(source.slot) && source.slot.includes('/')
    return raw ? providerInfo(record.provider)?.name ?? record.provider : scrub(label)
  }

  /** @param {string} provider @param {string | null | undefined} accountId @param {readonly AccountRecord[]} [among] @returns {SubAccountRef | null} */
  function refOf(provider, accountId, among = accounts()) {
    if (typeof accountId !== 'string' || accountId === '') return null
    const record = among.find((account) => account.provider === provider && account.accountId === accountId)
    return { accountId, label: record === undefined ? null : alias(record) }
  }

  // ── 一个号此刻的样子 ───────────────────────────────────────────────────

  /** @param {Candidate | undefined} candidate @returns {WindowView[]} */
  function windowsOf(candidate) {
    const limits = host.limits()
    return (candidate?.windows ?? []).map((window) => ({
      kind: window.kind,
      scope: window.scope ?? null,
      remaining: typeof window.usedPercent === 'number' ? Math.round(Math.max(0, 100 - window.usedPercent) * 10) / 10 : null,
      resetsAt: ms(window.resetsAtMs),
      exhausted: window.exhausted === true,
      drained: window.exhausted === true || (Number(window.usedPercent) >= 100 && (ms(window.resetsAtMs) ?? Infinity) <= now()),
      wide: (window.scope ?? null) === null && limits[windowKey(window)] === undefined,
    }))
  }

  /** 几个时刻都到了才算恢复：有一个不知道就是不知道。 @param {Array<number | null>} times */
  const latest = (times) => (times.length === 0 || times.includes(null) ? null : Math.max(.../** @type {number[]} */ (times)))
  /** @param {Array<number | null>} times */
  const earliest = (times) => { const known = times.filter((at) => at !== null); return known.length === 0 ? null : Math.min(...known) }

  /**
   * 一个号的分档与此刻能不能用（不看具体模型）。没有实时读数是 unknown，照样可用（未知不等于不可用）。
   * @param {AccountRecord} record
   */
  function statusOf(record) {
    const { provider, accountId } = record
    const reading = host.readingOf(provider, accountId)
    /** @param {Candidate[]} list */
    const mine = (list) => windowsOf(list.find((candidate) => candidate.accountId === accountId)).filter((window) => window.wide)
    const windows = mine(host.candidates(provider))
    const blocking = mine(host.blockingCandidates(provider)).filter((window) => window.exhausted)
    const cooling = host.cooldowns().filter((entry) => entry.provider === provider && entry.accountId === accountId && entry.scope === 'account')
    const lost = host.needsLogin(reading) || cooling.some((entry) => CREDENTIAL_REASONS.has(entry.reason))
    const live = reading !== null && sourceOf({ provider, fetchedAt: reading.fetchedAt, windows: reading.windows, lastErrorAt: reading.lastError?.at ?? null }, now()) === 'live'
    const known = windows.flatMap((window) => (window.remaining === null ? [] : [{ key: windowKey(window), remaining: window.remaining }])).sort((a, b) => a.remaining - b.remaining)
    const tightest = live ? known[0] ?? null : null
    /** @type {SubPoolSnapshot['accounts'][number]['tier']} */
    const tier = lost ? 'needs_login'
      : cooling.length > 0 || windows.some((window) => window.exhausted) ? 'exhausted'
        : tightest === null ? 'unknown' : tightest.remaining <= LOW_PERCENT ? 'low' : 'ok'
    const usableNow = record.enabled && !lost && cooling.length === 0 && blocking.length === 0
    return { tier, usableNow, tightest, earliestRecoveryAt: usableNow || lost || !record.enabled ? null : latest([...cooling.map((entry) => entry.untilMs), ...blocking.map((window) => window.resetsAt)]) }
  }

  // ── 池快照 ─────────────────────────────────────────────────────────────

  /** 一个池里这条路由用得上的号。 @param {PoolRef} pool */
  const membersOf = ({ provider, pool }) => accounts().filter((account) => account.provider === provider && poolOf(account) === pool && host.isRouteAccount(account))
  /**
   * 一个池的当前号。有登记的路由的池只在路由用得上的号里找（与池快照、真选号同一个答案）：面板可以把 Grok 的 API key 置顶，
   * forge-grok 却不用它，那时接缝说的是没有当前号；没有路由的池照登记说。
   * @param {string} provider @param {string | null} pool
   */
  const currentIn = (provider, pool) => currentOfPool(routeNameOf(provider, pool) === null ? accounts() : membersOf({ provider, pool }), provider, pool)

  /** @param {typeof routes[number]} entry @returns {Omit<SubPoolSnapshot, 'revision'>} */
  function poolNow({ route, provider, pool }) {
    const members = membersOf({ provider, pool })
    const rows = members.map((record) => ({ record, status: statusOf(record) }))
    const record = currentOfPool(members, provider, pool)
    const current = rows.find((row) => row.record === record)?.status ?? null
    // 当前号不能用时请求还能不能落到别的号上：不换号的池从不；key 池与桥看自动切换；Grok、ChatGPT 的常规池选号时照旧跳过冷却中的号
    const falls = poolRotation(provider, pool) !== 'none' && (ROUTES[route].kind === 'own' || host.autoSwitch(provider))
    const others = rows.some((row) => row.record !== record && row.status.usableNow)
    const spent = current === null ? rows.length > 0 && rows.every((row) => row.status.tier === 'exhausted' && !row.status.usableNow) : current.tier === 'exhausted' && !current.usableNow
    const poolExhausted = spent && !(falls && others)
    return {
      provider, pool, routes: [route], at: now(),
      current: record === null ? null : refOf(provider, record.accountId),
      accounts: rows.map((row) => ({ accountId: row.record.accountId, label: alias(row.record), inner: pool === 'siwc' ? /** @type {const} */ ('siwc') : null, tier: row.status.tier, usableNow: row.status.usableNow })),
      tier: spent || current?.tier === 'exhausted' ? 'exhausted' : current?.tier === 'low' ? 'low' : 'ok',
      poolExhausted,
      earliestRecoveryAt: poolExhausted ? earliest(rows.filter((row) => falls || current === null || row.record === record).map((row) => row.status.earliestRecoveryAt)) : null,
      tightestWindow: current?.tightest?.key ?? null,
      tightestRemainingPercent: current?.tightest?.remaining ?? null,
    }
  }

  /** 每条路由上一次的分档与修订号。 @type {Map<string, { mark: string, revision: number }>} */
  const revisions = new Map()
  /** @type {Set<(change: PoolRef & { revision: number }) => void>} */
  const poolListeners = new Set()

  /** 现算全部池；分档类的格子变了就把修订号加一、提醒。 @returns {SubPoolSnapshot[]} */
  function syncPools() {
    /** @type {Array<PoolRef & { revision: number }>} */
    const changed = []
    const snapshots = routes.map((entry) => {
      const view = poolNow(entry)
      const mark = JSON.stringify([view.tier, view.current?.accountId ?? null, view.poolExhausted, view.accounts.map((account) => [account.accountId, account.tier, account.usableNow])])
      const last = revisions.get(entry.route)
      const revision = last === undefined ? 1 : last.mark === mark ? last.revision : last.revision + 1
      revisions.set(entry.route, { mark, revision })
      if (last !== undefined && last.revision !== revision) changed.push({ provider: view.provider, pool: view.pool, revision })
      return { ...view, revision }
    })
    if (changed.length > 0 && poolListeners.size > 0) queueMicrotask(() => { for (const change of changed) notify(poolListeners, change) })
    return snapshots
  }

  let poolsQueued = false
  /** 状态变了：有人听时稍后重算一次（一串变化合成一次）。 */
  function poolsChanged() {
    if (poolsQueued || closed || poolListeners.size === 0) return
    poolsQueued = true
    setImmediate(() => {
      poolsQueued = false
      if (closed) return
      try { syncPools() } catch (error) { warn('forge-subscription: 算池快照出错', error) }
    })
  }

  /** @template T @param {Set<(value: T) => void>} listeners @param {T} value */
  function notify(listeners, value) {
    for (const listener of [...listeners]) {
      try { listener(value) } catch (error) { warn('forge-subscription: 接缝的监听者抛了错', error) }
    }
  }

  // ── 事件 ───────────────────────────────────────────────────────────────

  /** @type {Set<(event: SubEvent) => void>} */
  const eventListeners = new Set()
  let closed = false
  /** 一件一件来：读日志、判、写盘、提醒。 @type {Promise<void>} */
  let tail = Promise.resolve()
  /** @param {() => Promise<EventDraft[]>} derive */
  function enqueue(derive) {
    if (!host.record || closed) return
    tail = tail.then(async () => {
      const drafts = await derive()
      if (drafts.length === 0) return
      for (const event of await log.append(drafts)) notify(eventListeners, event)
    }).catch((error) => warn('forge-subscription: 记额度事件失败', error))
  }

  /** 一条事件的公共格子。 @param {AccountRecord} record @param {number} at @param {string} dedupKey */
  const base = (record, at, dedupKey) => ({
    at, provider: record.provider, pool: poolOf(record), route: host.isRouteAccount(record) ? routeNameOf(record.provider, poolOf(record)) : null,
    accountId: record.accountId, accountLabel: alias(record), dedupKey,
  })
  /** @param {AccountRecord} record */
  const isCurrent = (record) => currentIn(record.provider, poolOf(record))?.accountId === record.accountId
  /** 这个号登记之前的不算（移除又加回来的 key 是同一个 id）。 @param {readonly SubEvent[]} events @param {AccountRecord} record */
  const eventsOf = (events, record) => events.filter((event) => event.provider === record.provider && event.accountId === record.accountId && event.at >= record.createdAt)
  /** 还没结束的几回用尽。 @param {readonly SubEvent[]} events @param {AccountRecord} record @returns {ExhaustedEvent[]} */
  function openExhausted(events, record) {
    const mine = eventsOf(events, record)
    const ended = new Set(mine.flatMap((event) => (event.type === 'quota.reset' ? [event.exhaustedEventId] : [])))
    return mine.filter((event) => event.type === 'quota.exhausted' && !ended.has(event.id)).map((event) => /** @type {ExhaustedEvent} */ (event))
  }
  /** 还没结束的一回登录失效。 @param {readonly SubEvent[]} events @param {AccountRecord} record */
  function openLogin(events, record) {
    const last = eventsOf(events, record).findLast((event) => event.type === 'account.needs_login' || event.type === 'account.login_restored')
    return last?.type === 'account.needs_login' ? last : null
  }

  /** 一回用尽最早什么时候可能好：事件里写的与此刻还在的额度冷却，取晚的。 @param {ExhaustedEvent} event */
  function dueOf(event) {
    const cooling = host.cooldowns().filter((entry) => entry.provider === event.provider && entry.accountId === event.accountId && entry.reason === FAILURE.QUOTA_EXCEEDED && (entry.model ?? null) === (event.model ?? null))
    return Math.max(event.evidence === 'reading' ? 0 : event.untilMs ?? 0, ...cooling.map((entry) => entry.untilMs))
  }

  /** @param {AccountRecord} record @param {ExhaustedEvent} event @param {{ verified: boolean, remainingPercent?: number, unknownReason?: string }} more @returns {EventDraft} */
  const resetDraft = (record, event, more) => ({
    ...base(record, now(), 'reset:' + event.id), type: 'quota.reset', ...(event.model === undefined ? {} : { model: event.model }), scope: event.scope, ...more,
    exhaustedEventId: event.id, poolUsableNow: poolUsable(record),
  })
  /** 这个号所在的池此刻有没有号能接请求。 @param {AccountRecord} record */
  function poolUsable(record) {
    const entry = routes.find((candidate) => candidate.provider === record.provider && candidate.pool === poolOf(record))
    if (entry === undefined) return statusOf(record).usableNow
    const view = poolNow(entry)
    return !view.poolExhausted && view.accounts.some((account) => account.usableNow)
  }

  // 切号：新添的切号记录；当前号没了（取消置顶、停用、移除）没有记录，从登记的前后两份看出来
  const unwatchAccounts = state.accounts.watch((next, previous) => {
    poolsChanged()
    if (!host.record) return
    const known = new Set(previous.switches ?? [])
    const all = [...next.accounts, ...previous.accounts]
    for (const entry of next.switches ?? []) if (!known.has(entry)) enqueue(async () => switchDrafts(entry, all, (await log.read()).events))
    for (const record of previous.accounts) {
      const pool = poolOf(record)
      if (currentOfPool(previous.accounts, record.provider, pool) !== record || currentOfPool(next.accounts, record.provider, pool) !== null) continue
      const after = next.accounts.find((account) => account.provider === record.provider && account.accountId === record.accountId)
      const at = now()
      const from = refOf(record.provider, record.accountId, all)
      const reason = after === undefined ? 'account-removed' : after.enabled ? 'manual' : 'account-disabled'
      enqueue(async () => [{ ...base(record, at, ['switched', record.provider, pool ?? '-', at, '-'].join(':')), type: 'account.switched', from, to: null, by: 'panel', reason, causeEventId: null, actorSessionId: null }])
    }
  })

  /** 一条切号记录 → account.switched；换到的号已经没有了就按记录里的 id 写。 @param {SwitchEntry} entry @param {readonly AccountRecord[]} among @param {readonly SubEvent[]} events @returns {EventDraft[]} */
  function switchDrafts(entry, among, events) {
    const { provider, pool, at } = entry
    const from = among.find((account) => account.provider === provider && account.accountId === entry.from)
    const quota = entry.by === 'auto' && entry.reason === 'quota-exhausted'
    const cause = quota && from !== undefined ? openExhausted(events, from).at(-1)?.id ?? null : null
    const to = /** @type {SubAccountRef} */ (refOf(provider, entry.to, among))
    return [{
      at, provider, pool, route: routeNameOf(provider, pool), accountId: entry.to, accountLabel: to.label, dedupKey: ['switched', provider, pool ?? '-', at, entry.to].join(':'),
      type: 'account.switched', from: refOf(provider, entry.from, among), to, by: entry.by,
      // 登录进空池，与本模块给唯一的一个号置顶，都是「第一个号自然成了当前号」
      reason: quota ? 'quota-exhausted' : entry.by === 'login' || entry.by === 'auto' ? 'first-login' : 'manual',
      causeEventId: cause, actorSessionId: entry.actorSessionId ?? null,
    }]
  }

  /** 此刻这次写读数是请求引出来的（响应头、桥的事件），不是现查。 */
  let viaRequest = false
  /** 刚重新登录过、换过 key 的号。 @type {Set<string>} */
  const relogged = new Set()

  const unwatchReadings = state.readings.watch((next, previous) => {
    poolsChanged()
    if (!host.record) return
    for (const record of accounts()) {
      const key = readingKey(record.provider, record.accountId)
      const reading = next.readings[key]
      if (reading === undefined || reading === previous.readings[key]) continue
      const before = previous.readings[key] ?? null
      const windows = windowsOf(host.candidates(record.provider).find((candidate) => candidate.accountId === record.accountId))
      const seen = { record, reading, windows, at: now(), source: viaRequest ? /** @type {const} */ ('request') : /** @type {const} */ ('refresh'), current: isCurrent(record), read: reading.fetchedAt !== before?.fetchedAt && (reading.lastError ?? null) === null }
      enqueue(async () => readingDrafts(seen, (await log.read()).events))
    }
  })

  /**
   * 一份新读数带来的事件。read：这一次真读到了（不是只记了一次失败）。
   * @param {{ record: AccountRecord, reading: Reading, windows: WindowView[], at: number, source: 'request' | 'refresh', current: boolean, read: boolean }} seen
   * @param {readonly SubEvent[]} events @returns {EventDraft[]}
   */
  function readingDrafts({ record, reading, windows, at, source, current, read }, events) {
    /** @type {EventDraft[]} */
    const drafts = []
    const id = record.provider + ':' + record.accountId
    const login = openLogin(events, record)
    if (host.needsLogin(reading)) {
      const said = reading.lastError ?? reading.bridgeAuthLost
      if (login === null) drafts.push({ ...base(record, at, 'login:' + id + ':' + at), type: 'account.needs_login', isCurrent: current, code: String(reading.lastError?.code ?? ERROR_CODES.QUOTA_AUTH_REQUIRED), message: scrub(said?.message).slice(0, 500), source })
    } else if (login !== null && (reading.lastError ?? null) === null) {
      const by = relogged.has(id) ? 'relogin' : source
      drafts.push({ ...base(record, at, 'login-restored:' + login.id), type: 'account.login_restored', needsLoginEventId: login.id, by, downMs: Math.max(0, at - login.at) })
    }
    if (!read) return drafts
    relogged.delete(id)

    const spent = windows.filter((window) => window.wide && window.exhausted)
    const open = openExhausted(events, record).filter((event) => event.model === undefined)
    if (spent.length > 0) {
      const untilMs = latest(spent.map((window) => window.resetsAt))
      if (open.length === 0) {
        drafts.push({
          ...base(record, at, 'exhausted:' + id + ':*:' + at), type: 'quota.exhausted', scope: 'account', code: FAILURE.QUOTA_EXCEEDED,
          message: '读数显示 ' + spent.map(windowKey).join('、') + ' 已用尽', evidence: 'reading', outputStarted: false, untilMs, resetSource: untilMs === null ? 'default' : 'reading', ...poolFacts(record, current),
        })
      }
    } else {
      const known = windows.flatMap((window) => (window.wide && window.remaining !== null ? [window.remaining] : []))
      // 请求刚被明确拒过的，冷却没到点之前读数说还有余量不作数；到点了却还是满的也不算好了（接着重查）
      if (known.length > 0 && !windows.some((window) => window.wide && window.drained)) for (const event of open) if (dueOf(event) <= at) drafts.push(resetDraft(record, event, { verified: true, remainingPercent: Math.min(...known) }))
    }
    for (const window of windows) {
      if (window.remaining === null || window.remaining <= 0 || window.remaining > LOW_PERCENT || window.exhausted) continue
      const key = windowKey(window)
      const last = eventsOf(events, record).findLast((event) => event.type === 'quota.low' && windowKey(event.window) === key)
      // 同一个周期只说一次；周期到什么时候不知道的，隔一天再说
      if (last?.type === 'quota.low' && at < (last.resetsAt ?? last.at + 24 * 60 * MINUTE)) continue
      drafts.push({
        ...base(record, at, 'low:' + id + ':' + key + ':' + (window.resetsAt ?? at)), type: 'quota.low', window: { kind: window.kind, scope: window.scope },
        remainingPercent: window.remaining, thresholdPercent: LOW_PERCENT, resetsAt: window.resetsAt, readingSource: source === 'request' ? 'header' : 'refresh', isCurrent: current,
      })
    }
    return drafts
  }

  /** @param {AccountRecord} record @param {boolean} wasCurrent */
  function poolFacts(record, wasCurrent) {
    const entry = routes.find((candidate) => candidate.provider === record.provider && candidate.pool === poolOf(record))
    const view = entry === undefined ? null : poolNow(entry)
    return { wasCurrent, poolExhausted: view?.poolExhausted ?? false, earliestRecoveryAt: view === null ? statusOf(record).earliestRecoveryAt : view.earliestRecoveryAt }
  }

  /**
   * 选号引擎刚为一次失败记下冷却：明确的额度用尽就是一回用尽的开头（同一回只记一条）。
   * @param {CooldownEntry} entry @param {{ code?: string, message?: string, retryAfterMs?: number | null }} error @param {Trace} trace
   */
  function onCooldown(entry, error, trace) {
    const record = find(entry.provider, entry.accountId)
    if (entry.reason !== FAILURE.QUOTA_EXCEEDED || record === undefined) return
    const at = now()
    // 换不换当前号在这之后才定：此刻看到的就是出错那一刻的
    const facts = poolFacts(record, isCurrent(record))
    enqueue(async () => {
      if (openExhausted((await log.read()).events, record).some((event) => (event.model ?? null) === entry.model)) return []
      return [{
        ...base(record, at, ['exhausted', entry.provider, entry.accountId, entry.model ?? '*', at].join(':')), type: 'quota.exhausted',
        ...(entry.model === null ? {} : { model: entry.model }), scope: entry.scope, code: String(error.code ?? entry.reason), message: scrub(error.message).slice(0, 500), evidence: 'request',
        outputStarted: !entry.failedBeforeOutput, untilMs: entry.untilMs, resetSource: Number(error.retryAfterMs) > 0 ? 'server' : 'default', ...facts, ...trace,
      }]
    })
  }

  /** 每回用尽重查到哪了（只在内存里：重启后从头数）。 @type {Map<string, { nextAt: number, checks: Array<{ at: number, resetsAt?: number, code?: string, message?: string }> }>} */
  const rechecks = new Map()

  /** 到点的几回用尽各查一次真实额度（02 §3「一回用尽的状态」）。 */
  async function recheck() {
    if (!host.record || closed) return
    const { events } = await log.read()
    const gone = new Set(events.flatMap((event) => (event.type === 'quota.recheck.gave_up' ? [event.exhaustedEventId] : [])))
    for (const record of accounts()) {
      // 停用的号不替它发请求（同别的自动读取）；这一回用尽留着，启用之后再查
      if (!record.enabled) continue
      for (const event of openExhausted(events, record)) {
        const progress = rechecks.get(event.id) ?? { nextAt: Math.max(dueOf(event), event.untilMs ?? event.at + 5 * MINUTE), checks: [] }
        rechecks.set(event.id, progress)
        if (gone.has(event.id) || now() < Math.max(progress.nextAt, dueOf(event))) continue
        await recheckOne(record, event, progress)
      }
    }
    await tail
  }

  /** @param {AccountRecord} record @param {ExhaustedEvent} event @param {{ nextAt: number, checks: Array<{ at: number, resetsAt?: number, code?: string, message?: string }> }} progress */
  async function recheckOne(record, event, progress) {
    const { provider, accountId } = record
    if (!host.canFetch(provider, accountId)) return enqueue(async () => [resetDraft(record, event, { verified: false, unknownReason: 'NOT_QUERYABLE' })])
    // ChatGPT 的读数不到 5 分钟不再读
    if (provider === 'chatgpt' && now() - (host.readingOf(provider, accountId)?.fetchedAt ?? 0) < CHATGPT_POLL_MS) return undefined
    /** @type {{ at: number, resetsAt?: number, code?: string, message?: string }} */
    const check = { at: now() }
    try {
      await host.forceFresh({ provider, accountId })
      // 搭上了到点之前就发出去的那一次读取：不算数，下一轮再查
      if ((host.readingOf(provider, accountId)?.fetchedAt ?? 0) < dueOf(event)) return undefined
      // 按模型记的用尽，整号的读数说不清那个模型
      if (event.model !== undefined) return enqueue(async () => [resetDraft(record, event, { verified: false, unknownReason: 'MODEL_SCOPED' })])
      await tail
      if (!openExhausted((await log.read()).events, record).some((open) => open.id === event.id)) return undefined
      const spent = windowsOf(host.candidates(provider).find((candidate) => candidate.accountId === accountId)).filter((window) => window.wide && window.drained)
      if (spent.length === 0) return enqueue(async () => [resetDraft(record, event, { verified: false, unknownReason: 'NO_READING' })])
      const resetsAt = latest(spent.map((window) => window.resetsAt))
      if (resetsAt !== null && resetsAt > now() && resetsAt > Math.max(event.untilMs ?? 0, ...progress.checks.map((entry) => entry.resetsAt ?? 0))) {
        progress.nextAt = resetsAt
        progress.checks = [{ ...check, resetsAt }]
        return undefined
      }
      if (resetsAt !== null) check.resetsAt = resetsAt
    } catch (error) {
      const { code, message } = /** @type {any} */ (error)?.failures?.[0] ?? /** @type {any} */ (error) ?? {}
      check.code = String(code ?? ERROR_CODES.QUOTA_REFRESH_FAILED)
      check.message = scrub(message).slice(0, 200)
    }
    progress.checks.push(check)
    progress.nextAt = now() + Math.min(60, 2 ** (progress.checks.length - 1)) * MINUTE
    if (progress.checks.length <= MAX_CHECKS) return undefined
    const failing = check.code !== undefined
    return enqueue(async () => [{
      ...base(record, now(), 'gaveup:' + event.id), type: 'quota.recheck.gave_up', exhaustedEventId: event.id, reason: failing ? 'refresh-failing' : 'reset-not-advancing',
      ...(failing ? {} : { resetSource: 'suspect' }), checks: progress.checks, isCurrent: isCurrent(record),
    }])
  }

  /** @type {ReturnType<typeof setInterval> | null} */
  let timer = null
  let ticking = false
  let cooled = 0
  async function tick() {
    // 冷却到点没有别的动静：条数变了才重算池
    const cooling = host.cooldowns().length
    if (cooling !== cooled) poolsChanged()
    cooled = cooling
    if (ticking || eventListeners.size === 0) return
    ticking = true
    try { await recheck() } catch (error) { warn('forge-subscription: 重查额度出错', error) } finally { ticking = false }
  }
  /** 有人听着就有定时器，没人听就没有。 */
  function setTimer() {
    const wanted = !closed && eventListeners.size + poolListeners.size > 0
    if (wanted && timer === null) { timer = setInterval(() => { void tick() }, TICK_MS); timer.unref() }
    if (!wanted && timer !== null) { clearInterval(timer); timer = null }
  }
  /** @template T @param {Set<T>} listeners @param {T} listener */
  function listen(listeners, listener) {
    if (typeof listener !== 'function') throw new ServiceError(ERROR_CODES.BAD_REQUEST, '监听者必须是函数')
    // 同一个函数订两次是两份，各退各的
    const own = /** @type {T} */ (/** @type {unknown} */ ((/** @type {unknown} */ value) => /** @type {Function} */ (/** @type {unknown} */ (listener))(value)))
    listeners.add(own)
    setTimer()
    return () => { listeners.delete(own); setTimer() }
  }

  // ── 哪个会话在哪个号上 ─────────────────────────────────────────────────

  /** 每个会话的上一步，最近的在后。 @type {Map<string, { provider: string, pool: string | null, accountId: string, model: string, at: number }>} */
  const served = new Map(Object.entries(state.selection.get().served ?? {}).filter(([, entry]) => typeof entry?.accountId === 'string' && typeof entry?.at === 'number').sort(([, a], [, b]) => a.at - b.at))
  let servedWrittenAt = 0
  const writeServed = () => {
    servedWrittenAt = now()
    state.selection.update((/** @type {any} */ file) => ({ ...file, served: Object.fromEntries(served) })).catch((/** @type {unknown} */ error) => warn('forge-subscription: 写会话的上一步失败', error))
  }

  /** 一次请求出了内容。 @param {{ sessionId: string, provider: string, pool: string | null, accountId: string, model: string }} step */
  function onServed({ sessionId, ...step }) {
    const at = now()
    const last = served.get(sessionId)
    served.delete(sessionId)
    served.set(sessionId, { ...step, at })
    for (const oldest of served.keys()) { if (served.size <= MAX_CURSORS) break; served.delete(oldest) }
    if (last?.accountId !== step.accountId || last.provider !== step.provider || last.model !== step.model || at - servedWrittenAt >= SERVED_WRITE_MS) writeServed()
    // 到点之后真发成了一次，这一回用尽就结束了（查不了额度的号也能这样结束）
    const record = find(step.provider, step.accountId)
    if (record === undefined) return
    enqueue(async () => openExhausted((await log.read()).events, record).filter((event) => (event.model === undefined || event.model === step.model) && Math.max(dueOf(event), event.untilMs ?? 0) <= at).map((event) => resetDraft(record, event, { verified: true })))
  }

  /** @returns {SubServing['active'][number][]} */
  function activeNow() {
    const requests = host.active().filter((entry) => entry.provider !== 'claude').flatMap(({ committed, purpose, ...entry }) => {
      const route = routeNameOf(entry.provider, entry.pool)
      return route === null ? [] : [{ ...entry, route, kind: /** @type {const} */ ('request'), state: committed ? 'outputting' : 'waiting-output', ...(purpose === undefined ? {} : { purpose }) }]
    })
    // 桥的会话看它自己的表：两轮之间原生还开着，绑定已经放掉了
    const bridged = host.bridgeRows().map(({ lastRebuild, ...row }) => ({ ...row, ...(lastRebuild === undefined ? {} : { lastRebuild: lastRebuild.at }) }))
    return [...requests, ...bridged]
  }

  // ── 对外的方法 ─────────────────────────────────────────────────────────

  let discoveredAt = Number.NEGATIVE_INFINITY
  /** 账号发现：头一次等它，之后隔几分钟在后台再做一次。 */
  async function discovered() {
    const first = discoveredAt === Number.NEGATIVE_INFINITY
    if (!first && now() - discoveredAt < DISCOVER_MS) return
    const round = host.discover()
    if (first) await round
    else round.catch((error) => warn('forge-subscription: 发现账号失败', error))
    discoveredAt = now()
  }

  async function inventory() {
    const built = await host.inventory()
    const active = activeNow().filter((row) => row.state !== 'idle')
    /** @param {string} provider @param {string | null} [pool] */
    const serving = (provider, pool) => new Set(active.filter((row) => row.provider === provider && (pool === undefined || row.pool === pool)).map((row) => row.sessionId)).size
    /** @param {any} account @param {string} provider */
    const safe = ({ email: _email, ...account }, provider) => {
      const record = find(provider, account.accountId)
      return { ...account, label: record === undefined ? null : alias(record), quotaError: account.quotaError === null ? null : scrub(account.quotaError), ...(account.pool === 'siwc' ? { inner: 'siwc' } : {}) }
    }
    return {
      ...built,
      providers: built.providers.map((/** @type {any} */ provider) => ({
        ...provider,
        ...(typeof provider.reason === 'string' ? { reason: scrub(provider.reason) } : {}),
        servingNow: serving(provider.id),
        ...(Array.isArray(provider.pools) ? { pools: provider.pools.map((/** @type {any} */ pool) => ({ ...pool, servingNow: serving(provider.id, pool.id) })) } : {}),
        accounts: provider.accounts.map((/** @type {any} */ account) => safe(account, provider.id)),
      })),
    }
  }

  /** @param {{ route: string, model: string }} q @returns {Promise<SubReading>} */
  async function readingFor(q) {
    const route = String(q?.route)
    const entry = routes.find((candidate) => candidate.route === route)
    if (entry === undefined) return { state: 'unknown', at: null, reason: 'NOT_COVERED', route }
    await discovered()
    const { provider, pool } = entry
    const picked = await host.probe(route, String(q?.model))
    const record = find(provider, picked.accountId ?? currentOfPool(membersOf(entry), provider, pool)?.accountId)
    if (record === undefined) return { state: 'unknown', at: null, reason: 'NO_ACCOUNT', route, provider, pool }
    host.touch([record])
    const account = host.snapshot().providers.find((/** @type {any} */ row) => row.id === provider)?.accounts.find((/** @type {any} */ row) => row.accountId === record.accountId)
    const at = typeof account?.ageMs === 'number' ? now() - account.ageMs : null
    const usableNow = picked.accountId !== null && account?.needsLogin !== true
    const where = { at, route, provider, pool, accountId: record.accountId, label: alias(record), usableNow, earliestRecoveryAt: usableNow ? null : picked.recoveryAt ?? statusOf(record).earliestRecoveryAt }
    if (at === null || account.windows.length === 0) {
      return { state: 'unknown', reason: account?.needsLogin === true ? 'NEEDS_LOGIN' : (host.readingOf(provider, record.accountId)?.lastError ?? null) !== null ? 'REFRESH_FAILED' : 'NO_READING', ...where }
    }
    return {
      state: account.quotaSource === 'live' ? 'live' : 'stale', ...where,
      ...(account.needsLogin ? { reason: /** @type {const} */ ('NEEDS_LOGIN') } : {}),
      windows: account.windows.map((/** @type {any} */ window) => ({ kind: window.kind, scope: window.scope ?? null, remainingPercent: window.remainingPercent, resetsAt: ms(window.resetsAt) })),
    }
  }

  /** 每条路由 DSH 此刻列出来的模型（停用的、不放行的已经不在里面），窗口就是 DSH 看到的那个（人设的已算在内）。 @returns {Promise<SubModelRow[]>} */
  async function models() {
    await discovered()
    const llm = host.llm()
    if (llm === undefined) throw new ServiceError(ERROR_CODES.QUOTA_UNAVAILABLE, 'DSH 的模型服务不可用')
    /** @type {string[]} */
    const failures = []
    const rows = await Promise.all(routes.map(async ({ route, provider, pool, kind }) => {
      try {
        /** @type {Array<{ id: string }>} */
        const listed = await llm.listModels(route)
        return await Promise.all(listed.map(async ({ id: model }) => {
          const window = (await llm.resolveModelInfo?.(route, model).catch(() => null))?.context?.contextWindow
          const known = typeof window === 'number' && window > 0
          const picked = await host.probe(route, model)
          return /** @type {SubModelRow} */ ({
            provider, model, route, routeKind: kind, pool, contextWindow: known ? window : MIN_CONTEXT_WINDOW, contextWindowSource: known ? 'catalog' : 'fallback-min',
            usableNow: picked.accountId !== null, earliestRecoveryAt: picked.recoveryAt, sessionOptions: [], enforcement: 'route',
          })
        }))
      } catch (/** @type {any} */ error) {
        failures.push(route + '：' + scrub(error?.message ?? error))
        return []
      }
    }))
    const all = rows.flat()
    // 一条也没列出来、又有读不到的：是查不到，不是没有模型
    if (all.length === 0 && failures.length > 0) throw new ServiceError(ERROR_CODES.QUOTA_UNAVAILABLE, '读不到模型目录（' + failures.join('；') + '）')
    return all
  }

  /** @param {{ provider: string, pool?: string }} q */
  async function currentAccount(q) {
    const { provider, pool } = host.poolScope(q)
    return { ok: true, provider, pool, current: refOf(provider, currentIn(provider, pool)?.accountId) }
  }

  /**
   * 停用的号、这条路由用不上的号（Grok 的 API key、旧版经官方 CLI 登记的）不许经接缝设为当前：设了只会取消原当前号的置顶，池里就没有当前号了。
   * 面板的「设为当前」不走这里，照旧。没有这个号、不在这个池里的，留给 host.setCurrent 报它们自己的码。
   * @param {{ provider: string, pool?: string, accountId: string }} q
   */
  function requireSwitchable(q) {
    const { provider, pool } = host.poolScope(q)
    const record = find(provider, q.accountId)
    if (record === undefined || poolOf(record) !== pool) return
    const route = routeNameOf(provider, pool)
    if (route !== null && !host.isRouteAccount(record)) throw new ServiceError(ERROR_CODES.ACTION_UNSUPPORTED, '这个号不能用在 ' + route + ' 这条路由上，不能设为当前')
    if (!record.enabled) throw new ServiceError(ERROR_CODES.ACTION_UNSUPPORTED, '这个号已停用：先启用它，再设为当前')
  }

  /** 同面板上的「设为当前」（多拒两种，见 requireSwitchable），记下是谁设的；不在哪一次请求里换号重发。 @param {{ provider: string, pool?: string, accountId: string, by: 'leader' | 'panel', actor?: { sessionId: string } }} q */
  async function setCurrent(q) {
    await discovered()
    const actor = q?.actor?.sessionId
    if (actor !== undefined && (typeof actor !== 'string' || actor.length > 200)) throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'actor.sessionId 必须是会话 id')
    requireSwitchable(q)
    const { provider, pool, from } = await host.setCurrent(q, actor)
    const record = currentIn(provider, pool)
    const status = record === null ? { usableNow: false, earliestRecoveryAt: null } : statusOf(record)
    return { ok: true, provider, pool, from: refOf(provider, from), current: refOf(provider, record?.accountId), usableNow: status.usableNow, earliestRecoveryAt: status.earliestRecoveryAt }
  }

  /** @param {{ provider?: string, pool?: string, accountId?: string, sessionId?: string }} [q] @returns {Promise<SubServing>} */
  async function servingSessions(q = {}) {
    /** @param {{ sessionId: string, provider: string, pool: string | null, accountId: string | null }} row */
    const wanted = (row) => (['sessionId', 'provider', 'pool', 'accountId']).every((key) => /** @type {any} */ (q)?.[key] === undefined || /** @type {any} */ (q)[key] === /** @type {any} */ (row)[key])
    return { active: activeNow().filter(wanted), last: [...served].reverse().map(([sessionId, entry]) => ({ sessionId, ...entry })).filter(wanted) }
  }

  /** ChatGPT 的读数不到 5 分钟就给盘上的（算进 skipped）；这不是「面板点刷新」。 @param {{ provider?: string, accountId?: string }} [q] */
  async function refresh(q = {}) {
    const recent = (/** @type {AccountRecord} */ record) => record.provider === 'chatgpt' && now() - (host.readingOf(record.provider, record.accountId)?.fetchedAt ?? 0) < CHATGPT_POLL_MS
    const result = await host.refresh(q ?? {}, recent)
    return {
      ok: result.ok, refreshed: result.refreshed.length, skipped: result.skipped.length,
      failures: result.failures.map((/** @type {any} */ failure) => ({ accountId: failure.accountId, code: failure.code, message: scrub(failure.message) })),
      inventory: await inventory(),
    }
  }

  /**
   * 切号记录，旧的在前：事件日志里的，加上日志开始之前就有的那些（accounts.json 的切号记录，编号是 before:<序号>）。
   * after 是毫秒时刻（只要晚于它的）；limit 只留最近几条。
   * @param {{ after?: number, limit?: number }} [q] @returns {Promise<SwitchedEvent[]>}
   */
  async function switches(q = {}) {
    await tail
    const { events } = await log.read()
    const logged = events.filter((event) => event.type === 'account.switched')
    const known = new Set(logged.map((event) => event.dedupKey))
    const older = (state.accounts.get().switches ?? []).flatMap((entry, index) => switchDrafts(entry, accounts(), []).filter((draft) => !known.has(draft.dedupKey)).map((draft) => ({ id: 'before:' + index, epoch: 'before', seq: index, ...draft })))
    const all = /** @type {SwitchedEvent[]} */ ([...older, ...logged]).sort((a, b) => a.at - b.at).filter((event) => typeof q?.after !== 'number' || event.at > q.after)
    return typeof q?.limit === 'number' ? all.slice(Math.max(0, all.length - Math.max(0, q.limit))) : all
  }

  /** @param {{ after?: { epoch: string, seq: number }, limit?: number }} [q] */
  async function events(q = {}) {
    await tail
    const file = await log.read()
    const after = q?.after
    const epochChanged = after !== undefined && after !== null && after.epoch !== file.epoch
    const from = after === undefined || after === null || epochChanged ? 0 : after.seq
    /** @param {SubEvent | undefined} event */
    const cursor = (event) => (event === undefined ? null : { epoch: event.epoch, seq: event.seq })
    const limit = typeof q?.limit === 'number' && q.limit > 0 ? q.limit : file.events.length
    return { epoch: file.epoch, events: file.events.filter((event) => event.seq > from).slice(0, limit), last: cursor(file.events.at(-1)), oldest: cursor(file.events[0]), epochChanged }
  }

  /** 只看内存；过期的读数在后台读一次（调用了就算有人在看）。没有号的池不列，点名要的照给。 @param {{ pools?: ReadonlyArray<PoolRef> }} [q] @returns {Promise<SubPoolSnapshot[]>} */
  async function poolSnapshot(q = {}) {
    await discovered()
    const asked = q?.pools
    const all = syncPools().filter((view) => (asked === undefined ? view.accounts.length > 0 : asked.some((pool) => pool.provider === view.provider && (pool.pool ?? null) === view.pool)))
    host.touch(all.flatMap((view) => membersOf(view)))
    return all
  }

  const seam = Object.freeze({
    /** @returns {any} */
    describe: () => ({
      ...host.describe(),
      ...(SEAM_METHODS.every((name) => typeof (/** @type {any} */ (seam)[name]) === 'function') ? { seam: SEAM_VERSION } : {}),
      routes: routes.map(({ route, provider, pool, kind }) => ({ route, provider, pool, kind })),
      sessionOptions: [],
    }),
    inventory, readingFor, models,
    /** 只认本模块此刻登记的路由名：DSH 自带的（kimi-coding 之类）归同一家也不是本模块在服务。 @param {{ provider: string, model: string }} q */
    routeOf: async (q) => {
      const entry = routes.find(({ route }) => route === q?.provider)
      return entry === undefined ? null : { route: entry.route, pool: entry.pool }
    },
    isModelEnabled: host.isModelEnabled,
    currentAccount, setCurrent, servingSessions,
    cooldowns: host.cooldowns,
    refresh, switches, events,
    /** @param {(event: SubEvent) => void} listener */
    onEvent: async (listener) => listen(eventListeners, listener),
    poolSnapshot,
    /** @param {(change: PoolRef & { revision: number }) => void} listener */
    onPoolChange: async (listener) => { const off = listen(poolListeners, listener); syncPools(); return off },
    /** @param {{ sessionId: string, options: Record<string, string>, signal?: AbortSignal }} q */
    setSessionOptions: async (q) => {
      if (q?.signal?.aborted) throw new ServiceError(ERROR_CODES.ABORTED, '已中止，什么也没写')
      const [key] = Object.keys(q?.options ?? {})
      if (key !== undefined) throw new ServiceError(ERROR_CODES.UNKNOWN_OPTION, '没有这个按会话的选项：' + key)
      return { ok: true, options: {} }
    },
    clearSessionOptions: async () => ({ ok: true }),
    sessionOptionsOf: async () => ({}),
  })

  return {
    seam,
    onCooldown: (/** @type {Parameters<typeof onCooldown>} */ ...args) => { try { onCooldown(...args) } catch (error) { warn('forge-subscription: 记额度用尽出错', error) } },
    onServed: (/** @type {Parameters<typeof onServed>[0]} */ step) => { try { onServed(step) } catch (error) { warn('forge-subscription: 记会话的上一步出错', error) } },
    selectionChanged: poolsChanged,
    /** 这一次写读数是请求引出来的。写的那一步在 run 里同步做完。 @template T @param {() => T} run @returns {T} */
    viaRequest: (run) => { viaRequest = true; try { return run() } finally { viaRequest = false } },
    /** @param {string} provider @param {string} accountId */
    relogged: (provider, accountId) => { relogged.add(provider + ':' + accountId) },
    /** 给测试：到点的现在就查。 */
    recheck,
    async close() {
      closed = true
      setTimer()
      unwatchAccounts()
      unwatchReadings()
      await tail
    },
  }
}
