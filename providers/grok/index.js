// providers/grok：Grok 订阅的原生接入，插件其余部分只从这里拿。
//
// 本插件的规则是只走官方 runtime；Grok 是用户批准的唯一例外：设备码登录、令牌刷新、模型目录、额度与模型请求都由插件
// 自己完成，做法照 xAI 开源的 Grok Build（Apache-2.0）以及两份现行开源实现 OpenClaw、Shunt。不运行 grok 二进制。
//
// 一个账号的全部凭据是一段 JSON 字符串（「凭据包」，见 oauth.js），只存在 DSH 凭据库里；本目录从不直接碰存储，
// 每次调用都由服务层交来一个绑定到这个账号那一条的 accessor { read, write }。
//
// createGrokProvider 给出三样共用同一个令牌管理与目录缓存的东西：
//   runtime        服务层用的供应商条目（storage: 'secret'：账号没有目录，凭据就是凭据包）
//   createAdapter  DSH 模型路由 forge-grok 的适配器
//   forget         账号移除或重新登录之后丢掉它在内存里的一切
import { grokDeviceLogin } from './oauth.js'
import { createTokenManager, isGrokAuthError, GROK_AUTH_CODES } from './tokens.js'
import { createCatalog, usableRow } from './catalog.js'
import { GROK_ROUTE, createGrokAdapter, resolvedInfo } from './adapter.js'
import { effortsOf } from '../../core/models.js'
import { DEFAULT_BASE_URL, DEFAULT_CLIENT_VERSION, GrokWireError, userAgent, validateBaseUrl } from './wire.js'

export { grokDeviceLogin, parseBundle, buildBundle } from './oauth.js'
export { createTokenManager, GrokAuthError, GROK_AUTH_CODES, isGrokAuthError } from './tokens.js'
export { GrokWireError, DEFAULT_BASE_URL, DEFAULT_CLIENT_VERSION, validateBaseUrl } from './wire.js'
export { GROK_ROUTE, GROK_ROUTE_NAME, GROK_PROVIDER, RETRY_POLICY } from './adapter.js'
export { FALLBACK_MODELS, parseBilling, parseModelRow } from './catalog.js'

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
  if (isGrokAuthError(error)) {
    code = error.code === GROK_AUTH_CODES.NEEDS_LOGIN ? 'QUOTA_AUTH_REQUIRED' : 'QUOTA_UPSTREAM_UNREACHABLE'
    retryAfterMs = error.retryAfterMs
  } else if (error instanceof GrokWireError) {
    if (error.code === 'AUTH') code = 'QUOTA_AUTH_REQUIRED'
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
  if (call.accessor === undefined) throw Object.assign(new Error('这个 Grok 账号没有保存的登录凭据'), { code: 'QUOTA_AUTH_REQUIRED' })
  return { accessor: call.accessor, accountKey: call.accountKey ?? slot }
}

/**
 * @param {{
 *   fetch?: typeof globalThis.fetch,
 *   clientVersion?: string,
 *   baseUrl?: string,
 *   issuer?: string,
 *   logger?: { warn: (...args: unknown[]) => void },
 *   now?: () => number,
 *   tokenOptions?: Record<string, unknown>,
 *   loginOptions?: Record<string, unknown>,
 * }} [options]
 *   clientVersion：x-grok-client-version 与 User-Agent 里的版本（代理只放行真实发布过、不低于门槛的版本）。
 *   tokenOptions / loginOptions：测试用（假时钟、立即返回的 sleep 等），原样交给令牌管理与设备码登录。
 */
export function createGrokProvider(options = {}) {
  // 每次调用时才取全局 fetch（测试或宿主可能在之后替换它）。
  const fetch = options.fetch ?? ((/** @type {any} */ input, /** @type {any} */ init) => globalThis.fetch(input, init))
  const clientVersion = options.clientVersion ?? DEFAULT_CLIENT_VERSION
  const baseUrl = validateBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL)
  // 认证请求也带 Grok Build 的 User-Agent：同一个客户端，身份前后一致。
  const agent = userAgent(clientVersion)
  const tokens = createTokenManager({
    fetch,
    userAgent: agent,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.issuer === undefined ? {} : { issuer: options.issuer }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.tokenOptions ?? {}),
  })
  const catalog = createCatalog({ tokens, fetch, baseUrl, clientVersion, ...(options.now === undefined ? {} : { now: options.now }) })

  /** @param {string} accountKey */
  const forget = (accountKey) => {
    tokens.forget(accountKey)
    catalog.forget(accountKey)
  }

  /** @type {import('../runtime/index.js').RuntimeProviderM1} */
  const runtime = {
    id: 'grok',
    kind: 'runtime',
    storage: 'secret',
    capabilities: { quota: 'live', models: true, stream: true, steer: false, resume: false },
    // 账号只来自面板里的登录：没有缺省目录可发现，也从不读 ~/.grok。
    discoverSlots: async () => [],
    login: {
      // 不需要装任何官方 CLI。
      ready: async () => true,
      methods: [{ id: 'device', label: '登录' }],
      start: async (_slot, _method, update) => grokDeviceLogin({
        fetch,
        userAgent: agent,
        ...(options.issuer === undefined ? {} : { issuer: options.issuer }),
        ...(options.loginOptions ?? {}),
      }, update),
    },
    quota: async (slot, call) => {
      const { accessor, accountKey } = requireSecret(slot, call)
      try {
        return await catalog.billing(accountKey, accessor)
      } catch (error) {
        throw quotaError(error)
      }
    },
    models: async (slot, call) => {
      const { accessor, accountKey } = requireSecret(slot, call)
      try {
        const rows = await catalog.rows(accountKey, accessor)
        return rows.filter((row) => row.hidden !== true && usableRow(row)).map((row) => ({
          id: row.id, label: row.name, contextWindow: row.contextWindow, ...effortsOf(resolvedInfo(GROK_ROUTE, row)),
          ...(row.maxCompletionTokens === undefined ? {} : { maxOutput: row.maxCompletionTokens }),
        }))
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
    forget,
    /**
     * DSH 路由 forge-grok 的适配器。host 是服务层只在进程内给出的那几个方法（选号、账号表、accessor）。
     * @param {{ host: import('./adapter.js').GrokHost, idleTimeoutMs?: number, route?: string, name?: string }} adapterOptions
     */
    createAdapter: (adapterOptions) => createGrokAdapter({
      tokens, catalog, fetch, baseUrl, clientVersion,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...adapterOptions,
    }),
  }
}
