// 第 10 行（方案 4.6）：回合中途只换档位；开关 plan mode；挂起中在 forge-claude 里换模型。一个会话、四轮：
//   1 模型调 h1_gate（经 DSH 真审批服务问人，答复者挂 8 秒再批），挂起中只换档位（同一模型，另一个 reasoningEffort）→ 交结果那一步重建；
//   2 回合之间打开 plan mode（DSH 的 planMode.set）→ 下一轮的请求头部变了 → 重建；
//   3 回合之间关上 plan mode → 同上；
//   4 模型调 h1_gate，挂起中在 forge-claude 里换模型（claude-sonnet-5-5 → claude-sonnet-4-6）→ 重建。
// 真 DSH 上看到（H1b）：回合中途 planMode.set 回 'queued'，下一轮才生效，所以 2、3 放在回合之间做（方案写的是「开关 plan mode」，没说回合中途）。
// 又看到：DSH 0.2.3 的 plan mode 打开时把 exit_plan_mode 加进工具表（之后整个会话都留着），system 不变、说明与状态都放在追加的消息里；
// 关上时工具表、system 都不变，只多一条消息（plan-mode 包的说明：「the exit tool … stays admitted for the rest of the Session, so leaving plan
// mode changes only the guidance section」）。所以关上 plan mode 头部不变，桥照规矩接着用原来的原生、不重建（真 DSH 的行为为准）。
// 预期：第 1、2、4 轮重建（这个会话新起一个 CLI 进程），原因写对：此刻表的 lastRebuild 以「head:<项>」开头，<项> 是这一次 DSH 的请求与上一次相比
// 照 system、tools、model、effort 的次序第一项变了的（台子自己从 DSH 的原始请求比出来，不用产品的函数）；第 3 轮 DSH 的头部没变、不新起进程，
// 关上的消息照样到了线上；每一轮照常答完。
// 只算这个会话自己的请求与进程：同一个 DSH 里前面的行留下的会话会接着起回合（子代理答完后父会话再起一轮）。
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { anyToolResult, queue, userTexts } from '../lib/upstream.mjs'
import { clearCooldowns, endView, installGate, openSession, prepare, product, servingView, spawnBrief, until, GATE_TOOL, ROUTE } from '../lib/inside.mjs'

export const meta = { id: 'r10-head-changes', title: '第 10 行：回合中途换档位、开关 plan mode、挂起中换模型', timeoutMs: 420_000 }

const TAG = 'H1 row 10 turn'
const HOLD_MS = 8_000
const OTHER_MODEL = 'claude-sonnet-4-6'

/** DSH 一次请求的头部各项（原始值的 JSON：开头连续的 system 消息、工具表、模型、档位）。 @param {any} r */
function rawHead(r) {
  let n = 0
  while (n < r.messages.length && r.messages[n]?.role === 'system') n++
  return { system: JSON.stringify(r.messages.slice(0, n).map((/** @type {any} */ m) => m.content)), tools: JSON.stringify(r.tools), model: r.model, effort: r.reasoningEffort ?? null }
}

/** 两次请求的头部第一项不同的（照 system、tools、model、effort 的次序），没有不同给 null。 @param {any} a @param {any} b */
function firstHeadChange(a, b) {
  const x = rawHead(a)
  const y = rawHead(b)
  return /** @type {const} */ (['system', 'tools', 'model', 'effort']).find((k) => x[k] !== y[k]) ?? null
}

