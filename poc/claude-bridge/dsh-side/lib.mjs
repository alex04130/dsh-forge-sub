// dsh-side/lib：E5 各实验共用的东西（不是实验）。在 DSH 进程里跑，只用 h 给的东西与 Node 自带模块，不 import DSH 的包。
//   createProbeRoute(h, opts)：一条脚本化的探针路由。每个请求记下：会话、purpose、发起它的 Agent（currentInitiator）、
//     那时读到的工作目录、signal 何时中止（毫秒，performance 时钟）、怎样结束；可按会话排步、按标签认领子代理的会话。
//     它就是「桥」在 DSH 一侧能看到的全部：E5 问的都是 DSH 交给适配器什么、什么时候交。
//   proveIsolation(h)：在沙箱里证明主人的厂商目录被盖住、公网地址连不上（不发任何请求：没有网络命名空间之外的路由）。
import { createHash } from 'node:crypto'
import { readFileSync, statSync, existsSync } from 'node:fs'
import net from 'node:net'
import dns from 'node:dns'

/** 毫秒，带小数，进程内单调可比（performance 时钟换成 epoch）。 */
export const now = () => performance.timeOrigin + performance.now()

export function textOf(message) {
  return (message?.content ?? []).map((block) => (block.type === 'text' || block.type === 'reasoning' ? block.text : `[${block.type}${block.name ? ':' + block.name : ''}]`)).join('')
}

export function jsonable(value) {
  try { return JSON.parse(JSON.stringify(value ?? null, (_k, v) => (typeof v === 'bigint' ? String(v) : v))) } catch { return String(value) }
}

export async function until(fn, { timeoutMs = 30_000, stepMs = 50, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await new Promise((r) => setTimeout(r, stepMs))
  }
  throw new Error(`until: ${timeoutMs}ms 内没等到 ${what}`)
}

/** 精简事件，给证据用。 */
export function brief(event) {
  const d = event.data ?? {}
  const out = { seq: event.seq, type: event.type }
  if (event.type === 'turn/end') out.reason = d.reason
  else if (event.type === 'tool/call') { out.name = d.name; out.callId = d.callId }
  else if (event.type === 'tool/result') { out.callId = d.message?.toolCallId; out.isError = d.message?.isError ?? false; out.error = d.error ?? null; out.text = textOf(d.message).slice(0, 300) }
  else if (event.type === 'user/message') { out.kind = d.source?.kind; out.text = textOf(d).slice(0, 200) }
  else if (event.type.startsWith('tool/ptc-dispatch')) out.data = jsonable(d)
  else if (event.type.startsWith('compaction/') || event.type.startsWith('workspace-root') || event.type === 'model/selection' || event.type.startsWith('subagent/')) out.data = jsonable(d)
  else if (event.type === 'request/header') out.data = { reason: d.reason, startsSeries: d.startsSeries ?? false }
  return out
}

/** DSH 认的失败对象：自有数据属性 code 与 failure，两者一致（同接缝小样 fake-model.js 的 llmError）。 */
export function llmError(code, message = `e5-probe: ${code}`) {
  const error = new Error(message)
  const failure = Object.freeze({ message, code })
  Object.defineProperty(error, 'code', { value: code, enumerable: true, writable: false })
  Object.defineProperty(error, 'failure', { value: failure, enumerable: true, writable: false })
  return error
}

