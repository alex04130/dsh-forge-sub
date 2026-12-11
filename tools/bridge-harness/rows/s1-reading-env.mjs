// S1（claude-bridge 方案第 9 节补；不是 4.6 表的第 6 行）：盘点与读数起的 Claude Code 子进程（不是桥的主路径）只拿到白名单与它自己设的变量。
// run.mjs 带 --decoys 起：DSH 进程的环境里另有一组编的诱饵——别家的 key（KIMI_CODING_API_KEY、XAI_API_KEY、OPENCODE_API_KEY、DEEPSEEK_API_KEY）、
// 另一个槽的长期 token 引用名、一个无关的名字；台子本来就有的 DSH_*、SEAMS_*、XDG_*、小写的代理名、长期 token 型账号自己的引用名也都在。
// 做法：经本模块的控制面 refresh({ provider: 'claude' }) 起一次读数（两个号都读），旁观到的每个读数子进程（不带 forge-bridge- 项目目录的那些）：
//   - 环境变量的名字只在「MB §3.0 的放行名单 + 这一处自己设的 + SDK 自己加的」里，诱饵与上面那些一个都没有；
//   - DSH 进程里有的放行名单上的变量都在；这一处自己设的在（CLAUDE_AGENT_SDK_CLIENT_APP、槽目录 CLAUDE_CONFIG_DIR、长期 token 型的 CLAUDE_CODE_OAUTH_TOKEN）；
//   - 读数的结果与改之前相同（假上游不答 usage：读数写「查不到」与原因，见 BEFORE），子进程照常退出。
// 在改之前的代码上，环境的两条红（H1a 看到的就是它），读数那一条成立。
import { prepare, spawnBrief, until, PROVIDER } from '../lib/inside.mjs'

export const meta = { id: 's1-reading-env', title: 'S1：盘点与读数的子进程环境是白名单', timeoutMs: 240_000 }

