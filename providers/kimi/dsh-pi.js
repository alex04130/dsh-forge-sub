// @ts-check
// providers/kimi/dsh-pi：forge-kimi 的内层，端口 KimiInner 的真实现（kimi-key-route-plan 3.1、3.3、3.8、4.3）。全仓库只有这个文件写 DSH 的包名。
//
// 请求由 DSH 自己的 pi 适配器发出：DSH 安装里那份 @deepseek-ai/dsh-llm-pi-ai 的 PiAiAdapter（插件以可选的 peerDependencies 声明，DSH 的
// peer 拦截让它解析到 DSH 的安装里），提供方取 DSH 安装里那份 pi-ai 的 kimiCodingProvider()。请求体、请求头、流的翻译、空闲看门狗、回放
// 全是 DSH 的代码；线上的 User-Agent 由 DSH 的适配器自己盖上。本文件不写、不传、不设任何请求头或客户端标识（主人 2026-12-05：
// 「上报dsh自己的名字」）；只旁观的 fetch 原样转交收到的 url 与 init，只读。DSH 0.2.3-alpha.2 交给提供方的请求选项里没有 fetch；
// 哪天 DSH 交来了自己的（可能带着头、标识、代理），本文件不悄悄换掉它，也不转交给它：这次请求带码拒掉（FOREIGN_FETCH），载入自查 S1 也就不过。
//
// 一个 key 池一个内层（主人 2026-12-05：按 key 池建、复用）：一个 AsyncLocalStorage、一个第一次用到时才建的 PiAiAdapter，之后这个池的
// 所有请求、所有 key 都用它。每次尝试的 key 与观察不放在实例上，放在这次尝试自己的上下文里，跟着请求的异步链走。规矩（4.3，评审逐条对）：
//   1 进实例只有两个口子：#streamIn（端口的 attempt(key, observe).stream(options)）与 #enter（目录调用）。实例从不交出去。
//   2 对实例的每一次调用都在 als.run(那个上下文) 里发出：stream()，它的迭代器的每一次 next / return / throw，resolveModel。
//   3 一个迭代器从建到结束只属于一个上下文；新的尝试 = 新的上下文 + 新的迭代器。
//   4 请求上下文只交一次 key，而且只在 resolveApiKey 在这个上下文自己的包装步里被同步调用时交（包装在每一步的同步部分前后把 inStep
//     加一、减一；DSH 0.2.3-alpha.2 在第一次 next() 的同步部分里调它，adapter.ts:436 之前没有 await）。
//   5 别的调用一律带码抛：没有上下文、别的池或别的路由、已关、目录上下文、不在自己的步里、已交过、没有值。永不回 undefined，
//     永不退到别的 key、缺省值或进程环境。
//   6 请求上下文只放行一次上游 fetch，它带的 key 必须是交出去的那把；放行的那一刻清空 key 槽，之后在它名下的 fetch 抛 DUPLICATE_FETCH。
//   7 目录上下文从不放行 fetch。
//   8 观察只记进 fetch 被调用时捕获的那个 observe。
//   9 上下文建好就进建迭代器的 try，包装迭代器在每一种结束时关它（next 兑现 done 或被拒；return、throw 之后），#streamIn 同步抛错时
//     就地关。关 = 标成已关、清掉 key 与 observe。
//   10 每一种拒绝都带码、让这次请求失败；计数与日志是信号，从不代替拒绝。
// 只在第一次 next() 进上下文的那种写错，在这一版 DSH 上没有任何失败信号：所以 #streamIn 是唯一的入口，评审看这一处。
//
// 不只给 Kimi 用（models-page-plan 2.1）：这个文件按「家」给参数（types/kimi-route.d.ts 的 KeyRouteFamily：providers/kimi/family.js、
// providers/opencode/family.js），不给就是 Kimi，行为与只有 Kimi 时相同。一家一个内层、各自载入各自自查，一家不过不拖累另一家。家与家不同的只有：
// pi 的提供方工厂、路由名与文案、哪些模型放行、每个模型的地址怎样定、key 在线上放哪个头、自查用的模型与额度错误的样本、失败怎样认。
// 模型表还能加几条提供方自己没有的（setExtraModels，opencode 线上有而 pi 还不认识的）：换一份新的 profile 表，DSH 的适配器按引用认出来换快照，
// 进行中的请求拿着旧快照，不受影响。
//
// loadDshPi()：插件加载时载入一次（四个 import(常量)，三个说明符的真实路径），交给 checkLoaded() 判定形状、位置、版本，再在一个临时的
// 池内层上用罐头 fetch 跑两遍干跑与按池复用的六段自查（3.8；不联网，合起来 5 秒为限）。不过就照实回 { ok: false, reason }，不抛。
import { AsyncLocalStorage } from 'node:async_hooks'
import { readFile, realpath } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RETRY_POLICY } from '../retry-policy.js'
import { KIMI_FAMILY } from './family.js'

/** @import { KeyRouteFamily, KeyRouteModel, KimiInner, KimiInnerState, KimiInnerStats, KimiRefusalCode, InnerChunk, Observed, ModelInfo } from '../../types/kimi-route.js' */
/** @import { DshPiAdapterInstance, DshPiAdapterOptions, DshPiLoaded, DshPiParts, DshPiProfile, PiModel, PiProvider, PiStreamOptions } from '../../types/kimi-route.js' */

/**
 * @typedef {(url: string | URL | Request, init?: RequestInit) => Promise<Response>} FetchFn
 * @typedef {{ warn: (...args: unknown[]) => void }} Logger
 * @typedef {{ dshPi: string, piAi: string }} TestedPair
 * @typedef {{
 *   id: string,
 *   kind: 'stream' | 'catalog',
 *   pool: string,
 *   route: string,
 *   apiKey: string | undefined,
 *   observe: ((o: Observed) => void) | undefined,
 *   closed: boolean,
 *   keyHandedOut: boolean,
 *   inStep: number,
 *   fetchAdmitted: boolean,
 * }} KimiContext
 *   一次尝试（stream）或一次目录调用（catalog）的上下文。只放这几样，不放请求、块、尝试记录：上下文会被 keep-alive 连接拉住，
 *   比请求活得久（3.8 R13）。目录上下文没有 apiKey、observe。
 */

/** DSH 的 pi 适配器包与 DSH 装着的 pi-ai（import 用常量：tsc 不去找这几个包，插件目录里也不装它们）。 */
const DSH_PI = '@deepseek-ai/dsh-llm-pi-ai'
const DSH_PI_PACKAGE = '@deepseek-ai/dsh-llm-pi-ai/package.json'
const PI_KIMI = '@earendil-works/pi-ai/providers/kimi-coding'
const PI_OPENCODE_GO = '@earendil-works/pi-ai/providers/opencode-go'
const PI_VERSION = '@earendil-works/pi-ai/utils/version'
/** 每家的 pi 提供方从哪个说明符载入（键是 KeyRouteFamily.piFactory，也是那个模块里工厂函数的名字）。 */
const PI_PROVIDERS = Object.freeze({
  kimiCodingProvider: Object.freeze({ specifier: PI_KIMI, load: () => import(PI_KIMI) }),
  opencodeGoProvider: Object.freeze({ specifier: PI_OPENCODE_GO, load: () => import(PI_OPENCODE_GO) }),
})
/** DSH 的安装根：DSH 入口脚本往上第一个 package.json 名为它的目录（3.8 第 3b 条）。 */
const DSH_PACKAGE = '@deepseek-ai/dsh'