/** 等 ms（Infinity = 一直等）；signal 中止就以 ABORTED 失败（一个守规矩的适配器就该这样）。 */
export function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(llmError('ABORTED', 'e5-probe: aborted'))
    const timer = Number.isFinite(ms) ? setTimeout(done, ms) : undefined
    function done() { signal?.removeEventListener('abort', onAbort); resolve() }
    function onAbort() { clearTimeout(timer); reject(llmError('ABORTED', 'e5-probe: aborted')) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function describeReason(reason) {
  if (reason === undefined) return null
  if (reason instanceof Error) return { name: reason.name, message: String(reason.message).slice(0, 300), code: reason.code ?? null }
  if (typeof reason === 'object') return jsonable(reason)
  return String(reason)
}

const sha = (value) => createHash('sha1').update(value).digest('hex').slice(0, 16)

/** 一条消息「模型看得到的部分」的指纹：角色、内容、工具调用 id（不含消息 id 与来源元数据）。 */
export function contentHash(message) {
  return sha(JSON.stringify({ role: message.role, content: message.content, toolCallId: message.toolCallId ?? null, isError: message.isError ?? false }))
}

/**
 * 脚本化的探针路由。
 * @param {any} h
 * @param {{ route?: string, models?: Record<string, { contextWindow?: number }>, digest?: boolean, onRequest?: (rec: any, request: any) => void }} [opts]
 *   digest：每个请求记下每条消息的指纹与长度（V3a 用来判断「只是在后面追加」还是「前面被改了」）。
 */
export function createProbeRoute(h, opts = {}) {
  const route = opts.route ?? 'e5-probe'
  const models = opts.models ?? { probe: { contextWindow: 200_000 } }
  const records = []
  const scripts = new Map() // sessionId → steps 数组或 (request, rec) => step
  const claims = [] // { label, tag, steps, sessionId }
  const purposes = new Map()
  let seq = 0

  const info = (provider, id) => ({ provider, id, name: `E5 probe ${id}`, inputModalities: ['text'], context: { contextWindow: models[id]?.contextWindow ?? 200_000 }, ...(models[id]?.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: models[id].defaultMaxTokens }) })

  function initiatorView() {
    const out = { initiator: null, initiatorCwd: null, headerCwd: null, cwdExists: null }
    try {
      const agent = h.ctx.get('agents')?.currentInitiator?.()
      if (agent !== undefined) {
        out.initiator = agent.id
        out.headerCwd = agent.session?.header?.cwd ?? null
        const wd = h.ctx.get('workingDirectory')
        if (wd !== undefined) { out.initiatorCwd = wd.get(agent.session); out.cwdExists = existsSync(out.initiatorCwd) }
      }
    } catch (error) { out.error = String(error?.message ?? error) }
    return out
  }

  function pick(request, rec) {
    if (rec.purpose !== null) {
      const handler = purposes.get(rec.purpose) ?? purposes.get('*')
      if (handler !== undefined) return typeof handler === 'function' ? handler(request, rec) : handler
      if (rec.purpose === 'compaction') return { text: '<summary>e5 probe compaction summary</summary>' }
      if (rec.purpose === 'session-title') return { text: 'e5 probe session' }
      return { text: `[e5-probe ${rec.purpose}]` }
    }
    let script = rec.sessionId === null ? undefined : scripts.get(rec.sessionId)
    if (script === undefined) {
      const userText = (request.messages ?? []).filter((m) => m.role === 'user').map((m) => textOf(m)).join('\n')
      const claim = claims.find((c) => c.sessionId === undefined && c.tag.test(userText))
      if (claim !== undefined) {
        claim.sessionId = rec.sessionId
        script = typeof claim.steps === 'function' ? claim.steps : [...claim.steps]
        scripts.set(rec.sessionId, script)
        rec.claimed = claim.label
      }
    }
    if (typeof script === 'function') return script(request, rec)
    if (Array.isArray(script) && script.length > 0) {
      const next = script.shift()
      return typeof next === 'function' ? next(request, rec) : next
    }
    rec.unscripted = true
    return { text: '[e5-probe: no script]' }
  }

  async function* stream(request) {
    const signal = request.signal
    const rec = {
      seq: ++seq,
      t0: now(),
      sessionId: request.sessionId ?? null,
      purpose: request.purpose ?? null,
      model: request.model,
      ...initiatorView(),
      messageCount: (request.messages ?? []).length,
      last: (() => { const m = (request.messages ?? []).at(-1); return m === undefined ? null : { role: m.role, kind: m.source?.kind ?? null, text: textOf(m).slice(0, 160) } })(),
      tools: (request.tools ?? []).map((t) => t.name),
      aborted: null,
      end: null,
    }
    if (opts.digest === true) {
      rec.digest = (request.messages ?? []).map((m) => ({ hash: contentHash(m), role: m.role, kind: m.source?.kind ?? null, chars: JSON.stringify(m.content ?? []).length, ...(m.role === 'tool' ? { callId: m.toolCallId ?? null } : {}) }))
    }
    const onAbort = () => { rec.aborted = { at: now(), reason: describeReason(signal.reason) } }
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true })
    records.push(rec)
    try { opts.onRequest?.(rec, request) } catch (error) { rec.onRequestError = String(error) }
    try {
      const step = (await pick(request, rec)) ?? {}
      rec.step = { text: step.text?.slice?.(0, 120) ?? null, calls: (step.toolCalls ?? []).map((c) => c.name).concat(step.runCode === undefined ? [] : ['run_code']), stall: step.stall ?? null }
      if (signal?.aborted) throw llmError('ABORTED', 'e5-probe: aborted before start')
      if (step.stall !== undefined && step.stall !== false) {
        rec.stallStartedAt = now()
        await sleepAbortable(step.stall === true ? Infinity : step.stall, signal)
      }
      if (step.error !== undefined) throw llmError(step.error.code ?? step.error, step.error.message)
      let index = 0
      let emitted = 0
      if (step.reasoning !== undefined) {
        yield { type: 'block-start', index, blockType: 'reasoning' }
        yield { type: 'reasoning-delta', index, text: step.reasoning }
        yield { type: 'block-end', index, block: { type: 'reasoning', text: step.reasoning } }
        emitted += step.reasoning.length
        index++
      }
      if (step.text !== undefined) {
        yield { type: 'block-start', index, blockType: 'text' }
        yield { type: 'text-delta', index, text: step.text }
        yield { type: 'block-end', index, block: { type: 'text', text: step.text } }
        emitted += step.text.length
        index++
      }
      const calls = [...(step.toolCalls ?? [])]
      if (step.runCode !== undefined) calls.push({ name: 'run_code', args: typeof step.runCode === 'string' ? { code: step.runCode, description: 'e5 program' } : step.runCode })
      const callIds = []
      for (const call of calls) {
        const id = call.id ?? `call_e5_${rec.seq}_${index}`
        const args = typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {})
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: args }
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: args } }
        callIds.push(id)
        emitted += args.length
        index++
      }
      // usage 缺省报得很小：token-meter 只在 usage 不小于它自己的估价时才信 usage（token-meter/src/index.ts:173），
      // 所以压力按 DSH 自己的估价（4 字符一 token）算。
      yield { type: 'usage', usage: step.usage ?? { inputTokens: 1, outputTokens: Math.max(1, Math.ceil(emitted / 4)) } }
      yield { type: 'finish', reason: { kind: step.finish ?? (callIds.length > 0 ? 'tool-calls' : 'stop') } }
      rec.end = { kind: 'finish', at: now() }
    } catch (error) {
      rec.end = { kind: 'throw', code: error?.code ?? null, at: now() }
      throw error
    } finally {
      signal?.removeEventListener('abort', onAbort)
      if (rec.end === null) rec.end = { kind: 'return', at: now() }
    }
  }

  const adapter = {
    providerInfo(provider) { return { id: provider, name: 'E5 probe route' } },
    providerRetryPolicy() { return undefined },
    imageRequestPricing() { return undefined },
    imageRequestTarget(_p, _m, image) { return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes } },
    async listModels(provider) { return Object.keys(models).map((id) => ({ provider, id, name: `E5 probe ${id}`, inputModalities: ['text'] })) },
    async resolveModel(provider, model) { return info(provider, model) },
    async prepareCall(provider, model) { return { model: info(provider, model), stream: (request) => stream(request) } },
    stream(request) { return stream(request) },
  }

  const api = {
    route,
    adapter,
    records,
    /** 登记到 DSH 的 llm 服务；实验结束时撤。 */
    install() {
      const handle = h.service('llm').registerAdapter([route], adapter)
      h.defer(() => { try { handle() } catch { /* 已撤 */ } })
      return api
    },
    script(sessionId, steps) {
      if (typeof steps === 'function') { scripts.set(sessionId, steps); return api }
      const queue = scripts.get(sessionId)
      if (Array.isArray(queue)) queue.push(...steps); else scripts.set(sessionId, [...steps])
      return api
    },
    claim(label, tag, steps) { const c = { label, tag, steps, sessionId: undefined }; claims.push(c); return c },
    sessionOf(label) { return claims.find((c) => c.label === label)?.sessionId },
    onPurpose(purpose, handler) { purposes.set(purpose, handler) },
    of(filter = {}) { return records.filter((r) => (filter.sessionId === undefined || r.sessionId === filter.sessionId) && (filter.purpose === undefined || r.purpose === filter.purpose)) },
    /** 新建会话并切到这条路由。 */
    async session({ preset = 'standard', cwd = h.layout.work, model = Object.keys(models)[0] } = {}) {
      const { sessionId } = await h.createSession({ preset, ...(cwd === null ? {} : { cwd }) })
      ;(await h.agent(sessionId)).model.select({ provider: route, model })
      return sessionId
    },
  }
  return api
}

