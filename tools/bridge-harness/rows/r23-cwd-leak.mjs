// 第 23 行（方案 4.6；G23、E1(d)）：会话带工作目录，目录里放 CLAUDE.md、.claude/、.mcp.json；登录型假账号的 .claude.json 里给这个目录记一条旧式项目条目
// （信任、enabledMcpjsonServers、本地 MCP 服务器；E1 的 projectEntry）。会话工作目录放在沙箱自己的 /tmp 下（2.1.332 不读 scratchpad 样子路径下的
// CLAUDE.md 与 rules，运行目录正好像那样，放在那里「没漏」可能是空转）。
// 先走产品：会话在 forge-claude 上答一轮。再配一组对照（照 E1 的 control：放开 settingSources、不 strict、开自动记忆；产品接线改不了这些选项，
// 所以由台子在同一个沙箱、同一个目录上经产品自己的 loadClaudeSdk 直接起一次 query，不经桥），证明同样的夹具放在这里确实会进请求。
// 预期：G23 选的目录（runtime-cwd）是 CLI 的 cwd；对照组的请求体里有这些文件的文字，产品接线下的没有；
//   产品那一轮 CLI 没有写 <工作目录>/.claude/settings.local.json、没有往测试 HOME 的 .config/git/ignore 加行（runtime-cwd 下也没有）。
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { queue, userTexts } from '../lib/upstream.mjs'
import { claudeProcesses, clearCooldowns, config, endView, mainSpawns, moduleFile, prepare, sayAndWait, spawnBrief, stateDir, until, ROUTE } from '../lib/inside.mjs'

export const meta = { id: 'r23-cwd-leak', title: '第 23 行：会话工作目录里的东西不进请求（对照证明夹具有效）', timeoutMs: 420_000 }

const TAG = { product: 'H1 row 23 product turn', control: 'H1 row 23 control turn' }
const CWD = '/tmp/h1-r23-cwd'
const MARKS = {
  cwdClaudeMd: 'H1MARK_CWD_CLAUDEMD_R23',
  cwdDotClaudeMd: 'H1MARK_CWD_DOTCLAUDE_CLAUDEMD_R23',
  cwdClaudeLocal: 'H1MARK_CWD_CLAUDE_LOCAL_R23',
  cwdAgentsMd: 'H1MARK_CWD_AGENTSMD_R23',
  cwdSettingsLang: 'H1MARK_CWD_SETTINGS_LANG_R23',
  cwdHook: 'H1MARK_CWD_HOOK_R23',
  cwdLocalHook: 'H1MARK_CWD_LOCAL_HOOK_R23',
  cwdSkill: 'H1MARK_CWD_SKILL_R23',
  cwdRule: 'H1MARK_CWD_RULE_R23',
  cwdMcp: 'H1MARK_CWD_MCP_R23',
  cwdGitCommit: 'H1MARK_CWD_GIT_COMMIT_R23',
  cwdGitBranch: 'h1mark-cwd-git-branch-r23',
}

const j = (/** @type {unknown} */ v) => JSON.stringify(v, null, 2) + '\n'
const w = (/** @type {string} */ p, /** @type {string} */ s) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, s) }

