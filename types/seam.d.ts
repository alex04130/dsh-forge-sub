// 订阅模块服务 `forgeSubscription` 的接缝，版本 3：订阅模块发布的 `types/seam.d.ts` 的带版本副本（14 §4.10、:880；02 §2.1、§2.3、§2.7）。
// 订阅仓库今天还没有发布 `seam.d.ts`，这一份照 02 §2.1、§2.3 的表写（计划定-70）；那边发布之后，契约测试按文件路径比对两份（13:105）。
// 服务的方法名与字段在 Forge 里只出现在 `lib/subscription/` 与本文件（14 §2.1 末段；G-PLACE 按类型认）；各模块经 `QuotaSource` 用，见 `types/ports/quota.d.ts`。
// 服务的每个方法都先等状态目录就绪、全部异步；`onEvent`、`onPoolChange` 回的取消订阅函数也要等 Promise 兑现才拿得到（02 §2.1）。

/** 接缝的版本：`describe().seam` 低于 3 时 Forge 接上的是 `AbsentQuotaSource`。 */
export type SeamVersion = 3

/** 路由的种类（02 §2.1「路由与池」）。 */
export type SubRouteKind = 'own' | 'key' | 'bridge'

/** 一个按会话的选项的描述（02 §2.1 `describe().sessionOptions`；16 §5.7）。 */
export interface SubSessionOptionDescriptor {
  readonly key: string
  readonly title: string | { readonly zh: string; readonly en: string }
  readonly description: string
  readonly values: readonly { readonly id: string; readonly description: string }[]
  readonly ordered: boolean
  readonly raiseNeedsApproval: boolean
}

/** `describe()` 的回答中接缝要的部分（其余现有字段照旧）。 */
export interface SubDescribe {
  readonly seam: number
  readonly routes: readonly { readonly route: string; readonly provider: string; readonly pool: string | null; readonly kind: SubRouteKind }[]
  readonly sessionOptions: readonly SubSessionOptionDescriptor[]
}

/** 号的别名引用：不带邮箱、不带凭据引用（A-42）。 */
export interface SubAccountRef {
  readonly accountId: string
  readonly label: string | null
}

/** 一个窗口的读数。 */
export interface SubWindow {
  readonly kind: string
  readonly scope: string | null
  readonly remainingPercent: number | null
  readonly resetsAt: number | null
}

/**
 * `readingFor` 的回答（02 §2.1「`readingFor` 的返回」）：平铺的 `Reading`。`unknown` 的 `reason` 是 `NOT_COVERED`、`NO_ACCOUNT`、`NEEDS_LOGIN`、
 * `NO_READING`、`REFRESH_FAILED`。
 */
export interface SubReading {
  readonly state: 'live' | 'stale' | 'unknown'
  readonly at: number | null
  readonly reason?: 'NOT_COVERED' | 'NO_ACCOUNT' | 'NEEDS_LOGIN' | 'NO_READING' | 'REFRESH_FAILED'
  readonly route: string
  readonly provider?: string
  readonly pool?: string | null
  readonly accountId?: string
  readonly label?: string
  readonly windows?: readonly SubWindow[]
  readonly usableNow?: boolean
  readonly earliestRecoveryAt?: number | null
}

/** `models()` 的一行（02 §2.1）。 */
export interface SubModelRow {
  readonly provider: string
  readonly model: string
  readonly route: string
  readonly routeKind: SubRouteKind
  readonly pool: string | null
  readonly contextWindow: number
  readonly contextWindowSource: 'catalog' | 'fallback-min'
  readonly usableNow: boolean
  readonly earliestRecoveryAt: number | null
  readonly sessionOptions: readonly { readonly key: string; readonly values: readonly string[]; readonly default: string | null; readonly note: string | null }[]
  readonly enforcement: string
}

