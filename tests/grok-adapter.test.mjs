// Grok 原生接入的贯通测试：真实的服务层与状态文件（临时目录）+ 假的 xAI（fetch 是假的，不联网）。
//   - 登录经服务层：凭据包只进凭据库，账号登记里只有引用名；读额度时令牌轮换、写回同一条；移除删掉它。
//   - 模型路由 forge-grok：完整的工具往返（含推理回放）、出内容前 429 换号、出内容后不换号、401 刷新后重发、426 原话交出、
//     目录缓存与负缓存、DSH 中途走开时上游被关掉。
//   - 任何地方都不出现令牌：盘点、路由的响应、状态文件、日志、错误信息。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createService } from '../host/service.js'
import { routeTable, toFetchHandler, BASE } from '../host/routes.js'
import { normalizeConfig } from '../host/config.js'
import { KEY_PROVIDERS } from '../providers/key/index.js'
import { DEFAULT_SLOT } from '../providers/runtime/index.js'
import { accountIdFor } from '../core/ids.js'
import { openState, upsertDiscovered } from '../store/state.js'
import { createGrokProvider, parseBundle, buildBundle, GrokWireError, GROK_ROUTE, GROK_ROUTE_NAME, RETRY_POLICY } from '../providers/grok/index.js'
import { FALLBACK_MODELS, cents, parseBilling, parseModelPage, parseModelRow, parseUser, proxyHeaders, usableRow } from '../providers/grok/catalog.js'
import { resolvedInfo } from '../providers/grok/adapter.js'
import { AUTH_COOLDOWN_MS } from '../core/selection.js'
import { isolateRuntimes } from './kimi-harness.mjs'

const PROXY = 'https://cli-chat-proxy.grok.com/v1'
const AUTH = 'https://auth.x.ai'
const MINUTE = 60_000
const tick = (ms = 2) => new Promise((resolve) => setTimeout(resolve, ms))
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
let mintSeq = 0
/** 一个像 JWT 的令牌（不验签，只要载荷能读）。 */
const jwt = (claims) => b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ ...claims, n: ++mintSeq }) + '.sig' + mintSeq
const claimsOf = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))

