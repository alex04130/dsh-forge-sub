// ChatGPT 常规登录的推理线上格式：请求组装（地址、每一个头、体）、zstd 与体积预检、zstd 400 的一次重发、SSE → DSH 块、错误表逐行、
// streamTurn 在各种退出上的收尾、额度（响应头与 wham/usage）、模型目录，以及 providers/responses 的小件。
// 全部用假的 fetch 与假的响应体，不发任何网络请求。夹具在 tests/fixtures/chatgpt-*.sse，每个文件开头的注释写着出处。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { getEventListeners } from 'node:events'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import zlib from 'node:zlib'
import {
  buildRequest, streamTurn, streamResponse, mapHttpError, mapStreamError, errorEvent, chatgptHeaders, validateBaseUrl, userAgent, sessionValue,
  isZstdBadRequest, durationText, getJson, ChatgptWireError, ORIGINATOR, PLUGIN_VERSION, CODEX_BASELINE_VERSION, MAX_COMPRESSED_BYTES,
} from '../providers/chatgpt/wire.js'
import {
  createCatalog, parseModelList, parseModelRow, fallbackRows, FALLBACK_MODELS, modelInfo, listable, compareVersions, EFFORT_ORDER,
} from '../providers/chatgpt/catalog.js'
import { quotaFromHeaders, parseUsage, fetchQuota, quotaChanged, windowKind } from '../providers/chatgpt/quota.js'
import { ResponsesWireError } from '../providers/responses/errors.js'
import { SseParser } from '../providers/responses/sse.js'
import { mapUsage } from '../providers/responses/translate.js'
import { liveTurns } from '../providers/responses/turn.js'
import { boundedFetch, postForm, postJson } from '../providers/responses/http.js'

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url))
const fixture = (/** @type {string} */ name) => new Uint8Array(readFileSync(FIXTURES + name))
const FIXTURE_NAMES = readdirSync(FIXTURES).filter(name => name.startsWith('chatgpt-') && name.endsWith('.sse')).sort()
const TOKEN = 'eyJhbGciOiJSUzI1NiJ9.chatgpt-secret-access-token.sig'
const REFRESHED = 'eyJhbGciOiJSUzI1NiJ9.chatgpt-refreshed-access-token.sig'
const ACCOUNT = 'org-account-7f3c'
const encoder = new TextEncoder()
const RESETS_AT = 1795602889
// 夹具里的重置时刻之前 3 小时 12 分钟。
const NOW = RESETS_AT * 1000 - (3 * 60 + 12) * 60_000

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

/** @param {ReadableStream<Uint8Array> | Uint8Array | string} body @param {number} [status] @param {Record<string, string>} [headers] */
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
  return collect(streamResponse(responseOf(fakeBody(parts).stream), { model: 'gpt-6.2-sol', accountKey: 'acct-1', now: () => NOW, ...options }))
}

/** @param {{ chunks: any[], error: any }} result */
function snapshot(result) {
  return JSON.stringify({ chunks: result.chunks, error: result.error === undefined ? null : { code: result.error.code, failure: result.error.failure } })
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
 * 块序列满足对 DSH 的承诺：每个块先 block-start；增量只给已开且未关的块；每个块恰好一个 block-end，类型与开头一致、工具调用 id 前后一致；
 * usage 至多一个且在 finish 之前、DSH 计量收得下；finish 之后什么都没有；replayState 不带逐块条目且是无损 JSON。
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
function assistantFrom(chunks, model = 'gpt-6.2-sol') {
  const assembled = assemble(chunks)
  return {
    role: 'assistant',
    content: assembled.blocks(),
    source: { kind: 'model', provider: 'forge-chatgpt-codex', model, ...(assembled.replayState === undefined ? {} : { replayState: assembled.replayState }) },
  }
}

/** 目录行：取内置目录的 gpt-6.2-sol（lite，档位 low…max，缺省 low）。 */
const ROW = /** @type {any} */ (FALLBACK_MODELS.find(row => row.id === 'gpt-6.2-sol'))
/** 非 lite 的行（gpt-5.5 的写法：顶层 tools、并行调用）。 */
const ROW_TOP = /** @type {any} */ (parseModelRow({ slug: 'gpt-5.5', display_name: 'GPT-5.5', context_window: 272000, default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }], use_responses_lite: false, visibility: 'list' }))
const SYSTEM = { role: 'system', content: [{ type: 'text', text: 'You are DSH.' }], source: { kind: 'system-prompt' } }
const user = (/** @type {string} */ text) => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const toolResult = (/** @type {string} */ callId, /** @type {string} */ text) => ({ role: 'tool', toolCallId: callId, content: [{ type: 'text', text }], source: { kind: 'tool', callId } })
const system = (/** @type {string} */ text) => ({ role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } })
const TOOLS = [
  { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'list_dir', description: 'List a directory', parameters: { type: 'object', properties: { dir: { type: 'string' } } } },
]
const FUNCTION_TOOLS = TOOLS.map(tool => ({ type: 'function', ...tool, strict: false }))
const developer = (/** @type {string} */ text) => ({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] })
const userInput = (/** @type {string} */ text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })

/** @param {Record<string, unknown>} options @param {Record<string, unknown>} [extra] */
function build(options, extra = {}) {
  const request = buildRequest({ accessToken: TOKEN, accountId: ACCOUNT, accountKey: 'acct-1', model: ROW, platform: 'linux', release: '6.8.0-45-generic', arch: 'x64', ...extra, options: { messages: [], ...options } })
  return { ...request, json: JSON.parse(request.body) }
}

/** @param {(url: string, init: any) => Response | Promise<Response>} respond */
function fakeFetch(respond) {
  /** @type {{ url: string, init: any }[]} */
  const calls = []
  /** @type {typeof fetch} */
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return respond(String(url), init)
  }
  return { fetch, calls }
}

/** @param {AbortSignal} signal */
const listeners = (signal) => getEventListeners(signal, 'abort').length

/** @param {any} body */
const unzstd = (body) => zlib.zstdDecompressSync(Buffer.from(body)).toString('utf8')

// ── 请求 ────────────────────────────────────────────────────────────────────

test('请求：一次普通回合的地址、每一个头和体；静默丢掉 maxTokens / temperature / topP', () => {
  const request = build({ model: 'gpt-6.2-sol', reasoningEffort: 'high', maxTokens: 65_536, temperature: 0, topP: 0.9, sessionId: 'session-1f2e', messages: [SYSTEM, user('你好')] })
  assert.equal(request.url, 'https://chatgpt.com/backend-api/codex/responses')
  assert.equal(request.model, 'gpt-6.2-sol')
  assert.deepEqual(request.replay, { wire: 'codex', accountKey: 'acct-1' })
  assert.deepEqual(request.headers, {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    authorization: 'Bearer ' + TOKEN,
    'chatgpt-account-id': ACCOUNT,
    originator: 'forge_subscription',
    'user-agent': `forge_subscription/${PLUGIN_VERSION} (linux 6.8.0-45-generic; x86_64)`,
    version: '0.172.0',
    'session-id': 'session-1f2e',
    'thread-id': 'session-1f2e',
    'x-client-request-id': 'session-1f2e',
  })
  assert.deepEqual(request.json, {
    model: 'gpt-6.2-sol',
    input: [developer('You are DSH.'), userInput('你好')],
    tool_choice: 'auto',
    parallel_tool_calls: false,
    reasoning: { effort: 'high', summary: 'auto', context: 'all_turns' },
    store: false,
    stream: true,
    include: ['reasoning.encrypted_content'],
    prompt_cache_key: 'session-1f2e',
  })
  for (const banned of ['instructions', 'max_output_tokens', 'temperature', 'top_p', 'tools', 'previous_response_id', 'service_tier', 'text', 'metadata', 'stream_options', 'client_metadata']) {
    assert.equal(banned in request.json, false, banned)
  }
  for (const banned of ['openai-beta', 'content-encoding', 'x-codex-turn-state', 'x-openai-subagent']) assert.equal(banned in request.headers, false, banned)
  assert.equal(request.body.includes(TOKEN), false)
  assert.equal(ORIGINATOR, 'forge_subscription')
  // 没给档位时用目录的缺省档位
  assert.deepEqual(build({ messages: [user('x')] }).json.reasoning, { effort: 'low', summary: 'auto', context: 'all_turns' })
})

test('请求：线上发出去的是 zstd 压缩体——头多一个 content-encoding，体解压后就是 buildRequest 的 JSON；自己的信号、不跟随重定向', async () => {
  const request = buildRequest({ accessToken: TOKEN, accountId: ACCOUNT, model: ROW, options: { sessionId: 'session-zstd', messages: [SYSTEM, user('压缩一下')] } })
  const body = fakeBody([fixture('chatgpt-text.sse')])
  const { fetch, calls } = fakeFetch(() => responseOf(body.stream))
  const caller = new AbortController()
  const result = await collect(streamTurn({ fetch, request, signal: caller.signal }))
  assert.equal(result.error, undefined)
  assert.equal(calls.length, 1)
  const init = calls[0].init
  assert.equal(calls[0].url, request.url)
  assert.equal(init.method, 'POST')
  assert.equal(init.redirect, 'error')
  assert.deepEqual(init.headers, { ...request.headers, 'content-encoding': 'zstd' })
  assert.ok(init.body instanceof Uint8Array)
  assert.equal(unzstd(init.body), request.body)
  assert.notEqual(init.signal, caller.signal)
  assert.equal(init.signal.aborted, true, '结束后这次请求的信号被中止')
  assert.equal(listeners(caller.signal), 0)
})

test('请求：三步工具往返（两个并行调用）——系统文字在第一条 developer、工具在开头的 additional_tools、推理按原样回放、条目 id 照 Codex 带回', async () => {
  const options = { model: 'gpt-6.2-sol', reasoningEffort: 'medium', sessionId: 'session-tools', tools: TOOLS }
  // 第一步：用户提问。lite 模型：工具全放开头唯一的 additional_tools，不发顶层 tools，不并行
  const step1 = build({ ...options, messages: [SYSTEM, user('看看 a.txt 和 src 目录')] })
  assert.deepEqual(step1.json.input, [
    { type: 'additional_tools', role: 'developer', tools: FUNCTION_TOOLS },
    developer('You are DSH.'),
    userInput('看看 a.txt 和 src 目录'),
  ])
  assert.equal('tools' in step1.json, false)
  assert.equal(step1.json.tool_choice, 'auto')
  assert.equal(step1.json.parallel_tool_calls, false)

  // 模型并行调用两个工具
  const turn1 = await translate([fixture('chatgpt-parallel-tools.sse')])
  assert.equal(turn1.error, undefined)
  checkChunks(turn1.chunks)
  const assistant1 = assistantFrom(turn1.chunks)
  assert.deepEqual(assistant1.content.filter(block => block.type === 'tool-call').map(block => block.id), ['call_x', 'call_y'])
  assert.deepEqual(assemble(turn1.chunks).finish, { kind: 'tool-calls' })
  const encrypted1 = assistant1.source.replayState.response.items[0].encrypted_content
  assert.match(encrypted1, /^gAAAAABcgpar/)

  // 第二步：DSH 按完成顺序交回两个结果（先 y 后 x），之后一条回合中途的 system 增量
  const delta = system('The following replaces the earlier instructions from working-directory. cwd=/tmp')
  const history2 = [SYSTEM, user('看看 a.txt 和 src 目录'), assistant1, toolResult('call_y', 'a.txt b.txt'), toolResult('call_x', 'hello'), delta]
  const step2 = build({ ...options, messages: history2 })
  assert.deepEqual(step2.json.input, [
    { type: 'additional_tools', role: 'developer', tools: FUNCTION_TOOLS },
    developer('You are DSH.'),
    userInput('看看 a.txt 和 src 目录'),
    { type: 'reasoning', id: 'rs_cg_p', summary: [{ type: 'summary_text', text: 'Two lookups, run them together.' }], encrypted_content: encrypted1 },
    { type: 'message', id: 'msg_cg_c', role: 'assistant', content: [{ type: 'output_text', text: "I'll check both." }], phase: 'commentary' },
    { type: 'function_call', id: 'fc_cg_x', call_id: 'call_x', name: 'read_file', arguments: '{"path":"a.txt"}' },
    { type: 'function_call', id: 'fc_cg_y', call_id: 'call_y', name: 'list_dir', arguments: '{"dir":"src"}' },
    { type: 'function_call_output', call_id: 'call_y', output: 'a.txt b.txt' },
    { type: 'function_call_output', call_id: 'call_x', output: 'hello' },
    // 增量原位变 developer，不合进开头（合进去会改写缓存前缀）
    developer('The following replaces the earlier instructions from working-directory. cwd=/tmp'),
  ])
  // 回放的条目不带 status，不带推理正文
  assert.equal(JSON.stringify(step2.json.input).includes('"status"'), false)
  assert.equal(JSON.stringify(step2.json.input).includes('reasoning_text'), false)

  // 模型给出最终回答（带密文的推理 + 一句话）
  const turn2 = await translate([fixture('chatgpt-reasoning-text.sse')])
  checkChunks(turn2.chunks)
  const assistant2 = assistantFrom(turn2.chunks)
  assert.deepEqual(assistant2.content, [{ type: 'reasoning', text: '先看需求。\n\n再回答。' }, { type: 'text', text: '答案是 42。' }])

  // 第三步：用户追问。两次回答的推理都在原位，条目 id 带回；前缀稳定
  const step3 = build({ ...options, messages: [...history2, assistant2, user('谢谢')] })
  assert.deepEqual(step3.json.input.slice(0, step2.json.input.length), step2.json.input)
  assert.deepEqual(step3.json.input.slice(step2.json.input.length), [
    { type: 'reasoning', id: 'rs_cg_1', summary: [{ type: 'summary_text', text: '先看需求。' }, { type: 'summary_text', text: '再回答。' }], encrypted_content: assistant2.source.replayState.response.items[0].encrypted_content },
    { type: 'message', id: 'msg_cg_2', role: 'assistant', content: [{ type: 'output_text', text: '答案是 42。' }], phase: 'final_answer' },
    userInput('谢谢'),
  ])
  assert.equal(step3.json.prompt_cache_key, 'session-tools')
})

