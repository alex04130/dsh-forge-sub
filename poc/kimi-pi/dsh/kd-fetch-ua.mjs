// kd-fetch-ua：本模块自己读 Kimi 额度（GET /coding/v1/usages）时，在 DSH 进程里线上带什么头。
// 照 providers/key/index.js 的 getJson 写法：globalThis.fetch，只给 authorization 与 accept（plugin.js 交给它的 fetch 就是 (...a) => globalThis.fetch(...a)）。
// 在普通 Node 里 fetch 缺省带 user-agent: node（复核时看到，不在 DSH 里）；这里看 DSH 进程里是不是也这样。key 是编的，上游是回环上的小服务。
import { createServer } from 'node:http'

const PORT = 3231
const FAKE_KEY = 'sk-kimi-FAKE-usages-read-3333333333333333'

export const meta = {
  id: 'kd-fetch-ua',
  item: 'd-identity',
  title: '本模块读额度的那一读：DSH 进程里 globalThis.fetch 只给 authorization 与 accept 时，线上带的头',
  timeoutMs: 60_000,
}

export async function run(h) {
  const seen = []
  const server = createServer((req, res) => {
    const pairs = []
    for (let i = 0; i < req.rawHeaders.length; i += 2) pairs.push([req.rawHeaders[i], req.rawHeaders[i + 1]])
    seen.push({ method: req.method, url: req.url, headers: pairs })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"usage":{"limit":"100","remaining":"100","resetTime":"2026-12-12T00:00:00Z"},"limits":[]}')
  })
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))
  h.defer(() => new Promise((resolve) => server.close(resolve)))
  const pluginFetch = (...args) => globalThis.fetch(...args)
  const response = await pluginFetch(`http://127.0.0.1:${PORT}/coding/v1/usages`, {
    method: 'GET',
    headers: { authorization: 'Bearer ' + FAKE_KEY, accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  })
  await response.text()
  const first = seen[0] ?? null
  const masked = first === null ? null : first.headers.map(([k, v]) => [k, k.toLowerCase() === 'authorization' ? (v === 'Bearer ' + FAKE_KEY ? 'Bearer <给的假 key>' : '<不是给的 key>') : v])
  const ua = first?.headers.find(([k]) => k.toLowerCase() === 'user-agent')?.[1] ?? null
  h.evidence('d-fetch-ua', {
    nodeVersion: process.version,
    globalFetchName: globalThis.fetch?.name ?? null,
    requests: seen.length,
    headersVerbatim: masked,
    userAgent: ua,
  })
  h.note('线上的 user-agent：' + String(ua))
  h.check('上游只收到一个请求', seen.length === 1, { requests: seen.length })
  h.check('DSH 进程里 globalThis.fetch 只给 authorization 与 accept 时，user-agent 是 Node 的缺省值 node，没有 DSH 的名字', ua === 'node', { userAgent: ua, headers: masked })
}
