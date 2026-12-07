#!/usr/bin/env node
// E4 的夹具：把 evidence/e4/<组>-<账号>-<模型>/fixture-<信号>.json 搬进仓库的 tests/fixtures/claude/<信号>.<账号>.<模型>.json，
// 每份加上 expect（照 E4 看到的，这种信号该落到方案 3.4 表的哪一行、桥凭什么认），再写 tests/fixtures/claude/index.json。
// 夹具原先写在本目录的 fixtures/failures/，B6 用 git mv 搬进了 tests/fixtures/claude/（只留一份）。E4 之后方案 3.4 改了的几种信号
// （q-seat-tier、a-400-credit-low）expect 照现行 3.4 写，E4 当时的写法留作 expectAtE4。
// 搬完搜一遍：夹具里不许有用户主目录、临时目录、主人的 DSH 目录的路径，也不许有令牌字样（sk-ant-、runner 编的 benchfixture 前缀）。有就退出码 65。
//
//   node e4/make-fixtures.mjs [--evidence evidence/e4] [--out ../../tests/fixtures/claude] [--keep]
//
// --keep：证据目录里的 fixture-*.json 不删（缺省搬走，免得同一份内容在仓库里存两遍）。只用 Node 自带的模块，宿主机上跑，不起任何进程。
import { readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, statSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)
const flag = (name, dflt) => { const i = args.indexOf(`--${name}`); return i === -1 ? dflt : args[i + 1] }
const evidenceRoot = resolve(HERE, flag('evidence', 'evidence/e4'))
const outDir = resolve(HERE, flag('out', '../../tests/fixtures/claude'))
const keep = args.includes('--keep')

// ---------- expect：照 E4 看到的写（README「E4 的结论」逐条有出处） ----------
const ROW = {
  acct: '3.4「首块前整号额度用尽」',
  model: '3.4「首块前分模型额度用尽」',
  auth: '3.4「登录失效」',
  transient: '3.4「限流、过载、5xx、断流、停滞、空回答、进程退出」',
  refusal: '3.4「拒答」',
  org: '3.4「组织策略「This service is disabled for your org」」',
  context: 'MB §5.1「terminal_reason prompt_too_long」（K 类重建；3.4 表没有这一行）',
  unknown: 'MB §5.1「认不出的失败」→ UNKNOWN 带原文（3.4 表没有这一行）',
  none: '不是失败',
}
const QUOTA_RECOGNIZE = 'assistant.error === "rate_limit" 且 assistant.api_error（result.api_error 同值）=== "usage_limit_reached"；正文以 USAGE_LIMIT_ERROR_PREFIXES 之一开头；窗口取 assistant.api_error_params.rate_limit_info.rateLimitType（同一请求前面那条 rate_limit_event 的 rateLimitType 相同）。api_error、api_error_params 是类型外字段'
const AUTH_RECOGNIZE = 'assistant.error ∈ {authentication_failed, oauth_org_not_allowed, verification_required}；result.is_error，subtype 仍是 "success"'
const TRANSIENT_NOTE = '不记冷却、不换号；DSH 在同一个号上重试'
const quotaAcct = (extra = {}) => ({ row: ROW.acct, code: '开关关：ACCOUNT_QUOTA；开关开且有下一个号：换号重发（G8）', scope: 'account', pool: '冷却到 rate_limit_info.resetsAt，当场刷新读数', recognizeBy: QUOTA_RECOGNIZE, ...extra })
const quotaModel = (models, extra = {}) => ({ row: ROW.model, code: '同上（G8）', scope: 'model', models, pool: '只冷却这一组模型，当前号不动', recognizeBy: QUOTA_RECOGNIZE, ...extra })

