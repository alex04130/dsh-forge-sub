// E2 附带（G13、G27 的一个侧面，也决定 E2 其余几项该在哪些模型上量）：CLI 自己的模型目录里有哪些 id；
// 每个 id、别名与档位下，CLI 请求里的 max_tokens、thinking、output_config、context_management、beta 头、工具表、
// 「环境 / 模型名 / 日期」这些上下文放在哪里。每个组合一个新的 claude 进程，一回合，注册一个 DSH 式工具，假上游答一句 ok。
// 工具表里多出非 DSH 工具的模型，再加一组 ENABLE_TOOL_SEARCH=false（变量页 :499）看它去不去得掉。
// --args '{"models":[...],"efforts":[...]}' 可改。
export const meta = { id: 'e2-models', title: 'E2 附带：模型目录；各模型 id、别名、档位下 CLI 请求的形状' }

const EXTRA_MODELS = ['claude-haiku-4-5', 'claude-sonnet-4-6', 'claude-opus-4-6', 'some-unknown-model-x']

export async function run(b) {
  const E = await import(new URL('./lib/e2-common.mjs', import.meta.url))
  const tool = { name: 'lookup', description: 'Look up a bench value by key.', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } }
  b.upstream.script((r) => ({ text: 'ok', label: r.reqClass ?? 'none' }))

  // 一、目录：CLI 在 initialize 的回答里报的 models，与 supportedModels()
  let catalog = null
  let supported = null
  {
    const input = b.input()
    const q = b.sdk.query({ prompt: input, options: b.options({}) })
    input.push(b.user('say ok'))
    await b.drain(q, { timeoutMs: 30_000 })
    try { catalog = (await E.withTimeout(q.initializationResult(), 5000)).models ?? null } catch { catalog = null }
    try { supported = await E.withTimeout(q.supportedModels(), 5000) } catch { supported = null }
    await E.closeAndWait(q, input)
  }
  const pick = (m) => ({ value: m.value, resolvedModel: m.resolvedModel ?? null, displayName: m.displayName, supportsEffort: m.supportsEffort ?? null, supportedEffortLevels: m.supportedEffortLevels ?? null, supportsAdaptiveThinking: m.supportsAdaptiveThinking ?? null, supportsFastMode: m.supportsFastMode ?? null, supportsAutoMode: m.supportsAutoMode ?? null })
  const catalogView = Array.isArray(catalog) ? catalog.map(pick) : null

  const fromCatalog = (catalogView ?? []).flatMap((m) => [m.value, m.resolvedModel]).filter(Boolean)
  const models = Array.isArray(b.args.models) ? b.args.models : [...new Set([...fromCatalog, ...EXTRA_MODELS])]

  async function one(model, { effort = null, env = {} } = {}) {
    const server = b.dshServer({ tools: [tool], onCall: async () => ({ content: [{ type: 'text', text: 'x' }] }) })
    const before = b.upstream.records.length
    const input = b.input()
    const q = b.sdk.query({ prompt: input, options: b.options({ model, mcpServers: { dsh: server }, ...(effort ? { effort } : {}), env }) })
    input.push(b.user('say ok'))
    const { how, messages } = await b.drain(q, { timeoutMs: 30_000 })
    const init = messages.find((m) => m.type === 'system' && m.subtype === 'init')
    const result = messages.find((m) => m.type === 'result')
    await E.closeAndWait(q, input)
    const main = b.upstream.records.slice(before).filter(E.isMain).sort((x, y) => x.seq - y.seq)
    const body = E.bodyOf(b, main[0])
    const msgs = body?.messages ?? []
    return {
      asked: { model, effort, env: Object.keys(env).length ? env : undefined }, how,
      initModel: init?.model ?? null,
      result: result ? { subtype: result.subtype, is_error: result.is_error, errors: result.errors } : null,
      mainRequests: main.length,
      request: body ? {
        model: body.model, max_tokens: body.max_tokens, thinking: body.thinking, output_config: body.output_config ?? null, context_management: body.context_management ?? null,
        betas: String(main[0]?.headers?.['anthropic-beta'] ?? '').split(',').filter(Boolean),
        tools: E.toolsOf(body),
        roles: msgs.map((m) => m.role),
        perMessageExtraKeys: msgs.map((m) => Object.keys(m).filter((k) => k !== 'role' && k !== 'content')),
        cliContext: E.flat(body).filter((c) => c.type === 'text' && E.classifyText(c.text, ['say ok']).startsWith('cli')).map((c) => ({ mi: c.mi, role: c.role, origin: E.classifyText(c.text), bytes: E.bytes(c.text) })),
        modelLine: (E.flat(body).find((c) => c.type === 'text' && /You are powered by the model/.test(c.text))?.text.match(/You are powered by the model[^\n<]*/) ?? [null])[0],
        attribution: E.attributionFields(body.system?.[0]?.text),
      } : null,
    }
  }

  const rows = []
  for (const m of models) rows.push(await one(m))
  // 工具表里有非 DSH 工具的模型：再试 ENABLE_TOOL_SEARCH=false
  const withPlaceholder = rows.filter((r) => r.request?.tools.nonDsh.length).map((r) => r.asked.model)
  const toolSearchOff = []
  for (const m of withPlaceholder) toolSearchOff.push(await one(m, { env: { ENABLE_TOOL_SEARCH: 'false' } }))
  // 档位：每个家族挑一个有档位的模型，把目录里列的档位都走一遍
  const effortModels = Array.isArray(b.args.effortModels) ? b.args.effortModels : ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-sonnet-4-6']
  const efforts = []
  for (const m of effortModels) {
    const levels = Array.isArray(b.args.efforts) ? b.args.efforts : (catalogView?.find((c) => c.value === m || c.resolvedModel === m)?.supportedEffortLevels ?? ['low', 'medium', 'high', 'max'])
    for (const e of levels) efforts.push(await one(m, { effort: e }))
  }

  b.evidence('e2-models', { catalog: catalogView, supportedModels: Array.isArray(supported) ? supported.map(pick) : null, rows, toolSearchOff, efforts })
  b.check('目录读到了（initialize 的回答里有 models）', Array.isArray(catalogView) && catalogView.length > 0, { catalog: catalogView })
  b.check('每个组合都起了进程、发了主请求', [...rows, ...toolSearchOff, ...efforts].every((r) => r.mainRequests >= 1), [...rows, ...toolSearchOff, ...efforts].map((r) => ({ asked: r.asked, main: r.mainRequests })))
  for (const r of rows) b.note(`${r.asked.model} → ${r.request?.model}：max_tokens ${r.request?.max_tokens}，thinking ${JSON.stringify(r.request?.thinking)}，output_config ${JSON.stringify(r.request?.output_config)}，非 DSH 工具 ${JSON.stringify(r.request?.tools.nonDsh.map((t) => `${t.name}${t.defer_loading ? '(defer_loading)' : ''}`))}，CLI 上下文 ${JSON.stringify(r.request?.cliContext.map((c) => `${c.role}:${c.origin}`))}`)
  for (const r of toolSearchOff) b.note(`ENABLE_TOOL_SEARCH=false，${r.asked.model}：工具 ${JSON.stringify(r.request?.tools.names)}，defer_loading ${JSON.stringify(r.request?.tools.deferLoading)}`)
  if (withPlaceholder.length) b.check('ENABLE_TOOL_SEARCH=false 时，这些模型的工具表只剩 mcp__dsh__*、没有 defer_loading', toolSearchOff.every((r) => r.request && r.request.tools.nonDsh.length === 0 && r.request.tools.deferLoading.length === 0), toolSearchOff.map((r) => ({ model: r.asked.model, tools: r.request?.tools.names, defer: r.request?.tools.deferLoading })))
}
