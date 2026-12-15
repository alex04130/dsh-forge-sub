// H2 第二部分（claude-bridge 方案 4.6 的 H2）：在 H1a 的台子上用真二进制（2.1.332）对假上游浸泡 200 次请求，看进程数与残留。
// 10 个会话（standard 预设、forge-claude）并发，各发 20 次请求：12 轮一句话的（各 1 次），4 轮带工具的（模型调登记的 h2_echo、交结果、
// 一句话收尾，各 2 次）。10 个会话超过软上限 8，闲着的会被挤掉、下一轮重建（真起新的 CLI），所以进程会进进出出。
// 每 250 ms（与每轮答完时）数一次沙箱里的 Claude Code 进程（主路径的与全部的）与它们的 RSS 合计；每个主路径进程记「起进程 → 它的第一个 Messages 请求」
// （E2 看到 8 个并发时 0.30–1.11 s，作基线对照）。
// 收尾：静下来之后重载插件（closeAll('reload') 那一条路），看 CLI 进程都退、forge-bridge- 目录里的会话文件都删；DSH 退出后 run.mjs 再查一遍残留。
// 预期：200 次都照剧本答完，DSH 交给桥恰好 200 次；进程数从不超过硬上限 16；重载后 0 个 CLI 进程、0 个会话文件。
import { readFileSync } from 'node:fs'
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { endsWithToolResult, queue } from '../lib/upstream.mjs'
import { adapterTap, bridgeDirs, claudeProcesses, clearCooldowns, config, mainSpawns, openSession, prepare, product, reloadModule, sayAndWait, spawnBrief, until } from '../lib/inside.mjs'

export const meta = { id: 'h2-soak', title: 'H2：真二进制对假上游浸泡 200 次请求', timeoutMs: 1_500_000 }

const TOOL = 'h2_echo'
const HARD_CAP = 16

/** 一条 user 消息里的文字（不算工具结果）。 @param {any} m */
const textOfUser = (m) => (typeof m?.content === 'string' ? m.content : (m?.content ?? []).filter((/** @type {any} */ b) => b?.type === 'text').map((/** @type {any} */ b) => String(b.text)).join('\n'))
/** 一条 user 消息里有没有工具结果。 @param {any} m */
const hasResult = (m) => Array.isArray(m?.content) && m.content.some((/** @type {any} */ b) => b?.type === 'tool_result')

/**
 * 这一次该答什么：找最后一条带暗号（H2 soak s<k> t<n>）的 user 消息；它之后已经有工具结果（交结果的那一步，或重建时 C-resume 在结果后面另加的
 * 续跑话）就收尾，否则看暗号那一轮带不带工具。
 * @param {any} body @returns {{ tag: string, step: 'tool-done' | 'tool-call' | 'plain' }}
 */
function stepOf(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  let at = -1
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === 'user' && /H2 soak s\d+ t\d+/.test(textOfUser(messages[i]))) { at = i; break }
  if (at < 0) return { tag: 'unknown', step: endsWithToolResult(body) ? 'tool-done' : 'plain' }
  const text = textOfUser(messages[at])
  const tag = /** @type {RegExpExecArray} */ (/H2 soak (s\d+ t\d+)/.exec(text))[1]
  if (messages.slice(at).some((/** @type {any} */ m) => m?.role === 'user' && hasResult(m))) return { tag, step: 'tool-done' }
  return { tag, step: text.includes('[tool]') ? 'tool-call' : 'plain' }
}

/** 一个进程的 RSS（KB），读不到是 null。 @param {number} pid */
function rssKb(pid) {
  try {
    const m = /VmRSS:\s+(\d+)\s+kB/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))
    return m === null ? null : Number(m[1])
  } catch { return null }
}

