// S1（claude-bridge 方案第 9 节补）的夹具：盘点、读数与登录起的子进程该拿到什么环境。值都是编的，路径都在 /nonexistent/ 下。
// tests/claude.test.mjs、tests/login.test.mjs 共用：每一路把 PARENT 当作 DSH 进程的环境交进去，断言子进程拿到的恰好是 PASSING 加上这一路自己设的。

/** 中立名单（core/child-env.js 的 PASS_THROUGH 与 LC_*）上的：原样放行。 */
export const PASSING = Object.freeze({
  PATH: '/nonexistent/bin', HOME: '/nonexistent/home', USER: 'someone', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', LC_TIME: 'C', TZ: 'UTC',
  TMPDIR: '/nonexistent/tmp', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: 'localhost', NODE_EXTRA_CA_CERTS: '/nonexistent/ca.pem',
})

/**
 * 不该给官方工具的：另一个账号的长期 token 引用名与值、别家的 key、DSH 自己的变量、一个随便起名的；
 * 再加继承来的 Claude / Anthropic 变量、会让它开浏览器的、名单外的代理写法与运行时开关。
 */
export const DECOYS = Object.freeze({
  FORGE_SUBSCRIPTION_CLAUDE_TOKEN_OTHERSLOT: 'invented-other-account-token',
  KIMI_CODING_API_KEY: 'invented-kimi-key',
  XAI_API_KEY: 'invented-xai-key',
  OPENCODE_API_KEY: 'invented-opencode-key',
  DEEPSEEK_API_KEY: 'invented-deepseek-key',
  DSH_HOME: '/nonexistent/dsh-home',
  SOME_UNRELATED_NAME: 'whatever',
  CLAUDECODE: '1',
  CLAUDE_CODE_OAUTH_TOKEN: 'invented-inherited-token',
  ANTHROPIC_API_KEY: 'invented-anthropic-key',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
  BROWSER: 'open',
  DISPLAY: ':0',
  WAYLAND_DISPLAY: 'wayland-0',
  XDG_CONFIG_HOME: '/nonexistent/xdg',
  https_proxy: 'http://127.0.0.1:9',
  NODE_OPTIONS: '--require /nonexistent/preload.js',
})

/** 交进去的「DSH 进程的环境」：两样混在一起，外加一个值是 undefined 的（不该出现）。 */
export const PARENT = Object.freeze({ ...DECOYS, ...PASSING, UNSET_ONE: undefined })
