// 能机械检查的界面规则。三类：
//   checkStatic  —— 对 client/index.js 的源码与它交出的样式表
//   checkDom     —— 对渲染出来的面板的每一个状态（run.mjs 每导出一份大纲就查一遍）
//   checkOverlay —— 对浮动层的每一个状态：画了哪些小人、各在哪里、气泡摆在哪、气泡里的数字对不对
// 每个函数返回违规说明的列表；空列表就是通过。
import { readFileSync } from 'node:fs'
import { BASELINE, ORIGIN } from './env.mjs'

/** 关闭图标一类的字符：哪里都不许出现。 */
const CLOSE_GLYPHS = /[✕✖✗✘╳⨯×❌⊗]/u
/** 用户明确不要的字样与解释性小字。 */
const BANNED_PHRASES = ['查看详情', '每 60 秒', '自动刷新', '在终端里执行', '模型与供应商', '模型与提供商']
const KNOWN_ACTIONS = ['refresh', 'pin', 'unpin', 'enable', 'disable', 'rename', 'relogin', 'set-key', 'clear-cooldown', 'remove']
/** 原型样式里不带前缀的修饰类（只在 .fsub-root 下的选择器里出现）。 */
const MODIFIER_CLASSES = new Set(['label', 'pct', 'neutral', 'ghost', 'danger', 'warn', 'off', 'active', 'muted', 'ok', 'unknown', 'polish-detail', 'is-busy', 'cur', 'amt', 'bounce', 'is-grabbed', 'is-expanded', 'is-animating'])
const MASCOTS = ['whale', 'kimi', 'gpt', 'xiaoke', 'gemini', 'fox', 'grok']

/** 契约允许打开 / 做成链接的地址。 */
export function isAllowedUrl(raw) {
  let url
  try { url = new URL(raw) } catch { return false }
  return url.protocol === 'https:' || (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost'))
}

// ── 样式表 ──

/** 把一段 CSS 拆成规则；at 规则递归。没有字符串和注释（样式表里本来就没有）。 */
function parseCss(css, problems) {
  const rules = []
  let index = 0
  while (index < css.length) {
    const open = css.indexOf('{', index)
    if (open === -1) { if (css.slice(index).trim() !== '') problems.push('样式表末尾有不成规则的内容：' + css.slice(index, index + 60)); break }
    const prelude = css.slice(index, open).trim()
    let depth = 1
    let close = open + 1
    while (close < css.length && depth > 0) { if (css[close] === '{') depth += 1; else if (css[close] === '}') depth -= 1; close += 1 }
    if (depth !== 0) { problems.push('样式表花括号不配对：' + prelude); break }
    const body = css.slice(open + 1, close - 1)
    if (prelude.startsWith('@keyframes')) rules.push({ kind: 'keyframes', name: prelude.slice('@keyframes'.length).trim(), body })
    else if (prelude.startsWith('@')) rules.push({ kind: 'group', prelude, rules: parseCss(body, problems) })
    else rules.push({ kind: 'style', selectors: prelude.split(',').map((selector) => selector.trim()), body })
    index = close
  }
  return rules
}

/** 按顶层的分隔符拆（括号里的不算）。 */
function splitTop(value, separator) {
  const parts = []
  let depth = 0
  let from = 0
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === '(') depth += 1
    else if (value[index] === ')') depth -= 1
    else if (value[index] === separator && depth === 0) { parts.push(value.slice(from, index)); from = index + 1 }
  }
  parts.push(value.slice(from))
  return parts.map((part) => part.trim()).filter((part) => part !== '')
}

