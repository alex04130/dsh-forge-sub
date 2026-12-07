// @ts-check
// 桥对账号目录唯一的文件操作（claude-bridge 方案 4.1 文件表、G17 乙、G36）：只在 <账号目录>/projects/forge-bridge-<实例 id>/ 下
//   - 写种子：<uuid>.jsonl（每次重建一个新 uuid，写之前照样建目录：本实例的目录空着时可能已被别的实例当陈旧删掉）；
//   - 原生关掉时删本实例这个会话的 <uuid>.jsonl 与同名的 <uuid>/（CLI 把大结果放在那里）；不用 SDK 自己的删会话函数（G17：它在 DSH 进程里
//     按哪个配置目录、哪个项目名找文件没写明）；
//   - 清陈旧的 forge-bridge-* 目录：别的实例留下的、里面最新的修改时间（连目录自己的）早于「claude.suspendMs 与 claude.idleMs 中较大者
//     + 10 分钟」（缺省 40 分钟）才删；本实例的从不当陈旧删；插件加载时与之后每小时查一次（startStaleSweeper）。
// 不读任何文件的内容；不碰账号目录里别的东西（CLI 自己写的 .claude.json、backups/、plugins/store/、sessions/、telemetry/、登录状态，
// 别的 projects/ 子目录）。每个路径都先核过落在 projects/forge-bridge-<id>/ 之内（或就是别的实例的那个目录本身）才动；不跟符号链接。
import { lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

/** 种子与 CLI 转写的项目目录名前缀（G17 乙）：projects/forge-bridge-<实例 id>/。 */
export const PROJECT_DIR_PREFIX = 'forge-bridge-'
/** 账号目录里 CLI 放转写的目录。 */
export const PROJECTS_DIR = 'projects'
/** 陈旧时限在挂起、空闲两个时限中较大者之上多给的（G17）。 */
export const STALE_MARGIN_MS = 10 * 60 * 1000
/** 缺省的陈旧时限：两个时限都取 30 分钟时的 40 分钟。 */
export const DEFAULT_STALE_MS = 30 * 60 * 1000 + STALE_MARGIN_MS
/** 插件加载之后每隔这么久查一次陈旧目录。 */
export const SWEEP_INTERVAL_MS = 60 * 60 * 1000
/** 看一个目录新不新最多看这么多项、这么深；超了就当新鲜，不删（宁可留着）。 */
export const MAX_WALK_ENTRIES = 10_000
export const MAX_WALK_DEPTH = 4

const INSTANCE_ID = /^[A-Za-z0-9-]+$/
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** 是不是 CLI 用的会话 uuid（小写、带连字符）：只有这样的名字才拿来拼路径。 @param {unknown} value @returns {value is string} */
export const isSessionId = (value) => typeof value === 'string' && SESSION_ID.test(value)

/** @param {unknown} configDir */
function checkConfigDir(configDir) {
  if (typeof configDir !== 'string' || configDir === '' || !isAbsolute(configDir)) throw new TypeError('账号目录要是绝对路径')
  return configDir
}

/** @param {unknown} instanceId */
function checkInstanceId(instanceId) {
  if (typeof instanceId !== 'string' || !INSTANCE_ID.test(instanceId)) throw new TypeError('实例 id 只能是字母、数字与 -')
  return instanceId
}

/** 账号目录下放转写的目录。 @param {string} configDir */
const projectsDir = (configDir) => join(checkConfigDir(configDir), PROJECTS_DIR)

/**
 * 本实例在这个账号目录里的目录：<账号目录>/projects/forge-bridge-<实例 id>。
 * @param {string} configDir @param {string} instanceId
 */
export function instanceDir(configDir, instanceId) {
  return join(projectsDir(configDir), PROJECT_DIR_PREFIX + checkInstanceId(instanceId))
}

/** dir 之下（不等于 dir）的一项：拼出来的路径一定在 dir 里面，否则抛。 @param {string} dir @param {string} name */
function under(dir, name) {
  const path = join(dir, name)
  const rel = relative(dir, path)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.includes(sep)) throw new TypeError('路径出了本实例的目录：' + name)
  return path
}

/** 这个会话的两个路径：<uuid>.jsonl 与 <uuid>/。 @param {{ configDir: string, instanceId: string, sessionId: string }} at */
export function sessionPaths(at) {
  if (!isSessionId(at.sessionId)) throw new TypeError('会话 id 不是 uuid')
  const dir = instanceDir(at.configDir, at.instanceId)
  return { dir, file: under(dir, at.sessionId + '.jsonl'), sideDir: under(dir, at.sessionId) }
}

/**
 * 写种子：先建本实例的目录（每次都建），再写 <uuid>.jsonl；同名文件已在就失败（uuid 每次新的，不覆盖任何东西）。返回写下的路径。
 * @param {{ configDir: string, instanceId: string, sessionId: string, text: string }} input
 */
export async function writeSeed(input) {
  const { dir, file } = sessionPaths(input)
  if (typeof input.text !== 'string' || input.text === '') throw new TypeError('种子是空的')
  await mkdir(dir, { recursive: true })
  await writeFile(file, input.text, { flag: 'wx', mode: 0o600 })
  return file
}

/**
 * 删本实例这个会话的 <uuid>.jsonl 与 <uuid>/（不在就算了）。目录本身留着。
 * @param {{ configDir: string, instanceId: string, sessionId: string }} at
 */
export async function removeSession(at) {
  const { file, sideDir } = sessionPaths(at)
  await rm(file, { force: true })
  await rm(sideDir, { recursive: true, force: true })
}

