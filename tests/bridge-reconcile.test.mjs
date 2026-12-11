// @ts-check
// 对账与账本（claude-bridge 方案 B4；MB §2.3、§2.5、§4.2）：bridge/reconcile.js 与 bridge/ledger.js 都是纯函数，这里只喂 DSH 形状的消息、看计划。
// 三张表各一行一个 test：MB §2.3 的每条规则（含「nonce 对上、调用 id 集合对不上」、空 system 消息）、§2.5 的每一行、§4.2 的 A–M（不含 ChatGPT 的代价）。
// 另加两条：账号不同就重建；切号回调把原生关掉之后重建。
// 会话的前几步也照真的走：从 none 起 rebuild，桥输出后记占位，DSH 带着真 id 回来时认领。不起进程、不碰文件。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inputItems, reconcile, splitRequest, SYSTEM_MARK } from '../bridge/reconcile.js'
import { contentHash, headOf, openLedger, withDelivered, withPlaceholder } from '../bridge/ledger.js'
import { isEmptyInput, toItems } from '../bridge/transcript.js'

/**
 * @typedef {import('../bridge/ledger.js').DshMessage} DshMessage
 * @typedef {import('../bridge/ledger.js').Ledger} Ledger
 * @typedef {import('../bridge/reconcile.js').BridgeState} BridgeState
 * @typedef {import('../bridge/reconcile.js').BridgeRequest} BridgeRequest
 * @typedef {import('../bridge/reconcile.js').Plan} Plan
 * @typedef {{ ledger: Ledger | null, state: BridgeState }} Live
 * @typedef {{
 *   kind: Plan['kind'], reason?: string, start?: string, teardown?: string,
 *   seed?: string[], tail?: string[], results?: string[], inputs?: string[],
 * }} Expect
 * @typedef {{ name: string, live: () => Live, messages: DshMessage[], over?: Partial<BridgeRequest>, expect: Expect }} Row
 */

// —— DSH 形状的消息 ——

/** @param {string} id @param {...string} texts @returns {DshMessage} */
const sys = (id, ...texts) => ({ id, role: 'system', content: texts.map((text) => ({ type: 'text', text })), source: { kind: 'system-prompt' } })
/** @param {string} id @param {string | null} text null：content [] @returns {DshMessage} */
const user = (id, text) => ({ id, role: 'user', content: text === null ? [] : [{ type: 'text', text }], source: { kind: 'user' } })
/**
 * @param {string} id
 * @param {{ text?: string, calls?: string[], nonce?: string, reasoning?: string, provider?: string }} [o]
 * @returns {DshMessage}
 */
const asst = (id, o = {}) => ({
  id,
  role: 'assistant',
  content: [
    ...(o.reasoning === undefined ? [] : [{ type: 'reasoning', text: o.reasoning }]),
    ...(o.text === undefined ? [] : [{ type: 'text', text: o.text }]),
    ...(o.calls ?? []).map((callId) => ({ type: 'tool-call', id: callId, name: 'read', arguments: JSON.stringify({ path: callId }) })),
  ],
  source: {
    kind: 'model',
    provider: o.provider ?? 'forge-claude',
    model: 'claude-m',
    ...(o.nonce === undefined ? {} : { replayState: { response: { nonce: o.nonce } } }),
  },
})
/** @param {string} id @param {string} callId @param {string} text @param {boolean} [isError] @returns {DshMessage} */
const result = (id, callId, text, isError = false) => ({
  id, role: 'tool', toolCallId: callId, isError, content: [{ type: 'text', text }], source: { kind: 'tool', callId },
})

const TOOLS = [{ name: 'read', description: '读一个文件', parameters: { type: 'object', properties: { path: { type: 'string' } } } }]
const BASE = { tools: TOOLS, model: 'claude-m', accountId: 'acct-a' }
/** @param {DshMessage[]} messages @param {Partial<BridgeRequest>} [over] @returns {BridgeRequest} */
const req = (messages, over = {}) => ({ ...BASE, ...over, messages })

/** @type {BridgeState} */ const NONE = { kind: 'none' }
/** @type {BridgeState} */ const IDLE = { kind: 'idle' }
/** @type {BridgeState} */ const DEAD = { kind: 'dead' }
/** @type {BridgeState} */ const STREAMING = { kind: 'streaming' }
/** @param {...string} pending @returns {BridgeState} */
const suspended = (...pending) => ({ kind: 'suspended', pending })

// —— 一段会话：u1 → a1（调 c1、c2）→ t1、t2 → a2（只有文字）→ u2 → a3（调 c3）→ t3 ——

const s0 = sys('s0', '你是写代码的助手。')
const u1 = user('u1', '看看这两个文件')
const a1 = asst('a1', { text: '先读两个文件', calls: ['c1', 'c2'], nonce: 'n1', reasoning: '想一想' })
const t1 = result('t1', 'c1', '第一个文件的全文'.repeat(40))
const t2 = result('t2', 'c2', '第二个文件')
const a2 = asst('a2', { text: '读完了', nonce: 'n2' })
const u2 = user('u2', '再看第三个')
const a3 = asst('a3', { text: '好', calls: ['c3'], nonce: 'n3' })
const t3 = result('t3', 'c3', '第三个文件')
/** t1 被 DSH 的裁剪器原地裁短：同一 MessageId、内容变了。 */
const t1Pruned = result('t1', 'c1', '第一个文件的全文…[已裁剪]…全文')
const H1 = [s0, u1, a1]
const H2 = [...H1, t1, t2, a2]
const H3 = [...H2, u2, a3]

