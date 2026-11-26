// 起一个无头 Chromium（setup.sh 准备好的那一份），给 shot.mjs 和 proto.mjs 共用。
import { existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const shotsHome = process.env.FORGE_SHOTS_HOME || join(homedir(), '.cache', 'forge-panel-shots')

function shellPath() {
  const root = join(shotsHome, 'pw')
  if (!existsSync(root)) return null
  for (const build of readdirSync(root)) {
    const candidate = join(root, build, 'chrome-headless-shell-linux64', 'chrome-headless-shell')
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * @param {{ width?: number, height?: number, scheme?: 'light' | 'dark' }} [options]
 * @returns {Promise<{ browser: import('playwright-core').Browser, context: import('playwright-core').BrowserContext, page: import('playwright-core').Page, problems: string[] }>}
 */
export async function launch(options = {}) {
  const executablePath = shellPath()
  if (executablePath === null) throw new Error('没有找到无头浏览器，先运行 tools/panel-shots/setup.sh')
  // playwright-core 装在 shotsHome 里，不进仓库的依赖。
  const { chromium } = createRequire(join(shotsHome, 'package.json'))('playwright-core')
  const browser = await chromium.launch({
    executablePath,
    args: ['--no-sandbox', '--force-color-profile=srgb'],
    env: { ...process.env, LD_LIBRARY_PATH: join(shotsHome, 'root/usr/lib/x86_64-linux-gnu'), FONTCONFIG_FILE: join(shotsHome, 'fonts.conf') },
  })
  const context = await browser.newContext({
    viewport: { width: options.width || 1440, height: options.height || 900 },
    deviceScaleFactor: 1,
    locale: 'zh-CN',
    colorScheme: options.scheme || 'light',
  })
  const page = await context.newPage()
  const problems = []
  page.on('pageerror', (error) => problems.push('pageerror: ' + String(error).slice(0, 300)))
  page.on('console', (message) => { if (message.type() === 'error') problems.push('console: ' + message.text().slice(0, 300)) })
  page.on('requestfailed', (request) => problems.push('requestfailed: ' + new URL(request.url()).pathname.slice(0, 120)))
  return { browser, context, page, problems }
}

/** 页面文字里的邮箱只留域名。 */
export const mask = (text) => text.replace(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+)/g, '***@$1')
