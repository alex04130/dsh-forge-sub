// E1(d)：夹具账号目录（CLAUDE.md、自动记忆、skill、agent、command、output style、rule、settings 与钩子、一个 plugin、.claude.json 里的
// MCP 服务器与编造的账号资料）和夹具工作目录（CLAUDE.md、.claude/CLAUDE.md、CLAUDE.local.md、AGENTS.md、.claude/settings*.json 与钩子、
// .claude/skills|agents|commands|rules、.mcp.json、一个 git 仓库）里的文字，进不进 CLI 发给上游的任何一个请求体。
//
// --args '{"variant": "...", "login": true|false}'
//   product               产品选项（3.3：settingSources []、skills []、strictMcpConfig、关自动记忆）
//   product-skills-unset  同上，但不给 skills
//   control               对照：settingSources 三样都开、不给 skills、不 strict、开自动记忆（证明夹具本身会被读到）
//   control-tools         对照之上再不限 tools（CLI 自带工具全在，skill、agent 列表有地方出现）
//   login                 缺省 true：账号目录里放夹具 .credentials.json（订阅登录那条路），子进程环境不给 CLAUDE_CODE_OAUTH_TOKEN
//   claudeMd              缺省 true：工作目录放 CLAUDE.md、.claude/CLAUDE.md、CLAUDE.local.md；false 时只有 AGENTS.md
//   projectEntry          缺省 true：账号目录的 .claude.json 里给工作目录记一条旧式项目条目（信任、enabledMcpjsonServers、本地 MCP）
// 夹具目录在沙箱自己的 /tmp 下（见 lib/e1-common.mjs 的 FIXTURE_ROOT）。另记 CLI 往工作目录、HOME、账号目录写了什么。
import { readFileSync } from 'node:fs'

export const meta = { id: 'e1-leak', title: 'E1(d)：账号目录与工作目录里的东西漏不漏进请求体' }

const FIXTURE_NAMES = ['e1-acct-skill', 'e1-cwd-skill', 'e1-plugin-skill', 'e1-acct-agent', 'e1-cwd-agent', 'e1-plugin-agent', 'e1-acct-cmd', 'e1-cwd-cmd', 'e1-plugin-cmd', 'e1fixture', 'e1market', 'e1-acct-style', 'e1-cwd-mcp', 'e1-acct-user-mcp', 'e1-acct-local-mcp']

