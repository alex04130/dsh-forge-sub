// @ts-check
// bridge/reconcile：对账（MB §2.3「对账：只有三种计划」，claude-bridge 方案 4.1）。reconcile(账本, 状态, 请求) → 计划，纯函数：
// 不读写文件、不读时钟、不碰原生；计划里带着执行之后的账本，由调用方存。本路由只有 Claude，MB 里 ChatGPT 的例外（挂起时不插话）不在这里。
//
// 请求的拆法：
//   头部 = 开头连续的 role 'system' 消息、工具表、模型、档位、本步选到的账号；
//   M = 头部之后的全部消息，删掉两类：内容为空的 user（「继续」按钮发 content: []）；没有任何非空文本块的 system 或 developer（摘要之后
//       中途的空 system；只带工具增减块的 developer——它的效果在头部的工具表里，工具表变了按规则 2 重建）。删掉的指纹和种子里都不出现。
//   developer 照 system（B11 定的一条规矩，与 bridge/transcript.js 一致，常驻路径与一次性路径都一样）：DSH 的 developer 是会话中途的增量
//   （今天只有工具增减，DSH 自己的适配器把其中的文字当一次 system 更新发出去），所以有非空文字的 developer 和中途的 system 一样，是一条输入，
//   转成 [system] 开头的 user 文字；只有工具增减块的删掉。
// 规则：
//   1. 状态 none 或 dead → rebuild；
//   2. 头部任何一项和活会话不同 → rebuild；
//   3. M 的前 |账本| 项与账本逐项比较，占位按 ledger.js 的 claims 认领；有一项对不上 → rebuild；
//   4. 余下 R = M[|账本|:]：suspended 且 R = 挂起集合 P 里每个调用恰好一个结果（顺序不限）、后面零或多条 system/user → continue；
//      idle 且 R 是一条或多条 system/user → new-turn；其余（R 为空即 DSH 重发同一请求、R 里有助手消息、结果缺或多、streaming）→ rebuild。
// rebuild：streaming、suspended 的先中断再关，idle 的关掉；M 末尾连续的 system/user 是尾巴 T，其余是种子 S；
//   T 不空 → 以 T 起头；T 空、S 以工具结果结尾 → C-resume；其它（以助手消息结尾，DSH 不会发这种请求）→ UNKNOWN，消息写明。
// continue、new-turn 投递 R 里的 system/user 时，中途的 system（与 developer）转成一条 user 文字，开头加固定标记 [system]（inputItems）。
import { advance, headDiff, headOf, matches, openLedger } from './ledger.js'

/**
 * @typedef {import('./ledger.js').DshMessage} DshMessage
 * @typedef {import('./ledger.js').Ledger} Ledger
 * @typedef {import('./ledger.js').Head} Head
 * @typedef {import('../types/runtime-driver.js').Item} Item
 * @typedef {{ kind: 'none' | 'streaming' | 'idle' | 'dead' } | { kind: 'suspended', pending: readonly string[] }} BridgeState
 *   MB §2.2；pending 是挂着的原生调用集合 P
 * @typedef {{
 *   messages: readonly DshMessage[],
 *   tools?: readonly unknown[] | undefined,
 *   model: string,
 *   effort?: string | undefined,
 *   accountId: string,
 * }} BridgeRequest
 *   DSH 的请求（messages、tools、model、reasoningEffort），加本步从号池选到的账号
 * @typedef {'no-session' | 'head:system' | 'head:tools' | 'head:model' | 'head:effort' | 'head:accountId'
 *   | 'prefix' | 'resend' | 'assistant' | 'results' | 'streaming' | 'not-input'} RebuildReason
 *   no-session：规则 1；head:*：规则 2 第一项不同的；prefix：规则 3；其余是规则 4 的「其余一律」：resend R 为空，assistant R 里有助手消息，
 *   results 挂起时结果对不上或结果后面还有别的，streaming 流还挂着，not-input idle 时 R 里有 system/user 以外的
 * @typedef {'none' | 'close' | 'interrupt-close'} Teardown
 * @typedef {{
 *   kind: 'rebuild', reason: RebuildReason, teardown: Teardown, head: Head, system: string,
 *   seed: DshMessage[], tail: DshMessage[], start: 'prompt' | 'resume', ledger: Ledger,
 * } | {
 *   kind: 'rebuild', reason: RebuildReason, teardown: Teardown, head: Head, system: string,
 *   seed: DshMessage[], tail: DshMessage[], start: 'unknown', failure: { code: 'UNKNOWN', message: string }, ledger: null,
 * }} RebuildPlan
 *   system：头部 system 的文字；start prompt 以 tail 起头，resume 是 C-resume；ledger 是新会话种入 S、推入 T 之后的账本
 * @typedef {{ kind: 'continue', results: DshMessage[], inputs: DshMessage[], ledger: Ledger }} ContinuePlan
 *   results：答挂起调用的结果（请求里的次序）；inputs：结果后面的 system/user，先于结果投递
 * @typedef {{ kind: 'new-turn', inputs: DshMessage[], ledger: Ledger }} NewTurnPlan
 * @typedef {RebuildPlan | ContinuePlan | NewTurnPlan} Plan
 */

/** 中途的 system 转成 user 文字时开头的固定标记（写进 describe）。 */
export const SYSTEM_MARK = '[system]'

/** 同一条 system 消息里几个文字块之间、几条头部 system 之间的分隔。 */
const SYSTEM_JOIN = '\n\n'

