// 整机台子（claude-bridge 方案 4.6、H1a）的纯函数：证据去布局与搜查、DSH 交给桥的请求与假上游收到的请求怎样对、工具表怎样比。
// 不读盘、不起进程、不连网、不 import 本模块的产品代码（要产品的规整函数时由调用方传进来）。tests/harness-pure.test.mjs 测它。

/** CLI 在请求里自己加的提醒块的开头（E2：4.x 放在第一条 user 与工具结果里面，5.x 放在 role:'system' 消息里）。 */
export const REMINDER_PREFIX = '<system-reminder>'
/** CLI 给进程内服务器的工具加的前缀（bridge/drivers/claude-mcp.js 的 NATIVE_TOOL_PREFIX）。 */
export const NATIVE_PREFIX = 'mcp__dsh__'
/** 挂起中推的 user 被 CLI 包上的那句话的开头（EX E2-11）。 */
export const MID_TURN_WRAP = 'The user sent a new message while you were working:\n'
/** 包装话的结尾那段的开头（EX E2-11：「\n\nThis is how Claude Code surfaces messages the user sends mid-turn — …」）。 */
export const MID_TURN_TAIL = '\n\nThis is how Claude Code surfaces messages the user sends mid-turn'

/**
 * 被 CLI 包过的插话 → 原文；不是包过的回 null。结尾那段没有时取开头之后的全部。4.x 一族在工具结果里还在外面套一层
 * <system-reminder>\n…\n</system-reminder>（H1a 在 2.1.332 上看到），先剥掉它。
 * @param {string} text
 * @returns {string | null}
 */
export function unwrapMidTurn(text) {
  if (typeof text !== 'string') return null
  const body = text.startsWith(REMINDER_PREFIX + '\n') ? text.slice(REMINDER_PREFIX.length + 1) : text
  if (!body.startsWith(MID_TURN_WRAP)) return null
  const inner = body.slice(MID_TURN_WRAP.length)
  const end = inner.indexOf(MID_TURN_TAIL)
  return end < 0 ? inner : inner.slice(0, end)
}

// ── 证据去布局 ─────────────────────────────────────────────────────────────

/**
 * 一个去布局的函数：先按给的对照换（长的先换），再兜底：主目录（/home 下）的路径、/run/user/<数字>、沙箱里 /tmp/ 下的路径、邮箱（打码）。
 * 对象逐层换（键也换），别的值原样。
 * @param {Array<[string | null | undefined, string]>} pairs [原文, 占位]
 * @returns {(value: unknown) => any}
 */
export function makeScrubber(pairs) {
  const list = pairs.filter((pair) => typeof pair[0] === 'string' && pair[0].length > 3).map(([from, to]) => [/** @type {string} */ (from), to])
    .sort((a, b) => b[0].length - a[0].length)
  /** @param {string} text */
  const scrubString = (text) => {
    let out = text
    for (const [from, to] of list) out = out.split(from).join(to)
    return out
      .replace(/\/home\/[A-Za-z0-9._-]+/g, '<home>')
      .replace(/\/run\/user\/\d+/g, '/run/user/<uid>')
      .replace(/\/tmp\//g, '<tmp>/')
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (match) => '***@' + match.split('@')[1])
  }
  /** @param {unknown} value @returns {any} */
  const scrub = (value) => {
    if (typeof value === 'string') return scrubString(value)
    if (Array.isArray(value)) return value.map(scrub)
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, inner]) => [scrubString(key), scrub(inner)]))
    return value
  }
  return scrub
}

/**
 * 证据里不该有的东西（台子的退出码 65 照它）：开发机的主目录与 DSH 目录、/tmp 路径、给定的原文（夹具令牌、运行目录、用户名……）、
 * 没打码的邮箱、地址里没打码的 token 参数。回一组「哪一类」的说明（不带原文），空就是干净。
 * @param {string} text
 * @param {Array<[string, string]>} needles [说明, 原文]
 * @returns {string[]}
 */
