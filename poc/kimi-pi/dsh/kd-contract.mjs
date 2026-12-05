// kd-contract：d-contract。DSH 的适配器约定里，哪些因为内层就是 DSH 自己的 PiAiAdapter 而由 forge-kimi「照搬就满足」，能看见的都跑一次：
//   W  空闲看门狗：两条路由的 streamIdleTimeoutMs 都设 1500 ms（kimi-coding 经路由设置，forge-kimi 经手拼 profile），
//      上游 (1) 回了 200 但一个块都不发，(2) 出第一块内容后停住 → 两条路由都由 DSH 的适配器以 TIMEOUT 结束，事件逐字段比，上游连接被断开。
//   R  推理档位：两条路由都选 high、max，请求体逐字段比（reasoning_effort）；选模型不支持的 medium 两边怎样。
//   H  DSH 的 llm-pi-ai/request-headers 挂钩：登记一个往头里加 x-kd-hook 的监听，两条路由各发一次，看谁的请求带上了（forge-kimi 不传 prepareHeaders）。
//   另：每个请求都带 x-stainless-retry-count: 0，上游每次尝试只收到一个请求（SDK 不自己重试，maxRetries 0 是 DSH 的适配器给的）。
import {
  startUpstream, turnOn, probe, headerOf, headerPairs, diffHeaders, jsonDiff, normalizeEvents, normalizeBody,
  kimiCodingPatch, NO_TITLE_PATCH, PROBE_LINK, env,
} from './kd-lib.mjs'

const IDLE_MS = 1500

