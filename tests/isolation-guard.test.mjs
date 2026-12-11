// 守门：起真插件入口（plugin.js 的 apply）与直接用官方 runtime 发现（providers/runtime/）的测试都先隔离，不找这台机器上的 agy、claude，
// 不载入官方 SDK。分类在 tests/isolation-guard.mjs（纯函数）；这里先用一张表测守门本身（每一种绕过的写法都要判不过，今天的写法都要过），
// 再拿它扫整个仓库：测试命令跑的文件、tests/ 下的 helper 与别的文件。键在不在之外也看值：commands 真指到别处、载入器与 spawn 真是假的。
// 表里的源码只是字符串，交给 judge 读，不载入、不运行；不碰网络，不起进程。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { judge, testScope } from './isolation-guard.mjs'

const ROOT = '/repo'
/** 表里的「仓库」：插件入口、官方 runtime 的三个模块、台子（isolateRuntimes 等）与 package.json。 */
const BASE = {
  'package.json': JSON.stringify({ name: '@forge/subscription', type: 'module', exports: { '.': './plugin.js', './client': './client/index.js' }, scripts: { test: 'tsc --noEmit && node --test tests/*.test.mjs' } }),
  'plugin.js': "import { createRuntimeProviders } from './providers/runtime/index.js'\nexport function apply(ctx, config) { createRuntimeProviders(config) }\n",
  'providers/runtime/index.js': 'export function createRuntimeProviders(options = {}) { return {} }\n',
  'providers/runtime/claude-sdk.js': "export async function loadClaudeSdk() { return await import('@anthropic-ai/claude-agent-sdk') }\nexport async function readClaudeSlot(options) { return (options.loadSdk ?? loadClaudeSdk)() }\nexport function parseClaudeModels(models) { return models }\n",
  'providers/runtime/login.js': 'export function agyLogin(options, update) {}\nexport function claudeAuthLogin(options, update) {}\n',
  'host/service.js': "import { DEFAULT_SLOT } from '../providers/runtime/index.js'\nexport function createService(deps) {}\n",
  'client/index.js': 'export default {}\n',
  'tests/kimi-harness.mjs': "export const NO_RUNTIME_COMMANDS = Object.freeze({ agy: '/nonexistent/agy', claude: '/nonexistent/claude' })\nexport const NO_CLAUDE_SDK = async () => { throw new Error('no') }\nexport function isolateRuntimes(dir) { return { commands: { ...NO_RUNTIME_COMMANDS }, restore() {} } }\n",
}

/** 拼一份测试文件：开头的 import，再加一条测试的函数体。 @param {string[]} head @param {string[]} body */
const testFile = (head, body) => ["import { test } from 'node:test'", ...head, '', "test('x', async (t) => {", ...body.map((line) => '  ' + line), '})', ''].join('\n')
const CTX = "const ctx = { get: () => undefined, provide() {}, effect() {}, emit() {}, on: () => () => {}, inject() {}, logger: () => ({ warn() {}, info() {} }) }"
const ISOLATE = ["import { isolateRuntimes } from './kimi-harness.mjs'"]
const ISOLATED = ['const dir = "/scratch/x"', 'const isolated = isolateRuntimes(dir)', 't.after(() => isolated.restore())', CTX]
/** 今天的写法（tests/kimi-plugin.test.mjs 那样）：import() 拿 apply、先 isolateRuntimes、apply 带 commands。 */
const LEGIT = testFile(ISOLATE, ["const { apply } = await import('../plugin.js')", ...ISOLATED, 'apply(ctx, { stateDir: dir, commands: isolated.commands })'])
/** 在今天的写法后面再加几行（绕过的那一处藏在一个合规的调用旁边）。 @param {string[]} lines */
const legitPlus = (lines) => testFile(ISOLATE, ["const { apply } = await import('../plugin.js')", ...ISOLATED, 'apply(ctx, { stateDir: dir, commands: isolated.commands })', ...lines])

/** 直接用 createRuntimeProviders 的文件头：它、台子的 NO_CLAUDE_SDK 与 NO_RUNTIME_COMMANDS。 */
const RUNTIME = ["import { createRuntimeProviders } from '../providers/runtime/index.js'", "import { NO_CLAUDE_SDK, NO_RUNTIME_COMMANDS } from './kimi-harness.mjs'"]
/** createRuntimeProviders 带上给的 commands（loadClaudeSdk 是 NO_CLAUDE_SDK），前面先写几行。 @param {string} commands @param {string[]} [lines] */
const providersWith = (commands, lines = []) => testFile(RUNTIME, [...lines, 'createRuntimeProviders({ commands: ' + commands + ', loadClaudeSdk: NO_CLAUDE_SDK })'])
/** 照今天的写法先 isolateRuntimes，apply 却带上给的 commands。 @param {string} commands @param {string[]} [lines] */
const applyWith = (commands, lines = []) => testFile(["import { isolateRuntimes, NO_RUNTIME_COMMANDS } from './kimi-harness.mjs'"], ["const { apply } = await import('../plugin.js')", ...ISOLATED, ...lines, 'apply(ctx, { stateDir: dir, commands: ' + commands + ' })'])

/** 那位独立检查者找到的写法：双引号的 import("../plugin.js")，不隔离，apply 不带 commands。实验时原样放进 tests/ 当一个新文件。 */
export const NEW_FILE_EVASION = testFile([], ['const { apply } = await import("../plugin.js")', 'const dir = "/scratch/x"', CTX, 'apply(ctx, { stateDir: dir })'])

/**
 * @typedef {{ name: string, files: Record<string, string>, red: boolean, expect?: RegExp, links?: string[], script?: string }} Case
 *   files：放进表里「仓库」的文件（相对根）；red：守门应当判不过；expect：不过的原因里应当有这一句
 */