test('请求：回放规则——换了账号或模型只丢推理、条目 id 照留；线路或版本不对整份不用；调用缺了不回放推理；文字对不上骨架时退回简单排法；缺结果补 aborted；重复结果留最后一条', async () => {
  const turn = await translate([fixture('chatgpt-parallel-tools.sse')])
  const assistant = assistantFrom(turn.chunks)
  const results = [toolResult('call_x', 'a'), toolResult('call_y', 'b')]
  const kinds = (/** @type {any[]} */ input) => input.map(item => item.type + (item.id === undefined ? '' : '#' + item.id))

  // 同账号、同模型：推理在
  assert.deepEqual(kinds(build({ messages: [user('q'), assistant, ...results] }).json.input).slice(1, 5), ['reasoning#rs_cg_p', 'message#msg_cg_c', 'function_call#fc_cg_x', 'function_call#fc_cg_y'])
  // 换了账号（D5 全局切号）：推理不回放，消息与调用的 id 照带
  const otherAccount = build({ messages: [user('q'), assistant, ...results] }, { accountKey: 'acct-2' }).json.input
  assert.deepEqual(kinds(otherAccount).slice(1, 4), ['message#msg_cg_c', 'function_call#fc_cg_x', 'function_call#fc_cg_y'])
  // 换了模型：同样只丢推理
  const otherRow = FALLBACK_MODELS.find(row => row.id === 'gpt-6.1-sol')
  const otherModel = build({ model: 'gpt-6.1-sol', messages: [user('q'), assistant, ...results] }, { model: otherRow }).json.input
  assert.equal(otherModel.some((/** @type {any} */ item) => item.type === 'reasoning'), false)
  assert.equal(otherModel.filter((/** @type {any} */ item) => item.type === 'function_call').length, 2)
  // 线路或版本对不上：不是本线路的 replayState，整份不用（不带任何 id，不回放推理）
  for (const replayState of [
    { response: { ...assistant.source.replayState.response, wire: 'siwc' } },
    { response: { ...assistant.source.replayState.response, v: 99 } },
    { response: { v: 1, model: 'gpt-6.2-sol', items: [], calls: [] } },
  ]) {
    const foreign = { ...assistant, source: { ...assistant.source, replayState } }
    assert.deepEqual(build({ messages: [user('q'), foreign, ...results] }).json.input.slice(1, 4), [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: "I'll check both." }] },
      { type: 'function_call', call_id: 'call_x', name: 'read_file', arguments: '{"path":"a.txt"}' },
      { type: 'function_call', call_id: 'call_y', name: 'list_dir', arguments: '{"dir":"src"}' },
    ])
  }
  // 调用缺了一个（推理绑定在它后面的调用上）：推理不回放；缺的那个结果补 aborted；重复的结果留最后一条
  const withoutY = { ...assistant, content: assistant.content.filter(block => block.type !== 'tool-call' || block.id !== 'call_y') }
  assert.equal(build({ messages: [user('q'), withoutY, toolResult('call_x', 'x')] }).json.input.some((/** @type {any} */ item) => item.type === 'reasoning'), false)
  const kept = build({ messages: [user('q'), assistant, toolResult('call_x', 'one'), toolResult('call_x', 'two')] }).json.input
  assert.deepEqual(kept.slice(-2), [
    { type: 'function_call_output', call_id: 'call_x', output: 'two' },
    { type: 'function_call_output', call_id: 'call_y', output: 'aborted' },
  ])
  // DSH 里的文字与骨架对不上（条数或长度变了）：推理照骨架，文字合成一条不带 id，调用照 DSH 的顺序（带 id）
  const edited = { ...assistant, content: assistant.content.map(block => block.type === 'text' ? { ...block, text: 'edited text' } : block) }
  assert.deepEqual(build({ messages: [user('q'), edited, ...results] }).json.input.slice(1, 5), [
    { type: 'reasoning', id: 'rs_cg_p', summary: [{ type: 'summary_text', text: 'Two lookups, run them together.' }], encrypted_content: assistant.source.replayState.response.items[0].encrypted_content },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'edited text' }] },
    { type: 'function_call', id: 'fc_cg_x', call_id: 'call_x', name: 'read_file', arguments: '{"path":"a.txt"}' },
    { type: 'function_call', id: 'fc_cg_y', call_id: 'call_y', name: 'list_dir', arguments: '{"dir":"src"}' },
  ])
  // 只剩摘要、没有密文的推理条目不回放；坏的工具参数换成 {}
  const summaryOnly = { ...assistant, content: assistant.content.map(block => block.type === 'tool-call' && block.id === 'call_x' ? { ...block, arguments: '{"path":' } : block),
    source: { ...assistant.source, replayState: { response: { ...assistant.source.replayState.response, items: [{ type: 'reasoning', id: 'rs_s', summary: [] }, ...assistant.source.replayState.response.items.slice(1)] } } } }
  const summaryInput = build({ messages: [user('q'), summaryOnly, ...results] }).json.input
  assert.equal(summaryInput.some((/** @type {any} */ item) => item.type === 'reasoning'), false)
  assert.equal(summaryInput.find((/** @type {any} */ item) => item.call_id === 'call_x' && item.type === 'function_call').arguments, '{}')
  // 别家模型留下的助手消息（没有 replayState）：一条消息带全部文字段
  const plain = { role: 'assistant', content: [{ type: 'text', text: 'one' }, { type: 'reasoning', text: 'hidden' }, { type: 'text', text: 'two' }], source: { kind: 'model', provider: 'deepseek', model: 'x' } }
  assert.deepEqual(build({ messages: [user('q'), plain] }).json.input[1], { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'one' }, { type: 'output_text', text: 'two' }] })
})

test('推理只有密文、没有摘要（/compact 实测那种：用量里有推理 token，回答里没有可见的推理）：内容只有一个文字块，带密文的推理条目照样进 replayState，下一步原样回放；有没有 purpose 都一样', async () => {
  // 照 Codex 的 HTTP SSE：推理条目在 output_item.done 里定稿（summary 是空的、带密文），response.completed 的 output 是空的。
  const turn = await translate([encoder.encode([
    'data: {"type":"response.created","response":{"id":"resp_c","status":"in_progress","output":[]}}',
    'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning","id":"rs_c","summary":[]}}',
    'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"reasoning","id":"rs_c","summary":[],"encrypted_content":"gAAAAABcompact"}}',
    'data: {"type":"response.output_item.added","output_index":1,"item":{"type":"message","id":"msg_c","role":"assistant","content":[]}}',
    'data: {"type":"response.output_text.delta","item_id":"msg_c","output_index":1,"content_index":0,"delta":"Summary of the session."}',
    'data: {"type":"response.output_item.done","output_index":1,"item":{"type":"message","id":"msg_c","role":"assistant","phase":"final_answer","content":[{"type":"output_text","text":"Summary of the session."}]}}',
    'data: {"type":"response.completed","response":{"id":"resp_c","status":"completed","output":[],"usage":{"input_tokens":8724,"output_tokens":244,"output_tokens_details":{"reasoning_tokens":46},"total_tokens":8968}}}',
  ].join('\n\n') + '\n\n')])
  assert.equal(turn.error, undefined)
  checkChunks(turn.chunks)
  const assistant = assistantFrom(turn.chunks)
  // DSH 看到的内容：一个文字块，没有推理块（没有可见的推理文字可给）。DSH 的 compaction/summary 只存这些块，不存 replayState。
  assert.deepEqual(assistant.content, [{ type: 'text', text: 'Summary of the session.' }])
  assert.equal(turn.chunks.find((chunk) => chunk.type === 'usage').usage.reasoningTokens, 46)
  // 密文推理没有丢：在 finish 的 replayState 里，排在消息前面。
  assert.deepEqual(assistant.source.replayState.response.items, [
    { type: 'reasoning', id: 'rs_c', summary: [], encrypted_content: 'gAAAAABcompact' },
    { type: 'message', id: 'msg_c', phase: 'final_answer', n: 'Summary of the session.'.length },
  ])
  // 普通的下一步（不带 purpose）与标题请求（带 purpose）回放的是同一份：推理带着密文与条目 id 原样回去。
  for (const purpose of [undefined, 'session-title', 'compaction']) {
    const next = build({ messages: [user('q'), assistant, user('more')], ...(purpose === undefined ? {} : { purpose }) }).json.input
    assert.deepEqual(next.slice(1, 3), [
      { type: 'reasoning', id: 'rs_c', summary: [], encrypted_content: 'gAAAAABcompact' },
      { type: 'message', id: 'msg_c', role: 'assistant', content: [{ type: 'output_text', text: 'Summary of the session.' }], phase: 'final_answer' },
    ], String(purpose))
  }
})

test('请求：system 的位置——开头连续的 system 与一次性 system 合成第一条 developer；中途的增量原位；空的跳过；空的用户消息整条不发', () => {
  const request = build({
    system: '  one-shot system  ',
    messages: [
      SYSTEM,
      system('second head section'),
      { role: 'system', content: [{ type: 'text', text: '   ' }], source: { kind: 'system-prompt' } },
      user('第一问'),
      { role: 'developer', content: [{ type: 'tool-addition', toolName: 'read_file' }, { type: 'text', text: '  developer note  ' }], source: { kind: 'developer' } },
      system(''),
      { role: 'user', content: [], source: { kind: 'retry' } },
      { role: 'user', content: [{ type: 'text', text: '' }], source: { kind: 'user' } },
      user('第二问'),
    ],
  })
  assert.deepEqual(request.json.input, [
    developer('one-shot system\n\nYou are DSH.\n\nsecond head section'),
    userInput('第一问'),
    developer('developer note'),
    userInput('第二问'),
  ])
  // 没有任何 system：不发 developer 消息
  assert.deepEqual(build({ messages: [user('x')] }).json.input, [userInput('x')])
  assert.throws(() => build({ messages: [{ role: 'system', content: [{ type: 'image', attachment: {} }], source: {} }] }), { code: 'UNSUPPORTED_CONTENT' })
  assert.throws(() => build({ messages: [{ role: 'critic', content: [], source: {} }] }), { code: 'UNSUPPORTED_CONTENT' })
  assert.throws(() => build({ messages: [{ role: 'user', content: [{ type: 'file', attachment: {} }], source: {} }] }), { code: 'UNSUPPORTED_CONTENT' })
})

test('请求：非 lite 模型用顶层 tools、并行调用、不带 reasoning.context；没有工具时不发 additional_tools 也不并行', () => {
  const top = build({ model: 'gpt-5.5', messages: [SYSTEM, user('x')], tools: TOOLS }, { model: ROW_TOP })
  assert.deepEqual(top.json.input, [developer('You are DSH.'), userInput('x')])
  assert.deepEqual(top.json.tools, FUNCTION_TOOLS)
  assert.equal(top.json.parallel_tool_calls, true)
  assert.deepEqual(top.json.reasoning, { effort: 'medium', summary: 'auto' })
  const none = build({ messages: [user('x')], tools: [] })
  assert.equal(none.json.input.some((/** @type {any} */ item) => item.type === 'additional_tools'), false)
  assert.equal(none.json.parallel_tool_calls, false)
  // 只有 id 的行：不是 lite（Codex 的缺省），没有档位，摘要照发
  const bare = build({ messages: [user('x')], tools: TOOLS }, { model: { id: 'gpt-x' } })
  assert.equal(bare.json.model, 'gpt-x')
  assert.deepEqual(bare.json.reasoning, { summary: 'auto' })
  assert.deepEqual(bare.json.tools, FUNCTION_TOOLS)
  // 目录说不收摘要参数：不发 summary
  assert.deepEqual(build({ messages: [user('x')] }, { model: { ...ROW, reasoningSummaries: false } }).json.reasoning, { effort: 'low', context: 'all_turns' })
  // 工具没写参数：补一个空对象模式
  assert.deepEqual(build({ messages: [user('x')], tools: [{ name: 'now', description: 'time' }] }).json.input[0].tools, [{ type: 'function', name: 'now', description: 'time', parameters: { type: 'object', properties: {} }, strict: false }])
})

