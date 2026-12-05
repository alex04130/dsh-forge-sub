// translate.js：DSH 的请求历史 ↔ pi 库的 Context、pi 的事件 → DSH 的 StreamChunk。
//
// 照 DSH 0.2.3-alpha.2 的 packages/llm/llm-pi-ai/src（MIT，Copyright (c) 2026 DeepSeek）移植成 JavaScript，只取 Kimi 这条路
// （openai-completions、只有文字）用得到的部分：context.ts 的纯文字路径、replay.ts、stream.ts、models.ts 的两个函数、
// adapter.ts 的 reasoningInfo / resolveReasoningLevel；dsh-llm 的 isQuotaExceededError / isContextWindowExceededError 两段正则原样抄来。
// 图片、Anthropic 的前缀绑定不在这里。不 import 任何 DSH 包（a2 的形态：本模块运行时不依赖 DSH 包）。
//
// 探针用，不是本模块的代码。

/** DSH 认的失败对象：自有数据属性 code 与 failure，两者一致（dsh-llm adapter-failure.ts:17-29）。 */
export function llmError(code, message, extra = {}) {
  const error = new Error(message)
  const failure = Object.freeze({ message, code, ...extra })
  Object.defineProperty(error, 'code', { value: code, enumerable: true, writable: false })
  Object.defineProperty(error, 'failure', { value: failure, enumerable: true, writable: false })
  return error
}

// ── dsh-llm error.ts 的两段文字规则（原样） ───────────────────────────────────
const STRUCTURED_CONTEXT_OVERFLOW = new RegExp(
  String.raw`(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-]`
  + String.raw`(?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])`,
  'i',
)
const TOO_LARGE_FOR_CONTEXT = new RegExp(
  String.raw`\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?`
  + String.raw`too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?`
  + String.raw`(?:model(?:'s)?\s+)?context(?:\s+window)?\b`,
  'i',
)
const EXCEEDS_MODEL_CONTEXT = new RegExp(
  String.raw`\b(?:input|prompt|request|messages?)\b.{0,40}`
  + String.raw`\b(?:exceed(?:s|ed)?|overflows?|is\s+larger\s+than)\b.{0,40}`
  + String.raw`\b(?:the\s+)?(?:model(?:'s)?\s+)?context(?:\s+(?:length|window))?\b`,
  'i',
)
export function isContextWindowExceededError(detail) {
  return STRUCTURED_CONTEXT_OVERFLOW.test(detail)
    || /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i.test(detail)
    || TOO_LARGE_FOR_CONTEXT.test(detail)
    || /\b(?:input|prompt|request)\s+(?:is\s+)?too\s+(?:long|large)\s+for\s+(?:this|the)\s+model\b/i.test(detail)
    || EXCEEDS_MODEL_CONTEXT.test(detail)
}
export function isQuotaExceededError(detail) {
  return /\binsufficient[\s_-]+(?:quota|balance|credits?)\b/i.test(detail)
    || /\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b/i.test(detail)
    || /\bexceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota\b/i.test(detail)
    || /\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b/i.test(detail)
    || /\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b/i.test(detail)
}

// ── models.ts / adapter.ts ───────────────────────────────────────────────────
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export function getSupportedThinkingLevels(model) {
  if (!model.reasoning) return ['off']
  return THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level]
    if (mapped === null) return false
    if (level === 'xhigh' || level === 'max') return mapped !== undefined
    return true
  })
}

export function conversationUpdates(model) {
  const compat = model.compat
  if (compat === undefined || !('supportsMidConvoSystemMessages' in compat) || !compat.supportsMidConvoSystemMessages) return {}
  const updates = { systemPromptUpdate: 'in-history' }
  if (model.api === 'openai-completions' && 'supportsMidConvoToolAdditions' in compat && compat.supportsMidConvoToolAdditions) {
    updates.toolUpdate = 'addition-only'
  }
  return updates
}

export function reasoningInfo(model, defaultLevel) {
  if (!model.reasoning) return {}
  const levels = getSupportedThinkingLevels(model)
  return {
    reasoning: {
      efforts: levels.map((level) => ({ id: level, name: `${level.charAt(0).toUpperCase()}${level.slice(1)}` })),
      ...(defaultLevel === undefined ? {} : { defaultEffort: defaultLevel }),
    },
  }
}

export function resolveReasoningLevel(model, effort) {
  if (effort === undefined) return undefined
  if (getSupportedThinkingLevels(model).some((level) => level === effort)) return effort
  throw llmError('UNSUPPORTED_REASONING_EFFORT', `pi-ai provider "${model.provider}" model "${model.id}" does not support reasoning effort "${effort}"`)
}

