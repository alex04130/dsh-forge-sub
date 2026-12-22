// @ts-check
// 桥的守门（claude-bridge 方案第 5 节「守门」表，B1 建）：静态的那几条在这里，按目录扫，不按文件清单——以后的步骤只往目录里加文件。
//   产品文件：bridge/ 下的全部（含子目录），host/ 下的 runtime-*.js，还有 core/child-env.js（子进程环境的白名单，S1 从 bridge/env.js 挪过去，
//   挪了也照样在范围里）；要公开的文件：tools/bridge-harness/、poc/claude-bridge/ 下的全部。
//   1 不连 Anthropic：没有 anthropic.com、claude.com、claude.ai（G22 的 'claude.ai' 例外已取消，E1(e)）、/v1/messages、/api/oauth；
//     也不自己连网：没有 fetch(、http(s).request、net.connect、WebSocket 一类，也不载入 http、https、net、tls 一类模块。
//   2 不读厂商文件里的令牌：没有 .credentials 字样，没有 sessionStore（G17）。
//   3 不绕过许可：没有 bypassPermissions、allowDangerouslySkipPermissions、--dangerously-skip-permissions；写出 permissionMode 的只能是 'default'。
//   4 不伪造客户端标识：不写 user-agent、x-app、任何 anthropic-* 头，不设 CLAUDE_CODE_ENTRYPOINT。
//   5 两个 SDK 只在 bridge/drivers/claude-sdk-load.js 里载入（G16）；tsc 的程序里没有这个加载器、也没有两个 SDK 的声明（按 tsconfig.json 真建一次程序看）。
//   6 要公开的文件里没有开发机路径（/home/、~/.dsh）。
//   7 账号目录只经 bridge/drivers/claude-files.js 动（方案：桥对账号目录的写入、删除只在它里面）：别的产品文件不载入写、改名、删、建文件的函数
//     （写成解构的 writeFile、rm、rename、mkdir 一类，连 Sync 写法），也不整个载入 fs（命名空间、缺省导入、promises、动态载入），那样什么都拿得到。
//   8 S1（方案第 9 节补）：providers/runtime/ 里不把整份环境交给子进程（盘点、读数与登录起的官方工具只拿 core/child-env.js 的白名单），见 runtimeEnvProblems。
//     C1（方案第 10 节）起同一条也管桥的孤儿防护（bridge/orphan-*.js：看守进程的环境只给中立白名单）。
// 目录还空时守门会平白通过，所以每一条都带种子：在临时目录里照仓库的样子放一个故意违规的文件（藏在子目录里），同一个扫描函数必须判它不过；
// 另放几份合规的写法（加载器里载入 SDK、permissionMode 'default'、@anthropic-ai/ 包名），必须判过——以后的步骤要这样写。
// 运行时的几条（选项断言、环境里没有 ANTHROPIC_*、令牌不进对象与命令行、加载器只被假实现调用、写入只在自己的目录）归各自的步骤（B7–B9、B11）。
// 不起进程、不连网；临时目录测完就删。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
/** 唯一可以载入两个 SDK 的文件；它不进 tsc（G16）。 */
const SDK_LOADER = 'bridge/drivers/claude-sdk-load.js'
/** 唯一可以载入写、删文件的函数的文件（桥动账号目录只经它）。 */
const FILES_MODULE = 'bridge/drivers/claude-files.js'
/** 子进程环境的白名单（MB §3.0）：原是 bridge/env.js，S1 挪到 core/；产品文件，守门照样扫。 */
const CHILD_ENV_MODULE = 'core/child-env.js'
/** fs 两个模块的名字（带不带 node:）。 */
const FS_MODULE = String.raw`['"\`](?:node:)?fs(?:\/promises)?['"\`]`
/** 写、改名、删、建文件（目录、链接）、改属性的函数名（后面可以跟 Sync），与把整个 fs 交出来的 promises。 */
const FS_WRITERS = 'writeFile|appendFile|write|writev|createWriteStream|open|rm|rmdir|unlink|rename|mkdir|mkdtemp|copyFile|cp|truncate|ftruncate|symlink|link|chmod|lchmod|chown|lchown|utimes|lutimes|futimes|promises'

/**
 * @typedef {{ re: RegExp, what: string }} Pattern
 * @typedef {{ id: string, name: string, scope: 'product' | 'public', patterns: Pattern[], allows?: (file: string) => boolean }} Rule
 *   allows：这条在这个文件上不管（只有 G16 那条给加载器开口子）。
 * @typedef {{ rule: string, file: string, line: number, what: string }} Problem
 */

