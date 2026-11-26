// poc/grok-live：用一个已经在面板里登录好的 Grok 账号，把四方对照「需要真账号实测一次」清单里能便宜做的几项做一遍，
// 看插件的原生接入在真服务上是不是照预想的那样走。
//
// 用法：node poc/grok-live.mjs [--account <accountId | 名字 | 邮箱>] [--model <id>] [--version <x.y.z>] [--replay]
//                             [--probe-versions <v1,v2>] [--no-version-probe] [--dsh-home <目录>] [--state-dir <目录>]
//                             [--credentials <文件>] [--yaml-module <yaml 包的目录>]
//   --account         有多个 Grok 账号时选哪个；缺省第一个
//   --model           推理用哪个模型；缺省是目录里第一个能走 Responses 的
//   --version         x-grok-client-version；缺省是插件的缺省值
//   --replay          另发一次请求：把第二步的推理项、工具调用和工具结果送回去（看回放会不会被拒、cached_tokens）
//   --probe-versions  只用 GET /models 试这些版本号（不耗额度），记下 426 的原话；缺省试一个已知过期的真实版本 0.2.103
//
// 发出去的请求（按顺序，都很小）：
//   GET  https://auth.x.ai/.well-known/openid-configuration   不带令牌
//   GET  {base}/models、GET {base}/billing?format=credits、GET {base}/user?include=subscription
//   GET  {base}/models × 每个试探的版本号
//   POST {base}/responses  一次最小的请求（回一个词）
//   POST {base}/responses  一次带工具的请求（要求调用 get_marker 一次）
//   POST {base}/responses  只有 --replay 时：回放
// 推理请求用的是插件自己的 buildRequest（头、体与插件发的完全一样），目录与额度请求用插件自己的 proxyHeaders。
//
// 不刷新令牌：refresh token 是一次性的，脚本用掉了，插件手里那把就作废了，账号得重新登录。
// access token 剩不到 3 分钟就直接退出：先在面板里点一下这个账号的「刷新」（插件会自己刷新并写回凭据库），再跑。
// 凭据只从 DSH 自己的凭据库文件里读（$DSH_HOME/.credentials.yaml），不写回、不打印。
// 打印与保存（poc/out/grok-live-<时间>.json，已在 .gitignore 里）的内容里，令牌、加密推理、邮箱、用户 id 都打了码。
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseBundle, readJwtClaims } from '../providers/grok/oauth.js'
import { DEFAULT_BASE_URL, DEFAULT_CLIENT_VERSION, SseParser, buildRequest, streamResponse } from '../providers/grok/wire.js'
import { parseModelPage, proxyGet, proxyHeaders, usableRow } from '../providers/grok/catalog.js'

const args = process.argv.slice(2)
const flag = (name) => { const index = args.indexOf(name); return index === -1 ? undefined : args[index + 1] }
const has = (name) => args.includes(name)
const HERE = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = join(HERE, 'out')
const MIN_REMAINING_MS = 3 * 60_000
const TIMEOUT_MS = 20_000