// ── replay.ts ────────────────────────────────────────────────────────────────
function parseArguments(raw) {
  let parsed
  try { parsed = JSON.parse(raw) } catch { /* 模型给的 JSON 坏了：回放成 {} */ }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
}

function emptyPiUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
}

export function toPiReplayState(message, requestedModel = message.model, prefixDigest) {
  const response = {
    kind: 'pi-ai',
    version: 2,
    api: message.api,
    provider: message.provider,
    model: requestedModel,
    ...(message.responseModel === undefined ? {} : { responseModel: message.responseModel }),
    ...(message.responseId === undefined ? {} : { responseId: message.responseId }),
    ...(message.providerThinkingLevel === undefined ? {} : { providerThinkingLevel: message.providerThinkingLevel }),
    stopReason: message.stopReason,
    ...(prefixDigest === undefined ? {} : { prefixDigest }),
  }
  return {
    response,
    blocks: message.content.map((block) => {
      switch (block.type) {
        case 'text': return { type: 'text', ...(block.textSignature === undefined ? {} : { textSignature: block.textSignature }) }
        case 'thinking': return {
          type: 'reasoning',
          ...(block.thinkingSignature === undefined ? {} : { thinkingSignature: block.thinkingSignature }),
          ...(block.redacted === undefined ? {} : { redacted: block.redacted }),
        }
        case 'toolCall': return {
          type: 'tool-call',
          ...(block.thoughtSignature === undefined ? {} : { thoughtSignature: block.thoughtSignature }),
          ...(block.namespace === undefined ? {} : { namespace: block.namespace }),
        }
        default: return { type: block.type }
      }
    }),
  }
}

function invalidReplay(message) {
  throw llmError('INVALID_REPLAY_STATE', `invalid pi-ai replay state: ${message}`)
}

function readReplayState(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalidReplay('expected a replay envelope')
  const response = value.response
  if (typeof response !== 'object' || response === null || Array.isArray(response)) return invalidReplay('expected a response object')
  if (response.kind !== 'pi-ai') return invalidReplay('unknown state kind')
  if (response.version !== 2) return invalidReplay(`unsupported version ${String(response.version)}`)
  for (const key of ['api', 'provider', 'model']) {
    if (typeof response[key] !== 'string' || response[key].length === 0) return invalidReplay(`${key} must be a non-empty string`)
  }
  if (!['stop', 'length', 'toolUse', 'error', 'aborted'].includes(String(response.stopReason))) return invalidReplay('unknown stopReason')
  for (const key of ['responseModel', 'responseId', 'providerThinkingLevel', 'prefixDigest']) {
    if (response[key] !== undefined && typeof response[key] !== 'string') return invalidReplay(`${key} must be a string`)
  }
  const blocks = value.blocks
  if (!Array.isArray(blocks)) return invalidReplay('blocks must be an array')
  for (const [index, block] of blocks.entries()) {
    if (typeof block !== 'object' || block === null || Array.isArray(block)) return invalidReplay(`block ${index} must be an object`)
    if (!['text', 'reasoning', 'tool-call'].includes(String(block.type))) return invalidReplay(`block ${index} has an unknown type`)
    for (const signature of ['textSignature', 'thinkingSignature', 'thoughtSignature', 'namespace']) {
      if (block[signature] !== undefined && typeof block[signature] !== 'string') return invalidReplay(`block ${index} ${signature} must be a string`)
    }
    if (block.redacted !== undefined && typeof block.redacted !== 'boolean') return invalidReplay(`block ${index} redacted must be boolean`)
  }
  return { response, blocks }
}

function foreignAssistant(message) {
  const source = message.source
  const content = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text': content.push({ type: 'text', text: block.text }); break
      case 'reasoning': content.push({ type: 'thinking', thinking: block.text }); break
      case 'tool-call': content.push({ type: 'toolCall', id: block.id, name: block.name, arguments: parseArguments(block.arguments) }); break
      case 'image': throw llmError('UNSUPPORTED_CONTENT', 'pi-ai chat history cannot represent structured assistant image output')
      default: break
    }
  }
  return {
    role: 'assistant', content, api: 'dsh-foreign', provider: source.provider, model: source.model, usage: emptyPiUsage(),
    stopReason: content.some((piece) => piece.type === 'toolCall') ? 'toolUse' : 'stop', timestamp: 0,
  }
}

