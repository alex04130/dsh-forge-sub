// providers/runtime/claude-sdk：经官方 Claude Agent SDK 读一个账号的账号信息、模型目录与套餐额度。
//
// 0.3.332 实测（见 poc/FINDINGS.md）：
//   - 不发任何消息，initializationResult() 就给出 account 与 models。
//   - 额度有两条结构化通道，都不发起对话回合、不消耗额度：
//       A. SDK 上标注为实验性的 usage 方法（专给「只要套餐额度」的调用方，可跳过本机会话扫描）；
//       B. 把 /usage 当作一条用户消息发入，回来的合成 assistant 消息带 usage_report。
//     两者的 rate_limits.limits[] 结构相同。先用 A；A 不存在或失败时用 B。
// 额度由 SDK 自带的 Claude Code 二进制自己去取；这里不读、不传任何 token。
// SDK 是可选依赖：没装就如实报「没有安装」。
import { randomUUID } from 'node:crypto'

const CLIENT_APP = 'forge-subscription/0.1.0'
const USAGE_METHOD = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'

/** @param {string} code @param {string} message */
const fail = (code, message) => Object.assign(new Error(message), { code })

/**
 * 子进程环境。继承来的 Claude / Anthropic 变量一律去掉（DSH 可能是从一个 Claude Code 终端里拉起的，
 * 那些变量描述的是别的会话或别的认证方式），只按槽位给出 CLAUDE_CONFIG_DIR。
 * @param {Record<string, string | undefined>} base
 * @param {string | null} configDir 这个槽的登录目录；null 表示沿用缺省目录
 * @param {{ oauthToken?: string }} [auth] 用长期 token 登录的账号：token 只在这里交给官方二进制，别处不出现
 * @returns {Record<string, string>}
 */
export function claudeChildEnv(base, configDir, auth = {}) {
  /** @type {Record<string, string>} */
  const env = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || /^(CLAUDE|ANTHROPIC)/i.test(key)) continue
    env[key] = value
  }
  // 官方文档给 SDK 使用方的自我标识方式：如实写自己是谁。
  env.CLAUDE_AGENT_SDK_CLIENT_APP = CLIENT_APP
  const dir = configDir ?? base.CLAUDE_CONFIG_DIR
  if (typeof dir === 'string' && dir !== '') env.CLAUDE_CONFIG_DIR = dir
  if (typeof auth.oauthToken === 'string' && auth.oauthToken !== '') env.CLAUDE_CODE_OAUTH_TOKEN = auth.oauthToken
  return env
}

/**
 * 账号信息。没登录时抛 QUOTA_AUTH_REQUIRED。
 * @param {any} account initializationResult().account
 * @param {unknown} [subscriptionType] usage 响应里的 subscription_type（如 'team'），有就优先用
 * @returns {{ email?: string, plan?: string }}
 */
export function parseClaudeAccount(account, subscriptionType) {
  const email = typeof account?.email === 'string' && account.email !== '' ? account.email : undefined
  const raw = typeof subscriptionType === 'string' && subscriptionType !== ''
    ? subscriptionType
    : (typeof account?.subscriptionType === 'string' ? account.subscriptionType : '')
  const plan = raw.replace(/^claude\s+/i, '').trim().toLowerCase()
  if (email === undefined && plan === '') {
    // 用长期 token 登录的会话：官方二进制认得这个 token，但它不带账号资料。算已登录，只是没有邮箱和套餐可报。
    if (typeof account?.tokenSource === 'string' && account.tokenSource !== '' && account.tokenSource !== 'none') return {}
    // 用 API key 或第三方后端登录的会话没有订阅账号可言；其余情况就是没登录。
    if (typeof account?.apiKeySource === 'string' && account.apiKeySource !== '' && account.apiKeySource !== 'none') {
      throw fail('QUOTA_UNAVAILABLE', '这个目录用的是 API key，不是订阅登录，没有套餐额度')
    }
    throw fail('QUOTA_AUTH_REQUIRED', 'Claude Code 尚未登录')
  }
  return { ...(email === undefined ? {} : { email }), ...(plan === '' ? {} : { plan }) }
}

/**
 * 模型目录。'default' 一行只是指向当前缺省模型的指针，不算一个模型。
 * @param {any} models initializationResult().models
 * @returns {Array<{ id: string, label: string, resolved?: string }>}
 */
export function parseClaudeModels(models) {
  if (!Array.isArray(models)) throw fail('QUOTA_UPSTREAM_ERROR', 'Claude 的模型列表不是预期的结构')
  const out = []
  for (const model of models) {
    const id = typeof model?.value === 'string' ? model.value : ''
    if (id === '' || id === 'default') continue
    out.push({
      id,
      label: typeof model.displayName === 'string' && model.displayName !== '' ? model.displayName : id,
      ...(typeof model.resolvedModel === 'string' && model.resolvedModel !== '' ? { resolved: model.resolvedModel } : {}),
    })
  }
  return out
}

