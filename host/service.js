// host/service：forge-subscription 的全部业务。HTTP 路由与进程内服务（ctx.forgeSubscription）都只是它的薄封装。
//
// 这里把四样东西接在一起：账号登记（store）、读数与新鲜度（core/freshness）、对外契约（core/inventory、core/models）、
// 选号与冷却（core/selection）。所有外部依赖（凭据、fetch、官方 CLI、时钟）都由调用方注入，方便测试。
import { PROVIDERS, accountIdFor, canonicalProviderId, providerInfo } from '../core/ids.js'
import { ServiceError, ERROR_CODES } from '../core/errors.js'
import { buildInventory, isExhaustedEvidence, normalizeWindow, REASONS } from '../core/inventory.js'
import { buildModels, normalizeAllowlist, normalizeLimits, setModelEnabled } from '../core/models.js'
import { createQuotaFreshness, ageOf } from '../core/freshness.js'
import { createSelector, windowKey } from '../core/selection.js'
import { groupAgyModels } from '../providers/runtime/agy-usage.js'
import { DEFAULT_SLOT } from '../providers/runtime/index.js'
import { readingKey, upsertDiscovered } from '../store/state.js'
import { createLoginManager } from './login.js'
import { randomBytes } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'

export const ACCOUNT_ACTIONS = Object.freeze(['pin', 'unpin', 'rename', 'disable', 'enable', 'relogin', 'remove'])

/** 进程内服务对外的方法名单（插件入口据此生成「先等就绪」的外壳；测试断言它与实际方法表一致）。 */
export const API_METHODS = Object.freeze([
  'describe', 'inventory', 'refresh', 'accountAction', 'setAutoSwitch', 'models', 'setModel', 'setPolicy', 'isModelEnabled',
  'acquire', 'failBeforeOutput', 'failAfterOutput', 'commit', 'release', 'reportFailure', 'cooldowns', 'clearCooldown',
  'loginStart', 'loginStatus', 'loginSubmit', 'loginCancel', 'credentialsSet', 'credentialsUnset',
])

const CREDENTIAL_REF = /^[A-Za-z_][A-Za-z0-9_]*$/
/** 面板里填的 API key：一段不带空白与控制字符的文字。 */
const API_KEY_VALUE = /^[\x21-\x7e]{8,512}$/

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
 * }} deps  accountsDir：面板登录时为每个新账号建目录的地方（各家官方工具把自己的登录状态存在里面）。
 *           spawnTerminal：宿主提供的伪终端（只有 Claude 的长期 token 登录要用）；没有就不提供那种登录方式。
 */
