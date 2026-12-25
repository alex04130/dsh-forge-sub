// @ts-check
// store/file-lock：几个 DSH 进程共用一个状态目录时，改同一个文件的互斥（usage.json、events.json）：旁边放一个 <文件>.lock。
// 拿到锁的一方重读文件、把自己的那一段并进去再整份换上；拿着锁的进程死了，锁过了 STALE_LOCK_MS 就当它不在。
import { mkdir, open, rm, stat } from 'node:fs/promises'
import { basename, dirname } from 'node:path'

/** 锁放了这么久还在，就是拿着它的进程死了。 */
const STALE_LOCK_MS = 10_000
const LOCK_WAIT_MS = 3_000
const LOCK_STEP_MS = 25

/**
 * 拿着 file 的锁做一件事；等不到就抛。
 * @template T
 * @param {string} file @param {() => Promise<T>} act @returns {Promise<T>}
 */
export async function withFileLock(file, act) {
  const lock = file + '.lock'
  await mkdir(dirname(file), { recursive: true })
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      await (await open(lock, 'wx', 0o600)).close()
      break
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== 'EEXIST') throw error
      const held = await stat(lock).catch(() => null)
      if (held !== null && Date.now() - held.mtimeMs > STALE_LOCK_MS) {
        await rm(lock, { force: true })
        continue
      }
      if (Date.now() > deadline) throw new Error('等不到 ' + basename(file) + ' 的锁')
      await new Promise((resolve) => setTimeout(resolve, LOCK_STEP_MS))
    }
  }
  try {
    return await act()
  } finally {
    await rm(lock, { force: true })
  }
}
