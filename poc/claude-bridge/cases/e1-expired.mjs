// E1(a) 的「过期那份交出什么错」，并与乙对照：账号目录里的夹具 .credentials.json 的 expiresAt 在一小时前。
//   store：sessionStore + resume（临时副本里没有刷新 token）
//   seed ：乙（种子写进账号目录 projects/forge-bridge-<id>/，CLAUDE_CODE_PROJECT_DIR_NAME，resume；CLI 手里有编造的刷新 token）
// 假上游扮演服务端对过期 token 的回答：Messages 请求一律 401 authentication_error（文字照官方错误页的写法）。
// CLI 去刷新时（platform.claude.com/v1/oauth/token）在代理路上进假上游、被 404 拒；在 base-url 路上解析不了。
// 记：CLI 发了哪些请求、交出什么消息（assistant.error、result、errors、api_error_status）、有没有回写账号目录的凭据。
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID, randomBytes } from 'node:crypto'

export const meta = { id: 'e1-expired', title: 'E1(a)：登录过期时 store 续用与乙各交出什么' }

const EXPIRED_MSG = 'OAuth token has expired. Please obtain a new token or refresh your existing token.'

export async function run(b) {
  const L = await import(new URL('./lib/e1-common.mjs', import.meta.url))
  const flags = L.flagsDir(b.runDir)
  const cwd = L.fixtureDir('cwd')
  L.writeWorkDir(cwd, { flags, git: false })
  const projDir = `forge-bridge-${randomBytes(4).toString('hex')}`
  let phase = 'store'
  b.upstream.script((req) => (req.body?.messages ? { label: `${phase}-401`, error: { status: 401, type: 'authentication_error', message: EXPIRED_MSG } } : undefined))

  const server = () => b.dshServer({ tools: [{ name: 'lookup', description: 'Look up a bench value by key.', parameters: { type: 'object', properties: { key: { type: 'string' } } } }], onCall: async () => ({ content: [{ type: 'text', text: 'x' }] }) })
  const out = {}
  for (const mode of ['store', 'seed']) {
    phase = mode
    const acct = L.writeAccountDir(L.fixtureDir(`acct-${mode}`), { login: true, expired: true, memoryKeys: [], cwd, projectEntry: false, flags })
    const credBefore = L.credentialShape(join(acct, '.credentials.json'))
    const snap0 = L.snapshot(acct)
    const sid = randomUUID()
    let extra = {}
    let env = { CLAUDE_CODE_OAUTH_TOKEN: undefined }
    if (mode === 'store') {
      const { store } = L.memoryStore(new Map([[sid, L.seedRows(sid, cwd)]]))
      extra = { resume: sid, sessionStore: store }
    } else {
      const dir = join(acct, 'projects', projDir)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${sid}.jsonl`), L.seedRows(sid, cwd).map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 })
      env = { ...env, CLAUDE_CODE_PROJECT_DIR_NAME: projDir }
      extra = { resume: sid }
    }
    const seqFrom = b.upstream.records.length
    const input = b.input()
    const q = b.sdk.query({ prompt: input, options: b.options({ cwd, configDir: acct, env, mcpServers: { dsh: server() }, ...extra }) })
    input.push(b.user('And what is the bench value for beta?'))
    const r = await b.drain(q, { timeoutMs: 120_000 })
    let account = null
    try { account = await Promise.race([q.accountInfo(), b.sleep(5000).then(() => 'timeout')]) } catch (e) { account = { error: String(e?.message ?? e) } }
    input.end(); q.close()
    for (let i = 0; i < 80 && L.claudeProcs().length; i += 1) await b.sleep(50)
    await b.sleep(1500)
    const recs = b.upstream.records.slice(seqFrom).sort((x, y) => x.seq - y.seq)
    const res = r.messages.find((m) => m.type === 'result')
    const errs = r.messages.filter((m) => m.type === 'assistant' && m.error).map((m) => ({ error: m.error, text: b.clip((m.message?.content ?? []).map((c) => c.text ?? '').join(''), 300, 80) }))
    const retries = r.messages.filter((m) => m.type === 'system' && m.subtype === 'api_retry').map((m) => ({ attempt: m.attempt, error_status: m.error_status, error: m.error }))
    const authStatus = r.messages.filter((m) => m.type === 'auth_status' || m.subtype === 'auth_status').map((m) => ({ isAuthenticating: m.isAuthenticating, error: m.error, output: m.output }))
    const d = L.diffSnapshots(snap0, L.snapshot(acct))
    out[mode] = {
      how: r.how,
      upstream: recs.map((x) => ({ seq: x.seq, method: x.method, host: x.host, path: x.path, outcome: x.outcome, status: x.status, credential: x.credential ?? null })),
      refreshAttemptsSeenByUpstream: recs.filter((x) => /oauth\/token/.test(x.path ?? '') || /platform\.claude\.com/.test(x.host ?? '')).length,
      messagesRequests: recs.filter((x) => x.bodyFile).length,
      assistantErrors: errs, apiRetries: retries, authStatus,
      result: res ? { subtype: res.subtype, is_error: res.is_error, result: b.clip(res.result ?? '', 400, 100), errors: res.errors, api_error_status: res.api_error_status, terminal_reason: res.terminal_reason } : null,
      accountInfoAfter: account,
      credentialsBefore: credBefore, credentialsAfter: L.credentialShape(join(acct, '.credentials.json')),
      accountDirChange: { added: d.added.map((p) => p.split(sid).join('<sid>')), changed: d.changed.map((p) => p.split(sid).join('<sid>')), removed: d.removed },
      tmpResumeDirsLeft: L.resumeTempDirs(process.env.TMPDIR).length,
      sdkMessageTypes: [...new Set(r.messages.map((m) => (m.subtype ? `${m.type}/${m.subtype}` : m.type)))],
    }
  }
  const authLines = L.debugAuthLines(b.runDir).filter((l) => /refresh|expired|oauth\/token|401|authentication|login/i.test(l)).slice(0, 60).map((l) => b.clip(l, 300, 80))
  b.evidence('e1-expired', { ...out, debugAuthLines: authLines })
  for (const mode of ['store', 'seed']) {
    const o = out[mode]
    b.check(`${mode}：回合以错误结束（不是 success），交出了可认的登录类信号`, o.result && o.result.subtype !== 'success' || o.assistantErrors.length > 0, { result: o.result, assistantErrors: o.assistantErrors })
    b.check(`${mode}：账号目录里的 .credentials.json 没被改写`, !o.accountDirChange.changed.includes('.credentials.json'), { changed: o.accountDirChange.changed })
  }
}
