// poc/codex-probe：只读探针——起一个官方的 `codex app-server`，问它账号、额度、模型列表，然后退出。
//
// 不发起任何对话回合，所以不消耗额度；不读、不传任何 token（登录状态由 codex 自己从 CODEX_HOME 里取）。
// 协议按 `codex app-server generate-json-schema` 生成的官方 schema（0.172.0）：
//   stdio 上逐行一条 JSON；请求 { id, method, params? }，没有 jsonrpc 字段；initialize 之后要发一条 initialized 通知。
//
// 用法：node poc/codex-probe.mjs [--codex-home <目录>] [--raw]
//   --codex-home  用另一个账号目录（设置 CODEX_HOME）；缺省用 ~/.codex
//   --raw         打印原始响应（邮箱仍会被掩码）
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const flag = (name) => { const index = args.indexOf(name); return index === -1 ? undefined : args[index + 1] }
const codexHome = flag('--codex-home')
const raw = args.includes('--raw')

const mask = (value) => JSON.parse(JSON.stringify(value, (key, v) => (typeof v === 'string' && /^[^@\s]+@[^@\s]+$/.test(v) ? v.replace(/^(.).*(@.*)$/, '$1***$2') : v)))

const child = spawn('codex', ['app-server'], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, ...(codexHome === undefined ? {} : { CODEX_HOME: codexHome }) },
})
let stderr = ''
child.stderr.on('data', (chunk) => { stderr += chunk })

const pending = new Map()
const notifications = []
createInterface({ input: child.stdout }).on('line', (line) => {
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.id !== undefined && pending.has(message.id)) {
    const { resolve, reject } = pending.get(message.id)
    pending.delete(message.id)
    if (message.error !== undefined) reject(Object.assign(new Error(message.error.message ?? 'rpc error'), { rpc: message.error }))
    else resolve(message.result)
  } else if (message.method !== undefined) {
    notifications.push(message.method)
  }
})

let seq = 0
function request(method, params) {
  const id = ++seq
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' 超时')) }, 30_000)
    pending.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value) }, reject: (error) => { clearTimeout(timer); reject(error) } })
    child.stdin.write(JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) }) + '\n')
  })
}
const notify = (method) => child.stdin.write(JSON.stringify({ method }) + '\n')

async function attempt(label, fn) {
  try {
    return { ok: true, value: await fn() }
  } catch (error) {
    return { ok: false, error: error.message, rpc: error.rpc }
  }
}

const out = {}
try {
  // 如实报出自己是谁，不冒充任何官方客户端。
  out.initialize = await attempt('initialize', () => request('initialize', { clientInfo: { name: 'forge-subscription', title: 'dsh-forge subscription probe', version: '0.1.0' } }))
  notify('initialized')
  out.account = await attempt('account/read', () => request('account/read', { refreshToken: false }))
  out.rateLimits = await attempt('account/rateLimits/read', () => request('account/rateLimits/read'))
  out.models = await attempt('model/list', () => request('model/list', { includeHidden: false }))
} finally {
  child.stdin.end()
  child.kill()
}

if (raw) {
  console.log(JSON.stringify(mask(out), null, 2))
} else {
  const account = out.account.ok ? out.account.value : null
  const limits = out.rateLimits.ok ? out.rateLimits.value : null
  const snapshot = limits?.rateLimits
  const window = (w) => (w ? { usedPercent: w.usedPercent, resetsAt: w.resetsAt ?? null, windowDurationMins: w.windowDurationMins ?? null } : null)
  console.log(JSON.stringify(mask({
    initialize: out.initialize.ok ? { ok: true, keys: Object.keys(out.initialize.value ?? {}) } : out.initialize,
    account: out.account.ok ? { type: account?.account?.type ?? null, email: account?.account?.email ?? null, planType: account?.account?.planType ?? null, requiresOpenaiAuth: account?.requiresOpenaiAuth } : out.account,
    rateLimits: out.rateLimits.ok ? {
      topLevelKeys: Object.keys(limits ?? {}),
      planType: snapshot?.planType ?? null,
      limitId: snapshot?.limitId ?? null,
      primary: window(snapshot?.primary),
      secondary: window(snapshot?.secondary),
      credits: snapshot?.credits ?? null,
      rateLimitReachedType: snapshot?.rateLimitReachedType ?? null,
      byLimitId: limits?.rateLimitsByLimitId ? Object.keys(limits.rateLimitsByLimitId) : null,
      resetCredits: limits?.rateLimitResetCredits ? { availableCount: limits.rateLimitResetCredits.availableCount } : null,
    } : out.rateLimits,
    models: out.models.ok ? {
      count: (out.models.value?.data ?? []).length,
      keys: Object.keys(out.models.value ?? {}),
      sample: (out.models.value?.data ?? []).slice(0, 8).map((model) => ({ id: model.id, model: model.model, displayName: model.displayName, isDefault: model.isDefault, efforts: (model.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort ?? e) })),
    } : out.models,
    notifications: [...new Set(notifications)],
    stderrBytes: stderr.length,
  }), null, 2))
}
