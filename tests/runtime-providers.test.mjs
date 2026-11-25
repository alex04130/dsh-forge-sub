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

test('agy：非缺省账号目录的额度与目录读不到，如实拒绝而不是拿缺省账号的数字顶替', async () => {
  const { agy } = createRuntimeProviders({ commands: { agy: '/nonexistent/agy' } })
  await assert.rejects(agy.quota('second', { timeoutMs: 1000 }), { code: 'QUOTA_UNAVAILABLE' })
  await assert.rejects(agy.models('second', { timeoutMs: 1000 }), { code: 'QUOTA_UNAVAILABLE' })
  // 缺省槽会去找官方 CLI：找不到就是「上游不可达」，不是「查不了」。
  await assert.rejects(agy.quota(DEFAULT_SLOT, { timeoutMs: 1000 }), { code: 'QUOTA_UPSTREAM_UNREACHABLE' })
  // 登录命令仍然给得出：agy acp 认这个参数。
  assert.equal(agy.loginCommand('second').command, 'agy acp --login --app-data-dir second')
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
