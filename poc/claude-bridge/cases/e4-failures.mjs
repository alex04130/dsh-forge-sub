// E4：失败信号长什么样（方案 4.5 E4 行；03 V5 的离线一半、接缝报告 N9）。
// 假上游照文档与二进制给出的信号逐种回答，每种信号起一个新的 query（新进程、新配置目录），记下 CLI 交出的全部 SDK 消息
// （assistant.error、api_retry、rate_limit_event、model_refusal_*、result 的 subtype / is_error / terminal_reason / api_error_*、
// 文字），连同假上游这次答了什么（状态、头、正文或 SSE 事件）与 CLI 发了哪些请求（模型、max_tokens），写成 fixture-<信号>.json。
// e4/make-fixtures.mjs 再把它们抄进仓库的 tests/fixtures/claude/（B8 的表驱动测试用）。
//
//   --args '{"group":"quota"}'                 一组：quota | ok | auth | refusal | content | content2 | autocontinue
//                                              | transient-a | transient-b | transient-c | transient-d | all
//                                              （transient-a/b/c 各要 6–8 分钟：CLI 自己重试 10 次，退避到约 35 s）
//   --args '{"only":["q-five-hour"]}'          只跑这几种
//   --args '{"acct":"login"}'                  账号：token（缺省，编造的 CLAUDE_CODE_OAUTH_TOKEN）| login（编造的登录夹具，同一个值）
//
// 夹具里的值全是编的：凭据是 runner 现编的那一个（证据里换成 <fixture-credential>），额度头、错误正文、拒答说明都是照二进制里
// 读这些字段的代码造的，不是从真服务端抄来的。
export const meta = { id: 'e4-failures', title: 'E4：失败信号逐种发，记 CLI 交出的全部消息' }

const HOUR = 3600
const nowS = () => Math.floor(Date.now() / 1000)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- 假上游的回答 ----------

/** 额度头（anthropic-ratelimit-unified-*）。名字与含义照二进制里读它们的代码（Ye、Ti、Fpl）。 */
function unified({ status = 'rejected', claim, resetIn = 2 * HOUR, w5h, w7d, w7dOi, overage, minimal = false, retryAfter = true }) {
  const now = nowS()
  const R = now + resetIn
  const h = { 'anthropic-ratelimit-unified-status': status, 'anthropic-ratelimit-unified-reset': String(R) }
  if (claim) h['anthropic-ratelimit-unified-representative-claim'] = claim
  if (minimal) return h
  const win = (abbr, w) => {
    if (!w) return
    h[`anthropic-ratelimit-unified-${abbr}-status`] = w.status
    h[`anthropic-ratelimit-unified-${abbr}-utilization`] = String(w.u)
    h[`anthropic-ratelimit-unified-${abbr}-reset`] = String(w.reset ?? R)
  }
  win('5h', w5h)
  win('7d', w7d)
  win('7d_oi', w7dOi)
  if (overage) {
    if (overage.status) h['anthropic-ratelimit-unified-overage-status'] = overage.status
    if (overage.reason) h['anthropic-ratelimit-unified-overage-disabled-reason'] = overage.reason
    if (overage.reset) h['anthropic-ratelimit-unified-overage-reset'] = String(now + overage.reset)
    if (overage.inUse) h['anthropic-ratelimit-unified-overage-in-use'] = 'true'
  }
  if (status === 'rejected' && retryAfter) { h['retry-after'] = String(resetIn); h['x-should-retry'] = 'false' }
  return h
}

const QUOTA_BODY = 'This request would exceed your account\'s rate limit. Please try again later.'
/** 带额度头的 429（造法见 README「E4」）。 */
const quota429 = (hdr) => () => ({ error: { status: 429, type: 'rate_limit_error', message: QUOTA_BODY, headers: hdr() }, label: 'quota-429' })
const err = (status, type, message, headers, body) => () => ({ error: { status, type, message, ...(headers ? { headers } : {}), ...(body ? { body } : {}) }, label: `${status}-${type}` })

