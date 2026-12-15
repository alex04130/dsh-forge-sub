// @ts-check
// 桥对账号目录唯一的文件操作（claude-bridge 方案 4.1 文件表、G17 乙、G36）：只在 <账号目录>/projects/forge-bridge-<实例 id>/ 下
//   - 写种子：<uuid>.jsonl（每次重建一个新 uuid，写之前照样建目录：本实例的目录空着时可能已被别的实例当陈旧删掉）；
//   - 原生关掉时删本实例这个会话的 <uuid>.jsonl 与同名的 <uuid>/（CLI 把大结果放在那里）；不用 SDK 自己的删会话函数（G17：它在 DSH 进程里
//     按哪个配置目录、哪个项目名找文件没写明）。删完本实例的目录空了就把它也删掉（只删空目录）：插件重载后进程号不变，别的实例的清扫
//     认得主人还活着、永远不清它，不删就每重载一次留一个空目录（H1b 第 7 行在真 DSH 上看到；方案 4.6 第 7 行要旧实例目录被它自己收尾时删掉）；
//   - 清陈旧的 forge-bridge-* 目录：只清别的实例留下的、名字认得出主人（实例 id 是「p<进程号>-s<主人自己的陈旧时限>-<随机>」，newInstanceId）
//     而主人的进程已经不在的；这样的目录里最新的修改时间（连目录自己的）早于「本实例与主人两个陈旧时限中较大者」才删。陈旧时限是
//     「claude.suspendMs 与 claude.idleMs 中较大者 + 10 分钟」（缺省 40 分钟）。主人进程还在（含进程号被别的进程复用）、名字认不出主人的
//     都不删（宁可留着）：只看墙钟会把还活着的实例的目录删掉（机器睡过一觉、时钟跳了，或主人的时限配得比本实例长）。
//     本实例的从不当陈旧删；插件加载时与之后每小时查一次（startStaleSweeper）。
// 不读任何文件的内容；不碰账号目录里别的东西（CLI 自己写的 .claude.json、backups/、plugins/store/、sessions/、telemetry/、登录状态，
// 别的 projects/ 子目录）。每个路径都先核过落在 projects/forge-bridge-<id>/ 之内（或就是别的实例的那个目录本身）才动；不跟符号链接。
import { lstat, mkdir, readdir, rm, rmdir, writeFile } from 'node:fs/promises'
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
/** newInstanceId 的样子：p<进程号>-s<陈旧时限毫秒>-<随机>（带字母前缀，裸的 uuid 不会碰巧对上）。 */
const OWNED_INSTANCE_ID = /^p([1-9][0-9]{0,9})-s([1-9][0-9]{0,15})-[A-Za-z0-9-]+$/

/**
 * 本实例的 id：带上进程号与本实例自己的陈旧时限，别的实例清扫时据此认出主人还活着没有、该按多长的时限算陈旧。
 * @param {{ pid: number, staleMs: number, nonce: string }} input
 */
export function newInstanceId(input) {
  if (!Number.isSafeInteger(input.pid) || input.pid <= 0) throw new RangeError('进程号要是正整数')
  if (!Number.isSafeInteger(input.staleMs) || input.staleMs <= 0) throw new RangeError('陈旧时限要是正整数')
  return checkInstanceId(`p${input.pid}-s${input.staleMs}-${input.nonce}`)
}

/**
 * 从实例 id 认出主人的进程号与陈旧时限；不是 newInstanceId 的样子给 null。
 * @param {string} instanceId @returns {{ pid: number, staleMs: number } | null}
 */
export function instanceOwner(instanceId) {
  const match = OWNED_INSTANCE_ID.exec(instanceId)
  if (match === null) return null
  const pid = Number(match[1])
  const staleMs = Number(match[2])
  return Number.isSafeInteger(pid) && Number.isSafeInteger(staleMs) ? { pid, staleMs } : null
}

/**
 * 这个进程号还在不在：kill(pid, 0) 只有 ESRCH 算不在；EPERM（别的用户的进程）与别的错误都算在（宁可留着）。
 * @param {number} pid
 */
export function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return /** @type {{ code?: unknown }} */ (error)?.code !== 'ESRCH'
  }
}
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
  try {
    await writeFile(file, input.text, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    // 建好目录之后、写之前，本实例别的会话关掉时恰好把空了的目录删了（removeSession）：再建一次、再写一次，只这一次。
    if (/** @type {any} */ (error)?.code !== 'ENOENT') throw error
    await mkdir(dir, { recursive: true })
    await writeFile(file, input.text, { flag: 'wx', mode: 0o600 })
  }
  return file
}

/**
 * 删本实例这个会话的 <uuid>.jsonl 与 <uuid>/（不在就算了）；之后本实例的目录空了就删掉它（不空、已不在都算了）。
 * @param {{ configDir: string, instanceId: string, sessionId: string }} at
 */
export async function removeSession(at) {
  const { dir, file, sideDir } = sessionPaths(at)
  await rm(file, { force: true })
  await rm(sideDir, { recursive: true, force: true })
  try {
    await rmdir(dir)
  } catch (error) {
    const code = /** @type {any} */ (error)?.code
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOENT') throw error
  }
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
 * 清一个账号目录里别的实例留下的陈旧 forge-bridge-* 目录。本实例的、不是目录的（含符号链接）、名字认不出主人的、主人进程还在的都不碰；
 * 其余的按本实例与主人两个陈旧时限中较大者算。返回删掉的目录名与出错的（一个出错不挡别的）。
 * @param {{ configDir: string, instanceId: string, staleMs: number, now?: number, alive?: ((pid: number) => boolean) | undefined }} input
 * @returns {Promise<{ removed: string[], errors: Array<{ name: string, error: unknown }> }>}
 */
export async function sweepStale(input) {
  const projects = projectsDir(input.configDir)
  const own = PROJECT_DIR_PREFIX + checkInstanceId(input.instanceId)
  if (!Number.isInteger(input.staleMs) || input.staleMs <= 0) throw new RangeError('陈旧时限要是正整数')
  const now = input.now ?? Date.now()
  const alive = input.alive ?? processAlive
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
    const owner = instanceOwner(name.slice(PROJECT_DIR_PREFIX.length))
    if (owner === null) continue
    try {
      if (alive(owner.pid)) continue
      const dir = under(projects, name)
      const newest = await newestMtime(dir)
      if (newest === null || !(newest < now - Math.max(input.staleMs, owner.staleMs))) continue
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
 *   configDirs: () => Iterable<string>, instanceId: string, staleMs: number, now?: () => number, intervalMs?: number, alive?: (pid: number) => boolean,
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
        const { errors } = await sweepStale({ configDir, instanceId: options.instanceId, staleMs: options.staleMs, now: now(), alive: options.alive })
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