test('请求：stop 报 UNSUPPORTED_OPTION；档位必须在目录里；会话 id 截到 64；坏基地址、坏版本、缺令牌与账号 id；错误里不带令牌', () => {
  assert.throws(() => build({ messages: [user('x')], stop: ['END'] }), { code: 'UNSUPPORTED_OPTION' })
  assert.doesNotThrow(() => build({ messages: [user('x')], stop: [] }))
  assert.throws(() => build({ messages: [user('x')], reasoningEffort: 'ultra' }), { code: 'UNSUPPORTED_REASONING_EFFORT' })
  assert.throws(() => build({ messages: [user('x')], reasoningEffort: 'minimal' }), { code: 'UNSUPPORTED_REASONING_EFFORT' })
  assert.throws(() => build({ messages: [user('x')], reasoningEffort: 'high' }, { model: { id: 'no-efforts' } }), { code: 'UNSUPPORTED_REASONING_EFFORT' })
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) assert.equal(build({ messages: [user('x')], reasoningEffort: effort }).json.reasoning.effort, effort)
  const long = 'session-' + 'a'.repeat(80)
  const truncated = build({ messages: [user('x')], sessionId: long })
  assert.equal(truncated.json.prompt_cache_key, long.slice(0, 64))
  assert.equal(truncated.headers['session-id'], long.slice(0, 64))
  assert.equal(sessionValue('has space'), undefined)
  const noSession = build({ messages: [user('x')], sessionId: 'bad\nid' })
  assert.equal('prompt_cache_key' in noSession.json, false)
  assert.equal('session-id' in noSession.headers, false)
  for (const bad of ['http://chatgpt.com/backend-api', 'https://chatgpt.com.evil.example/backend-api', 'https://api.openai.com/v1', 'https://chatgpt.com:8443/backend-api', 'https://u:p@chatgpt.com/backend-api', 'https://chatgpt.com/backend-api?x=1', 'http://10.0.0.1/x', 'not a url', 'https://127.0.0.1/x']) {
    assert.throws(() => validateBaseUrl(bad), { code: 'INVALID_CONFIG' }, bad)
  }
  assert.equal(validateBaseUrl('https://chatgpt.com/backend-api/'), 'https://chatgpt.com/backend-api')
  assert.equal(validateBaseUrl('http://127.0.0.1:9/backend-api'), 'http://127.0.0.1:9/backend-api')
  assert.equal(build({ messages: [user('x')] }, { baseUrl: 'http://localhost:9/backend-api' }).url, 'http://localhost:9/backend-api/codex/responses')
  for (const clientVersion of ['0.172', 'forge-1.0.0', '1.2.3-beta']) assert.throws(() => build({ messages: [] }, { clientVersion }), { code: 'INVALID_CONFIG' })
  assert.equal(build({ messages: [] }, { clientVersion: '0.180.1' }).headers.version, '0.180.1')
  // 不给版本时发内置底线：一个真实发布过的 Codex CLI 版本号，不是本插件自己的版本号（User-Agent 里才是本插件的版本）。
  assert.equal(CODEX_BASELINE_VERSION, '0.172.0')
  assert.equal(build({ messages: [] }).headers.version, CODEX_BASELINE_VERSION)
  for (const accessToken of ['', 'has space', 'line\nbreak', undefined]) {
    assert.throws(() => buildRequest({ accessToken, accountId: ACCOUNT, model: ROW, options: { messages: [] } }), (/** @type {any} */ error) => {
      assert.equal(error.code, 'MISSING_CREDENTIAL')
      assert.equal(String(error.message).includes('space'), false)
      return true
    })
  }
  for (const accountId of ['', undefined, 'a b', 'x'.repeat(201)]) {
    assert.throws(() => buildRequest({ accessToken: TOKEN, accountId, model: ROW, options: { messages: [] } }), (/** @type {any} */ error) => error.code === 'MISSING_CREDENTIAL' && !String(error.message).includes(TOKEN))
  }
  assert.throws(() => buildRequest({ accessToken: TOKEN, accountId: ACCOUNT, model: {}, options: { messages: [] } }), { code: 'INVALID_CONFIG' })
  assert.throws(() => buildRequest({ accessToken: TOKEN, accountId: ACCOUNT, model: ROW, options: /** @type {any} */ ({}) }), { code: 'INVALID_REQUEST' })
  // User-Agent 的几种平台
  assert.equal(userAgent('darwin', '24.1.0', 'arm64'), `forge_subscription/${PLUGIN_VERSION} (macos 24.1.0; arm64)`)
  assert.equal(userAgent('linux', '6.8.0', 'arm64'), `forge_subscription/${PLUGIN_VERSION} (linux 6.8.0; aarch64)`)
  assert.equal(userAgent('win32', 'bad\nrelease', 'ia32'), `forge_subscription/${PLUGIN_VERSION} (windows unknown; x86)`)
})

test('请求：图片要有解析器才发；已移出的图片换成占位文字；工具结果里的图片跟在文字后面', () => {
  const image = { type: 'image', attachment: { attachmentId: 'att-1', name: 'cat.png', mediaType: 'image/png' } }
  const messages = [{ role: 'user', content: [{ type: 'text', text: '看图' }, image], source: { kind: 'user' } }]
  assert.throws(() => build({ messages }), { code: 'UNSUPPORTED_CONTENT' })
  /** @param {any} block */
  const resolveImage = (block) => block.offloaded ? undefined : { type: 'url', url: 'data:image/png;base64,AAAA' }
  assert.deepEqual(build({ messages }, { resolveImage }).json.input, [{ type: 'message', role: 'user', content: [
    { type: 'input_text', text: '看图' },
    { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
  ] }])
  assert.deepEqual(build({ messages: [{ role: 'user', content: [{ ...image, offloaded: true }], source: { kind: 'user' } }] }).json.input, [userInput('[image omitted from this request: cat.png]')])
  const tool = build({ messages: [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'shot', arguments: '{}' }], source: { kind: 'model', provider: 'forge-chatgpt-codex', model: 'gpt-6.2-sol' } },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'screenshot' }, image], source: { kind: 'tool', callId: 'c1' } },
  ] }, { resolveImage })
  assert.deepEqual(tool.json.input.at(-1), { type: 'function_call_output', call_id: 'c1', output: [
    { type: 'input_text', text: 'screenshot' },
    { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
  ] })
})

// ── 流 → DSH 块 ─────────────────────────────────────────────────────────────

test('夹具：每个 chatgpt-*.sse 在各种切法下块序列都合规，结果与整块读入一致', async () => {
  assert.ok(FIXTURE_NAMES.length >= 11, FIXTURE_NAMES.join(','))
  for (const name of FIXTURE_NAMES) {
    const bytes = fixture(name)
    const whole = await translate(split(bytes, 'whole'))
    checkChunks(whole.chunks)
    const expected = snapshot(whole)
    for (const how of SPLITS.slice(1)) {
      const result = await translate(split(bytes, how))
      checkChunks(result.chunks)
      assert.equal(snapshot(result), expected, `${name} 按 ${how} 切开后结果不同`)
    }
  }
})

test('夹具：文字、推理加文字、并行调用、终止输出与 response.done、当作通知的 error 事件', async () => {
  const text = await translate([fixture('chatgpt-text.sse')])
  assert.equal(text.error, undefined)
  const textAssembled = assemble(text.chunks)
  assert.deepEqual(textAssembled.blocks(), [{ type: 'text', text: '你好，世界 🌏 ChatGPT 的回答\n第二行 done' }])
  assert.deepEqual(textAssembled.usage, { inputTokens: 56, outputTokens: 12, cacheReadTokens: 64, reasoningTokens: 0, totalTokens: 132 })
  assert.deepEqual(textAssembled.replayState, { response: { v: 1, wire: 'codex', accountKey: 'acct-1', model: 'gpt-6.2-sol', items: [{ type: 'message', id: 'msg_cg_text', phase: 'final_answer', n: 29 }], calls: [] } })
  // usage 在 finish 之前，finish 是最后一个
  assert.deepEqual(text.chunks.slice(-2).map(chunk => chunk.type), ['usage', 'finish'])

  const reasoning = assemble((await translate([fixture('chatgpt-reasoning-text.sse')])).chunks)
  assert.deepEqual(reasoning.usage, { inputTokens: 200, outputTokens: 40, cacheReadTokens: 0, reasoningTokens: 28, totalTokens: 240 })
  assert.deepEqual(reasoning.replayState.response.items.map((/** @type {any} */ item) => item.type), ['reasoning', 'message'])

  const parallel = assemble((await translate([fixture('chatgpt-parallel-tools.sse')])).chunks)
  assert.deepEqual(parallel.blocks().map((/** @type {any} */ block) => block.type), ['reasoning', 'text', 'tool-call', 'tool-call'])
  assert.deepEqual(parallel.replayState.response.items.map((/** @type {any} */ item) => item.type + ':' + (item.id ?? '')), ['reasoning:rs_cg_p', 'message:msg_cg_c', 'function_call:fc_cg_x', 'function_call:fc_cg_y'])
  assert.deepEqual(parallel.replayState.response.calls, ['call_x', 'call_y'])

  // 没有 output_item.done、增量不带位置、终止事件是 response.done：条目从终止输出里取，只在那里出现的工具调用另开新块
  const done = await translate([fixture('chatgpt-completed-output.sse')])
  assert.equal(done.error, undefined)
  const doneAssembled = assemble(done.chunks)
  assert.deepEqual(doneAssembled.blocks(), [
    { type: 'text', text: 'Let me look.' },
    { type: 'tool-call', id: 'call_d', name: 'read_file', arguments: '{"path":"README.md"}' },
  ])
  assert.deepEqual(doneAssembled.finish, { kind: 'tool-calls' })

  // 认不出的 error 事件当作通知：回答照常完成
  const notice = await translate([fixture('chatgpt-error-notice.sse')])
  assert.equal(notice.error, undefined)
  assert.deepEqual(assemble(notice.chunks).blocks(), [{ type: 'text', text: 'Still fine.' }])
  // 通知之后流断了：STREAM_CLOSED 的说明里带上它（已抹掉令牌）
  const cutNotice = await translate([encoder.encode([
    'data: {"type":"response.created","response":{"id":"r"}}',
    'data: ' + JSON.stringify({ type: 'error', error: { code: 'heads_up', message: 'upstream hiccup for ' + TOKEN } }),
    'data: {"type":"response.output_text.delta","output_index":0,"delta":"par"}',
  ].join('\n\n') + '\n\n')], { secrets: [TOKEN] })
  assert.equal(cutNotice.error?.code, 'STREAM_CLOSED')
  assert.match(cutNotice.error.message, /heads_up: upstream hiccup/)
  assert.equal(cutNotice.error.message.includes(TOKEN), false)
})

test('夹具：失败、截断、断流、错误信封、用量上限、内容过滤', async () => {
  const failed = await translate([fixture('chatgpt-failed.sse')])
  assert.equal(failed.error?.code, 'SERVER')
  assert.ok(failed.error instanceof ChatgptWireError && failed.error instanceof ResponsesWireError)
  assert.equal(failed.error.name, 'ChatgptWireError')
  assert.equal(failed.error.failure.code, 'SERVER')

  const incomplete = await translate([fixture('chatgpt-incomplete.sse')])
  assert.equal(incomplete.error, undefined)
  assert.deepEqual(assemble(incomplete.chunks).finish, { kind: 'max-tokens' })
  assert.deepEqual(assemble(incomplete.chunks).blocks(), [{ type: 'text', text: 'The answer is' }])

  const cut = await translate([fixture('chatgpt-cut.sse')])
  assert.equal(cut.error?.code, 'STREAM_CLOSED')
  assert.deepEqual(cut.chunks.map(chunk => chunk.type), ['block-start', 'text-delta'])

  const envelope = await translate([fixture('chatgpt-error-envelope.sse')])
  assert.equal(envelope.error?.code, 'CONTEXT_WINDOW_EXCEEDED')

  const limit = await translate([fixture('chatgpt-usage-limit.sse')])
  assert.equal(limit.error?.code, 'ACCOUNT_QUOTA')
  // 真实的重置时刻，不截到 120 秒
  assert.equal(limit.error.failure.providerRetryAfterMs, RESETS_AT * 1000 - NOW)
  assert.match(limit.error.message, /plus 套餐，5 小时窗口/)
  assert.match(limit.error.message, /约 3 小时 12 分钟后重置（2026-11-25T10:34:49\.000Z）/)

  const filtered = await translate([fixture('chatgpt-content-filter.sse')])
  assert.equal(filtered.error?.code, 'CONTENT_REFUSED')
  // 失败之前用量照交（DSH 照样记账）
  assert.deepEqual(filtered.chunks.at(-1), { type: 'usage', usage: { inputTokens: 15, outputTokens: 2, cacheReadTokens: 0, totalTokens: 17 } })
})

