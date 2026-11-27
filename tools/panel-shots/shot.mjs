// 在真实浏览器里走一遍面板并截图。jsdom 的 panel-harness 查结构和规则，这里看像素：换行、挤压、遮挡、动画、深色。
//
//   node tools/panel-shots/shot.mjs <场景>[,<场景>…]
//
// 场景：main picker claude login zero floatmenu bubbles drag idle toolbars dsh reminders chatgpt
//   chatgpt 自己在浏览器里接管盘点与登录的回答（见那一场的说明），从不发起真的登录、不碰 OpenAI；CHATGPT_POOLS=2 再加一个假的 SIWC 池
// 环境变量：
//   DSH_BASE         正在运行的 DSH 地址，默认 http://127.0.0.1:3080
//   DSH_COOKIE_JAR   curl 格式的 cookie 文件（用启动链接换来的那份会话）；只交给浏览器，不打印
//   SHOTS_OUT        截图目录，默认 tools/panel-shots/out
//   W / H / SCHEME   视口宽高、light | dark
//   PICK             claude 场景里点第几个小人（默认 3）
//   METHOD           login 场景点哪一种方式的按钮（data-method，比如 browser）；不给就点工具条上的第一个
//   FAKE=1           只在这个无头浏览器里改宿主的回答，用来在还跑着旧宿主的 DSH 上看新契约的样子（宿主不受影响）：
//                    DeepSeek 一栏加一行假的「DSH 自己登录的 DeepSeek 账号」（数是假的，联系方式是假的打码手机号）；
//                    Grok 的工具条列三种方式；登录方式补上 kind；ChatGPT 的 OAuth（浏览器）排在设备码前面，
//                    它的登录带 acceptsCallback。
//                    贴回的回调地址在浏览器里就回一个拒绝，从不发给宿主。
//   FAKE_STATES=1    （配合 FAKE=1，reminders 场景用）再把 Claude 的第二个账号改成「要重新登录、读数一分钟前」，
//                    Grok 的读数改成「一分钟前、剩余 0%」：看红字「重新登录」、只写「N 前」、过期的 0% 是红的。
//
// login 场景会真的调起一次官方登录流程（在托管的临时账号目录里），截完图就取消，不会完成登录。
//   ChatGPT 的原生登录（codex-browser、codex-device）由插件自己向 auth.openai.com 发起：login 场景拒绝点它们，
//   除非明确设了 LIVE=1（主人自己要做真实登录时）；只看样子请用 chatgpt 场景（全在浏览器里回答，不到宿主）。
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch, mask } from './browser.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const base = (process.env.DSH_BASE || 'http://127.0.0.1:3080').replace(/\/$/, '')
const out = process.env.SHOTS_OUT || join(here, 'out')
mkdirSync(out, { recursive: true })

/** curl 的 cookie 文件 → 浏览器 cookie。HttpOnly 的行以 #HttpOnly_ 开头。 */
function readJar(file) {
  return readFileSync(file, 'utf8').split('\n')
    .map((line) => line.replace(/^#HttpOnly_/, ''))
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const [domain, , path, secure, expires, name, value] = line.split('\t')
      return { name, value, domain, path, secure: secure === 'TRUE', httpOnly: true, expires: Number(expires) > 0 ? Number(expires) : -1 }
    })
    .filter((cookie) => cookie.name && cookie.value)
}

const { browser, context, page, problems } = await launch({
  width: Number(process.env.W) || undefined,
  height: Number(process.env.H) || undefined,
  scheme: process.env.SCHEME === 'dark' ? 'dark' : 'light',
})
if (process.env.DSH_COOKIE_JAR) await context.addCookies(readJar(process.env.DSH_COOKIE_JAR))

