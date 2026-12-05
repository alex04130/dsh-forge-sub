// @forge/subscription 的宿主入口（Cordis 函数插件）。只做装配，业务全在 host/service.js。
//
// 导出形态：只能有具名导出 name / inject / Config / apply，不能有 default 导出
// （Loader 先取 exports.default ?? exports，一旦有 default，具名导出全部丢失）。
//
// 依赖全部写成可选：没有 connection 的 profile（headless / sdk / acp）里只是不挂 HTTP 路由，
// 进程内服务 ctx.forgeSubscription 照常提供；必需依赖缺失会让插件永远停在 PENDING。
// DSH 的模型服务（llm）在时，再登记原生接入的模型路由，随插件一起卸载：Grok 的 forge-grok，
// ChatGPT 每个账号池一条（眼下只有常规登录的 forge-chatgpt-codex；SIWC 的 forge-chatgpt-siwc 以后再接）。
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
import { poolOfRoute, poolInfo } from './core/ids.js'
import { openState, resolveStateDir, retireCodexHomeAccounts, retireKimiLoginAccounts } from './store/state.js'

export const name = 'forge-subscription'

/** 登记给 DSH 的 ChatGPT 路由：眼下只有常规登录的池（SIWC 是实验性的，等它的登录与线上格式做完再加）。 */
const CHATGPT_ROUTES = Object.freeze([/** @type {string} */ (poolInfo('chatgpt', 'codex')?.route)])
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
  })
}
