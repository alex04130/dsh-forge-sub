// ChatGPT 原生接入（常规登录）的贯通测试：真实的服务层与状态文件（临时目录）+ 假的 OpenAI（fetch 是假的，不联网）。
//   - 登录经服务层（OAuth 贴回）：凭据包只进凭据库，账号进常规池 codex 并成为当前；同一个人再登录并进同一个账号；
//     重新登录换了人被拒、凭据不变。
//   - 模型路由 forge-chatgpt-codex：块的形状与用量、请求头与体、提交在第一个内容块、每步释放；出内容前失败照自动切换换号，
//     关掉就不换；出内容后不换号；401 刷新后重发；响应头额度限频进读数；移除正在刷新的账号。
//   - 额度读数的节奏：wham/usage 后台最多每 5 分钟一次；响应头确认过的读数从确认那一刻起算新鲜；面板的刷新立刻读。
//   - leader 接口、不换号的池（SIWC 的规矩，用假记录测适配器的那一半）、插件入口的登记与 models-updated。
//   - 发的 Codex 版本号跟着正式发布走（假的 npm 与假的计时器）：推理、目录、额度都现取生效的版本，换了版本就按新版本重读目录。
//   - 任何地方都不出现令牌、授权码、贴回地址：盘点、状态文件、日志、登录视图、错误信息。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { createService } from '../host/service.js'
import { routeTable, toFetchHandler, BASE } from '../host/routes.js'
import { normalizeConfig } from '../host/config.js'
import { KEY_PROVIDERS } from '../providers/key/index.js'
import { createRuntimeProviders } from '../providers/runtime/index.js'
import { accountIdFor } from '../core/ids.js'
import { openState, upsertDiscovered } from '../store/state.js'
import { createChatgptProvider, createCodexVersionSource, buildCodexBundle, parseCodexBundle, ChatgptWireError, CODEX_ROUTE, CODEX_ROUTE_NAME, CODEX_DIST_TAGS_URL, RETRY_POLICY } from '../providers/chatgpt/index.js'
import { PLUGIN_VERSION } from '../providers/chatgpt/wire.js'
import { AUTH_COOLDOWN_MS } from '../core/selection.js'
import { NO_CLAUDE_SDK, NO_RUNTIME_COMMANDS, isolateRuntimes } from './kimi-harness.mjs'

// 防线：哪一处忘了注入 fetch，都在这里失败，而不是真的连到 OpenAI。
globalThis.fetch = () => { throw new Error('测试里不许真的联网') }

const AUTH = 'https://auth.openai.com'
const BACKEND = 'https://chatgpt.com/backend-api'
const AUTH_CLAIM = 'https://api.openai.com/auth'
const MODEL = 'gpt-6.2-sol'
const tick = (ms = 2) => new Promise((resolve) => setTimeout(resolve, ms))
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
let mintSeq = 0
/** 一个像 JWT 的令牌（不验签，只要载荷能读）。 */
const jwt = (claims) => b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ ...claims, n: ++mintSeq }) + '.sig' + mintSeq

const WHO_A = Object.freeze({ accountId: 'acc-a-0001', userId: 'user-a', email: 'a@example.com', plan: 'plus' })
const WHO_B = Object.freeze({ accountId: 'acc-b-0002', userId: 'user-b', email: 'b@example.com', plan: 'pro' })

