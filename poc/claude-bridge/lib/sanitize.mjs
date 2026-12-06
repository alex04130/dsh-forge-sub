// 证据里不留开发机的布局、不留夹具凭据的值：路径换成占位，凭据值换成 <fixture-credential>，邮箱打码。
// 先按给的对照换（路径也按 CLI 的项目目录名那样把非字母数字换成 - 再换一遍），再兜底：任何用户主目录、Claude Code 的会话临时目录、其余的 /tmp 路径都换掉。
/** @param {Array<[string, string]>} pairs [原文, 占位]，长的先换 */
export function makeScrubber(pairs) {
  const expanded = pairs.filter(([from]) => typeof from === 'string' && from.length > 3)
    .flatMap(([from, to]) => (from.startsWith('/') ? [[from, to], [from.replace(/[^A-Za-z0-9]/g, '-'), `${to.replace(/[<>]/g, '').toUpperCase().replace(/-/g, '_')}`]] : [[from, to]]))
  const list = expanded.sort((a, b) => b[0].length - a[0].length)
  const scrubString = (s) => {
    let out = s
    for (const [from, to] of list) out = out.split(from).join(to)
    return out
      .replace(/\/home\/[A-Za-z0-9._-]+/g, '<home>')
      .replace(/-home-[A-Za-z0-9._]+(?=-|$)/g, '-home-<user>')
      .replace(/\/tmp\/claude-\d+\/[^\s"'`)]*/g, '<tmp-path>')
      .replace(/\/tmp\//g, '<tmp>/') // 沙箱里的 /tmp 是它自己的 tmpfs（例如 CLI 的 cc-socks-<uid>/）
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => `***@${m.split('@')[1]}`)
  }
  const scrub = (v) => {
    if (typeof v === 'string') return scrubString(v)
    if (Array.isArray(v)) return v.map(scrub)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrubString(k), scrub(x)]))
    return v
  }
  return scrub
}

export const clip = (s, head = 400, tail = 160) => (typeof s !== 'string' || s.length <= head + tail + 20 ? s : `${s.slice(0, head)} …[${s.length} chars]… ${s.slice(-tail)}`)
