// Grok 推理线上格式：请求组装、SSE 解析、流 → DSH 块、错误映射，以及 streamTurn 在四种退出上的收尾。
// 全部用假的 fetch 与假的响应体，不发任何网络请求。夹具在 tests/fixtures/grok-*.sse，每个文件开头的注释写着出处。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { getEventListeners } from 'node:events'
import { fileURLToPath } from 'node:url'
import {
  buildRequest, streamResponse, streamTurn, mapHttpError, mapStreamError, mapUsage, validateBaseUrl, userAgent,
  SseParser, GrokWireError, cancelledToolOutput, DEFAULT_CLIENT_VERSION,
} from '../providers/grok/wire.js'

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url))
const fixture = (/** @type {string} */ name) => new Uint8Array(readFileSync(FIXTURES + name))
const FIXTURE_NAMES = readdirSync(FIXTURES).filter(name => name.startsWith('grok-') && name.endsWith('.sse')).sort()
const TOKEN = 'eyJhbGciOiJSUzI1NiJ9.secret-access-token.sig'
const encoder = new TextEncoder()

// ── 工具 ────────────────────────────────────────────────────────────────────

/** 可复现的伪随机数（mulberry32）。@param {number} seed */
function random(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** @param {Uint8Array} bytes @param {'whole' | 'bytes' | number} how 数字是随机切分的种子 */
function split(bytes, how) {
  if (how === 'whole') return [bytes]
  if (how === 'bytes') return Array.from(bytes, byte => Uint8Array.of(byte))
  const next = random(how)
  /** @type {Uint8Array[]} */
  const parts = []
  let at = 0
  while (at < bytes.length) {
    const size = 1 + Math.floor(next() * 40)
    parts.push(bytes.slice(at, at + size))
    at += size
  }
  return parts
}

const SPLITS = /** @type {const} */ (['whole', 'bytes', 1, 2, 3, 7, 11, 42, 99, 1234])

/**
 * 假响应体：按需（highWaterMark 0）一次交一块，记下被拉了几次、有没有被取消。
 * @param {Uint8Array[]} chunks
 * @param {{ endless?: boolean, onCancel?: (reason: unknown) => unknown }} [options] endless：交完以后永远挂着
 */
function fakeBody(chunks, options = {}) {
  const record = { pulls: 0, cancelled: false, /** @type {unknown} */ cancelReason: undefined }
  let at = 0
  const stream = new ReadableStream({
    pull(controller) {
      record.pulls++
      if (at < chunks.length) controller.enqueue(chunks[at++])
      else if (options.endless) return new Promise(() => {})
      else controller.close()
      return undefined
    },
    cancel(reason) {
      record.cancelled = true
      record.cancelReason = reason
      return options.onCancel?.(reason)
    },
  }, { highWaterMark: 0 })
  return { stream, record }
}

/** @param {ReadableStream<Uint8Array>} body @param {number} [status] @param {Record<string, string>} [headers] */
function responseOf(body, status = 200, headers = { 'content-type': 'text/event-stream' }) {
  return new Response(body, { status, headers })
}

/** @param {AsyncIterable<any>} iterable */
async function collect(iterable) {
  /** @type {any[]} */
  const chunks = []
  try {
    for await (const chunk of iterable) chunks.push(chunk)
    return { chunks, error: undefined }
  } catch (error) {
    return { chunks, error: /** @type {any} */ (error) }
  }
}

/** @param {Uint8Array[]} parts @param {Record<string, unknown>} [options] */
function translate(parts, options = {}) {
  return collect(streamResponse(responseOf(fakeBody(parts).stream), { model: 'grok-4.6', ...options }))
}

/** @param {{ chunks: any[], error: any }} result */
function snapshot(result) {
  return JSON.stringify({ chunks: result.chunks, error: result.error === undefined ? null : { code: result.error.code, failure: result.error.failure } })
}

/** @param {SseParser} parser @param {Uint8Array[]} parts */
function parseAll(parser, parts) {
  const events = []
  for (const part of parts) for (const event of parser.push(part)) events.push(event)
  for (const event of parser.end()) events.push(event)
  return events
}

// DSH packages/llm/llm/src/assembler.ts 的照抄（本插件不能 import DSH 包）：块的组装规则以它为准。
class BlockAssembler {
  /** @type {Map<number, any>} */ partials = new Map()
  /** @type {number[]} */ order = []
  /** @type {any} */ usage
  /** @type {any} */ finishReason
  /** @type {any} */ replayState
  /** @param {any} chunk */
  push(chunk) {
    switch (chunk.type) {
      case 'block-start':
        if (!this.partials.has(chunk.index)) {
          this.order.push(chunk.index)
          this.partials.set(chunk.index, { blockType: chunk.blockType, text: '', toolCallArguments: '' })
        }
        return
      case 'text-delta': case 'reasoning-delta': {
        const partial = this.ensure(chunk.index, chunk.type === 'text-delta' ? 'text' : 'reasoning')
        if (partial.block) return
        partial.text += chunk.text
        return
      }
      case 'tool-call-delta': {
        const partial = this.ensure(chunk.index, 'tool-call')
        if (partial.block) return
        partial.toolCallId = chunk.id
        if (chunk.name) partial.toolCallName = chunk.name
        partial.toolCallArguments += chunk.argumentsDelta
        return
      }
      case 'block-end': {
        const partial = this.ensure(chunk.index, chunk.block.type)
        if (partial.block) return
        partial.block = chunk.block
        return
      }
      case 'usage': this.usage = chunk.usage; return
      case 'finish': this.finishReason = chunk.reason; this.replayState = chunk.replayState; return
      default: throw new Error('未知的块类型 ' + chunk.type)
    }
  }
  /** @param {number} index @param {string} blockType */
  ensure(index, blockType) {
    let partial = this.partials.get(index)
    if (!partial) {
      partial = { blockType, text: '', toolCallArguments: '' }
      this.partials.set(index, partial)
      this.order.push(index)
    }
    return partial
  }
  get finish() { return this.finishReason ?? { kind: 'stop' } }
  blocks() {
    const all = this.order.map(index => {
      const partial = this.partials.get(index)
      if (partial.block) return partial.block
      if (partial.blockType === 'tool-call') return { type: 'tool-call', id: partial.toolCallId ?? `call-${index}`, name: partial.toolCallName ?? '', arguments: partial.toolCallArguments }
      return { type: partial.blockType, text: partial.text }
    })
    return this.finish.kind === 'max-tokens' ? all.filter(block => block.type !== 'tool-call') : all
  }
}

// DSH packages/llm/token-meter/src/turn-usage.ts normalizeUsage 的判定部分：返回 false 的用量会被 DSH 丢掉。
/** @param {any} usage */
function meterAccepts(usage) {
  const isCount = (/** @type {unknown} */ v) => Number.isSafeInteger(v) && /** @type {number} */ (v) >= 0
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens } = usage
  if (!isCount(inputTokens) || !isCount(outputTokens)) return false
  if (cacheReadTokens !== undefined && !isCount(cacheReadTokens)) return false
  if (cacheWriteTokens !== undefined && !isCount(cacheWriteTokens)) return false
  if (reasoningTokens !== undefined && (!isCount(reasoningTokens) || reasoningTokens > outputTokens)) return false
  const knownPrompt = inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
  if (totalTokens !== undefined) {
    if (!isCount(totalTokens)) return false
    const exactPrompt = totalTokens - outputTokens
    if (!isCount(exactPrompt) || exactPrompt < knownPrompt) return false
    if (cacheReadTokens !== undefined && cacheWriteTokens !== undefined && exactPrompt !== knownPrompt) return false
    return true
  }
  return cacheReadTokens !== undefined && cacheWriteTokens !== undefined
}

/**
 * 块序列满足本适配器对 DSH 的承诺：每个块先 block-start；增量只给已开且未关的块；每个块恰好一个 block-end，
 * 类型与开头一致、工具调用 id 前后一致；usage 至多一个且在 finish 之前、DSH 计量收得下；finish 之后什么都没有；
 * replayState 不带逐块条目且是无损 JSON。
 * @param {any[]} chunks
 */
