#!/usr/bin/env node
// E5 的 runner（宿主机上跑）：在接缝小样的 bwrap 沙箱里起一个真 DSH，跑 dsh-side/ 下的一个实验，
// 收尾查残留进程，把去掉开发机布局的小证据写出来。不起 claude 二进制，不起 Agent SDK。
//
//   node run.mjs <实验.mjs> --seams <接缝小样目录> --copy-root <放副本的临时目录> [--port 3250] [--timeout 600] [--out <证据目录>]
//
// 位置一律从参数或环境变量读（E5_SEAMS_DIR、E5_COPY_ROOT），没有缺省。
// 和接缝小样自己的 run.mjs 的不同只有三处：
//   1. 沙箱看不见主人的 DSH home（接缝小样把它盖成空 tmpfs），所以先把本目录复制到 --copy-root 下，实验从副本跑；
//   2. 在接缝库的 bwrapArgs 后面追加遮盖：主人 HOME 下存在的 .claude、.codex、.gemini、.config/anthropic 盖成空 tmpfs，
//      存在的 .claude.json 用 /dev/null 盖住（只看在不在，不读内容）；被盖的路径经环境变量 E5_COVERED 告诉沙箱里的实验，
//      实验在沙箱里证明遮盖生效、公网地址连不上（lib.mjs 的 proveIsolation）；
//   3. 端口只收 3250～3269（本组分到的段；每次运行有自己的网络命名空间，端口只在一次运行之内会撞）。
// 接缝库（home.mjs、plugin/）只 import、不改、不往里写；运行目录照接缝库的布局放在它的 scratch 下。
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, openSync, readFileSync, writeFileSync, readdirSync, mkdirSync, statSync, utimesSync, closeSync, cpSync } from 'node:fs'
import { join, basename, resolve, dirname, isAbsolute } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PORTS = { first: 3250, last: 3269 }
const COVER_DIRS = ['.claude', '.codex', '.gemini', '.config/anthropic']
const COVER_FILES = ['.claude.json']

function parseArgs(argv) {
  const out = { experiments: [], port: PORTS.first, timeoutSec: 600, out: undefined, seams: process.env.E5_SEAMS_DIR, copyRoot: process.env.E5_COPY_ROOT }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--port') out.port = Number(argv[++i])
    else if (arg === '--timeout') out.timeoutSec = Number(argv[++i])
    else if (arg === '--out') out.out = argv[++i]
    else if (arg === '--seams') out.seams = argv[++i]
    else if (arg === '--copy-root') out.copyRoot = argv[++i]
    else if (arg.startsWith('--')) throw new Error('不认识的参数：' + arg)
    else out.experiments.push(arg)
  }
  return out
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function processTable() {
  const table = new Map()
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8')
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
      const cmdline = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').filter(Boolean)
      table.set(Number(entry), { ppid, cmdline })
    } catch { /* 进程刚退出 */ }
  }
  return table
}

function descendants(rootPid, table = processTable()) {
  const out = []
  const queue = [rootPid]
  while (queue.length > 0) {
    const pid = queue.shift()
    for (const [child, info] of table) if (info.ppid === pid) { out.push({ pid: child, ...info }); queue.push(child) }
  }
  return out
}

