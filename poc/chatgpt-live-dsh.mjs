// poc/chatgpt-live-dsh：只经 DSH 自己的网页界面，用一个已在面板里登录的真账号，把插件的一条模型路由走一遍。
// 缺省测 ChatGPT 常规登录（路由 forge-chatgpt-codex、池 codex、模型 gpt-6-luna）；路由、供应商、池、模型、档位都是参数，
// 换成 forge-grok / grok / 空池 / grok-4.7-build-fast 就是 poc/grok-live-dsh.mjs 那一次的测法。
// 不读任何凭据文件，不直接连 OpenAI / ChatGPT / xAI；模型请求全部由 DSH → 插件发出，本脚本只点网页、读插件的 HTTP 路由和本机 /proc。
//
// 用法（每一步单独跑一次；每次起一个新的无头 Chromium，会话状态在 DSH 服务端）：
//   DSH_COOKIE_JAR=<curl 格式的 cookie 文件> node poc/chatgpt-live-dsh.mjs <步骤> [参数]
//
//   probe                    只读：工作区、模型选择器、侧栏会话行、输入框（不发请求、不选模型、不换工作区）
//   baseline                 记基线：dsh web 进程的 RSS 与对外 TCP、/inventory /models /describe、DSH 日志行数与相关行、缺省模型
//   start                    新会话屏：选工作区 LIVE_WS → 记下选择器的分组与条目 → 选 LIVE_MODEL → 选档位（缺省：最低的一档）
//                            → 发请求 A（回一个词）
//   ask <标签> <提示词> [--cost n] [--expect 词]   在测试会话里再发一条（B：一次工具往返，cost 2；C：追问，cost 1）
//   cancel [次数] [标签]     停止系列：要长输出，认出数字在流，点「停止生成」；每次记流中、停止后 0.6 秒与 3 秒的对外连接，
//                            查输入框是否立刻可用；系列前、刚结束、空闲 60 秒后各记一次 RSS
//   compact                  在测试会话里输入 /compact（DSH 用会话的路由把历史做成摘要），记结果
//   view [标签]              只读：打开测试会话，展开最后一轮（思考、工具），截图并打印
//   after                    /inventory 再读一次、插件的冷却表、dsh web 进程、DSH 日志自基线以来的新行（打码）
//   sessionlog               只读解析测试会话的事件日志（~/.dsh/sessions/<工作区>/<会话>/session.v4.jsonl.zstd）：
//                            每一步的路由、内容块、finish、usage、回放项，标题与摘要请求，重试，以及一共发了几次模型请求
//   restore                  在新会话屏把模型选回基线时的缺省（含推理等级），再开一个新的新会话屏核对，并对照 profile 配置
//   archive                  在侧栏把测试会话归档（只动测试会话那一行）
//
// 2026-11-27 ChatGPT 那次的顺序（结果见 poc/chatgpt-live-dsh.md；一共 10 次模型请求，没有一次失败或重试）：
//   probe → baseline → start（gpt-6-luna，档位 Low；请求 A + 标题）
//   → ask s3-B "Use the read tool exactly once to read hello.txt in the workspace, then answer in one short sentence: what is the marker?" --cost 2 --expect amber-fox
//   → ask s4-C "What was the one word you replied with in your very first answer in this conversation? Reply with just that word." --cost 1 --expect pineapple
//   →（kill -USR1 <pid>; node poc/dsh-heap.mjs before-series）→ cancel 3 →（node poc/dsh-heap.mjs after-series）
//   → ask s6-after "Reply with exactly one word: done" --cost 1 --expect done → compact →（node poc/dsh-heap.mjs after-compact end）
//   → after → sessionlog → restore → archive
//   第一次 start 在选工作区那一步超时（已有工作区时先弹菜单，要先点「添加工作区…」），那时还没发请求；现在的 ensureWorkspace 已处理。
//
// 环境变量：
//   DSH_BASE        DSH 地址，缺省 http://127.0.0.1:3080
//   DSH_COOKIE_JAR  curl 的 cookie 文件；只交给浏览器和本机的 HTTP 请求，不打印
//   DSH_LOG         dsh web 的输出日志（baseline / after 用来取行数与新行；可不给）
//   DSH_PROFILE_DIR web profile 的目录（restore 只读其中的 cordis.patch.yml 核对缺省模型），缺省 ~/.dsh/profiles/web
//   LIVE_ROUTE      DSH 里的路由名，缺省 forge-chatgpt-codex
//   LIVE_PROVIDER   插件 /inventory 与 /models 里的供应商 id，缺省 chatgpt
//   LIVE_POOL       只看这个池里的账号（空串 = 这家全部账号），缺省 codex
//   LIVE_MODEL      选哪个模型，缺省 gpt-6-luna
//   LIVE_EFFORT     选哪一档推理（选择器上的文字，如 Low）；缺省是选择器给出的最低一档
//   LIVE_WS         测试会话的工作区（一个空目录，start 会建它并放一个 hello.txt 给请求 B 读），缺省 <LIVE_OUT>/ws
//   LIVE_MARKER     hello.txt 里的内容，缺省 marker: amber-fox-17
//   LIVE_OUT        截图、时间线与 state.json 放哪里，缺省 poc/out/chatgpt-live-dsh
//   LIVE_BUDGET     模型请求上限，缺省 16
//   LIVE_HOST_RE    日志里算「相关」的行（正则），缺省 chatgpt|codex|forge|subscription|openai|LIVE_ROUTE
//   FORGE_REPO      仓库根目录（找 tools/panel-shots/browser.mjs），缺省本文件的上一级
//
// 预算：账号是主人自己的订阅。每一步先把「这一步最多会发几个模型请求」加到 state.json 的计数上，超过 LIVE_BUDGET 就拒绝执行。
//   start 记 2（请求 A + DSH 用会话的路由生成标题的那一次），ask 按 --cost，cancel 每次记 1，compact 记 1。
//   实际发了几次以 sessionlog 数出来的为准：每个 assistant/message 是一步 = 一次请求，标题请求记成 session/title-llm-request，
//   摘要记成 compaction/summary，失败后重试的尝试记成 assistant/attempt 或 llm/retry。
//   cancel 认「文字在流」是数「这一次的提示词之后」出现的数字个数（≥ 60），不是数行：DSH 按 Markdown 渲染，单个换行显示成空格。
//   Grok 那次第一版按行数，一次都没认出来，6 次请求全部跑完——这正是预算要按步骤记账的原因。
//   一次没点到「停止生成」（请求已经自己跑完、或 45 秒内没认出数字在流），系列就停下，不再接着花请求。
//
// 已知的 DSH 行为：在任何会话里选模型，都会顺手把它存成新会话的缺省模型（session-controller 的 selectModel → agentDefaultModel.saveSelection）。
//   从「模型」一页选模型时不带推理等级，存下的缺省会丢掉 reasoningEffort（界面上换成新模型自己的缺省档，gpt-6-luna 是 Medium）；
//   点一个已经选中的推理等级，界面只关菜单、不保存。
//   restore 因此先选模型，再「点一个别的等级 → 点回目标等级」，让缺省连同 reasoningEffort 一起存回去；
//   最后对照 profile 配置（DSH_PROFILE_DIR/cordis.patch.yml 里 agent-default-model 那一段，只读）与另开的新会话屏上的文字。
//   baseline 记下原来的缺省，测完一定要跑 restore（--provider / --model / --effort 缺省是 deepseek-account / deepseek-flash / High）。
//
// 工作区：选择器上只显示目录名，别的测试也可能有一个叫 ws 的工作区，所以 start / restore 每次都经「选择工作区 → 编辑路径」
//   按完整路径打开 LIVE_WS，不按名字判断已经选中。
// 会话不在网页地址里：之后的步骤都是打开首页、点侧栏里测试会话那一行（state.json 的 sessionId）。
// 每次打开首页、而当前工作区里没有空白会话时，DSH 会建一个空白的「新会话」，测完会留在侧栏里。
//
// 内存：RSS 随任何活动上涨，说明不了泄漏。停止系列前后用 poc/dsh-heap.mjs 经 inspector 强制回收后读 heapUsed / external / arrayBuffers。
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
const OUT = process.env.LIVE_OUT || join(REPO, 'poc', 'out', 'chatgpt-live-dsh')
const SHOTS = join(OUT, 'shots')
const WS = (process.env.LIVE_WS || join(OUT, 'ws')).replace(/\/$/, '')
const ROUTE = process.env.LIVE_ROUTE || 'forge-chatgpt-codex'
const PROVIDER = process.env.LIVE_PROVIDER || 'chatgpt'
const POOL = process.env.LIVE_POOL ?? 'codex'
const MODEL = process.env.LIVE_MODEL || 'gpt-6-luna'
const EFFORT = process.env.LIVE_EFFORT || ''
const MARKER = process.env.LIVE_MARKER || 'marker: amber-fox-17'
const BUDGET = Number(process.env.LIVE_BUDGET) || 16
const RELEVANT = new RegExp(process.env.LIVE_HOST_RE || `chatgpt|codex|forge|subscription|openai|${ROUTE}`, 'i')
const STATE_FILE = join(OUT, 'state.json')