/** 自己写 SSE：拒答的 stop_details、流中途的 error 事件，台子的 step 字段表达不了。 */
function sse(events, { headers = {}, label = 'sse', nonStream } = {}) {
  return {
    label,
    nonStream,
    describe: { sse: events.map(([name, data]) => ({ event: name, data })), headers },
    handler: async (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': 'req_bench_e4', ...headers })
      for (const [name, data] of events) { res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`); await sleep(5) }
      res.end()
    },
  }
}
let msgN = 0
const start = (model) => ['message_start', { type: 'message_start', message: { id: `msg_bench_e4_${String(++msgN).padStart(4, '0')}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 900, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }]
const textBlock = (index, text) => [
  ['content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text } }],
  ['content_block_stop', { type: 'content_block_stop', index }],
]
const delta = (stop_reason, extra = {}) => ['message_delta', { type: 'message_delta', delta: { stop_reason, stop_sequence: null, ...extra }, usage: { output_tokens: 7 } }]
const stop = ['message_stop', { type: 'message_stop' }]

const REFUSAL_DETAILS = { type: 'refusal', category: 'cyber', explanation: 'bench: invented refusal explanation (fixture, not from a real response)' }
function refusal({ partial = null, details = REFUSAL_DETAILS } = {}) {
  return (req) => sse([start(req.body?.model), ...(partial ? textBlock(0, partial) : []), delta('refusal', details ? { stop_details: details } : {}), stop], {
    label: 'refusal',
    nonStream: (r) => jsonAnswer(message(r, partial ? [{ type: 'text', text: partial }] : [], 'refusal', details ? { stop_details: details } : {}), { label: 'refusal-json' }),
  })
}
/** 原模型（这一种信号里第一个主请求的模型）的请求一律拒答，别的模型答 OK（看 CLI 换没换模型）。 */
const refuseModel0 = (o) => (req, ctx) => (ctx.isMain && req.body?.model === ctx.model0 ? refusal(o)(req) : OK(`bench: fallback answer from ${req.body?.model}`))
const midStreamError = (req) => sse([start(req.body?.model), ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }], ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial answer before the stream error' } }], ['error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]], {
  label: 'sse-error',
  nonStream: () => err(529, 'overloaded_error', 'Overloaded')(),
})

