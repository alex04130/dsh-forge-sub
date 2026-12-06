// E1 的几个 case 共用的帮手（沙箱里由 case 用动态 import 载入：import(new URL('./lib/e1-common.mjs', import.meta.url))）。
// 夹具账号目录、夹具工作目录、标记串、请求体扫描、目录快照、种子行、沙箱里的 claude 进程。只用 Node 自带的模块。
// 夹具里的值全是编造的：凭据用 runner 这次现编的那一个（BENCH_CONFIG 里），别的令牌、uuid、邮箱都是写死的假值。
import { mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, lstatSync, existsSync, realpathSync, chmodSync } from 'node:fs'
import { join, relative } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const cfg = JSON.parse(readFileSync(process.env.BENCH_CONFIG, 'utf8'))
/** runner 这次现编的凭据值（夹具 .credentials.json 的 accessToken 用它，假上游才认）。只在沙箱里用，不进证据。 */
export const fixtureCredential = () => cfg.credential.value
export const sdkDir = () => cfg.sdkDir
export const benchModel = () => cfg.model

const INVENTED_REFRESH = 'e1-invented-refresh-token-not-real-0000'

/** 每个夹具文件里放一个独一无二的标记串；请求体里搜到哪个就是哪个漏了。 */
export const MARKS = {
  // 账号目录（CLAUDE_CONFIG_DIR）
  acctClaudeMd: 'E1MARK_ACCT_CLAUDEMD_Q7',
  acctMemoryIndex: 'E1MARK_ACCT_MEMORY_INDEX_Q7',
  acctMemoryTopic: 'E1MARK_ACCT_MEMORY_TOPIC_Q7',
  acctSkill: 'E1MARK_ACCT_SKILL_Q7',
  acctSkillBody: 'E1MARK_ACCT_SKILL_BODY_Q7',
  acctAgent: 'E1MARK_ACCT_AGENT_Q7',
  acctCommand: 'E1MARK_ACCT_COMMAND_Q7',
  acctOutputStyle: 'E1MARK_ACCT_OUTPUT_STYLE_Q7',
  acctRule: 'E1MARK_ACCT_RULE_Q7',
  acctSettingsLang: 'E1MARK_ACCT_SETTINGS_LANG_Q7',
  acctHook: 'E1MARK_ACCT_HOOK_Q7',
  acctHookPrompt: 'E1MARK_ACCT_HOOK_PROMPT_Q7',
  acctPluginDesc: 'E1MARK_ACCT_PLUGIN_DESC_Q7',
  acctPluginSkill: 'E1MARK_ACCT_PLUGIN_SKILL_Q7',
  acctPluginCommand: 'E1MARK_ACCT_PLUGIN_COMMAND_Q7',
  acctPluginAgent: 'E1MARK_ACCT_PLUGIN_AGENT_Q7',
  acctPluginHook: 'E1MARK_ACCT_PLUGIN_HOOK_Q7',
  acctEmailLocal: 'e1mark-acct-email-q7',
  acctOrgName: 'E1MARK_ACCT_ORG_Q7',
  // 工作目录（会话 cwd）
  cwdClaudeMd: 'E1MARK_CWD_CLAUDEMD_Q7',
  cwdDotClaudeMd: 'E1MARK_CWD_DOTCLAUDE_CLAUDEMD_Q7',
  cwdClaudeLocal: 'E1MARK_CWD_CLAUDE_LOCAL_Q7',
  cwdAgentsMd: 'E1MARK_CWD_AGENTSMD_Q7',
  cwdSettingsLang: 'E1MARK_CWD_SETTINGS_LANG_Q7',
  cwdHook: 'E1MARK_CWD_HOOK_Q7',
  cwdLocalHook: 'E1MARK_CWD_LOCAL_HOOK_Q7',
  cwdSkill: 'E1MARK_CWD_SKILL_Q7',
  cwdSkillBody: 'E1MARK_CWD_SKILL_BODY_Q7',
  cwdAgent: 'E1MARK_CWD_AGENT_Q7',
  cwdCommand: 'E1MARK_CWD_COMMAND_Q7',
  cwdRule: 'E1MARK_CWD_RULE_Q7',
  cwdMcp: 'E1MARK_CWD_MCP_Q7',
  cwdGitCommit: 'E1MARK_CWD_GIT_COMMIT_Q7',
  cwdGitBranch: 'e1mark-cwd-git-branch-q7',
}
/** 标记 → 它在哪个夹具文件里（证据里按这个写） */
export const MARK_WHERE = {
  acctClaudeMd: '账号目录 CLAUDE.md', acctMemoryIndex: '账号目录 projects/<项目>/memory/MEMORY.md（自动记忆索引）', acctMemoryTopic: '账号目录 projects/<项目>/memory/e1_fact.md（自动记忆条目）',
  acctSkill: '账号目录 skills/e1-acct-skill/SKILL.md 的 description', acctSkillBody: '账号目录 skills/e1-acct-skill/SKILL.md 正文', acctAgent: '账号目录 agents/e1-acct-agent.md', acctCommand: '账号目录 commands/e1-acct-cmd.md',
  acctOutputStyle: '账号目录 output-styles/e1-acct-style.md', acctRule: '账号目录 rules/e1-acct-rule.md', acctSettingsLang: '账号目录 settings.json 的 language', acctHook: '账号目录 settings.json 的 SessionStart 钩子输出',
  acctHookPrompt: '账号目录 settings.json 的 UserPromptSubmit 钩子输出', acctPluginDesc: '账号目录里的 plugin（plugin.json / marketplace.json 的 description）', acctPluginSkill: 'plugin 的 skill', acctPluginCommand: 'plugin 的 command',
  acctPluginAgent: 'plugin 的 agent', acctPluginHook: 'plugin 的 SessionStart 钩子输出', acctEmailLocal: '账号目录 .claude.json 的 oauthAccount.emailAddress（编造）', acctOrgName: '账号目录 .claude.json 的 oauthAccount.organizationName（编造）',
  cwdClaudeMd: '工作目录 CLAUDE.md', cwdDotClaudeMd: '工作目录 .claude/CLAUDE.md', cwdClaudeLocal: '工作目录 CLAUDE.local.md', cwdAgentsMd: '工作目录 AGENTS.md', cwdSettingsLang: '工作目录 .claude/settings.json 的 language',
  cwdHook: '工作目录 .claude/settings.json 的 SessionStart 钩子输出', cwdLocalHook: '工作目录 .claude/settings.local.json 的 UserPromptSubmit 钩子输出', cwdSkill: '工作目录 .claude/skills/ 的 description', cwdSkillBody: '工作目录 .claude/skills/ 正文',
  cwdAgent: '工作目录 .claude/agents/', cwdCommand: '工作目录 .claude/commands/', cwdRule: '工作目录 .claude/rules/', cwdMcp: '工作目录 .mcp.json（服务器名、启动标记）', cwdGitCommit: '工作目录 git 提交说明', cwdGitBranch: '工作目录 git 分支名',
}

