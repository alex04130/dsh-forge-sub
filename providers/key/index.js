// providers/key：四家 key 型供应商。每家只做一件事——拿用户自己的 API key 去问这家自己的用量/余额接口。
//
// 统一约定：
//   - 只请求一次，不重试；带超时。
//   - 成功返回 { windows, balances? }；失败抛带 code 的错误（QUOTA_AUTH_REQUIRED / QUOTA_RATE_LIMITED /
//     QUOTA_UPSTREAM_UNREACHABLE / QUOTA_UPSTREAM_ERROR），429 时可带 retryAfterMs。
//   - 查不了的供应商（grok）声明 quota: 'unknown'，不发任何请求，也不编数字。
//   - 返回值与错误信息里都不带密钥。
// 密钥由调用方经宿主的 credentials 服务按引用名解析后传入；本目录不读文件、不读环境变量。

/** @param {string} code @param {string} message @param {Record<string, unknown>} [extra] */
function quotaError(code, message, extra) {
  return Object.assign(new Error(message), { code, ...(extra ?? {}) })
}

/** @param {{ get?: (name: string) => string | null } | undefined} headers */
function retryAfterMs(headers) {
  const raw = headers?.get?.('retry-after')
  if (raw === null || raw === undefined || raw === '') return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000
  const date = Date.parse(raw)
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now())
}

/**
 * 发一次 GET 并把各种失败收敛成统一的错误码。
 * @param {{ name: string, url: string, apiKey: string, fetch: typeof globalThis.fetch, timeoutMs: number }} input
 * @returns {Promise<unknown>} 解析后的 JSON
 */
async function getJson(input) {
  let response
  try {
    response = await input.fetch(input.url, {
      method: 'GET',
      headers: { authorization: 'Bearer ' + input.apiKey, accept: 'application/json' },
      signal: AbortSignal.timeout(input.timeoutMs),
    })
  } catch (/** @type {any} */ error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
    throw quotaError('QUOTA_UPSTREAM_UNREACHABLE', input.name + '：' + (timedOut ? '请求超时' : '网络不可达'))
  }
  if (response.status === 401 || response.status === 403) throw quotaError('QUOTA_AUTH_REQUIRED', input.name + '：密钥无效或没有权限（HTTP ' + response.status + '）')
  if (response.status === 429) throw quotaError('QUOTA_RATE_LIMITED', input.name + '：查询被限流（HTTP 429）', { retryAfterMs: retryAfterMs(response.headers) })
  if (!response.ok) throw quotaError('QUOTA_UPSTREAM_ERROR', input.name + '：上游返回 HTTP ' + response.status)
  try {
    return await response.json()
  } catch {
    throw quotaError('QUOTA_UPSTREAM_ERROR', input.name + '：上游返回的不是 JSON')
  }
}

/** @param {unknown} value */
function amount(value) {
  const number = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN)
  return Number.isFinite(number) ? number : null
}

// ── DeepSeek：余额（CNY / USD） ─────────────────────────────────────────────

export const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance'

/**
 * 官方响应 { is_available, balance_infos: [{ currency, total_balance, granted_balance, topped_up_balance }] } → 契约里的 balances。
 * 多币种各一段，不合并、不相加。
 * @param {unknown} payload
 */
export function parseDeepseekBalance(payload) {
  const infos = /** @type {any} */ (payload)?.balance_infos
  if (payload === null || typeof payload !== 'object' || !Array.isArray(infos)) throw quotaError('QUOTA_UPSTREAM_ERROR', 'DeepSeek：余额响应不是预期的结构')
  /** @type {Record<string, { total: number, granted?: number, toppedUp?: number }>} */
  const balances = {}
  for (const info of infos) {
    const currency = typeof info?.currency === 'string' ? info.currency.toUpperCase() : ''
    const total = amount(info?.total_balance)
    if (currency === '' || total === null) continue
    const granted = amount(info?.granted_balance)
    const toppedUp = amount(info?.topped_up_balance)
    balances[currency] = { total, ...(granted === null ? {} : { granted }), ...(toppedUp === null ? {} : { toppedUp }) }
  }
  return { windows: [], balances }
}

// ── Kimi：5 小时、7 天与月度窗口 ────────────────────────────────────────────

export const KIMI_USAGE_URL = 'https://api.kimi.com/coding/v1/usages'
const KIMI_SESSION_MINUTES = 300
const KIMI_WEEKLY_MINUTES = 7 * 24 * 60

/** @param {number} ratio */
const percent = (ratio) => Math.round(Math.max(0, Math.min(1, ratio)) * 10000) / 100