/** 本插件的根目录（package.json 所在）。 */
const PLUGIN_ROOT = fileURLToPath(new URL('../../', import.meta.url))

/**
 * ResolvedPiAiProviderProfile 里 DSH 自己补的缺省值，照抄 DSH 0.2.3-alpha.2 的 packages/llm/llm-pi-ai/src/config.ts:47-72
 * （造 profile 的 resolveProfiles 不导出，只能手抄）。这一轮不走图片，这几项只是让 profile 完整。
 */
const PROFILE_DEFAULTS = Object.freeze({
  maxRequestImageBytes: 20 * 1024 * 1024,
  maxRequestImages: 50,
  imageOffloadCountQuantum: 10,
  requestImageBudgetCount: 20,
  requestImagePixelBudget: 2048 * 2048,
})
/** 同上，config.ts:47 的 DEFAULT_STREAM_IDLE_TIMEOUT_MS。 */
const STREAM_IDLE_TIMEOUT_MS = 300_000

/** 空凭据库：DSH 的适配器建的 pi-ai 模型集读不到任何存着的凭据（也就用不上 pi-ai 里 Kimi 的登录）。 */
const EMPTY_STORE = Object.freeze({ read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} })
/** 环境查询一律答「没有」：pi-ai 不会去读进程环境里的 KIMI_API_KEY。 */
const NO_AMBIENT = Object.freeze({ env: async () => undefined, fileExists: async () => false })
/** @type {DshPiAdapterOptions['auth']} */
const AUTH = Object.freeze({ credentials: EMPTY_STORE, authContext: NO_AMBIENT })

/** 载入自查：临时池的名字、整段的时限（罐头 fetch 的地址、用的模型、额度错误的样本由家给，见 KeyRouteFamily.check）。 */
const SELF_CHECK_POOL = 'self-check'
const SELF_CHECK_TIMEOUT_MS = 5_000
/** 文字干跑要看到的块的种类，依次（DSH 0.2.3-alpha.2 对一段文字交来的就是这些，d-load）。 */
const TEXT_CHUNK_KINDS = Object.freeze(['block-start', 'text-delta', 'block-end', 'usage', 'finish'])

/**
 * 只给本文件的载入自查用的内部口子：自查要直接碰实例（S2、S4）、直接调旁观的 fetch（S6）、看上下文对象（S1、S6）。
 * 由 DshPiInner 的静态块在类定义时填上；不导出，模块外拿不到。
 * @type {(inner: DshPiInner) => {
 *   adapter: () => DshPiAdapterInstance,
 *   observer: FetchFn,
 *   current: () => KimiContext | undefined,
 *   withCatalog: <T>(fn: (adapter: DshPiAdapterInstance) => Promise<T>) => Promise<T>,
 * }}
 */
let selfCheckView = () => { throw new Error('key 池路由的内层：自查的内部口子还没建') }

/**
 * 内层自己的拒绝：普通 Error，带不可改的自有 code 与 failure（DSH 认这两个自有属性，L/llm/src/adapter-failure.ts:17-29）。
 * @param {KimiRefusalCode} code @param {string} message
 */
function refusalError(code, message) {
  const error = new Error(message)
  Object.defineProperty(error, 'code', { value: code, enumerable: true, writable: false, configurable: false })
  Object.defineProperty(error, 'failure', { value: Object.freeze({ message, code }), enumerable: true, writable: false, configurable: false })
  return error
}

/** @implements {KimiInner} */
export class DshPiInner {
  /** @type {AsyncLocalStorage<KimiContext>} */
  #als = new AsyncLocalStorage()
  /** @type {DshPiParts['PiAiAdapter']} */
  #PiAiAdapter
  /** @type {string} */
  #pool
  /** @type {string} */
  #route
  /** @type {KeyRouteFamily} */
  #family
  /** pi 的提供方原样（造模型表、发请求都用它）。 @type {PiProvider} */
  #vendor
  /** 只经构造参数给的改道地址（测试、实验）。 @type {string | undefined} */
  #baseUrl
  /** 提供方自己的模型（放行的那几条）。 @type {PiModel[]} */
  #own
  /** cloneModel 拼过的 id：它们的输出上限是照抄来的。 @type {Set<string>} */
  #cloned = new Set()
  /** @type {() => FetchFn} */
  #fetch
  /** @type {Logger} */
  #logger
  /** 手拼提供方的模型表（provider 是路由名，只收文字）。 @type {PiModel[]} */
  #models
  /** 手拼的 profile：一个 Map，profiles() 一直回它（DSH 按这个引用认「配置没变」，adapter.ts:302-311）；只有 setExtraModels 换一个新的。 @type {ReadonlyMap<string, DshPiProfile>} */
  #profiles
  /** 池里那一个只旁观的 fetch（兼守门），认 authorization 里的 key。 @type {FetchFn} */
  #observer
  /** 同上，key 放在别的头里的协议各一个（头的名字 → fetch）。 @type {Map<string, FetchFn>} */
  #observers = new Map()
  /** DSH 的 PiAiAdapter：第一次进口子时才建，之后一直是它。 @type {DshPiAdapterInstance | null} */
  #adapter = null
  #contextSeq = 0
  /** @type {KimiInnerStats} */
  #stats = { constructions: 0, openStreamContexts: 0, refused: {}, replayDegraded: 0, replayDegradeNoContext: 0 }

  static {
    selfCheckView = (inner) => ({
      adapter: () => inner.#instance(),
      observer: inner.#observer,
      current: () => inner.#als.getStore(),
      withCatalog: (fn) => inner.#withCatalog(fn),
    })
  }

  /**
   * @param {DshPiParts & { pool: string, route: string, fetch: () => FetchFn, baseUrl?: string, logger: Logger, family?: KeyRouteFamily }} deps
   *   PiAiAdapter、kimiCodingProvider（别的家是它自己的工厂）：载到的 DSH 安装里那两样（测试给假的）；family：哪一家，缺省 Kimi；pool：池的名字（只进日志与拒绝的消息）；route：路由名，
   *   就是手拼 profile 与模型的 provider；fetch：每次上游请求时现取真正发出去的 fetch；baseUrl：缺省是目录里的地址；logger：拒绝与回放退化各记一行。
   */
  constructor(deps) {
    this.#PiAiAdapter = deps.PiAiAdapter
    this.#pool = deps.pool
    this.#route = deps.route
    this.#fetch = deps.fetch
    this.#logger = deps.logger
    const family = deps.family ?? KIMI_FAMILY
    this.#family = family
    this.#baseUrl = deps.baseUrl
    const factory = deps[family.piFactory]
    if (typeof factory !== 'function') throw new TypeError(family.route + '：没有给 ' + family.piFactory)
    const vendor = factory()
    this.#vendor = vendor
    /** @type {FetchFn} */
    const observer = (url, init) => this.#observe(url, init, null)
    this.#observer = observer
    this.#own = vendor.getModels().filter((model) => family.allows(model)).map((model) => this.#adopt(model))
    this.#models = this.#own
    this.#profiles = this.#profilesOf(this.#models)
  }

  /** pi 的一个模型收进这条路由：provider 换成路由名，只收文字，地址照家的规矩定。 @param {PiModel} model @returns {PiModel} */
  #adopt(model) {
    return { ...model, provider: this.#route, baseUrl: this.#family.modelBaseUrl(model, this.#baseUrl, this.#vendor.baseUrl), input: ['text'] }
  }

