# @forge/subscription

dsh-forge 的订阅模块。只管这几件事：

- **订阅与余额**：供应商 → 账号 → 额度窗口 / 余额 / 冷却，以及在面板里登录和管理账号。
- **模型与提供商**：侧栏的第二个页面，四个标签。「模型」按系列列出各家的模型，拨上下文、思考强度、输出上限，改显示名、温度、附加提示词，决定在不在 DSH 的模型选择器里显示；「提供商」是各家的账号、登录与模型映射；「全局设置」是「允许自动换号」总闸与各家的「主动换号」；「统计」是 DSH 里各条路由（DSH 自带的也算）从装上那天起的调用次数与 token。改一样存一样。只有走本模块路由的家能改，别家只能看。
- **Grok 订阅的模型路由**：经面板登录的 Grok 账号，在 DSH 里是一条模型路由 `forge-grok`（DSH 模型选择器里也叫 `forge-grok`），见下文「Grok 原生接入」。
- **ChatGPT 订阅的模型路由**：经面板常规登录的 ChatGPT 账号，在 DSH 里是一条模型路由 `forge-chatgpt-codex`（DSH 模型选择器里叫 `forge-chatgpt`），见下文「ChatGPT 原生接入」。
- **Kimi 号池的模型路由**：Kimi 的几把 API key 一个号池，在 DSH 里是一条模型路由 `forge-kimi`（选择器里也叫 `forge-kimi`），见下文「Kimi key 号池」。
- **OpenCode Go 号池的模型路由**：OpenCode Go 的几把 API key 一个号池，一条模型路由 `forge-opencode`（GLM、DeepSeek、Kimi、Qwen、MiniMax、GPT、Claude 等），见下文「OpenCode key 号池」。

面板长什么样、为什么这样做，依据是规划期间的笔记：原型的逐元素规格（`prototype-spec.md`）、用户自己的话（`user-intent.md`）、各家官方登录流程的实测（`login-flows.md`）。这些笔记连同各家线上约定的整理，单独保存，不在本仓库里；本仓库的文档和代码注释里写作「规划笔记/sub/<文件名>」。宿主与面板之间的接口约定在 `docs/panel-contract.md`。

它不碰会话、消息和 forge 的面板；forge 通过进程内服务 `ctx.forgeSubscription` 使用它。Grok、ChatGPT 与 Kimi 号池的路由只经 DSH 的模型服务接进来，自己不读写会话。

目标宿主：DSH 0.4.0-rc.1、0.4.0-alpha.1、0.3.0-rc.4、0.2.3-alpha.2，四版上都验过（`engines.dsh` 是 `>=0.2.3-alpha.1 <0.5.0-0`；范围里别的版本没验过）。宿主半部是纯 ESM JavaScript，没有构建步骤。运行时只有 key 池路由 `forge-kimi`、`forge-opencode` 用到 DSH 的包：它们的请求由 DSH 自带的 pi 适配器（`@deepseek-ai/dsh-llm-pi-ai` 的 `PiAiAdapter`，连同它带的 `@earendil-works/pi-ai`）在 DSH 进程里发出，用的是 DSH 安装里的那一份（`package.json` 里写成可选的 `peerDependencies`，插件目录里不装），线上报 DSH 自己的名字（`deepseek-harness/<版本> (+…) dsh-profile/<profile>`）；这条路由上本插件不写、不传任何客户端标识。只有 `providers/kimi/dsh-pi.js` 一个文件碰这两个包。它载入时自查一遍：载不到、或用不了时，只有 `forge-kimi` 不可用并写明原因；版本不是测过的几对之一（DSH 的 pi 包 0.2.3-alpha.2 配 pi-ai 1.6.0，0.3.0-rc.4 配 1.11.0，0.4.0-alpha.1 配 1.11.0；表在 `package.json` 的 `forgeKimiTested`，两个 peer 的范围恰好盖住表里的版本）时只告警。宿主半部别的功能都不依赖 DSH 的包。

## 安装与运行

```sh
# 需要 PATH 上有 pnpm（dsh plugin 把参数原样转给 profile 目录里的 pnpm）
dsh plugin --profile web add ~/.dsh/forge-subscription   # 以链接方式装入，并自动加进 profile 的 bundle 列表
dsh web --no-open                                         # 打印带 token 的地址
```

左栏会多出「订阅与余额」入口。改了宿主半部要重启 `dsh web`；改 `client/index.js` 页面会自动重载。

卸载：`dsh plugin --profile web remove @forge/subscription`。状态目录不会被删除。

## 测试

```sh
npm ci          # 装上 devDependencies（tsc 要用）
npm test        # 先 tsc --noEmit，再 node --expose-gc --test --test-timeout=120000 tests/*.test.mjs（一条测试两分钟没完就算失败，不挂住）；不联网、不需要任何账号、不起任何官方 CLI（Grok、ChatGPT、Kimi 的测试用假的 fetch 与本机的假服务）
```

起真插件入口（`plugin.js` 的 `apply`）的测试，都要先调 `tests/kimi-harness.mjs` 的 `isolateRuntimes`（今天不盘点账号的也调）：插件盘点各家官方 runtime（`inventory`、`models`、填 key 都会盘点）时会在这台机器上找 `agy`、`~/.claude`，找到就用本机的登录起它们。

这条规矩由 `tests/isolation-guard.test.mjs` 守着，认不出的写法一律算不过：`apply` 的 `commands` 要用 `isolateRuntimes(…)` 回的那一份；不经插件入口、直接调 `createRuntimeProviders` 的，`commands` 里 `agy`、`claude` 要指到不存在的路径或 `process.execPath`，并带 `loadClaudeSdk`（`NO_CLAUDE_SDK` 或本文件写的假函数）；`readClaudeSlot` 带 `loadSdk`，`agyLogin`、`claudeAuthLogin` 带 `spawn`。

在装了官方 CLI 并登录过的机器上，用 `npm run test:sandbox` 跑：它在断网的 bwrap 沙箱里跑同一条 `npm test`，用户目录换成假的，`agy`、`claude`、`codex` 等换成只记账的假命令，跑完报出假命令被调了几次（不是 0 就算失败）、起了几次子进程、有没有代码试着连回环以外的地址。运行目录由环境变量 `SUB_SANDBOX_SCRATCH` 定。`npm test` 固定跳过 3 条：对真的 DSH 安装跑的契约是另一条命令 `sh tools/dsh-contract/run.sh <安装前缀>…`（也在这个沙箱里跑，见「DSH 或 Node 升级时」）。

## 供应商

| id | 类型 | 额度从哪里读 | 账号从哪里来 |
|---|---|---|---|
| `claude` | runtime | 官方 Agent SDK 的结构化用量（不发消息、不发起对话回合、不消耗额度） | 缺省登录目录 `~/.claude`，或另加的 `CLAUDE_CONFIG_DIR` |
| `chatgpt` | runtime（原生登录） | 插件自己读 `GET https://chatgpt.com/backend-api/wham/usage`（后台最多每 5 分钟一次），并在每次推理后读响应头 `x-codex-*` | 在面板里常规登录（插件原生的 OAuth 贴回或设备码，凭据进 DSH 凭据库）；不运行 `codex`，不看 `~/.codex` 或任何 `CODEX_HOME`，见「ChatGPT 原生接入」 |
| `agy` | runtime | `agy -p "/usage" --output-format json`（不消耗额度） | 缺省是当前用户的家目录，或另加的每账号一个 `HOME`（agy 的 `--app-data-dir` 只有 `agy acp` 认，换 `HOME` 才能让额度也读得到） |
| `opencode` | key | `GET https://opencode.ai/zen/go/v1/usage` | 凭据引用 `OPENCODE_API_KEY`、`OPENCODE_API_KEY_2` … `OPENCODE_API_KEY_6` |
| `kimi` | key | `GET https://api.kimi.com/coding/v1/usages`：两种写法都认——`usages` 报 5 小时、7 天（可能没有）与两个月度窗口（月度额度不带 scope，code 带 scope `code`）；旧写法报 5 小时与 7 天。Kimi 2026-12-24 起新老套餐都取消了周额度：`usages` 报出了窗口而里面没有 7 天的，就不显示周窗口，旧写法里留着的那个 0% 的周不拿来补。没报的窗口不显示（写法取自第三方项目的问题报告与 Kimi 帮助中心；老套餐的写法 2026-12-03、12-05 对过真实响应；Kimi 不写值为 0 的计数字段） | 凭据引用 `KIMI_CODING_API_KEY`、`KIMI_CODING_API_KEY_2` … `KIMI_CODING_API_KEY_6` |
| `grok` | key + 原生登录 | key：查不了，如实显示；登录账号：插件自己读 `GET https://cli-chat-proxy.grok.com/v1/billing?format=credits` | 凭据引用 `XAI_API_KEY`、`GROK_BUILD_ACCESS_TOKEN`；或在面板里登录（插件原生的设备码登录，凭据进 DSH 凭据库） |
| `deepseek` | key | `GET https://api.deepseek.com/user/balance` | 凭据引用 `DEEPSEEK_API_KEY` |

key 型的密钥只通过 DSH 凭据库按引用名解析，本插件不保存密钥；状态文件里只有引用名。在面板里填的 key 也是写进 DSH 凭据库。Grok 与 ChatGPT 登录账号的凭据（访问令牌、刷新令牌、到期时间、身份）也只在 DSH 凭据库里，账号登记里只有引用名。

## 登录

面板里的登录按钮（每种方式一个：「OAuth 登录」「设备码登录」「长期 token」「添加 API key」，按契约里方式的 `kind`）与「重新登录」调起的是各家官方工具自己的登录流程；本插件只在官方工具和面板之间转手几样东西：官方工具给出的链接、用户贴回的代码。Grok 与 ChatGPT 是例外：登录由插件自己完成（见下文「Grok 原生接入」「ChatGPT 原生接入」）。