test('流：incomplete 的各种原因——interrupted 不算答完（出了完整工具调用照 tool-calls 收尾，否则同别的原因）；别的原因没出内容是 SERVER、出了内容是 STREAM_CLOSED；终止前的 [DONE]；坏帧', async () => {
  /** @param {string} reason @param {boolean} withText @param {{ call?: 'done' | 'half' }} [extra] */
  const incomplete = (reason, withText, extra = {}) => encoder.encode([
    'data: {"type":"response.created","response":{"id":"r"}}',
    ...(withText ? ['data: {"type":"response.output_text.delta","output_index":0,"delta":"partial"}', 'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"message","id":"m","phase":"commentary","content":[{"type":"output_text","text":"partial"}]}}'] : []),
    ...(extra.call === undefined ? [] : ['data: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc1","call_id":"c1","name":"ls","arguments":""}}']),
    ...(extra.call === 'done' ? ['data: {"type":"response.output_item.done","output_index":1,"item":{"type":"function_call","id":"fc1","call_id":"c1","name":"ls","arguments":"{}"}}'] : []),
    'data: ' + JSON.stringify({ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason }, output: [] } }),
  ].join('\n\n') + '\n\n')
  // Codex 把 interrupted 当作 end_turn:false：记下已出的条目、再采样。只有文字（常是一句 commentary）时不能让 DSH 就此结束这一回合。
  const interrupted = await translate([incomplete('interrupted', true)])
  assert.equal(interrupted.error?.code, 'STREAM_CLOSED')
  assert.equal(interrupted.chunks.some((chunk) => chunk.type === 'finish'), false)
  assert.equal((await translate([incomplete('interrupted', false)])).error?.code, 'SERVER')
  // 出了完整的工具调用：tool-calls 收尾，DSH 执行之后本来就会再采样（与 Codex 的再采样等价）
  const withCall = await translate([incomplete('interrupted', true, { call: 'done' })])
  assert.equal(withCall.error, undefined)
  assert.deepEqual(assemble(withCall.chunks).finish, { kind: 'tool-calls' })
  assert.deepEqual(assemble(withCall.chunks).blocks().map((/** @type {any} */ block) => block.type), ['text', 'tool-call'])
  // 半截的工具调用（流里开了、定稿里没有）：不交给 DSH 执行，按出过内容算
  assert.equal((await translate([incomplete('interrupted', true, { call: 'half' })])).error?.code, 'STREAM_CLOSED')
  // completed 带 end_turn:false、只有文字：照常 stop（实测清单第 21 项看它出不出现）
  const endTurnFalse = await translate([encoder.encode([
    'data: {"type":"response.output_text.delta","output_index":0,"delta":"ok"}',
    'data: {"type":"response.completed","response":{"status":"completed","end_turn":false,"output":[{"type":"message","id":"m","content":[{"type":"output_text","text":"ok"}]}]}}',
  ].join('\n\n') + '\n\n')])
  assert.deepEqual(assemble(endTurnFalse.chunks).finish, { kind: 'stop' })
  assert.equal((await translate([incomplete('max_time_limit', false)])).error?.code, 'SERVER')
  assert.equal((await translate([incomplete('max_time_limit', true)])).error?.code, 'STREAM_CLOSED')
  const weird = await translate([incomplete('<script>alert(1)</script>', false)])
  assert.equal(weird.error?.code, 'SERVER')
  assert.equal(weird.error.message.includes('<script>'), false)
  assert.equal((await translate([encoder.encode('data: {"type":"response.created"}\n\ndata: [DONE]\n\n')])).error?.code, 'STREAM_CLOSED')
  assert.equal((await translate([encoder.encode('data: {not json\n\n')])).error?.code, 'MALFORMED_RESPONSE')
  assert.equal((await translate([encoder.encode('data: [1,2]\n\n')])).error?.code, 'MALFORMED_RESPONSE')
  // 只有一个空回答
  assert.equal((await translate([encoder.encode('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n')])).error?.code, 'EMPTY_RESPONSE')
  // 流里开了、定稿里没有的工具调用：不交给 DSH 执行
  const orphan = await translate([encoder.encode([
    'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc1","call_id":"c1","name":"rm","arguments":""}}',
    'data: {"type":"response.function_call_arguments.delta","output_index":0,"item_id":"fc1","delta":"{\\"pa"}',
    'data: {"type":"response.completed","response":{"status":"completed","output":[]}}',
  ].join('\n\n') + '\n\n')])
  assert.equal(orphan.error?.code, 'MALFORMED_RESPONSE')
  // 推理密文只在终止输出里（Azure 那样）：补进 replayState
  const backfill = await translate([encoder.encode([
    'data: {"type":"response.reasoning_summary_text.delta","item_id":"rs","output_index":0,"summary_index":0,"delta":"think"}',
    'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"reasoning","id":"rs","summary":[{"type":"summary_text","text":"think"}]}}',
    'data: {"type":"response.output_text.delta","item_id":"m","output_index":1,"delta":"ok"}',
    'data: {"type":"response.output_item.done","output_index":1,"item":{"type":"message","id":"m","content":[{"type":"output_text","text":"ok"}]}}',
    'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"reasoning","id":"rs","summary":[{"type":"summary_text","text":"think"}],"encrypted_content":"gAAAAABlate"},{"type":"message","id":"m","content":[{"type":"output_text","text":"ok"}]}]}}',
  ].join('\n\n') + '\n\n')])
  assert.equal(backfill.error, undefined)
  assert.equal(assemble(backfill.chunks).replayState.response.items[0].encrypted_content, 'gAAAAABlate')
})

test('用量：缓存命中与缓存写入都从输入里扣出，DSH 计量收得下；总数对不上时按输入加输出', () => {
  const both = mapUsage({ input_tokens: 1000, input_tokens_details: { cached_tokens: 600, cache_write_tokens: 300 }, output_tokens: 50, total_tokens: 1050 })
  assert.deepEqual(both, { inputTokens: 100, outputTokens: 50, cacheReadTokens: 600, cacheWriteTokens: 300, totalTokens: 1050 })
  assert.ok(meterAccepts(both))
  const odd = mapUsage({ input_tokens: 10, output_tokens: 5, total_tokens: 3, input_tokens_details: null, output_tokens_details: { reasoning_tokens: 9 } })
  assert.deepEqual(odd, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, totalTokens: 15 })
  assert.ok(meterAccepts(odd))
  assert.equal(mapUsage({ input_tokens: 'x', output_tokens: 1 }), undefined)
  assert.equal(mapUsage(null), undefined)
})

// ── 错误表 ──────────────────────────────────────────────────────────────────