function replayedAssistant(message, source, rawState) {
  const state = readReplayState(rawState)
  if (state.response.provider !== source.provider) return invalidReplay('provider does not match assistant source')
  if (state.response.model !== source.model) return invalidReplay('model does not match assistant source')
  if (state.blocks.length !== message.content.length) return invalidReplay('block count does not match assistant content')
  const content = message.content.map((block, index) => {
    const replay = state.blocks[index]
    if (replay === undefined || replay.type !== block.type) return invalidReplay(`block ${index} does not match assistant content`)
    switch (block.type) {
      case 'text': return { type: 'text', text: block.text, ...(replay.textSignature !== undefined ? { textSignature: replay.textSignature } : {}) }
      case 'reasoning': return {
        type: 'thinking', thinking: block.text,
        ...(replay.thinkingSignature !== undefined ? { thinkingSignature: replay.thinkingSignature } : {}),
        ...(replay.redacted !== undefined ? { redacted: replay.redacted } : {}),
      }
      case 'tool-call': return {
        type: 'toolCall', id: block.id, name: block.name, arguments: parseArguments(block.arguments),
        ...(replay.thoughtSignature !== undefined ? { thoughtSignature: replay.thoughtSignature } : {}),
        ...(replay.namespace !== undefined ? { namespace: replay.namespace } : {}),
      }
      default: return invalidReplay(`block ${index} has an unsupported Harness type`)
    }
  })
  return {
    role: 'assistant', content, api: state.response.api, provider: state.response.provider, model: state.response.model,
    ...(state.response.responseModel === undefined ? {} : { responseModel: state.response.responseModel }),
    ...(state.response.responseId === undefined ? {} : { responseId: state.response.responseId }),
    ...(state.response.providerThinkingLevel === undefined ? {} : { providerThinkingLevel: state.response.providerThinkingLevel }),
    usage: emptyPiUsage(), stopReason: state.response.stopReason, timestamp: 0,
  }
}

export function toPiAssistant(message, onDegrade) {
  const source = message.source
  if (source.replayState === undefined) return foreignAssistant(message)
  try {
    return replayedAssistant(message, source, source.replayState)
  } catch (error) {
    if (error?.code !== 'INVALID_REPLAY_STATE') throw error
    onDegrade?.(error.message)
    return foreignAssistant(message)
  }
}

// ── context.ts（纯文字路径） ─────────────────────────────────────────────────
const contentHasImage = (content) => content.some((block) => block.type === 'image')

function textBlocks(content) {
  return content.filter((block) => block.type === 'text' && block.text.length > 0)
}

function systemText(content) {
  return content.filter((block) => block.type === 'text').map((block) => block.text.trim()).filter(Boolean).join('\n\n')
}

function toolResultOf(message, toolNames, content) {
  return {
    role: 'toolResult', toolCallId: message.toolCallId, toolName: toolNames.get(message.toolCallId) ?? 'unknown',
    content: content.length > 0 ? content : [{ type: 'text', text: '(no output)' }], isError: message.isError ?? false, timestamp: 0,
  }
}

function assertSupportedHistory(messages) {
  for (const message of messages) {
    if (message.role !== 'developer' && message.content.some((b) => b.type === 'tool-addition' || b.type === 'tool-removal')) {
      throw llmError('UNSUPPORTED_CONTENT', 'Tool-change blocks require developer role')
    }
    if (message.role !== 'user' && message.role !== 'tool' && contentHasImage(message.content)) {
      throw llmError('UNSUPPORTED_CONTENT', `pi-ai cannot represent an image in an in-history ${message.role} message`)
    }
    if (message.role === 'system' && message.content.some((b) => b.type !== 'text')) {
      throw llmError('UNSUPPORTED_CONTENT', 'pi-ai cannot represent non-text system messages')
    }
  }
}

const piTool = (tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })
const toolsOf = (options) => options.tools?.filter((tool) => !tool.deferLoading).map(piTool)

function splitSystemPrompt(options) {
  const text = [options.system]
  let end = 0
  for (const message of options.messages) {
    if (message.role !== 'system') break
    text.push(systemText(message.content))
    end++
  }
  const systemPrompt = text.filter(Boolean).join('\n\n')
  return { systemPrompt: systemPrompt || undefined, messages: options.messages.slice(end) }
}

function piContext(systemPrompt, options, messages) {
  const tools = toolsOf(options)
  return { ...(systemPrompt !== undefined ? { systemPrompt } : {}), messages, ...(tools !== undefined && tools.length > 0 ? { tools } : {}) }
}

