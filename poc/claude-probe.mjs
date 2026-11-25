#!/usr/bin/env node
// Claude Agent SDK 的探针。只和官方 SDK（以及它自带的 Claude Code 二进制）对话，
// 不读任何凭据文件。结果脱敏后写到 poc/out/。
//
//   node poc/claude-probe.mjs info                      不发消息：账号、模型目录、命令表（不消耗额度）
//   node poc/claude-probe.mjs info --config-dir <目录>  用另一个 CLAUDE_CONFIG_DIR 看隔离是否干净
//   node poc/claude-probe.mjs usage                     把 /usage 当作 prompt 发入
//   node poc/claude-probe.mjs turn [--model haiku]      一条极短的 prompt，观察额度事件
//   node poc/claude-probe.mjs steer [--model haiku]     长驻输入队列 + 回合中途注入
//   node poc/claude-probe.mjs session [--model haiku]   同一长驻会话里连续两个回合
//
// 可选：--exe <claude 可执行文件>（缺省用 SDK 自带的）、--timeout <秒>

import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { query } from '@anthropic-ai/claude-agent-sdk'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = join(HERE, 'out')

function parseArgs(argv) {
  const [mode = 'info', ...rest] = argv
  const flags = {}
  for (let i = 0; i < rest.length; i += 1) {
    const key = rest[i]
    if (!key.startsWith('--')) continue
    const next = rest[i + 1]
    if (next === undefined || next.startsWith('--')) flags[key.slice(2)] = true
    else { flags[key.slice(2)] = next; i += 1 }
  }
  return { mode, flags }
}

/** 子进程环境：去掉本会话带来的 Claude Code 变量，只留普通环境。 */
function childEnv(configDir) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(CLAUDE|ANTHROPIC)/i.test(key)) continue
    env[key] = value
  }
  // 官方文档给 SDK 使用方的自我标识方式；如实写自己是谁。
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'forge-subscription/0.1.0'
  if (configDir) env.CLAUDE_CONFIG_DIR = resolve(configDir)
  return env
}

function maskEmail(value) {
  if (typeof value !== 'string' || !value.includes('@')) return value
  const [local, domain] = value.split('@')
  return `${local.slice(0, 1)}***@${domain}`
}

function maskText(value) {
  if (typeof value !== 'string') return value
  return value.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => maskEmail(m))
}

function maskAccount(account) {
  if (!account || typeof account !== 'object') return account
  const out = { ...account }
  if (out.email) out.email = maskEmail(out.email)
  if (typeof out.organization === 'string') out.organization = `${maskText(out.organization).slice(0, 2)}***（${out.organization.length} 字符）`
  return out
}

/** 递归脱敏：邮箱打码，疑似凭据的字段只留长度。 */
function redact(value, key = '') {
  if (typeof value === 'string') {
    if (/token|secret|password|api_?key$/i.test(key) && value.length > 12) return `<已隐去 ${value.length} 字符>`
    return maskText(value)
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, key))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]))
  }
  return value
}

function inputQueue() {
  const items = []
  let wake = null
  let done = false
  return {
    push(message) { items.push(message); wake?.() },
    end() { done = true; wake?.() },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (items.length > 0) yield items.shift()
        if (done) return
        await new Promise((r) => { wake = r })
        wake = null
      }
    },
  }
}

function userMessage(text, extra = {}) {
  return {
    type: 'user',
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
    uuid: randomUUID(),
    ...extra,
  }
}

function baseOptions(flags, overrides = {}) {
  const stderrLines = []
  const options = {
    cwd: flags.cwd ? resolve(flags.cwd) : process.cwd(),
    env: childEnv(flags['config-dir']),
    settingSources: [],
    persistSession: false,
    strictMcpConfig: true,
    mcpServers: {},
    tools: [],
    systemPrompt: 'You are a connectivity probe. Follow the user instruction literally and reply as briefly as possible.',
    stderr: (line) => { if (stderrLines.length < 40) stderrLines.push(maskText(String(line)).slice(0, 400)) },
    ...overrides,
  }
  if (flags.model) options.model = String(flags.model)
  if (flags.exe) options.pathToClaudeCodeExecutable = resolve(String(flags.exe))
  return { options, stderrLines }
}

function textOf(message) {
  const content = message?.message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => {
    if (block.type === 'text') return block.text
    if (block.type === 'tool_use') return `[tool_use ${block.name} ${JSON.stringify(block.input)}]`
    if (block.type === 'tool_result') return `[tool_result ${typeof block.content === 'string' ? block.content.slice(0, 80) : '…'}]`
    return `[${block.type}]`
  }).join('')
}