export function forbiddenIn(text, needles = []) {
  const found = []
  if (/\/home\//.test(text)) found.push('主目录路径')
  if (/~\/\.dsh|\/\.dsh\//.test(text)) found.push('DSH 目录')
  if (/(^|[^<])\/tmp\//m.test(text)) found.push('/tmp 路径')
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text.replace(/\*\*\*@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, ''))) found.push('邮箱')
  if (/[?&]token=(?!…|<redacted>)[^&\s"'<>\\]+/.test(text)) found.push('地址里的 token 参数')
  for (const [what, needle] of needles) {
    if (typeof needle !== 'string' || needle.length < 3) continue
    const hit = /^[A-Za-z0-9]+$/.test(needle) ? new RegExp(`(^|[^A-Za-z0-9])${needle}([^A-Za-z0-9]|$)`).test(text) : text.includes(needle)
    if (hit) found.push(what)
  }
  return found
}

// ── 请求怎样对 ─────────────────────────────────────────────────────────────

/**
 * @typedef {{ k: 'user-text', text: string }
 *   | { k: 'assistant-text', text: string }
 *   | { k: 'call', id: string, name: string, input: unknown }
 *   | { k: 'result', id: string, text: string, isError: boolean }
 *   | { k: 'system-text', text: string }} WireItem
 *   两边都摊成这一串比：user 的文字、助手的文字、调用、结果。system-text 只在线上那一边有：CLI 放进 role:'system' 消息里的 DSH 原文（见 wireItems）。
 */

/** @param {unknown} raw */
function parseArgs(raw) {
  if (typeof raw !== 'string') return raw ?? {}
  try { return JSON.parse(raw) } catch { return raw }
}

/**
 * DSH 交给桥的消息（开头的 system 已拆掉，见产品的 splitRequest）→ 照桥的投法应当出现在线上的一串。
 * user 的每个非空文字块一项；中途的 system 照产品写成「[system]\n…」一项；助手的文字块合成一项（换行接）再跟它的调用（名字照 toNative 规整、加前缀）；
 * 工具结果一项（文字块换行接）。推理块与空块不算（产品不投它们）。
 * @param {readonly any[]} messages
 * @param {(name: string) => string} toNative DSH 工具名 → 原生名（产品的 nativeToolName）
 * @returns {WireItem[]}
 */
export function dshItems(messages, toNative) {
  /** @type {WireItem[]} */
  const out = []
  for (const message of messages) {
    const content = Array.isArray(message?.content) ? message.content : []
    const texts = content.filter((/** @type {any} */ block) => block?.type === 'text').map((/** @type {any} */ block) => String(block.text ?? ''))
    if (message.role === 'user') {
      for (const text of texts) if (text !== '') out.push({ k: 'user-text', text })
    } else if (message.role === 'system' || message.role === 'developer') {
      const kept = texts.map((text) => text.trim()).filter((text) => text !== '')
      if (kept.length > 0) out.push({ k: 'user-text', text: '[system]\n' + kept.join('\n\n') })
    } else if (message.role === 'assistant') {
      const said = texts.filter((text) => text !== '')
      if (said.length > 0) out.push({ k: 'assistant-text', text: said.join('\n') })
      for (const block of content) {
        if (block?.type === 'tool-call') out.push({ k: 'call', id: String(block.id), name: NATIVE_PREFIX + toNative(String(block.name)), input: parseArgs(block.arguments) })
      }
    } else if (message.role === 'tool') {
      out.push({ k: 'result', id: String(message.toolCallId ?? message.source?.callId), text: texts.join('\n'), isError: message.isError === true })
    }
  }
  return out
}

/**
 * 假上游收到的 Messages 请求体 → 摊成的一串，另交 CLI 自己加的东西（对的时候预期它们）：
 *   - role:'system' 的消息（5.x 一族装环境、模型名、日期）。不整条跳过（UT4）：DSH 0.3 给时间读数套了 <system-reminder> 外框，
 *     Claude Code 2.1.332 把挂起中推进来的这条放成工具结果之后单独一条 role:'system' 消息，外面照样是插话的包装话。
 *     system 消息里包着插话的文字块去掉包装还原成一项 system-text（计进 midTurnWrapped 与 midTurnInSystem），与 DSH 原文逐字相同的文字块也是一项 system-text；
 *     一项都没有的 system 消息才算 CLI 自己的，计进 systemMessages。还原成 system-text 而不是 user-text：它在线上的角色变了，逐项比时照实对不上；
 *   - 以 <system-reminder> 开头的文字块（4.x 一族的第一条 user；5.x 一族也有一块）。DSH 自己的上下文也以 <system-reminder> 开头（会话说明、技能表），
 *     所以与 dshTexts 里某一段逐字相同的照常算一项，只有对不上的才算 CLI 加的；
 *   - 工具结果里面的提醒块与结果文字末尾多的一个 \n（4.x 一族，E2-4）；
 *   - 推理块；
 *   - 挂起中推的插话外面的包装话（EX E2-11：5.x 是一个文字块，4.x 在工具结果里面）：去掉包装还原成一项 user 文字，排在这条消息的工具结果之后
 *     （DSH 那边插话在结果之后），计进 midTurnWrapped；
 *   - 种入重建时 CLI 把相连的 user 并成一条，前面各文字块末尾多的一个 \n（去掉后与 DSH 原文逐字相同的才算），计进 mergedNewlines。
 * @param {any} body
 * @param {Iterable<string>} [dshTexts] DSH 那边 user 文字的原文（dshItems 的 user-text）
 * @returns {{ items: WireItem[], cliAdded: { systemMessages: number, reminderBlocks: number, resultReminders: number, resultTrailingNewlines: number, thinkingBlocks: number, midTurnWrapped: number, midTurnInResult: number, midTurnInSystem: number, mergedNewlines: number } }}
 */
export function wireItems(body, dshTexts = []) {
  const known = new Set(dshTexts)
  /** @type {WireItem[]} */
  const items = []
  const cliAdded = { systemMessages: 0, reminderBlocks: 0, resultReminders: 0, resultTrailingNewlines: 0, thinkingBlocks: 0, midTurnWrapped: 0, midTurnInResult: 0, midTurnInSystem: 0, mergedNewlines: 0 }
  for (const message of Array.isArray(body?.messages) ? body.messages : []) {
    const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : Array.isArray(message.content) ? message.content : []
    if (message.role === 'system') {
      let carried = 0
      for (const block of blocks) {
        if (block?.type !== 'text') continue
        const text = String(block.text ?? '')
        const inner = unwrapMidTurn(text)
        if (inner !== null) { cliAdded.midTurnWrapped += 1; cliAdded.midTurnInSystem += 1; carried += 1; items.push({ k: 'system-text', text: inner }) }
        else if (known.has(text)) { carried += 1; items.push({ k: 'system-text', text }) }
      }
      if (carried === 0) cliAdded.systemMessages += 1
      continue
    }
    /** @type {WireItem[]} 这条消息里包过的插话：放到这条消息的末尾 */
    const wrapped = []
    for (const block of blocks) {
      if (block?.type === 'text') {
        let text = String(block.text ?? '')
        // 种入重建：CLI 把转写里相连的几条 user 并成一条，除最后一块外每个文字块末尾多一个 \n（H1b 在 2.1.332 上看到）。
        // 只在去掉它正好是 DSH 的原文、带着它不是时去掉，计进 mergedNewlines。
        if (message.role === 'user' && text.endsWith('\n') && !known.has(text) && known.has(text.slice(0, -1))) { text = text.slice(0, -1); cliAdded.mergedNewlines += 1 }
        const inner = message.role === 'user' && !known.has(text) ? unwrapMidTurn(text) : null
        if (inner !== null) { cliAdded.midTurnWrapped += 1; wrapped.push({ k: 'user-text', text: inner }); continue }
        if (text.startsWith(REMINDER_PREFIX) && !known.has(text)) { cliAdded.reminderBlocks += 1; continue }
        items.push({ k: message.role === 'assistant' ? 'assistant-text' : 'user-text', text })
      } else if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
        cliAdded.thinkingBlocks += 1
      } else if (block?.type === 'tool_use') {
        items.push({ k: 'call', id: String(block.id), name: String(block.name), input: block.input })
      } else if (block?.type === 'tool_result') {
        const inner = typeof block.content === 'string' ? [{ type: 'text', text: block.content }] : Array.isArray(block.content) ? block.content : []
        const parts = []
        let reminded = false
        for (const part of inner) {
          const text = String(part?.text ?? '')
          const inner = part?.type === 'text' ? unwrapMidTurn(text) : null
          if (inner !== null) { cliAdded.midTurnWrapped += 1; cliAdded.midTurnInResult += 1; reminded = true; wrapped.push({ k: 'user-text', text: inner }); continue }
          if (part?.type === 'text' && text.startsWith(REMINDER_PREFIX)) { cliAdded.resultReminders += 1; reminded = true; continue }
          parts.push(text)
        }
        let text = parts.join('\n')
        // 4.x：结果文字末尾的 \n 是 CLI 跟着提醒块（或包着的插话）一起加的（E2-4），只在这个结果里有它们时去掉一个。
        if (reminded && text.endsWith('\n')) { text = text.slice(0, -1); cliAdded.resultTrailingNewlines += 1 }
        items.push({ k: 'result', id: String(block.tool_use_id), text, isError: block.is_error === true })
      }
    }
    items.push(...wrapped)
  }
  return { items, cliAdded }
}

/**
 * 挂起中推给原生的那条读数在 stdin 记录里是哪一帧（UT4，第 2 行用）：按 DSH 那边的读数原文找，不按 `Time sampled` 的开头找——
 * DSH 0.3 给时间读数套了 <system-reminder> 外框（升级指南叫读取方按 source.kind 认读数），原文取自 source.kind 是 time-context 的消息，两版都对得上。
 * stdin 的 user 帧只记文字的前 max 个字（lib/inside.mjs 的 stdinFrame 是 160），一次推几项时各项首尾相接：帧以读数原文的前 max 个字开头就算。
 * @param {readonly any[]} frames stdin 的帧（type、text、priority…） @param {readonly string[]} readings 读数原文 @param {number} [max]
 * @returns {any | null}
 */
export function pushedReading(frames, readings, max = 160) {
  const heads = readings.filter((r) => typeof r === 'string' && r !== '').map((r) => r.slice(0, max))
  return frames.find((f) => f?.type === 'user' && typeof f.text === 'string' && heads.some((head) => f.text.startsWith(head))) ?? null
}

// ── 时间读数在哪个 DSH 版本上长什么样、Claude Code 把它放在哪（US3） ─────────────────

/** DSH 从这一版起给 time-context 读数套 <system-reminder> 外框（提交「fix(time-context): wrap the time reading in <system-reminder>」，第一个带它的标签）。 */
export const READING_FRAMED_SINCE = '0.2.3-alpha.3'

/**
 * semver 先后（只认 主.次.修[-预发布]，构建元数据不认）：a 在前回负数、相同回 0、在后回正数；认不出的回 null。
 * 预发布按点分的各段比：都是数字按数比，否则按字串比，数字段排在字串段之前；带预发布的排在不带的之前。
 * @param {unknown} a @param {unknown} b
 * @returns {number | null}
 */
export function compareVersions(a, b) {
  const parse = (/** @type {unknown} */ v) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v ?? ''))
    return m === null ? null : { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] === undefined ? [] : m[4].split('.') }
  }
  const x = parse(a)
  const y = parse(b)
  if (x === null || y === null) return null
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return /** @type {number} */ (x.core[i]) - /** @type {number} */ (y.core[i])
  if (x.pre.length === 0 || y.pre.length === 0) return (x.pre.length === 0 ? 1 : 0) - (y.pre.length === 0 ? 1 : 0)
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i]
    const q = y.pre[i]
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1
    if (p === q) continue
    const pn = /^\d+$/.test(p)
    const qn = /^\d+$/.test(q)
    if (pn && qn) return Number(p) - Number(q)
    if (pn !== qn) return pn ? -1 : 1
    return p < q ? -1 : 1
  }
  return 0
}

