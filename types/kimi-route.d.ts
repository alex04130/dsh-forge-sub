// forge-kimi 发送一侧的接口（kimi-key-route-plan 4.2、4.3；14 §3.2）。运行时从不加载这个文件；实现与假实现写 `@implements`，由 tsc 查。
// 成员一律写成函数类型属性，不用方法写法（理由同 types/state.d.ts 开头）。
// 内层藏在端口 KimiInner 后面：真实现经 DSH 自带的 pi 适配器发请求（providers/kimi/dsh-pi.js），假实现是 tests/fakes/scripted-kimi-inner.js 的
// ScriptedKimiInner；两边跑同一份契约 tests/contracts/kimi-inner.contract.js，所以 node --test 从不需要 DSH 的包。

/**
 * DSH 的 pi 适配器在 finish{error} 里交来的失败。0.2.3-alpha.2 只有 message、code 两项（d-failure-surface）；0.3 的适配器照最后一个
 * 回应补上可选的 status（失败回应的状态码）、providerRetryAfterMs（retry-after 换算的毫秒）、requestId（回应头里的请求号），
 * 没有就不带这个键。认失败时（providers/kimi/failures.js）status、providerRetryAfterMs 有就先用，requestId 不读；三项的形状由载入自查第 6 条核。
 */
export type InnerFailure = { message: string, code: string, status?: number, providerRetryAfterMs?: number, requestId?: string }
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
  /** 只有真内层（dsh-pi.js）给：提供方自己没有的几个模型，整份换掉上一次给的；回模型表变了没有。 */
  setExtraModels?: (extra: PiModel[]) => boolean
  /** 只有真内层给：照提供方自己的一个模型拼一个别的 id 的（人手动加的模型），交给 setExtraModels。 */
  cloneModel?: (id: string, over: { contextWindow: number }) => PiModel | null
  /** 只有真内层给：模型表里目录要用的几样。 */
  describeModels?: () => KeyRouteModel[]
}

/** 内层模型表的一行（目录用）。api：pi 的协议名；来源没给的数字是 null。 */
export type KeyRouteModel = { id: string, name: string, api: string, contextWindow: number | null, maxOutput: number | null, supportsTemperature: boolean }

/**
 * 一家 key 池路由的参数（models-page-plan 2.1）：共用的内层（providers/kimi/dsh-pi.js）与适配器（providers/kimi/adapter.js）里家与家不同的
 * 全在这里。providers/kimi/family.js 是缺省的那一份，providers/opencode/family.js 是另一份。
 */
export type KeyRouteFamily = {
  /** 规范 provider id、池 id、DSH 里的路由名。 */
  provider: string, pool: string, route: string,
  /** 文案里的称呼（也是面板上那一页的名字）。 */
  name: string,
  /** 没给 logger 时 process.emitWarning 的码。 */
  poolWarningCode: string,
  /** pi 的提供方工厂的名字（从哪个说明符载入由 dsh-pi.js 定）。 */
  piFactory: 'kimiCodingProvider' | 'opencodeGoProvider',
  /** 这个模型的地址：override 是测试、实验改道用的（没给就是 undefined），providerBaseUrl 是提供方顶层的（可能没有）。 */
  modelBaseUrl: (model: PiModel, override: string | undefined, providerBaseUrl: string | undefined) => string,
  /** 这个模型放不放行（不放行的不进模型表）。 */
  allows: (model: PiModel) => boolean,
  /** 这个模型收不收温度：确知收才是 true（pi 的表只会写明不收，没写不等于收）。目录另有判断的（OpenCode 的线上清单）再合起来看。 */
  acceptsTemperature: (model: PiModel) => boolean,
  /** key 在线上放哪个头里原样发；null 是 authorization 的 Bearer。只用来核对，本模块不写头。 */
  keyHeader: (model: PiModel) => string | null,
  classify: (failure: InnerFailure | undefined, observed: Observed | null | undefined, now?: number) => KimiFailureVerdict,
  toKeyFailure: (verdict: KimiFailureVerdict) => import('./state.js').KeyFailure | null,
  /** 载入自查用的：模型（走 completions）、罐头 fetch 的地址、编的 key 的前缀、额度用尽的正文。 */
  check: { model: string, baseUrl: string, keyPrefix: string, quotaBody: unknown },
}

/**
 * providers/kimi/failures.js 的 classifyKimiFailure 对一次失败的结论（kimi-key-route-plan 3.4、4.4）。
 * status：DSH 交来的 failure.status，没有就是失败原文开头的状态码，再没有就是只旁观的 fetch 看到的，都没有是 null；inStream：原文没有状态码开头（200 之后在流里报的，或连接断了）；
 * type、code：上游正文里的 type、code 字段（先看顶层、再看 error 里面），不是 DSH 的 failure.code；
 * retryAfterMs：只在额度用尽时，先用 DSH 交来的 providerRetryAfterMs，没有就由旁观到的 retry-after 换算（秒数或 HTTP 日期），没有或不合法就不给。
 */
export type KimiFailureVerdict =
  | { kind: 'quota', status: number | null, inStream: boolean, type: string | null, code: string | null, retryAfterMs?: number }
  | { kind: 'key-rejected' | 'other', status: number | null, inStream: boolean, type: string | null, code: string | null }

/**
 * providers/kimi/dsh-pi.js 的内层拒绝一次请求时带的码（kimi-key-route-plan 4.3「拒绝码」）。每一种都让这次请求失败，并计数、记日志：
 * 正常流量里任何一种出现都是本插件的缺陷。FOREIGN_FETCH 例外：它说的是 DSH 变了（在交给提供方的请求选项里放了自己的 fetch），
 * 本插件不悄悄换掉也不转交，带码拒掉。
 */
