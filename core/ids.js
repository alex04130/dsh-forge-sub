// core/ids：供应商 id、窗口 kind、账号 id 的唯一出处。纯逻辑，不读文件、不发网络。
//
// 这里是「名字」的单一事实源：旧内核里 provider 有三套 id、accountKey 有三份实现，
// 新代码一律从本文件取，别处不得再定义。
import { createHash } from 'node:crypto'

/**
 * @typedef {'runtime' | 'key'} ProviderKind
 * runtime：官方 runtime（Claude Agent SDK、agy）或插件原生接入的订阅（chatgpt）。
 * key：API key 型，自己发 HTTP 读用量或余额。key 型的一家下面也可能有别的账号行：
 *      grok 的登录账号。账号是哪一种看 account.origin / auth。
 */

/** 固定顺序即面板展示顺序。每一家都必须出现在 inventory 里，查不到就 unknown + reason。 */
// mascot：面板上代表这家的小人；没有小人的（聚合商 opencode）为 null，它的额度归到哪几个小人名下由启用着的模型的系列定
// （core/models.js 的 mascotsOfFamilies），这里的 attributedTo 是定不出来时的退路。
// 小人共七个：whale kimi gpt xiaoke gemini grok，外加没有自己供应商的 fox（GLM）。这个次序也是 attributedMascots 的次序。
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
  // 本插件自己的 Kimi key 池路由（见 POOLS.kimi）。
  'forge-kimi': 'kimi',
  // 本插件自己的 OpenCode Go key 池路由（见 POOLS.opencode）。
  'forge-opencode': 'opencode',
  'forge-claude': 'claude',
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
 * @typedef {{ id: string, name: string, route: string, rotation: 'auto' | 'none', experimental?: boolean, keys?: boolean }} PoolInfo
 */

/**
 * 一家之内的账号池：登录方式不同、请求走不同 DSH 路由的几组账号。每个池一条路由、一个适配器实例，
 * 所以一个池的请求在构造上就落不到别的池的账号上。没列在这里的供应商没有池，它的账号不属于任何池（和以前一样）。
 *   name      这个池在面板与盘点里的名字（不是 DSH 模型选择器里的路由显示名：那个见 routeDisplayName）。
 *   route     这个池在 DSH 里的路由名（canonicalProviderId 认得它，归到这一家）。
 *   rotation  auto：照这家的自动切换开关换号，和没有池的供应商一样；
 *             none：只用这个池「设为当前」的那一个号，从不自动换号（额度用完、登录失效都只是失败，等人来换）。
 *   keys      这个池收这一家的 API key 账号（凭据引用 credential-ref）：key 账号属于哪个池由家推出，记录里不另写池。
 * chatgpt：codex 是本插件自己的常规登录（Codex 客户端的 OAuth，直连订阅后端）；siwc 是 OpenAI 的 Sign in with ChatGPT（实验性）。
 * chatgpt 的每个账号都在某个池里（不在任何池里的旧记录加载时就拿掉，见 store/state.js 的 retireCodexHomeAccounts）。
 * kimi：key 是 Kimi 的 API key 号池（几把 key、一条路由、全局的当前 key）；Kimi 只用 API key，它的每个账号都在这个池里。
 * opencode：key 是 OpenCode Go 的 API key 号池，同 kimi；它的每个账号都在这个池里。
 * @type {Readonly<Record<string, Readonly<Record<string, Readonly<PoolInfo>>>>>}
 */
