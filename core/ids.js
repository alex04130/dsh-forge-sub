// core/ids：供应商 id、窗口 kind、账号 id 的唯一出处。纯逻辑，不读文件、不发网络。
//
// 这里是「名字」的单一事实源：旧内核里 provider 有三套 id、accountKey 有三份实现，
// 新代码一律从本文件取，别处不得再定义。
import { createHash } from 'node:crypto'

/**
 * @typedef {'runtime' | 'key'} ProviderKind
 * runtime：由插件自己持有长驻的官方 runtime 会话（Claude Agent SDK / Codex app-server / agy acp）。
 * key：API key 型，自己发 HTTP 读用量或余额。key 型的一家下面也可能有别的账号行：
 *      kimi、grok 的官方登录账号，deepseek 的「DSH 自己登录的 DeepSeek 账号」（只读）。账号是哪一种看 account.origin / auth。
 */

/** 固定顺序即面板展示顺序。每一家都必须出现在 inventory 里，查不到就 unknown + reason。 */
// mascot：面板上代表这家的小人；没有小人的（聚合商 opencode）为 null，改用 attributedTo 归到某个小人名下显示。
// 小人共七个：whale kimi gpt xiaoke gemini grok，外加没有供应商的 fox（GLM，未接入）。
export const MASCOTS = Object.freeze(['whale', 'kimi', 'gpt', 'xiaoke', 'gemini', 'fox', 'grok'])

export const PROVIDERS = Object.freeze([
  Object.freeze({ id: 'claude', name: 'Claude', kind: 'runtime', mascot: 'xiaoke', attributedTo: null }),
  Object.freeze({ id: 'chatgpt', name: 'ChatGPT', kind: 'runtime', mascot: 'gpt', attributedTo: null }),
  Object.freeze({ id: 'agy', name: 'Antigravity', kind: 'runtime', mascot: 'gemini', attributedTo: null }),
  Object.freeze({ id: 'opencode', name: 'OpenCode', kind: 'key', mascot: null, attributedTo: 'whale' }),
  Object.freeze({ id: 'kimi', name: 'Kimi', kind: 'key', mascot: 'kimi', attributedTo: null }),
  Object.freeze({ id: 'grok', name: 'Grok', kind: 'key', mascot: 'grok', attributedTo: null }),
  Object.freeze({ id: 'deepseek', name: 'DeepSeek', kind: 'key', mascot: 'whale', attributedTo: null }),
])

export const PROVIDER_IDS = Object.freeze(PROVIDERS.map((provider) => provider.id))

/** 旧内核、旧 forge、DSH 路由名里出现过的写法 → 规范 id。只用于迁移与归一，不对外输出。 */
const LEGACY_PROVIDER_IDS = Object.freeze({
  'openai-codex': 'chatgpt',
  codex: 'chatgpt',
  'codex-subscription': 'chatgpt',
  antigravity: 'agy',
  'agy-link': 'agy',
  'opencode-go': 'opencode',
  'kimi-coding': 'kimi',
  'grok-build': 'grok',
  // 本插件原生接入的 Grok 在 DSH 里的路由名。
  'forge-grok': 'grok',
  xai: 'grok',
  // 本插件原生接入的 ChatGPT 在 DSH 里的路由名：每个账号池一条（见 POOLS）。
  'forge-chatgpt-codex': 'chatgpt',
  'forge-chatgpt-siwc': 'chatgpt',
  'deepseek-account': 'deepseek',
  'deepseek-api': 'deepseek',
  'deepseek-official': 'deepseek',
})

/**
 * 归一成规范 provider id；不认识就返回 null（不猜）。
 * @param {unknown} id
 * @returns {string | null}
 */
export function canonicalProviderId(id) {
  if (typeof id !== 'string' || id === '') return null
  if (PROVIDER_IDS.includes(id)) return id
  return LEGACY_PROVIDER_IDS[id] ?? null
}

/** @param {string} id */
export function providerInfo(id) {
  return PROVIDERS.find((provider) => provider.id === id) ?? null
}

/**
 * @typedef {{ id: string, name: string, route: string, rotation: 'auto' | 'none', experimental?: boolean }} PoolInfo
 */