/** @param {Plan} plan */
function ledgerOf(plan) {
  assert.ok(plan.ledger !== null, '计划没有账本：' + JSON.stringify(plan))
  return plan.ledger
}

/** 从 none 起：DSH 送来 [s0, u1]，rebuild 起头；桥输出 a1（调 c1、c2）后记占位，原生挂起。 @returns {Live} */
function atA1() {
  const plan = reconcile(null, NONE, req([s0, u1]))
  assert.equal(plan.kind, 'rebuild')
  return { ledger: withPlaceholder(ledgerOf(plan), { nonce: 'n1', callIds: ['c1', 'c2'], text: '先读两个文件' }), state: suspended('c1', 'c2') }
}
/** 接着：DSH 带 a1 与 t1、t2 回来 → continue；桥输出 a2（只有文字），原生回合结束。 @returns {Live} */
function atA2() {
  const { ledger, state } = atA1()
  const plan = reconcile(ledger, state, req([...H1, t1, t2]))
  assert.equal(plan.kind, 'continue')
  return { ledger: withPlaceholder(ledgerOf(plan), { nonce: 'n2', callIds: [], text: '读完了' }), state: IDLE }
}
/** 接着：用户发 u2 → new-turn；桥输出 a3（调 c3），原生挂起。 @returns {Live} */
function atA3() {
  const { ledger, state } = atA2()
  const plan = reconcile(ledger, state, req([...H2, u2]))
  assert.equal(plan.kind, 'new-turn')
  return { ledger: withPlaceholder(ledgerOf(plan), { nonce: 'n3', callIds: ['c3'], text: '好' }), state: suspended('c3') }
}
/** 同一份账本，换个状态。 @param {() => Live} at @param {BridgeState} state @returns {() => Live} */
const withState = (at, state) => () => ({ ledger: at().ledger, state })
/** 没有活会话（DSH 重启、新 sessionId、回收之后）。 @returns {Live} */
const fresh = () => ({ ledger: null, state: NONE })

/** @param {readonly DshMessage[]} list */
const ids = (list) => list.map((message) => String(message.id))

/** @param {Plan} plan @param {Expect} expect */
function check(plan, expect) {
  const seen = /** @type {Record<string, unknown>} */ ({ kind: plan.kind })
  if (plan.kind === 'rebuild') {
    Object.assign(seen, { reason: plan.reason, start: plan.start, teardown: plan.teardown, seed: ids(plan.seed), tail: ids(plan.tail) })
  } else {
    if (plan.kind === 'continue') seen.results = ids(plan.results)
    seen.inputs = ids(plan.inputs)
  }
  const picked = Object.fromEntries(Object.keys(expect).map((key) => [key, seen[key]]))
  assert.deepEqual(picked, expect)
}

/** @param {string} title @param {Row[]} rows */
function table(title, rows) {
  for (const row of rows) {
    test(title + '：' + row.name, () => {
      const { ledger, state } = row.live()
      check(reconcile(ledger, state, req(row.messages, row.over)), row.expect)
    })
  }
}

// —— MB §2.3 的规则 ——