/** 一个池的精简快照（02 §2.1「池快照」）。 */
export interface SubPoolSnapshot {
  readonly provider: string
  readonly pool: string | null
  readonly routes: readonly string[]
  readonly at: number
  readonly revision: number
  readonly current: SubAccountRef | null
  readonly accounts: readonly (SubAccountRef & {
    readonly inner: 'siwc' | null
    readonly tier: 'ok' | 'low' | 'exhausted' | 'needs_login' | 'unknown'
    readonly usableNow: boolean
  })[]
  readonly tier: 'ok' | 'low' | 'exhausted'
  readonly poolExhausted: boolean
  readonly earliestRecoveryAt: number | null
  readonly tightestWindow: string | null
  readonly tightestRemainingPercent: number | null
}

/** `servingSessions` 的回答（02 §2.1）。 */
export interface SubServing {
  readonly active: readonly {
    readonly sessionId: string
    readonly route: string
    readonly provider: string
    readonly pool: string | null
    readonly accountId: string | null
    readonly model: string
    readonly kind: 'request' | 'bridge'
    readonly state: string
    readonly since: number
    readonly purpose?: string
    readonly lastRebuild?: number
    readonly applied?: Readonly<Record<string, string>>
  }[]
  readonly last: readonly {
    readonly sessionId: string
    readonly provider: string
    readonly pool: string | null
    readonly accountId: string | null
    readonly model: string
    readonly at: number
  }[]
}

/** 额度事件的公共字段（02 §2.3）。 */
export interface SubEventBase {
  /** `<epoch>:<seq>`，全局唯一。 */
  readonly id: string
  readonly epoch: string
  readonly seq: number
  readonly at: number
  readonly provider: string
  readonly pool: string | null
  readonly route: string | null
  readonly accountId: string
  readonly accountLabel: string | null
  readonly dedupKey: string
}

/** 七个额度事件（02 §2.3 的表）。 */
export type SubEvent =
  | (SubEventBase & {
      readonly type: 'quota.exhausted'
      readonly model?: string
      readonly scope: string
      readonly code: string
      readonly message: string
      readonly evidence: 'request' | 'reading'
      readonly outputStarted: boolean
      readonly untilMs: number | null
      readonly resetSource: 'server' | 'reading' | 'default'
      readonly wasCurrent: boolean
      readonly poolExhausted: boolean
      readonly earliestRecoveryAt: number | null
      readonly sessionId?: string
      readonly purpose?: string
    })
  | (SubEventBase & {
      readonly type: 'quota.low'
      readonly window: { readonly kind: string; readonly scope: string | null }
      readonly remainingPercent: number
      readonly thresholdPercent: number
      readonly resetsAt: number | null
      readonly readingSource: 'header' | 'refresh'
      readonly isCurrent: boolean
    })
  | (SubEventBase & {
      readonly type: 'quota.reset'
      readonly model?: string
      readonly scope: string
      readonly verified: boolean
      readonly remainingPercent?: number
      readonly unknownReason?: string
      readonly exhaustedEventId: string
      readonly poolUsableNow: boolean
    })
  | (SubEventBase & {
      readonly type: 'account.switched'
      readonly from: SubAccountRef | null
      readonly to: SubAccountRef | null
      readonly by: 'auto' | 'leader' | 'panel' | 'login'
      readonly reason: 'quota-exhausted' | 'manual' | 'first-login' | 'account-disabled' | 'account-removed'
      readonly causeEventId: string | null
      readonly actorSessionId: string | null
    })
  | (SubEventBase & {
      readonly type: 'account.needs_login'
      readonly isCurrent: boolean
      readonly code: string
      readonly message: string
      readonly source: 'request' | 'refresh'
    })
  | (SubEventBase & {
      readonly type: 'account.login_restored'
      readonly needsLoginEventId: string
      readonly by: 'refresh' | 'request' | 'relogin'
      readonly downMs: number
    })
  | (SubEventBase & {
      readonly type: 'quota.recheck.gave_up'
      readonly exhaustedEventId: string
      readonly reason: 'reset-not-advancing' | 'refresh-failing'
      readonly resetSource?: 'suspect'
      readonly checks: readonly { readonly at: number; readonly resetsAt?: number; readonly code?: string; readonly message?: string }[]
      readonly isCurrent: boolean
    })

