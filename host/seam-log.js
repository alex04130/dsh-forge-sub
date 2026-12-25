// @ts-check
// host/seam-log：额度事件日志 events.json（types/seam.d.ts 的 SubEvent；Forge 的设计 02 §2.3、§3）。
//
//   { version: 1, epoch, nextSeq, events }   epoch 新建日志时随机生成；seq 单调；只留最近 MAX_EVENTS 条
//
// 盘上的为准：每次追加都拿锁、重读、按 dedupKey 去重、编号、整份换上（临时文件加 rename），成了才把新的几条交回调用方去提醒。
// 几个 DSH 进程共用一个状态目录时共用一条日志、一列 seq；别的进程写的，下一次读就看到（先 stat，变了才重读）。
// 写不成的留着，下一次追加一起写；没写成的从不提醒。
import { randomUUID } from 'node:crypto'
import { readFile, rename, stat, writeFile } from 'node:fs/promises'
import { withFileLock } from '../store/file-lock.js'

/** @import { SubEvent, SubEventBase } from '../types/seam.js' */

export const MAX_EVENTS = 2000

/** 还没编号的事件。 @typedef {SubEvent extends infer E ? E extends SubEvent ? Omit<E, 'id' | 'epoch' | 'seq'> : never : never} EventDraft */
/** @typedef {{ version: 1, epoch: string, nextSeq: number, events: SubEvent[] }} EventsFile */

/** @param {unknown} value @returns {value is EventsFile} */
function isEventsFile(value) {
  const file = /** @type {any} */ (value)
  return typeof file === 'object' && file !== null && typeof file.epoch === 'string' && file.epoch !== '' && Number.isSafeInteger(file.nextSeq) && Array.isArray(file.events)
    && file.events.every((/** @type {any} */ event) => typeof event === 'object' && event !== null && typeof event.type === 'string' && Number.isSafeInteger(event.seq))
}

/**
 * @param {{ file: string, now?: () => number, warn?: (message: string, error?: unknown) => void }} options
 */
export function createEventLog({ file, now = Date.now, warn = () => {} }) {
  /** 上一次读到的内容与当时文件的样子。 @type {{ mark: string, value: EventsFile } | null} */
  let cache = null
  /** 没写成的，下一次追加一起写。 @type {EventDraft[]} */
  let backlog = []
  let writes = 0

  /** 盘上此刻的日志；没有是 null。读得出但认不出的改名留底，当没有。 @returns {Promise<EventsFile | null>} */
  async function load() {
    const info = await stat(file).catch((error) => { if (error?.code === 'ENOENT') return null; throw error })
    if (info === null) return null
    const mark = [info.ino, info.mtimeMs, info.size].join(':')
    if (cache?.mark === mark) return cache.value
    /** @type {unknown} */
    let value
    try {
      value = JSON.parse(await readFile(file, 'utf8'))
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
    if (!isEventsFile(value)) {
      await rename(file, file + '.corrupt-' + now())
      warn('forge-subscription: 额度事件日志读不出来，已改名留底、从头记')
      return null
    }
    cache = { mark, value }
    return value
  }

  /** @param {EventsFile} value */
  async function store(value) {
    const tmp = file + '.tmp-' + process.pid + '-' + (writes += 1)
    await writeFile(tmp, JSON.stringify(value) + '\n', { mode: 0o600 })
    await rename(tmp, file)
  }

  const fresh = () => /** @type {EventsFile} */ ({ version: 1, epoch: randomUUID(), nextSeq: 1, events: [] })

  return {
    /** 此刻的日志；还没有就建一份（epoch 从此定下）。 @returns {Promise<EventsFile>} */
    async read() {
      return await load() ?? withFileLock(file, async () => {
        const stored = await load()
        if (stored !== null) return stored
        const value = fresh()
        await store(value)
        return value
      })
    },

    /**
     * 追加。回来时已经在盘上；同一个 dedupKey 已有的不写，也不在回答里。
     * @param {readonly EventDraft[]} drafts @returns {Promise<SubEvent[]>}
     */
    async append(drafts) {
      const wanted = [...backlog, ...drafts]
      if (wanted.length === 0) return []
      backlog = wanted
      const added = await withFileLock(file, async () => {
        const stored = await load() ?? fresh()
        const known = new Set(stored.events.map((event) => event.dedupKey))
        let { nextSeq } = stored
        /** @type {SubEvent[]} */
        const events = []
        for (const draft of wanted) {
          if (known.has(draft.dedupKey)) continue
          known.add(draft.dedupKey)
          events.push(/** @type {SubEvent} */ ({ id: stored.epoch + ':' + nextSeq, epoch: stored.epoch, seq: nextSeq, ...draft }))
          nextSeq += 1
        }
        if (events.length > 0) await store({ version: 1, epoch: stored.epoch, nextSeq, events: [...stored.events, ...events].slice(-MAX_EVENTS) })
        return events
      })
      backlog = backlog.filter((draft) => !wanted.includes(draft))
      return added
    },
  }
}