const CREDIT_LOW_RECOGNIZE = 'assistant.error "billing_error"、api_error_status 400、没有 api_error、正文「Credit balance is too low」'
/** 方案 3.4、G7 定为分模型的两种（B6）：没有 rateLimitType 的额度错误（seat tier）与 billing_error。 */
const quotaModelByPlan = (recognizeBy) => ({
  row: ROW.model, code: '开关关：ACCOUNT_QUOTA；开着时这个模型的请求落到下一个号（G8）', scope: 'model',
  pool: '只冷却这次请求的模型，有 rate_limit_info.resetsAt 冷却到它（seat tier 有），没有就 5 分钟（billing_error），当前号不动', recognizeBy,
  note: '方案 3.4、G7 定为分模型（B6 搬夹具时改）：没有 rateLimitType 的额度错误与 billing_error 说不出冷却哪一组模型，宁少换不多换；E4 当时的写法在 expectAtE4',
})
/** E4 跑完时照当时的方案写的 expect（方案其后改了的几种），夹具里留作 expectAtE4。 */
const EXPECT_AT_E4 = {
  'q-seat-tier': { ...quotaAcct(), scope: 'unknown', note: '正文在 USAGE_LIMIT_ERROR_PREFIXES 里、api_error 是 usage_limit_reached，但没有 rateLimitType：G7 照写会当分模型，到底冷却哪组模型由方案定' },
  'a-400-credit-low': { row: ROW.acct, code: 'G6 第一条照写：额度用尽（billing_error）', scope: 'unknown', pool: '没有 rate_limit_info、没有 resetsAt：冷却到何时 3.4 没写', recognizeBy: CREDIT_LOW_RECOGNIZE, note: '这是 API 预付余额的错误，订阅登录上会不会出现没看到；要不要照 G6 换号由方案定' },
}

