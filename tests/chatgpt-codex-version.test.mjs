// ChatGPT 常规线发的 Codex 版本号：配置里写了就固定用它；否则跟着 Codex 的正式发布走（后台查 npm 上 @openai/codex 的 latest），
// 查到之前、查不到时用内置底线。全部用假的 fetch 与假的计时器：不连 npm，也不连任何 OpenAI 的主机。
//   - 底线、采用更高的 latest、不采用更低的或形状不对的、超大、太慢、连不上、HTTP 错误；失败一小时后再试，成功一天后再查；
//   - 同一时间只有一次查询；同一种失败只记一次日志；配置写了版本就不查；dispose 停掉计时器、中止进行中的查询；计时器都 unref。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import {
  createCodexVersionSource, fixedCodexVersion, compareVersions, CODEX_DIST_TAGS_URL, MAX_DIST_TAGS_BYTES,
  VERSION_CHECK_INTERVAL_MS, VERSION_FIRST_CHECK_DELAY_MS, VERSION_RETRY_MS, VERSION_TIMEOUT_MS,
} from '../providers/chatgpt/codex-version.js'
import { CODEX_BASELINE_VERSION, PLUGIN_VERSION } from '../providers/chatgpt/wire.js'

// 防线：哪一处忘了注入 fetch，都在这里失败，而不是真的连到 npm。
globalThis.fetch = () => { throw new Error('测试里不许真的联网') }

const DAY = 24 * 60 * 60_000
const HOUR = 60 * 60_000

/** 假的计时器：记下排上的回调与时长，由测试决定何时触发；句柄带 unref。 */
function fakeTimers() {
  /** @type {Array<{ callback: () => void, ms: number, cleared: boolean, fired: boolean, unrefed: boolean, unref(): unknown }>} */
  const entries = []
  const pending = () => entries.filter((entry) => !entry.cleared && !entry.fired)
  return {
    entries,
    setTimeout(/** @type {() => void} */ callback, /** @type {number} */ ms) {
      const handle = { callback, ms, cleared: false, fired: false, unrefed: false, unref() { handle.unrefed = true; return handle } }
      entries.push(handle)
      return handle
    },
    clearTimeout(/** @type {any} */ handle) { if (handle) handle.cleared = true },
    pending,
    /** 触发下一个排上的回调，交回它（测试可以再调一次它的 callback，模拟重复触发）。 */
    fire() {
      const [next] = pending()
      assert.ok(next !== undefined, '没有排上的计时器')
      next.fired = true
      next.callback()
      return next
    },
  }
}

/**
 * 假的 npm：按顺序给出准备好的回答（Response，或返回 Response / Promise 的函数）；记下每次请求。
 * @param {Array<Response | ((init: any) => Response | Promise<Response>)>} answers
 */
function fakeRegistry(answers) {
  /** @type {Array<{ url: string, init: any }>} */
  const calls = []
  /** @type {typeof globalThis.fetch} */
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    const next = answers.shift()
    if (next === undefined) throw new Error('测试没有准备这次查询的回答')
    return typeof next === 'function' ? next(init) : next
  }
  return { fetch, calls }
}