/** 环境里带着这次运行目录的进程（DSH、它起的子进程都继承 SEAMS_RUN_DIR）；只读本用户自己进程的 environ 里这一个标记。 */
function processesOfRun(runDir) {
  const found = []
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue
    try {
      const environ = readFileSync(`/proc/${entry}/environ`, 'utf8')
      if (environ.includes(`SEAMS_RUN_DIR=${runDir}\0`)) {
        found.push({ pid: Number(entry), cmdline: readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ').slice(0, 200) })
      }
    } catch { /* 别人的进程或已退出 */ }
  }
  return found
}

/** 主人的 DSH home 里比标记新的文件（跳过不许碰的目录，不进去读）。同接缝小样 run.mjs。 */
function ownerHomeChanges(ownerDshHome, marker) {
  const prune = ['sessions', 'state', 'storages', 'profiles/web', '.credentials.yaml', 'forge/docs', 'forge/.git', 'forge/seams', 'forge-subscription/.git']
  const args = [ownerDshHome, '(']
  prune.forEach((p, i) => { if (i > 0) args.push('-o'); args.push('-path', join(ownerDshHome, p)) })
  args.push(')', '-prune', '-o', '-newer', marker, '-print')
  const result = spawnSync('find', args, { encoding: 'utf8' })
  return { changed: result.stdout.split('\n').filter(Boolean), stderr: result.stderr.trim() }
}

/** 去掉开发机布局与启动令牌，证据才能进要公开的仓库。 */
function makeScrub(pairs) {
  const sorted = [...pairs].filter(([from]) => from && from.length > 1).sort((a, b) => b[0].length - a[0].length)
  return (text) => {
    let out = String(text)
    for (const [from, to] of sorted) out = out.split(from).join(to)
    return out.replace(/token=[A-Za-z0-9._~%-]+/g, 'token=<redacted>')
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.experiments.length !== 1) throw new Error('一次只跑一个实验：node run.mjs <实验.mjs> --seams <目录> --copy-root <目录>')
  if (!opts.seams || !opts.copyRoot) throw new Error('要 --seams（或 E5_SEAMS_DIR）与 --copy-root（或 E5_COPY_ROOT）')
  if (!(opts.port >= PORTS.first && opts.port <= PORTS.last - 1)) throw new Error(`--port 必须在 ${PORTS.first}-${PORTS.last - 1}（下一个端口留给第二个 DSH 进程）`)
  const seams = resolve(opts.seams)
  const home = await import(pathToFileURL(join(seams, 'lib', 'home.mjs')).href)
  const { makeRunDir, createProfile, dshEnv, bwrapArgs, dshArgs, DSH_BIN, OWNER_HOME, OWNER_DSH_HOME, SCRATCH_ROOT, readJson } = home

  const bwrapCheck = spawnSync('bwrap', ['--dev-bind', '/', '/', '--unshare-net', '--unshare-pid', 'true'])
  if (bwrapCheck.status !== 0) throw new Error('bwrap 起不来（没有它就没有网络隔离，不跑）：' + String(bwrapCheck.stderr))

  // 1. 副本
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
  const copyRoot = resolve(opts.copyRoot)
  if (copyRoot.startsWith(OWNER_DSH_HOME)) throw new Error('--copy-root 不能在主人的 DSH home 里（沙箱看不见）')
  const copyDir = join(copyRoot, `dsh-side-${stamp}-${process.pid}`)
  mkdirSync(copyRoot, { recursive: true })
  cpSync(HERE, copyDir, { recursive: true, filter: (src) => !src.includes(`${HERE}/evidence`) })
  const spec = opts.experiments[0]
  const experiment = isAbsolute(spec) ? spec : join(copyDir, spec.endsWith('.mjs') ? spec : spec + '.mjs')
  if (!existsSync(experiment)) throw new Error('实验文件不存在：' + experiment)

  // 2. 运行目录、profile、环境、遮盖
  const label = basename(experiment).replace(/\.m?js$/, '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60)
  const layout = makeRunDir(label)
  const marker = join(layout.runDir, '.start-marker')
  closeSync(openSync(marker, 'w'))
  const startedAt = new Date(Date.now() - 2000)
  utimesSync(marker, startedAt, startedAt)

  const meta = (await import(pathToFileURL(experiment).href)).meta ?? {}
  const profileOptions = { patch: [...(meta.profile?.patch ?? [])], links: [...(meta.profile?.links ?? [])], ...(meta.profile?.bundles ? { bundles: meta.profile.bundles } : {}) }
  const profileDir = createProfile(layout.home, 'seams', profileOptions)

  const covers = []
  for (const rel of COVER_DIRS) {
    const p = join(OWNER_HOME, rel)
    if (existsSync(p) && statSync(p).isDirectory()) covers.push({ path: p, kind: 'tmpfs', args: ['--tmpfs', p] })
  }
  for (const rel of COVER_FILES) {
    const p = join(OWNER_HOME, rel)
    if (existsSync(p) && statSync(p).isFile()) covers.push({ path: p, kind: 'devnull', args: ['--ro-bind', '/dev/null', p] })
  }
  const env = dshEnv(layout, {
    ...Object.fromEntries(Object.entries(meta.env ?? {}).map(([k, v]) => [k, String(v)])),
    SEAMS_PROCESS_LABEL: 'main',
    SEAMS_RESULTS_DIR: layout.results,
    SEAMS_EXPERIMENTS: experiment,
    SEAMS_EXIT_WHEN_DONE: '1',
    E5_COVERED: JSON.stringify(covers.map((c) => ({ path: c.path, kind: c.kind }))),
    E5_SECOND_PORT: String(opts.port + 1),
  })
  const argv = [...bwrapArgs(layout), ...covers.flatMap((c) => c.args), '--', DSH_BIN, ...dshArgs('seams', opts.port)]
  writeFileSync(join(layout.runDir, 'command.json'), JSON.stringify({ cwd: layout.work, env, argv: ['bwrap', ...argv], runner: process.argv, copyDir, covers }, null, 2) + '\n')
  console.log(`运行目录：${layout.runDir}`)
  console.log(`副本：${copyDir}`)
  console.log(`遮盖：${covers.map((c) => `${c.path}（${c.kind}）`).join('，') || '（没有要盖的）'}`)
  console.log(`实验：${basename(experiment)}（端口 ${opts.port}，第二进程 ${opts.port + 1}，时限 ${opts.timeoutSec}s）`)

  // 3. 起 DSH，等 done.json
  const logFile = join(layout.logs, 'dsh.log')
  const out = openSync(logFile, 'a')
  const t0 = Date.now()
  const child = spawn('bwrap', argv, { env, stdio: ['ignore', out, out], detached: true })
  let exited = null
  const exitPromise = new Promise((res) => child.on('exit', (code, signal) => { exited = { code, signal, afterMs: Date.now() - t0 }; res(exited) }))
  const onSignal = () => { try { process.kill(-child.pid, 'SIGKILL') } catch { /* gone */ } process.exit(130) }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  const doneFile = join(layout.results, 'done.json')
  const deadline = t0 + opts.timeoutSec * 1000
  let stopReason = 'exited-by-itself'
  while (exited === null && !existsSync(doneFile) && Date.now() < deadline) await sleep(250)
  if (existsSync(doneFile) && exited === null) {
    await Promise.race([exitPromise, sleep(20_000)])
    if (exited === null) stopReason = 'sigterm-after-done'
  } else if (exited === null) stopReason = 'timeout'
  if (exited === null) {
    const dsh = descendants(child.pid).filter((p) => p.cmdline.some((a) => a.endsWith('/dsh')) && p.cmdline.includes('--profile'))
    for (const p of dsh) { try { process.kill(p.pid, 'SIGTERM') } catch { /* gone */ } }
    await Promise.race([exitPromise, sleep(15_000)])
    if (exited === null) {
      stopReason += '+sigkill'
      try { process.kill(-child.pid, 'SIGKILL') } catch { /* gone */ }
      await Promise.race([exitPromise, sleep(5_000)])
    }
  }
  await sleep(500)
  const leftovers = processesOfRun(layout.runDir)
  for (const p of leftovers) { try { process.kill(p.pid, 'SIGKILL') } catch { /* gone */ } }
  const leftoversAfterKill = leftovers.length > 0 ? (await sleep(500), processesOfRun(layout.runDir)) : []

  // 4. 结果
  const done = existsSync(doneFile) ? readJson(doneFile) : null
  const id = meta.id ?? label
  const resultFile = join(layout.results, id + '.json')
  const result = existsSync(resultFile) ? readJson(resultFile) : { id, verdict: 'not-run', reason: `DSH 没有跑完（${stopReason}），见 logs/dsh.log 与 results/plugin.log` }
  const owner = ownerHomeChanges(OWNER_DSH_HOME, marker)
  const summary = {
    runDir: layout.runDir,
    copyDir,
    command: `node run.mjs ${process.argv.slice(2).join(' ')}`,
    port: opts.port,
    durationMs: Date.now() - t0,
    stop: { reason: stopReason, exit: exited },
    preflight: done?.preflight ?? null,
    covers: covers.map((c) => ({ path: c.path, kind: c.kind })),
    leftoverProcesses: leftovers,
    leftoverProcessesAfterKill: leftoversAfterKill,
    ownerDshHome: owner,
    experiment: { id: result.id, verdict: result.verdict, reason: result.reason, checks: result.checks?.map((c) => `${c.ok ? 'ok  ' : 'FAIL'} ${c.name}`) ?? [], notes: result.notes ?? [], evidence: result.evidence ?? [] },
  }
  writeFileSync(join(layout.runDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')

  console.log('')
  console.log(`DSH 停止：${stopReason}，exit=${JSON.stringify(exited)}，用时 ${(summary.durationMs / 1000).toFixed(1)}s`)
  console.log(`残留进程：${leftovers.length === 0 ? '无' : JSON.stringify(leftovers)}${leftoversAfterKill.length > 0 ? '（杀后仍在：' + JSON.stringify(leftoversAfterKill) + '）' : ''}`)
  console.log(`主人的 DSH home 里比开跑时新的文件（跳过不许碰的目录）：${owner.changed.length === 0 ? '无' : owner.changed.join(', ')}`)
  console.log(`\n[${summary.experiment.verdict}] ${summary.experiment.id} — ${summary.experiment.reason}`)
  for (const c of summary.experiment.checks) console.log('   ' + c)
  for (const n of summary.experiment.notes) console.log('   note: ' + n)
  console.log(`\nsummary：${join(layout.runDir, 'summary.json')}`)

  // 5. 小证据：summary、实验结果、实验写的 evidence/*.json，去掉开发机布局与令牌
  if (opts.out) {
    const scrub = makeScrub([[layout.runDir, '<run>'], [copyDir, '<copy>'], [dirname(SCRATCH_ROOT), '<scratch>'], [OWNER_HOME, '<home>']])
    const target = join(resolve(opts.out), basename(layout.runDir))
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'summary.json'), scrub(JSON.stringify(summary, null, 2)) + '\n')
    if (existsSync(resultFile)) writeFileSync(join(target, `${id}.json`), scrub(readFileSync(resultFile, 'utf8')))
    const evDir = join(layout.results, id)
    if (existsSync(evDir)) {
      mkdirSync(join(target, id), { recursive: true })
      for (const f of readdirSync(evDir)) writeFileSync(join(target, id, f), scrub(readFileSync(join(evDir, f), 'utf8')))
    }
    console.log(`证据：${target}`)
  }
  const code = summary.experiment.verdict === 'holds' && leftoversAfterKill.length === 0 ? 0 : summary.experiment.verdict === 'not-run' ? 1 : 2
  process.exit(code)
}

main().catch((error) => {
  console.error('run.mjs 出错：', error?.stack ?? error)
  process.exit(1)
})
