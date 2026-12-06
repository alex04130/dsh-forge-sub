// @forge/subscription 的宿主入口（Cordis 函数插件）。只做装配，业务全在 host/service.js。
//
// 导出形态：只能有具名导出 name / inject / Config / apply，不能有 default 导出
// （Loader 先取 exports.default ?? exports，一旦有 default，具名导出全部丢失）。
//
// 依赖全部写成可选：没有 connection 的 profile（headless / sdk / acp）里只是不挂 HTTP 路由，
// 进程内服务 ctx.forgeSubscription 照常提供；必需依赖缺失会让插件永远停在 PENDING。
// DSH 的模型服务（llm）在时，再登记原生接入的模型路由，随插件一起卸载：Grok 的 forge-grok，
// ChatGPT 每个账号池一条（眼下只有常规登录的 forge-chatgpt-codex；SIWC 的 forge-chatgpt-siwc 以后再接），
// Kimi 的 key 池一条 forge-kimi（请求由 DSH 自带的 pi 适配器发出，见 providers/kimi/dsh-pi.js；载不到时照样登记，不列模型、写明原因）。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Config as ConfigSchema, DEFAULTS, normalizeConfig } from './host/config.js'
import { API_METHODS, createService } from './host/service.js'
import { registerAssets, registerRoutes } from './host/routes.js'
import { KEY_PROVIDERS } from './providers/key/index.js'
import { createRuntimeProviders } from './providers/runtime/index.js'
import { createGrokProvider, GROK_PROVIDER, GROK_ROUTE } from './providers/grok/index.js'
import { createChatgptProvider, createCodexVersionSource, CHATGPT_PROVIDER } from './providers/chatgpt/index.js'
import { KIMI_ROUTE, createKimiAdapter, kimiCatalog, kimiRouteStatus, kimiStatus } from './providers/kimi/adapter.js'
import { loadDshPi } from './providers/kimi/dsh-pi.js'
import { RETRY_POLICY } from './providers/retry-policy.js'
import { poolOfRoute, poolInfo } from './core/ids.js'
import { openState, resolveStateDir, retireCodexHomeAccounts, retireKimiLoginAccounts } from './store/state.js'

export const name = 'forge-subscription'

/** 登记给 DSH 的 ChatGPT 路由：眼下只有常规登录的池（SIWC 是实验性的，等它的登录与线上格式做完再加）。 */
const CHATGPT_ROUTES = Object.freeze([/** @type {string} */ (poolInfo('chatgpt', 'codex')?.route)])
/** forge-kimi 服务的那一家与池（core/ids 的 POOLS.kimi.key）。 */
const KIMI_POOL = /** @type {{ provider: string, pool: string }} */ (poolOfRoute(KIMI_ROUTE))
export const inject = []
export const Config = ConfigSchema

function packageVersion() {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? null
  } catch {
    return null
  }
}

/**
 * @param {any} ctx
 * @param {unknown} rawConfig
 */