table('§2.3', [
  {
    name: '规则 1：状态 none → rebuild（不关，本来就没有原生）',
    live: withState(atA1, NONE), messages: [...H1, t1, t2],
    expect: { kind: 'rebuild', reason: 'no-session', teardown: 'none', start: 'resume' },
  },
  {
    name: '规则 1：状态 dead → rebuild（原生已关，不再关）',
    live: withState(atA1, DEAD), messages: [...H1, t1, t2],
    expect: { kind: 'rebuild', reason: 'no-session', teardown: 'none' },
  },
  {
    name: '规则 1：没有账本 → rebuild',
    live: fresh, messages: [s0, u1],
    expect: { kind: 'rebuild', reason: 'no-session', start: 'prompt', seed: [], tail: ['u1'] },
  },
  {
    name: '规则 2：头部 system 文字不同 → rebuild',
    live: atA1, messages: [sys('s0', '你是写代码的助手。另外：'), u1, a1, t1, t2],
    expect: { kind: 'rebuild', reason: 'head:system', teardown: 'interrupt-close', start: 'resume' },
  },
  {
    name: '规则 2：头部多一条 system → rebuild',
    live: atA1, messages: [s0, sys('s9', '新加的节'), u1, a1, t1, t2],
    expect: { kind: 'rebuild', reason: 'head:system' },
  },
  {
    name: '规则 2：工具表不同 → rebuild',
    live: atA1, messages: [...H1, t1, t2], over: { tools: [...TOOLS, { name: 'write', description: '写', parameters: {} }] },
    expect: { kind: 'rebuild', reason: 'head:tools' },
  },
  {
    name: '规则 2：模型不同 → rebuild',
    live: atA1, messages: [...H1, t1, t2], over: { model: 'claude-n' },
    expect: { kind: 'rebuild', reason: 'head:model' },
  },
  {
    name: '规则 2：档位不同 → rebuild',
    live: atA1, messages: [...H1, t1, t2], over: { effort: 'high' },
    expect: { kind: 'rebuild', reason: 'head:effort' },
  },
  {
    name: '规则 2：本步选到的账号不同 → rebuild',
    live: atA1, messages: [...H1, t1, t2], over: { accountId: 'acct-b' },
    expect: { kind: 'rebuild', reason: 'head:accountId' },
  },
  {
    name: '规则 3：前缀里一项 id 不变、内容变了 → rebuild',
    live: atA3, messages: [s0, u1, a1, t1Pruned, t2, a2, u2, a3, t3],
    expect: { kind: 'rebuild', reason: 'prefix' },
  },
  {
    name: '规则 3：前缀里一项内容不变、id 变了 → rebuild',
    live: atA3, messages: [s0, u1, a1, t1, t2, a2, user('u2x', '再看第三个'), a3, t3],
    expect: { kind: 'rebuild', reason: 'prefix' },
  },
  {
    name: '规则 3：请求比账本短 → rebuild',
    live: atA2, messages: [s0, u1, a1, t1],
    expect: { kind: 'rebuild', reason: 'prefix' },
  },
  {
    name: '规则 3：占位按 nonce 与调用 id 集合认领 → continue',
    live: atA1, messages: [...H1, t1, t2],
    expect: { kind: 'continue', results: ['t1', 't2'], inputs: [] },
  },
  {
    name: '规则 3：nonce 对上、调用 id 集合对不上 → rebuild',
    live: atA1, messages: [s0, u1, asst('a1', { text: '先读两个文件', calls: ['c1'], nonce: 'n1' }), t1],
    expect: { kind: 'rebuild', reason: 'prefix' },
  },
  {
    name: '规则 3：nonce 不同 → rebuild',
    live: atA1, messages: [s0, u1, asst('a1', { text: '先读两个文件', calls: ['c1', 'c2'], nonce: 'n-other' }), t1, t2],
    expect: { kind: 'rebuild', reason: 'prefix' },
  },
  {
    name: '规则 3：replayState 缺失时按调用 id 集合 + 文本哈希认领 → continue',
    live: atA1, messages: [s0, u1, asst('a1', { text: '先读两个文件', calls: ['c2', 'c1'] }), t1, t2],
    expect: { kind: 'continue', results: ['t1', 't2'] },
  },
  {
    name: '规则 3：replayState 缺失、文本不同 → rebuild',
    live: atA1, messages: [s0, u1, asst('a1', { text: '先读两个文件。', calls: ['c1', 'c2'] }), t1, t2],
    expect: { kind: 'rebuild', reason: 'prefix' },
  },
  {
    name: '规则 3：replayState 缺失、调用 id 集合不同 → rebuild',
    live: atA1, messages: [s0, u1, asst('a1', { text: '先读两个文件', calls: ['c1'] }), t1],
    expect: { kind: 'rebuild', reason: 'prefix' },
  },
  {
    name: '规则 4：suspended，P 里每个调用恰好一个结果、顺序不限 → continue',
    live: atA1, messages: [...H1, t2, t1],
    expect: { kind: 'continue', results: ['t2', 't1'], inputs: [] },
  },
  {
    name: '规则 4：suspended，结果后面跟 system 与 user → continue，二者作为输入',
    live: atA1, messages: [...H1, t1, t2, sys('s1', '时间：下午三点'), user('u9', '顺便看看测试')],
    expect: { kind: 'continue', results: ['t1', 't2'], inputs: ['s1', 'u9'] },
  },
  {
    name: '规则 4：suspended，缺一个结果 → rebuild',
    live: atA1, messages: [...H1, t1],
    expect: { kind: 'rebuild', reason: 'results', teardown: 'interrupt-close', start: 'resume' },
  },
  {
    name: '规则 4：suspended，多一个不在 P 里的结果 → rebuild',
    live: atA1, messages: [...H1, t1, t2, result('t9', 'c9', '多的')],
    expect: { kind: 'rebuild', reason: 'results' },
  },
  {
    name: '规则 4：suspended，同一个调用两个结果 → rebuild',
    live: atA1, messages: [...H1, t1, t1, t2],
    expect: { kind: 'rebuild', reason: 'results' },
  },
  {
    name: '规则 4：suspended，结果之间夹着 user → rebuild',
    live: atA1, messages: [...H1, t1, user('u9', '插话'), t2],
    expect: { kind: 'rebuild', reason: 'results' },
  },
  {
    name: '规则 4：suspended，结果齐了、user 后面又来一个结果 → rebuild',
    live: atA1, messages: [...H1, t1, t2, user('u9', '插话'), result('t9', 'c9', '后来的')],
    expect: { kind: 'rebuild', reason: 'results', start: 'resume' },
  },
  {
    name: '规则 4：idle，R 是一条 user → new-turn',
    live: atA2, messages: [...H2, u2],
    expect: { kind: 'new-turn', inputs: ['u2'] },
  },
  {
    name: '规则 4：idle，R 是 system 加 user → new-turn',
    live: atA2, messages: [...H2, sys('s1', '时间：下午三点'), u2],
    expect: { kind: 'new-turn', inputs: ['s1', 'u2'] },
  },
  {
    name: '规则 4：R 为空（DSH 重发同一请求）→ rebuild，重新采样',
    live: () => ({ ledger: ledgerOf(reconcile(null, NONE, req([s0, u1]))), state: IDLE }), messages: [s0, u1],
    expect: { kind: 'rebuild', reason: 'resend', teardown: 'close', start: 'prompt', seed: [], tail: ['u1'] },
  },
  {
    name: '规则 4：R 里有助手消息 → rebuild',
    live: atA2, messages: [...H2, u2, asst('x1', { text: '别家答的', provider: 'other' }), user('u3', '[model changed]')],
    expect: { kind: 'rebuild', reason: 'assistant', start: 'prompt', tail: ['u3'] },
  },
  {
    name: '规则 4：streaming 时来了新请求 → rebuild（先中断再关）',
    live: withState(atA2, STREAMING), messages: [...H2, u2],
    expect: { kind: 'rebuild', reason: 'streaming', teardown: 'interrupt-close' },
  },
  {
    name: '规则 4：idle，R 是工具结果 → rebuild',
    live: atA2, messages: [...H2, result('t9', 'c9', '不该有')],
    expect: { kind: 'rebuild', reason: 'not-input', teardown: 'close', start: 'resume' },
  },
  {
    name: '拆法：空 user（content []）删掉，不算 R 里的一条',
    live: atA2, messages: [...H2, user('ue', null), u2],
    expect: { kind: 'new-turn', inputs: ['u2'] },
  },
  {
    name: '拆法：只有空 user 时 R 为空 → rebuild',
    live: atA2, messages: [...H2, user('ue', null)],
    expect: { kind: 'rebuild', reason: 'resend' },
  },
  {
    name: '拆法：中途的空 system（content []）删掉，不打断前缀，也不进输入',
    live: atA1, messages: [...H1, t1, t2, sys('se'), user('u9', '接着')],
    expect: { kind: 'continue', results: ['t1', 't2'], inputs: ['u9'] },
  },
  {
    name: '拆法：只有空文本块的 system 一样删掉',
    live: atA2, messages: [...H2, sys('se', '', ''), u2],
    expect: { kind: 'new-turn', inputs: ['u2'] },
  },
  {
    name: '拆法：developer 消息（工具增减）删掉',
    live: atA2, messages: [...H2, { id: 'd1', role: 'developer', content: [{ type: 'tool-removal', toolName: 'x' }] }, u2],
    expect: { kind: 'new-turn', inputs: ['u2'] },
  },
  {
    name: '拆法：带非空文字的 developer 照 system，是一条输入（与 transcript.js 一致，B11）',
    live: atA2, messages: [...H2, { id: 'd2', role: 'developer', content: [{ type: 'tool-addition', toolName: 'x' }, { type: 'text', text: '工具变了' }] }, u2],
    expect: { kind: 'new-turn', inputs: ['d2', 'u2'] },
  },
  {
    name: 'rebuild：带文字的 developer 在末尾算尾巴 T（照 system）',
    live: fresh, messages: [...H1, t1, t2, { id: 'd3', role: 'developer', content: [{ type: 'text', text: '工具变了' }] }],
    expect: { kind: 'rebuild', start: 'prompt', seed: ['u1', 'a1', 't1', 't2'], tail: ['d3'] },
  },
  {
    name: 'rebuild：T 不为空 → 以 T 起头，S 是其余（以工具结果结尾也一样）',
    live: fresh, messages: [...H1, t1, t2, sys('s1', '时间'), user('u9', '接着')],
    expect: { kind: 'rebuild', start: 'prompt', seed: ['u1', 'a1', 't1', 't2'], tail: ['s1', 'u9'] },
  },
  {
    name: 'rebuild：T 为空、S 以工具结果结尾 → C-resume',
    live: fresh, messages: [...H1, t1, t2],
    expect: { kind: 'rebuild', start: 'resume', seed: ['u1', 'a1', 't1', 't2'], tail: [] },
  },
  {
    name: 'rebuild：以助手消息结尾 → UNKNOWN',
    live: fresh, messages: [...H2],
    expect: { kind: 'rebuild', start: 'unknown', seed: ['u1', 'a1', 't1', 't2', 'a2'], tail: [] },
  },
])

