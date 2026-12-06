// e5-v3e：03 §8 V3 第五件——在 stream() 里能不能拿到会话的工作目录（G23：CLI 子进程的工作目录用哪个）。
//
// 探针路由在每个请求里读 ctx.workingDirectory.get(ctx.agents.currentInitiator()?.session)（lib.mjs 的 initiatorView），
// 同时记会话头的 cwd、路径在宿主上在不在。几种情形：
//   1 建会话给 cwd A，第一回合（同时有标题请求，一次性调用）
//   2 两回合之间宿主把目录搬到 B（workingDirectory.set，宿主操作），第二回合
//   3 回合中途：一个登记的工具在执行里调 workingDirectory.set 搬到 C，同一回合的下一步
//   4 子代理（subagent spawn）与分叉子代理（subagent_fork）
//   5 一次性调用：压缩摘要（compactNow）
//   6 建会话不给 cwd
//   7 当前目录在宿主上被删掉之后的下一回合
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createProbeRoute, proveIsolation, until, rel } from './lib.mjs'

export const meta = { id: 'e5-v3e', item: 'E5/V3e', title: 'E5 V3e：stream() 里读会话工作目录', timeoutMs: 240_000 }

export async function run(h) {
  await proveIsolation(h)
  const probe = createProbeRoute(h, { route: 'e5-probe' }).install()
  const wd = h.service('workingDirectory')
  const dir = (name) => { const p = join(h.layout.work, name); mkdirSync(p, { recursive: true }); return p }
  const A = dir('v3e-a'); const B = dir('v3e-b'); const C = dir('v3e-c'); const D = dir('v3e-d')
  h.registerTool({
    name: 'e5_move',
    description: 'Host operation: move this session to another working directory.',
    parameters: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] },
    execute: async ({ to }, exec) => { const moved = await wd.set(exec.agent, to); return `moved to ${moved}` },
  })
  const view = (r) => ({ seq: r.seq, purpose: r.purpose, sessionIsInitiator: r.initiator === r.sessionId, initiator: r.initiator === null ? null : r.initiator === r.sessionId ? 'self' : 'other', cwd: rel(h, r.initiatorCwd), headerCwd: rel(h, r.headerCwd), cwdExists: r.cwdExists, last: r.last?.kind ?? r.last?.role ?? null })
  const turn = async (S, text, steps) => { probe.script(S, steps); const before = h.lastSeq(S); await h.say(S, text); const end = await h.waitTurnEnd(S, { afterSeq: before, timeoutMs: 30_000 }); await h.waitIdle(S); return end.data.reason }
  const data = {}

  const S = await probe.session({ preset: 'standard', cwd: A })
  // 1
  await turn(S, '[e5-v3e] turn 1 in A', [{ text: 'turn 1 ok' }])
  await h.sleep(500)
  const t1 = probe.of({ sessionId: S, purpose: null }).at(-1)
  const title = probe.of({ purpose: 'session-title' }).find((r) => r.sessionId === S || r.sessionId === null)
  data['1-created-with-cwd'] = { main: view(t1), title: title ? view(title) : null }
  h.check('1 建会话给 cwd：主请求里读到 A，发起者就是这个会话', t1.initiator === S && t1.initiatorCwd === A && t1.cwdExists === true, data['1-created-with-cwd'])

  // 2
  const agent = await h.agent(S)
  await wd.set(agent, B)
  await turn(S, '[e5-v3e] turn 2 after host moved to B', [{ text: 'turn 2 ok' }])
  const t2 = probe.of({ sessionId: S, purpose: null }).at(-1)
  data['2-moved-between-turns'] = view(t2)
  h.check('2 两回合之间宿主搬到 B：下一回合读到 B（会话头仍是 A）', t2.initiatorCwd === B && t2.headerCwd === A, data['2-moved-between-turns'])

  // 3
  await turn(S, '[e5-v3e] turn 3 moves mid-turn to C', [{ text: 'move', toolCalls: [{ name: 'e5_move', args: { to: C } }] }, { text: 'turn 3 ok' }])
  const t3 = probe.of({ sessionId: S, purpose: null }).slice(-2)
  data['3-moved-mid-turn'] = t3.map(view)
  h.check('3 回合中途搬到 C：同一回合的下一步就读到 C', t3[0].initiatorCwd === B && t3[1].initiatorCwd === C, data['3-moved-mid-turn'])

  // 4
  probe.claim('sub', /TAG:e5-v3e-sub/, [{ text: 'sub done' }])
  probe.claim('fork', /TAG:e5-v3e-fork/, [{ text: 'fork done' }])
  await turn(S, '[e5-v3e] turn 4 delegates', [
    { text: 'delegate', toolCalls: [{ name: 'subagent', args: { description: 'e5 sub', name: 'sub1', prompt: 'TAG:e5-v3e-sub where are you' } }, { name: 'subagent_fork', args: { description: 'e5 fork', name: 'fork1', prompt: 'TAG:e5-v3e-fork where are you' } }] },
    { text: 'turn 4 ok' }, { text: 'ack 1' }, { text: 'ack 2' }, { text: 'ack 3' },
  ])
  const subId = await until(() => probe.sessionOf('sub'), { timeoutMs: 20_000, what: 'sub' }).catch(() => null)
  const forkId = await until(() => probe.sessionOf('fork'), { timeoutMs: 20_000, what: 'fork' }).catch(() => null)
  const sub = subId ? probe.of({ sessionId: subId, purpose: null })[0] : null
  const fork = forkId ? probe.of({ sessionId: forkId, purpose: null })[0] : null
  data['4-subagents'] = { spawn: sub ? view(sub) : null, fork: fork ? view(fork) : null }
  h.check('4 子代理与分叉子代理：各自的请求里发起者是子会话自己，读到父会话当前的目录 C', sub?.initiator === subId && sub?.initiatorCwd === C && fork?.initiator === forkId && fork?.initiatorCwd === C, data['4-subagents'])
  await h.waitIdle(S, { timeoutMs: 30_000 }).catch(() => null)

  // 5
  let compactError = null
  try { await h.service('agentPresets').serviceFor(await h.agent(S), 'compaction').compactNow(await h.agent(S), AbortSignal.timeout(30_000)) } catch (error) { compactError = String(error?.message ?? error).slice(0, 300) }
  const summary = probe.of({ purpose: 'compaction' }).find((r) => r.sessionId === S)
  data['5-one-shot-compaction'] = { compactError, request: summary ? view(summary) : null }
  h.check('5 压缩摘要（一次性调用）走到了路由', summary !== undefined, data['5-one-shot-compaction'])

  // 6
  const N = await probe.session({ preset: 'standard', cwd: null })
  await turn(N, '[e5-v3e] session without cwd', [{ text: 'no cwd ok' }])
  const n1 = probe.of({ sessionId: N, purpose: null }).at(-1)
  data['6-created-without-cwd'] = { ...view(n1), defaultDirectory: rel(h, wd.defaultDirectory) }
  h.check('6 建会话不给 cwd：读到部署缺省目录（DSH 进程的启动目录）', n1.initiatorCwd === wd.defaultDirectory && n1.cwdExists === true, data['6-created-without-cwd'])

  // 7
  await wd.set(await h.agent(S), D)
  rmSync(D, { recursive: true, force: true })
  await turn(S, '[e5-v3e] turn after the directory was removed', [{ text: 'turn 7 ok' }])
  const t7 = probe.of({ sessionId: S, purpose: null }).at(-1)
  data['7-directory-removed'] = view(t7)
  h.check('7 当前目录在宿主上被删掉：下一回合读到的目录在宿主上存在（DSH 退回原始项目目录）', t7.cwdExists === true, data['7-directory-removed'])

  h.evidence('v3e', data)
  return data
}
