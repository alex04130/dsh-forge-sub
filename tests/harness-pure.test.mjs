// 整机台子（claude-bridge 方案 4.6、H1a）的纯函数：tools/bridge-harness/lib/pure.mjs。不起进程、不碰文件、不连网。
// 台子各行靠这些函数判「对得上」：去布局与搜查管证据干不干净，dshItems / wireItems / compareTools 管 DSH 交给桥的请求与假上游收到的请求怎样比。
// 线上请求体照 2.1.332 上真看到的形状写（5.x：role:'system' 消息、一块 CLI 的提醒；4.x：第一条 user 与工具结果里的提醒、结果末尾的 \n、
// 套在提醒里的插话包装话；DSH 0.3 上带外框的时间读数被 CLI 放成工具结果之后单独一条 role:'system' 消息，外面照样是包装话）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MID_TURN_WRAP, NATIVE_PREFIX, READING_FRAMED_SINCE, REMINDER_PREFIX, compareTools, compareVersions, dshItems, firstDifference, forbiddenIn, gaps, instanceOfDir, isRunProcess, makeScrubber, pathView,
  placeReadings, portWindow, pushedReading, readingOnWire, readingPlacement, readingWhereExpected, retryFacts, systemBlocks, unwrapMidTurn, wireItems,
} from '../tools/bridge-harness/lib/pure.mjs'

const toNative = (/** @type {string} */ name) => name.replace(/[^A-Za-z0-9_-]/g, '_')
const wrapped = (/** @type {string} */ text) => `${MID_TURN_WRAP}${text}\n\nThis is how Claude Code surfaces messages the user sends mid-turn — within the running turn. Address the message above as you continue this turn.`
const dshReminder = `${REMINDER_PREFIX}\nThe following information describes your current session:\n\nCurrent working directory: "/w".\n</system-reminder>`

// ── 去布局与搜查 ──

test('去布局：给的对照长的先换，再兜底换主目录、/run/user/<uid>、/tmp/、邮箱，键也换', () => {
  const scrub = makeScrubber([['/srv/scratch/run-1', '<run>'], ['/srv/scratch/run-1/module', '<copy>'], ['sk-ant-oat01-fixture-abc', '<token>']])
  const out = scrub({
    a: '/srv/scratch/run-1/module/plugin.js', b: '/srv/scratch/run-1/x', c: 'Bearer sk-ant-oat01-fixture-abc', d: '/home/someone/x', e: '/run/user/1001/s',
    f: 'see /tmp/abc', g: 'mail h1@example.invalid', ['/home/someone/k']: 1, n: 5, arr: ['/home/x/y'],
  })
  assert.deepEqual(out, {
    a: '<copy>/plugin.js', b: '<run>/x', c: 'Bearer <token>', d: '<home>/x', e: '/run/user/<uid>/s', f: 'see <tmp>/abc', g: 'mail ***@example.invalid', ['<home>/k']: 1, n: 5, arr: ['<home>/y'],
  })
})

test('去布局：太短的对照（≤3 个字）不换，免得把常见字串换掉', () => {
  assert.equal(makeScrubber([['abc', '<x>']])('abcdef'), 'abcdef')
})

test('搜查：主目录、DSH 目录、/tmp 路径、没打码的邮箱、地址里的 token、给的原文都报出来', () => {
  assert.deepEqual(forbiddenIn('/home/u/x'), ['主目录路径'])
  assert.deepEqual(forbiddenIn('~/.dsh/profiles'), ['DSH 目录'])
  assert.deepEqual(forbiddenIn('/tmp/x'), ['/tmp 路径'])
  assert.deepEqual(forbiddenIn('a@b.example'), ['邮箱'])
  assert.deepEqual(forbiddenIn('http://127.0.0.1:1/?token=abc123'), ['地址里的 token 参数'])
  assert.deepEqual(forbiddenIn('xx sk-fixture-1 yy', [['夹具令牌', 'sk-fixture-1']]), ['夹具令牌'])
})

