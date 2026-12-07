// 驱动与进程内 MCP 用到的那一小块两个 SDK 的类型（claude-bridge 方案 G16、4.1）：手写在这里，产品代码只认这一份，不 import 两个包。
// 原因：两个 SDK 的声明一进 tsc 的程序就要 DOM 的 HeadersInit（TS2304），所以两个包只在 bridge/drivers/claude-sdk-load.js 里 import()，
// 那个文件不进 tsc；加载器把这里的形状交给 ClaudeDriver（构造参数）与 bridge/drivers/claude-mcp.js（MCP 的 Server 类与两个请求 schema）。
// 这份与两个包的真类型对不对得上，由 tsconfig.sdk.json 在装了两个 SDK 的副本里核（types/claude-sdk.check.ts）：选项能赋给 SDK 的 Options，
// SDK 的 Query、消息、账号信息能赋给这里的，MCP 的真 Server 能当这里的 McpServerInstance 用、这里的两个处理函数能挂到真 Server 上。
// 运行时从不加载这个文件。成员一律写成函数类型属性，不用方法写法（理由同 types/state.d.ts 开头）。

import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'

/** SDK 交来的一条消息。只认 type 与按需读的几个字段，别的一律按 unknown 读（形状由驱动逐项核）。 */
export type ClaudeMessage = { type: string, [key: string]: unknown }

/** 推给 CLI 的一条 user：回合开头 DSH 的多条 user 合成一条；挂起中的插话用 'next'，绝不用 'now'（EX E2-11）。 */
export type ClaudeUserMessage = {
  type: 'user'
  message: { role: 'user', content: Array<{ type: 'text', text: string }> }
  parent_tool_use_id: null
  priority?: 'next'
}

/** initializationResult().account 与 accountInfo() 的形状（G22 读 tokenSource、apiKeySource、apiProvider）。 */
export type ClaudeAccountInfo = {
  email?: string
  organization?: string
  subscriptionType?: string
  tokenSource?: string
  apiKeySource?: string
  apiProvider?: string
}

/** initializationResult() 里驱动读的几项（G22 的 account、G33 的 sdk_mcp_manifests_parked）。 */
export type ClaudeInitResult = {
  account: ClaudeAccountInfo
  sdk_mcp_manifests_parked?: Record<string, string>
  claude_code_version?: string
}

/** query() 交回的会话：读消息、中断、关掉、起会话时的那一份初始化结果与账号信息。 */
export interface ClaudeQuery extends AsyncIterable<ClaudeMessage> {
  interrupt: () => Promise<unknown>
  /** 关掉 CLI（SDK 先关 stdin，宽限之后强杀）。 */
  close: () => void
  initializationResult: () => Promise<ClaudeInitResult>
  accountInfo: () => Promise<ClaudeAccountInfo>
}

/** canUseTool 的答复：放行时原样交回参数。 */
export type ClaudePermission = { behavior: 'allow', updatedInput: Record<string, unknown> } | { behavior: 'deny', message: string }
export type ClaudeCanUseTool = (toolName: string, input: Record<string, unknown>, options: { signal: AbortSignal }) => Promise<ClaudePermission>

/** SDK 起 CLI 时交给 spawnClaudeCodeProcess 的参数（令牌只在 env 里，从不在 args 里）。 */
export type ClaudeSpawnOptions = { command: string, args: string[], cwd?: string, env: Record<string, string | undefined>, signal: AbortSignal }
/** 驱动起的 CLI 子进程：stdin、stdout 是管道，stderr 不接。驱动留着它，收尾卡死时 SIGKILL（forceKill）、读常驻内存（rss）。 */
export type ClaudeSpawnedProcess = ChildProcessByStdio<Writable, Readable, null>

/** SDK 的 effort 档位（SDK 的 EffortLevel）。 */
export type ClaudeEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

// ── 进程内 MCP（G15：低层 Server 加 JSON Schema） ──

/** MCP 的请求 schema（加载器交来的 ListToolsRequestSchema、CallToolRequestSchema）：驱动不看里面，只原样交给 setRequestHandler。 */
export type McpRequestSchema = object