function checkChunks(chunks) {
  /** @type {Map<number, { type: string, id?: string }>} */
  const open = new Map()
  const closed = new Set()
  let usage = false
  let finished = false
  for (const chunk of chunks) {
    assert.equal(finished, false, 'finish 之后不能再有块')
    switch (chunk.type) {
      case 'block-start':
        assert.equal(open.has(chunk.index), false, `块 ${chunk.index} 开了两次`)
        assert.equal(chunk.index, open.size, '块序号从 0 连续递增')
        open.set(chunk.index, { type: chunk.blockType })
        break
      case 'text-delta': case 'reasoning-delta': case 'tool-call-delta': {
        const block = open.get(chunk.index)
        assert.ok(block, `增量给了没开的块 ${chunk.index}`)
        assert.equal(closed.has(chunk.index), false, `增量给了已关的块 ${chunk.index}`)
        assert.equal(block.type, { 'text-delta': 'text', 'reasoning-delta': 'reasoning', 'tool-call-delta': 'tool-call' }[chunk.type])
        if (chunk.type === 'tool-call-delta') {
          block.id ??= chunk.id
          assert.equal(chunk.id, block.id)
          assert.equal(typeof chunk.argumentsDelta, 'string')
        }
        break
      }
      case 'block-end': {
        const block = open.get(chunk.index)
        assert.ok(block, `关了没开的块 ${chunk.index}`)
        assert.equal(closed.has(chunk.index), false, `块 ${chunk.index} 关了两次`)
        assert.equal(chunk.block.type, block.type)
        if (block.type === 'tool-call') {
          if (block.id !== undefined) assert.equal(chunk.block.id, block.id)
          assert.equal(typeof chunk.block.arguments, 'string')
        }
        closed.add(chunk.index)
        break
      }
      case 'usage':
        assert.equal(usage, false, 'usage 只能有一个')
        assert.ok(meterAccepts(chunk.usage), 'DSH 计量收不下这条用量：' + JSON.stringify(chunk.usage))
        usage = true
        break
      case 'finish':
        finished = true
        if (chunk.replayState !== undefined) {
          assert.equal(chunk.replayState.blocks, undefined)
          assert.deepEqual(JSON.parse(JSON.stringify(chunk.replayState)), chunk.replayState)
        }
        break
      default:
        assert.fail('未知块 ' + chunk.type)
    }
  }
  if (finished) assert.equal(closed.size, open.size, '结束时每个块都要关上')
}

/** @param {any[]} chunks */
function assemble(chunks) {
  const assembler = new BlockAssembler()
  for (const chunk of chunks) assembler.push(chunk)
  return assembler
}

/** @param {any[]} chunks @param {string} [model] DSH 消息上的 source.model */
function assistantFrom(chunks, model = 'grok-4.6') {
  const assembled = assemble(chunks)
  return {
    role: 'assistant',
    content: assembled.blocks(),
    source: { kind: 'model', provider: 'forge-grok', model, ...(assembled.replayState === undefined ? {} : { replayState: assembled.replayState }) },
  }
}

const ROW_46 = { id: 'grok-4.6', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'high', maxCompletionTokens: 64_000 }
const ROW_45 = { id: 'grok-4.5', reasoning_efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high', default: true }] }
const SYSTEM = { role: 'system', content: [{ type: 'text', text: 'You are Grok.' }], source: { kind: 'system-prompt' } }
const user = (/** @type {string} */ text) => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const toolResult = (/** @type {string} */ callId, /** @type {string} */ text) => ({ role: 'tool', toolCallId: callId, content: [{ type: 'text', text }], source: { kind: 'tool', callId } })
const TOOLS = [
  { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'list_dir', description: 'List a directory', parameters: { type: 'object', properties: { dir: { type: 'string' } } } },
]

/** @param {Record<string, unknown>} options @param {Record<string, unknown>} [extra] */
function build(options, extra = {}) {
  const request = buildRequest({ accessToken: TOKEN, model: ROW_46, platform: 'linux', arch: 'x64', ...extra, options: { messages: [], ...options } })
  return { ...request, json: JSON.parse(request.body) }
}

// ── 请求 ────────────────────────────────────────────────────────────────────

test('请求：一次普通回合的地址、每一个头和体', () => {
  const request = build({ model: 'grok-4.6', reasoningEffort: 'high', maxTokens: 100_000, sessionId: 'session-1f2e', messages: [SYSTEM, user('你好')] })
  assert.equal(request.url, 'https://cli-chat-proxy.grok.com/v1/responses')
  assert.equal(request.model, 'grok-4.6')
  assert.deepEqual(request.headers, {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    authorization: 'Bearer ' + TOKEN,
    'x-xai-token-auth': 'xai-grok-cli',
    'x-grok-client-version': DEFAULT_CLIENT_VERSION,
    'x-grok-client-identifier': 'grok-shell',
    'x-grok-client-mode': 'interactive',
    'x-grok-model-override': 'grok-4.6',
    'user-agent': 'grok-shell/1.0.92 (linux; x86_64)',
  })
  assert.deepEqual(request.json, {
    model: 'grok-4.6',
    input: [
      { type: 'message', role: 'system', content: 'You are Grok.' },
      { type: 'message', role: 'user', content: '你好' },
    ],
    reasoning: { effort: 'high', summary: 'concise' },
    include: ['reasoning.encrypted_content'],
    store: false,
    stream: true,
    prompt_cache_key: 'session-1f2e',
    // 目录上限 64000，调用方要 100000：按目录封顶
    max_output_tokens: 64_000,
  })
  for (const banned of ['previous_response_id', 'instructions', 'service_tier', 'parallel_tool_calls', 'text']) assert.equal(banned in request.json, false, banned)
  assert.equal(request.body.includes(TOKEN), false)
})

test('请求：版本、模式、基地址、User-Agent 与模型行的各种写法', () => {
  const headless = build({ messages: [user('x')], maxTokens: 512 }, { clientVersion: '1.0.46', mode: 'headless', baseUrl: 'https://api.x.ai/v1/', platform: 'darwin', arch: 'arm64' })
  assert.equal(headless.url, 'https://api.x.ai/v1/responses')
  assert.equal(headless.headers['x-grok-client-version'], '1.0.46')
  assert.equal(headless.headers['x-grok-client-mode'], 'headless')
  assert.equal(headless.headers['user-agent'], 'grok-shell/1.0.46 (macos; aarch64)')
  // 没给档位时用目录的缺省档位；调用方的 maxTokens 比目录小就用调用方的
  assert.deepEqual(headless.json.reasoning, { effort: 'high', summary: 'concise' })
  assert.equal(headless.json.max_output_tokens, 512)
  assert.equal(userAgent('1.0.92', 'win32', 'ia32'), 'grok-shell/1.0.92 (windows; x86)')

  // 下划线写法、对象形式的档位、档位对应不同线上模型、reasoning_summary 为 none、streamToolCalls
  const variant = build({ messages: [user('x')], reasoningEffort: 'low' }, {
    model: { id: 'grok-x', reasoning_efforts: [{ value: 'low' }, { value: 'high', default: true }], reasoning_summary: 'none', variants: [{ effort: 'low', model_id: 'grok-x-mini' }], stream_tool_calls: true, temperature: 0.2 },
  })
  assert.equal(variant.json.model, 'grok-x-mini')
  assert.equal(variant.headers['x-grok-model-override'], 'grok-x-mini')
  assert.deepEqual(variant.json.reasoning, { effort: 'low' })
  assert.equal(variant.json.stream_tool_calls, true)
  assert.equal(variant.json.temperature, 0.2)
  assert.equal('max_output_tokens' in variant.json, false)
  assert.equal('prompt_cache_key' in variant.json, false)

  // 目录没列档位：不发 reasoning；也不能指定档位
  const plain = build({ messages: [user('x')] }, { model: { id: 'grok-code-fast' } })
  assert.equal('reasoning' in plain.json, false)
  assert.deepEqual(plain.json.include, ['reasoning.encrypted_content'])
  assert.throws(() => build({ messages: [user('x')], reasoningEffort: 'high' }, { model: { id: 'grok-code-fast' } }), { code: 'UNSUPPORTED_REASONING_EFFORT' })
  assert.throws(() => build({ messages: [user('x')], reasoningEffort: 'max' }), { code: 'UNSUPPORTED_REASONING_EFFORT' })
  // DSH 的 reasoning.efforts 形状也认
  assert.deepEqual(build({ messages: [user('x')] }, { model: { id: 'r', reasoning: { efforts: [{ id: 'low', name: '低' }], defaultEffort: 'low' } } }).json.reasoning, { effort: 'low', summary: 'concise' })
})

test('请求：拒绝不安全的基地址、坏版本号、缺令牌、停止序列和别的接口风格；错误里不带令牌', () => {
  // 配置的基地址：https 只认 xAI 主机；http 只认 127.0.0.1 与 localhost（测试用），https 的回环与 [::1] 都不认
  for (const bad of ['http://cli-chat-proxy.grok.com/v1', 'https://grok.com.evil.example/v1', 'https://evilgrok.com/v1', 'https://user:pw@cli-chat-proxy.grok.com/v1', 'https://cli-chat-proxy.grok.com/v1?x=1', 'http://10.0.0.1/v1', 'not a url',
    'https://localhost/v1', 'https://127.0.0.1/v1', 'http://[::1]:8080/v1', 'https://[::1]/v1', 'http://127.0.0.2/v1']) {
    assert.throws(() => validateBaseUrl(bad), { code: 'INVALID_CONFIG' }, bad)
  }
  assert.equal(validateBaseUrl('https://x.ai/'), 'https://x.ai')
  assert.equal(validateBaseUrl('http://127.0.0.1:8123/v1/'), 'http://127.0.0.1:8123/v1')
  assert.equal(validateBaseUrl('http://localhost:9/v1'), 'http://localhost:9/v1')
  assert.throws(() => build({ messages: [] }, { clientVersion: '1.0' }), { code: 'INVALID_CONFIG' })
  assert.throws(() => build({ messages: [] }, { clientVersion: 'forge-1.0.0' }), { code: 'INVALID_CONFIG' })
  assert.throws(() => build({ messages: [] }, { mode: 'cli' }), { code: 'INVALID_CONFIG' })
  assert.throws(() => build({ messages: [] }, { model: { id: 'm', apiBackend: 'chat_completions' } }), { code: 'MODEL_UNSUPPORTED' })
  assert.throws(() => build({ messages: [user('x')], stop: ['END'] }), { code: 'UNSUPPORTED_OPTION' })
  for (const accessToken of ['', 'has space', 'line\nbreak', undefined]) {
    assert.throws(() => buildRequest({ accessToken, model: ROW_46, options: { messages: [] } }), (/** @type {any} */ error) => {
      assert.equal(error.code, 'MISSING_CREDENTIAL')
      assert.equal(String(error.message).includes('space'), false)
      return true
    })
  }
})

test('请求：目录行自带的 baseUrl 只认 https 的 xAI 主机，回环与别的主机都当没写；Grok CLI 的令牌认证头只发给 cli-chat-proxy', () => {
  // 服务端下发的一行能把令牌引到哪里：回环地址（同机的别的进程读得到明文）、https 的 localhost、别的主机，一律不认，照旧发往配置的基地址
  for (const baseUrl of ['http://127.0.0.1:8080/v1', 'http://localhost/v1', 'https://localhost/v1', 'https://127.0.0.1/v1', 'http://[::1]/v1', 'https://example.com/v1', 'http://cli-chat-proxy.grok.com/v1', 'https://u:p@api.x.ai/v1', 'not a url']) {
    for (const row of [{ id: 'm', baseUrl }, { id: 'm', base_url: baseUrl }]) {
      const request = build({ messages: [user('x')] }, { model: row })
      assert.equal(request.url, 'https://cli-chat-proxy.grok.com/v1/responses', baseUrl)
      assert.equal(request.headers['x-xai-token-auth'], 'xai-grok-cli')
    }
    // 配置成本机回环（测试）时也一样：行里的回环地址不认
    assert.equal(build({ messages: [user('x')] }, { model: { id: 'm', baseUrl }, baseUrl: 'http://127.0.0.1:9/v1' }).url, 'http://127.0.0.1:9/v1/responses', baseUrl)
  }
  // https 的 xAI 主机认；那里不是 cli-chat-proxy，不发 X-XAI-Token-Auth（Grok Build 与 OpenClaw 都只发给代理），
  // 模型名与客户端标识头照 Grok Build 总是发
  const api = build({ messages: [user('x')] }, { model: { id: 'm', baseUrl: 'https://api.x.ai/v1/' } })
  assert.equal(api.url, 'https://api.x.ai/v1/responses')
  assert.equal('x-xai-token-auth' in api.headers, false)
  assert.deepEqual([api.headers.authorization, api.headers['x-grok-model-override'], api.headers['x-grok-client-identifier']], ['Bearer ' + TOKEN, 'm', 'grok-shell'])
  // 配置的基地址也是同一条规则
  assert.equal('x-xai-token-auth' in build({ messages: [user('x')] }, { baseUrl: 'https://api.x.ai/v1' }).headers, false)
  assert.equal(build({ messages: [user('x')] }, { baseUrl: 'http://127.0.0.1:9/v1' }).headers['x-xai-token-auth'], 'xai-grok-cli')
  assert.equal(build({ messages: [user('x')] }, { baseUrl: 'https://cli-chat-proxy.grok.com/v1' }).headers['x-xai-token-auth'], 'xai-grok-cli')
})

test('请求：接口风格照 OpenClaw——没写、responses、chat、language 走 /responses，chat_completions、messages 不走', () => {
  for (const apiBackend of [undefined, 'responses', 'chat', 'language', 'Responses']) {
    assert.equal(build({ messages: [user('x')] }, { model: { id: 'm', ...(apiBackend === undefined ? {} : { api_backend: apiBackend }) } }).json.model, 'm', String(apiBackend))
  }
  for (const apiBackend of ['chat_completions', 'messages', 'completions']) {
    assert.throws(() => build({ messages: [user('x')] }, { model: { id: 'm', apiBackend } }), { code: 'MODEL_UNSUPPORTED' }, apiBackend)
  }
})

test('请求：system / developer 合进开头唯一一条 system；一次性调用的 system 排最前', () => {
  const request = build({
    system: 'one-shot system',
    messages: [
      SYSTEM,
      user('第一问'),
      { role: 'developer', content: [{ type: 'tool-addition', toolName: 'read_file' }, { type: 'text', text: '  developer note  ' }], source: { kind: 'developer' } },
      { role: 'system', content: [{ type: 'text', text: 'later system' }], source: { kind: 'system-prompt' } },
      user('第二问'),
    ],
  })
  assert.deepEqual(request.json.input, [
    { type: 'message', role: 'system', content: 'one-shot system\n\nYou are Grok.\n\ndeveloper note\n\nlater system' },
    { type: 'message', role: 'user', content: '第一问' },
    { type: 'message', role: 'user', content: '第二问' },
  ])
  assert.throws(() => build({ messages: [{ role: 'system', content: [{ type: 'image', attachment: {} }], source: {} }] }), { code: 'UNSUPPORTED_CONTENT' })
  assert.throws(() => build({ messages: [{ role: 'critic', content: [], source: {} }] }), { code: 'UNSUPPORTED_CONTENT' })
})

test('请求：图片要有解析器才发；已移出的图片换成占位文字；工具结果里的图片跟在文字后面', () => {
  const image = { type: 'image', attachment: { attachmentId: 'att-1', name: 'cat.png', mediaType: 'image/png' } }
  const offloaded = { ...image, offloaded: true }
  const messages = [{ role: 'user', content: [{ type: 'text', text: '看图' }, image], source: { kind: 'user' } }]
  assert.throws(() => build({ messages }), { code: 'UNSUPPORTED_CONTENT' })
  /** @param {any} block */
  const resolveImage = (block) => block.offloaded ? undefined : { type: 'url', url: 'data:image/png;base64,AAAA' }
  const withImage = build({ messages }, { resolveImage })
  assert.deepEqual(withImage.json.input, [{ type: 'message', role: 'user', content: [
    { type: 'input_text', text: '看图' },
    { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
  ] }])
  const placeholder = build({ messages: [{ role: 'user', content: [offloaded], source: { kind: 'user' } }] })
  // 只剩一段文字时与 Grok Build 一样写成字符串
  assert.deepEqual(placeholder.json.input, [{ type: 'message', role: 'user', content: '[image omitted from this request: cat.png]' }])
  const tool = build({ messages: [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'shot', arguments: '{}' }], source: { kind: 'model', provider: 'forge-grok', model: 'grok-4.6' } },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'screenshot' }, image], source: { kind: 'tool', callId: 'c1' } },
  ] }, { resolveImage })
  assert.deepEqual(tool.json.input.at(-1), { type: 'function_call_output', call_id: 'c1', output: [
    { type: 'input_text', text: 'screenshot' },
    { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
  ] })
  assert.throws(() => build({ messages: [{ role: 'user', content: [{ type: 'file', attachment: {} }], source: { kind: 'user' } }] }), { code: 'UNSUPPORTED_CONTENT' })
})

