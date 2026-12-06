// forge-kimi 发送一侧的接口（kimi-key-route-plan 4.2；14 §3.2）。运行时从不加载这个文件；实现与假实现写 `@implements`，由 tsc 查。
// 成员一律写成函数类型属性，不用方法写法（理由同 types/state.d.ts 开头）。
// 内层藏在端口 KimiInner 后面：真实现经 DSH 自带的 pi 适配器发请求（providers/kimi/dsh-pi.js），假实现是 tests/fakes/scripted-kimi-inner.js 的
// ScriptedKimiInner；两边跑同一份契约 tests/contracts/kimi-inner.contract.js，所以 node --test 从不需要 DSH 的包。

/** DSH 的 pi 适配器在 finish{error} 里交来的失败：只有这两项（d-failure-surface）。 */
export type InnerFailure = { message: string, code: string }
/** 内层交来的一块。形状归 DSH 管：本模块只看 type 与 finish 的 reason，块本身原样转交。 */
export type InnerChunk = { type: string, reason?: { kind: string, failure?: InnerFailure }, [key: string]: unknown }
/** 只旁观的 fetch 看到的一个回应。 */
export type Observed = { status: number, retryAfter: string | null }
export type ModelInfo = { provider: string, id: string, name: string, inputModalities: string[], [key: string]: unknown }

export interface KimiInner {
  /**
   * 一次尝试：只用这一把 key；每个上游回应都告诉 observe。不写任何请求头。
   * 端口不规定内层的 DSH 适配器怎样来：每次尝试新建一个，或一个号池建一个之后复用，都行。不论哪种，几次尝试同时在跑、
   * 交错着取块时，每次尝试只用它自己的 key，它的 observe 只收到它自己的回应，别的尝试看不到（契约逐条查）。
   */
  attempt: (apiKey: string, observe: (o: Observed) => void) => { stream: (options: unknown) => AsyncIterable<InnerChunk> }
  /** 与 key 无关的目录。 */
  listModels: (provider: string) => Promise<ModelInfo[]>
  resolveModel: (provider: string, model: string, signal?: AbortSignal) => Promise<ModelInfo>
}

/** loadDshPi() 的结果：载入自查过了才有 inner。 */
export type KimiInnerState =
  | { ok: true, inner: KimiInner, versions: { dshPi: string, piAi: string }, warnings: string[] }
  | { ok: false, reason: string }
