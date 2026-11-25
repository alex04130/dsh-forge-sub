// store/state：forge-subscription 的全部持久状态。stateDir 只在这里解析，别处不得再拼路径。
//
//   <stateDir>/accounts.json    账号登记（人改的：别名、置顶、停用、倍数；以及移除后的墓碑）
//   <stateDir>/readings.json    额度读数（机器写的：每次刷新的结果与失败原因）
//   <stateDir>/settings.json    每供应商的自动切换开关、模型启停、limits、allowlist、本地登记的模型
//   <stateDir>/selection.json   冷却表与会话游标
//
// 人改的和机器写的分文件存，互不覆盖。这里不存任何密钥：key 型账号只记凭据引用名与指纹。
import { homedir } from 'node:os'
import { join } from 'node:path'
import { openJsonStore } from './json-store.js'
import { PROVIDER_IDS } from '../core/ids.js'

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
 *   | { kind: 'runtime-slot', slot: string, managed?: boolean, auth?: string, tokenRef?: string }} AccountSource
 *   runtime-slot：slot 是 'default'（官方工具的缺省登录）或这个账号专用目录的绝对路径。
 *   managed：这个目录是面板登录时由本插件建的（移除账号时一并删掉）。auth：登录方式。
 *   tokenRef：Claude 长期 token 在 DSH 凭据库里的引用名（token 本身不在这里）。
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
 * @typedef {{ version: 1, accounts: AccountRecord[], removed: string[] }} AccountsFile  removed：被用户移除的「provider:accountId」，发现逻辑不会把它们加回来。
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
  const sameSource = JSON.stringify(current.source) === JSON.stringify(found.source)
  const sameMeta = (found.email === undefined || current.email === found.email) && (found.plan === undefined || current.plan === found.plan)
  if (sameSource && sameMeta) return file
  const next = { ...current, source: found.source, ...(found.email === undefined ? {} : { email: found.email }), ...(found.plan === undefined ? {} : { plan: found.plan }) }
  return { ...file, accounts: file.accounts.map((account, i) => (i === index ? next : account)) }
}