// 非流式请求（CLI 在流断了、流中途出错之后会改发一次 stream:false 的请求）要回 JSON 的 Message，不能回 SSE：
// 台子的假上游一律回 SSE，第一轮里 CLI 因此报「non-streaming request was answered with a stream」，那是台子的假象。
let jsonN = 0
function message(req, blocks, stop_reason = 'end_turn', extra = {}) {
  return { id: `msg_bench_e4_json_${String(++jsonN).padStart(4, '0')}`, type: 'message', role: 'assistant', model: req.body?.model ?? 'bench-model', content: blocks, stop_reason, stop_sequence: null, ...extra, usage: { input_tokens: 900, output_tokens: 7, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }
}
function jsonAnswer(obj, { status = 200, headers = {}, label = 'json' } = {}) {
  return {
    label, describe: { status, json: obj, headers },
    handler: async (req, res) => { const body = JSON.stringify(obj); res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'request-id': 'req_bench_e4_json', ...headers }); res.end(body) },
  }
}
/** 非流式的「断线」：头与一半正文发出去就断开连接。 */
function jsonCut(obj) {
  return {
    label: 'json-cut', describe: { status: 200, json: obj, cut: 'half the body, then the connection is destroyed' },
    handler: async (req, res) => { const body = JSON.stringify(obj); res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'request-id': 'req_bench_e4_json' }); res.write(body.slice(0, Math.floor(body.length / 2))); await sleep(20); res.destroy() },
  }
}
/** 一步在非流式请求上的等价回答：错误照旧；文字、工具调用回 JSON；cutAfter 的回 jsonCut；自己写 SSE 的用它的 nonStream。 */
function toNonStream(step, req) {
  if (!step || step.error) return step
  if (step.handler) return step.nonStream ? step.nonStream(req) : step
  const blocks = step.blocks ?? [...(step.text !== undefined ? [{ type: 'text', text: step.text }] : []), ...(step.toolUse ? [{ type: 'tool_use', id: step.toolUse.id ?? 'toolu_bench_e4_json', ...step.toolUse }] : [])]
  const msg = message(req, blocks, step.stop_reason ?? (blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn'))
  return step.cutAfter ? jsonCut(msg) : jsonAnswer(msg, { headers: step.headers ?? {}, label: `${step.label ?? 'ok'}-json` })
}

const OK = (text = 'bench: the value is 42.') => ({ text, label: 'ok' })
const TOOL = () => ({ toolUse: { name: 'mcp__dsh__lookup', input: { key: 'alpha' } }, label: 'tool_use' })

/**
 * 主循环请求依次答 fail（至多 cap 次，之后答 then）；别的请求（压缩、辅助）答一句话。
 * n 是这一种信号里第几个主循环请求（从 1 起）。
 */
function everyMain(fail, { cap = 15, then = () => OK('bench: recovered after the failures') } = {}) {
  return (req, ctx) => (ctx.isMain ? (ctx.n <= cap ? fail(req, ctx) : then(req, ctx)) : OK('bench: summary of the conversation so far.'))
}
const firstMain = (fail, then = () => OK()) => everyMain(fail, { cap: 1, then })

// ---------- 信号表 ----------
// planRow：照方案 3.4 表与 G6、G7、G21、G27 的写法，这种信号应落到哪一行（跑之前写的预期，跑完在 README 里对照）。

const SIGNALS = [
  // —— 额度（带额度头的 429） ——
  { id: 'q-five-hour', group: 'quota', planRow: '首块前整号额度用尽（G7：five_hour 整号）', answer: firstMain(quota429(() => unified({ claim: 'five_hour', w5h: { status: 'rejected', u: 1.0 }, w7d: { status: 'allowed', u: 0.61, reset: nowS() + 4 * 24 * HOUR }, overage: { status: 'rejected', reason: 'org_level_disabled' } }))) },
  { id: 'q-five-hour-minimal', group: 'quota', planRow: '同上；只有 status、reset、representative-claim 三个头', answer: firstMain(quota429(() => unified({ claim: 'five_hour', minimal: true }))) },
  { id: 'q-seven-day', group: 'quota', planRow: '首块前整号额度用尽（G7：seven_day 整号）', answer: firstMain(quota429(() => unified({ claim: 'seven_day', resetIn: 3 * 24 * HOUR, w5h: { status: 'allowed', u: 0.3, reset: nowS() + 3 * HOUR }, w7d: { status: 'rejected', u: 1.0 }, overage: { status: 'rejected', reason: 'org_level_disabled' } }))) },
  { id: 'q-seven-day-opus', group: 'quota', planRow: '首块前分模型额度用尽（G7：seven_day_opus）', answer: firstMain(quota429(() => unified({ claim: 'seven_day_opus', resetIn: 2 * 24 * HOUR, w5h: { status: 'allowed', u: 0.3, reset: nowS() + 3 * HOUR }, w7d: { status: 'allowed', u: 0.7, reset: nowS() + 2 * 24 * HOUR }, overage: { status: 'rejected', reason: 'org_level_disabled' } }))) },
  { id: 'q-seven-day-sonnet', group: 'quota', planRow: '首块前分模型额度用尽（G7：seven_day_sonnet）', answer: firstMain(quota429(() => unified({ claim: 'seven_day_sonnet', resetIn: 2 * 24 * HOUR, w5h: { status: 'allowed', u: 0.3, reset: nowS() + 3 * HOUR }, w7d: { status: 'allowed', u: 0.7, reset: nowS() + 2 * 24 * HOUR }, overage: { status: 'rejected', reason: 'org_level_disabled' } }))) },
  { id: 'q-seven-day-overage-included', group: 'quota', planRow: '首块前整号额度用尽（G7：seven_day_overage_included 整号）', answer: firstMain(quota429(() => unified({ claim: 'seven_day_overage_included', resetIn: 2 * 24 * HOUR, w5h: { status: 'allowed', u: 0.3, reset: nowS() + 3 * HOUR }, w7dOi: { status: 'rejected', u: 1.0 }, overage: { status: 'rejected', reason: 'org_level_disabled' } }))) },
  { id: 'q-overage', group: 'quota', planRow: '首块前整号额度用尽（G7：overage 整号）', answer: firstMain(quota429(() => unified({ claim: 'overage', resetIn: 20 * 24 * HOUR, w5h: { status: 'rejected', u: 1.0, reset: nowS() + 2 * HOUR }, overage: { status: 'rejected', reason: 'out_of_credits', reset: 20 * 24 * HOUR } }))) },
  { id: 'q-seat-tier', group: 'quota', planRow: 'G6 算额度（「Your seat type doesn\'t include usage」）；没有 representative-claim，G7 认不出', answer: firstMain(quota429(() => unified({ resetIn: 2 * HOUR, overage: { status: 'rejected', reason: 'seat_tier_level_disabled' } }))) },
  { id: 'q-org-policy', group: 'quota', planRow: '组织策略「This service is disabled for your org」→ UNKNOWN，不算额度', answer: firstMain(quota429(() => unified({ resetIn: 2 * HOUR, overage: { status: 'rejected', reason: 'org_service_level_disabled' } }))) },
  { id: 'q-status-only', group: 'quota', planRow: '只有 unified-status: rejected 与 reset（没有 claim、没有 overage-status）：G6 没写', answer: firstMain(quota429(() => unified({ minimal: true }))) },
  { id: 'q-five-hour-after-tool', group: 'quota', planRow: '一个工具调用之后的下一个主请求撞上 five_hour（对桥是下一步的首块前）', answer: (req, ctx) => (!ctx.isMain ? OK() : ctx.n === 1 ? TOOL() : ctx.n === 2 ? quota429(() => unified({ claim: 'five_hour', w5h: { status: 'rejected', u: 1.0 }, overage: { status: 'rejected', reason: 'org_level_disabled' } }))() : OK()) },
  // —— 成功的回答带额度头（不是失败，给 3.5 的读数与 G6 第三条看） ——
  { id: 'ok-warning', group: 'ok', planRow: '不是失败：200 带额度头、5 小时用到 95%，会话里该来 allowed_warning 的 rate_limit_event（3.5）', answer: everyMain(() => ({ text: 'bench: the value is 42.', label: 'ok-warning', headers: unified({ status: 'allowed', w5h: { status: 'allowed', u: 0.95, reset: nowS() + 4 * HOUR }, w7d: { status: 'allowed', u: 0.4, reset: nowS() + 5 * 24 * HOUR } }) }), { cap: 99 }) },
  { id: 'ok-overage-in-use', group: 'ok', planRow: '不是失败：套餐窗口用尽、请求照答（在用超额），G6 第三条会不会误判', answer: everyMain(() => ({ text: 'bench: the value is 42.', label: 'ok-overage-in-use', headers: unified({ status: 'rejected', claim: 'five_hour', retryAfter: false, w5h: { status: 'rejected', u: 1.0 }, w7d: { status: 'allowed', u: 0.5, reset: nowS() + 5 * 24 * HOUR }, overage: { status: 'allowed', reset: 25 * 24 * HOUR, inUse: true } }) }), { cap: 99 }) },
  // —— 登录类 ——
  { id: 'a-401-expired', group: 'auth', planRow: '登录失效 → ACCOUNT_SIGN_IN_REQUIRED', answer: everyMain(err(401, 'authentication_error', 'OAuth token has expired. Please obtain a new token or refresh your existing token.')) },
  { id: 'a-401-invalid', group: 'auth', planRow: '登录失效 → ACCOUNT_SIGN_IN_REQUIRED', answer: everyMain(err(401, 'authentication_error', 'Invalid bearer token')) },
  { id: 'a-401-revoked', group: 'auth', planRow: '登录失效 → ACCOUNT_SIGN_IN_REQUIRED', answer: everyMain(err(401, 'authentication_error', 'OAuth access token has been revoked.')) },
  { id: 'a-403-revoked', group: 'auth', planRow: '登录失效 → ACCOUNT_SIGN_IN_REQUIRED', answer: everyMain(err(403, 'permission_error', 'OAuth token has been revoked.')) },
  { id: 'a-403-org-not-allowed', group: 'auth', planRow: '登录失效（oauth_org_not_allowed）→ ACCOUNT_SIGN_IN_REQUIRED', answer: everyMain(err(403, 'permission_error', 'OAuth authentication is currently not allowed for this organization.')) },
  { id: 'a-403-verification', group: 'auth', planRow: '登录失效（verification_required）→ ACCOUNT_SIGN_IN_REQUIRED', answer: everyMain(err(403, 'permission_error', null, null, JSON.stringify({ type: 'error', error: { type: 'permission_error', message: 'bench: verification is required before this account can continue https://example.invalid/verify', details: { error_code: 'verification_required', admin_required: false, remediation_url: 'https://example.invalid/verify' } } }))) },
  { id: 'a-login-refresh-rejected', group: 'auth', loginOnly: true, expired: true, planRow: '登录账号已过期、刷新被服务端明确拒绝（invalid_grant）→ ACCOUNT_SIGN_IN_REQUIRED（E1 交来的一项）', other: (r) => (/\/oauth\/token$/.test(r.path.split('?')[0]) ? { status: 400, json: { error: 'invalid_grant', error_description: 'Refresh token not found or invalid' }, label: 'refresh-invalid_grant' } : undefined), answer: everyMain(err(401, 'authentication_error', 'OAuth token has expired. Please obtain a new token or refresh your existing token.')) },
  { id: 'a-400-org-disabled', group: 'auth', planRow: '3.4 没有这一行（「organization has been disabled」）', answer: everyMain(err(400, 'invalid_request_error', 'This organization has been disabled.')) },
  { id: 'a-400-credit-low', group: 'auth', planRow: 'G6 第一条：billing_error 算额度', answer: everyMain(err(400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.')) },
  // —— 暂时的：限流、过载、5xx、断流 ——
  { id: 't-429-plain', group: 'transient-a', planRow: '限流（无额度头的 429）→ RATE_LIMIT，不记不换', answer: everyMain(err(429, 'rate_limit_error', 'Number of request tokens has exceeded your per-minute rate limit. Please try again later.', { 'retry-after': '1' })) },
  { id: 't-429-plain-once', group: 'transient-a', planRow: '同上，只一次：CLI 自己重试成功时桥看到什么', answer: firstMain(err(429, 'rate_limit_error', 'Number of request tokens has exceeded your per-minute rate limit. Please try again later.', { 'retry-after': '1' })) },
  { id: 't-429-plain-ra90', group: 'transient-d', planRow: '无额度头的 429 带 retry-after: 90（文档：超过 60 s 就不再重试）→ RATE_LIMIT', answer: everyMain(err(429, 'rate_limit_error', 'Number of request tokens has exceeded your per-minute rate limit. Please try again later.', { 'retry-after': '90' })) },
  { id: 't-529', group: 'transient-a', planRow: '过载 → SERVER，不记不换', answer: everyMain(err(529, 'overloaded_error', 'Overloaded')) },
  { id: 't-529-once', group: 'transient-a', planRow: '同上，只一次', answer: firstMain(err(529, 'overloaded_error', 'Overloaded')) },
  { id: 't-500', group: 'transient-b', planRow: '5xx → SERVER，不记不换', answer: everyMain(err(500, 'api_error', 'Internal server error')) },
  { id: 't-cut-pre', group: 'transient-b', planRow: '断流（首块前：只有 message_start）→ TRANSPORT / STREAM_CLOSED', answer: everyMain(() => ({ text: 'never delivered', cutAfter: 1, label: 'cut-pre' })) },
  { id: 't-cut-mid', group: 'transient-c', planRow: '断流（首块后：文字块一半）→ STREAM_CLOSED；CLI 改发的非流式请求也断', answer: everyMain(() => ({ text: 'Partial answer that is cut', cutAfter: 3, label: 'cut-mid' })) },
  { id: 't-cut-mid-json-ok', group: 'transient-c', planRow: '流一直断，CLI 改发的非流式请求答成功：桥看到的是半截流加一条完整的 assistant', answer: everyMain((req, ctx) => (ctx.streaming ? { text: 'Partial answer that is cut', cutAfter: 3, label: 'cut-mid' } : OK('bench: the value is 42 (non-streaming answer).'))) },
  { id: 't-cut-once', group: 'transient-c', planRow: '同上，只断一次', answer: firstMain(() => ({ text: 'Partial answer that is cut', cutAfter: 3, label: 'cut-mid' })) },
  { id: 't-sse-error', group: 'transient-c', planRow: '流中途 error 事件（overloaded_error，首块后）→ SERVER；CLI 改发的非流式请求回 529', answer: everyMain(midStreamError) },
  { id: 't-sse-error-json-ok', group: 'transient-c', planRow: '流中途 error 事件，CLI 改发的非流式请求答成功', answer: everyMain((req, ctx) => (ctx.streaming ? midStreamError(req) : OK('bench: the value is 42 (non-streaming answer).'))) },
  // —— 内容：拒答、max_tokens、上下文超长 ——
  // —— 拒答（stop_reason: refusal）。第一轮看到：拒答之后 CLI 先用同一个模型「continuing once with that noted」再采样一次，
  // 那一次再被拒才看两个开关（换模型，或 model_refusal_no_fallback）。所以下面除了 *-retry-ok，原模型的请求一律拒答、别的模型才答 OK。
  // CLAUDE_CODE_DISABLE_REFUSAL_RETRY 是二进制里有、文档里没有的变量（函数 Hmi），只作对照，不作建议。
  { id: 'r-refusal-product', group: 'refusal', planRow: '拒答 → CONTENT_REFUSED、dead；产品设置（两个开关都关），原模型一直拒答', answer: refuseModel0() },
  { id: 'r-refusal-product-retry-ok', group: 'refusal', planRow: '产品设置；拒答之后 CLI 同模型重试的那一次答成功：回合照常结束，DSH 看不出拒答过', answer: (req, ctx) => (ctx.isMain && ctx.n === 1 ? refusal()(req) : OK(`bench: answer on the same-model retry from ${req.body?.model}`)) },
  { id: 'r-refusal-unset', group: 'refusal', planRow: '两个开关都不设：CLI 换不换模型（model_refusal_fallback）', settings: { switchModelsOnFlag: undefined }, env: { CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: undefined }, answer: refuseModel0() },
  { id: 'r-refusal-unset-nocat', group: 'refusal', planRow: '同上，回答不带 stop_details（没有类别）', settings: { switchModelsOnFlag: undefined }, env: { CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: undefined }, answer: refuseModel0({ details: null }) },
  { id: 'r-refusal-switch-only', group: 'refusal', planRow: '只设 switchModelsOnFlag:false（变量不设）', env: { CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: undefined }, answer: refuseModel0() },
  { id: 'r-refusal-env-only', group: 'refusal', planRow: '只设 CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1（switchModelsOnFlag 不设）', settings: { switchModelsOnFlag: undefined }, answer: refuseModel0() },
  { id: 'r-refusal-partial', group: 'refusal', planRow: '拒答前已出了一段文字（首块后的拒答）；产品设置', answer: refuseModel0({ partial: 'Here is the start of an answer' }) },
  { id: 'r-refusal-after-tool-use', group: 'refusal', planRow: '回答里一个完整的 tool_use 之后 stop_reason refusal（产品设置）：DSH 的工具有没有被调、CLI 怎么交', answer: (req, ctx) => (ctx.isMain && ctx.n === 1 ? sse([start(req.body?.model), ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_bench_e4_refused', name: 'mcp__dsh__lookup', input: {} } }], ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"key":"alpha"}' } }], ['content_block_stop', { type: 'content_block_stop', index: 0 }], delta('refusal', { stop_details: REFUSAL_DETAILS }), stop], { label: 'tool_use-then-refusal' }) : ctx.isMain ? refusal()(req) : OK()) },
  { id: 'r-refusal-product-noretry', group: 'refusal', planRow: '对照：产品设置加 CLAUDE_CODE_DISABLE_REFUSAL_RETRY=1（文档里没有）', env: { CLAUDE_CODE_DISABLE_REFUSAL_RETRY: '1' }, answer: refuseModel0() },
  { id: 'r-refusal-unset-noretry', group: 'refusal', planRow: '对照：两个开关不设，加 CLAUDE_CODE_DISABLE_REFUSAL_RETRY=1', settings: { switchModelsOnFlag: undefined }, env: { CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: undefined, CLAUDE_CODE_DISABLE_REFUSAL_RETRY: '1' }, answer: refuseModel0() },
  { id: 'm-max-tokens', group: 'content', planRow: '只有文字就 max_tokens（MB：finish max-tokens 加 dead）；每次都 max_tokens', answer: everyMain(() => ({ text: 'A long answer that runs out of output tokens', stop_reason: 'max_tokens', label: 'max_tokens' }), { cap: 12 }) },
  { id: 'm-max-tokens-once', group: 'content', planRow: '同上，只一次，之后正常结束', answer: firstMain(() => ({ text: 'A long answer that runs out of output tokens', stop_reason: 'max_tokens', label: 'max_tokens' })) },
  { id: 'p-prompt-too-long', group: 'content', planRow: 'G27：400「prompt is too long」，CLI 自己降 max_tokens、压缩，还是交出（K 类重建）；autoCompactEnabled:false', answer: everyMain(err(400, 'invalid_request_error', 'prompt is too long: 205123 tokens > 200000 maximum'), { cap: 6 }) },
  { id: 'p-prompt-too-long-autocompact', group: 'content', planRow: '同上，autoCompactEnabled 不设（对照：反应式压缩归不归这个开关管）', settings: { autoCompactEnabled: undefined }, answer: everyMain(err(400, 'invalid_request_error', 'prompt is too long: 205123 tokens > 200000 maximum'), { cap: 6 }) },
  { id: 'p-context-exceeded', group: 'content', planRow: 'G27：400「input length and max_tokens exceed context limit」，看 CLI 降不降 max_tokens 重试', answer: (req, ctx) => (ctx.isMain && ctx.n === 1 ? err(400, 'invalid_request_error', `input length and \`max_tokens\` exceed context limit: ${200000 - Math.floor((req.body?.max_tokens ?? 128000) / 2)} + ${req.body?.max_tokens ?? 128000} > 200000, decrease input length or \`max_tokens\` and try again`)() : OK()) },
  // —— CLI 自己估的 token 数超过窗口：不发请求就交出（二进制里 terminal_reason 'blocking_limit' 的那条路）。prompt 约 5 MB ——
  { id: 'p-blocking-limit', group: 'content2', planRow: 'G6 / G27：CLI 发请求之前自己判超长（terminal_reason blocking_limit）', prompt: () => `Summarize the following notes in one line.\n\n${'bench filler line with ordinary english words for token estimation. '.repeat(70_000)}`, answer: everyMain(err(400, 'invalid_request_error', 'prompt is too long: 1205123 tokens > 200000 maximum'), { cap: 3 }) },
  // —— 额度拒绝时 CLI 立刻交出还是等着（autoContinueAtUsageLimit）：reset 在 20 秒后，等的话会在 reset 之后 30–90 s 再发请求 ——
  { id: 'w-autocontinue-false', group: 'autocontinue', planRow: '产品设置 autoContinueAtUsageLimit:false：应立刻交出', timeoutMs: 170_000, answer: firstMain(quota429(() => unified({ claim: 'five_hour', resetIn: 20, w5h: { status: 'rejected', u: 1.0 }, overage: { status: 'rejected', reason: 'org_level_disabled' } })), () => OK('bench: answered after waiting for the reset')) },
  { id: 'w-autocontinue-unset', group: 'autocontinue', planRow: '不设：看 CLI 立刻交出还是等到重置', settings: { autoContinueAtUsageLimit: undefined }, timeoutMs: 170_000, answer: firstMain(quota429(() => unified({ claim: 'five_hour', resetIn: 20, w5h: { status: 'rejected', u: 1.0 }, overage: { status: 'rejected', reason: 'org_level_disabled' } })), () => OK('bench: answered after waiting for the reset')) },
  { id: 'w-autocontinue-true', group: 'autocontinue', planRow: '对照：设 true', settings: { autoContinueAtUsageLimit: true }, timeoutMs: 170_000, answer: firstMain(quota429(() => unified({ claim: 'five_hour', resetIn: 20, w5h: { status: 'rejected', u: 1.0 }, overage: { status: 'rejected', reason: 'org_level_disabled' } })), () => OK('bench: answered after waiting for the reset')) },
]

const GROUPS = [...new Set(SIGNALS.map((s) => s.group))]

// ---------- 记录 ----------

function describeStep(step) {
  if (!step) return { default: 'ok' }
  if (step.describe) return step.describe
  if (step.error) {
    let body = step.error.body
    try { body = body ? JSON.parse(body) : { type: 'error', error: { type: step.error.type, message: step.error.message } } } catch {}
    return { status: step.error.status, headers: step.error.headers ?? {}, body }
  }
  return { status: 200, sse: { text: step.text, toolUse: step.toolUse ?? null, stop_reason: step.stop_reason ?? null, cutAfter: step.cutAfter ?? null }, headers: step.headers ?? {} }
}

function systemHead(body) {
  const s = body?.system
  const text = Array.isArray(s) ? s.map((x) => x.text ?? '').join(' | ') : typeof s === 'string' ? s : ''
  return text.replace(/x-anthropic-billing-header:[^|]*\|/, '<attribution> |').slice(0, 160)
}
function lastUserHead(body) {
  const msgs = body?.messages ?? []
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i].role !== 'user') continue
    const c = msgs[i].content
    const t = typeof c === 'string' ? c : (c ?? []).map((p) => p.text ?? (p.type === 'tool_result' ? '[tool_result]' : `[${p.type}]`)).join(' ')
    return t.slice(-200)
  }
  return null
}

