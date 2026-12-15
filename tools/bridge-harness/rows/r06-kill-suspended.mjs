// 第 6 行（方案 4.6）：挂起中杀 DSH、冷启动、发消息。
// 同一个沙箱、同一个测试 home 上另起一个 DSH（甲，h.startProcess）：会话在 forge-claude 上，模型调 h1_gate，审批一直挂着（挂起）。
// SIGKILL 甲（模拟崩溃），看甲起的 CLI 进程多久退出（E1 在台子上看到宿主被 SIGKILL 后 20–32 s）。再另起一个 DSH（乙）：从落盘日志恢复这个会话，
// 说一句新话。
// 预期：乙那边重建（状态 none，原因 no-session）；DSH 交来的请求尾部是「…助手调用、错误收尾的工具结果、新的一句」（事实表 §5），线上逐项对得上；
// 线上比 DSH 多一条 CLI 加的 NRR（助手行「No response requested.」）。记下被杀实例的 CLI 子进程多久退出（方案只要记下，不是成立的条件）。
// H1b 在 2.1.332 上看到：挂在审批上时宿主被 SIGKILL，CLI 不退，而是把这次调用当成被拒（工具结果「Tool permission request failed: AbortError:
// Stream closed」）接着发下一个 Messages 请求——这个孤儿自己往下跑整个回合。假上游若一直回调用，它就一直跑（第一次跑时 300 s 里发了上千个请求、
// 转写涨到几十 MB）。所以被杀之后，假上游对这个会话改回一句话收尾（像模型看到工具失败后停手），记下孤儿在被杀之后发了几个请求、多久退出。
// 等到 ORPHAN_WAIT_MS 为止；没退的记下进程状态；运行收尾时沙箱的 PID 命名空间整个收掉。
import { readFileSync, readlinkSync } from 'node:fs'
import { NATIVE_PREFIX } from '../lib/pure.mjs'
import { queue, userTexts } from '../lib/upstream.mjs'
import { alive, childProfile, clearCooldowns, compareStep, prepare, product, startChild, until, waitChildState, GATE_TOOL } from '../lib/inside.mjs'

export const meta = { id: 'r06-kill-suspended', title: '第 6 行：挂起中杀 DSH、冷启动、发消息', timeoutMs: 660_000 }

const TAG = { before: 'H1 row 6 before the kill', after: 'H1 row 6 after the restart' }
const NRR = 'No response requested.'
/** 被杀实例的 CLI 最多等这么久再记（E1：20–32 s；H1b 看到 90 s、300 s 内都没退）。 */
const ORPHAN_WAIT_MS = 300_000

/** 一个还活着的进程的状态（/proc 的 State、父进程号、fd 0 指向什么的种类）。 @param {number} pid */
function orphanState(pid) {
  const out = { state: /** @type {string | null} */ (null), ppid: /** @type {number | null} */ (null), stdin: /** @type {string | null} */ (null) }
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8')
    out.state = /^State:\s*(.+)$/m.exec(status)?.[1] ?? null
    out.ppid = Number(/^PPid:\s*(\d+)$/m.exec(status)?.[1] ?? NaN)
  } catch { /* 刚退 */ }
  try { out.stdin = readlinkSync(`/proc/${pid}/fd/0`).replace(/\[\d+\]$/, '') } catch { /* 读不到 */ }
  return out
}

