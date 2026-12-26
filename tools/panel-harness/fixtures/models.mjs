// 「模型与提供商」页的夹具：GET /models 与 GET /usage 的回答（形状照 docs/panel-contract.md §1；名字与数字是编的或取自公开的模型清单）。
//   七家都有；opencode、kimi、grok、chatgpt 走本插件的路由（enforcedOn 非空），claude、agy、deepseek 只读。
import { mascotOfFamily } from '../../../core/models.js'

const ALL = { label: true, contextWindow: true, effort: true, maxOutput: true, temperature: true, prompt: true }
const NONE = { label: false, contextWindow: false, effort: false, maxOutput: false, temperature: false, prompt: false }
/** ChatGPT 的线上不收温度与输出上限。 */
const CHATGPT = { ...ALL, maxOutput: false, temperature: false }

export function model(id, label, family, fields = {}) {
  return {
    id, label, series: null, contextWindow: 200000, maxOutput: 32000, source: 'catalog', enabled: true, family, familyMascot: mascotOfFamily(family), actualModel: id,
    efforts: [], defaultEffort: null, supports: ALL, custom: false, ...fields,
  }
}
const entry = (id, name, kind, enforcedOn, models, fields = {}) => ({ id, name, kind, state: 'available', enforcedOn, models, ...fields })
const go = (amount) => ({ monthlyUsage: { go: amount, 'go-plus': amount * 2, 'go-teams': amount + 5 } })