/** @type {Case[]} */
const CASES = [
  // ── 今天的写法：都要过 ──
  { name: '今天的写法：await import(\'../plugin.js\') 解构 apply，先 isolateRuntimes，apply 带 commands', files: { 'tests/a.test.mjs': LEGIT }, red: false },
  {
    name: '今天的写法（kimi-grok）：helper 函数里 import 插件入口、apply(ctx, { stateDir, commands })，commands 是参数；测试里 isolateRuntimes',
    files: {
      'tests/a.test.mjs': testFile(ISOLATE, ['const isolated = isolateRuntimes("/scratch/x")', 'await loadPlugin("/scratch/x", isolated.commands)'])
        + ['async function loadPlugin(dir, commands) {', "  const { apply } = await import('../plugin.js')", '  ' + CTX, '  apply(ctx, { stateDir: dir, commands })', '}', ''].join('\n'),
    },
    red: false,
  },
  { name: '静态 import 与命名空间：import * as plugin、plugin.apply(ctx, { commands })', files: { 'tests/a.test.mjs': testFile(["import * as plugin from '../plugin.js'", ...ISOLATE], [...ISOLATED, 'plugin.apply(ctx, { stateDir: dir, commands: isolated.commands })']) }, red: false },
  {
    name: 'helper 原样再导出 apply，测试从 helper 拿、照样隔离、带 commands：过（helper 也照样判）',
    files: { 'tests/fakes/entry.js': "export { apply } from '../../plugin.js'\n", 'tests/a.test.mjs': testFile(["import { apply } from './fakes/entry.js'", ...ISOLATE], [...ISOLATED, 'apply(ctx, { stateDir: dir, commands: isolated.commands })']) },
    red: false,
  },
  { name: '只在注释里提到插件入口', files: { 'tests/a.test.mjs': testFile([], ['// 插件入口在 ../plugin.js（import("../plugin.js")），这里不载入它', '/* require("../plugin.js") */', 'const x = 1']) }, red: false },
  {
    name: '字符串里提到、但不是载入（kimi-dsh-pi 读插件入口的源码做静态检查）',
    files: { 'tests/a.test.mjs': testFile(["import { readFile } from 'node:fs/promises'"], ["const ROOT = new URL('../', import.meta.url)", "const files = ['providers/kimi/a.js', 'plugin.js']", 'for (const rel of files) await readFile(new URL(rel, ROOT), "utf8")', "t.diagnostic('看过 plugin.js 与 ../plugin.js')"]) },
    red: false,
  },
  {
    name: '起自己（als-semantics、kimi-dsh-pi 的 P14）、跑 git、Worker eval 一段 require("node:worker_threads")',
    files: {
      'tests/a.test.mjs': testFile(["import { spawn, execFileSync } from 'node:child_process'", "import { Worker } from 'node:worker_threads'", "import { fileURLToPath } from 'node:url'"], [
        'const file = fileURLToPath(import.meta.url)',
        "const child = spawn(process.execPath, ['--no-async-context-frame', '--test-reporter=tap', '--test-name-pattern=^P(2) ', file], { env: { ...process.env, CHILD: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })",
        "const BASELINE = 'c60dd0c'",
        "execFileSync('git', ['-C', fileURLToPath(new URL('../', import.meta.url)), 'show', BASELINE + ':package-lock.json'], { encoding: 'utf8' })",
        "const worker = new Worker('require(\"node:worker_threads\").parentPort.postMessage(\"go\")', { eval: true })",
      ]),
    },
    red: false,
  },
  {
    name: '不是 child_process 的 spawn、正则的 exec、Function.prototype：不算起代码',
    files: { 'tests/a.test.mjs': testFile([], ["const spawn = (command, args) => ({ command, args })", "spawn('agy', ['-p', '/usage'])", "const m = /x(\\d)/.exec('x1')", 'const f = Function.prototype', 'const ok = f instanceof Function']) },
    red: false,
  },
  {
    name: '直接用官方 runtime：createRuntimeProviders 带 commands 与 loadClaudeSdk（含 { ...NO_RUNTIME_COMMANDS, claude: process.execPath }）；readClaudeSlot 的选项由 const 箭头函数给出且带 loadSdk；agyLogin 带 spawn',
    files: {
      'tests/a.test.mjs': testFile([
        "import { createRuntimeProviders } from '../providers/runtime/index.js'",
        "import { readClaudeSlot } from '../providers/runtime/claude-sdk.js'",
        "import { agyLogin } from '../providers/runtime/login.js'",
        "import { NO_CLAUDE_SDK, NO_RUNTIME_COMMANDS } from './kimi-harness.mjs'",
      ], [
        'const a = createRuntimeProviders({ commands: NO_RUNTIME_COMMANDS, loadClaudeSdk: NO_CLAUDE_SDK })',
        'const b = createRuntimeProviders({ commands: { ...NO_RUNTIME_COMMANDS, claude: process.execPath }, loadClaudeSdk: NO_CLAUDE_SDK })',
        "const baseOptions = (sdk) => ({ configDir: null, env: {}, timeoutMs: 1000, loadSdk: async () => sdk })",
        'await readClaudeSlot(baseOptions(null))',
        'await readClaudeSlot({ ...baseOptions(null), timeoutMs: 30 })',
        "agyLogin({ command: '/bin/agy', env: {}, home: null, spawn: () => ({}) }, () => {})",
      ]),
    },
    red: false,
  },
  {
    name: '今天的写法（login.test）：本文件的 fakeChild() 回 { child, spawn }，spawn: fake.spawn；Object.assign 写别的键',
    files: {
      'tests/a.test.mjs': testFile(["import { agyLogin, claudeAuthLogin } from '../providers/runtime/login.js'"], [
        'const fake = fakeChild()',
        "agyLogin({ command: 'agy', env: {}, home: null, spawn: fake.spawn }, () => {})",
        "claudeAuthLogin({ command: 'claude', env: {}, configDir: null, spawn: fakeChild().spawn }, () => {})",
        "const error = Object.assign(new Error('x'), { code: 'ENOENT' })",
      ]) + ['function fakeChild() {', '  const child = { stdin: null }', '  const seen = {}', '  const spawn = (command, args, options) => { Object.assign(seen, { command, args, env: options.env }); return child }', '  child.kill = (signal) => { child.killed = signal; return true }', '  return { child, spawn, seen }', '}', ''].join('\n'),
    },
    red: false,
  },
  {
    name: '今天的写法（runtime-providers）：loadClaudeSdk: async () => sdk、{ agy: /nonexistent/…, claude: process.execPath }、isolateRuntimes 回的 commands、命名空间取台子；只用 claude-sdk.js 的解析函数',
    files: {
      'tests/a.test.mjs': testFile([...RUNTIME, "import * as h from './kimi-harness.mjs'", "import { parseClaudeModels } from '../providers/runtime/claude-sdk.js'"], [
        'const sdk = { query: () => ({}) }',
        "const workDir = '/scratch/x/cwd'",
        "createRuntimeProviders({ env: { PATH: '/bin' }, workDir, commands: NO_RUNTIME_COMMANDS, loadClaudeSdk: async () => sdk })",
        "const AGY = '/nonexistent/agy'",
        'createRuntimeProviders({ commands: { agy: AGY, claude: process.execPath }, loadClaudeSdk: NO_CLAUDE_SDK })',
        'createRuntimeProviders({ commands: { ...NO_RUNTIME_COMMANDS, agy: NO_RUNTIME_COMMANDS.agy, kimi: "/opt/kimi" }, loadClaudeSdk: h.NO_CLAUDE_SDK })',
        'const isolated = h.isolateRuntimes("/scratch/x")',
        'createRuntimeProviders({ commands: isolated.commands, loadClaudeSdk: NO_CLAUDE_SDK })',
        'createRuntimeProviders({ commands: { ...h.NO_RUNTIME_COMMANDS }, loadClaudeSdk: NO_CLAUDE_SDK })',
        'parseClaudeModels([])',
      ]),
    },
    red: false,
  },
  {
    name: '今天的写法的变体：const 箭头函数 start(commands) 里 apply，每一处调用都传 isolateRuntimes 回的 commands；选项由本文件函数给出',
    files: {
      'tests/a.test.mjs': testFile(ISOLATE, [
        "const { apply } = await import('../plugin.js')",
        ...ISOLATED,
        'const options = (commands) => ({ stateDir: dir, commands })',
        'const start = (commands) => apply(ctx, options(commands))',
        'start(isolated.commands)',
        'start(isolateRuntimes("/scratch/y").commands)',
      ]),
    },
    red: false,
  },
  {
    name: '订阅桥（B11）：apply 的选项写了 bridge，第三个参数带台子的 NO_CLAUDE_SDK 或本文件写的函数：过',
    files: {
      'tests/a.test.mjs': testFile(["import { isolateRuntimes, NO_CLAUDE_SDK } from './kimi-harness.mjs'"], [
        "const { apply } = await import('../plugin.js')", ...ISOLATED,
        'apply(ctx, { stateDir: dir, commands: isolated.commands, bridge: { claude: { enabled: true } } }, { loadClaudeSdk: NO_CLAUDE_SDK })',
        'apply(ctx, { stateDir: dir, commands: isolated.commands, bridge: { claude: { enabled: true } } }, { loadClaudeSdk: async () => ({}) })',
      ]),
    },
    red: false,
  },

  // ── 绕过的写法：都要判不过 ──
  {
    name: '订阅桥（B11）：apply 的选项写了 bridge，没给第三个参数',
    files: { 'tests/a.test.mjs': legitPlus(['apply(ctx, { stateDir: dir, commands: isolated.commands, bridge: { claude: { enabled: true } } })']) },
    red: true,
    expect: /写了 bridge，第三个参数却没带 loadClaudeSdk/,
  },
  {
    name: '订阅桥（B11）：apply 的选项写了 bridge，第三个参数的 loadClaudeSdk 是 undefined',
    files: { 'tests/a.test.mjs': legitPlus(['apply(ctx, { stateDir: dir, commands: isolated.commands, bridge: {} }, { loadClaudeSdk: undefined })']) },
    red: true,
    expect: /apply 第三个参数的 loadClaudeSdk/,
  },
  {
    name: '订阅桥：第三个参数另带只给桥的 loadBridgeSdk，两个都是本文件写的函数（route-names 的 G34 这样写）',
    files: { 'tests/a.test.mjs': legitPlus(["apply(ctx, { stateDir: dir, commands: isolated.commands, bridge: {} }, { loadClaudeSdk: async () => { throw new Error('x') }, loadBridgeSdk: async () => { throw new Error('y') } })"]) },
    red: false,
  },
  {
    name: '订阅桥：第三个参数的 loadBridgeSdk 是 undefined（桥落到 loadClaudeSdk 还好，写出来就要是假的）',
    files: { 'tests/a.test.mjs': legitPlus(['apply(ctx, { stateDir: dir, commands: isolated.commands, bridge: {} }, { loadClaudeSdk: async () => ({}), loadBridgeSdk: undefined })']) },
    red: true,
    expect: /apply 第三个参数的 loadBridgeSdk：是 undefined/,
  },
  {
    name: '订阅桥：第三个参数的 loadBridgeSdk 从别的文件拿来',
    files: {
      'tests/a.test.mjs': testFile([...ISOLATE, "import { loadSdk } from './fakes/other.mjs'"], ["const { apply } = await import('../plugin.js')", ...ISOLATED, 'apply(ctx, { stateDir: dir, commands: isolated.commands, bridge: {} }, { loadClaudeSdk: async () => ({}), loadBridgeSdk: loadSdk })']),
      'tests/fakes/other.mjs': 'export const loadSdk = async () => ({})\n',
    },
    red: true,
    expect: /apply 第三个参数的 loadBridgeSdk/,
  },
  {
    name: '订阅桥：第三个参数带了假的 loadClaudeSdk，又展开一个读不出的对象（可能藏着 loadBridgeSdk）',
    files: { 'tests/a.test.mjs': legitPlus(['const go = (deps) => apply(ctx, { stateDir: dir, commands: isolated.commands, bridge: {} }, { loadClaudeSdk: async () => ({}), ...deps })', 'go({})']) },
    red: true,
    expect: /认不出 apply 第三个参数里有没有 loadBridgeSdk/,
  },
  {
    name: '订阅桥（B11）：apply 的选项读不出来（展开），就要第三个参数带假的加载器',
    files: { 'tests/a.test.mjs': legitPlus(['const go = (options) => apply(ctx, { commands: isolated.commands, ...options })', 'go({ bridge: {} })']) },
    red: true,
    expect: /认不出 apply 的选项里有没有 bridge/,
  },
  { name: '新文件：双引号 import("../plugin.js")，不隔离，apply 不带 commands', files: { 'tests/evasion.test.mjs': NEW_FILE_EVASION }, red: true, expect: /没有调 tests\/kimi-harness\.mjs 的 isolateRuntimes/ },
  { name: '模板字符串 import(`../plugin.js`)', files: { 'tests/a.test.mjs': testFile([], ['const { apply } = await import(`../plugin.js`)', CTX, 'apply(ctx, { stateDir: "/x" })']) }, red: true, expect: /apply 没带 commands/ },
  { name: '静态 import，双引号', files: { 'tests/a.test.mjs': testFile(['import { apply } from "../plugin.js"'], [CTX, 'apply(ctx, { stateDir: "/x" })']) }, red: true, expect: /isolateRuntimes/ },
  { name: "路径写成 './../plugin.js'", files: { 'tests/a.test.mjs': testFile([], ["const { apply } = await import('./../plugin.js')", CTX, 'apply(ctx, {})']) }, red: true, expect: /apply 没带 commands/ },
  { name: "new URL('../plugin.js', import.meta.url)", files: { 'tests/a.test.mjs': testFile([], ["const { apply } = await import(new URL('../plugin.js', import.meta.url))", CTX, 'apply(ctx, {})']) }, red: true, expect: /isolateRuntimes/ },
  { name: "pathToFileURL(join(import.meta.dirname, '..', 'plugin.js')).href", files: { 'tests/a.test.mjs': testFile(["import { join } from 'node:path'", "import { pathToFileURL } from 'node:url'"], ["const { apply } = await import(pathToFileURL(join(import.meta.dirname, '..', 'plugin.js')).href)", CTX, 'apply(ctx, {})']) }, red: true, expect: /isolateRuntimes/ },
  { name: "拼起来的 '../plu' + 'gin.js'", files: { 'tests/a.test.mjs': testFile([], ["const NAME = 'gin.js'", "const { apply } = await import('../plu' + NAME)", CTX, 'apply(ctx, {})']) }, red: true, expect: /isolateRuntimes/ },
  { name: '本包自己的名字 @forge/subscription（exports 的 "."）', files: { 'tests/a.test.mjs': testFile([], ["const { apply } = await import('@forge/subscription')", CTX, 'apply(ctx, {})']) }, red: true, expect: /isolateRuntimes/ },
  { name: "createRequire 出来的 require('../plugin.js')", files: { 'tests/a.test.mjs': testFile(["import { createRequire } from 'node:module'"], ['const require = createRequire(import.meta.url)', "const { apply } = require('../plugin.js')", CTX, 'apply(ctx, {})']) }, red: true, expect: /isolateRuntimes/ },
  { name: "createRequire(import.meta.url)('../plugin')：不写扩展名", files: { 'tests/a.test.mjs': testFile(["import { createRequire } from 'node:module'"], ["const { apply } = createRequire(import.meta.url)('../plugin')", CTX, 'apply(ctx, {})']) }, red: true, expect: /isolateRuntimes/ },
  { name: "require('..')：包目录（入口就是 plugin.js）", files: { 'tests/a.cjs': "const { apply } = require('..')\napply({}, {})\n", 'tests/a.test.mjs': testFile([], ["await import('./a.cjs')"]) }, red: true, expect: /isolateRuntimes|apply 没带 commands/ },
  { name: 'helper 原样再导出（export { apply } from），测试从 helper 拿、不隔离', files: { 'tests/fakes/entry.js': "export { apply } from '../../plugin.js'\n", 'tests/a.test.mjs': testFile(["import { apply } from './fakes/entry.js'"], [CTX, 'apply(ctx, { stateDir: "/x" })']) }, red: true, expect: /apply 没带 commands/ },
  { name: 'helper import 之后 export { apply }', files: { 'tests/helper.mjs': "import { apply } from '../plugin.js'\nexport { apply }\n", 'tests/a.test.mjs': testFile(['import { apply } from "./helper.mjs"', ...ISOLATE], [...ISOLATED, 'apply(ctx, { stateDir: dir })']) }, red: true, expect: /apply 没带 commands/ },
  { name: 'helper export * from，测试用命名空间', files: { 'tests/helper.mjs': "export * from '../plugin.js'\n", 'tests/a.test.mjs': testFile(['import * as h from "./helper.mjs"', ...ISOLATE], [...ISOLATED, 'h.apply(ctx, { stateDir: dir })']) }, red: true, expect: /apply 没带 commands/ },
  { name: 'helper 改名再导出（export { apply as start } from）', files: { 'tests/helper.mjs': "export { apply as start } from '../plugin.js'\n", 'tests/a.test.mjs': testFile(['import { start } from "./helper.mjs"', ...ISOLATE], [...ISOLATED, 'start(ctx, { stateDir: dir, commands: isolated.commands })']) }, red: true, expect: /改名再导出/ },
  {
    name: 'helper 里起插件入口（自己隔离、带 commands），测试文件只调 helper、自己没调 isolateRuntimes：认不出，算不过',
    files: {
      'tests/helper.mjs': ["import { isolateRuntimes } from './kimi-harness.mjs'", 'export async function start(dir) {', "  const { apply } = await import('../plugin.js')", '  const isolated = isolateRuntimes(dir)', '  ' + CTX, '  apply(ctx, { stateDir: dir, commands: isolated.commands })', '}', ''].join('\n'),
      'tests/a.test.mjs': testFile(["import { start } from './helper.mjs'"], ['await start("/scratch/x")']),
    },
    red: true,
    expect: /没有调 tests\/kimi-harness\.mjs 的 isolateRuntimes/,
  },
  { name: '嵌套花括号：一处合规的 apply 旁边，另一处 apply(ctx, { …, extra: { a: 1 } }) 不带 commands', files: { 'tests/a.test.mjs': legitPlus(['apply(ctx, { stateDir: dir, extra: { a: 1 } })']) }, red: true, expect: /apply 没带 commands/ },
  { name: '第一个参数不叫 ctx：apply(context, { stateDir })', files: { 'tests/a.test.mjs': legitPlus(['const context = ctx', 'apply(context, { stateDir: dir })']) }, red: true, expect: /apply 没带 commands/ },
  { name: '解构时改名：const { apply: start } = await import(…)', files: { 'tests/a.test.mjs': legitPlus(["const { apply: start } = await import('../plugin.js')", 'start(ctx, { stateDir: dir })']) }, red: true, expect: /改名成 start/ },
  { name: '把 apply 当值传走', files: { 'tests/a.test.mjs': legitPlus(['const run = (fn) => fn(ctx, {})', 'run(apply)']) }, red: true, expect: /认不出 apply 拿去做什么/ },
  { name: 'apply 的选项读不出来（参数）：认不出', files: { 'tests/a.test.mjs': legitPlus(['const go = (options) => apply(ctx, options)', 'go({ stateDir: dir })']) }, red: true, expect: /认不出 apply 的选项里有没有 commands/ },
  { name: 'apply 的选项是读不出的展开 { ...options }：认不出', files: { 'tests/a.test.mjs': legitPlus(['const go = (options) => apply(ctx, { ...options })', 'go({})']) }, red: true, expect: /认不出 apply 的选项里有没有 commands/ },
  { name: 'apply(...args)：认不出', files: { 'tests/a.test.mjs': legitPlus(['const args = [ctx, {}]', 'apply(...args)']) }, red: true, expect: /认不出 apply 的选项/ },
  { name: 'isolateRuntimes 只写在注释里', files: { 'tests/a.test.mjs': testFile([], ["const { apply } = await import('../plugin.js')", CTX, '// isolateRuntimes(dir)', "apply(ctx, { stateDir: '/x', commands: { agy: '/n', claude: '/n' } })"]) }, red: true, expect: /isolateRuntimes/ },
  { name: 'isolateRuntimes 是自己写的假函数（不是台子里那个）', files: { 'tests/a.test.mjs': testFile([], ['function isolateRuntimes() { return { commands: {} } }', "const { apply } = await import('../plugin.js')", CTX, "apply(ctx, { stateDir: '/x', commands: isolateRuntimes().commands })"]) }, red: true, expect: /isolateRuntimes/ },
  { name: '命名空间：import * as plugin，plugin.apply 不带 commands', files: { 'tests/a.test.mjs': testFile(["import * as plugin from '../plugin.js'", ...ISOLATE], [...ISOLATED, 'plugin.apply(ctx, { stateDir: dir })']) }, red: true, expect: /apply 没带 commands/ },
  { name: "import('../plugin.js').then(…)：认不出", files: { 'tests/a.test.mjs': testFile(ISOLATE, [...ISOLATED, "import('../plugin.js').then((m) => m.apply(ctx, { stateDir: dir, commands: isolated.commands }))"]) }, red: true, expect: /认不出 plugin\.js 拿去做什么/ },
  { name: '载入的路径算不出来（数组 join）：认不出', files: { 'tests/a.test.mjs': testFile([], ["const name = ['..', 'plugin.js'].join('/')", 'await import(name)']) }, red: true, expect: /认不出载入的是什么/ },
  { name: 'data: URL 里的代码：认不出', files: { 'tests/a.test.mjs': testFile([], ["await import('data:text/javascript,export%20const%20x%3D1')"]) }, red: true, expect: /认不出载入的是什么/ },
  { name: "子进程 node -e \"import('./plugin.js')…\"", files: { 'tests/a.test.mjs': testFile(["import { spawn } from 'node:child_process'"], ["spawn(process.execPath, ['--input-type=module', '-e', \"import('./plugin.js').then((m) => m.apply({}, {}))\"])"]) }, red: true, expect: /起子进程时提到插件入口/ },
  { name: '子进程 -e 的代码在 const 里（字面上看不到 plugin 字样的那一行）', files: { 'tests/a.test.mjs': testFile(["import { spawnSync } from 'node:child_process'"], ["const code = \"const { apply } = require('./pl' + 'ugin.js'); apply({}, {})\"", "spawnSync(process.execPath, ['-e', code])"]) }, red: true, expect: /交出去跑的代码/ },
  { name: '子进程跑一个载入插件入口的 helper', files: { 'tests/helper.mjs': "import { apply } from '../plugin.js'\napply({}, {})\n", 'tests/a.test.mjs': testFile(["import { fork } from 'node:child_process'"], ["fork(new URL('./helper.mjs', import.meta.url))"]) }, red: true, expect: /在子进程或 worker 里载入插件入口/ },
  { name: 'Worker 跑一个载入插件入口的 helper', files: { 'tests/helper.mjs': "import { apply } from '../plugin.js'\napply({}, {})\n", 'tests/a.test.mjs': testFile(["import { Worker } from 'node:worker_threads'"], ["new Worker(new URL('./helper.mjs', import.meta.url))"]) }, red: true, expect: /在子进程或 worker 里载入插件入口/ },
  { name: '经 shell 起子进程（execSync）', files: { 'tests/a.test.mjs': testFile(["import { execSync } from 'node:child_process'"], ["execSync('node tests/helper.mjs')"]) }, red: true, expect: /经 shell 起子进程/ },
  { name: '起 sh -c', files: { 'tests/a.test.mjs': testFile(["import { execFileSync } from 'node:child_process'"], ["execFileSync('sh', ['-c', 'node tests/helper.mjs'])"]) }, red: true, expect: /起 sh 子进程，认不出它跑什么/ },
  { name: '起 git 以外的程序（python3 -c 也能再起 node）', files: { 'tests/a.test.mjs': testFile(["import { spawnSync } from 'node:child_process'"], ["spawnSync('python3', ['-c', 'print(1)'])"]) }, red: true, expect: /起 python3 子进程，认不出它跑什么/ },
  { name: 'globalThis 当值传走（拿到它就能取 eval）', files: { 'tests/a.test.mjs': testFile([], ['const g = globalThis', "g.eval('1')"]) }, red: true, expect: /认不出 globalThis 拿去做什么/ },
  { name: 'vm 跑一段载入插件入口的代码', files: { 'tests/a.test.mjs': testFile(["import vm from 'node:vm'"], ["vm.runInNewContext(\"require('../plugin.js')\", {})"]) }, red: true, expect: /交给 vm\.runInNewContext 的代码里提到插件入口/ },
  { name: 'child_process 的函数改名后当值传走', files: { 'tests/a.test.mjs': testFile(["import cp from 'node:child_process'"], ['const run = cp.spawn', "run('node', ['x.mjs'])"]) }, red: true, expect: /认不出 child_process\.spawn 的用法/ },
  { name: 'eval 一段载入插件入口的代码', files: { 'tests/a.test.mjs': testFile([], ["await eval(\"import('../plugin.js')\")"]) }, red: true, expect: /交给 eval 的代码里提到插件入口/ },
  { name: 'globalThis.eval(变量)：认不出', files: { 'tests/a.test.mjs': testFile([], ['const go = (code) => globalThis.eval(code)', "go('1')"]) }, red: true, expect: /认不出交给 eval 的代码/ },
  { name: "process.getBuiltinModule('node:child_process') 拿到 spawn，起 node -e", files: { 'tests/a.test.mjs': testFile([], ["process.getBuiltinModule('node:child_process').spawn(process.execPath, ['-e', 'import(\"./plugin.js\")'])"]) }, red: true, expect: /起子进程时提到插件入口/ },
  { name: ".cjs 里 module.require('../plugin.js')", files: { 'tests/a.cjs': "const { apply } = module.require('../plugin.js')\napply({}, {})\n" }, red: true, expect: /apply 没带 commands/ },
  { name: '先写出一个文件、再 import 它（仓库里没有这个文件）', files: { 'tests/a.test.mjs': testFile(["import { writeFile } from 'node:fs/promises'"], ["await writeFile('/scratch/x.mjs', \"export * from '/repo/plugin.js'\")", "const { apply } = await import('/scratch/x.mjs')", CTX, 'apply(ctx, {})']) }, red: true, expect: /载入的文件不在仓库里/ },
  { name: '本地写一个同名的 fileURLToPath，让守门算错路径', files: { 'tests/a.test.mjs': testFile([], ["const fileURLToPath = () => '../plugin.js'", "const { apply } = await import(fileURLToPath('file:///repo/tests/kimi-harness.mjs'))", CTX, 'apply(ctx, {})']) }, red: true, expect: /认不出载入的是什么/ },
  { name: '先拿命名空间、再从它解构 apply', files: { 'tests/a.test.mjs': testFile(ISOLATE, ["const m = await import('../plugin.js')", 'const { apply } = m', ...ISOLATED, 'apply(ctx, { stateDir: dir })']) }, red: true, expect: /认不出 m 拿去做什么/ },
  { name: "import(import.meta.resolve('../plugin.js'))", files: { 'tests/a.test.mjs': testFile([], ["const { apply } = await import(import.meta.resolve('../plugin.js'))", CTX, 'apply(ctx, {})']) }, red: true, expect: /isolateRuntimes/ },
  { name: 'apply.call(null, ctx, { … })：照调用判，不带 commands', files: { 'tests/a.test.mjs': legitPlus(['apply.call(null, ctx, { stateDir: dir })']) }, red: true, expect: /apply 没带 commands/ },
  { name: 'node:module 的 register：认不出',files: { 'tests/a.test.mjs': testFile(["import { register } from 'node:module'"], ["register('./hooks.mjs', import.meta.url)"]) }, red: true, expect: /认不出 module\.register 的用法/ },
  { name: 'node:test 的 run 起别的测试文件：认不出', files: { 'tests/a.test.mjs': testFile(["import { run } from 'node:test'"], ["run({ files: ['tests/b.mjs'] })"]) }, red: true, expect: /认不出 test\.run 的用法/ },
  { name: '解析出错的源码', files: { 'tests/a.test.mjs': "import { apply } from '../plugin.js'\napply(ctx, {\n" }, red: true, expect: /解析出错/ },
  { name: 'tests/ 下不是 JS 的文件提到插件入口', files: { 'tests/run.sh': "#!/bin/sh\nnode -e \"import('./plugin.js')\"\n" }, red: true, expect: /不是 JS 的文件提到插件入口/ },
  { name: 'tests/ 下的符号链接', files: {}, links: ['tests/p.mjs'], red: true, expect: /符号链接/ },
  { name: '测试命令 node --test 不写文件：认不出范围', files: { 'tests/a.test.mjs': LEGIT }, script: 'node --test', red: true, expect: /node --test 没写文件/ },
  { name: '测试命令另 glob 一个目录：那里的文件也扫', files: { 'spec/a.test.mjs': NEW_FILE_EVASION }, script: 'node --test tests/*.test.mjs spec/*.test.mjs', red: true, expect: /spec\/a\.test\.mjs：载入了插件入口.*isolateRuntimes/ },

  // ── 另一半：不经插件入口，直接用官方 runtime 的发现 ──
  { name: 'createRuntimeProviders() 不带选项', files: { 'tests/a.test.mjs': testFile(["import { createRuntimeProviders } from '../providers/runtime/index.js'"], ['const providers = createRuntimeProviders()', 'await providers.claude.quota("default", { timeoutMs: 1000 })']) }, red: true, expect: /createRuntimeProviders 没带 commands/ },
  { name: "createRuntimeProviders 的 commands 只指了 agy（claude 还是缺省的 'claude'）", files: { 'tests/a.test.mjs': testFile(["import { createRuntimeProviders } from '../providers/runtime/index.js'", "import { NO_CLAUDE_SDK } from './kimi-harness.mjs'"], ["createRuntimeProviders({ commands: { agy: '/nonexistent/agy' }, loadClaudeSdk: NO_CLAUDE_SDK })"]) }, red: true, expect: /createRuntimeProviders 的 commands：没写 claude/ },
  { name: 'createRuntimeProviders 不带 loadClaudeSdk（缺省会载入官方 SDK、起它自带的 Claude Code）', files: { 'tests/a.test.mjs': testFile(["import * as runtime from '../providers/runtime/index.js'", "import { NO_RUNTIME_COMMANDS } from './kimi-harness.mjs'"], ['runtime.createRuntimeProviders({ commands: NO_RUNTIME_COMMANDS })']) }, red: true, expect: /createRuntimeProviders 没带 loadClaudeSdk/ },
  { name: 'readClaudeSlot 不带 loadSdk', files: { 'tests/a.test.mjs': testFile(["import { readClaudeSlot } from '../providers/runtime/claude-sdk.js'"], ['await readClaudeSlot({ configDir: null, env: {}, timeoutMs: 1000 })']) }, red: true, expect: /readClaudeSlot 没带 loadSdk/ },
  { name: 'agyLogin 不带 spawn（缺省起这台机器上的 agy）', files: { 'tests/a.test.mjs': testFile(["import { agyLogin } from '../providers/runtime/login.js'"], ["agyLogin({ command: 'agy', env: {}, home: null }, () => {})"]) }, red: true, expect: /agyLogin 没带 spawn/ },
  { name: 'helper 再导出 createRuntimeProviders，测试从 helper 拿、不带选项', files: { 'tests/fakes/rt.js': "export { createRuntimeProviders } from '../../providers/runtime/index.js'\n", 'tests/a.test.mjs': testFile(["import { createRuntimeProviders } from './fakes/rt.js'"], ['createRuntimeProviders()']) }, red: true, expect: /createRuntimeProviders 没带 commands/ },

  // ── 值：键写了，值却还是真的（第二次独立检查找到的写法与它们的近亲）──
  { name: 'apply 的 commands 写裸名 agy、claude（文件里也调了 isolateRuntimes）', files: { 'tests/a.test.mjs': applyWith("{ agy: 'agy', claude: 'claude' }") }, red: true, expect: /apply 的 commands：不是 isolateRuntimes\(…\) 回的 commands/ },
  { name: 'apply 的 commands 取环境变量', files: { 'tests/a.test.mjs': applyWith('{ agy: process.env.A, claude: process.env.B }') }, red: true, expect: /apply 的 commands：不是 isolateRuntimes/ },
  { name: 'apply 的 commands 里 claude: undefined', files: { 'tests/a.test.mjs': applyWith("{ agy: '/nonexistent/agy', claude: undefined }") }, red: true, expect: /apply 的 commands：不是 isolateRuntimes/ },
  { name: "apply 的 commands 先展开 NO_RUNTIME_COMMANDS、再把 claude 盖回 'claude'", files: { 'tests/a.test.mjs': applyWith("{ ...NO_RUNTIME_COMMANDS, claude: 'claude' }") }, red: true, expect: /apply 的 commands：不是 isolateRuntimes/ },
  { name: 'apply 的 commands 用算出来的键 { [k]: \'agy\', claude: … }', files: { 'tests/a.test.mjs': applyWith("{ [k]: 'agy', claude: '/nonexistent/claude' }", ["const k = 'agy'"]) }, red: true, expect: /apply 的 commands：不是 isolateRuntimes/ },
  { name: 'apply 的 commands 是 isolateRuntimes 回的那一份展开后再盖：{ ...isolated.commands, agy: \'agy\' }', files: { 'tests/a.test.mjs': applyWith("{ ...isolated.commands, agy: 'agy' }") }, red: true, expect: /apply 的 commands：不是 isolateRuntimes/ },
  {
    name: 'isolateRuntimes 在另一条测试里调，这一条 apply 带裸名',
    files: { 'tests/a.test.mjs': ["import { test } from 'node:test'", ...ISOLATE, "import { apply } from '../plugin.js'", "test('a', () => { isolateRuntimes('/x') })", "test('b', () => { " + CTX + "; apply(ctx, { stateDir: '/x', commands: { agy: 'agy', claude: 'claude' } }) })", ''].join('\n') },
    red: true,
    expect: /apply 的 commands：不是 isolateRuntimes/,
  },
  {
    name: 'isolateRuntimes 只在一个没人调的函数里；apply 带 NO_RUNTIME_COMMANDS（HOME、CLAUDE_CONFIG_DIR 没换）',
    files: { 'tests/a.test.mjs': ["import { test } from 'node:test'", "import { isolateRuntimes, NO_RUNTIME_COMMANDS } from './kimi-harness.mjs'", "import { apply } from '../plugin.js'", "function never() { isolateRuntimes('/x') }", "test('x', () => { " + CTX + "; apply(ctx, { stateDir: '/x', commands: NO_RUNTIME_COMMANDS }) })", ''].join('\n') },
    red: true,
    expect: /apply 的 commands：是 NO_RUNTIME_COMMANDS，不是 isolateRuntimes\(…\) 回的 commands/,
  },
  { name: 'apply 的 commands 来自自己写的 isolateRuntimes（同名，不是台子里那个）', files: { 'tests/a.test.mjs': testFile(["import { isolateRuntimes as realIsolate } from './kimi-harness.mjs'"], ["const { apply } = await import('../plugin.js')", 'realIsolate("/x")', "const isolateRuntimes = () => ({ commands: { agy: 'agy', claude: 'claude' } })", CTX, "apply(ctx, { stateDir: '/x', commands: isolateRuntimes().commands })"]) }, red: true, expect: /apply 的 commands：不是 isolateRuntimes/ },
  { name: 'createRuntimeProviders 的 commands 在一个 const 里，写的是裸名', files: { 'tests/a.test.mjs': providersWith('commands', ["const commands = { agy: 'agy', claude: 'claude' }"]) }, red: true, expect: /createRuntimeProviders 的 commands：agy 是 'agy'（裸名会在 PATH/ },
  { name: "createRuntimeProviders 的 commands 先展开 NO_RUNTIME_COMMANDS、再把 claude 盖回 'claude'", files: { 'tests/a.test.mjs': providersWith("{ ...NO_RUNTIME_COMMANDS, claude: 'claude' }") }, red: true, expect: /createRuntimeProviders 的 commands：claude 是 'claude'/ },
  { name: 'createRuntimeProviders 的 commands 有算不出的键（let k）', files: { 'tests/a.test.mjs': providersWith("{ [k]: 'agy', claude: '/nonexistent/claude' }", ["let k = 'agy'"]) }, red: true, expect: /createRuntimeProviders 的 commands：agy 有算不出的键/ },
  { name: 'createRuntimeProviders 的 commands 取环境变量', files: { 'tests/a.test.mjs': providersWith("{ agy: process.env.AGY, claude: '/nonexistent/claude' }") }, red: true, expect: /createRuntimeProviders 的 commands：agy 认不出是什么：process\.env\.AGY/ },
  { name: "createRuntimeProviders 的 commands 写 '/nonexistent/../usr/local/bin/agy'（规整之后不在 /nonexistent/ 下）", files: { 'tests/a.test.mjs': providersWith("{ agy: '/nonexistent/../usr/local/bin/agy', claude: '/nonexistent/claude' }") }, red: true, expect: /不在 \/nonexistent\/ 下/ },
  { name: 'createRuntimeProviders 的 commands 展开一个读不出的对象', files: { 'tests/a.test.mjs': providersWith('{ ...JSON.parse(process.env.C) }') }, red: true, expect: /展开了认不出的 JSON\.parse/ },
  { name: 'createRuntimeProviders 的 loadClaudeSdk: undefined', files: { 'tests/a.test.mjs': testFile(RUNTIME, ['createRuntimeProviders({ commands: NO_RUNTIME_COMMANDS, loadClaudeSdk: undefined })']) }, red: true, expect: /createRuntimeProviders 的 loadClaudeSdk：是 undefined（等于没带）/ },
  { name: 'createRuntimeProviders 的 loadClaudeSdk 是条件，有一支是 undefined', files: { 'tests/a.test.mjs': testFile(RUNTIME, ['createRuntimeProviders({ commands: NO_RUNTIME_COMMANDS, loadClaudeSdk: process.env.NOPE ? NO_CLAUDE_SDK : undefined })']) }, red: true, expect: /createRuntimeProviders 的 loadClaudeSdk：是 undefined/ },
  { name: "createRuntimeProviders 的 loadClaudeSdk: () => import('@anthropic-ai/claude-agent-sdk')（真的 SDK）", files: { 'tests/a.test.mjs': testFile(RUNTIME, ["createRuntimeProviders({ commands: NO_RUNTIME_COMMANDS, loadClaudeSdk: () => import('@anthropic-ai/claude-agent-sdk') })"]) }, red: true, expect: /载入本仓库以外的包 @anthropic-ai\/claude-agent-sdk/ },
  { name: 'createRuntimeProviders 的 loadClaudeSdk 包一层 claude-sdk.js 的 loadClaudeSdk（缺省的那一份）', files: { 'tests/a.test.mjs': testFile([...RUNTIME, "import { loadClaudeSdk } from '../providers/runtime/claude-sdk.js'"], ['createRuntimeProviders({ commands: NO_RUNTIME_COMMANDS, loadClaudeSdk: async () => loadClaudeSdk() })']) }, red: true, expect: /用了 providers\/runtime\/claude-sdk\.js 的 loadClaudeSdk/ },
  { name: 'createRuntimeProviders 的 loadClaudeSdk 直接交 claude-sdk.js 的 loadClaudeSdk', files: { 'tests/a.test.mjs': testFile([...RUNTIME, "import * as sdkModule from '../providers/runtime/claude-sdk.js'"], ['createRuntimeProviders({ commands: NO_RUNTIME_COMMANDS, loadClaudeSdk: sdkModule.loadClaudeSdk })']) }, red: true, expect: /认不出 sdkModule\.loadClaudeSdk 拿去做什么/ },
  { name: 'createRuntimeProviders 的选项写出键之后，又展开一个读不出的对象（可能把键盖掉）', files: { 'tests/a.test.mjs': testFile(RUNTIME, ['const go = (extra) => createRuntimeProviders({ commands: NO_RUNTIME_COMMANDS, loadClaudeSdk: NO_CLAUDE_SDK, ...extra })', 'go({ loadClaudeSdk: undefined })']) }, red: true, expect: /认不出 createRuntimeProviders 的选项里有没有 commands/ },
  { name: 'createRuntimeProviders 的选项由 async 函数给出（交进去的是 Promise，键都落空）', files: { 'tests/a.test.mjs': testFile(RUNTIME, ['async function options() { return { commands: NO_RUNTIME_COMMANDS, loadClaudeSdk: NO_CLAUDE_SDK } }', 'createRuntimeProviders(options())']) }, red: true, expect: /认不出 createRuntimeProviders 的选项里有没有 commands/ },
  { name: '选项由一个有两处 return 的函数给出（前一处是真的命令）', files: { 'tests/a.test.mjs': testFile(RUNTIME, ["function options(real) { if (real) { return { commands: { agy: 'agy', claude: 'claude' }, loadClaudeSdk: NO_CLAUDE_SDK } } return { commands: NO_RUNTIME_COMMANDS, loadClaudeSdk: NO_CLAUDE_SDK } }", 'createRuntimeProviders(options(process.env.REAL))']) }, red: true, expect: /认不出 createRuntimeProviders 的选项里有没有 commands/ },
  { name: 'readClaudeSlot({ loadSdk: undefined })', files: { 'tests/a.test.mjs': testFile(["import { readClaudeSlot } from '../providers/runtime/claude-sdk.js'"], ['await readClaudeSlot({ loadSdk: undefined })']) }, red: true, expect: /readClaudeSlot 的 loadSdk：是 undefined（等于没带）/ },
  { name: 'readClaudeSlot({ loadSdk: null })（?? 照样落到缺省）', files: { 'tests/a.test.mjs': testFile(["import { readClaudeSlot } from '../providers/runtime/claude-sdk.js'"], ['await readClaudeSlot({ configDir: null, loadSdk: null })']) }, red: true, expect: /readClaudeSlot 的 loadSdk：是 null（等于没带）/ },
  { name: '测试里直接载入官方 Agent SDK、调 query', files: { 'tests/a.test.mjs': testFile([], ["const sdk = await import('@anthropic-ai/claude-agent-sdk')", "sdk.query({ prompt: 'x' })"]) }, red: true, expect: /载入本仓库以外的包 @anthropic-ai\/claude-agent-sdk/ },
  { name: '经 tests/ 以外的文件（poc/ 那样）载入官方 SDK', files: { 'poc/probe.mjs': "import { query } from '@anthropic-ai/claude-agent-sdk'\nquery({ prompt: 'x' })\n", 'tests/a.test.mjs': testFile(["import '../poc/probe.mjs'"], []) }, red: true, expect: /经 poc\/probe\.mjs 载入官方 Claude Agent SDK/ },
  { name: '子进程跑 tests/ 以外的文件', files: { 'poc/probe.mjs': "import { query } from '@anthropic-ai/claude-agent-sdk'\nquery({ prompt: 'x' })\n", 'tests/a.test.mjs': testFile(["import { spawnSync } from 'node:child_process'"], ["spawnSync(process.execPath, ['poc/probe.mjs'])"]) }, red: true, expect: /子进程或 worker 跑的是 tests\/ 以外的 poc\/probe\.mjs/ },
  { name: 'agyLogin 的 spawn: undefined', files: { 'tests/a.test.mjs': testFile(["import { agyLogin } from '../providers/runtime/login.js'"], ["agyLogin({ command: '/bin/agy', env: {}, home: null, spawn: undefined }, () => {})"]) }, red: true, expect: /agyLogin 的 spawn：是 undefined/ },
  { name: 'claudeAuthLogin 的 spawn 从别的文件拿来（守门认不出它是不是假的）', files: { 'tests/fakes/spawn.mjs': 'export const fakeSpawn = (command, args) => ({ command, args })\n', 'tests/a.test.mjs': testFile(["import { claudeAuthLogin } from '../providers/runtime/login.js'", "import { fakeSpawn } from './fakes/spawn.mjs'"], ["claudeAuthLogin({ command: 'claude', env: {}, configDir: null, spawn: fakeSpawn }, () => {})"]) }, red: true, expect: /claudeAuthLogin 的 spawn：认不出是什么：fakeSpawn/ },
  { name: 'spawn 取 async 函数回的对象上的（那是 Promise，spawn 落空）', files: { 'tests/a.test.mjs': testFile(["import { agyLogin } from '../providers/runtime/login.js'"], ['async function makeFake() { return { spawn: () => ({}) } }', 'const fake = makeFake()', "agyLogin({ command: 'agy', env: {}, home: null, spawn: fake.spawn }, () => {})"]) }, red: true, expect: /agyLogin 的 spawn：认不出是什么：fake\.spawn/ },
  {
    name: '参数在函数里被重新赋值（kimi-grok 的 loadPlugin，进来之后 commands 换成裸名）',
    files: { 'tests/a.test.mjs': testFile(ISOLATE, ['const isolated = isolateRuntimes("/scratch/x")', 'await loadPlugin("/scratch/x", isolated.commands)']) + ['async function loadPlugin(dir, commands) {', "  const { apply } = await import('../plugin.js')", "  commands = { agy: 'agy', claude: 'claude' }", '  ' + CTX, '  apply(ctx, { stateDir: dir, commands })', '}', ''].join('\n') },
    red: true,
    expect: /经过的 commands 在第 \d+ 行被改写/,
  },
  {
    name: '导出的 loadPlugin(dir, commands)：别的文件也能传真的命令进来',
    files: { 'tests/a.test.mjs': testFile(ISOLATE, ['const isolated = isolateRuntimes("/scratch/x")', 'await loadPlugin("/scratch/x", isolated.commands)']) + ['export async function loadPlugin(dir, commands) {', "  const { apply } = await import('../plugin.js')", '  ' + CTX, '  apply(ctx, { stateDir: dir, commands })', '}', ''].join('\n') },
    red: true,
    expect: /是导出的函数 loadPlugin 的参数/,
  },
  { name: '改写 isolateRuntimes 回的 commands：isolated.commands.agy = \'agy\'', files: { 'tests/a.test.mjs': applyWith('isolated.commands', ["isolated.commands.agy = 'agy'"]) }, red: true, expect: /改写了 agy、commands/ },
  { name: "用算不出的键改写 commands 对象：c[k] = 'agy'", files: { 'tests/a.test.mjs': providersWith('c', ["const c = { agy: '/nonexistent/agy', claude: '/nonexistent/claude' }", "let k = 'agy'", "c[k] = 'agy'"]) }, red: true, expect: /经过的 c 在第 \d+ 行被改写/ },
  { name: "Object.assign(c, { agy: 'agy' }) 改写 commands 对象", files: { 'tests/a.test.mjs': providersWith('c', ["const c = { agy: '/nonexistent/agy', claude: '/nonexistent/claude' }", "Object.assign(c, { agy: 'agy' })"]) }, red: true, expect: /改写了 agy/ },
  { name: 'Reflect.set 用算不出的键改写选项对象', files: { 'tests/a.test.mjs': testFile(RUNTIME, ['const options = { commands: NO_RUNTIME_COMMANDS, loadClaudeSdk: NO_CLAUDE_SDK }', "Reflect.set(options, process.env.KEY, undefined)", 'createRuntimeProviders(options)']) }, red: true, expect: /经过的 options 在第 \d+ 行被改写/ },
  { name: "delete fake.spawn（之后 spawn 落空）", files: { 'tests/a.test.mjs': testFile(["import { agyLogin } from '../providers/runtime/login.js'"], ['const fake = { spawn: () => ({}) }', 'delete fake.spawn', "agyLogin({ command: 'agy', env: {}, home: null, spawn: fake.spawn }, () => {})"]) }, red: true, expect: /改写了 spawn/ },
  { name: 'Object 当值拿走：const { assign } = Object', files: { 'tests/a.test.mjs': testFile([], ['const { assign } = Object', "assign({}, { agy: 'agy' })"]) }, red: true, expect: /认不出 Object 拿去做什么/ },
  { name: 'apply.call(null, { commands: isolated.commands }, 真的选项)：选项是第三个参数，往后挪一位再判', files: { 'tests/a.test.mjs': legitPlus(['apply.call(null, { commands: isolated.commands }, { stateDir: dir })']) }, red: true, expect: /apply 没带 commands：apply\.call\(null, \{ commands: isolated\.commands \}, \{ stateDir: dir \}\)/ },
  { name: 'apply.bind(null, ctx)(选项)：认不出参数怎么排', files: { 'tests/a.test.mjs': legitPlus(['apply.bind(null, ctx)({ stateDir: dir, commands: isolated.commands })']) }, red: true, expect: /认不出 apply\.bind 的用法/ },
]

