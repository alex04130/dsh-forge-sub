// providers/runtime：三家 runtime 型供应商在第一阶段的形态。
//
// 这一阶段只做「不需要长驻会话」的部分：
//   - agy：额度（agy -p "/usage"）与模型目录（agy models）都由官方 CLI 直接给出，零成本，所以已经是真实数据。
//   - chatgpt：额度与模型目录由官方 codex app-server 的只读接口给出，不发起对话回合，所以也已经是真实数据。
//   - claude：账号信息、模型目录与套餐额度由官方 Agent SDK 给出（不发消息、不发起对话回合），
//     所以也已经是真实数据。额度由 SDK 自带的 Claude Code 二进制自己去取，这里不碰任何 token。
// 真正的 RuntimeProvider（start / prompt / steer / close）在后续阶段实现，契约见 ./types.js。
//
// 每个账号对应一个「槽」（slot）：官方 runtime 的一份独立配置目录，登录状态在其中，由官方工具自己管理。
//   claude  → CLAUDE_CONFIG_DIR         缺省槽 = ~/.claude
//   chatgpt → CODEX_HOME                缺省槽 = ~/.codex
//   agy     → HOME                      缺省槽 = 当前用户的家目录（登录状态在 ~/.gemini 里）
//             agy 的 `--app-data-dir` 只有 `agy acp` 认（1.5.17 实测），顶层的 `agy -p "/usage"` 与 `agy models`
//             只读缺省目录，而 ACP 里 /usage 不是命令；每个账号一个 HOME 才能让登录、会话、额度都读得到。
//   kimi    → KIMI_CODE_HOME            缺省槽 = ~/.kimi-code（官方 Kimi Code CLI；OAuth 账号，实验性）
//   grok    → GROK_HOME                 缺省槽 = ~/.grok（xAI 官方 Grok Build CLI）
// 非缺省槽是一个绝对路径的目录。本模块只看这些目录在不在，从不打开里面的任何文件。
// kimi 与 grok 同时还是 key 型供应商（见 providers/key）：同一家下面可以既有 API key 账号、又有官方登录的账号。
//
// 登录：各家的 login.start 调起官方工具自己的登录流程（见 ./login.js）。
import { execFile } from 'node:child_process'
import { access, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { parseAgyModels, parseAgyUsage } from './agy-usage.js'
import { parseCodexAccount, parseCodexModels, parseCodexRateLimits, withCodexAppServer } from './codex-appserver.js'
import { readClaudeSlot } from './claude-sdk.js'
import { agyEnv, agyLogin, claudeAuthLogin, claudeTokenLogin, codexLogin, grokEnv, grokLogin, kimiEnv, kimiLogin } from './login.js'
import { parseKimiManagedUsage, parseKimiModels, parseKimiUserinfo, withKimiServer } from './kimi-kap.js'
import { parseGrokBilling, parseGrokIdentity, parseGrokModels, withGrokAgent } from './grok-acp.js'
import { openCodexAppServer } from './codex-appserver.js'

export const DEFAULT_SLOT = 'default'
const AGY_DEFAULT_APP_DATA_DIR = 'antigravity-cli'

/** @param {string} path */
async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/**
 * 在 PATH 与 ~/.local/bin 里找可执行文件（DSH 由非登录 shell 拉起时 PATH 里往往没有 ~/.local/bin）。
 * @param {string} command 绝对路径或命令名
 * @param {Record<string, string | undefined>} [env]
 */
export async function findExecutable(command, env = process.env) {
  if (command.includes('/')) return (await exists(command)) ? command : null
  // ~/.local/bin：claude、agy 的缺省安装处；~/.grok/bin：grok 官方安装脚本的缺省安装处。
  const dirs = [...String(env.PATH ?? '').split(delimiter).filter((dir) => dir !== ''), join(homedir(), '.local', 'bin'), join(homedir(), '.grok', 'bin')]
  for (const dir of dirs) {
    const candidate = join(dir, command)
    if (await exists(candidate)) return candidate
  }
  return null
}

/**
 * 跑一次官方 CLI 并取标准输出。失败统一成带 code 的错误；从不把 stderr 原文透给调用方（可能含本机路径）。
 * @param {string} file
 * @param {string[]} args
 * @param {{ timeoutMs: number, cwd?: string, env?: Record<string, string | undefined>, tolerateExit?: boolean }} options
 *   tolerateExit：非零退出时也把 stdout 交回（有的 CLI 用退出码表示「没登录」，说明在 stdout 里）
 * @returns {Promise<string>}
 */
function run(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: options.timeoutMs, maxBuffer: 4 * 1024 * 1024, cwd: options.cwd ?? homedir(), windowsHide: true, ...(options.env === undefined ? {} : { env: options.env }) }, (error, stdout) => {
      if (error === null) return resolve(String(stdout))
      const timedOut = /** @type {any} */ (error).killed === true
      if (!timedOut && options.tolerateExit === true && String(stdout).trim() !== '') return resolve(String(stdout))
      reject(Object.assign(new Error(timedOut ? '官方 CLI 没有在限定时间内返回' : '官方 CLI 以非零状态退出'), {
        code: timedOut ? 'QUOTA_UPSTREAM_UNREACHABLE' : 'QUOTA_UPSTREAM_ERROR',
      }))
    })
  })
}