test('§2.3 rebuild：先怎样收掉旧原生，按状态（streaming、suspended 先中断再关；idle 关；none、dead 什么都不做）', () => {
  const messages = [...H1, t1, t2]
  /** @type {Array<[BridgeState, string]>} */
  const cases = [[STREAMING, 'interrupt-close'], [suspended('c1', 'c2'), 'interrupt-close'], [IDLE, 'close'], [NONE, 'none'], [DEAD, 'none']]
  for (const [state, teardown] of cases) {
    const plan = reconcile(atA1().ledger, state, req(messages, { model: 'claude-n' }))
    assert.equal(plan.kind, 'rebuild')
    assert.equal(plan.kind === 'rebuild' && plan.teardown, teardown, state.kind)
  }
})

test('§2.3 rebuild：UNKNOWN 带写明的消息、不给账本；头部之后什么都没有也是 UNKNOWN', () => {
  for (const messages of [[...H2], [s0]]) {
    const plan = reconcile(null, NONE, req(messages))
    assert.ok(plan.kind === 'rebuild' && plan.start === 'unknown')
    assert.equal(plan.failure.code, 'UNKNOWN')
    assert.match(plan.failure.message, /桥不知道从哪里/)
    assert.equal(plan.ledger, null)
  }
})

test('§2.3 rebuild 的账本：新头部加 M 的全部；占位记上之后下一步照常 continue', () => {
  const plan = reconcile(atA1().ledger, suspended('c1', 'c2'), req([...H1, t1, t2], { accountId: 'acct-b', effort: 'high' }))
  assert.ok(plan.kind === 'rebuild' && plan.start === 'resume')
  assert.deepEqual(plan.ledger.head, headOf({ system: [s0], tools: TOOLS, model: 'claude-m', effort: 'high', accountId: 'acct-b' }))
  assert.equal(plan.ledger.entries.length, 4)
  assert.equal(plan.system, '你是写代码的助手。')
  const next = withPlaceholder(plan.ledger, { nonce: 'n5', callIds: ['c5'], text: '' })
  const again = reconcile(next, suspended('c5'), req([...H1, t1, t2, asst('a5', { calls: ['c5'], nonce: 'n5' }), result('t5', 'c5', '五')], { accountId: 'acct-b', effort: 'high' }))
  check(again, { kind: 'continue', results: ['t5'], inputs: [] })
})

