// @ts-check
// KeyPool：真的（CredentialKeyPool，真的选号引擎与状态文件、假的凭据库）与假的（MemoryKeyPool）跑同一组契约，再加真的那一份自己的几条。
// 全用编的 key，没有一样东西连 Kimi；这个文件不起整个服务（见 tsconfig.json 开头的说明）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from './contracts/key-pool.contract.js'
import { MemoryKeyPool } from './fakes/memory-key-pool.js'
import { CredentialKeyPool, keyFailureKind } from '../host/key-pool.js'
import { createSelector } from '../core/selection.js'
import { accountIdFor, poolOf } from '../core/ids.js'
import { KEY_PROVIDERS } from '../providers/key/index.js'
import { openState } from '../store/state.js'

const NOW = Date.parse('2026-12-05T10:00:00Z')
const REFS = KEY_PROVIDERS.kimi.credentialRefs
/** @param {number} index */
const keyOf = (index) => 'sk-kimi-FAKE-contract-' + index + '-0000000000'

/**
 * 搭一个真的 key 池：临时状态目录里登记几把 Kimi key（引用名照 KIMI_CODING_API_KEY…），假的凭据库，真的选号引擎。
 * @param {import('node:test').TestContext} t
 * @param {import('./contracts/key-pool.contract.js').KeyPoolSetup & { allowlist?: Record<string, string[]>, disabledModels?: string[] }} setup
 */
async function credentialPool(t, setup) {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-keypool-'))
  const refs = REFS.slice(0, setup.keys)
  const ids = refs.map((ref) => accountIdFor('kimi', 'ref:' + ref))
  const accounts = refs.map((ref, index) => ({
    provider: 'kimi', accountId: ids[index], identity: 'ref:' + ref, label: index === 0 ? ref : 'Kimi ' + (index + 1),
    enabled: !(setup.disabled ?? []).includes(index), pinned: setup.current === index, multiplier: 1,
    source: { kind: 'credential-ref', ref }, createdAt: index + 1,
  }))
  await writeFile(join(dir, 'accounts.json'), JSON.stringify({ version: 1, accounts, removed: [] }) + '\n')
  const state = await openState({ stateDir: dir, now: () => NOW })
  t.after(async () => { await state.flush(); await rm(dir, { recursive: true, force: true }) })
  /** @type {Record<string, string>} */
  const secrets = Object.fromEntries(refs.map((ref, index) => [ref, keyOf(index)]))
  /** @type {Array<[string, string]>} */
  const authLost = []
  const selector = createSelector({ now: () => NOW, autoSwitch: () => setup.autoSwitch })
  const candidates = () => state.accounts.get().accounts.filter((account) => account.provider === 'kimi')
    .map((account) => ({ accountId: account.accountId, enabled: account.enabled, pinned: account.pinned, multiplier: account.multiplier, pool: poolOf(account), windows: [] }))
  const pool = new CredentialKeyPool({
    provider: 'kimi',
    pool: 'key',
    selector,
    accounts: () => state.accounts.get().accounts,
    candidates,
    credentials: () => ({ resolve: async (ref) => (secrets[ref] === undefined ? undefined : { value: secrets[ref] }) }),
    allowlist: () => setup.allowlist ?? {},
    limits: () => ({}),
    isModelEnabled: (model) => !(setup.disabledModels ?? []).includes(model),
    reportAuthLost: async (accountId, message) => { authLost.push([accountId, message]) },
  })
  return {
    pool,
    ids,
    keys: refs.map((_, index) => keyOf(index)),
    now: NOW,
    selector,
    secrets,
    authLost,
    state,
    candidates,
    /** @param {string} accountId @param {string | null} value */
    setKey: async (accountId, value) => {
      const ref = refs[ids.indexOf(accountId)]
      if (value === null) delete secrets[ref]
      else secrets[ref] = value
    },
  }
}

run('CredentialKeyPool', credentialPool)

run('MemoryKeyPool', async (_t, setup) => {
  const ids = Array.from({ length: setup.keys }, (_, index) => 'm' + String(index).padStart(11, '0'))
  const pool = new MemoryKeyPool({
    keys: ids.map((accountId, index) => ({ accountId, key: keyOf(index), enabled: !(setup.disabled ?? []).includes(index) })),
    current: setup.current === null || setup.current === undefined ? null : ids[setup.current],
    autoSwitch: () => setup.autoSwitch,
    now: () => NOW,
  })
  return { pool, ids, keys: ids.map((_, index) => keyOf(index)), now: NOW, setKey: async (accountId, value) => pool.setKey(accountId, value) }
})