/**
 * 一家之内的账号池：登录方式不同、请求走不同 DSH 路由的几组账号。每个池一条路由、一个适配器实例，
 * 所以一个池的请求在构造上就落不到别的池的账号上。没列在这里的供应商没有池，它的账号不属于任何池（和以前一样）。
 *   route     这个池在 DSH 里的路由名（canonicalProviderId 认得它，归到这一家）。
 *   rotation  auto：照这家的自动切换开关换号，和没有池的供应商一样；
 *             none：只用这个池「设为当前」的那一个号，从不自动换号（额度用完、登录失效都只是失败，等人来换）。
 * chatgpt：codex 是本插件自己的常规登录（Codex 客户端的 OAuth，直连订阅后端）；siwc 是 OpenAI 的 Sign in with ChatGPT（实验性）。
 * 经官方 codex app-server 登录的旧账号不属于任何池：只读额度，不跑模型。
 * @type {Readonly<Record<string, Readonly<Record<string, Readonly<PoolInfo>>>>>}
 */
export const POOLS = Object.freeze({
  chatgpt: Object.freeze({
    codex: Object.freeze({ id: 'codex', name: 'ChatGPT（常规登录）', route: 'forge-chatgpt-codex', rotation: /** @type {const} */ ('auto') }),
    siwc: Object.freeze({ id: 'siwc', name: 'ChatGPT（SIWC）', route: 'forge-chatgpt-siwc', rotation: /** @type {const} */ ('none'), experimental: true }),
  }),
})

/**
 * 这一家的一个池；不认识就是 null（不猜）。
 * @param {unknown} provider
 * @param {unknown} pool
 * @returns {Readonly<PoolInfo> | null}
 */
export function poolInfo(provider, pool) {
  if (typeof provider !== 'string' || typeof pool !== 'string') return null
  const pools = Object.prototype.hasOwnProperty.call(POOLS, provider) ? POOLS[provider] : undefined
  return pools !== undefined && Object.prototype.hasOwnProperty.call(pools, pool) ? pools[pool] : null
}

/**
 * 这一家的池 id，按 POOLS 里的顺序；没有池的供应商是空表。
 * @param {unknown} provider
 * @returns {string[]}
 */
export function poolIdsOf(provider) {
  return typeof provider === 'string' && Object.prototype.hasOwnProperty.call(POOLS, provider) ? Object.keys(POOLS[provider]) : []
}

/**
 * 这个池换不换号。不属于任何池（null）或不认识的池都是 auto：和以前一样，由这家的自动切换开关决定。
 * @param {unknown} provider
 * @param {unknown} pool
 * @returns {'auto' | 'none'}
 */
export function poolRotation(provider, pool) {
  return poolInfo(provider, pool)?.rotation === 'none' ? 'none' : 'auto'
}

/**
 * 一个账号属于哪个池：账号记录 source.pool 里写的、这一家确实有的那个池。
 * 没写、写了不认识的（例如 'app-server'）、API key 账号，都是 null，即不属于任何池、不进任何池的选号。
 * 旧记录没有这个字段，读出来就是 null：不需要迁移，经官方 CLI 登录的旧账号照旧只读额度，不会因此变成「需要重新登录」。
 * @param {{ provider?: unknown, source?: { kind?: unknown, pool?: unknown } | null } | null | undefined} record
 * @returns {string | null}
 */
export function poolOf(record) {
  const source = record?.source
  if (source === null || source === undefined || source.kind !== 'runtime-slot' || typeof source.pool !== 'string') return null
  return poolInfo(record?.provider, source.pool) === null ? null : source.pool
}

/**
 * DSH 路由名 → 它服务的那一家的那个池；不是哪个池的路由就是 null。
 * @param {unknown} route
 * @returns {{ provider: string, pool: string } | null}
 */
export function poolOfRoute(route) {
  if (typeof route !== 'string' || route === '') return null
  for (const [provider, pools] of Object.entries(POOLS)) {
    for (const info of Object.values(pools)) if (info.route === route) return { provider, pool: info.id }
  }
  return null
}

/**
 * 登录方式的种类（契约里 login.methods[].kind）：面板按种类给每种方式一个按钮、写统一的名字。
 *   oauth    浏览器授权：跳转回本机，或授权页给出一段代码贴回（Claude「登录」、Antigravity、ChatGPT「浏览器」）
 *   device   设备码：打开链接、输入或确认一段码，官方工具自己轮询（ChatGPT「设备码」、Kimi、Grok）
 *   token    长期 token（Claude `setup-token`）
 *   api-key  在面板里填 API key
 */
export const LOGIN_KINDS = Object.freeze(['oauth', 'device', 'token', 'api-key'])

