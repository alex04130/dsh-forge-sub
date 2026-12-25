// providers/chatgpt：ChatGPT 订阅的原生接入（常规登录：Codex 客户端自己的 OAuth client，直连订阅后端），插件其余部分只从这里拿。
//
// 本插件的规则是只走官方 runtime；Grok 与 ChatGPT 是用户批准的例外：登录、令牌刷新、模型目录、额度与模型请求都由插件
// 自己完成，做法照 OpenAI 开源的 Codex CLI（Apache-2.0）与 OpenCode、OpenClaw、Pi 这几份现行开源实现。不运行 codex 二进制，不读 ~/.codex。
// 线上约定见 规划笔记/sub/chatgpt-native-wire.md。
//
// 一个账号的全部凭据是一段 JSON 字符串（「凭据包」，见 codex-oauth.js），只存在 DSH 凭据库里；本目录从不直接碰存储，
// 每次调用都由服务层交来一个绑定到这个账号那一条的 accessor { read, write }。
//
// 账号分池（core/ids 的 POOLS）：这里登录的账号都进常规登录的池 codex；SIWC 的池以后再接（实验性，仓库公开之后）。
// ChatGPT 的账号只有这里登录的这一种（经官方 codex 登录的旧账号与读它们的那条路 2026-11-27 退役）。
//
// createChatgptProvider 给出几样共用同一个令牌管理与目录缓存的东西：
//   runtime        服务层用的供应商条目里原生的那一半（storage: 'secret'：登录、额度、目录、身份、注销）
//   createAdapter  一个池的 DSH 模型路由的适配器（缺省是常规池 forge-chatgpt-codex）
//   authOf         某个账号的凭据来源（令牌 + chatgpt-account-id），目录、额度、适配器共用
//   forget         账号移除或重新登录之后丢掉它在内存里的一切
// 请求里发的 Codex 版本号（version 头、/codex/models 的 client_version）来自一个版本来源（codex-version.js），每次请求时现取；
// 来源由插件入口建好交进来（配置里写了版本就是固定的，否则跟着 Codex 的正式发布走），这里不起任何计时器、不发查询。
import { codexBrowserLogin, codexDeviceLogin, identityOfBundle, parseCodexBundle, revokeCodexToken, sameIdentity } from './codex-oauth.js'
import { CHATGPT_AUTH_CODES, ChatgptAuthError, createTokenManager, isChatgptAuthError } from './tokens.js'
import { createCatalog, listable, modelInfo } from './catalog.js'
import { effortsOf } from '../../core/models.js'
import { fetchQuota } from './quota.js'
import { CHATGPT_PROVIDER, createChatgptAdapter, CODEX_POOL } from './adapter.js'
import { fixedCodexVersion } from './codex-version.js'
import { ChatgptWireError, CODEX_BASELINE_VERSION, DEFAULT_BASE_URL, ORIGINATOR, userAgent, validateBaseUrl } from './wire.js'

export { CODEX_CLIENT_ID, CODEX_REDIRECT_URI, buildCodexBundle, parseCodexBundle, identityOfBundle, sameIdentity } from './codex-oauth.js'
export { createTokenManager, ChatgptAuthError, CHATGPT_AUTH_CODES, isChatgptAuthError } from './tokens.js'
export { ChatgptWireError, CODEX_BASELINE_VERSION, DEFAULT_BASE_URL, ORIGINATOR, validateBaseUrl, validateClientVersion } from './wire.js'
export { CODEX_DIST_TAGS_URL, compareVersions, createCodexVersionSource, fixedCodexVersion } from './codex-version.js'
export { CHATGPT_PROVIDER, CODEX_POOL, CODEX_ROUTE, CODEX_ROUTE_NAME, RETRY_POLICY } from './adapter.js'
export { FALLBACK_MODELS, fallbackRows, parseModelRow } from './catalog.js'

