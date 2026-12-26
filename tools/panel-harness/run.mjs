// 面板渲染检查：node tools/panel-harness/run.mjs
//
// 在 jsdom 里把 client/index.js 按宿主的方式加载并挂起来，假宿主按 docs/panel-contract.md 从夹具回答请求，
// 把每个状态渲染一遍：
//   - 每个状态导出一份文本大纲到 out/<场景>/<序号>-<状态>.txt，供人对照原型的大纲阅读；
//   - 每个状态都过一遍 lib/rules.mjs 里能机械检查的界面规则（面板一套，浮动层一套），场景里再加针对性的断言；
//   - 有任何一条不过，进程以非零退出。
// 只依赖本目录 node_modules 里的 react、react-dom、jsdom。
process.env.TZ = 'Asia/Shanghai'

import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
// selftest.mjs 用这两个变量让同一套检查去跑一份故意改坏的 client：PANEL_CLIENT 是那份文件，
// PANEL_VARIANT 是它的名字（大纲写到 out/_variants/<名字>/，始终在本目录的 out/ 之内）。
const variant = /^[a-z0-9-]+$/.test(process.env.PANEL_VARIANT ?? '') ? process.env.PANEL_VARIANT : null
const clientFile = variant !== null && process.env.PANEL_CLIENT ? process.env.PANEL_CLIENT : join(here, '..', '..', 'client', 'index.js')
const outDir = variant === null ? join(here, 'out') : join(here, 'out', '_variants', variant)
const { createRuntime, ORIGIN } = await import('./lib/env.mjs')
const { checkDom, checkOverlay, checkStatic, createCascade, entryRoots, isAllowedUrl, floatStateOf, petPositionOf, bubblePlacementOf } = await import('./lib/rules.mjs')
const fixtures = await import('./fixtures/inventory.mjs')
const catalogs = await import('./fixtures/models.mjs')
const { NATIVE_AUTHORIZE_URL, NATIVE_STATE, PASTE_MESSAGES, HINTS } = await import('./lib/host.mjs')

const FLOAT_KEY = 'forge-subscription.float.v1'
const print = (line) => process.stdout.write(line + '\n')
const runtime = await createRuntime(clientFile)

/** @type {Array<{ scenario: string, step: string, message: string }>} */
const failures = []
let checks = 0
let dumps = 0
const scenarios = []

// 清掉上一次的大纲。直接跑时留着 out/_variants/：selftest 可能正在那里写改坏的文件，同时跑这里不能把它们删掉。
if (variant === null && existsSync(outDir)) {
  for (const entry of readdirSync(outDir)) if (entry !== '_variants') rmSync(join(outDir, entry), { recursive: true, force: true })
} else {
  rmSync(outDir, { recursive: true, force: true })
}
mkdirSync(outDir, { recursive: true })

// ── 静态规则 ──────────────────────────────────────────────────────────────

const statics = checkStatic({ source: runtime.source, record: runtime.record, loaded: runtime.loaded, leaked: runtime.leaked, tokensFile: join(here, 'fixtures', 'dsw-tokens.txt') })
checks += 1
// 再让 jsdom 自带的 CSS 解析器过一遍样式表：每条规则都要解析得出声明，不能有解析报错。
{
  const { JSDOM, VirtualConsole } = await import('jsdom')
  const errors = []
  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', (error) => errors.push(String(error && error.message)))
  const sheet = new JSDOM('<!doctype html><html><head><style>' + statics.css + '</style></head><body></body></html>', { virtualConsole }).window.document.styleSheets[0]
  const flat = (rules) => [...rules].flatMap((rule) => (rule.cssRules && !rule.style ? flat(rule.cssRules) : [rule]))
  const parsed = flat(sheet.cssRules)
  const written = (statics.css.match(/\{/g) ?? []).length - [...sheet.cssRules].filter((rule) => rule.cssRules && !rule.style).length
  checks += 1
  for (const message of errors) statics.problems.push('样式表解析报错：' + message)
  if (parsed.length !== written) statics.problems.push('样式表写了 ' + written + ' 条规则，解析器认出 ' + parsed.length + ' 条')
  for (const rule of parsed) if (rule.style && rule.style.length === 0) statics.problems.push('这条规则没有解析出任何声明：' + rule.selectorText)
}
for (const message of statics.problems) failures.push({ scenario: '00-static', step: '源码与样式表', message })
/** 层叠：每个状态都按插件的样式表算一遍几处关键的样式（主按钮悬停、一行里的输入框与按钮、竖排的行、标题字距、气泡行高……）。 */
const cascade = createCascade(statics.css)
/** 一个容器照样式表排成几列。没写 grid-template-columns 就是一列。 */
const columnsOf = (element) => {
  const value = cascade.resolve(element, 'grid-template-columns')?.value ?? null
  if (value === null || value === 'none') return 1
  const repeat = /^repeat\((\d+)\s*,/.exec(value)
  return repeat ? Number(repeat[1]) : value.trim().split(/\s+/).length
}
const dictionaryKeys = (() => {
  const found = {}
  runtime.record.factory((name) => (name === 'react' ? new Proxy({}, { get: () => () => undefined }) : name.endsWith('client-store') ? { createSnapshotStore: () => ({ getSnapshot: () => ({}), subscribe: () => () => {}, set: () => {} }) } : {}))
    .apply({ effect: (run) => run(), locale: { register: (_namespace, dicts) => { Object.assign(found, dicts); return () => {} }, bind: () => (key) => key }, slots: { inject: (_name, run) => run(), register: () => () => {} } })
  return Object.keys(found.zh ?? {})
})()
writeFileSync(join(outDir, '00-static.txt'), [
  '# 静态检查',
  '',
  'client/index.js：' + runtime.source.length + ' 字符，' + runtime.source.split('\n').length + ' 行',
  '样式表：' + statics.css.length + ' 字符，类名 ' + statics.classes.size + ' 个',
  '字典键：' + dictionaryKeys.length + ' 个（中英各一份）',
  '',
  statics.problems.length === 0 ? '全部通过。' : statics.problems.map((line) => '未过：' + line).join('\n'),
  '',
].join('\n'))

// ── 场景框架 ──────────────────────────────────────────────────────────────

/**
 * @param {string} name
 * @param {Parameters<typeof runtime.start>[0]} options
 * @param {(s: any) => Promise<void>} body
 */
async function scenario(name, options, body) {
  const app = await runtime.start(options)
  const dir = join(outDir, name)
  mkdirSync(dir, { recursive: true })
  let index = 0
  let seen = 0
  let step = '(开始)'
  const fail = (message) => failures.push({ scenario: name, step, message })
  const s = {
    app,
    host: app.host,
    expect(condition, message) { checks += 1; if (!condition) fail(message) },
    equal(actual, expected, message) {
      checks += 1
      const left = JSON.stringify(actual)
      const right = JSON.stringify(expected)
      if (left !== right) fail(message + '：实际 ' + left + '，应为 ' + right)
    },
    /** 页面文字里有这一段（原样）。 */
    shows(text, message) { checks += 1; if (!app.text().includes(text)) fail((message ?? '页面上应有') + '「' + text + '」') },
    hides(text, message) { checks += 1; if (app.text().includes(text)) fail((message ?? '页面上不应有') + '「' + text + '」') },
    /** 自上次调用以来发给宿主的请求。 */
    calls() { const fresh = app.host.calls.slice(seen); seen = app.host.calls.length; return fresh },
    count(method, path) { return app.host.calls.filter((call) => call.method === method && call.path === path).length },
    last(path) { return app.host.calls.filter((call) => call.path === path).at(-1) ?? null },
    /** 浮动层的文字里有 / 没有这一段。 */
    oshows(text, message) { checks += 1; if (!app.overlayText().includes(text)) fail((message ?? '浮动层里应有') + '「' + text + '」') },
    ohides(text, message) { checks += 1; if (app.overlayText().includes(text)) fail((message ?? '浮动层里不应有') + '「' + text + '」') },
    /**
     * 导出这个状态的大纲，并过一遍通用规则：面板挂着就查面板，浮动层每次都查（面板挂着时它必须是空的）。
     * inventory: null 表示盘点还没到（或这一步不拿盘点对照）；switches: null 表示这一步不拿切号记录对照「最近切号」的内容。
     */
    async dump(label, extra = {}) {
      step = label
      index += 1
      dumps += 1
      const inventory = extra.inventory === undefined ? app.host.inventory() : extra.inventory
      const storage = window.localStorage.getItem(FLOAT_KEY)
      const problems = [
        ...(app.panelMounted ? checkDom({ container: app.container, inventory, switches: extra.switches === undefined ? app.host.switches() : extra.switches, models: extra.models === undefined ? app.host.models() : extra.models, tabs: app.tabs, events: app.events, noise: [], dictionaryKeys, cascade }) : []),
        ...checkOverlay({ overlay: app.overlay, mounted: app.overlayMounted, panelMounted: app.panelMounted, inventory, storage, viewport: app.viewport(), dictionaryKeys, cascade }),
        ...app.noise.map((line) => '渲染期间有输出：' + line),
      ]
      app.noise.length = 0
      checks += 1
      for (const message of problems) fail(message)
      const requests = app.host.calls.map((call) => {
        const body = call.body === undefined ? '' : ' ' + JSON.stringify(call.body, (key, value) => ((key === 'code' || key === 'value' || key === 'callbackUrl') && typeof value === 'string' ? '‹' + value.length + ' 个字符›' : value))
        return call.method + ' ' + call.path + body
      })
      writeFileSync(join(dir, String(index).padStart(2, '0') + '-' + label.replace(/[^\p{L}\p{N}._-]+/gu, '-') + '.txt'), [
        '# ' + name + ' / ' + label,
        '',
        app.panelMounted ? app.outline() : '（订阅页不在前台）',
        '',
        '## 浮动层（窗口 ' + app.viewport().width + '×' + app.viewport().height + '）',
        !app.overlayMounted ? '（没有挂）' : entryRoots(app.overlay).length === 0 ? '（不画：订阅页在前台）' : app.overlayOutline(),
        '',
        '## localStorage',
        FLOAT_KEY + ' = ' + (storage === null ? '（没有）' : storage),
        '',
        '## 到这一步为止发给宿主的请求',
        ...(requests.length === 0 ? ['（无）'] : requests),
        ...(problems.length === 0 ? [] : ['', '## 违规', ...problems.map((line) => '未过：' + line)]),
        '',
      ].join('\n'))
    },
    // 常用的几步
    async openDetail(seriesId) {
      const card = app.$('.p-summary[data-series="' + seriesId + '"]')
      if (card !== null) { await app.click(card); return }
      await app.click(app.$$('.p-choice')[['whale', 'kimi', 'gpt', 'xiaoke', 'gemini', 'fox', 'grok'].indexOf(seriesId)])
      await app.click('.p-hero')
    },
    card: (accountId) => app.need('[data-account="' + accountId + '"]'),
    action: (accountId, action) => app.need('[data-account="' + accountId + '"] [data-action="' + action + '"]'),
    /** 这一家工具条上加账号的按钮：给了 methodId 就是那一种方式的按钮，没给是第一个（主按钮）。 */
    add: (providerId, methodId) => app.need('[data-add="' + providerId + '"]' + (methodId === undefined ? '' : '[data-method="' + methodId + '"]')),
    /** 这一家工具条上各个登录按钮：[方式 id, 文字, 是不是主按钮]。 */
    toolbar: (providerId) => app.$$('[data-add="' + providerId + '"]').map((button) => [button.getAttribute('data-method'), button.textContent, button.classList.contains('p-action-primary')]),
    /**
     * 用某种方式加账号：点工具条上那一种方式的按钮（一种方式一个按钮，弹窗直接就是这一种）。
     * 返回这时进行中的登录在宿主里的 id（填 key 时是 null）。
     */
    async begin(providerId, methodId) {
      await app.click(app.need('[data-add="' + providerId + '"][data-method="' + methodId + '"]'))
      const session = app.host.session()
      return methodId === 'api-key' || session === null ? null : session.id
    },
    dialog: () => app.$('[role=dialog]'),
    /** 弹窗 / 弹层的退场动画放完。 */
    exit: () => app.advance(200),
  }
  try {
    await body(s)
  } catch (error) {
    fail('场景中途抛错：' + (error && error.stack ? error.stack : String(error)))
  }
  step = '(收尾)'
  try {
    await app.unmount()
    const left = app.clock.pending()
    checks += 1
    if (left.length > 0) fail('卸载之后还留着 ' + left.length + ' 个定时器：' + JSON.stringify(left))
    checks += 1
    for (const line of app.noise) fail('渲染期间有输出：' + line)
    checks += 1
    for (const call of app.host.calls) {
      if (call.origin !== ORIGIN) fail('请求发到了别的源：' + call.origin)
      if (call.credentials !== 'same-origin') fail('请求没有带 credentials: same-origin：' + call.path)
      if (call.method === 'POST' && call.headers['content-type'] !== 'application/json') fail('POST 没有带 content-type: application/json：' + call.path)
    }
  } catch (error) {
    fail('卸载时抛错：' + (error && error.stack ? error.stack : String(error)))
  }
  scenarios.push(name)
}

const SERIES = [['whale', 'DeepSeek'], ['kimi', 'Kimi'], ['gpt', 'Codex'], ['xiaoke', 'Claude'], ['gemini', 'Gemini'], ['fox', 'GLM'], ['grok', 'Grok']]

/** 主页、七个小人各选一次、七个详情页各开一次：三份夹具都走这一遍。 */
async function tour(s, titles) {
  const { app } = s
  await s.dump('主页')
  s.equal(app.need('.p-choice[aria-pressed=true]').textContent, 'DeepSeek', '一开始选中的小人')
  s.equal(app.$$('.p-choice').map((choice) => choice.textContent), SERIES.map(([, name]) => name), '小人行的顺序')
  s.expect(s.dialog() === null, '主页上不应有弹窗')
  for (const [index, [id]] of SERIES.entries()) {
    await app.click(app.$$('.p-choice')[index])
    s.equal(app.need('.p-hero').getAttribute('data-series'), id, '点小人后大卡换成它')
    await s.dump('选中-' + id)
  }
  for (const [id, name] of SERIES) {
    await s.openDetail(id)
    s.expect(app.$('.sbh-detail-page') !== null && app.$('.p-picker') === null, name + '：点开后整页换成详情页')
    s.expect(s.dialog() === null, name + '：详情页不是弹窗')
    s.equal(app.need('.sbh-head h1').textContent, titles[id], name + ' 详情页的标题')
    await s.dump('详情-' + id)
    await app.click(app.need('.sbh-head .sbh-btn.ghost'))
    s.expect(app.$('.p-picker') !== null, name + '：「‹ 返回」回到主页')
  }
}

// ── 01 真实盘点：三家已登录，四家还没有账号 ─────────────────────────────

let releaseFirstLoad = () => {}
await scenario('01-live', { inventory: fixtures.live(), prepare: (host) => { releaseFirstLoad = host.hold('GET inventory') } }, async (s) => {
  const { app } = s
  await app.mount()
  await s.dump('读取中', { inventory: null })
  s.shows('读取中…')
  s.expect(app.$('.p-hero') === null && app.$('.p-summary') === null, '盘点没到之前不画大卡和汇总卡')
  s.expect(app.$('.p-updated') === null, '盘点没到之前不写「更新于」')
  releaseFirstLoad()
  await app.settle()
  s.equal(s.calls().map((call) => call.method + ' ' + call.path), ['GET inventory'], '挂载后只读一次盘点')

  await tour(s, { whale: 'DeepSeek', kimi: 'Kimi', gpt: 'ChatGPT', xiaoke: 'Claude', gemini: 'Antigravity', fox: 'GLM', grok: 'Grok' })

  // 没有供应商的小人（GLM）：只写「未接入」，没有刷新按钮，也没有登录入口。
  await s.openDetail('fox')
  s.shows('未接入')
  s.equal(app.$$('.sbh-detail-page button').map((button) => button.textContent), ['‹ 返回'], 'GLM 详情页上的按钮')
  await app.press('Escape')
  s.expect(app.$('.p-picker') !== null, 'Esc 从详情页回到主页')

  // 大卡可以用键盘打开。
  await app.focus('.p-hero')
  await app.press('Enter', '.p-hero')
  s.expect(app.$('.sbh-detail-page') !== null, '大卡获焦后按回车进入详情')
  await app.press('Escape')
  await app.press(' ', '.p-hero')
  s.expect(app.$('.sbh-detail-page') !== null, '大卡获焦后按空格进入详情')
  await app.press('Escape')

  // 宿主在后台重读过期读数：过三秒再取一次，最多跟进三次。
  const before = s.count('GET', 'inventory')
  for (let round = 0; round < 5; round += 1) await app.advance(3000)
  s.equal(s.count('GET', 'inventory') - before, 3, '有旧读数时的跟进读取次数')
  // 之后每分钟读一次；每读一次又可以跟进三次。
  await app.advance(60_000 - 15_000 - 1)
  s.equal(s.count('GET', 'inventory') - before, 3, '一分钟之内不再读')
  await app.advance(1)
  s.equal(s.count('GET', 'inventory') - before, 4, '满一分钟读一次')
  await app.advance(15_000)
  s.equal(s.count('GET', 'inventory') - before, 7, '定时读取之后同样跟进三次')
  // 窗口看不见的时候不读。
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
  await app.advance(60_000)
  s.equal(s.count('GET', 'inventory') - before, 7, '窗口看不见时不读盘点')
  delete document.visibilityState
})

// ── 02 七家都有账号 ─────────────────────────────────────────────────────

await scenario('02-full', { inventory: fixtures.full() }, async (s) => {
  const { app } = s
  await app.mount()
  await tour(s, { whale: 'DeepSeek', kimi: 'Kimi', gpt: 'ChatGPT', xiaoke: 'Claude', gemini: 'Antigravity', fox: 'GLM', grok: 'Grok' })

  // 主页的文案与格式（原型主页的规则）。
  await app.click(app.$$('.p-choice')[0])
  const hero = () => app.need('.p-hero')
  s.equal(app.need('.p-updated').textContent, '更新于 23:03', '页头的更新时间')
  s.equal(hero().querySelector('.p-count').textContent, '1 个 API · 2 个 OpenCode', 'DeepSeek 大卡的账号数')
  s.equal([...hero().querySelectorAll('.p-money > div')].map((entry) => entry.textContent), ['USD24.80', 'CNY8.50'], 'DeepSeek 大卡的余额')
  s.equal(hero().querySelector('.p-source-label').textContent, 'OpenCode', '归到 DeepSeek 名下的那家的小标题')
  s.equal(columnsOf(hero().querySelector('.p-windows')), 1, 'OpenCode 的三条窗口每条独占一行（owner-decisions：不分列）')
  s.equal([...hero().querySelectorAll('.p-window')].map((row) => [...row.querySelectorAll('span')].map((span) => span.textContent)),
    [['5 小时', '剩余 80%', '2 小时后重置'], ['本周', '剩余 35%', '3 天后重置'], ['本月', '剩余 65%', '12 天后重置']], 'OpenCode 的三条窗口')
  s.equal([...hero().querySelectorAll('.p-track i')].map((fill) => fill.style.width), ['80%', '35%', '65%'], '条的宽度')
  const summary = (id) => [...app.need('.p-summary[data-series="' + id + '"]').children].map((child) => child.textContent)
  s.equal(summary('whale'), ['DeepSeek1 API + 2 OpenCode', '24.80 USD', '8.50 CNY', 'OpenCode · 本周剩余 35%'], 'DeepSeek 汇总卡')
  s.equal(summary('kimi'), ['Kimi1 个账号', '剩余 61%', '本周 · 3 天后重置'], 'Kimi 汇总卡')
  s.equal(summary('gpt'), ['Codex2 个账号', '剩余 26%', '本周 · 3 天后重置'], 'Codex 汇总卡')
  s.equal(app.need('.p-summary[data-series="gpt"] .p-summary-value').getAttribute('data-tone'), 'warn', 'Codex 汇总卡的色调')
  s.equal(summary('xiaoke'), ['Claude2 个账号', '剩余 36.2%', '本周 · 3 天后重置'], 'Claude 汇总卡（非整数保留一位小数）')
  s.equal(summary('gemini'), ['Gemini2 个账号', '剩余 25%', 'Claude + GPT-OSS 周（共享） · 3 天后重置'], 'Gemini 汇总卡（照归档版：池名和窗口写在一起）')
  s.equal(summary('grok'), ['Grok1 个账号', '剩余 75%', '本周 · 3 天后重置'], 'Grok 汇总卡')
  await app.click(app.$$('.p-choice')[4])
  s.equal(columnsOf(hero().querySelector('.p-windows')), 1, '窗口再多也是一行一条')
  s.equal([...hero().querySelectorAll('.p-window-head > span:first-child')].map((label) => label.textContent),
    ['Gemini 5h', 'Gemini 周', 'Claude + GPT-OSS 5h（共享）', 'Claude + GPT-OSS 周（共享）'], 'Gemini 大卡照归档版：按池分组，Gemini 在前，共享池在后')
  await app.click(app.$$('.p-choice')[1])
  s.equal(columnsOf(hero().querySelector('.p-windows')), 1, '两条窗口时也是一行一条')

  // 详情页的文案与格式（原型详情页的规则）。
  /**
   * 点这一家某种方式的按钮：弹窗直接就是这一种（没有切换方式的分段）。读出发起的请求和弹窗标题，再按 Esc 关掉。
   * @returns {Promise<[any, string]>} [发起登录的请求体（填 key 时是 null）, 弹窗标题]
   */
  const opens = async (providerId, methodId, inspect) => {
    s.calls()
    await app.click(s.add(providerId, methodId))
    s.expect(s.dialog().querySelector('.sbh-seg, [data-method], [aria-pressed]') === null, providerId + ' ' + methodId + '：弹窗里没有切换方式的分段')
    if (inspect) inspect(s.dialog())
    const started = s.calls().filter((call) => call.path === 'login/start').map((call) => call.body)
    const got = [started.length === 0 ? null : started[0], s.dialog().getAttribute('aria-label')]
    await app.press('Escape')
    await s.exit()
    return got
  }
  await s.openDetail('gpt')
  s.equal(app.need('.sbh-updated').textContent, '更新于 23:03:11', '详情页的更新时间带秒')
  s.equal(app.need('.p-quota-toolbar .p-count').textContent, '2 个账号', '工具条上的账号数')
  s.equal(s.toolbar('chatgpt'), [['codex-browser', 'OAuth 登录', true], ['codex-device', '设备码登录', false]], 'ChatGPT：常规登录的两种方式各一个按钮，按种类称呼，「OAuth 登录」在前、是主按钮')
  s.equal(await opens('chatgpt', 'codex-device'), [{ provider: 'chatgpt', method: 'codex-device' }, '登录 ChatGPT · 设备码'], 'ChatGPT「设备码登录」：直接按设备码发起')
  s.equal(await opens('chatgpt', 'codex-browser'), [{ provider: 'chatgpt', method: 'codex-browser' }, '登录 ChatGPT · OAuth'], 'ChatGPT「OAuth 登录」：直接按浏览器授权发起')
  s.equal(app.$$('.p-total-section .sbh-group').map((group) => [...group.querySelectorAll('span')].map((span) => span.textContent)),
    [['5h 窗口', '剩余 64%', '2 小时后重置'], ['周窗口', '剩余 26%', '3 天后重置']], 'ChatGPT 的总额度')
  const work = s.card('gpt-work')
  s.equal([...work.querySelectorAll('.sbh-group')].map((group) => group.className + ' | ' + group.querySelector('.pct').textContent + ' | ' + (group.querySelector('.sbh-bar i')?.style.width ?? '无')),
    ['sbh-group ok | 剩余 36% | 36%', 'sbh-group danger | 剩余 0% | 1%'], '确实用尽的窗口写 0% 并画一小截')
  s.expect(work.textContent.includes('额度已用尽') && work.querySelector('.sbh-dot').classList.contains('danger'), '用尽的账号标红点并写「额度已用尽」')
  await app.press('Escape')
  await s.openDetail('xiaoke')
  s.equal(s.toolbar('claude'), [['oauth', 'OAuth 登录', true], ['token', '长期 token', false]], 'Claude：「OAuth 登录」「长期 token」各一个按钮')
  s.equal(await opens('claude', 'token'), [{ provider: 'claude', method: 'token' }, '登录 Claude · 长期 token'], 'Claude「长期 token」：直接按 token 方式发起')
  s.equal([...s.card('cl-studio').querySelectorAll('.sbh-badge')].map((badge) => badge.textContent), ['max', 'OAuth', '5 倍'], 'Studio 账号的徽章（两种方式时标出它是哪一种，和按钮同一个叫法）')
  s.equal([...s.card('cl-main').querySelectorAll('.sbh-badge')].map((badge) => badge.textContent), ['当前', 'team', 'OAuth', '系统登录'], '缺省登录账号的徽章')
  s.equal([...s.card('cl-main').querySelectorAll('.label')].map((label) => label.textContent), ['5h 窗口', '周窗口', 'Fable · 周窗口'], 'Claude 账号的窗口名')
  await app.press('Escape')
  await s.openDetail('whale')
  s.equal(app.$$('.p-quota-toolbar').map((bar) => bar.firstElementChild.textContent), ['1 个账号', 'OpenCode · 2 个账号'], 'DeepSeek 详情页的两家')
  // DeepSeek 只有一个 key 位置，已经占了（宿主给 canAdd: false）：没有「添加 API key」，换 key 在卡上。
  s.equal(s.toolbar('deepseek'), [], 'DeepSeek 的 key 位置占了：工具条上没有加账号的按钮')
  s.equal(app.$$('.p-quota-actions button').map((button) => button.textContent), ['添加 API key'], '只剩 OpenCode 的 key 入口')
  s.equal(s.action('ds-key', 'set-key').textContent, '更换 key', 'DeepSeek 卡上是「更换 key」')
  s.equal([...s.card('oc-work').querySelectorAll('.sbh-badge')].map((badge) => badge.textContent), ['当前', '经 OpenCode'], 'OpenCode 账号的徽章')
  s.equal([...app.need('.p-total-section').querySelectorAll('.p-money > div')].map((entry) => entry.textContent), ['USD24.80', 'CNY8.50'], 'DeepSeek 的总余额')
  await app.press('Escape')
  await s.openDetail('kimi')
  // Kimi 只用 API key；key 号池有六个位置，只占了一个（宿主给 canAdd: true）：工具条上是「添加 API key」，没有登录按钮；换 key 在卡上。
  s.equal(s.toolbar('kimi'), [['api-key', '添加 API key', true]], 'Kimi 的 key 号池没放满：工具条上只有「添加 API key」，没有登录按钮')
  s.equal(app.$$('.p-quota-actions button').map((button) => button.textContent), ['添加 API key'], 'Kimi 的工具条上只有这一个按钮')
  app.events.length = 0
  s.calls()
  await app.click(s.action('kimi-key', 'set-key'))
  s.equal(s.dialog().getAttribute('aria-label'), 'Kimi · API key', 'Kimi「更换 key」的弹窗标题')
  s.expect(s.dialog().querySelector('input[type=password]') !== null && s.dialog().querySelector('[data-login-state]') === null, 'Kimi「更换 key」：弹窗里是填 key（不走登录）')
  s.equal(app.events.filter((event) => event.type === 'open').length, 0, 'Kimi：填 key 不开标签页')
  s.equal(s.calls().filter((call) => call.path === 'login/start').length, 0, 'Kimi：不发起登录')
  await app.press('Escape')
  await s.exit()
  await app.press('Escape')
  await s.openDetail('grok')
  s.equal(s.toolbar('grok'), [['device', '设备码登录', true], ['api-key', '添加 API key', false]], 'Grok：「设备码登录」「添加 API key」各一个按钮')
  await app.press('Escape')

  // 时间往前走，倒计时跟着变（不用等下一次盘点）。
  await app.click(app.$$('.p-choice')[1])
  await app.advance(30 * 60_000)
  s.equal([...hero().querySelectorAll('.p-reset')].map((reset) => reset.textContent), ['1 小时 30 分钟后重置', '2 天后重置'], '拨快 30 分钟后的主页倒计时')
  await s.openDetail('kimi')
  s.equal([...s.card('kimi-key').querySelectorAll('.sbh-reset')].map((reset) => reset.textContent), ['1 小时 30 分钟后重置', '2 天 23 小时后重置'], '拨快 30 分钟后的详情页倒计时')
  await app.press('Escape')
  await app.advance(95 * 60_000)
  s.equal([...hero().querySelectorAll('.p-reset')].map((reset) => reset.textContent), ['已重置', '2 天后重置'], '重置时刻过了以后')
  await s.dump('主页-两小时后')
})

// ── 03 读不到 / 旧读数 / 要登录 / 冷却 / 停用 / 没有账号 ───────────────────

await scenario('03-edge', { inventory: fixtures.edge() }, async (s) => {
  const { app } = s
  const R = fixtures.REASONS
  await app.mount()
  await tour(s, { whale: 'DeepSeek', kimi: 'Kimi', gpt: 'ChatGPT', xiaoke: 'Claude', gemini: 'Antigravity', fox: 'GLM', grok: 'Grok' })

  /**
   * 这份夹具里没有任何确实偏低或为 0 的读数：额度上出现红色或「剩余 0%」就是把读不到画成了 0。
   * （红字的「重新登录」提醒是另一回事：这份夹具里有要重新登录的账号。）
   */
  const noFalseAlarm = (where) => {
    s.hides('剩余 0%', where + '：不应有')
    s.expect(app.$$('.p-window [data-tone=danger], .p-summary-value[data-tone=danger], .sbh-group.danger, .sbh-bar.danger, .sbh-dot.danger').length === 0, where + '：额度上不应有任何红色')
  }
  noFalseAlarm('主页')
  const summary = (id) => [...app.need('.p-summary[data-series="' + id + '"]').children].map((child) => child.textContent)
  s.equal(summary('whale'), ['DeepSeek1 API + 2 OpenCode', '查不到', R.deepseek, 'DeepSeek · 需更换 key', 'OpenCode · 本周剩余 47%'], 'key 被拒的 DeepSeek 汇总卡：原因原样，另标出要换 key')
  const tones = (id) => [...app.need('.p-summary[data-series="' + id + '"]').querySelectorAll('.p-summary-sub[data-tone]')].map((line) => line.textContent + ':' + line.getAttribute('data-tone'))
  s.equal(tones('whale'), ['DeepSeek · 需更换 key:danger'], 'key 被拒的提醒是红字')
  s.equal(summary('kimi'), ['Kimi0 个账号', '未接入'], '没有账号的 Kimi 汇总卡：只写「未接入」，不带原因')
  s.equal(summary('gemini'), ['Gemini0 个账号', '未接入'], '没有账号的 Gemini 汇总卡：只写「未接入」，不带原因')
  s.equal(summary('xiaoke'), ['Claude3 个账号', '剩余 56.5%', '本周 · 3 天后重置', '1 天前', 'Expired · 重新登录'], 'Claude 汇总卡：读数旧了只写「1 天前」；要重新登录的写「Expired · 重新登录」')
  s.equal(tones('xiaoke'), ['1 天前:warn', 'Expired · 重新登录:danger'], 'Claude 汇总卡：读数多旧是警示色（不变），「重新登录」是红字')
  s.equal(app.need('.p-summary[data-series="kimi"] .p-summary-value').getAttribute('data-tone'), 'normal', '「未接入」是正常色（原型）')
  await app.click(app.$$('.p-choice')[1])
  s.equal([...app.need('.p-hero-info').children].map((child) => child.className + ':' + child.textContent), ['p-hero-heading:Kimi', 'p-empty:未接入'], '没有账号的 Kimi 大卡：只写「未接入」')
  s.equal(summary('grok'), ['Grok1 个账号', '查不到', R.grokKey], '查不了额度的 Grok 汇总卡')
  s.equal(app.$$('.p-summary .p-status').map((dot) => dot.getAttribute('data-state')), ['unknown', 'unknown', 'available', 'available', 'unknown', 'unknown'], '汇总卡的圆点跟着状态走')

  // 汇总里读不到的那条窗口：空条，没有数字。
  await app.click(app.$$('.p-choice')[0])
  const monthly = app.$$('.p-hero .p-window')[2]
  s.equal([...monthly.querySelectorAll('span')].map((span) => span.textContent), ['本月'], '读不到的窗口只有名字')
  s.expect(monthly.querySelector('.p-track') !== null && monthly.querySelector('.p-track').children.length === 0, '读不到的窗口画空条')

  await s.openDetail('gpt')
  noFalseAlarm('ChatGPT 详情页')
  const unreadable = s.card('gpt-null')
  s.equal([...unreadable.querySelectorAll('.sbh-group')].map((group) => group.className + ' | ' + [...group.querySelectorAll('span')].map((span) => span.textContent).join(',') + ' | ' + group.querySelector('.sbh-bar').children.length),
    ['sbh-group unknown | 5h 窗口 | 0', 'sbh-group unknown | 周窗口 | 0'], '读不到的账号窗口：只有名字和空条')
  s.expect(unreadable.querySelector('.fsub-reason').textContent === R.nullWindows, '读不到的原因原样显示')
  s.equal([...s.card('gpt-stale').querySelectorAll('.sbh-badge')].map((badge) => badge.textContent), ['plus', '设备码', '4 小时前'], '读数旧了的徽章只写多久之前')
  s.equal([...s.card('gpt-stale').querySelectorAll('.sbh-reset')].map((reset) => reset.textContent), ['已重置', '3 天后重置'], '旧读数里已经过去的重置时刻')
  s.expect(s.card('gpt-off').classList.contains('muted') && s.card('gpt-off').textContent.includes('已停用'), '停用的账号变淡并标「已停用」')
  s.equal([...s.card('gpt-off').querySelectorAll('[data-action]')].map((button) => button.textContent), ['启用', '设为当前', '重命名', '重新登录', '移除'], '停用账号的动作（原型的先后：启用在前）')
  s.equal([...s.card('gpt-cooling').querySelectorAll('.sbh-badge')].map((badge) => badge.textContent), ['pro', 'OAuth', '冷却至 23:15'], '冷却中的徽章（浏览器方式和工具条上一样叫 OAuth）')
  s.equal([...s.card('gpt-cooling').querySelectorAll('[data-action]')].map((button) => button.textContent), ['刷新', '停用', '设为当前', '重命名', '重新登录', '清除冷却', '移除'], '冷却中账号的动作（原型的先后：停用、设为当前、重新登录、清除冷却、移除）')
  await s.dump('ChatGPT-冷却中')

  // 冷却到点：不用等下一次盘点，徽标自己消失。
  await app.advance(12 * 60_000 + 100)
  s.expect(!s.card('gpt-cooling').textContent.includes('冷却至'), '冷却结束后徽标自己消失')
  s.expect(!s.card('gpt-cooling').querySelector('.sbh-dot').classList.contains('warn'), '冷却结束后状态点恢复')
  s.expect(s.card('gpt-cooling').querySelector('[data-action=clear-cooldown]') === null, '冷却结束后「清除冷却」也跟着收起（不等下一次盘点）')
  await s.dump('ChatGPT-冷却结束')
  await app.press('Escape')

  await s.openDetail('xiaoke')
  noFalseAlarm('Claude 详情页')
  s.equal([...s.card('cl-expired').querySelectorAll('.sbh-badge')].map((badge) => badge.className + ':' + badge.textContent), ['sbh-badge:pro', 'sbh-badge:OAuth', 'sbh-badge danger:重新登录', 'sbh-badge warn:1 天前'], '登录失效账号的徽章：红字「重新登录」，读数多旧')
  s.equal([...s.card('cl-token').querySelectorAll('.sbh-badge')].map((badge) => badge.textContent), ['长期 token'], '长期 token 账号标出它的登录方式')
  s.expect(s.card('cl-expired').querySelector('.sbh-dot').classList.contains('warn'), '登录失效账号是黄点')
  s.expect(s.card('cl-token').textContent.includes(R.token) && s.card('cl-token').querySelector('[data-action=refresh]') === null, '长期 token 账号：写明读不到，没有「刷新」')
  await app.press('Escape')
  await s.openDetail('gemini')
  s.equal(app.$$('.p-detail-content > *').map((child) => child.className + ':' + child.textContent), ['p-quota-toolbar:0 个账号OAuth 登录', 'sbh-empty fsub-headline:未接入', 'fsub-jump-row:模型与设置 ›'], '没有账号的一家：工具条（带「OAuth 登录」）+「未接入」，不写原因')
  await app.press('Escape')
})

// 03b 清除冷却（要在冷却到点之前点）
await scenario('03b-clear-cooldown', { inventory: fixtures.edge() }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('gpt')
  s.calls()
  await app.click(s.action('gpt-cooling', 'clear-cooldown'))
  s.equal(s.calls().map((call) => [call.method, call.path, call.body]), [['POST', 'cooldown/clear', { accountId: 'gpt-cooling', provider: 'chatgpt' }]], '清除冷却的请求')
  s.expect(!s.card('gpt-cooling').textContent.includes('冷却至') && s.card('gpt-cooling').querySelector('[data-action=clear-cooldown]') === null, '清除后徽标和按钮都没了')
  await s.dump('清除冷却之后')
})

// ── 04 账号动作与刷新 ───────────────────────────────────────────────────

await scenario('04-actions', { inventory: fixtures.full() }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('xiaoke')
  s.calls()
  const request = () => s.calls().map((call) => [call.path, call.body])
  const badges = (id) => [...s.card(id).querySelectorAll('.sbh-badge')].map((badge) => badge.textContent)

  await app.click(s.action('cl-studio', 'pin'))
  s.equal(request(), [['accounts/pin', { accountId: 'cl-studio', provider: 'claude' }]], '设为当前的请求')
  s.expect(badges('cl-studio').includes('当前') && !badges('cl-main').includes('当前'), '「当前」换到了 Studio')
  s.equal(s.action('cl-studio', 'unpin').textContent, '取消当前', '设为当前之后按钮换成「取消当前」')
  await s.dump('设为当前之后')
  await app.click(s.action('cl-studio', 'unpin'))
  s.equal(request(), [['accounts/unpin', { accountId: 'cl-studio', provider: 'claude' }]], '取消当前的请求')

  await app.click(s.action('cl-studio', 'disable'))
  s.equal(request(), [['accounts/disable', { accountId: 'cl-studio', provider: 'claude' }]], '停用的请求')
  s.expect(s.card('cl-studio').classList.contains('muted') && badges('cl-studio').includes('已停用') && s.card('cl-studio').querySelector('.sbh-dot').classList.contains('off'), '停用后变淡、标「已停用」、灰点')
  await s.dump('停用之后')
  await app.click(s.action('cl-studio', 'enable'))
  s.equal(request(), [['accounts/enable', { accountId: 'cl-studio', provider: 'claude' }]], '启用的请求')

  // 重命名：就地改；Esc 只关掉编辑框，不离开详情页。
  await app.click(s.action('cl-studio', 'rename'))
  const editor = () => s.card('cl-studio').querySelector('.fsub-rename input')
  s.expect(editor() !== null && editor().value === 'Studio', '重命名：名字变成输入框，里面是现在的名字')
  await s.dump('重命名-编辑中')
  await app.press('Escape')
  s.expect(app.$('.sbh-detail-page') !== null, 'Esc 只关掉编辑框，不离开详情页')
  s.equal(app.$('[data-account="cl-studio"] .fsub-rename')?.getAttribute('data-closing') ?? null, 'true', 'Esc 之后编辑框在退场（收起也有动画，不是一下子换回去）')
  await s.dump('重命名-收起中')
  await s.exit()
  s.expect(editor() === null && s.card('cl-studio').querySelector('.sbh-name.fsub-swap-in') !== null, '退场放完：名字淡入回来')
  s.expect(document.activeElement === s.action('cl-studio', 'rename'), '编辑框收起后焦点回到「重命名」')
  await app.click(s.action('cl-studio', 'rename'))
  await app.type(editor(), '  Studio 2  ')
  await app.press('Enter', editor())
  s.equal(request(), [['accounts/rename', { accountId: 'cl-studio', label: 'Studio 2' }]], '重命名的请求')
  await s.exit()
  s.equal(s.card('cl-studio').querySelector('.sbh-name').textContent, 'Studio 2', '改完的名字')

  // 移除：先变成「确认移除」，不点就退回去。
  await app.click(s.action('cl-studio', 'remove'))
  s.equal(s.action('cl-studio', 'remove').textContent, '确认移除', '第一次点「移除」只是变成「确认移除」')
  s.equal(request(), [], '第一次点「移除」不发请求')
  await s.dump('移除-待确认')
  await app.advance(4100)
  s.equal(s.action('cl-studio', 'remove').textContent, '移除', '几秒不点，「确认移除」退回「移除」')
  await app.focus(s.action('cl-studio', 'remove'))
  await app.click(s.action('cl-studio', 'remove'))
  await app.focus(s.action('cl-main', 'refresh'))
  s.equal(s.action('cl-studio', 'remove').textContent, '移除', '焦点离开，「确认移除」退回「移除」')

  // 动作失败：宿主的原文留在这张卡上。
  host.failOnce('POST accounts/disable', 409, 'AMBIGUOUS_ACCOUNT', '这个 accountId 在两家里都有，请带上 provider')
  await app.click(s.action('cl-studio', 'disable'))
  s.equal(s.card('cl-studio').querySelector('[role=alert]')?.textContent, '这个 accountId 在两家里都有，请带上 provider', '动作失败的原文')
  await s.dump('动作失败')
  s.calls()

  // 单个账号刷新：忙的时候这张卡的按钮都不能点；失败时写上这家的原话。
  let release = host.hold('POST refresh')
  await app.click(s.action('cl-main', 'refresh'))
  s.expect(s.card('cl-main').getAttribute('aria-busy') === 'true' && [...s.card('cl-main').querySelectorAll('button')].every((button) => button.disabled), '账号刷新中：这张卡的按钮都禁用')
  s.expect(!s.action('cl-studio', 'refresh').disabled, '别的账号不受影响')
  release()
  await app.settle()
  s.equal(request(), [['refresh', { provider: 'claude', accountId: 'cl-main' }]], '单个账号刷新的请求')
  s.expect(!s.action('cl-main', 'refresh').disabled, '刷新完按钮恢复')
  host.failOnce('POST refresh', 502, 'QUOTA_UPSTREAM_ERROR', 'Claude Agent SDK: usage unavailable (HTTP 529 overloaded_error)')
  await app.click(s.action('cl-main', 'refresh'))
  s.equal(s.card('cl-main').querySelector('[role=alert]')?.textContent, 'Claude Agent SDK: usage unavailable (HTTP 529 overloaded_error)', '账号刷新失败的原文')

  await app.click(s.action('cl-studio', 'remove'))
  await app.click(s.action('cl-studio', 'remove'))
  s.equal(s.last('accounts/remove').body, { accountId: 'cl-studio', provider: 'claude' }, '移除的请求')
  s.expect(app.$('[data-account="cl-studio"]') === null, '移除后这张卡没了')
  s.equal(app.need('.p-quota-toolbar .p-count').textContent, '1 个账号', '账号数跟着变')
  s.calls()

  // 整页刷新：按钮写「刷新中」并禁用，回来后恢复。
  const refreshButton = () => app.need('.sbh-head button:last-child')
  release = host.hold('POST refresh')
  await app.click(refreshButton())
  s.expect(refreshButton().textContent === '刷新中' && refreshButton().disabled, '详情页刷新中：按钮写「刷新中」并禁用')
  await s.dump('详情页刷新中')
  release()
  await app.settle()
  s.expect(refreshButton().textContent === '刷新' && !refreshButton().disabled, '详情页刷新完：按钮恢复')
  s.equal(request(), [['refresh', { provider: 'claude' }]], '详情页刷新只刷这一家')
  await app.press('Escape')

  // DeepSeek 的详情页带着 OpenCode：两家各刷一次。
  await s.openDetail('whale')
  await app.click(refreshButton())
  s.equal(request().filter(([path]) => path !== 'switches'), [['refresh', { provider: 'deepseek' }], ['refresh', { provider: 'opencode' }]], 'DeepSeek 详情页刷新它名下的两家')
  await app.press('Escape')

  // 主页刷新：图标转、按钮禁用；部分失败与整个失败都把原文留在页面上。
  const icon = () => app.need('[aria-label="刷新额度"]')
  release = host.hold('POST refresh')
  await app.click(icon())
  s.expect(icon().classList.contains('is-busy') && icon().disabled && icon().getAttribute('aria-busy') === 'true', '主页刷新中：图标转并禁用')
  await s.dump('主页刷新中')
  release()
  await app.settle()
  s.expect(!icon().classList.contains('is-busy') && !icon().disabled, '主页刷新完：按钮恢复')
  s.equal(request(), [['refresh', {}]], '主页刷新全部')

  host.respondOnce('POST refresh', 200, {
    ok: false, refreshed: [], skipped: [],
    failures: [{ provider: 'chatgpt', accountId: 'gpt-work', code: 'QUOTA_RATE_LIMITED', message: '429 Too Many Requests: rate limit reached for the usage endpoint' }],
    inventory: { ...host.inventory(), at: new Date(app.clock.now).toISOString() },
  })
  await app.click(icon())
  s.equal(app.$$('.fsub-alerts .sbh-err').map((line) => line.textContent), ['ChatGPT · Work：429 Too Many Requests: rate limit reached for the usage endpoint'], '部分失败：逐条写出是哪家哪个账号、原文是什么')
  await s.dump('主页刷新-部分失败')
  await s.openDetail('xiaoke')
  s.expect(app.$('.fsub-alerts') === null, '别家的失败不写在这家的详情页上')
  await app.press('Escape')
  await s.openDetail('gpt')
  s.expect(app.$$('.fsub-alerts .sbh-err').length === 1, '这家的失败写在它的详情页上')
  await app.press('Escape')

  host.failOnce('POST refresh', 502, 'QUOTA_UPSTREAM_UNREACHABLE', 'fetch failed: connect ECONNREFUSED 127.0.0.1:443')
  await app.click(icon())
  s.equal(app.$$('.fsub-alerts .sbh-err').map((line) => line.textContent), ['fetch failed: connect ECONNREFUSED 127.0.0.1:443'], '整个刷新失败的原文')
  s.expect(app.$('.p-hero') !== null && !icon().disabled, '刷新失败后页面照常、按钮可再点')
  await s.dump('主页刷新-失败')
  await app.click(icon())
  s.expect(app.$('.fsub-alerts') === null, '再刷新成功后提示消失')
})

