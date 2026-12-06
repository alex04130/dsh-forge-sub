// E1(a)(b)(c)：种入的两种落法与全新会话。
//   (a) sessionStore + resume（方案说的丙）：SDK 在 $TMPDIR/claude-resume-* 下物化种子并复制账号目录的凭据——位置、权限、
//       里面有没有刷新 token、CLI 的配置目录指向哪、关后删没删、账号目录被不被改。
//   (b) 乙：种子按 CLI 的行格式写进 <账号目录>/projects/forge-bridge-<实例 id>/<uuid>.jsonl，CLAUDE_CODE_PROJECT_DIR_NAME 指过去，
//       不带 sessionStore 地 resume——续不续得上；假上游看到的模型输入与 (a) 逐字节比；关后删 <uuid>.jsonl 与 <uuid>/，账号目录还剩什么。
//   (c) 全新会话（不 resume）在账号目录留下什么：设 CLAUDE_CODE_PROJECT_DIR_NAME 与不设各一次。
// 每个请求体都顺带扫 E1(d) 的夹具标记。
//
// --args '{"acct": "login"|"token"}'
//   login：账号目录里放夹具 .credentials.json（订阅登录那条路），子进程环境不给 CLAUDE_CODE_OAUTH_TOKEN
//   token：账号目录里没有 .credentials.json，凭据走环境 CLAUDE_CODE_OAUTH_TOKEN（长期 token 账号）
import { mkdirSync, writeFileSync, readdirSync, statSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID, randomBytes } from 'node:crypto'

export const meta = { id: 'e1-seed', title: 'E1(a)(b)(c)：sessionStore 续用、种子写进账号目录、全新会话留下什么' }

const LOOKUP = { name: 'lookup', description: 'Look up a bench value by key.', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } }
const FOLLOW_UP = 'And what is the bench value for beta?'