test('§2.3 continue、new-turn 的账本：认领的占位换成真的项，接上这次投递的；账本冻结', () => {
  const { ledger, state } = atA1()
  const plan = reconcile(ledger, state, req([...H1, t1, t2, user('u9', '接着')]))
  assert.equal(plan.kind, 'continue')
  const next = ledgerOf(plan)
  assert.ok(Object.isFrozen(next) && Object.isFrozen(next.entries))
  assert.deepEqual(next.entries.map((entry) => 'id' in entry ? entry.id : 'placeholder'), ['u1', 'a1', 't1', 't2', 'u9'])
  // a1 已是真的项：以后按 id + 哈希比，不再按 nonce
  check(reconcile(withPlaceholder(next, { nonce: 'n2', callIds: [], text: '读完了' }), IDLE, req([...H1, t1, t2, user('u9', '接着'), a2, u2])),
    { kind: 'new-turn', inputs: ['u2'] })
})

test('§2.3 指纹：角色、文本、调用 id/名字/参数、结果的 callId/isError/内容各自改一处，哈希都变；推理块不参与', () => {
  const base = contentHash(a1)
  /** @param {DshMessage} m @param {(b: any) => void} edit */
  const editBlock = (m, edit) => /** @type {DshMessage} */ ({ ...m, content: m.content.map((block) => { const copy = { ...block }; edit(copy); return copy }) })
  assert.notEqual(contentHash({ ...a1, role: 'user' }), base, '角色')
  assert.notEqual(contentHash(editBlock(a1, (b) => { if (b.type === 'text') b.text += '。' })), base, '文本')
  assert.notEqual(contentHash(editBlock(a1, (b) => { if (b.type === 'tool-call' && b.id === 'c1') b.id = 'c7' })), base, '调用 id')
  assert.notEqual(contentHash(editBlock(a1, (b) => { if (b.type === 'tool-call') b.name = 'grep' })), base, '调用名字')
  assert.notEqual(contentHash(editBlock(a1, (b) => { if (b.type === 'tool-call') b.arguments = '{}' })), base, '调用参数')
  assert.equal(contentHash(editBlock(a1, (b) => { if (b.type === 'reasoning') b.text = '换了想法' })), base, '推理不参与')
  assert.equal(contentHash({ ...a1, content: a1.content.filter((b) => b.type !== 'reasoning') }), base, '推理不参与')
  const r = contentHash(t2)
  assert.notEqual(contentHash({ ...t2, toolCallId: 'c9' }), r, '结果 callId')
  assert.notEqual(contentHash({ ...t2, isError: true }), r, '结果 isError')
  assert.notEqual(contentHash(result('t2', 'c2', '第二个文件！')), r, '结果内容')
  assert.notEqual(headOf({ system: [sys('s', 'a')], model: 'm', accountId: 'x' }).system, headOf({ system: [sys('s', 'b')], model: 'm', accountId: 'x' }).system, 'system 文本')
})

test('§2.3 D6 预先裁剪：账本记下交出去的裁剪样子，DSH 裁成同样的样子时对得上，不重建；没记的照样重建', () => {
  const { ledger, state } = atA3()
  assert.ok(ledger !== null)
  const messages = [s0, u1, a1, t1Pruned, t2, a2, u2, a3, t3]
  check(reconcile(ledger, state, req(messages)), { kind: 'rebuild', reason: 'prefix' })
  const delivered = withDelivered(ledger, t1, '第一个文件的全文…[已裁剪]…全文')
  check(reconcile(delivered, state, req(messages)), { kind: 'continue', results: ['t3'] })
  // 原样的也照样对得上
  check(reconcile(delivered, state, req([...H3, t3])), { kind: 'continue', results: ['t3'] })
  // 交出去的不是 DSH 裁成的样子 → 对不上
  check(reconcile(withDelivered(ledger, t1, '别的裁法'), state, req(messages)), { kind: 'rebuild', reason: 'prefix' })
})

test('§2.3 投递：中途的 system 转成一条 user 文字，开头是 [system]；user 推它的非空文字块', () => {
  assert.equal(SYSTEM_MARK, '[system]')
  assert.deepEqual(inputItems(sys('s1', '时间：下午三点', '', '分支：main')), [{ type: 'text', text: '[system]\n时间：下午三点\n\n分支：main' }])
  assert.deepEqual(inputItems(user('u9', '接着')), [{ type: 'text', text: '接着' }])
  assert.throws(() => inputItems(t1), TypeError)
})

test('§2.3 拆法：头部是开头连续的 system；中途有文字的 system 留在 M 里', () => {
  const split = splitRequest(req([s0, sys('s1', '第二节'), u1, sys('s2', '增量'), sys('se'), user('ue', null), a1]))
  assert.equal(split.system, '你是写代码的助手。\n\n第二节')
  assert.deepEqual(ids(split.body), ['u1', 's2', 'a1'])
})