// ── 05 读取失败 ─────────────────────────────────────────────────────────

const CORRUPT = '状态文件 accounts.json 读不出来：Unexpected token } in JSON at position 418'
await scenario('05-load-errors', { inventory: fixtures.full(), prepare: (host) => host.failOnce('GET inventory', 500, 'STATE_CORRUPT', CORRUPT) }, async (s) => {
  const { app, host } = s
  await app.mount()
  s.equal(app.$$('.fsub-alerts .sbh-err').map((line) => line.textContent), [CORRUPT], '第一次读取失败：原文')
  s.equal(app.$$('.fsub-load button').map((button) => button.textContent), ['重试'], '第一次读取失败：有「重试」')
  s.expect(app.$('.p-hero') === null && app.$('.p-updated') === null, '读取失败时不画数据，也不写「更新于」')
  await s.dump('第一次读取失败', { inventory: null })
  await app.click('.fsub-load button')
  s.expect(app.$('.p-hero') !== null && app.$('.fsub-alerts') === null, '重试成功后正常显示')

  // 之后的定时读取失败：旧盘点留着（「更新于」还是原来的时刻），失败原文写在上面。
  host.failOnce('GET inventory', 503, 'INTERNAL', 'Service Unavailable')
  await app.advance(60_000)
  s.equal(app.$$('.fsub-alerts .sbh-err').map((line) => line.textContent), ['Service Unavailable'], '定时读取失败：原文')
  s.expect(app.$('.p-hero') !== null && app.need('.p-updated').textContent === '更新于 23:03', '定时读取失败：旧盘点和它的时刻都还在')
  await s.dump('定时读取失败')
  await app.advance(60_000)
  s.expect(app.$('.fsub-alerts') === null && app.need('.p-updated').textContent === '更新于 23:05', '下一次读到了：提示消失，时刻更新')

  // 宿主没给 message 时不编句子，只写状态码。
  host.respondOnce('GET inventory', 500, {})
  await app.advance(60_000)
  s.equal(app.$$('.fsub-alerts .sbh-err').map((line) => line.textContent), ['HTTP 500'], '宿主没给原因时只写状态码')
})

// ── 06 页头的浮动小人开关 ───────────────────────────────────────────────

await scenario('06-float-menu', { inventory: fixtures.full() }, async (s) => {
  const { app } = s
  const stored = () => JSON.parse(window.localStorage.getItem(FLOAT_KEY))
  const trigger = () => app.need('[aria-label="浮动小人设置"]')
  const switches = () => app.$$('.p-popover .p-switch')
  await app.mount()
  s.expect(window.localStorage.getItem(FLOAT_KEY) === null, '没动开关之前不写存储')
  await app.click(trigger())
  s.equal(trigger().getAttribute('aria-expanded'), 'true', '弹层打开')
  s.equal(app.$$('.p-float-row span').map((row) => row.textContent), SERIES.map(([, name]) => name), '七个小人各一行')
  s.equal(switches().map((button) => button.getAttribute('aria-checked')), ['true', 'false', 'false', 'false', 'false', 'false', 'false'], '缺省只开 DeepSeek')
  s.equal(app.need('.p-popover h2 .p-count').textContent, '1/7', '开着几个')
  await s.dump('弹层打开')

  await app.click(switches()[1])
  s.equal(stored(), { enabled: ['whale', 'kimi'], pos: {} }, '打开 Kimi 之后的存储')
  s.equal(app.need('.p-popover h2 .p-count').textContent, '2/7', '计数跟着变')
  s.expect(app.$('.p-popover') !== null, '点开关不关弹层')

  // 浮动层拖动后只写存储、不发通知（原型的写法）；这时再点开关，位置不能丢。
  window.localStorage.setItem(FLOAT_KEY, JSON.stringify({ enabled: ['whale', 'kimi'], pos: { whale: { x: 8, y: 292 }, kimi: { x: 912, y: 656 } } }))
  await app.click(switches()[4])
  s.equal(stored(), { enabled: ['whale', 'kimi', 'gemini'], pos: { whale: { x: 8, y: 292 }, kimi: { x: 912, y: 656 } } }, '拖动后再点开关：位置还在')
  await app.click(switches()[0])
  s.equal(stored(), { enabled: ['kimi', 'gemini'], pos: { whale: { x: 8, y: 292 }, kimi: { x: 912, y: 656 } } }, '关掉一个：位置仍然保留')
  await s.dump('切换之后')

  // Esc 只关弹层；退场有动画，放完才卸载。
  await app.press('Escape')
  s.equal(app.need('.p-popover').getAttribute('data-closing'), 'true', 'Esc 之后弹层在退场')
  s.equal(trigger().getAttribute('aria-expanded'), 'false', 'Esc 之后按钮状态')
  await s.dump('弹层退场中')
  await s.exit()
  s.expect(app.$('.p-popover') === null && app.$('.p-picker') !== null, '退场后弹层卸载，页面不变')

  // 点外面关。
  await app.click(trigger())
  await app.pointerDown('.p-picker')
  await s.exit()
  s.expect(app.$('.p-popover') === null, '点弹层外面关闭')
  // 再点一次按钮关。
  await app.click(trigger())
  await app.click(trigger())
  await s.exit()
  s.expect(app.$('.p-popover') === null, '再点一次按钮关闭')

  // 存储里有不认识的 id：丢掉。
  window.localStorage.setItem(FLOAT_KEY, JSON.stringify({ enabled: ['whale', 'bogus', 'whale'], pos: { bogus: { x: 1, y: 1 }, whale: { x: 'a' } } }))
  await app.act(() => { window.dispatchEvent(new window.Event('storage')) })
  await app.click(trigger())
  s.equal(app.need('.p-popover h2 .p-count').textContent, '1/7', '不认识的 id 不算')
  await app.click(switches()[6])
  s.equal(stored(), { enabled: ['whale', 'grok'], pos: {} }, '写回时把不认识的丢掉')
  await app.press('Escape')
  await s.exit()
})

// ── 07 登录：三种流程 × 成功 / 失败 / 取消 / 过期 ─────────────────────────

// paste：这种方式等着贴回什么——授权码（code）、浏览器最后停下的回调地址（callback），或者什么都不用贴（null）。
// chatgpt 的两种是插件原生的常规登录：device 是设备码，browser 是浏览器授权（回调 http://localhost:1455/auth/callback 本机不监听，
// 成功只能靠贴回地址）；贴回地址的各种结局在 23-login-callback-* 里，设备码的在 27-chatgpt-device-* 里。
const FLOWS = {
  device: { title: '设备码', series: 'gpt', provider: 'chatgpt', method: 'codex-device', modalTitle: '登录 ChatGPT · 设备码', url: 'https://auth.openai.com/codex/device', userCode: '7K2P-QX9MW', paste: null, waiting: '等待设备码确认' },
  browser: { title: '浏览器授权（贴回地址）', series: 'gpt', provider: 'chatgpt', method: 'codex-browser', modalTitle: '登录 ChatGPT · OAuth', url: NATIVE_AUTHORIZE_URL, paste: 'callback', waiting: '等待浏览器授权' },
  oauth: { title: '链接加贴回代码', series: 'xiaoke', provider: 'claude', method: 'oauth', modalTitle: '登录 Claude · OAuth', url: 'https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a&response_type=code', paste: 'code', waiting: '等待输入授权码' },
}
/** 浏览器最后停下的那个地址（假的授权码；state 是这次登录的）。授权码是秘密：哪里都不该再找得到它。 */
const NATIVE_CODE = 'ac_NativeCode-1f2e3d4c5b6a'
const NATIVE_CALLBACK = 'http://localhost:1455/auth/callback?code=' + NATIVE_CODE + '&scope=openid+profile+email+offline_access&state=' + NATIVE_STATE
const PASTE = {
  code: { placeholder: '粘贴授权码或回调链接', button: '提交授权码' },
  callback: { placeholder: '粘贴浏览器地址栏里的回调地址', button: '提交地址' },
}
const VENDOR_FAILURE = 'Login was not completed: access_denied (the user denied the request on the consent page)'
const SECRETS = ['WRONG-CODE-0a1b2c3d', 'CORRECT-CODE-9f8e7d6c']

/** 弹窗里、存储里、输出里都不该再找得到贴进来的东西。 */
function noTrace(s, secret, where) {
  const { app } = s
  const inDom = app.container.innerHTML.includes(secret) || app.$$('input').some((input) => input.value.includes(secret))
  s.expect(!inDom, where + '：提交后页面上不该还留着贴进来的内容')
  const inStorage = Object.keys(window.localStorage).some((key) => String(window.localStorage.getItem(key)).includes(secret)) || Object.keys(window.sessionStorage).some((key) => String(window.sessionStorage.getItem(key)).includes(secret))
  s.expect(!inStorage, where + '：贴进来的内容不该进浏览器存储')
  s.expect(!app.noise.some((line) => line.includes(secret)), where + '：贴进来的内容不该进日志')
}

for (const [flowId, flow] of Object.entries(FLOWS)) {
  for (const outcome of ['成功', '失败', '取消', '过期']) {
    await scenario('07-login-' + flowId + '-' + outcome, { inventory: fixtures.full() }, async (s) => {
      const { app, host } = s
      host.setCorrectCode(SECRETS[1])
      await app.mount()
      await s.openDetail(flow.series)
      const accountsBefore = app.$$('[data-account]').length
      app.events.length = 0
      s.calls()

      // 点工具条上这种方式的按钮：同一下点击里先开空白标签页，再按这种方式向宿主发起（弹窗里没有换方式的地方）。
      const sid = await s.begin(flow.provider, flow.method)
      s.equal(s.calls().map((call) => [call.path, call.body]), [['login/start', { provider: flow.provider, method: flow.method }]], '发起登录的请求：就是按钮的那种方式')
      s.expect(s.dialog().querySelector('.sbh-seg, [data-method], [aria-pressed]') === null, '弹窗里没有切换方式的分段')
      s.equal(app.events.slice(-2).map((event) => event.type + ' ' + (event.url ?? event.path)), ['open about:blank', 'fetch login/start'], '点击时先开标签页，再发起登录')
      const tab = app.tabs.at(-1)
      const opened = app.events.filter((event) => event.type === 'open').length
      const cancelsBefore = s.count('POST', 'login/cancel')
      s.expect(s.dialog() !== null && s.dialog().getAttribute('aria-modal') === 'true', '登录在弹窗里')
      s.equal(s.dialog().getAttribute('aria-label'), flow.modalTitle, '弹窗标题')
      s.equal(app.need('[data-login-state]').textContent, '正在启动登录', '刚发起时的进度')
      s.expect(app.$('.sbh-spinner') !== null, '进行中有转圈')
      s.expect(app.$('.sbh-detail-page') !== null, '弹窗开在详情页之上，详情页还在')
      s.expect(app.need('.fsub-scroll').hasAttribute('inert') && s.dialog().closest('.fsub-scroll') === null, '弹窗开着时后面的页面不接收焦点（inert），弹窗自己不在其中')
      s.equal([tab.navigations, tab.document.title, tab.document.body.textContent], [[], '正在启动登录', '正在启动登录'], '链接没到之前标签页不导向任何地方，上面只写一行进度')
      await s.dump('发起')

      // 1.5 秒后第一次问状态：拿到链接（和设备码）。
      await app.advance(1499)
      s.equal(s.calls().length, 0, '1.5 秒之内不问状态')
      await app.advance(1)
      s.equal(s.calls().map((call) => [call.path, call.body]), [['login/status', { id: sid }]], '1.5 秒后问一次状态')
      s.equal(tab.navigations, [flow.url], '链接到了：预先开好的标签页被导过去')
      s.equal(app.need('.sbh-flow-link.sbh-input').value, flow.url, '链接也写在弹窗里')
      const anchor = app.need('a.sbh-flow-link')
      s.equal([anchor.getAttribute('href'), anchor.getAttribute('target'), anchor.getAttribute('rel'), anchor.textContent], [flow.url, '_blank', 'noopener noreferrer', '在新标签页打开'], '弹窗里的链接')
      s.equal(app.need('[data-login-state]').textContent, flow.waiting, '等待中的进度')
      s.equal(app.$('.sbh-flow-code')?.textContent ?? null, flow.userCode ?? null, '设备码')
      s.expect(!Object.values(HINTS).some((hint) => s.dialog().textContent.includes(hint)), '宿主给的说明句子（hint）不画')
      const codeInput = () => app.$('.sbh-modal input:not([readonly])')
      s.expect((codeInput() !== null) === (flow.paste !== null), flow.paste !== null ? '等着贴回：有输入框' : '不用贴回：没有输入框')
      if (flow.paste !== null) {
        s.equal(app.$$('.sbh-modal [data-paste]').map((row) => row.getAttribute('data-paste')), [flow.paste], '贴回的那一行是这一种')
        s.equal(codeInput().getAttribute('placeholder'), PASTE[flow.paste].placeholder, '输入框的占位文字（说明要贴什么）')
        s.equal(app.need('.sbh-modal [data-paste] button').textContent, PASTE[flow.paste].button, '提交按钮')
        s.expect(document.activeElement === codeInput(), '输入框自动获得焦点')
        s.expect(app.need('.sbh-modal .sbh-flow-row button').disabled, '没填之前不能提交')
      }
      await s.dump('等待授权')
      await app.advance(3000)
      s.equal(s.calls().map((call) => call.path), ['login/status', 'login/status'], '之后每 1.5 秒问一次')

      const finish = async () => {
        const settled = host.calls.length
        await app.advance(6000)
        s.equal(host.calls.slice(settled).filter((call) => call.path.startsWith('login/')).length, 0, '结束之后不再问状态')
      }

      if (outcome === '成功') {
        if (flow.paste === 'code') {
          // 先贴一段错的：官方工具的原话显示出来，可以再贴。
          await app.type(codeInput(), '  ' + SECRETS[0] + '  ')
          s.expect(!app.need('.sbh-modal .sbh-flow-row button').disabled, '填了之后可以提交')
          await app.click(app.need('.sbh-modal .sbh-flow-row button'))
          s.equal(s.calls().map((call) => [call.path, call.body]), [['login/submit', { id: 'lg_000001', code: SECRETS[0] }]], '贴回代码的请求')
          noTrace(s, SECRETS[0], '贴回代码')
          s.equal(app.need('[data-login-state]').textContent, '正在校验授权码', '提交后的进度')
          s.expect(codeInput() === null, '校验期间不能再贴')
          await s.dump('校验中')
          await app.advance(1500)
          s.equal(app.need('.sbh-modal [role=alert]').textContent, 'Invalid code. Please make sure the full code was copied', '代码不对：官方工具的原话')
          s.expect(codeInput() !== null && codeInput().value === '', '可以重新贴，输入框是空的')
          await s.dump('代码被拒')
          await app.type(codeInput(), SECRETS[1])
          await app.press('Enter', codeInput())
          s.equal(s.last('login/submit').body, { id: 'lg_000001', code: SECRETS[1] }, '回车也能提交')
          noTrace(s, SECRETS[1], '第二次贴回代码')
        } else if (flow.paste === 'callback') {
          // 插件原生的浏览器授权：本机不监听回调，贴回浏览器最后停下的地址才会成。
          await app.type(codeInput(), NATIVE_CALLBACK)
          await app.click(app.need('.sbh-modal [data-paste] button'))
          s.equal(s.calls().map((call) => [call.path, call.body]), [['login/submit', { id: sid, callbackUrl: NATIVE_CALLBACK }]], '贴回地址的请求')
          noTrace(s, NATIVE_CODE, '贴回地址')
          s.equal(app.need('[data-login-state]').textContent, '正在校验授权码', '宿主在换令牌：校验中')
          await s.dump('换令牌中')
        } else {
          host.step({ state: 'authorized' })
        }
        await app.advance(1500)
        s.expect(s.dialog() !== null && app.need('.sbh-modal').getAttribute('data-closing') === 'true', '登录成了：弹窗开始退场')
        await s.exit()
        s.expect(s.dialog() === null, '弹窗关掉')
        s.equal(app.need('.sbh-login-notice').textContent, '登录成功', '成功的提示')
        s.expect(!app.need('.fsub-scroll').hasAttribute('inert'), '弹窗关掉后页面恢复可操作')
        s.equal(app.$$('[data-account]').length, accountsBefore + 1, '新账号出现在页面上（用的是登录结果带回的盘点）')
        s.equal(s.count('POST', 'login/cancel') - cancelsBefore, 0, '成功不发取消')
        await s.dump('登录成功')
      } else if (outcome === '失败' || outcome === '过期') {
        const message = outcome === '失败' ? VENDOR_FAILURE : '登录超时'
        host.step({ state: outcome === '失败' ? 'failed' : 'expired', message })
        await app.advance(1500)
        s.equal(app.need('[data-login-state]').textContent, outcome === '失败' ? '失败' : '已超时', '结束时的进度')
        s.equal(app.$$('.sbh-modal [role=alert]').map((line) => line.textContent), [message], '原因原样显示')
        s.expect(app.$('.sbh-spinner') === null && app.$('a.sbh-flow-link') === null && codeInput() === null, '结束后不再转圈，链接和输入框收起')
        s.equal(app.$$('.sbh-flow-actions button').map((button) => button.textContent), ['关闭'], '结束后只剩「关闭」')
        await s.dump(outcome)
        await app.click(app.need('.sbh-flow-actions button'))
        await s.exit()
        s.expect(s.dialog() === null && app.$('.sbh-detail-page') !== null, '关闭后回到详情页')
        s.equal(s.count('POST', 'login/cancel') - cancelsBefore, 0, '已经结束的登录不再发取消')
        s.equal(app.$$('[data-account]').length, accountsBefore, '账号没有变')
      } else {
        s.equal(app.$$('.sbh-flow-actions button').map((button) => button.textContent), ['取消'], '进行中只有「取消」')
        await app.click(app.need('.sbh-flow-actions button'))
        s.equal(s.calls().map((call) => [call.path, call.body]), [['login/cancel', { id: sid }]], '取消的请求')
        s.equal(app.need('.sbh-modal').getAttribute('data-closing'), 'true', '弹窗退场')
        await s.dump('取消-退场中')
        await s.exit()
        s.expect(s.dialog() === null && app.$('.sbh-detail-page') !== null, '取消后回到详情页')
        s.equal(host.session().state, 'cancelled', '宿主那边这次登录已取消')
      }
      await finish()
      s.equal(app.events.filter((event) => event.type === 'open').length, opened, '发起之后再没有开过标签页')
    })
  }
}

// ── 08 登录：其余情形 ───────────────────────────────────────────────────

// 重新登录：带上账号；知道它原来怎么登录的就沿用那种方式。
await scenario('08-relogin', { inventory: fixtures.edge() }, async (s) => {
  const { app, host } = s
  host.setCorrectCode(SECRETS[1])
  await app.mount()
  await s.openDetail('xiaoke')
  s.calls()
  await app.click(s.action('cl-expired', 'relogin'))
  s.equal(s.calls().map((call) => [call.path, call.body]), [['login/start', { provider: 'claude', method: 'oauth', accountId: 'cl-expired' }]], '重新登录的请求')
  s.equal(s.dialog().getAttribute('aria-label'), '重新登录 Expired · OAuth', '重新登录的弹窗标题（Claude 有两种方式：带上它原来那一种）')
  await app.advance(1500)
  await s.dump('重新登录-等待授权')
  await app.type('.sbh-modal input:not([readonly])', SECRETS[1])
  await app.click(app.need('.sbh-modal .sbh-flow-row button'))
  await app.advance(1500)
  await s.exit()
  s.expect(s.dialog() === null && s.card('cl-expired').querySelector('.sbh-badge.danger') === null, '重新登录成功：红字「重新登录」消失')
  s.equal(app.$$('[data-account]').length, 3, '重新登录不新增账号')
  await s.dump('重新登录-成功')
  // 长期 token 的账号：沿用 token 方式，标题里带上方式的名字。
  await app.click(s.action('cl-token', 'relogin'))
  s.equal(s.last('login/start').body, { provider: 'claude', method: 'token', accountId: 'cl-token' }, 'token 账号重新登录沿用 token 方式')
  s.equal(s.dialog().getAttribute('aria-label'), '重新登录 Token · 长期 token', 'token 方式的标题')
  await app.press('Escape')
  await s.exit()
})

// 不知道原来怎么登录的（auth 为 null）：不指定方式，让宿主挑。
await scenario('08-relogin-unknown-auth', { inventory: fixtures.live() }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('xiaoke')
  await app.click(s.action('9cbfbaef0bb9', 'relogin'))
  s.equal(s.last('login/start').body, { provider: 'claude', accountId: '9cbfbaef0bb9' }, '不知道原来的方式时不带 method')
  await app.press('Escape')
  await s.exit()
})

// Esc 一次只关最上面的一层：登录弹窗 → 详情页 → 主页。
await scenario('08-esc-layers', { inventory: fixtures.full() }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('gpt')
  await s.begin('chatgpt', 'codex-device')
  await app.advance(1500)
  await app.press('Escape')
  s.equal(s.last('login/cancel')?.body ?? null, { id: 'lg_000001' }, '第一次 Esc：取消登录')
  s.expect(app.$('.sbh-detail-page') !== null, '第一次 Esc：详情页还在')
  s.equal(app.need('.sbh-modal').getAttribute('data-closing'), 'true', '第一次 Esc：弹窗退场')
  await s.dump('第一次-Esc')
  await s.exit()
  s.expect(s.dialog() === null && app.$('.sbh-detail-page') !== null, '弹窗关了，详情页还在')
  await app.press('Escape')
  s.expect(app.$('.sbh-detail-page') === null && app.$('.p-picker') !== null, '第二次 Esc：回到主页')
  await app.press('Escape')
  s.expect(app.$('.p-picker') !== null, '主页上再按 Esc 没有东西可关')
  // 弹窗在退场的那一小段时间里再按 Esc，不会连带把详情页也关掉之外的东西弄乱。
  await s.openDetail('gpt')
  await s.begin('chatgpt', 'codex-browser')
  await app.press('Escape')
  await app.press('Escape')
  await s.exit()
  s.expect(s.dialog() === null && app.$('.p-picker') !== null, '连按两次 Esc：先关弹窗，再回主页')
})

// 链接还没到就关了弹窗：空白标签页关掉；等宿主回了会话 id 再补发取消。
await scenario('08-cancel-before-start', { inventory: fixtures.full() }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('gpt')
  const release = host.hold('POST login/start')
  app.events.length = 0
  await s.begin('chatgpt', 'codex-device')
  await s.dump('发起请求还没回来')
  await app.press('Escape')
  await s.exit()
  s.expect(s.dialog() === null, '弹窗关掉')
  s.equal(app.events.map((event) => event.type), ['open', 'fetch', 'close-tab'], '没用上的空白标签页被关掉')
  s.equal(s.count('POST', 'login/cancel'), 0, '还不知道会话 id，先不发取消')
  release()
  await app.settle()
  s.equal(s.last('login/cancel')?.body ?? null, { id: 'lg_000001' }, '宿主回了会话 id 之后补发取消')
  await app.advance(5000)
  s.equal(s.count('POST', 'login/status'), 0, '不会去问一个已经放弃的登录')
})

// 发起就失败 / 宿主忘了这次登录 / 问状态时一时不通 / 贴回被拒。
await scenario('08-login-errors', { inventory: fixtures.full() }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('xiaoke')

  host.failOnce('POST login/start', 400, 'ACTION_UNSUPPORTED', '这台机器上没有装这家的官方 CLI')
  app.events.length = 0
  await s.begin('claude', 'oauth')
  s.equal(app.need('[data-login-state]').textContent, '失败', '发起失败的进度')
  s.equal(app.$$('.sbh-modal [role=alert]').map((line) => line.textContent), ['这台机器上没有装这家的官方 CLI'], '发起失败的原文')
  s.equal(app.$$('.sbh-flow-actions button').map((button) => button.textContent), ['关闭'], '发起失败后只剩「关闭」')
  s.equal(app.events.map((event) => event.type), ['open', 'fetch', 'close-tab'], '发起失败：空白标签页关掉')
  await s.dump('发起失败')
  await app.pointerDown('.sbh-modal')
  await s.exit()
  s.expect(s.dialog() === null, '已经结束的弹窗，点遮罩可以关')
  s.equal(s.count('POST', 'login/cancel'), 0, '没有会话，不发取消')

  // 进行中点遮罩不会取消（切回页面时很容易点到）。
  await s.begin('claude', 'oauth')
  await app.advance(1500)
  await app.pointerDown('.sbh-modal')
  await s.exit()
  s.expect(s.dialog() !== null && s.count('POST', 'login/cancel') === 0, '进行中点遮罩：弹窗还在，没有取消')

  // 贴回时宿主拒绝：原文留着，下一次问状态不会把它冲掉。
  host.failOnce('POST login/submit', 400, 'BAD_REQUEST', '上一段代码还在校验')
  await app.type('.sbh-modal input:not([readonly])', 'ANY-CODE-1234')
  await app.click(app.need('.sbh-modal .sbh-flow-row button'))
  s.equal(app.$$('.sbh-modal [role=alert]').map((line) => line.textContent), ['上一段代码还在校验'], '贴回被拒的原文')
  await app.advance(1500)
  s.equal(app.$$('.sbh-modal [role=alert]').map((line) => line.textContent), ['上一段代码还在校验'], '问过一次状态之后原文还在')
  noTrace(s, 'ANY-CODE-1234', '贴回被拒')

  // 问状态一时不通：写出原文，继续问；通了就消掉。
  host.failOnce('POST login/status', 502, 'INTERNAL', 'Bad Gateway')
  await app.advance(1500)
  s.expect(app.$$('.sbh-modal [role=alert]').some((line) => line.textContent === 'Bad Gateway'), '问状态失败的原文')
  await s.dump('问状态失败')
  const asked = s.count('POST', 'login/status')
  await app.advance(1500)
  s.equal(s.count('POST', 'login/status'), asked + 1, '问状态失败后继续问')
  s.expect(!app.$$('.sbh-modal [role=alert]').some((line) => line.textContent === 'Bad Gateway'), '通了之后提示消掉')

  // 宿主已经没有这次登录了（404）：停下来，原文留着。
  host.forget()
  await app.advance(1500)
  s.expect(app.$$('.sbh-modal [role=alert]').some((line) => line.textContent === '没有这次登录（可能已经结束太久）'), '宿主忘了这次登录：原文')
  s.equal(app.$$('.sbh-flow-actions button').map((button) => button.textContent), ['关闭'], '宿主忘了这次登录：只剩「关闭」')
  const stopped = s.count('POST', 'login/status')
  await app.advance(6000)
  s.equal(s.count('POST', 'login/status'), stopped, '宿主忘了这次登录：不再问')
  await s.dump('宿主已无此登录')
  await app.click(app.need('.sbh-flow-actions button'))
  await s.exit()
  s.equal(s.count('POST', 'login/cancel'), 0, '已经不存在的登录不发取消')
})