/** @param {DshMessage} message */
function nonEmptyTexts(message) {
  return message.content.filter((block) => block.type === 'text' && block.text !== '').map((block) => String(block.text))
}

/** system 一类：中途的 system 与 developer（developer 照 system，见文件开头）。 @param {DshMessage} message */
const isSystemLike = (message) => message.role === 'system' || message.role === 'developer'

/** 拆请求时删掉的消息：空 user、没有非空文本的 system 或 developer（只带工具增减块的 developer 就是这种）。 @param {DshMessage} message */
function dropped(message) {
  if (isSystemLike(message)) return nonEmptyTexts(message).length === 0
  if (message.role === 'user') return message.content.every((block) => block.type === 'text' && block.text === '')
  return false
}

/** @param {DshMessage} message */
const isInput = (message) => isSystemLike(message) || message.role === 'user'

/**
 * 拆请求：头部（ledger.js 的 Head）、头部 system 的文字、M。
 * @param {BridgeRequest} request
 */
export function splitRequest(request) {
  let n = 0
  while (n < request.messages.length && request.messages[n]?.role === 'system') n++
  const system = request.messages.slice(0, n)
  return {
    head: headOf({ system, tools: request.tools, model: request.model, effort: request.effort, accountId: request.accountId }),
    system: system.map((message) => nonEmptyTexts(message).join(SYSTEM_JOIN)).filter((text) => text !== '').join(SYSTEM_JOIN),
    body: request.messages.slice(n).filter((message) => !dropped(message)),
  }
}

/**
 * continue、new-turn 时推给原生的一条输入：user 的非空文字块；system 与 developer 转成一条 user 文字，开头加 [system]。
 * @param {DshMessage} message @returns {Item[]}
 */
export function inputItems(message) {
  if (isSystemLike(message)) return [{ type: 'text', text: SYSTEM_MARK + '\n' + nonEmptyTexts(message).join(SYSTEM_JOIN) }]
  if (message.role === 'user') return nonEmptyTexts(message).map((text) => ({ type: /** @type {const} */ ('text'), text }))
  throw new TypeError('只有 system、developer、user 消息能作为输入推给原生：' + message.role)
}

/** @param {readonly string[]} pending @param {readonly DshMessage[]} results */
function answersAll(pending, results) {
  const want = new Set(pending)
  const seen = new Set()
  for (const result of results) {
    const id = result.toolCallId
    if (id === undefined || !want.has(id) || seen.has(id)) return false
    seen.add(id)
  }
  return seen.size === want.size
}

/**
 * 对账：按 MB §2.3 的四条规则给出三种计划之一。
 * @param {Ledger | null} ledger 活会话的账本；没有活会话是 null
 * @param {BridgeState} state
 * @param {BridgeRequest} request
 * @returns {Plan}
 */
export function reconcile(ledger, state, request) {
  const { head, system, body } = splitRequest(request)

  /** @param {RebuildReason} reason @returns {RebuildPlan} */
  const rebuild = (reason) => {
    /** @type {Teardown} */
    const teardown = state.kind === 'streaming' || state.kind === 'suspended' ? 'interrupt-close' : state.kind === 'idle' ? 'close' : 'none'
    let cut = body.length
    while (cut > 0 && isInput(/** @type {DshMessage} */ (body[cut - 1]))) cut--
    const seed = body.slice(0, cut)
    const tail = body.slice(cut)
    const common = { kind: /** @type {const} */ ('rebuild'), reason, teardown, head, system, seed, tail }
    if (tail.length > 0) return { ...common, start: 'prompt', ledger: openLedger(head, body) }
    if (seed.at(-1)?.role === 'tool') return { ...common, start: 'resume', ledger: openLedger(head, body) }
    const message = seed.length === 0
      ? '请求在头部之后没有任何消息，桥不知道从哪里开始生成'
      : '请求以助手消息结尾，后面没有工具结果也没有用户消息，桥不知道从哪里接着生成'
    return { ...common, start: 'unknown', failure: { code: 'UNKNOWN', message }, ledger: null }
  }

  // 规则 1
  if (ledger === null || state.kind === 'none' || state.kind === 'dead') return rebuild('no-session')
  // 规则 2
  const diff = headDiff(ledger.head, head)
  if (diff !== null) return rebuild(/** @type {RebuildReason} */ ('head:' + diff))
  // 规则 3
  const n = ledger.entries.length
  if (body.length < n) return rebuild('prefix')
  for (let i = 0; i < n; i++) {
    if (!matches(/** @type {import('./ledger.js').LedgerEntry} */ (ledger.entries[i]), /** @type {DshMessage} */ (body[i]))) return rebuild('prefix')
  }
  // 规则 4
  const prefix = body.slice(0, n)
  const rest = body.slice(n)
  if (rest.length === 0) return rebuild('resend')
  if (rest.some((message) => message.role === 'assistant')) return rebuild('assistant')
  if (state.kind === 'streaming') return rebuild('streaming')
  if (state.kind === 'suspended') {
    let k = 0
    while (k < rest.length && rest[k]?.role === 'tool') k++
    const results = rest.slice(0, k)
    const inputs = rest.slice(k)
    if (!answersAll(state.pending, results) || !inputs.every(isInput)) return rebuild('results')
    return { kind: 'continue', results, inputs, ledger: advance(ledger, prefix, rest) }
  }
  if (!rest.every(isInput)) return rebuild('not-input')
  return { kind: 'new-turn', inputs: rest, ledger: advance(ledger, prefix, rest) }
}