/**
 * GET /coding/v1/usages 的响应有两种写法，都认（主人 2026-12-02 给的事实，取自第三方项目的问题报告与 Kimi 帮助中心；
 * 新套餐的写法还没有对过真实响应，老套餐的写法 12-03、12-05 对过）：
 *   新套餐（Go、Plus、Pro）：没有顶层 usage；usages 下有 limit_5h、limit_7d、limit_month_total、limit_month_code，
 *     各带 used_ratio（0–1）与 reset_time。新会员的规则去掉了周额度，limit_7d 可能没有。
 *     2026-12-24 起老套餐也取消了周额度（Kimi 的公告；主人 12-25：「kimi没有周额度了哦」）：usages 里不再有 limit_7d，
 *     顶层 usage 却还留着，是一个永远 0% 的空壳（12-25 主人的号上看到的就是它带出来的「周 0%」）。
 *     两个月度字段都是 monthly 窗口：limit_month_total 不带 scope（这一档的月度额度），limit_month_code 带 scope 'code'。
 *   旧套餐：顶层 usage（7 天）加 limits: [{ window: { timeUnit: 'TIME_UNIT_MINUTE', duration }, detail: { limit, used, remaining, resetTime } }]
 *     （300 分钟是 5 小时）。旧套餐其实也有月度额度，但这个接口不报：不显示，也不推算。
 * Kimi 不写值为 0 的计数字段：用量为 0 时 used 整个省掉，只剩 limit 与 remaining（12-03、12-05 实读）。所以旧写法
 * （limits[].detail 与顶层 usage）这样算：limit 缺或 ≤ 0 → 查不到；used 在 → used / limit（和 remaining 都在时以 used 为准）；
 * 只有 remaining → (limit − remaining) / limit；两个都不在 → 查不到，不当成 0。usages 的 used_ratio 为 0 时照样写，不受影响。
 * 两种写法混在一个响应里时，旧写法只补 usages 没报的那几种窗口；同一种窗口两边都报了，以 usages 为准。
 * 周窗口例外：usages 报出了窗口（哪怕只有一个）而里面没有 limit_7d，就是没有周额度，旧写法的周（顶层 usage、
 * limits[] 里 10080 分钟那一条）不拿来补。usages 自己报了 limit_7d 的照显示；整个响应只有旧写法的照旧认。
 * 没报的窗口一条也不出（不当成 0）；字段在、但没有数的那一条也不出；一个窗口都认不出就是读不到。
 * 数可以是数字，也可以是写成字符串的数（和旧写法的 limit、used、remaining 一样）。
 * @param {unknown} payload
 */
export function parseKimiUsage(payload) {
  if (payload === null || typeof payload !== 'object') throw quotaError('QUOTA_UPSTREAM_ERROR', 'Kimi：用量响应不是预期的结构')
  const body = /** @type {any} */ (payload)
  const windows = []
  const usages = body.usages
  if (usages !== null && typeof usages === 'object') {
    for (const [field, shape] of /** @type {Array<[string, { kind: string, scope?: string }]>} */ ([['limit_5h', { kind: '5h' }], ['limit_7d', { kind: 'weekly' }], ['limit_month_total', { kind: 'monthly' }], ['limit_month_code', { kind: 'monthly', scope: 'code' }]])) {
      const row = usages[field]
      const ratio = row !== null && typeof row === 'object' ? amount(row.used_ratio) : null
      if (ratio !== null) windows.push({ ...shape, usedPercent: percent(ratio), resetsAt: row.reset_time ?? null })
    }
  }
  // usages 报出了窗口：有哪几种额度以它为准，没有 limit_7d 就是没有周额度。
  const usagesReported = windows.length > 0
  // 旧写法：只补 usages 没报的那几种窗口（usages 报了的种类先记进 seen）；周窗口见上。
  {
    const ratioOf = (detail) => {
      const limit = amount(detail?.limit)
      if (limit === null || limit <= 0) return null
      const used = amount(detail?.used)
      if (used !== null) return used / limit
      // used 被省掉了（只有它等于 0 时才会省）：由 remaining 推；remaining 大于 limit 时 percent 夹到 0。
      const remaining = amount(detail?.remaining)
      return remaining === null ? null : (limit - remaining) / limit
    }
    const seen = new Set(windows.map((window) => window.kind))
    for (const item of Array.isArray(body.limits) ? body.limits : []) {
      const minutes = item?.window?.timeUnit === 'TIME_UNIT_MINUTE' ? amount(item.window.duration) : null
      const ratio = ratioOf(item?.detail)
      if (minutes === null || minutes <= 0 || ratio === null) continue
      const kind = minutes === KIMI_SESSION_MINUTES ? '5h' : minutes === KIMI_WEEKLY_MINUTES ? 'weekly' : 'rolling'
      if (kind !== 'rolling' && seen.has(kind)) continue
      if (kind === 'weekly' && usagesReported) continue
      seen.add(kind)
      windows.push({ kind, usedPercent: percent(ratio), resetsAt: item.detail?.resetTime ?? null, ...(kind === 'rolling' ? { scope: minutes + ' 分钟' } : {}) })
    }
    if (!seen.has('weekly') && !usagesReported) {
      const ratio = ratioOf(body.usage)
      if (ratio !== null) windows.push({ kind: 'weekly', usedPercent: percent(ratio), resetsAt: body.usage?.resetTime ?? null })
    }
  }
  // 结构认得出但一个窗口都没有：这是「查不到」，不是「没用过」。
  if (windows.length === 0) throw quotaError('QUOTA_UPSTREAM_ERROR', 'Kimi：用量响应里没有可识别的额度窗口')
  return { windows }
}

