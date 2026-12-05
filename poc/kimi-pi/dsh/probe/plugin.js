// @forge/kimi-dsh-pi-probe 的宿主入口（Cordis 函数插件）：登记探针路由 forge-kimi（包一层 DSH 的 PiAiAdapter），随插件卸载。
// 只有具名导出 name / inject / Config / apply。DSH 的 pi 包与 pi-ai 经 package.json 的 peerDependencies 由 DSH 交给本插件。
// 实验经 globalThis[Symbol.for('forge-kimi-dsh-probe')] 拿到路由的控制面。
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createKimiRoute, ROUTE } from './route.js'

export const name = 'forge-kimi-dsh-probe'
export const inject = []
export const Config = Object.freeze({ '~standard': Object.freeze({ version: 1, vendor: 'forge-kimi-dsh-probe', validate: (value) => ({ value: value ?? {} }) }) })

export function apply(ctx) {
  const logger = ctx.logger('forge-kimi-dsh-probe')
  const resultsDir = process.env.SEAMS_RESULTS_DIR
  const label = process.env.SEAMS_PROCESS_LABEL || 'main'
  const log = (...args) => {
    const line = `${new Date().toISOString()} [kimi-dsh-probe ${label}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`
    if (resultsDir === undefined) logger.info(line.trim())
    else { try { appendFileSync(join(resultsDir, 'kimi-dsh-probe.log'), line) } catch { /* ignore */ } }
  }
  const control = createKimiRoute({ credentials: () => ctx.get('credentials'), label, log })
  globalThis[Symbol.for('forge-kimi-dsh-probe')] = control
  ctx.inject(['llm'], (scoped) => {
    const handle = scoped.llm.registerAdapter([ROUTE], control.adapter)
    control.handle = handle
    scoped.effect(() => () => { if (globalThis[Symbol.for('forge-kimi-dsh-probe')] === control) delete globalThis[Symbol.for('forge-kimi-dsh-probe')] }, 'forge-kimi-dsh-probe: unregister control')
    log('路由已登记：' + ROUTE)
  })
}