/** 方式 id → 种类：条目没有自己声明 kind 时用（grok 的条目就是这样）。 */
const LOGIN_KIND_BY_ID = Object.freeze({ oauth: 'oauth', browser: 'oauth', device: 'device', token: 'token', 'api-key': 'api-key' })

/**
 * 一种登录方式的种类：条目自己声明的优先，否则按 id 认。认不出是 null（不猜）。
 * @param {{ id?: unknown, kind?: unknown } | null | undefined} method
 * @returns {'oauth' | 'device' | 'token' | 'api-key' | null}
 */
export function loginKindOf(method) {
  const declared = method?.kind
  if (typeof declared === 'string' && LOGIN_KINDS.includes(declared)) return /** @type {any} */ (declared)
  const id = method?.id
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(LOGIN_KIND_BY_ID, id) ? /** @type {any} */ (LOGIN_KIND_BY_ID[id]) : null
}

/** 对外契约里的窗口 kind。来源给不出周期时用 'unknown'，原始名称放进 scope。 */
export const WINDOW_KINDS = Object.freeze(['5h', 'weekly', '7d_oi', 'monthly', 'rolling'])

const LEGACY_WINDOW_KINDS = Object.freeze({
  session: '5h',
  five_hour: '5h',
  '5h': '5h',
  weekly: 'weekly',
  seven_day: 'weekly',
  '7d': 'weekly',
  '7d_oi': '7d_oi',
  seven_day_oi: '7d_oi',
  // Claude Agent SDK 的 rateLimitType 写法（0.3.332 的类型声明）：oi = overage included。
  seven_day_overage_included: '7d_oi',
  monthly: 'monthly',
  rolling: 'rolling',
})

/** 带模型族的窗口写法 → [kind, scope]。 */
const SCOPED_WINDOW_KINDS = Object.freeze({
  seven_day_opus: ['weekly', 'opus'],
  seven_day_sonnet: ['weekly', 'sonnet'],
})

/**
 * 把来源的窗口名归一成 { kind, scope? }。
 * 「<族>-weekly」这类按模型族分的窗口 → kind=weekly，族名进 scope；
 * 其余不认识的 → kind=unknown，原名进 scope（面板照实显示，不硬套一个周期）。
 * @param {unknown} rawKind
 * @param {unknown} [rawScope]
 * @returns {{ kind: string, scope?: string }}
 */
export function canonicalWindow(rawKind, rawScope) {
  const scope = typeof rawScope === 'string' && rawScope !== '' ? rawScope : undefined
  const name = typeof rawKind === 'string' ? rawKind : ''
  const direct = LEGACY_WINDOW_KINDS[name]
  if (direct !== undefined) return scope === undefined ? { kind: direct } : { kind: direct, scope }
  const scoped = SCOPED_WINDOW_KINDS[name]
  if (scoped !== undefined) return { kind: scoped[0], scope: scope ?? scoped[1] }
  const family = /^(.+)-weekly$/.exec(name)
  if (family !== null) return { kind: 'weekly', scope: scope ?? family[1] }
  if (name === '' || name === 'unknown') return scope === undefined ? { kind: 'unknown' } : { kind: 'unknown', scope }
  return { kind: 'unknown', scope: scope ?? name }
}

/**
 * 账号 id：sha256(provider:identity) 的前 12 位十六进制。全仓只此一份实现。
 * identity 对 runtime 型是官方 runtime 报出的账号标识（邮箱或账号 id），
 * 对 key 型是 keyFingerprint(密钥)——绝不用密钥明文。
 * @param {string} provider 规范 provider id
 * @param {string} identity
 */
export function accountIdFor(provider, identity) {
  if (typeof provider !== 'string' || provider === '') throw new TypeError('accountIdFor: provider 必填')
  if (typeof identity !== 'string' || identity === '') throw new TypeError('accountIdFor: identity 必填')
  return createHash('sha256').update(provider + ':' + identity).digest('hex').slice(0, 12)
}

/**
 * 密钥指纹：只用来当 key 型账号的 identity，不能还原出密钥。
 * @param {string} secret
 */
export function keyFingerprint(secret) {
  if (typeof secret !== 'string' || secret === '') throw new TypeError('keyFingerprint: secret 必填')
  return 'key:' + createHash('sha256').update(secret).digest('hex').slice(0, 16)
}

const ACCOUNT_ID_PATTERN = /^[0-9a-f]{12}$/

/** @param {unknown} value */
export function isAccountId(value) {
  return typeof value === 'string' && ACCOUNT_ID_PATTERN.test(value)
}