// ── OpenCode：rolling / weekly / monthly 三个窗口 ──────────────────────────

export const OPENCODE_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'

/**
 * 响应 { usage?: { rolling: { percent, status, resetsAt }, weekly: {...}, monthly: {...} } }（percent 是 0–100）。
 * status 是比 percent 更直接的判据（周额度耗尽时是 'rate-limited'），原样带出。
 * @param {unknown} payload
 */
export function parseOpencodeUsage(payload) {
  const usage = /** @type {any} */ (payload)?.usage ?? payload
  if (usage === null || typeof usage !== 'object') throw quotaError('QUOTA_UPSTREAM_ERROR', 'OpenCode：用量响应不是预期的结构')
  const order = { '5h': 0, weekly: 1, monthly: 2 }
  const windows = []
  for (const [name, row] of Object.entries(usage)) {
    const used = amount(/** @type {any} */ (row)?.percent)
    if (row === null || typeof row !== 'object' || used === null) continue
    windows.push({
      // rolling 就是 OpenCode Go 的 5 小时窗口（文档 go#usage-limits）
      kind: name === 'rolling' ? '5h' : name,
      usedPercent: Math.max(0, Math.min(100, used)),
      resetsAt: typeof /** @type {any} */ (row).resetsAt === 'string' ? /** @type {any} */ (row).resetsAt : null,
      status: typeof /** @type {any} */ (row).status === 'string' ? /** @type {any} */ (row).status : null,
    })
  }
  if (windows.length === 0) throw quotaError('QUOTA_UPSTREAM_ERROR', 'OpenCode：用量响应里没有可识别的额度窗口')
  windows.sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9) || a.kind.localeCompare(b.kind))
  return { windows }
}

/**
 * @typedef {{
 *   id: string,
 *   kind: 'key',
 *   capabilities: { quota: 'live' | 'unknown' },
 *   credentialRefs: string[],
 *   addableRefs?: string[],
 *   unavailable?: string,
 *   quota?: (input: { apiKey: string, fetch: typeof globalThis.fetch, timeoutMs: number }) => Promise<{ windows: any[], balances?: any }>,
 * }} KeyProvider  credentialRefs：缺省去宿主凭据库里找的引用名（一把 key 一个账号）。
 *                addableRefs：面板里新填一把 key 时可以占用的引用名（缺省同 credentialRefs）。
 */

/** @type {Readonly<Record<string, KeyProvider>>} */
export const KEY_PROVIDERS = Object.freeze({
  deepseek: {
    id: 'deepseek',
    kind: 'key',
    capabilities: { quota: 'live' },
    credentialRefs: ['DEEPSEEK_API_KEY'],
    quota: async (input) => parseDeepseekBalance(await getJson({ name: 'DeepSeek', url: DEEPSEEK_BALANCE_URL, ...input })),
  },
  kimi: {
    id: 'kimi',
    kind: 'key',
    capabilities: { quota: 'live' },
    // Kimi 的 key 号池（core/ids 的 POOLS.kimi）：一把 key 一个账号，最多六把。第一个引用名不变，已有账号的 id 不变。
    credentialRefs: ['KIMI_CODING_API_KEY', 'KIMI_CODING_API_KEY_2', 'KIMI_CODING_API_KEY_3', 'KIMI_CODING_API_KEY_4', 'KIMI_CODING_API_KEY_5', 'KIMI_CODING_API_KEY_6'],
    quota: async (input) => parseKimiUsage(await getJson({ name: 'Kimi', url: KIMI_USAGE_URL, ...input })),
  },
  opencode: {
    id: 'opencode',
    kind: 'key',
    capabilities: { quota: 'live' },
    credentialRefs: ['OPENCODE_API_KEY', 'OPENCODE_API_KEY_2', 'OPENCODE_API_KEY_3', 'OPENCODE_API_KEY_4', 'OPENCODE_API_KEY_5', 'OPENCODE_API_KEY_6'],
    quota: async (input) => parseOpencodeUsage(await getJson({ name: 'OpenCode', url: OPENCODE_USAGE_URL, ...input })),
  },
  grok: {
    id: 'grok',
    kind: 'key',
    // 没有可用 key 直接查询额度的公开接口：如实标「查不了」，不伪装客户端去探。
    capabilities: { quota: 'unknown' },
    credentialRefs: ['XAI_API_KEY', 'GROK_BUILD_ACCESS_TOKEN'],
    // 面板里填的是 xAI 的 API key；另一个引用名是别处来的访问令牌，不让面板去填。
    addableRefs: ['XAI_API_KEY'],
    unavailable: 'not-queryable',
  },
})