/**
 * 陈旧时限：claude.suspendMs 与 claude.idleMs 中较大者 + 10 分钟（G17）。
 * @param {number} suspendMs @param {number} idleMs
 */
export function staleAfterMs(suspendMs, idleMs) {
  for (const value of [suspendMs, idleMs]) if (!Number.isInteger(value) || value <= 0) throw new RangeError('时限要是正整数')
  return Math.max(suspendMs, idleMs) + STALE_MARGIN_MS
}

/** @param {unknown} error */
const missing = (error) => /** @type {{ code?: unknown }} */ (error)?.code === 'ENOENT'

/**
 * 目录（连它自己）里最新的修改时间：逐项 lstat，不跟符号链接；项数或深度超了上限给 Infinity（当新鲜）。目录没了给 null。
 * @param {string} dir @returns {Promise<number | null>}
 */
async function newestMtime(dir) {
  let seen = 0
  let newest = -Infinity
  /** @type {Array<{ path: string, depth: number }>} */
  const queue = [{ path: dir, depth: 0 }]
  while (queue.length > 0) {
    const { path, depth } = /** @type {{ path: string, depth: number }} */ (queue.shift())
    seen += 1
    if (seen > MAX_WALK_ENTRIES) return Infinity
    /** @type {import('node:fs').Stats} */
    let stats
    try {
      stats = await lstat(path)
    } catch (error) {
      if (missing(error)) {
        if (path === dir) return null
        continue
      }
      throw error
    }
    newest = Math.max(newest, stats.mtimeMs)
    if (!stats.isDirectory()) continue
    if (depth >= MAX_WALK_DEPTH) return Infinity
    /** @type {string[]} */
    let names
    try {
      names = await readdir(path)
    } catch (error) {
      if (missing(error)) continue
      throw error
    }
    if (seen + queue.length + names.length > MAX_WALK_ENTRIES) return Infinity
    for (const name of names) queue.push({ path: join(path, name), depth: depth + 1 })
  }
  return newest
}

/**
 * 清一个账号目录里别的实例留下的陈旧 forge-bridge-* 目录。本实例的、不是目录的（含符号链接）、名字后面不是实例 id 样子的都不碰。
 * 返回删掉的目录名与出错的（一个出错不挡别的）。
 * @param {{ configDir: string, instanceId: string, staleMs: number, now?: number }} input
 * @returns {Promise<{ removed: string[], errors: Array<{ name: string, error: unknown }> }>}
 */
export async function sweepStale(input) {
  const projects = projectsDir(input.configDir)
  const own = PROJECT_DIR_PREFIX + checkInstanceId(input.instanceId)
  if (!Number.isInteger(input.staleMs) || input.staleMs <= 0) throw new RangeError('陈旧时限要是正整数')
  const now = input.now ?? Date.now()
  /** @type {string[]} */
  const removed = []
  /** @type {Array<{ name: string, error: unknown }>} */
  const errors = []
  /** @type {import('node:fs').Dirent[]} */
  let entries
  try {
    entries = await readdir(projects, { withFileTypes: true })
  } catch (error) {
    if (missing(error)) return { removed, errors }
    throw error
  }
  for (const entry of entries) {
    const name = entry.name
    if (!entry.isDirectory() || name === own || !name.startsWith(PROJECT_DIR_PREFIX)) continue
    if (!INSTANCE_ID.test(name.slice(PROJECT_DIR_PREFIX.length))) continue
    try {
      const dir = under(projects, name)
      const newest = await newestMtime(dir)
      if (newest === null || !(newest < now - input.staleMs)) continue
      await rm(dir, { recursive: true, force: true })
      removed.push(name)
    } catch (error) {
      errors.push({ name, error })
    }
  }
  return { removed, errors }
}

/**
 * 插件加载时查一次、之后每小时查一次（G17）。configDirs 每次现取（号池里的各个槽目录与缺省账号目录）。同一时刻只跑一轮；stop 之后不再起。
 * @param {{
 *   configDirs: () => Iterable<string>, instanceId: string, staleMs: number, now?: () => number, intervalMs?: number,
 *   onError?: (configDir: string, error: unknown) => void,
 *   timers?: { setInterval: (fn: () => void, ms: number) => unknown, clearInterval: (handle: any) => void },
 * }} options
 * @returns {{ first: Promise<void>, tick: () => Promise<void>, stop: () => void }}
 */
export function startStaleSweeper(options) {
  checkInstanceId(options.instanceId)
  const intervalMs = options.intervalMs ?? SWEEP_INTERVAL_MS
  /** @type {{ setInterval: (fn: () => void, ms: number) => unknown, clearInterval: (handle: any) => void }} */
  const timers = options.timers ?? { setInterval, clearInterval }
  const now = options.now ?? Date.now
  let stopped = false
  /** @type {Promise<void> | null} */
  let running = null
  const runOnce = async () => {
    for (const configDir of options.configDirs()) {
      if (stopped) return
      try {
        const { errors } = await sweepStale({ configDir, instanceId: options.instanceId, staleMs: options.staleMs, now: now() })
        for (const { error } of errors) options.onError?.(configDir, error)
      } catch (error) {
        options.onError?.(configDir, error)
      }
    }
  }
  const tick = () => {
    if (stopped) return Promise.resolve()
    running ??= runOnce().finally(() => { running = null })
    return running
  }
  const first = tick()
  const handle = timers.setInterval(() => void tick(), intervalMs)
  /** @type {{ unref?: () => void } | undefined} */ const unref = /** @type {any} */ (handle)
  unref?.unref?.()
  return {
    first,
    tick,
    stop: () => {
      stopped = true
      timers.clearInterval(handle)
    },
  }
}
