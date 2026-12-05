// k-load：用 DSH 的 pi 包。插件自己 new 一个 PiAiAdapter（不登记给 DSH），手拼一份 ResolvedPiAiProviderProfile，
// 经它发一次请求，看线上报什么。另试 package.json 里的 "./src/*" 能不能在运行时载入。
export async function load() {
  const out = { importer: import.meta.url }
  try { out.resolved = import.meta.resolve('@deepseek-ai/dsh-llm-pi-ai') } catch (error) { out.resolveError = { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 400) } }
  try {
    const pkg = await import('@deepseek-ai/dsh-llm-pi-ai')
    out.ok = true
    out.exports = Object.keys(pkg).sort()
    try { await import('@deepseek-ai/dsh-llm-pi-ai/src/stream.ts'); out.srcImport = 'ok' } catch (error) { out.srcImport = { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 300) } }
    const models = await import('@earendil-works/pi-ai/models')
    const kimi = await import('@earendil-works/pi-ai/providers/kimi-coding')
    try { out.piResolved = import.meta.resolve('@earendil-works/pi-ai/models') } catch { out.piResolved = null }
    return { out, pkg, ns: { models, kimi } }
  } catch (error) {
    out.ok = false
    out.importError = { code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 400) }
    return { out, pkg: null, ns: null }
  }
}

/** 经 DSH 的 PiAiAdapter 发一次（路由名 kpi-b，不登记给 DSH）。 */
export async function sendViaPiAiAdapter({ pkg, ns, baseUrl, key }) {
  const kimi = ns.kimi.kimiCodingProvider()
  const route = 'kpi-b'
  const models = kimi.getModels().map((m) => ({ ...m, provider: route, baseUrl }))
  const piProvider = {
    id: route, name: route, baseUrl, auth: { apiKey: kimi.auth.apiKey }, getModels: () => models,
    stream: (m, c, o) => kimi.stream(m, c, o), streamSimple: (m, c, o) => kimi.streamSimple(m, c, o),
  }
  const profile = {
    provider: route, displayName: route, streamIdleTimeoutMs: 300_000,
    maxRequestImageBytes: 20 * 1024 * 1024, maxRequestImages: 50, imageOffloadCountQuantum: 10, requestImageBudgetCount: 20, requestImagePixelBudget: 2048 * 2048,
    retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'], initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1 },
    piProvider, modelErrors: new Map(), configuredMaxTokens: new Map(),
  }
  const profiles = new Map([[route, profile]])
  const adapter = new pkg.PiAiAdapter({
    profiles: () => profiles,
    resolveApiKey: async () => key,
    auth: {
      credentials: { read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} },
      authContext: { env: async () => undefined, fileExists: async () => false },
    },
  })
  const chunks = []
  for await (const chunk of adapter.stream({ provider: route, model: 'kimi-for-coding', messages: [{ role: 'user', content: [{ type: 'text', text: 'k-load via PiAiAdapter' }] }] })) chunks.push(chunk.type)
  return chunks
}
