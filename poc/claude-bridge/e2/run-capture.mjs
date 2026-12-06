#!/usr/bin/env node
// E2 附带：在接缝小样里录 DSH 第一次主请求（capture-dsh-request.mjs），再把它变成本机的夹具 fixtures/e2-local/dsh-request.json，
// 给 cases/e2-shape.mjs 量「同样的 system 与工具表经桥之后，CLI 实际发给模型多少字节」。
//
//   node e2/run-capture.mjs --seams <接缝小样目录> --scratch <临时目录> [--port 3260] [--summary <证据文件>]
//
// fixtures/e2-local/ 有自己的 .gitignore（整个目录不进仓库）：DSH 的系统提示与工具说明不抄进本仓库，
// 进仓库的只有 --summary 写的大小、条数与摘要（sha256）。不起 claude，不联网；DSH 只在接缝小样的沙箱里起。
import { spawnSync } from 'node:child_process'
import { mkdirSync, copyFileSync, readFileSync, writeFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]?.startsWith('--') ? true : all[i + 1] ?? true]] : acc), []))
const seams = resolve(args.seams ?? process.env.E2_SEAMS_DIR ?? fail('没给接缝小样目录：--seams 或 E2_SEAMS_DIR'))
const scratch = resolve(args.scratch ?? process.env.E2_SCRATCH ?? fail('没给临时目录：--scratch 或 E2_SCRATCH'))
const port = Number(args.port ?? 3260)
if (!(port >= 3250 && port <= 3269)) fail('--port 只收 3250–3269')
function fail(m) { console.error(`run-capture: ${m}`); process.exit(64) }

const copyDir = join(scratch, 'e2-capture-src')
mkdirSync(copyDir, { recursive: true })
const exp = join(copyDir, 'capture-dsh-request.mjs')
copyFileSync(join(HERE, 'capture-dsh-request.mjs'), exp)
const seamsRoot = join(scratch, 'seams')
mkdirSync(seamsRoot, { recursive: true })
const r = spawnSync(process.execPath, [join(seams, 'run.mjs'), exp, '--port', String(port), '--timeout', '180'], { env: { ...process.env, SEAMS_SCRATCH_ROOT: seamsRoot }, encoding: 'utf8' })
process.stdout.write(r.stdout ?? '')
process.stderr.write(r.stderr ?? '')
// 最新的那个运行目录
const runs = readdirSync(seamsRoot).filter((d) => d.startsWith('capture-dsh-request')).map((d) => join(seamsRoot, d)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
const runDir = runs[0] ?? fail('没找到接缝小样的运行目录')
const file = join(runDir, 'results', 'e2-capture-dsh-request', 'dsh-first-request.json')
if (!existsSync(file)) fail(`没录到：${file}（接缝小样退出码 ${r.status}）`)
const captured = JSON.parse(readFileSync(file, 'utf8'))
const summaryOf = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8'))

// 本机夹具：bench 从 fixtures/ 复制进运行目录，case 里读 b.fixturesDir
const localDir = join(HERE, '..', 'fixtures', 'e2-local')
mkdirSync(localDir, { recursive: true })
writeFileSync(join(localDir, '.gitignore'), '*\n')
writeFileSync(join(localDir, 'dsh-request.json'), JSON.stringify(captured))

const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16)
const textOf = (m) => (typeof m.content === 'string' ? m.content : (m.content ?? []).map((c) => c.text ?? '').join(''))
const summary = { at: new Date().toISOString(), seamsExit: r.status, seamsVerdict: summaryOf.experiments?.map((e) => `${e.id}: ${e.verdict}`) ?? null, seamsLeftoverProcesses: summaryOf.leftoverProcesses ?? null, presets: {} }
for (const [preset, req] of Object.entries(captured)) {
  if (!req?.messages) { summary.presets[preset] = req; continue }
  const sys = req.messages.filter((m) => m.role === 'system')
  const users = req.messages.filter((m) => m.role === 'user')
  const tools = req.tools ?? []
  summary.presets[preset] = {
    model: req.model, reasoningEffort: req.reasoningEffort, maxTokens: req.maxTokens, systemOption: req.system ? { chars: String(req.system).length } : null,
    roles: req.messages.map((m) => m.role),
    systemMessages: sys.map((m) => ({ chars: textOf(m).length, bytes: Buffer.byteLength(textOf(m)), sha256_16: sha(textOf(m)) })),
    userMessages: users.map((m) => ({ parts: Array.isArray(m.content) ? m.content.length : 1, chars: textOf(m).length, bytes: Buffer.byteLength(textOf(m)) })),
    tools: { count: tools.length, names: tools.map((t) => t.name), jsonBytes: Buffer.byteLength(JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters ?? t.inputSchema ?? t.input_schema })))) },
  }
}
console.log(JSON.stringify(summary, null, 2))
if (args.summary) { mkdirSync(dirname(resolve(args.summary)), { recursive: true }); writeFileSync(resolve(args.summary), JSON.stringify(summary, null, 2) + '\n') }
