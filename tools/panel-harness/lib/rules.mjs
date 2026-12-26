// 能机械检查的界面规则。三类：
//   checkStatic  —— 对 client/index.js 的源码与它交出的样式表
//   checkDom     —— 对渲染出来的面板的每一个状态（run.mjs 每导出一份大纲就查一遍）
//   checkOverlay —— 对浮动层的每一个状态：画了哪些小人、各在哪里、气泡摆在哪、气泡里的数字对不对
// 每个函数返回违规说明的列表；空列表就是通过。
import { readFileSync } from 'node:fs'
import { BASELINE, ORIGIN } from './env.mjs'
import { HINTS } from './host.mjs'

/** 关闭图标一类的字符：哪里都不许出现。 */
const CLOSE_GLYPHS = /[✕✖✗✘╳⨯×❌⊗]/u
/** 用户明确不要的字样与解释性小字。 */
const BANNED_PHRASES = ['查看详情', '每 60 秒', '自动刷新', '在终端里执行', '模型与供应商']
/**
 * 用户改掉了的说法（owner-decisions 2026-11-26 第二轮）：「新登录」换成一种方式一个按钮（「重新登录」里的那三个字不算）；
 * 旧读数只写「N 前」，不带「旧读数」三个字。
 */
const BANNED_PATTERNS = [/(?<!重)新登录/, /New sign-in/, /旧读数/, /\bStale\b/]
/** 「读数旧了」的提醒只许是一个时间（多久之前）；不知道多久时写「待刷新」。 */
// 读数旧了的提醒：只写多久之前，至少「1 分钟前」（不写「刚刚」：警示色配「刚刚」自相矛盾）。
const AGE_TEXT = /^([1-9]\d* 分钟前|[1-9]\d* 小时前|[1-9]\d* 天前|[1-9]\d* min ago|[1-9]\d* h ago|[1-9]\d* d ago|待刷新|Needs refresh)$/
/** 要重新登录（key 被拒）的那几个字，两种语言。 */
const RELOGIN_TEXT = /^(重新登录|Sign in again|需更换 key|Key rejected)$/
/** 登录方式按种类的按钮名（契约 §1 的表）：中文、英文。 */
const KIND_LABELS = { oauth: ['OAuth 登录', 'OAuth sign-in'], device: ['设备码登录', 'Device code sign-in'], token: ['长期 token', 'Long-lived token'], 'api-key': ['添加 API key', 'Add API key'] }
/** 实验性的方式在按钮名后面标出来。 */
const EXPERIMENTAL_MARK = /（实验性）$| \(experimental\)$/
/** 以前「只读的旧账号」那枚徽章（经官方 codex 登录的 ChatGPT 账号，2026-11-27 退役）：哪张卡上都不该再有。 */
const READ_ONLY = ['只读', 'Read-only']
/** 池的小标题上的两种徽章：实验性、不自动换号。 */
const POOL_EXPERIMENTAL = ['实验性', 'Experimental']
const POOL_NO_ROTATION = ['不自动换号', 'No auto-switching']
/** 红色：主页的 --p-danger、详情页的 error-primary、气泡的 #e45151。 */
const REDS = ['var(--p-danger)', 'var(--dsw-alias-state-error-primary)', '#e45151']
const WARNS = ['var(--p-warn)', 'var(--dsw-alias-state-warn-primary)', '#e59c18']
/** 账号动作的先后（原型：停用 / 启用 → 设为当前 → 重新登录 → 清除冷却 → 移除；刷新、重命名、换 key 是契约多出来的）。 */
const KNOWN_ACTIONS = ['refresh', 'enable', 'disable', 'pin', 'unpin', 'rename', 'relogin', 'set-key', 'clear-cooldown', 'remove']
const LOGIN_ENDED = ['authorized', 'failed', 'cancelled', 'expired']
/** 原型样式里不带前缀的修饰类（只在 .fsub-root 下的选择器里出现）。 */
const MODIFIER_CLASSES = new Set(['label', 'pct', 'neutral', 'ghost', 'danger', 'warn', 'off', 'active', 'muted', 'ok', 'unknown', 'polish-detail', 'is-busy', 'cur', 'amt', 'bounce', 'is-grabbed', 'is-expanded', 'is-animating'])
const LOGIN_KINDS = ['oauth', 'device', 'token', 'api-key']
const KIND_BY_ID = { oauth: 'oauth', device: 'device', token: 'token', 'api-key': 'api-key' }
/** 一种登录方式的种类（同宿主 core/ids.js 的 loginKindOf：写了 kind 就用它，否则按 id 认，认不出是 null）。 */
const kindOfMethod = (method) => (LOGIN_KINDS.includes(method?.kind) ? method.kind : Object.prototype.hasOwnProperty.call(KIND_BY_ID, method?.id) ? KIND_BY_ID[method.id] : null)
/** 金额带币种符号（气泡、充值 / 赠金）：负号在符号前面。 */
/**
 * 余额的先后照原型（dsRows / dsPrimary）：金额最大的正数排第一，其余照盘点的顺序；一笔正数都没有就照盘点的顺序。
 * @template T @param {T[]} list @param {(entry: T) => number} amountOf
 */
function moneyOrder(list, amountOf) {
  let primary = null
  for (const entry of list) if (amountOf(entry) > 0 && (primary === null || amountOf(entry) > amountOf(primary))) primary = entry
  return primary === null ? list : [primary, ...list.filter((entry) => entry !== primary)]
}
const signed = (amount, unit) => (amount < 0 ? '-' : '') + (unit === 'USD' ? '$' : unit === 'CNY' ? '¥' : '') + Math.abs(amount).toFixed(2)
const MASCOTS = ['whale', 'kimi', 'gpt', 'xiaoke', 'gemini', 'fox', 'grok']
/**
 * 「主动换号」开关（契约 §2 POST /providers/auto-switch）：只画在这个设置此刻真改变插件行为的几家，旁边一句话说它做什么（中文、英文）。
 * kimi 是 key 池的全局切号（host/auto-switch.js：只在明确的额度用尽时换池的当前 key）；grok、chatgpt 是选号引擎
 * （core/selection.js：开着时，出内容之前遇到明确的额度用尽，在别的账号上重发这一次，当前号不动；grok 没有池，chatgpt 只在同一个池里换）。
 * grok、chatgpt 的那句话还得照实说开关两种情形都一样的老规矩：额度用尽或登录失效、还在冷却的号被之后的请求跳过，落到别的号上（契约 §1）。
 * 别家的这个设置插件自己的路由都不看：不许画。账号全在不自动换号的池（rotation none）里时这个设置也不起作用：不许画。
 */
const ROTATION_LABEL = ['主动换号', 'Auto-switch']
const ROTATION_KEY_NOTE = ['额度用尽时，把当前 key 换成下一把；别的失败都不换。', 'When the quota runs out, make the next key current. Nothing else switches keys.']
const ROTATION_REQUEST_NOTE = ['开着时：额度用尽，这一次请求换这家的另一个账号重发。开关开着关着都一样：额度用尽或登录失效、还在冷却的号，之后的请求跳过它，用这家别的号。', 'When on: if the quota runs out, that request is resent on another account of this provider. On or off: an account still cooling down after its quota ran out or its sign-in failed is skipped by later requests, which use another account of this provider.']
const ROTATION_POOL_NOTE = ['开着时：额度用尽，这一次请求换同一个池里的另一个账号重发。开关开着关着都一样：额度用尽或登录失效、还在冷却的号，之后的请求跳过它，用同一个池里别的号。', 'When on: if the quota runs out, that request is resent on another account in the same pool. On or off: an account still cooling down after its quota ran out or its sign-in failed is skipped by later requests, which use another account in the same pool.']
/** 有 key 池的几家：照「当前 key」起步，自动换的是当前 key。 */
const KEY_POOLS = ['kimi', 'opencode']
const ROTATION_NOTES = { opencode: ROTATION_KEY_NOTE, kimi: ROTATION_KEY_NOTE, grok: ROTATION_REQUEST_NOTE, chatgpt: ROTATION_POOL_NOTE }
const UNKNOWN_TEXT = ['查不到', 'Unknown']
/**
 * 「最近切号」（契约 §4 GET /switches）：只在有 key 池的几家（kimi、opencode）；最近 10 条、新的在上；名字照宿主给的账号名字（label），账号已经不在了写「已移除」，
 * 之前没有当前号写「无」；原因只有那五种字样，认不出来的写「查不到」。
 */
const SWITCH_LOG_PROVIDERS = KEY_POOLS
const SWITCH_LOG_ROWS = 10
const SWITCH_TITLE = ['最近切号', 'Recent switches']
const SWITCH_NONE = ['无', 'None']
const SWITCH_REMOVED = ['已移除', 'Removed']
const SWITCH_REASONS = { quota: ['额度用尽', 'Quota exhausted'], manual: ['手动', 'Manual'], newKey: ['新 key', 'New key'], onlyKey: ['唯一的 key', 'Only key'], onlyAccount: ['唯一的账号', 'Only account'] }
/** 一条切号记录该写哪个原因（SWITCH_REASONS 的键；认不出来是 null，页面上写「查不到」）。 */
function switchReasonOf(entry) {
  if (entry.by === 'panel' || entry.by === 'leader') return 'manual'
  if (entry.by === 'login') return 'newKey'
  if (entry.by === 'auto' && entry.reason === 'quota-exhausted') return 'quota'
  if (entry.by === 'auto' && entry.reason === 'only-key') return 'onlyKey'
  if (entry.by === 'auto' && entry.reason === 'only-account') return 'onlyAccount'
  return null
}
/** 切号记录里的一头该写的字（两种语言的候选）。 */
const switchSideOf = (side) => (side === null ? SWITCH_NONE : typeof side?.label === 'string' && side.label !== '' ? [side.label] : side?.label === null ? SWITCH_REMOVED : UNKNOWN_TEXT)
/** 本地「月-日 时:分」（同面板）。 */
const dayClockOf = (ms) => { const date = new Date(ms); const pad = (value) => String(value).padStart(2, '0'); return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) }
/** 像凭据引用名的字样（KIMI_CODING_API_KEY、KIMI_CODING_API_KEY_2……）。 */
const REF_LIKE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_KEY(?:_\d+)?\b/g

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
  // 0% 一律红（owner-decisions 2026-11-26 第二轮）：条的填充只按数值上色，样式表里不该再有把填充画成灰色的规则。
  for (const rule of rules) for (const selector of rule.selectors) {
    if (/(\.p-track|\.sbh-bar|\.p-bubble-track)\b[^,]*\bi\b/.test(selector) && /unknown/.test(selector)) problems.push('条的填充有一条灰色的规则（0% 一律红，读不到的不画填充）：' + selector)
  }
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

// ── 层叠：渲染出来的元素上，某个属性最后是哪条规则说了算 ──
//
// jsdom 不排版，也不模拟 :hover；这里按 CSS 的规矩自己算：选择器特异性，再看先后。:hover 用一个属性代替（悬停的元素
// 和它的祖先都算在 :hover 里），:focus-visible / :active / :focus 一律不匹配，带 ::before 一类伪元素的选择器跳过，
// @media / @container 里的规则跳过（只看缺省宽度、不减少动画时的样子）。

