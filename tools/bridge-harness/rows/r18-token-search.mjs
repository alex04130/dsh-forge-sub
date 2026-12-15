// 第 18 行（方案 4.6）：令牌。放在一次运行的最后跑（前面的行起过进程、写过读数、切过号、留下了会话日志）。
// 预期：两个夹具令牌的值在 DSH 日志、插件日志、测试 home 的状态目录、会话日志、全部 /api/subscription/* 的回答里 0 处。
// 搜的范围：测试 home 整个（DSH home 即测试 HOME：状态目录、会话日志、DSH 自己的日志都在里面）、运行目录的 logs/ 与 results/plugin.log，
// 以及经真 DSH 的 web 服务取到的每一条只读或无副作用的面板路由的回答（GET 的全部，加 POST 的 refresh、pools/current、pools/sessions）。
// 只有一处不算：登录型槽目录里的 .credentials.json——那是登录账号本身（CLI 从这里读它的登录），令牌在里面是设计如此；它单独列出、不计数。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { config, panelHttp } from '../lib/inside.mjs'

export const meta = { id: 'r18-token-search', title: '第 18 行：夹具令牌的全文搜索', timeoutMs: 180_000 }

const MAX_FILE_BYTES = 64 * 1024 * 1024

/** @param {any} h */
export async function run(h) {
  const c = config()
  const needles = Object.entries(c.accounts).map(([label, a]) => ({ label, token: /** @type {any} */ (a).token }))
  const allowedFile = join(c.accounts.login.slot, '.credentials.json')
  /** @type {Array<{ where: string, token: string }>} */
  const hits = []
  let files = 0
  let bytes = 0
  const skipped = []
  /** @param {string} where @param {Buffer | string} content */
  const scan = (where, content) => {
    const text = Buffer.isBuffer(content) ? content.toString('latin1') : content
    for (const n of needles) if (text.includes(n.token)) hits.push({ where, token: n.label })
  }
  const walk = (/** @type {string} */ dir, /** @type {string} */ base) => {
    let names = []
    try { names = readdirSync(dir) } catch { return }
    for (const name of names) {
      const p = join(dir, name)
      let st
      try { st = statSync(p) } catch { continue }
      if (st.isDirectory()) { walk(p, base); continue }
      if (!st.isFile()) continue
      if (p === allowedFile) { skipped.push(relative(base, p).replace(/[0-9a-f]{8}/g, '<slot>')); continue }
      if (st.size > MAX_FILE_BYTES) { skipped.push(relative(base, p) + '（太大）'); continue }
      files += 1
      bytes += st.size
      try { scan(relative(base, p), readFileSync(p)) } catch { /* 刚删 */ }
    }
  }
  walk(h.layout.home, h.layout.home)
  walk(h.layout.logs, h.layout.logs)
  try { scan('results/plugin.log', readFileSync(join(h.layout.results, 'plugin.log'))) } catch { /* 没有 */ }

  const http = panelHttp(h)
  const answers = []
  for (const path of ['/describe', '/inventory', '/models', '/switches', '/bridge/sessions']) answers.push({ method: 'GET', path, ...(await http.get(path)) })
  answers.push({ method: 'POST', path: '/refresh', ...(await http.post('/refresh', { provider: 'claude' })) })
  answers.push({ method: 'POST', path: '/pools/current', ...(await http.post('/pools/current', { provider: 'claude' })) })
  answers.push({ method: 'POST', path: '/pools/sessions', ...(await http.post('/pools/sessions', { provider: 'claude' })) })
  // 刷新起的读数子进程写的东西也要搜到：等一会儿再把 home 搜一遍
  await h.sleep(5_000)
  walk(h.layout.home, h.layout.home)
  for (const a of answers) scan(`${a.method} /api/subscription${a.path}`, a.raw)

  h.check('面板路由都答了（HTTP 200）', answers.every((a) => a.status === 200), answers.map((a) => ({ method: a.method, path: a.path, status: a.status, bytes: a.raw.length })))
  h.check('夹具令牌的值在 DSH 与插件日志、测试 home（状态目录、会话日志）、全部面板路由的回答里 0 处', hits.length === 0, { hits, files, bytes, answers: answers.length })
  h.evidence('search', { files, bytes, answers: answers.map((a) => ({ method: a.method, path: a.path, status: a.status, bytes: a.raw.length })), notCounted: skipped, hits })
  return { hits: hits.length, files }
}
