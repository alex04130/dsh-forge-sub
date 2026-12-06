// kd-load（第 12 步，4.7 表第一行，连带 kd-fetch-ua 与「载入自查在 DSH 里的结论」）：本模块从提交来、link 进测试 profile，不装任何东西。
//   - 本模块的 package.json：两个可选 peer、确切版本；副本里没有 node_modules。
//   - 插件自己的载入（plugin.js 加载时 loadDshPi）：describe() 的告警里没有 forge-kimi 那一句（载入中、不可用、自查告警、拒绝计数都没有），
//     日志里没有 forge-kimi 的告警行。载入自查（第 5、6 条与 S2–S7）在插件里过了才会这样；不过时 describe() 写「forge-kimi 不可用：…」。
//   - 实验在同一个 DSH 进程里再调一次副本里的 loadDshPi（同一个文件、同一个模块实例）：ok、两个版本、没有告警、计数全 0、实例还没建。
//   - 位置：插件自己的判定（checkLoaded 第 3a、3b 条）就是三个说明符的真实路径不在插件目录下、在从 process.argv[1] 找到的安装根的
//     node_modules 下；另看平常的 Node 解析从插件目录找不找得到这两个包（找不到才说明只有 DSH 的 peer 拦截给了它们）。
//   - 正式内层「第一次用到才建」：v8.queryObjects 数进程里活着的 PiAiAdapter（会先 GC），forge-kimi 第一次用之前、之后各数一次。
//   - kd-fetch-ua：本模块自己读额度（GET /coding/v1/usages）时线上的头：user-agent 是 node，没有 DSH 的名字，也没有本插件的名字。
//   - 沙箱：主人的厂商 CLI 目录（meta.sandbox 盖的，real-lib.mjs 的 OWNER_COVERS）在 DSH 进程里看是空 tmpfs 或不存在；本模块盘点到的
//     claude、agy 账号是 0 个（没有起主人的 agy、Claude Code 的路）。
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import {
  SANDBOX, PROFILE, ENV, MODULE_DIR, ROUTE, BUILTIN, KEYS, startUpstream, installRedirect, prepare, kimiWarnings, turnOn, installRoot, installedParts,
  moduleFile, liveCount, registeredAdapter, headerOf, maskedHeaders, ownerCoversView,
} from './real-lib.mjs'

export const meta = {
  id: 'kd-load',
  item: '4.7 kd-load / kd-fetch-ua / 载入自查',
  title: '真模块：两个可选 peer 解析到 DSH 安装里、不在插件目录下；载入自查在 DSH 里过、没有告警；正式内层第一次用到才建；读额度的那一读线上是 user-agent: node',
  timeoutMs: 150_000,
  profile: PROFILE,
  env: ENV,
  // 主人的厂商 CLI 目录各盖一层空 tmpfs（real-lib.mjs 的 OWNER_COVERS）
  sandbox: SANDBOX,
}

