// host/service：forge-subscription 的全部业务。HTTP 路由与进程内服务（ctx.forgeSubscription）都只是它的薄封装。
//
// 这里把四样东西接在一起：账号登记（store）、读数与新鲜度（core/freshness）、对外契约（core/inventory、core/models）、
// 选号与冷却（core/selection）。所有外部依赖（凭据、fetch、官方 CLI、时钟）都由调用方注入，方便测试。
//
// 账号有两种存法，按记录判断（同一家里可以两种都有）：
//   dir     每个账号一个官方工具的配置目录（槽），登录状态由官方工具自己管理；
//   secret  账号没有目录，槽只是一个生成的 id，登录结果整份写进 DSH 凭据库（引用名带插件前缀），账号登记里只有引用名。
//           每次调用供应商（额度、目录），都交给它绑定到那一条的 accessor { read, write }。原生接入的 Grok、ChatGPT 的账号是这种。
//           供应商条目声明 storage: 'secret' 只说明「这一家的新账号这样存」；Grok 以前经官方 CLI 登记的旧账号仍是带目录的槽（isSecretRecord）。
// 账号池（core/ids 的 POOLS）：一家之内登录方式不同、走不同 DSH 路由的几组账号（chatgpt：常规登录的 codex、以后的 siwc）。
// 账号记录的 source.pool 写它在哪个池；原生登录的方式各自声明进哪个池。有池的一家，每个账号都在某个池里（chatgpt 经官方 codex
// 登录、不在任何池里的旧账号 2026-11-27 退役，加载时由 store/state.js 的 retireCodexHomeAccounts 拿掉）。没有池的供应商照旧整家一组。
// ChatGPT 的额度读数有两个来源：面板与后台的 wham/usage（最多每 5 分钟一次，见 core/freshness），和每次推理的响应头。
// 响应头没有明显变化时不写盘（最多 60 秒写一次），但确认的时刻记在内存里，新鲜度从那一刻算（currentReading）。
// 原生接入的模型路由要的东西（某家某个池的账号表、某个账号的 accessor、只在这些账号里选号、响应头里的额度）由 native 给出，
// 只在进程内用：不进 ctx.forgeSubscription，也不进任何路由。
// 给 leader 的切号接口只有三样：查一个池的当前账号、把一个账号设为它所在池的当前账号（记一条切号记录）、看哪个会话最近在哪个账号上。
// 没有「额度用尽时自动换下一个」的方法，不换号的池在这里也就不存在自动轮换。key 池（Kimi、OpenCode）的路由用的 KeyPool 由 keyPools 给出（只在进程内），
// 只有它会在明确的额度用尽、这家开着自动切换时自己换池的当前 key（host/auto-switch.js）。
import { PROVIDERS, ROUTES, accountIdFor, canonicalProviderId, keyPoolOf, loginKindOf, poolIdsOf, poolInfo, poolOf, poolRotation, providerInfo } from '../core/ids.js'
import { ServiceError, ERROR_CODES } from '../core/errors.js'
import { buildInventory, isExhaustedEvidence, normalizeWindow, REASONS, windowAgeOf } from '../core/inventory.js'
import { buildModels, familyOf, mascotOfFamily, mascotsOfFamilies, normalizeAllowlist, normalizeLimits, setModelEnabled } from '../core/models.js'
import { MIN_CONTEXT_WINDOW, actualModelOf, localModelsOf, mappingsOf, modelSettingsOf, patchModelSettings, requireContextWindow, requireModelId, withEntry } from '../core/model-settings.js'
import { EVIDENCE_MAX_AGE_MS, createQuotaFreshness, ageOf } from '../core/freshness.js'
import { EXCLUSION, FAILURE, ROTATION, accountsOfPool, createSelector, currentOfPool, routeAccounts, windowKey } from '../core/selection.js'
import { quotaChanged } from '../providers/chatgpt/quota.js'
import { groupAgyModels } from '../providers/runtime/agy-usage.js'
import { claudeDefaultConfigDir } from '../providers/runtime/claude-pure.js'
import { DEFAULT_SLOT } from '../providers/runtime/index.js'
import { pinAccount, pinOnFirstLogin, readingKey, upsertDiscovered } from '../store/state.js'
import { createLoginManager } from './login.js'
import { CredentialKeyPool } from './key-pool.js'
import { AutoSwitch } from './auto-switch.js'
import { SlotRuntimePool } from './runtime-pool.js'
import { RuntimeAutoSwitch } from './runtime-switch.js'
import { createSeam } from './seam.js'
import { createEventLog } from './seam-log.js'
import { randomBytes } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'

export const ACCOUNT_ACTIONS = Object.freeze(['pin', 'unpin', 'rename', 'disable', 'enable', 'relogin', 'remove'])

/** 进程内服务对外的方法名单（插件入口据此生成「先等就绪」的外壳；测试断言它与实际方法表一致）。 */
export const API_METHODS = Object.freeze([
  'describe', 'inventory', 'refresh', 'accountAction', 'setAutoSwitch', 'models', 'setModel', 'setPolicy', 'isModelEnabled',
  'acquire', 'failBeforeOutput', 'failAfterOutput', 'commit', 'release', 'reportFailure', 'cooldowns', 'clearCooldown',
  'loginStart', 'loginStatus', 'loginSubmit', 'loginCancel', 'credentialsSet', 'credentialsUnset',
  'currentAccount', 'setCurrent', 'sessionsByAccount',
])

const CREDENTIAL_REF = /^[A-Za-z_][A-Za-z0-9_]*$/
/** 对外的 acquire 开的绑定在选号里的标记（原生路由的绑定没有它）。 */
const EXTERNAL_BINDING = 'external'
/** 响应头里的额度读数没有明显变化时，最多这么久写一次读数文件（chatgpt-native-wire.md 第 4.4 节）。 */
export const HEADER_QUOTA_WRITE_MS = 60_000
/** 面板里填的 API key：一段不带空白与控制字符的文字。 */
const API_KEY_VALUE = /^[\x21-\x7e]{8,512}$/
/** 桥（forge-claude）的那一家。 */
const CLAUDE = 'claude'
/** 唯一账号置顶（claude-bridge 方案 G5）记在切号记录里的原因。 */
export const ONLY_ACCOUNT_REASON = 'only-account'
/**
 * @typedef {{ models?: import('../core/models.js').RawModel[], error?: string, fallback?: import('../core/models.js').RawModel[], addable?: any[] }} KeyRouteCatalog
 *   models 与 error 二选一；fallback 只跟着 error（线上读不到时用的内置表）；addable 是线上有、内层还不认识、可以手动加的。
 */
/**
 * 人设的模型参数在哪几家的哪条路由上照办（插件入口在登记它们之前包上 providers/model-settings.js 的 withModelSettings）；
 * sampling：收不收输出上限与温度（ChatGPT 的线上不收）。
 * @type {Readonly<Record<string, { route: string, sampling: boolean }>>}
 */
export const SETTINGS_ROUTES = Object.freeze({
  chatgpt: { route: 'forge-chatgpt-codex', sampling: false },
  opencode: { route: 'forge-opencode', sampling: true },
  kimi: { route: 'forge-kimi', sampling: true },
  grok: { route: 'forge-grok', sampling: true },
})
/** 一次启停至多这么多个。 */
const MAX_TARGETS = 500
const USAGE_DAYS = Object.freeze([1, 7, 30])
/** 额度事件触发的读数刷新：每个登录账号至多这么久一次（status 'rejected' 当场刷新；方案 3.5、G10）。 */
export const CLAUDE_REFRESH_DEBOUNCE_MS = 5 * 60_000

/**
 * @param {{
 *   state: Awaited<ReturnType<typeof import('../store/state.js').openState>>,
 *   keyProviders: Record<string, import('../providers/key/index.js').KeyProvider>,
 *   runtimeProviders: Record<string, import('../providers/runtime/index.js').RuntimeProviderM1>,
 *   credentials: () => ({ resolve: (ref: any) => Promise<{ value?: string } | undefined>, set?: (ref: any, value: string) => Promise<void>, unset?: (ref: any) => Promise<void> } | undefined),
 *   accountsDir: string,
 *   spawnTerminal?: () => (Function | undefined),
 *   llm: () => ({ listProviders: () => Array<{ id: string, name: string }>, listModels: (route: string) => Promise<Array<{ id: string, name?: string }>> } | undefined),
 *   fetch: typeof globalThis.fetch,
 *   now?: () => number,
 *   logger?: { warn: (...args: unknown[]) => void },
 *   config: { requestTimeoutMs: number, cliTimeoutMs: number, catalogTtlMs: number },
 *   version?: string,
 *   onAccountsChanged?: (provider: string) => void,
 *   keyRoutes?: Record<string, { route: string, catalog?: () => Promise<KeyRouteCatalog>, status?: () => string | null, state?: () => unknown, modelIds?: () => string[] | null }>,
 *   claudeStatus?: () => string | string[] | null,
 *   claudeRoute?: () => unknown,
 *   ownRoutes?: readonly string[],
 *   usage?: { read: (days: number) => Promise<{ since: number | null, days: number, from: string, rows: any[] }> },
 *   promptSupported?: () => boolean,
 *   bridgeClaudeEnabled?: () => boolean,
 *   servingSessions?: () => ReadonlyArray<import('../types/runtime-pool.js').ServingRow>,
 *   recordEvents?: boolean,
 *   orphanGuard?: () => { state: 'idle' | 'active' | 'unavailable', reason?: string },
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 * }} deps  accountsDir：面板登录时为每个新账号建目录的地方（各家官方工具把自己的登录状态存在里面）。
 *           spawnTerminal：宿主提供的伪终端（只有 Claude 的长期 token 登录要用）；没有就不提供那种登录方式。
 *           onAccountsChanged：某家的账号（登录、移除、启停、置顶）或模型设置（启停、allowlist）变了之后调用
 *           （插件入口据此通知 DSH 重新列原生路由的模型：那份目录取决于启用了哪些账号、哪些模型）。
 *           keyRoutes：有自己 key 池路由的几家（kimi → forge-kimi，opencode → forge-opencode），每家这几样，都可以不给：
 *             catalog：models()（GET /models）里这一家的目录，由那条路由自己给（不可用时是 { error }，可带退路 fallback 与可手动加的 addable）；
 *               不给就照旧看 DSH 里归到这一家的路由。
 *             status：那条路由此刻的状态（载入中、不可用的原因、载入自查的告警、内层的拒绝计数），进 describe() 的告警；没什么可说是 null。
 *             state：那条路由能不能用（{ route, state: loading | available | unavailable, reason? }），进盘点里这一家的 routeStatus（契约 §1）。
 *             modelIds：手上此刻的模型目录（同步，不联网；读不出是 null），只有没有自己小人的一家（opencode）用：盘点照它算 attributedMascots。
 *           claudeStatus、claudeRoute：forge-claude 的同样两样（G24：SDK 载不到、自查不过时写明原因；claudeStatus 可以是几句；插件入口只在桥开着时给）。
 *           ownRoutes：插件入口登记给 DSH 的本模块路由（forge-grok、forge-chatgpt-codex、forge-kimi、forge-opencode），启停在它们上面照办；models() 每家的
 *           enforcedOn 就是其中归到这一家的。不给是没有（启停只是登记）。
 *           usage：用量统计（host/usage.js 的 createUsage），GET /usage 读它；不给就是没有记录。promptSupported：初始提示词落不落得下去（DSH 有没有系统提示词服务）。
 *           bridgeClaudeEnabled：桥（forge-claude）开没开（配置的 bridge.claude.enabled，B11 接上；不给是关）。关着时服务不为 claude 置顶，
 *           也不因额度事件写读数、刷新读数。
 *           servingSessions：桥的此刻表（本进程的 BridgeRegistry 给的 ServingRow，B11 接上）；panel.servingSessions() 只交它给的行。不给是空表。
 *           orphanGuard：桥的孤儿防护的状态（C1；只在桥开着时给），此刻表的回答带上 orphanGuard（与不可用时的 orphanGuardReason）。
 *           recordEvents：额度事件记不记进 events.json（host/seam-log.js；插件入口开着，不给是不记）。
 *           env、home：claude 缺省槽的目录照 claudeDefaultConfigDir 解析（同盘点）；不给是本进程的环境与家目录。
 */
