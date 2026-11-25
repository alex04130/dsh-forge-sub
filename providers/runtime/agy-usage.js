// providers/runtime/agy-usage：解析官方 agy CLI 自己给出的额度与模型列表。纯函数，不起进程。
//
// 数据来源（2026-11-25 在 agy 1.5.16 上实测，夹具见 tests/fixtures/agy-usage.json、agy-models.tsv）：
//   agy -p "/usage" --output-format json   （"/quota" 是同一个命令的别名）
//     → 不消耗额度（num_turns=0，token 全为 0），约 2 秒返回；
//     → command.data.groups[].buckets[]{ id, name, window: 'weekly' | '5h', remaining_fraction, reset_time }
//     → 没用过的窗口 reset_time 是 1970-01-01T00:00:00Z，表示「没有重置时刻」，必须当空值。
//   agy models
//     → 每行「模型 id<TAB>显示名」，第一行是提示语。
// 额度按模型组分池（例如「Gemini Models」与「Claude and GPT models」），组名进窗口的 scope。

/** @param {unknown} value */
function isoOrNull(value) {
  if (typeof value !== 'string' || value === '') return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) || ms <= 0 ? null : new Date(ms).toISOString()
}

/**
 * 从组的说明文字里取出组内模型的显示名。格式变了就返回空数组（不猜）。
 * @param {unknown} description
 * @returns {string[]}
 */
function groupModelNames(description) {
  if (typeof description !== 'string') return []
  const match = /Models within this group:\s*(.+)$/i.exec(description.trim())
  if (match === null) return []
  return match[1].split(',').map((name) => name.trim().replace(/\.$/, '')).filter((name) => name !== '')
}

/**
 * @param {unknown} payload agy -p "/usage" --output-format json 的整个输出（已 JSON.parse）
 * @returns {{
 *   windows: Array<{ kind: string, scope: string, usedPercent: number | null, resetsAt: string | null, status: null }>,
 *   groups: Array<{ name: string, modelNames: string[] }>,
 * }}
 * @throws 输出不是预期结构时抛带 code 的错误（调用方据此标「查不到」，不能当成空额度）。
 */
export function parseAgyUsage(payload) {
  const data = /** @type {any} */ (payload)?.command?.data
  const groups = data?.groups
  if (/** @type {any} */ (payload)?.status !== 'SUCCESS' || !Array.isArray(groups)) {
    throw Object.assign(new Error('agy /usage 的输出不是预期的结构'), { code: 'QUOTA_UPSTREAM_ERROR' })
  }
  const windows = []
  const outGroups = []
  for (const group of groups) {
    const name = typeof group?.name === 'string' && group.name !== '' ? group.name : null
    if (name === null) continue
    outGroups.push({ name, modelNames: groupModelNames(group.description) })
    for (const bucket of Array.isArray(group.buckets) ? group.buckets : []) {
      const fraction = typeof bucket?.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction) ? bucket.remaining_fraction : null
      windows.push({
        kind: typeof bucket?.window === 'string' && bucket.window !== '' ? bucket.window : 'unknown',
        scope: name,
        usedPercent: fraction === null ? null : Math.round((1 - Math.max(0, Math.min(1, fraction))) * 10000) / 100,
        resetsAt: isoOrNull(bucket?.reset_time),
        status: null,
      })
    }
  }
  return { windows, groups: outGroups }
}

/**
 * @param {string} output agy models 的标准输出
 * @returns {Array<{ id: string, label: string }>}
 */
export function parseAgyModels(output) {
  const models = []
  for (const line of String(output).split(/\r?\n/)) {
    const tab = line.indexOf('\t')
    if (tab <= 0) continue
    const id = line.slice(0, tab).trim()
    const label = line.slice(tab + 1).trim()
    if (id === '' || /\s/.test(id)) continue
    models.push({ id, label: label === '' ? id : label })
  }
  return models
}

/**
 * 把模型列表按额度组归类：显示名以「组内模型名」开头的归入该组（"Gemini 4 Neon (High)" → "Gemini 4 Neon"）。
 * 归不进任何组的模型留在 ungrouped 里，调用方不得替它假设一个池。
 * @param {Array<{ id: string, label: string }>} models
 * @param {Array<{ name: string, modelNames: string[] }>} groups
 * @returns {{ byGroup: Record<string, string[]>, ungrouped: string[] }}
 */
export function groupAgyModels(models, groups) {
  /** @type {Record<string, string[]>} */
  const byGroup = Object.fromEntries(groups.map((group) => [group.name, []]))
  const ungrouped = []
  for (const model of models) {
    // 取匹配到的最长名字，避免 "Orchestrator" 之类的短名抢走更具体的匹配。
    let best = null
    for (const group of groups) {
      for (const name of group.modelNames) {
        if ((model.label === name || model.label.startsWith(name + ' ')) && (best === null || name.length > best.name.length)) best = { group: group.name, name }
      }
    }
    if (best === null) ungrouped.push(model.id)
    else byGroup[best.group].push(model.id)
  }
  return { byGroup, ungrouped }
}
