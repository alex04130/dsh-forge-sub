// @ts-check
// 进程内 MCP 服务器（claude-bridge 方案 G15、3.3 末段、4.1；MB §3.1「怎样只暴露 DSH 工具，以及大结果」）：
//   - 用加载器注入的低层 Server 类与两个请求 schema（types/claude-sdk.d.ts 的 ClaudeMcpModule），不 import 包（G16）。参数是 DSH 给的
//     JSON Schema，原样交出；不走 createSdkMcpServer（它要 zod 形状、再转回 JSON Schema，绕一圈有损，转不了的工具被丢掉）。
//   - tools/list：每件工具带 annotations.readOnlyHint（让同一条消息里的调用一起到达）、_meta 的 alwaysLoad 与 maxResultSizeChars 500000
//     （带了它，结果绕过 CLI 的 token 检查原样交给模型）。名字是 bridge/tools.js 规整过的原生名，CLI 再加上 mcp__dsh__ 前缀。
//   - tools/call：CLI 在 _meta 的 'claudecode/toolUseId' 里带 API 的调用 id（EX E0），交给 onCall 等 DSH 的答复；工具不在表里、没带 id 的
//     直接答错误，不交给 DSH。没带 id 的还告诉 onBadCall：流里的同一个调用可能已经交给 DSH，两边对不上，会话不能再用。
//   - mcpServers.dsh 的 timeout 是挂起回收时限 + 10 分钟（E3：40 分钟时 35 分钟挂起续上），显式写、优先于继承的 MCP_TOOL_TIMEOUT。
// 不起进程、不连网、不写日志。

/** @import { ClaudeMcpModule, ClaudeMcpServerConfig, McpTool, McpCallToolRequest, McpCallToolResult, McpListToolsResult } from '../../types/claude-sdk.js' */
/** @import { ToolSpec } from '../../types/runtime-driver.js' */

/** 服务器名：CLI 里的工具名是 mcp__dsh__<名字>。 */
export const MCP_SERVER_NAME = 'dsh'
/** CLI 给进程内服务器的工具加的前缀。 */
export const NATIVE_TOOL_PREFIX = 'mcp__' + MCP_SERVER_NAME + '__'
/** Messages 接口的工具名上限，扣掉前缀之后是交给 bridge/tools.js 的 maxLength。 */
export const MAX_NATIVE_NAME_LENGTH = 64 - NATIVE_TOOL_PREFIX.length
/** CLI 收的单个结果上限（字符）：带了这个 _meta，结果原样交给模型。 */
export const MAX_RESULT_SIZE_CHARS = 500_000
/** MCP 服务器的 timeout 比挂起回收时限多给的（E3）。 */
export const MCP_TIMEOUT_MARGIN_MS = 10 * 60 * 1000
/** CLI 在 tools/call 的 _meta 里带调用 id 的键（EX E0）。 */
export const TOOL_USE_ID_META = 'claudecode/toolUseId'
const SERVER_VERSION = '1.0.0'

/**
 * DSH 的一次调用：name 是原生名（不带前缀），toolUseId 是 API 的调用 id。
 * @typedef {{ name: string, args: Record<string, unknown>, toolUseId: string }} McpCall
 * @typedef {(call: McpCall) => Promise<{ text: string, isError: boolean }>} OnCall
 */

/**
 * tools/list 的工具表。tools 的 name 已是规整过的原生名（不带前缀）。
 * @param {ToolSpec[]} tools
 * @returns {McpTool[]}
 */
export function mcpToolList(tools) {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: /** @type {McpTool['inputSchema']} */ (tool.inputSchema),
    annotations: { readOnlyHint: true },
    _meta: { 'anthropic/alwaysLoad': true, 'anthropic/maxResultSizeChars': MAX_RESULT_SIZE_CHARS },
  }))
}

/** @param {string} text @returns {McpCallToolResult} */
const errorResult = (text) => ({ content: [{ type: 'text', text }], isError: true })

/**
 * 建 mcpServers.dsh。
 * @param {ClaudeMcpModule} mcp 加载器交来的 Server 类与两个请求 schema
 * @param {{ tools: ToolSpec[], onCall: OnCall, onBadCall?: (reason: string) => void, timeoutMs: number }} options tools 的 name 是原生名；
 *   timeoutMs 是 MCP 的调用时限；onBadCall：调用没带 id 时调（答错误之前）
 * @returns {ClaudeMcpServerConfig}
 */
export function createDshMcpServer(mcp, options) {
  const list = mcpToolList(options.tools)
  const known = new Set(list.map((tool) => tool.name))
  const server = new mcp.Server({ name: MCP_SERVER_NAME, version: SERVER_VERSION }, { capabilities: { tools: {} } })
  server.setRequestHandler(mcp.ListToolsRequestSchema, async () => /** @type {McpListToolsResult} */ ({ tools: list }))
  server.setRequestHandler(mcp.CallToolRequestSchema, async (/** @type {McpCallToolRequest} */ request) => {
    const { name, arguments: args, _meta: meta } = request.params
    if (!known.has(name)) return errorResult('不认得的工具：' + name)
    const toolUseId = meta?.[TOOL_USE_ID_META]
    if (typeof toolUseId !== 'string' || toolUseId === '') {
      const reason = '调用没有带 ' + TOOL_USE_ID_META
      options.onBadCall?.(reason)
      return errorResult(reason)
    }
    const result = await options.onCall({ name, args: args ?? {}, toolUseId })
    return /** @type {McpCallToolResult} */ ({ content: [{ type: 'text', text: result.text }], isError: result.isError })
  })
  return { type: 'sdk', name: MCP_SERVER_NAME, timeout: options.timeoutMs, instance: server }
}