// 先发的后到：贴回代码之前发出的那次状态查询晚到了，不能把界面倒回「等待输入」。
await scenario('08-out-of-order', { inventory: fixtures.full() }, async (s) => {
  const { app, host } = s
  host.setCorrectCode(SECRETS[1])
  await app.mount()
  await s.openDetail('xiaoke')
  await s.begin('claude', 'oauth')
  await app.advance(1500)
  const release = host.hold('POST login/status', { early: true })
  await app.advance(1500)
  await app.type('.sbh-modal input:not([readonly])', SECRETS[1])
  await app.click(app.need('.sbh-modal .sbh-flow-row button'))
  s.equal(app.need('[data-login-state]').textContent, '正在校验授权码', '贴回之后在校验')
  release()
  await app.settle()
  s.equal(app.need('[data-login-state]').textContent, '正在校验授权码', '更早发出的回答晚到了：不采用')
  s.expect(app.$('.sbh-modal input:not([readonly])') === null, '界面没有倒回「等待输入」')
  await app.advance(1500)
  await s.exit()
  s.expect(s.dialog() === null && app.need('.sbh-login-notice').textContent === '登录成功', '之后照常完成')
})

// 取消没发成：弹窗已经关了，原文写在页面上。
await scenario('08-cancel-failed', { inventory: fixtures.full() }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('gpt')
  await s.begin('chatgpt', 'codex-device')
  await app.advance(1500)
  host.failOnce('POST login/cancel', 500, 'INTERNAL', '取消没有得到回应（vendor text）')
  await app.click(app.need('.sbh-flow-actions button'))
  await s.exit()
  s.equal(app.$$('.fsub-alerts .sbh-err').map((line) => line.textContent), ['取消没有得到回应（vendor text）'], '取消失败的原文')
  await s.dump('取消失败')
})

// 离开面板时还开着登录：向宿主取消。
await scenario('08-unmount-during-login', { inventory: fixtures.full() }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('gemini')
  await s.begin('agy', 'oauth')
  await app.advance(1500)
  s.equal(s.dialog().getAttribute('aria-label'), '登录 Antigravity', 'Antigravity 的弹窗标题')
  await s.dump('Antigravity-等待授权')
  await app.unmount()
  await app.settle()
  s.equal(s.last('login/cancel')?.body ?? null, { id: 'lg_000001' }, '卸载时取消进行中的登录')
})

// 宿主给的链接只有 https 或本机 http 才会被打开、才会做成链接。
const URLS = ['javascript:alert(document.cookie)', 'http://evil.example/login', 'data:text/html,<script>alert(1)</script>', 'file:///etc/passwd', '//evil.example/x', 'http://127.0.0.1.evil.example/', 'http://127.0.0.1:1455/auth/callback', 'http://localhost:1455/auth/callback', 'https://accounts.google.com/o/oauth2/v2/auth?client_id=1']
await scenario('08-url-safety', { inventory: fixtures.full() }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('gemini')
  for (const [index, url] of URLS.entries()) {
    const allowed = isAllowedUrl(url)
    host.setFirstStep({ state: 'pending', url, needsCode: true })
    app.events.length = 0
    app.tabs.length = 0
    await s.begin('agy', 'oauth')
    await app.advance(1500)
    s.equal(app.need('.sbh-flow-link.sbh-input').value, url, '链接的原文照常显示（纯文本）')
    s.equal(app.$('a.sbh-flow-link')?.getAttribute('href') ?? null, allowed ? new URL(url).href : null, (allowed ? '允许的地址做成链接：' : '不允许的地址不做成链接：') + url)
    s.equal(app.tabs[0].navigations, allowed ? [new URL(url).href] : [], (allowed ? '允许的地址导过去：' : '不允许的地址不导过去：') + url)
    s.equal(app.tabs[0].closed, !allowed, allowed ? '标签页留着' : '空白标签页关掉')
    if (index === 0 || index === URLS.length - 1) await s.dump(allowed ? '允许的链接' : '不允许的链接')
    await app.press('Escape')
    await s.exit()
  }
})

// 浏览器拦了弹出窗口：链接照样写在弹窗里，可以自己点。
await scenario('08-popup-blocked', { inventory: fixtures.full(), popupBlocked: true }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('gpt')
  await s.begin('chatgpt', 'codex-device')
  await app.advance(1500)
  s.equal(app.tabs.length, 0, '没有开出标签页')
  s.equal(app.need('a.sbh-flow-link').getAttribute('href'), 'https://auth.openai.com/codex/device', '链接照样在弹窗里')
  await s.dump('弹出窗口被拦')
  await app.press('Escape')
  await s.exit()
})

// ── 09 API key ──────────────────────────────────────────────────────────

const KEY = 'sk-harness-0123456789abcdef'
await scenario('09-key-成功', { inventory: fixtures.live() }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(app.$$('[data-account]').length, 0, '一开始没有账号')
  app.events.length = 0
  s.calls()
  s.equal(s.add('kimi').textContent, '添加 API key', '只有 API key 一种方式时，入口写「添加 API key」')
  await s.begin('kimi', 'api-key')
  s.equal(app.events.length, 0, '填 key 不开标签页，也不发请求')
  s.equal(s.dialog().getAttribute('aria-label'), 'Kimi · API key', 'key 弹窗的标题')
  const input = () => app.need('.sbh-modal input')
  const save = () => app.need('.sbh-modal .sbh-flow-row button')
  s.equal([input().getAttribute('type'), input().getAttribute('placeholder'), input().getAttribute('autocomplete')], ['password', 'API key', 'off'], 'key 输入框')
  s.expect(document.activeElement === input(), 'key 输入框自动获得焦点')
  s.expect(save().disabled, '没填之前不能保存')
  await s.dump('填-key')
  await app.type(input(), '  ' + KEY + ' ')
  s.expect(!save().disabled, '填了之后可以保存')
  const release = host.hold('POST credentials/set')
  await app.click(save())
  s.equal(s.calls().map((call) => [call.path, call.body]), [['credentials/set', { provider: 'kimi', value: KEY }]], '保存 key 的请求')
  noTrace(s, KEY, '保存 key')
  s.expect(input().value === '' && input().disabled && save().disabled && app.need('[data-role=cancel]').disabled, '保存中：输入框清空，都不能点')
  await app.press('Escape')
  s.expect(s.dialog() !== null && app.need('.sbh-modal').getAttribute('data-closing') === null, '保存中按 Esc 不关')
  await s.dump('保存中')
  release()
  await app.settle()
  await s.exit()
  s.expect(s.dialog() === null, '保存成功：弹窗关掉')
  s.equal(app.need('.sbh-login-notice').textContent, '已保存', '保存成功的提示')
  s.equal(app.$$('[data-account]').length, 1, '新账号出现')
  // 第一把 key 进了空的 key 池：宿主把它设为当前（记 by login），卡上是「取消当前」。
  s.equal([...app.need('[data-account]').querySelectorAll('[data-action]')].map((button) => button.textContent), ['刷新', '停用', '取消当前', '重命名', '更换 key', '移除'], 'key 账号的动作')
  noTrace(s, KEY, '保存之后')
  await s.dump('保存成功')
})

const KEY_REJECTED = 'Authentication Fails, Your api key: ****cdef is invalid'
await scenario('09-key-失败', { inventory: fixtures.live() }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('whale')
  await s.begin('deepseek', 'api-key')
  host.failOnce('POST credentials/set', 401, 'QUOTA_AUTH_REQUIRED', KEY_REJECTED)
  await app.type('.sbh-modal input', KEY)
  await app.press('Enter', '.sbh-modal input')
  s.equal(app.$$('.sbh-modal [role=alert]').map((line) => line.textContent), [KEY_REJECTED], '这家拒绝了这把 key：原话')
  s.expect(app.need('.sbh-modal input').value === '' && !app.need('.sbh-modal input').disabled, '失败后输入框是空的，可以重填')
  noTrace(s, KEY, 'key 被拒')
  s.equal(app.$$('[data-account]').length, 0, '没有多出账号')
  await s.dump('key-被拒')
  // 宿主自己的校验（带空白）也是原样显示。
  await app.type('.sbh-modal input', 'sk with space')
  await app.click(app.need('.sbh-modal .sbh-flow-row button'))
  s.equal(app.$$('.sbh-modal [role=alert]').map((line) => line.textContent), ['key 不能为空，也不能带空白'], '宿主的校验原文')
  // 再填一次对的。
  await app.type('.sbh-modal input', KEY)
  await app.click(app.need('.sbh-modal .sbh-flow-row button'))
  await s.exit()
  s.expect(s.dialog() === null && app.$$('[data-account]').length === 1, '重填成功')
  // OpenCode 归在 DeepSeek 名下：它的 key 入口发的是 opencode。
  await s.begin('opencode', 'api-key')
  s.equal(s.dialog().getAttribute('aria-label'), 'OpenCode · API key', 'OpenCode 的 key 弹窗标题')
  await app.type('.sbh-modal input', KEY)
  await app.click(app.need('.sbh-modal .sbh-flow-row button'))
  s.equal(s.last('credentials/set').body, { provider: 'opencode', value: KEY }, 'OpenCode 的 key 发给 opencode')
  await s.exit()
  await s.dump('两家都填好')
})

await scenario('09-key-取消', { inventory: fixtures.live() }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('grok')
  await s.begin('grok', 'api-key')
  await app.type('.sbh-modal input', KEY)
  await app.click(app.need('[data-role=cancel]'))
  s.equal(app.need('.sbh-modal').getAttribute('data-closing'), 'true', '取消：弹窗退场')
  await s.exit()
  s.expect(s.dialog() === null && s.count('POST', 'credentials/set') === 0, '取消：不发请求')
  noTrace(s, KEY, '取消之后')
  await s.begin('grok', 'api-key')
  s.equal(app.need('.sbh-modal input').value, '', '再打开时输入框是空的')
  await app.type('.sbh-modal input', KEY)
  await app.press('Escape')
  await s.exit()
  s.expect(s.dialog() === null && app.$('.sbh-detail-page') !== null && s.count('POST', 'credentials/set') === 0, 'Esc：只关弹窗，不发请求')
  await s.begin('grok', 'api-key')
  await app.pointerDown('.sbh-modal')
  await s.exit()
  s.expect(s.dialog() === null, '点遮罩关掉（这里没有进行中的东西会丢）')
})

// 换掉已有账号的 key：带上账号。
await scenario('09-key-更换', { inventory: fixtures.edge() }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('whale')
  s.shows(fixtures.REASONS.deepseek, 'key 被拒的原因原样显示')
  s.equal([...s.card('ds-key').querySelectorAll('.sbh-badge')].map((badge) => badge.textContent), ['需更换 key'], 'key 被拒的账号写「需更换 key」，不写「需重新登录」')
  await app.click(s.action('ds-key', 'set-key'))
  s.equal(s.dialog().getAttribute('aria-label'), 'DeepSeek · API key', '换 key 弹窗的标题')
  await s.dump('更换-key')
  await app.type('.sbh-modal input', KEY)
  await app.click(app.need('.sbh-modal .sbh-flow-row button'))
  s.equal(s.last('credentials/set').body, { provider: 'deepseek', value: KEY, accountId: 'ds-key' }, '换 key 的请求带账号')
  await s.exit()
  s.hides(fixtures.REASONS.deepseek, '换好之后原来的原因消失')
  s.equal(app.$$('[data-account]').length, 3, '换 key 不新增账号')
  await s.dump('更换成功')
})

// ── 10 英文 ─────────────────────────────────────────────────────────────

await scenario('10-english', { inventory: fixtures.full(), locale: 'en' }, async (s) => {
  const { app } = s
  await app.mount()
  s.equal(app.need('.p-page-head h1').textContent, 'Subscriptions & Balance', '英文标题')
  s.equal([...app.need('.p-summary[data-series="kimi"]').children].map((child) => child.textContent), ['KimiAccounts: 1', '61% left', 'This week · Resets in 3 d'], '英文汇总卡')
  await s.dump('main')
  await s.openDetail('gpt')
  s.equal(app.$$('.sbh-head button').map((button) => button.textContent), ['‹ Back', 'Refresh'], '英文详情页的按钮')
  s.equal([...s.card('gpt-work').querySelectorAll('[data-action]')].map((button) => button.textContent), ['Refresh', 'Disable', 'Make current', 'Rename', 'Sign in again', 'Remove'], '英文动作')
  s.equal(s.toolbar('chatgpt'), [['codex-browser', 'OAuth sign-in', true], ['codex-device', 'Device code sign-in', false]], '英文的登录按钮')
  await s.dump('detail')
  await s.begin('chatgpt', 'codex-browser')
  await app.advance(1500)
  s.equal(s.dialog().getAttribute('aria-label'), 'Sign in to ChatGPT · OAuth', '英文的弹窗标题')
  s.equal([app.need('.sbh-modal [data-paste] input').getAttribute('placeholder'), app.need('.sbh-modal [data-paste] button').textContent], ["Paste the callback address from the browser's address bar", 'Submit address'], '英文的贴回地址那一行')
  await s.dump('login')
  await app.press('Escape')
  await s.exit()
  await app.press('Escape')
  await s.openDetail('kimi')
  s.equal(s.toolbar('kimi'), [['api-key', 'Add API key', true]], '英文：Kimi 的 key 号池没放满，工具条上是「Add API key」')
  s.equal(s.action('kimi-key', 'set-key').textContent, 'Replace key', '英文：Kimi 卡上是「Replace key」')
  await app.press('Escape')
  await s.openDetail('xiaoke')
  s.equal(s.toolbar('claude'), [['oauth', 'OAuth sign-in', true], ['token', 'Long-lived token', false]], '英文：Claude 的两个按钮')
})

// ── 11 形状不对的盘点：坏掉的条目不能让整页画不出来 ───────────────────────

const MALFORMED = {
  at: 'not a date',
  providers: [
    { id: 'claude', name: 'Claude', kind: 'runtime', mascot: 'xiaoke', attributedTo: null, state: 'available' },
    {
      id: 'chatgpt', name: 'ChatGPT', kind: 'runtime', mascot: 'gpt', state: 'weird', reason: 42,
      accounts: [null, 'x', { label: 'no id' }, { accountId: 'a1' }, {
        accountId: 'a2', label: 'B', email: 42, plan: {}, multiplier: 'x', cooldownUntil: 'nope', quotaError: 7, actions: ['fly', 'refresh', null],
        windows: [null, {}, { kind: 'daily', scope: 3, remainingPercent: 'x', resetsAt: 'bogus' }, { kind: 'weekly', usedPercent: 30 }],
        balances: { USD: {}, CNY: null, EUR: { total: 3 } },
      }],
      aggregate: { windows: [null, {}, { kind: 'weekly', remainingPercent: 44, resetsAt: 12345 }], balances: [{ unit: 'USD' }, null, { unit: 'EUR', amount: 3 }], tightest: {}, totalCount: 'two' },
      login: { methods: [null, { id: 'device' }, { label: 'no id' }, 'x'], canAdd: true },
    },
    { id: 'deepseek', name: 'DeepSeek', kind: 'key', mascot: 'whale', accounts: null, aggregate: null, login: null },
    { id: 'opencode', name: 'OpenCode', kind: 'key', mascot: null, attributedTo: 'whale', accounts: 'none', aggregate: { windows: [{ kind: 'weekly', remainingPercent: null }], tightest: null }, login: { methods: 'x', canAdd: true } },
  ],
}
await scenario('11-malformed', { inventory: MALFORMED }, async (s) => {
  const { app, host } = s
  await app.mount()
  s.expect(app.$('.p-hero') !== null, '形状不全的盘点也画得出来')
  await s.dump('主页', { inventory: null })
  for (const [index, [id]] of SERIES.entries()) {
    await app.click(app.$$('.p-choice')[index])
    await app.click('.p-hero')
    s.expect(app.$('.sbh-detail-page') !== null, id + '：详情页画得出来')
    if (id === 'gpt') {
      s.equal(app.$$('[data-account]').map((card) => card.getAttribute('data-account')), ['a1', 'a2'], '没有 accountId 的条目丢掉')
      s.equal([...s.card('a2').querySelectorAll('[data-action]')].map((button) => button.getAttribute('data-action')), ['refresh'], '不认识的动作不画')
      s.equal([...s.card('a2').querySelectorAll('.label')].map((label) => label.textContent), ['其他窗口', '其他窗口', '周窗口'], '窗口种类不认识时写「其他窗口」')
      s.equal(s.toolbar('chatgpt'), [['device', '设备码登录', true]], '没有 id 的登录方式不算；没写种类的按 id 认出是设备码')
      await app.click(s.add('chatgpt'))
      s.equal(s.host.calls.at(-1).body, { provider: 'chatgpt', method: 'device' }, '用的是唯一认得的那一种')
      await app.press('Escape')
      await s.exit()
      await s.dump('详情-gpt', { inventory: null })
    }
    await app.press('Escape')
  }
  // 整份回答都不是盘点：当成读取失败，旧的留着。
  host.respondOnce('GET inventory', 200, { providers: [null] })
  await app.advance(60_000)
  s.equal(app.$$('.fsub-alerts .sbh-err').map((line) => line.textContent), ['读取盘点：宿主的回答格式不对'], '不是盘点的回答当成读取失败（本插件自己的话也是中文）')
  s.expect(app.$('.p-hero') !== null, '旧盘点还在')
})

// ── 12 浮动小人 ─────────────────────────────────────────────────────────

const ALL = SERIES.map(([id]) => id)
const preset = (state) => ({ [FLOAT_KEY]: JSON.stringify(state) })
const floatStore = () => JSON.parse(window.localStorage.getItem(FLOAT_KEY))
/** 浮动层里某个小人的各个部分。 */
function mascot(app, id) {
  const float = app.oneed('.sbh-float[data-mascot="' + id + '"]')
  return {
    float,
    hit: float.querySelector('.sbh-pet-hit'),
    image: float.querySelector('img.sbh-pet'),
    bubble: float.querySelector('.sbh-bubble'),
    at: [Number.parseFloat(float.style.left), Number.parseFloat(float.style.top)],
    file: float.querySelector('img.sbh-pet').getAttribute('src').split('/').pop(),
  }
}
const drawn = (app) => app.o$$('.sbh-float').map((float) => float.getAttribute('data-mascot'))
/** 开着（不在退场）的气泡属于哪些小人。 */
const openBubbles = (app) => app.o$$('.sbh-bubble:not([data-closing])').map((bubble) => bubble.closest('.sbh-float').getAttribute('data-mascot'))
/** 拖动：在小人的 (grabX, grabY) 处按下，依次移到各点，最后松手（不带随后的 click）。点是「小人左上角要到的位置」。 */
async function dragTo(app, id, points, grab = { x: 52, y: 52 }) {
  const [x, y] = mascot(app, id).at
  await app.pointer(mascot(app, id).image, 'pointerdown', { x: x + grab.x, y: y + grab.y })
  for (const [toX, toY] of points) await app.pointer(mascot(app, id).image, 'pointermove', { x: toX + grab.x, y: toY + grab.y })
  await app.pointer(mascot(app, id).image, 'pointerup')
}

await scenario('12-float-default', { inventory: fixtures.full() }, async (s) => {
  const { app } = s
  await app.mountOverlay()
  s.equal(s.calls().length, 0, '只是挂着浮动层，不读盘点')
  s.expect(window.localStorage.getItem(FLOAT_KEY) === null, '只是画出来，不写存储')
  s.equal(drawn(app), ['whale'], '缺省只开 DeepSeek')
  s.equal(mascot(app, 'whale').at, [888, 632], '缺省位置：离右下角 32px')
  s.equal(mascot(app, 'whale').file, 'thumb-char-whale.png', '平时是静止的缩略图')
  s.equal(mascot(app, 'whale').hit.getAttribute('aria-label'), '查看 DeepSeek 额度', '小人按钮的名字')
  s.equal(mascot(app, 'whale').image.style.transform, 'scaleX(1)', '在右半边不镜像')
  s.expect(app.o$('.sbh-bubble') === null, '没点之前没有气泡')
  s.expect(entryRoots(app.overlay).length === 1 && entryRoots(app.overlay)[0].classList.contains('fsub-root'), '浮动层的根元素带 .fsub-root（拿得到令牌）')
  await s.dump('缺省')

  // 待机动画：随机数固定为 0.5 时每 5 + 3 = 8 秒播一轮，一轮 3.84 秒，播完回到缩略图。
  await app.advance(7999)
  s.equal(mascot(app, 'whale').file, 'thumb-char-whale.png', '8 秒之前还是缩略图')
  await app.advance(1)
  s.equal(mascot(app, 'whale').file, 'idle-char-whale.webp', '到点换成待机动图')
  await s.dump('待机动画')
  await app.advance(3839)
  s.equal(mascot(app, 'whale').file, 'idle-char-whale.webp', '一轮 3.84 秒')
  await app.advance(1)
  s.equal(mascot(app, 'whale').file, 'thumb-char-whale.png', '播完回到缩略图')
  await app.advance(8000)
  s.equal(mascot(app, 'whale').file, 'idle-char-whale.webp', '之后再等一轮')
  await app.unmount()

  // 间隔的两头：随机数取 0 是 5 秒，取到接近 1 是接近 11 秒。
  Math.random = () => 0
  await app.mountOverlay()
  await app.advance(4999)
  s.equal(mascot(app, 'whale').file, 'thumb-char-whale.png', '最短也要 5 秒')
  await app.advance(1)
  s.equal(mascot(app, 'whale').file, 'idle-char-whale.webp', '最短 5 秒')
  await app.unmount()
  Math.random = () => 0.9999
  await app.mountOverlay()
  await app.advance(10_999)
  s.equal(mascot(app, 'whale').file, 'thumb-char-whale.png', '最长接近 11 秒')
  await app.advance(1)
  s.equal(mascot(app, 'whale').file, 'idle-char-whale.webp', '最长 11 秒')

  // 待机动图加载失败：此后只用缩略图。
  await app.act(() => { mascot(app, 'whale').image.dispatchEvent(new window.Event('error')) })
  s.equal(mascot(app, 'whale').file, 'thumb-char-whale.png', '动图加载失败就退回缩略图')
  await app.advance(3840 + 11_000)
  s.equal(mascot(app, 'whale').file, 'thumb-char-whale.png', '之后也不再换成加载不了的那张')
})

await scenario('12-float-storage', { inventory: fixtures.full(), storage: preset({ enabled: ALL, pos: {} }) }, async (s) => {
  const { app } = s
  await app.mountOverlay()
  s.equal(drawn(app), ALL, '存储里开着七个就画七个，顺序是打开的先后')
  s.equal(ALL.map((id) => mascot(app, id).at), [[888, 632], [888, 520], [888, 408], [888, 296], [888, 184], [888, 72], [888, 8]], '没拖过的从右下角往上排，间隔 112，排不下的夹在顶边')
  await s.dump('七个都开')

  // 存过位置的用存下的（夹回窗口内）；不认识的 id、不成形的位置丢掉。另一个标签页改了存储，这边跟着变。
  window.localStorage.setItem(FLOAT_KEY, JSON.stringify({ enabled: ['kimi', 'bogus', 'whale', 'kimi'], pos: { kimi: { x: 8, y: 292 }, whale: { x: 5000, y: -50 }, bogus: { x: 1, y: 1 }, gpt: { x: 'a' } } }))
  await app.act(() => { window.dispatchEvent(new window.Event('storage')) })
  s.equal(drawn(app), ['kimi', 'whale'], '不认识的和重复的 id 不画')
  s.equal(mascot(app, 'kimi').at, [8, 292], '存过位置的用存下的')
  s.equal(mascot(app, 'kimi').image.style.transform, 'scaleX(-1)', '在左半边水平镜像')
  s.equal(mascot(app, 'whale').at, [912, 8], '存下的位置出了窗口：画的时候夹回来')
  s.equal(mascot(app, 'whale').image.style.transform, 'scaleX(1)', '在右半边不镜像')
  await s.dump('存过位置')

  // 一个都不开：浮动层是空的。
  window.localStorage.setItem(FLOAT_KEY, JSON.stringify({ enabled: [], pos: {} }))
  await app.act(() => { window.dispatchEvent(new window.Event('storage')) })
  s.equal(drawn(app), [], '全关掉就一个都不画')
  await s.dump('全关')
})

await scenario('12-float-drag', { inventory: fixtures.full() }, async (s) => {
  const { app } = s
  await app.mountOverlay()
  const whale = () => mascot(app, 'whale')

  // 移动不超过 3px 不算拖动：小人不挪，松手后是一次点按。
  await app.pointer(whale().image, 'pointerdown', { x: 940, y: 684 })
  s.expect(whale().hit.classList.contains('is-grabbed'), '按下就缩一下')
  await app.pointer(whale().image, 'pointermove', { x: 943, y: 681 })
  s.equal(whale().at, [888, 632], '3px 以内不挪小人')
  s.equal(whale().file, 'thumb-char-whale.png', '3px 以内不换闭眼图')
  await app.pointer(whale().image, 'pointerup')
  s.expect(!whale().hit.classList.contains('is-grabbed'), '松手恢复')
  s.expect(window.localStorage.getItem(FLOAT_KEY) === null, '没拖动就不写存储')
  await app.pointerClick(whale().image)
  s.equal(openBubbles(app), ['whale'], '没拖动的那一下是点按：打开气泡')
  await app.press('Escape')
  await s.exit()

  // 拖动：闭眼图、位置实时跟随、不写存储；松手才存。
  await app.pointer(whale().image, 'pointerdown', { x: 940, y: 684 })
  await app.pointer(whale().image, 'pointermove', { x: 944, y: 684 })
  s.equal(whale().at, [892, 632], '超过 3px 开始跟随')
  await app.pointer(whale().image, 'pointermove', { x: 500, y: 400 })
  s.equal(whale().at, [448, 348], '拖动中位置跟着指针')
  s.equal(whale().file, 'closed-char-whale.png', '拖动中是闭眼图')
  s.expect(whale().hit.classList.contains('is-grabbed'), '拖动中保持缩小')
  s.expect(window.localStorage.getItem(FLOAT_KEY) === null, '拖动中不写存储')
  await s.dump('拖动中')
  await app.pointer(whale().image, 'pointermove', { x: 5000, y: 5000 })
  s.equal(whale().at, [912, 656], '拖不出窗口（右下）')
  await app.pointer(whale().image, 'pointermove', { x: -500, y: -500 })
  s.equal(whale().at, [8, 8], '拖不出窗口（左上）')
  await app.pointer(whale().image, 'pointermove', { x: 70, y: 344 })
  s.equal(whale().at, [18, 292], '松手之前不贴边')
  s.expect(!whale().float.classList.contains('fsub-settling'), '拖动中位置紧跟指针，不带过渡')
  await app.pointer(whale().image, 'pointerup')
  s.equal(whale().at, [8, 292], '松手时离左边不到 32px：贴到左边')
  s.expect(whale().float.classList.contains('fsub-settling'), '松手贴边的那一下是滑过去的（带着过渡的标记）')
  s.equal(floatStore(), { enabled: ['whale'], pos: { whale: { x: 8, y: 292 } } }, '松手后存下位置')
  s.equal(whale().file, 'thumb-char-whale.png', '松手后睁眼')
  s.equal(whale().image.style.transform, 'scaleX(-1)', '到了左半边：镜像')
  s.expect(!whale().hit.classList.contains('is-grabbed'), '松手后恢复大小')
  // 拖动之后紧跟的那次 click 不算点按；再下一次才算。
  await app.pointerClick(whale().image)
  s.equal(openBubbles(app), [], '拖动后紧跟的 click 不打开气泡')
  await s.dump('刚松手')
  await app.advance(319)
  s.expect(whale().float.classList.contains('fsub-settling'), '滑动放完之前标记还在')
  await app.advance(1)
  s.expect(!whale().float.classList.contains('fsub-settling'), '滑完摘掉标记：之后窗口缩放、重排时位置直接到位')
  await app.tap(whale().image, { x: 60, y: 344 })
  s.equal(openBubbles(app), ['whale'], '之后的点按照常打开')
  await s.dump('拖到左边之后')
  await app.press('Escape')
  await s.exit()

  // 触屏拖动之后浏览器不补发 click：随后键盘在小人上按回车（不带指针的 click）照常打开，不被当成「拖动后的那一下」吞掉。
  await dragTo(app, 'whale', [[8, 300]])
  await app.act(() => { whale().hit.click() })
  s.equal(openBubbles(app), ['whale'], '拖动后没有跟着 click：之后键盘按出来的 click 照常打开气泡')
  await app.press('Escape')
  await s.exit()
  await dragTo(app, 'whale', [[8, 292]])
  // 刚松手又按住：新的一次拖动从头来，不带上一次的过渡。
  await app.pointer(whale().image, 'pointerdown', { x: 60, y: 344 })
  s.expect(!whale().float.classList.contains('fsub-settling'), '刚松手又按住：过渡的标记立刻摘掉')
  await app.pointer(whale().image, 'pointerup')
  await app.pointerClick(whale().image)
  await app.press('Escape')
  await s.exit()

  // 贴边的四种情形与不贴边。
  await dragTo(app, 'whale', [[888, 632]])
  s.equal(whale().at, [912, 656], '离右边、下边都不到 32px：贴到右下角')
  await dragTo(app, 'whale', [[400, 300]])
  s.equal(whale().at, [400, 300], '离哪条边都远：不贴')
  await dragTo(app, 'whale', [[40, 41]])
  s.equal(whale().at, [8, 41], '离左边恰好 32px 贴边，离上边 33px 不贴')
  await dragTo(app, 'whale', [[880, 623]])
  s.equal(whale().at, [912, 623], '离右边恰好 32px 贴边，离下边 33px 不贴')
  s.equal(floatStore().pos.whale, { x: 912, y: 623 }, '每次松手都存')

  // 慢慢拖（每次只挪一两个像素）也是拖动：起步距离从按下的位置量。
  await app.pointer(whale().image, 'pointerdown', { x: 964, y: 675 })
  for (let step = 1; step <= 6; step += 1) await app.pointer(whale().image, 'pointermove', { x: 964 - step * 2, y: 675 })
  s.equal(whale().at, [900, 623], '慢拖 12px 也跟随')
  await app.pointer(whale().image, 'pointerup')
  await app.pointerClick(whale().image)
  s.equal(openBubbles(app), [], '慢拖之后同样不当成点按')
  s.equal(floatStore().pos.whale, { x: 912, y: 623 }, '慢拖松手：离右边 12px，贴回右边')

  // 被系统打断的拖动：位置照存，后面不欠一次要吞掉的 click。
  await app.pointer(whale().image, 'pointerdown', { x: 964, y: 675 })
  await app.pointer(whale().image, 'pointermove', { x: 564, y: 475 })
  await app.pointer(whale().image, 'pointercancel')
  s.equal(whale().at, [512, 423], '被打断的拖动也留在松手处')
  s.equal(floatStore().pos.whale, { x: 512, y: 423 }, '被打断的拖动也存')
  await app.pointerClick(whale().image)
  s.equal(openBubbles(app), ['whale'], '打断之后的 click 是正常的点按')
  // 拖动开着气泡的那个小人：气泡先收起。
  await app.pointer(whale().image, 'pointerdown', { x: 564, y: 475 })
  await app.pointer(whale().image, 'pointermove', { x: 664, y: 475 })
  s.equal(openBubbles(app), ['whale'], '拖着开着气泡的小人：气泡不收')
  s.expect(mascot(app, 'whale').bubble.parentElement === mascot(app, 'whale').float, '气泡摆在小人的框里，跟着小人走')
  await app.advance(20_000)
  s.equal(openBubbles(app), ['whale'], '拖动期间不倒数')
  await s.dump('拖着开着气泡的小人')
  await app.pointer(whale().image, 'pointerup')
  await s.exit()
  s.equal(whale().at, [612, 423], '拖完的位置')
  s.equal(openBubbles(app), ['whale'], '松手后气泡还开着')
  await app.advance(5000)
  s.equal(openBubbles(app), [], '松手后指针不在上面：五秒收起')
  await s.exit()

  // 存位置时先读存储里最新的：别处刚写的「开着哪些」不会被盖掉（原型里开关与拖动互相覆盖）。
  window.localStorage.setItem(FLOAT_KEY, JSON.stringify({ enabled: ['whale', 'kimi'], pos: { whale: { x: 612, y: 423 } } }))
  await dragTo(app, 'whale', [[300, 200]])
  s.equal(floatStore(), { enabled: ['whale', 'kimi'], pos: { whale: { x: 300, y: 200 } } }, '拖动后存位置：别处写进去的开关还在')
  s.equal(drawn(app), ['whale', 'kimi'], '存完随即按存储重画')
  s.equal(mascot(app, 'kimi').at, [888, 520], '第二个小人在缺省的第二格')

  // 窗口变小：存过的位置夹回窗口内并写回；没存过的按新窗口重排，不写。
  await dragTo(app, 'whale', [[900, 640]])
  s.equal(floatStore().pos.whale, { x: 912, y: 656 }, '回到右下角')
  await app.resize(800, 600)
  s.equal(whale().at, [688, 488], '窗口变小：夹回窗口内')
  s.equal(floatStore(), { enabled: ['whale', 'kimi'], pos: { whale: { x: 688, y: 488 } } }, '夹回后的位置写回存储，开关不动')
  s.equal(mascot(app, 'kimi').at, [664, 352], '没存过位置的按新窗口重排')
  await s.dump('窗口变小之后')
  const before = window.localStorage.getItem(FLOAT_KEY)
  await app.resize(1024, 768)
  s.equal(whale().at, [688, 488], '窗口变回来：存过的位置不动')
  s.equal(mascot(app, 'kimi').at, [888, 520], '没存过的回到缺省位置')
  s.equal(window.localStorage.getItem(FLOAT_KEY), before, '没有位置出界就不写存储')
})

