// OpenCode Go 假上游的回答：三种协议各自的地址、key 放哪个头、一句文字与一次工具调用的 SSE、几种错误的正文。
// 三处共用：tools/dsh-contract（真内层对罐头 fetch）、整机行 d03-opencode（真 DSH 对回环上的假上游）、单元测试（错误的正文）。
// 错误的样子照 OpenCode 自己的源码与客户端（{ type: 'error', error: { type, message }, metadata? }）；真实的额度错误没见过。
// key 与编号都是编的。

/** 协议 → 请求的路径（在 https://opencode.ai 底下）、key 放哪个头、对着哪个模型测（三版 pi 的表里都有）。 */
export const PROTOCOLS = Object.freeze({
  'openai-completions': Object.freeze({ path: '/inference/go/openai/v1/chat/completions', keyHeader: 'authorization', model: 'glm-5.3' }),
  'openai-responses': Object.freeze({ path: '/inference/go/openai/v1/responses', keyHeader: 'authorization', model: 'gpt-6-luna' }),
  'anthropic-messages': Object.freeze({ path: '/inference/go/anthropic/v1/messages', keyHeader: 'x-api-key', model: 'claude-haiku-5-5' }),
})
/** @typedef {keyof typeof PROTOCOLS} Protocol */

/** 请求的路径（不带查询串）是哪种协议；都不是回 null。 @param {string} path @returns {Protocol | null} */
export const protocolOfPath = (path) => /** @type {Protocol | undefined} */ (Object.keys(PROTOCOLS).find((name) => PROTOCOLS[/** @type {Protocol} */ (name)].path === path)) ?? null

/** 一个请求带的 key：authorization 的 Bearer 或 x-api-key，恰好一个头带着才算；两个都带、都不带是 null。 @param {(name: string) => string | null} header @returns {{ header: string, apiKey: string } | null} */
export function keyOfRequest(header) {
  const bearer = header('authorization')
  const plain = header('x-api-key')
  if (bearer !== null && plain === null && bearer.startsWith('Bearer ')) return { header: 'authorization', apiKey: bearer.slice(7) }
  if (plain !== null && bearer === null) return { header: 'x-api-key', apiKey: plain }
  return null
}

const error = (/** @type {string} */ type, /** @type {string} */ message, /** @type {Record<string, unknown> | undefined} */ metadata) => ({ type: 'error', error: { type, message }, ...(metadata === undefined ? {} : { metadata }) })
/** 几种错误：状态码、正文、retry-after（没有就不写）、该归成哪一类。 */
export const ERRORS = Object.freeze({
  quota: { status: 429, retryAfter: '30', kind: 'quota', body: error('GoUsageLimitError', '5-hour usage limit reached. Resets in 30 seconds.', { workspace: 'wrk_FAKE', limitName: '5 hour' }) },
  rate: { status: 429, retryAfter: '2', kind: 'other', body: error('RateLimitError', 'Rate limit exceeded. Please try again later.') },
  free: { status: 429, retryAfter: '60', kind: 'other', body: error('FreeUsageLimitError', 'Rate limit exceeded. Please try again later.') },
  budget: { status: 429, kind: 'other', body: error('BudgetLimitError', 'Your workspace has reached its monthly budget.') },
  key: { status: 401, kind: 'key-rejected', body: error('AuthError', 'Invalid API key.') },
  model401: { status: 401, kind: 'other', body: error('ModelError', 'Model is not supported.') },
  forbidden: { status: 403, kind: 'other', body: error('SubscriptionError', 'No active Go subscription.') },
  credits: { status: 402, kind: 'other', body: error('CreditsError', 'Insufficient balance.') },
  server: { status: 500, kind: 'other', body: error('error', 'Internal server error.') },
})

/** SSE 的一帧；anthropic 的带事件名。 @param {{ type?: string } | string} event @param {boolean} [named] */
const frame = (event, named = false) => (named && typeof event === 'object' ? 'event: ' + event.type + '\n' : '') + 'data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\n\n'

/** completions 的块。 @param {string} model @param {Array<Record<string, any>>} choices */
const completions = (model, choices) => [
  ...choices.map((choice) => ({
    id: 'chatcmpl-opencode-fake', object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, finish_reason: null, ...choice }],
    ...(choice.finish_reason === undefined ? {} : { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
  })).map((chunk) => frame(chunk)), frame('[DONE]'),
].join('')

/** responses 的事件：一个输出项。 @param {string} model @param {Record<string, any>} item 完成时的样子 @param {Record<string, any>} started 刚加进来时的样子 @param {Array<{ type: string, [key: string]: unknown }>} deltas */
const responses = (model, item, started, deltas) => [
  { type: 'response.created', response: { id: 'resp_opencode_fake', status: 'in_progress', output: [] } },
  { type: 'response.output_item.added', output_index: 0, item: started },
  ...deltas,
  { type: 'response.output_item.done', output_index: 0, item },
  { type: 'response.completed', response: { id: 'resp_opencode_fake', status: 'completed', model, output: [item],
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } },
].map((event) => frame(event)).join('')

/** anthropic messages 的事件：一个内容块。 @param {string} model @param {Record<string, any>} block @param {Record<string, any>} delta @param {string} stop */
const messages = (model, block, delta, stop) => [
  { type: 'message_start', message: { id: 'msg_opencode_fake', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: block },
  { type: 'content_block_delta', index: 0, delta },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 2 } },
  { type: 'message_stop' },
].map((event) => frame(event, true)).join('')

/** 一句文字，整段 SSE。 @param {Protocol} protocol @param {string} text @param {string} model @returns {string} */
export function textSse(protocol, text, model) {
  if (protocol === 'openai-completions') return completions(model, [{ delta: { role: 'assistant', content: '' } }, { delta: { content: text } }, { delta: {}, finish_reason: 'stop' }])
  if (protocol === 'openai-responses') {
    const base = { type: 'message', id: 'msg_opencode_fake', role: 'assistant' }
    return responses(model, { ...base, status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }, { ...base, status: 'in_progress', content: [] }, [
      { type: 'response.content_part.added', item_id: base.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', item_id: base.id, output_index: 0, content_index: 0, delta: text },
    ])
  }
  return messages(model, { type: 'text', text: '' }, { type: 'text_delta', text }, 'end_turn')
}

/** 一次工具调用，整段 SSE。 @param {Protocol} protocol @param {string} name @param {Record<string, unknown>} args @param {string} model @returns {string} */
export function toolSse(protocol, name, args, model) {
  const text = JSON.stringify(args)
  if (protocol === 'openai-completions') {
    return completions(model, [{ delta: { role: 'assistant', content: '' } }, { delta: { tool_calls: [{ index: 0, id: 'call_opencode_1', type: 'function', function: { name, arguments: '' } }] } },
      { delta: { tool_calls: [{ index: 0, function: { arguments: text } }] } }, { delta: {}, finish_reason: 'tool_calls' }])
  }
  if (protocol === 'openai-responses') {
    const base = { type: 'function_call', id: 'fc_opencode_1', call_id: 'call_opencode_1', name }
    return responses(model, { ...base, status: 'completed', arguments: text }, { ...base, status: 'in_progress', arguments: '' }, [
      { type: 'response.function_call_arguments.delta', item_id: base.id, output_index: 0, delta: text },
      { type: 'response.function_call_arguments.done', item_id: base.id, output_index: 0, arguments: text },
    ])
  }
  return messages(model, { type: 'tool_use', id: 'toolu_opencode_1', name, input: {} }, { type: 'input_json_delta', partial_json: text }, 'tool_use')
}
