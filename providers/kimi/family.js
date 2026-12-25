// @ts-check
// providers/kimi/family：forge-kimi 这一家交给共用的 key 池内层与适配器（dsh-pi.js、adapter.js）的参数。纯数据与纯函数。
import { poolInfo } from '../../core/ids.js'
import { classifyKimiFailure, toKeyFailure } from './failures.js'

/** @import { KeyRouteFamily } from '../../types/kimi-route.js' */

const POOL = /** @type {{ id: string, route: string }} */ (poolInfo('kimi', 'key'))

/**
 * 确知收温度的 Kimi 模型 id。现在一个也没有：pi 的表不写，Kimi 没有清单可查，而 OpenCode 的线上清单写明 K3 系列（kimi-k3、kimi-k3.1-pro……）不收。
 * 不在表里的，页上不画温度、设了也不发。实测过收的再往里加。
 * @type {readonly string[]}
 */
export const KIMI_TEMPERATURE_MODELS = Object.freeze([])

/** @type {Readonly<KeyRouteFamily>} */
export const KIMI_FAMILY = Object.freeze({
  provider: 'kimi',
  pool: POOL.id,
  route: POOL.route,
  name: 'Kimi',
  poolWarningCode: 'FORGE_KIMI_POOL',
  piFactory: 'kimiCodingProvider',
  // 一个地址盖所有模型：目录里的，或测试改道用的
  modelBaseUrl: (_model, override, providerBaseUrl) => /** @type {string} */ (override ?? providerBaseUrl),
  allows: () => true,
  acceptsTemperature: (model) => KIMI_TEMPERATURE_MODELS.includes(model.id),
  keyHeader: () => null,
  classify: classifyKimiFailure,
  toKeyFailure,
  check: Object.freeze({
    // 端口 0 连不上，不查 DNS；额度用尽的正文照笔记拼的样本
    model: 'kimi-for-coding',
    baseUrl: 'http://127.0.0.1:0/coding/v1',
    keyPrefix: 'sk-kimi-FAKE-self-check-',
    quotaBody: { error: { message: "You've reached your 5-hour usage limit", type: 'exceeded_current_quota_error' } },
  }),
})