| 供应商 | 方式 | 调起的官方流程 | 面板里 |
|---|---|---|---|
| chatgpt | OAuth 登录（排前） | 插件原生：Codex 客户端的 OAuth（`https://auth.openai.com/oauth/authorize`，PKCE，回调写 `http://localhost:1455/auth/callback`，本机不监听） | 授权链接；在任何一台电脑的浏览器里同意，浏览器最后停在打不开的 `localhost:1455` 页面，把地址栏整段贴回面板，插件自己核对、换令牌 |
| chatgpt | 设备码登录 | 插件原生：`https://auth.openai.com/api/accounts/deviceauth/*` | 链接 `https://auth.openai.com/codex/device` + 码，插件自己轮询。账号要在 ChatGPT 设置 → 安全里开着设备码登录；没开的，OpenAI 的验证页自己会拦下并说明，面板不另写提示（主人 2026-11-27 定） |
| claude | 登录 | `claude auth login` | 链接；授权页给一段代码，贴回面板 |
| claude | 长期 token | `claude setup-token`（经宿主的伪终端） | 同上；token 存进 DSH 凭据库。这种 token 只有推理权限，**额度读不到** |
| agy | 登录 | `agy acp --login` | Google 链接；贴回授权码 |
| grok | 登录 | 插件原生的设备码登录：`https://auth.x.ai/oauth2/device/code`，用 Grok Build 的公开客户端与它申请的十个 scope | 链接 + 码，插件自己轮询；成功后凭据包写进 DSH 凭据库 |
| opencode / kimi / grok / deepseek | API key | — | 填 key，写进 DSH 凭据库，随即读一次确认 |

- Kimi 与 DeepSeek 只用 API key。
- 各家的登录方式只在它的官方 CLI 装了的时候才提供（`claude`、`agy`；在 `PATH`、`~/.local/bin` 里找，也可以用配置项 `commands` 指到别处）。Grok 与 ChatGPT 的登录不需要任何 CLI，凭据库能写就提供。
- grok 可以同时有两种账号：API key 账号，和登录的账号。grok 的登录账号由插件自己读 `billing` 与 `user` 接口，API key 账号没有可查的接口。
- 新增的账号各有一个专用目录，在状态目录的 `accounts/<供应商>/<随机名>/` 下：Claude 用作 `CLAUDE_CONFIG_DIR`，Antigravity 用作 `HOME`。里面的登录状态由官方工具自己读写，本插件从不打开。登录没成，目录会被删掉；移除面板加的账号时也一并删掉。Kimi 只用 API key、没有账号目录：每次加载时 `accounts/kimi/` 下的东西都删掉，不是 API key 的 Kimi 账号记录也连同它们的读数、冷却、会话游标、allowlist 里的名字一起拿掉（`store/state.js` 的 `retireKimiLoginAccounts`，有事可做时记一行日志，删不掉的下次加载再删）。（以前经官方 codex 登录的 ChatGPT 账号在 `accounts/chatgpt/` 下有自己的 `CODEX_HOME`；那条路 2026-11-27 退役，加载时还留着的这种目录一并删掉，见「ChatGPT 原生接入」。）
- Grok 与 ChatGPT 的登录账号没有目录：账号只有一个生成的 id，登录得到的凭据包写进 DSH 凭据库的 `FORGE_SUBSCRIPTION_GROK_<id>` / `FORGE_SUBSCRIPTION_CHATGPT_<id>`，账号登记里只记这个引用名。重新登录覆盖同一条；移除账号时删掉它；登录没成（或服务端随即不认）不留下账号，也不留下凭据。
- 官方工具说登录成功之后，插件还会向它再读一次这个账号；它仍然说没登录，这次登录就算失败。
- 成功路径（贴回代码之后）在这台机器上还没有用真账号走过一遍：发起、拿到链接、取消、超时都实测过，贴回代码之后的判断依据的是官方工具的源码与输出文字（见 `规划笔记/sub/login-flows.md`）。

**贴回回调地址（ChatGPT「OAuth 登录」）。** 授权页最后把浏览器带到 `http://localhost:1455/auth/callback?code=…&state=…`；浏览器在别的机器上时那一页打不开。把地址栏里的完整地址贴回面板（只贴查询串、`code#state` 或光授权码也认），插件自己的驱动先核对 `state`、再看授权页有没有报错、再取授权码，换令牌也是它自己做；本机不监听任何端口（devbox 上的官方 `codex` 登录也用 1455）。拒绝贴回的原因都是固定的话，不带贴回内容的任何部分。贴回的地址含授权码：不记日志、不存、不回显，用完即丢。以前经官方 `codex app-server` 登录时把回调原样转交给本机端口的那一套（`codexLogin`、`relayLoopback`）2026-11-27 随旧账号一起去掉了；`providers/runtime/login.js` 里只留下核对回调地址的 `callbackPath`，ChatGPT 的驱动在用。

Claude 这一家需要 `@anthropic-ai/claude-agent-sdk`（可选依赖，≥ 0.3.332）。它是按需加载的：Node 从本插件目录向上找得到就用，找不到时 Claude 一栏如实显示「没有安装」。在本目录执行 `npm install` 即可装上；SDK 自带对应版本的 Claude Code 二进制，登录状态与终端里的 `claude` 共用。

## Grok 原生接入

本插件的规则是只走官方 runtime；Grok 是用户批准的唯一例外（只对 Grok）：登录、刷新令牌、模型目录、额度与模型请求都由插件自己完成，不运行 grok 二进制。做法照 xAI 开源的 Grok Build（Apache-2.0）与两份现行开源实现 OpenClaw、Shunt；线上约定与取舍见 `规划笔记/sub/grok-four-way-comparison.md` 第 6 节与 `规划笔记/sub/grok-build-wire.md` 的两份回查。代码在 `providers/grok/`。

**模型路由。** DSH 的模型服务在时，插件登记路由 `forge-grok`（模型选择器里的显示名 `forge-grok`），随插件卸载一起撤掉。

- 目录来自 `GET {grokBaseUrl}/models`（按账号缓存 5 分钟，同一账号同时只有一次请求，各账号并行读；失败也缓存 1 分钟，免得一个坏掉的目录让每一步都去打上游）。读不到时用上一次读到的；从没读到过就用内置的 grok-4.6 / grok-4.5，并在说明里标出来。还没有登录任何账号时，这条路由的目录是空的。
- 每一步（DSH 的 prepareCall）不等上游目录：有缓存就用（过期了也用，刷新放到后台）；只有从没读到过目录时才等它最多 5 秒，等不到先用内置目录。
- 行里的接口风格照 OpenClaw：没写、`responses`、`chat`、`language` 走 `/responses`，别的（`chat_completions`、`messages`）不列。行里自带的 `baseUrl` 只认 https 的 `grok.com` / `x.ai` 主机，回环地址与别的主机都当没写（令牌不会被一行目录引到别处）。`X-XAI-Token-Auth` 只发给 `cli-chat-proxy`。
- 上下文窗口、缺省输出上限、推理档位都取自目录；推理档位交给 DSH 时从低到高排，缺省档不变。只声明文字输入：图片由 DSH 换成文字占位。
- 每一步：在这家的登录账号里选号（插件自己的选号与冷却，同一会话尽量用上次的号；会话游标只留最近的 500 个）→ 取能用的访问令牌（剩不到 5 分钟就刷新，一个账号同时只刷新一次，刷新不受取消影响，轮换出的新令牌先写回凭据库；手里的令牌还撑得过一次刷新时这一步不等，刷新在后台跑）→ `POST {grokBaseUrl}/responses`。
- 调用方拿了块就走开、既不收尾也不取消：空闲时限一到，上游连接关掉、选号释放。非 2xx 的错误体最多再等 5 秒，读不完就按已到的状态码给出（401 照样触发刷新重发）。服务端在错误里回显的令牌先抹掉再进错误信息。
- 换号只为明确的额度用尽（主人 2026-12-05：「换号一直都是明确额度错误」），而且只在出第一个块之前、这一家开着自动切换（面板上的「主动换号」，缺省关）时：这一次请求换到下一个账号重发，用完的号记冷却。限流（429）、5xx、超时、空回答、连不上都不换号，也不记冷却，原样交给 DSH，DSH 的重试不因它落到别的号上。401 先强制刷新一次、用新令牌在同一个号上重发一次，再 401 就算这个账号的登录失效（面板上标「需要重新登录」，记一小时冷却），这一次也不换号。403（套餐或策略门槛）从不刷新令牌，原话交出。别的 4xx（参数、工具 schema 之类请求本身的毛病）也一样：不记冷却、不换号，原话交出——选号只认码，适配器给了码就不再从上游原话里猜（原话里有 token、key、quota 字样也不算登录失效或额度用尽）。出了第一个块以后不重试、不换号。
- 还没改的一处：在冷却的号仍被之后的请求跳过，落到这一家别的号上。登录失效的冷却是这样，额度用尽的冷却也是这样，自动切换关着时也一样。要像 Kimi 的 key 池那样「每个请求都从当前号起步」，得照 dsh-forge 的设计 `docs/design/02-subscription.md` §4.1、§4.2 重做选号，这里还没做。
- 重试由 DSH 的重试插件按这条路由的策略执行：只重试 `SERVER`、`TRANSPORT`、`TIMEOUT`、`STREAM_CLOSED`、`EMPTY_RESPONSE`、`RATE_LIMIT`、`INVALID_TOOL_ARGUMENTS`（名单里有这一项，为的是与 DSH 0.3 自带适配器的名单一致：真报出来就在同一个号上重发、不换号；这条路由自己不解析工具参数，今天不会报这个码），服务端 120 秒以内的 `Retry-After` 会照办。
- 停用的模型（`POST /models/disable`）和 allowlist 不放行任何启用账号的模型，不出现在 DSH 的模型列表里，直接请求也拒绝。账号登录、移除、启停、置顶，模型启停与 allowlist 一变，插件就通知 DSH 重新列这条路由的模型（`llm/models-updated`）。
- 旧版（经官方 grok CLI）登记的 Grok 账号不归这条路由用，读额度说要重新登录：重新登录会换成一个原生账号并拿掉旧的那条；移除旧版面板加的账号时，连同它的目录（里面有官方 CLI 的 `auth.json`）一起删掉。
- 刷新写回与移除、重新登录撞在一起时不会把已删的凭据写回、也不会拿旧的一串盖掉新登录：凭据读写口在写之前确认这一条还归这个账号，而且还是拿到读写口时的那一代。

**配置项。**

| 配置项 | 缺省 | 说明 |
|---|---|---|
| `grokClientVersion` | `1.0.92` | 请求里的 `x-grok-client-version` 与 User-Agent（`grok-shell/<版本> (<os>; <arch>)`）。代理只放行真实发布过、不低于它当前门槛的 Grok CLI 版本 |
| `grokBaseUrl` | `https://cli-chat-proxy.grok.com/v1` | 只认 https 的 `grok.com` / `*.grok.com` / `x.ai` / `*.x.ai`。配置里不放行 http 的回环地址；测试经构造参数用回环地址 |

