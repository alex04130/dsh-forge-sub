// extract-evidence.mjs：从 kr-* 的运行目录与 mem-run.sh 的副本目录里取出笔记引用的小证据，写到 evidence/。
// 不带完整请求体、系统提示与会话事件全文（里面有这台机器的用户名、临时目录与会话 id）；路径前缀换成占位。
//   node extract-evidence.mjs <证据输出目录> --mem <mem-run 副本目录> <kr-* 运行目录…>
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs'
import { join, basename } from 'node:path'

const args = process.argv.slice(2)
const out = args.shift()
let memDir = null
if (args[0] === '--mem') { args.shift(); memDir = args.shift() }
const runs = args
mkdirSync(out, { recursive: true })
const scrub = (text) => text
  .replaceAll('/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad', '<scratch>')
  .replaceAll('/home/alex', '<home>')
const write = (name, value) => writeFileSync(join(out, name), scrub(JSON.stringify(value, null, 2)) + '\n')
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
/** 会话事件全文、请求体全文不进证据。 */
const SKIP = new Set(['pass-events-builtin.json', 'pass-events-forge.json'])

const table = []
for (const run of runs) {
  const id = basename(run).replace(/-\d{8}-\d{6}-\d+$/, '')
  const r = readJson(join(run, 'results', `${id}.json`))
  const summary = readJson(join(run, 'summary.json'))
  table.push({
    run: basename(run), experiment: id, verdict: r.verdict, reason: r.reason ?? null, durationMs: summary.durationMs,
    command: summary.command, leftoverProcesses: summary.leftoverProcesses,
    checks: r.checks.map((c) => `${c.ok ? 'ok  ' : 'FAIL'} ${c.name}`), notes: r.notes,
    // 沙箱里 ~/.dsh 是空 tmpfs，DSH 写不到主人的 ~/.dsh；列到的是同时在改本仓库的别的工作流的文件，只留个数
    ownerDshHomeChangedCount: summary.ownerDshHome?.changed?.length ?? null,
  })
  const dir = join(run, 'results', id)
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json') || SKIP.has(f)) continue
    write(`${id}--${f}`, readJson(join(dir, f)))
  }
  write(`${id}--checks.json`, r.checks)
}
write('runs.json', table)

if (memDir !== null) {
  const o = join(memDir, 'out')
  for (const f of ['r-generators-standalone-acf.json', 'r-generators-standalone-asynchooks.json', 'r-memory-pool.json', 'r-memory-per-request.json', 'r-memory-pool-asynchooks.json', 'r-memory-retainers-pool.json', 'r-memory-retainers-pool-asynchooks.json']) {
    if (existsSync(join(o, f))) write(f, readJson(join(o, f)))
  }
  const txt = ['gen-acf.txt', 'gen-asynchooks.txt', 'mem-pool.txt', 'mem-per-request.txt', 'mem-pool-asynchooks.txt', 'retainers-pool.txt', 'retainers-pool-asynchooks.txt']
    .filter((f) => existsSync(join(o, f))).map((f) => `## ${f}\n${readFileSync(join(o, f), 'utf8')}`).join('\n')
  writeFileSync(join(out, 'standalone-output.txt'), scrub(txt))
}
console.log(`写了 ${readdirSync(out).length} 个文件到 ${out}`)
