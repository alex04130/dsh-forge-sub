// E2（N6、P-C1(b)，定 G33）：C-resume 的首个请求里有没有 DSH 的工具。种子（G17 乙）以一个工具结果结尾，
// CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1、不推 prompt；续跑那次采样里模型（假上游）必须再调一次 mcp__dsh__lookup。
// 每次一个新的 claude 进程；同一组共用一个夹具账号目录（像产品里的账号目录，先用一次全新会话把它「用过」）。模型由 --model 给。
//
// 组（--args '{"groups":[...], "n":20, "parallel":8, "rounds":3}'）：
//   unset              白名单里不设 MCP_CONNECTION_NONBLOCKING（方案的第一组）
//   zero               MCP_CONNECTION_NONBLOCKING=0（方案的第二组）
//   unset-notoolsearch 不设 NONBLOCKING，另设 ENABLE_TOOL_SEARCH=false（E2 别处看到的去掉占位工具的开关；加上它 C-resume 还成不成）
//   nomanifest         对照：宿主进程设 CLAUDE_AGENT_SDK_DISABLE_MCP_MANIFESTS=1（SDK 不在 initialize 里预送工具表），不设 NONBLOCKING
//   nomanifest-zero    对照：同上，再加 MCP_CONNECTION_NONBLOCKING=0
//   nomanifest-fresh   对照的对照：不预送清单的全新会话（推一条 prompt、不 resume），首个请求带不带工具（看工具是不是根本不来）
//   unset-x8           加压：不设 NONBLOCKING，一次并发起 parallel 个 C-resume，跑 rounds 轮（产品每进程软上限 8）
//   frame              旁听：unset 与 nomanifest 各起一次，经官方的 spawnClaudeCodeProcess 抄下写进 CLI stdin 的 initialize 帧，
//                      看里面有没有 sdkMcpServerManifests（只记键名与工具名）。不计数
// 首个请求缺 DSH 工具时假上游答一句文字 NO-TOOLS-IN-REQUEST，并记下。
export const meta = { id: 'e2-cresume20', title: 'E2：C-resume 的首个请求带不带 DSH 工具，两组各 20 次（加对照、并发加压与 initialize 帧）' }

const PROJECT = 'forge-bridge-e2bench'
const TOOL = 'mcp__dsh__lookup'
const DEFAULT_GROUPS = ['unset', 'zero', 'unset-notoolsearch', 'nomanifest', 'nomanifest-zero', 'nomanifest-fresh', 'unset-x8', 'frame']

