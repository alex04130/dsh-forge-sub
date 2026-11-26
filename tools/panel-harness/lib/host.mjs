// 假宿主：按 docs/panel-contract.md 从夹具回答 /api/subscription/* 的请求，并实现登录会话的状态机
// （starting → pending → verifying → authorized | failed，任何未结束的状态 → cancelled | expired）。
// 贴回分两种（契约 §3）：{ id, code } 是授权页给的代码；{ id, callbackUrl } 是浏览器最后停在的本机回调地址，
// 宿主核对它和这次登录的 redirect_uri 对得上，再转给官方登录进程（这里用 setRelayOutcome 排好官方进程的反应）。
// 报错的形状和文案照 host/ 里的实现：{ ok: false, error: { code, message } } 加状态码。
import { account as makeAccount, recompute, win } from '../fixtures/inventory.mjs'

const ENDED = new Set(['authorized', 'failed', 'cancelled', 'expired'])
const clone = (value) => JSON.parse(JSON.stringify(value))

/** 各种登录方式在官方工具给出链接之后的样子。 */
const FIRST_STEP = {
  device: { state: 'pending', url: 'https://auth.openai.com/codex/device', userCode: '2D9Y-GOCOH', needsCode: false },
  browser: { state: 'pending', url: 'https://auth.openai.com/oauth/authorize?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback', needsCode: false, acceptsCallback: true },
  oauth: { state: 'pending', url: 'https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a&response_type=code', needsCode: true },
  token: { state: 'pending', url: 'https://claude.ai/oauth/authorize?code=true&scope=user%3Ainference', needsCode: true },
}

/**
 * @param {{ inventory: any, clock: { now: number }, events: any[] }} options events：与 window.open 共用的一条时间线
 */