**426 是什么意思。** 代理认为客户端版本过旧：它会回 HTTP 426，正文里通常写着要求的版本（「Please update to version …」）。插件不重试、不换号，把这句话原样交出，失败码是 `CLIENT_UPGRADE_REQUIRED`。这时把 `grokClientVersion` 改成它要求的版本（必须是真实发布过的版本号，比如 `npm view @xai-official/grok version` 给出的），重启 `dsh web`。

**真账号实测。** `poc/grok-live.mjs` 在面板里登录一个 Grok 账号之后运行，按对照文档的实测清单发最少的几个请求（目录、额度、套餐、一次最小的推理、一次带工具的推理，可选一次回放），打码后保存到 `poc/out/`。它不刷新令牌，access token 快到期时会先让你在面板里点一下「刷新」。

## ChatGPT 原生接入

Grok 的例外也给了 ChatGPT（用户批准，条款一侧的风险由用户承担）：**常规登录**——用 Codex 客户端自己的 OAuth client（`app_EMoamEEZ73f0CkXaXp7hrann`）登录，直连 ChatGPT 订阅后端的 Responses 接口 `POST https://chatgpt.com/backend-api/codex/responses`，无状态、`store:false`、每个 DSH 步骤一个请求、每步带全部历史，形状和 OpenCode、OpenClaw、Pi 的「Codex 登录」一样。登录、刷新与注销、模型目录、额度与模型请求都由插件自己完成，不运行 `codex` 二进制，不读 `~/.codex`。线上约定与取舍见 `规划笔记/sub/chatgpt-native-wire.md`（第 4 节是常规登录的线上契约，第 5–7 节是本仓库里怎么放）。代码在 `providers/chatgpt/`；SSE 解析、用量、回放与一次请求的收尾是从 Grok 分叉出来、参数化过的一份核心 `providers/responses/`，眼下只给 ChatGPT 用，Grok 一行没动。两份并存期间，任何一份里的泄露或收尾修复都要改到另一份。

**账号池与路由。** ChatGPT 的账号分池（`source.pool`），每个池一条 DSH 路由、一个适配器实例，一个池的请求在构造上就落不到别的池的账号上，`replayState` 也不会交错。本模块的每条路由在 DSH 模型选择器里一律叫 `forge-<系列>`（`core/ids.js` 的 `routeDisplayName`，主人 2026-12-05）；路由 id 不跟着改，面板上的池名照旧：

| 池 | 路由（选择器里的显示名；面板上的池名） | 换号 | 状态 |
|---|---|---|---|
| `codex` | `forge-chatgpt-codex`（`forge-chatgpt`；「ChatGPT（常规登录）」） | 只为额度用尽、照这家的自动切换开关，和 Grok 一样 | 已做 |
| `siwc` | `forge-chatgpt-siwc`（`forge-chatgpt`；「ChatGPT（SIWC）」，实验性） | 从不自动换号，只用「设为当前」的那一个 | 选号规则已做；登录、线上格式、路由没做（见下） |

两池之间换号，在 DSH 里算「换模型」，会多一条「[model changed…]」并做压缩的换模型检查。

**模型路由 `forge-chatgpt-codex`。**

- 目录来自 `GET {chatgptBaseUrl}/codex/models?client_version=<Codex 版本号>`（见下文「Codex 版本号」），只用池里置顶的那个号读（没有置顶就第一个启用的）；它读不到才轮到下一个，一次一个。池里别的号不读目录、也不为此刷新令牌（Codex、OpenCode、OpenClaw 也只用正在用的号读）。按账号缓存 5 分钟，同一账号同时只有一次请求，失败也缓存 1 分钟；推理响应头 `X-Models-Etag` 变了就提前重读；读到一半账号被移除，结果不写回缓存。Codex 版本号换了，按旧版本读的缓存不再算数：路由在后台按新版本重读一次，列出来的模型变了才通知 DSH 重新列。只列 `visibility` 为 `list` 的行，按 `priority` 排。读不到时用上一次读到的；从没读到过就用内置目录（Codex 0.172.0 自带目录里可见的十行，按账号套餐与当时的 Codex 版本号筛过，不放 `gpt-5.5`），说明里标出来。池里没有启用的账号时目录是空的，DSH 不显示这条路由。
- 每一步（DSH 的 prepareCall）从不等网络：有缓存就用（过期了也用，刷新放到后台）；从没读到过目录时先用内置目录。模型信息总是带上下文窗口（认不出的模型用目录里最小的窗口 272,000）：没有它 DSH 切不到这条路由。不声明 `defaultMaxTokens`（这条线不收输出上限）；只声明文字输入。
- 请求：系统文字放在 `input` 开头的 `developer` 消息里，从不用顶层 `instructions`（GPT-6.2 起顶层 `instructions` 即使命中缓存也按未缓存计费）；lite 模型的工具放开头的 `additional_tools`；推理带回加密内容与原条目 id；`prompt_cache_key` 与 `session-id` 用 DSH 的会话 id（截到 64 字）。头里的 `originator` 与 User-Agent 写本插件自己的名字（`forge_subscription/<版本> (<os> <版本>; <架构>)`），`version` 头是 Codex CLI 的版本号（见下文「Codex 版本号」）。请求体 zstd 压缩，压缩后 ≥ 900 KiB 不发、报 `CONTEXT_WINDOW_EXCEEDED` 让 DSH 先压缩；后端那个确切的 zstd 400 换编码重发一次。`maxTokens`、`temperature` 静默丢掉，`stop` 报 `UNSUPPORTED_OPTION`。
- 每一步：在常规池里选号 → 令牌管理给出能用的访问令牌与 `chatgpt-account-id`（出自同一次读凭据库；剩不到 5 分钟就刷新；一个账号同时只刷新一次，刷新不受取消影响，轮换出的新令牌先写回凭据库；refresh token 是一次性的，绝不重用；读凭据库有时限，同一账号同时只有一次读，凭据库卡住时挂着的读不随步数增长）→ 发请求。刷新途中账号被移除或重新登录过，轮换出的那一对不交给这一步，以凭据库为准。换号只为明确的额度用尽（用量上限 429 `usage_limit_reached`，以及 `insufficient_quota` 一类），而且只在出第一个**内容块**之前（只有用量、没有内容的回答也算之前）、这一家开着自动切换时：这一次请求换到池里下一个号重发。用量上限报 `ACCOUNT_QUOTA`，冷却到服务端说的真实重置时刻（最长 8 天），不截到 120 秒。限流、5xx、超时、空回答、连不上都不换号，也不记冷却，原样交给 DSH。401 先强制刷新一次、在同一个号上重发一次，再不行就算这个账号的登录失效（面板标「需要重新登录」，记一小时冷却），这一次也不换号。在冷却的号仍被之后的请求跳过，和 Grok 一样（见「Grok 原生接入」）。出了第一个内容块以后不重试、不换号。
- 每次响应头一到，`x-codex-*` 额度就解析成一个小对象交给服务层，和盘上的读数比：任一窗口用量变动 ≥ 1 个百分点、重置时刻挪了、窗口增减时写读数；没有明显变化时最多 60 秒写一次盘，但每一次都算确认——读数从确认那一刻起算新鲜（面板上的「N 前」也从那一刻算），不为它再去读 `wham/usage`。确认只记在内存里，重启后从盘上的读数时间算起。
- `wham/usage` 是直接打到 chatgpt.com 的请求：面板点「刷新」、登录后的第一次读数时立刻读；别的时候只在读盘点（面板开着）时、读数过了 5 分钟才在后台读一次，不论用量多高（以前按用量缩到 30 / 15 / 5 秒，那是读数还是本机 codex 进程的本地调用时定的）。读失败之后服务端说的 retry-after 再短，也至少等 5 分钟再试。读不到就是读不到，不编数：旧读数标旧、写多久之前、带原因。别家的节奏不变（有效期 5 分钟，失败照 retry-after）。
- 调用方拿了块就走开、既不收尾也不取消：空闲 300 秒（任何一帧都算活着）上游连接关掉、选号释放。没有中间队列，`break`、`return()`、抛错、取消信号走同一处收尾；压力测试 `tests/chatgpt-adapter-soak.test.mjs` 经这条路由跑一千三百多个回合（十一种退出方式，含 401 重发、出内容前换号、一百多 KB 历史加几十 KB 回答的大回合）证明连接、句柄、监听、内部表都回到原样，强制回收后 V8 堆、ArrayBuffer 与 external 都不随回合数增长（每回合 512 字节加一份固定余量；Buffer 的底层内存不在 V8 堆里，只看 heapUsed 看不见它）。
- 空闲计时照 Codex：任何一帧都算活着，`response.in_progress` 之类的进度帧也算（注释行不算）。所以一个一直发进度帧、永远不收尾的后端会让这一步一直挂着，直到 DSH 取消；插件自己没有「整个回合最长多久」的上限。这是有意照抄 Codex，不泄露（拉取式读取，缓冲有界）。
- 回答以 `response.incomplete` 结束时：`max_output_tokens` 是 `max-tokens`，`content_filter` 是 `CONTENT_REFUSED`；别的原因（包括 `interrupted`）不算答完——出了完整的工具调用就照 `tool-calls` 收尾（DSH 执行之后接着采样，等于 Codex 的再采样），否则还没出内容是 `SERVER`、出了内容是 `STREAM_CLOSED`，DSH 重试。
- 重试由 DSH 的重试插件按这条路由的策略执行：只重试 `SERVER`、`TRANSPORT`、`TIMEOUT`、`STREAM_CLOSED`、`EMPTY_RESPONSE`、`RATE_LIMIT`、`INVALID_TOOL_ARGUMENTS`（名单里有这一项，为的是与 DSH 0.3 自带适配器的名单一致：真报出来就在同一个号上重发、不换号；这条路由自己不解析工具参数，今天不会报这个码），服务端 120 秒以内的等待会照办。
- DSH 的摘要、标题、自动审查与子会话的请求和普通请求一样走这条路由、用这个池的账号（DSH 自己把它们发到会话的路由上，插件不另做转发）。
- 停用的模型与 allowlist 不放行任何启用账号的模型不列、直接请求也拒绝。账号登录、移除、启停、设为当前，模型启停与 allowlist 一变，插件就通知 DSH 重新列这条路由（`llm/models-updated`）。

