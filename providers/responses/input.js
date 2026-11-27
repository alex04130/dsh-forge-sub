// providers/responses/input：DSH 的消息历史 → Responses 的 input 条目（ChatGPT 的写法，chatgpt-native-wire.md 第 3.3、4.3 节）。
//
// 与 Grok 那份（providers/grok/wire.js translateMessages）的差别：
//   - 系统文字不合进一条开头的 system：开头连续的 system（加上一次性的 system 选项）合成第一条 developer 消息，
//     回合中途的 system 增量在原位置变成 developer 消息（合进开头会改写缓存前缀）；空的跳过；
//   - 文字一律写成 input_text / output_text 段（Codex 的写法）；空的用户消息（「继续」按钮）整条不发；
//   - 助手消息按 replayState 里的回放骨架原样排：推理（带密文）、消息、调用依输出顺序，条目 id 按 itemIds 决定带不带；
//   - 缺结果的调用补 Codex 的 "aborted"。
// 不碰网络、不读配置；令牌不经过这里。
import { isObject, nonEmptyString } from './errors.js'
import { replayableReasoning } from './translate.js'

/** Codex 给缺了结果的工具调用补的输出。 */
export const ABORTED_TOOL_OUTPUT = 'aborted'

/**
 * @typedef {import('./translate.js').Block} Block
 * @typedef {{ role: string, content: readonly Block[], toolCallId?: string, source?: any }} DshMessage
 * @typedef {{ name: string, description?: string, parameters?: Record<string, unknown> }} DshTool
 * @typedef {{ type: 'url', url: string } | { type: 'text', text: string }} ResolvedImage
 * @typedef {{
 *   label: string,
 *   makeError: (message: string, code: string) => Error,
 *   model: string,
 *   replay: { version: number, wire: string, accountKey?: string },
 *   itemIds: 'keep' | 'strip',
 *   oneShotSystem?: string,
 *   resolveImage?: (block: Block) => ResolvedImage | undefined,
 * }} InputOptions
 *   model 是这次的线上模型名（推理回放要核对）；replay 是本线路的回放标记；itemIds 决定回放时带不带条目 id
 */

/**
 * DSH 的工具表 → 函数工具（不加 namespace，strict:false，按 DSH 给的顺序：工具表不变才进缓存前缀）。
 * @param {readonly DshTool[] | undefined} tools
 * @returns {Record<string, unknown>[]}
 */
export function functionTools(tools) {
  if (!Array.isArray(tools)) return []
  return tools.map(tool => ({
    type: 'function',
    name: tool.name,
    description: tool.description ?? '',
    parameters: isObject(tool.parameters) ? tool.parameters : { type: 'object', properties: {} },
    strict: false,
  }))
}

/** @param {string} text */
const developerMessage = (text) => ({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] })

/** 工具参数必须是 JSON；模型偶尔给出坏的，回放时换成 "{}"，否则整次请求 400。@param {unknown} text */
function argumentsForReplay(text) {
  if (typeof text !== 'string' || text.trim() === '') return '{}'
  try {
    JSON.parse(text)
    return text
  } catch {
    return '{}'
  }
}

/**
 * @param {Block} block DSH 的图片块
 * @param {InputOptions} options
 */
function imagePart(block, options) {
  const resolved = options.resolveImage?.(block)
  if (resolved?.type === 'url' && nonEmptyString(resolved.url) !== undefined) return { type: 'input_image', image_url: resolved.url, detail: 'auto' }
  if (resolved?.type === 'text') return { type: 'input_text', text: String(resolved.text) }
  if (block.offloaded === true) {
    const name = nonEmptyString(block.attachment?.name) ?? nonEmptyString(block.attachment?.attachmentId) ?? 'image'
    return { type: 'input_text', text: `[image omitted from this request: ${name}]` }
  }
  throw options.makeError(`这条 ${options.label} 路由没有接图片输入，不能发送图片`, 'UNSUPPORTED_CONTENT')
}

/**
 * @param {DshMessage} message @param {InputOptions} options
 * @returns {Record<string, unknown> | undefined} 没有任何内容时是 undefined（整条不发）
 */
function userItem(message, options) {
  /** @type {Record<string, unknown>[]} */
  const parts = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text': if (typeof block.text === 'string' && block.text !== '') parts.push({ type: 'input_text', text: block.text }); break
      case 'image': parts.push(imagePart(block, options)); break
      case 'reasoning': case 'tool-call': break
      // 文件块在 DSH 把请求交给适配器之前就换成了文字；还能到这里说明上游换了做法，宁可报错也不悄悄丢内容。
      default: throw options.makeError(`${options.label} 路由不支持用户消息里的 ${block.type} 内容`, 'UNSUPPORTED_CONTENT')
    }
  }
  return parts.length === 0 ? undefined : { type: 'message', role: 'user', content: parts }
}

