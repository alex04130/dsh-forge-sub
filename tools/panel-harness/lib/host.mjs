// 假宿主：按 docs/panel-contract.md 从夹具回答 /api/subscription/* 的请求，并实现登录会话的状态机
// （starting → pending → verifying → authorized | failed，任何未结束的状态 → cancelled | expired）。
// 贴回分两种（契约 §3）：{ id, code } 是授权页给的代码；{ id, callbackUrl } 是浏览器最后停在的回调地址。
// 回调地址只有插件原生的 chatgpt codex-browser 收，它自己核对（照 providers/chatgpt/codex-oauth.js 的 parsePastedCallback：
// 先核 state，再看授权页的 error，再取授权码；拒绝的原话照它的 PASTE_MESSAGES），收下后换令牌的结果用 setExchangeOutcome 排。
// （以前经官方 codex 登录时转交给本机官方进程的那一套 2026-11-27 随旧账号一起去掉了。）
// 账号池（契约 §1 Pool、§2）：「设为当前」只取消同一家、同一个池里别的账号的置顶；新登录进一个没有启用账号的池时成为当前；
// 移除原生账号时回带 revoke（setRevoke 排）。
// 切号记录（契约 §4 GET /switches）：照宿主的 store/state.js 记——「设为当前」真换了当前号时记一条 by panel，第一把 key 进空的 key 池时
// 记一条 by login；回答时照宿主的 switches() 给每一头带上账号现在的名字（账号已经不在了是 null），时刻写成 ISO，旧的在前。
// 「主动换号」（契约 §2 POST /providers/auto-switch）：改这一家的 autoSwitch，回带盘点。
// 报错的形状和文案照 host/ 里的实现：{ ok: false, error: { code, message } } 加状态码。
import { account as makeAccount, keyPoolOf, recompute, win } from '../fixtures/inventory.mjs'

const ENDED = new Set(['authorized', 'failed', 'cancelled', 'expired'])
const clone = (value) => JSON.parse(JSON.stringify(value))

/** 插件原生浏览器授权这一次的 state（假的）：授权链接里带着它，贴回的地址要带同一个。 */
export const NATIVE_STATE = 'FakeState-7c1d2e3f4a5b'
/** 插件原生浏览器授权的链接（假的，形状照 buildAuthorizeUrl）：redirect_uri 固定是 http://localhost:1455/auth/callback。 */
export const NATIVE_AUTHORIZE_URL = 'https://auth.openai.com/oauth/authorize?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&scope=openid+profile+email+offline_access&state=' + NATIVE_STATE
/** 贴回被拒时宿主的原话（照 codex-oauth.js 的 PASTE_MESSAGES）。 */
export const PASTE_MESSAGES = {
  'empty': '贴回的内容是空的',
  'not-redirect': '贴回的不是这次登录的回调地址',
  'sign-in-page': '贴回的是授权页本身的地址：请先在浏览器里完成授权，再贴回最后停下的那一页的地址',
  'wrong-state': '这不是这次登录的回调地址（state 对不上，可能来自另一次登录）',
  'no-code': '贴回的地址里没有授权码',
  'bad-code': '贴回的授权码格式不对',
}
const CODE_SHAPE = /^[A-Za-z0-9._~+/=-]{8,4096}$/
/** 登录方式声明的等待时的一句说明（契约 §3 Login.hint）：宿主带在会话里，面板不画（弹窗里不放解释性的句子）。 */
export const HINTS = {
  'codex-browser': '在任何一台电脑的浏览器里打开链接、登录并同意；浏览器最后停在打不开的 http://localhost:1455/auth/callback?… 页面时，把地址栏里的整段地址贴回这里。',
  'codex-device': '打开链接、输入设备码并同意。',
}

/** 各种登录方式在官方工具（或插件原生的驱动）给出链接之后的样子。 */
const FIRST_STEP = {
  device: { state: 'pending', url: 'https://auth.openai.com/codex/device', userCode: '2D9Y-GOCOH', needsCode: false },
  oauth: { state: 'pending', url: 'https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a&response_type=code', needsCode: true },
  token: { state: 'pending', url: 'https://claude.ai/oauth/authorize?code=true&scope=user%3Ainference', needsCode: true },
  'codex-device': { state: 'pending', url: 'https://auth.openai.com/codex/device', userCode: '7K2P-QX9MW', needsCode: false },
  'codex-browser': { state: 'pending', url: NATIVE_AUTHORIZE_URL, needsCode: false, acceptsCallback: true },
}

