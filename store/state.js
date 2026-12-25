// store/state：forge-subscription 的全部持久状态。stateDir 只在这里解析，别处不得再拼路径。
//
//   <stateDir>/accounts.json    账号登记（人改的：别名、置顶、停用、倍数；移除后的墓碑；「设为当前」的切号记录）
//   <stateDir>/readings.json    额度读数（机器写的：每次刷新的结果与失败原因）
//   <stateDir>/settings.json    每供应商的自动切换开关、模型启停、limits、allowlist、人加的模型；
//                               另有可选的总闸、模型参数、映射（core/model-settings.js 读，坏的当没有）
//   <stateDir>/selection.json   冷却表与会话游标
//   <stateDir>/events.json      额度事件日志（host/seam-log.js 自己管：几个进程共用，加锁追加）
//   <stateDir>/usage.json       用量统计（host/usage.js 自己管：几个进程共用，落盘时加锁合并，不经这里的 json-store）
//
// 人改的和机器写的分文件存，互不覆盖。这里不存任何密钥：key 型账号只记凭据引用名与指纹。
import { lstat, readdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { openJsonStore } from './json-store.js'
import { PROVIDER_IDS, accountIdFor, poolInfo, poolOf } from '../core/ids.js'
import { currentOfPool } from '../core/selection.js'
import { autoSwitchAllOf } from '../core/model-settings.js'

export const STATE_DIR_NAME = 'forge-subscription'

/**
 * DSH 家目录：$DSH_HOME（空白视为未设置），否则 ~/.dsh。与宿主 home-paths 的规则一致。
 * @param {Record<string, string | undefined>} [env]
 */
export function dshHome(env = process.env) {
  const override = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return override !== '' ? override : join(homedir(), '.dsh')
}

/**
 * 状态目录的唯一解析点。显式配置优先，否则 <DSH 家目录>/state/forge-subscription。
 * @param {{ stateDir?: string | null, env?: Record<string, string | undefined> }} [options]
 */
export function resolveStateDir(options = {}) {
  const configured = typeof options.stateDir === 'string' ? options.stateDir.trim() : ''
  return configured !== '' ? configured : join(dshHome(options.env), 'state', STATE_DIR_NAME)
}

/**
 * @typedef {{ kind: 'credential-ref', ref: string }
 *   | { kind: 'runtime-slot', slot: string, managed?: boolean, auth?: string, tokenRef?: string, pool?: string }} AccountSource
 *   runtime-slot：slot 是 'default'（官方工具的缺省登录）或这个账号专用目录的绝对路径（secret 型是一个生成的 id）。
 *   managed：这个目录是面板登录时由本插件建的（移除账号时一并删掉）。auth：登录方式。
 *   tokenRef：Claude 长期 token、或原生登录的凭据包在 DSH 凭据库里的引用名（值本身不在这里）。
 *   pool：账号所在的池（core/ids 的 POOLS，例如 chatgpt 的 'codex'、'siwc'），只有本插件原生登录进某个池的账号才写。
 *         没有池的供应商的账号不写，读法用 core/ids 的 poolOf。chatgpt 没写池的旧记录（经官方 codex 登录的）加载时拿掉，
 *         见 retireCodexHomeAccounts。
 * @typedef {{
 *   provider: string,
 *   accountId: string,
 *   identity: string,
 *   label: string,
 *   enabled: boolean,
 *   pinned: boolean,
 *   multiplier: number,
 *   email?: string,
 *   plan?: string,
 *   source: AccountSource,
 *   createdAt: number,
 * }} AccountRecord
 * @typedef {{ at: number, by: 'panel' | 'leader' | 'login' | 'auto', provider: string, pool: string | null, from: string | null, to: string, reason?: string, actorSessionId?: string }} SwitchEntry
 *   一次「设为当前」：谁（面板、leader、登录后自动、本模块自己）、何时、哪一家哪个池、从哪个账号换到哪个账号（from 为 null 是之前没有当前号）。
 *   reason：为什么换（可选）。by 'auto' 只由本模块自己写：'quota-exhausted'（额度用尽，全局切号）、'only-key'（加载时池里只有一把 key）、'only-account'（桥开着时 claude 只有一个启用账号）。
 *   actorSessionId：leader 经接缝切号时，调用的那个会话（可选）。
 * @typedef {{ version: 1, accounts: AccountRecord[], removed: string[], switches?: SwitchEntry[], currentCleared?: string[] }} AccountsFile
 *   removed：被用户移除的「provider:accountId」，发现逻辑不会把它们加回来。
 *   currentCleared：人取消过当前号（取消置顶、停用、移除了当前号）的池：claude 记家名 'claude'，有它就不再做 'only-account' 置顶；key 池记「家/池」（如 'kimi/key'），有它加载时就不再做 'only-key' 置顶（host/service.js）。
 *   switches：切号记录，最近的在后，最多 MAX_SWITCHES 条；旧文件没有这个字段，当作空表。
 * @typedef {{ fetchedAt: number | null, windows: any[], balances?: any, lastError?: { code: string, message: string, at: number } | null, unavailable?: string | null }} ReadingRecord
 * @typedef {{ version: 1, readings: Record<string, ReadingRecord> }} ReadingsFile
 * @typedef {{
 *   version: 1,
 *   autoSwitch: Record<string, boolean>,
 *   disabledModels: Record<string, string[]>,
 *   limits: Record<string, { models: string[] }>,
 *   allowlist: Record<string, string[]>,
 *   localModels: Record<string, any[]>,
 *   autoSwitchAll?: boolean,
 *   modelSettings?: Record<string, import('../core/model-settings.js').ModelSettings>,
 *   modelMappings?: Record<string, Record<string, string>>,
 * }} SettingsFile
 *   后三项是可选的：旧文件没有，不在校验里（坏了只当没有，不让整份作废），一律经 core/model-settings.js 读。
 * @typedef {{ version: 1, cooldowns: any[], cursors: Record<string, string>, served?: Record<string, { provider: string, pool: string | null, accountId: string, model: string, at: number }> }} SelectionFile
 *   served：每个会话上一步落在哪个号上（接缝的 servingSessions().last，只供观察、不参与选号）；旧文件没有。
 */

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** @param {string} provider @param {string} accountId */
export function readingKey(provider, accountId) {
  return provider + ':' + accountId
}

/**
 * 打开四个状态文件。
 * @param {{ stateDir: string, now?: () => number }} options
 */
export async function openState(options) {
  const dir = options.stateDir
  const now = options.now
  const accounts = await openJsonStore({
    file: join(dir, 'accounts.json'),
    now,
    /** @returns {AccountsFile} */
    initial: () => ({ version: 1, accounts: [], removed: [] }),
    validate: /** @type {(v: unknown) => v is AccountsFile} */ ((v) => isObject(v) && Array.isArray(/** @type {any} */ (v).accounts) && Array.isArray(/** @type {any} */ (v).removed)),
  })
  const readings = await openJsonStore({
    file: join(dir, 'readings.json'),
    now,
    /** @returns {ReadingsFile} */
    initial: () => ({ version: 1, readings: {} }),
    validate: /** @type {(v: unknown) => v is ReadingsFile} */ ((v) => isObject(v) && isObject(/** @type {any} */ (v).readings)),
  })
  const settings = await openJsonStore({
    file: join(dir, 'settings.json'),
    now,
    /** @returns {SettingsFile} */
    initial: () => ({ version: 1, autoSwitch: {}, disabledModels: {}, limits: {}, allowlist: {}, localModels: {} }),
    validate: /** @type {(v: unknown) => v is SettingsFile} */ ((v) => isObject(v) && isObject(/** @type {any} */ (v).autoSwitch) && isObject(/** @type {any} */ (v).disabledModels)
      && isObject(/** @type {any} */ (v).limits) && isObject(/** @type {any} */ (v).allowlist) && isObject(/** @type {any} */ (v).localModels)),
  })
  const selection = await openJsonStore({
    file: join(dir, 'selection.json'),
    now,
    /** @returns {SelectionFile} */
    initial: () => ({ version: 1, cooldowns: [], cursors: {} }),
    validate: /** @type {(v: unknown) => v is SelectionFile} */ ((v) => isObject(v) && Array.isArray(/** @type {any} */ (v).cooldowns) && isObject(/** @type {any} */ (v).cursors)),
  })

  return {
    dir,
    accounts,
    readings,
    settings,
    selection,
    /** 四个文件打开时攒下的告警（损坏留底等），交给 describe() 上报。 */
    warnings() {
      return [...accounts.warnings, ...readings.warnings, ...settings.warnings, ...selection.warnings]
    },
    /**
     * 这家此刻换不换号：总闸开着，而且本家开着。凡判断换不换号的都用它。
     * @param {string} provider
     */
    autoSwitch(provider) {
      return autoSwitchAllOf(settings.get()) && this.autoSwitchOwn(provider)
    },
    /** 「允许自动换号」总闸（没设过是开）。 */
    autoSwitchAll() {
      return autoSwitchAllOf(settings.get())
    },
    /**
     * 本家自己的自动切换开关：没设置过的供应商缺省为关（主人 2026-12-05：「自动切换默认是关，但是可以打开」）；settings.json 里明写了 true 才开，
     * 明写的 true、false 照旧。
     * @param {string} provider
     */
    autoSwitchOwn(provider) {
      return settings.get().autoSwitch[provider] === true
    },
    async flush() {
      await Promise.all([accounts.flush(), readings.flush(), settings.flush(), selection.flush()])
    },
  }
}

/**
 * 把一个账号并入登记表（发现逻辑用）：已存在就只补 source / identity，不动用户改过的别名、置顶、停用、倍数。
 * 被用户移除过的账号不会被加回来。纯函数，返回同一个引用表示没有变化。
 * @param {AccountsFile} file
 * @param {{ provider: string, accountId: string, identity: string, label: string, source: AccountSource, email?: string, plan?: string }} found
 * @param {number} now
 * @returns {AccountsFile}
 */
export function upsertDiscovered(file, found, now) {
  if (!PROVIDER_IDS.includes(found.provider)) return file
  if (file.removed.includes(readingKey(found.provider, found.accountId))) return file
  const index = file.accounts.findIndex((account) => account.provider === found.provider && account.accountId === found.accountId)
  if (index === -1) {
    /** @type {AccountRecord} */
    const record = {
      provider: found.provider,
      accountId: found.accountId,
      identity: found.identity,
      label: found.label,
      enabled: true,
      pinned: false,
      multiplier: 1,
      ...(found.email === undefined ? {} : { email: found.email }),
      ...(found.plan === undefined ? {} : { plan: found.plan }),
      source: found.source,
      createdAt: now,
    }
    return { ...file, accounts: [...file.accounts, record] }
  }
  const current = file.accounts[index]
  const source = keepPool(current.source, found.source)
  const sameSource = JSON.stringify(current.source) === JSON.stringify(source)
  const sameMeta = (found.email === undefined || current.email === found.email) && (found.plan === undefined || current.plan === found.plan)
  if (sameSource && sameMeta) return file
  const next = { ...current, source, ...(found.email === undefined ? {} : { email: found.email }), ...(found.plan === undefined ? {} : { plan: found.plan }) }
  return { ...file, accounts: file.accounts.map((account, i) => (i === index ? next : account)) }
}

/**
 * 池跟着槽走：同一个槽重新登记时没写池，就沿用原来的池（写了就以新写的为准）。
 * 免得重新登录时拼来源漏了这一项，账号悄悄掉出它的池。
 * @param {AccountSource} previous @param {AccountSource} next
 * @returns {AccountSource}
 */
function keepPool(previous, next) {
  if (previous.kind !== 'runtime-slot' || next.kind !== 'runtime-slot' || typeof previous.pool !== 'string') return next
  if (next.pool !== undefined || next.slot !== previous.slot) return next
  return { ...next, pool: previous.pool }
}

/** 切号记录最多留这么多条（最近的）：leader 频繁切号时状态文件不能无限长。 */
export const MAX_SWITCHES = 200

/** 谁发起的「设为当前」。auto：本模块自己（Kimi key 池的全局切号、加载时给唯一的一把 key 置顶）。 */
export const SWITCH_SOURCES = Object.freeze(['panel', 'leader', 'login', 'auto'])

/**
 * 把一个账号设为它所在池的当前账号（置顶）：同一家、同一个池里别的账号取消置顶；别的池、不属于任何池的账号都不动。
 * 没有池的供应商（grok、deepseek……）整家算一组，和以前「每家只有一个置顶」一样。
 * 给了 audit 就记一条切号记录（只留最近 MAX_SWITCHES 条），audit.reason 给了就一起记下。
 * 纯函数：账号不在、或它已经是这个池唯一的置顶时返回同一个引用（不写盘、不记录）。不管启停：停用的号置顶了也不算当前号。
 * @param {AccountsFile} file
 * @param {{ provider: string, accountId: string }} target
 * @param {{ by: 'panel' | 'leader' | 'login' | 'auto', at: number, reason?: string, actorSessionId?: string }} [audit]
 * @returns {AccountsFile}
 */
export function pinAccount(file, target, audit) {
  if (audit !== undefined && !SWITCH_SOURCES.includes(audit.by)) throw new TypeError('切号记录的来源只能是 ' + SWITCH_SOURCES.join(' / ') + '：' + String(audit.by))
  const record = file.accounts.find((account) => account.provider === target.provider && account.accountId === target.accountId)
  if (record === undefined) return file
  const pool = poolOf(record)
  /** @param {AccountRecord} account */
  const sameGroup = (account) => account.provider === record.provider && poolOf(account) === pool
  /** @param {AccountRecord} account */
  const settled = (account) => !sameGroup(account) || account.pinned === (account.accountId === record.accountId)
  if (file.accounts.every(settled)) return file
  const from = currentOfPool(file.accounts, record.provider, pool)
  const accounts = file.accounts.map((account) => (settled(account) ? account : { ...account, pinned: account.accountId === record.accountId }))
  if (audit === undefined) return { ...file, accounts }
  /** @type {SwitchEntry} */
  const entry = { at: audit.at, by: audit.by, provider: record.provider, pool, from: from?.accountId ?? null, to: record.accountId, ...(typeof audit.reason === 'string' ? { reason: audit.reason } : {}), ...(typeof audit.actorSessionId === 'string' ? { actorSessionId: audit.actorSessionId } : {}) }
  const previous = Array.isArray(file.switches) ? file.switches : []
  return { ...file, accounts, switches: [...previous, entry].slice(-MAX_SWITCHES) }
}

/**
 * 新登录进某个池的账号：池里没有别的启用账号时把它设为当前（用户刚亲手登录它，等于选了它），记一条 by 'login' 的切号记录；
 * 池里还有别的启用账号时不动任何置顶（当前号只由人定，面板提示「要用它就点设为当前」）。
 * 只管属于某个池的账号：没有池的供应商照旧不自动置顶。纯函数，没有变化时返回同一个引用。
 * @param {AccountsFile} file
 * @param {{ provider: string, accountId: string }} target 刚登录成功、已经登记进 file 的账号
 * @param {number} at
 * @returns {AccountsFile}
 */
export function pinOnFirstLogin(file, target, at) {
  const record = file.accounts.find((account) => account.provider === target.provider && account.accountId === target.accountId)
  if (record === undefined || record.enabled === false) return file
  const pool = poolOf(record)
  if (pool === null) return file
  const others = file.accounts.some((account) => account.provider === record.provider && account.accountId !== record.accountId && account.enabled !== false && poolOf(account) === pool)
  return others ? file : pinAccount(file, target, { by: 'login', at })
}

/** 经官方 codex 登录的 ChatGPT 账号退役之后，chatgpt 的账号都在某个池里；不在的就是那时留下的旧记录。 */
const RETIRED_PROVIDER = 'chatgpt'

/**
 * 经官方 codex 登录的 ChatGPT 账号已经退役（2026-11-27：主人把两个订阅都换成了插件原生的常规登录，旧账号随之移除）。
 * 加载时把以前留下的、不属于任何池的 chatgpt 记录拿掉，连同它们的读数、冷却、会话游标、allowlist 里的名字（置顶在记录里，一起没了），
 * 以及以前移除缺省登录（~/.codex）时记下的 chatgpt 墓碑；不为它们留任何记录（不进「已移除」名单）。
 * 这样的记录若有自己的目录、且目录在本插件 accounts/chatgpt/ 之下，那是面板当年为它建的 CODEX_HOME（里面是插件发起的登录），一并删掉；
 * 别处的路径一概不碰，~/.codex 也不碰（缺省槽不是路径，本来就不会删）。这些记录在 DSH 凭据库里没有东西（经官方 codex 登录的从不写凭据库）。
 * 先改读数、选号、设置三份，最后改账号登记：中途写盘失败时记录还在，下次加载再做一遍。删目录在最后，删不掉只报出来。
 * 幂等：没有要拿掉的就什么也不写，返回 null。
 * @param {Awaited<ReturnType<typeof openState>>} state
 * @param {{ accountsDir: string }} options accountsDir：面板登录时为新账号建目录的地方（<状态目录>/accounts）
 * @returns {Promise<{ accounts: number, directories: number, tombstones: number, failed: string[] } | null>}
 *   accounts：拿掉的记录数；directories：删掉的目录数；tombstones：清掉的墓碑数；failed：没删掉的目录（各一句原因）
 */
export async function retireCodexHomeAccounts(state, options) {
  const file = state.accounts.get()
  const retired = file.accounts.filter((account) => account.provider === RETIRED_PROVIDER && poolOf(account) === null)
  const tombstones = file.removed.filter((key) => key.startsWith(RETIRED_PROVIDER + ':'))
  if (retired.length === 0 && tombstones.length === 0) return null
  const ids = new Set(retired.map((account) => account.accountId))
  const keys = new Set([...ids].map((accountId) => readingKey(RETIRED_PROVIDER, accountId)))
  /** @param {unknown} cursor 「provider/accountId/model」 */
  const retiredCursor = (cursor) => typeof cursor === 'string' && [...ids].some((accountId) => cursor.startsWith(RETIRED_PROVIDER + '/' + accountId + '/'))

  if (ids.size > 0) {
    await state.readings.update((current) => {
      if (!Object.keys(current.readings).some((key) => keys.has(key))) return current
      return { ...current, readings: Object.fromEntries(Object.entries(current.readings).filter(([key]) => !keys.has(key))) }
    })
    await state.selection.update((current) => {
      const cooldowns = current.cooldowns.filter((entry) => !(entry?.provider === RETIRED_PROVIDER && ids.has(entry?.accountId)))
      const cursors = Object.fromEntries(Object.entries(current.cursors).filter(([, cursor]) => !retiredCursor(cursor)))
      if (cooldowns.length === current.cooldowns.length && Object.keys(cursors).length === Object.keys(current.cursors).length) return current
      return { ...current, cooldowns, cursors }
    })
    await state.settings.update((current) => {
      const lists = Object.entries(current.allowlist)
      if (!lists.some(([, accountIds]) => Array.isArray(accountIds) && accountIds.some((accountId) => ids.has(accountId)))) return current
      return { ...current, allowlist: Object.fromEntries(lists.map(([model, accountIds]) => [model, Array.isArray(accountIds) ? accountIds.filter((accountId) => !ids.has(accountId)) : accountIds])) }
    })
  }
  await state.accounts.update((current) => ({
    ...current,
    accounts: current.accounts.filter((account) => !(account.provider === RETIRED_PROVIDER && ids.has(account.accountId))),
    removed: current.removed.filter((key) => !key.startsWith(RETIRED_PROVIDER + ':')),
    // 切号记录里不在任何池里的 chatgpt 条目（以前设旧账号为当前时会有）也不留。
    ...(Array.isArray(current.switches) ? { switches: current.switches.filter((entry) => !(entry?.provider === RETIRED_PROVIDER && poolInfo(RETIRED_PROVIDER, entry?.pool) === null)) } : {}),
  }))

  // 删目录：只删本插件 accounts/chatgpt/ 之下的（当年面板为这个账号建的 CODEX_HOME）。
  const root = resolve(options.accountsDir, RETIRED_PROVIDER)
  let directories = 0
  /** @type {string[]} */
  const failed = []
  for (const account of retired) {
    const slot = account.source.kind === 'runtime-slot' ? account.source.slot : undefined
    if (typeof slot !== 'string' || !isAbsolute(slot)) continue
    const full = resolve(slot)
    if (full === root || !full.startsWith(root + sep)) continue
    try {
      // 已经不在了（比如以前移除时删过）就不算。
      if (!(await lstat(full).then(() => true, (error) => { if (error?.code === 'ENOENT') return false; throw error }))) continue
      await rm(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      directories += 1
    } catch (/** @type {any} */ error) {
      failed.push(full + '：' + String(error?.code ?? error?.message ?? error))
    }
  }
  return { accounts: retired.length, directories, tombstones: tombstones.length, failed }
}

const KIMI = 'kimi'
/** Kimi 缺省登录（~/.kimi-code）的 accountId：与发现逻辑给缺省槽的身份一致（providers/runtime 的 DEFAULT_SLOT）。 */
const KIMI_DEFAULT_LOGIN_ID = accountIdFor(KIMI, 'slot:default')

/**
 * accounts/kimi/ 下现有的各项（名字）。不在就是空的；accounts/kimi 本身不是一个真目录（比如是指到别处的链接）时也当空的：
 * 只清本插件自己的那个目录，不顺着链接去清别处。
 * @param {string} root <accountsDir>/kimi
 * @returns {Promise<string[]>}
 */
async function kimiLeftovers(root) {
  const info = await lstat(root).catch((/** @type {any} */ error) => { if (error?.code === 'ENOENT') return null; throw error })
  if (info === null || !info.isDirectory()) return []
  return readdir(root)
}

/**
 * Kimi 只用 API key（主人 2026-12-02 定）：经官方 Kimi Code CLI 登录的 Kimi 账号（runtime-slot）不再有，Kimi 也就没有账号目录。
 * 加载时把这样的记录拿掉，连同它们的读数、冷却、会话游标、allowlist 里的名字、换到它们的切号记录（置顶在记录里，一起没了），
 * 以及以前移除 Kimi 缺省登录时记下的那条墓碑；API key 账号（credential-ref）和它们的墓碑一字不动。不为拿掉的账号留任何记录。
 * 从它们换到 key 账号的切号记录留着：那是 key 账号成为当前的记录（from 里那个 id 不再指向任何账号，没有害处）。
 * 本插件 accounts/kimi/ 下的每一项都是以前的登录留下的（面板为登录建的 KIMI_CODE_HOME，里面是官方 CLI 的登录令牌），每次加载都清，
 * 不看记录：写完账号登记、还没删目录时进程被杀，删不掉，或者登录做到一半被杀留下的，下次加载照样清掉。
 * 只删这个目录之下的（不跟着链接走：链接本身删掉，它指着的东西不碰），accounts/kimi 本身留着；
 * 别处的路径一概不碰（记录里的目录在别处的也不删），~/.kimi-code 也不碰（缺省槽不是路径）。
 * 这些账号在 DSH 凭据库里没有东西（经官方 Kimi Code CLI 登录的从不写凭据库）。
 * 先改读数、选号、设置三份，最后改账号登记：中途写盘失败时记录还在，下次加载再做一遍。删目录在最后，删不掉的报出来，下次加载再删。
 * 幂等：没有要拿掉的记录、accounts/kimi/ 下也是空的，就什么也不写、不删，返回 null。
 * @param {Awaited<ReturnType<typeof openState>>} state
 * @param {{ accountsDir: string }} options accountsDir：面板登录时为新账号建目录的地方（<状态目录>/accounts）
 * @returns {Promise<{ accounts: number, directories: number, tombstones: number, failed: string[] } | null>}
 *   accounts：拿掉的记录数；directories：删掉的 accounts/kimi/ 下的项数；tombstones：清掉的墓碑数；failed：没删掉的（各一句原因）
 */
export async function retireKimiLoginAccounts(state, options) {
  const file = state.accounts.get()
  const retired = file.accounts.filter((account) => account.provider === KIMI && account.source?.kind === 'runtime-slot')
  const ids = new Set(retired.map((account) => account.accountId))
  const keys = new Set([...ids].map((accountId) => readingKey(KIMI, accountId)))
  /** 登录账号的墓碑（缺省登录那条，或拿掉的记录自己的）；API key 账号的墓碑不算。 @param {string} key */
  const isTombstone = (key) => key === readingKey(KIMI, KIMI_DEFAULT_LOGIN_ID) || keys.has(key)
  const tombstones = file.removed.filter(isTombstone)
  const root = resolve(options.accountsDir, KIMI)
  /** @type {string[]} */
  const failed = []
  const leftovers = await kimiLeftovers(root).catch((/** @type {any} */ error) => { failed.push(root + '：' + String(error?.code ?? error?.message ?? error)); return [] })
  if (retired.length === 0 && tombstones.length === 0 && leftovers.length === 0 && failed.length === 0) return null
  /** @param {unknown} cursor 「provider/accountId/model」 */
  const retiredCursor = (cursor) => typeof cursor === 'string' && [...ids].some((accountId) => cursor.startsWith(KIMI + '/' + accountId + '/'))

  if (ids.size > 0) {
    await state.readings.update((current) => {
      if (!Object.keys(current.readings).some((key) => keys.has(key))) return current
      return { ...current, readings: Object.fromEntries(Object.entries(current.readings).filter(([key]) => !keys.has(key))) }
    })
    await state.selection.update((current) => {
      const cooldowns = current.cooldowns.filter((entry) => !(entry?.provider === KIMI && ids.has(entry?.accountId)))
      const cursors = Object.fromEntries(Object.entries(current.cursors).filter(([, cursor]) => !retiredCursor(cursor)))
      if (cooldowns.length === current.cooldowns.length && Object.keys(cursors).length === Object.keys(current.cursors).length) return current
      return { ...current, cooldowns, cursors }
    })
    await state.settings.update((current) => {
      const lists = Object.entries(current.allowlist)
      if (!lists.some(([, accountIds]) => Array.isArray(accountIds) && accountIds.some((accountId) => ids.has(accountId)))) return current
      return { ...current, allowlist: Object.fromEntries(lists.map(([model, accountIds]) => [model, Array.isArray(accountIds) ? accountIds.filter((accountId) => !ids.has(accountId)) : accountIds])) }
    })
  }
  if (retired.length > 0 || tombstones.length > 0) {
    await state.accounts.update((current) => ({
      ...current,
      accounts: current.accounts.filter((account) => !(account.provider === KIMI && ids.has(account.accountId))),
      removed: current.removed.filter((key) => !isTombstone(key)),
      // 切号记录里换到这些登录账号的 kimi 条目（以前「设为当前」时会有）也不留；从它们换到 key 账号的留着。
      ...(Array.isArray(current.switches) ? { switches: current.switches.filter((entry) => !(entry?.provider === KIMI && ids.has(entry?.to))) } : {}),
    }))
  }

  // 删 accounts/kimi/ 下的每一项（不跟着链接走：rm 删的是链接本身）；accounts/kimi 本身留着。
  let directories = 0
  for (const name of leftovers) {
    const full = join(root, name)
    try {
      await rm(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      directories += 1
    } catch (/** @type {any} */ error) {
      failed.push(full + '：' + String(error?.code ?? error?.message ?? error))
    }
  }
  return { accounts: retired.length, directories, tombstones: tombstones.length, failed }
}
