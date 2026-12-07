// providers/runtime/claude-pure：Claude 的两个纯函数，不载入 Agent SDK，也不载入任何会载入它的文件。
// 桥的号池（host/runtime-pool.js）在 tsc 的程序里：它要是 import providers/runtime/claude-sdk.js，那个文件的 import() 就把 SDK 的声明拉进程序
// （tsconfig.json 开头的说明）。所以号池要的两样放在这里，claude-sdk.js 与 index.js 照旧从这里拿，原来的 import 都不用改。
import { homedir } from 'node:os'
import { join } from 'node:path'

/** @param {unknown} value */
const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null)

/**
 * 会话流里的 rate_limit_event → 额度窗口（给之后的模型桥用：回合进行时免费拿到的读数）。
 * 实测：事件带 unifiedWindows，一次给出多个窗口；utilization 是 0–1 的小数，resetsAt 是 epoch 秒。
 * 没有 unifiedWindows 时只有事件本身描述的那一个窗口。
 * @param {any} info SDKRateLimitEvent.rate_limit_info
 * @returns {Array<{ kind: string, usedPercent: number | null, resetsAt: number | null, status: string | null }>}
 */
export function parseClaudeRateLimitEvent(info) {
  if (info === null || typeof info !== 'object') return []
  const toWindow = (/** @type {string} */ kind, /** @type {any} */ entry) => {
    const fraction = finite(entry?.utilization)
    return {
      kind,
      usedPercent: fraction === null ? null : Math.max(0, Math.round(fraction * 1000) / 10),
      resetsAt: finite(entry?.resetsAt),
      status: typeof entry?.status === 'string' ? entry.status : null,
    }
  }
  const unified = info.unifiedWindows
  if (unified !== null && typeof unified === 'object') {
    return Object.entries(unified).filter(([, entry]) => entry !== null && typeof entry === 'object').map(([kind, entry]) => toWindow(kind, entry))
  }
  if (typeof info.rateLimitType !== 'string') return []
  return [toWindow(info.rateLimitType, info)]
}

/**
 * Claude 缺省槽的登录目录：环境里的 CLAUDE_CONFIG_DIR，没有就是家目录下的 .claude。盘点（index.js 的 discoverSlots）与号池（launch）同用这一个解析。
 * @param {Record<string, string | undefined>} env
 * @param {string} [home]
 */
export function claudeDefaultConfigDir(env, home = homedir()) {
  return env.CLAUDE_CONFIG_DIR ?? join(home, '.claude')
}