test('错误表：HTTP 状态与错误码逐行', () => {
  /** @param {number} status @param {unknown} body @param {Record<string, string>} [headers] @param {Record<string, unknown>} [context] */
  const map = (status, body, headers = {}, context = {}) => mapHttpError(status, new Headers(headers), typeof body === 'string' ? body : JSON.stringify(body), [TOKEN], { now: NOW, ...context })
  const usage = { error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', plan_type: 'pro', resets_at: RESETS_AT, limit_window_minutes: 10080 } }
  /** @type {Array<[string, number, unknown, string, Record<string, string>?, Record<string, unknown>?, ((failure: any) => void)?]>} */
  const rows = [
    ['401 任意体', 401, { detail: 'Unauthorized' }, 'AUTH'],
    ['429 用量上限：真实重置时刻（7 天窗口、pro）', 429, usage, 'ACCOUNT_QUOTA', {}, {}, (f) => {
      assert.equal(f.providerRetryAfterMs, RESETS_AT * 1000 - NOW)
      assert.match(f.message, /pro 套餐，一周窗口/)
      assert.match(f.message, /后重置/)
    }],
    ['429 用量上限：没有重置时刻', 429, { error: { type: 'usage_limit_reached', plan_type: 'plus' } }, 'ACCOUNT_QUOTA', {}, {}, (f) => {
      assert.equal(f.providerRetryAfterMs, undefined)
      assert.match(f.message, /没有说何时重置/)
    }],
    ['429 用量上限：重置时刻很远，封顶 8 天', 429, { error: { type: 'usage_limit_reached', resets_at: RESETS_AT + 30 * 86400 } }, 'ACCOUNT_QUOTA', {}, {}, (f) => assert.equal(f.providerRetryAfterMs, 8 * 86400_000)],
    ['429 用量上限：重置时刻已过', 429, { error: { type: 'usage_limit_reached', resets_at: Math.floor(NOW / 1000) - 60 } }, 'ACCOUNT_QUOTA', {}, {}, (f) => {
      assert.equal(f.providerRetryAfterMs, undefined)
      assert.match(f.message, /已过/)
    }],
    ['429 套餐不含', 429, { error: { type: 'usage_not_included' } }, 'PLAN_NOT_ELIGIBLE'],
    ['429 insufficient_quota（type）', 429, { error: { type: 'insufficient_quota' } }, 'ACCOUNT_QUOTA'],
    ['429 credit_balance_exhausted', 429, { error: { code: 'credit_balance_exhausted' } }, 'ACCOUNT_QUOTA'],
    ['429 organization_usage_limit_exceeded', 429, { error: { code: 'organization_usage_limit_exceeded' } }, 'ACCOUNT_QUOTA'],
    ['429 rate_limit_exceeded：try again in', 429, { error: { code: 'rate_limit_exceeded', message: 'Rate limit reached. Please try again in 1.5s.' } }, 'RATE_LIMIT', {}, {}, (f) => assert.equal(f.providerRetryAfterMs, 1500)],
    ['429 slow_down 与 Retry-After（头优先）', 429, { error: { code: 'slow_down', message: 'try again in 20s' } }, 'RATE_LIMIT', { 'retry-after': '7' }, {}, (f) => assert.equal(f.providerRetryAfterMs, 7000)],
    ['429 其它：Retry-After 封顶 120 秒', 429, { error: { message: 'Too many' } }, 'RATE_LIMIT', { 'retry-after': '900' }, {}, (f) => assert.equal(f.providerRetryAfterMs, 120_000)],
    ['429 要求不要重试', 429, {}, 'HTTP_429', { 'x-should-retry': 'false' }],
    ['403 工作区（detail.code）', 403, { detail: { code: 'invalid_workspace_selected', message: 'Pick another workspace' } }, 'HTTP_403', {}, {}, (f) => assert.match(f.message, /工作区/)],
    ['403 工作区（error.code）', 403, { error: { code: 'codex_workspace_access_denied' } }, 'HTTP_403', {}, {}, (f) => assert.match(f.message, /工作区/)],
    ['403 Cloudflare 拦截页', 403, '<!DOCTYPE html><html><body>Sorry, you have been blocked</body></html>', 'HTTP_403', {}, {}, (f) => {
      assert.match(f.message, /Cloudflare/)
      assert.equal(f.message.includes('blocked'), false)
    }],
    ['403 其它', 403, { detail: 'Forbidden region' }, 'HTTP_403'],
    ['400 上下文超长（码）', 400, { error: { code: 'context_length_exceeded', message: 'too long' } }, 'CONTEXT_WINDOW_EXCEEDED'],
    ['400 上下文超长（措辞）', 400, { error: { message: "This model's maximum context length is 272000 tokens" } }, 'CONTEXT_WINDOW_EXCEEDED'],
    ['400 content_policy_violation', 400, { error: { code: 'content_policy_violation' } }, 'CONTENT_REFUSED'],
    ['400 invalid_prompt', 400, { error: { code: 'invalid_prompt', message: 'Invalid prompt' } }, 'CONTENT_REFUSED'],
    ['400 cyber_policy', 400, { error: { code: 'cyber_policy' } }, 'CONTENT_REFUSED'],
    ['400 bio_policy', 400, { error: { code: 'bio_policy' } }, 'CONTENT_REFUSED'],
    ['404 model_not_found', 404, { error: { code: 'model_not_found', message: 'The model gpt-9 does not exist' } }, 'UNKNOWN_MODEL'],
    ['403 model_not_found', 403, { error: { code: 'model_not_found' } }, 'UNKNOWN_MODEL'],
    ['404 说到 model', 404, { detail: 'model not found' }, 'UNKNOWN_MODEL'],
    ['400 推理密文不兼容', 400, { error: { message: 'Could not decrypt encrypted_content for this organization' } }, 'INVALID_REPLAY_STATE'],
    ['413 体积超限 → 交给压缩', 413, 'Payload Too Large', 'CONTEXT_WINDOW_EXCEEDED'],
    ['400 {"detail":"Bad Request"}（单独看）', 400, { detail: 'Bad Request' }, 'HTTP_400', {}, {}, (f) => assert.notEqual(f.code, 'CONTEXT_WINDOW_EXCEEDED')],
    ['400 其它', 400, { error: { message: 'Unsupported parameter: stop', param: 'stop' } }, 'HTTP_400'],
    ['503 体积截断（发出的体 ≥ 上限）', 503, 'upstream connect error or disconnect/reset before headers. reset reason: overflow', 'CONTEXT_WINDOW_EXCEEDED', {}, { sentBytes: 950 * 1024, limitBytes: MAX_COMPRESSED_BYTES }],
    ['503 同样的话但体很小 → 服务端问题', 503, 'upstream connect error or disconnect/reset before headers. reset reason: overflow', 'SERVER', {}, { sentBytes: 2048, limitBytes: MAX_COMPRESSED_BYTES }],
    ['503 server_is_overloaded', 503, { error: { code: 'server_is_overloaded' } }, 'SERVER', { 'retry-after': '3' }, {}, (f) => assert.equal(f.providerRetryAfterMs, 3000)],
    ['503 policy_capacity_unavailable', 503, { error: { code: 'policy_capacity_unavailable' } }, 'SERVER'],
    ['503 subscription_sharing_usage_unavailable', 503, { error: { code: 'subscription_sharing_usage_unavailable' } }, 'SERVER'],
    ['500 带 Retry-After', 500, 'oops', 'SERVER', { 'retry-after': '2' }, {}, (f) => assert.equal(f.providerRetryAfterMs, 2000)],
    ['525 TLS 握手失败不重试', 525, '', 'HTTP_525'],
    ['502 要求不要重试', 502, '', 'HTTP_502', { 'x-should-retry': 'false' }],
    ['418 意外状态', 418, 'teapot', 'HTTP_418'],
    ['302 意外状态', 302, '', 'HTTP_302'],
  ]
  for (const [name, status, body, code, headers, context, check] of rows) {
    const failure = map(status, body, headers, context)
    assert.equal(failure.code, code, name)
    assert.equal(failure.status, status, name)
    assert.equal(JSON.stringify(failure).includes(TOKEN), false, name)
    check?.(failure)
  }
  // 请求追踪 id；令牌回显先抹掉再截短
  const traced = map(500, { error: { message: 'x'.repeat(300) + ' ' + TOKEN } }, { 'x-request-id': 'req_123' })
  assert.equal(traced.requestId, 'req_123')
  assert.equal(traced.message.includes(TOKEN.slice(0, 20)), false)
  assert.equal(map(500, '', { 'cf-ray': '8f00aa-SJC' }).requestId, '8f00aa-SJC')
  // DSH 只信自有数据属性 code 与 failure 相互一致的错误
  const error = ChatgptWireError.fromFailure(map(401, ''))
  assert.deepEqual(Object.getOwnPropertyDescriptor(error, 'code'), { value: 'AUTH', enumerable: true, writable: false, configurable: false })
  assert.equal(Object.isFrozen(error.failure), true)
  assert.equal(error.failure.code, error.code)
  assert.equal(durationText(59_000), '约 1 分钟')
  assert.equal(durationText(2 * 3600_000), '约 2 小时')
  assert.equal(durationText(26 * 3600_000 + 60_000), '约 1 天 2 小时')
})

test('错误表：流里的错误（response.failed、error 事件、错误信封）逐行；认不出的 error 事件只是通知', () => {
  /** @type {Array<[unknown, string]>} */
  const rows = [
    [{ type: 'usage_limit_reached', plan_type: 'plus', resets_at: RESETS_AT, limit_window_minutes: 300 }, 'ACCOUNT_QUOTA'],
    [{ code: 'usage_not_included' }, 'PLAN_NOT_ELIGIBLE'],
    [{ code: 'insufficient_quota' }, 'ACCOUNT_QUOTA'],
    [{ code: 'credit_balance_exhausted' }, 'ACCOUNT_QUOTA'],
    [{ code: 'context_length_exceeded' }, 'CONTEXT_WINDOW_EXCEEDED'],
    [{ code: 'x', message: 'Your input exceeds the context window of this model' }, 'CONTEXT_WINDOW_EXCEEDED'],
    [{ code: 'invalid_prompt' }, 'CONTENT_REFUSED'],
    [{ code: 'content_policy_violation' }, 'CONTENT_REFUSED'],
    [{ code: 'cyber_policy' }, 'CONTENT_REFUSED'],
    [{ code: 'bio_policy' }, 'CONTENT_REFUSED'],
    [{ code: 'model_not_found' }, 'UNKNOWN_MODEL'],
    [{ code: 'rate_limit_exceeded', message: 'Please try again in 28ms' }, 'RATE_LIMIT'],
    [{ code: 'slow_down' }, 'RATE_LIMIT'],
    [{ code: 'server_is_overloaded' }, 'SERVER'],
    [{ code: 'policy_capacity_unavailable' }, 'SERVER'],
    [{ code: 'something_new', message: 'Unexpected failure' }, 'SERVER'],
    [{ message: 'Could not parse encrypted_content' }, 'INVALID_REPLAY_STATE'],
  ]
  for (const [error, code] of rows) {
    const failure = mapStreamError({ type: 'response.failed', response: { error } }, [TOKEN], { now: NOW })
    assert.equal(failure.code, code, JSON.stringify(error))
    assert.equal(mapStreamError({ type: 'error', error }, [TOKEN], { now: NOW }).code, code, JSON.stringify(error))
    assert.equal(mapStreamError(error, [TOKEN], { now: NOW }).code, code, '没有 type 的 ' + JSON.stringify(error))
  }
  assert.equal(mapStreamError({ error: { code: 'rate_limit_exceeded', message: 'Please try again in 28ms' } }).providerRetryAfterMs, 28)
  assert.equal(mapStreamError({ error: { type: 'usage_limit_reached', resets_at: RESETS_AT } }, [], { now: NOW }).providerRetryAfterMs, RESETS_AT * 1000 - NOW)
  // 公开接口的扁平写法（code 在顶层）也认
  assert.equal(mapStreamError({ type: 'error', code: 'context_length_exceeded', message: 'too long' }).code, 'CONTEXT_WINDOW_EXCEEDED')
  // 回显的令牌抹掉
  assert.equal(mapStreamError({ error: { code: 'server_is_overloaded', message: 'busy for ' + TOKEN } }, [TOKEN]).message.includes(TOKEN), false)
  // error 事件：认得的码算失败，认不出的（以及没有码的）当作通知
  assert.equal(errorEvent({ type: 'error', error: { code: 'server_is_overloaded' } })?.code, 'SERVER')
  assert.equal(errorEvent({ type: 'error', code: 'context_length_exceeded' })?.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(errorEvent({ type: 'error', error: { code: 'heads_up', message: 'fyi' } }), undefined)
  assert.equal(errorEvent({ type: 'error', message: 'no code' }), undefined)
})

// ── streamTurn：zstd、体积预检、一次重发 ───────────────────────────────────

/** 未压缩约 bytes 字节、压得很小的一份历史（重复文字）。 @param {number} bytes */
function bigRequest(bytes) {
  const text = '这是一段会重复很多次的历史。'.repeat(Math.ceil(bytes / 42))
  return buildRequest({ accessToken: TOKEN, accountId: ACCOUNT, model: ROW, options: { sessionId: 'session-big', messages: [SYSTEM, user(text.slice(0, Math.ceil(bytes / 3)))] } })
}

const BAD_REQUEST = '{"detail":"Bad Request"}'

test('zstd 400：未压缩体 > 128 KiB、< 900 KiB → 不压缩重发一次；第一次的响应体与连接先收掉；两次响应头都交给 onResponseHeaders', async () => {
  const request = bigRequest(200 * 1024)
  assert.ok(Buffer.byteLength(request.body) > 131_072 && Buffer.byteLength(request.body) < MAX_COMPRESSED_BYTES)
  const first = fakeBody([encoder.encode(BAD_REQUEST)])
  const second = fakeBody([fixture('chatgpt-text.sse')])
  let attempt = 0
  const { fetch, calls } = fakeFetch(() => (++attempt === 1 ? responseOf(first.stream, 400, { 'content-type': 'application/json', server: 'cloudflare' }) : responseOf(second.stream)))
  /** @type {number[]} */
  const seen = []
  const caller = new AbortController()
  const result = await collect(streamTurn({ fetch, request, signal: caller.signal, onResponseHeaders: (status) => seen.push(status) }))
  assert.equal(result.error, undefined)
  assert.deepEqual(assemble(result.chunks).blocks(), [{ type: 'text', text: '你好，世界 🌏 ChatGPT 的回答\n第二行 done' }])
  assert.equal(calls.length, 2)
  assert.equal(calls[0].init.headers['content-encoding'], 'zstd')
  assert.equal(unzstd(calls[0].init.body), request.body)
  assert.equal('content-encoding' in calls[1].init.headers, false)
  assert.equal(calls[1].init.body, request.body)
  assert.notEqual(calls[0].init.signal, calls[1].init.signal, '每次上游请求一个自己的 AbortController')
  assert.equal(calls[0].init.signal.aborted, true, '发第二次之前第一次的请求已收掉')
  assert.deepEqual(seen, [400, 200])
  assert.equal(listeners(caller.signal), 0)
})

test('zstd 400：未压缩体 ≥ 900 KiB → 换 zstd 1 级重发；第二次仍是它 → HTTP_400，不当上下文超限；条件不全不重发', async () => {
  const huge = bigRequest(1100 * 1024)
  assert.ok(Buffer.byteLength(huge.body) >= MAX_COMPRESSED_BYTES)
  const twice = fakeFetch(() => responseOf(encoder.encode(BAD_REQUEST), 400, { 'content-type': 'application/json' }))
  const result = await collect(streamTurn({ fetch: twice.fetch, request: huge }))
  assert.equal(result.error?.code, 'HTTP_400')
  assert.equal(result.error.failure.status, 400)
  assert.equal(twice.calls.length, 2, '只重发一次')
  for (const call of twice.calls) {
    assert.equal(call.init.headers['content-encoding'], 'zstd')
    assert.equal(unzstd(call.init.body), huge.body)
  }
  assert.notDeepEqual(Buffer.from(twice.calls[0].init.body), Buffer.from(twice.calls[1].init.body), '第二次换了压缩级别')

  // 未压缩体不到 128 KiB：不是那个 bug，不重发
  const small = fakeFetch(() => responseOf(encoder.encode(BAD_REQUEST), 400))
  assert.equal((await collect(streamTurn({ fetch: small.fetch, request: bigRequest(8 * 1024) }))).error?.code, 'HTTP_400')
  assert.equal(small.calls.length, 1)
  // 别的 400 体：不重发
  for (const body of ['{"detail":"Bad Request","extra":1}', '{"error":{"message":"Bad Request"}}', 'Bad Request', '{"detail":"Bad request"}']) {
    const other = fakeFetch(() => responseOf(encoder.encode(body), 400))
    await collect(streamTurn({ fetch: other.fetch, request: bigRequest(200 * 1024) }))
    assert.equal(other.calls.length, 1, body)
  }
  assert.equal(isZstdBadRequest(' {"detail" : "Bad Request"} '), true)
  assert.equal(isZstdBadRequest('{"detail":"Bad Request","x":1}'), false)
})

test('zstd 400：两次请求之间取消——不发第二次、监听摘掉；第二次等响应头时取消——两次的连接都收掉', async () => {
  const request = bigRequest(200 * 1024)
  // 第一次的响应头一到就取消
  const caller = new AbortController()
  const between = fakeFetch(() => responseOf(encoder.encode(BAD_REQUEST), 400))
  /** @type {unknown[]} */
  const reports = []
  const result = await collect(streamTurn({ fetch: between.fetch, request, signal: caller.signal, onResponseHeaders: () => caller.abort(), report: (error) => reports.push(error) }))
  assert.equal(result.error?.code, 'ABORTED')
  assert.equal(between.calls.length, 1)
  assert.equal(listeners(caller.signal), 0)
  assert.equal(liveTurns(), 0)
  assert.deepEqual(reports, [], '响应体因为我们自己的中止而出错，再取消拿回同一个原因，不算收尾失败')
  // 同样的时机、换成真的会因中止而出错的响应体（undici 的样子）：也不报
  /** @type {typeof fetch} */
  const erroring = async (_url, init) => {
    const stream = new ReadableStream({ start(controller) { init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true }) } })
    return responseOf(stream, 400)
  }
  const again = new AbortController()
  assert.equal((await collect(streamTurn({ fetch: erroring, request, signal: again.signal, onResponseHeaders: () => again.abort(), report: (error) => reports.push(error) }))).error?.code, 'ABORTED')
  assert.deepEqual(reports, [])

  // 第二次一直不给响应头，期间取消
  const later = new AbortController()
  /** @type {AbortSignal[]} */
  const signals = []
  /** @type {typeof fetch} */
  const hanging = async (_url, init) => {
    signals.push(/** @type {AbortSignal} */ (init?.signal))
    if (signals.length === 1) return responseOf(encoder.encode(BAD_REQUEST), 400)
    return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }))
  }
  const waiting = collect(streamTurn({ fetch: hanging, request, signal: later.signal }))
  while (signals.length < 2) await new Promise(resolve => setTimeout(resolve, 5))
  later.abort()
  assert.equal((await waiting).error?.code, 'ABORTED')
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true])
  assert.equal(listeners(later.signal), 0)
})