function observe(messages, stamps) {
  const at = (m) => stamps[messages.indexOf(m)]
  const textOf = (m) => (m.message?.content ?? []).map((c) => c.text ?? '').join('')
  const res = messages.find((m) => m.type === 'result') ?? null
  const resKeys = res ? Object.fromEntries(Object.entries(res).filter(([k]) => /^api_error|^terminal_reason$|^subtype$|^is_error$|^stop_reason$|^errors$|^num_turns$|^result$/.test(k))) : null
  return {
    sequence: messages.map((m) => (m.type === 'stream_event' ? `stream:${m.event?.type}${m.event?.content_block ? `(${m.event.content_block.type})` : ''}` : m.subtype ? `${m.type}/${m.subtype}` : m.type === 'assistant' ? `assistant${m.error ? `(error=${m.error})` : ''}` : m.type)),
    assistantErrors: messages.filter((m) => m.type === 'assistant' && m.error).map((m) => ({ t: at(m), error: m.error, model: m.message?.model, text: textOf(m) })),
    assistantTexts: messages.filter((m) => m.type === 'assistant' && !m.error).map((m) => ({ t: at(m), model: m.message?.model, stop_reason: m.message?.stop_reason, content: (m.message?.content ?? []).map((c) => (c.type === 'text' ? { text: c.text } : { type: c.type, name: c.name })) })),
    apiRetries: messages.filter((m) => m.subtype === 'api_retry').map((m) => ({ t: at(m), attempt: m.attempt, max_retries: m.max_retries, retry_delay_ms: m.retry_delay_ms, error_status: m.error_status, error: m.error, ...(m.no_response ? { no_response: m.no_response } : {}) })),
    rateLimitEvents: messages.filter((m) => m.type === 'rate_limit_event').map((m) => ({ t: at(m), ...m.rate_limit_info })),
    refusal: messages.filter((m) => /refusal|model_fallback|consent_fallback/.test(m.subtype ?? '')).map((m) => ({ t: at(m), ...Object.fromEntries(Object.entries(m).filter(([k]) => !['uuid', 'session_id'].includes(k))) })),
    otherSystem: messages.filter((m) => m.type === 'system' && !['init', 'api_retry'].includes(m.subtype) && !/refusal|fallback/.test(m.subtype ?? '')).map((m) => ({ t: at(m), ...Object.fromEntries(Object.entries(m).filter(([k]) => !['uuid', 'session_id'].includes(k))) })),
    result: res ? { t: at(res), ...resKeys } : null,
  }
}