/** @param {DshMessage} message @param {InputOptions} options */
function toolOutputItem(message, options) {
  const callId = nonEmptyString(message.toolCallId) ?? nonEmptyString(message.source?.callId)
  if (callId === undefined) throw options.makeError('工具结果缺少 toolCallId', 'UNSUPPORTED_CONTENT')
  /** @type {string[]} */
  const texts = []
  /** @type {Record<string, unknown>[]} */
  const images = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text': texts.push(block.text); break
      case 'image': images.push(imagePart(block, options)); break
      case 'reasoning': case 'tool-call': break
      default: throw options.makeError(`${options.label} 路由不支持工具结果里的 ${block.type} 内容`, 'UNSUPPORTED_CONTENT')
    }
  }
  const text = texts.join('\n')
  // 线上没有出错标记，isError 只能靠工具自己写进文字里。
  return { type: 'function_call_output', call_id: callId, output: images.length === 0 ? text : [{ type: 'input_text', text }, ...images] }
}

/** @param {DshMessage} message @param {string[]} into @param {InputOptions} options */
function collectSystemText(message, into, options) {
  for (const block of message.content) {
    switch (block.type) {
      case 'text': { const text = typeof block.text === 'string' ? block.text.trim() : ''; if (text !== '') into.push(text); break }
      // 不声明 toolUpdate 时每次请求都带完整工具表，工具增减块没有要转发的东西。
      case 'tool-addition': case 'tool-removal': break
      default: throw options.makeError(`${options.label} 路由不支持 ${message.role} 消息里的 ${block.type} 内容`, 'UNSUPPORTED_CONTENT')
    }
  }
}

/** @param {string} role */
const isInstruction = (role) => role === 'system' || role === 'developer'

/**
 * DSH 消息历史 → Responses 的 input 条目（不含开头的 additional_tools，那一条由调用方按工具放置方式加）。
 * @param {readonly DshMessage[]} messages
 * @param {InputOptions} options
 * @returns {Record<string, unknown>[]}
 */
export function translateMessages(messages, options) {
  /** @type {string[]} */
  const head = []
  if (typeof options.oneShotSystem === 'string' && options.oneShotSystem.trim() !== '') head.push(options.oneShotSystem.trim())
  let index = 0
  while (index < messages.length && isInstruction(messages[index].role)) collectSystemText(messages[index++], head, options)
  /** @type {Record<string, unknown>[]} */
  const items = []
  if (head.length > 0) items.push(developerMessage(head.join('\n\n')))
  for (; index < messages.length; index++) {
    const message = messages[index]
    switch (message.role) {
      case 'system': case 'developer': {
        /** @type {string[]} */
        const texts = []
        collectSystemText(message, texts, options)
        if (texts.length > 0) items.push(developerMessage(texts.join('\n\n')))
        break
      }
      case 'user': {
        const item = userItem(message, options)
        if (item !== undefined) items.push(item)
        break
      }
      case 'tool': items.push(toolOutputItem(message, options)); break
      case 'assistant': index = pushAssistant(items, messages, index, options) - 1; break
      default: throw options.makeError(`${options.label} 路由不认识 ${message.role} 角色的消息`, 'UNSUPPORTED_CONTENT')
    }
  }
  return items
}

/**
 * @param {readonly string[]} texts @param {Record<string, unknown>} [extra] 条目 id、phase
 */
const assistantMessage = (texts, extra = {}) => {
  const { id, ...rest } = extra
  return {
    type: 'message',
    ...(id === undefined ? {} : { id }),
    role: 'assistant',
    content: texts.map(text => ({ type: 'output_text', text })),
    ...rest,
  }
}

/** @param {Block} call @param {Record<string, unknown>} [extra] 条目 id */
const functionCall = (call, extra = {}) => ({ type: 'function_call', ...extra, call_id: call.id, name: call.name, arguments: argumentsForReplay(call.arguments) })

/** @param {Record<string, any>} entry @param {boolean} keepIds */
const reasoningInput = (entry, keepIds) => ({
  type: 'reasoning',
  ...(keepIds && nonEmptyString(entry.id) !== undefined ? { id: entry.id } : {}),
  summary: Array.isArray(entry.summary) ? entry.summary.filter(part => isObject(part) && typeof part.text === 'string').map(part => ({ type: 'summary_text', text: part.text })) : [],
  encrypted_content: entry.encrypted_content,
})

/**
 * 一条助手消息怎么回放。replayState 不是本线路的（版本或线路对不上）：文字合成一条消息，调用照 DSH 的顺序，不带任何条目 id、不回放推理。
 * 是本线路的：推理只在模型与账号都对得上、且它那次回答的每个调用都还在 DSH 的内容里时回放（推理绑定在它后面的调用上，换了号能否解密没人验证过）；
 * 文字与骨架里的消息逐条对得上（条数与长度都相同）时按骨架的顺序和条目 id 排，对不上就退回「推理、一条消息、调用」的排法。
 * @param {DshMessage} message @param {Block[]} calls @param {string[]} texts @param {InputOptions} options
 * @returns {Record<string, unknown>[]}
 */