test('搜查：去布局之后的输出是干净的（<tmp>/、打了码的邮箱、打了码的 token 不报）', () => {
  const scrub = makeScrubber([])
  const text = JSON.stringify(scrub({ a: '/home/u/x', b: '/tmp/y', c: 'h1@example.invalid' })) + ' ?token=<redacted> ?token=…'
  assert.deepEqual(forbiddenIn(text), [])
})

test('搜查：纯字母数字的原文（用户名一类）按整词找，别的词里含着它不算', () => {
  assert.deepEqual(forbiddenIn('quintonly', [['用户名', 'quint']]), [])
  assert.deepEqual(forbiddenIn('by quint.', [['用户名', 'quint']]), ['用户名'])
})

// ── DSH 那一边 ──

test('DSH 的消息摊开：user 的每个非空文字块、中途 system 写成 [system]、助手文字合一项再跟调用（加前缀、规整名字）、结果一项', () => {
  const items = dshItems([
    { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'text', text: '' }, { type: 'text', text: dshReminder }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'think' }, { type: 'text', text: 'a' }, { type: 'text', text: 'b' }, { type: 'tool-call', id: 'c1', name: 'fs.read', arguments: '{"x":1}' }] },
    { role: 'tool', toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'r1' }, { type: 'text', text: 'r2' }] },
    { role: 'system', content: [{ type: 'text', text: ' note ' }] },
  ], toNative)
  assert.deepEqual(items, [
    { k: 'user-text', text: 'hi' },
    { k: 'user-text', text: dshReminder },
    { k: 'assistant-text', text: 'a\nb' },
    { k: 'call', id: 'c1', name: NATIVE_PREFIX + 'fs_read', input: { x: 1 } },
    { k: 'result', id: 'c1', text: 'r1\nr2', isError: true },
    { k: 'user-text', text: '[system]\nnote' },
  ])
})

// ── 线上那一边 ──

test('5.x 形状：CLI 的 role:system 消息与对不上 DSH 原文的提醒块算 CLI 加的，DSH 自己以 <system-reminder> 开头的上下文照常算一项', () => {
  const body = { messages: [
    { role: 'user', content: [{ type: 'text', text: `${REMINDER_PREFIX}\nAs you answer the user's questions…</system-reminder>` }, { type: 'text', text: 'hi' }, { type: 'text', text: dshReminder }] },
    { role: 'system', content: [{ type: 'text', text: '# Environment' }] },
  ] }
  const out = wireItems(body, ['hi', dshReminder])
  assert.deepEqual(out.items, [{ k: 'user-text', text: 'hi' }, { k: 'user-text', text: dshReminder }])
  assert.equal(out.cliAdded.systemMessages, 1)
  assert.equal(out.cliAdded.reminderBlocks, 1)
  // 不给 DSH 的原文时，DSH 的提醒也被当成 CLI 加的（台子各行都给，这条说明为什么要给）
  assert.deepEqual(wireItems(body).items, [{ k: 'user-text', text: 'hi' }])
})

test('4.x 形状：工具结果里的提醒块去掉，结果文字末尾的 \\n 只在这个结果有提醒时去掉一个', () => {
  const body = { messages: [
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'go' }, { type: 'tool_use', id: 't1', name: 'mcp__dsh__read', input: { a: 1 } }, { type: 'tool_use', id: 't2', name: 'mcp__dsh__read', input: {} }] },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'one\n' }, { type: 'text', text: `${REMINDER_PREFIX}\n<total_tokens>1</total_tokens>\n</system-reminder>` }] },
      { type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'two\n' },
    ] },
  ] }
  const out = wireItems(body)
  assert.deepEqual(out.items, [
    { k: 'assistant-text', text: 'go' },
    { k: 'call', id: 't1', name: 'mcp__dsh__read', input: { a: 1 } },
    { k: 'call', id: 't2', name: 'mcp__dsh__read', input: {} },
    { k: 'result', id: 't1', text: 'one', isError: false },
    { k: 'result', id: 't2', text: 'two\n', isError: true },
  ])
  assert.deepEqual({ ...out.cliAdded }, { systemMessages: 0, reminderBlocks: 0, resultReminders: 1, resultTrailingNewlines: 1, thinkingBlocks: 1, midTurnWrapped: 0, midTurnInResult: 0, midTurnInSystem: 0, mergedNewlines: 0 })
})

