// 守门「起真插件入口与官方 runtime 发现的测试都先隔离」的分类：读源码，认不出的一律算不过（fail closed）。
// 不是测试文件本身（npm test 只跑 tests/*.test.mjs）；tests/isolation-guard.test.mjs 用一张表测它，再拿它扫整个 tests/。
//
// classify(源码, 文件名) 是纯函数：不读盘、不起进程，给出这份源码载入了什么、怎么拿的、调了什么、有哪些认不出的地方。
// judge 把各文件的结论接成图（跟着 tests/ 下 helper 的 import 与再导出走），按下面的规矩给出不过的地方；读文件经调用方给的 read。
//
// 规矩（判不过就写明文件、行与原因）：
//   1. 测试命令跑的测试文件（package.json 的 test 里的 glob）凡是经任何路径载入插件入口（plugin.js）的，要调 tests/kimi-harness.mjs 的
//      isolateRuntimes，且至少认得出一处 apply 调用；不论哪个文件，插件入口的每一处 apply 都要带 commands。
//   2. 官方 runtime 的发现与起进程，绕过插件入口直接用的也一样（providers/runtime/）：createRuntimeProviders 要带 commands 与
//      loadClaudeSdk，readClaudeSlot 要带 loadSdk，agyLogin、claudeAuthLogin 要带 spawn——缺省的那一份会找这台机器上的 agy、
//      claude，或载入官方 SDK 起它自带的 Claude Code。commands 写成对象时要把 agy、claude 都指到别处。
//   3. 认得出的写法：import / export … from / import() / require / createRequire 出来的 require，单引号、双引号、模板字符串，
//      './../plugin.js'、'../plugin'（require 补扩展名）、'..'（包目录）、本包自己的名字（@forge/subscription，exports 的 '.'），
//      new URL('../plugin.js', import.meta.url)、fileURLToPath、pathToFileURL、path.join / resolve、import.meta.dirname、
//      const 绑定的字符串与拼接。拿法认得出：具名导入（不改名）、命名空间、解构（不改名、不带 ...rest）、只为副作用的载入、
//      原样再导出（export { apply } from / export * from / import 后 export { apply }）。
//   4. 认不出的都算不过：载入的路径不是上面这些能算出来的；拿到 apply（或上面那几个函数）之后改名、当值传走、拿去 .then；
//      apply 的选项不是读得出的对象；起子进程、worker、eval、new Function、vm 时传的代码或路径算不出来，或提到插件入口，
//      或用 shell、包管理器；node:module 的 register 一类；node:test 的 run；tests/ 下的符号链接；解析出错的源码；
//      tests/ 下不是 JS 的文件提到插件入口。
//   注释里、不是载入用的字符串里提到插件入口不算（它们到不了任何载入：载入的路径必须是算得出来的）。
import ts from 'typescript'
import { builtinModules } from 'node:module'
import { posix } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 插件入口（相对仓库根）。 */
export const PLUGIN_ENTRY = 'plugin.js'
/** isolateRuntimes 所在（相对仓库根）。 */
export const HARNESS = 'tests/kimi-harness.mjs'
export const ISOLATE = 'isolateRuntimes'
/**
 * 受看管的导出：module 相对仓库根；arg 是选项在第几个参数；needs 是选项里必须写出的键。
 * @type {ReadonlyArray<{ module: string, name: string, arg: number, needs: string[] }>}
 */
export const GUARDED = Object.freeze([
  { module: PLUGIN_ENTRY, name: 'apply', arg: 1, needs: ['commands'] },
  { module: 'providers/runtime/index.js', name: 'createRuntimeProviders', arg: 0, needs: ['commands', 'loadClaudeSdk'] },
  { module: 'providers/runtime/claude-sdk.js', name: 'readClaudeSlot', arg: 0, needs: ['loadSdk'] },
  { module: 'providers/runtime/login.js', name: 'agyLogin', arg: 0, needs: ['spawn'] },
  { module: 'providers/runtime/login.js', name: 'claudeAuthLogin', arg: 0, needs: ['spawn'] },
])