export async function run(h) {
  const data = {}
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  const redirect = installRedirect()
  h.defer(() => redirect.restore())
  const install = installRoot()
  const parts = await installedParts(install.root)
  // 进程里活着的 PiAiAdapter（forge-kimi 还没用过）：DSH 自带 llm-pi-ai 那一个，加上本模块的正式内层（应当还没建）。
  // 每次数都先做一次完整 GC；连数几次，直到两次相同（刚载入时可能还有没收掉的临时对象，比如载入自查那个临时池的实例）。
  const settledCount = async () => {
    const seq = [liveCount(parts.PiAiAdapter)]
    for (let i = 0; i < 10; i++) { await h.sleep(300); seq.push(liveCount(parts.PiAiAdapter)); if (seq.at(-1) === seq.at(-2)) break }
    return { seq, value: seq.at(-1) }
  }
  data.liveAtStart = await settledCount()

  // ── 本模块的副本 ──
  const pkg = JSON.parse(readFileSync(join(MODULE_DIR, 'package.json'), 'utf8'))
  data.module = {
    commit: existsSync(join(MODULE_DIR, '..', 'module.commit')) ? readFileSync(join(MODULE_DIR, '..', 'module.commit'), 'utf8').trim() : null,
    peerDependencies: pkg.peerDependencies ?? null,
    peerDependenciesMeta: pkg.peerDependenciesMeta ?? null,
    dependencies: pkg.dependencies ?? null,
    hasNodeModules: existsSync(join(MODULE_DIR, 'node_modules')),
  }
  const installedVersions = {
    dshPi: JSON.parse(readFileSync(join(parts.nm, '@deepseek-ai', 'dsh-llm-pi-ai', 'package.json'), 'utf8')).version,
    piAi: JSON.parse(readFileSync(join(parts.nm, '@earendil-works', 'pi-ai', 'package.json'), 'utf8')).version,
  }
  data.installedVersions = installedVersions
  // DSH 进程里从插件目录按名字解析这两个包（经 DSH 装的解析钩子；CommonJS 的解析，pi-ai 的子路径只给 import 条件，require 解析不了）
  const plainRequire = createRequire(join(MODULE_DIR, 'providers', 'kimi', 'dsh-pi.js'))
  data.plainResolution = {}
  for (const spec of ['@deepseek-ai/dsh-llm-pi-ai', '@earendil-works/pi-ai/providers/kimi-coding']) {
    try { data.plainResolution[spec] = { resolved: plainRequire.resolve(spec) } } catch (error) { data.plainResolution[spec] = { error: String(error?.code ?? error?.message ?? error) } }
  }

  // ── 插件自己的载入：describe() 的告警，日志 ──
  const f = await prepare(h, { autoSwitch: false })
  let warnings = await kimiWarnings(f)
  for (let i = 0; i < 50 && warnings.some((w) => w.includes('载入中')); i++) { await h.sleep(100); warnings = await kimiWarnings(f) }
  data.describeWarnings = warnings
  // 沙箱里主人的厂商 CLI 目录，与本模块盘点到的官方 runtime 账号（prepare 已经盘点过一次：发现在那时跑过）
  data.ownerCovers = ownerCoversView()
  const inventory = await f.inventory()
  data.runtimeAccounts = (inventory.providers ?? []).filter((p) => p.id === 'claude' || p.id === 'agy').map((p) => ({ id: p.id, accounts: (p.accounts ?? []).length }))
  const logDir = h.layout.logs
  data.logLines = []
  for (const file of readdirSync(logDir)) {
    for (const line of readFileSync(join(logDir, file), 'utf8').split('\n')) if (/forge-kimi|forge-subscription/.test(line)) data.logLines.push({ file, line: line.slice(0, 400) })
  }

  // ── 实验自己再调一次副本里的 loadDshPi（同一个模块实例） ──
  const dshPi = await moduleFile('providers/kimi/dsh-pi.js')
  const logged = []
  const state = await dshPi.loadDshPi({ fetch: () => globalThis.fetch, logger: { warn: (...a) => logged.push(a.map(String).join(' ')) } })
  data.ownLoad = state.ok ? { ok: true, versions: state.versions, warnings: state.warnings, stats: state.stats() } : { ok: false, reason: state.reason }
  data.ownLoadLogged = logged

  // ── 和按安装路径直接 import 的比；DSH 自带 kimi-coding 登记的适配器 ──
  const builtin = registeredAdapter(h, BUILTIN)
  data.builtin = { registered: builtin !== null, instanceOfInstalledClass: builtin === null ? null : builtin instanceof parts.PiAiAdapter, className: builtin?.constructor?.name ?? null }
  data.forgeKimiRegistered = h.service('llm').listProviders().some((p) => p.id === ROUTE)
  data.install = { entry: install.entry, root: install.root }

  // ── 正式内层第一次用到才建 ──
  up.setPlan(({ keyLabel }) => ({ ok: { text: `load ok (${keyLabel})` } }))
  data.liveBeforeUse = await settledCount()
  const t1 = await turnOn(h, ROUTE, 'kd-load: first use')
  data.liveAfterFirstUse = liveCount(parts.PiAiAdapter)
  const t2 = await turnOn(h, ROUTE, 'kd-load: second use')
  data.liveAfterSecondUse = liveCount(parts.PiAiAdapter)
  data.turns = [t1.endReason, t2.endReason]
  data.upstreamKeys = up.records.map((r) => r.keyLabel)
  data.warningsAfterUse = await kimiWarnings(f)

  // ── kd-fetch-ua：本模块读额度 ──
  const usagesBefore = up.usageRecords.length
  let refreshed
  try { refreshed = await f.api.refresh({ provider: 'kimi' }) } catch (error) { refreshed = { error: String(error?.message ?? error) } }
  const reads = up.usageRecords.slice(usagesBefore)
  data.fetchUa = {
    refreshed: refreshed?.error ?? { refreshed: refreshed?.refreshed?.length ?? null, failures: refreshed?.failures ?? null },
    reads: reads.map((r) => ({ keyLabel: r.keyLabel, url: r.url, headersVerbatim: maskedHeaders(r) })),
    redirect: redirect.seen,
  }
  h.evidence('kd-load', data)

  const pinned = data.module.peerDependencies
  h.check('本模块的 package.json：两个可选 peer、确切版本（与 DSH 装着的相同），没有 dependencies；副本里没有 node_modules',
    pinned?.['@deepseek-ai/dsh-llm-pi-ai'] === installedVersions.dshPi && pinned?.['@earendil-works/pi-ai'] === installedVersions.piAi
      && data.module.peerDependenciesMeta?.['@deepseek-ai/dsh-llm-pi-ai']?.optional === true && data.module.peerDependenciesMeta?.['@earendil-works/pi-ai']?.optional === true
      && data.module.dependencies === null && data.module.hasNodeModules === false, { module: data.module, installedVersions })
  const dshPiResolved = data.plainResolution['@deepseek-ai/dsh-llm-pi-ai']?.resolved ?? ''
  h.check('DSH 进程里从插件目录按名字解析 @deepseek-ai/dsh-llm-pi-ai：落在从 process.argv[1] 找到的安装根的 node_modules 下，不在插件目录下（插件目录里没有 node_modules）',
    install.root !== null && dshPiResolved.startsWith(join(install.root, 'node_modules') + '/') && !dshPiResolved.startsWith(MODULE_DIR + '/'), { plainResolution: data.plainResolution, installRoot: install.root })
  h.check('插件自己的载入：describe() 的告警里没有 forge-kimi 那一句（没有「载入中」「不可用」、自查告警、拒绝计数）；日志里没有 forge-kimi 的告警行',
    data.describeWarnings.length === 0 && !data.logLines.some((l) => /forge-kimi/.test(l.line)), { describeWarnings: data.describeWarnings, logLines: data.logLines })
  // check 名里的「S2–S6」是 e605f0a 加 S7 之前起的名字：载入自查现在是 S2–S7（dsh-pi.js 的 selfCheck），这条照样连 S7 一起查（ownLoad.ok 要整段自查都过）。
  // 名字不改：evidence/ 里 kd-load 的 check 名就是这一句，改了就和已提交的证据对不上。
  h.check('同一个 DSH 进程里再调一次副本里的 loadDshPi：ok，版本是 DSH 装着的两个，没有告警（位置判定 3a、3b 与版本核对都过），载入自查（第 5、6 条与 S2–S6）过，计数全 0、实例还没建',
    data.ownLoad.ok === true && data.ownLoad.versions.dshPi === installedVersions.dshPi && data.ownLoad.versions.piAi === installedVersions.piAi && data.ownLoad.warnings.length === 0
      && data.ownLoad.stats.constructions === 0 && data.ownLoad.stats.openStreamContexts === 0 && Object.keys(data.ownLoad.stats.refused).length === 0 && logged.length === 0, { ownLoad: data.ownLoad, logged })
  h.check('DSH 自带 kimi-coding 登记的适配器是按安装路径 import 的 PiAiAdapter 的实例；forge-kimi 登记着',
    data.builtin.instanceOfInstalledClass === true && data.forgeKimiRegistered === true, { builtin: data.builtin, forgeKimiRegistered: data.forgeKimiRegistered })
  h.check('正式内层第一次用到才建：forge-kimi 用之前（数稳之后）活着的 PiAiAdapter 只有 1 个（就是自带 kimi-coding 那一个），第一轮之后 2 个，第二轮之后还是 2 个；两轮都完成、上游都是 A',
    data.liveBeforeUse.value === 1 && data.liveAfterFirstUse === 2 && data.liveAfterSecondUse === 2
      && data.turns.every((e) => e.kind === 'completed') && JSON.stringify(data.upstreamKeys) === '["A","A"]',
    { liveAtStart: data.liveAtStart, liveBeforeUse: data.liveBeforeUse, liveAfterFirstUse: data.liveAfterFirstUse, liveAfterSecondUse: data.liveAfterSecondUse, turns: data.turns, upstreamKeys: data.upstreamKeys })
  const uas = reads.map((r) => headerOf(r, 'user-agent'))
  h.check('kd-fetch-ua：本模块读额度两把 key 各一次，线上 user-agent 是 node，没有 deepseek-harness、也没有本插件的名字',
    reads.length === 2 && uas.every((ua) => ua === 'node') && reads.every((r) => { const text = JSON.stringify(maskedHeaders(r)); return !text.includes('deepseek-harness') && !/forge|subscription/i.test(text) }),
    data.fetchUa)
  h.check('沙箱：主人的厂商 CLI 目录（~/.claude、~/.codex、~/.gemini、~/.local/bin、~/node_modules 等，meta.sandbox 盖的）在 DSH 进程里不是不存在就是空的 tmpfs；本模块盘点到的 claude、agy 账号都是 0 个',
    data.ownerCovers.every((c) => !c.exists || (c.fstype === 'tmpfs' && c.entries === 0)) && data.runtimeAccounts.length === 2 && data.runtimeAccounts.every((p) => p.accounts === 0),
    { ownerCovers: data.ownerCovers, runtimeAccounts: data.runtimeAccounts })
  h.note(`活着的 PiAiAdapter：开始时 ${JSON.stringify(data.liveAtStart.seq)}，用之前 ${JSON.stringify(data.liveBeforeUse.seq)}，第一轮后 ${JSON.stringify(data.liveAfterFirstUse)}，第二轮后 ${JSON.stringify(data.liveAfterSecondUse)}；安装根 ${install.root}`)
  void KEYS
}
