// kd-title（第 12 步，4.7 表新的一行；预期是【推断】）：不关 session-title-llm。新会话第一轮在 forge-kimi 上：DSH 同时发主请求与
// purpose:'session-title' 的标题请求，标题没配模型时用会话自己的路由（seams README「已经知道的坑」第 1 条）。
//   1 关着自动切换：上游 2 个请求（主请求与标题请求），都用当前 key A，记下是不是并发；内层拒绝计数为 0（describe() 没有 forge-kimi 的告警）。
//     两个请求同用一把 key 各记各的观察——真模块的 observe 不交出来，看不到，只看结局：主请求完成、标题写上。
//   2 开着自动切换，两个请求都回额度用尽（A）：两个都在 B 上完成，当前 key 只换一次、切号只记一条。
// 第 14 步的计数据此算。
import {
  SANDBOX, ROUTE, KIMI_CODING_PATCH, MODULE_LINK, ENV,
  startUpstream, installRedirect, prepare, kimiWarnings, switchesFile, turnOn, sleep,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-title',
  item: '4.7 kd-title',
  title: '真模块：新会话第一轮在 forge-kimi 上，主请求与标题请求都用当前 key；开着自动切换、两个都额度用尽时都在 B 上完成，只换一次',
  timeoutMs: 200_000,
  profile: { patch: [KIMI_CODING_PATCH], links: [MODULE_LINK] },
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
}

const QUOTA = { httpError: { status: 429, body: { error: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } }, headers: { 'retry-after': '30' } } }
/** 标题请求不带工具（主请求带 standard 预设的工具）。 */
const isTitle = (body) => !Array.isArray(body?.tools) || body.tools.length === 0

export async function run(h) {
  const data = {}
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const f = await prepare(h, { autoSwitch: false })

  // ── 1 关着 ──
  {
    up.setPlan(async ({ keyLabel, body }) => { await sleep(80); return { ok: { text: isTitle(body) ? 'Kd Title Words' : `main answer key=${keyLabel}` } } })
    const n0 = up.records.length
    const t = await turnOn(h, ROUTE, 'kd-title: first turn, please answer')
    await sleep(1500)
    const reqs = up.since(n0)
    const overlap = reqs.length === 2 && reqs[0].closedAt !== null && reqs[1].at < reqs[0].closedAt
    data.off = {
      end: t.endReason, upstream: reqs.map((r) => ({ key: r.keyLabel, title: isTitle(r.body), at: r.at, closedAt: r.closedAt })), concurrent: overlap,
      sessionTitle: (await h.readSession(t.sessionId).catch(() => null))?.title ?? null,
      warnings: await kimiWarnings(f),
    }
    h.evidence('title-off', data.off)
    h.check('1 关着：新会话第一轮在 forge-kimi 上，上游 2 个请求（一个主请求、一个标题请求），都带当前 key A；这一轮完成；内层拒绝计数为 0',
      t.endReason.kind === 'completed' && reqs.length === 2 && reqs.every((r) => r.keyLabel === 'A') && reqs.filter((r) => isTitle(r.body)).length === 1 && data.off.warnings.length === 0, data.off)
    h.note(`两个请求${overlap ? '在上游重叠（并发）' : '没有重叠'}；会话标题：${JSON.stringify(data.off.sessionTitle)}`)
  }

  // ── 2 开着，两个都额度用尽 ──
  {
    await f.clearCooldown('A'); await f.clearCooldown('B'); await f.setCurrent('A'); await f.setAutoSwitch(true)
    const sw0 = switchesFile(h).filter((s) => s.by === 'auto').length
    up.setPlan(async ({ keyLabel, body }) => { await sleep(80); if (keyLabel === 'A') return QUOTA; return { ok: { text: isTitle(body) ? 'Kd Title After Switch' : `main answer key=${keyLabel}` } } })
    const n0 = up.records.length
    const t = await turnOn(h, ROUTE, 'kd-title: first turn with A exhausted')
    await sleep(1500)
    const reqs = up.since(n0)
    data.on = {
      end: t.endReason, text: t.events.filter((e) => e.type === 'assistant/message').map((e) => JSON.stringify(e.data?.message?.content ?? [])).join(''),
      upstream: reqs.map((r) => ({ key: r.keyLabel, title: isTitle(r.body), outcome: r.outcome })),
      current: await f.current(), autoSwitches: switchesFile(h).filter((s) => s.by === 'auto').slice(sw0), warnings: await kimiWarnings(f),
      sessionTitle: (await h.readSession(t.sessionId).catch(() => null))?.title ?? null,
    }
    h.evidence('title-on', data.on)
    const main = data.on.upstream.filter((u) => !u.title).map((u) => u.key)
    const title = data.on.upstream.filter((u) => u.title).map((u) => u.key)
    h.check('2 开着、两个请求都在 A 上额度用尽：主请求 A→B、标题请求 A→B，两个都在 B 上完成；上游共 4 个；当前 key 只换一次（A→B），切号只记一条；拒绝计数 0',
      t.endReason.kind === 'completed' && JSON.stringify(main) === '["A","B"]' && JSON.stringify(title) === '["A","B"]' && data.on.current === 'B' && data.on.autoSwitches.length === 1 && data.on.warnings.length === 0, data.on)
  }
}