test('插话的包装话：5.x 的文字块与 4.x 工具结果里套着提醒的那块都还原成原文，排在这条消息的结果之后', () => {
  const five = wireItems({ messages: [{ role: 'user', content: [{ type: 'text', text: wrapped('blue') }, { type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }] })
  assert.deepEqual(five.items, [{ k: 'result', id: 't1', text: 'ok', isError: false }, { k: 'user-text', text: 'blue' }])
  assert.equal(five.cliAdded.midTurnWrapped, 1)
  assert.equal(five.cliAdded.midTurnInResult, 0)
  const four = wireItems({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [
    { type: 'text', text: 'ok\n' }, { type: 'text', text: `${REMINDER_PREFIX}\n${wrapped('blue')}\n</system-reminder>\n` },
  ] }] }] })
  assert.deepEqual(four.items, [{ k: 'result', id: 't1', text: 'ok', isError: false }, { k: 'user-text', text: 'blue' }])
  assert.equal(four.cliAdded.midTurnInResult, 1)
  assert.equal(four.cliAdded.resultTrailingNewlines, 1)
})

// DSH 0.3 的时间读数（套了外框）与 0.2.3 的（没套），照两版第 2 行线上真看到的样子写
const reading = 'Time sampled while preparing turn 1, step 2: 2026-12-17T21:17:38+00:00[UTC]\nBrowser time zone for this request: unavailable. Ask the user to clarify otherwise-unqualified dates and times.\nElapsed since the preceding step context: 12m 0s.'
const framedReading = `${REMINDER_PREFIX}\n${reading}\n</system-reminder>`

test('system 消息不整条跳过：里面包着插话的块还原成一项 system-text（照实和 DSH 的 user 文字对不上），与 DSH 原文相同的块也算一项，一项都没有的才算 CLI 的', () => {
  const body = { messages: [
    { role: 'system', content: [{ type: 'text', text: '# Environment' }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'gate passed' }] }] },
    { role: 'system', content: [{ type: 'text', text: wrapped(framedReading), cache_control: { type: 'ephemeral', ttl: '1h' } }] },
  ] }
  const out = wireItems(body, [framedReading])
  assert.deepEqual(out.items, [{ k: 'result', id: 't1', text: 'gate passed', isError: false }, { k: 'system-text', text: framedReading }])
  assert.equal(out.cliAdded.systemMessages, 1)
  assert.equal(out.cliAdded.midTurnWrapped, 1)
  assert.equal(out.cliAdded.midTurnInSystem, 1)
  assert.equal(out.cliAdded.midTurnInResult, 0)
  // DSH 那边读数是 user：逐项比在这一项上对不上（角色变了，台子不替它抹平）
  const expected = [{ k: 'result', id: 't1', text: 'gate passed', isError: false }, { k: 'user-text', text: framedReading }]
  assert.deepEqual(firstDifference(expected, out.items), { index: 1, expected: expected[1], actual: out.items[1] })
  // 没包装、与 DSH 原文逐字相同的块也是一项；对不上的照旧算 CLI 的
  const plain = wireItems({ messages: [{ role: 'system', content: [{ type: 'text', text: framedReading }] }, { role: 'system', content: 'other' }] }, [framedReading])
  assert.deepEqual(plain.items, [{ k: 'system-text', text: framedReading }])
  assert.equal(plain.cliAdded.systemMessages, 1)
  assert.equal(plain.cliAdded.midTurnWrapped, 0)
  // 0.2.3 的样子不变：插话在交结果的那条 user 里，还原成 user 文字
  const old = wireItems({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'gate passed' }] }, { type: 'text', text: wrapped(reading) }] }] }, [reading])
  assert.deepEqual(old.items, [{ k: 'result', id: 't1', text: 'gate passed', isError: false }, { k: 'user-text', text: reading }])
  assert.equal(old.cliAdded.midTurnInSystem, 0)
})

