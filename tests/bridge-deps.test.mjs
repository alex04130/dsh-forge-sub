// @ts-check
// 桥的两个依赖钉在哪个版本（claude-bridge 方案 G15、G25，B1）：只读 package.json 与 package-lock.json，不看 node_modules 里装了什么。
//   Agent SDK 钉 0.3.332（自带 Claude Code 2.1.332，E0–E5 都在它上面跑；以前写的 >=0.3.332 被锁文件解析成了 0.3.337），8 个平台包跟着它；
//   @modelcontextprotocol/sdk 是我们自己的可选依赖，钉 1.32.2（进程内 MCP 用它的低层 Server）。两个都写在 optionalDependencies。
// 升级就是改这里的两个数、重生锁文件、重跑 H1。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const AGENT_SDK = '@anthropic-ai/claude-agent-sdk'
const AGENT_SDK_VERSION = '0.3.332'
const MCP_SDK = '@modelcontextprotocol/sdk'
const MCP_SDK_VERSION = '1.32.2'
const PLATFORMS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-arm64-musl', 'linux-x64', 'linux-x64-musl', 'win32-arm64', 'win32-x64']

/** @param {string} file @returns {Promise<any>} */
const readJson = async (file) => JSON.parse(await readFile(new URL('../' + file, import.meta.url), 'utf8'))

test('package.json：Agent SDK 钉 0.3.332、@modelcontextprotocol/sdk 钉 1.32.2，都是可选依赖，别处不再声明', async () => {
  const pkg = await readJson('package.json')
  assert.equal(pkg.optionalDependencies?.[AGENT_SDK], AGENT_SDK_VERSION)
  assert.equal(pkg.optionalDependencies?.[MCP_SDK], MCP_SDK_VERSION)
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    for (const name of [AGENT_SDK, MCP_SDK]) assert.equal(pkg[field]?.[name], undefined, field + ' 里不该有 ' + name)
  }
})

test('package-lock.json：根条目照 package.json 声明；Agent SDK 与 8 个平台包都是 0.3.332，@modelcontextprotocol/sdk 是 1.32.2，都标可选', async () => {
  const lock = await readJson('package-lock.json')
  const pkg = await readJson('package.json')
  assert.equal(lock.lockfileVersion, 3)
  assert.deepEqual(lock.packages[''].optionalDependencies, pkg.optionalDependencies)
  const sdk = lock.packages['node_modules/' + AGENT_SDK]
  assert.equal(sdk?.version, AGENT_SDK_VERSION)
  assert.equal(sdk.optional, true)
  assert.match(sdk.resolved, new RegExp('/claude-agent-sdk-' + AGENT_SDK_VERSION.replaceAll('.', '\\.') + '\\.tgz$'))
  assert.deepEqual(Object.keys(sdk.optionalDependencies).sort(), PLATFORMS.map((platform) => AGENT_SDK + '-' + platform).sort())
  for (const platform of PLATFORMS) {
    const name = AGENT_SDK + '-' + platform
    assert.equal(sdk.optionalDependencies[name], AGENT_SDK_VERSION, name)
    const entry = lock.packages['node_modules/' + name]
    assert.equal(entry?.version, AGENT_SDK_VERSION, name)
    assert.equal(entry.optional, true, name)
  }
  const mcp = lock.packages['node_modules/' + MCP_SDK]
  assert.equal(mcp?.version, MCP_SDK_VERSION)
  assert.equal(mcp.optional, true)
})