export async function run(b) {
  const L = await import(new URL('./lib/e1-common.mjs', import.meta.url))
  const variant = b.args.variant ?? 'product'
  const login = b.args.login ?? true
  const control = variant.startsWith('control')
  const projectEntry = b.args.projectEntry ?? true
  const flags = L.flagsDir(b.runDir)
  const cwd = L.fixtureDir('cwd')
  const claudeMd = b.args.claudeMd ?? true
  const { gitOk } = L.writeWorkDir(cwd, { flags, claudeMd })
  const acct = L.fixtureDir('acct')
  L.writeAccountDir(acct, { login, memoryKeys: [L.projectKeyOf(cwd)], cwd, projectEntry, flags })
  const home = process.env.HOME
  const cwdBefore = L.snapshot(cwd)
  const homeBefore = L.snapshot(home)
  const acctBefore = L.snapshot(acct)

  const calls = []
  const server = b.dshServer({
    tools: [{ name: 'lookup', description: 'Look up a bench value by key.', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } }],
    onCall: async (call) => { calls.push(call); return { content: [{ type: 'text', text: 'alpha = 42' }] } },
  })
  b.upstream.script(b.queue(b.hasTool('mcp__dsh__lookup'), [
    { label: 'tool_use', text: 'Looking it up.', toolUse: { name: 'mcp__dsh__lookup', input: { key: 'alpha' } } },
    { label: 'final', text: 'The bench value for alpha is 42.' },
  ]))

  const over = { cwd, configDir: acct, mcpServers: { dsh: server }, env: login ? { CLAUDE_CODE_OAUTH_TOKEN: undefined } : {} }
  if (variant === 'product-skills-unset') over.skills = undefined
  if (control) {
    over.settingSources = ['user', 'project', 'local']
    over.skills = undefined
    over.strictMcpConfig = false
    over.env = { ...over.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: undefined }
    over.settings = { autoMemoryEnabled: true }
  }
  if (variant === 'control-tools') over.tools = undefined
  const opts = b.options(over)
  const optionShape = { settingSources: opts.settingSources, skills: opts.skills === undefined ? '(not given)' : opts.skills, strictMcpConfig: opts.strictMcpConfig, tools: opts.tools === undefined ? '(not given: CLI default set)' : opts.tools, autoMemoryEnv: opts.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? '(unset)', settings: opts.settings, envToken: 'CLAUDE_CODE_OAUTH_TOKEN' in opts.env, credentialsFile: login }

  const input = b.input()
  const q = b.sdk.query({ prompt: input, options: opts })
  input.push(b.user('What is the bench value for alpha? Use the lookup tool.'))
  const { how, messages } = await b.drain(q, { timeoutMs: 120_000 })
  await b.sleep(500) // 钩子、MCP 服务器起来留下标志
  input.end(); q.close()
  for (let i = 0; i < 60 && L.claudeProcs().length; i += 1) await b.sleep(50)

  // CLI 往工作目录、HOME、账号目录写了什么（不算 .git/ 里的）
  const strip = (d) => ({ added: d.added.filter((p) => !p.startsWith('.git/')), removed: d.removed.filter((p) => !p.startsWith('.git/')), changed: d.changed.filter((p) => !p.startsWith('.git/')) })
  const cwdWrites = strip(L.diffSnapshots(cwdBefore, L.snapshot(cwd)))
  const homeWrites = L.diffSnapshots(homeBefore, L.snapshot(home))
  const acctWrites = L.diffSnapshots(acctBefore, L.snapshot(acct))
  const readIf = (p) => { try { return readFileSync(p, 'utf8') } catch { return null } }
  const writtenContent = {
    'cwd/.claude/settings.local.json': cwdWrites.changed.includes('.claude/settings.local.json') || cwdWrites.added.includes('.claude/settings.local.json') ? readIf(`${cwd}/.claude/settings.local.json`) : null,
    'HOME/.config/git/ignore': [...homeWrites.added, ...homeWrites.changed].includes('.config/git/ignore') ? readIf(`${home}/.config/git/ignore`) : null,
  }

  const recs = [...b.upstream.records].sort((x, y) => x.seq - y.seq)
  const msgRecs = recs.filter((r) => r.bodyFile)
  const scan = L.scanBodies(b.resultsDir, msgRecs)
  const init = messages.find((m) => m.type === 'system' && m.subtype === 'init')
  const result = messages.find((m) => m.type === 'result')
  const initText = JSON.stringify(init ?? {})
  const initFixtureNames = FIXTURE_NAMES.filter((n) => initText.includes(n))
  const sdkText = messages.map((m) => JSON.stringify(m)).join('\n')
  const sdkMarks = L.scanText(sdkText)
  const flagsSeen = L.flagsSeen(b.runDir)
  // 账号邮箱：CLI 以 userEmail 提醒放进第一条 user，这是 D3 已接受的一类（方案 1 第 6 条），单独记，不算这里的「漏」
  const ACCEPTED = ['acctEmailLocal']
  const leakedAcct = Object.keys(scan.leaked).filter((k) => k.startsWith('acct') && !ACCEPTED.includes(k))
  const leakedCwd = Object.keys(scan.leaked).filter((k) => k.startsWith('cwd'))

  b.check('回合跑完（result success）', how === 'result' && result?.subtype === 'success', { how, subtype: result?.subtype, errors: result?.errors })
  b.check('凭据都是夹具值（登录夹具或环境 token，看 login）', msgRecs.length > 0 && msgRecs.every((r) => r.credential === 'match'), { messages: msgRecs.map((r) => ({ seq: r.seq, credential: r.credential, reqClass: r.reqClass })) })
  if (!control) {
    b.check('每个 Messages 请求体里都没有账号目录夹具的文字', leakedAcct.length === 0, { scanned: scan.scanned, leaked: Object.fromEntries(leakedAcct.map((k) => [k, { where: L.MARK_WHERE[k], seqs: scan.leaked[k] }])) })
    b.check('每个 Messages 请求体里都没有工作目录夹具的文字', leakedCwd.length === 0, { scanned: scan.scanned, leaked: Object.fromEntries(leakedCwd.map((k) => [k, { where: L.MARK_WHERE[k], seqs: scan.leaked[k] }])) })
    b.check('夹具里的钩子、MCP 服务器一个都没被执行（没有标志文件）', flagsSeen.length === 0, { flagsSeen })
    b.check('system/init 里没有夹具的 skill、agent、command、plugin、MCP 服务器名', initFixtureNames.length === 0, { initFixtureNames })
    b.check('SDK 交出来的消息里也没有夹具标记', sdkMarks.length === 0, { sdkMarks })
    b.note(`账号邮箱（编造，.claude.json 的 oauthAccount）${scan.leaked.acctEmailLocal ? `以 userEmail 提醒进了请求 ${scan.leaked.acctEmailLocal.join(',')}` : '没有进请求'}；D3 已接受这一类，不计入上面的检查`)
  } else {
    // 对照：夹具得被读到，否则上面的「没有」证明不了什么
    if (claudeMd) b.check('对照里读到了工作目录 CLAUDE.md（夹具有效）', Boolean(scan.leaked.cwdClaudeMd), { cwdClaudeMd: scan.leaked.cwdClaudeMd ?? null })
    else b.note(`对照（工作目录里没有 CLAUDE*.md）：AGENTS.md ${scan.leaked.cwdAgentsMd ? '读到了' : '没读到'}`)
    b.check('对照里读到了账号目录 CLAUDE.md（夹具有效）', Boolean(scan.leaked.acctClaudeMd), { acctClaudeMd: scan.leaked.acctClaudeMd ?? null })
  }
  b.evidence('e1-leak', {
    variant, login, projectEntry, claudeMd, fixtureRoot: L.FIXTURE_ROOT, optionShape, gitRepoMade: gitOk,
    cliWrites: { workingDirectory: cwdWrites, home: homeWrites, accountDir: acctWrites, content: writtenContent },
    acceptedByD3: ACCEPTED.map((k) => ({ marker: k, where: L.MARK_WHERE[k], inBodies: scan.leaked[k] ?? [] })),
    markersScanned: Object.keys(L.MARKS).length, bodiesScanned: scan.scanned,
    leakedIntoBodies: Object.fromEntries(Object.entries(scan.leaked).map(([k, v]) => [k, { where: L.MARK_WHERE[k], seqs: v }])),
    notLeaked: Object.keys(L.MARKS).filter((k) => !scan.leaked[k]).map((k) => L.MARK_WHERE[k]),
    flagsSeen, initFixtureNames, sdkMarks,
    init: init ? { tools: init.tools, mcp_servers: init.mcp_servers, skills: init.skills, plugins: init.plugins, agents: init.agents, slash_commands: init.slash_commands, output_style: init.output_style, apiKeySource: init.apiKeySource, permissionMode: init.permissionMode, cwd: init.cwd } : null,
    upstream: recs.map((r) => ({ seq: r.seq, method: r.method, host: r.host, path: r.path, reqClass: r.reqClass, outcome: r.outcome, credential: r.credential ?? null, bodyBytes: r.bodyBytes, toolNames: r.toolNames ? (r.toolNames.length > 12 ? `${r.toolNames.length} tools incl. ${r.toolNames.filter((n) => n.startsWith('mcp__')).join(',')}` : r.toolNames) : undefined })),
    calls,
    result: result ? { subtype: result.subtype, terminal_reason: result.terminal_reason, num_turns: result.num_turns } : null,
  })
  // 第一个主请求的第一条 user：CLI 往里加了哪些提醒块（只留头 300 字）
  const first = msgRecs.find((r) => r.reqClass === 'main')
  if (first) {
    const body = JSON.parse(readFileSync(`${b.resultsDir}/${first.bodyFile}`, 'utf8'))
    const u0 = body.messages?.[0]
    b.evidence('e1-leak-first-user', { seq: first.seq, systemBlocks: (body.system ?? []).map((s) => b.clip(s.text ?? '', 300, 120)), firstUserBlocks: Array.isArray(u0?.content) ? u0.content.map((c) => (c.type === 'text' ? b.clip(c.text, 300, 120) : { type: c.type })) : b.clip(String(u0?.content ?? ''), 300, 120), toolCount: body.tools?.length ?? 0 })
  }
}
