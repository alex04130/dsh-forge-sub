// @forge/kimi-pi-probe 的宿主入口（Cordis 函数插件）：登记探针路由 forge-kimi，随插件卸载。
// 只有具名导出 name / inject / Config / apply（同订阅模块与 seams 探针）。不 import 任何 DSH 包。
// 实验经 globalThis[Symbol.for('forge-kimi-probe')] 拿到路由的控制面（配置上游地址、看当前号、看每次 stream() 的记录）。
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createKimiRoute, ROUTE } from './route.js'

export const name = 'forge-kimi-probe'
export const inject = []
export const Config = Object.freeze({ '~standard': Object.freeze({ version: 1, vendor: 'forge-kimi-probe', validate: (value) => ({ value: value ?? {} }) }) })

export function apply(ctx) {
  const logger = ctx.logger('forge-kimi-probe')
  const resultsDir = process.env.SEAMS_RESULTS_DIR
  const label = process.env.SEAMS_PROCESS_LABEL || 'main'
  const log = (...args) => {
    const line = `${new Date().toISOString()} [kimi-probe ${label}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`
    if (resultsDir === undefined) logger.info(line.trim())
    else { try { appendFileSync(join(resultsDir, 'kimi-probe.log'), line) } catch { /* ignore */ } }
  }
  const control = createKimiRoute({ credentials: () => ctx.get('credentials'), label, log })
  globalThis[Symbol.for('forge-kimi-probe')] = control
  ctx.inject(['llm'], (scoped) => {
    const handle = scoped.llm.registerAdapter([ROUTE], control.adapter)
    control.handle = handle
    scoped.effect(() => () => { if (globalThis[Symbol.for('forge-kimi-probe')] === control) delete globalThis[Symbol.for('forge-kimi-probe')] }, 'forge-kimi-probe: unregister control')
    log('路由已登记：' + ROUTE)
  })
}
