// host/service：forge-subscription 的全部业务。HTTP 路由与进程内服务（ctx.forgeSubscription）都只是它的薄封装。
//
// 这里把四样东西接在一起：账号登记（store）、读数与新鲜度（core/freshness）、对外契约（core/inventory、core/models）、
// 选号与冷却（core/selection）。所有外部依赖（凭据、fetch、官方 CLI、时钟）都由调用方注入，方便测试。
//
// 账号有两种存法（由供应商条目的 storage 决定）：
//   dir     每个账号一个官方工具的配置目录（槽），登录状态由官方工具自己管理；
//   secret  账号没有目录，槽只是一个生成的 id，登录结果整份写进 DSH 凭据库（引用名带插件前缀），账号登记里只有引用名。
//           每次调用供应商（额度、目录），都交给它绑定到那一条的 accessor { read, write }。目前只有原生接入的 Grok 是这种。
// 原生接入的模型路由要的东西（某家的账号表、某个账号的 accessor、只在这些账号里选号）由 native 给出，只在进程内用：
// 不进 ctx.forgeSubscription，也不进任何路由。
//
// DeepSeek 一栏另有一行「DSH 自己登录的 DeepSeek 账号」（host/dsh-account.js）：只读，不进登记表、不进选号，
// 只能刷新；DSH 没登录或没有账号服务时没有这一行。
import { PROVIDERS, accountIdFor, canonicalProviderId, loginKindOf, providerInfo } from '../core/ids.js'
import { ServiceError, ERROR_CODES } from '../core/errors.js'
import { buildInventory, isExhaustedEvidence, normalizeWindow, REASONS } from '../core/inventory.js'
import { buildModels, normalizeAllowlist, normalizeLimits, setModelEnabled } from '../core/models.js'
import { createQuotaFreshness, ageOf } from '../core/freshness.js'
import { FAILURE, createSelector, windowKey } from '../core/selection.js'
import { groupAgyModels } from '../providers/runtime/agy-usage.js'
import { DEFAULT_SLOT } from '../providers/runtime/index.js'
import { readingKey, upsertDiscovered } from '../store/state.js'
import { DSH_ACCOUNT_ID, accountClientMetadata } from '../providers/deepseek-account/index.js'
import { createDshAccountRow } from './dsh-account.js'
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
 *   onAccountsChanged?: (provider: string) => void,
 *   deepseekAccount?: () => unknown,
 *   deepseekAccountClient?: () => import('../providers/deepseek-account/index.js').AccountClient,
 *   dshCallTimeoutMs?: number,
 * }} deps  accountsDir：面板登录时为每个新账号建目录的地方（各家官方工具把自己的登录状态存在里面）。
 *           spawnTerminal：宿主提供的伪终端（只有 Claude 的长期 token 登录要用）；没有就不提供那种登录方式。
 *           onAccountsChanged：某家的账号（登录、移除、启停、置顶）或模型设置（启停、allowlist）变了之后调用
 *           （插件入口据此通知 DSH 重新列原生路由的模型：那份目录取决于启用了哪些账号、哪些模型）。
 *           deepseekAccount：现取 DSH 的 deepseekAccount 服务（可选依赖：headless 里没有，那时就没有那一行）。
 *           deepseekAccountClient：读余额与资料时交给它的 client 参数（缺省用本插件自己的版本号）。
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

  /** DeepSeek 一栏里 DSH 自己登录的那一行（只读、只在内存里）。 */
  const DSH_TARGET = Object.freeze({ provider: 'deepseek', accountId: DSH_ACCOUNT_ID })
  /** @param {string} provider @param {string | undefined} accountId */
  const isDshTarget = (provider, accountId) => provider === DSH_TARGET.provider && accountId === DSH_TARGET.accountId
  const dshAccount = createDshAccountRow({
    service: () => (typeof deps.deepseekAccount === 'function' ? deps.deepseekAccount() : undefined),
    client: () => (typeof deps.deepseekAccountClient === 'function' ? deps.deepseekAccountClient() : accountClientMetadata({ pluginVersion: deps.version ?? null, now: now() })),
    now,
    // 换了登录：上一个登录留下的失败冷却不再算数，下一次读盘点照常去读。
    onChanged: () => freshness.forget(DSH_TARGET),
    ...(typeof deps.dshCallTimeoutMs === 'number' ? { timeoutMs: deps.dshCallTimeoutMs } : {}),
  })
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
   * 旧版经官方 CLI 登记的同一家账号（缺省槽、或带自己目录的槽）也是 runtime-slot，却没有这样的一条。
   * @param {import('../store/state.js').AccountRecord} record
   */
  const isSecretRecord = (record) => record.source.kind === 'runtime-slot' && secretStorage(record.provider)
    && typeof record.source.tokenRef === 'string' && record.source.tokenRef.startsWith(secretPrefix(record.provider))
  /** @param {string} provider */
  const notifyAccounts = (provider) => { try { deps.onAccountsChanged?.(provider) } catch (error) { warn('forge-subscription: 通知账号变化失败', error) } }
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
   * 同一家可以既有 API key 账号又有官方登录的账号（kimi、grok），两种账号的读法不同：按账号的来源判断。
   * @param {string} provider @param {string} [accountId]
   */
  const canFetch = (provider, accountId) => {
    if (isDshTarget(provider, accountId)) return dshAccount.available()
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
    // DSH 自己登录的那一行不在登记表里：面板对它只能刷新（refresh 自己先认出它，不走这里）。
    if (body.accountId === DSH_ACCOUNT_ID && (provider === null || provider === DSH_TARGET.provider)) {
      throw new ServiceError(ERROR_CODES.ACTION_UNSUPPORTED, '这一行是 DSH 自己登录的 DeepSeek 账号，面板里只能刷新')
    }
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
        // DSH 自己的 DeepSeek 账号：只问它此刻登没登录（只读本地，不联网），不进登记表。
        await dshAccount.discover()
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
    // DSH 自己登录的那一行：读数只在内存里，由它自己记（不写读数表）。
    if (isDshTarget(target.provider, target.accountId)) return dshAccount.fetch()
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
        if (secretStorage(target.provider)) {
          // 凭据在 DSH 凭据库里：交给供应商一个读写口，它自己读、刷新后自己写回；值不经过这里。
          const accessor = accessorFor(record)
          if (accessor === undefined) throw Object.assign(new Error('这个账号没有保存的登录凭据，需要重新登录'), { code: ERROR_CODES.QUOTA_AUTH_REQUIRED })
          secrets.accessor = accessor
          secrets.accountKey = record.accountId
        } else if (typeof record.source.tokenRef === 'string') {
          // 用长期 token 登录的账号：token 只从凭据库现取，交给官方二进制，别处不留。
          const token = (await deps.credentials()?.resolve(record.source.tokenRef))?.value
          if (typeof token !== 'string' || token === '') throw Object.assign(new Error('凭据库里找不到这个账号的长期 token'), { code: ERROR_CODES.QUOTA_AUTH_REQUIRED })
          secrets.oauthToken = token
        }
        // secret 型是 HTTP 读数，用 HTTP 的超时；其余是起官方 CLI，用 CLI 的超时。
        result = await runtime.quota(record.source.slot, { timeoutMs: secretStorage(target.provider) ? deps.config.requestTimeoutMs : deps.config.cliTimeoutMs, ...secrets })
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
    const writable = typeof deps.credentials()?.set === 'function'
    // secret 型的登录结果只能存进凭据库：凭据库不能写就没法登录。
    if (runtime.storage === 'secret' && !writable) return []
    const terminal = typeof deps.spawnTerminal?.() === 'function' && writable
    const isToken = runtime.storage !== 'secret' && record !== undefined && record.source.kind === 'runtime-slot' && typeof record.source.tokenRef === 'string'
    const experimental = runtime.login.experimental === true
    return runtime.login.methods
      .filter((method) => method.needs !== 'terminal' || terminal)
      .filter((method) => record === undefined || (method.needs === 'terminal') === isToken)
      // kind：方式的种类，面板按它给每种方式一个按钮（条目没声明时按 id 认，grok 的条目就是这样）。
      .map((method) => ({ id: method.id, label: method.label, ...kindOf(method), ...(experimental ? { experimental: true } : {}) }))
  }

  /** @param {{ id: string, kind?: string }} method */
  function kindOf(method) {
    const kind = loginKindOf(method)
    return kind === null ? {} : { kind }
  }

  /**
   * 这家能怎么加账号：官方登录流程，和 / 或在面板里填 API key。
   * 一家两样都有时（kimi、grok），实验性的登录排在 API key 后面，其余排在前面。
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

  function buildSources() {
    /** @type {Record<string, { accounts: any[], reason?: string, autoSwitch: boolean, login: { methods: Array<{ id: string, label: string, kind?: string, experimental?: boolean }>, canAdd: boolean } }>} */
    const sources = {}
    for (const info of PROVIDERS) {
      const accounts = allAccounts().filter((account) => account.provider === info.id).map(rawAccount)
      // DSH 自己登录的 DeepSeek 账号排在这一栏最前面（它是 DSH 缺省模型用的那个登录）。
      if (info.id === DSH_TARGET.provider && dshAccount.present()) accounts.unshift(dshAccount.raw())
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

  /** runtime 型的目录来自官方 runtime 自己（secret 型来自供应商自己的接口）。结果带时间缓存；失败不拿旧目录顶替。 */
  async function runtimeCatalog(provider) {
    const runtime = runtimeProvider(provider)
    if (typeof runtime?.models !== 'function') return { error: '官方 runtime 尚未接入，暂时读不到模型目录' }
    const cached = catalogs.get(provider)
    if (cached !== undefined && now() - cached.at <= deps.config.catalogTtlMs && cached.models !== undefined) return { models: cached.models }
    const secret = secretStorage(provider)
    const account = allAccounts().find((entry) => entry.provider === provider && entry.enabled && entry.source.kind === 'runtime-slot' && (!secret || accessorFor(entry) !== undefined))
    if (account === undefined || account.source.kind !== 'runtime-slot') return { error: secret ? '还没有登录的账号' : '没有找到已登录的官方 runtime' }
    try {
      const extras = secret ? { accessor: accessorFor(account), accountKey: account.accountId } : {}
      const models = await runtime.models(account.source.slot, { timeoutMs: secret ? deps.config.requestTimeoutMs : deps.config.cliTimeoutMs, ...extras })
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
      // secret 型（原生接入）的目录来自它自己的接口；没有这种账号时，key 型照旧看 DSH 的路由。
      const native = secretStorage(info.id) && allAccounts().some((account) => account.provider === info.id && isSecretRecord(account))
      const result = info.kind === 'key' && !native ? await hostCatalog(info.id) : await runtimeCatalog(info.id)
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
    if (dshAccount.present()) freshness.touch({ ...DSH_TARGET, fetchedAt: dshAccount.fetchedAt(), windows: [] })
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
    // DSH 自己登录的那一行不在登记表里：单独认出来。
    const dshOnly = single && isDshTarget(provider ?? DSH_TARGET.provider, /** @type {string} */ (scope.accountId))
    if (dshOnly && !dshAccount.present()) throw new ServiceError(ERROR_CODES.UNKNOWN_ACCOUNT, '没有这个账号：' + scope.accountId)
    const withDsh = dshAccount.present() && (dshOnly || (!single && (provider === null || provider === DSH_TARGET.provider)))
    /** @type {Array<{ provider: string, accountId: string }>} */
    const targets = [
      ...(withDsh ? [DSH_TARGET] : []),
      ...(dshOnly ? [] : single
        ? [requireAccount({ provider: provider ?? undefined, accountId: scope.accountId })]
        : allAccounts().filter((account) => (provider === null || account.provider === provider) && account.enabled)),
    ].map((account) => ({ provider: account.provider, accountId: account.accountId }))
    // 显式刷新时连资料（联系方式）也重读一次。
    if (withDsh) dshAccount.wantProfile()
    const presentNow = (/** @type {{ provider: string, accountId: string }} */ target) => isDshTarget(target.provider, target.accountId) || present.has(readingKey(target.provider, target.accountId))
    const fetchable = targets.filter((account) => canFetch(account.provider, account.accountId) && presentNow(account))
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
    // 旧版经官方 CLI 登记的这家账号（没有本插件的那一条凭据）：重新登录等于换成一个新的原生账号，成功后旧的那条随之拿掉。
    const legacy = secret && existing !== undefined && !isSecretRecord(existing)
    /** 这次登录会登记一个新账号（登录没成就不留下它）。 */
    const fresh = existing === undefined || legacy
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
        let tokenRef = existing?.source.kind === 'runtime-slot' && !legacy ? existing.source.tokenRef : undefined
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
          ...(slot === DEFAULT_SLOT ? {} : { managed: fresh ? true : (existing?.source.kind === 'runtime-slot' && existing.source.managed === true) }),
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
        // 重新登录过了：之前因为登录失效记下的冷却不再成立（额度、限流的冷却照旧）。
        selector.clearCooldown({ provider, accountId, reasons: [FAILURE.AUTH, FAILURE.INVALID_CREDENTIAL, FAILURE.MISSING_CREDENTIAL] })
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
    selector.clearCooldown({ provider, accountId })
  }

  /**
   * 拿掉一个账号，连同插件替它建的东西：专用目录、它在凭据库里的那一条（长期 token 或原生登录的凭据包）、供应商内存里的状态。
   * 缺省登录与凭据库里的 key 不是插件建的：只从面板里拿掉并记住（发现逻辑不再加回来），不动官方工具的登录、不删 key。
   * @param {import('../store/state.js').AccountRecord} record
   */
  async function discardAccount(record) {
    const secretAccount = isSecretRecord(record)
    const owned = record.source.kind === 'runtime-slot' && (record.source.managed === true || secretAccount)
    // 先换代：此刻还在跑的刷新拿着的读写口从此写不进来，不会在 unset 之后把凭据写回去。
    if (secretAccount && record.source.kind === 'runtime-slot' && typeof record.source.tokenRef === 'string') nextGeneration(record.source.tokenRef)
    await dropAccount(record.provider, record.accountId, !owned)
    if (record.source.kind !== 'runtime-slot' || !owned) return
    if (typeof record.source.tokenRef === 'string') await storeSecret(deps.credentials(), record.source.tokenRef, null).catch((error) => warn('forge-subscription: 删除凭据库里的登录凭据失败', error))
    if (secretAccount) {
      try { runtimeProvider(record.provider)?.forget?.(record.accountId) } catch (error) { warn('forge-subscription: 清理账号的内存状态失败', error) }
    } else if (insideAccountsDir(record.source.slot)) {
      // 包括旧版为这家账号建的官方 CLI 目录（里面有它的登录状态）。
      await rm(record.source.slot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch((error) => warn('forge-subscription: 删除账号目录失败', error))
    }
  }

  /** 旧版登记的账号重新登录成了原生账号之后，拿掉旧的那条。 @param {import('../store/state.js').AccountRecord} record */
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
      // 启停与置顶会改变原生路由的目录（没有启用账号时它是空的；目录取自置顶的那个），所以都要通知。
      case 'pin':
        // 每家只有一个置顶：置顶这个，同时取消同家其它账号的置顶。
        await state.accounts.update((file) => ({
          ...file,
          accounts: file.accounts.map((account) => (account.provider !== record.provider ? account : { ...account, pinned: account.accountId === record.accountId })),
        }))
        notifyAccounts(record.provider)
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
        await discardAccount(record)
        notifyAccounts(record.provider)
        break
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
    // 原生路由只列启用的模型：让 DSH 重新列一次。
    notifyAccounts(provider)
    return { ok: true, provider, model, enabled, models: await models() }
  }

  /** @param {{ limits?: unknown, allowlist?: unknown }} body */
  async function setPolicy(body) {
    await state.settings.update((file) => ({
      ...file,
      ...(body?.limits === undefined ? {} : { limits: normalizeLimits(body.limits) }),
      ...(body?.allowlist === undefined ? {} : { allowlist: normalizeAllowlist(body.allowlist) }),
    }))
    // allowlist 决定原生路由能列哪些模型。
    if (body?.allowlist !== undefined) for (const provider of Object.keys(deps.runtimeProviders)) if (secretStorage(provider)) notifyAccounts(provider)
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

  /**
   * 原生接入的模型路由用的选号：候选只有这家 secret 型的账号（同一家的 API key 账号走不了这条路由）。
   * 不做发现：这些账号只来自面板登录，登记表就在内存里；每一步只有内存里的查找。
   * @param {{ provider?: unknown, model?: unknown, sessionId?: unknown }} request
   */
  function acquireNative(request) {
    const provider = requireProvider(request?.provider)
    if (typeof request?.model !== 'string' || request.model === '') throw new ServiceError(ERROR_CODES.BAD_REQUEST, 'model 必填')
    if (!isModelEnabled(provider, request.model)) throw new ServiceError(ERROR_CODES.UNKNOWN_MODEL, '这个模型已被停用：' + request.model)
    const native = new Set(allAccounts().filter((account) => account.provider === provider && isSecretRecord(account)).map((account) => account.accountId))
    return selector.begin({
      provider,
      model: request.model,
      ...(typeof request.sessionId === 'string' ? { sessionId: request.sessionId } : {}),
      candidates: candidatesFor(provider).filter((candidate) => native.has(candidate.accountId)),
      allowlist: state.settings.get().allowlist,
      limits: effectiveLimits(),
    })
  }

  /**
   * 模型请求发现这个账号的登录已经失效：记进读数的 lastError，面板据此显示「需要重新登录」。
   * @param {string} provider @param {string} accountId @param {string} message 不含任何令牌
   */
  async function reportAuthLost(provider, accountId, message) {
    if (findRecord(provider, accountId) === undefined) return
    const key = readingKey(provider, accountId)
    const at = now()
    await state.readings.update((file) => {
      const previous = file.readings[key] ?? { fetchedAt: null, windows: [] }
      return { ...file, readings: { ...file.readings, [key]: { ...previous, lastError: { code: ERROR_CODES.QUOTA_AUTH_REQUIRED, message: String(message).slice(0, 500), at } } } }
    })
  }

  /** 只在进程内给原生接入的模型路由用的方法（不进 ctx.forgeSubscription，不进任何路由）。 */
  const native = Object.freeze({
    /** 这家 secret 型的账号（不含任何凭据）。 @param {string} provider */
    accounts: (provider) => allAccounts()
      .filter((account) => account.provider === provider && isSecretRecord(account))
      .map((account) => ({ accountId: account.accountId, label: account.label, enabled: account.enabled, pinned: account.pinned })),
    /** @param {string} provider @param {string} accountId */
    accessor: (provider, accountId) => {
      const record = findRecord(provider, accountId)
      return record === undefined ? undefined : accessorFor(record)
    },
    /**
     * 这些模型里，选号此刻不会一口拒绝的那些：没在插件里停用，allowlist 也放行了至少一个启用的这家原生账号。
     * @param {string} provider @param {string[]} models
     */
    usableModels: (provider, models) => {
      const enabled = new Set(allAccounts().filter((account) => account.provider === provider && account.enabled && isSecretRecord(account)).map((account) => account.accountId))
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
    /** 选号的内部表有多大（只给测试与诊断：绑定数、会话游标数）。 */
    stats: () => selector.stats(),
  })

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
    /**
     * 贴回：授权页给的代码（code），或浏览器最后停在的那个本机回调地址（callbackUrl，转交给官方登录进程）。
     * callbackUrl 含授权码，是秘密：不记日志、不存、不回显，错误信息里也不带它的任何部分。
     * @param {{ id?: unknown, code?: unknown, callbackUrl?: unknown }} body
     */
    loginSubmit: (body) => ({ ok: true, login: body?.callbackUrl !== undefined ? logins.relay(body?.id, body.callbackUrl) : logins.submit(body?.id, body?.code) }),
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

  return {
    api,
    native,
    /** DSH 的 DeepSeek 账号登录变了（插件入口在 credentials/record-updated 与 deepseek-account/signed-out 上调用）。 */
    deepseekAccountChanged: () => dshAccount.changed(),
    close: () => { logins.close(); return state.flush() },
  }
}