export function createService(deps) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now
  const { state } = deps
  const warn = (...args) => { try { deps.logger?.warn(...args) } catch { /* 日志失败不影响业务 */ } }

  /** 本轮发现里确实存在的账号（凭据解析得到 / 槽目录存在）。 @type {Set<string>} */
  let present = new Set()
  /** agy 最近一次 /usage 给出的模型组（用来推导「哪个模型吃哪个池」）。 @type {Array<{ name: string, modelNames: string[] }>} */
  let agyGroups = []
  /** 模型目录缓存：provider → { at, models } 或 { at, error }。 @type {Map<string, { at: number, models?: Array<{ id: string, label: string }>, error?: string }>} */
  const catalogs = new Map()

  const selector = createSelector({
    now,
    autoSwitch: (provider) => state.autoSwitch(provider),
    cooldowns: state.selection.get().cooldowns,
    cursors: state.selection.get().cursors,
    onChange: (next) => {
      state.selection.update(() => ({ version: 1, cooldowns: next.cooldowns, cursors: next.cursors })).catch((error) => warn('forge-subscription: 写冷却表失败', error))
    },
  })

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

  /**
   * 这家（给了 accountId 就是这个账号）能不能按需现查额度。
   * 同一家可以既有 API key 账号又有官方登录的账号（kimi、grok），两种账号的读法不同：按账号的来源判断。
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
        // 面板登录加的账号（非缺省槽）不靠发现判断在不在：登记了就算在，登录没登录由现查结果说话。
        for (const account of allAccounts()) {
          if (account.source.kind === 'runtime-slot' && account.source.slot !== DEFAULT_SLOT) seen.add(readingKey(account.provider, account.accountId))
        }
        present = seen
      } finally {
        discovering = null
      }
    })()
    return discovering
  }

  // ── 读数 ───────────────────────────────────────────────────────────────

  /** @param {string} provider @param {string} accountId */
  const readingOf = (provider, accountId) => state.readings.get().readings[readingKey(provider, accountId)] ?? null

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
        /** @type {{ oauthToken?: string }} */
        const secrets = {}
        if (typeof record.source.tokenRef === 'string') {
          // 用长期 token 登录的账号：token 只从凭据库现取，交给官方二进制，别处不留。
          const token = (await deps.credentials()?.resolve(record.source.tokenRef))?.value
          if (typeof token !== 'string' || token === '') throw Object.assign(new Error('凭据库里找不到这个账号的长期 token'), { code: ERROR_CODES.QUOTA_AUTH_REQUIRED })
          secrets.oauthToken = token
        }
        result = await runtime.quota(record.source.slot, { timeoutMs: deps.config.cliTimeoutMs, ...secrets })
        if (target.provider === 'agy' && Array.isArray(result.groups)) agyGroups = result.groups
        // 有的官方 runtime 一次读取就顺带给出模型目录（Claude）：直接记进目录缓存，省一次子进程。
        if (Array.isArray(/** @type {any} */ (result).models)) catalogs.set(target.provider, { at: now(), models: /** @type {any} */ (result).models })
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
        readings: { ...file.readings, [key]: { fetchedAt: at, windows: result.windows, ...(result.balances === undefined ? {} : { balances: result.balances }), lastError: null } },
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
    const stored = readingOf(record.provider, record.accountId)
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
      actions: actionsOf(record, !missing),
    }
  }

  /**
   * 这个账号此刻能做的动作（面板只渲染这里列出的）。
   * @param {import('../store/state.js').AccountRecord} record
   * @param {boolean} exists 账号的凭据 / 登录目录还在
   */
  function actionsOf(record, exists) {
    const actions = []
    if (exists && canFetch(record.provider, record.accountId)) actions.push('refresh')
    actions.push(record.pinned ? 'unpin' : 'pin', record.enabled ? 'disable' : 'enable', 'rename')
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
   * @param {string} provider
   * @param {import('../store/state.js').AccountRecord} [record]
   */
  function loginMethods(provider, record) {
    const runtime = runtimeProvider(provider)
    if (runtime?.login === undefined || loginReady.get(provider) === false) return []
    const terminal = typeof deps.spawnTerminal?.() === 'function' && typeof deps.credentials()?.set === 'function'
    const isToken = record !== undefined && record.source.kind === 'runtime-slot' && typeof record.source.tokenRef === 'string'
    return runtime.login.methods
      .filter((method) => method.needs !== 'terminal' || terminal)
      .filter((method) => record === undefined || (method.needs === 'terminal') === isToken)
      .map((method) => ({ id: method.id, label: method.label }))
  }

  /**
   * 这家能怎么加账号：官方登录流程，和 / 或在面板里填 API key。
   * 一家两样都有时（kimi、grok），实验性的登录排在 API key 后面，其余排在前面。
   * @param {string} provider
   */
  function loginInfo(provider) {
    const flows = loginMethods(provider)
    const key = keyProvider(provider) !== undefined && typeof deps.credentials()?.set === 'function' ? [{ id: 'api-key', label: 'API key' }] : []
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

  function buildSources() {
    /** @type {Record<string, { accounts: any[], reason?: string, autoSwitch: boolean, login: { methods: Array<{ id: string, label: string }>, canAdd: boolean } }>} */
    const sources = {}
    for (const info of PROVIDERS) {
      const accounts = allAccounts().filter((account) => account.provider === info.id).map(rawAccount)
      sources[info.id] = { accounts, autoSwitch: state.autoSwitch(info.id), login: loginInfo(info.id), ...(accounts.length === 0 ? { reason: emptyReason(info.id) } : {}) }
    }
    return sources
  }

  /** 只归一、不发现、不触发刷新（给写操作之后回显用）。 */
  function snapshot() {
    return buildInventory({ now: now(), sources: buildSources(), cooldowns: selector.cooldowns() })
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

  /** runtime 型的目录来自官方 runtime 自己。结果带时间缓存；失败不拿旧目录顶替。 */
  async function runtimeCatalog(provider) {
    const runtime = runtimeProvider(provider)
    if (typeof runtime?.models !== 'function') return { error: '官方 runtime 尚未接入，暂时读不到模型目录' }
    const cached = catalogs.get(provider)
    if (cached !== undefined && now() - cached.at <= deps.config.catalogTtlMs && cached.models !== undefined) return { models: cached.models }
    const account = allAccounts().find((entry) => entry.provider === provider && entry.enabled && entry.source.kind === 'runtime-slot')
    if (account === undefined || account.source.kind !== 'runtime-slot') return { error: '没有找到已登录的官方 runtime' }
    try {
      const models = await runtime.models(account.source.slot, { timeoutMs: deps.config.cliTimeoutMs })
      catalogs.set(provider, { at: now(), models })
      return { models }
    } catch (/** @type {any} */ error) {
      const message = '读取模型目录失败：' + String(error?.message ?? error)
      catalogs.set(provider, { at: now(), error: message })
      return { error: message }
    }
  }

  /**
   * 从官方 runtime 的输出推导「哪个模型吃哪个池」，用户自己配的同名条目优先。
   *   agy：额度按模型组分池，组的说明里列了组内模型。
   *   claude：按模型分项的周额度带模型族的显示名（如 Fable），对上目录里名字含这个族名的模型。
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
          // 一个都对不上时不登记：没被点名的窗口按「约束所有模型」处理，宁可保守。
          if (ids.length > 0) limits[windowKey({ kind: window.kind, scope })] = { models: ids }
        }
      }
    }
    return limits
  }

  const effectiveLimits = () => ({ ...derivedLimits(), ...state.settings.get().limits })

  async function models() {
    await discover()
    // 额度池（哪个模型吃哪个池）要靠 agy 的用量输出推导：还没读到过就先读一次；读不到不影响目录本身。
    if (agyGroups.length === 0) {
      const agy = allAccounts().find((account) => account.provider === 'agy' && account.enabled && present.has(readingKey(account.provider, account.accountId)))
      if (agy !== undefined && canFetch('agy')) await freshness.forceFresh([{ provider: 'agy', accountId: agy.accountId }]).catch(() => { /* 原因已记进读数的 lastError */ })
    }
    const settings = state.settings.get()
    /** @type {Record<string, { catalog?: any[] | null, catalogError?: string | null, local?: any[] }>} */
    const sources = {}
    for (const info of PROVIDERS) {
      const result = info.kind === 'key' ? await hostCatalog(info.id) : await runtimeCatalog(info.id)
      sources[info.id] = {
        catalog: 'models' in result && result.models !== undefined ? result.models : null,
        catalogError: 'error' in result ? result.error : null,
        local: settings.localModels[info.id] ?? [],
      }
    }
    const built = buildModels({ now: now(), sources, disabled: settings.disabledModels, limits: effectiveLimits(), allowlist: settings.allowlist })
    return {
      ...built,
      // 这一阶段插件还没有自己的模型路由：启停只是登记下来，尚未对 DSH 的请求生效。如实告诉调用方，不假装已经拦住。
      enforcement: 'recorded-only',
    }
  }

  // ── 对外方法 ───────────────────────────────────────────────────────────

  async function inventory() {
    await discover()
    for (const account of allAccounts()) {
      if (!account.enabled || !present.has(readingKey(account.provider, account.accountId))) continue
      const stored = readingOf(account.provider, account.accountId)
      freshness.touch({ provider: account.provider, accountId: account.accountId, fetchedAt: stored?.fetchedAt ?? null, windows: stored?.windows ?? [] })
    }
    return snapshot()
  }

  /**
   * 强制刷新。指定了单个账号而没拿到实时读数时直接失败（不把旧值包装成成功）；
   * 批量刷新时逐个上报：refreshed / skipped（这家查不了）/ failures（查了但失败）。
   * @param {{ provider?: unknown, accountId?: unknown }} [scope]
   */
  async function refresh(scope = {}) {
    await discover()
    const provider = scope?.provider === undefined || scope.provider === null ? null : requireProvider(scope.provider)
    const single = typeof scope?.accountId === 'string' && scope.accountId !== ''
    const targets = single
      ? [requireAccount({ provider: provider ?? undefined, accountId: scope.accountId })]
      : allAccounts().filter((account) => (provider === null || account.provider === provider) && account.enabled)
    const fetchable = targets.filter((account) => canFetch(account.provider, account.accountId) && present.has(readingKey(account.provider, account.accountId)))
    const skipped = targets.filter((account) => !fetchable.includes(account)).map((account) => ({ provider: account.provider, accountId: account.accountId }))
    if (single && fetchable.length === 0) {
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
   * 发起一次登录：调起这家官方工具自己的登录流程，把链接、设备码交给面板，把面板贴回的代码交给官方工具。
   * 带 accountId 是给已有账号重新登录；不带是新增一个账号（为它建一个专用目录）。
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

    // 新账号：先建它的专用目录；登录没成就删掉。
    /** @type {string | null} */
    let created = null
    let registered = false
    /** @type {string} */
    let slot
    if (existing !== undefined && existing.source.kind === 'runtime-slot') {
      slot = existing.source.slot
    } else {
      slot = join(accountsDir, provider, randomBytes(4).toString('hex'))
      await mkdir(slot, { recursive: true, mode: 0o700 })
      created = slot
    }
    const label = typeof body?.label === 'string' && body.label.trim() !== '' ? body.label.trim().slice(0, 80) : (existing?.label ?? nextLabel(provider))
    const identity = 'slot:' + slot
    const accountId = accountIdFor(provider, identity)

    const login = logins.start({
      provider,
      method,
      accountId: existing?.accountId ?? null,
      key: provider + ':' + (existing?.accountId ?? 'new'),
      start: (update) => /** @type {NonNullable<typeof runtime.login>} */ (runtime.login).start(slot, method, update, { spawnTerminal: deps.spawnTerminal?.() }),
      complete: async (result) => {
        /** @type {string | undefined} */
        let tokenRef = existing?.source.kind === 'runtime-slot' ? existing.source.tokenRef : undefined
        if (method === 'token') {
          if (typeof result.secret !== 'string' || result.secret === '') throw new Error('官方工具没有给出 token')
          const credentials = deps.credentials()
          if (typeof credentials?.set !== 'function') throw new Error('这个 DSH 的凭据库不能写')
          tokenRef = tokenRef ?? 'FORGE_SUBSCRIPTION_CLAUDE_TOKEN_' + basename(slot).toUpperCase().replace(/[^A-Z0-9]/g, '_')
          await credentials.set(tokenRef, result.secret)
        }
        /** @type {import('../store/state.js').AccountSource} */
        const source = {
          kind: 'runtime-slot', slot, auth: method,
          ...(slot === DEFAULT_SLOT ? {} : { managed: existing === undefined ? true : (existing.source.kind === 'runtime-slot' && existing.source.managed === true) }),
          ...(tokenRef === undefined ? {} : { tokenRef }),
        }
        const key = readingKey(provider, accountId)
        await state.accounts.update((file) => upsertDiscovered(
          { ...file, removed: file.removed.filter((entry) => entry !== key) },
          { provider, accountId, identity, label, source, ...(result.account?.email === undefined ? {} : { email: result.account.email }), ...(result.account?.plan === undefined ? {} : { plan: result.account.plan }) },
          now(),
        ))
        present.add(key)
        registered = true
        // 向官方工具再确认一次：读这个账号。它说没登录，这次登录就不算成。别的读取失败不算登录失败（比如长期 token 读不了额度）。
        try {
          await fetchOne({ provider, accountId })
        } catch (/** @type {any} */ error) {
          if (error?.code === ERROR_CODES.QUOTA_AUTH_REQUIRED) {
            if (existing === undefined) { await dropAccount(provider, accountId); registered = false }
            throw new Error('官方工具仍然说没有登录：' + String(error.message ?? error))
          }
        }
        return { accountId, inventory: snapshot() }
      },
      abandon: async () => {
        if (created !== null && !registered && insideAccountsDir(created)) await rm(created, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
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
    selector.clearCooldown({ provider, accountId })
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
    await credentials.set(ref, value)
    const accountId = accountIdFor(provider, 'ref:' + ref)
    const key = readingKey(provider, accountId)
    await state.accounts.update((file) => (file.removed.includes(key) ? { ...file, removed: file.removed.filter((entry) => entry !== key) } : file))
    await discover()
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
        throw new ServiceError(ERROR_CODES.QUOTA_AUTH_REQUIRED, String(error.message ?? error))
      }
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
    await dropAccount(record.provider, record.accountId)
    await discover()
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
    switch (action) {
      case 'pin':
        // 每家只有一个置顶：置顶这个，同时取消同家其它账号的置顶。
        await state.accounts.update((file) => ({
          ...file,
          accounts: file.accounts.map((account) => (account.provider !== record.provider ? account : { ...account, pinned: account.accountId === record.accountId })),
        }))
        break
      case 'unpin':
        await patchAccount(record, (account) => ({ ...account, pinned: false }))
        break
      case 'disable':
        await patchAccount(record, (account) => ({ ...account, enabled: false, pinned: false }))
        break
      case 'enable':
        await patchAccount(record, (account) => ({ ...account, enabled: true }))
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
      case 'remove': {
        // 缺省登录与凭据库里的 key：只从面板里拿掉并记住，不动官方工具的登录、不删 key。
        // 面板加的账号：连同它的专用目录、它的长期 token 一起删掉。
        const managed = record.source.kind === 'runtime-slot' && record.source.managed === true
        await dropAccount(record.provider, record.accountId, !managed)
        if (record.source.kind === 'runtime-slot' && managed) {
          if (typeof record.source.tokenRef === 'string') await deps.credentials()?.unset?.(record.source.tokenRef).catch((error) => warn('forge-subscription: 删除长期 token 失败', error))
          if (insideAccountsDir(record.source.slot)) await rm(record.source.slot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch((error) => warn('forge-subscription: 删除账号目录失败', error))
        }
        break
      }
      default:
        break
    }
    return { ok: true, accountId: record.accountId, inventory: snapshot() }
  }

  /** @param {{ provider?: unknown, enabled?: unknown }} body */
  async function setAutoSwitch(body) {
    const provider = requireProvider(body?.provider)
    if (typeof body?.enabled !== 'boolean') throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'enabled 必须是布尔值')
    await state.settings.update((file) => (file.autoSwitch[provider] === body.enabled ? file : { ...file, autoSwitch: { ...file.autoSwitch, [provider]: body.enabled } }))
    return { ok: true, provider, autoSwitch: state.autoSwitch(provider), inventory: snapshot() }
  }

  /** @param {{ provider?: unknown, model?: unknown }} body @param {boolean} enabled */
  async function setModel(body, enabled) {
    const provider = requireProvider(body?.provider)
    const model = typeof body?.model === 'string' ? body.model : ''
    await state.settings.update((file) => {
      const next = setModelEnabled(file.disabledModels, provider, model, enabled)
      return JSON.stringify(next) === JSON.stringify(file.disabledModels) ? file : { ...file, disabledModels: next }
    })
    return { ok: true, provider, model, enabled, models: await models() }
  }

  /** @param {{ limits?: unknown, allowlist?: unknown }} body */
  async function setPolicy(body) {
    await state.settings.update((file) => ({
      ...file,
      ...(body?.limits === undefined ? {} : { limits: normalizeLimits(body.limits) }),
      ...(body?.allowlist === undefined ? {} : { allowlist: normalizeAllowlist(body.allowlist) }),
    }))
    return { ok: true, limits: effectiveLimits(), allowlist: state.settings.get().allowlist }
  }

  /** @param {string} provider @param {string} model */
  function isModelEnabled(provider, model) {
    const id = canonicalProviderId(provider)
    return id === null ? false : !(state.settings.get().disabledModels[id] ?? []).includes(model)
  }

  /** 把一家的账号拼成选号候选：窗口带上「此刻是否算用尽」的判定。 @param {string} provider */
  function candidatesFor(provider) {
    const at = now()
    return allAccounts().filter((account) => account.provider === provider).map((account) => {
      const stored = readingOf(account.provider, account.accountId)
      const age = ageOf(stored?.fetchedAt, at)
      const windows = (stored?.windows ?? []).map(normalizeWindow).map((window) => ({
        kind: window.kind,
        scope: window.scope ?? null,
        usedPercent: window.usedPercent,
        resetsAtMs: window.resetsAt === null ? null : Date.parse(window.resetsAt),
        exhausted: isExhaustedEvidence(window, age, at),
      }))
      return { accountId: account.accountId, enabled: account.enabled, pinned: account.pinned, multiplier: account.multiplier, windows }
    })
  }

  /**
   * 为一次模型请求选号（给之后的模型桥用）。模型被停用时直接拒绝。
   * @param {{ provider: string, model: string, sessionId?: string }} request
   */
  async function acquire(request) {
    const provider = requireProvider(request?.provider)
    if (typeof request?.model !== 'string' || request.model === '') throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'model 必填')
    if (!isModelEnabled(provider, request.model)) throw new ServiceError(ERROR_CODES.UNKNOWN_MODEL, '这个模型已被停用：' + request.model)
    await discover()
    return selector.begin({
      provider,
      model: request.model,
      sessionId: request.sessionId,
      candidates: candidatesFor(provider),
      allowlist: state.settings.get().allowlist,
      limits: effectiveLimits(),
    })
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
        capabilities: (keyProvider(info.id) ?? runtimeProvider(info.id))?.capabilities ?? null,
        autoSwitch: state.autoSwitch(info.id),
      })),
      accountActions: ACCOUNT_ACTIONS,
      warnings: state.warnings(),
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
    /** @param {{ id?: unknown, code?: unknown }} body */
    loginSubmit: (body) => ({ ok: true, login: logins.submit(body?.id, body?.code) }),
    /** @param {{ id?: unknown }} body */
    loginCancel: (body) => ({ ok: true, login: logins.cancel(body?.id) }),
    credentialsSet,
    credentialsUnset,
    acquire,
    /** @param {string} bindingId @param {{ code?: string, message?: string, retryAfterMs?: number | null }} error */
    failBeforeOutput: (bindingId, error) => selector.onFailureBeforeOutput(bindingId, error),
    /** @param {string} bindingId @param {{ code?: string, message?: string, retryAfterMs?: number | null }} error */
    failAfterOutput: (bindingId, error) => selector.onFailureAfterOutput(bindingId, error),
    /** @param {string} bindingId */
    commit: (bindingId) => selector.commit(bindingId),
    /** @param {string} bindingId */
    release: (bindingId) => selector.release(bindingId),
    /** @param {{ provider: string, accountId: string, model: string }} target @param {{ code?: string, message?: string, retryAfterMs?: number | null }} error */
    reportFailure: (target, error) => selector.reportFailure(target, error),
    cooldowns: () => selector.cooldowns(),
    /** @param {{ provider?: unknown, accountId?: unknown, model?: string | null }} body */
    clearCooldown: (body) => {
      const record = requireAccount(body ?? {})
      return { ok: true, cleared: selector.clearCooldown({ provider: record.provider, accountId: record.accountId, model: body?.model ?? null }), inventory: snapshot() }
    },
  })

  return { api, close: () => { logins.close(); return state.flush() } }
}
