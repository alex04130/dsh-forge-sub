// extract-evidence.mjs：从各次运行的结果目录里取出笔记引用的小证据（不带完整请求体与系统提示），写到 evidence/。
//   node extract-evidence.mjs <证据输出目录> <kpi-identity 运行目录> <kpi-load …> <kpi-switch …> <kpi-pass …> <kpi-cancel …> <kpi-multi …> [<kpi-extra …>]
// 运行目录就是 run.mjs 打印的「运行目录：…」。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, basename } from 'node:path'

const [out, ...runs] = process.argv.slice(2)
if (out === undefined || (runs.length !== 6 && runs.length !== 7)) { console.error('用法见文件头'); process.exit(1) }
const [identityRun, loadRun, switchRun, passRun, cancelRun, multiRun, extraRun] = runs
mkdirSync(out, { recursive: true })
const read = (run, id, file) => JSON.parse(readFileSync(file === undefined ? join(run, 'results', `${id}.json`) : join(run, 'results', id, file), 'utf8'))
const write = (name, value) => writeFileSync(join(out, name), JSON.stringify(value, null, 2) + '\n')
const runInfo = (run, id) => {
  const r = read(run, id)
  const summary = JSON.parse(readFileSync(join(run, 'summary.json'), 'utf8'))
  return { run: basename(run), command: summary.command, verdict: r.verdict, reason: r.reason, checks: r.checks.map((c) => `${c.ok ? 'ok  ' : 'FAIL'} ${c.name}`), notes: r.notes, leftoverProcesses: summary.leftoverProcesses, ownerDshHomeChanged: summary.ownerDshHome.changed }
}

// 运行总表
write('runs.json', {
  'kpi-identity': runInfo(identityRun, 'kpi-identity'),
  'kpi-load': runInfo(loadRun, 'kpi-load'),
  'kpi-switch': runInfo(switchRun, 'kpi-switch'),
  'kpi-pass': runInfo(passRun, 'kpi-pass'),
  'kpi-cancel': runInfo(cancelRun, 'kpi-cancel'),
  'kpi-multi': runInfo(multiRun, 'kpi-multi'),
  ...(extraRun === undefined ? {} : { 'kpi-extra': runInfo(extraRun, 'kpi-extra') }),
})

