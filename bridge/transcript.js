// @ts-check
// DSH 消息 → 中立的种子与一次性调用的文字（MB §2.3「请求的拆法」「rebuild 的做法」「continue 和 new-turn 怎么投递」、§2.6、§3.1「种入」；
// claude-bridge 方案 4.1）。中立：不按家分支，各家驱动再把 SeedItem 写成自己的原生格式（Claude 的是 bridge/drivers/claude-rows.js）。
//   - 不带内容的两类消息删掉：内容为空的 user（「继续」按钮发 content: []），没有任何非空文字的 system。指纹与种子里都不出现。
//   - 中途的 system（有非空文字的）转成 user 角色的一条文字，开头加固定标记 [system]（这个转写写进 describe）。developer 照 system：有非空文字的
//     同样转写，只带工具增减块的删掉（与 bridge/reconcile.js 的拆法一致，常驻路径与一次性路径一样；B11 定）。
//   - 推理块一律不种（DSH 的推理没有原生签名）；工具增减块不转（每次请求都带完整工具表，表变了就重建）。
//   - 图片：这条路由只收文字（目录的 inputModalities 是 ['text']）。已卸载的图片写成占位文字，别的图片与文件块以 UNSUPPORTED_CONTENT 拒绝，
//     不悄悄丢内容；认不出的块同样拒绝。
//   - 一次性调用（purpose 不为空或没有 sessionId，MB §2.6）：system = options.system 加开头连续的 system 消息；历史按固定格式写成一段文字：
//     每条标角色，工具调用写 id、名字和参数，工具结果写 id、是否出错和内容；顶格的只有标记行，正文每行缩进两格。
// 本文件不发网络、不读配置、不写日志。
import { BridgeError, DSH_CODES } from './failures.js'

/** @import { Item, SeedItem } from '../types/runtime-driver.js' */
/**
 * @typedef {{ type: string, [key: string]: any }} Block  DSH 的 ContentBlock
 * @typedef {{ role: string, content: readonly Block[], toolCallId?: string, isError?: boolean, source?: any }} DshMessage
 */

/** 中途 system 转成 user 文字时开头的标记。 */
export const SYSTEM_MARK = '[system]'

/** @param {string} role */
const isSystemRole = (role) => role === 'system' || role === 'developer'

/** 一条 system 消息里的非空文字（去掉首尾空白）；工具增减块跳过，别的块拒绝。 @param {DshMessage} message */
function systemTexts(message) {
  /** @type {string[]} */
  const texts = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text': { const text = String(block.text ?? '').trim(); if (text !== '') texts.push(text); break }
      case 'tool-addition': case 'tool-removal': break
      default: throw new BridgeError(message.role + ' 消息里的 ' + block.type + ' 内容这条路由不支持', DSH_CODES.UNSUPPORTED_CONTENT)
    }
  }
  return texts
}

/**
 * 这条消息不带内容、可以删掉：内容为空的 user；没有任何非空文字的 system / developer。
 * @param {DshMessage} message
 */
export function isEmptyMessage(message) {
  if (message.role === 'user') return message.content.length === 0
  if (isSystemRole(message.role)) return systemTexts(message).length === 0
  return false
}

/**
 * 这条 system / developer / user 推给原生时没有内容：system 一类没有去掉首尾空白之后还有字的文字块（同 systemTexts）；user 只有空文字块与推理块
 * （content 为空也是）。对账（reconcile.js）照它删掉消息，所以对账当作输入的，toItems 都推得出东西。不抛错（不支持的块留给 toItems 报）。
 * @param {DshMessage} message
 */
export function isEmptyInput(message) {
  if (isSystemRole(message.role)) return !message.content.some((block) => block.type === 'text' && String(block.text ?? '').trim() !== '')
  if (message.role === 'user') return message.content.every((block) => block.type === 'reasoning' || (block.type === 'text' && String(block.text ?? '') === ''))
  return false
}