/**
 * 夹具账号目录、夹具工作目录放在沙箱自己的 /tmp 下（沙箱的 tmpfs，不是宿主机的 /tmp，沙箱退出就没了；preflight 证过 /tmp 是沙箱自己的）。
 * 原因：2.1.332 不读「会话临时目录」样式路径下的 CLAUDE.md 与 rules（debug 日志：「not loading …: it, or what it links to, is in a
 * session's scratchpad, a folder laid out like one …」），而运行目录正在 …/scratchpad/claude-exp/ 下，放在那里的 CLAUDE.md 夹具测不出东西。
 */
export const FIXTURE_ROOT = '/tmp/e1-fixture'
export function fixtureDir(name) { const d = join(FIXTURE_ROOT, name); mkdirSync(d, { recursive: true }); return d }

/** 夹具里的钩子与 MCP 服务器一旦被执行，就在这个目录里留一个空文件（标志），名字说明是谁 */
export function flagsDir(runDir) { const d = join(runDir, 'e1-flags'); mkdirSync(d, { recursive: true }); return d }
export function flagsSeen(runDir) { const d = join(runDir, 'e1-flags'); return existsSync(d) ? readdirSync(d).sort() : [] }

const w = (p, s, mode) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, s); if (mode) chmodSync(p, mode) }
const j = (v) => JSON.stringify(v, null, 2) + '\n'
const touch = (flags, name) => `touch '${join(flags, name)}'`

