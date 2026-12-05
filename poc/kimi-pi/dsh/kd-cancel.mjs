// kd-cancel：d-cancel（forge-kimi 包一层 DSH 的 pi 适配器；从上一组的 kpi-cancel.mjs 改来）。人按停止（agent.cancel({kind:'user'})）时，正在进行的上游请求被中止（假上游看到客户端先断开）。
//   C1  上游一直不回（连响应头都没有）：两条路由各一次。
//   C2  上游出了第一块内容后停住：两条路由各一次。
//   C3  forge-kimi：A 过 1.5 秒才回额度错误，停止在那之前按下 → A 的请求被中止，之后也不会有 B 的请求。
//   C4  forge-kimi：A 立刻回额度错误、换到 B，B 停住不回 → 按停止，B 的请求被中止。
import { startUpstream, turnOn, probe, KIMI_CODING_PATCH, NO_TITLE_PATCH, PROBE_LINK, env } from './kd-lib.mjs'

export const meta = {
  id: 'kd-cancel',
  item: 'd-cancel',
  title: '按停止时 forge-kimi（与 kimi-coding 对照）中止上游请求；换 key 之间按停止不再发下一把',
  timeoutMs: 200_000,
  profile: { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: env({ retry: 'zero', autoSwitch: true }),
}

const QUOTA = { httpError: { status: 429, body: { error: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } } } }

export async function run(h) {
  const data = { cases: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const control = probe()

  async function cancelCase(label, route, plan, { waitKey, afterMs = 300, watchMs = 2000 } = {}) {
    control.pool.set('A', `kd-cancel ${label}`)
    const n0 = up.records.length
    up.setPlan(plan)
    const t = await turnOn(h, route, `d-cancel (${label})`, {
      during: async (S) => {
        const target = await up.waitFor((r) => r.n > n0 && (waitKey === undefined || r.keyLabel === waitKey), 20_000)
        await h.sleep(afterMs)
        const cancelAt = Date.now()
        ;(await h.agent(S)).cancel({ kind: 'user' }, { keepInbox: true })
        return { cancelAt, targetN: target.n }
      },
    })
    await h.sleep(watchMs)
    const reqs = up.since(n0)
    const target = reqs.find((r) => r.n === t.during.targetN)
    const out = {
      label, route, turnEnd: t.endReason,
      upstream: reqs.map((r) => ({ n: r.n, key: r.keyLabel, outcome: r.outcome, clientClosedEarly: r.clientClosedEarly, closedAfterCancelMs: r.closedAt === null ? null : r.closedAt - t.during.cancelAt })),
      target: target === undefined ? null : { key: target.keyLabel, clientClosedEarly: target.clientClosedEarly, closedAfterCancelMs: target.closedAt === null ? null : target.closedAt - t.during.cancelAt },
      adapter: route === 'forge-kimi' ? control.calls.filter((c) => c.sessionId === t.sessionId).map((c) => ({ outcome: c.outcome, attempts: c.attempts.map((a) => ({ key: a.key, outcome: a.outcome, received: a.received.filter((r) => r.type === 'finish'), thrown: a.thrown, switch: a.switch })) })) : null,
      currentAfter: route === 'forge-kimi' ? control.pool.current() : null,
    }
    h.evidence(`cancel-${label}`, out)
    data.cases[label] = out
    return out
  }

  for (const route of ['kimi-coding', 'forge-kimi']) {
    const c1 = await cancelCase(`C1-${route}`, route, () => ({ stall: 'before-headers' }))
    h.check(`C1 ${route}：上游一直不回时按停止 → 这一轮 aborted，上游看到客户端断开（停止后 ${c1.target?.closedAfterCancelMs} ms）`,
      c1.turnEnd.kind === 'aborted' && c1.target?.clientClosedEarly === true && c1.upstream.length === 1, c1)
    const c2 = await cancelCase(`C2-${route}`, route, () => ({ stall: 'after-first', text: 'partial then stall' }))
    h.check(`C2 ${route}：出了第一块内容后停住时按停止 → aborted，上游看到客户端断开（停止后 ${c2.target?.closedAfterCancelMs} ms）`,
      c2.turnEnd.kind === 'aborted' && c2.target?.clientClosedEarly === true && c2.upstream.length === 1, c2)
  }
  const c3 = await cancelCase('C3-forge-before-switch', 'forge-kimi', ({ keyLabel }) => (keyLabel === 'A' ? { ...QUOTA, delayMs: 1500 } : { ok: { text: 'B should never be asked' } }), { waitKey: 'A' })
  h.check('C3 forge-kimi：A 的额度错误还没到就按停止 → A 的请求被中止，此后没有 B 的请求，当前号仍是 A',
    c3.turnEnd.kind === 'aborted' && c3.target?.clientClosedEarly === true && c3.upstream.every((u) => u.key === 'A') && control.pool.current() === 'A', c3)
  const c4 = await cancelCase('C4-forge-after-switch', 'forge-kimi', ({ keyLabel }) => (keyLabel === 'A' ? QUOTA : { stall: 'before-headers' }), { waitKey: 'B' })
  h.check('C4 forge-kimi：A 额度用尽、已在同一次 stream() 里换到 B，B 不回时按停止 → B 的请求被中止，这一轮 aborted',
    c4.turnEnd.kind === 'aborted' && c4.target?.key === 'B' && c4.target?.clientClosedEarly === true && JSON.stringify(c4.upstream.map((u) => u.key)) === '["A","B"]', c4)
  return data
}
