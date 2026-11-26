// poc/grok-live-dsh：只经 DSH 自己的网页界面，用一个已在面板里登录的真 Grok 账号，把插件的 Grok 路由（forge-grok）走一遍。
// 不读任何凭据文件，不直接连 xAI；模型请求全部由 DSH → 插件发出，本脚本只点网页、读插件的 HTTP 路由和本机 /proc。
//
// 用法（每一步单独跑一次；每次起一个新的无头 Chromium，会话状态在 DSH 服务端）：
//   DSH_COOKIE_JAR=<curl 格式的 cookie 文件> node poc/grok-live-dsh.mjs <步骤> [参数]
//
//   probe                    只读：工作区、模型选择器、侧栏会话行、输入框都找得到吗（不发请求、不选模型）
//   baseline                 记基线：dsh web 进程的 RSS 与对外 TCP 连接、/inventory /models /describe、DSH 日志行数、缺省模型
//   start                    新会话屏：选工作区 GROK_WS → 打开模型选择器记下列表 → 选 GROK_MODEL → 发请求 A（回一个词）
//   ask <标签> <提示词> [--cost n]   在测试会话里再发一条（B：一次工具往返，cost 2；C：追问，cost 1）
//   cancel [次数] [标签]     取消系列：要长输出，等到文字在流，点「停止生成」，查输入框立刻可用；前后与空闲 60 秒后各记一次 RSS 与连接
//   view [标签]              只读：打开测试会话，展开最后一轮（思考、工具），截图并打印
//   after                    /inventory 再读一次、dsh web 进程、DSH 日志自基线以来的新行（打码）
//   sessionlog               只读解析测试会话的事件日志（~/.dsh/sessions/<工作区>/<会话>/session.v4.jsonl.zstd）：
//                            每一步的路由、内容块、finish、usage、回放项，以及一共发了几次模型请求
//   restore                  在新会话屏把模型选回基线时的缺省（含推理等级），再开一个新的新会话屏核对，并对照 profile 配置
//   archive                  在侧栏把测试会话归档（只动测试会话那一行）
//
// 2026-11-26 那次的顺序（结果见 poc/grok-live-dsh.md）：
//   probe → baseline → start → ask s3-B "Use the read tool exactly once to read hello.txt …" --cost 2
//   → ask s4-C "What was the one word you replied with in your very first answer …" --cost 1 → cancel 3 → ask s6-after "Reply with exactly one word: done"
//   → after → sessionlog → restore → archive
//
// 环境变量：
//   DSH_BASE        DSH 地址，缺省 http://127.0.0.1:3080
//   DSH_COOKIE_JAR  curl 的 cookie 文件；只交给浏览器和本机的 HTTP 请求，不打印
//   DSH_LOG         dsh web 的输出日志（after 用来取新行；可不给）
//   GROK_WS         测试会话的工作区（一个空目录，start 会建它并放一个 hello.txt 给请求 B 读），缺省 <OUT>/ws
//   DSH_PROFILE_DIR web profile 的目录（restore 只读其中的 cordis.patch.yml 核对缺省模型），缺省 ~/.dsh/profiles/web
//   GROK_MODEL      选哪个 Grok 模型，缺省 grok-4.7-build-fast（目录里最便宜的一档）
//   GROK_LIVE_OUT   截图、时间线与 state.json 放哪里，缺省 poc/out/grok-live-dsh
//   GROK_BUDGET     模型请求上限，缺省 16
//   FORGE_REPO      仓库根目录（找 tools/panel-shots/browser.mjs），缺省本文件的上一级
//
// 预算：账号是用户自己的订阅。每一步先把「这一步最多会发几个模型请求」加到 state.json 的计数上，超过 GROK_BUDGET 就拒绝执行。
//   start 记 2（请求 A + DSH 用会话的路由生成标题的那一次），ask 按 --cost，cancel 每次记 1。
//   实际发了几次以 sessionlog 数出来的为准：每个 assistant/message 是一步 = 一次请求，标题请求记成 session/title-llm-request，
//   失败后重试的尝试记成 assistant/attempt。
//   cancel 认「文字在流」是数「这一次的提示词之后」出现的数字个数（≥ 60），不是数行：DSH 按 Markdown 渲染，单个换行显示成空格。
//   第一版按行数，一次都没认出来，6 次请求全部跑完（每次约 8K 输出 token、30 多秒）——这正是预算要按步骤记账的原因。
//   一次没点到「停止生成」（请求已经自己跑完），系列就停下，不再接着花请求。
//
// 已知的 DSH 行为：在任何会话里选模型，都会顺手把它存成新会话的缺省模型（session-controller 的 selectModel → agentDefaultModel.saveSelection）。
//   从「模型」一页选模型时不带推理等级，存下的缺省会丢掉 reasoningEffort；点一个已经选中的推理等级，界面只关菜单、不保存。
//   restore 因此先选模型，再「点一个别的等级 → 点回目标等级」，让缺省连同 reasoningEffort 一起存回去；
//   最后对照 profile 配置（DSH_PROFILE_DIR/cordis.patch.yml 里 agent-default-model 那一段，只读）与另开的新会话屏上的文字。
//   baseline 记下原来的缺省，测完一定要跑 restore。
//
// 会话不在网页地址里：之后的步骤都是打开首页、点侧栏里测试会话那一行（state.json 的 sessionId）。
// 每次打开首页、而工作区里没有空白会话时，DSH 会建一个空白的「新会话」，测完会留在侧栏里。
//
// 截图里可能有账号邮箱：不要转录；脚本打印的文字里邮箱只留域名。
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = process.env.FORGE_REPO || resolve(HERE, '..')
const { launch, mask } = await import(pathToFileURL(join(REPO, 'tools/panel-shots/browser.mjs')).href)

