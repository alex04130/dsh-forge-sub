// @ts-check
// 两个 SDK 的加载器（claude-bridge 方案 G16、G24、G25、4.1）：桥里唯一 import 两个包的文件，按需 import()，再读 Agent SDK 声明的 claudeCodeVersion。
//   - 这个文件不进 tsconfig.json 的程序（在 exclude 里），进程序的文件也一个都不 import 它：tsc 会顺着 import 把它连同两个 SDK 的声明拉进来，
//     那些声明要 DOM 的 HeadersInit（TS2304）。它照手写的 types/claude-sdk.d.ts 交出 ClaudeSdk；两边对不对得上由 tsconfig.sdk.json 在装了
//     两个 SDK 的副本里查（types/claude-sdk.check.ts）。
//   - 由插件入口建好、经构造参数交给 ClaudeDriver（G24 的注入口）。测试从不载入它（tests/ 经别的文件字面载入官方 SDK 守门就不过），所以这里
//     只有载入本身：核版本（G25，只认 2.1.332）与形状、载不到时以 NO_ADAPTER 拒绝并写明原因，都在驱动里（ClaudeDriver 的 checkClaudeSdk），
//     那里有测试。
// 只读两个包与 Agent SDK 的 package.json；不起进程、不连网。
import { readFile } from 'node:fs/promises'

/** @import { ClaudeSdk, ClaudeQueryFn, ClaudeMcpModule } from '../../types/claude-sdk.js' */

/**
 * 载入两个 SDK。载不到就照原样抛（驱动把它写成 NO_ADAPTER 的原因）。
 * @returns {Promise<ClaudeSdk>}
 */
export async function loadClaudeSdk() {
  const agent = await import('@anthropic-ai/claude-agent-sdk')
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js')
  const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js')
  // 包的 exports 不导出 package.json：从入口文件的位置找它（入口在包根）。
  const manifest = JSON.parse(await readFile(new URL('./package.json', import.meta.resolve('@anthropic-ai/claude-agent-sdk')), 'utf8'))
  // SDK 声明 mcpServers 的 instance 是高层 McpServer，实际只调 connect（G15 照低层 Server 用）；两边各自对手写类型的核对在 types/claude-sdk.check.ts。
  const query = /** @type {ClaudeQueryFn} */ (/** @type {unknown} */ (agent.query))
  const mcp = /** @type {ClaudeMcpModule} */ ({ Server, ListToolsRequestSchema, CallToolRequestSchema })
  return { query, mcp, claudeCodeVersion: String(manifest.claudeCodeVersion) }
}