const tags = (/** @type {Record<string, unknown>} */ body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

/** 记日志的替身。 */
function logs() {
  /** @type {string[]} */
  const warn = []
  /** @type {string[]} */
  const info = []
  return { warn, info, logger: { warn: (/** @type {unknown[]} */ ...args) => warn.push(args.join(' ')), info: (/** @type {unknown[]} */ ...args) => info.push(args.join(' ')) } }
}

/** 触发下一次查询并等它结束。 @param {ReturnType<typeof fakeTimers>} timers @param {{ idle(): Promise<void> }} source */
async function checkNow(timers, source) {
  timers.fire()
  await source.idle()
}

test('底线：查到之前、没有 start 时都是内置的 0.172.0（真实发布过的 Codex 版本，不是本插件的版本）；start 之后稍等一会儿才查，计时器 unref', async () => {
  assert.equal(CODEX_BASELINE_VERSION, '0.172.0')
  assert.notEqual(CODEX_BASELINE_VERSION, PLUGIN_VERSION)
  const timers = fakeTimers()
  const registry = fakeRegistry([])
  const source = createCodexVersionSource({ fetch: registry.fetch, timers })
  assert.equal(source.current(), '0.172.0')
  assert.deepEqual(source.describe(), { version: '0.172.0', origin: 'baseline', baseline: '0.172.0', checkedAt: null, nextCheckAt: null, problem: null })
  assert.deepEqual(timers.entries, [], '构造时不排计时器、不发请求')
  source.start()
  source.start()
  assert.deepEqual(timers.pending().map((entry) => [entry.ms, entry.unrefed]), [[VERSION_FIRST_CHECK_DELAY_MS, true]], '重复 start 只排一次')
  assert.equal(VERSION_FIRST_CHECK_DELAY_MS, 30_000)
  assert.deepEqual(registry.calls, [])
  assert.equal(source.current(), '0.172.0')
  source.dispose()
  assert.deepEqual(timers.pending(), [])
  // 底线也可以经参数给（测试用）；形状不对直接拒绝。
  assert.equal(createCodexVersionSource({ baseline: '0.180.0', timers }).current(), '0.180.0')
  assert.throws(() => createCodexVersionSource({ baseline: 'latest' }), { code: 'INVALID_CONFIG' })
  assert.throws(() => createCodexVersionSource({ pinned: '0.172' }), { code: 'INVALID_CONFIG' })
  assert.equal(fixedCodexVersion('0.175.0').current(), '0.175.0')
  assert.throws(() => fixedCodexVersion('1.2.3-beta'), { code: 'INVALID_CONFIG' })
  assert.equal(compareVersions('0.180.0', '0.172.0') > 0, true)
  assert.equal(compareVersions('0.172.10', '0.172.9') > 0, true)
  assert.equal(compareVersions('1.0.0', '0.999.999') > 0, true)
  assert.equal(compareVersions('0.172.0', '0.172.0'), 0)
})

test('查到更高的 latest：采用并通知（新、旧版本），一天后再查；请求只带写本插件名字与版本的 User-Agent，读的是 npm 的 dist-tags', async () => {
  const timers = fakeTimers()
  const registry = fakeRegistry([tags({ beta: '0.1.2505172116', latest: '0.180.0', alpha: '0.181.0-alpha.8', 'linux-x64': '0.180.0-linux-x64' })])
  const log = logs()
  let clock = 5_000_000
  const source = createCodexVersionSource({ fetch: registry.fetch, timers, logger: log.logger, now: () => clock })
  /** @type {Array<[string, string]>} */
  const changes = []
  const off = source.onChange((version, previous) => changes.push([version, previous]))
  source.start()
  clock += 30_000
  await checkNow(timers, source)
  assert.equal(source.current(), '0.180.0')
  assert.deepEqual(changes, [['0.180.0', '0.172.0']])
  assert.equal(registry.calls.length, 1)
  assert.equal(registry.calls[0].url, CODEX_DIST_TAGS_URL)
  assert.equal(CODEX_DIST_TAGS_URL, 'https://registry.npmjs.org/-/package/@openai%2fcodex/dist-tags')
  // 不带任何账号、令牌或本机的信息：只有 accept 与 User-Agent（本插件的名字与版本，没有系统、架构）。
  assert.deepEqual(registry.calls[0].init.headers, { accept: 'application/json', 'user-agent': `forge_subscription/${PLUGIN_VERSION}` })
  assert.equal(registry.calls[0].init.method, 'GET')
  assert.equal(registry.calls[0].init.redirect, 'error')
  assert.equal(registry.calls[0].init.body, undefined)
  assert.deepEqual(timers.pending().map((entry) => [entry.ms, entry.unrefed]), [[DAY, true]])
  assert.equal(VERSION_CHECK_INTERVAL_MS, DAY)
  assert.deepEqual(source.describe(), { version: '0.180.0', origin: 'npm', baseline: '0.172.0', checkedAt: clock, nextCheckAt: clock + DAY, problem: null })
  assert.equal(log.warn.length, 0)
  assert.equal(log.info.length, 1)
  assert.match(log.info[0], /0\.172\.0.*0\.180\.0/)
  // 取消订阅之后不再通知（另见下一个测试）。
  off()
  source.dispose()
})

test('采用之后的下一次：更高的再换，相等与更低的不采用（照常一天后再查），订阅者出错只记日志', async () => {
  const timers = fakeTimers()
  const registry = fakeRegistry([tags({ latest: '0.180.0' }), tags({ latest: '0.180.0' }), tags({ latest: '0.179.5' }), tags({ latest: '0.181.0' })])
  const log = logs()
  const source = createCodexVersionSource({ fetch: registry.fetch, timers, logger: log.logger })
  source.onChange(() => { throw new Error('订阅者坏了') })
  /** @type {string[]} */
  const seen = []
  source.onChange((version) => seen.push(version))
  source.start()
  await checkNow(timers, source)
  await checkNow(timers, source)
  await checkNow(timers, source)
  assert.deepEqual([source.current(), seen], ['0.180.0', ['0.180.0']], '相等与更低的都不采用')
  assert.deepEqual(timers.pending().map((entry) => entry.ms), [DAY], '更低的不算失败：照常一天后再查')
  assert.equal(log.warn.filter((line) => /订阅者坏了/.test(line)).length, 1)
  await checkNow(timers, source)
  assert.deepEqual([source.current(), seen], ['0.181.0', ['0.180.0', '0.181.0']])
  assert.equal(registry.calls.length, 4)
  source.dispose()
})

test('配置写了版本：只用它，start 不排计时器、不发请求；比底线低也照用（那是主人自己定的）', async () => {
  for (const pinned of ['0.175.0', '0.160.0']) {
    const timers = fakeTimers()
    const registry = fakeRegistry([tags({ latest: '0.199.0' })])
    const source = createCodexVersionSource({ pinned, fetch: registry.fetch, timers })
    source.start()
    assert.deepEqual([source.current(), timers.entries.length, registry.calls.length], [pinned, 0, 0])
    assert.equal(source.describe().origin, 'config')
    await source.idle()
    source.dispose()
  }
  // 空串、null 与不给一样：没写。
  for (const pinned of ['', null, undefined]) assert.equal(createCodexVersionSource({ pinned, timers: fakeTimers() }).describe().origin, 'baseline')
})

test('回答不对：不是 JSON、没有 latest、latest 不是 x.y.z（预览版、数字、空串）——保留现在的值，一小时后再试；同一种失败只记一次日志', async () => {
  const timers = fakeTimers()
  const registry = fakeRegistry([
    new Response('<html>oops</html>', { status: 200 }),
    new Response('not json either', { status: 200 }),
    tags({ alpha: '0.181.0-alpha.8' }),
    tags({ latest: '0.181.0-alpha.8' }),
    tags({ latest: 181 }),
    tags({ latest: '' }),
    new Response('[1,2,3]', { status: 200 }),
    new Response('null', { status: 200 }),
  ])
  const log = logs()
  let clock = 1_000
  const source = createCodexVersionSource({ fetch: registry.fetch, timers, logger: log.logger, now: () => clock })
  /** @type {string[]} */
  const changes = []
  source.onChange((version) => changes.push(version))
  source.start()
  for (let i = 0; i < 8; i++) {
    clock += HOUR
    await checkNow(timers, source)
    assert.equal(source.current(), '0.172.0')
    assert.deepEqual(timers.pending().map((entry) => [entry.ms, entry.unrefed]), [[HOUR, true]], `第 ${i + 1} 次失败之后一小时再试`)
  }
  assert.equal(VERSION_RETRY_MS, HOUR)
  assert.deepEqual(changes, [])
  assert.equal(registry.calls.length, 8)
  // 两种：不是 JSON（两次，含 html），latest 不对（没有、预览版、数字、空串、数组、null）。
  assert.equal(log.warn.length, 2)
  assert.match(log.warn[0], /不是 JSON/)
  assert.match(log.warn[1], /latest/)
  assert.ok(log.warn.every((line) => line.includes('0.172.0')), '日志里说清楚继续用哪个版本')
  assert.equal(source.describe().problem, 'npm 上 @openai/codex 的 latest 不是 x.y.z 形式的正式版号')
  source.dispose()
})

test('超大、太慢、连不上、HTTP 错误：都保留现在的值、一小时后再试，每种只记一次日志；之后成功了照常采用', async () => {
  const timers = fakeTimers()
  const huge = 'x'.repeat(MAX_DIST_TAGS_BYTES)
  const registry = fakeRegistry([
    // 超过上限（256 KiB）：读到上限就取消，不整个读进来。
    tags({ latest: '0.190.0', padding: huge }),
    // 太慢：响应头一直不来（只有超时能让它停下）。
    (init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })),
    // 太慢：响应头来了，体一直不来。
    () => new Response(new ReadableStream({ pull() { return new Promise(() => {}) } }, { highWaterMark: 0 }), { status: 200 }),
    () => { throw new TypeError('fetch failed') },
    () => { throw new TypeError('fetch failed') },
    new Response('{"error":"Service Unavailable"}', { status: 503 }),
    new Response('{"error":"Service Unavailable"}', { status: 503 }),
    new Response('Not found', { status: 404 }),
    tags({ latest: '0.182.0' }),
  ])
  const log = logs()
  const source = createCodexVersionSource({ fetch: registry.fetch, timers, logger: log.logger, timeoutMs: 30 })
  source.start()
  for (let i = 0; i < 8; i++) {
    await checkNow(timers, source)
    assert.equal(source.current(), '0.172.0', `第 ${i + 1} 次`)
    assert.deepEqual(timers.pending().map((entry) => entry.ms), [HOUR], `第 ${i + 1} 次失败之后一小时再试`)
  }
  assert.deepEqual(log.warn.map((line) => /（(.*?)）/.exec(line)?.[1]), ['npm 的回答超过上限', '查询超时', '连不上 npm', 'npm 回了 HTTP 503', 'npm 回了 HTTP 404'])
  assert.equal(MAX_DIST_TAGS_BYTES, 256 * 1024)
  assert.equal(VERSION_TIMEOUT_MS, 10_000)
  await checkNow(timers, source)
  assert.equal(source.current(), '0.182.0')
  assert.deepEqual(timers.pending().map((entry) => entry.ms), [DAY])
  assert.equal(source.describe().problem, null)
  source.dispose()
})