function appendDeveloper(message, options, messages) {
  const content = systemText(message.content)
  const toolsAdded = []
  const toolsRemoved = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text': break
      case 'tool-addition': {
        const tool = options.tools?.find((t) => t.name === block.toolName)
        if (tool === undefined) throw llmError('INVALID_REQUEST', `pi-ai tool update references undeclared tool "${block.toolName}"`)
        toolsAdded.push(piTool(tool))
        break
      }
      case 'tool-removal': toolsRemoved.push({ name: block.toolName }); break
      default: throw llmError('UNSUPPORTED_CONTENT', `pi-ai cannot represent developer content ${block.type}`)
    }
  }
  if (content.length === 0 && toolsAdded.length === 0 && toolsRemoved.length === 0) return
  messages.push({ role: 'system', content, timestamp: 0, ...(toolsAdded.length === 0 ? {} : { toolsAdded }), ...(toolsRemoved.length === 0 ? {} : { toolsRemoved }) })
}

export function toPiContext(options, supportsMidConvoSystemMessages = false, onReplayDegrade) {
  assertSupportedHistory(options.messages)
  const split = splitSystemPrompt(options)
  const toolNames = new Map()
  const messages = []
  for (const message of split.messages) {
    if (contentHasImage(message.content)) throw llmError('UNSUPPORTED_CONTENT', 'forge-kimi probe: image input is not wired in this probe')
    if (message.role === 'developer') { appendDeveloper(message, options, messages); continue }
    if (message.role === 'system') {
      const content = systemText(message.content)
      if (content.length > 0) {
        if (supportsMidConvoSystemMessages) messages.push({ role: 'system', content, timestamp: 0 })
        else messages.push({ role: 'user', content: `<system-reminder>\n${content.replaceAll('</system-reminder>', '<\\/system-reminder>')}\n</system-reminder>`, timestamp: 0 })
      }
      continue
    }
    if (message.role === 'assistant') {
      const assistant = toPiAssistant(message, onReplayDegrade)
      for (const block of assistant.content) if (block.type === 'toolCall') toolNames.set(block.id, block.name)
      messages.push(assistant)
      continue
    }
    if (message.role === 'tool') { messages.push(toolResultOf(message, toolNames, textBlocks(message.content))); continue }
    messages.push({ role: 'user', content: textBlocks(message.content), timestamp: 0 })
  }
  return piContext(split.systemPrompt, options, messages)
}

// ── stream.ts ────────────────────────────────────────────────────────────────
export function mapUsage(usage) {
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    totalTokens: usage.totalTokens,
    ...(usage.cacheRead > 0 ? { cacheReadTokens: usage.cacheRead } : {}),
    ...(usage.cacheWrite > 0 ? { cacheWriteTokens: usage.cacheWrite } : {}),
  }
}

const LEADING_HTTP_STATUS = /^[45]\d\d\b/

export function classifyPiAiError(message) {
  const statusSource = LEADING_HTTP_STATUS.exec(message)?.[0] ?? message
  if (/\b(?:401|403)\b/.test(statusSource)) return 'AUTH'
  if (isQuotaExceededError(message)) return 'QUOTA'
  if (/\b429\b/.test(statusSource) || /rate.?limit/i.test(message)) return 'RATE_LIMIT'
  if (/\b413\b/.test(statusSource) || /failed to buffer the request body:\s*length limit exceeded|payload too large|request body too large/i.test(message)) return 'INVALID_REQUEST'
  if (/\b400\b/.test(statusSource) || /invalid.?request/i.test(message)) return 'INVALID_REQUEST'
  if (/\b5\d\d\b/.test(statusSource)) return 'SERVER'
  if (/\btime(?:d)?\s*out\b|timeout/i.test(message)) return 'TIMEOUT'
  if (/stream ended (?:before|without)\b/i.test(message)) return 'TRANSPORT'
  if (/\b(?:network|connection|socket|fetch)\b|\bECONN[A-Z]+\b/i.test(message)
    || /\b(?:other side closed|HTTP2 request did not get a response|WebSocket closed unexpectedly)\b/i.test(message)
    || /\bterminated\b|premature close/i.test(message)) return 'TRANSPORT'
  return 'PI_AI_ERROR'
}