function checkStyleRule(rule, problems, context) {
  for (const selector of rule.selectors) {
    if (!selector.includes('.fsub-root')) problems.push('选择器没有挂在 .fsub-root 下：' + selector)
    for (const match of selector.matchAll(/\.([A-Za-z_][\w-]*)/g)) {
      const name = match[1]
      context.classes.add(name)
      if (!/^(fsub-|p-|sbh-)/.test(name) && !MODIFIER_CLASSES.has(name)) problems.push('样式表里有不认识的类名 .' + name + '（' + selector + '）')
    }
  }
  for (const declaration of splitTop(rule.body, ';')) {
    const colon = declaration.indexOf(':')
    if (colon === -1) { problems.push('不成声明：' + declaration); continue }
    const property = declaration.slice(0, colon).trim()
    const value = declaration.slice(colon + 1).trim()
    if (property.startsWith('--')) { context.defined.add(property); continue }
    for (const match of value.matchAll(/var\((--[\w-]+)/g)) context.used.add(match[1])
    if (/\blinear\b|\bsteps\(|\bease(-in|-out|-in-out)?\b(?!\))/.test(value) && (property.startsWith('transition') || property.startsWith('animation'))) {
      problems.push('过渡 / 动画用了线性或缺省曲线：' + rule.selectors.join(',') + ' { ' + declaration + ' }')
    }
    if (property === 'transition' || property === 'animation') {
      for (const part of splitTop(value.replace(/!important/, ''), ',')) {
        if (part === 'none') continue
        if (!part.includes('var(--p-ease)') && !part.includes('cubic-bezier(')) problems.push('过渡 / 动画没有写明非线性曲线：' + rule.selectors.join(',') + ' { ' + property + ':' + part + ' }')
        if (property === 'animation') { const name = part.split(/\s+/)[0]; context.animations.add(name) }
      }
    }
  }
}

function walkRules(rules, problems, context) {
  for (const rule of rules) {
    if (rule.kind === 'style') checkStyleRule(rule, problems, context)
    else if (rule.kind === 'group') walkRules(rule.rules, problems, context)
    else {
      context.keyframes.add(rule.name)
      if (!rule.name.startsWith('fsub-')) problems.push('动画名没有 fsub- 前缀：' + rule.name)
    }
  }
}

function checkCss(css, tokensFile) {
  const problems = []
  if (/\blinear\b/.test(css)) problems.push('样式表里出现了 linear')
  const context = { classes: new Set(), defined: new Set(), used: new Set(), animations: new Set(), keyframes: new Set() }
  walkRules(parseCss(css, problems), problems, context)
  const hostTokens = new Set(readFileSync(tokensFile, 'utf8').split('\n').map((line) => line.trim()))
  for (const token of context.used) {
    if (token.startsWith('--dsw-') || token.startsWith('--dsh-')) { if (!hostTokens.has(token)) problems.push('宿主主题里没有这个变量：' + token) }
    else if (!context.defined.has(token)) problems.push('用了没定义的变量：' + token)
  }
  for (const name of context.animations) if (!context.keyframes.has(name)) problems.push('动画 ' + name + ' 没有对应的 @keyframes')
  return { problems, classes: context.classes }
}

/**
 * 浮动层的样式里，渲染检查要倚仗的那几条。jsdom 不排版，气泡「与小人顶边 / 底边对齐」是这样成立的：
 * 小人的框是固定定位的 104×104，气泡绝对定位在这个框里，行内样式写 top:0 或 bottom:0（checkOverlay 查行内样式）。
 * 展开 / 收起、出现 / 消失有没有动画，同样只能从样式表里看。
 */
function checkFloatCss(css) {
  const problems = []
  const flat = (rules) => rules.flatMap((rule) => (rule.kind === 'group' ? flat(rule.rules) : rule.kind === 'style' ? [rule] : []))
  const rules = flat(parseCss(css, []))
  /** 这个选择器（原样）的全部声明。 */
  const declared = (selector) => {
    const found = {}
    for (const rule of rules) {
      if (!rule.selectors.includes(selector)) continue
      for (const declaration of splitTop(rule.body, ';')) found[declaration.slice(0, declaration.indexOf(':')).trim()] = declaration.slice(declaration.indexOf(':') + 1).trim()
    }
    return found
  }
  const want = (selector, property, test, what) => {
    const value = declared(selector)[property]
    if (value === undefined || !test(value)) problems.push('浮动层样式：' + selector + ' 的 ' + property + ' ' + what + '（实际 ' + (value ?? '没有写') + '）')
  }
  const is = (expected) => (value) => value === expected
  const has = (part) => (value) => value.includes(part)
  want('.fsub-root .sbh-float', 'position', is('fixed'), '应为 fixed')
  want('.fsub-root .sbh-float', 'width', is('104px'), '应为 104px')
  want('.fsub-root .sbh-float', 'height', is('104px'), '应为 104px')
  want('.fsub-root .sbh-float', 'pointer-events', is('none'), '应为 none（小人之外的地方不挡下面的界面）')
  want('.fsub-root .sbh-pet', 'width', is('104px'), '应为 104px')
  want('.fsub-root .sbh-pet', 'height', is('104px'), '应为 104px')
  want('.fsub-root .sbh-bubble', 'position', is('absolute'), '应为 absolute（气泡相对它的小人摆放）')
  want('.fsub-root .sbh-bubble', 'animation', has('fsub-bubble-in'), '应有出现的动画')
  want('.fsub-root .sbh-bubble[data-closing=true]', 'animation', has('fsub-bubble-out'), '应有退场的动画')
  want('.fsub-root .p-bubble-account-detail', 'grid-template-rows', is('0fr'), '收起时应为 0fr')
  want('.fsub-root .p-bubble-account-detail', 'transition', has('grid-template-rows'), '展开 / 收起没有过渡')
  want('.fsub-root .is-expanded .p-bubble-account-detail', 'grid-template-rows', is('1fr'), '展开时应为 1fr')
  want('.fsub-root .p-bubble-accounts', 'transition', has('max-height'), '展开 / 收起没有过渡')
  want('.fsub-root .sbh-pet-hit.is-grabbed', 'transform', has('scale(.92)'), '按住时应缩到 0.92')
  want('.fsub-root .sbh-pet-hit.bounce:not(.is-grabbed)', 'animation', has('fsub-pet-tap'), '应有点按回弹的动画')
  // 位置：平时直接到位（拖动要紧跟指针，窗口缩放时不追着窗口边晃）；只有刚松手贴边的那一下滑过去。
  if (declared('.fsub-root .sbh-float').transition !== undefined) problems.push('浮动层样式：.fsub-root .sbh-float 平时不该给位置加过渡（拖动会跟不上指针）')
  want('.fsub-root .sbh-float.fsub-settling', 'transition', (value) => /\bleft\b/.test(value) && /\btop\b/.test(value), '松手贴边应当滑过去（left 与 top 都要过渡）')
  // 账号标题行：放不下时先压短名字，右侧那几个字限宽并省略；哪种情形都不把这一行撑出气泡。
  want('.fsub-root .p-bubble-account-title', 'overflow', is('hidden'), '应为 hidden（这一行不许撑出气泡）')
  want('.fsub-root .p-bubble-account-title strong', 'min-width', is('0'), '应为 0（名字可以被压短）')
  want('.fsub-root .p-bubble-account-title strong', 'text-overflow', is('ellipsis'), '名字放不下时应省略')
  want('.fsub-root .p-bubble-account-metrics', 'max-width', has('calc(100% - '), '右侧那几个字应限宽（给名字留位置）')
  want('.fsub-root .p-bubble-account-metrics', 'text-overflow', is('ellipsis'), '放不下时应省略')
  want('.fsub-root .p-bubble-account-metrics', 'overflow', is('hidden'), '放不下时不应溢出')
  return problems
}

// ── 源码 ──

/**
 * @param {{ source: string, record: any, loaded: any[], leaked: string[], tokensFile: string }} input
 * @returns {{ problems: string[], css: string, classes: Set<string> }}
 */
export function checkStatic({ source, record, loaded, leaked, tokensFile }) {
  const problems = []
  if (loaded.length !== 1) problems.push('client/index.js 调用 window.__ModuleLoader__.load 的次数是 ' + loaded.length + '，应该恰好一次')
  if (leaked.length > 0) problems.push('client/index.js 往全局上加了东西：' + leaked.join(', '))
  const code = source.replace(/^(\s*\/\/[^\n]*\n)+/, '')
  if (!code.startsWith('window.__ModuleLoader__.load({')) problems.push('文件不是以 window.__ModuleLoader__.load({ 开头的单条语句')
  if (!/\}\)\s*$/.test(code)) problems.push('文件不是以 }) 结尾的单条语句')
  if (record.id !== '@forge/subscription') problems.push('模块 id 不是包名：' + record.id)

  const requires = [...source.matchAll(/\brequire\(\s*'([^']+)'\s*\)/g)].map((match) => match[1])
  for (const name of requires) if (!BASELINE.includes(name)) problems.push('require 了基线之外的模块：' + name)
  if (/\bimport\s*\(|\bimport\s+[\w{*]/.test(source)) problems.push('出现了 import')

  for (const pattern of [/dangerouslySetInnerHTML/, /\binnerHTML\b/, /\bouterHTML\b/, /insertAdjacentHTML/, /document\.write/, /\beval\s*\(/, /new Function\b/]) {
    if (pattern.test(source)) problems.push('源码里出现了 ' + pattern.source)
  }
  if (/\bconsole\s*\./.test(source)) problems.push('源码里有 console 调用（贴进来的代码和 key 不许进日志，干脆一条都不打）')
  if (/sessionStorage|indexedDB|document\.cookie/.test(source)) problems.push('用了契约之外的浏览器存储')
  const writes = [...source.matchAll(/localStorage\.setItem\(\s*([^,]+),/g)].map((match) => match[1].trim())
  if (writes.length !== 1 || writes[0] !== 'FLOAT_KEY') problems.push('localStorage 只该写浮动小人那一个键，实际写了：' + writes.join(' | '))
  if (!source.includes("'forge-subscription.float.v1'")) problems.push('浮动小人的存储键不是契约里的 forge-subscription.float.v1')
  if (CLOSE_GLYPHS.test(source)) problems.push('源码里有叉号一类的字符：' + source.match(CLOSE_GLYPHS)[0])
  for (const phrase of BANNED_PHRASES) if (source.includes("'" + phrase) || source.includes(phrase + "'")) problems.push('文案里有不该出现的字样：' + phrase)

  // 文案：两种语言的键一致；源码里按字面写的键都在字典里。
  const dictionaries = {}
  const fakeCtx = {
    effect: (run) => run(),
    locale: { register: (_namespace, dicts) => { Object.assign(dictionaries, dicts); return () => {} }, bind: () => (key) => key },
    slots: { inject: (_name, run) => run(), register: () => () => {} },
  }
  const registrations = []
  fakeCtx.slots.register = (spec) => { registrations.push(spec.name + ':' + (spec.key ?? spec.id)); return () => {} }
  const fakeReact = new Proxy({}, { get: (_target, key) => (key === 'createElement' ? () => ({}) : () => undefined) })
  const module = record.factory((name) => (name === 'react' ? fakeReact : name.endsWith('client-store') ? { createSnapshotStore: () => ({ getSnapshot: () => ({}), subscribe: () => () => {}, set: () => {} }) } : {}))
  module.apply(fakeCtx)
  if (JSON.stringify(module.inject) !== JSON.stringify(['slots', 'locale'])) problems.push('模块声明的依赖不是 [slots, locale]：' + JSON.stringify(module.inject))
  const zh = Object.keys(dictionaries.zh ?? {})
  const en = Object.keys(dictionaries.en ?? {})
  for (const key of zh) if (!en.includes(key)) problems.push('英文字典缺这个键：' + key)
  for (const key of en) if (!zh.includes(key)) problems.push('中文字典缺这个键：' + key)
  for (const match of source.matchAll(/\bt\(\s*'([^']+)'\s*[,)]/g)) if (!zh.includes(match[1])) problems.push('字典里没有这个键：' + match[1])
  for (const [key, value] of Object.entries({ ...dictionaries.zh, ...Object.fromEntries(Object.entries(dictionaries.en ?? {}).map(([name, value]) => ['en:' + name, value])) })) {
    if (CLOSE_GLYPHS.test(value)) problems.push('文案 ' + key + ' 里有叉号一类的字符')
    for (const phrase of BANNED_PHRASES) if (value.includes(phrase)) problems.push('文案 ' + key + ' 里有不该出现的字样：' + phrase)
  }

  // 注册：一个主面板、它的侧栏入口、浮动小人层（「模型与供应商」这一轮不做）。
  const expected = ['main:forge-subscription', 'sidebar.panellist:forge-subscription', 'shell.overlay:forge-subscription-mascot']
  if (JSON.stringify(registrations) !== JSON.stringify(expected)) problems.push('注册的东西不对：' + registrations.join(', ') + '（应为 ' + expected.join(', ') + '）')

  // 样式表：只有一张。
  const sheets = Object.keys(record.meta().stylesheets)
  if (sheets.length !== 1) problems.push('样式表应当只有一张，实际 ' + sheets.length + ' 张')
  const css = record.meta().stylesheets[sheets[0]].text({ asset: (reference) => reference })
  const sheet = checkCss(css, tokensFile)
  problems.push(...sheet.problems)
  problems.push(...checkFloatCss(css))
  // 源码里写的类名都应该是认识的（本文件自己的 fsub-，或带着样式搬来的 p- / sbh-）。
  for (const match of source.matchAll(/className:\s*'([^']+)'/g)) {
    for (const name of match[1].trim().split(/\s+/)) {
      if (name === '') continue
      if (!/^(fsub-|p-|sbh-)/.test(name) && !MODIFIER_CLASSES.has(name)) problems.push('源码里有不认识的类名：' + name)
    }
  }
  return { problems, css, classes: sheet.classes }
}

// ── 渲染结果 ──

const isNum = (value) => typeof value === 'number' && Number.isFinite(value)
const remainingOf = (window) => (isNum(window.remainingPercent) ? window.remainingPercent : isNum(window.usedPercent) ? Math.max(0, Math.min(100, 100 - window.usedPercent)) : null)
const mainTone = (value) => (value <= 15 ? 'danger' : value < 35 ? 'warn' : 'normal')
const detailTone = (value) => (value <= 15 ? 'danger' : value < 35 ? 'warn' : 'ok')

function sectionsOf(inventory, seriesId) {
  const providers = inventory?.providers ?? []
  const main = providers.find((entry) => entry.mascot === seriesId) ?? null
  const extras = providers.filter((entry) => entry.attributedTo === seriesId && entry !== main)
  return main === null ? extras : [main, ...extras]
}

/** 主页的一条窗口：读不到就不能有数字、不能有填充；读得到色调要按数值。 */
function checkMainWindow(element, window, where, problems) {
  const value = isNum(window.remainingPercent) ? window.remainingPercent : null
  const number = element.querySelector('.p-window-head [data-tone]')
  const fill = element.querySelector('.p-track i')
  if (value === null) {
    if (number !== null) problems.push(where + '：读不到的窗口写了数字「' + number.textContent + '」')
    if (fill !== null) problems.push(where + '：读不到的窗口画了填充')
    if (/\d\s*%/.test(element.querySelector('.p-window-head').textContent)) problems.push(where + '：读不到的窗口出现了百分比')
    return
  }
  if (number === null || fill === null) { problems.push(where + '：有读数的窗口没有画数字或填充'); return }
  if (number.getAttribute('data-tone') !== mainTone(value) || fill.getAttribute('data-tone') !== mainTone(value)) problems.push(where + '：色调应为 ' + mainTone(value))
}

/** 详情页的一条额度。 */
function checkGroup(element, value, where, problems) {
  const number = element.querySelector('.pct')
  const bar = element.querySelector('.sbh-bar')
  const fill = bar === null ? null : bar.querySelector('i')
  if (value === null) {
    if (number !== null) problems.push(where + '：读不到的额度写了数字「' + number.textContent + '」')
    if (fill !== null) problems.push(where + '：读不到的额度画了填充')
    if (/danger|warn/.test(element.className) || (bar !== null && /danger|warn/.test(bar.className))) problems.push(where + '：读不到的额度被标成了偏低 / 用尽')
    if (bar !== null && /\d/.test(bar.getAttribute('aria-label') ?? '')) problems.push(where + '：读不到的额度在 aria-label 里写了数字')
    return
  }
  if (number === null || fill === null) { problems.push(where + '：有读数的额度没有画数字或填充'); return }
  if (!element.classList.contains(detailTone(value))) problems.push(where + '：色调应为 ' + detailTone(value) + '，实际 ' + element.className)
}

/**
 * 面板和浮动层都要守的：文字（叉号、被点名的字样、漏出的字典键）、类名、链接、图片、按钮。
 * @param {Element} root 带 .fsub-root 的那个元素
 */
function checkSurface(root, dictionaryKeys, problems) {
  // 文字：不许有叉号、不许有被点名的字样、不许漏出字典的键。
  const strings = [root.textContent]
  for (const element of root.querySelectorAll('*')) for (const name of ['aria-label', 'title', 'placeholder', 'alt']) if (element.hasAttribute(name)) strings.push(element.getAttribute(name))
  for (const value of strings) {
    if (CLOSE_GLYPHS.test(value)) problems.push('出现了叉号一类的字符：' + value.match(CLOSE_GLYPHS)[0])
    for (const phrase of BANNED_PHRASES) if (value.includes(phrase)) problems.push('出现了不该有的字样：' + phrase)
  }
  for (const element of root.querySelectorAll('*')) {
    for (const node of element.childNodes) if (node.nodeType === 3 && dictionaryKeys.includes(node.textContent.trim()) && /[.]/.test(node.textContent)) problems.push('漏出了字典的键：' + node.textContent.trim())
    if (element.tagName === 'TITLE') problems.push('出现了 <title> 提示')
  }
  if (/\b(undefined|null|NaN|\[object Object\])\b/.test(root.textContent)) problems.push('文字里漏出了 undefined / null / NaN / [object Object]：' + root.textContent.match(/.{0,20}\b(undefined|null|NaN|\[object Object\])\b.{0,20}/)[0])

  // 类名：自己的 fsub-，或带着样式搬来的 p- / sbh-。
  for (const element of root.querySelectorAll('[class]')) {
    if (element.closest('svg')) continue
    for (const name of element.getAttribute('class').trim().split(/\s+/)) if (name !== '' && !/^(fsub-|p-|sbh-)/.test(name) && !MODIFIER_CLASSES.has(name)) problems.push('不认识的类名：' + name)
  }

  // 链接与图片：链接只许 https 或本机 http；图片只来自本插件的素材路由。
  for (const anchor of root.querySelectorAll('a')) {
    const href = anchor.getAttribute('href')
    if (href === null || !isAllowedUrl(href)) problems.push('链接指向了不允许的地址：' + href)
    if (anchor.getAttribute('target') === '_blank' && !/noopener/.test(anchor.getAttribute('rel') ?? '')) problems.push('新标签页的链接没有 rel=noopener：' + href)
  }
  for (const image of root.querySelectorAll('img')) {
    if (!String(image.getAttribute('src')).startsWith(ORIGIN + '/api/subscription/assets/')) problems.push('图片不是本插件的素材：' + image.getAttribute('src'))
  }

  // 按钮：都有名字，都是 type=button。
  for (const button of root.querySelectorAll('button')) {
    const name = (button.getAttribute('aria-label') ?? button.textContent).trim()
    if (name === '') problems.push('有按钮没有名字')
    if (button.getAttribute('type') !== 'button') problems.push('按钮没有写 type=button：' + name)
  }
}

/**
 * @param {{ container: Element, inventory: any, tabs: any[], events: any[], noise: string[], dictionaryKeys: string[] }} input
 */
export function checkDom({ container, inventory, tabs, events, noise, dictionaryKeys }) {
  const problems = []
  const root = container.querySelector('.fsub-root')
  if (root === null) return ['没有渲染出 .fsub-root']
  if (container.children.length !== 1) problems.push('面板的根元素不止一个')

  checkSurface(root, dictionaryKeys, problems)
  for (const event of events) {
    if (event.type === 'open' && event.url !== 'about:blank') problems.push('window.open 直接打开了 ' + event.url + '（应先开空白页，校验过链接再导过去）')
    if (event.type === 'navigate' && !isAllowedUrl(event.url)) problems.push('把标签页导向了不允许的地址：' + event.url)
  }
  for (const tab of tabs) if (tab.opener !== null) problems.push('开出去的标签页还留着 opener')

  // 详情页从不是弹窗；弹窗只用于登录和填 key。
  const detail = root.querySelector('.sbh-detail-page')
  if (detail !== null && detail.closest('[role=dialog]') !== null) problems.push('详情页被放进了弹窗')
  if (detail !== null && root.querySelector('.p-picker') !== null) problems.push('详情页没有替换掉主页（小人行还在）')

  // 「剩余 0%」只在真有读数是 0 时才可能出现。
  const zeros = (inventory?.providers ?? []).some((entry) => [...(entry.aggregate?.windows ?? []), ...entry.accounts.flatMap((account) => account.windows ?? [])].some((window) => remainingOf(window) === 0))
  if (!zeros && /剩余 0%/.test(root.textContent)) problems.push('没有任何读数是 0，页面上却写了「剩余 0%」')

  // 主页：大卡和汇总卡对照盘点逐条检查。
  const hero = root.querySelector('.p-hero')
  if (hero !== null && inventory) {
    const seriesId = hero.getAttribute('data-series')
    const expected = sectionsOf(inventory, seriesId).flatMap((entry) => entry.aggregate.windows.map((window) => ({ provider: entry, window })))
    const drawn = [...hero.querySelectorAll('.p-window')]
    if (drawn.length !== expected.length) problems.push('大卡 ' + seriesId + '：画了 ' + drawn.length + ' 条窗口，盘点里有 ' + expected.length + ' 条')
    else drawn.forEach((element, index) => checkMainWindow(element, expected[index].window, '大卡 ' + seriesId + ' 第 ' + (index + 1) + ' 条', problems))
    for (const entry of sectionsOf(inventory, seriesId)) if (typeof entry.reason === 'string' && entry.reason !== '' && !hero.textContent.includes(entry.reason)) problems.push('大卡 ' + seriesId + '：没有原样显示 ' + entry.id + ' 的原因「' + entry.reason + '」')
    if (/\b[5-9]\d{2,}%|剩余 -/.test(hero.textContent)) problems.push('大卡 ' + seriesId + '：百分比越界')
  }
  for (const card of inventory ? root.querySelectorAll('.p-summary') : []) {
    const seriesId = card.getAttribute('data-series')
    const sections = sectionsOf(inventory, seriesId)
    const main = sections[0]
    if (!main) { problems.push('汇总卡 ' + seriesId + '：盘点里没有这家'); continue }
    const state = main.state === 'available' || main.state === 'blocked' ? main.state : 'unknown'
    if (card.querySelector('.p-status').getAttribute('data-state') !== state) problems.push('汇总卡 ' + seriesId + '：圆点应为 ' + state)
    const value = card.querySelector('.p-summary-value')
    const tightest = main.aggregate.tightest
    if (!tightest || !isNum(tightest.remainingPercent)) {
      if (value.getAttribute('data-tone') === 'danger' || value.getAttribute('data-tone') === 'warn') problems.push('汇总卡 ' + seriesId + '：没有读数却标成了偏低 / 用尽')
      if (/剩余/.test(value.textContent)) problems.push('汇总卡 ' + seriesId + '：没有读数却写了「' + value.textContent + '」')
      if (main.aggregate.balances.length === 0 && typeof main.reason === 'string' && main.reason !== '' && !card.textContent.includes(main.reason)) problems.push('汇总卡 ' + seriesId + '：没有原样显示原因「' + main.reason + '」')
    } else if (value.getAttribute('data-tone') !== mainTone(tightest.remainingPercent)) {
      problems.push('汇总卡 ' + seriesId + '：色调应为 ' + mainTone(tightest.remainingPercent))
    }
  }
  if (hero !== null && inventory) {
    const cards = [...root.querySelectorAll('.p-summary')].map((card) => card.getAttribute('data-series'))
    const expected = MASCOTS.filter((id) => inventory.providers.some((entry) => entry.mascot === id))
    if (JSON.stringify(cards) !== JSON.stringify(expected)) problems.push('汇总卡的顺序 / 数量不对：' + cards.join(',') + '（应为 ' + expected.join(',') + '）')
    const picker = [...root.querySelectorAll('.p-choice')]
    if (picker.length !== 7) problems.push('小人行应有 7 个，实际 ' + picker.length)
    if (picker.filter((choice) => choice.getAttribute('aria-pressed') === 'true').length !== 1) problems.push('小人行应恰好选中一个')
  }

  // 详情页：登录入口只画盘点列出的方式，账号只画盘点列出的动作；额度逐条对照；原因原样出现。
  const page = root.querySelector('.polish-detail')
  if (page !== null && inventory) {
    const seriesId = page.getAttribute('data-series')
    const sections = sectionsOf(inventory, seriesId)
    const toolbars = [...page.querySelectorAll('.p-quota-toolbar')]
    if (toolbars.length !== sections.length) problems.push('详情页 ' + seriesId + '：画了 ' + toolbars.length + ' 家，盘点里归它的有 ' + sections.length + ' 家')
    const totals = [...page.querySelectorAll('.p-total-section')]
    sections.forEach((entry, index) => {
      const toolbar = toolbars[index]
      if (!toolbar) return
      if (toolbar.getAttribute('data-provider') !== entry.id) problems.push('详情页 ' + seriesId + '：第 ' + (index + 1) + ' 家应是 ' + entry.id)
      const drawn = [...toolbar.querySelectorAll('[data-method]')].map((button) => button.getAttribute('data-method'))
      const listed = entry.login?.canAdd ? entry.login.methods.map((method) => method.id) : []
      if (JSON.stringify(drawn) !== JSON.stringify(listed)) problems.push('详情页 ' + entry.id + '：登录入口画的是 [' + drawn.join(',') + ']，盘点列的是 [' + listed.join(',') + ']')
      if (toolbar.querySelectorAll('button:not([data-method])').length > 0) problems.push('详情页 ' + entry.id + '：工具条里有盘点没列的按钮')
      const total = totals[index]
      if (total) {
        const groups = [...total.querySelectorAll('.sbh-group')]
        if (groups.length !== entry.aggregate.windows.length) problems.push('详情页 ' + entry.id + '：总额度画了 ' + groups.length + ' 条，盘点里有 ' + entry.aggregate.windows.length + ' 条')
        else groups.forEach((group, row) => checkGroup(group, isNum(entry.aggregate.windows[row].remainingPercent) ? entry.aggregate.windows[row].remainingPercent : null, '详情页 ' + entry.id + ' 总额度第 ' + (row + 1) + ' 条', problems))
        if (typeof entry.reason === 'string' && entry.reason !== '' && !total.textContent.includes(entry.reason)) problems.push('详情页 ' + entry.id + '：没有原样显示原因「' + entry.reason + '」')
      }
      for (const account of entry.accounts) {
        const card = page.querySelector('[data-account="' + account.accountId + '"]')
        if (card === null) { problems.push('详情页 ' + entry.id + '：没有画账号 ' + account.accountId); continue }
        const where = '账号 ' + account.accountId
        const buttons = [...card.querySelectorAll('.sbh-acc-actions button')].map((button) => button.getAttribute('data-action'))
        const allowed = KNOWN_ACTIONS.filter((action) => account.actions.includes(action))
        if (JSON.stringify(buttons) !== JSON.stringify(allowed)) problems.push(where + '：动作画的是 [' + buttons.join(',') + ']，盘点列的是 [' + account.actions.join(',') + ']')
        const editing = card.querySelector('.fsub-rename') !== null
        const extra = [...card.querySelectorAll('button')].filter((button) => !button.hasAttribute('data-action') && !(editing && button.closest('.fsub-rename')))
        if (extra.length > 0) problems.push(where + '：有盘点没列的按钮「' + extra[0].textContent + '」')
        const groups = [...card.querySelectorAll('.sbh-group')]
        const windows = account.windows ?? []
        if (groups.length !== windows.length) problems.push(where + '：画了 ' + groups.length + ' 条额度，盘点里有 ' + windows.length + ' 条')
        else groups.forEach((group, row) => checkGroup(group, remainingOf(windows[row]), where + ' 第 ' + (row + 1) + ' 条', problems))
        if (typeof account.quotaError === 'string' && account.quotaError !== '' && !card.textContent.includes(account.quotaError)) problems.push(where + '：没有原样显示原因「' + account.quotaError + '」')
        const dot = card.querySelector('.sbh-dot')
        const cooling = typeof account.cooldownUntil === 'string' && Date.parse(account.cooldownUntil) > Date.now()
        const expectedDot = account.enabled === false ? 'off' : account.needsLogin || cooling ? 'warn' : account.state === 'blocked' ? 'danger' : account.state === 'available' ? '' : 'off'
        const actualDot = dot.className.replace('sbh-dot', '').trim()
        if (actualDot !== expectedDot) problems.push(where + '：状态点应为「' + (expectedDot || '绿') + '」，实际「' + (actualDot || '绿') + '」')
        if (account.state !== 'blocked' && /danger/.test(dot.className)) problems.push(where + '：不是用尽却标了红点')
      }
    })
    const cards = [...page.querySelectorAll('[data-account]')].map((card) => card.getAttribute('data-account'))
    const expected = sections.flatMap((entry) => entry.accounts.map((account) => account.accountId))
    if (JSON.stringify(cards) !== JSON.stringify(expected)) problems.push('详情页 ' + seriesId + '：账号卡是 [' + cards.join(',') + ']，盘点里是 [' + expected.join(',') + ']')
  }

  for (const line of noise) problems.push('渲染期间有输出：' + line)
  return problems
}

// ── 浮动层 ──

const PET = 104
const FLOAT_KEY = 'forge-subscription.float.v1'
const px = (value) => (typeof value === 'string' && /^-?\d+(\.\d+)?px$/.test(value) ? Number.parseFloat(value) : null)

/** 存储里的浮动小人状态，按契约 §5 解读：缺省只开 whale；不认识的 id、不成形的位置都不算。 */
export function floatStateOf(raw) {
  const fallback = { enabled: ['whale'], pos: {} }
  let saved
  try { saved = JSON.parse(raw) } catch { return fallback }
  if (saved === null || typeof saved !== 'object') return fallback
  const enabled = Array.isArray(saved.enabled) ? saved.enabled.filter((id, index, all) => MASCOTS.includes(id) && all.indexOf(id) === index) : fallback.enabled
  const pos = {}
  for (const id of MASCOTS) {
    const point = saved.pos?.[id]
    if (point && isNum(point.x) && isNum(point.y)) pos[id] = { x: point.x, y: point.y }
  }
  return { enabled, pos }
}

/** 小人左上角能待的范围：四边各留 8px。 */
const clampPet = (viewport, x, y) => ({
  x: Math.max(8, Math.min(Math.max(8, viewport.width - PET - 8), x)),
  y: Math.max(8, Math.min(Math.max(8, viewport.height - PET - 8), y)),
})

/** 小人该画在哪：存过位置就在那里（夹回窗口内），没存过就从右下角按打开的先后往上排（间隔 112）。 */
export function petPositionOf(state, viewport, id) {
  const saved = state.pos[id]
  if (saved) return clampPet(viewport, saved.x, saved.y)
  return clampPet(viewport, viewport.width - PET - 32, viewport.height - PET - 32 - state.enabled.indexOf(id) * 112)
}

/**
 * 气泡该怎么摆（用户定的规则）：横向在更宽敞的一侧；小人在窗口上半时顶边对齐小人顶边，在下半时底边对齐小人底边。
 * left 是窗口坐标。
 */
export function bubblePlacementOf(viewport, pos) {
  const width = Math.min(380, viewport.width - 24)
  const side = viewport.width - (pos.x + PET) > pos.x ? 'right' : 'left'
  const left = Math.max(12, Math.min(viewport.width - width - 12, side === 'right' ? pos.x + PET + 4 : pos.x - width - 12))
  const anchor = pos.y + PET / 2 < viewport.height / 2 ? 'top' : 'bottom'
  return { width, left, side, anchor, room: anchor === 'top' ? viewport.height - pos.y - 16 : pos.y + PET - 16 }
}

/** 气泡里一个账号的一条窗口：读不到就不能有数字、不能有填充、不能有色调；读得到色调要按数值。 */
function checkBubbleWindow(element, window, where, problems) {
  const value = remainingOf(window)
  const head = element.firstElementChild
  const number = head.querySelector('[data-tone]')
  const fill = element.querySelector('.p-bubble-track i')
  if (value === null) {
    if (number !== null) problems.push(where + '：读不到的窗口写了数字「' + number.textContent + '」')
    if (fill !== null) problems.push(where + '：读不到的窗口画了填充')
    if (/\d\s*%/.test(head.textContent)) problems.push(where + '：读不到的窗口出现了百分比')
    return
  }
  if (number === null || fill === null) { problems.push(where + '：有读数的窗口没有画数字或填充'); return }
  if (number.getAttribute('data-tone') !== mainTone(value) || fill.getAttribute('data-tone') !== mainTone(value)) problems.push(where + '：色调应为 ' + mainTone(value))
}

/** 气泡里的内容对照盘点。 */
function checkBubbleContent(bubble, id, inventory, problems) {
  const where = '气泡 ' + id
  const sections = sectionsOf(inventory, id)
  const summary = bubble.querySelector('.p-bubble-summary')
  const accounts = sections.flatMap((entry) => (Array.isArray(entry.accounts) ? entry.accounts : []).map((account) => ({ entry, account })))

  // 上半：各家的汇总，逐条对照；原因原样出现。
  const expected = sections.flatMap((entry) => entry.aggregate?.windows ?? [])
  const groups = [...summary.querySelectorAll('.sbh-group')]
  if (groups.length !== expected.length) problems.push(where + '：汇总画了 ' + groups.length + ' 条，盘点里有 ' + expected.length + ' 条')
  else groups.forEach((group, row) => checkGroup(group, isNum(expected[row].remainingPercent) ? expected[row].remainingPercent : null, where + ' 汇总第 ' + (row + 1) + ' 条', problems))
  for (const entry of sections) if (typeof entry.reason === 'string' && entry.reason !== '' && !summary.textContent.includes(entry.reason)) problems.push(where + '：没有原样显示 ' + entry.id + ' 的原因「' + entry.reason + '」')
  if (sections.length === 0 && !/未接入|Not connected/.test(summary.textContent)) problems.push(where + '：没有供应商的小人应写「未接入」')

  // 能不能展开，看有没有账号：没有账号就不是一个可以点开的东西。
  const expandable = summary.getAttribute('role') === 'button'
  if (expandable !== accounts.length > 0) problems.push(where + '：' + (accounts.length > 0 ? '有账号却不能展开' : '没有账号却做成了可展开的'))
  const expanded = bubble.classList.contains('is-expanded')
  if (expandable && (summary.getAttribute('aria-expanded') === 'true') !== expanded) problems.push(where + '：aria-expanded 与实际不符')

  // 下半：每个账号一行，顺序同盘点；展开的是它自己的窗口。
  const rows = [...bubble.querySelectorAll('.p-bubble-account')]
  const ids = rows.map((row) => row.getAttribute('data-account'))
  if (JSON.stringify(ids) !== JSON.stringify(accounts.map(({ account }) => account.accountId))) problems.push(where + '：账号行是 [' + ids.join(',') + ']，盘点里是 [' + accounts.map(({ account }) => account.accountId).join(',') + ']')
  else rows.forEach((row, index) => {
    const account = accounts[index].account
    const at = where + ' 账号 ' + account.accountId
    const title = row.querySelector('.p-bubble-account-title')
    const detail = row.querySelector('.p-bubble-account-detail')
    if ((title.getAttribute('aria-expanded') === 'true') !== expanded || (detail.getAttribute('aria-hidden') === 'false') !== expanded) problems.push(at + '：展开状态与气泡不一致')
    const windows = account.windows ?? []
    const drawn = [...detail.querySelectorAll('.p-bubble-window')]
    if (drawn.length !== windows.length) problems.push(at + '：画了 ' + drawn.length + ' 条窗口，盘点里有 ' + windows.length + ' 条')
    else drawn.forEach((element, line) => checkBubbleWindow(element, windows[line], at + ' 第 ' + (line + 1) + ' 条', problems))
    if (typeof account.quotaError === 'string' && account.quotaError !== '' && !detail.textContent.includes(account.quotaError)) problems.push(at + '：没有原样显示原因「' + account.quotaError + '」')
    // 收起时右侧那几个字：只许写读得到的窗口，最多两条。
    const known = windows.filter((window) => remainingOf(window) !== null)
    const percents = (title.querySelector('.p-bubble-account-metrics').textContent.match(/\d+(\.\d+)?%/g) ?? [])
    if (percents.length > Math.min(2, known.length)) problems.push(at + '：标题行写了 ' + percents.length + ' 个百分比，读得到的窗口只有 ' + known.length + ' 条')
    const shown = known.slice(0, 2).map((window) => (Number.isInteger(remainingOf(window)) ? String(remainingOf(window)) : remainingOf(window).toFixed(1)) + '%')
    if (JSON.stringify(percents) !== JSON.stringify(shown)) problems.push(at + '：标题行的百分比是 [' + percents.join(',') + ']，应为 [' + shown.join(',') + ']')
  })

  // 气泡里除了每个账号的标题行，没有别的按钮；没有链接。
  for (const button of bubble.querySelectorAll('button')) if (!button.classList.contains('p-bubble-account-title')) problems.push(where + '：气泡里有多余的按钮「' + button.textContent + '」')
  if (bubble.querySelector('a') !== null) problems.push(where + '：气泡里有链接')
}

/**
 * @param {{ overlay: Element, mounted: boolean, panelMounted: boolean, inventory: any, storage: string | null, viewport: { width: number, height: number }, dictionaryKeys: string[] }} input
 *   inventory：气泡里的内容要对照的盘点；null 表示这一步不对照（盘点还没到，或故意给了坏的）
 */
export function checkOverlay({ overlay, mounted, panelMounted, inventory, storage, viewport, dictionaryKeys }) {
  const problems = []
  if (!mounted) return overlay.children.length === 0 ? problems : ['浮动层没有挂，容器里却有东西']
  // 订阅页在前台：整层不画。
  if (panelMounted) return overlay.children.length === 0 ? problems : ['订阅页在前台时浮动小人应当不画，实际画了 ' + overlay.querySelectorAll('.sbh-float').length + ' 个']
  const root = overlay.firstElementChild
  if (root === null || overlay.children.length !== 1 || !root.classList.contains('fsub-root')) return ['浮动层的根元素不是恰好一个 .fsub-root']
  checkSurface(root, dictionaryKeys, problems)

  // 点浮动小人出来的是气泡，从来不是弹窗。
  if (root.querySelector('[role=dialog], [aria-modal], .sbh-modal') !== null) problems.push('浮动层里出现了弹窗')
  for (const element of root.querySelectorAll('[title]')) problems.push('浮动层里有提示小字（title）：' + element.getAttribute('title'))

  // 画了哪些、各在哪里：只看存储。
  const state = floatStateOf(storage)
  const floats = [...root.querySelectorAll('.sbh-float')]
  const drawn = floats.map((float) => float.getAttribute('data-mascot'))
  if (JSON.stringify(drawn) !== JSON.stringify(state.enabled)) problems.push('画的小人是 [' + drawn.join(',') + ']，存储里开着的是 [' + state.enabled.join(',') + ']')
  if (floats.some((float) => float.parentElement !== root)) problems.push('小人没有直接挂在浮动层的根元素下')
  let open = 0
  for (const float of floats) {
    const id = float.getAttribute('data-mascot')
    const where = '小人 ' + id
    const pos = { x: px(float.style.left), y: px(float.style.top) }
    if (pos.x === null || pos.y === null) { problems.push(where + '：没有写明位置'); continue }
    const hit = float.querySelector('.sbh-pet-hit')
    const image = float.querySelector('img.sbh-pet')
    if (hit === null || image === null) { problems.push(where + '：没有画出小人'); continue }
    const dragging = hit.classList.contains('is-grabbed') && String(image.getAttribute('src')).endsWith('/closed-char-' + id + '.png')
    const inside = clampPet(viewport, pos.x, pos.y)
    if (inside.x !== pos.x || inside.y !== pos.y) problems.push(where + '：位置 (' + pos.x + ',' + pos.y + ') 出了窗口')
    if (!dragging && state.enabled.includes(id)) {
      const expected = petPositionOf(state, viewport, id)
      if (expected.x !== pos.x || expected.y !== pos.y) problems.push(where + '：位置是 (' + pos.x + ',' + pos.y + ')，按存储应在 (' + expected.x + ',' + expected.y + ')')
    }
    const file = String(image.getAttribute('src')).split('/').pop()
    const allowed = ['thumb-char-' + id + '.png', 'idle-char-' + id + '.webp', ...(dragging ? ['closed-char-' + id + '.png'] : [])]
    if (!allowed.includes(file)) problems.push(where + '：这时不该用这张图 ' + file)
    const mirrored = pos.x + PET / 2 < viewport.width / 2
    if (image.style.transform !== 'scaleX(' + (mirrored ? -1 : 1) + ')') problems.push(where + '：在窗口' + (mirrored ? '左' : '右') + '半边，图片的朝向不对（' + image.style.transform + '）')
    if (image.hasAttribute('title')) problems.push(where + '：图片上有提示小字')

    const bubbles = [...float.querySelectorAll('.sbh-bubble')]
    if (bubbles.length > 1) problems.push(where + '：有不止一个气泡')
    const bubble = bubbles[0]
    if (!bubble) continue
    if (bubble.parentElement !== float) problems.push(where + '：气泡没有挂在它的小人下面')
    const closing = bubble.getAttribute('data-closing') === 'true'
    if (!closing) open += 1
    if ((hit.getAttribute('aria-expanded') === 'true') !== !closing) problems.push(where + '：小人的 aria-expanded 与气泡不符')
    // 摆法。气泡绝对定位在小人这个 104×104 的框里：top:0 就是顶边对齐，bottom:0 就是底边对齐。
    const placement = bubblePlacementOf(viewport, pos)
    const upper = pos.y + PET / 2 < viewport.height / 2
    const top = bubble.style.top
    const bottom = bubble.style.bottom
    if (upper && !(top === '0px' && bottom === '')) problems.push(where + '：小人在上半，气泡应与小人顶边对齐（top:0），实际 top=' + JSON.stringify(top) + ' bottom=' + JSON.stringify(bottom))
    if (!upper && !(bottom === '0px' && top === '')) problems.push(where + '：小人在下半，气泡应与小人底边对齐（bottom:0），实际 top=' + JSON.stringify(top) + ' bottom=' + JSON.stringify(bottom))
    if (bubble.getAttribute('data-anchor') !== placement.anchor) problems.push(where + '：气泡的对齐标记应为 ' + placement.anchor)
    const width = px(bubble.style.width)
    const left = px(bubble.style.left) === null ? null : px(bubble.style.left) + pos.x
    if (width !== placement.width) problems.push(where + '：气泡宽 ' + bubble.style.width + '，应为 ' + placement.width + 'px')
    if (left !== placement.left) problems.push(where + '：气泡左边在 ' + left + '，应在 ' + placement.left)
    else {
      const roomLeft = pos.x
      const roomRight = viewport.width - (pos.x + PET)
      const onRight = left >= pos.x + PET
      const onLeft = left + width <= pos.x
      if (roomRight > roomLeft && roomRight >= width + 16 && !onRight) problems.push(where + '：右边更宽敞，气泡却没有放在右边')
      if (roomLeft >= roomRight && roomLeft >= width + 24 && !onLeft) problems.push(where + '：左边更宽敞，气泡却没有放在左边')
      if (left < 12 || left + width > viewport.width - 12) problems.push(where + '：气泡横向出了窗口')
    }
    if (bubble.getAttribute('data-side') !== placement.side) problems.push(where + '：气泡的左右标记应为 ' + placement.side)
    const limit = px(bubble.style.maxHeight)
    if (limit === null) problems.push(where + '：气泡没有限高')
    else if (limit > Math.max(168, placement.room)) problems.push(where + '：气泡最高能长到 ' + limit + 'px，这个方向上只有 ' + placement.room + 'px')
    const list = bubble.querySelector('.p-bubble-accounts')
    if (list !== null) {
      const expanded = bubble.classList.contains('is-expanded')
      const cap = px(list.style.maxHeight)
      if (!expanded && cap !== 168) problems.push(where + '：收起时账号区应最多露出 168px，实际 ' + list.style.maxHeight)
      if (expanded && (cap === null || cap <= 168)) problems.push(where + '：展开后账号区没有放开高度（' + list.style.maxHeight + '）')
    }
    if (inventory) checkBubbleContent(bubble, id, inventory, problems)
  }
  if (open > 1) problems.push('同时开着 ' + open + ' 个气泡')

  // 「剩余 0%」只在真有读数是 0 时才可能出现。
  const zeros = (inventory?.providers ?? []).some((entry) => [...(entry.aggregate?.windows ?? []), ...(Array.isArray(entry.accounts) ? entry.accounts : []).flatMap((account) => account.windows ?? [])].some((window) => window && remainingOf(window) === 0))
  if (!zeros && /剩余 0%|\b0% left/.test(root.textContent)) problems.push('没有任何读数是 0，气泡里却写了「剩余 0%」')
  if (!zeros && /(^|[^\d.])0%/.test(root.textContent)) problems.push('没有任何读数是 0，气泡里却出现了 0%')
  return problems
}

export { FLOAT_KEY }
