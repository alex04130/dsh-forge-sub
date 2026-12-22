// @ts-check
// bridge/retry-policy：桥的路由交给 DSH 的重试策略（03 §2.1「重试策略」那一行，03:113；claude-bridge 方案 4.1、G38）。
// 代码里只写在这一处，两条桥路由（forge-claude，以后的 forge-agy）都从这里取；不用订阅模块直连上游那几条路由的那一份
// （providers/retry-policy.js，tests/retry-policy.test.mjs 核三处相同的那一组不含它）。
//   - normal 模式，maxRetries 2：桥上 DSH 的每次重试都是一次重建（失败后原生已 dead），要重起官方进程、整段重写缓存。
//   - 可重试码比 MB §3.0 多一个 RATE_LIMIT：桥在没号可用而 120 秒内能恢复时报带等待的 RATE_LIMIT（MB §5.2 第 6 条），DSH 静等后重试；
//     所以 maxDelayMs 必须是 120 秒，更长的 providerRetryAfterMs DSH 当场放弃。
//   - TRANSPORT 在名单里（G38）：插件重载时桥让在途的流以 TRANSPORT 结束，DSH 约 570 ms 后重试、落到新实例（EX E5-3）。
//   - INVALID_TOOL_ARGUMENTS 在名单里，与直连上游那几条路由一致：在同一个号上重建、再采样一次，不换号。
//   - ACCOUNT_QUOTA 不进名单：换号由桥在首块前自己做（开着自动切换、有下一个号时）。

/** DSH 照办的最长等待；桥报带等待的 RATE_LIMIT 也以它为界。 */
export const BRIDGE_RETRY_AFTER_CAP_MS = 120_000

export const BRIDGE_RETRY_POLICY = Object.freeze({
  mode: /** @type {const} */ ('normal'),
  maxRetries: 2,
  retryableCodes: Object.freeze(['SERVER', 'TRANSPORT', 'TIMEOUT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'RATE_LIMIT', 'INVALID_TOOL_ARGUMENTS']),
  initialDelayMs: 500,
  maxDelayMs: BRIDGE_RETRY_AFTER_CAP_MS,
  jitterRatio: 0.1,
})
