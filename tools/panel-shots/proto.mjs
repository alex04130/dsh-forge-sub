// 把原型（~/work/forge-subscription/index.html）按同样的视口截图，和 shot.mjs 的截图并排对照。
//
//   node tools/panel-shots/proto.mjs
//
// 环境变量：PROTO（原型路径）、SHOTS_OUT、W / H。截出来的文件名都以 proto- 开头。
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { launch } from './browser.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const proto = process.env.PROTO || join(homedir(), 'work/forge-subscription/index.html')
const out = process.env.SHOTS_OUT || join(here, 'out')
mkdirSync(out, { recursive: true })

const { browser, page, problems } = await launch({ width: Number(process.env.W) || undefined, height: Number(process.env.H) || undefined })
const shot = async (name, options = {}) => {
  await page.screenshot({ path: join(out, 'proto-' + name + '.png'), ...options })
  console.log('shot', join(out, 'proto-' + name + '.png'))
}
const nav = async (label) => {
  await page.getByText(label, { exact: true }).first().click()
  await page.waitForTimeout(1000)
}

// 原型有 50 MB（内嵌图片），加载要等一会儿。
await page.goto(pathToFileURL(proto).href, { waitUntil: 'load', timeout: 120000 })
await page.waitForTimeout(2500)
await shot('main')
await shot('main-full', { fullPage: true })

// 每个小人的主卡片与详情页。
const choices = page.locator('.p-choice')
for (let index = 0; index < await choices.count(); index += 1) {
  await choices.nth(index).click()
  await page.waitForTimeout(700)
  await shot('pick-' + index)
  await page.locator('.p-hero').first().click()
  await page.waitForTimeout(1000)
  await shot('detail-' + index, { fullPage: true })
  await page.getByText('返回').first().click()
  await page.waitForTimeout(600)
}

// 浮动小人：全部打开，挨个点开气泡（收起、展开各一张）。
await nav('浮动小人')
const rows = page.locator('.p-float-row')
for (let index = 0; index < await rows.count(); index += 1) {
  const control = rows.nth(index).locator('[role=switch], input, button').first()
  if ((await control.getAttribute('aria-checked')) !== 'true') await control.click()
  await page.waitForTimeout(200)
}
await shot('float-all')
const pets = page.locator('.sbh-float')
for (let index = 0; index < await pets.count(); index += 1) {
  await pets.nth(index).locator('.sbh-pet-hit').first().click()
  await page.waitForTimeout(900)
  await shot('bubble-' + index)
  const toggle = page.locator('.sbh-bubble .p-bubble-toggle').first()
  if (await toggle.count()) { await toggle.click(); await page.waitForTimeout(800); await shot('bubble-' + index + '-expanded') }
}

if (problems.length) console.log('页面报的问题：\n' + [...new Set(problems)].slice(0, 10).join('\n'))
await browser.close()
