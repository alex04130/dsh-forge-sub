// 第 31 行（方案 4.6；G33）：DSH 进程环境设 CLAUDE_AGENT_SDK_DISABLE_MCP_MANIFESTS=1（run.mjs --dsh-env），造一次以工具结果结尾的重建（C-resume）：
// 模型调 h1_gate，挂起中只换档位（第 10 行的做法），批了之后交结果那一步要重建，种子以工具结果结尾。
// 预期：describe() 告警；桥在 initializationResult() 上看到没有 parked，关掉这个原生、改走「种入到结果为止、再推续跑话」（重建原因以
// /c-resume-fallback 结尾，退路上的进程 stdin 第一条 user 是续跑话）；至多 1 个首请求不带 DSH 工具；这一步照常完成。
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { anyToolResult, queue } from '../lib/upstream.mjs'
import { clearCooldowns, config, endView, installGate, mainSpawns, openSession, prepare, product, servingView, spawnBrief, until, GATE_TOOL, ROUTE } from '../lib/inside.mjs'

export const meta = { id: 'r31-no-manifests', title: '第 31 行：不预送工具清单时 C-resume 的退路', timeoutMs: 300_000 }

const VAR = 'CLAUDE_AGENT_SDK_DISABLE_MCP_MANIFESTS'

/** @param {any} h */
export async function run(h) {
  h.check(`台子给 DSH 进程设了 ${VAR}=1`, config().extraDshEnv?.[VAR] === '1' && process.env[VAR] === '1', { extraDshEnv: config().extraDshEnv })
  await clearCooldowns(h)
  const p = await prepare(h)
  const prod = await product()
  const gate = installGate(h, () => ({ holdMs: 6_000, outcome: 'allowed-once' }))
  const gateName = NATIVE_PREFIX + prod.toNative(GATE_TOOL)
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => (anyToolResult(req.body) ? { text: 'H1 row 31 done after the rebuild.', label: 'end' } : { text: 'Asking for approval.', toolUse: { name: gateName, input: { note: 'r31' } }, label: 'gate' }),
    other: { text: 'H1 row 31 tool-less main request answered.', label: 'tool-less' },
  }))
  const describe = await p.f.describe()
  const warnings = (describe?.warnings ?? []).map((/** @type {any} */ w) => (typeof w === 'string' ? w : JSON.stringify(w)))
  const sessionId = await openSession(h, p.c.model)
  const agent = await h.agent(sessionId)
  const info = (await h.service('llm').listModels(ROUTE)).find((/** @type {any} */ m) => m.id === p.c.model)
  const efforts = (info?.reasoning?.efforts ?? []).map((/** @type {any} */ e) => e.id)
  const currentEffort = agent.model.current()?.reasoningEffort
  const otherEffort = efforts.find((/** @type {string} */ e) => e !== currentEffort) ?? (currentEffort === 'high' ? 'low' : 'high')
  const before = h.lastSeq(sessionId)
  await h.say(sessionId, 'H1 row 31: pass the gate.')
  await until(() => gate.log.length >= 1, { timeoutMs: 120_000, what: '问到审批' })
  const changedAt = p.now()
  await h.sleep(1_000)
  agent.model.select({ provider: ROUTE, model: p.c.model, reasoningEffort: otherEffort })
  const end = await h.waitTurnEnd(sessionId, { afterSeq: before, timeoutMs: 180_000 })
  await h.waitIdle(sessionId, { timeoutMs: 60_000 })
  const serving = (await servingView(h)).sessions.find((/** @type {any} */ s) => s.sessionId === sessionId) ?? null
  const spawns = mainSpawns(p.spawns())
  const after = spawns.filter((s) => s.t > changedAt)
  const cresume = after[0]
  const fallback = after[1]
  const messages = p.records().filter((r) => r.path?.startsWith('/v1/messages') && r.t > changedAt).map((r) => ({ seq: r.seq, t: r.t, reqClass: r.reqClass, toolCount: r.toolCount, outcome: r.outcome }))
  const withoutDshTools = messages.filter((m) => m.reqClass === 'main' && !(m.toolCount > 0))
  h.check(`describe() 告警说 DSH 进程环境里有 ${VAR}`, warnings.some((w) => w.includes(VAR)), { warnings })
  h.check('这一步照常完成', endView(end).kind === 'completed', endView(end))
  h.check('桥看到没有 parked：C-resume 的那个原生被关掉（进程退了），改走退路（重建原因以 /c-resume-fallback 结尾）', after.length === 2 && cresume?.exit !== null && cresume?.exit !== undefined
    && cresume.stdout.some((/** @type {any} */ f) => f.type === 'control_response' && (f.parked === null || f.parked?.dsh !== 'parked')) && String(serving?.lastRebuild ?? '').endsWith('/c-resume-fallback'),
  { after: after.map(spawnBrief), parked: cresume?.stdout.filter((/** @type {any} */ f) => f.type === 'control_response').map((/** @type {any} */ f) => f.parked) ?? null, lastRebuild: serving?.lastRebuild ?? null })
  h.check('退路：种入到结果为止，再推一条续跑话作 user', fallback !== undefined && fallback.stdin.filter((/** @type {any} */ f) => f.type === 'user').length === 1 && /Continue from where you left off/.test(fallback.stdin.find((/** @type {any} */ f) => f.type === 'user')?.text ?? ''),
    { users: fallback?.stdin.filter((/** @type {any} */ f) => f.type === 'user') ?? null })
  h.check('至多 1 个首请求不带 DSH 工具', withoutDshTools.length <= 1, { messages, withoutDshTools })
  h.evidence('spawns', p.spawns().map(spawnBrief))
  return { messages, lastRebuild: serving?.lastRebuild ?? null }
}