const dshHome = flag('--dsh-home') ?? (process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'))
const stateDir = flag('--state-dir') ?? join(dshHome, 'state', 'forge-subscription')
const credentialsFile = flag('--credentials') ?? join(dshHome, '.credentials.yaml')
const clientVersion = flag('--version') ?? DEFAULT_CLIENT_VERSION
const baseUrl = DEFAULT_BASE_URL

// ── 打码 ──────────────────────────────────────────────────────────────────────

/** 秘密：不还原，只留长度与指纹前缀，前后两次能比对是不是同一把。 */
const fingerprint = (value) => createHash('sha256').update(String(value)).digest('hex').slice(0, 12)
const maskSecret = (value) => `<${String(value).length} 字符，sha256:${fingerprint(value)}>`
const maskEmail = (value) => String(value).replace(/^([^@\s]).*?(@[^@\s]+)$/, '$1***$2')
/** @type {string[]} */
const secrets = []
// 只按字段名认秘密：用量里的 input_tokens 之类是数字，响应头 x-grok-max-completion-tokens 要原样留着。
const SECRET_KEY = /^(authorization|access_?token|refresh_?token|id_?token|device_code|encrypted_content|cookie|set-cookie|password|[a-z_-]*secret[a-z_-]*)$/i
const IDENTITY_KEY = /^(sub|user_?id|userId|principal_?id|principalId|team_?id|teamId|x-userid|firstName|lastName|first_name|last_name|name_on_account)$/i

/** 深拷贝并打码：秘密字段、邮箱、用户 id，以及任何字符串里出现的令牌原文。 */
function redact(value, key = '') {
  if (typeof value === 'string') {
    if (SECRET_KEY.test(key) && value !== '') return key.toLowerCase() === 'authorization' ? 'Bearer ' + maskSecret(value.replace(/^Bearer /, '')) : maskSecret(value)
    if (IDENTITY_KEY.test(key)) return '<id sha256:' + fingerprint(value) + '>'
    let text = value
    for (const secret of secrets) if (secret.length >= 8) text = text.split(secret).join(maskSecret(secret))
    return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(text) ? maskEmail(text) : text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, maskEmail)
  }
  if (Array.isArray(value)) return value.map((entry) => redact(entry, key))
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, redact(entry, name)]))
  return value
}

const headersOf = (headers) => redact(Object.fromEntries(headers instanceof Headers ? headers.entries() : Object.entries(headers ?? {})))
const jsonOr = (text) => { try { return JSON.parse(text) } catch { return text.length > 2000 ? text.slice(0, 2000) + '…' : text } }

// ── 找账号与凭据（只读） ────────────────────────────────────────────────────────

function fail(message) {
  console.error('grok-live：' + message)
  process.exit(1)
}

/** 找 yaml 包：先看本插件目录，再看 --yaml-module，最后从 PATH 上的 dsh 安装里找。 */
function loadYaml() {
  const candidates = [
    () => createRequire(import.meta.url)('yaml'),
    () => { const dir = flag('--yaml-module'); if (dir === undefined) throw new Error('no flag'); return createRequire(join(dir, 'package.json'))('yaml') },
    () => {
      const bin = realpathSync(execFileSync('which', ['dsh'], { encoding: 'utf8' }).trim())
      for (let dir = dirname(bin); dir !== dirname(dir); dir = dirname(dir)) {
        if (existsSync(join(dir, 'node_modules', 'yaml', 'package.json'))) return createRequire(join(dir, 'package.json'))('yaml')
      }
      throw new Error('not found')
    },
  ]
  for (const attempt of candidates) {
    try { return attempt() } catch { /* 换下一个地方找 */ }
  }
  return fail('找不到 yaml 包来读 DSH 的凭据库文件；用 --yaml-module 指到一个装了 yaml 的目录（DSH 的安装目录里就有）')
}

function pickAccount() {
  const file = join(stateDir, 'accounts.json')
  if (!existsSync(file)) fail('没有找到 ' + file + '：先在面板里登录一个 Grok 账号')
  const accounts = JSON.parse(readFileSync(file, 'utf8')).accounts.filter((account) => account.provider === 'grok' && typeof account.source?.tokenRef === 'string')
  if (accounts.length === 0) fail('状态里没有经面板登录的 Grok 账号')
  const wanted = flag('--account')
  const account = wanted === undefined ? accounts[0] : accounts.find((entry) => entry.accountId === wanted || entry.label === wanted || entry.email === wanted)
  if (account === undefined) fail('没有这个 Grok 账号：' + wanted)
  return account
}

function readBundle(tokenRef) {
  if (!existsSync(credentialsFile)) fail('没有找到 DSH 的凭据库文件 ' + credentialsFile + '（用 --credentials 指定）')
  const yaml = loadYaml()
  const document = yaml.parse(readFileSync(credentialsFile, 'utf8'))
  const raw = document?.refs?.[tokenRef]
  if (typeof raw !== 'string') fail('凭据库里没有 ' + tokenRef + '：这个账号需要重新登录')
  const bundle = parseBundle(raw)
  if (bundle === null) fail('凭据库里 ' + tokenRef + ' 的内容不是插件写的凭据包')
  return bundle
}

