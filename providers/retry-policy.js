// @ts-check
// providers/retry-policy：本模块直连上游的路由交给 DSH 的重试策略（02 §4.2 末段第 2 条），key 池路由（forge-kimi、forge-opencode）从这里取。
//
// 就是 Grok 与 ChatGPT 的适配器今天各写的那一份（providers/grok/adapter.js、providers/chatgpt/adapter.js 的 RETRY_POLICY）：
// 那两处是已在跑的代码，不为引用这个文件去改它们，以后重构时再并成一处；在那之前由测试核对三处逐项相同（tests/retry-policy.test.mjs）。
// normal 模式：只重试这几类暂时性失败；maxDelayMs 放到 120 秒，服务端 120 秒以内的等待才会被照办（更长的 DSH 会直接放弃）。
// INVALID_TOOL_ARGUMENTS（模型写坏了工具参数，DSH 0.3 起的码）也重试，与 DSH 自带路由的缺省一致：同一把 key、同一个号再要一次，不换号。
// DSH 0.2.3-alpha.2 给同一件事的码是 MALFORMED_RESPONSE，不在名单里，照旧不重试。
// 额度用尽（ACCOUNT_QUOTA）不重试；不用 always 模式（那样额度用尽也无限重试，回合永不以错误结束）。
// Kimi 号池：非额度的失败每步至多 maxRetries + 1 次、都在当前 key 上；额度用尽每次 stream() 每把 key 至多一次。

/** DSH 照办的最长等待：服务端给的等待在这之内，DSH 静等后重试；更长的直接放弃。 */
export const RETRY_AFTER_CAP_MS = 120_000

export const RETRY_POLICY = Object.freeze({
  mode: /** @type {const} */ ('normal'),
  maxRetries: 5,
  retryableCodes: Object.freeze(['SERVER', 'TRANSPORT', 'TIMEOUT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'RATE_LIMIT', 'INVALID_TOOL_ARGUMENTS']),
  initialDelayMs: 500,
  maxDelayMs: RETRY_AFTER_CAP_MS,
  jitterRatio: 0.1,
})
