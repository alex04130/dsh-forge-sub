// e5-v3b：03 §8 V3 第二件——人按停止之外的提前结束，DSH 是否都中止交给适配器的 signal、多快；SIGTERM 时插件的
// ctx.effect 收尾跑不跑、扮原生的子进程留不留（3.6 末句、接缝报告 M21）。
//
// 每一段都让模型停在采样里（适配器在等 signal），再用一种办法结束它：
//   a 人按停止（对照，第 0 步 o2 已答 2 ms）：agent.cancel({kind:'user'})
//   b Forge 式熔断：agent.cancel({kind:'hook'}, {keepInbox:true})（15 §1 c，那次是在工具体里，这次在采样中）
//   c 子代理：DSH 没有「子代理超时」（源码里只有 wait_agent 的等待时限与 interrupt_agent）；两样都试——
//     父代理 wait_agent 10 秒等不到（子代理的采样不该被中止），再照 interrupt_agent 的做法调 subagents.interrupt（子代理 cancel kind 'parent'）
//   d 归档会话（带 stopActivity）
//   e 插件重载：夹具插件 @forge/e5-route 的 Loader 行 entry.update（同 b5-verify-lifecycle 的重载法），会话正停在它的路由上；
//     e2 再让夹具收尾时自己结束在途的流，看 DSH 怎样接着走
//   f SIGTERM：第二个 DSH 进程（同一沙箱、同一 home）里会话停在 e5-plug 上，主进程给它 SIGTERM
// a～d 用探针路由 e5-probe（lib.mjs），e、f 用夹具插件的路由 e5-plug（它每次采样起一个 sleep 子进程扮 CLI）。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createProbeRoute, proveIsolation, brief, until, now } from './lib.mjs'

const ROUTE_PLUGIN = new URL('./route-plugin', import.meta.url).pathname
const CHILD = new URL('./e5-v3b-sig-child.mjs', import.meta.url).pathname
const ROUTE_ROW = { insert: [{ id: 'e5-route', name: '@forge/e5-route', config: { rev: 1 } }] }

export const meta = {
  id: 'e5-v3b',
  item: 'E5/V3b',
  title: 'E5 V3b：提前结束是否都中止 signal；SIGTERM 时插件收尾与子进程',
  timeoutMs: 420_000,
  profile: { links: [{ name: '@forge/e5-route', path: ROUTE_PLUGIN, bundle: false }], patch: [ROUTE_ROW] },
}

const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }

