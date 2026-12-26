// @forge/subscription 的宿主入口（Cordis 函数插件）。只做装配，业务全在 host/service.js。
//
// 导出形态：只能有具名导出 name / inject / Config / apply，不能有 default 导出
// （Loader 先取 exports.default ?? exports，一旦有 default，具名导出全部丢失）。
//
// 依赖全部写成可选：没有 connection 的 profile（headless / sdk / acp）里只是不挂 HTTP 路由，
// 进程内服务 ctx.forgeSubscription 照常提供；必需依赖缺失会让插件永远停在 PENDING。
// DSH 的模型服务（llm）在时，再登记原生接入的模型路由，随插件一起卸载：Grok 的 forge-grok，
// ChatGPT 每个账号池一条（眼下只有常规登录的 forge-chatgpt-codex；SIWC 的 forge-chatgpt-siwc 以后再接），
// key 池各一条：Kimi 的 forge-kimi、OpenCode Go 的 forge-opencode（请求由 DSH 自带的 pi 适配器发出，见 providers/kimi/dsh-pi.js；载不到时照样登记，不列模型、写明原因）。
// 订阅桥（bridge.claude.enabled，缺省关）开着时再登记 forge-claude（bridge/adapter.js；claude-bridge 方案 B11、G24、G34、G38）：
// 关着时这条路由在运行时什么都没有——不登记、不载 SDK、不起清扫、不置顶、不读写任何 Claude 账号目录。
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Config as ConfigSchema, DEFAULTS, normalizeConfig } from './host/config.js'
import { SEAM_METHODS } from './host/seam.js'
import { API_METHODS, SETTINGS_ROUTES, createService } from './host/service.js'
import { createUsage } from './host/usage.js'
import { localModelsOf } from './core/model-settings.js'
import { modelPrompt, withModelSettings } from './providers/model-settings.js'
import { registerAssets, registerRoutes } from './host/routes.js'
import { KEY_PROVIDERS } from './providers/key/index.js'
import { createRuntimeProviders } from './providers/runtime/index.js'
import { createGrokProvider, GROK_PROVIDER, GROK_ROUTE } from './providers/grok/index.js'
import { createChatgptProvider, createCodexVersionSource, CHATGPT_PROVIDER } from './providers/chatgpt/index.js'
import { windowGuessed } from './providers/chatgpt/adapter.js'
import { createKeyRouteAdapter, createKimiAdapter, createKimiLocals, keyRouteState, keyRouteWarning, kimiCatalog } from './providers/kimi/adapter.js'
import { loadDshPi } from './providers/kimi/dsh-pi.js'
import { KIMI_FAMILY } from './providers/kimi/family.js'
import { OPENCODE_FAMILY } from './providers/opencode/family.js'
import { createOpencodeCatalog } from './providers/opencode/catalog.js'
import { RETRY_POLICY } from './providers/retry-policy.js'
import { poolOfRoute, poolInfo } from './core/ids.js'
import { openState, resolveStateDir, retireCodexHomeAccounts, retireKimiLoginAccounts } from './store/state.js'
import { BridgeAdapter, CLAUDE_PROVIDER, CLAUDE_ROUTE } from './bridge/adapter.js'
import { BridgeRegistry } from './bridge/registry.js'
import { ClaudeDriver, EFFORTS as CLAUDE_EFFORTS, manifestsOffWarning } from './bridge/drivers/claude.js'
import { newInstanceId, staleAfterMs, startStaleSweeper } from './bridge/drivers/claude-files.js'
import { MCP_TIMEOUT_MARGIN_MS } from './bridge/drivers/claude-mcp.js'
import { createOrphanGuard } from './bridge/orphan-guard.js'

export const name = 'forge-subscription'

/** 登记给 DSH 的 ChatGPT 路由：眼下只有常规登录的池（SIWC 是实验性的，等它的登录与线上格式做完再加）。 */
const CHATGPT_ROUTES = Object.freeze([/** @type {string} */ (poolInfo('chatgpt', 'codex')?.route)])
export const inject = []
export const Config = ConfigSchema

/**
 * 桥的 SDK 加载器（G24 的注入口）：只在 bridge.claude.enabled 开着、第一次要用时按需载入。路径不写成字面的 import：
 * 那个文件不进 tsc 的程序（见它的文件头），测试也从不载入它（守门：起插件入口时开着桥就要交假的 loadClaudeSdk）。
 */