test('失败的归类：明确的额度用尽一类；key 被拒、取不到一类；别的（含认不出的码）都不换也不记', () => {
  const kind = (/** @type {string} */ code, message = '') => keyFailureKind({ code, message }, 'kimi').kind
  for (const code of ['QUOTA', 'ACCOUNT_QUOTA', 'USAGE_LIMIT_EXCEEDED', 'QUOTA_EXCEEDED']) assert.equal(kind(code), 'quota', code)
  for (const code of ['AUTH', 'UNAUTHORIZED', 'FORBIDDEN', 'INVALID_API_KEY', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL']) assert.equal(kind(code), 'credential', code)
  for (const code of ['RATE_LIMIT', 'TOO_MANY_REQUESTS', 'OVERLOADED', 'SERVER', 'TIMEOUT', 'EMPTY_RESPONSE', 'TRANSPORT', 'STREAM_CLOSED', 'ABORTED', 'HTTP_429', 'HTTP_403', '']) assert.equal(kind(code), 'other', code)
  // 认不出的码再看 message（选号引擎的规则）：所以 KeyFailure 的 message 不放上游原文，原文里的「rate_limit」不会把并发限制认成限速。
  assert.equal(kind('HTTP_429', 'concurrent request limit'), 'other')
})

test('CredentialKeyPool：key 每次请求从凭据库现取；选号不带会话（不写会话游标）；停用的模型、allowlist 照旧挡', async (t) => {
  const h = await credentialPool(t, { keys: 2, current: 0, autoSwitch: true, allowlist: { k3: [] }, disabledModels: ['k3.1-pro'] })
  /** @type {string[]} */
  const resolved = []
  const resolveKey = h.pool.resolveKey
  const binding = await h.pool.acquire({ model: 'kimi-for-coding' })
  for (let i = 0; i < 3; i += 1) { resolved.push(await resolveKey(binding.accountId)); if (i === 1) await h.setKey(binding.accountId, 'sk-kimi-FAKE-rotated-0000000000') }
  assert.deepEqual(resolved, [h.keys[0], h.keys[0], 'sk-kimi-FAKE-rotated-0000000000'])
  await h.pool.commit(binding.bindingId)
  await h.pool.release(binding.bindingId)
  assert.deepEqual(h.selector.stats(), { bindings: 0, cursors: 0, cooldowns: 0 })
  await assert.rejects(h.pool.acquire({ model: 'k3.1-pro' }), { code: 'UNKNOWN_MODEL' })
  await assert.rejects(h.pool.acquire({ model: 'k3' }), { code: 'MODEL_NO_ALLOWED_ACCOUNT' })
  assert.deepEqual(await h.pool.usableModels(['kimi-for-coding', 'k3', 'k3.1-pro']), ['kimi-for-coding'])
  // reportAuthLost 照原样交给宿主（宿主把它记进读数，面板标「需更换 key」）。
  await h.pool.reportAuthLost(h.ids[1], 'key 被拒（HTTP 401）')
  assert.deepEqual(h.authLost, [[h.ids[1], 'key 被拒（HTTP 401）']])
})

test('CredentialKeyPool：只认这一家、这个池的 key 账号；凭据服务不在或抛错时也是 MISSING_CREDENTIAL，不带原话', async (t) => {
  const h = await credentialPool(t, { keys: 1, current: 0, autoSwitch: true })
  const broken = new CredentialKeyPool({
    provider: 'kimi', pool: 'key', selector: h.selector,
    accounts: () => [{ provider: 'kimi', accountId: h.ids[0], identity: 'ref:' + REFS[0], label: REFS[0], enabled: true, pinned: true, multiplier: 1, source: { kind: 'credential-ref', ref: REFS[0] }, createdAt: 1 },
      { provider: 'deepseek', accountId: 'dddddddddddd', identity: 'ref:DEEPSEEK_API_KEY', label: 'DEEPSEEK_API_KEY', enabled: true, pinned: false, multiplier: 1, source: { kind: 'credential-ref', ref: 'DEEPSEEK_API_KEY' }, createdAt: 2 }],
    candidates: () => [],
    credentials: () => ({ resolve: async (ref) => { throw new Error('凭据库读 ' + ref + ' 失败') } }),
    allowlist: () => ({}), limits: () => ({}), isModelEnabled: () => true, reportAuthLost: async () => {},
  })
  for (const accountId of [h.ids[0], 'dddddddddddd']) {
    const error = await broken.resolveKey(accountId).then(() => null, (/** @type {any} */ caught) => caught)
    assert.equal(error?.code, 'MISSING_CREDENTIAL')
    assert.ok(!String(error?.message).includes(REFS[0]) && !String(error?.message).includes('DEEPSEEK'))
  }
  assert.deepEqual((await broken.accounts()).map((entry) => entry.accountId), [h.ids[0]])
  const absent = new CredentialKeyPool({
    provider: 'kimi', pool: 'key', selector: h.selector, accounts: () => [], candidates: () => [], credentials: () => undefined,
    allowlist: () => ({}), limits: () => ({}), isModelEnabled: () => true, reportAuthLost: async () => {},
  })
  await assert.rejects(absent.resolveKey(h.ids[0]), { code: 'MISSING_CREDENTIAL' })
  assert.deepEqual(await absent.usableModels(['kimi-for-coding']), [])
})
