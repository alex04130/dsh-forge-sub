// 真实的 runtime 供应商表（providers/runtime/index.js）里不需要起官方 CLI 就能验证的部分。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRuntimeProviders, DEFAULT_SLOT } from '../providers/runtime/index.js'

const recorded = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/claude-usage.json', import.meta.url)), 'utf8'))
const USAGE_METHOD = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'

test('三家都声明能现查额度与模型目录', () => {
  const providers = createRuntimeProviders()
  for (const id of ['claude', 'chatgpt', 'agy']) {
    assert.equal(providers[id].capabilities.quota, 'live')
    assert.equal(providers[id].capabilities.models, true)
    assert.equal(providers[id].unavailable, undefined)
  }
})

test('agy：每个账号一个 HOME；登录命令与登录方式', async () => {
  const { agy } = createRuntimeProviders({ commands: { agy: '/nonexistent/agy' } })
  // 缺省槽与别的槽都会去找官方 CLI：找不到就是「上游不可达」。
  await assert.rejects(agy.quota('/accounts/agy/b', { timeoutMs: 1000 }), { code: 'QUOTA_UPSTREAM_UNREACHABLE' })
  await assert.rejects(agy.quota(DEFAULT_SLOT, { timeoutMs: 1000 }), { code: 'QUOTA_UPSTREAM_UNREACHABLE' })
  assert.deepEqual(agy.loginCommand('/accounts/agy/b').env, { HOME: '/accounts/agy/b' })
  assert.equal(agy.loginCommand(DEFAULT_SLOT).env, undefined)
  assert.deepEqual(agy.login.methods.map((m) => m.id), ['oauth'])
  await assert.rejects(agy.login.start('/accounts/agy/b', 'oauth', () => {}, {}), { code: 'QUOTA_UPSTREAM_UNREACHABLE' })
})

test('登录方式：chatgpt 是设备码与浏览器；claude 是登录与长期 token（后者要终端，且只能是单独的账号）', async () => {
  const { chatgpt, claude } = createRuntimeProviders({ commands: { claude: process.execPath, codex: '/nonexistent/codex' } })
  assert.deepEqual(chatgpt.login.methods.map((m) => m.id), ['device', 'browser'])
  assert.deepEqual(claude.login.methods.map((m) => [m.id, m.needs ?? null]), [['oauth', null], ['token', 'terminal']])
  await assert.rejects(claude.login.start('/accounts/claude/t', 'token', () => {}, {}), { code: 'ACTION_UNSUPPORTED' })
  await assert.rejects(claude.login.start(DEFAULT_SLOT, 'token', () => {}, { spawnTerminal: async () => ({}) }), { code: 'BAD_REQUEST' })
  await assert.rejects(chatgpt.login.start(DEFAULT_SLOT, 'device', () => {}, {}), { code: 'QUOTA_UPSTREAM_UNREACHABLE' })
})

test('claude：经 SDK 读取；非缺省槽把登录目录交给子进程，工作目录按需建出', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-rt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const seen = []
  const sdk = {
    query({ options }) {
      seen.push(options)
      return {
        initializationResult: async () => recorded.init,
        [USAGE_METHOD]: async () => recorded.usageMethod,
        close() {},
        async *[Symbol.asyncIterator]() {},
      }
    },
  }
  const workDir = join(dir, 'runtime-cwd')
  const { claude } = createRuntimeProviders({ env: { PATH: '/bin', CLAUDECODE: '1' }, workDir, loadClaudeSdk: async () => sdk })
  const read = await claude.quota(DEFAULT_SLOT, { timeoutMs: 1000 })
  assert.deepEqual(read.account, { email: 'someone@example.com', plan: 'team' })
  assert.equal(read.windows.length, 3)
  assert.equal(read.models.length, 13)
  assert.equal(seen[0].cwd, workDir)
  assert.ok((await stat(workDir)).isDirectory())
  assert.equal(seen[0].env.CLAUDE_CONFIG_DIR, undefined)
  assert.equal(seen[0].env.CLAUDECODE, undefined)

  assert.equal((await claude.models('/slots/b', { timeoutMs: 1000 })).length, 13)
  assert.equal(seen[1].env.CLAUDE_CONFIG_DIR, '/slots/b')
  assert.deepEqual(claude.loginCommand('/slots/b').env, { CLAUDE_CONFIG_DIR: '/slots/b' })
})