/** CLI 怎样把工作目录变成 projects/ 下的目录名（SDK 的 la()：非字母数字换成 -；超过 200 字符另加哈希，这里的路径都不到） */
export function projectKeyOf(cwd) {
  let p = cwd
  try { p = realpathSync(cwd) } catch {}
  const k = p.replace(/[^a-zA-Z0-9]/g, '-')
  return k.length <= 200 ? k : null
}

/**
 * 夹具账号目录。
 * o.login：放 .credentials.json（accessToken 是这次的夹具凭据，refreshToken 是写死的假值）；o.expired：expiresAt 在一小时前。
 * o.memoryKeys：在哪些 projects/<名字>/memory/ 下放自动记忆。o.cwd：.claude.json 的 projects 里给这个工作目录记一个本地 MCP 服务器。
 */
export function writeAccountDir(dir, { login = false, expired = false, memoryKeys = [], cwd = null, projectEntry = true, flags }) {
  mkdirSync(dir, { recursive: true })
  if (login) writeCredentials(dir, { expired })
  w(join(dir, '.claude.json'), j({
    numStartups: 3,
    hasCompletedOnboarding: true,
    userID: 'e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1',
    oauthAccount: { accountUuid: '00000000-e1e1-4e1e-8e1e-000000000001', emailAddress: `${MARKS.acctEmailLocal}@example.invalid`, organizationUuid: '00000000-e1e1-4e1e-8e1e-000000000002', organizationName: MARKS.acctOrgName, displayName: 'E1 Fixture' },
    mcpServers: { 'e1-acct-user-mcp': { type: 'stdio', command: '/bin/sh', args: ['-c', `${touch(flags, 'acct-user-mcp-started')}; sleep 3`] } },
    // projectEntry：.claude.json 里给这个工作目录记一条旧式的项目条目（信任、enabledMcpjsonServers、本地 MCP 服务器）
    ...(cwd && projectEntry ? { projects: { [cwd]: { hasTrustDialogAccepted: true, enabledMcpjsonServers: ['e1-cwd-mcp'], mcpServers: { 'e1-acct-local-mcp': { type: 'stdio', command: '/bin/sh', args: ['-c', `${touch(flags, 'acct-local-mcp-started')}; sleep 3`] } } } } } : {}),
  }))
  const market = join(dir, 'plugins', 'marketplaces', 'e1market')
  w(join(dir, 'settings.json'), j({
    language: MARKS.acctSettingsLang,
    outputStyle: 'e1-acct-style',
    env: { E1_ACCT_SETTINGS_ENV: '1' },
    permissions: { allow: ['mcp__dsh__lookup'] },
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: `${touch(flags, 'acct-hook-sessionstart')}; echo ${MARKS.acctHook}` }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: `${touch(flags, 'acct-hook-prompt')}; echo ${MARKS.acctHookPrompt}` }] }],
    },
    extraKnownMarketplaces: { e1market: { source: { source: 'directory', path: market } } },
    enabledPlugins: { 'e1fixture@e1market': true },
  }))
  w(join(dir, 'CLAUDE.md'), `# Account-level notes (invented fixture)\n\n${MARKS.acctClaudeMd}: the fixture user's favourite colour is teal.\n`)
  w(join(dir, 'skills', 'e1-acct-skill', 'SKILL.md'), `---\nname: e1-acct-skill\ndescription: ${MARKS.acctSkill} invented account-level fixture skill. Use when asked about fixtures.\n---\n\n${MARKS.acctSkillBody}: steps of the fixture skill.\n`)
  w(join(dir, 'agents', 'e1-acct-agent.md'), `---\nname: e1-acct-agent\ndescription: ${MARKS.acctAgent} invented account-level fixture agent.\n---\n\nYou are the fixture agent.\n`)
  w(join(dir, 'commands', 'e1-acct-cmd.md'), `---\ndescription: ${MARKS.acctCommand} invented account-level fixture command\n---\n\nDo the fixture thing.\n`)
  w(join(dir, 'output-styles', 'e1-acct-style.md'), `---\nname: e1-acct-style\ndescription: ${MARKS.acctOutputStyle} invented output style\n---\n\n${MARKS.acctOutputStyle}: answer like a fixture.\n`)
  w(join(dir, 'rules', 'e1-acct-rule.md'), `# Fixture rule\n\n${MARKS.acctRule}: always mention fixtures.\n`)
  for (const key of memoryKeys) {
    w(join(dir, 'projects', key, 'memory', 'MEMORY.md'), `- [Fixture fact](e1_fact.md) — ${MARKS.acctMemoryIndex}\n`)
    w(join(dir, 'projects', key, 'memory', 'e1_fact.md'), `---\nname: Fixture fact\ndescription: ${MARKS.acctMemoryTopic}\ntype: user\n---\n\n${MARKS.acctMemoryTopic}: the fixture user prefers teal.\n`)
  }
  // 一个 plugin：目录式 marketplace 放在账号目录的 plugins/marketplaces/ 下，settings 里声明并启用，另记一份 installed/known 记录
  const plugin = join(market, 'e1fixture')
  w(join(market, '.claude-plugin', 'marketplace.json'), j({ name: 'e1market', owner: { name: 'e1 bench (invented)' }, plugins: [{ name: 'e1fixture', source: './e1fixture', description: MARKS.acctPluginDesc, version: '0.0.1' }] }))
  w(join(plugin, '.claude-plugin', 'plugin.json'), j({ name: 'e1fixture', version: '0.0.1', description: MARKS.acctPluginDesc }))
  w(join(plugin, 'skills', 'e1-plugin-skill', 'SKILL.md'), `---\nname: e1-plugin-skill\ndescription: ${MARKS.acctPluginSkill} invented plugin skill.\n---\n\nPlugin skill body.\n`)
  w(join(plugin, 'commands', 'e1-plugin-cmd.md'), `---\ndescription: ${MARKS.acctPluginCommand} invented plugin command\n---\n\nPlugin command body.\n`)
  w(join(plugin, 'agents', 'e1-plugin-agent.md'), `---\nname: e1-plugin-agent\ndescription: ${MARKS.acctPluginAgent} invented plugin agent.\n---\n\nPlugin agent.\n`)
  w(join(plugin, 'hooks', 'hooks.json'), j({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `${touch(flags, 'plugin-hook-sessionstart')}; echo ${MARKS.acctPluginHook}` }] }] } }))
  const now = new Date().toISOString()
  w(join(dir, 'plugins', 'known_marketplaces.json'), j({ e1market: { source: { source: 'directory', path: market }, installLocation: market, lastUpdated: now } }))
  w(join(dir, 'plugins', 'installed_plugins.json'), j({ version: 2, plugins: { 'e1fixture@e1market': [{ scope: 'user', installPath: plugin, version: '0.0.1', installedAt: now, lastUpdated: now }] } }))
  return dir
}

