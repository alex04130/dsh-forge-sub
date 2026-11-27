// 真实的 runtime 供应商表（providers/runtime/index.js）里不需要起官方 CLI 就能验证的部分。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRuntimeProviders, DEFAULT_SLOT } from '../providers/runtime/index.js'
import { LOGIN_KINDS, loginKindOf } from '../core/ids.js'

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

test('登录方式：chatgpt 是插件原生的常规登录（OAuth 贴回排在前面，再是设备码，都进常规池 codex）；claude 是登录与长期 token（后者要终端，且只能是单独的账号）', async () => {
  const { chatgpt, claude } = createRuntimeProviders({ commands: { claude: process.execPath, codex: '/nonexistent/codex' } })
  assert.deepEqual(chatgpt.login.methods.map((m) => [m.id, m.kind, m.pool]), [['codex-browser', 'oauth', 'codex'], ['codex-device', 'device', 'codex']])
  // 原生登录不需要装 codex；凭据整份进 DSH 凭据库。经官方 app-server 登录的旧账号只读额度。
  assert.equal(await chatgpt.login.ready(), true)
  assert.deepEqual([chatgpt.storage, chatgpt.legacy], ['secret', 'read-only'])
  assert.deepEqual(claude.login.methods.map((m) => [m.id, m.needs ?? null]), [['oauth', null], ['token', 'terminal']])
  await assert.rejects(claude.login.start('/accounts/claude/t', 'token', () => {}, {}), { code: 'ACTION_UNSUPPORTED' })
  await assert.rejects(claude.login.start(DEFAULT_SLOT, 'token', () => {}, { spawnTerminal: async () => ({}) }), { code: 'BAD_REQUEST' })
  // 经官方 app-server 的两种登录（browser、device）已经不在了；这里不发起真的登录（那会连到 OpenAI）。
  await assert.rejects(chatgpt.login.start('abc123', 'device', () => {}, {}), { code: 'BAD_REQUEST' })
  await assert.rejects(chatgpt.login.start('abc123', 'browser', () => {}, {}), { code: 'BAD_REQUEST' })
  // 旧账号（不带 accessor）的额度照旧找官方 codex：没装就是「上游不可达」，不会去读原生账号的接口。
  await assert.rejects(chatgpt.quota(DEFAULT_SLOT, { timeoutMs: 1000 }), { code: 'QUOTA_UPSTREAM_UNREACHABLE' })
})

test('登录方式的种类：每一家的每一种方式都认得出种类，一家之内不重复（面板一种一个按钮）', () => {
  const providers = createRuntimeProviders({ commands: { codex: '/nonexistent/codex' } })
  const kinds = Object.fromEntries(Object.values(providers).map((provider) => [provider.id, provider.login.methods.map((method) => [method.id, loginKindOf(method)])]))
  assert.deepEqual(kinds, {
    claude: [['oauth', 'oauth'], ['token', 'token']],
    chatgpt: [['codex-browser', 'oauth'], ['codex-device', 'device']],
    agy: [['oauth', 'oauth']],
    kimi: [['device', 'device']],
    // grok 的条目没写种类：按 id 认（服务层走同一条路）。
    grok: [['device', 'device']],
  })
  for (const list of Object.values(kinds)) {
    assert.equal(new Set(list.map(([, kind]) => kind)).size, list.length)
    for (const [, kind] of list) assert.ok(LOGIN_KINDS.includes(kind))
  }
  assert.equal(loginKindOf({ id: 'api-key' }), 'api-key')
  // 声明的优先；声明了不认识的就按 id 认；都认不出是 null（不猜）。
  assert.equal(loginKindOf({ id: 'device', kind: 'oauth' }), 'oauth')
  assert.equal(loginKindOf({ id: 'browser', kind: 'magic' }), 'oauth')
  assert.equal(loginKindOf({ id: 'something' }), null)
  assert.equal(loginKindOf(undefined), null)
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
