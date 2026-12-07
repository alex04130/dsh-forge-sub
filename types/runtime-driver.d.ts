// 桥的运行时驱动（03 §2.7、claude-bridge 方案 4.1）：MB §3.0 的 NativeDriver 改名、去掉 chatgpt。运行时从不加载这个文件；
// 实现与假实现写 `@implements`，由 tsc 查。成员一律写成函数类型属性，不用方法写法（理由同 types/state.d.ts 开头）。
// 真实现：bridge/drivers/claude.js 的 ClaudeDriver（以后 G1 过了还有 AgyDriver）；假实现：tests/fakes/scripted-driver.js 的 ScriptedDriver。
// 两边跑同一份契约 tests/contracts/runtime-driver.contract.js。桥的公共部分只读 traits、只调这里的方法，不比 id 或路由名（03 §2.7「不按家分支」）。

/** 各家原生的不同，公共部分只看这几项。取值列全：claude 是 many / null / structured / meta-line，agy 是 one / 180000 / text / none。 */
export type DriverTraits = {
  /** 一次采样里原生调 DSH 工具的次数：claude 'many'，agy 'one'。 */
  readonly callsPerSampling: 'many' | 'one'
  /** 挂起中的调用原生最多等多久（毫秒）：agy 180000；claude 不限，null。 */
  readonly holdLimitMs: number | null
  /** 种子的原生格式：claude 'structured'（会话行），agy 'text'（文字种入）。 */
  readonly seed: 'structured' | 'text'
  /** 工具结果在原生里的尾巴：claude 'meta-line'；agy 'none'（文字种入，不需要）。 */
  readonly resultsTail: 'meta-line' | 'none'
}

/** 推给原生的一段输入。眼下只收文字（目录的 inputModalities 是 ['text']）。 */
export type Item = { type: 'text', text: string }

/** 中立的种子（bridge/transcript.js 从 DSH 历史写出，各家驱动再写成自己的原生格式）。 */
export type SeedItem =
  | { kind: 'user', content: Item[] }
  | { kind: 'assistant', text: string }
  | { kind: 'tool-call', callId: string, name: string, args: unknown }
  | { kind: 'tool-result', callId: string, text: string, isError: boolean }

/** 交给原生的一件 DSH 工具：名字已经是原生那边的（bridge/tools.js 规整过），参数是 JSON Schema。 */
export type ToolSpec = { name: string, description: string, inputSchema: Record<string, unknown> }

/**
 * 起原生用的账号：号池 launch 回的槽目录与登录方式。不带令牌，也不带凭据引用名（G37）：长期 token 账号的令牌由驱动在起进程那一刻
 * 经构造参数交进来的 resolveToken 现取，进环境对象就交给 SDK，不挂在任何对象上，绝不进命令行参数。
 */
export type OpenAccount = { accountId: string, configDir: string, auth: 'login' | 'token' }

/** 起一个原生会话（改设定一律重建，没有 configure / resume / fork）。 */
export type OpenSpec = {
  account: OpenAccount
  model: string
  /** DSH 给了档位才有。 */
  effort?: string
  system: string
  tools: ToolSpec[]
  seed: SeedItem[]
  /** prompt：种子之后推这一段开始一个回合；resumeAtResults：种子停在工具结果上，从那里续跑（C-resume）。 */
  start: { prompt: Item[] } | { resumeAtResults: true }
  /** DSH 这一步的取消信号（给了才有）：已中止就不起；初始化结果回来时已中止就关掉、以 ABORTED 拒绝，一条都不推。 */
  signal?: AbortSignal
}

/**
 * 一次性调用（MB §2.6：带 purpose 或没有 sessionId 的请求）：没有工具、没有种子，历史已由 bridge/transcript.js 的 oneShot 写成一段文字。
 * maxTokens 是 DSH 给的输出上限（给了才有）。
 */
export type OneShotSpec = {
  account: OpenAccount
  model: string
  effort?: string
  system: string
  prompt: string
  maxTokens?: number
  /** 同 OpenSpec.signal。 */
  signal?: AbortSignal
}

/**
 * 原生交来的事件。失败已是 DSH 失败码（各家驱动自己的失败表，例如 bridge/drivers/claude-failures.js）；scope 说额度失败挡住的是整号还是这个模型，
 * 别的失败是 null。message 给 DSH 看，可以带上游原文；交给号池前由 bridge/failures.js 换成不带原文的 RuntimeFailure。
 * quota 的 info 是原生的额度事件原样（Claude 是 SDKRateLimitEvent.rate_limit_info），转换在号池里（RuntimePool.reportRateLimit）。
 * usage 是这次采样交过用量（半截流的判据）；原生没报的数不写（查不到不当 0），输入、输出缺一样 DSH 就拿不到这一步的 usage。
 */
export type NativeEvent =
  | { type: 'block-start', block: 'text' | 'reasoning' }
  | { type: 'text', delta: string }
  | { type: 'reasoning', delta: string }
  | { type: 'tool-call', id: string, name: string, args: unknown }
  | { type: 'block-end' }
  | { type: 'usage', inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number }
  | { type: 'sampling-end', callIds: string[] }
  | { type: 'turn-end', reason: 'stop' | 'max-tokens' | 'interrupted' }
  | { type: 'quota', info: unknown }
  | { type: 'failure', code: string, message: string, scope: 'account' | 'model' | null, retryAfterMs?: number }
  | { type: 'heartbeat' }
  | { type: 'dead', reason: string }

export interface NativeSession {
  /** 只有泵读它。跳出 for await（迭代器的 return）就是关掉这个会话：会话要活下去，读的一方就从不跳出（E0-7）。 */
  events: AsyncIterable<NativeEvent>
  /** new-turn 的输入，或 continue 时的插话。会话关了就拒绝。 */
  push: (items: Item[]) => Promise<void>
  /** 答一个原生交来的调用；不认得的 callId、会话关了都拒绝。 */
  answer: (callId: string, result: { text: string, isError: boolean }) => Promise<void>
  /** 中断当前回合：之后这一回合不再出内容，以 turn-end 或 dead 收尾。 */
  interrupt: () => Promise<void>
  /** 关掉原生（可以重复调）：之后 events 结束，push、answer 拒绝。 */
  close: () => Promise<void>
  /** 原生进程此刻的常驻内存（字节）；不知道或已关是 null。 */
  rss: () => number | null
  /**
   * 收尾超时之后强杀原生子进程（SIGKILL），给泵的 forceKill（bridge/pump.js）。子进程的句柄在各家会话自己手里（Claude 的经
   * spawnClaudeCodeProcess 起、留在 ClaudeSession 上）；不起子进程的假实现可以不给。
   */
  forceKill?: () => void
}

export interface RuntimeDriver {
  readonly id: 'claude' | 'agy'
  readonly traits: DriverTraits
  open: (spec: OpenSpec) => Promise<NativeSession>
  /** 一次性调用的临时原生会话：推一条 user 开始唯一的一回合；回合收尾后调用方关掉它。 */
  oneShot: (spec: OneShotSpec) => Promise<NativeSession>
  /** 原生的运行时能不能用（Claude：SDK 载入并自查过）；不能用以带原因的错误拒绝（G24：路由照样登记、不列模型）。 */
  ready: () => Promise<void>
}
