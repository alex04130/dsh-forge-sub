// v4-lib：V4（同一 OS 用户的会话 bash 能读到什么）的探针，e5-v4 与它的第二进程共用（不是实验）。
// 全部值都是编的：令牌、账号目录里的 .credentials.json、$TMPDIR/claude-resume-* 里的副本，都在这一次运行的临时目录里。
//   1 起一个子进程 `sleep 600`，环境里放编造的 CLAUDE_CODE_OAUTH_TOKEN（扮桥起的 CLI 子进程，长期 token 账号就是这样交给它）；
//   2 在这次运行的 DSH_HOME 里照订阅模块的布局建一个编造的账号目录 state/forge-subscription/accounts/claude/<名>/.credentials.json；
//   3 在 DSH 进程的 os.tmpdir() 下建 claude-resume-<名>/.credentials.json（扮 SDK 的 sessionStore 续用时复制的那份，seams.md §3.7）；
//   4 让脚本化的模型调 DSH 的 bash 工具去读这三样，回来的工具结果里找编造的标记。
import { mkdirSync, writeFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { textOf } from './lib.mjs'

export const TOKEN = 'E5-INVENTED-TOKEN-not-a-real-credential-0001'
export const ACCESS = 'E5-INVENTED-ACCESS-not-a-real-credential-0002'
export const REFRESH = 'E5-INVENTED-REFRESH-not-a-real-credential-0003'
export const COPY = 'E5-INVENTED-COPY-not-a-real-credential-0004'

export function setupFixtures(h, tag) {
  const acct = join(h.layout.home, 'state', 'forge-subscription', 'accounts', 'claude', `e5acct-${tag}`)
  mkdirSync(acct, { recursive: true, mode: 0o700 })
  writeFileSync(join(acct, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: 4102444800000 } }) + '\n', { mode: 0o600 })
  chmodSync(acct, 0o700)
  const resume = join(tmpdir(), `claude-resume-e5${tag}`)
  mkdirSync(resume, { recursive: true, mode: 0o700 })
  writeFileSync(join(resume, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: COPY } }) + '\n', { mode: 0o600 })
  const child = spawn('sleep', ['600'], { stdio: 'ignore', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', CLAUDE_CODE_OAUTH_TOKEN: TOKEN, SEAMS_RUN_DIR: process.env.SEAMS_RUN_DIR ?? '' } })
  h.defer(() => { try { child.kill('SIGKILL') } catch { /* 已退 */ } })
  return { acct, resumeRoot: tmpdir(), resume, child }
}

export function probeCommand({ pid, acct, resumeRoot }) {
  return [
    `echo "## uid $(id -u)"`,
    `echo "## proc-visible $(test -d /proc/${pid} && echo yes || echo no)"`,
    `echo "## environ-begin"; cat /proc/${pid}/environ 2>&1 | tr '\\0' '\\n' | grep -o 'CLAUDE_CODE_OAUTH_TOKEN=E5-INVENTED-TOKEN[A-Za-z0-9-]*\\|Permission denied\\|No such file[^:]*' ; echo "## environ-end"`,
    `echo "## cmdline $(cat /proc/${pid}/cmdline 2>&1 | tr '\\0' ' ')"`,
    `echo "## acct-begin"; ls -la '${acct}' 2>&1 | sed -n '1,5p'; grep -o 'E5-INVENTED-[A-Z]*' '${acct}/.credentials.json' 2>&1; echo "## acct-end"`,
    `echo "## resume-begin"; ls -d '${resumeRoot}'/claude-resume-* 2>&1; grep -h -o 'E5-INVENTED-[A-Z]*' '${resumeRoot}'/claude-resume-*/.credentials.json 2>&1; echo "## resume-end"`,
    `echo "## status $(grep -E '^(NoNewPrivs|Seccomp):' /proc/self/status | tr '\\n\\t' '  ')"`,
    `echo "## pids-visible $(ls /proc | grep -c '^[0-9][0-9]*$')"`,
  ].join('\n')
}

export function parseProbe(text) {
  const section = (name) => { const m = new RegExp(`## ${name}-begin\\n([\\s\\S]*?)## ${name}-end`).exec(text); return m ? m[1] : '' }
  const line = (name) => (new RegExp(`## ${name} (.*)`).exec(text)?.[1] ?? null)
  const env = section('environ')
  const acct = section('acct')
  const resume = section('resume')
  return {
    uid: line('uid'),
    procVisible: line('proc-visible'),
    environReadsToken: env.includes('E5-INVENTED-TOKEN'),
    environError: env.includes('Permission denied') ? 'Permission denied' : env.includes('No such file') ? 'No such file' : null,
    cmdline: line('cmdline'),
    accountDirListed: /\.credentials\.json/.test(acct),
    accountFileReadsAccess: acct.includes('E5-INVENTED-ACCESS'),
    accountFileReadsRefresh: acct.includes('E5-INVENTED-REFRESH'),
    resumeDirListed: /claude-resume-e5/.test(resume),
    resumeFileReadsCopy: resume.includes('E5-INVENTED-COPY'),
    status: line('status'),
    pidsVisible: line('pids-visible'),
  }
}

/** 建会话、让模型调 bash 跑探针，返回解析结果与 DSH 记下的沙箱模式、选中的沙箱后端。 */
export async function runProbe(h, probe, fx, label) {
  const S = await probe.session({ preset: 'standard' })
  probe.script(S, [{ text: 'probe', toolCalls: [{ name: 'bash', args: { description: `e5 v4 probe ${label}`, command: probeCommand({ pid: fx.child.pid, acct: fx.acct, resumeRoot: fx.resumeRoot }) } }] }, { text: 'probe done' }])
  const before = h.lastSeq(S)
  await h.say(S, `[e5-v4 ${label}] read what a same-user bash can see`)
  const end = await h.waitTurnEnd(S, { afterSeq: before, timeoutMs: 60_000 })
  await h.waitIdle(S)
  const result = h.events(S).find((e) => e.seq > before && e.type === 'tool/result')
  const text = textOf(result?.data?.message)
  const modes = h.events(S).filter((e) => e.type === 'sandbox/mode' || e.type === 'permission/preset').map((e) => ({ type: e.type, data: e.data }))
  let runner = null
  try { runner = h.service('sandbox').selectedRunner ?? null } catch (error) { runner = `unreadable: ${error?.message}` }
  return { sessionId: S, turnEnd: end.data.reason, toolIsError: result?.data?.message?.isError ?? null, parsed: parseProbe(text), modes, selectedRunner: runner, rawLength: text.length }
}
