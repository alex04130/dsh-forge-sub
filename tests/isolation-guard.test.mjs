// 守门：起真插件入口（plugin.js 的 apply）与直接用官方 runtime 发现（providers/runtime/）的测试都先隔离，不找这台机器上的 agy、claude，
// 不载入官方 SDK。分类在 tests/isolation-guard.mjs（纯函数）；这里先用一张表测守门本身（每一种绕过的写法都要判不过，今天的写法都要过），
// 再拿它扫整个仓库：测试命令跑的文件、tests/ 下的 helper 与别的文件。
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
  'providers/runtime/claude-sdk.js': 'export async function readClaudeSlot(options) {}\n',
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

  // ── 绕过的写法：都要判不过 ──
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
  { name: "createRuntimeProviders 的 commands 只指了 agy（claude 还是缺省的 'claude'）", files: { 'tests/a.test.mjs': testFile(["import { createRuntimeProviders } from '../providers/runtime/index.js'", "import { NO_CLAUDE_SDK } from './kimi-harness.mjs'"], ["createRuntimeProviders({ commands: { agy: '/nonexistent/agy' }, loadClaudeSdk: NO_CLAUDE_SDK })"]) }, red: true, expect: /commands 没把 agy、claude 都指到别处/ },
  { name: 'createRuntimeProviders 不带 loadClaudeSdk（缺省会载入官方 SDK、起它自带的 Claude Code）', files: { 'tests/a.test.mjs': testFile(["import * as runtime from '../providers/runtime/index.js'", "import { NO_RUNTIME_COMMANDS } from './kimi-harness.mjs'"], ['runtime.createRuntimeProviders({ commands: NO_RUNTIME_COMMANDS })']) }, red: true, expect: /createRuntimeProviders 没带 loadClaudeSdk/ },
  { name: 'readClaudeSlot 不带 loadSdk', files: { 'tests/a.test.mjs': testFile(["import { readClaudeSlot } from '../providers/runtime/claude-sdk.js'"], ['await readClaudeSlot({ configDir: null, env: {}, timeoutMs: 1000 })']) }, red: true, expect: /readClaudeSlot 没带 loadSdk/ },
  { name: 'agyLogin 不带 spawn（缺省起这台机器上的 agy）', files: { 'tests/a.test.mjs': testFile(["import { agyLogin } from '../providers/runtime/login.js'"], ["agyLogin({ command: 'agy', env: {}, home: null }, () => {})"]) }, red: true, expect: /agyLogin 没带 spawn/ },
  { name: 'helper 再导出 createRuntimeProviders，测试从 helper 拿、不带选项', files: { 'tests/fakes/rt.js': "export { createRuntimeProviders } from '../../providers/runtime/index.js'\n", 'tests/a.test.mjs': testFile(["import { createRuntimeProviders } from './fakes/rt.js'"], ['createRuntimeProviders()']) }, red: true, expect: /createRuntimeProviders 没带 commands/ },
]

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
