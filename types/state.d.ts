// 订阅模块新代码的接口（14 §3.2）。运行时从不加载这个文件；实现与假实现写 `@implements`，由 tsc 查。
// 成员一律写成函数类型属性，不用方法写法：方法写法按双变比参数，真、假两边放宽或收窄参数都不报错；
// 属性写法按 strictFunctionTypes 逆变查，两边各报 TS2416。

/**
 * 交给 key 池的一次失败。code、message 由路由自己的失败认法定；message 不放上游的原文：
 * 选号引擎遇到不认得的码会拿原文去配「usage limit / quota」「rate limit」等字样（core/selection.js 的 normalizeFailureCode）。
 */
export type KeyFailure = { code: string, message: string, retryAfterMs?: number }

/**
 * key 池：key 池路由（眼下是 forge-kimi）的适配器经它选号、取 key、报失败（和请求怎么发无关）。
 * key 的值只在进程内交给适配器：不进 ctx.forgeSubscription，不进 HTTP，不进日志。
 * 换 key 只有一种理由：明确的额度用尽（主人 2026-12-05：「换号一直都是明确额度错误」）。限速、上游忙、key 被拒、服务端错误、
 * 连接断了都不换当前 key，这一次请求也不换别的 key 重发，照实失败；被拒、取不到的 key 照旧记冷却、标出来给人看。
 */
export interface KeyPool {
  /** 池里的 key 账号；不含 key。current：这个池「设为当前」的那一把。 */
  accounts: () => Promise<Array<{ accountId: string, label: string, enabled: boolean, current: boolean }>>
  usableModels: (models: string[]) => Promise<string[]>
  /**
   * 每个请求都从池的当前 key 起步：没有当前 key → POOL_EXHAUSTED（details.reason 'NO_CURRENT_ACCOUNT'）；当前 key 因被拒、取不到在冷却，
   * 或这家关着自动切换而它不能用 → POOL_EXHAUSTED，不落到别的 key 上；allowlist 不放行当前 key → MODEL_NO_ALLOWED_ACCOUNT，开关两种情形一样。
   * 只有开着、当前 key 因额度不能用时落到下一把（只跳过额度不能用的）；落到的那一把因被拒、取不到在冷却 → POOL_EXHAUSTED（details.reason 'NEXT_KEY_BLOCKED'）。
   * POOL_EXHAUSTED 的 details：excluded（候选里被排除的与原因）、cooling（池里冷却中的 key 与原因）、有冷却时 earliestRecoveryMs（毫秒时刻）；
   * 这一次只按当前 key 选的（没有当前 key、关着自动切换、当前 key 因被拒或取不到在冷却）另带 rotation: 'none'（路由据此认出「关着」）。
   */
  acquire: (req: { model: string, purpose?: string, /** 只供观察（接缝的 servingSessions），不参与选号 */ sessionId?: string }) => Promise<{ bindingId: string, accountId: string }>
  /** 每次请求一次，不缓存；引用名没有值抛 MISSING_CREDENTIAL，DSH 的凭据服务此刻不在或读的时候抛了抛 CREDENTIALS_UNAVAILABLE（路由不为它记冷却）；错误里不带 key，也不带引用名。 */
  resolveKey: (accountId: string) => Promise<string>
  /**
   * 出内容之前失败。只有额度用尽、这家开着自动切换、池里还有下一把时给 switch（这一次换那一把重发）；别的一律 throw。
   * 原样带回选号引擎给的 code，没有下一把时带回 earliestRecoveryMs（毫秒时刻）。
   */
  failBeforeOutput: (bindingId: string, f: KeyFailure) => Promise<
    | { action: 'switch', code: string, accountId: string }
    | { action: 'throw', code: string, earliestRecoveryMs?: number }>
  /** 出内容之后失败：只记，从不换 key 重发。 */
  failAfterOutput: (bindingId: string, f: KeyFailure) => Promise<void>
  commit: (bindingId: string) => Promise<void>
  release: (bindingId: string) => Promise<void>
  reportAuthLost: (accountId: string, message: string) => Promise<void>
}