export const meta = {
  id: 'kd-contract',
  item: 'd-contract',
  title: 'forge-kimi 经内层 DSH 适配器满足的约定：空闲看门狗、推理档位、头的挂钩、SDK 不重试',
  timeoutMs: 200_000,
  profile: { patch: [kimiCodingPatch({ retry: 'zero', streamIdleTimeoutMs: IDLE_MS }), NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: env({ retry: 'zero', autoSwitch: true, idleMs: IDLE_MS }),
}

export async function run(h) {
  const data = { watchdog: {}, reasoning: {}, hook: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const control = probe()
  data.config = { streamIdleTimeoutMs: control.config.streamIdleTimeoutMs }

  // ── W：空闲看门狗 ──
  for (const [label, plan] of [['stall-after-headers', { stall: 'after-headers' }], ['stall-after-first', { stall: 'after-first', text: 'partial then silence' }]]) {
    up.setPlan(() => plan)
    const per = {}
    for (const route of ['kimi-coding', 'forge-kimi']) {
      control.pool.set('A', `kd-contract ${label} ${route}`)
      const callsBefore = control.calls.length
      const n0 = up.records.length
      const t0 = Date.now()
      const t = await turnOn(h, route, `d-contract watchdog (${label})`)
      await h.sleep(300)
      const reqs = up.since(n0)
      per[route] = {
        turnEnd: t.endReason, ms: Date.now() - t0,
        upstream: reqs.map((r) => ({ key: r.keyLabel, outcome: r.outcome, clientClosedEarly: r.clientClosedEarly })),
        events: normalizeEvents(t.events, { route, sessionId: t.sessionId }),
        adapter: route === 'forge-kimi' ? control.calls.slice(callsBefore).map((c) => ({ outcome: c.outcome, attempts: c.attempts.map((a) => ({ key: a.key, outcome: a.outcome, thrown: a.thrown, received: a.received.map((r) => r.type), switch: a.switch })) })) : null,
        currentAfter: route === 'forge-kimi' ? control.pool.current() : null,
      }
    }
    const diff = jsonDiff(per['kimi-coding'].events, per['forge-kimi'].events)
    data.watchdog[label] = { builtin: { turnEnd: per['kimi-coding'].turnEnd, upstream: per['kimi-coding'].upstream }, forge: { turnEnd: per['forge-kimi'].turnEnd, upstream: per['forge-kimi'].upstream, adapter: per['forge-kimi'].adapter, currentAfter: per['forge-kimi'].currentAfter }, eventDiff: diff }
    h.evidence(`watchdog-${label}`, { ...data.watchdog[label], builtinEvents: per['kimi-coding'].events, forgeEvents: per['forge-kimi'].events })
    const f = per['forge-kimi']
    h.check(`W-${label}：两条路由都以 TIMEOUT「pi-ai stream idle timeout after ${IDLE_MS}ms」结束、码与消息相同；上游各一个请求且被断开；forge-kimi 的内层适配器是抛出的（不是交块），探针原样抛给 DSH、不换号`,
      per['kimi-coding'].turnEnd.kind === 'error' && per['kimi-coding'].turnEnd.error?.code === 'TIMEOUT' && JSON.stringify(per['kimi-coding'].turnEnd) === JSON.stringify(f.turnEnd)
        && per['kimi-coding'].upstream.length === 1 && f.upstream.length === 1 && f.upstream[0].clientClosedEarly === true && per['kimi-coding'].upstream[0].clientClosedEarly === true
        && f.adapter.length === 1 && f.adapter[0].attempts.length === 1 && f.adapter[0].attempts[0].thrown?.code === 'TIMEOUT' && f.currentAfter === 'A', data.watchdog[label])
    h.check(`W-${label}：会话事件逐字段相同（占位之后）`, diff.length === 0, diff.slice(0, 20))
  }

  // ── R：推理档位 ──
  up.setPlan(({ keyLabel }) => ({ ok: { reasoning: 'thinking', text: `reasoning ok (${keyLabel})` } }))
  for (const effort of ['high', 'max', 'medium']) {
    const per = {}
    for (const route of ['kimi-coding', 'forge-kimi']) {
      control.pool.set('A', `kd-contract reasoning ${effort} ${route}`)
      const n0 = up.records.length
      let t
      try { t = await turnOn(h, route, `d-contract reasoning ${effort}`, { reasoningEffort: effort }) } catch (error) { t = { endReason: { thrown: String(error?.message ?? error) } } }
      const reqs = up.since(n0)
      per[route] = { turnEnd: t.endReason, upstream: reqs.length, body: reqs[0]?.body ?? null, reasoningEffortOnWire: reqs[0]?.body?.reasoning_effort ?? null, headers: reqs[0] === undefined ? null : headerPairs(reqs[0]) }
    }
    const b = per['kimi-coding']
    const f = per['forge-kimi']
    data.reasoning[effort] = {
      builtin: { turnEnd: b.turnEnd, upstream: b.upstream, reasoningEffortOnWire: b.reasoningEffortOnWire },
      forge: { turnEnd: f.turnEnd, upstream: f.upstream, reasoningEffortOnWire: f.reasoningEffortOnWire },
      bodyDiff: b.body === null || f.body === null ? null : jsonDiff(normalizeBody(b.body), normalizeBody(f.body)),
      headerDiff: b.headers === null || f.headers === null ? null : diffHeaders({ rawHeaders: b.headers.flat() }, { rawHeaders: f.headers.flat() }).diffs,
    }
    h.evidence(`reasoning-${effort}`, data.reasoning[effort])
    if (effort !== 'medium') {
      h.check(`R-${effort}：两条路由都完成，请求体逐字段相同（含 reasoning_effort=${f.reasoningEffortOnWire}），头只差 authorization`,
        b.turnEnd.kind === 'completed' && f.turnEnd.kind === 'completed' && data.reasoning[effort].bodyDiff?.length === 0 && f.reasoningEffortOnWire !== null
          && data.reasoning[effort].headerDiff.every((d) => d.header === 'authorization'), data.reasoning[effort])
    } else {
      // 失败消息里带路由名（provider "kimi-coding" / "forge-kimi"），比之前换成占位
      const mask = (x, route) => JSON.stringify(x).split(route).join('<route>')
      h.check('R-medium（模型不支持）：两条路由的结局相同（消息里的路由名换成占位之后），上游都没收到请求',
        mask(b.turnEnd, 'kimi-coding') === mask(f.turnEnd, 'forge-kimi') && b.turnEnd.error?.code === 'UNSUPPORTED_REASONING_EFFORT' && b.upstream === 0 && f.upstream === 0, data.reasoning[effort])
    }
  }

  // ── H：DSH 的 llm-pi-ai/request-headers 挂钩 ──
  up.setPlan(({ keyLabel }) => ({ ok: { text: `hook ok (${keyLabel})` } }))
  const hookSeen = []
  h.on('llm-pi-ai/request-headers', (request, headers, next) => {
    hookSeen.push({ provider: request.provider, model: request.model })
    const out = next()
    out.set('x-kd-hook', String(request.provider))
    return out
  })
  for (const route of ['kimi-coding', 'forge-kimi']) {
    control.pool.set('A', `kd-contract hook ${route}`)
    const n0 = up.records.length
    const t = await turnOn(h, route, 'd-contract header hook')
    const rec = up.since(n0)[0]
    data.hook[route] = { turnEnd: t.endReason, xKdHook: rec === undefined ? null : headerOf(rec, 'x-kd-hook'), userAgent: rec === undefined ? null : headerOf(rec, 'user-agent'), retryCount: rec === undefined ? null : headerOf(rec, 'x-stainless-retry-count') }
  }
  data.hook.listenerCalls = hookSeen
  h.evidence('header-hook', data.hook)
  h.check('H：DSH 的 llm-pi-ai/request-headers 挂钩只作用在 kimi-coding 上（x-kd-hook: kimi-coding）；forge-kimi 的请求没有这个头（探针没把挂钩接进 prepareHeaders），两边 user-agent 相同',
    data.hook['kimi-coding'].xKdHook === 'kimi-coding' && data.hook['forge-kimi'].xKdHook === null && data.hook['kimi-coding'].userAgent === data.hook['forge-kimi'].userAgent
      && hookSeen.every((x) => x.provider === 'kimi-coding'), data.hook)
  h.check('两条路由的请求都带 x-stainless-retry-count: 0', data.hook['kimi-coding'].retryCount === '0' && data.hook['forge-kimi'].retryCount === '0', data.hook)
  return data
}
