// @ts-check
// Node 的 AsyncLocalStorage 语义哨兵（kimi-key-route-plan 3.8 的 R12、第 5 节）：providers/kimi/dsh-pi.js 的按池复用靠这几条。
// 把按池复用实验里的 G1–G11（poc/kimi-pi/dsh-reuse/gen-standalone.mjs）写成断言，结果要与当时在 Node v24.22.3 上记下的一致
// （poc/kimi-pi/dsh-reuse/evidence/r-generators-standalone-acf.json 与 -asynchooks.json，两份除实现名外逐字相同）。
// 纯 Node：不 import 本模块，不需要 DSH 的包。缺省的 AsyncContextFrame 在本进程里跑一遍，再以 --no-async-context-frame 起一个子进程跑一遍
// （子进程里靠环境变量 FORGE_KIMI_ALS_CHILD 跳过起子进程的那一条）。Node 改了这几条语义，这里先红。
// 只比每个点看到的上下文与主线上各点的先后；后台任务（定时器、分离的 async）与主线之间谁先记下，随机器忙闲变，不比。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const IN_ALS_CHILD = process.env.FORGE_KIMI_ALS_CHILD === '1'
const IMPLEMENTATION = process.execArgv.includes('--no-async-context-frame') ? 'async_hooks' : 'AsyncContextFrame'

/** @typedef {Array<[string, string | null]>} Log */

const als = new AsyncLocalStorage()
/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const who = () => /** @type {string | undefined} */ (als.getStore()) ?? null

/** 被测的生成器：在每个点记下看到的上下文。 @param {Log} log @param {{ background?: boolean }} [options] */
function makeGen(log, { background = false } = {}) {
  return (async function* body() {
    try {
      log.push(['body-start', who()])
      if (background) {
        // 第一次 next() 里起的后台任务：一个定时器、一个分离的 async 任务
        setTimeout(() => log.push(['background-timer', who()]), 40)
        void (async () => { await sleep(45); log.push(['background-async', who()]) })()
      }
      await sleep(5)
      log.push(['after-await-1', who()])
      yield 1
      log.push(['resumed-after-yield-1', who()])
      await sleep(5)
      log.push(['after-await-2', who()])
      yield 2
      log.push(['resumed-after-yield-2', who()])
      await sleep(5)
      log.push(['after-await-3', who()])
    } finally {
      log.push(['finally', who()])
    }
  })()
}

/** 不变式的写法：每一步都在 als.run(这次请求的上下文) 里调内层迭代器。 @param {string} ctx @param {AsyncGenerator<number>} it */
function bound(ctx, it) {
  return {
    /** @param {unknown} [v] */
    next: (v) => als.run(ctx, () => it.next(v)),
    /** @param {unknown} [v] */
    return: (v) => als.run(ctx, () => it.return(/** @type {any} */ (v))),
  }
}

const MAIN = ['body-start', 'after-await-1', 'resumed-after-yield-1', 'after-await-2', 'resumed-after-yield-2', 'after-await-3', 'finally']
/** @param {Array<string | null>} contexts 主线七个点各看到的 @returns {Log} */
const main = (contexts) => MAIN.map((point, index) => [point, contexts[index] ?? null])

/**
 * 每一项：怎样跑，与证据里记下的结果。
 * @type {Array<{ name: string, run: (log: Log) => Promise<void>, expected: Log }>}
 */
