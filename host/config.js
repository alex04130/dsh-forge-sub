// host/config：插件配置。手写成 Standard Schema（cordis 只同步调用 Config['~standard'].validate），
// 这样宿主半部在运行时不依赖任何 DSH 包。配置里不放任何密钥；密钥只通过宿主凭据库的引用名取得。
//
// 运行期会变的设置（每供应商的自动切换、模型启停等）不在这里，在状态目录的 settings.json 里。
import { DEFAULT_BASE_URL, DEFAULT_CLIENT_VERSION, validateBaseUrl } from '../providers/grok/wire.js'
import { MIN_CONTEXT_WINDOW } from '../core/model-settings.js'
import { DEFAULT_BASE_URL as CHATGPT_BASE_URL, validateBaseUrl as validateChatgptBaseUrl } from '../providers/chatgpt/wire.js'

// 真实发布过的 Grok CLI 版本号的样子（代理按真实版本放行，门槛会涨）。
const GROK_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/
// 真实发布过的 Codex CLI 版本号的样子（ChatGPT 后端按它放模型，太旧就看不到新模型）。
const CODEX_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/

/**
 * 订阅桥（forge-claude）的配置段（03 §3.3；claude-bridge 方案 G20、G34）。
 *   claude.enabled：这条路由开不开。缺省 false（G34：模块已 link 进主人日常的 DSH，关着时这条路由在运行时什么都没有——不登记、不载入 SDK、
 *     不清目录、不置顶、不读写任何 Claude 账号目录）；主人对方案第 7 节第 1 条说照做之后改成 true。
 *   claude.softCap / hardCap：每个 DSH 进程的 CLI 进程数（含一次性进程）；claude.idleMs / suspendMs：闲置、挂起多久回收原生。
 *   claude.contextWindow：报给 DSH 的窗口（SDK 的目录没有窗口字段）；claude.contextWindows：按模型覆盖（模型 id → 窗口）。
 *   stallMs：一次采样等原生事件最多多久（G20：排在 CLI 自己的看门狗之后，11 分钟）；cleanupStepMs：收尾每一步的时限；
 *   delegatingTools：挂在这些工具上的会话不被挤（DSH 的工具行改了名的部署照改）。
 */
const BRIDGE_DEFAULTS = Object.freeze({
  claude: Object.freeze({
    enabled: false,
    softCap: 8,
    hardCap: 16,
    idleMs: 600_000,
    suspendMs: 1_800_000,
    contextWindow: 200_000,
    contextWindows: Object.freeze({}),
  }),
  stallMs: 660_000,
  cleanupStepMs: 5_000,
  delegatingTools: Object.freeze(['subagent', 'subagent_fork', 'forge_agent_spawn', 'wait_agent']),
})
/** DSH 的压缩要窗口大于 65536（MB §3.0：compaction-basic 会让人切不进来）。 */

export const DEFAULTS = Object.freeze({
  /** 状态目录；空字符串表示用缺省位置 <DSH 家目录>/state/forge-subscription。 */
  stateDir: '',
  /** key 型用量/余额接口的单次请求超时。 */
  requestTimeoutMs: 15_000,
  /** 调官方 CLI（agy 的 /usage、models）的超时。 */
  cliTimeoutMs: 30_000,
  /** 官方 runtime 给出的模型目录缓存多久。 */
  catalogTtlMs: 10 * 60_000,
  /** 官方 CLI 的命令名或绝对路径（ChatGPT 与 Grok 由插件原生接入，Kimi 只用 API key，都不调用各自的命令）。 */
  commands: Object.freeze({ agy: 'agy', claude: 'claude' }),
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
  /** 订阅桥（forge-claude）的配置段，见 BRIDGE_DEFAULTS。 */
  bridge: BRIDGE_DEFAULTS,
})

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * bridge 段：逐键校验，不认识的键报错（同顶层）。返回归一后的整段（没写的取缺省）。
 * @param {unknown} raw @param {Array<{ message: string, path: string[] }>} issues
 * @returns {typeof BRIDGE_DEFAULTS}
 */