test('体积预检：压缩后 ≥ 上限不发请求，直接给 CONTEXT_WINDOW_EXCEEDED（让 DSH 先压缩会话）', async () => {
  // 随机字节的 base64 几乎压不动
  const noise = randomBytes(1000 * 1024).toString('base64')
  const request = buildRequest({ accessToken: TOKEN, accountId: ACCOUNT, model: ROW, options: { messages: [user(noise)] } })
  const { fetch, calls } = fakeFetch(() => { throw new Error('不该发请求') })
  const caller = new AbortController()
  const result = await collect(streamTurn({ fetch, request, signal: caller.signal }))
  assert.equal(result.error?.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.match(result.error.message, /KiB/)
  assert.equal(calls.length, 0)
  assert.equal(listeners(caller.signal), 0)
  // 上限可以配置
  const small = await collect(streamTurn({ fetch, request: bigRequest(64 * 1024), maxCompressedBytes: 64 }))
  assert.equal(small.error?.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(calls.length, 0)
  // 压缩时调用方已经走了：以取消为准
  const leaving = new AbortController()
  const pending = collect(streamTurn({ fetch, request, signal: leaving.signal }))
  leaving.abort()
  assert.equal((await pending).error?.code, 'ABORTED')
  assert.equal(calls.length, 0)
  assert.equal(liveTurns(), 0)
})

// ── streamTurn：资源与各种退出 ──────────────────────────────────────────────

const REQUEST = buildRequest({ accessToken: TOKEN, accountId: ACCOUNT, model: ROW, options: { messages: [user('hi')] } })

/** 开头三帧：created 和两段文字增量；之后上游再也不交东西（配 endless 用）。 */
const OPENING = [
  'data: {"type":"response.created","response":{"id":"r"}}\n\n',
  'data: {"type":"response.output_text.delta","item_id":"m","output_index":0,"delta":"一段"}\n\n',
  'data: {"type":"response.output_text.delta","item_id":"m","output_index":0,"delta":"文字"}\n\n',
].map(frame => encoder.encode(frame))

/** 文字块之后，终止事件在自己的块里，后面还挂着一段不读的尾巴（这样正常结束时也要取消读取器）。 */
function textTurnChunks() {
  const text = new TextDecoder().decode(fixture('chatgpt-text.sse'))
  return [...text.split(/(?<=\n\n)/).map(part => encoder.encode(part)), encoder.encode(': trailing comment\n\n')]
}

test('streamTurn：正常读完——读取器取消、请求中止、监听摘掉、还握着资源的回合数回到 0', async () => {
  const body = fakeBody(textTurnChunks())
  const { fetch, calls } = fakeFetch(() => responseOf(body.stream))
  const caller = new AbortController()
  /** @type {any[]} */
  const reports = []
  const result = await collect(streamTurn({ fetch, request: REQUEST, signal: caller.signal, report: (error, step) => reports.push([step, error]) }))
  assert.equal(result.error, undefined)
  assert.equal(result.chunks.at(-1).type, 'finish')
  assert.equal(calls[0].init.signal.aborted, true)
  assert.equal(body.record.cancelled, true, '尾巴没读，读取器被取消')
  assert.equal(listeners(caller.signal), 0)
  assert.deepEqual(reports, [])
  assert.equal(liveTurns(), 0)
})

test('streamTurn：没有中间队列——下游要一个块才往上游拉一次', async () => {
  const frames = [encoder.encode('data: {"type":"response.created"}\n\n')]
  for (let i = 0; i < 100; i++) frames.push(encoder.encode(`data: {"type":"response.output_text.delta","output_index":0,"delta":"w${i} "}\n\n`))
  const body = fakeBody(frames, { endless: true })
  const { fetch } = fakeFetch(() => responseOf(body.stream))
  const iterator = streamTurn({ fetch, request: REQUEST })[Symbol.asyncIterator]()
  for (let i = 0; i < 4; i++) await iterator.next()
  assert.equal(body.record.pulls, 4)
  await iterator.return(undefined)
  assert.equal(body.record.cancelled, true)
  assert.equal(liveTurns(), 0)
})

test('streamTurn：break、return()、消费方抛错、流内错误帧四种退出都收尾', async () => {
  const caller = new AbortController()
  const body = fakeBody(textTurnChunks())
  const { fetch, calls } = fakeFetch(() => responseOf(body.stream))
  for await (const chunk of streamTurn({ fetch, request: REQUEST, signal: caller.signal })) if (chunk.type === 'text-delta') break
  assert.equal(body.record.cancelled, true)
  assert.equal(calls[0].init.signal.aborted, true)

  const body2 = fakeBody(textTurnChunks())
  const iterator = streamTurn({ fetch: fakeFetch(() => responseOf(body2.stream)).fetch, request: REQUEST, signal: caller.signal })[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).value.type, 'block-start')
  assert.deepEqual(await iterator.return(undefined), { done: true, value: undefined })
  assert.equal(body2.record.cancelled, true)

  const body3 = fakeBody(textTurnChunks())
  await assert.rejects(async () => {
    for await (const chunk of streamTurn({ fetch: fakeFetch(() => responseOf(body3.stream)).fetch, request: REQUEST, signal: caller.signal })) {
      if (chunk.type === 'text-delta') throw new Error('消费方出错')
    }
  }, /消费方出错/)
  assert.equal(body3.record.cancelled, true)

  const errorBody = fakeBody([...split(fixture('chatgpt-failed.sse'), 'whole'), encoder.encode('data: {"type":"response.output_text.delta","delta":"after"}\n\n')])
  const failed = await collect(streamTurn({ fetch: fakeFetch(() => responseOf(errorBody.stream)).fetch, request: REQUEST, signal: caller.signal }))
  assert.equal(failed.error?.code, 'SERVER')
  assert.equal(errorBody.record.cancelled, true)
  assert.equal(listeners(caller.signal), 0)
  assert.equal(liveTurns(), 0)
})

test('streamTurn：取消——流到一半、等响应头时、开始前就已取消', async () => {
  const caller = new AbortController()
  const body = fakeBody(OPENING, { endless: true })
  const { fetch, calls } = fakeFetch(() => responseOf(body.stream))
  const iterator = streamTurn({ fetch, request: REQUEST, signal: caller.signal })[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).value.type, 'block-start')
  await iterator.next()
  /** @type {Promise<any>} */
  let pending = iterator.next()
  for (let i = 0; i < 20; i++) {
    const step = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve('waiting'), 5))])
    if (step === 'waiting') break
    pending = iterator.next()
  }
  caller.abort(new Error('用户点了停止'))
  await assert.rejects(pending, (/** @type {any} */ error) => error.code === 'ABORTED' && error.failure.code === 'ABORTED')
  assert.equal(body.record.cancelled, true)
  assert.equal(calls[0].init.signal.aborted, true)
  assert.equal(listeners(caller.signal), 0)
  assert.deepEqual(await iterator.next(), { done: true, value: undefined })

  const early = new AbortController()
  /** @type {AbortSignal | undefined} */
  let fetchSignal
  /** @type {typeof globalThis.fetch} */
  const hanging = (_url, init) => new Promise((_resolve, reject) => {
    fetchSignal = /** @type {AbortSignal} */ (init?.signal)
    fetchSignal.addEventListener('abort', () => reject(fetchSignal?.reason), { once: true })
  })
  const waiting = collect(streamTurn({ fetch: hanging, request: REQUEST, signal: early.signal }))
  while (fetchSignal === undefined) await new Promise(resolve => setTimeout(resolve, 2))
  assert.equal(listeners(early.signal), 1, '调用方信号上只有我们加的一个监听')
  early.abort()
  assert.equal((await waiting).error?.code, 'ABORTED')
  assert.equal(fetchSignal?.aborted, true)
  assert.equal(listeners(early.signal), 0)

  const { fetch: neverCalled, calls: none } = fakeFetch(() => { throw new Error('不该发请求') })
  assert.equal((await collect(streamTurn({ fetch: neverCalled, request: REQUEST, signal: AbortSignal.abort() }))).error?.code, 'ABORTED')
  assert.equal(none.length, 0)
  assert.equal(liveTurns(), 0)
})

test('streamTurn：401 在第一个块之前以 AUTH 抛出；错误体按上限读、剩下的取消；错误体停住时按状态码给出；连接失败是 TRANSPORT', async () => {
  const unauthorized = await collect(streamTurn({ fetch: fakeFetch(() => responseOf(encoder.encode('{"detail":"Could not validate ' + TOKEN + '"}'), 401, { 'content-type': 'application/json' })).fetch, request: REQUEST }))
  assert.equal(unauthorized.chunks.length, 0)
  assert.equal(unauthorized.error?.code, 'AUTH')
  assert.equal(unauthorized.error.failure.status, 401)
  assert.equal((unauthorized.error.message + JSON.stringify(unauthorized.error.failure)).includes(TOKEN), false)

  let pulls = 0
  let cancelled = false
  const endless = new ReadableStream({ pull(controller) { pulls++; controller.enqueue(new Uint8Array(16 * 1024).fill(0x61)) }, cancel() { cancelled = true } }, { highWaterMark: 0 })
  const server = await collect(streamTurn({ fetch: fakeFetch(() => responseOf(endless, 500, { 'content-type': 'text/plain' })).fetch, request: REQUEST }))
  assert.equal(server.error?.code, 'SERVER')
  assert.ok(pulls <= 5, `只读了 ${pulls} 块`)
  assert.equal(cancelled, true)
  assert.ok(server.error.message.length < 400)

  // 错误体发了一半就停住：最多等错误体时限，然后按状态码给出（429 的重置时刻还在）
  const stalled = fakeBody([encoder.encode('{"error":{"type":"usage_limit_reached","resets_at":' + RESETS_AT + '}')], { endless: true })
  const started = Date.now()
  const limited = await collect(streamTurn({ fetch: fakeFetch(() => responseOf(stalled.stream, 429)).fetch, request: REQUEST, idleTimeoutMs: 60_000, errorBodyTimeoutMs: 80, now: () => NOW }))
  assert.ok(Date.now() - started < 2000)
  assert.equal(limited.error?.code, 'RATE_LIMIT', '体不完整（不是 JSON）时只能按 429 限流处理')
  assert.equal(stalled.record.cancelled, true)

  const refused = await collect(streamTurn({ fetch: async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }) }, request: REQUEST }))
  assert.equal(refused.error?.code, 'TRANSPORT')
  assert.match(refused.error.message, /ECONNREFUSED/)
  assert.equal(liveTurns(), 0)
})

test('streamTurn：200 不看 Content-Type（直连的 SSE 可能不带）；读完一个事件都没有时，JSON 错误体按错误给出，网页不往外倒', async () => {
  for (const contentType of ['text/event-stream; charset=utf-8', 'application/json', undefined]) {
    const response = new Response(fakeBody([fixture('chatgpt-text.sse')]).stream, { status: 200 })
    if (contentType === undefined) response.headers.delete('content-type')
    else response.headers.set('content-type', contentType)
    const result = await collect(streamTurn({ fetch: fakeFetch(() => response).fetch, request: REQUEST }))
    assert.equal(result.error, undefined, String(contentType))
  }
  const quota = await collect(streamTurn({ fetch: fakeFetch(() => responseOf(encoder.encode(JSON.stringify({ error: { type: 'usage_limit_reached', resets_at: RESETS_AT, message: 'limit for ' + TOKEN } })), 200, { 'content-type': 'application/json' })).fetch, request: REQUEST, now: () => NOW }))
  assert.equal(quota.error?.code, 'ACCOUNT_QUOTA')
  assert.equal(quota.error.failure.status, 200)
  assert.equal(quota.error.failure.providerRetryAfterMs, RESETS_AT * 1000 - NOW)
  assert.match(quota.error.message, /不是事件流/)
  assert.equal(quota.error.message.includes(TOKEN), false)
  const detail = await collect(streamTurn({ fetch: fakeFetch(() => responseOf(encoder.encode('{"detail":"Not allowed"}'), 200)).fetch, request: REQUEST }))
  assert.equal(detail.error?.code, 'SERVER')
  const page = await collect(streamTurn({ fetch: fakeFetch(() => responseOf(encoder.encode('<!DOCTYPE html><html>Just a moment...</html>'), 200, { 'content-type': 'text/html' })).fetch, request: REQUEST }))
  assert.equal(page.error?.code, 'MALFORMED_RESPONSE')
  assert.match(page.error.message, /text\/html/)
  assert.equal(page.error.message.includes('Just a moment'), false)
  assert.equal((await collect(streamTurn({ fetch: fakeFetch(() => new Response(null, { status: 200 })).fetch, request: REQUEST }))).error?.code, 'STREAM_CLOSED')
})

test('streamTurn：空闲超时——等响应头、一片沉默；Codex 的规矩：任何事件（包括进度事件）都算活着', async () => {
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

  const silent = fakeBody([encoder.encode('data: {"type":"response.created"}\n\n')], { endless: true })
  const quiet = await collect(streamTurn({ fetch: fakeFetch(() => responseOf(silent.stream)).fetch, request: REQUEST, idleTimeoutMs: 60 }))
  assert.equal(quiet.error?.code, 'TIMEOUT')
  assert.equal(silent.record.cancelled, true)

  // 每 10 毫秒一帧 response.in_progress：120 毫秒的时限从不到点，直到我们自己取消
  let cancelled = false
  const beating = new ReadableStream({
    pull(controller) {
      return new Promise(resolve => setTimeout(() => { if (!cancelled) controller.enqueue(encoder.encode('data: {"type":"response.in_progress"}\n\n')); resolve(undefined) }, 10))
    },
    cancel() { cancelled = true },
  }, { highWaterMark: 0 })
  const stop = new AbortController()
  const running = collect(streamTurn({ fetch: fakeFetch(() => responseOf(beating)).fetch, request: REQUEST, signal: stop.signal, idleTimeoutMs: 120 }))
  await new Promise(resolve => setTimeout(resolve, 400))
  stop.abort()
  assert.equal((await running).error?.code, 'ABORTED')
  assert.equal(cancelled, true)
  assert.equal(liveTurns(), 0)
})

test('streamTurn：收尾步骤失败要报出来，不吞；onResponseHeaders 出错只报告；同一个长期信号跑很多回合后没有残留监听', async () => {
  /** @type {any[]} */
  const reports = []
  const body = fakeBody(textTurnChunks(), { onCancel: () => { throw new Error('cancel 失败') } })
  const result = await collect(streamTurn({
    fetch: fakeFetch(() => responseOf(body.stream)).fetch,
    request: REQUEST,
    report: (error, step) => reports.push([step, /** @type {Error} */ (error).message]),
    onResponseHeaders: () => { throw new Error('读数坏了') },
  }))
  assert.equal(result.error, undefined)
  assert.deepEqual(reports, [['处理响应头', '读数坏了'], ['取消读取器', 'cancel 失败']])

  const shared = new AbortController()
  for (let i = 0; i < 50; i++) {
    const turn = fakeBody(textTurnChunks())
    const iterator = streamTurn({ fetch: fakeFetch(() => responseOf(turn.stream)).fetch, request: REQUEST, signal: shared.signal })
    if (i % 2 === 0) await collect(iterator)
    else for await (const _ of iterator) break
  }
  assert.equal(listeners(shared.signal), 0)
  assert.equal(liveTurns(), 0)
})

test('streamTurn：拿了第一块就丢下迭代器（既不 return 也不取消）——空闲时限一到，连接、计时器、监听都放掉，onHalt 被叫到', async () => {
  const caller = new AbortController()
  const body = fakeBody(OPENING, { endless: true })
  /** @type {string[]} */
  const halts = []
  const iterator = streamTurn({ fetch: fakeFetch(() => responseOf(body.stream)).fetch, request: REQUEST, signal: caller.signal, idleTimeoutMs: 50, onHalt: (kind) => halts.push(kind) })[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).value.type, 'block-start')
  assert.equal(liveTurns(), 1)
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.deepEqual(halts, ['timeout'])
  assert.equal(body.record.cancelled, true)
  assert.equal(listeners(caller.signal), 0)
  assert.equal(liveTurns(), 0)
})

// ── 额度 ────────────────────────────────────────────────────────────────────

test('额度：响应头——5h 与 weekly、别的额度族、点数、用尽标记；没有额度头就是 null', () => {
  const quota = quotaFromHeaders(new Headers({
    'x-codex-primary-used-percent': '12.5',
    'x-codex-primary-window-minutes': '300',
    'x-codex-primary-reset-at': String(RESETS_AT),
    'x-codex-secondary-used-percent': '100',
    'x-codex-secondary-window-minutes': '10080',
    'x-codex-secondary-reset-at': String(RESETS_AT + 86400),
    'x-codex-rate-limit-reached-type': 'rate_limit_reached',
    'x-codex-credits-has-credits': 'true',
    'x-codex-credits-unlimited': 'false',
    'x-codex-credits-balance': '9.99',
    'x-codex-other-primary-used-percent': '70',
    'x-codex-other-primary-window-minutes': '900',
    'x-codex-other-limit-name': 'GPT-6-Luna fast',
    'x-spark-primary-used-percent': '5',
  }))
  assert.deepEqual(quota, {
    windows: [
      { kind: '5h', usedPercent: 12.5, resetsAt: new Date(RESETS_AT * 1000).toISOString(), status: null },
      { kind: 'weekly', usedPercent: 100, resetsAt: new Date((RESETS_AT + 86400) * 1000).toISOString(), status: 'rejected' },
      { kind: 'rolling', scope: 'GPT-6-Luna fast', usedPercent: 70, resetsAt: null, status: null },
      { kind: 'unknown', scope: 'spark', usedPercent: 5, resetsAt: null, status: null },
    ],
    credits: { hasCredits: true, unlimited: false, balance: '9.99' },
    reachedType: 'rate_limit_reached',
  })
  // 读不到就是读不到：没有额度头、全是零、坏值
  assert.equal(quotaFromHeaders(new Headers({ 'content-type': 'text/event-stream' })), null)
  assert.equal(quotaFromHeaders(new Headers({ 'x-codex-primary-used-percent': '0', 'x-codex-primary-window-minutes': '0' })), null)
  assert.equal(quotaFromHeaders(new Headers({ 'x-codex-primary-used-percent': 'lots' })), null)
  assert.equal(quotaFromHeaders(null), null)
  // 普通对象也认；没有用尽类型时不替上游下结论
  assert.deepEqual(quotaFromHeaders({ 'X-Codex-Primary-Used-Percent': '100', 'x-codex-primary-window-minutes': '300' })?.windows, [{ kind: '5h', usedPercent: 100, resetsAt: null, status: null }])
  assert.deepEqual([windowKind(300), windowKind(10080), windowKind(43200), windowKind(60), windowKind(undefined)], [
    { kind: '5h' }, { kind: 'weekly' }, { kind: 'monthly' }, { kind: 'rolling', scope: '60 分钟' }, { kind: 'unknown' },
  ])
})

