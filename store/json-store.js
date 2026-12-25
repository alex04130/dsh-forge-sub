// store/json-store：一个 JSON 文件一份状态。内存为准，文件只是快照；写入是原子的（临时文件 + rename），并且串行。
//
// 旧内核里四处各写各的读写点曾互相覆盖（两个账号并发刷新后只剩一个）；这里每个文件只有一个写者（本对象），
// 所有修改都走 update(fn)，fn 同步地基于内存里的最新值算出新值。
// 文件损坏时不静默当成空：把坏文件改名留底，从初始值开始，并把这件事记进 warnings 交给调用方上报。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * @template T
 * @param {{
 *   file: string,
 *   initial: () => T,
 *   validate?: (value: unknown) => value is T,
 *   now?: () => number,
 * }} options
 */
export async function openJsonStore(options) {
  const now = typeof options.now === 'function' ? options.now : Date.now
  /** @type {string[]} */
  const warnings = []
  /** @type {T} */
  let value = options.initial()
  let existed = false

  try {
    const text = await readFile(options.file, 'utf8')
    existed = true
    const parsed = JSON.parse(text)
    if (options.validate !== undefined && !options.validate(parsed)) throw new TypeError('内容不符合预期的结构')
    value = parsed
  } catch (/** @type {any} */ error) {
    if (error?.code !== 'ENOENT') {
      const backup = options.file + '.corrupt-' + now()
      try {
        await rename(options.file, backup)
        warnings.push('状态文件读不出来，已改名留底为 ' + backup + '，从空状态开始：' + String(error?.message ?? error))
      } catch (/** @type {any} */ renameError) {
        // 连改名都失败（例如只读盘）：不能继续往同一个文件写，直接让调用方失败。
        throw Object.assign(new Error('状态文件 ' + options.file + ' 损坏且无法留底：' + String(renameError?.message ?? renameError)), { code: 'STATE_CORRUPT' })
      }
    }
  }

  /** 串行写队列的尾巴。 @type {Promise<void>} */
  let tail = Promise.resolve()
  /** @type {unknown} */
  let lastWriteError = null
  let seq = 0

  /** @type {Set<(next: T, previous: T) => void>} */
  const watchers = new Set()

  function persist() {
    const snapshot = JSON.stringify(value, null, 2) + '\n'
    const tmp = options.file + '.tmp-' + process.pid + '-' + (seq += 1)
    tail = tail.then(async () => {
      try {
        await mkdir(dirname(options.file), { recursive: true })
        await writeFile(tmp, snapshot, { encoding: 'utf8', mode: 0o600 })
        await rename(tmp, options.file)
        lastWriteError = null
      } catch (error) {
        lastWriteError = error
      }
    })
    return tail
  }

  return {
    file: options.file,
    /** 启动时文件是否已经存在。 */
    existed,
    warnings,
    /** 内存里的当前值。调用方不得原地修改它。 @returns {T} */
    get() {
      return value
    },
    /**
     * 基于当前值算出新值并落盘。fn 必须同步、不得原地修改入参；返回同一个引用表示没有变化（不写盘）。
     * @param {(current: T) => T} fn
     * @returns {Promise<T>} 写盘完成后的值；写盘失败时抛错（内存里的值已经更新，下一次写会带上）。
     */
    async update(fn) {
      const next = fn(value)
      if (next === value) return value
      const previous = value
      value = next
      for (const watcher of watchers) {
        try { watcher(next, previous) } catch { /* 旁观者出错不影响写盘 */ }
      }
      await persist()
      if (lastWriteError !== null) {
        throw Object.assign(new Error('写入状态文件失败：' + String(/** @type {any} */ (lastWriteError)?.message ?? lastWriteError)), { code: 'STATE_WRITE_FAILED' })
      }
      return value
    },
    /**
     * 内存里的值每次变了就同步调一次（在 update 里、写盘之前）。旁观者不得改值，也不得在里面再 update 同一份。
     * @param {(next: T, previous: T) => void} watcher @returns {() => void} 不再看
     */
    watch(watcher) {
      watchers.add(watcher)
      return () => { watchers.delete(watcher) }
    },
    /** 等所有排队中的写入结束（卸载时调用）。 */
    async flush() {
      await tail
    },
  }
}
