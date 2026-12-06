// kd-watchdog（第 12 步，4.7 表 kd-contract 的看门狗一段）：真模块的 profile 里空闲看门狗是写死的 300 秒（照 DSH 的缺省，dsh-pi.js
// 的 STREAM_IDLE_TIMEOUT_MS），所以不像探针那样设成 1.5 秒；kimi-coding 也不设，同用 DSH 的缺省 300 秒。四个会话同时：
//   两条路由 × 上游 (1) 回了 200 但一个块都不发、(2) 出第一块内容后停住。
// 看：每个会话第一次尝试都由 DSH 的适配器以 TIMEOUT「pi-ai stream idle timeout after 300000ms」结束，上游连接被客户端断开，
// 两条路由的失败（码与消息）、DSH 记的 llm/retry 相同；forge-kimi 不换 key（当前 key 仍是 A，DSH 的再试也在 A 上）。
// 本模块的重试策略里 TIMEOUT 可重试（两条路由同一个策略）：看到第一次 llm/retry 之后就按停止，不等第二个 300 秒。
import {
  SANDBOX, PROFILE, ENV, ROUTE, BUILTIN,
  startUpstream, installRedirect, prepare, kimiWarnings, openSession, jsonDiff, normalizeEvents,
} from './real-lib.mjs'

const IDLE_MS = 300_000

export const meta = {
  id: 'kd-watchdog',
  item: '4.7 kd-contract（空闲看门狗）',
  title: '真模块：空闲看门狗（DSH 缺省 300 秒）两条路由相同，forge-kimi 不换 key',
  timeoutMs: 600_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
}

export async function run(h) {
  const data = {}
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const f = await prepare(h, { autoSwitch: true })
  up.setPlan(({ tag }) => (/after-headers/.test(tag ?? '') ? { stall: 'after-headers' } : { stall: 'after-first', text: 'partial then silence' }))
  const cases = []
  // 两条路由用同一句话（标签里不带路由名，好逐字段比事件）；上游按 key 分得出是哪条路由的
  for (const route of [BUILTIN, ROUTE]) for (const stall of ['after-headers', 'after-first']) cases.push({ route, stall, tag: `wd-${stall}`, sid: await openSession(h, route) })
  const t0 = Date.now()
  const watch = cases.map(async (c) => {
    const before = h.lastSeq(c.sid)
    await h.say(c.sid, `d-contract watchdog tag=${c.tag}`)
    const retry = await h.waitForEvent(c.sid, (e) => e.type === 'llm/retry' || e.type === 'turn/end', { afterSeq: before, timeoutMs: IDLE_MS + 120_000 })
    c.firstEndMs = Date.now() - t0
    ;(await h.agent(c.sid)).cancel({ kind: 'user' }, { keepInbox: true })
    const end = await h.waitTurnEnd(c.sid, { afterSeq: before, timeoutMs: 60_000 })
    await h.waitIdle(c.sid, { timeoutMs: 60_000 })
    c.events = h.events(c.sid).filter((e) => e.seq > before && e.seq <= retry.seq)
    c.retry = retry.type === 'llm/retry' ? { code: retry.data.failure?.code, message: retry.data.failure?.message, retry: retry.data.retry } : null
    c.retryDelayMs = retry.type === 'llm/retry' ? retry.data.delayMs : null
    c.turnEnd = end.data.reason
  })
  await Promise.all(watch)
  await h.sleep(500)
  for (const c of cases) {
    const reqs = up.records.filter((r) => r.tag === c.tag && (c.route === BUILTIN ? r.keyLabel === 'BUILTIN' : r.keyLabel !== 'BUILTIN'))
    c.upstream = reqs.map((r) => ({ key: r.keyLabel, outcome: r.outcome, clientClosedEarly: r.clientClosedEarly }))
  }
  data.currentAfter = await f.current()
  data.cases = cases.map((c) => ({ route: c.route, stall: c.stall, firstEndMs: c.firstEndMs, retry: c.retry, retryDelayMs: c.retryDelayMs, turnEnd: c.turnEnd, upstream: c.upstream }))
  for (const stall of ['after-headers', 'after-first']) {
    const b = cases.find((c) => c.route === BUILTIN && c.stall === stall)
    const fk = cases.find((c) => c.route === ROUTE && c.stall === stall)
    const diff = jsonDiff(normalizeEvents(b.events, { route: BUILTIN, sessionId: b.sid }), normalizeEvents(fk.events, { route: ROUTE, sessionId: fk.sid }))
    data[stall] = { builtin: { retry: b.retry, upstream: b.upstream, firstEndMs: b.firstEndMs }, forge: { retry: fk.retry, upstream: fk.upstream, firstEndMs: fk.firstEndMs }, eventDiff: diff }
    h.evidence(`watchdog-${stall}`, data[stall])
    h.check(`W-${stall}：两条路由第一次尝试都以 TIMEOUT「pi-ai stream idle timeout after ${IDLE_MS}ms」结束（DSH 记 llm/retry），码、消息与第几次重试相同（等多久有抖动，不比）；第一个上游请求都被客户端断开；forge-kimi 的上游都是 A`,
      b.retry?.code === 'TIMEOUT' && b.retry.message === `pi-ai stream idle timeout after ${IDLE_MS}ms` && JSON.stringify(b.retry) === JSON.stringify(fk.retry)
        && b.upstream[0]?.clientClosedEarly === true && fk.upstream[0]?.clientClosedEarly === true && fk.upstream.every((u) => u.key === 'A'), data[stall])
    h.check(`W-${stall}：到 llm/retry 为止的会话事件逐字段相同（占位之后）`, diff.length === 0, diff.slice(0, 20))
  }
  h.check('forge-kimi 不换 key：当前 key 仍是 A（开着自动切换）', data.currentAfter === 'A', { currentAfter: data.currentAfter })
  data.warnings = await kimiWarnings(f)
  h.check('整个实验里 describe() 没有 forge-kimi 的告警（内层拒绝计数为 0）', data.warnings.length === 0, data.warnings)
  h.evidence('summary', data)
}
