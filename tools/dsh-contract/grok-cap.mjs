// Grok 的输出上限：真的 LlmRuntime（DSH 安装里那一份）接本模块的 forge-grok 适配器，短、长两条消息各发一次，看线上的 max_output_tokens 与
// DSH 交出来的 finish。0.4 起 DSH 照窗口剩下的地方调低上限（llm 的 output-cap.ts），再把调低后的数补进 max-tokens 的 finish；之前的版本不调。
// 账号、令牌、目录、上游都是手写的桩：不登录、不连网。
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { GROK_ROUTE, createGrokAdapter } from '../../providers/grok/adapter.js'

export const GROK_CAP_NAME = 'Grok 输出上限：短消息发目录上限，快满窗口的长消息照这一版 DSH 的做法（0.4 起调低并写进 finish，之前不调）'

const CAP = 64_000
const MODEL = 'grok-4.6'
const ROW = { id: MODEL, model: MODEL, name: 'Grok 4.6', contextWindow: 500_000, maxCompletionTokens: CAP, reasoningEfforts: [] }
/** 估作 460000 个 token 的一条（DSH 按 4 个字符一个 token 估）。 */
const LONG = 'x'.repeat(4 * 460_000)
const UNTOUCHED = { wire: CAP, reason: { kind: 'max-tokens' } }

/** 长消息时各版怎样：按 DSH 的版本查，每加一版加一行；查不到就算失败，不猜。短消息各版都是 UNTOUCHED。 @type {Record<string, { wire: number, reason: Record<string, unknown> }>} */
const LONG_EXPECTED = {
  '0.2.3-alpha.2': UNTOUCHED,
  '0.3.0-rc.4': UNTOUCHED,
  '0.4.0-alpha.1': { wire: 29_994, reason: { kind: 'max-tokens', maxTokens: 29_994 } },
  '0.4.0-rc.1': { wire: 29_994, reason: { kind: 'max-tokens', maxTokens: 29_994 } },
}

/** @param {string} dshPi 装着的 DSH 的 pi 包版本（与 DSH 同版） */
export async function checkGrokCap(dshPi) {
  const expected = LONG_EXPECTED[dshPi]
  assert.ok(expected !== undefined, '没写 ' + dshPi + ' 怎样调输出上限：在 LONG_EXPECTED 加一行')
  /** @type {any[]} */
  const bodies = []
  const fetch = async (/** @type {unknown} */ _url, /** @type {RequestInit} */ init) => {
    bodies.push(JSON.parse(String(init.body)))
    const text = 'cut'
    const events = [
      { type: 'response.created', response: { id: 'resp_cap', status: 'in_progress', output: [] } },
      { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text },
      { type: 'response.incomplete', response: {
        id: 'resp_cap', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, model: MODEL,
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        output: [{ type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text }] }],
      } },
    ]
    return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  }
  const account = { accountId: 'grok-cap-fake', enabled: true, pinned: false }
  const adapter = createGrokAdapter({
    host: /** @type {any} */ ({
      accounts: async () => [account],
      accessor: async () => ({ read: async () => undefined, write: async () => {} }),
      usableModels: async (/** @type {string} */ _provider, /** @type {string[]} */ models) => models,
      acquire: async () => ({ bindingId: 'b1', accountId: account.accountId, candidates: [account.accountId] }),
      failBeforeOutput: async () => ({ action: 'throw' }),
      failAfterOutput: async () => {},
      commit: () => {}, release: () => {}, cooldowns: async () => [], reportAuthLost: async () => {},
    }),
    tokens: { getValid: async () => 'FAKE-grok-cap-token', forceRefresh: async () => 'FAKE-grok-cap-token' },
    catalog: /** @type {any} */ ({ rows: async () => [ROW], peek: () => [ROW], due: () => false, retain: () => {} }),
    fetch: /** @type {any} */ (fetch),
  })
  const ctx = new Context()
  try {
    const llm = new LlmRuntime(ctx)
    llm.registerAdapter([GROK_ROUTE], /** @type {any} */ (adapter))
    /** @param {string} text */
    const turn = async (text) => {
      const chunks = []
      const message = { id: 'u1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
      for await (const chunk of llm.stream(/** @type {any} */ ({ provider: GROK_ROUTE, model: MODEL, messages: [message] }))) chunks.push(chunk)
      const finish = /** @type {any} */ (chunks.at(-1))
      assert.equal(finish?.type, 'finish')
      return { wire: bodies.at(-1)?.max_output_tokens, reason: finish.reason }
    }
    assert.deepEqual(await turn('hi'), UNTOUCHED, '短消息')
    assert.deepEqual(await turn(LONG), expected, '长消息')
    assert.equal(bodies.length, 2, '该恰好两个上游请求')
  } finally {
    await adapter.dispose?.()
  }
}
