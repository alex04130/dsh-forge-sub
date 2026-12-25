// 用量统计（host/usage.js）：记得准、不扰流、几个进程一起写不丢。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUsage, dayOf } from '../host/usage.js'

const NOON = new Date(2026, 11, 25, 12).getTime()
const DAY = 24 * 60 * 60_000
const USAGE = { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, reasoningTokens: 2 } }
const STOP = { type: 'finish', reason: { kind: 'stop' } }
const request = { provider: 'forge-kimi', model: 'org/k', sessionId: 'SECRET-SESSION' }

async function place(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-usage-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const clock = { now: NOON }
  const warned = []
  return { dir, file: join(dir, 'deep', 'usage.json'), clock, warned, open: (over = {}) => createUsage({ file: join(dir, 'deep', 'usage.json'), now: () => clock.now, flushMs: 60_000, logger: { warn: (...args) => warned.push(args) }, ...over }) }
}
async function* from(chunks) { yield* chunks }
const drain = async (stream) => { const out = []; for await (const chunk of stream) out.push(chunk); return out }

test('记一次：次数、失败、取消、没报 token 的分开；token 照原样；块是原来那些对象', async (t) => {
  const p = await place(t)
  const usage = p.open()
  assert.deepEqual(await usage.read(1), { since: null, days: 1, from: '2026-12-25', rows: [] })
  const chunks = [{ type: 'text-delta', text: '内容' }, USAGE, STOP]
  const out = await drain(usage.watch(request, from(chunks)))
  assert.ok(out.length === 3 && out.every((chunk, i) => chunk === chunks[i]))
  await drain(usage.watch(request, from([STOP])))
  await drain(usage.watch(request, from([{ type: 'finish', reason: { kind: 'error', failure: {} } }])))
  await drain(usage.watch(request, from([USAGE, { type: 'finish', reason: { kind: 'aborted' } }])))
  const read = await usage.read(1)
  assert.equal(read.since, NOON)
  assert.deepEqual(read.rows, [{ route: 'forge-kimi', model: 'org/k', calls: 4, failed: 1, noUsage: 1, input: 20, output: 10, cacheRead: 200, cacheWrite: 0, reasoning: 4 }])
  const text = await readFile(p.file, 'utf8')
  assert.ok(!text.includes('SECRET') && !text.includes('内容'))
})

test('没报 token：pi 那种全 0 的 usage 块算没报，取消而没有 usage 的也算；只报了一项就算报了，出错的不算', async (t) => {
  const p = await place(t)
  const usage = p.open()
  const zero = { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
  const aborted = { type: 'finish', reason: { kind: 'aborted' } }
  const failed = { type: 'finish', reason: { kind: 'error', failure: {} } }
  const last = async (chunks) => {
    const before = (await usage.read(1)).rows[0] ?? { calls: 0, failed: 0, noUsage: 0 }
    await drain(usage.watch(request, from(chunks)))
    const after = (await usage.read(1)).rows[0]
    return ['calls', 'failed', 'noUsage'].map((field) => after[field] - before[field])
  }
  assert.deepEqual(await last([zero, STOP]), [1, 0, 1])
  assert.deepEqual(await last([zero, aborted]), [1, 0, 1])
  assert.deepEqual(await last([aborted]), [1, 0, 1])
  const [row] = (await usage.read(1)).rows
  assert.equal(row.noUsage, row.calls - row.failed, '一次都没报过：页上写查不到')
  assert.deepEqual(await last([zero, failed]), [1, 1, 0])
  assert.deepEqual(await last([{ type: 'usage', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 7 } }, STOP]), [1, 0, 0])
})

