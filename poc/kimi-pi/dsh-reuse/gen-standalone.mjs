// gen-standalone.mjs：r-generators 的最小独立脚本（不经 DSH，不联网）。
// 问的是：异步生成器的函数体里，AsyncLocalStorage 看到的是谁的上下文——创建它的人的、调 next() 的人的，还是上一次恢复它的人的？
//   node gen-standalone.mjs [结果.json]
//   node --no-async-context-frame gen-standalone.mjs [结果.json]   （Node 24 缺省用 AsyncContextFrame；这一行换回 async_hooks 那套实现对照）
import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import { writeFileSync } from 'node:fs'

const als = new AsyncLocalStorage()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const who = () => als.getStore() ?? null

/** 被测的生成器：在每个点记下看到的上下文。 */
function makeGen(log, { background = false } = {}) {
  return (async function* body() {
    try {
      log.push(['body-start', who()])
      if (background) {
        // 第一次 next() 里起的后台任务：一个定时器、一个分离的 async 任务
        setTimeout(() => log.push(['background-timer', who()]), 40)
        ;(async () => { await sleep(45); log.push(['background-async', who()]) })()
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

/** 不变式的写法：每一步都在 als.run(这次请求的上下文) 里调内层迭代器。 */
function bound(ctx, it) {
  return {
    [Symbol.asyncIterator]() { return this },
    next: (v) => als.run(ctx, () => it.next(v)),
    return: (v) => als.run(ctx, () => it.return(v)),
    throw: (e) => als.run(ctx, () => it.throw(e)),
  }
}

const cases = {}
async function scenario(name, fn) {
  const log = []
  await fn(log)
  await sleep(80) // 让后台任务记完
  cases[name] = log
}

// G1：在 A 里创建，在任何上下文之外 next()
await scenario('G1 created inside run(A), next() outside', async (log) => {
  const it = als.run('A', () => makeGen(log))
  await it.next(); await it.next(); await it.next()
})
// G2：在外面创建，第一次 next() 在 A 里，第二次在 B 里，第三次在 C 里
await scenario('G2 next() #1 in A, #2 in B, #3 in C', async (log) => {
  const it = makeGen(log)
  await als.run('A', () => it.next())
  await als.run('B', () => it.next())
  await als.run('C', () => it.next())
})
// G3：第一次 next() 在 A 里，之后在任何上下文之外
await scenario('G3 next() #1 in A, later outside', async (log) => {
  const it = makeGen(log)
  await als.run('A', () => it.next())
  await it.next()
  await it.next()
})
// G4：第一次 next() 在 A 里起了后台任务；之后的 next() 在 B 里
await scenario('G4 background tasks started during next() #1 in A; later next() in B', async (log) => {
  const it = makeGen(log, { background: true })
  await als.run('A', () => it.next())
  await als.run('B', () => it.next())
  await als.run('B', () => it.next())
})
// G5：排队的 next()：A 里的 next() 还没完（函数体在 await 里），紧接着在 B 里再调一次 next()（排队）
await scenario('G5 queued next(): #1 in A still pending when #2 is called in B', async (log) => {
  const it = makeGen(log)
  const p1 = als.run('A', () => it.next())
  const p2 = als.run('B', () => it.next())
  await Promise.all([p1, p2])
  await als.run('C', () => it.next())
})
// G6：在 A 里跑的 async 函数用 for await 消费
await scenario('G6 for await inside an async function entered with run(A)', async (log) => {
  await als.run('A', async () => { for await (const _ of makeGen(log)) { /* drain */ } })
})
// G7：不变式的写法：消费者自己在 B 里、在外面、在 C 里，内层每一步都 bound 到 R
await scenario('G7 bound(R): consumer calls from B, outside, C', async (log) => {
  const it = bound('R', makeGen(log, { background: true }))
  await als.run('B', () => it.next())
  await it.next()
  await als.run('C', () => it.next())
})
// G8：提前 return()：在 A 里 vs 在外面
await scenario('G8a return() inside run(A) after next() #1 in A', async (log) => {
  const it = makeGen(log)
  await als.run('A', () => it.next())
  await als.run('A', () => it.return(undefined))
})
await scenario('G8b return() outside after next() #1 in A', async (log) => {
  const it = makeGen(log)
  await als.run('A', () => it.next())
  await it.return(undefined)
})
// G9：A 里注册的 .then，被 B 里的代码 resolve
await scenario('G9 .then registered in A, resolved from B', async (log) => {
  let resolve
  const p = new Promise((r) => { resolve = r })
  const done = als.run('A', () => p.then(() => log.push(['then-callback', who()])))
  als.run('B', () => resolve())
  await done
})
// G10：A 里建的 EventEmitter，在 B 里 emit
await scenario('G10 EventEmitter created in A, emit() called in B', async (log) => {
  const emitter = als.run('A', () => { const e = new EventEmitter(); e.on('x', () => log.push(['listener', who()])); return e })
  als.run('B', () => emitter.emit('x'))
})
// G11：A 里起的、之后被 refresh() 的定时器（一个池用一个共用定时器的那种写法）
await scenario('G11 timer created in A, refreshed from B', async (log) => {
  const timer = als.run('A', () => setTimeout(() => log.push(['timer', who()]), 20))
  await sleep(5)
  als.run('B', () => timer.refresh())
})

const result = {
  node: process.version,
  execArgv: process.execArgv,
  asyncContextFrame: !process.execArgv.includes('--no-async-context-frame'),
  cases,
}
const out = process.argv[2]
if (out) writeFileSync(out, JSON.stringify(result, null, 2) + '\n')
for (const [name, log] of Object.entries(cases)) console.log(name.padEnd(72), log.map(([p, c]) => `${p}=${c ?? '∅'}`).join('  '))
