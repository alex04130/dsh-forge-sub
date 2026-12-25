// @ts-check
// providers/opencode/family：forge-opencode（OpenCode Go 的 key 池）交给共用的 key 池内层与适配器（../kimi/dsh-pi.js、../kimi/adapter.js）的参数。
// 请求照 forge-kimi 由 DSH 自带的 pi 适配器发，提供方是 pi 自己的 opencodeGoProvider；本模块不写、不传任何请求头（会话号那个头也是 pi 自己带的）。
import { poolInfo } from '../../core/ids.js'
import { classifyOpencodeFailure, toOpencodeKeyFailure } from './failures.js'

/** @import { KeyRouteFamily } from '../../types/kimi-route.js' */

const POOL = /** @type {{ id: string, route: string }} */ (poolInfo('opencode', 'key'))

/**
 * 放行的协议 → key 在线上放哪个头（null 是 authorization 的 Bearer）。表里没有的协议，那些模型不列、不发。
 * 三种都在三版真 DSH 上对回环假上游跑过（整机行 d03-opencode）。Gemini 那一种（google-generative-ai）用另一个头、只有一个模型，第一版不放。
 * @type {Readonly<Record<string, string | null>>}
 */
export const OPENCODE_APIS = Object.freeze({
  'openai-completions': null,
  'openai-responses': null,
  'anthropic-messages': 'x-api-key',
})

/** 会拿内容去训练的模型列不列：列，缺省启用（主人 2026-12-25：「去训练开着」），行上带 training: true。想不列就改成 false。 */
export const LIST_TRAINING_MODELS = true
/** 只看 id 认得出的会拿内容去训练的（线上清单另有明写的 go.training）。 @param {string} id */
export const isTrainingId = (id) => id.includes('contributor')

/** 这种协议放不放行。 @param {unknown} api */
export const allowsApi = (api) => typeof api === 'string' && Object.hasOwn(OPENCODE_APIS, api)

/** @type {Readonly<KeyRouteFamily>} */
export const OPENCODE_FAMILY = Object.freeze({
  provider: 'opencode',
  pool: POOL.id,
  route: POOL.route,
  name: 'OpenCode',
  poolWarningCode: 'FORGE_OPENCODE_POOL',
  piFactory: 'opencodeGoProvider',
  // 各模型自带地址（按协议不同）；测试改道时只换来源，路径留着
  modelBaseUrl: (model, override) => (override === undefined ? model.baseUrl : new URL(override).origin + new URL(model.baseUrl).pathname),
  allows: (model) => allowsApi(model.api) && (LIST_TRAINING_MODELS || !isTrainingId(model.id)),
  // pi 的表写明不收的才在这里拦；收不收由线上清单说了算（catalog.js 的 supportsTemperature）
  acceptsTemperature: () => true,
  keyHeader: (model) => OPENCODE_APIS[String(model.api)] ?? null,
  classify: classifyOpencodeFailure,
  toKeyFailure: toOpencodeKeyFailure,
  check: Object.freeze({
    // 两版 pi 的表里都有它，走 completions
    model: 'glm-5.3',
    baseUrl: 'http://127.0.0.1:0/inference/go/openai/v1',
    keyPrefix: 'sk-opencode-FAKE-self-check-',
    quotaBody: { type: 'error', error: { type: 'GoUsageLimitError', message: 'Go usage limit exceeded' }, metadata: { workspace: 'wrk_FAKE', limitName: '5 hour' } },
  }),
})