test('找推给原生的读数：按 DSH 的读数原文找，带外框的（DSH 0.3）与不带的（0.2.3）都找得到；stdin 只记前 160 个字，一次推几项时以读数开头也算', () => {
  const frame = (/** @type {string} */ text, priority = 'next') => ({ type: 'user', priority, text: text.slice(0, 160) })
  const start = frame('H1 row 2: pass the gate, it takes a while.Time sampled while preparing turn 1, step 1: …', 'none')
  for (const r of [reading, framedReading]) {
    const pushed = frame(r)
    assert.equal(pushedReading([start, pushed], [r]), pushed)
    // 一次推了读数和别的：读数在前
    const joined = frame(r + 'and more')
    assert.equal(pushedReading([start, joined], [r]), joined)
  }
  // 短于 160 个字的读数：帧以它开头（一次推了读数和别的）
  assert.deepEqual(pushedReading([frame('short reading')], ['short reading']), frame('short reading'))
  assert.deepEqual(pushedReading([frame('short reading and more')], ['short reading']), frame('short reading and more'))
  // 别的读数、只对上一半、不是 user 帧、没有读数：都不算
  assert.equal(pushedReading([start, frame(reading)], [framedReading]), null)
  assert.equal(pushedReading([frame(framedReading.slice(0, 100))], [framedReading]), null)
  assert.equal(pushedReading([{ type: 'control_request', text: reading }], [reading]), null)
  assert.equal(pushedReading([start, frame(reading)], []), null)
  assert.equal(pushedReading([start, frame(reading)], ['']), null)
  // 旧的找法（开头是 Time sampled）在带外框的读数上找不到：这一条就是为它改的
  assert.equal([frame(framedReading)].find((f) => /^Time sampled while preparing turn \d+, step 2:/.test(f.text)), undefined)
})

