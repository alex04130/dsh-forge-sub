// 桥的号池（claude-bridge 方案 3.4、4.1）：形状照 KeyPool（types/state.d.ts），多 current、launch、resolveToken、reportRateLimit、onCurrentChanged。
// 运行时从不加载这个文件；实现与假实现写 `@implements`，由 tsc 查。成员一律写成函数类型属性，不用方法写法（理由同 types/state.d.ts 开头）。
// 真实现两层：host/runtime-pool.js 的 SlotRuntimePool（选号、失败分类）外面包 host/runtime-switch.js 的 RuntimeAutoSwitch（改当前号）；
// 假实现：tests/fakes/memory-runtime-pool.js 的 MemoryRuntimePool。两边跑同一份契约 tests/contracts/runtime-pool.contract.js。
// 换号只有一种理由：明确的额度用尽（主人 2026-12-05：「换号一直都是明确额度错误」）。限流、上游忙、登录失效、服务端错误、断流、
// 拒答、上下文超长、认不出的都不冷却、不换号，这一次请求也不换别的号重发；自动切换每家一个开关，缺省关。

/**
 * 交给号池的一次失败。message 不放上游原文：认不得的码会按字样重新归类（types/state.d.ts 的 KeyFailure；core/selection.js 的
 * normalizeFailureCode）。原文另由驱动带给 DSH 的错误。scope：额度用尽挡住的是整号（five_hour、seven_day、overage）还是这个模型
 * （seven_day_opus 一类、没有 rateLimitType 的额度错误、billing_error）；别的失败是 null。
 */
export type RuntimeFailure = { code: string, message: string, scope: 'account' | 'model' | null, retryAfterMs?: number }

/** 当前号变了：to 为 null 是取消置顶、停用、移除了当前号；by 取这次变化对应的切号记录的来源，没有就是 null（不猜）。 */
export type CurrentChange = { provider: string, from: string | null, to: string | null, by: 'panel' | 'leader' | 'login' | 'auto' | null }

/** 此刻表的一行：哪个账号在跑哪个会话（只含这个 DSH 进程）。 */
export type ServingRow = {
  sessionId: string
  route: string
  provider: string
  pool: null
  model: string
  accountId: string
  kind: 'bridge'
  state: 'streaming' | 'suspended' | 'idle'
  since: number
  lastRebuild?: { reason: string, at: number }
}

export interface RuntimePool {
  /** 这家的账号；不含令牌，也不含凭据引用名。current：设为当前的那一个；auth：登录账号还是长期 token 账号。 */
  accounts: () => Promise<Array<{ accountId: string, label: string, enabled: boolean, current: boolean, auth: 'login' | 'token' }>>
  /** 设为当前的号（没有、或它停用了是 null）。 */
  current: () => Promise<string | null>
  usableModels: (models: string[]) => Promise<string[]>
  /**
   * 每个请求都从当前号起步：没有当前号 → POOL_EXHAUSTED（details.reason 'NO_CURRENT_ACCOUNT'），开关两种情形一样。开关关：只用当前号；
   * 开：当前号因额度不能用（整号冷却，或这个模型冷却）时落到排序里的下一个号。失败抛 POOL_EXHAUSTED 等；POOL_EXHAUSTED 的 details 带 excluded、
   * cooling: [{accountId, reason}]、有冷却时 earliestRecoveryMs（毫秒时刻）。
   */
  acquire: (req: { model: string, purpose?: string, /** 只供观察（接缝的 servingSessions），不参与选号 */ sessionId?: string }) => Promise<{ bindingId: string, accountId: string }>
  /** 槽目录与登录方式；不回凭据引用名，也不回值（G37）。 */
  launch: (accountId: string) => Promise<{ configDir: string, auth: 'login' | 'token' }>
  /** 长期 token 账号起进程前现取一次，不缓存；取不到抛 MISSING_CREDENTIAL，错误里不带值也不带引用名（同 KeyPool.resolveKey）。 */
  resolveToken: (accountId: string) => Promise<string>
  /**
   * 出内容之前失败。只有额度用尽、这家开着自动切换、还有下一个号时给 switch（这一次换那个号重建重发）；整号用尽时还把当前号改过去
   * （比较后再写：当前号还是失败的那个才改，几个绑定同时撞上只改一次）。分模型用尽不动当前号。别的一律 throw：不冷却、不换号。
   * 没有下一个号时带回 earliestRecoveryMs（毫秒时刻）。
   */
  failBeforeOutput: (bindingId: string, f: RuntimeFailure) => Promise<
    | { action: 'switch', code: string, accountId: string }
    | { action: 'throw', code: string, earliestRecoveryMs?: number }>
  /** 出内容之后失败：额度用尽记冷却（开着且整号用尽时改当前号），从不换号重发；别的什么都不记。 */
  failAfterOutput: (bindingId: string, f: RuntimeFailure) => Promise<void>
  commit: (bindingId: string) => Promise<void>
  release: (bindingId: string) => Promise<void>
  /** 登录失效：面板红字，不冷却、不换号。 */
  reportAuthLost: (accountId: string, message: string) => Promise<void>
  /** SDKRateLimitEvent.rate_limit_info 原样交来；转换在号池里（方案 3.5）。 */
  reportRateLimit: (accountId: string, info: unknown) => Promise<void>
  /** 当前号变了就回调；返回取消订阅的函数。 */
  onCurrentChanged: (listener: (change: CurrentChange) => void) => () => void
}
