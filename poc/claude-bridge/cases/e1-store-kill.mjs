// E1(a) 的 kill -9 一条：sessionStore + resume 时，起 query 的那个进程（DSH 的位置）被 SIGKILL，
// SDK 在 $TMPDIR/claude-resume-* 下复制的凭据与种子留不留在盘上，CLI 子进程跟着退不退。
// 起 query 的是本 case 另起的一个 node 子进程（沙箱里），假上游把它的 Messages 请求拖住，趁 CLI 在等时杀掉那个 node。
//
// --args '{"acct": "login"|"token"}'（同 e1-seed）
import { writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'

export const meta = { id: 'e1-store-kill', title: 'E1(a)：起 query 的进程被 kill -9 后 claude-resume-* 留不留' }

// 子进程：只用 SDK，选项与产品式的骨架一致（不挂 MCP），读到底不退出，等着被杀
const CHILD = `
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const sdk = await import(pathToFileURL(join(spec.sdkDir, 'sdk.mjs')).href)
const store = { load: async (k) => (k.subpath ? null : spec.seed), append: async () => {}, listSubkeys: async () => [], delete: async () => {} }
const items = []; let wake = null
const input = { async *[Symbol.asyncIterator]() { for (;;) { while (items.length) yield items.shift(); await new Promise((r) => { wake = r }); wake = null } } }
const q = sdk.query({ prompt: input, options: {
  cwd: spec.cwd, env: spec.env, model: spec.model, resume: spec.sid, sessionStore: store,
  tools: [], settingSources: [], skills: [], strictMcpConfig: true, permissionMode: 'default',
  systemPrompt: { type: 'custom', prompt: 'You are the forge bench model.', snapshot: false },
  settings: { autoCompactEnabled: false, autoMemoryEnabled: false, switchModelsOnFlag: false, autoContinueAtUsageLimit: false },
  canUseTool: async () => ({ behavior: 'deny', message: 'no tools' }),
} })
items.push({ type: 'user', message: { role: 'user', content: 'And what is the bench value for beta?' }, parent_tool_use_id: null })
wake?.()
const it = q[Symbol.asyncIterator]()
for (;;) { const r = await it.next(); if (r.done) break; process.stdout.write(JSON.stringify({ type: r.value.type, subtype: r.value.subtype }) + '\\n') }
await new Promise(() => {})
`

export async function run(b) {
  const L = await import(new URL('./lib/e1-common.mjs', import.meta.url))
  const login = (b.args.acct ?? 'login') === 'login'
  const flags = L.flagsDir(b.runDir)
  const cwd = L.fixtureDir('cwd')
  L.writeWorkDir(cwd, { flags, git: false })
  const acct = L.writeAccountDir(L.fixtureDir('acct'), { login, memoryKeys: [], cwd, projectEntry: false, flags })
  const tmpdir = process.env.TMPDIR
  const sid = randomUUID()

  // 主请求一到（脚本在回答之前被调用）就记下时刻，回答拖 25 s：杀的时候 CLI 正在等
  let arrived
  const arrivedP = new Promise((r) => { arrived = r })
  b.upstream.script((req) => { if (req.reqClass !== 'main') return { label: 'other', text: 'ok' }; arrived(b.now()); return { label: 'stalled-main', stallMs: 25_000, text: 'late' } })

  const env = b.childEnv(login ? { CLAUDE_CODE_OAUTH_TOKEN: undefined } : {}, acct)
  const specFile = join(b.runDir, 'e1-kill-spec.json')
  const childFile = join(b.runDir, 'e1-kill-child.mjs')
  writeFileSync(specFile, JSON.stringify({ sdkDir: L.sdkDir(), cwd, env, model: L.benchModel(), sid, seed: L.seedRows(sid, cwd) }), { mode: 0o600 })
  writeFileSync(childFile, CHILD)
  const tmpBefore = L.resumeTempDirs(tmpdir)
  const child = spawn(process.execPath, [childFile, specFile], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
  let childOut = ''
  child.stdout.on('data', (d) => { childOut += d })
  child.stderr.on('data', (d) => { childOut += d })
  const mainSeen = await Promise.race([arrivedP.then((t) => ({ t })), b.sleep(40_000).then(() => null)])
  const cliBefore = L.claudeProcs()
  const tmpDuring = L.resumeTempDirs(tmpdir)

  const tKill = b.now()
  child.kill('SIGKILL')
  await new Promise((r) => child.once('exit', r))
  // 假上游拖着的回答在被杀后约 25 s 才到：一直看到 32 s，看 CLI 是在父进程死时就退、等回答到了才退、还是一直不退
  const samples = []
  for (const ms of [200, 1000, 3000, 10000, 20000, 32000]) {
    await b.sleep(ms - (samples.at(-1)?.at ?? 0))
    samples.push({ at: ms, cliAlive: L.claudeProcs().length, resumeDirs: L.resumeTempDirs(tmpdir).length })
  }
  const tmpAfter = L.resumeTempDirs(tmpdir)
  const cliAfter = L.claudeProcs()
  for (const pid of cliAfter) { try { process.kill(pid, 'SIGKILL') } catch {} } // 收尾：CLI 若还活着就杀掉（结论里照实写）
  await b.sleep(300)

  b.check('前提：CLI 已起来、已在等 Messages 回答，claude-resume-* 已建好', Boolean(mainSeen) && cliBefore.length === 1 && tmpDuring.length === 1, { mainArrivedAtMs: mainSeen?.t ?? null, cliBefore: cliBefore.length, tmpBefore: tmpBefore.length, tmpDuring: tmpDuring.length, childOut: b.clip(childOut, 600, 200) })
  b.evidence('e1-store-kill', {
    acct: login ? 'login' : 'token',
    killedAtMs: tKill,
    tmpDirBeforeKill: tmpDuring,
    afterKill: samples,
    tmpDirLeftOnDisk: tmpAfter,
    leftDirCredentials: tmpAfter.map((t) => t.credentials),
    cliStillAliveAfter32s: cliAfter.length,
    firstSampleWithoutCli: samples.find((s) => s.cliAlive === 0)?.at ?? null,
    note: 'SDK 的清理回调（L5e）挂在起 query 的进程里；那个进程被 SIGKILL 就不会跑。32 s 后仍活着的 CLI 由本 case 杀掉。',
  })
  const exitAt = samples.find((s) => s.cliAlive === 0)?.at
  b.verdict(tmpAfter.length === 1 ? 'holds' : 'does-not-hold', tmpAfter.length === 1
    ? `起 query 的进程被 SIGKILL 后 claude-resume-* 留在 $TMPDIR（${login ? '含去掉刷新 token 的 .credentials.json' : '没有 .credentials.json'}）；CLI ${exitAt ? `在被杀后 ${exitAt} ms 的采样里已不在` : '32 s 后仍活着（由 case 杀掉）'}`
    : '临时目录没有留下（与读代码的推断不同）')
}
