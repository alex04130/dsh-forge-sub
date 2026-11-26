// poc/dsh-heap：连到正在运行的 dsh web 进程的 Node inspector（只在本机回环上），强制回收两次后读 process.memoryUsage() 与活动句柄数。
// 用来在真实 DSH 上回答「这是泄漏，还是还没回收的垃圾」：进程的 RSS 会随任何活动上涨，只有回收后的 heapUsed 才说明问题。
//
// 用法：
//   kill -USR1 <dsh web 的 pid>          # 打开 inspector（127.0.0.1:9229）
//   node poc/dsh-heap.mjs <标签>          # 读一次
//   node poc/dsh-heap.mjs <标签> end      # 读最后一次，并让进程关掉 inspector
const label = process.argv[2] || ''
const list = await (await fetch('http://127.0.0.1:9229/json/list')).json()
const ws = new WebSocket(list[0].webSocketDebuggerUrl)
let seq = 0
const pending = new Map()
ws.onmessage = (event) => { const m = JSON.parse(event.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } }
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
const call = (method, params = {}) => new Promise((resolve) => { const id = ++seq; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })) })
await call('HeapProfiler.collectGarbage'); await call('HeapProfiler.collectGarbage')
const expr = process.argv[3] === 'end'
  ? 'JSON.stringify({ m: process.memoryUsage(), handles: process._getActiveHandles().length, end: (setTimeout(() => process._debugEnd(), 200), true) })'
  : 'JSON.stringify({ m: process.memoryUsage(), handles: process._getActiveHandles().length })'
const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true })
const v = JSON.parse(r.result.result.value)
const mb = (n) => (n / 1048576).toFixed(2)
console.log(label.padEnd(14), 'heapUsed', mb(v.m.heapUsed), 'MiB | heapTotal', mb(v.m.heapTotal), '| external', mb(v.m.external), '| arrayBuffers', mb(v.m.arrayBuffers), '| rss', mb(v.m.rss), '| handles', v.handles)
ws.close()