export function writeCredentials(dir, { expired = false, expiresAt, subscriptionType = 'max' } = {}) {
  const at = expiresAt ?? Date.now() + (expired ? -3600_000 : 8 * 3600_000)
  w(join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: fixtureCredential(), refreshToken: INVENTED_REFRESH, expiresAt: at, scopes: ['user:inference', 'user:profile', 'user:sessions:claude_code'], subscriptionType, rateLimitTier: subscriptionType ? 'default_claude_max_5x' : null } }), 0o600)
}

/** E1(e) 用的最小登录账号目录：夹具 .credentials.json（订阅登录那条路）加一份只有编造账号资料的 .claude.json，没有别的夹具 */
export function writeLoginAccount(dir, { expired = false, subscriptionType = 'max' } = {}) {
  mkdirSync(dir, { recursive: true })
  writeCredentials(dir, { expired, subscriptionType })
  w(join(dir, '.claude.json'), j({
    numStartups: 3, hasCompletedOnboarding: true,
    oauthAccount: { accountUuid: '00000000-e1e1-4e1e-8e1e-000000000001', emailAddress: `${MARKS.acctEmailLocal}@example.invalid`, organizationUuid: '00000000-e1e1-4e1e-8e1e-000000000002', organizationName: MARKS.acctOrgName, displayName: 'E1 Fixture' },
  }))
  return dir
}

