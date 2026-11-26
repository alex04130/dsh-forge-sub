// Static shape of client/index.js, checked with a real parser (acorn from the installed DSH).
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire('/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json')
const acorn = require('acorn')
const file = join(here, '..', '..', '..', 'client', 'index.js')
const source = readFileSync(file, 'utf8')
const say = (...a) => process.stdout.write(a.join(' ') + '\n')
const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true })
say('top-level statements:', ast.body.length, ast.body.map((n) => n.type).join(','))
const first = ast.body[0]
const call = first.expression
say('callee:', source.slice(call.callee.start, call.callee.end), '| args:', call.arguments.length, '| keys:', call.arguments[0].properties.map((p) => p.key.name).join(','))
const requires = []
const globals = new Map()
const walk = (node, visit) => {
  if (!node || typeof node.type !== 'string') return
  visit(node)
  for (const key of Object.keys(node)) {
    const value = node[key]
    if (Array.isArray(value)) for (const child of value) walk(child, visit)
    else if (value && typeof value.type === 'string') walk(value, visit)
  }
}
walk(ast, (node) => {
  if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require') requires.push(node.arguments[0].value + ' @' + node.loc.start.line)
  if (node.type === 'MemberExpression' && node.object.type === 'Identifier' && ['window', 'document', 'localStorage', 'sessionStorage', 'console', 'navigator', 'location', 'history'].includes(node.object.name)) {
    const name = node.object.name + '.' + (node.property.name ?? '[' + source.slice(node.property.start, node.property.end) + ']')
    globals.set(name, (globals.get(name) ?? []).concat(node.loc.start.line))
  }
  if (node.type === 'ImportDeclaration' || node.type === 'ExportDefaultDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ImportExpression') say('MODULE SYNTAX at line', node.loc.start.line)
  if (node.type === 'Identifier' && ['eval', 'Function', 'fetch', 'setInterval', 'XMLHttpRequest', 'WebSocket', 'postMessage', 'importScripts'].includes(node.name)) globals.set(node.name, (globals.get(node.name) ?? []).concat(node.loc.start.line))
  if (node.type === 'Property' && node.key && (node.key.name === 'dangerouslySetInnerHTML' || node.key.name === 'href' || node.key.name === 'src' || node.key.name === 'innerHTML')) globals.set('prop:' + node.key.name, (globals.get('prop:' + node.key.name) ?? []).concat(node.loc.start.line))
})
say('require():', requires.join(' | '))
for (const [name, lines] of [...globals].sort()) say(name.padEnd(34), lines.join(','))
say('bytes:', Buffer.byteLength(source), '| ends with newline:', source.endsWith('\n'), '| BOM:', source.charCodeAt(0) === 0xfeff, '| last chars:', JSON.stringify(source.slice(-6)))