// k-identity / k-key-per-request / k-builtin-untouched
{
  const d = read(identityRun, 'kpi-identity').data
  const forgeReqs = read(identityRun, 'kpi-identity', 'k-key-per-request-forge-requests.json')
  const untouched = read(identityRun, 'kpi-identity', 'k-builtin-untouched.json')
  write('k-identity.json', {
    builtinRoute: { method: d.identity.method, url: d.identity.url, headersVerbatim: d.identity.headersVerbatim, bodyKeys: d.identity.bodyKeys, turnEnd: d.builtin.endReason },
    dshUserAgentSuffixEnv: d.envSuffix,
    piLibraryDefaultUserAgent: d.pi.defaultUserAgent,
    builtinUserAgentEqualsPiDefault: d.identityIsPiDefault,
  })
  write('k-key-per-request.json', {
    forgeRequests: forgeReqs.map((r) => ({ n: r.n, key: r.key, headersVerbatim: r.headersVerbatim })),
    headerDiffsVsBuiltin: d.forge.headerDiffsVsBuiltin.map((x) => ({ diffs: x.diffs, sameOrder: x.sameOrder })),
    unexpectedHeaderDiffs: d.forge.unexpectedHeaderDiffs,
    turns: d.forge.turns,
    adapterCalls: d.forge.calls,
    piCopy: d.pi,
    sendWithoutKey: d.noKey,
  })
  write('k-builtin-untouched.json', {
    kimiCodingWithProbe: untouched.withProbe,
    kimiCodingWithoutProbe: untouched.withoutProbe,
    forgeKimiWithProbe: d.catalogWith.watch['forge-kimi'],
    providersWithoutProbe: untouched.peerProviders,
    turnWithoutProbe: untouched.peerTurn?.endReason ?? null,
    headerDiff: untouched.headerDiff?.diffs ?? null,
    bodyDiffPaths: (untouched.bodyDiff ?? []).map((x) => x.path),
    bodyDiffNote: '两处都在 DSH 自己写进请求的会话说明里（不同进程的 Web 地址端口等），完整值见运行目录的 k-builtin-untouched.json',
  })
}
// k-load
write('k-load.json', read(loadRun, 'kpi-load').data.sources)
// k-switch
{
  const d = read(switchRun, 'kpi-switch').data
  write('k-switch-before-output.json', {
    cases: Object.fromEntries(Object.entries(d.cases).map(([k, c]) => [k, {
      route: c.route, turnEnd: c.turnEnd, upstream: c.upstream.map((u) => `${u.key}:${u.outcome}`),
      adapterAttempts: c.adapter.flatMap((x) => x.attempts.map((a) => ({ key: a.key, status: a.status, retryAfter: a.retryAfter, outcome: a.outcome, decision: a.decision, switch: a.switch, dshWouldClassifyAs: a.dshCodeIfPassed }))),
      currentAfter: c.currentAfter, dsh: { agentRequests: c.dsh.agentRequests, llmRetry: c.dsh.llmRetry, assistantAttempts: c.dsh.assistantAttempts, requestErrors: c.dsh.requestErrors.map((e) => e.code), assistantMessages: c.dsh.assistantMessages },
      persisted: c.persisted.error ?? { llmRetry: c.persisted.llmRetry, requestHeaders: c.persisted.requestHeaders, assistantMessages: c.persisted.assistantMessages, assistantAttempts: c.persisted.assistantAttempts, types: c.persisted.types },
    }])),
    poolFile: d.poolFile,
  })
}
// k-pass-through / k-after-output
{
  const d = read(passRun, 'kpi-pass').data
  const diff = read(passRun, 'kpi-pass', 'pass-diff.json')
  const bodies = read(passRun, 'kpi-pass', 'pass-request-bodies.json')
  const shape = (b) => ({ keys: Object.keys(b), model: b.model, max_tokens: b.max_tokens, tools: b.tools?.length ?? 0, roles: b.messages.map((m) => m.role), tail: b.messages.slice(-4).map((m) => ({ role: m.role, content: typeof m.content === 'string' ? m.content : '[parts]', ...(m.reasoning_content === undefined ? {} : { reasoning_content: m.reasoning_content }), ...(m.tool_calls === undefined ? {} : { tool_calls: m.tool_calls }), ...(m.tool_call_id === undefined ? {} : { tool_call_id: m.tool_call_id }) })) })
  write('k-pass-through.json', {
    turnEnds: d.pass.turnEnds,
    eventTypes: d.pass.eventTypes.builtin,
    eventTypesEqual: JSON.stringify(d.pass.eventTypes.builtin) === JSON.stringify(d.pass.eventTypes.forge),
    eventDiffAfterPlaceholders: diff.eventDiff,
    routeNameDiff: diff.routeNameDiff.map((x) => ({ path: x.path, builtin: x.a, forge: x.b })),
    requestBodyDiffs: diff.bodyDiffs,
    requestHeaderDiffs: diff.headerDiffs,
    forgeRequestShapes: bodies.forge.map(shape),
    forgeReplayDegraded: d.pass.forgeDegraded,
  })
  write('k-after-output.json', Object.fromEntries(Object.entries(d.after).map(([k, c]) => [k, c])))
}
// k-cancel
write('k-cancel.json', read(cancelRun, 'kpi-cancel').data.cases)
// k-multiprocess
{
  const d = read(multiRun, 'kpi-multi').data
  write('k-multiprocess.json', { mainPid: d.mainPid, peerPid: d.peerPid, stateFile: d.stateFile, main1: d.main1, second1: d.second1, main2: d.main2, fileAfterSwitch: d.fileAfterSwitch, second2: d.second2 })
}
// k-error-shapes（kpi-extra，可选）
if (extraRun !== undefined) write('k-error-shapes.json', read(extraRun, 'kpi-extra', 'k-error-shapes.json'))
console.log('写好：' + out)