const JS_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/
/** 子进程、worker、eval 的参数里（仓库根的路径先换掉），算「提到插件入口」的写法。 */
const MENTION = /\bplugin(?:\.[cm]?[jt]sx?)?\b|@forge\/subscription\b/
/** 不是 JS 的文件里，算「提到插件入口」的写法。 */
const MENTION_IN_FILE = /\bplugin\.[cm]?[jt]sx?\b|(?:^|[\s'"`(=/])\.{1,2}\/plugin\b|@forge\/subscription\b/
const BUILTINS = new Set(builtinModules)
/** 能起别的代码的内置模块：code 里的名字一用就要认得出；safe 之外的名字（module、vm 的）一律认不出。 */
const CODE_MODULES = {
  child_process: { code: ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork', 'exec', 'execSync', 'ChildProcess'] },
  worker_threads: { code: ['Worker'] },
  vm: { code: ['runInThisContext', 'runInNewContext', 'runInContext', 'compileFunction', 'Script', 'SourceTextModule', 'SyntheticModule'] },
  module: { safe: ['builtinModules', 'isBuiltin', 'syncBuiltinESMExports', 'findSourceMap', 'SourceMap', 'enableCompileCache', 'getCompileCacheDir', 'flushCompileCache', 'constants', 'findPackageJSON', 'stripTypeScriptTypes'] },
  test: { code: ['run'] },
}
/** node 以外认得出的程序（只有这几样可以起；sh、npm、env、python 之类都认不出它们接下来跑什么）。 */
const KNOWN_PROGRAMS = new Set(['git'])
const NODE_CODE_FLAGS = new Set(['-e', '--eval', '-p', '--print'])
const NODE_PRELOAD_FLAGS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader'])

/**
 * @typedef {{ s?: string, u?: string, node?: true }} Value  s：字符串；u：URL（href）；node：process.execPath
 * @typedef {{ keys: string[], unreadable: boolean, commandsOk: boolean | null }} Options
 *   commandsOk：没有 commands 键是 null；写成对象却没把 agy、claude 都指到别处是 false
 * @typedef {{ type: 'call', line: number, text: string, spreadArgs: boolean, options: Options[] }
 *   | { type: 'member', line: number, text: string, name: string | null, call: null | { spreadArgs: boolean, options: Options[] } }
 *   | { type: 'export', line: number, text: string, exported: string }
 *   | { type: 'other', line: number, text: string }} Use
 *   一个名字的一处使用：被调用（带上各参数读出的键）；取成员（名字算不出是 null；typeof x 记成 name 为 '' 的成员、不算用）；原样再导出；别的
 * @typedef {{ imported: string, local: string, uses: Use[] }} Named
 * @typedef {{ none?: true, unknown?: string, named?: Named[], namespace?: { local: string, uses: Use[] }, rest?: true,
 *   direct?: Use, reexport?: Array<{ imported: string, exported: string }> | '*' }} Shape
 * @typedef {{ line: number, kind: 'import' | 'reexport' | 'dynamic' | 'require', spec: string | null, target: Target | null, shape: Shape, text: string }} Site
 * @typedef {{ file: string } | { builtin: string } | { external: string }} Target
 * @typedef {{ line: number, message: string }} Problem
 * @typedef {{
 *   sites: Site[],
 *   problems: Problem[],
 *   processTargets: Array<{ line: number, file: string, text: string }>,
 *   codeStrings: Array<{ line: number, code: string, cwd: string }>,
 * }} Verdict
 *   sites：载入处；problems：认不出的地方；processTargets：子进程、worker 要跑的文件；codeStrings：交给 eval、node -e、Worker eval 的代码
 * @typedef {{ root: string, exists: (abs: string) => boolean, packageName?: string, exports?: unknown }} Layout
 */

/** @param {ts.Node} node */
function skipOuter(node) {
  let n = node
  while (n !== undefined && (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n) || ts.isTypeAssertionExpression(n))) n = n.expression
  return n
}

/** @param {ts.Node} node 往外跳过括号、as 之类，回到真正用它的那一层 */
function outerOf(node) {
  let n = node
  while (n.parent !== undefined && (ts.isParenthesizedExpression(n.parent) || ts.isAsExpression(n.parent) || ts.isNonNullExpression(n.parent) || ts.isSatisfiesExpression(n.parent))) n = n.parent
  return n
}

/** @param {ts.SourceFile} sf @param {ts.Node} node */
const lineOf = (sf, node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
/** @param {ts.SourceFile} sf @param {ts.Node} node */
const textOf = (sf, node) => { const text = node.getText(sf).replace(/\s+/g, ' '); return text.length > 140 ? text.slice(0, 137) + '…' : text }
/** @param {Value | null} value */
const str = (value) => value?.s ?? value?.u ?? null

/** 包的 exports 里某个子路径对应的文件（只认字符串与常见条件）。 @param {unknown} exports @param {string} sub */
function exportTarget(exports, sub) {
  /** @type {any} */
  let entry = typeof exports === 'string' ? (sub === '.' ? exports : undefined) : /** @type {any} */ (exports)?.[sub]
  while (entry !== null && typeof entry === 'object') entry = entry.import ?? entry.node ?? entry.default ?? entry.require
  return typeof entry === 'string' ? entry : null
}

/**
 * 一个绝对路径在磁盘上对应哪个文件：本身、补扩展名、目录下的 index；仓库根（包目录）就是包的入口。
 * @param {string} abs @param {Layout} layout @returns {Target}
 */
function fileTarget(abs, layout) {
  const path = posix.normalize(abs).replace(/(.)\/$/, '$1')
  if (path === layout.root) {
    const entry = exportTarget(layout.exports, '.')
    return { file: posix.join(layout.root, entry ?? PLUGIN_ENTRY) }
  }
  for (const candidate of [path, ...['.js', '.mjs', '.cjs', '.json', '/index.js', '/index.mjs', '/index.cjs'].map((suffix) => path + suffix)]) {
    if (layout.exists(candidate)) return { file: candidate }
  }
  return { file: path }
}

/**
 * 载入的说明符（字符串或 URL）指到哪里；算不出来是 null。
 * @param {Value | null} value @param {string} fromDir 相对路径从哪个目录算 @param {Layout} layout @returns {Target | null}
 */
export function resolveSpecifier(value, fromDir, layout) {
  const spec = str(value)
  if (spec === null) return null
  if (spec.startsWith('node:')) return { builtin: spec.slice(5).replace(/\/.*$/, '') }
  if (BUILTINS.has(spec)) return { builtin: spec.replace(/\/.*$/, '') }
  if (spec.startsWith('file:')) {
    try { return fileTarget(fileURLToPath(spec), layout) } catch { return null }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(spec)) return null
  if (spec.startsWith('/')) return fileTarget(spec, layout)
  if (spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')) return fileTarget(posix.resolve(fromDir, spec), layout)
  if (spec.startsWith('#') || spec === '') return null
  const name = layout.packageName
  if (name !== undefined && (spec === name || spec.startsWith(name + '/'))) {
    const entry = exportTarget(layout.exports, '.' + spec.slice(name.length))
    return entry === null ? null : fileTarget(posix.join(layout.root, entry), layout)
  }
  return { external: spec }
}

/**
 * 读一份 JS 源码：语法树与只看这一个文件的符号表（不解析别的文件、不带 lib）。
 * @param {string} text @param {string} fileName
 */
function analyze(text, fileName) {
  const kind = /\.[cm]?ts$/.test(fileName) ? ts.ScriptKind.TS : /\.tsx$/.test(fileName) ? ts.ScriptKind.TSX : /\.jsx$/.test(fileName) ? ts.ScriptKind.JSX : ts.ScriptKind.JS
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind)
  /** @type {ts.CompilerHost} */
  const host = {
    getSourceFile: (name) => (name === fileName ? sf : undefined),
    getDefaultLibFileName: () => '/lib.d.ts',
    writeFile: () => {},
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (name) => name === fileName,
    readFile: (name) => (name === fileName ? text : undefined),
  }
  const program = ts.createProgram({ rootNames: [fileName], options: { allowJs: true, noLib: true, noResolve: true, types: [], noEmit: true, target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext }, host })
  return { sf, checker: program.getTypeChecker(), syntax: program.getSyntacticDiagnostics(sf) }
}

/**
 * 只看字面写着的载入（本模块自己的代码用：跟着它们找到插件入口；那里不按 tests/ 的规矩判）。
 * @param {string} text @param {string} fileName @param {Layout} layout @returns {Verdict}
 */
export function classifyLenient(text, fileName, layout) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  /** @type {Site[]} */
  const sites = []
  const dir = posix.dirname(fileName)
  /** @param {ts.Node} node */
  const visit = (node) => {
    /** @type {ts.Expression | undefined} */
    let spec
    /** @type {Site['kind'] | null} */
    let kind = null
    /** @type {Shape} */
    let shape = { none: true }
    if (ts.isImportDeclaration(node)) { spec = node.moduleSpecifier; kind = 'import' }
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      spec = node.moduleSpecifier; kind = 'reexport'
      shape = node.exportClause === undefined ? { reexport: '*' }
        : ts.isNamedExports(node.exportClause) ? { reexport: node.exportClause.elements.map((el) => ({ imported: (el.propertyName ?? el.name).text, exported: el.name.text })) }
          : { unknown: textOf(sf, node) }
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      spec = node.arguments[0]; kind = node.expression.kind === ts.SyntaxKind.ImportKeyword ? 'dynamic' : 'require'
    }
    if (kind !== null && spec !== undefined && ts.isStringLiteralLike(spec)) {
      sites.push({ line: lineOf(sf, node), kind, spec: spec.text, target: resolveSpecifier({ s: spec.text }, dir, layout), shape, text: textOf(sf, node) })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return { sites, problems: [], processTargets: [], codeStrings: [] }
}

/**
 * 分类一份 tests/ 下的源码。
 * @param {string} text 源码
 * @param {string} fileName 绝对路径（相对载入从它的目录算；import.meta.url 就是它）
 * @param {Layout} layout 仓库根、哪些文件存在、包名与 exports
 * @returns {Verdict}
 */
export function classify(text, fileName, layout) {
  const { sf, checker, syntax } = analyze(text, fileName)
  const dir = posix.dirname(fileName)
  /** @type {Verdict} */
  const verdict = { sites: [], problems: [], processTargets: [], codeStrings: [] }
  /** @param {ts.Node} node @param {string} message */
  const problem = (node, message) => { verdict.problems.push({ line: lineOf(sf, node), message }) }
  for (const diagnostic of syntax) {
    verdict.problems.push({ line: diagnostic.start === undefined ? 0 : sf.getLineAndCharacterOfPosition(diagnostic.start).line + 1, message: '解析出错，认不出：' + ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ') })
  }

  // ── 符号：每个名字被用在哪里 ──
  /** @type {Map<ts.Symbol, ts.Identifier[]>} */
  const refs = new Map()
  /** @param {ts.Identifier} id */
  const symbolAt = (id) => {
    const parent = id.parent
    if (ts.isShorthandPropertyAssignment(parent) && parent.name === id) return checker.getShorthandAssignmentValueSymbol(parent)
    if (ts.isExportSpecifier(parent) && !(parent.parent.parent.moduleSpecifier)) return (parent.propertyName ?? parent.name) === id ? checker.getExportSpecifierLocalTargetSymbol(parent) : undefined
    if ((ts.isPropertyAccessExpression(parent) || ts.isQualifiedName(parent)) && /** @type {any} */ (parent).name === id) return undefined
    if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isGetAccessor(parent) || ts.isSetAccessor(parent)) && parent.name === id) return undefined
    if ((ts.isBindingElement(parent) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && parent.propertyName === id) return undefined
    return checker.getSymbolAtLocation(id)
  }
  /** @param {ts.Node} node */
  const indexRefs = (node) => {
    if (ts.isIdentifier(node)) {
      const symbol = symbolAt(node)
      if (symbol !== undefined && !(symbol.declarations ?? []).some((decl) => /** @type {any} */ (decl).name === node)) {
        refs.set(symbol, [...(refs.get(symbol) ?? []), node])
      }
    }
    ts.forEachChild(node, indexRefs)
  }
  indexRefs(sf)
  /** @param {ts.Identifier} id 声明处的名字 */
  const usesOfDecl = (id) => { const symbol = checker.getSymbolAtLocation(id); return symbol === undefined ? [] : (refs.get(symbol) ?? []) }
  /** 没在本文件里声明的名字（全局；TS 自带的 globalThis、undefined 也没有声明）。 @param {ts.Identifier} id */
  const isGlobal = (id) => (symbolAt(id)?.declarations?.length ?? 0) === 0
  /** 仓库根换成一个记号：算出来的路径里那一截不算「提到」。 @param {string} text */
  const scrub = (text) => text.split(pathToFileURL(layout.root).href).join('<root>').split(layout.root).join('<root>')

  // ── 算值：字符串、URL、process.execPath ──
  /** const 绑定的初值。 @param {ts.Identifier} id */
  const constInit = (id) => {
    const decl = checker.getSymbolAtLocation(id)?.valueDeclaration
    if (decl === undefined || !ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) || decl.initializer === undefined) return undefined
    return (ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) !== 0 ? decl.initializer : undefined
  }
  /** 这个名字是从哪个模块 import 来的（具名、默认、命名空间；去掉 node: 前缀）；不是 import 来的就是 null。 @param {ts.Node} node */
  const importedFrom = (node) => {
    if (!ts.isIdentifier(node)) return null
    /** @type {ts.Node | undefined} */
    let n = checker.getSymbolAtLocation(node)?.declarations?.[0]
    while (n !== undefined && !ts.isImportDeclaration(n)) n = n.parent
    return n !== undefined && ts.isStringLiteralLike(n.moduleSpecifier) ? n.moduleSpecifier.text.replace(/^node:/, '') : null
  }
  /** 调的是不是从这几个模块 import 来的函数（f(…)、mod.f(…)、path.posix.f(…)）：本地同名的函数不算。 @param {ts.Node} callee @param {string[]} modules */
  const fromModule = (callee, modules) => {
    if (ts.isIdentifier(callee)) return modules.includes(importedFrom(callee) ?? '')
    if (!ts.isPropertyAccessExpression(callee)) return false
    let base = skipOuter(callee.expression)
    if (ts.isPropertyAccessExpression(base) && base.name.text === 'posix') base = skipOuter(base.expression)
    return modules.includes(importedFrom(base) ?? '')
  }
  /** @param {ts.Expression} callee */
  const calleeName = (callee) => {
    const node = skipOuter(callee)
    if (ts.isIdentifier(node)) return node.text
    if (ts.isPropertyAccessExpression(node)) return node.name.text
    return null
  }
  /** @param {ts.Node} node */
  const isImportMeta = (node) => ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword && node.name.text === 'meta'
  /**
   * @param {ts.Node | undefined} input @param {number} [depth]
   * @returns {Value | null}
   */
  const evaluate = (input, depth = 0) => {
    if (input === undefined || depth > 24) return null
    const node = skipOuter(input)
    if (ts.isStringLiteralLike(node)) return { s: node.text }
    if (ts.isTemplateExpression(node)) {
      let out = node.head.text
      for (const span of node.templateSpans) {
        const part = str(evaluate(span.expression, depth + 1))
        if (part === null) return null
        out += part + span.literal.text
      }
      return { s: out }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = str(evaluate(node.left, depth + 1))
      const right = str(evaluate(node.right, depth + 1))
      return left === null || right === null ? null : { s: left + right }
    }
    if (ts.isIdentifier(node)) {
      if (node.text === '__dirname' && isGlobal(node)) return { s: dir }
      if (node.text === '__filename' && isGlobal(node)) return { s: fileName }
      const init = constInit(node)
      return init === undefined ? null : evaluate(init, depth + 1)
    }
    if (ts.isPropertyAccessExpression(node)) {
      const name = node.name.text
      if (isImportMeta(node.expression)) {
        if (name === 'url') return { u: pathToFileURL(fileName).href }
        if (name === 'filename') return { s: fileName }
        if (name === 'dirname') return { s: dir }
        return null
      }
      if (ts.isIdentifier(node.expression) && node.expression.text === 'process' && isGlobal(node.expression) && name === 'execPath') return { node: true }
      const base = evaluate(node.expression, depth + 1)
      if (base?.u !== undefined && (name === 'href' || name === 'pathname')) return { s: new URL(base.u)[name] }
      return null
    }
    if (ts.isNewExpression(node) && calleeName(node.expression) === 'URL' && (fromModule(skipOuter(node.expression), ['url']) || (ts.isIdentifier(skipOuter(node.expression)) && isGlobal(/** @type {ts.Identifier} */ (skipOuter(node.expression)))))) {
      const [input0, base0] = node.arguments ?? []
      const href = str(evaluate(input0, depth + 1))
      if (href === null) return null
      const base = base0 === undefined ? undefined : str(evaluate(base0, depth + 1))
      if (base === null) return null
      try { return { u: new URL(href, base).href } } catch { return null }
    }
    if (ts.isCallExpression(node)) {
      const callee = skipOuter(node.expression)
      const name = calleeName(callee)
      const args = node.arguments.map((arg) => (ts.isSpreadElement(arg) ? null : evaluate(arg, depth + 1)))
      if (args.some((arg) => arg === null)) return null
      const strings = /** @type {string[]} */ (args.map(str))
      if (ts.isPropertyAccessExpression(callee) && isImportMeta(callee.expression) && name === 'resolve') {
        const target = resolveSpecifier(args[0] ?? null, dir, layout)
        return target !== null && 'file' in target ? { u: pathToFileURL(target.file).href } : null
      }
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'require' && name === 'resolve') {
        const target = resolveSpecifier(args[0] ?? null, dir, layout)
        return target !== null && 'file' in target ? { s: target.file } : null
      }
      // node:url、node:path 里 import 来的那几个；本地同名的函数、数组的 .join 之类不算
      const urlCall = fromModule(callee, ['url'])
      const pathCall = fromModule(callee, ['path', 'path/posix'])
      if (urlCall && name === 'fileURLToPath' && strings.length >= 1) { try { return { s: fileURLToPath(strings[0]) } } catch { return null } }
      if (urlCall && name === 'pathToFileURL' && strings.length >= 1) return { u: pathToFileURL(strings[0]).href }
      if (pathCall && name === 'join' && strings.length >= 1) return { s: posix.join(...strings) }
      if (pathCall && name === 'resolve' && strings.length >= 1) return { s: posix.resolve(layout.root, ...strings) }
      if (pathCall && name === 'dirname' && strings.length === 1) return { s: posix.dirname(strings[0]) }
      if (name === 'String' && ts.isIdentifier(callee) && isGlobal(callee) && strings.length === 1) return { s: strings[0] }
      if (name === 'toString' && ts.isPropertyAccessExpression(callee) && strings.length === 0) { const base = str(evaluate(callee.expression, depth + 1)); return base === null ? null : { s: base } }
      return null
    }
    return null
  }

  // ── 读选项：apply(ctx, { … }) 之类的第 n 个参数写出了哪些键 ──
  /** @param {ts.Identifier} id */
  const functionBodyOf = (id) => {
    const decl = checker.getSymbolAtLocation(id)?.valueDeclaration
    /** @type {ts.Node | undefined} */
    let fn = decl
    if (decl !== undefined && ts.isVariableDeclaration(decl)) fn = (ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) !== 0 ? decl.initializer : undefined
    if (fn === undefined) return undefined
    fn = skipOuter(fn)
    if (!(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) || ts.isFunctionDeclaration(fn)) || fn.body === undefined) return undefined
    if (!ts.isBlock(fn.body)) return fn.body
    const returns = fn.body.statements.filter(ts.isReturnStatement)
    return returns.length === 1 && returns[0] === fn.body.statements.at(-1) ? returns[0].expression : undefined
  }
  /**
   * @param {ts.Node | undefined} input @param {number} [depth]
   * @returns {{ keys: Map<string, ts.Node | null>, unreadable: boolean }}
   */
  const readKeys = (input, depth = 0) => {
    const unreadable = { keys: new Map(), unreadable: true }
    if (input === undefined || depth > 6) return unreadable
    const node = skipOuter(input)
    if (ts.isObjectLiteralExpression(node)) {
      /** @type {Map<string, ts.Node | null>} */
      const keys = new Map()
      let blind = false
      for (const prop of node.properties) {
        if (ts.isSpreadAssignment(prop)) {
          const inner = readKeys(prop.expression, depth + 1)
          for (const [key, value] of inner.keys) keys.set(key, value)
          blind ||= inner.unreadable
          continue
        }
        const name = prop.name === undefined ? null
          : ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) || ts.isNumericLiteral(prop.name) ? prop.name.text
            : ts.isComputedPropertyName(prop.name) ? str(evaluate(prop.name.expression)) : null
        if (name === null) { blind = true; continue }
        keys.set(name, ts.isPropertyAssignment(prop) ? prop.initializer : ts.isShorthandPropertyAssignment(prop) ? prop.name : null)
      }
      return { keys, unreadable: blind }
    }
    if (ts.isIdentifier(node)) { const init = constInit(node); return init === undefined ? unreadable : readKeys(init, depth + 1) }
    if (ts.isCallExpression(node) && ts.isIdentifier(skipOuter(node.expression))) {
      const body = functionBodyOf(/** @type {ts.Identifier} */ (skipOuter(node.expression)))
      return body === undefined ? unreadable : readKeys(body, depth + 1)
    }
    return unreadable
  }
  /** commands 写成对象时，agy 与 claude 都要指到别处（写出两个键，或展开 NO_RUNTIME_COMMANDS、某个 .commands）。 @param {ts.Node | null | undefined} value */
  const commandsCovered = (value) => {
    if (value === null || value === undefined) return true
    const node = skipOuter(value)
    if (!ts.isObjectLiteralExpression(node)) return true
    const { keys } = readKeys(node)
    if (keys.has('agy') && keys.has('claude')) return true
    return node.properties.some((prop) => ts.isSpreadAssignment(prop) && /(?:^|\.)(?:NO_RUNTIME_COMMANDS|commands)$/.test(prop.expression.getText(sf)))
  }
  /** @param {ts.NodeArray<ts.Expression> | undefined} args */
  const optionsOf = (args) => (args ?? []).map((arg) => {
    const { keys, unreadable } = readKeys(arg)
    return { keys: [...keys.keys()], unreadable, commandsOk: keys.has('commands') ? commandsCovered(keys.get('commands')) : null }
  })
  /** @param {ts.NodeArray<ts.Expression> | undefined} args */
  const hasSpread = (args) => (args ?? []).some((arg) => ts.isSpreadElement(arg))

  /** 一个名字的一处使用。 @param {ts.Identifier} id @returns {Use} */
  const useOf = (id) => {
    const line = lineOf(sf, id)
    if (ts.isExportSpecifier(id.parent)) return { type: 'export', line, text: textOf(sf, id.parent), exported: id.parent.name.text }
    const node = outerOf(id)
    const parent = node.parent
    if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === node) {
      return { type: 'call', line, text: textOf(sf, parent), spreadArgs: hasSpread(parent.arguments), options: optionsOf(parent.arguments) }
    }
    if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node) return memberUse(parent, line)
    if (ts.isTypeOfExpression(parent)) return { type: 'member', line, text: textOf(sf, parent), name: '', call: null }
    return { type: 'other', line, text: textOf(sf, parent) }
  }
  /** x.name / x['name'] 这一处：名字算不出是 null；被调用时带上参数。 @param {ts.PropertyAccessExpression | ts.ElementAccessExpression} access @param {number} line @returns {Use} */
  const memberUse = (access, line) => {
    const name = ts.isPropertyAccessExpression(access) ? access.name.text : str(evaluate(access.argumentExpression))
    const outer = outerOf(access)
    const call = (ts.isCallExpression(outer.parent) || ts.isNewExpression(outer.parent)) && outer.parent.expression === outer ? outer.parent : null
    return { type: 'member', line, text: textOf(sf, call ?? access), name, call: call === null ? null : { spreadArgs: hasSpread(call.arguments), options: optionsOf(call.arguments) } }
  }

  /**
   * import() / require() 的结果怎么拿的。
   * @param {ts.CallExpression} call @param {boolean} needsAwait import() 回的是 Promise：解构与命名空间要先 await
   * @returns {Shape}
   */
  const consumerShape = (call, needsAwait) => {
    /** @type {ts.Node} */
    let node = call
    let awaited = false
    for (;;) {
      const parent = node.parent
      if (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isNonNullExpression(parent)) { node = parent; continue }
      if (ts.isAwaitExpression(parent)) { node = parent; awaited = true; continue }
      break
    }
    const parent = node.parent
    if (ts.isExpressionStatement(parent) || ts.isVoidExpression(parent)) return { none: true }
    if (needsAwait && !awaited) return { unknown: textOf(sf, parent) }
    if (ts.isVariableDeclaration(parent) && parent.initializer === node) {
      if (ts.isIdentifier(parent.name)) return { namespace: { local: parent.name.text, uses: usesOfDecl(parent.name).map(useOf) } }
      if (ts.isObjectBindingPattern(parent.name)) return destructured(parent.name)
      return { unknown: textOf(sf, parent) }
    }
    if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node) return { direct: memberUse(parent, lineOf(sf, parent)) }
    return { unknown: textOf(sf, parent) }
  }
  /** @param {ts.ObjectBindingPattern} pattern @returns {Shape} */
  const destructured = (pattern) => {
    /** @type {Named[]} */
    const named = []
    for (const element of pattern.elements) {
      if (element.dotDotDotToken !== undefined) return { rest: true, unknown: textOf(sf, element) }
      const key = element.propertyName === undefined ? (ts.isIdentifier(element.name) ? element.name.text : null)
        : ts.isIdentifier(element.propertyName) || ts.isStringLiteralLike(element.propertyName) ? element.propertyName.text : null
      if (key === null || !ts.isIdentifier(element.name)) return { unknown: textOf(sf, element) }
      named.push({ imported: key, local: element.name.text, uses: usesOfDecl(element.name).map(useOf) })
    }
    return { named }
  }
  /** @param {ts.ImportClause | undefined} clause @returns {Shape} */
  const importShape = (clause) => {
    if (clause === undefined || clause.isTypeOnly) return { none: true }
    /** @type {Shape} */
    const shape = {}
    if (clause.name !== undefined) shape.named = [{ imported: 'default', local: clause.name.text, uses: usesOfDecl(clause.name).map(useOf) }]
    const bindings = clause.namedBindings
    if (bindings !== undefined && ts.isNamespaceImport(bindings)) shape.namespace = { local: bindings.name.text, uses: usesOfDecl(bindings.name).map(useOf) }
    if (bindings !== undefined && ts.isNamedImports(bindings)) {
      shape.named = [...(shape.named ?? []), ...bindings.elements.filter((el) => !el.isTypeOnly).map((el) => ({ imported: (el.propertyName ?? el.name).text, local: el.name.text, uses: usesOfDecl(el.name).map(useOf) }))]
    }
    return shape.named === undefined && shape.namespace === undefined ? { none: true } : shape
  }

  // ── 载入处 ──
  /** @type {Array<{ node: ts.Node, kind: Site['kind'], spec: ts.Node | undefined, fromDir: string, shape: () => Shape }>} */
  const pending = []
  /** 当 require 用的名字：全局的 require，或 createRequire 回的那个。 @param {ts.Identifier[]} ids @param {string} fromDir */
  const requireFunction = (ids, fromDir) => {
    for (const id of ids) {
      const node = outerOf(id)
      const parent = node.parent
      if (ts.isCallExpression(parent) && parent.expression === node) pending.push({ node: parent, kind: 'require', spec: parent.arguments[0], fromDir, shape: () => consumerShape(parent, false) })
      else if (ts.isPropertyAccessExpression(parent) && parent.expression === node && parent.name.text === 'resolve') continue
      else if (ts.isTypeOfExpression(parent)) continue
      else problem(id, '认不出这个 require 拿去做什么：' + textOf(sf, parent))
    }
  }
  /** @param {ts.Node} node */
  const findSites = (node) => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      pending.push({ node, kind: 'import', spec: node.moduleSpecifier, fromDir: dir, shape: () => importShape(clause) })
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      const clause = node.exportClause
      pending.push({
        node, kind: 'reexport', spec: node.moduleSpecifier, fromDir: dir,
        shape: () => (clause === undefined ? { reexport: '*' } : ts.isNamedExports(clause) ? { reexport: clause.elements.map((el) => ({ imported: (el.propertyName ?? el.name).text, exported: el.name.text })) } : { unknown: textOf(sf, node) }),
      })
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      pending.push({ node, kind: 'require', spec: node.moduleReference.expression, fromDir: dir, shape: () => ({ unknown: textOf(sf, node) }) })
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      pending.push({ node, kind: 'dynamic', spec: node.arguments[0], fromDir: dir, shape: () => consumerShape(node, true) })
    } else if (ts.isPropertyAccessExpression(node) && node.name.text === 'getBuiltinModule') {
      // process.getBuiltinModule('node:child_process') 也是一种拿内置模块的办法（不论经哪个对象拿到 process）
      const outer = outerOf(node)
      const call = outer.parent
      if (ts.isCallExpression(call) && call.expression === outer) pending.push({ node: call, kind: 'require', spec: call.arguments[0], fromDir: dir, shape: () => consumerShape(call, false) })
      else problem(node, '认不出 getBuiltinModule 拿去做什么：' + textOf(sf, call))
    } else if (ts.isIdentifier(node) && isGlobal(node) && !isDeclarationName(node)) {
      if (node.text === 'require') requireFunction([node], dir)
      else if (node.text === 'eval' || node.text === 'Function') codeCall(node, node.text)
      else if (['globalThis', 'global', 'self', 'window'].includes(node.text)) globalAccess(node)
      else if (node.text === 'process') processAccess(node)
      else if (node.text === 'module') moduleAccess(node)
    }
    ts.forEachChild(node, findSites)
  }
  /** @param {ts.Identifier} id */
  const isDeclarationName = (id) => {
    const parent = id.parent
    return (ts.isPropertyAccessExpression(parent) && parent.name === id) || (/** @type {any} */ (parent).name === id && !ts.isShorthandPropertyAssignment(parent) && !ts.isExportSpecifier(parent))
      || ((ts.isBindingElement(parent) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && parent.propertyName === id)
  }
  /** globalThis.eval、globalThis.require 之类；globalThis 当值传走也认不出（拿到它就能取 eval）。 @param {ts.Identifier} id */
  const globalAccess = (id) => {
    const node = outerOf(id)
    const parent = node.parent
    if (!((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node)) {
      if (!ts.isTypeOfExpression(parent)) problem(id, '认不出 ' + id.text + ' 拿去做什么：' + textOf(sf, parent))
      return
    }
    const name = ts.isPropertyAccessExpression(parent) ? parent.name.text : str(evaluate(parent.argumentExpression))
    if (name === null) problem(parent, '认不出 ' + id.text + ' 上拿的是什么：' + textOf(sf, parent))
    else if (name === 'eval' || name === 'Function') codeCall(parent, name)
    else if (name === 'process') processAccess(parent)
    else if (name === 'require' || name === 'module') problem(parent, '认不出：' + textOf(sf, parent))
  }
  /** CommonJS 的 module：module.require 当 require；module.exports 之类不管；别的（module.constructor._load 之类）认不出。 @param {ts.Identifier} id */
  const moduleAccess = (id) => {
    const node = outerOf(id)
    const parent = node.parent
    if (!((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node)) {
      if (!ts.isTypeOfExpression(parent)) problem(id, '认不出 module 拿去做什么：' + textOf(sf, parent))
      return
    }
    const name = ts.isPropertyAccessExpression(parent) ? parent.name.text : str(evaluate(parent.argumentExpression))
    if (name === 'require') {
      const outer = outerOf(parent)
      const call = outer.parent
      if (ts.isCallExpression(call) && call.expression === outer) pending.push({ node: call, kind: 'require', spec: call.arguments[0], fromDir: dir, shape: () => consumerShape(call, false) })
      else problem(parent, '认不出 module.require 拿去做什么：' + textOf(sf, call))
    } else if (name === null || !['exports', 'id', 'filename', 'loaded', 'path', 'paths', 'children', 'parent'].includes(name)) {
      problem(parent, '认不出：' + textOf(sf, parent))
    }
  }
  /** process.dlopen、process.binding 认不出。 @param {ts.Node} id process（或 globalThis.process） */
  const processAccess = (id) => {
    const node = outerOf(id)
    const parent = node.parent
    if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node) {
      const name = ts.isPropertyAccessExpression(parent) ? parent.name.text : str(evaluate(parent.argumentExpression))
      if (name === 'dlopen' || name === 'binding' || name === '_linkedBinding' || name === 'mainModule') problem(parent, '认不出：' + textOf(sf, parent))
    }
  }

  // ── 起别的代码的地方 ──
  /** eval、Function、vm 的代码：算得出就当一份源码再判；算不出就认不出。 @param {ts.Node} at @param {string} what */
  const codeCall = (at, what) => {
    const node = outerOf(at)
    const parent = node.parent
    if (!((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === node)) {
      if (ts.isTypeOfExpression(parent)) return
      // Function.prototype、x instanceof Function 不起代码；Function.constructor 之类照样认不出
      if (what === 'Function' && ts.isPropertyAccessExpression(parent) && parent.expression === node && parent.name.text === 'prototype') return
      if (what === 'Function' && ts.isBinaryExpression(parent) && parent.right === node && parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) return
      problem(at, '认不出 ' + what + ' 拿去做什么：' + textOf(sf, parent))
      return
    }
    // new Function 的每个参数都是代码（形参与函数体）；eval 与 vm 的代码是第一个参数
    const args = what === 'Function' ? (parent.arguments ?? []) : (parent.arguments ?? []).slice(0, 1)
    const values = args.map((arg) => (ts.isSpreadElement(arg) ? null : str(evaluate(arg))))
    if (values.some((value) => value === null) || values.length === 0) { problem(parent, '认不出交给 ' + what + ' 的代码：' + textOf(sf, parent)); return }
    const code = /** @type {string} */ (values.at(-1))
    if (MENTION.test(scrub(values.join('\n')))) problem(parent, '交给 ' + what + ' 的代码里提到插件入口：' + textOf(sf, parent))
    verdict.codeStrings.push({ line: lineOf(sf, parent), code, cwd: layout.root })
  }
  /** 一个调用（或 new）里所有算得出的字符串：提到插件入口就不过。 @param {ts.Node} call */
  const mentionsIn = (call) => {
    let found = false
    /** @param {ts.Node} node */
    const visit = (node) => {
      if (found) return
      if (ts.isExpression(node)) {
        const value = str(evaluate(node))
        if (value !== null && MENTION.test(scrub(value))) { found = true; return }
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(call, visit)
    return found
  }
  /**
   * node 的命令行：要跑的脚本、-e 的代码、--import 之类预载的文件。
   * @param {string[]} argv @param {string} cwd @param {ts.Node} at
   */
  const nodeArgv = (argv, cwd, at) => {
    let script = null
    let code = false
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]
      const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, null]
      if (NODE_CODE_FLAGS.has(flag)) {
        const value = inline ?? argv[++i]
        if (value === undefined) { problem(at, '认不出 node 的 ' + flag); return }
        verdict.codeStrings.push({ line: lineOf(sf, at), code: value, cwd }); code = true
      } else if (NODE_PRELOAD_FLAGS.has(flag)) {
        const value = inline ?? argv[++i]
        const target = value === undefined ? null : resolveSpecifier({ s: value }, cwd, layout)
        if (target === null) problem(at, '认不出 node 预载的 ' + String(value))
        else if ('file' in target) verdict.processTargets.push({ line: lineOf(sf, at), file: target.file, text: textOf(sf, at) })
      } else if (flag === '--test') {
        problem(at, '在子进程里起 node --test：认不出它跑哪些文件')
      } else if (!arg.startsWith('-')) {
        script = arg
        break
      }
    }
    if (script !== null && script !== '-') verdict.processTargets.push({ line: lineOf(sf, at), file: fileTarget(posix.resolve(cwd, script), layout).file, text: textOf(sf, at) })
    else if (!code) problem(at, '起 node 却认不出它跑什么：' + textOf(sf, at))
  }
  /** child_process 的一个调用。 @param {string} name @param {ts.CallExpression | ts.NewExpression} call */
  const processCall = (name, call) => {
    const args = call.arguments ?? []
    if (name === 'exec' || name === 'execSync' || name === 'ChildProcess') { problem(call, '经 shell 起子进程，认不出它跑什么：' + textOf(sf, call)); return }
    if (hasSpread(args)) { problem(call, '认不出起子进程的参数：' + textOf(sf, call)); return }
    if (mentionsIn(call)) { problem(call, '起子进程时提到插件入口：' + textOf(sf, call)); return }
    const [first, second, third] = args
    const argvNode = second !== undefined && ts.isArrayLiteralExpression(skipOuter(second)) ? /** @type {ts.ArrayLiteralExpression} */ (skipOuter(second)) : null
    const optionsNode = argvNode === null ? second : third
    if (argvNode === null && second !== undefined && !ts.isObjectLiteralExpression(skipOuter(second))) { problem(call, '认不出起子进程的参数：' + textOf(sf, call)); return }
    const argv = (argvNode?.elements ?? []).map((element) => (ts.isSpreadElement(element) ? null : str(evaluate(element))))
    if (argv.some((arg) => arg === null)) { problem(call, '认不出起子进程的参数：' + textOf(sf, call)); return }
    const options = optionsNode === undefined ? { keys: new Map(), unreadable: false } : readKeys(optionsNode)
    if (options.unreadable) { problem(call, '认不出起子进程的选项：' + textOf(sf, call)); return }
    if (options.keys.has('shell')) { problem(call, '经 shell 起子进程，认不出它跑什么：' + textOf(sf, call)); return }
    const cwdNode = options.keys.get('cwd')
    const cwd = cwdNode === undefined ? layout.root : str(evaluate(cwdNode ?? undefined))
    if (cwd === null) { problem(call, '认不出子进程的工作目录：' + textOf(sf, call)); return }
    const execArgvNode = options.keys.get('execArgv')
    /** @type {string[]} */
    let execArgv = []
    if (execArgvNode !== undefined) {
      const list = execArgvNode === null ? null : skipOuter(execArgvNode)
      const values = list !== null && ts.isArrayLiteralExpression(list) ? list.elements.map((element) => str(evaluate(element))) : [null]
      if (values.some((value) => value === null)) { problem(call, '认不出子进程的 execArgv：' + textOf(sf, call)); return }
      execArgv = /** @type {string[]} */ (values)
    }
    if (name === 'fork') {
      const modulePath = str(evaluate(first))
      if (modulePath === null) { problem(call, '认不出 fork 的模块：' + textOf(sf, call)); return }
      nodeArgv([...execArgv, modulePath.startsWith('file:') ? fileURLToPath(modulePath) : modulePath], cwd, call)
      return
    }
    const command = evaluate(first)
    if (command === null) { problem(call, '认不出起的是什么命令：' + textOf(sf, call)); return }
    const program = command.node === true ? 'node' : posix.basename(/** @type {string} */ (str(command)))
    if (program === 'node' || program === 'nodejs') nodeArgv(/** @type {string[]} */ (argv), cwd, call)
    else if (!KNOWN_PROGRAMS.has(program)) problem(call, '起 ' + program + ' 子进程，认不出它跑什么：' + textOf(sf, call))
  }
  /** new Worker(…)：eval 的代码当源码再判；文件当子进程要跑的脚本。 @param {ts.CallExpression | ts.NewExpression} call */
  const workerCall = (call) => {
    const args = call.arguments ?? []
    if (hasSpread(args)) { problem(call, '认不出 Worker 的参数：' + textOf(sf, call)); return }
    if (mentionsIn(call)) { problem(call, 'Worker 里提到插件入口：' + textOf(sf, call)); return }
    const options = args[1] === undefined ? { keys: new Map(), unreadable: false } : readKeys(args[1])
    if (options.unreadable) { problem(call, '认不出 Worker 的选项：' + textOf(sf, call)); return }
    const first = evaluate(args[0])
    if (first === null) { problem(call, '认不出 Worker 跑什么：' + textOf(sf, call)); return }
    if (options.keys.has('execArgv')) { problem(call, '认不出 Worker 的 execArgv：' + textOf(sf, call)); return }
    if (options.keys.has('eval')) { verdict.codeStrings.push({ line: lineOf(sf, call), code: /** @type {string} */ (str(first)), cwd: layout.root }); return }
    const where = first.u !== undefined ? (first.u.startsWith('file:') ? fileURLToPath(first.u) : null) : /** @type {string} */ (first.s)
    if (where === null) { problem(call, '认不出 Worker 跑什么：' + textOf(sf, call)); return }
    verdict.processTargets.push({ line: lineOf(sf, call), file: fileTarget(posix.resolve(layout.root, where), layout).file, text: textOf(sf, call) })
  }
  /**
   * 内置模块里能起代码的那几样：每一处用法都要认得出。
   * @param {string} builtin @param {string} name @param {Use} use @param {ts.Node} at
   */
  const builtinUse = (builtin, name, use, at) => {
    const spec = CODE_MODULES[/** @type {keyof typeof CODE_MODULES} */ (builtin)]
    const isCode = 'code' in spec ? spec.code.includes(name) : !spec.safe.includes(name)
    if (!isCode) return
    problem(at, '认不出 ' + builtin + '.' + name + ' 的用法：' + use.text)
  }
  /** 一个内置模块拿到的各个名字。 @param {string} builtin @param {Shape} shape @param {ts.Node} at */
  const builtinShape = (builtin, shape, at) => {
    if (!(builtin in CODE_MODULES)) return
    if (shape.unknown !== undefined) { problem(at, '认不出 ' + builtin + ' 拿去做什么：' + shape.unknown); return }
    if (shape.reexport !== undefined) { problem(at, '认不出：再导出 ' + builtin); return }
    if (shape.direct !== undefined) { if (shape.direct.type !== 'member' || shape.direct.name === null) problem(at, '认不出：' + shape.direct.text); else builtinMember(builtin, shape.direct.name, shape.direct, at); return }
    for (const named of shape.named ?? []) {
      if (named.imported === 'default') { for (const use of named.uses) namespaceUse(builtin, use, at); continue }
      for (const use of named.uses) builtinCall(builtin, named.imported, use, at)
    }
    for (const use of shape.namespace?.uses ?? []) namespaceUse(builtin, use, at)
  }
  /** @param {string} builtin @param {Use} use @param {ts.Node} at */
  const namespaceUse = (builtin, use, at) => {
    if (use.type === 'member' && use.name === '') return
    if (use.type !== 'member' || use.name === null) { problem(at, '认不出 ' + builtin + ' 拿去做什么：' + use.text); return }
    builtinMember(builtin, use.name, use, at)
  }
  /** @param {string} builtin @param {string} name @param {Use & { type: 'member' }} use @param {ts.Node} at */
  const builtinMember = (builtin, name, use, at) => {
    if (use.call === null) { builtinUse(builtin, name, use, at); return }
    builtinCall(builtin, name, { type: 'call', line: use.line, text: use.text, spreadArgs: use.call.spreadArgs, options: use.call.options }, at)
  }
  /** 内置模块里的一个函数被这样用了一次（调用的节点由行与文本找回）。 @param {string} builtin @param {string} name @param {Use} use @param {ts.Node} at */
  const builtinCall = (builtin, name, use, at) => {
    if (use.type === 'member' && use.name === '') return
    if (use.type !== 'call') { builtinUse(builtin, name, use, at); return }
    const call = callNodes.get(use.line + '\u0000' + use.text)
    if (call === undefined) { problem(at, '认不出：' + use.text); return }
    if (builtin === 'child_process' && CODE_MODULES.child_process.code.includes(name)) processCall(name, call)
    else if (builtin === 'worker_threads' && name === 'Worker') workerCall(call)
    else if (builtin === 'vm' && CODE_MODULES.vm.code.includes(name)) codeCall(call.expression, 'vm.' + name)
    else if (builtin === 'module' && name === 'createRequire') createRequireCall(call)
    else builtinUse(builtin, name, use, call)
  }
  /** createRequire(base) 回的 require：再找它的调用。 @param {ts.CallExpression | ts.NewExpression} call */
  const createRequireCall = (call) => {
    const base = evaluate(call.arguments?.[0])
    const basePath = base === null ? null : base.u !== undefined ? (base.u.startsWith('file:') ? fileURLToPath(base.u) : null) : /** @type {string} */ (base.s)
    if (basePath === null) { problem(call, '认不出 createRequire 的位置：' + textOf(sf, call)); return }
    const fromDir = basePath.endsWith('/') ? basePath : posix.dirname(basePath)
    const node = outerOf(call)
    const parent = node.parent
    if (ts.isVariableDeclaration(parent) && parent.initializer === node && ts.isIdentifier(parent.name)) requireFunction(usesOfDecl(parent.name), fromDir)
    else if (ts.isCallExpression(parent) && parent.expression === node) pending.push({ node: parent, kind: 'require', spec: parent.arguments[0], fromDir, shape: () => consumerShape(parent, false) })
    else problem(call, '认不出 createRequire 回的 require 拿去做什么：' + textOf(sf, parent))
  }
  /** 行与文本 → 调用节点（Use 只带数据，内置模块的调用要回到节点上再细看）。 @type {Map<string, ts.CallExpression | ts.NewExpression>} */
  const callNodes = new Map()
  /** @param {ts.Node} node */
  const indexCalls = (node) => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) callNodes.set(lineOf(sf, node) + '\u0000' + textOf(sf, node), node)
    ts.forEachChild(node, indexCalls)
  }
  indexCalls(sf)

  findSites(sf)
  for (let i = 0; i < pending.length; i++) {
    const { node, kind, spec, fromDir, shape: shapeOf } = pending[i]
    const value = spec === undefined || ts.isSpreadElement(spec) ? null : evaluate(spec)
    const target = resolveSpecifier(value, fromDir, layout)
    const shape = shapeOf()
    const site = { line: lineOf(sf, node), kind, spec: str(value), target, shape, text: textOf(sf, node) }
    verdict.sites.push(site)
    if (target === null) problem(node, '认不出载入的是什么：' + site.text)
    else if ('builtin' in target) builtinShape(target.builtin, shape, node)
  }
  verdict.problems.sort((a, b) => a.line - b.line)
  return verdict
}

