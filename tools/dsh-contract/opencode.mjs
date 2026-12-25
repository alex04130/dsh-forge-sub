// forge-opencode 的内层对着真 DSH 安装跑的那一组（child.mjs 用；条数写在 judge.mjs 的 EXPECTED.opencode）。
// 同 Kimi：经产品自己的 loadDshPi 载入（给 OPENCODE_FAMILY），上游是罐头 fetch，不联网。三种放行的协议各跑四条。
import assert from 'node:assert/strict'
import { ERRORS, PROTOCOLS, keyOfRequest, protocolOfPath, textSse } from '../../tests/fixtures/opencode/replies.mjs'

/** @import { Protocol } from '../../tests/fixtures/opencode/replies.mjs' */

const keyOf = (/** @type {string} */ label) => 'sk-opencode-FAKE-contract-' + label + '-0000000000'
const PROTOCOL_NAMES = /** @type {Protocol[]} */ (Object.keys(PROTOCOLS))

/**
 * @param {{ load: (options: { fetch: () => (url: any, init?: RequestInit) => Promise<Response>, logger: { warn: (...args: unknown[]) => void } }) => Promise<any> }} deps
 *   load：loadDshPi 加上 OPENCODE_FAMILY 与改道的地址
 * @returns {Promise<Array<[string, () => Promise<void> | void]>>}
 */
