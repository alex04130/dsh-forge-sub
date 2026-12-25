// 一份 DSH 安装一个进程：把 @deepseek-ai/、@earendil-works/ 解析到那份安装，经产品自己的 loadDshPi 载入真内层，跑契约（check）或录夹具（record）。
// 参数：check|record、安装前缀（沙箱里的路径）。结果经 IPC 报给父进程（run.mjs）；没报回就是失败，不看退出码。
// 上游是罐头 fetch：globalThis.fetch 一叫就抛，沙箱里也没有网络。
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [mode, prefix] = process.argv.slice(2)
const DSH = join(prefix, 'lib/node_modules/@deepseek-ai/dsh')
/** 一条最多跑这么久。 */
const CHECK_TIMEOUT_MS = 30_000

/** 报给父进程，送到了就退出（载进来的东西可能还挂着计时器）。 @param {unknown} message @returns {Promise<never>} */
const report = (message) => new Promise(() => { process.send(message, () => process.exit(0)) })

// dsh-pi.js 从入口脚本往上找安装根；DSH 自己跑时入口就是这个文件
process.argv[1] = join(DSH, 'lib/bin.js')
const anchor = pathToFileURL(join(DSH, 'package.json')).href
const inside = pathToFileURL(prefix).href + '/'
registerHooks({
  resolve(specifier, context, next) {
    const ours = /^@(deepseek-ai|earendil-works)\//.test(specifier) && !(context.parentURL ?? '').startsWith(inside)
    return next(specifier, ours ? { ...context, parentURL: anchor } : context)
  },
})
globalThis.fetch = () => { throw new Error('这里不许真的联网') }

const { loadDshPi } = await import('../../providers/kimi/dsh-pi.js')
const { SETS } = await import('../../tests/fixtures/kimi/sets.mjs')
const { cannedUpstream } = await import('./canned.mjs')

/** @type {string[]} */
const warned = []
const upstream = cannedUpstream()
const state = existsSync(DSH)
  ? await loadDshPi({ fetch: () => upstream.fetch, baseUrl: 'http://127.0.0.1:9/coding/v1', logger: { warn: (...args) => { warned.push(args.map(String).join(' ')) } } })
  : { ok: /** @type {const} */ (false), reason: '给的前缀里没有 DSH（lib/node_modules/@deepseek-ai/dsh）' }

if (mode === 'record') {
  if (!state.ok) await report({ error: state.reason })
  const { record } = await import('./record.mjs')
  try {
    await report(await record(state, upstream, SETS[0]))
  } catch (error) {
    await report({ error: String(error?.stack ?? error) })
  }
}

/** @type {Array<{ kind: string, name: string, ok: boolean, error?: string }>} */
const results = []
/** 依次跑一条，记下结果并打一行。 @param {string} kind @param {string} name @param {() => unknown} fn */
async function check(kind, name, fn) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  try {
    await Promise.race([
      (async () => fn())(),
      new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(CHECK_TIMEOUT_MS / 1000 + ' 秒内没跑完')), CHECK_TIMEOUT_MS) }),
    ])
    results.push({ kind, name, ok: true })
    console.log('  过   ' + name)
  } catch (error) {
    const text = String(error?.message ?? error)
    results.push({ kind, name, ok: false, error: text })
    console.log('  不过 ' + name + '\n' + text.split('\n').map((line) => '         ' + line).join('\n'))
  } finally {
    clearTimeout(timer)
  }
}

await check('load', '载入：loadDshPi 载得进来、自查过，版本是验过的一对，一句告警也没有', () => {
  assert.equal(state.ok, true, state.ok ? '' : state.reason)
  const table = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).forgeKimiTested
  assert.ok(table.some((pair) => pair.dshPi === state.versions.dshPi && pair.piAi === state.versions.piAi), '不在 forgeKimiTested 里：' + JSON.stringify(state.versions))
  assert.deepEqual(state.warnings, [])
})

if (state.ok) {
  const { versions, inner, stats } = state
  const set = SETS.find((entry) => entry.dshPi === versions.dshPi && entry.piAi === versions.piAi)
  if (set === undefined) console.log('  没有 ' + versions.dshPi + ' 配 ' + versions.piAi + ' 的夹具：契约跑不了（先用 --record 录一套）')
  else {
    const { run } = await import('../../tests/contracts/kimi-inner.contract.js')
    /** @type {Array<[string, () => Promise<void>]>} */
    const contract = []
    run({ test: (name, fn) => contract.push([name, fn]), assert }, '真内层', async () => {
      const queue = upstream.open(set.failures)
      warned.length = 0
      return {
        inner,
        answer: queue.answer,
        seen: queue.seen,
        // 每一条用的是同一个内层（同在 DSH 里一样，一个进程一份），所以每条用完都核它干净
        close: async () => {
          assert.deepEqual(stats().refused, {}, '用完时有拒绝')
          assert.equal(stats().openStreamContexts, 0, '用完时还有开着的请求上下文')
          assert.deepEqual(warned, [], '内层打了告警')
        },
      }
    }, set)
    for (const [name, fn] of contract) await check('contract', name, fn)
  }
  // forge-opencode：同一份安装上另载一次，一家一个内层
  const { opencodeChecks } = await import('./opencode.mjs')
  const { OPENCODE_FAMILY } = await import('../../providers/opencode/family.js')
  for (const [name, fn] of await opencodeChecks({ load: (options) => loadDshPi({ ...options, family: OPENCODE_FAMILY, baseUrl: 'http://127.0.0.1:9' }) })) await check('opencode', name, fn)
  const { GROK_CAP_NAME, checkGrokCap } = await import('./grok-cap.mjs')
  await check('grok', GROK_CAP_NAME, () => checkGrokCap(versions.dshPi))
}
await report({ results })
