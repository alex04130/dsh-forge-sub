// k-load 的一个小包：从这个包所在的位置按名字载入 pi 库，报告解析到哪、载没载成。
// 同样的文件放在 load-peer / load-none / load-both 三个包里，区别只在各自的 package.json 与 node_modules。
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

export async function load() {
  const out = { importer: import.meta.url }
  try { out.resolved = import.meta.resolve('@earendil-works/pi-ai/models') } catch (error) { out.resolveError = { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 400) } }
  try {
    const models = await import('@earendil-works/pi-ai/models')
    const kimi = await import('@earendil-works/pi-ai/providers/kimi-coding')
    const version = await import('@earendil-works/pi-ai/utils/version')
    out.ok = true
    out.version = version.PI_AI_VERSION
    // pi 库自己再要 openai 时，CommonJS 解析会给哪一份（DSH 的解析拦截对 CJS 同样生效）
    try { out.openaiFromPi = createRequire(fileURLToPath(out.resolved)).resolve('openai') } catch (error) { out.openaiFromPi = 'error: ' + String(error?.message ?? error).slice(0, 200) }
    return { out, ns: { models, kimi } }
  } catch (error) {
    out.ok = false
    out.importError = { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 400) }
    return { out, ns: null }
  }
}