/**
 * @typedef {{
 *   id: string,
 *   kind: 'runtime',
 *   capabilities: { quota: 'live' | 'unknown', models: boolean, stream: boolean, steer: boolean, resume: boolean },
 *   unavailable?: string,
 *   discoverSlots: () => Promise<string[]>,
 *   loginCommand: (slot: string) => { command: string, env?: Record<string, string>, note: string },
 *   login?: {
 *     experimental?: boolean,
 *     ready?: () => Promise<boolean>,
 *     methods: Array<{ id: string, label: string, needs?: 'terminal' | 'dedicated-dir' }>,
 *     start: (slot: string, method: string, update: (patch: import('./login.js').LoginPatch) => void, extras: { spawnTerminal?: Function }) => Promise<import('./login.js').LoginDriver>,
 *   },
 *   quota?: (slot: string, options: { timeoutMs: number, oauthToken?: string }) => Promise<{ windows: any[], balances?: any, groups?: any[], account?: { email?: string, plan?: string }, resetCredits?: number, models?: Array<{ id: string, label: string, resolved?: string }> }>,
 *   models?: (slot: string, options: { timeoutMs: number }) => Promise<Array<{ id: string, label: string, resolved?: string }>>,
 * }} RuntimeProviderM1
 */

/**
 * @param {{
 *   commands?: { agy?: string, claude?: string, codex?: string, kimi?: string, grok?: string },
 *   env?: Record<string, string | undefined>,
 *   workDir?: string,
 *   kimiRegion?: 'mainland-cn' | 'global',
 *   loadClaudeSdk?: () => Promise<{ query: Function }>,
 * }} [options] workDir：官方 runtime 子进程的工作目录（一个空目录，免得它把别的目录当成项目）
 * @returns {Record<string, RuntimeProviderM1>}
 */
