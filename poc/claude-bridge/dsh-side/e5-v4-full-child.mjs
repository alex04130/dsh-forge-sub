// e5-v4-full-child：e5-v4 的「完全权限」一段在第二个 DSH 进程里跑的部分。这个进程以 DSH_PERMISSION_MODE=danger-full-access 起，
// 建的会话就是 danger-full-access（第 0 步 b5 看到过），bash 不进沙箱。探针同 v4-lib.mjs，结果写 v4-full.json。
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createProbeRoute } from './lib.mjs'
import { setupFixtures, runProbe } from './v4-lib.mjs'

export const meta = { id: 'e5-v4-full-child', item: 'E5/V4', title: 'E5 V4 完全权限段（第二进程）', timeoutMs: 120_000 }

export async function run(h) {
  const probe = createProbeRoute(h, { route: 'e5-probe' }).install()
  const fx = setupFixtures(h, 'full')
  const out = await runProbe(h, probe, fx, 'danger-full-access')
  writeFileSync(join(h.resultsDir, 'v4-full.json'), JSON.stringify(out, null, 2) + '\n')
  h.check('第二进程：探针跑完', out.parsed.uid !== null, out)
}