**Codex 版本号。** 推理的 `version` 头、读目录的 `client_version`、`wham/usage` 的 `version` 头发的都是 Codex CLI 正常发布过的版本号（主人 2026-11-27 定：「当然是用codex正常的版本号啦，只是不用锁死在我现在的这个。」）。后端拿这个数和每个模型要求的最低客户端版本比，太旧就少列模型（实测发 0.1.0 时目录是空的）。用哪个，按这个顺序定：

1. 配置项 `codexClientVersion` 写了：就用它（必须形如 `0.172.0`），插件不去查。
2. 否则用插件查到的 Codex CLI 最新正式版（只往高处换）。
3. 还没查到、查不到时用内置底线 0.172.0（`providers/chatgpt/wire.js` 的 `CODEX_BASELINE_VERSION`，发布本插件时抬到当时的最新正式版）。

- 怎么查：Codex CLI 在 npm 上以 `@openai/codex` 发布，正式版是 dist-tag `latest`。插件读 `GET https://registry.npmjs.org/-/package/@openai%2fcodex/dist-tags`，请求里只有一个 `User-Agent: forge_subscription/<版本>`，不带账号、令牌或本机的任何信息；不跟随重定向，10 秒时限，回答最多读 256 KiB（2026-11-27 实测 13,572 字节）。代码在 `providers/chatgpt/codex-version.js`。
- 什么时候查：插件启动后 30 秒查第一次，之后最多一天一次；同一时间只有一次。查不到、回答不是 JSON、`latest` 不是 `x.y.z`（比如预览版号）：版本不动，一小时后再试，同一种失败只记一次日志。查到的比现在用的低或一样：不换。配置里写了版本就从不去查。
- 不拖慢请求：每一步只取已经知道的那个数，从不等这次查询；查询失败也不会让任何请求失败。
- 换了之后：下一个请求就发新的数；目录缓存是按版本记的，旧版本读的那份作废，路由在后台按新版本重读一次，列出来的模型变了才通知 DSH 重新列这条路由。插件卸载时停掉计时器、中止进行中的查询；计时器不会让进程多活。
- 插件重启后从内置底线重新开始，30 秒后再查一次（查到的版本不落盘）。

**账号。**

- 新登录进常规池、池里没有别的启用账号时，它就是这个池的当前账号（记一条切号记录）；别的情况不动当前号。同一个人（`chatgpt_account_id` 与 `chatgpt_user_id` 都相同）在池里已经有账号时，再登录是并进那个账号、换上新凭据，不登记第二个。
- 给一个账号重新登录、登进来的却是另一个人：拒绝，凭据库原样不动，新拿到的那组令牌注销一次。
- 移除：本地先删干净（凭据库那一条、令牌管理与目录缓存里的这个账号；正在跑的刷新回来也写不回去），再拿删之前读出的 refresh token 去 `POST https://auth.openai.com/oauth/revoke` 注销（断网与 5xx 退避重试，最多 30 秒）。远端没确认时，移除的回答里带 `revoke: { ok: false, message }`，面板如实告诉用户。
- **经官方 `codex` 登录的旧账号已经退役**（2026-11-27：主人把两个订阅都换成了常规登录、实测通过，旧账号经面板移除）。插件不再运行 `codex` 二进制，不看 `~/.codex` 或任何 `CODEX_HOME`；ChatGPT 的每个账号都是常规池（以后还有 SIWC 池）里的原生账号。`codex app-server` 的客户端、经它读额度与目录、官方 codex 的两种登录与回调转交、「只读的旧账号」（`pool: null`、只读卡、重新登录换成原生账号、不能设为当前）、配置项 `commands.codex` 都去掉了（配置里还写着 `commands.codex` 会被明确报出来，请删掉）。
- 加载时的一步（`store/state.js` 的 `retireCodexHomeAccounts`，插件入口在打开状态之后、服务起来之前调）：状态文件里还有不属于任何池的 chatgpt 记录，就连同它们的读数、冷却、会话游标、allowlist 里的名字一起拿掉（置顶在记录里，一起没了），以前移除缺省登录时记下的 chatgpt 墓碑与不在任何池里的 chatgpt 切号记录也清掉，不为它们留任何记录；这样的记录若有目录、且在本插件 `accounts/chatgpt/` 之下，那是面板当年为它建的 `CODEX_HOME`，一并删掉。别处的路径一概不碰，`~/.codex` 也不碰。有事可做时记一行日志；再加载一次什么也不做、什么也不写。写盘中途失败时记录还在，下次加载再做。

**leader 的切号接口。** 进程内（`ctx.forgeSubscription`）与 HTTP 各三样：`currentAccount({ provider, pool })` 查一个池的当前账号；`setCurrent({ provider, pool, accountId, by })` 把一个账号设为它所在池的当前账号（就是面板上的「设为当前」，记一条切号记录：谁、何时、从哪个号到哪个号，只留最近 200 条），在跑的会话下一步就用新号；`sessionsByAccount({ provider?, pool?, accountId? })` 看哪个会话最近在哪个账号上产出过内容（最多 500 条，是「最近一次」不是「此刻」）。这里没有「额度用尽时自动换下一个」的方法。Kimi 号池是例外：开着自动切换时，路由在明确的额度用尽时自己换池的当前 key，并记一条 `by:'auto'` 的切号记录（见「Kimi key 号池」）。不换号的池（SIWC）的选号只经它自己的路由，别的插件经 `acquire` 碰不到。

**配置项。**

| 配置项 | 缺省 | 说明 |
|---|---|---|
| `codexClientVersion` | 空（跟着 Codex 的正式发布走） | 请求里的 `version` 头与读目录的 `client_version`。写了就固定用它（真实发布过的 Codex CLI 版本号，形如 `0.172.0`，比如 `npm view @openai/codex version` 给出的），插件不再去 npm 查；留空就按上文「Codex 版本号」自己跟。改了重启 `dsh web` |
| `chatgptBaseUrl` | `https://chatgpt.com/backend-api` | 只认 `https://chatgpt.com/…`。配置里不放行 http 的回环地址（配错一个值就会把令牌明文送给本机的随便哪个进程）；测试经构造参数用回环地址。`grokBaseUrl` 同样 |

**还没做的。**

- **SIWC**（OpenAI 官方的 Sign in with ChatGPT，直连 `api.openai.com/v1/responses`）：实验性，等仓库公开之后再做首次真实登录；应用名暂定 `dsh-forge`，首次登录前要再确认一次（它一经注册就改不了）。它的登录、刷新、线上格式与路由 `forge-chatgpt-siwc` 都还没写；它要的「池里不自动换号、只用设为当前的那一个、额度用完只是失败」的选号规则已经在 `core/selection.js` 里，并由测试覆盖。
- 两个 DSH 进程共用一个凭据库时没有跨进程的刷新锁（和 Grok 一样的已知缺口）：只跑一个 DSH 进程时不会触发。
- 图片输入（第二期）：Grok、ChatGPT、Kimi 号池三条路由都只声明文字。

**真账号实测清单（主人在面板里常规登录之后做；打码存档，做法同 `poc/grok-live-dsh.md`）。** 按 `规划笔记/sub/chatgpt-native-wire.md` 第 8.1 节第 14–20 项与「两条线都做」。2026-11-27 经 DSH 的实测（`poc/chatgpt-live-dsh.md`）与主人的两次登录（一次设备码、一次 OAuth 贴回）定下了标「已定」的部分；标「还没定」的还要真账号——主要是令牌刷新与轮换、注销、能出推理的档位下的推理回放、zstd 的 400、429 的正文。

1. 设备码。**已定**：走通了（主人用设备码登了一个账号，`auth` 是 `codex-device`，额度实时）。**还没定**：申请用户码与轮询的真实回答（真实 `interval`、403/404 等待时的回答体与错误码）；账号的「设备码登录」开关在哪一步起作用（主人说没开的账号 OpenAI 的验证页自己会拦下，面板不为此写提示）。插件照 Codex 把轮询的 403/404 一律当「还在等」。
2. OAuth 贴回。**已定**：走通了（主人把回调地址贴回面板登了另一个账号，额度实时）：同意页收下了 `localhost:1455`、`originator=forge_subscription` 与那几个参数，换令牌、身份核对都过了。**还没定**：重新登录时选另一个账号被拒、原凭据不变（只用假后端测过）；令牌响应带不带 `expires_in`（没有也有后备）。
3. `version` 头与 `/codex/models?client_version=`。**已定（部分）**：实测时发的是插件当时自己的版本号 2026.11.27，plus 账号列出 10 个模型，都是实时目录，没有 `gpt-5.5`。**还没定**：实测之后才改成发 Codex CLI 的版本号（缺省跟着 npm 上 `@openai/codex` 的最新正式版，底线 0.172.0；主人 2026-11-27 定，见上文「Codex 版本号」），改后列出哪些模型、`X-Models-Etag` 怎么变，还没在真账号上看过。后端按这个数放模型（OpenClaw 记过：0.164.0 看不到 GPT-6.2，0.0.0 回一份冻结的旧列表；实测 0.1.0 回空目录）。日志里有「Codex 版本号从 … 换成 …」时，看目录是不是跟着重读了。
4. 工具与回放。**已定**：不带 Codex 内部的 `x-openai-internal-codex-responses-lite` 头，一次工具往返正常；回放带条目 id 与 `phase` 在 `store:false` 下照收。**还没定**：能出推理的档位下，`summary:"auto"` 出不出摘要、带密文的推理条目回放收不收（实测用的最低档 Low 一次推理也没出；`/compact` 的摘要请求有 46 个推理 token，但 DSH 的摘要事件只存文字块、不存 replayState，看不到）；`parallel_tool_calls:false` 时还会不会并行；`response.completed` 带不带 `end_turn:false`、`response.incomplete` 的 `interrupted` 出不出现（插件对前者照常 `stop`，对后者不算答完）；`gpt-5.5` 的顶层工具（目录里没有它）。
5. 额度。**已定**：响应头里有 `x-codex-*`，与 `wham/usage` 一致；`wham/usage` 的形状插件读得对。实测也看出插件读 `wham/usage` 读得太勤，已改成后台最多每 5 分钟一次、响应头的确认算新鲜（见上文）。**还没定**：429 的真实正文（`usage_limit_reached` 是 `type` 还是 `code`、`resets_at`）与别的 429 多不多（插件把它们当可重试的 `RATE_LIMIT`，不换号，Codex 不重试它们；见到成片的 429 就改成不重试）；SSE 里会不会出现 `codex.rate_limits`（插件现在当心跳丢掉里面的数）与 `error` 事件；`response.completed` 的 `output` 是不是空的。
6. 刷新与注销。**还没定**：令牌是否轮换、旧的 refresh token 是否立刻作废；作废的令牌回什么状态与错误码；JSON 体收不收；有没有新的 id_token。注销：JSON 体收不收、回什么；拿一把已经轮换掉的旧 refresh token 去注销，轮换出的新那一把是不是也跟着作废（移除账号撞上刷新时，插件注销的是移除前读出的那一把）。实测期间没有触发刷新，也没有移除过原生账号。
7. zstd、缓存、挑战页。**已定**：同一会话第二步起缓存命中 96.6–98%；两次登录都成了（auth.openai.com 没有把 devbox 的地址拦在挑战页外）。**还没定**：zstd 的 400——照 `openai/codex#60594` 评论的形状发一个未压缩 131,073 字节的合成请求（3 级压缩），看是否 400、换编码重发是否成功。
8. 经 DSH 自己的界面。**已定**：文字、一次工具往返、追问回放、三次中途停止（到 chatgpt.com 的连接 0.6 秒内关掉，不记失败、不冷却）、标题请求、`/compact` 都正常，缺省模型已恢复（`poc/chatgpt-live-dsh.md`）。**还没定**：能出推理的档位下带推理的追问回放（同第 4 项）。

