// extract-evidence.mjs：从六次运行的结果目录里取出笔记引用的小证据，写到 evidence/。不带完整请求体与系统提示
// （请求体里有这台机器的用户名、临时目录与会话 id）。
//   node extract-evidence.mjs <证据输出目录> <kd-load 运行目录> <kd-identity …> <kd-switch …> <kd-pass …> <kd-cancel …> <kd-contract …> [更多运行目录…]
// 运行目录就是 run.mjs 打印的「运行目录：…」。六个之后再给的运行目录只进 runs.json（复跑的总表）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, basename } from 'node:path'

const [out, ...runs] = process.argv.slice(2)
if (out === undefined || runs.length < 6) { console.error('用法见文件头'); process.exit(1) }
const [loadRun, identityRun, switchRun, passRun, cancelRun, contractRun, ...extraRuns] = runs
mkdirSync(out, { recursive: true })
const read = (run, id, file) => JSON.parse(readFileSync(file === undefined ? join(run, 'results', `${id}.json`) : join(run, 'results', id, file), 'utf8'))
const write = (name, value) => writeFileSync(join(out, name), JSON.stringify(value, null, 2) + '\n')
const idOf = (run) => basename(run).replace(/-\d{8}-\d{6}-\d+$/, '')
const runInfo = (run) => {
  const id = idOf(run)
  const r = read(run, id)
  const summary = JSON.parse(readFileSync(join(run, 'summary.json'), 'utf8'))
  return { run: basename(run), command: summary.command, durationMs: summary.durationMs, verdict: r.verdict, reason: r.reason, checks: r.checks.map((c) => `${c.ok ? 'ok  ' : 'FAIL'} ${c.name}`), notes: r.notes, leftoverProcesses: summary.leftoverProcesses,
    // 沙箱里 ~/.dsh 是空 tmpfs，DSH 写不到主人的 ~/.dsh；这里列到的是同时在改本仓库的另一条工作流与本实验自己改的文件，只留个数与前几条
    ownerDshHomeChangedCount: summary.ownerDshHome.changed.length, ownerDshHomeChangedSample: summary.ownerDshHome.changed.slice(0, 6) }
}
write('runs.json', { main: [loadRun, identityRun, switchRun, passRun, cancelRun, contractRun].map(runInfo), reruns: extraRuns.map(runInfo) })

// d-load
write('d-load.json', read(loadRun, 'kd-load').data)

// d-identity / d-key-per-request / d-models / d-builtin-untouched
{
  const d = read(identityRun, 'kd-identity').data
  write('d-identity.json', {
    dshUserAgentSuffixEnv: d.envSuffix,
    builtinRequestHeadersVerbatim: d.builtin.headersVerbatim,
    forgeRequestHeadersVerbatim: d.forge.requests.map((r) => ({ n: r.n, key: r.key, headersVerbatim: r.headersVerbatim })),
    headerDiffsVsBuiltin: d.forge.headerDiffsVsBuiltin.map((x) => ({ diffs: x.diffs, sameOrder: x.sameOrder })),
    unexpectedHeaderDiffs: d.forge.unexpectedHeaderDiffs,
    firstForgeBodyVsBuiltinBody: d.forge.bodyDiffVsBuiltinFirst,
    probeSourceMentionsOfUserAgentOrIdentity: d.uaMentions,
    probeConfig: d.config,
  })
  write('d-key-per-request.json', { turns: d.forge.turns, calls: d.forge.calls, keysOnWire: d.forge.requests.map((r) => r.key), noKey: d.noKey })
  write('d-models.json', d.models)
  const u = d.untouched
  const pick = (x) => (x === null ? null : { adapterRegistered: x.adapterRegistered, providerName: x.providerName, inPicker: x.inPicker, pickerGroupName: x.pickerGroupName, pickerModels: x.pickerModels, configurable: x.configurable, listModels: x.listModels })
  write('d-builtin-untouched.json', {
    kimiCodingWithProbe: pick(u.withProbe), kimiCodingWithoutProbe: pick(u.withoutProbe), modelInfosEqual: JSON.stringify(u.withProbe?.modelInfos) === JSON.stringify(u.withoutProbe?.modelInfos),
    providersWithoutProbe: u.peerProviders, turnWithoutProbe: u.peerTurn?.endReason ?? null,
    headerDiff: u.headerDiff?.diffs ?? null, bodyDiffPaths: (u.bodyDiff ?? []).map((x) => x.path),
    bodyDiffNote: '两处都在 DSH 自己写进请求的会话说明里（不同进程的网页端口、取样时刻），完整值见运行目录的 d-builtin-untouched.json',
  })
}

