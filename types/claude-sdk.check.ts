// G16 的漂移核对：手写的 types/claude-sdk.d.ts 与两个 SDK 的真类型对得上。只由 tsconfig.sdk.json 编（装了两个 SDK 的副本里，lib 带 dom），
// 不进 tsconfig.json 的程序（那边只收 types/**/*.d.ts），运行时从不加载。每一条都是「这个方向能赋值」：
//   - 驱动交出去的（选项、推的 user、canUseTool、spawn、MCP 的处理函数）能赋给 SDK 要的；
//   - SDK 交回来的（Query、消息、初始化结果、账号信息、MCP 的真 Server）能赋给驱动认的。
// 唯一的例外是 mcpServers.dsh.instance：SDK 声明它是高层 McpServer，实际只调 connect（E0、G15 照低层 Server 用，SDK 的 connectSdkMcpServer），
// 所以这里把那一项单拿出来核：其余字段赋给 McpSdkServerConfig，真 Server 赋给 McpServerInstance、两个处理函数挂到真 Server 上。

import type {
  AccountInfo, McpSdkServerConfig, Options, ORG_POLICY_LIMIT_PREFIXES as SdkOrgPolicyPrefixes, Query, SDKControlInitializeResponse, SDKMessage, SDKUserMessage,
  SpawnOptions, USAGE_LIMIT_ERROR_PREFIXES as SdkUsageLimitPrefixes,
} from '@anthropic-ai/claude-agent-sdk'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type {
  ClaudeAccountInfo, ClaudeCanUseTool, ClaudeInitResult, ClaudeMcpModule, ClaudeMcpServerConfig, ClaudeMessage, ClaudeOneShotOptions, ClaudeQuery, ClaudeQueryOptions,
  ClaudeSpawnOptions, ClaudeUserMessage, McpCallToolRequest, McpCallToolResult, McpListToolsRequest, McpListToolsResult, McpServerInstance,
} from './claude-sdk.js'
import { ORG_POLICY_LIMIT_PREFIXES, USAGE_LIMIT_ERROR_PREFIXES } from '../bridge/drivers/claude-failures.js'

/** A 能赋给 B。 */
type Assignable<A, B> = [A] extends [B] ? true : false
type Expect<T extends true> = T
/** 两边互相能赋值（元组逐句一样）。 */
type Same<A, B> = Assignable<A, B> extends true ? Assignable<B, A> : false

// 驱动交出去的
type OptionsWithoutInstance = Omit<ClaudeQueryOptions, 'mcpServers'> & { mcpServers: Record<string, McpSdkServerConfig & { instance: never }> }
export type _options = Expect<Assignable<OptionsWithoutInstance, Options>>
// 一次性路径的选项（B11，MB §2.6）：persistSession、maxTurns、verbatimPrompts 都是 SDK 的 Options 里的键。
export type _oneShotOptions = Expect<Assignable<ClaudeOneShotOptions, Options>>
export type _mcpConfig = Expect<Assignable<Omit<ClaudeMcpServerConfig, 'instance'>, McpSdkServerConfig>>
export type _userMessage = Expect<Assignable<ClaudeUserMessage, SDKUserMessage>>
export type _canUseTool = Expect<Assignable<ClaudeCanUseTool, NonNullable<Options['canUseTool']>>>
export type _spawn = Expect<Assignable<ClaudeQueryOptions['spawnClaudeCodeProcess'], NonNullable<Options['spawnClaudeCodeProcess']>>>
export type _spawnOptions = Expect<Assignable<SpawnOptions, ClaudeSpawnOptions>>
export type _effort = Expect<Assignable<NonNullable<ClaudeQueryOptions['effort']>, NonNullable<Options['effort']>>>

// SDK 交回来的
export type _query = Expect<Assignable<Query, ClaudeQuery>>
export type _message = Expect<Assignable<SDKMessage, ClaudeMessage>>
export type _init = Expect<Assignable<SDKControlInitializeResponse, ClaudeInitResult>>
export type _account = Expect<Assignable<AccountInfo, ClaudeAccountInfo>>

// MCP：真 Server 当 McpServerInstance 用；驱动的两个处理函数挂到真 Server 上（请求能赋给驱动认的，驱动的结果能赋给 MCP 要的）。
const server = new Server({ name: 'dsh', version: '0.0.0' }, { capabilities: { tools: {} } })
export const instance: McpServerInstance = server
declare const listTools: (request: McpListToolsRequest) => Promise<McpListToolsResult>
declare const callTool: (request: McpCallToolRequest) => Promise<McpCallToolResult>
server.setRequestHandler(ListToolsRequestSchema, (request) => listTools(request))
server.setRequestHandler(CallToolRequestSchema, (request) => callTool(request))
export const mcp: ClaudeMcpModule = { Server, ListToolsRequestSchema, CallToolRequestSchema }

// 失败表抄来的两组正文开头（B8，bridge/drivers/claude-failures.js；G6）：与 SDK 导出的逐句一样，SDK 升级改了就报。
export type _usageLimitPrefixes = Expect<Same<typeof USAGE_LIMIT_ERROR_PREFIXES, typeof SdkUsageLimitPrefixes>>
export type _orgPolicyPrefixes = Expect<Same<typeof ORG_POLICY_LIMIT_PREFIXES, typeof SdkOrgPolicyPrefixes>>
