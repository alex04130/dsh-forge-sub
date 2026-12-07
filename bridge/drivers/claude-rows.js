// @ts-check
// 种子行：中立的种子（bridge/transcript.js 的 SeedItem）→ CLI 转写的内部行格式（claude-bridge 方案 4.1、G17 乙；MB §3.1「种入」）。
// 行的样子照 E1 记下、CLI 收下的 4 行（user、带 tool_use 的 assistant、tool_result、assistant；EX E1(b)），起点是 POC 的 rowFactory：
//   每行 type，再是 parentUuid（前一行的 uuid，第一行 null）、isSidechain false、uuid（每行新的）、timestamp（一律当前时刻，续跑有时限）、
//   userType 'external'、entrypoint 'sdk-ts'、cwd、sessionId、version（加载自查读到的 claudeCodeVersion，不写死），最后是 message。
//   - user：message { role:'user', content }，content 只有一段文字时是字符串，多段时是文字块数组。
//   - assistant：message { id:'msg_seed_<4 位序号>', type:'message', role:'assistant', model, content, stop_reason, stop_sequence:null,
//     usage:{input_tokens:0, output_tokens:0} }。文字块在前，同一条助手消息的调用各一个 tool_use 跟在后面（一行多个 tool_use）；
//     有 tool_use 的 stop_reason 是 'tool_use'，否则 'end_turn'。model 取调用方给的（MB：记 DSH 的 source.model，外家模型名实测可收）。
//   - 工具结果：每个各自一行 user，带 sourceToolAssistantUUID（发这个调用的助手行）与 toolUseResult，message.content 是一个 tool_result 块；
//     出错的带 is_error: true（原样）。几个结果乱序时照种子的次序各写一行（E2-9：CLI 合成一条 user，次序照种子）。
//   - 调用 id 经 bridge/tools.js 的 callIdTable 规整（外家的 id 可能带原生不收的字符），tool_use 与 tool_result 查同一张表；工具名由驱动给的
//     toolName 换成原生名（MCP 前缀加 toolNameTable 的结果）。
// 本文件只算行，不写文件（写进账号目录归驱动）；不发网络、不读配置。
import { randomUUID } from 'node:crypto'
import { callIdTable } from '../tools.js'

/** @import { SeedItem } from '../../types/runtime-driver.js' */
/**
 * @typedef {{ type: 'text', text: string } | { type: 'tool_use', id: string, name: string, input: unknown }} AssistantBlock
 * @typedef {{ type: 'tool_result', tool_use_id: string, content: Array<{ type: 'text', text: string }>, is_error?: true }} ResultBlock
 * @typedef {{ parentUuid: string | null, isSidechain: false, uuid: string, timestamp: string, userType: 'external', entrypoint: 'sdk-ts',
 *   cwd: string, sessionId: string, version: string }} RowBase
 * @typedef {{ type: 'user' } & RowBase & { message: { role: 'user', content: string | Array<{ type: 'text', text: string }> } }} UserRow
 * @typedef {{ type: 'assistant' } & RowBase & { message: { id: string, type: 'message', role: 'assistant', model: string,
 *   content: AssistantBlock[], stop_reason: 'tool_use' | 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }} AssistantRow
 * @typedef {{ type: 'user' } & RowBase & { sourceToolAssistantUUID?: string, toolUseResult: Array<{ type: 'text', text: string }>,
 *   message: { role: 'user', content: ResultBlock[] } }} ResultRow
 * @typedef {UserRow | AssistantRow | ResultRow} SeedRow
 * @typedef {{ sessionId: string, cwd: string, version: string, model: string, toolName: (name: string) => string,
 *   now?: () => Date, uuid?: () => string }} SeedRowOptions
 */

/** @param {unknown} value @param {string} what */
function required(value, what) {
  if (typeof value !== 'string' || value === '') throw new TypeError('种子行缺 ' + what)
  return value
}

/** 调用的参数作 tool_use 的 input：只能是对象；解不开的原文与别的值写成空对象（模型当时拿到的也不是能用的参数）。 @param {unknown} args */
const toolInput = (args) => (args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {})

/**
 * 中立的种子 → CLI 的转写行（按次序，parentUuid 连成一条链）。
 * @param {readonly SeedItem[]} seed
 * @param {SeedRowOptions} options
 * @returns {SeedRow[]}
 */
export function seedRows(seed, options) {
  const sessionId = required(options.sessionId, 'sessionId')
  const cwd = required(options.cwd, 'cwd')
  const version = required(options.version, 'version（加载自查的 claudeCodeVersion）')
  const model = required(options.model, 'model')
  const now = options.now ?? (() => new Date())
  const uuid = options.uuid ?? randomUUID
  const callId = callIdTable(seed.flatMap((item) => (item.kind === 'tool-call' || item.kind === 'tool-result' ? [item.callId] : [])))

  /** @type {SeedRow[]} */
  const rows = []
  /** @type {string | null} */
  let parent = null
  let messages = 0
  /** 还能接调用的助手行（上一行就是它）。 @type {AssistantRow | null} */
  let open = null
  /** 原生调用 id → 发它的助手行的 uuid。 @type {Map<string, string>} */
  const sourceOf = new Map()

  /** @returns {RowBase} */
  const base = () => ({ parentUuid: parent, isSidechain: false, uuid: uuid(), timestamp: now().toISOString(), userType: 'external', entrypoint: 'sdk-ts', cwd, sessionId, version })
  /** @template {SeedRow} R @param {R} row @returns {R} */
  const push = (row) => { parent = row.uuid; rows.push(row); return row }
  /** @param {AssistantBlock[]} content @returns {AssistantRow} */
  const assistant = (content) => push({
    type: 'assistant', ...base(),
    message: { id: 'msg_seed_' + String(++messages).padStart(4, '0'), type: 'message', role: 'assistant', model, content, stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
  })

  for (const item of seed) {
    switch (item.kind) {
      case 'user': {
        const content = item.content.length === 1 ? item.content[0].text : item.content.map((part) => ({ type: /** @type {const} */ ('text'), text: part.text }))
        push({ type: 'user', ...base(), message: { role: 'user', content } })
        open = null
        break
      }
      case 'assistant':
        open = assistant([{ type: 'text', text: item.text }])
        break
      case 'tool-call': {
        /** @type {AssistantRow} */
        const row = open ?? assistant([])
        const id = callId(item.callId)
        row.message.content.push({ type: 'tool_use', id, name: options.toolName(item.name), input: toolInput(item.args) })
        row.message.stop_reason = 'tool_use'
        sourceOf.set(id, row.uuid)
        open = row
        break
      }
      case 'tool-result': {
        const id = callId(item.callId)
        const source = sourceOf.get(id)
        const block = /** @type {ResultBlock} */ ({ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: item.text }], ...(item.isError ? { is_error: true } : {}) })
        push({ type: 'user', ...base(), ...(source === undefined ? {} : { sourceToolAssistantUUID: source }), toolUseResult: [{ type: 'text', text: item.text }], message: { role: 'user', content: [block] } })
        open = null
        break
      }
    }
  }
  return rows
}

/** 种子文件的内容：每行一个 JSON，换行结尾（同 E1 写种子文件的做法）。 @param {readonly SeedRow[]} rows */
export function seedFileText(rows) {
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
}