  /** 这个模型的请求用的旁观的 fetch：key 放在 authorization 里的共用一个，别的头各一个。 @param {PiModel} model @returns {FetchFn} */
  #observerOf(model) {
    const name = this.#family.keyHeader(model)
    if (name === null) return this.#observer
    let observer = this.#observers.get(name)
    if (observer === undefined) {
      observer = (url, init) => this.#observe(url, init, name)
      this.#observers.set(name, observer)
    }
    return observer
  }

  /** 手拼的提供方与 profile：一张模型表一份。 @param {PiModel[]} models @returns {ReadonlyMap<string, DshPiProfile>} */
  #profilesOf(models) {
    const route = this.#route
    const vendor = this.#vendor
    const baseUrl = this.#baseUrl ?? vendor.baseUrl
    /**
     * 每次请求都查：DSH 交来了自己的 fetch 就带码拒掉（计数、记一行），不丢下、不转交。抛在 pi-ai 建流的那一步里，DSH 收到的是一个
     * error 事件；消息里不写 DSH 当成连接出错去重试的那几个词。
     * @param {PiModel} model @param {PiStreamOptions} options @returns {PiStreamOptions}
     */
    const withObserver = (model, options) => {
      if (options?.fetch !== undefined) throw this.#refuse('FOREIGN_FETCH', this.#als.getStore(), 'DSH 在交给提供方的请求选项里放了它自己的上游请求函数，本模块不替换、也不转交它')
      return { ...options, fetch: this.#observerOf(model) }
    }
    // 同 DSH 给不加 models 设置的 kimi-coding 拼的（L/llm-pi-ai/src/catalog.ts:942-960、provider.ts:145-160），只差三处：auth 只带 apiKey、
    // 模型只收文字、请求选项里多一个旁观的 fetch（DSH 自己交来 fetch 的请求被拒为 FOREIGN_FETCH，见上）。
    // opencode-go 的提供方顶层没有 baseUrl（各模型自带），那就不写这个键。
    /** @type {PiProvider} */
    const piProvider = {
      id: route,
      name: route,
      ...(baseUrl === undefined ? {} : { baseUrl }),
      auth: { apiKey: vendor.auth.apiKey },
      getModels: () => models,
      stream: (model, context, options) => vendor.stream(model, context, withObserver(model, options)),
      streamSimple: (model, context, options) => vendor.streamSimple(model, context, withObserver(model, options)),
    }
    /** @type {DshPiProfile} */
    const profile = {
      provider: route,
      displayName: route,
      ...PROFILE_DEFAULTS,
      streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
      retryPolicy: RETRY_POLICY,
      piProvider,
      modelErrors: new Map(),
      configuredMaxTokens: new Map(),
    }
    return new Map([[route, profile]])
  }

  /**
   * 提供方自己没有的几个模型（整份换掉上一次给的）；同名的以提供方自己的为准，不放行的不收。和现在的一样就什么也不动。
   * @param {PiModel[]} extra @returns {boolean} 模型表变了没有
   */
  setExtraModels(extra) {
    const known = new Set(this.#own.map((model) => model.id))
    const added = extra.filter((model) => !known.has(model.id) && this.#family.allows(model)).map((model) => this.#adopt(model))
    const next = [...this.#own, ...added]
    if (JSON.stringify(next) === JSON.stringify(this.#models)) return false
    this.#models = next
    this.#profiles = this.#profilesOf(next)
    return true
  }

  /**
   * 照提供方自己的一个模型（自查用的那一个，没有就是头一个）拼一个别的 id 的：人手动加的模型用。拼出来的交给 setExtraModels。
   * 窗口由调用方给。输出上限照抄来的只当 pi 缺省发的那个数用，不是这个模型的真实上限：describeModels 里是 null。
   * @param {string} id @param {{ contextWindow: number }} over @returns {PiModel | null} 提供方一个模型都没有是 null
   */
  cloneModel(id, over) {
    const base = this.#own.find((model) => model.id === this.#family.check.model) ?? this.#own[0]
    if (base === undefined) return null
    this.#cloned.add(id)
    return { ...base, id, name: id, contextWindow: over.contextWindow }
  }

  /** 模型表里目录要用的几样（上限、协议、收不收温度；查不到的上限是 null）；推理档位经 resolveModel 问 DSH 的适配器。 @returns {KeyRouteModel[]} */
  describeModels() {
    const own = new Set(this.#own.map((model) => model.id))
    return this.#models.map((model) => ({
      id: model.id, name: model.name, api: String(model.api ?? ''),
      contextWindow: typeof model.contextWindow === 'number' ? model.contextWindow : null,
      maxOutput: typeof model.maxTokens === 'number' && (own.has(model.id) || !this.#cloned.has(model.id)) ? model.maxTokens : null,
      supportsTemperature: /** @type {{ supportsTemperature?: unknown } | undefined} */ (model.compat)?.supportsTemperature !== false && this.#family.acceptsTemperature(model),
    }))
  }

  /** @param {string} apiKey @param {(o: Observed) => void} observe */
  attempt(apiKey, observe) {
    let streamed = false
    return {
      /** @param {unknown} options @returns {AsyncIterable<InnerChunk>} */
      stream: (options) => {
        if (streamed) throw new Error(this.#route + '：同一次尝试只能 stream 一次')
        streamed = true
        return this.#streamIn(this.#openContext('stream', apiKey, observe), options)
      },
    }
  }

  /** 端口的目录：手拼提供方的模型表，就是 DSH 的 listModels 做的那种映射（adapter.ts:347-364）；不进实例、不要 key（3.7）。 @param {string} provider */
  async listModels(provider) {
    if (provider !== this.#route) return []
    return this.#models.map((model) => ({ provider: this.#route, id: model.id, name: model.name, inputModalities: [...model.input] }))
  }

  /** 经池里那一个实例，在一个目录上下文里（DSH 的 resolveModel 不要 key、不发请求）。 @param {string} provider @param {string} model @param {AbortSignal} [signal] */
  resolveModel(provider, model, signal) {
    return this.#withCatalog((adapter) => adapter.resolveModel(provider, model, signal))
  }

  /** 正式内层的计数（副本）。 @returns {KimiInnerStats} */
  stats() {
    return { ...this.#stats, refused: { ...this.#stats.refused } }
  }

  /** 实例：第一次用到时建（在任何上下文之外），之后一直是它。 @returns {DshPiAdapterInstance} */
  #instance() {
    if (this.#adapter === null) {
      const PiAiAdapter = this.#PiAiAdapter
      // 只传这四样：不传 prepareHeaders、headers、identity、resolveAttachments、resolveImageAccess。
      const adapter = new PiAiAdapter({
        profiles: () => this.#profiles,
        resolveApiKey: (provider, _profile) => this.#resolveApiKey(provider),
        auth: AUTH,
        onReplayDegrade: (detail) => this.#onReplayDegrade(detail),
      })
      this.#stats.constructions += 1
      this.#adapter = adapter
    }
    return this.#adapter
  }

  /**
   * @param {'stream' | 'catalog'} kind @param {string} [apiKey] @param {(o: Observed) => void} [observe]
   * @returns {KimiContext}
   */
  #openContext(kind, apiKey, observe) {
    this.#contextSeq += 1
    if (kind === 'stream') this.#stats.openStreamContexts += 1
    return {
      // 序号前带 c（kimi/key#c401）：拒绝的消息进 DSH 交来的失败原文，DSH 按文字分类（L/llm-pi-ai/src/stream.ts 的 classifyPiAiError），
      // 单独的三位数会被当成 HTTP 状态码——第 401 个上下文的拒绝成了 AUTH、第 429 个成了 RATE_LIMIT、第 5xx 个成了 SERVER。
      id: this.#pool + '#c' + this.#contextSeq, kind, pool: this.#pool, route: this.#route,
      apiKey: kind === 'stream' ? apiKey : undefined, observe: kind === 'stream' ? observe : undefined,
      closed: false, keyHandedOut: false, inStep: 0, fetchAdmitted: false,
    }
  }

  /** 关：标成已关，清掉 key 与 observe；请求上下文的计数只减一次。 @param {KimiContext} context */
  #close(context) {
    if (context.closed) return
    context.closed = true
    context.apiKey = undefined
    context.observe = undefined
    if (context.kind === 'stream') this.#stats.openStreamContexts -= 1
  }

  /**
   * 计数、记一行日志（码、池、上下文序号；没有 key），回要抛的错误。
   * @param {KimiRefusalCode} code @param {KimiContext | undefined} context @param {string} what
   */
  #refuse(code, context, what) {
    this.#stats.refused[code] = (this.#stats.refused[code] ?? 0) + 1
    const where = context === undefined ? '池 ' + this.#pool : '池 ' + this.#pool + '，请求 ' + context.id
    const error = refusalError(code, this.#route + ' 的内层拒绝了（' + where + '）：' + what + '（' + code + '）')
    this.#logger.warn(error.message)
    return error
  }

  /**
   * DSH 的适配器要 key 时调（规矩 4、5）。依次查，先中的先抛。
   * @param {string} provider @returns {Promise<string>}
   */
  async #resolveApiKey(provider) {
    const context = this.#als.getStore()
    if (context === undefined) throw this.#refuse('NO_REQUEST_CONTEXT', undefined, '在任何一次请求之外要 key')
    if (context.pool !== this.#pool || provider !== this.#route) throw this.#refuse('CONTEXT_MISMATCH', context, '要的是别的池或别的路由（' + String(provider) + '）的 key')
    if (context.closed) throw this.#refuse('CONTEXT_CLOSED', context, '请求已经结束之后要 key')
    if (context.kind !== 'stream') throw this.#refuse('NOT_A_STREAM_CONTEXT', context, '在目录调用里要 key')
    if (context.inStep <= 0) throw this.#refuse('NOT_IN_OWN_STEP', context, '不在这次请求自己的那一步里要 key')
    if (context.keyHandedOut) throw this.#refuse('KEY_ALREADY_ISSUED', context, '这次请求的 key 已经交出去过')
    const apiKey = context.apiKey
    if (typeof apiKey !== 'string' || apiKey === '') throw this.#refuse('MISSING_CREDENTIAL', context, '这次请求没有 key')
    context.keyHandedOut = true
    return apiKey
  }

  /**
   * 只旁观的 fetch 兼守门（规矩 6–8）：查过就原样转交 url 与 init（同一个对象，不加不改），读回应的状态码与 retry-after。
   * @param {string | URL | Request} url @param {RequestInit | undefined} init @param {string | null} keyHeader key 放在哪个头里原样发；null 是 authorization 的 Bearer
   * @returns {Promise<Response>}
   */
  async #observe(url, init, keyHeader) {
    const context = this.#als.getStore()
    if (context === undefined) throw this.#refuse('NO_REQUEST_CONTEXT', undefined, '在任何一次请求之外发上游请求')
    if (context.closed) throw this.#refuse('CONTEXT_CLOSED', context, '请求已经结束之后发上游请求')
    if (context.kind !== 'stream') throw this.#refuse('NOT_A_STREAM_CONTEXT', context, '在目录调用里发上游请求')
    if (context.fetchAdmitted) throw this.#refuse('DUPLICATE_FETCH', context, '同一次请求的第二个上游请求')
    // 在副本上读，不改 init
    const bearer = new Headers(init?.headers).get('authorization')
    const matches = keyHeader === null ? bearer === 'Bearer ' + context.apiKey : bearer === null && new Headers(init?.headers).get(keyHeader) === context.apiKey
    if (!context.keyHandedOut || typeof context.apiKey !== 'string' || !matches) {
      throw this.#refuse('KEY_MISMATCH', context, '上游请求带的不是这次请求交出去的 key')
    }
    context.fetchAdmitted = true
    context.apiKey = undefined
    const observe = context.observe
    const response = await this.#fetch()(url, init)
    observe?.({ status: response.status, retryAfter: response.headers.get('retry-after') })
    return response
  }

  /** DSH 在请求的函数体里同步调（adapter.ts:454-456）。 @param {{ provider: string, model: string, reason: string }} detail */
  #onReplayDegrade(detail) {
    const context = this.#als.getStore()
    if (context === undefined) {
      this.#stats.replayDegradeNoContext += 1
      return
    }
    this.#stats.replayDegraded += 1
    this.#logger.warn(this.#route + '：' + detail.provider + '/' + detail.model + ' 历史里的回放状态用不上，那条消息按与提供方无关的内容发送（'
      + detail.reason + '；请求 ' + context.id + '）')
  }

  /**
   * 口子一（规矩 1–3、9）：在这个上下文里建内层的迭代器，回一个每一步都在这个上下文里、并标明「这是它自己的步」的包装迭代器。
   * @param {KimiContext} context @param {unknown} options @returns {AsyncIterableIterator<InnerChunk>}
   */
  #streamIn(context, options) {
    /** @type {AsyncIterator<InnerChunk>} */
    let iterator
    try {
      const adapter = this.#instance()
      iterator = this.#als.run(context, () => adapter.stream(options)[Symbol.asyncIterator]())
    } catch (error) {
      this.#close(context)
      throw error
    }
    /** @template T @param {() => T} call @returns {T} */
    const step = (call) => this.#als.run(context, () => {
      context.inStep += 1
      try {
        return call()
      } finally {
        context.inStep -= 1
      }
    })
    /** @param {() => Promise<IteratorResult<InnerChunk>>} call @param {boolean} last @returns {Promise<IteratorResult<InnerChunk>>} */
    const settle = (call, last) => {
      /** @type {Promise<IteratorResult<InnerChunk>>} */
      let pending
      try {
        pending = Promise.resolve(step(call))
      } catch (error) {
        pending = Promise.reject(error)
      }
      return pending.then((result) => {
        if (last || result.done === true) this.#close(context)
        return result
      }, (error) => {
        this.#close(context)
        throw error
      })
    }
    const inner = iterator
    return {
      [Symbol.asyncIterator]() { return this },
      next: (...value) => settle(() => inner.next(...value), false),
      return: (value) => settle(() => (typeof inner.return === 'function' ? inner.return(value) : Promise.resolve({ done: true, value })), true),
      throw: (error) => settle(() => (typeof inner.throw === 'function' ? inner.throw(error) : Promise.reject(error)), true),
    }
  }

  /**
   * 口子二：在一个目录上下文里把实例交给 fn。调用方在 finally 里关上下文（#withCatalog）。
   * @template T @param {KimiContext} context @param {(adapter: DshPiAdapterInstance) => T} fn @returns {T}
   */
  #enter(context, fn) {
    const adapter = this.#instance()
    return this.#als.run(context, () => fn(adapter))
  }

  /** @template T @param {(adapter: DshPiAdapterInstance) => Promise<T>} fn @returns {Promise<T>} */
  async #withCatalog(fn) {
    const context = this.#openContext('catalog')
    try {
      return await this.#enter(context, fn)
    } finally {
      this.#close(context)
    }
  }
}