export async function run(b) {
  const L = await import(new URL('./lib/e1-common.mjs', import.meta.url))
  const acctKind = b.args.acct ?? 'login'
  const login = acctKind === 'login'
  const projDir = `forge-bridge-${randomBytes(4).toString('hex')}`
  const flags = L.flagsDir(b.runDir)
  const cwd = L.fixtureDir('cwd')
  L.writeWorkDir(cwd, { flags })
  const cwdKey = L.projectKeyOf(cwd)
  const mkAcct = (name) => L.writeAccountDir(L.fixtureDir(name), { login, memoryKeys: [cwdKey, projDir], cwd, projectEntry: false, flags })
  const acctA = mkAcct('acct-a')
  const acctB = mkAcct('acct-b')
  const acctC = mkAcct('acct-c')
  const acctD = mkAcct('acct-d')
  const envBase = login ? { CLAUDE_CODE_OAUTH_TOKEN: undefined } : {}
  const tmpdir = process.env.TMPDIR
  const server = () => b.dshServer({ tools: [LOOKUP], onCall: async () => ({ content: [{ type: 'text', text: 'beta = 7' }] }) })

  let phase = 'a'
  b.upstream.script((req) => (b.hasTool('mcp__dsh__lookup')(req) ? { label: `${phase}-main`, text: phase.startsWith('c') ? 'Fresh answer.' : 'The bench value for beta is 7.' } : { label: `${phase}-other`, text: 'ok' }))

  async function closeAndWait(q, input) {
    input.end(); q.close()
    for (let i = 0; i < 80 && L.claudeProcs().length; i += 1) await b.sleep(50)
    return L.claudeProcs()
  }
  const initOf = (msgs) => msgs.find((m) => m.type === 'system' && m.subtype === 'init')
  const resultOf = (msgs) => msgs.find((m) => m.type === 'result')
  const resShape = (r) => (r ? { subtype: r.subtype, is_error: r.is_error, result: b.clip(r.result ?? '', 200, 60), errors: r.errors, terminal_reason: r.terminal_reason, num_turns: r.num_turns } : null)

  // ---------------- (a) sessionStore + resume
  const sidA = randomUUID()
  const storeLog = []
  const { store, appended } = L.memoryStore(new Map([[sidA, L.seedRows(sidA, cwd)]]), (ev, d) => storeLog.push({ ev, ...d }))
  const credA0 = L.credentialShape(join(acctA, '.credentials.json'))
  const snapA0 = L.snapshot(acctA)
  const tmpBeforeA = L.resumeTempDirs(tmpdir)
  const inA = b.input()
  const qa = b.sdk.query({ prompt: inA, options: b.options({ cwd, configDir: acctA, env: envBase, resume: sidA, sessionStore: store, mcpServers: { dsh: server() } }) })
  inA.push(b.user(FOLLOW_UP))
  const ra = await b.drain(qa, { timeoutMs: 90_000 })
  const pidsA = L.claudeProcs()
  const envA = pidsA.map((p) => L.procEnv(p))
  const tmpDuringA = L.resumeTempDirs(tmpdir)
  const leftA = await closeAndWait(qa, inA)
  await b.sleep(1500) // SDK 的清理回调在子进程退出之后才删目录
  const tmpAfterA = L.resumeTempDirs(tmpdir)
  const acctAChange = L.diffSnapshots(snapA0, L.snapshot(acctA))

  // ---------------- (b) 乙：种子写进账号目录，CLAUDE_CODE_PROJECT_DIR_NAME，resume，不给 sessionStore
  phase = 'b'
  const sidB = randomUUID()
  const seedDir = join(acctB, 'projects', projDir)
  mkdirSync(seedDir, { recursive: true })
  const seedFile = join(seedDir, `${sidB}.jsonl`)
  writeFileSync(seedFile, L.seedRows(sidB, cwd).map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 })
  const seedBytes = statSync(seedFile).size
  const snapB0 = L.snapshot(acctB)
  const inB = b.input()
  const qb = b.sdk.query({ prompt: inB, options: b.options({ cwd, configDir: acctB, env: { ...envBase, CLAUDE_CODE_PROJECT_DIR_NAME: projDir }, resume: sidB, mcpServers: { dsh: server() } }) })
  inB.push(b.user(FOLLOW_UP))
  const rb = await b.drain(qb, { timeoutMs: 90_000 })
  const pidsB = L.claudeProcs()
  const envB = pidsB.map((p) => L.procEnv(p))
  const tmpDuringB = L.resumeTempDirs(tmpdir)
  const leftB = await closeAndWait(qb, inB)
  await b.sleep(300)
  const seedDirAfterClose = readdirSync(seedDir).map((n) => { const st = statSync(join(seedDir, n)); return { name: n.replace(sidB, '<sid>'), kind: st.isDirectory() ? 'dir' : 'file', size: st.isDirectory() ? undefined : st.size } })
  const seedFileGrew = existsSync(seedFile) ? statSync(seedFile).size - seedBytes : null
  const snapB1 = L.snapshot(acctB)
  rmSync(seedFile, { force: true })
  rmSync(join(seedDir, sidB), { recursive: true, force: true })
  const snapB2 = L.snapshot(acctB)
  const acctBAfterRun = L.diffSnapshots(snapB0, snapB1)
  const acctBAfterDelete = L.diffSnapshots(snapB0, snapB2)
  const seedDirAfterDelete = existsSync(seedDir) ? readdirSync(seedDir) : null

  // ---------------- (b0) 对照：同样的种子放在 projects/<forge-bridge-id>/，但不设 CLAUDE_CODE_PROJECT_DIR_NAME——续不续得上
  // （续得上就说明 CLI 找种子不靠这个变量；这个变量管的只是往哪里写）
  phase = 'b0'
  const acctE = mkAcct('acct-e')
  const sidB0 = randomUUID()
  const seedDir0 = join(acctE, 'projects', projDir)
  mkdirSync(seedDir0, { recursive: true })
  writeFileSync(join(seedDir0, `${sidB0}.jsonl`), L.seedRows(sidB0, cwd).map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 })
  const snapE0 = L.snapshot(acctE)
  const inB0 = b.input()
  const qb0 = b.sdk.query({ prompt: inB0, options: b.options({ cwd, configDir: acctE, env: { ...envBase }, resume: sidB0, mcpServers: { dsh: server() } }) })
  inB0.push(b.user(FOLLOW_UP))
  const rb0 = await b.drain(qb0, { timeoutMs: 60_000 })
  const leftB0 = await closeAndWait(qb0, inB0)
  await b.sleep(300)
  const acctEChange = L.diffSnapshots(snapE0, L.snapshot(acctE))
  const anonB0 = (p) => p.split(sidB0).join('<sid>').replace(cwdKey, '<cwd-key>')

  // ---------------- (c) 全新会话：设 CLAUDE_CODE_PROJECT_DIR_NAME（c）与不设（c0）
  const fresh = async (name, acct, env) => {
    phase = name
    const snap0 = L.snapshot(acct)
    const input = b.input()
    const q = b.sdk.query({ prompt: input, options: b.options({ cwd, configDir: acct, env, mcpServers: { dsh: server() } }) })
    input.push(b.user('Say something fresh.'))
    const r = await b.drain(q, { timeoutMs: 90_000 })
    const left = await closeAndWait(q, input)
    await b.sleep(300)
    const init = initOf(r.messages)
    const sid = init?.session_id ?? null
    const d = L.diffSnapshots(snap0, L.snapshot(acct))
    const anon = (p) => (sid ? p.split(sid).join('<sid>') : p).replace(cwdKey, '<cwd-key>')
    return { how: r.how, result: resShape(resultOf(r.messages)), left, added: d.added.map(anon), changed: d.changed.map(anon), removed: d.removed.map(anon) }
  }
  const c = await fresh('c', acctC, { ...envBase, CLAUDE_CODE_PROJECT_DIR_NAME: projDir })
  const c0 = await fresh('c0', acctD, { ...envBase })

  // ---------------- 比较 (a) 与 (b) 的模型输入
  const recs = [...b.upstream.records].sort((x, y) => x.seq - y.seq)
  const mainA = recs.find((r) => r.outcome === 'answered:a-main')
  const mainB = recs.find((r) => r.outcome === 'answered:b-main')
  const mainB0 = recs.find((r) => r.outcome === 'answered:b0-main')
  const mia = mainA ? L.modelInput(b.resultsDir, mainA) : null
  const mib = mainB ? L.modelInput(b.resultsDir, mainB) : null
  const mib0 = mainB0 ? L.modelInput(b.resultsDir, mainB0) : null
  const same = (k) => Boolean(mia && mib && mia[k] === mib[k])
  const seededPrefix = (mi) => {
    const msgs = mi?.body?.messages ?? []
    const texts = msgs.map((m) => (typeof m.content === 'string' ? m.content : (m.content ?? []).map((c2) => c2.text ?? c2.type + (c2.tool_use_id ? `:${c2.tool_use_id}` : c2.id ? `:${c2.id}` : '')).join(' | ')))
    return { count: msgs.length, roles: msgs.map((m) => m.role), heads: texts.map((t) => b.clip(t, 120, 40)) }
  }
  const scan = L.scanBodies(b.resultsDir, recs.filter((r) => r.bodyFile))
  const leakedNonD3 = Object.keys(scan.leaked).filter((k) => k !== 'acctEmailLocal')

  // ---------------- 结论
  const credInTmp = tmpDuringA[0]?.credentials
  b.check('(a) 续上了：result success，主请求以种子历史开头（含种子里的 tool_use id）', ra.how === 'result' && resultOf(ra.messages)?.subtype === 'success' && Boolean(mia?.messages.includes('toolu_seed_e1_0001')), { how: ra.how, result: resShape(resultOf(ra.messages)), prefix: seededPrefix(mia) })
  b.check('(a) SDK 在 $TMPDIR 下建了一个 claude-resume-* 目录，CLI 的 CLAUDE_CONFIG_DIR 就是它', tmpBeforeA.length === 0 && tmpDuringA.length === 1 && envA.length === 1 && String(envA[0].CLAUDE_CONFIG_DIR).startsWith(`${tmpdir}/claude-resume-`), { tmpDuringA, cliEnv: envA })
  if (login) b.check('(a) 登录账号：临时目录里有 .credentials.json（0600），accessToken 是账号目录里那个，refreshToken 被删掉', credInTmp?.exists && credInTmp.mode === '600' && credInTmp.claudeAiOauth?.accessToken === 'fixture-value' && credInTmp.claudeAiOauth?.refreshToken === 'absent', { credentialsInTmp: credInTmp, accountDirCredentials: credA0 })
  else b.check('(a) 长期 token 账号（账号目录里没有 .credentials.json）：临时目录里也没有 .credentials.json', credInTmp && credInTmp.exists === false, { credentialsInTmp: credInTmp })
  b.check('(a) close() 后临时目录被删掉、没有残留进程', tmpAfterA.length === 0 && leftA.length === 0, { tmpAfterA, leftA })
  b.check('(a) 账号目录一字未改（SDK 只读它，CLI 写在临时目录里）', acctAChange.added.length === 0 && acctAChange.changed.length === 0 && acctAChange.removed.length === 0, acctAChange)
  b.check('(b) 续上了：result success，主请求以种子历史开头', rb.how === 'result' && resultOf(rb.messages)?.subtype === 'success' && Boolean(mib?.messages.includes('toolu_seed_e1_0001')), { how: rb.how, result: resShape(resultOf(rb.messages)), prefix: seededPrefix(mib) })
  b.check('(b) CLI 的 CLAUDE_CONFIG_DIR 是账号目录本身、CLAUDE_CODE_PROJECT_DIR_NAME 是 forge-bridge-<id>；$TMPDIR 下没有 claude-resume-*', envB.length === 1 && envB[0].CLAUDE_CONFIG_DIR === acctB && envB[0].CLAUDE_CODE_PROJECT_DIR_NAME === projDir && tmpDuringB.length === 0, { cliEnv: envB, tmpDuringB })
  b.check('(b) 模型输入与 (a) 逐字节相同：messages', same('messages'), same('messages') ? { bytes: mia.messages.length } : L.firstDiff(mia?.messages ?? '', mib?.messages ?? ''))
  b.check('(b) 模型输入与 (a) 逐字节相同：system（去掉归属块）、tools、采样参数', same('system') && same('tools') && same('params'), { system: same('system') || L.firstDiff(mia?.system ?? '', mib?.system ?? ''), tools: same('tools') || L.firstDiff(mia?.tools ?? '', mib?.tools ?? ''), params: same('params') || L.firstDiff(mia?.params ?? '', mib?.params ?? '') })
  b.check('(b) CLI 把这次的转写接在 projects/forge-bridge-<id>/<uuid>.jsonl 后面，没有在 projects/<cwd 派生名>/ 下另写', seedFileGrew > 0 && !acctBAfterRun.added.some((p) => p.startsWith(`projects/${cwdKey}/`) && p.endsWith('.jsonl')), { seedFileGrewBytes: seedFileGrew, added: acctBAfterRun.added.map((p) => p.split(sidB).join('<sid>').replace(cwdKey, '<cwd-key>')) })
  b.check('(b) 删掉 <uuid>.jsonl 与 <uuid>/ 之后，账号目录里种子目录下不剩本次会话的文件', seedDirAfterDelete !== null && !seedDirAfterDelete.some((n) => n.includes(sidB)), { seedDirAfterClose, seedDirAfterDelete: seedDirAfterDelete?.map((n) => n.replace(sidB, '<sid>')) })
  b.check('(b) 关后没有残留进程', leftB.length === 0, { leftB })
  b.check('每个请求体里都没有 E1(d) 的夹具标记（账号邮箱除外，D3）', leakedNonD3.length === 0, { scanned: scan.scanned, leaked: scan.leaked })

  const anonB = (p) => p.split(sidB).join('<sid>').replace(cwdKey, '<cwd-key>')
  b.evidence('e1-seed', {
    acct: acctKind, projectDirName: '<forge-bridge-xxxxxxxx>', fixtureRoot: L.FIXTURE_ROOT,
    a: {
      storeLoadCalls: storeLog.map((s) => ({ ...s, projectKey: s.projectKey === cwdKey ? '<cwd-key>' : s.projectKey })),
      storeAppendedTypes: [...new Set(appended.map((e) => e.type))],
      tmpDirDuringRun: tmpDuringA.map((t) => ({ ...t, files: t.files.map((f) => ({ ...f, rel: f.rel.replace(sidA, '<sid>').replace(cwdKey, '<cwd-key>') })) })),
      cliEnv: envA.map((e) => ({ ...e, CLAUDE_CONFIG_DIR: e.CLAUDE_CONFIG_DIR?.replace(/claude-resume-[0-9a-f-]+/i, 'claude-resume-<random>') })),
      tmpDirAfterClose: tmpAfterA,
      accountDirCredentials: credA0,
      accountDirChange: acctAChange,
      result: resShape(resultOf(ra.messages)),
      sessionIdReported: initOf(ra.messages)?.session_id === sidA ? 'same as resume id' : 'different',
    },
    b: {
      seedFile: `projects/<forge-bridge-xxxxxxxx>/<sid>.jsonl (${seedBytes} bytes, 4 rows)`,
      cliEnv: envB,
      seedDirAfterClose, seedFileGrewBytes: seedFileGrew,
      accountDirAfterRun: { added: acctBAfterRun.added.map(anonB), changed: acctBAfterRun.changed.map(anonB), removed: acctBAfterRun.removed.map(anonB) },
      accountDirAfterDelete: { added: acctBAfterDelete.added.map(anonB), changed: acctBAfterDelete.changed.map(anonB), removed: acctBAfterDelete.removed.map(anonB) },
      seedDirAfterDelete: seedDirAfterDelete?.map(anonB),
      result: resShape(resultOf(rb.messages)),
      sessionIdReported: initOf(rb.messages)?.session_id === sidB ? 'same as resume id' : 'different',
    },
    compare: {
      mainRequestA: mainA ? { seq: mainA.seq, bytes: mainA.bodyBytes } : null, mainRequestB: mainB ? { seq: mainB.seq, bytes: mainB.bodyBytes } : null,
      messagesIdentical: same('messages'), systemIdenticalWithoutAttribution: same('system'), toolsIdentical: same('tools'), paramsIdentical: same('params'),
      attributionIdentical: Boolean(mia && mib && mia.attribution === mib.attribution), attributionA: mia?.attribution, attributionB: mib?.attribution,
      metadataKeys: mia?.metadataKeys,
      seededPrefixA: seededPrefix(mia),
    },
    b0: {
      what: '种子放在 projects/<forge-bridge-xxxxxxxx>/<sid>.jsonl，不设 CLAUDE_CODE_PROJECT_DIR_NAME 地 resume',
      how: rb0.how, result: resShape(resultOf(rb0.messages)), resumedWithSeed: Boolean(mib0?.messages.includes('toolu_seed_e1_0001')),
      mainRequest: mainB0 ? { seq: mainB0.seq, bytes: mainB0.bodyBytes } : null, seededPrefix: mib0 ? seededPrefix(mib0) : null,
      sessionIdReported: initOf(rb0.messages)?.session_id === sidB0 ? 'same as resume id' : (initOf(rb0.messages) ? 'different' : 'no init'),
      accountDirChange: { added: acctEChange.added.map(anonB0), changed: acctEChange.changed.map(anonB0), removed: acctEChange.removed.map(anonB0) },
      left: leftB0,
    },
    c: { withProjectDirName: c, withoutProjectDirName: c0 },
    upstream: recs.map((r) => ({ seq: r.seq, method: r.method, path: r.path, reqClass: r.reqClass, outcome: r.outcome, credential: r.credential ?? null, bodyBytes: r.bodyBytes })),
    bodiesScanned: scan.scanned, leakedIntoBodies: scan.leaked,
  })
}