/**
 * 登录方式（面板一种一个按钮，按这个顺序）：浏览器授权 + 贴回地址排前（devbox 上为主），设备码排后。
 * hint 是等待时的一句说明（面板眼下不画）。设备码的不写「输码后没反应就去设置里打开设备码登录」：没开的账号，
 * OpenAI 的验证页自己会拦下并说明（主人 2026-11-27 定）。
 */
export const LOGIN_METHODS = Object.freeze([
  Object.freeze({
    id: 'codex-browser', label: 'OAuth 登录', kind: /** @type {const} */ ('oauth'), pool: CODEX_POOL,
    hint: '在任何一台电脑的浏览器里打开链接、登录并同意；浏览器最后停在打不开的 http://localhost:1455/auth/callback?… 页面时，把地址栏里的整段地址贴回这里。',
  }),
  Object.freeze({
    id: 'codex-device', label: '设备码登录', kind: /** @type {const} */ ('device'), pool: CODEX_POOL,
    hint: '打开链接、输入设备码并同意。',
  }),
])

/** @typedef {{ read(): Promise<string | undefined>, write(value: string): Promise<void> }} CredentialAccessor */

/**
 * 读额度、读目录时的失败 → 服务层的 QUOTA_* 码（面板据此显示「需要登录」「被限流」等）。消息里不带任何令牌。
 * @param {unknown} error
 */
function quotaError(error) {
  const message = String(/** @type {any} */ (error)?.message ?? error)
  /** @type {string} */
  let code = 'QUOTA_UPSTREAM_ERROR'
  /** @type {number | undefined} */
  let retryAfterMs
  if (isChatgptAuthError(error)) {
    code = error.code === CHATGPT_AUTH_CODES.NEEDS_LOGIN ? 'QUOTA_AUTH_REQUIRED' : 'QUOTA_UPSTREAM_UNREACHABLE'
    retryAfterMs = error.retryAfterMs
  } else if (error instanceof ChatgptWireError) {
    if (error.code === 'AUTH' || error.code === 'MISSING_CREDENTIAL') code = 'QUOTA_AUTH_REQUIRED'
    else if (error.code === 'RATE_LIMIT' || error.code === 'HTTP_429') code = 'QUOTA_RATE_LIMITED'
    else if (error.code === 'TRANSPORT' || error.code === 'TIMEOUT') code = 'QUOTA_UPSTREAM_UNREACHABLE'
    retryAfterMs = error.failure.providerRetryAfterMs
  }
  return Object.assign(new Error(message), { code, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) })
}

/**
 * 服务层交来的调用参数里必须有这个账号的 accessor。
 * @param {string} slot @param {{ accessor?: CredentialAccessor, accountKey?: string }} call
 */
function requireSecret(slot, call) {
  if (call.accessor === undefined) throw Object.assign(new Error('这个 ChatGPT 账号没有保存的登录凭据'), { code: 'QUOTA_AUTH_REQUIRED' })
  return { accessor: call.accessor, accountKey: call.accountKey ?? slot }
}

/**
 * @param {{
 *   fetch?: typeof globalThis.fetch,
 *   codexVersion?: import('./codex-version.js').CodexVersion,
 *   clientVersion?: string,
 *   baseUrl?: string,
 *   issuer?: string,
 *   logger?: { warn: (...args: unknown[]) => void },
 *   now?: () => number,
 *   tokenOptions?: Record<string, unknown>,
 *   loginOptions?: Record<string, unknown>,
 * }} [options]
 *   codexVersion：发 Codex 版本号用的来源（插件入口用 createCodexVersionSource 建，每次请求时现取它的 current()）。
 *   clientVersion：不给 codexVersion 时用的固定版本（缺省是内置底线 CODEX_BASELINE_VERSION；测试用）。
 *   issuer：只认 https://auth.openai.com（测试时可用本机回环地址）。
 *   tokenOptions / loginOptions：测试用（假时钟、立即返回的 sleep 等），原样交给令牌管理与两种登录。
 */