test('§2.3 头部按交给原生的 system 文字算：只差在分块、交出去的不一样时头部不一样（要重建）；交出去的一样时头部一样', () => {
  const head = (/** @type {DshMessage[]} */ system) => splitRequest(req([...system, u1])).head.system
  const split = [sys('s', 'Rule A.', 'Rule B.')]
  const joined = [sys('s', 'Rule A.Rule B.')]
  assert.equal(splitRequest(req([...split, u1])).system, 'Rule A.\n\nRule B.')
  assert.equal(splitRequest(req([...joined, u1])).system, 'Rule A.Rule B.')
  assert.notEqual(head(split), head(joined))
  // 带着前一种头部的账本，来了后一种：头部不同，重建。
  const ledger = openLedger(splitRequest(req([...split, u1])).head, [u1])
  assert.equal(reconcile(ledger, IDLE, req([...split, u1, user('u9', '接着')])).kind, 'new-turn', '同一个头部：照常 new-turn')
  assert.equal(reconcile(ledger, IDLE, req([...joined, u1, user('u9', '接着')])).kind, 'rebuild')
  // 两条 system 各一块与一条 system 两块，交出去都是「Rule A.」空行「Rule B.」：头部一样。
  assert.equal(head([sys('s1', 'Rule A.'), sys('s2', 'Rule B.')]), head(split))
})

test('§2.3 拆法：只有空白文字的 system、developer 与只有推理块的 user 同 transcript 一样算空（isEmptyInput）：删掉、不进输入；对账当作输入的，toItems 都推得出东西', () => {
  const blank = sys('sw', '  ', '\n\t')
  const developer = /** @type {DshMessage} */ ({ ...sys('dw', ' '), role: 'developer' })
  const thinking = /** @type {DshMessage} */ ({ id: 'ur', role: 'user', content: [{ type: 'reasoning', text: '想一想' }], source: { kind: 'user' } })
  for (const message of [blank, developer, thinking]) {
    assert.equal(isEmptyInput(message), true, String(message.id))
    assert.deepEqual(toItems(message), [], String(message.id))
    const { ledger, state } = atA2()
    // 空闲时只多了这一条：跟没有它的请求一样是 resend，不是推一段空输入的 new-turn。
    check(reconcile(ledger, state, req([...H2, message])), { kind: 'rebuild', reason: 'resend' })
  }
  const { ledger, state } = atA2()
  const plan = reconcile(ledger, state, req([...H2, blank, u2, developer]))
  check(plan, { kind: 'new-turn', inputs: ['u2'] })
  assert.ok(plan.kind === 'new-turn')
  assert.deepEqual(plan.inputs.flatMap((message) => toItems(message)), [{ type: 'text', text: '再看第三个' }])
})

// —— MB §2.5：DSH 真实送来的请求（Claude 一列） ——

const sDelta = sys('s1', '时间：下午三点')
const uTime = user('ut', '现在是下午三点')
const s0Summary = sys('s0b', '你是写代码的助手。（摘要之后重写）')
const uSummary = user('usum', '之前的摘要：读过三个文件')
const uCtx = user('uctx', '运行时上下文')
const uModel = user('umod', '[model changed to claude-n]')

table('§2.5', [
  { name: '正常续步 → continue', live: atA3, messages: [...H3, t3], expect: { kind: 'continue', results: ['t3'], inputs: [] } },
  {
    name: '续步 + 时间读数、用户引导、system 增量 → continue（先投 system/user 再交结果）',
    live: atA3, messages: [...H3, t3, sDelta, uTime],
    expect: { kind: 'continue', results: ['t3'], inputs: ['s1', 'ut'] },
  },
  {
    name: '回合中途只裁剪，尾部到 t_N → rebuild，C-resume（续跑话）',
    live: atA3, messages: [s0, u1, a1, t1Pruned, t2, a2, u2, a3, t3],
    expect: { kind: 'rebuild', reason: 'prefix', start: 'resume', tail: [] },
  },
  {
    name: '回合中途只裁剪，尾部有时间读数 user → rebuild，以它起头（NRR）',
    live: atA3, messages: [s0, u1, a1, t1Pruned, t2, a2, u2, a3, t3, uTime],
    expect: { kind: 'rebuild', reason: 'prefix', start: 'prompt', tail: ['ut'] },
  },
  {
    name: '回合中途的摘要：新头部 system + 摘要 user + a_N、t_N + 运行时上下文 → rebuild（头部变了）',
    live: atA3, messages: [s0Summary, uSummary, a3, t3, uCtx],
    expect: { kind: 'rebuild', reason: 'head:system', start: 'prompt', seed: ['usum', 'a3', 't3'], tail: ['uctx'] },
  },
  {
    name: '上下文溢出后 retain 0 的摘要重试 → rebuild',
    live: atA3, messages: [s0, uSummary, a3, t3, uCtx],
    expect: { kind: 'rebuild', reason: 'prefix', start: 'prompt', seed: ['usum', 'a3', 't3'], tail: ['uctx'] },
  },
  {
    name: '回合中途工具表变了 → rebuild',
    live: atA3, messages: [...H3, t3], over: { tools: [] },
    expect: { kind: 'rebuild', reason: 'head:tools', start: 'resume' },
  },
  {
    name: '回合中途换模型（多一条换模型通知）→ rebuild，以通知起头（NRR）',
    live: atA3, messages: [...H3, t3, uModel], over: { model: 'claude-n' },
    expect: { kind: 'rebuild', reason: 'head:model', start: 'prompt', tail: ['umod'] },
  },
  {
    name: '回合中途只换档位 → rebuild，C-resume',
    live: atA3, messages: [...H3, t3], over: { effort: 'low' },
    expect: { kind: 'rebuild', reason: 'head:effort', start: 'resume' },
  },
  {
    name: 'Claude → 别的模型 → Claude：R 里有外家助手消息 → rebuild',
    live: atA3, messages: [...H3, t3, asst('x1', { text: '别家', provider: 'other' }), uModel],
    expect: { kind: 'rebuild', reason: 'assistant', start: 'prompt', tail: ['umod'] },
  },
  {
    name: 'DSH 重启或崩溃后的下一条消息：…a, t(isError), u_new → rebuild（none）',
    live: fresh, messages: [...H3, result('t3', 'c3', '中断', true), user('u4', '接着来')],
    expect: { kind: 'rebuild', reason: 'no-session', start: 'prompt', tail: ['u4'] },
  },
  {
    name: '分叉子代理：新 sessionId，种子到父会话最后一个回合结束，尾部是子会话第一条 user → rebuild',
    live: fresh, messages: [...H2, user('uc', '子任务')],
    expect: { kind: 'rebuild', reason: 'no-session', start: 'prompt', seed: ['u1', 'a1', 't1', 't2', 'a2'], tail: ['uc'] },
  },
  {
    name: 'spawn 子代理：空历史 → rebuild',
    live: fresh, messages: [sys('sx', '你是子代理'), user('ux', '去查')],
    expect: { kind: 'rebuild', reason: 'no-session', start: 'prompt', seed: [], tail: ['ux'] },
  },
  {
    name: '结束块处中止：…u1, a1′（仅文本、同 nonce）, u2 → 占位认领不了 → rebuild',
    live: withState(atA1, IDLE), messages: [s0, u1, asst('a1', { text: '先读两个', nonce: 'n1' }), u2],
    expect: { kind: 'rebuild', reason: 'prefix', teardown: 'close', start: 'prompt', tail: ['u2'] },
  },
  {
    name: '结束块处中止：…u1, u2（DSH 没记助手消息）→ rebuild',
    live: withState(atA1, IDLE), messages: [s0, u1, u2],
    expect: { kind: 'rebuild', reason: 'prefix', start: 'prompt', seed: [], tail: ['u1', 'u2'] },
  },
  {
    name: '审批中按停止，再发消息：…a1, t1(isError), u3 → continue（交错误结果，推 u3）',
    live: atA3, messages: [...H3, result('t3', 'c3', '用户停止了', true), user('u3', '换个做法')],
    expect: { kind: 'continue', results: ['t3'], inputs: ['u3'] },
  },
  {
    name: '挂起太久被回收，或被上限挤掉后 DSH 带结果回来 → rebuild，C-resume',
    live: fresh, messages: [...H3, t3],
    expect: { kind: 'rebuild', reason: 'no-session', start: 'resume', tail: [] },
  },
  {
    name: '「继续」按钮：…t_N, user([])，错误使会话 dead → rebuild，C-resume',
    live: withState(atA3, DEAD), messages: [...H3, t3, user('ue', null)],
    expect: { kind: 'rebuild', reason: 'no-session', teardown: 'none', start: 'resume', tail: [] },
  },
  {
    name: '工具边界换号：请求不变、账号变 → rebuild',
    live: atA3, messages: [...H3, t3], over: { accountId: 'acct-b' },
    expect: { kind: 'rebuild', reason: 'head:accountId', start: 'resume' },
  },
])