test('不扰流：消费者提前停就把 return 传下去；上游抛的原样抛出；没人拉就不开始；请求坏了、盘写不了都照样流完', async (t) => {
  const p = await place(t)
  const usage = p.open()
  let closed = 0
  async function* source() { try { yield { type: 'text-delta' }; yield { type: 'text-delta' } } finally { closed += 1 } }
  for await (const _chunk of usage.watch(request, source())) break
  assert.equal(closed, 1)
  const boom = new Error('boom')
  await assert.rejects(drain(usage.watch(request, (async function* () { yield STOP.type; throw boom })())), (error) => error === boom)
  usage.watch(request, source())
  assert.deepEqual((await usage.read(1)).rows.map((row) => [row.calls, row.failed, row.noUsage]), [[2, 1, 1]])
  // finish 之后消费者不再拉：照样记了
  const stream = usage.watch(request, from([STOP]))
  await stream.next()
  assert.equal((await usage.read(1)).rows[0].calls, 3)
  assert.equal((await drain(usage.watch(undefined, from([USAGE, STOP])))).length, 2)
  assert.equal((await drain(usage.watch(request, from([null, { type: 'usage' }, { type: 'finish' }])))).length, 3)
  // 目录的位置是个文件：写不了，只告警一次，数还在内存里
  await writeFile(join(p.dir, 'file'), '')
  const stuck = createUsage({ file: join(p.dir, 'file', 'usage.json'), now: () => NOON, logger: { warn: () => { throw new Error('日志也坏了') } } })
  assert.equal((await drain(stuck.watch(request, from([USAGE, STOP])))).length, 2)
  await stuck.flush()
  await stuck.flush()
})

test('几个进程一起写：各自的增量都在；攒着的没写成就留到下一次', async (t) => {
  const p = await place(t)
  const all = Array.from({ length: 6 }, () => p.open())
  await Promise.all(all.map(async (usage) => {
    for (let i = 0; i < 5; i += 1) {
      await drain(usage.watch(request, from([USAGE, STOP])))
      await usage.flush()
    }
  }))
  assert.deepEqual((await all[0].read(1)).rows.map((row) => [row.calls, row.input]), [[30, 300]])
  assert.deepEqual(await readdir(join(p.dir, 'deep')), ['usage.json'], '锁与临时文件都收掉了')
  // 死掉的进程留下的锁
  await writeFile(p.file + '.lock', '')
  const old = new Date(Date.now() - 60_000)
  await utimes(p.file + '.lock', old, old)
  await drain(all[1].watch(request, from([USAGE, STOP])))
  await all[1].flush()
  assert.equal((await all[2].read(1)).rows[0].calls, 31)
  // 别人正拿着锁：这次写不成，数不丢
  await writeFile(p.file + '.lock', '')
  await drain(all[1].watch(request, from([USAGE, STOP])))
  await all[1].flush()
  assert.equal(p.warned.length, 1)
  await rm(p.file + '.lock')
  assert.equal((await all[1].read(1)).rows[0].calls, 32)
})

test('日期：今天、7 天、30 天按本机日期；只留 90 天；坏文件改名留底从头记', async (t) => {
  const p = await place(t)
  const usage = p.open()
  for (const back of [100, 29, 6, 0]) {
    p.clock.now = NOON - back * DAY
    await drain(usage.watch(request, from([USAGE, STOP])))
    await usage.flush()
  }
  const calls = async (days) => (await usage.read(days)).rows[0].calls
  assert.deepEqual([await calls(1), await calls(7), await calls(30)], [1, 2, 3])
  const { since } = await usage.read(30)
  assert.equal(since, NOON - 90 * DAY, '更早的已经不留，不说从那时起')
  const stored = JSON.parse(await readFile(p.file, 'utf8'))
  assert.deepEqual(Object.keys(stored.days).sort(), [29, 6, 0].map((back) => dayOf(NOON - back * DAY)))
  await writeFile(p.file, '{坏的')
  assert.deepEqual((await usage.read(30)).rows, [])
  await drain(usage.watch(request, from([USAGE, STOP])))
  assert.equal(await calls(30), 1)
  assert.ok((await readdir(join(p.dir, 'deep'))).some((name) => name.includes('.corrupt-')))
})