/**
 * 内层的拒绝计数合成的一句（kimiStatus 用，4.5）：哪一种拒绝过几次；一次都没有回 null。
 * FOREIGN_FETCH 不算本插件的缺陷（types/kimi-route.d.ts 的 KimiRefusalCode）：说的是 DSH 变了（在交给提供方的请求选项里放了自己的 fetch），
 * 另写一句。今天到不了：DSH 一交 fetch，载入自查 S1 就不过，正式内层不建。
 * @param {KimiInnerStats} stats @param {string} [route] @returns {string | null}
 */
export function describeRefusals(stats, route = KIMI_FAMILY.route) {
  const counted = Object.entries(stats.refused).filter(([, count]) => (count ?? 0) > 0)
  const defects = counted.filter(([code]) => code !== 'FOREIGN_FETCH').map(([code, count]) => code + ' ' + count + ' 次')
  const foreign = counted.find(([code]) => code === 'FOREIGN_FETCH')?.[1] ?? 0
  const parts = []
  if (defects.length > 0) parts.push(route + ' 的内层拒绝过请求：' + defects.join('、') + '（本插件的缺陷，请报告）')
  if (foreign > 0) parts.push(route + ' 的内层拒绝过 DSH 自己交来上游请求函数的请求：FOREIGN_FETCH ' + foreign + ' 次（DSH 变了，本插件不替换、也不转交它）')
  return parts.length === 0 ? null : parts.join('；')
}

