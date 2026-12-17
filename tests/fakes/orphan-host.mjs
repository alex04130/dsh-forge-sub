// 孤儿防护的离线测试（tests/bridge-orphan-guard.test.mjs）用的「DSH」：一个 node 进程，用真的 bridge/orphan-guard.js 起看守进程，
// 起几个被看守的假进程（每个带一个孙进程，照 CLI 的样子 detached），测试从外面 SIGKILL 它或叫它体面收尾。不是测试文件本身，不起任何厂商的东西。
// 配置在环境变量 ORPHAN_HOST（JSON）：{ tracked: 登记的假进程数, untracked: 不登记的, execPath?: 起看守进程用的可执行文件（给个不存在的看起不来） ,
//   idle?: true 只起看守进程、不读标准输入、什么都不留，看它自己退不退 }。
// 标准输出一行一条 JSON：{ ready, host, targets: [{ pid, grandchild, tracked }], status, logs, resources }；之后按标准输入的命令做：
//   status                   回 { status }
//   spawn                    再起一个登记的假进程（起之前防护重起看守进程），回 { spawned: { pid, grandchild } , status }
//   shutdown <宽限> <慢退的序号>  叫那个假进程 300 ms 后自己退（留下孙进程），防护体面收尾（宽限毫秒），100 ms 后本进程退出
import { spawn } from 'node:child_process'
import { createOrphanGuard } from '../../bridge/orphan-guard.js'

/** 假进程：起一个孙进程（同一个进程组），报出两个 pid，一直活着；标准输入上 exit 是连孙进程一起退，slow 是 300 ms 后自己退、留下孙进程。 */
const TARGET = "const { spawn } = require('node:child_process'); " +
  "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', env: {} }); " +
  "process.stdout.write(JSON.stringify({ pid: process.pid, grandchild: g.pid }) + '\\n'); " +
  'setInterval(() => {}, 1000); ' +
  "process.stdin.on('data', (d) => { const s = String(d); if (s.includes('exit')) { g.kill('SIGKILL'); process.exit(0) } if (s.includes('slow')) setTimeout(() => process.exit(0), 300) }); " +
  "process.stdin.on('end', () => {})"

const cfg = JSON.parse(process.env.ORPHAN_HOST ?? '{}')
/** @type {string[]} */
const logs = []
const guard = createOrphanGuard({ ...(typeof cfg.execPath === 'string' ? { execPath: cfg.execPath } : {}), logger: { warn: (message) => { logs.push(message) } } })
/** @param {unknown} value */
const out = (value) => { process.stdout.write(JSON.stringify(value) + '\n') }

/** 起一个假进程（tracked 的照驱动的样子：起之前 beforeSpawn、detached、起来就 track），等它报出 pid。 @param {boolean} tracked */
function target(tracked) {
  if (tracked) guard.beforeSpawn()
  const child = spawn(process.execPath, ['-e', TARGET], { env: {}, stdio: ['pipe', 'pipe', 'ignore'], detached: guard.detached })
  if (tracked) guard.track(child)
  return new Promise((resolve) => {
    let buffer = ''
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk)
      if (buffer.includes('\n')) resolve({ ...JSON.parse(buffer.slice(0, buffer.indexOf('\n'))), tracked, child })
    })
  })
}

if (cfg.idle === true) {
  const before = process.getActiveResourcesInfo()
  guard.beforeSpawn()
  out({ ready: true, host: process.pid, status: guard.status(), before, after: process.getActiveResourcesInfo() })
} else {
  /** @type {any[]} */
  const targets = []
  for (let i = 0; i < (cfg.tracked ?? 0); i++) targets.push(await target(true))
  for (let i = 0; i < (cfg.untracked ?? 0); i++) targets.push(await target(false))
  const view = (/** @type {any} */ t) => ({ pid: t.pid, grandchild: t.grandchild, tracked: t.tracked })
  out({ ready: true, host: process.pid, targets: targets.map(view), status: guard.status(), logs })
  let buffer = ''
  process.stdin.on('data', async (chunk) => {
    buffer += String(chunk)
    for (let at = buffer.indexOf('\n'); at !== -1; at = buffer.indexOf('\n')) {
      const [cmd, ...rest] = buffer.slice(0, at).split(' ')
      buffer = buffer.slice(at + 1)
      if (cmd === 'status') out({ status: guard.status(), logs })
      else if (cmd === 'spawn') { const t = await target(true); targets.push(t); out({ spawned: view(t), status: guard.status() }) }
      else if (cmd === 'shutdown') {
        targets[Number(rest[1])]?.child.stdin.write('slow\n')
        guard.shutdown(Number(rest[0]))
        setTimeout(() => process.exit(0), 100)
      }
    }
  })
}