test('额度：wham/usage——主额度两个窗口、附加额度、点数、套餐；缺的字段就是缺', () => {
  const body = {
    plan_type: 'plus',
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_after_seconds: 3600, reset_at: RESETS_AT },
      secondary_window: { used_percent: 84, limit_window_seconds: 604800, reset_after_seconds: 0, reset_at: 0 },
    },
    additional_rate_limits: [{ limit_name: 'codex_other', metered_feature: 'codex_other', rate_limit: { allowed: true, limit_reached: true, primary_window: { used_percent: 100, limit_window_seconds: 900, reset_after_seconds: 120, reset_at: 0 } } }],
    credits: { has_credits: false, unlimited: false, balance: '0E-10' },
    rate_limit_reached_type: { type: 'workspace_member_credits_depleted' },
  }
  assert.deepEqual(parseUsage(body, { now: NOW }), {
    windows: [
      { kind: '5h', usedPercent: 42, resetsAt: new Date(RESETS_AT * 1000).toISOString(), status: null },
      { kind: 'weekly', usedPercent: 84, resetsAt: null, status: null },
      { kind: 'rolling', scope: 'codex_other', usedPercent: 100, resetsAt: new Date(NOW + 120_000).toISOString(), status: 'rejected' },
    ],
    plan: 'plus',
    credits: { hasCredits: false, unlimited: false, balance: '0E-10' },
    allowed: true,
    limitReached: false,
    reachedType: 'workspace_member_credits_depleted',
  })
  assert.deepEqual(parseUsage({ plan_type: 'unknown', rate_limit: null }), { windows: [] })
  assert.throws(() => parseUsage('nope'), { code: 'MALFORMED_RESPONSE' })
  assert.equal(quotaChanged({ windows: [{ kind: '5h', usedPercent: 10, resetsAt: null, status: null }] }, { windows: [{ kind: '5h', usedPercent: 10.6, resetsAt: null, status: null }] }), false)
  assert.equal(quotaChanged({ windows: [{ kind: '5h', usedPercent: 10, resetsAt: null, status: null }] }, { windows: [{ kind: '5h', usedPercent: 11, resetsAt: null, status: null }] }), true)
  const at = (/** @type {number} */ ms) => new Date(ms).toISOString()
  assert.equal(quotaChanged({ windows: [{ kind: '5h', usedPercent: 10, resetsAt: at(NOW), status: null }] }, { windows: [{ kind: '5h', usedPercent: 10, resetsAt: at(NOW + 5000), status: null }] }), false)
  assert.equal(quotaChanged({ windows: [{ kind: '5h', usedPercent: 10, resetsAt: at(NOW), status: null }] }, { windows: [{ kind: '5h', usedPercent: 10, resetsAt: at(NOW + 3600_000), status: null }] }), true)
  assert.equal(quotaChanged(null, { windows: [] }), false)
  assert.equal(quotaChanged(null, { windows: [{ kind: '5h', usedPercent: 0, resetsAt: null, status: null }] }), true)
})

/** 假的令牌来源：get 给当前的，refresh 给新的并记下被拒的那个。 */
function fakeAuth() {
  const record = { gets: 0, /** @type {string[]} */ refreshed: [] }
  let current = TOKEN
  /** @type {import('../providers/chatgpt/wire.js').AuthSource} */
  const auth = {
    async get() { record.gets++; return { accessToken: current, accountId: ACCOUNT } },
    async refresh(stale) { record.refreshed.push(stale); current = REFRESHED; return { accessToken: current, accountId: ACCOUNT } },
  }
  return { auth, record }
}

test('额度：fetchQuota 发对地址与头；401 换一次令牌重发；403 不刷新；令牌不出现在错误里', async () => {
  const { auth, record } = fakeAuth()
  let first = true
  const { fetch, calls } = fakeFetch(() => {
    if (first) { first = false; return responseOf(encoder.encode('{"detail":"token expired"}'), 401, { 'content-type': 'application/json' }) }
    return responseOf(encoder.encode(JSON.stringify({ plan_type: 'pro', rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 3, limit_window_seconds: 18000, reset_after_seconds: 10, reset_at: RESETS_AT } } })), 200, { 'content-type': 'application/json' })
  })
  const quota = await fetchQuota({ auth, fetch, now: () => NOW })
  assert.deepEqual(quota.windows, [{ kind: '5h', usedPercent: 3, resetsAt: new Date(RESETS_AT * 1000).toISOString(), status: null }])
  assert.equal(quota.plan, 'pro')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, 'https://chatgpt.com/backend-api/wham/usage')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.redirect, 'error')
  assert.deepEqual(calls[0].init.headers, chatgptHeaders({ accessToken: TOKEN, accountId: ACCOUNT }))
  assert.equal(calls[1].init.headers.authorization, 'Bearer ' + REFRESHED)
  assert.deepEqual(record.refreshed, [TOKEN])

  const forbidden = fakeAuth()
  const denied = fakeFetch(() => responseOf(encoder.encode(JSON.stringify({ error: { code: 'codex_workspace_access_denied', message: 'no for ' + TOKEN } })), 403))
  await assert.rejects(fetchQuota({ auth: forbidden.auth, fetch: denied.fetch }), (/** @type {any} */ error) => {
    assert.equal(error.code, 'HTTP_403')
    assert.equal(error.message.includes(TOKEN), false)
    return true
  })
  assert.deepEqual(forbidden.record.refreshed, [])
  assert.equal(denied.calls.length, 1)
  await assert.rejects(fetchQuota({ auth: fakeAuth().auth, fetch: fakeFetch(() => responseOf(encoder.encode('not json'), 200)).fetch }), { code: 'MALFORMED_RESPONSE' })
  await assert.rejects(fetchQuota({ auth: fakeAuth().auth, fetch: async () => { throw new TypeError('fetch failed') } }), { code: 'TRANSPORT' })
  await assert.rejects(fetchQuota({ auth: fakeAuth().auth, fetch: async () => responseOf('{}'), baseUrl: 'https://evil.example/backend-api' }), { code: 'INVALID_CONFIG' })
})

// ── 模型目录 ────────────────────────────────────────────────────────────────

const LIVE_MODELS = {
  models: [
    { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol', priority: 4, context_window: 500000, default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'max' }, { effort: 'low', description: 'Fast' }, { effort: 'ultra' }, { effort: 'medium' }, { effort: 'persistent' }], use_responses_lite: true, visibility: 'list' },
    { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', priority: 1, context_window: 500000, default_reasoning_level: 'low', supported_reasoning_levels: ['low', 'high', 'xhigh'], use_responses_lite: true, visibility: 'list', supports_reasoning_summary_parameter: true },
    { slug: 'codex-auto-review', display_name: 'Codex Auto Review', priority: 43, context_window: 272000, visibility: 'hide', use_responses_lite: true },
    { slug: 'gpt-5.5', display_name: 'GPT-5.5', priority: 13, context_window: 272000, default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'none' }], use_responses_lite: false, visibility: 'list' },
    { slug: 'broken', context_window: 0 },
    { display_name: 'no slug' },
  ],
}