/** 把一条 SDK 消息压成一行可读的记录，同时保留值得细看的字段。 */
function summarize(message, startedAt) {
  const base = { t: Date.now() - startedAt, type: message.type }
  if (message.subtype) base.subtype = message.subtype
  switch (message.type) {
    case 'system':
      if (message.subtype === 'init') {
        return {
          ...base,
          model: message.model,
          apiKeySource: message.apiKeySource,
          permissionMode: message.permissionMode,
          tools: message.tools?.length,
          mcp_servers: message.mcp_servers?.length,
          slash_commands: message.slash_commands?.length,
          claude_code_version: message.claude_code_version,
          session_id: message.session_id,
        }
      }
      if (message.subtype === 'local_command_output') return { ...base, content: maskText(message.content) }
      return { ...base, keys: Object.keys(message) }
    case 'assistant':
      return {
        ...base,
        uuid: message.uuid,
        model: message.message?.model,
        stop_reason: message.message?.stop_reason,
        usage: message.message?.usage,
        error: message.error,
        usage_report: message.usage_report,
        text: maskText(textOf(message)).slice(0, 4000),
      }
    case 'user':
      return { ...base, uuid: message.uuid, isSynthetic: message.isSynthetic, isReplay: message.isReplay, priority: message.priority, text: maskText(textOf(message)).slice(0, 400) }
    case 'rate_limit_event':
      return { ...base, rate_limit_info: message.rate_limit_info }
    case 'result':
      return {
        ...base,
        is_error: message.is_error,
        num_turns: message.num_turns,
        duration_ms: message.duration_ms,
        duration_api_ms: message.duration_api_ms,
        stop_reason: message.stop_reason,
        total_cost_usd: message.total_cost_usd,
        usage: message.usage,
        modelUsage: message.modelUsage,
        user_message_uuid: message.user_message_uuid,
        user_message_uuids: message.user_message_uuids,
        queued_turn_count: message.queued_turn_count,
        errors: message.errors,
        result: typeof message.result === 'string' ? maskText(message.result).slice(0, 4000) : undefined,
      }
    case 'command_lifecycle':
      // 类型声明里没有这种消息；只记下来，不依赖它。
      return { ...base, command_uuid: message.command_uuid, state: message.state }
    default:
      return { ...base, keys: Object.keys(message) }
  }
}

async function save(name, data) {
  await mkdir(OUT_DIR, { recursive: true })
  const file = join(OUT_DIR, `${name}.json`)
  await writeFile(file, `${JSON.stringify(redact(data), null, 2)}\n`)
  return file
}

function withTimeout(q, seconds, label) {
  const timer = setTimeout(() => {
    console.error(`[${label}] 超时 ${seconds}s，关闭`)
    try { q.close() } catch {}
  }, seconds * 1000)
  timer.unref?.()
  return () => clearTimeout(timer)
}

// ---------------------------------------------------------------- info

async function runInfo(flags) {
  const input = inputQueue()
  const { options, stderrLines } = baseOptions(flags)
  const q = query({ prompt: input, options })
  const stop = withTimeout(q, Number(flags.timeout ?? 60), 'info')
  const out = { mode: 'info', configDir: flags['config-dir'] ? resolve(flags['config-dir']) : '(缺省)', startedAt: new Date().toISOString() }
  try {
    const init = await q.initializationResult()
    out.account = maskAccount(init.account)
    out.models = init.models
    out.commands = (init.commands ?? []).map((c) => c.name)
    out.output_style = init.output_style
    out.initKeys = Object.keys(init)
    try { out.accountInfo = maskAccount(await q.accountInfo()) } catch (error) { out.accountInfoError = String(error?.message ?? error) }
    try { out.supportedModels = (await q.supportedModels()).length } catch (error) { out.supportedModelsError = String(error?.message ?? error) }
    // 结构化的用量读数：SDK 公开但标注为实验性的方法。只取套餐额度，不扫本机会话记录。
    const usageMethod = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'
    if (typeof q[usageMethod] === 'function') {
      const t0 = Date.now()
      try { out.usage = await q[usageMethod]({ skipBehaviors: true }); out.usageMs = Date.now() - t0 } catch (error) { out.usageError = maskText(String(error?.message ?? error)) }
    } else {
      out.usageError = 'SDK 没有这个方法'
    }
  } catch (error) {
    out.error = maskText(String(error?.message ?? error))
  } finally {
    stop()
    input.end()
    try { q.close() } catch {}
  }
  out.stderr = stderrLines
  return out
}

// ---------------------------------------------------------------- 单条 prompt

async function runSingle(flags, mode, prompt, overrides = {}) {
  const { options, stderrLines } = baseOptions(flags, { maxTurns: 1, ...overrides })
  const startedAt = Date.now()
  const q = query({ prompt, options })
  const stop = withTimeout(q, Number(flags.timeout ?? 120), mode)
  const out = { mode, prompt, model: options.model ?? '(缺省)', startedAt: new Date(startedAt).toISOString(), messages: [] }
  try {
    for await (const message of q) out.messages.push(summarize(message, startedAt))
  } catch (error) {
    out.error = maskText(String(error?.message ?? error))
  } finally {
    stop()
  }
  out.stderr = stderrLines
  return out
}