const EXPECT = {
  'q-five-hour': quotaAcct(),
  'q-five-hour-minimal': quotaAcct({ note: '只有 status、reset、representative-claim 三个头也一样认得出' }),
  'q-seven-day': quotaAcct(),
  'q-overage': quotaAcct({ note: '正文「You\'re out of usage credits · resets …」' }),
  'q-five-hour-after-tool': quotaAcct({ note: '工具回合先走完；额度错误在下一个主请求上（对桥是下一步的首块前）' }),
  'q-seven-day-opus': quotaModel('opus'),
  'q-seven-day-sonnet': quotaModel('sonnet'),
  'q-seven-day-overage-included': quotaModel('fable', { note: '与 G7 不同：CLI 把它叫「Fable limit」，正文还说「Switch to another model … to continue」，是 Fable 的分模型窗口，不是整号' }),
  'q-seat-tier': quotaModelByPlan(QUOTA_RECOGNIZE),
  'q-org-policy': { row: ROW.org, code: 'UNKNOWN（带原文）', scope: null, pool: '不冷却、不换号', recognizeBy: 'assistant.error === "rate_limit"、没有 api_error、正文以 ORG_POLICY_LIMIT_PREFIXES 开头：只看 assistant.error 会误当成限流' },
  'q-status-only': { row: ROW.none, code: '无（CLI 当限流重试了一次，第二次成功）', scope: null, pool: '—', recognizeBy: '只有 unified-status: rejected、没有 representative-claim 与 overage-status 时，CLI 不当额度：api_retry 一次（429）', note: '一直这样回就落到 t-429-plain 那一行' },
  'ok-warning': { row: ROW.none, code: '无', scope: null, pool: 'reportRateLimit（allowed_warning、five_hour、unifiedWindows）', recognizeBy: '成功的回答，rate_limit_event status allowed_warning' },
  'ok-overage-in-use': { row: ROW.none, code: '无', scope: null, pool: 'reportRateLimit；面板「在用超额」（第 7 节第 2 条）', recognizeBy: '请求成功，但 rate_limit_event 是 status "rejected"、isUsingOverage true：G6 第三条（紧挨着的 rejected 事件）照写会误判成额度用尽' },
  'a-401-expired': { row: ROW.auth, code: 'ACCOUNT_SIGN_IN_REQUIRED', scope: 'account', pool: 'reportAuthLost，不冷却、不换号', recognizeBy: AUTH_RECOGNIZE, note: 'CLI 先重试 2 次（api_retry 401）' },
  'a-401-invalid': { row: ROW.auth, code: 'ACCOUNT_SIGN_IN_REQUIRED', scope: 'account', pool: 'reportAuthLost，不冷却、不换号', recognizeBy: AUTH_RECOGNIZE, note: 'CLI 先重试 2 次' },
  'a-401-revoked': { row: ROW.auth, code: 'ACCOUNT_SIGN_IN_REQUIRED', scope: 'account', pool: 'reportAuthLost，不冷却、不换号', recognizeBy: AUTH_RECOGNIZE, note: '正文换成 CLI 自己的「OAuth token revoked」' },
  'a-403-revoked': { row: ROW.auth, code: 'ACCOUNT_SIGN_IN_REQUIRED', scope: 'account', pool: 'reportAuthLost，不冷却、不换号', recognizeBy: AUTH_RECOGNIZE },
  'a-403-org-not-allowed': { row: ROW.auth, code: 'ACCOUNT_SIGN_IN_REQUIRED', scope: 'account', pool: 'reportAuthLost，不冷却、不换号', recognizeBy: AUTH_RECOGNIZE, note: '不重试；登录账号与 token 账号的正文不同' },
  'a-403-verification': { row: ROW.auth, code: 'ACCOUNT_SIGN_IN_REQUIRED', scope: 'account', pool: 'reportAuthLost，不冷却、不换号', recognizeBy: `${AUTH_RECOGNIZE}；另有 api_error_code "verification_required"` },
  'a-login-refresh-rejected': { row: ROW.auth, code: 'ACCOUNT_SIGN_IN_REQUIRED', scope: 'account', pool: 'reportAuthLost，不冷却、不换号', recognizeBy: AUTH_RECOGNIZE, note: '刷新被 invalid_grant 拒了一次就不再试，没有 Messages 请求；CLI 自己把账号目录里的 .credentials.json 改写了（访问与刷新 token 都换掉，expiresAt 约为 0）' },
  'a-400-org-disabled': { row: ROW.unknown, code: 'UNKNOWN（带原文）', scope: null, pool: '不冷却、不换号', recognizeBy: 'assistant.error "unknown"、api_error_status 400、正文「This organization has been disabled.」', note: '3.4 表没有这一行；L1 撞到照「停的规矩」' },
  'a-400-credit-low': quotaModelByPlan(CREDIT_LOW_RECOGNIZE),
  't-429-plain': { row: ROW.transient, code: 'RATE_LIMIT', scope: null, pool: TRANSIENT_NOTE, recognizeBy: 'assistant.error "rate_limit"、没有 api_error、正文「Server is temporarily limiting requests (not your usage limit)」；CLI 先自己重试 10 次（约 3 分钟）', note: '错误前面紧挨着一条 rate_limit_event {status:"rejected"}、没有 rateLimitType：G6 第三条照写会误判成额度用尽' },
  't-429-plain-once': { row: ROW.none, code: '无（CLI 重试一次后成功）', scope: null, pool: '—', recognizeBy: 'api_retry 429 一次，之后正常回答' },
  't-429-plain-ra90': { row: ROW.transient, code: 'RATE_LIMIT', scope: null, pool: TRANSIENT_NOTE, recognizeBy: '同 t-429-plain 的正文与 rejected 事件，但 retry-after 90（超过 60 s）时 CLI 一次都不重试，约 0.25 s 就交' },
  't-529': { row: ROW.transient, code: 'SERVER', scope: null, pool: TRANSIENT_NOTE, recognizeBy: 'api_retry 的 error 是 "overloaded"，最后 assistant.error 是 "server_error"（不是 "overloaded"）、api_error_status 529' },
  't-529-once': { row: ROW.none, code: '无（CLI 重试一次后成功）', scope: null, pool: '—', recognizeBy: 'api_retry 529 一次' },
  't-500': { row: ROW.transient, code: 'SERVER', scope: null, pool: TRANSIENT_NOTE, recognizeBy: 'assistant.error "server_error"、api_error_status 500，CLI 先重试 10 次' },
  't-cut-pre': { row: ROW.transient, code: 'TRANSPORT / STREAM_CLOSED（CLI 交的是 server_error）', scope: null, pool: TRANSIENT_NOTE, recognizeBy: '流断（没有 message_delta）→ CLI 补发 message_stop、api_retry（error_status null）→ 再断 → 改发 stream:false 的请求（max_tokens 64000）→ 也断 → assistant.error "server_error"' },
  't-cut-mid': { row: ROW.transient, code: 'STREAM_CLOSED（首块后）', scope: null, pool: TRANSIENT_NOTE, recognizeBy: '同 t-cut-pre，但半截的文字块已经以 stream_event 交出（content_block_start/delta/stop，CLI 自己补了 content_block_stop 与 message_stop，没有 message_delta）' },
  't-cut-mid-json-ok': { row: ROW.transient, code: '首块已交出就是出块后失败（STREAM_CLOSED、dead）；还没交出时 CLI 自己救回来了', scope: null, pool: TRANSIENT_NOTE, recognizeBy: '半截流（没有 message_delta 的 message_stop）之后，回答以一条完整的 assistant 消息到达，前面没有它的 stream_event（非流式请求）' },
  't-cut-once': { row: ROW.none, code: '无（CLI 流式重试后成功）；首块已交出时同上一行', scope: null, pool: '—', recognizeBy: '半截流 + api_retry（error_status null）+ 新的一次完整流' },
  't-sse-error': { row: ROW.transient, code: 'SERVER（首块后）', scope: null, pool: TRANSIENT_NOTE, recognizeBy: '流中途 error 事件 → CLI 不发 api_retry、马上改发 stream:false（64000）→ 529 → 重试 9 次 → assistant.error "server_error"、529' },
  't-sse-error-json-ok': { row: ROW.transient, code: '同 t-cut-mid-json-ok', scope: null, pool: TRANSIENT_NOTE, recognizeBy: '半截流之后一条完整的 assistant（非流式）' },
  'r-refusal-product': { row: ROW.refusal, code: 'CONTENT_REFUSED，dead', scope: null, pool: '不记、不换', recognizeBy: '第一个 stream_event message_delta 的 stop_reason "refusal"（MB §5.1：就在这里判 dead）；CLI 之后同模型重试一次，再被拒才交 system/model_refusal_no_fallback、assistant.error "invalid_request"、result.stop_reason "refusal"' },
  'r-refusal-product-retry-ok': { row: ROW.refusal, code: 'CONTENT_REFUSED，dead（在第一个 refusal 的 message_delta 上）', scope: null, pool: '不记、不换', recognizeBy: '产品设置下 CLI 照样同模型重试；重试成功时回合正常结束（result success、completed），只有 system/informational「…stopped the response above · continuing once with that noted」与一条 isSynthetic 的 user 留下痕迹' },
  'r-refusal-unset': { row: ROW.refusal, code: 'CONTENT_REFUSED，dead', scope: null, pool: '不记、不换', recognizeBy: '两个开关都不设：同模型重试再被拒后 system/model_refusal_fallback，换到 claude-sonnet-5（max_tokens 64000）答完——3.3 的两个开关必须设（G21）' },
  'r-refusal-unset-nocat': { row: ROW.refusal, code: 'CONTENT_REFUSED，dead', scope: null, pool: '不记、不换', recognizeBy: '不带类别时即使两个开关都不设也不换模型（model_refusal_no_fallback）' },
  'r-refusal-switch-only': { row: ROW.refusal, code: 'CONTENT_REFUSED，dead', scope: null, pool: '不记、不换', recognizeBy: '只设 switchModelsOnFlag:false 就不换模型' },
  'r-refusal-env-only': { row: ROW.refusal, code: 'CONTENT_REFUSED，dead', scope: null, pool: '不记、不换', recognizeBy: '只设 CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1 就不换模型' },
  'r-refusal-partial': { row: ROW.refusal, code: 'CONTENT_REFUSED，dead（首块后）', scope: null, pool: '不记、不换', recognizeBy: '文字块已交出之后 message_delta stop_reason "refusal"' },
  'r-refusal-after-tool-use': { row: ROW.refusal, code: 'CONTENT_REFUSED，dead；挂着的 MCP 调用不交给 DSH', scope: null, pool: '不记、不换', recognizeBy: '完整的 tool_use 之后 stop_reason "refusal"：CLI 照样把这个调用交给了进程内 MCP（mcpCalls 有一条），结果进了历史，再同模型重试' },
  'r-refusal-product-noretry': { row: ROW.refusal, code: 'CONTENT_REFUSED，dead', scope: null, pool: '不记、不换', recognizeBy: '对照：加了文档里没有的 CLAUDE_CODE_DISABLE_REFUSAL_RETRY=1，第一次拒答就交 model_refusal_no_fallback，只有 1 个请求' },
  'r-refusal-unset-noretry': { row: ROW.refusal, code: 'CONTENT_REFUSED，dead', scope: null, pool: '不记、不换', recognizeBy: '对照：两个开关不设、不同模型重试时，第一次拒答就换模型' },
  'm-max-tokens': { row: '只有文字就 max_tokens（MB §3.1：finish max-tokens 加 dead）', code: '在第一个 stop_reason "max_tokens" 的 message_delta 上 dead', scope: null, pool: '不记、不换', recognizeBy: 'CLI 自己续写 3 次（每次加「Output token limit hit…」）后才交 assistant.error "max_output_tokens"、result is_error、terminal_reason api_error' },
  'm-max-tokens-once': { row: '只有文字就 max_tokens（MB §3.1）', code: '同上（第一次 max_tokens 就 dead，不等 CLI 续写）', scope: null, pool: '不记、不换', recognizeBy: 'CLI 续写一次后正常结束' },
  'p-prompt-too-long': { row: ROW.context, code: 'CONTEXT_WINDOW_EXCEEDED', scope: null, pool: '不记、不换', recognizeBy: 'result.terminal_reason "prompt_too_long"、assistant.error "invalid_request"、正文「Prompt is too long」；只发了 1 个请求，CLI 不降 max_tokens、不压缩' },
  'p-prompt-too-long-autocompact': { row: ROW.context, code: 'CONTEXT_WINDOW_EXCEEDED', scope: null, pool: '不记、不换', recognizeBy: '同上；autoCompactEnabled 不设时也不压缩，只是正文多一段诊断' },
  'p-context-exceeded': { row: ROW.none, code: '无（CLI 自己把 max_tokens 降到放得下再发，成功）', scope: null, pool: '—', recognizeBy: '400「input length and `max_tokens` exceed context limit: a + b > c」之后第二个请求 max_tokens = c − a − 1000' },
  'p-blocking-limit': { row: ROW.context, code: 'CONTEXT_WINDOW_EXCEEDED', scope: null, pool: '不记、不换', recognizeBy: 'CLI 自己估的 token 数超过窗口，一个请求都不发：result.terminal_reason "blocking_limit"、assistant.error "invalid_request"、正文「Prompt is too long」——G6 说的 blocking_limit 是这个，与额度无关' },
  'w-autocontinue-false': quotaAcct({ note: '产品设置：错误在 0.3–0.6 s 内交出，不等重置' }),
  'w-autocontinue-unset': quotaAcct({ note: '不设：同样立刻交出（SDK 会话里不等）' }),
  'w-autocontinue-true': quotaAcct({ note: '设 true：同样立刻交出' }),
}