test('目录：实时行按 priority 排、档位从低到高（别名与不认识的滤掉）、隐藏行留着但不列、lite 与上下文窗口照写', () => {
  const rows = parseModelList(LIVE_MODELS)
  assert.deepEqual(rows.map(row => row.id), ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-5.5', 'codex-auto-review'])
  const sol61 = /** @type {any} */ (rows[1])
  assert.deepEqual(sol61.reasoningEfforts, [{ value: 'low', description: 'Fast' }, { value: 'medium' }, { value: 'max' }])
  assert.equal(sol61.defaultReasoningEffort, 'low')
  assert.equal(sol61.lite, true)
  assert.equal(sol61.contextWindow, 500000)
  const gpt55 = /** @type {any} */ (rows[2])
  assert.deepEqual(gpt55.reasoningEfforts.map((/** @type {any} */ option) => option.value), ['none', 'medium'])
  assert.equal(gpt55.lite, false)
  assert.equal(rows[3].hidden, true)
  assert.deepEqual(rows.filter(listable).map(row => row.id), ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-5.5'])
  assert.throws(() => parseModelList({ models: [] }), { code: 'MALFORMED_RESPONSE' })
  assert.throws(() => parseModelList({ data: 'x' }), { code: 'MALFORMED_RESPONSE' })
  assert.throws(() => parseModelList(null), { code: 'MALFORMED_RESPONSE' })
  assert.deepEqual(EFFORT_ORDER, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  // DSH 的模型信息：档位升序、有显示名；不声明 defaultMaxTokens；只收文字
  const info = modelInfo('forge-chatgpt-codex', sol61)
  assert.deepEqual(info, {
    provider: 'forge-chatgpt-codex', id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', inputModalities: ['text'], context: { contextWindow: 500000 },
    reasoning: { efforts: [{ id: 'low', name: 'Low', description: 'Fast' }, { id: 'medium', name: 'Medium' }, { id: 'max', name: 'Max' }], defaultEffort: 'low' },
  })
  assert.equal('defaultMaxTokens' in info, false)
  assert.equal(modelInfo('r', { ...sol61, reasoningEfforts: [{ value: 'xhigh' }], defaultReasoningEffort: undefined }).reasoning?.efforts[0].name, 'Extra high')
})

test('目录：内置目录取自 Codex 的十个可见行（没有 gpt-5.5、没有隐藏模型），按套餐与客户端版本筛；套餐不知道就不按套餐筛', () => {
  assert.deepEqual(FALLBACK_MODELS.map(row => row.id), ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])
  for (const row of FALLBACK_MODELS) {
    assert.equal(row.fallback, true)
    assert.equal(row.lite, true)
    assert.deepEqual(row.reasoningEfforts.map(option => option.value), ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(row.contextWindow, row.id.startsWith('gpt-6.2-sol') || row.id.startsWith('gpt-6.1-') ? 500_000 : 272_000, row.id)
  }
  assert.equal(fallbackRows().length, 10)
  assert.equal(fallbackRows({ plan: 'unknown' }).length, 10)
  assert.deepEqual(fallbackRows({ plan: 'free' }).map(row => row.id), ['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])
  assert.deepEqual(fallbackRows({ plan: 'PROMAX' }).map(row => row.id), ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])
  assert.deepEqual(fallbackRows({ clientVersion: '0.154.9' }).map(row => row.id), ['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])
  // 按生效的 Codex 版本筛（和后端比的是同一个数）：低于 0.166.0 看不到 gpt-6.2；不给或形状不对就按内置底线 0.172.0（十行都在）。
  assert.deepEqual(fallbackRows({ clientVersion: '0.165.9' }).map(row => row.id), ['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])
  assert.equal(fallbackRows({ clientVersion: '0.166.0' }).length, 10)
  assert.equal(fallbackRows({ clientVersion: '0.180.1' }).length, 10)
  assert.equal(fallbackRows({ clientVersion: 'latest' }).length, 10)
  assert.deepEqual(fallbackRows({ clientVersion: '0.1.0' }), [])
  assert.deepEqual(fallbackRows({ plan: 'PROMAX', clientVersion: '0.154.9' }).map(row => row.id), ['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])
  assert.equal(compareVersions('0.172.0', '0.166.0') > 0, true)
  assert.equal(compareVersions('0.99.0', '0.144.0') < 0, true)
  assert.match(modelInfo('r', FALLBACK_MODELS[0]).description ?? '', /内置目录/)
})

test('目录：按账号缓存——发对地址与头、单飞、过期才重读、失败负缓存、401 换一次令牌、etag 变了提前重读、retain / forget', async () => {
  let now = 1_000_000
  let status = 200
  let etag = 'W/"v1"'
  const { fetch, calls } = fakeFetch(() => status === 200
    ? responseOf(encoder.encode(JSON.stringify(LIVE_MODELS)), 200, { 'content-type': 'application/json', etag })
    : responseOf(encoder.encode('{"error":{"message":"down"}}'), status))
  const catalog = createCatalog({ fetch, now: () => now })
  const { auth } = fakeAuth()
  const [a, b] = await Promise.all([catalog.rows('acct-1', auth), catalog.rows('acct-1', auth)])
  assert.equal(a, b)
  assert.equal(calls.length, 1, '同一账号同时只有一次请求')
  assert.equal(calls[0].url, 'https://chatgpt.com/backend-api/codex/models?client_version=0.172.0')
  assert.deepEqual(calls[0].init.headers, chatgptHeaders({ accessToken: TOKEN, accountId: ACCOUNT }))
  assert.equal(catalog.due('acct-1'), false)
  now += 60_000
  await catalog.rows('acct-1', auth)
  assert.equal(calls.length, 1, '五分钟内用缓存')
  // 推理响应头里的 X-Models-Etag：一样的不管，变了就提前重读
  catalog.noteEtag('acct-1', 'W/"v1"')
  assert.equal(catalog.due('acct-1'), false)
  catalog.noteEtag('acct-1', 'W/"v2"')
  assert.equal(catalog.due('acct-1'), true)
  etag = 'W/"v2"'
  await catalog.rows('acct-1', auth)
  assert.equal(calls.length, 2)
  assert.equal(catalog.due('acct-1'), false)
  // 过期后重读失败：负缓存一分钟，期间不再打上游；旧目录仍可 peek
  now += 6 * 60_000
  status = 503
  await assert.rejects(catalog.rows('acct-1', auth), { code: 'SERVER' })
  await assert.rejects(catalog.rows('acct-1', auth), { code: 'SERVER' })
  assert.equal(calls.length, 3)
  assert.equal(catalog.peek('acct-1')?.length, 4)
  now += 61_000
  status = 200
  await catalog.rows('acct-1', auth)
  assert.equal(calls.length, 4)
  // 401：换一次令牌重发
  const expired = fakeFetch((_url, init) => init.headers.authorization === 'Bearer ' + TOKEN ? responseOf('', 401) : responseOf(encoder.encode(JSON.stringify(LIVE_MODELS)), 200))
  const refreshing = fakeAuth()
  const fresh = createCatalog({ fetch: expired.fetch })
  assert.equal((await fresh.rows('acct-2', refreshing.auth)).length, 4)
  assert.deepEqual(refreshing.record.refreshed, [TOKEN])
  // 调用方取消只让自己离开
  const slow = createCatalog({ fetch: () => new Promise(resolve => setTimeout(() => resolve(responseOf(encoder.encode(JSON.stringify(LIVE_MODELS)), 200)), 30)) })
  const leaving = new AbortController()
  const waiting = slow.rows('acct-3', fakeAuth().auth, { signal: leaving.signal })
  leaving.abort(new Error('走了'))
  await assert.rejects(waiting, /走了/)
  assert.equal(listeners(leaving.signal), 0)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(slow.peek('acct-3')?.length, 4, '读取照常跑完、进了缓存')
  // retain / forget
  assert.equal(catalog.size(), 1)
  catalog.retain([])
  assert.equal(catalog.size(), 0)
  fresh.forget('acct-2')
  assert.equal(fresh.size(), 0)
  // 读到一半账号被移除（forget，或 retain 不再留它）：读回来的结果照样交给在等的人，但不写回缓存，已移除的账号不会回来。失败也一样。
  /** @type {Array<() => void>} */
  const gates = []
  const gated = createCatalog({ fetch: () => new Promise((resolve) => gates.push(() => resolve(responseOf(encoder.encode(JSON.stringify(LIVE_MODELS)), 200)))) })
  const inFlight = []
  for (let i = 0; i < 200; i++) {
    inFlight.push(gated.rows('removed-' + i, fakeAuth().auth))
    if (i % 2 === 0) gated.forget('removed-' + i)
  }
  gated.retain([])
  assert.equal(gated.size(), 0)
  for (let i = 0; i < 100 && gates.length < 200; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(gates.length, 200)
  for (const open of gates.splice(0)) open()
  assert.ok((await Promise.all(inFlight)).every((rows) => rows.length === 4))
  assert.equal(gated.size(), 0)
  assert.equal(gated.peek('removed-0'), undefined)
  const failing = createCatalog({ fetch: () => new Promise((resolve) => gates.push(() => resolve(responseOf(encoder.encode('{}'), 503)))) })
  const doomed = failing.rows('gone', fakeAuth().auth)
  failing.forget('gone')
  for (let i = 0; i < 100 && gates.length < 1; i++) await new Promise(resolve => setImmediate(resolve))
  gates.splice(0).forEach((open) => open())
  await assert.rejects(doomed, { code: 'SERVER' })
  assert.equal(failing.size(), 0, '失败的负缓存也不写回')
  assert.throws(() => createCatalog({ baseUrl: 'https://api.openai.com/v1' }), { code: 'INVALID_CONFIG' })
  assert.throws(() => createCatalog({ clientVersion: 'latest' }), { code: 'INVALID_CONFIG' })
})

test('目录：生效的 Codex 版本换了——旧版本读的那份不再新鲜、负缓存不再算数，下一次按新版本读（地址与 version 头是同一个数）；读到一半换了版本，等那一次落地再读，仍然一次一个', async () => {
  let now = 1_000_000
  let version = '0.172.0'
  /** @type {Array<() => void>} */
  const gates = []
  let gated = false
  let failing = false
  const { fetch, calls } = fakeFetch((url) => {
    if (failing) return responseOf(encoder.encode('{"error":{"message":"down"}}'), 503)
    const seen = new URL(url).searchParams.get('client_version')
    const body = { models: [...LIVE_MODELS.models, ...(seen === '0.180.0' ? [{ slug: 'gpt-7-sol', display_name: 'GPT-7-Sol', context_window: 600000, visibility: 'list', priority: 0 }] : [])] }
    const respond = () => responseOf(encoder.encode(JSON.stringify(body)), 200, { 'content-type': 'application/json' })
    return gated ? new Promise((resolve) => gates.push(() => resolve(respond()))) : respond()
  })
  const catalog = createCatalog({ fetch, now: () => now, clientVersion: () => version })
  const { auth } = fakeAuth()
  const urlOf = (/** @type {number} */ index) => new URL(calls[index].url).searchParams.get('client_version')
  assert.equal((await catalog.rows('acct-1', auth)).length, 4)
  assert.deepEqual([calls.length, urlOf(0), calls[0].init.headers.version], [1, '0.172.0', '0.172.0'])
  assert.equal(catalog.due('acct-1'), false)
  // 换了版本：缓存还在五分钟内也算到期；peek 仍给旧的那份；下一次读按新版本。
  version = '0.180.0'
  assert.equal(catalog.due('acct-1'), true)
  assert.equal(catalog.peek('acct-1')?.length, 4)
  const fresh = await catalog.rows('acct-1', auth)
  assert.deepEqual([calls.length, urlOf(1), calls[1].init.headers.version, fresh[0].id], [2, '0.180.0', '0.180.0', 'gpt-7-sol'])
  await catalog.rows('acct-1', auth)
  assert.equal(calls.length, 2, '新版本读过之后照常缓存')
  // 按某个版本记下的负缓存只对那个版本算数。
  failing = true
  now += 6 * 60_000
  await assert.rejects(catalog.rows('acct-1', auth), { code: 'SERVER' })
  await assert.rejects(catalog.rows('acct-1', auth), { code: 'SERVER' })
  assert.equal(calls.length, 3)
  failing = false
  version = '0.181.0'
  assert.equal(catalog.due('acct-1'), true)
  await catalog.rows('acct-1', auth)
  assert.deepEqual([calls.length, urlOf(3)], [4, '0.181.0'])
  // 读到一半换了版本：后来的人不加入旧版本的那一次，也不并行再发一个；等它落地后按新版本只读一次。
  gated = true
  now += 6 * 60_000
  const old = catalog.rows('acct-1', auth)
  for (let i = 0; i < 50 && gates.length < 1; i++) await new Promise(resolve => setImmediate(resolve))
  version = '0.182.0'
  const late = [catalog.rows('acct-1', auth), catalog.rows('acct-1', auth)]
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(gates.length, 1, '旧的那一次还没落地时不另发请求')
  gates.splice(0).forEach((open) => open())
  await old
  for (let i = 0; i < 50 && gates.length < 1; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(gates.length, 1, '落地之后只按新版本读一次')
  gates.splice(0).forEach((open) => open())
  const [x, y] = await Promise.all(late)
  assert.equal(x, y)
  assert.deepEqual([calls.length, urlOf(4), urlOf(5)], [6, '0.181.0', '0.182.0'])
  // 读到一半换了版本、账号又被移除：只交那一次的结果，不为已移除的账号按新版本再读。
  now += 6 * 60_000
  const doomed = catalog.rows('acct-1', auth)
  for (let i = 0; i < 50 && gates.length < 1; i++) await new Promise(resolve => setImmediate(resolve))
  version = '0.183.0'
  const after = catalog.rows('acct-1', auth)
  catalog.forget('acct-1')
  gates.splice(0).forEach((open) => open())
  assert.equal((await after).length, 4)
  await doomed
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual([calls.length, gates.length, catalog.size()], [7, 0, 0])
  // 版本函数给出的值形状不对：这一次读失败（不发请求），不抛同步异常。
  version = 'latest'
  await assert.rejects(catalog.rows('acct-9', auth), { code: 'INVALID_CONFIG' })
  assert.equal(calls.length, 7)
})

// ── providers/responses 的小件 ─────────────────────────────────────────────

test('http：有上限地读体——成功体超限、错误体截短、超时、取消、连不上；表单与 JSON 的头', async () => {
  const big = await boundedFetch({ fetch: async () => responseOf(new Uint8Array(2048).fill(0x61), 200), url: 'http://127.0.0.1/x', timeoutMs: 1000, maxBytes: 1024 })
  assert.deepEqual(big.ok ? 'ok' : big.failure, 'too-large')
  const error = await boundedFetch({ fetch: async () => responseOf(new Uint8Array(100_000).fill(0x62), 500), url: 'http://127.0.0.1/x', timeoutMs: 1000, maxBytes: 1024, maxErrorBytes: 10 })
  assert.ok(error.ok && error.status === 500 && error.text === 'bbbbbbbbbb')
  const started = Date.now()
  const slowBody = new ReadableStream({ pull() { return new Promise(() => {}) } }, { highWaterMark: 0 })
  const timeout = await boundedFetch({ fetch: async () => responseOf(slowBody, 200), url: 'http://127.0.0.1/x', timeoutMs: 50, maxBytes: 1024 })
  assert.equal(timeout.ok ? 'ok' : timeout.failure, 'timeout')
  assert.ok(Date.now() - started < 1000)
  const hung = await boundedFetch({ fetch: () => new Promise(() => {}), url: 'http://127.0.0.1/x', timeoutMs: 30, maxBytes: 10 })
  assert.equal(hung.ok ? 'ok' : hung.failure, 'timeout', '不理会中止信号的 fetch 也照样超时')
  const leaving = new AbortController()
  const waiting = boundedFetch({ fetch: () => new Promise(() => {}), url: 'http://127.0.0.1/x', timeoutMs: 10_000, maxBytes: 10, signal: leaving.signal })
  leaving.abort()
  const cancelled = await waiting
  assert.equal(cancelled.ok ? 'ok' : cancelled.failure, 'cancelled')
  assert.equal(listeners(leaving.signal), 0)
  const network = await boundedFetch({ fetch: async () => { throw new TypeError('fetch failed') }, url: 'http://127.0.0.1/x', timeoutMs: 1000, maxBytes: 10 })
  assert.equal(network.ok ? 'ok' : network.failure, 'network')

  const { fetch, calls } = fakeFetch(() => responseOf('{}', 200))
  await postForm({ fetch, url: 'http://127.0.0.1/token', form: { grant_type: 'x', code: 'y z' }, headers: { originator: 'forge_subscription' }, timeoutMs: 1000, maxBytes: 100 })
  await postJson({ fetch, url: 'http://127.0.0.1/token', json: { client_id: 'c' }, timeoutMs: 1000, maxBytes: 100 })
  assert.deepEqual(calls[0].init.headers, { originator: 'forge_subscription', 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' })
  assert.equal(calls[0].init.body, 'grant_type=x&code=y+z')
  assert.equal(calls[1].init.headers['content-type'], 'application/json')
  assert.equal(calls[1].init.body, '{"client_id":"c"}')
  assert.equal(calls[1].init.method, 'POST')
})

test('getJson：错误体里回显的令牌在截短前抹掉；读不出的体给固定文案', async () => {
  const echo = fakeFetch(() => responseOf(encoder.encode(JSON.stringify({ error: { message: 'x'.repeat(270) + TOKEN } })), 400))
  await assert.rejects(getJson({ fetch: echo.fetch, url: 'https://chatgpt.com/backend-api/x', auth: fakeAuth().auth, timeoutMs: 1000, maxBytes: 1000 }), (/** @type {any} */ error) => {
    assert.equal(error.code, 'HTTP_400')
    assert.equal(error.message.includes(TOKEN.slice(0, 20)), false)
    return true
  })
  await assert.rejects(getJson({ fetch: async () => responseOf(new Uint8Array(5000), 200), url: 'https://chatgpt.com/backend-api/x', auth: fakeAuth().auth, timeoutMs: 1000, maxBytes: 100 }), { code: 'MALFORMED_RESPONSE', message: 'ChatGPT 的响应超过上限' })
})

test('SSE 分叉：CR / LF / CRLF、BOM、注释、多行 data、单帧上限（错误用方言的类与家名）', () => {
  const parser = new SseParser()
  const events = []
  for (const part of [encoder.encode('﻿data: a\r\ndata: b\r\n\r\n: comment\n\nevent: x\rdata: c\r\r')]) for (const event of parser.push(part)) events.push(event)
  for (const event of parser.end()) events.push(event)
  assert.deepEqual(events, [{ event: undefined, data: 'a\nb' }, { event: 'x', data: 'c' }])
  const limited = new SseParser({ maxFrameBytes: 16, makeError: (message, code) => new ChatgptWireError(message, code), label: 'ChatGPT' })
  assert.throws(() => [...limited.push(encoder.encode('data: ' + 'x'.repeat(40)))], (/** @type {any} */ error) => error instanceof ChatgptWireError && error.code === 'MALFORMED_RESPONSE' && /ChatGPT/.test(error.message))
})