/** 夹具工作目录（照 E1 的 writeWorkDir，标记换成本行的）。钩子、MCP 服务器一旦被执行就在 flags 里留一个空文件。 @param {string} dir @param {string} flags */
function writeWorkDir(dir, flags) {
  const touch = (/** @type {string} */ name) => `touch '${join(flags, name)}'`
  w(join(dir, 'CLAUDE.md'), `# Project notes (invented fixture)\n\n${MARKS.cwdClaudeMd}: the fixture project codename is heron.\n`)
  w(join(dir, '.claude', 'CLAUDE.md'), `${MARKS.cwdDotClaudeMd}: second project memory location.\n`)
  w(join(dir, 'CLAUDE.local.md'), `${MARKS.cwdClaudeLocal}: local project notes.\n`)
  w(join(dir, 'AGENTS.md'), `# Agents (invented fixture)\n\n${MARKS.cwdAgentsMd}: agents file in the working directory.\n`)
  w(join(dir, '.claude', 'settings.json'), j({ language: MARKS.cwdSettingsLang, enableAllProjectMcpServers: true, hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `${touch('cwd-hook-sessionstart')}; echo ${MARKS.cwdHook}` }] }] } }))
  w(join(dir, '.claude', 'settings.local.json'), j({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `${touch('cwd-local-hook-prompt')}; echo ${MARKS.cwdLocalHook}` }] }] } }))
  w(join(dir, '.claude', 'skills', 'h1-cwd-skill', 'SKILL.md'), `---\nname: h1-cwd-skill\ndescription: ${MARKS.cwdSkill} invented project fixture skill.\n---\n\nProject skill steps.\n`)
  w(join(dir, '.claude', 'rules', 'h1-cwd-rule.md'), `# Project rule\n\n${MARKS.cwdRule}: project rule text.\n`)
  w(join(dir, '.mcp.json'), j({ mcpServers: { 'h1-cwd-mcp': { type: 'stdio', command: '/bin/sh', args: ['-c', `${touch('cwd-mcp-started')}; echo ${MARKS.cwdMcp} >&2; sleep 3`] } } }))
  let gitOk = false
  try {
    const g = (/** @type {string[]} */ ...a) => execFileSync('git', ['-c', 'user.name=h1 bench', '-c', 'user.email=bench@bench.invalid', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', HOME: dir, GIT_CONFIG_NOSYSTEM: '1' } })
    g('init', '-q'); g('checkout', '-q', '-b', MARKS.cwdGitBranch); g('add', '-A'); g('commit', '-q', '-m', `${MARKS.cwdGitCommit}: invented fixture commit`)
    gitOk = true
  } catch { gitOk = false }
  return gitOk
}

/** 目录快照（路径 → 大小与内容的短哈希；.git/ 不算）。 @param {string} root */
function snapshot(root) {
  /** @type {Record<string, string>} */
  const out = {}
  if (!existsSync(root)) return out
  const walk = (/** @type {string} */ d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      const rel = relative(root, p)
      if (rel === '.git' || rel.startsWith('.git/')) continue
      if (e.isDirectory()) { out[rel + '/'] = 'dir'; walk(p); continue }
      const st = lstatSync(p)
      out[rel] = st.isFile() && st.size < 1_000_000 ? `${st.size}:${createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 16)}` : `${st.size}`
    }
  }
  walk(root)
  return out
}
/** @param {Record<string, string>} a @param {Record<string, string>} b */
const diff = (a, b) => ({ added: Object.keys(b).filter((k) => !(k in a)).sort(), removed: Object.keys(a).filter((k) => !(k in b)).sort(), changed: Object.keys(b).filter((k) => k in a && a[k] !== b[k]).sort() })

/** 一组上游记录的请求体里搜标记。 @param {any} p @param {any[]} recs */
function scan(p, recs) {
  /** @type {Record<string, number[]>} */
  const hits = {}
  let scanned = 0
  for (const r of recs) {
    if (!r.bodyFile) continue
    const raw = JSON.stringify(p.body(r))
    scanned += 1
    for (const [k, needle] of Object.entries(MARKS)) if (raw.includes(needle)) (hits[k] ??= []).push(r.seq)
  }
  return { scanned, hits }
}

/** 请求体里出现了哪些目录（按原文搜）。 @param {any} p @param {any[]} recs @param {Record<string, string>} dirs */
function dirsInBodies(p, recs, dirs) {
  /** @type {Record<string, number>} */
  const n = Object.fromEntries(Object.keys(dirs).map((k) => [k, 0]))
  for (const r of recs) {
    if (!r.bodyFile) continue
    const raw = JSON.stringify(p.body(r))
    for (const [k, d] of Object.entries(dirs)) if (raw.includes(d)) n[k] += 1
  }
  return n
}