## Kimi key 号池

Kimi 的几把 API key 是一个号池（池 `key`，面板上叫「Kimi（key 池）」），在 DSH 里是一条模型路由 `forge-kimi`（模型选择器里也叫 `forge-kimi`），所有会话共用池的当前 key。DSH 自带的 `kimi-coding` 照旧在、照旧能用：本插件不碰它的路由与设置，不藏它，也不劝人别用（主人：「自带的模型提供商不隐藏，不能做排外功能。」）。代码在 `providers/kimi/`、`host/key-pool.js`、`host/auto-switch.js`；号池的方法只在插件进程内交给这条路由，不在 `ctx.forgeSubscription` 里，也不在任何 HTTP 路由里。

**key 与当前 key。**

- 一个号池至多六把 key，凭据引用名 `KIMI_CODING_API_KEY`、`KIMI_CODING_API_KEY_2` … `KIMI_CODING_API_KEY_6`。在面板里「添加 API key」填的写进 DSH 凭据库（新 key 起名「Kimi <n>」）；DSH 凭据库或进程环境里已有这几个引用名的，也会被认出来。
- 每个请求都从池的当前 key 起步，不按会话挑 key。当前 key 就是面板上「设为当前」的那一把，这样成为当前：
  - 面板里填的 key 进一个没有别的启用 key 的池，它就是当前 key（切号记录 `by:'login'`）；
  - 加载时池里只有一把启用的 key、没有当前 key、这个池又从没有过切号记录：把它设为当前（`by:'auto'`、`reason:'only-key'`）。只做这一回，有人取消了当前也不会被设回去；
  - 人在面板上点「设为当前」，或 leader 经 `setCurrent`（`pool` 给 `key`）设；
  - 开着自动切换时，额度用尽自动换（下面）。
- 池里没有当前 key 时（比如有两把以上、谁也没被设为当前），`forge-kimi` 照实失败「forge-kimi 还没有设为当前的 key：请在「订阅与余额」里选一把点「设为当前」」，不挑一把来用。
- 面板之外加的 key（DSH 凭据库或进程环境里新出现的引用名）要等有人打开一次面板（或调一次 `inventory()`、`models()`）才进号池、才列出模型：发现 key 只在服务的几个方法里做（盘点、模型目录、刷新、登录、填 key 与删 key、对外的 `acquire`），加载时不做，`forge-kimi` 自己选 key、列模型时也不做，也没有定时器。
- key 的值每次请求都从 DSH 凭据库现取，不缓存：在面板里给一把 key 换了值，下一次请求就用新值。

**自动切换（面板上的「主动换号」）。** 缺省关，在「订阅与余额」的 Kimi 页打开（主人 2026-12-05：「自动切换默认是关，但是可以打开」）。只有**明确的额度用尽**会让请求用上当前 key 以外的 key（主人 2026-12-05：「非额度429不换号，没必要。换号一直都是明确额度错误」）：

- 怎样认额度用尽：读 DSH 的适配器交来的失败（原文；DSH 0.3 起还带状态码与 `retry-after`，有就先用），没带的用旁观到的状态码与 `retry-after`（`providers/kimi/failures.js`）。状态码是 429、403 或在流里报的，并且正文的 `type` 或 `code` 是 `exceeded_current_quota_error`，或原文是「You've reached your 5-hour / weekly (7-day) / monthly usage limit」「Your credit balance is insufficient」。DSH 自己的码分不出：429 额度是 `RATE_LIMIT`，403 额度是 `AUTH`，流里报的是 `PI_AI_ERROR`。这几句是照公开的说明拼的样本，Kimi 真实额度用尽时回什么还没在真 key 上看过；认不出的额度错当成别的失败，不换 key，原样交给 DSH。
- 开着、出内容之前额度用尽：这把 key 记额度冷却（照 `retry-after`，没给就 5 分钟），池的当前 key 换成下一把能用的，记一条 `by:'auto'`、`reason:'quota-exhausted'` 的切号记录，所有会话的下一步一起换；这一次请求在同一次调用里用新 key 重发，DSH 看不见（一个请求，没有重试）。几个请求同时撞上同一把用尽的 key 时，都跟上池换好的那一把，当前 key 只换一次、切号只记一条（在真 DSH 里看过十个会话同时撞上：十轮都在第二把上完成，上游正好 20 个请求）。
- 开着、池里没有下一把能用的：不换。最早恢复在 120 秒以内时交带等待的 `RATE_LIMIT`，DSH 静等后重试，等的这段时间不打上游；更久就交 `ACCOUNT_QUOTA`，这一轮结束。消息里照带上游原文。
- 关着（缺省）：这把 key 照样记额度冷却，当前 key 不动，这一次不换，交 `ACCOUNT_QUOTA`（DSH 不重试），消息照面板上的叫法写明「主动换号」关着、去「订阅与余额」的 Kimi 页换当前 key 或打开「主动换号」；冷却期间之后的请求也照实失败，不落到别的 key 上。
- 出内容之后额度用尽：从不重发，失败原样交给 DSH；开着时池的当前 key 照样换。
- 开着、当前 key 因额度不能用（新鲜读数显示用尽，或还在额度冷却里，比如关着时用尽、之后才打开开关）：请求跳过它、落到下一把，当前 key 不动、不记切号。关着时以 `ACCOUNT_QUOTA` 结束。落到的那一把（排序里第一把不在额度冷却里的）若因被拒、取不到在冷却，就照实以 `AUTH` 或 `MISSING_CREDENTIAL` 失败，不跳过它去再下一把：一次 401 不会让之后的请求挪到别的 key 上。

**别的失败一律不换 key**，原样交给 DSH，由 DSH 照这条路由的重试策略在同一把当前 key 上处理，之后的请求也不因它们落到别的 key 上：

- 限并发、上游忙（429）：不记冷却。DSH 在同一把 key 上重试，至多 5 次（这一步上游至多 6 个请求）。Kimi 给了 `retry-after` 时：DSH 0.3 在 120 秒以内照它等，超过 120 秒当场放弃、这一轮以 `RATE_LIMIT` 结束；DSH 0.2.3-alpha.2 拿不到它，和没给时一样用自己的退避（约 0.5、1、2、4、8 秒）。
- 模型写坏了工具参数（不是合法 JSON）：不记冷却。DSH 0.3 的码是 `INVALID_TOOL_ARGUMENTS`，在同一把 key 上重试；DSH 0.2.3-alpha.2 的码是 `MALFORMED_RESPONSE`，不在重试名单里，这一轮照实失败。
- key 被拒（401）：这把 key 记一小时冷却，面板上标「需更换 key」，DSH 不重试。它是当前 key 时，冷却期间之后的请求照实以 `AUTH` 失败、不打上游，不落到别的 key 上，直到冷却到点、有人设了别的当前 key，或在面板里给它填了新值（填新值就清掉这个冷却，下一次请求用新值）。
- 当前 key 取不到值（比如引用名刚被删掉）：同样记一小时冷却，照实以 `MISSING_CREDENTIAL` 失败，不换。DSH 的凭据服务一时读不到（不在，或读的时候出错）不算取不到值：这一次照实失败（消息说是凭据服务），不记冷却，下一次请求照常用这把 key。
- allowlist（`POST /models/policy`）不放行当前 key 跑某个模型：这个模型不列在 `forge-kimi` 里，选它的请求照实失败，开关两种情形都一样，不落到 allowlist 放行的别的 key 上（池里没有当前 key 时，照旧看启用的 key 列模型）。
- 不认客户端（403）、服务端错误、断流、超时：不记冷却，不换；可重试的码由 DSH 重试。
- 按停止：上游连接随即断开；停在两把 key 之间时，不再打下一把。
- 每步上游请求的上界：别的失败至多 6 个，都在当前 key 上；额度用尽每次调用每把 key 至多一次。

**线上的样子，和 `kimi-coding` 的差别。**