// d-failure-surface / d-switch-before-output / d-no-switch / d-auto-off（本模块的重试策略）
{
  const d = read(switchRun, 'kd-switch').data
  const surface = {}
  const cases = {}
  for (const [k, c] of Object.entries(d.cases)) {
    const firstA = c.wrapperCalls?.[0]?.attempts?.[0] ?? null
    if (firstA !== null) {
      surface[k] = {
        thrown: firstA.thrown,
        received: firstA.received,
        observedByFetch: firstA.observed,
        decision: firstA.decision,
      }
    }
    cases[k] = {
      route: c.route, autoSwitch: c.autoSwitch, turnEnd: c.turnEnd,
      upstream: c.upstream.map((u) => `${u.key}:${u.outcome}${u.gapMs === null ? '' : `(+${u.gapMs}ms)`}`),
      wrapperCalls: c.wrapperCalls?.map((w) => w.attempts.map((a) => ({ key: a.key, decision: a.decision?.kind ?? null, switch: a.switch, mark: a.mark?.what ?? null, outcome: a.outcome, yielded: a.yielded }))) ?? null,
      currentAfter: c.currentAfter,
      dsh: { agentRequests: c.dsh.agentRequests, llmRetry: c.dsh.llmRetry, requestErrors: c.dsh.requestErrors.map((e) => e.failure), requestHeaders: c.dsh.requestHeaders, assistantMessages: c.dsh.assistantMessages },
      persisted: c.persisted.error ?? { llmRetry: c.persisted.llmRetry, requestHeaders: c.persisted.requestHeaders, assistantMessages: c.persisted.assistantMessages, assistantAttempts: c.persisted.assistantAttempts },
    }
  }
  write('d-failure-surface.json', { retryPolicy: d.config.retryPolicy, firstAttemptOnKeyA: surface })
  write('d-switch-cases.json', { config: d.config, cases, poolFileMarksCount: d.poolFile.marks.length, poolFileSwitches: d.poolFile.switches })
}

// d-pass-through / d-after-output / d-auto-off（0 次重试）
{
  const d = read(passRun, 'kd-pass').data
  const diff = read(passRun, 'kd-pass', 'pass-diff.json')
  write('d-pass-through.json', {
    turnEnds: d.pass.turnEnds,
    eventTypes: d.pass.eventTypes.builtin,
    eventTypesEqual: JSON.stringify(d.pass.eventTypes.builtin) === JSON.stringify(d.pass.eventTypes.forge),
    eventDiffAfterPlaceholders: diff.eventDiff,
    routeNameDiff: diff.routeNameDiff.map((x) => ({ path: x.path, builtin: x.a, forge: x.b })),
    requestBodyDiffs: diff.bodyDiffs,
    requestHeaderDiffs: diff.headerDiffs,
    thirdRequestHistory: d.pass.thirdRequestHistory,
    forgeReplayStates: d.pass.replayStates,
    forgeCalls: d.pass.forgeCalls,
  })
  write('d-replay-key-change.json', { R1: d.replay['R1-default'], R2: d.replay['R2-key-binding'], turn2HistoryR1vsR2: d.replay.r1VsR2Turn2 })
  write('d-after-output.json', d.after)
  write('d-auto-off-zero-retry.json', d.autoOff)
}

// d-cancel
write('d-cancel.json', read(cancelRun, 'kd-cancel').data.cases)

// d-contract
write('d-contract.json', read(contractRun, 'kd-contract').data)
console.log('写好：' + out)