/** @param {any} h */
export async function run(h) {
  const rowConfig = config().rowConfig ?? {}
  const SESSIONS = Number(rowConfig.sessions ?? 10)
  const PLAIN = Number(rowConfig.plain ?? 12)
  const TOOLED = Number(rowConfig.tooled ?? 4)
  const expected = SESSIONS * (PLAIN + 2 * TOOLED)
  await clearCooldowns(h)
  const p = await prepare(h)
  const prod = await product()
  const native = NATIVE_PREFIX + prod.toNative(TOOL)
  /** @type {number} */
  let echoes = 0
  h.registerTool({
    name: TOOL,
    description: 'H2 soak: echoes the given text.',
    parameters: { type: 'object', properties: { text: { type: 'string', description: 'text to echo' } }, required: ['text'], additionalProperties: false },
    execute: async (/** @type {any} */ args) => { echoes += 1; return 'echo: ' + String(args.text) },
  })
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => {
      const { tag, step } = stepOf(req.body)
      if (step === 'tool-done') return { text: 'H2 soak tool turn done.', label: 'tool-done' }
      if (step === 'tool-call') return { text: 'Echoing.', toolUse: { name: native, input: { text: tag } }, label: 'tool-call' }
      return { text: `H2 soak answer ${tag}.`, label: 'plain' }
    },
  }))

  /** @type {Array<{ t: number, all: number, main: number, rssMb: number | null }>} */
  const samples = []
  const sample = () => {
    const procs = claudeProcesses()
    const rss = procs.map((x) => rssKb(x.pid))
    samples.push({ t: p.now(), all: procs.length, main: procs.filter((x) => typeof x.projectDir === 'string' && x.projectDir.startsWith('forge-bridge-')).length, rssMb: rss.some((x) => x === null) ? null : Math.round(rss.reduce((a, b) => a + /** @type {number} */ (b), 0) / 1024) })
  }
  sample()
  const timer = setInterval(sample, 250)
  const t0 = p.now()
  /** @type {any[]} */
  const turns = []
  try {
    const ids = []
    for (let s = 0; s < SESSIONS; s++) ids.push(await openSession(h, p.c.model))
    await Promise.all(ids.map(async (sid, s) => {
      // 一句话的与带工具的交错：每 3 轮里第 3 轮带工具，带工具的轮数用完后都是一句话的
      let plain = 0
      let tooled = 0
      for (let t = 0; plain < PLAIN || tooled < TOOLED; t++) {
        const withTool = tooled < TOOLED && (t % 3 === 2 || plain >= PLAIN)
        const tag = `s${s} t${t}`
        const at = p.now()
        const r = await sayAndWait(h, sid, `H2 soak ${tag}${withTool ? ' [tool]' : ''}: answer briefly.`, { timeoutMs: 240_000 }).catch((/** @type {any} */ e) => ({ error: String(e?.message ?? e) }))
        const want = withTool ? 'H2 soak tool turn done.' : `H2 soak answer ${tag}.`
        const ok = !('error' in r) && r.reason?.kind === 'completed' && r.text.includes(want)
        turns.push({ s, t, withTool, ok, ms: p.now() - at, reason: 'error' in r ? r.error.slice(0, 160) : r.reason?.kind ?? null, code: 'error' in r ? null : r.reason?.error?.code ?? r.reason?.failure?.code ?? null })
        if (withTool) tooled += 1
        else plain += 1
        sample()
      }
    }))
    const ownIds = new Set(ids)
    const requests = adapterTap(h).requests.filter((/** @type {any} */ r) => ownIds.has(r.sessionId))
    const requestEnds = requests.map((/** @type {any} */ r) => r.end?.kind ?? null)
    const mains = p.mains()
    const spawns = p.spawns()
    const mainProcs = mainSpawns(spawns)
    // 起进程 → 这个进程的第一个 Messages 请求（按 CLI 会话 id 认）
    const firstRequestMs = mainProcs.map((x) => {
      const id = x.stdout.find((/** @type {any} */ f) => f.type === 'system' && f.subtype === 'init')?.sessionId ?? null
      const first = id === null ? undefined : mains.find((/** @type {any} */ r) => r.sessionHeader === id && r.t >= x.t)
      return first === undefined ? null : first.t - x.t
    }).filter((/** @type {number | null} */ x) => x !== null).sort((/** @type {number} */ a, /** @type {number} */ b) => a - b)
    const soakMs = p.now() - t0
    clearInterval(timer)
    sample()
    const exits = mainProcs.filter((x) => x.exit !== null).length
    const beforeReload = { claude: claudeProcesses().length, dirs: bridgeDirs() }
    // 收尾：重载插件（closeAll('reload')），CLI 都该退、会话文件都该删
    const reloadAt = p.now()
    await reloadModule(h, { idleMs: (config().bridgeConfig?.idleMs ?? 600_000) + 1_000 })
    const gone = await until(() => claudeProcesses().length === 0, { timeoutMs: 30_000, intervalMs: 100, what: 'CLI 进程都退' }).then(() => p.now() - reloadAt, () => null)
    const filesGone = await until(() => bridgeDirs().every((d) => d.files === 0), { timeoutMs: 15_000, intervalMs: 100, what: '会话文件都删' }).then(() => p.now() - reloadAt, () => null)
    const after = { claude: claudeProcesses().length, dirs: bridgeDirs() }
    const perSession = ids.map((sid) => p.requests().filter((/** @type {any} */ r) => r.sessionId === sid).length)
    const maxMain = Math.max(...samples.map((x) => x.main))
    const maxAll = Math.max(...samples.map((x) => x.all))
    const rssValues = samples.map((x) => x.rssMb).filter((x) => x !== null)
    const pct = (/** @type {number[]} */ a, /** @type {number} */ q) => (a.length === 0 ? null : a[Math.min(a.length - 1, Math.ceil(q * a.length) - 1)])
    const obs = {
      sessions: SESSIONS, expected, turns: turns.length, turnsOk: turns.filter((x) => x.ok).length, bad: turns.filter((x) => !x.ok).slice(0, 10),
      requests: requests.length, perSession, requestEnds: Object.fromEntries([...new Set(requestEnds)].map((k) => [String(k), requestEnds.filter((x) => x === k).length])),
      upstreamMains: mains.length, echoes, soakMs, turnMs: { p50: pct(turns.map((x) => x.ms).sort((a, b) => a - b), 0.5), max: Math.max(...turns.map((x) => x.ms)) },
      processes: { maxMain, maxAll, hardCap: HARD_CAP, samples: samples.length, maxRssMb: rssValues.length === 0 ? null : Math.max(.../** @type {number[]} */ (rssValues)) },
      spawns: { main: mainProcs.length, all: spawns.length, exitedBeforeReload: exits, rebuilds: mainProcs.length - SESSIONS, argvWithToken: spawns.filter((x) => x.argvHasToken.length > 0).length, anthropicEnv: spawns.filter((x) => x.anthropicEnv.length > 0).length },
      firstRequestMs: { n: firstRequestMs.length, min: firstRequestMs[0] ?? null, p50: pct(firstRequestMs, 0.5), max: firstRequestMs.at(-1) ?? null, baselineE2: '0.30–1.11 s（8 个并发）' },
      beforeReload, after, goneAfterReloadMs: gone, filesGoneAfterReloadMs: filesGone,
    }
    h.evidence('soak', obs)
    h.evidence('spawns', mainProcs.map(spawnBrief))
    h.evidence('process-samples', samples.filter((_, i) => i % 4 === 0))
    h.check(`${expected} 次请求：${SESSIONS} 个会话的 ${turns.length} 轮都照剧本答完`, turns.length === SESSIONS * (PLAIN + TOOLED) && turns.every((x) => x.ok), { turnsOk: obs.turnsOk, bad: obs.bad })
    h.check(`DSH 交给桥恰好 ${expected} 次（每个会话 ${PLAIN + 2 * TOOLED} 次），都以 done 结束`, requests.length === expected && perSession.every((x) => x === PLAIN + 2 * TOOLED) && requestEnds.every((x) => x === 'done'), { requests: requests.length, perSession, requestEnds: obs.requestEnds })
    h.check(`进程数从不超过硬上限 ${HARD_CAP}（每 250 ms 数一次沙箱里的 Claude Code 进程）`, maxAll <= HARD_CAP, obs.processes)
    h.check('令牌不进命令行、子进程环境里没有 ANTHROPIC_*', obs.spawns.argvWithToken === 0 && obs.spawns.anthropicEnv === 0, obs.spawns)
    h.check('重载（closeAll）之后没有残留：CLI 进程都退了、forge-bridge- 目录里没有会话文件', gone !== null && filesGone !== null && after.claude === 0, { beforeReload, after, goneAfterReloadMs: gone, filesGoneAfterReloadMs: filesGone })
    return { requests: requests.length, maxAll }
  } finally {
    clearInterval(timer)
  }
}