export function apply(ctx, rawConfig) {
  const logger = ctx.logger('forge-subscription')
  // 宿主已经用 Config 校验过；这里再归一一次，保证拿到的是带缺省值的完整对象。
  const normalized = normalizeConfig(rawConfig)
  const config = 'value' in normalized ? normalized.value : { ...DEFAULTS, commands: { ...DEFAULTS.commands } }

  // forge-kimi 的内层：加载时就开始载入 DSH 安装里的 pi 包并自查（不联网，至多 5 秒），不等它。上游请求每次现取 globalThis.fetch。
  // loadDshPi 本身不抛；这里再接一层，免得它成为未处理的 rejection（同 ready）。
  const kimiInner = loadDshPi({ fetch: () => globalThis.fetch, logger }).catch((error) => ({ ok: /** @type {const} */ (false), reason: '载入出错（' + String(error?.message ?? error) + '）' }))
  /** 载入的结果（还没出来是 null）：describe() 的告警同步读它。 @type {import('./types/kimi-route.js').KimiInnerState | null} */
  let kimiState = null
  void kimiInner.then((state) => { kimiState = state })
  /** forge-kimi 此刻登记着（撤掉之后不再为它发通知）。 */
  let kimiRegistered = false
  /** 载入的结果只记一行日志（llm 服务换代、路由重新登记时不再记）。 */
  let kimiLogged = false

  // Grok 的令牌管理与目录缓存只有一份：服务层（登录、额度、面板的模型目录）与模型路由共用。
  const grok = createGrokProvider({ clientVersion: config.grokClientVersion, baseUrl: config.grokBaseUrl, logger, fetch: (...args) => globalThis.fetch(...args) })
  // ChatGPT 请求里发的 Codex 版本号：配置里写了就固定用它；否则跟着 Codex 的正式发布走（后台查 npm 上 @openai/codex 的 latest，
  // 启动后稍等一会儿查第一次，之后最多一天一次），查到之前、查不到时用内置底线。每次请求时现取，从不等这个查询。
  const codexVersion = createCodexVersionSource({
    pinned: config.codexClientVersion === '' ? undefined : config.codexClientVersion,
    logger,
    fetch: (...args) => globalThis.fetch(...args),
  })
  ctx.effect(() => {
    codexVersion.start()
    return () => codexVersion.dispose()
  }, 'forge-subscription: codex version lookup')
  // ChatGPT 同样只有一份令牌管理与目录缓存：服务层与它每个池的路由共用。
  const chatgpt = createChatgptProvider({ codexVersion, baseUrl: config.chatgptBaseUrl, logger, fetch: (...args) => globalThis.fetch(...args) })
  /** 已经登记了的 ChatGPT 路由（每个池一条）。 @type {Set<string>} */
  const chatgptRoutes = new Set()
  /** 账号或模型设置变了就让 DSH 重新列这一家路由的模型（目录取决于启用了哪些账号、哪些模型、池里当前是谁）。 @param {string} provider */
  const onAccountsChanged = (provider) => {
    if (ctx.get('llm') === undefined) return
    if (provider === GROK_PROVIDER) ctx.emit('llm/models-updated', GROK_ROUTE)
    if (provider === CHATGPT_PROVIDER) for (const route of chatgptRoutes) ctx.emit('llm/models-updated', route)
    if (provider === KIMI_POOL.provider && kimiRegistered) ctx.emit('llm/models-updated', KIMI_ROUTE)
  }

  /** 服务就绪前的调用一律等它；打开状态失败时每次调用都如实失败，不假装有数据。 */
  const stateDir = resolveStateDir({ stateDir: config.stateDir })
  // 面板登录时为每个新账号建目录的地方：各家官方工具把自己的登录状态存在里面，由它们自己管理。
  const accountsDir = join(stateDir, 'accounts')
  const ready = openState({ stateDir }).then(async (state) => {
    for (const warning of state.warnings()) logger.warn('forge-subscription: ' + warning)
    // 经官方 codex 登录的 ChatGPT 旧账号（不在任何池里）已经退役：以前留下的记录在这里拿掉，有事可做时记一行日志。
    // 失败也不拦着服务起来（记录还在，下次加载再做）。
    try {
      const retired = await retireCodexHomeAccounts(state, { accountsDir })
      if (retired !== null) {
        const parts = [
          ...(retired.accounts > 0 ? ['拿掉 ' + retired.accounts + ' 个账号及其读数、冷却与会话游标'] : []),
          ...(retired.directories > 0 ? ['删掉插件为它们建的目录 ' + retired.directories + ' 个'] : []),
          ...(retired.tombstones > 0 ? ['清掉移除记录 ' + retired.tombstones + ' 条'] : []),
        ]
        const failed = retired.failed.length > 0 ? '；有 ' + retired.failed.length + ' 个目录没删掉：' + retired.failed.join('；') : ''
        ;(typeof logger.info === 'function' ? logger.info : logger.warn).call(logger, 'forge-subscription: 经官方 codex 登录的 ChatGPT 旧账号已退役：' + parts.join('，') + failed)
      }
    } catch (error) {
      logger.warn('forge-subscription: 去掉经官方 codex 登录的 ChatGPT 旧账号时失败（下次加载再试）', error)
    }
    // Kimi 只用 API key：以前经官方 Kimi Code CLI 登录的 Kimi 账号和 accounts/kimi/ 下留下的目录在这里清掉，有事可做时记一行日志
    // （有没删掉的记成告警）。失败也不拦着服务起来（记录、目录还在，下次加载再试）。
    try {
      const retired = await retireKimiLoginAccounts(state, { accountsDir })
      if (retired !== null) {
        const parts = [
          ...(retired.accounts > 0 ? ['拿掉 ' + retired.accounts + ' 个账号及其读数、冷却与会话游标'] : []),
          ...(retired.directories > 0 ? ['删掉 accounts/kimi/ 下的目录 ' + retired.directories + ' 个'] : []),
          ...(retired.tombstones > 0 ? ['清掉移除记录 ' + retired.tombstones + ' 条'] : []),
        ]
        const failed = retired.failed.length > 0 ? ['有 ' + retired.failed.length + ' 个没删掉（下次加载再删）：' + retired.failed.join('；')] : []
        const level = failed.length > 0 || typeof logger.info !== 'function' ? logger.warn : logger.info
        level.call(logger, 'forge-subscription: Kimi 只用 API key，清理以前经官方 Kimi Code CLI 登录留下的账号与目录：' + [...(parts.length > 0 ? [parts.join('，')] : []), ...failed].join('；'))
      }
    } catch (error) {
      logger.warn('forge-subscription: 清理经官方 Kimi Code CLI 登录的 Kimi 账号时失败（下次加载再试）', error)
    }
    return createService({
      state,
      keyProviders: KEY_PROVIDERS,
      // 官方 runtime 的子进程在状态目录下的一个空目录里起，免得它把别的目录当成项目。
      runtimeProviders: createRuntimeProviders({ commands: config.commands, workDir: join(stateDir, 'runtime-cwd'), grok: grok.runtime, chatgpt: chatgpt.runtime }),
      credentials: () => ctx.get('credentials'),
      accountsDir,
      // 宿主的伪终端（只有 Claude 的长期 token 登录要用）；这个 profile 没有就不提供那种登录方式。
      spawnTerminal: () => {
        const subprocess = ctx.get('subprocess')
        return typeof subprocess?.spawnTerminal === 'function' ? (spec) => subprocess.spawnTerminal(spec) : undefined
      },
      llm: () => ctx.get('llm'),
      fetch: (...args) => globalThis.fetch(...args),
      logger,
      config,
      version: packageVersion(),
      onAccountsChanged,
      // models()（GET /models）里 Kimi 一栏的目录由 forge-kimi 的内层给（不可用时写原因）；describe() 的告警带上 forge-kimi 的状态（载入中、不可用、自查告警、内层的拒绝计数）。
      kimiCatalog: async () => kimiCatalog(await kimiInner),
      kimiStatus: () => kimiStatus(kimiState),
      // 盘点里 kimi 一家的 routeStatus：面板在 Kimi 页写「forge-kimi 不可用：<原因>」（载入中不算出错）。
      kimiRoute: () => kimiRouteStatus(kimiState),
      // 本模块登记给 DSH 的路由（下面 inject(['llm']) 里那三处）：启停在它们上面照办，models() 每家的 enforcedOn 照这个写。
      ownRoutes: Object.freeze([GROK_ROUTE, ...CHATGPT_ROUTES, KIMI_ROUTE]),
    })
  })
  // 打开失败不能变成未处理的 rejection（那会让整个进程退出）；失败原因留给每次调用时抛出。
  ready.catch((error) => logger.warn('forge-subscription: 打开状态目录失败', error))

  /** 进程内服务的外壳：一个普通对象，每个方法都先等就绪（因此全部是异步的）。 */
  const api = Object.freeze(Object.fromEntries(API_METHODS.map((method) => [method, async (...args) => (await ready).api[method](...args)])))

  /**
   * 模型路由要的那几个方法（只在进程内）：同样先等服务就绪。Grok 与 ChatGPT 的路由共用；ChatGPT 的另带账号池。
   * @type {import('./providers/grok/adapter.js').GrokHost & import('./providers/chatgpt/adapter.js').ChatgptHost}
   */
  const nativeHost = Object.freeze({
    accounts: async (provider, pool) => (await ready).native.accounts(provider, pool),
    accessor: async (provider, accountId) => (await ready).native.accessor(provider, accountId),
    usableModels: async (provider, models, pool) => (await ready).native.usableModels(provider, models, pool),
    acquire: async (request) => (await ready).native.acquire(request),
    failBeforeOutput: async (bindingId, error) => (await ready).native.failBeforeOutput(bindingId, error),
    failAfterOutput: async (bindingId, error) => (await ready).native.failAfterOutput(bindingId, error),
    commit: async (bindingId) => (await ready).native.commit(bindingId),
    release: async (bindingId) => (await ready).native.release(bindingId),
    cooldowns: async () => (await ready).native.cooldowns(),
    reportAuthLost: async (provider, accountId, message) => (await ready).native.reportAuthLost(provider, accountId, message),
    reportQuota: async (provider, accountId, quota) => (await ready).native.reportQuota(provider, accountId, quota),
  })

  /** Kimi 的 key 池（服务的 keyPools.kimi）：先等服务就绪。 */
  const kimiPool = async () => {
    const pool = (await ready).keyPools[KIMI_POOL.provider]
    if (pool === undefined) throw new Error('Kimi 的 key 池不可用')
    return pool
  }
  /**
   * forge-kimi 的路由要的 key 池（types/state.d.ts 的 KeyPool，只在进程内）：每个方法先等服务就绪，再转给 keyPools.kimi（同 nativeHost）。
   * @type {import('./types/state.js').KeyPool}
   */
  const keyPoolHost = Object.freeze({
    accounts: async () => (await kimiPool()).accounts(),
    usableModels: async (models) => (await kimiPool()).usableModels(models),
    acquire: async (req) => (await kimiPool()).acquire(req),
    resolveKey: async (accountId) => (await kimiPool()).resolveKey(accountId),
    failBeforeOutput: async (bindingId, f) => (await kimiPool()).failBeforeOutput(bindingId, f),
    failAfterOutput: async (bindingId, f) => (await kimiPool()).failAfterOutput(bindingId, f),
    commit: async (bindingId) => (await kimiPool()).commit(bindingId),
    release: async (bindingId) => (await kimiPool()).release(bindingId),
    reportAuthLost: async (accountId, message) => (await kimiPool()).reportAuthLost(accountId, message),
  })

  /** 只给面板路由用的方法（不进 ctx.forgeSubscription）：同样先等服务就绪。 */
  const panel = Object.freeze({ switches: async () => (await ready).panel.switches() })

  ctx.effect(() => () => ready.then((service) => service.close(), () => {}), 'forge-subscription: flush state')

  ctx.provide('forgeSubscription', api)
  ctx.inject(['connection'], (scoped) => { registerRoutes(scoped, api, panel); registerAssets(scoped, fileURLToPath(new URL('./client/assets/', import.meta.url))) })
  ctx.inject(['llm'], (scoped) => {
    const adapter = grok.createAdapter({ host: nativeHost })
    scoped.effect(() => () => adapter.dispose(), 'forge-subscription: dispose grok adapter')
    scoped.llm.registerAdapter([GROK_ROUTE], adapter)
    // ChatGPT：每个池一个适配器实例、一条路由，一个池的请求在构造上就落不到别的池的账号上，replayState 也不会交错。
    for (const route of CHATGPT_ROUTES) {
      const pool = /** @type {{ pool: string }} */ (poolOfRoute(route)).pool
      // Codex 版本号换了、按新版本重读的目录与之前不同：让 DSH 重新列这条路由（路由已经撤掉就不发）。
      const onModelsChanged = () => { if (chatgptRoutes.has(route) && ctx.get('llm') !== undefined) ctx.emit('llm/models-updated', route) }
      const routed = chatgpt.createAdapter({ host: nativeHost, pool, logger, onModelsChanged })
      scoped.effect(() => {
        chatgptRoutes.add(route)
        return () => { chatgptRoutes.delete(route); routed.dispose() }
      }, 'forge-subscription: dispose chatgpt adapter ' + route)
      scoped.llm.registerAdapter([route], routed)
    }
    // Kimi 的 key 池一条：同步登记（同 Grok），不等内层载好——内层是加载时开始的那个 promise，列模型、发请求时才等它。
    // 载不到或自查不过时照样登记：不列模型，stream 与 resolveModel 抛 NO_ADAPTER 写明原因（主人：「查不到就是查不到」）。
    const kimi = createKimiAdapter({ pool: keyPoolHost, inner: () => kimiInner, retryPolicy: RETRY_POLICY, now: Date.now, logger })
    scoped.effect(() => {
      kimiRegistered = true
      return () => { kimiRegistered = false; kimi.dispose() }
    }, 'forge-subscription: dispose kimi adapter')
    scoped.llm.registerAdapter([KIMI_ROUTE], kimi)
    if (!kimiLogged) {
      kimiLogged = true
      // 结果出来后记一行：不可用写原因，有告警写告警。
      kimiInner.then((state) => {
        if (!state.ok) logger.warn('forge-subscription: ' + kimiStatus(state))
        else for (const warning of state.warnings) logger.warn('forge-subscription: ' + warning)
      }).catch(() => { /* 日志失败不影响别的 */ })
    }
  })
}
