// kd-contract（第 12 步，4.7 表 kd-contract 里不用等看门狗的几段；看门狗在 kd-watchdog.mjs）：真模块。
//   R  推理档位：两条路由都选 high、max，请求体逐字段比（reasoning_effort）；选模型不支持的 medium 两边怎样。
//   H  DSH 的 llm-pi-ai/request-headers 挂钩：登记一个往头里加 x-kd-hook 的监听，两条路由各发一次，看谁的请求带上了（forge-kimi 不接）。
//   另：每个请求都带 x-stainless-retry-count: 0（SDK 不自己重试，maxRetries 0 是 DSH 的适配器给的）。
import {
  SANDBOX, PROFILE, ENV, ROUTE, BUILTIN,
  startUpstream, installRedirect, prepare, kimiWarnings, turnOn, headerOf, headerPairs, diffHeaders, jsonDiff, normalizeBody,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-contract',
  item: '4.7 kd-contract（推理档位、请求头挂钩、SDK 不重试）',
  title: '真模块：经内层 DSH 适配器满足的约定——推理档位、请求头挂钩只作用在 kimi-coding 上、SDK 不重试',
  timeoutMs: 200_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
}

export async function run(h) {
  const data = { reasoning: {}, hook: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const f = await prepare(h, { autoSwitch: false })

  // ── R：推理档位 ──
  up.setPlan(({ keyLabel }) => ({ ok: { reasoning: 'thinking', text: `reasoning ok (${keyLabel})` } }))
  for (const effort of ['high', 'max', 'medium']) {
    const per = {}
    for (const route of [BUILTIN, ROUTE]) {
      const n0 = up.records.length
      let t
      try { t = await turnOn(h, route, `d-contract reasoning ${effort}`, { reasoningEffort: effort }) } catch (error) { t = { endReason: { thrown: String(error?.message ?? error) } } }
      const reqs = up.since(n0)
      per[route] = { turnEnd: t.endReason, upstream: reqs.length, body: reqs[0]?.body ?? null, reasoningEffortOnWire: reqs[0]?.body?.reasoning_effort ?? null, rec: reqs[0] ?? null }
    }
    const b = per[BUILTIN]
    const fk = per[ROUTE]
    data.reasoning[effort] = {
      builtin: { turnEnd: b.turnEnd, upstream: b.upstream, reasoningEffortOnWire: b.reasoningEffortOnWire },
      forge: { turnEnd: fk.turnEnd, upstream: fk.upstream, reasoningEffortOnWire: fk.reasoningEffortOnWire },
      bodyDiff: b.body === null || fk.body === null ? null : jsonDiff(normalizeBody(b.body), normalizeBody(fk.body)),
      headerDiff: b.rec === null || fk.rec === null ? null : diffHeaders(b.rec, fk.rec).diffs.map((d) => d.header),
    }
    h.evidence(`reasoning-${effort}`, data.reasoning[effort])
    if (effort !== 'medium') {
      h.check(`R-${effort}：两条路由都完成，请求体逐字段相同（含 reasoning_effort=${fk.reasoningEffortOnWire}），头只差 authorization`,
        b.turnEnd.kind === 'completed' && fk.turnEnd.kind === 'completed' && data.reasoning[effort].bodyDiff?.length === 0 && fk.reasoningEffortOnWire !== null
          && JSON.stringify(data.reasoning[effort].headerDiff) === '["authorization"]', data.reasoning[effort])
    } else {
      const mask = (x, route) => JSON.stringify(x).split(route).join('<route>')
      h.check('R-medium（模型不支持）：两条路由的结局相同（消息里的路由名换成占位之后），都是 UNSUPPORTED_REASONING_EFFORT，上游都没收到请求',
        mask(b.turnEnd, BUILTIN) === mask(fk.turnEnd, ROUTE) && b.turnEnd.error?.code === 'UNSUPPORTED_REASONING_EFFORT' && b.upstream === 0 && fk.upstream === 0, data.reasoning[effort])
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
  for (const route of [BUILTIN, ROUTE]) {
    const n0 = up.records.length
    const t = await turnOn(h, route, 'd-contract header hook')
    const rec = up.since(n0)[0]
    data.hook[route] = { turnEnd: t.endReason, xKdHook: rec === undefined ? null : headerOf(rec, 'x-kd-hook'), userAgent: rec === undefined ? null : headerOf(rec, 'user-agent'), retryCount: rec === undefined ? null : headerOf(rec, 'x-stainless-retry-count'), headerNames: rec === undefined ? null : headerPairs(rec).map(([k]) => k) }
  }
  data.hook.listenerCalls = hookSeen
  h.evidence('header-hook', data.hook)
  h.check('H：DSH 的 llm-pi-ai/request-headers 挂钩只作用在 kimi-coding 上（x-kd-hook: kimi-coding）；forge-kimi 的请求没有这个头（本模块不接 prepareHeaders），两边 user-agent 相同',
    data.hook[BUILTIN].xKdHook === BUILTIN && data.hook[ROUTE].xKdHook === null && data.hook[BUILTIN].userAgent === data.hook[ROUTE].userAgent
      && hookSeen.every((x) => x.provider === BUILTIN), data.hook)
  h.check('两条路由的请求都带 x-stainless-retry-count: 0；上游各只收到一个请求', data.hook[BUILTIN].retryCount === '0' && data.hook[ROUTE].retryCount === '0', data.hook)
  data.warnings = await kimiWarnings(f)
  h.check('整个实验里 describe() 没有 forge-kimi 的告警（内层拒绝计数为 0）', data.warnings.length === 0, data.warnings)
}