/**
 * 自查用的罐头回应：本模块造给自己看的回应，不是发出去的请求。回应头里的 content-type、retry-after 让自查分辨是谁的回应，
 * 所以这里要写回应头（第 5 节守门对这个函数豁免）。
 * @param {number} status @param {Record<string, string>} headers @param {string} body @returns {Response}
 */
export function cannedResponse(status, headers, body) {
  return new Response(body, { status, headers })
}

/** 一段 SSE：一句文字，然后 stop（同 openai 兼容接口的流）。 @param {string} text @param {KeyRouteFamily} family */
function cannedSse(text, family) {
  /** @param {Record<string, unknown>} choice */
  const chunk = (choice) => ({ id: family.route + '-self-check', object: 'chat.completion.chunk', created: 0, model: family.check.model, choices: [{ index: 0, ...choice }] })
  return [
    chunk({ delta: { role: 'assistant', content: '' }, finish_reason: null }),
    chunk({ delta: { content: text }, finish_reason: null }),
    chunk({ delta: {}, finish_reason: 'stop', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
  ].map((entry) => 'data: ' + JSON.stringify(entry) + '\n\n').join('') + 'data: [DONE]\n\n'
}

/** 错误的码与消息（载不到、自查出错时写进原因）。 @param {unknown} error */
function describeError(error) {
  const code = typeof error === 'object' && error !== null && typeof (/** @type {{ code?: unknown }} */ (error)).code === 'string' ? /** @type {{ code: string }} */ (error).code : null
  const message = error instanceof Error ? error.message : String(error)
  return code === null ? message : code + ' ' + message
}

/** @param {string} child @param {string} parent */
function isInside(child, parent) {
  const base = parent.endsWith(sep) ? parent.slice(0, -1) : parent
  return child === base || child.startsWith(base + sep)
}

/** @param {Partial<Record<string, number>>} before @param {Partial<Record<string, number>>} after @returns {Record<string, number>} */
function refusalDelta(before, after) {
  /** @type {Record<string, number>} */
  const delta = {}
  for (const [code, count] of Object.entries(after)) {
    const grown = (count ?? 0) - (before[code] ?? 0)
    if (grown !== 0) delta[code] = grown
  }
  return delta
}

/** @param {Record<string, number>} counts */
const formatCounts = (counts) => (Object.keys(counts).length === 0 ? '无' : Object.entries(counts).map(([code, count]) => code + ' ' + count).join('、'))

/** @param {Record<string, number>} a @param {Record<string, number>} b */
const sameCounts = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([code, count]) => b[code] === count)

/** @param {unknown} error */
const codeOf = (error) => (typeof error === 'object' && error !== null ? /** @type {{ code?: unknown }} */ (error).code ?? null : null)

/**
 * 载入自查第 2 条：形状。不对回一句原因。
 * @param {DshPiLoaded['modules']} modules @param {KeyRouteFamily} family
 * @returns {{ parts: DshPiParts, dshPi: string, piAi: string } | string}
 */
function checkShape(modules, family) {
  const { PiAiAdapter, dshPiVersion, piAiVersion } = modules
  const factory = modules[family.piFactory]
  if (typeof PiAiAdapter !== 'function') return 'DSH 的 pi 包里没有 PiAiAdapter 这个类'
  const prototype = /** @type {Record<string, unknown>} */ (PiAiAdapter.prototype ?? {})
  const missing = ['stream', 'listModels', 'resolveModel'].filter((name) => typeof prototype[name] !== 'function')
  if (missing.length > 0) return 'DSH 的 PiAiAdapter 没有 ' + missing.join('、')
  if (typeof factory !== 'function') return 'DSH 装着的 pi-ai 里没有 ' + family.piFactory
  if (typeof dshPiVersion !== 'string' || dshPiVersion === '') return '读不到 DSH 的 pi 包的版本'
  if (typeof piAiVersion !== 'string' || piAiVersion === '') return '读不到 DSH 装着的 pi-ai 的版本'
  return {
    parts: { PiAiAdapter: /** @type {DshPiParts['PiAiAdapter']} */ (PiAiAdapter), [family.piFactory]: factory },
    dshPi: dshPiVersion,
    piAi: piAiVersion,
  }
}

/**
 * 第 6 条交来的 failure 只能有这几个键：code、message 两版 DSH 都有；status、providerRetryAfterMs、requestId 是 DSH 0.3 的 pi 适配器
 * 照最后一个回应补的（llm-pi-ai 的 responseFacts），0.2.3-alpha.2 不给。traceId 是 DSH 0.4 的 LlmFailure 多出来的可选字段
 * （0.4.0-alpha.1 的 packages/llm/llm/src/types.ts:60）：它的 pi 适配器今天不发，0.2、0.3 的类型里没有它，永远不发。
 * 别的键一个也不放：这条就是为了看出 DSH 的内层换了形状。
 */
const QUOTA_FAILURE_KEYS = Object.freeze(['code', 'message', 'status', 'providerRetryAfterMs', 'requestId', 'traceId'])

/**
 * 载入自查第 6 条：额度干跑交来的 failure 的形状。code、message 要在且是字符串；新版补的四项给了就核：罐头应答是 429、retry-after 1，
 * 所以 status 只能是 429、providerRetryAfterMs 只能是 1000，requestId、traceId 是不空的字符串（罐头应答不带这两个号，给了也只核类型）。
 * 对回 null，不对回一句原因。
 * @param {unknown} failure
 * @returns {string | null}
 */
function quotaFailureFault(failure) {
  if (typeof failure !== 'object' || failure === null) return 'failure 不是对象'
  const record = /** @type {Record<string, unknown>} */ (failure)
  const unknown = Object.keys(record).filter((key) => !QUOTA_FAILURE_KEYS.includes(key))
  if (unknown.length > 0) return 'failure 多出不认识的键 ' + unknown.join('、')
  if (typeof record.code !== 'string' || typeof record.message !== 'string') return 'failure 的 code、message 不在或不是字符串'
  if ('status' in record && record.status !== 429) return 'failure 的 status 是 ' + JSON.stringify(record.status) + '，应为 429'
  if ('providerRetryAfterMs' in record && record.providerRetryAfterMs !== 1000) return 'failure 的 providerRetryAfterMs 是 ' + JSON.stringify(record.providerRetryAfterMs) + '，应为 1000'
  if ('requestId' in record && (typeof record.requestId !== 'string' || record.requestId === '')) return 'failure 的 requestId 不是不空的字符串'
  if ('traceId' in record && (typeof record.traceId !== 'string' || record.traceId === '')) return 'failure 的 traceId 不是不空的字符串'
  return null
}

/**
 * 载入自查第 5、6 条与 S2–S7：在一个临时的池内层上，用罐头 fetch（不联网）。过了回 null，不过回一句写明是哪一段的原因。
 * 整个过程只建一个实例；各段的拒绝计数要恰好等于这一段故意引出的。临时池的计数不并进正式内层。
 * @param {DshPiParts} parts @param {KeyRouteFamily} family
 * @returns {Promise<string | null>}
 */
async function selfCheck(parts, family) {
  const { route } = family
  const { model: checkModel, baseUrl: checkBaseUrl, keyPrefix } = family.check
  const mark = route + '-self-check:'
  const said = route + ' self-check '
  const quotaBody = JSON.stringify(family.check.quotaBody)
  /** @type {Array<{ tag: string, bearer: string | null, agent: string | null, context: KimiContext | undefined, keySlotEmpty: boolean }>} */
  const calls = []
  /** S6：在第一个上游请求里、同一个上下文中再调一次旁观的 fetch 得到的结果。 @type {{ code: unknown, keySlotEmpty: boolean } | null} */
  let second = null
  /** 各段的罐头回答：状态码、retry-after、延迟（毫秒）；S3、S5 故意倒着回答。 @type {Record<string, { status: number, retryAfter: string | null, delay: number }>} */
  const plans = {
    s1: { status: 200, retryAfter: null, delay: 0 },
    quota: { status: 429, retryAfter: '1', delay: 0 },
    s3a: { status: 200, retryAfter: '60', delay: 60 },
    s3b: { status: 200, retryAfter: '5', delay: 5 },
    s5a: { status: 200, retryAfter: '51', delay: 60 },
    s5b: { status: 200, retryAfter: '52', delay: 5 },
    s6: { status: 200, retryAfter: null, delay: 0 },
  }
  const inner = new DshPiInner({ ...parts, pool: SELF_CHECK_POOL, route, fetch: () => canned, baseUrl: checkBaseUrl, logger: { warn: () => {} }, family })
  const view = selfCheckView(inner)
  /** @type {FetchFn} */
  const canned = async (_url, init) => {
    const request = new Headers(init?.headers)
    const body = typeof init?.body === 'string' ? init.body : ''
    const at = body.indexOf(mark)
    const tag = at < 0 ? '' : /^\w*/.exec(body.slice(at + mark.length))?.[0] ?? ''
    const context = view.current()
    calls.push({ tag, bearer: request.get('authorization'), agent: request.get('user-agent'), context, keySlotEmpty: context?.apiKey === undefined })
    if (tag === 's6' && second === null) {
      second = { code: 'ADMITTED', keySlotEmpty: context?.apiKey === undefined }
      const slot = second
      await view.observer(checkBaseUrl + '/chat/completions', init).then(() => {}, (error) => { slot.code = codeOf(error) })
    }
    const plan = plans[tag]
    if (plan === undefined) return cannedResponse(500, { 'content-type': 'text/plain' }, said + ': unexpected request')
    if (plan.delay > 0) await new Promise((resolve) => setTimeout(resolve, plan.delay))
    return cannedResponse(plan.status, {
      'content-type': plan.status === 200 ? 'text/event-stream' : 'application/json',
      ...(plan.retryAfter === null ? {} : { 'retry-after': plan.retryAfter }),
    }, plan.status === 200 ? cannedSse(said + tag, family) : quotaBody)
  }
  /** @param {string} tag */
  const request = (tag) => ({ provider: route, model: checkModel, messages: [{ role: 'user', content: [{ type: 'text', text: mark + tag }] }] })
  /** 一次尝试：取完它的块，记下 observe 收到的。 @param {string} apiKey @param {string} tag */
  const run = async (apiKey, tag) => {
    /** @type {Observed[]} */
    const observed = []
    /** @type {InnerChunk[]} */
    const chunks = []
    /** @type {unknown} */
    let thrown = null
    try {
      for await (const chunk of inner.attempt(apiKey, (o) => observed.push(o)).stream(request(tag))) chunks.push(chunk)
    } catch (error) {
      thrown = error
    }
    return { chunks, observed, thrown }
  }
  /** @param {InnerChunk[]} chunks */
  const textOf = (chunks) => chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => String(chunk.text)).join('')
  /** @param {string} tag */
  const callsOf = (tag) => calls.filter((call) => call.tag === tag)
  /** 一次文字尝试的毛病（没有回 null）。 @param {Awaited<ReturnType<typeof run>>} result @param {string} tag @param {string} apiKey @param {string | null} retryAfter */
  const textFault = (result, tag, apiKey, retryAfter) => {
    if (result.thrown !== null) return '抛出 ' + describeError(result.thrown)
    const kinds = result.chunks.map((chunk) => chunk.type)
    if (kinds.join(',') !== TEXT_CHUNK_KINDS.join(',')) return '块的种类是 ' + kinds.join(',') + '，' + JSON.stringify(result.chunks.at(-1)?.reason ?? null)
    if (result.chunks.at(-1)?.reason?.kind !== 'stop') return 'finish 不是 stop'
    if (textOf(result.chunks) !== said + tag) return '文字不对'
    const mine = callsOf(tag)
    if (mine.length !== 1) return '罐头 fetch 被调 ' + mine.length + ' 次'
    const call = mine[0]
    if (call?.bearer !== 'Bearer ' + apiKey) return '上游请求带的不是这次尝试的 key'
    if (call.context?.kind !== 'stream' || !call.context.keyHandedOut || !call.context.fetchAdmitted || !call.keySlotEmpty) return '上游请求不在这次尝试的上下文里，或 key 没交出、没清掉'
    if (result.observed.length !== 1 || result.observed[0]?.status !== 200 || result.observed[0]?.retryAfter !== retryAfter) return '观察是 ' + JSON.stringify(result.observed)
    if (!call.context.closed) return '取完之后上下文没关'
    return null
  }
  /**
   * 跑一段：毛病、或拒绝计数与这一段故意引出的不符，都回原因。
   * @param {string} label @param {Record<string, number>} expected @param {() => Promise<string | null>} body
   */
  const segment = async (label, expected, body) => {
    const before = inner.stats().refused
    const fault = await body()
    if (fault !== null) return label + '：' + fault
    const delta = refusalDelta(before, inner.stats().refused)
    if (!sameCounts(delta, expected)) return label + '：拒绝计数是' + formatCounts(delta) + '，应为' + formatCounts(expected)
    return null
  }
  const segments = [
    () => segment('S1（文字干跑）', {}, async () => {
      const key = keyPrefix + '1'
      const fault = textFault(await run(key, 's1'), 's1', key, null)
      if (fault !== null) return fault
      const agent = callsOf('s1')[0]?.agent
      if (typeof agent !== 'string' || !agent.startsWith('deepseek-harness/')) return '线上的标识不是 DSH 的名字（' + String(agent) + '）'
      if (inner.stats().openStreamContexts !== 0) return '还有开着的上下文'
      return null
    }),
    () => segment('第 6 条（额度干跑）', {}, async () => {
      const result = await run(keyPrefix + 'quota', 'quota')
      if (result.thrown !== null) return '抛出 ' + describeError(result.thrown)
      const [usage, finish] = result.chunks
      if (result.chunks.length !== 2 || usage?.type !== 'usage' || finish?.type !== 'finish' || finish.reason?.kind !== 'error') return '交来的是 ' + JSON.stringify(result.chunks)
      const failure = finish.reason.failure
      if (failure === undefined) return 'finish 里没有 failure'
      const shape = quotaFailureFault(failure)
      if (shape !== null) return shape
      if (result.observed.length !== 1 || result.observed[0]?.status !== 429 || result.observed[0]?.retryAfter !== '1') return '观察是 ' + JSON.stringify(result.observed)
      const verdict = family.classify(failure, result.observed[0])
      if (verdict.kind !== 'quota') return '认不出额度用尽（' + failure.code + '：' + failure.message + '）'
      if (callsOf('quota').length !== 1) return '罐头 fetch 被调 ' + callsOf('quota').length + ' 次'
      return null
    }),
    () => segment('S2（上下文之外）', { NO_REQUEST_CONTEXT: 1 }, async () => {
      const before = calls.length
      const outcome = await view.adapter().stream(request('s2'))[Symbol.asyncIterator]().next().then(() => 'NEXT_RESOLVED', codeOf)
      if (outcome !== 'NO_REQUEST_CONTEXT') return '第一次 next() 的结果是 ' + String(outcome)
      if (calls.length !== before) return '罐头 fetch 被调了'
      return null
    }),
    () => segment('S3（两个上下文、key 不同）', {}, async () => {
      const [a, b] = [keyPrefix + '3a', keyPrefix + '3b']
      const [ra, rb] = await Promise.all([run(a, 's3a'), run(b, 's3b')])
      return textFault(ra, 's3a', a, '60') ?? textFault(rb, 's3b', b, '5')
    }),
    () => segment('S4（目录上下文）', { NOT_A_STREAM_CONTEXT: 1, NO_REQUEST_CONTEXT: 1 }, async () => {
      const before = calls.length
      const refusedBefore = inner.stats().refused
      const info = await inner.resolveModel(route, checkModel)
      if (info.provider !== route || info.id !== checkModel || info.inputModalities.join(',') !== 'text') return 'resolveModel 回的是 ' + JSON.stringify({ provider: info.provider, id: info.id, inputModalities: info.inputModalities })
      const byResolve = refusalDelta(refusedBefore, inner.stats().refused)
      if (Object.keys(byResolve).length !== 0) return 'resolveModel 引出了拒绝（' + formatCounts(byResolve) + '）'
      if (calls.length !== before) return 'resolveModel 让罐头 fetch 被调了'
      const inCatalog = await view.withCatalog((adapter) => adapter.listModels(route)).then(() => 'LISTED', codeOf)
      if (inCatalog !== 'NOT_A_STREAM_CONTEXT') return '目录上下文里调 listModels 的结果是 ' + String(inCatalog)
      const outside = await view.adapter().listModels(route).then(() => 'LISTED', codeOf)
      if (outside !== 'NO_REQUEST_CONTEXT') return '上下文之外调 listModels 的结果是 ' + String(outside)
      if (calls.length !== before) return '罐头 fetch 被调了'
      return null
    }),
    () => segment('S5（两个上下文、同一把 key）', {}, async () => {
      const key = keyPrefix + '5'
      const [ra, rb] = await Promise.all([run(key, 's5a'), run(key, 's5b')])
      return textFault(ra, 's5a', key, '51') ?? textFault(rb, 's5b', key, '52')
    }),
    () => segment('S6（一个上下文只放行一次）', { DUPLICATE_FETCH: 1 }, async () => {
      const key = keyPrefix + '6'
      const fault = textFault(await run(key, 's6'), 's6', key, null)
      if (fault !== null) return fault
      const outcome = /** @type {{ code: unknown, keySlotEmpty: boolean } | null} */ (second)
      if (outcome === null) return '没走到第二次 fetch'
      if (outcome.code !== 'DUPLICATE_FETCH') return '第二次 fetch 的结果是 ' + String(outcome.code)
      if (!outcome.keySlotEmpty) return '放行之后上下文里还有 key'
      return null
    }),
    // 规矩 9 的后一半：关 = 清掉 key 与 observe。放行时清 key 由 S6 看；这一段看一个还没放行、没交 key 就关了的上下文
    // （请求里的模型不存在：DSH 在这次尝试自己的步里、要 key 之前读模型就失败，adapter.ts:419-433）。上下文比请求活得久（R13）。
    () => segment('S7（放行之前就关）', {}, async () => {
      const before = calls.length
      /** @type {KimiContext | undefined} */
      let seen
      const absent = { provider: route, get model() { seen = view.current(); return checkModel + '-absent' }, messages: [] }
      try {
        for await (const _chunk of inner.attempt(keyPrefix + '7', () => {}).stream(absent)) { /* 取完 */ }
      } catch {
        // 失败的样子不管：DSH 抛也好、交 finish{error} 也好
      }
      if (seen?.kind !== 'stream') return '读模型时不在这次尝试的上下文里'
      if (calls.length !== before) return '罐头 fetch 被调了'
      if (!seen.closed) return '取完之后上下文没关'
      if (seen.keyHandedOut || seen.apiKey !== undefined || seen.observe !== undefined) return '放行之前关的上下文里还有 key 或 observe'
      return null
    }),
  ]
  for (const next of segments) {
    const fault = await next()
    if (fault !== null) return fault
  }
  const stats = inner.stats()
  if (stats.constructions !== 1) return '自查建了 ' + stats.constructions + ' 个实例'
  if (stats.openStreamContexts !== 0) return '自查结束时还有 ' + stats.openStreamContexts + ' 个开着的上下文'
  return null
}