export async function opencodeChecks({ load }) {
  const { OPENCODE_APIS, OPENCODE_FAMILY } = await import('../../providers/opencode/family.js')
  const { classifyOpencodeFailure } = await import('../../providers/opencode/failures.js')
  const { parseOnlineModels, toPiModel } = await import('../../providers/opencode/catalog.js')
  /** @type {string[]} */
  const warned = []
  /** 收到的请求。 @type {Array<{ path: string, key: ReturnType<typeof keyOfRequest>, agent: string | null, model: unknown }>} */
  let seen = []
  /** 各把 key 的回答；没排的照常答一句，里面写着是哪把 key。 @type {Map<string, { status: number, body: unknown, retryAfter?: string }>} */
  let answers = new Map()
  const fetch = async (/** @type {any} */ url, /** @type {RequestInit | undefined} */ init) => {
    const target = new URL(String(url))
    const headers = new Headers(init?.headers)
    const key = keyOfRequest((name) => headers.get(name))
    const model = JSON.parse(String(init?.body)).model
    seen.push({ path: target.pathname, key, agent: headers.get('user-agent'), model })
    const answer = answers.get(key?.apiKey ?? '')
    if (answer !== undefined) {
      return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': 'application/json', ...(answer.retryAfter === undefined ? {} : { 'retry-after': answer.retryAfter }) } })
    }
    const protocol = protocolOfPath(target.pathname)
    if (protocol === null) return new Response('no such path', { status: 404 })
    return new Response(textSse(protocol, 'answer for ' + key?.apiKey, model), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const state = await load({ fetch: () => fetch, logger: { warn: (...args) => { warned.push(args.map(String).join(' ')) } } })

  const attempt = async (/** @type {string} */ model, /** @type {string} */ apiKey) => {
    /** @type {any[]} */
    const observed = []
    /** @type {any[]} */
    const chunks = []
    for await (const chunk of state.inner.attempt(apiKey, (/** @type {any} */ o) => observed.push(o)).stream({ provider: OPENCODE_FAMILY.route, model, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) chunks.push(chunk)
    return { chunks, observed, text: chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join(''), finish: chunks.at(-1)?.reason }
  }
  /** 一条：从干净开始，用完核内层也干净。 @param {() => Promise<void>} fn */
  const clean = (fn) => async () => {
    assert.equal(state.ok, true, state.ok ? '' : state.reason)
    seen = []
    answers = new Map()
    warned.length = 0
    await fn()
    assert.deepEqual(state.stats().refused, {}, '用完时有拒绝')
    assert.equal(state.stats().openStreamContexts, 0, '用完时还有开着的请求上下文')
    assert.deepEqual(warned, [], '内层打了告警')
  }

  /** @type {Array<[string, () => Promise<void> | void]>} */
  const checks = [
    ['opencode：载入、自查过，一句告警也没有', () => {
      assert.equal(state.ok, true, state.ok ? '' : state.reason)
      assert.deepEqual(state.warnings, [])
    }],
    ['opencode：模型表里只有放行的协议，每种协议测的那个模型都在；GLM 走 completions，收 low 以上的推理档', clean(async () => {
      const models = state.inner.describeModels()
      for (const model of models) {
        assert.ok(Object.hasOwn(OPENCODE_APIS, model.api), model.id + ' ' + model.api)
        assert.ok(model.contextWindow > 0 && model.maxOutput > 0, model.id)
      }
      for (const name of PROTOCOL_NAMES) assert.equal(models.find((/** @type {any} */ model) => model.id === PROTOCOLS[name].model)?.api, name)
      assert.deepEqual((await state.inner.listModels(OPENCODE_FAMILY.route)).map((/** @type {any} */ model) => model.id), models.map((/** @type {any} */ model) => model.id))
      const info = await state.inner.resolveModel(OPENCODE_FAMILY.route, 'glm-5.3')
      assert.ok(info.reasoning.efforts.length > 0, JSON.stringify(info.reasoning))
      assert.equal(seen.length, 0, '列、解析模型不发请求')
    })],
    ['opencode：线上有、pi 的表里没有的模型（三种协议各一个）加进去就能解析、能发到对的地址，拿掉就又不认识', clean(async () => {
      // 协议名与地址照线上清单的写法（messages 的带 /v1）
      const added = /** @type {Array<{ api: Protocol, id: string, online: string, base: string }>} */ ([
        { api: 'openai-completions', id: 'glm-9.9', online: 'chat-completions', base: 'openai/v1' },
        { api: 'openai-responses', id: 'gpt-9.9', online: 'responses', base: 'openai/v1' },
        { api: 'anthropic-messages', id: 'claude-9.9', online: 'messages', base: 'anthropic/v1' },
      ])
      assert.deepEqual(added.map((entry) => entry.api).sort(), [...PROTOCOL_NAMES].sort())
      const online = parseOnlineModels({ data: added.map(({ id, online: api, base }) => ({ id, name: id.toUpperCase(), type: 'chat', recommended_api: api, api: { [api]: { base_url: 'https://opencode.ai/inference/go/' + base } },
        limit: { context: 1000000, output: 64000 }, capabilities: { temperature: true, reasoning: { supported: true, effort: ['none', 'high', 'max'] } }, go: { training: false } })) })
      assert.equal(state.inner.setExtraModels(online.map(toPiModel)), true)
      for (const { api, id } of added) {
        const info = await state.inner.resolveModel(OPENCODE_FAMILY.route, id)
        assert.equal(info.context.contextWindow, 1000000, id)
        assert.deepEqual(info.reasoning.efforts.map((/** @type {any} */ effort) => effort.id), ['off', 'high', 'max'], id)
        seen = []
        const { text, finish } = await attempt(id, keyOf('extra'))
        assert.deepEqual(seen.map((entry) => [entry.path, entry.model, entry.key]), [[PROTOCOLS[api].path, id, { header: PROTOCOLS[api].keyHeader, apiKey: keyOf('extra') }]], id)
        assert.equal(text, 'answer for ' + keyOf('extra'), id + ' ' + JSON.stringify(finish))
      }
      assert.equal(state.inner.setExtraModels([]), true)
      for (const { id } of added) await assert.rejects(state.inner.resolveModel(OPENCODE_FAMILY.route, id))
    })],
  ]
  for (const name of PROTOCOL_NAMES) {
    const { model, path, keyHeader } = PROTOCOLS[name]
    checks.push(['opencode ' + name + '：一句文字，一个请求，key 只在 ' + keyHeader + ' 里，标识是 DSH 的', clean(async () => {
      const { text, finish, observed } = await attempt(model, keyOf('one'))
      assert.deepEqual([text, finish.kind], ['answer for ' + keyOf('one'), 'stop'], JSON.stringify(finish))
      assert.deepEqual(seen.map((entry) => [entry.path, entry.key]), [[path, { header: keyHeader, apiKey: keyOf('one') }]])
      assert.ok(seen[0].agent?.startsWith('deepseek-harness/'), String(seen[0].agent))
      assert.deepEqual(observed, [{ status: 200, retryAfter: null }])
    })])
    checks.push(['opencode ' + name + '：三把 key 同时发，各用各的', clean(async () => {
      const keys = ['a', 'b', 'c'].map(keyOf)
      const results = await Promise.all(keys.map((key) => attempt(model, key)))
      assert.deepEqual(results.map((result) => result.text), keys.map((key) => 'answer for ' + key))
      assert.equal(seen.length, 3)
    })])
    checks.push(['opencode ' + name + '：几种错误各归各类，每种只发一个请求；额度用尽带着重置时间', clean(async () => {
      for (const [label, error] of Object.entries(ERRORS)) {
        answers.set(keyOf(label), error)
        const before = seen.length
        const { finish, observed } = await attempt(model, keyOf(label))
        assert.equal(finish.kind, 'error', label)
        const verdict = classifyOpencodeFailure(finish.failure, observed[0])
        assert.deepEqual([verdict.kind, verdict.status, verdict.type], [error.kind, error.status, error.body.error.type], label + '：' + JSON.stringify(finish.failure))
        assert.equal(verdict.retryAfterMs, label === 'quota' ? 30_000 : undefined, label)
        assert.equal(seen.length - before, 1, label)
      }
    })])
    checks.push(['opencode ' + name + '：只给失败、不给旁观的回应，额度用尽也认得出', clean(async () => {
      answers.set(keyOf('blind'), ERRORS.quota)
      const { finish } = await attempt(model, keyOf('blind'))
      assert.equal(classifyOpencodeFailure(finish.failure, null).kind, 'quota', JSON.stringify(finish.failure))
    })])
  }
  return checks
}
