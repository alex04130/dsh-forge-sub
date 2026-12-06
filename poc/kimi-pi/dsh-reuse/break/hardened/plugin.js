// break/hardened/plugin.js：probe/plugin.js 的原样副本（同一个包名，seams 里 link 到这个目录时加载的是收紧过的 inner.js）。独立核查用。
// @forge/kimi-dsh-pi-reuse-probe 的宿主入口（Cordis 函数插件）：每个 key 池登记一条路由（缺省只有 forge-kimi），
// 每个池一个内层 DSH PiAiAdapter（建一次、复用），随插件卸载。只有具名导出 name / inject / Config / apply。
// 实验经 globalThis[Symbol.for('forge-kimi-dsh-reuse-probe')] 拿到控制面。
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createKimiRoute } from './route.js'

export const name = 'forge-kimi-dsh-reuse-probe'
export const inject = []
export const Config = Object.freeze({ '~standard': Object.freeze({ version: 1, vendor: 'forge-kimi-dsh-reuse-probe', validate: (value) => ({ value: value ?? {} }) }) })

const KEY = Symbol.for('forge-kimi-dsh-reuse-probe')

export function apply(ctx) {
  const logger = ctx.logger('forge-kimi-dsh-reuse-probe')
  const resultsDir = process.env.SEAMS_RESULTS_DIR
  const label = process.env.SEAMS_PROCESS_LABEL || 'main'
  const log = (...args) => {
    const line = `${new Date().toISOString()} [kimi-reuse-probe ${label}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`
    if (resultsDir === undefined) logger.info(line.trim())
    else { try { appendFileSync(join(resultsDir, 'kimi-reuse-probe.log'), line) } catch { /* ignore */ } }
  }
  const control = createKimiRoute({ credentials: () => ctx.get('credentials'), label, log })
  globalThis[KEY] = control
  ctx.inject(['llm'], (scoped) => {
    control.handles = [...control.adapters].map(([route, adapter]) => scoped.llm.registerAdapter([route], adapter))
    scoped.effect(() => () => { if (globalThis[KEY] === control) delete globalThis[KEY] }, 'forge-kimi-dsh-reuse-probe: unregister control')
    log('路由已登记：' + [...control.adapters.keys()].join(', ') + `（内层：${control.config.inner}）`)
  })
}