/**
 * 判定载到的东西（3.8 第 2–6 条与 S2–S7）。载入与判定分开：测试给假的模块对象、路径与安装根，走到每一条判定。
 * 过了才建正式的内层（实例此刻还不建，第一次用到时才建）。
 * @param {DshPiLoaded & {
 *   pluginRoot: string, installRoot: string | null,
 *   tested: TestedPair[],
 *   fetch: () => FetchFn, baseUrl?: string, logger: Logger, family?: KeyRouteFamily,
 * }} input
 *   pluginRoot：本插件目录的真实路径；installRoot：DSH 的安装根（找不到是 null）；tested：验过的几对版本（testedVersions），一对也没有是空表；
 *   fetch、baseUrl、logger：给正式内层；family：哪一家，缺省 Kimi。
 * @returns {Promise<KimiInnerState>}
 */
export async function checkLoaded(input) {
  try {
    const family = input.family ?? KIMI_FAMILY
    const shape = checkShape(input.modules, family)
    if (typeof shape === 'string') return { ok: false, reason: shape }
    const resolved = Object.values(input.resolved)
    const inPlugin = resolved.filter((path) => isInside(path, input.pluginRoot))
    if (inPlugin.length > 0) return { ok: false, reason: 'DSH 的 pi 包是从本插件目录里载的，不是 DSH 安装里那一份（' + inPlugin.join('、') + '）' }
    /** @type {string[]} */
    const warnings = []
    const installRoot = input.installRoot
    const outside = installRoot === null ? resolved : resolved.filter((path) => !isInside(path, join(installRoot, 'node_modules')))
    if (outside.length > 0) {
      warnings.push(family.route + ' 载到的 DSH pi 包不在 DSH 的安装里（' + (installRoot === null ? '找不到 DSH 的安装根；' : '') + outside.join('、') + '），只在 npm 装法上验过')
    }
    if (input.tested.length === 0) {
      warnings.push('本插件的 package.json 里没有写测过的版本，没法核对 DSH 的 pi 包（' + shape.dshPi + '）与 pi-ai（' + shape.piAi + '）')
    } else if (!input.tested.some((pair) => pair.dshPi === shape.dshPi && pair.piAi === shape.piAi)) {
      // tools/bridge-harness/rows/d03-load.mjs 按「forge-kimi 只在 … 上验过」认这一句
      const pairs = input.tested.map((pair) => pair.dshPi + ' 配 pi-ai ' + pair.piAi).join('、')
      warnings.push('DSH 的 pi 包是 ' + shape.dshPi + ' 配 pi-ai ' + shape.piAi + '，' + family.route + ' 只在 ' + pairs + ' 上验过')
    }
    const checking = selfCheck(shape.parts, family)
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    const expired = new Promise((resolve) => {
      timer = setTimeout(() => resolve('载入自查 ' + SELF_CHECK_TIMEOUT_MS / 1000 + ' 秒内没跑完'), SELF_CHECK_TIMEOUT_MS)
      timer.unref()
    })
    /** @type {unknown} */
    let fault
    try {
      fault = await Promise.race([checking, expired])
    } finally {
      clearTimeout(timer)
      checking.catch(() => {}) // 超时后还在跑的自查：结果不再有人要，它的失败也不留成未处理的 rejection
    }
    if (fault !== null) return { ok: false, reason: '载入自查不过：' + String(fault) }
    const inner = new DshPiInner({
      ...shape.parts, pool: family.provider + '/' + family.pool, route: family.route, fetch: input.fetch, logger: input.logger, family,
      ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }),
    })
    return { ok: true, inner, versions: { dshPi: shape.dshPi, piAi: shape.piAi }, warnings, stats: () => inner.stats() }
  } catch (error) {
    return { ok: false, reason: '载入自查出错（' + describeError(error) + '）' }
  }
}

