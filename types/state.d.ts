// 订阅模块新代码的接口（14 §3.2）。运行时从不加载这个文件；实现与假实现写 `@implements`，由 tsc 查。
// 成员一律写成函数类型属性，不用方法写法：方法写法按双变比参数，真、假两边放宽或收窄参数都不报错；
// 属性写法按 strictFunctionTypes 逆变查，两边各报 TS2416。

/** 交给选号引擎的一次失败。code、message 都由 providers/kimi/failures.js 定，不放 pi 的原文。 */
export type KeyFailure = { code: string, message: string, retryAfterMs?: number }

/**
 * key 池：forge-kimi 的适配器经它选号、取 key、报失败（和请求怎么发无关）。
 * key 的值只在进程内交给适配器：不进 ctx.forgeSubscription，不进 HTTP，不进日志。
 */
export interface KeyPool {
  /** 池里的 key 账号；不含 key。 */
  accounts: () => Promise<Array<{ accountId: string, label: string, enabled: boolean, current: boolean }>>
  usableModels: (models: string[]) => Promise<string[]>
  acquire: (req: { model: string, purpose?: string }) => Promise<{ bindingId: string, accountId: string }>
  /** 每次请求一次，不缓存；取不到抛 MISSING_CREDENTIAL，错误里不带引用名。 */
  resolveKey: (accountId: string) => Promise<string>
  /** 原样带回选号引擎给的 code 与 earliestRecoveryMs（没有下一把时）。 */
  failBeforeOutput: (bindingId: string, f: KeyFailure) => Promise<
    | { action: 'switch', code: string, accountId: string }
    | { action: 'throw', code: string, earliestRecoveryMs?: number }>
  failAfterOutput: (bindingId: string, f: KeyFailure) => Promise<void>
  commit: (bindingId: string) => Promise<void>
  release: (bindingId: string) => Promise<void>
  reportAuthLost: (accountId: string, message: string) => Promise<void>
}