export function createHost({ inventory, clock, events }) {
  let current = clone(inventory)
  /** @type {Map<string, any>} */
  const sessions = new Map()
  /** @type {Array<{ method: string, path: string, body: any }>} */
  const calls = []
  /** @type {Map<string, Array<() => void>>} 被按住的路由：请求到了先不回 */
  const held = new Map()
  /** @type {Map<string, Array<{ status: number, body: any }>>} 预先排好的回答（一次性） */
  const queued = new Map()
  let sequence = 0
  let correctCode = 'CORRECT-CODE'
  let firstStep = null
  /** 回调地址转交给官方登录进程之后，它的反应（下一次查询状态时生效）。缺省：登录成了。 */
  let relayOutcome = { state: 'authorized' }

  class HttpError extends Error {
    constructor(status, code, message) { super(message); this.status = status; this.code = code }
  }
  const iso = (ms) => new Date(ms).toISOString()
  const snapshot = () => ({ ...clone(current), at: iso(clock.now) })
  const providerOf = (id) => {
    const found = current.providers.find((entry) => entry.id === id)
    if (found === undefined) throw new HttpError(404, 'UNKNOWN_PROVIDER', '没有这家供应商：' + String(id))
    return found
  }
  const locate = (body) => {
    for (const entry of current.providers) {
      if (body.provider !== undefined && body.provider !== null && entry.id !== body.provider) continue
      const found = entry.accounts.find((candidate) => candidate.accountId === body.accountId)
      if (found !== undefined) return { provider: entry, account: found }
    }
    throw new HttpError(404, 'UNKNOWN_ACCOUNT', '没有这个账号：' + String(body.accountId))
  }
  const replaceProvider = (entry) => { current.providers = current.providers.map((other) => (other.id === entry.id ? recompute(entry) : other)) }
  const swap = (list, from, to) => list.map((item) => (item === from ? to : item))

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
    expiresAt: iso(session.expiresAt),
    inventory: session.state === 'authorized' ? snapshot() : null,
  })
  const applyPatch = (session, patch) => {
    if (ENDED.has(session.state)) return
    for (const key of ['url', 'userCode', 'needsCode', 'acceptsCallback', 'message', 'state']) if (patch[key] !== undefined) session[key] = patch[key]
    if (session.state === 'authorized') authorize(session)
  }
  /** 官方工具说成了：新增的登记一个账号，重新登录的把「要登录」清掉。 */
  const authorize = (session) => {
    const entry = providerOf(session.provider)
    if (session.accountId === null) {
      session.accountId = 'new-' + session.id.slice(3)
      entry.accounts = [...entry.accounts, makeAccount(session.accountId, entry.name + ' ' + (entry.accounts.length + 1), {
        email: 'new@example.com', auth: session.method, windows: [win('5h', 100), win('weekly', 97)],
      })]
    } else {
      entry.accounts = entry.accounts.map((candidate) => (candidate.accountId !== session.accountId ? candidate : {
        ...candidate, needsLogin: false, state: 'available', quotaSource: 'live', quotaError: null, quotaErrorCode: null, ageMs: 900,
        windows: candidate.windows.length > 0 ? candidate.windows : [win('5h', 100), win('weekly', 97)],
      }))
    }
    replaceProvider(entry)
  }
  const sessionOf = (id) => {
    const session = typeof id === 'string' ? sessions.get(id) : undefined
    if (session === undefined) throw new HttpError(404, 'NOT_FOUND', '没有这次登录（可能已经结束太久）')
    return session
  }

  const routes = {
    'GET inventory': () => snapshot(),
    'POST refresh': (body) => {
      if (typeof body.accountId === 'string') {
        const { provider: entry, account } = locate(body)
        if (!account.actions.includes('refresh')) throw new HttpError(400, 'QUOTA_UNAVAILABLE', '这个账号的额度没有可以现查的官方接口')
        entry.accounts = entry.accounts.map((candidate) => (candidate === account ? { ...candidate, quotaSource: 'live', ageMs: 300 } : candidate))
        replaceProvider(entry)
        return { ok: true, refreshed: [{ provider: entry.id, accountId: account.accountId }], skipped: [], failures: [], inventory: snapshot() }
      }
      if (body.provider !== undefined) providerOf(body.provider)
      const targets = current.providers.filter((entry) => body.provider === undefined || entry.id === body.provider)
        .flatMap((entry) => entry.accounts.filter((candidate) => candidate.enabled).map((candidate) => ({ provider: entry.id, accountId: candidate.accountId, can: candidate.actions.includes('refresh') })))
      return {
        ok: true,
        refreshed: targets.filter((target) => target.can).map(({ provider, accountId }) => ({ provider, accountId })),
        skipped: targets.filter((target) => !target.can).map(({ provider, accountId }) => ({ provider, accountId })),
        failures: [],
        inventory: snapshot(),
      }
    },
    'POST accounts/pin': (body) => mutate(body, (account, entry) => {
      entry.accounts = entry.accounts.map((candidate) => (candidate === account ? candidate : { ...candidate, pinned: false, actions: swap(candidate.actions, 'unpin', 'pin') }))
      return { ...account, pinned: true, actions: swap(account.actions, 'pin', 'unpin') }
    }),
    'POST accounts/unpin': (body) => mutate(body, (account) => ({ ...account, pinned: false, actions: swap(account.actions, 'unpin', 'pin') })),
    'POST accounts/disable': (body) => mutate(body, (account) => ({ ...account, enabled: false, pinned: false, actions: swap(swap(account.actions, 'disable', 'enable'), 'unpin', 'pin').filter((action) => action !== 'refresh') })),
    'POST accounts/enable': (body) => mutate(body, (account) => ({ ...account, enabled: true, actions: ['refresh', ...swap(account.actions, 'enable', 'disable')] })),
    'POST accounts/rename': (body) => {
      const label = typeof body.label === 'string' ? body.label.trim() : ''
      if (label === '') throw new HttpError(400, 'BAD_REQUEST', 'label 必填')
      if (label.length > 80) throw new HttpError(400, 'BAD_REQUEST', 'label 不能超过 80 个字符')
      return mutate(body, (account) => ({ ...account, label }))
    },
    'POST accounts/remove': (body) => mutate(body, () => null),
    'POST cooldown/clear': (body) => {
      const result = mutate(body, (account) => ({ ...account, cooldownUntil: null, actions: account.actions.filter((action) => action !== 'clear-cooldown') }))
      return { ok: true, cleared: 1, inventory: result.inventory }
    },
    'POST login/start': (body) => {
      const existing = typeof body.accountId === 'string' && body.accountId !== '' ? locate(body) : null
      const entry = existing === null ? providerOf(body.provider) : existing.provider
      const flows = entry.login.methods.filter((method) => method.id !== 'api-key')
      if (body.method === 'api-key') throw new HttpError(400, 'BAD_REQUEST', 'API key 不走登录流程，直接填 key')
      if (flows.length === 0) throw new HttpError(400, 'ACTION_UNSUPPORTED', '这家用的是 API key，不走登录流程')
      const method = body.method === undefined || body.method === null ? flows[0].id : String(body.method)
      if (!flows.some((candidate) => candidate.id === method)) throw new HttpError(400, 'BAD_REQUEST', '这里不能用这种登录方式：' + method)
      // 同一个账号（或同一家的「新增」）同时只有一次登录：先取消上一次。
      const key = entry.id + ':' + (existing === null ? 'new' : existing.account.accountId)
      for (const other of sessions.values()) if (other.key === key && !ENDED.has(other.state)) { other.state = 'cancelled'; other.message = null }
      sequence += 1
      const session = {
        id: 'lg_' + String(sequence).padStart(6, '0'), key, provider: entry.id, method, accountId: existing === null ? null : existing.account.accountId,
        state: 'starting', url: null, userCode: null, needsCode: false, acceptsCallback: false, message: null, expiresAt: clock.now + 15 * 60_000,
        steps: [firstStep ?? FIRST_STEP[method] ?? FIRST_STEP.oauth], codes: [], relayed: 0,
      }
      sessions.set(session.id, session)
      return { ok: true, login: view(session) }
    },
    'POST login/status': (body) => {
      const session = sessionOf(body.id)
      const step = session.steps.shift()
      if (step !== undefined) applyPatch(session, step)
      return { ok: true, login: view(session) }
    },
    'POST login/submit': (body) => {
      const session = sessionOf(body.id)
      if (body.callbackUrl !== undefined) return relay(session, body.callbackUrl)
      if (ENDED.has(session.state)) throw new HttpError(400, 'BAD_REQUEST', '这次登录已经结束')
      if (!session.needsCode) throw new HttpError(400, 'BAD_REQUEST', '这次登录不需要贴回代码')
      if (session.state !== 'pending') throw new HttpError(400, 'BAD_REQUEST', session.state === 'verifying' ? '上一段代码还在校验' : '登录链接还没准备好')
      const code = typeof body.code === 'string' ? body.code.trim() : ''
      if (code === '' || /[\r\n]/.test(code)) throw new HttpError(400, 'BAD_REQUEST', '代码不能为空，也不能带换行')
      session.codes.push(code)
      session.state = 'verifying'
      session.message = null
      // 官方工具的回答要到下一次查询状态时才出来。
      session.steps.push(code === correctCode ? { state: 'authorized' } : { state: 'pending', message: 'Invalid code. Please make sure the full code was copied' })
      return { ok: true, login: view(session) }
    },
    'POST login/cancel': (body) => {
      const session = sessionOf(body.id)
      if (!ENDED.has(session.state)) { session.state = 'cancelled'; session.message = null }
      return { ok: true, login: view(session) }
    },
    'POST credentials/set': (body) => {
      const existing = typeof body.accountId === 'string' && body.accountId !== '' ? locate(body) : null
      const entry = existing === null ? providerOf(body.provider) : existing.provider
      if (!entry.login.methods.some((method) => method.id === 'api-key')) throw new HttpError(400, 'ACTION_UNSUPPORTED', '这家不用 API key')
      const value = typeof body.value === 'string' ? body.value.trim() : ''
      if (value === '' || /\s/.test(value)) throw new HttpError(400, 'BAD_REQUEST', 'key 不能为空，也不能带空白')
      let accountId
      if (existing === null) {
        accountId = 'key-' + entry.id + '-' + (entry.accounts.length + 1)
        entry.accounts = [...entry.accounts, makeAccount(accountId, entry.name, {
          origin: 'credential', auth: 'api-key', windows: entry.id === 'deepseek' ? [] : [win('5h', 100), win('weekly', 100)],
          balances: entry.id === 'deepseek' ? { CNY: { total: 12.5, granted: 2.5, toppedUp: 10 } } : null,
          actions: ['refresh', 'pin', 'disable', 'rename', 'set-key', 'remove'],
        })]
      } else {
        accountId = existing.account.accountId
        entry.accounts = entry.accounts.map((candidate) => (candidate !== existing.account ? candidate : {
          ...candidate, state: 'available', needsLogin: false, quotaSource: 'live', quotaError: null, quotaErrorCode: null, ageMs: 400,
          balances: entry.id === 'deepseek' ? { CNY: { total: 12.5, granted: 2.5, toppedUp: 10 } } : candidate.balances,
          windows: entry.id === 'deepseek' ? [] : candidate.windows.length > 0 ? candidate.windows : [win('5h', 100), win('weekly', 100)],
          actions: candidate.actions.includes('refresh') ? candidate.actions : ['refresh', ...candidate.actions],
        }))
      }
      replaceProvider(entry)
      return { ok: true, accountId, inventory: snapshot() }
    },
  }

  /**
   * 贴回的回调地址（照 host/login.js 的 relay 与 providers/runtime/login.js 的 callbackPath）：只认 http、本机回环主机、
   * 端口和路径都和授权链接里的 redirect_uri 相同的地址。拒绝的原因从不带贴回内容的任何部分。
   */
  function relay(session, pasted) {
    if (ENDED.has(session.state)) throw new HttpError(400, 'BAD_REQUEST', '这次登录已经结束')
    if (!session.acceptsCallback) throw new HttpError(400, 'BAD_REQUEST', '这次登录不接受贴回地址')
    if (session.state !== 'pending') throw new HttpError(400, 'BAD_REQUEST', session.state === 'verifying' ? '上一次贴回的地址还在等官方登录进程的结果' : '登录链接还没准备好')
    let redirect = null
    try { redirect = new URL(new URL(session.url).searchParams.get('redirect_uri')) } catch { redirect = null }
    if (redirect === null) throw new HttpError(400, 'BAD_REQUEST', '登录链接还没准备好')
    let url = null
    try { url = new URL(String(pasted).trim()) } catch { url = null }
    const loopback = url !== null && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (!loopback || url.protocol !== 'http:' || url.port !== redirect.port || url.pathname !== redirect.pathname) throw new HttpError(400, 'BAD_REQUEST', '贴回的不是这次登录的回调地址')
    session.relayed += 1
    session.state = 'verifying'
    session.message = null
    session.steps.push(relayOutcome)
    return { ok: true, login: view(session) }
  }

  /** 账号类动作：change 返回新账号，或 null 表示移除。 */
  function mutate(body, change) {
    const { provider: entry, account } = locate(body)
    const next = change(account, entry)
    entry.accounts = next === null ? entry.accounts.filter((candidate) => candidate.accountId !== account.accountId) : entry.accounts.map((candidate) => (candidate.accountId === account.accountId ? next : candidate))
    replaceProvider(entry)
    return { ok: true, accountId: account.accountId, inventory: snapshot() }
  }

  function answer(method, path, body) {
    const key = method + ' ' + path
    const prepared = queued.get(key)
    if (prepared !== undefined && prepared.length > 0) return prepared.shift()
    const handler = routes[key]
    if (handler === undefined) return { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: '没有这条路由：' + key } } }
    try {
      return { status: 200, body: handler(body ?? {}) }
    } catch (error) {
      if (error instanceof HttpError) return { status: error.status, body: { ok: false, error: { code: error.code, message: error.message } } }
      throw error
    }
  }

  return {
    calls,
    /** 给面板用的 fetch。只认同源的 /api/subscription/ 下的地址。 */
    fetch(input, init = {}) {
      const url = new URL(String(input))
      const prefix = '/api/subscription/'
      const method = String(init.method ?? 'GET').toUpperCase()
      const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname
      const body = init.body === undefined ? undefined : JSON.parse(init.body)
      calls.push({ method, path, body, origin: url.origin, headers: init.headers ?? {}, credentials: init.credentials })
      events.push({ type: 'fetch', method, path })
      const respond = () => {
        const { status, body: payload } = answer(method, path, body)
        return { ok: status >= 200 && status < 300, status, json: async () => clone(payload) }
      }
      const waiting = held.get(method + ' ' + path)
      if (waiting === undefined) return Promise.resolve().then(respond)
      // early：回答在请求到的那一刻就定了，只是晚送到（用来造「先发的后到」）。
      if (waiting.early) { const ready = respond(); return new Promise((resolve) => waiting.push(() => resolve(ready))) }
      return new Promise((resolve) => waiting.push(() => resolve(respond())))
    },
    /** 现在的盘点（断言用）。 */
    inventory: () => clone(current),
    /** 按住一条路由：之后的请求先不回，直到调用返回的函数。 */
    hold(key, options = {}) {
      held.set(key, Object.assign([], { early: options.early === true }))
      return () => { const waiting = held.get(key) ?? []; held.delete(key); for (const release of waiting) release() }
    },
    /** 下一次这条路由回这个（一次性）。 */
    respondOnce(key, status, body) { queued.set(key, [...(queued.get(key) ?? []), { status, body }]) },
    failOnce(key, status, code, message) { this.respondOnce(key, status, { ok: false, error: { code, message } }) },
    /** 进行中的那次登录。 */
    session: () => [...sessions.values()].at(-1) ?? null,
    /** 给进行中的登录排下一步（下一次查询状态时生效）。 */
    step(patch) { const session = this.session(); session.steps.push(patch) },
    setCorrectCode(code) { correctCode = code },
    /** 之后贴回的回调地址被官方登录进程收下后，它给出的反应（下一次查询状态时生效）。 */
    setRelayOutcome(patch) { relayOutcome = patch },
    /** 之后发起的登录，官方工具给出的第一步换成这个。 */
    setFirstStep(patch) { firstStep = patch },
    /** 宿主那边把这次登录忘了（结束状态只保留 10 分钟）。 */
    forget() { sessions.clear() },
    /** 夹具之外直接改盘点（比如让某个账号出现冷却）。 */
    edit(change) { current = change(clone(current)) ?? current },
  }
}