/** tools/list 里的一件工具：参数是 DSH 给的 JSON Schema；每件都带只读标注与两项 _meta（3.3 末段、MB §3.1）。 */
export type McpTool = {
  name: string
  description: string
  inputSchema: { type: 'object', [key: string]: unknown }
  annotations: { readOnlyHint: boolean }
  _meta: { [key: string]: unknown }
}
export type McpListToolsRequest = { method: 'tools/list' }
export type McpListToolsResult = { tools: McpTool[] }
/** tools/call：CLI 在 _meta 里带上 API 的调用 id（'claudecode/toolUseId'，EX E0）。 */
export type McpCallToolRequest = { method: 'tools/call', params: { name: string, arguments?: { [key: string]: unknown } | undefined, _meta?: { [key: string]: unknown } | undefined } }
export type McpCallToolResult = { content: Array<{ type: 'text', text: string }>, isError: boolean }

/**
 * 低层 MCP Server 里驱动用到的部分：挂两个处理函数；connect、close 由 SDK 调。setRequestHandler 例外地写成方法：真 Server 的是按 zod schema
 * 推请求类型的泛型方法（schema 是宽泛的 AnyObjectSchema 时请求是 any），只有方法的双向参数检查加上这里的 any 能让真 Server 赋给这里；
 * 请求与结果的形状另由 types/claude-sdk.check.ts 把驱动的两个处理函数挂到真 Server 上核。
 */
export type McpServerInstance = {
  setRequestHandler(schema: McpRequestSchema, handler: (request: any, extra: any) => Promise<McpListToolsResult | McpCallToolResult>): void
  connect: (transport: never) => Promise<void>
  close: () => Promise<void>
}
export type McpServerClass = new (info: { name: string, version: string }, options: { capabilities: { tools: Record<string, never> } }) => McpServerInstance

/** 加载器交来的 MCP 那一半。 */
export type ClaudeMcpModule = { Server: McpServerClass, ListToolsRequestSchema: McpRequestSchema, CallToolRequestSchema: McpRequestSchema }

/** mcpServers.dsh：进程内服务器。timeout 是挂起回收时限 + 10 分钟（E3）。 */
export type ClaudeMcpServerConfig = { type: 'sdk', name: 'dsh', timeout: number, instance: McpServerInstance }

/** 驱动交给 query() 的选项：3.3 表与 MB §3.1 的每一项都写死成字面量类型，改一项 tsc 就报。 */
export type ClaudeQueryOptions = {
  cwd: string
  env: Record<string, string>
  model: string
  /** DSH 给了档位才有。 */
  effort?: ClaudeEffort
  thinking: { type: 'adaptive', display: 'summarized' }
  systemPrompt: { type: 'custom', prompt: string, snapshot: false }
  tools: []
  settingSources: []
  skills: []
  strictMcpConfig: true
  permissionMode: 'default'
  includePartialMessages: true
  title: string
  settings: { autoCompactEnabled: false, autoMemoryEnabled: false, switchModelsOnFlag: false, autoContinueAtUsageLimit: false }
  canUseTool: ClaudeCanUseTool
  mcpServers: { dsh: ClaudeMcpServerConfig }
  spawnClaudeCodeProcess: (options: ClaudeSpawnOptions) => ClaudeSpawnedProcess
  /** 种入时才有：种子文件的 uuid（每次重建新的，G17 乙）。 */
  resume?: string
}

/**
 * 一次性路径交给 query() 的选项（MB §2.6）：主路径的那些去掉 mcpServers、resume，加 persistSession false、maxTurns 1、verbatimPrompts true。
 * 会话存储不在里面（与 persistSession:false 同时给，SDK 起进程前同步抛错）。
 */
export type ClaudeOneShotOptions = Omit<ClaudeQueryOptions, 'mcpServers' | 'resume'> & {
  persistSession: false
  maxTurns: 1
  verbatimPrompts: true
}

export type ClaudeQueryFn = (params: { prompt: AsyncIterable<ClaudeUserMessage>, options: ClaudeQueryOptions | ClaudeOneShotOptions }) => ClaudeQuery

/** 加载器交给驱动的东西：query、MCP 的 Server 与 schema、自查过的 CLI 版本（G25）。 */
export type ClaudeSdk = { query: ClaudeQueryFn, mcp: ClaudeMcpModule, claudeCodeVersion: string }
export type ClaudeSdkLoader = () => Promise<ClaudeSdk>