/** DSH 的 pi 适配器从这一版起把坏工具参数的码从 MALFORMED_RESPONSE 改成 INVALID_TOOL_ARGUMENTS（第一个带它的标签）。 */
export const INVALID_TOOL_ARGUMENTS_SINCE = '0.2.3-alpha.3'
/** DSH 的 pi 适配器从这一版起在 failure 里带 status 与 providerRetryAfterMs（第一个带它们的标签）。 */
export const HTTP_FACTS_SINCE = '0.2.3-alpha.4'

/**
 * 这一版 DSH 的 pi 适配器交来的失败是哪种样子（d03-kimi-retry 的期望，US4）。版本认不出回 null。
 * @param {unknown} version DSH 包的版本
 * @returns {{ invalidToolArguments: boolean, httpFacts: boolean } | null}
 */
export function retryFacts(version) {
  const code = compareVersions(version, INVALID_TOOL_ARGUMENTS_SINCE)
  const facts = compareVersions(version, HTTP_FACTS_SINCE)
  return code === null || facts === null ? null : { invalidToolArguments: code >= 0, httpFacts: facts >= 0 }
}

/**
 * 这一版 DSH 上，挂起中推给原生的时间读数在 Claude Code（2.1.332）交结果的那次请求里该在哪（第 2 行的期望）：
 *   - 0.2.3-alpha.2 及以前：读数不带外框，CLI 把它当插话包上包装话、作一个文字块放进交结果的那条 user 消息（工具结果之后）；
 *   - 0.2.3-alpha.3 起（含 0.3）：读数带 <system-reminder> 外框，CLI 把它（照样包着包装话）放成工具结果之后单独一条 role:'system' 消息。
 * 外框是 DSH 加的、位置是 CLI 定的，产品都不动（主人的缺省：接受新位置，不剥外框）。版本认不出回 null。
 * @param {unknown} version DSH 包的版本
 * @returns {{ framed: boolean, role: 'user' | 'system', k: 'user-text' | 'system-text' } | null}
 */