const BASE = (process.env.DSH_BASE || 'http://127.0.0.1:3080').replace(/\/$/, '')
const JAR = process.env.DSH_COOKIE_JAR
const OUT = process.env.GROK_LIVE_OUT || join(REPO, 'poc', 'out', 'grok-live-dsh')
const SHOTS = join(OUT, 'shots')
const WS = process.env.GROK_WS || join(OUT, 'ws')
const MODEL = process.env.GROK_MODEL || 'grok-4.7-build-fast'
const ROUTE = 'forge-grok'
const BUDGET = Number(process.env.GROK_BUDGET) || 16
const STATE_FILE = join(OUT, 'state.json')
mkdirSync(SHOTS, { recursive: true })

const args = process.argv.slice(2)
const stage = args[0]
const flag = (name) => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1] }

// ── 状态与记录 ──────────────────────────────────────────────────────────────────
const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : { budgeted: 0, stages: [] }
const saveState = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 1))
const log = (...parts) => console.log(...parts.map((p) => mask(typeof p === 'string' ? p : JSON.stringify(p))))
function spend(cost, what) {
  if (state.budgeted + cost > BUDGET) { log(`预算不够：已记 ${state.budgeted}，这一步要 ${cost}，上限 ${BUDGET}。不执行。`); process.exit(2) }
  state.budgeted += cost
  state.stages.push({ at: new Date().toISOString(), what, cost })
  saveState()
}
const record = (name, value) => { writeFileSync(join(OUT, name), JSON.stringify(value, null, 1)); log('写入', join(OUT, name)) }

// ── /proc：RSS 与对外 TCP ───────────────────────────────────────────────────────
const TCP_STATES = { '01': 'ESTABLISHED', '02': 'SYN_SENT', '03': 'SYN_RECV', '04': 'FIN_WAIT1', '05': 'FIN_WAIT2', '06': 'TIME_WAIT', '07': 'CLOSE', '08': 'CLOSE_WAIT', '09': 'LAST_ACK', '0A': 'LISTEN', '0B': 'CLOSING' }
const addr4 = (hex) => { const [ip, port] = hex.split(':'); return { ip: ip.match(/../g).reverse().map((b) => parseInt(b, 16)).join('.'), port: parseInt(port, 16) } }
function addr6(hex) {
  const [ip, port] = hex.split(':')
  const full = ip.match(/.{8}/g).map((w) => w.match(/../g).reverse().join('')).join('')
  if (full.startsWith('00000000000000000000ffff')) return { ip: '::ffff:' + full.slice(24).match(/../g).map((b) => parseInt(b, 16)).join('.'), port: parseInt(port, 16) }
  if (full === '00000000000000000000000000000001') return { ip: '::1', port: parseInt(port, 16) }
  return { ip: full.match(/.{4}/g).join(':'), port: parseInt(port, 16) }
}
const isLocal = (ip) => ip.startsWith('127.') || ip === '::1' || ip.startsWith('::ffff:127.') || ip === '0.0.0.0' || /^0+(:0+)*$/.test(ip)

function dshPid() {
  for (const pid of readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
    try { const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' '); if (/node .*\bdsh web\b/.test(cmd)) return Number(pid) } catch {}
  }
  return null
}
function procStat(pid = dshPid()) {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8')
  const kb = (key) => Number((status.match(new RegExp(key + ':\\s+(\\d+)')) || [])[1])
  const inodes = new Set()
  let fds = 0
  for (const fd of readdirSync(`/proc/${pid}/fd`)) {
    fds += 1
    try { const m = readlinkSync(`/proc/${pid}/fd/${fd}`).match(/^socket:\[(\d+)\]$/); if (m) inodes.add(m[1]) } catch {}
  }
  const external = []
  for (const [file, parse] of [['tcp', addr4], ['tcp6', addr6]]) {
    let rows = []
    try { rows = readFileSync(`/proc/${pid}/net/${file}`, 'utf8').trim().split('\n').slice(1) } catch {}
    for (const row of rows) {
      const cols = row.trim().split(/\s+/)
      if (!inodes.has(cols[9])) continue
      const remote = parse(cols[2])
      if (!isLocal(remote.ip)) external.push(`${remote.ip}:${remote.port} ${TCP_STATES[cols[3]] || cols[3]}`)
    }
  }
  return { at: new Date().toISOString(), pid, rssKb: kb('VmRSS'), hwmKb: kb('VmHWM'), fds, socketFds: inodes.size, externalTcp: external.length, external }
}