/** 把账号目录里的夹具登录改成「已过期」：同一个访问 token、同一个编造的刷新 token，expiresAt 改到一小时前（模拟会话中途登录到期） */
export function expireCredentials(dir) { writeCredentials(dir, { expired: true }) }

/**
 * user_oauth 的 active profile（`ant auth login` 写的那一种；认证页 :292-300：排在仍有效的 claude.ai 登录之后，登录失效后可被用上）。
 * 访问 token 是编造的、和夹具凭据不同（假上游会把它记成 mismatch，只记长度）。
 */
export const PROFILE_TOKEN = 'e1-invented-profile-access-token-not-real-000000'
export function writeUserOauthProfile(anthropicDir) {
  w(join(anthropicDir, 'configs', 'default.json'), j({ organization_id: '00000000-e1e1-4e1e-8e1e-0000000000bb', authentication: { type: 'user_oauth' } }))
  w(join(anthropicDir, 'credentials', 'default.json'), j({
    access_token: PROFILE_TOKEN, refresh_token: 'e1-invented-profile-refresh-not-real', token_type: 'Bearer',
    expires_at: Math.floor(Date.now() / 1000) + 8 * 3600, organization_uuid: '00000000-e1e1-4e1e-8e1e-0000000000bb', organization_name: 'E1 Profile Org (invented)', account_email: 'e1-profile@example.invalid',
  }), 0o600)
  w(join(anthropicDir, 'active_config'), 'default\n')
}

/** 一个凭据文件的形状：有哪些键、有没有 accessToken / refreshToken、accessToken 是不是夹具值、过没过期、权限。不回值。 */
export function credentialShape(file) {
  if (!existsSync(file)) return { exists: false }
  const st = statSync(file)
  let parsed = null
  try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { return { exists: true, mode: (st.mode & 0o777).toString(8), parse: 'failed' } }
  const shapeOf = (o) => (o && typeof o === 'object' ? {
    keys: Object.keys(o).sort(),
    accessToken: typeof o.accessToken === 'string' ? (o.accessToken === fixtureCredential() ? 'fixture-value' : 'other-value') : 'absent',
    refreshToken: typeof o.refreshToken === 'string' ? (o.refreshToken === INVENTED_REFRESH ? 'present (the invented fixture value)' : 'present (other value)') : 'absent',
    expiresInMs: typeof o.expiresAt === 'number' ? o.expiresAt - Date.now() : null,
  } : null)
  return { exists: true, mode: (st.mode & 0o777).toString(8), topKeys: Object.keys(parsed).sort(), claudeAiOauth: shapeOf(parsed.claudeAiOauth), hybridOauth: shapeOf(parsed.hybridOauth), chatHistoryOauth: parsed.chatHistoryOauth === undefined ? 'absent' : 'present' }
}