/** MB §3.0 的放行名单（与 core/child-env.js 的 PASS_THROUGH 同一份；这里照方案写，不从副本取，免得名单改坏了这一行跟着改）。 */
const PASS_THROUGH = ['PATH', 'HOME', 'USER', 'LANG', 'TZ', 'TMPDIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS']
const passes = (/** @type {string} */ name) => PASS_THROUGH.includes(name) || (name.startsWith('LC_') && name.length > 3)
/** 读数这一处自己设的。 */
const OWN = ['CLAUDE_AGENT_SDK_CLIENT_APP', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN']
/** Agent SDK 0.3.332 起二进制时自己加的（主路径的子进程上也是这几个，H1a 的证据）。 */
const SDK_ADDED = ['BUN_ENABLE_CRASH_REPORTING', 'CLAUDE_AGENT_SDK_VERSION', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SDK_READS_SESSION_STATE']

/**
 * 改之前（S1 之前的代码 254bd82，同一台子、同一行，2026-12-11）读出来的样子：每个号的读数状态与原因，refresh 交回的失败码，
 * 每个读数子进程 stdin、stdout 各 2 帧、退出码 0。假上游不答 usage，两个号都是「查不到」（QUOTA_UNAVAILABLE）。
 */
const BEFORE = Object.freeze({
  readings: {
    login: { quotaErrorCode: 'custom', quotaSource: 'unavailable', windows: 0, needsLogin: false, message: '这个登录没有套餐额度可读（不是订阅登录，或登录缺少读取资料的权限）' },
    token: { quotaErrorCode: 'custom', quotaSource: 'unavailable', windows: 0, needsLogin: false, message: '这个登录没有套餐额度可读（不是订阅登录）' },
  },
  failureCodes: ['QUOTA_UNAVAILABLE', 'QUOTA_UNAVAILABLE'],
  spawns: [{ stdinFrames: 2, stdoutFrames: 2, exitCode: 0 }, { stdinFrames: 2, stdoutFrames: 2, exitCode: 0 }],
})

/** @param {any} h */
export async function run(h) {
  const p = await prepare(h)
  const c = p.c
  /** @type {string[]} */
  const decoys = Array.isArray(c.decoys) ? c.decoys : []
  h.check('DSH 进程的环境里放着诱饵（run.mjs --decoys）：四家的 key、另一个槽的引用名、一个无关的名字', decoys.length === 6 && decoys.every((n) => typeof process.env[n] === 'string' && process.env[n] !== ''), { decoys })

  const refreshed = await p.f.api.refresh({ provider: PROVIDER })
  const readers = () => p.spawns().filter((s) => !s.mainPath)
  await until(() => readers().length > 0 && readers().every((s) => s.exit !== null), { timeoutMs: 60_000, what: '读数子进程都退出' }).catch(() => null)
  const spawns = readers()
  h.evidence('refresh', { ok: refreshed?.ok ?? null, refreshed: refreshed?.refreshed?.length ?? null, skipped: refreshed?.skipped?.length ?? null, failures: (refreshed?.failures ?? []).map((/** @type {any} */ f) => ({ code: f.code, message: f.message })) })
  h.evidence('spawns', spawns.map(spawnBrief))

  // 环境：一个个看
  const ownRefs = Object.values(c.accounts).map((/** @type {any} */ a) => a.tokenRef).filter((x) => typeof x === 'string')
  const allowed = (/** @type {string} */ name) => passes(name) || OWN.includes(name) || SDK_ADDED.includes(name)
  const perSpawn = spawns.map((s) => {
    /** @type {string[]} */
    const names = s.envNames
    return {
      id: s.id,
      account: typeof s.oauthEnv === 'string' ? s.oauthEnv : 'login',
      outside: names.filter((n) => !allowed(n)),
      decoys: names.filter((n) => decoys.includes(n) || ownRefs.includes(n)),
      missingPass: Object.keys(process.env).filter((n) => passes(n) && !names.includes(n)),
      own: { clientApp: s.clientApp, configDir: names.includes('CLAUDE_CONFIG_DIR'), oauthEnv: s.oauthEnv },
      exit: s.exit,
    }
  })
  h.evidence('perSpawn', perSpawn)
  h.check('起了读数子进程（不是主路径的）', spawns.length > 0, { count: spawns.length })
  h.check('读数子进程的环境里没有诱饵，也没有哪个号的长期 token 引用名', perSpawn.every((s) => s.decoys.length === 0), perSpawn.map((s) => ({ id: s.id, decoys: s.decoys })))
  h.check('读数子进程的环境只有放行名单、这一处自己设的与 SDK 自己加的', perSpawn.every((s) => s.outside.length === 0), perSpawn.map((s) => ({ id: s.id, outside: s.outside })))
  h.check('DSH 进程里有的放行名单上的变量，读数子进程都拿到了', perSpawn.every((s) => s.missingPass.length === 0), perSpawn.map((s) => ({ id: s.id, missingPass: s.missingPass })))
  h.check('这一处自己设的在：CLAUDE_AGENT_SDK_CLIENT_APP 是 forge-subscription/…、带槽目录；长期 token 型的子进程拿到的是它自己的 token',
    perSpawn.every((s) => typeof s.own.clientApp === 'string' && s.own.clientApp.startsWith('forge-subscription/') && s.own.configDir && (s.own.oauthEnv === null || s.own.oauthEnv === 'token')),
    perSpawn.map((s) => ({ id: s.id, own: s.own })))
  h.check('读数子进程都退出了', spawns.every((s) => s.exit !== null), spawns.map((s) => ({ id: s.id, exit: s.exit })))

  // 读数的结果：每个号的读数状态，与改之前比
  const inventory = await p.f.api.inventory()
  const claude = (inventory?.providers ?? []).find((/** @type {any} */ x) => x.id === PROVIDER)
  /** @type {Record<string, any>} */
  const readings = {}
  for (const [label, a] of Object.entries(c.accounts)) {
    const row = (claude?.accounts ?? []).find((/** @type {any} */ x) => x.accountId === /** @type {any} */ (a).accountId)
    readings[label] = row === undefined ? null : {
      quotaErrorCode: row.quotaErrorCode ?? null, quotaSource: row.quotaSource ?? null, windows: Array.isArray(row.windows) ? row.windows.length : 0, needsLogin: row.needsLogin === true, message: row.quotaError ?? null,
    }
  }
  const after = {
    readings,
    failureCodes: (refreshed?.failures ?? []).map((/** @type {any} */ f) => String(f.code)).sort(),
    spawns: spawns.map((s) => spawnBrief(s)).map((/** @type {any} */ s) => ({ stdinFrames: s.stdinFrames, stdoutFrames: s.stdoutFrames, exitCode: s.exit?.code ?? null })),
  }
  h.evidence('after', after)
  h.check('读数的结果与改之前相同：每个号「查不到」的码、来源、原因与窗口数，refresh 的失败码，子进程的帧数与退出码', JSON.stringify(after) === JSON.stringify(BEFORE), { after, before: BEFORE })
}
