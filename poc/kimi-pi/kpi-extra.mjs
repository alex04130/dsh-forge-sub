// kpi-extra：出内容前失败的另外三种样子（k-error-shapes）。只跑 forge-kimi，自带路由不参与。
//   X1  A 回 HTTP 200，SSE 里在任何内容块之前就报额度错误；B 正常 → 换不换 key、在不在同一次 stream() 里重发
//   X2  A 回 429，正文是 {"code","message"}，没有 {"error":{…}} 外壳 → pi 交出的 errorMessage 是什么，探针认不认额度
//   X3  A 回 429，正文是纯文字 → 同上
// 状态码与正文都是编的样本，不是 Kimi 的真实回答。假上游在沙箱回环 3231 上，key 是编的。
import { createServer } from 'node:http'
import { turnOn, probe, KIMI_CODING_PATCH, NO_TITLE_PATCH, PROBE_LINK, ENV, KEY_LABEL, UPSTREAM_PORT } from './kpi-lib.mjs'

export const meta = {
  id: 'kpi-extra', item: 'k-error-shapes', title: '出内容前失败的另外三种样子：200 后流里报额度；429 正文没有 error 外壳；429 纯文字', timeoutMs: 120_000,
  profile: { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH], links: [PROBE_LINK] },
  env: ENV,
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const chunk = (choice) => ({ id: 'kpi-extra', object: 'chat.completion.chunk', created: 1764900000, model: 'kimi-for-coding', choices: [{ index: 0, ...choice }] })

function okSse(res, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(`data: ${JSON.stringify(chunk({ delta: { role: 'assistant', content: '' }, finish_reason: null }))}\n\n`)
  res.write(`data: ${JSON.stringify(chunk({ delta: { content: text }, finish_reason: null }))}\n\n`)
  res.write(`data: ${JSON.stringify(chunk({ delta: {}, finish_reason: 'stop', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }))}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

export async function run(h) {
  const records = []
  let plan = () => ({ ok: 'ok' })
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* 读完请求体 */ }
    const key = (req.headers.authorization ?? '').replace(/^Bearer /, '')
    const label = KEY_LABEL[key] ?? 'other'
    const answer = plan(label)
    records.push({ key: label, answer: Object.keys(answer)[0] })
    if (answer.ok) return okSse(res, answer.ok)
    if (answer.sseErrorBeforeContent) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify(chunk({ delta: { role: 'assistant', content: '' }, finish_reason: null }))}\n\n`)
      await sleep(20)
      res.write(`data: ${JSON.stringify({ error: answer.sseErrorBeforeContent })}\n\n`)
      res.end()
      return
    }
    res.writeHead(answer.http.status, { 'content-type': answer.http.contentType })
    res.end(answer.http.body)
  })
  await new Promise((resolve) => server.listen(UPSTREAM_PORT, '127.0.0.1', resolve))
  h.defer(() => new Promise((resolve) => server.close(() => resolve())))
  const control = probe()
  const data = {}

  async function caseRun(label, planFn) {
    control.pool.set('A', `kpi-extra ${label}: start on A`)
    control.reset()
    records.length = 0
    plan = planFn
    const t = await turnOn(h, 'forge-kimi', `kpi-extra ${label}`)
    const out = {
      turnEnd: t.endReason,
      upstream: records.map((r) => `${r.key}:${r.answer}`),
      attempts: control.calls.flatMap((c) => c.attempts.map((a) => ({ key: a.key, status: a.status, outcome: a.outcome, piErrorMessage: a.failure?.message ?? null, dshStyleCode: a.failure?.code ?? null, decision: a.decision ?? null }))),
      currentAfter: control.pool.current(),
      dshEventTypes: t.events.map((e) => e.type).filter((x) => /retry|attempt|request\/(header|error)|assistant\/message|turn\/end/.test(x)),
    }
    data[label] = out
    return out
  }
  const switchedQuietly = (x) => x.turnEnd.kind === 'completed' && JSON.stringify(x.upstream.map((u) => u.split(':')[0])) === '["A","B"]'
    && x.attempts[0]?.decision?.action === 'switch' && x.attempts[0]?.decision?.why === 'quota' && x.currentAfter === 'B'
    && !x.dshEventTypes.some((t) => /retry|attempt|request\/error/.test(t))

  const quota = { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' }
  const x1 = await caseRun('X1-sse-error-before-content', (k) => (k === 'A' ? { sseErrorBeforeContent: quota } : { ok: 'answer from B' }))
  h.check('X1 HTTP 200 之后、出内容前流里报额度：换到 B，在同一次 stream() 里重发，这一轮完成，DSH 没看到重试', switchedQuietly(x1) && x1.attempts[0].status === 200, x1)

  const x2 = await caseRun('X2-429-no-error-envelope', (k) => (k === 'A' ? { http: { status: 429, contentType: 'application/json', body: JSON.stringify({ code: 'exceeded_current_quota_error', message: quota.message }) } } : { ok: 'answer from B' }))
  h.check('X2 429 正文没有 error 外壳：照样认出额度、换到 B 重发（pi 的 errorMessage 原样记在 data 里）', switchedQuietly(x2), x2)

  const x3 = await caseRun('X3-429-plain-text', (k) => (k === 'A' ? { http: { status: 429, contentType: 'text/plain', body: quota.message } } : { ok: 'answer from B' }))
  h.check('X3 429 正文是纯文字：照样认出额度、换到 B 重发（pi 的 errorMessage 原样记在 data 里）', switchedQuietly(x3), x3)

  h.evidence('k-error-shapes', data)
  return data
}