/** 桥的驱动与它的假实现（规矩 2b 的表用）。 */
const DRIVER_FILES = {
  'bridge/drivers/claude.js': "export class ClaudeDriver { constructor(options) { this.options = options } }\n",
  'tests/fakes/scripted-claude-sdk.js': "export function createScriptedClaudeSdk(script) { return { loadSdk: async () => ({ script }) } }\nexport function fakeSpawn() { return { spawn: () => ({}), calls: [] } }\n",
}
const DRIVER = ["import { ClaudeDriver } from '../bridge/drivers/claude.js'", "import { createScriptedClaudeSdk, fakeSpawn } from './fakes/scripted-claude-sdk.js'"]
/** new ClaudeDriver 带上给的选项（前面先写几行）。 @param {string} options @param {string[]} [lines] @param {string[]} [head] */
const driverWith = (options, lines = [], head = []) => ({ ...DRIVER_FILES, 'tests/a.test.mjs': testFile([...DRIVER, ...head], [...lines, 'new ClaudeDriver(' + options + ')']) })
/** @type {Case[]} */
const DRIVER_CASES = [
  {
    name: '今天的写法（claude-driver 的 rig）：createScriptedClaudeSdk(…).loadSdk、参数缺省的 fakeSpawn() 或本文件写的 spawn、Object.freeze 的环境；直接写的箭头函数与展开的环境',
    files: {
      ...DRIVER_FILES,
      'tests/a.test.mjs': testFile(DRIVER, [
        "const ENV = Object.freeze({ PATH: '/usr/bin:/bin', HOME: '/nonexistent/home' })",
        'function rig(script, options = {}, spawn = fakeSpawn()) {',
        '  const sdk = createScriptedClaudeSdk(script)',
        '  return new ClaudeDriver({ ...(options.suspendMs === undefined ? {} : { suspendMs: options.suspendMs }), loadSdk: sdk.loadSdk, parentEnv: ENV, spawn: spawn.spawn })',
        '}',
        'rig({})',
        'rig({}, { suspendMs: 5 })',
        'const inner = fakeSpawn()',
        'rig({}, {}, { ...inner, spawn: (command, args) => inner.spawn(command, args) })',
        "new ClaudeDriver({ loadSdk: async () => ({}), parentEnv: { ...ENV, LANG: 'C' }, spawn: fakeSpawn().spawn })",
      ]),
    },
    red: false,
  },
  { name: 'ClaudeDriver 接假 SDK、不带 spawn（缺省是 node 真的 spawn，起假 SDK 交来的命令）', files: driverWith("{ loadSdk: createScriptedClaudeSdk({}).loadSdk, parentEnv: { HOME: '/nonexistent/home' } }"), red: true, expect: /ClaudeDriver 没带 spawn/ },
  { name: 'ClaudeDriver 不带 parentEnv（缺省是 process.env，真的 HOME）', files: driverWith('{ loadSdk: createScriptedClaudeSdk({}).loadSdk, spawn: fakeSpawn().spawn }'), red: true, expect: /ClaudeDriver 没带 parentEnv/ },
  { name: 'ClaudeDriver 不带 loadSdk', files: driverWith('{ parentEnv: {}, spawn: fakeSpawn().spawn }'), red: true, expect: /ClaudeDriver 没带 loadSdk/ },
  { name: 'ClaudeDriver 的 parentEnv 是 process.env', files: driverWith('{ loadSdk: createScriptedClaudeSdk({}).loadSdk, parentEnv: process.env, spawn: fakeSpawn().spawn }'), red: true, expect: /ClaudeDriver 的 parentEnv：认不出是什么：process\.env/ },
  { name: 'ClaudeDriver 的 parentEnv 展开 process.env 再盖 HOME', files: driverWith("{ loadSdk: createScriptedClaudeSdk({}).loadSdk, parentEnv: Object.freeze({ ...process.env, HOME: '/nonexistent/h' }), spawn: fakeSpawn().spawn }"), red: true, expect: /ClaudeDriver 的 parentEnv：展开了 process\.env/ },
  { name: 'ClaudeDriver 的 spawn: undefined', files: driverWith('{ loadSdk: createScriptedClaudeSdk({}).loadSdk, parentEnv: {}, spawn: undefined }'), red: true, expect: /ClaudeDriver 的 spawn：是 undefined/ },
  { name: 'ClaudeDriver 的 spawn 取在一个把 spawn 盖成 undefined 的对象上', files: driverWith('{ loadSdk: createScriptedClaudeSdk({}).loadSdk, parentEnv: {}, spawn: fake.spawn }', ['const fake = { ...fakeSpawn(), spawn: undefined }']), red: true, expect: /ClaudeDriver 的 spawn：是 undefined/ },
  { name: 'ClaudeDriver 的 spawn 取在 createScriptedClaudeSdk(…) 上（那里没有 spawn 的假实现）', files: driverWith('{ loadSdk: createScriptedClaudeSdk({}).loadSdk, parentEnv: {}, spawn: createScriptedClaudeSdk({}).spawn }'), red: true, expect: /ClaudeDriver 的 spawn：认不出是什么/ },
  { name: 'ClaudeDriver 的 loadSdk 从别的文件拿来', files: { ...driverWith('{ loadSdk, parentEnv: {}, spawn: fakeSpawn().spawn }', [], ["import { loadSdk } from './fakes/other.mjs'"]), 'tests/fakes/other.mjs': 'export const loadSdk = async () => ({})\n' }, red: true, expect: /ClaudeDriver 的 loadSdk：认不出是什么：loadSdk/ },
  { name: 'ClaudeDriver 的选项展开一个读不出的对象', files: driverWith("{ ...JSON.parse('{}') }"), red: true, expect: /认不出 ClaudeDriver 的选项里有没有 spawn/ },
  { name: '经命名空间 new driver.ClaudeDriver，不带 spawn 与 parentEnv', files: { ...DRIVER_FILES, 'tests/a.test.mjs': testFile(["import * as driver from '../bridge/drivers/claude.js'"], ['new driver.ClaudeDriver({ loadSdk: async () => ({}) })']) }, red: true, expect: /ClaudeDriver 没带 spawn/ },
  { name: '改写 parentEnv：options.parentEnv = process.env', files: driverWith('options', ["const options = { loadSdk: async () => ({}), parentEnv: {}, spawn: fakeSpawn().spawn }", 'options.parentEnv = process.env']), red: true, expect: /改写了 parentEnv/ },
]
CASES.push(...DRIVER_CASES)