export function readingPlacement(version) {
  const c = compareVersions(version, READING_FRAMED_SINCE)
  if (c === null) return null
  return c >= 0 ? { framed: true, role: 'system', k: 'system-text' } : { framed: false, role: 'user', k: 'user-text' }
}

/**
 * DSH 那边摊开的一串里，文字是给的读数的 user-text 换成 k（读数在线上成了 system 时，逐项比照这一版该有的样子比）；别的原样。
 * @param {readonly WireItem[]} items @param {readonly string[]} texts @param {'user-text' | 'system-text'} k
 * @returns {WireItem[]}
 */
export function placeReadings(items, texts, k) {
  const set = new Set(texts)
  return items.map((item) => (item.k === 'user-text' && set.has(item.text) ? { k, text: item.text } : item))
}

/**
 * 线上请求体里这条读数在哪：找文字块（含工具结果里面的）里包着它原文的那条消息。回那条消息的位置与角色、交结果的那条消息的位置
 * （最后一条带 tool_result 的）、读数在不在那条消息里、那条消息里有几个文字块、读数原文（连同外框）在不在、在它之前有没有工具结果块；找不到回 null。
 * @param {any} body @param {string} reading DSH 那边的读数原文
 */
export function readingOnWire(body, reading) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const blocksOf = (/** @type {any} */ m) => (typeof m?.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m?.content) ? m.content : [])
  const textsOf = (/** @type {any} */ block) => block?.type === 'text' ? [String(block.text ?? '')]
    : block?.type === 'tool_result' ? (typeof block.content === 'string' ? [block.content] : Array.isArray(block.content) ? block.content.map((/** @type {any} */ p) => String(p?.text ?? '')) : []) : []
  const resultAt = messages.findLastIndex((/** @type {any} */ m) => blocksOf(m).some((/** @type {any} */ b) => b?.type === 'tool_result'))
  const at = typeof reading === 'string' && reading !== '' ? messages.findIndex((/** @type {any} */ m) => blocksOf(m).some((/** @type {any} */ b) => textsOf(b).some((t) => t.includes(reading)))) : -1
  if (at < 0) return null
  const blocks = blocksOf(messages[at])
  const blockAt = blocks.findIndex((/** @type {any} */ b) => textsOf(b).some((t) => t.includes(reading)))
  return {
    index: at,
    role: String(messages[at].role),
    resultIndex: resultAt,
    textBlocks: blocks.filter((/** @type {any} */ b) => b?.type === 'text').length,
    inResultBlock: blocks[blockAt]?.type === 'tool_result',
    afterResultBlock: blocks.slice(0, blockAt).some((/** @type {any} */ b) => b?.type === 'tool_result'),
    framed: reading.startsWith(REMINDER_PREFIX),
  }
}