/** 选择器的特异性，写成一个数：id × 10000 + 类 / 属性 / 伪类 × 100 + 类型。:not(x) 按 x 算。 */
function specificity(selector) {
  const expanded = selector.replace(/:not\(([^()]*)\)/g, ' $1 ')
  const ids = (expanded.match(/#[\w-]+/g) ?? []).length
  const classes = (expanded.match(/\.[\w-]+|\[[^\]]*\]|:(?!:)[\w-]+(\([^)]*\))?/g) ?? []).length
  const residue = expanded.replace(/\[[^\]]*\]/g, ' ').replace(/::?[\w-]+(\([^)]*\))?/g, ' ').replace(/[.#][\w-]+/g, ' ')
  const types = (residue.match(/[a-z][\w-]*/gi) ?? []).length
  return ids * 10000 + classes * 100 + types
}

/** flex 简写 → 三个分量。 */
function flexParts(value) {
  const tokens = value.trim().split(/\s+/)
  if (tokens.length === 1 && tokens[0] === 'none') return { 'flex-grow': '0', 'flex-shrink': '0', 'flex-basis': 'auto' }
  if (tokens.length === 1 && tokens[0] === 'auto') return { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': 'auto' }
  const numbers = tokens.filter((token) => /^\d+(\.\d+)?$/.test(token))
  const basis = tokens.find((token) => !/^\d+(\.\d+)?$/.test(token)) ?? '0%'
  return { 'flex-grow': numbers[0] ?? '1', 'flex-shrink': numbers[1] ?? '1', 'flex-basis': basis }
}

/** 四边简写取某一边。 */
function sideOf(value, side) {
  const parts = splitTop(value, ' ')
  const index = { top: 0, right: 1, bottom: 2, left: 3 }[side]
  const pick = [[0, 0, 0, 0], [0, 1, 0, 1], [0, 1, 2, 1], [0, 1, 2, 3]][Math.min(parts.length, 4) - 1]
  return parts[pick[index]]
}

/** 一个属性可以由哪些声明给出：[声明的属性名, 从声明值里取出这个属性的办法]。 */
function sourcesOf(property) {
  if (property === 'background') return [['background', (value) => value], ['background-color', (value) => value]]
  if (property.startsWith('flex-') && property !== 'flex-direction' && property !== 'flex-wrap') return [['flex', (value) => flexParts(value)[property]], [property, (value) => value]]
  if (property.startsWith('margin-')) return [['margin', (value) => sideOf(value, property.slice(7))], [property, (value) => value]]
  if (property === 'row-gap' || property === 'column-gap') return [['gap', (value) => splitTop(value, ' ')[property === 'row-gap' ? 0 : 1] ?? splitTop(value, ' ')[0]], [property, (value) => value]]
  return [[property, (value) => value]]
}

const INHERITED = new Set(['line-height', 'font-size', 'letter-spacing', 'white-space', 'color'])

/**
 * @param {string} css 插件交出的整张样式表
 * @returns {{ resolve: (element: Element, property: string, options?: { hover?: Element[] }) => { value: string, selector: string } | null }}
 *   resolve：这个元素上这个属性的胜出值（会继承的属性没写就往上找）；一条都没有时是 null
 */
export function createCascade(css) {
  const rules = []
  let order = 0
  const walk = (list) => {
    for (const rule of list) {
      if (rule.kind !== 'style') continue
      const declarations = splitTop(rule.body, ';').map((declaration) => [declaration.slice(0, declaration.indexOf(':')).trim(), declaration.slice(declaration.indexOf(':') + 1).replace(/!important/, '').trim()])
      for (const selector of rule.selectors) {
        if (selector.includes('::')) continue
        const testable = selector.replace(/:hover/g, '[data-cascade-hover]').replace(/:(focus-visible|focus|active)/g, '[data-cascade-never]')
        rules.push({ selector, testable, specificity: specificity(selector), order: order++, declarations })
      }
    }
  }
  walk(parseCss(css, []))
  const matches = (element, rule) => { try { return element.matches(rule.testable) } catch { return false } }
  function own(element, property) {
    let best = null
    for (const rule of rules) {
      if (!matches(element, rule)) continue
      for (const [name, read] of sourcesOf(property)) {
        for (const [declared, value] of rule.declarations) {
          if (declared !== name) continue
          const resolved = read(value)
          if (resolved === undefined) continue
          if (best === null || rule.specificity > best.specificity || (rule.specificity === best.specificity && rule.order >= best.order)) best = { value: resolved, selector: rule.selector, specificity: rule.specificity, order: rule.order }
        }
      }
    }
    return best
  }
  return {
    resolve(element, property, options = {}) {
      const hovered = []
      for (const target of options.hover ?? []) for (let node = target; node !== null && node.nodeType === 1; node = node.parentElement) { node.setAttribute('data-cascade-hover', ''); hovered.push(node) }
      try {
        for (let node = element; node !== null && node.nodeType === 1; node = node.parentElement) {
          const found = own(node, property)
          if (found !== null) return { value: found.value, selector: found.selector }
          if (!INHERITED.has(property)) return null
        }
        return null
      } finally {
        for (const node of hovered) node.removeAttribute('data-cascade-hover')
      }
    },
  }
}

/**
 * 渲染出来的样子里，几处靠层叠才成立的规矩（都对照原型的样式表；jsdom 不排版，只能这样查）：
 *   主按钮悬停仍是墨色底（不能被通用的悬停底色盖掉，否则白字落在浅灰上）；任何按钮悬停时白字都配墨色底；
 *   一行里「输入框 + 按钮」时输入框的弹性基准是 0（原型 flex:1），按钮不收缩、不折行（中文按钮不会挤成两行）；
 *   链接 / 设备码那两行是竖排、拉满、间距 6px；详情页与弹窗的标题字距 -.5px；工具条里的小标题底边距 10px；
 *   浮动层（气泡）不继承面板的字号和 1.5 行高；为零的余额变淡；条的填充从不是灰的，标成用尽的是红的（0% 一律红）；
 *   「重新登录」是红字；工具条上的登录按钮不收缩、不折行；编辑框收起有退场动画。
 * @param {Element} root
 * @param {ReturnType<typeof createCascade>} cascade
 */
export function checkCascade(root, cascade, problems) {
  const value = (element, property, options) => cascade.resolve(element, property, options)?.value ?? null
  const describe = (element) => element.tagName.toLowerCase() + (element.className ? '.' + String(element.className).trim().split(/\s+/).join('.') : '') + (element.textContent ? '「' + element.textContent.trim().slice(0, 20) + '」' : '')
  for (const button of root.querySelectorAll('button')) {
    if (button.disabled) continue
    const background = value(button, 'background', { hover: [button] })
    const color = value(button, 'color', { hover: [button] })
    if (button.matches('.sbh-btn.p-action-primary') && background !== 'var(--p-ink)') problems.push('主按钮悬停时底色是 ' + background + '（应仍是 var(--p-ink)）：' + describe(button))
    if (color === 'var(--p-surface)' && background !== 'var(--p-ink)') problems.push('按钮悬停时白字配的底色是 ' + background + '：' + describe(button))
  }
  for (const row of root.querySelectorAll('.sbh-flow-row:not(.fsub-stack), .fsub-rename')) {
    for (const child of row.children) {
      if (child.matches('input.sbh-input')) {
        const basis = value(child, 'flex-basis')
        if (!/^0(%|px)?$/.test(basis ?? '')) problems.push('一行里的输入框弹性基准是 ' + basis + '（应为 0，按钮才不会被挤窄）：' + describe(row))
      }
      if (child.matches('button')) {
        if (value(child, 'flex-shrink') !== '0') problems.push('一行里的按钮会被压窄（flex-shrink 是 ' + value(child, 'flex-shrink') + '）：' + describe(child))
        if (value(child, 'white-space') !== 'nowrap') problems.push('一行里的按钮会折行（white-space 是 ' + value(child, 'white-space') + '）：' + describe(child))
      }
    }
  }
  for (const row of root.querySelectorAll('.sbh-flow-row.fsub-stack')) {
    const got = ['flex-direction', 'align-items', 'gap'].map((property) => value(row, property))
    if (JSON.stringify(got) !== JSON.stringify(['column', 'stretch', '6px'])) problems.push('链接 / 设备码那一行应是竖排、拉满、间距 6px，实际 ' + JSON.stringify(got) + '：' + describe(row))
  }
  for (const title of root.querySelectorAll('.sbh-head h1, .p-page-head h1')) {
    if (value(title, 'letter-spacing') !== '-.5px') problems.push('标题字距是 ' + value(title, 'letter-spacing') + '（原型 -.5px）：' + describe(title))
  }
  for (const label of root.querySelectorAll('.p-quota-toolbar h2.p-total-label')) {
    if (value(label, 'margin-bottom') !== '10px') problems.push('工具条小标题的底边距是 ' + value(label, 'margin-bottom') + '（原型 10px）：' + describe(label))
  }
  for (const bubble of root.querySelectorAll('.sbh-bubble')) {
    for (const property of ['line-height', 'font-size']) {
      const found = cascade.resolve(bubble, property)
      if (found !== null && !['normal', 'inherit'].includes(found.value)) problems.push('气泡继承了 ' + property + ':' + found.value + '（来自 ' + found.selector + '；原型的气泡随宿主正文）')
    }
  }
  for (const amount of root.querySelectorAll('.sbh-money.muted')) if (value(amount, 'opacity') !== '.5') problems.push('为零的余额没有变淡：' + describe(amount))
  // 条的填充：有填充就有读数，不许是灰的；标成用尽 / 偏低的要真是红的（0% 一律红，读数旧了也是）。
  for (const fill of root.querySelectorAll('.p-track i, .sbh-bar i, .p-bubble-track i')) {
    const background = value(fill, 'background')
    if (background === null || /tertiary|secondary/.test(background)) problems.push('有读数的条画成了灰色（' + background + '）：' + describe(fill.closest('.p-window, .sbh-group, .p-bubble-window') ?? fill))
    const danger = fill.matches('[data-tone=danger]') || fill.closest('.sbh-bar.danger') !== null
    if (danger && !REDS.includes(background)) problems.push('用尽 / 偏低的条不是红色（' + background + '）：' + describe(fill.closest('.p-window, .sbh-group, .p-bubble-window') ?? fill))
  }
  // 带色调的字（「剩余 N%」、汇总卡的大字、提醒）：标成 danger 的要真是红的，标成 warn 的要真是警示色——
  // 主页、详情页、气泡上半的汇总、气泡里展开的账号都一样（0% 一律红，读数旧了也是）。
  for (const element of root.querySelectorAll('[data-tone=danger]:not(i), [data-tone=warn]:not(i), .sbh-group.danger .pct, .sbh-group.warn .pct')) {
    const tone = element.hasAttribute('data-tone') ? element.getAttribute('data-tone') : element.closest('.sbh-group.danger') !== null ? 'danger' : 'warn'
    const color = value(element, 'color')
    if (tone === 'danger' && !REDS.includes(color)) problems.push('标成用尽 / 偏低的字不是红的（color 是 ' + color + '）：' + describe(element))
    if (tone === 'warn' && !WARNS.includes(color)) problems.push('标成警示的字不是警示色（color 是 ' + color + '）：' + describe(element))
  }
  // 「重新登录」的提醒是红字。
  for (const line of root.querySelectorAll('.fsub-flags > [data-tone=danger], .p-summary-sub[data-tone=danger]')) {
    if (value(line, 'color') !== 'var(--p-danger)') problems.push('「重新登录」的提醒不是红字（color 是 ' + value(line, 'color') + '）：' + describe(line))
  }
  for (const badge of root.querySelectorAll('.sbh-badge.danger')) {
    if (value(badge, 'color') !== 'var(--dsw-alias-state-error-primary)') problems.push('红色徽章的字不是红的（color 是 ' + value(badge, 'color') + '）：' + describe(badge))
  }
  // 工具条上一种方式一个按钮：不收缩、不折行（820 宽时也不挤成两行）。
  for (const button of root.querySelectorAll('.p-quota-actions > button')) {
    if (value(button, 'flex-shrink') !== '0') problems.push('工具条上的登录按钮会被压窄（flex-shrink 是 ' + value(button, 'flex-shrink') + '）：' + describe(button))
    if (value(button, 'white-space') !== 'nowrap') problems.push('工具条上的登录按钮会折行（white-space 是 ' + value(button, 'white-space') + '）：' + describe(button))
  }
  for (const editor of root.querySelectorAll('.fsub-rename[data-closing=true]')) {
    if (!/fsub-leave/.test(value(editor, 'animation') ?? '')) problems.push('重命名编辑框收起时没有退场动画')
  }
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
    for (const pattern of BANNED_PATTERNS) if (pattern.test(value)) problems.push('文案 ' + key + ' 里有用户改掉了的说法：' + value.match(pattern)[0])
  }

  // 注册：两个主面板（订阅与余额、模型与提供商）、各自的侧栏入口、浮动小人层。
  const expected = ['main:forge-subscription', 'sidebar.panellist:forge-subscription', 'main:forge-subscription-models', 'sidebar.panellist:forge-subscription-models', 'shell.overlay:forge-subscription-mascot']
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
const scopeOf = (window) => (typeof window.scope === 'string' && window.scope !== '' ? window.scope : null)
const accountsOf = (entry) => (Array.isArray(entry?.accounts) ? entry.accounts.filter((account) => account && typeof account.accountId === 'string') : [])
/** 还没有任何账号。 */
const zeroAccounts = (entry) => accountsOf(entry).length === 0
/** 账号全停用了。 */
const allDisabled = (entry) => !zeroAccounts(entry) && accountsOf(entry).every((account) => account.enabled === false)
const hasReason = (entry) => typeof entry.reason === 'string' && entry.reason !== ''
const addMethods = (entry) => (entry.login?.canAdd === true && Array.isArray(entry.login.methods) ? entry.login.methods.filter((method) => method && typeof method.id === 'string' && method.id !== '') : [])

/** 账号在页面上的名字：别名，没有别名是 id。 */
const namesOf = (account) => [account.label || account.accountId]

// ── 账号池（契约 §1 Pool、§2「设为当前」） ──

/** 这家的账号池；没有池的供应商是空表。 */
const poolsOfEntry = (entry) => (Array.isArray(entry?.pools) ? entry.pools.filter((pool) => pool && typeof pool.id === 'string' && pool.id !== '') : [])
const hasPool = (account) => typeof account.pool === 'string' && account.pool !== ''
/** 这个号该不该带「当前」：在池里的看它那个池的 current（置顶且启用的恰好那一个），别的看 pinned。 */
function currentExpected(entry, account) {
  const pool = hasPool(account) ? poolsOfEntry(entry).find((candidate) => candidate.id === account.pool) : undefined
  if (pool !== undefined && (pool.current === null || typeof pool.current === 'string')) return pool.current === account.accountId
  return account.pinned === true
}
/**
 * 详情页上这家的账号怎么排：两个以上的池里有账号、或有账号的池里有不自动换号的，按池分组——每个池一个小标题、按盘点里池的先后；
 * 否则照盘点的顺序、没有小标题。有账号不在任何列出的池里（宿主不该这样给）：不分组、照盘点的顺序全画出来，一个也不藏。
 * @returns {{ order: any[], heads: any[] }}
 */
function poolLayout(entry) {
  const accounts = accountsOf(entry)
  const pools = poolsOfEntry(entry).filter((pool) => accounts.some((account) => account.pool === pool.id))
  if (pools.length < 2 && !pools.some((pool) => pool.rotation === 'none')) return { order: accounts, heads: [] }
  if (accounts.some((account) => !poolsOfEntry(entry).some((pool) => pool.id === account.pool))) return { order: accounts, heads: [] }
  return { order: pools.flatMap((pool) => accounts.filter((account) => account.pool === pool.id)), heads: pools }
}

// ── Kimi 的 key 池：forge-kimi 每个请求都从池的 current 起步（契约 §1 Pool） ──

const NO_CURRENT_FLAG = ['没有当前 key', 'No current key']
const NO_CURRENT_NOTE = (route) => ['没有当前 key：' + route + ' 的请求都会失败，选一把点「设为当前」', 'No current key: every ' + route + ' request fails. Pick a key and choose Make current.']
/** kimi 的 key 池没有当前 key（盘点明说 current 是 null），池里却有启用的 key：forge-kimi 的请求都会失败。 */
function noCurrentKey(entry) {
  if (!KEY_POOLS.includes(entry?.id)) return false
  const pool = poolsOfEntry(entry).find((candidate) => candidate.id === 'key')
  return pool !== undefined && pool.current === null && accountsOf(entry).some((account) => account.pool === 'key' && account.enabled !== false)
}
const clockOf = (ms) => { const date = new Date(ms); const pad = (value) => String(value).padStart(2, '0'); return pad(date.getHours()) + ':' + pad(date.getMinutes()) }
const CURRENT_QUOTA_NOTE = (time) => ['当前 key 额度用尽：冷却到 ' + time + ' 之前，请求落到下一把；当前 key 不动', 'The current key is out of quota: until ' + time + ', requests go to the next key; the current key stays.']
const CURRENT_EXHAUSTED_NOTE = ['当前 key 额度用尽：请求落到下一把；当前 key 不动', 'The current key is out of quota: requests go to the next key; the current key stays.']
/**
 * 开着「主动换号」、池的当前 key（启用的）只因额度不能用：额度冷却还没到点（取最晚的那一刻），或新鲜读数显示用尽（state blocked）。
 * 请求落到下一把、当前 key 不动（host/key-pool.js）。回冷却结束的毫秒；只是读数显示用尽是 null；不是这种情形 undefined。
 */
function currentKeyQuotaOut(entry) {
  if (!KEY_POOLS.includes(entry?.id) || entry.autoSwitch !== true) return undefined
  const pool = poolsOfEntry(entry).find((candidate) => candidate.id === 'key')
  if (pool === undefined || typeof pool.current !== 'string') return undefined
  const current = accountsOf(entry).find((account) => account.accountId === pool.current && account.enabled !== false)
  if (current === undefined) return undefined
  const until = (Array.isArray(current.cooldowns) ? current.cooldowns : []).filter((cooldown) => cooldown?.reason === 'QUOTA_EXCEEDED').map((cooldown) => Date.parse(cooldown.until)).filter((ms) => Number.isFinite(ms) && ms > Date.now())
  if (until.length > 0) return Math.max(...until)
  return current.state === 'blocked' ? null : undefined
}
/** Kimi 页上账号卡上面那几行该有的：[{ id, tone, texts }]（texts：中文、英文）。 */
function routeNotesExpected(entry) {
  const notes = []
  // 宿主说 forge-kimi 此刻用不了（routeStatus，契约 §1）：照它的原因写；载入中、可用都不写。
  const status = entry?.routeStatus
  if (status?.state === 'unavailable') {
    const route = typeof status.route === 'string' && status.route !== '' ? status.route : entry.id
    const reasons = typeof status.reason === 'string' && status.reason !== '' ? [status.reason, status.reason] : UNKNOWN_TEXT
    notes.push({ id: 'route-unavailable', tone: 'danger', texts: [route + ' 不可用：' + reasons[0], route + ' is unavailable: ' + reasons[1]] })
  }
  if (noCurrentKey(entry)) notes.push({ id: 'no-current', tone: 'danger', texts: NO_CURRENT_NOTE('forge-' + entry.id) })
  const quotaOut = currentKeyQuotaOut(entry)
  if (quotaOut !== undefined) notes.push({ id: 'current-quota', tone: 'warn', texts: quotaOut === null ? CURRENT_EXHAUSTED_NOTE : CURRENT_QUOTA_NOTE(clockOf(quotaOut)) })
  return notes
}

/**
 * 主页上一家该有的提醒：读数是旧的（一条，警示色，只写多久之前）；每个要重新登录 / key 被拒的启用账号各一条（红字）；
 * Kimi 的 key 池没有当前 key 时一条（红字）。
 */
function flagsExpected(entry) {
  const enabled = accountsOf(entry).filter((account) => account.enabled !== false)
  const stale = enabled.some((account) => account.quotaSource === 'stale') || entry.aggregate?.stale === true
  return { stale: stale ? 1 : 0, relogin: enabled.filter((account) => account.needsLogin === true).map(namesOf), noCurrent: noCurrentKey(entry) }
}

/** 一组提醒（大卡的 .fsub-flags、汇总卡的 .p-summary-sub[data-tone]）对照 flagsExpected。 */
function checkFlags(lines, entry, where, problems) {
  const expected = flagsExpected(entry)
  const warn = lines.filter((line) => line.getAttribute('data-tone') === 'warn')
  const danger = lines.filter((line) => line.getAttribute('data-tone') === 'danger')
  if (warn.length !== expected.stale) problems.push(where + '：读数旧了的提醒画了 ' + warn.length + ' 条，应为 ' + expected.stale + ' 条')
  for (const line of warn) if (!AGE_TEXT.test(line.textContent)) problems.push(where + '：读数旧了的提醒应只写多久之前，实际「' + line.textContent + '」')
  const noCurrent = danger.filter((line) => NO_CURRENT_FLAG.includes(line.textContent))
  if (noCurrent.length !== (expected.noCurrent ? 1 : 0)) problems.push(where + '：「' + NO_CURRENT_FLAG[0] + '」的红字提醒画了 ' + noCurrent.length + ' 条，应为 ' + (expected.noCurrent ? 1 : 0) + ' 条（Kimi 的 key 池没有当前 key、池里有启用的 key 时才有）')
  if (danger.length - noCurrent.length !== expected.relogin.length) problems.push(where + '：要重新登录的红字提醒画了 ' + (danger.length - noCurrent.length) + ' 条，应为 ' + expected.relogin.length + ' 条')
  for (const names of expected.relogin) {
    if (!danger.some((line) => names.some((name) => line.textContent.startsWith(name + ' · ')) && RELOGIN_TEXT.test(line.textContent.split(' · ').at(-1)))) problems.push(where + '：没有红字写出「' + names[0] + ' · 重新登录」')
  }
  const other = lines.filter((line) => !['warn', 'danger'].includes(line.getAttribute('data-tone')))
  if (other.length > 0) problems.push(where + '：提醒的色调不对：' + other.map((line) => line.getAttribute('data-tone')).join(','))
}

/** 冷却按本地时钟都已结束（宿主给了冷却时刻的前提下）：「清除冷却」不该再画。 */
function cooldownOver(account) {
  const times = [account.cooldownUntil, ...(Array.isArray(account.cooldowns) ? account.cooldowns.map((entry) => entry?.until) : [])].filter((value) => typeof value === 'string').map((value) => Date.parse(value)).filter(Number.isFinite)
  return times.length > 0 && times.every((ms) => ms <= Date.now())
}

function sectionsOf(inventory, seriesId) {
  const providers = inventory?.providers ?? []
  const main = providers.find((entry) => entry.mascot === seriesId) ?? null
  const extras = providers.filter((entry) => (entry.attributedMascots ?? [entry.attributedTo]).includes(seriesId) && entry !== main)
  return main === null ? extras : [main, ...extras]
}

/** 主页两种卡与气泡画的几家：自己那家没有账号、归来的有账号时只画归来的（名下有额度就不写「未接入」）。详情页照 sectionsOf。 */
function quotaOf(inventory, seriesId) {
  const sections = sectionsOf(inventory, seriesId)
  return zeroAccounts(sections[0] ?? {}) && sections.slice(1).some((entry) => !zeroAccounts(entry)) ? sections.slice(1) : sections
}
/** 当头写「未接入」只限名下一个账号都没有的小人。 */
function checkConnected(element, inventory, seriesId, where, problems) {
  if (sectionsOf(inventory, seriesId).some((entry) => !zeroAccounts(entry)) && /^(未接入|Not connected)$/.test(element?.textContent ?? '')) problems.push(where + '：名下有账号，却写着「未接入」')
}

const MASCOT_NAMES = { whale: 'DeepSeek', kimi: 'Kimi', gpt: 'Codex', xiaoke: 'Claude', gemini: 'Gemini', fox: 'GLM', grok: 'Grok' }
/** 归到几个小人名下的同一家：每一处都写明是同一份、还显示在谁名下；只在一处的、自己的那家不写。 */
function checkShared(element, inventory, seriesId, where, problems) {
  const expected = sectionsOf(inventory, seriesId).filter((entry) => entry.mascot !== seriesId).map((entry) => {
    const others = MASCOTS.filter((id) => id !== seriesId && (entry.attributedMascots ?? []).includes(id)).map((id) => MASCOT_NAMES[id])
    return others.length === 0 ? null : [entry.id, '同一份 ' + entry.name + ' 额度，也显示在 ' + others.join('、') + ' 名下', 'Same ' + entry.name + ' quota, also shown under ' + others.join(', ')]
  }).filter((entry) => entry !== null)
  const notes = [...element.querySelectorAll('[data-shared]')]
  if (notes.length !== expected.length || notes.some((note, index) => note.getAttribute('data-shared') !== expected[index][0] || !expected[index].slice(1).includes(note.textContent))) {
    problems.push(where + '：「同一份额度」应写 [' + expected.map((entry) => entry[1]).join('；') + ']，实际 [' + notes.map((note) => note.textContent).join('；') + ']')
  }
}

/** 主页的一条窗口：读不到就不能有数字、不能有填充；读得到色调只按数值（0% 一律红，读数旧了也是）。 */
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
  const tone = mainTone(value)
  if (number.getAttribute('data-tone') !== tone || fill.getAttribute('data-tone') !== tone) problems.push(where + '：色调应为 ' + tone + '，实际 ' + number.getAttribute('data-tone') + ' / ' + fill.getAttribute('data-tone'))
}

/** 详情页（和气泡上半）的一条额度：色调只按数值。 */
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
  const tone = detailTone(value)
  const barTone = tone === 'warn' || tone === 'danger' ? tone : null
  if (!element.classList.contains(tone) || (barTone !== null && !bar.classList.contains(barTone)) || (barTone !== null && !number.classList.contains(barTone))) problems.push(where + '：色调应为 ' + tone + '，实际 ' + element.className + ' / ' + bar.className + ' / ' + number.className)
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
    for (const pattern of BANNED_PATTERNS) if (pattern.test(value)) problems.push('出现了用户改掉了的说法：' + value.match(pattern)[0])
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
 * 一家在详情页上的「主动换号」与「最近切号」（这一家的那一段 part：从它的工具条到下一家的工具条）。
 * @param {any} entry 盘点里的这一家 @param {Element[]} part @param {any[] | null} switches 假宿主此刻 GET /switches 会回的表（不知道是 null）
 */
/**
 * Kimi 页上 forge-kimi 的情形（.fsub-route-notes）：只在该有时画，一处；在总额度下面、账号卡上面；一句一行，句子、色调照 routeNotesExpected。
 * @param {any} entry @param {Element[]} part
 */
function checkRouteNotes(entry, part, problems) {
  const where = '详情页 ' + entry.id
  const blocks = part.filter((node) => node.classList.contains('fsub-route-notes'))
  const expected = routeNotesExpected(entry)
  if (blocks.length !== (expected.length > 0 ? 1 : 0)) { problems.push(where + '：forge-kimi 的情形画了 ' + blocks.length + ' 处，应为 ' + (expected.length > 0 ? 1 : 0) + ' 处（应有的：' + (expected.map((note) => note.id).join('、') || '无') + '）'); return }
  const block = blocks[0]
  if (block === undefined) return
  const firstCard = part.findIndex((node) => node.matches('[data-account], .fsub-pool-head'))
  const total = part.findIndex((node) => node.classList.contains('p-total-section'))
  if ((firstCard !== -1 && part.indexOf(block) > firstCard) || part.indexOf(block) < total) problems.push(where + '：forge-kimi 的情形应在总额度下面、账号卡上面')
  const lines = [...block.querySelectorAll('.fsub-route-note')]
  const got = lines.map((line) => line.getAttribute('data-note'))
  if (JSON.stringify(got) !== JSON.stringify(expected.map((note) => note.id))) { problems.push(where + '：forge-kimi 的情形是 [' + got.join(',') + ']，应为 [' + expected.map((note) => note.id).join(',') + ']'); return }
  lines.forEach((line, index) => {
    const note = expected[index]
    if (note === undefined) return
    if (!note.texts.includes(line.textContent)) problems.push(where + '：forge-kimi 的情形「' + note.id + '」应写「' + note.texts[0] + '」，实际「' + line.textContent + '」')
    if (line.getAttribute('data-tone') !== note.tone) problems.push(where + '：forge-kimi 的情形「' + note.id + '」的色调应为 ' + note.tone + '，实际 ' + line.getAttribute('data-tone'))
  })
}

function checkRotationAndLog(entry, part, switches, problems) {
  const where = '详情页 ' + entry.id
  const hasAccounts = !zeroAccounts(entry)
  const cardsAt = part.map((node, index) => (node.matches('[data-account], .fsub-pool-head') ? index : -1)).filter((index) => index !== -1)
  const lastCard = cardsAt.length === 0 ? -1 : cardsAt.at(-1)

  // 「主动换号」：只在 ROTATION_NOTES 的几家、有照它换号的账号时画，一处；在账号下面；名字、开关、那句话；开关的状态照盘点的 autoSwitch。
  // 照它换号的账号：kimi 是 key 池里的 key；grok、chatgpt 是插件原生登录的号（API key 账号不走插件的路由）；不自动换号的池里的号都不算。
  const toggles = part.filter((node) => node.classList.contains('fsub-rotation'))
  const rotating = accountsOf(entry).some((account) => poolsOfEntry(entry).find((pool) => pool.id === account.pool)?.rotation !== 'none' && (KEY_POOLS.includes(entry.id) || account.origin !== 'credential'))
  const wantToggle = rotating && Object.prototype.hasOwnProperty.call(ROTATION_NOTES, entry.id)
  if (toggles.length !== (wantToggle ? 1 : 0)) problems.push(where + '：「主动换号」画了 ' + toggles.length + ' 处，应为 ' + (wantToggle ? 1 : 0) + ' 处（只画在这个设置真改变插件行为的 ' + Object.keys(ROTATION_NOTES).join('、') + '，而且这家有照它换号的账号）')
  for (const toggle of toggles.slice(0, 1)) {
    if (toggle.getAttribute('data-provider') !== entry.id) problems.push(where + '：「主动换号」的 data-provider 是 ' + toggle.getAttribute('data-provider'))
    if (part.indexOf(toggle) < lastCard) problems.push(where + '：「主动换号」应在账号（池）的下面')
    const label = toggle.querySelector('.fsub-rotation-label')?.textContent ?? null
    if (!ROTATION_LABEL.includes(label)) problems.push(where + '：「主动换号」的名字是「' + label + '」，应为「' + ROTATION_LABEL[0] + '」')
    const note = toggle.querySelector('.fsub-rotation-note')?.textContent ?? null
    const notes = ROTATION_NOTES[entry.id] ?? []
    if (!notes.includes(note)) problems.push(where + '：「主动换号」旁边那句话应为「' + notes[0] + '」，实际「' + note + '」')
    const switchEl = toggle.querySelector('[role=switch]')
    const unknown = toggle.querySelector('.fsub-rotation-unknown')
    // 开关显示的是这家自己存的值（autoSwitchOwn），不是与总闸一起算出来的生效值（autoSwitch）。
    const own = entry.autoSwitchOwn ?? entry.autoSwitch
    if (typeof own === 'boolean') {
      if (switchEl === null) problems.push(where + '：盘点给了 autoSwitch，却没有画开关')
      else {
        if (switchEl.getAttribute('aria-busy') !== 'true' && switchEl.getAttribute('aria-checked') !== String(own)) problems.push(where + '：「主动换号」开关是 ' + switchEl.getAttribute('aria-checked') + '，盘点里是 ' + own)
        if (!(switchEl.getAttribute('aria-label') ?? '').includes(entry.name)) problems.push(where + '：「主动换号」开关的名字里没有这家的名字：' + switchEl.getAttribute('aria-label'))
      }
      if (unknown !== null) problems.push(where + '：盘点给了 autoSwitch，却写了「查不到」')
    } else {
      // 查不到就是查不到：不画成关着的开关。
      if (switchEl !== null) problems.push(where + '：盘点里没有 autoSwitch（查不到），却画了开关（' + switchEl.getAttribute('aria-checked') + '）')
      if (unknown === null || !UNKNOWN_TEXT.includes(unknown.textContent) || unknown.getAttribute('data-tone') !== 'unknown') problems.push(where + '：盘点里没有 autoSwitch，应写「查不到」')
    }
  }

  // 「最近切号」：只在有 key 池的几家、有账号时；有记录就画（还没读到时是「读取中…」，读不到时是原话加「重试」），没有记录不画。
  const logs = part.filter((node) => node.classList.contains('fsub-switch-log'))
  const records = (switches ?? []).filter((record) => record?.provider === entry.id)
  const allowed = hasAccounts && SWITCH_LOG_PROVIDERS.includes(entry.id)
  if (!allowed && logs.length > 0) problems.push(where + '：不该有「最近切号」（只在有 key 池的几家、有账号时画）')
  if (allowed && logs.length > 1) problems.push(where + '：「最近切号」画了 ' + logs.length + ' 处')
  if (allowed && logs.length === 0 && switches !== null && records.length > 0) problems.push(where + '：有 ' + records.length + ' 条切号记录，却没有画「最近切号」')
  for (const log of allowed ? logs.slice(0, 1) : []) {
    const state = log.getAttribute('data-state')
    if (part.indexOf(log) < lastCard || (toggles.length > 0 && part.indexOf(log) < part.indexOf(toggles[0]))) problems.push(where + '：「最近切号」应在账号（池）与「主动换号」的下面')
    if (!SWITCH_TITLE.includes(log.querySelector('h2')?.textContent ?? null)) problems.push(where + '：「最近切号」的标题不对：' + log.querySelector('h2')?.textContent)
    const rows = [...log.querySelectorAll('.fsub-switch-row')]
    if (state === 'loading') {
      if (rows.length > 0) problems.push(where + '：「最近切号」还在读取，却列了 ' + rows.length + ' 条')
      if (!/读取中…|Loading…/.test(log.textContent)) problems.push(where + '：「最近切号」还没读到，应写「读取中…」')
      continue
    }
    if (state === 'error') {
      if (log.querySelector('.sbh-err[role=alert]') === null) problems.push(where + '：「最近切号」读不到，没有写出原因（红字）')
      if (![...log.querySelectorAll('button')].some((button) => ['重试', 'Retry'].includes(button.textContent))) problems.push(where + '：「最近切号」读不到，没有「重试」')
    } else if (state !== 'ready') problems.push(where + '：「最近切号」的 data-state 是 ' + state)
    if (state === 'ready' && records.length === 0) problems.push(where + '：没有切号记录，却画了「最近切号」')
    if (switches === null) continue
    // 最近 10 条，新的在上；每条：时刻、「从 → 到」、原因。
    const expected = records.slice(-SWITCH_LOG_ROWS).reverse()
    if (state === 'ready' && rows.length !== expected.length) { problems.push(where + '：「最近切号」列了 ' + rows.length + ' 条，应为 ' + expected.length + ' 条（最近的 ' + SWITCH_LOG_ROWS + ' 条）'); continue }
    rows.forEach((row, index) => {
      const record = expected[index]
      if (record === undefined) return
      const at = row.querySelector('.fsub-switch-at')?.textContent ?? null
      const atMs = typeof record.at === 'string' ? Date.parse(record.at) : NaN
      const wantAt = Number.isFinite(atMs) ? [dayClockOf(atMs)] : UNKNOWN_TEXT
      if (!wantAt.includes(at)) problems.push(where + '：「最近切号」第 ' + (index + 1) + ' 条的时刻应为「' + wantAt[0] + '」，实际「' + at + '」（新的在上）')
      const move = row.querySelector('.fsub-switch-move')?.textContent ?? null
      const wanted = switchSideOf(record.from).flatMap((from) => switchSideOf(record.to).map((to) => from + ' → ' + to))
      if (!wanted.includes(move)) problems.push(where + '：「最近切号」第 ' + (index + 1) + ' 条应写「' + wanted[0] + '」，实际「' + move + '」')
      const reason = row.querySelector('.fsub-switch-reason')?.textContent ?? null
      const key = switchReasonOf(record)
      const wantReason = key === null ? UNKNOWN_TEXT : SWITCH_REASONS[key]
      if (!wantReason.includes(reason)) problems.push(where + '：「最近切号」第 ' + (index + 1) + ' 条的原因应为「' + wantReason[0] + '」，实际「' + reason + '」')
    })
    // 原因只有那五种字样（或「查不到」）。
    for (const reason of log.querySelectorAll('.fsub-switch-reason')) if (![...Object.values(SWITCH_REASONS).flat(), ...UNKNOWN_TEXT].includes(reason.textContent)) problems.push(where + '：「最近切号」的原因只许是那五种字样，出现了「' + reason.textContent + '」')
    // 不出现账号记录里没有的引用名：像引用名的字样只许是某个账号现在的名字（名字就是引用名的旧记录照原样显示）。
    const names = new Set([...accountsOf(entry).map((account) => account.label), ...(switches ?? []).flatMap((record) => [record?.from?.label, record?.to?.label])].filter((name) => typeof name === 'string'))
    for (const match of log.textContent.matchAll(REF_LIKE)) if (!names.has(match[0])) problems.push(where + '：「最近切号」里出现了账号记录里没有的引用名「' + match[0] + '」')
  }
}

/** 「模型与提供商」页上一定没有的控件（模型页的计划 1.5：没有真作用的一律不画）。 */
const NO_SUCH_CONTROL = /搜索提供商|图像生成|首选账号|速度档|额外参数|换号策略|差额|趋势|自填地址|Use balance|余额/
const MODEL_TABS = ['models', 'providers', 'global', 'usage']
const TRAINING_TEXT = ['内容会用于训练', 'Content is used for training']
const READ_ONLY_KEY = ['由 DSH 自己的路由提供，只读', 'Served by DSH’s own route; view only']
const READ_ONLY_RUNTIME = ['没有接进 DSH 的模型选择器，只读', 'Not in the DSH model picker; view only']
/**
 * 「模型与提供商」页：四个标签恰好选中一个；每个模型一行、画的控件照目录（只读的没有开关、滑块与编辑，查不到的数写「查不到」）；
 * 开关照 enabled；发给它的内容会被拿去训练的都标出来；读不到目录的一家写明原因。models：GET /models 会回的那一份，null 是这一步不对照。
 */
function checkModels(root, models, inventory, problems) {
  const page = root.querySelector('.fsub-main')
  if (NO_SUCH_CONTROL.test(page.querySelector('.fsub-tab').textContent) && page.querySelector('.fsub-provider-page') === null) problems.push('模型页出现了不该画的控件或字样：' + page.textContent.match(NO_SUCH_CONTROL)[0])
  const tabs = [...page.querySelectorAll('[role=tab]')]
  if (JSON.stringify(tabs.map((tab) => tab.getAttribute('data-tab'))) !== JSON.stringify(MODEL_TABS)) problems.push('模型页的标签不对：' + tabs.map((tab) => tab.textContent).join('、'))
  const chosen = tabs.filter((tab) => tab.getAttribute('aria-selected') === 'true')
  if (chosen.length !== 1) problems.push('模型页应恰好选中一个标签，实际 ' + chosen.length)
  if (tabs.filter((tab) => tab.tabIndex === 0).length !== 1) problems.push('标签栏应恰好一个能用 Tab 键停下')
  if (page.querySelector('[role=tabpanel]')?.getAttribute('aria-labelledby') !== chosen[0]?.id) problems.push('标签内容没有指向选中的标签')
  for (const slider of page.querySelectorAll('[role=slider]')) {
    if ((slider.getAttribute('aria-label') ?? '') === '' || (slider.getAttribute('aria-valuetext') ?? '') === '') problems.push('滑块没有名字或没有说现在是哪一档')
    const [now, most] = ['aria-valuenow', 'aria-valuemax'].map((name) => Number(slider.getAttribute(name) ?? NaN))
    if (!Number.isInteger(now) || !(most >= 1) || now < 0 || now > most) problems.push('滑块越界，或只有一档：' + slider.getAttribute('aria-valuenow') + ' / ' + slider.getAttribute('aria-valuemax'))
  }
  if (models === null) return
  const settled = (element) => element.getAttribute('aria-busy') !== 'true'
  const sources = models.providers.flatMap((provider) => provider.models.map((row) => ({ provider, row, own: provider.enforcedOn.length > 0 })))
  const actual = (row) => row.actualModel ?? row.id
  const drawn = [...page.querySelectorAll('.fsub-model-row')]
  const filtered = page.querySelector('.fsub-search') !== null && (page.querySelector('.fsub-search').value !== '' || page.querySelector('.fsub-toolbar select').value !== 'all')
  if (page.querySelector('.fsub-model-group') !== null && !filtered) {
    const expected = new Set(sources.map(({ row }) => actual(row)))
    if (drawn.length !== expected.size || drawn.some((row) => !expected.has(row.getAttribute('data-model')))) problems.push('模型页画了 ' + drawn.length + ' 行，目录里合起来是 ' + expected.size + ' 个模型')
  }
  for (const row of drawn) {
    const id = row.getAttribute('data-model')
    const where = '模型 ' + id
    const mine = sources.filter((source) => actual(source.row) === id)
    const own = mine.filter((source) => source.own)
    const toggle = row.querySelector('[role=switch]')
    const badges = [...row.querySelectorAll('[data-badge=training]')]
    if (badges.length !== (mine.some((source) => source.row.training === true) ? 1 : 0) || badges.some((badge) => !TRAINING_TEXT.includes(badge.textContent))) problems.push(where + '：「' + TRAINING_TEXT[0] + '」标得不对')
    if (mine.some((source) => source.row.contextWindow === null) && mine.every((source) => source.row.contextWindow === null) && models.modelSettings[id]?.contextWindow === undefined && !UNKNOWN_TEXT.some((text) => row.textContent.includes(text))) problems.push(where + '：上下文查不到，没有写「查不到」')
    if (own.length === 0) {
      if (row.querySelector('button, [role=slider]') !== null) problems.push(where + '：只读的一家不该有能动的控件')
      const texts = mine[0].provider.kind === 'key' ? READ_ONLY_KEY : READ_ONLY_RUNTIME
      if (!texts.some((text) => row.textContent.includes(text))) problems.push(where + '：只读的一行没有说明为什么')
      continue
    }
    if (toggle === null) problems.push(where + '：没有开关')
    else if (settled(toggle) && toggle.getAttribute('aria-checked') !== String(own.some((source) => source.row.enabled))) problems.push(where + '：开关是 ' + toggle.getAttribute('aria-checked') + '，与目录不符')
    const efforts = row.querySelector('.fsub-slider[data-kind=effort]')
    const thinking = own.map((source) => source.row).filter((entry) => entry.supports.effort).sort((a, b) => b.efforts.length - a.efforts.length)[0]
    // 目录没说缺省是哪一档时多一格「缺省」；只有一格就没有可拨的。
    const steps = thinking === undefined || thinking.efforts.length === 0 ? 0 : thinking.efforts.length + (thinking.efforts.includes(thinking.defaultEffort) ? 0 : 1)
    if ((row.querySelector('button.fsub-model-name') !== null) !== own.some((source) => source.row.supports.label)) problems.push(where + '：参数照办的才能点开编辑')
    if ((efforts !== null) !== (steps > 1)) problems.push(where + '：思考强度的滑块画得不对（有两档以上、这条路由管用时才画）')
  }
  for (const line of page.querySelectorAll('.fsub-provider-models')) {
    const provider = models.providers.find((entry) => entry.id === line.getAttribute('data-provider'))
    const rows = [...line.querySelectorAll('.fsub-map-row')]
    if (rows.length !== provider.models.length) problems.push('提供商 ' + provider.id + '：画了 ' + rows.length + ' 个模型，目录里有 ' + provider.models.length + ' 个')
    if (provider.state === 'unknown' && !line.textContent.includes(provider.reason)) problems.push('提供商 ' + provider.id + '：目录查不到，没有写出原因')
    for (const row of rows) {
      const entry = provider.models.find((model) => model.id === row.getAttribute('data-request'))
      const where = '提供商 ' + provider.id + ' 的 ' + entry.id
      if ((row.querySelector('[data-badge=training]') !== null) !== (entry.training === true)) problems.push(where + '：「' + TRAINING_TEXT[0] + '」标得不对')
      if ((row.querySelector('[role=switch]') !== null) !== (provider.enforcedOn.length > 0)) problems.push(where + '：只有走本插件路由的才有开关')
      if ((row.querySelector('select') !== null) !== (provider.enforcedOn.length > 0 && entry.supports.label)) problems.push(where + '：参数照办的才有「参数归到」')
      if (provider.id === 'opencode' && !(entry.monthlyUsage ? ['$' + entry.monthlyUsage.go] : ['Go 每月额度查不到', 'Go monthly quota unknown']).some((text) => row.textContent.includes(text))) problems.push(where + '：没有写 Go 每月额度（查不到也要写明）')
      const toggle = row.querySelector('[role=switch]')
      if (toggle !== null && settled(toggle) && toggle.getAttribute('aria-checked') !== String(entry.enabled)) problems.push(where + '：开关与目录不符')
      const select = row.querySelector('select')
      if (select !== null && settled(select) && select.value !== actual(entry)) problems.push(where + '：归到「' + select.value + '」，目录里是「' + actual(entry) + '」')
    }
  }
  // 全局设置：总闸照盘点的 autoSwitchAll；各家的开关是它自己存的值。
  const gate = page.querySelector('.fsub-gate')
  if (gate !== null && inventory) {
    const toggle = gate.querySelector('[role=switch]')
    if (typeof inventory.autoSwitchAll !== 'boolean') { if (toggle !== null) problems.push('总闸查不到，却画了开关') } else if (settled(toggle) && toggle.getAttribute('aria-checked') !== String(inventory.autoSwitchAll)) problems.push('总闸的开关与盘点不符')
    for (const section of page.querySelectorAll('.fsub-rotations .fsub-rotation')) {
      const entry = inventory.providers.find((provider) => provider.id === section.getAttribute('data-provider'))
      const own = section.querySelector('[role=switch]')
      if (own !== null && settled(own) && own.getAttribute('aria-checked') !== String(entry.autoSwitchOwn ?? entry.autoSwitch)) problems.push('全局设置里 ' + entry.id + ' 的开关应照它自己存的值')
    }
  }
}

/**
 * @param {{ container: Element, inventory: any, switches?: any[] | null, tabs: any[], events: any[], noise: string[], dictionaryKeys: string[], cascade?: ReturnType<typeof createCascade> }} input
 *   switches：假宿主此刻 GET /switches 会回的表（不给是 null：不拿它对照「最近切号」的内容）
 */
export function checkDom({ container, inventory, switches = null, models = null, tabs, events, noise, dictionaryKeys, cascade }) {
  const problems = []
  const root = container.querySelector('.fsub-root')
  if (root === null) return ['没有渲染出 .fsub-root']
  if (container.children.length !== 1) problems.push('面板的根元素不止一个')

  checkSurface(root, dictionaryKeys, problems)
  if (cascade) checkCascade(root, cascade, problems)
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
  const zeros = (inventory?.providers ?? []).some((entry) => [...(entry.aggregate?.windows ?? []), ...accountsOf(entry).flatMap((account) => account.windows ?? [])].some((window) => remainingOf(window) === 0))
  if (!zeros && /剩余 0%/.test(root.textContent)) problems.push('没有任何读数是 0，页面上却写了「剩余 0%」')

  // 主页：大卡和汇总卡对照盘点逐条检查。
  const hero = root.querySelector('.p-hero')
  if (hero !== null && inventory) {
    const seriesId = hero.getAttribute('data-series')
    const sections = quotaOf(inventory, seriesId)
    checkConnected(hero.querySelector('.p-hero-info > :nth-child(2)'), inventory, seriesId, '大卡 ' + seriesId, problems)
    const expected = sections.flatMap((entry) => entry.aggregate.windows.map((window) => ({ provider: entry, window })))
    const drawn = [...hero.querySelectorAll('.p-window')]
    if (drawn.length !== expected.length) problems.push('大卡 ' + seriesId + '：画了 ' + drawn.length + ' 条窗口，盘点里有 ' + expected.length + ' 条')
    else drawn.forEach((element, index) => checkMainWindow(element, expected[index].window, '大卡 ' + seriesId + ' 第 ' + (index + 1) + ' 条', problems))
    for (const entry of sections) {
      if (!hasReason(entry)) continue
      // 还没有账号不是出错：只写「未接入」，不带宿主的原因；账号全停用写「已停用」，原因不重复。
      if (zeroAccounts(entry)) { if (hero.textContent.includes(entry.reason)) problems.push('大卡 ' + seriesId + '：' + entry.id + ' 还没有账号，却写了原因「' + entry.reason + '」') }
      else if (!allDisabled(entry) && !hero.textContent.includes(entry.reason)) problems.push('大卡 ' + seriesId + '：没有原样显示 ' + entry.id + ' 的原因「' + entry.reason + '」')
    }
    // 每家各自的提醒：在这一家的那一段里（归到这个小人名下的别家跟在 .p-source-label 后面）。
    const groups = []
    for (const child of hero.querySelector('.p-hero-info')?.children ?? []) {
      if (child.classList.contains('p-source-label') || groups.length === 0) groups.push([])
      if (child.classList.contains('fsub-flags')) groups.at(-1).push(...child.children)
    }
    sections.forEach((entry, index) => { if (!zeroAccounts(entry)) checkFlags(groups[index] ?? [], entry, '大卡 ' + seriesId + ' 的 ' + entry.id, problems) })
    if (sections.length > 0 && hero.querySelector('.p-windows, .p-money, .p-empty') === null) problems.push('大卡 ' + seriesId + '：什么都没写（空卡）')
    if (/\b[5-9]\d{2,}%|剩余 -/.test(hero.textContent)) problems.push('大卡 ' + seriesId + '：百分比越界')
    checkShared(hero, inventory, seriesId, '大卡 ' + seriesId, problems)
  }
  for (const card of inventory ? root.querySelectorAll('.p-summary') : []) {
    const seriesId = card.getAttribute('data-series')
    const sections = quotaOf(inventory, seriesId)
    checkConnected(card.querySelector('.p-summary-value'), inventory, seriesId, '汇总卡 ' + seriesId, problems)
    const main = sections[0]
    if (!main) { problems.push('汇总卡 ' + seriesId + '：盘点里没有这家'); continue }
    const state = main.state === 'available' || main.state === 'blocked' ? main.state : 'unknown'
    if (card.querySelector('.p-status').getAttribute('data-state') !== state) problems.push('汇总卡 ' + seriesId + '：圆点应为 ' + state)
    const value = card.querySelector('.p-summary-value')
    const tightest = main.aggregate.tightest
    if (!tightest || !isNum(tightest.remainingPercent)) {
      if (value.getAttribute('data-tone') === 'danger' || value.getAttribute('data-tone') === 'warn') problems.push('汇总卡 ' + seriesId + '：没有读数却标成了偏低 / 用尽')
      if (/剩余/.test(value.textContent)) problems.push('汇总卡 ' + seriesId + '：没有读数却写了「' + value.textContent + '」')
      if (zeroAccounts(main)) {
        if (value.getAttribute('data-tone') !== 'normal') problems.push('汇总卡 ' + seriesId + '：「未接入」应是正常色（原型），实际 ' + value.getAttribute('data-tone'))
        if (hasReason(main) && card.textContent.includes(main.reason)) problems.push('汇总卡 ' + seriesId + '：还没有账号，却写了原因「' + main.reason + '」')
      } else if (main.aggregate.balances.length === 0 && hasReason(main) && !allDisabled(main) && !card.textContent.includes(main.reason)) problems.push('汇总卡 ' + seriesId + '：没有原样显示原因「' + main.reason + '」')
      // 只有余额时：大字是金额最大的那笔正数（原型 dsPrimary），不拿负数或 0 当头。
      const lead = moneyOrder(main.aggregate.balances ?? [], (balance) => balance.amount)[0]
      if (lead !== undefined && value.textContent !== lead.amount.toFixed(2) + ' ' + lead.unit) problems.push('汇总卡 ' + seriesId + '：大字应为「' + lead.amount.toFixed(2) + ' ' + lead.unit + '」，实际「' + value.textContent + '」')
    } else {
      const tone = mainTone(tightest.remainingPercent)
      if (value.getAttribute('data-tone') !== tone) problems.push('汇总卡 ' + seriesId + '：色调应为 ' + tone + '，实际 ' + value.getAttribute('data-tone'))
    }
    checkFlags([...card.querySelectorAll('.p-summary-sub[data-tone]')], main, '汇总卡 ' + seriesId, problems)
    checkShared(card, inventory, seriesId, '汇总卡 ' + seriesId, problems)
  }
  if (hero !== null && inventory) {
    const cards = [...root.querySelectorAll('.p-summary')].map((card) => card.getAttribute('data-series'))
    const expected = MASCOTS.filter((id) => sectionsOf(inventory, id).length > 0)
    if (JSON.stringify(cards) !== JSON.stringify(expected)) problems.push('汇总卡的顺序 / 数量不对：' + cards.join(',') + '（应为 ' + expected.join(',') + '）')
    const picker = [...root.querySelectorAll('.p-choice')]
    if (picker.length !== 7) problems.push('小人行应有 7 个，实际 ' + picker.length)
    if (picker.filter((choice) => choice.getAttribute('aria-pressed') === 'true').length !== 1) problems.push('小人行应恰好选中一个')
  }

  // 详情页：每家一个加账号的入口（列了方式才有）；账号只画盘点列出的动作；额度逐条对照；原因原样出现（没有账号时不写）。
  const page = root.querySelector('.polish-detail')
  if (page !== null && inventory) {
    const seriesId = page.getAttribute('data-series')
    const sections = sectionsOf(inventory, seriesId)
    const toolbars = [...page.querySelectorAll('.p-quota-toolbar')]
    checkShared(page, inventory, seriesId, '详情页 ' + seriesId, problems)
    if (toolbars.length !== sections.length) problems.push('详情页 ' + seriesId + '：画了 ' + toolbars.length + ' 家，盘点里归它的有 ' + sections.length + ' 家')
    sections.forEach((entry, index) => {
      const toolbar = toolbars[index]
      if (!toolbar) return
      if (toolbar.getAttribute('data-provider') !== entry.id) problems.push('详情页 ' + seriesId + '：第 ' + (index + 1) + ' 家应是 ' + entry.id)
      // 一种登录方式一个按钮（盘点列的顺序），按种类称呼；第一个是主按钮，其余是次按钮。
      const buttons = [...toolbar.querySelectorAll('button')]
      const listed = addMethods(entry)
      if (buttons.length !== listed.length || buttons.some((button, at) => button.getAttribute('data-add') !== entry.id || button.getAttribute('data-method') !== listed[at].id)) {
        problems.push('详情页 ' + entry.id + '：工具条上应有 ' + listed.length + ' 个加账号的按钮（一种方式一个：[' + listed.map((method) => method.id).join(',') + ']），实际 [' + buttons.map((button) => (button.getAttribute('data-method') ?? '?') + ':' + button.textContent).join(',') + ']')
      } else buttons.forEach((button, at) => {
        if (button.classList.contains('p-action-primary') !== (at === 0)) problems.push('详情页 ' + entry.id + '：只有第一个登录按钮是主按钮（第 ' + (at + 1) + ' 个「' + button.textContent + '」不对）')
        const kind = kindOfMethod(listed[at])
        const label = button.textContent.replace(EXPERIMENTAL_MARK, '')
        if (kind !== null && !KIND_LABELS[kind].includes(label)) problems.push('详情页 ' + entry.id + '：登录按钮应按种类写「' + KIND_LABELS[kind][0] + '」，实际「' + button.textContent + '」')
        if (EXPERIMENTAL_MARK.test(button.textContent) !== (listed[at].experimental === true)) problems.push('详情页 ' + entry.id + '：「' + button.textContent + '」' + (listed[at].experimental === true ? '是实验性的，没有标出来' : '不是实验性的，却标了'))
      })
      // 这一家在页面上的那一段：从它的工具条到下一家的工具条。
      const part = []
      for (let node = toolbar.nextElementSibling; node !== null && !node.classList.contains('p-quota-toolbar'); node = node.nextElementSibling) part.push(node)
      const partText = part.map((node) => node.textContent).join('\n')
      const total = part.find((node) => node.classList.contains('p-total-section')) ?? null
      if (zeroAccounts(entry)) {
        if (hasReason(entry) && addMethods(entry).length > 0 && partText.includes(entry.reason)) problems.push('详情页 ' + entry.id + '：还没有账号、也能加账号，却写了原因「' + entry.reason + '」')
        if (hasReason(entry) && addMethods(entry).length === 0 && !partText.includes(entry.reason)) problems.push('详情页 ' + entry.id + '：没有账号也加不了，应写出原因「' + entry.reason + '」')
      } else if (total === null) problems.push('详情页 ' + entry.id + '：有账号却没有画总额度')
      if (total) {
        const groups = [...total.querySelectorAll('.sbh-group')]
        if (groups.length !== entry.aggregate.windows.length) problems.push('详情页 ' + entry.id + '：总额度画了 ' + groups.length + ' 条，盘点里有 ' + entry.aggregate.windows.length + ' 条')
        else groups.forEach((group, row) => checkGroup(group, isNum(entry.aggregate.windows[row].remainingPercent) ? entry.aggregate.windows[row].remainingPercent : null, '详情页 ' + entry.id + ' 总额度第 ' + (row + 1) + ' 条', problems))
        if (hasReason(entry) && !allDisabled(entry) && !total.textContent.includes(entry.reason)) problems.push('详情页 ' + entry.id + '：没有原样显示原因「' + entry.reason + '」')
        if (entry.aggregate.windows.length === 0 && entry.aggregate.balances.length === 0 && total.querySelector('.fsub-headline') === null) problems.push('详情页 ' + entry.id + '：总额度里什么都没有（应写未接入 / 已停用 / 查不到 / 待刷新）')
      }
      // 账号池：两个以上的池里有账号时每个池一个小标题（池名；实验性的、不自动换号的各一枚安静的徽章），账号卡排在自己那个池的
      // 小标题下面；只有一个池里有账号时一个小标题都没有（页面和没有池时一样）。有账号不在列出的池里时不分组（见 poolLayout）。
      const layout = poolLayout(entry)
      const heads = part.filter((node) => node.classList.contains('fsub-pool-head'))
      if (heads.length !== layout.heads.length) problems.push('详情页 ' + entry.id + '：池的小标题画了 ' + heads.length + ' 个，应为 ' + layout.heads.length + ' 个（两个以上的池里有账号、或有账号的池里有不自动换号的，才分组；有账号不在列出的池里就不分组）')
      else heads.forEach((head, at) => {
        const pool = layout.heads[at]
        const name = head.querySelector('.fsub-pool-name')?.textContent ?? null
        if (head.getAttribute('data-pool') !== pool.id || name !== (pool.name || pool.id)) problems.push('详情页 ' + entry.id + '：第 ' + (at + 1) + ' 个池的小标题应是「' + (pool.name || pool.id) + '」（' + pool.id + '），实际「' + name + '」（' + head.getAttribute('data-pool') + '）')
        const badges = [...head.querySelectorAll('.sbh-badge')]
        const expected = [...(pool.experimental === true ? [POOL_EXPERIMENTAL] : []), ...(pool.rotation === 'none' ? [POOL_NO_ROTATION] : [])]
        if (badges.length !== expected.length || badges.some((badge, index) => !expected[index].includes(badge.textContent))) problems.push('详情页 ' + entry.id + '：池「' + pool.id + '」的徽章是 [' + badges.map((badge) => badge.textContent).join(',') + ']，应为 [' + expected.map((words) => words[0]).join(',') + ']')
        if (badges.some((badge) => badge.className !== 'sbh-badge')) problems.push('详情页 ' + entry.id + '：池「' + pool.id + '」的徽章应是安静的（不带色调）')
      })
      let under = null
      for (const node of part) {
        if (node.classList.contains('fsub-pool-head')) { under = node.getAttribute('data-pool'); continue }
        const account = node.hasAttribute('data-account') ? accountsOf(entry).find((candidate) => candidate.accountId === node.getAttribute('data-account')) : undefined
        if (account === undefined) continue
        const want = layout.heads.some((pool) => pool.id === account.pool) ? account.pool : null
        if (under !== want) problems.push('详情页 ' + entry.id + '：账号 ' + account.accountId + ' 应' + (want === null ? '不在任何池的小标题下' : '在池「' + want + '」的小标题下面') + '，实际' + (under === null ? '不在任何小标题下' : '在池「' + under + '」下面'))
      }
      checkRotationAndLog(entry, part, switches, problems)
      checkRouteNotes(entry, part, problems)
      for (const account of accountsOf(entry)) {
        const card = page.querySelector('[data-account="' + account.accountId + '"]')
        if (card === null) { problems.push('详情页 ' + entry.id + '：没有画账号 ' + account.accountId); continue }
        const where = '账号 ' + account.accountId
        const buttons = [...card.querySelectorAll('.sbh-acc-actions button')].map((button) => button.getAttribute('data-action'))
        const allowed = KNOWN_ACTIONS.filter((action) => account.actions.includes(action) && !(action === 'clear-cooldown' && cooldownOver(account)))
        if (JSON.stringify(buttons) !== JSON.stringify(allowed)) problems.push(where + '：动作画的是 [' + buttons.join(',') + ']，应为 [' + allowed.join(',') + ']（盘点列的是 [' + account.actions.join(',') + ']）')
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
        // 名字：别名（没有就是 id）；联系方式原样写在第二行（没有就不写）。
        const name = card.querySelector('.sbh-name')
        if (name !== null && !namesOf(account).includes(name.textContent)) problems.push(where + '：名字应为「' + namesOf(account)[0] + '」，实际「' + name.textContent + '」')
        const email = card.querySelector('.sbh-email')
        const contact = typeof account.email === 'string' && account.email !== '' && !namesOf(account).includes(account.email) ? account.email : null
        if ((email?.textContent ?? null) !== contact) problems.push(where + '：联系方式应为 ' + JSON.stringify(contact) + '，实际 ' + JSON.stringify(email?.textContent ?? null))
        // 提醒：要重新登录是一枚红色徽章；读数旧了是一枚警示徽章，只写多久之前。
        const dangerBadges = [...card.querySelectorAll('.sbh-badge.danger')]
        if (dangerBadges.length !== (account.needsLogin === true ? 1 : 0) || dangerBadges.some((badge) => !RELOGIN_TEXT.test(badge.textContent))) problems.push(where + '：红色徽章是 [' + dangerBadges.map((badge) => badge.textContent).join(',') + ']，' + (account.needsLogin === true ? '应恰好一枚「重新登录」' : '不该有'))
        const staleBadges = [...card.querySelectorAll('.sbh-badge.warn')].filter((badge) => AGE_TEXT.test(badge.textContent))
        if (staleBadges.length !== (account.quotaSource === 'stale' ? 1 : 0)) problems.push(where + '：读数旧了的徽章（只写多久之前）有 ' + staleBadges.length + ' 枚，应为 ' + (account.quotaSource === 'stale' ? 1 : 0) + ' 枚')
        // 「当前」按池算（契约 §2）：恰好一枚绿色徽章，只在这个号是它那个池的当前（没有池的看 pinned）时有。
        const current = currentExpected(entry, account) ? 1 : 0
        if (card.querySelectorAll('.sbh-badge.active').length !== current) problems.push(where + '：「当前」徽章有 ' + card.querySelectorAll('.sbh-badge.active').length + ' 枚，应为 ' + current + ' 枚（按池算：池的 current，没有池看 pinned）')
        // 「只读的旧账号」已经退役：哪张卡上都没有「只读」徽章。
        const readOnly = [...card.querySelectorAll('.sbh-badge')].filter((badge) => READ_ONLY.includes(badge.textContent))
        if (readOnly.length > 0) problems.push(where + '：还画着「只读」徽章（只读的旧账号已经退役）')
        // 余额：每个币种一组，总数两位小数；宿主给了充值 / 赠金就在右边写出来（照原型的 DeepSeek 余额卡），没给的那一部分不写。
        const money = [...card.querySelectorAll('.p-money > div')]
        const balances = moneyOrder(Object.entries(account.balances && typeof account.balances === 'object' ? account.balances : {}).filter(([, entry]) => isNum(entry?.total)), ([, entry]) => entry.total)
        if (money.length !== balances.length) problems.push(where + '：余额画了 ' + money.length + ' 笔，盘点里有 ' + balances.length + ' 笔')
        else balances.forEach(([unit, entry], at) => {
          const row = money[at]
          if (row.querySelector('.p-currency')?.textContent !== unit || row.querySelector('strong')?.textContent !== entry.total.toFixed(2)) problems.push(where + '：余额第 ' + (at + 1) + ' 笔应为 ' + unit + ' ' + entry.total.toFixed(2) + '，实际「' + row.textContent + '」')
          const split = row.querySelector('.fsub-split')?.textContent ?? null
          const parts = [entry.toppedUp, entry.granted].filter(isNum).map((part) => signed(part, unit))
          if (parts.length === 0 && split !== null) problems.push(where + '：' + unit + ' 没有充值 / 赠金，却写了「' + split + '」')
          if (parts.length > 0 && (split === null || parts.some((part) => !split.includes(part)) || split.split(' · ').length !== parts.length)) problems.push(where + '：' + unit + ' 的充值 / 赠金应写出 [' + parts.join(', ') + ']，实际「' + split + '」')
        })
      }
    })
    const cards = [...page.querySelectorAll('[data-account]')].map((card) => card.getAttribute('data-account'))
    const expected = sections.flatMap((entry) => poolLayout(entry).order.map((account) => account.accountId))
    if (JSON.stringify(cards) !== JSON.stringify(expected)) problems.push('详情页 ' + seriesId + '：账号卡是 [' + cards.join(',') + ']，盘点里是 [' + expected.join(',') + ']')
    // 「登录成功 / 已保存」写在发起它的那一家的工具条下面（原型）。
    for (const notice of page.querySelectorAll('.sbh-login-notice')) if (!notice.previousElementSibling?.classList.contains('p-quota-toolbar')) problems.push('登录成功的提示没有紧跟在工具条下面')
  }

  if (root.classList.contains('fsub-models')) checkModels(root, models, inventory, problems)

  // 弹窗：只做打开它的那一种方式，里面没有切换方式的地方（owner-decisions 2026-11-26 第二轮）；登录有错误摆着或已经结束时
  // 不转圈；只有在等待贴回（代码或回调地址）时才有输入框；贴回的每一行都有说明要贴什么的占位文字。
  const modal = root.querySelector('.sbh-modal:not([data-closing])')
  if (modal !== null) {
    const panel = modal.querySelector('[role=dialog]')
    if (panel.querySelector('.sbh-seg, [data-method], button[aria-pressed]') !== null) problems.push('弹窗里不该有切换登录方式的地方（一种方式一个按钮，在工具条上）')
    // 弹窗里不放解释性的句子（用户的规矩）：宿主给的 hint 不画；弹窗里只有标题、一行行的进度 / 链接 / 设备码 / 输入框、原话、底部按钮。
    for (const hint of Object.values(HINTS)) if (panel.textContent.includes(hint) || [...panel.querySelectorAll('[placeholder]')].some((field) => field.getAttribute('placeholder') === hint)) problems.push('弹窗里画了宿主给的说明句子（hint）：「' + hint.slice(0, 24) + '…」')
    const flow = panel.querySelector('.sbh-flow')
    for (const child of flow === null ? [] : flow.children) {
      if (!['sbh-head', 'sbh-flow-row', 'sbh-err', 'sbh-flow-actions'].some((name) => child.classList.contains(name))) problems.push('弹窗里多出了说明文字一类的东西：' + child.tagName.toLowerCase() + '.' + [...child.classList].join('.'))
    }
    for (const field of panel.querySelectorAll('[data-paste] input')) if ((field.getAttribute('placeholder') ?? '') === '') problems.push('贴回的输入框没有占位文字（要说明贴什么）')
    const progress = panel.querySelector('[data-login-state]')
    if (progress !== null) {
      const phase = progress.getAttribute('data-login-state')
      const ended = LOGIN_ENDED.includes(phase)
      const errors = panel.querySelectorAll('.sbh-err').length
      const spinner = panel.querySelector('.sbh-spinner') !== null
      if (spinner !== (!ended && errors === 0)) problems.push('登录进度：' + (spinner ? '有错误摆着或已经结束却还在转圈' : '进行中、没有错误却不转圈') + '（' + phase + '）')
      const codeField = panel.querySelector('input:not([readonly]):not([type=password])')
      if (codeField !== null && phase !== 'pending') problems.push('登录不在等待贴回代码（' + phase + '），却有贴代码的输入框')
      if (ended && panel.querySelector('a.sbh-flow-link') !== null) problems.push('登录已经结束，还留着登录链接')
    }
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

/** 气泡里一个账号的一条窗口：读不到就不能有数字、不能有填充、不能有色调；读得到色调只按数值（0% 一律红）。 */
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
  const tone = mainTone(value)
  if (number.getAttribute('data-tone') !== tone || fill.getAttribute('data-tone') !== tone) problems.push(where + '：色调应为 ' + tone + '，实际 ' + number.getAttribute('data-tone') + ' / ' + fill.getAttribute('data-tone'))
}

/** 气泡里的内容对照盘点。 */
function checkBubbleContent(bubble, id, inventory, problems) {
  const where = '气泡 ' + id
  const sections = quotaOf(inventory, id)
  const summary = bubble.querySelector('.p-bubble-summary')
  checkConnected(summary.firstElementChild, inventory, id, where, problems)
  const accounts = sections.flatMap((entry) => (Array.isArray(entry.accounts) ? entry.accounts : []).map((account) => ({ entry, account })))

  // 上半：各家的汇总，逐条对照；原因原样出现。
  const expected = sections.flatMap((entry) => entry.aggregate?.windows ?? [])
  const groups = [...summary.querySelectorAll('.sbh-group')]
  if (groups.length !== expected.length) problems.push(where + '：汇总画了 ' + groups.length + ' 条，盘点里有 ' + expected.length + ' 条')
  else {
    const owners = sections.flatMap((entry) => (entry.aggregate?.windows ?? []).map(() => entry))
    groups.forEach((group, row) => checkGroup(group, isNum(expected[row].remainingPercent) ? expected[row].remainingPercent : null, where + ' 汇总第 ' + (row + 1) + ' 条（' + owners[row].id + '）', problems))
  }
  for (const entry of sections) {
    if (!hasReason(entry)) continue
    // 还没有账号只写「未接入」，不带原因；账号全停用写「已停用」。
    if (zeroAccounts(entry)) { if (summary.textContent.includes(entry.reason)) problems.push(where + '：' + entry.id + ' 还没有账号，却写了原因「' + entry.reason + '」') }
    else if (!allDisabled(entry) && !summary.textContent.includes(entry.reason)) problems.push(where + '：没有原样显示 ' + entry.id + ' 的原因「' + entry.reason + '」')
  }
  if (sections.length === 0 && !/未接入|Not connected/.test(summary.textContent)) problems.push(where + '：没有供应商的小人应写「未接入」')
  checkShared(bubble, inventory, id, where, problems)
  // 余额照原型带币种符号（$ / ¥），为零的变淡。
  const balances = sections.flatMap((entry) => moneyOrder(entry.aggregate?.balances ?? [], (balance) => balance.amount))
  const money = [...summary.querySelectorAll('.sbh-money')]
  if (money.length !== balances.length) problems.push(where + '：余额画了 ' + money.length + ' 笔，盘点里有 ' + balances.length + ' 笔')
  else money.forEach((element, index) => {
    const { unit, amount } = balances[index]
    const text = element.querySelector('.amt')?.textContent ?? ''
    if (text !== signed(amount, unit)) problems.push(where + '：余额写成了「' + text + '」，应为「' + signed(amount, unit) + '」')
    if (element.classList.contains('muted') !== !(amount > 0)) problems.push(where + '：余额 ' + text + (amount > 0 ? ' 不该变淡' : ' 为零应变淡'))
  })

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
    // 名字：别名（没有就是 id）。
    if (!namesOf(account).includes(title.querySelector('strong')?.textContent ?? '')) problems.push(at + '：名字应为「' + namesOf(account)[0] + '」，实际「' + (title.querySelector('strong')?.textContent ?? '') + '」')
    // 标题行的徽章：冷却中、读数旧了（只写多久之前）各一枚警示徽章；要重新登录是一枚红色徽章。
    const cooling = typeof account.cooldownUntil === 'string' && Date.parse(account.cooldownUntil) > Date.now()
    const warn = (cooling ? 1 : 0) + (account.quotaSource === 'stale' ? 1 : 0)
    if (title.querySelectorAll('.sbh-badge.warn').length !== warn) problems.push(at + '：标题行有 ' + title.querySelectorAll('.sbh-badge.warn').length + ' 枚警示徽章，应为 ' + warn + ' 枚（冷却 / 读数旧了）')
    const staleBadges = [...title.querySelectorAll('.sbh-badge.warn')].filter((badge) => AGE_TEXT.test(badge.textContent))
    if (staleBadges.length !== (account.quotaSource === 'stale' ? 1 : 0)) problems.push(at + '：读数旧了的徽章应只写多久之前（' + [...title.querySelectorAll('.sbh-badge.warn')].map((badge) => badge.textContent).join(',') + '）')
    const dangerBadges = [...title.querySelectorAll('.sbh-badge.danger')]
    if (dangerBadges.length !== (account.needsLogin === true ? 1 : 0) || dangerBadges.some((badge) => !RELOGIN_TEXT.test(badge.textContent))) problems.push(at + '：红色徽章是 [' + dangerBadges.map((badge) => badge.textContent).join(',') + ']，' + (account.needsLogin === true ? '应恰好一枚「重新登录」' : '不该有'))
    // 「当前」和详情页一样按池算。
    const current = currentExpected(accounts[index].entry, account) ? 1 : 0
    if (title.querySelectorAll('.sbh-badge.active').length !== current) problems.push(at + '：「当前」徽章有 ' + title.querySelectorAll('.sbh-badge.active').length + ' 枚，应为 ' + current + ' 枚（按池算）')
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
 * list 类 slot（shell.overlay）的出口里各个条目的根元素，取法与宿主一致：DSH 0.3 的渲染器给每个条目包一层
 * display:contents 的 [data-slot-item] 行根，条目画的东西在行根里面（条目什么都不画时行根也在）；0.2 没有这一层，
 * 条目画的东西直接挂在出口下。
 * @param {Element} outlet
 * @returns {Element[]}
 */
export function entryRoots(outlet) {
  const rows = [...outlet.children].filter((child) => child.hasAttribute('data-slot-item'))
  return rows.length === 0 ? [...outlet.children] : rows.flatMap((row) => [...row.children])
}

/**
 * @param {{ overlay: Element, mounted: boolean, panelMounted: boolean, inventory: any, storage: string | null, viewport: { width: number, height: number }, dictionaryKeys: string[], cascade?: ReturnType<typeof createCascade> }} input
 *   inventory：气泡里的内容要对照的盘点；null 表示这一步不对照（盘点还没到，或故意给了坏的）
 */
export function checkOverlay({ overlay, mounted, panelMounted, inventory, storage, viewport, dictionaryKeys, cascade }) {
  const problems = []
  if (!mounted) return overlay.children.length === 0 ? problems : ['浮动层没有挂，容器里却有东西']
  // 订阅页在前台：整层不画。
  const roots = entryRoots(overlay)
  if (panelMounted) return roots.length === 0 ? problems : ['订阅页在前台时浮动小人应当不画，实际画了 ' + overlay.querySelectorAll('.sbh-float').length + ' 个']
  const root = roots.length === 1 ? roots[0] : null
  if (root === null || !root.classList.contains('fsub-root')) return ['浮动层的根元素不是恰好一个 .fsub-root']
  checkSurface(root, dictionaryKeys, problems)
  if (cascade) checkCascade(root, cascade, problems)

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
