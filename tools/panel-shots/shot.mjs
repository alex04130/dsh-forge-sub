// 在真实浏览器里走一遍面板并截图。jsdom 的 panel-harness 查结构和规则，这里看像素：换行、挤压、遮挡、动画、深色。
//
//   node tools/panel-shots/shot.mjs <场景>[,<场景>…]
//
// 场景：main picker claude login zero floatmenu bubbles drag idle
// 环境变量：
//   DSH_BASE         正在运行的 DSH 地址，默认 http://127.0.0.1:3080
//   DSH_COOKIE_JAR   curl 格式的 cookie 文件（用启动链接换来的那份会话）；只交给浏览器，不打印
//   SHOTS_OUT        截图目录，默认 tools/panel-shots/out
//   W / H / SCHEME   视口宽高、light | dark
//   PICK             claude 场景里点第几个小人（默认 3）
//
// login 场景会真的调起一次官方登录流程（在托管的临时账号目录里），截完图就取消，不会完成登录。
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
  /** 接在 claude 之后：停在详情页上时点登录。 */
  async login() {
    const start = page.locator('.fsub-root button').filter({ hasText: /登录/ }).first()
    await start.click()
    await page.waitForTimeout(700)
    await shot('login-0')
    await page.waitForTimeout(6000)
    await shot('login-1')
    const modal = page.locator('.fsub-root [role=dialog]').first()
    if (await modal.count()) say('登录弹窗：', await modal.innerText())
    const cancel = page.locator('.fsub-root [role=dialog] button').filter({ hasText: /^取消$/ }).first()
    if (await cancel.count()) { await cancel.click(); await page.waitForTimeout(1500) }
    await shot('login-cancelled')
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