/**
 * 第 2 行的「读数在线上的位置照这一版」：带外框的（0.3）是工具结果之后紧跟着的单独一条 system 消息、只这一块；不带的（0.2.3）是交结果那条 user 消息里
 * 工具结果之后的一个文字块。读数原文（readingOnWire 按原文找到的，带外框就连外框）在线上就是模型那一次读得到它。
 * @param {ReturnType<typeof readingOnWire>} where @param {ReturnType<typeof readingPlacement>} placement
 */
export function readingWhereExpected(where, placement) {
  if (where === null || placement === null || where.framed !== placement.framed || where.inResultBlock) return false
  if (placement.role === 'system') return where.role === 'system' && where.resultIndex >= 0 && where.index === where.resultIndex + 1 && where.textBlocks === 1
  return where.role === 'user' && where.index === where.resultIndex && where.afterResultBlock
}

/**
 * 两串逐项比（深比较）：回第一处对不上的位置与两边的那一项，全对上是 null。
 * @param {readonly WireItem[]} expected @param {readonly WireItem[]} actual
 */
export function firstDifference(expected, actual) {
  const n = Math.max(expected.length, actual.length)
  for (let i = 0; i < n; i++) {
    if (JSON.stringify(expected[i] ?? null) !== JSON.stringify(actual[i] ?? null)) return { index: i, expected: expected[i] ?? null, actual: actual[i] ?? null }
  }
  return null
}