/** @param {any} h */
export async function run(h) {
  await clearCooldowns(h)
  const p = await prepare(h)
  const prod = await product()
  const gateName = NATIVE_PREFIX + prod.toNative(GATE_TOOL)
  let killedFlag = false
  /** @type {Array<{ t: number, lastIsError: boolean }>} */
  const orphanAsks = []
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => {
      const texts = userTexts(req.body)
      if (texts.includes(TAG.after)) return { text: 'H1 row 6 answered after the restart.', label: 'after-restart' }
      if (texts.includes(TAG.before) && killedFlag) {
        // 被杀实例的孤儿 CLI 自己发的：它把挂着的调用当成失败，接着问模型
        const last = req.body?.messages?.filter((/** @type {any} */ m) => m.role === 'user').at(-1)
        orphanAsks.push({ t: p.now(), lastIsError: JSON.stringify(last ?? '').includes('"is_error":true') })
        return { text: 'H1 row 6: the tool failed, stopping here.', label: 'orphan-end' }
      }
      if (texts.includes(TAG.before)) return { text: 'Asking for approval.', toolUse: { name: gateName, input: { note: 'r6' } }, label: 'gate' }
      return { text: 'H1 row 6: not this row.', label: 'foreign' }
    },
  }))
  childProfile(h, 'h1r6')
  // 甲：挂起
  const a = await startChild(h, { label: 'r6a', profile: 'h1r6', offset: 1, plan: [
    { op: 'prepare' }, { op: 'gate' }, { op: 'open', as: 's' }, { op: 'say', as: 's', text: TAG.before + ': pass the gate.', wait: 'gate' },
    { op: 'hold', ms: 1_500 }, { op: 'state', name: 'suspended' }, { op: 'hold', ms: 600_000 },
  ] })
  const suspended = await waitChildState(h, 'r6a', 'suspended', 180_000)
  const sessionId = suspended.sessions.s
  const natives = suspended.spawns.filter((/** @type {any} */ s) => s.alive && typeof s.projectDir === 'string' && s.projectDir.startsWith('forge-bridge-'))
  const killedAt = p.now()
  killedFlag = true
  const killed = await a.kill()
  // 甲的 CLI 多久退出（有上限）
  const orphanGoneAt = await until(() => (natives.every((/** @type {any} */ s) => !alive(s.pid)) ? p.now() : null), { timeoutMs: ORPHAN_WAIT_MS, intervalMs: 250, what: '被杀实例的 CLI 退出' }).catch(() => null)
  const orphanMs = orphanGoneAt === null ? null : orphanGoneAt - killedAt
  // 没退的：进程状态与父进程（被杀的 DSH 不在了，父进程是沙箱的 init），stdin 是不是管道
  const orphans = natives.filter((/** @type {any} */ s) => alive(s.pid)).map((/** @type {any} */ s) => orphanState(s.pid))

  // 乙：冷启动，恢复会话、说一句
  const markRecords = p.up.records.length
  const b = await startChild(h, { label: 'r6b', profile: 'h1r6', offset: 2, plan: [
    { op: 'prepare' }, { op: 'resume', as: 's', sessionId }, { op: 'say', as: 's', text: TAG.after + ': say something.', wait: 'turn' }, { op: 'state', name: 'after' },
  ] })
  const after = await waitChildState(h, 'r6b', 'after', 240_000)
  await b.stop()
  const mains = p.up.records.slice(markRecords).filter((/** @type {any} */ r) => r.path?.startsWith('/v1/messages') && r.reqClass === 'main' && r.toolCount > 0 && userTexts(p.body(r)).includes(TAG.after))
  const dsh = after.requests.filter((/** @type {any} */ r) => r.sessionId === sessionId)
  const first = dsh[0] ?? null
  const wire = mains[0] === undefined ? null : p.body(mains[0])
  const isNrr = (/** @type {any} */ m) => m.role === 'assistant' && JSON.stringify(m.content).includes(NRR)
  const wireNrr = (wire?.messages ?? []).filter(isNrr).length
  // 逐项对时去掉 NRR（它是 CLI 加的、DSH 不记的那一行，下面单独数）
  const step = first === null || wire === null ? null : compareStep(prod, first, { ...wire, messages: wire.messages.filter((/** @type {any} */ m) => !isNrr(m)) })
  // DSH 交来的尾部：最后三条的角色、块的种类、工具结果是不是错误收尾
  // DSH 在新的一句后面再附一条自己的会话上下文（user，全是 <system-reminder> 开头的块）：尾部从它之前算
  const isDshContext = (/** @type {any} */ m) => m.role === 'user' && Array.isArray(m.content) && m.content.length > 0 && m.content.every((/** @type {any} */ b) => b.type === 'text' && String(b.text).startsWith('<system-reminder>'))
  const msgs = [...(first?.messages ?? [])]
  const trailingContext = []
  while (msgs.length > 0 && isDshContext(msgs.at(-1))) trailingContext.unshift(/** @type {any} */ (msgs.pop()).content.length)
  const tail = msgs.slice(-3).map((/** @type {any} */ m) => ({ role: m.role, kinds: (Array.isArray(m.content) ? m.content : [{ type: 'text' }]).map((/** @type {any} */ b) => b.type), isError: m.isError === true }))
  const dshNrr = (first?.messages ?? []).filter((/** @type {any} */ m) => JSON.stringify(m.content ?? '').includes(NRR)).length
  const bSpawns = after.spawns.filter((/** @type {any} */ s) => typeof s.projectDir === 'string' && s.projectDir.startsWith('forge-bridge-'))

  h.check('甲挂在审批上时被 SIGKILL（甲起过一个主路径 CLI）', natives.length === 1 && killed?.signal === 'SIGKILL', { natives: natives.length, killed })
  h.note(`被杀实例的孤儿 CLI 在 SIGKILL 之后自己发了 ${orphanAsks.length} 个 Messages 请求（${orphanAsks.filter((x) => x.lastIsError).length} 个带着失败的工具结果）`)
  h.note(orphanMs === null ? `被杀实例的 CLI ${ORPHAN_WAIT_MS / 1000} s 内没退（${orphans.length} 个还活着：${JSON.stringify(orphans)}）` : `被杀实例的 CLI 在 SIGKILL 之后 ${orphanMs} ms 退出`)
  h.check('乙：这一轮照常答完', after.ends.s?.kind === 'completed', after.ends.s ?? null)
  h.check('乙：重建（乙起了一个新 CLI，DSH 交给桥一次）', bSpawns.length === 1 && dsh.length === 1 && mains.length === 1, { bSpawns: bSpawns.length, dsh: dsh.length, mains: mains.length })
  h.check('尾部形状：…助手调用、错误收尾的工具结果、新的一句（DSH 附在后面的会话上下文不算）', tail.length === 3 && tail[0].role === 'assistant' && tail[0].kinds.includes('tool-call') && tail[1].role === 'tool' && tail[1].isError && tail[2].role === 'user', { tail, trailingContext })
  h.check('线上逐项对得上（system、工具表、消息）', step !== null && step.items.firstDifference === null && step.system.equal && step.tools.missing.length === 0 && step.tools.extra.length === 0, step)
  h.check('线上多一条 CLI 加的 NRR（DSH 那边没有）', wireNrr === 1 && dshNrr === 0, { wireNrr, dshNrr })
  h.evidence('observations', { orphanMs, orphanWaitMs: ORPHAN_WAIT_MS, orphans, orphanAsks, killedAt, tail, trailingContext, wireNrr, cliAdded: step?.cliAdded ?? null, bSpawns, aSpawns: suspended.spawns, gate: suspended.gate })
  h.evidence('mains', mains.map((/** @type {any} */ r) => ({ seq: r.seq, account: r.account, outcome: r.outcome, sessionHeader: r.sessionHeader })))
  return { orphanMs, orphansAlive: orphans.length, orphanAsks: orphanAsks.length, wireNrr }
}