const CLAUDE_SDK_LOADER = new URL('./bridge/drivers/claude-sdk-load.js', import.meta.url)
/** forge-claude 回收时限的上限：node 计时器放得下的最大值（2^31-1 毫秒），MCP 的时限还要在挂起时限上再加 10 分钟。 */
const MAX_RECLAIM_MS = 2 ** 31 - 1 - MCP_TIMEOUT_MARGIN_MS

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
 * @param {{ loadClaudeSdk?: () => Promise<import('./types/claude-sdk.js').ClaudeSdk>, loadBridgeSdk?: () => Promise<import('./types/claude-sdk.js').ClaudeSdk> }} [testDeps]
 *   只给测试（DSH 只交前两个参数）：loadClaudeSdk 顶替桥与盘点载入官方 SDK 的那一份；loadBridgeSdk 只顶替桥的那一份（给了就先用它），
 *   测试据此分得清载入的是桥还是盘点。
 */
export function apply(ctx, rawConfig, testDeps = {}) {
  const logger = ctx.logger('forge-subscription')
  // 宿主已经用 Config 校验过；这里再归一一次，保证拿到的是带缺省值的完整对象。
  const normalized = normalizeConfig(rawConfig)
  const config = 'value' in normalized ? normalized.value : { ...DEFAULTS, commands: { ...DEFAULTS.commands } }
  /** 订阅桥开没开：加载时定下（改配置会重载插件）。 */
  const bridgeOn = config.bridge.claude.enabled === true

  // key 池路由的内层（forge-kimi、forge-opencode，一家一个，互不拖累）：加载时就开始载入 DSH 安装里的 pi 包并自查（不联网，至多 5 秒），
  // 不等它。上游请求每次现取 globalThis.fetch。loadDshPi 本身不抛；这里再接一层，免得它成为未处理的 rejection（同 ready）。
  /**
   * 一家的此刻：state 是载入的结果（还没出来是 null，describe() 的告警同步读它）；registered 是路由此刻登记着（撤掉之后不再为它发通知）；
   * logged 是载入的结果记过日志了（只记一次：llm 服务换代、路由重新登记时不再记）。
   * @param {import('./types/kimi-route.js').KeyRouteFamily} family
   */
  const openKeyRoute = (family) => {
    const inner = loadDshPi({ fetch: () => globalThis.fetch, logger, family }).catch((error) => ({ ok: /** @type {const} */ (false), reason: '载入出错（' + String(error?.message ?? error) + '）' }))
    const entry = { family, inner, state: /** @type {import('./types/kimi-route.js').KimiInnerState | null} */ (null), registered: false, logged: false }
    void inner.then((state) => { entry.state = state })
    return entry
  }
  const kimiRoute = openKeyRoute(KIMI_FAMILY)
  const opencodeRoute = openKeyRoute(OPENCODE_FAMILY)
  const keyRoutes = [kimiRoute, opencodeRoute]
  /** 这条路由登记着就让 DSH 重新列它的模型。 @param {typeof kimiRoute} entry */
  const keyRouteChanged = (entry) => { if (entry.registered && ctx.get('llm') !== undefined) ctx.emit('llm/models-updated', entry.family.route) }
  /** 此刻的设置文件（模型参数、映射、人加的模型）：状态打开之后才有，每次现读。 @type {() => import('./core/model-settings.js').SettingsLike | null} */
  let settingsNow = () => null
  /** 人加的模型。 @param {string} provider */
  const localsOf = (provider) => localModelsOf(settingsNow() ?? {}, provider)
  const opencodeCatalog = createOpencodeCatalog({
    inner: () => opencodeRoute.inner,
    fetch: (...args) => globalThis.fetch(...args),
    locals: () => localsOf(OPENCODE_FAMILY.provider),
    onChange: () => keyRouteChanged(opencodeRoute),
    logger,
  })
  ctx.effect(() => () => opencodeCatalog.dispose(), 'forge-subscription: opencode catalog')
  const kimiLocals = createKimiLocals({ inner: () => kimiRoute.inner, locals: () => localsOf(KIMI_FAMILY.provider) })
  /** 人加、删了模型：先换掉内层的模型表，变了再请 DSH 重列一次。 @param {typeof kimiRoute} entry */
  const syncLocals = (entry) => {
    void (entry === kimiRoute ? kimiLocals : opencodeCatalog).settingsChanged().then((changed) => { if (changed) keyRouteChanged(entry) }).catch(() => { /* 用到那个模型之前还会再换一次（ensure） */ })
  }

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
    for (const entry of keyRoutes) {
      if (provider !== entry.family.provider) continue
      keyRouteChanged(entry)
      syncLocals(entry)
    }
    if (provider === CLAUDE_PROVIDER && claudeRegistered) ctx.emit('llm/models-updated', CLAUDE_ROUTE)
  }
  /** forge-claude 此刻登记着（只在桥开着时会是 true）。 */
  let claudeRegistered = false
  /** 桥此刻的会话表：forge-claude 登记着时才有（每次登记一份，收尾时 closeAll 之后就不再用）。 @type {BridgeRegistry | null} */
  let registry = null

  /** 服务就绪前的调用一律等它；打开状态失败时每次调用都如实失败，不假装有数据。 */
  const stateDir = resolveStateDir({ stateDir: config.stateDir })
  // 面板登录时为每个新账号建目录的地方：各家官方工具把自己的登录状态存在里面，由它们自己管理。
  const accountsDir = join(stateDir, 'accounts')
  // 官方 runtime 子进程（盘点、登录与 forge-claude 的 CLI）的工作目录：状态目录下的一个空目录。
  const runtimeCwd = join(stateDir, 'runtime-cwd')
  // 用量统计：从 DSH 的 llm/stream 记，所有路由都算；和服务就不就绪无关，记不成也不影响模型调用（host/usage.js）。
  const usage = createUsage({ file: join(stateDir, 'usage.json'), logger })
  ctx.effect(() => () => usage.flush(), 'forge-subscription: flush usage')
  ctx.on('llm/stream', (/** @type {any} */ options, /** @type {() => AsyncIterable<any>} */ next) => usage.watch(options, next()))
  /** DSH 的系统提示词服务在不在：在才有初始提示词可设。 */
  let promptRegistered = false
  const ready = openState({ stateDir }).then(async (state) => {
    settingsNow = () => state.settings.get()
    for (const entry of keyRoutes) syncLocals(entry)
    for (const warning of state.warnings()) logger.warn('forge-subscription: ' + warning)
    // forge-claude 起 CLI 时不建工作目录，盘点只在读数时才建：第一个请求可能早于任何一次读数，桥开着就在就绪之前建好。建不了只告警（只写错误码）。
    if (bridgeOn) {
      await mkdir(runtimeCwd, { recursive: true }).catch((error) => logger.warn('forge-subscription: 建不了 forge-claude 的工作目录（' + String(error?.code ?? 'UNKNOWN') + '）'))
    }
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
      runtimeProviders: createRuntimeProviders({
        commands: config.commands, workDir: runtimeCwd, grok: grok.runtime, chatgpt: chatgpt.runtime,
        ...(testDeps.loadClaudeSdk === undefined ? {} : { loadClaudeSdk: testDeps.loadClaudeSdk }),
      }),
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
      // 有自己 key 池路由的两家。catalog：models()（GET /models）里这一栏的目录（不可用时写原因）；status：describe() 的告警（载入中、不可用、
      // 自查告警、内层的拒绝计数）；state：盘点里这一家的 routeStatus，面板写「forge-kimi 不可用：<原因>」（载入中不算出错）。
      // modelIds：手上此刻的模型目录（同步，从不联网；载入中、不可用是 null），盘点照它算 OpenCode 的额度归到哪几个小人名下。
      keyRoutes: Object.freeze({
        kimi: { route: KIMI_FAMILY.route, catalog: async () => kimiCatalog(await kimiRoute.inner), status: () => keyRouteWarning(KIMI_FAMILY, kimiRoute.state), state: () => keyRouteState(KIMI_FAMILY, kimiRoute.state) },
        opencode: { route: OPENCODE_FAMILY.route, catalog: () => opencodeCatalog.models(), status: () => keyRouteWarning(OPENCODE_FAMILY, opencodeRoute.state), state: () => keyRouteState(OPENCODE_FAMILY, opencodeRoute.state),
          modelIds: () => (opencodeRoute.state?.ok === true ? opencodeCatalog.current(opencodeRoute.state.inner) : null) },
      }),
      // 本模块登记给 DSH 的路由（下面 inject(['llm']) 里那三处）：启停在它们上面照办，models() 每家的 enforcedOn 照这个写。
      ownRoutes: Object.freeze([GROK_ROUTE, ...CHATGPT_ROUTES, ...keyRoutes.map((entry) => entry.family.route), ...(bridgeOn ? [CLAUDE_ROUTE] : [])]),
      usage,
      recordEvents: true,
      promptSupported: () => promptRegistered,
      // 桥：开没开（关着时服务不为 claude 置顶、不因额度事件写读数）与此刻表（面板的 servingSessions）。
      bridgeClaudeEnabled: () => bridgeOn,
      servingSessions: () => (registry === null ? [] : registry.rows()),
      // C1：此刻表带上孤儿防护的状态（只在桥开着时有）。
      ...(bridgeOn ? { orphanGuard: () => bridge?.orphanGuard() ?? { state: 'idle' } } : {}),
      // G24：forge-claude 载不到 SDK 时，盘点里 claude 一家的 routeStatus 与 describe() 的告警写明原因（同 forge-kimi）；桥关着没有这两样。
      ...(bridgeOn ? { claudeRoute: () => bridge?.routeStatus(), claudeStatus: () => bridge?.status() ?? null } : {}),
    })
  })
  // 打开失败不能变成未处理的 rejection（那会让整个进程退出）；失败原因留给每次调用时抛出。
  ready.catch((error) => logger.warn('forge-subscription: 打开状态目录失败', error))

  /** 进程内服务的外壳：一个普通对象，每个方法都先等就绪（因此全部是异步的）。 */
  const api = Object.freeze(Object.fromEntries(API_METHODS.map((method) => [method, async (...args) => (await ready).api[method](...args)])))
  /**
   * 交给别的插件的那一份（ctx.forgeSubscription）：上面的方法，加给 Forge 的接缝（host/seam.js、types/seam.d.ts）。两边同名的以接缝的为准：
   * 不带邮箱与引用名，models() 是一行一个模型的数组。HTTP 路由用的仍是上面那份 api，形状不变。
   */
  const service = Object.freeze({ ...api, ...Object.fromEntries(SEAM_METHODS.map((method) => [method, async (...args) => (await ready).seam[method](...args)])) })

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

  /**
   * 一家的路由要的 key 池（types/state.d.ts 的 KeyPool，只在进程内）：每个方法先等服务就绪，再转给服务的 keyPools[家]（同 nativeHost）。
   * @param {import('./types/kimi-route.js').KeyRouteFamily} family @returns {import('./types/state.js').KeyPool}
   */
  const keyPoolHost = (family) => {
    const opened = async () => {
      const pool = (await ready).keyPools[family.provider]
      if (pool === undefined) throw new Error(family.name + ' 的 key 池不可用')
      return pool
    }
    return Object.freeze({
      accounts: async () => (await opened()).accounts(),
      usableModels: async (models) => (await opened()).usableModels(models),
      acquire: async (req) => (await opened()).acquire(req),
      resolveKey: async (accountId) => (await opened()).resolveKey(accountId),
      failBeforeOutput: async (bindingId, f) => (await opened()).failBeforeOutput(bindingId, f),
      failAfterOutput: async (bindingId, f) => (await opened()).failAfterOutput(bindingId, f),
      commit: async (bindingId) => (await opened()).commit(bindingId),
      release: async (bindingId) => (await opened()).release(bindingId),
      reportAuthLost: async (accountId, message) => (await opened()).reportAuthLost(accountId, message),
    })
  }

  /** 只给面板路由用的方法（不进 ctx.forgeSubscription）：同样先等服务就绪。 */
  const panel = Object.freeze({
    switches: async () => (await ready).panel.switches(),
    servingSessions: async () => (await ready).panel.servingSessions(),
    setModelSettings: async (body) => (await ready).panel.setModelSettings(body),
    setModelMapping: async (body) => (await ready).panel.setModelMapping(body),
    setCustomModel: async (body) => (await ready).panel.setCustomModel(body),
    setAutoSwitchAll: async (body) => (await ready).panel.setAutoSwitchAll(body),
    usage: async (query) => (await ready).panel.usage(query),
  })

  /** 桥开着时：驱动（SDK 只载一次，插件重载才重来）与建一份适配器、会话表的办法（在 inject(['llm']) 里用）。 */
  const bridge = bridgeOn ? createBridge() : null
  function createBridge() {
    // 回收时限进计时器（会话表的回收、CLI 的 MCP 时限是挂起时限再加 10 分钟）：node 的计时器放不下 2^31-1 毫秒以上（会当成 1 毫秒），
    // 配得更大（当「永不回收」用）的按放得下的最大值算并告警，不让加载失败（配置校验不设上限：拒掉会让整个插件按缺省配置起来）。
    /** @param {'idleMs' | 'suspendMs'} key */
    const reclaimMs = (key) => {
      const value = config.bridge.claude[key]
      if (value <= MAX_RECLAIM_MS) return value
      logger.warn('forge-subscription: bridge.claude.' + key + ' 超过计时器能放下的时限，按 ' + MAX_RECLAIM_MS + ' 毫秒算')
      return MAX_RECLAIM_MS
    }
    const idleMs = reclaimMs('idleMs')
    const suspendMs = reclaimMs('suspendMs')
    const staleMs = staleAfterMs(suspendMs, idleMs)
    // 实例 id 带进程号与本实例的陈旧时限：别的 DSH 进程清扫共用的账号目录时，主人还活着就不删，死了按两边较长的时限算（G17）。
    const instanceId = newInstanceId({ pid: process.pid, staleMs, nonce: randomUUID() })
    const claudePool = async () => (await ready).runtimePools.claude
    const loadSdk = testDeps.loadBridgeSdk ?? testDeps.loadClaudeSdk ?? (async () => (await import(CLAUDE_SDK_LOADER.href)).loadClaudeSdk())
    // 孤儿防护（C1，方案第 10 节）：DSH 没来得及收尾就死了时收掉它起的 CLI。这里只建对象，看守进程在第一次起 CLI 之前才起（加载时什么都不起）。
    const orphanGuard = createOrphanGuard({ logger })
    // 体面收尾（SIGTERM、插件重载）：告诉看守进程宽限 2 s，等 CLI 自己退，到点还在的才杀。关原生的逻辑照旧在会话表的 closeAll。
    ctx.effect(() => () => orphanGuard.shutdown(), 'forge-subscription: forge-claude orphan guard')
    const driver = new ClaudeDriver({
      loadSdk,
      resolveToken: async (accountId) => (await claudePool()).resolveToken(accountId),
      instanceId,
      runtimeCwd,
      suspendMs,
      orphanGuard,
    })
    // G24：加载时就开始载入并自查 SDK（同 forge-kimi 载 pi 包；只在桥开着时），结果记下给盘点与 describe()。驱动记住成败，列模型、发请求时不再重载。
    /** @type {{ ok: true } | { ok: false, reason: string } | null} */
    let sdkState = null
    void driver.ready().then(() => { sdkState = { ok: true } }, (error) => {
      sdkState = { ok: false, reason: String(error?.message ?? error).replace(/^forge-claude 用不了：/, '') }
      logger.warn('forge-subscription: forge-claude 不可用：' + sdkState.reason)
    })
    // 陈旧会话目录的清扫（G17）：服务就绪之后才知道槽目录；插件收尾时停掉。
    ctx.effect(() => {
      let stopped = false
      /** @type {{ stop: () => void } | null} */
      let sweeper = null
      ready.then((service) => {
        if (stopped) return
        sweeper = startStaleSweeper({
          configDirs: () => service.bridge.configDirs(),
          instanceId,
          staleMs,
          onError: (_dir, error) => logger.warn('forge-subscription: forge-claude 清扫陈旧会话目录时出错', error),
        })
      }, () => {})
      return () => { stopped = true; sweeper?.stop() }
    }, 'forge-subscription: forge-claude sweep')
    // DSH 的会话事件（E5：插件根收得到）：会话没了关它的原生；委派类嵌套调用与换路由交给会话表。
    ctx.effect(() => ctx.on('session/disposed', (/** @type {any} */ session) => {
      if (registry !== null && typeof session?.id === 'string') registry.sessionDisposed(session.id)
    }), 'forge-subscription: forge-claude session/disposed')
    ctx.effect(() => ctx.on('session/event', (/** @type {any} */ session, /** @type {any} */ event) => {
      if (registry !== null && typeof session?.id === 'string' && event !== null && typeof event === 'object') registry.sessionEvent(session.id, event)
    }), 'forge-subscription: forge-claude session/event')
    /** G23：可选的 workingDirectory、agents（不声明依赖，用时现取）；读法见 BridgeAdapterOptions，眼下不交给驱动。 @param {string} sessionId */
    const sessionDirectory = (sessionId) => {
      const agents = ctx.get('agents')
      const session = agents?.currentInitiator?.()?.session ?? agents?.get?.(sessionId)
      const dir = session === undefined || session === null ? undefined : ctx.get('workingDirectory')?.get?.(session)
      return typeof dir === 'string' ? dir : null
    }
    /** 一份会话表与适配器（每次 llm 服务就位登记一次）。 */
    const open = () => {
      const table = new BridgeRegistry({
        softCap: config.bridge.claude.softCap,
        hardCap: config.bridge.claude.hardCap,
        idleMs,
        suspendMs,
        delegatingTools: config.bridge.delegatingTools,
        stallMs: config.bridge.stallMs,
        cleanupStepMs: config.bridge.cleanupStepMs,
        logger,
      })
      const adapter = new BridgeAdapter({
        route: CLAUDE_ROUTE,
        provider: CLAUDE_PROVIDER,
        driver,
        registry: table,
        pool: claudePool,
        autoSwitch: async () => (await ready).bridge.autoSwitch(),
        catalog: async () => (await ready).bridge.catalog(),
        efforts: CLAUDE_EFFORTS,
        contextWindow: config.bridge.claude.contextWindow,
        contextWindows: config.bridge.claude.contextWindows,
        stallMs: config.bridge.stallMs,
        cleanupStepMs: config.bridge.cleanupStepMs,
        logger,
        sessionDirectory,
      })
      return { table, adapter }
    }
    /** 盘点里 claude 一家的 routeStatus（契约 §1，形状同 kimiRouteStatus）。 */
    const routeStatus = () => (sdkState === null ? { route: CLAUDE_ROUTE, state: 'loading' } : sdkState.ok ? { route: CLAUDE_ROUTE, state: 'available' } : { route: CLAUDE_ROUTE, state: 'unavailable', reason: sdkState.reason })
    /** describe() 的告警：不可用时一句；DSH 进程的环境里关了 SDK 的 MCP 清单预送时一句（3.3 表「子进程环境」，每次现读）。 */
    const status = () => {
      const lines = []
      if (sdkState !== null && !sdkState.ok) lines.push('forge-claude 不可用：' + sdkState.reason)
      const manifests = manifestsOffWarning(process.env)
      if (manifests !== null) lines.push(manifests)
      return lines
    }
    return { open, routeStatus, status, orphanGuard: () => orphanGuard.status() }
  }

  ctx.effect(() => () => ready.then((service) => service.close(), () => {}), 'forge-subscription: flush state')

  ctx.provide('forgeSubscription', service)
  ctx.inject(['connection'], (scoped) => { registerRoutes(scoped, api, panel); registerAssets(scoped, fileURLToPath(new URL('./client/assets/', import.meta.url))) })
  // 初始提示词：给 DSH 的系统提示词加一段，按会话此刻选的模型给文字，只管本模块的路由；interpolate:false 让主人写的花括号照原样。
  // DSH 每次组装都现问，改了下一次组装就跟着变；没有这个服务就不登记，页上不画这一格。
  const promptRoutes = Object.freeze(Object.fromEntries(Object.entries(SETTINGS_ROUTES).map(([provider, { route }]) => [route, provider])))
  ctx.inject(['systemPrompt'], (scoped) => {
    scoped.effect(() => { promptRegistered = true; return () => { promptRegistered = false } }, 'forge-subscription: model prompt')
    scoped.systemPrompt.section({
      name: 'forge-subscription-model-prompt', order: 50, interpolate: false,
      text: (/** @type {any} */ context) => modelPrompt(context?.modelSelection, promptRoutes, settingsNow()),
    })
  })
  /**
   * 人加的模型里此刻能用的（Grok、ChatGPT：由外包层列出来）：这个池有启用的账号，没停用，allowlist 放行。
   * @param {string} provider @param {string} [pool]
   */
  const usableLocals = (provider, pool) => async (/** @type {string[]} */ ids) => {
    const accounts = await nativeHost.accounts(provider, pool)
    return accounts.some((account) => account.enabled) ? nativeHost.usableModels(provider, ids, pool) : []
  }
  /** 登记之前包上人设的模型参数（providers/model-settings.js）。 @param {any} adapter @param {string} provider @param {object} more */
  const tuned = (adapter, provider, more) => withModelSettings(adapter, { provider, settings: () => settingsNow(), ready: () => ready, sampling: SETTINGS_ROUTES[provider].sampling, logger, ...more })
  ctx.inject(['llm'], (scoped) => {
    const adapter = grok.createAdapter({ host: nativeHost })
    scoped.effect(() => () => adapter.dispose(), 'forge-subscription: dispose grok adapter')
    scoped.llm.registerAdapter([GROK_ROUTE], tuned(adapter, GROK_PROVIDER, { usableLocals: usableLocals(GROK_PROVIDER) }))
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
      scoped.llm.registerAdapter([route], tuned(routed, CHATGPT_PROVIDER, { usableLocals: usableLocals(CHATGPT_PROVIDER, pool), windowGuessed }))
    }
    // key 池各一条（Kimi、OpenCode）：同步登记（同 Grok），不等内层载好——内层是加载时开始的那个 promise，列模型、发请求时才等它。
    // 载不到或自查不过时照样登记：不列模型，stream 与 resolveModel 抛 NO_ADAPTER 写明原因（主人：「查不到就是查不到」）。
    for (const entry of keyRoutes) {
      const { family } = entry
      const shared = { pool: keyPoolHost(family), inner: () => entry.inner, retryPolicy: RETRY_POLICY, now: Date.now, logger }
      const adapter = entry === kimiRoute ? createKimiAdapter({ ...shared, ensureModel: kimiLocals.ensure })
        : createKeyRouteAdapter(family, { ...shared, offered: opencodeCatalog.offered, ensureModel: opencodeCatalog.ensure })
      scoped.effect(() => {
        entry.registered = true
        return () => { entry.registered = false; adapter.dispose() }
      }, 'forge-subscription: dispose ' + family.provider + ' adapter')
      const inner = () => (entry.state?.ok === true ? entry.state.inner : null)
      scoped.llm.registerAdapter([family.route], tuned(adapter, family.provider, {
        limits: (/** @type {string} */ model) => inner()?.describeModels?.().find((known) => known.id === model),
        supportsTemperature: (/** @type {string} */ model) => inner()?.describeModels?.().find((known) => known.id === model)?.supportsTemperature === true && (entry !== opencodeRoute || opencodeCatalog.supportsTemperature(model)),
      }))
    }
    // 订阅桥一条（开着时）：同步登记，不等 SDK 载好；载不到时照样登记，不列模型，stream 与 resolveModel 抛 NO_ADAPTER 写明原因（G24）。
    // 收尾（插件重载、llm 服务换代）：在途的流以 TRANSPORT 结束、之后旧对象不再交出任何东西（G38），再关全部原生。
    if (bridge !== null) {
      const { table, adapter } = bridge.open()
      scoped.effect(() => {
        registry = table
        claudeRegistered = true
        // 切号回调（当前号变了关旧号上闲着的原生）：服务就绪之后才有号池。
        let closed = false
        /** @type {(() => void) | null} */
        let unwatch = null
        ready.then((service) => { if (!closed) unwatch = table.watch(service.runtimePools.claude) }, () => {})
        return () => {
          closed = true
          unwatch?.()
          claudeRegistered = false
          if (registry === table) registry = null
          adapter.dispose()
          void table.closeAll('reload')
        }
      }, 'forge-subscription: dispose claude bridge')
      scoped.llm.registerAdapter([CLAUDE_ROUTE], adapter)
    }
    for (const entry of keyRoutes) {
      if (entry.logged) continue
      entry.logged = true
      // 结果出来后记一行：不可用写原因，有告警写告警。
      entry.inner.then((state) => {
        if (!state.ok) logger.warn('forge-subscription: ' + keyRouteWarning(entry.family, state))
        else for (const warning of state.warnings) logger.warn('forge-subscription: ' + warning)
      }).catch(() => { /* 日志失败不影响别的 */ })
    }
  })
}