/**
 * 请求的 system：第一块是归属块（代理路上每个请求都变，E2-5），最后一块是交给 CLI 的 system，中间的是 CLI 自己加的固定块
 * （H1a 在 2.1.332 上看到一块：「You are a Claude agent, built on Anthropic's Claude Agent SDK.」）。
 * @param {any} body
 * @returns {{ attribution: string | null, cliBlocks: string[], last: string | null }}
 */
export function systemBlocks(body) {
  const system = typeof body?.system === 'string' ? [{ type: 'text', text: body.system }] : Array.isArray(body?.system) ? body.system : []
  const texts = system.map((/** @type {any} */ block) => String(block?.text ?? ''))
  return { attribution: texts[0] ?? null, cliBlocks: texts.slice(1, -1), last: texts.length >= 2 ? /** @type {string} */ (texts.at(-1)) : null }
}

/**
 * 工具表逐个比（G15、G40）：线上只有 mcp__dsh__*、没有 defer_loading；每个 DSH 工具在线上有一个、input_schema 的 JSON 逐字等于 DSH 给的
 * JSON Schema、说明逐字相同（观察：CLI 截不截说明）、线上每个工具的键只多 eager_input_streaming。
 * @param {readonly any[]} dshTools DSH 请求里的工具（name、description、parameters）
 * @param {readonly any[]} wireTools 线上请求体的 tools
 * @param {(name: string) => string} toNative
 */
export function compareTools(dshTools, wireTools, toNative) {
  const wire = Array.isArray(wireTools) ? wireTools : []
  const byName = new Map(wire.map((tool) => [String(tool?.name), tool]))
  const perTool = (Array.isArray(dshTools) ? dshTools : []).map((tool) => {
    const name = NATIVE_PREFIX + toNative(String(tool.name))
    const seen = byName.get(name)
    const schema = tool.parameters !== null && typeof tool.parameters === 'object' ? tool.parameters : { type: 'object', properties: {} }
    return {
      name,
      present: seen !== undefined,
      schemaBytesEqual: seen !== undefined && JSON.stringify(seen.input_schema) === JSON.stringify(schema),
      descriptionBytesEqual: seen !== undefined && String(seen.description ?? '') === String(tool.description ?? ''),
      descriptionBytes: { dsh: Buffer.byteLength(String(tool.description ?? '')), wire: seen === undefined ? null : Buffer.byteLength(String(seen.description ?? '')) },
      wireKeys: seen === undefined ? [] : Object.keys(seen).sort(),
    }
  })
  const wanted = new Set(perTool.map((tool) => tool.name))
  return {
    wireCount: wire.length,
    dshCount: perTool.length,
    onlyDshTools: wire.every((tool) => String(tool?.name).startsWith(NATIVE_PREFIX)),
    deferLoading: wire.filter((tool) => tool !== null && typeof tool === 'object' && 'defer_loading' in tool).map((tool) => String(tool.name)),
    extra: wire.map((tool) => String(tool?.name)).filter((name) => !wanted.has(name)),
    missing: perTool.filter((tool) => !tool.present).map((tool) => tool.name),
    schemaMismatch: perTool.filter((tool) => tool.present && !tool.schemaBytesEqual).map((tool) => tool.name),
    descriptionMismatch: perTool.filter((tool) => tool.present && !tool.descriptionBytesEqual).map((tool) => ({ name: tool.name, bytes: tool.descriptionBytes })),
    keySets: [...new Set(perTool.map((tool) => tool.wireKeys.join(',')))],
    eagerAll: wire.every((tool) => tool?.eager_input_streaming === true),
    maxWireNameLength: Math.max(0, ...wire.map((tool) => String(tool?.name).length)),
  }
}