/**
 * 插件原生驱动读贴回的东西（照 parsePastedCallback）：完整的回调地址、它的查询串、`code#state`、光授权码。
 * @returns {{ ok: true, code: string } | { ok: false, reason: string, error?: string }}
 */
function parsePasted(pasted, expectedState) {
  const text = typeof pasted === 'string' ? pasted.trim() : ''
  if (text === '') return { ok: false, reason: 'empty' }
  if (/[\s\0]/.test(text)) return { ok: false, reason: 'not-redirect' }
  let params
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) {
    let url
    try { url = new URL(text) } catch { return { ok: false, reason: 'not-redirect' } }
    if (url.origin === 'https://auth.openai.com' && url.pathname === '/oauth/authorize') return { ok: false, reason: 'sign-in-page' }
    const port = url.port === '' ? '80' : url.port
    if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || port !== '1455' || url.pathname !== '/auth/callback') return { ok: false, reason: 'not-redirect' }
    params = url.searchParams
  } else if (/^\??(?:code|state|error|scope)=/.test(text)) {
    params = new URLSearchParams(text.replace(/^\?/, ''))
  } else {
    const parts = text.split('#')
    if (parts.length > 2 || !CODE_SHAPE.test(parts[0])) return { ok: false, reason: 'not-redirect' }
    if (parts.length === 2) return parts[1] === expectedState ? { ok: true, code: parts[0] } : { ok: false, reason: 'wrong-state' }
    return { ok: true, code: parts[0] }
  }
  if (params.get('state') !== expectedState) return { ok: false, reason: 'wrong-state' }
  if (params.get('error') !== null) return { ok: false, reason: 'provider-error', error: params.get('error') }
  const code = params.get('code')
  if (code === null || code === '') return { ok: false, reason: 'no-code' }
  if (!CODE_SHAPE.test(code)) return { ok: false, reason: 'bad-code' }
  return { ok: true, code }
}

/**
 * @param {{ inventory: any, clock: { now: number }, events: any[], switches?: any[] }} options events：与 window.open 共用的一条时间线；
 *   switches：盘上的切号记录（{ at: 毫秒, by, provider, pool, from, to, reason? }，旧的在前），缺省是空表
 */
