// @ts-check
// bridge/ledger：账本（MB §2.3「账本」，claude-bridge 方案 4.1）。活的原生会话里装着哪些 DSH 消息，按顺序记指纹；头部单独记。
//
// 纯函数：不读写文件、不读时钟、模块里没有可变状态；账本是冻结的值，每次变化都交回一份新的，由调用方（BridgeSession）存着。
//   - 指纹 = MessageId + 规范化内容的哈希。参与哈希的有：角色、文本、工具调用 id/名字/参数、工具结果的 callId/isError/内容、system 文本。
//     推理块不参与（DSH 的推理没有原生签名，种入时也不放，MB §2.3 rebuild 第 5 条）。认不得的块原样参与：宁可多重建，不可漏对。
//   - 裁剪改写的工具结果 id 不变、内容变短，哈希就变了，前缀对不上（事实表 §1.3）。
//   - D6（主人：大工具结果以截断后的样子交给模型、不为此重建）：桥把一个结果按裁剪器的格式交给原生时，用 withDelivered 给这一项
//     再记一个哈希；请求里这一项与原样、交出去的任一相等就算对上。
//   - 最后一项可以是占位：桥刚输出、DSH 还没分配 id 的助手消息（withPlaceholder）。认领条件见 claims。
//   - 头部：开头连续的 system 消息的文字、工具表、模型、档位、本步选到的账号。
import { createHash } from 'node:crypto'

/**
 * DSH 的消息（RequestMessage）里对账用得到的部分。content 是 DSH 的 ContentBlock；助手消息的 source.replayState 是 DSH 交回的
 * 回放信封（ReplayEnvelope），桥写的 response 里有 nonce；工具结果是 role 'tool'，toolCallId 是它答的调用。
 * @typedef {{ type: string, [key: string]: unknown }} Block
 * @typedef {{
 *   id?: string,
 *   role: string,
 *   content: readonly Block[],
 *   toolCallId?: string,
 *   isError?: boolean,
 *   source?: unknown,
 * }} DshMessage
 * @typedef {{ readonly id: string | undefined, readonly hash: string, readonly delivered?: string }} MessageEntry
 *   delivered：D6 预先裁剪时交给原生的那一份的哈希
 * @typedef {{ readonly placeholder: true, readonly nonce: string | null, readonly callIds: readonly string[], readonly textHash: string }} PlaceholderEntry
 * @typedef {MessageEntry | PlaceholderEntry} LedgerEntry
 * @typedef {{
 *   readonly system: string,
 *   readonly tools: string,
 *   readonly model: string,
 *   readonly effort: string | null,
 *   readonly accountId: string,
 * }} Head
 *   system、tools 是哈希；effort 是 DSH 没给档位时的 null
 * @typedef {{ readonly head: Head, readonly entries: readonly LedgerEntry[] }} Ledger
 */

/** 头部的各项，比对时按这个次序报第一项不同的。 */
export const HEAD_KEYS = /** @type {const} */ (['system', 'tools', 'model', 'effort', 'accountId'])

/** 键排好序的 JSON：同样的值总写成同样的字。 @param {unknown} value @returns {string} */
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value !== null && typeof value === 'object') {
    const object = /** @type {Record<string, unknown>} */ (value)
    return '{' + Object.keys(object).sort().filter((key) => object[key] !== undefined)
      .map((key) => JSON.stringify(key) + ':' + canonical(object[key])).join(',') + '}'
  }
  return JSON.stringify(value) ?? 'null'
}

