// E1(e)：凭据来源。每一种设置起一个 query（各自新的账号目录与 HOME，都在运行目录里），记 system/init 的 apiKeySource、
// initializationResult().account 与 accountInfo()（tokenSource、apiProvider 等），以及假上游看到每个请求带的是哪一种凭据（只记 match/mismatch/absent 与长度）。
//
//   S1 login        账号目录里放夹具 .credentials.json（订阅登录那条路），环境里没有 CLAUDE_CODE_OAUTH_TOKEN
//   S2 token        账号目录空，凭据是环境 CLAUDE_CODE_OAUTH_TOKEN（长期 token 账号）
//   S3 login+oidc   S1，HOME 的 .config/anthropic/ 里再放一个 auth mode 为 oidc_federation 的 active profile（编造）
//   S4 token+oidc   S2 加同一个 profile
//   S1n             S1，但夹具 .credentials.json 里 subscriptionType 为 null（看登录账号的 account 靠不靠这一格）
//   S5              S1，HOME 里另有一个 user_oauth 的 active profile（编造的 token）
//   S6              S5，但登录一开始就过期（刷新只会被假上游拒或解析不了）：新起的进程用登录还是 profile
//   M1              S1 起会话、答完一回合后往 HOME 加 oidc profile：accountInfo() 变不变、下一回合带的是什么凭据；再 reinitialize() 看一次
//   M2              S1 起会话、答完一回合后让登录过期（账号目录里改成过期、假上游对夹具 token 回 401 expired）：同上
//   M2p             同 M2，但 HOME 里从一开始就有一个 user_oauth 的 active profile（编造的 token）：登录过期后 CLI 换不换到 profile
//
// 只用编造的值；profile 的 token 与夹具凭据不同，假上游只记它的长度。
import { mkdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

export const meta = { id: 'e1-source', title: 'E1(e)：登录夹具、环境 token、oidc profile 下的凭据来源；中途加 profile、登录过期后 accountInfo() 变不变' }

const EXPIRED_MSG = 'OAuth token has expired. Please obtain a new token or refresh your existing token.'
const LOOKUP = { name: 'lookup', description: 'Look up a bench value by key.', parameters: { type: 'object', properties: { key: { type: 'string' } } } }

export async function run(b) {
  const L = await import(new URL('./lib/e1-common.mjs', import.meta.url))
  const fixtureLen = L.fixtureCredential().length
  const profileLen = L.PROFILE_TOKEN.length
  let phase = 'none'
  let serverSaysExpired = false
  b.upstream.script((req) => {
    if (!b.hasTool('mcp__dsh__lookup')(req)) return { label: `${phase}-other`, text: 'ok' }
    if (serverSaysExpired) return { label: `${phase}-401-expired`, error: { status: 401, type: 'authentication_error', message: EXPIRED_MSG } }
    return { label: `${phase}-main`, text: `Answer in ${phase}.` }
  })
  const server = () => b.dshServer({ tools: [LOOKUP], onCall: async () => ({ content: [{ type: 'text', text: 'x' }] }) })
  const tryT = async (fn, ms = 8000) => {
    try { return await Promise.race([fn(), b.sleep(ms).then(() => ({ error: `no answer in ${ms} ms` }))]) } catch (e) { return { error: b.clip(String(e?.message ?? e), 400, 100) } }
  }
  /** 一个请求带的凭据：fixture（夹具值）/ profile-token（编造的 profile token，按长度认）/ other / absent */
  const credOf = (r) => {
    if (r.credential === 'match') return 'fixture'
    const a = r.headers?.authorization ?? r.headers?.['x-api-key'] ?? null
    if (a === null) return r.credential === 'absent' ? 'absent' : `mismatch (no header recorded)`
    const n = Number(/(\d+) chars/.exec(String(a))?.[1])
    if (String(a).startsWith('<Bearer ') && n === profileLen + 7) return 'profile-token (Bearer)'
    return `other (${a})`
  }
  const turnShape = (r) => {
    const res = r.messages.find((m) => m.type === 'result')
    return {
      how: r.how,
      result: res ? { subtype: res.subtype, is_error: res.is_error, result: b.clip(res.result ?? '', 300, 80), errors: res.errors, api_error_status: res.api_error_status, terminal_reason: res.terminal_reason } : null,
      assistantErrors: r.messages.filter((m) => m.type === 'assistant' && m.error).map((m) => ({ error: m.error, text: b.clip((m.message?.content ?? []).map((c) => c.text ?? '').join(''), 300, 80) })),
      apiRetries: r.messages.filter((m) => m.type === 'system' && m.subtype === 'api_retry').map((m) => ({ attempt: m.attempt, error_status: m.error_status, error: m.error })),
      authStatus: r.messages.filter((m) => m.type === 'auth_status').map((m) => ({ isAuthenticating: m.isAuthenticating, error: m.error, output: m.output })),
      messageTypes: [...new Set(r.messages.map((m) => (m.subtype ? `${m.type}/${m.subtype}` : m.type)))],
    }
  }
  const debugLines = (file) => {
    if (!existsSync(file)) return []
    const pat = /oauth|token|refresh|credential|profile|federation|oidc|wif|login|expired|401|auth|apiKey|precedence|sign-in|signin/i
    return readFileSync(file, 'utf8').split('\n').filter((l) => pat.test(l)).slice(0, 80).map((l) => b.clip(l, 260, 80))
  }

  async function session(name, setup, during) {
    phase = name
    serverSaysExpired = false
    const before = new Set(b.upstream.records.map((r) => r.seq))
    const configDir = b.newConfigDir()
    if (setup.login) L.writeLoginAccount(configDir, { expired: Boolean(setup.expired), subscriptionType: setup.subscriptionType === undefined ? 'max' : setup.subscriptionType })
    const home = join(b.runDir, 'e1-homes', name)
    mkdirSync(join(home, '.config'), { recursive: true })
    const anth = join(home, '.config', 'anthropic')
    if (setup.profile === 'oidc') L.writeOidcProfile(anth)
    if (setup.profile === 'user_oauth') L.writeUserOauthProfile(anth)
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), ...(setup.token ? {} : { CLAUDE_CODE_OAUTH_TOKEN: undefined }) }
    const debugFile = join(b.runDir, 'logs', `cli-debug-e1-${name}.log`)
    const input = b.input()
    const q = b.sdk.query({ prompt: input, options: b.options({ configDir, env, debugFile, mcpServers: { dsh: server() } }) })
    // 先等 initializationResult()、再推第一条 user：G22 要在任何模型请求之前核来源，这里看那一刻假上游收到了什么
    const initRes = await tryT(() => q.initializationResult(), 15_000)
    const sinceStart = () => b.upstream.records.filter((r) => !before.has(r.seq) && r.method !== 'CONNECT')
    const atInit = { messagesRequests: sinceStart().filter((r) => r.bodyFile).length, tokenExchangeOrRefreshRequests: sinceStart().filter((r) => /\/v1\/oauth\/token/.test(r.path ?? '')).length, otherRequests: sinceStart().filter((r) => !r.bodyFile).map((r) => `${r.method} ${String(r.path ?? '').split('?')[0]}`) }
    input.push(b.user('Say hello.'))
    const r1 = await b.drain(q, { timeoutMs: 60_000 })
    const init = r1.messages.find((m) => m.type === 'system' && m.subtype === 'init')
    const out = {
      name,
      setup: { credentialsFile: Boolean(setup.login), loginExpiredAtStart: Boolean(setup.expired), subscriptionTypeInCredentials: setup.login ? (setup.subscriptionType === undefined ? 'max' : setup.subscriptionType) : null, envToken: Boolean(setup.token), homeProfile: setup.profile ?? null },
      initApiKeySource: init?.apiKeySource ?? null,
      initializationResultAccount: initRes?.account ?? initRes ?? null,
      upstreamWhenInitializationResultArrived: atInit,
      accountInfo: await tryT(() => q.accountInfo()),
      turn1: turnShape(r1),
    }
    if (during) out.midSession = await during({ q, input, configDir, home, anth })
    input.end(); q.close()
    for (let i = 0; i < 80 && L.claudeProcs().length; i += 1) await b.sleep(50)
    out.cliLeftAfterClose = L.claudeProcs().length
    await b.sleep(300)
    const recs = b.upstream.records.filter((r) => !before.has(r.seq)).sort((x, y) => x.seq - y.seq)
    out.upstream = recs.map((r) => ({ seq: r.seq, method: r.method, host: r.host ?? null, path: r.path, reqClass: r.reqClass, outcome: r.outcome, status: r.status ?? null, credential: credOf(r) }))
    out.messagesRequestsByCredential = recs.filter((r) => r.bodyFile).reduce((acc, r) => { const k = credOf(r); acc[k] = (acc[k] ?? 0) + 1; return acc }, {})
    out.debugAuthLines = debugLines(debugFile)
    return out
  }

  const midTurns = (tag, change) => async ({ q, input, configDir, anth }) => {
    change({ configDir, anth })
    const m = { change: tag, accountInfoRightAfterChange: await tryT(() => q.accountInfo()) }
    phase = `${phase}-turn2`
    input.push(b.user('Say hello again.'))
    m.turn2 = turnShape(await b.drain(q, { timeoutMs: 90_000 }))
    m.accountInfoAfterTurn2 = await tryT(() => q.accountInfo())
    const re = await tryT(() => q.reinitialize())
    m.reinitializeAccount = re?.account ?? re ?? null
    m.accountInfoAfterReinitialize = await tryT(() => q.accountInfo())
    phase = phase.replace(/-turn2$/, '-turn3')
    input.push(b.user('Once more.'))
    m.turn3 = turnShape(await b.drain(q, { timeoutMs: 90_000 }))
    return m
  }

  const sessions = []
  sessions.push(await session('S1-login', { login: true }))
  sessions.push(await session('S1n-login-no-subscription-type', { login: true, subscriptionType: null }))
  sessions.push(await session('S2-token', { token: true }))
  sessions.push(await session('S3-login-oidc', { login: true, profile: 'oidc' }))
  sessions.push(await session('S4-token-oidc', { token: true, profile: 'oidc' }))
  sessions.push(await session('S5-login-profile', { login: true, profile: 'user_oauth' }))
  sessions.push(await session('S6-expired-login-profile', { login: true, expired: true, profile: 'user_oauth' }))
  sessions.push(await session('M1-login-then-oidc', { login: true }, midTurns('oidc profile written into HOME/.config/anthropic after turn 1', ({ anth }) => L.writeOidcProfile(anth))))
  sessions.push(await session('M2-login-expires', { login: true }, midTurns('login expired after turn 1 (credentials file expiresAt in the past; upstream answers the fixture token with 401 expired)', ({ configDir }) => { L.expireCredentials(configDir); serverSaysExpired = true })))
  sessions.push(await session('M2p-login-expires-profile', { login: true, profile: 'user_oauth' }, midTurns('login expired after turn 1, a user_oauth profile present since start', ({ configDir }) => { L.expireCredentials(configDir); serverSaysExpired = true })))

  b.evidence('e1-source', { way: b.config.way, fixtureCredentialLength: fixtureLen, profileTokenLength: profileLen, sessions })

  const s = Object.fromEntries(sessions.map((x) => [x.name.split('-')[0], x]))
  const acct = (x) => x?.initializationResultAccount ?? {}
  const J = (v) => JSON.stringify(v ?? null)
  const okTurn = (x) => x.turn1.result?.subtype === 'success' && !x.turn1.result?.is_error && (x.messagesRequestsByCredential.fixture ?? 0) > 0
  b.check('S1 登录夹具、S2 环境 token：回合答完，Messages 请求都带夹具值', okTurn(s.S1) && okTurn(s.S2), { S1: { turn1: s.S1.turn1.result, byCred: s.S1.messagesRequestsByCredential }, S2: { turn1: s.S2.turn1.result, byCred: s.S2.messagesRequestsByCredential } })
  b.check('起会话时三种来源的 account 两两不同（登录 / 环境 token / 登录 + oidc profile）', new Set([J(acct(s.S1)), J(acct(s.S2)), J(acct(s.S3))]).size === 3, { S1: acct(s.S1), S2: acct(s.S2), S3: acct(s.S3) })
  b.check('S4：环境 token 在 oidc profile 之上（account 与 S2 相同、Messages 带夹具值）', J(acct(s.S4)) === J(acct(s.S2)) && okTurn(s.S4), { S4: acct(s.S4), byCred: s.S4.messagesRequestsByCredential })
  const sameAll = (x) => x.midSession && [x.midSession.accountInfoRightAfterChange, x.midSession.accountInfoAfterTurn2, x.midSession.reinitializeAccount, x.midSession.accountInfoAfterReinitialize].every((v) => J(v) === J(x.accountInfo))
  b.check('M1、M2、M2p：中途改了 HOME 或登录之后，accountInfo() 与 reinitialize() 的 account 都和起会话时一样（看不出中途变化）', sameAll(s.M1) && sameAll(s.M2) && sameAll(s.M2p), { M1: s.M1.midSession, M2: { before: s.M2.accountInfo, after: s.M2.midSession?.accountInfoAfterTurn2 }, M2p: { before: s.M2p.accountInfo, after: s.M2p.midSession?.accountInfoAfterTurn2 } })
  b.check('M1、M2p：会话中途 CLI 没有换到 profile（之后的 Messages 请求仍带夹具值、没有别的凭据）', [s.M1, s.M2p].every((x) => Object.keys(x.messagesRequestsByCredential).every((k) => k === 'fixture')), { M1: s.M1.messagesRequestsByCredential, M2p: s.M2p.messagesRequestsByCredential })
  b.check('initializationResult() 在推第一条 user 之前就回来了，那时假上游还没收到任何 Messages 请求（G22 能在模型请求之前核）', sessions.every((x) => x.initializationResultAccount && !x.initializationResultAccount.error && x.upstreamWhenInitializationResultArrived.messagesRequests === 0), sessions.map((x) => ({ name: x.name, atInit: x.upstreamWhenInitializationResultArrived })))
  b.check('每个 query 关后没有残留 claude 进程', sessions.every((x) => x.cliLeftAfterClose === 0), sessions.map((x) => ({ name: x.name, left: x.cliLeftAfterClose })))
}