export function createHost({ inventory, clock, events, switches = [], models, usage }) {
  let current = clone(inventory)
  /** GET /models 与 GET /usage 的回答（fixtures/models.mjs）；开关、参数、映射、自己加的都直接改这一份。 */
  let catalog = clone(models ?? { at: null, limits: {}, allowlist: [], modelSettings: {}, providers: [] })
  const usageRows = clone(usage ?? { since: null, rows: {} })
  const catalogOf = (id) => {
    const found = catalog.providers.find((entry) => entry.id === id)
    if (found === undefined) throw new HttpError(404, 'UNKNOWN_PROVIDER', '没有这家供应商：' + String(id))
    if (found.enforcedOn.length === 0) throw new HttpError(400, 'ACTION_UNSUPPORTED', found.name + ' 的模型不经本插件的路由')
    return found
  }
  const rowOf = (body) => {
    const row = catalogOf(body.provider).models.find((entry) => entry.id === body.model)
    if (row === undefined) throw new HttpError(404, 'NOT_FOUND', '没有这个模型：' + String(body.model))
    return row
  }
  const saved = (extra = {}) => ({ ok: true, ...extra, models: clone(catalog) })
  const setEnabled = (body, enabled) => {
    for (const target of body.targets ?? [body]) rowOf(target).enabled = enabled
    return saved()
  }
  /** 盘上的切号记录（照 store/state.js 的 SwitchEntry），旧的在前。 */
  let switchLog = clone(switches)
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
  /** 插件原生的驱动收下贴回的授权码之后，换令牌的结果（下一次查询状态时生效）。缺省：登录成了。 */
  let exchangeOutcome = { state: 'authorized' }
  /** 移除原生账号时远端注销的结果（契约 §2）。 */
  let revokeOutcome = { ok: true }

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
  /** OpenCode 归到哪几个小人名下：账号数 → 名单（setMascots）；不给就照夹具里写的不变。 @type {((count: number) => string[]) | null} */
  let mascotsOf = null
  const replaceProvider = (entry) => {
    current.providers = current.providers.map((other) => {
      if (other.id !== entry.id) return other
      const fresh = recompute(entry)
      if (entry.id !== 'opencode' || mascotsOf === null) return fresh
      const mascots = mascotsOf(fresh.accounts.length)
      return { ...fresh, attributedTo: mascots[0], attributedMascots: mascots }
    })
  }
  /** 账号现在的名字；账号已经不在了是 null（照宿主的 switches()：不拿别的补）。 */
  const labelOf = (provider, accountId) => current.providers.find((entry) => entry.id === provider)?.accounts.find((account) => account.accountId === accountId)?.label ?? null
  /** GET /switches 的回答里的那张表（宿主的 switches()）。 */
  const switchView = () => switchLog
    .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.provider === 'string' && typeof entry.to === 'string' && entry.to !== '')
    .map((entry) => ({
      at: Number.isFinite(entry.at) ? iso(entry.at) : null,
      by: typeof entry.by === 'string' ? entry.by : null,
      provider: entry.provider,
      pool: typeof entry.pool === 'string' ? entry.pool : null,
      from: typeof entry.from === 'string' && entry.from !== '' ? { accountId: entry.from, label: labelOf(entry.provider, entry.from) } : null,
      to: { accountId: entry.to, label: labelOf(entry.provider, entry.to) },
      ...(typeof entry.reason === 'string' ? { reason: entry.reason } : {}),
    }))
  /** 一个号所在的那一组（同一家、同一个池；没有池的一家整家一组）此刻的当前号（置顶且启用的恰好那一个）。 */
  const currentOfGroup = (entry, pool) => {
    const pinned = entry.accounts.filter((candidate) => (candidate.pool ?? null) === pool && candidate.pinned === true && candidate.enabled !== false)
    return pinned.length === 1 ? pinned[0].accountId : null
  }
  const recordSwitch = (fields) => { switchLog = [...switchLog, { at: clock.now, ...fields }].slice(-200) }
  const swap = (list, from, to) => list.map((item) => (item === from ? to : item))
  /** 这个号所在的池只用当前号：不换号的池（rotation none），或这一家的 key 池（照 host/service.js 的 onlyCurrentPool）。 */
  const onlyCurrentPool = (entry, account) => {
    if (typeof account.pool !== 'string') return false
    const pool = (entry.pools ?? []).find((candidate) => candidate.id === account.pool) ?? null
    return (pool !== null && pool.rotation === 'none') || account.pool === keyPoolOf(entry.id)
  }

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
    expiresAt: iso(session.expiresAt),
    inventory: session.state === 'authorized' ? snapshot() : null,
  })
  const applyPatch = (session, patch) => {
    if (ENDED.has(session.state)) return
    for (const key of ['url', 'userCode', 'needsCode', 'acceptsCallback', 'message', 'state']) if (patch[key] !== undefined) session[key] = patch[key]
    if (session.state === 'authorized') authorize(session)
  }
  /** 这种登录方式的账号进哪个池（没有池是 null）。 */
  const poolOfMethod = (entry, methodId) => entry.login?.methods?.find((method) => method?.id === methodId)?.pool ?? null
  /**
   * 官方工具（或插件原生的驱动）说成了：新增的登记一个账号（新登录进一个没有启用账号的池时，它成为这个池的当前）；
   * 重新登录把「要登录」清掉。
   */
  const authorize = (session) => {
    const entry = providerOf(session.provider)
    if (session.accountId === null) {
      const pool = poolOfMethod(entry, session.method)
      const first = pool !== null && !entry.accounts.some((other) => other.pool === pool && other.enabled !== false)
      session.accountId = 'new-' + session.id.slice(3)
      const fresh = makeAccount(session.accountId, entry.name + ' ' + (entry.accounts.length + 1), {
        email: 'new@example.com', plan: null,
        auth: session.method, pool, pinned: first, windows: [win('5h', 100), win('weekly', 97)],
        actions: ['refresh', first ? 'unpin' : 'pin', 'disable', 'rename', 'relogin', 'remove'],
      })
      entry.accounts = [...entry.accounts, fresh]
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
    // 「设为当前」只取消同一家、同一个池里别的账号的置顶（没有池的一家整家一组）；只用当前号的池（不换号的池、key 池）里停用的号不能设。
    'POST accounts/pin': (body) => mutate(body, (account, entry) => {
      if (onlyCurrentPool(entry, account) && account.enabled === false) {
        throw new HttpError(400, 'ACTION_UNSUPPORTED', account.pool === keyPoolOf(entry.id) ? '这把 key 已停用：先启用它，再设为当前' : '这个账号已停用：先启用它，再设为当前')
      }
      // 宿主的 pinAccount：已经是这一组唯一置顶的，什么也不改、不记；否则记一条 by panel 的切号记录。
      const group = account.pool ?? null
      const settled = entry.accounts.every((candidate) => (candidate.pool ?? null) !== group || candidate.pinned === (candidate.accountId === account.accountId))
      if (!settled) recordSwitch({ by: 'panel', provider: entry.id, pool: group, from: currentOfGroup(entry, group), to: account.accountId })
      entry.accounts = entry.accounts.map((candidate) => (candidate === account || (candidate.pool ?? null) !== (account.pool ?? null) ? candidate : { ...candidate, pinned: false, actions: swap(candidate.actions, 'unpin', 'pin') }))
      return { ...account, pinned: true, actions: swap(account.actions, 'pin', 'unpin') }
    }),
    'POST accounts/unpin': (body) => mutate(body, (account) => ({ ...account, pinned: false, actions: swap(account.actions, 'unpin', 'pin') })),
    // 停用：只用当前号的池（不换号的池、key 池）里停用的号没有「设为当前」，启用之后再给（照 host/service.js 的 actionsOf）。
    'POST accounts/disable': (body) => mutate(body, (account, entry) => {
      const actions = swap(swap(account.actions, 'disable', 'enable'), 'unpin', 'pin').filter((action) => action !== 'refresh')
      return { ...account, enabled: false, pinned: false, actions: onlyCurrentPool(entry, account) ? actions.filter((action) => action !== 'pin') : actions }
    }),
    'POST accounts/enable': (body) => mutate(body, (account) => {
      const actions = ['refresh', ...swap(account.actions, 'enable', 'disable')]
      const pinnable = actions.includes('pin') || actions.includes('unpin')
      return { ...account, enabled: true, actions: pinnable ? actions : [...actions.slice(0, 1), 'pin', ...actions.slice(1)] }
    }),
    'POST accounts/rename': (body) => {
      const label = typeof body.label === 'string' ? body.label.trim() : ''
      if (label === '') throw new HttpError(400, 'BAD_REQUEST', 'label 必填')
      if (label.length > 80) throw new HttpError(400, 'BAD_REQUEST', 'label 不能超过 80 个字符')
      return mutate(body, (account) => ({ ...account, label }))
    },
    // 移除原生账号（在某个池里的）：本地删干净，再去远端注销；回答带 revoke（远端没有确认时账号照样移除了）。
    'POST accounts/remove': (body) => {
      const { account } = locate(body)
      const result = mutate(body, () => null)
      return typeof account.pool === 'string' ? { ...result, revoke: clone(revokeOutcome) } : result
    },
    'POST cooldown/clear': (body) => {
      // 同宿主（选号引擎的 clearCooldown 不带 model）：这个号的冷却全清，按模型的那些也清。
      const result = mutate(body, ({ cooldowns: _cooldowns, ...account }) => ({ ...account, cooldownUntil: null, actions: account.actions.filter((action) => action !== 'clear-cooldown') }))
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
        hint: HINTS[method] ?? null, pool: poolOfMethod(entry, method),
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
      if (body.callbackUrl !== undefined) return nativeRelay(session, body.callbackUrl)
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
        // 有 key 池的一家（kimi）照宿主：新 key 进这一家的 key 池，名字是「Kimi 2」这样（不拿引用名当名字），
        // 池里没有别的启用账号时它就是当前。别家照旧：名字是这家的名字，不进任何池。
        const pool = keyPoolOf(entry.id)
        const taken = new Set(entry.accounts.map((candidate) => candidate.label))
        let n = taken.size + 1
        while (taken.has(entry.name + ' ' + n)) n += 1
        const first = pool !== null && !entry.accounts.some((other) => other.pool === pool && other.enabled !== false)
        if (first) recordSwitch({ by: 'login', provider: entry.id, pool, from: null, to: accountId })
        entry.accounts = [...entry.accounts, makeAccount(accountId, pool === null ? entry.name : entry.name + ' ' + n, {
          origin: 'credential', auth: 'api-key', windows: entry.id === 'deepseek' ? [] : [win('5h', 100), win('weekly', 100)],
          balances: entry.id === 'deepseek' ? { CNY: { total: 12.5, granted: 2.5, toppedUp: 10 } } : null,
          pool, pinned: first,
          actions: ['refresh', first ? 'unpin' : 'pin', 'disable', 'rename', 'set-key', 'remove'],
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
    'GET switches': () => ({ switches: switchView() }),
    'POST providers/auto-switch': (body) => {
      const entry = providerOf(body.provider)
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'BAD_REQUEST', 'enabled 必须是布尔值')
      entry.autoSwitchOwn = body.enabled
      entry.autoSwitch = body.enabled && current.autoSwitchAll !== false
      return { ok: true, provider: entry.id, autoSwitch: entry.autoSwitch, inventory: snapshot() }
    },
    'POST settings/auto-switch': (body) => {
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'BAD_REQUEST', 'enabled 必须是布尔值')
      current.autoSwitchAll = body.enabled
      for (const entry of current.providers) { entry.autoSwitchOwn ??= entry.autoSwitch; entry.autoSwitch = body.enabled && entry.autoSwitchOwn }
      return { ok: true, autoSwitchAll: body.enabled, inventory: snapshot() }
    },
    'GET models': () => clone(catalog),
    'POST models/enable': (body) => setEnabled(body, true),
    'POST models/disable': (body) => setEnabled(body, false),
    'POST models/settings': (body) => {
      const next = { ...catalog.modelSettings[body.model] }
      for (const [name, value] of Object.entries(body.patch)) { if (value === null) delete next[name]; else next[name] = value }
      if (typeof next.contextWindow === 'number' && next.contextWindow < 65537) throw new HttpError(400, 'BAD_REQUEST', '上下文窗口至少要 65537')
      if (Object.keys(next).length === 0) delete catalog.modelSettings[body.model]
      else catalog.modelSettings[body.model] = next
      return saved()
    },
    'POST models/mapping': (body) => {
      const row = rowOf({ provider: body.provider, model: body.request })
      row.actualModel = body.model ?? row.id
      return saved()
    },
    'POST models/custom': (body) => {
      const entry = catalogOf(body.provider)
      if (body.remove === true) { entry.models = entry.models.filter((row) => !(row.id === body.model && row.custom)); return saved() }
      if (entry.models.some((row) => row.id === body.model)) throw new HttpError(400, 'BAD_REQUEST', '目录里已经有这个模型：' + body.model)
      const known = (entry.addable ?? []).find((row) => row.id === body.model)
      if (entry.id === 'opencode' && known === undefined) throw new HttpError(400, 'BAD_REQUEST', '线上清单里没有这个模型：' + body.model)
      if (entry.id === 'kimi' && body.contextWindow === undefined) throw new HttpError(400, 'BAD_REQUEST', '加 Kimi 的模型要填上下文')
      entry.models = [...entry.models, {
        maxOutput: null, series: null, family: 'other', familyMascot: null, efforts: [], defaultEffort: null, label: body.model, contextWindow: null, ...known, id: body.model, source: 'local', enabled: true, actualModel: body.model, custom: true,
        supports: { label: true, contextWindow: true, effort: false, maxOutput: true, temperature: true, prompt: true }, ...(body.contextWindow === undefined ? {} : { contextWindow: body.contextWindow }),
      }]
      if (entry.addable) entry.addable = entry.addable.filter((row) => row.id !== body.model)
      return saved()
    },
    'GET usage': (_body, query) => {
      const days = Number(query.get('days'))
      return { since: usageRows.since, days, from: iso(clock.now - days * 86400000), rows: clone(usageRows.rows[days] ?? []) }
    },
  }

  /**
   * 插件原生的浏览器授权收贴回（照 host/login.js 的 relay 与 codex-oauth.js 的 codexBrowserLogin）：会话那一层先挡已结束、
   * 不接受、不在等待的；驱动再核 state、看授权页有没有报错、取授权码。对不上就拒绝（400，原话不带贴回的任何部分），
   * 收下就进 verifying：授权页报了错的下一次问状态是 failed，否则是换令牌的结果（setExchangeOutcome）。
   */
  function nativeRelay(session, pasted) {
    if (ENDED.has(session.state)) throw new HttpError(400, 'BAD_REQUEST', '这次登录已经结束')
    if (!session.acceptsCallback) throw new HttpError(400, 'BAD_REQUEST', '这次登录不接受贴回地址')
    if (session.state !== 'pending') throw new HttpError(400, 'BAD_REQUEST', session.state === 'verifying' ? '上一次贴回的地址还在处理，等它的结果' : '登录链接还没准备好')
    let expected = null
    try { expected = new URL(session.url).searchParams.get('state') } catch { expected = null }
    const parsed = parsePasted(pasted, expected)
    if (!parsed.ok && parsed.reason !== 'provider-error') throw new HttpError(400, 'BAD_REQUEST', PASTE_MESSAGES[parsed.reason])
    session.relayed += 1
    session.state = 'verifying'
    session.message = null
    session.steps.push(parsed.ok ? exchangeOutcome : { state: 'failed', message: parsed.error === 'access_denied' ? '在授权页选择了不授权' : 'ChatGPT 拒绝了这次登录（' + parsed.error + '）' })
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

  function answer(method, path, body, query) {
    const key = method + ' ' + path
    const prepared = queued.get(key)
    if (prepared !== undefined && prepared.length > 0) return prepared.shift()
    const handler = routes[key]
    if (handler === undefined) return { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: '没有这条路由：' + key } } }
    try {
      return { status: 200, body: handler(body ?? {}, query) }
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
      calls.push({ method, path, body, query: url.search, origin: url.origin, headers: init.headers ?? {}, credentials: init.credentials })
      events.push({ type: 'fetch', method, path })
      const respond = () => {
        const { status, body: payload } = answer(method, path, body, url.searchParams)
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
    /** 之后插件原生的驱动收下贴回的授权码后，换令牌的结果（下一次查询状态时生效）。 */
    setExchangeOutcome(patch) { exchangeOutcome = patch },
    /** 之后移除原生账号时远端注销的结果。 */
    setRevoke(result) { revokeOutcome = result },
    /** 之后发起的登录，官方工具给出的第一步换成这个。 */
    setFirstStep(patch) { firstStep = patch },
    /** 宿主那边把这次登录忘了（结束状态只保留 10 分钟）。 */
    forget() { sessions.clear() },
    /** 此刻 GET /models 会回的那一份（断言用），与夹具之外直接改它。 */
    models: () => clone(catalog),
    editModels(change) { catalog = change(clone(catalog)) ?? catalog },
    /** 之后 OpenCode 的账号一变，名单就照账号数重算（真宿主没有账号时退回 whale）。 */
    setMascots(of) { mascotsOf = of },
    /** 夹具之外直接改盘点（比如让某个账号出现冷却）。 */
    edit(change) { current = change(clone(current)) ?? current },
    /** 此刻 GET /switches 会回的那张表（断言用）。 */
    switches: () => clone(switchView()),
    /** 夹具之外记一条切号记录（比如请求里自动切号），时刻是此刻。 */
    addSwitch(fields) { recordSwitch(fields) },
  }
}
