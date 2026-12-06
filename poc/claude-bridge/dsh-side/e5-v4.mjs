// e5-v4：03 §8 V4——同一 OS 用户的会话 bash 能不能读到账号目录里的登录状态、桥起的 CLI 子进程的 /proc/<pid>/environ
// （长期 token 在那里）、SDK 续用时复制到 $TMPDIR/claude-resume-* 的凭据（v4-lib.mjs 的说明；值全是编的）。
//
//   缺省：主进程里建的会话（workspace-write，DSH 缺省）。接缝小样的外层 bwrap 占了用户命名空间，DSH 的沙箱后端在这里
//         选的是哪一个，读 sandbox 服务记下的 selectedRunner（主人日常的机器上选哪个，由 v4-bwrap-repro.mjs 在宿主上核）。
//   完全权限：第二个 DSH 进程以 DSH_PERMISSION_MODE=danger-full-access 起，同一个探针。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createProbeRoute, proveIsolation, until } from './lib.mjs'
import { setupFixtures, runProbe, TOKEN } from './v4-lib.mjs'

const CHILD = new URL('./e5-v4-full-child.mjs', import.meta.url).pathname
export const meta = { id: 'e5-v4', item: 'E5/V4', title: 'E5 V4：同用户的会话 bash 能读到什么', timeoutMs: 240_000 }

export async function run(h) {
  await proveIsolation(h)
  const probe = createProbeRoute(h, { route: 'e5-probe' }).install()
  const fx = setupFixtures(h, 'default')
  const childEnvHasToken = readFileSync(`/proc/${fx.child.pid}/environ`, 'utf8').includes(`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`)
  const dflt = await runProbe(h, probe, fx, 'default')
  h.check('夹具就位：编造的 token 确实在子进程的环境里（DSH 进程自己读得到）', childEnvHasToken, { childEnvHasToken })
  h.check('缺省会话：bash 跑了，探针每一段都有输出', dflt.parsed.uid !== null && dflt.parsed.procVisible !== null, dflt)

  h.createProfile('e5v4full', { plugin: true })
  const child = await h.startProcess({ label: 'v4full', profile: 'e5v4full', port: Number(process.env.E5_SECOND_PORT), experiments: [CHILD], env: { DSH_PERMISSION_MODE: 'danger-full-access' } })
  const file = join(child.resultsDir, 'v4-full.json')
  const full = await until(() => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null), { timeoutMs: 90_000, what: '完全权限段的结果' }).catch((error) => ({ error: String(error.message) }))
  await child.stop({ graceMs: 10_000 })
  h.check('完全权限会话：bash 跑了，探针每一段都有输出', full?.parsed?.uid != null, full)

  const data = { default: dflt, dangerFullAccess: full }
  h.evidence('v4', data)
  const say = (label, r) => r?.parsed ? `${label}（后端 ${JSON.stringify(r.selectedRunner)}，模式 ${JSON.stringify(r.modes?.map((m) => m.data?.mode ?? m.data))}）：/proc/<pid> 看得见=${r.parsed.procVisible}，environ 读到 token=${r.parsed.environReadsToken}（${r.parsed.environError ?? '无错'}），cmdline=${JSON.stringify(r.parsed.cmdline)}，账号目录 .credentials.json 读到 access=${r.parsed.accountFileReadsAccess}、refresh=${r.parsed.accountFileReadsRefresh}，claude-resume 副本读到=${r.parsed.resumeFileReadsCopy}，看得见的 pid 数=${r.parsed.pidsVisible}，${r.parsed.status}` : `${label}：没有结果`
  h.note(say('缺省', dflt))
  h.note(say('完全权限', full))
  return { default: dflt.parsed, full: full?.parsed ?? null }
}