function replayPlan(message, calls, texts, options) {
  const state = message.source?.replayState?.response
  const valid = isObject(state) && state.v === options.replay.version && state.wire === options.replay.wire && Array.isArray(state.items)
  /** @type {Record<string, unknown>[]} */
  const out = []
  if (!valid) {
    if (texts.length > 0) out.push(assistantMessage(texts))
    for (const call of calls) out.push(functionCall(call))
    return out
  }
  const keepIds = options.itemIds === 'keep'
  const present = new Set(calls.map(call => call.id))
  const stored = Array.isArray(state.calls) ? state.calls : []
  const reasoningOk = state.model === options.model
    && (nonEmptyString(state.accountKey) ?? '') === (nonEmptyString(options.replay.accountKey) ?? '')
    && stored.every(id => present.has(id))
  /** @type {Record<string, any>[]} */
  const entries = state.items.filter(isObject)
  const messages = entries.filter(entry => entry.type === 'message')
  const aligned = messages.length === texts.length && messages.every((entry, at) => entry.n === undefined || entry.n === texts[at].length)
  /** @param {Record<string, any>} entry */
  const idOf = (entry) => (keepIds && nonEmptyString(entry.id) !== undefined ? { id: entry.id } : {})
  /** @param {string} callId */
  const callEntry = (callId) => entries.find(entry => entry.type === 'function_call' && entry.call_id === callId)
  if (!aligned) {
    for (const entry of entries) if (entry.type === 'reasoning' && reasoningOk && replayableReasoning(entry)) out.push(reasoningInput(entry, keepIds))
    if (texts.length > 0) out.push(assistantMessage(texts))
    for (const call of calls) {
      const entry = callEntry(call.id)
      out.push(functionCall(call, entry === undefined ? {} : idOf(entry)))
    }
    return out
  }
  const byId = new Map(calls.map(call => [call.id, call]))
  const emitted = new Set()
  let textAt = 0
  for (const entry of entries) {
    if (entry.type === 'reasoning') {
      if (reasoningOk && replayableReasoning(entry)) out.push(reasoningInput(entry, keepIds))
    } else if (entry.type === 'message') {
      const phase = keepIds ? nonEmptyString(entry.phase) : undefined
      out.push(assistantMessage([texts[textAt++]], { ...idOf(entry), ...(phase === undefined ? {} : { phase }) }))
    } else if (entry.type === 'function_call') {
      const call = byId.get(entry.call_id)
      if (call === undefined || emitted.has(call.id)) continue
      emitted.add(call.id)
      out.push(functionCall(call, idOf(entry)))
    }
  }
  for (const call of calls) if (!emitted.has(call.id)) out.push(functionCall(call))
  return out
}

/**
 * 一条助手消息与紧跟着的工具结果：同一 call_id 只留最后一条结果，缺结果的补 "aborted"（缺一个就是 400）。
 * @param {Record<string, unknown>[]} items
 * @param {readonly DshMessage[]} messages
 * @param {number} index
 * @param {InputOptions} options
 * @returns {number} 下一条待处理消息的下标
 */
function pushAssistant(items, messages, index, options) {
  const message = messages[index]
  /** @type {Block[]} */
  const calls = []
  /** @type {string[]} */
  const texts = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text': if (typeof block.text === 'string' && block.text !== '') texts.push(block.text); break
      case 'tool-call': calls.push(block); break
      // 推理只经 replayState 原样回放，DSH 里的推理文字只是给人看的摘要。
      case 'reasoning': break
      default: throw options.makeError(`${options.label} 路由不支持助手消息里的 ${block.type} 内容`, 'UNSUPPORTED_CONTENT')
    }
  }
  for (const item of replayPlan(message, calls, texts, options)) items.push(item)
  let next = index + 1
  if (calls.length === 0) return next
  /** @type {(Record<string, unknown> | undefined)[]} */
  const outputs = []
  /** @type {Map<unknown, number>} */
  const position = new Map()
  while (next < messages.length && messages[next].role === 'tool') {
    const output = toolOutputItem(messages[next], options)
    const earlier = position.get(output.call_id)
    if (earlier !== undefined) outputs[earlier] = undefined
    position.set(output.call_id, outputs.length)
    outputs.push(output)
    next++
  }
  for (const output of outputs) if (output !== undefined) items.push(output)
  for (const call of calls) {
    if (!position.has(call.id)) items.push({ type: 'function_call_output', call_id: call.id, output: ABORTED_TOOL_OUTPUT })
  }
  return next
}