// ── 请求 ──────────────────────────────────────────────────────────────────────

const steps = []
const started = Date.now()

async function step(name, fn) {
  const at = Date.now()
  process.stdout.write(`\n── ${name}\n`)
  try {
    const result = await fn()
    steps.push({ name, ms: Date.now() - at, ...result })
    console.log(JSON.stringify(redact(result), null, 2).slice(0, 6000))
    return result
  } catch (error) {
    const failure = { name, ms: Date.now() - at, error: redact(String(error?.message ?? error)), code: error?.code ?? null }
    steps.push(failure)
    console.log('失败：' + failure.error)
    return null
  }
}

async function get(url, accessToken, version = clientVersion) {
  const headers = proxyHeaders({ accessToken, clientVersion: version, url, mode: 'headless' })
  const response = await proxyGet({ fetch: globalThis.fetch, url, headers, timeoutMs: TIMEOUT_MS, maxBytes: 4 * 1024 * 1024 })
  return { request: { method: 'GET', url, headers: headersOf(headers) }, status: response.status, responseHeaders: headersOf(response.headers), body: redact(jsonOr(response.text)) }
}

/**
 * 发一次推理请求：逐块记下到达时间与原始帧（打码），再用插件自己的翻译走一遍，记下 DSH 块。
 * @param {ReturnType<typeof buildRequest>} request
 */
async function infer(request) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 120_000)
  const sent = { method: 'POST', url: request.url, headers: headersOf(request.headers), body: redact(JSON.parse(request.body)) }
  try {
    const response = await fetch(request.url, { method: 'POST', headers: request.headers, body: request.body, redirect: 'error', signal: controller.signal })
    const responseHeaders = headersOf(response.headers)
    const chunks = []
    const frames = []
    const parser = new SseParser()
    const reader = response.body.getReader()
    const t0 = Date.now()
    let raw = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      raw += new TextDecoder().decode(value, { stream: true })
      for (const frame of parser.push(value)) frames.push({ ms: Date.now() - t0, event: frame.event ?? null, data: redact(jsonOr(frame.data)) })
    }
    for (const frame of parser.end()) frames.push({ ms: Date.now() - t0, event: frame.event ?? null, data: redact(jsonOr(frame.data)) })
    if (!response.ok) return { request: sent, status: response.status, responseHeaders, body: redact(jsonOr(raw)) }
    // 同一份字节交给插件的翻译，看 DSH 会收到什么。
    const dsh = []
    let translateError = null
    try {
      for await (const chunk of streamResponse(new Response(new Blob(chunks), { headers: response.headers }), { model: request.model })) dsh.push(chunk)
    } catch (error) {
      translateError = { code: error?.code ?? null, message: String(error?.message ?? error) }
    }
    const types = [...new Set(frames.map((frame) => frame.data?.type ?? frame.event).filter(Boolean))]
    const gaps = frames.map((frame, index) => (index === 0 ? frame.ms : frame.ms - frames[index - 1].ms))
    return {
      request: sent,
      status: response.status,
      responseHeaders,
      observed: {
        eventLinesPresent: frames.some((frame) => frame.event !== null),
        keepAliveComments: /(^|\n):/.test(raw),
        doneMarker: /data: \[DONE\]/.test(raw),
        eventTypes: types,
        reasoningDelta: types.filter((type) => /reasoning/.test(type)),
        firstFrameMs: frames[0]?.ms ?? null,
        largestGapMs: gaps.length === 0 ? null : Math.max(...gaps),
      },
      frames,
      dsh: redact(dsh),
      translateError,
      // 只在本进程里用来拼回放；不进记录。
      _chunks: dsh,
    }
  } finally {
    clearTimeout(timer)
  }
}

// ── 主流程 ────────────────────────────────────────────────────────────────────