export function mapStopReason(message, contextWindow, isContextOverflow) {
  const piAiOverflow = isContextOverflow(message, contextWindow)
  const harnessOverflow = message.stopReason === 'error' && message.errorMessage !== undefined && isContextWindowExceededError(message.errorMessage)
  if (piAiOverflow || harnessOverflow) {
    return { kind: 'error', failure: { message: message.errorMessage ?? `pi-ai detected context overflow for model "${message.model}"`, code: 'CONTEXT_WINDOW_EXCEEDED' } }
  }
  switch (message.stopReason) {
    case 'stop':
      if (message.content.length === 0) return { kind: 'error', failure: { message: `model "${message.model}" returned a completed response with no content`, code: 'EMPTY_RESPONSE' } }
      return { kind: 'stop' }
    case 'length': return { kind: 'max-tokens' }
    case 'toolUse': return { kind: 'tool-calls' }
    case 'pending': return { kind: 'error', failure: { message: `pi-ai stream for model "${message.model}" ended pending`, code: 'PI_AI_ERROR' } }
    case 'deferred': return { kind: 'error', failure: { message: `pi-ai deferred response for model "${message.model}" is not supported`, code: 'PI_AI_ERROR' } }
    case 'aborted': return { kind: 'aborted', failure: { message: message.errorMessage ?? 'pi-ai stream aborted', code: 'ABORTED' } }
    case 'error': {
      const text = message.errorMessage ?? 'pi-ai stream error'
      return { kind: 'error', failure: { message: text, code: classifyPiAiError(text) } }
    }
    default: return { kind: 'error', failure: { message: `unknown pi-ai stop reason ${String(message.stopReason)}`, code: 'PI_AI_ERROR' } }
  }
}

/**
 * pi 的事件流 → DSH 的块。和 DSH 的 toStreamChunks 一样：error 事件变成 usage + finish{error|aborted}。
 * （块上不能挂多余的属性，哪怕是不可枚举的：DSH 要求块能无损 JSON 化，第一次运行时挂了一个，回合以 UNKNOWN 失败。）
 */
export async function* toStreamChunks(events, { contextWindow, callerSignal, requestedModel, isContextOverflow }) {
  const toolIds = new Map()
  let argumentsError
  for await (const event of events) {
    switch (event.type) {
      case 'start': break
      case 'text_start': yield { type: 'block-start', index: event.contentIndex, blockType: 'text' }; break
      case 'text_delta': yield { type: 'text-delta', index: event.contentIndex, text: event.delta }; break
      case 'text_end': yield { type: 'block-end', index: event.contentIndex, block: { type: 'text', text: event.content } }; break
      case 'thinking_start': yield { type: 'block-start', index: event.contentIndex, blockType: 'reasoning' }; break
      case 'thinking_delta': yield { type: 'reasoning-delta', index: event.contentIndex, text: event.delta }; break
      case 'thinking_end': yield { type: 'block-end', index: event.contentIndex, block: { type: 'reasoning', text: event.content } }; break
      case 'toolcall_start': {
        const partial = event.partial.content[event.contentIndex]
        toolIds.set(event.contentIndex, { id: partial?.type === 'toolCall' ? partial.id : '', name: partial?.type === 'toolCall' ? partial.name : '' })
        yield { type: 'block-start', index: event.contentIndex, blockType: 'tool-call' }
        break
      }
      case 'toolcall_delta': {
        const known = toolIds.get(event.contentIndex)
        yield {
          type: 'tool-call-delta', index: event.contentIndex, id: known?.id ?? '',
          ...(known?.name !== undefined && known.name.length > 0 ? { name: known.name } : {}),
          argumentsDelta: event.delta,
        }
        break
      }
      case 'toolcall_end':
        if (event.toolCall.argumentsError !== undefined) { argumentsError ??= `Tool call "${event.toolCall.name}": ${event.toolCall.argumentsError}`; break }
        yield { type: 'block-end', index: event.contentIndex, block: { type: 'tool-call', id: event.toolCall.id, name: event.toolCall.name, arguments: JSON.stringify(event.toolCall.arguments) } }
        break
      case 'done': {
        yield { type: 'usage', usage: mapUsage(event.message.usage) }
        if (argumentsError !== undefined && event.message.stopReason !== 'length') throw llmError('MALFORMED_RESPONSE', argumentsError)
        yield { type: 'finish', reason: mapStopReason(event.message, contextWindow, isContextOverflow), replayState: toPiReplayState(event.message, requestedModel) }
        return
      }
      case 'error': {
        yield { type: 'usage', usage: mapUsage(event.error.usage) }
        yield { type: 'finish', reason: mapStopReason(callerSignal?.aborted ? { ...event.error, stopReason: 'aborted' } : event.error, contextWindow, isContextOverflow) }
        return
      }
      default: break
    }
  }
  throw llmError('STREAM_CLOSED', 'pi-ai event stream ended without done/error')
}
