// host/config：插件配置。手写成 Standard Schema（cordis 只同步调用 Config['~standard'].validate），
// 这样宿主半部在运行时不依赖任何 DSH 包。配置里不放任何密钥；密钥只通过宿主凭据库的引用名取得。
//
// 运行期会变的设置（每供应商的自动切换、模型启停等）不在这里，在状态目录的 settings.json 里。

export const DEFAULTS = Object.freeze({
  /** 状态目录；空字符串表示用缺省位置 <DSH 家目录>/state/forge-subscription。 */
  stateDir: '',
  /** key 型用量/余额接口的单次请求超时。 */
  requestTimeoutMs: 15_000,
  /** 调官方 CLI（agy 的 /usage、models）的超时。 */
  cliTimeoutMs: 30_000,
  /** 官方 runtime 给出的模型目录缓存多久。 */
  catalogTtlMs: 10 * 60_000,
  /** 官方 CLI 的命令名或绝对路径。 */
  commands: Object.freeze({ agy: 'agy', claude: 'claude', codex: 'codex', kimi: 'kimi', grok: 'grok' }),
  /** Kimi 官方 CLI 登录的地区：mainland-cn（kimi.com）或 global（kimi.ai）。 */
  kimiRegion: 'mainland-cn',
})

/**
 * @param {unknown} input
 * @returns {{ value: typeof DEFAULTS } | { issues: Array<{ message: string, path: string[] }> }}
 */
export function normalizeConfig(input) {
  const raw = input !== null && typeof input === 'object' ? /** @type {Record<string, unknown>} */ (input) : {}
  /** @type {Array<{ message: string, path: string[] }>} */
  const issues = []
  const value = { ...DEFAULTS, commands: { ...DEFAULTS.commands } }

  for (const key of Object.keys(raw)) {
    if (!(key in DEFAULTS)) issues.push({ message: '不认识的配置项 ' + key, path: [key] })
  }
  if (raw.stateDir !== undefined) {
    if (typeof raw.stateDir !== 'string') issues.push({ message: 'stateDir 必须是字符串', path: ['stateDir'] })
    else value.stateDir = raw.stateDir
  }
  if (raw.kimiRegion !== undefined) {
    if (raw.kimiRegion !== 'mainland-cn' && raw.kimiRegion !== 'global') issues.push({ message: 'kimiRegion 必须是 mainland-cn 或 global', path: ['kimiRegion'] })
    else value.kimiRegion = raw.kimiRegion
  }
  for (const key of /** @type {const} */ (['requestTimeoutMs', 'cliTimeoutMs', 'catalogTtlMs'])) {
    if (raw[key] === undefined) continue
    if (!Number.isInteger(raw[key]) || /** @type {number} */ (raw[key]) < 1000) issues.push({ message: key + ' 必须是不小于 1000 的整数（毫秒）', path: [key] })
    else value[key] = /** @type {number} */ (raw[key])
  }
  if (raw.commands !== undefined) {
    if (raw.commands === null || typeof raw.commands !== 'object') issues.push({ message: 'commands 必须是对象', path: ['commands'] })
    else {
      for (const [name, command] of Object.entries(/** @type {Record<string, unknown>} */ (raw.commands))) {
        if (!(name in DEFAULTS.commands)) issues.push({ message: '不认识的命令名 ' + name, path: ['commands', name] })
        else if (typeof command !== 'string' || command.trim() === '') issues.push({ message: 'commands.' + name + ' 必须是非空字符串', path: ['commands', name] })
        else value.commands[name] = command.trim()
      }
    }
  }
  return issues.length > 0 ? { issues } : { value }
}

/** cordis 用的 Config：Standard Schema v1，validate 必须同步返回。 */
export const Config = Object.freeze({ '~standard': Object.freeze({ version: 1, vendor: 'forge-subscription', validate: normalizeConfig }) })