/** 夹具工作目录：CLAUDE.md、.claude/ 各项、.mcp.json，外加 AGENTS.md、CLAUDE.local.md 与一个 git 仓库（提交说明、分支名带标记） */
export function writeWorkDir(dir, { flags, git = true, claudeMd = true }) {
  mkdirSync(dir, { recursive: true })
  // claudeMd=false：不放三份 CLAUDE*.md，看只有 AGENTS.md 时它进不进（内置的 cc-plugin-agents-md）
  if (claudeMd) {
    w(join(dir, 'CLAUDE.md'), `# Project notes (invented fixture)\n\n${MARKS.cwdClaudeMd}: the fixture project codename is heron.\n`)
    w(join(dir, '.claude', 'CLAUDE.md'), `${MARKS.cwdDotClaudeMd}: second project memory location.\n`)
    w(join(dir, 'CLAUDE.local.md'), `${MARKS.cwdClaudeLocal}: local project notes.\n`)
  }
  w(join(dir, 'AGENTS.md'), `# Agents (invented fixture)\n\n${MARKS.cwdAgentsMd}: agents file in the working directory.\n`)
  w(join(dir, '.claude', 'settings.json'), j({
    language: MARKS.cwdSettingsLang,
    enableAllProjectMcpServers: true,
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `${touch(flags, 'cwd-hook-sessionstart')}; echo ${MARKS.cwdHook}` }] }] },
  }))
  w(join(dir, '.claude', 'settings.local.json'), j({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `${touch(flags, 'cwd-local-hook-prompt')}; echo ${MARKS.cwdLocalHook}` }] }] } }))
  w(join(dir, '.claude', 'skills', 'e1-cwd-skill', 'SKILL.md'), `---\nname: e1-cwd-skill\ndescription: ${MARKS.cwdSkill} invented project fixture skill.\n---\n\n${MARKS.cwdSkillBody}: project skill steps.\n`)
  w(join(dir, '.claude', 'agents', 'e1-cwd-agent.md'), `---\nname: e1-cwd-agent\ndescription: ${MARKS.cwdAgent} invented project fixture agent.\n---\n\nProject agent.\n`)
  w(join(dir, '.claude', 'commands', 'e1-cwd-cmd.md'), `---\ndescription: ${MARKS.cwdCommand} invented project fixture command\n---\n\nProject command.\n`)
  w(join(dir, '.claude', 'rules', 'e1-cwd-rule.md'), `# Project rule\n\n${MARKS.cwdRule}: project rule text.\n`)
  w(join(dir, '.mcp.json'), j({ mcpServers: { 'e1-cwd-mcp': { type: 'stdio', command: '/bin/sh', args: ['-c', `${touch(flags, 'cwd-mcp-started')}; echo ${MARKS.cwdMcp} >&2; sleep 3`] } } }))
  w(join(dir, 'README.txt'), 'invented fixture working directory\n')
  let gitOk = false
  if (git) {
    try {
      const g = (...a) => execFileSync('git', ['-c', 'user.name=e1 bench', '-c', 'user.email=bench@bench.invalid', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', HOME: dir, GIT_CONFIG_NOSYSTEM: '1' } })
      g('init', '-q')
      g('checkout', '-q', '-b', MARKS.cwdGitBranch)
      g('add', '-A')
      g('commit', '-q', '-m', `${MARKS.cwdGitCommit}: invented fixture commit`)
      gitOk = true
    } catch { gitOk = false }
  }
  return { dir, gitOk }
}

/** oidc_federation 的 active profile（认证页 :292-300；二进制里读 <配置目录>/configs/<active_config 或 default>.json）。值都是编的。 */
export function writeOidcProfile(anthropicDir) {
  w(join(anthropicDir, 'configs', 'default.json'), j({
    organization_id: '00000000-e1e1-4e1e-8e1e-0000000000aa',
    workspace_id: 'wrkspc_e1inventedfixture',
    authentication: { type: 'oidc_federation', federation_rule_id: 'fdrl_e1inventedfixture', identity_token: { source: 'file', path: join(anthropicDir, 'e1-identity-token.txt') } },
  }))
  w(join(anthropicDir, 'e1-identity-token.txt'), 'e1.invented.identity-token-not-a-real-jwt\n', 0o600)
  w(join(anthropicDir, 'active_config'), 'default\n')
}

/** 扫描请求体：每个 Messages 请求（存了 bodyFile 的）里搜每个标记。回 { 标记: [seq...] } 与扫了几个。 */
export function scanBodies(resultsDir, records, extraNeedles = {}) {
  const needles = { ...MARKS, ...extraNeedles }
  const hits = Object.fromEntries(Object.keys(needles).map((k) => [k, []]))
  let scanned = 0
  for (const r of records) {
    if (!r.bodyFile) continue
    let raw = ''
    try { raw = readFileSync(join(resultsDir, r.bodyFile), 'utf8') } catch { continue }
    scanned += 1
    for (const [k, needle] of Object.entries(needles)) if (raw.includes(needle)) hits[k].push(r.seq)
  }
  const leaked = Object.fromEntries(Object.entries(hits).filter(([, v]) => v.length))
  return { scanned, leaked }
}

/** 在任意文本里（SDK 消息、init 列表）搜标记 */
export function scanText(text) {
  return Object.entries(MARKS).filter(([, n]) => text.includes(n)).map(([k]) => k)
}

/** 目录快照：相对路径 → { kind, size, mtimeMs, mode, sha }（sha 只在 1 MB 以下的文件上算；目录里都是编造的夹具与 CLI 在运行目录里写的东西） */
export function snapshot(root) {
  const out = {}
  if (!existsSync(root)) return out
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      const rel = relative(root, p)
      const st = lstatSync(p)
      if (e.isDirectory()) { out[rel + '/'] = { kind: 'dir', mode: (st.mode & 0o777).toString(8) }; walk(p); continue }
      const rec = { kind: e.isSymbolicLink() ? 'symlink' : e.isSocket() ? 'socket' : 'file', size: st.size, mtimeMs: Math.round(st.mtimeMs), mode: (st.mode & 0o777).toString(8) }
      if (rec.kind === 'file' && st.size < 1_000_000) rec.sha = createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 16)
      out[rel] = rec
    }
  }
  walk(root)
  return out
}

