// providers/types：两类供应商的契约。本文件只有类型说明，没有运行时代码。
//
// KeyProvider —— 只有 API key。见 ./key/index.js。
//   { id, kind: 'key', capabilities: { quota: 'live' | 'unknown' }, credentialRefs, quota?(…) }
//
// RuntimeProvider —— 由插件自己持有官方 runtime 的长驻会话。第一阶段只实现其中不需要会话的部分
// （见 ./runtime/index.js 的 RuntimeProviderM1）；完整契约如下，在接入官方 runtime 的阶段实现：

/**
 * @typedef {{ type: 'text', text: string }
 *   | { type: 'thinking', text: string }
 *   | { type: 'tool-call', id: string, name: string, input: unknown }
 *   | { type: 'usage', inputTokens?: number, outputTokens?: number }
 *   | { type: 'rate-limit', windows: Array<{ kind: string, scope?: string, usedPercent: number | null, resetsAt: string | null, status: string | null }> }
 *   | { type: 'done', reason: 'completed' | 'tool-use' | 'interrupted' }
 *   | { type: 'error', code: string, message: string, retryAfterMs?: number }} RuntimeEvent
 *
 * @typedef {{ id: string, accountId: string, nativeSessionId: string | null }} RuntimeSession
 *
 * @typedef {{
 *   id: 'claude' | 'chatgpt' | 'agy',
 *   capabilities(): { stream: boolean, steer: boolean, resume: boolean, models: boolean },
 *   start(accountId: string, options?: { model?: string, resume?: string }): Promise<RuntimeSession>,
 *   prompt(session: RuntimeSession, input: unknown, options?: { signal?: AbortSignal }): AsyncIterable<RuntimeEvent>,
 *   steer?(session: RuntimeSession, input: unknown): Promise<{ status: 'queued' | 'dispatched' | 'unsupported' }>,
 *   close(session: RuntimeSession): Promise<void>,
 *   quota(accountId: string): Promise<{ windows: any[] } | null>,
 * }} RuntimeProvider
 *
 * 约束（与计划里的硬约束一致）：
 *   - 只驱动官方 runtime（Claude Agent SDK / codex app-server / agy acp），登录由官方工具完成；
 *     唯一的例外是用户批准的 Grok：由 providers/grok 原生接入（自己登录、刷新、发模型请求），不经官方 runtime；
 *   - 不读、不刷新、不转发 runtime 自己保存的登录凭据；不直连订阅后端；不伪造客户端标识；
 *   - quota() 拿不到就返回 null，由上层显示「查不到」。
 */
export {}