export const POOLS = Object.freeze({
  chatgpt: Object.freeze({
    codex: Object.freeze({ id: 'codex', name: 'ChatGPT（常规登录）', route: 'forge-chatgpt-codex', rotation: /** @type {const} */ ('auto') }),
    siwc: Object.freeze({ id: 'siwc', name: 'ChatGPT（SIWC）', route: 'forge-chatgpt-siwc', rotation: /** @type {const} */ ('none'), experimental: true }),
  }),
  kimi: Object.freeze({
    key: Object.freeze({ id: 'key', name: 'Kimi（key 池）', route: 'forge-kimi', rotation: /** @type {const} */ ('auto'), keys: true }),
  }),
  opencode: Object.freeze({
    key: Object.freeze({ id: 'key', name: 'OpenCode（key 池）', route: 'forge-opencode', rotation: /** @type {const} */ ('auto'), keys: true }),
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
 * 这一家收 API key 账号的那个池（声明了 keys 的）；没有就是 null。
 * @param {unknown} provider
 * @returns {string | null}
 */
export function keyPoolOf(provider) {
  if (typeof provider !== 'string' || !Object.prototype.hasOwnProperty.call(POOLS, provider)) return null
  return Object.values(POOLS[provider]).find((info) => info.keys === true)?.id ?? null
}

/**
 * 一个账号属于哪个池。登录的账号（runtime-slot）：记录 source.pool 里写的、这一家确实有的那个池；没写、写了不认识的是 null。
 * API key 账号（credential-ref）：这一家声明了收 key 的池（keyPoolOf）就是那个池，记录里不另写；没有就是 null（Grok 的 key 照旧不进任何池）。
 * null 即不属于任何池、不进任何池的选号。没有池的供应商的账号都是 null。
 * @param {{ provider?: unknown, source?: { kind?: unknown, pool?: unknown } | null } | null | undefined} record
 * @returns {string | null}
 */
export function poolOf(record) {
  const source = record?.source
  if (source === null || source === undefined) return null
  if (source.kind === 'credential-ref') return keyPoolOf(record?.provider)
  if (source.kind !== 'runtime-slot' || typeof source.pool !== 'string') return null
  return poolInfo(record?.provider, source.pool) === null ? null : source.pool
}

/**
 * 本模块每条模型路由属于哪个系列。DSH 模型选择器里这条路由叫 forge-<系列>（routeDisplayName；主人 2026-12-05：
 * 「forge-kimi 在模型选择器里的名字，就叫做forge-kimi。模型系列就做forge-xxx claude gpt claude等等」；ChatGPT 的系列名他随后定了：
 * 「forge-chatgpt吧，就别动了」）。
 * 只是显示名：路由 id 不跟着改（会话里记着它、DSH 按它找路由），面板上的池名（POOLS 的 name）也不跟着改。
 * 加一条路由就在这里加一行。
 * @type {Readonly<Record<string, string>>}
 */
export const ROUTE_SERIES = Object.freeze({
  'forge-grok': 'grok',
  'forge-chatgpt-codex': 'chatgpt',
  'forge-chatgpt-siwc': 'chatgpt',
  'forge-kimi': 'kimi',
  // OpenCode 是转售商，底下是几个系列的模型：路由照家名叫，系列看模型自己
  'forge-opencode': 'opencode',
  'forge-claude': 'claude',
})

/**
 * 一条路由在 DSH 模型选择器里的名字：forge-<系列>。不是本模块的路由就抛错（不猜）。
 * @param {unknown} route
 * @returns {string}
 */
export function routeDisplayName(route) {
  const series = typeof route === 'string' && Object.prototype.hasOwnProperty.call(ROUTE_SERIES, route) ? ROUTE_SERIES[route] : undefined
  if (series === undefined) throw new TypeError('不是本模块的模型路由：' + String(route))
  return 'forge-' + series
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
 * 本模块的模型路由 → 家、池、种类（own：本模块直连；key：API key 号池；bridge：经官方 runtime 的桥）。没有池的家 pool 是 null，整家一组。
 * 接缝的 describe().routes、models() 与读数都从这里认路由；此刻真登记了哪几条看 createService 的 ownRoutes。
 * @type {Readonly<Record<string, Readonly<{ provider: string, pool: string | null, kind: 'own' | 'key' | 'bridge' }>>>}
 */
export const ROUTES = Object.freeze({
  'forge-grok': Object.freeze({ provider: 'grok', pool: null, kind: /** @type {const} */ ('own') }),
  ...Object.fromEntries(Object.entries(POOLS).flatMap(([provider, pools]) => Object.values(pools).map((info) => [
    info.route, Object.freeze({ provider, pool: info.id, kind: info.keys === true ? /** @type {const} */ ('key') : /** @type {const} */ ('own') }),
  ]))),
  'forge-claude': Object.freeze({ provider: 'claude', pool: null, kind: /** @type {const} */ ('bridge') }),
})

/**
 * 登录方式的种类（契约里 login.methods[].kind）：面板按种类给每种方式一个按钮、写统一的名字。
 *   oauth    浏览器授权：授权页给出一段代码、或浏览器最后停下的地址，贴回面板（Claude「登录」、Antigravity、ChatGPT「OAuth 登录」）
 *   device   设备码：打开链接、输入或确认一段码，插件原生的驱动自己轮询（ChatGPT「设备码登录」、Grok）
 *   token    长期 token（Claude `setup-token`）
 *   api-key  在面板里填 API key
 */
export const LOGIN_KINDS = Object.freeze(['oauth', 'device', 'token', 'api-key'])

/** 方式 id → 种类：条目没有自己声明 kind 时用（grok 的条目就是这样）。 */
const LOGIN_KIND_BY_ID = Object.freeze({ oauth: 'oauth', device: 'device', token: 'token', 'api-key': 'api-key' })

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
