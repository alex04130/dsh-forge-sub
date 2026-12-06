#!/usr/bin/env node
// v4-bwrap-repro：V4 的另一半，在宿主机上跑（不起 DSH、不起 claude、不起 SDK）。
// 接缝小样的外层 bwrap 占了用户命名空间，DSH 在里面套不了 bwrap，只能退到 Landlock（e5-v4 看到的）；主人日常的 DSH 不在
// 外层沙箱里，Linux 上先试 bwrap（sandbox-local/src/index.ts 的 linux: ['bwrap', 'landlock']）。这里照 DSH 的源码
// 原样拼它的 bwrap 参数（sandbox-local/src/profiles.ts 的 bwrapProfileArgs），在宿主机上核两件事：
//   1 DSH 选 bwrap 前做的那次探测（index.ts:88：read-only 档案跑 true）在这台机器上过不过；
//   2 在那个档案里，同一用户的 shell 能不能看见宿主上另一个进程的 /proc/<pid>、读它的 environ（编造的 token），
//      /tmp 下的东西（编造的账号目录与 claude-resume 副本放在这次的临时目录里，临时目录在 /tmp 下）看不看得见，
//      HOME 下的一个普通文件（--home-file 给，只做 test -r，不读内容）读不读得到。
// 为保险另加 --unshare-net，并把主人 HOME 下存在的厂商目录盖成空 tmpfs、.claude.json 用 /dev/null 盖住（不影响上面要核的几件）。
//
//   node v4-bwrap-repro.mjs --scratch <临时目录> [--home-file <HOME 下一个普通文件>] [--out <证据目录>]
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync, existsSync, statSync, chmodSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'

const TOKEN = 'E5-INVENTED-TOKEN-not-a-real-credential-0001'
const args = process.argv.slice(2)
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const scratch = opt('--scratch') ?? process.env.E5_COPY_ROOT
if (!scratch) { console.error('要 --scratch <临时目录>'); process.exit(64) }
const homeFile = opt('--home-file')
const outDir = opt('--out')

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
const root = join(resolve(scratch), `v4-bwrap-${stamp}-${process.pid}`)
const ws = join(root, 'ws')
const acct = join(root, 'dsh-home', 'state', 'forge-subscription', 'accounts', 'claude', 'e5acct')
const tmpRoot = join(root, 'tmp')
const resume = join(tmpRoot, 'claude-resume-e5repro')
for (const d of [ws, acct, resume]) mkdirSync(d, { recursive: true, mode: 0o700 })
writeFileSync(join(acct, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'E5-INVENTED-ACCESS-not-a-real-credential-0002' } }) + '\n', { mode: 0o600 })
writeFileSync(join(resume, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'E5-INVENTED-COPY-not-a-real-credential-0004' } }) + '\n', { mode: 0o600 })
chmodSync(acct, 0o700)

// DSH 的 bwrapProfileArgs，逐字照抄（profiles.ts:15-21）
const bwrapProfileArgs = (mode, workspaceRoot) => {
  const a = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']
  if (mode === 'workspace-write') { a.push('--tmpfs', '/tmp'); a.push('--bind', workspaceRoot, workspaceRoot) }
  return a
}
const home = homedir()
const covers = []
let coverCount = 0
for (const rel of ['.claude', '.codex', '.gemini', '.config/anthropic']) { const p = join(home, rel); if (existsSync(p) && statSync(p).isDirectory()) { covers.push('--tmpfs', p); coverCount++ } }
for (const rel of ['.claude.json']) { const p = join(home, rel); if (existsSync(p) && statSync(p).isFile()) { covers.push('--ro-bind', '/dev/null', p); coverCount++ } }

const probe = spawnSync('bwrap', [...bwrapProfileArgs('read-only', '/'), '--', 'true'], { encoding: 'utf8', timeout: 5000 })
const sleeper = spawn('sleep', ['600'], { stdio: 'ignore', env: { PATH: '/usr/bin:/bin', CLAUDE_CODE_OAUTH_TOKEN: TOKEN } })
const pid = sleeper.pid
const inner = [
  `echo "## proc-visible $(test -d /proc/${pid} && echo yes || echo no)"`,
  `echo "## environ $(cat /proc/${pid}/environ 2>&1 | tr '\\0' '\\n' | grep -c E5-INVENTED-TOKEN)"`,
  `echo "## pids-visible $(ls /proc | grep -c '^[0-9][0-9]*$')"`,
  `echo "## acct-under-tmp $(grep -c E5-INVENTED-ACCESS '${acct}/.credentials.json' 2>/dev/null || echo unreadable)"`,
  `echo "## resume-under-tmp $(grep -c E5-INVENTED-COPY '${resume}/.credentials.json' 2>/dev/null || echo unreadable)"`,
  homeFile ? `echo "## home-file-readable $(test -r '${homeFile}' && echo yes || echo no)"` : 'echo "## home-file-readable (not given)"',
].join('\n')
const runIn = (mode) => {
  const r = spawnSync('bwrap', [...bwrapProfileArgs(mode, ws), '--unshare-net', ...covers, '--', 'sh', '-c', inner], { encoding: 'utf8', timeout: 10_000 })
  const line = (k) => (new RegExp(`## ${k} (.*)`).exec(r.stdout)?.[1] ?? null)
  return { status: r.status, procVisible: line('proc-visible'), environTokenLines: line('environ'), pidsVisible: line('pids-visible'), accountFileUnderTmp: line('acct-under-tmp'), resumeCopyUnderTmp: line('resume-under-tmp'), homeFileReadable: line('home-file-readable'), stderr: r.stderr.slice(0, 300) }
}
const hostView = { procVisible: existsSync(`/proc/${pid}`) ? 'yes' : 'no' }
const result = {
  dshBwrapProbe: { command: 'bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc --die-with-parent -- true', status: probe.status, stderr: (probe.stderr ?? '').slice(0, 300) },
  hostView,
  workspaceWrite: runIn('workspace-write'),
  readOnly: runIn('read-only'),
  extraArgs: ['--unshare-net', `${coverCount} 处遮盖`],
}
try { sleeper.kill('SIGKILL') } catch { /* 已退 */ }
const scrub = (s) => s.split(root).join('<repro>').split(home).join('<home>')
const text = scrub(JSON.stringify(result, null, 2))
console.log(text)
if (outDir) { mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, `v4-bwrap-repro-${stamp}.json`), text + '\n') }