test('retryFacts：坏工具参数的新码从 0.2.3-alpha.3 起，failure 带 status 与 providerRetryAfterMs 从 0.2.3-alpha.4 起；认不出的版本是 null', () => {
  assert.deepEqual(retryFacts('0.2.3-alpha.2'), { invalidToolArguments: false, httpFacts: false })
  assert.deepEqual(retryFacts('0.2.3-alpha.3'), { invalidToolArguments: true, httpFacts: false })
  for (const v of ['0.2.3-alpha.4', '0.3.0-alpha.1', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0']) assert.deepEqual(retryFacts(v), { invalidToolArguments: true, httpFacts: true }, v)
  for (const v of [null, undefined, '', '0.3']) assert.equal(retryFacts(v), null, String(v))
})

test('读数的位置按 DSH 版本：0.2.3-alpha.2 及以前不带外框、在 user 里；0.2.3-alpha.3 起（含 0.3 的各个 rc）带外框、成 system；版本认不出给 null', () => {
  const user = { framed: false, role: 'user', k: 'user-text' }
  const system = { framed: true, role: 'system', k: 'system-text' }
  assert.equal(READING_FRAMED_SINCE, '0.2.3-alpha.3')
  for (const v of ['0.2.3-alpha.2', '0.2.3-alpha.1', '0.2.2', '0.1.9', 'v0.2.3-alpha.2']) assert.deepEqual(readingPlacement(v), user, v)
  for (const v of ['0.2.3-alpha.3', '0.2.3-alpha.4', '0.2.3-alpha.10', '0.2.3-beta.1', '0.2.3', '0.3.0-alpha.1', '0.3.0-rc.3', '0.3.0', '1.0.0']) assert.deepEqual(readingPlacement(v), system, v)
  for (const v of [null, undefined, '', 'x', '0.3', '0.3.0-']) assert.equal(readingPlacement(v), null, String(v))
  // semver 的先后：预发布排在正式版之前，数字段按数比、排在字串段之前，段少的在前
  assert.ok(/** @type {number} */ (compareVersions('0.2.3-alpha.9', '0.2.3-alpha.10')) < 0)
  assert.ok(/** @type {number} */ (compareVersions('0.3.0-rc.3', '0.3.0')) < 0)
  assert.ok(/** @type {number} */ (compareVersions('1.0.0-1', '1.0.0-alpha')) < 0)
  assert.ok(/** @type {number} */ (compareVersions('1.0.0-alpha', '1.0.0-alpha.1')) < 0)
  assert.ok(/** @type {number} */ (compareVersions('0.10.0', '0.9.9')) > 0)
  assert.equal(compareVersions('0.3.0-rc.3', '0.3.0-rc.3'), 0)
})

test('读数在线上的位置：0.3 是工具结果之后紧跟着的单独一条 system 消息、原文连外框；0.2.3 是交结果那条 user 里结果之后的插话；剥了外框、挪了位置、角色不对都不算', () => {
  const resultMsg = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'gate passed' }] }] }
  const head = [{ role: 'system', content: [{ type: 'text', text: '# Environment' }] }, { role: 'user', content: [{ type: 'text', text: 'go' }] }, { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'mcp__dsh__h1_gate', input: {} }] }]
  const sysMsg = (/** @type {string} */ text) => ({ role: 'system', content: [{ type: 'text', text: wrapped(text), cache_control: { type: 'ephemeral', ttl: '1h' } }] })
  const fresh = { messages: [...head, resultMsg, sysMsg(framedReading)] }
  const old = { messages: [...head, { role: 'user', content: [...resultMsg.content, { type: 'text', text: wrapped(reading) }] }] }
  const v03 = readingPlacement('0.3.0-rc.3')
  const v023 = readingPlacement('0.2.3-alpha.2')
  assert.deepEqual(readingOnWire(fresh, framedReading), { index: 4, role: 'system', resultIndex: 3, textBlocks: 1, inResultBlock: false, afterResultBlock: false, framed: true })
  assert.equal(readingWhereExpected(readingOnWire(fresh, framedReading), v03), true)
  assert.deepEqual(readingOnWire(old, reading), { index: 3, role: 'user', resultIndex: 3, textBlocks: 1, inResultBlock: false, afterResultBlock: true, framed: false })
  assert.equal(readingWhereExpected(readingOnWire(old, reading), v023), true)
  // 版本与样子对不上：两边互换都不算
  assert.equal(readingWhereExpected(readingOnWire(fresh, framedReading), v023), false)
  assert.equal(readingWhereExpected(readingOnWire(old, reading), v03), false)
  // 剥了外框（线上只剩里面的文字）：按 DSH 原文找不到，模型读不到原文就不算
  const stripped = { messages: [...head, resultMsg, sysMsg(reading)] }
  assert.equal(readingOnWire(stripped, framedReading), null)
  assert.equal(readingWhereExpected(readingOnWire(stripped, framedReading), v03), false)
  // DSH 交来的读数没带外框、版本却是 0.3（或反过来）：样子与版本对不上，不算
  assert.equal(readingWhereExpected(readingOnWire({ messages: [...head, resultMsg, sysMsg(reading)] }, reading), v03), false)
  // 0.3：不紧跟结果、和别的块挤在一条里、落在 user 里，都不算
  assert.equal(readingWhereExpected(readingOnWire({ messages: [...head, resultMsg, { role: 'system', content: 'other' }, sysMsg(framedReading)] }, framedReading), v03), false)
  assert.equal(readingWhereExpected(readingOnWire({ messages: [...head, resultMsg, { role: 'system', content: [{ type: 'text', text: 'x' }, ...sysMsg(framedReading).content] }] }, framedReading), v03), false)
  assert.equal(readingWhereExpected(readingOnWire({ messages: [...head, resultMsg, { role: 'user', content: [{ type: 'text', text: wrapped(framedReading) }] }] }, framedReading), v03), false)
  // 0.2.3：插话在结果之前、在工具结果里面、在另一条 user 里，都不算
  assert.equal(readingWhereExpected(readingOnWire({ messages: [...head, { role: 'user', content: [{ type: 'text', text: wrapped(reading) }, ...resultMsg.content] }] }, reading), v023), false)
  assert.equal(readingWhereExpected(readingOnWire({ messages: [...head, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'gate passed' }, { type: 'text', text: wrapped(reading) }] }] }] }, reading), v023), false)
  assert.equal(readingWhereExpected(readingOnWire({ messages: [...head, resultMsg, { role: 'user', content: [{ type: 'text', text: wrapped(reading) }] }] }, reading), v023), false)
  // 0.2.3：插话在前面一步交结果的那条 user 里（后面还有交结果的消息）、在第二个工具结果里面，都不算
  const earlier = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't0', content: 'x' }, { type: 'text', text: wrapped(reading) }] }
  assert.equal(readingWhereExpected(readingOnWire({ messages: [...head, earlier, { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'n', input: {} }] }, resultMsg] }, reading), v023), false)
  assert.equal(readingWhereExpected(readingOnWire({ messages: [...head, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't0', content: 'x' }, { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: wrapped(reading) }] }] }] }, reading), v023), false)
  // 找不到、版本认不出：不算
  assert.equal(readingOnWire(fresh, ''), null)
  assert.equal(readingWhereExpected(readingOnWire(fresh, framedReading), null), false)
})