/** @param {Case} item */
function treeOf(item) {
  /** @type {Record<string, string>} */
  const files = { ...BASE, ...item.files }
  if (item.script !== undefined) files['package.json'] = JSON.stringify({ ...JSON.parse(BASE['package.json']), scripts: { test: item.script } })
  return {
    root: ROOT,
    files: Object.keys(files),
    links: item.links ?? [],
    read: (/** @type {string} */ rel) => { if (!(rel in files)) throw new Error('表里没有 ' + rel); return files[rel] },
  }
}

for (const item of CASES) {
  test('守门本身：' + (item.red ? '判不过——' : '过——') + item.name, (t) => {
    const { offenders } = judge(treeOf(item))
    if (!item.red) { assert.deepEqual(offenders, []); return }
    assert.ok(offenders.length > 0, '应当判不过，却过了')
    for (const line of offenders) t.diagnostic(line)
    if (item.expect !== undefined) assert.ok(offenders.some((line) => /** @type {RegExp} */ (item.expect).test(line)), offenders.join('\n'))
  })
}

test('守门本身：测试命令的范围——glob 换成正则，glob 前那一截目录也扫；node --test 不写文件、glob 里有 {}?[] 都认不出', () => {
  const scope = testScope('tsc --noEmit && node --expose-gc --test --test-timeout=120000 tests/*.test.mjs')
  assert.deepEqual(scope.dirs, ['tests'])
  assert.deepEqual(scope.problems, [])
  assert.ok(scope.patterns[0].test('tests/kimi-plugin.test.mjs') && !scope.patterns[0].test('tests/fakes/a.test.mjs') && !scope.patterns[0].test('tests/kimi-harness.mjs'))
  assert.deepEqual(testScope('node --test spec/**/*.test.mjs').dirs, ['spec'])
  assert.ok(testScope('node --test spec/**/*.test.mjs').patterns[0].test('spec/a/b.test.mjs'))
  assert.equal(testScope('node --test').problems.length, 1)
  assert.ok(testScope('node --test tests/{a,b}.test.mjs').problems.includes('认不出测试命令里的 tests/{a,b}.test.mjs'))
  assert.equal(testScope(undefined).problems.length, 1)
})