/** 缺省的载入：四个 import(常量)，三个说明符的真实路径。 @param {KeyRouteFamily} family @returns {Promise<DshPiLoaded>} */
async function loadModules(family) {
  const provider = PI_PROVIDERS[family.piFactory]
  const dshPi = await import(DSH_PI)
  const dshPiPackage = await import(DSH_PI_PACKAGE, { with: { type: 'json' } })
  const piProvider = await provider.load()
  const piVersion = await import(PI_VERSION)
  /** @param {string} specifier */
  const located = async (specifier) => realpath(fileURLToPath(import.meta.resolve(specifier)))
  return {
    modules: {
      PiAiAdapter: dshPi.PiAiAdapter,
      [family.piFactory]: piProvider[family.piFactory],
      dshPiVersion: dshPiPackage.default?.version,
      piAiVersion: piVersion.PI_AI_VERSION,
    },
    resolved: { dshPi: await located(DSH_PI), piKimi: await located(provider.specifier), piVersion: await located(PI_VERSION) },
  }
}

/** DSH 的安装根（3.8 第 3b 条）：从入口脚本的真实路径往上，第一个 package.json 名为 @deepseek-ai/dsh 的目录；找不到是 null。 @param {string | undefined} entry */
async function findInstallRoot(entry) {
  if (typeof entry !== 'string' || entry === '') return null
  let dir
  try {
    dir = dirname(await realpath(entry))
  } catch {
    return null // 入口脚本的路径解析不了：当作找不到安装根（只告警）
  }
  for (;;) {
    try {
      const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
      if (manifest?.name === DSH_PACKAGE) return dir
    } catch {
      // 这一层没有（或读不了）package.json：再往上找
    }
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/**
 * 验过的几对版本（DSH 的 pi 包配它装着的 pi-ai，3.1）：本插件 package.json 的 forgeKimiTested，只写在那一处。同一份清单里两个可选 peer
 * 的范围恰好是这张表里的版本，由测试核。peer 各写各的范围，说不出哪个配哪个，所以另有这张表。没写、读不到是空表；形状不对的项不算。
 * 每加一对，先在那一版 DSH 上真跑过整机行（tools/bridge-harness）。
 * @returns {Promise<TestedPair[]>}
 */
async function testedVersions() {
  try {
    const manifest = JSON.parse(await readFile(join(PLUGIN_ROOT, 'package.json'), 'utf8'))
    const table = Array.isArray(manifest?.forgeKimiTested) ? manifest.forgeKimiTested : []
    return table.filter((/** @type {any} */ pair) => typeof pair?.dshPi === 'string' && typeof pair?.piAi === 'string')
  } catch {
    return [] // 读不了本插件的 package.json：当作没写测过的版本（只告警）
  }
}

/**
 * 载入 DSH 的 pi 包并自查（3.8）。插件加载时调一次；不抛，不留未处理的 rejection：载不到、判定不过都回 { ok: false, reason }。
 * @param {{ fetch: () => FetchFn, logger: Logger, baseUrl?: string, load?: () => Promise<DshPiLoaded>, family?: KeyRouteFamily }} options
 *   fetch：每次上游请求时现取（插件给 () => globalThis.fetch）；baseUrl：只经这里给回环地址（测试、实验），缺省是目录里的；load：缺省是真的载入；
 *   family：哪一家（providers/kimi/family.js、providers/opencode/family.js），缺省 Kimi。
 * @returns {Promise<KimiInnerState>}
 */
export async function loadDshPi(options) {
  const family = options.family ?? KIMI_FAMILY
  try {
    /** @type {DshPiLoaded} */
    let loaded
    try {
      loaded = await (options.load ?? (() => loadModules(family)))()
    } catch (error) {
      return { ok: false, reason: '载不到 DSH 的 pi 包（' + describeError(error) + '）' }
    }
    let pluginRoot = PLUGIN_ROOT
    try {
      pluginRoot = await realpath(PLUGIN_ROOT)
    } catch {
      // 插件目录的真实路径取不到：照写下的路径比（链接装入时才有差别）
    }
    return await checkLoaded({
      ...loaded,
      pluginRoot,
      installRoot: await findInstallRoot(process.argv[1]),
      tested: await testedVersions(),
      fetch: options.fetch,
      logger: options.logger,
      family,
      ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    })
  } catch (error) {
    return { ok: false, reason: '载入出错（' + describeError(error) + '）' }
  }
}