test('逐项比按版本：0.3 上 DSH 的读数 user 文字换成 system-text 就与线上逐项对上，别的项不动；0.2.3 上照原样对上', () => {
  const dsh = dshItems([
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'h1_gate', arguments: '{}' }] },
    { role: 'tool', toolCallId: 't1', content: [{ type: 'text', text: 'gate passed' }] },
    { role: 'user', content: [{ type: 'text', text: framedReading }], source: { kind: 'time-context' } },
  ], toNative)
  const wireBody = { messages: [
    { role: 'system', content: [{ type: 'text', text: '# Environment' }] },
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: NATIVE_PREFIX + 'h1_gate', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'gate passed' }] }] },
    { role: 'system', content: [{ type: 'text', text: wrapped(framedReading) }] },
  ] }
  const wire = wireItems(wireBody, ['go', framedReading])
  const placed = placeReadings(dsh, [framedReading], 'system-text')
  assert.deepEqual(placed.slice(0, 3), dsh.slice(0, 3))
  assert.deepEqual(placed[3], { k: 'system-text', text: framedReading })
  assert.equal(firstDifference(placed, wire.items), null)
  // 不换照旧对不上（台子不替它抹平：只有按版本定了期望才换）
  assert.equal(firstDifference(dsh, wire.items)?.index, 3)
  // 只换给的读数：同样文字的 assistant-text、别的 user 文字不动
  assert.deepEqual(placeReadings([{ k: 'user-text', text: 'go' }, { k: 'assistant-text', text: framedReading }], [framedReading], 'system-text'), [{ k: 'user-text', text: 'go' }, { k: 'assistant-text', text: framedReading }])
  // 0.2.3：换成 user-text 等于不换
  assert.deepEqual(placeReadings(dsh, [framedReading], 'user-text'), dsh)
})

test('种入重建：CLI 把相连的 user 并成一条，前面各块末尾多的 \\n 去掉后与 DSH 原文相同才算它加的', () => {
  const dsh = ['first line', dshReminder, 'Time sampled']
  const body = { messages: [{ role: 'user', content: [{ type: 'text', text: 'first line\n' }, { type: 'text', text: dshReminder + '\n' }, { type: 'text', text: 'Time sampled' }] }] }
  const out = wireItems(body, dsh)
  assert.deepEqual(out.items, dsh.map((text) => ({ k: 'user-text', text })))
  assert.equal(out.cliAdded.mergedNewlines, 2)
  // DSH 原文本身以 \n 结尾的不动；去掉也对不上 DSH 原文的不动
  const own = wireItems({ messages: [{ role: 'user', content: [{ type: 'text', text: 'ends\n' }, { type: 'text', text: 'other\n' }] }] }, ['ends\n', 'x'])
  assert.deepEqual(own.items.map((i) => i.text), ['ends\n', 'other\n'])
  assert.equal(own.cliAdded.mergedNewlines, 0)
})