export type KimiRefusalCode = 'NO_REQUEST_CONTEXT' | 'CONTEXT_MISMATCH' | 'CONTEXT_CLOSED' | 'NOT_IN_OWN_STEP'
  | 'KEY_ALREADY_ISSUED' | 'MISSING_CREDENTIAL' | 'NOT_A_STREAM_CONTEXT' | 'DUPLICATE_FETCH' | 'KEY_MISMATCH' | 'FOREIGN_FETCH'

/**
 * 正式内层的计数，都是看得见的事实。constructions：建过几个 DSH 的 PiAiAdapter（正常是 0 = 还没用过，或 1）；
 * openStreamContexts：此刻开着的请求上下文（每一种退出都关；被丢下、从没走完的不关）；refused：各拒绝码的次数（没有的码不出现）；
 * replayDegraded：DSH 在请求里报回放退化的次数；replayDegradeNoContext：在任何请求之外报的次数（规矩被破坏的信号）。
 */
export type KimiInnerStats = {
  constructions: number,
  openStreamContexts: number,
  refused: Partial<Record<KimiRefusalCode, number>>,
  replayDegraded: number,
  replayDegradeNoContext: number,
}

/** loadDshPi() 的结果：载入自查过了才有 inner；stats 是正式内层的计数（端口 KimiInner 不带它）。 */
export type KimiInnerState =
  | { ok: true, inner: KimiInner, versions: { dshPi: string, piAi: string }, warnings: string[], stats: () => KimiInnerStats }
  | { ok: false, reason: string }

// ── DSH 一侧：providers/kimi/dsh-pi.js 从 DSH 安装里载到的东西，本模块只靠下面这些成员（kimi-key-route-plan 3.1、3.8）。
//    真的那一份经 import(常量) 载入，类型是 any；载入自查第 2 条在运行时查形状，干跑查行为。假的在 tests/fakes/fake-dsh-pi.js。

/** pi-ai 的一个模型（kimiCodingProvider().getModels() 的一项）；别的字段原样留着。 */
export type PiModel = { id: string, name: string, provider: string, baseUrl: string, input: string[], [key: string]: unknown }
/** 交给 pi-ai 提供方的请求选项。fetch 是本模块挂上的只旁观的 fetch（DSH 自己交来 fetch 的请求被拒为 FOREIGN_FETCH），别的键都是 DSH 的适配器给的。 */
export type PiStreamOptions = { fetch?: (url: string | URL | Request, init?: RequestInit) => Promise<Response>, [key: string]: unknown }
export type PiStreamFn = (model: PiModel, context: unknown, options: PiStreamOptions) => unknown
/** pi-ai 的提供方（kimiCodingProvider() 回的，与 dsh-pi.js 手拼的那一个）。 */
export type PiProvider = {
  id: string, name: string, baseUrl?: string,
  auth: { apiKey?: unknown, [key: string]: unknown },
  getModels: () => PiModel[],
  stream: PiStreamFn,
  streamSimple: PiStreamFn,
}
/** dsh-pi.js 手拼的 ResolvedPiAiProviderProfile（DSH 不导出造它的 resolveProfiles）。 */
export type DshPiProfile = {
  provider: string, displayName: string,
  maxRequestImageBytes: number, maxRequestImages: number, imageOffloadCountQuantum: number,
  requestImageBudgetCount: number, requestImagePixelBudget: number,
  streamIdleTimeoutMs: number,
  retryPolicy: unknown,
  piProvider: PiProvider,
  modelErrors: Map<string, string>,
  configuredMaxTokens: Map<string, number>,
}
/** 交给 DSH 的 PiAiAdapter 的构造参数：只有这四个键（不传请求头、标识、附件）。 */
export type DshPiAdapterOptions = {
  profiles: () => ReadonlyMap<string, DshPiProfile>,
  resolveApiKey: (provider: string, profile: DshPiProfile) => Promise<string>,
  auth: {
    credentials: { read: () => Promise<undefined>, list: () => Promise<never[]>, modify: () => Promise<undefined>, delete: () => Promise<void> },
    authContext: { env: () => Promise<undefined>, fileExists: () => Promise<boolean> },
  },
  onReplayDegrade: (detail: { provider: string, model: string, reason: string }) => void,
}
/** DSH 的 PiAiAdapter 实例里本模块调的成员（listModels 只在载入自查里调）。 */
export type DshPiAdapterInstance = {
  stream: (options: unknown) => AsyncIterable<InnerChunk>,
  listModels: (provider: string) => Promise<ModelInfo[]>,
  resolveModel: (provider: string, model: string, signal?: AbortSignal) => Promise<ModelInfo>,
}
export type DshPiAdapterClass = new (options: DshPiAdapterOptions) => DshPiAdapterInstance
/** 载入自查第 2 条查过形状之后，建内层要的两样。 */
export type DshPiParts = { PiAiAdapter: DshPiAdapterClass, kimiCodingProvider?: () => PiProvider, opencodeGoProvider?: () => PiProvider }
/**
 * loadDshPi 的载入（可注入）交给判定 checkLoaded 的：四个 import 拿到的东西（还没查过形状，所以都是 unknown）与三个说明符解析出的真实路径。
 * dshPiVersion：@deepseek-ai/dsh-llm-pi-ai/package.json 的 version；piAiVersion：pi-ai 的 PI_AI_VERSION。
 */
export type DshPiLoaded = {
  modules: { PiAiAdapter: unknown, kimiCodingProvider?: unknown, opencodeGoProvider?: unknown, dshPiVersion: unknown, piAiVersion: unknown },
  /** piKimi：这一家的 pi 提供方那个模块（名字是只有 Kimi 时起的）。 */
  resolved: { dshPi: string, piKimi: string, piVersion: string },
}
