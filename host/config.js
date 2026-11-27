// host/config：插件配置。手写成 Standard Schema（cordis 只同步调用 Config['~standard'].validate），
// 这样宿主半部在运行时不依赖任何 DSH 包。配置里不放任何密钥；密钥只通过宿主凭据库的引用名取得。
//
// 运行期会变的设置（每供应商的自动切换、模型启停等）不在这里，在状态目录的 settings.json 里。
import { DEFAULT_BASE_URL, DEFAULT_CLIENT_VERSION, validateBaseUrl } from '../providers/grok/wire.js'
import { DEFAULT_BASE_URL as CHATGPT_BASE_URL, validateBaseUrl as validateChatgptBaseUrl } from '../providers/chatgpt/wire.js'

// 真实发布过的 Grok CLI 版本号的样子（代理按真实版本放行，门槛会涨）。
const GROK_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/
// 真实发布过的 Codex CLI 版本号的样子（ChatGPT 后端按它放模型，太旧就看不到新模型）。
const CODEX_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/

export const DEFAULTS = Object.freeze({
  /** 状态目录；空字符串表示用缺省位置 <DSH 家目录>/state/forge-subscription。 */
  stateDir: '',
  /** key 型用量/余额接口的单次请求超时。 */
  requestTimeoutMs: 15_000,
  /** 调官方 CLI（agy 的 /usage、models）的超时。 */
  cliTimeoutMs: 30_000,
  /** 官方 runtime 给出的模型目录缓存多久。 */
  catalogTtlMs: 10 * 60_000,
  /** 官方 CLI 的命令名或绝对路径（ChatGPT 与 Grok 由插件原生接入，不调用 codex、grok 命令）。 */
  commands: Object.freeze({ agy: 'agy', claude: 'claude', kimi: 'kimi' }),
  /** Kimi 官方 CLI 登录的地区：mainland-cn（kimi.com）或 global（kimi.ai）。 */
  kimiRegion: 'mainland-cn',
  /** Grok 请求里的 x-grok-client-version 与 User-Agent 版本。代理回 426 时，把它改成 426 里要求的版本。 */
  grokClientVersion: DEFAULT_CLIENT_VERSION,
  /** Grok 订阅接口的基地址（只认 https 的 grok.com / x.ai 主机；测试时可用本机回环地址）。 */
  grokBaseUrl: DEFAULT_BASE_URL,
  /**
   * ChatGPT 常规登录请求里的 version 头与 /codex/models 的 client_version：写了就固定用它（真实发布过的 Codex CLI 版本号，形如 0.172.0），
   * 插件不再去查；空字符串（缺省）表示跟着 Codex 的正式发布走：用插件查到的最新正式版，查不到就用内置底线。
   */
  codexClientVersion: '',
  /** ChatGPT 订阅后端的基地址（只认 https://chatgpt.com/…；测试时可用本机回环地址）。 */
  chatgptBaseUrl: CHATGPT_BASE_URL,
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
  if (raw.grokClientVersion !== undefined) {
    if (typeof raw.grokClientVersion !== 'string' || !GROK_VERSION.test(raw.grokClientVersion.trim())) issues.push({ message: 'grokClientVersion 必须是真实发布过的 Grok CLI 版本号，形如 1.0.92', path: ['grokClientVersion'] })
    else value.grokClientVersion = raw.grokClientVersion.trim()
  }
  if (raw.grokBaseUrl !== undefined) {
    try {
      if (typeof raw.grokBaseUrl !== 'string') throw new TypeError('not a string')
      // 用户配置不放行 http 的回环地址（测试经构造参数放行）：配错一个值不能把令牌明文送给本机的随便哪个进程。
      value.grokBaseUrl = validateBaseUrl(raw.grokBaseUrl.trim(), { allowLoopback: false })
    } catch {
      issues.push({ message: 'grokBaseUrl 只能是 https 的 grok.com / x.ai 主机', path: ['grokBaseUrl'] })
    }
  }
  if (raw.codexClientVersion !== undefined) {
    const pinned = typeof raw.codexClientVersion === 'string' ? raw.codexClientVersion.trim() : undefined
    if (pinned === undefined || (pinned !== '' && !CODEX_VERSION.test(pinned))) issues.push({ message: 'codexClientVersion 必须是真实发布过的 Codex CLI 版本号，形如 0.172.0；留空表示跟着 Codex 的正式发布走', path: ['codexClientVersion'] })
    else value.codexClientVersion = pinned
  }
  if (raw.chatgptBaseUrl !== undefined) {
    try {
      if (typeof raw.chatgptBaseUrl !== 'string') throw new TypeError('not a string')
      // 用户配置不放行 http 的回环地址（测试经构造参数放行）：配错一个值不能把令牌明文送给本机的随便哪个进程。
      value.chatgptBaseUrl = validateChatgptBaseUrl(raw.chatgptBaseUrl.trim(), { allowLoopback: false })
    } catch {
      issues.push({ message: 'chatgptBaseUrl 只能是 https://chatgpt.com/…', path: ['chatgptBaseUrl'] })
    }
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
        if (name === 'grok') issues.push({ message: 'commands.grok 已不再使用：Grok 改由插件原生接入，不调用 grok 命令；请删掉这一项', path: ['commands', name] })
        else if (name === 'codex') issues.push({ message: 'commands.codex 已不再使用：ChatGPT 改由插件原生接入，不调用 codex 命令；请删掉这一项', path: ['commands', name] })
        else if (!(name in DEFAULTS.commands)) issues.push({ message: '不认识的命令名 ' + name, path: ['commands', name] })
        else if (typeof command !== 'string' || command.trim() === '') issues.push({ message: 'commands.' + name + ' 必须是非空字符串', path: ['commands', name] })
        else value.commands[name] = command.trim()
      }
    }
  }
  return issues.length > 0 ? { issues } : { value }
}

/** cordis 用的 Config：Standard Schema v1，validate 必须同步返回。 */
export const Config = Object.freeze({ '~standard': Object.freeze({ version: 1, vendor: 'forge-subscription', validate: normalizeConfig }) })