// ── FAKE=1：在浏览器里把宿主的回答改成新契约的样子（见文件头） ──
const KIND_BY_ID = { oauth: 'oauth', browser: 'oauth', device: 'device', token: 'token', 'api-key': 'api-key' }
const DSH_ROW = {
  accountId: '7048b184f128', label: 'DeepSeek 账号', email: '138****5678', plan: null, state: 'available', enabled: true, pinned: false,
  origin: 'dsh', needsLogin: false, auth: 'dsh', windows: [], multiplier: 1, cooldownUntil: null,
  balances: { USD: { total: 3.41191642, toppedUp: 3.41191642, granted: 0 }, CNY: { total: -0.04422524, toppedUp: -0.04422524 } },
  quotaSource: 'live', quotaError: null, quotaErrorCode: null, ageMs: 1200, actions: ['refresh'],
}
function fakeInventory(inventory) {
  for (const provider of inventory.providers ?? []) {
    const methods = provider.login?.methods ?? []
    for (const method of methods) {
      if (method.kind === undefined && KIND_BY_ID[method.id]) method.kind = KIND_BY_ID[method.id]
      if (provider.id === 'kimi' && method.id === 'device') method.experimental = true
    }
    if (provider.id === 'grok' && provider.login) provider.login.methods = [{ id: 'device', label: '登录', kind: 'device' }, { id: 'oauth', label: '浏览器', kind: 'oauth' }, { id: 'api-key', label: 'API key', kind: 'api-key' }]
    // 新宿主里 ChatGPT 的浏览器方式（OAuth）排在设备码前面，是主按钮。
    if (provider.id === 'chatgpt') methods.sort((a, b) => (a.id === 'browser' ? -1 : b.id === 'browser' ? 1 : 0))
    if (process.env.FAKE_STATES === '1' && provider.id === 'claude' && provider.accounts?.[1]) {
      Object.assign(provider.accounts[1], { needsLogin: true, quotaSource: 'stale', ageMs: 61_000 })
      provider.aggregate.stale = true
    }
    if (process.env.FAKE_STATES === '1' && provider.id === 'grok' && provider.accounts?.[0]) {
      const zero = (window) => ({ ...window, usedPercent: 100, remainingPercent: 0 })
      Object.assign(provider.accounts[0], { quotaSource: 'stale', ageMs: 61_000, state: 'unknown', quotaErrorCode: 'stale-exhausted', windows: provider.accounts[0].windows.map(zero) })
      provider.aggregate.windows = provider.aggregate.windows.map(zero)
      if (provider.aggregate.tightest) provider.aggregate.tightest.remainingPercent = 0
      provider.aggregate.stale = true
    }
    // 宿主已经给了这一行（新宿主）：只补一个假的打码联系方式，看第二行的样子（DSH 读资料 403 时真的没有）。
    for (const account of provider.accounts ?? []) if (account.origin === 'dsh' && typeof account.email !== 'string') account.email = DSH_ROW.email
    if (provider.id === 'deepseek' && !provider.accounts.some((account) => account.origin === 'dsh')) {
      provider.accounts = [structuredClone(DSH_ROW), ...provider.accounts]
      const sums = new Map((provider.aggregate.balances ?? []).map((entry) => [entry.unit, entry.amount]))
      for (const [unit, entry] of Object.entries(DSH_ROW.balances)) sums.set(unit, (sums.get(unit) ?? 0) + entry.total)
      provider.aggregate.balances = [...sums].map(([unit, amount]) => ({ unit, amount }))
      provider.aggregate.totalCount += 1
    }
  }
  return inventory
}
function fakeLogin(login) {
  if (login && login.provider === 'chatgpt' && login.method === 'browser' && !['authorized', 'failed', 'cancelled', 'expired'].includes(login.state)) login.acceptsCallback = typeof login.url === 'string'
  return login
}
if (process.env.FAKE === '1') {
  await page.route('**/api/subscription/**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path.endsWith('/assets/') || path.includes('/assets/')) return route.continue()
    // 贴回的回调地址：在浏览器里就拒绝，从不交给宿主（旧宿主也不认它）。
    if (path.endsWith('/login/submit') && (request.postData() ?? '').includes('"callbackUrl"')) {
      return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'BAD_REQUEST', message: '贴回的不是这次登录的回调地址' } }) })
    }
    const response = await route.fetch()
    let body
    try { body = await response.json() } catch { return route.fulfill({ response }) }
    if (Array.isArray(body?.providers)) fakeInventory(body)
    if (Array.isArray(body?.inventory?.providers)) fakeInventory(body.inventory)
    if (body?.login) fakeLogin(body.login)
    const headers = Object.fromEntries(Object.entries(response.headers()).filter(([name]) => !['content-length', 'content-encoding'].includes(name.toLowerCase())))
    return route.fulfill({ status: response.status(), body: JSON.stringify(body), headers: { ...headers, 'content-type': 'application/json' } })
  })
}