test('请求：三步工具往返（两个并行调用）——推理按原样回放，调用与结果按 call_id 配对', async () => {
  const options = { model: 'grok-4.6', reasoningEffort: 'high', sessionId: 'session-tools', tools: TOOLS }
  // 第一步：用户提问
  const step1 = build({ ...options, messages: [SYSTEM, user('看看 a.txt 和 src 目录')] })
  assert.deepEqual(step1.json.tools, TOOLS.map(tool => ({ type: 'function', ...tool })))
  assert.equal(step1.json.tool_choice, 'auto')
  assert.equal(step1.json.tools.some((/** @type {any} */ tool) => 'strict' in tool), false)

  // 模型并行调用两个工具
  const turn1 = await translate([fixture('grok-parallel-tools.sse')])
  assert.equal(turn1.error, undefined)
  checkChunks(turn1.chunks)
  const assistant1 = assistantFrom(turn1.chunks)
  assert.deepEqual(assistant1.content.filter(block => block.type === 'tool-call').map(block => block.id), ['call_x', 'call_y'])
  assert.deepEqual(assemble(turn1.chunks).finish, { kind: 'tool-calls' })

  // 第二步：DSH 按完成顺序交回两个结果（先 y 后 x）
  const history2 = [SYSTEM, user('看看 a.txt 和 src 目录'), assistant1, toolResult('call_y', 'a.txt b.txt'), toolResult('call_x', 'hello')]
  const step2 = build({ ...options, messages: history2 })
  const encrypted = assistant1.source.replayState.response.items[0].encrypted_content
  assert.match(encrypted, /^gAAAAABpar/)
  assert.deepEqual(step2.json.input, [
    { type: 'message', role: 'system', content: 'You are Grok.' },
    { type: 'message', role: 'user', content: '看看 a.txt 和 src 目录' },
    { type: 'reasoning', id: 'rs_p', summary: [], content: [{ type: 'reasoning_text', text: 'Two lookups, run them together.' }], encrypted_content: encrypted },
    { type: 'message', role: 'assistant', content: "I'll check both." },
    { type: 'function_call', call_id: 'call_x', name: 'read_file', arguments: '{"path":"a.txt"}' },
    { type: 'function_call', call_id: 'call_y', name: 'list_dir', arguments: '{"dir":"src"}' },
    { type: 'function_call_output', call_id: 'call_y', output: 'a.txt b.txt' },
    { type: 'function_call_output', call_id: 'call_x', output: 'hello' },
  ])
  // 回放的推理项不带 status
  assert.equal(JSON.stringify(step2.json.input).includes('"status"'), false)

  // 模型给出最终回答
  const turn2 = await translate([fixture('grok-reasoning-text.sse')])
  checkChunks(turn2.chunks)
  const assistant2 = assistantFrom(turn2.chunks)
  assert.deepEqual(assistant2.content, [{ type: 'reasoning', text: 'Let me think about it' }, { type: 'text', text: 'The answer is 42' }])
  // 这次的推理项没带密文：请求是 store:false，服务端没存过它，只剩摘要核对不了，不进 replayState
  assert.equal(assistant2.source.replayState, undefined)

  // 第三步：用户追问。第一次回答带密文的推理在原位；第二次的只有摘要，不回放
  const step3 = build({ ...options, messages: [...history2, assistant2, user('谢谢')] })
  assert.deepEqual(step3.json.input.slice(8), [
    { type: 'message', role: 'assistant', content: 'The answer is 42' },
    { type: 'message', role: 'user', content: '谢谢' },
  ])
  assert.equal(step3.json.input.filter((/** @type {any} */ item) => item.type === 'reasoning').length, 1)
  // 前缀稳定：第二步的输入是第三步输入的前缀
  assert.deepEqual(step3.json.input.slice(0, step2.json.input.length), step2.json.input)
})