// ── 插件的 HTTP 路由（同一份 cookie） ───────────────────────────────────────────
function cookieHeader() {
  return readFileSync(JAR, 'utf8').split('\n').map((l) => l.replace(/^#HttpOnly_/, '')).filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split('\t')).filter((c) => c[5] && c[6]).map((c) => `${c[5]}=${c[6]}`).join('; ')
}
async function route(path) {
  const response = await fetch(`${BASE}/api/subscription/${path}`, { headers: { cookie: cookieHeader() }, signal: AbortSignal.timeout(30_000) })
  return response.json()
}
async function grokSnapshot() {
  const [inventory, models] = await Promise.all([route('inventory'), route('models')])
  const grok = inventory.providers?.find((p) => p.id === 'grok')
  return {
    at: inventory.at,
    accounts: (grok?.accounts ?? []).map((a) => ({
      accountId: a.accountId, plan: a.plan, state: a.state, needsLogin: a.needsLogin, windows: a.windows, balances: a.balances,
      cooldownUntil: a.cooldownUntil, quotaSource: a.quotaSource, quotaError: a.quotaError, quotaErrorCode: a.quotaErrorCode, ageMs: a.ageMs,
    })),
    models: (models.providers?.find((p) => p.id === 'grok')?.models ?? []).map((m) => `${m.id}（${m.label}，${m.source}${m.enabled ? '' : '，停用'}）`),
  }
}

// ── 浏览器 ──────────────────────────────────────────────────────────────────────
function readJar(file) {
  return readFileSync(file, 'utf8').split('\n').map((l) => l.replace(/^#HttpOnly_/, '')).filter((l) => l && !l.startsWith('#'))
    .map((l) => { const [domain, , path, secure, expires, name, value] = l.split('\t'); return { name, value, domain, path, secure: secure === 'TRUE', httpOnly: true, expires: Number(expires) > 0 ? Number(expires) : -1 } })
    .filter((c) => c.name && c.value)
}
async function openPage(path = '/') {
  const handle = await launch({})
  await handle.context.addCookies(readJar(JAR))
  const { page } = handle
  await page.goto(BASE + path, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(3000)
  for (let round = 0; round < 4; round += 1) {
    const labelled = page.locator('[role=dialog] button[aria-label="关闭"]').first()
    const dialog = (await labelled.count()) ? labelled : page.locator('[role=dialog] button').filter({ hasText: /^(继续|关闭|知道了|跳过)$/ }).first()
    if (!(await dialog.count())) break
    await dialog.click().catch(() => {}); await page.waitForTimeout(500)
  }
  const shot = async (name) => { await page.screenshot({ path: join(SHOTS, name + '.png') }); log('截图', join(SHOTS, name + '.png')) }
  return { ...handle, shot }
}
const trigger = (page) => page.locator('button[aria-label^="选择模型"]').first()
const triggerLabel = async (page) => (await trigger(page).count()) ? trigger(page).getAttribute('aria-label') : null
const textbox = (page) => page.locator('[role=textbox]').last()
const sendButton = (page) => page.locator('button[aria-label="发送消息"]').first()
const stopButton = (page) => page.locator('button[aria-label="停止生成"]').first()
// [data-chat-turn] 是对话里的一行（用户气泡、过程摘要、回答、页脚各一行），不是一整轮：取最后几行拼起来。
const lastTurnText = (page, rows = 3) => page.evaluate((n) => [...document.querySelectorAll('[data-chat-turn]')].slice(-n).map((el) => el.innerText).join('\n'), rows)

async function ensureWorkspace(page, shot) {
  const label = await page.locator('button[aria-label="选择工作区"]').first().innerText().catch(() => '')
  if (label.trim() === WS.split('/').pop()) return
  await page.locator('button[aria-label="选择工作区"]').first().click()
  await page.waitForTimeout(1200)
  await page.locator('button[aria-label="编辑路径"]').first().click()
  await page.waitForTimeout(300)
  const input = page.locator('input[aria-label="编辑路径"]').first()
  await input.fill(WS)
  await input.press('Enter')
  await page.waitForTimeout(1500)
  await shot('s1-workspace-picker')
  await page.locator('[role=dialog] button').filter({ hasText: /^打开$/ }).first().click()
  await page.waitForTimeout(2500)
}

/** 打开模型选择器的「模型」一页，返回所有条目（路由 / 模型 / 显示文字 / 是否选中）。 */
async function openModelPane(page) {
  await trigger(page).click()
  await page.waitForTimeout(1000)
  const cell = page.locator('[data-model-menu] button[role=menuitem]').filter({ hasText: /^模型/ }).first()
  if (await cell.count()) { await cell.click(); await page.waitForTimeout(1200) }
  return page.locator('[data-model-menu] [role=menuitemradio]').evaluateAll((all) => all.map((b) => {
    const s = b.querySelector('[data-provider-id]')
    return { provider: s?.getAttribute('data-provider-id'), model: s?.getAttribute('data-model-id'), text: (b.textContent || '').trim().replace(/\s+/g, ' '), checked: b.getAttribute('aria-checked') === 'true' }
  }))
}
async function rootMenu(page) {
  await trigger(page).click()
  await page.waitForTimeout(1000)
  const items = await page.locator('[data-model-menu] button[role=menuitem]').evaluateAll((all) => all.map((b) => (b.textContent || '').trim().replace(/\s+/g, ' ')))
  return items
}
async function closeMenus(page) { for (let i = 0; i < 3; i += 1) { await page.keyboard.press('Escape'); await page.waitForTimeout(250) } }
async function selectModel(page, provider, model) {
  await openModelPane(page)
  await page.locator(`[data-model-menu] [role=menuitemradio]:has([data-provider-id="${provider}"][data-model-id="${model}"])`).first().click()
  await page.waitForTimeout(1500)
  await closeMenus(page)
}
async function selectEffort(page, label) {
  const items = await rootMenu(page)
  const cell = page.locator('[data-model-menu] button[role=menuitem]').filter({ hasText: /^推理等级/ }).first()
  if (!(await cell.count())) { await closeMenus(page); return { items, efforts: null } }
  await cell.click()
  await page.waitForTimeout(1000)
  const efforts = await page.locator('[data-model-menu] [role=menuitemradio]').evaluateAll((all) => all.map((b) => `${(b.textContent || '').trim()}${b.getAttribute('aria-checked') === 'true' ? '（选中）' : ''}`))
  if (label) await page.locator('[data-model-menu] [role=menuitemradio]').filter({ hasText: new RegExp('^' + label) }).first().click()
  await page.waitForTimeout(1000)
  await closeMenus(page)
  return { items, efforts }
}

/** 在页面里装一个 MutationObserver：最后一个对话轮的文字一变就记一笔（相对时间、长度、末尾一段）。 */
async function armTimeline(page) {
  await page.evaluate(() => {
    const read = () => [...document.querySelectorAll('[data-chat-turn]')].slice(-3).map((el) => el.innerText).join('\n')
    window.__tl = []; window.__t0 = performance.now(); let last = read()
    window.__obs?.disconnect()
    window.__obs = new MutationObserver(() => {
      const s = read()
      if (s === last) return
      last = s
      if (window.__tl.length < 600) window.__tl.push({ t: Math.round(performance.now() - window.__t0), len: s.length, tail: s.slice(-120) })
      else window.__tl[599] = { t: Math.round(performance.now() - window.__t0), len: s.length, tail: s.slice(-120) }
    })
    window.__obs.observe(document.body, { subtree: true, childList: true, characterData: true })
  })
}
const readTimeline = (page) => page.evaluate(() => window.__tl ?? [])
const elapsed = (page) => page.evaluate(() => Math.round(performance.now() - window.__t0))

async function typeAndSend(page, prompt) {
  const box = textbox(page)
  await box.click()
  await page.keyboard.type(prompt, { delay: 5 })
  await page.waitForTimeout(300)
  await armTimeline(page)
  await sendButton(page).click()
}

/** 等这一轮结束：停止按钮消失、发送按钮回来；途中碰到审批卡就交给 onApproval。 */
async function waitIdle(page, { timeoutMs = 180_000, onApproval } = {}) {
  const started = Date.now()
  let sawStop = false
  while (Date.now() - started < timeoutMs) {
    const busy = await stopButton(page).isVisible().catch(() => false)
    if (busy) sawStop = true
    if (onApproval && await page.locator('text=等待审批').first().isVisible().catch(() => false)) await onApproval()
    if (!busy && (sawStop || Date.now() - started > 4000) && await sendButton(page).count()) return { idle: true, ms: Date.now() - started, sawStop }
    await page.waitForTimeout(250)
  }
  return { idle: false, ms: Date.now() - started, sawStop }
}

/** 最后一个用户气泡之后的所有行：这一轮的过程摘要、回答、错误与页脚。 */
const turnRows = (page) => page.evaluate(() => {
  const rows = [...document.querySelectorAll('[data-chat-turn]')]
  let start = 0
  rows.forEach((el, i) => { if (el.querySelector('[data-message-bubble]')) start = i })
  return rows.slice(start).map((el) => ({
    text: el.innerText,
    error: [...el.querySelectorAll('[data-error]')].map((e) => e.innerText.slice(0, 400)),
    streaming: el.querySelectorAll('[data-streaming]').length,
    stepProcess: [...el.querySelectorAll('[data-step-process]')].map((e) => e.innerText.slice(0, 400)),
    turnProcess: [...el.querySelectorAll('[data-turn-process]')].map((e) => e.innerText.slice(0, 400)),
  }))
})

/** 看这一轮：文字、错误标记、过程摘要；展开过程摘要（思考、工具）；点开「用量」看提供方 / 模型与 token。 */
async function inspectTurn(page, shot, tag) {
  const info = { rows: await turnRows(page).catch((e) => [{ error: ['inspect failed ' + e] }]) }
  info.text = info.rows.map((r) => r.text).join('\n')
  info.error = info.rows.flatMap((r) => r.error)
  await shot(tag + '-turn')
  // 过程摘要（「已完成，用时…」「已停止」之类）点开，看思考与工具调用怎么显示
  const toggles = page.locator('[data-chat-turn] button').filter({ hasText: /^(已完成|已停止|已思考|正在|本轮运行失败|运行中|已中断)/ })
  const n = await toggles.count()
  if (n) {
    await toggles.last().click().catch(() => {})
    await page.waitForTimeout(800)
    const inner = page.locator('[data-chat-turn] button[aria-expanded="false"]:not([aria-haspopup])')
    for (let i = 0; i < Math.min(await inner.count(), 6); i += 1) await inner.nth(i).click().catch(() => {})
    await page.waitForTimeout(800)
    await shot(tag + '-expanded')
    info.expandedText = (await turnRows(page).catch(() => [])).map((r) => r.text).join('\n')
  }
  const usage = page.locator('[data-chat-turn] button').filter({ hasText: /^用量/ }).last()
  if (await usage.count()) {
    await usage.click()
    await page.waitForTimeout(700)
    info.usage = await page.locator('[role=dialog][aria-label="本轮用量"]').first().innerText().catch(() => null)
    await shot(tag + '-usage')
    await usage.click().catch(() => {})
    await page.waitForTimeout(300)
  } else info.usage = '（这一轮没有「用量」按钮）'
  info.footer = await page.locator('[data-composer-stat]').evaluateAll((all) => all.map((e) => e.innerText).join(' · ')).catch(() => '')
  return info
}
const inputUsable = async (page) => ({
  stopVisible: await stopButton(page).isVisible().catch(() => false),
  sendPresent: (await sendButton(page).count()) > 0,
  textboxEditable: await textbox(page).getAttribute('contenteditable').catch(() => null),
  textboxDisabled: await textbox(page).getAttribute('aria-disabled').catch(() => null),
  spinners: await page.locator('[data-streaming="true"], [aria-busy="true"]').count(),
})

/** 网页地址里没有会话：打开首页后点侧栏里测试会话那一行。 */
async function openSession() {
  if (!state.sessionId) throw new Error('state.json 里没有 sessionId：先跑 start')
  const handle = await openPage('/')
  const row = handle.page.locator(`[data-row-key="session:${state.sessionId}"]`).first()
  if (!(await row.count())) throw new Error('侧栏里找不到测试会话 ' + state.sessionId)
  await row.click()
  await handle.page.waitForTimeout(3000)
  return handle
}

const SESSIONS_ROOT = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions')
/** 测试工作区的会话目录：DSH 把工作区路径里的 / 换成 -，前后各加一个 -。 */
const wsSessionsDir = () => join(SESSIONS_ROOT, '-' + WS.replace(/\//g, '-') + '--')
/** 侧栏里选中的那一行；拿不到就取测试工作区里最新的会话目录。 */
async function currentSessionId(page) {
  const selected = await page.locator('[data-row-key^="session:"]').evaluateAll((all) => all
    .filter((el) => el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current') || el.querySelector('[aria-current]'))
    .map((el) => el.getAttribute('data-row-key').slice('session:'.length)))
  if (selected.length === 1) return selected[0]
  const dir = wsSessionsDir()
  if (!existsSync(dir)) return null
  const newest = readdirSync(dir).filter((d) => d.startsWith('session-'))
    .map((d) => ({ d, m: statSync(join(dir, d)).mtimeMs })).sort((a, b) => b.m - a.m)[0]
  return newest?.d ?? null
}

/** 只读解析测试会话的事件日志：每种事件几条、模型请求与失败。 */
function sessionLog() {
  if (!state.sessionId) return { error: 'state.json 里没有 sessionId' }
  const file = join(wsSessionsDir(), state.sessionId, 'session.v4.jsonl.zstd')
  if (!existsSync(file)) return { error: '找不到测试会话的日志', file }
  const lines = zstdDecompressSync(readFileSync(file)).toString().trim().split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  const counts = {}
  for (const e of lines) counts[e.type] = (counts[e.type] || 0) + 1
  // 每个 assistant/message 是一步 = 一次模型请求；失败重试的尝试记成 assistant/attempt；标题请求另记 session/title-llm-request
  const steps = lines.filter((e) => e.type === 'assistant/message').map((e) => {
    const m = e.data.message
    const finish = (e.data.stream ?? []).find((s) => s.chunk?.type === 'finish')?.chunk.reason
    return `t${e.data.turn}s${e.data.step} ${m.source?.provider}/${m.source?.model} 块[${m.content.map((b) => b.type + (b.text ? ':' + b.text.length : '')).join(',')}]`
      + ` finish=${finish ? finish.kind : '（无：被停下）'} usage=${e.data.usage ? `${e.data.usage.inputTokens}+${e.data.usage.cacheReadTokens ?? 0}缓存/${e.data.usage.outputTokens}出(推理${e.data.usage.reasoningTokens ?? 0})` : '无'}`
      + ` 回放项=${(m.source?.replayState?.response?.items ?? []).map((i) => i.type + (i.summary?.length ? '+摘要' : '') + (i.encrypted_content ? '+加密' : '')).join(',') || '无'}`
  })
  const attempts = counts['assistant/attempt'] ?? 0
  const titles = counts['session/title-llm-request'] ?? 0
  return {
    file, events: lines.length, counts,
    modelRequests: { steps: steps.length, failedAttempts: attempts, titles, total: steps.length + attempts + titles },
    steps,
    turnEnds: lines.filter((e) => e.type === 'turn/end').map((e) => `t${e.data.turn} ${JSON.stringify(e.data.reason)}`),
    failures: lines.filter((e) => /error|fail|retry|attempt/i.test(e.type)).map((e) => mask(JSON.stringify({ seq: e.seq, type: e.type, data: e.data })).slice(0, 600)),
  }
}

/** 只读：profile 配置里 agent-default-model 那一段的 provider / model / reasoningEffort（DSH_PROFILE_DIR，缺省 ~/.dsh/profiles/web）。 */
function savedDefault() {
  const file = join(process.env.DSH_PROFILE_DIR || join(homedir(), '.dsh', 'profiles', 'web'), 'cordis.patch.yml')
  if (!existsSync(file)) return '（没有 cordis.patch.yml）'
  const lines = readFileSync(file, 'utf8').split('\n')
  const start = lines.findIndex((l) => /id:\s*agent-default-model/.test(l))
  if (start === -1) return '（配置里没有 agent-default-model）'
  const block = []
  for (const l of lines.slice(start + 1)) { if (/^- /.test(l)) break; const m = l.match(/^\s+(provider|model|reasoningEffort):\s*(.+)$/); if (m) block.push(`${m[1]}=${m[2]}`) }
  return block.join(' ')
}

// ── 步骤 ────────────────────────────────────────────────────────────────────────
if (!JAR && stage !== 'sessionlog') { log('要 DSH_COOKIE_JAR'); process.exit(2) }

if (stage === 'baseline') {
  const proc = procStat()
  const grok = await grokSnapshot()
  const describe = await route('describe')
  const logLines = process.env.DSH_LOG && existsSync(process.env.DSH_LOG) ? readFileSync(process.env.DSH_LOG, 'utf8').split('\n').length : null
  const { browser, page, shot } = await openPage('/')
  await shot('s0-home')
  const defaultLabel = await triggerLabel(page)
  await browser.close()
  state.baseline = { proc, grok, warnings: describe.warnings, logLines, defaultLabel, savedDefault: savedDefault() }
  saveState()
  record('s0-baseline.json', state.baseline)
  log(state.baseline)
} else if (stage === 'start') {
  if (state.sessionId) { log('已经有测试会话了：', state.sessionId); process.exit(2) }
  mkdirSync(WS, { recursive: true })
  if (!existsSync(join(WS, 'hello.txt'))) writeFileSync(join(WS, 'hello.txt'), 'marker: blue-kite-42\n')
  const { browser, page, shot, problems } = await openPage('/')
  await ensureWorkspace(page, shot)
  await shot('s1-new-session')
  const before = await triggerLabel(page)
  log('选模型前，选择器显示：', before)
  const listed = await openModelPane(page)
  await shot('s1-picker')
  log('选择器里的条目：', listed)
  await closeMenus(page)
  if (!listed.some((m) => m.provider === ROUTE && m.model === MODEL)) { log(`选择器里没有 ${ROUTE}/${MODEL}，停下`); await browser.close(); process.exit(3) }
  await selectModel(page, ROUTE, MODEL)
  const after = await triggerLabel(page)
  log('选了之后，选择器显示：', after)
  const root = await selectEffort(page, null)
  log('选了之后的根菜单：', root)
  await shot('s1-selected')
  spend(2, `start: 请求 A（${MODEL}）+ 标题`)
  const prompt = 'Reply with exactly one word: pineapple'
  await typeAndSend(page, prompt)
  const done = await waitIdle(page, { timeoutMs: 120_000 })
  const timeline = await readTimeline(page)
  await page.waitForTimeout(1500)
  state.sessionId = await currentSessionId(page)
  saveState()
  const turn = await inspectTurn(page, shot, 's2-A')
  record('s2-A.json', { prompt, before, after, listed, root, done, timeline, turn, sessionId: state.sessionId, problems: [...new Set(problems)] })
  log({ done, firstChanges: timeline.slice(0, 12), turnText: turn.text, usage: turn.usage, sessionId: state.sessionId })
  await browser.close()
} else if (stage === 'ask') {
  const tag = args[1]; const prompt = args[2]; const cost = Number(flag('--cost') || 1)
  if (!tag || !prompt) { log('ask <标签> <提示词> [--cost n]'); process.exit(2) }
  const { browser, page, shot, problems } = await openSession()
  log('会话里选择器显示：', await triggerLabel(page))
  spend(cost, `ask ${tag}`)
  const approvals = []
  await typeAndSend(page, prompt)
  const done = await waitIdle(page, {
    timeoutMs: 180_000,
    onApproval: async () => {
      const card = await page.locator('text=等待审批').first().locator('xpath=ancestor::*[.//button][1]').innerText().catch(() => '')
      approvals.push(mask(card).slice(0, 600))
      await shot(`${tag}-approval-${approvals.length}`)
      // 只批准测试工作区里的只读动作；别的一律拒绝
      const readOnly = /hello\.txt|grok-live\/ws/.test(card) && /(read|Read|读取|list|ls|glob|Glob)/.test(card) && !/(write|Write|edit|Edit|rm |删除|写入)/.test(card)
      const button = page.locator('button').filter({ hasText: readOnly ? /^允许一次$/ : /^拒绝$/ }).first()
      approvals.push(readOnly ? '批准（只读、在测试工作区内）' : '拒绝')
      await button.click().catch((e) => approvals.push('点不了：' + e))
      await page.waitForTimeout(800)
    },
  })
  const timeline = await readTimeline(page)
  const turn = await inspectTurn(page, shot, tag)
  record(`${tag}.json`, { prompt, done, approvals, timeline, turn, problems: [...new Set(problems)] })
  log({ done, approvals, firstChanges: timeline.slice(0, 10), turnText: turn.text, usage: turn.usage, errors: turn.error })
  await browser.close()
} else if (stage === 'cancel') {
  const times = Number(args[1] || 6)
  const tag = args[2] || 's5-cancel'
  const { browser, page, shot, problems } = await openSession()
  const before = procStat()
  log('系列前：', before)
  const rounds = []
  for (let i = 1; i <= times; i += 1) {
    spend(1, `${tag} ${i}`)
    const marker = `(round ${i})`
    await typeAndSend(page, `Count from 1 to 3000, one number per line, no other text. ${marker}`)
    // 只看「最后一个用户气泡、而且是这一次的提示词」之后的行；Markdown 把单换行渲染成空格，所以按数字个数算，不按行算
    let streamingAt = null; let preview = ''; let midProc = null
    const started = Date.now()
    while (Date.now() - started < 60_000) {
      const seen = await page.evaluate((m) => {
        const rows = [...document.querySelectorAll('[data-chat-turn]')]
        let s = -1
        rows.forEach((el, k) => { if (el.querySelector('[data-message-bubble]')) s = k })
        if (s === -1 || !rows[s].innerText.includes(m)) return null
        return rows.slice(s + 1).map((el) => el.innerText).join('\n')
      }, marker)
      const numbers = seen?.match(/\b\d{1,4}\b/g) ?? []
      if (numbers.length >= 60 && await stopButton(page).isVisible().catch(() => false)) {
        streamingAt = await elapsed(page); preview = seen.slice(-60); midProc = procStat(); break
      }
      if (Date.now() - started > 5000 && !(await stopButton(page).isVisible().catch(() => false))) break
      await page.waitForTimeout(100)
    }
    const stopClickAt = await elapsed(page)
    const clicked = await stopButton(page).click({ timeout: 2000 }).then(() => true, (e) => 'stop 点不了：' + String(e).split('\n')[0].slice(0, 120))
    await shot(`${tag}-${i}-clicked`)
    let idleAfterMs = null
    for (let w = 0; w < 50; w += 1) {
      await page.waitForTimeout(100)
      if (!(await stopButton(page).isVisible().catch(() => false)) && await sendButton(page).count()) { idleAfterMs = (w + 1) * 100; break }
    }
    const usable = await inputUsable(page)
    const afterStop = procStat()
    await page.waitForTimeout(2500)
    const afterStop3s = procStat()
    await shot(`${tag}-${i}-stopped`)
    const tail = (await lastTurnText(page)).slice(-200)
    const tl = await readTimeline(page)
    rounds.push({ i, streamingAtMs: streamingAt, stopClickAtMs: stopClickAt, clicked, idleAfterMs, usable, preview, tail,
      externalMid: midProc?.external ?? null, externalAfterStop: afterStop.external, externalAfterStop3s: afterStop3s.external, rssMidKb: midProc?.rssKb ?? null, rssAfterStop3sKb: afterStop3s.rssKb, lastChange: tl[tl.length - 1] })
    log(`第 ${i} 次：`, rounds[rounds.length - 1])
    if (clicked !== true) { log('这一次没能在流的途中点到「停止生成」，系列停在这里（不再多花请求）'); break }
  }
  const rightAfter = procStat()
  log('系列刚结束：', rightAfter)
  await browser.close()
  await new Promise((r) => setTimeout(r, 60_000))
  const idle60 = procStat()
  log('空闲 60 秒后：', idle60)
  record(`${tag}.json`, { before, rounds, rightAfter, idle60, problems: [...new Set(problems)] })
} else if (stage === 'after') {
  const grok = await grokSnapshot()
  const proc = procStat()
  let newLog = null
  if (process.env.DSH_LOG && existsSync(process.env.DSH_LOG)) {
    const lines = readFileSync(process.env.DSH_LOG, 'utf8').split('\n')
    newLog = lines.slice((state.baseline?.logLines ?? 1) - 1).map((l) => mask(l).replace(/token=[^&\s]+/g, 'token=<打码>'))
  }
  record('s7-after.json', { grok, proc, newLog, baselineGrok: state.baseline?.grok })
  log({ grok, proc })
  log('DSH 日志新行：\n' + (newLog ?? ['（没给 DSH_LOG）']).join('\n'))
} else if (stage === 'restore') {
  const wanted = flag('--label') || state.baseline?.defaultLabel
  const provider = flag('--provider') || 'deepseek-account'
  const model = flag('--model') || 'deepseek-flash'
  const effort = flag('--effort') || 'High'
  const { browser, page, shot } = await openPage('/')
  await ensureWorkspace(page, shot)
  log('新会话屏，恢复前：', await triggerLabel(page))
  log('存档里的缺省，恢复前：', savedDefault())
  await selectModel(page, provider, model)
  // 从「模型」一页选模型时不带推理等级，存下的缺省就没有 reasoningEffort；而点一个已经选中的等级界面只关菜单、不保存。
  // 所以要是目标等级已经是选中的，先点一个别的等级，再点回目标，让它带着 reasoningEffort 存一次。
  let efforts = await selectEffort(page, null)
  log('选了模型之后的推理等级：', efforts)
  if (efforts.efforts?.some((e) => e === `${effort}（选中）`)) {
    const other = efforts.efforts.find((e) => !e.endsWith('（选中）')).replace(/（选中）$/, '')
    await selectEffort(page, other)
    await page.waitForTimeout(800)
  }
  efforts = await selectEffort(page, effort)
  await page.waitForTimeout(1500)
  log('恢复后：', await triggerLabel(page), '；推理等级一页：', efforts)
  await shot('s7-restore-done')
  await browser.close()
  await new Promise((r) => setTimeout(r, 1500))
  log('存档里的缺省，恢复后：', savedDefault())
  const fresh = await openPage('/')
  await fresh.page.waitForTimeout(1500)
  const label = await triggerLabel(fresh.page)
  await fresh.shot('s7-restore-verify')
  await fresh.browser.close()
  log('另开的新会话屏显示：', label, label === wanted ? '（与基线一致）' : `（基线是：${wanted}）`)
  state.restore = { label, wanted, same: label === wanted, saved: savedDefault(), savedBaseline: state.baseline?.savedDefault ?? null }
  log('存档核对：', state.restore.saved, state.restore.savedBaseline === null ? '' : state.restore.saved === state.restore.savedBaseline ? '（与基线一致）' : `（基线是：${state.restore.savedBaseline}）`)
  saveState()
} else if (stage === 'archive') {
  // 侧栏的会话行悬停时有「归档会话」按钮；只动测试会话这一行
  if (!state.sessionId) { log('state.json 里没有 sessionId'); process.exit(2) }
  const { browser, page, shot } = await openPage('/')
  const row = page.locator(`[data-row-key="session:${state.sessionId}"]`).first()
  if (!(await row.count())) { log('侧栏里没有测试会话那一行（可能已经归档）'); await browser.close(); process.exit(0) }
  await row.hover()
  await page.waitForTimeout(500)
  await shot('s7-archive-hover')
  const button = row.locator('button[aria-label="归档会话"]').first()
  if (!(await button.count())) { log('这一行上没有「归档会话」按钮；行里的按钮：', await row.locator('button').evaluateAll((all) => all.map((b) => b.getAttribute('aria-label') || b.textContent))); await browser.close(); process.exit(3) }
  await button.click()
  await page.waitForTimeout(1500)
  const confirm = page.locator('[role=dialog] button').filter({ hasText: /^停止并归档$/ }).first()
  if (await confirm.count()) { log('出现了「停止并归档」确认（会话里还有在跑的工作）——不点，停下'); await shot('s7-archive-confirm'); await browser.close(); process.exit(3) }
  await shot('s7-archive-done')
  log('归档之后侧栏里还有这一行吗：', await page.locator(`[data-row-key="session:${state.sessionId}"]`).count())
  log('侧栏会话行：', await page.locator('[data-row-key^="session:"]').evaluateAll((all) => all.map((el) => `${el.getAttribute('data-row-key')} ${el.innerText.replace(/\s+/g, ' ').slice(0, 40)}`)))
  await browser.close()
  state.archived = true
  saveState()
} else if (stage === 'view') {
  // 只读：打开测试会话，展开最后一轮，截图并打印（不发请求）
  const { browser, page, shot } = await openSession()
  log('选择器：', await triggerLabel(page))
  const info = await inspectTurn(page, shot, 'view-' + (args[1] || 'last'))
  log(info)
  log('整页对话：\n' + (await page.evaluate(() => [...document.querySelectorAll('[data-chat-turn]')].map((el) => el.innerText).join('\n---\n'))).slice(-3000))
  await browser.close()
} else if (stage === 'probe') {
  // 只读：看选择器、侧栏会话行、输入框是不是都找得到（不发请求、不选模型）
  const { browser, page, shot } = await openPage('/')
  await ensureWorkspace(page, shot)
  log('选择器：', await triggerLabel(page))
  log('侧栏会话行：', await page.locator('[data-row-key^="session:"]').evaluateAll((all) => all.map((el) => ({ key: el.getAttribute('data-row-key'), selected: el.getAttribute('aria-selected'), current: el.getAttribute('aria-current'), text: el.innerText.slice(0, 40) }))))
  log('输入框：', await page.locator('[role=textbox]').evaluateAll((all) => all.map((el) => ({ aria: el.getAttribute('aria-label'), ce: el.getAttribute('contenteditable'), disabled: el.getAttribute('aria-disabled') }))))
  log('发送 / 停止：', await sendButton(page).count(), await stopButton(page).count())
  log('当前会话：', await currentSessionId(page))
  await shot('probe')
  await browser.close()
} else if (stage === 'sessionlog') {
  log(sessionLog())
} else {
  log('步骤：baseline | start | ask <标签> <提示词> [--cost n] | cancel [次数] | after | restore | archive | sessionlog')
  process.exit(2)
}
