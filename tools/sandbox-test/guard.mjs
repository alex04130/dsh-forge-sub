import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { appendFileSync } from 'node:fs'
let busy = false
const log = (api, cmd, args) => { try { appendFileSync(process.env.GUARD_LOG, JSON.stringify({ pid: process.pid, api, cmd, args: (args||[]).slice(0,6).map(String) }) + '\n') } catch {} }
for (const api of ['spawn','spawnSync','execFile','execFileSync','fork','exec','execSync']) {
  const orig = cp[api]
  cp[api] = function (...a) {
    const first = busy
    if (!first) { busy = true; const shell = api==='exec'||api==='execSync'; log(api, a[0], shell?[]:(Array.isArray(a[1])?a[1]:[])) }
    try { return orig.apply(this, a) } finally { if (!first) busy = false }
  }
}
syncBuiltinESMExports()