export function createRuntimeProviders(options = {}) {
  const env = options.env ?? process.env
  const home = homedir()
  const commands = { agy: 'agy', claude: 'claude', codex: 'codex', kimi: 'kimi', grok: 'grok', ...(options.commands ?? {}) }
  /** 这家的官方 CLI 装了没有（没装就不提供它的登录方式）。 @param {keyof typeof commands} name */
  const installed = async (name) => (await findExecutable(commands[name], env)) !== null

  /** 非缺省槽用它自己的 CODEX_HOME；缺省槽沿用当前环境。 @param {string} slot */
  const codexEnv = (slot) => (slot === DEFAULT_SLOT ? { ...env } : { ...env, CODEX_HOME: slot })

  /** 读 Claude 的一个槽。SDK 用它自带的 Claude Code 二进制，登录状态在槽目录里（或由长期 token 给出）。 @param {string} slot @param {number} timeoutMs @param {boolean} usage @param {string} [oauthToken] */
  async function readClaude(slot, timeoutMs, usage, oauthToken) {
    return readClaudeSlot({
      configDir: slot === DEFAULT_SLOT ? null : slot,
      env,
      cwd: await workDir(),
      timeoutMs,
      want: { usage },
      ...(oauthToken === undefined ? {} : { oauthToken }),
      ...(options.loadClaudeSdk === undefined ? {} : { loadSdk: options.loadClaudeSdk }),
    })
  }

  /** 官方 runtime 子进程的工作目录：一个空目录。 */
  async function workDir() {
    const cwd = options.workDir ?? home
    if (options.workDir !== undefined) await mkdir(cwd, { recursive: true })
    return cwd
  }

  /** agy 的一个槽对应的环境：非缺省槽换 HOME。 @param {string} slot */
  const agySlotEnv = (slot) => agyEnv(env, slot === DEFAULT_SLOT ? null : slot)

  /** @param {'agy' | 'codex' | 'claude' | 'kimi' | 'grok'} name */
  async function requireBinary(name) {
    const file = await findExecutable(commands[name], env)
    if (file === null) throw Object.assign(new Error('没有找到官方 CLI：' + commands[name]), { code: 'QUOTA_UPSTREAM_UNREACHABLE' })
    return file
  }

  return {
    claude: {
      id: 'claude',
      kind: 'runtime',
      // 账号、模型目录、套餐额度都经官方 Agent SDK 读，不发起对话回合。
      capabilities: { quota: 'live', models: true, stream: false, steer: false, resume: false },
      discoverSlots: async () => ((await exists(env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'))) ? [DEFAULT_SLOT] : []),
      loginCommand: (slot) => (slot === DEFAULT_SLOT
        ? { command: 'claude auth login', note: '在终端里执行；登录由 Claude Code 自己完成并保存。' }
        : { command: 'claude auth login', env: { CLAUDE_CONFIG_DIR: slot }, note: '在终端里带上这个环境变量执行；每个账号用各自的目录。' }),
      login: {
        ready: () => installed('claude'),
        methods: [
          { id: 'oauth', label: '登录' },
          // 长期 token 要一个终端界面，而且每个 token 账号用自己的空目录（免得和目录里已有的登录混在一起）。
          { id: 'token', label: '长期 token', needs: 'terminal' },
        ],
        start: async (slot, method, update, extras) => {
          const command = await requireBinary('claude')
          if (method === 'token') {
            if (typeof extras.spawnTerminal !== 'function') throw Object.assign(new Error('这个 DSH 没有提供终端，长期 token 登录用不了'), { code: 'ACTION_UNSUPPORTED' })
            if (slot === DEFAULT_SLOT) throw Object.assign(new Error('长期 token 只能加成一个单独的账号'), { code: 'BAD_REQUEST' })
            return claudeTokenLogin({ spawnTerminal: /** @type {any} */ (extras.spawnTerminal), command, env, configDir: slot, cwd: await workDir() }, update)
          }
          return claudeAuthLogin({ command, env, configDir: slot === DEFAULT_SLOT ? null : slot, cwd: await workDir() }, update)
        },
      },
      quota: async (slot, { timeoutMs, oauthToken }) => {
        const read = await readClaude(slot, timeoutMs, true, oauthToken)
        return { windows: read.windows ?? [], account: read.account, models: read.models }
      },
      models: async (slot, { timeoutMs }) => (await readClaude(slot, timeoutMs, false)).models,
    },
    chatgpt: {
      id: 'chatgpt',
      kind: 'runtime',
      // 额度与模型目录由官方 app-server 的只读接口给出（account/rateLimits/read、model/list），不发起对话回合。
      capabilities: { quota: 'live', models: true, stream: false, steer: false, resume: false },
      discoverSlots: async () => {
        if ((await findExecutable(commands.codex, env)) === null) return []
        return (await exists(env.CODEX_HOME ?? join(home, '.codex'))) ? [DEFAULT_SLOT] : []
      },
      loginCommand: (slot) => (slot === DEFAULT_SLOT
        ? { command: 'codex login --device-auth', note: '在终端里执行；按提示在浏览器里输入设备码。登录由 Codex 自己完成并保存。' }
        : { command: 'codex login --device-auth', env: { CODEX_HOME: slot }, note: '在终端里带上这个环境变量执行；每个账号用各自的目录。' }),
      login: {
        ready: () => installed('codex'),
        methods: [{ id: 'device', label: '设备码' }, { id: 'browser', label: '浏览器' }],
        start: async (slot, method, update) => {
          const command = await requireBinary('codex')
          return codexLogin({
            method: method === 'browser' ? 'browser' : 'device',
            open: (onNotification, onExit) => openCodexAppServer({ command, env: codexEnv(slot), timeoutMs: 30000, onNotification, onExit }),
          }, update)
        },
      },
      quota: async (slot, { timeoutMs }) => {
        const file = await requireBinary('codex')
        return withCodexAppServer({ command: file, env: codexEnv(slot), timeoutMs }, async (request) => {
          const account = parseCodexAccount(await request('account/read', { refreshToken: false }))
          const limits = parseCodexRateLimits(await request('account/rateLimits/read'))
          return { windows: limits.windows, account: { ...account, ...(limits.plan === undefined ? {} : { plan: limits.plan }) }, ...(limits.resetCredits === undefined ? {} : { resetCredits: limits.resetCredits }) }
        })
      },
      models: async (slot, { timeoutMs }) => {
        const file = await requireBinary('codex')
        return withCodexAppServer({ command: file, env: codexEnv(slot), timeoutMs }, async (request) => parseCodexModels(await request('model/list', { includeHidden: false })))
      },
    },
    agy: {
      id: 'agy',
      kind: 'runtime',
      capabilities: { quota: 'live', models: true, stream: false, steer: false, resume: false },
      discoverSlots: async () => {
        if ((await findExecutable(commands.agy, env)) === null) return []
        return (await exists(join(home, '.gemini', AGY_DEFAULT_APP_DATA_DIR))) ? [DEFAULT_SLOT] : []
      },
      loginCommand: (slot) => (slot === DEFAULT_SLOT
        ? { command: 'agy acp --login', note: '在终端里执行；用 Google 账号登录，把授权码贴回终端。' }
        : { command: 'agy acp --login', env: { HOME: slot }, note: '在终端里带上这个环境变量执行；每个账号用各自的 HOME。' }),
      login: {
        ready: () => installed('agy'),
        methods: [{ id: 'oauth', label: '登录' }],
        start: async (slot, _method, update) => agyLogin({ command: await requireBinary('agy'), env, home: slot === DEFAULT_SLOT ? null : slot }, update),
      },
      quota: async (slot, { timeoutMs }) => {
        const file = await requireBinary('agy')
        // 没登录时 agy 以非零状态退出，并在 stdout 的 JSON 里说明原因。
        const stdout = await run(file, ['-p', '/usage', '--output-format', 'json'], { timeoutMs, env: agySlotEnv(slot), tolerateExit: true })
        let payload
        try {
          payload = JSON.parse(stdout)
        } catch {
          throw Object.assign(new Error('agy /usage 的输出不是 JSON（可能尚未登录）'), { code: 'QUOTA_AUTH_REQUIRED' })
        }
        if (payload?.status === 'ERROR' && /authenticat/i.test(String(payload.error ?? ''))) {
          throw Object.assign(new Error('Antigravity 尚未登录'), { code: 'QUOTA_AUTH_REQUIRED' })
        }
        return parseAgyUsage(payload)
      },
      models: async (slot, { timeoutMs }) => {
        const file = await requireBinary('agy')
        return parseAgyModels(await run(file, ['models'], { timeoutMs, env: agySlotEnv(slot) }))
      },
    },
    kimi: {
      id: 'kimi',
      kind: 'runtime',
      // OAuth 账号的套餐与额度经官方 CLI 自带的本机接口读（kimi web --json）。API key 账号走 providers/key。
      capabilities: { quota: 'live', models: true, stream: false, steer: false, resume: false },
      discoverSlots: async () => {
        if (!(await installed('kimi'))) return []
        return (await exists(env.KIMI_CODE_HOME ?? join(home, '.kimi-code', 'credentials'))) ? [DEFAULT_SLOT] : []
      },
      loginCommand: (slot) => (slot === DEFAULT_SLOT
        ? { command: 'kimi login', note: '在终端里执行；在浏览器里确认设备码。' }
        : { command: 'kimi login', env: { KIMI_CODE_HOME: slot }, note: '在终端里带上这个环境变量执行；每个账号用各自的目录。' }),
      login: {
        // Kimi 正规的接入方式是 API key；官方 CLI 的 OAuth 登录在这里算实验性的。
        experimental: true,
        ready: () => installed('kimi'),
        methods: [{ id: 'device', label: 'OAuth（实验性）' }],
        start: async (slot, _method, update) => kimiLogin({ command: await requireBinary('kimi'), env, home: slot === DEFAULT_SLOT ? null : slot, region: options.kimiRegion ?? 'mainland-cn' }, update),
      },
      quota: async (slot, { timeoutMs }) => {
        const command = await requireBinary('kimi')
        return withKimiServer({ command, env: kimiEnv(env, slot === DEFAULT_SLOT ? null : slot), timeoutMs }, async (call) => {
          const usage = parseKimiManagedUsage(await call('GET', '/oauth/usage'))
          // 套餐名与模型目录是顺带的：读不到不影响额度。
          const info = await call('GET', '/oauth/userinfo').then(parseKimiUserinfo, () => ({}))
          const models = await call('GET', '/models').then(parseKimiModels, () => undefined)
          return { windows: usage.windows, ...(usage.balances === undefined ? {} : { balances: usage.balances }), account: { ...(info.email === undefined ? {} : { email: info.email }), ...(info.plan === undefined ? {} : { plan: info.plan }) }, ...(models === undefined || models.length === 0 ? {} : { models }) }
        })
      },
      models: async (slot, { timeoutMs }) => {
        const command = await requireBinary('kimi')
        return withKimiServer({ command, env: kimiEnv(env, slot === DEFAULT_SLOT ? null : slot), timeoutMs }, async (call) => parseKimiModels(await call('GET', '/models')))
      },
    },
    grok: {
      id: 'grok',
      kind: 'runtime',
      // 身份、套餐与用量经官方 CLI 的 ACP 服务读（grok agent stdio）。
      capabilities: { quota: 'live', models: true, stream: false, steer: false, resume: false },
      discoverSlots: async () => {
        if (!(await installed('grok'))) return []
        return (await exists(join(env.GROK_HOME ?? join(home, '.grok'), 'auth.json'))) ? [DEFAULT_SLOT] : []
      },
      loginCommand: (slot) => (slot === DEFAULT_SLOT
        ? { command: 'grok login --device-auth', note: '在终端里执行；在浏览器里确认设备码。' }
        : { command: 'grok login --device-auth', env: { GROK_HOME: slot }, note: '在终端里带上这个环境变量执行；每个账号用各自的目录。' }),
      login: {
        ready: () => installed('grok'),
        methods: [{ id: 'device', label: '登录' }],
        start: async (slot, _method, update) => grokLogin({ command: await requireBinary('grok'), env, home: slot === DEFAULT_SLOT ? null : slot }, update),
      },
      quota: async (slot, { timeoutMs }) => {
        const command = await requireBinary('grok')
        return withGrokAgent({ command, env: grokEnv(env, slot === DEFAULT_SLOT ? null : slot), timeoutMs }, async (request) => {
          const billing = parseGrokBilling(await request('_x.ai/billing', {}))
          const identity = await request('_x.ai/auth/info', {}).then(parseGrokIdentity, () => ({}))
          const models = await request('_x.ai/models/list', {}).then(parseGrokModels, () => undefined)
          return { windows: billing.windows, ...(billing.balances === undefined ? {} : { balances: billing.balances }), account: { ...identity, ...(billing.plan === undefined ? {} : { plan: billing.plan }) }, ...(models === undefined || models.length === 0 ? {} : { models }) }
        })
      },
      models: async (slot, { timeoutMs }) => {
        const command = await requireBinary('grok')
        return withGrokAgent({ command, env: grokEnv(env, slot === DEFAULT_SLOT ? null : slot), timeoutMs }, async (request) => parseGrokModels(await request('_x.ai/models/list', {})))
      },
    },
  }
}
