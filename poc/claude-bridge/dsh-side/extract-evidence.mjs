#!/usr/bin/env node
// extract-evidence：把 run.mjs --out 写出的几次运行的小证据收进 evidence/，再去掉一层开发机布局（DSH home 下的路径换成占位），
// 并写一份总表 runs.json（每次运行的命令、结论、每条 check、note、残留进程、遮盖）。
//
//   node extract-evidence.mjs <输出目录> <run.mjs --out 下的运行目录 | v4-bwrap-repro 的 json>…
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { join, basename } from 'node:path'

const [out, ...inputs] = process.argv.slice(2)
if (!out || inputs.length === 0) { console.error('node extract-evidence.mjs <输出目录> <运行目录或 json>…'); process.exit(64) }
const scrub = (s) => s
  .split('<home>/.dsh/forge/seams').join('<seams>')
  .split('<home>/.dsh/forge-subscription').join('<repo>')
  .split('<home>/.dsh').join('<dsh-home>')
  .replace(/token=[A-Za-z0-9._~%-]+/g, 'token=<redacted>')
mkdirSync(out, { recursive: true })
const runs = []
for (const input of inputs) {
  if (statSync(input).isFile()) {
    writeFileSync(join(out, basename(input)), scrub(readFileSync(input, 'utf8')))
    runs.push({ file: basename(input), kind: 'host-repro' })
    continue
  }
  const name = basename(input)
  const target = join(out, name)
  mkdirSync(target, { recursive: true })
  const walk = (from, to) => {
    for (const f of readdirSync(from)) {
      const p = join(from, f)
      if (statSync(p).isDirectory()) { mkdirSync(join(to, f), { recursive: true }); walk(p, join(to, f)) } else writeFileSync(join(to, f), scrub(readFileSync(p, 'utf8')))
    }
  }
  walk(input, target)
  const summary = JSON.parse(scrub(readFileSync(join(input, 'summary.json'), 'utf8')))
  // 主人 DSH home 里比开跑时新的文件：沙箱里主人的 DSH home 是空 tmpfs，这些是同时在仓库里干活的别的代理写的；只留个数
  const changed = summary.ownerDshHome?.changed ?? []
  summary.ownerDshHome = { changedCount: changed.length, note: '沙箱里主人的 DSH home 盖成空 tmpfs，DSH 写不到；这里数到的是同一时间别的代理在仓库里改的文件', underThisDir: changed.filter((p) => p.includes('/poc/claude-bridge/dsh-side')).length }
  writeFileSync(join(target, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
  runs.push({ dir: name, command: summary.command, verdict: summary.experiment.verdict, reason: summary.experiment.reason, checks: summary.experiment.checks, notes: summary.experiment.notes, stop: summary.stop, leftoverProcesses: summary.leftoverProcesses, leftoverProcessesAfterKill: summary.leftoverProcessesAfterKill, covers: summary.covers, durationMs: summary.durationMs })
}
writeFileSync(join(out, 'runs.json'), JSON.stringify(runs, null, 2) + '\n')
console.log(`写了 ${runs.length} 项到 ${out}`)
