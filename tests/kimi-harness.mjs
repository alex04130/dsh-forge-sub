// Kimi key 池测试共用的台子：真实的状态文件（临时目录）+ 假凭据库、假时钟、假的 /usages。
// 没有一样东西连 Kimi：服务的 fetch 只答假读数；台子活着的时候 globalThis.fetch 换成一调就抛错的函数，哪里漏了注入就当场报错。
// key 都是编的（sk-kimi-FAKE-…）。不是测试文件本身（npm test 只跑 tests/*.test.mjs）。
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createService } from '../host/service.js'
import { DEFAULTS } from '../host/config.js'
import { KEY_PROVIDERS, KIMI_USAGE_URL, DEEPSEEK_BALANCE_URL, OPENCODE_USAGE_URL } from '../providers/key/index.js'
import { openState } from '../store/state.js'
import { accountIdFor } from '../core/ids.js'

export const START = Date.parse('2026-12-05T10:00:00Z')
export const MINUTE = 60_000
/** Kimi 的六个凭据引用名（providers/key 的 KEY_PROVIDERS.kimi）。 */
export const KIMI_REFS = KEY_PROVIDERS.kimi.credentialRefs
/** 引用名 → Kimi key 账号的 id（和发现逻辑一样：'ref:' + 引用名）。 @param {string} ref */
export const kimiId = (ref) => accountIdFor('kimi', 'ref:' + ref)
/** 编的 key：带上 BAD 的被假上游当成被拒的 key（401）。 @param {string} tag */
export const fakeKey = (tag) => 'sk-kimi-FAKE-' + tag + '-0000000000000000'

/**
 * @typedef {{
 *   secrets?: Record<string, string>,
 *   files?: { accounts?: unknown, settings?: unknown, selection?: unknown, readings?: unknown },
 *   readOnlyCredentials?: boolean,
 *   deps?: Record<string, unknown>,
 * }} HarnessOptions
 *   deps：另外交给 createService 的依赖（如插件入口给的 kimiCatalog、kimiStatus）。
 */

/**
 * 搭一个服务；reload() 照「DSH 重启、插件重新加载」再起一个：同一个状态目录、同一个凭据库，先把上一个的写盘落定。
 * @param {import('node:test').TestContext} t
 * @param {HarnessOptions} [options]
 */
export async function kimiService(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-kimi-'))
  const guard = globalThis.fetch
  /** @type {string[]} */
  const leaked = []
  globalThis.fetch = /** @type {typeof fetch} */ (async (url) => { leaked.push(String(url)); throw new TypeError('测试里不许联网') })
  await mkdir(dir, { recursive: true })
  for (const [name, value] of Object.entries(options.files ?? {})) {
    if (value !== undefined) await writeFile(join(dir, name + '.json'), JSON.stringify(value, null, 2) + '\n')
  }
  const clock = { now: START }
  /** @type {Record<string, string>} */
  const secrets = { ...(options.secrets ?? {}) }
  /** 每次 onAccountsChanged 的那一家。 @type {string[]} */
  const notified = []
  /** 发给假上游的请求：[地址, 用的 key]。 @type {Array<[string, string]>} */
  const fetched = []
  /** @type {Array<unknown[]>} */
  const warnings = []

  /** @type {typeof fetch} */
  const upstream = async (url, init) => {
    const auth = String(/** @type {Record<string, string>} */ (init?.headers ?? {}).authorization ?? '')
    const key = auth.replace(/^Bearer /, '')
    fetched.push([String(url), key])
    if (key.includes('BAD')) return Response.json({ error: { message: 'invalid key' } }, { status: 401 })
    if (String(url) === KIMI_USAGE_URL) return Response.json({ usages: { limit_5h: { used_ratio: 0.1, reset_time: '2026-12-05T13:00:00Z' }, limit_7d: { used_ratio: 0.2, reset_time: '2026-12-10T00:00:00Z' } } })
    if (String(url) === DEEPSEEK_BALANCE_URL) return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '1.00', granted_balance: '0', topped_up_balance: '1.00' }] })
    if (String(url) === OPENCODE_USAGE_URL) return Response.json({ usage: { weekly: { percent: 10, status: 'ok' } } })
    throw new TypeError('假上游不认识这个地址：' + String(url))
  }

  const credentials = () => ({
    /** @param {string} ref */
    resolve: async (ref) => (secrets[ref] === undefined ? undefined : { value: secrets[ref] }),
    ...(options.readOnlyCredentials === true ? {} : {
      /** @param {string} ref @param {string} value */
      set: async (ref, value) => { secrets[ref] = value },
      /** @param {string} ref */
      unset: async (ref) => { delete secrets[ref] },
    }),
  })

  /** @type {Awaited<ReturnType<typeof openState>>[]} */
  const opened = []
  async function start() {
    const state = await openState({ stateDir: dir, now: () => clock.now })
    opened.push(state)
    const service = createService({
      state,
      now: () => clock.now,
      keyProviders: KEY_PROVIDERS,
      runtimeProviders: {},
      credentials,
      accountsDir: join(dir, 'accounts'),
      llm: () => undefined,
      fetch: upstream,
      logger: { warn: (...args) => { warnings.push(args) } },
      config: DEFAULTS,
      version: '0.0.0-test',
      onAccountsChanged: (provider) => { notified.push(provider) },
      ...(options.deps ?? {}),
    })
    return { state, service, api: service.api }
  }

  let current = await start()
  t.after(async () => {
    globalThis.fetch = guard
    await new Promise((resolve) => setTimeout(resolve, 20))
    for (const state of opened) await state.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  return {
    dir,
    clock,
    secrets,
    notified,
    fetched,
    warnings,
    leaked,
    get state() { return current.state },
    get service() { return current.service },
    get api() { return current.api },
    /** 落定这一个的写盘，再按同一个状态目录起一个新的（加载时的那些步骤再走一遍）。 */
    async reload() {
      await current.state.flush()
      current = await start()
      return current
    },
  }
}

/**
 * Kimi key 账号的一条登记（和发现逻辑写的一样，名字缺省是引用名）。
 * @param {string} ref
 * @param {{ label?: string, enabled?: boolean, pinned?: boolean, createdAt?: number }} [fields]
 */
export function kimiRecord(ref, fields = {}) {
  return {
    provider: 'kimi', accountId: kimiId(ref), identity: 'ref:' + ref, label: fields.label ?? ref,
    enabled: fields.enabled ?? true, pinned: fields.pinned ?? false, multiplier: 1,
    source: { kind: 'credential-ref', ref }, createdAt: fields.createdAt ?? 1,
  }
}