await scenario('12-float-page', { inventory: fixtures.full(), storage: preset({ enabled: ['whale'], pos: {} }) }, async (s) => {
  const { app } = s
  const trigger = () => app.need('[aria-label="浮动小人设置"]')
  const switches = () => app.$$('.p-popover .p-switch')
  await app.mountOverlay()
  await dragTo(app, 'whale', [[18, 292]])
  s.equal(floatStore(), { enabled: ['whale'], pos: { whale: { x: 8, y: 292 } } }, '先把 DeepSeek 拖到左边')
  await app.tap(mascot(app, 'whale').image)
  s.equal(openBubbles(app), ['whale'], '气泡开着')
  await s.dump('进订阅页之前')

  // 订阅页到前台：整层不画，气泡也收了。
  await app.mount()
  s.expect(entryRoots(app.overlay).length === 0, '订阅页在前台时浮动层不画')
  s.expect(app.overlay.querySelectorAll(':scope > [data-slot-item]').length === 1, '浮动层不画时宿主给条目的 [data-slot-item] 行根还在（台子照 DSH 0.3 的 list slot 包这一层）')
  await s.dump('订阅页在前台')
  // 在页头的弹层里开关：位置不丢（原型里拖动后再点开关，位置会回到缺省）。
  await app.click(trigger())
  s.equal(app.need('.p-popover h2 .p-count').textContent, '1/7', '弹层里的计数')
  await app.click(switches()[1])
  await app.click(switches()[2])
  s.equal(floatStore(), { enabled: ['whale', 'kimi', 'gpt'], pos: { whale: { x: 8, y: 292 } } }, '打开两个：拖过的位置还在')
  await app.click(switches()[0])
  await app.click(switches()[0])
  s.equal(floatStore(), { enabled: ['kimi', 'gpt', 'whale'], pos: { whale: { x: 8, y: 292 } } }, '关掉再打开：位置仍然在，顺序排到最后')
  s.expect(entryRoots(app.overlay).length === 0, '在弹层里开关时浮动层仍然不画')
  await s.dump('弹层里开关之后')
  await app.press('Escape')
  await s.exit()
  await s.openDetail('gpt')
  s.expect(entryRoots(app.overlay).length === 0, '详情页同样算订阅页在前台')
  await app.press('Escape')

  // 离开订阅页：按存储重新画出来；气泡不会自己回来。
  await app.unmountPanel()
  s.equal(drawn(app), ['kimi', 'gpt', 'whale'], '离开订阅页后按存储画出来')
  s.equal(['kimi', 'gpt', 'whale'].map((id) => mascot(app, id).at), [[888, 632], [888, 520], [8, 292]], '拖过的在原处，新开的按打开的先后排在右下')
  s.equal(openBubbles(app), [], '离开前开着的气泡不恢复')
  await s.dump('离开订阅页之后')
  await app.advance(8000)
  s.equal(['kimi', 'gpt', 'whale'].map((id) => mascot(app, id).file), ['idle-char-kimi.webp', 'idle-char-gpt.webp', 'idle-char-whale.webp'], '重新画出来之后待机动画照常')

  // 反过来：浮动层里拖动之后，再回订阅页点开关，位置也在。
  await dragTo(app, 'kimi', [[300, 300]])
  await app.mount()
  await app.click(trigger())
  await app.click(switches()[6])
  s.equal(floatStore(), { enabled: ['kimi', 'gpt', 'whale', 'grok'], pos: { whale: { x: 8, y: 292 }, kimi: { x: 300, y: 300 } } }, '拖动后回订阅页点开关：两个位置都在')
  await app.press('Escape')
  await s.exit()
  await app.unmountPanel()
  s.equal(mascot(app, 'kimi').at, [300, 300], '再离开订阅页：拖过的还在原处')
  s.equal(mascot(app, 'grok').at, [888, 296], '新开的排在第四格')
})

// ── 13 额度气泡 ─────────────────────────────────────────────────────────

/** 气泡里的各个部分。 */
function bubbleOf(app, id) {
  const bubble = mascot(app, id).bubble
  if (bubble === null) throw new Error(id + ' 没有气泡')
  return {
    bubble,
    summary: bubble.querySelector('.p-bubble-summary'),
    list: bubble.querySelector('.p-bubble-accounts'),
    expanded: bubble.classList.contains('is-expanded'),
    groups: [...bubble.querySelectorAll('.p-bubble-summary .sbh-group')].map((group) => [...group.querySelectorAll('span')].map((span) => span.textContent)),
    rows: [...bubble.querySelectorAll('.p-bubble-account')].map((row) => [...row.querySelector('.p-bubble-account-title').children].map((child) => child.textContent)),
    account: (accountId) => bubble.querySelector('[data-account="' + accountId + '"]'),
    windows: (accountId) => [...bubble.querySelectorAll('[data-account="' + accountId + '"] .p-bubble-window')].map((row) => ({
      text: [...row.querySelectorAll('span')].map((span) => span.textContent),
      tone: row.querySelector('[data-tone]')?.getAttribute('data-tone') ?? null,
      fill: row.querySelector('.p-bubble-track i')?.style.width ?? null,
    })),
  }
}
/** 点一下小人（指针没有停在它上面：像触屏或键盘那样）。 */
const tapPet = (app, id) => app.tap(mascot(app, id).image)
/** 气泡是不是开着（不在退场）。 */
const isOpen = (app, id) => openBubbles(app).includes(id)

await scenario('13-bubble', { inventory: fixtures.full(), storage: preset({ enabled: ['whale', 'gpt', 'xiaoke'], pos: {} }) }, async (s) => {
  const { app } = s
  /** 点一下小人，并数着一共打开过几次气泡。 */
  let opened = 0
  const tapPet = async (app, id) => {
    const was = isOpen(app, id)
    await app.tap(mascot(app, id).image)
    if (!was && isOpen(app, id)) opened += 1
  }
  await app.mountOverlay()
  s.equal(s.calls().length, 0, '没点小人之前不读盘点')

  // 点小人：回弹，气泡当场出现；出来的是气泡，不是弹窗，也不把人带去订阅页。
  await tapPet(app, 'gpt')
  s.equal(openBubbles(app), ['gpt'], '点小人打开它的气泡')
  s.equal(s.calls().map((call) => call.method + ' ' + call.path), ['GET inventory'], '打开气泡时读一次盘点')
  s.expect(app.overlay.querySelector('[role=dialog]') === null && document.querySelector('.sbh-modal') === null, '点小人出来的不是弹窗')
  s.expect(!app.panelMounted && app.container.children.length === 0, '点小人不会把订阅页带出来')
  s.equal(mascot(app, 'gpt').float.style.zIndex, '62', '开着气泡的小人在别的小人上面')
  s.equal(mascot(app, 'gpt').hit.getAttribute('aria-expanded'), 'true', '小人按钮标明气泡开着')
  await app.advance(10)
  s.expect(mascot(app, 'gpt').hit.classList.contains('bounce'), '点按回弹')
  await s.dump('打开')
  await app.advance(510)
  s.expect(!mascot(app, 'gpt').hit.classList.contains('bounce'), '回弹放完摘掉类名')

  // 内容：上面是这一家的汇总，下面每个账号一行。
  s.equal(bubbleOf(app, 'gpt').groups, [['5h 窗口', '剩余 64%', '2 小时后重置'], ['周窗口', '剩余 26%', '3 天后重置']], 'ChatGPT 的汇总')
  s.equal(bubbleOf(app, 'gpt').rows, [['Personal', '5h 92% · 本周 52%'], ['Work', '5h 36% · 本周 0%']], '每个账号一行')
  s.equal(bubbleOf(app, 'gpt').summary.getAttribute('aria-label'), '展开全部账号', '汇总区的名字')
  s.equal(bubbleOf(app, 'gpt').list.getAttribute('aria-label'), '各账号独立额度', '账号区的名字')
  s.equal([...bubbleOf(app, 'gpt').bubble.querySelectorAll('button')].map((button) => button.className), ['p-bubble-account-title', 'p-bubble-account-title'], '气泡里没有任何操作按钮，也没有去订阅页的入口')
  s.equal(bubbleOf(app, 'gpt').windows('gpt-personal'), [{ text: ['5h', '剩余 92%', '2 小时后重置'], tone: 'normal', fill: '92%' }, { text: ['本周', '剩余 52%', '3 天后重置'], tone: 'normal', fill: '52%' }], 'Personal 自己的两条窗口（收起时已经在气泡里，只是折着）')
  s.equal(bubbleOf(app, 'gpt').windows('gpt-work'), [{ text: ['5h', '剩余 36%', '2 小时后重置'], tone: 'normal', fill: '36%' }, { text: ['本周', '剩余 0%', '3 天后重置'], tone: 'danger', fill: '1%' }], 'Work 自己的两条窗口：确实用尽的写 0% 并画一小截')

  // 指针没碰过：打开后五秒收起；退场有动画，放完才卸载。
  await app.advance(5000 - 520 - 1)
  s.expect(isOpen(app, 'gpt'), '不到五秒不收')
  await app.advance(1)
  s.equal(mascot(app, 'gpt').bubble?.getAttribute('data-closing') ?? null, 'true', '满五秒开始退场（退场有动画，不是一下子没了）')
  s.equal(mascot(app, 'gpt').hit.getAttribute('aria-expanded'), 'false', '小人按钮标明气泡收了')
  await s.dump('退场中')
  await s.exit()
  s.expect(mascot(app, 'gpt').bubble === null, '退场放完卸载')
  s.equal(mascot(app, 'gpt').float.style.zIndex, '60', '收起后小人回到原来的层级')

  // 指针在气泡里不倒数；离开后五秒收起。
  await tapPet(app, 'gpt')
  await app.advance(3000)
  await app.hover(mascot(app, 'gpt').bubble)
  await app.advance(20_000)
  s.expect(isOpen(app, 'gpt'), '指针在气泡里：一直开着')
  await app.unhover(mascot(app, 'gpt').bubble)
  await app.advance(4999)
  s.expect(isOpen(app, 'gpt'), '指针离开气泡后不到五秒：还开着')
  await app.advance(1)
  s.expect(!isOpen(app, 'gpt'), '指针离开气泡满五秒：收起')
  await s.exit()

  // 指针停在小人上（鼠标点开时就是这样）也不倒数；从小人移到气泡不算离开。
  await app.hover(mascot(app, 'gpt').hit)
  await tapPet(app, 'gpt')
  await app.advance(20_000)
  s.expect(isOpen(app, 'gpt'), '指针还停在小人上：一直开着')
  await app.hover(mascot(app, 'gpt').bubble, mascot(app, 'gpt').hit)
  await app.advance(20_000)
  s.expect(isOpen(app, 'gpt'), '从小人移进气泡：一直开着')
  await app.hover(mascot(app, 'gpt').hit, mascot(app, 'gpt').bubble)
  await app.advance(20_000)
  s.expect(isOpen(app, 'gpt'), '又移回小人：一直开着')
  await app.unhover(mascot(app, 'gpt').hit)
  await app.advance(4000)
  await app.hover(mascot(app, 'gpt').hit)
  await app.advance(20_000)
  s.expect(isOpen(app, 'gpt'), '离开四秒又回来：倒数作废')
  await app.unhover(mascot(app, 'gpt').hit)
  await app.advance(4999)
  s.expect(isOpen(app, 'gpt'), '离开小人不到五秒：还开着')
  await app.advance(1)
  s.expect(!isOpen(app, 'gpt'), '离开小人满五秒：收起')
  await s.exit()

  // 再点一下开着的那个小人：不关，五秒从头数。
  await tapPet(app, 'gpt')
  await app.advance(3000)
  await tapPet(app, 'gpt')
  s.expect(isOpen(app, 'gpt'), '再点同一个小人不会关掉气泡')
  await app.advance(3600)
  s.expect(isOpen(app, 'gpt'), '第 3 秒再点一次，第 6.6 秒还开着')
  await app.advance(1399)
  s.expect(isOpen(app, 'gpt'), '从第二次点算起不到五秒')
  await app.advance(1)
  s.expect(!isOpen(app, 'gpt'), '从第二次点算起满五秒收起')
  await s.exit()

  // Esc 收起；点在浮动层外面收起；点在气泡里面不收。
  await tapPet(app, 'gpt')
  await app.press('Escape')
  s.expect(!isOpen(app, 'gpt'), 'Esc 收起气泡')
  await s.exit()
  await tapPet(app, 'gpt')
  await app.pointerDown(bubbleOf(app, 'gpt').summary)
  s.expect(isOpen(app, 'gpt'), '按在气泡里面不收')
  await app.pointerDown(mascot(app, 'whale').image)
  await app.pointer(mascot(app, 'whale').image, 'pointerup')
  s.expect(isOpen(app, 'gpt'), '按在别的小人上（还没点下去）不收')
  await app.pointerDown(document.body)
  s.expect(!isOpen(app, 'gpt'), '点在外面收起')
  await s.exit()

  // 键盘：小人获焦后回车打开；Tab 进到气泡里；在里面按 Esc，气泡收起，焦点回到小人。
  await app.focus(mascot(app, 'gpt').hit)
  await app.act(() => { mascot(app, 'gpt').hit.click() })
  s.expect(isOpen(app, 'gpt'), '键盘在小人上回车（一次不带指针的 click）：打开气泡')
  opened += 1
  s.expect(mascot(app, 'gpt').hit.nextElementSibling === mascot(app, 'gpt').bubble, '气泡紧跟在小人按钮后面：Tab 的下一站就是它')
  await app.focus(bubbleOf(app, 'gpt').summary)
  s.expect(document.activeElement === bubbleOf(app, 'gpt').summary, '汇总区能获得焦点')
  await app.press('Escape')
  s.expect(!isOpen(app, 'gpt') && document.activeElement === mascot(app, 'gpt').hit, '在气泡里按 Esc：收起，焦点回到小人')
  await s.exit()

  // 同一时间只开一个：点另一个小人，前一个退场、这一个出现。
  await tapPet(app, 'gpt')
  await tapPet(app, 'whale')
  s.equal(openBubbles(app), ['whale'], '点另一个小人：换成它的气泡')
  s.equal(mascot(app, 'gpt').bubble?.getAttribute('data-closing') ?? null, 'true', '前一个气泡在退场')
  await s.dump('换一个小人')
  await s.exit()
  s.expect(mascot(app, 'gpt').bubble === null, '前一个气泡退场后卸载')
  s.equal(bubbleOf(app, 'whale').rows, [['DeepSeek', '24.80 USD · 8.50 CNY'], ['Work', '当前', '5h 90% · 本周 50%'], ['Studio', '5h 70% · 本周 20%']], 'DeepSeek 的气泡里也列出归到它名下的 OpenCode 账号')
  s.equal([...bubbleOf(app, 'whale').summary.children].map((child) => child.className.split(' ')[0] + ':' + child.textContent).slice(0, 2), ['p-bubble-money-row:USD$24.80CNY¥8.50', 'sbh-group-title:OpenCode'], 'DeepSeek 的汇总：余额（照原型带 $ / ¥），再是 OpenCode 的小标题和它的窗口')
  s.equal(bubbleOf(app, 'whale').groups.map((group) => group.slice(0, 2)), [['5h 窗口', '剩余 80%'], ['周窗口', '剩余 35%'], ['月窗口', '剩余 65%']], 'OpenCode 的三条窗口')
  await app.press('Escape')
  await s.exit()

  // 展开与收起：点气泡的任何地方，就地拉大，露出每个账号自己的额度；再点收回。
  await tapPet(app, 'gpt')
  const readsBefore = s.count('GET', 'inventory')
  await app.hover(mascot(app, 'gpt').bubble)
  s.equal(bubbleOf(app, 'gpt').list.style.maxHeight, '168px', '收起时账号区最多露出五行')
  s.equal(bubbleOf(app, 'gpt').account('gpt-work').querySelector('.p-bubble-account-detail').getAttribute('aria-hidden'), 'true', '收起时账号明细对读屏隐藏')
  await app.click(bubbleOf(app, 'gpt').summary)
  s.expect(bubbleOf(app, 'gpt').expanded, '点汇总区：展开')
  s.expect(bubbleOf(app, 'gpt').bubble.classList.contains('is-animating'), '展开的过程中标着动画进行中')
  s.equal(bubbleOf(app, 'gpt').summary.getAttribute('aria-expanded') + ' ' + bubbleOf(app, 'gpt').summary.getAttribute('aria-label'), 'true 收起全部账号', '展开后的名字与状态')
  s.equal(bubbleOf(app, 'gpt').account('gpt-work').querySelector('.p-bubble-account-detail').getAttribute('aria-hidden'), 'false', '展开后账号明细可读')
  s.expect(Number.parseFloat(bubbleOf(app, 'gpt').list.style.maxHeight) > 168, '展开后账号区放开高度')
  s.equal(bubbleOf(app, 'gpt').windows('gpt-work').map((row) => row.text.slice(0, 2).join(' ')), ['5h 剩余 36%', '本周 剩余 0%'], '展开后看到的是每个账号自己的额度')
  await s.dump('展开')
  await app.advance(450)
  s.expect(!bubbleOf(app, 'gpt').bubble.classList.contains('is-animating'), '动画放完摘掉标记')
  await app.click(bubbleOf(app, 'gpt').account('gpt-work').querySelector('.p-bubble-account-title'))
  s.expect(!bubbleOf(app, 'gpt').expanded, '点账号标题：收起')
  await app.click(bubbleOf(app, 'gpt').list)
  s.expect(bubbleOf(app, 'gpt').expanded, '点账号区的空白处：展开')
  await app.click(bubbleOf(app, 'gpt').account('gpt-personal').querySelector('.p-bubble-window'))
  s.expect(!bubbleOf(app, 'gpt').expanded, '点展开出来的额度行：收起')
  await app.click(bubbleOf(app, 'gpt').bubble)
  s.expect(bubbleOf(app, 'gpt').expanded, '点气泡的边上：展开')
  await app.press('Enter', bubbleOf(app, 'gpt').summary)
  s.expect(!bubbleOf(app, 'gpt').expanded, '汇总区获焦后按回车：收起')
  await app.press(' ', bubbleOf(app, 'gpt').summary)
  s.expect(bubbleOf(app, 'gpt').expanded, '汇总区获焦后按空格：展开')
  s.equal(s.count('GET', 'inventory'), readsBefore, '展开收起不发请求')

  // 展开着，指针离开五秒照样收起（原型里展开后就不再自动收起）。
  await app.advance(20_000)
  s.expect(isOpen(app, 'gpt'), '展开着、指针在里面：一直开着')
  await app.unhover(mascot(app, 'gpt').bubble)
  await app.advance(4999)
  s.expect(isOpen(app, 'gpt') && bubbleOf(app, 'gpt').expanded, '展开着，指针离开不到五秒：还开着')
  await app.advance(1)
  s.expect(!isOpen(app, 'gpt'), '展开着，指针离开满五秒：收起')
  await s.exit()
  await tapPet(app, 'gpt')
  s.expect(!bubbleOf(app, 'gpt').expanded, '重新打开时是收起的')
  await app.advance(5000)
  s.expect(!isOpen(app, 'gpt'), '展开过一次之后再打开，照样五秒收起')
  await s.exit()

  // 展开过、指针还在气泡里就按 Esc 关掉（气泡卸载，不会再有「离开」这件事）：之后打开的气泡照样自动收起。
  await tapPet(app, 'gpt')
  await app.hover(mascot(app, 'gpt').bubble)
  await app.click(bubbleOf(app, 'gpt').summary)
  await app.press('Escape')
  s.expect(!isOpen(app, 'gpt'), '展开着按 Esc：直接收起')
  await s.exit()
  await tapPet(app, 'whale')
  await app.advance(4999)
  s.expect(isOpen(app, 'whale'), '上一个气泡是在指针还在里面时关的：下一个气泡不到五秒还开着')
  await app.advance(1)
  s.expect(!isOpen(app, 'whale'), '……满五秒照样收起（原型里从此不再自动收起）')
  await s.exit()

  // 键盘在气泡里操作：每按一次键，五秒从头数。
  await tapPet(app, 'gpt')
  await app.advance(4000)
  await app.press('Tab', bubbleOf(app, 'gpt').summary)
  await app.advance(4999)
  s.expect(isOpen(app, 'gpt'), '在气泡里按过键：从那时起不到五秒还开着')
  await app.advance(1)
  s.expect(!isOpen(app, 'gpt'), '从最后一次按键算起满五秒收起')
  await s.exit()

  // 开着气泡的小人被关掉（别的标签页里关的）：气泡跟着没了，留下的小人不受影响。
  await tapPet(app, 'gpt')
  window.localStorage.setItem(FLOAT_KEY, JSON.stringify({ enabled: ['whale', 'xiaoke'], pos: {} }))
  await app.act(() => { window.dispatchEvent(new window.Event('storage')) })
  s.equal(drawn(app), ['whale', 'xiaoke'], '关掉的小人不画了')
  s.equal(app.o$$('.sbh-bubble').length, 0, '它的气泡也没了')
  await tapPet(app, 'xiaoke')
  s.equal(bubbleOf(app, 'xiaoke').rows, [['Claude', '当前', '5h 88% · 本周 72%'], ['Studio', '5h 60% · 本周 29%']], '「当前」的账号带徽章')
  await app.advance(5000)
  s.expect(!isOpen(app, 'xiaoke'), '之后打开的气泡照样五秒收起')
  await s.exit()
  s.expect(opened >= 14, '这个场景里打开过十几次气泡（实际 ' + opened + ' 次）')
  s.equal(s.count('GET', 'inventory'), opened, '每打开一次气泡读一次盘点，别的时候不读')
})