test('请求：回放规则——调用缺了就不回放推理；换了模型也不回放；缺结果补取消说明；重复结果留最后一条', async () => {
  const turn = await translate([fixture('grok-parallel-tools.sse')])
  const assistant = assistantFrom(turn.chunks)
  const withoutY = { ...assistant, content: assistant.content.filter(block => block.type !== 'tool-call' || block.id !== 'call_y') }
  const dropped = build({ model: 'grok-4.6', messages: [user('q'), withoutY, toolResult('call_x', 'hello')] })
  assert.equal(dropped.json.input.some((/** @type {any} */ item) => item.type === 'reasoning'), false)
  assert.deepEqual(dropped.json.input.slice(1).map((/** @type {any} */ item) => item.type + ':' + (item.call_id ?? item.role)), [
    'message:assistant', 'function_call:call_x', 'function_call_output:call_x',
  ])

  const kept = build({ model: 'grok-4.6', messages: [user('q'), assistant, toolResult('call_x', 'one'), toolResult('call_x', 'two')] })
  assert.equal(kept.json.input[1].type, 'reasoning')
  assert.deepEqual(kept.json.input.slice(-2), [
    { type: 'function_call_output', call_id: 'call_x', output: 'two' },
    { type: 'function_call_output', call_id: 'call_y', output: cancelledToolOutput('list_dir') },
  ])
  assert.equal(cancelledToolOutput('list_dir'), 'Tool execution was cancelled by the user (tool `list_dir` was not executed).')

  const otherModel = build({ model: 'grok-4.5', messages: [user('q'), assistant, toolResult('call_x', 'a'), toolResult('call_y', 'b')] }, { model: ROW_45 })
  assert.equal(otherModel.json.model, 'grok-4.5')
  assert.equal(otherModel.json.input.some((/** @type {any} */ item) => item.type === 'reasoning'), false)
  assert.equal(otherModel.json.input.filter((/** @type {any} */ item) => item.type === 'function_call').length, 2)
  assert.deepEqual(otherModel.json.reasoning, { effort: 'high', summary: 'concise' })

  // 不认识版本的 replayState、坏的工具参数
  const foreign = { ...assistant, source: { ...assistant.source, replayState: { response: { v: 99, model: 'grok-4.6', items: [{ type: 'reasoning', id: 'x' }], calls: [] } } } }
  assert.equal(build({ messages: [foreign] }).json.input.some((/** @type {any} */ item) => item.type === 'reasoning'), false)
  // 会话里存着的 replayState 若有只剩摘要（或密文为空）的推理项：只回放带密文的那些
  const mixed = { ...assistant, source: { ...assistant.source, replayState: { response: { ...assistant.source.replayState.response, items: [
    { type: 'reasoning', id: 'rs_summary_only', summary: [{ type: 'summary_text', text: 'only a summary' }] },
    { type: 'reasoning', id: 'rs_empty', summary: [], encrypted_content: '' },
    ...assistant.source.replayState.response.items,
  ] } } } }
  const mixedInput = build({ model: 'grok-4.6', messages: [user('q'), mixed, toolResult('call_x', 'a'), toolResult('call_y', 'b')] }).json.input
  assert.deepEqual(mixedInput.filter((/** @type {any} */ item) => item.type === 'reasoning').map((/** @type {any} */ item) => item.id), ['rs_p'])
  // 终止输出里没有密文的推理项不进 replayState；有密文的照进
  const summaryOnly = await translate([encoder.encode([
    { type: 'response.reasoning_summary_text.delta', item_id: 'rs_a', output_index: 0, summary_index: 0, delta: 'think' },
    { type: 'response.output_text.delta', item_id: 'msg_a', output_index: 1, delta: 'hi' },
    { type: 'response.completed', response: { status: 'completed', output: [
      { type: 'reasoning', id: 'rs_a', summary: [{ type: 'summary_text', text: 'think' }] },
      { type: 'message', id: 'msg_a', role: 'assistant', content: [{ type: 'output_text', text: 'hi' }] },
    ] } },
  ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))])
  assert.equal(summaryOnly.error, undefined)
  assert.equal(summaryOnly.chunks.at(-1).replayState, undefined)
  const badArgs = build({ messages: [{ role: 'assistant', content: [{ type: 'tool-call', id: 'c', name: 'f', arguments: '{"broken' }], source: { kind: 'model', provider: 'forge-grok', model: 'grok-4.6' } }, toolResult('c', 'r')] })
  assert.equal(badArgs.json.input[0].arguments, '{}')
})

// ── SSE 解析 ────────────────────────────────────────────────────────────────

test('SSE：每个夹具整块、逐字节、随机切分喂进去，事件完全一样', () => {
  for (const name of FIXTURE_NAMES) {
    const bytes = fixture(name)
    const expected = parseAll(new SseParser(), [bytes])
    assert.ok(expected.length > 0, name)
    for (const how of SPLITS) assert.deepEqual(parseAll(new SseParser(), split(bytes, how)), expected, `${name} / ${how}`)
  }
  // CRLF、BOM、注释、多行 data 的那个夹具解出来的样子
  const events = parseAll(new SseParser(), [fixture('grok-encrypted-reasoning.sse')])
  assert.equal(events[0].event, 'response.created')
  assert.equal(events.some(event => event.data.includes('\r')), false)
  const multiline = events.find(event => event.data.startsWith('{"type":"response.output_text.delta",\n'))
  assert.ok(multiline)
  assert.equal(JSON.parse(multiline.data).delta, '答案是 **42** 🎉')
  assert.equal(events.at(-1)?.data, '[DONE]')
})

test('SSE：边界情况——跨块的 BOM、CR 与 LF 分在两块、只用 CR、注释、字段写法、事件名、结尾', () => {
  const bytes = (/** @type {string} */ text) => encoder.encode(text)
  // BOM 拆在两块里；只在流开头去掉
  assert.deepEqual(parseAll(new SseParser(), [Uint8Array.of(0xef), Uint8Array.of(0xbb, 0xbf, ...bytes('data: x\n\n﻿data: y\n\n'))]), [{ event: undefined, data: 'x' }])
  // CRLF 被切成两半不能算成两次换行
  assert.deepEqual(parseAll(new SseParser(), [bytes('data: a\r'), bytes('\n\r'), bytes('\ndata: b\r\n\r\n')]), [{ event: undefined, data: 'a' }, { event: undefined, data: 'b' }])
  assert.deepEqual(parseAll(new SseParser(), [bytes('data: a\r\rdata: b\r\r')]), [{ event: undefined, data: 'a' }, { event: undefined, data: 'b' }])
  // 注释、无空格的冒号、没有值的 data、多行 data、event 名只管一帧、id/retry 忽略
  assert.deepEqual(parseAll(new SseParser(), [bytes(': hi\nid: 7\nretry: 10\nevent: e1\ndata:no-space\ndata\ndata:  two\n\ndata: next\n\n')]), [
    { event: 'e1', data: 'no-space\n\n two' },
    { event: undefined, data: 'next' },
  ])
  // 只有 event 没有 data 的帧不交出
  assert.deepEqual(parseAll(new SseParser(), [bytes('event: lonely\n\ndata: z\n\n')]), [{ event: undefined, data: 'z' }])
  // 结尾：完整的 data 行即使没有空行也交出；没有换行的半行丢掉
  assert.deepEqual(parseAll(new SseParser(), [bytes('data: last\n')]), [{ event: undefined, data: 'last' }])
  assert.deepEqual(parseAll(new SseParser(), [bytes('data: done\n\ndata: {"trunc')]), [{ event: undefined, data: 'done' }])
  // 四字节字符被切成单字节
  const emoji = bytes('data: 🌏中\n\n')
  assert.deepEqual(parseAll(new SseParser(), split(emoji, 'bytes')), [{ event: undefined, data: '🌏中' }])
})

