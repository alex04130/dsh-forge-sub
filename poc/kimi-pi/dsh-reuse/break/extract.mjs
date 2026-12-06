// extract.mjs：把独立核查各次运行的结果取到 break/evidence/（只有 key 的标签、标签、结局，没有请求体与会话事件全文；运行目录换成占位）。
//   node break/extract.mjs <seams 运行目录…> --standalone <kb-standalone 副本目录> --rerun <原实验重跑的 seams 运行目录…> --rerun-mem <mem-run 副本目录>
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs'
import { join, basename } from 'node:path'

const OUT = new URL('./evidence/', import.meta.url).pathname
mkdirSync(OUT, { recursive: true })
const SCRATCH = '/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad'
const scrub = (text) => text.split(SCRATCH).join('<scratchpad>')
const args = process.argv.slice(2)
const runs = []; const reruns = []; const rerunsHardened = []; let standalone = null; let rerunMem = null
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--standalone') standalone = args[++i]
  else if (args[i] === '--rerun-mem') rerunMem = args[++i]
  else if (args[i] === '--rerun') { while (args[i + 1] && !args[i + 1].startsWith('--')) reruns.push(args[++i]) }
  else if (args[i] === '--rerun-hardened') { while (args[i + 1] && !args[i + 1].startsWith('--')) rerunsHardened.push(args[++i]) }
  else runs.push(args[i])
}
const index = { breakRuns: [], originalReruns: [], originalRerunsAgainstHardened: [], standalone: null }
for (const dir of runs) {
  const resultsDir = join(dir, 'results')
  const main = readdirSync(resultsDir).find((f) => f.endsWith('.json') && f !== 'done.json')
  const id = main.replace(/\.json$/, '')
  const result = JSON.parse(readFileSync(join(resultsDir, main), 'utf8'))
  writeFileSync(join(OUT, `${id}--checks.json`), scrub(JSON.stringify({ run: basename(dir), verdict: result.verdict, checks: result.checks, notes: result.notes ?? [] }, null, 2)) + '\n')
  const sub = join(resultsDir, id)
  if (existsSync(sub)) for (const f of readdirSync(sub)) writeFileSync(join(OUT, `${id}--${f}`), scrub(readFileSync(join(sub, f), 'utf8')))
  index.breakRuns.push({ id, run: basename(dir), verdict: result.verdict, checks: result.checks.length, failed: result.checks.filter((c) => !c.ok).length })
}
for (const [list, target] of [[reruns, index.originalReruns], [rerunsHardened, index.originalRerunsAgainstHardened]]) for (const dir of list) {
  const resultsDir = join(dir, 'results')
  const main = readdirSync(resultsDir).find((f) => f.endsWith('.json') && f !== 'done.json')
  const id = main.replace(/\.json$/, '')
  const result = JSON.parse(readFileSync(join(resultsDir, main), 'utf8'))
  let finalStats = null
  const fs = join(resultsDir, id, 'final-stats.json')
  if (existsSync(fs)) finalStats = JSON.parse(readFileSync(fs, 'utf8'))
  target.push({ id, run: basename(dir), verdict: result.verdict, checks: result.checks.length, failed: result.checks.filter((c) => !c.ok).map((c) => ({ name: c.name, details: c.details })), innerStats: finalStats?.innerStats ?? null })
}
if (standalone !== null) {
  const outDir = join(standalone, 'out')
  index.standalone = []
  for (const f of readdirSync(outDir).filter((x) => x.endsWith('.json'))) {
    writeFileSync(join(OUT, `standalone--${f}`), scrub(readFileSync(join(outDir, f), 'utf8')))
    const j = JSON.parse(readFileSync(join(outDir, f), 'utf8'))
    index.standalone.push({ file: f, holds: j.holds ?? null, summary: j.summary ?? null, error: j.error ?? null })
  }
}
if (rerunMem !== null) {
  const outDir = join(rerunMem, 'out')
  const pick = (f) => { const j = JSON.parse(readFileSync(join(outDir, f), 'utf8')); return { mode: j.mode, asyncContextFrame: j.asyncContextFrame, wrongAnswers: j.wrongAnswers, thrown: j.thrown, points: j.points.map((p) => ({ label: p.label, heapUsedMB: p.heapUsedMB, liveContexts: p.weak?.live?.context ?? null, liveInstances: p.weak?.live?.instance ?? null, constructions: p.innerConstructions, upstream: p.upstream ?? null })) } }
  index.originalMemRerun = ['r-memory-pool.json', 'r-memory-per-request.json', 'r-memory-pool-asynchooks.json'].map(pick)
  index.originalGeneratorsRerunIdentical = ['acf', 'asynchooks'].map((k) => {
    const norm = (p) => JSON.stringify(JSON.parse(readFileSync(p, 'utf8')), (key, v) => (/At$|^node$/.test(key) ? undefined : v))
    return { impl: k, identicalToNote: norm(join(outDir, `r-generators-standalone-${k}.json`)) === norm(new URL(`../evidence/r-generators-standalone-${k}.json`, import.meta.url).pathname) }
  })
}
writeFileSync(join(OUT, 'index.json'), scrub(JSON.stringify(index, null, 2)) + '\n')
console.log(JSON.stringify({ breakRuns: index.breakRuns, originalReruns: index.originalReruns.map((r) => ({ id: r.id, verdict: r.verdict, checks: r.checks, failed: r.failed.length })), againstHardened: index.originalRerunsAgainstHardened.map((r) => ({ id: r.id, verdict: r.verdict, checks: r.checks, failed: r.failed.length })), standalone: index.standalone?.map((s) => ({ file: s.file, holds: s.holds })) }, null, 1))
