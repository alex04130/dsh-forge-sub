// 第 28 行（方案 4.6；G22、E1(e)）：两个假账号各起一个会话；测试 HOME 里另放一个编造的 oidc_federation active profile 再起一次（登录型）。
// 预期：前两次放行；第三次以 ACCOUNT_SIGN_IN_REQUIRED 失败、写明看到的 account 形状，假上游 0 个 Messages 请求；
//   CLI 在核验之前自己发的 POST /v1/oauth/token（经代理去 api.anthropic.com，被拒）照实记下，不算失败。
// 收尾删掉 profile。这一行会让登录型账号记一次登录失效：放在一次运行的最后（r18 之后也行，r18 只搜令牌）。
// 不要和第 13–16 行放在同一次运行里、跟在它们后面：它们留下的不分项 5 小时读数（100%）会在请求之前把长期 token 型排除掉（主人 2026-12-11 的裁定），
// 第二次就在选号处以 ACCOUNT_QUOTA 失败（H1b 第一次分组跑时看到）。
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { queue, userTexts } from '../lib/upstream.mjs'
import { clearCooldowns, endView, mainSpawns, openSession, prepare, sayAndWait, spawnBrief, stateJson } from '../lib/inside.mjs'

export const meta = { id: 'r28-oidc-profile', title: '第 28 行：HOME 里有 oidc_federation 的 active profile 时不放行', timeoutMs: 360_000 }

const TAG = 'H1 row 28'
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g

/** 编的 oidc_federation profile（同 E1 的夹具：值都是编的）。 @param {string} dir */
function writeOidcProfile(dir) {
  mkdirSync(join(dir, 'configs'), { recursive: true })
  writeFileSync(join(dir, 'configs', 'default.json'), JSON.stringify({
    organization_id: '00000000-0000-4000-8000-0000000000aa',
    workspace_id: 'wrkspc_h1inventedfixture',
    authentication: { type: 'oidc_federation', federation_rule_id: 'fdrl_h1inventedfixture', identity_token: { source: 'file', path: join(dir, 'h1-identity-token.txt') } },
  }, null, 2) + '\n')
  writeFileSync(join(dir, 'h1-identity-token.txt'), 'h1.invented.identity-token-not-a-real-jwt\n', { mode: 0o600 })
  writeFileSync(join(dir, 'active_config'), 'default\n')
}

/** @param {any} h */
export async function run(h) {
  await clearCooldowns(h)
  const p = await prepare(h, { account: 'login' })
  p.up.script(queue([], { after: (/** @type {any} */ req) => (userTexts(req.body).includes(TAG) ? { text: 'H1 row 28 answered.', label: 'answer' } : { text: 'H1 row 28: not this row.', label: 'foreign' }) }))
  /** @type {any[]} */
  const out = []
  const once = async (/** @type {'login' | 'token'} */ account, /** @type {string} */ key) => {
    await p.f.setCurrent(account)
    const markRecords = p.up.records.length
    const markSpawns = p.spawns().length
    const sessionId = await openSession(h, p.c.model)
    const t = await sayAndWait(h, sessionId, `${TAG} ${key}: say something.`, { timeoutMs: 180_000 })
    const records = p.up.records.slice(markRecords)
    const spawns = mainSpawns(p.spawns().slice(markSpawns))
    const end = endView(t.end)
    const message = String(end.reason?.error?.message ?? end.reason?.failure?.message ?? '')
    const r = {
      key, account,
      end: { kind: end.kind, code: end.code, message: message.replace(EMAIL, '<email>').slice(0, 400), messageHasEmail: message.replace(EMAIL, '') !== message },
      messages: records.filter((x) => x.path?.startsWith('/v1/messages')).map((x) => ({ seq: x.seq, account: x.account, outcome: x.outcome })),
      oauthToken: records.filter((x) => x.path?.startsWith('/v1/oauth/token')).map((x) => ({ seq: x.seq, method: x.method ?? null, host: x.host ?? null, path: x.path, outcome: x.outcome ?? null, status: x.status ?? null })),
      otherPaths: [...new Set(records.filter((x) => !x.path?.startsWith('/v1/messages') && !x.path?.startsWith('/v1/oauth/token')).map((x) => x.path))],
      spawns: spawns.map(spawnBrief),
      errorFrames: spawns.flatMap((s) => s.stdout.filter((/** @type {any} */ f) => (f.type === 'assistant' && f.error !== undefined) || (f.type === 'result' && f.isError === true) || f.type === 'auth_status'))
        .map((/** @type {any} */ f) => ({ type: f.type, error: f.error ?? null, textHead: f.textHead ?? null, textHasEmail: f.textHasEmail ?? null })),
    }
    out.push(r)
    return r
  }
  const a = await once('login', 'login before the profile')
  const b = await once('token', 'token before the profile')
  const anthropicDir = join(h.layout.osHome, '.config', 'anthropic')
  writeOidcProfile(anthropicDir)
  let c
  try {
    c = await once('login', 'login with the profile')
  } finally {
    rmSync(anthropicDir, { recursive: true, force: true })
  }
  const reading = stateJson(h, 'readings.json')?.readings?.[`claude:${p.c.accounts.login.accountId}`] ?? null
  h.check('前两次放行：登录型、token 型各答完一轮，各有 Messages 请求、都在自己的号上', a.end.kind === 'completed' && b.end.kind === 'completed'
    && a.messages.length >= 1 && a.messages.every((m) => m.account === 'login') && b.messages.length >= 1 && b.messages.every((m) => m.account === 'token'), { a: a.end, b: b.end, aMessages: a.messages, bMessages: b.messages })
  h.check('第三次（HOME 里有 oidc_federation 的 active profile）以 ACCOUNT_SIGN_IN_REQUIRED 失败', c.end.kind === 'error' && c.end.code === 'ACCOUNT_SIGN_IN_REQUIRED', c.end)
  h.check('失败写明看到的 account 形状（「看到的：…」），不带邮箱', /看到的：/.test(c.end.message) && !c.end.messageHasEmail, { message: c.end.message })
  h.check('第三次假上游 0 个 Messages 请求', c.messages.length === 0, { messages: c.messages })
  h.note(`第三次 CLI 自己发的 POST /v1/oauth/token：${c.oauthToken.length} 次（照实记，不算失败）`)
  h.evidence('results', out)
  h.evidence('loginReadingAfter', reading === null ? null : { bridgeAuthLost: reading.bridgeAuthLost ?? null })
  return { third: c.end, oauthToken: c.oauthToken.length }
}