/**
 * 测试命令（package.json 的 scripts.test）跑哪些文件：glob 换成正则，glob 前面那一截目录也要扫。
 * @param {unknown} script
 * @returns {{ patterns: RegExp[], dirs: string[], problems: string[] }}
 */
export function testScope(script) {
  /** @type {RegExp[]} */
  const patterns = []
  /** @type {string[]} */
  const dirs = []
  /** @type {string[]} */
  const problems = []
  if (typeof script !== 'string') return { patterns, dirs, problems: ['package.json 里没有 test 命令，认不出测试跑哪些文件'] }
  let runsTests = false
  for (const raw of script.split(/\s+|&&|\|\||;/).filter((token) => token !== '')) {
    if (raw === '--test') runsTests = true
    const token = raw.replace(/^--?[\w-]+=/, '').replace(/^['"]|['"]$/g, '')
    if (raw.startsWith('-') && token === raw) continue
    if (!token.includes('/') && !JS_FILE.test(token)) continue
    if (/[?[\]{}!]/.test(token)) { problems.push('认不出测试命令里的 ' + token); continue }
    const source = token.replace(/^\.\//, '')
    patterns.push(new RegExp('^' + source.split(/(\*\*\/|\*)/).map((part) => (part === '**/' ? '(?:.*/)?' : part === '*' ? '[^/]*' : part.replace(/[.+^$()|\\]/g, '\\$&'))).join('') + '$'))
    const segments = source.split('/')
    const fixed = segments.slice(0, segments.findIndex((segment) => segment.includes('*')) === -1 ? segments.length - 1 : segments.findIndex((segment) => segment.includes('*')))
    dirs.push(fixed.join('/'))
  }
  if (runsTests && patterns.length === 0) problems.push('node --test 没写文件：它自己找测试文件，守门认不出范围')
  if (dirs.includes('')) problems.push('测试命令跑仓库根下的文件：守门只扫目录')
  return { patterns, dirs: dirs.filter((path) => path !== ''), problems }
}

/**
 * 判整棵树。
 * @param {{ root: string, files: Iterable<string>, read: (rel: string) => string, links?: Iterable<string> }} tree
 *   root：仓库根的绝对路径；files：仓库里的文件（相对根，不含 node_modules、.git）；read：读其中一个；links：符号链接（相对根）
 * @returns {{ offenders: string[], entries: string[], reaching: string[] }}
 *   offenders：不过的地方（相对路径:行：原因）；entries：测试命令跑的文件；reaching：其中经任何路径载入插件入口的
 */
export function judge(tree) {
  const root = tree.root.replace(/\/$/, '')
  const files = new Set(tree.files)
  const abs = (/** @type {string} */ rel) => posix.join(root, rel)
  const rel = (/** @type {string} */ path) => posix.relative(root, path)
  const pkg = JSON.parse(tree.read('package.json'))
  /** @type {Layout} */
  const layout = { root, exists: (path) => files.has(rel(path)), packageName: pkg.name, exports: pkg.exports }
  /** @type {string[]} */
  const offenders = []
  const scope = testScope(pkg.scripts?.test)
  for (const message of scope.problems) offenders.push('package.json：' + message)
  const scanDirs = [...new Set(['tests', ...scope.dirs])]
  const scanned = (/** @type {string} */ path) => scanDirs.some((dirName) => path.startsWith(dirName + '/'))
  for (const link of tree.links ?? []) if (scanned(link)) offenders.push(link + '：符号链接，守门认不出它指到哪里')

  /** @type {Map<string, Verdict>} */
  const verdicts = new Map()
  /** @param {string} path 相对根 */
  const verdictOf = (path) => {
    let verdict = verdicts.get(path)
    if (verdict === undefined) {
      const text = files.has(path) ? tree.read(path) : ''
      verdict = scanned(path) ? classify(text, abs(path), layout) : JS_FILE.test(path) ? classifyLenient(text, abs(path), layout) : { sites: [], problems: [], processTargets: [], codeStrings: [] }
      verdicts.set(path, verdict)
    }
    return verdict
  }
  const scannedFiles = [...files].filter(scanned).sort()
  for (const path of scannedFiles) {
    if (JS_FILE.test(path)) for (const item of verdictOf(path).problems) offenders.push(path + ':' + item.line + '：' + item.message)
    else if (MENTION_IN_FILE.test(tree.read(path))) offenders.push(path + '：不是 JS 的文件提到插件入口，守门认不出它怎么用')
  }

  /** @param {Verdict} verdict */
  const edges = (verdict) => verdict.sites.flatMap((site) => (site.target !== null && 'file' in site.target ? [rel(site.target.file)] : []))
  /** @type {Map<string, boolean>} */
  const reachMemo = new Map()
  /** 经 import 之类（不算子进程）载入插件入口。只记最外层的结论（有环时里层的「没有」不一定对）。 @param {string} path @param {Set<string> | null} [seen] */
  const reaches = (path, seen = null) => {
    if (path === PLUGIN_ENTRY) return true
    if (reachMemo.has(path)) return /** @type {boolean} */ (reachMemo.get(path))
    const visiting = seen ?? new Set()
    if (visiting.has(path) || path.startsWith('..') || !files.has(path)) return false
    visiting.add(path)
    const result = edges(verdictOf(path)).some((next) => reaches(next, visiting))
    if (seen === null || result) reachMemo.set(path, result)
    return result
  }
  for (const path of scannedFiles) reaches(path)

  // 再导出：tests/ 的 helper（或本模块别处）把受看管的名字原样交出去，拿它的人也照样判
  /** @type {Map<string, Set<string>>} 受看管的「模块\u0000名字」→ 交出它的文件 */
  const holders = new Map(GUARDED.map((guarded) => [guarded.module + '\u0000' + guarded.name, new Set([guarded.module])]))
  holders.set(HARNESS + '\u0000' + ISOLATE, new Set([HARNESS]))
  for (let changed = true; changed;) {
    changed = false
    for (const path of [...verdicts.keys()]) {
      for (const site of verdictOf(path).sites) {
        if (site.target === null || !('file' in site.target)) continue
        const from = rel(site.target.file)
        for (const [key, set] of holders) {
          const name = key.split('\u0000')[1]
          if (!set.has(from) || set.has(path)) continue
          const shape = site.shape
          const passes = shape.reexport === '*'
            || (Array.isArray(shape.reexport) && shape.reexport.some((item) => item.imported === name && item.exported === name))
            || (shape.named ?? []).some((named) => named.imported === name && named.local === name && named.uses.some((use) => use.type === 'export' && use.exported === name))
          if (passes) { set.add(path); changed = true }
        }
      }
    }
  }

  /** 每个文件里，受看管的名字被调用的地方（judge 的结论用）。 @type {Map<string, Map<string, number>>} */
  const calls = new Map()
  for (const path of scannedFiles.filter((file) => JS_FILE.test(file))) {
    const verdict = verdictOf(path)
    const count = new Map()
    calls.set(path, count)
    /** @param {number} line @param {string} message */
    const flag = (line, message) => offenders.push(path + ':' + line + '：' + message)
    for (const site of verdict.sites) {
      if (site.target === null || !('file' in site.target)) continue
      const from = rel(site.target.file)
      for (const [key, set] of holders) {
        if (!set.has(from)) continue
        const [module, name] = key.split('\u0000')
        const guarded = GUARDED.find((item) => item.module === module && item.name === name)
        /** @param {Use} use @param {string} local */
        const checkCall = (use, local) => {
          if (use.type === 'export' && use.exported === name) return
          if (use.type === 'member' && use.name === '') return
          const call = use.type === 'call' ? use : use.type === 'member' && use.call !== null ? { ...use.call, text: use.text } : null
          if (call === null) { flag(use.line, '认不出 ' + local + ' 拿去做什么（' + module + ' 的 ' + name + '）：' + use.text); return }
          count.set(name, (count.get(name) ?? 0) + 1)
          if (guarded === undefined) return
          // 没写这个参数就是什么键都没带；参数里有展开（f(...args)）就认不出
          const options = call.spreadArgs ? undefined : (call.options[guarded.arg] ?? { keys: [], unreadable: false, commandsOk: null })
          if (options === undefined) { flag(use.line, '认不出 ' + name + ' 的选项：' + call.text); return }
          for (const need of guarded.needs) {
            if (!options.keys.includes(need)) flag(use.line, (options.unreadable ? '认不出 ' + name + ' 的选项里有没有 ' + need : name + ' 没带 ' + need) + '：' + call.text)
          }
          if (options.commandsOk === false) flag(use.line, name + ' 的 commands 没把 agy、claude 都指到别处：' + call.text)
        }
        const shape = site.shape
        if (shape.unknown !== undefined) { flag(site.line, '认不出 ' + from + ' 拿去做什么：' + shape.unknown); continue }
        if (Array.isArray(shape.reexport)) {
          for (const item of shape.reexport) if (item.imported === name && item.exported !== name) flag(site.line, '认不出：改名再导出 ' + name + '：' + site.text)
          if (shape.reexport.some((item) => item.imported === 'default')) flag(site.line, '认不出：再导出 default：' + site.text)
        }
        if (shape.direct !== undefined && shape.direct.type === 'member') {
          if (shape.direct.name === null) flag(site.line, '认不出：' + shape.direct.text)
          else if (shape.direct.name === name) checkCall(shape.direct, from)
        }
        for (const named of shape.named ?? []) {
          if (named.imported === 'default' && guarded !== undefined) { flag(site.line, '认不出：拿 ' + from + ' 的 default：' + site.text); continue }
          if (named.imported !== name) continue
          if (named.local !== name && guarded !== undefined) flag(site.line, '认不出：' + name + ' 改名成 ' + named.local + '：' + site.text)
          for (const use of named.uses) checkCall(use, named.local)
        }
        for (const use of shape.namespace?.uses ?? []) {
          if (use.type === 'member' && use.name === '') continue
          if (use.type !== 'member' || use.name === null) { flag(use.line, '认不出 ' + (shape.namespace?.local ?? '') + ' 拿去做什么（' + from + '）：' + use.text); continue }
          if (use.name === name) checkCall(use, (shape.namespace?.local ?? '') + '.' + name)
        }
      }
    }
    // 载入的文件仓库里没有（在仓库外，或是跑起来才写出来的）：认不出里面是什么
    for (const site of verdict.sites) {
      if (site.target !== null && 'file' in site.target && !files.has(rel(site.target.file))) flag(site.line, '载入的文件不在仓库里（或跑起来才有），认不出里面是什么：' + site.text)
    }
    // 子进程、worker 要跑的文件：是自己就不管（自己的规矩照样判）；别的文件载入插件入口、或仓库里没有，就认不出
    for (const item of verdict.processTargets) {
      const target = rel(item.file)
      if (target === path) continue
      if (!files.has(target)) flag(item.line, '子进程或 worker 跑的文件不在仓库里，认不出里面是什么：' + item.text)
      else if (reaches(target)) flag(item.line, '在子进程或 worker 里载入插件入口，认不出它隔离了没有：' + item.text)
    }
    // eval、-e、Worker eval 的代码：当一份源码再判；相对路径从工作目录算，也从这个文件的目录算
    for (const item of verdict.codeStrings) {
      const inners = [...new Set([item.cwd, posix.dirname(abs(path))])].map((where) => classify(item.code, posix.join(where, '[eval-' + item.line + '].cjs'), layout))
      for (const problem of inners[0].problems) flag(item.line, '交出去跑的代码里：' + problem.message)
      if (inners.some((inner) => edges(inner).some((next) => reaches(next)))) flag(item.line, '交出去跑的代码载入插件入口，认不出它隔离了没有')
      if (inners.every((inner) => edges(inner).some((next) => !files.has(next)))) flag(item.line, '交出去跑的代码载入仓库里没有的文件，认不出里面是什么')
    }
  }

  // 测试命令跑的文件：经任何路径载入插件入口的，要调 isolateRuntimes，且认得出 apply 调用
  const entries = scannedFiles.filter((path) => scope.patterns.some((pattern) => pattern.test(path)))
  const reaching = entries.filter((path) => reaches(path))
  for (const path of reaching) {
    if ((calls.get(path)?.get(ISOLATE) ?? 0) === 0) offenders.push(path + '：载入了插件入口（直接或经 helper），却没有调 tests/kimi-harness.mjs 的 isolateRuntimes')
    /** 这个文件与它经过的 helper（tests/ 下、也载入插件入口的）。 */
    const closure = new Set([path])
    for (const next of closure) for (const edge of edges(verdictOf(next))) if (scanned(edge) && JS_FILE.test(edge) && reaches(edge)) closure.add(edge)
    const applies = [...closure].reduce((sum, file) => sum + (calls.get(file)?.get('apply') ?? 0), 0)
    if (applies === 0) offenders.push(path + '：载入了插件入口，却认不出它的 apply 调用（守门认不出就算不过）')
  }
  return { offenders: [...new Set(offenders)].sort(), entries, reaching }
}