export async function run(b) {
  const E = await import(new URL('./lib/e2-common.mjs', import.meta.url))
  const { randomUUID } = await import('node:crypto')
  const version = E.claudeCodeVersion()
  const groups = Array.isArray(b.args.groups) ? b.args.groups : DEFAULT_GROUPS
  const N = Number(b.args.n ?? 20)
  const tool = { name: 'lookup', description: 'Look up a bench value by key.', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } }

  // 假上游：无状态，按请求内容答（并发时也对）。按 metadata.user_id 里的 session_id 记下每个会话的主请求。
  const seen = new Map() // sid -> [{ t, hasTool, kind, toolNames, deferred }]
  const sidOf = (body) => { try { return JSON.parse(body?.metadata?.user_id ?? '{}').session_id ?? null } catch { return null } }
  b.upstream.script((req) => {
    if (req.reqClass !== 'main') return { text: 'ok', label: `other:${req.reqClass ?? 'none'}` }
    const body = req.body
    const sid = sidOf(body)
    const t = E.toolsOf(body)
    const hasTool = t.names.includes(TOOL) && !t.dshDeferred.includes(TOOL)
    const last = body?.messages?.at(-1)
    const answeredBench = Array.isArray(last?.content) && last.content.some((c) => c.type === 'tool_result' && String(c.tool_use_id).startsWith('toolu_bench_'))
    const kind = answeredBench ? 'final' : hasTool ? 'tool_use' : 'no-tools'
    const list = seen.get(sid) ?? []
    list.push({ t: b.now(), hasTool, kind, toolNames: t.names, deferred: t.deferLoading })
    seen.set(sid, list)
    if (kind === 'final') return { text: 'BETA-202 it is.', label: 'final' }
    if (kind === 'tool_use') return { toolUse: { name: TOOL, input: { key: 'beta' } }, label: 'tool_use' }
    return { text: 'NO-TOOLS-IN-REQUEST', label: 'no-tools' }
  })

  const seedRows = (f) => {
    const u = f.user("Look up 'otter', then 'beta', with the lookup tool, then reply with the beta value.")
    const a = f.assistant([{ type: 'tool_use', id: 'toolu_seed_otter_0001', name: TOOL, input: { key: 'otter' } }], { stop: 'tool_use' })
    return [u, a, f.result('toolu_seed_otter_0001', 'OTTER-7731', a.uuid)]
  }

  /** 一次 C-resume（fresh: 不 resume，推一条 prompt）。 */
  async function oneRun({ configDir, cwd, env, hostNoManifest, fresh = false, spawner = null }) {
    const sessionId = randomUUID()
    if (!fresh) E.writeSeed(configDir, PROJECT, sessionId, seedRows(E.rowFactory(sessionId, cwd, version)))
    const calls = []
    const server = b.dshServer({ tools: [tool], onCall: async (c) => { calls.push({ t: b.now(), toolUseId: c.toolUseId, key: c.args?.key }); return { content: [{ type: 'text', text: 'BETA-202' }] } } })
    const input = b.input()
    let initAt = null
    let initMsg = null
    let irAt = null
    if (hostNoManifest) process.env.CLAUDE_AGENT_SDK_DISABLE_MCP_MANIFESTS = '1'
    const t0 = b.now()
    let q
    try {
      q = b.sdk.query({ prompt: input, options: b.options({ cwd, configDir, ...(fresh ? {} : { resume: sessionId }), mcpServers: { dsh: server }, ...(spawner ? { spawnClaudeCodeProcess: spawner } : {}), env: { CLAUDE_CODE_PROJECT_DIR_NAME: PROJECT, ...(fresh ? {} : { CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1' }), ...env } }) })
    } finally { if (hostNoManifest) delete process.env.CLAUDE_AGENT_SDK_DISABLE_MCP_MANIFESTS }
    const irP = q.initializationResult().then((ir) => { irAt = b.now(); return ir }, () => null)
    if (fresh) input.push(b.user("Look up 'beta' with the lookup tool, then reply with the value."))
    const { how, messages } = await b.drain(q, { timeoutMs: 30_000, onMessage: (m) => { if (m.type === 'system' && m.subtype === 'init' && initAt === null) { initAt = b.now(); initMsg = m } } })
    const ir = await E.withTimeout(irP, 3000).catch(() => null)
    const result = messages.find((m) => m.type === 'result')
    // fresh 会话的 session_id 由 CLI 起：从 system/init 里取
    const sid = fresh ? (initMsg?.session_id ?? null) : sessionId
    return {
      sessionId: sid, t0, how, q, input,
      initAt: initAt === null ? null : initAt - t0,
      irAt: irAt === null ? null : irAt - t0,
      initMcp: initMsg?.mcp_servers ?? null,
      initHasTool: initMsg?.tools?.includes(TOOL) ?? null,
      parked: ir?.sdk_mcp_manifests_parked ?? null,
      calls: calls.map((c) => ({ t: c.t - t0, key: c.key })),
      result: result ? { subtype: result.subtype, result: result.result, num_turns: result.num_turns, terminal_reason: result.terminal_reason } : null,
    }
  }

  const summarizeRun = (r) => {
    const reqs = seen.get(r.sessionId) ?? []
    const first = reqs[0] ?? null
    return {
      firstRequestAt: first ? first.t - r.t0 : null,
      firstRequestHasTool: first ? first.hasTool : null,
      firstRequestTools: first ? first.toolNames : null,
      firstRequestDeferred: first ? first.deferred : null,
      mainRequests: reqs.map((x) => x.kind),
      initAt: r.initAt, irAt: r.irAt, initMcp: r.initMcp, initHasTool: r.initHasTool, parked: r.parked,
      mcpCalls: r.calls, how: r.how, result: r.result,
    }
  }

  /** 一组用一个「用过」的夹具账号目录：先跑一次全新会话，不计数。 */
  async function warmDir(env) {
    const configDir = b.newConfigDir()
    const cwd = b.newCwd()
    const input = b.input()
    const q = b.sdk.query({ prompt: input, options: b.options({ cwd, configDir, env: { CLAUDE_CODE_PROJECT_DIR_NAME: PROJECT, ...env } }) })
    input.push(b.user('warm-up: say ok'))
    await b.drain(q, { timeoutMs: 30_000 })
    await E.closeAndWait(q, input)
    return { configDir, cwd }
  }

  const out = { version, model: b.config.model, way: b.config.way, N, groups: {} }
  for (const g of groups) {
    if (g === 'frame') {
      const frames = {}
      for (const [label, hostNoManifest] of [['unset', false], ['nomanifest', true]]) {
        const { configDir, cwd } = await warmDir({})
        const seen2 = []
        const r = await oneRun({ configDir, cwd, env: {}, hostNoManifest, spawner: E.teeSpawner((f) => seen2.push(f)) })
        await E.closeAndWait(r.q, r.input)
        const init = seen2.find((f) => f.type === 'control_request' && f.request?.subtype === 'initialize')
        const req = init?.request ?? null
        const man = req?.sdkMcpServerManifests ?? null
        frames[label] = {
          initializeFrameSeen: Boolean(init),
          requestKeys: req ? Object.keys(req).sort() : null,
          sdkMcpServers: req?.sdkMcpServers ?? null,
          sdkMcpServerManifests: man ? Object.fromEntries(Object.entries(man).map(([k, v]) => [k, { keys: Object.keys(v ?? {}).sort(), protocolVersion: v?.initializeResult?.protocolVersion ?? null, serverInfo: v?.initializeResult?.serverInfo ?? null, toolNames: Array.isArray(v?.toolsListResult?.tools) ? v.toolsListResult.tools.map((t) => t.name) : null, toolMetaKeys: Array.isArray(v?.toolsListResult?.tools) ? [...new Set(v.toolsListResult.tools.flatMap((t) => Object.keys(t._meta ?? {})))] : null }])) : null,
          parkedInAnswer: r.parked,
          firstFramesTypes: seen2.slice(0, 6).map((f) => `${f.type}${f.request?.subtype ? `/${f.request.subtype}` : ''}`),
          run: summarizeRun(r),
        }
      }
      out.groups.frame = frames
      continue
    }
    const parallel = g === 'unset-x8'
    const fresh = g === 'nomanifest-fresh'
    const env = { ...(g.endsWith('zero') ? { MCP_CONNECTION_NONBLOCKING: '0' } : {}), ...(g === 'unset-notoolsearch' ? { ENABLE_TOOL_SEARCH: 'false' } : {}) }
    const hostNoManifest = g.startsWith('nomanifest')
    const n = fresh ? Math.min(N, 5) : N
    const { configDir, cwd } = await warmDir(env)
    const runs = []
    if (!parallel) {
      for (let i = 0; i < n; i += 1) {
        const r = await oneRun({ configDir, cwd, env, hostNoManifest, fresh })
        const closed = await E.closeAndWait(r.q, r.input)
        runs.push({ i, ...summarizeRun(r), closeToGoneMs: closed.closeToGoneMs, stillAlive: closed.stillAlive.length })
      }
    } else {
      const P = Number(b.args.parallel ?? 8)
      const R = Number(b.args.rounds ?? 3)
      for (let round = 0; round < R; round += 1) {
        const rs = await Promise.all(Array.from({ length: P }, () => oneRun({ configDir, cwd, env, hostNoManifest })))
        for (const r of rs) { try { r.input.end(); r.q.close() } catch {} }
        let alive = E.claudeProcs()
        for (let k = 0; k < 100 && alive.length; k += 1) { await b.sleep(50); alive = E.claudeProcs() }
        rs.forEach((r, j) => runs.push({ i: round * P + j, round, ...summarizeRun(r), stillAliveAfterRound: alive.length }))
      }
    }
    const withTool = runs.filter((r) => r.firstRequestHasTool === true).length
    const noReq = runs.filter((r) => r.firstRequestHasTool === null).length
    const ms = runs.map((r) => r.firstRequestAt).filter((x) => x !== null).sort((x, y) => x - y)
    const gap = runs.filter((r) => r.irAt !== null && r.firstRequestAt !== null).map((r) => r.firstRequestAt - r.irAt).sort((x, y) => x - y)
    out.groups[g] = {
      env, hostNoManifest, fresh, runs: runs.length, firstRequestWithTool: withTool, firstRequestWithoutTool: runs.length - withTool - noReq, noRequestAtAll: noReq,
      toolCalledInResumedSampling: runs.filter((r) => r.mcpCalls.some((c) => c.key === 'beta')).length,
      answeredFinal: runs.filter((r) => r.result?.result === 'BETA-202 it is.').length,
      parked: [...new Set(runs.map((r) => JSON.stringify(r.parked)))],
      initHasTool: [...new Set(runs.map((r) => String(r.initHasTool)))],
      firstRequestDeferred: [...new Set(runs.map((r) => JSON.stringify(r.firstRequestDeferred)))],
      initBeforeFirstRequest: runs.filter((r) => r.initAt !== null && r.firstRequestAt !== null && r.initAt <= r.firstRequestAt).length,
      initializeAnswerBeforeFirstRequest: runs.filter((r) => r.irAt !== null && r.firstRequestAt !== null && r.irAt <= r.firstRequestAt).length,
      firstRequestMs: ms.length ? { min: ms[0], median: ms[Math.floor(ms.length / 2)], max: ms.at(-1) } : null,
      initializeAnswerToFirstRequestMs: gap.length ? { min: gap[0], median: gap[Math.floor(gap.length / 2)], max: gap.at(-1) } : null,
      detail: runs,
    }
  }
  b.evidence('e2-cresume20', out)
  for (const [g, s] of Object.entries(out.groups)) {
    if (g === 'frame') {
      b.check('frame：unset 的 initialize 帧里带 sdkMcpServerManifests（dsh 一项），回答里 dsh 是 parked', Boolean(s.unset?.sdkMcpServerManifests?.dsh) && s.unset?.parkedInAnswer?.dsh === 'parked', { unset: { keys: s.unset?.requestKeys, manifests: s.unset?.sdkMcpServerManifests, parked: s.unset?.parkedInAnswer } })
      b.check('frame：nomanifest 的 initialize 帧里没有 sdkMcpServerManifests', s.nomanifest?.initializeFrameSeen && !s.nomanifest?.sdkMcpServerManifests, { nomanifest: { keys: s.nomanifest?.requestKeys, parked: s.nomanifest?.parkedInAnswer } })
      continue
    }
    const want = g.startsWith('nomanifest') && g !== 'nomanifest-fresh' ? null : s.runs // 对照组只记，不判
    const ok = s.firstRequestWithTool === s.runs && s.toolCalledInResumedSampling === s.runs && s.answeredFinal === s.runs
    const details = { firstRequestWithTool: s.firstRequestWithTool, withoutTool: s.firstRequestWithoutTool, noRequest: s.noRequestAtAll, called: s.toolCalledInResumedSampling, final: s.answeredFinal, parked: s.parked, initHasTool: s.initHasTool, deferred: s.firstRequestDeferred, firstRequestMs: s.firstRequestMs, initializeAnswerToFirstRequestMs: s.initializeAnswerToFirstRequestMs }
    if (want === null) b.note(`${g}（对照）：${s.runs} 次里首个请求带 ${TOOL} 的 ${s.firstRequestWithTool} 次，不带的 ${s.firstRequestWithoutTool} 次；parked ${s.parked.join(' ')}；system/init 的 tools 里有它：${s.initHasTool.join('/')}`)
    else b.check(`${g}：${s.runs} 次${s.fresh ? '全新会话' : ' C-resume'}的首个请求都带 ${TOOL}（没被 defer），${s.fresh ? '' : '续跑采样里的'}调用都到达、都答完`, ok, details)
  }
}