const args = process.argv.slice(2)
const stage = args[0]
const STAGES = new Set(['probe', 'baseline', 'start', 'ask', 'cancel', 'compact', 'view', 'after', 'sessionlog', 'restore', 'archive'])
// 只有认得的步骤才建输出目录（打错步骤名、只看用法时不在仓库里留空目录）
if (STAGES.has(stage)) mkdirSync(SHOTS, { recursive: true })
const flag = (name) => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1] }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── 状态与记录 ──────────────────────────────────────────────────────────────────
const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : { budgeted: 0, stages: [] }
const saveState = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 1))
const scrub = (text) => mask(text).replace(/token=[^&\s"']+/g, 'token=<打码>').replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1<打码>')
const log = (...parts) => console.log(...parts.map((p) => scrub(typeof p === 'string' ? p : JSON.stringify(p))))
function spend(cost, what) {
  if (state.budgeted + cost > BUDGET) { log(`预算不够：已记 ${state.budgeted}，这一步要 ${cost}，上限 ${BUDGET}。不执行。`); process.exit(2) }
  state.budgeted += cost
  state.stages.push({ at: new Date().toISOString(), what, cost })
  saveState()
}
const record = (name, value) => { writeFileSync(join(OUT, name), scrub(JSON.stringify(value, null, 1))); log('写入', join(OUT, name)) }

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
/** 只读的 POST 查询（pools/current、pools/sessions）；不调任何账号动作。 */
async function query(path, body) {
  const response = await fetch(`${BASE}/api/subscription/${path}`, { method: 'POST', headers: { cookie: cookieHeader(), 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) })
  return response.json()
}
/** 测试的那一家：池里的账号（读数、冷却、错误）与模型目录。 */
async function providerSnapshot() {
  const [inventory, models] = await Promise.all([route('inventory'), route('models')])
  const entry = inventory.providers?.find((p) => p.id === PROVIDER)
  const accounts = (entry?.accounts ?? []).filter((a) => POOL === '' || a.pool === POOL)
  return {
    at: inventory.at,
    pool: POOL || null,
    otherAccounts: (entry?.accounts ?? []).filter((a) => !accounts.includes(a)).map((a) => `${a.label}（pool ${a.pool}，${a.state}）`),
    accounts: accounts.map((a) => ({
      accountId: a.accountId, label: a.label, plan: a.plan, pool: a.pool, pinned: a.pinned, state: a.state, needsLogin: a.needsLogin, windows: a.windows, balances: a.balances,
      cooldownUntil: a.cooldownUntil, quotaSource: a.quotaSource, quotaError: a.quotaError, quotaErrorCode: a.quotaErrorCode, ageMs: a.ageMs,
    })),
    models: (models.providers?.find((p) => p.id === PROVIDER)?.models ?? []).map((m) => `${m.id}（${m.label}，上下文 ${m.contextWindow}，${m.source}${m.enabled ? '' : '，停用'}）`),
  }
}
/** 插件的冷却表（状态目录里的 selection.json，只读；里面没有密钥）。 */
function cooldownTable() {
  const file = join(process.env.FORGE_STATE_DIR || join(homedir(), '.dsh', 'state', 'forge-subscription'), 'selection.json')
  if (!existsSync(file)) return '（没有 selection.json）'
  try { const j = JSON.parse(readFileSync(file, 'utf8')); return (j.cooldowns ?? []).filter((c) => !c.provider || c.provider === PROVIDER || c.provider === ROUTE) } catch (e) { return '读不了：' + e.message }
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

/** 按完整路径打开 WS（不按名字判断：别的测试也可能有一个同名的工作区）。 */
async function ensureWorkspace(page, shot) {
  await page.locator('button[aria-label="选择工作区"]').first().click()
  await page.waitForTimeout(1200)
  // 已有工作区时先弹出一个菜单（各工作区 + 「添加工作区…」）；没有工作区时直接是选目录的对话框
  const add = page.locator('[role=menu] button[role=menuitem]').filter({ hasText: /添加工作区/ }).first()
  if (await add.count()) { await add.click(); await page.waitForTimeout(1200) }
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

/** 打开模型选择器的「模型」一页，返回所有条目（路由 / 模型 / 显示文字 / 是否选中）与分组标题。 */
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
/** 「模型」一页的全部文字（分组标题、条目、徽标），按出现顺序。 */
const modelPaneText = (page) => page.locator('[data-model-menu]').last().innerText().catch(() => '')
async function rootMenu(page) {
  await trigger(page).click()
  await page.waitForTimeout(1000)
  return page.locator('[data-model-menu] button[role=menuitem]').evaluateAll((all) => all.map((b) => (b.textContent || '').trim().replace(/\s+/g, ' ')))
}
async function closeMenus(page) { for (let i = 0; i < 3; i += 1) { await page.keyboard.press('Escape'); await page.waitForTimeout(250) } }
async function selectModel(page, provider, model) {
  await openModelPane(page)
  await page.locator(`[data-model-menu] [role=menuitemradio]:has([data-provider-id="${provider}"][data-model-id="${model}"])`).first().click()
  await page.waitForTimeout(1500)
  await closeMenus(page)
}
/** 推理等级一页：列出档位（选中的带标记）；给了 label 就点它（label 为函数时按列表挑）。 */
async function selectEffort(page, label) {
  const items = await rootMenu(page)
  const cell = page.locator('[data-model-menu] button[role=menuitem]').filter({ hasText: /^推理等级/ }).first()
  if (!(await cell.count())) { await closeMenus(page); return { items, efforts: null } }
  await cell.click()
  await page.waitForTimeout(1000)
  const efforts = await page.locator('[data-model-menu] [role=menuitemradio]').evaluateAll((all) => all.map((b) => `${(b.textContent || '').trim().replace(/\s+/g, ' ')}${b.getAttribute('aria-checked') === 'true' ? '（选中）' : ''}`))
  const wanted = typeof label === 'function' ? label(efforts.map((e) => e.replace(/（选中）$/, ''))) : label
  if (wanted) await page.locator('[data-model-menu] [role=menuitemradio]').filter({ hasText: new RegExp('^' + wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).first().click()
  await page.waitForTimeout(1000)
  await closeMenus(page)
  return { items, efforts, picked: wanted ?? null }
}
// 档位从低到高（选择器上的文字以这些词开头；认不出的排在最后）
const EFFORT_RANK = ['none', 'minimal', 'low', 'medium', 'high', 'extra high', 'xhigh', 'max']
const rank = (text) => { const t = text.toLowerCase(); const i = EFFORT_RANK.findIndex((w) => t.startsWith(w)); return i === -1 ? 99 : i }
/** 最低的一档：按名字排；全都认不出时取列表里的最后一个（DSH 从高到低列）。 */
function lowestEffort(list) {
  const sorted = [...list].sort((a, b) => rank(a) - rank(b))
  return sorted.length > 0 && rank(sorted[0]) < 99 ? sorted[0] : list[list.length - 1]
}
/** 档位文字的开头一个词（「Low 描述…」→「Low」；「Extra High …」→「Extra High」）。 */
const effortWord = (text) => (text.match(/^(Extra High|Extra high|None|Minimal|Low|Medium|High|Max|无|极低|低|中|高|超高|最高)/) || [text])[0]

/** 在页面里装一个 MutationObserver：最后一个用户气泡之后的文字一变就记一笔（相对时间、长度、末尾一段）。 */
async function armTimeline(page) {
  await page.evaluate(() => {
    const read = () => {
      const rows = [...document.querySelectorAll('[data-chat-turn]')]
      let s = -1
      rows.forEach((el, k) => { if (el.querySelector('[data-message-bubble]')) s = k })
      return rows.slice(s + 1).map((el) => el.innerText).join('\n')
    }
    window.__tl = []; window.__t0 = performance.now(); let last = read()
    window.__obs?.disconnect()
    window.__obs = new MutationObserver(() => {
      const s = read()
      if (s === last) return
      last = s
      const entry = { t: Math.round(performance.now() - window.__t0), len: s.length, tail: s.slice(-120) }
      if (window.__tl.length < 600) window.__tl.push(entry)
      else window.__tl[599] = entry
    })
    window.__obs.observe(document.body, { subtree: true, childList: true, characterData: true })
  })
}
const readTimeline = (page) => page.evaluate(() => window.__tl ?? [])
const elapsed = (page) => page.evaluate(() => Math.round(performance.now() - window.__t0))
/** 时间线上第一次出现 word 的时刻（相对点发送）。 */
const firstSeen = (timeline, word) => timeline.find((e) => e.tail.toLowerCase().includes(String(word).toLowerCase()))?.t ?? null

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

const usageText = (u) => u ? `未缓存${u.inputTokens}+缓存${u.cacheReadTokens ?? 0}${u.cacheWriteTokens ? '+写' + u.cacheWriteTokens : ''}/出${u.outputTokens}(推理${u.reasoningTokens ?? 0})` : '无'
/** 只读解析测试会话的事件日志：每种事件几条、每一步、标题与摘要请求、重试，以及模型请求总数。 */
function sessionLog() {
  if (!state.sessionId) return { error: 'state.json 里没有 sessionId' }
  const file = join(wsSessionsDir(), state.sessionId, 'session.v4.jsonl.zstd')
  if (!existsSync(file)) return { error: '找不到测试会话的日志', file }
  const lines = zstdDecompressSync(readFileSync(file)).toString().trim().split('\n').map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  const counts = {}
  for (const e of lines) counts[e.type] = (counts[e.type] || 0) + 1
  // 每个 assistant/message 是一步 = 一次模型请求；失败重试的尝试记成 assistant/attempt（或 llm/retry）；
  // 标题请求另记 session/title-llm-request，摘要请求记成 compaction/summary（失败的摘要只有 compaction/end 带 error）。
  const steps = lines.filter((e) => e.type === 'assistant/message').map((e) => {
    const m = e.data.message
    const finish = (e.data.stream ?? []).find((s) => s.chunk?.type === 'finish')?.chunk.reason
    const replay = m.source?.replayState?.response
    const items = replay?.items ?? []
    return `t${e.data.turn}s${e.data.step} ${m.source?.provider}/${m.source?.model}${replay?.accountKey ? ' 账号=' + replay.accountKey : ''}${replay?.model && replay.model !== m.source?.model ? ' 线上模型=' + replay.model : ''} 块[${m.content.map((b) => b.type + (b.text ? ':' + b.text.length : '') + (b.type === 'tool-call' ? ':' + b.name : '')).join(',')}]`
      + ` finish=${finish ? finish.kind : '（无：被停下）'} usage=${usageText(e.data.usage)}`
      + ` 回放项=${items.map((i) => i.type + (i.id ? '#' + String(i.id).slice(0, 6) : '') + (i.phase ? '[' + i.phase + ']' : '') + (i.summary?.length ? '+摘要' + i.summary.map((s) => s.text.length).join('/') : '') + (i.encrypted_content ? '+加密' + i.encrypted_content.length : '')).join(',') || '无'}`
  })
  const titles = lines.filter((e) => e.type === 'session/title-llm-request').map((e) => JSON.stringify(Object.fromEntries(Object.entries(e.data ?? {}).filter(([k]) => !/input|prompt|messages|text|system/i.test(k)))).slice(0, 400))
  const titleEvents = lines.filter((e) => e.type === 'session/title').map((e) => JSON.stringify(e.data).slice(0, 200))
  const compactions = lines.filter((e) => /^compaction\//.test(e.type)).map((e) => {
    const d = e.data ?? {}
    if (e.type === 'compaction/summary') return `summary ${d.provider}/${d.model} maxTokens=${d.maxTokens ?? '无'} usage=${usageText(d.usage)} 摘要块[${(d.summary ?? []).map((b) => b.type + (b.text ? ':' + b.text.length : '')).join(',')}] 遮掉 ${d.shadowedSeqs?.length ?? '?'} 条 / ${d.shadowedTokenCount} tok`
    return `${e.type} ${JSON.stringify(d).slice(0, 300)}`
  })
  const retries = lines.filter((e) => e.type === 'assistant/attempt' || /^llm\/retry/.test(e.type))
  const summaries = counts['compaction/summary'] ?? 0
  const failedCompactions = lines.filter((e) => e.type === 'compaction/end' && e.data?.error).length
  return {
    file, events: lines.length, counts,
    modelRequests: { steps: steps.length, retryAttempts: retries.length, titles: titles.length, summaries, failedCompactions, total: steps.length + retries.length + titles.length + summaries + failedCompactions },
    steps, titles, titleEvents, compactions,
    retries: retries.map((e) => scrub(JSON.stringify({ seq: e.seq, type: e.type, data: e.data })).slice(0, 600)),
    turnEnds: lines.filter((e) => e.type === 'turn/end').map((e) => `t${e.data.turn} ${JSON.stringify(e.data.reason)}`),
    failures: lines.filter((e) => /error|fail/i.test(e.type) || (e.type === 'turn/end' && !/completed|aborted/.test(JSON.stringify(e.data?.reason)))).map((e) => scrub(JSON.stringify({ seq: e.seq, type: e.type, data: e.data })).slice(0, 600)),
    modelSelections: lines.filter((e) => e.type === 'model/selection').map((e) => JSON.stringify(e.data).slice(0, 200)),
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
/** DSH 日志：行数，以及从第 from 行起与这条路由相关的行（打码）。 */
function dshLog(from = 1) {
  if (!process.env.DSH_LOG || !existsSync(process.env.DSH_LOG)) return { lines: null, fresh: null, relevant: null }
  const lines = readFileSync(process.env.DSH_LOG, 'utf8').split('\n')
  const fresh = lines.slice(Math.max(0, from - 1)).map(scrub)
  return { lines: lines.length, fresh, relevant: fresh.filter((l) => RELEVANT.test(l) || /unhandled|warning|error/i.test(l)) }
}

// ── 步骤 ────────────────────────────────────────────────────────────────────────
if (!JAR && stage !== 'sessionlog') { log('要 DSH_COOKIE_JAR'); process.exit(2) }

if (stage === 'baseline') {
  const proc = procStat()
  const snapshot = await providerSnapshot()
  const describe = await route('describe')
  const dlog = dshLog(1)
  const { browser, page, shot } = await openPage('/')
  await shot('s0-home')
  const defaultLabel = await triggerLabel(page)
  await browser.close()
  state.baseline = { proc, snapshot, warnings: describe.warnings, version: describe.version, logLines: dlog.lines, logRelevant: dlog.relevant, defaultLabel, savedDefault: savedDefault(), cooldowns: cooldownTable() }
  saveState()
  record('s0-baseline.json', state.baseline)
  log(state.baseline)
} else if (stage === 'start') {
  if (state.sessionId) { log('已经有测试会话了：', state.sessionId); process.exit(2) }
  mkdirSync(WS, { recursive: true })
  if (!existsSync(join(WS, 'hello.txt'))) writeFileSync(join(WS, 'hello.txt'), MARKER + '\n')
  const { browser, page, shot, problems } = await openPage('/')
  await ensureWorkspace(page, shot)
  await shot('s1-new-session')
  const before = await triggerLabel(page)
  log('选模型前，选择器显示：', before)
  const listed = await openModelPane(page)
  const paneText = await modelPaneText(page)
  await shot('s1-picker')
  // 往下滚一屏，看后面的分组
  await page.locator('[data-model-menu] [role=menuitemradio]').last().scrollIntoViewIfNeeded().catch(() => {})
  await page.waitForTimeout(400)
  await shot('s1-picker-bottom')
  log('选择器里的条目：', listed)
  log('「模型」一页的文字：\n' + paneText)
  await closeMenus(page)
  if (!listed.some((m) => m.provider === ROUTE && m.model === MODEL)) { log(`选择器里没有 ${ROUTE}/${MODEL}，停下`); record('s1-picker.json', { before, listed, paneText }); await browser.close(); process.exit(3) }
  await selectModel(page, ROUTE, MODEL)
  const after = await triggerLabel(page)
  log('选了模型之后，选择器显示：', after)
  const offered = await selectEffort(page, null)
  log('选了模型之后的根菜单与档位：', offered)
  const effortPick = EFFORT || (offered.efforts ? effortWord(lowestEffort(offered.efforts.map((e) => e.replace(/（选中）$/, '')))) : null)
  let picked = null
  if (effortPick) picked = await selectEffort(page, effortPick)
  const afterEffort = await triggerLabel(page)
  log('选档位：', effortPick, '；之后选择器显示：', afterEffort)
  await shot('s1-selected')
  record('s1-picker.json', { before, listed, paneText, after, offered, effortPick, picked, afterEffort, savedDefaultNow: savedDefault() })
  spend(2, `start: 请求 A（${MODEL} ${effortPick ?? '缺省档'}）+ 标题`)
  const prompt = 'Reply with exactly one word: pineapple'
  await typeAndSend(page, prompt)
  const done = await waitIdle(page, { timeoutMs: 120_000 })
  const timeline = await readTimeline(page)
  await page.waitForTimeout(4000)
  state.sessionId = await currentSessionId(page)
  state.model = MODEL; state.effort = effortPick
  saveState()
  const turn = await inspectTurn(page, shot, 's2-A')
  const title = await page.locator(`[data-row-key="session:${state.sessionId}"]`).first().innerText().catch(() => null)
  record('s2-A.json', { prompt, done, firstChangeMs: timeline[0]?.t ?? null, firstAnswerMs: firstSeen(timeline, 'pineapple'), timeline, turn, sidebarTitle: title, sessionId: state.sessionId, problems: [...new Set(problems)] })
  log({ done, firstChangeMs: timeline[0]?.t ?? null, firstAnswerMs: firstSeen(timeline, 'pineapple'), firstChanges: timeline.slice(0, 8), turnText: turn.text, usage: turn.usage, errors: turn.error, sidebarTitle: title, sessionId: state.sessionId })
  await browser.close()
} else if (stage === 'ask') {
  const tag = args[1]; const prompt = args[2]; const cost = Number(flag('--cost') || 1); const expect = flag('--expect')
  if (!tag || !prompt) { log('ask <标签> <提示词> [--cost n] [--expect 词]'); process.exit(2) }
  const { browser, page, shot, problems } = await openSession()
  log('会话里选择器显示：', await triggerLabel(page))
  spend(cost, `ask ${tag}`)
  const approvals = []
  const wsPattern = new RegExp(WS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '|hello\\.txt')
  await typeAndSend(page, prompt)
  const done = await waitIdle(page, {
    timeoutMs: 180_000,
    onApproval: async () => {
      const card = await page.locator('text=等待审批').first().locator('xpath=ancestor::*[.//button][1]').innerText().catch(() => '')
      approvals.push(scrub(card).slice(0, 600))
      await shot(`${tag}-approval-${approvals.length}`)
      // 只批准测试工作区里的只读动作；别的一律拒绝
      const readOnly = wsPattern.test(card) && /(read|Read|读取|list|ls|glob|Glob)/.test(card) && !/(write|Write|edit|Edit|rm |删除|写入)/.test(card)
      const button = page.locator('button').filter({ hasText: readOnly ? /^允许一次$/ : /^拒绝$/ }).first()
      approvals.push(readOnly ? '批准（只读、在测试工作区内）' : '拒绝')
      await button.click().catch((e) => approvals.push('点不了：' + e))
      await page.waitForTimeout(800)
    },
  })
  const timeline = await readTimeline(page)
  const turn = await inspectTurn(page, shot, tag)
  record(`${tag}.json`, { prompt, done, approvals, firstChangeMs: timeline[0]?.t ?? null, firstAnswerMs: expect ? firstSeen(timeline, expect) : null, timeline, turn, problems: [...new Set(problems)] })
  log({ done, approvals, firstChangeMs: timeline[0]?.t ?? null, firstAnswerMs: expect ? firstSeen(timeline, expect) : null, firstChanges: timeline.slice(0, 8), turnText: turn.text, usage: turn.usage, errors: turn.error })
  await browser.close()
} else if (stage === 'cancel') {
  const times = Number(args[1] || 3)
  const tag = args[2] || 's5-cancel'
  const { browser, page, shot, problems } = await openSession()
  const before = procStat()
  log('系列前：', before)
  const rounds = []
  let aborted = null
  for (let i = 1; i <= times; i += 1) {
    spend(1, `${tag} ${i}`)
    const marker = `(round ${i})`
    await typeAndSend(page, `Count from 1 to 3000, one number per line, no other text. ${marker}`)
    // 只看「最后一个用户气泡、而且是这一次的提示词」之后的行；Markdown 把单换行渲染成空格，所以按数字个数算，不按行算
    let streamingAt = null; let preview = ''; let midProc = null; let numbersSeen = 0
    const started = Date.now()
    while (Date.now() - started < 45_000) {
      const seen = await page.evaluate((m) => {
        const rows = [...document.querySelectorAll('[data-chat-turn]')]
        let s = -1
        rows.forEach((el, k) => { if (el.querySelector('[data-message-bubble]')) s = k })
        if (s === -1 || !rows[s].innerText.includes(m)) return null
        return rows.slice(s + 1).map((el) => el.innerText).join('\n')
      }, marker)
      const numbers = seen?.match(/\b\d{1,4}\b/g) ?? []
      numbersSeen = numbers.length
      if (numbers.length >= 60 && await stopButton(page).isVisible().catch(() => false)) {
        streamingAt = await elapsed(page); preview = seen.slice(-60); midProc = procStat(); break
      }
      if (Date.now() - started > 5000 && !(await stopButton(page).isVisible().catch(() => false))) break
      await page.waitForTimeout(100)
    }
    const stopClickAt = await elapsed(page)
    const t0 = Date.now()
    const clicked = await stopButton(page).click({ timeout: 2000 }).then(() => true, (e) => 'stop 点不了：' + String(e).split('\n')[0].slice(0, 120))
    // 点完之后：每 100 毫秒看一次是否空闲；0.6 秒与 3 秒各记一次进程的对外连接
    let idleAfterMs = null; let at06 = null; let at3 = null
    while (Date.now() - t0 < 3200) {
      if (idleAfterMs === null && !(await stopButton(page).isVisible().catch(() => false)) && await sendButton(page).count()) idleAfterMs = Date.now() - t0
      if (at06 === null && Date.now() - t0 >= 600) at06 = { ms: Date.now() - t0, ...procStat() }
      if (at3 === null && Date.now() - t0 >= 3000) at3 = { ms: Date.now() - t0, ...procStat() }
      await sleep(100)
    }
    const usable = await inputUsable(page)
    await shot(`${tag}-${i}-stopped`)
    const tail = (await lastTurnText(page)).slice(-200)
    const tl = await readTimeline(page)
    rounds.push({ i, streamingAtMs: streamingAt, numbersSeen, stopClickAtMs: stopClickAt, clicked, idleAfterMs, usable, preview, tail,
      externalMid: midProc?.external ?? null, externalAfter06: at06?.external, externalAfter3s: at3?.external, rssMidKb: midProc?.rssKb ?? null, rssAfter3sKb: at3?.rssKb, lastChange: tl[tl.length - 1] })
    log(`第 ${i} 次：`, rounds[rounds.length - 1])
    if (clicked !== true) { aborted = `第 ${i} 次没能在流的途中点到「停止生成」`; break }
    if (streamingAt === null) { aborted = `第 ${i} 次在 45 秒内没认出数字在流（点了停止，但不算一次有效的「流中停止」）`; break }
  }
  if (aborted) log(aborted + '，系列停在这里（不再多花请求）')
  const rightAfter = procStat()
  log('系列刚结束：', rightAfter)
  await browser.close()
  await sleep(60_000)
  const idle60 = procStat()
  log('空闲 60 秒后：', idle60)
  record(`${tag}.json`, { before, rounds, aborted, rightAfter, idle60, cooldowns: cooldownTable(), problems: [...new Set(problems)] })
} else if (stage === 'compact') {
  const { browser, page, shot, problems } = await openSession()
  spend(1, 'compact（摘要请求）')
  const box = textbox(page)
  await box.click()
  await page.keyboard.type('/compact', { delay: 20 })
  await page.waitForTimeout(1200)
  await shot('s7-compact-typed')
  const popup = await page.locator('[role=listbox] [role=option], [role=menu] [role=menuitem], [data-slash-command], [cmdk-item]').evaluateAll((all) => all.map((e) => (e.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80))).catch(() => [])
  log('输入 /compact 后弹出的条目：', popup)
  await armTimeline(page)
  await page.keyboard.press('Enter')
  await page.waitForTimeout(1500)
  const left = await box.innerText().catch(() => '')
  if (left.trim().startsWith('/compact')) { log('回车之后输入框里还有 /compact，再点发送'); await sendButton(page).click().catch((e) => log('点不了发送：' + e)) }
  await shot('s7-compact-sent')
  const done = await waitIdle(page, { timeoutMs: 180_000 })
  await page.waitForTimeout(2000)
  const timeline = await readTimeline(page)
  const rows = await page.evaluate(() => [...document.querySelectorAll('[data-chat-turn]')].slice(-6).map((el) => el.innerText).join('\n---\n'))
  const errors = await page.locator('[data-error]').evaluateAll((all) => all.map((e) => e.innerText.slice(0, 400)))
  await shot('s7-compact-done')
  record('s7-compact.json', { popup, done, timeline, rows, errors, problems: [...new Set(problems)] })
  log({ popup, done, rows: rows.slice(-1500), errors })
  await browser.close()
} else if (stage === 'after') {
  const snapshot = await providerSnapshot()
  const proc = procStat()
  const describe = await route('describe')
  const dlog = dshLog(state.baseline?.logLines ?? 1)
  // 这个会话最近在哪个账号上产出过内容、池的当前账号（leader 接口，只读查询）
  const sessions = POOL ? await query('pools/sessions', { provider: PROVIDER, pool: POOL }).catch((e) => ({ error: String(e) })) : null
  const mine = Array.isArray(sessions?.sessions) ? sessions.sessions.filter((s) => s.sessionId === state.sessionId) : sessions
  const current = POOL ? await query('pools/current', { provider: PROVIDER, pool: POOL }).catch((e) => ({ error: String(e) })) : null
  record('s8-after.json', { snapshot, proc, warnings: describe.warnings, cooldowns: cooldownTable(), sessionAccount: mine, poolCurrent: current, newLog: dlog.fresh, relevant: dlog.relevant, baseline: state.baseline?.snapshot })
  log({ snapshot, proc, warnings: describe.warnings, cooldowns: cooldownTable(), sessionAccount: mine, poolCurrent: current })
  log('DSH 日志新行：\n' + (dlog.fresh ?? ['（没给 DSH_LOG）']).join('\n'))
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
  let efforts = await selectEffort(page, null)
  log('选了模型之后的推理等级：', efforts)
  if (efforts.efforts?.some((e) => effortWord(e) === effort && e.endsWith('（选中）'))) {
    const other = effortWord(efforts.efforts.find((e) => !e.endsWith('（选中）')))
    await selectEffort(page, other)
    await page.waitForTimeout(800)
  }
  efforts = await selectEffort(page, effort)
  await page.waitForTimeout(1500)
  log('恢复后：', await triggerLabel(page), '；推理等级一页：', efforts)
  await shot('s8-restore-done')
  await browser.close()
  await sleep(1500)
  log('存档里的缺省，恢复后：', savedDefault())
  const fresh = await openPage('/')
  await fresh.page.waitForTimeout(1500)
  const label = await triggerLabel(fresh.page)
  await fresh.shot('s8-restore-verify')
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
  await shot('s8-archive-hover')
  const button = row.locator('button[aria-label="归档会话"]').first()
  if (!(await button.count())) { log('这一行上没有「归档会话」按钮；行里的按钮：', await row.locator('button').evaluateAll((all) => all.map((b) => b.getAttribute('aria-label') || b.textContent))); await browser.close(); process.exit(3) }
  await button.click()
  await page.waitForTimeout(1500)
  const confirm = page.locator('[role=dialog] button').filter({ hasText: /^停止并归档$/ }).first()
  if (await confirm.count()) { log('出现了「停止并归档」确认（会话里还有在跑的工作）——不点，停下'); await shot('s8-archive-confirm'); await browser.close(); process.exit(3) }
  await shot('s8-archive-done')
  log('归档之后侧栏里还有这一行吗：', await page.locator(`[data-row-key="session:${state.sessionId}"]`).count())
  log('侧栏会话行：', await page.locator('[data-row-key^="session:"]').evaluateAll((all) => all.map((el) => `${el.getAttribute('data-row-key')} ${el.innerText.replace(/\s+/g, ' ').slice(0, 40)}`)))
  await browser.close()
  state.archived = true
  saveState()
} else if (stage === 'view') {
  const { browser, page, shot } = await openSession()
  log('选择器：', await triggerLabel(page))
  const info = await inspectTurn(page, shot, 'view-' + (args[1] || 'last'))
  log(info)
  log('整页对话：\n' + (await page.evaluate(() => [...document.querySelectorAll('[data-chat-turn]')].map((el) => el.innerText).join('\n---\n'))).slice(-3000))
  await browser.close()
} else if (stage === 'probe') {
  // 只读：看选择器、侧栏会话行、输入框是不是都找得到，输入「/」弹出哪些命令（不发请求、不选模型、不换工作区）
  const { browser, page, shot } = await openPage('/')
  log('工作区按钮：', await page.locator('button[aria-label="选择工作区"]').first().innerText().catch(() => null))
  log('选择器：', await triggerLabel(page))
  log('侧栏会话行：', await page.locator('[data-row-key]').evaluateAll((all) => all.map((el) => ({ key: el.getAttribute('data-row-key'), selected: el.getAttribute('aria-selected'), current: el.getAttribute('aria-current'), text: el.innerText.replace(/\s+/g, ' ').slice(0, 50) }))))
  log('输入框：', await page.locator('[role=textbox]').evaluateAll((all) => all.map((el) => ({ aria: el.getAttribute('aria-label'), ce: el.getAttribute('contenteditable'), disabled: el.getAttribute('aria-disabled') }))))
  log('发送 / 停止：', await sendButton(page).count(), await stopButton(page).count())
  await shot('probe')
  await browser.close()
} else if (stage === 'sessionlog') {
  const result = sessionLog()
  record('s8-sessionlog.json', result)
  log(result)
} else {
  log('步骤：probe | baseline | start | ask <标签> <提示词> [--cost n] | cancel [次数] | compact | view | after | sessionlog | restore | archive')
  process.exit(2)
}