const CASES = [
  {
    name: 'G1 created inside run(A), next() outside',
    run: async (log) => { const it = als.run('A', () => makeGen(log)); await it.next(); await it.next(); await it.next() },
    expected: main([null, null, null, null, null, null, null]),
  },
  {
    name: 'G2 next() #1 in A, #2 in B, #3 in C',
    run: async (log) => { const it = makeGen(log); await als.run('A', () => it.next()); await als.run('B', () => it.next()); await als.run('C', () => it.next()) },
    expected: main(['A', 'A', 'B', 'B', 'C', 'C', 'C']),
  },
  {
    name: 'G3 next() #1 in A, later outside',
    run: async (log) => { const it = makeGen(log); await als.run('A', () => it.next()); await it.next(); await it.next() },
    expected: main(['A', 'A', null, null, null, null, null]),
  },
  {
    name: 'G4 background tasks started during next() #1 in A; later next() in B',
    run: async (log) => {
      const it = makeGen(log, { background: true })
      await als.run('A', () => it.next())
      await als.run('B', () => it.next())
      await als.run('B', () => it.next())
    },
    expected: [...main(['A', 'A', 'B', 'B', 'B', 'B', 'B']), ['background-timer', 'A'], ['background-async', 'A']],
  },
  {
    name: 'G5 queued next(): #1 in A still pending when #2 is called in B',
    run: async (log) => {
      const it = makeGen(log)
      const p1 = als.run('A', () => it.next())
      const p2 = als.run('B', () => it.next())
      await Promise.all([p1, p2])
      await als.run('C', () => it.next())
    },
    expected: main(['A', 'A', 'A', 'A', 'C', 'C', 'C']),
  },
  {
    name: 'G6 for await inside an async function entered with run(A)',
    run: async (log) => { await als.run('A', async () => { for await (const _ of makeGen(log)) { /* 取完 */ } }) },
    expected: main(['A', 'A', 'A', 'A', 'A', 'A', 'A']),
  },
  {
    name: 'G7 bound(R): consumer calls from B, outside, C',
    run: async (log) => {
      const it = bound('R', makeGen(log, { background: true }))
      await als.run('B', () => it.next())
      await it.next()
      await als.run('C', () => it.next())
    },
    expected: [...main(['R', 'R', 'R', 'R', 'R', 'R', 'R']), ['background-timer', 'R'], ['background-async', 'R']],
  },
  {
    name: 'G8a return() inside run(A) after next() #1 in A',
    run: async (log) => { const it = makeGen(log); await als.run('A', () => it.next()); await als.run('A', () => it.return(undefined)) },
    expected: [['body-start', 'A'], ['after-await-1', 'A'], ['finally', 'A']],
  },
  {
    name: 'G8b return() outside after next() #1 in A',
    run: async (log) => { const it = makeGen(log); await als.run('A', () => it.next()); await it.return(undefined) },
    expected: [['body-start', 'A'], ['after-await-1', 'A'], ['finally', null]],
  },
  {
    name: 'G9 .then registered in A, resolved from B',
    run: async (log) => {
      /** @type {(value?: unknown) => void} */
      let resolve = () => {}
      const p = new Promise((r) => { resolve = r })
      const done = als.run('A', () => p.then(() => log.push(['then-callback', who()])))
      als.run('B', () => resolve())
      await done
    },
    expected: [['then-callback', 'A']],
  },
  {
    name: 'G10 EventEmitter created in A, emit() called in B',
    run: async (log) => {
      const emitter = als.run('A', () => { const e = new EventEmitter(); e.on('x', () => log.push(['listener', who()])); return e })
      als.run('B', () => emitter.emit('x'))
    },
    expected: [['listener', 'B']],
  },
  {
    name: 'G11 timer created in A, refreshed from B',
    run: async (log) => {
      const timer = als.run('A', () => setTimeout(() => log.push(['timer', who()]), 20))
      await sleep(5)
      als.run('B', () => timer.refresh())
    },
    expected: [['timer', 'A']],
  },
]

for (const entry of CASES) {
  test(IMPLEMENTATION + '：' + entry.name, async () => {
    /** @type {Log} */
    const log = []
    await entry.run(log)
    await sleep(80) // 让后台任务记完
    assert.deepEqual(Object.fromEntries(log), Object.fromEntries(entry.expected), '每个点看到的上下文')
    assert.equal(log.length, entry.expected.length, '记下的点数')
    const order = (/** @type {Log} */ list) => list.filter(([point]) => !point.startsWith('background-')).map(([point]) => point)
    assert.deepEqual(order(log), order(entry.expected), '主线上各点的先后')
  })
}

test('另一种实现：以 --no-async-context-frame 起子进程，同一组再跑一遍', { skip: IN_ALS_CHILD }, async () => {
  assert.equal(IMPLEMENTATION, 'AsyncContextFrame', '本进程用的是缺省的实现（DSH 进程也是：execArgv 为空、没有 NODE_OPTIONS）')
  const child = spawn(process.execPath, ['--no-async-context-frame', '--test-reporter=tap', fileURLToPath(import.meta.url)], {
    // NODE_TEST_CONTEXT 是外层 node --test 设给本文件的：带着它，子进程会改用测试运行器之间的序列化格式，不出 TAP
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'NODE_TEST_CONTEXT')), FORGE_KIMI_ALS_CHILD: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  const code = await new Promise((resolve) => child.on('close', resolve))
  assert.equal(code, 0, output.slice(-3000))
  assert.match(output, new RegExp('^# pass ' + CASES.length + '$', 'm'), output.slice(-2000))
  assert.match(output, /^# fail 0$/m)
  assert.match(output, /^# skipped 1$/m, '子进程里跳过了起子进程的这一条')
  assert.match(output, /^ok \d+ - async_hooks：G1 /m, '子进程用的是 async_hooks 那一套')
})