/** @type {Rule[]} */
const RULES = [
  {
    id: 'vendor-endpoint', name: '不连 Anthropic 的接口或用量接口', scope: 'product',
    patterns: [
      { re: /anthropic\.com/gi, what: 'anthropic.com' },
      { re: /claude\.com/gi, what: 'claude.com' },
      { re: /claude\.ai/gi, what: "claude.ai（'claude.ai' 字面量也不例外，G22）" },
      { re: /\/v1\/messages/g, what: '/v1/messages' },
      { re: /\/api\/oauth/g, what: '/api/oauth' },
    ],
  },
  {
    id: 'network-call', name: '不自己连网', scope: 'product',
    patterns: [
      { re: /\bfetch\s*\(/g, what: 'fetch(' },
      { re: /\bhttps?\.request\b/g, what: 'http(s).request' },
      { re: /\bnet\.connect\b/g, what: 'net.connect' },
      { re: /\bnew\s+(?:WebSocket|EventSource|XMLHttpRequest)\b/g, what: 'WebSocket / EventSource / XMLHttpRequest' },
      { re: /['"`](?:node:)?(?:https?|http2|net|tls|dgram|undici)['"`]/g, what: '载入连网的模块' },
    ],
  },
  {
    id: 'vendor-credentials', name: '不读厂商文件里的令牌', scope: 'product',
    patterns: [
      { re: /\.credentials/g, what: '.credentials' },
      { re: /sessionStore/g, what: 'sessionStore（G17：SDK 会在 DSH 进程里复制凭据）' },
    ],
  },
  {
    id: 'permission-bypass', name: '不绕过许可', scope: 'product',
    patterns: [
      { re: /bypassPermissions/g, what: 'bypassPermissions' },
      { re: /allowDangerouslySkipPermissions/g, what: 'allowDangerouslySkipPermissions' },
      { re: /dangerously-skip-permissions/gi, what: '--dangerously-skip-permissions' },
      { re: /permissionMode\s*[:=](?!\s*['"`]default['"`])/g, what: "permissionMode 不是 'default'" },
    ],
  },
  {
    id: 'client-identity', name: '不伪造客户端标识', scope: 'product',
    patterns: [
      { re: /user-agent/gi, what: 'user-agent' },
      { re: /\bx-app\b/gi, what: 'x-app' },
      { re: /(?<![\w@./-])anthropic-(?!ai\b)/gi, what: 'anthropic-* 头' },
      { re: /CLAUDE_CODE_ENTRYPOINT/g, what: 'CLAUDE_CODE_ENTRYPOINT' },
    ],
  },
  {
    id: 'sdk-outside-loader', name: '两个 SDK 只在加载器里载入（G16）', scope: 'product',
    patterns: [{ re: /['"`]@(?:anthropic-ai|modelcontextprotocol)\//g, what: '在 ' + SDK_LOADER + ' 以外提到 SDK 的包' }],
    allows: (file) => file === SDK_LOADER,
  },
  {
    id: 'fs-write-outside-files', name: '写、删文件只在 ' + FILES_MODULE + ' 里', scope: 'product',
    patterns: [
      { re: new RegExp(String.raw`\b(?:import|export)\s*(?:type\s+)?\{[^}]*\b(?:${FS_WRITERS})(?:Sync)?\b[^}]*\}\s*from\s*${FS_MODULE}`, 'g'), what: '从 fs 载入写、删文件的函数' },
      { re: new RegExp(String.raw`\bimport\s+(?:\*\s*as\s+)?[\w$]+\s*(?:,\s*\{[^}]*\}\s*)?from\s*${FS_MODULE}`, 'g'), what: '整个载入 fs（命名空间或缺省导入）' },
      // 后面跟 .大写名字的是 JSDoc 里的类型（import('node:fs').Stats），不算；跟 .then、.rmSync 之类照样算。
      { re: new RegExp(String.raw`\b(?:import|require)\s*\(\s*${FS_MODULE}\s*\)(?!\s*\.\s*[A-Z])`, 'g'), what: '动态载入 fs' },
    ],
    allows: (file) => file === FILES_MODULE,
  },
  {
    id: 'machine-path', name: '要公开的文件里没有开发机路径', scope: 'public',
    patterns: [
      { re: /\/home\//g, what: '/home/' },
      { re: /~\/\.dsh/g, what: '~/.dsh' },
    ],
  },
]

/** dir（相对 root）下的全部文件（含子目录），相对 root、用 / 分隔；目录不在是空的。 @param {string} root @param {string} dir */
async function filesUnder(root, dir) {
  /** @type {import('node:fs').Dirent[]} */
  let entries
  try {
    entries = await readdir(join(root, dir), { recursive: true, withFileTypes: true })
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return []
    throw error
  }
  return entries.filter((entry) => entry.isFile()).map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/')).sort()
}

/** 第 8 条也管的桥文件：孤儿防护的两半（C1，看守进程的环境只给中立白名单）。 */
const ORPHAN_GUARD_FILES = /^bridge\/orphan-[^/]*\.js$/
/** 各范围的文件：产品文件是 bridge/**、host/runtime-*.js 与 core/child-env.js，要公开的是 tools/bridge-harness/** 与 poc/claude-bridge/**；第 8 条看 providers/runtime/** 的 JS 与 bridge/orphan-*.js。 @param {string} root */
async function scopes(root) {
  const host = (await filesUnder(root, 'host')).filter((file) => /^host\/runtime-[^/]*\.js$/.test(file))
  return {
    product: [...(await filesUnder(root, 'bridge')), ...host, ...(await filesUnder(root, 'core')).filter((file) => file === CHILD_ENV_MODULE)],
    public: [...(await filesUnder(root, 'tools/bridge-harness')), ...(await filesUnder(root, 'poc/claude-bridge'))],
    runtime: [...(await filesUnder(root, 'providers/runtime')).filter((file) => /\.m?js$/.test(file)), ...(await filesUnder(root, 'bridge')).filter((file) => ORPHAN_GUARD_FILES.test(file))],
  }
}

// ── 第 8 条（S1）：providers/runtime/ 不把整份环境交给子进程 ─────────────────────────────────
// 按 TypeScript 的语法树认写法；认不出的一律算不过（fail closed）：
//   a. 抄或列举一个对象的写法——对象、数组、实参里的展开（...x），for…in，COPY_CALLS 里的调用——它的对象要认得出不是环境：对象或数组字面量、new 出来的、
//      字符串，条件与 ?? || 的每一支（&& 看右边），数组方法（ARRAY_RESULT）的结果，或 RUNTIME_COPY_OK 里逐个写了理由的写法。
//      别的（env、base、parent、options.env、process.env、认不出的名字与调用）都不过：要从环境里取，只能经 core/child-env.js 的 childEnv。
//   b. 起子进程的调用（SPAWNERS，连 (options.spawn ?? spawn)(…) 这种写法）最后一个不是函数的实参要是对象字面量、写明 env 键：不写就是把整份进程环境
//      交出去；选项是变量、展开出来的认不出，不过。SDK 的 query 要在 options 字面量里写 env（不写 SDK 就用整份 process.env），
//      宿主终端的 spawnTerminal 要在它的参数字面量里写 env。
//   c. process.env 只许当缺省的来源：参数的缺省值（env = process.env）或 ?? 的右边；读其中一个变量（process.env.HOME）也行。别的（{ env: process.env }、
//      赋给变量、交给函数）不过。
/** 认得出不是环境、可以抄或列举的写法（文件 → 写法的原文 → 理由）。 */
const RUNTIME_COPY_OK = Object.freeze({
  'providers/runtime/claude-sdk.js': { kind: '一行额度的分类（rowKind 的结果）' },
  'providers/runtime/claude-pure.js': { unified: 'rate_limit_event 里的额度表' },
  'providers/runtime/index.js': { 'options.commands': '调用方给的命令名表（agy、claude 指到哪个文件）' },
  'bridge/orphan-guard.js': { message: '写给看守进程的一行（op 与 pid、ms 或 taskkill 的路径）' },
})
/** 抄或列举对象的调用（按写出来的样子认）。 */
const COPY_CALLS = new Set(['Object.entries', 'Object.keys', 'Object.values', 'Object.assign', 'Object.fromEntries', 'Object.getOwnPropertyNames',
  'Object.getOwnPropertyDescriptors', 'Object.create', 'Reflect.ownKeys', 'structuredClone', 'JSON.stringify'])
/** 结果是数组（不是环境）的方法。 */
const ARRAY_RESULT = new Set(['map', 'filter', 'split', 'slice', 'concat', 'flatMap', 'flat', 'toSorted'])
/** 起子进程的函数（node:child_process）；exec、execSync 写成 x.exec(…) 时只认 cp / childProcess / child_process 上的（别的是正则的 exec）。 */
const SPAWNERS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork'])

/** 一份 providers/runtime/ 的源码对第 8 条的问题。 @param {string} file @param {string} text @returns {Problem[]} */
function runtimeEnvProblems(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  /** @type {Problem[]} */
  const problems = []
  const report = (/** @type {ts.Node} */ node, /** @type {string} */ what) => problems.push({ rule: 'runtime-env-copy', file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, what })
  const ok = /** @type {Record<string, string>} */ (/** @type {Record<string, any>} */ (RUNTIME_COPY_OK)[file] ?? {})
  const textOf = (/** @type {ts.Node} */ node) => node.getText(source)
  /** 这个被抄、被列举的对象认得出不是环境。 @param {ts.Expression} node @returns {boolean} */
  const known = (node) => {
    if (ts.isParenthesizedExpression(node)) return known(node.expression)
    if (ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isNewExpression(node) || ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) return true
    if (ts.isConditionalExpression(node)) return known(node.whenTrue) && known(node.whenFalse)
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) return known(node.left) && known(node.right)
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) return known(node.right)
      return false
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ARRAY_RESULT.has(node.expression.name.text)) return true
    return Object.hasOwn(ok, textOf(node))
  }
  /** 调用的是哪个名字（spawn、options.spawn、(options.spawn ?? spawn) 都认成 spawn）。 @param {ts.Expression} node @returns {string | null} */
  const calleeName = (node) => {
    if (ts.isParenthesizedExpression(node)) return calleeName(node.expression)
    if (ts.isIdentifier(node)) return node.text
    if (ts.isPropertyAccessExpression(node)) return node.name.text
    if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return calleeName(node.left) ?? calleeName(node.right)
    return null
  }
  /** 对象字面量里写了这个键（属性或简写）。 @param {ts.Node | undefined} node @param {string} key */
  const literalProp = (node, key) => (node !== undefined && ts.isObjectLiteralExpression(node)
    ? node.properties.find((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name !== undefined && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key)
    : undefined)
  /** process.env（连 globalThis.process.env、process['env']）。 @param {ts.Node} node */
  const isProcessEnv = (node) => (ts.isPropertyAccessExpression(node) && node.name.text === 'env' && /(?:^|\.)process$/.test(textOf(node.expression)))
    || (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'env' && /(?:^|\.)process$/.test(textOf(node.expression)))
  /** process.env 当缺省来源、或只读其中一个变量。 @param {ts.Node} node */
  const allowedProcessEnv = (node) => {
    const parent = node.parent
    if (ts.isParameter(parent) && parent.initializer === node) return true
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && parent.right === node) return true
    return (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node
  }
  /** @param {ts.Node} node */
  const visit = (node) => {
    if ((ts.isSpreadAssignment(node) || ts.isSpreadElement(node)) && !known(node.expression)) report(node, '展开认不出不是环境的 ' + textOf(node.expression))
    if (ts.isForInStatement(node) && !known(node.expression)) report(node, 'for…in 列举认不出不是环境的 ' + textOf(node.expression))
    if (ts.isCallExpression(node)) {
      const callee = textOf(node.expression)
      if (COPY_CALLS.has(callee)) for (const arg of node.arguments) if (!known(arg)) report(arg, callee + ' 抄或列举认不出不是环境的 ' + textOf(arg))
      const name = calleeName(node.expression)
      // exec 也是正则的方法（re.exec(text)）：只有裸名或 child_process 命名空间上的才算起进程
      const regexExec = (name === 'exec' || name === 'execSync') && ts.isPropertyAccessExpression(node.expression) && !/^(?:cp|childProcess|child_process)$/.test(textOf(node.expression.expression))
      if (name !== null && SPAWNERS.has(name) && !regexExec) {
        const options = node.arguments.slice(1).filter((arg) => !ts.isArrowFunction(arg) && !ts.isFunctionExpression(arg)).at(-1)
        if (literalProp(options, 'env') === undefined) report(node, name + ' 的选项不是写明 env 的对象字面量（不写 env 就把整份进程环境交给子进程）')
      }
      if (name === 'spawnTerminal' && literalProp(node.arguments[0], 'env') === undefined) report(node, 'spawnTerminal 的参数不是写明 env 的对象字面量')
      if (name === 'query') {
        const options = literalProp(node.arguments[0], 'options')
        if (options === undefined || !ts.isPropertyAssignment(options) || literalProp(options.initializer, 'env') === undefined) report(node, 'SDK 的 query 没在 options 字面量里写 env（不写就用整份 process.env）')
      }
    }
    if (isProcessEnv(node) && !allowedProcessEnv(node)) report(node, 'process.env 只许当缺省的来源（参数缺省值、?? 的右边）')
    ts.forEachChild(node, visit)
  }
  visit(source)
  return problems
}

/** 一份文本对一条守门的问题。 @param {Rule} rule @param {string} file @param {string} text @returns {Problem[]} */
function check(rule, file, text) {
  if (rule.allows?.(file) === true) return []
  return rule.patterns.flatMap((pattern) => [...text.matchAll(pattern.re)].map((match) => ({
    rule: rule.id, file, line: text.slice(0, match.index).split('\n').length, what: pattern.what,
  })))
}

/** 扫一个仓库（或照它的样子搭的临时目录）：每条守门对它范围里的每个文件。 @param {string} root */
async function scan(root) {
  const files = await scopes(root)
  /** @type {Problem[]} */
  const problems = []
  for (const rule of RULES) {
    for (const file of files[rule.scope]) problems.push(...check(rule, file, await readFile(join(root, file), 'utf8')))
  }
  for (const file of files.runtime) problems.push(...runtimeEnvProblems(file, await readFile(join(root, file), 'utf8')))
  return { files, problems }
}

/** 按 root 下的 tsconfig.json 真建一次 tsc 程序，回程序里的文件（相对 root）。 @param {string} root */
function programFiles(root) {
  const read = ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile)
  assert.equal(read.error, undefined, '读不了 tsconfig.json')
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root)
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options })
  return program.getSourceFiles().map((source) => relative(root, source.fileName).split(sep).join('/'))
}

/** tsc 程序里不该有的：加载器、两个 SDK 的声明（G16）。 @param {string[]} files */
const programProblems = (files) => files.filter((file) => file === SDK_LOADER || /(?:^|\/)node_modules\/@(?:anthropic-ai|modelcontextprotocol)\//.test(file))

/** 搭一个临时仓库：放进给的文件（相对根）。 @param {import('node:test').TestContext} t @param {Record<string, string>} files */
async function seedRepo(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'bridge-guards-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), text)
  }
  return root
}

/**
 * 种子：每条守门的每个样式各一份故意违规的文件，放在子目录里（证明按目录扫到底）或 host/runtime-*.js。
 * @type {Array<{ rule: string, file: string, text: string }>}
 */
const SEEDS = [
  { rule: 'vendor-endpoint', file: 'bridge/deep/a/seed.js', text: "const url = 'https://api.anthropic.com/v1/x'\n" },
  { rule: 'vendor-endpoint', file: 'bridge/seed.js', text: "// 见 https://code.claude.com/docs\nexport const x = 1\n" },
  { rule: 'vendor-endpoint', file: 'host/runtime-seed.js', text: "export const ORIGIN = 'claude.ai'\n" },
  { rule: 'vendor-endpoint', file: 'bridge/drivers/seed.js', text: "const u = '//claude.ai/oauth'\n" },
  { rule: 'vendor-endpoint', file: 'bridge/seed.js', text: "const path = '/v1/messages?beta=true'\n" },
  { rule: 'vendor-endpoint', file: 'bridge/seed.js', text: "const path = '/api/oauth/usage'\n" },
  { rule: 'network-call', file: 'bridge/mcp/seed.js', text: 'await fetch (url)\n' },
  { rule: 'network-call', file: 'bridge/seed.js', text: "import https from 'node:https'\nhttps.request(options)\n" },
  { rule: 'network-call', file: 'host/runtime-seed.js', text: "import net from 'net'\nnet.connect(443, host)\n" },
  { rule: 'network-call', file: 'bridge/seed.js', text: "const { request } = await import('undici')\n" },
  { rule: 'network-call', file: 'bridge/seed.js', text: 'const socket = new WebSocket(url)\n' },
  { rule: 'vendor-credentials', file: 'bridge/drivers/deep/seed.js', text: "const file = join(dir, '.credentials.json')\n" },
  { rule: 'vendor-credentials', file: 'bridge/drivers/seed.js', text: 'const options = { resume: id, sessionStore }\n' },
  { rule: 'permission-bypass', file: 'bridge/drivers/seed.js', text: "const options = { permissionMode: 'bypassPermissions' }\n" },
  { rule: 'permission-bypass', file: 'bridge/drivers/seed.js', text: 'const options = { allowDangerouslySkipPermissions: true }\n' },
  { rule: 'permission-bypass', file: 'bridge/drivers/seed.js', text: "const args = ['--dangerously-skip-permissions']\n" },
  { rule: 'permission-bypass', file: 'host/runtime-seed.js', text: "options.permissionMode = 'acceptEdits'\n" },
  { rule: 'permission-bypass', file: 'bridge/seed.js', text: 'const options = { permissionMode: mode }\n' },
  { rule: 'client-identity', file: 'bridge/drivers/seed.js', text: "const headers = { 'User-Agent': 'claude-cli/2.1.332' }\n" },
  { rule: 'client-identity', file: 'bridge/drivers/seed.js', text: "const headers = { 'x-app': 'cli' }\n" },
  { rule: 'client-identity', file: 'bridge/drivers/seed.js', text: "const headers = { 'anthropic-beta': 'oauth-2025-04-20' }\n" },
  { rule: 'client-identity', file: CHILD_ENV_MODULE, text: "env.CLAUDE_CODE_ENTRYPOINT = 'sdk-ts'\n" },
  { rule: 'sdk-outside-loader', file: 'bridge/drivers/claude.js', text: "import { query } from '@anthropic-ai/claude-agent-sdk'\n" },
  { rule: 'sdk-outside-loader', file: 'bridge/drivers/claude-mcp.js', text: "const { Server } = await import(\"@modelcontextprotocol/sdk/server/index.js\")\n" },
  { rule: 'sdk-outside-loader', file: 'host/runtime-pool.js', text: "import { x } from `@anthropic-ai/sdk/x`\n" },
  { rule: 'fs-write-outside-files', file: 'bridge/deep/a/seed.js', text: "import { rm } from 'node:fs/promises'\n" },
  { rule: 'fs-write-outside-files', file: 'bridge/drivers/claude.js', text: "import { readFileSync, unlinkSync as drop } from 'node:fs'\n" },
  { rule: 'fs-write-outside-files', file: 'bridge/seed.js', text: "import {\n  readdir,\n  rename,\n} from \"fs/promises\"\n" },
  { rule: 'fs-write-outside-files', file: 'bridge/seed.js', text: "export { mkdir } from 'node:fs/promises'\n" },
  { rule: 'fs-write-outside-files', file: 'bridge/seed.js', text: "import { promises as fsp } from 'node:fs'\n" },
  { rule: 'fs-write-outside-files', file: 'bridge/seed.js', text: "import * as fs from 'fs/promises'\n" },
  { rule: 'fs-write-outside-files', file: 'host/runtime-seed.js', text: "import fs from 'node:fs'\n" },
  { rule: 'fs-write-outside-files', file: 'bridge/drivers/seed.js', text: "const { writeFile } = await import('node:fs/promises')\n" },
  { rule: 'fs-write-outside-files', file: 'bridge/seed.js', text: "const fs = require('fs')\n" },
  { rule: 'fs-write-outside-files', file: 'bridge/seed.js', text: "require('node:fs').rmSync(dir, { recursive: true })\n" },
  { rule: 'fs-write-outside-files', file: 'host/runtime-seed.js', text: "await import('fs/promises').then((fs) => fs.rm(dir))\n" },
  { rule: 'machine-path', file: 'poc/claude-bridge/evidence/e9/run.json', text: '{ "dir": "/home/someone/x" }\n' },
  { rule: 'machine-path', file: 'tools/bridge-harness/lib/seed.mjs', text: "const dsh = '~/.dsh/profiles/web'\n" },
]

/** 合规的写法：以后的步骤要这样写，守门不能拦。 */
const ALLOWED = {
  [SDK_LOADER]: "export async function loadSdk() {\n  const sdk = await import('@anthropic-ai/claude-agent-sdk')\n  const mcp = await import('@modelcontextprotocol/sdk/server/index.js')\n  return { sdk, mcp }\n}\n",
  [FILES_MODULE]: "import { lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises'\n/** @type {import('node:fs').Stats | null} */\nlet last = null\n",
  'bridge/drivers/claude.js': "import { readFileSync } from 'node:fs'\n/** @type {import('node:fs').Dirent | null} */\nlet entry = null\n// 包是 @anthropic-ai/claude-agent-sdk 的 anthropic-ai 一族，只经注入的加载器拿到\nconst options = { permissionMode: 'default', tools: [], settingSources: [] }\nexport const CLIENT_APP = 'forge-subscription/0.1.0'\n",
  [CHILD_ENV_MODULE]: "export const KEEP = ['PATH', 'HOME', 'LANG']\nexport const app = (version) => ({ CLAUDE_AGENT_SDK_CLIENT_APP: 'forge-subscription/' + version })\n",
  'host/runtime-switch.js': 'export class RuntimeAutoSwitch { prefetch() { return null } }\n',
  'poc/claude-bridge/README.md': '运行目录照 SEAMS_SCRATCH_ROOT，路径只从参数或环境变量读。\n',
}

/** 扫描范围以外的文件：守门不管（它们有别的规矩）。 */
const OUT_OF_SCOPE = {
  'host/service.js': "const url = 'https://claude.ai/x'\n",
  'core/inventory.js': "const headers = { 'User-Agent': 'x' }\n",
  'providers/runtime/claude-sdk.js': "await import('@anthropic-ai/claude-agent-sdk')\nimport { rm } from 'node:fs/promises'\n",
  'bridge-old/seed.js': "fetch('https://api.anthropic.com')\n",
  'tests/seed.test.mjs': "const p = '/home/x'\n",
}

test('守门对仓库全绿：产品文件与要公开的文件里没有违规的写法', async (t) => {
  const { files, problems } = await scan(ROOT)
  t.diagnostic('扫了产品文件 ' + files.product.length + ' 个、要公开的文件 ' + files.public.length + ' 个')
  assert.deepEqual(problems, [])
})

test('守门的每一条对它的种子变红：违规的文件藏在 bridge/ 的子目录或 host/runtime-*.js 里也扫得到', async (t) => {
  for (const rule of RULES) assert.ok(SEEDS.some((seed) => seed.rule === rule.id), rule.id + ' 没有种子')
  for (const seed of SEEDS) {
    const root = await seedRepo(t, { ...ALLOWED, ...OUT_OF_SCOPE, [seed.file]: seed.text })
    const { problems } = await scan(root)
    const label = seed.rule + ' ← ' + seed.file + '：' + JSON.stringify(seed.text)
    assert.ok(problems.length > 0, label + ' 没有变红')
    assert.ok(problems.every((problem) => problem.file === seed.file), label + ' 红在了别处：' + JSON.stringify(problems))
    assert.ok(problems.some((problem) => problem.rule === seed.rule), label + ' 红的不是这一条：' + JSON.stringify(problems))
  }
})

test('合规的写法（加载器里载入两个 SDK、permissionMode \'default\'、@anthropic-ai/ 包名、CLAUDE_AGENT_SDK_CLIENT_APP）与范围以外的文件都过', async (t) => {
  const root = await seedRepo(t, { ...ALLOWED, ...OUT_OF_SCOPE })
  const { files, problems } = await scan(root)
  assert.deepEqual(problems, [])
  assert.deepEqual(files.product, ['bridge/drivers/claude-files.js', 'bridge/drivers/claude-sdk-load.js', 'bridge/drivers/claude.js', 'host/runtime-switch.js', CHILD_ENV_MODULE])
  assert.deepEqual(files.public, ['poc/claude-bridge/README.md'])
})

test('G16：仓库的 tsc 程序里没有加载器，也没有两个 SDK 的声明', () => {
  const files = programFiles(ROOT)
  assert.ok(files.includes('types/runtime-driver.d.ts') && files.includes('types/runtime-pool.d.ts'), '程序里没有桥的接口声明')
  assert.deepEqual(programProblems(files), [])
})

test('G16 的种子：照仓库的 tsconfig.json，bridge/** 与 host/runtime-*.js 进程序、加载器不进；有文件 import 它或 SDK，就被拉进程序（变红）', async (t) => {
  const tsconfig = await readFile(join(ROOT, 'tsconfig.json'), 'utf8')
  const loader = "export async function loadSdk() { return await import('@anthropic-ai/claude-agent-sdk') }\n"
  const fakeSdk = {
    'package.json': JSON.stringify({ name: 'seed', type: 'module' }),
    'node_modules/@anthropic-ai/claude-agent-sdk/package.json': JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', version: '0.0.0', types: 'index.d.ts' }),
    'node_modules/@anthropic-ai/claude-agent-sdk/index.d.ts': 'export declare const query: unknown\n',
  }
  const quiet = await seedRepo(t, { 'tsconfig.json': tsconfig, ...fakeSdk, [SDK_LOADER]: loader, 'bridge/deep/b.js': 'export const b = 1\n', 'host/runtime-seed.js': 'export const r = 1\n' })
  const files = programFiles(quiet)
  assert.ok(files.includes('bridge/deep/b.js') && files.includes('host/runtime-seed.js'), 'tsconfig 的 include 没盖到 bridge/** 或 host/runtime-*.js：' + JSON.stringify(files.filter((file) => !file.includes('node_modules'))))
  assert.deepEqual(programProblems(files), [], '没人 import 时加载器也进了程序：tsconfig 的 exclude 没写它')

  const viaLoader = await seedRepo(t, { 'tsconfig.json': tsconfig, ...fakeSdk, [SDK_LOADER]: loader, 'bridge/deep/b.js': "import { loadSdk } from '../drivers/claude-sdk-load.js'\nexport const b = loadSdk\n" })
  assert.ok(programProblems(programFiles(viaLoader)).includes(SDK_LOADER), 'import 了加载器却没变红')

  const viaSdk = await seedRepo(t, { 'tsconfig.json': tsconfig, ...fakeSdk, 'host/runtime-seed.js': "import { query } from '@anthropic-ai/claude-agent-sdk'\nexport const q = query\n" })
  assert.ok(programProblems(programFiles(viaSdk)).some((file) => file.startsWith('node_modules/@anthropic-ai/')), 'import 了 SDK 却没变红')
})

test('仓库的 tsconfig.json 用目录通配盖桥的新文件，并明写排除加载器（G16）', async () => {
  const read = ts.readConfigFile(join(ROOT, 'tsconfig.json'), ts.sys.readFile)
  const config = /** @type {{ include: string[], exclude?: string[] }} */ (read.config)
  for (const glob of ['bridge/**/*.js', 'host/runtime-*.js', 'tests/fakes/**/*.js', 'tests/contracts/**/*.js']) assert.ok(config.include.includes(glob), '缺 ' + glob)
  assert.ok(config.exclude?.includes(SDK_LOADER), 'exclude 没写 ' + SDK_LOADER)
})

// ── 第 8 条（S1）的种子 ─────────────────────────────────────────────────────────

/** 每一种把整份环境交给子进程的写法，放在 providers/runtime/ 里（含子目录），守门必须红在这个文件上。 */
const RUNTIME_ENV_SEEDS = [
  'export function withoutBrowser(env) {\n  const next = { ...env }\n  return next\n}\n',
  'export const agyEnv = (base, home) => ({ ...base, HOME: home })\n',
  'export function copy(base) {\n  const env = {}\n  for (const [key, value] of Object.entries(base)) env[key] = value\n  return env\n}\n',
  'export const env = (options) => Object.assign({}, options.env)\n',
  'export function copy(parent) {\n  const out = {}\n  for (const key in parent) out[key] = parent[key]\n  return out\n}\n',
  'export const blank = (options) => Object.keys(options.env).filter((key) => /^CLAUDE/.test(key))\n',
  'export const clone = (env) => JSON.parse(JSON.stringify(env))\n',
  'export const names = (env) => Reflect.ownKeys(env)\n',
  'export const names = (e) => Object.getOwnPropertyNames(e)\n',
  'export const env = (make) => ({ ...make(), HOME: \'/nonexistent\' })\n',
  "import { spawn } from 'node:child_process'\nexport const go = (cmd, args) => spawn(cmd, args, { cwd: '/nonexistent' })\n",
  "import { execFile } from 'node:child_process'\nexport const go = (file, args, done) => execFile(file, args, (error, out) => done(out))\n",
  "import { spawn } from 'node:child_process'\nexport const go = (cmd, args, opts) => spawn(cmd, args, opts)\n",
  "import { spawn } from 'node:child_process'\nexport const go = (options) => (options.spawn ?? spawn)(options.command, options.args, { stdio: 'pipe' })\n",
  "import { spawn } from 'node:child_process'\nexport const go = (cmd, args) => spawn(cmd, args, { env: process.env })\n",
  'export const parent = () => {\n  const env = process.env\n  return env\n}\n',
  'export const clone = () => structuredClone(globalThis.process.env)\n',
  "export const read = (sdk, prompt) => sdk.query({ prompt, options: { cwd: '/nonexistent', settingSources: [] } })\n",
  "export const open = (options) => options.spawnTerminal({ argv: [options.command, 'setup-token'], cwd: options.cwd, rows: 50 })\n",
  "import cp from 'node:child_process'\nexport const go = (line) => cp.exec(line, (error, out) => out)\n",
]

/** 合规的写法：现在的 providers/runtime/ 就这样写，守门不能拦。 */
const RUNTIME_ENV_ALLOWED = [
  "import { childEnv } from '../../core/child-env.js'\nexport function agyEnv(base, home) {\n  return childEnv(base, home === null ? {} : { HOME: home, USERPROFILE: home })\n}\n",
  'export function create(options = {}) {\n  const env = options.env ?? process.env\n  return { ...(options.extra === undefined ? {} : { extra: options.extra }), home: process.env.HOME, path: env.PATH }\n}\n',
  "export async function find(command, env = process.env) {\n  return [...String(env.PATH ?? '').split(':').filter((dir) => dir !== '')]\n}\n",
  "import { spawn } from 'node:child_process'\nexport const go = (options) => (options.spawn ?? spawn)(options.command, options.args, { env: options.env, cwd: options.cwd })\n",
  "import { execFile } from 'node:child_process'\nexport const run = (file, args, options) => (options.execFile ?? execFile)(file, args, { windowsHide: true, env: options.env }, (error, stdout) => stdout)\n",
  "export const fail = (code, message) => Object.assign(new Error(message), { code })\nexport const byGroup = (groups) => Object.fromEntries(groups.map((group) => [group.name, []]))\n",
  'export const pick = (x, kind) => ({ ...(x === undefined ? {} : { x }), ...(kind && { kind }) })\n',
  "export const read = (sdk, prompt, env) => sdk.query({ prompt, options: { cwd: '/nonexistent', env } })\n",
  "export const open = (options, env) => options.spawnTerminal({ argv: [options.command, 'setup-token'], cwd: options.cwd, env, rows: 50 })\n",
  "const TOKEN = /sk-[a-z]+/\nexport const find = (options, text) => TOKEN.exec(text) ?? options.urlPattern.exec(text)\n",
]

test('第 8 条（S1）：providers/runtime/ 里每一种把整份环境交给子进程的写法都红，红在它自己的文件上', async (t) => {
  for (const [index, text] of RUNTIME_ENV_SEEDS.entries()) {
    const file = index % 2 === 0 ? 'providers/runtime/seed.js' : 'providers/runtime/deep/seed.mjs'
    const root = await seedRepo(t, { ...ALLOWED, [file]: text })
    const { problems } = await scan(root)
    const label = file + '：' + JSON.stringify(text)
    assert.ok(problems.length > 0, label + ' 没有变红')
    assert.ok(problems.every((problem) => problem.file === file && problem.rule === 'runtime-env-copy'), label + ' 红在了别处：' + JSON.stringify(problems))
  }
})

test('第 8 条（S1）：经白名单的写法、process.env 当缺省来源、写明 env 的起进程都过；范围外（providers/ 别处、bridge/）不管', async (t) => {
  /** @type {Record<string, string>} */
  const files = Object.fromEntries(RUNTIME_ENV_ALLOWED.map((text, index) => ['providers/runtime/ok-' + index + '.js', text]))
  const root = await seedRepo(t, { ...files, 'providers/grok/seed.js': RUNTIME_ENV_SEEDS[0], 'core/seed.js': RUNTIME_ENV_SEEDS[2] })
  const { files: scoped, problems } = await scan(root)
  assert.deepEqual(problems, [])
  assert.deepEqual(scoped.runtime, Object.keys(files).sort())
})

test('第 8 条（C1）：孤儿防护的两半（bridge/orphan-*.js）也归这一条：起看守进程不写明 env、把整份环境交出去都红；bridge/ 别的文件不归它', async (t) => {
  const bad = { 'bridge/orphan-guard.js': "import { spawn } from 'node:child_process'\nexport const start = (file) => spawn(process.execPath, [file], { stdio: ['pipe', 'ignore', 'ignore'], detached: true })\n",
    'bridge/orphan-watcher.js': "import { spawn } from 'node:child_process'\nexport const kill = (args) => spawn('taskkill', args, { env: process.env })\n" }
  const root = await seedRepo(t, { ...bad, 'bridge/other.js': bad['bridge/orphan-guard.js'] })
  const { files, problems } = await scan(root)
  assert.deepEqual(files.runtime, ['bridge/orphan-guard.js', 'bridge/orphan-watcher.js'])
  assert.deepEqual([...new Set(problems.filter((problem) => problem.rule === 'runtime-env-copy').map((problem) => problem.file))].sort(), ['bridge/orphan-guard.js', 'bridge/orphan-watcher.js'])
  assert.ok(!problems.some((problem) => problem.file === 'bridge/other.js' && problem.rule === 'runtime-env-copy'))
})

test('第 8 条（S1）：认得出不是环境的写法只认 RUNTIME_COPY_OK 里写明的那个文件，挪到别的文件就红', async (t) => {
  const root = await seedRepo(t, { 'providers/runtime/other.js': 'export const f = (kind) => ({ ...kind, n: 1 })\n' })
  const { problems } = await scan(root)
  assert.equal(problems.length, 1)
  assert.equal(problems[0].rule, 'runtime-env-copy')
})