// Esc 和宿主自己的各层按同一个规矩排：别处已经用掉的不再处理；宿主的弹窗开在上面时让给它；自己处理了就标成已用掉
// （宿主的快捷键总管随后看到的是一次用过的 Esc，收气泡的那一下不会被算进「连按两次 Esc 停止生成」）。
await scenario('13-bubble-esc', { inventory: fixtures.full(), storage: preset({ enabled: ['gpt'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mountOverlay()
  s.equal(await app.press('Escape'), false, '没有气泡开着：这次 Esc 不归本插件管，原样留给宿主')
  await tapPet(app, 'gpt')
  s.equal(await app.press('Escape', undefined, { consumed: true }), true, '别处已经用掉的 Esc 仍是用掉的')
  s.expect(isOpen(app, 'gpt'), '别处已经用掉的 Esc：气泡不跟着收')
  app.hostModal(true)
  s.equal(await app.press('Escape'), false, '宿主的弹窗开在上面：这次 Esc 留给它')
  s.expect(isOpen(app, 'gpt'), '宿主的弹窗开在上面：气泡不动')
  await s.dump('宿主弹窗在上面')
  app.hostModal(false)
  s.equal(await app.press('Escape'), true, '收气泡的那次 Esc 标成已用掉')
  s.expect(!isOpen(app, 'gpt'), '轮到自己时 Esc 收起气泡')
  await s.exit()
  s.equal(await app.press('Escape'), false, '气泡收了之后的 Esc 又不归本插件管')

  // 订阅页上的各层同理。
  await app.mount()
  await s.openDetail('gpt')
  await app.press('Escape', undefined, { consumed: true })
  s.expect(app.$('.sbh-detail-page') !== null, '别处已经用掉的 Esc：详情页不跟着退出')
  app.hostModal(true)
  s.equal(await app.press('Escape'), false, '宿主的弹窗开在详情页上面：这次 Esc 留给它')
  s.expect(app.$('.sbh-detail-page') !== null, '宿主的弹窗开在上面：详情页不动')
  app.hostModal(false)
  s.equal(await app.press('Escape'), true, '退出详情页的那次 Esc 标成已用掉')
  s.expect(app.$('.sbh-detail-page') === null && app.$('.p-picker') !== null, '轮到自己时 Esc 回到主页')
  s.equal(await app.press('Escape'), false, '主页上没有东西可关：Esc 原样留给宿主')
})

// 摆法：横向在更宽敞的一侧；小人在窗口上半时顶边对齐、往下长，在下半时底边对齐、往上长。
const PLACEMENTS = [
  { name: '左上', viewport: [1024, 768], at: [100, 100], side: 'right', left: 208, anchor: 'top', room: 652 },
  { name: '右上', viewport: [1024, 768], at: [800, 100], side: 'left', left: 408, anchor: 'top', room: 652 },
  { name: '左下', viewport: [1024, 768], at: [100, 600], side: 'right', left: 208, anchor: 'bottom', room: 688 },
  { name: '右下', viewport: [1024, 768], at: [800, 600], side: 'left', left: 408, anchor: 'bottom', room: 688 },
  { name: '正中偏上一像素', viewport: [1024, 768], at: [459, 331], side: 'right', left: 567, anchor: 'top', room: 421 },
  { name: '正中', viewport: [1024, 768], at: [460, 332], side: 'left', left: 68, anchor: 'bottom', room: 420 },
  { name: '贴着顶边', viewport: [1024, 768], at: [912, 8], side: 'left', left: 520, anchor: 'top', room: 744 },
  { name: '贴着底边', viewport: [1024, 768], at: [8, 656], side: 'right', left: 116, anchor: 'bottom', room: 744 },
  { name: '窄窗口', viewport: [400, 600], at: [288, 100], side: 'left', left: 12, anchor: 'top', room: 484, width: 376 },
  { name: '矮窗口', viewport: [1024, 300], at: [800, 180], side: 'left', left: 408, anchor: 'bottom', room: 268 },
]
await scenario('13-bubble-placement', { inventory: fixtures.full(), storage: preset({ enabled: ['gpt'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mountOverlay()
  for (const expected of PLACEMENTS) {
    await app.resize(expected.viewport[0], expected.viewport[1])
    window.localStorage.setItem(FLOAT_KEY, JSON.stringify({ enabled: ['gpt'], pos: { gpt: { x: expected.at[0], y: expected.at[1] } } }))
    await app.act(() => { window.dispatchEvent(new window.Event('storage')) })
    s.equal(mascot(app, 'gpt').at, expected.at, expected.name + '：小人的位置')
    await tapPet(app, 'gpt')
    await app.hover(mascot(app, 'gpt').bubble)
    const read = () => {
      const { bubble } = bubbleOf(app, 'gpt')
      return {
        side: bubble.getAttribute('data-side'),
        left: Number.parseFloat(bubble.style.left) + expected.at[0],
        width: bubble.style.width,
        anchor: bubble.getAttribute('data-anchor'),
        top: bubble.style.top,
        bottom: bubble.style.bottom,
        room: bubble.style.maxHeight,
      }
    }
    const want = {
      side: expected.side, left: expected.left, width: (expected.width ?? 380) + 'px', anchor: expected.anchor,
      top: expected.anchor === 'top' ? '0px' : '', bottom: expected.anchor === 'bottom' ? '0px' : '', room: expected.room + 'px',
    }
    s.equal(read(), want, expected.name + '：气泡的摆法')
    await s.dump(expected.name + '-收起')
    // 展开不换对齐的那条边：对齐顶边的往下长，对齐底边的往上长。
    await app.click(bubbleOf(app, 'gpt').summary)
    s.equal(read(), want, expected.name + '：展开后对齐的还是同一条边')
    s.equal(bubbleOf(app, 'gpt').list.style.maxHeight, expected.room + 'px', expected.name + '：展开后账号区最高到这个方向的尽头')
    await app.advance(450)
    await s.dump(expected.name + '-展开')
    await app.press('Escape')
    await s.exit()
  }
})

// 读不到不等于 0：气泡里同样画空条、不写数字、不标红；宿主给的原因原样出现。
await scenario('13-bubble-unknown', { inventory: fixtures.edge(), storage: preset({ enabled: ALL, pos: {} }) }, async (s) => {
  const { app } = s
  const R = fixtures.REASONS
  await app.mountOverlay()
  /** 打开某个小人的气泡，指针放进去（不让它自己收），能展开就展开。 */
  const open = async (id) => {
    await tapPet(app, id)
    await app.hover(mascot(app, id).bubble)
    if (bubbleOf(app, id).summary.getAttribute('role') === 'button') await app.click(bubbleOf(app, id).summary)
    await app.advance(450)
  }
  const close = async () => { await app.press('Escape'); await s.exit() }

  await open('gpt')
  s.equal(bubbleOf(app, 'gpt').rows, [['Personal', '4 小时前', '5h 100% · 本周 40%'], ['Unreadable', '查不到'], ['Cooling', '冷却至 23:15', '5h 55% · 本周 63%'], ['Disabled', '已停用', '5h 77% · 本周 81%']], 'ChatGPT 的账号行：读不到的写「查不到」，读数多旧、冷却和停用带徽章')
  s.equal(bubbleOf(app, 'gpt').windows('gpt-null'), [{ text: ['5h'], tone: null, fill: null }, { text: ['本周'], tone: null, fill: null }], '读不到的两条窗口：只有名字和空条')
  s.expect(bubbleOf(app, 'gpt').account('gpt-null').textContent.includes(R.nullWindows), '读不到的原因原样写在这个账号下面')
  s.equal(bubbleOf(app, 'gpt').windows('gpt-stale')[0], { text: ['5h', '剩余 100%', '已重置'], tone: 'normal', fill: '100%' }, '重置时刻已过的旧读数')
  s.ohides('剩余 0%', '读不到的窗口不许写成')
  await s.dump('gpt')
  // 有旧读数在路上：开着的时候过三秒再取，最多跟进三次。
  const before = s.count('GET', 'inventory')
  await app.advance(20_000)
  s.equal(s.count('GET', 'inventory') - before, 3, '气泡开着时的跟进读取次数')
  // 冷却到点，徽章自己消失。
  await app.advance(12 * 60_000)
  s.equal(bubbleOf(app, 'gpt').rows[2], ['Cooling', '5h 55% · 本周 63%'], '冷却结束后徽章自己消失')
  await close()

  await open('whale')
  s.equal(bubbleOf(app, 'whale').groups.map((group) => group.slice(0, 2)), [['5h 窗口', '剩余 80%'], ['周窗口', '剩余 47%'], ['月窗口']], 'OpenCode 汇总里读不到的那条只有名字')
  s.equal([...bubbleOf(app, 'whale').summary.querySelectorAll('.sbh-group')].map((group) => group.className + '|' + (group.querySelector('.sbh-bar i') === null ? '空条' : '有填充')), ['sbh-group ok|有填充', 'sbh-group ok|有填充', 'sbh-group unknown|空条'], '读不到的那条是空条，不标红')
  s.equal(bubbleOf(app, 'whale').summary.firstElementChild.textContent, R.deepseek, 'DeepSeek 的原因原样写在最上面')
  s.equal(bubbleOf(app, 'whale').rows, [['DeepSeek', '需更换 key', '查不到'], ['Work', '当前', '5h 90% · 本周 50%'], ['Studio', '3 天前', '5h 70% · 本周 44%']], 'DeepSeek 的账号行')
  s.equal(bubbleOf(app, 'whale').windows('oc-work')[2], { text: ['本月'], tone: null, fill: null }, 'Work 读不到的那条窗口')
  s.expect(bubbleOf(app, 'whale').account('oc-failed').textContent.includes(R.refreshFailed), '上次刷新失败的原因原样写出来，旧读数照常显示')
  await s.dump('whale')
  await close()

  await open('xiaoke')
  s.equal(bubbleOf(app, 'xiaoke').rows, [['Claude', '5h 88% · 本周 72%'], ['Token', '查不到'], ['Expired', '重新登录', '1 天前', '5h 64% · 本周 41%']], 'Claude 的账号行')
  s.equal([...bubbleOf(app, 'xiaoke').account('cl-expired').querySelectorAll('.sbh-badge')].map((badge) => badge.className), ['sbh-badge danger', 'sbh-badge warn'], '气泡里「重新登录」是红字徽章，读数多旧是警示徽章')
  s.expect(bubbleOf(app, 'xiaoke').account('cl-token').textContent.includes(R.token) && bubbleOf(app, 'xiaoke').account('cl-expired').textContent.includes(R.needsLogin), '两个账号各自的原因原样出现')
  await s.dump('xiaoke')
  await close()

  // 没有账号的：写宿主给的原因；不是一个可以点开的东西。
  for (const [id, reason] of [['gemini', R.noRuntime], ['kimi', R.noKimiKey]]) {
    await open(id)
    s.equal(bubbleOf(app, id).summary.textContent, '未接入', id + '：还没有账号，只写「未接入」')
    s.ohides(reason, id + '：还没有账号不是出错，不写原因')
    s.expect(bubbleOf(app, id).summary.getAttribute('role') === null && bubbleOf(app, id).summary.getAttribute('tabindex') === null && bubbleOf(app, id).list === null, id + '：没有账号就不做成可展开的')
    await app.click(bubbleOf(app, id).bubble)
    s.expect(!bubbleOf(app, id).expanded, id + '：点了也不展开')
    await s.dump(id)
    await close()
  }
  await open('grok')
  s.equal(bubbleOf(app, 'grok').summary.textContent, R.grokKey, 'Grok：有账号但查不了，写原因')
  s.equal(bubbleOf(app, 'grok').rows, [['Grok', '查不到']], 'Grok 的账号行')
  await s.dump('grok')
  await close()

  // 没有供应商的小人：只写「未接入」。
  await open('fox')
  s.equal(bubbleOf(app, 'fox').bubble.textContent, '未接入', 'GLM 的气泡只写「未接入」')
  s.expect(bubbleOf(app, 'fox').summary.getAttribute('role') === null && bubbleOf(app, 'fox').list === null, 'GLM 的气泡不能展开')
  await s.dump('fox')
  await close()
})

// 盘点还没到 / 读取失败：气泡里写「读取中…」或宿主的原文。
const QUOTA_DOWN = '额度服务暂时不可用：upstream timed out after 8000 ms'
let releaseBubbleLoad = () => {}
await scenario('13-bubble-load', { inventory: fixtures.full(), prepare: (host) => { releaseBubbleLoad = host.hold('GET inventory') } }, async (s) => {
  const { app, host } = s
  await app.mountOverlay()
  await tapPet(app, 'whale')
  await app.hover(mascot(app, 'whale').bubble)
  s.equal(bubbleOf(app, 'whale').bubble.textContent, '读取中…', '盘点没到之前只写「读取中…」')
  s.expect(bubbleOf(app, 'whale').summary.getAttribute('role') === null, '盘点没到之前不能展开')
  await s.dump('读取中', { inventory: null })
  releaseBubbleLoad()
  await app.settle()
  s.equal(bubbleOf(app, 'whale').rows.length, 3, '盘点到了就画出来')
  await s.dump('读到了')
  await app.press('Escape')
  await s.exit()

  // 已经有盘点时重新读取失败：旧的留着，失败原文写在最上面。
  host.failOnce('GET inventory', 503, 'QUOTA_UNAVAILABLE', QUOTA_DOWN)
  await tapPet(app, 'whale')
  await app.hover(mascot(app, 'whale').bubble)
  s.equal(bubbleOf(app, 'whale').summary.firstElementChild.textContent, QUOTA_DOWN, '读取失败的原文写在气泡最上面')
  s.equal(bubbleOf(app, 'whale').rows.length, 3, '旧盘点还在')
  await s.dump('重读失败')
  await app.press('Escape')
  await s.exit()
  await tapPet(app, 'whale')
  s.ohides(QUOTA_DOWN, '下一次读成功后不再写')
  await app.press('Escape')
  await s.exit()
})
await scenario('13-bubble-load-error', { inventory: fixtures.full(), prepare: (host) => { host.failOnce('GET inventory', 500, 'STATE_CORRUPT', CORRUPT); host.respondOnce('GET inventory', 502, {}) } }, async (s) => {
  const { app } = s
  await app.mountOverlay()
  await tapPet(app, 'whale')
  s.equal(bubbleOf(app, 'whale').bubble.textContent, CORRUPT, '第一次就读不到：只写宿主的原文')
  s.equal(bubbleOf(app, 'whale').bubble.querySelector('.sbh-err').getAttribute('role'), 'alert', '失败原文是一条提示')
  await s.dump('读取失败', { inventory: null })
  await app.press('Escape')
  await s.exit()
  await tapPet(app, 'whale')
  s.equal(bubbleOf(app, 'whale').bubble.textContent, 'HTTP 502', '宿主没给原因时只写状态码')
  await app.press('Escape')
  await s.exit()
  await tapPet(app, 'whale')
  s.equal(bubbleOf(app, 'whale').rows.length, 3, '之后读到了照常显示')
})

// 真实盘点：七个小人的气泡各开一次。
await scenario('13-bubble-live', { inventory: fixtures.live(), storage: preset({ enabled: ALL, pos: {} }) }, async (s) => {
  const { app } = s
  await app.mountOverlay()
  for (const [id] of SERIES) {
    await tapPet(app, id)
    await app.hover(mascot(app, id).bubble)
    if (bubbleOf(app, id).summary.getAttribute('role') === 'button') await app.click(bubbleOf(app, id).summary)
    await app.advance(450)
    await s.dump(id)
    await app.press('Escape')
    await s.exit()
  }
})

await scenario('13-bubble-english', { inventory: fixtures.full(), locale: 'en', storage: preset({ enabled: ['gpt', 'fox'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mountOverlay()
  s.equal(mascot(app, 'gpt').hit.getAttribute('aria-label'), 'Show Codex quota', '英文的小人按钮名')
  await tapPet(app, 'gpt')
  await app.hover(mascot(app, 'gpt').bubble)
  s.equal(bubbleOf(app, 'gpt').summary.getAttribute('aria-label'), 'Expand all accounts', '英文的汇总区名字')
  s.equal(bubbleOf(app, 'gpt').groups[0], ['5h window', '64% left', 'Resets in 2 h'], '英文的汇总')
  s.equal(bubbleOf(app, 'gpt').rows[0], ['Personal', '5h 92% · This week 52%'], '英文的账号行')
  await app.click(bubbleOf(app, 'gpt').summary)
  await app.advance(450)
  await s.dump('bubble')
  await app.press('Escape')
  await s.exit()
  await tapPet(app, 'fox')
  s.equal(bubbleOf(app, 'fox').bubble.textContent, 'Not connected', '英文的「未接入」')
})

// ── 13c 同一份 OpenCode 额度归到几个小人名下（宿主的名单 attributedMascots） ───────

const summaryOf = (app, id) => [...app.need('.p-summary[data-series="' + id + '"]').children].map((child) => child.textContent)
const heroOf = (app) => [...app.need('.p-hero-info').children].filter((child) => !child.classList.contains('p-windows')).map((child) => child.textContent)

await scenario('13c-opencode-whale-fox', { inventory: fixtures.mapped(['whale', 'fox']), storage: preset({ enabled: ['whale', 'fox'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mount()
  await tour(s, { whale: 'DeepSeek', kimi: 'Kimi', gpt: 'ChatGPT', xiaoke: 'Claude', gemini: 'Antigravity', fox: 'GLM', grok: 'Grok' })
  s.equal(summaryOf(app, 'whale'), ['DeepSeek1 API + 2 OpenCode', '24.80 USD', '8.50 CNY', 'OpenCode · 本周剩余 35%', '同一份 OpenCode 额度，也显示在 GLM 名下'], '鲸鱼的汇总卡：原来的几行不变，写明同一份')
  s.equal(summaryOf(app, 'fox'), ['GLM2 OpenCode', '剩余 35%', 'OpenCode · 本周 · 3 天后重置', '同一份 OpenCode 额度，也显示在 DeepSeek 名下'], '狐狸的汇总卡：有 OpenCode 的额度，不写「未接入」')
  s.equal(app.need('.p-summary[data-series=fox] .p-status').getAttribute('data-state'), 'available', '狐狸的圆点跟着 OpenCode')
  await app.click(app.$$('.p-choice')[5])
  s.equal(heroOf(app), ['GLM2 个 OpenCode', 'OpenCode', '同一份 OpenCode 额度，也显示在 DeepSeek 名下'], '狐狸的大卡')
  s.equal(app.$$('.p-hero .p-window').length, 3, '狐狸的大卡画出三条窗口')
  await s.openDetail('fox')
  s.equal(app.$$('.p-quota-toolbar').map((bar) => bar.firstElementChild.textContent), ['OpenCode · 2 个账号'], '狐狸的详情页只有 OpenCode 一块')
  s.equal(app.need('.p-quota-toolbar + .fsub-shared').textContent, '同一份 OpenCode 额度，也显示在 DeepSeek 名下', '详情页写明同一份')
  s.equal([...s.card('oc-work').querySelectorAll('.sbh-badge')].map((badge) => badge.textContent), ['当前', '经 OpenCode'], '账号卡同鲸鱼名下的写法')
  s.expect(app.$('[data-jump=opencode]') !== null, '有跳到「模型与提供商」的按钮')
  s.hides('未接入')
  s.calls()
  await app.click(app.$$('.sbh-head .sbh-btn')[1])
  s.equal(s.calls().filter((call) => call.path === 'refresh').map((call) => call.body), [{ provider: 'opencode' }], '狐狸的详情页只刷新 OpenCode')
  await app.press('Escape')
  // 刷新全部只发一次，不因为画了两处而刷两遍。
  await app.click('[aria-label=刷新额度]')
  s.equal(s.calls().filter((call) => call.path === 'refresh').map((call) => call.body), [{}], '刷新全部只有一次')
})

await scenario('13c-opencode-bubbles', { inventory: fixtures.mapped(['whale', 'fox']), storage: preset({ enabled: ['whale', 'fox'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mountOverlay()
  for (const [id, other, rows] of [['whale', 'GLM', 3], ['fox', 'DeepSeek', 2]]) {
    await tapPet(app, id)
    await app.hover(mascot(app, id).bubble)
    s.equal(bubbleOf(app, id).summary.querySelector('.fsub-shared').textContent, '同一份 OpenCode 额度，也显示在 ' + other + ' 名下', id + ' 的气泡写明同一份')
    s.equal(bubbleOf(app, id).groups.map((group) => group.slice(0, 2)), [['5h 窗口', '剩余 80%'], ['周窗口', '剩余 35%'], ['月窗口', '剩余 65%']], id + ' 的气泡有 OpenCode 的三条窗口')
    s.equal(bubbleOf(app, id).rows.length, rows, id + ' 的账号行')
    await app.click(bubbleOf(app, id).summary)
    await app.advance(450)
    await s.dump(id)
    await app.press('Escape')
    await s.exit()
  }
})

await scenario('13c-opencode-fox-only', { inventory: fixtures.mapped(['fox']) }, async (s) => {
  const { app } = s
  await app.mount()
  await tour(s, { whale: 'DeepSeek', kimi: 'Kimi', gpt: 'ChatGPT', xiaoke: 'Claude', gemini: 'Antigravity', fox: 'GLM', grok: 'Grok' })
  s.equal(summaryOf(app, 'whale'), ['DeepSeek1 个账号', '24.80 USD', '8.50 CNY'], '名单里没有鲸鱼：它名下没有 OpenCode，账号数只数自己的')
  s.equal(summaryOf(app, 'fox'), ['GLM2 OpenCode', '剩余 35%', 'OpenCode · 本周 · 3 天后重置'], '只有狐狸有，不写「同一份」')
  await s.openDetail('whale')
  s.equal(app.$$('.p-quota-toolbar').map((bar) => bar.getAttribute('data-provider')), ['deepseek'], '鲸鱼的详情页只有 DeepSeek')
})

// 宿主退回 whale 时狐狸名下什么都没有：没有汇总卡，大卡照旧写「未接入」（fixtures.full() 就是退回的样子，另见 01、02）。
await scenario('13c-opencode-fallback', { inventory: fixtures.full() }, async (s) => {
  const { app } = s
  await app.mount()
  await s.dump('主页')
  s.expect(app.$('.p-summary[data-series=fox]') === null && app.$('[data-shared]') === null, '退回 whale：狐狸没有汇总卡，哪里都不写「同一份」')
  await app.click(app.$$('.p-choice')[5])
  s.equal(heroOf(app), ['GLM', '未接入'], '名下什么都没有的狐狸仍写「未接入」')
  await s.dump('狐狸')
})

await scenario('13c-opencode-own-first', { inventory: fixtures.mapped(['whale', 'kimi', 'grok']), locale: 'en' }, async (s) => {
  const { app } = s
  await app.mount()
  await s.dump('home')
  s.equal(summaryOf(app, 'kimi').slice(-2), ['OpenCode · This week 35% left', 'Same OpenCode quota, also shown under DeepSeek, Grok'], 'Kimi 的汇总卡：自己的在前，OpenCode 与「同一份」在后')
  s.equal(summaryOf(app, 'kimi')[0], 'Kimi1 API + 2 OpenCode', 'Kimi 的账号数')
  s.equal(summaryOf(app, 'grok')[0], 'GrokAccounts: 1 + 2 OpenCode', '登录来的 Grok 不写成 API')
  await s.openDetail('kimi')
  s.equal(app.$$('.p-quota-toolbar').map((bar) => bar.getAttribute('data-provider')), ['kimi', 'opencode'], 'Kimi 的详情页：自己那家在前，OpenCode 在后')
  await s.dump('kimi')
})

// 归来的一家自己的状态：红字提醒与原因照画；key 全停用的账号照旧显示。
{
  const base = fixtures.full()
  const entry = base.providers.find((provider) => provider.id === 'opencode')
  const off = fixtures.provider('opencode', entry.accounts.map((account) => ({ ...account, enabled: false, pinned: false })))
  await scenario('13c-opencode-disabled', { inventory: fixtures.mapped(['fox'], { ...base, providers: base.providers.map((provider) => (provider.id === 'opencode' ? off : provider)) }) }, async (s) => {
    const { app } = s
    await app.mount()
    await s.dump('主页')
    s.equal(summaryOf(app, 'fox'), ['GLM2 OpenCode', '已停用', 'OpenCode'], '全停用：写「已停用」')
    s.equal(app.need('.p-summary[data-series=fox] .p-status').getAttribute('data-state'), 'unknown', '圆点是灰的')
    await s.openDetail('fox')
    s.expect(s.card('oc-work').classList.contains('muted') && s.card('oc-studio').classList.contains('muted'), '停用的账号仍显示')
    await s.dump('详情')
  })
}

// 自己那家还没接入、OpenCode 归在名下：主页两种卡与气泡只画 OpenCode，不写「未接入」；详情页两家都在（加 Kimi key 的入口在那里；DeepSeek 的 key 在 DSH 里配）。
for (const [id, name, own] of [['kimi', 'Kimi', 'kimi'], ['whale', 'DeepSeek', 'deepseek']]) {
  const base = fixtures.full()
  const inventory = fixtures.mapped([id], { ...base, providers: base.providers.map((entry) => (entry.id === own ? fixtures.provider(own, []) : entry)) })
  await scenario('13c-opencode-own-missing-' + id, { inventory, storage: preset({ enabled: [id], pos: {} }) }, async (s) => {
    const { app } = s
    await app.mount()
    await app.click(app.$$('.p-choice')[SERIES.findIndex(([series]) => series === id)])
    await s.dump('主页')
    s.equal(summaryOf(app, id), [name + '2 OpenCode', '剩余 35%', 'OpenCode · 本周 · 3 天后重置'], name + ' 的汇总卡以 OpenCode 当头')
    s.equal(app.need('.p-summary[data-series=' + id + '] .p-status').getAttribute('data-state'), 'available', '圆点跟着 OpenCode')
    s.equal(heroOf(app), [name + '2 个 OpenCode', 'OpenCode'], name + ' 的大卡只画 OpenCode')
    await s.openDetail(id)
    s.equal(app.$$('.p-quota-toolbar').map((bar) => bar.getAttribute('data-provider')), [own, 'opencode'], '详情页两家都在')
    if (own === 'kimi') s.expect(s.add(own, 'api-key') !== null, '详情页有加自己那家 key 的入口')
    await s.dump('详情')
  })
  await scenario('13c-opencode-own-missing-bubble-' + id, { inventory, storage: preset({ enabled: [id], pos: {} }) }, async (s) => {
    const { app } = s
    await app.mountOverlay()
    await tapPet(app, id)
    s.ohides('未接入', name + ' 的气泡不写')
    s.equal(bubbleOf(app, id).groups.length, 3, '气泡是 OpenCode 的三条窗口')
    await s.dump('气泡')
  })
}

// 写操作带回的盘点把 OpenCode 换到别的小人名下（没有 key 时宿主退回 whale）：详情页跟过去，提示与账号都在眼前。
const withoutKeys = (base) => ({ ...base, providers: base.providers.map((entry) => (entry.id === 'opencode' ? fixtures.provider('opencode', []) : entry)) })
const pageOf = (app) => app.need('.polish-detail').getAttribute('data-series')
for (const [name, base, target, bars] of [
  ['own-connected', withoutKeys(fixtures.full()), 'fox', ['opencode']],
  ['own-missing', withoutKeys(fixtures.live()), 'fox', ['opencode']],
  ['second-section', withoutKeys(fixtures.full()), 'kimi', ['kimi', 'opencode']],
]) {
  await scenario('13c-opencode-first-key-' + name, { inventory: base }, async (s) => {
    const { app, host } = s
    host.setMascots((count) => (count === 0 ? ['whale'] : [target]))
    await app.mount()
    await s.openDetail('whale')
    await s.begin('opencode', 'api-key')
    await app.type('.sbh-modal input', KEY)
    await app.click(app.need('.sbh-modal .sbh-flow-row button'))
    await s.exit()
    s.expect(s.dialog() === null, '弹窗关掉')
    s.equal(pageOf(app), target, '详情页跟到 OpenCode 的新小人')
    s.equal(app.$$('.p-quota-toolbar').map((bar) => bar.getAttribute('data-provider')), bars, '新的这一页画的几家')
    s.equal(app.need('.p-quota-toolbar[data-provider=opencode] + .sbh-login-notice').textContent, '已保存', '「已保存」写在 OpenCode 下面')
    s.expect(app.$('[data-account^="key-opencode-"]') !== null, '新账号的卡在页面上')
    s.expect(app.need('.sbh-detail-page').contains(document.activeElement), '焦点在新的这一页上')
    await s.dump('存好之后')
    await app.press('Escape')
    s.equal(document.activeElement?.getAttribute('data-series'), target, '返回主页：焦点在新小人的汇总卡上')
  })
}

await scenario('13c-opencode-last-key', { inventory: fixtures.mapped(['fox']) }, async (s) => {
  const { app, host } = s
  host.setMascots((count) => (count === 0 ? ['whale'] : ['fox']))
  await app.mount()
  await s.openDetail('fox')
  for (const id of ['oc-work', 'oc-studio']) {
    s.equal(pageOf(app), 'fox', '还有 key 时留在狐狸')
    await app.click(s.action(id, 'remove'))
    await app.click(s.action(id, 'remove'))
  }
  s.equal(pageOf(app), 'whale', '移除最后一把：跟到鲸鱼')
  s.expect(s.add('opencode', 'api-key') !== null, '加 OpenCode key 的入口在页面上')
  await s.dump('移除之后')
})

// 不是这一页上的操作、这一页还有别的已接入的一家：名单变了也不把正在看的页面换走。
await scenario('13c-opencode-background-move', { inventory: fixtures.mapped(['whale']) }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('whale')
  host.edit(() => fixtures.mapped(['fox']))
  await app.click(app.$$('.sbh-head .sbh-btn')[1])
  s.equal([pageOf(app), app.$$('.p-quota-toolbar').map((bar) => bar.getAttribute('data-provider'))], ['whale', ['deepseek']], '留在鲸鱼的详情页')
  await s.dump('后台变了')
})

// ── 14 主页上容易被画成「正常」或「空白」的状态（fixtures.states()） ───────────

await scenario('14-states', { inventory: fixtures.states(), storage: preset({ enabled: ALL, pos: {} }) }, async (s) => {
  const { app } = s
  const S = fixtures.STATE_REASONS
  await app.mount()
  await tour(s, { whale: 'DeepSeek', kimi: 'Kimi', gpt: 'ChatGPT', xiaoke: 'Claude', gemini: 'Antigravity', fox: 'GLM', grok: 'Grok' })
  const summary = (id) => [...app.need('.p-summary[data-series="' + id + '"]').children].map((child) => child.textContent)
  const tone = (id) => app.need('.p-summary[data-series="' + id + '"] .p-summary-value').getAttribute('data-tone')

  // 账号全停用：写「已停用」，不写「查不到」，也不重复宿主那句「所有账号都已停用」。
  s.equal(summary('xiaoke'), ['Claude2 个账号', '已停用'], '账号全停用的汇总卡')
  // 「上次读数显示已用尽，但读数已过期」：0% 照样是红的（owner-decisions 2026-11-26 第二轮），读数多旧标出来。
  s.equal(summary('gpt'), ['Codex2 个账号', '剩余 0%', '5 小时 · 2 小时后重置', '1 天前'], '过期的 0% 的汇总卡')
  s.equal(tone('gpt'), 'danger', '过期的 0% 也是红的')
  // 可用，但读数都过了重置时刻：写「待刷新」并标出读数多旧。
  s.equal(summary('gemini'), ['Gemini1 个账号', '待刷新', '1 天前'], '读数都过了重置时刻的汇总卡')
  // key 被拒、还留着旧的正读数：不能和正常的一样。
  s.equal(summary('kimi'), ['Kimi1 个账号', '剩余 70%', '5 小时 · 2 小时后重置', '1 天前', 'Kimi · 需更换 key'], '要换 key 的汇总卡：红字「Kimi · 需更换 key」')
  // 宿主没认出来的窗口种类：写「其他窗口」，不漏出英文的 unknown。
  s.hides('unknown', '主页上不该漏出英文的 unknown')

  for (const [index, expected] of [[3, ['已停用']], [4, ['待刷新', '1 天前']]]) {
    await app.click(app.$$('.p-choice')[index])
    s.equal([...app.need('.p-hero-info').querySelectorAll('.p-empty, .fsub-flags > *')].map((child) => child.textContent), expected, '大卡不空着：' + expected.join(' / '))
  }
  await app.click(app.$$('.p-choice')[2])
  s.equal([...app.$$('.p-hero .p-window')[0].querySelectorAll('span')].map((span) => span.textContent + ':' + (span.getAttribute('data-tone') ?? '')), ['5 小时:', '剩余 0%:danger', '2 小时后重置:'], '大卡里过期的 0% 也是红的')
  s.equal(app.$$('.p-hero .p-window')[0].querySelector('.p-track i').getAttribute('data-tone') + ' ' + app.$$('.p-hero .p-window')[0].querySelector('.p-track i').style.width, 'danger 1%', '大卡里过期的 0%：红色的一小截')
  await app.click(app.$$('.p-choice')[6])
  s.equal([...app.need('.p-hero').querySelectorAll('.p-window-head > span:first-child')].map((span) => span.textContent), ['本周', 'daily · 其他窗口'], '大卡里宿主没认出来的窗口写「其他窗口」')
  await s.dump('主页-Grok')

  await s.openDetail('gpt')
  const old = s.card('gpt-old-full')
  s.equal([...old.querySelectorAll('.sbh-group')].map((group) => group.className + ' | ' + group.querySelector('.pct').className + ' ' + group.querySelector('.pct').textContent + ' | ' + group.querySelector('.sbh-bar').className),
    ['sbh-group danger | pct danger 剩余 0% | sbh-bar danger', 'sbh-group ok | pct neutral 剩余 60% | sbh-bar'], '账号卡：过期的 0% 写数字、画一小截，是红的')
  s.expect(old.querySelector('.fsub-reason').textContent === S.staleExhausted, '宿主的原因原样写在上面')
  s.equal(app.need('.p-total-section .sbh-group').className, 'sbh-group danger', '总额度里只由它撑着的那条 0% 也是红的')
  await s.dump('详情-过期的用尽')
  await app.press('Escape')
  await s.openDetail('xiaoke')
  s.equal(app.need('.p-total-section').textContent, '总额度已停用', '账号全停用：总额度里写「已停用」')
  await app.press('Escape')
  await s.openDetail('gemini')
  s.equal(app.need('.p-total-section').textContent, '总额度待刷新', '读数都过了重置时刻：总额度里写「待刷新」，不是空框')
  await app.press('Escape')

  // 按模型的冷却（只有 cooldowns[]）：到点后「清除冷却」收起。
  await s.openDetail('whale')
  s.expect(s.action('oc-model-cool', 'clear-cooldown') !== null, '按模型冷却中：有「清除冷却」')
  await app.advance(5 * 60_000 + 100)
  s.expect(s.card('oc-model-cool').querySelector('[data-action=clear-cooldown]') === null, '按模型的冷却到点：「清除冷却」收起')
  await s.dump('详情-按模型冷却结束')
  await app.press('Escape')

  // 气泡里同样：读数多旧有徽章，过期的 0% 也是红的，为零的余额变淡、带 ¥。
  await app.unmountPanel()
  for (const id of ['gpt', 'whale', 'kimi', 'gemini', 'xiaoke', 'grok']) {
    await tapPet(app, id)
    await app.hover(mascot(app, id).bubble)
    if (bubbleOf(app, id).summary.getAttribute('role') === 'button') await app.click(bubbleOf(app, id).summary)
    await app.advance(450)
    await s.dump('气泡-' + id)
    if (id === 'gpt') {
      s.equal(bubbleOf(app, 'gpt').rows[0], ['Old', '1 天前', '5h 0% · 本周 60%'], '气泡：读数旧了的账号带徽章，只写多久之前')
      s.equal(bubbleOf(app, 'gpt').windows('gpt-old-full')[0], { text: ['5h', '剩余 0%', '1 小时 55 分钟后重置'], tone: 'danger', fill: '1%' }, '气泡：过期的 0% 也是红的（前面等冷却走了 5 分钟）')
    }
    if (id === 'whale') s.equal([...bubbleOf(app, 'whale').summary.querySelectorAll('.sbh-money')].map((money) => money.className + ':' + money.textContent), ['sbh-money muted:CNY¥0.00'], '气泡：为零的余额变淡')
    if (id === 'grok') s.ohides('unknown', '气泡里不漏出英文的 unknown')
    if (id === 'xiaoke') s.equal(bubbleOf(app, 'xiaoke').summary.textContent, '已停用', '气泡：账号全停用写「已停用」')
    if (id === 'gemini') s.equal(bubbleOf(app, 'gemini').summary.textContent, '待刷新', '气泡：读数都过了重置时刻写「待刷新」')
    await app.press('Escape')
    await s.exit()
  }
})

// ── 15 离开页面时还在跑的动作：失败原文不丢 ─────────────────────────────

const VENDOR_EXIT = 'agy exited with code 1 (vendor text)'
await scenario('15-leave-during-action', { inventory: fixtures.edge() }, async (s) => {
  const { app, host } = s
  await app.mount()
  /** 在 series 的详情页点某个账号的动作，请求还在路上就用 leave 离开，然后它失败了。 */
  const leaveWhile = async ({ series, account, action, route, leave, confirm, rename }) => {
    await s.openDetail(series)
    const release = host.hold(route)
    host.failOnce(route, 502, 'QUOTA_UPSTREAM_ERROR', VENDOR_EXIT)
    if (rename) {
      await app.click(s.action(account, 'rename'))
      await app.type(s.card(account).querySelector('.fsub-rename input'), 'Renamed')
      await app.press('Enter', s.card(account).querySelector('.fsub-rename input'))
    } else {
      await app.click(s.action(account, action))
      if (confirm) await app.click(s.action(account, action))
    }
    s.equal(s.card(account).getAttribute('aria-busy'), 'true', action + '：请求还在路上')
    if (leave === 'back') await app.click(app.need('.sbh-head .sbh-btn.ghost'))
    else await app.press('Escape')
    s.expect(app.$('.p-picker') !== null, action + '：已经回到主页')
    release()
    await app.settle()
  }
  const cases = [
    { series: 'gpt', account: 'gpt-stale', action: 'refresh', route: 'POST refresh', leave: 'back' },
    { series: 'gpt', account: 'gpt-stale', action: 'refresh', route: 'POST refresh', leave: 'esc' },
    { series: 'xiaoke', account: 'cl-main', action: 'pin', route: 'POST accounts/pin', leave: 'esc' },
    { series: 'gpt', account: 'gpt-cooling', action: 'clear-cooldown', route: 'POST cooldown/clear', leave: 'back' },
    { series: 'xiaoke', account: 'cl-main', action: 'remove', route: 'POST accounts/remove', leave: 'back', confirm: true },
    { series: 'xiaoke', account: 'cl-token', action: 'rename', route: 'POST accounts/rename', leave: 'back', rename: true },
  ]
  for (const [index, entry] of cases.entries()) {
    await leaveWhile(entry)
    const name = { 'gpt-stale': 'ChatGPT · Personal', 'cl-main': 'Claude · Claude', 'gpt-cooling': 'ChatGPT · Cooling', 'cl-token': 'Claude · Token' }[entry.account]
    s.equal(app.$$('.fsub-alerts .sbh-err').map((line) => line.textContent), [name + '：' + VENDOR_EXIT], entry.action + '（' + entry.leave + '）：失败原文写在主页上')
    if (index === 0) await s.dump('离开后失败-主页')
    await s.openDetail(entry.series)
    s.equal(s.card(entry.account).querySelector('[role=alert]')?.textContent ?? null, VENDOR_EXIT, entry.action + '：再打开详情页，原文在它的卡片上')
    s.expect(!s.card(entry.account).hasAttribute('aria-busy'), entry.action + '：卡片不再忙')
    if (index === 0) await s.dump('离开后失败-再打开')
    await app.press('Escape')
    s.expect(app.$('.fsub-alerts') === null, entry.action + '：卡片上已经显示过，主页不再重复')
  }

  // 整个面板都离开了（去了 DSH 别的页面）：回来时还看得到。
  await s.openDetail('gpt')
  const release = host.hold('POST refresh')
  host.failOnce('POST refresh', 502, 'QUOTA_UPSTREAM_ERROR', VENDOR_EXIT)
  await app.click(s.action('gpt-stale', 'refresh'))
  await app.unmountPanel()
  release()
  await app.settle()
  await app.mount()
  s.equal(app.$$('.fsub-alerts .sbh-err').map((line) => line.textContent), ['ChatGPT · Personal：' + VENDOR_EXIT], '离开面板时失败的动作：回来时原文在主页上')
  await s.dump('离开面板后失败-回来')
})

// ── 16 刷新：每家各自成败；写操作带回的盘点不像盘点就重读 ───────────────

await scenario('16-refresh-and-replies', { inventory: fixtures.full() }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('whale')
  s.calls()
  host.failOnce('POST refresh', 502, 'QUOTA_UPSTREAM_ERROR', 'DeepSeek balance API: 502 Bad Gateway')
  await app.click(app.need('.sbh-head button:last-child'))
  s.equal(s.calls().filter((call) => call.path === 'refresh').map((call) => call.body), [{ provider: 'deepseek' }, { provider: 'opencode' }], '第一家失败不耽误第二家')
  s.equal(app.$$('.fsub-alerts .sbh-err').map((line) => line.textContent), ['DeepSeek：DeepSeek balance API: 502 Bad Gateway'], '失败的那家带上名字，原文照写')
  await s.dump('一家刷新失败')
  host.failOnce('POST refresh', 502, 'QUOTA_UPSTREAM_ERROR', 'first down')
  host.failOnce('POST refresh', 503, 'QUOTA_UPSTREAM_ERROR', 'second down')
  await app.click(app.need('.sbh-head button:last-child'))
  s.equal(app.$$('.fsub-alerts .sbh-err').map((line) => line.textContent), ['DeepSeek：first down', 'OpenCode：second down'], '两家都失败：两条都写出来')
  await app.press('Escape')

  // 账号动作成功了，带回的盘点却不像盘点：不留旧样子，重读一次。
  await s.openDetail('xiaoke')
  s.calls()
  host.respondOnce('POST accounts/disable', 200, { ok: true, accountId: 'cl-studio', inventory: { providers: 'oops' } })
  await app.click(s.action('cl-studio', 'disable'))
  s.equal(s.calls().map((call) => call.method + ' ' + call.path), ['POST accounts/disable', 'GET inventory'], '带回的不像盘点：随即重读')
  await app.press('Escape')

  // 登录成了，回答里却没带盘点：同样重读，新账号马上出现。
  await s.openDetail('gpt')
  const before = app.$$('[data-account]').length
  await s.begin('chatgpt', 'codex-device')
  await app.advance(1500)
  host.respondOnce('POST login/status', 200, { ok: true, login: { id: 'lg_000001', provider: 'chatgpt', method: 'codex-device', accountId: null, state: 'authorized', needsCode: false, message: null, inventory: null } })
  host.edit((inventory) => { const gpt = inventory.providers.find((entry) => entry.id === 'chatgpt'); gpt.accounts.push(fixtures.account('gpt-new', 'New', { auth: 'codex-device', pool: 'codex', windows: [fixtures.win('5h', 100)] })); return inventory })
  s.calls()
  await app.advance(1500)
  s.equal(s.calls().map((call) => call.method + ' ' + call.path), ['POST login/status', 'GET inventory'], '登录成功却没带盘点：重读一次')
  await s.exit()
  s.equal(app.$$('[data-account]').length, before + 1, '新账号马上出现，不用等下一分钟')
})

// ── 17 登录：结束了的第一次回答、不像登录的回答、两条轮询、宿主忘了这次登录 ──────

await scenario('17-login-ended-first', { inventory: fixtures.full() }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('gemini')
  for (const state of ['failed', 'expired', 'cancelled', 'authorized']) {
    host.setFirstStep({ state, url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=1', needsCode: false, message: state === 'failed' ? 'Port 1455 is already in use' : null })
    app.events.length = 0
    app.tabs.length = 0
    await s.begin('agy', 'oauth')
    await app.advance(1500)
    s.equal(app.tabs[0].navigations, [], state + '：第一次回答就已经结束，不把人带去登录页')
    s.equal(app.tabs[0].closed, true, state + '：预先开的空白页关掉')
    if (state === 'failed') {
      s.equal(app.$$('.sbh-modal [role=alert]').map((line) => line.textContent), ['Port 1455 is already in use'], 'failed：原因原样显示')
      await s.dump('第一次回答就失败')
    }
    if (state === 'authorized') { await s.exit(); s.expect(s.dialog() === null, 'authorized：弹窗关掉') }
    else { await app.press('Escape'); await s.exit() }
  }
})

await scenario('17-login-bad-replies', { inventory: fixtures.full() }, async (s) => {
  const { app, host } = s
  host.setCorrectCode(SECRETS[1])
  await app.mount()
  await s.openDetail('xiaoke')

  // 发起的回答里没有状态：按失败算，写本插件自己的话（中文），不出现 undefined。
  host.respondOnce('POST login/start', 200, { ok: true, login: { id: 'lg_x' } })
  await s.begin('claude', 'oauth')
  s.equal(app.need('[data-login-state]').textContent, '失败', '发起的回答不像登录：按失败算')
  s.equal(app.$$('.sbh-modal [role=alert]').map((line) => line.textContent), ['登录：宿主的回答格式不对'], '发起的回答不像登录：写明')
  await s.dump('发起的回答不像登录')
  await app.press('Escape')
  await s.exit()

  // 问状态回了 2xx 却没有 login：写明，接着问；宿主那边成了照样走完。
  await s.begin('claude', 'oauth')
  await app.advance(1500)
  host.respondOnce('POST login/status', 200, { ok: true })
  const asked = s.count('POST', 'login/status')
  await app.advance(1500)
  s.equal(app.$$('.sbh-modal [role=alert]').map((line) => line.textContent), ['登录：宿主的回答格式不对'], '问状态的回答不像登录：写明')
  s.expect(app.$('.sbh-spinner') === null, '有错误摆着时不转圈')
  await s.dump('问状态的回答不像登录')
  await app.advance(1500)
  s.equal(s.count('POST', 'login/status'), asked + 2, '接着每 1.5 秒问')
  s.equal(app.$$('.sbh-modal [role=alert]').length, 0, '下一次正常的回答到了，提示消掉')

  // 贴回代码的回答不像登录：写在输入框下面，可以再贴。
  host.respondOnce('POST login/submit', 200, { ok: true })
  await app.type('.sbh-modal input:not([readonly])', 'ANY-CODE-1234')
  await app.click(app.need('.sbh-modal .sbh-flow-row button'))
  s.equal(app.$$('.sbh-modal [role=alert]').map((line) => line.textContent), ['登录：宿主的回答格式不对'], '贴回的回答不像登录：写明')
  noTrace(s, 'ANY-CODE-1234', '贴回的回答不像登录')
  await app.type('.sbh-modal input:not([readonly])', SECRETS[1])
  await app.click(app.need('.sbh-modal .sbh-flow-row button'))
  await app.advance(1500)
  await s.exit()
  s.expect(s.dialog() === null && app.need('.sbh-login-notice').textContent === '登录成功', '之后照常完成')
  s.equal(app.need('.sbh-login-notice').previousElementSibling.getAttribute('data-provider'), 'claude', '「登录成功」写在发起它的那一家的工具条下面')
})

await scenario('17-login-one-poll', { inventory: fixtures.full() }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('xiaoke')
  await s.begin('claude', 'oauth')
  await app.advance(1500)
  // 贴回代码的请求还在路上时，又问了一次状态；贴回的回答先到（排下一次），在路上的那次随后失败——任何时候都只排一次。
  const releaseSubmit = host.hold('POST login/submit')
  await app.type('.sbh-modal input:not([readonly])', 'WRONG-0000')
  await app.click(app.need('.sbh-modal .sbh-flow-row button'))
  const releaseStatus = host.hold('POST login/status')
  await app.advance(1500)
  releaseSubmit()
  await app.settle()
  host.failOnce('POST login/status', 502, 'INTERNAL', 'Bad Gateway')
  releaseStatus()
  await app.settle()
  s.expect(app.$$('.sbh-modal [role=alert]').some((line) => line.textContent === 'Bad Gateway'), '那次失败的原文照写')
  s.equal(app.clock.pending().filter((timer) => timer.every === 0 && timer.in > 0 && timer.in <= 1500).length, 1, '只排着一次问状态')
  const asked = s.count('POST', 'login/status')
  await app.advance(3000)
  s.equal(s.count('POST', 'login/status') - asked, 2, '3 秒里问两次（每 1.5 秒一次，不是两条轮询叠在一起）')
  await app.click(app.need('.sbh-flow-actions button'))
  const after = s.count('POST', 'login/status')
  await app.advance(6000)
  s.equal(s.count('POST', 'login/status'), after, '取消之后一次也不再问')
})

await scenario('17-login-forgotten', { inventory: fixtures.full() }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('xiaoke')
  await s.begin('claude', 'oauth')
  await app.advance(1500)
  s.expect(app.$('.sbh-modal input:not([readonly])') !== null, '等待贴回代码')
  host.forget()
  await app.advance(1500)
  s.equal(app.need('[data-login-state]').getAttribute('data-login-state') + ' ' + app.need('[data-login-state]').textContent, 'failed 失败', '宿主那边已经没有这次登录：按失败算')
  s.expect(app.$('.sbh-modal input:not([readonly])') === null, '不再给贴代码的输入框（贴了也没处去）')
  s.equal(app.$$('.sbh-modal [role=alert]').map((line) => line.textContent), ['没有这次登录（可能已经结束太久）'], '原文只写一遍')
  await s.dump('宿主忘了这次登录')
  s.equal(s.count('POST', 'login/submit'), 0, '没有往一次不存在的登录贴代码')
})

// ── 18 Esc：按住不放、带修饰键 ─────────────────────────────────────────

await scenario('18-esc-repeat', { inventory: fixtures.full() }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('gpt')
  await s.begin('chatgpt', 'codex-device')
  await app.advance(1500)
  s.equal(await app.press('Escape'), true, '第一下 Esc：用掉')
  s.equal(s.count('POST', 'login/cancel'), 1, '第一下 Esc：取消登录')
  for (let repeat = 0; repeat < 3; repeat += 1) s.equal(await app.press('Escape', undefined, { repeat: true }), true, '按住不放的自动重复：吞掉')
  s.expect(app.$('.sbh-detail-page') !== null, '按住 Esc 不放：只关了弹窗，没有离开详情页')
  await s.exit()
  for (const modifier of ['ctrlKey', 'altKey', 'metaKey']) {
    s.equal(await app.press('Escape', undefined, { [modifier]: true }), false, modifier + ' + Esc 不归本插件管')
    s.expect(app.$('.sbh-detail-page') !== null, modifier + ' + Esc：不离开详情页')
  }
  // 重命名编辑框同理。
  await app.click(s.action('gpt-work', 'rename'))
  await app.press('Escape')
  await app.press('Escape', undefined, { repeat: true })
  s.expect(app.$('.sbh-detail-page') !== null, '按住 Esc 收起编辑框：不离开详情页')
  await s.exit()
  await app.press('Escape')
  s.expect(app.$('.p-picker') !== null, '再按一下才回到主页')
})

// ── 19 焦点：整页切换、弹窗开关 ─────────────────────────────────────────

await scenario('19-focus', { inventory: fixtures.full() }, async (s) => {
  const { app } = s
  await app.mount()
  const card = () => app.need('.p-summary[data-series="gpt"]')
  await app.focus(card())
  await app.act(() => { card().click() })
  s.expect(document.activeElement === app.need('.sbh-head .sbh-btn.ghost'), '键盘打开详情页：焦点落在「‹ 返回」上，不掉到 body')
  // 弹窗：打开时焦点在弹窗里，Tab 不出弹窗；关掉后焦点回到打开它的按钮。
  await app.focus(s.add('chatgpt'))
  await app.act(() => { s.add('chatgpt').click() })
  s.expect(s.dialog().contains(document.activeElement), '弹窗打开：焦点在弹窗里')
  s.equal(app.modalLayers(), 1, '弹窗挂在宿主的弹窗层上')
  const focusables = [...s.dialog().querySelectorAll('button:not(:disabled), input:not(:disabled), a[href]')]
  await app.focus(focusables.at(-1))
  s.equal(await app.press('Tab', focusables.at(-1)), true, '在最后一个控件上按 Tab：留在弹窗里')
  s.expect(document.activeElement === focusables[0], 'Tab 绕回弹窗里的第一个')
  s.equal(await app.press('Tab', focusables[0], { shiftKey: true }), true, '在第一个上 Shift+Tab：留在弹窗里')
  await app.press('Escape')
  await s.exit()
  s.expect(document.activeElement === s.add('chatgpt'), '弹窗关掉：焦点回到打开它的那个按钮')
  // 回主页：焦点回到点开它的那张卡。
  await app.press('Escape')
  s.expect(document.activeElement === card(), '回到主页：焦点回到点开详情页的那张汇总卡')
  // 从大卡打开的，回来时焦点在大卡上。
  await app.focus('.p-hero')
  await app.press('Enter', '.p-hero')
  await app.click(app.need('.sbh-head .sbh-btn.ghost'))
  s.expect(document.activeElement === app.need('.p-hero'), '从大卡打开的：回来时焦点在大卡上')
})

// ── 20 关掉弹窗之后才失败的事：离开了面板也不丢 ─────────────────────────

await scenario('20-cancel-failed-after-leaving', { inventory: fixtures.full() }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('gpt')
  await s.begin('chatgpt', 'codex-device')
  await app.advance(1500)
  host.failOnce('POST login/cancel', 500, 'INTERNAL', 'the login driver did not respond to cancel')
  await app.unmountPanel()
  await app.settle()
  s.equal(s.count('POST', 'login/cancel'), 1, '离开面板：发了取消')
  await app.mount()
  s.equal(app.$$('.fsub-alerts .sbh-err').map((line) => line.textContent), ['the login driver did not respond to cancel'], '回到面板：取消失败的原文在主页上')
  await s.dump('回来后看到取消失败')
})

// ── 21 浮动小人：拖动被打断、存储写不进去 ───────────────────────────────

await scenario('21-float-interrupted-drag', { inventory: fixtures.full() }, async (s) => {
  const { app } = s
  await app.mountOverlay()
  const whale = () => mascot(app, 'whale')
  await app.pointer(whale().image, 'pointerdown', { x: 940, y: 684 })
  await app.pointer(whale().image, 'pointermove', { x: 700, y: 500 })
  s.equal(whale().file, 'closed-char-whale.png', '拖动中')
  // 丢了指针捕获（没有 pointerup）：拖动在这里结束，位置照存；之后只是路过的移动，小人不再跟着走。
  await app.pointer(whale().image, 'lostpointercapture')
  s.equal(whale().at, [648, 448], '丢了指针捕获：停在当时的位置')
  s.equal(floatStore()?.pos?.whale ?? null, { x: 648, y: 448 }, '丢了指针捕获：位置照存')
  await app.pointer(whale().image, 'pointermove', { x: 300, y: 300, buttons: 0 })
  s.equal(whale().at, [648, 448], '之后路过的移动不拖小人')
  s.expect(whale().file === 'thumb-char-whale.png' && !whale().hit.classList.contains('is-grabbed'), '睁眼、恢复大小')
  await s.dump('丢了指针捕获之后')
  // 既没有 pointerup 也没丢捕获（setPointerCapture 没成、在小人外面松的手）：下一次移动时主键已经松开，就此结束。
  await app.pointer(whale().image, 'pointerdown', { x: 700, y: 500 })
  await app.pointer(whale().image, 'pointermove', { x: 600, y: 400 })
  await app.pointer(whale().image, 'pointermove', { x: 300, y: 300, buttons: 0 })
  s.equal(whale().at, [548, 348], '主键已经松开的移动：拖动结束在上一个位置')
  s.equal(floatStore().pos.whale, { x: 548, y: 348 }, '位置照存')
  await app.pointerClick(whale().image)
  s.equal(openBubbles(app), ['whale'], '被打断的拖动之后，点按照常打开气泡')
})

await scenario('21-float-storage-fallback', { inventory: fixtures.full() }, async (s) => {
  const { app } = s
  await app.mountOverlay()
  const realSet = window.Storage.prototype.setItem
  window.Storage.prototype.setItem = function setItem() { throw new Error('QuotaExceededError') }
  try { await dragTo(app, 'whale', [[400, 300]]) } finally { window.Storage.prototype.setItem = realSet }
  s.equal(mascot(app, 'whale').at, [400, 300], '存储写不进去：这次会话里位置照常生效')
  s.expect(window.localStorage.getItem(FLOAT_KEY) === null, '确实没写进存储')
  // 另一个标签页随后写成功了：以存储为准，本标签页的内存副本作废。
  window.localStorage.setItem(FLOAT_KEY, JSON.stringify({ enabled: ['kimi', 'grok'], pos: {} }))
  await app.act(() => { window.dispatchEvent(new window.Event('storage')) })
  s.equal(drawn(app), ['kimi', 'grok'], '别的标签页改了开关：这边跟着变')
  await s.dump('别的标签页改了之后')
})

// ── 22 登录方式：一种方式一个按钮（owner-decisions 2026-11-26 第二轮） ───────────────

await scenario('22-login-methods', { inventory: fixtures.methods3() }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('grok')
  s.equal(s.toolbar('grok'), [['device', '设备码登录', true], ['oauth', 'OAuth 登录（实验性）', false], ['api-key', '添加 API key', false]], '三种方式：三个按钮，按种类称呼，第一个是主按钮；实验性的标出来')
  s.expect(!/(?<!重)新登录/.test(app.text()), '「新登录」这个说法不再出现（「重新登录」不算）')
  await s.dump('三种方式的工具条')
  const cases = [
    ['device', '登录 Grok · 设备码', { provider: 'grok', method: 'device' }],
    ['oauth', '登录 Grok · OAuth', { provider: 'grok', method: 'oauth' }],
    ['api-key', 'Grok · API key', null],
  ]
  for (const [method, title, start] of cases) {
    s.calls()
    app.events.length = 0
    await app.click(s.add('grok', method))
    s.equal(s.dialog().getAttribute('aria-label'), title, method + '：弹窗标题')
    s.expect(s.dialog().querySelector('.sbh-seg, [data-method], [aria-pressed]') === null, method + '：弹窗里没有切换方式的地方')
    s.equal(s.calls().filter((call) => call.path === 'login/start').map((call) => call.body), start === null ? [] : [start], method + '：按这一种发起（API key 不发起登录）')
    s.equal(app.events.filter((event) => event.type === 'open').length, start === null ? 0 : 1, method + '：' + (start === null ? '填 key 不开标签页' : '同一下点击里开好空白标签页'))
    if (start === null) s.expect(s.dialog().querySelector('input[type=password]') !== null, 'api-key：是填 key 的弹窗')
    if (method === 'oauth') { await app.advance(1500); await s.dump('OAuth-等待贴回代码') }
    await app.press('Escape')
    await s.exit()
    if (start !== null) s.equal(s.last('login/cancel')?.body ?? null, { id: s.host.session().id }, method + '：关掉弹窗就取消这一次')
  }
  // 账号卡上的「重新登录」沿用这个账号原来的方式（不是第一个按钮的那一种，也不弹出选择）。
  s.equal([...s.card('grok-login').querySelectorAll('.sbh-badge')].map((badge) => badge.textContent), ['设备码'], '这个号是用设备码登录的')
  await app.click(s.action('grok-login', 'relogin'))
  s.equal(s.last('login/start').body, { provider: 'grok', method: 'device', accountId: 'grok-login' }, '重新登录沿用它原来的方式')
  s.equal(s.dialog().getAttribute('aria-label'), '重新登录 Grok · 设备码', '重新登录的弹窗标题带上方式')
  await app.press('Escape')
  await s.exit()
})

// ── 23 贴回回调地址：ChatGPT「OAuth 登录」（插件原生的浏览器授权）。授权链接的回调 http://localhost:1455/auth/callback 本机不监听，
//    用户在任何一台电脑的浏览器里同意之后，把浏览器最后停下的地址贴回来；宿主自己核对 state、换令牌（契约 §3「贴回回调地址」） ──────

const DEVICE_SWITCHED_OFF = '这个登录服务端没有开放设备码登录（HTTP 404），请改用「OAuth 登录」'
const EXCHANGE_RETRY = 'ChatGPT 换取令牌失败（HTTP 503）：可以再贴一次同一个地址；仍然不行就取消后重新登录'
const CODE_DEAD = 'ChatGPT 换取令牌失败（HTTP 400，invalid_grant）：授权码已失效或已经用过，请重新发起登录'
const BROWSER_EXPIRED = '登录已过期：10 分钟内没有贴回地址，请重新发起登录'
for (const outcome of ['成功', '拒绝', 'state不对', '授权页拒绝', '换令牌失败', '授权码失效', '取消', '过期']) {
  await scenario('23-login-callback-' + outcome, { inventory: fixtures.full() }, async (s) => {
    const { app, host } = s
    await app.mount()
    await s.openDetail('gpt')
    const accountsBefore = app.$$('[data-account]').length
    const sid = await s.begin('chatgpt', 'codex-browser')
    await app.advance(1500)
    const field = () => app.$('.sbh-modal [data-paste="callback"] input')
    const submit = () => app.need('.sbh-modal [data-paste="callback"] button')
    const alerts = () => app.$$('.sbh-modal [role=alert]').map((line) => line.textContent)
    const phase = () => app.need('[data-login-state]').getAttribute('data-login-state')
    s.equal(app.need('[data-login-state]').textContent, '等待浏览器授权', '在等浏览器授权')
    s.equal(app.need('.sbh-flow-link.sbh-input').value, NATIVE_AUTHORIZE_URL, '授权链接写在弹窗里')
    s.expect(field() !== null, '浏览器授权在等着：有贴回地址的那一行')
    s.equal(app.$$('.sbh-modal [data-paste]').map((row) => row.getAttribute('data-paste')), ['callback'], '只有贴回地址这一行（这种方式不贴代码）')
    s.equal([field().getAttribute('placeholder'), field().getAttribute('type'), field().value, submit().textContent, submit().disabled], ['粘贴浏览器地址栏里的回调地址', 'text', '', '提交地址', true], '输入框说明要贴什么；没填之前不能提交')
    // 不写解释性的句子：弹窗里只有进度、链接、这一行、取消；宿主给的 hint 不画。
    s.equal([...s.dialog().querySelectorAll('.sbh-flow > *')].map((child) => child.className.split(' ')[0] + (child.getAttribute('data-paste') ? '[' + child.getAttribute('data-paste') + ']' : '')),
      ['sbh-head', 'sbh-flow-row', 'sbh-flow-row', 'sbh-flow-row[callback]', 'sbh-flow-actions'], '弹窗里没有多出来的说明文字')
    s.hides(HINTS['codex-browser'], '宿主给的说明句子不画')
    s.calls()

    /** 贴一段东西并提交；返回发给宿主的贴回请求。 */
    const paste = async (value, viaEnter) => {
      await app.type(field(), value)
      s.expect(!submit().disabled, '填了之后可以提交')
      if (viaEnter) await app.press('Enter', field())
      else await app.click(submit())
      return s.calls().filter((call) => call.path === 'login/submit').map((call) => [call.path, call.body])
    }
    /** 宿主拒绝了这一次贴回：原话紧跟在输入框那一行下面，输入框清空、还能再贴，仍在等待。 */
    const refused = (message, what) => {
      s.equal(alerts(), [message], what + '：宿主拒绝的原话')
      s.expect(app.need('.sbh-modal [role=alert]').previousElementSibling === app.need('.sbh-modal [data-paste]'), what + '：原话紧跟在输入框那一行下面')
      s.expect(field() !== null && field().value === '' && !field().disabled, what + '：输入框清空，可以再贴')
      s.equal(phase(), 'pending', what + '：还在等着')
      s.expect(app.$('.sbh-spinner') === null, what + '：有原话摆着时不转圈')
    }
    /** 贴回被收下之后：进度是「正在校验授权码」，转圈，不能再贴。 */
    const verifying = (what) => {
      s.equal([phase(), app.need('[data-login-state]').textContent], ['verifying', '正在校验授权码'], what + '：宿主在换令牌')
      s.expect(field() === null && app.$('.sbh-spinner') !== null, what + '：换令牌期间不能再贴，转圈')
    }
    const succeeded = async (what) => {
      await app.advance(1500)
      s.equal(app.need('.sbh-modal').getAttribute('data-closing'), 'true', what + '：登录成了，弹窗退场')
      await s.exit()
      s.equal(app.need('.sbh-login-notice').textContent, '登录成功', what + '：成功的提示')
      s.equal(app.$$('[data-account]').length, accountsBefore + 1, what + '：新账号出现')
    }

    if (outcome === '成功') {
      s.equal(await paste('  ' + NATIVE_CALLBACK + '  '), [['login/submit', { id: sid, callbackUrl: NATIVE_CALLBACK }]], '贴回地址：去掉首尾空白，原样交给宿主（字段是 callbackUrl，不是 code）')
      noTrace(s, NATIVE_CODE, '贴回地址')
      verifying('贴回地址')
      await s.dump('换令牌中')
      await succeeded('贴回地址')
      s.equal(fixtures.full().providers.find((entry) => entry.id === 'chatgpt').accounts.length + 1, s.host.inventory().providers.find((entry) => entry.id === 'chatgpt').accounts.length, '宿主那边多了一个账号')
      noTrace(s, NATIVE_CODE, '登录成功之后')
    } else if (outcome === '拒绝') {
      // 贴了授权页本身的地址、端口不对的地址：宿主各自拒绝，原话照写；贴对的（回车提交）照常成功。
      s.equal(await paste(NATIVE_AUTHORIZE_URL), [['login/submit', { id: sid, callbackUrl: NATIVE_AUTHORIZE_URL }]], '贴了授权页的地址：照样交给宿主（面板不自己判断）')
      refused(PASTE_MESSAGES['sign-in-page'], '贴了授权页的地址')
      await s.dump('贴了授权页的地址')
      const wrongPort = 'http://localhost:1456/auth/callback?code=' + NATIVE_CODE + '&state=' + NATIVE_STATE
      await paste(wrongPort)
      refused(PASTE_MESSAGES['not-redirect'], '端口不对')
      noTrace(s, NATIVE_CODE, '贴回被拒')
      await app.advance(1500)
      s.equal(alerts(), [PASTE_MESSAGES['not-redirect']], '问过一次状态之后原话还在')
      s.equal(await paste(NATIVE_CALLBACK, true), [['login/submit', { id: sid, callbackUrl: NATIVE_CALLBACK }]], '回车也能提交')
      s.equal(alerts(), [], '提交之后上一次的拒绝不再显示')
      await succeeded('再贴对的')
    } else if (outcome === 'state不对') {
      // 另一次登录的地址（state 对不上）：只拒绝这一次贴回，登录照旧等着；再贴 code#state 的写法照常成功。
      await paste('http://127.0.0.1:1455/auth/callback?code=' + NATIVE_CODE + '&state=SomeOtherLogin-0000')
      refused(PASTE_MESSAGES['wrong-state'], 'state 对不上')
      await s.dump('state对不上')
      s.equal(await paste(NATIVE_CODE + '#' + NATIVE_STATE), [['login/submit', { id: sid, callbackUrl: NATIVE_CODE + '#' + NATIVE_STATE }]], 'code#state 的写法也原样交给宿主')
      verifying('code#state')
      await succeeded('code#state')
      noTrace(s, NATIVE_CODE, 'state 对不上之后')
    } else if (outcome === '授权页拒绝') {
      // 在授权页点了不授权：浏览器停下的地址带着 error；宿主收下这一次（state 对得上），登录随即失败，原话照写。
      await paste('http://localhost:1455/auth/callback?error=access_denied&error_description=denied&state=' + NATIVE_STATE)
      verifying('授权页报了错')
      await app.advance(1500)
      s.equal([phase(), app.need('[data-login-state]').textContent], ['failed', '失败'], '登录失败')
      s.equal(alerts(), ['在授权页选择了不授权'], '宿主的原话')
      s.expect(field() === null && app.$('a.sbh-flow-link') === null && app.$('.sbh-spinner') === null, '结束后链接、输入框收起，不转圈')
      s.equal(app.$$('.sbh-flow-actions button').map((button) => button.textContent), ['关闭'], '只剩「关闭」')
      await s.dump('授权页拒绝')
      await app.click(app.need('.sbh-flow-actions button'))
      await s.exit()
      s.equal(app.$$('[data-account]').length, accountsBefore, '账号没有变')
    } else if (outcome === '换令牌失败') {
      // 换令牌一时失败（5xx、断网）：回到等待，带一句原话，可以再贴同一个地址；再贴就成了。
      host.setExchangeOutcome({ state: 'pending', message: EXCHANGE_RETRY })
      await paste(NATIVE_CALLBACK)
      verifying('贴回地址')
      await app.advance(1500)
      s.equal(phase(), 'pending', '回到等待')
      s.equal(alerts(), [EXCHANGE_RETRY], '换令牌失败：宿主的原话')
      s.expect(field() !== null && field().value === '' && app.$('.sbh-spinner') === null, '可以再贴；有原话摆着时不转圈')
      noTrace(s, NATIVE_CODE, '换令牌失败')
      await s.dump('换令牌失败')
      host.setExchangeOutcome({ state: 'authorized' })
      await paste(NATIVE_CALLBACK)
      s.equal(alerts(), [], '再贴之后上一句原话不再显示')
      verifying('再贴一次')
      await succeeded('再贴一次')
    } else if (outcome === '授权码失效') {
      // 授权码已经用过（贴的是带 state 的地址）：直接失败。
      host.setExchangeOutcome({ state: 'failed', message: CODE_DEAD })
      await paste(NATIVE_CALLBACK)
      await app.advance(1500)
      s.equal(phase(), 'failed', '登录失败')
      s.equal(alerts(), [CODE_DEAD], '宿主的原话')
      s.equal(app.$$('.sbh-flow-actions button').map((button) => button.textContent), ['关闭'], '只剩「关闭」')
      await s.dump('授权码失效')
    } else if (outcome === '取消') {
      // 贴回的请求还在路上就取消：宿主那边取消这次登录；之后回来的回答不再显示任何东西。
      const release = host.hold('POST login/submit')
      await paste(NATIVE_CALLBACK)
      s.expect(field() !== null && field().disabled && submit().disabled, '贴回的请求在路上：输入框和按钮都不能点')
      s.equal(field().value, '', '提交即清空')
      await s.dump('贴回请求在路上')
      s.equal(app.$$('.sbh-flow-actions button').map((button) => button.textContent), ['取消'], '只有「取消」')
      await app.click(app.need('.sbh-flow-actions button'))
      s.equal(s.calls().map((call) => [call.path, call.body]), [['login/cancel', { id: sid }]], '取消的请求')
      release()
      await app.settle()
      await s.exit()
      s.expect(s.dialog() === null && app.$('.fsub-alerts') === null, '取消之后弹窗关掉，页面上没有多出提示')
      s.equal(host.session().state, 'cancelled', '宿主那边这次登录已取消')
      noTrace(s, NATIVE_CODE, '取消之后')
      const asked = s.count('POST', 'login/status')
      await app.advance(6000)
      s.equal(s.count('POST', 'login/status'), asked, '取消之后不再问')
    } else {
      // 10 分钟内没贴回：宿主把这次登录判失败，原话照写；面板一直在等，没有自己的倒计时。
      await app.advance(9 * 60_000)
      s.equal(phase(), 'pending', '9 分钟后还在等（面板没有自己的倒计时）')
      host.step({ state: 'failed', message: BROWSER_EXPIRED })
      await app.advance(1500)
      s.equal([phase(), app.need('[data-login-state]').textContent], ['failed', '失败'], '过期：失败')
      s.equal(alerts(), [BROWSER_EXPIRED], '宿主的原话')
      s.expect(field() === null && app.$('a.sbh-flow-link') === null, '结束后链接和输入框收起')
      await s.dump('过期')
      const asked = s.count('POST', 'login/status')
      await app.advance(6000)
      s.equal(s.count('POST', 'login/status'), asked, '结束之后不再问')
      await app.click(app.need('.sbh-flow-actions button'))
      await s.exit()
      s.equal(s.count('POST', 'login/cancel'), 0, '已经结束的登录不发取消')
    }
  })
}

// 只给了链接、不接受贴回地址的登录（比如授权链接的回调不在本机回环上，或者别家的浏览器方式）：没有贴回地址那一行。
// 宿主对这种登录的贴回一律拒绝（「这次登录不接受贴回地址」），面板给了输入框就是让用户白贴。
await scenario('23-login-callback-不接受', { inventory: fixtures.full() }, async (s) => {
  const { app, host } = s
  host.setFirstStep({ state: 'pending', url: 'https://auth.openai.com/oauth/authorize?response_type=code&redirect_uri=' + encodeURIComponent('https://example.com/cb'), needsCode: false, acceptsCallback: false })
  await app.mount()
  await s.openDetail('gpt')
  await s.begin('chatgpt', 'codex-browser')
  await app.advance(1500)
  s.equal(app.need('[data-login-state]').textContent, '等待浏览器授权', '在等浏览器授权')
  s.equal(app.$$('.sbh-modal [data-paste]').map((row) => row.getAttribute('data-paste')), [], '不接受贴回地址的登录：没有贴回地址那一行')
  s.expect(app.$('.sbh-modal input:not([readonly])') === null, '不接受贴回地址的登录：没有可以填的输入框')
  await s.dump('只有链接')
  // 之后宿主说这次接受了（比如官方进程换了一条带本机回调的链接）：那一行才出来。
  host.step({ acceptsCallback: true, url: FLOWS.browser.url })
  await app.advance(1500)
  s.equal(app.$$('.sbh-modal [data-paste]').map((row) => row.getAttribute('data-paste')), ['callback'], '宿主说接受之后：有贴回地址那一行')
  await app.press('Escape')
  await s.exit()
})

// ── 24 一分钟前的 0%：一律红（owner-decisions 2026-11-26 第二轮：过期 1 分钟的读数也还是准的） ──────

await scenario('24-stale-zero', { inventory: fixtures.staleZero(), storage: preset({ enabled: ['grok'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mount()
  const card = app.need('.p-summary[data-series="grok"]')
  s.equal([...card.children].map((child) => child.textContent), ['Grok1 个账号', '剩余 0%', '本周 · 3 天后重置', fixtures.STATE_REASONS.staleExhausted, '1 分钟前'], '汇总卡：剩余 0%，提醒只写「1 分钟前」')
  s.equal([card.querySelector('.p-summary-value').getAttribute('data-tone'), card.querySelector('.p-summary-sub[data-tone]').getAttribute('data-tone')], ['danger', 'warn'], '汇总卡：0% 是红的；读数多旧还是警示色')
  await app.click(app.$$('.p-choice')[6])
  const row = app.need('.p-hero .p-window')
  s.equal([...row.querySelectorAll('span')].map((span) => span.textContent + ':' + (span.getAttribute('data-tone') ?? '')), ['本周:', '剩余 0%:danger', '3 天后重置:'], '大卡：0% 是红的')
  s.equal(row.querySelector('.p-track i').getAttribute('data-tone') + ' ' + row.querySelector('.p-track i').style.width, 'danger 1%', '大卡：红色的一小截')
  s.equal([...app.$$('.p-hero .fsub-flags > *')].map((flag) => flag.textContent + ':' + flag.getAttribute('data-tone')), ['1 分钟前:warn'], '大卡的提醒：只写「1 分钟前」')
  await s.dump('主页-Grok')
  await s.openDetail('grok')
  const groups = () => app.$$('.sbh-group').map((group) => group.className + ' | ' + group.querySelector('.sbh-bar').className + ' | ' + group.querySelector('.sbh-bar i').style.width)
  s.equal(groups(), ['sbh-group danger | sbh-bar danger | 1%', 'sbh-group danger | sbh-bar danger | 1%'], '详情页：总额度和账号卡里的 0% 都是红的')
  s.equal([...s.card('grok-old').querySelectorAll('.sbh-badge')].map((badge) => badge.className + ':' + badge.textContent), ['sbh-badge warn:1 分钟前'], '账号卡：读数多旧的徽章只写「1 分钟前」')
  await s.dump('详情')
  await app.press('Escape')
  await app.unmountPanel()
  await tapPet(app, 'grok')
  await app.hover(mascot(app, 'grok').bubble)
  await app.click(bubbleOf(app, 'grok').summary)
  await app.advance(450)
  s.equal(bubbleOf(app, 'grok').rows, [['Grok', '1 分钟前', '本周 0%']], '气泡的账号行')
  s.equal(bubbleOf(app, 'grok').windows('grok-old'), [{ text: ['本周', '剩余 0%', '3 天后重置'], tone: 'danger', fill: '1%' }], '气泡里展开的那一条：红的')
  s.equal(bubbleOf(app, 'grok').summary.querySelector('.sbh-group').className, 'sbh-group danger', '气泡上半的汇总：红的')
  await s.dump('气泡')
})

// 有效期不到一分钟的读数（ChatGPT 用量高时就是这样）过期了：提醒至少写「1 分钟前」，不写「刚刚」。
await scenario('24-stale-under-a-minute', {
  inventory: (() => { const inventory = fixtures.staleZero(); inventory.providers.find((entry) => entry.id === 'grok').accounts[0].ageMs = 58_924; return inventory })(),
  storage: preset({ enabled: ['grok'], pos: {} }),
}, async (s) => {
  const { app } = s
  await app.mount()
  const card = app.need('.p-summary[data-series="grok"]')
  s.equal(card.querySelector('.p-summary-sub[data-tone=warn]').textContent, '1 分钟前', '汇总卡：58.9 秒前的旧读数写「1 分钟前」')
  await s.dump('主页')
  await s.openDetail('grok')
  s.equal([...s.card('grok-old').querySelectorAll('.sbh-badge')].map((badge) => badge.textContent), ['1 分钟前'], '账号卡：「1 分钟前」')
  await s.dump('详情')
  await app.press('Escape')
  await app.unmountPanel()
  await tapPet(app, 'grok')
  s.equal(bubbleOf(app, 'grok').rows, [['Grok', '1 分钟前', '本周 0%']], '气泡的账号行：「1 分钟前」')
  await s.dump('气泡')
})

// ── 25 DeepSeek 的余额（负数照实）、还没读过的 key、Kimi 新套餐的月度窗口 ─────────────

await scenario('25-deepseek-negative', { inventory: fixtures.deepseekKey('negative'), storage: preset({ enabled: ['whale'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mount()
  // 主页：余额是宿主的汇总；人民币是负数，照实写。
  s.equal([...app.need('.p-hero').querySelectorAll('.p-money > div')].map((entry) => entry.textContent), ['USD3.41', 'CNY-0.04'], '大卡的余额：负数照实')
  s.equal([...app.need('.p-summary[data-series="whale"]').children].map((child) => child.textContent), ['DeepSeek1 API + 2 OpenCode', '3.41 USD', '-0.04 CNY', 'OpenCode · 本周剩余 35%'], 'DeepSeek 汇总卡')
  await s.dump('主页')
  await s.openDetail('whale')
  s.equal([...s.card('ds-key').querySelectorAll('.p-money > div')].map((row) => [...row.children].map((child) => child.textContent)),
    [['USD', '3.41', '充值 $3.41 · 赠金 $0.00'], ['CNY', '-0.04', '充值 -¥0.04 · 赠金 ¥0.00']], '账号卡的余额：总数，右边是充值 · 赠金（照原型的 DeepSeek 余额卡）；人民币是负数')
  s.equal(s.toolbar('deepseek'), [], 'DeepSeek 的 key 位置占了：没有加账号的按钮')
  s.equal(s.action('ds-key', 'set-key').textContent, '更换 key', '卡上是「更换 key」')
  await s.dump('详情')
  await app.press('Escape')
  await app.unmountPanel()
  await tapPet(app, 'whale')
  s.equal([...bubbleOf(app, 'whale').summary.querySelectorAll('.sbh-money')].map((money) => money.className + ':' + money.textContent), ['sbh-money:USD$3.41', 'sbh-money muted:CNY-¥0.04'], '气泡：负数照实写（负号在符号前），不是正数就变淡')
  await s.dump('气泡')
})

await scenario('25-deepseek-negative-english', { inventory: fixtures.deepseekKey('negative'), locale: 'en' }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('whale')
  s.equal([...s.card('ds-key').querySelectorAll('.fsub-split')].map((split) => split.textContent), ['Top-up $3.41 · Granted $0.00', 'Top-up -¥0.04 · Granted ¥0.00'], '英文的充值 · 赠金')
  s.equal(s.toolbar('deepseek'), [], '英文：没有加账号的按钮')
  s.equal(s.action('ds-key', 'set-key').textContent, 'Replace key', '英文：卡上是「Replace key」')
  await s.dump('detail')
})

// 还没读过的 key（no-reading）：宿主读盘点时在后台读，面板过三秒再取一次，余额就出来了，不用等一分钟。
await scenario('25-no-reading-followed', { inventory: fixtures.deepseekKey('pending') }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('whale')
  s.equal(s.card('ds-key').querySelector('.fsub-reason')?.textContent ?? null, fixtures.KEY_REASONS.noReading, '还没读过：宿主的原话')
  s.expect(s.card('ds-key').querySelector('.p-money') === null, '还没读过：不画数字')
  await s.dump('还没读过')
  const readKey = fixtures.full().providers.find((entry) => entry.id === 'deepseek').accounts[0]
  host.edit((inventory) => {
    const deepseek = inventory.providers.find((entry) => entry.id === 'deepseek')
    deepseek.accounts = deepseek.accounts.map((entry) => (entry.accountId === 'ds-key' ? readKey : entry))
    return { ...inventory, providers: inventory.providers.map((entry) => (entry.id === 'deepseek' ? fixtures.recompute(entry) : entry)) }
  })
  const before = s.count('GET', 'inventory')
  await app.advance(3000)
  s.equal(s.count('GET', 'inventory') - before, 1, '三秒后再取一次盘点')
  s.equal([...s.card('ds-key').querySelectorAll('.p-money > div')].map((row) => row.firstElementChild.textContent + row.children[1].textContent), ['USD24.80', 'CNY8.50'], '读到了：余额出来了')
  await app.advance(20_000)
  s.equal(s.count('GET', 'inventory') - before, 1, '读到之后不再跟进')
  await s.dump('读到了')
})

// Kimi 新套餐：没有周额度，只有 5 小时与两个月度窗口（月度总额度、code 的月度额度）。周窗口不画，不是 0%。
await scenario('25-kimi-new-plan', { inventory: fixtures.kimiNewPlan(), storage: preset({ enabled: ['kimi'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mount()
  await app.click(app.$$('.p-choice')[1])
  const rows = app.$$('.p-hero .p-window').map((row) => [...row.querySelectorAll('span')].map((span) => span.textContent))
  s.equal(rows, [['5 小时', '剩余 84%', '2 小时后重置'], ['本月', '剩余 70%', '12 天后重置'], ['code · 本月', '剩余 90%', '12 天后重置']], 'Kimi 大卡：5 小时、本月、code · 本月，各占一行')
  s.expect(!app.need('.p-hero').textContent.includes('本周'), 'Kimi 大卡：没有周窗口')
  s.equal([...app.need('.p-summary[data-series="kimi"]').children].map((child) => child.textContent), ['Kimi1 个账号', '剩余 70%', '本月 · 12 天后重置'], 'Kimi 汇总卡：最紧的是月度总额度')
  await s.dump('主页')
  await s.openDetail('kimi')
  s.equal([...s.card('kimi-key').querySelectorAll('.label')].map((label) => label.textContent), ['5h 窗口', '月窗口', 'code · 月窗口'], 'Kimi 账号卡的窗口名')
  s.equal([s.toolbar('kimi'), s.action('kimi-key', 'set-key').textContent], [[['api-key', '添加 API key', true]], '更换 key'], 'Kimi 有 key 时：工具条上还能「添加 API key」，卡上是「更换 key」')
  s.hides('周窗口', '详情页没有周窗口')
  await s.dump('详情')
  await app.press('Escape')
  await app.unmountPanel()
  await tapPet(app, 'kimi')
  await app.hover(mascot(app, 'kimi').bubble)
  s.equal(bubbleOf(app, 'kimi').rows[0], ['Kimi', '当前', '5h 84% · 本月 70%'], '气泡里这一行：唯一的那把 key 是当前；5 小时与本月')
  await s.dump('气泡')
})

// ── 26 提醒的英文：读数旧了只写多久之前，「重新登录」红字 ─────────────────

await scenario('26-reminders-english', { inventory: fixtures.edge(), locale: 'en' }, async (s) => {
  const { app } = s
  await app.mount()
  const lines = [...app.need('.p-summary[data-series="xiaoke"]').querySelectorAll('.p-summary-sub[data-tone]')].map((line) => line.textContent + ':' + line.getAttribute('data-tone'))
  s.equal(lines, ['1 d ago:warn', 'Expired · Sign in again:danger'], '英文：「1 d ago」，「Expired · Sign in again」红字')
  await s.openDetail('xiaoke')
  s.equal([...s.card('cl-expired').querySelectorAll('.sbh-badge')].map((badge) => badge.textContent), ['pro', 'OAuth', 'Sign in again', '1 d ago'], '英文的徽章')
  await s.dump('detail')
})

// ── 27 ChatGPT「设备码登录」（插件原生）：链接 + 码，宿主自己轮询；成功 / 服务端没开放 / 在验证页拒绝 / 过期 ──────

const DEVICE_DENIED = '已在验证页拒绝了这次登录'
// 只说发生了什么（providers/chatgpt/codex-oauth.js）：不猜是不是账号没开设备码登录（主人 2026-11-27 定）。
const DEVICE_EXPIRED = '设备码已过期：15 分钟内没有完成授权'
for (const outcome of ['成功', '未开放', '拒绝', '过期']) {
  await scenario('27-chatgpt-device-' + outcome, { inventory: fixtures.full() }, async (s) => {
    const { app, host } = s
    // 服务端没开放设备码登录：宿主还没拿到码就失败了（第一次问状态就是 failed，没有链接）。
    if (outcome === '未开放') host.setFirstStep({ state: 'failed', message: DEVICE_SWITCHED_OFF })
    await app.mount()
    await s.openDetail('gpt')
    const accountsBefore = app.$$('[data-account]').length
    app.events.length = 0
    await s.begin('chatgpt', 'codex-device')
    s.equal(s.last('login/start').body, { provider: 'chatgpt', method: 'codex-device' }, '按设备码发起')
    s.equal(s.dialog().getAttribute('aria-label'), '登录 ChatGPT · 设备码', '弹窗标题')
    const tab = app.tabs.at(-1)
    await app.advance(1500)
    const alerts = () => app.$$('.sbh-modal [role=alert]').map((line) => line.textContent)
    const phase = () => [app.need('[data-login-state]').getAttribute('data-login-state'), app.need('[data-login-state]').textContent]
    const closeAndCheck = async () => {
      s.equal(app.$$('.sbh-flow-actions button').map((button) => button.textContent), ['关闭'], '结束后只剩「关闭」')
      const asked = s.count('POST', 'login/status')
      await app.advance(6000)
      s.equal(s.count('POST', 'login/status'), asked, '结束之后不再问')
      await app.click(app.need('.sbh-flow-actions button'))
      await s.exit()
      s.equal(s.count('POST', 'login/cancel'), 0, '已经结束的登录不发取消')
      s.equal(app.$$('[data-account]').length, accountsBefore, '账号没有变')
    }
    if (outcome === '未开放') {
      s.equal(phase(), ['failed', '失败'], '服务端没开放：失败')
      s.equal(alerts(), [DEVICE_SWITCHED_OFF], '宿主的原话')
      s.expect(app.$('.sbh-flow-link') === null && app.$('.sbh-flow-code') === null, '没有链接、没有码')
      s.equal([tab.navigations, tab.closed], [[], true], '预先开的空白页没用上：关掉')
      await s.dump('服务端没开放')
      await closeAndCheck()
      return
    }
    // 链接和码到了：标签页导过去，弹窗里写链接和码；没有输入框，不画宿主给的说明句子。
    s.equal(tab.navigations, ['https://auth.openai.com/codex/device'], '链接到了：预先开好的标签页被导过去')
    s.equal([phase()[1], app.need('.sbh-flow-code').textContent], ['等待设备码确认', '7K2P-QX9MW'], '等待设备码确认，码写在弹窗里')
    s.equal([...s.dialog().querySelectorAll('.sbh-flow > *')].map((child) => child.className.split(' ')[0]), ['sbh-head', 'sbh-flow-row', 'sbh-flow-row', 'sbh-flow-row', 'sbh-flow-actions'], '弹窗里只有进度、链接、码、取消')
    s.expect(app.$('.sbh-modal input:not([readonly])') === null, '设备码不用贴回：没有输入框')
    s.hides(HINTS['codex-device'], '宿主给的说明句子不画')
    await s.dump('等待设备码确认')
    if (outcome === '成功') {
      host.step({ state: 'verifying' })
      await app.advance(1500)
      s.equal(phase(), ['verifying', '正在校验授权码'], '用户同意了：宿主在换令牌')
      s.expect(app.$('.sbh-spinner') !== null && alerts().length === 0, '换令牌期间转圈')
      await s.dump('换令牌中')
      host.step({ state: 'authorized' })
      await app.advance(1500)
      await s.exit()
      s.equal(app.need('.sbh-login-notice').textContent, '登录成功', '成功的提示')
      s.equal(app.$$('[data-account]').length, accountsBefore + 1, '新账号出现')
      const added = host.inventory().providers.find((entry) => entry.id === 'chatgpt').accounts.at(-1)
      s.equal([added.auth, added.pool], ['codex-device', 'codex'], '新账号进 codex 池')
      s.equal([...s.card(added.accountId).querySelectorAll('.sbh-badge')].map((badge) => badge.textContent), ['设备码'], '新账号标出它是设备码登录的')
      await s.dump('登录成功')
      return
    }
    const message = outcome === '拒绝' ? DEVICE_DENIED : DEVICE_EXPIRED
    host.step({ state: 'failed', message })
    await app.advance(1500)
    s.equal(phase(), ['failed', '失败'], outcome + '：失败')
    s.equal(alerts(), [message], outcome + '：宿主的原话（整句照写）')
    s.expect(app.$('.sbh-flow-code') === null && app.$('a.sbh-flow-link') === null && app.$('.sbh-spinner') === null, '结束后码和链接收起，不转圈')
    await s.dump(outcome)
    await closeAndCheck()
  })
}

// ── 28 ChatGPT 的账号池：账号都在某个池里；「设为当前」按池算；两个池里都有账号时按池分组 ──────

const gptCard = (s, id) => [...s.card(id).querySelectorAll('.sbh-badge')].map((badge) => badge.textContent)
const currents = (app) => app.$$('.sbh-badge.active').map((badge) => badge.closest('[data-account]').getAttribute('data-account'))
await scenario('28-chatgpt-codex', { inventory: fixtures.chatgptPools('codex'), storage: preset({ enabled: ['gpt'], pos: {} }) }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('gpt')
  s.equal(app.$$('[data-account]').map((card) => card.getAttribute('data-account')), ['gpt-native', 'gpt-native-2'], '只有一个池（自动换号的）里有账号：不分组，照盘点的顺序')
  s.equal(app.$$('.fsub-pool-head').length, 0, '没有池的小标题（页面和没有池时一样）')
  s.equal(gptCard(s, 'gpt-native'), ['当前', 'plus', 'OAuth'], '原生账号：当前、套餐、登录方式')
  s.equal(gptCard(s, 'gpt-native-2'), ['pro', '设备码'], '另一个原生账号')
  s.equal(s.card('gpt-native').querySelector('.sbh-email').textContent, 'native@example.com', '邮箱写在右边')
  s.expect(!app.$$('.sbh-badge').some((badge) => badge.textContent === '只读' || badge.textContent === '系统登录'), '没有「只读」，ChatGPT 也没有「系统登录」（不再看 ~/.codex）')
  s.equal(currents(app), ['gpt-native'], '只有 codex 池的当前带「当前」')
  s.equal(s.toolbar('chatgpt'), [['codex-browser', 'OAuth 登录', true], ['codex-device', '设备码登录', false]], '工具条：常规登录两种')
  await s.dump('原生账号')

  // 设为当前：只换掉同一个池里的当前。
  s.calls()
  await app.click(s.action('gpt-native-2', 'pin'))
  s.equal(s.calls().map((call) => [call.path, call.body]), [['accounts/pin', { accountId: 'gpt-native-2', provider: 'chatgpt' }]], '设为当前的请求')
  s.equal(currents(app), ['gpt-native-2'], '「当前」换到了 Device')
  s.equal(host.inventory().providers.find((entry) => entry.id === 'chatgpt').pools.map((pool) => pool.id + ':' + pool.current), ['codex:gpt-native-2'], '宿主那边 codex 池的当前')
  await s.dump('设为当前之后')

  // 重新登录沿用账号原来的方式（OAuth 贴回），标题里写出来；登进来以后还是这一行。
  await app.click(s.action('gpt-native', 'relogin'))
  s.equal(s.last('login/start').body, { provider: 'chatgpt', method: 'codex-browser', accountId: 'gpt-native' }, '重新登录：带上它原来的 OAuth')
  s.equal(s.dialog().getAttribute('aria-label'), '重新登录 Native · OAuth', '标题写出是哪一种')
  await app.advance(1500)
  await app.type(app.need('.sbh-modal [data-paste="callback"] input'), NATIVE_CALLBACK)
  await app.click(app.need('.sbh-modal [data-paste="callback"] button'))
  await app.advance(1500)
  await s.exit()
  s.equal(app.$$('[data-account]').map((card) => card.getAttribute('data-account')), ['gpt-native', 'gpt-native-2'], '还是这两行')
  noTrace(s, NATIVE_CODE, '重新登录之后')
  await s.dump('重新登录之后')

  // 移除原生账号：远端没有确认注销时账号照样移除了，宿主的原话写在页面上（普通字色，不是红字）。
  host.setRevoke({ ok: false, message: fixtures.REVOKE_UNCONFIRMED })
  await app.click(s.action('gpt-native', 'remove'))
  await app.click(s.action('gpt-native', 'remove'))
  s.expect(app.$('[data-account="gpt-native"]') === null, '账号移除了')
  s.equal(app.$$('.fsub-note').map((line) => line.textContent), [fixtures.REVOKE_UNCONFIRMED], '远端没有确认注销：宿主的原话')
  s.expect(!app.$$('.sbh-err').some((line) => line.textContent.includes(fixtures.REVOKE_UNCONFIRMED)), '不当成失败（不写成红字）')
  s.equal(app.need('.fsub-note').parentElement.getAttribute('role'), 'status', '这句提示是 status，不是 alert')
  await s.dump('远端没有确认注销')
  // 远端确认了：什么也不多写。
  host.setRevoke({ ok: true })
  await app.click(s.action('gpt-native-2', 'remove'))
  await app.click(s.action('gpt-native-2', 'remove'))
  s.expect(app.$('[data-account="gpt-native-2"]') === null, '第二个也移除了')
  s.equal(app.$$('.fsub-note').length, 1, '远端确认注销：不多写')
  // 回到主页：提示还在（离开详情页不丢）。
  await app.press('Escape')
  s.equal(app.$$('.fsub-note').map((line) => line.textContent), [fixtures.REVOKE_UNCONFIRMED], '回到主页：提示还在')
  await s.dump('回到主页')
})

await scenario('28-chatgpt-two-pools', { inventory: fixtures.chatgptPools('twoPools'), storage: preset({ enabled: ['gpt'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('gpt')
  const layout = () => app.$$('.p-detail-content > *').filter((node) => node.classList.contains('fsub-pool-head') || node.hasAttribute('data-account'))
    .map((node) => (node.classList.contains('fsub-pool-head') ? '# ' + [...node.children].map((child) => child.textContent).join(' | ') : node.getAttribute('data-account')))
  s.equal(layout(), ['# ChatGPT（常规登录）', 'gpt-native', 'gpt-native-2', '# ChatGPT（SIWC） | 实验性 | 不自动换号', 'gpt-siwc', 'gpt-siwc-2', 'gpt-siwc-off'], '两个池里都有账号：按池分组')
  s.equal(app.$$('.fsub-pool-head .sbh-badge').map((badge) => badge.className), ['sbh-badge', 'sbh-badge'], '池的徽章是安静的')
  s.equal(currents(app), ['gpt-native', 'gpt-siwc'], '每个池各有自己的当前')
  s.equal([...s.card('gpt-siwc-off').querySelectorAll('[data-action]')].map((button) => button.getAttribute('data-action')), ['enable', 'rename', 'relogin', 'remove'], '不自动换号的池里停用的号：没有「设为当前」')
  await s.dump('两个池')
  s.calls()
  await app.click(s.action('gpt-siwc-2', 'pin'))
  s.equal(s.calls().map((call) => [call.path, call.body]), [['accounts/pin', { accountId: 'gpt-siwc-2', provider: 'chatgpt' }]], 'SIWC 池设为当前的请求')
  s.equal(currents(app), ['gpt-native', 'gpt-siwc-2'], 'SIWC 池的当前换了，常规登录池的当前不动')
  await s.dump('SIWC 池设为当前之后')
  await app.press('Escape')
  await app.unmountPanel()
  await tapPet(app, 'gpt')
  await app.hover(mascot(app, 'gpt').bubble)
  s.equal(bubbleOf(app, 'gpt').rows.filter((row) => row.includes('当前')).map((row) => row[0]), ['Native', 'SIWC 2'], '气泡里「当前」同样按池算')
  await s.dump('气泡')
})

await scenario('28-chatgpt-two-pools-english', { inventory: fixtures.chatgptPools('twoPools'), locale: 'en' }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('gpt')
  s.equal(app.$$('.fsub-pool-head').map((head) => [...head.children].map((child) => child.textContent)), [['ChatGPT（常规登录）'], ['ChatGPT（SIWC）', 'Experimental', 'No auto-switching']], '英文：池名照宿主给的，徽章是英文')
  s.equal(gptCard(s, 'gpt-native'), ['Current', 'plus', 'OAuth'], '英文：当前')
  await s.dump('detail')
})

// 只有不自动换号的池里有账号：也按池分组，带上「不自动换号」（哪怕它是唯一有账号的池）。
await scenario('28-chatgpt-siwc-only', { inventory: fixtures.chatgptPools('siwcOnly'), storage: preset({ enabled: ['gpt'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('gpt')
  const layout = app.$$('.p-detail-content > *').filter((node) => node.classList.contains('fsub-pool-head') || node.hasAttribute('data-account'))
    .map((node) => (node.classList.contains('fsub-pool-head') ? '# ' + [...node.children].map((child) => child.textContent).join(' | ') : node.getAttribute('data-account')))
  s.equal(layout, ['# ChatGPT（SIWC） | 实验性 | 不自动换号', 'gpt-siwc', 'gpt-siwc-2', 'gpt-siwc-off'], '唯一有账号的池不自动换号：照样有小标题与徽章')
  s.equal(currents(app), ['gpt-siwc'], 'SIWC 池的当前')
  await s.dump('只有 SIWC 池')
})

// 宿主不该给的样子：有池的一家里有一个账号不在任何列出的池里（chatgpt 的账号都在某个池里，契约 §1）。面板不分组、
// 照盘点的顺序把每个账号都画出来（一个也不藏），不给它加任何说法（「只读」那一套已经没有了）；「当前」照池算。
await scenario('28-chatgpt-unpooled', { inventory: fixtures.chatgptPools('unpooled'), storage: preset({ enabled: ['gpt'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('gpt')
  s.equal(app.$$('[data-account]').map((card) => card.getAttribute('data-account')), ['gpt-siwc', 'gpt-unpooled', 'gpt-native', 'gpt-siwc-2', 'gpt-native-2', 'gpt-siwc-off'], '不分组，照盘点的顺序，一个不少')
  s.equal(app.$$('.fsub-pool-head').length, 0, '没有池的小标题')
  s.equal(gptCard(s, 'gpt-unpooled'), ['plus'], '不在池里的那个：只有套餐，没有「只读」')
  s.equal(currents(app), ['gpt-siwc', 'gpt-native'], '「当前」照池算')
  await s.dump('有账号不在池里')
})

// 置顶着却停用了的号：停用的号设为当前也不算当前号（池的 current 是 null），它不带「当前」；动作照盘点（取消当前、启用）。
await scenario('28-chatgpt-stale-pin', { inventory: fixtures.chatgptPools('stalePin'), storage: preset({ enabled: ['gpt'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('gpt')
  s.equal(currents(app), [], '池里没有当前')
  s.equal(gptCard(s, 'gpt-native'), ['plus', 'OAuth', '已停用'], '置顶着却停用的号：不带「当前」')
  s.equal([...s.card('gpt-native').querySelectorAll('[data-action]')].map((button) => button.getAttribute('data-action')), ['enable', 'unpin', 'rename', 'relogin', 'remove'], '动作照盘点：启用、取消当前')
  await s.dump('置顶却停用')
  await app.press('Escape')
  await app.unmountPanel()
  await tapPet(app, 'gpt')
  s.equal(bubbleOf(app, 'gpt').rows.filter((row) => row.includes('当前')).length, 0, '气泡里也不带「当前」')
  await s.dump('气泡')
})

// ── 29 Kimi 的 key 号池（契约 §1 Pool、§2「设为当前」）：几把 key、一个池、一个当前 ────────────────

const kimiCards = (app) => app.$$('[data-account]').map((card) => [card.getAttribute('data-account'), card.querySelector('.sbh-name').textContent])
/** 「最近切号」的各行：[时刻, 从 → 到, 原因]，从上往下。 */
const switchRows = (app) => app.$$('.fsub-switch-log .fsub-switch-row').map((row) => [...row.children].map((cell) => cell.textContent))
/** 某一家的「主动换号」：[名字, aria-checked（没有开关是 null）, 那句话]；没画是 null。 */
const rotationOf = (app, providerId) => {
  const section = app.$('.fsub-rotation[data-provider="' + providerId + '"]')
  if (section === null) return null
  const control = section.querySelector('[role=switch]')
  return [section.querySelector('.fsub-rotation-label').textContent, control === null ? null : control.getAttribute('aria-checked'), section.querySelector('.fsub-rotation-note').textContent]
}
const KIMI_NOTE = '额度用尽时，把当前 key 换成下一把；别的失败都不换。'
const REQUEST_NOTE = '开着时：额度用尽，这一次请求换这家的另一个账号重发。开关开着关着都一样：额度用尽或登录失效、还在冷却的号，之后的请求跳过它，用这家别的号。'
const POOL_NOTE = '开着时：额度用尽，这一次请求换同一个池里的另一个账号重发。开关开着关着都一样：额度用尽或登录失效、还在冷却的号，之后的请求跳过它，用同一个池里别的号。'

await scenario('29-kimi-pool', { inventory: fixtures.kimiPool(), switches: fixtures.kimiSwitches(), storage: preset({ enabled: ['kimi'], pos: {} }) }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(kimiCards(app), [['kimi-a', 'KIMI_CODING_API_KEY'], ['kimi-b', 'Kimi 2'], ['kimi-c', 'Kimi 3']], '三把 key 各一张卡，名字照账号的 label')
  s.equal(app.$$('.fsub-pool-head').length, 0, '只有一个池、它会自动换号：不分组，没有池的小标题')
  s.equal(currents(app), ['kimi-a'], '「当前」只在池的 current 那一张上')
  s.shows(fixtures.KIMI_POOL_REJECTED, '被拒的 key：宿主的原话')
  s.equal(s.action('kimi-c', 'set-key').textContent, '更换 key', '被拒的 key：卡上是「更换 key」')
  s.expect(app.$('[data-account="kimi-b"] [data-action="clear-cooldown"]') !== null, '冷却中的那一把：有「清除冷却」')
  s.equal(s.toolbar('kimi'), [['api-key', '添加 API key', true]], '还能再加 key')
  s.hides('KIMI_CODING_API_KEY_2', '不出现账号记录里没有的引用名')
  // 账号下面：「主动换号」（没设过就是关）和「最近切号」（新的在上；删掉了的 key 写「已移除」，之前没有当前号写「无」）。
  s.equal(rotationOf(app, 'kimi'), ['主动换号', 'false', KIMI_NOTE], '「主动换号」：关着，旁边一句话说它做什么')
  s.equal(switchRows(app), [
    ['11-24 21:03', '已移除 → KIMI_CODING_API_KEY', '手动'],
    ['11-23 23:03', 'KIMI_CODING_API_KEY → 已移除', '手动'],
    ['11-22 23:03', '无 → KIMI_CODING_API_KEY', '唯一的 key'],
    ['11-20 23:03', '无 → KIMI_CODING_API_KEY', '手动'],
  ], '「最近切号」：时刻、从哪把到哪把、原因，新的在上')
  await s.dump('三把 key')

  // 对第二把点「设为当前」：只换掉这个池的当前；「最近切号」随后重读，最上面多一条「手动」。
  s.calls()
  await app.click(s.action('kimi-b', 'pin'))
  s.equal(s.calls().map((call) => [call.path, call.body]), [['accounts/pin', { accountId: 'kimi-b', provider: 'kimi' }], ['switches', undefined]], '设为当前的请求，之后重读切号记录')
  s.equal(currents(app), ['kimi-b'], '「当前」换到了第二把')
  s.equal(host.inventory().providers.find((entry) => entry.id === 'kimi').pools.map((pool) => pool.id + ':' + pool.current), ['key:kimi-b'], '宿主那边 key 池的当前')
  s.equal(switchRows(app)[0], ['11-25 23:03', 'KIMI_CODING_API_KEY → Kimi 2', '手动'], '「最近切号」最上面是刚才那一次')
  await s.dump('设为当前之后')

  // 再加一把 key：发 credentials/set { provider: 'kimi', value }；新的一把叫「Kimi 4」，不是当前，也不记切号。
  await s.begin('kimi', 'api-key')
  await app.type(app.need('.sbh-modal input'), KEY)
  s.calls()
  await app.click(app.need('.sbh-modal .sbh-flow-row button'))
  await app.settle()
  await s.exit()
  s.equal(s.calls().filter((call) => call.path === 'credentials/set').map((call) => call.body), [{ provider: 'kimi', value: KEY }], '加 key 的请求')
  noTrace(s, KEY, '加 key 之后')
  s.equal(kimiCards(app).at(-1), ['key-kimi-4', 'Kimi 4'], '新加的一把：名字是「Kimi 4」')
  s.equal(currents(app), ['kimi-b'], '新加的不是当前')
  s.equal(switchRows(app).length, 5, '加第二把以后的 key 不记切号')
  await s.dump('加了第四把')
})

await scenario('29-kimi-pool-english', { inventory: fixtures.kimiPool(), switches: fixtures.kimiSwitches(), locale: 'en', storage: preset({ enabled: ['kimi'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(kimiCards(app).map(([id]) => id), ['kimi-a', 'kimi-b', 'kimi-c'], '英文：三张卡')
  s.equal(app.$$('.fsub-pool-head').length, 0, '英文：不分组')
  s.equal(currents(app), ['kimi-a'], '英文：「当前」只在池的 current 上')
  s.equal(s.toolbar('kimi'), [['api-key', 'Add API key', true]], '英文：还能再加 key')
  s.equal(s.action('kimi-c', 'set-key').textContent, 'Replace key', '英文：被拒的 key 卡上是「Replace key」')
  s.equal(rotationOf(app, 'kimi'), ['Auto-switch', 'false', 'When the quota runs out, make the next key current. Nothing else switches keys.'], '英文：「主动换号」')
  s.equal(app.need('.fsub-rotation [role=switch]').getAttribute('aria-label'), 'Auto-switch for Kimi', '英文：开关的名字')
  s.equal(app.need('.fsub-switch-log h2').textContent, 'Recent switches', '英文：「最近切号」的标题')
  s.equal(switchRows(app).map(([, move, reason]) => [move, reason]), [
    ['Removed → KIMI_CODING_API_KEY', 'Manual'], ['KIMI_CODING_API_KEY → Removed', 'Manual'], ['None → KIMI_CODING_API_KEY', 'Only key'], ['None → KIMI_CODING_API_KEY', 'Manual'],
  ], '英文：「最近切号」的各行')
  await s.dump('三把 key')
})

// key 池只用当前 key：停用的 key 没有「设为当前」（契约 §2；设了也不算当前，forge-kimi 随之每个请求都失败），启用之后又有。
await scenario('29-kimi-pool-disabled', { inventory: fixtures.kimiPool(), switches: fixtures.kimiSwitches(), storage: preset({ enabled: ['kimi'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('kimi')
  await app.click(s.action('kimi-b', 'disable'))
  s.expect(app.$('[data-account="kimi-b"] [data-action="pin"]') === null, '停用的 key：没有「设为当前」')
  s.expect(app.$('[data-account="kimi-b"] [data-action="enable"]') !== null, '停用的 key：有「启用」')
  s.equal(currents(app), ['kimi-a'], '当前 key 不变')
  await s.dump('停用了第二把')
  await app.click(s.action('kimi-b', 'enable'))
  s.expect(app.$('[data-account="kimi-b"] [data-action="pin"]') !== null, '启用之后：又有「设为当前」')
  await s.dump('又启用')
})

// key 池没有当前 key（契约 §1）：forge-kimi 每个请求都失败。刚发现两把 key、取消了当前、停用了当前的那一把，都会这样；
// Kimi 页在账号卡上面写一句红字，主页的 Kimi 卡多一条红字提醒，不画成平常的可用。设了当前就收起。
const NO_CURRENT_NOTE = '没有当前 key：forge-kimi 的请求都会失败，选一把点「设为当前」'
const routeNoteTexts = (app) => app.$$('.fsub-route-notes .fsub-route-note').map((line) => line.textContent)
const kimiHomeDanger = (app) => app.$$('.p-summary[data-series="kimi"] .p-summary-sub[data-tone=danger]').map((line) => line.textContent)

await scenario('29-kimi-no-current', { inventory: fixtures.kimiPool('noCurrent'), switches: [], storage: preset({ enabled: ['kimi'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mount()
  s.equal(kimiHomeDanger(app), ['没有当前 key'], '主页的 Kimi 卡：红字「没有当前 key」')
  await s.dump('主页')
  await s.openDetail('kimi')
  s.equal(currents(app), [], '谁都不是当前')
  s.equal(routeNoteTexts(app), [NO_CURRENT_NOTE], '两把 key、没有当前：账号卡上面一句红字')
  await s.dump('两把 key、没有当前')
  await app.click(s.action('kimi-a', 'pin'))
  s.equal(currents(app), ['kimi-a'], '设了当前')
  s.equal(routeNoteTexts(app), [], '设了当前：那句收起')
  await s.dump('设了当前')
  // 取消当前：又没有当前 key
  await app.click(s.action('kimi-a', 'unpin'))
  s.equal(routeNoteTexts(app), [NO_CURRENT_NOTE], '取消当前之后：那句又出来')
  await s.dump('取消当前之后')
  // 停用当前的那一把：停用的 key 不算当前（池的 current 是 null）
  await app.click(s.action('kimi-a', 'pin'))
  await app.click(s.action('kimi-a', 'disable'))
  s.equal(currents(app), [], '停用了当前的那一把：没有当前')
  s.equal(routeNoteTexts(app), [NO_CURRENT_NOTE], '停用了当前的那一把：那句出来')
  await s.dump('停用了当前的那一把')
  // 两把都停用：没有能设为当前的 key，不写这句（路由报的是别的）
  await app.click(s.action('kimi-b', 'disable'))
  s.equal(routeNoteTexts(app), [], '两把都停用：不写')
  await s.dump('两把都停用')
  await app.click(app.need('.sbh-head .sbh-btn.ghost'))
  s.equal(kimiHomeDanger(app), [], '主页：两把都停用时没有「没有当前 key」')
})

// 开着「主动换号」、当前 key 只因额度不能用（关着时记下的额度冷却、之后才打开；或新鲜读数显示用尽）：请求落到下一把，
// 当前 key 不动、不记切号（host/key-pool.js）。「当前」还在那一把上，Kimi 页在账号卡上面写明请求其实落到了下一把。
const hhmm = (ms) => { const date = new Date(ms); return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0') }

await scenario('29-kimi-current-quota', { inventory: fixtures.kimiPool('quotaCooled'), switches: [], storage: preset({ enabled: ['kimi'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('kimi')
  const line = '当前 key 额度用尽：冷却到 ' + hhmm(fixtures.BASE + 30 * 60_000) + ' 之前，请求落到下一把；当前 key 不动'
  s.equal(currents(app), ['kimi-a'], '「当前」还在额度冷却的那一把上')
  s.equal(routeNoteTexts(app), [line], '开着、当前 key 在额度冷却：写明请求落到下一把')
  s.equal(app.need('.fsub-route-note').getAttribute('data-tone'), 'warn', '警示色（请求没有失败）')
  await s.dump('开着、当前 key 在额度冷却')
  // 关上：请求只用当前 key、照实失败，不再落到下一把——这一句收起
  await app.click('.fsub-rotation [role=switch]')
  s.equal(routeNoteTexts(app), [], '关着：不写')
  await s.dump('关上')
  await app.click('.fsub-rotation [role=switch]')
  s.equal(routeNoteTexts(app), [line], '又打开：又写')
  // 清除冷却：请求回到当前 key 上
  await app.click(s.action('kimi-a', 'clear-cooldown'))
  s.equal(routeNoteTexts(app), [], '清除冷却之后：不写')
  await s.dump('清除冷却之后')
})

await scenario('29-kimi-current-exhausted', { inventory: fixtures.kimiPool('exhaustedCurrent'), switches: [] }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(routeNoteTexts(app), ['当前 key 额度用尽：请求落到下一把；当前 key 不动'], '开着、新鲜读数显示当前 key 用尽：没有冷却时刻，不写时刻')
  await s.dump('读数显示当前 key 用尽')
})

await scenario('29-kimi-current-quota-english', { inventory: fixtures.kimiPool('quotaCooled'), switches: [], locale: 'en' }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(routeNoteTexts(app), ['The current key is out of quota: until ' + hhmm(fixtures.BASE + 30 * 60_000) + ', requests go to the next key; the current key stays.'], '英文')
  await s.dump('英文')
})

// forge-kimi 用不了（DSH 的 pi 包载不到、载入自查不过）：宿主在盘点里 kimi 一家带 routeStatus（契约 §1）。面板只有「订阅与余额」，
// Kimi 页在账号卡上面照宿主的原因写「forge-kimi 不可用：…」；额度读数照常。载入中不是出错，不写。
const KIMI_UNAVAILABLE = '载不到 DSH 的 pi 包（ERR_MODULE_NOT_FOUND Cannot find package）'
const withRouteStatus = (inventory, routeStatus) => { inventory.providers.find((entry) => entry.id === 'kimi').routeStatus = routeStatus; return inventory }

await scenario('29-kimi-route-unavailable', { inventory: withRouteStatus(fixtures.kimiPool(), { route: 'forge-kimi', state: 'unavailable', reason: KIMI_UNAVAILABLE }), switches: fixtures.kimiSwitches(), storage: preset({ enabled: ['kimi'], pos: {} }) }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(routeNoteTexts(app), ['forge-kimi 不可用：' + KIMI_UNAVAILABLE], 'forge-kimi 用不了：Kimi 页写原因')
  s.equal(app.need('.fsub-route-note').getAttribute('data-tone'), 'danger', '红字')
  s.equal(kimiCards(app).length, 3, '账号与额度照常画')
  await s.dump('forge-kimi 不可用')
  // 改了点什么、宿主回带的盘点里还是不可用：照样写
  await app.click(s.action('kimi-b', 'pin'))
  s.equal(routeNoteTexts(app), ['forge-kimi 不可用：' + KIMI_UNAVAILABLE], '换了当前 key 之后照样写')
  await s.dump('换了当前之后')
})

await scenario('29-kimi-route-loading', { inventory: withRouteStatus(fixtures.kimiPool(), { route: 'forge-kimi', state: 'loading' }), switches: fixtures.kimiSwitches() }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(routeNoteTexts(app), [], '载入中：不写（不是出错）')
  await s.dump('载入中')
})

await scenario('29-kimi-route-unavailable-english', { inventory: withRouteStatus(fixtures.kimiPool('noCurrent'), { route: 'forge-kimi', state: 'unavailable', reason: KIMI_UNAVAILABLE }), switches: [], locale: 'en' }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(routeNoteTexts(app), ['forge-kimi is unavailable: ' + KIMI_UNAVAILABLE, 'No current key: every forge-kimi request fails. Pick a key and choose Make current.'], '英文：不可用在前，没有当前 key 在后')
  await s.dump('英文')
})

// ── 30 「主动换号」（契约 §2 POST /providers/auto-switch）：只在这个设置真改变插件行为的几家画 ────────────────

await scenario('30-rotation-kimi', { inventory: fixtures.kimiPool('one'), switches: fixtures.kimiSwitches('one'), storage: preset({ enabled: ['kimi'], pos: {} }) }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(kimiCards(app), [['kimi-a', 'KIMI_CODING_API_KEY']], '一把 key')
  s.equal(currents(app), ['kimi-a'], '它是当前')
  s.equal(rotationOf(app, 'kimi'), ['主动换号', 'false', KIMI_NOTE], '没设过：关着')
  s.equal(switchRows(app), [['11-22 23:03', '无 → KIMI_CODING_API_KEY', '唯一的 key']], '加载时给唯一的一把置顶的那一条')
  await s.dump('一把 key、关着')

  // 打开：写的时候开关立刻显示成开、转为忙（不能再点）；宿主回答后换上它带回的盘点。
  const release = host.hold('POST providers/auto-switch')
  s.calls()
  await app.click('.fsub-rotation [role=switch]')
  const busy = app.$('.fsub-rotation [role=switch]')
  s.equal([busy?.getAttribute('aria-checked'), busy?.getAttribute('aria-busy'), busy?.disabled], ['true', 'true', true], '写的时候：显示要改成的样子，忙，不能再点')
  await s.dump('正在打开', { inventory: host.inventory() })
  await app.act(release)
  s.equal(s.calls().map((call) => [call.method + ' ' + call.path, call.body]), [['POST providers/auto-switch', { provider: 'kimi', enabled: true }], ['GET switches', undefined]], '打开的请求')
  const on = app.need('.fsub-rotation [role=switch]')
  s.equal([on.getAttribute('aria-checked'), on.getAttribute('aria-busy'), on.disabled], ['true', null, false], '宿主回答之后：开着，不忙')
  s.equal(host.inventory().providers.find((entry) => entry.id === 'kimi').autoSwitch, true, '宿主那边开了')
  await s.dump('开着')

  // 再关上。
  await app.click('.fsub-rotation [role=switch]')
  s.equal(s.last('providers/auto-switch').body, { provider: 'kimi', enabled: false }, '关上的请求')
  s.equal(app.need('.fsub-rotation [role=switch]').getAttribute('aria-checked'), 'false', '关着')
  await s.dump('又关上')
})

await scenario('30-rotation-failed', { inventory: fixtures.kimiPool(), switches: fixtures.kimiSwitches(), storage: preset({ enabled: ['kimi'], pos: {} }) }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('kimi')
  host.failOnce('POST providers/auto-switch', 500, 'STATE_CORRUPT', CORRUPT)
  await app.click('.fsub-rotation [role=switch]')
  s.equal(app.need('.fsub-rotation [role=switch]').getAttribute('aria-checked'), 'false', '写失败：退回原来的样子')
  s.equal(app.$$('.fsub-rotation .sbh-err[role=alert]').map((line) => line.textContent), [CORRUPT], '写失败：宿主的原话写在开关下面')
  s.equal(host.inventory().providers.find((entry) => entry.id === 'kimi').autoSwitch, false, '宿主那边没变')
  await s.dump('打开失败')
  await app.click('.fsub-rotation [role=switch]')
  s.equal(app.need('.fsub-rotation [role=switch]').getAttribute('aria-checked'), 'true', '再点一次成了')
  s.equal(app.$$('.fsub-rotation .sbh-err').length, 0, '成了以后原话收起')
  await s.dump('再点一次')

  // 写到一半离开了详情页、之后失败：原话写进主页的提示（带上是哪一家）。
  const release = host.hold('POST providers/auto-switch')
  host.failOnce('POST providers/auto-switch', 503, 'INTERNAL', 'Service Unavailable')
  await app.click('.fsub-rotation [role=switch]')
  await app.click(app.need('.sbh-head .sbh-btn.ghost'))
  await app.act(release)
  s.equal(app.$$('.fsub-alerts .sbh-err').map((line) => line.textContent), ['Kimi：Service Unavailable'], '离开之后才失败：主页的提示里有原话')
  await s.dump('离开之后才失败')
})

await scenario('30-rotation-unknown', { inventory: (() => { const inventory = fixtures.kimiPool(); delete inventory.providers.find((entry) => entry.id === 'kimi').autoSwitch; return inventory })(), switches: fixtures.kimiSwitches() }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(rotationOf(app, 'kimi'), ['主动换号', null, KIMI_NOTE], '盘点里没有 autoSwitch：不画开关')
  s.equal(app.$('.fsub-rotation .fsub-rotation-unknown')?.textContent ?? null, '查不到', '写「查不到」，不画成关')
  await s.dump('查不到')
})

// ChatGPT 也有一条切号记录（面板设为当前）：「最近切号」只在 Kimi 页，ChatGPT 页上不画。
await scenario('30-rotation-where', { inventory: fixtures.full(), switches: [{ at: fixtures.BASE - 60 * 60_000, by: 'panel', provider: 'chatgpt', pool: 'codex', from: null, to: 'gpt-personal' }] }, async (s) => {
  const { app } = s
  await app.mount()
  // 有开关的三家：Kimi 一句；Grok、ChatGPT 是选号引擎的那一句，只为额度用尽换号（Grok 没有池，换这家别的账号；ChatGPT 只在同一个池里换）。
  for (const [series, provider, note] of [['kimi', 'kimi', KIMI_NOTE], ['grok', 'grok', REQUEST_NOTE], ['gpt', 'chatgpt', POOL_NOTE]]) {
    await s.openDetail(series)
    s.equal(rotationOf(app, provider), ['主动换号', 'false', note], provider + '：有「主动换号」')
    s.equal(app.$$('.fsub-rotation').length, 1, provider + '：只有一处')
    s.equal(app.$$('.fsub-switch-log').length, 0, provider + '：不画「最近切号」（Kimi 没有记录；ChatGPT 的不在它的页上画）')
    await s.dump('详情-' + series)
    await app.click(app.need('.sbh-head .sbh-btn.ghost'))
  }
  // DeepSeek 名下的 OpenCode：key 池，和 Kimi 同一句。
  await s.openDetail('whale')
  s.equal(rotationOf(app, 'opencode'), ['主动换号', 'false', KIMI_NOTE], 'opencode：有「主动换号」')
  s.equal(app.$$('.fsub-rotation').length, 1, 'DeepSeek 自己没有')
  await app.click(app.need('.sbh-head .sbh-btn.ghost'))
  // 别家：这个设置插件自己的路由都不看，不画开关。
  for (const series of ['xiaoke', 'gemini']) {
    await s.openDetail(series)
    s.equal(app.$$('.fsub-rotation').length, 0, series + '：没有「主动换号」')
    await app.click(app.need('.sbh-head .sbh-btn.ghost'))
  }
  // ChatGPT 打开：只发这一家。
  await s.openDetail('gpt')
  await app.click('.fsub-rotation[data-provider="chatgpt"] [role=switch]')
  s.equal(s.last('providers/auto-switch').body, { provider: 'chatgpt', enabled: true }, 'ChatGPT 打开的请求')
  s.equal(rotationOf(app, 'chatgpt')[1], 'true', 'ChatGPT 开着')
  await s.dump('ChatGPT 开着')
})

// 英文的 Grok 详情页（插件原生登录的号）：开关旁边那句英文也照实说（规则按盘点核对中英两种说法）。ChatGPT 的英文在 28-chatgpt-two-pools-english、10-english。
await scenario('30-rotation-grok-english', { inventory: fixtures.full(), locale: 'en' }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('grok')
  s.equal(app.$$('[data-account]').map((card) => card.getAttribute('data-account')), ['grok-login'], '一个插件原生登录的 Grok 号')
  s.equal(rotationOf(app, 'grok'), ['Auto-switch', 'false', 'When on: if the quota runs out, that request is resent on another account of this provider. On or off: an account still cooling down after its quota ran out or its sign-in failed is skipped by later requests, which use another account of this provider.'], '英文：Grok 的「主动换号」那句话')
  await s.dump('英文 Grok 详情')
})

await scenario('30-rotation-two-pools', { inventory: fixtures.chatgptPools('twoPools') }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('gpt')
  s.equal(app.$$('.fsub-pool-head').length, 2, '按池分组')
  s.equal(rotationOf(app, 'chatgpt'), ['主动换号', 'false', POOL_NOTE], '两个池时开关在所有池的下面，只有一个')
  await s.dump('两个池')
})

// Grok 只有一把 API key（API key 不走插件的路由）：这个设置不起作用，不画开关。
await scenario('30-rotation-grok-key-only', { inventory: fixtures.edge() }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('grok')
  s.equal(app.$$('[data-account]').map((card) => card.getAttribute('data-account')), ['grok-key'], '只有一把 API key')
  s.equal(rotationOf(app, 'grok'), null, '没有「主动换号」')
  await s.dump('Grok 只有 API key')
})

// 账号全在不自动换号的池（SIWC）里：这个设置不起作用，不画开关。
await scenario('30-rotation-siwc-only', { inventory: fixtures.chatgptPools('siwcOnly') }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('gpt')
  s.equal(app.$$('.fsub-pool-head').map((head) => head.getAttribute('data-pool')), ['siwc'], '只有不自动换号的池')
  s.equal(rotationOf(app, 'chatgpt'), null, '没有「主动换号」：这个池不看它')
  await s.dump('只有 SIWC')
})

await scenario('30-rotation-no-accounts', { inventory: fixtures.live() }, async (s) => {
  const { app } = s
  await app.mount()
  for (const series of ['kimi', 'grok']) {
    await s.openDetail(series)
    s.equal(app.$$('.fsub-rotation, .fsub-switch-log').length, 0, series + '：还没有账号，不画开关、不画切号记录')
    s.expect(s.count('GET', 'switches') === 0, series + '：没有账号时不去读切号记录')
    await app.click(app.need('.sbh-head .sbh-btn.ghost'))
  }
})

// ── 31 「最近切号」（契约 §4 GET /switches）：只读，Kimi 页；读取中、读不到、查不到 ────────────────

await scenario('31-switch-log-switched', { inventory: fixtures.kimiPool('switched'), switches: fixtures.kimiSwitches('switched'), storage: preset({ enabled: ['kimi'], pos: {} }) }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(currents(app), ['kimi-b'], '当前 key 已经自动换到了第二把')
  s.equal(rotationOf(app, 'kimi'), ['主动换号', 'true', KIMI_NOTE], '「主动换号」开着')
  s.equal(switchRows(app), [['11-25 22:38', 'KIMI_CODING_API_KEY → Kimi 2', '额度用尽'], ['11-22 23:03', '无 → KIMI_CODING_API_KEY', '唯一的 key']], '额度用尽那一条在最上面')
  await s.dump('自动换过')

  // 请求里又换了一次（宿主自己写的记录）：下一次读盘点之后「最近切号」跟着重读。
  host.addSwitch({ by: 'auto', provider: 'kimi', pool: 'key', from: 'kimi-b', to: 'kimi-a', reason: 'quota-exhausted' })
  await app.advance(60_000)
  s.equal(switchRows(app)[0], ['11-25 23:03', 'Kimi 2 → KIMI_CODING_API_KEY', '额度用尽'], '每分钟读盘点之后重读：新的一条在最上面')
  await s.dump('每分钟重读')
})

await scenario('31-switch-log-many', { inventory: fixtures.kimiPool(), switches: fixtures.kimiSwitches('many') }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(switchRows(app).length, 10, '十二条只列最近 10 条')
  s.equal(switchRows(app)[0][1], '已移除 → KIMI_CODING_API_KEY', '最新的在最上面')
  await s.dump('十二条')
})

await scenario('31-switch-log-odd', { inventory: fixtures.kimiPool(), switches: fixtures.kimiSwitches('odd') }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(switchRows(app), [['11-25 22:03', 'Kimi 3 → KIMI_CODING_API_KEY', '查不到'], ['查不到', 'KIMI_CODING_API_KEY → Kimi 3', '查不到']], '认不出来的原因、读不出来的时刻写「查不到」；别家的记录不在 Kimi 页上')
  await s.dump('查不到')
})

let releaseSwitchLog = () => {}
await scenario('31-switch-log-loading', { inventory: fixtures.kimiPool(), switches: fixtures.kimiSwitches(), prepare: (host) => { releaseSwitchLog = host.hold('GET switches') } }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(app.$('.fsub-switch-log')?.getAttribute('data-state') ?? null, 'loading', '还没读到：画出这一块')
  s.equal(app.$('.fsub-switch-log .sbh-empty')?.textContent ?? null, '读取中…', '写「读取中…」')
  s.equal(switchRows(app).length, 0, '还没读到：一条都不列')
  await s.dump('读取中')
  await app.act(releaseSwitchLog)
  s.equal(app.need('.fsub-switch-log').getAttribute('data-state'), 'ready', '读到了')
  s.equal(switchRows(app).length, 4, '读到了：四条')
  await s.dump('读到了')
})

await scenario('31-switch-log-failed', { inventory: fixtures.kimiPool(), switches: fixtures.kimiSwitches(), prepare: (host) => host.failOnce('GET switches', 500, 'STATE_CORRUPT', CORRUPT) }, async (s) => {
  const { app, host } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(app.$('.fsub-switch-log')?.getAttribute('data-state') ?? null, 'error', '读不到：画出这一块')
  s.equal(app.$$('.fsub-switch-log .sbh-err[role=alert]').map((line) => line.textContent), [CORRUPT], '读不到：宿主的原话')
  s.equal(app.$$('.fsub-switch-log button').map((button) => button.textContent), ['重试'], '读不到：有「重试」')
  await s.dump('读不到')
  if (app.$('.fsub-switch-log button') !== null) await app.click('.fsub-switch-log button')
  else await app.advance(60_000)
  s.equal(app.need('.fsub-switch-log').getAttribute('data-state'), 'ready', '重试成了')
  s.equal(switchRows(app).length, 4, '重试成了：四条')
  await s.dump('重试成了')

  // 之后的重读失败：之前读到的照旧列着，原话加「重试」。
  host.respondOnce('GET switches', 200, { nope: true })
  await app.advance(60_000)
  s.equal(app.$$('.fsub-switch-log .sbh-err').map((line) => line.textContent), ['读取切号记录：宿主的回答格式不对'], '宿主的回答不像切号记录')
  s.equal(switchRows(app).length, 4, '之前读到的照旧列着')
  await s.dump('重读格式不对')
})

await scenario('31-switch-log-none', { inventory: fixtures.kimiPool('one') }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(s.count('GET', 'switches'), 1, '读了一次切号记录')
  s.equal(app.$$('.fsub-switch-log').length, 0, '没有记录：不画这一块')
  s.expect(rotationOf(app, 'kimi') !== null, '「主动换号」照样有')
  await s.dump('没有记录')
})

await scenario('31-switch-log-english', { inventory: fixtures.kimiPool('switched'), switches: fixtures.kimiSwitches('switched'), locale: 'en', prepare: (host) => host.failOnce('GET switches', 500, 'INTERNAL', 'Service Unavailable') }, async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(app.$$('.fsub-switch-log button').map((button) => button.textContent), ['Retry'], '英文：读不到时有 Retry')
  await s.dump('读不到')
  await app.click('.fsub-switch-log button')
  s.equal(switchRows(app).map(([, move, reason]) => [move, reason]), [['KIMI_CODING_API_KEY → Kimi 2', 'Quota exhausted'], ['None → KIMI_CODING_API_KEY', 'Only key']], '英文：各行')
  s.equal(rotationOf(app, 'kimi')[1], 'true', '英文：开着')
  await s.dump('读到了')
})

// ── 模型与提供商 ──────────────────────────────────────────────────────────
//
// 四个标签各自的正常、查不到、空、读取中；每一种写操作的目标值、忙、成功、失败退回；总闸关着、没有当前 key、只读的一家；两页互跳。

const MODELS_PANEL = 'forge-subscription-models'
const tabTo = (app, id) => app.click('[role=tab][data-tab=' + id + ']')
const modelRow = (app, id) => app.need('.fsub-model-row[data-model="' + id + '"]')
const sliderOf = (app, id, label) => app.$$('.fsub-model-row[data-model="' + id + '"] [role=slider]').find((slider) => slider.getAttribute('aria-label').endsWith(label)) ?? null
const reading = (slider) => (slider === null ? null : slider.getAttribute('aria-valuetext'))
const withModels = (options = {}) => ({ inventory: { ...fixtures.full(), autoSwitchAll: true }, models: catalogs.catalog(), usage: catalogs.usage(), panel: MODELS_PANEL, ...options })

let releaseModels = () => {}
await scenario('40-models', withModels({ prepare: (host) => { releaseModels = host.hold('GET models') } }), async (s) => {
  const { app } = s
  await app.mount()
  s.equal(app.need('h1').textContent, '模型与提供商', '页面的标题')
  s.shows('读取中…')
  await s.dump('读取中', { models: null })
  releaseModels()
  await app.settle()
  s.equal(app.$$('[role=tab]').map((tab) => tab.textContent), ['模型', '提供商', '全局设置', '统计'], '四个标签')
  s.equal(app.$$('.fsub-model-group').map((group) => group.getAttribute('data-family')), ['deepseek', 'gpt', 'claude', 'gemini', 'kimi', 'grok', 'qwen', 'minimax', 'other'], '按大系列分组')
  // 人设的参数、目录的缺省、合并的几家。
  s.equal([reading(sliderOf(app, 'deepseek-v4.1-flash', '上下文')), reading(sliderOf(app, 'deepseek-v4.1-flash', '思考强度')), reading(sliderOf(app, 'deepseek-v4.1-flash', '输出上限'))], ['256k', '低', '384k'], '三个滑块')
  s.equal(reading(sliderOf(app, 'gpt-6-mini', '思考强度')), '缺省', '目录没说缺省档：最左是「缺省」')
  s.equal(reading(sliderOf(app, 'gpt-6-codex', '输出上限')), null, 'ChatGPT 的线上不收输出上限：不画滑块')
  s.expect(modelRow(app, 'gpt-6-codex').textContent.includes('128k'), 'ChatGPT 的输出上限只写数字')
  s.expect(modelRow(app, 'kimi-k3').textContent.includes('K3 写代码') && modelRow(app, 'kimi-k3').textContent.includes('Kimi（k3-turbo）'), '显示名用人设的，另一个请求名写在括号里')
  s.equal(reading(sliderOf(app, 'kimi-k3', '上下文')), '262k', '真实值')
  await s.dump('模型')

  // 键盘拨：停下半秒才存；存的时候先显示目标值、不能再拨；成功后写「已保存」。
  const context = sliderOf(app, 'deepseek-v4.1-flash', '上下文')
  await app.press('ArrowRight', context)
  await app.press('ArrowRight', sliderOf(app, 'deepseek-v4.1-flash', '上下文'))
  s.equal(s.count('POST', 'models/settings'), 0, '拨着的时候不存')
  const release = s.host.hold('POST models/settings')
  await app.advance(500)
  s.equal(s.last('models/settings').body, { model: 'deepseek-v4.1-flash', patch: { contextWindow: 512000 } }, '拨两格：只存最后那一档')
  s.equal([reading(sliderOf(app, 'deepseek-v4.1-flash', '上下文')), sliderOf(app, 'deepseek-v4.1-flash', '上下文').getAttribute('aria-busy')], ['512k', 'true'], '存的时候先显示目标值、转为忙')
  await app.press('End', sliderOf(app, 'deepseek-v4.1-flash', '上下文'))
  await s.dump('正在存')
  release()
  await app.settle()
  s.shows('已保存')
  s.equal(sliderOf(app, 'deepseek-v4.1-flash', '上下文').getAttribute('aria-busy'), null, '存完能再拨')
  await app.advance(1500)
  s.hides('已保存')
  // 拨到最右（真实值）就是不设；目录的缺省档也是。
  await app.press('End', sliderOf(app, 'deepseek-v4.1-flash', '上下文'))
  await app.act(() => { sliderOf(app, 'deepseek-v4.1-flash', '上下文').blur?.() })
  await app.advance(500)
  s.equal(s.last('models/settings').body.patch, { contextWindow: null }, '最右是真实值：清掉')
  await app.press('ArrowRight', sliderOf(app, 'deepseek-v4.1-flash', '思考强度'))
  await app.advance(500)
  s.equal(s.last('models/settings').body.patch, { defaultEffort: null }, '目录的缺省档：清掉')
  s.equal(s.host.models().modelSettings['deepseek-v4.1-flash'], undefined, '两样都清掉了')
  // 输出上限跟着上下文走：宿主只让到「(上下文 − 65536) 的一半」，超过的档不画（最右仍是目录的真实值，也就是不设）。
  await app.press('Home', sliderOf(app, 'deepseek-v4.1-flash', '上下文'))
  await app.advance(500)
  s.equal(s.last('models/settings').body.patch, { contextWindow: 100000 }, '上下文拨到最小')
  await app.press('End', sliderOf(app, 'deepseek-v4.1-flash', '输出上限'))
  await app.press('ArrowLeft', sliderOf(app, 'deepseek-v4.1-flash', '输出上限'))
  await app.advance(500)
  s.equal(s.last('models/settings').body.patch, { maxOutput: 16000 }, '真实值左边那一档是 16k，不是 256k')
  await app.press('End', sliderOf(app, 'deepseek-v4.1-flash', '输出上限'))
  await app.advance(500)
  await app.press('End', sliderOf(app, 'deepseek-v4.1-flash', '上下文'))
  await app.advance(500)
  s.equal(s.host.models().modelSettings['deepseek-v4.1-flash'], undefined, '又都清掉了')

  // 开关：几家都有的一起关。
  await app.click(modelRow(app, 'kimi-k3').querySelector('[role=switch]'))
  s.equal(s.last('models/disable').body, { targets: [{ provider: 'opencode', model: 'kimi-k3' }, { provider: 'kimi', model: 'kimi-k3' }, { provider: 'kimi', model: 'k3-turbo' }] }, '一次关掉几家的')
  s.equal(modelRow(app, 'kimi-k3').querySelector('[role=switch]').getAttribute('aria-checked'), 'false', '关了')
  await s.dump('存过之后')
  // 搜索与筛选。
  await app.type('.fsub-search', 'qwen')
  s.equal(app.$$('.fsub-model-row').map((row) => row.getAttribute('data-model')), ['qwen4-coder'], '搜索')
  await app.type('.fsub-search', '没有这个')
  s.shows('没有匹配的模型')
  await s.dump('没有匹配的')
  await app.click('.fsub-none button')
  await app.choose('.fsub-toolbar select', 'grok')
  s.equal(app.$$('.fsub-model-row').map((row) => row.getAttribute('data-model')), ['grok-5'], '按系列筛选')
  await tabTo(app, 'providers')
  await s.dump('提供商')
  await tabTo(app, 'global')
  await s.dump('全局设置')
  await tabTo(app, 'usage')
  await s.dump('统计')
  // 键盘换标签。
  await app.press('Home', '[role=tab][data-tab=usage]')
  s.equal(app.need('[role=tab][aria-selected=true]').getAttribute('data-tab'), 'models', 'Home 到第一个标签')
  await app.press('ArrowLeft', '[role=tab][data-tab=models]')
  s.equal(app.need('[role=tab][aria-selected=true]').getAttribute('data-tab'), 'usage', '左箭头绕到最后一个')
})

await scenario('40-models-english', withModels({ locale: 'en' }), async (s) => {
  const { app } = s
  await app.mount()
  for (const id of ['models', 'providers', 'global', 'usage']) { await tabTo(app, id); await s.dump(id) }
})

await scenario('41-models-unknown', withModels({ inventory: fixtures.edge(), models: catalogs.unread(), usage: { since: null, rows: {} } }), async (s) => {
  const { app } = s
  await app.mount()
  s.equal(app.$$('[data-unread]').map((line) => line.textContent), ['Claude查不到：没有找到已登录的官方 runtime', 'OpenCode查不到：' + catalogs.UNREAD_REASON], '读不到目录的几家写明原因')
  s.equal(app.$$('.fsub-model-row').some((row) => row.querySelector('[data-badge=fallback]') !== null), true, '内置表的几行标出来')
  await s.dump('模型')
  await tabTo(app, 'providers')
  await app.click('.fsub-provider-row[data-provider=opencode]')
  await s.dump('OpenCode')
  await tabTo(app, 'models')
  // 线上清单读不到：OpenCode 加不了模型，说为什么。
  await app.click('[data-action=add-model]')
  s.expect(s.dialog().textContent.includes('查不到：' + catalogs.UNREAD_REASON), '没有能加的，写原因')
  await s.dump('不能添加')
  await app.press('Escape')
  await s.exit()
  await tabTo(app, 'global')
  s.expect(app.$('.fsub-gate [role=switch]') === null, '盘点里没有 autoSwitchAll：写查不到，不画成关')
  await s.dump('全局设置')
  await tabTo(app, 'usage')
  s.shows('还没有记录')
  await s.dump('统计')
})

await scenario('41-models-empty', withModels({ models: catalogs.empty(), usage: { since: fixtures.BASE - 86400000, rows: {} } }), async (s) => {
  const { app } = s
  await app.mount()
  s.shows('还没有模型')
  await s.dump('模型')
  await tabTo(app, 'providers')
  await app.click('.fsub-provider-row[data-provider=opencode]')
  await s.dump('一家')
  await tabTo(app, 'usage')
  s.shows('这段时间没有调用')
  await s.dump('统计')
})

await scenario('41-models-load-failed', withModels({ prepare: (host) => { host.failOnce('GET models', 500, 'INTERNAL', '读取目录失败：磁盘满了'); host.failOnce('GET usage', 500, 'INTERNAL', '用量读不到') } }), async (s) => {
  const { app } = s
  await app.mount()
  s.shows('读取目录失败：磁盘满了')
  await s.dump('目录读不到', { models: null })
  await app.click('.fsub-load button')
  s.expect(app.$$('.fsub-model-row').length > 0, '重试之后读到了')
  await tabTo(app, 'usage')
  s.shows('用量读不到')
  await s.dump('用量读不到')
  await app.click('.fsub-load button')
  s.expect(app.$('.fsub-usage') !== null, '重试之后读到了用量')
})

await scenario('42-models-save-failed', withModels(), async (s) => {
  const { app } = s
  await app.mount()
  s.host.failOnce('POST models/settings', 500, 'INTERNAL', '写不进状态文件')
  await app.press('Home', sliderOf(app, 'deepseek-v4.1-flash', '上下文'))
  await app.advance(500)
  s.equal(reading(sliderOf(app, 'deepseek-v4.1-flash', '上下文')), '256k', '存失败：退回原来的值')
  s.equal(modelRow(app, 'deepseek-v4.1-flash').querySelector('.sbh-err').textContent, '写不进状态文件', '写出宿主的原话')
  await s.dump('参数存失败')
  s.host.failOnce('POST models/disable', 500, 'INTERNAL', '开关没存上')
  await app.click(modelRow(app, 'grok-5').querySelector('[role=switch]'))
  s.equal([modelRow(app, 'grok-5').querySelector('[role=switch]').getAttribute('aria-checked'), modelRow(app, 'grok-5').querySelector('.sbh-err').textContent], ['true', '开关没存上'], '开关退回')
  await tabTo(app, 'providers')
  await app.click('.fsub-provider-row[data-provider=kimi]')
  s.host.failOnce('POST models/mapping', 400, 'BAD_REQUEST', '映射没存上')
  await app.choose('[data-request="k3-turbo"] select', 'k3-turbo')
  s.equal(app.need('[data-request="k3-turbo"] select').value, 'kimi-k3', '映射退回')
  s.shows('映射没存上')
  await s.dump('映射存失败')
  await app.choose('[data-request="k3-turbo"] select', 'k3-turbo')
  s.equal(s.last('models/mapping').body, { provider: 'kimi', request: 'k3-turbo', model: null }, '选同名：清掉映射')
  s.hides('映射没存上')
  s.host.failOnce('POST settings/auto-switch', 500, 'INTERNAL', '总闸没存上')
  await tabTo(app, 'global')
  await app.click('.fsub-gate [role=switch]')
  s.equal(app.need('.fsub-gate [role=switch]').getAttribute('aria-checked'), 'true', '总闸退回')
  s.shows('总闸没存上')
  await s.dump('总闸存失败')
  // 存到一半离开：原话留在页面的提示里。
  await tabTo(app, 'models')
  s.host.failOnce('POST models/settings', 500, 'INTERNAL', '离开之后才失败')
  await app.press('Home', sliderOf(app, 'grok-5', '上下文'))
  const release = s.host.hold('POST models/settings')
  await app.unmountPanel()
  s.equal(s.last('models/settings').body, { model: 'grok-5', patch: { contextWindow: 100000 } }, '拨完马上离开：照样存')
  release()
  await app.settle()
  await app.mount()
  s.shows('Grok 5：离开之后才失败')
  await s.dump('回来之后')
})

await scenario('43-models-gate-off', withModels({ inventory: (() => { const data = fixtures.kimiPool('three'); for (const entry of data.providers) { entry.autoSwitchOwn = entry.id === 'kimi'; entry.autoSwitch = false } return { ...data, autoSwitchAll: false } })(), switches: fixtures.kimiSwitches('three') }), async (s) => {
  const { app } = s
  await app.mount()
  await tabTo(app, 'global')
  s.equal(app.need('.fsub-rotation[data-provider=kimi] [role=switch]').getAttribute('aria-checked'), 'true', '总闸关着：这家的开关仍是它自己存的值')
  s.shows('「允许自动换号」关着，现在不会换。')
  s.expect(app.$$('.fsub-switch-row').length > 0 && app.need('.fsub-switch-move').textContent.startsWith('Kimi · '), '切号记录写明是哪一家')
  await s.dump('总闸关着')
  await tabTo(app, 'providers')
  await app.click('.fsub-provider-row[data-provider=kimi]')
  s.shows('「允许自动换号」关着，现在不会换。')
  await s.dump('Kimi')
  await tabTo(app, 'global')
  await app.click('.fsub-gate [role=switch]')
  s.equal(s.last('settings/auto-switch').body, { enabled: true }, '打开总闸')
  s.expect(app.$('.fsub-rotation-gate') === null, '打开之后不再写')
  await s.dump('打开了')
})

await scenario('44-models-no-current-key', withModels({ inventory: (() => { const data = fixtures.full(); const entry = data.providers.find((provider) => provider.id === 'opencode'); entry.accounts = entry.accounts.map((account) => ({ ...account, pinned: false, actions: account.actions.map((action) => (action === 'unpin' ? 'pin' : action)) })); entry.pools = entry.pools.map((pool) => ({ ...pool, current: null })); return { ...data, autoSwitchAll: true } })() }), async (s) => {
  const { app } = s
  await app.mount()
  await tabTo(app, 'providers')
  s.expect(app.need('.fsub-provider-row[data-provider=opencode]').textContent.includes('没有当前 key'), '列表上标出来')
  s.expect(!app.need('.fsub-provider-row[data-provider=kimi]').textContent.includes('没有当前 key'), 'Kimi 有当前 key')
  await s.dump('列表')
  await app.click('.fsub-provider-row[data-provider=opencode]')
  s.shows('没有当前 key：forge-opencode 的请求都会失败，选一把点「设为当前」')
  await s.dump('OpenCode')
  await app.click('[data-account=oc-studio] [data-action=pin]')
  s.hides('没有当前 key')
  // Esc 回到列表，焦点回到这一行。
  await app.press('Escape')
  s.equal(document.activeElement.getAttribute('data-provider'), 'opencode', 'Esc 回到列表')
  // 订阅页的小人大卡也说。
  await app.showPanel('forge-subscription')
  await s.dump('订阅页')
})

await scenario('45-models-read-only', withModels(), async (s) => {
  const { app } = s
  await app.mount()
  s.equal(app.$$('.fsub-model-row[data-own=false]').map((row) => row.getAttribute('data-model')).sort(), ['claude-opus-5', 'deepseek-v4-pro', 'gemini-4-pro'], '三个只读的模型')
  await tabTo(app, 'providers')
  for (const [id, words] of [['deepseek', '由 DSH 自己的路由提供，只读'], ['claude', '没有接进 DSH 的模型选择器，只读']]) {
    await app.click('.fsub-provider-row[data-provider=' + id + ']')
    s.shows(words)
    s.equal(app.$$('.fsub-provider-models button, .fsub-provider-models select').length, 0, id + '：只能看')
    await s.dump(id)
    await app.click('.fsub-provider-head .sbh-btn.ghost')
  }
})

// 订阅桥开着：claude 只有启停照办，参数一样也不照办。
await scenario('45-models-bridge-claude', withModels({ models: catalogs.bridged() }), async (s) => {
  const { app } = s
  await app.mount()
  const row = () => modelRow(app, 'claude-opus-5')
  s.equal([row().getAttribute('data-own'), row().querySelectorAll('button.fsub-model-name').length, row().querySelectorAll('[role=slider]').length], ['true', 0, 0], '没有编辑，也没有滑块')
  await app.click(row().querySelector('[role=switch]'))
  s.equal(s.last('models/disable').body, { targets: [{ provider: 'claude', model: 'claude-opus-5' }] }, '开关管用')
  await s.dump('模型')
  await tabTo(app, 'providers')
  await app.click('.fsub-provider-row[data-provider=claude]')
  s.equal([app.$$('.fsub-provider-models select').length, app.$$('.fsub-provider-models [role=switch]').length], [0, 1], '没有「参数归到」，只有开关')
  await s.dump('claude')
})

// 只有一个思考档：没有可拨的，写出是哪一档。
await scenario('45-models-one-effort', withModels({ models: catalogs.oneEffort() }), async (s) => {
  const { app } = s
  await app.mount()
  s.equal(reading(sliderOf(app, 'grok-5-heavy', '思考强度')), null, '不画滑块')
  s.expect([...modelRow(app, 'grok-5-heavy').querySelectorAll('.fsub-fact')].some((fact) => fact.textContent === '思考强度高'), '写出是「高」')
  await s.dump('模型')
})

await scenario('46-models-dialogs', withModels(), async (s) => {
  const { app } = s
  await app.mount()
  // 编辑：显示名、温度、提示词；ChatGPT 不收温度。
  await app.click(modelRow(app, 'deepseek-v4.1-flash').querySelector('.fsub-model-name'))
  s.equal([...s.dialog().querySelectorAll('.fsub-stack > span')].map((label) => label.textContent), ['显示名', '温度', '附加提示词'], '能改的几样')
  await s.dump('编辑')
  const [name, temperature] = s.dialog().querySelectorAll('input')
  await app.type(name, '小鲸鱼')
  await app.type(temperature, '3')
  await app.click('[role=dialog] [data-role=save]')
  s.expect(s.dialog().textContent.includes('温度要在 0 到 2 之间') && s.count('POST', 'models/settings') === 0, '温度越界：不发')
  await app.type(temperature, '0.5')
  s.host.failOnce('POST models/settings', 500, 'INTERNAL', '写不进状态文件')
  await app.click('[role=dialog] [data-role=save]')
  s.expect(s.dialog().textContent.includes('写不进状态文件') && s.dialog().querySelector('input').value === '小鲸鱼', '失败：弹窗留着，填的还在')
  await s.dump('保存失败')
  await app.type(s.dialog().querySelector('textarea'), '先想再写')
  await app.click('[role=dialog] [data-role=save]')
  s.equal(s.last('models/settings').body, { model: 'deepseek-v4.1-flash', patch: { label: '小鲸鱼', prompt: '先想再写', temperature: 0.5 } }, '一次存改过的几样')
  await s.exit()
  s.expect(s.dialog() === null && modelRow(app, 'deepseek-v4.1-flash').textContent.includes('小鲸鱼'), '存上了')
  await app.click(modelRow(app, 'gpt-6-codex').querySelector('.fsub-model-name'))
  s.expect(!s.dialog().textContent.includes('温度'), 'ChatGPT 不收温度：不画')
  await app.press('Escape')
  await s.exit()
  // 自己加的：上下文查不到，能填；太小宿主拒绝；两步删除。
  await app.click(modelRow(app, 'stealth-x').querySelector('.fsub-model-name'))
  await app.type(s.dialog().querySelectorAll('input')[1], '1000')
  await app.click('[role=dialog] [data-role=save]')
  s.expect(s.dialog().textContent.includes('上下文窗口至少要 65537'), '宿主的原话')
  await s.dump('自己加的')
  await app.click('[data-remove=opencode]')
  s.equal([app.need('[data-remove=opencode]').textContent, s.count('POST', 'models/custom')], ['再点一次删除', 0], '第一下只问')
  await app.click('[data-remove=opencode]')
  s.equal(s.last('models/custom').body, { provider: 'opencode', model: 'stealth-x', remove: true }, '第二下删')
  await s.exit()
  s.expect(app.$('.fsub-model-row[data-model=stealth-x]') === null, '没有了')
  // 添加：OpenCode 从线上清单挑；别家填 id。
  await app.click('[data-action=add-model]')
  s.equal([...s.dialog().querySelectorAll('select')].map((select) => [...select.options].map((option) => option.value)), [['chatgpt', 'opencode', 'kimi', 'grok'], ['mimo-v3']], '能加的几家；OpenCode 能加的')
  await s.dump('添加')
  await app.click('[role=dialog] [data-role=save]')
  s.equal(s.last('models/custom').body, { provider: 'opencode', model: 'mimo-v3' }, '加 OpenCode 的')
  await s.exit()
  s.expect(app.$('.fsub-model-row[data-model=mimo-v3] [data-badge=custom]') !== null, '列出来，标「自己加的」')
  await app.click('[data-action=add-model]')
  s.shows('线上清单里没有还没列出的模型')
  await app.choose('[role=dialog] select', 'kimi')
  await app.type(s.dialog().querySelectorAll('input')[0], 'k9')
  await app.click('[role=dialog] [data-role=save]')
  s.expect(s.dialog().textContent.includes('加 Kimi 的模型要填上下文'), 'Kimi 的没填上下文：宿主的原话')
  await app.choose('[role=dialog] select', 'grok')
  s.expect(app.need('[role=dialog] [data-role=save]').disabled, '没填 id 不能加')
  await app.type(s.dialog().querySelectorAll('input')[0], ' grok-6 ')
  await app.type(s.dialog().querySelectorAll('input')[1], '300000')
  await s.dump('添加 Grok 的')
  await app.click('[role=dialog] [data-role=save]')
  s.equal(s.last('models/custom').body, { provider: 'grok', model: 'grok-6', contextWindow: 300000 }, '加 Grok 的')
  await s.exit()
  // 新连接提供商：挑一家，接着就是现有的填 key 弹窗。
  await tabTo(app, 'providers')
  await app.click('[data-action=connect]')
  s.equal(app.$$('[data-connect]').length, 9, '每家每种登录方式一个按钮')
  await s.dump('新连接')
  await app.click('[data-connect="opencode:api-key"]')
  await s.exit()
  s.expect(s.dialog() !== null && s.dialog().querySelector('input[type=password]') !== null, '填 key 的弹窗')
  s.equal(app.need('.fsub-provider-page').getAttribute('data-provider'), 'opencode', '后面停在这一家')
  await s.dump('填 key')
  await app.press('Escape')
  await s.exit()
  s.expect(s.dialog() === null, '关了')
})

await scenario('47-models-jump', withModels({ panel: 'forge-subscription' }), async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('kimi')
  await app.click('[data-jump=kimi]')
  s.equal(app.selected, [MODELS_PANEL], '跳到模型页')
  await app.showPanel(MODELS_PANEL)
  s.equal([app.need('[role=tab][aria-selected=true]').getAttribute('data-tab'), app.need('.fsub-provider-page').getAttribute('data-provider')], ['providers', 'kimi'], '停在提供商标签的这一家')
  await s.dump('跳过来')
  await app.click('[data-jump=subscription]')
  s.equal(app.selected.at(-1), 'forge-subscription', '跳回去')
  await app.showPanel('forge-subscription')
  s.equal(app.need('.sbh-head h1').textContent, 'Kimi', '停在这一家的详情页')
  await app.showPanel(MODELS_PANEL)
  s.equal(app.need('[role=tab][aria-selected=true]').getAttribute('data-tab'), 'models', '平常进来是「模型」')
})
await scenario('47-models-no-layout', withModels({ panel: 'forge-subscription', layout: false }), async (s) => {
  const { app } = s
  await app.mount()
  await s.openDetail('kimi')
  s.equal(app.$$('[data-jump]').length, 0, '宿主的导航拿不到：不画跳转')
  await app.showPanel(MODELS_PANEL)
  await tabTo(app, 'providers')
  await app.click('.fsub-provider-row[data-provider=kimi]')
  s.equal(app.$$('[data-jump]').length, 0, '模型页上也不画')
})

await scenario('48-models-usage', withModels(), async (s) => {
  const { app } = s
  await app.mount()
  await tabTo(app, 'usage')
  const groups = () => app.$$('.fsub-usage-group > button').map((row) => [row.querySelector('strong').textContent, ...[...row.querySelectorAll('[data-cell]')].map((cell) => cell.textContent)])
  s.equal(s.host.calls.filter((call) => call.path === 'usage').map((call) => call.query), ['?days=1'], '先读今天')
  s.shows('从 2026-12-20 10:30 起')
  s.equal(groups(), [['DeepSeek', '42', '88%', '2'], ['Kimi', '15', '45.9%', '0'], ['Grok', '5', '查不到', '0']], '按次数排')
  const missing = () => app.$$('.fsub-usage-group > button').map((row) => row.querySelector('small')?.textContent ?? null)
  s.equal(missing(), [null, '1 次没报 token', null], '收起时系列行也写明有几次没报（一次都没报过的已经写了查不到）')
  await app.click('.fsub-usage-group[data-family=kimi] > button')
  s.equal(app.$$('.fsub-usage-model').map((row) => row.textContent), ['kimi-k3forge-kimi · 1 次没报 token1250%0', 'kimi-k3forge-opencode30%0'], '点开是各条路由')
  await s.dump('今天')
  await app.click(app.$$('.fsub-segments')[1].querySelectorAll('button')[1])
  s.equal(groups().map((row) => row.slice(0, 2)), [['DeepSeek', '1.05M'], ['Kimi', '119k'], ['Grok', '查不到']], '按 token 看：一次都没报过的写查不到')
  await app.click('.fsub-usage-group[data-family=kimi] > button')
  s.equal([app.$$('.fsub-usage-model').length, missing()], [0, [null, '1 次没报 token', null]], '收起着按 token 看：119k 旁边写明有一次没报')
  await s.dump('Tokens')
  await app.click(app.$$('.fsub-segments')[0].querySelectorAll('button')[2])
  s.shows('这段时间没有调用')
  s.equal(s.host.calls.filter((call) => call.path === 'usage').at(-1).query, '?days=30', '30 天')
  await s.dump('30 天没有')
})

// ── 结果 ────────────────────────────────────────────────────────────────

writeFileSync(join(outDir, 'index.txt'), [
  '# 面板渲染检查',
  '',
  '场景 ' + scenarios.length + ' 个，导出的状态 ' + dumps + ' 份，断言 ' + checks + ' 条，未通过 ' + failures.length + ' 条。',
  '',
  ...scenarios,
  ...(failures.length === 0 ? [] : ['', '## 未通过', ...failures.map((failure) => '未过：' + failure.scenario + ' / ' + failure.step + '：' + failure.message)]),
  '',
].join('\n'))

if (failures.length > 0) {
  print('')
  for (const failure of failures) print('未过：' + failure.scenario + ' / ' + failure.step + '\n    ' + failure.message.split('\n').join('\n    '))
}
print('')
print('场景 ' + scenarios.length + ' 个，导出的状态 ' + dumps + ' 份（' + outDir + '），断言 ' + checks + ' 条，未通过 ' + failures.length + ' 条。')
process.exit(failures.length === 0 ? 0 : 1)