// —— MB §4.2：情形 A–M（Claude） ——

table('§4.2', [
  {
    name: 'A 回合中途越线、只裁剪 → rebuild，C-resume',
    live: atA3, messages: [s0, u1, a1, t1Pruned, t2, a2, u2, a3, t3],
    expect: { kind: 'rebuild', reason: 'prefix', teardown: 'interrupt-close', start: 'resume' },
  },
  {
    name: 'A 回合中途越线、摘要 → rebuild，尾部是运行时上下文 user',
    live: atA3, messages: [s0Summary, uSummary, a3, t3, uCtx],
    expect: { kind: 'rebuild', reason: 'head:system', start: 'prompt', tail: ['uctx'] },
  },
  {
    name: 'B system 增量（回合边界）→ new-turn，作为输入',
    live: atA2, messages: [...H2, sDelta, u2],
    expect: { kind: 'new-turn', inputs: ['s1', 'u2'] },
  },
  {
    name: 'B system 增量（挂起时）→ continue，作为输入',
    live: atA3, messages: [...H3, t3, sDelta],
    expect: { kind: 'continue', results: ['t3'], inputs: ['s1'] },
  },
  {
    name: 'C 摘要之后头部 system 被重写 → rebuild',
    live: atA2, messages: [s0Summary, u1, a1, t1, t2, a2, u2],
    expect: { kind: 'rebuild', reason: 'head:system', teardown: 'close', start: 'prompt' },
  },
  {
    name: 'D 回合中途工具表变了 → rebuild',
    live: atA3, messages: [...H3, t3], over: { tools: [...TOOLS, { name: 'plan', description: '计划', parameters: {} }] },
    expect: { kind: 'rebuild', reason: 'head:tools' },
  },
  {
    name: 'E 回合中途换模型 → rebuild，新模型在新会话起头时给',
    live: atA3, messages: [...H3, t3, uModel], over: { model: 'claude-n' },
    expect: { kind: 'rebuild', reason: 'head:model', start: 'prompt' },
  },
  {
    name: 'E 回合中途只换档位 → rebuild',
    live: atA3, messages: [...H3, t3], over: { effort: 'high' },
    expect: { kind: 'rebuild', reason: 'head:effort', start: 'resume' },
  },
  {
    name: 'F 绕到别的模型再回来：离开时原生已关（none），回来时 rebuild，尾部是换模型通知',
    live: withState(atA3, NONE), messages: [...H3, t3, asst('x1', { text: '别家', provider: 'other' }), uModel],
    expect: { kind: 'rebuild', reason: 'no-session', teardown: 'none', start: 'prompt', tail: ['umod'] },
  },
  {
    name: 'G DSH 重启：全部 none，下一请求以新 user 结尾 → rebuild',
    live: fresh, messages: [...H2, u2],
    expect: { kind: 'rebuild', reason: 'no-session', start: 'prompt', tail: ['u2'] },
  },
  {
    name: 'G 插件 scope 重载：回合还开着，以 t_N 结尾 → rebuild，C-resume',
    live: fresh, messages: [...H3, t3],
    expect: { kind: 'rebuild', reason: 'no-session', start: 'resume' },
  },
  {
    name: 'H 分叉：子会话新 sessionId → rebuild（父会话的账本不受影响）',
    live: fresh, messages: [...H2, user('uc', '子任务')],
    expect: { kind: 'rebuild', reason: 'no-session', start: 'prompt', tail: ['uc'] },
  },
  {
    name: 'I 中止落在结束块上：占位认领不了 → rebuild',
    live: withState(atA3, IDLE), messages: [...H2, u2, asst('a3', { text: '好', nonce: 'n3' }), user('u4', '算了')],
    expect: { kind: 'rebuild', reason: 'prefix', start: 'prompt', tail: ['u4'] },
  },
  {
    name: 'J 挂起超过回收时限、或被上限挤掉：DSH 带结果回来 → rebuild，C-resume',
    live: withState(atA3, NONE), messages: [...H3, t3],
    expect: { kind: 'rebuild', reason: 'no-session', start: 'resume' },
  },
  {
    name: 'K 上下文溢出重试：retain 0 的摘要之后 → rebuild，尾部是运行时上下文 user',
    live: atA3, messages: [s0, uSummary, a3, t3, uCtx],
    expect: { kind: 'rebuild', reason: 'prefix', start: 'prompt', seed: ['usum', 'a3', 't3'], tail: ['uctx'] },
  },
  {
    name: 'L 工具边界换号 → 在新账号上 rebuild',
    live: atA3, messages: [...H3, t3], over: { accountId: 'acct-b' },
    expect: { kind: 'rebuild', reason: 'head:accountId', start: 'resume' },
  },
  {
    name: 'M DSH 重发同一请求（出内容前失败，账本里已有整个请求）→ rebuild',
    live: () => {
      const { ledger, state } = atA1()
      const plan = reconcile(ledger, state, req([...H1, t1, t2]))
      return { ledger: ledgerOf(plan), state: STREAMING }
    },
    messages: [...H1, t1, t2],
    expect: { kind: 'rebuild', reason: 'resend', teardown: 'interrupt-close', start: 'resume' },
  },
  {
    name: 'M DSH 重发同一请求（已出内容，账本末尾是占位）→ rebuild',
    live: atA3, messages: [...H2, u2],
    expect: { kind: 'rebuild', reason: 'prefix', start: 'prompt', tail: ['u2'] },
  },
])