export function createService(deps) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now
  const { state } = deps
  /** 这一家自己的 key 池路由（插件入口给的），没有是 undefined。 @param {string} provider */
  const keyRoute = (provider) => (deps.keyRoutes !== undefined && Object.prototype.hasOwnProperty.call(deps.keyRoutes, provider) ? deps.keyRoutes[provider] : undefined)
  /** 桥（forge-claude）开没开：每次现读。读它出错算关。 */
  const bridgeOn = () => { try { return deps.bridgeClaudeEnabled?.() === true } catch { return false } }
  const warn = (...args) => { try { deps.logger?.warn(...args) } catch { /* 日志失败不影响业务 */ } }

  /** 本轮发现里确实存在的账号（凭据解析得到 / 槽目录存在）。 @type {Set<string>} */
  let present = new Set()
  /** agy 最近一次 /usage 给出的模型组（用来推导「哪个模型吃哪个池」）。 @type {Array<{ name: string, modelNames: string[] }>} */
  let agyGroups = []
  /** 模型目录缓存：provider（有账号池的是「provider/池」）→ { at, models } 或 { at, error }。 @type {Map<string, { at: number, models?: Array<{ id: string, label: string }>, error?: string }>} */
  const catalogs = new Map()
  /** claude 每个账号最近读到的目录（accountId → 目录；B11：桥的 G13 目录取启用账号的并集）。只在内存里。 @type {Map<string, Array<{ id: string, label: string }>>} */
  const claudeCatalogs = new Map()
  /** 桥的目录现读（bridge.catalog）在途的那一次：同时来的合成一次。 @type {Promise<{ models?: any[], error?: string }> | null} */
  let claudeCatalogRead = null
  /**
   * 响应头额度最近一次确认盘上读数的时刻（readingKey → 毫秒）：值没有明显变化、写盘被节流时也记，新鲜度从这一刻算。
   * 只在内存里（重启后从盘上的读数时间算起，最多差一个写盘间隔）；账号拿掉时一起拿掉。
   * @type {Map<string, number>}
   */
  const headerQuota = new Map()

  /** 给 Forge 的接缝（host/seam.js），在下面方法都有了之后建。 @type {ReturnType<typeof createSeam> | null} */
  let seam = null
  const selector = createSelector({
    now,
    autoSwitch: (provider) => state.autoSwitch(provider),
    cooldowns: state.selection.get().cooldowns,
    cursors: state.selection.get().cursors,
    onChange: (next) => {
      state.selection.update((file) => ({ ...file, version: 1, cooldowns: next.cooldowns, cursors: next.cursors })).catch((error) => warn('forge-subscription: 写冷却表失败', error))
      seam?.selectionChanged()
    },
    onCooldown: (entry, error, trace) => seam?.onCooldown(entry, error, trace),
    onServed: (step) => seam?.onServed(step),
  })

  /**
   * 账号登记的 currentCleared 里一个池的名字：不分池的那一家（claude）就是家名，key 池是「家/池」（如 kimi/key）。
   * @param {string} provider @param {string | null} pool
   */
  const clearedName = (provider, pool) => (pool === null ? provider : provider + '/' + pool)
  /**
   * 人有没有取消过这个池的当前号（见 noteCurrentCleared）。不认得这个字段的旧文件当作没有。
   * @param {import('../store/state.js').AccountsFile} file @param {string} provider @param {string | null} pool
   */
  const currentClearedIn = (file, provider, pool) => Array.isArray(file.currentCleared) && file.currentCleared.includes(clearedName(provider, pool))

  /**
   * key 池（core/ids 的 keyPoolOf，Kimi 与 OpenCode 的）加载时做一步：池里没有当前 key、只有一把启用的 key、这个池又从没有过切号记录，
   * 就给它置顶，记一条 { by: 'auto', reason: 'only-key' }。只限「从没有过切号记录」：这一步自己留下记录之后就不会再做。
   * 这一家在有池之前记下的切号记录（pool 为 null）也算：那时整家一组，说的是同一批账号。
   * 人有意取消过这个池的当前 key（取消置顶、停用、移除当前 key）就不再做：切号记录所有家共用、只留最近 MAX_SWITCHES 条，这三种动作
   * 又不写记录，光看日志，这个池的那条被别家挤掉、或当前 key 本来就没有记录时会被置顶回去；所以另记在账号登记的 currentCleared 里
   * （见 noteCurrentCleared，与 claude 的 'only-account' 共用）。之后人再设当前 key，这个记号也留着（同 claude）。
   * 没事可做时什么也不写。
   */
  function pinOnlyKeys() {
    const at = now()
    return state.accounts.update((file) => {
      let next = file
      for (const info of PROVIDERS) {
        const pool = keyPoolOf(info.id)
        if (pool === null || currentOfPool(next.accounts, info.id, pool) !== null) continue
        if (currentClearedIn(next, info.id, pool)) continue
        const enabled = accountsOfPool(next.accounts, info.id, pool).filter((account) => account.enabled !== false)
        if (enabled.length !== 1) continue
        if ((Array.isArray(next.switches) ? next.switches : []).some((entry) => entry?.provider === info.id && (entry?.pool === pool || entry?.pool === null))) continue
        next = pinAccount(next, { provider: info.id, accountId: enabled[0].accountId }, { by: 'auto', at, reason: 'only-key' })
      }
      return next
    })
  }

  /**
   * 桥的那一家（claude，不分池）的唯一账号置顶（claude-bridge 方案 G5）：桥开着、这一家没有当前号、只有一个启用账号、又从没有过切号记录
   * （pool 为 null 的也算），就给它置顶，记一条 { by: 'auto', reason: 'only-account' }。发现写完之后与 Claude 登录成功之后各做一次；
   * 只看 claude 自己的切号记录（别家的不挡）。人有意取消过当前号（取消置顶、停用、移除当前号）就不再做：切号记录所有家共用、只留最近
   * MAX_SWITCHES 条，取消置顶又不写记录，光看日志，claude 那条被别家挤掉、或当前号本来就没有记录时会被置顶回去；所以另记在账号登记的
   * currentCleared 里（见 noteCurrentCleared）。桥关着、没事可做时什么也不写。
   * 比较与改内存在 update 里同步做完；写盘失败只记一笔（内存里已经置顶了，下一次写会带上）。
   * @returns {Promise<boolean>} 置顶了没有（置顶了，调用方随后 notifyAccounts）
   */
  async function pinOnlyClaudeAccount() {
    if (!bridgeOn()) return false
    let pinned = false
    const write = state.accounts.update((file) => {
      if (currentOfPool(file.accounts, CLAUDE, null) !== null) return file
      if (currentClearedIn(file, CLAUDE, null)) return file
      const enabled = accountsOfPool(file.accounts, CLAUDE, null).filter((account) => account.enabled !== false)
      if (enabled.length !== 1) return file
      if ((Array.isArray(file.switches) ? file.switches : []).some((entry) => entry?.provider === CLAUDE)) return file
      const next = pinAccount(file, { provider: CLAUDE, accountId: enabled[0].accountId }, { by: 'auto', at: now(), reason: ONLY_ACCOUNT_REASON })
      pinned = next !== file
      return next
    })
    await write.catch((error) => warn('forge-subscription: 给唯一的 Claude 账号置顶，写盘失败', error))
    return pinned
  }

  /**
   * 人要取消置顶、停用、移除（含面板上删 key，credentialsUnset）的是 claude 的当前号、或一个 key 池（keyPoolOf）的当前 key：在账号登记里记下「人取消过这个池的当前号」
   * （currentCleared，claude 记家名，key 池记「家/池」），G5 的 'only-account' 与加载时的 'only-key' 从此不再为这个池置顶。
   * key 池记的是人的动作，那条路由开没开都记；claude 只在桥开着时记（桥关着时这条路由整个不在，不为它写任何东西）。
   * 动的不是当前号、或别的家与池（Grok、ChatGPT 等）时什么也不写。
   * @param {import('../store/state.js').AccountRecord} record
   */
  async function noteCurrentCleared(record) {
    if (record.provider === CLAUDE && !bridgeOn()) return
    const pool = record.provider === CLAUDE ? null : keyPoolOf(record.provider)
    if (record.provider !== CLAUDE && pool === null) return
    const name = clearedName(record.provider, pool)
    await state.accounts.update((file) => {
      if (currentOfPool(file.accounts, record.provider, pool)?.accountId !== record.accountId) return file
      const cleared = Array.isArray(file.currentCleared) ? file.currentCleared : []
      return cleared.includes(name) ? file : { ...file, currentCleared: [...cleared, name] }
    })
  }

  const logins = createLoginManager({ now, logger: deps.logger })
  const accountsDir = resolve(deps.accountsDir)
  /** key 型供应商还有没有空着的凭据引用名可以用来加一把新 key（发现时算好）。 @type {Map<string, string | null>} */
  const freeRefs = new Map()

  /** @param {string} provider */
  const keyProvider = (provider) => deps.keyProviders[provider]
  /** @param {string} provider */
  const runtimeProvider = (provider) => deps.runtimeProviders[provider]
  const allAccounts = () => state.accounts.get().accounts
  /** @param {string} provider @param {string} accountId */
  const findRecord = (provider, accountId) => allAccounts().find((account) => account.provider === provider && account.accountId === accountId)
  /** 这家的账号凭据整份存在 DSH 凭据库里（没有目录）。 @param {string} provider */
  const secretStorage = (provider) => runtimeProvider(provider)?.storage === 'secret'
  /** storage 为 secret 的账号在凭据库里的引用名前缀：插件前缀 + 供应商。 @param {string} provider */
  const secretPrefix = (provider) => ('FORGE_SUBSCRIPTION_' + provider + '_').toUpperCase().replace(/[^A-Z0-9_]/g, '_')
  /** storage 为 secret 的账号在凭据库里的引用名：前缀 + 槽 id。 @param {string} provider @param {string} slot */
  const secretRefFor = (provider, slot) => secretPrefix(provider) + slot.toUpperCase().replace(/[^A-Z0-9_]/g, '_')
  /**
   * 原生登录的账号：凭据在 DSH 凭据库里那一条（引用名带本插件的前缀）。只看供应商不够：
   * Grok 旧版经官方 CLI 登记的账号（带自己目录的槽）也是 runtime-slot，却没有这样的一条。
   * 有账号池的供应商（chatgpt）另要账号属于某个池。
   * @param {import('../store/state.js').AccountRecord} record
   */
  const isSecretRecord = (record) => record.source.kind === 'runtime-slot' && secretStorage(record.provider)
    && typeof record.source.tokenRef === 'string' && record.source.tokenRef.startsWith(secretPrefix(record.provider))
    && (poolIdsOf(record.provider).length === 0 || poolOf(record) !== null)
  /**
   * 原生接入那一家里不是原生登录的旧账号：带目录的槽、没有本插件的那一条凭据（Grok 旧版经官方 CLI 登记的）。
   * 读额度说要重新登录；重新登录换成一个原生账号，旧的那条随之拿掉（retireLegacy）。
   * @param {import('../store/state.js').AccountRecord} record
   */
  const isLegacyRecord = (record) => record.source.kind === 'runtime-slot' && secretStorage(record.provider) && !isSecretRecord(record)
  /** @param {string} provider */
  const notifyAccounts = (provider) => {
    try { deps.onAccountsChanged?.(provider) } catch (error) { warn('forge-subscription: 通知账号变化失败', error) }
    // 桥的号池比对当前号，变了才回调 onCurrentChanged（方案 3.4）；重复通知由它去重。号池在服务建好之后才有通知可发。
    if (provider === CLAUDE) runtimePools.claude.accountsChanged()
  }
  /** 每个 secret 引用名的「代」：重新登录写进新凭据、账号被移除、登录没成撤掉凭据时加一。旧一代的读写口从此不能写。 @type {Map<string, number>} */
  const generations = new Map()
  /** @param {string} ref */
  const nextGeneration = (ref) => { generations.set(ref, (generations.get(ref) ?? 0) + 1) }
  /**
   * 本进程交给凭据库、还没落盘的 secret 写入（引用名 → 值，null 是删除）。凭据库落盘之前 resolve 还给旧值；
   * 读写口以这里为准，令牌管理「写之前重读」才看得到刚写进去的新登录或刚发出的删除。
   * @type {Map<string, { value: string | null }>}
   */
  const unsettled = new Map()
  /**
   * 写一条 secret（null 是删除）；落盘之前本进程的读都看到它。调用与凭据库的 set / unset 之间没有 await，排队顺序不变。
   * @param {any} credentials @param {string} ref @param {string | null} value
   */
  async function storeSecret(credentials, ref, value) {
    const entry = { value }
    unsettled.set(ref, entry)
    try {
      if (value === null) await credentials?.unset?.(ref)
      else await credentials.set(ref, value)
    } finally {
      if (unsettled.get(ref) === entry) unsettled.delete(ref)
    }
  }

  /**
   * 绑定到一个 secret 账号那一条凭据的读写口。每次读写都经 DSH 凭据库按引用名现取，这里不留任何值。
   * 凭据服务不在时读会抛错（不是「没有凭据」）：令牌管理据此只当作暂时失败，不会要求重新登录。
   * 写之前确认这一条还归这个账号、而且还是拿到读写口时的那一代：刷新写回与移除、重新登录撞在一起时，
   * 不把已删的凭据写回来，也不拿旧的一串盖掉新登录的。确认与 set 之间没有 await，而凭据库按调用先后排队落盘，
   * 所以确认之后才开始的移除，它的 unset 排在这次写之后。拒绝时带 CREDENTIAL_SUPERSEDED（tokens.js 认这个码）。
   * 读先看本进程还没落盘的写入：新一代的读写口在新登录落盘之前就去重读，读到的也是新登录，不会把旧的一串当成存储里的。
   * 只管得住本进程；另一个进程同时刷新同一个账号，要靠凭据库自己的读改写（见 README「Grok 原生接入」）。
   * @param {import('../store/state.js').AccountRecord} record
   * @returns {{ read(): Promise<string | undefined>, write(value: string): Promise<void> } | undefined}
   */
  function accessorFor(record) {
    if (!isSecretRecord(record) || record.source.kind !== 'runtime-slot' || typeof record.source.tokenRef !== 'string') return undefined
    const ref = record.source.tokenRef
    const generation = generations.get(ref) ?? 0
    const { provider, accountId } = record
    return Object.freeze({
      async read() {
        const credentials = deps.credentials()
        if (credentials === undefined) throw new Error('DSH 的凭据服务不可用')
        const value = unsettled.has(ref) ? undefined : (await credentials.resolve(ref))?.value
        // resolve 期间本进程可能刚发出一次写：以它为准。
        const latest = unsettled.get(ref)
        const result = latest === undefined ? value : latest.value
        return typeof result === 'string' && result !== '' ? result : undefined
      },
      async write(/** @type {string} */ value) {
        const credentials = deps.credentials()
        if (typeof credentials?.set !== 'function') throw new Error('这个 DSH 的凭据库不能写')
        const current = findRecord(provider, accountId)
        if (current === undefined || current.source.kind !== 'runtime-slot' || current.source.tokenRef !== ref || (generations.get(ref) ?? 0) !== generation) {
          throw Object.assign(new Error('这一条凭据已经不归这个账号了（账号被移除或重新登录过）'), { code: 'CREDENTIAL_SUPERSEDED' })
        }
        await storeSecret(credentials, ref, value)
      },
    })
  }

  /**
   * 这家（给了 accountId 就是这个账号）能不能按需现查额度。
   * 同一家可以既有 API key 账号又有官方登录的账号（grok），两种账号的读法不同：按账号的来源判断。
   * @param {string} provider @param {string} [accountId]
   */
  const canFetch = (provider, accountId) => {
    const byKey = typeof keyProvider(provider)?.quota === 'function'
    const byRuntime = typeof runtimeProvider(provider)?.quota === 'function'
    const record = accountId === undefined ? undefined : findRecord(provider, accountId)
    if (record === undefined) return byKey || byRuntime
    return record.source.kind === 'credential-ref' ? byKey : byRuntime
  }
  /** 各家官方 CLI 装了没有（发现时查一次；没装就不提供它的登录方式）。 @type {Map<string, boolean>} */
  const loginReady = new Map()

  /** @param {unknown} provider */
  function requireProvider(provider) {
    const id = canonicalProviderId(provider)
    if (id === null) throw new ServiceError(ERROR_CODES.UNKNOWN_PROVIDER, '不认识的供应商：' + String(provider))
    return id
  }

  /**
   * 按 { provider?, accountId } 找账号。不给 provider 时在所有供应商里找，撞了就报歧义。
   * @param {{ provider?: unknown, accountId?: unknown }} body
   */
  function requireAccount(body) {
    if (typeof body?.accountId !== 'string' || body.accountId === '') throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'accountId 必填')
    const provider = body.provider === undefined || body.provider === null ? null : requireProvider(body.provider)
    const matches = allAccounts().filter((account) => account.accountId === body.accountId && (provider === null || account.provider === provider))
    if (matches.length === 0) throw new ServiceError(ERROR_CODES.UNKNOWN_ACCOUNT, '没有这个账号：' + body.accountId)
    if (matches.length > 1) throw new ServiceError(ERROR_CODES.AMBIGUOUS_ACCOUNT, '多个供应商下都有这个账号 id，请带上 provider', { providers: matches.map((account) => account.provider) })
    return matches[0]
  }

  // ── 账号发现 ───────────────────────────────────────────────────────────

  /** key 型：凭据库里能解析出值的引用名各算一个账号；身份用引用名（换 key 不换账号）。 */
  async function discoverKeyAccounts() {
    /** @type {Array<Parameters<typeof upsertDiscovered>[1]>} */
    const found = []
    const credentials = deps.credentials()
    if (credentials === undefined) return found
    for (const provider of Object.values(deps.keyProviders)) {
      freeRefs.set(provider.id, null)
      for (const ref of provider.credentialRefs) {
        if (!CREDENTIAL_REF.test(ref)) continue
        let value
        try {
          value = (await credentials.resolve(ref))?.value
        } catch (error) {
          warn('forge-subscription: 解析凭据引用 ' + ref + ' 失败', error)
          continue
        }
        if (typeof value !== 'string' || value === '') {
          if (freeRefs.get(provider.id) === null && (provider.addableRefs ?? provider.credentialRefs).includes(ref)) freeRefs.set(provider.id, ref)
          continue
        }
        const identity = 'ref:' + ref
        found.push({ provider: provider.id, accountId: accountIdFor(provider.id, identity), identity, label: ref, source: { kind: 'credential-ref', ref } })
      }
    }
    return found
  }

  /** runtime 型：官方 runtime 的缺省配置目录存在就算一个账号（缺省槽）。 */
  async function discoverRuntimeAccounts() {
    /** @type {Array<Parameters<typeof upsertDiscovered>[1]>} */
    const found = []
    for (const provider of Object.values(deps.runtimeProviders)) {
      let slots = []
      try {
        slots = await provider.discoverSlots()
      } catch (error) {
        warn('forge-subscription: 查找 ' + provider.id + ' 的登录目录失败', error)
      }
      for (const slot of slots) {
        const identity = 'slot:' + slot
        const name = providerInfo(provider.id)?.name ?? provider.id
        found.push({ provider: provider.id, accountId: accountIdFor(provider.id, identity), identity, label: slot === DEFAULT_SLOT ? name : name + ' · ' + slot, source: { kind: 'runtime-slot', slot } })
      }
    }
    return found
  }

  /** 发现账号并入登记表。并发调用共用同一轮。 @type {Promise<void> | null} */
  let discovering = null
  function discover() {
    if (discovering !== null) return discovering
    discovering = (async () => {
      try {
        const found = [...await discoverKeyAccounts(), ...await discoverRuntimeAccounts()]
        for (const provider of Object.values(deps.runtimeProviders)) {
          if (provider.login === undefined) continue
          loginReady.set(provider.id, typeof provider.login.ready === 'function' ? await provider.login.ready().catch(() => false) : true)
        }
        const at = now()
        await state.accounts.update((file) => found.reduce((next, entry) => upsertDiscovered(next, entry, at), file))
        const seen = new Set(found.map((entry) => readingKey(entry.provider, entry.accountId)))
        // 面板登录加的账号（非缺省槽）与原生登录的账号不靠发现判断在不在：登记了就算在，登录没登录由现查结果说话。
        for (const account of allAccounts()) {
          if (account.source.kind === 'runtime-slot' && (account.source.slot !== DEFAULT_SLOT || isSecretRecord(account))) seen.add(readingKey(account.provider, account.accountId))
        }
        present = seen
        if (await pinOnlyClaudeAccount()) notifyAccounts(CLAUDE)
      } finally {
        discovering = null
      }
    })()
    return discovering
  }

  // ── 读数 ───────────────────────────────────────────────────────────────

  /** 盘上的读数。 @param {string} provider @param {string} accountId */
  const readingOf = (provider, accountId) => state.readings.get().readings[readingKey(provider, accountId)] ?? null
  /**
   * 读数里记的「在不在用超额」（claude 的额度事件 isUsingOverage，见 claudeRateLimit）：{ using, at, until? }。只有额度事件写它；
   * 读额度路径整份写读数时原样带过去（overageOf），直到下一个说了 isUsingOverage 的事件改它。
   * 此刻算不算数（选号不拿用尽排除它、盘点带 usingOverage）：using 为真，且还没过 until（事件说的、用尽的那个套餐窗口的重置时刻：过了就回到套餐额度）；
   * 事件没给重置时刻的，只在读数证据的时限（EVIDENCE_MAX_AGE_MS）之内算。过了的不再挡用尽的证据，面板也不再说「在用超额」。
   * @param {any} reading @param {number} at
   */
  const usingOverage = (reading, at) => {
    const overage = reading?.overage
    if (overage?.using !== true) return false
    const until = typeof overage.until === 'string' ? Date.parse(overage.until) : NaN
    if (Number.isFinite(until)) return at < until
    return typeof overage.at === 'number' && at - overage.at <= EVIDENCE_MAX_AGE_MS
  }
  /** @param {any} reading */
  const overageOf = (reading) => (reading?.overage !== null && typeof reading?.overage === 'object' ? { overage: reading.overage } : {})
  /**
   * 读数里记的「桥的请求说登录失效」（claude，见 claudeAuthLost）：{ at, message }。读额度成功不算它好了（usage 接口答得上不等于发消息那条路
   * 走得通，例如组织不允许、要验证、账号被暂停），读额度路径整份写读数时原样带过去；只有重新登录、或桥在这个号上出了内容才去掉。
   * @param {any} reading
   */
  const bridgeAuthLostOf = (reading) => (typeof reading?.bridgeAuthLost?.at === 'number' ? { bridgeAuthLost: reading.bridgeAuthLost } : {})

  /**
   * 一个账号此刻的读数：盘上那一份；推理响应头在那之后又确认过它（值没有明显变化，写盘被节流）时，读数时间是最近那次确认的时刻。
   * 新鲜度、面板上的「N 前」、选号判断「用尽的证据新不新」都看这个时间。确认只来自真实的响应头：没读到的从不算确认，
   * 确认之后又读失败了（lastError 晚于它），照样是旧读数。
   * @param {string} provider @param {string} accountId
   */
  function currentReading(provider, accountId) {
    const stored = readingOf(provider, accountId)
    const confirmedAt = headerQuota.get(readingKey(provider, accountId))
    if (stored === null || confirmedAt === undefined || typeof stored.fetchedAt !== 'number' || confirmedAt <= stored.fetchedAt) return stored
    return { ...stored, fetchedAt: confirmedAt }
  }

  /**
   * 现查一个账号的额度并写回读数表。失败时保留旧窗口、记下失败原因，然后把错误抛回。
   * @param {{ provider: string, accountId: string }} target
   */
  async function fetchOne(target) {
    const record = findRecord(target.provider, target.accountId)
    if (record === undefined) throw new ServiceError(ERROR_CODES.UNKNOWN_ACCOUNT, '没有这个账号：' + target.accountId)
    const key = readingKey(target.provider, target.accountId)
    try {
      /** @type {{ windows: any[], balances?: any, groups?: any[] }} */
      let result
      const keyed = keyProvider(target.provider)
      const runtime = runtimeProvider(target.provider)
      if (typeof keyed?.quota === 'function' && record.source.kind === 'credential-ref') {
        const apiKey = (await deps.credentials()?.resolve(record.source.ref))?.value
        if (typeof apiKey !== 'string' || apiKey === '') {
          throw Object.assign(new Error('凭据库里找不到 ' + record.source.ref), { code: ERROR_CODES.QUOTA_AUTH_REQUIRED })
        }
        result = await keyed.quota({ apiKey, fetch: deps.fetch, timeoutMs: deps.config.requestTimeoutMs })
      } else if (typeof runtime?.quota === 'function' && record.source.kind === 'runtime-slot') {
        /** @type {{ oauthToken?: string, accessor?: ReturnType<typeof accessorFor>, accountKey?: string }} */
        const secrets = {}
        // 按记录判断存法：同一家里可以既有原生登录的账号，又有经官方 CLI 登记的旧账号（Grok）。
        const native = isSecretRecord(record)
        if (native) {
          // 凭据在 DSH 凭据库里：交给供应商一个读写口，它自己读、刷新后自己写回；值不经过这里。
          const accessor = accessorFor(record)
          if (accessor === undefined) throw Object.assign(new Error('这个账号没有保存的登录凭据，需要重新登录'), { code: ERROR_CODES.QUOTA_AUTH_REQUIRED })
          secrets.accessor = accessor
          secrets.accountKey = record.accountId
        } else if (isLegacyRecord(record)) {
          throw Object.assign(new Error('这个账号没有保存的登录凭据，需要重新登录'), { code: ERROR_CODES.QUOTA_AUTH_REQUIRED })
        } else if (typeof record.source.tokenRef === 'string') {
          // 用长期 token 登录的账号：token 只从凭据库现取，交给官方二进制，别处不留。
          const token = (await deps.credentials()?.resolve(record.source.tokenRef))?.value
          if (typeof token !== 'string' || token === '') throw Object.assign(new Error('凭据库里找不到这个账号的长期 token'), { code: ERROR_CODES.QUOTA_AUTH_REQUIRED })
          secrets.oauthToken = token
        }
        // 原生账号是 HTTP 读数，用 HTTP 的超时；其余是起官方 CLI，用 CLI 的超时。
        result = await runtime.quota(record.source.slot, { timeoutMs: native ? deps.config.requestTimeoutMs : deps.config.cliTimeoutMs, ...secrets })
        if (target.provider === 'agy' && Array.isArray(result.groups)) agyGroups = result.groups
        // 有的官方 runtime 一次读取就顺带给出模型目录（Claude）：直接记进目录缓存，省一次子进程。
        if (Array.isArray(/** @type {any} */ (result).models)) {
          catalogs.set(target.provider, { at: now(), models: /** @type {any} */ (result).models })
          if (target.provider === CLAUDE) claudeCatalogs.set(record.accountId, /** @type {any} */ (result).models)
        }
        // 官方 runtime 顺带报出的账号信息（邮箱、套餐）记进登记表，只补这两项，不动用户改过的别名。
        const info = /** @type {any} */ (result).account
        if (info !== undefined && (info.email !== undefined || info.plan !== undefined) && (info.email !== record.email || info.plan !== record.plan)) {
          await patchAccount(record, (account) => ({ ...account, ...(info.email === undefined ? {} : { email: info.email }), ...(info.plan === undefined ? {} : { plan: info.plan }) }))
        }
      } else {
        throw new ServiceError(ERROR_CODES.QUOTA_UNAVAILABLE, '这家的额度没有可以现查的官方接口')
      }
      const at = now()
      await state.readings.update((file) => ({
        ...file,
        readings: { ...file.readings, [key]: { fetchedAt: at, windows: result.windows, ...(result.balances === undefined ? {} : { balances: result.balances }), lastError: null, ...overageOf(file.readings[key]), ...bridgeAuthLostOf(file.readings[key]) } },
      }))
    } catch (/** @type {any} */ error) {
      const at = now()
      const code = typeof error?.code === 'string' ? error.code : ERROR_CODES.QUOTA_UPSTREAM_ERROR
      const message = String(error?.message ?? error)
      await state.readings.update((file) => {
        const previous = file.readings[key] ?? { fetchedAt: null, windows: [] }
        return { ...file, readings: { ...file.readings, [key]: { ...previous, lastError: { code, message, at } } } }
      }).catch((writeError) => warn('forge-subscription: 写读数失败', writeError))
      throw Object.assign(error instanceof Error ? error : new Error(message), { code })
    }
  }

  const freshness = createQuotaFreshness({ now, canFetch, fetchQuota: fetchOne })

  /**
   * 拼出一个账号交给 inventory 归一的原始形状。
   * @param {import('../store/state.js').AccountRecord} record
   */
  function rawAccount(record) {
    const stored = currentReading(record.provider, record.accountId)
    const keyed = keyProvider(record.provider)
    const runtime = runtimeProvider(record.provider)
    const unqueryable = (record.source.kind === 'credential-ref' ? keyed?.unavailable : runtime?.unavailable) ?? null
    const missing = !present.has(readingKey(record.provider, record.accountId))
    const unavailable = missing
      ? (record.source.kind === 'credential-ref' ? '凭据库里找不到 ' + record.source.ref : '找不到这个账号的登录目录')
      : (!canFetch(record.provider, record.accountId) ? (unqueryable ?? 'not-queryable') : null)
    const reading = stored === null
      ? (unavailable === null ? null : { unavailable })
      : { ...stored, ...(unavailable === null ? {} : { unavailable }) }
    return {
      accountId: record.accountId,
      label: record.label,
      email: record.email ?? null,
      plan: record.plan ?? null,
      enabled: record.enabled,
      pinned: record.pinned,
      multiplier: record.multiplier,
      reading,
      origin: record.source.kind === 'credential-ref' ? 'credential' : (record.source.managed === true ? 'managed' : 'default'),
      auth: record.source.kind === 'credential-ref' ? 'api-key' : (record.source.auth ?? null),
      pool: poolOf(record),
      actions: actionsOf(record, !missing),
    }
  }

  /**
   * 一家的账号池在契约里的样子：只列这家此刻用得上的池（有登录方式进它、或已经有账号在里面的）。
   * current 是这个池「设为当前」的账号（置顶且启用的恰好那一个，见 core/selection 的 currentOfPool），没有就是 null。
   * @param {string} provider
   */
  function poolsOf(provider) {
    const declared = new Set((runtimeProvider(provider)?.login?.methods ?? []).map((method) => method.pool).filter((pool) => typeof pool === 'string'))
    const accounts = allAccounts()
    return poolIdsOf(provider)
      .filter((pool) => declared.has(pool) || accounts.some((account) => account.provider === provider && poolOf(account) === pool))
      .map((pool) => {
        const info = /** @type {import('../core/ids.js').PoolInfo} */ (poolInfo(provider, pool))
        return {
          id: info.id, name: info.name, route: info.route, rotation: info.rotation,
          ...(info.experimental === true ? { experimental: true } : {}),
          current: currentOfPool(accounts, provider, pool)?.accountId ?? null,
        }
      })
  }

  /**
   * 这个账号所在的池只用它的当前号：不换号的池（rotation none），或一家的 key 池（core/ids 的 keyPoolOf；声明的是 auto，
   * 可每个请求都从当前 key 起步，见 host/key-pool.js）。这种池里停用的号置顶了也不算当前号（currentOfPool 要启用的），设了等于没有当前号。
   * @param {import('../store/state.js').AccountRecord} record
   */
  function onlyCurrentPool(record) {
    const pool = poolOf(record)
    return poolRotation(record.provider, pool) === ROTATION.none || (pool !== null && pool === keyPoolOf(record.provider))
  }

  /**
   * 这个账号此刻能做的动作（面板只渲染这里列出的）。
   * @param {import('../store/state.js').AccountRecord} record
   * @param {boolean} exists 账号的凭据 / 登录目录还在
   */
  function actionsOf(record, exists) {
    const actions = []
    if (exists && canFetch(record.provider, record.accountId)) actions.push('refresh')
    // 只用当前号的池（不换号的池、key 池）里，停用的号设为当前也不算当前号：先启用才能设。
    const pinnable = record.pinned || record.enabled || !onlyCurrentPool(record)
    if (pinnable) actions.push(record.pinned ? 'unpin' : 'pin')
    actions.push(record.enabled ? 'disable' : 'enable', 'rename')
    if (record.source.kind === 'runtime-slot' && loginMethods(record.provider, record).length > 0) actions.push('relogin')
    if (record.source.kind === 'credential-ref' && typeof deps.credentials()?.set === 'function') actions.push('set-key')
    if (selector.cooldowns().some((entry) => entry.provider === record.provider && entry.accountId === record.accountId && entry.untilMs > now())) actions.push('clear-cooldown')
    actions.push('remove')
    return actions
  }

  /**
   * 这家（或这个账号）此刻能走的官方登录流程。
   * 官方 CLI 没装就没有；长期 token 要宿主给终端、要凭据库能写；已有账号重新登录时只给和它原来同一类的方式
   * （token 账号的目录是空的，往里做普通登录会让两种登录混在一起，反过来也一样）。
   * 有账号池的供应商：重新登录只给进这个账号自己那个池的方式。
   * @param {string} provider
   * @param {import('../store/state.js').AccountRecord} [record]
   */
  function loginMethods(provider, record) {
    const runtime = runtimeProvider(provider)
    if (runtime?.login === undefined || loginReady.get(provider) === false) return []
    const writable = typeof deps.credentials()?.set === 'function'
    // secret 型的登录结果只能存进凭据库：凭据库不能写就没法登录。
    if (runtime.storage === 'secret' && !writable) return []
    const terminal = typeof deps.spawnTerminal?.() === 'function' && writable
    const isToken = runtime.storage !== 'secret' && record !== undefined && record.source.kind === 'runtime-slot' && typeof record.source.tokenRef === 'string'
    const experimental = runtime.login.experimental === true
    /** @param {{ pool?: string }} method */
    const poolFits = (method) => record === undefined || method.pool === undefined || method.pool === poolOf(record)
    return runtime.login.methods
      .filter((method) => method.needs !== 'terminal' || terminal)
      .filter((method) => record === undefined || (method.needs === 'terminal') === isToken)
      .filter(poolFits)
      // kind：方式的种类，面板按它给每种方式一个按钮（条目没声明时按 id 认，grok 的条目就是这样）。pool：这种方式登录的账号进哪个池。
      .map((method) => ({
        id: method.id, label: method.label, ...kindOf(method),
        ...(typeof method.pool === 'string' ? { pool: method.pool } : {}),
        ...(experimental ? { experimental: true } : {}),
      }))
  }

  /** @param {{ id: string, kind?: string }} method */
  function kindOf(method) {
    const kind = loginKindOf(method)
    return kind === null ? {} : { kind }
  }

  /**
   * 这家能怎么加账号：官方登录流程，和 / 或在面板里填 API key。
   * 一家两样都有时（grok），实验性的登录（login.experimental，眼下没有哪一家声明）排在 API key 后面，其余排在前面。
   * @param {string} provider
   */
  function loginInfo(provider) {
    const flows = loginMethods(provider)
    const key = keyProvider(provider) !== undefined && typeof deps.credentials()?.set === 'function' ? [{ id: 'api-key', label: 'API key', kind: 'api-key' }] : []
    const methods = runtimeProvider(provider)?.login?.experimental === true ? [...key, ...flows] : [...flows, ...key]
    return { methods, canAdd: flows.length > 0 || (key.length > 0 && typeof freeRefs.get(provider) === 'string') }
  }

  /** @param {string} provider */
  function emptyReason(provider) {
    const keyed = keyProvider(provider)
    // 「还没有账号」不是故障：只说现状，不罗列内部的凭据引用名。
    if (keyed !== undefined) {
      if (deps.credentials() === undefined) return 'DSH 的凭据服务不可用'
      if (typeof deps.credentials()?.set === 'function' || runtimeProvider(provider)?.login !== undefined) return '还没有账号'
      return '凭据库里没有配置 ' + (keyed.addableRefs ?? keyed.credentialRefs)[0]
    }
    return loginReady.get(provider) === false ? '这台机器上没有装这家的官方 CLI' : '还没有登录'
  }

  /**
   * 插件自己的路由能不能用（插件入口的 keyRoutes[家].state、claudeRoute）；没给、读它出错是 undefined（盘点不带，面板不下结论）。形状由 core/inventory 再核一遍。
   * @param {(() => unknown) | undefined} read @param {string} route
   */
  function routeStatusOf(read, route) {
    if (typeof read !== 'function') return undefined
    try {
      return read()
    } catch (error) {
      deps.logger?.warn('forge-subscription: ' + route + ' 的状态读不到', error)
      return undefined
    }
  }

  /**
   * 没有自己小人的一家（OpenCode）的额度归到哪几个小人名下：这家路由上启用着的模型（目录里的与人加的）的大系列，系列照实际模型算，同 GET /models 的 family。
   * 目录此刻读不出、启用着的没有一个有小人：空表，盘点退回 core/ids 的 attributedTo。一个账号都没有时不问（没有额度可归，也免得每个小人名下都挂一块空的）。
   * @param {string} provider @returns {string[]}
   */
  function attributedMascotsOf(provider) {
    let ids = null
    try {
      ids = keyRoute(provider)?.modelIds?.() ?? null
    } catch (error) {
      deps.logger?.warn('forge-subscription: ' + provider + ' 的模型目录读不到', error)
    }
    if (ids === null) return []
    const settings = state.settings.get()
    const disabled = new Set(settings.disabledModels[provider] ?? [])
    const enabled = [...ids, ...localModelsOf(settings, provider).map((entry) => entry.id)].filter((id) => !disabled.has(id))
    return mascotsOfFamilies(enabled.map((id) => familyOf(actualModelOf(settings, provider, id))))
  }

  function buildSources() {
    /** @type {Record<string, { accounts: any[], reason?: string, autoSwitch: boolean, autoSwitchOwn: boolean, pools: ReturnType<typeof poolsOf>, login: { methods: Array<{ id: string, label: string, kind?: string, pool?: string, experimental?: boolean }>, canAdd: boolean }, routeStatus?: unknown, attributedMascots?: string[] }>} */
    const sources = {}
    for (const info of PROVIDERS) {
      const accounts = allAccounts().filter((account) => account.provider === info.id).map(rawAccount)
      sources[info.id] = { accounts, autoSwitch: state.autoSwitch(info.id), autoSwitchOwn: state.autoSwitchOwn(info.id), pools: poolsOf(info.id), login: loginInfo(info.id), ...(accounts.length === 0 ? { reason: emptyReason(info.id) } : {}) }
      const own = keyRoute(info.id)
      const routeStatus = own !== undefined ? routeStatusOf(own.state, own.route) : info.id === CLAUDE ? routeStatusOf(deps.claudeRoute, 'forge-claude') : undefined
      if (routeStatus !== undefined) sources[info.id].routeStatus = routeStatus
      if (info.mascot === null && accounts.length > 0) sources[info.id].attributedMascots = attributedMascotsOf(info.id)
    }
    return sources
  }

  /** 只归一、不发现、不触发刷新（给写操作之后回显用）。 */
  function snapshot() {
    const at = now()
    const built = buildInventory({ now: at, sources: buildSources(), cooldowns: selector.cooldowns(), autoSwitchAll: state.autoSwitchAll() })
    // 在用超额（此刻还算数的，见 usingOverage）的号（claude）在盘点里带 usingOverage: true：窗口照实显示（套餐额度可能已用尽），面板另写「在用超额」。
    return {
      ...built,
      providers: built.providers.map((provider) => (provider.id !== CLAUDE ? provider : {
        ...provider,
        accounts: provider.accounts.map((account) => (usingOverage(readingOf(CLAUDE, account.accountId), at) ? { ...account, usingOverage: true } : account)),
      })),
    }
  }

  // ── 模型目录 ───────────────────────────────────────────────────────────

  /** key 型的目录来自 DSH 自己的模型路由：路由 id 归一后属于这家的都算。 */
  async function hostCatalog(provider) {
    const llm = deps.llm()
    if (llm === undefined) return { error: 'DSH 的模型服务不可用' }
    const routes = llm.listProviders().filter((route) => canonicalProviderId(route.id) === provider)
    if (routes.length === 0) return { error: 'DSH 里没有配置这家的模型路由' }
    /** @type {Array<{ id: string, label: string }>} */
    const models = []
    const errors = []
    for (const route of routes) {
      try {
        for (const model of await llm.listModels(route.id)) {
          if (typeof model?.id === 'string' && model.id !== '') models.push({ id: model.id, label: typeof model.name === 'string' && model.name !== '' ? model.name : model.id })
        }
      } catch (/** @type {any} */ error) {
        errors.push(route.id + '：' + String(error?.message ?? error))
      }
    }
    if (models.length === 0) {
      // 路由在、但一个模型都没列出来：这是「查不到」，不是「这家没有模型」。
      return { error: errors.length > 0 ? '读取模型目录失败（' + errors.join('；') + '）' : 'DSH 的这条模型路由没有列出任何模型（可能还没有配置密钥）' }
    }
    return { models }
  }

  /**
   * 有自己 key 池路由的一家的目录：那条路由给的那一份（keyRoutes[家].catalog）。它出错也是「查不到」，原因照写，不当成没有模型。
   * @param {() => Promise<KeyRouteCatalog>} source
   */
  async function keyRouteModels(source) {
    try {
      return await source()
    } catch (/** @type {any} */ error) {
      return { error: '读取模型目录失败：' + String(error?.message ?? error) }
    }
  }

  /**
   * runtime 型的目录来自官方 runtime 自己（原生账号来自供应商自己的接口）。结果带时间缓存；失败不拿旧目录顶替。
   * 有账号池的供应商按池读（缓存键是「供应商/池」）：一个池的目录只用这个池的路由此刻能碰的账号读（core/selection 的 routeAccounts，
   * 不换号的池只用设为当前的那个）。pool 为 null 是没有池的供应商的读法（secret 型只用原生账号读）。
   * @param {string} provider @param {string | null} [pool]
   */
  async function runtimeCatalog(provider, pool = null) {
    const runtime = runtimeProvider(provider)
    if (typeof runtime?.models !== 'function') return { error: '官方 runtime 尚未接入，暂时读不到模型目录' }
    const key = pool === null ? provider : provider + '/' + pool
    const cached = catalogs.get(key)
    if (cached !== undefined && now() - cached.at <= deps.config.catalogTtlMs && cached.models !== undefined) return { models: cached.models }
    const candidates = pool !== null
      ? routeAccounts(allAccounts(), provider, pool).filter((entry) => entry.enabled && isSecretRecord(entry))
      : allAccounts().filter((entry) => entry.provider === provider && entry.enabled && entry.source.kind === 'runtime-slot' && (!secretStorage(provider) || isSecretRecord(entry)))
    const account = candidates[0]
    const secret = account !== undefined && isSecretRecord(account)
    if (account === undefined || account.source.kind !== 'runtime-slot') return { error: pool !== null || secretStorage(provider) ? '还没有登录的账号' : '没有找到已登录的官方 runtime' }
    try {
      const extras = secret ? { accessor: accessorFor(account), accountKey: account.accountId } : {}
      const models = await runtime.models(account.source.slot, { timeoutMs: secret ? deps.config.requestTimeoutMs : deps.config.cliTimeoutMs, ...extras })
      catalogs.set(key, { at: now(), models })
      if (provider === CLAUDE) claudeCatalogs.set(account.accountId, models)
      return { models }
    } catch (/** @type {any} */ error) {
      const message = '读取模型目录失败：' + String(error?.message ?? error)
      catalogs.set(key, { at: now(), error: message })
      return { error: message }
    }
  }

  /**
   * models()（GET /models）里一家的目录。有账号池的供应商：各个池（按 POOLS 的顺序）读到的目录合在一起（同一个 id 只留先读到的）；
   * 没有一个池有能用的账号就是「还没有登录的账号」。没有池的供应商照旧。
   * @param {string} provider
   */
  async function providerCatalog(provider) {
    if (poolIdsOf(provider).length === 0) return runtimeCatalog(provider, null)
    const pools = poolIdsOf(provider).filter((pool) => routeAccounts(allAccounts(), provider, pool).some((entry) => entry.enabled && isSecretRecord(entry)))
    if (pools.length === 0) return { error: '还没有登录的账号' }
    /** @type {Array<{ id: string, label: string }>} */
    const merged = []
    const errors = []
    for (const pool of pools) {
      const result = await runtimeCatalog(provider, pool)
      if ('models' in result && result.models !== undefined) {
        for (const model of result.models) if (!merged.some((entry) => entry.id === model.id)) merged.push(model)
      } else if ('error' in result && result.error !== undefined) errors.push(result.error)
    }
    return merged.length > 0 ? { models: merged } : { error: errors[0] ?? '还没有登录的账号' }
  }

  /**
   * 从官方 runtime 的输出推导「哪个模型吃哪个池」，用户自己配的同名条目优先。
   *   agy：额度按模型组分池，组的说明里列了组内模型。
   *   claude：按模型分项的周额度带模型族的显示名（如 Fable），对上目录里名字含这个族名的模型。一个模型都对不上的分项窗口（别的产品面
   *     的周额度如 Cowork、没有标签的分项周额度、unknown 一类如超额的月度花费）登记成不约束任何模型：它们挡的不是 Claude Code 的模型，
   *     打满了也不该让 forge-claude 拒绝全部模型。约束所有模型的只有不分项的 5 小时与周额度（forge-claude 选号时读数只认 5 小时用尽，见 claudeCandidates）。
   */
  function derivedLimits() {
    /** @type {Record<string, { models: string[] }>} */
    const limits = {}
    const agyModels = catalogs.get('agy')?.models
    if (agyModels !== undefined && agyGroups.length > 0) {
      const { byGroup } = groupAgyModels(agyModels, agyGroups)
      for (const [group, ids] of Object.entries(byGroup)) {
        for (const kind of ['5h', 'weekly']) limits[windowKey({ kind, scope: group })] = { models: ids }
      }
    }
    const claudeModels = catalogs.get('claude')?.models
    if (claudeModels !== undefined) {
      for (const account of allAccounts()) {
        if (account.provider !== 'claude') continue
        for (const window of readingOf('claude', account.accountId)?.windows ?? []) {
          const scope = typeof window?.scope === 'string' ? window.scope : ''
          if (scope === '') continue
          const ids = claudeModels
            .filter((model) => model.id.toLowerCase().includes(scope) || String(/** @type {any} */ (model).resolved ?? '').toLowerCase().includes(scope))
            .map((model) => model.id)
          const key = windowKey({ kind: window.kind, scope })
          if (ids.length > 0) limits[key] = { models: ids }
          else if (limits[key] === undefined) limits[key] = { models: [] }
        }
      }
    }
    return limits
  }

  const effectiveLimits = () => ({ ...derivedLimits(), ...state.settings.get().limits })

  /** models()（GET /models）里一家的目录从哪来。 @param {string} provider */
  async function catalogOf(provider) {
    // secret 型（原生接入）的目录来自它自己的接口；没有这种账号时，key 型照旧看 DSH 的路由。
    // Kimi、OpenCode 的目录由它们自己的 key 池路由给（kimi-key-route-plan 3.7、models-page-plan 2.2）：DSH 里归到 kimi 的路由也包括本插件自己的 forge-kimi，
    // 而且那份是按号池过滤过的，停用的模型就看不到、启用不回来。
    const native = secretStorage(provider) && allAccounts().some((account) => account.provider === provider && isSecretRecord(account))
    const ownCatalog = keyRoute(provider)?.catalog
    if (typeof ownCatalog === 'function') return keyRouteModels(ownCatalog)
    return providerInfo(provider)?.kind === 'key' && !native ? hostCatalog(provider) : providerCatalog(provider)
  }

  /**
   * 人设的参数在这家的一行上哪几样真的管用（models-page-plan 2.5）；页上不管用的不画。没有本模块自己的路由照办的家（和桥 forge-claude）全是否。
   * @param {string} provider @param {{ contextWindow: number | null, efforts?: string[], supportsTemperature?: boolean }} row
   */
  function supportsOf(provider, row) {
    const route = SETTINGS_ROUTES[provider]
    const on = route !== undefined && (deps.ownRoutes ?? []).includes(route.route)
    return {
      // 显示名（连同「归到」哪份参数）：登记时包了 withModelSettings 的路由都照办；桥没有包，只认启停。
      label: on,
      contextWindow: on && (row.contextWindow === null || row.contextWindow > MIN_CONTEXT_WINDOW),
      effort: on && (row.efforts ?? []).length > 0,
      maxOutput: on && route.sampling,
      // key 池路由（Kimi、OpenCode）确知收才算收，和真发时同一个判断；Grok 的线收
      temperature: on && route.sampling && (keyRoute(provider) === undefined ? row.supportsTemperature !== false : row.supportsTemperature === true),
      prompt: on && deps.promptSupported?.() === true,
    }
  }

  async function models() {
    await discover()
    // 额度池（哪个模型吃哪个池）要靠 agy 的用量输出推导：还没读到过就先读一次；读不到不影响目录本身。
    if (agyGroups.length === 0) {
      const agy = allAccounts().find((account) => account.provider === 'agy' && account.enabled && present.has(readingKey(account.provider, account.accountId)))
      if (agy !== undefined && canFetch('agy')) await freshness.forceFresh([{ provider: 'agy', accountId: agy.accountId }]).catch(() => { /* 原因已记进读数的 lastError */ })
    }
    const settings = state.settings.get()
    /** @type {Record<string, { catalog?: any[] | null, catalogError?: string | null, local?: any[], fallback?: any[], addable?: any[] }>} */
    const sources = {}
    for (const info of PROVIDERS) {
      const result = await catalogOf(info.id)
      sources[info.id] = {
        catalog: 'models' in result && result.models !== undefined ? result.models : null,
        catalogError: 'error' in result ? result.error : null,
        ...('fallback' in result && result.fallback !== undefined ? { fallback: result.fallback } : {}),
        ...('addable' in result && result.addable !== undefined ? { addable: result.addable } : {}),
        local: localModelsOf(settings, info.id),
      }
    }
    const built = buildModels({ now: now(), sources, disabled: settings.disabledModels, limits: effectiveLimits(), allowlist: settings.allowlist })
    // 启停在本模块自己的路由上照办：停用的模型不列，直接请求拒绝（forge-grok、forge-chatgpt-codex 经 acquireNative 与 usableModels，
    // forge-kimi、forge-opencode 经 key 池）。DSH 自己的路由（如 kimi-coding、deepseek-official）与官方 runtime 不看它，在那里只是登记。
    // 每家的 enforcedOn 写出这一家照办的本模块路由，空的就是只登记；如实告诉调用方，不假装已经拦住，也不把拦住的说成只登记。
    const ownRoutes = Array.isArray(deps.ownRoutes) ? deps.ownRoutes : []
    return {
      ...built,
      providers: built.providers.map((provider) => {
        const custom = new Set(localModelsOf(settings, provider.id).map((entry) => entry.id))
        return {
          ...provider,
          models: provider.models.map((row) => {
            const actualModel = actualModelOf(settings, provider.id, row.id)
            const family = familyOf(actualModel)
            return { ...row, family, familyMascot: mascotOfFamily(family), actualModel, efforts: row.efforts ?? [], defaultEffort: row.defaultEffort ?? null, supports: supportsOf(provider.id, row), custom: custom.has(row.id) }
          }),
          enforcedOn: ownRoutes.filter((route) => canonicalProviderId(route) === provider.id),
        }
      }),
      // 人设的参数，按实际模型；上面每一行写的都是目录的真实值，不混进人设的。
      modelSettings: modelSettingsOf(settings),
    }
  }

  // ── 对外方法 ───────────────────────────────────────────────────────────

  /** 这几个号里过了期的读数各在后台读一次（调用了就算有人在看）。 @param {readonly import('../store/state.js').AccountRecord[]} accounts */
  function touch(accounts) {
    for (const account of accounts) {
      if (!account.enabled || !present.has(readingKey(account.provider, account.accountId))) continue
      // 响应头刚确认过的读数算新的：不为它再去读一次 wham/usage。
      const current = currentReading(account.provider, account.accountId)
      freshness.touch({ provider: account.provider, accountId: account.accountId, fetchedAt: current?.fetchedAt ?? null, windows: current?.windows ?? [] })
    }
  }

  async function inventory() {
    await discover()
    touch(allAccounts())
    return snapshot()
  }

  /**
   * 强制刷新。指定了单个账号而没拿到实时读数时直接失败（不把旧值包装成成功）；
   * 批量刷新时逐个上报：refreshed / skipped（这家查不了）/ failures（查了但失败）。
   * @param {{ provider?: unknown, accountId?: unknown }} [scope]
   * @param {(record: import('../store/state.js').AccountRecord) => boolean} [skip] 这几个不用现查（盘上的还新），算进 skipped；只有接缝给
   */
  async function refresh(scope = {}, skip = () => false) {
    await discover()
    const provider = scope?.provider === undefined || scope.provider === null ? null : requireProvider(scope.provider)
    const single = typeof scope?.accountId === 'string' && scope.accountId !== ''
    const wanted = single
      ? [requireAccount({ provider: provider ?? undefined, accountId: scope.accountId })]
      : allAccounts().filter((account) => (provider === null || account.provider === provider) && account.enabled)
    const targets = wanted.filter((account) => !skip(account))
    const fetchable = targets.filter((account) => canFetch(account.provider, account.accountId) && present.has(readingKey(account.provider, account.accountId)))
    const skipped = wanted.filter((account) => !fetchable.includes(account)).map((account) => ({ provider: account.provider, accountId: account.accountId }))
    if (single && targets.length > 0 && fetchable.length === 0) {
      throw new ServiceError(ERROR_CODES.QUOTA_UNAVAILABLE, '这个账号的额度没有可以现查的官方接口', { provider: targets[0].provider, accountId: targets[0].accountId })
    }
    const results = await Promise.allSettled(fetchable.map((account) => freshness.forceFresh([{ provider: account.provider, accountId: account.accountId }])))
    const refreshed = []
    const failures = []
    results.forEach((result, index) => {
      const target = { provider: fetchable[index].provider, accountId: fetchable[index].accountId }
      if (result.status === 'fulfilled') return refreshed.push(target)
      const detail = /** @type {any} */ (result.reason)?.failures?.[0]
      failures.push({ ...target, code: detail?.code ?? ERROR_CODES.QUOTA_REFRESH_FAILED, message: detail?.message ?? String(/** @type {any} */ (result.reason)?.message ?? result.reason) })
    })
    if (single && failures.length > 0) {
      const known = Object.prototype.hasOwnProperty.call(ERROR_CODES, failures[0].code) ? failures[0].code : ERROR_CODES.QUOTA_REFRESH_FAILED
      throw new ServiceError(known, failures[0].message, { provider: failures[0].provider, accountId: failures[0].accountId })
    }
    return { ok: failures.length === 0, refreshed, skipped, failures, inventory: snapshot() }
  }

  /**
   * @param {import('../store/state.js').AccountRecord} record
   * @param {(account: import('../store/state.js').AccountRecord) => import('../store/state.js').AccountRecord} patch
   */
  function patchAccount(record, patch) {
    return state.accounts.update((file) => ({
      ...file,
      accounts: file.accounts.map((account) => (account.provider === record.provider && account.accountId === record.accountId ? patch(account) : account)),
    }))
  }

  // ── 登录 ───────────────────────────────────────────────────────────────

  /** 路径是不是在本插件为账号建目录的地方之内（删目录前必须确认）。 @param {string} path */
  const insideAccountsDir = (path) => { const full = resolve(path); return full !== accountsDir && full.startsWith(accountsDir + sep) }

  /** 一个新账号的缺省名字：「Claude 2」这样。 @param {string} provider */
  function nextLabel(provider) {
    const name = providerInfo(provider)?.name ?? provider
    const taken = new Set(allAccounts().filter((account) => account.provider === provider).map((account) => account.label))
    for (let n = taken.size + 1; ; n += 1) { const label = name + ' ' + n; if (!taken.has(label)) return label }
  }

  /**
   * 重新登录前，这个账号原来是谁：原生账号读凭据包里的身份（不含令牌）；读不出（凭据已经没了）或是旧账号，就只按邮箱核对；
   * 连邮箱都没有就不核对（undefined）。
   * @param {import('../providers/runtime/index.js').RuntimeProviderM1} runtime @param {import('../store/state.js').AccountRecord} record
   */
  async function expectedIdentity(runtime, record) {
    if (typeof runtime.identity === 'function' && isSecretRecord(record)) {
      const accessor = accessorFor(record)
      try {
        const known = accessor === undefined ? null : await runtime.identity({ accessor })
        if (known !== null && known !== undefined) return known
      } catch (error) {
        warn('forge-subscription: 读不出要重新登录的账号原来的身份，改按邮箱核对', error)
      }
    }
    return typeof record.email === 'string' && record.email !== '' ? { email: record.email } : undefined
  }

  /**
   * 这个池里已经是这个人的原生账号（凭据包里的身份对得上）；没有就是 undefined。新登录据此并进已有账号，不登记第二个。
   * @param {import('../providers/runtime/index.js').RuntimeProviderM1} runtime @param {string} provider @param {string} pool @param {Record<string, unknown>} loggedIn
   */
  async function sameAccountIn(runtime, provider, pool, loggedIn) {
    if (typeof runtime.identity !== 'function' || typeof runtime.sameAccount !== 'function') return undefined
    for (const record of allAccounts()) {
      if (record.provider !== provider || poolOf(record) !== pool || !isSecretRecord(record)) continue
      const accessor = accessorFor(record)
      if (accessor === undefined) continue
      let known
      try {
        known = await runtime.identity({ accessor })
      } catch {
        continue
      }
      if (known !== null && known !== undefined && runtime.sameAccount(known, loggedIn)) return record
    }
    return undefined
  }

  /**
   * 发起一次登录：调起这家官方工具自己的登录流程，把链接、设备码交给面板，把面板贴回的代码交给官方工具。
   * 带 accountId 是给已有账号重新登录；不带是新增一个账号（为它建一个专用目录；secret 型不建目录，只生成一个 id）。
   * secret 型登录成功后，登录结果（凭据包）写进 DSH 凭据库，账号登记里只记引用名；重新登录覆盖同一个引用名。
   * @param {{ provider?: unknown, method?: unknown, accountId?: unknown, label?: unknown }} body
   */
  async function loginStart(body) {
    await discover()
    const existing = typeof body?.accountId === 'string' && body.accountId !== '' ? requireAccount(body) : undefined
    const provider = existing?.provider ?? requireProvider(body?.provider)
    const runtime = runtimeProvider(provider)
    if (runtime?.login === undefined) throw new ServiceError(ERROR_CODES.ACTION_UNSUPPORTED, '这家用的是 API key，不走登录流程')
    if (existing !== undefined && existing.source.kind !== 'runtime-slot') throw new ServiceError(ERROR_CODES.ACTION_UNSUPPORTED, '这个账号用的是 API key，不走登录流程')
    if (body?.method === 'api-key') throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'API key 不走登录流程，直接填 key')
    const methods = loginMethods(provider, existing)
    if (methods.length === 0) throw new ServiceError(ERROR_CODES.ACTION_UNSUPPORTED, loginReady.get(provider) === false ? '这台机器上没有装这家的官方 CLI' : '这家此刻没有可用的登录方式')
    const method = body?.method === undefined || body.method === null ? methods[0].id : String(body.method)
    if (!methods.some((entry) => entry.id === method)) throw new ServiceError(ERROR_CODES.BAD_REQUEST, '这里不能用这种登录方式：' + method, { methods: methods.map((entry) => entry.id) })

    const secret = runtime.storage === 'secret'
    // 这种方式登录的账号进哪个池（没有池的供应商是 null）。
    const declared = runtime.login.methods.find((entry) => entry.id === method)
    const pool = typeof declared?.pool === 'string' && poolInfo(provider, declared.pool) !== null ? declared.pool : null
    // 旧版经官方 CLI 登记的这家账号（Grok；没有本插件的那一条凭据）：重新登录等于换成一个新的原生账号，成功后旧的那条随之拿掉。
    const legacy = secret && existing !== undefined && !isSecretRecord(existing)
    /** 这次登录会登记一个新账号（登录没成就不留下它）。登进来的人在这个池里已经有原生账号时，改成给那个账号重新登录。 */
    let fresh = existing === undefined || legacy
    // 新账号：先建它的专用目录；登录没成就删掉。secret 型没有目录，槽只是一个生成的 id。
    /** @type {string | null} */
    let created = null
    /** 这次登录新写进凭据库、登录没成时要撤掉的引用名。 @type {string | null} */
    let storedRef = null
    let registered = false
    /** @type {string} */
    let slot
    if (existing !== undefined && existing.source.kind === 'runtime-slot' && !legacy) {
      slot = existing.source.slot
    } else if (secret) {
      slot = randomBytes(6).toString('hex')
    } else {
      slot = join(accountsDir, provider, randomBytes(4).toString('hex'))
      await mkdir(slot, { recursive: true, mode: 0o700 })
      created = slot
    }
    const askedLabel = typeof body?.label === 'string' && body.label.trim() !== '' ? body.label.trim().slice(0, 80) : undefined
    let label = askedLabel ?? existing?.label ?? nextLabel(provider)
    let identity = 'slot:' + slot
    let accountId = accountIdFor(provider, identity)
    // 重新登录时这个账号原来是谁：驱动据此核对，登进来的不是同一个人就拒绝，凭据库原样不动（只给认得身份的原生接入）。
    const expect = existing !== undefined && typeof runtime.identity === 'function' ? await expectedIdentity(runtime, existing) : undefined

    const login = logins.start({
      provider,
      method,
      accountId: existing?.accountId ?? null,
      key: provider + ':' + (existing?.accountId ?? 'new'),
      ...(typeof declared?.hint === 'string' ? { hint: declared.hint } : {}),
      ...(pool === null ? {} : { pool }),
      start: (update) => /** @type {NonNullable<typeof runtime.login>} */ (runtime.login).start(slot, method, update, { spawnTerminal: deps.spawnTerminal?.(), ...(expect === undefined ? {} : { expect }) }),
      complete: async (result) => {
        const loggedIn = /** @type {any} */ (result).identity === undefined ? undefined : { ...(/** @type {any} */ (result).identity), ...(result.account?.email === undefined ? {} : { email: result.account.email }) }
        /** 新凭据写进哪个账号：重新登录是原来那个；新登录的人在这个池里已经有原生账号，就是那个。 @type {import('../store/state.js').AccountRecord | undefined} */
        let target = existing !== undefined && !legacy ? existing : undefined
        // 驱动已经核对过；这里再核一次，任何一层漏了都不拿别人的凭据盖掉这个账号。
        if (target !== undefined && expect !== undefined && loggedIn !== undefined && typeof runtime.sameAccount === 'function' && !runtime.sameAccount(expect, loggedIn)) {
          throw new Error('登录的是另一个账号，没有覆盖这个账号的凭据；要添加它，请新增账号')
        }
        if (target === undefined && secret && pool !== null && loggedIn !== undefined) {
          target = await sameAccountIn(runtime, provider, pool, loggedIn)
          if (target !== undefined && target.source.kind === 'runtime-slot') {
            slot = target.source.slot
            identity = target.identity
            accountId = target.accountId
            label = askedLabel ?? target.label
            fresh = false
          }
        }
        /** @type {string | undefined} */
        let tokenRef = target?.source.kind === 'runtime-slot' ? target.source.tokenRef : undefined
        if (secret || method === 'token') {
          if (typeof result.secret !== 'string' || result.secret === '') throw new Error(secret ? '登录没有给出凭据' : '官方工具没有给出 token')
          const credentials = deps.credentials()
          if (typeof credentials?.set !== 'function') throw new Error('这个 DSH 的凭据库不能写')
          const newRef = tokenRef === undefined
          tokenRef = tokenRef ?? (secret ? secretRefFor(provider, slot) : 'FORGE_SUBSCRIPTION_CLAUDE_TOKEN_' + basename(slot).toUpperCase().replace(/[^A-Z0-9]/g, '_'))
          // 换代与 set 之间不 await：还在跑的刷新拿着的旧读写口从此写不进来，不会用旧的一串盖掉这次登录。
          if (secret) nextGeneration(tokenRef)
          await storeSecret(credentials, tokenRef, result.secret)
          if (newRef) storedRef = tokenRef
          // 新凭据先写进去，再让供应商丢掉内存里这个账号的旧状态（未写回的旧令牌、目录缓存）。
          if (secret) runtime.forget?.(accountId)
        }
        /** @type {import('../store/state.js').AccountSource} */
        const source = {
          kind: 'runtime-slot', slot, auth: method,
          ...(slot === DEFAULT_SLOT ? {} : { managed: target === undefined ? true : (target.source.kind === 'runtime-slot' && target.source.managed === true) }),
          ...(tokenRef === undefined ? {} : { tokenRef }),
          ...(pool === null ? {} : { pool }),
        }
        const key = readingKey(provider, accountId)
        const at = now()
        await state.accounts.update((file) => {
          const next = upsertDiscovered(
            { ...file, removed: file.removed.filter((entry) => entry !== key) },
            { provider, accountId, identity, label, source, ...(result.account?.email === undefined ? {} : { email: result.account.email }), ...(result.account?.plan === undefined ? {} : { plan: result.account.plan }) },
            at,
          )
          // 新登录进一个池、池里没有别的启用账号：它就是这个池的当前账号（用户刚亲手登录它，等于选了它）。别的情况不动置顶。
          return fresh ? pinOnFirstLogin(next, { provider, accountId }, at) : next
        })
        present.add(key)
        registered = true
        // 重新登录过了：之前因为登录失效记下的冷却不再成立（额度、限流的冷却照旧）。
        selector.clearCooldown({ provider, accountId, reasons: [FAILURE.AUTH, FAILURE.INVALID_CREDENTIAL, FAILURE.MISSING_CREDENTIAL] })
        seam?.relogged(provider, accountId)
        await clearBridgeAuthLost(provider, accountId)
        // 向官方工具再确认一次：读这个账号。它说没登录，这次登录就不算成。别的读取失败不算登录失败（比如长期 token 读不了额度）。
        try {
          await fetchOne({ provider, accountId })
        } catch (/** @type {any} */ error) {
          if (error?.code === ERROR_CODES.QUOTA_AUTH_REQUIRED) {
            if (fresh) { await dropAccount(provider, accountId); registered = false }
            throw new Error((secret ? '这家仍然不认这次登录：' : '官方工具仍然说没有登录：') + String(error.message ?? error))
          }
        }
        if (legacy && existing !== undefined) await retireLegacy(existing)
        // 这一家只有这一个启用账号、又从没有切号记录：给它置顶（G5；只在桥开着时）。下面的通知让桥看到新的当前号。
        if (provider === CLAUDE) await pinOnlyClaudeAccount()
        notifyAccounts(provider)
        return { accountId, inventory: snapshot() }
      },
      abandon: async () => {
        if (created !== null && !registered && insideAccountsDir(created)) await rm(created, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
        if (storedRef !== null && !registered) {
          if (secret) nextGeneration(storedRef)
          await storeSecret(deps.credentials(), storedRef, null)
          if (secret) runtime.forget?.(accountId)
        }
      },
    })
    return { ok: true, login }
  }

  /** 把一个账号从登记表、读数表、冷却表里拿掉。 @param {string} provider @param {string} accountId @param {boolean} [remember] 记进「已移除」名单，发现逻辑不再把它加回来 */
  async function dropAccount(provider, accountId, remember = false) {
    const key = readingKey(provider, accountId)
    await state.accounts.update((file) => ({
      ...file,
      accounts: file.accounts.filter((account) => !(account.provider === provider && account.accountId === accountId)),
      removed: !remember || file.removed.includes(key) ? file.removed : [...file.removed, key],
    }))
    await state.readings.update((file) => {
      if (!(key in file.readings)) return file
      const { [key]: _dropped, ...rest } = file.readings
      return { ...file, readings: rest }
    })
    present.delete(key)
    headerQuota.delete(key)
    selector.clearCooldown({ provider, accountId })
  }

  /**
   * 拿掉一个账号，连同插件替它建的东西：专用目录、它在凭据库里的那一条（长期 token 或原生登录的凭据包）、供应商内存里的状态。
   * 缺省登录与凭据库里的 key 不是插件建的：只从面板里拿掉并记住（发现逻辑不再加回来），不动官方工具的登录、不删 key。
   * 原生账号若供应商能注销（chatgpt）：本地先删干净，再拿删之前读出的凭据去服务端注销；没能确认时返回要告诉用户的那句话。
   * @param {import('../store/state.js').AccountRecord} record
   * @returns {Promise<{ ok: true } | { ok: false, message: string } | undefined>} 注销的结果；没有注销这一步时是 undefined
   */
  async function discardAccount(record) {
    const secretAccount = isSecretRecord(record)
    const owned = record.source.kind === 'runtime-slot' && (record.source.managed === true || secretAccount)
    const runtime = runtimeProvider(record.provider)
    /** 删之前读出的凭据（只交给供应商的注销，别处不留）。 @type {string | undefined} */
    let revocable
    if (secretAccount && typeof runtime?.revoke === 'function') {
      try { revocable = await accessorFor(record)?.read() } catch (error) { warn('forge-subscription: 移除前读不出凭据，跳过注销', error) }
    }
    // 先换代：此刻还在跑的刷新拿着的读写口从此写不进来，不会在 unset 之后把凭据写回去。
    if (secretAccount && record.source.kind === 'runtime-slot' && typeof record.source.tokenRef === 'string') nextGeneration(record.source.tokenRef)
    await dropAccount(record.provider, record.accountId, !owned)
    if (record.source.kind !== 'runtime-slot' || !owned) return undefined
    if (typeof record.source.tokenRef === 'string') await storeSecret(deps.credentials(), record.source.tokenRef, null).catch((error) => warn('forge-subscription: 删除凭据库里的登录凭据失败', error))
    if (secretAccount) {
      try { runtime?.forget?.(record.accountId) } catch (error) { warn('forge-subscription: 清理账号的内存状态失败', error) }
    } else if (insideAccountsDir(record.source.slot)) {
      // 包括旧版为这家账号建的官方 CLI 目录（里面有它的登录状态）。
      await rm(record.source.slot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch((error) => warn('forge-subscription: 删除账号目录失败', error))
    }
    if (revocable === undefined || typeof runtime?.revoke !== 'function') return undefined
    try {
      return await runtime.revoke(revocable)
    } catch {
      return { ok: false, message: '远端没有确认注销，本地凭据已经清掉' }
    }
  }

  /** 旧版登记的账号（Grok 经官方 CLI 的）重新登录成了原生账号之后，拿掉旧的那条。 @param {import('../store/state.js').AccountRecord} record */
  async function retireLegacy(record) {
    try {
      await discardAccount(record)
    } catch (error) {
      warn('forge-subscription: 拿掉旧版登记的账号失败', error)
    }
  }

  /**
   * 在面板里填一把 API key：写进 DSH 凭据库（本插件不保存它），然后读一次确认它能用。
   * 带 accountId 是换掉那个账号的 key；不带是新增。
   * @param {{ provider?: unknown, value?: unknown, accountId?: unknown }} body
   */
  async function credentialsSet(body) {
    await discover()
    const existing = typeof body?.accountId === 'string' && body.accountId !== '' ? requireAccount(body) : undefined
    const provider = existing?.provider ?? requireProvider(body?.provider)
    if (keyProvider(provider) === undefined || (existing !== undefined && existing.source.kind !== 'credential-ref')) throw new ServiceError(ERROR_CODES.ACTION_UNSUPPORTED, '这家不用 API key')
    const credentials = deps.credentials()
    if (typeof credentials?.set !== 'function') throw new ServiceError(ERROR_CODES.ACTION_UNSUPPORTED, '这个 DSH 的凭据库不能写')
    const value = typeof body?.value === 'string' ? body.value.trim() : ''
    if (!API_KEY_VALUE.test(value)) throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'key 不能为空，也不能带空白')
    const ref = existing !== undefined && existing.source.kind === 'credential-ref' ? existing.source.ref : freeRefs.get(provider)
    if (typeof ref !== 'string' || !CREDENTIAL_REF.test(ref)) throw new ServiceError(ERROR_CODES.BAD_REQUEST, '这家能放的 key 已经放满了')
    const accountId = accountIdFor(provider, 'ref:' + ref)
    // 有 key 池的一家（Kimi）：新加的 key 不拿引用名当名字，起「Kimi 2」这样的名字（在新记录出现之前算，不把它自己算进去）。
    const pooled = keyPoolOf(provider) !== null
    const fresh = existing === undefined && findRecord(provider, accountId) === undefined
    const label = pooled && fresh ? nextLabel(provider) : null
    await credentials.set(ref, value)
    seam?.relogged(provider, accountId)
    const key = readingKey(provider, accountId)
    await state.accounts.update((file) => (file.removed.includes(key) ? { ...file, removed: file.removed.filter((entry) => entry !== key) } : file))
    await discover()
    if (label !== null) {
      await state.accounts.update((file) => (file.accounts.some((account) => account.provider === provider && account.accountId === accountId && account.label === ref)
        ? { ...file, accounts: file.accounts.map((account) => (account.provider === provider && account.accountId === accountId ? { ...account, label } : account)) }
        : file))
    }
    try {
      if (canFetch(provider, accountId)) await fetchOne({ provider, accountId })
    } catch (/** @type {any} */ error) {
      // 新填的 key 被这家明确拒绝：撤掉它，把这家的原话交回去。换 key 的情况撤不回旧值，只报错。
      if (error?.code === ERROR_CODES.QUOTA_AUTH_REQUIRED) {
        if (existing === undefined && typeof credentials.unset === 'function') {
          await credentials.unset(ref).catch((unsetError) => warn('forge-subscription: 撤销被拒绝的 key 失败', unsetError))
          await dropAccount(provider, accountId)
          await discover()
        }
        // key 池的成员变过（新 key 登记了又撤掉）：让 DSH 重新列这一家路由的模型。
        if (pooled && existing === undefined) notifyAccounts(provider)
        throw new ServiceError(ERROR_CODES.QUOTA_AUTH_REQUIRED, String(error.message ?? error))
      }
    }
    if (pooled) {
      // 新 key 进了一个没有别的启用账号的池：它就是这个池的当前 key（记 by 'login'）；池里还有别的就不动置顶。
      if (fresh) await state.accounts.update((file) => pinOnFirstLogin(file, { provider, accountId }, now()))
      // 换了 key：这个号之前因为 key 被拒、取不到记下的冷却不再成立（额度的冷却照旧），不然换过的 key 也要等满一小时。
      if (existing !== undefined) selector.clearCooldown({ provider, accountId, reasons: [FAILURE.AUTH, FAILURE.INVALID_CREDENTIAL, FAILURE.MISSING_CREDENTIAL] })
      // 填 key 是 key 进号池的主要路：让 DSH 重新列这一家路由的模型（第一把 key 进来之前，那条路由没有能用的 key）。
      notifyAccounts(provider)
    }
    return { ok: true, accountId, inventory: snapshot() }
  }

  /** 把一把 key 从 DSH 凭据库里删掉（环境变量里的同名值不归这里管）。 @param {{ accountId?: unknown, provider?: unknown }} body */
  async function credentialsUnset(body) {
    const record = requireAccount(body ?? {})
    if (record.source.kind !== 'credential-ref') throw new ServiceError(ERROR_CODES.ACTION_UNSUPPORTED, '这个账号不是 API key')
    const credentials = deps.credentials()
    if (typeof credentials?.unset !== 'function') throw new ServiceError(ERROR_CODES.ACTION_UNSUPPORTED, '这个 DSH 的凭据库不能写')
    await credentials.unset(record.source.ref)
    // 删的是 key 池的当前 key：同「移除」，记下人取消过这个池的当前 key（须在拿掉账号之前看它是不是当前）。
    await noteCurrentCleared(record)
    await dropAccount(record.provider, record.accountId)
    await discover()
    // key 池的成员少了一把（删了最后一把，这一家路由就没有能用的 key 了）：让 DSH 重新列模型。
    if (keyPoolOf(record.provider) !== null) notifyAccounts(record.provider)
    return { ok: true, inventory: snapshot() }
  }

  /**
   * @param {string} action ACCOUNT_ACTIONS 之一
   * @param {Record<string, unknown>} body
   */
  async function accountAction(action, body) {
    if (!ACCOUNT_ACTIONS.includes(action)) throw new ServiceError(ERROR_CODES.BAD_REQUEST, '不支持的账号动作：' + action)
    // 重新登录与新增账号都是一次登录会话（不带 accountId 就是新增）。
    if (action === 'relogin') return loginStart(body ?? {})
    const record = requireAccount(body ?? {})
    /** 移除时注销的结果（只有能注销的原生账号才有）。 @type {{ ok: true } | { ok: false, message: string } | undefined} */
    let revoke
    if (action === 'unpin' || action === 'disable' || action === 'remove') await noteCurrentCleared(record)
    switch (action) {
      // 启停与置顶会改变原生路由的目录（没有启用账号时它是空的；目录取自置顶的那个），所以都要通知。
      case 'pin':
        // 「设为当前」：置顶这个，同时取消同一家、同一个池里其它账号的置顶（没有池的供应商整家一组，和以前一样）；记一条切号记录。
        await applyCurrent(record, 'panel')
        break
      case 'unpin':
        await patchAccount(record, (account) => ({ ...account, pinned: false }))
        notifyAccounts(record.provider)
        break
      case 'disable':
        await patchAccount(record, (account) => ({ ...account, enabled: false, pinned: false }))
        notifyAccounts(record.provider)
        break
      case 'enable':
        await patchAccount(record, (account) => ({ ...account, enabled: true }))
        notifyAccounts(record.provider)
        break
      case 'rename': {
        const label = typeof body.label === 'string' ? body.label.trim() : ''
        const multiplier = body.multiplier === undefined ? undefined : Number(body.multiplier)
        if (label === '' && multiplier === undefined) throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'label 必填')
        if (label.length > 80) throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'label 不能超过 80 个字符')
        if (multiplier !== undefined && !(Number.isFinite(multiplier) && multiplier > 0 && multiplier <= 100)) throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'multiplier 必须是 0 到 100 之间的正数')
        await patchAccount(record, (account) => ({ ...account, ...(label === '' ? {} : { label }), ...(multiplier === undefined ? {} : { multiplier }) }))
        break
      }
      case 'remove':
        revoke = await discardAccount(record)
        notifyAccounts(record.provider)
        break
      default:
        break
    }
    return { ok: true, accountId: record.accountId, ...(revoke === undefined ? {} : { revoke }), inventory: snapshot() }
  }

  /**
   * 把一个账号设为它所在池的当前账号（同一家、同一个池里别的取消置顶），记一条切号记录，通知 DSH 重新列模型。
   * 只用当前号的池（不换号的池、key 池）里，停用的号不能设为当前（停用的号置顶了也不算当前号，设了等于没设：key 池的路由随之每个请求都失败）。
   * @param {import('../store/state.js').AccountRecord} record @param {'panel' | 'leader'} by
   * @param {string} [actorSessionId] leader 切号时调用的那个会话，记进切号记录
   * @returns {Promise<string | null>} 之前的当前账号
   */
  async function applyCurrent(record, by, actorSessionId) {
    const pool = poolOf(record)
    if (!record.enabled && onlyCurrentPool(record)) {
      const keyed = pool !== null && pool === keyPoolOf(record.provider)
      throw new ServiceError(ERROR_CODES.ACTION_UNSUPPORTED, keyed ? '这把 key 已停用：先启用它，再设为当前' : '这个账号已停用：先启用它，再设为当前')
    }
    const from = currentOfPool(allAccounts(), record.provider, pool)?.accountId ?? null
    await state.accounts.update((file) => pinAccount(file, { provider: record.provider, accountId: record.accountId }, { by, at: now(), ...(actorSessionId === undefined ? {} : { actorSessionId }) }))
    notifyAccounts(record.provider)
    return from
  }

  /** @param {{ provider?: unknown, enabled?: unknown }} body */
  async function setAutoSwitch(body) {
    const provider = requireProvider(body?.provider)
    if (typeof body?.enabled !== 'boolean') throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'enabled 必须是布尔值')
    await state.settings.update((file) => (file.autoSwitch[provider] === body.enabled ? file : { ...file, autoSwitch: { ...file.autoSwitch, [provider]: body.enabled } }))
    return { ok: true, provider, autoSwitch: state.autoSwitch(provider), autoSwitchOwn: state.autoSwitchOwn(provider), inventory: snapshot() }
  }

  /**
   * 启用、停用模型：一个（{ provider, model }）或一批（{ targets: [{ provider, model }] }，一次写盘；有一个不合法就一个也不改）。
   * @param {{ provider?: unknown, model?: unknown, targets?: unknown }} body @param {boolean} enabled
   */
  async function setModel(body, enabled) {
    const many = body?.targets !== undefined
    if (many && (!Array.isArray(body.targets) || body.targets.length === 0 || body.targets.length > MAX_TARGETS)) throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'targets 必须是 1～' + MAX_TARGETS + ' 个 { provider, model }')
    const targets = (many ? /** @type {any[]} */ (body.targets) : [body]).map((target) => ({ provider: requireProvider(target?.provider), model: typeof target?.model === 'string' ? target.model : '' }))
    await state.settings.update((file) => {
      const next = targets.reduce((disabled, target) => setModelEnabled(disabled, target.provider, target.model, enabled), file.disabledModels)
      return JSON.stringify(next) === JSON.stringify(file.disabledModels) ? file : { ...file, disabledModels: next }
    })
    // 原生路由只列启用的模型：让 DSH 重新列一次。
    for (const provider of new Set(targets.map((target) => target.provider))) notifyAccounts(provider)
    return { ok: true, ...(many ? { targets } : targets[0]), enabled, models: await models() }
  }

  // ── 「模型与提供商」页的写接口（只经面板路由）──────────────────────────

  /** 改一个实际模型的参数（几家共用一份）。 @param {{ model?: unknown, patch?: unknown }} body */
  async function setModelSettings(body) {
    const model = requireModelId(body?.model, 'model')
    await state.settings.update((file) => ({ ...file, modelSettings: patchModelSettings(file, model, body?.patch) }))
    for (const provider of Object.keys(SETTINGS_ROUTES)) notifyAccounts(provider)
    return { ok: true, model, models: await models() }
  }

  /** 一家的一个请求名归到哪个实际模型；model 为 null 或就是请求名是恢复同名。 @param {{ provider?: unknown, request?: unknown, model?: unknown }} body */
  async function setModelMapping(body) {
    const provider = requireProvider(body?.provider)
    const request = requireModelId(body?.request, 'request')
    if (body?.model === undefined) throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'model 必填：实际模型的 id，或 null（恢复同名）')
    const model = body.model === null ? null : requireModelId(body.model, 'model')
    await state.settings.update((file) => ({ ...file, modelMappings: mapped(file, provider, request, model === request ? null : model) }))
    notifyAccounts(provider)
    return { ok: true, provider, request, model: model ?? request, models: await models() }
  }

  /** 换掉一条映射之后的整张表。 @param {any} file @param {string} provider @param {string} request @param {string | null} model */
  function mapped(file, provider, request, model) {
    const all = Object.fromEntries(PROVIDERS.map((info) => [info.id, mappingsOf(file, info.id)]).filter(([, table]) => Object.keys(table).length > 0))
    const table = withEntry(mappingsOf(file, provider), request, model)
    return withEntry(all, provider, Object.keys(table).length === 0 ? null : table)
  }

  /**
   * 手动加、删一个模型。只有本模块自己的路由照办的几家能加；OpenCode 只能加线上清单里有的（协议与地址要照那一条，猜不得）。
   * 删掉时一并删它的映射与停用记录；参数按实际模型存着，别家可能也在用，不删。
   * @param {{ provider?: unknown, model?: unknown, contextWindow?: unknown, remove?: unknown }} body
   */
  async function setCustomModel(body) {
    const provider = requireProvider(body?.provider)
    const model = requireModelId(body?.model, 'model')
    if (body?.remove !== undefined && typeof body.remove !== 'boolean') throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'remove 必须是布尔值')
    /** @param {any} file @param {any[]} list */
    const withLocals = (file, list) => ({ ...file, localModels: withEntry(file.localModels, provider, list.length === 0 ? null : list) })
    if (body?.remove === true) {
      if (!localModelsOf(state.settings.get(), provider).some((entry) => entry.id === model)) throw new ServiceError(ERROR_CODES.NOT_FOUND, '没有手动加过这个模型：' + model)
      await state.settings.update((file) => ({
        ...withLocals(file, localModelsOf(file, provider).filter((entry) => entry.id !== model)),
        modelMappings: mapped(file, provider, model, null),
        disabledModels: setModelEnabled(file.disabledModels, provider, model, true),
      }))
    } else {
      if (SETTINGS_ROUTES[provider] === undefined || !(deps.ownRoutes ?? []).includes(SETTINGS_ROUTES[provider].route)) {
        throw new ServiceError(ERROR_CODES.ACTION_UNSUPPORTED, '这家的模型不走本模块的路由，不能在这里加')
      }
      const contextWindow = requireContextWindow(body?.contextWindow)
      const known = /** @type {any} */ (await catalogOf(provider))
      const taken = [...(known.models ?? known.fallback ?? []), ...localModelsOf(state.settings.get(), provider)].some((entry) => entry.id === model)
      if (taken) throw new ServiceError(ERROR_CODES.BAD_REQUEST, '这家已经有这个模型：' + model)
      // 没有清单可查，也不替人猜：猜大了 DSH 到上游报超限之前都不压缩
      if (provider === 'kimi' && contextWindow === undefined) throw new ServiceError(ERROR_CODES.BAD_REQUEST, '加 Kimi 的模型要填上下文（contextWindow）：没有清单能查到它的真实窗口')
      if (known.addable !== undefined && !known.addable.some((/** @type {any} */ entry) => entry.id === model)) throw new ServiceError(ERROR_CODES.BAD_REQUEST, '线上清单里没有这个模型，或它的协议用不了：' + model)
      if (known.addable === undefined && provider === 'opencode') throw new ServiceError(ERROR_CODES.QUOTA_UPSTREAM_UNREACHABLE, '现在加不了：' + (known.error ?? 'OpenCode 的线上模型清单读不到'))
      await state.settings.update((file) => {
        const list = localModelsOf(file, provider)
        return list.some((entry) => entry.id === model) ? file : withLocals(file, [...list, { id: model, ...(contextWindow === undefined ? {} : { contextWindow }) }])
      })
    }
    notifyAccounts(provider)
    return { ok: true, provider, model, removed: body?.remove === true, models: await models() }
  }

  /** 「允许自动换号」总闸：关着时哪一家都不换，各家自己的开关原样留着。 @param {{ enabled?: unknown }} body */
  async function setAutoSwitchAll(body) {
    const enabled = body?.enabled
    if (typeof enabled !== 'boolean') throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'enabled 必须是布尔值')
    await state.settings.update((file) => (file.autoSwitchAll === enabled ? file : { ...file, autoSwitchAll: enabled }))
    return { ok: true, autoSwitchAll: state.autoSwitchAll(), inventory: snapshot() }
  }

  /** 最近几天的用量。每行补上归哪一家（认不出是 null）、实际模型与大系列。 @param {{ days?: unknown }} query */
  async function usage(query) {
    const days = Number(query?.days ?? 1)
    if (!USAGE_DAYS.includes(days)) throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'days 只能是 ' + USAGE_DAYS.join('、'))
    if (deps.usage === undefined) return { since: null, days, rows: [] }
    const read = await deps.usage.read(days)
    const settings = state.settings.get()
    return {
      ...read,
      since: read.since === null ? null : new Date(read.since).toISOString(),
      rows: read.rows.map((row) => {
        const provider = canonicalProviderId(row.route)
        const actualModel = provider === null ? row.model : actualModelOf(settings, provider, row.model)
        const family = familyOf(actualModel)
        return { ...row, provider, actualModel, family, familyMascot: mascotOfFamily(family) }
      }),
    }
  }

  /** @param {{ limits?: unknown, allowlist?: unknown }} body */
  async function setPolicy(body) {
    await state.settings.update((file) => ({
      ...file,
      ...(body?.limits === undefined ? {} : { limits: normalizeLimits(body.limits) }),
      ...(body?.allowlist === undefined ? {} : { allowlist: normalizeAllowlist(body.allowlist) }),
    }))
    // allowlist 决定原生路由与 key 池路由（forge-kimi）能列哪些模型。
    if (body?.allowlist !== undefined) {
      for (const provider of Object.keys(deps.runtimeProviders)) if (secretStorage(provider)) notifyAccounts(provider)
      for (const provider of Object.keys(keyPools)) notifyAccounts(provider)
      // 桥的路由（forge-claude）能列哪些模型也看 allowlist。
      if (!secretStorage(CLAUDE)) notifyAccounts(CLAUDE)
    }
    return { ok: true, limits: effectiveLimits(), allowlist: state.settings.get().allowlist }
  }

  /** @param {string} provider @param {string} model */
  function isModelEnabled(provider, model) {
    const id = canonicalProviderId(provider)
    return id === null ? false : !(state.settings.get().disabledModels[id] ?? []).includes(model)
  }

  /**
   * 最近一次读取说登录失效（同 core/inventory 的 needsLogin）：lastError 是 QUOTA_AUTH_REQUIRED，且晚于读数时间；或桥的请求说登录失效、
   * 还没好（bridgeAuthLostOf）。
   * @param {any} stored
   */
  const needsLoginOf = (stored) => {
    if (typeof stored?.bridgeAuthLost?.at === 'number') return true
    const lastError = stored?.lastError
    return lastError?.code === ERROR_CODES.QUOTA_AUTH_REQUIRED && typeof lastError.at === 'number'
      && (typeof stored?.fetchedAt !== 'number' || lastError.at > stored.fetchedAt)
  }

  /**
   * 把一家的账号拼成选号候选：窗口带上「此刻是否算用尽」的判定，带上账号所在的池。
   * 不换号的池里，最近一次读取说登录失效（同 core/inventory 的 needsLogin）的号标成 NEEDS_LOGIN 排除：它是唯一的候选，
   * 不能让请求一次次撞上去。自动换号的池与没有池的供应商不这样标（照旧由失败冷却来管，和 Grok 一样）。
   * 每个账号只用它自己的读数，不借同一个人别的账号的。
   * @param {string} provider
   */
  function candidatesFor(provider) {
    const at = now()
    return allAccounts().filter((account) => account.provider === provider).map((account) => {
      const stored = currentReading(account.provider, account.accountId)
      const age = ageOf(stored?.fetchedAt, at)
      // 在用超额（claude 的额度事件说 isUsingOverage，方案第 7 节第 2 条的缺省）：套餐窗口用尽了，号照常在服务，用尽不算排除它的证据。
      // 超额也用完时是明确的额度错误，照旧经失败冷却与全局切号处理。
      const overage = usingOverage(stored, at)
      const windows = (stored?.windows ?? []).map(normalizeWindow).map((window) => ({
        kind: window.kind,
        scope: window.scope ?? null,
        usedPercent: window.usedPercent,
        resetsAtMs: window.resetsAt === null ? null : Date.parse(window.resetsAt),
        exhausted: !overage && isExhaustedEvidence(window, windowAgeOf(window, age, at), at),
      }))
      const pool = poolOf(account)
      const blocked = needsLoginOf(stored) && poolRotation(provider, pool) === ROTATION.none ? EXCLUSION.needsLogin : null
      return { accountId: account.accountId, enabled: account.enabled, pinned: account.pinned, multiplier: account.multiplier, pool, blocked, windows }
    })
  }

  /**
   * 为一次模型请求选号（给之后的模型桥用）。模型被停用时直接拒绝。
   * pool 只能是自动换号的池：不换号的池（SIWC）的选号只经它自己的路由，外面的插件碰不到；不给池时 core 也会把它们的账号排除在外。
   * @param {{ provider: string, model: string, sessionId?: string, pool?: string }} request
   */
  async function acquire(request) {
    const provider = requireProvider(request?.provider)
    if (typeof request?.model !== 'string' || request.model === '') throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'model 必填')
    if (!isModelEnabled(provider, request.model)) throw new ServiceError(ERROR_CODES.UNKNOWN_MODEL, '这个模型已被停用：' + request.model)
    const pool = request?.pool === undefined || request.pool === null ? null : requirePool(provider, request.pool)
    if (pool !== null && poolRotation(provider, pool) === ROTATION.none) throw new ServiceError(ERROR_CODES.ACTION_UNSUPPORTED, '这个池不自动换号，只能经它自己的模型路由用')
    await discover()
    return selector.begin({
      provider,
      model: request.model,
      sessionId: request.sessionId,
      candidates: candidatesFor(provider),
      allowlist: state.settings.get().allowlist,
      limits: effectiveLimits(),
      ...(pool === null ? {} : { pool }),
      origin: EXTERNAL_BINDING,
    })
  }

  /**
   * 对外的绑定方法（ctx.forgeSubscription 的 failBeforeOutput、failAfterOutput、commit）只认对外的 acquire 开的绑定：
   * 原生路由的绑定（不换号的池也在内）外面的插件碰不到——不能替它记冷却、提交或放掉，免得从外面把一个池锁住。
   * 没有这个绑定与不是对外开的，给同一个错误（不透露原生绑定在不在）。
   * @param {unknown} bindingId
   * @returns {string}
   */
  function externalBinding(bindingId) {
    if (typeof bindingId !== 'string' || selector.originOf(bindingId) !== EXTERNAL_BINDING) {
      throw new ServiceError(ERROR_CODES.NOT_FOUND, '没有这个绑定（只能用 acquire 给你的绑定）')
    }
    return bindingId
  }

  /** @param {string} provider @param {unknown} pool @returns {string} */
  function requirePool(provider, pool) {
    if (typeof pool !== 'string' || poolInfo(provider, pool) === null) throw new ServiceError(ERROR_CODES.BAD_REQUEST, '这一家没有这个账号池：' + String(pool), { pools: poolIdsOf(provider) })
    return pool
  }

  /**
   * 原生接入的模型路由用的选号：候选只有这家 secret 型的账号（同一家的 API key 账号、Grok 经官方 CLI 登记的旧账号走不了这条路由）。
   * 有账号池的供应商必须带池：候选只有这个池的原生账号，换不换号照池的声明（core/selection 的 begin 自己定，这里不传 rotation）。
   * 不做发现：这些账号只来自面板登录，登记表就在内存里；每一步只有内存里的查找。
   * @param {{ provider?: unknown, pool?: unknown, model?: unknown, sessionId?: unknown }} request
   */
  function acquireNative(request) {
    const provider = requireProvider(request?.provider)
    if (typeof request?.model !== 'string' || request.model === '') throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'model 必填')
    if (!isModelEnabled(provider, request.model)) throw new ServiceError(ERROR_CODES.UNKNOWN_MODEL, '这个模型已被停用：' + request.model)
    const pooled = poolIdsOf(provider).length > 0
    if (pooled && (request?.pool === undefined || request.pool === null)) throw new ServiceError(ERROR_CODES.BAD_REQUEST, provider + ' 的模型路由选号必须带账号池')
    const pool = pooled ? requirePool(provider, request.pool) : null
    const native = new Set(allAccounts().filter((account) => account.provider === provider && isSecretRecord(account) && poolOf(account) === pool).map((account) => account.accountId))
    return selector.begin({
      provider,
      model: request.model,
      ...(typeof request.sessionId === 'string' ? { sessionId: request.sessionId } : {}),
      candidates: candidatesFor(provider).filter((candidate) => native.has(candidate.accountId)),
      allowlist: state.settings.get().allowlist,
      limits: effectiveLimits(),
      ...(pool === null ? {} : { pool }),
    })
  }

  /**
   * 原生路由的上游响应头里带来的额度读数（适配器每次响应后交来，含错误响应）：和盘上的读数比，变化明显
   * （quota.js 的 quotaChanged：任一窗口用量变动 ≥ 1 个百分点、重置时刻挪了、窗口增减、用尽标记变了）或离上次写盘满 60 秒才写读数文件。
   * 模型桥每一步都会来一次，不能每步落盘。没有明显变化、又不到 60 秒时不写盘，但这一刻确认了盘上那份读数：记下确认的时刻，
   * 新鲜度从这一刻算（currentReading），读盘点时不为它再去读 wham/usage。
   * 只收原生账号的、只收窗口（点数不是余额，不进读数）；读不到窗口就什么也不记，也不算确认。
   * @param {string} provider @param {string} accountId @param {{ windows?: unknown }} quota
   */
  async function reportQuota(provider, accountId, quota) {
    const record = findRecord(provider, accountId)
    if (record === undefined || !isSecretRecord(record)) return
    const windows = Array.isArray(quota?.windows) ? /** @type {any[]} */ (quota.windows) : []
    if (windows.length === 0) return
    const key = readingKey(provider, accountId)
    const at = now()
    const stored = readingOf(provider, accountId)
    // 和盘上的那份比（它可能是 wham/usage 后来写的）：盘上的就是面板显示的、确认要担保的那一份。
    const written = typeof stored?.fetchedAt === 'number' ? stored.fetchedAt : null
    if (written !== null && !quotaChanged({ windows: stored?.windows ?? [] }, { windows }) && at - written < HEADER_QUOTA_WRITE_MS) {
      headerQuota.set(key, at)
      return
    }
    headerQuota.set(key, at)
    await writeFromRequest((file) => ({
      ...file,
      readings: { ...file.readings, [key]: { ...(file.readings[key] ?? {}), fetchedAt: at, windows, lastError: null } },
    }))
  }

  /** 请求引出来的读数改动（响应头、桥的事件、请求发现登录失效）：接缝的事件据此写来源。 @param {Parameters<typeof state.readings.update>[0]} fn */
  const writeFromRequest = (fn) => (seam === null ? state.readings.update(fn) : seam.viaRequest(() => state.readings.update(fn)))

  /**
   * 模型请求发现这个账号的登录已经失效：记进读数的 lastError，面板据此显示「需要重新登录」。
   * @param {string} provider @param {string} accountId @param {string} message 不含任何令牌
   */
  async function reportAuthLost(provider, accountId, message) {
    if (findRecord(provider, accountId) === undefined) return
    const key = readingKey(provider, accountId)
    const at = now()
    await writeFromRequest((file) => {
      const previous = file.readings[key] ?? { fetchedAt: null, windows: [] }
      return { ...file, readings: { ...file.readings, [key]: { ...previous, lastError: { code: ERROR_CODES.QUOTA_AUTH_REQUIRED, message: String(message).slice(0, 500), at } } } }
    })
  }

  /**
   * 这家原生账号里属于这个池的（pool 省略：不分池，这家全部原生账号；Grok 就是这样调的）。
   * @param {string} provider @param {string | undefined} pool
   */
  const nativeOf = (provider, pool) => allAccounts().filter((account) => account.provider === provider && isSecretRecord(account) && (pool === undefined || poolOf(account) === pool))

  /** 只在进程内给原生接入的模型路由用的方法（不进 ctx.forgeSubscription，不进任何路由）。 */
  const native = Object.freeze({
    /**
     * 这家（这个池）的原生账号（不含任何凭据）。不换号的池也全给：适配器自己只用当前那一个，其余的只用来清理目录缓存。
     * @param {string} provider @param {string} [pool]
     */
    accounts: (provider, pool) => nativeOf(provider, pool)
      .map((account) => ({ accountId: account.accountId, label: account.label, enabled: account.enabled, pinned: account.pinned, plan: account.plan ?? null })),
    /** @param {string} provider @param {string} accountId */
    accessor: (provider, accountId) => {
      const record = findRecord(provider, accountId)
      return record === undefined ? undefined : accessorFor(record)
    },
    /**
     * 这些模型里，选号此刻不会一口拒绝的那些：没在插件里停用，allowlist 也放行了至少一个这条路由能用的原生账号
     * （启用的；不换号的池只有设为当前的那一个）。
     * @param {string} provider @param {string[]} models @param {string} [pool]
     */
    usableModels: (provider, models, pool) => {
      const usable = pool === undefined
        ? nativeOf(provider, undefined).filter((account) => account.enabled)
        : routeAccounts(allAccounts(), provider, pool).filter((account) => account.enabled && isSecretRecord(account))
      const enabled = new Set(usable.map((account) => account.accountId))
      const allowlist = state.settings.get().allowlist
      return models.filter((model) => isModelEnabled(provider, model) && (!Array.isArray(allowlist?.[model]) || allowlist[model].some((accountId) => enabled.has(accountId))))
    },
    acquire: acquireNative,
    /** @param {string} bindingId @param {{ code?: string, message?: string, retryAfterMs?: number | null }} error */
    failBeforeOutput: (bindingId, error) => selector.onFailureBeforeOutput(bindingId, error),
    /** @param {string} bindingId @param {{ code?: string, message?: string, retryAfterMs?: number | null }} error */
    failAfterOutput: (bindingId, error) => selector.onFailureAfterOutput(bindingId, error),
    /** @param {string} bindingId */
    commit: (bindingId) => selector.commit(bindingId),
    /** @param {string} bindingId */
    release: (bindingId) => selector.release(bindingId),
    cooldowns: () => selector.cooldowns(),
    reportAuthLost,
    reportQuota,
    /** 选号的内部表有多大（只给测试与诊断：绑定数、会话游标数、冷却条数、响应头额度的比对表）。 */
    stats: () => ({ ...selector.stats(), headerQuota: headerQuota.size }),
  })

  /**
   * key 池（core/ids 的 keyPoolOf，Kimi 与 OpenCode 的池 key）：每家一个 KeyPool，给这一家自己的 key 池路由用，只在进程内（不进 ctx.forgeSubscription，
   * 不进任何路由）。CredentialKeyPool 选号、取 key、记失败，外面包一层 AutoSwitch 做全局切号（只在明确的额度用尽、这家开着自动切换时换当前 key）。
   * @type {Readonly<Record<string, import('../types/state.js').KeyPool>>}
   */
  const keyPools = Object.freeze(Object.fromEntries(PROVIDERS.map((info) => info.id).filter((provider) => keyPoolOf(provider) !== null && keyProvider(provider) !== undefined).map((provider) => {
    const pool = /** @type {string} */ (keyPoolOf(provider))
    const allowlist = () => state.settings.get().allowlist
    const inner = new CredentialKeyPool({
      provider,
      pool,
      selector,
      autoSwitch: () => state.autoSwitch(provider),
      accounts: allAccounts,
      candidates: () => candidatesFor(provider),
      credentials: () => deps.credentials(),
      allowlist,
      limits: effectiveLimits,
      isModelEnabled: (model) => isModelEnabled(provider, model),
      reportAuthLost: (accountId, message) => reportAuthLost(provider, accountId, message),
    })
    return [provider, new AutoSwitch({
      inner,
      provider,
      pool,
      enabled: () => state.autoSwitch(provider),
      accounts: state.accounts,
      candidates: () => candidatesFor(provider),
      cooldowns: () => selector.cooldowns(),
      allowlist,
      limits: effectiveLimits,
      now,
      onSwitched: notifyAccounts,
      onWriteError: (error) => warn('forge-subscription: 自动切换当前 key 写盘失败', error),
    })]
  })))

  // ── 桥（forge-claude）的号池 ────────────────────────────────────────────────

  /** claude 的号是不是长期 token 账号（usage 方法读不到它，额度事件是它唯一的读数来源）。 @param {import('../store/state.js').AccountRecord} record */
  const isTokenAccount = (record) => record.source.kind === 'runtime-slot' && typeof record.source.tokenRef === 'string' && record.source.tokenRef !== ''
  /** 每个 claude 登录账号最近一次为额度事件、整号用尽刷新读数的时刻（只在内存里）。 @type {Map<string, number>} */
  const claudeRefreshedAt = new Map()

  /**
   * 经已有的读额度路径刷新一个 claude 登录账号的读数（号池不等它）。桥关着、账号不在、长期 token 账号（usage 方法读不到，读了只会留一条
   * 「刷新失败」）、这家查不了时不做。失败已由 fetchOne 记进读数的 lastError。
   * @param {string} accountId
   */
  function refreshClaude(accountId) {
    const record = findRecord(CLAUDE, accountId)
    if (!bridgeOn() || record === undefined || isTokenAccount(record) || !canFetch(CLAUDE, accountId)) return Promise.resolve()
    claudeRefreshedAt.set(accountId, now())
    return freshness.forceFresh([{ provider: CLAUDE, accountId }])
  }

  /**
   * token 账号的额度事件窗口并进已有的读数（claudeRateLimit）：事件提到的窗口（同一 windowKey）换成事件的；没提到的留着，带上它自己的时刻
   * （已经带着的照旧，没带的取它所在那份读数的 fetchedAt），过了重置时刻的去掉（没有重置时刻的留着，靠时刻变老）。
   * @param {{ fetchedAt?: number | null, windows?: any[] }} previous @param {import('./runtime-pool.js').EventWindow[]} windows @param {number} at
   */
  function mergeEventWindows(previous, windows, at) {
    const named = new Set(windows.map((window) => windowKey(window)))
    const kept = (Array.isArray(previous.windows) ? previous.windows : []).filter((window) => {
      if (window === null || typeof window !== 'object' || named.has(windowKey(window))) return false
      const resets = typeof window.resetsAt === 'string' ? Date.parse(window.resetsAt) : Number.NaN
      return Number.isNaN(resets) || resets > at
    }).map((window) => {
      const own = typeof window.fetchedAt === 'number' && Number.isFinite(window.fetchedAt) ? window.fetchedAt : previous.fetchedAt
      return typeof own === 'number' && Number.isFinite(own) ? { ...window, fetchedAt: own } : window
    })
    return [...windows, ...kept]
  }

  /**
   * 额度事件的落盘与去抖（方案 3.5、G10；号池的 reportRateLimit 转换好交来）。桥关着时什么也不做。
   *   - 说了 isUsingOverage 的事件：记进读数的 overage（变了才写），面板据此显示「在用超额」，选号不拿用尽的窗口排除这个号（candidatesFor）。
   *   - 长期 token 账号：事件是唯一来源，带来的窗口（已是读数的形状）按窗口（windowKey）合并进读数，fetchedAt 是此刻：事件提到的窗口换成新的；
   *     没提到的留着（一个事件只带它那一次的几个窗口，E4），带上它自己的时刻（窗口的 fetchedAt，照旧变老、过了证据时限就不算用尽的证据），
   *     过了它的重置时刻才去掉。
   *   - 登录账号：事件只当信号，不拼读数；去抖后经已有的读额度路径刷新（每号至多 CLAUDE_REFRESH_DEBOUNCE_MS 一次，rejected 当场），不等它。
   * @param {string} accountId @param {import('./runtime-pool.js').RateLimitReport} report
   */
  async function claudeRateLimit(accountId, report) {
    const record = findRecord(CLAUDE, accountId)
    if (!bridgeOn() || record === undefined) return
    const key = readingKey(CLAUDE, accountId)
    const at = now()
    const token = isTokenAccount(record)
    const windows = token && Array.isArray(report?.windows) && report.windows.length > 0 ? report.windows : null
    const overage = typeof report?.usingOverage === 'boolean' ? report.usingOverage : null
    const until = overage === true && typeof report?.overageUntil === 'string' ? report.overageUntil : null
    const stored = readingOf(CLAUDE, accountId)?.overage
    // 变了才写；仍在用超额时，换了重置时刻（新的一个窗口）、或没给重置时刻（只按时限算，记下这次的时刻）也写。
    const overageChanged = overage !== null && (stored?.using !== overage || (overage && (until === null || stored?.until !== until)))
    if (windows !== null || overageChanged) {
      await writeFromRequest((file) => {
        const previous = file.readings[key] ?? { fetchedAt: null, windows: [] }
        return {
          ...file,
          readings: {
            ...file.readings,
            [key]: {
              ...previous,
              ...(windows === null ? {} : { fetchedAt: at, windows: mergeEventWindows(previous, windows, at), lastError: null }),
              ...(overage === null ? {} : { overage: { using: overage, at, ...(until === null ? {} : { until }) } }),
            },
          },
        }
      })
    }
    if (token) return
    const last = claudeRefreshedAt.get(accountId)
    if (report?.rejected !== true && last !== undefined && at - last < CLAUDE_REFRESH_DEBOUNCE_MS) return
    // 刷新失败已记进读数的 lastError（面板显示「刷新失败」），这里不再报。
    refreshClaude(accountId).catch(() => {})
  }

  /**
   * 桥的请求说这个号登录失效（号池的 reportAuthLost）：照旧记进 lastError（面板红字），另记 bridgeAuthLost，读额度成功也不抹掉它。
   * @param {string} accountId @param {string} message 不含任何令牌
   */
  async function claudeAuthLost(accountId, message) {
    if (findRecord(CLAUDE, accountId) === undefined) return
    const key = readingKey(CLAUDE, accountId)
    const at = now()
    const text = String(message).slice(0, 500)
    await writeFromRequest((file) => {
      const previous = file.readings[key] ?? { fetchedAt: null, windows: [] }
      return { ...file, readings: { ...file.readings, [key]: { ...previous, lastError: { code: ERROR_CODES.QUOTA_AUTH_REQUIRED, message: text, at }, bridgeAuthLost: { at, message: text } } } }
    })
  }

  /** 这个号好了（重新登录过、或桥在它上面出了内容）：去掉 bridgeAuthLost；没有就不写盘。 @param {string} provider @param {string} accountId */
  async function clearBridgeAuthLost(provider, accountId) {
    const key = readingKey(provider, accountId)
    if (state.readings.get().readings[key]?.bridgeAuthLost === undefined) return
    await state.readings.update((file) => {
      const previous = file.readings[key]
      if (previous?.bridgeAuthLost === undefined) return file
      const { bridgeAuthLost: _gone, ...rest } = previous
      return { ...file, readings: { ...file.readings, [key]: rest } }
    })
  }

  /** 自动切换开关：里面那一层（选号时当前号因额度不能用要不要落到下一个号）与外面那一层（改不改当前号）用同一个，不会一开一关。 */
  const claudeAutoSwitch = () => state.autoSwitch(CLAUDE)
  const claudeAllowlist = () => state.settings.get().allowlist
  /**
   * 桥的选号候选（两层共用）：当前号以外、已知登录失效的号标成 NEEDS_LOGIN 排除，整号额度用尽时不换到它、也不把它设为当前
   * （登录失效不换回来，G3：换过去就整家卡住）。当前号自己登录失效照样先用它，让它自己报（不因此换号）。
   * 读数里只有不分项的 5 小时窗口用尽算排除的证据（主人 2026-12-11：「除了周额度，5小时排除就排除吧」）：周额度（不分项的、按模型分项的）、
   * 别的产品面、月度与认不出的窗口读到用尽都照常试，只由明确的额度错误与它记下的冷却管着。盘点与面板照旧显示读数本身。
   */
  const claudeCandidates = () => {
    const current = currentOfPool(allAccounts(), CLAUDE, null)?.accountId ?? null
    return candidatesFor(CLAUDE).map((found) => {
      const candidate = { ...found, windows: found.windows.map((window) => (window.exhausted && (window.kind !== '5h' || window.scope !== null) ? { ...window, exhausted: false } : window)) }
      return candidate.blocked === null && candidate.accountId !== current && needsLoginOf(currentReading(CLAUDE, candidate.accountId))
        ? { ...candidate, blocked: EXCLUSION.needsLogin }
        : candidate
    })
  }
  /**
   * 桥（forge-claude）的号池，只在进程内（不进 ctx.forgeSubscription，不进任何路由）。SlotRuntimePool 选号、记失败、转换额度事件，
   * 外面包 RuntimeAutoSwitch 做全局切号（整号明确用尽、这家开着自动切换时改当前号）。B11 把它交给桥。
   * @type {Readonly<{ claude: RuntimeAutoSwitch }>}
   */
  const runtimePools = Object.freeze({
    claude: new RuntimeAutoSwitch({
      inner: new SlotRuntimePool({
        provider: CLAUDE,
        selector,
        autoSwitch: claudeAutoSwitch,
        accounts: () => state.accounts.get(),
        candidates: claudeCandidates,
        credentialService: () => deps.credentials(),
        allowlist: claudeAllowlist,
        limits: effectiveLimits,
        isModelEnabled: (model) => isModelEnabled(CLAUDE, model),
        env: deps.env ?? process.env,
        ...(typeof deps.home === 'string' ? { home: deps.home } : {}),
        reportAuthLost: claudeAuthLost,
        served: (accountId) => clearBridgeAuthLost(CLAUDE, accountId),
        refreshQuota: refreshClaude,
        rateLimit: claudeRateLimit,
        warn: (message, error) => warn(message, error),
      }),
      provider: CLAUDE,
      enabled: claudeAutoSwitch,
      accounts: state.accounts,
      candidates: claudeCandidates,
      cooldowns: () => selector.cooldowns(),
      allowlist: claudeAllowlist,
      limits: effectiveLimits,
      now,
      onSwitched: notifyAccounts,
      onWriteError: (error) => warn('forge-subscription: 自动切换 Claude 的当前号写盘失败', error),
    }),
  })

  /**
   * 桥的此刻表（G29）：只交注入的读取函数给的本进程桥的行（kind 'bridge'），带 scope 'this-process'；桥开着时再带 orphanGuard（C1）。只经面板路由，不进 API_METHODS。
   * 这一轮偏离 02:137：02 的 servingSessions 还要 kind 'request' 的行与别的进程的，这一轮都没有。
   */
  function servingSessions() {
    const rows = typeof deps.servingSessions === 'function' ? deps.servingSessions() : []
    const sessions = (Array.isArray(rows) ? rows : []).filter((row) => row !== null && typeof row === 'object' && row.kind === 'bridge').map((row) => ({ ...row }))
    // C1：桥开着时带上孤儿防护的状态（idle：还没起过 CLI；active；unavailable 带原因，不装作有）。
    const guard = typeof deps.orphanGuard === 'function' ? deps.orphanGuard() : null
    if (guard === null) return { scope: 'this-process', sessions }
    return { scope: 'this-process', sessions, orphanGuard: guard.state, ...(typeof guard.reason === 'string' ? { orphanGuardReason: guard.reason } : {}) }
  }

  // ── leader 的切号接口 ──────────────────────────────────────────────────────

  /**
   * 请求里的 (provider, pool)：没有池的供应商 pool 省略或 null（整家一组）；有池的供应商必须说是哪个池——
   * 每个池各有自己的当前号，不说是哪个池就不知道要查、要设的是哪一个。
   * @param {{ provider?: unknown, pool?: unknown }} body
   */
  function requirePoolScope(body) {
    const provider = requireProvider(body?.provider)
    const pool = body?.pool === undefined || body.pool === null ? null : requirePool(provider, body.pool)
    if (pool === null && poolIdsOf(provider).length > 0) throw new ServiceError(ERROR_CODES.BAD_REQUEST, provider + ' 有账号池：必须给 pool', { pools: poolIdsOf(provider) })
    return { provider, pool }
  }

  /** @param {import('../store/state.js').AccountRecord | null | undefined} record */
  const currentView = (record) => (record === null || record === undefined ? null : { accountId: record.accountId, label: record.label, email: record.email ?? null, enabled: record.enabled })

  /**
   * 一个池的当前账号（置顶且启用的恰好那一个；没有就是 null）。
   * @param {{ provider?: unknown, pool?: unknown }} body
   */
  async function currentAccount(body) {
    const { provider, pool } = requirePoolScope(body)
    return { ok: true, provider, pool, current: currentView(currentOfPool(allAccounts(), provider, pool)) }
  }

  /**
   * 把一个账号设为它所在池的当前账号：就是面板上的「设为当前」，另记一条切号记录（谁、何时、从哪个号到哪个号）。
   * 对整个池立即生效：在跑的会话下一步就用新号（自动换号的池里它只是排在最前）。账号必须在请求说的那个池里。
   * 这里没有「额度用尽时自动换下一个」的方法：什么时候换由调用方决定。插件里只有 key 池（Kimi、OpenCode）会自己换当前 key
   * （明确的额度用尽、这家开着自动切换时，见 host/auto-switch.js），别的池都不会。
   * @param {{ provider?: unknown, pool?: unknown, accountId?: unknown, by?: unknown }} body by：'leader'（缺省）或 'panel'
   */
  async function setCurrent(body) {
    const { provider, pool, from } = await switchCurrent(body)
    return { ok: true, provider, pool, from, current: currentView(currentOfPool(allAccounts(), provider, pool)), inventory: snapshot() }
  }

  /** @param {{ provider?: unknown, pool?: unknown, accountId?: unknown, by?: unknown }} body @param {string} [actorSessionId] */
  async function switchCurrent(body, actorSessionId) {
    const { provider, pool } = requirePoolScope(body)
    const by = body?.by === undefined || body.by === null ? 'leader' : body.by
    if (by !== 'leader' && by !== 'panel') throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'by 只能是 leader 或 panel')
    const record = requireAccount({ provider, accountId: body?.accountId })
    if (poolOf(record) !== pool) throw new ServiceError(ERROR_CODES.BAD_REQUEST, '这个账号不在这个池里', { pool: poolOf(record) })
    return { provider, pool, from: await applyCurrent(record, by, actorSessionId) }
  }

  /**
   * 哪个会话最近在哪个账号上产出过内容（选号的会话游标，最近的在前，最多 500 条）。是「最近一次」，不是「此刻正在跑」。
   * @param {{ provider?: unknown, pool?: unknown, accountId?: unknown }} [body] 都可省略；给了 pool 就只看这个池的账号
   */
  async function sessionsByAccount(body = {}) {
    const provider = body?.provider === undefined || body.provider === null ? undefined : requireProvider(body.provider)
    // 给了池就必须给是哪一家。
    const pool = body?.pool === undefined ? undefined : body.pool === null ? null : requirePool(requireProvider(body?.provider), body.pool)
    const accountId = typeof body?.accountId === 'string' && body.accountId !== '' ? body.accountId : undefined
    const sessions = selector.sessions({ ...(provider === undefined ? {} : { provider }), ...(accountId === undefined ? {} : { accountId }) })
      .map((entry) => ({ ...entry, pool: poolOf(findRecord(entry.provider, entry.accountId)) }))
      .filter((entry) => pool === undefined || entry.pool === pool)
    return { ok: true, sessions }
  }

  /**
   * 切号记录（accounts.json 的 switches），给面板的「最近切号」用：旧的在前，照盘上的留存（最多 MAX_SWITCHES 条）。
   * 只经 HTTP 路由 GET /switches（见下面的 panel）；进程内服务的 switches() 是接缝那一个（host/seam.js，回 account.switched 事件）。
   * from / to 带上账号现在的名字（账号记录的 label，可能就是引用名，02:155 允许）；账号记录已经没有了（移除了）的 label 为 null，
   * 不拿引用名或别的什么去补。时刻写成 ISO；形状不对、画不出来的条目（不是对象、没有 provider 或 to）不交出去。
   * reason 只在 by 是 auto 时交出（契约 §4）：本模块只给 auto 写原因，盘上别的条目带着的（手改过、别的版本写的）不交出去。
   */
  function switches() {
    const file = state.accounts.get()
    /** @param {string} provider @param {string} accountId */
    const named = (provider, accountId) => ({ accountId, label: findRecord(provider, accountId)?.label ?? null })
    const list = (Array.isArray(file.switches) ? file.switches : [])
      .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.provider === 'string' && typeof entry.to === 'string' && entry.to !== '')
      .map((entry) => ({
        at: Number.isFinite(entry.at) ? new Date(entry.at).toISOString() : null,
        by: typeof entry.by === 'string' ? entry.by : null,
        provider: entry.provider,
        pool: typeof entry.pool === 'string' ? entry.pool : null,
        from: typeof entry.from === 'string' && entry.from !== '' ? named(entry.provider, entry.from) : null,
        to: named(entry.provider, entry.to),
        ...(entry.by === 'auto' && typeof entry.reason === 'string' ? { reason: entry.reason } : {}),
      }))
    return { switches: list }
  }

  function describe() {
    return {
      name: '@forge/subscription',
      version: deps.version ?? null,
      stateDir: state.dir,
      accountsDir,
      providers: PROVIDERS.map((info) => ({
        id: info.id,
        name: info.name,
        kind: info.kind,
        // 原生接入的那一家以它自己的能力为准（同一家的 API key 查不了额度，不代表这家查不了）。
        capabilities: (secretStorage(info.id) ? runtimeProvider(info.id) : keyProvider(info.id) ?? runtimeProvider(info.id))?.capabilities ?? null,
        autoSwitch: state.autoSwitch(info.id),
      })),
      accountActions: ACCOUNT_ACTIONS,
      warnings: [...state.warnings(), ...Object.values(deps.keyRoutes ?? {}).flatMap((own) => statusWarnings(own.status, own.route)), ...statusWarnings(deps.claudeStatus, 'forge-claude')],
    }
  }

  /**
   * 插件自己的路由的状态那一句（插件入口的 keyRoutes[家].status、claudeStatus；没有就是空）。读它出错也写成一句，不让 describe() 失败。
   * @param {(() => string | string[] | null) | undefined} read @param {string} route @returns {string[]}
   */
  function statusWarnings(read, route) {
    if (typeof read !== 'function') return []
    try {
      const status = read()
      return (Array.isArray(status) ? status : [status]).filter((line) => typeof line === 'string' && line !== '')
    } catch (/** @type {any} */ error) {
      return [route + ' 的状态读不到（' + String(error?.message ?? error) + '）']
    }
  }

  /** 进程内服务（ctx.forgeSubscription）与 HTTP 路由共用的方法表。 */
  const api = Object.freeze({
    describe,
    inventory,
    refresh,
    accountAction,
    setAutoSwitch,
    models,
    setModel,
    setPolicy,
    isModelEnabled,
    loginStart,
    /** @param {{ id?: unknown }} body */
    loginStatus: (body) => ({ ok: true, login: logins.status(body?.id) }),
    /**
     * 贴回：授权页给的代码（code），或浏览器最后停在的那个回调地址（callbackUrl，交给这次登录的驱动：
     * 插件原生的登录（chatgpt 的 codex-browser）由驱动自己校验、换令牌）。
     * callbackUrl 含授权码，是秘密：不记日志、不存、不回显，错误信息里也不带它的任何部分。
     * @param {{ id?: unknown, code?: unknown, callbackUrl?: unknown }} body
     */
    loginSubmit: (body) => ({ ok: true, login: body?.callbackUrl !== undefined ? logins.relay(body?.id, body.callbackUrl) : logins.submit(body?.id, body?.code) }),
    /** @param {{ id?: unknown }} body */
    loginCancel: (body) => ({ ok: true, login: logins.cancel(body?.id) }),
    credentialsSet,
    credentialsUnset,
    acquire,
    // 下面四个只认 acquire 开的绑定（见 externalBinding）；release 对已经放掉的绑定什么也不做（可以重复调）。
    /** @param {string} bindingId @param {{ code?: string, message?: string, retryAfterMs?: number | null }} error */
    failBeforeOutput: (bindingId, error) => selector.onFailureBeforeOutput(externalBinding(bindingId), error),
    /** @param {string} bindingId @param {{ code?: string, message?: string, retryAfterMs?: number | null }} error */
    failAfterOutput: (bindingId, error) => selector.onFailureAfterOutput(externalBinding(bindingId), error),
    /** @param {string} bindingId */
    commit: (bindingId) => selector.commit(externalBinding(bindingId)),
    /** @param {string} bindingId */
    release: (bindingId) => {
      if (typeof bindingId === 'string' && selector.originOf(bindingId) === undefined) return
      selector.release(externalBinding(bindingId))
    },
    /**
     * 在选号之外记一次失败。账号所在的池按登记表来定，不信调用方给的：不换号的池里的账号，外面的观察者记不下冷却。
     * @param {{ provider: string, accountId: string, model: string }} target @param {{ code?: string, message?: string, retryAfterMs?: number | null }} error
     */
    reportFailure: (target, error) => {
      const provider = canonicalProviderId(target?.provider) ?? target?.provider
      const record = typeof provider === 'string' && typeof target?.accountId === 'string' ? findRecord(provider, target.accountId) : undefined
      return selector.reportFailure({ provider, accountId: target?.accountId, model: target?.model, pool: poolOf(record) }, error)
    },
    cooldowns: () => selector.cooldowns(),
    /** @param {{ provider?: unknown, accountId?: unknown, model?: string | null }} body */
    clearCooldown: (body) => {
      const record = requireAccount(body ?? {})
      return { ok: true, cleared: selector.clearCooldown({ provider: record.provider, accountId: record.accountId, model: body?.model ?? null }), inventory: snapshot() }
    },
    // leader 的切号接口：查一个池的当前账号、设为当前、看哪个会话最近在哪个账号上。
    currentAccount,
    setCurrent,
    sessionsByAccount,
  })

  /** 只给面板路由用的方法（不在 API_METHODS 里，不进 ctx.forgeSubscription）。 */
  const panel = Object.freeze({ switches, servingSessions, setModelSettings, setModelMapping, setCustomModel, setAutoSwitchAll, usage })

  /**
   * 桥（forge-claude）要的另几样（B11，只在进程内，插件入口只在 bridge.claude.enabled 时用）：
   *   autoSwitch：claude 的自动切换开关（额度失败的映射看它，同号池用的那一个）；
   *   catalog：启用的 claude 账号各自最近读到的目录的并集（G13）；一个都还没读到就照 models() 的读法现读一次；读不到就抛（桥不列模型）。
   *     DSH 每一步都经 resolveModel 调它：同时来的现读合成一次；现读失败之后在目录缓存的时限（catalogTtlMs）内不再现读、照那次的原因抛
   *     （其间哪个账号读额度带回了目录，上面的并集就有了，照常用）；
   *   configDirs：号池里各个槽目录（缺省槽照 claudeDefaultConfigDir 解析）——陈旧会话目录的清扫只看这些目录下本模块的前缀。
   */
  const bridge = Object.freeze({
    autoSwitch: claudeAutoSwitch,
    catalog: async () => {
      /** @type {Array<{ id: string, label: string }>} */
      const merged = []
      for (const account of allAccounts()) {
        if (account.provider !== CLAUDE || !account.enabled) continue
        merged.push(...(claudeCatalogs.get(account.accountId) ?? []))
      }
      if (merged.length > 0) return merged
      const failed = catalogs.get(CLAUDE)
      /** @type {{ models?: any[], error?: string }} */
      const result = failed !== undefined && failed.models === undefined && typeof failed.error === 'string' && now() - failed.at <= deps.config.catalogTtlMs
        ? { error: failed.error }
        : await (claudeCatalogRead ??= runtimeCatalog(CLAUDE).finally(() => { claudeCatalogRead = null }))
      if (Array.isArray(result.models)) return result.models
      throw new ServiceError(ERROR_CODES.QUOTA_UNAVAILABLE, typeof result.error === 'string' ? result.error : '读不到 Claude 的模型目录')
    },
    configDirs: () => {
      const dirs = new Set()
      for (const account of allAccounts()) {
        if (account.provider !== CLAUDE || account.source.kind !== 'runtime-slot') continue
        dirs.add(account.source.slot === DEFAULT_SLOT ? claudeDefaultConfigDir(deps.env ?? process.env, deps.home) : account.source.slot)
      }
      return [...dirs]
    },
  })

  // ── 给 Forge 的接缝 ────────────────────────────────────────────────────────

  /**
   * 一次请求此刻会落在哪个号上：走那条路由真选号的那一份，开一个绑定、立刻放掉（选号引擎的 begin 与 release 不留痕迹）。
   * 选不出是 accountId null，带最早的恢复时刻（知道才有）。
   * @param {string} route @param {string} model
   */
  async function probe(route, model) {
    const { provider, pool, kind } = ROUTES[route]
    const via = kind === 'key' ? keyPools[provider] : kind === 'bridge' ? runtimePools.claude
      : { acquire: async () => acquireNative({ provider, pool, model }), release: async (/** @type {string} */ bindingId) => selector.release(bindingId) }
    try {
      const { bindingId, accountId } = await via.acquire({ model })
      await via.release(bindingId)
      return { accountId, recoveryAt: null }
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error
      const at = /** @type {any} */ (error.details)?.earliestRecoveryMs
      return { accountId: null, recoveryAt: typeof at === 'number' ? at : null }
    }
  }

  const opened = seam = createSeam({
    now, warn, state,
    log: createEventLog({ file: join(state.dir, 'events.json'), now, warn }),
    record: deps.recordEvents === true,
    ownRoutes: deps.ownRoutes ?? [],
    llm: deps.llm,
    describe, inventory, snapshot, discover, touch, refresh,
    forceFresh: (target) => freshness.forceFresh([target]),
    canFetch,
    readingOf: currentReading,
    needsLogin: needsLoginOf,
    candidates: candidatesFor,
    blockingCandidates: (provider) => (provider === CLAUDE ? claudeCandidates() : candidatesFor(provider)),
    limits: effectiveLimits,
    // 直连的路由只用原生登录的号，key 池只用 key，桥用它这一家的号
    isRouteAccount: (record) => (record.provider === CLAUDE ? record.source.kind === 'runtime-slot' : record.source.kind === 'credential-ref' ? keyPoolOf(record.provider) !== null : isSecretRecord(record)),
    autoSwitch: (provider) => state.autoSwitch(provider),
    probe,
    poolScope: requirePoolScope,
    setCurrent: switchCurrent,
    isModelEnabled,
    cooldowns: () => selector.cooldowns(),
    active: () => selector.active(),
    bridgeRows: () => servingSessions().sessions,
  })

  // 在接缝开始看账号登记之后，这一次置顶也有事件
  pinOnlyKeys().catch((error) => warn('forge-subscription: 加载时给唯一的一把 key 置顶，写盘失败', error))

  return { api, panel, seam: opened.seam, recheck: opened.recheck, native, keyPools, runtimePools, bridge, close: async () => { logins.close(); await opened.close(); await state.flush() } }
}