export function createChatgptProvider(options = {}) {
  // 每次调用时才取全局 fetch（测试或宿主可能在之后替换它）。
  const fetch = options.fetch ?? ((/** @type {any} */ input, /** @type {any} */ init) => globalThis.fetch(input, init))
  const codexVersion = options.codexVersion ?? fixedCodexVersion(options.clientVersion ?? CODEX_BASELINE_VERSION)
  /** 此刻生效的 Codex 版本（发请求时才取，不在构造时定死）。 */
  const versionOf = () => codexVersion.current()
  const baseUrl = validateBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL)
  // 认证请求与推理请求带同一个 User-Agent 与 originator：本插件自己的名字，身份前后一致。
  const agent = userAgent()
  const identityOptions = { userAgent: agent, originator: ORIGINATOR, ...(options.issuer === undefined ? {} : { issuer: options.issuer }) }
  const tokens = createTokenManager({
    fetch,
    ...identityOptions,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.tokenOptions ?? {}),
  })
  const catalog = createCatalog({ fetch, baseUrl, clientVersion: versionOf, ...(options.now === undefined ? {} : { now: options.now }) })

  /**
   * 令牌管理交出的那一份 → 请求要的令牌与 chatgpt-account-id（凭据包里的，不是秘密）。账号 id 与令牌出自同一次读存储，
   * 不为它另读一次（另读一次就多一个可能卡住、又不听取消的等待）。
   * @param {{ accessToken: string, accountId?: string }} grant
   */
  function sourceOf(grant) {
    if (typeof grant.accountId !== 'string' || grant.accountId === '') throw new ChatgptAuthError(CHATGPT_AUTH_CODES.NEEDS_LOGIN, '保存的 ChatGPT 凭据读不出账号 id，需要重新登录')
    return { accessToken: grant.accessToken, accountId: grant.accountId }
  }

  /**
   * 一个账号的凭据来源（目录、额度、适配器共用）：get 给当前能用的 access token 与账号 id；refresh 在 401 之后强制换一份。
   * 调用方取消只让自己不再等，进行中的刷新照常跑完、照常写回；读存储有时限（令牌管理的 storageTimeoutMs）。
   * @param {string} accountKey @param {CredentialAccessor} accessor
   * @returns {import('./wire.js').AuthSource}
   */
  function authOf(accountKey, accessor) {
    return {
      async get(call = {}) {
        return sourceOf(await tokens.getAuth(accountKey, accessor, call.signal === undefined ? {} : { signal: call.signal }))
      },
      async refresh(stale, call = {}) {
        return sourceOf(await tokens.refreshAuth(accountKey, stale, accessor, call.signal === undefined ? {} : { signal: call.signal }))
      },
    }
  }

  /** 账号移除或重新登录（新凭据已写入）之后：令牌管理与目录缓存都丢掉。 @param {string} accountKey */
  const forget = (accountKey) => {
    tokens.forget(accountKey)
    catalog.forget(accountKey)
  }

  const loginOptions = () => ({ fetch, ...identityOptions, ...(options.now === undefined ? {} : { now: options.now }), ...(options.loginOptions ?? {}) })

  /**
   * 服务层用的 chatgpt 条目（providers/runtime 原样放进它的供应商表）。
   * @type {import('../runtime/index.js').RuntimeProviderM1}
   */
  const runtime = {
    id: 'chatgpt',
    kind: 'runtime',
    storage: 'secret',
    capabilities: { quota: 'live', models: true, stream: true, steer: false, resume: false },
    // 原生账号只来自面板里的登录：没有缺省目录可发现，也从不读 ~/.codex。
    discoverSlots: async () => [],
    login: {
      // 不需要装任何官方 CLI。
      ready: async () => true,
      methods: LOGIN_METHODS.map((method) => ({ ...method })),
      // extras.expect：重新登录时这个账号原来是谁（登进来的不是同一个人就拒绝，新令牌注销一次后丢掉）。
      start: async (_slot, method, update, extras = {}) => {
        const expect = /** @type {any} */ (extras).expect
        const common = { ...loginOptions(), ...(expect === undefined ? {} : { expect }) }
        if (method === 'codex-browser') return codexBrowserLogin(common, update)
        if (method === 'codex-device') return codexDeviceLogin(common, update)
        throw Object.assign(new Error('ChatGPT 没有这种登录方式：' + String(method)), { code: 'BAD_REQUEST' })
      },
    },
    /**
     * 这个账号是谁（凭据包里的 chatgpt_account_id、chatgpt_user_id、套餐、邮箱；不含任何令牌）。读不出是 null。
     * @param {{ accessor: CredentialAccessor }} call
     */
    identity: async (call) => identityOfBundle(await call.accessor.read()),
    /** 两份身份是不是同一个人（重新登录核对、新登录并进已有账号时用）。 */
    sameAccount: (expected, actual) => sameIdentity(/** @type {any} */ (expected), /** @type {any} */ (actual)),
    /**
     * 移除账号时注销它的 refresh token（断网与 5xx 退避重试，最多 30 秒）。没能确认时给出一句话，由面板如实告诉用户；从不抛错。
     * @param {string | undefined} secret 移除前读出的凭据包
     */
    revoke: async (secret) => {
      const bundle = parseCodexBundle(secret)
      if (bundle === null) return { ok: true }
      const result = await revokeCodexToken({ refreshToken: bundle.refreshToken, fetch, ...identityOptions })
      return result.ok ? { ok: true } : { ok: false, message: result.message + '；可以到 ChatGPT 设置里断开这个应用' }
    },
    quota: async (slot, call) => {
      const { accessor, accountKey } = requireSecret(slot, call)
      try {
        const usage = await fetchQuota({ auth: authOf(accountKey, accessor), fetch, baseUrl, clientVersion: versionOf(), ...(options.now === undefined ? {} : { now: options.now }), ...(call.timeoutMs === undefined ? {} : { timeoutMs: call.timeoutMs }) })
        return { windows: usage.windows, account: usage.plan === undefined ? {} : { plan: usage.plan } }
      } catch (error) {
        throw quotaError(error)
      }
    },
    models: async (slot, call) => {
      const { accessor, accountKey } = requireSecret(slot, call)
      try {
        const rows = await catalog.rows(accountKey, authOf(accountKey, accessor))
        return rows.filter(listable).map((row) => ({ id: row.id, label: row.name, contextWindow: row.contextWindow, ...effortsOf(modelInfo(CHATGPT_PROVIDER, row)) }))
      } catch (error) {
        throw quotaError(error)
      }
    },
    forget,
  }

  return {
    runtime,
    tokens,
    catalog,
    codexVersion,
    authOf,
    forget,
    /** 内存里按账号留着的东西各有多少（只给测试与诊断）。 */
    sizes: () => ({ tokens: tokens.size(), catalog: catalog.size() }),
    /**
     * 一个池的 DSH 路由的适配器（缺省是常规池 forge-chatgpt-codex）。host 是服务层只在进程内给出的那几个方法（选号、账号表、accessor、额度）。
     * onModelsChanged：生效的 Codex 版本换了、按新版本重读的目录与之前不同时调用（插件入口在这里让 DSH 重新列这条路由）。
     * @param {{ host: import('./adapter.js').ChatgptHost, pool?: string, idleTimeoutMs?: number, firstListingWaitMs?: number, route?: string, name?: string, onModelsChanged?: () => void, logger?: { warn: (...args: unknown[]) => void } }} adapterOptions
     */
    createAdapter: (adapterOptions) => createChatgptAdapter({
      tokens, catalog, authOf, fetch, baseUrl, codexVersion,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...adapterOptions,
    }),
  }
}