- 请求体、请求头、流的翻译、空闲看门狗（300 秒）、回放都是 DSH 的代码在 DSH 进程里做：本插件只选 key、认额度用尽、决定换不换。线上的 `user-agent` 是 DSH 自己盖上的 `deepseek-harness/<版本> (+https://github.com/deepseek-ai/deepseek-harness) dsh-profile/<profile>`。和同一个进程里 `kimi-coding` 发的请求比，17 个请求头的名字、顺序、值逐个相同，只差 `authorization`（在真 DSH 里、对回环上的假上游看到的），所以 Kimi 在线上分不出这两条路由。Kimi 今天收不收 DSH 的这个名字，还没用真 key 看过。
- DSH 进程的环境变量对这两条路由一样起作用，本插件不拦也不加：`PI_CACHE_RETENTION=long` 时 pi-ai 按长缓存组请求体（缓存保留、缓存键），`OPENAI_ORG_ID`、`OPENAI_PROJECT_ID` 设了时 DSH 的 openai SDK 给请求加 `OpenAI-Organization`、`OpenAI-Project` 头（Kimi 走 pi-ai 的 `openai-completions`）。
- 本插件读额度的 `GET /coding/v1/usages` 照旧由本插件自己发，只带 `authorization` 与 `accept`；线上是 Node 缺省的 `user-agent: node`，不是 DSH 的名字，也不是本插件的名字。
- 模型目录就是 DSH 装着的 pi-ai 里 Kimi 的那份（今天六个：`k3`、`k3-256k`、`k3.1-pro`、`k3.1-pro-highspeed`、`kimi-for-coding`、`kimi-for-coding-highspeed`），和 `kimi-coding` 的同一份，随 DSH 升级变；选择器里再去掉在插件里停用的、allowlist 不放行任何启用 key 的，没有启用的 key 时一个不列。
- 有意的不同：
  - 只收文字：历史里的图片由 DSH 换成一句文字引用，带图的会话换到 `forge-kimi` 照样能发；
  - 不接 DSH 的请求头挂钩（`llm-pi-ai/request-headers`）：别的插件经它加的头只到 `kimi-coding`；
  - 号池与自动切换；
  - 重试策略是本插件的那一份（同 Grok、ChatGPT：`STREAM_CLOSED` 也重试，最长等 120 秒）；`kimi-coding` 没配 `retryPolicy` 时用 DSH 的缺省（没有 `STREAM_CLOSED`，最长等 10 秒）。
- 回放照 DSH 原样存、原样回放：两轮之间换了 key，上一轮的推理照样回放给新 key（回放状态里没有 key 的痕迹）。Kimi 收不收跨 key 的回放，还没用真 key 看过。
- 新会话在 `forge-kimi` 上的第一轮是两个请求（主请求与 DSH 的标题请求），同一把当前 key，可能同时在飞；两个都撞上额度用尽、开着自动切换时，上游共 4 个请求，当前 key 只换一次。

**一个号池一个 DSH 适配器实例。** 第一次用到时建，之后这个池的所有请求、所有 key 都复用它（主人 2026-12-05：「能不能按照key池，有几个池创建几个？然后复用？」）。每次请求的 key 不放在实例上，只放在这次请求自己的异步上下文（`AsyncLocalStorage`）里：取不到上下文、不在这次请求自己的步里、已经交过 key、上下文已关，内层一律拒绝，这次请求失败；从不改用别的 key、缺省值或进程环境里的 `KIMI_API_KEY`。每次拒绝都记一行日志并计数；`describe()` 的告警里出现「forge-kimi 的内层拒绝过请求：<码> <n> 次…（本插件的缺陷，请报告）」，就是本插件的缺陷，请报告。在 fetch 一侧被拒的请求，DSH 收到的失败是 `TRANSPORT`（拒绝的消息里上下文写成 `kimi/key#c<n>`，DSH 按文字分类时不会把序号读成 HTTP 状态码），照重试策略重来；每次重来是一次新的尝试、仍用当前 key，号池不动。只有一种码说的是 DSH 变了：`FOREIGN_FETCH`，DSH 在交给 pi-ai 提供方的请求选项里放了它自己的 fetch（0.2.3-alpha.2 不放）。那样的请求一律被拒，不悄悄换成本插件旁观的那一个，也不转交给 DSH 的（那样线上的样子就可能和 `kimi-coding` 不一样）；载入自查的文字干跑也就不过，`forge-kimi` 不可用并写明原因。它在告警里单独一句「forge-kimi 的内层拒绝过 DSH 自己交来上游请求函数的请求：FOREIGN_FETCH <n> 次（DSH 变了，本插件不替换、也不转交它）」，不说成本插件的缺陷。

**载入时自查。** 插件加载时就在后台载入 DSH 的 pi 包并自查一遍，不联网：形状；位置（不能是从本插件目录里载的）；版本；再在一个临时的池上用罐头回应经同一套机制跑一遍文字、一遍额度用尽，以及按池复用的六段检查（这几遍干跑合起来至多 5 秒，超时也算不过）。查完之前 `describe()` 的告警写「forge-kimi 载入中」，列模型要等它查完。

**DSH 的 pi 包载不到、或自查不过时，用户看到的：**

- `forge-kimi` 照样登记，但一个模型也不列；
- 已经在 `forge-kimi` 上的会话再发请求，以 `NO_ADAPTER` 失败，消息是「forge-kimi 不可用：<原因>」，比如「forge-kimi 不可用：载不到 DSH 的 pi 包（ERR_MODULE_NOT_FOUND …）」；
- `describe()`（`GET /describe`）的告警与日志各写同一句「forge-kimi 不可用：<原因>」；`GET /models` 里 Kimi 那一家是 `state:'unknown'`（查不到），`reason` 也是这一句；
- 面板（只有「订阅与余额」一页）的 Kimi 页在账号卡上面写同一句红字：盘点里 kimi 一家带 `routeStatus: { route: 'forge-kimi', state: 'unavailable', reason }`（载入中是 `loading`，不写）；
- 别的功能照常，DSH 自带的 `kimi-coding` 不受影响。

版本不是测过的几对之一，或 pi 包不在 DSH 的安装里（只在 npm 全局装法上验过；从源码启动、Desktop 版、经 profile 的 npm 装法都没验过）时，路由照常工作，只在 `describe()` 的告警与日志里各写一句。

**DSH 或 Node 升级时。** 载入自查是第一道。之后复跑 `poc/kimi-pi/real/` 里的实验（真 DSH、回环上的假上游、编的 key，跑法见那里的 README）与 `npm test`；有一项不成立就要看。`npm test` 本身不需要 DSH 的包：Kimi 的测试用的是假的 DSH 适配器与罐头回应。

真的 DSH 安装另有一条命令，验过的每一对各给一份安装（装着 `lib/node_modules/@deepseek-ai/dsh` 的那个目录；只从参数来，没有缺省）：

```
sh tools/dsh-contract/run.sh <安装前缀>…
```

它在断网沙箱里对每份安装跑 38 条：载入自查 1 条（版本在 `forgeKimiTested` 里、没有告警），Kimi 内层的契约 21 条（照这一对版本的夹具逐块比），forge-opencode 15 条（载入、模型表、线上才有的模型，三种协议各一句文字、并发、错误归类），Grok 输出上限 1 条（DSH 0.4 起窗口快满时调低上限，路由照调低的数发）。退出码 0 是每一对都跑了、全过；1 是有失败；4 是没有失败、但表里有的一对没给安装（会点名）；3 是命令成功但有假厂商命令被调过；64 是用法不对。`npm test` 里固定跳过的 3 条（表里每一对一条）说的就是「这一遍没对真安装跑」。

夹具每一对一套，在 `tests/fixtures/kimi/<DSH 的 pi 包版本>_<pi-ai 版本>/`，清单是同目录的 `sets.mjs`。重录：`sh tools/dsh-contract/run.sh --record <安装前缀>`（写进这一对的目录，由 `git diff` 看变了什么；带 `--out <目录>` 只写那个目录）。夹具的内容旧了，只有上面那条真安装的命令看得出来，`npm test` 自己发现不了；它只核表与夹具一一对上、各套的输入相同、形状合这一版的规矩。要支持一个新版本：在那一版上跑过整机行（`tools/bridge-harness`），录一套夹具、看过差别，加进 `forgeKimiTested`、两个 peer 的范围与 `sets.mjs`，给 `tests/kimi-route.test.mjs` 的 `FAILURE_EXTRAS` 与 `tools/dsh-contract/grok-cap.mjs` 的 `LONG_EXPECTED` 各加一行，再把真安装的命令跑到退出码 0。

**要知道的事实。** 同一个 Kimi 账号下的几把 key 共用一份额度。Kimi 会员权益页的原话：「所有登录设备和 API Key 共享同一套配额」。同一个账号的几把 key 放进号池，一把用尽了，换过去的那把也是用尽的，只是多失败一次；号池要多出额度，key 只能来自不同的账号。

**还没做的。**

- 两个 DSH 进程共用一个状态目录（同一个 `DSH_HOME`）时：一个进程自动换了当前 key，另一个进程看不到，照旧用它记着的那一把（在两个真 DSH 进程上看到过：一个切到第二把之后，另一个的下一轮上游带的仍是第一把）。两个进程写同一组状态文件时也没有锁：状态以各自内存里的那份为准，写盘写的是整份文件，后写的会盖掉先写的（这一句是照代码说的，台子上没有专门试）。跨进程的锁照 dsh-forge 的设计 `docs/design/02-subscription.md` §3.1 做，还没做。只跑一个 DSH 进程时不会触发。
- 卸掉本插件之后，`forge-kimi` 撤掉、`kimi-coding` 照旧，到上游的连接不留；但在 `forge-kimi` 上跑过的会话还活着时，内层那个 DSH 适配器实例也还在内存里（看起来是这些会话拉着它），没有会话用过它时卸掉就收掉。
- 图片输入（第二期）：要接 DSH 的附件服务，在台子上与 `kimi-coding` 比过之后再做。

## OpenCode key 号池

OpenCode Go 的几把 API key 是一个号池（池 `key`），一条模型路由 `forge-opencode`。选 key、换 key、交给 DSH 的失败、「主动换号」的开关与上面 Kimi 的完全一样，用的是同一份代码：`providers/kimi/` 的内层与适配器按「家」收参数（`providers/kimi/family.js`、`providers/opencode/family.js`）。两家各载入、各自查，一家不可用不影响另一家。请求同样由 DSH 自带的 pi 适配器发出，提供方是 pi 的 `opencodeGoProvider`，线上报 DSH 自己的名字。不同的只有这些：