const shot = async (name, options = {}) => {
  await page.screenshot({ path: join(out, name + '.png'), ...options })
  console.log('shot', join(out, name + '.png'))
}
const byLabel = (label) => page.locator(`button[aria-label="${label}"], [role=button][aria-label="${label}"], a[aria-label="${label}"]`).first()
const say = (label, text) => console.log(label, mask(text).replace(/https?:\/\/\S+/g, '<链接>').replace(/\n/g, ' / ').slice(0, 900))
const panelText = async () => page.locator('.fsub-root').first().innerText()
const panelButtons = async () => (await page.locator('.fsub-root button').evaluateAll((all) => all.map((b) => (b.getAttribute('aria-label') || b.textContent || '').trim().slice(0, 20)))).join(' | ')
const back = async () => {
  await page.locator('.fsub-root button').filter({ hasText: '返回' }).first().click()
  await page.waitForTimeout(800)
}
/** 回到主页：前一个场景可能停在详情页上。 */
const home = async () => {
  if ((await page.locator('.fsub-root .p-choice').count()) === 0) await back()
}

async function open() {
  await page.goto(base + '/', { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(2500)
  // 全新浏览器第一次打开 DSH 会有「开始使用」之类的对话框挡着。
  for (let round = 0; round < 4; round += 1) {
    const labelled = page.locator('[role=dialog] button[aria-label="关闭"]').first()
    const dialog = (await labelled.count()) ? labelled : page.locator('[role=dialog] button').filter({ hasText: /^(继续|关闭|知道了|跳过)$/ }).first()
    if (!(await dialog.count())) break
    await dialog.click().catch(() => {})
    await page.waitForTimeout(500)
  }
}

async function panel() {
  const entry = byLabel('订阅与余额')
  if (!(await entry.count())) {
    say('没有找到侧栏入口；页面文字：', (await page.locator('body').innerText()).slice(0, 400))
    return false
  }
  await entry.click()
  await page.waitForSelector('.fsub-root .p-page', { timeout: 15000 })
  await page.waitForTimeout(3500)
  return true
}

const scenes = {
  async main() {
    await home()
    await shot('main')
    await shot('main-full', { fullPage: true })
    say('主页：', await panelText())
  },
  async picker() {
    await home()
    const choices = page.locator('.fsub-root .p-choice')
    for (let index = 0; index < await choices.count(); index += 1) {
      await choices.nth(index).click()
      await page.waitForTimeout(900)
      await shot('pick-' + index)
    }
  },
  async claude() {
    await home()
    await page.locator('.fsub-root .p-choice').nth(Number(process.env.PICK || 3)).click()
    await page.waitForTimeout(900)
    await shot('pick')
    await page.locator('.fsub-root .p-hero').first().click()
    await page.waitForTimeout(1500)
    await shot('detail')
    await shot('detail-full', { fullPage: true })
    say('详情：', await panelText())
    console.log('按钮：', await panelButtons())
  },
  /**
   * 接在 claude 之后（PICK=2 是 ChatGPT）：停在详情页上时点工具条上的登录按钮（METHOD 指定哪一种）。
   * 有贴回地址那一行时（FAKE=1 下 ChatGPT 的浏览器方式），贴一段假的地址看拒绝的样子（浏览器里就回了，不到宿主）。最后取消。
   */
  async login() {
    const start = process.env.METHOD
      ? page.locator('.fsub-root .p-quota-actions button[data-method="' + process.env.METHOD + '"]').first()
      : page.locator('.fsub-root .p-quota-actions button').first()
    // 插件原生的 ChatGPT 登录会真的去打 auth.openai.com（设备码一点就申请用户码）：没有 LIVE=1 就不点。
    const method = (await start.getAttribute('data-method')) ?? ''
    if (/^codex-/.test(method) && process.env.LIVE !== '1') {
      throw new Error('login 场景不点 ChatGPT 的原生登录（' + method + '）：它会真的向 auth.openai.com 发起登录。只看样子请用 chatgpt 场景；真要登录请设 LIVE=1')
    }
    await start.click()
    await page.waitForTimeout(700)
    await shot('login-0')
    await page.waitForTimeout(6000)
    await shot('login-1')
    const modal = page.locator('.fsub-root [role=dialog]').first()
    if (await modal.count()) say('登录弹窗：', await modal.innerText())
    const callback = page.locator('.fsub-root [role=dialog] [data-paste="callback"] input').first()
    if (await callback.count()) {
      await callback.fill('http://localhost:1455/auth/callback?code=not-a-real-code&state=not-a-real-state')
      await page.waitForTimeout(300)
      await shot('login-callback-filled')
      await page.locator('.fsub-root [role=dialog] [data-paste="callback"] button').first().click()
      await page.waitForTimeout(900)
      await shot('login-callback-refused')
      say('贴回被拒之后：', await modal.innerText())
    }
    const cancel = page.locator('.fsub-root [role=dialog] button').filter({ hasText: /^取消$/ }).first()
    if (await cancel.count()) { await cancel.click(); await page.waitForTimeout(1500) }
    await shot('login-cancelled')
  },
  /**
   * 几家详情页的工具条：每家一张（视口截图），并量每个登录按钮——文字有没有折成两行（按钮高度）、有没有被挤（scrollWidth）。
   * 顺序：Claude、ChatGPT、Grok、DeepSeek、Kimi。
   */
  async toolbars() {
    await home()
    for (const [index, name] of [[3, 'claude'], [2, 'chatgpt'], [6, 'grok'], [0, 'deepseek'], [1, 'kimi']]) {
      await page.locator('.fsub-root .p-choice').nth(index).click()
      await page.waitForTimeout(700)
      await page.locator('.fsub-root .p-hero').first().click()
      await page.waitForTimeout(1200)
      await shot('toolbar-' + name)
      const sizes = await page.locator('.fsub-root .p-quota-toolbar').evaluateAll((bars) => bars.map((bar) => ({
        provider: bar.getAttribute('data-provider'),
        width: Math.round(bar.getBoundingClientRect().width),
        buttons: [...bar.querySelectorAll('.p-quota-actions button')].map((button) => {
          const box = button.getBoundingClientRect()
          return { text: button.textContent, w: Math.round(box.width), h: Math.round(box.height), squeezed: button.scrollWidth > button.clientWidth + 1, top: Math.round(box.top) }
        }),
      })))
      console.log('工具条', name, JSON.stringify(sizes))
      await back()
    }
  },
  /** 提醒与颜色（FAKE=1 FAKE_STATES=1）：主页、Claude 与 Grok 的大卡和详情页、两只小人的气泡（展开）。 */
  async reminders() {
    await home()
    await shot('reminders-main-full', { fullPage: true })
    for (const [index, name] of [[3, 'claude'], [6, 'grok']]) {
      await page.locator('.fsub-root .p-choice').nth(index).click()
      await page.waitForTimeout(700)
      await shot('reminders-hero-' + name)
      await page.locator('.fsub-root .p-hero').first().click()
      await page.waitForTimeout(1200)
      await shot('reminders-detail-' + name)
      await back()
    }
    // 这个无头浏览器自己的存储（不是用户的）：开着 Claude 与 Grok 两只小人。
    await page.evaluate(() => {
      localStorage.setItem('forge-subscription.float.v1', JSON.stringify({ enabled: ['xiaoke', 'grok'], pos: {} }))
      window.dispatchEvent(new Event('forge-subscription:float'))
    })
    await byLabel('插件').click()
    await page.waitForTimeout(2500)
    const pets = page.locator('.fsub-float-layer .sbh-float')
    for (let index = 0; index < await pets.count(); index += 1) {
      const id = await pets.nth(index).getAttribute('data-mascot')
      await pets.nth(index).locator('.sbh-pet-hit').click()
      await page.waitForTimeout(1200)
      const toggle = pets.nth(index).locator('.sbh-bubble .p-bubble-toggle').first()
      if (await toggle.count()) { await toggle.click(); await page.waitForTimeout(900) }
      await shot('reminders-bubble-' + id)
      const bubble = pets.nth(index).locator('.sbh-bubble')
      if (await bubble.count()) say(id + ' 气泡：', await bubble.innerText())
      await page.keyboard.press('Escape')
      await page.waitForTimeout(500)
    }
  },
  /** DeepSeek 详情页上「DSH 自己登录的 DeepSeek 账号」那张卡（FAKE=1 时是假数据）。 */
  async dsh() {
    await home()
    await page.locator('.fsub-root .p-choice').nth(0).click()
    await page.waitForTimeout(700)
    await shot('dsh-main')
    await page.locator('.fsub-root .p-hero').first().click()
    await page.waitForTimeout(1200)
    const card = page.locator('.fsub-root [data-account="7048b184f128"]').first()
    if (await card.count()) {
      await card.scrollIntoViewIfNeeded()
      await page.waitForTimeout(300)
      await shot('dsh-detail')
      await card.screenshot({ path: join(out, 'dsh-card.png') })
      console.log('shot', join(out, 'dsh-card.png'))
      say('DSH 账号卡：', await card.innerText())
    } else console.log('没有 DSH 账号那一行')
    await back()
  },
  /** 没有账号的几家：主卡片、详情页、添加 key 的弹窗。 */
  async zero() {
    await home()
    for (const [index, name] of [[1, 'kimi'], [0, 'deepseek'], [6, 'grok']]) {
      await page.locator('.fsub-root .p-choice').nth(index).click()
      await page.waitForTimeout(800)
      await shot('zero-' + name + '-pick')
      await page.locator('.fsub-root .p-hero').first().click()
      await page.waitForTimeout(1200)
      await shot('zero-' + name + '-detail')
      say(name + ' 详情：', await panelText())
      console.log(name, '按钮：', await panelButtons())
      const add = page.locator('.fsub-root button').filter({ hasText: /API key/ }).first()
      if (name === 'kimi' && await add.count()) {
        await add.click()
        await page.waitForTimeout(800)
        await shot('zero-kimi-keymodal')
        await page.keyboard.press('Escape')
        await page.waitForTimeout(500)
      }
      await back()
    }
  },
  /** 页头的浮动小人开关：打开 Codex / Claude / Gemini，看存储里有没有记下。 */
  async floatmenu() {
    await home()
    await page.locator('.fsub-root .p-menu-anchor button').first().click()
    await page.waitForTimeout(700)
    await shot('floatmenu')
    const rows = page.locator('.fsub-root .p-float-row')
    for (const name of ['Codex', 'Claude', 'Gemini']) {
      await rows.filter({ hasText: name }).first().locator('[role=switch], input, button').first().click()
      await page.waitForTimeout(300)
    }
    await shot('floatmenu-on')
    console.log('存储：', await page.evaluate(() => localStorage.getItem('forge-subscription.float.v1')))
    await page.keyboard.press('Escape')
    await page.waitForTimeout(400)
  },
  /** 离开订阅页，挨个点开小人的气泡（收起、展开各一张），再看五秒后是不是自己收起。 */
  async bubbles() {
    await byLabel('插件').click()
    await page.waitForTimeout(2500)
    await shot('float-all')
    const pets = page.locator('.fsub-float-layer .sbh-float')
    for (let index = 0; index < await pets.count(); index += 1) {
      const id = await pets.nth(index).getAttribute('data-mascot')
      await pets.nth(index).locator('.sbh-pet-hit').click()
      await page.waitForTimeout(1200)
      await shot('bubble-' + id)
      const bubble = pets.nth(index).locator('.sbh-bubble')
      if (!(await bubble.count())) { console.log(id, '没有气泡'); continue }
      say(id + ' 气泡：', await bubble.innerText())
      const toggle = bubble.locator('.p-bubble-toggle').first()
      if (await toggle.count()) { await toggle.click(); await page.waitForTimeout(900); await shot('bubble-' + id + '-expanded') }
    }
    await page.mouse.move(300, 300)
    await page.waitForTimeout(5600)
    console.log('指针离开五秒后还开着的气泡数：', await page.locator('.fsub-float-layer .sbh-bubble').count())
  },
  /** 接在 bubbles 之后：把第一个小人拖到左边，看贴边、翻面、位置有没有存下、拖完会不会误弹气泡。 */
  async drag() {
    const pet = page.locator('.fsub-float-layer .sbh-float').first()
    const box = await pet.boundingBox()
    await page.mouse.move(box.x + 52, box.y + 52)
    await page.mouse.down()
    await page.mouse.move(box.x - 200, box.y - 200, { steps: 8 })
    await page.waitForTimeout(200)
    await shot('drag-mid')
    await page.mouse.move(40, 420, { steps: 12 })
    await page.mouse.up()
    await page.waitForTimeout(900)
    await shot('drag-dropped')
    console.log('松手后位置：', JSON.stringify(await pet.boundingBox()), '存储：', await page.evaluate(() => localStorage.getItem('forge-subscription.float.v1')))
    console.log('拖完后开着的气泡数（应为 0）：', await page.locator('.fsub-float-layer .sbh-bubble').count())
    await pet.locator('.sbh-pet-hit').click()
    await page.waitForTimeout(1000)
    await shot('drag-left-bubble')
  },
  /**
   * ChatGPT 原生常规登录的详情页与两个登录弹窗（新契约：账号池、codex-browser / codex-device）。
   * 这一场自己在浏览器里接管宿主的回答，从不发起真的登录：
   *   - 盘点：从宿主取一次（之后都回同一份），把 ChatGPT 一栏改成新契约的样子——现有账号是经官方 codex 登录的旧账号
   *     （pool: null，只读），另加一个假的原生账号（pool: codex，当前）；CHATGPT_POOLS=2 时再加一个假的 SIWC 池和两个账号，看分组。
   *   - /login/*：整段在浏览器里回答（假的会话），一个请求也不到宿主；贴回的地址也只在浏览器里核对。
   *   - window.open 返回 null（弹出窗口被拦），另把发往 openai.com / chatgpt.com 的请求一律掐掉：截图时不会碰到 OpenAI。
   */
  async chatgpt() {
    const FAKE_STATE = 'FakeShotState-0000'
    const AUTHORIZE = 'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_fake&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&scope=openid+profile+email+offline_access&code_challenge=fake&code_challenge_method=S256&state=' + FAKE_STATE + '&originator=forge_subscription'
    const HINTS = {
      'codex-browser': '在任何一台电脑的浏览器里打开链接、登录并同意；浏览器最后停在打不开的 http://localhost:1455/auth/callback?… 页面时，把地址栏里的整段地址贴回这里。',
      'codex-device': '打开链接、输入设备码并同意。输码后一直没有反应的话，到 ChatGPT 设置 → 安全里打开「设备码登录」，或改用「OAuth 登录」。',
    }
    await context.route(/^https?:\/\/([^/]*\.)?(openai\.com|chatgpt\.com)(:\d+)?\//, (route) => route.abort())
    await page.addInitScript(() => { window.open = () => null })
    const iso = (ms) => new Date(ms).toISOString()
    const fakeAccount = (accountId, label, email, fields) => ({
      accountId, label, email, plan: 'plus', state: 'available', enabled: true, pinned: false, origin: 'managed', needsLogin: false,
      auth: 'codex-browser', pool: 'codex', multiplier: 1, cooldownUntil: null, balances: null,
      windows: [
        { kind: '5h', scope: null, usedPercent: 3, remainingPercent: 97, resetsAt: iso(Date.now() + 3.5 * 3600_000), status: null },
        { kind: 'weekly', scope: null, usedPercent: 36, remainingPercent: 64, resetsAt: iso(Date.now() + 4.2 * 86400_000), status: null },
      ],
      quotaSource: 'live', quotaError: null, quotaErrorCode: null, ageMs: 1800, actions: ['refresh', 'pin', 'disable', 'rename', 'relogin', 'remove'], ...fields,
    })
    const reshape = (inventory) => {
      for (const provider of inventory.providers ?? []) {
        if (!Array.isArray(provider.pools)) provider.pools = []
        for (const method of provider.login?.methods ?? []) if (method.kind === undefined && KIND_BY_ID[method.id]) method.kind = KIND_BY_ID[method.id]
        if (provider.id !== 'chatgpt') continue
        provider.login = { methods: [{ id: 'codex-browser', label: 'OAuth 登录', kind: 'oauth', pool: 'codex' }, { id: 'codex-device', label: '设备码登录', kind: 'device', pool: 'codex' }], canAdd: true }
        for (const account of provider.accounts) account.pool = null
        const native = fakeAccount('fake-native-1', 'ChatGPT 3', 'you@example.com', { pinned: true, actions: ['refresh', 'unpin', 'disable', 'rename', 'relogin', 'remove'] })
        const added = [native]
        provider.pools = [{ id: 'codex', name: 'ChatGPT（常规登录）', route: 'forge-chatgpt-codex', rotation: 'auto', current: native.accountId }]
        if (process.env.CHATGPT_POOLS === '2') {
          const siwc = (id, label, email, fields) => fakeAccount(id, label, email, { auth: 'siwc', pool: 'siwc', windows: [], quotaSource: 'unavailable', quotaError: '这种登录读不到剩余额度', quotaErrorCode: 'not-queryable', ageMs: null, state: 'unknown', ...fields })
          added.push(fakeAccount('fake-native-2', 'ChatGPT 4', 'device@example.com', { auth: 'codex-device', plan: 'pro' }))
          added.push(siwc('fake-siwc-1', 'SIWC', 'siwc@example.com', { pinned: true, actions: ['unpin', 'disable', 'rename', 'relogin', 'remove'] }))
          added.push(siwc('fake-siwc-2', 'SIWC 2', 'siwc2@example.com', { enabled: false, actions: ['enable', 'rename', 'relogin', 'remove'] }))
          provider.pools.push({ id: 'siwc', name: 'ChatGPT（SIWC）', route: 'forge-chatgpt-siwc', rotation: 'none', experimental: true, current: 'fake-siwc-1' })
        }
        provider.accounts = [...provider.accounts, ...added]
        provider.aggregate.totalCount += added.length
      }
      return inventory
    }
    let cached = null
    let session = null
    const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    const view = () => ({ ...session, expiresAt: iso(Date.now() + 10 * 60_000), inventory: null })
    await page.route('**/api/subscription/**', async (route) => {
      const request = route.request()
      const path = new URL(request.url()).pathname
      if (path.endsWith('/inventory') && request.method() === 'GET') {
        if (cached === null) {
          const response = await route.fetch()
          cached = reshape(await response.json())
        }
        return json(route, 200, { ...cached, at: iso(Date.now()) })
      }
      if (!path.includes('/login/')) return route.fallback()
      const body = JSON.parse(request.postData() || '{}')
      // 登录：整段在浏览器里回答，从不交给宿主。
      if (path.endsWith('/login/start')) {
        if (body.provider !== 'chatgpt') return json(route, 400, { ok: false, error: { code: 'BAD_REQUEST', message: '截图里只假装 ChatGPT 的登录' } })
        session = { id: 'lg_fakeshot' + Date.now(), provider: 'chatgpt', method: body.method, accountId: body.accountId ?? null, state: 'starting', needsCode: false, acceptsCallback: false, message: null, hint: HINTS[body.method], pool: 'codex', steps: 1 }
        return json(route, 200, { ok: true, login: view() })
      }
      if (session === null) return json(route, 404, { ok: false, error: { code: 'NOT_FOUND', message: '没有这次登录（可能已经结束太久）' } })
      if (path.endsWith('/login/status')) {
        if (session.state === 'starting') {
          Object.assign(session, session.method === 'codex-device'
            ? { state: 'pending', url: 'https://auth.openai.com/codex/device', userCode: 'J4QK-7ZP2M' }
            : { state: 'pending', url: AUTHORIZE, acceptsCallback: true })
        }
        return json(route, 200, { ok: true, login: view() })
      }
      if (path.endsWith('/login/submit')) {
        const pasted = typeof body.callbackUrl === 'string' ? body.callbackUrl : ''
        if (!pasted.includes('state=' + FAKE_STATE)) return json(route, 400, { ok: false, error: { code: 'BAD_REQUEST', message: '这不是这次登录的回调地址（state 对不上，可能来自另一次登录）' } })
        Object.assign(session, { state: 'verifying', message: null })
        return json(route, 200, { ok: true, login: view() })
      }
      if (path.endsWith('/login/cancel')) {
        Object.assign(session, { state: 'cancelled', acceptsCallback: false })
        return json(route, 200, { ok: true, login: view() })
      }
      return json(route, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'not faked' } })
    })
    await open()
    if (!(await panel())) return
    const tag = (process.env.SCHEME === 'dark' ? 'dark' : 'light') + '-' + (Number(process.env.W) || 1440)
    await page.locator('.fsub-root .p-choice').nth(2).click()
    await page.waitForTimeout(700)
    await page.locator('.fsub-root .p-hero').first().click()
    await page.waitForTimeout(1200)
    await shot('chatgpt-detail-' + tag)
    await shot('chatgpt-detail-full-' + tag, { fullPage: true })
    const sizes = await page.locator('.fsub-root .p-quota-toolbar .p-quota-actions button').evaluateAll((all) => all.map((button) => ({ text: button.textContent, h: Math.round(button.getBoundingClientRect().height), squeezed: button.scrollWidth > button.clientWidth + 1 })))
    console.log('工具条按钮', JSON.stringify(sizes))
    // 页面在面板自己的滚动区里：滚到底再截一张（原生账号、分组时的各池在下面）。
    const scroller = page.locator('.fsub-root .fsub-scroll').first()
    await scroller.evaluate((element) => { element.scrollTop = element.scrollHeight })
    await page.waitForTimeout(400)
    await shot('chatgpt-detail-bottom-' + tag)
    const heads = await page.locator('.fsub-root .fsub-pool-head').evaluateAll((all) => all.map((head) => ({ text: head.textContent, h: Math.round(head.getBoundingClientRect().height) })))
    if (heads.length > 0) {
      console.log('池的小标题', JSON.stringify(heads))
      await page.locator('.fsub-root .fsub-pool-head').first().scrollIntoViewIfNeeded()
      await page.waitForTimeout(300)
      await shot('chatgpt-detail-pools-' + tag)
    }
    await scroller.evaluate((element) => { element.scrollTop = 0 })
    await page.waitForTimeout(300)
    const cancel = async () => {
      const button = page.locator('.fsub-root [role=dialog] .sbh-flow-actions button').first()
      if (await button.count()) { await button.click(); await page.waitForTimeout(900) }
    }
    // 「OAuth 登录」：链接 + 贴回地址那一行；贴一个别的登录的地址（被拒，原话照写）；再贴这一次的（换令牌中）。
    await page.locator('.fsub-root .p-quota-actions button[data-method="codex-browser"]').click()
    await page.waitForTimeout(2400)
    await shot('chatgpt-oauth-pending-' + tag)
    const field = page.locator('.fsub-root [role=dialog] [data-paste="callback"] input').first()
    const submit = page.locator('.fsub-root [role=dialog] [data-paste="callback"] button').first()
    await field.fill('http://localhost:1455/auth/callback?code=not-a-real-code&state=OtherLogin-1111')
    await page.waitForTimeout(250)
    await shot('chatgpt-oauth-filled-' + tag)
    await submit.click()
    await page.waitForTimeout(700)
    await shot('chatgpt-oauth-refused-' + tag)
    await field.fill('http://localhost:1455/auth/callback?code=not-a-real-code&scope=openid&state=' + FAKE_STATE)
    await submit.click()
    await page.waitForTimeout(700)
    await shot('chatgpt-oauth-verifying-' + tag)
    say('OAuth 弹窗（换令牌中）：', await page.locator('.fsub-root [role=dialog]').first().innerText())
    await cancel()
    // 「设备码登录」：链接 + 码。
    await page.locator('.fsub-root .p-quota-actions button[data-method="codex-device"]').click()
    await page.waitForTimeout(2400)
    await shot('chatgpt-device-pending-' + tag)
    say('设备码弹窗：', await page.locator('.fsub-root [role=dialog]').first().innerText())
    await cancel()
    await shot('chatgpt-after-cancel-' + tag)
  },
  /** 接在 bubbles 之后：二十秒里小人换过哪些图（待机动图有没有播）。 */
  async idle() {
    const img = page.locator('.fsub-float-layer .sbh-pet').first()
    const seen = new Set()
    for (let round = 0; round < 40; round += 1) {
      seen.add((await img.getAttribute('src')).split('/').pop())
      await page.waitForTimeout(500)
    }
    console.log('二十秒里用过的图：', [...seen].join(', '))
  },
}

await open()
if (await panel()) {
  for (const name of (process.argv[2] || 'main').split(',')) {
    if (scenes[name]) await scenes[name]()
    else console.log('没有这个场景：', name, '；可用：', Object.keys(scenes).join(' '))
  }
} else {
  await shot('no-panel')
}
if (problems.length) console.log('页面报的问题：\n' + [...new Set(problems)].slice(0, 20).join('\n'))
await browser.close()