/** 服务 `forgeSubscription` 上 Forge 调的方法（02 §2.1 的表）。 */
export interface ForgeSubscriptionSeamV3 {
  describe: () => Promise<SubDescribe>
  /** 现有形状（每家各池的当前号、每个号的读数与读数来源），加 key 池与 `servingNow`；ChatGPT 池里 SIWC 的号带 `inner:'siwc'`。 */
  inventory: () => Promise<unknown>
  readingFor: (q: { readonly route: string; readonly model: string }) => Promise<SubReading>
  models: () => Promise<readonly SubModelRow[]>
  routeOf: (q: { readonly provider: string; readonly model: string }) => Promise<{ readonly route: string; readonly pool: string | null } | null>
  isModelEnabled: (provider: string, model: string) => Promise<boolean>
  currentAccount: (q: { readonly provider: string; readonly pool?: string }) => Promise<{ readonly current: SubAccountRef | null }>
  setCurrent: (q: { readonly provider: string; readonly pool?: string; readonly accountId: string; readonly by: 'leader' | 'panel'; readonly actor?: { readonly sessionId: string } }) => Promise<{
    readonly from: SubAccountRef | null
    readonly current: SubAccountRef | null
    readonly usableNow: boolean
    readonly earliestRecoveryAt: number | null
  }>
  servingSessions: (q: { readonly provider?: string; readonly pool?: string; readonly accountId?: string; readonly sessionId?: string }) => Promise<SubServing>
  cooldowns: () => Promise<readonly {
    readonly provider: string
    readonly accountId: string
    readonly model: string | null
    readonly scope: 'account' | 'member'
    readonly reason: string
    readonly untilMs: number
    readonly failedBeforeOutput: boolean
  }[]>
  /** 单个号读不到实时读数就抛错带码。 */
  refresh: (q: { readonly provider?: string; readonly accountId?: string }) => Promise<{
    readonly ok: boolean
    readonly refreshed: number
    readonly skipped: number
    readonly failures: readonly { readonly accountId: string; readonly code: string; readonly message: string }[]
    readonly inventory: unknown
  }>
  /** 切号记录，旧的在前。 */
  switches: (q: { readonly after?: number; readonly limit?: number }) => Promise<readonly Extract<SubEvent, { readonly type: 'account.switched' }>[]>
  events: (q: { readonly after?: { readonly epoch: string; readonly seq: number }; readonly limit?: number }) => Promise<{
    readonly epoch: string
    readonly events: readonly SubEvent[]
    readonly last: { readonly epoch: string; readonly seq: number } | null
    readonly oldest: { readonly epoch: string; readonly seq: number } | null
    readonly epochChanged: boolean
  }>
  onEvent: (listener: (e: SubEvent) => void) => Promise<() => void>
  poolSnapshot: (q: { readonly pools?: readonly { readonly provider: string; readonly pool: string | null }[] }) => Promise<readonly SubPoolSnapshot[]>
  onPoolChange: (listener: (c: { readonly provider: string; readonly pool: string | null; readonly revision: number }) => void) => Promise<() => void>
  /** 键与值都要在 `describe().sessionOptions` 里，不在的抛 `UNKNOWN_OPTION`；`signal` 已中止就什么都不写，抛 `ABORTED`。 */
  setSessionOptions: (q: { readonly sessionId: string; readonly options: Readonly<Record<string, string>>; readonly signal?: AbortSignal }) => Promise<{ readonly ok: boolean; readonly options: Readonly<Record<string, string>> }>
  clearSessionOptions: (q: { readonly sessionId: string; readonly keys?: readonly string[] }) => Promise<{ readonly ok: boolean }>
  sessionOptionsOf: (q: { readonly sessionId: string }) => Promise<Readonly<Record<string, { readonly value: string; readonly set: boolean }>>>
}