// —— 另加的两条 ——

test('账号不同就重建：其余全对得上、本来是 new-turn 的请求，换了账号就 rebuild，新账本记新账号', () => {
  const { ledger, state } = atA2()
  check(reconcile(ledger, state, req([...H2, u2])), { kind: 'new-turn', inputs: ['u2'] })
  const plan = reconcile(ledger, state, req([...H2, u2], { accountId: 'acct-b' }))
  check(plan, { kind: 'rebuild', reason: 'head:accountId', teardown: 'close', start: 'prompt', seed: ['u1', 'a1', 't1', 't2', 'a2'], tail: ['u2'] })
  assert.equal(ledgerOf(plan).head.accountId, 'acct-b')
})

test('回调关掉后重建：切号回调把 idle、suspended 的原生关掉（状态 none），账号又切回原来的、请求全对得上，也 rebuild', () => {
  // idle：本来是 new-turn
  const idle = atA2()
  check(reconcile(idle.ledger, IDLE, req([...H2, u2])), { kind: 'new-turn' })
  check(reconcile(idle.ledger, NONE, req([...H2, u2])), { kind: 'rebuild', reason: 'no-session', teardown: 'none', start: 'prompt' })
  // suspended：本来是 continue
  const held = atA3()
  check(reconcile(held.ledger, held.state, req([...H3, t3])), { kind: 'continue' })
  check(reconcile(held.ledger, NONE, req([...H3, t3])), { kind: 'rebuild', reason: 'no-session', teardown: 'none', start: 'resume' })
  // 回调的 to 为 null（当前号被取消）之后，下一步选到另一个号：同样 rebuild，在新号上
  const plan = reconcile(held.ledger, NONE, req([...H3, t3], { accountId: 'acct-c' }))
  check(plan, { kind: 'rebuild', reason: 'no-session' })
  assert.equal(ledgerOf(plan).head.accountId, 'acct-c')
})

test('账本：openLedger 的头部与项照给的来，withPlaceholder 替换末尾的占位而不是叠两个', () => {
  const head = headOf({ system: [s0], tools: TOOLS, model: 'claude-m', accountId: 'acct-a' })
  const ledger = openLedger(head, [u1])
  const one = withPlaceholder(ledger, { nonce: 'n1', callIds: ['c1'], text: 'x' })
  const two = withPlaceholder(one, { nonce: 'n1b', callIds: ['c1', 'c2'], text: '先读两个文件' })
  assert.equal(two.entries.length, 2)
  check(reconcile(two, suspended('c1', 'c2'), req([...H1, t1, t2])), { kind: 'rebuild', reason: 'prefix' })
  check(reconcile(two, suspended('c1', 'c2'), req([s0, u1, asst('a1', { text: '先读两个文件', calls: ['c1', 'c2'], nonce: 'n1b' }), t1, t2])), { kind: 'continue' })
})