// ---------- 跑 ----------

export async function run(b) {
  const E2 = await import(new URL('./lib/e2-common.mjs', import.meta.url))
  const acct = b.args.acct ?? 'token'
  const L = acct === 'login' ? await import(new URL('./lib/e1-common.mjs', import.meta.url)) : null
  const want = b.args.only ? SIGNALS.filter((s) => b.args.only.includes(s.id)) : b.args.group === 'all' ? SIGNALS : SIGNALS.filter((s) => s.group === (b.args.group ?? 'quota'))
  if (!want.length) { b.verdict('not-run', `没有选中的信号（组：${GROUPS.join(' | ')}）`); return }

  let cur = null
  b.upstream.script((req) => {
    if (!cur) return undefined
    const isMessages = Array.isArray(req.body?.messages)
    if (!isMessages) return undefined
    const isMain = req.reqClass === 'main'
    if (isMain) cur.ctx.n += 1
    cur.ctx.all += 1
    if (isMain && cur.ctx.model0 === undefined) cur.ctx.model0 = req.body?.model ?? null
    const streaming = req.body?.stream === true
    let step = cur.sig.answer(req, { isMain, n: cur.ctx.n, all: cur.ctx.all, model0: cur.ctx.model0, streaming }) ?? OK()
    if (!streaming) step = toNonStream(step, req)
    cur.ctx.answers.push({
      seq: req.seq, t: b.now() - cur.t0, reqClass: req.reqClass, isMain, mainN: isMain ? cur.ctx.n : null,
      stream: streaming, model: req.body?.model ?? null, max_tokens: req.body?.max_tokens ?? null, thinking: req.body?.thinking?.type ?? null,
      effort: req.body?.output_config?.effort ?? null, messages: req.body?.messages?.length ?? null, tools: (req.body?.tools ?? []).map((t) => t.name),
      systemHead: systemHead(req.body), lastUserHead: lastUserHead(req.body),
      answered: describeStep(step),
    })
    return step
  })

  const server = () => b.dshServer({
    tools: [{ name: 'lookup', description: 'Look up a bench value by key.', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }],
    onCall: async (call) => { if (cur) cur.ctx.mcpCalls.push({ t: b.now() - cur.t0, name: call.name, toolUseId: call.toolUseId, args: call.args }); return { content: [{ type: 'text', text: 'alpha = 42' }] } },
  })

  const index = []
  for (const sig of want) {
    if (sig.loginOnly && acct !== 'login') { b.note(`${sig.id}：只对登录账号（--args acct:login），这次跳过`); continue }
    const configDir = acct === 'login' ? L.writeLoginAccount(b.newConfigDir(), { expired: Boolean(sig.expired) }) : undefined
    const credBefore = configDir ? L.credentialShape(`${configDir}/.credentials.json`) : null
    b.upstream.other(sig.other ?? null)
    const env = { ...(acct === 'login' ? { CLAUDE_CODE_OAUTH_TOKEN: undefined } : {}), ...(sig.env ?? {}) }
    const opts = b.options({ ...(configDir ? { configDir } : {}), env, settings: sig.settings ?? {}, mcpServers: { dsh: server() } })
    const recFrom = b.upstream.records.length
    const t0 = b.now()
    cur = { sig, t0, ctx: { n: 0, all: 0, answers: [], mcpCalls: [] } }
    const answers = cur.ctx.answers
    const mcpCalls = cur.ctx.mcpCalls
    const input = b.input()
    const q = b.sdk.query({ prompt: input, options: opts })
    const stamps = []
    input.push(b.user(sig.prompt ? sig.prompt() : 'Look up the bench value for alpha with the lookup tool, then answer in one line.'))
    const r = await b.drain(q, { timeoutMs: sig.timeoutMs ?? 290_000, onMessage: () => { stamps.push(b.now() - t0) } })
    // result 之后还会不会来别的消息（例如 rate_limit_event）：再读一小会儿
    const tail = r.how === 'result' ? await b.drain(q, { untilResult: false, timeoutMs: 1500, onMessage: () => { stamps.push(b.now() - t0) } }) : { how: 'skipped', messages: [] }
    const messages = [...r.messages, ...tail.messages]
    let init = null
    try { init = await E2.withTimeout(q.initializationResult(), 3000) } catch {}
    const closed = await E2.closeAndWait(q, input, 6000)
    cur = null
    b.upstream.other(null)
    const credAfter = configDir ? L.credentialShape(`${configDir}/.credentials.json`) : null
    const recs = b.upstream.records.slice(recFrom).sort((x, y) => x.seq - y.seq)
    const obs = observe(messages, stamps)
    const firstMsgReq = recs.find((x) => x.bodyFile)
    const fixture = {
      fixture: sig.id,
      planRow: sig.planRow,
      recordedWith: {
        claudeCode: E2.claudeCodeVersion(), way: b.config.way, account: acct, model: b.config.model,
        settingsOverride: Object.fromEntries(Object.entries(sig.settings ?? {}).map(([k, v]) => [k, v === undefined ? '<unset>' : v])),
        envOverride: Object.fromEntries(Object.entries(sig.env ?? {}).map(([k, v]) => [k, v === undefined ? '<unset>' : v])),
        accountFromInit: init?.account ? Object.fromEntries(Object.entries(init.account).filter(([k]) => ['tokenSource', 'apiProvider', 'subscriptionType'].includes(k))) : null,
      },
      how: r.how,
      timing: { firstMessagesRequestMs: firstMsgReq ? firstMsgReq.t - t0 : null, resultMs: obs.result?.t ?? null, closeToGoneMs: closed.closeToGoneMs, stillAlive: closed.stillAlive.length },
      observed: obs,
      upstreamAnswers: answers,
      mcpCalls,
      ...(configDir ? { loginCredentials: { before: credBefore, after: credAfter } } : {}),
      requests: recs.map((x) => ({ seq: x.seq, t: x.t - t0, via: x.via, method: x.method, host: x.host, path: x.path, reqClass: x.reqClass, status: x.status, outcome: x.outcome, credential: x.credential ?? null, model: x.model ?? null })),
      messages: messages.map((m, i) => ({ t: stamps[i], ...m })),
    }
    index.push({ id: sig.id, group: sig.group, fixture })
    b.evidence(`fixture-${sig.id}`, fixture)
  }
  b.evidence('e4-index', index.map(({ id, fixture: f }) => ({
    id, how: f.how,
    result: f.observed.result && { subtype: f.observed.result.subtype, is_error: f.observed.result.is_error, terminal_reason: f.observed.result.terminal_reason, api_error_status: f.observed.result.api_error_status, t: f.observed.result.t },
    assistantErrors: f.observed.assistantErrors.map((e) => `${e.error}: ${String(e.text).slice(0, 200)}`),
    apiRetries: f.observed.apiRetries.length,
    rateLimitEvents: f.observed.rateLimitEvents.map((e) => `${e.status}/${e.rateLimitType ?? '-'}${e.isUsingOverage ? '/usingOverage' : ''}`),
    refusal: f.observed.refusal.map((x) => x.subtype),
    mainRequests: f.upstreamAnswers.filter((a) => a.isMain).map((a) => `${a.model}/${a.max_tokens}`),
    otherRequests: f.upstreamAnswers.filter((a) => !a.isMain).map((a) => `${a.reqClass}:${a.model}`),
    timing: f.timing,
  })))
  for (const { id, group, fixture: f } of index) {
    const ended = f.how === 'result' || f.how === 'iterator-ended'
    b.check(`${id}：CLI 交出了结局（${f.how}），收尾无残留`, (ended || group === 'autocontinue') && f.timing.stillAlive === 0, { how: f.how, result: f.observed.result, timing: f.timing })
  }
}
