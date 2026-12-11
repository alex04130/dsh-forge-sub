// @ts-check
// 子进程环境：白名单（MB §3.0「子进程环境：白名单」，评审 evidence #3；claude-bridge 方案 4.1）。这里是中立的一半：
//   - 从 DSH 进程的环境里只放行 MB §3.0 列的几个：PATH、HOME、USER、LANG、LC_*、TZ、TMPDIR、HTTP_PROXY、HTTPS_PROXY、NO_PROXY、
//     NODE_EXTRA_CA_CERTS。别的一个都不继承——继承来的 ANTHROPIC_*（会让 CLI 改走 API key 或别的地址）、CLAUDE*（账号目录、令牌、
//     续跑开关都由桥自己定）、MCP_TOOL_TIMEOUT、MAX_MCP_OUTPUT_TOKENS（桥自己设）尤其不行。
//   - 各家驱动再把自己设的变量（账号目录、长期 token、MCP 输出上限、续跑开关之类，MB §3.0「桥自己设」）作为 own 交进来，盖在上面。
//     own 里不许有 ANTHROPIC_ 开头的：桥只用官方 CLI 自己的登录，不给它指 API key 或地址。
// 本文件不读 process.env 以外的东西、不写日志；返回的是新对象，不改传进来的。
// 原在 bridge/env.js。S1（方案第 9 节补）起 providers/runtime/ 的盘点、读数与登录也用它，而这个仓库里 providers/ 不引 bridge/（桥引 providers/
// 与 core/），所以挪到 core/，原有的名字与内容不变；桥与 providers/runtime/ 都从这里引，名单只有这一份。另加 blankedEnv（宿主的终端服务用，见它的说明）。

/** 原样放行的变量名（MB §3.0）。 */
export const PASS_THROUGH = Object.freeze(['PATH', 'HOME', 'USER', 'LANG', 'TZ', 'TMPDIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS'])
/** 按前缀放行的（区域设置一族）。 */
export const PASS_THROUGH_PREFIXES = Object.freeze(['LC_'])

const PASS = new Set(PASS_THROUGH)

/** 这个继承来的变量放不放行。 @param {string} name */
export function passesThrough(name) {
  return PASS.has(name) || PASS_THROUGH_PREFIXES.some((prefix) => name.startsWith(prefix) && name.length > prefix.length)
}

/**
 * 子进程的环境：parent 里白名单上的变量，再盖上 own。own 里值为 undefined 的跳过（驱动可以按情形给）；不是字符串的、ANTHROPIC_ 开头的抛错。
 * @param {Record<string, string | undefined>} parent 一般是 process.env
 * @param {Record<string, string | undefined>} [own] 桥（驱动）自己设的变量
 * @returns {Record<string, string>}
 */
export function childEnv(parent, own = {}) {
  /** @type {Record<string, string>} */
  const env = {}
  for (const [name, value] of Object.entries(parent)) {
    if (typeof value === 'string' && passesThrough(name)) env[name] = value
  }
  for (const [name, value] of Object.entries(own)) {
    if (value === undefined) continue
    if (/^ANTHROPIC_/i.test(name)) throw new Error('桥不给子进程设 ' + name + '：只用官方 CLI 自己的登录')
    if (typeof value !== 'string') throw new TypeError('子进程环境变量 ' + name + ' 的值要是字符串')
    env[name] = value
  }
  return env
}

/**
 * 交给「会把父进程环境并进来」的起进程服务的环境：env 原样，再把 parent 里 env 没有的每个名字写成空串。
 * DSH 的终端服务（subprocess-local 的 spawnTerminal）起进程时先取 DSH 进程自己的环境（去掉名字像凭据的与 DSH_*），再把交去的 env 盖在上面，
 * 没有替换整份环境的选项；所以白名单之外的只能逐个置空，子进程里它们在、值是空的。parent 要是 DSH 进程的环境（一般就是 process.env）。
 * @param {Record<string, string | undefined>} parent
 * @param {Record<string, string>} env 已按白名单拼好的环境（childEnv 的结果）
 * @returns {Record<string, string>}
 */
export function blankedEnv(parent, env) {
  /** @type {Record<string, string>} */
  const out = {}
  for (const name of Object.keys(parent)) if (!Object.hasOwn(env, name)) out[name] = ''
  for (const [name, value] of Object.entries(env)) out[name] = value
  return out
}