test('同一时间只有一次查询：计时器的回调被重复触发也不并发；进行中的查询不挡 current()', async () => {
  const timers = fakeTimers()
  /** @type {Array<(response: Response) => void>} */
  const gates = []
  let calls = 0
  const source = createCodexVersionSource({
    timers,
    fetch: () => { calls++; return new Promise((resolve) => gates.push(resolve)) },
  })
  source.start()
  const first = timers.fire()
  first.callback()
  first.callback()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls, 1)
  assert.equal(source.current(), '0.172.0', '在查的时候照样同步给出已知的值')
  assert.deepEqual(timers.pending(), [], '查询进行中不另排计时器')
  gates[0](tags({ latest: '0.180.0' }))
  await source.idle()
  assert.equal(source.current(), '0.180.0')
  assert.deepEqual(timers.pending().map((entry) => entry.ms), [DAY], '只排了下一次')
  source.dispose()
})

test('dispose：停掉计时器、中止进行中的查询；之后才到的回答不改版本、不通知、不再排计时器；dispose 之后 start 无效', async () => {
  const timers = fakeTimers()
  /** @type {AbortSignal | undefined} */
  let signal
  /** @type {((response: Response) => void) | undefined} */
  let answer
  const source = createCodexVersionSource({
    timers,
    // 一个不理会中止信号的 fetch：回答照样会晚到。
    fetch: (_url, init) => { signal = init.signal; return new Promise((resolve) => { answer = resolve }) },
  })
  /** @type {string[]} */
  const changes = []
  source.onChange((version) => changes.push(version))
  source.start()
  timers.fire()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(signal?.aborted, false)
  source.dispose()
  assert.equal(signal?.aborted, true, '进行中的查询被中止')
  await source.idle()
  answer?.(tags({ latest: '0.199.0' }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual([source.current(), changes, timers.pending()], ['0.172.0', [], []])
  assert.equal(getEventListeners(/** @type {AbortSignal} */ (signal), 'abort').length, 0, '中止信号上的监听都摘掉了')
  source.start()
  assert.deepEqual(timers.pending(), [])
  // 还没到点就卸载：计时器清掉，什么也不发。
  const quiet = fakeTimers()
  let attempted = 0
  const idle = createCodexVersionSource({ timers: quiet, fetch: async () => { attempted++; return tags({ latest: '0.199.0' }) } })
  idle.start()
  assert.equal(quiet.pending().length, 1)
  idle.dispose()
  assert.deepEqual([quiet.pending().length, quiet.entries[0].cleared, attempted], [0, true, 0])
})

test('真的计时器：start 排上的计时器是 unref 的（不让进程多活），dispose 清掉它；从不碰全局 fetch', async () => {
  const before = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length
  const source = createCodexVersionSource({ fetch: async () => { throw new Error('不该到点') } })
  source.start()
  const after = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length
  assert.equal(after, before, 'unref 的计时器不算让进程活着的资源')
  assert.equal(typeof source.describe().nextCheckAt, 'number')
  source.dispose()
  assert.equal(source.describe().nextCheckAt, null)
})
