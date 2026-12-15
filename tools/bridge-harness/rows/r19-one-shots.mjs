// 第 19 行（方案 4.6；MB §2.6）：标题、压缩摘要各起一个临时进程，不碰长驻会话。run.mjs 带 --title-llm 起（留着会话标题的模型请求）。
// 一个会话答完第一轮（长驻原生闲着）；DSH 第一次主请求时同时发 purpose:'session-title' 的请求；之后经 DSH 的压缩服务 compactNow 要一次摘要。
// 预期：标题、摘要各起一个一次性的 Claude Code 进程（上游各一个不带工具的请求），用完就退；长驻原生还是那一个进程、没退，stdin 上没有多出 user，
// 这两次都没有经过它。顺带记：一次性的请求体大小（问题：接近窗口时一次性调用被截还是被拒，这一行只量这次的大小）。
import { queue } from '../lib/upstream.mjs'
import { clearCooldowns, config, endView, mainSpawns, openSession, prepare, sayAndWait, spawnBrief, until } from '../lib/inside.mjs'

export const meta = { id: 'r19-one-shots', title: '第 19 行：标题、压缩摘要各起一个临时进程', timeoutMs: 240_000 }

/** 一次性进程：system/init 里没有工具（MB §2.6 tools []）。长驻的有 DSH 的工具。 @param {any} s */
const isOneShot = (s) => s.stdout.some((/** @type {any} */ f) => f.type === 'system' && f.subtype === 'init' && f.tools === 0)

/** @param {any} h */
export async function run(h) {
  h.check('台子照 --title-llm 起的（会话标题的模型请求开着）', config().titleLlm === true, { titleLlm: config().titleLlm })
  await clearCooldowns(h)
  const p = await prepare(h)
  p.up.script(queue([{ text: 'H1 row 19 turn one.', label: 'turn-1' }], { other: { text: 'H1 row 19 one-shot answer.', label: 'one-shot' } }))
  const sessionId = await openSession(h, p.c.model)
  const t1 = await sayAndWait(h, sessionId, 'H1 row 19: say something short.')
  // 标题请求与第一轮同时发：等它的一次性进程退出
  await until(() => p.spawns().filter(isOneShot).length >= 1 && p.spawns().filter(isOneShot).every((s) => s.exit !== null), { timeoutMs: 60_000, what: '标题的一次性进程起来并退出' }).catch(() => null)
  const resident = mainSpawns(p.spawns()).filter((s) => !isOneShot(s))
  const residentStdinBefore = resident[0]?.stdin.length ?? null
  const titleShots = p.spawns().filter(isOneShot)
  const titleReq = p.requests().filter((r) => r.purpose === 'session-title')

  // 压缩摘要
  const agent = await h.agent(sessionId)
  let compactError = null
  const compactAt = p.now()
  try { await h.service('agentPresets').serviceFor(agent, 'compaction').compactNow(agent, AbortSignal.timeout(90_000)) } catch (error) { compactError = String(/** @type {any} */ (error)?.message ?? error).slice(0, 300) }
  await until(() => p.spawns().filter((s) => isOneShot(s) && s.t >= compactAt).every((s) => s.exit !== null) && p.spawns().some((s) => isOneShot(s) && s.t >= compactAt), { timeoutMs: 60_000, what: '摘要的一次性进程起来并退出' }).catch(() => null)
  const summaryShots = p.spawns().filter((s) => isOneShot(s) && s.t >= compactAt)
  const summaryReq = p.requests().filter((r) => r.purpose === 'compaction')
  const oneShotRecords = p.records().filter((r) => r.path?.startsWith('/v1/messages') && r.toolCount === 0).map((r) => ({ seq: r.seq, t: r.t, account: r.account, bodyBytes: r.bodyBytes, outcome: r.outcome, stream: r.stream }))
  const residentAfter = mainSpawns(p.spawns()).filter((s) => !isOneShot(s))
  const summaryEvents = h.events(sessionId).filter((/** @type {any} */ e) => e.type === 'compaction/summary').length

  h.check('第一轮照常答完', endView(t1.end).kind === 'completed', endView(t1.end))
  h.check('标题：DSH 发了 purpose session-title 的请求，起了一个一次性进程，用完退了', titleReq.length >= 1 && titleShots.length === 1 && titleShots[0].exit !== null, { titleReq: titleReq.length, shots: titleShots.map(spawnBrief) })
  h.check('压缩摘要：DSH 发了 purpose compaction 的请求，起了一个一次性进程，用完退了；DSH 记下了摘要', compactError === null && summaryReq.length >= 1 && summaryShots.length === 1 && summaryShots[0].exit !== null && summaryEvents >= 1,
    { compactError, summaryReq: summaryReq.length, shots: summaryShots.map(spawnBrief), summaryEvents })
  h.check('上游：两个一次性请求（不带工具），主循环请求只有第一轮那一个', oneShotRecords.length === 2 && p.mains().length === 1, { oneShotRecords, mains: p.mains().length })
  h.check('不碰长驻会话：长驻原生一直是同一个进程、没退，两次一次性调用期间 stdin 上没有多出东西', resident.length === 1 && residentAfter.length === 1 && residentAfter[0].exit === null && residentAfter[0].stdin.length === residentStdinBefore,
    { resident: residentAfter.map(spawnBrief), stdinBefore: residentStdinBefore })
  h.evidence('observations', { oneShotRecords, titleRequestPurposes: titleReq.map((r) => r.purpose), summaryRequestMessages: summaryReq.map((r) => r.messages.length) })
  h.evidence('spawns', p.spawns().map(spawnBrief))
  return { oneShotRecords }
}