/** @param {unknown} value */
const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null)

/** limits[] 的一行 → { kind, scope? }。按服务端的 kind 分类，不看显示名。 @param {any} row */
function rowKind(row) {
  if (row.kind === 'session') return { kind: '5h' }
  if (row.kind === 'weekly_all') return { kind: 'weekly' }
  const label = row.scope?.model?.display_name ?? row.scope?.surface?.display_name
  const scope = typeof label === 'string' && label !== '' ? label.toLowerCase() : null
  if (row.kind === 'weekly_scoped' || row.group === 'weekly') {
    // 没有标签的分项周额度：说不出它管谁，就把服务端的 kind 原样放进 scope。
    return { kind: 'weekly', scope: scope ?? String(row.kind) }
  }
  return { kind: 'unknown', scope: scope ?? String(row.kind ?? 'unknown') }
}

/**
 * rate_limits（usage 方法的响应或 /usage 的 usage_report 里的同名字段）→ 额度窗口。
 * 优先用服务端的行 limits[]（百分比 0–100，重置时刻是 ISO 字符串）；
 * 没有行（旧服务端）时退回 five_hour / seven_day / seven_day_opus / seven_day_sonnet / model_scoped。
 * @param {any} rateLimits
 * @returns {Array<{ kind: string, scope?: string, usedPercent: number, resetsAt: string | null, status: null }>}
 */
export function parseClaudeRateLimits(rateLimits) {
  if (rateLimits === null || rateLimits === undefined) throw fail('QUOTA_UNAVAILABLE', '这个登录没有套餐额度可读（不是订阅登录，或登录缺少读取资料的权限）')
  if (typeof rateLimits !== 'object') throw fail('QUOTA_UPSTREAM_ERROR', 'Claude 的额度响应不是预期的结构')
  const windows = []
  const push = (/** @type {{ kind: string, scope?: string }} */ kind, /** @type {unknown} */ percent, /** @type {unknown} */ resetsAt) => {
    const used = finite(percent)
    if (used === null) return
    windows.push({ ...kind, usedPercent: Math.max(0, used), resetsAt: typeof resetsAt === 'string' && resetsAt !== '' ? resetsAt : null, status: null })
  }
  if (Array.isArray(rateLimits.limits)) {
    for (const row of rateLimits.limits) {
      if (row !== null && typeof row === 'object') push(rowKind(row), row.percent, row.resets_at)
    }
  } else {
    push({ kind: '5h' }, rateLimits.five_hour?.utilization, rateLimits.five_hour?.resets_at)
    push({ kind: 'weekly' }, rateLimits.seven_day?.utilization, rateLimits.seven_day?.resets_at)
    push({ kind: 'weekly', scope: 'opus' }, rateLimits.seven_day_opus?.utilization, rateLimits.seven_day_opus?.resets_at)
    push({ kind: 'weekly', scope: 'sonnet' }, rateLimits.seven_day_sonnet?.utilization, rateLimits.seven_day_sonnet?.resets_at)
    for (const row of Array.isArray(rateLimits.model_scoped) ? rateLimits.model_scoped : []) {
      if (typeof row?.display_name === 'string' && row.display_name !== '') push({ kind: 'weekly', scope: row.display_name.toLowerCase() }, row.utilization, row.resets_at)
    }
  }
  if (windows.length === 0) throw fail('QUOTA_UPSTREAM_ERROR', 'Claude 的额度响应里没有可识别的窗口')
  return windows
}

/**
 * 会话流里的 rate_limit_event → 额度窗口（给之后的模型桥用：回合进行时免费拿到的读数）。
 * 实测：事件带 unifiedWindows，一次给出多个窗口；utilization 是 0–1 的小数，resetsAt 是 epoch 秒。
 * 没有 unifiedWindows 时只有事件本身描述的那一个窗口。
 * @param {any} info SDKRateLimitEvent.rate_limit_info
 * @returns {Array<{ kind: string, usedPercent: number | null, resetsAt: number | null, status: string | null }>}
 */
export function parseClaudeRateLimitEvent(info) {
  if (info === null || typeof info !== 'object') return []
  const toWindow = (/** @type {string} */ kind, /** @type {any} */ entry) => {
    const fraction = finite(entry?.utilization)
    return {
      kind,
      usedPercent: fraction === null ? null : Math.max(0, Math.round(fraction * 1000) / 10),
      resetsAt: finite(entry?.resetsAt),
      status: typeof entry?.status === 'string' ? entry.status : null,
    }
  }
  const unified = info.unifiedWindows
  if (unified !== null && typeof unified === 'object') {
    return Object.entries(unified).filter(([, entry]) => entry !== null && typeof entry === 'object').map(([kind, entry]) => toWindow(kind, entry))
  }
  if (typeof info.rateLimitType !== 'string') return []
  return [toWindow(info.rateLimitType, info)]
}