const account = pickAccount()
const bundle = readBundle(account.source.tokenRef)
secrets.push(bundle.accessToken, bundle.refreshToken)
const remaining = bundle.expiresAt - Date.now()
const claims = readJwtClaims(bundle.accessToken) ?? {}
console.log(`账号 ${account.accountId}（${account.label}${account.email ? '，' + maskEmail(account.email) : ''}），客户端版本 ${clientVersion}`)
if (remaining < MIN_REMAINING_MS) {
  fail(`access token 只剩 ${Math.max(0, Math.round(remaining / 1000))} 秒。脚本不刷新令牌（refresh token 是一次性的）：先在面板里点一下这个账号的「刷新」，再跑`)
}

// 第 5 项：令牌寿命与是否轮换（只看本地的凭据包，不发请求）。和上一次的记录比 refresh token 的指纹。
const previous = existsSync(OUT_DIR) ? readdirSync(OUT_DIR).filter((name) => /^grok-live-.*\.json$/.test(name)).sort().pop() : undefined
const previousToken = previous === undefined ? null : (() => { try { return JSON.parse(readFileSync(join(OUT_DIR, previous), 'utf8')).token } catch { return null } })()
const token = {
  accessTokenClaims: Object.keys(claims).sort(),
  accessLifetimeSeconds: typeof claims.exp === 'number' && typeof claims.iat === 'number' ? claims.exp - claims.iat : null,
  expiresInSecondsNow: Math.round(remaining / 1000),
  refreshTokenFingerprint: fingerprint(bundle.refreshToken),
  principal: bundle.principalType === undefined ? null : { type: bundle.principalType },
  sameRefreshTokenAsLastRun: previousToken?.refreshTokenFingerprint === undefined ? null : previousToken.refreshTokenFingerprint === fingerprint(bundle.refreshToken),
}
console.log('\n── 令牌（本地）\n' + JSON.stringify(token, null, 2))

// 第 3 项：发现文档（不带令牌）。
await step('GET 发现文档', async () => {
  const response = await proxyGet({ fetch: globalThis.fetch, url: 'https://auth.x.ai/.well-known/openid-configuration', headers: { accept: 'application/json' }, timeoutMs: TIMEOUT_MS, maxBytes: 1024 * 1024 })
  const body = jsonOr(response.text)
  return { status: response.status, body: typeof body === 'object' ? Object.fromEntries(['issuer', 'device_authorization_endpoint', 'token_endpoint', 'authorization_endpoint', 'scopes_supported', 'grant_types_supported'].map((key) => [key, body[key] ?? null])) : body }
})

// 第 9 项：目录（顺带看插件会把它解析成什么）。
const models = await step('GET /models', async () => {
  const result = await get(baseUrl + '/models', bundle.accessToken)
  if (result.status === 200) {
    const page = parseModelPage(result.body, baseUrl + '/models')
    result.parsedByPlugin = page.rows
    const rawRows = result.body.data ?? result.body.models ?? []
    result.rowKeys = [...new Set(rawRows.flatMap((row) => Object.keys(row ?? {})))].sort()
    // 真实目录里接口风格与行内 baseUrl 的取值：插件照 OpenClaw，没写、responses、chat、language 走 /responses，
    // 行内 baseUrl 只认 https 的 xAI 主机。这里记下实际的值，看规则对不对得上。
    result.apiBackends = Object.fromEntries([...new Set(rawRows.map((row) => String(row?.api_backend ?? row?.apiBackend ?? row?.backend ?? '（没写）')))]
      .map((value) => [value, rawRows.filter((row) => String(row?.api_backend ?? row?.apiBackend ?? row?.backend ?? '（没写）') === value).map((row) => row?.id ?? row?.model ?? null)]))
    result.rowBaseUrls = [...new Set(rawRows.map((row) => row?.baseUrl ?? row?.base_url).filter((value) => value !== undefined && value !== null))]
    result.hiddenByPlugin = rawRows.map((row) => row?.id).filter((id) => !page.rows.some((parsed) => parsed.id === id && parsed.hidden !== true && usableRow(parsed)))
  }
  return result
})

// 第 12 项：额度与套餐。
await step('GET /billing?format=credits', () => get(baseUrl + '/billing?format=credits', bundle.accessToken))
await step('GET /user?include=subscription', () => get(baseUrl + '/user?include=subscription', bundle.accessToken))