test('SSE：单帧、单行、未结束的半行超过上限都报 MALFORMED_RESPONSE', () => {
  const big = encoder.encode('data: ' + 'x'.repeat(100) + '\n\n')
  assert.throws(() => parseAll(new SseParser({ maxFrameBytes: 64 }), [big]), { code: 'MALFORMED_RESPONSE' })
  assert.throws(() => parseAll(new SseParser({ maxFrameBytes: 64 }), split(big, 'bytes')), { code: 'MALFORMED_RESPONSE' })
  const manyLines = encoder.encode('data: 0123456789\n'.repeat(10) + '\n')
  assert.throws(() => parseAll(new SseParser({ maxFrameBytes: 64 }), [manyLines]), { code: 'MALFORMED_RESPONSE' })
  const endless = new SseParser({ maxFrameBytes: 64 })
  assert.throws(() => { for (let i = 0; i < 100; i++) for (const _ of endless.push(encoder.encode('yyyy'))); }, { code: 'MALFORMED_RESPONSE' })
  // 上限之内的大帧照常解析
  assert.equal(parseAll(new SseParser({ maxFrameBytes: 200 }), split(big, 7))[0].data.length, 100)
})

// ── 流 → DSH 块 ─────────────────────────────────────────────────────────────

test('流：每个夹具不论怎么切分，翻出来的块序列与错误都一样，且合 DSH 组装器的规矩', async () => {
  for (const name of FIXTURE_NAMES) {
    const bytes = fixture(name)
    const reference = await translate([bytes])
    checkChunks(reference.chunks)
    const expected = snapshot(reference)
    for (const how of SPLITS) assert.equal(snapshot(await translate(split(bytes, how))), expected, `${name} / ${how}`)
  }
})

test('流：各夹具的结局', async () => {
  /** @param {string} name */
  const run = async (name) => {
    const result = await translate([fixture(name)])
    return { ...result, assembled: assemble(result.chunks) }
  }
  const text = await run('grok-text.sse')
  assert.deepEqual(text.assembled.blocks(), [{ type: 'text', text: '你好，世界 🌏 Grok 的回答\n第二行 done' }])
  assert.deepEqual(text.assembled.finish, { kind: 'stop' })
  assert.equal(text.assembled.replayState, undefined)

  // 推理里的加密内容进 replayState；用量的映射与 DSH 计量一致
  const encrypted = await run('grok-encrypted-reasoning.sse')
  assert.deepEqual(encrypted.assembled.blocks(), [
    { type: 'reasoning', text: '先看题目，再算答案。\n\n确认 6×7=42。' },
    { type: 'text', text: '答案是 **42** 🎉。' },
  ])
  assert.deepEqual(encrypted.assembled.usage, { inputTokens: 4019, outputTokens: 711, cacheReadTokens: 1984, reasoningTokens: 388, totalTokens: 6714 })
  const state = encrypted.assembled.replayState.response
  assert.equal(state.v, 1)
  assert.equal(state.model, 'grok-4.6')
  assert.deepEqual(state.calls, [])
  assert.deepEqual(Object.keys(state.items[0]), ['type', 'id', 'summary', 'encrypted_content'])
  assert.equal(state.items[0].encrypted_content, 'gAAAAABo' + 'x'.repeat(600) + '==')

  // 只在终止输出里出现的工具调用：另开一个块
  const terminalOnly = await run('grok-reasoning-tool-call.sse')
  assert.deepEqual(terminalOnly.assembled.blocks(), [
    { type: 'reasoning', text: 'Need to read the file' },
    { type: 'tool-call', id: 'call_read_1', name: 'read_file', arguments: '{"path":"README.md"}' },
  ])
  assert.deepEqual(terminalOnly.assembled.finish, { kind: 'tool-calls' })

  const parallel = await run('grok-tool-calls.sse')
  assert.deepEqual(parallel.assembled.blocks(), [
    { type: 'tool-call', id: 'call_a', name: 'get_weather', arguments: '{"city":"Paris"}' },
    { type: 'tool-call', id: 'call_b', name: 'get_time', arguments: '{"zone":"Europe/Paris"}' },
  ])
  // block-end 一律等终止事件：两个调用的关闭都排在 completed 之后
  const firstEnd = parallel.chunks.findIndex(chunk => chunk.type === 'block-end')
  assert.ok(parallel.chunks.slice(0, firstEnd).filter(chunk => chunk.type === 'tool-call-delta').length === 4)

  // doom_loop_check 帧被吞掉，不影响结果
  const doom = await run('grok-doom-loop.sse')
  assert.equal(snapshot(doom), snapshot(await run('grok-reasoning-text.sse')))

  // 截断：一个完整调用 + 一个半截调用 → 按截断收尾，DSH 丢掉全部工具调用，推理也就不会回放
  const truncated = await run('grok-incomplete-truncated-call.sse')
  assert.deepEqual(truncated.assembled.finish, { kind: 'max-tokens' })
  assert.deepEqual(truncated.assembled.blocks(), [])

  const cut = await run('grok-cut.sse')
  assert.deepEqual(cut.assembled.finish, { kind: 'max-tokens' })
  assert.deepEqual(cut.assembled.blocks(), [{ type: 'text', text: 'The answer is' }])

  const failures = {
    'grok-completed-only.sse': 'EMPTY_RESPONSE',
    'grok-reasoning-only.sse': 'EMPTY_RESPONSE',
    'grok-content-filter.sse': 'CONTENT_REFUSED',
    'grok-truncated.sse': 'STREAM_CLOSED',
    'grok-stream-error.sse': 'SERVER',
    'grok-error-rate-limit.sse': 'RATE_LIMIT',
    'grok-failed.sse': 'SERVER',
    'grok-error-envelope.sse': 'CONTEXT_WINDOW_EXCEEDED',
    'grok-error-quota.sse': 'ACCOUNT_QUOTA',
  }
  for (const [name, code] of Object.entries(failures)) {
    const result = await run(name)
    assert.ok(result.error instanceof GrokWireError, name)
    assert.equal(result.error.code, code, name)
    assert.equal(result.error.failure.code, code, name)
    assert.equal(result.chunks.some(chunk => chunk.type === 'finish'), false, name)
  }
  // 空回答也把用量先报出来（这次调用确实计费了）
  assert.equal((await run('grok-completed-only.sse')).chunks.at(-1).type, 'usage')
})

test('流：incomplete 的三种截断原因与没写原因都按 max-tokens；有完整调用时按工具调用', async () => {
  const cut = new TextDecoder().decode(fixture('grok-cut.sse'))
  for (const reason of ['max_output_tokens', 'max_time_limit', 'max_prompt_tokens']) {
    const result = await translate([encoder.encode(cut.replace('"max_output_tokens"', JSON.stringify(reason)))])
    assert.deepEqual(assemble(result.chunks).finish, { kind: 'max-tokens' }, reason)
  }
  const noReason = await translate([encoder.encode(cut.replace('"incomplete_details":{"reason":"max_output_tokens"},', ''))])
  assert.deepEqual(assemble(noReason.chunks).finish, { kind: 'max-tokens' })

  const tools = new TextDecoder().decode(fixture('grok-tool-calls.sse'))
    .replace('"type":"response.completed"', '"type":"response.incomplete"')
    .replace('"status":"completed","output":[{"type":"function_call"', '"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[{"type":"function_call"')
  const result = await translate([encoder.encode(tools)])
  checkChunks(result.chunks)
  assert.deepEqual(assemble(result.chunks).finish, { kind: 'tool-calls' })
  assert.equal(assemble(result.chunks).blocks().length, 2)
})