/** 图片与文件块：已卸载的图片写成占位文字，别的拒绝。 @param {Block} block @param {string} where */
function placeholder(block, where) {
  if (block.type === 'image' && block.offloaded === true) {
    const name = typeof block.attachment?.name === 'string' && block.attachment.name !== '' ? block.attachment.name : 'image'
    return '[image omitted from this request: ' + name + ']'
  }
  throw new BridgeError(where + '里的 ' + block.type + ' 内容这条路由不支持（只收文字）', DSH_CODES.UNSUPPORTED_CONTENT)
}

/** user 或 tool 消息里的文字段（推理块跳过）。 @param {DshMessage} message @param {string} where */
function plainTexts(message, where) {
  /** @type {string[]} */
  const texts = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text': texts.push(String(block.text ?? '')); break
      case 'reasoning': break
      case 'image': case 'file': texts.push(placeholder(block, where)); break
      default: throw new BridgeError(where + '里的 ' + block.type + ' 内容这条路由不支持', DSH_CODES.UNSUPPORTED_CONTENT)
    }
  }
  return texts
}

/**
 * 一条 system / user 消息 → 推给原生的输入段（rebuild 的尾巴 T、continue 与 new-turn 投递的 system/user）。
 * system 合成一段、开头加 [system]；空消息回空数组。
 * @param {DshMessage} message
 * @returns {Item[]}
 */
export function toItems(message) {
  if (isSystemRole(message.role)) {
    const texts = systemTexts(message)
    return texts.length === 0 ? [] : [{ type: 'text', text: SYSTEM_MARK + '\n' + texts.join('\n\n') }]
  }
  if (message.role === 'user') return plainTexts(message, 'user 消息').map((text) => ({ type: 'text', text }))
  throw new BridgeError(message.role + ' 消息不能作为输入推给原生', DSH_CODES.UNKNOWN)
}