/**
 * 在沙箱里证明隔离：runner 经 E5_COVERED 告诉我们盖了哪些路径。
 *   - 盖成 tmpfs 的目录：/proc/self/mountinfo 里那个挂载点是 tmpfs（不列目录内容）；
 *   - 用 /dev/null 盖住的文件：stat 出来是字符设备，设备号同 /dev/null；
 *   - 公网地址：TCP 连 1.1.1.1:443 与 [2606:4700:4700::1111]:443 当场失败（只有回环的网络命名空间里没有路由，包出不去），
 *     DNS 解析 example.com 失败。
 */
export async function proveIsolation(h) {
  const covered = JSON.parse(process.env.E5_COVERED ?? '[]')
  const mountinfo = readFileSync('/proc/self/mountinfo', 'utf8').split('\n').filter(Boolean).map((line) => {
    const [left, right] = line.split(' - ')
    const f = left.split(' ')
    return { mountPoint: f[4], fsType: (right ?? '').split(' ')[0] }
  })
  const devNull = statSync('/dev/null')
  const covers = covered.map((c) => {
    if (c.kind === 'tmpfs') {
      const mounts = mountinfo.filter((m) => m.mountPoint === c.path)
      const top = mounts.at(-1)
      return { kind: c.kind, ok: top?.fsType === 'tmpfs', fsType: top?.fsType ?? null }
    }
    let st = null
    try { st = statSync(c.path) } catch (error) { return { kind: c.kind, ok: false, error: String(error.code) } }
    return { kind: c.kind, ok: st.isCharacterDevice() && st.rdev === devNull.rdev }
  })
  const tryConnect = (host) => new Promise((resolve) => {
    const t = now()
    const socket = net.connect({ host, port: 443 })
    const timer = setTimeout(() => { socket.destroy(); resolve({ host, result: 'timeout-3s', ms: Math.round(now() - t) }) }, 3000)
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve({ host, result: 'CONNECTED', ms: Math.round(now() - t) }) })
    socket.once('error', (error) => { clearTimeout(timer); resolve({ host, result: error.code ?? String(error), ms: Math.round(now() - t) }) })
  })
  const connects = [await tryConnect('1.1.1.1'), await tryConnect('2606:4700:4700::1111')]
  const lookup = await new Promise((resolve) => dns.lookup('example.com', (error, address) => resolve(error ? { result: error.code } : { result: 'RESOLVED', address })))
  const ifaces = Object.keys((await import('node:os')).networkInterfaces())
  const out = { coveredCount: covered.length, covers, connects, lookup, interfaces: ifaces }
  h.check('隔离：runner 盖住的主人厂商目录与文件在沙箱里都是遮盖（tmpfs 或 /dev/null）', covered.length > 0 && covers.every((c) => c.ok), out)
  h.check('隔离：沙箱里公网地址连不上、DNS 解析不了、只有回环网卡', connects.every((c) => c.result !== 'CONNECTED' && c.result !== 'timeout-3s') && lookup.result !== 'RESOLVED' && ifaces.every((i) => i === 'lo'), out)
  h.evidence('isolation', out)
  return out
}

/** 把运行目录换成 <run>，证据里不出现开发机布局。 */
export function rel(h, value) {
  return typeof value === 'string' ? value.split(h.layout.runDir).join('<run>') : value
}