test('插话的包装话：不是包装话的回 null；没有结尾那段时取开头之后的全部', () => {
  assert.equal(unwrapMidTurn('hello'), null)
  assert.equal(unwrapMidTurn(`${REMINDER_PREFIX}\nhello`), null)
  assert.equal(unwrapMidTurn(MID_TURN_WRAP + 'x y'), 'x y')
  assert.equal(unwrapMidTurn(wrapped('x')), 'x')
})

test('逐项比：全对上是 null；第一处不同给出位置与两边', () => {
  const a = [{ k: 'user-text', text: 'a' }, { k: 'user-text', text: 'b' }]
  assert.equal(firstDifference(a, a), null)
  assert.deepEqual(firstDifference(a, [a[0]]), { index: 1, expected: a[1], actual: null })
  assert.deepEqual(firstDifference(a, [a[0], { k: 'user-text', text: 'c' }]), { index: 1, expected: a[1], actual: { k: 'user-text', text: 'c' } })
})

test('system：第一块是归属块、最后一块是交给 CLI 的，中间的是 CLI 的固定块', () => {
  assert.deepEqual(systemBlocks({ system: [{ type: 'text', text: 'x-anthropic-billing-header: …' }, { type: 'text', text: 'You are a Claude agent.' }, { type: 'text', text: 'DSH system' }] }),
    { attribution: 'x-anthropic-billing-header: …', cliBlocks: ['You are a Claude agent.'], last: 'DSH system' })
  assert.deepEqual(systemBlocks({ system: 'only' }), { attribution: 'only', cliBlocks: [], last: null })
  assert.deepEqual(systemBlocks({}), { attribution: null, cliBlocks: [], last: null })
})

test('工具表：一致时干净；defer_loading、表外工具、少了的、schema 或说明差一个字都报出来', () => {
  const dsh = [{ name: 'read', description: 'Read a file.', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } }]
  const same = [{ name: 'mcp__dsh__read', description: 'Read a file.', input_schema: dsh[0].parameters }]
  const ok = compareTools(dsh, same, toNative)
  assert.equal(ok.onlyDshTools, true)
  assert.deepEqual([ok.deferLoading, ok.extra, ok.missing, ok.schemaMismatch, ok.descriptionMismatch], [[], [], [], [], []])
  assert.deepEqual(ok.keySets, ['description,input_schema,name'])
  assert.equal(ok.eagerAll, false)
  assert.equal(ok.maxWireNameLength, 'mcp__dsh__read'.length)
  const eager = compareTools(dsh, [{ ...same[0], eager_input_streaming: true }], toNative)
  assert.equal(eager.eagerAll, true)
  assert.deepEqual(eager.keySets, ['description,eager_input_streaming,input_schema,name'])
  const bad = compareTools(dsh, [
    { name: 'mcp__dsh__read', description: 'Read a file', input_schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'], additionalProperties: false } },
    { name: 'DeferredToolPlaceholder', description: '', input_schema: {}, defer_loading: true },
  ], toNative)
  assert.equal(bad.onlyDshTools, false)
  assert.deepEqual(bad.deferLoading, ['DeferredToolPlaceholder'])
  assert.deepEqual(bad.extra, ['DeferredToolPlaceholder'])
  assert.deepEqual(bad.schemaMismatch, ['mcp__dsh__read'])
  assert.deepEqual(bad.descriptionMismatch, [{ name: 'mcp__dsh__read', bytes: { dsh: 12, wire: 11 } }])
  assert.deepEqual(compareTools(dsh, [], toNative).missing, ['mcp__dsh__read'])
})

test('工具表：schema 的键顺序不同也算不一样（逐字比）', () => {
  const dsh = [{ name: 'a', description: '', parameters: { type: 'object', properties: {} } }]
  assert.deepEqual(compareTools(dsh, [{ name: 'mcp__dsh__a', description: '', input_schema: { properties: {}, type: 'object' } }], toNative).schemaMismatch, ['mcp__dsh__a'])
})

test('间隔：相邻两个时刻的差', () => {
  assert.deepEqual(gaps([0, 30_000, 60_100]), [30_000, 30_100])
  assert.deepEqual(gaps([5]), [])
})

