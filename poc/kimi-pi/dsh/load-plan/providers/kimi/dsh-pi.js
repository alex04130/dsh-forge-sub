// kd-load-plan 的小包：方案 4.3 的四个常量，从链接包里嵌套的目录用 import(常量) 载（不是字面量）。
// 第一版是 2026-12-05 复核（事实一组）写的，这里照抄，另记解析出的真实路径，好看「同一个 node_modules 根」这条自查站不站得住。
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const DSH_PI = '@deepseek-ai/dsh-llm-pi-ai'
const PI_KIMI = '@earendil-works/pi-ai/providers/kimi-coding'
const PI_VERSION = '@earendil-works/pi-ai/utils/version'

const tryResolve = (spec) => {
  try {
    const url = import.meta.resolve(spec)
    let real = null
    try { real = realpathSync(fileURLToPath(url)) } catch { /* 记 null */ }
    return { ok: true, url, real }
  } catch (error) {
    return { ok: false, code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 300) }
  }
}

export async function load() {
  const out = { importer: import.meta.url, resolve: { dshPi: tryResolve(DSH_PI), piKimi: tryResolve(PI_KIMI), piVersion: tryResolve(PI_VERSION) } }
  try {
    const [dsh, pkg, kimi, ver] = await Promise.all([import(DSH_PI), import(DSH_PI + '/package.json', { with: { type: 'json' } }), import(PI_KIMI), import(PI_VERSION)])
    out.ok = true
    out.modules = { PiAiAdapter: dsh.PiAiAdapter, kimiCodingProvider: kimi.kimiCodingProvider }
    out.versions = { dshPi: pkg.default.version, piAi: ver.PI_AI_VERSION }
    out.shape = typeof dsh.PiAiAdapter === 'function' && ['stream', 'listModels', 'resolveModel'].every((m) => typeof dsh.PiAiAdapter.prototype[m] === 'function') && typeof kimi.kimiCodingProvider === 'function'
  } catch (error) {
    out.ok = false
    out.error = { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 300) }
  }
  return out
}
