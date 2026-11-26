// 盘点夹具：按 docs/panel-contract.md 的形状手写。所有时刻都相对 BASE，配合假时钟，输出的大纲每次都一样。
//
//   live()  —— 宿主的一次真实盘点（live-inventory.sample.json）：三家官方 runtime 已登录，四家 key 型还没有账号
//   full()  —— 七家都有账号的常规情形；DeepSeek 有余额并带着 OpenCode 的账号；含一个确实用尽（剩余 0%）的账号
//   edge()  —— 读不到 / 旧读数 / 要登录 / 冷却中 / 已停用 / 没有账号。这份里没有任何「确实是 0」或「确实偏低」的读数，
//              所以页面上只要出现「剩余 0%」或红色，就一定是把读不到画成了 0
import { readFileSync } from 'node:fs'

export const BASE = Date.parse('2026-11-25T15:03:11.000Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const iso = (ms) => new Date(ms).toISOString()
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
    balances: [...totals].map(([unit, amount]) => ({ unit, amount })),
    tightest: tightest === null ? null : { kind: tightest.kind, scope: tightest.scope, remainingPercent: tightest.remainingPercent },
    totalCount: accounts.length,
    availableCount: enabled.filter((entry) => entry.state === 'available' && entry.cooldownUntil === null).length,
    stale: enabled.some((entry) => entry.quotaSource === 'stale'),
  }
}

const NAMES = { claude: 'Claude', chatgpt: 'ChatGPT', agy: 'Antigravity', opencode: 'OpenCode', kimi: 'Kimi', grok: 'Grok', deepseek: 'DeepSeek' }
const KINDS = { claude: 'runtime', chatgpt: 'runtime', agy: 'runtime', opencode: 'key', kimi: 'key', grok: 'key', deepseek: 'key' }
const MASCOTS = { claude: 'xiaoke', chatgpt: 'gpt', agy: 'gemini', opencode: null, kimi: 'kimi', grok: 'grok', deepseek: 'whale' }
export const LOGIN = {
  claude: { methods: [{ id: 'oauth', label: '登录' }, { id: 'token', label: '长期 token' }], canAdd: true },
  chatgpt: { methods: [{ id: 'device', label: '设备码' }, { id: 'browser', label: '浏览器' }], canAdd: true },
  agy: { methods: [{ id: 'oauth', label: '登录' }], canAdd: true },
  opencode: { methods: [{ id: 'api-key', label: 'API key' }], canAdd: true },
  kimi: { methods: [{ id: 'api-key', label: 'API key' }, { id: 'device', label: 'OAuth（实验性）' }], canAdd: true },
  grok: { methods: [{ id: 'device', label: '登录' }, { id: 'api-key', label: 'API key' }], canAdd: true },
  deepseek: { methods: [{ id: 'api-key', label: 'API key' }], canAdd: true },
}

/** 一家供应商；state / reason 按宿主的规则从账号推出来，除非夹具另外指定。 */
export function provider(id, accounts, fields = {}) {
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
    state,
    reason,
    availableCount: summary.availableCount,
    accounts,
    aggregate: summary,
    login: LOGIN[id],
    ...fields,
  }
}

/** 重新算一遍 state / reason / aggregate（假宿主改了账号之后用）。 */
export function recompute(entry) {
  const { aggregate: _aggregate, state: _state, reason: _reason, availableCount: _count, ...rest } = entry
  const fresh = provider(entry.id, entry.accounts, { login: entry.login })
  return { ...rest, state: fresh.state, reason: entry.accounts.length === 0 ? entry.emptyReason ?? fresh.reason : fresh.reason, availableCount: fresh.availableCount, aggregate: fresh.aggregate }
}

const ORDER = ['claude', 'chatgpt', 'agy', 'opencode', 'kimi', 'grok', 'deepseek']
function inventory(providers) {
  const sorted = ORDER.map((id) => providers.find((entry) => entry.id === id))
  return { at: iso(BASE), providers: sorted, availableCount: sorted.reduce((sum, entry) => sum + entry.availableCount, 0) }
}