test('证据里的路径：运行目录下的写成 <run>/…，沙箱的 /tmp 下的照写，别的只写 <other>', () => {
  assert.equal(pathView('/r/run-1', '/r/run-1/home/state/runtime-cwd'), '<run>/home/state/runtime-cwd')
  assert.equal(pathView('/r/run-1', '/r/run-1'), '<run>')
  assert.equal(pathView('/r/run-1', '/r/run-10/x'), '<other>')
  assert.equal(pathView('/r/run-1', '/tmp/h1-r23-cwd'), '/tmp/h1-r23-cwd')
  assert.equal(pathView('/r/run-1', '/tmpx/a'), '<other>')
  assert.equal(pathView('/r/run-1', '/srv/a'), '<other>')
  assert.equal(pathView('/r/run-1', undefined), null)
})

test('桥的项目目录名：认出主人进程号与陈旧时限，别的样子给 null', () => {
  assert.deepEqual(instanceOfDir('forge-bridge-p123-s630000-9f1c2b'), { pid: 123, staleMs: 630000 })
  assert.equal(instanceOfDir('forge-bridge-h1r23control'), null)
  assert.equal(instanceOfDir('forge-bridge-p12-s3-'), null)
  assert.equal(instanceOfDir('-tmp-h1-r23-cwd'), null)
  assert.equal(instanceOfDir(null), null)
})

test('运行留下的进程：环境、工作目录、可执行文件在运行目录里的算；命令行只提到运行目录的，只有在沙箱的 PID 命名空间里才算', () => {
  const run = '/r/run-1'
  const own = 'pid:[1]'
  assert.equal(isRunProcess({ environ: `A=1\0SEAMS_RUN_DIR=${run}\0`, pidNs: own }, run, own), true)
  assert.equal(isRunProcess({ cwd: run + '/home', pidNs: own }, run, own), true)
  assert.equal(isRunProcess({ exe: run + '/module/node_modules/x/claude', pidNs: own }, run, own), true)
  assert.equal(isRunProcess({ cmd: `node ${run}/module/x.js`, pidNs: 'pid:[2]' }, run, own), true)
  // 宿主机上别人的 shell 只是在命令行里提到运行目录：不算（收尾时不杀它）
  assert.equal(isRunProcess({ cmd: `/bin/bash -c ls ${run}/results`, cwd: '/srv', pidNs: own }, run, own), false)
  assert.equal(isRunProcess({ cmd: `ls ${run}`, pidNs: null }, run, own), false)
  // 前缀相同的别的运行目录不算
  assert.equal(isRunProcess({ cwd: '/r/run-10', environ: 'SEAMS_RUN_DIR=/r/run-10\0', pidNs: own }, run, own), false)
})

test('端口窗口：头-尾在接缝库的段之内、至少两个端口，--port 留出下一个给假上游；缺省窗口 3250-3259 收原来的 3250–3258', () => {
  const allowed = { first: 3200, last: 3299 }
  assert.deepEqual(portWindow('3200-3209', 3200, allowed), { first: 3200, last: 3209 })
  assert.deepEqual(portWindow('3200-3209', 3208, allowed), { first: 3200, last: 3209 })
  assert.deepEqual(portWindow('3250-3259', 3258, allowed), { first: 3250, last: 3259 })
  // --port 是窗口的尾：没有给假上游的下一个端口
  assert.equal(typeof portWindow('3200-3209', 3209, allowed), 'string')
  assert.equal(typeof portWindow('3200-3209', 3199, allowed), 'string')
  assert.equal(typeof portWindow('3200-3209', 3250, allowed), 'string')
  // 出了接缝库的段、倒着写、只有一个端口、写法不对
  assert.equal(typeof portWindow('3190-3209', 3200, allowed), 'string')
  assert.equal(typeof portWindow('3290-3300', 3290, allowed), 'string')
  assert.equal(typeof portWindow('3209-3200', 3200, allowed), 'string')
  assert.equal(typeof portWindow('3200-3200', 3200, allowed), 'string')
  assert.equal(typeof portWindow('3200', 3200, allowed), 'string')
  assert.equal(typeof portWindow('a-b', 3200, allowed), 'string')
})