/**
 * 相邻两个时刻的间隔（毫秒），给 tool_progress 一类的周期用。
 * @param {readonly number[]} times
 */
export function gaps(times) {
  const out = []
  for (let i = 1; i < times.length; i++) out.push(/** @type {number} */ (times[i]) - /** @type {number} */ (times[i - 1]))
  return out
}

/**
 * 证据里的路径：运行目录下的写成 <run>/…，沙箱自己的 /tmp 下的照写（沙箱的 tmpfs，不是宿主机的），别的只写 <other>；不是字符串的给 null。
 * @param {string} runDir @param {unknown} p
 */
export function pathView(runDir, p) {
  if (typeof p !== 'string') return null
  if (p === runDir || p.startsWith(runDir + '/')) return '<run>' + p.slice(runDir.length)
  if (p === '/tmp' || p.startsWith('/tmp/')) return p
  return '<other>'
}

/**
 * 桥的项目目录名（forge-bridge-p<进程号>-s<陈旧时限>-<随机>）里的主人进程号与陈旧时限；认不出的给 null。
 * @param {unknown} dir
 */
export function instanceOfDir(dir) {
  const m = /^forge-bridge-p(\d+)-s(\d+)-[A-Za-z0-9-]+$/.exec(String(dir))
  return m === null ? null : { pid: Number(m[1]), staleMs: Number(m[2]) }
}

/**
 * 一个进程算不算这次运行留下的：环境里带运行目录、工作目录或可执行文件在运行目录里，或者命令行带运行目录且在别的 PID 命名空间里（沙箱里的）。
 * 只是命令行里提到运行目录、和 run.mjs 同一个 PID 命名空间的（宿主机上别人的 shell 在看这个目录）不算：收尾时不能杀它。
 * @param {{ environ?: string, cmd?: string, cwd?: string, exe?: string, pidNs?: string | null }} p @param {string} runDir @param {string | null} ownPidNs
 */
export function isRunProcess(p, runDir, ownPidNs) {
  const inRun = (/** @type {string | undefined} */ x) => typeof x === 'string' && (x === runDir || x.startsWith(runDir + '/'))
  if ((p.environ ?? '').includes(`SEAMS_RUN_DIR=${runDir}\0`) || inRun(p.cwd) || inRun(p.exe)) return true
  return (p.cmd ?? '').includes(runDir) && typeof p.pidNs === 'string' && p.pidNs !== ownPidNs
}

/**
 * 台子的端口窗口（--ports <头>-<尾>，C1 起可选）：DSH 用 --port，假上游用下一个，另起的 DSH 往上用到窗口的尾为止。
 * 窗口要在接缝库收的段之内（接缝库的 PORT_RANGE），至少两个端口；--port 要留出下一个给假上游。不成立的给出错的说法（字符串），成立的给窗口。
 * @param {string} text @param {number} port @param {{ first: number, last: number }} allowed
 * @returns {{ first: number, last: number } | string}
 */
export function portWindow(text, port, allowed) {
  const m = /^(\d{1,5})-(\d{1,5})$/.exec(String(text))
  if (m === null) return `--ports 要写成 <头>-<尾>（如 3200-3209）：${text}`
  const first = Number(m[1])
  const last = Number(m[2])
  if (!(first >= allowed.first && last <= allowed.last && last > first)) return `--ports 要在接缝库收的 ${allowed.first}–${allowed.last} 之内、至少两个端口：${text}`
  if (!(Number.isInteger(port) && port >= first && port <= last - 1)) return `--port 只收 ${first}–${last - 1}（下一个端口给沙箱里的假上游）：${port}`
  return { first, last }
}