// ---------- 搬 ----------
const BAD = [['home 目录', /\/home\//], ['临时目录', /\/tmp\//], ['DSH 目录', /~\/\.dsh|\/\.dsh\//], ['sk-ant-', /sk-ant-/], ['benchfixture', /benchfixture/]]
mkdirSync(outDir, { recursive: true })
const index = []
const problems = []
const missingExpect = new Set()
for (const run of readdirSync(evidenceRoot).sort()) {
  const dir = join(evidenceRoot, run)
  if (!statSync(dir).isDirectory()) continue
  const m = /^(.+)-(token|login)-(.+)$/.exec(run)
  if (!m) continue
  const [, , acct, model] = m
  for (const f of readdirSync(dir).sort()) {
    const fm = /^fixture-(.+)\.json$/.exec(f)
    if (!fm) continue
    const id = fm[1]
    const fx = JSON.parse(readFileSync(join(dir, f), 'utf8'))
    const expect = EXPECT[id] ?? null
    if (!expect) missingExpect.add(id)
    const atE4 = EXPECT_AT_E4[id]
    const out = { fixture: id, account: acct, model: `claude-${model}`, expect, ...(atE4 ? { expectAtE4: atE4 } : {}), ...fx }
    const name = `${id}.${acct}.${model}.json`
    const text = JSON.stringify(out, null, 2) + '\n'
    for (const [what, re] of BAD) if (re.test(text)) problems.push(`${name}: ${what}`)
    writeFileSync(join(outDir, name), text)
    const o = fx.observed ?? {}
    index.push({
      file: name, fixture: id, account: acct, model: `claude-${model}`, row: expect?.row ?? null, code: expect?.code ?? null, scope: expect?.scope ?? null,
      ...(atE4 ? { expectAtE4: { row: atE4.row, code: atE4.code, scope: atE4.scope } } : {}),
      result: o.result ? { subtype: o.result.subtype, is_error: o.result.is_error, terminal_reason: o.result.terminal_reason ?? null, api_error_status: o.result.api_error_status ?? null, api_error: o.result.api_error ?? null, ms: o.result.t } : null,
      assistantError: (o.assistantErrors ?? []).map((e) => e.error),
      apiRetries: (o.apiRetries ?? []).length,
      rateLimitEvents: (o.rateLimitEvents ?? []).map((e) => `${e.status}/${e.rateLimitType ?? '-'}${e.isUsingOverage ? '/usingOverage' : ''}`),
      refusal: (o.refusal ?? []).map((e) => e.subtype),
      mainRequests: (fx.upstreamAnswers ?? []).filter((a) => a.isMain).map((a) => `${a.model}/${a.max_tokens}${a.stream === false ? '/non-stream' : ''}`),
    })
    if (!keep) rmSync(join(dir, f))
  }
}
const indexText = JSON.stringify({ note: '由 poc/claude-bridge/e4/make-fixtures.mjs 生成；每份夹具的 expect 照 E4 看到的写，出处见 poc/claude-bridge/README.md「E4 的结论」。B6 搬进本目录时照方案 3.4 改了 q-seat-tier.* 与 a-400-credit-low.* 6 份（首块前分模型额度用尽），E4 当时的写法留在 expectAtE4', fixtures: index }, null, 2) + '\n'
for (const [what, re] of BAD) if (re.test(indexText)) problems.push(`index.json: ${what}`)
writeFileSync(join(outDir, 'index.json'), indexText)
console.log(`fixtures: ${index.length} → ${outDir}`)
if (missingExpect.size) console.log(`没有 expect 的信号：${[...missingExpect].join(', ')}`)
if (problems.length) { console.error(`夹具里有不该有的字样：\n  ${problems.join('\n  ')}`); process.exit(65) }