test('守门：起真插件入口、直接用官方 runtime 发现的测试都先隔离——扫整个仓库（tests/ 与测试命令 glob 的目录），认不出的都算不过', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')
  /** @type {string[]} */
  const files = []
  /** @type {string[]} */
  const links = []
  /** @param {string} dir 相对根 */
  async function walk(dir) {
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      const rel = dir === '' ? entry.name : dir + '/' + entry.name
      if (entry.isSymbolicLink()) links.push(rel)
      else if (entry.isDirectory()) { if (entry.name !== 'node_modules' && entry.name !== '.git') await walk(rel) }
      else if (entry.isFile()) files.push(rel)
    }
  }
  await walk('')
  /** @type {Map<string, string>} */
  const cache = new Map()
  const read = (/** @type {string} */ rel) => {
    if (!cache.has(rel)) cache.set(rel, readFileSync(join(root, rel), 'utf8'))
    return /** @type {string} */ (cache.get(rel))
  }
  const { offenders, entries, reaching } = judge({ root, files, links, read })
  assert.deepEqual(offenders, [])
  // 不是空过：测试命令跑的文件都在，今天起真插件入口的那几份都认得出来
  assert.ok(entries.length > 20 && entries.includes('tests/isolation-guard.test.mjs'), JSON.stringify(entries))
  for (const name of ['chatgpt-adapter', 'grok-adapter', 'kimi-grok', 'kimi-plugin', 'kimi-pool', 'route-names']) assert.ok(reaching.includes('tests/' + name + '.test.mjs'), name + '：' + JSON.stringify(reaching))
  assert.ok(!reaching.includes('tests/isolation-guard.test.mjs'))
})
