// store/state：forge-subscription 的全部持久状态。stateDir 只在这里解析，别处不得再拼路径。
//
//   <stateDir>/accounts.json    账号登记（人改的：别名、置顶、停用、倍数；移除后的墓碑；「设为当前」的切号记录）
//   <stateDir>/readings.json    额度读数（机器写的：每次刷新的结果与失败原因）
//   <stateDir>/settings.json    每供应商的自动切换开关、模型启停、limits、allowlist、本地登记的模型
//   <stateDir>/selection.json   冷却表与会话游标
//
// 人改的和机器写的分文件存，互不覆盖。这里不存任何密钥：key 型账号只记凭据引用名与指纹。
import { lstat, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { openJsonStore } from './json-store.js'
import { PROVIDER_IDS, poolInfo, poolOf } from '../core/ids.js'
import { currentOfPool } from '../core/selection.js'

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
 * @typedef {{ at: number, by: 'panel' | 'leader' | 'login', provider: string, pool: string | null, from: string | null, to: string }} SwitchEntry
 *   一次「设为当前」：谁（面板、leader、登录后自动）、何时、哪一家哪个池、从哪个账号换到哪个账号（from 为 null 是之前没有当前号）。
 * @typedef {{ version: 1, accounts: AccountRecord[], removed: string[], switches?: SwitchEntry[] }} AccountsFile
 *   removed：被用户移除的「provider:accountId」，发现逻辑不会把它们加回来。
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
 * }} SettingsFile
 * @typedef {{ version: 1, cooldowns: any[], cursors: Record<string, string> }} SelectionFile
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
    /** 自动切换开关：没设置过的供应商缺省为开。 @param {string} provider */
    autoSwitch(provider) {
      return settings.get().autoSwitch[provider] !== false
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

/** 谁发起的「设为当前」。 */
export const SWITCH_SOURCES = Object.freeze(['panel', 'leader', 'login'])

/**
 * 把一个账号设为它所在池的当前账号（置顶）：同一家、同一个池里别的账号取消置顶；别的池、不属于任何池的账号都不动。
 * 没有池的供应商（grok、kimi……）整家算一组，和以前「每家只有一个置顶」一样。
 * 给了 audit 就记一条切号记录（只留最近 MAX_SWITCHES 条）。
 * 纯函数：账号不在、或它已经是这个池唯一的置顶时返回同一个引用（不写盘、不记录）。不管启停：停用的号置顶了也不算当前号。
 * @param {AccountsFile} file
 * @param {{ provider: string, accountId: string }} target
 * @param {{ by: 'panel' | 'leader' | 'login', at: number }} [audit]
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
  const entry = { at: audit.at, by: audit.by, provider: record.provider, pool, from: from?.accountId ?? null, to: record.accountId }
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