test('流：终止输出说了算——文字以终止输出为准；completed 里少了流里开过的调用是坏流；没有终止事件就报错', async () => {
  const frame = (/** @type {unknown} */ value) => `data: ${JSON.stringify(value)}\n\n`
  const differs = encoder.encode(
    frame({ type: 'response.output_text.delta', output_index: 0, item_id: 'stream-id', delta: 'draft' })
    + frame({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', id: 'other-id', content: [{ type: 'output_text', text: 'final' }, { type: 'refusal', refusal: 'and a refusal' }] }] } }),
  )
  const result = await translate([differs])
  checkChunks(result.chunks)
  assert.deepEqual(assemble(result.chunks).blocks(), [{ type: 'text', text: 'final\nand a refusal' }])
  // 终止输出里没有用量就不发 usage
  assert.equal(result.chunks.some(chunk => chunk.type === 'usage'), false)

  const orphan = encoder.encode(
    frame({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc', call_id: 'c1', name: 'f', arguments: '' } })
    + frame({ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"a":' })
    + frame({ type: 'response.output_text.delta', output_index: 1, delta: 'hi' })
    + frame({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }] } }),
  )
  assert.equal((await translate([orphan])).error?.code, 'MALFORMED_RESPONSE')

  const earlyDone = encoder.encode(frame({ type: 'response.output_text.delta', output_index: 0, delta: 'x' }) + 'data: [DONE]\n\n')
  assert.equal((await translate([earlyDone])).error?.code, 'STREAM_CLOSED')
  assert.equal((await translate([encoder.encode('data: {not json}\n\n')])).error?.code, 'MALFORMED_RESPONSE')
  assert.equal((await translate([encoder.encode('data: [1,2]\n\n')])).error?.code, 'MALFORMED_RESPONSE')
  assert.equal((await translate([])).error?.code, 'STREAM_CLOSED')
  // 非事件流的 200
  const json = await collect(streamResponse(responseOf(fakeBody([encoder.encode('{"ok":true}')]).stream, 200, { 'content-type': 'application/json' })))
  assert.equal(json.error?.code, 'MALFORMED_RESPONSE')
})

// ── 错误映射 ────────────────────────────────────────────────────────────────

test('错误：HTTP 状态 → DSH 失败码', () => {
  const headers = (/** @type {Record<string, string>} */ values) => new Headers(values)
  /** @param {number} status @param {string} body @param {Record<string, string>} [extra] */
  const map = (status, body, extra = {}) => mapHttpError(status, headers(extra), body)

  const unauthorized = map(401, '{"error":"Invalid or expired credentials (auth_kind=bearer, x_xai_token_auth=xai-grok-cli, upstream=Unauthenticated, reason=no auth context)"}', { 'retry-after': '5' })
  assert.equal(unauthorized.code, 'AUTH')
  assert.equal(unauthorized.status, 401)
  assert.equal(unauthorized.providerRetryAfterMs, undefined)
  assert.match(unauthorized.message, /Invalid or expired credentials/)

  assert.equal(map(402, '{"error":"Please upgrade at grok.com/supergrok"}').code, 'ACCOUNT_QUOTA')
  const forbidden = map(403, '{"code":"permission_denied","error":"The model \'grok-build\' requires a Grok subscription."}')
  assert.equal(forbidden.code, 'HTTP_403')
  assert.match(forbidden.message, /requires a Grok subscription/)

  const upgrade = map(426, 'Your Grok CLI version (1.0.12) is outdated. Please update to version 1.0.13 or later.')
  assert.equal(upgrade.code, 'CLIENT_UPGRADE_REQUIRED')
  assert.ok(upgrade.message.includes('Please update to version 1.0.13 or later.'))
  assert.match(upgrade.message, /grokClientVersion/)

  const quota = map(429, '{"code":"subscription:free-usage-exhausted","error":"Free usage exhausted"}', { 'retry-after': '30' })
  assert.deepEqual([quota.code, quota.providerRetryAfterMs], ['ACCOUNT_QUOTA', 30_000])
  assert.equal(map(429, '{"code":429,"error":"You ran out of credits. [WKE=personal-team-blocked:spending-limit]"}').code, 'ACCOUNT_QUOTA')
  const limited = map(429, '{"error":{"message":"Rate limit reached","type":"rate_limit_error"}}', { 'retry-after': '7', 'x-request-id': 'req-123' })
  assert.deepEqual([limited.code, limited.providerRetryAfterMs, limited.requestId], ['RATE_LIMIT', 7000, 'req-123'])
  assert.equal(map(429, '', { 'retry-after': '500' }).providerRetryAfterMs, 120_000)
  assert.equal(map(429, '', { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }).providerRetryAfterMs, undefined)
  assert.equal(map(429, '', { 'retry-after': '0' }).providerRetryAfterMs, undefined)
  assert.equal(map(429, '', { 'x-should-retry': 'FALSE' }).code, 'HTTP_429')

  assert.equal(map(400, '{"error":{"message":"This model\'s maximum context length is 500000 tokens","type":"invalid_request_error","code":"context_length_exceeded"}}').code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(map(400, '{"code":"exceed_context_size_error","error":"too big"}').code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(map(413, '{"error":"prompt is too long"}').code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(map(413, '{"error":"payload_too_large"}').code, 'HTTP_413')
  assert.equal(map(400, '{"error":{"message":"Could not decrypt encrypted_content for reasoning item"}}').code, 'INVALID_REPLAY_STATE')
  assert.equal(map(404, '{"error":"The model grok-9 does not exist"}').code, 'UNKNOWN_MODEL')
  assert.equal(map(400, '{"error":"bad"}').code, 'HTTP_400')

  const server = map(500, '<!DOCTYPE html><html><body>cloudflare</body></html>', { 'retry-after': '3' })
  assert.deepEqual([server.code, server.providerRetryAfterMs], ['SERVER', 3000])
  assert.equal(server.message.includes('<'), false)
  assert.equal(map(529, '').code, 'SERVER')
  assert.equal(map(503, '', { 'x-should-retry': 'false' }).code, 'HTTP_503')
  assert.equal(map(525, '').code, 'HTTP_525')
  assert.equal(map(302, '').code, 'HTTP_302')
  // 服务端文字截短、去掉控制字符；套了一层的 JSON 字符串也认
  const long = map(500, JSON.stringify({ error: 'x\n'.repeat(500) }))
  assert.ok(long.message.length < 340)
  assert.equal(long.message.includes('\n'), false)
  assert.match(map(400, JSON.stringify(JSON.stringify({ error: { message: 'double encoded' } }))).message, /double encoded/)
  // 普通对象形式的 headers 也行
  assert.equal(mapHttpError(429, { 'Retry-After': '2' }, '').providerRetryAfterMs, 2000)
})

test('错误：流内错误帧 → DSH 失败码（流里永远不出 AUTH）', () => {
  assert.equal(mapStreamError({ type: 'error', code: 'rate_limit_exceeded', message: 'slow' }).code, 'RATE_LIMIT')
  assert.equal(mapStreamError({ type: 'error', code: 'slow_down', message: '' }).code, 'RATE_LIMIT')
  assert.equal(mapStreamError({ type: 'error', code: 'flex_unavailable', message: '' }).code, 'RATE_LIMIT')
  assert.equal(mapStreamError({ code: 429, error: 'Too many requests' }).code, 'RATE_LIMIT')
  assert.equal(mapStreamError({ code: 'server_is_overloaded', message: 'busy' }).code, 'SERVER')
  assert.equal(mapStreamError({ type: 'error', code: null, message: 'upstream exploded' }).code, 'SERVER')
  assert.equal(mapStreamError({ code: 'cyber_policy', message: 'no' }).code, 'CONTENT_REFUSED')
  assert.equal(mapStreamError({ error: { code: 'context_length_exceeded', message: 'too long' } }).code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(mapStreamError({ code: 'subscription:free-usage-exhausted', error: 'done' }).code, 'ACCOUNT_QUOTA')
  assert.equal(mapStreamError({ code: 401, error: 'Unauthorized' }).code, 'SERVER')
  assert.equal(mapStreamError(null).code, 'SERVER')
})

test('错误：GrokWireError 带一致的自有数据属性 code 与 failure，DSH 的规范化会原样信任它', () => {
  const error = new GrokWireError('限流了', 'RATE_LIMIT', { status: 429, providerRetryAfterMs: 1500, requestId: 'r1', cause: new Error('inner') })
  for (const key of ['code', 'failure']) {
    const descriptor = Object.getOwnPropertyDescriptor(error, key)
    assert.ok(descriptor && 'value' in descriptor, key)
    assert.equal(descriptor.writable, false)
  }
  assert.equal(error.code, error.failure.code)
  assert.ok(Object.isFrozen(error.failure))
  assert.deepEqual(error.failure, { message: '限流了', code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 1500, requestId: 'r1' })
  assert.throws(() => { /** @type {any} */ (error).code = 'X' })
  // DSH adapter-failure.ts normalizeLlmFailure：自有 failure 与自有 code 一致才信
  const carried = Object.getOwnPropertyDescriptor(error, 'failure')?.value
  assert.equal(carried.code, Object.getOwnPropertyDescriptor(error, 'code')?.value)
  // 不合 DSH 规则的字段直接不带
  const odd = new GrokWireError('', '', { status: 99, providerRetryAfterMs: -1, requestId: '' })
  assert.deepEqual(odd.failure, { message: 'Grok 请求失败', code: 'UNKNOWN' })
  assert.deepEqual(GrokWireError.fromFailure({ message: 'm', code: 'HTTP_418', status: 418 }).failure, { message: 'm', code: 'HTTP_418', status: 418 })
})

test('用量：缓存从输入里扣出、推理算在输出里、总数用线上的；对不上时自己算', () => {
  const sample = { input_tokens: 6003, input_tokens_details: { cached_tokens: 1984 }, output_tokens: 711, output_tokens_details: { reasoning_tokens: 388 }, total_tokens: 6714, context_details: { input_tokens: 5022, output_tokens: 571 } }
  const usage = mapUsage(sample)
  assert.deepEqual(usage, { inputTokens: 4019, outputTokens: 711, cacheReadTokens: 1984, reasoningTokens: 388, totalTokens: 6714 })
  assert.ok(meterAccepts(usage))
  // 若照 Grok Build 改写成 context_details 之和，DSH 会把这条用量丢掉
  assert.equal(meterAccepts({ ...usage, totalTokens: 5022 + 571 }), false)
  const odd = mapUsage({ input_tokens: 10, output_tokens: 5, total_tokens: 3, output_tokens_details: { reasoning_tokens: 9 } })
  assert.deepEqual(odd, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, totalTokens: 15 })
  assert.ok(meterAccepts(odd))
  assert.equal(mapUsage({ input_tokens: 'x', output_tokens: 1 }), undefined)
  assert.equal(mapUsage(undefined), undefined)
})

// ── streamTurn：资源与四种退出 ──────────────────────────────────────────────

const REQUEST = buildRequest({ accessToken: TOKEN, model: ROW_46, options: { messages: [user('hi')] } })

/** @param {(init: RequestInit) => Response | Promise<Response>} respond */
function fakeFetch(respond) {
  /** @type {{ url: string, init: any }[]} */
  const calls = []
  /** @type {typeof fetch} */
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return respond(/** @type {RequestInit} */ (init))
  }
  return { fetch, calls }
}

/** 文字块之后，终止事件和 [DONE] 各在自己的块里（这样正常结束时 [DONE] 还没读，需要取消）。 */
function textTurnChunks() {
  return split(fixture('grok-text.sse'), 'whole').flatMap(bytes => {
    const text = new TextDecoder().decode(bytes)
    return text.split(/(?<=\n\n)/).map(part => encoder.encode(part))
  })
}

/** @param {AbortSignal} signal */
const listeners = (signal) => getEventListeners(signal, 'abort').length

test('streamTurn：正常读完——请求体照发、自己的信号、不跟随重定向、读取器取消、请求中止、监听摘掉', async () => {
  const body = fakeBody(textTurnChunks())
  const { fetch, calls } = fakeFetch(() => responseOf(body.stream))
  const caller = new AbortController()
  /** @type {any[]} */
  const reports = []
  const result = await collect(streamTurn({ fetch, request: REQUEST, signal: caller.signal, report: (error, step) => reports.push([step, error]) }))
  assert.equal(result.error, undefined)
  assert.deepEqual(result.chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  assert.equal(calls.length, 1)
  const init = calls[0].init
  assert.equal(calls[0].url, REQUEST.url)
  assert.equal(init.method, 'POST')
  assert.equal(init.redirect, 'error')
  assert.equal(init.body, REQUEST.body)
  assert.deepEqual(init.headers, REQUEST.headers)
  assert.notEqual(init.signal, caller.signal)
  assert.equal(init.signal.aborted, true, '结束后这次请求的信号被中止')
  assert.equal(body.record.cancelled, true, '[DONE] 没读，读取器被取消')
  assert.equal(listeners(caller.signal), 0)
  assert.deepEqual(reports, [])
})

test('streamTurn：没有中间队列——下游要一个块才往上游拉一次', async () => {
  const frames = [encoder.encode('data: {"type":"response.created"}\n\n')]
  for (let i = 0; i < 100; i++) frames.push(encoder.encode(`data: {"type":"response.output_text.delta","output_index":0,"delta":"w${i} "}\n\n`))
  const body = fakeBody(frames, { endless: true })
  const { fetch } = fakeFetch(() => responseOf(body.stream))
  const iterator = streamTurn({ fetch, request: REQUEST })[Symbol.asyncIterator]()
  for (let i = 0; i < 4; i++) await iterator.next()
  // 4 个块：block-start、3 个 text-delta，来自 created + 3 帧；一块一帧，所以只拉了 4 次
  assert.equal(body.record.pulls, 4)
  await iterator.return(undefined)
  assert.equal(body.record.cancelled, true)
})

test('streamTurn：调用方 return() / break 退出', async () => {
  const body = fakeBody(textTurnChunks())
  const { fetch, calls } = fakeFetch(() => responseOf(body.stream))
  const caller = new AbortController()
  let seen = 0
  for await (const chunk of streamTurn({ fetch, request: REQUEST, signal: caller.signal })) {
    seen++
    if (chunk.type === 'text-delta') break
  }
  assert.equal(seen, 2)
  assert.equal(body.record.cancelled, true)
  assert.equal(calls[0].init.signal.aborted, true)
  assert.equal(listeners(caller.signal), 0)

  // 拿到第一个块以后再也不调 next()，直接 return()
  const body2 = fakeBody(textTurnChunks())
  const iterator = streamTurn({ fetch: fakeFetch(() => responseOf(body2.stream)).fetch, request: REQUEST, signal: caller.signal })[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).value.type, 'block-start')
  assert.deepEqual(await iterator.return(undefined), { done: true, value: undefined })
  assert.equal(body2.record.cancelled, true)
  assert.equal(listeners(caller.signal), 0)
})

test('streamTurn：抛错退出——消费方在循环里抛错、流内错误帧', async () => {
  const caller = new AbortController()
  const body = fakeBody(textTurnChunks())
  const { fetch, calls } = fakeFetch(() => responseOf(body.stream))
  await assert.rejects(async () => {
    for await (const chunk of streamTurn({ fetch, request: REQUEST, signal: caller.signal })) {
      if (chunk.type === 'text-delta') throw new Error('消费方出错')
    }
  }, /消费方出错/)
  assert.equal(body.record.cancelled, true)
  assert.equal(calls[0].init.signal.aborted, true)
  assert.equal(listeners(caller.signal), 0)

  const errorBody = fakeBody([...split(fixture('grok-error-rate-limit.sse'), 'whole'), encoder.encode('data: {"type":"response.output_text.delta","delta":"after"}\n\n')])
  const result = await collect(streamTurn({ fetch: fakeFetch(() => responseOf(errorBody.stream)).fetch, request: REQUEST, signal: caller.signal }))
  assert.equal(result.error?.code, 'RATE_LIMIT')
  assert.equal(errorBody.record.cancelled, true)
  assert.equal(listeners(caller.signal), 0)
})

test('streamTurn：取消退出——流到一半取消、等响应头时取消、开始前就已取消', async () => {
  // 流到一半：上游此后再也不交东西，挂着的 next() 必须立刻醒来
  const caller = new AbortController()
  const body = fakeBody(split(fixture('grok-text.sse'), 'whole').map(bytes => bytes.slice(0, 600)), { endless: true })
  const { fetch, calls } = fakeFetch(() => responseOf(body.stream))
  const iterator = streamTurn({ fetch, request: REQUEST, signal: caller.signal })[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).value.type, 'block-start')
  await iterator.next()
  const pending = iterator.next()
  caller.abort(new Error('用户点了停止'))
  await assert.rejects(pending, (/** @type {any} */ error) => error.code === 'ABORTED' && error.failure.code === 'ABORTED')
  assert.equal(body.record.cancelled, true)
  assert.equal(calls[0].init.signal.aborted, true)
  assert.equal(listeners(caller.signal), 0)
  assert.deepEqual(await iterator.next(), { done: true, value: undefined })

  // 等响应头时取消：fetch 照 undici 的样子在它自己的信号被中止时拒绝
  const early = new AbortController()
  /** @type {AbortSignal | undefined} */
  let fetchSignal
  /** @type {typeof globalThis.fetch} */
  const hanging = (_url, init) => new Promise((_resolve, reject) => {
    fetchSignal = /** @type {AbortSignal} */ (init?.signal)
    fetchSignal.addEventListener('abort', () => reject(fetchSignal?.reason), { once: true })
  })
  const waiting = collect(streamTurn({ fetch: hanging, request: REQUEST, signal: early.signal }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(listeners(early.signal), 1, '调用方信号上只有我们加的一个监听')
  early.abort()
  const result = await waiting
  assert.equal(result.error?.code, 'ABORTED')
  assert.equal(fetchSignal?.aborted, true)
  assert.notEqual(fetchSignal, early.signal)
  assert.equal(listeners(early.signal), 0)

  // 开始前就已取消：不发请求
  const { fetch: neverCalled, calls: none } = fakeFetch(() => { throw new Error('不该发请求') })
  const already = await collect(streamTurn({ fetch: neverCalled, request: REQUEST, signal: AbortSignal.abort() }))
  assert.equal(already.error?.code, 'ABORTED')
  assert.equal(none.length, 0)
})

test('streamTurn：401 在第一个块之前以 AUTH 抛出；错误体按上限读，剩下的取消；错误里没有令牌', async () => {
  const unauthorized = fakeBody([encoder.encode('{"error":"Invalid or expired credentials"}')])
  const result = await collect(streamTurn({ fetch: fakeFetch(() => responseOf(unauthorized.stream, 401, { 'content-type': 'application/json' })).fetch, request: REQUEST }))
  assert.equal(result.chunks.length, 0)
  assert.equal(result.error?.code, 'AUTH')
  assert.equal(result.error?.failure.status, 401)
  assert.equal(JSON.stringify(result.error.failure).includes(TOKEN), false)
  assert.equal(String(result.error.message).includes(TOKEN), false)

  // 一个没完没了的 500 体：读够 64 KiB 就停，其余取消
  const megabyte = new Uint8Array(16 * 1024).fill(0x61)
  let pulls = 0
  let cancelled = false
  const endless = new ReadableStream({ pull(controller) { pulls++; controller.enqueue(megabyte) }, cancel() { cancelled = true } }, { highWaterMark: 0 })
  const server = await collect(streamTurn({ fetch: fakeFetch(() => responseOf(endless, 500, { 'content-type': 'text/plain' })).fetch, request: REQUEST }))
  assert.equal(server.error?.code, 'SERVER')
  assert.ok(pulls <= 5, `只读了 ${pulls} 块`)
  assert.equal(cancelled, true)
  assert.ok(server.error.message.length < 400)

  // 连接失败
  const refused = await collect(streamTurn({ fetch: async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }) }, request: REQUEST }))
  assert.equal(refused.error?.code, 'TRANSPORT')
  assert.match(refused.error.message, /ECONNREFUSED/)
})

test('streamTurn：200 的响应不看 Content-Type，照 SSE 读；读完一个事件都没有时，JSON 错误体按错误给出', async () => {
  // 代理把正常的 SSE 标错了类型（或者没标）：Grok Build、OpenClaw、Shunt 都照读，这里也照读
  for (const contentType of ['text/event-stream; charset=utf-8', 'application/json', 'text/plain', 'application/octet-stream', undefined]) {
    const response = new Response(fakeBody([fixture('grok-text.sse')]).stream, { status: 200 })
    if (contentType === undefined) response.headers.delete('content-type')
    else response.headers.set('content-type', contentType)
    const result = await collect(streamTurn({ fetch: fakeFetch(() => response).fetch, request: REQUEST }))
    assert.equal(result.error, undefined, String(contentType))
    assert.deepEqual(result.chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } }, String(contentType))
  }
  // 200 却是 JSON 错误体：按错误体分类，带上状态码；令牌若被回显先抹掉
  const quota = await collect(streamTurn({ fetch: fakeFetch(() => responseOf(fakeBody([encoder.encode(JSON.stringify({ code: 'subscription:free-usage-exhausted', error: 'You have used all available credits for ' + TOKEN }))]).stream, 200, { 'content-type': 'application/json' })).fetch, request: REQUEST }))
  assert.equal(quota.error?.code, 'ACCOUNT_QUOTA')
  assert.equal(quota.error.failure.status, 200)
  assert.match(quota.error.message, /不是事件流/)
  assert.equal(quota.error.message.includes(TOKEN), false)
  const limited = await collect(streamTurn({ fetch: fakeFetch(() => responseOf(fakeBody([encoder.encode('{"error":{"message":"slow down","type":"rate_limit_error"}}')]).stream, 200, { 'content-type': 'application/json' })).fetch, request: REQUEST }))
  assert.equal(limited.error?.code, 'RATE_LIMIT')
  // 网页（多半是拦截页）不往外倒，说明是什么类型
  const page = await collect(streamTurn({ fetch: fakeFetch(() => responseOf(fakeBody([encoder.encode('<!DOCTYPE html><html>Just a moment...</html>')]).stream, 200, { 'content-type': 'text/html' })).fetch, request: REQUEST }))
  assert.equal(page.error?.code, 'MALFORMED_RESPONSE')
  assert.match(page.error.message, /text\/html/)
  assert.equal(page.error.message.includes('Just a moment'), false)
})

test('streamTurn：错误体发了一半就停住——状态码已经到手，最多再等错误体时限，然后按状态码给出，不变成 TIMEOUT', async () => {
  /** 一个只发半截 JSON 就永远挂着的错误体。 @param {number} status @param {Record<string, string>} [headers] */
  const stalled = (status, headers = {}) => {
    const body = fakeBody([encoder.encode('{"error":{"message":"upstream overloaded for ' + TOKEN + '","type":"server_error"')], { endless: true })
    return { body, response: () => responseOf(body.stream, status, { 'content-type': 'application/json', ...headers }) }
  }
  for (const [status, code] of /** @type {const} */ ([[503, 'SERVER'], [401, 'AUTH'], [429, 'RATE_LIMIT'], [403, 'HTTP_403']])) {
    const { body, response } = stalled(status, { 'retry-after': '7' })
    const caller = new AbortController()
    const started = Date.now()
    // 空闲时限远大于错误体时限：错误体时限先到
    const result = await collect(streamTurn({ fetch: fakeFetch(response).fetch, request: REQUEST, signal: caller.signal, idleTimeoutMs: 60_000, errorBodyTimeoutMs: 80 }))
    const elapsed = Date.now() - started
    assert.equal(result.error?.code, code, String(status))
    assert.equal(result.error.failure.status, status)
    assert.ok(elapsed >= 70 && elapsed < 2000, `${status} 用了 ${elapsed} ms`)
    assert.equal(body.record.cancelled, true, '剩下的错误体被取消')
    assert.equal(listeners(caller.signal), 0)
    assert.equal(result.error.message.includes(TOKEN), false)
    if (status === 429) assert.equal(result.error.failure.providerRetryAfterMs, 7000)
  }
  // 空闲时限比错误体时限还短：空闲先到，同样按状态码给出（不丢掉已经到手的 401）
  const { response } = stalled(401)
  const idle = await collect(streamTurn({ fetch: fakeFetch(response).fetch, request: REQUEST, idleTimeoutMs: 60, errorBodyTimeoutMs: 60_000 }))
  assert.equal(idle.error?.code, 'AUTH')
  assert.equal(idle.error.failure.status, 401)
  // 调用方在读错误体时取消：照常是 ABORTED
  const aborting = new AbortController()
  const waiting = collect(streamTurn({ fetch: fakeFetch(stalled(500).response).fetch, request: REQUEST, signal: aborting.signal, errorBodyTimeoutMs: 60_000 }))
  await new Promise(resolve => setTimeout(resolve, 20))
  aborting.abort()
  assert.equal((await waiting).error?.code, 'ABORTED')
})

test('streamTurn：服务端在错误里回显令牌——HTTP 错误、流内错误帧、response.failed 都先抹掉再截短', async () => {
  const longEcho = 'x'.repeat(250) + ' bearer ' + TOKEN + ' trailing'
  const cases = [
    () => responseOf(fakeBody([encoder.encode(JSON.stringify({ error: 'invalid bearer token ' + TOKEN }))]).stream, 401, { 'content-type': 'application/json' }),
    () => responseOf(fakeBody([encoder.encode(JSON.stringify({ error: { message: longEcho } }))]).stream, 400, { 'content-type': 'application/json' }),
    () => responseOf(fakeBody([encoder.encode('data: ' + JSON.stringify({ type: 'error', code: 'server_error', message: 'failed for ' + TOKEN }) + '\n\n')]).stream),
    () => responseOf(fakeBody([encoder.encode('data: ' + JSON.stringify({ type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: longEcho } } }) + '\n\n')]).stream),
  ]
  for (const [index, respond] of cases.entries()) {
    const result = await collect(streamTurn({ fetch: fakeFetch(respond).fetch, request: REQUEST }))
    assert.ok(result.error !== undefined, String(index))
    const surfaces = String(result.error.message) + JSON.stringify(result.error.failure) + JSON.stringify(result.error)
    // 整串、以及截短后可能剩下的前一截都不能出现
    assert.equal(surfaces.includes(TOKEN), false, String(index))
    assert.equal(surfaces.includes(TOKEN.slice(0, 20)), false, String(index))
  }
})