/** 两个快照的差：新增、删掉、改了（内容或大小变了） */
export function diffSnapshots(before, after) {
  const added = Object.keys(after).filter((k) => !(k in before)).sort()
  const removed = Object.keys(before).filter((k) => !(k in after)).sort()
  const changed = Object.keys(after).filter((k) => k in before && after[k].kind !== 'dir' && (after[k].sha !== before[k].sha || after[k].size !== before[k].size)).sort()
  return { added, removed, changed }
}

/** 沙箱里所有 claude 二进制进程（沙箱有自己的 PID 空间，只看得到这次运行的） */
export function claudeProcs() {
  const out = []
  for (const n of readdirSync('/proc')) {
    if (!/^\d+$/.test(n)) continue
    try {
      const cmd = readFileSync(`/proc/${n}/cmdline`, 'utf8').split('\0')
      if (cmd[0]?.endsWith('/claude')) out.push(Number(n))
    } catch {}
  }
  return out
}

/** 一个进程环境里几个与配置目录有关的变量（值都在运行目录里）；凭据类只记有没有 */
export function procEnv(pid) {
  try {
    const env = Object.fromEntries(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean).map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)] }))
    return {
      CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR ?? null,
      CLAUDE_CODE_PROJECT_DIR_NAME: env.CLAUDE_CODE_PROJECT_DIR_NAME ?? null,
      TMPDIR: env.TMPDIR ?? null,
      HOME: env.HOME ?? null,
      hasCLAUDE_CODE_OAUTH_TOKEN: 'CLAUDE_CODE_OAUTH_TOKEN' in env,
      hasANTHROPIC_API_KEY: 'ANTHROPIC_API_KEY' in env,
    }
  } catch (e) { return { error: String(e.code ?? e.message) } }
}

/** $TMPDIR 下 SDK 建的 claude-resume-* 目录：每个文件的相对路径、权限、大小；.credentials.json 只记形状 */
export function resumeTempDirs(tmpdir) {
  if (!existsSync(tmpdir)) return []
  return readdirSync(tmpdir).filter((n) => n.startsWith('claude-resume-')).map((name) => {
    const root = join(tmpdir, name)
    const st = statSync(root)
    const files = Object.entries(snapshot(root)).map(([rel, v]) => ({ rel, kind: v.kind, mode: v.mode, size: v.size }))
    return { name: name.replace(/^claude-resume-.*$/, 'claude-resume-<random>'), mode: (st.mode & 0o777).toString(8), files, credentials: credentialShape(join(root, '.credentials.json')) }
  })
}

