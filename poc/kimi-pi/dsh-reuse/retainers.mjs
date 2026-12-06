// retainers.mjs：从 V8 堆快照里找「还活着的请求上下文」是被谁拉住的（r-memory 用）。
//   node retainers.mjs <快照.heapsnapshot> <上下文 id，如 forge-kimi#1> [结果.json]
//   node retainers.mjs --from-result <mem.mjs 的结果.json> <快照目录> <结果.json>   （对每个量点的活上下文样本各找一条，最多两个）
// 做法：找 id 字段等于这个字符串的对象，沿「被谁引用」反向广搜（跳过弱引用边）到 GC 根，打印最短的一条引用链。
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

if (process.argv[2] === '--from-result') {
  const [, resultFile, snapDir, outFile] = process.argv.slice(2)
  const result = JSON.parse(readFileSync(resultFile, 'utf8'))
  const all = []
  for (const p of result.points) {
    const snapFile = `${snapDir}/${p.label}.heapsnapshot`
    if (!existsSync(snapFile)) continue
    for (const s of p.weak.sample.slice(0, 2)) all.push({ point: p.label, ...find(snapFile, s.id) })
  }
  writeFileSync(outFile, JSON.stringify(all, null, 2) + '\n')
  for (const r of all) {
    console.log(`[${r.point}] ${r.wanted} retained=${r.paths[0]?.reachedRoot ?? false}`)
    for (const step of r.paths[0]?.chain ?? []) console.log(`    ${step.from}${step.edge === null ? '' : `  --${step.edge}-->`}`)
  }
  process.exit(0)
}

const [file0, wanted0, out0] = process.argv.slice(2)
const single = find(file0, wanted0)
if (out0) writeFileSync(out0, JSON.stringify(single, null, 2) + '\n')
for (const p of single.paths) {
  console.log(`retained=${p.reachedRoot}`)
  for (const step of p.chain) console.log(`  ${step.from}${step.edge === null ? '' : `  --${step.edge}-->`}`)
}
if (single.targets === 0) console.log(`no object with id=${wanted0} in the snapshot (not retained)`)

function find(file, wanted) {
const snap = JSON.parse(readFileSync(file, 'utf8'))
const { node_fields: nf, edge_fields: ef, node_types: [nodeTypes], edge_types: [edgeTypes] } = snap.snapshot.meta
const N = nf.length
const E = ef.length
const { nodes, edges, strings } = snap
const nodeCount = nodes.length / N
const iType = nf.indexOf('type'); const iName = nf.indexOf('name'); const iEdges = nf.indexOf('edge_count')
const jType = ef.indexOf('type'); const jName = ef.indexOf('name_or_index'); const jTo = ef.indexOf('to_node')
const firstEdge = new Uint32Array(nodeCount + 1)
for (let n = 0, e = 0; n < nodeCount; n++) { firstEdge[n] = e; e += nodes[n * N + iEdges] * E; firstEdge[n + 1] = e }
const typeOf = (n) => nodeTypes[nodes[n * N + iType]]
const nameOf = (n) => strings[nodes[n * N + iName]]
const edgeName = (e) => {
  const t = edgeTypes[edges[e + jType]]
  return t === 'element' || t === 'hidden' ? `[${edges[e + jName]}]` : strings[edges[e + jName]]
}
/** 字符串节点的内容（ConsString 沿 first / second 拼回来；别的类型给 null）。 */
function stringValue(n, depth = 0) {
  const t = typeOf(n)
  if (t === 'string') return nameOf(n)
  if (t !== 'concatenated string' || depth > 64) return null
  let first = null
  let second = null
  for (let e = firstEdge[n]; e < firstEdge[n + 1]; e += E) {
    const name = strings[edges[e + jName]]
    if (name === 'first') first = stringValue(edges[e + jTo] / N, depth + 1)
    if (name === 'second') second = stringValue(edges[e + jTo] / N, depth + 1)
  }
  return first === null || second === null ? null : first + second
}
// 反向边
const rev =Array.from({ length: nodeCount }, () => [])
for (let n = 0; n < nodeCount; n++) {
  for (let e = firstEdge[n]; e < firstEdge[n + 1]; e += E) {
    const t = edgeTypes[edges[e + jType]]
    if (t === 'weak') continue
    rev[edges[e + jTo] / N].push([n, e])
  }
}
// 目标：有一条名为 id 的属性边指向字符串 wanted 的对象
// （只认真正的请求上下文：还要有 attempt、closed、route 三个属性；mem.mjs 记下的样本摘要也有 id，不算）
const targets = []
for (let n = 0; n < nodeCount; n++) {
  if (typeOf(n) !== 'object') continue
  let idMatches = false
  const props = new Set()
  for (let e = firstEdge[n]; e < firstEdge[n + 1]; e += E) {
    if (edgeTypes[edges[e + jType]] !== 'property') continue
    const prop = strings[edges[e + jName]]
    props.add(prop)
    if (prop === 'id') {
      const to = edges[e + jTo] / N
      // 模板字符串拼出来的 id 在快照里常是 concatenated string（ConsString）：名字是「(concatenated string)」，内容在 first / second 两条边上
      if (stringValue(to) === wanted) idMatches = true
    }
  }
  if (idMatches && props.has('attempt') && props.has('closed') && props.has('route')) targets.push(n)
}
const paths = []
for (const target of targets) {
  const prev = new Map([[target, null]])
  const queue = [target]
  let root = null
  let head = 0
  while (head < queue.length && root === null) {
    const n = queue[head++]
    for (const [from, e] of rev[n]) {
      if (prev.has(from)) continue
      prev.set(from, [n, e])
      if (from === 0) { root = from; break }
      queue.push(from)
    }
  }
  const chain = []
  for (let n = root; n !== null && n !== target;) {
    const [child, e] = prev.get(n)
    chain.push({ from: `${typeOf(n)} ${nameOf(n).slice(0, 80)}`, edge: edgeName(e) })
    n = child
  }
  chain.push({ from: `${typeOf(target)} ${nameOf(target)} (the context)`, edge: null })
  paths.push({ target, reachedRoot: root !== null, chain })
}
return { snapshot: file, wanted, targets: targets.length, paths }
}