test('streamTurn：空闲超时——等响应头、流中间；只有心跳也算没有输出', async () => {
  const caller = new AbortController()
  /** @type {typeof globalThis.fetch} */
  const hanging = (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
  })
  const started = Date.now()
  const headers = await collect(streamTurn({ fetch: hanging, request: REQUEST, signal: caller.signal, idleTimeoutMs: 60 }))
  assert.equal(headers.error?.code, 'TIMEOUT')
  assert.ok(Date.now() - started < 1000)
  assert.equal(listeners(caller.signal), 0)

  // 每 10 毫秒来一帧心跳，但 80 毫秒里没有任何内容
  let cancelled = false
  const heartbeat = encoder.encode('data: {"type":"response.in_progress"}\n\n: ping\n\n')
  const beating = new ReadableStream({
    pull(controller) {
      return new Promise(resolve => setTimeout(() => { if (!cancelled) controller.enqueue(heartbeat); resolve(undefined) }, 10))
    },
    cancel() { cancelled = true },
  }, { highWaterMark: 0 })
  const begin = Date.now()
  const stalled = await collect(streamTurn({ fetch: fakeFetch(() => responseOf(beating)).fetch, request: REQUEST, signal: caller.signal, idleTimeoutMs: 80 }))
  assert.equal(stalled.error?.code, 'TIMEOUT')
  assert.ok(Date.now() - begin < 1500)
  assert.equal(cancelled, true)
  assert.equal(listeners(caller.signal), 0)
})

test('streamTurn：收尾步骤失败要报出来，不吞；同一个长期信号跑很多回合后没有残留监听', async () => {
  /** @type {any[]} */
  const reports = []
  const body = fakeBody(textTurnChunks(), { onCancel: () => { throw new Error('cancel 失败') } })
  const result = await collect(streamTurn({ fetch: fakeFetch(() => responseOf(body.stream)).fetch, request: REQUEST, report: (error, step) => reports.push([step, /** @type {Error} */ (error).message]) }))
  assert.equal(result.error, undefined)
  assert.deepEqual(reports, [['取消读取器', 'cancel 失败']])

  const shared = new AbortController()
  for (let i = 0; i < 50; i++) {
    const turn = fakeBody(textTurnChunks())
    const iterator = streamTurn({ fetch: fakeFetch(() => responseOf(turn.stream)).fetch, request: REQUEST, signal: shared.signal })
    if (i % 2 === 0) await collect(iterator)
    else for await (const _ of iterator) break
  }
  assert.equal(listeners(shared.signal), 0)
})