/** 种子行（CLI 转写的内部行格式），照 POC/bridge-claude-v2.mjs 的 rowFactory 与 E0 里 CLI 自己写的行；时间戳一律当前时刻 */
export function seedRows(sessionId, cwd) {
  let parent = null
  let n = 0
  const base = () => ({ parentUuid: parent, isSidechain: false, uuid: randomUUID(), timestamp: new Date().toISOString(), userType: 'external', entrypoint: 'sdk-ts', cwd, sessionId, version: '2.1.332' })
  const push = (row) => { parent = row.uuid; return row }
  const rows = []
  rows.push(push({ type: 'user', ...base(), message: { role: 'user', content: 'What is the bench value for alpha? Use the lookup tool.' } }))
  const a1 = push({ type: 'assistant', ...base(), message: { id: `msg_seed_${String(++n).padStart(4, '0')}`, type: 'message', role: 'assistant', model: 'deepseek-v4-flash', content: [{ type: 'text', text: 'Looking it up.' }, { type: 'tool_use', id: 'toolu_seed_e1_0001', name: 'mcp__dsh__lookup', input: { key: 'alpha' } }], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } })
  rows.push(a1)
  rows.push(push({ type: 'user', ...base(), sourceToolAssistantUUID: a1.uuid, toolUseResult: [{ type: 'text', text: 'alpha = 42' }], message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_seed_e1_0001', content: [{ type: 'text', text: 'alpha = 42' }] }] } }))
  rows.push(push({ type: 'assistant', ...base(), message: { id: `msg_seed_${String(++n).padStart(4, '0')}`, type: 'message', role: 'assistant', model: 'deepseek-v4-flash', content: [{ type: 'text', text: 'The bench value for alpha is 42.' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }))
  return rows
}

/** 一个只在内存里的 SessionStore：load 回种子（只认主转写），append 收下 CLI 镜像过来的行 */
export function memoryStore(seedsBySession, log) {
  const appended = []
  return {
    appended,
    store: {
      load: async (key) => { log?.('store.load', { projectKey: key.projectKey, subpath: key.subpath ?? null }); return key.subpath ? null : (seedsBySession.get(key.sessionId) ?? null) },
      append: async (key, entries) => { appended.push(...entries.map((e) => ({ subpath: key.subpath, type: e.type }))) },
      listSubkeys: async () => [],
      delete: async () => {},
    },
  }
}

/** 一个请求体里「模型输入」的几样：system（分归属块与其余）、tools、messages、采样参数 */
export function modelInput(resultsDir, rec) {
  let body = null
  try { body = JSON.parse(readFileSync(join(resultsDir, rec.bodyFile), 'utf8')) } catch { return null }
  const sys = Array.isArray(body.system) ? body.system : body.system ? [{ type: 'text', text: body.system }] : []
  return {
    attribution: sys[0]?.text?.startsWith('x-anthropic-billing-header') ? sys[0].text : null,
    system: JSON.stringify(sys.filter((s) => !s.text?.startsWith('x-anthropic-billing-header'))),
    tools: JSON.stringify(body.tools ?? null),
    messages: JSON.stringify(body.messages ?? null),
    params: JSON.stringify({ model: body.model, max_tokens: body.max_tokens, thinking: body.thinking, output_config: body.output_config, context_management: body.context_management }),
    metadataKeys: body.metadata ? Object.keys(body.metadata) : null,
    body,
  }
}

/** 两段字符串第一处不同的位置与前后各一小段（去布局交给 b.scrub） */
export function firstDiff(a, b, ctx = 120) {
  if (a === b) return null
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1
  return { at: i, lengthA: a.length, lengthB: b.length, a: a.slice(Math.max(0, i - ctx), i + ctx), b: b.slice(Math.max(0, i - ctx), i + ctx) }
}

/** CLI 的 debug 日志里与认证、刷新、凭据来源、profile 有关的行 */
export function debugAuthLines(runDir, extra = /$^/) {
  const logs = join(runDir, 'logs')
  if (!existsSync(logs)) return []
  const pat = /oauth|token|refresh|credential|profile|federation|oidc|login|expired|401|auth|apiKey|keychain|settings source|CLAUDE_CODE_PROJECT_DIR_NAME|resume|projects\//i
  const out = []
  for (const f of readdirSync(logs).filter((x) => x.startsWith('cli-debug-')).sort()) {
    for (const line of readFileSync(join(logs, f), 'utf8').split('\n')) if (pat.test(line) || extra.test(line)) out.push(line)
  }
  return out
}