- **协议。** 放行三种，写在 `providers/opencode/family.js` 的 `OPENCODE_APIS`：`openai-completions`（GLM、DeepSeek、Kimi 等）、`openai-responses`（GPT、Grok 等）、`anthropic-messages`（Claude、Qwen 等，key 放 `x-api-key`）。Gemini 那一种没放行，那些模型不列。
- **模型。** 能调用的以 DSH 装着的 pi 的表为准（0.2.3-alpha.2 上 GLM 只有 5.3 与 5.3 Flash，0.3.0-rc.4 与 0.4.0-alpha.1 上另有 5.3 Fast 与 5.4），再减去线上清单里已经下架的。清单里标着会拿内容去训练的几个照列、缺省启用，`GET /models` 的行上带 `training: true`（主人 2026-12-25：「去训练开着」；常量是 `family.js` 的 `LIST_TRAINING_MODELS`）；pi 的表里没有它们，线上清单读到之后才出现。线上清单是匿名读 `https://opencode.ai/inference/go/v1/models`（不带 key；成功缓存 10 分钟，失败 1 分钟），没有 key 时不为选择器去读。读不到（连不上、一个对话模型都认不出、或与 pi 的表一个都对不上）时模型选择器照列 pi 的表，`GET /models` 那一栏写明读不到、列的是内置表。这份清单的格式不是公开承诺的接口。
- **面板上归谁。** OpenCode 没有自己的小人：它的额度照启用着的模型的系列，同时画在几个小人名下（开着 DeepSeek 与 GLM 就是鲸鱼与狐狸），每一处都写明是同一份。启用着的模型都没有小人、目录读不出、或还没有 key 时归在 DeepSeek 名下。宿主在盘点的 `attributedMascots` 里给名单，见 `docs/panel-contract.md`。
- **额度用尽。** 只有 429 而且错误类型是 `GoUsageLimitError` 才算，才会换号。普通限速、`FreeUsageLimitError`、`BudgetLimitError`、402、403、服务端错误都不换。401 且类型是 `AuthError`（或读不出类型）算 key 被拒：冷却一小时，不换号。这几个类型名照 OpenCode 的源码，真实的额度错误还没见过；认不出就当普通失败，不换号。
- **额度读数。** `GET https://opencode.ai/zen/go/v1/usage` 的 `rolling` 就是 5 小时窗口，读出来是 `5h`。

验过的版本与 `forge-kimi` 共用一张表（`forgeKimiTested`），`tools/dsh-contract` 每一对里有它的 15 条；整机行是 `tools/bridge-harness/rows/d03-opencode.mjs`。

## 模型参数、映射与用量

`providers/model-settings.js` 在四条 key 与登录路由（`forge-grok`、`forge-chatgpt-codex`、`forge-kimi`、`forge-opencode`）的适配器外面包一层，照 `settings.json` 改 DSH 看到的目录与发出去的请求：

- 参数按「实际模型」存：显示名、上下文窗口、缺省推理档、输出上限、温度、初始提示词。人在 DSH 里选的档盖过这里的缺省档。没设的一项什么也不改；不合法的一项当没设，绝不让路由列不出来。
- 输出上限会夹到「(生效的上下文 − 65536) 的一半」以内：DSH 的压缩把它整份算作预留、再留 65536，剩下的才是对话能用的，留得太少就切不到这个模型、自动压缩也不跑。
- ChatGPT 那条线不收温度与输出上限，设了不发。温度只发给确知收的模型：OpenCode 看线上清单，Kimi 的现在都不发（`KIMI_TEMPERATURE_MODELS` 是空的）。温度由这一层加进请求，不进 DSH 的会话日志。
- 初始提示词是 DSH 系统提示词里的一段（`forge-subscription-model-prompt`），会话用哪个模型就加哪一份，花括号不替换。
- 映射（「请求名 → 实际模型」）只决定归哪一行、用哪份参数，不改发给供应商的名字。
- 手动加的模型：Grok、ChatGPT 由这一层列出来，Kimi、OpenCode 交给内层；OpenCode 只能加线上清单里有的。
- 「允许自动换号」有一个总闸（缺省开），关上时哪一家都不自动换；每家自己的开关照旧，缺省关。

用量由 `host/usage.js` 从 DSH 的 `llm/stream` 事件里数：每个路由、模型每天的次数与 token，留 90 天，至多 5 秒写一次盘。它只旁观，自己出什么错都不影响那条流。不记内容、会话与账号。

整机行是 `tools/bridge-harness/rows/d03-model-settings.mjs`。

## HTTP 路由（面板用，仅 owner）

实际地址在 `/api/subscription/` 下（DSH 只在 `/api` 下提供仅 owner、自带请求体上限、随插件卸载自动清理的路由）。

| 方法与路径 | 请求体 | 说明 |
|---|---|---|
| `GET /inventory` | | 盘点。每个读数带 `quotaSource`（`live` / `stale` / `unavailable`）、`ageMs`、`quotaError`；每家带 `mascot` 与 `attributedMascots`（归到哪几个小人名下） |
| `POST /refresh` | `{provider?, accountId?}` | 强制刷新。指定单个账号而没拿到实时读数时直接失败；批量时逐个上报 `refreshed` / `skipped` / `failures` |
| `POST /accounts/{pin,unpin,enable,disable,remove}` | `{accountId, provider?}` | 账号动作；置顶（「设为当前」）在同一家、同一个池里只有一个（没有池的供应商整家一组；Kimi 的 key 都在池 `key` 里）。`remove` 能注销的原生账号另回 `revoke` |
| `POST /accounts/rename` | `{accountId, label?, multiplier?}` | 改名与倍数 |
| `POST /accounts/relogin` | `{accountId, method?}` | 等同于 `POST /login/start` |
| `POST /login/start` | `{provider, method?, accountId?, label?}` | 发起一次登录；不带 `accountId` 是新增账号。返回登录会话 |
| `POST /login/status` `submit` `cancel` | `{id}`，`submit` 另带 `{code}` 或 `{callbackUrl}` | 轮询、贴回代码或回调地址、取消 |
| `POST /credentials/set` | `{provider, value, accountId?}` | 填一把 API key（不回显）；被这家明确拒绝的新 key 会撤掉 |
| `POST /credentials/unset` | `{accountId}` | 从 DSH 凭据库删掉这把 key |
| `GET /assets/<文件>` | | 小人图片 |
| `POST /providers/auto-switch` | `{provider, enabled}` | 按供应商开关自动切换（面板的「主动换号」）；没设过的一家是关 |
| `POST /settings/auto-switch` | `{enabled}` | 自动切换的总闸，缺省开 |
| `POST /cooldown/clear` | `{accountId, provider?, model?}` | 清除冷却（契约扩展） |
| `GET /models` | | 模型目录。`source` 为 `catalog` / `local` / `fallback`；每家的 `enforcedOn` 是这一家照办启停的本模块路由（空的就是只登记）。OpenCode 的行另带推理档、每月额度，那一栏另带 `addable`，见 `docs/panel-contract.md` |
| `POST /models/{enable,disable}` | `{provider, model}` 或 `{targets: [{provider, model}]}` | 启停，一个或一批。本模块自己的路由（`forge-grok`、`forge-chatgpt-codex`、`forge-kimi`、`forge-opencode`）照办：停用的模型不列，直接请求拒绝。DSH 自己的路由（如 `kimi-coding`、`deepseek-official`）与官方 runtime 不看它，在那里只是登记 |
| `POST /models/settings` | `{model, patch}` | 一个实际模型的参数；`null` 清掉一项 |
| `POST /models/mapping` | `{provider, request, model}` | 请求名归到哪个实际模型 |
| `POST /models/custom` | `{provider, model, contextWindow?, remove?}` | 手动加、删一个模型；加 Kimi 的必须给 `contextWindow` |
| `GET /usage?days=1\|7\|30` | | 每个路由、模型的次数与 token |
| `POST /models/policy` | `{limits?, allowlist?}` | 读写额度池与 allowlist（契约扩展） |
| `GET /describe` | | 版本、状态目录、各家能力、告警 |
| `POST /pools/current` | `{provider, pool}` | 一个池的当前账号（leader 接口） |
| `POST /pools/set-current` | `{provider, pool, accountId, by?}` | 设为当前，记一条切号记录；经这里缺省记作 `panel` |
| `POST /pools/sessions` | `{provider?, pool?, accountId?}` | 哪个会话最近在哪个账号上 |
| `GET /switches` | | 切号记录（旧的在前，最多 200 条，名字取账号现在的名字），给面板的「最近切号」；进程内的 `switches()` 是给 Forge 的接缝，形状另是一种 |

失败一律是 `{ ok: false, error: { code, message, details? } }` 加对应状态码。

## 进程内服务

```js
ctx.inject(['forgeSubscription'], (c) => c.forgeSubscription.inventory())
```

方法：`describe` `inventory` `refresh` `accountAction` `setAutoSwitch` `models` `setModel` `setPolicy` `isModelEnabled`、登录与凭据（`loginStart` `loginStatus` `loginSubmit` `loginCancel` `credentialsSet` `credentialsUnset`），给模型桥用的选号接口 `acquire` `failBeforeOutput` `failAfterOutput` `commit` `release` `reportFailure` `cooldowns` `clearCooldown`，以及 leader 的切号接口 `currentAccount` `setCurrent` `sessionsByAccount`（见「ChatGPT 原生接入」）。全部是异步的。`acquire` 可以带 `pool`，但只能是自动换号的池；不带时碰不到不换号的池。`failBeforeOutput` `failAfterOutput` `commit` `release` 只认 `acquire` 给出去的绑定：插件自己的模型路由的绑定外面碰不到（不能替它记冷却、提交或放掉），给别的 id 回 `NOT_FOUND`；`release` 对已经放掉的绑定什么也不做。`reportFailure` 的 `provider` 写路由名（如 `forge-grok`、`forge-chatgpt-codex`）也行，按它所属的那一家记（以前写路由名记下的冷却对不上任何账号，现在会真的冷却那个号，这是有意的）；不换号的池里的号记不下。`reportFailure` 和选号引擎别处一样，只为额度用尽与登录类失败（`AUTH`、`INVALID_CREDENTIAL`、`MISSING_CREDENTIAL`）记冷却，只认码：给了引擎不认识的码（如 `HTTP_400`、DSH 的 `PI_AI_ERROR`）什么也不记，不再从 `message` 里猜，只有一个码也没给时才看 `message`；限速、服务端错误、超时、空回答、断流什么也不记，回 `null`。记下的冷却照旧让之后的请求跳过这个号，落到池里别的号上：Grok、ChatGPT 常规池与 `acquire` 都是这样——登录类的冷却是这样，额度的冷却也是这样，自动切换关着时也一样。要让这些池每个请求都从当前号起步，得照 dsh-forge 的设计 `docs/design/02-subscription.md` §4.1、§4.2 重做选号，还没做（见「Grok 原生接入」）。Kimi 的 key 池每个请求都从当前 key 起步，只有额度用尽能让请求用上别的 key，见「Kimi key 号池」。leader 接口里，有账号池的一家（chatgpt、kimi）必须给 `pool`：每个池各有自己的当前号。

Grok 与 ChatGPT 路由要的凭据读写口、登录账号表与响应头额度的入口只在插件进程内交给它们自己的适配器，不在这里，也不在任何 HTTP 路由里。

### 给 Forge 的接缝