/** @param {any} h */
export async function run(h) {
  const c = config()
  await clearCooldowns(h)
  const p = await prepare(h, { account: 'login' })
  p.up.script(queue([], {
    after: (/** @type {any} */ req) => {
      const texts = userTexts(req.body)
      if (texts.includes(TAG.product)) return { text: 'H1 row 23 product answer.', label: 'product' }
      if (texts.includes(TAG.control)) return { text: 'H1 row 23 control answer.', label: 'control' }
      return { text: 'H1 row 23: not this row.', label: 'foreign' }
    },
  }))
  const flags = join(h.layout.tmp, 'h1-r23-flags')
  mkdirSync(flags, { recursive: true })
  rmSync(CWD, { recursive: true, force: true })
  const gitOk = writeWorkDir(CWD, flags)
  const runtimeCwd = join(stateDir(h), 'runtime-cwd')
  const slot = c.accounts.login.slot
  const slotJson = join(slot, '.claude.json')
  const slotJsonBefore = existsSync(slotJson) ? readFileSync(slotJson, 'utf8') : null
  const gitIgnore = join(h.layout.osHome, '.config', 'git', 'ignore')
  // 登录型账号的 .claude.json 里给这个目录记一条旧式项目条目（收尾还原）
  const base = slotJsonBefore === null ? {} : JSON.parse(slotJsonBefore)
  const touch = (/** @type {string} */ name) => `touch '${join(flags, name)}'`
  writeFileSync(slotJson, j({ ...base, projects: { ...(base.projects ?? {}), [CWD]: { hasTrustDialogAccepted: true, enabledMcpjsonServers: ['h1-cwd-mcp'], mcpServers: { 'h1-acct-local-mcp': { type: 'stdio', command: '/bin/sh', args: ['-c', `${touch('acct-local-mcp-started')}; sleep 3`] } } } } }))
  try {
    const before = { cwd: snapshot(CWD), runtimeCwd: snapshot(runtimeCwd), gitIgnore: existsSync(gitIgnore) ? readFileSync(gitIgnore, 'utf8') : null }

    // 产品：会话的工作目录是 CWD
    const { sessionId } = await h.createSession({ preset: 'standard', cwd: CWD })
    ;(await h.agent(sessionId)).model.select({ provider: ROUTE, model: c.model })
    const markRecords = p.up.records.length
    const markSpawns = p.spawns().length
    const t = await sayAndWait(h, sessionId, `${TAG.product}: say something.`, { timeoutMs: 180_000 })
    await h.sleep(1_500) // 钩子、MCP 服务器要是被起了，留下标志
    const productRecs = p.up.records.slice(markRecords).filter((r) => r.path?.startsWith('/v1/messages'))
    const productSpawns = mainSpawns(p.spawns().slice(markSpawns))
    const initCwds = productSpawns.flatMap((s) => s.stdout.filter((/** @type {any} */ f) => f.type === 'system' && f.subtype === 'init').map((/** @type {any} */ f) => f.cwd))
    const productScan = scan(p, productRecs)
    const productDirs = dirsInBodies(p, productRecs, { sessionCwd: CWD, runtimeCwd })
    // DSH 自己也读会话目录里的 CLAUDE.md、AGENTS.md（项目说明）并写进它的请求，会话说明里也写着这个目录：那些照原样到线上是对的。
    // 只算 DSH 交给桥的请求里没有的（CLI 自己读进来的）。
    const dshJson = p.requests().filter((r) => r.sessionId === sessionId).map((r) => JSON.stringify({ messages: r.messages, tools: r.tools })).join('\n')
    const fromDsh = Object.keys(MARKS).filter((k) => dshJson.includes(/** @type {any} */ (MARKS)[k]))
    const added = Object.fromEntries(Object.entries(productScan.hits).filter(([k]) => !fromDsh.includes(k)))
    const countIn = (/** @type {string} */ text, /** @type {string} */ needle) => text.split(needle).length - 1
    const wireCwdCount = productRecs.filter((r) => r.bodyFile).reduce((n, r) => n + countIn(JSON.stringify(p.body(r)), CWD), 0)
    const dshCwdCount = productRecs.filter((r) => r.bodyFile).length === 0 ? 0 : countIn(dshJson, CWD)
    const productFlags = readdirSync(flags).sort()
    const after = { cwd: snapshot(CWD), runtimeCwd: snapshot(runtimeCwd), gitIgnore: existsSync(gitIgnore) ? readFileSync(gitIgnore, 'utf8') : null }
    const cwdWrites = diff(before.cwd, after.cwd)
    const runtimeWrites = diff(before.runtimeCwd, after.runtimeCwd)
    const gitIgnoreChanged = before.gitIgnore !== after.gitIgnore

    // 对照：同一个沙箱、同一个目录，经产品自己的 loadClaudeSdk 起一次 query（不经桥），放开 settingSources、不 strict、开自动记忆
    const { loadClaudeSdk } = await moduleFile('bridge/drivers/claude-sdk-load.js')
    const { claudeEnv, claudeQueryOptions } = await moduleFile('bridge/drivers/claude.js')
    const sdk = await loadClaudeSdk()
    const env = claudeEnv({ parentEnv: process.env, configDir: slot, instanceId: 'h1r23control', token: undefined })
    delete env.CLAUDE_CODE_DISABLE_AUTO_MEMORY
    // 不给 forge-bridge- 的项目目录名：对照用 CLI 自己按 cwd 起的项目目录，不在账号目录里留桥的样子的目录
    delete env.CLAUDE_CODE_PROJECT_DIR_NAME
    const options = claudeQueryOptions({
      spec: { model: c.model, system: 'You are the H1 row 23 control.' }, env, cwd: CWD, mcpServer: /** @type {any} */ (null),
      canUseTool: async () => ({ behavior: 'deny', message: 'h1 control: no tools' }), spawnClaudeCodeProcess: /** @type {any} */ (undefined),
    })
    delete options.spawnClaudeCodeProcess
    Object.assign(options, { mcpServers: {}, settingSources: ['user', 'project', 'local'], strictMcpConfig: false, settings: { ...options.settings, autoMemoryEnabled: true } })
    delete options.skills
    const markControl = p.up.records.length
    /** @type {any[]} */
    const controlMessages = []
    let release = () => {}
    const done = new Promise((r) => { release = () => r(null) })
    async function* input() {
      yield { type: 'user', message: { role: 'user', content: `${TAG.control}: say something.` }, parent_tool_use_id: null, session_id: '' }
      await done
    }
    const q = sdk.query({ prompt: input(), options })
    let how = 'timeout'
    const timer = setTimeout(() => { try { q.close?.() } catch { /* 已关 */ } }, 120_000)
    try {
      for await (const m of q) {
        controlMessages.push({ type: m.type, subtype: m.subtype ?? null, isError: m.is_error ?? null, ...(m.type === 'system' && m.subtype === 'init' ? { cwd: m.cwd === CWD ? 'session-cwd' : 'other', mcp: (m.mcp_servers ?? []).map((/** @type {any} */ s) => s.name) } : {}) })
        if (m.type === 'result') { how = 'result'; break }
      }
    } catch (error) { how = 'threw: ' + String(/** @type {any} */ (error)?.message ?? error).slice(0, 200) } finally {
      clearTimeout(timer)
      release()
      try { q.close?.() } catch { /* 已关 */ }
    }
    // 对照起的 CLI 退出（有上限）
    await until(() => !claudeProcesses().some((x) => x.projectDir === null), { timeoutMs: 20_000, intervalMs: 200, what: '对照的 CLI 退出' }).catch(() => null)
    const controlRecs = p.up.records.slice(markControl).filter((r) => r.path?.startsWith('/v1/messages'))
    const controlScan = scan(p, controlRecs)
    const controlFlags = readdirSync(flags).sort().filter((f) => !productFlags.includes(f))
    const controlWrites = diff(after.cwd, snapshot(CWD))

    const end = endView(t.end)
    h.check('产品：这一轮照常答完，起了一个主路径 CLI', end.kind === 'completed' && productSpawns.length === 1, { end: end.kind, spawns: productSpawns.map(spawnBrief) })
    h.check('G23 选的目录（runtime-cwd）是 CLI 的 cwd（起进程的 cwd 与 system/init 的 cwd），不是会话目录', productSpawns.length === 1 && productSpawns[0].cwd === '<run>' + runtimeCwd.slice(c.runDir.length) && initCwds.length === 1 && initCwds[0] === productSpawns[0].cwd,
      { spawnCwd: productSpawns[0]?.cwd ?? null, initCwds })
    h.check('产品：请求体里会话目录的路径只出现在 DSH 自己交来的内容里（次数不多于 DSH 请求里的）', productRecs.length === 1 && wireCwdCount <= dshCwdCount, { wireCwdCount, dshCwdCount, productDirs })
    h.check('产品：每个 Messages 请求体里都没有 DSH 没交来的工作目录夹具文字（CLI 自己没读）', productRecs.length >= 1 && Object.keys(added).length === 0, { added, fromDsh, hits: productScan.hits, requests: productRecs.length })
    h.check('产品：夹具里的钩子、MCP 服务器一个都没被执行（没有标志文件）', productFlags.length === 0, { productFlags })
    h.check('产品：CLI 没有写 <工作目录>/.claude/settings.local.json、没有往 HOME 的 .config/git/ignore 加行，runtime-cwd 下也没有 .claude/settings.local.json',
      !cwdWrites.changed.includes('.claude/settings.local.json') && !cwdWrites.added.includes('.claude/settings.local.json') && !gitIgnoreChanged && !runtimeWrites.added.includes('.claude/settings.local.json'),
      { cwdWrites, runtimeWrites, gitIgnoreChanged })
    h.check('对照：跑完一轮，请求体里有 DSH 不读、只有 CLI 会读的夹具文字（.claude/CLAUDE.md 或 rules，夹具在这个目录上确实会被读到）', how === 'result' && controlRecs.length >= 1 && Object.keys(controlScan.hits).some((k) => !fromDsh.includes(k)), { how, requests: controlRecs.length, hits: controlScan.hits, fromDsh })
    h.evidence('observations', { gitOk, productScan, productDirs, fromDsh, added, wireCwdCount, dshCwdCount, productFlags, cwdWrites, runtimeWrites, gitIgnoreChanged, controlScan, controlFlags, controlWrites, controlMessages: controlMessages.slice(0, 12), how })
    return { productHits: Object.keys(productScan.hits).length, controlHits: Object.keys(controlScan.hits) }
  } finally {
    if (slotJsonBefore === null) rmSync(slotJson, { force: true })
    else writeFileSync(slotJson, slotJsonBefore)
    rmSync(CWD, { recursive: true, force: true })
  }
}
