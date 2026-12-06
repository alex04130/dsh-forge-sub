// @forge/e5-route：E5 的夹具宿主插件（Cordis 函数插件：只有具名导出，没有 default）。扮桥在 DSH 一侧的样子：
//   - 登记路由 e5-plug：每次主采样起一个子进程 `sleep 600`（扮原生 CLI 进程），然后停住，直到 signal 中止（中止时杀掉子进程）
//     或实验在 globalThis.__e5route.plan[会话] 里写 'answer'（那就回一句话，子进程留着，扮「原生活着等 continue」）；
//   - 插件 ctx.effect 的收尾关掉本实例起的全部子进程（扮 03 §4.5「宿主退出：依次关闭全部原生」）；
//   - 插件根 ctx 上挂 session/disposed、agent/disposed 与 PTC 嵌套调用的两个事件。
// config.failOnCleanup（如 'TRANSPORT'）：收尾时让本实例还在等的采样以这个码失败（扮桥在重载时自己结束在途的流）。
// 每一件都同步追加到 $SEAMS_RUN_DIR/results/e5-route-<进程标签>.jsonl（进程被 SIGTERM 时也来得及落盘），并留在
// globalThis.__e5route.log 给同进程的实验读。不 import 任何 DSH 包。
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

export const name = 'e5-route'
export const inject = []
export const Config = Object.freeze({ '~standard': Object.freeze({ version: 1, vendor: 'e5-route', validate: (value) => ({ value: value ?? {} }) }) })
export const ROUTE = 'e5-plug'

const S = (globalThis.__e5route ??= { instances: 0, log: [], children: new Map(), plan: {} })
const now = () => performance.timeOrigin + performance.now()

function rec(what, extra = {}) {
  const entry = { t: now(), pid: process.pid, what, ...extra }
  S.log.push(entry)
  const dir = process.env.SEAMS_RUN_DIR
  if (dir) {
    try { appendFileSync(join(dir, 'results', `e5-route-${process.env.SEAMS_PROCESS_LABEL || 'main'}.jsonl`), JSON.stringify(entry) + '\n') } catch { /* 记不下也不拦路由 */ }
  }
  return entry
}

function llmError(code, message) {
  const error = new Error(message)
  Object.defineProperty(error, 'code', { value: code, enumerable: true, writable: false })
  Object.defineProperty(error, 'failure', { value: Object.freeze({ message, code }), enumerable: true, writable: false })
  return error
}

function describe(reason) {
  if (reason === undefined) return null
  if (reason instanceof Error) return { name: reason.name, message: String(reason.message).slice(0, 200), code: reason.code ?? null }
  try { return JSON.parse(JSON.stringify(reason)) } catch { return String(reason) }
}

function waitForAbort(ms, signal, instance) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(llmError('ABORTED', 'e5-plug: aborted'))
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve('timeout') }, ms)
    const poll = setInterval(() => {
      const failCode = S.failing?.get(instance)
      if (failCode !== undefined) { clearTimeout(timer); clearInterval(poll); signal.removeEventListener('abort', onAbort); reject(llmError(failCode, `e5-plug: instance ${instance} closed its natives`)); return }
      if (S.plan.__answerAll || S.plan[signal.__e5sid] === 'answer') { clearTimeout(timer); clearInterval(poll); signal.removeEventListener('abort', onAbort); resolve('answer') }
    }, 20)
    function onAbort() { clearTimeout(timer); clearInterval(poll); reject(llmError('ABORTED', 'e5-plug: aborted')) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function adapterFor(instance) {
  const info = (provider, id) => ({ provider, id, name: `E5 plug ${id}`, inputModalities: ['text'], context: { contextWindow: 200_000 } })
  async function* stream(request) {
    const signal = request.signal
    const sessionId = request.sessionId ?? null
    const purpose = request.purpose ?? null
    rec('stream-start', { instance, sessionId, purpose })
    const text = (t) => [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: t }, { type: 'block-end', index: 0, block: { type: 'text', text: t } }, { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }, { type: 'finish', reason: { kind: 'stop' } }]
    if (purpose !== null) { yield* text(purpose === 'session-title' ? 'e5 plug session' : `[e5-plug ${purpose}]`); return }
    const child = spawn('sleep', ['600'], { stdio: 'ignore', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', SEAMS_RUN_DIR: process.env.SEAMS_RUN_DIR ?? '', E5_NATIVE: `${instance}` } })
    S.children.set(child.pid, { instance, sessionId, child })
    child.on('exit', (code, sig) => { S.children.delete(child.pid); rec('native-exit', { instance, sessionId, nativePid: child.pid, code, signal: sig }) })
    rec('native-spawned', { instance, sessionId, nativePid: child.pid })
    const onAbort = () => { rec('signal-abort', { instance, sessionId, reason: describe(signal.reason) }); try { child.kill('SIGTERM') } catch { /* 已退 */ } }
    signal.__e5sid = sessionId
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true })
    let ended = 'return'
    try {
      const how = await waitForAbort(600_000, signal, instance)
      rec('stall-ended', { instance, sessionId, how })
      yield* text('e5-plug answered')
      ended = 'finish'
    } catch (error) {
      ended = `throw:${error?.code ?? error}`
      throw error
    } finally {
      signal.removeEventListener('abort', onAbort)
      rec('stream-end', { instance, sessionId, ended, signalAborted: signal.aborted, nativeAlive: S.children.has(child.pid) })
    }
  }
  return {
    providerInfo(provider) { return { id: provider, name: 'E5 plug route' } },
    providerRetryPolicy() { return undefined },
    imageRequestPricing() { return undefined },
    imageRequestTarget(_p, _m, image) { return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes } },
    async listModels(provider) { return [{ provider, id: 'plug', name: 'E5 plug', inputModalities: ['text'] }] },
    async resolveModel(provider, model) { return info(provider, model) },
    async prepareCall(provider, model) { return { model: info(provider, model), stream: (request) => stream(request) } },
    stream(request) { return stream(request) },
  }
}

export function apply(ctx, config) {
  const instance = ++S.instances
  rec('apply', { instance, rev: config?.rev ?? null })
  ctx.on('session/disposed', (session) => { rec('session/disposed', { instance, sessionId: session.id }) })
  ctx.on('agent/disposed', (agent) => { rec('agent/disposed', { instance, agentId: agent?.id ?? null }) })
  ctx.on('session/event', (session, event) => {
    if (event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch') {
      rec(event.type, { instance, sessionId: session.id, seq: event.seq, subCallId: event.data?.subCallId ?? null, name: event.data?.name ?? null })
    }
  })
  ctx.inject(['llm'], (scoped) => {
    scoped.llm.registerAdapter([ROUTE], adapterFor(instance))
    rec('adapter-registered', { instance })
    scoped.effect(() => () => { rec('adapter-scope-disposed', { instance }) }, 'e5-route: adapter scope')
  })
  ctx.effect(() => () => {
    const mine = [...S.children].filter(([, c]) => c.instance === instance)
    rec('effect-cleanup', { instance, natives: mine.map(([pid]) => pid), failOnCleanup: config?.failOnCleanup ?? null })
    // config.failOnCleanup：收尾时让本实例还在等的采样以这个码失败（扮桥关原生后流以错误结束），不靠 signal
    if (config?.failOnCleanup) (S.failing ??= new Map()).set(instance, config.failOnCleanup)
    for (const [, c] of mine) { try { c.child.kill('SIGTERM') } catch { /* 已退 */ } }
  }, 'e5-route: close all natives')
}