/** @param {any} h */
export async function run(h) {
  await clearCooldowns(h)
  const p = await prepare(h)
  const prod = await product()
  const gate = installGate(h, () => ({ holdMs: HOLD_MS, outcome: 'allowed-once' }))
  const gateName = NATIVE_PREFIX + prod.toNative(GATE_TOOL)
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => {
      const texts = userTexts(req.body)
      if (!texts.includes(TAG)) return { text: 'H1 row 10: not this row.', label: 'foreign' }
      const turn = Number(/H1 row 10 turn (\d)/.exec([...texts.matchAll(/H1 row 10 turn \d/g)].at(-1)?.[0] ?? '')?.[1] ?? 0)
      // 第 1、4 轮的第一步调闸门；这一轮的话之后已有工具结果（交结果那一步，含 C-resume 时跟在结果后面的续跑话）、第 2、3 轮都收尾
      const wire = JSON.stringify(req.body.messages)
      const resultAfterPrompt = anyToolResult(req.body) && wire.lastIndexOf('"tool_result"') > wire.lastIndexOf(`${TAG} ${turn}`)
      return turn === 2 || turn === 3 || resultAfterPrompt
        ? { text: `H1 row 10 turn ${turn} done.`, label: 'end-' + turn }
        : { text: 'Asking for approval.', toolUse: { name: gateName, input: { note: 'r10' } }, label: 'gate-' + turn }
    },
  }))
  const sessionId = await openSession(h, p.c.model)
  const agent = await h.agent(sessionId)
  const current = agent.model.current()
  const info = (await h.service('llm').listModels(ROUTE)).find((/** @type {any} */ m) => m.id === p.c.model)
  const efforts = (info?.reasoning?.efforts ?? []).map((/** @type {any} */ e) => e.id)
  // 沙箱里目录没有档位（假上游不答模型目录）：照 Claude Code 认的档位名挑一个和现在不同的
  const otherEffort = efforts.find((/** @type {string} */ e) => e !== current?.reasoningEffort) ?? (current?.reasoningEffort === 'high' ? 'low' : 'high')
  // web-app 把 plan mode 交给预设：服务在会话预设的作用域里（同压缩，agentPresets.serviceFor）
  const planMode = () => h.service('agentPresets').serviceFor(agent, 'planMode')
  const changes = [
    { turn: 1, name: '回合中途只换档位', when: 'suspended', act: () => agent.model.select({ provider: ROUTE, model: p.c.model, reasoningEffort: otherEffort }) },
    { turn: 2, name: '回合之间打开 plan mode', when: 'between', act: () => planMode().set(agent, true) },
    { turn: 3, name: '回合之间关上 plan mode', when: 'between', act: () => planMode().set(agent, false), sameHead: true },
    { turn: 4, name: '挂起中换模型', when: 'suspended', act: () => agent.model.select({ provider: ROUTE, model: OTHER_MODEL }) },
  ]
  const results = []
  for (const change of changes) {
    const spawnsBefore = p.own(TAG).spawns.length
    const dshBefore = p.requests().filter((r) => r.sessionId === sessionId).length
    const gatesBefore = gate.log.length
    /** @type {unknown} */
    let acted = null
    const call = () => { try { return change.act() ?? 'ok' } catch (error) { return { error: String(/** @type {any} */ (error)?.message ?? error) } } }
    if (change.when === 'between') acted = call()
    const before = h.lastSeq(sessionId)
    await h.say(sessionId, `${TAG} ${change.turn}: ${change.when === 'suspended' ? 'pass the gate' : 'answer'} (${change.name}).`)
    if (change.when === 'suspended') {
      await until(() => gate.log.length > gatesBefore, { timeoutMs: 120_000, what: `第 ${change.turn} 轮问到审批` })
      await h.sleep(1_000)
      acted = call()
    }
    const end = await h.waitTurnEnd(sessionId, { afterSeq: before, timeoutMs: 180_000 })
    await h.waitIdle(sessionId, { timeoutMs: 60_000 })
    const serving = (await servingView(h)).sessions.find((/** @type {any} */ s) => s.sessionId === sessionId) ?? null
    const newSpawns = p.own(TAG).spawns.slice(spawnsBefore)
    const dsh = p.requests().filter((r) => r.sessionId === sessionId)
    // 头部变了的那一次：这一轮里第一次与上一次请求相比头部有一项不同的
    const changed = dsh.slice(Math.max(1, dshBefore)).map((r, i) => ({ n: r.n, key: firstHeadChange(dsh[Math.max(1, dshBefore) + i - 1], r) })).find((x) => x.key !== null) ?? null
    const r = { turn: change.turn, change: change.name, acted, end: endView(end), lastRebuild: serving?.lastRebuild ?? null, servingModel: serving?.model ?? null, newSpawns: newSpawns.map(spawnBrief), headChange: changed }
    results.push(r)
    if (change.sameHead === true) {
      // 关上 plan mode：DSH 的头部不变 → 接着用原来的原生；关上的那条消息（DSH 的 plan:status 段）到了这一轮的线上
      const turnMains = p.own(`${TAG} ${change.turn}`).mains
      const offOnWire = turnMains.some((m) => JSON.stringify(p.body(m)).includes('Plan mode is inactive'))
      h.check(`第 ${change.turn} 轮（${change.name}）：照常答完，DSH 的头部没变（${changed?.key ?? '没有变'}），这个会话不新起进程，「Plan mode is inactive」到了线上`,
        r.end.kind === 'completed' && newSpawns.length === 0 && changed === null && turnMains.length >= 1 && offOnWire, { ...r, newSpawns: newSpawns.length, turnMains: turnMains.length, offOnWire })
      continue
    }
    // 第 1 轮另有起会话的那个进程
    const want = change.turn === 1 ? 2 : 1
    h.check(`第 ${change.turn} 轮（${change.name}）：照常答完，这个会话新起 ${want} 个进程（重建一次），原因是头部第一项变了的那一项（${changed?.key ?? '没有变'}）`,
      r.end.kind === 'completed' && newSpawns.length === want && changed !== null && typeof r.lastRebuild === 'string' && r.lastRebuild.startsWith('head:' + changed.key),
      { ...r, newSpawns: newSpawns.length })
  }
  h.check('第 1 轮变的是档位、第 2 轮变的是工具表、第 4 轮变的是模型（台子比出来的头部变化与这一轮做的事对得上）', results[0]?.headChange?.key === 'effort' && results[1]?.headChange?.key === 'tools' && results[3]?.headChange?.key === 'model', results.map((r) => r.headChange))
  h.check('最后此刻表上的模型是换过去的那个', results.at(-1)?.servingModel === OTHER_MODEL, results.at(-1))
  const wire = p.own(TAG).mains.map((r) => { const b = p.body(r); return { seq: r.seq, model: b?.model ?? null, effort: b?.output_config?.effort ?? null, thinking: b?.thinking?.type ?? null, toolCount: r.toolCount } })
  h.evidence('results', results)
  h.evidence('wire', wire)
  h.evidence('observations', { catalogEfforts: efforts, startEffort: current?.reasoningEffort ?? null, otherEffort, planModeActed: results.slice(1, 3).map((r) => r.acted) })
  return { results: results.map((r) => ({ turn: r.turn, lastRebuild: r.lastRebuild, headChange: r.headChange?.key ?? null })) }
}