const MODEL_ROWS = [
  { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', context_window: 500000, default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }], visibility: 'list', use_responses_lite: true, priority: 1 },
  { slug: 'gpt-hidden', display_name: 'Hidden', visibility: 'hide', priority: 2 },
  { slug: 'gpt-5.5', display_name: 'GPT-5.5', context_window: 272000, visibility: 'list', use_responses_lite: false, priority: 5 },
]
const USAGE = { input_tokens: 120, input_tokens_details: { cached_tokens: 64 }, output_tokens: 12, output_tokens_details: { reasoning_tokens: 4 }, total_tokens: 132 }
const resetIn = (seconds) => Math.floor(Date.now() / 1000) + seconds
/** wham/usage 的一次回答：5 小时窗口与周窗口。 */
const whamUsage = (primary = 12, secondary = 40) => ({
  plan_type: 'plus',
  rate_limit: {
    allowed: true, limit_reached: false,
    primary_window: { used_percent: primary, limit_window_seconds: 18000, reset_after_seconds: 3600, reset_at: resetIn(3600) },
    secondary_window: { used_percent: secondary, limit_window_seconds: 604800, reset_after_seconds: 86400, reset_at: resetIn(86400) },
  },
  credits: { has_credits: false, unlimited: false, balance: '0' },
})
/** 推理响应头里的额度（Codex 的 x-codex-*）。 */
const quotaHeaders = (primary, secondary = 40) => ({
  'x-codex-primary-used-percent': String(primary), 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': String(resetIn(3600)),
  'x-codex-secondary-used-percent': String(secondary), 'x-codex-secondary-window-minutes': '10080', 'x-codex-secondary-reset-at': String(resetIn(86400)),
})

/** SSE 响应体：每个事件一帧。 */
const sse = (events, headers = {}) => new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), { headers: { 'content-type': 'text/event-stream', ...headers } })
const created = { type: 'response.created', response: { id: 'resp_1', status: 'in_progress', output: [] } }
const textTurn = (text) => [
  created,
  { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } },
  { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text },
  { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] } },
  { type: 'response.completed', response: { id: 'resp_1', status: 'completed', model: MODEL, output: [], usage: USAGE } },
]
const toolTurn = [
  created,
  { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } },
  { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', output_index: 0, summary_index: 0, delta: 'Need the weather' },
  { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Need the weather' }], encrypted_content: 'ENC-BLOB-1' } },
  { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_weather', arguments: '' } },
  { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '{"city":"Paris"}' },
  { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}', status: 'completed' } },
  { type: 'response.completed', response: { id: 'resp_1', status: 'completed', model: MODEL, output: [], usage: USAGE } },
]
/** 一次空回答：只有用量，没有任何内容（翻译层先交出用量、再报 EMPTY_RESPONSE）。 */
const emptyTurn = [created, { type: 'response.completed', response: { id: 'resp_e', status: 'completed', model: MODEL, output: [], usage: USAGE } }]

/**
 * 假的 OpenAI：授权码换令牌、一次性的 refresh token（用过即作废）、注销，以及只认自己发出的 access token 与对应
 * chatgpt-account-id 的订阅后端（模型目录、wham/usage、codex/responses；请求体按 zstd 解开）。
 * 记下每个请求与发出去的每一个秘密（测试最后在各处搜它们）。
 */
function fakeOpenAI() {
  const state = {
    /** 后端认的 access token → 账号。 @type {Map<string, typeof WHO_A>} */
    valid: new Map(),
    /** 还没用过的 refresh token → 账号。 @type {Map<string, typeof WHO_A>} */
    refresh: new Map(),
    requests: /** @type {Array<{ url: string, method: string, headers: Record<string, string>, body?: string }>} */ ([]),
    issued: /** @type {string[]} */ ([]),
    refreshes: 0,
    revoked: /** @type {string[]} */ ([]),
    /** 不为 null 时，刷新请求等它放行才应答。 @type {Promise<unknown> | null} */
    hold: null,
    nextLogin: WHO_A,
    /** /codex/responses 的应答队列。 @type {Array<(request: { body: any, token: string, who: typeof WHO_A, headers: Record<string, string> }) => Response>} */
    responses: [],
    /** /codex/models 的应答；version 是地址里的 client_version（缺省只认 Codex 的 0.172.0，别的版本回空目录，同真实后端对过低版本的回答）。 */
    models: (/** @type {typeof WHO_A} */ _who, /** @type {string} */ version) => Response.json({ models: version === '0.172.0' ? MODEL_ROWS : [] }),
    usage: (/** @type {typeof WHO_A} */ _who) => Response.json(whamUsage()),
  }
  /** @param {typeof WHO_A} who */
  const mint = (who) => {
    const access = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, [AUTH_CLAIM]: { chatgpt_account_id: who.accountId } })
    const refresh = 'RT-SECRET-' + who.userId + '-' + (++mintSeq) + '-' + 'r'.repeat(24)
    state.valid.set(access, who)
    state.refresh.set(refresh, who)
    state.issued.push(access, refresh)
    return { access_token: access, refresh_token: refresh, expires_in: 3600, token_type: 'Bearer' }
  }
  /** @param {typeof WHO_A} who */
  const idToken = (who) => {
    const token = jwt({ email: who.email, [AUTH_CLAIM]: { chatgpt_account_id: who.accountId, chatgpt_user_id: who.userId, chatgpt_plan_type: who.plan } })
    state.issued.push(token)
    return token
  }
  const fetch = async (/** @type {any} */ url, /** @type {any} */ init = {}) => {
    const href = String(url)
    const method = init.method ?? 'GET'
    const headers = Object.fromEntries(new Headers(init.headers).entries())
    /** @type {string | undefined} */
    let body
    if (init.body !== undefined && init.body !== null) {
      const raw = Buffer.from(typeof init.body === 'string' ? init.body : init.body)
      body = headers['content-encoding'] === 'zstd' ? zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8')
    }
    state.requests.push({ url: href, method, headers, ...(body === undefined ? {} : { body }) })
    if (href === AUTH + '/oauth/token' && method === 'POST') {
      if ((headers['content-type'] ?? '').includes('application/json')) {
        const json = JSON.parse(body ?? '{}')
        state.refreshes += 1
        if (state.hold !== null) await state.hold
        const who = state.refresh.get(json.refresh_token)
        if (who === undefined) return Response.json({ error: 'invalid_grant', error_description: 'refresh token was already used' }, { status: 400 })
        state.refresh.delete(json.refresh_token)
        return Response.json(mint(state.nextRefreshAs ?? who))
      }
      const form = new URLSearchParams(body)
      if (form.get('grant_type') === 'authorization_code') {
        const who = state.nextLogin
        return Response.json({ ...mint(who), id_token: idToken(who) })
      }
    }
    if (href === AUTH + '/oauth/revoke' && method === 'POST') {
      state.revoked.push(JSON.parse(body ?? '{}').token)
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (href.startsWith(BACKEND + '/')) {
      const token = (headers.authorization ?? '').replace(/^Bearer /, '')
      const who = state.valid.get(token)
      if (who === undefined) return Response.json({ detail: 'Unauthorized' }, { status: 401 })
      if (headers['chatgpt-account-id'] !== who.accountId) return Response.json({ detail: { code: 'invalid_workspace_selected' } }, { status: 403 })
      const path = href.slice(BACKEND.length)
      const listing = /^\/codex\/models\?client_version=(\d+\.\d+\.\d+)$/.exec(path)
      if (listing !== null && method === 'GET') return state.models(who, listing[1])
      if (path === '/wham/usage' && method === 'GET') return state.usage(who)
      if (path === '/codex/responses' && method === 'POST') {
        const next = state.responses.shift()
        if (next === undefined) throw new Error('测试没有准备这次 /codex/responses 的应答')
        return next({ body: JSON.parse(body ?? '{}'), token, who, headers })
      }
    }
    throw new TypeError('fetch failed: 假的 OpenAI 不认识 ' + method + ' ' + href)
  }
  return { fetch, state: /** @type {typeof state & { nextRefreshAs?: typeof WHO_A }} */ (state), mint }
}

/** 插件入口给适配器的那几个方法的同样包装，外加调用记录。 */
function hostOf(native, calls) {
  const log = (name, fn) => async (...args) => { calls.push(name); return fn(...args) }
  return {
    accounts: log('accounts', native.accounts),
    accessor: log('accessor', native.accessor),
    usableModels: log('usableModels', native.usableModels),
    acquire: log('acquire', native.acquire),
    failBeforeOutput: log('failBeforeOutput', native.failBeforeOutput),
    failAfterOutput: log('failAfterOutput', native.failAfterOutput),
    commit: log('commit', native.commit),
    release: log('release', native.release),
    cooldowns: log('cooldowns', native.cooldowns),
    reportAuthLost: log('reportAuthLost', native.reportAuthLost),
    reportQuota: log('reportQuota', native.reportQuota),
  }
}

/** DSH 凭据库的替身：记下每次写入。 @param {Record<string, string>} secrets */
function credentialStore(secrets) {
  const log = []
  return {
    log,
    api: {
      resolve: async (ref) => (secrets[ref] === undefined ? undefined : { value: secrets[ref], source: 'file' }),
      set: async (ref, value) => { log.push('set ' + ref); secrets[ref] = value },
      unset: async (ref) => { log.push('unset ' + ref); delete secrets[ref] },
    },
  }
}

/**
 * @param {any} t
 * @param {{ adapter?: Record<string, unknown>, provider?: Record<string, unknown> }} [options]
 *   provider：另交给 createChatgptProvider 的参数（例如 codexVersion）
 */
async function harness(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-chatgpt-'))
  const clock = { now: Date.now() }
  const openai = fakeOpenAI()
  /** DSH 凭据库里的值。 @type {Record<string, string>} */
  const secrets = {}
  const store = credentialStore(secrets)
  const warnings = []
  const logger = { warn: (...args) => warnings.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' ')) }
  const chatgpt = createChatgptProvider({ fetch: openai.fetch, logger, now: () => clock.now, tokenOptions: { sleep: async () => {} }, loginOptions: { sleep: async () => {} }, ...(options.provider ?? {}) })
  // 插件入口用的就是这一份：runtime 供应商表里的 chatgpt 条目就是原生的那一个。
  const runtime = createRuntimeProviders({ chatgpt: chatgpt.runtime, commands: NO_RUNTIME_COMMANDS, loadClaudeSdk: NO_CLAUDE_SDK }).chatgpt
  assert.equal(runtime, chatgpt.runtime)
  const state = await openState({ stateDir: dir, now: () => clock.now })
  const changed = []
  const service = createService({
    state,
    now: () => clock.now,
    keyProviders: KEY_PROVIDERS,
    runtimeProviders: { chatgpt: runtime },
    credentials: () => store.api,
    accountsDir: join(dir, 'accounts'),
    llm: () => undefined,
    fetch: async () => { throw new Error('key 型供应商在这里用不到') },
    logger,
    config: normalizeConfig({}).value,
    onAccountsChanged: (provider) => changed.push(provider),
  })
  const calls = []
  const adapter = chatgpt.createAdapter({ host: hostOf(service.native, calls), logger, ...(options.adapter ?? {}) })
  t.after(async () => {
    await tick(20)
    await state.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  return { dir, clock, openai, secrets, store, warnings, chatgpt, state, service, api: service.api, native: service.native, adapter, calls, changed }
}

/** 等一次登录拿到授权链接（驱动是异步起来的）。 */
async function pendingLogin(h, started) {
  let view = started.login
  for (let i = 0; i < 200 && view.url === undefined; i++) { await tick(); view = (await h.api.loginStatus({ id: view.id })).login }
  assert.equal(view.state, 'pending')
  return view
}

/** 轮询到登录结束。 */
async function finished(h, id) {
  for (let i = 0; i < 400; i++) {
    const view = (await h.api.loginStatus({ id })).login
    if (['authorized', 'failed', 'cancelled', 'expired'].includes(view.state)) return view
    await tick()
  }
  throw new Error('登录没有结束')
}

/**
 * 经面板走一次「OAuth 登录」：拿授权链接，假装浏览器在别处同意后停在 localhost:1455，把地址栏整段贴回。
 * @param {any} h @param {typeof WHO_A} who @param {Record<string, unknown>} [body] 例如 { accountId } 是重新登录
 */
async function login(h, who, body = { provider: 'chatgpt' }) {
  h.openai.state.nextLogin = who
  const view = await pendingLogin(h, await h.api.loginStart(body))
  const state = new URL(view.url).searchParams.get('state')
  const code = 'AUTHCODE-SECRET-' + (++mintSeq) + '-' + 'c'.repeat(16)
  const callbackUrl = `http://localhost:1455/auth/callback?code=${code}&state=${state}`
  h.openai.state.issued.push(code, callbackUrl)
  const submitted = await h.api.loginSubmit({ id: view.id, callbackUrl })
  assert.equal(submitted.login.state, 'verifying')
  return finished(h, view.id)
}

const recordOf = (h, accountId) => h.state.accounts.get().accounts.find((account) => account.accountId === accountId)
const storedBundle = (h, accountId) => {
  const record = recordOf(h, accountId)
  return { ref: record.source.tokenRef, bundle: parseCodexBundle(h.secrets[record.source.tokenRef]) }
}
const chatgptOf = (inventory) => inventory.providers.find((provider) => provider.id === 'chatgpt')
const user = (text, id = 'u1') => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const system = { id: 's0', role: 'system', content: [{ type: 'text', text: 'You are terse.' }], source: { kind: 'system' } }
const TOOLS = [{ name: 'get_weather', description: 'Weather for a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }]
const responsesCalls = (h) => h.openai.state.requests.filter((request) => request.url === BACKEND + '/codex/responses')
const request = (overrides = {}) => ({ provider: CODEX_ROUTE, model: MODEL, messages: [user('hi')], ...overrides })

/** 读完一次流；出错时把已经拿到的块和错误一起交回。 */
async function collect(iterable) {
  const chunks = []
  try {
    for await (const chunk of iterable) chunks.push(chunk)
    return { chunks }
  } catch (error) {
    return { chunks, error }
  }
}

/** 照 DSH 组装器的最小规则把块拼成助手消息的内容：每个块以它的 block-end 为准。 */
function assemble(chunks) {
  const content = chunks.filter((chunk) => chunk.type === 'block-end').sort((a, b) => a.index - b.index).map((chunk) => chunk.block)
  return { content, finish: chunks.find((chunk) => chunk.type === 'finish') }
}

/** 状态目录里的每个文件（含读不出的留底）。 */
async function stateFiles(dir) {
  const texts = []
  for (const name of await readdir(dir)) {
    const path = join(dir, name)
    if ((await stat(path)).isFile()) texts.push(await readFile(path, 'utf8'))
  }
  return texts.join('\n')
}

/** 一处地方不许出现任何一个发出去的秘密。 @param {any} h @param {unknown} value @param {string} where */
function assertNoSecrets(h, value, where) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  for (const secret of h.openai.state.issued) assert.ok(!text.includes(secret), `${where} 里出现了秘密`)
  // 令牌的特征也不许出现（包括没登记进 issued 的）。
  assert.ok(!/RT-SECRET-|AUTHCODE-SECRET-|eyJ[A-Za-z0-9_-]{10,}\.eyJ/.test(text), `${where} 里出现了令牌样的东西`)
}

// ── 登录 ──────────────────────────────────────────────────────────────────────

test('登录经服务层（OAuth 贴回）：凭据包只进凭据库、账号进常规池并成为当前、第一次读数来自 wham/usage；同一个人再登录并进同一个账号；换了人的重新登录被拒', async (t) => {
  const h = await harness(t)
  const before = chatgptOf(await h.api.inventory())
  assert.deepEqual(before.login.methods, [
    { id: 'codex-browser', label: 'OAuth 登录', kind: 'oauth', pool: 'codex' },
    { id: 'codex-device', label: '设备码登录', kind: 'device', pool: 'codex' },
  ])
  assert.deepEqual(before.pools, [{ id: 'codex', name: 'ChatGPT（常规登录）', route: CODEX_ROUTE, rotation: 'auto', current: null }])

  // 登录视图带着这种方式的说明与它进的池；授权链接是 Codex 的 client、本插件的 originator、localhost:1455。
  h.openai.state.nextLogin = WHO_A
  const started = await h.api.loginStart({ provider: 'chatgpt' })
  const view = await pendingLogin(h, started)
  assert.equal(view.method, 'codex-browser')
  assert.equal(view.pool, 'codex')
  assert.match(view.hint, /localhost:1455/)
  assert.equal(view.acceptsCallback, true)
  const authorize = new URL(view.url)
  assert.deepEqual([authorize.origin + authorize.pathname, authorize.searchParams.get('client_id'), authorize.searchParams.get('originator'), authorize.searchParams.get('redirect_uri')],
    [AUTH + '/oauth/authorize', 'app_EMoamEEZ73f0CkXaXp7hrann', 'forge_subscription', 'http://localhost:1455/auth/callback'])
  // 不是这次登录的地址：400，原因是固定的话，登录还在等。
  await assert.rejects(Promise.resolve().then(() => h.api.loginSubmit({ id: view.id, callbackUrl: 'http://localhost:1455/auth/callback?code=AUTHCODE-SECRET-x&state=wrong-state' })), (error) => {
    assert.equal(error.code, 'BAD_REQUEST')
    assert.ok(!error.message.includes('AUTHCODE-SECRET'))
    return true
  })
  await h.api.loginCancel({ id: view.id })

  const done = await login(h, WHO_A)
  assert.equal(done.state, 'authorized', done.message)
  assert.ok(h.changed.includes('chatgpt'))
  const inventory = chatgptOf(done.inventory)
  const account = inventory.accounts.find((entry) => entry.accountId === done.accountId)
  assert.deepEqual([account.email, account.plan, account.auth, account.origin, account.pool, account.pinned, account.quotaSource], ['a@example.com', 'plus', 'codex-browser', 'managed', 'codex', true, 'live'])
  assert.deepEqual(account.windows.map((window) => [window.kind, window.usedPercent]), [['5h', 12], ['weekly', 40]])
  assert.deepEqual(inventory.pools, [{ id: 'codex', name: 'ChatGPT（常规登录）', route: CODEX_ROUTE, rotation: 'auto', current: done.accountId }])
  assert.ok(account.actions.includes('relogin') && account.actions.includes('unpin') && account.actions.includes('remove'))

  // 凭据包只在凭据库里；登记表里只有引用名与池。第一个进池的号被设为当前，记了一条 by login 的切号记录。
  const { ref, bundle } = storedBundle(h, done.accountId)
  assert.match(ref, /^FORGE_SUBSCRIPTION_CHATGPT_[0-9A-F]{12}$/)
  assert.deepEqual([bundle.chatgptAccountId, bundle.chatgptUserId, bundle.email, bundle.plan], [WHO_A.accountId, WHO_A.userId, WHO_A.email, WHO_A.plan])
  await h.state.flush()
  const file = JSON.parse(await readFile(join(h.dir, 'accounts.json'), 'utf8'))
  const record = file.accounts.find((entry) => entry.accountId === done.accountId)
  assert.deepEqual(record.source, { kind: 'runtime-slot', slot: record.source.slot, auth: 'codex-browser', managed: true, tokenRef: ref, pool: 'codex' })
  assert.deepEqual(file.switches.map((entry) => [entry.by, entry.pool, entry.from, entry.to]), [['login', 'codex', null, done.accountId]])
  // wham/usage 带的是推理同一组身份头。
  const usage = h.openai.state.requests.find((entry) => entry.url === BACKEND + '/wham/usage')
  assert.deepEqual([usage.headers['chatgpt-account-id'], usage.headers.originator, usage.headers.version, usage.headers['user-agent'].startsWith('forge_subscription/')], [WHO_A.accountId, 'forge_subscription', '0.172.0', true])

  // 同一个人新增登录：并进已有的那个账号（换上新凭据），不登记第二个。
  const again = await login(h, WHO_A)
  assert.equal(again.state, 'authorized', again.message)
  assert.equal(again.accountId, done.accountId)
  assert.equal(chatgptOf(await h.api.inventory()).accounts.length, 1)
  const rotated = storedBundle(h, done.accountId).bundle
  assert.notEqual(rotated.refreshToken, bundle.refreshToken)

  // 给这个账号重新登录，却登进了另一个人：拒绝，凭据库原样不动；新拿到的那组令牌注销一次。
  const before2 = h.secrets[ref]
  const wrong = await login(h, WHO_B, { accountId: done.accountId })
  assert.equal(wrong.state, 'failed')
  assert.match(wrong.message, /另一个 ChatGPT 账号/)
  assert.equal(h.secrets[ref], before2)
  assert.equal(h.openai.state.revoked.length, 1)
  assert.ok(h.openai.state.revoked[0].startsWith('RT-SECRET-user-b-'))
  assert.equal(chatgptOf(await h.api.inventory()).accounts.length, 1)

  // 哪里都没有令牌、授权码、贴回地址。
  await h.state.flush()
  assertNoSecrets(h, await stateFiles(h.dir), '状态文件')
  assertNoSecrets(h, await h.api.inventory(), '盘点')
  assertNoSecrets(h, [done, again, wrong], '登录视图')
  assertNoSecrets(h, h.warnings, '日志')
})

test('移除：凭据删掉、令牌管理忘掉它、用删之前的 refresh token 注销；正在跑的刷新回来也写不回去，那一步不在已移除的账号上发请求', async (t) => {
  const h = await harness(t)
  const a = await login(h, WHO_A)
  const { ref, bundle } = storedBundle(h, a.accountId)
  // 令牌快到期（撑不过一次刷新的总时限）：这一步要等刷新。刷新在服务端卡住。
  h.secrets[ref] = buildCodexBundle({ ...bundle, expiresAt: h.clock.now + 20_000 })
  let release = () => {}
  h.openai.state.hold = new Promise((resolve) => { release = resolve })
  const refreshesBefore = h.openai.state.refreshes
  const step = collect(h.adapter.stream(request({ sessionId: 'sess-remove' })))
  for (let i = 0; i < 200 && h.openai.state.refreshes === refreshesBefore; i++) await tick()
  assert.equal(h.openai.state.refreshes, refreshesBefore + 1)
  assert.equal(h.chatgpt.tokens.inspect(a.accountId).refreshing, true)

  const removed = await h.api.accountAction('remove', { accountId: a.accountId })
  assert.deepEqual(removed.revoke, { ok: true })
  assert.deepEqual(h.openai.state.revoked, [bundle.refreshToken])
  assert.equal(h.secrets[ref], undefined)
  assert.deepEqual(h.native.accounts('chatgpt', 'codex'), [])
  assert.equal(chatgptOf(removed.inventory).accounts.length, 0)

  // 刷新放行：服务端轮换出一对新的，但凭据库里那一条已经删了，令牌管理不写回去；这个账号的内存状态随刷新结束一起丢掉。
  release()
  h.openai.state.hold = null
  const outcome = await step
  assert.equal(outcome.error?.code, 'AUTH')
  for (let i = 0; i < 50 && h.chatgpt.tokens.size() > 0; i++) await tick()
  assert.equal(h.secrets[ref], undefined)
  assert.deepEqual(Object.keys(h.secrets), [])
  assert.equal(h.store.log.filter((entry) => entry === 'set ' + ref).length, 1, '只有登录那一次写过：刷新轮换出的那一对没有写回')
  assert.equal(h.store.log.at(-1), 'unset ' + ref)
  assert.deepEqual(h.chatgpt.sizes(), { tokens: 0, catalog: 0 })
  assert.equal(responsesCalls(h).length, 0)
  assert.equal(h.native.stats().bindings, 0)
  assert.equal(h.native.stats().headerQuota, 0)
  assertNoSecrets(h, h.warnings, '日志')
})

// ── 模型路由 ──────────────────────────────────────────────────────────────────

test('路由 forge-chatgpt-codex：目录、模型信息、块的形状与用量、请求头与体；系统文字进开头的 developer、工具在 additional_tools；推理照原样回放；提交在第一个内容块、每步释放', async (t) => {
  const h = await harness(t)
  const a = await login(h, WHO_A)
  assert.deepEqual(h.adapter.providerInfo(CODEX_ROUTE), { id: CODEX_ROUTE, name: 'forge-chatgpt' })
  assert.equal(h.adapter.providerRetryPolicy(CODEX_ROUTE), RETRY_POLICY)
  assert.deepEqual((await h.adapter.listModels(CODEX_ROUTE)).map((model) => [model.id, model.name]), [['gpt-6.2-sol', 'GPT-6.2-Sol'], ['gpt-5.5', 'GPT-5.5']])
  const info = await h.adapter.resolveModel(CODEX_ROUTE, MODEL)
  assert.deepEqual(info, {
    provider: CODEX_ROUTE, id: MODEL, name: 'GPT-6.2-Sol', inputModalities: ['text'], context: { contextWindow: 500000 },
    reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
  })
  // 面板的模型目录带真实的档位与缺省档；这条线不收温度与输出上限。
  const row = (await h.api.models()).providers.find((p) => p.id === 'chatgpt').models.find((m) => m.id === MODEL)
  assert.deepEqual([row.efforts, row.defaultEffort, row.supports.temperature, row.supports.maxOutput], [['low', 'medium', 'high'], 'low', false, false])
  // 认不出的模型也有上下文窗口（没有它 DSH 切不过来）；不声明 defaultMaxTokens（这条线不收输出上限）。
  const unknown = await h.adapter.resolveModel(CODEX_ROUTE, 'gpt-unknown')
  assert.deepEqual([unknown.context.contextWindow, 'defaultMaxTokens' in unknown], [272000, false])
  // 在插件里停用一个模型：路由不再列它，DSH 被通知重新列。
  const changes = h.changed.length
  await h.api.setModel({ provider: 'chatgpt', model: 'gpt-5.5' }, false)
  assert.deepEqual((await h.adapter.listModels(CODEX_ROUTE)).map((model) => model.id), ['gpt-6.2-sol'])
  assert.equal(h.changed.length, changes + 1)
  const catalogReads = h.openai.state.requests.filter((entry) => entry.url.startsWith(BACKEND + '/codex/models')).length

  h.openai.state.responses.push(() => sse(toolTurn))
  const prepared = await h.adapter.prepareCall(CODEX_ROUTE, MODEL)
  const first = await collect(prepared.stream(request({ reasoningEffort: 'high', messages: [system, user('Weather in Paris?')], tools: TOOLS, sessionId: 'sess-1', maxTokens: 4096, temperature: 0.3 })))
  assert.equal(first.error, undefined)
  assert.deepEqual(first.chunks.map((chunk) => chunk.type), ['block-start', 'reasoning-delta', 'block-start', 'tool-call-delta', 'tool-call-delta', 'block-end', 'block-end', 'usage', 'finish'])
  const step1 = assemble(first.chunks)
  assert.deepEqual(step1.finish.reason, { kind: 'tool-calls' })
  assert.deepEqual(step1.content[1], { type: 'tool-call', id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' })
  assert.deepEqual(first.chunks.find((chunk) => chunk.type === 'usage').usage, { inputTokens: 56, outputTokens: 12, cacheReadTokens: 64, reasoningTokens: 4, totalTokens: 132 })

  const call1 = responsesCalls(h)[0]
  const { bundle } = storedBundle(h, a.accountId)
  assert.deepEqual(
    [call1.headers.authorization, call1.headers['chatgpt-account-id'], call1.headers.originator, call1.headers.version, call1.headers.accept, call1.headers['content-encoding'], call1.headers['session-id']],
    ['Bearer ' + bundle.accessToken, WHO_A.accountId, 'forge_subscription', '0.172.0', 'text/event-stream', 'zstd', 'sess-1'],
  )
  assert.ok(call1.headers['user-agent'].startsWith('forge_subscription/'))
  assert.equal(call1.headers['openai-beta'], undefined)
  const body1 = JSON.parse(call1.body)
  assert.equal(body1.input[0].type, 'additional_tools')
  assert.deepEqual(body1.input[1], { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are terse.' }] })
  assert.deepEqual([body1.model, body1.store, body1.stream, body1.prompt_cache_key, body1.tool_choice, body1.parallel_tool_calls, body1.include], [MODEL, false, true, 'sess-1', 'auto', false, ['reasoning.encrypted_content']])
  assert.deepEqual(body1.reasoning, { effort: 'high', summary: 'auto', context: 'all_turns' })
  for (const key of ['instructions', 'tools', 'max_output_tokens', 'temperature', 'previous_response_id']) assert.equal(key in body1, false, key)

  // 第二步：DSH 把工具结果和带 replayState 的助手消息送回来；加密推理带回原条目 id。
  h.openai.state.responses.push(() => sse(textTurn('18°C and sunny.')))
  const assistant = { id: 'a1', role: 'assistant', content: step1.content, source: { kind: 'model', provider: CODEX_ROUTE, model: MODEL, replayState: step1.finish.replayState } }
  const toolResult = { id: 't1', role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: '18°C, sunny' }], source: { kind: 'tool', callId: 'call_1' } }
  const second = await collect(h.adapter.stream(request({ messages: [system, user('Weather in Paris?'), assistant, toolResult], tools: TOOLS, sessionId: 'sess-1', purpose: 'session-title' })))
  assert.equal(second.error, undefined)
  assert.deepEqual(assemble(second.chunks).content, [{ type: 'text', text: '18°C and sunny.' }])
  const replayed = JSON.parse(responsesCalls(h)[1].body).input
  const reasoning = replayed.find((item) => item.type === 'reasoning')
  assert.deepEqual([reasoning.id, reasoning.encrypted_content], ['rs_1', 'ENC-BLOB-1'])
  assert.ok(replayed.some((item) => item.type === 'function_call_output' && item.call_id === 'call_1'))

  // 每一步都拿了选号、在第一个内容块提交、也都释放了；目录没有在请求路径上再读。
  assert.equal(h.calls.filter((name) => name === 'acquire').length, 2)
  assert.equal(h.calls.filter((name) => name === 'commit').length, 2)
  assert.equal(h.calls.filter((name) => name === 'release').length, 2)
  assert.equal(h.openai.state.requests.filter((entry) => entry.url.startsWith(BACKEND + '/codex/models')).length, catalogReads)
  assert.equal(h.native.stats().bindings, 0)
  // 会话游标记下了这个会话在哪个账号上（leader 读得到）。
  assert.deepEqual((await h.api.sessionsByAccount({ provider: 'chatgpt' })).sessions, [{ sessionId: 'sess-1', provider: 'chatgpt', accountId: a.accountId, model: MODEL, pool: 'codex' }])
  assertNoSecrets(h, h.warnings, '日志')
})

test('响应头里的额度进读数：变化明显（≥1 个百分点）就写，变化小的 60 秒内不写；错误响应的头也算', async (t) => {
  const h = await harness(t)
  const a = await login(h, WHO_A)
  const key = 'chatgpt:' + a.accountId
  const reading = () => h.state.readings.get().readings[key]
  const loginAt = reading().fetchedAt
  const step = async (headers, events = textTurn('ok')) => {
    h.openai.state.responses.push(() => sse(events, headers))
    const result = await collect(h.adapter.stream(request()))
    await tick(5)
    return result
  }
  // 登录时 wham/usage 读到 12%：响应头说 20%，写。
  h.clock.now += 1000
  await step(quotaHeaders(20))
  assert.deepEqual(reading().windows.map((window) => [window.kind, window.usedPercent]), [['5h', 20], ['weekly', 40]])
  const wroteAt = reading().fetchedAt
  assert.ok(wroteAt > loginAt)
  // 20.4%：不到一个百分点、又不到 60 秒，不写。
  h.clock.now += 5000
  await step(quotaHeaders(20.4))
  assert.equal(reading().fetchedAt, wroteAt)
  assert.equal(reading().windows[0].usedPercent, 20)
  // 过了 60 秒：同样的读数也写一次（读数别显得过时）。
  h.clock.now += 61_000
  await step(quotaHeaders(20.4))
  assert.equal(reading().fetchedAt, h.clock.now)
  assert.equal(reading().windows[0].usedPercent, 20.4)
  // 撞上用量上限的 429 也带着额度头：照样进读数（100%），这一步按额度失败报出去。
  h.openai.state.responses.push(() => Response.json({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', plan_type: 'plus', resets_at: resetIn(7200) } }, { status: 429, headers: quotaHeaders(100) }))
  const limited = await collect(h.adapter.stream(request()))
  await tick(5)
  assert.equal(limited.error.code, 'ACCOUNT_QUOTA')
  assert.equal(reading().windows[0].usedPercent, 100)
  // 没有额度头的响应不改读数；内存里的比对表只有这一个账号。
  assert.equal(h.native.stats().headerQuota, 1)
  const inventory = chatgptOf(await h.api.inventory())
  assert.equal(inventory.accounts[0].windows[0].usedPercent, 100)
})

test('出内容之前失败：只有用量的空回答也算出内容之前（不换号，主人 2026-12-05）；常规池撞上用量上限照自动切换换号、冷却到真实的重置时刻；出内容之后不换号、不重发；关掉自动切换就不换', async (t) => {
  const h = await harness(t)
  const a = await login(h, WHO_A)
  const b = await login(h, WHO_B)
  // 第一个号是当前号；第二个登录进来时不动当前号。
  assert.equal(chatgptOf(await h.api.inventory()).pools[0].current, a.accountId)
  // 打开这一家的自动切换（缺省是关，主人 2026-12-05；关着的样子见下一条）。只有额度用尽换号（别的失败见上面那张表）。
  await h.api.setAutoSwitch({ provider: 'chatgpt', enabled: true })
  const seen = []

  // a 回一个只有用量、没有内容的空回答：用量块不算内容，不提交、不交出，这一步算出内容之前失败；
  // 空回答不是额度用尽，不换号，EMPTY_RESPONSE 原样交给 DSH（由它的重试策略再试），也不记冷却。
  h.openai.state.responses.push(({ who }) => { seen.push(who.userId); return sse(emptyTurn) })
  const empty = await collect(h.adapter.stream(request({ sessionId: 'sess-2' })))
  assert.equal(empty.error.code, 'EMPTY_RESPONSE')
  assert.deepEqual(empty.chunks, [])
  assert.deepEqual(seen, ['user-a'])
  assert.equal(h.calls.filter((name) => name === 'commit').length, 0)
  assert.equal(h.calls.filter((name) => name === 'failBeforeOutput').length, 1)
  assert.deepEqual(h.native.cooldowns(), [])

  // a 撞上用量上限（429 usage_limit_reached）：换到 b；a 的冷却到真实的重置时刻（不截到 120 秒）。
  const resetsAt = resetIn(7200)
  h.openai.state.responses.push(({ who }) => { seen.push(who.userId); return Response.json({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', plan_type: 'plus', resets_at: resetsAt } }, { status: 429 }) })
  h.openai.state.responses.push(({ who }) => { seen.push(who.userId); return sse(textTurn('b again')) })
  const limited = await collect(h.adapter.stream(request({ sessionId: 'sess-3' })))
  assert.equal(limited.error, undefined)
  assert.deepEqual(seen.slice(1), ['user-a', 'user-b'])
  assert.equal(limited.chunks.filter((chunk) => chunk.type === 'usage').length, 1, '调用方只看到 b 的那一个用量块')
  assert.equal(h.calls.filter((name) => name === 'commit').length, 1)
  const accounts = chatgptOf(await h.api.inventory()).accounts
  const until = Date.parse(accounts.find((entry) => entry.accountId === a.accountId).cooldownUntil)
  assert.ok(Math.abs(until - resetsAt * 1000) < 5000, `冷却到 ${new Date(until).toISOString()}`)
  assert.equal(accounts.find((entry) => entry.accountId === b.accountId).cooldownUntil, null)

  // 出了第一段文字之后流里报服务端过载：原样抛给 DSH，不换号、不重发；记进选号服务。
  h.openai.state.responses.push(({ who }) => { seen.push(who.userId); return sse([created, { type: 'response.output_text.delta', item_id: 'm', output_index: 0, content_index: 0, delta: 'Hel' }, { type: 'response.failed', response: { id: 'resp_1', status: 'failed', error: { code: 'server_is_overloaded', message: 'Our servers are currently overloaded' } } }]) })
  const broken = await collect(h.adapter.stream(request({ sessionId: 'sess-3' })))
  assert.deepEqual(broken.chunks.map((chunk) => chunk.type), ['block-start', 'text-delta'])
  assert.equal(broken.error.code, 'SERVER')
  assert.deepEqual(seen.slice(3), ['user-b'])
  assert.equal(h.calls.filter((name) => name === 'failAfterOutput').length, 1)

  // 关掉这一家的自动切换：出内容之前的失败直接抛，不换号（限流本来就不换号、不记冷却）。
  await h.api.setAutoSwitch({ provider: 'chatgpt', enabled: false })
  h.api.clearCooldown({ provider: 'chatgpt', accountId: a.accountId })
  h.api.clearCooldown({ provider: 'chatgpt', accountId: b.accountId })
  const requestsBefore = responsesCalls(h).length
  h.openai.state.responses.push(() => Response.json({ error: { code: 'rate_limit_exceeded', message: 'Rate limit reached. Please try again in 20s.' } }, { status: 429 }))
  const noSwitch = await collect(h.adapter.stream(request()))
  assert.equal(noSwitch.error.code, 'RATE_LIMIT')
  assert.equal(noSwitch.error.failure.providerRetryAfterMs, 20_000)
  assert.equal(responsesCalls(h).length, requestsBefore + 1)
  assert.equal(h.native.stats().bindings, 0)
})

test('自动切换缺省是关（主人 2026-12-05）：没设过开关时，常规池出内容前撞上用量上限只记冷却，这一步不换号，原样交给 DSH', async (t) => {
  const h = await harness(t)
  const a = await login(h, WHO_A)
  await login(h, WHO_B)
  assert.equal(chatgptOf(await h.api.inventory()).autoSwitch, false)
  const seen = []
  h.openai.state.responses.push(({ who }) => { seen.push(who.userId); return Response.json({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', plan_type: 'plus', resets_at: resetIn(7200) } }, { status: 429 }) })
  const requestsBefore = responsesCalls(h).length
  const noSwitch = await collect(h.adapter.stream(request({ sessionId: 'sess-default' })))
  assert.equal(noSwitch.error.code, 'ACCOUNT_QUOTA')
  assert.deepEqual(seen, ['user-a'])
  assert.equal(responsesCalls(h).length, requestsBefore + 1)
  assert.deepEqual(h.native.cooldowns().map((entry) => [entry.accountId, entry.reason]), [[a.accountId, 'QUOTA_EXCEEDED']])
  assert.equal(h.native.stats().bindings, 0)
})

// ── 主人 2026-12-05：「换号一直都是明确额度错误」「自动切换默认是关，但是可以打开」 ─────────────────────
//
// 常规池出内容之前的每一类失败，自动切换开、关两种：只有明确的额度用尽、开着时，这一次请求换到池里另一个账号重发；
// 别的失败都只发给当前账号、原样交给 DSH（码与适配器今天给的一样）。限速、服务端、超时、空回答、断流、连不上不记冷却
// （DSH 对同一步的重试仍落在这个号上）；登录类照旧记冷却、标出来给人看。
/** 永远不出一个字节的响应体：等这条路由的空闲时限。 */
const stalled = () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
const CHATGPT_FAILURES = [
  { name: '限流（429 rate_limit_exceeded）', reply: () => Response.json({ error: { code: 'rate_limit_exceeded', message: 'Rate limit reached. Please try again in 20s.' } }, { status: 429 }), code: 'RATE_LIMIT', retryAfterMs: 20_000 },
  { name: '服务端错误（503）', reply: () => new Response('busy', { status: 503 }), code: 'SERVER' },
  { name: '空闲超时', reply: stalled, code: 'TIMEOUT' },
  { name: '只有用量的空回答', reply: () => sse(emptyTurn), code: 'EMPTY_RESPONSE' },
  { name: '流在终止事件之前就断了', reply: () => sse([created]), code: 'STREAM_CLOSED' },
  { name: '连不上', reply: () => { throw new TypeError('fetch failed') }, code: 'TRANSPORT' },
  // 401：适配器自己先强制刷新一次、在同一个号上重发一次（不是换号），再 401 才算登录失效。
  { name: '登录失效（刷新之后仍 401）', reply: () => Response.json({ detail: 'Unauthorized' }, { status: 401 }), attempts: 2, code: 'AUTH', cools: 'AUTH', needsLogin: true },
  // 凭据一层报出的凭据类失败（假的凭据来源）：一个请求都没发出去。
  { name: '凭据一层：缺凭据', token: 'MISSING_CREDENTIAL', code: 'MISSING_CREDENTIAL', cools: 'MISSING_CREDENTIAL' },
  { name: '凭据一层：凭据无效', token: 'INVALID_CREDENTIAL', code: 'INVALID_CREDENTIAL', cools: 'INVALID_CREDENTIAL' },
]

for (const row of CHATGPT_FAILURES) {
  for (const on of [true, false]) {
    test(`常规池只有明确的额度用尽才换号——出内容之前「${row.name}」，自动切换${on ? '开' : '关'}：只发给当前账号、原样交给 DSH，${row.cools === undefined ? '不记冷却' : '登录类照旧记冷却'}`, async (t) => {
      const h = await harness(t)
      const a = await login(h, WHO_A)
      await login(h, WHO_B)
      assert.equal(chatgptOf(await h.api.inventory()).pools[0].current, a.accountId)
      await h.api.setAutoSwitch({ provider: 'chatgpt', enabled: on })
      // 登录失效要晚于登录时的那次读数，面板才标「需要重新登录」。
      h.clock.now += 1000
      const authOf = (/** @type {string} */ accountId, /** @type {any} */ accessor) => {
        if (row.token === undefined || accountId !== a.accountId) return h.chatgpt.authOf(accountId, accessor)
        const refuse = async () => { throw new ChatgptWireError('假的凭据来源：' + row.token, row.token) }
        return { get: refuse, refresh: refuse }
      }
      const adapter = h.chatgpt.createAdapter({ host: hostOf(h.native, h.calls), logger: { warn: () => {} }, idleTimeoutMs: 100, authOf })
      const seen = []
      const attempts = row.attempts ?? (row.token === undefined ? 1 : 0)
      for (let n = 0; n < attempts; n++) h.openai.state.responses.push(({ who }) => { seen.push(who.userId); return row.reply() })
      // 换了号才会用到的那一个回答：没人取走，就是没有换号重发。
      h.openai.state.responses.push(({ who }) => { seen.push(who.userId); return sse(textTurn('hello from ' + who.userId)) })
      const failed = await collect(adapter.stream(request({ sessionId: 'sess-rule' })))
      assert.equal(failed.error?.code, row.code, '交给 DSH 的码与适配器今天给的一样')
      assert.equal(failed.error.failure.code, row.code)
      if (row.retryAfterMs !== undefined) assert.equal(failed.error.failure.providerRetryAfterMs, row.retryAfterMs)
      assert.deepEqual(failed.chunks, [])
      assert.deepEqual(seen, Array(attempts).fill('user-a'), '只发给了当前账号')
      assert.equal(h.openai.state.responses.length, 1, '没有换到池里另一个账号重发')
      assert.equal(h.calls.filter((name) => name === 'failBeforeOutput').length, 1)
      assert.equal(h.native.stats().bindings, 0)
      const cooling = h.native.cooldowns().map((entry) => [entry.accountId, entry.reason, entry.untilMs])
      if (row.cools === undefined) assert.deepEqual(cooling, [], '不记冷却')
      else assert.deepEqual(cooling, [[a.accountId, row.cools, h.clock.now + AUTH_COOLDOWN_MS]], '登录类照旧记冷却')
      const card = chatgptOf(await h.api.inventory()).accounts.find((entry) => entry.accountId === a.accountId)
      assert.equal(card.needsLogin, row.needsLogin === true)
      // 当前号不变。下一次请求（也就是 DSH 对同一步的重试）：没记冷却就还是这个号。
      // 在冷却的号被之后的请求跳过（换号的池照旧，见 README「ChatGPT 原生接入」）。
      assert.equal(chatgptOf(await h.api.inventory()).pools[0].current, a.accountId)
      const next = await collect(adapter.stream(request({ sessionId: 'sess-rule' })))
      assert.equal(next.error, undefined)
      assert.equal(seen.at(-1), row.cools === undefined ? 'user-a' : 'user-b')
    })
  }
}

test('常规池明确的额度用尽（429 usage_limit_reached），自动切换开：这一次换到池里另一个账号重发、额度冷却照记；关：不换，原样交给 DSH', async (t) => {
  for (const on of [true, false]) {
    const h = await harness(t)
    const a = await login(h, WHO_A)
    await login(h, WHO_B)
    await h.api.setAutoSwitch({ provider: 'chatgpt', enabled: on })
    const seen = []
    const resetsAt = resetIn(7200)
    h.openai.state.responses.push(({ who }) => { seen.push(who.userId); return Response.json({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', plan_type: 'plus', resets_at: resetsAt } }, { status: 429 }) })
    h.openai.state.responses.push(({ who }) => { seen.push(who.userId); return sse(textTurn('hello from ' + who.userId)) })
    const result = await collect(h.adapter.stream(request({ sessionId: 'sess-quota' })))
    if (on) {
      assert.equal(result.error, undefined)
      assert.deepEqual(seen, ['user-a', 'user-b'])
      assert.deepEqual(assemble(result.chunks).content, [{ type: 'text', text: 'hello from user-b' }])
    } else {
      assert.equal(result.error.code, 'ACCOUNT_QUOTA')
      assert.deepEqual(seen, ['user-a'])
      assert.equal(h.openai.state.responses.length, 1)
    }
    const cooling = h.native.cooldowns()
    assert.deepEqual(cooling.map((entry) => [entry.accountId, entry.reason]), [[a.accountId, 'QUOTA_EXCEEDED']])
    assert.ok(Math.abs(cooling[0].untilMs - resetsAt * 1000) < 5000, '冷却到真实的重置时刻')
    assert.equal(chatgptOf(await h.api.inventory()).pools[0].current, a.accountId, '当前号不变')
    assert.equal(h.native.stats().bindings, 0)
  }
})

/**
 * 交出工具调用的几块之后、终止事件之前，以 INVALID_TOOL_ARGUMENTS 断掉的响应体。这个码是 DSH 自带的适配器在参数写坏时报的；
 * 本路由的翻译层眼下不解析参数、自己不报它（原样交给 DSH），所以这里从响应体注入，测的是适配器、选号与重试名单怎么待它。
 */
const badArguments = () => {
  const frames = [
    created,
    { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_weather', arguments: '' } },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"city": nope' },
  ]
  return new Response(new ReadableStream({
    pull(controller) {
      const frame = frames.shift()
      if (frame === undefined) controller.error(new ChatgptWireError('Tool call "get_weather": bad arguments', 'INVALID_TOOL_ARGUMENTS'))
      else controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'))
    },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
}

test('常规池：坏工具参数（出了工具调用的几块之后以 INVALID_TOOL_ARGUMENTS 失败）——原样交给 DSH，这个码在交给 DSH 的重试名单里；不换号、不记冷却；DSH 重发同一请求时还是同一个号（自动切换开、关都一样，另有一个可用的号）', async (t) => {
  for (const on of [true, false]) {
    const h = await harness(t)
    const a = await login(h, WHO_A)
    await login(h, WHO_B)
    await h.api.setAutoSwitch({ provider: 'chatgpt', enabled: on })
    const seen = []
    h.openai.state.responses.push(({ who }) => { seen.push(who.userId); return badArguments() })
    h.openai.state.responses.push(({ who }) => { seen.push(who.userId); return sse(textTurn('again')) })
    const options = request({ tools: TOOLS, sessionId: 'sess-bad-args' })
    const failed = await collect(h.adapter.stream(options))
    assert.equal(failed.error?.code, 'INVALID_TOOL_ARGUMENTS')
    assert.equal(failed.error.failure.code, 'INVALID_TOOL_ARGUMENTS')
    assert.ok(failed.chunks.some((chunk) => chunk.type === 'tool-call-delta'), '失败在出内容之后')
    assert.equal(failed.chunks.some((chunk) => chunk.type === 'finish'), false)
    assert.deepEqual(seen, ['user-a'], '适配器自己不重发、不换号')
    assert.equal(h.calls.filter((name) => name === 'failBeforeOutput').length, 0)
    assert.deepEqual(h.native.cooldowns(), [], '不记冷却')
    const policy = h.adapter.providerRetryPolicy(CODEX_ROUTE)
    assert.equal(policy.mode, 'normal')
    assert.ok(policy.retryableCodes.includes(failed.error.code), 'DSH 会重发')
    // DSH 的重试：同一个请求再来一次。
    const again = await collect(h.adapter.stream(options))
    assert.equal(again.error, undefined)
    assert.deepEqual(assemble(again.chunks).content, [{ type: 'text', text: 'again' }])
    assert.deepEqual(seen, ['user-a', 'user-a'], '重发还在同一个号上')
    assert.equal(chatgptOf(await h.api.inventory()).pools[0].current, a.accountId, '当前号不变')
    assert.equal(h.native.stats().bindings, 0)
  }
})

test('401：强制刷新一次、用新令牌重发；刷新也被拒就以 AUTH 失败，并把账号标成需要重新登录', async (t) => {
  const h = await harness(t)
  const a = await login(h, WHO_A)
  const { ref, bundle } = storedBundle(h, a.accountId)
  // 服务端不再认这个 access token（比如别处撤销了）：401 → 刷新 → 重发成功；新的一对写回同一条。
  h.openai.state.valid.delete(bundle.accessToken)
  h.openai.state.responses.push(() => sse(textTurn('after refresh')))
  const refreshesBefore = h.openai.state.refreshes
  const ok = await collect(h.adapter.stream(request()))
  assert.equal(ok.error, undefined)
  assert.equal(h.openai.state.refreshes, refreshesBefore + 1)
  const rotated = parseCodexBundle(h.secrets[ref])
  assert.notEqual(rotated.accessToken, bundle.accessToken)
  assert.notEqual(rotated.refreshToken, bundle.refreshToken)
  const sent = h.openai.state.requests.filter((entry) => entry.url === BACKEND + '/codex/responses' || entry.url === AUTH + '/oauth/token').map((entry) => entry.url === AUTH + '/oauth/token' ? 'refresh' : entry.headers.authorization === 'Bearer ' + rotated.accessToken ? 'new' : 'old')
  assert.deepEqual(sent.slice(-2), ['refresh', 'new'])

  // 这一次 refresh token 也作废了：401 → 刷新被拒（invalid_grant）→ AUTH；面板上这个账号显示需要重新登录。
  h.clock.now += 1000
  h.openai.state.valid.delete(rotated.accessToken)
  h.openai.state.refresh.delete(rotated.refreshToken)
  const dead = await collect(h.adapter.stream(request()))
  assert.equal(dead.error.code, 'AUTH')
  assert.match(dead.error.message, /需要重新登录/)
  const account = chatgptOf(await h.api.inventory()).accounts[0]
  assert.equal(account.needsLogin, true)
  assert.ok(account.cooldownUntil !== null)
  assertNoSecrets(h, [dead.error.message, h.warnings], '错误与日志')
})

// ── 额度读数的节奏、leader、不换号的池 ─────────────────────────────────────────

test('额度读数的节奏：wham/usage 后台最多每 5 分钟读一次（用量再高也一样）；响应头确认过的读数从那一刻起算新鲜（写盘照旧节流）；面板的刷新立刻读；读不到就是旧读数', async (t) => {
  const h = await harness(t)
  h.openai.state.usage = () => Response.json(whamUsage(95, 95))
  const a = await login(h, WHO_A)
  const key = 'chatgpt:' + a.accountId
  const reading = () => h.state.readings.get().readings[key]
  const whamCalls = () => h.openai.state.requests.filter((entry) => entry.url === BACKEND + '/wham/usage').length
  /** 读一次盘点（面板开着时就是这样一直读），等它可能发起的后台读完。 */
  const row = async () => { const found = chatgptOf(await h.api.inventory()).accounts[0]; await tick(10); return found }
  const step = async (headers) => {
    h.openai.state.responses.push(() => sse(textTurn('ok'), headers))
    const result = await collect(h.adapter.stream(request()))
    assert.equal(result.error, undefined)
    await tick(5)
  }
  const t0 = reading().fetchedAt
  assert.equal(whamCalls(), 1, '登录后读一次')

  // 已用 95%、31 秒前读的：以前 ≥90% 只算 15 秒，这里就标旧、又去读 wham/usage；现在还新鲜，不发请求。
  h.clock.now = t0 + 31_000
  let seen = await row()
  assert.deepEqual([seen.quotaSource, seen.ageMs, whamCalls()], ['live', 31_000, 1])

  // 40 秒时来了一次推理，响应头里的额度和盘上的一样：离上次写盘不到 60 秒，不写盘——但这一刻确认了这份读数。
  h.clock.now = t0 + 40_000
  await step(quotaHeaders(95, 95))
  assert.equal(reading().fetchedAt, t0, '写盘照旧节流')
  // 离盘上的读数时间已过 5 分钟，离那次确认还不到：算新鲜，「N 前」从确认算起，不为它再读 wham/usage。
  h.clock.now = t0 + 5 * 60_000 + 10_000
  seen = await row()
  assert.deepEqual([seen.quotaSource, seen.ageMs, whamCalls()], ['live', 5 * 60_000 + 10_000 - 40_000, 1])
  // 离确认也过了 5 分钟：标旧，后台读一次（只一次）；读完是新的。
  h.clock.now = t0 + 40_000 + 5 * 60_000 + 1000
  seen = await row()
  assert.deepEqual([seen.quotaSource, whamCalls()], ['stale', 2])
  seen = await row()
  assert.deepEqual([seen.quotaSource, seen.ageMs, whamCalls()], ['live', 0, 2])

  // 面板上点「刷新」：刚读过也立刻再读。
  h.clock.now += 1000
  const refreshed = await h.api.refresh({ accountId: a.accountId })
  assert.equal(refreshed.ok, true)
  assert.equal(whamCalls(), 3)
  const goodAt = reading().fetchedAt
  assert.equal(goodAt, h.clock.now)

  // 读不到：旧读数照旧显示，标旧、带原因、写多久之前，不装成新的。
  h.openai.state.usage = () => new Response('upstream down', { status: 503 })
  h.clock.now += 2000
  await assert.rejects(h.api.refresh({ accountId: a.accountId }), { code: 'QUOTA_UPSTREAM_ERROR' })
  seen = await row()
  assert.deepEqual([seen.quotaSource, seen.ageMs, seen.windows[0].usedPercent], ['stale', 2000, 95])
  assert.ok(seen.quotaError !== null)
  // 没有额度头的响应不算确认：还是旧的。
  h.clock.now += 1000
  await step({})
  seen = await row()
  assert.deepEqual([seen.quotaSource, seen.ageMs], ['stale', 3000])
  // 带额度头的响应是真实的读数：确认了就是新的（盘上还是那一份，没到写盘的时候）。
  h.clock.now += 1000
  await step(quotaHeaders(95, 95))
  assert.equal(reading().fetchedAt, goodAt)
  seen = await row()
  assert.deepEqual([seen.quotaSource, seen.ageMs, seen.quotaError], ['live', 0, null])
  // 一直没有再读 wham/usage（读失败之后后台也不会马上又去读）。
  assert.equal(whamCalls(), 4)
  assertNoSecrets(h, h.warnings, '日志')
})

test('leader 接口：查池的当前账号、设为当前（记切号）、看会话在哪个账号；不能设别的池的号；对外的 acquire 碰不到不换号的池；HTTP 路由', async (t) => {
  const h = await harness(t)
  const a = await login(h, WHO_A)
  const b = await login(h, WHO_B)
  const current = await h.api.currentAccount({ provider: 'chatgpt', pool: 'codex' })
  assert.deepEqual(current, { ok: true, provider: 'chatgpt', pool: 'codex', current: { accountId: a.accountId, label: recordOf(h, a.accountId).label, email: 'a@example.com', enabled: true } })

  const changes = h.changed.length
  const set = await h.api.setCurrent({ provider: 'chatgpt', pool: 'codex', accountId: b.accountId })
  assert.deepEqual([set.from, set.current.accountId], [a.accountId, b.accountId])
  assert.equal(h.changed.length, changes + 1)
  assert.equal(chatgptOf(set.inventory).pools[0].current, b.accountId)
  assert.deepEqual(h.state.accounts.get().switches.at(-1), { at: h.clock.now, by: 'leader', provider: 'chatgpt', pool: 'codex', from: a.accountId, to: b.accountId })
  // 下一步就用新的当前号。
  h.openai.state.responses.push(({ who }) => sse(textTurn('from ' + who.userId)))
  const step = await collect(h.adapter.stream(request({ sessionId: 'sess-leader' })))
  assert.deepEqual(assemble(step.chunks).content, [{ type: 'text', text: 'from user-b' }])
  assert.deepEqual((await h.api.sessionsByAccount({ provider: 'chatgpt', pool: 'codex' })).sessions, [{ sessionId: 'sess-leader', provider: 'chatgpt', accountId: b.accountId, model: MODEL, pool: 'codex' }])
  assert.deepEqual((await h.api.sessionsByAccount({ accountId: a.accountId })).sessions, [])

  await assert.rejects(h.api.setCurrent({ provider: 'chatgpt', pool: 'siwc', accountId: a.accountId }), { code: 'BAD_REQUEST', message: '这个账号不在这个池里' })
  await assert.rejects(h.api.setCurrent({ provider: 'chatgpt', pool: 'nope', accountId: a.accountId }), { code: 'BAD_REQUEST' })
  await assert.rejects(h.api.setCurrent({ provider: 'chatgpt', pool: 'codex', accountId: a.accountId, by: 'login' }), { code: 'BAD_REQUEST' })
  // 别的插件经 ctx.forgeSubscription 选号：不能点名不换号的池；带常规池就只在常规池里选。
  await assert.rejects(h.api.acquire({ provider: 'chatgpt', model: MODEL, pool: 'siwc' }), { code: 'ACTION_UNSUPPORTED' })
  const external = await h.api.acquire({ provider: 'chatgpt', model: MODEL, pool: 'codex' })
  assert.deepEqual([external.pool, external.rotation, external.accountId], ['codex', 'auto', b.accountId])
  // 它自己开的绑定照常能记失败、提交、放掉；放掉之后再放一次也没事，再记失败就找不到了。
  // （只为明确的额度用尽、这家开着自动切换才换号：缺省是关，主人 2026-12-05。服务端错误不换。）
  await h.api.setAutoSwitch({ provider: 'chatgpt', enabled: true })
  assert.equal(h.api.failBeforeOutput(external.bindingId, { code: 'SERVER', message: 'busy' }).action, 'throw')
  assert.equal(h.api.failBeforeOutput(external.bindingId, { code: 'ACCOUNT_QUOTA', message: 'usage limit' }).action, 'switch')
  h.api.commit(external.bindingId)
  h.api.release(external.bindingId)
  h.api.release(external.bindingId)
  assert.throws(() => h.api.failAfterOutput(external.bindingId, { code: 'SERVER' }), { code: 'NOT_FOUND' })
  h.api.clearCooldown({ provider: 'chatgpt', accountId: b.accountId })

  // HTTP：经面板设为当前（记作 panel）、查当前、看会话。
  const table = routeTable(h.api)
  const logger = { warn: () => {} }
  const call = async (path, body) => {
    const route = table.find((entry) => entry.path === path)
    const response = await toFetchHandler(route, logger)(new Request('http://127.0.0.1' + BASE + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
    return { status: response.status, body: await response.json() }
  }
  const viaPanel = await call('/pools/set-current', { provider: 'chatgpt', pool: 'codex', accountId: a.accountId })
  assert.deepEqual([viaPanel.status, viaPanel.body.from, h.state.accounts.get().switches.at(-1).by], [200, b.accountId, 'panel'])
  assert.equal((await call('/pools/current', { provider: 'chatgpt', pool: 'codex' })).body.current.accountId, a.accountId)
  assert.equal((await call('/pools/sessions', { provider: 'chatgpt' })).body.sessions.length, 1)
  assert.equal((await call('/pools/current', { provider: 'chatgpt', pool: 'nope' })).status, 400)
})

test('目录只用池里置顶的那个号读（没有就第一个启用的）：池里别的号不读目录、不刷新令牌；它读不到才轮到下一个，一次一个；两个池的路由不互相清掉对方的目录缓存', async (t) => {
  const h = await harness(t)
  const a = await login(h, WHO_A)
  const b = await login(h, WHO_B)
  assert.equal(chatgptOf(await h.api.inventory()).pools[0].current, a.accountId)
  const modelReads = () => h.openai.state.requests.filter((entry) => entry.url.includes('/codex/models')).map((entry) => entry.headers['chatgpt-account-id'])
  h.openai.state.requests.length = 0
  assert.deepEqual((await h.adapter.listModels(CODEX_ROUTE)).map((model) => model.id), ['gpt-6.2-sol', 'gpt-5.5'])
  assert.deepEqual(modelReads(), [WHO_A.accountId])
  // 当前号的缓存还新鲜：每一步什么也不做（b 从没读过目录，它「到期」不算数，不会每一步都去重排一次目录）。
  const accessorCalls = () => h.calls.filter((name) => name === 'accessor').length
  const quietBefore = accessorCalls()
  for (let i = 0; i < 20; i++) await h.adapter.prepareCall(CODEX_ROUTE, MODEL)
  await tick(5)
  assert.equal(accessorCalls(), quietBefore, '缓存新鲜时每一步不碰任何账号的凭据')
  // 缓存到期：每一步的 prepareCall 只在后台用当前号重读一次，b 的缓存不存在也不去读。
  for (let round = 0; round < 3; round++) {
    h.clock.now += 6 * 60_000
    for (let i = 0; i < 20; i++) await h.adapter.prepareCall(CODEX_ROUTE, MODEL)
    await tick(5)
  }
  assert.deepEqual(modelReads(), [WHO_A.accountId, WHO_A.accountId, WHO_A.accountId, WHO_A.accountId])
  assert.equal(h.openai.state.requests.filter((entry) => entry.url.endsWith('/oauth/token')).length, 0, '没有替 b 刷新令牌')
  assert.equal(h.chatgpt.catalog.peek(b.accountId), undefined)
  // 当前号的目录读不到：轮到 b（只此一个），目录取自 b；a 的负缓存期内不再打它，b 的缓存还新鲜也不再读。
  const normal = h.openai.state.models
  h.openai.state.models = (who) => (who === WHO_A ? new Response('busy', { status: 503 }) : normal(who))
  h.clock.now += 6 * 60_000
  h.openai.state.requests.length = 0
  assert.deepEqual((await h.adapter.listModels(CODEX_ROUTE)).map((model) => model.id), ['gpt-6.2-sol', 'gpt-5.5'])
  assert.deepEqual(modelReads(), [WHO_A.accountId, WHO_B.accountId])
  h.clock.now += 30_000
  for (let i = 0; i < 20; i++) await h.adapter.prepareCall(CODEX_ROUTE, MODEL)
  await tick(5)
  assert.deepEqual(modelReads(), [WHO_A.accountId, WHO_B.accountId])
  h.openai.state.models = normal

  // 另一个池（这里是假的 siwc 记录）的目录缓存：常规路由每一步清理缓存时不碰它。
  const tokens = h.openai.mint(WHO_A)
  const ref = 'FORGE_SUBSCRIPTION_CHATGPT_S9'
  h.secrets[ref] = buildCodexBundle({ chatgptAccountId: WHO_A.accountId, chatgptUserId: WHO_A.userId, plan: WHO_A.plan, email: WHO_A.email, accessToken: tokens.access_token, refreshToken: tokens.refresh_token, idToken: null, expiresAt: h.clock.now + 3600_000 })
  const siwcId = accountIdFor('chatgpt', 'slot:s9')
  await h.state.accounts.update((file) => upsertDiscovered(file, { provider: 'chatgpt', accountId: siwcId, identity: 'slot:s9', label: 's9', source: { kind: 'runtime-slot', slot: 's9', auth: 'siwc', managed: true, tokenRef: ref, pool: 'siwc' } }, h.clock.now))
  await h.api.setCurrent({ provider: 'chatgpt', pool: 'siwc', accountId: siwcId })
  const siwcRoute = h.chatgpt.createAdapter({ host: hostOf(h.native, []), pool: 'siwc' })
  await siwcRoute.listModels('forge-chatgpt-siwc')
  assert.notEqual(h.chatgpt.catalog.peek(siwcId), undefined)
  for (let i = 0; i < 5; i++) {
    await h.adapter.prepareCall(CODEX_ROUTE, MODEL)
    await siwcRoute.prepareCall('forge-chatgpt-siwc', MODEL)
  }
  assert.notEqual(h.chatgpt.catalog.peek(siwcId), undefined, '常规路由没有清掉 siwc 池的缓存')
  assert.notEqual(h.chatgpt.catalog.peek(a.accountId), undefined, 'siwc 路由没有清掉常规池的缓存')
  // 账号移除了，缓存才跟着清掉。
  await h.api.accountAction('remove', { accountId: siwcId })
  await h.adapter.prepareCall(CODEX_ROUTE, MODEL)
  assert.equal(h.chatgpt.catalog.peek(siwcId), undefined)
})

test('服务层的调用失败（绑定已被放掉、服务没就绪）也给 DSH 带码与 failure 的错误，不是一个裸 Error；记不下出内容之前的失败就原样交出上游的失败', async (t) => {
  const h = await harness(t)
  await login(h, WHO_A)
  const warnings = []
  const quiet = { warn: (message) => warnings.push(String(message)) }
  // 提交第一个内容块时服务层抛错（同步抛，和选号引擎一样）。
  const commitFails = h.chatgpt.createAdapter({ host: { ...hostOf(h.native, []), commit: () => { throw new Error('unknown binding: b-9') } }, logger: quiet })
  h.openai.state.responses.push(() => sse(textTurn('hi')))
  const committed = await collect(commitFails.stream(request()))
  assert.equal(committed.error.code, 'UNKNOWN')
  assert.equal(committed.error.failure.code, 'UNKNOWN')
  assert.equal(h.native.stats().bindings, 0, '选号照样放掉')
  // 记不下出内容之前的失败：不换号，原样交出上游的 503。
  const recordFails = h.chatgpt.createAdapter({ host: { ...hostOf(h.native, []), failBeforeOutput: async () => { throw new Error('unknown binding') } }, logger: quiet })
  h.openai.state.responses.push(() => new Response('busy', { status: 503 }))
  const failed = await collect(recordFails.stream(request()))
  assert.equal(failed.error.code, 'SERVER')
  assert.ok(warnings.some((message) => message.includes('记录产出之前的失败')))
  // 账号表、读写口读不出。
  for (const broken of [{ accounts: () => { throw new Error('服务还没就绪') } }, { accessor: async () => { throw new Error('服务还没就绪') } }]) {
    const adapter = h.chatgpt.createAdapter({ host: { ...hostOf(h.native, []), ...broken }, logger: quiet })
    const out = await collect(adapter.stream(request()))
    assert.equal(out.error.code, 'UNKNOWN')
    assert.equal(out.error.failure.code, 'UNKNOWN')
    assert.match(out.error.message, /服务还没就绪/)
  }
  assert.equal(h.native.stats().bindings, 0)
  assert.equal(responsesCalls(h).length, 2)
})

test('不换号的池（SIWC 的规矩，用假记录测适配器这一半）：没有当前号就不发请求；撞上额度不换到池里别的号，之后的请求直接报额度；常规路由与对外选号都碰不到它们', async (t) => {
  const h = await harness(t, { adapter: { pool: 'siwc' } })
  const codexRoute = h.chatgpt.createAdapter({ host: hostOf(h.native, []) })
  // 两个属于 siwc 池的原生账号（凭据包在凭据库里），都没有设为当前。
  const at = h.clock.now
  /** @type {string[]} */
  const ids = []
  for (const [slot, who] of [['s1', WHO_A], ['s2', WHO_B]]) {
    const tokens = h.openai.mint(who)
    const ref = 'FORGE_SUBSCRIPTION_CHATGPT_' + slot.toUpperCase()
    h.secrets[ref] = buildCodexBundle({ chatgptAccountId: who.accountId, chatgptUserId: who.userId, plan: who.plan, email: who.email, accessToken: tokens.access_token, refreshToken: tokens.refresh_token, idToken: null, expiresAt: at + 3600_000 })
    const accountId = accountIdFor('chatgpt', 'slot:' + slot)
    ids.push(accountId)
    await h.state.accounts.update((file) => upsertDiscovered(file, { provider: 'chatgpt', accountId, identity: 'slot:' + slot, label: slot, source: { kind: 'runtime-slot', slot, auth: 'siwc', managed: true, tokenRef: ref, pool: 'siwc' } }, at))
  }
  const [s1, s2] = ids
  assert.equal(h.adapter.providerInfo('forge-chatgpt-siwc').name, 'forge-chatgpt')

  // 没有当前号：不发请求，不重试的 MISSING_CREDENTIAL，叫人去设；目录也是空的（只用当前号读）。
  const none = await collect(h.adapter.stream(request({ provider: 'forge-chatgpt-siwc' })))
  assert.equal(none.error.code, 'MISSING_CREDENTIAL')
  assert.match(none.error.message, /设为当前/)
  assert.deepEqual(await h.adapter.listModels('forge-chatgpt-siwc'), [])
  assert.equal(responsesCalls(h).length, 0)

  // 设 s1 为当前；撞上用量上限：开着自动切换也不换到 s2，原样报 ACCOUNT_QUOTA；之后的请求不再发出，直接报额度（不改成可重试的限流）。
  await h.api.setCurrent({ provider: 'chatgpt', pool: 'siwc', accountId: s1 })
  assert.deepEqual((await h.adapter.listModels('forge-chatgpt-siwc')).map((model) => model.id), ['gpt-6.2-sol', 'gpt-5.5'])
  const seen = []
  h.openai.state.responses.push(({ who }) => { seen.push(who.userId); return Response.json({ error: { type: 'usage_limit_reached', message: 'limit', resets_at: resetIn(90) } }, { status: 429 }) })
  const limited = await collect(h.adapter.stream(request({ provider: 'forge-chatgpt-siwc' })))
  assert.equal(limited.error.code, 'ACCOUNT_QUOTA')
  assert.deepEqual(seen, ['user-a'])
  const later = await collect(h.adapter.stream(request({ provider: 'forge-chatgpt-siwc' })))
  assert.equal(later.error.code, 'ACCOUNT_QUOTA')
  assert.match(later.error.message, /不自动换号/)
  assert.deepEqual(seen, ['user-a'])

  // 别的插件经 ctx.forgeSubscription 碰不到原生路由的绑定：不能替它记冷却（锁住不换号的池）、提交或放掉；猜绑定 id 也没用。
  h.api.clearCooldown({ provider: 'chatgpt', accountId: s1 })
  const native = h.native.acquire({ provider: 'chatgpt', pool: 'siwc', model: MODEL })
  assert.equal(native.accountId, s1)
  await assert.rejects(async () => h.api.failAfterOutput(native.bindingId, { code: 'ACCOUNT_QUOTA', retryAfterMs: 8 * 86_400_000 }), { code: 'NOT_FOUND' })
  await assert.rejects(async () => h.api.failBeforeOutput(native.bindingId, { code: 'AUTH' }), { code: 'NOT_FOUND' })
  await assert.rejects(async () => h.api.commit(native.bindingId), { code: 'NOT_FOUND' })
  await assert.rejects(async () => h.api.release(native.bindingId), { code: 'NOT_FOUND' })
  for (let n = 0; n < 200; n++) {
    await assert.rejects(async () => h.api.failAfterOutput('b-' + n, { code: 'ACCOUNT_QUOTA' }), { code: 'NOT_FOUND' })
  }
  assert.equal(h.native.cooldowns().length, 0)
  assert.equal(h.native.stats().bindings, 1, '原生绑定没有被外面放掉')
  h.native.release(native.bindingId)
  // 对外 acquire 开的绑定照常可用，放掉之后再放一次也没事。
  const own = await h.api.acquire({ provider: 'chatgpt', model: MODEL, pool: 'codex' }).catch((error) => error)
  assert.equal(own.code, 'POOL_EXHAUSTED', '常规池里没有号（这个测试只有 siwc 的假记录）')

  // 服务端一时出错（503）：不记冷却，下一次仍是 s1（由 DSH 的重试策略对同一个号再试）。
  h.openai.state.responses.push(({ who }) => { seen.push(who.userId); return new Response('busy', { status: 503 }) })
  h.openai.state.responses.push(({ who }) => { seen.push(who.userId); return sse(textTurn('s1 is back')) })
  assert.equal((await collect(h.adapter.stream(request({ provider: 'forge-chatgpt-siwc' })))).error.code, 'SERVER')
  assert.equal((await collect(h.adapter.stream(request({ provider: 'forge-chatgpt-siwc' })))).error, undefined)
  assert.deepEqual(seen, ['user-a', 'user-a', 'user-a'])
  assert.equal(h.native.cooldowns().length, 0)

  // 停用当前号：池里没有当前号了，不会悄悄顶上 s2；不换号的池里停用的号不能设为当前。
  await h.api.accountAction('disable', { accountId: s1 })
  assert.equal((await collect(h.adapter.stream(request({ provider: 'forge-chatgpt-siwc' })))).error.code, 'MISSING_CREDENTIAL')
  await assert.rejects(h.api.setCurrent({ provider: 'chatgpt', pool: 'siwc', accountId: s1 }), { code: 'ACTION_UNSUPPORTED' })
  assert.equal(chatgptOf(await h.api.inventory()).accounts.find((entry) => entry.accountId === s1).actions.includes('pin'), false)

  // 常规路由与对外的 acquire（不带池）都碰不到 siwc 池里的号。
  assert.deepEqual(await codexRoute.listModels(CODEX_ROUTE), [])
  assert.equal((await collect(codexRoute.stream(request()))).error.code, 'AUTH')
  await assert.rejects(h.api.acquire({ provider: 'chatgpt', model: MODEL }), { code: 'POOL_EXHAUSTED' })
  assert.equal(s2 !== undefined, true)
  assert.equal(h.native.stats().bindings, 0)
})

test('插件入口：有 DSH 的模型服务时登记 forge-chatgpt-codex（每个池一条，没有 SIWC），账号与模型设置变了就通知它重新列；卸载时撤掉；不发网络请求', async (t) => {
  const { apply } = await import('../plugin.js')
  const dir = await mkdtemp(join(tmpdir(), 'fsub-plugin-cg-'))
  const attempted = []
  const guard = globalThis.fetch
  globalThis.fetch = async (url) => { attempted.push(String(url)); throw new TypeError('测试里不许联网') }
  // 不起这台机器上主人的官方 CLI（agy、Claude Code）：今天这条测试不盘点，以后改它的人加一次盘点也起不了（同 kimi-plugin.test.mjs）
  const isolated = isolateRuntimes(dir)
  const registered = []
  const disposers = []
  t.after(async () => {
    for (const dispose of disposers.splice(0).reverse()) await dispose?.()
    globalThis.fetch = guard
    isolated.restore()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const services = { llm: { registerAdapter: (routes, adapter) => { registered.push({ routes, adapter }); return () => {} }, listProviders: () => [], listModels: async () => [] } }
  const emitted = []
  const ctx = {
    logger: () => ({ warn: () => {} }),
    get: (name) => services[name],
    provide: (name, value) => { services[name] = value },
    effect: (fn) => { disposers.push(fn()) },
    emit: (...args) => { emitted.push(args) },
    on: () => () => {},
    inject: (deps, callback) => { if (deps.every((name) => services[name] !== undefined)) callback({ ...ctx, ...services }) },
  }
  apply(ctx, { stateDir: dir, commands: isolated.commands })
  const routes = registered.map((entry) => entry.routes)
  assert.deepEqual(routes.filter((list) => list.some((route) => route.startsWith('forge-chatgpt'))), [[CODEX_ROUTE]])
  const { adapter } = registered.find((entry) => entry.routes[0] === CODEX_ROUTE)
  assert.deepEqual(adapter.providerInfo(CODEX_ROUTE), { id: CODEX_ROUTE, name: CODEX_ROUTE_NAME })
  for (const method of ['providerInfo', 'providerRetryPolicy', 'imageRequestPricing', 'imageRequestTarget', 'listModels', 'resolveModel', 'prepareCall', 'stream']) assert.equal(typeof adapter[method], 'function', method)
  // 还没有登录任何账号：目录是空的、模型信息照样有上下文窗口，请求直接说要登录。
  assert.deepEqual(await adapter.listModels(CODEX_ROUTE), [])
  assert.equal((await adapter.resolveModel(CODEX_ROUTE, MODEL)).context.contextWindow, 500000)
  assert.equal((await collect(adapter.stream(request()))).error.code, 'AUTH')
  // 进程内服务多了 leader 的三个方法；没有 native 的东西。
  for (const method of ['currentAccount', 'setCurrent', 'sessionsByAccount']) assert.equal(typeof services.forgeSubscription[method], 'function', method)
  assert.equal('native' in services.forgeSubscription || 'reportQuota' in services.forgeSubscription, false)
  // allowlist 一变，两家原生路由都重新列（这里只看 ChatGPT 这条）。
  await services.forgeSubscription.setPolicy({ allowlist: { [MODEL]: [] } })
  assert.deepEqual(emitted.filter(([, route]) => route === CODEX_ROUTE), [['llm/models-updated', CODEX_ROUTE]])
  for (const dispose of disposers.splice(0).reverse()) await dispose?.()
  assert.equal((await collect(adapter.stream(request()))).error.code, 'NO_ADAPTER')
  // 卸载之后再有账号变化，也不再为已经撤掉的路由发通知。查 Codex 最新正式版的计时器启动后要等一会儿才到点，卸载时已经停掉：
  // 整个过程一个网络请求也没有（npm 也没有）。
  assert.deepEqual(attempted, [])
  // codexClientVersion：留空（缺省）是跟着 Codex 的正式发布走；写了就是固定的真实版本号（x.y.z）。
  assert.equal(normalizeConfig({}).value.codexClientVersion, '')
  assert.equal(normalizeConfig({ codexClientVersion: ' 0.180.1 ' }).value.codexClientVersion, '0.180.1')
  assert.equal(normalizeConfig({ codexClientVersion: '' }).value.codexClientVersion, '')
  for (const bad of ['latest', '0.172', '0.172.0-alpha.1', 172]) assert.equal(normalizeConfig({ codexClientVersion: bad }).issues[0].path[0], 'codexClientVersion', String(bad))
  assert.equal(normalizeConfig({ chatgptBaseUrl: 'https://api.openai.com/v1' }).issues[0].path[0], 'chatgptBaseUrl')
  // 配置里不放行 http 的回环地址（配错一个值就会把令牌明文送给本机的随便哪个进程）；测试经构造参数照样能用回环地址。
  for (const loopback of ['http://127.0.0.1:8123/backend-api', 'http://localhost:9/backend-api']) {
    assert.equal(normalizeConfig({ chatgptBaseUrl: loopback }).issues[0]?.path[0], 'chatgptBaseUrl', loopback)
    assert.doesNotThrow(() => createChatgptProvider({ baseUrl: loopback }))
  }
  assert.equal(normalizeConfig({ chatgptBaseUrl: 'https://chatgpt.com/backend-api/' }).value.chatgptBaseUrl, 'https://chatgpt.com/backend-api')
})

test('账号变化都通知 DSH 重新列这条路由：登录、设为当前、停用、启用、移除、模型启停', async (t) => {
  const h = await harness(t)
  const a = await login(h, WHO_A)
  const b = await login(h, WHO_B)
  const marks = []
  const mark = async (label, run) => { const before = h.changed.length; await run(); marks.push([label, h.changed.slice(before).every((p) => p === 'chatgpt') && h.changed.length > before]) }
  await mark('pin', () => h.api.accountAction('pin', { accountId: b.accountId }))
  await mark('disable', () => h.api.accountAction('disable', { accountId: a.accountId }))
  await mark('enable', () => h.api.accountAction('enable', { accountId: a.accountId }))
  await mark('setModel', () => h.api.setModel({ provider: 'chatgpt', model: MODEL }, false))
  await mark('remove', () => h.api.accountAction('remove', { accountId: a.accountId }))
  assert.deepEqual(marks, [['pin', true], ['disable', true], ['enable', true], ['setModel', true], ['remove', true]])
  // 停用的模型：路由不列，选号一口拒绝。
  assert.deepEqual((await h.adapter.listModels(CODEX_ROUTE)).map((model) => model.id), ['gpt-5.5'])
  assert.equal((await collect(h.adapter.stream(request()))).error.code, 'UNKNOWN_MODEL')
})

// ── Codex 版本号 ──────────────────────────────────────────────────────────────

/** 假的计时器：记下排上的回调与时长，由测试决定何时触发；句柄带 unref。 */
function fakeTimers() {
  /** @type {Array<{ callback: () => void, ms: number, cleared: boolean, fired: boolean, unrefed: boolean, unref(): unknown }>} */
  const entries = []
  const pending = () => entries.filter((entry) => !entry.cleared && !entry.fired)
  return {
    setTimeout(/** @type {() => void} */ callback, /** @type {number} */ ms) {
      const handle = { callback, ms, cleared: false, fired: false, unrefed: false, unref() { handle.unrefed = true; return handle } }
      entries.push(handle)
      return handle
    },
    clearTimeout(/** @type {any} */ handle) { if (handle) handle.cleared = true },
    pending,
    fire() {
      const [next] = pending()
      assert.ok(next !== undefined, '没有排上的计时器')
      next.fired = true
      next.callback()
      return next
    },
  }
}

/** 等到条件成立（最多约一秒）。 @param {() => boolean} condition @param {string} what */
async function waitFor(condition, what) {
  for (let i = 0; i < 200 && !condition(); i++) await tick(5)
  assert.ok(condition(), '没等到：' + what)
}

test('Codex 版本号跟着正式发布走：查到之前发内置底线；查到更高的 latest 之后，推理的 version 头、读目录的 client_version、wham/usage 都换成它，目录按新版本重读、列表变了才通知；查询再慢也不拖住请求', async (t) => {
  // 假的 npm：每次查询挂着，等测试给出回答。
  /** @type {Array<{ url: string, init: any, resolve: (response: Response) => void }>} */
  const registry = []
  const timers = fakeTimers()
  const source = createCodexVersionSource({
    timers,
    fetch: (url, init) => new Promise((resolve, reject) => {
      registry.push({ url: String(url), init, resolve })
      init?.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    }),
  })
  t.after(() => source.dispose())
  const notices = []
  const h = await harness(t, { provider: { codexVersion: source }, adapter: { onModelsChanged: () => notices.push('models-updated') } })
  const GPT7 = { slug: 'gpt-7-sol', display_name: 'GPT-7-Sol', context_window: 600000, default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }], visibility: 'list', use_responses_lite: true, priority: 0 }
  h.openai.state.models = (_who, version) => Response.json({ models: version === '0.180.0' ? [GPT7, ...MODEL_ROWS] : version === '0.172.0' ? MODEL_ROWS : [] })
  const a = await login(h, WHO_A)
  const modelsVersions = () => h.openai.state.requests.filter((entry) => entry.url.includes('/codex/models')).map((entry) => [new URL(entry.url).searchParams.get('client_version'), entry.headers.version])
  const lastVersion = (suffix) => h.openai.state.requests.filter((entry) => entry.url === BACKEND + suffix).at(-1)?.headers.version

  // 查到之前：内置底线。
  source.start()
  assert.deepEqual(timers.pending().map((entry) => [entry.ms, entry.unrefed]), [[30_000, true]])
  assert.deepEqual((await h.adapter.listModels(CODEX_ROUTE)).map((model) => model.id), ['gpt-6.2-sol', 'gpt-5.5'])
  assert.deepEqual(modelsVersions(), [['0.172.0', '0.172.0']])
  h.openai.state.responses.push(() => sse(textTurn('one')))
  assert.equal((await collect(h.adapter.stream(request()))).error, undefined)
  assert.equal(lastVersion('/codex/responses'), '0.172.0')
  assert.equal(lastVersion('/wham/usage'), '0.172.0')

  // 到点去查；npm 迟迟不回答时，请求照常走、照常发底线（prepareCall 不等它）。
  timers.fire()
  assert.equal(registry.length, 1)
  h.openai.state.responses.push(() => sse(textTurn('two')))
  const during = await h.adapter.prepareCall(CODEX_ROUTE, MODEL)
  assert.equal((await collect(during.stream(request()))).error, undefined)
  assert.equal(lastVersion('/codex/responses'), '0.172.0')
  // 请求里只有写本插件名字与版本的 User-Agent（没有系统、架构），不跟随重定向。
  assert.equal(registry[0].url, CODEX_DIST_TAGS_URL)
  assert.deepEqual(registry[0].init.headers, { accept: 'application/json', 'user-agent': 'forge_subscription/' + PLUGIN_VERSION })
  assert.equal(registry[0].init.redirect, 'error')

  // npm 说 latest 是 0.180.0（预览版的 tag 不看）：采用；目录在后台按新版本重读，多了一个模型，通知一次。
  registry[0].resolve(Response.json({ latest: '0.180.0', alpha: '0.181.0-alpha.2' }))
  await source.idle()
  assert.equal(source.current(), '0.180.0')
  await waitFor(() => notices.length === 1, '目录变了的通知')
  assert.deepEqual(modelsVersions(), [['0.172.0', '0.172.0'], ['0.180.0', '0.180.0']])
  assert.deepEqual((await h.adapter.listModels(CODEX_ROUTE)).map((model) => model.id), ['gpt-7-sol', 'gpt-6.2-sol', 'gpt-5.5'])
  assert.equal(modelsVersions().length, 2, '按新版本读过之后照常缓存')
  h.openai.state.responses.push(() => sse(textTurn('three')))
  assert.equal((await collect(h.adapter.stream(request()))).error, undefined)
  assert.equal(lastVersion('/codex/responses'), '0.180.0')
  await h.api.refresh({ accountId: a.accountId })
  assert.equal(lastVersion('/wham/usage'), '0.180.0')
  // 下一次最早一天之后。
  assert.deepEqual(timers.pending().map((entry) => entry.ms), [24 * 60 * 60_000])

  // 再查到同一个版本：什么也不变，不重读目录、不通知。
  timers.fire()
  registry[1].resolve(Response.json({ latest: '0.180.0' }))
  await source.idle()
  await tick(20)
  assert.deepEqual([notices.length, modelsVersions().length], [1, 2])

  // 版本又换了，但新版本读出来的目录和之前一样：重读，不通知。
  h.openai.state.models = (_who, version) => Response.json({ models: version === '0.172.0' ? MODEL_ROWS : [GPT7, ...MODEL_ROWS] })
  timers.fire()
  registry[2].resolve(Response.json({ latest: '0.181.0' }))
  await source.idle()
  await waitFor(() => modelsVersions().length === 3, '按 0.181.0 重读目录')
  await tick(20)
  assert.deepEqual([notices.length, modelsVersions().at(-1)], [1, ['0.181.0', '0.181.0']])

  // 路由卸载之后：版本再换也不再为它读目录、不再通知；版本来源卸载后计时器都停了。
  h.adapter.dispose()
  timers.fire()
  registry[3].resolve(Response.json({ latest: '0.190.0' }))
  await source.idle()
  await tick(20)
  assert.deepEqual([source.current(), notices.length, modelsVersions().length], ['0.190.0', 1, 3])
  source.dispose()
  assert.deepEqual(timers.pending(), [])
})