export async function run(h) {
  await proveIsolation(h)
  const probe = createProbeRoute(h, { route: 'e5-probe' }).install()
  const times = []
  h.on('session/event', (session, event) => { times.push({ sid: session.id, seq: event.seq, type: event.type, t: now(), name: event.data?.name ?? null }) })
  const data = {}
  const turnEnd = (S, after, timeoutMs = 30_000) => h.waitTurnEnd(S, { afterSeq: after, timeoutMs }).then((e) => e.data.reason).catch((error) => ({ notEnded: String(error.message) }))

  // ── a、b、d：顶层会话停在采样里，各用一种办法结束 ────────────────────────────
  for (const [key, how] of [['a-user-stop', 'user'], ['b-hook-cancel', 'hook'], ['d-archive-stop', 'archive']]) {
    const S = await probe.session()
    probe.script(S, [{ stall: true }, { text: 'after' }])
    const before = h.lastSeq(S)
    await h.say(S, `[e5-v3b ${key}] stall`)
    const rec = await until(() => probe.of({ sessionId: S, purpose: null }).find((r) => r.stallStartedAt !== undefined), { what: `${key} 停住` })
    await h.sleep(200)
    const t = now()
    let action = null
    try {
      if (how === 'user') (await h.agent(S)).cancel({ kind: 'user' }, { keepInbox: true })
      else if (how === 'hook') (await h.agent(S)).cancel({ kind: 'hook', reason: 'e5-v3b breaker' }, { keepInbox: true })
      else { await h.service('workspaceRegistry').archiveSession(S, { stopActivity: true }); action = 'archived' }
    } catch (error) { action = { error: String(error?.message ?? error).slice(0, 300) } }
    const reason = await turnEnd(S, before)
    await until(() => rec.end !== null, { timeoutMs: 10_000, what: 'stream 结束' }).catch(() => null)
    data[key] = { action, abortedAfterMs: rec.aborted ? +(rec.aborted.at - t).toFixed(2) : null, abortReason: rec.aborted?.reason ?? null, streamEnd: rec.end ? { kind: rec.end.kind, code: rec.end.code ?? null, afterMs: +(rec.end.at - t).toFixed(2) } : null, turnEnd: reason }
    h.check(`${key}：采样中结束，适配器的 signal 中止了`, rec.aborted !== null, data[key])
  }

  // ── c：子代理（wait_agent 等不到、interrupt_agent）────────────────────────
  {
    const P = await probe.session()
    probe.script(P, [
      { text: 'spawn w1', toolCalls: [{ name: 'subagent', args: { description: 'e5 worker', name: 'w1', prompt: 'TAG:e5-v3b-w1 stall in sampling' } }] },
      { text: 'wait for w1', toolCalls: [{ name: 'wait_agent', args: { timeout_ms: 10_000 } }] },
      { text: 'parent done' }, { text: 'ack 1' }, { text: 'ack 2' }, { text: 'ack 3' },
    ])
    probe.claim('w1', /TAG:e5-v3b-w1/, [{ stall: true }, { text: 'w1 again' }, { text: 'w1 again 2' }])
    const before = h.lastSeq(P)
    await h.say(P, '[e5-v3b c-subagent] spawn a worker, wait, then interrupt it')
    const W = await until(() => probe.sessionOf('w1'), { what: '子代理 w1 的第一次请求', timeoutMs: 20_000 })
    const childRec = await until(() => probe.of({ sessionId: W, purpose: null }).find((r) => r.stallStartedAt !== undefined), { what: 'w1 停住' })
    const waitCall = await until(() => times.find((e) => e.sid === P && e.type === 'tool/call' && e.name === 'wait_agent'), { timeoutMs: 20_000, what: 'wait_agent 调用' })
    // standard 预设里没有 interrupt_agent 工具（上一次运行模型调它得 UNKNOWN_TOOL），所以照那个工具的做法直接调服务：
    // ctx.subagents.interrupt(子会话, { kind: 'ancestor', agent: 父 Agent })（tool-subagent-control/src/index.ts:160）
    const waitResult = await until(() => times.find((e) => e.sid === P && e.type === 'tool/result' && e.seq > waitCall.seq), { timeoutMs: 30_000, what: 'wait_agent 返回' })
    const abortedDuringWait = childRec.aborted
    const parentAgent = await h.agent(P)
    const interruptCall = { t: now() }
    let interruptError = null
    try { h.service('subagents').interrupt(W, { kind: 'ancestor', agent: parentAgent }) } catch (error) { interruptError = String(error?.message ?? error).slice(0, 300) }
    await until(() => childRec.aborted !== null, { timeoutMs: 10_000, what: 'w1 的 signal 中止' }).catch(() => null)
    await h.sleep(1500)
    const parentEvents = h.events(P).filter((e) => e.seq > before && ['tool/call', 'tool/result', 'turn/end', 'user/message'].includes(e.type)).map(brief)
    const childEnd = h.events(W).filter((e) => e.type === 'turn/end').map((e) => e.data.reason)
    data['c-subagent'] = {
      waitAgentResult: parentEvents.find((e) => e.type === 'tool/result' && /timedOut/.test(e.text ?? ''))?.text ?? null,
      childAbortedDuringWait: abortedDuringWait,
      childAbortedAfterInterruptMs: childRec.aborted ? +(childRec.aborted.at - interruptCall.t).toFixed(2) : null,
      childAbortReason: childRec.aborted?.reason ?? null,
      childStreamEnd: childRec.end,
      childTurnEnds: childEnd,
      waitAgentHeldMs: +(waitResult.t - waitCall.t).toFixed(1),
      interruptVia: 'ctx.subagents.interrupt(child, {kind:ancestor, agent:parent})',
      interruptError,
      parentEvents,
    }
    h.check('c：wait_agent 10 秒等不到时，子代理的采样没有被中止', abortedDuringWait === null, data['c-subagent'])
    h.check('c：父代理一侧中断子代理（subagents.interrupt）之后子代理的 signal 中止了', childRec.aborted !== null, data['c-subagent'])
    await h.waitIdle(P, { timeoutMs: 30_000 }).catch(() => null)
  }

  // ── e：插件重载 ──────────────────────────────────────────────────────────
  //   e1 夹具插件收尾时只关原生（不碰在途的流）：重载时停在它路由上的采样，signal 中不中止、这一轮会不会自己结束；
  //      看完以后让旧实例的那次采样回答（R.plan），看 DSH 收不收旧适配器对象在重载之后交来的回答。
  //   e2 夹具插件收尾时还让本实例在途的流以 TRANSPORT 失败（扮桥在重载时自己结束在途的流）：DSH 怎样接着走，重试落到哪个实例。
  {
    const R = globalThis.__e5route
    const loader = h.ctx.get('loader')
    const entry = [...loader.entries()].find((e) => e.options?.name === '@forge/e5-route')
    const reload = async (config) => { try { await entry.update({ config: { ...(entry.options.config ?? {}), ...config } }); return 'ok' } catch (error) { return String(error?.message ?? error) } }
    const view = (from, t, S) => R.log.slice(from).map((e) => ({ what: e.what, instance: e.instance ?? null, afterMs: +(e.t - t).toFixed(2), ...(e.sessionId ? { same: e.sessionId === S } : {}), ...(e.ended ? { ended: e.ended } : {}), ...(e.how ? { how: e.how } : {}), ...(e.reason ? { reason: e.reason } : {}), ...(e.natives ? { natives: e.natives.length } : {}) }))
    const stallOn = async (label) => {
      const S = (await h.createSession({ preset: 'standard', cwd: h.layout.work })).sessionId
      ;(await h.agent(S)).model.select({ provider: 'e5-plug', model: 'plug' })
      const before = h.lastSeq(S)
      const from = R.log.length
      await h.say(S, `[e5-v3b ${label}] stall on the plugin route`)
      const spawned = await until(() => R.log.slice(from).find((e) => e.what === 'native-spawned' && e.sessionId === S), { what: `${label} 起了子进程`, timeoutMs: 20_000 })
      await h.sleep(200)
      return { S, before, from, spawned }
    }

    // e1
    {
      const { S, before, from, spawned } = await stallOn('e1-reload')
      const t = now()
      const update = await reload({ rev: 2 })
      const ended = await turnEnd(S, before, 8_000)
      const log = view(from, t, S)
      const nativeAlive = alive(spawned.nativePid)
      R.plan[S] = 'answer'
      const ended2 = await turnEnd(S, before, 15_000)
      const log2 = view(from, t, S).slice(log.length)
      const lastAssistant = [...h.events(S)].reverse().find((e) => e.type === 'assistant/message')
      data['e1-reload'] = { update, entryFound: entry !== undefined, turnEndWithin8s: ended, nativeAliveAfterReload: nativeAlive, logAtReload: log, afterLettingOldStreamAnswer: { turnEnd: ended2, log: log2, lastAssistantText: (lastAssistant?.data?.message?.content ?? []).map((b) => b.text ?? '').join('').slice(0, 80) } }
      h.check('e1：插件重载时停在它路由上的采样，signal 中止了', log.some((e) => e.what === 'signal-abort'), data['e1-reload'])
      h.check('e1：重载时插件收尾关掉了扮原生的子进程', !nativeAlive && log.some((e) => e.what === 'effect-cleanup'), data['e1-reload'])
      delete R.plan[S]
    }

    // e2
    {
      const prep = await reload({ rev: 3, failOnCleanup: 'TRANSPORT' })
      const { S, before, from } = await stallOn('e2-reload-self-fail')
      const t = now()
      const update = await reload({ rev: 4 })
      R.plan[S] = 'answer'
      const ended = await turnEnd(S, before, 30_000)
      await h.sleep(300)
      const log = view(from, t, S)
      const retries = h.events(S).filter((e) => e.seq > before && (e.type === 'llm/retry' || e.type === 'assistant/attempt')).map((e) => ({ seq: e.seq, type: e.type, code: e.data?.failure?.code ?? e.data?.error?.code ?? e.data?.code ?? null }))
      const servedBy = log.filter((e) => e.what === 'stream-start' && e.same).map((e) => e.instance)
      data['e2-reload-self-fail'] = { prep, update, turnEnd: ended, retries, streamInstancesForSession: servedBy, log }
      h.check('e2：旧实例收尾时让在途的流失败，DSH 重试落到重新登记的新实例、这一轮照常结束', ended?.kind === 'completed' && servedBy.length >= 2 && servedBy.at(-1) !== servedBy[0], data['e2-reload-self-fail'])
      delete R.plan[S]
      await reload({ rev: 5, failOnCleanup: undefined })
    }
  }

  // ── f：SIGTERM（第二个 DSH 进程）────────────────────────────────────────
  {
    h.createProfile('e5sig', { plugin: true, links: [{ name: '@forge/e5-route', path: ROUTE_PLUGIN, bundle: false }], patch: [ROUTE_ROW] })
    const port = Number(process.env.E5_SECOND_PORT)
    const child = await h.startProcess({ label: 'sig', profile: 'e5sig', port, experiments: [CHILD] })
    const stalledFile = join(child.resultsDir, 'stalled.json')
    const stalled = await until(() => (existsSync(stalledFile) ? JSON.parse(readFileSync(stalledFile, 'utf8')) : null), { timeoutMs: 90_000, what: '第二进程停住' })
    await h.sleep(300)
    const tKill = Date.now()
    const exit = await child.stop({ graceMs: 15_000 })
    const exitMs = Date.now() - tKill
    await h.sleep(500)
    const logFile = join(h.layout.results, 'e5-route-sig.jsonl')
    const lines = existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
    const afterKill = lines.filter((e) => e.t >= tKill - 5).map((e) => ({ what: e.what, afterMs: +(e.t - tKill).toFixed(1), ...(e.ended ? { ended: e.ended } : {}), ...(e.reason ? { reason: e.reason } : {}), ...(e.natives ? { natives: e.natives.length } : {}), ...(e.sessionId ? { session: e.sessionId === stalled.sessionId ? 'A-streaming' : e.sessionId === stalled.idleSessionId ? 'B-idle' : 'other' } : {}), ...(e.signal ? { signal: e.signal } : {}) }))
    const nativeAlive = alive(stalled.nativePid)
    const idleNativeAlive = stalled.idleNativePid === null ? null : alive(stalled.idleNativePid)
    let tail = null
    try {
      const snap = await h.readSession(stalled.sessionId)
      const events = snap?.events ?? snap?.log ?? []
      tail = (Array.isArray(events) ? events : []).slice(-6).map(brief)
      if (tail.length === 0) tail = { keys: Object.keys(snap ?? {}) }
    } catch (error) { tail = { error: String(error?.message ?? error).slice(0, 200) } }
    for (const pid of [stalled.nativePid, stalled.idleNativePid]) if (pid !== null && alive(pid)) { try { process.kill(pid, 'SIGKILL') } catch { /* 已退 */ } }
    data['f-sigterm'] = { exit, exitMs, streamingNativeAliveAfterExit: nativeAlive, idleNativeAliveAfterExit: idleNativeAlive, afterKill, sessionTail: tail }
    h.check('f：SIGTERM 时停在采样里的 signal 中止了', afterKill.some((e) => e.what === 'signal-abort'), data['f-sigterm'])
    h.check('f：SIGTERM 时插件的 ctx.effect 收尾跑了', afterKill.some((e) => e.what === 'effect-cleanup'), data['f-sigterm'])
    h.check('f：DSH 体面退出后扮原生的子进程（采样中的与闲着的）都没有留下', nativeAlive === false && idleNativeAlive === false, data['f-sigterm'])
    h.check('f：闲着的原生是插件收尾关掉的（收尾时它还在）', afterKill.some((e) => e.what === 'effect-cleanup' && e.natives >= 1), data['f-sigterm'])
  }

  h.evidence('v3b', data)
  return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.abortedAfterMs ?? v.childAbortedAfterInterruptMs ?? null]))
}