function inputQueue() {
  /** @type {any[]} */
  const items = []
  /** @type {(() => void) | null} */
  let wake = null
  let done = false
  return {
    push(/** @type {any} */ message) { items.push(message); wake?.() },
    end() { done = true; wake?.() },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (items.length > 0) yield items.shift()
        if (done) return
        await new Promise((resolve) => { wake = () => resolve(undefined) })
        wake = null
      }
    },
  }
}

/** 缺省的 SDK 加载方式：动态 import，装没装由调用结果说话。 */
export async function loadClaudeSdk() {
  try {
    return await import('@anthropic-ai/claude-agent-sdk')
  } catch {
    throw fail('QUOTA_UPSTREAM_UNREACHABLE', '没有安装 @anthropic-ai/claude-agent-sdk（在本插件目录里执行 npm install 即可）')
  }
}

/**
 * 起一个不发消息的 SDK 会话，读出账号、模型目录与套餐额度，然后关掉。
 * @param {{
 *   configDir: string | null,
 *   env: Record<string, string | undefined>,
 *   cwd: string,
 *   timeoutMs: number,
 *   executable?: string,
 *   loadSdk?: () => Promise<{ query: Function }>,
 *   want?: { usage?: boolean },
 *   oauthToken?: string,
 * }} options
 * @returns {Promise<{ account: { email?: string, plan?: string }, models: Array<{ id: string, label: string, resolved?: string }>, windows?: any[] }>}
 */
export async function readClaudeSlot(options) {
  const sdk = await (options.loadSdk ?? loadClaudeSdk)()
  const input = inputQueue()
  let timedOut = false
  const q = sdk.query({
    prompt: input,
    options: {
      cwd: options.cwd,
      env: claudeChildEnv(options.env, options.configDir, { oauthToken: options.oauthToken }),
      // 只要账号级的信息：不读任何设置文件，不留会话记录，不带工具与 MCP。
      settingSources: [],
      persistSession: false,
      strictMcpConfig: true,
      mcpServers: {},
      tools: [],
      stderr: () => { /* 可能含本机路径，不外传 */ },
      ...(options.executable === undefined ? {} : { pathToClaudeCodeExecutable: options.executable }),
    },
  })
  // 超时由这里兜底：不指望 SDK 在 close() 之后自己让所有等待结束。
  /** @type {(error: Error) => void} */
  let expire = () => {}
  const deadline = new Promise((_, reject) => { expire = reject })
  deadline.catch(() => { /* 没人在等的时候不算未处理的拒绝 */ })
  const timer = setTimeout(() => {
    timedOut = true
    try { q.close() } catch { /* 已经关了 */ }
    expire(fail('QUOTA_UPSTREAM_UNREACHABLE', 'Claude Code 没有在限定时间内返回'))
  }, options.timeoutMs)
  /** @template T @param {Promise<T>} promise @returns {Promise<T>} */
  const guarded = (promise) => /** @type {Promise<T>} */ (Promise.race([promise, deadline]))
  try {
    const init = await guarded(q.initializationResult())
    const models = parseClaudeModels(init?.models)
    if (options.want?.usage === false) return { account: parseClaudeAccount(init?.account), models }
    // 先确认登录：没登录时不去问额度。
    parseClaudeAccount(init?.account)

    /** @type {any} */
    let usage = null
    if (typeof q[USAGE_METHOD] === 'function') {
      usage = await guarded(Promise.resolve(q[USAGE_METHOD]({ skipBehaviors: true })).catch(() => null))
    }
    if (usage === null) {
      input.push({ type: 'user', message: { role: 'user', content: '/usage' }, parent_tool_use_id: null, uuid: randomUUID() })
      const iterator = q[Symbol.asyncIterator]()
      for (;;) {
        const step = await guarded(iterator.next())
        if (step.done) break
        const message = step.value
        if (message?.type === 'assistant' && message.usage_report !== undefined) usage = message.usage_report
        if (message?.type === 'result') break
      }
      if (usage === null) throw fail('QUOTA_UPSTREAM_ERROR', 'Claude Code 没有给出结构化的用量数据')
    }
    if (usage.rate_limits_available === false) throw fail('QUOTA_UNAVAILABLE', '这个登录没有套餐额度可读（不是订阅登录）')
    return {
      account: parseClaudeAccount(init?.account, usage.subscription_type),
      models,
      windows: parseClaudeRateLimits(usage.rate_limits),
    }
  } catch (/** @type {any} */ error) {
    if (timedOut) throw fail('QUOTA_UPSTREAM_UNREACHABLE', 'Claude Code 没有在限定时间内返回')
    if (typeof error?.code === 'string' && /^QUOTA_/.test(error.code)) throw error
    throw fail('QUOTA_UPSTREAM_ERROR', '经 Claude Agent SDK 读取失败')
  } finally {
    clearTimeout(timer)
    input.end()
    try { q.close() } catch { /* 已经关了 */ }
  }
}