export function catalog() {
  return {
    at: '2026-12-25T01:00:00.000Z', limits: { contextWindow: { min: 65537 } }, allowlist: [],
    modelSettings: { 'deepseek-v4.1-flash': { contextWindow: 256000, defaultEffort: 'low' }, 'kimi-k3': { label: 'K3 写代码', temperature: 0.3 } },
    providers: [
      entry('claude', 'Claude', 'runtime', [], [model('claude-opus-5', 'Claude Opus 5', 'claude', { supports: NONE, efforts: ['low', 'high'], defaultEffort: 'high' })]),
      entry('chatgpt', 'ChatGPT', 'runtime', ['forge-chatgpt-codex'], [
        model('gpt-6-codex', 'GPT-6 Codex', 'gpt', { supports: CHATGPT, contextWindow: 400000, maxOutput: 128000, efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' }),
        model('gpt-6-mini', 'GPT-6 mini', 'gpt', { supports: CHATGPT, contextWindow: 272000, maxOutput: null, efforts: ['low', 'medium', 'high'], defaultEffort: null }),
      ]),
      entry('agy', 'Antigravity', 'runtime', [], [model('gemini-4-pro', 'Gemini 4 Pro', 'gemini', { supports: NONE, contextWindow: null, maxOutput: null })]),
      entry('opencode', 'OpenCode', 'key', ['forge-opencode'], [
        model('deepseek-v4.1-flash', 'DeepSeek V4.1 Flash 1214', 'deepseek', { contextWindow: 1000000, maxOutput: 384000, efforts: ['low', 'high', 'max'], defaultEffort: 'high', ...go(200) }),
        model('kimi-k3', 'Kimi K3', 'kimi', { contextWindow: 262144, maxOutput: 262144, efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'max', ...go(60) }),
        model('qwen4-coder', 'Qwen4 Coder', 'qwen', { contextWindow: 1048576, maxOutput: 65536, enabled: false }),
        model('minimax-m3-free', 'MiniMax M3 Free', 'minimax', { training: true, ...go(80) }),
        model('stealth-x', 'stealth-x', 'other', { contextWindow: null, maxOutput: null, custom: true, source: 'local', supports: { ...ALL, effort: false } }),
      ], { addable: [{ id: 'mimo-v3', label: 'MiMo V3', series: 'mimo', contextWindow: 1000000, maxOutput: 128000, efforts: [], monthlyUsage: { go: 100 } }] }),
      entry('kimi', 'Kimi', 'key', ['forge-kimi'], [model('kimi-k3', 'Kimi K3', 'kimi', { contextWindow: 262144, maxOutput: 32768, efforts: ['low', 'high'], defaultEffort: 'high' }), model('k3-turbo', 'K3 Turbo', 'kimi', { contextWindow: 262144, actualModel: 'kimi-k3', maxOutput: 32768, efforts: ['low', 'high'], defaultEffort: 'high' })]),
      entry('grok', 'Grok', 'key', ['forge-grok'], [model('grok-5', 'Grok 5', 'grok', { contextWindow: 2000000, maxOutput: null, efforts: ['low', 'high'], defaultEffort: 'high' })]),
      entry('deepseek', 'DeepSeek', 'key', [], [model('deepseek-v4-pro', 'DeepSeek V4 Pro', 'deepseek', { supports: NONE, contextWindow: 1000000, maxOutput: 384000 })]),
    ],
  }
}

/** 订阅桥开着：claude 的启停在 forge-claude 上照办，人设的参数仍一样也不照办（宿主没有给它包参数层）。 */
export function bridged() {
  const data = catalog()
  return { ...data, providers: data.providers.map((provider) => (provider.id === 'claude' ? { ...provider, enforcedOn: ['forge-claude'] } : provider)) }
}
/** 只有一个思考档、缺省就是它（Grok 的目录没标缺省时取第一档）。 */
export function oneEffort() {
  const data = catalog()
  const only = model('grok-5-heavy', 'Grok 5 Heavy', 'grok', { maxOutput: null, efforts: ['high'], defaultEffort: 'high' })
  return { ...data, providers: data.providers.map((provider) => (provider.id === 'grok' ? { ...provider, models: [...provider.models, only] } : provider)) }
}

export const UNREAD_REASON = 'OpenCode 的线上模型清单读不到（HTTP 503）'
/** 查不到：OpenCode 的线上清单读不到（用内置表，没有额度，不带 addable），Claude 的目录一个也没有。 */
export function unread() {
  const data = catalog()
  return {
    ...data, modelSettings: {},
    providers: data.providers.map((provider) => {
      if (provider.id === 'claude') return { ...provider, state: 'unknown', reason: '没有找到已登录的官方 runtime', models: [] }
      if (provider.id !== 'opencode') return provider
      const { addable: _addable, ...rest } = provider
      return { ...rest, state: 'unknown', reason: UNREAD_REASON, models: provider.models.filter((row) => !row.custom).map(({ monthlyUsage: _monthly, ...row }) => ({ ...row, source: 'fallback' })) }
    }),
  }
}
/** 一个模型都没有。 */
export const empty = () => ({ ...catalog(), modelSettings: {}, providers: catalog().providers.map((provider) => ({ ...provider, models: [], ...(provider.addable ? { addable: [] } : {}) })) })

const line = (route, provider, name, family, calls, fields = {}) => ({
  route, model: name, provider, actualModel: name, family, familyMascot: mascotOfFamily(family), calls, failed: 0, noUsage: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, ...fields,
})
export function usage() {
  const today = [
    line('forge-opencode', 'opencode', 'deepseek-v4.1-flash', 'deepseek', 42, { failed: 2, input: 120000, output: 48000, cacheRead: 880000 }),
    line('forge-kimi', 'kimi', 'kimi-k3', 'kimi', 12, { noUsage: 1, input: 50000, output: 9000, cacheRead: 50000 }),
    line('forge-opencode', 'opencode', 'kimi-k3', 'kimi', 3, { input: 9000, output: 1000 }),
    // 五次都没报 token：写「查不到」，不写 0。
    line('forge-grok', 'grok', 'grok-5', 'grok', 5, { noUsage: 5 }),
  ]
  return { since: '2026-12-20T02:30:00.000Z', rows: { 1: today, 7: today.map((row) => ({ ...row, calls: row.calls * 6, input: row.input * 6, cacheRead: row.cacheRead * 6 })), 30: [] } }
}