// 第 1 项：版本门槛与 426 的原话（只用 GET /models，不耗额度）。
if (!has('--no-version-probe')) {
  const versions = (flag('--probe-versions') ?? '0.2.103').split(',').map((value) => value.trim()).filter(Boolean)
  for (const version of versions) {
    await step('GET /models（x-grok-client-version: ' + version + '）', async () => {
      const result = await get(baseUrl + '/models', bundle.accessToken, version)
      return { status: result.status, responseHeaders: result.responseHeaders, body: result.status === 200 ? '（200，目录略）' : result.body }
    })
  }
}

const rows = models?.parsedByPlugin ?? []
const row = (flag('--model') === undefined ? rows.find((entry) => entry.hidden !== true && usableRow(entry)) : rows.find((entry) => entry.id === flag('--model'))) ?? { id: flag('--model') ?? 'grok-4.6' }
// 用最低的档位（最便宜）；目录没列档位就不发。
const efforts = row.reasoningEfforts?.map((option) => option.value) ?? []
const effort = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].find((value) => efforts.includes(value))
const say = (text, id) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const request = (messages, tools) => buildRequest({ baseUrl, clientVersion, accessToken: bundle.accessToken, model: row, mode: 'headless', sessionId: 'grok-live-' + started, options: { messages, ...(tools === undefined ? {} : { tools }), ...(effort === undefined ? {} : { reasoningEffort: effort }) } })

// 第 6、7、10、11 项：一次最小的请求。
const minimal = await step('POST /responses（最小）', () => infer(request([say('Reply with exactly one word: pong', 'u1')])))

// 一次带工具的请求。
const TOOLS = [{ name: 'get_marker', description: 'Returns a marker', parameters: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] } }]
const toolMessages = [say('Call get_marker once with {"n":1}. Write no other text.', 'u2')]
const toolTurn = minimal?.status === 426 ? null : await step('POST /responses（带工具）', () => infer(request(toolMessages, TOOLS)))

// 只有 --replay：把推理项、工具调用、工具结果送回去（第 8 项与回放）。
if (has('--replay') && toolTurn?._chunks !== undefined) {
  const content = toolTurn._chunks.filter((chunk) => chunk.type === 'block-end').sort((a, b) => a.index - b.index).map((chunk) => chunk.block)
  const finish = toolTurn._chunks.find((chunk) => chunk.type === 'finish')
  const calls = content.filter((block) => block.type === 'tool-call')
  if (calls.length === 0) console.log('\n（带工具的请求没有给出工具调用，跳过回放）')
  else {
    const history = [
      ...toolMessages,
      { id: 'a1', role: 'assistant', content, source: { kind: 'model', provider: 'forge-grok', model: row.id, ...(finish?.replayState === undefined ? {} : { replayState: finish.replayState }) } },
      ...calls.map((call, index) => ({ id: 't' + index, role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'marker-1' }], source: { kind: 'tool', callId: call.id } })),
    ]
    await step('POST /responses（回放推理与工具结果）', () => infer(request(history, TOOLS)))
  }
}

// 保存一份打过码的记录。
for (const entry of steps) delete entry._chunks
const record = {
  at: new Date(started).toISOString(),
  account: { accountId: account.accountId },
  clientVersion,
  baseUrl,
  model: row.id,
  effort: effort ?? null,
  token,
  steps: redact(steps),
  notRunHere: [
    '去掉 x-grok-client-identifier / x-grok-model-override / x-authenticateresponse 有没有差别（每项都要多发推理请求）',
    'scope 少于十个时能不能用（要重新登录）',
    '工具结果里带图片（插件没有声明图片输入）',
    '每次刷新是否都轮换 refresh token：在面板里点「刷新」前后各跑一次，看 sameRefreshTokenAsLastRun',
  ],
}
mkdirSync(OUT_DIR, { recursive: true })
const out = join(OUT_DIR, 'grok-live-' + record.at.replace(/[:.]/g, '-') + '.json')
writeFileSync(out, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
console.log('\n记录（已打码）：' + out)