// ---------------------------------------------------------------- steer

async function runSteer(flags) {
  // 需要回合里有工具调用，才存在「回合中途」这个时刻：只放开 Bash，让它分三步各睡两秒。
  const input = inputQueue()
  const { options, stderrLines } = baseOptions(flags, {
    tools: ['Bash'],
    allowedTools: ['Bash(sleep 2)', 'Bash(sleep:*)', 'Bash(sleep *)'],
    permissionMode: 'default',
    maxTurns: 8,
    systemPrompt: 'You are a probe. Use the Bash tool exactly as instructed, one command per tool call, never batching commands. Keep any text to one short line.',
  })
  const startedAt = Date.now()
  const q = query({ prompt: input, options })
  const stop = withTimeout(q, Number(flags.timeout ?? 180), 'steer')
  const first = userMessage('Run `sleep 2` three times, as three separate Bash tool calls one after another. After the third finishes, reply with the single word DONE.')
  const steer = userMessage('Additional instruction: when you finish, reply with the single word STEERED instead of DONE.', { priority: flags.priority ? String(flags.priority) : 'next' })
  const out = {
    mode: 'steer', model: options.model ?? '(缺省)', startedAt: new Date(startedAt).toISOString(),
    sent: { first: first.uuid, steer: steer.uuid, steerPriority: steer.priority }, messages: [],
  }
  input.push(first)
  let steered = false
  let results = 0
  try {
    for await (const message of q) {
      out.messages.push(summarize(message, startedAt))
      // 第一次看到工具调用就把第二条消息塞进去：此时回合正在进行。
      if (!steered && message.type === 'assistant' && Array.isArray(message.message?.content)
        && message.message.content.some((b) => b.type === 'tool_use')) {
        steered = true
        out.steerSentAtMs = Date.now() - startedAt
        input.push(steer)
      }
      if (message.type === 'result') {
        results += 1
        const absorbed = (message.user_message_uuids ?? []).includes(steer.uuid)
        if (!steered || absorbed || results >= 2) { input.end(); break }
        // 没并进当前回合：它应当另起一个回合，最多再等 30 秒。
        setTimeout(() => input.end(), 30000).unref?.()
      }
    }
  } catch (error) {
    out.error = maskText(String(error?.message ?? error))
  } finally {
    stop()
    input.end()
    try { q.close() } catch {}
  }
  out.results = results
  out.stderr = stderrLines
  return out
}

// ---------------------------------------------------------------- session

/** 同一个长驻会话里连续两个回合：第二回合能否用到第一回合的内容。 */
async function runSession(flags) {
  const input = inputQueue()
  const { options, stderrLines } = baseOptions(flags)
  const startedAt = Date.now()
  const q = query({ prompt: input, options })
  const stop = withTimeout(q, Number(flags.timeout ?? 120), 'session')
  const first = userMessage('Remember the code word PINEAPPLE-42. Reply with just: stored')
  const second = userMessage('What is the code word? Reply with just the code word.')
  const out = { mode: 'session', model: options.model ?? '(缺省)', startedAt: new Date(startedAt).toISOString(), sent: { first: first.uuid, second: second.uuid }, messages: [] }
  input.push(first)
  let results = 0
  try {
    for await (const message of q) {
      out.messages.push(summarize(message, startedAt))
      if (message.type !== 'result') continue
      results += 1
      if (results === 1) input.push(second)
      else { input.end(); break }
    }
  } catch (error) {
    out.error = maskText(String(error?.message ?? error))
  } finally {
    stop()
    input.end()
    try { q.close() } catch {}
  }
  out.stderr = stderrLines
  return out
}

// ---------------------------------------------------------------- main

const { mode, flags } = parseArgs(process.argv.slice(2))
let out
if (mode === 'info') out = await runInfo(flags)
else if (mode === 'usage') out = await runSingle(flags, 'usage', String(flags.prompt ?? '/usage'))
else if (mode === 'turn') out = await runSingle(flags, 'turn', String(flags.prompt ?? 'Reply with the single word: ok'))
else if (mode === 'steer') out = await runSteer(flags)
else if (mode === 'session') out = await runSession(flags)
else { console.error(`未知模式 ${mode}`); process.exit(2) }

const suffix = flags.tag ? `-${flags.tag}` : ''
const file = await save(`claude-${mode}${suffix}`, out)
console.log(JSON.stringify(redact(out), null, 2))
console.error(`\n已写入 ${file}`)
process.exit(0)