const KEY_ACTIONS = ['refresh', 'pin', 'disable', 'rename', 'set-key', 'remove']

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
    provider('chatgpt', [
      account('gpt-personal', 'Personal', {
        email: 'personal@example.com', plan: 'plus', origin: 'default', auth: 'device',
        windows: [win('5h', 92), win('weekly', 52)],
      }),
      account('gpt-work', 'Work', {
        email: 'work@example.com', plan: 'pro', auth: 'browser', state: 'blocked',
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
      account('kimi-key', 'Kimi', { origin: 'credential', auth: 'api-key', plan: 'Moderato', windows: [win('5h', 84), win('weekly', 61)], actions: KEY_ACTIONS }),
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
 *   chatgpt  一个账号「上次读数显示已用尽，但读数已过期」（stale-exhausted，状态 unknown）：它的 0% 不许标红；
 *            5h 这条汇总只由它撑着，汇总卡上同样不标红
 *   agy      状态可用，但读数都过了重置时刻（宿主的汇总里不计）：主页写「待刷新」并标旧读数，大卡不空着
 *   kimi     要重新登录，却还留着一份旧的正读数：主页标出「旧读数」和「要重新登录」，不能和正常的一样
 *   grok     宿主没认出来的窗口种类（kind 为 unknown，原名在 scope）：主页、气泡、详情页都写「其他窗口」
 *   opencode 按模型的冷却（只有 cooldowns[]，没有账号级的 cooldownUntil）：到点后「清除冷却」收起
 *   deepseek 余额为零（气泡里变淡）
 */
export const STATE_REASONS = {
  staleExhausted: '上次读数显示已用尽，但读数已过期，无法确认现在是否仍然用尽',
  needsLogin: 'Not logged in · Please run /login',
}
export function states() {
  return inventory([
    provider('claude', [
      account('cl-a', 'Claude', { enabled: false, auth: 'oauth', windows: [win('5h', 50), win('weekly', 60)], actions: ['pin', 'enable', 'rename', 'relogin', 'remove'] }),
      account('cl-b', 'Studio', { enabled: false, auth: 'oauth', windows: [win('5h', 80)], actions: ['pin', 'enable', 'rename', 'relogin', 'remove'] }),
    ]),
    provider('chatgpt', [
      account('gpt-old-full', 'Old', {
        auth: 'device', state: 'unknown', quotaSource: 'stale', ageMs: 26 * HOUR,
        quotaError: STATE_REASONS.staleExhausted, quotaErrorCode: 'stale-exhausted',
        windows: [win('5h', 0), win('weekly', 60)],
      }),
      account('gpt-ok', 'Fresh', { auth: 'browser', windows: [win('weekly', 70)] }),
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
      account('kimi-relogin', 'Kimi', {
        auth: 'device', needsLogin: true, quotaSource: 'stale', ageMs: 26 * HOUR,
        quotaError: STATE_REASONS.needsLogin, quotaErrorCode: 'QUOTA_AUTH_REQUIRED',
        windows: [win('5h', 70), win('weekly', 72)],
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
  nullWindows: 'codex app-server 没有给出这两个窗口的用量',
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
        email: 'personal@example.com', plan: 'plus', origin: 'default', auth: 'device', quotaSource: 'stale', ageMs: 4 * HOUR + 11 * MINUTE,
        windows: [win('5h', 100, iso(BASE - 47 * MINUTE)), win('weekly', 40)],
      }),
      // 两个窗口都读不到。
      account('gpt-null', 'Unreadable', {
        email: 'unreadable@example.com', auth: 'device', state: 'unknown', quotaSource: 'unavailable',
        quotaError: REASONS.nullWindows, quotaErrorCode: 'QUOTA_UPSTREAM_ERROR', ageMs: null,
        windows: [win('5h', null, null), win('weekly', null, null)],
      }),
      // 冷却中：多出「清除冷却」。
      account('gpt-cooling', 'Cooling', {
        email: 'cooling@example.com', plan: 'pro', auth: 'browser', cooldownUntil: cooldown,
        windows: [win('5h', 55), win('weekly', 63)],
        actions: ['refresh', 'pin', 'disable', 'rename', 'relogin', 'clear-cooldown', 'remove'],
      }),
      // 已停用：只有「启用」。
      account('gpt-off', 'Disabled', {
        email: 'off@example.com', auth: 'device', enabled: false,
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
    provider('kimi', [], { reason: REASONS.noKimiKey }),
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