Forge（`@forge/core`）经同一个服务查额度、切号、听额度事件。形状在 `types/seam.d.ts`，与 Forge 仓库的 `types/external/forge-subscription-v3.d.ts` 逐字一致，要改就两边一起改。`describe()` 报 `seam: 3`，下面的方法齐了才报；没有这一格的是旧版，Forge 当订阅模块不在。代码在 `host/seam.js`。

| 方法 | 回答 |
|---|---|
| `describe` | 原有的，加 `seam`、`routes`（登记了的路由各属哪家哪个池）、`sessionOptions`（此刻是空表） |
| `inventory` | 原有的盘点，去掉邮箱、凭据引用名，加各池 `servingNow` |
| `readingFor({ route, model })` | 这条路由此刻会用哪个号、它的窗口读数；查不到是 `unknown` 带原因，不给 0 |
| `models` | **数组**，一行一个路由的一个模型：窗口、此刻能不能用、最早何时恢复。`GET /models` 还是给面板的那一份 |
| `routeOf` `isModelEnabled` `cooldowns` `currentAccount` | 路由属哪个池；模型启停；冷却；一个池的当前号 |
| `setCurrent({ provider, pool, accountId, by, actor })` | 就是面板的「设为当前」，记下是 leader 的哪个会话切的。算人手动的，不算自动换号，不受自动切换的开关管。停用的号、这条路由用不上的号（如 Grok 的 API key）拒绝，码是 `ACTION_UNSUPPORTED`，当前号不动 |
| `servingSessions` | `active` 此刻在途的请求与桥的会话，`last` 每个会话的上一步 |
| `refresh` | 现读一遍，回条数与失败；ChatGPT 的读数不到 5 分钟不再读 |
| `switches({ after, limit })` | 切号记录，旧的在前；`after` 是毫秒时刻 |
| `events({ after, limit })` `onEvent` | 额度事件：读日志、听新的 |
| `poolSnapshot` `onPoolChange` | 各池的分档（`ok`、`low`、`exhausted`）、当前号、最紧的窗口；分档类的格子变了才提醒 |
| `setSessionOptions` `clearSessionOptions` `sessionOptionsOf` | 按会话的选项；此刻一个也没有，设哪个都是 `UNKNOWN_OPTION` |

**看它接上了没有**：`POST /api/forge-core/call`，正文 `{"verb":"member.list","args":{}}`，看走本模块路由的成员那一格 `data.members[].quota`：接上了是 `live`（或 `stale`、带别的原因的 `unknown`），没接上是 `unknown`、`reason` 为 `SUBSCRIPTION_ABSENT`。`system.health` 的 `features.forgeSubscription` 只说服务在不在，接缝是旧版时也是 `true`；`GET /describe` 是给面板的，不带 `seam`。

**事件日志**是状态目录里的 `events.json`（`{ version, epoch, nextSeq, events }`，最近 2000 条，`host/seam-log.js`）：先写盘再提醒监听者，重启后读得回。七种：`quota.exhausted`、`quota.low`（某个窗口剩 10% 及以下，每个窗口一个周期一次）、`quota.reset`、`account.switched`、`account.needs_login`、`account.login_restored`、`quota.recheck.gave_up`。几个 DSH 进程共用一份日志，但监听者只听得到本进程写的。用尽之后到点重查额度，只在有人听事件时才做，停用的号等启用之后再查；没装 Forge 时不起定时器，不多发请求。

key、令牌、cookie、邮箱、凭据引用名都不经接缝交出去，也不写进事件日志。没改过名的 key（名字就是引用名）在接缝里只写家名。

## 状态

`~/.dsh/state/forge-subscription/`（可用配置项 `stateDir` 改）：

| 文件 | 内容 |
|---|---|
| `accounts.json` | 账号登记：别名、置顶、停用、倍数、所在的池，被移除账号的记录，以及切号记录（`switches`，最近 200 条：「设为当前」、新登录或新 key 进空池，和 Kimi 号池自己写的 `by:'auto'`，后者带 `reason`：`quota-exhausted` 是额度用尽自动换，`only-key` 是加载时给唯一的一把 key 设为当前） |
| `readings.json` | 额度读数与上次刷新失败的原因 |
| `settings.json` | 每供应商的自动切换（没设过是关）、模型启停、额度池、allowlist、人加的模型（`localModels`）；设过才有的三项：`autoSwitchAll`（总闸，没有是开）、`modelSettings`、`modelMappings` |
| `usage.json` | 每天每个路由、模型的次数与 token，留 90 天 |
| `selection.json` | 冷却表、会话游标，每个会话的上一步（`served`） |
| `events.json` | 额度事件日志，最近 2000 条（见「给 Forge 的接缝」） |
| `accounts/` | 面板加的账号各自的专用目录（官方工具的登录状态在里面，由官方工具自己管理）；Grok 与 ChatGPT 的登录账号没有目录 |
| `runtime-cwd/` | 官方 runtime 子进程的工作目录（空目录） |

这些 JSON 文件里没有任何密钥或 token：key、Claude 长期 token 与 Grok、ChatGPT 的凭据包只在 DSH 凭据库里，这里只记引用名。

## 不变的规则

1. 只走官方 runtime 与官方登录。不自建 OAuth，不自己刷新 token，不拿 token 直连订阅后端或用量接口，不伪造客户端标识，不从厂商的配置文件里读 token。面板登录调起的是官方工具自己的流程；经手的秘密只有 `claude setup-token` 打在终端上的长期 token（它只进 DSH 凭据库、只作为 `CLAUDE_CODE_OAUTH_TOKEN` 交给官方二进制），不进日志、不进状态文件、不发给浏览器。
   **例外是 Grok 与 ChatGPT**（用户批准，只对这两家）：由插件原生接入，自己做登录与刷新。Grok 按 Grok Build 的方式直连 xAI 的 `cli-chat-proxy`（见上文「Grok 原生接入」）；ChatGPT 用 Codex 客户端的 OAuth 常规登录、直连 ChatGPT 订阅后端，`originator` 与 User-Agent 写本插件自己的名字，`version` 头写 Codex CLI 正常发布过的版本号（主人定；见上文「ChatGPT 原生接入」）。它们的凭据包同样只进 DSH 凭据库，不进日志、不进状态文件、不进任何错误信息与 HTTP 响应；ChatGPT「OAuth 登录」贴回的回调地址（含授权码）只交给插件自己的驱动，同样用完即丢。它们从不读 `~/.grok`、`~/.codex` 或其它应用的凭据文件。
   Kimi 号池用的是 API key，不是登录令牌。它的请求由 DSH 自带的 pi 适配器在 DSH 进程里发出，线上是 DSH 自己的名字，这条路由上本插件不写客户端标识。
2. 查不到就显示查不到。失败不拿旧值顶替；过期的「已用尽」读数不算证据；旧读数标出来源和年龄。
3. 不重复投、不假装成功。换号重发只发生在本次请求尚未产出任何内容之前。Kimi 号池只为明确的额度用尽换 key：限速、上游忙、key 被拒、不认客户端、服务端错误、断流都不换，原样交给 DSH，之后的请求也不因它们落到别的 key 上（主人 2026-12-05）；出内容后遇到额度用尽、开着自动切换时，只换池的当前 key，这一次不重发。
4. 状态全部落盘，只有一个状态目录；不写宿主会话日志，不读其它插件的私有文件。
5. 名字避开 DSH 自带的 experimental forge 家族。

## 目录

```
plugin.js              宿主入口（Cordis 函数插件）
core/                  纯逻辑：ids、inventory、models、freshness、selection、errors
providers/key/         四家 key 型
providers/runtime/     runtime 型在本阶段的形态：agy 的官方输出解析、Claude Agent SDK 读取、官方工具的登录驱动
providers/grok/        Grok 原生接入：oauth（设备码登录、刷新）、tokens（每账号的令牌管理）、wire（请求、SSE、错误）、catalog（目录、额度、套餐）、adapter（DSH 适配器）、index（对外入口）
providers/responses/   从 Grok 分叉出的 Responses 核心（眼下只给 ChatGPT 用）：errors、sse、translate（翻译、用量、回放）、input（消息 → input）、turn（一次请求从发出到收尾）、http（有界读体）
providers/chatgpt/     ChatGPT 原生接入（常规登录）：codex-oauth（OAuth 贴回、设备码、换令牌、刷新、注销）、tokens（每账号的令牌管理）、wire（请求、zstd、错误表）、codex-version（请求里发的 Codex 版本号：配置、npm 上的最新正式版、底线）、catalog（目录）、quota（wham/usage 与响应头额度）、adapter（DSH 适配器，一个池一个实例）、index（对外入口）
providers/kimi/        Kimi 号池的路由 forge-kimi：dsh-pi（全仓库唯一碰 DSH 包的文件：DSH 的 pi 适配器一个号池一个、复用，载入自查）、failures（只认明确的额度用尽与 key 被拒）、adapter（DSH 适配器：选 key、换 key、交给 DSH 的失败）
providers/opencode/    OpenCode Go 号池的路由 forge-opencode：family（交给上面那套内层与适配器的参数）、failures（只认 GoUsageLimitError 与 key 被拒）、catalog（线上清单 ∩ pi 的表）
providers/retry-policy.js  直连上游的路由交给 DSH 的重试策略（key 池路由从这里取）
store/                 状态文件
host/                  配置、服务、路由、登录会话；key-pool（Kimi、OpenCode 的 key 池）、auto-switch（key 池的全局切号）；seam、seam-log（给 Forge 的接缝与它的事件日志）
types/                 新代码的接口声明（运行时不加载，tsc 查）
client/index.js        面板（订阅与余额、详情页、登录、模型与提供商、浮动小人）
client/assets/         小人图片
docs/panel-contract.md 宿主与面板之间的接口约定
tools/panel-harness/   面板的渲染验证（jsdom，自带依赖）
poc/FINDINGS.md        官方 runtime 的实测记录
poc/codex-probe.mjs    Codex app-server 的只读探针（历史记录：插件已不经 app-server）
poc/claude-probe.mjs   Claude Agent SDK 的探针（info / usage 不消耗额度；turn / steer / session 各发一两条极短的消息）
poc/agy-acp-probe.mjs  agy acp 的探针（handshake 不消耗额度；prompt / steer 会发消息）
poc/grok-live.mjs      Grok 原生接入的真账号实测（面板里登录之后运行；发几个最小的请求，打码保存到 poc/out/）
tests/
```
