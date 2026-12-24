// tools/dsh-contract/run.sh 在沙箱里起的父进程：每份安装另起一个 node 进程（同一个进程里换不了安装），收它报回的结果，判、汇总。
// 参数：check|record，然后是宿主机上的各个安装前缀（只用来写在输出里）；第 n 份安装在沙箱里是 /dsh/n。
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pairName, summarize } from './judge.mjs'

/** 一份安装最多跑这么久（正常几秒）。 */
const CHILD_TIMEOUT_MS = 180_000
const CHILD = fileURLToPath(new URL('./child.mjs', import.meta.url))
const [mode, ...prefixes] = process.argv.slice(2)

/** 装着的是哪一对，照两个包的 package.json 读；读不出是 null（子进程会报为什么载不进来）。 @param {string} root */
function installedPair(root) {
  const version = (/** @type {string} */ name) => JSON.parse(readFileSync(join(root, 'lib/node_modules/@deepseek-ai/dsh/node_modules', name, 'package.json'), 'utf8')).version
  try {
    return { dshPi: version('@deepseek-ai/dsh-llm-pi-ai'), piAi: version('@earendil-works/pi-ai') }
  } catch {
    return null
  }
}

/** 起一个子进程，等它退出并且报告的通道关了。 @param {string} root */
function runChild(root) {
  return new Promise((resolve) => {
    /** @type {any} */
    let report = null
    const child = spawn(process.execPath, [CHILD, mode, root], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
    const timer = setTimeout(() => child.kill('SIGKILL'), CHILD_TIMEOUT_MS)
    child.on('message', (message) => { report = message })
    child.on('error', (error) => { clearTimeout(timer); resolve({ report: null, code: null, signal: null, note: '子进程起不来：' + error.message }) })
    const exited = new Promise((done) => child.on('exit', (code, signal) => done({ code, signal })))
    const disconnected = new Promise((done) => child.on('disconnect', done))
    Promise.all([exited, disconnected]).then(([end]) => { clearTimeout(timer); resolve({ report, ...end }) })
  })
}

if (mode === 'record') {
  const { report, code, signal, note } = await runChild('/dsh/1')
  const ok = code === 0 && report?.recorded !== undefined
  if (ok) console.log('dsh-contract: 录好了 ' + pairName(report.recorded) + '，写在 ' + (process.env.SUB_SANDBOX_OUT ?? report.dir))
  else console.log('dsh-contract: 没录成（' + (report?.error ?? note ?? '子进程没报回，退出码 ' + code + '，信号 ' + signal) + '），什么也没写')
  process.exitCode = ok ? 0 : 1
} else {
  const table = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).forgeKimiTested ?? []
  const runs = []
  for (const [index, prefix] of prefixes.entries()) {
    const root = '/dsh/' + (index + 1)
    const pair = installedPair(root)
    console.log('── ' + prefix + '（' + (pair === null ? '读不出版本' : pairName(pair)) + '）')
    const { report, code, signal, note } = await runChild(root)
    runs.push({ prefix, pair, results: Array.isArray(report?.results) ? report.results : null, code, signal, ...(note === undefined ? {} : { note }) })
  }
  const summary = summarize(runs, table)
  for (const pair of summary.missing) console.log('没跑：' + pairName(pair) + '（没给安装）')
  console.log(summary.line)
  process.exitCode = summary.exitCode
}
