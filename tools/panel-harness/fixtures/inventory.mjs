// 盘点夹具：按 docs/panel-contract.md 的形状手写。所有时刻都相对 BASE，配合假时钟，输出的大纲每次都一样。
//
//   live()  —— 宿主的一次真实盘点（live-inventory.sample.json）：三家官方 runtime 已登录，四家 key 型还没有账号。
//              ChatGPT 一栏 2026-11-27 改成了常规登录的样子（那次盘点里是经官方 codex 登录的缺省账号，这条路已经退役）；
//              各家的 autoSwitch 2026-12-05 照新的缺省改成了 false（「自动切换默认是关」；那次盘点里都是 true）
//   full()  —— 七家都有账号的常规情形；DeepSeek 有余额并带着 OpenCode 的账号；含一个确实用尽（剩余 0%）的账号
//   edge()  —— 读不到 / 旧读数 / 要登录 / 冷却中 / 已停用 / 没有账号。这份里没有任何「确实是 0」或「确实偏低」的读数，
//              所以页面上只要出现「剩余 0%」或红色，就一定是把读不到画成了 0
import { readFileSync } from 'node:fs'

export const BASE = Date.parse('2026-11-25T15:03:11.000Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const iso = (ms) => new Date(ms).toISOString()
/** 宿主汇总余额时的币种先后（core/inventory.js 的 CURRENCIES）。 */
const CURRENCY_ORDER = ['CNY', 'USD']
const RESET_5H = iso(BASE + 2 * HOUR)
const RESET_WEEK = iso(BASE + 3 * DAY)
const RESET_MONTH = iso(BASE + 12 * DAY)

/** 一条账号窗口。remaining 为 null 表示这条读不到。 */
export function win(kind, remaining, resetsAt, scope) {
  return {
    kind,
    ...(scope === undefined ? {} : { scope }),
    usedPercent: remaining === null ? null : Math.round((100 - remaining) * 10) / 10,
    remainingPercent: remaining,
    resetsAt: resetsAt === undefined ? (kind === '5h' ? RESET_5H : kind === 'monthly' ? RESET_MONTH : RESET_WEEK) : resetsAt,
    status: null,
  }
}

/** 一个账号；没写的字段取契约里的常见值。 */
export function account(accountId, label, fields = {}) {
  return {
    accountId,
    label,
    email: null,
    plan: null,
    state: 'available',
    enabled: true,
    pinned: false,
    origin: 'managed',
    needsLogin: false,
    auth: null,
    pool: null,
    windows: [],
    balances: null,
    multiplier: 1,
    cooldownUntil: null,
    quotaSource: 'live',
    quotaError: null,
    quotaErrorCode: null,
    ageMs: 2100,
    actions: ['refresh', 'pin', 'disable', 'rename', 'relogin', 'remove'],
    ...fields,
  }
}

/**
 * 宿主的汇总规则（契约 §1 Aggregate）在夹具里的一份照抄——面板自己不算，夹具得把算好的结果给它。
 * 同一 kind+scope 合成一条；剩余 = 100 − 按倍数加权的已用；只算启用且有读数的账号；重置取最近的一次未来重置。
 */
export function aggregate(accounts, now = BASE) {
  const enabled = accounts.filter((entry) => entry.enabled)
  const groups = new Map()
  for (const entry of enabled) {
    for (const window of entry.windows) {
      if (window.usedPercent === null) continue
      const key = window.kind + '\0' + (window.scope ?? '')
      const group = groups.get(key) ?? { kind: window.kind, scope: window.scope ?? null, used: 0, weight: 0, resets: [] }
      group.used += window.usedPercent * entry.multiplier
      group.weight += entry.multiplier
      if (window.resetsAt !== null && Date.parse(window.resetsAt) > now) group.resets.push(Date.parse(window.resetsAt))
      groups.set(key, group)
    }
  }
  const windows = [...groups.values()].map((group) => ({
    kind: group.kind,
    scope: group.scope,
    remainingPercent: Math.round((100 - group.used / group.weight) * 10) / 10,
    resetsAt: group.resets.length === 0 ? null : iso(Math.min(...group.resets)),
  }))
  const totals = new Map()
  for (const entry of enabled) for (const [unit, value] of Object.entries(entry.balances ?? {})) totals.set(unit, (totals.get(unit) ?? 0) + value.total)
  const tightest = windows.reduce((best, window) => (best === null || window.remainingPercent < best.remainingPercent ? window : best), null)
  return {
    windows,
    // 和宿主一样（core/inventory 的 CURRENCIES）：人民币在前、美元在后。面板自己再按原型把金额最大的正数排到第一。
    balances: [...totals].sort(([a], [b]) => CURRENCY_ORDER.indexOf(a) - CURRENCY_ORDER.indexOf(b)).map(([unit, amount]) => ({ unit, amount })),
    tightest: tightest === null ? null : { kind: tightest.kind, scope: tightest.scope, remainingPercent: tightest.remainingPercent },
    totalCount: accounts.length,
    availableCount: enabled.filter((entry) => entry.state === 'available' && entry.cooldownUntil === null).length,
    stale: enabled.some((entry) => entry.quotaSource === 'stale'),
  }
}

const NAMES = { claude: 'Claude', chatgpt: 'ChatGPT', agy: 'Antigravity', opencode: 'OpenCode', kimi: 'Kimi', grok: 'Grok', deepseek: 'DeepSeek' }
const KINDS = { claude: 'runtime', chatgpt: 'runtime', agy: 'runtime', opencode: 'key', kimi: 'key', grok: 'key', deepseek: 'key' }
const MASCOTS = { claude: 'xiaoke', chatgpt: 'gpt', agy: 'gemini', opencode: null, kimi: 'kimi', grok: 'grok', deepseek: 'whale' }
/**
 * 各家的登录方式：契约 §1 的 { id, label, kind, pool?, experimental? }（照 host/service.js 与 providers/runtime/index.js 现在交出的样子）。
 * chatgpt 是插件原生的常规登录两种，都进 codex 池（经官方 codex 的登录与它的账号 2026-11-27 退役）。
 * deepseek 只有一个凭据引用名（DEEPSEEK_API_KEY），也没有登录流程：夹具里它有 key，位置占了，宿主给的 canAdd 是 false
 * （工具条上没有加账号的按钮，卡上是「更换 key」）。kimi 的 key 号池有六个引用名（KIMI_CODING_API_KEY … _6）：夹具里最多三把，
 * 位置没满，canAdd 是 true（工具条上有「添加 API key」，卡上是「更换 key」）。
 */
export const LOGIN = {
  claude: { methods: [{ id: 'oauth', label: '登录', kind: 'oauth' }, { id: 'token', label: '长期 token', kind: 'token' }], canAdd: true },
  chatgpt: { methods: [{ id: 'codex-browser', label: 'OAuth 登录', kind: 'oauth', pool: 'codex' }, { id: 'codex-device', label: '设备码登录', kind: 'device', pool: 'codex' }], canAdd: true },
  agy: { methods: [{ id: 'oauth', label: '登录', kind: 'oauth' }], canAdd: true },
  opencode: { methods: [{ id: 'api-key', label: 'API key', kind: 'api-key' }], canAdd: true },
  kimi: { methods: [{ id: 'api-key', label: 'API key', kind: 'api-key' }], canAdd: true },
  grok: { methods: [{ id: 'device', label: '登录', kind: 'device' }, { id: 'api-key', label: 'API key', kind: 'api-key' }], canAdd: true },
  deepseek: { methods: [{ id: 'api-key', label: 'API key', kind: 'api-key' }], canAdd: false },
}

/**
 * 账号池（照 core/ids.js 的 POOLS）：一家之内走不同 DSH 模型路由的几组账号。chatgpt 有两个；kimi 有一个收 API key 的 key 池
 * （keys 只在夹具里用来认「这家的 key 进哪个池」，宿主的契约里不带它，poolsFor 也不带出去）。
 */
export const POOL_INFO = {
  chatgpt: {
    codex: { id: 'codex', name: 'ChatGPT（常规登录）', route: 'forge-chatgpt-codex', rotation: 'auto' },
    siwc: { id: 'siwc', name: 'ChatGPT（SIWC）', route: 'forge-chatgpt-siwc', rotation: 'none', experimental: true },
  },
  opencode: {
    key: { id: 'key', name: 'OpenCode（key 池）', route: 'forge-opencode', rotation: 'auto', keys: true },
  },
  kimi: {
    key: { id: 'key', name: 'Kimi（key 池）', route: 'forge-kimi', rotation: 'auto', keys: true },
  },
}

/** 这一家收 API key 的池（照 core/ids.js 的 keyPoolOf）；没有是 null。 */
export const keyPoolOf = (id) => Object.values(POOL_INFO[id] ?? {}).find((pool) => pool.keys === true)?.id ?? null

/**
 * 宿主的 poolsOf（host/service.js）在夹具里的一份照抄：只列有登录方式进它、或已经有账号在里面的池，按 POOL_INFO 的先后；
 * current 是池里置顶且启用的恰好那一个（core/selection 的 currentOfPool），没有就是 null。
 */
export function poolsFor(id, accounts, login) {
  const info = POOL_INFO[id] ?? {}
  const declared = new Set((login?.methods ?? []).map((method) => method?.pool).filter((pool) => typeof pool === 'string'))
  return Object.values(info)
    .filter((pool) => declared.has(pool.id) || accounts.some((entry) => entry.pool === pool.id))
    .map((pool) => {
      const pinned = accounts.filter((entry) => entry.pool === pool.id && entry.pinned === true && entry.enabled !== false)
      const { keys: _keys, ...shown } = pool
      return { ...shown, current: pinned.length === 1 ? pinned[0].accountId : null }
    })
}

/**
 * 一家供应商；state / reason 按宿主的规则从账号推出来，除非夹具另外指定。
 * autoSwitch（「主动换号」，契约 §1 Provider）：宿主总给一个布尔值，没设过就是 false（主人 2026-12-05：自动切换默认是关）。
 */
export function provider(id, listed, fields = {}) {
  // OpenCode 的 key 都在它的 key 池里；夹具没写池的，照宿主放进去，没有设过当前的由第一把启用的当（宿主给唯一一把 key 也是这样）。
  const pooled = id !== 'opencode' ? listed : listed.map((entry) => ({ ...entry, pool: entry.pool ?? 'key' }))
  const first = id !== 'opencode' || listed.some((entry) => entry.pool) ? undefined : pooled.find((entry) => entry.enabled)
  const accounts = first === undefined ? pooled : pooled.map((entry) => (entry !== first ? entry : { ...entry, pinned: true, actions: entry.actions.map((action) => (action === 'pin' ? 'unpin' : action)) }))
  const summary = fields.aggregate ?? aggregate(accounts)
  const enabled = accounts.filter((entry) => entry.enabled)
  let state = 'unknown'
  let reason = null
  if (accounts.length === 0) reason = '还没有登记任何账号'
  else if (enabled.length === 0) reason = '所有账号都已停用'
  else if (summary.availableCount > 0) state = 'available'
  else if (enabled.every((entry) => entry.state === 'blocked')) state = 'blocked'
  else reason = enabled.map((entry) => entry.quotaError).find((value) => value !== null) ?? null
  return {
    id,
    name: NAMES[id],
    kind: KINDS[id],
    mascot: MASCOTS[id],
    attributedTo: id === 'opencode' ? 'whale' : null,
    attributedMascots: id === 'opencode' ? ['whale'] : [],
    state,
    reason,
    autoSwitch: false,
    availableCount: summary.availableCount,
    accounts,
    aggregate: summary,
    pools: poolsFor(id, accounts, fields.login ?? LOGIN[id]),
    login: LOGIN[id],
    ...fields,
  }
}

/** 重新算一遍 state / reason / aggregate / pools（假宿主改了账号之后用）。 */
export function recompute(entry) {
  const { aggregate: _aggregate, state: _state, reason: _reason, availableCount: _count, ...rest } = entry
  const fresh = provider(entry.id, entry.accounts, { login: entry.login })
  return { ...rest, state: fresh.state, reason: entry.accounts.length === 0 ? entry.emptyReason ?? fresh.reason : fresh.reason, availableCount: fresh.availableCount, aggregate: fresh.aggregate, pools: fresh.pools }
}

const ORDER = ['claude', 'chatgpt', 'agy', 'opencode', 'kimi', 'grok', 'deepseek']
function inventory(providers) {
  const sorted = ORDER.map((id) => providers.find((entry) => entry.id === id))
  return { at: iso(BASE), providers: sorted, availableCount: sorted.reduce((sum, entry) => sum + entry.availableCount, 0) }
}

/** 同一份盘点，OpenCode 归到这几个小人名下（宿主照启用着的模型算出来的名单，MASCOTS 的次序；attributedTo 是头一个）。 */
export function mapped(mascots, base = full()) {
  return { ...base, providers: base.providers.map((entry) => (entry.id === 'opencode' ? { ...entry, attributedTo: mascots[0], attributedMascots: mascots } : entry)) }
}

const KEY_ACTIONS = ['refresh', 'pin', 'disable', 'rename', 'set-key', 'remove']
/**
 * Kimi 的 key 池里只有一把 key 时，宿主加载时就把它设为当前（契约 §1：only-key），盘点里它就是池的 current，动作里是「取消当前」。
 * 没有当前 key 的池（forge-kimi 每个请求都失败）另有 kimiPool('noCurrent') 与 29-kimi-no-current 那几个状态。
 */
const CURRENT_KEY = { pinned: true, actions: ['refresh', 'unpin', 'disable', 'rename', 'set-key', 'remove'] }

export function live() {
  return JSON.parse(readFileSync(new URL('./live-inventory.sample.json', import.meta.url), 'utf8'))
}

export function full() {
  return inventory([
    provider('claude', [
      account('cl-main', 'Claude', {
        email: 'primary@example.com', plan: 'team', origin: 'default', auth: 'oauth', pinned: true,
        windows: [win('5h', 88), win('weekly', 72), win('weekly', 59, RESET_WEEK, 'fable')],
        actions: ['refresh', 'unpin', 'disable', 'rename', 'relogin', 'remove'],
      }),
      account('cl-studio', 'Studio', {
        email: 'studio@example.com', plan: 'max', auth: 'oauth', multiplier: 5,
        windows: [win('5h', 60), win('weekly', 29), win('weekly', 71, RESET_WEEK, 'fable')],
      }),
    ]),
    // 插件原生常规登录的两个账号（都在 codex 池里，还没有设为当前的）。
    provider('chatgpt', [
      account('gpt-personal', 'Personal', {
        email: 'personal@example.com', plan: 'plus', auth: 'codex-device', pool: 'codex',
        windows: [win('5h', 92), win('weekly', 52)],
      }),
      account('gpt-work', 'Work', {
        email: 'work@example.com', plan: 'pro', auth: 'codex-browser', pool: 'codex', state: 'blocked',
        windows: [win('5h', 36), win('weekly', 0)],
      }),
    ]),
    provider('agy', [
      account('agy-main', 'Antigravity', {
        email: 'personal@example.com', origin: 'default', auth: 'oauth', pinned: true,
        windows: [win('5h', 90, RESET_5H, 'Gemini Models'), win('weekly', 66, RESET_WEEK, 'Gemini Models'), win('5h', 75, RESET_5H, 'Claude and GPT models'), win('weekly', 40, RESET_WEEK, 'Claude and GPT models')],
        actions: ['refresh', 'unpin', 'disable', 'rename', 'relogin', 'remove'],
      }),
      account('agy-studio', 'Studio', {
        email: 'studio@example.com', auth: 'oauth',
        windows: [win('5h', 60, RESET_5H, 'Gemini Models'), win('weekly', 42, RESET_WEEK, 'Gemini Models'), win('5h', 45, RESET_5H, 'Claude and GPT models'), win('weekly', 10, RESET_WEEK, 'Claude and GPT models')],
      }),
    ]),
    provider('opencode', [
      account('oc-work', 'Work', { origin: 'credential', auth: 'api-key', windows: [win('5h', 90), win('weekly', 50), win('monthly', 80)], actions: KEY_ACTIONS }),
      account('oc-studio', 'Studio', { origin: 'credential', auth: 'api-key', windows: [win('5h', 70), win('weekly', 20), win('monthly', 50)], actions: KEY_ACTIONS }),
    ]),
    provider('kimi', [
      account('kimi-key', 'Kimi', { origin: 'credential', auth: 'api-key', pool: 'key', windows: [win('5h', 84), win('weekly', 61)], ...CURRENT_KEY }),
    ]),
    provider('grok', [
      account('grok-login', 'Grok', { email: 'personal@example.com', auth: 'device', windows: [win('weekly', 75)] }),
    ]),
    provider('deepseek', [
      account('ds-key', 'DeepSeek', {
        origin: 'credential', auth: 'api-key',
        balances: { USD: { total: 24.8, granted: 4.8, toppedUp: 20 }, CNY: { total: 8.5, granted: 0, toppedUp: 8.5 } },
        actions: KEY_ACTIONS,
      }),
    ]),
  ])
}

/**
 * states() —— 主页上容易被画成「正常」或「空白」的几种状态（照 core/inventory.js 归一出来的样子手写）：
 *   claude   账号全停用（主页写「已停用」，不写「查不到」）
 *   chatgpt  一个账号「上次读数显示已用尽，但读数已过期」（stale-exhausted，状态 unknown，一天前的读数）：
 *            0% 一律红（owner-decisions 2026-11-26 第二轮：过期的 0% 也是红色）；5h 这条汇总只由它撑着，汇总卡上同样是红的
 *   agy      状态可用，但读数都过了重置时刻（宿主的汇总里不计）：主页写「待刷新」并标出读数多旧，大卡不空着
 *   kimi     key 被拒，却还留着一份旧的正读数：主页标出读数多旧和红字「Kimi · 需更换 key」，不能和正常的一样
 *   grok     宿主没认出来的窗口种类（kind 为 unknown，原名在 scope）：主页、气泡、详情页都写「其他窗口」
 *   opencode 按模型的冷却（只有 cooldowns[]，没有账号级的 cooldownUntil）：到点后「清除冷却」收起
 *   deepseek 余额为零（气泡里变淡）
 */
export const STATE_REASONS = {
  staleExhausted: '上次读数显示已用尽，但读数已过期，无法确认现在是否仍然用尽',
  kimiKey: 'Kimi：密钥无效或没有权限（HTTP 401）',
}
export function states() {
  return inventory([
    provider('claude', [
      account('cl-a', 'Claude', { enabled: false, auth: 'oauth', windows: [win('5h', 50), win('weekly', 60)], actions: ['pin', 'enable', 'rename', 'relogin', 'remove'] }),
      account('cl-b', 'Studio', { enabled: false, auth: 'oauth', windows: [win('5h', 80)], actions: ['pin', 'enable', 'rename', 'relogin', 'remove'] }),
    ]),
    provider('chatgpt', [
      account('gpt-old-full', 'Old', {
        auth: 'codex-device', pool: 'codex', state: 'unknown', quotaSource: 'stale', ageMs: 26 * HOUR,
        quotaError: STATE_REASONS.staleExhausted, quotaErrorCode: 'stale-exhausted',
        windows: [win('5h', 0), win('weekly', 60)],
      }),
      account('gpt-ok', 'Fresh', { auth: 'codex-browser', pool: 'codex', windows: [win('weekly', 70)] }),
    ]),
    provider('agy', [
      account('agy-old', 'Antigravity', {
        auth: 'oauth', quotaSource: 'stale', ageMs: 30 * HOUR,
        windows: [win('5h', 40, iso(BASE - 10 * HOUR)), win('weekly', 50, iso(BASE - HOUR))],
      }),
    ], { state: 'available', reason: null, aggregate: { windows: [], balances: [], tightest: null, totalCount: 1, availableCount: 1, stale: true } }),
    provider('opencode', [
      account('oc-model-cool', 'Work', {
        origin: 'credential', auth: 'api-key', windows: [win('5h', 90), win('weekly', 50)],
        cooldowns: [{ model: 'claude-opus', until: iso(BASE + 5 * MINUTE), reason: 'rate limited' }],
        actions: ['refresh', 'pin', 'disable', 'rename', 'set-key', 'clear-cooldown', 'remove'],
      }),
    ]),
    provider('kimi', [
      account('kimi-key-rejected', 'Kimi', {
        origin: 'credential', auth: 'api-key', pool: 'key', needsLogin: true, quotaSource: 'stale', ageMs: 26 * HOUR,
        quotaError: STATE_REASONS.kimiKey, quotaErrorCode: 'QUOTA_AUTH_REQUIRED',
        windows: [win('5h', 70), win('weekly', 72)], ...CURRENT_KEY,
      }),
    ]),
    provider('grok', [
      account('grok-odd', 'Grok', { auth: 'device', windows: [win('weekly', 75), win('unknown', 80, RESET_WEEK, 'daily')] }),
    ]),
    provider('deepseek', [
      account('ds-zero', 'DeepSeek', {
        origin: 'credential', auth: 'api-key', state: 'blocked',
        balances: { CNY: { total: 0, granted: 0, toppedUp: 0 } }, actions: KEY_ACTIONS,
      }),
    ]),
  ])
}

/** edge() 里各种读不到的原因；断言会检查它们一字不差地出现在页面上。 */
export const REASONS = {
  token: '这家没有可查询额度的官方接口',
  needsLogin: 'Not logged in · Please run /login',
  nullWindows: 'ChatGPT 的额度响应里这两个窗口没有用量',
  noRuntime: '没有找到已登录的官方 runtime',
  noKimiKey: '凭据库里没有配置 KIMI_CODING_API_KEY',
  grokKey: '这家没有可查询额度的官方接口',
  deepseek: 'Authentication Fails, Your api key: ****7c1d is invalid',
  refreshFailed: 'opencode.ai 返回 503：upstream connect error',
}

export function edge() {
  const cooldown = iso(BASE + 12 * MINUTE)
  return inventory([
    provider('claude', [
      account('cl-main', 'Claude', {
        email: 'primary@example.com', plan: 'team', origin: 'default', auth: 'oauth',
        windows: [win('5h', 88), win('weekly', 72)],
      }),
      // 长期 token：只有推理权限，额度读不到；没有「刷新」。
      account('cl-token', 'Token', {
        auth: 'token', state: 'unknown', quotaSource: 'unavailable', quotaError: REASONS.token, quotaErrorCode: 'not-queryable', ageMs: null,
        actions: ['pin', 'disable', 'rename', 'relogin', 'remove'],
      }),
      // 官方工具说登录失效了：旧读数还在，要重新登录。
      account('cl-expired', 'Expired', {
        email: 'old@example.com', plan: 'pro', auth: 'oauth', state: 'unknown', needsLogin: true,
        quotaSource: 'stale', quotaError: REASONS.needsLogin, quotaErrorCode: 'QUOTA_AUTH_REQUIRED', ageMs: 26 * HOUR,
        windows: [win('5h', 64, iso(BASE - 20 * HOUR)), win('weekly', 41)],
      }),
    ]),
    provider('chatgpt', [
      // 旧读数：五小时窗口的重置时刻已经过去。
      account('gpt-stale', 'Personal', {
        email: 'personal@example.com', plan: 'plus', auth: 'codex-device', pool: 'codex', quotaSource: 'stale', ageMs: 4 * HOUR + 11 * MINUTE,
        windows: [win('5h', 100, iso(BASE - 47 * MINUTE)), win('weekly', 40)],
      }),
      // 两个窗口都读不到。
      account('gpt-null', 'Unreadable', {
        email: 'unreadable@example.com', auth: 'codex-device', pool: 'codex', state: 'unknown', quotaSource: 'unavailable',
        quotaError: REASONS.nullWindows, quotaErrorCode: 'QUOTA_UPSTREAM_ERROR', ageMs: null,
        windows: [win('5h', null, null), win('weekly', null, null)],
      }),
      // 冷却中：多出「清除冷却」。
      account('gpt-cooling', 'Cooling', {
        email: 'cooling@example.com', plan: 'pro', auth: 'codex-browser', pool: 'codex', cooldownUntil: cooldown,
        windows: [win('5h', 55), win('weekly', 63)],
        actions: ['refresh', 'pin', 'disable', 'rename', 'relogin', 'clear-cooldown', 'remove'],
      }),
      // 已停用：只有「启用」。
      account('gpt-off', 'Disabled', {
        email: 'off@example.com', auth: 'codex-device', pool: 'codex', enabled: false,
        windows: [win('5h', 77), win('weekly', 81)],
        actions: ['pin', 'enable', 'rename', 'relogin', 'remove'],
      }),
    ]),
    // 没有账号。
    provider('agy', [], { reason: REASONS.noRuntime }),
    // 汇总里也有一条读不到的窗口；另一个账号上次刷新失败，旧读数照常显示。
    provider('opencode', [
      account('oc-work', 'Work', { origin: 'credential', auth: 'api-key', windows: [win('5h', 90), win('weekly', 50), win('monthly', null, null)], actions: KEY_ACTIONS }),
      account('oc-failed', 'Studio', {
        origin: 'credential', auth: 'api-key', quotaSource: 'stale', quotaError: REASONS.refreshFailed, quotaErrorCode: 'QUOTA_UPSTREAM_ERROR', ageMs: 3 * DAY,
        windows: [win('5h', 70), win('weekly', 44)], actions: KEY_ACTIONS,
      }),
    ], {
      aggregate: {
        windows: [
          { kind: '5h', scope: null, remainingPercent: 80, resetsAt: RESET_5H },
          { kind: 'weekly', scope: null, remainingPercent: 47, resetsAt: RESET_WEEK },
          { kind: 'monthly', scope: null, remainingPercent: null, resetsAt: null },
        ],
        balances: [],
        tightest: { kind: 'weekly', scope: null, remainingPercent: 47 },
        totalCount: 2,
        availableCount: 2,
        stale: true,
      },
    }),
    // 没有账号：key 的位置空着，能加（canAdd: true）。
    provider('kimi', [], { reason: REASONS.noKimiKey, login: { ...LOGIN.kimi, canAdd: true } }),
    // 有账号，但这把 key 查不了额度；也加不了账号了（canAdd 为 false：工具条上不画加账号的按钮）。
    provider('grok', [
      account('grok-key', 'Grok', {
        origin: 'credential', auth: 'api-key', state: 'unknown', quotaSource: 'unavailable', quotaError: REASONS.grokKey, quotaErrorCode: 'not-queryable', ageMs: null,
        actions: ['pin', 'disable', 'rename', 'set-key', 'remove'],
      }),
    ], { login: { methods: LOGIN.grok.methods, canAdd: false } }),
    // key 被这家拒绝了：把它的原话带出来。
    provider('deepseek', [
      account('ds-key', 'DeepSeek', {
        origin: 'credential', auth: 'api-key', state: 'unknown', quotaSource: 'unavailable', quotaError: REASONS.deepseek, quotaErrorCode: 'QUOTA_AUTH_REQUIRED', ageMs: null, needsLogin: true,
        actions: KEY_ACTIONS,
      }),
    ]),
  ])
}

// ── DeepSeek 的 API key 账号（余额）、Kimi 新套餐的月度窗口 ───────────────────

/** key 型账号的「还没读过」：宿主的原话（core/inventory 的 REASONS['no-reading']）。 */
export const KEY_REASONS = {
  noReading: '还没有读到过额度',
}

/**
 * deepseekKey(variant) —— full() 的盘点，DeepSeek 一栏换成一个 API key 账号：
 *   negative  余额有负数：人民币欠着一点（充值是负的、赠金 0），美元是正的。/user/balance 总是两部分都给，负数照原样带过来
 *   pending   还没读过（no-reading，比如刚在 DSH 凭据库里配上的 key）：宿主读盘点时会在后台读，面板过几秒再取
 */
export function deepseekKey(variant) {
  const base = full()
  const keyAccount = base.providers.find((entry) => entry.id === 'deepseek').accounts[0]
  const rows = {
    negative: () => ({ ...keyAccount, balances: { CNY: { total: -0.04422524, granted: 0, toppedUp: -0.04422524 }, USD: { total: 3.41191642, granted: 0, toppedUp: 3.41191642 } } }),
    pending: () => ({ ...keyAccount, state: 'unknown', balances: null, quotaSource: 'unavailable', ageMs: null, quotaError: KEY_REASONS.noReading, quotaErrorCode: 'no-reading' }),
  }
  return inventory(base.providers.map((entry) => (entry.id !== 'deepseek' ? entry : provider('deepseek', [rows[variant]()]))))
}

/**
 * kimiNewPlan() —— full() 的盘点，Kimi 的 key 账号是新套餐（Go、Plus、Pro）的读数：没有周额度，只有 5 小时、月度总额度、
 * code 的月度额度（宿主 parseKimiUsage 的顺序）。周窗口不出现：不是 0%，也不是空条。key 的读法不给套餐名。
 */
export function kimiNewPlan() {
  const base = full()
  const key = account('kimi-key', 'Kimi', { origin: 'credential', auth: 'api-key', pool: 'key', windows: [win('5h', 84), win('monthly', 70), win('monthly', 90, undefined, 'code')], ...CURRENT_KEY })
  return inventory(base.providers.map((entry) => (entry.id !== 'kimi' ? entry : provider('kimi', [key]))))
}

/** kimiPool() 里那把被拒的 key：宿主的原话（读 /usages 回 401）。 */
export const KIMI_POOL_REJECTED = 'Kimi：密钥无效或没有权限（HTTP 401）'

/**
 * kimiPool(variant) —— full() 的盘点，Kimi 一栏换成 key 号池里的 key（都在池 key 里，契约 §1 Pool）。只有一个池、它会自动换号：
 * 详情页不分组，没有池的小标题。还能再加 key（canAdd: true）。
 *   缺省       三把：
 *                kimi-a  当前的一把（池的 current）；名字是以前发现时起的引用名（宿主照账号的 label 原样给，02:155 允许）
 *                kimi-b  额度用尽（5 小时窗口剩 0%）、在冷却中：多出「清除冷却」
 *                kimi-c  key 被拒（要更换 key），旧读数还在
 *              「主动换号」关着（没设过）。
 *   switched   同样三把，但 kimi-a 的 5 小时额度用尽、在冷却，当前 key 已经自动换到了第二把 kimi-b；「主动换号」开着。
 *   one        只有 kimi-a 一把，是当前；「主动换号」关着（没设过）。
 *   noCurrent  两把都能用，谁都不是当前（刚发现两把 key 时就是这样）：池的 current 是 null，forge-kimi 每个请求都失败。
 *   quotaCooled 两把：当前的 kimi-a 额度用尽、在额度冷却里（请求里撞上的 429，读数本身还没显示用尽），kimi-b 能用；「主动换号」开着
 *              ——关着时记下的冷却、之后才打开：请求落到 kimi-b，当前 key 还是 kimi-a，不记切号。
 *   exhaustedCurrent 两把：当前的 kimi-a 新鲜读数显示 5 小时额度用尽（没有冷却），kimi-b 能用；「主动换号」开着。
 */
export function kimiPool(variant = 'three') {
  const base = full()
  if (variant === 'quotaCooled' || variant === 'exhaustedCurrent') {
    const until = iso(BASE + 30 * MINUTE)
    const two = [
      account('kimi-a', 'KIMI_CODING_API_KEY', {
        origin: 'credential', auth: 'api-key', pool: 'key', pinned: true,
        ...(variant === 'quotaCooled'
          ? { cooldownUntil: until, cooldowns: [{ model: null, until, reason: 'QUOTA_EXCEEDED' }], windows: [win('5h', 60), win('weekly', 70)], actions: ['refresh', 'unpin', 'disable', 'rename', 'set-key', 'clear-cooldown', 'remove'] }
          : { state: 'blocked', windows: [win('5h', 0, iso(BASE + 2 * HOUR)), win('weekly', 52)], actions: ['refresh', 'unpin', 'disable', 'rename', 'set-key', 'remove'] }),
      }),
      account('kimi-b', 'Kimi 2', { origin: 'credential', auth: 'api-key', pool: 'key', windows: [win('5h', 92), win('weekly', 81)], actions: KEY_ACTIONS }),
    ]
    return inventory(base.providers.map((entry) => (entry.id !== 'kimi' ? entry : provider('kimi', two, { autoSwitch: true }))))
  }
  if (variant === 'noCurrent') {
    const two = [
      account('kimi-a', 'KIMI_CODING_API_KEY', { origin: 'credential', auth: 'api-key', pool: 'key', windows: [win('5h', 60), win('weekly', 70)], actions: KEY_ACTIONS }),
      account('kimi-b', 'Kimi 2', { origin: 'credential', auth: 'api-key', pool: 'key', windows: [win('5h', 92), win('weekly', 81)], actions: KEY_ACTIONS }),
    ]
    return inventory(base.providers.map((entry) => (entry.id !== 'kimi' ? entry : provider('kimi', two))))
  }
  const switched = variant === 'switched'
  const keys = [
    account('kimi-a', 'KIMI_CODING_API_KEY', {
      origin: 'credential', auth: 'api-key', pool: 'key', pinned: !switched,
      ...(switched ? { state: 'blocked', cooldownUntil: iso(BASE + 3 * HOUR + 40 * MINUTE), windows: [win('5h', 0, iso(BASE + 3 * HOUR + 40 * MINUTE)), win('weekly', 52)] } : { windows: [win('5h', 60), win('weekly', 70)] }),
      actions: switched ? ['refresh', 'pin', 'disable', 'rename', 'set-key', 'clear-cooldown', 'remove'] : ['refresh', 'unpin', 'disable', 'rename', 'set-key', 'remove'],
    }),
    account('kimi-b', 'Kimi 2', {
      origin: 'credential', auth: 'api-key', pool: 'key',
      ...(switched
        ? { pinned: true, windows: [win('5h', 92), win('weekly', 81)], actions: ['refresh', 'unpin', 'disable', 'rename', 'set-key', 'remove'] }
        : { state: 'blocked', cooldownUntil: iso(BASE + 90 * MINUTE), windows: [win('5h', 0), win('weekly', 40)], actions: ['refresh', 'pin', 'disable', 'rename', 'set-key', 'clear-cooldown', 'remove'] }),
    }),
    account('kimi-c', 'Kimi 3', {
      origin: 'credential', auth: 'api-key', pool: 'key', state: 'unknown', needsLogin: true, quotaSource: 'stale', ageMs: 3 * HOUR,
      quotaError: KIMI_POOL_REJECTED, quotaErrorCode: 'QUOTA_AUTH_REQUIRED', windows: [win('5h', 90), win('weekly', 80)], actions: KEY_ACTIONS,
    }),
  ]
  const shown = variant === 'one' ? keys.slice(0, 1) : keys
  return inventory(base.providers.map((entry) => (entry.id !== 'kimi' ? entry : provider('kimi', shown, { autoSwitch: switched }))))
}

/**
 * kimiSwitches(variant) —— 和 kimiPool(variant) 配套的、盘上的切号记录（store/state.js 的 SwitchEntry：时刻是毫秒，旧的在前）。
 *   缺省       四条：加载时给唯一的一把置顶（only-key）；面板设为当前到一把后来删掉了的 key（kimi-gone，名字查不到 → 「已移除」）；
 *              再设回 kimi-a；有池之前记下的一条（pool 为 null，照样是 Kimi 的）
 *   switched   两条：加载时给唯一的一把置顶；额度用尽、自动从 kimi-a 换到 kimi-b
 *   one        一条：加载时给唯一的一把置顶
 *   many       十二条（只列最近 10 条）：缺省那四条之前再加八条面板来回切
 *   odd        读不出来的字段：时刻不是数、来源与原因认不出来；外加一条别家的（不该出现在 Kimi 页上）
 */
export function kimiSwitches(variant = 'three') {
  const onlyKey = { at: BASE - 3 * DAY, by: 'auto', provider: 'kimi', pool: 'key', from: null, to: 'kimi-a', reason: 'only-key' }
  if (variant === 'one') return [onlyKey]
  if (variant === 'switched') return [onlyKey, { at: BASE - 25 * MINUTE, by: 'auto', provider: 'kimi', pool: 'key', from: 'kimi-a', to: 'kimi-b', reason: 'quota-exhausted' }]
  const three = [
    { at: BASE - 5 * DAY, by: 'panel', provider: 'kimi', pool: null, from: null, to: 'kimi-a' },
    onlyKey,
    { at: BASE - 2 * DAY, by: 'panel', provider: 'kimi', pool: 'key', from: 'kimi-a', to: 'kimi-gone' },
    { at: BASE - 26 * HOUR, by: 'leader', provider: 'kimi', pool: 'key', from: 'kimi-gone', to: 'kimi-a' },
  ]
  if (variant === 'many') {
    const back = Array.from({ length: 8 }, (_, index) => ({ at: BASE - 20 * DAY + index * HOUR, by: 'panel', provider: 'kimi', pool: 'key', from: index % 2 === 0 ? 'kimi-a' : 'kimi-c', to: index % 2 === 0 ? 'kimi-c' : 'kimi-a' }))
    return [...back, ...three]
  }
  if (variant === 'odd') {
    return [
      { at: 'yesterday', by: 'auto', provider: 'kimi', pool: 'key', from: 'kimi-a', to: 'kimi-c', reason: 'mystery' },
      { at: BASE - HOUR, by: 'robot', provider: 'kimi', pool: 'key', from: 'kimi-c', to: 'kimi-a' },
      { at: BASE - 30 * MINUTE, by: 'panel', provider: 'chatgpt', pool: 'codex', from: null, to: 'gpt-personal' },
    ]
  }
  return three
}

/**
 * methods3() —— full() 的盘点，Grok 列了三种方式（设备码、OAuth、API key）：工具条上三个按钮，各开各的。
 * OAuth 那一种另带契约里的 experimental 标记：眼下的宿主给不出这个状态（没有哪一家声明实验性的登录，契约把这个标记留给以后的
 * 实验性登录方式），这里只看面板把实验性的方式标出来。宿主那一边怎么排、怎么带这个标记见 tests/kimi-grok.test.mjs。
 */
export function methods3() {
  const base = full()
  const login = { methods: [{ id: 'device', label: '登录', kind: 'device' }, { id: 'oauth', label: '浏览器', kind: 'oauth', experimental: true }, { id: 'api-key', label: 'API key', kind: 'api-key' }], canAdd: true }
  return inventory(base.providers.map((entry) => (entry.id !== 'grok' ? entry : provider('grok', entry.accounts, { login }))))
}

/**
 * staleZero() —— full() 的盘点，Grok 只有一个账号，读数是一分钟前的、本周剩余 0%（宿主标成 stale-exhausted，状态 unknown）。
 * 0% 一律红：主页的条和数字、汇总卡、详情页、气泡都是红的；提醒只写「1 分钟前」。
 */
export function staleZero() {
  const base = full()
  const old = account('grok-old', 'Grok', {
    email: 'personal@example.com', auth: 'device', state: 'unknown', quotaSource: 'stale', ageMs: 61_000,
    quotaError: STATE_REASONS.staleExhausted, quotaErrorCode: 'stale-exhausted', windows: [win('weekly', 0)],
  })
  return inventory(base.providers.map((entry) => (entry.id !== 'grok' ? entry : provider('grok', [old]))))
}

// ── ChatGPT 的账号池（契约 §1 Pool、§2「设为当前」、§4） ─────────────────────

/** 宿主移除原生账号、远端没有确认注销时的原话（契约 §2）。 */
export const REVOKE_UNCONFIRMED = '远端没有确认注销（注销 ChatGPT 登录失败（HTTP 503）），本地凭据照样清掉；可以到 ChatGPT 设置里断开这个应用'

/**
 * chatgptPools(variant) —— full() 的盘点，ChatGPT 一栏换成：
 *   codex     常规登录的两个原生账号；codex 池的当前是 Native。只有一个池里有账号、它会自动换号：页面不分组。
 *   twoPools  另有 SIWC 池（实验性、不自动换号）里的三个账号，和 codex 池的账号在盘点里交错着排：两个池里都有账号，
 *             页面按池分组。两个池各有自己的当前；SIWC 池里停用的号没有「设为当前」。
 *   stalePin  codex 池里置顶着的号被停用了（以前的状态文件里会有）：池的 current 是 null（停用的号设为当前也不算当前号），
 *             它不带「当前」，动作照盘点（取消当前、启用）。
 *   siwcOnly  只有 SIWC 池（不自动换号）里有账号：只有一个池里有账号也要分组，好让它带上「不自动换号」。
 *   unpooled  twoPools 再加一个不在任何池里的账号——宿主不会这样给（chatgpt 的账号都在某个池里，契约 §1）；万一给了，
 *             面板不分组、照盘点的顺序全画出来，一个也不藏，也不把它当成别的什么（没有「只读」那一套了）。
 */
export function chatgptPools(variant) {
  const base = full()
  const native = [
    account('gpt-native', 'Native', {
      email: 'native@example.com', plan: 'plus', auth: 'codex-browser', pool: 'codex', pinned: true,
      windows: [win('5h', 97), win('weekly', 61)],
      actions: ['refresh', 'unpin', 'disable', 'rename', 'relogin', 'remove'],
    }),
    account('gpt-native-2', 'Device', {
      email: 'device@example.com', plan: 'pro', auth: 'codex-device', pool: 'codex',
      windows: [win('5h', 88), win('weekly', 70)],
    }),
  ]
  const siwc = [
    account('gpt-siwc', 'SIWC', {
      email: 'siwc@example.com', plan: 'plus', auth: 'siwc', pool: 'siwc', pinned: true,
      quotaSource: 'unavailable', quotaError: '这种登录读不到剩余额度', quotaErrorCode: 'not-queryable', ageMs: null, state: 'unknown',
      actions: ['unpin', 'disable', 'rename', 'relogin', 'remove'],
    }),
    account('gpt-siwc-2', 'SIWC 2', {
      email: 'siwc2@example.com', plan: 'plus', auth: 'siwc', pool: 'siwc',
      quotaSource: 'unavailable', quotaError: '这种登录读不到剩余额度', quotaErrorCode: 'not-queryable', ageMs: null, state: 'unknown',
      actions: ['pin', 'disable', 'rename', 'relogin', 'remove'],
    }),
    // 不自动换号的池里停用的号：没有「设为当前」（契约 §1 actions）。
    account('gpt-siwc-off', 'SIWC off', {
      email: 'siwcoff@example.com', plan: 'plus', auth: 'siwc', pool: 'siwc', enabled: false,
      quotaSource: 'unavailable', quotaError: '这种登录读不到剩余额度', quotaErrorCode: 'not-queryable', ageMs: null, state: 'unknown',
      actions: ['enable', 'rename', 'relogin', 'remove'],
    }),
  ]
  if (variant === 'stalePin') {
    native[0] = { ...native[0], enabled: false, actions: ['unpin', 'enable', 'rename', 'relogin', 'remove'] }
  }
  // 不该有的样子：不在任何池里（以前经官方 codex 登录的旧账号是这样的，2026-11-27 退役）。
  const unpooled = account('gpt-unpooled', 'Unpooled', {
    email: 'unpooled@example.com', plan: 'plus', auth: null, pool: null,
    windows: [win('5h', 100), win('weekly', 50)],
  })
  const accounts = variant === 'twoPools'
    ? [siwc[0], native[0], siwc[1], native[1], siwc[2]]
    : variant === 'unpooled' ? [siwc[0], unpooled, native[0], siwc[1], native[1], siwc[2]]
      : variant === 'stalePin' ? native
        : variant === 'siwcOnly' ? siwc : native
  return inventory(base.providers.map((entry) => (entry.id !== 'chatgpt' ? entry : provider('chatgpt', accounts))))
}