/** 工具调用的参数：DSH 存的是模型给的 JSON 原文，解得开就用解出来的值，解不开留原文。 @param {unknown} raw */
function parseArguments(raw) {
  if (typeof raw !== 'string') return raw ?? {}
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/** 工具结果消息的调用 id。 @param {DshMessage} message */
function resultCallId(message) {
  const id = typeof message.toolCallId === 'string' && message.toolCallId !== '' ? message.toolCallId : message.source?.callId
  if (typeof id !== 'string' || id === '') throw new BridgeError('工具结果缺少 toolCallId', DSH_CODES.UNSUPPORTED_CONTENT)
  return id
}

/**
 * DSH 消息（头部 system 之后的 S）→ 中立的种子。空消息删掉；中途 system 成 [system] 开头的 user；助手消息先是它的文字（几个文字块用换行接起来，
 * 没有就不出），再是它的每个调用；每个工具结果各一项，isError 原样。
 * @param {readonly DshMessage[]} messages
 * @returns {SeedItem[]}
 */
export function toSeed(messages) {
  /** @type {SeedItem[]} */
  const seed = []
  for (const message of messages) {
    if (isEmptyMessage(message)) continue
    switch (message.role) {
      case 'system': case 'developer': case 'user': {
        const content = toItems(message)
        if (content.length > 0) seed.push({ kind: 'user', content })
        break
      }
      case 'assistant': {
        /** @type {string[]} */
        const texts = []
        /** @type {SeedItem[]} */
        const calls = []
        for (const block of message.content) {
          switch (block.type) {
            case 'text': if (block.text !== '') texts.push(String(block.text)); break
            case 'reasoning': break
            case 'tool-call': {
              if (typeof block.id !== 'string' || block.id === '') throw new BridgeError('工具调用缺少 id', DSH_CODES.UNSUPPORTED_CONTENT)
              calls.push({ kind: 'tool-call', callId: block.id, name: String(block.name ?? ''), args: parseArguments(block.arguments) })
              break
            }
            default: throw new BridgeError('助手消息里的 ' + block.type + ' 内容这条路由不支持', DSH_CODES.UNSUPPORTED_CONTENT)
          }
        }
        if (texts.length > 0) seed.push({ kind: 'assistant', text: texts.join('\n') })
        seed.push(...calls)
        break
      }
      case 'tool':
        seed.push({ kind: 'tool-result', callId: resultCallId(message), text: plainTexts(message, '工具结果').join('\n'), isError: message.isError === true })
        break
      default: throw new BridgeError('不认识 ' + message.role + ' 角色的消息', DSH_CODES.UNSUPPORTED_CONTENT)
    }
  }
  return seed
}

/** @param {unknown} args */
const argsText = (args) => (typeof args === 'string' ? args : JSON.stringify(args))

/** 一次性 prompt 里正文每一行前加的缩进。 */
const BODY_INDENT = '  '

/** 正文：每个非空行前加 BODY_INDENT（\r\n、\r 都当换行，写成 \n）。 @param {string} text */
const indentBody = (text) => text.split(/\r\n|\r|\n/).map((line) => (line === '' ? line : BODY_INDENT + line)).join('\n')

/** 标记行：第一行顶格；标记行里带进来的文字（调用的名字、参数、id）有换行时，换行之后的照正文缩进。 @param {string} line */
const markerLine = (line) => {
  const [first, ...rest] = line.split(/\r\n|\r|\n/)
  return rest.length === 0 ? first : first + '\n' + indentBody(rest.join('\n'))
}

/**
 * 一次性调用（MB §2.6）：system 与一段文字的 prompt。system = options.system 加开头连续的 system 消息（非空文字，空行隔开）；
 * 其余消息按固定格式写成文字，消息之间空一行：
 *   [user] / [assistant] / [system] 一行，下面是文字；助手的调用各一行「[tool call <id>] <名字> <参数 JSON>」；
 *   工具结果「[tool result <id>]」或「[tool result <id>] (error)」一行，下面是内容。
 * 顶格的只有这些标记行：正文（消息的文字、工具结果的内容）每个非空行前加两个空格，所以工具结果、网页或 user 文字里写的「[user]」一行
 * 读不成另一条消息。
 * @param {{ system?: string, messages: readonly DshMessage[] }} request
 * @returns {{ system: string, prompt: string }}
 */
export function oneShot(request) {
  const messages = request.messages
  /** @type {string[]} */
  const system = []
  if (typeof request.system === 'string' && request.system.trim() !== '') system.push(request.system.trim())
  let start = 0
  while (start < messages.length && isSystemRole(messages[start].role)) system.push(...systemTexts(messages[start++]))
  /** @type {string[]} */
  const parts = []
  /** 最后一段出自哪条消息（调用只接在同一条助手消息的段后面）。 @type {DshMessage | null} */
  let lastFrom = null
  for (const message of messages.slice(start)) {
    if (isEmptyMessage(message)) continue
    if (isSystemRole(message.role) || message.role === 'user') {
      // user 自己写的「[system]」「[user]」在缩进的正文里，不会被当成标记。
      parts.push(message.role === 'user' ? '[user]\n' + indentBody(toItems(message).map((part) => part.text).join('\n')) : SYSTEM_MARK + '\n' + indentBody(systemTexts(message).join('\n\n')))
      continue
    }
    for (const item of toSeed([message])) {
      if (item.kind === 'assistant') parts.push('[assistant]\n' + indentBody(item.text))
      else if (item.kind === 'tool-call') {
        const line = markerLine('[tool call ' + item.callId + '] ' + item.name + ' ' + argsText(item.args))
        const last = parts.length - 1
        // 同一条助手消息的调用接在它的文字下面；没有文字的助手消息自己起一段。
        if (last >= 0 && lastFrom === message) parts[last] += '\n' + line
        else parts.push('[assistant]\n' + line)
      } else if (item.kind === 'tool-result') parts.push(markerLine('[tool result ' + item.callId + ']' + (item.isError ? ' (error)' : '')) + '\n' + indentBody(item.text))
      lastFrom = message
    }
  }
  return { system: system.join('\n\n'), prompt: parts.join('\n\n') }
}
