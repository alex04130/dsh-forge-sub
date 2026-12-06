// extract-evidence.mjs：从第 12 步各次运行的目录里取出证据写到 evidence/。不带完整请求体与系统提示；路径换成占位（运行目录、
// 会话临时目录、用户目录），key 本来就只记标签（编的 key 也不留原值以外的东西）。
//   node extract-evidence.mjs <证据输出目录> <seams 运行目录…> [--standalone <standalone.sh 的副本目录>]
// 每个运行目录里：summary.json（命令、用时、残留进程）、results/<实验>.json（结论、每条 check、note）、results/<实验>/*.json（证据）。
// 证据文件超过 200 KB 的、或带着 DSH 系统提示的会话事件全文（大于 20 KB）不抄，只在 runs.json 里记下名字、大小与原因；它们留在运行目录里。
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'

const args = process.argv.slice(2)
const out = args.shift()
const standaloneAt = args.indexOf('--standalone')
const standalone = standaloneAt === -1 ? null : args.splice(standaloneAt, 2)[1]
const runs = args
if (out === undefined || runs.length === 0) { console.error('用法见文件头'); process.exit(1) }
mkdirSync(out, { recursive: true })
const HOME = homedir()
const LIMIT = 200_000

/** 路径换成占位：运行目录 → <run>，它的上级（会话临时目录）→ <scratch>，用户目录 → <home>。 */
function scrubber(runDir) {
  const scratch = runDir.slice(0, runDir.lastIndexOf('/'))
  const scratchRoot = scratch.slice(0, scratch.lastIndexOf('/'))
  const user = basename(HOME)
  // 会话事件里路径中的 uuid 已被换成 <idN>，按字面对不上：再按样子换一遍（临时盘上的会话目录、用户名）
  return (text) => text.split(runDir).join('<run>').split(scratchRoot).join('<scratch>').split(HOME).join('<home>')
    .replace(/\/tmp\/[^"\s]*?\/scratchpad\/[^"\s]*/g, '<scratch-path>').split('-home-' + user).join('-home-<user>')
}
const write = (name, text) => writeFileSync(join(out, name), text.endsWith('\n') ? text : text + '\n')
const index = []
for (const run of runs) {
  const scrub = scrubber(run)
  const name = basename(run)
  const summary = JSON.parse(readFileSync(join(run, 'summary.json'), 'utf8'))
  const resultsDir = join(run, 'results')
  const ids = readdirSync(resultsDir).filter((f) => f.endsWith('.json') && !['done.json'].includes(f)).map((f) => f.replace(/\.json$/, ''))
  for (const id of ids) {
    let result
    try { result = JSON.parse(readFileSync(join(resultsDir, `${id}.json`), 'utf8')) } catch { continue }
    if (!Array.isArray(result.checks)) continue
    const evidenceDir = join(resultsDir, id)
    const copied = []
    const skipped = []
    if (existsSync(evidenceDir) && statSync(evidenceDir).isDirectory()) {
      for (const file of readdirSync(evidenceDir).filter((f) => f.endsWith('.json'))) {
        const size = statSync(join(evidenceDir, file)).size
        if (size > LIMIT) { skipped.push({ file, size, why: 'too large' }); continue }
        const text = readFileSync(join(evidenceDir, file), 'utf8')
        // 会话事件全文带着 DSH 的系统提示：不抄（逐字段比的结果在各自的 diff 证据与 check 里）
        if (size > 20_000 && text.includes('<system-reminder>')) { skipped.push({ file, size, why: 'session events with system prompt' }); continue }
        write(`${id}--${file}`, scrub(text))
        copied.push(file)
      }
    }
    const checks = result.checks.map((c) => ({ ok: c.ok, name: c.name, details: c.ok ? undefined : c.details }))
    write(`${id}--checks.json`, scrub(JSON.stringify({ run: name, verdict: result.verdict, reason: result.reason ?? null, checks, notes: result.notes ?? [] }, null, 2)))
    // 副本目录：命令里实验文件路径的 /real/ 之前；它旁边的 module.commit 是 git archive 时的 HEAD
    const copyDir = /(\S+)\/real\/\S+\.mjs/.exec(String(summary.command ?? ''))?.[1] ?? null
    const moduleCommit = copyDir !== null && existsSync(join(copyDir, 'module.commit')) ? readFileSync(join(copyDir, 'module.commit'), 'utf8').trim() : null
    index.push({
      run: name, id, moduleCommit, verdict: result.verdict, checks: `${checks.filter((c) => c.ok).length}/${checks.length}`,
      durationMs: summary.durationMs ?? null, leftoverProcesses: summary.leftoverProcesses ?? null,
      command: scrub(JSON.stringify(summary.command ?? null)), notes: (result.notes ?? []).map(scrub), evidence: copied, skippedLargeEvidence: skipped,
    })
  }
}
if (standalone !== null) {
  const scrub = scrubber(standalone)
  const dir = join(standalone, 'out')
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'))
  const rows = []
  for (const file of files) {
    const text = readFileSync(join(dir, file), 'utf8')
    write(`standalone--${file}`, scrub(text))
    const d = JSON.parse(text)
    rows.push({ file, phase: d.phase ?? null, asyncContextFrame: d.asyncContextFrame ?? null, holds: d.holds ?? null, error: d.error ?? null })
  }
  index.push({ run: basename(standalone), id: 'kd-reuse-standalone', module: existsSync(join(standalone, 'module.commit')) ? readFileSync(join(standalone, 'module.commit'), 'utf8').trim() : null, phases: rows })
}
write('runs.json', JSON.stringify(index, null, 2))
console.log(index.map((r) => `${r.id} ${r.verdict ?? ''} ${r.checks ?? JSON.stringify(r.phases?.map((p) => `${p.file}:${p.holds}`))} 残留 ${JSON.stringify(r.leftoverProcesses ?? null)}`).join('\n'))