function normalizeBridge(raw, issues) {
  /** @param {string[]} path @param {string} message */
  const bad = (path, message) => issues.push({ message, path: ['bridge', ...path] })
  if (!isObject(raw)) {
    bad([], 'bridge 必须是对象')
    return BRIDGE_DEFAULTS
  }
  for (const key of Object.keys(raw)) if (!(key in BRIDGE_DEFAULTS)) bad([key], '不认识的配置项 bridge.' + key)
  /** @type {Record<string, unknown>} */
  const claudeRaw = raw.claude === undefined ? {} : isObject(raw.claude) ? raw.claude : (bad(['claude'], 'bridge.claude 必须是对象'), {})
  for (const key of Object.keys(claudeRaw)) if (!(key in BRIDGE_DEFAULTS.claude)) bad(['claude', key], '不认识的配置项 bridge.claude.' + key)
  const claude = { ...BRIDGE_DEFAULTS.claude }
  if (claudeRaw.enabled !== undefined) {
    if (typeof claudeRaw.enabled !== 'boolean') bad(['claude', 'enabled'], 'bridge.claude.enabled 必须是 true 或 false')
    else claude.enabled = claudeRaw.enabled
  }
  for (const key of /** @type {const} */ (['softCap', 'hardCap'])) {
    const value = claudeRaw[key]
    if (value === undefined) continue
    if (!Number.isInteger(value) || /** @type {number} */ (value) < 1) bad(['claude', key], 'bridge.claude.' + key + ' 必须是正整数（进程数）')
    else claude[key] = /** @type {number} */ (value)
  }
  if (claude.softCap > claude.hardCap) bad(['claude', 'softCap'], 'bridge.claude.softCap 不能大于 hardCap')
  for (const key of /** @type {const} */ (['idleMs', 'suspendMs'])) {
    const value = claudeRaw[key]
    if (value === undefined) continue
    if (!Number.isInteger(value) || /** @type {number} */ (value) < 1000) bad(['claude', key], 'bridge.claude.' + key + ' 必须是不小于 1000 的整数（毫秒）')
    else claude[key] = /** @type {number} */ (value)
  }
  if (claudeRaw.contextWindow !== undefined) {
    if (!Number.isInteger(claudeRaw.contextWindow) || /** @type {number} */ (claudeRaw.contextWindow) < MIN_CONTEXT_WINDOW) bad(['claude', 'contextWindow'], 'bridge.claude.contextWindow 必须是大于 65536 的整数')
    else claude.contextWindow = /** @type {number} */ (claudeRaw.contextWindow)
  }
  if (claudeRaw.contextWindows !== undefined) {
    if (!isObject(claudeRaw.contextWindows)) bad(['claude', 'contextWindows'], 'bridge.claude.contextWindows 必须是「模型 id → 窗口」的对象')
    else {
      /** @type {Record<string, number>} */
      const windows = {}
      for (const [model, value] of Object.entries(claudeRaw.contextWindows)) {
        if (model === '' || !Number.isInteger(value) || /** @type {number} */ (value) < MIN_CONTEXT_WINDOW) bad(['claude', 'contextWindows', model], 'bridge.claude.contextWindows.' + model + ' 必须是大于 65536 的整数')
        else windows[model] = /** @type {number} */ (value)
      }
      claude.contextWindows = Object.freeze(windows)
    }
  }
  const value = { ...BRIDGE_DEFAULTS, claude: Object.freeze(claude) }
  for (const key of /** @type {const} */ (['stallMs', 'cleanupStepMs'])) {
    const given = raw[key]
    if (given === undefined) continue
    if (!Number.isInteger(given) || /** @type {number} */ (given) < 1000) bad([key], 'bridge.' + key + ' 必须是不小于 1000 的整数（毫秒）')
    else value[key] = /** @type {number} */ (given)
  }
  if (raw.delegatingTools !== undefined) {
    const tools = raw.delegatingTools
    if (!Array.isArray(tools) || tools.some((name) => typeof name !== 'string' || name.trim() === '')) bad(['delegatingTools'], 'bridge.delegatingTools 必须是工具名（非空字符串）的数组')
    else value.delegatingTools = Object.freeze(tools.map((name) => name.trim()))
  }
  return Object.freeze(value)
}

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
    if (key === 'kimiRegion') issues.push({ message: 'kimiRegion 已不再使用：Kimi 只用 API key，不再经官方 Kimi Code CLI 登录；请删掉这一项', path: ['kimiRegion'] })
    else if (!(key in DEFAULTS)) issues.push({ message: '不认识的配置项 ' + key, path: [key] })
  }
  if (raw.stateDir !== undefined) {
    if (typeof raw.stateDir !== 'string') issues.push({ message: 'stateDir 必须是字符串', path: ['stateDir'] })
    else value.stateDir = raw.stateDir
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
        else if (name === 'kimi') issues.push({ message: 'commands.kimi 已不再使用：Kimi 只用 API key，不调用 kimi 命令；请删掉这一项', path: ['commands', name] })
        else if (!(name in DEFAULTS.commands)) issues.push({ message: '不认识的命令名 ' + name, path: ['commands', name] })
        else if (typeof command !== 'string' || command.trim() === '') issues.push({ message: 'commands.' + name + ' 必须是非空字符串', path: ['commands', name] })
        else value.commands[name] = command.trim()
      }
    }
  }
  if (raw.bridge !== undefined) value.bridge = normalizeBridge(raw.bridge, issues)
  return issues.length > 0 ? { issues } : { value }
}

/** cordis 用的 Config：Standard Schema v1，validate 必须同步返回。 */
export const Config = Object.freeze({ '~standard': Object.freeze({ version: 1, vendor: 'forge-subscription', validate: normalizeConfig }) })