const MODEL_ROWS = [
  { id: 'grok-4.6', model: 'grok-4.6', name: 'Grok 4.6', context_window: 500000, api_backend: 'responses', max_completion_tokens: 64000, reasoning_efforts: [{ value: 'high', label: 'High Effort', default: true }, { value: 'low' }] },
  { id: 'grok-hidden', name: 'Hidden', hidden: true },
  { id: 'grok-chat', name: 'Chat only', api_backend: 'chat_completions' },
]
const BILLING = { config: { creditUsagePercent: 25, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-11-21T00:00:00Z', end: '2099-11-28T00:00:00Z' }, prepaidBalance: {}, onDemandCap: { val: '1000' } }, subscription_tier: 'SuperGrok' }
const USAGE = { input_tokens: 50, output_tokens: 20, total_tokens: 70, input_tokens_details: { cached_tokens: 10 }, output_tokens_details: { reasoning_tokens: 8 } }

/** SSE 响应体：每个事件一帧。 */
const sse = (events) => new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
const created = { type: 'response.created', response: { id: 'resp_1', status: 'in_progress', output: [] } }
const toolTurn = [
  created,
  { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', output_index: 0, summary_index: 0, delta: 'Need the weather' },
  { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_weather', arguments: '' } },
  { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '{"city":"Paris"}' },
  { type: 'response.completed', response: { id: 'resp_1', status: 'completed', model: 'grok-4.6', usage: USAGE, output: [
    { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Need the weather' }], encrypted_content: 'ENC-BLOB-1', status: 'completed' },
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}', status: 'completed' },
  ] } },
]
const textTurn = (text) => [
  created,
  { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text },
  { type: 'response.completed', response: { id: 'resp_2', status: 'completed', model: 'grok-4.6', usage: USAGE, output: [{ type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text }] }] } },
]

/**
 * 假的 xAI：设备码登录、一次性的 refresh token（用过即作废）、只认自己发出的 access token 的代理。
 * 记下每个请求与发出去的每一个秘密（测试最后在各处搜它们）。
 */
function fakeXai() {
  const state = {
    /** 代理认的 access token → 账号。 @type {Map<string, { sub: string, email: string }>} */
    valid: new Map(),
    /** 还没用过的 refresh token → 账号。 */
    refresh: new Map(),
    requests: /** @type {Array<{ url: string, method: string, headers: Record<string, string>, body?: string }>} */ ([]),
    issued: /** @type {string[]} */ ([]),
    refreshes: 0,
    /** 不为 null 时，刷新请求等它放行才应答。 @type {Promise<unknown> | null} */
    hold: null,
    polls: 0,
    nextLogin: { sub: 'user-a', email: 'a@example.com' },
    /** /responses 的应答队列。 @type {Array<(request: { body: any, token: string, who: { sub: string } }) => Response>} */
    responses: [],
    models: () => Response.json({ data: MODEL_ROWS }),
    billing: () => Response.json(BILLING),
    user: () => Response.json({ subscriptionTier: 'SuperGrok', email: 'a@example.com' }),
  }
  const mint = (who) => {
    const access = jwt({ sub: who.sub, email: who.email, exp: Math.floor(Date.now() / 1000) + 3600 })
    const refresh = 'rt_' + who.sub + '_' + (++mintSeq) + '_' + 'r'.repeat(24)
    state.valid.set(access, who)
    state.refresh.set(refresh, who)
    state.issued.push(access, refresh)
    return { access_token: access, refresh_token: refresh, expires_in: 3600, token_type: 'Bearer' }
  }
  const fetch = async (url, init = {}) => {
    const href = String(url)
    const method = init.method ?? 'GET'
    const headers = Object.fromEntries(new Headers(init.headers).entries())
    const body = typeof init.body === 'string' ? init.body : undefined
    state.requests.push({ url: href, method, headers, ...(body === undefined ? {} : { body }) })
    if (href === AUTH + '/oauth2/device/code') {
      const device = 'dc_' + (++mintSeq) + '_' + 'd'.repeat(24)
      state.issued.push(device)
      return Response.json({ device_code: device, user_code: 'ABCD-1234', verification_uri: 'https://accounts.x.ai/device', verification_uri_complete: 'https://accounts.x.ai/device?user_code=ABCD-1234', expires_in: 600, interval: 1 })
    }
    if (href === AUTH + '/oauth2/token') {
      const form = new URLSearchParams(body)
      if (form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:device_code') {
        state.polls += 1
        if (state.polls % 2 === 1) return Response.json({ error: 'authorization_pending' }, { status: 400 })
        const who = state.nextLogin
        const idToken = jwt({ sub: who.sub, email: who.email })
        state.issued.push(idToken)
        return Response.json({ ...mint(who), id_token: idToken })
      }
      if (form.get('grant_type') === 'refresh_token') {
        state.refreshes += 1
        if (state.hold !== null) await state.hold
        const who = state.refresh.get(form.get('refresh_token'))
        if (who === undefined) return Response.json({ error: 'invalid_grant', error_description: 'refresh token was already used' }, { status: 400 })
        state.refresh.delete(form.get('refresh_token'))
        return Response.json(mint(who))
      }
    }
    if (href.startsWith(PROXY + '/')) {
      const token = (headers.authorization ?? '').replace(/^Bearer /, '')
      const who = state.valid.get(token)
      if (who === undefined) return Response.json({ error: 'Invalid or expired credentials (auth_kind=bearer, x_xai_token_auth=xai-grok-cli)' }, { status: 401 })
      const path = href.slice(PROXY.length)
      if (path === '/models' && method === 'GET') return state.models()
      if (path === '/billing?format=credits' && method === 'GET') return state.billing()
      if (path === '/user?include=subscription' && method === 'GET') return state.user()
      if (path === '/responses' && method === 'POST') {
        const next = state.responses.shift()
        if (next === undefined) throw new Error('测试没有准备这次 /responses 的应答')
        return next({ body: JSON.parse(body), token, who })
      }
    }
    throw new TypeError('fetch failed: 假的 xAI 不认识 ' + method + ' ' + href)
  }
  return { fetch, state, mint }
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
  }
}

/**
 * DSH 凭据库的替身。local 照 credentials-local 的样子：写入（set / unset）在一条队列上按调用先后排队，
 * 值只在写入落盘那一刻才变（之前 resolve 读到的还是旧值）；log 记下每次写入的开始与落盘。
 * @param {Record<string, string>} secrets @param {{ local?: boolean, writeDelayMs?: number }} [options]
 */
function credentialStore(secrets, options = {}) {
  const log = []
  let queue = Promise.resolve()
  const enqueue = (step) => { const run = queue.then(step); queue = run.catch(() => {}); return run }
  const write = (kind, ref, apply) => {
    if (!options.local) { log.push(kind + ' ' + ref); apply(); return Promise.resolve() }
    return enqueue(async () => { log.push(kind + '-start ' + ref); await tick(options.writeDelayMs ?? 20); apply(); log.push(kind + '-commit ' + ref) })
  }
  return {
    log,
    api: {
      resolve: async (ref) => (secrets[ref] === undefined ? undefined : { value: secrets[ref], source: 'file' }),
      set: (ref, value) => write('set', ref, () => { secrets[ref] = value }),
      unset: (ref) => write('unset', ref, () => { delete secrets[ref] }),
    },
  }
}

/** @param {any} t @param {{ adapter?: Record<string, unknown>, store?: { local?: boolean, writeDelayMs?: number } }} [options] */
async function harness(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'fsub-grok-'))
  const clock = { now: Date.now() }
  const xai = fakeXai()
  /** DSH 凭据库里的值。 @type {Record<string, string>} */
  const secrets = {}
  const store = credentialStore(secrets, options.store)
  const warnings = []
  const logger = { warn: (...args) => warnings.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' ')) }
  const grok = createGrokProvider({ fetch: xai.fetch, logger, now: () => clock.now, tokenOptions: { sleep: async () => {} }, loginOptions: { sleep: async () => {} } })
  const state = await openState({ stateDir: dir, now: () => clock.now })
  const changed = []
  const service = createService({
    state,
    now: () => clock.now,
    keyProviders: KEY_PROVIDERS,
    runtimeProviders: { grok: grok.runtime },
    credentials: () => store.api,
    accountsDir: join(dir, 'accounts'),
    llm: () => undefined,
    fetch: async () => { throw new Error('key 型供应商在这里用不到') },
    logger,
    config: normalizeConfig({}).value,
    onAccountsChanged: (provider) => changed.push(provider),
  })
  const calls = []
  const adapter = grok.createAdapter({ host: hostOf(service.native, calls), ...(options.adapter ?? {}) })
  t.after(async () => {
    await tick(20)
    await state.flush()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  return { dir, clock, xai, secrets, store, warnings, grok, state, service, api: service.api, native: service.native, adapter, calls, changed }
}

/** 经面板的登录流程登录一个账号（假的 xAI 第二次轮询就同意）。 */
async function login(h, who) {
  h.xai.state.nextLogin = who
  const started = await h.api.loginStart({ provider: 'grok' })
  for (let i = 0; i < 200; i++) {
    const view = (await h.api.loginStatus({ id: started.login.id })).login
    if (view.state === 'authorized' || view.state === 'failed') return view
    await tick()
  }
  throw new Error('登录没有结束')
}

const storedBundle = (h, accountId) => {
  const record = h.state.accounts.get().accounts.find((account) => account.accountId === accountId)
  return { ref: record.source.tokenRef, bundle: parseBundle(h.secrets[record.source.tokenRef]) }
}
const user = (text, id = 'u1') => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const TOOLS = [{ name: 'get_weather', description: 'Weather for a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }]
const responsesCalls = (h) => h.xai.state.requests.filter((request) => request.url === PROXY + '/responses')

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
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  return { content, finish }
}

// ── 解析 ──────────────────────────────────────────────────────────────────────

test('额度解析：零金额是 {}、新格式里缺席的百分比是 0、套餐字段是 subscription_tier、旧字段只在新字段缺席时用', () => {
  const parsed = parseBilling({ config: { currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2026-11-28T00:00:00Z' }, prepaidBalance: {}, monthlyLimit: { val: '20000' }, used: { val: 5000 } }, subscription_tier: 'SuperGrok Heavy' })
  assert.deepEqual(parsed.windows, [{ kind: 'weekly', usedPercent: 0, resetsAt: '2026-11-28T00:00:00Z', status: null }])
  assert.deepEqual(parsed.balances, { USD: { total: 0 } })
  assert.equal(parsed.plan, 'SuperGrok Heavy')
  // 旧格式：只有月上限与已用。
  assert.deepEqual(parseBilling({ config: { monthlyLimit: { val: 20000 }, used: { val: 5000 }, billingPeriodEnd: '2026-12-01T00:00:00Z' } }).windows, [{ kind: 'monthly', usedPercent: 25, resetsAt: '2026-12-01T00:00:00Z', status: null }])
  // 包装不在就是「不知道」，不当成 0。
  assert.equal(cents(undefined), null)
  assert.equal(cents({}), 0)
  assert.equal(cents({ val: '1234' }), 1234)
  assert.equal(parseBilling({ config: { creditUsagePercent: 40, prepaidBalance: { val: 1234 } } }).balances.USD.total, 12.34)
  // 不认识的周期类型不硬套。
  assert.deepEqual(parseBilling({ config: { creditUsagePercent: 5, currentPeriod: { type: 'USAGE_PERIOD_TYPE_NEW' } } }).windows[0], { kind: 'unknown', scope: 'USAGE_PERIOD_TYPE_NEW', usedPercent: 5, resetsAt: null, status: null })
  assert.throws(() => parseBilling({ config: {} }), { code: 'MALFORMED_RESPONSE' })
  assert.throws(() => parseBilling({}), { code: 'MALFORMED_RESPONSE' })
  // 本周期还没用过、也不是统一计费的账号：proto3 省掉了 0 的百分比、false 的 isUnifiedBillingUser 和空的 productUsage，
  // 只剩计费周期。报了周期，缺席的总额度就是已用 0%（Shunt 的线上观察），不是「读不出」。
  for (const config of [{ billingPeriodEnd: '2026-10-15T13:21:11Z' }, { billingPeriodStart: '2026-09-15T13:21:11Z', billingPeriodEnd: '2026-10-15T13:21:11Z' }, { billingPeriodStart: '2026-09-15T13:21:11Z' }]) {
    assert.deepEqual(parseBilling({ config }).windows, [{ kind: 'unknown', scope: '计费周期', usedPercent: 0, resetsAt: config.billingPeriodEnd ?? null, status: null }], JSON.stringify(config))
  }
  // 有旧字段时仍按旧格式算，周期只给重置时间。
  assert.deepEqual(parseBilling({ config: { monthlyLimit: { val: 1000 }, used: {}, billingPeriodEnd: '2026-12-01T00:00:00Z' } }).windows, [{ kind: 'monthly', usedPercent: 0, resetsAt: '2026-12-01T00:00:00Z', status: null }])
  assert.deepEqual(parseBilling({ config: { creditUsagePercent: 100, billingPeriodEnd: '2026-09-07T13:57:33Z', productUsage: [{ product: 'GrokBuild', usagePercent: 99 }] } }).windows.map((w) => w.usedPercent), [100])
  assert.deepEqual(parseUser({ subscriptionTier: 'supergrok', email: 'x@example.com' }), { plan: 'supergrok', email: 'x@example.com' })
})

test('目录解析：两种写法、_meta、档位菜单与缺省、坏的 baseUrl 不要、上下文窗口 0 的行丢掉、翻页只跟同源', () => {
  const row = parseModelRow({ id: 'grok-x', _meta: { model: 'grok-x-wire', totalContextTokens: 123456 }, maxCompletionTokens: 9000, reasoningEfforts: ['low', { value: 'high', default: true }, 'bogus'], variants: [{ effort: 'high', model_id: 'grok-x-high' }], baseUrl: 'https://evil.example.com/v1', streamToolCalls: true })
  assert.deepEqual(row, { id: 'grok-x', model: 'grok-x', name: 'grok-x', contextWindow: 123456, maxCompletionTokens: 9000, reasoningEfforts: [{ value: 'low' }, { value: 'high', default: true }], defaultReasoningEffort: 'high', variants: [{ effort: 'high', model_id: 'grok-x-high' }], streamToolCalls: true })
  // capabilities 风格的菜单没标缺省：不发档位，由服务端定。
  assert.equal(parseModelRow({ id: 'm', capabilities: { reasoning_effort: ['low', 'high'] } }).defaultReasoningEffort, undefined)
  assert.equal(parseModelRow({ id: 'm', reasoning_efforts: ['low', 'high'] }).defaultReasoningEffort, 'low')
  assert.equal(parseModelRow({ id: 'm', context_window: 0 }), null)
  assert.equal(parseModelRow({ id: 'm' }).contextWindow, 256000)
  const page = parseModelPage({ data: [{ id: 'a' }, { id: 'a' }, {}], has_more: true, next_page_token: 'p2' }, PROXY + '/models')
  assert.deepEqual([page.rows.map((r) => r.id), page.next], [['a'], PROXY + '/models?page_token=p2'])
  assert.equal(parseModelPage({ data: [{ id: 'a' }], next: 'https://elsewhere.example/models?p=2' }, PROXY + '/models').next, null)
  assert.deepEqual(FALLBACK_MODELS.map((r) => [r.id, r.contextWindow, r.defaultReasoningEffort]), [['grok-4.6', 500000, 'high'], ['grok-4.5', 500000, 'high']])
  // 行里的 baseUrl：只留 https 的 xAI 主机；回环、https 的 localhost、别的主机都当没写（令牌不会被一行目录引走）。
  for (const baseUrl of ['http://127.0.0.1:8080/v1', 'http://localhost/v1', 'https://localhost/v1', 'http://[::1]/v1', 'https://evil.example.com/v1', 'http://api.x.ai/v1']) {
    assert.equal('baseUrl' in parseModelRow({ id: 'm', baseUrl }), false, baseUrl)
    assert.equal('baseUrl' in parseModelRow({ id: 'm', base_url: baseUrl }), false, baseUrl)
  }
  assert.equal(parseModelRow({ id: 'm', base_url: 'https://api.x.ai/v1/' }).baseUrl, 'https://api.x.ai/v1')
  // 接口风格照 OpenClaw：没写、responses、chat、language 能走本路由；chat_completions、messages 不能。
  assert.deepEqual(['responses', 'chat', 'language', undefined, 'chat_completions', 'messages'].map((apiBackend) => usableRow(parseModelRow({ id: 'm', ...(apiBackend === undefined ? {} : { api_backend: apiBackend }) }))), [true, true, true, true, false, false])
  // 目录、额度请求的头：X-XAI-Token-Auth 只发给 cli-chat-proxy。
  assert.equal(proxyHeaders({ accessToken: 't', clientVersion: '1.0.92', url: PROXY + '/models' })['x-xai-token-auth'], 'xai-grok-cli')
  assert.equal('x-xai-token-auth' in proxyHeaders({ accessToken: 't', clientVersion: '1.0.92', url: 'https://api.x.ai/v1/models' }), false)
  // 漏了地址不能悄悄少一个头。
  assert.throws(() => proxyHeaders({ accessToken: 't', clientVersion: '1.0.92' }), TypeError)
})

// ── 登录、额度、移除 ──────────────────────────────────────────────────────────

test('登录经服务层：凭据包只进凭据库，账号登记里只有引用名；读额度时令牌轮换写回同一条；403 不刷新；移除删掉凭据', async (t) => {
  const h = await harness(t)
  const before = await h.api.inventory()
  assert.deepEqual(before.providers.find((p) => p.id === 'grok').login.methods, [{ id: 'device', label: '登录', kind: 'device' }, { id: 'api-key', label: 'API key', kind: 'api-key' }])

  const done = await login(h, { sub: 'user-a', email: 'a@example.com' })
  assert.equal(done.state, 'authorized')
  assert.deepEqual(h.changed, ['grok'])
  const account = done.inventory.providers.find((p) => p.id === 'grok').accounts.find((a) => a.accountId === done.accountId)
  assert.deepEqual([account.email, account.plan, account.auth, account.origin, account.quotaSource], ['a@example.com', 'SuperGrok', 'device', 'managed', 'live'])
  assert.deepEqual(account.windows.map((w) => [w.kind, w.usedPercent]), [['weekly', 25]])
  // 设备码请求：Grok Build 的十个 scope，不带 referrer。
  const deviceRequest = h.xai.state.requests.find((r) => r.url === AUTH + '/oauth2/device/code')
  assert.equal(new URLSearchParams(deviceRequest.body).get('scope').split(' ').length, 10)
  assert.equal(new URLSearchParams(deviceRequest.body).get('referrer'), null)

  const { ref, bundle } = storedBundle(h, done.accountId)
  assert.match(ref, /^FORGE_SUBSCRIPTION_GROK_[0-9A-F]{12}$/)
  assert.deepEqual([bundle.sub, bundle.email], ['user-a', 'a@example.com'])
  assert.ok(h.xai.state.valid.has(bundle.accessToken))
  await h.state.flush()
  const record = JSON.parse(await readFile(join(h.dir, 'accounts.json'), 'utf8')).accounts.find((a) => a.accountId === done.accountId)
  assert.deepEqual(record.source, { kind: 'runtime-slot', slot: record.source.slot, auth: 'device', managed: true, tokenRef: ref })
  // billing 请求带的是推理同一组身份头，没有用户标识。
  const billing = h.xai.state.requests.find((r) => r.url === PROXY + '/billing?format=credits')
  assert.deepEqual([billing.headers['x-xai-token-auth'], billing.headers['x-grok-client-version'], billing.headers['x-userid'], billing.headers['user-agent'].startsWith('grok-shell/1.0.92 (')], ['xai-grok-cli', '1.0.92', undefined, true])

  // 令牌快到期（撑不过一次刷新的总时限）：读额度前先刷新并等它，新的一对经读写口写回同一条，账单用的是新令牌。
  h.secrets[ref] = buildBundle({ ...bundle, expiresAt: h.clock.now + 20_000 })
  const refreshed = await h.api.refresh({ accountId: done.accountId })
  assert.equal(refreshed.ok, true)
  assert.equal(h.xai.state.refreshes, 1)
  const rotated = parseBundle(h.secrets[ref])
  assert.notEqual(rotated.refreshToken, bundle.refreshToken)
  assert.notEqual(rotated.accessToken, bundle.accessToken)
  assert.ok(rotated.expiresAt > h.clock.now + 30 * MINUTE)
  assert.equal(h.xai.state.requests.filter((r) => r.url.endsWith('/billing?format=credits')).at(-1).headers.authorization, 'Bearer ' + rotated.accessToken)
  // 旧的 refresh token 已经作废：再用就会 invalid_grant（这里确认没有被重用）。
  assert.equal(h.xai.state.refresh.has(bundle.refreshToken), false)

  // 账单没有套餐名时读一次 /user，之后缓存。
  h.xai.state.billing = () => Response.json({ config: { creditUsagePercent: 30, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY' } } })
  await h.api.refresh({ accountId: done.accountId })
  await h.api.refresh({ accountId: done.accountId })
  assert.equal(h.xai.state.requests.filter((r) => r.url.endsWith('/user?include=subscription')).length, 1)

  // 403 是套餐或策略门槛：如实报错，不刷新令牌。
  h.xai.state.billing = () => Response.json({ code: 'permission_denied', error: "The model 'grok-build' requires a Grok subscription." }, { status: 403 })
  await assert.rejects(h.api.refresh({ accountId: done.accountId }), (error) => {
    assert.equal(error.code, 'QUOTA_UPSTREAM_ERROR')
    assert.match(error.message, /requires a Grok subscription/)
    return true
  })
  assert.equal(h.xai.state.refreshes, 1)

  // 移除：凭据库里那一条一起删掉，路由的账号表里也没有了。
  await h.api.accountAction('remove', { accountId: done.accountId })
  assert.equal(h.secrets[ref], undefined)
  assert.deepEqual(h.native.accounts('grok'), [])
  assert.deepEqual(h.changed, ['grok', 'grok'])
  assert.deepEqual(await h.adapter.listModels(GROK_ROUTE), [])
})

test('登录被拒绝或代理不认：不留账号，也不留凭据', async (t) => {
  const h = await harness(t)
  h.xai.state.billing = () => Response.json({ error: 'Invalid or expired credentials' }, { status: 401 })
  const failed = await login(h, { sub: 'user-z', email: 'z@example.com' })
  assert.equal(failed.state, 'failed')
  assert.match(failed.message, /不认这次登录/)
  await tick(10)
  assert.deepEqual(Object.keys(h.secrets), [])
  assert.deepEqual(h.native.accounts('grok'), [])
})

// ── 模型路由 ──────────────────────────────────────────────────────────────────

test('路由：完整的工具往返，推理只在它的工具调用都还在时回放；头、体与用量照约定', async (t) => {
  const h = await harness(t)
  const a = await login(h, { sub: 'user-a', email: 'a@example.com' })
  assert.deepEqual(h.adapter.providerInfo(GROK_ROUTE), { id: GROK_ROUTE, name: GROK_ROUTE_NAME })
  assert.equal(h.adapter.providerRetryPolicy(GROK_ROUTE), RETRY_POLICY)
  const info = await h.adapter.resolveModel(GROK_ROUTE, 'grok-4.6')
  assert.deepEqual(info, {
    provider: GROK_ROUTE, id: 'grok-4.6', name: 'Grok 4.6', inputModalities: ['text'], context: { contextWindow: 500000 }, defaultMaxTokens: 64000,
    reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High Effort' }], defaultEffort: 'high' },
  })

  h.xai.state.responses.push(() => sse(toolTurn))
  const system = { id: 's0', role: 'system', content: [{ type: 'text', text: 'You are terse.' }], source: { kind: 'system' } }
  const prepared = await h.adapter.prepareCall(GROK_ROUTE, 'grok-4.6')
  const first = await collect(prepared.stream({ provider: GROK_ROUTE, model: 'grok-4.6', reasoningEffort: 'high', messages: [system, user('Weather in Paris?')], tools: TOOLS, sessionId: 'sess-1' }))
  assert.equal(first.error, undefined)
  assert.deepEqual(first.chunks.map((c) => c.type), ['block-start', 'reasoning-delta', 'block-start', 'tool-call-delta', 'tool-call-delta', 'block-end', 'block-end', 'usage', 'finish'])
  const step1 = assemble(first.chunks)
  assert.deepEqual(step1.finish.reason, { kind: 'tool-calls' })
  assert.deepEqual(step1.content[1], { type: 'tool-call', id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' })
  // 推理 token 算在输出里；总数用线上给的。
  assert.deepEqual(first.chunks.find((c) => c.type === 'usage').usage, { inputTokens: 40, outputTokens: 20, cacheReadTokens: 10, reasoningTokens: 8, totalTokens: 70 })

  const request1 = responsesCalls(h)[0]
  const { bundle } = storedBundle(h, a.accountId)
  assert.equal(request1.headers.authorization, 'Bearer ' + bundle.accessToken)
  assert.deepEqual([request1.headers['x-xai-token-auth'], request1.headers['x-grok-client-version'], request1.headers['x-grok-client-identifier'], request1.headers['x-grok-client-mode'], request1.headers['x-grok-model-override'], request1.headers.accept], ['xai-grok-cli', '1.0.92', 'grok-shell', 'interactive', 'grok-4.6', 'text/event-stream'])
  assert.equal(request1.headers['x-userid'], undefined)
  const body1 = JSON.parse(request1.body)
  assert.deepEqual(body1.input[0], { type: 'message', role: 'system', content: 'You are terse.' })
  assert.deepEqual([body1.reasoning, body1.include, body1.store, body1.stream, body1.prompt_cache_key, body1.max_output_tokens, body1.tool_choice], [{ effort: 'high', summary: 'concise' }, ['reasoning.encrypted_content'], false, true, 'sess-1', 64000, 'auto'])
  assert.equal('instructions' in body1 || 'previous_response_id' in body1, false)

  // 第二步：DSH 把工具结果和带 replayState 的助手消息送回来。
  h.xai.state.responses.push(() => sse(textTurn('18°C and sunny.')))
  const assistant = { id: 'a1', role: 'assistant', content: step1.content, source: { kind: 'model', provider: GROK_ROUTE, model: 'grok-4.6', replayState: step1.finish.replayState } }
  const toolResult = { id: 't1', role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: '18°C, sunny' }], source: { kind: 'tool', callId: 'call_1' } }
  const second = await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [system, user('Weather in Paris?'), assistant, toolResult], tools: TOOLS, sessionId: 'sess-1', purpose: 'session-title' }))
  assert.equal(second.error, undefined)
  assert.deepEqual(assemble(second.chunks).content, [{ type: 'text', text: '18°C and sunny.' }])
  const request2 = responsesCalls(h)[1]
  assert.equal(request2.headers['x-grok-client-mode'], 'headless')
  assert.deepEqual(JSON.parse(request2.body).input.slice(2), [
    { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Need the weather' }], encrypted_content: 'ENC-BLOB-1' },
    { type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' },
    { type: 'function_call_output', call_id: 'call_1', output: '18°C, sunny' },
  ])

  // 工具调用被拿掉了（比如历史被改过）：推理项不再单独送回去。
  h.xai.state.responses.push(() => sse(textTurn('ok')))
  const trimmed = { ...assistant, content: step1.content.filter((block) => block.type !== 'tool-call') }
  await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('Weather in Paris?'), trimmed, user('again', 'u2')], sessionId: 'sess-1' }))
  assert.equal(JSON.parse(responsesCalls(h)[2].body).input.some((item) => item.type === 'reasoning'), false)
  // 每一步都拿了选号、也都释放了；读不到也不扫凭据库。
  assert.equal(h.calls.filter((c) => c === 'acquire').length, 3)
  assert.equal(h.calls.filter((c) => c === 'release').length, 3)
})

test('路由：推理档位从低到高交给 DSH，缺省档不跟着变——厂商没标缺省、给 high、low 时，缺省仍是它的第一项 high，不给档位的请求以 high 发出；目录里的行不被改动', async (t) => {
  const h = await harness(t)
  await login(h, { sub: 'user-a', email: 'a@example.com' })
  const raw = { id: 'grok-plain', name: 'Grok Plain', context_window: 500000, api_backend: 'responses', reasoning_efforts: ['high', 'low'] }
  h.xai.state.models = () => Response.json({ data: [raw] })
  const info = await h.adapter.resolveModel(GROK_ROUTE, 'grok-plain')
  assert.deepEqual(info.reasoning, { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' })
  h.xai.state.responses.push(() => sse(textTurn('ok')))
  const prepared = await h.adapter.prepareCall(GROK_ROUTE, 'grok-plain')
  assert.equal((await collect(prepared.stream({ provider: GROK_ROUTE, model: 'grok-plain', messages: [user('hi')] }))).error, undefined)
  assert.equal(JSON.parse(responsesCalls(h)[0].body).reasoning.effort, 'high')

  // 七档都排得对；传进去的行原样
  const row = parseModelRow({ ...raw, reasoning_efforts: ['max', 'high', 'none', 'xhigh', 'low', 'medium', 'minimal'] })
  const before = structuredClone(row)
  const all = resolvedInfo(GROK_ROUTE, row)
  assert.deepEqual(all.reasoning.efforts.map((effort) => effort.id), ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(all.reasoning.defaultEffort, 'max')
  assert.deepEqual(row, before)
})

test('推理档位：不认识的档排在所有认识的之后（几个不认识的之间照厂商的次序），缺省档与传进去的行不变', () => {
  const row = (...values) => ({ id: 'grok-x', name: 'Grok X', contextWindow: 500000, reasoningEfforts: values.map((value) => ({ value })), defaultReasoningEffort: 'high' })
  const ids = (info) => info.reasoning.efforts.map((effort) => effort.id)
  const given = row('turbo', 'high', 'low')
  const before = structuredClone(given)
  const info = resolvedInfo(GROK_ROUTE, given)
  assert.deepEqual(ids(info), ['low', 'high', 'turbo'])
  assert.equal(info.reasoning.defaultEffort, 'high')
  assert.deepEqual(given, before)
  assert.deepEqual(ids(resolvedInfo(GROK_ROUTE, row('turbo', 'max', 'eco', 'low'))), ['low', 'max', 'turbo', 'eco'])
})

test('推理档位：七个认识的档倒着给，交出去从低到高', () => {
  const row = { id: 'grok-x', name: 'Grok X', contextWindow: 500000, reasoningEfforts: ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none'].map((value) => ({ value })) }
  assert.deepEqual(resolvedInfo(GROK_ROUTE, row).reasoning.efforts.map((effort) => effort.id), ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
})

test('路由：缺省档在中间（厂商给 xhigh、high、medium、low，标着 high）——交给 DSH 的缺省是 high，不是排好后的第一项或最后一项，也不是厂商的第一项；不给档位与照 DSH 给缺省档的请求都以 high 发出', async (t) => {
  const h = await harness(t)
  await login(h, { sub: 'user-a', email: 'a@example.com' })
  h.xai.state.models = () => Response.json({ data: [{ id: 'grok-mid', name: 'Grok Mid', context_window: 500000, api_backend: 'responses', reasoning_efforts: ['xhigh', { value: 'high', default: true }, 'medium', 'low'] }] })
  const { reasoning } = await h.adapter.resolveModel(GROK_ROUTE, 'grok-mid')
  assert.deepEqual([reasoning.efforts.map((effort) => effort.id), reasoning.defaultEffort], [['low', 'medium', 'high', 'xhigh'], 'high'])
  // 会话没选档位时，DSH 把 defaultEffort 填进请求
  for (const given of [{}, { reasoningEffort: reasoning.defaultEffort }]) {
    h.xai.state.responses.push(() => sse(textTurn('ok')))
    const prepared = await h.adapter.prepareCall(GROK_ROUTE, 'grok-mid')
    assert.equal((await collect(prepared.stream({ provider: GROK_ROUTE, model: 'grok-mid', messages: [user('hi')], ...given }))).error, undefined)
    assert.equal(JSON.parse(responsesCalls(h).at(-1).body).reasoning.effort, 'high', JSON.stringify(given))
  }
})

test('路由：输出上限——DSH 调低的数照发，给目录上限或不给都发目录上限；写满了的 finish 恰好是 { kind: max-tokens }，不带 maxTokens（那个键归 DSH 补）', async (t) => {
  const h = await harness(t)
  await login(h, { sub: 'user-a', email: 'a@example.com' })
  const truncated = [
    created,
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'cut' },
    { type: 'response.incomplete', response: { id: 'resp_1', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, model: 'grok-4.6', usage: USAGE, output: [{ type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'cut' }] }] } },
  ]
  // 29994：DSH 0.4 在 500000 的窗口里装了约 460000 个 token 时算出来的（真安装上由 tools/dsh-contract/ 核）
  for (const [given, wire] of [[29_994, 29_994], [64_000, 64_000], [undefined, 64_000]]) {
    const label = 'maxTokens ' + given
    h.xai.state.responses.push(() => sse(truncated))
    const prepared = await h.adapter.prepareCall(GROK_ROUTE, 'grok-4.6')
    const { chunks, error } = await collect(prepared.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')], ...(given === undefined ? {} : { maxTokens: given }) }))
    assert.equal(error, undefined, label)
    assert.equal(JSON.parse(responsesCalls(h).at(-1).body).max_output_tokens, wire, label)
    const { content, finish } = assemble(chunks)
    assert.deepEqual(content, [{ type: 'text', text: 'cut' }], label)
    assert.deepEqual(finish.reason, { kind: 'max-tokens' }, label)
  }
})

test('路由：出内容之前额度用尽（402）换下一个账号并记冷却；出内容之后的失败不换号、不重发', async (t) => {
  const h = await harness(t)
  const a = await login(h, { sub: 'user-a', email: 'a@example.com' })
  const b = await login(h, { sub: 'user-b', email: 'b@example.com' })
  // 打开这一家的自动切换（缺省是关，主人 2026-12-05；关着的样子见下一条）。只有额度用尽换号（别的失败见上面那张表）。
  await h.api.setAutoSwitch({ provider: 'grok', enabled: true })
  const seen = []
  h.xai.state.responses.push(({ who }) => { seen.push(who.sub); return Response.json({ error: 'You have run out of credits' }, { status: 402, headers: { 'retry-after': '30' } }) })
  h.xai.state.responses.push(({ who }) => { seen.push(who.sub); return sse(textTurn('hello from b')) })
  const switched = await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')], sessionId: 'sess-2' }))
  assert.equal(switched.error, undefined)
  assert.deepEqual(seen, ['user-a', 'user-b'])
  assert.deepEqual(assemble(switched.chunks).content, [{ type: 'text', text: 'hello from b' }])
  const inventory = await h.api.inventory()
  const accounts = inventory.providers.find((p) => p.id === 'grok').accounts
  assert.equal(accounts.find((x) => x.accountId === a.accountId).cooldownUntil, new Date(h.clock.now + 30_000).toISOString())
  assert.equal(accounts.find((x) => x.accountId === b.accountId).cooldownUntil, null)

  // 出了第一段文字之后流里报限流：原样抛给 DSH，不换号、不重发；记进选号服务，但限流不记冷却。
  h.xai.state.responses.push(({ who }) => { seen.push(who.sub); return sse([created, { type: 'response.output_text.delta', item_id: 'm', output_index: 0, delta: 'Hel' }, { type: 'error', code: 'rate_limit_exceeded', message: 'Rate limit reached for requests' }]) })
  const broken = await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')], sessionId: 'sess-2' }))
  assert.deepEqual(broken.chunks.map((c) => c.type), ['block-start', 'text-delta'])
  assert.equal(broken.error.code, 'RATE_LIMIT')
  assert.deepEqual(broken.error.failure.code, 'RATE_LIMIT')
  assert.deepEqual(seen, ['user-a', 'user-b', 'user-b'])
  assert.equal(h.calls.filter((c) => c === 'failAfterOutput').length, 1)
  assert.deepEqual(h.native.cooldowns().map((entry) => entry.accountId), [a.accountId])

  // 出了第一段文字之后流里报额度用尽：同样原样抛给 DSH、不换号不重发；额度冷却照记。
  h.xai.state.responses.push(({ who }) => { seen.push(who.sub); return sse([created, { type: 'response.output_text.delta', item_id: 'm', output_index: 0, delta: 'Hel' }, { type: 'error', code: 'quota_exceeded', message: 'You have run out of credits' }]) })
  const spent = await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')], sessionId: 'sess-2' }))
  assert.deepEqual(spent.chunks.map((c) => c.type), ['block-start', 'text-delta'])
  assert.equal(spent.error.code, 'ACCOUNT_QUOTA')
  assert.deepEqual(seen, ['user-a', 'user-b', 'user-b', 'user-b'])
  assert.equal(h.calls.filter((c) => c === 'failAfterOutput').length, 2)

  // 两个账号都在冷却：RATE_LIMIT 带等待时间，DSH 会等。
  const pool = await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')], sessionId: 'sess-2' }))
  assert.equal(pool.error.code, 'RATE_LIMIT')
  assert.ok(pool.error.failure.providerRetryAfterMs > 0 && pool.error.failure.providerRetryAfterMs <= 120_000)
})

test('路由：自动切换缺省是关（主人 2026-12-05）：没设过开关时，出内容之前的额度用尽只记冷却，这一步不换号，原样交给 DSH', async (t) => {
  const h = await harness(t)
  const a = await login(h, { sub: 'user-a', email: 'a@example.com' })
  await login(h, { sub: 'user-b', email: 'b@example.com' })
  assert.equal((await h.api.inventory()).providers.find((p) => p.id === 'grok').autoSwitch, false)
  const seen = []
  h.xai.state.responses.push(({ who }) => { seen.push(who.sub); return Response.json({ error: { message: 'Usage limit reached for your subscription', type: 'usage_limit_reached' } }, { status: 429, headers: { 'retry-after': '30' } }) })
  const failed = await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')], sessionId: 'sess-default' }))
  assert.equal(failed.error.code, 'ACCOUNT_QUOTA')
  assert.deepEqual(failed.chunks, [])
  assert.deepEqual(seen, ['user-a'])
  const accounts = (await h.api.inventory()).providers.find((p) => p.id === 'grok').accounts
  assert.equal(accounts.find((x) => x.accountId === a.accountId).cooldownUntil, new Date(h.clock.now + 30_000).toISOString())
})

// ── 主人 2026-12-05：「换号一直都是明确额度错误」「自动切换默认是关，但是可以打开」 ─────────────────────
//
// 出内容之前的每一类失败，自动切换开、关两种：只有明确的额度用尽、开着时，这一次请求换到另一个账号重发；
// 别的失败都只发给当前账号、原样交给 DSH（码与适配器今天给的一样）。限速、服务端、超时、空回答、断流、连不上不记冷却
// （DSH 对同一步的重试仍落在这个号上）；登录类照旧记冷却、标出来给人看。
/** 永远不出一个字节的响应体：等这条路由的空闲时限。 */
const stalled = () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
const GROK_FAILURES = [
  { name: '限流（429）', reply: () => Response.json({ error: { message: 'Rate limit reached', type: 'rate_limit_error' } }, { status: 429, headers: { 'retry-after': '30' } }), code: 'RATE_LIMIT', retryAfterMs: 30_000 },
  { name: '服务端错误（503）', reply: () => new Response('busy', { status: 503 }), code: 'SERVER' },
  { name: '空闲超时', reply: stalled, code: 'TIMEOUT' },
  { name: '空回答（没有文字也没有工具调用）', reply: () => sse([created, { type: 'response.completed', response: { id: 'resp_e', status: 'completed', model: 'grok-4.6', output: [] } }]), code: 'EMPTY_RESPONSE' },
  { name: '流在终止事件之前就结束', reply: () => sse([created]), code: 'STREAM_CLOSED' },
  { name: '连不上', reply: () => { throw new TypeError('fetch failed') }, code: 'TRANSPORT' },
  // 401：适配器自己先强制刷新一次、在同一个号上重发一次（不是换号），再 401 才算登录失效。
  { name: '登录失效（刷新之后仍 401）', reply: () => Response.json({ error: 'Invalid or expired credentials' }, { status: 401 }), attempts: 2, code: 'AUTH', cools: 'AUTH', needsLogin: true },
  // 令牌一层报出的凭据类失败（假的令牌管理）：一个请求都没发出去。
  { name: '令牌一层：缺凭据', token: 'MISSING_CREDENTIAL', code: 'MISSING_CREDENTIAL', cools: 'MISSING_CREDENTIAL' },
  { name: '令牌一层：凭据无效', token: 'INVALID_CREDENTIAL', code: 'INVALID_CREDENTIAL', cools: 'INVALID_CREDENTIAL' },
]

for (const row of GROK_FAILURES) {
  for (const on of [true, false]) {
    test(`路由：只有明确的额度用尽才换号——出内容之前「${row.name}」，自动切换${on ? '开' : '关'}：只发给当前账号、原样交给 DSH，${row.cools === undefined ? '不记冷却' : '登录类照旧记冷却'}`, async (t) => {
      const h = await harness(t)
      const a = await login(h, { sub: 'user-a', email: 'a@example.com' })
      await login(h, { sub: 'user-b', email: 'b@example.com' })
      await h.api.setAutoSwitch({ provider: 'grok', enabled: on })
      // 登录失效要晚于登录时的那次读数，面板才标「需要重新登录」。
      h.clock.now += 1000
      const real = h.grok.tokens
      const tokens = {
        getValid: async (accountId, accessor, opts) => {
          if (row.token !== undefined && accountId === a.accountId) throw new GrokWireError('假的令牌管理：' + row.token, row.token)
          return real.getValid(accountId, accessor, opts)
        },
        forceRefresh: (...args) => real.forceRefresh(...args),
      }
      const adapter = h.grok.createAdapter({ host: hostOf(h.native, h.calls), idleTimeoutMs: 100, tokens })
      const seen = []
      for (let n = 0; n < (row.attempts ?? (row.token === undefined ? 1 : 0)); n++) h.xai.state.responses.push(({ who }) => { seen.push(who.sub); return row.reply() })
      // 换了号才会用到的那一个回答：没人取走，就是没有换号重发。
      h.xai.state.responses.push(({ who }) => { seen.push(who.sub); return sse(textTurn('hello from ' + who.sub)) })
      const failed = await collect(adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')], sessionId: 'sess-rule' }))
      assert.equal(failed.error?.code, row.code, '交给 DSH 的码与适配器今天给的一样')
      assert.equal(failed.error.failure.code, row.code)
      if (row.retryAfterMs !== undefined) assert.equal(failed.error.failure.providerRetryAfterMs, row.retryAfterMs)
      assert.deepEqual(failed.chunks, [])
      assert.deepEqual(seen, Array(row.attempts ?? (row.token === undefined ? 1 : 0)).fill('user-a'), '只发给了当前账号')
      assert.equal(h.xai.state.responses.length, 1, '没有换到另一个账号重发')
      assert.equal(h.calls.filter((c) => c === 'failBeforeOutput').length, 1)
      assert.equal(h.native.stats().bindings, 0)
      const cooling = h.native.cooldowns().map((entry) => [entry.accountId, entry.reason, entry.untilMs])
      if (row.cools === undefined) assert.deepEqual(cooling, [], '不记冷却')
      else assert.deepEqual(cooling, [[a.accountId, row.cools, h.clock.now + AUTH_COOLDOWN_MS]], '登录类照旧记冷却')
      const card = (await h.api.inventory()).providers.find((p) => p.id === 'grok').accounts.find((x) => x.accountId === a.accountId)
      assert.equal(card.needsLogin, row.needsLogin === true)
      // 下一次请求（也就是 DSH 对同一步的重试）：没记冷却就还是这个号。在冷却的号被之后的请求跳过（换号的池照旧，见 README「Grok 原生接入」）。
      const next = await collect(adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')], sessionId: 'sess-rule' }))
      assert.equal(next.error, undefined)
      assert.equal(seen.at(-1), row.cools === undefined ? 'user-a' : 'user-b')
    })
  }
}

test('路由：明确的额度用尽（402），自动切换开：这一次换到另一个账号重发、额度冷却照记；关：不换，原样交给 DSH', async (t) => {
  for (const on of [true, false]) {
    const h = await harness(t)
    const a = await login(h, { sub: 'user-a', email: 'a@example.com' })
    await login(h, { sub: 'user-b', email: 'b@example.com' })
    await h.api.setAutoSwitch({ provider: 'grok', enabled: on })
    const seen = []
    h.xai.state.responses.push(({ who }) => { seen.push(who.sub); return Response.json({ error: 'You have run out of credits' }, { status: 402, headers: { 'retry-after': '90' } }) })
    h.xai.state.responses.push(({ who }) => { seen.push(who.sub); return sse(textTurn('hello from ' + who.sub)) })
    const result = await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')], sessionId: 'sess-quota' }))
    if (on) {
      assert.equal(result.error, undefined)
      assert.deepEqual(seen, ['user-a', 'user-b'])
      assert.deepEqual(assemble(result.chunks).content, [{ type: 'text', text: 'hello from user-b' }])
    } else {
      assert.equal(result.error.code, 'ACCOUNT_QUOTA')
      assert.deepEqual(seen, ['user-a'])
      assert.equal(h.xai.state.responses.length, 1)
    }
    assert.deepEqual(h.native.cooldowns().map((entry) => [entry.accountId, entry.reason, entry.untilMs]), [[a.accountId, 'QUOTA_EXCEEDED', h.clock.now + 90_000]])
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
      if (frame === undefined) controller.error(new GrokWireError('Tool call "get_weather": bad arguments', 'INVALID_TOOL_ARGUMENTS'))
      else controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'))
    },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
}

test('路由：坏工具参数（出了工具调用的几块之后以 INVALID_TOOL_ARGUMENTS 失败）——原样交给 DSH，这个码在交给 DSH 的重试名单里；不换号、不记冷却；DSH 重发同一请求时还是同一个号（自动切换开、关都一样，另有一个可用的号）', async (t) => {
  for (const on of [true, false]) {
    const h = await harness(t)
    await login(h, { sub: 'user-a', email: 'a@example.com' })
    await login(h, { sub: 'user-b', email: 'b@example.com' })
    await h.api.setAutoSwitch({ provider: 'grok', enabled: on })
    const seen = []
    h.xai.state.responses.push(({ who }) => { seen.push(who.sub); return badArguments() })
    h.xai.state.responses.push(({ who }) => { seen.push(who.sub); return sse(textTurn('again')) })
    const options = { provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')], tools: TOOLS, sessionId: 'sess-bad-args' }
    const failed = await collect(h.adapter.stream(options))
    assert.equal(failed.error?.code, 'INVALID_TOOL_ARGUMENTS')
    assert.equal(failed.error.failure.code, 'INVALID_TOOL_ARGUMENTS')
    assert.ok(failed.chunks.some((chunk) => chunk.type === 'tool-call-delta'), '失败在出内容之后')
    assert.equal(failed.chunks.some((chunk) => chunk.type === 'finish'), false)
    assert.deepEqual(seen, ['user-a'], '适配器自己不重发、不换号')
    assert.equal(h.calls.filter((name) => name === 'failBeforeOutput').length, 0)
    assert.deepEqual(h.native.cooldowns(), [], '不记冷却')
    const policy = h.adapter.providerRetryPolicy(GROK_ROUTE)
    assert.equal(policy.mode, 'normal')
    assert.ok(policy.retryableCodes.includes(failed.error.code), 'DSH 会重发')
    // DSH 的重试：同一个请求再来一次。
    const again = await collect(h.adapter.stream(options))
    assert.equal(again.error, undefined)
    assert.deepEqual(assemble(again.chunks).content, [{ type: 'text', text: 'again' }])
    assert.deepEqual(seen, ['user-a', 'user-a'], '重发还在同一个号上')
    assert.equal(h.native.stats().bindings, 0)
  }
})

test('路由：401 先强制刷新一次再重发；再 401 才以 AUTH 失败并标成需要重新登录', async (t) => {
  const h = await harness(t)
  const a = await login(h, { sub: 'user-a', email: 'a@example.com' })
  const { ref, bundle } = storedBundle(h, a.accountId)
  // 服务端吊销了当前的 access token（还没到期）。
  h.xai.state.valid.delete(bundle.accessToken)
  h.xai.state.responses.push(() => sse(textTurn('after refresh')))
  const ok = await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')] }))
  assert.equal(ok.error, undefined)
  assert.equal(h.xai.state.refreshes, 1)
  const rotated = parseBundle(h.secrets[ref])
  assert.notEqual(rotated.accessToken, bundle.accessToken)
  // 被拒的那一次没有到达 /responses 的应答队列（代理在鉴权时就拒了），重发用的是新令牌。
  const sent = responsesCalls(h)
  assert.deepEqual(sent.map((r) => r.headers.authorization), ['Bearer ' + bundle.accessToken, 'Bearer ' + rotated.accessToken])

  // 刷新之后仍然 401：不再重试，AUTH，账号标成需要登录。
  h.clock.now += 1000
  h.xai.state.responses.push(() => Response.json({ error: 'Invalid or expired credentials' }, { status: 401 }))
  h.xai.state.responses.push(() => Response.json({ error: 'Invalid or expired credentials' }, { status: 401 }))
  const denied = await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')] }))
  assert.equal(denied.error.code, 'AUTH')
  assert.equal(denied.chunks.length, 0)
  assert.equal(h.xai.state.refreshes, 2)
  assert.equal(responsesCalls(h).length, 4)
  const account = (await h.api.inventory()).providers.find((p) => p.id === 'grok').accounts[0]
  assert.equal(account.needsLogin, true)
  assert.notEqual(account.cooldownUntil, null)

  // 重新登录：覆盖同一条凭据，登录失效记下的冷却随之清掉，马上就能用。
  h.clock.now += 1000
  h.xai.state.nextLogin = { sub: 'user-a', email: 'a@example.com' }
  const relogin = await h.api.loginStart({ accountId: a.accountId })
  let view = relogin.login
  for (let i = 0; i < 200 && view.state !== 'authorized' && view.state !== 'failed'; i++) { await tick(); view = (await h.api.loginStatus({ id: relogin.login.id })).login }
  assert.equal(view.state, 'authorized')
  assert.equal(storedBundle(h, a.accountId).ref, ref)
  const again = (await h.api.inventory()).providers.find((p) => p.id === 'grok').accounts[0]
  assert.deepEqual([again.needsLogin, again.cooldownUntil], [false, null])
  h.xai.state.responses.push(() => sse(textTurn('back again')))
  const back = await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')] }))
  assert.equal(back.error, undefined)
  assert.equal(responsesCalls(h).at(-1).headers.authorization, 'Bearer ' + storedBundle(h, a.accountId).bundle.accessToken)
})

test('路由：426 不换号、不重试，带着服务端的原话和该改的配置项', async (t) => {
  const h = await harness(t)
  await login(h, { sub: 'user-a', email: 'a@example.com' })
  await login(h, { sub: 'user-b', email: 'b@example.com' })
  h.xai.state.responses.push(() => new Response(JSON.stringify({ code: 'upgrade_required', error: 'Your Grok CLI version (1.0.92) is outdated. Please update to version 1.0.99 or later.' }), { status: 426, headers: { 'content-type': 'application/json' } }))
  const result = await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')] }))
  assert.equal(result.error.code, 'CLIENT_UPGRADE_REQUIRED')
  assert.equal(result.error.failure.status, 426)
  assert.ok(result.error.message.includes('Please update to version 1.0.99 or later.'))
  assert.match(result.error.message, /grokClientVersion/)
  assert.equal(responsesCalls(h).length, 1)
  assert.equal(RETRY_POLICY.retryableCodes.includes('CLIENT_UPGRADE_REQUIRED'), false)
})

test('路由：目录按账号缓存；失败时用内置目录并负缓存，不会每次都去打上游', async (t) => {
  const h = await harness(t)
  // 没有账号：路由的目录是空的。
  assert.deepEqual(await h.adapter.listModels(GROK_ROUTE), [])
  await login(h, { sub: 'user-a', email: 'a@example.com' })
  const modelsCalls = () => h.xai.state.requests.filter((r) => r.url === PROXY + '/models').length
  const listed = await h.adapter.listModels(GROK_ROUTE)
  assert.deepEqual(listed, [{ provider: GROK_ROUTE, id: 'grok-4.6', name: 'Grok 4.6', inputModalities: ['text'] }])
  await h.adapter.listModels(GROK_ROUTE)
  await h.adapter.resolveModel(GROK_ROUTE, 'grok-4.6')
  assert.equal(modelsCalls(), 1)
  // 面板的模型目录走同一份缓存。
  const panel = await h.api.models()
  assert.deepEqual(panel.providers.find((p) => p.id === 'grok').models.map((m) => [m.id, m.contextWindow, m.maxOutput, m.source]), [['grok-4.6', 500000, 64000, 'catalog']])
  assert.deepEqual(panel.providers.find((p) => p.id === 'grok').models.map((m) => [m.efforts, m.defaultEffort]), [[['low', 'high'], 'high']])
  assert.equal(modelsCalls(), 1)

  // 过了缓存期，目录接口坏了：用上一次的目录；负缓存期内不再去打。
  h.clock.now += 6 * MINUTE
  h.xai.state.models = () => new Response('upstream exploded', { status: 500 })
  assert.deepEqual((await h.adapter.listModels(GROK_ROUTE)).map((m) => m.id), ['grok-4.6'])
  await h.adapter.listModels(GROK_ROUTE)
  await h.adapter.resolveModel(GROK_ROUTE, 'grok-4.6')
  assert.equal(modelsCalls(), 2)
  assert.equal(h.warnings.filter((w) => w.includes('读不到 Grok 的实时模型目录')).length, 1)
  // 负缓存过期后再试一次。
  h.clock.now += 61_000
  await h.adapter.listModels(GROK_ROUTE)
  assert.equal(modelsCalls(), 3)

  // 一个从没读到过目录的账号（换一套服务）：用内置目录，并标明它不是实时的。
  const fresh = await harness(t)
  fresh.xai.state.models = () => Response.json({ error: 'Your Grok CLI version (1.0.92) is outdated.' }, { status: 426 })
  await login(fresh, { sub: 'user-c', email: 'c@example.com' })
  const fallback = await fresh.adapter.listModels(GROK_ROUTE)
  assert.deepEqual(fallback.map((m) => [m.id, m.description]), [['grok-4.6', '内置目录：这次没读到 Grok 的实时模型目录'], ['grok-4.5', '内置目录：这次没读到 Grok 的实时模型目录']])
  await fresh.adapter.listModels(GROK_ROUTE)
  assert.equal(fresh.xai.state.requests.filter((r) => r.url === PROXY + '/models').length, 1)
  // 面板不拿内置目录顶替：如实说读不到。
  const panelFallback = await fresh.api.models()
  assert.match(panelFallback.providers.find((p) => p.id === 'grok').reason, /426/)
})

test('路由：DSH 拿到第一块就走开，上游的响应体被取消、取消监听摘掉、选号释放', async (t) => {
  const h = await harness(t)
  await login(h, { sub: 'user-a', email: 'a@example.com' })
  const record = { cancelled: false, pulls: 0 }
  const encoder = new TextEncoder()
  h.xai.state.responses.push(() => new Response(new ReadableStream({
    pull(controller) {
      record.pulls += 1
      if (record.pulls === 1) controller.enqueue(encoder.encode('data: ' + JSON.stringify({ type: 'response.output_text.delta', item_id: 'm', output_index: 0, delta: 'Hi' }) + '\n\n'))
      else return new Promise(() => {})
      return undefined
    },
    cancel() { record.cancelled = true },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } }))
  const controller = new AbortController()
  const iterator = h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')], signal: controller.signal })[Symbol.asyncIterator]()
  const first = await iterator.next()
  assert.equal(first.value.type, 'block-start')
  await iterator.return(undefined)
  assert.equal(record.cancelled, true)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  assert.deepEqual(h.calls.filter((c) => c === 'commit' || c === 'release'), ['commit', 'release'])

  // 已取消的信号：不发请求。
  const before = responsesCalls(h).length
  controller.abort()
  const cancelled = await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')], signal: controller.signal }))
  assert.equal(cancelled.error.code, 'ABORTED')
  assert.equal(responsesCalls(h).length, before)
})

test('路由：每一步不等上游目录——有缓存（过期了也算）就用、刷新放到后台；从没读到过时只等一小会儿；各账号并行读', async (t) => {
  // 「不等」与「等那一小会儿」要分得开：那一小会儿设成 300 毫秒，不等的步骤远小于它。
  const h = await harness(t, { adapter: { firstListingWaitMs: 300 } })
  for (const who of ['a', 'b', 'c']) await login(h, { sub: 'user-' + who, email: who + '@example.com' })
  const modelsCalls = () => h.xai.state.requests.filter((r) => r.url === PROXY + '/models').length
  /** 目录接口挂住，直到测试放行。 */
  const holdModels = () => {
    let release = () => {}
    const gate = new Promise((resolve) => { release = () => resolve(undefined) })
    h.xai.state.models = () => gate.then(() => Response.json({ data: MODEL_ROWS }))
    return release
  }
  const timed = async (promise) => { const started = performance.now(); const value = await promise; return { value, ms: performance.now() - started } }

  // 从没读到过目录、目录接口挂着：第一步只等一小会儿，先用内置目录；三个账号的目录请求是同时发出的。
  let release = holdModels()
  const first = await timed(h.adapter.prepareCall(GROK_ROUTE, 'grok-4.6'))
  assert.ok(first.ms >= 290 && first.ms < 2000, `第一步等了 ${first.ms} ms`)
  assert.equal(first.value.model.description, '内置目录：这次没读到 Grok 的实时模型目录')
  assert.equal(modelsCalls(), 3)
  // 之后的步骤不再陪着等同一次刷新，也不另发请求。
  for (let i = 0; i < 5; i++) {
    const next = await timed(h.adapter.prepareCall(GROK_ROUTE, 'grok-4.6'))
    assert.ok(next.ms < 150, `第 ${i + 2} 步等了 ${next.ms} ms`)
  }
  assert.equal(modelsCalls(), 3)
  release()
  await tick(20)
  const live = await h.adapter.prepareCall(GROK_ROUTE, 'grok-4.6')
  assert.equal(live.model.description, undefined)
  assert.equal(live.model.defaultMaxTokens, 64000)

  // 过了缓存期、目录接口又挂住：这一步直接用过期的目录，刷新在后台跑。
  h.clock.now += 6 * MINUTE
  release = holdModels()
  const stale = await timed(h.adapter.prepareCall(GROK_ROUTE, 'grok-4.6'))
  assert.ok(stale.ms < 150, `用过期目录的那一步等了 ${stale.ms} ms`)
  assert.equal(stale.value.model.defaultMaxTokens, 64000)
  await tick(5)
  assert.equal(modelsCalls(), 6)
  // DSH 每一步都带着同一个长期信号：用完不留监听。
  const shared = new AbortController()
  await h.adapter.prepareCall(GROK_ROUTE, 'grok-4.6', shared.signal)
  assert.equal(getEventListeners(shared.signal, 'abort').length, 0)
  assert.equal(modelsCalls(), 6)
  release()
  await tick(20)

  // 目录接口一直 500：负缓存期内不再打；每一步都不等。
  h.clock.now += 6 * MINUTE
  h.xai.state.models = () => new Response('boom', { status: 500 })
  for (let i = 0; i < 50; i++) {
    const step = await timed(h.adapter.prepareCall(GROK_ROUTE, 'grok-4.6'))
    assert.ok(step.ms < 150, `目录一直 500 时这一步等了 ${step.ms} ms`)
    h.clock.now += 1000
    await tick(1)
  }
  assert.equal(modelsCalls(), 9, '50 秒里每个账号只试了一次')
})

test('路由：调用方拿了块就走开、既不 return() 也不取消——空闲时限一到，上游关掉、选号释放；回来再拉只拿到 TIMEOUT，不算账号的失败', async (t) => {
  const h = await harness(t, { adapter: { idleTimeoutMs: 80 } })
  await login(h, { sub: 'user-a', email: 'a@example.com' })
  const encoder = new TextEncoder()
  const bodies = []
  /** 发一段文字以后永远挂着的响应。 */
  const endless = () => {
    const record = { cancelled: false, pulls: 0 }
    bodies.push(record)
    return new Response(new ReadableStream({
      pull(controller) {
        record.pulls += 1
        if (record.pulls === 1) controller.enqueue(encoder.encode('data: ' + JSON.stringify({ type: 'response.output_text.delta', item_id: 'm', output_index: 0, delta: 'Hi' }) + '\n\n'))
        else return new Promise(() => {})
        return undefined
      },
      cancel() { record.cancelled = true },
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
  }
  const shared = new AbortController()
  /** @type {AsyncIterator<any>[]} */
  const dropped = []
  for (let i = 0; i < 5; i++) {
    h.xai.state.responses.push(endless)
    const iterator = h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')], sessionId: 'sess-drop', signal: shared.signal })[Symbol.asyncIterator]()
    assert.equal((await iterator.next()).value.type, 'block-start')
    dropped.push(iterator)
  }
  assert.equal(h.native.stats().bindings, 5)
  await tick(250)
  assert.ok(bodies.every((body) => body.cancelled), '上游都被关掉')
  assert.equal(h.native.stats().bindings, 0, '选号都释放了')
  assert.equal(h.calls.filter((c) => c === 'release').length, 5)
  assert.equal(getEventListeners(shared.signal, 'abort').length, 0)
  // 回来再拉：已经解析出来的那一块照给，再往下就是 TIMEOUT；不记冷却、不记失败、不再释放一次。
  assert.equal((await dropped[0].next()).value.type, 'text-delta')
  await assert.rejects(dropped[0].next(), { code: 'TIMEOUT' })
  assert.equal(h.calls.filter((c) => c === 'failAfterOutput').length, 0)
  assert.equal(h.calls.filter((c) => c === 'release').length, 5)
  assert.deepEqual(h.native.cooldowns(), [])

  // 停在 yield 上时调用方取消（它此刻没在拉）：选号立刻释放，不等空闲时限。
  const controller = new AbortController()
  h.xai.state.responses.push(endless)
  const parked = h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')], signal: controller.signal })[Symbol.asyncIterator]()
  await parked.next()
  assert.equal(h.native.stats().bindings, 1)
  controller.abort()
  await tick(5)
  assert.equal(h.native.stats().bindings, 0)
  assert.equal(bodies.at(-1).cancelled, true)
  await assert.rejects(async () => { for (;;) if ((await parked.next()).done) break }, { code: 'ABORTED' })
  assert.deepEqual(h.native.cooldowns(), [])
})

test('路由：插件里停用的模型、allowlist 不放行任何启用账号的模型不列给 DSH；账号与模型设置一变就通知 DSH 重新列', async (t) => {
  const h = await harness(t)
  h.xai.state.models = () => Response.json({ data: [...MODEL_ROWS, { id: 'grok-lang', name: 'Lang', api_backend: 'language' }, { id: 'grok-plain', name: 'Plain' }] })
  const a = await login(h, { sub: 'user-a', email: 'a@example.com' })
  const ids = async () => (await h.adapter.listModels(GROK_ROUTE)).map((m) => m.id)
  // 接口风格照 OpenClaw：language 与没写的也列；chat_completions 与隐藏的不列。
  assert.deepEqual(await ids(), ['grok-4.6', 'grok-lang', 'grok-plain'])
  h.changed.length = 0

  await h.api.setModel({ provider: 'grok', model: 'grok-4.6' }, false)
  assert.deepEqual(h.changed, ['grok'])
  assert.deepEqual(await ids(), ['grok-lang', 'grok-plain'])
  const refused = await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')] }))
  assert.equal(refused.error.code, 'UNKNOWN_MODEL')
  assert.equal(responsesCalls(h).length, 0)
  await h.api.setModel({ provider: 'grok', model: 'grok-4.6' }, true)
  assert.deepEqual(await ids(), ['grok-4.6', 'grok-lang', 'grok-plain'])

  // allowlist 只放行别的账号：不列；放行这个账号：列。只改额度池不通知。
  await h.api.setPolicy({ allowlist: { 'grok-plain': ['someone-else'] } })
  assert.deepEqual(await ids(), ['grok-4.6', 'grok-lang'])
  await h.api.setPolicy({ allowlist: { 'grok-plain': [a.accountId] } })
  assert.deepEqual(await ids(), ['grok-4.6', 'grok-lang', 'grok-plain'])
  const notified = h.changed.length
  await h.api.setPolicy({ limits: {} })
  assert.equal(h.changed.length, notified)

  // 唯一的账号停用：目录空了；启用回来。置顶、取消置顶也通知（目录取自置顶的那个账号）。
  await h.api.accountAction('disable', { accountId: a.accountId })
  assert.deepEqual(await ids(), [])
  await h.api.accountAction('enable', { accountId: a.accountId })
  assert.deepEqual(await ids(), ['grok-4.6', 'grok-lang', 'grok-plain'])
  await h.api.accountAction('pin', { accountId: a.accountId })
  await h.api.accountAction('unpin', { accountId: a.accountId })
  // 改名不影响目录，不通知。改 allowlist 的两次另外通知有 key 池的 kimi（forge-kimi 也按 allowlist 列模型）与桥的 claude（forge-claude 同样），
  // Grok 的通知照旧 8 次。
  await h.api.accountAction('rename', { accountId: a.accountId, label: '主号' })
  assert.deepEqual(h.changed, ['grok', 'grok', 'grok', 'opencode', 'kimi', 'claude', 'grok', 'opencode', 'kimi', 'claude', 'grok', 'grok', 'grok', 'grok'])
})

test('账号：旧版（经官方 CLI）登记的 Grok 账号——重新登录换成原生账号并拿掉旧的；移除时不留凭据、不留旧目录', async (t) => {
  const h = await harness(t)
  const at = h.clock.now
  // 旧版的两种记录：缺省槽（官方 CLI 自己的 ~/.grok），和面板加的、带自己 GROK_HOME 目录的。
  const legacyDefault = accountIdFor('grok', 'slot:' + DEFAULT_SLOT)
  const legacyDir = join(h.dir, 'accounts', 'grok', 'abcd1234')
  const legacyManaged = accountIdFor('grok', 'slot:' + legacyDir)
  await mkdir(legacyDir, { recursive: true })
  await writeFile(join(legacyDir, 'auth.json'), JSON.stringify({ access_token: 'LEGACY-ACCESS-' + 'x'.repeat(24), refresh_token: 'LEGACY-REFRESH-' + 'y'.repeat(24) }))
  await h.state.accounts.update((file) => upsertDiscovered(upsertDiscovered(file,
    { provider: 'grok', accountId: legacyDefault, identity: 'slot:' + DEFAULT_SLOT, label: 'Grok', source: { kind: 'runtime-slot', slot: DEFAULT_SLOT } }, at),
    { provider: 'grok', accountId: legacyManaged, identity: 'slot:' + legacyDir, label: 'Grok 2', source: { kind: 'runtime-slot', slot: legacyDir, auth: 'device', managed: true } }, at))
  // 它们不是原生账号：路由不用它们，也没有读写口；面板加的那个读额度说要重新登录（不去读它目录里的东西）。
  assert.deepEqual(h.native.accounts('grok'), [])
  assert.equal(h.native.accessor('grok', legacyDefault), undefined)
  assert.equal(h.native.accessor('grok', legacyManaged), undefined)
  await assert.rejects(h.api.refresh({ accountId: legacyManaged }), { code: 'QUOTA_AUTH_REQUIRED' })

  // 重新登录缺省槽的那个：成为一个新的原生账号（有自己的凭据、managed），旧的那条拿掉并记住，不再被发现逻辑加回来。
  h.xai.state.nextLogin = { sub: 'user-a', email: 'a@example.com' }
  const started = await h.api.loginStart({ accountId: legacyDefault })
  let view = started.login
  for (let i = 0; i < 200 && view.state !== 'authorized' && view.state !== 'failed'; i++) { await tick(); view = (await h.api.loginStatus({ id: started.login.id })).login }
  assert.equal(view.state, 'authorized')
  assert.notEqual(view.accountId, legacyDefault)
  const native = h.state.accounts.get().accounts.find((account) => account.accountId === view.accountId)
  assert.equal(native.source.managed, true)
  assert.match(native.source.tokenRef, /^FORGE_SUBSCRIPTION_GROK_[0-9A-F]{12}$/)
  assert.equal(native.label, 'Grok')
  assert.equal(h.state.accounts.get().accounts.some((account) => account.accountId === legacyDefault), false)
  assert.ok(h.state.accounts.get().removed.includes('grok:' + legacyDefault))
  assert.deepEqual(h.native.accounts('grok').map((account) => account.accountId), [view.accountId])
  assert.ok(h.changed.includes('grok'))

  // 移除这个原生账号：凭据库里那一条删掉，令牌管理与目录缓存里也不留它。
  await h.adapter.listModels(GROK_ROUTE)
  assert.ok(h.grok.tokens.size() >= 1 && h.grok.catalog.size() >= 1)
  await h.api.accountAction('remove', { accountId: view.accountId })
  assert.equal(h.secrets[native.source.tokenRef], undefined)
  assert.ok(h.store.log.includes('unset ' + native.source.tokenRef))
  assert.equal(h.grok.tokens.size(), 0)
  assert.equal(h.grok.catalog.size(), 0)

  // 移除旧版面板加的那个：它的目录（里面有官方 CLI 的 auth.json）一起删掉。
  await h.api.accountAction('remove', { accountId: legacyManaged })
  await assert.rejects(stat(join(legacyDir, 'auth.json')), { code: 'ENOENT' })
  assert.deepEqual(h.state.accounts.get().accounts.filter((account) => account.provider === 'grok'), [])
})

test('账号：刷新写回与移除、重新登录撞在一起——凭据库按调用先后落盘时，已删的凭据不会被写回，新登录不会被旧的一串盖掉', async (t) => {
  const h = await harness(t, { store: { local: true, writeDelayMs: 40 } })
  const a = await login(h, { sub: 'user-a', email: 'a@example.com' })
  await tick(100)
  const { ref, bundle } = storedBundle(h, a.accountId)
  /** 放行被挂住的刷新。 */
  const holdRefresh = () => { let release = () => {}; h.xai.state.hold = new Promise((resolve) => { release = () => resolve(undefined) }); return () => { h.xai.state.hold = null; release() } }

  // 重新登录之前拿到的读写口：重新登录之后写不进去（不拿旧的一串盖掉新登录的）。
  const before = h.native.accessor('grok', a.accountId)
  h.xai.state.nextLogin = { sub: 'user-a', email: 'a@example.com' }
  const relogin = await h.api.loginStart({ accountId: a.accountId })
  let view = relogin.login
  for (let i = 0; i < 400 && view.state !== 'authorized' && view.state !== 'failed'; i++) { await tick(); view = (await h.api.loginStatus({ id: relogin.login.id })).login }
  assert.equal(view.state, 'authorized')
  await tick(60)
  const relogged = h.secrets[ref]
  assert.notEqual(parseBundle(relogged).refreshToken, bundle.refreshToken)
  await assert.rejects(before.write(buildBundle(bundle)), { code: 'CREDENTIAL_SUPERSEDED' })
  await tick(60)
  assert.equal(h.secrets[ref], relogged)

  // 刷新正在等令牌接口时重新登录：刷新回来以后不写（存储里已经是新登录的了），新登录原样留着。
  h.secrets[ref] = buildBundle({ ...parseBundle(relogged), expiresAt: h.clock.now + 1000 })
  h.grok.forget(a.accountId)
  let refreshes = h.xai.state.refreshes
  let release = holdRefresh()
  const refreshing = h.grok.tokens.getValid(a.accountId, h.native.accessor('grok', a.accountId)).then(() => 'token', (error) => 'error:' + error.code)
  for (let i = 0; i < 200 && h.xai.state.refreshes === refreshes; i++) await tick(1)
  assert.equal(h.xai.state.refreshes, refreshes + 1)
  h.xai.state.nextLogin = { sub: 'user-a', email: 'a@example.com' }
  const again = await h.api.loginStart({ accountId: a.accountId })
  view = again.login
  for (let i = 0; i < 400 && view.state !== 'authorized' && view.state !== 'failed'; i++) { await tick(); view = (await h.api.loginStatus({ id: again.login.id })).login }
  assert.equal(view.state, 'authorized')
  await tick(60)
  const secondLogin = h.secrets[ref]
  release()
  assert.equal(await refreshing, 'token')
  await tick(120)
  assert.equal(h.secrets[ref], secondLogin, '新登录原样留着')

  // 刷新正在等令牌接口时移除账号：移除的 unset 正在落盘时刷新回来——凭据不会被写回来。
  h.secrets[ref] = buildBundle({ ...parseBundle(secondLogin), expiresAt: h.clock.now + 1000 })
  h.grok.forget(a.accountId)
  refreshes = h.xai.state.refreshes
  release = holdRefresh()
  const finishing = h.grok.tokens.getValid(a.accountId, h.native.accessor('grok', a.accountId)).then(() => 'token', (error) => 'error:' + error.code)
  for (let i = 0; i < 200 && h.xai.state.refreshes === refreshes; i++) await tick(1)
  const removing = h.api.accountAction('remove', { accountId: a.accountId })
  for (let i = 0; i < 500 && h.store.log.at(-1) !== 'unset-start ' + ref; i++) await tick(1)
  assert.equal(h.store.log.at(-1), 'unset-start ' + ref, '刷新回来时，移除的 unset 正在落盘')
  release()
  await removing
  await finishing
  await tick(150)
  assert.equal(h.secrets[ref], undefined, '移除之后凭据库里没有这一条')
  const unsetAt = h.store.log.lastIndexOf('unset-commit ' + ref)
  assert.ok(unsetAt >= 0)
  assert.deepEqual(h.store.log.slice(unsetAt + 1).filter((entry) => entry.endsWith(ref)), [], '移除之后没有再写这一条')
  assert.deepEqual(h.native.accounts('grok'), [])
})

test('账号：重新登录的新凭据还没落盘时就有一步来取令牌——它读到的是新登录，内存里没写回的旧一串不会把新登录盖掉', async (t) => {
  const h = await harness(t, { store: { local: true, writeDelayMs: 25 } })
  const a = await login(h, { sub: 'user-a', email: 'a@example.com' })
  await tick(60)
  const { ref, bundle } = storedBundle(h, a.accountId)
  // 先让令牌管理手里有一对没写回的：刷新成功，写回失败一次。
  const set = h.store.api.set
  let failNext = true
  /** 下一次 set（重新登录写新凭据）一发出就要做的事。 @type {((value: string) => void) | null} */
  let onNextSet = null
  h.store.api.set = (name, value) => {
    if (failNext) { failNext = false; return Promise.reject(new Error('凭据库写入失败')) }
    const written = set(name, value)
    const hook = onNextSet
    onNextSet = null
    hook?.(value)
    return written
  }
  h.secrets[ref] = buildBundle({ ...bundle, expiresAt: h.clock.now + 1000 })
  h.grok.forget(a.accountId)
  await h.grok.tokens.getValid(a.accountId, h.native.accessor('grok', a.accountId))
  assert.equal(h.grok.tokens.inspect(a.accountId).unsaved, true)

  // 重新登录：它的 set 刚排进队（还没落盘）时，一步拿着新一代的读写口来取令牌。
  /** @type {string | undefined} */
  let loginValue
  /** @type {Promise<string> | undefined} */
  let racing
  onNextSet = (value) => {
    loginValue = value
    racing = h.grok.tokens.getValid(a.accountId, h.native.accessor('grok', a.accountId))
  }
  h.xai.state.nextLogin = { sub: 'user-a', email: 'a@example.com' }
  const relogin = await h.api.loginStart({ accountId: a.accountId })
  let view = relogin.login
  for (let i = 0; i < 400 && view.state !== 'authorized' && view.state !== 'failed'; i++) { await tick(); view = (await h.api.loginStatus({ id: relogin.login.id })).login }
  assert.equal(view.state, 'authorized')
  assert.ok(racing !== undefined && loginValue !== undefined)
  // 那一步拿到的是新登录的令牌。
  assert.equal(await racing, parseBundle(loginValue).accessToken)
  await tick(150)
  assert.equal(h.secrets[ref], loginValue, '新登录原样留在凭据库里')
  assert.equal(h.grok.tokens.inspect(a.accountId).unsaved, false)
})

test('任何地方都不出现令牌：盘点、路由的响应、状态文件、日志、错误信息', async (t) => {
  const h = await harness(t)
  const a = await login(h, { sub: 'user-a', email: 'a@example.com' })
  await login(h, { sub: 'user-b', email: 'b@example.com' })
  // 走几遍会产生错误与轮换的路径。
  const { ref, bundle } = storedBundle(h, a.accountId)
  h.secrets[ref] = buildBundle({ ...bundle, expiresAt: h.clock.now + 1000 })
  const errors = []
  h.xai.state.responses.push(() => Response.json({ error: 'Invalid or expired credentials' }, { status: 401 }))
  h.xai.state.responses.push(() => new Response('{"error":"Your Grok CLI version is outdated"}', { status: 426 }))
  for (let i = 0; i < 2; i++) {
    const result = await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')] }))
    if (result.error !== undefined) errors.push(result.error)
  }
  await h.api.refresh().catch((error) => errors.push(error))
  // 一个已经作废的 refresh token：刷新失败的消息里也不能带它。
  const dead = storedBundle(h, a.accountId)
  h.xai.state.refresh.delete(dead.bundle.refreshToken)
  h.secrets[dead.ref] = buildBundle({ ...dead.bundle, expiresAt: h.clock.now + 1000 })
  h.grok.forget(a.accountId)
  await h.api.refresh({ accountId: a.accountId }).catch((error) => errors.push(error))
  // a 的登录已失效：这一步以 AUTH 原样交给 DSH，不换号（只有明确的额度用尽才换号，主人 2026-12-05），a 记登录类冷却；
  // 下一步落到 b 上（换号的池里，登录类冷却中的号照旧被之后的请求跳过）。
  const afterDead = await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')] }))
  assert.equal(afterDead.error?.code, 'AUTH')
  errors.push(afterDead.error)
  h.xai.state.responses.push(() => sse(textTurn('fine')))
  const onB = await collect(h.adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')] }))
  assert.equal(onB.error, undefined)
  assert.ok(errors.length >= 2)

  const table = routeTable(h.api)
  const call = async (path, method, body) => {
    const route = table.find((entry) => entry.path === path && entry.method === method)
    const response = await toFetchHandler(route, { warn: () => {} })(new Request('http://127.0.0.1' + BASE + path, method === 'GET' ? {} : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }))
    return response.text()
  }
  await h.state.flush()
  const surfaces = [
    JSON.stringify(await h.api.inventory()),
    JSON.stringify(await h.api.models()),
    JSON.stringify(await h.api.describe()),
    await call('/inventory', 'GET'),
    await call('/models', 'GET'),
    await call('/describe', 'GET'),
    await call('/refresh', 'POST', { accountId: a.accountId }),
    JSON.stringify(h.native.accounts('grok')),
    ...errors.map((error) => String(error.message) + JSON.stringify(error)),
    ...h.warnings,
  ]
  for (const file of await readdir(h.dir)) {
    if (file.endsWith('.json')) surfaces.push(await readFile(join(h.dir, file), 'utf8'))
  }
  const secretsIssued = h.xai.state.issued
  assert.ok(secretsIssued.length >= 8)
  for (const secret of secretsIssued) {
    for (const surface of surfaces) assert.ok(!surface.includes(secret), '出现了令牌：' + surface.slice(0, 120))
  }
  // 状态文件里只有引用名。
  const accountsFile = JSON.parse(await readFile(join(h.dir, 'accounts.json'), 'utf8'))
  assert.ok(accountsFile.accounts.every((account) => /^FORGE_SUBSCRIPTION_GROK_/.test(account.source.tokenRef)))
  // 没有发过任何带用户标识的头，也没有发往 xAI 之外的地方。
  for (const request of h.xai.state.requests) {
    assert.equal(request.headers['x-userid'], undefined)
    assert.equal(request.headers['x-email'], undefined)
    assert.ok(request.url.startsWith(AUTH + '/') || request.url.startsWith(PROXY + '/'))
  }
  // 解析 JWT 只为了身份与过期时间：用过的令牌都还是测试发出去的那些。
  assert.equal(claimsOf(storedBundle(h, a.accountId).bundle.accessToken).sub, 'user-a')
})

test('插件入口：有 DSH 的模型服务时登记 forge-grok，卸载时撤掉；配置里的 Grok 版本与基地址经过校验', async (t) => {
  const { apply } = await import('../plugin.js')
  const dir = await mkdtemp(join(tmpdir(), 'fsub-plugin-'))
  // 插件入口用的是全局 fetch：这个测试里任何一次网络请求都算错。
  const realFetch = globalThis.fetch
  const attempted = []
  globalThis.fetch = async (url) => { attempted.push(String(url)); throw new TypeError('测试里不许联网') }
  // 不起这台机器上主人的官方 CLI（agy、Claude Code）：今天这条测试不盘点，以后改它的人加一次盘点也起不了（同 kimi-plugin.test.mjs）
  const isolated = isolateRuntimes(dir)
  const registered = []
  /** @type {Array<() => unknown>} */
  const disposers = []
  t.after(async () => {
    for (const dispose of disposers.splice(0).reverse()) await dispose?.()
    globalThis.fetch = realFetch
    isolated.restore()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const services = {
    llm: { registerAdapter: (routes, adapter) => { registered.push({ routes, adapter }); return () => {} }, listProviders: () => [], listModels: async () => [] },
  }
  const emitted = []
  const listened = []
  const ctx = {
    logger: () => ({ warn: () => {} }),
    get: (name) => services[name],
    provide: (name, value) => { services[name] = value },
    effect: (fn) => { disposers.push(fn()) },
    emit: (...args) => { emitted.push(args) },
    on: (name) => { listened.push(name); return () => {} },
    inject: (deps, callback) => { if (deps.every((name) => services[name] !== undefined)) callback({ ...ctx, ...services }) },
  }
  apply(ctx, { stateDir: dir, grokClientVersion: '1.0.99', commands: isolated.commands })
  assert.deepEqual(listened, ['llm/stream'], '插件入口只听一个 DSH 事件：记用量')
  // 另两条是 ChatGPT 常规登录的路由（见 chatgpt-adapter.test.mjs）与 Kimi key 池的 forge-kimi（见 kimi-plugin.test.mjs）。
  assert.deepEqual(registered.map((entry) => entry.routes), [[GROK_ROUTE], ['forge-chatgpt-codex'], ['forge-kimi'], ['forge-opencode']])
  const { routes, adapter } = registered[0]
  assert.deepEqual(routes, [GROK_ROUTE])
  assert.deepEqual(adapter.providerInfo(GROK_ROUTE), { id: GROK_ROUTE, name: GROK_ROUTE_NAME })
  for (const method of ['providerInfo', 'providerRetryPolicy', 'imageRequestPricing', 'imageRequestTarget', 'listModels', 'resolveModel', 'prepareCall', 'stream']) assert.equal(typeof adapter[method], 'function', method)
  // 还没有登录任何账号：目录是空的，请求直接说要登录，不发任何网络请求。
  assert.deepEqual(await adapter.listModels(GROK_ROUTE), [])
  const notLoggedIn = await collect(adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')] }))
  assert.equal(notLoggedIn.error.code, 'AUTH')
  // 进程内服务的方法表里没有 native 的东西。
  assert.equal('native' in services.forgeSubscription || 'accessor' in services.forgeSubscription, false)
  // allowlist 一变（它决定 Grok 路由能列哪些模型），就让 DSH 重新列这条路由；只改额度池不发。
  // （不用 setModel：它会顺带盘点各家官方 runtime，测试里不该起任何官方 CLI。）
  await services.forgeSubscription.setPolicy({ allowlist: { 'grok-4.6': [] } })
  await services.forgeSubscription.setPolicy({ limits: {} })
  assert.deepEqual(emitted.filter(([, route]) => route === GROK_ROUTE), [['llm/models-updated', GROK_ROUTE]])
  for (const dispose of disposers.splice(0).reverse()) await dispose?.()
  const afterDispose = await collect(adapter.stream({ provider: GROK_ROUTE, model: 'grok-4.6', messages: [user('hi')] }))
  assert.equal(afterDispose.error.code, 'NO_ADAPTER')
  assert.deepEqual(attempted, [])

  assert.equal(normalizeConfig({}).value.grokClientVersion, '1.0.92')
  assert.equal(normalizeConfig({}).value.grokBaseUrl, 'https://cli-chat-proxy.grok.com/v1')
  // 用户配置不放行 http 的回环地址（测试经构造参数用它）；https 的 xAI 主机照常规整。
  for (const loopback of ['http://127.0.0.1:8123/v1/', 'http://localhost:9/v1']) assert.equal(normalizeConfig({ grokBaseUrl: loopback }).issues[0]?.path[0], 'grokBaseUrl', loopback)
  assert.equal(normalizeConfig({ grokBaseUrl: 'https://cli-chat-proxy.grok.com/v1/' }).value.grokBaseUrl, 'https://cli-chat-proxy.grok.com/v1')
  assert.equal(normalizeConfig({ grokBaseUrl: 'https://evil.example.com/v1' }).issues[0].path[0], 'grokBaseUrl')
  assert.equal(normalizeConfig({ grokBaseUrl: 'http://cli-chat-proxy.grok.com/v1' }).issues[0].path[0], 'grokBaseUrl')
  assert.equal(normalizeConfig({ grokClientVersion: 'forge-0.1.0' }).issues[0].path[0], 'grokClientVersion')
})