/** @param {unknown} value */
function digest(value) {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

/** 一块参与哈希的样子；推理块不参与（undefined）。 @param {Block} block */
function part(block) {
  if (block.type === 'reasoning') return undefined
  if (block.type === 'text') return ['text', block.text]
  if (block.type === 'tool-call') return ['call', block.id, block.name, block.arguments]
  return ['block', block]
}

/** 指纹里的内容哈希（不含 id）。 @param {DshMessage} message */
export function contentHash(message) {
  const parts = message.content.map(part).filter((p) => p !== undefined)
  const result = message.role === 'tool' ? { callId: message.toolCallId ?? null, isError: message.isError === true } : {}
  return digest({ role: message.role, ...result, parts })
}

/** 文字块拼起来（不含推理）。 @param {DshMessage} message */
export function textOf(message) {
  return message.content.filter((block) => block.type === 'text').map((block) => String(block.text)).join('')
}

/** 助手消息里的工具调用 id，按出现次序。 @param {DshMessage} message @returns {string[]} */
export function callIdsOf(message) {
  return message.content.filter((block) => block.type === 'tool-call').map((block) => String(block.id))
}

/** 桥写进回放信封的 nonce（source.replayState.response.nonce）；replayState 缺失或不是桥写的是 null。 @param {DshMessage} message */
export function nonceOf(message) {
  const source = /** @type {{ replayState?: { response?: { nonce?: unknown } } } | undefined} */ (message.source)
  const nonce = source?.replayState?.response?.nonce
  return typeof nonce === 'string' ? nonce : null
}

/** 文字的哈希（占位认领的退路用）。 @param {string} text */
function textHash(text) {
  return digest(['text', text])
}

/** @param {readonly string[]} a @param {readonly string[]} b */
function sameSet(a, b) {
  const left = new Set(a)
  return left.size === a.length && a.length === b.length && b.every((id) => left.has(id)) && new Set(b).size === b.length
}

/** 一条消息的账本项。 @param {DshMessage} message @returns {MessageEntry} */
export function entryOf(message) {
  return Object.freeze({ id: message.id, hash: contentHash(message) })
}

/** @param {LedgerEntry} entry @returns {entry is PlaceholderEntry} */
export function isPlaceholder(entry) {
  return 'placeholder' in entry
}

/**
 * 占位能不能由这条消息认领（MB §2.3）：
 *   - 消息带 nonce：nonce 相等，并且工具调用 id 集合相等。只比 nonce 不够：停止落在 DSH 拉到 done 之后，DSH 记下的中断消息仍带这个 nonce，
 *     但只含文本和推理、不含工具调用；
 *   - replayState 缺失（没有 nonce）：工具调用 id 集合相等，并且文本哈希相等。
 * @param {PlaceholderEntry} entry @param {DshMessage} message
 */
export function claims(entry, message) {
  if (message.role !== 'assistant') return false
  if (!sameSet(entry.callIds, callIdsOf(message))) return false
  const nonce = nonceOf(message)
  if (nonce !== null) return nonce === entry.nonce
  return textHash(textOf(message)) === entry.textHash
}

/** 账本的一项与请求里同一位置的消息对不对得上（占位按 claims）。 @param {LedgerEntry} entry @param {DshMessage} message */
export function matches(entry, message) {
  if (isPlaceholder(entry)) return claims(entry, message)
  if (entry.id !== message.id) return false
  const hash = contentHash(message)
  return hash === entry.hash || (entry.delivered !== undefined && hash === entry.delivered)
}

/** 同一条 system 消息里几个文字块之间、几条头部 system 之间的分隔（交给原生的 system 提示词就这样拼）。 */
export const SYSTEM_JOIN = '\n\n'

/** 一条消息的非空文字块（不含推理）。 @param {DshMessage} message */
export function nonEmptyTexts(message) {
  return message.content.filter((block) => block.type === 'text' && block.text !== '').map((block) => String(block.text))
}

/** 头部 system 交给原生的样子：每条的非空文字块以空行相隔，各条（空的不算）再以空行相隔。 @param {readonly DshMessage[]} system */
export function systemTextOf(system) {
  return system.map((message) => nonEmptyTexts(message).join(SYSTEM_JOIN)).filter((text) => text !== '').join(SYSTEM_JOIN)
}

/**
 * 头部：开头连续的 system 消息交给原生的文字（systemTextOf：只差在文字怎么分块、而交出去的一样时头部一样，交出去的不一样时头部不一样）、
 * 工具表、模型、档位、账号。
 * @param {{ system: readonly DshMessage[], tools?: readonly unknown[] | undefined, model: string, effort?: string | undefined, accountId: string }} input
 * @returns {Head}
 */
export function headOf(input) {
  return Object.freeze({
    system: digest(['system', systemTextOf(input.system)]),
    tools: digest(['tools', input.tools ?? []]),
    model: input.model,
    effort: input.effort ?? null,
    accountId: input.accountId,
  })
}

/** 头部第一项不同的键；都一样是 null。 @param {Head} a @param {Head} b */
export function headDiff(a, b) {
  return HEAD_KEYS.find((key) => a[key] !== b[key]) ?? null
}

/** 新开原生会话时的账本：头部，加种入的与本回合推入的消息。 @param {Head} head @param {readonly DshMessage[]} messages @returns {Ledger} */
export function openLedger(head, messages) {
  return Object.freeze({ head, entries: Object.freeze(messages.map(entryOf)) })
}

/**
 * 请求的前 |账本| 项对上之后，账本照请求换成真的项（认领了的占位换成那条消息），再接上这一次投递的消息。
 * @param {Ledger} ledger @param {readonly DshMessage[]} prefix 请求里对上的那些项 @param {readonly DshMessage[]} delivered
 * @returns {Ledger}
 */
export function advance(ledger, prefix, delivered) {
  if (prefix.length !== ledger.entries.length) throw new RangeError('前缀与账本长短不同')
  const entries = ledger.entries.map((entry, i) => (isPlaceholder(entry) ? entryOf(/** @type {DshMessage} */ (prefix[i])) : entry))
  return Object.freeze({ head: ledger.head, entries: Object.freeze([...entries, ...delivered.map(entryOf)]) })
}

/**
 * 桥刚输出一条助手消息、DSH 还没分配 id：在账本末尾记一个占位。最后一项已经是占位时替换它（一个 DSH 请求只出一条助手消息）。
 * @param {Ledger} ledger @param {{ nonce: string | null, callIds: readonly string[], text: string }} output
 * @returns {Ledger}
 */
export function withPlaceholder(ledger, output) {
  const placeholder = Object.freeze({
    placeholder: /** @type {const} */ (true),
    nonce: output.nonce,
    callIds: Object.freeze([...output.callIds]),
    textHash: textHash(output.text),
  })
  const last = ledger.entries.at(-1)
  const kept = last !== undefined && isPlaceholder(last) ? ledger.entries.slice(0, -1) : ledger.entries
  return Object.freeze({ head: ledger.head, entries: Object.freeze([...kept, placeholder]) })
}

/**
 * D6 预先裁剪：工具结果 message 交给原生的是 text（裁剪器的格式），给它那一项再记一个哈希；DSH 以后自己裁成同样的样子时照样对得上。
 * 账本里没有这一项（按 MessageId 找）就原样交回。
 * @param {Ledger} ledger @param {DshMessage} message 那条工具结果消息（原样） @param {string} text
 * @returns {Ledger}
 */
export function withDelivered(ledger, message, text) {
  const delivered = contentHash({ ...message, content: [{ type: 'text', text }] })
  const entries = ledger.entries.map((entry) => (!isPlaceholder(entry) && message.id !== undefined && entry.id === message.id
    ? Object.freeze({ id: entry.id, hash: entry.hash, delivered })
    : entry))
  return Object.freeze({ head: ledger.head, entries: Object.freeze(entries) })
}
