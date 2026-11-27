# @forge/subscription

dsh-forge 的订阅模块。只管这几件事：

- **订阅与余额**：供应商 → 账号 → 额度窗口 / 余额 / 冷却，以及在面板里登录和管理账号。
- **模型与供应商**：各家的模型目录、启用 / 停用、额度池与 allowlist（宿主接口在；页面等模型桥做完再做）。
- **Grok 订阅的模型路由**：经面板登录的 Grok 账号，在 DSH 里是一条模型路由 `forge-grok`（「Grok（订阅）」），见下文「Grok 原生接入」。
- **ChatGPT 订阅的模型路由**：经面板常规登录的 ChatGPT 账号，在 DSH 里是一条模型路由 `forge-chatgpt-codex`（「ChatGPT（常规登录）」），见下文「ChatGPT 原生接入」。

面板长什么样、为什么这样做，依据在 `docs/reference/`：`prototype-spec.md`（用户给的原型的逐元素规格）、`user-intent.md`（用户自己的话）、`login-flows.md`（各家官方登录流程的实测）。宿主与面板之间的接口约定在 `docs/panel-contract.md`。

它不碰会话、消息和 forge 的面板；forge 通过进程内服务 `ctx.forgeSubscription` 使用它。Grok 与 ChatGPT 的路由只经 DSH 的模型服务接进来，自己不读写会话。

目标宿主：DSH 0.2.3-alpha.2 及以上。宿主半部是纯 ESM JavaScript，运行时不依赖任何 DSH 包，没有构建步骤。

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
npm test        # node --expose-gc --test tests/*.test.mjs，不联网、不需要任何账号（Grok 与 ChatGPT 的测试用假的 fetch 与本机的假服务）
```

## 供应商

| id | 类型 | 额度从哪里读 | 账号从哪里来 |
|---|---|---|---|
| `claude` | runtime | 官方 Agent SDK 的结构化用量（不发消息、不发起对话回合、不消耗额度） | 缺省登录目录 `~/.claude`，或另加的 `CLAUDE_CONFIG_DIR` |
| `chatgpt` | runtime（原生登录） | 插件自己读 `GET https://chatgpt.com/backend-api/wham/usage`（后台最多每 5 分钟一次），并在每次推理后读响应头 `x-codex-*` | 在面板里常规登录（插件原生的 OAuth 贴回或设备码，凭据进 DSH 凭据库）；不运行 `codex`，不看 `~/.codex` 或任何 `CODEX_HOME`，见「ChatGPT 原生接入」 |
| `agy` | runtime | `agy -p "/usage" --output-format json`（不消耗额度） | 缺省是当前用户的家目录，或另加的每账号一个 `HOME`（agy 的 `--app-data-dir` 只有 `agy acp` 认，换 `HOME` 才能让额度也读得到） |
| `opencode` | key | `GET https://opencode.ai/zen/go/v1/usage` | 凭据引用 `OPENCODE_API_KEY`、`OPENCODE_API_KEY_2` |
| `kimi` | key + 官方登录 | key：`GET https://api.kimi.com/coding/v1/usages`；登录账号：官方 CLI 的本地接口 | 凭据引用 `KIMI_CODING_API_KEY`；或经 `kimi login` 登录的 `KIMI_CODE_HOME` |
| `grok` | key + 原生登录 | key：查不了，如实显示；登录账号：插件自己读 `GET https://cli-chat-proxy.grok.com/v1/billing?format=credits` | 凭据引用 `XAI_API_KEY`、`GROK_BUILD_ACCESS_TOKEN`；或在面板里登录（插件原生的设备码登录，凭据进 DSH 凭据库） |
| `deepseek` | key + DSH 账号 | key：`GET https://api.deepseek.com/user/balance`；DSH 账号：DSH 自己的 `deepseekAccount.getBalance` | 凭据引用 `DEEPSEEK_API_KEY`；DSH 自己登录着 DeepSeek 账号时另有一行 |

key 型的密钥只通过 DSH 凭据库按引用名解析，本插件不保存密钥；状态文件里只有引用名。在面板里填的 key 也是写进 DSH 凭据库。Grok 与 ChatGPT 登录账号的凭据（访问令牌、刷新令牌、到期时间、身份）也只在 DSH 凭据库里，账号登记里只有引用名。

**DSH 自己登录的 DeepSeek 账号（只读）。** DSH 登录着 DeepSeek 账号（不是 API key）时，DeepSeek 一栏最前面多一行「DeepSeek 账号」：下面是平台打码后的邮箱或手机号，余额每个币种是充值 + 赠金（详情里分开，负数照实）；DSH 没登录或没有账号服务（headless）时没有这一行。插件只经 `ctx.get('deepseekAccount')` 调 `getState`、`getProfile`、`getBalance`，听 `credentials/record-updated`（`deepseek-account-platform/default`）与 `deepseek-account/signed-out` 知道登录变了；不发起、不退出这个登录，不碰 token，自己不连 DeepSeek。这一行只能刷新，不进账号登记表（选号不会选它），读数只在内存里、5 分钟有效；余额和 API key 的照常相加、照常计数。

## 登录

面板里的登录按钮（每种方式一个：「OAuth 登录」「设备码登录」「长期 token」「添加 API key」，按契约里方式的 `kind`）与「重新登录」调起的是各家官方工具自己的登录流程；本插件只在官方工具和面板之间转手几样东西：官方工具给出的链接与设备码、用户贴回的代码。Grok 与 ChatGPT 是例外：登录由插件自己完成（见下文「Grok 原生接入」「ChatGPT 原生接入」）。

| 供应商 | 方式 | 调起的官方流程 | 面板里 |
|---|---|---|---|
| chatgpt | OAuth 登录（排前） | 插件原生：Codex 客户端的 OAuth（`https://auth.openai.com/oauth/authorize`，PKCE，回调写 `http://localhost:1455/auth/callback`，本机不监听） | 授权链接；在任何一台电脑的浏览器里同意，浏览器最后停在打不开的 `localhost:1455` 页面，把地址栏整段贴回面板，插件自己核对、换令牌 |
| chatgpt | 设备码登录 | 插件原生：`https://auth.openai.com/api/accounts/deviceauth/*` | 链接 `https://auth.openai.com/codex/device` + 码，插件自己轮询。账号要在 ChatGPT 设置 → 安全里开着设备码登录；没开的，OpenAI 的验证页自己会拦下并说明，面板不另写提示（主人 2026-11-27 定） |
| claude | 登录 | `claude auth login` | 链接；授权页给一段代码，贴回面板 |
| claude | 长期 token | `claude setup-token`（经宿主的伪终端） | 同上；token 存进 DSH 凭据库。这种 token 只有推理权限，**额度读不到** |
| agy | 登录 | `agy acp --login` | Google 链接；贴回授权码 |
| kimi | OAuth（实验性） | `kimi login`（官方 Kimi Code CLI 的设备码登录） | 链接 + 码，等它自己轮询完成。Kimi 正规的接入方式是 API key，这种登录排在 API key 之后 |
| grok | 登录 | 插件原生的设备码登录：`https://auth.x.ai/oauth2/device/code`，用 Grok Build 的公开客户端与它申请的十个 scope | 链接 + 码，插件自己轮询；成功后凭据包写进 DSH 凭据库 |
| opencode / kimi / grok / deepseek | API key | — | 填 key，写进 DSH 凭据库，随即读一次确认 |

- 各家的登录方式只在它的官方 CLI 装了的时候才提供（`claude`、`agy`、`kimi`；在 `PATH`、`~/.local/bin` 里找，也可以用配置项 `commands` 指到别处）。kimi 没装 CLI 时只有 API key。Grok 与 ChatGPT 的登录不需要任何 CLI，凭据库能写就提供。
- kimi 与 grok 可以同时有两种账号：API key 账号，和登录的账号。kimi 的登录账号经官方 CLI 自带的本地接口读套餐与额度（`kimi web --json` 的 `/oauth/usage`），API key 账号走公开的用量接口；grok 的登录账号由插件自己读 `billing` 与 `user` 接口，API key 账号没有可查的接口。
- 新增的账号各有一个专用目录，在状态目录的 `accounts/<供应商>/<随机名>/` 下：Claude 用作 `CLAUDE_CONFIG_DIR`，Antigravity 用作 `HOME`，Kimi 用作 `KIMI_CODE_HOME`。里面的登录状态由官方工具自己读写，本插件从不打开。登录没成，目录会被删掉；移除面板加的账号时也一并删掉。（以前经官方 codex 登录的 ChatGPT 账号在 `accounts/chatgpt/` 下有自己的 `CODEX_HOME`；那条路 2026-11-27 退役，加载时还留着的这种目录一并删掉，见「ChatGPT 原生接入」。）
- Grok 与 ChatGPT 的登录账号没有目录：账号只有一个生成的 id，登录得到的凭据包写进 DSH 凭据库的 `FORGE_SUBSCRIPTION_GROK_<id>` / `FORGE_SUBSCRIPTION_CHATGPT_<id>`，账号登记里只记这个引用名。重新登录覆盖同一条；移除账号时删掉它；登录没成（或服务端随即不认）不留下账号，也不留下凭据。
- 官方工具说登录成功之后，插件还会向它再读一次这个账号；它仍然说没登录，这次登录就算失败。
- 成功路径（贴回代码之后）在这台机器上还没有用真账号走过一遍：发起、拿到链接或设备码、取消、超时都实测过，贴回代码之后的判断依据的是官方工具的源码与输出文字（见 `docs/reference/login-flows.md`）。

**贴回回调地址（ChatGPT「OAuth 登录」）。** 授权页最后把浏览器带到 `http://localhost:1455/auth/callback?code=…&state=…`；浏览器在别的机器上时那一页打不开。把地址栏里的完整地址贴回面板（只贴查询串、`code#state` 或光授权码也认），插件自己的驱动先核对 `state`、再看授权页有没有报错、再取授权码，换令牌也是它自己做；本机不监听任何端口（devbox 上的官方 `codex` 登录也用 1455）。拒绝贴回的原因都是固定的话，不带贴回内容的任何部分。贴回的地址含授权码：不记日志、不存、不回显，用完即丢。以前经官方 `codex app-server` 登录时把回调原样转交给本机端口的那一套（`codexLogin`、`relayLoopback`）2026-11-27 随旧账号一起去掉了；`providers/runtime/login.js` 里只留下核对回调地址的 `callbackPath`，ChatGPT 的驱动在用。

Claude 这一家需要 `@anthropic-ai/claude-agent-sdk`（可选依赖，≥ 0.3.332）。它是按需加载的：Node 从本插件目录向上找得到就用，找不到时 Claude 一栏如实显示「没有安装」。在本目录执行 `npm install` 即可装上；SDK 自带对应版本的 Claude Code 二进制，登录状态与终端里的 `claude` 共用。

## Grok 原生接入

本插件的规则是只走官方 runtime；Grok 是用户批准的唯一例外（只对 Grok）：登录、刷新令牌、模型目录、额度与模型请求都由插件自己完成，不运行 grok 二进制。做法照 xAI 开源的 Grok Build（Apache-2.0）与两份现行开源实现 OpenClaw、Shunt；线上约定与取舍见 `docs/reference/grok-four-way-comparison.md` 第 6 节与 `docs/reference/grok-build-wire.md` 的两份回查。代码在 `providers/grok/`。

**模型路由。** DSH 的模型服务在时，插件登记路由 `forge-grok`（显示名「Grok（订阅）」），随插件卸载一起撤掉。

- 目录来自 `GET {grokBaseUrl}/models`（按账号缓存 5 分钟，同一账号同时只有一次请求，各账号并行读；失败也缓存 1 分钟，免得一个坏掉的目录让每一步都去打上游）。读不到时用上一次读到的；从没读到过就用内置的 grok-4.6 / grok-4.5，并在说明里标出来。还没有登录任何账号时，这条路由的目录是空的。
- 每一步（DSH 的 prepareCall）不等上游目录：有缓存就用（过期了也用，刷新放到后台）；只有从没读到过目录时才等它最多 5 秒，等不到先用内置目录。
- 行里的接口风格照 OpenClaw：没写、`responses`、`chat`、`language` 走 `/responses`，别的（`chat_completions`、`messages`）不列。行里自带的 `baseUrl` 只认 https 的 `grok.com` / `x.ai` 主机，回环地址与别的主机都当没写（令牌不会被一行目录引到别处）。`X-XAI-Token-Auth` 只发给 `cli-chat-proxy`。
- 上下文窗口、缺省输出上限、推理档位都取自目录。只声明文字输入：图片由 DSH 换成文字占位。
- 每一步：在这家的登录账号里选号（插件自己的选号与冷却，同一会话尽量用上次的号；会话游标只留最近的 500 个）→ 取能用的访问令牌（剩不到 5 分钟就刷新，一个账号同时只刷新一次，刷新不受取消影响，轮换出的新令牌先写回凭据库；手里的令牌还撑得过一次刷新时这一步不等，刷新在后台跑）→ `POST {grokBaseUrl}/responses`。
- 调用方拿了块就走开、既不收尾也不取消：空闲时限一到，上游连接关掉、选号释放。非 2xx 的错误体最多再等 5 秒，读不完就按已到的状态码给出（401 照样触发刷新重发）。服务端在错误里回显的令牌先抹掉再进错误信息。
- 出第一个块之前失败才会换号：429、额度用完、5xx、超时、连不上会换到下一个账号并记冷却；401 先强制刷新一次、用新令牌重发一次，再 401 就算这个账号的登录失效（面板上标「需要重新登录」）。403（套餐或策略门槛）从不刷新令牌，原话交出。出了第一个块以后不重试、不换号。
- 重试由 DSH 的重试插件按这条路由的策略执行：只重试 `SERVER`、`TRANSPORT`、`TIMEOUT`、`STREAM_CLOSED`、`EMPTY_RESPONSE`、`RATE_LIMIT`，服务端 120 秒以内的 `Retry-After` 会照办。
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

Grok 的例外也给了 ChatGPT（用户批准，条款一侧的风险由用户承担）：**常规登录**——用 Codex 客户端自己的 OAuth client（`app_EMoamEEZ73f0CkXaXp7hrann`）登录，直连 ChatGPT 订阅后端的 Responses 接口 `POST https://chatgpt.com/backend-api/codex/responses`，无状态、`store:false`、每个 DSH 步骤一个请求、每步带全部历史，形状和 OpenCode、OpenClaw、Pi 的「Codex 登录」一样。登录、刷新与注销、模型目录、额度与模型请求都由插件自己完成，不运行 `codex` 二进制，不读 `~/.codex`。线上约定与取舍见 `docs/reference/chatgpt-native-wire.md`（第 4 节是常规登录的线上契约，第 5–7 节是本仓库里怎么放）。代码在 `providers/chatgpt/`；SSE 解析、用量、回放与一次请求的收尾是从 Grok 分叉出来、参数化过的一份核心 `providers/responses/`，眼下只给 ChatGPT 用，Grok 一行没动。两份并存期间，任何一份里的泄露或收尾修复都要改到另一份。

**账号池与路由。** ChatGPT 的账号分池（`source.pool`），每个池一条 DSH 路由、一个适配器实例，一个池的请求在构造上就落不到别的池的账号上，`replayState` 也不会交错：

| 池 | 路由（显示名） | 换号 | 状态 |
|---|---|---|---|
| `codex` | `forge-chatgpt-codex`（「ChatGPT（常规登录）」） | 照这家的自动切换开关，和 Grok 一样 | 已做 |
| `siwc` | `forge-chatgpt-siwc`（「ChatGPT（SIWC）」，实验性） | 从不自动换号，只用「设为当前」的那一个 | 选号规则已做；登录、线上格式、路由没做（见下） |

两池之间换号，在 DSH 里算「换模型」，会多一条「[model changed…]」并做压缩的换模型检查。

**模型路由 `forge-chatgpt-codex`。**

- 目录来自 `GET {chatgptBaseUrl}/codex/models?client_version=<Codex 版本号>`（见下文「Codex 版本号」），只用池里置顶的那个号读（没有置顶就第一个启用的）；它读不到才轮到下一个，一次一个。池里别的号不读目录、也不为此刷新令牌（Codex、OpenCode、OpenClaw 也只用正在用的号读）。按账号缓存 5 分钟，同一账号同时只有一次请求，失败也缓存 1 分钟；推理响应头 `X-Models-Etag` 变了就提前重读；读到一半账号被移除，结果不写回缓存。Codex 版本号换了，按旧版本读的缓存不再算数：路由在后台按新版本重读一次，列出来的模型变了才通知 DSH 重新列。只列 `visibility` 为 `list` 的行，按 `priority` 排。读不到时用上一次读到的；从没读到过就用内置目录（Codex 0.172.0 自带目录里可见的十行，按账号套餐与当时的 Codex 版本号筛过，不放 `gpt-5.5`），说明里标出来。池里没有启用的账号时目录是空的，DSH 不显示这条路由。
- 每一步（DSH 的 prepareCall）从不等网络：有缓存就用（过期了也用，刷新放到后台）；从没读到过目录时先用内置目录。模型信息总是带上下文窗口（认不出的模型用目录里最小的窗口 272,000）：没有它 DSH 切不到这条路由。不声明 `defaultMaxTokens`（这条线不收输出上限）；只声明文字输入。
- 请求：系统文字放在 `input` 开头的 `developer` 消息里，从不用顶层 `instructions`（GPT-6.2 起顶层 `instructions` 即使命中缓存也按未缓存计费）；lite 模型的工具放开头的 `additional_tools`；推理带回加密内容与原条目 id；`prompt_cache_key` 与 `session-id` 用 DSH 的会话 id（截到 64 字）。头里的 `originator` 与 User-Agent 写本插件自己的名字（`forge_subscription/<版本> (<os> <版本>; <架构>)`），`version` 头是 Codex CLI 的版本号（见下文「Codex 版本号」）。请求体 zstd 压缩，压缩后 ≥ 900 KiB 不发、报 `CONTEXT_WINDOW_EXCEEDED` 让 DSH 先压缩；后端那个确切的 zstd 400 换编码重发一次。`maxTokens`、`temperature` 静默丢掉，`stop` 报 `UNSUPPORTED_OPTION`。
- 每一步：在常规池里选号 → 令牌管理给出能用的访问令牌与 `chatgpt-account-id`（出自同一次读凭据库；剩不到 5 分钟就刷新；一个账号同时只刷新一次，刷新不受取消影响，轮换出的新令牌先写回凭据库；refresh token 是一次性的，绝不重用；读凭据库有时限，同一账号同时只有一次读，凭据库卡住时挂着的读不随步数增长）→ 发请求。刷新途中账号被移除或重新登录过，轮换出的那一对不交给这一步，以凭据库为准。出第一个**内容块**之前失败才会换号（只有用量、没有内容的回答也算之前）：照自动切换开关换到池里下一个号并记冷却；401 先强制刷新一次、重发一次，再不行就算这个账号的登录失效（面板标「需要重新登录」）。用量上限（429 `usage_limit_reached`）报 `ACCOUNT_QUOTA`，冷却到服务端说的真实重置时刻（最长 8 天），不截到 120 秒。出了第一个内容块以后不重试、不换号。
- 每次响应头一到，`x-codex-*` 额度就解析成一个小对象交给服务层，和盘上的读数比：任一窗口用量变动 ≥ 1 个百分点、重置时刻挪了、窗口增减时写读数；没有明显变化时最多 60 秒写一次盘，但每一次都算确认——读数从确认那一刻起算新鲜（面板上的「N 前」也从那一刻算），不为它再去读 `wham/usage`。确认只记在内存里，重启后从盘上的读数时间算起。
- `wham/usage` 是直接打到 chatgpt.com 的请求：面板点「刷新」、登录后的第一次读数时立刻读；别的时候只在读盘点（面板开着）时、读数过了 5 分钟才在后台读一次，不论用量多高（以前按用量缩到 30 / 15 / 5 秒，那是读数还是本机 codex 进程的本地调用时定的）。读失败之后服务端说的 retry-after 再短，也至少等 5 分钟再试。读不到就是读不到，不编数：旧读数标旧、写多久之前、带原因。别家的节奏不变（有效期 5 分钟，失败照 retry-after）。
- 调用方拿了块就走开、既不收尾也不取消：空闲 300 秒（任何一帧都算活着）上游连接关掉、选号释放。没有中间队列，`break`、`return()`、抛错、取消信号走同一处收尾；压力测试 `tests/chatgpt-adapter-soak.test.mjs` 经这条路由跑一千三百多个回合（十一种退出方式，含 401 重发、出内容前换号、一百多 KB 历史加几十 KB 回答的大回合）证明连接、句柄、监听、内部表都回到原样，强制回收后 V8 堆、ArrayBuffer 与 external 都不随回合数增长（每回合 512 字节加一份固定余量；Buffer 的底层内存不在 V8 堆里，只看 heapUsed 看不见它）。
- 空闲计时照 Codex：任何一帧都算活着，`response.in_progress` 之类的进度帧也算（注释行不算）。所以一个一直发进度帧、永远不收尾的后端会让这一步一直挂着，直到 DSH 取消；插件自己没有「整个回合最长多久」的上限。这是有意照抄 Codex，不泄露（拉取式读取，缓冲有界）。
- 回答以 `response.incomplete` 结束时：`max_output_tokens` 是 `max-tokens`，`content_filter` 是 `CONTENT_REFUSED`；别的原因（包括 `interrupted`）不算答完——出了完整的工具调用就照 `tool-calls` 收尾（DSH 执行之后接着采样，等于 Codex 的再采样），否则还没出内容是 `SERVER`、出了内容是 `STREAM_CLOSED`，DSH 重试。
- 重试由 DSH 的重试插件按这条路由的策略执行：只重试 `SERVER`、`TRANSPORT`、`TIMEOUT`、`STREAM_CLOSED`、`EMPTY_RESPONSE`、`RATE_LIMIT`，服务端 120 秒以内的等待会照办。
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

**leader 的切号接口。** 进程内（`ctx.forgeSubscription`）与 HTTP 各三样：`currentAccount({ provider, pool })` 查一个池的当前账号；`setCurrent({ provider, pool, accountId, by })` 把一个账号设为它所在池的当前账号（就是面板上的「设为当前」，记一条切号记录：谁、何时、从哪个号到哪个号，只留最近 200 条），在跑的会话下一步就用新号；`sessionsByAccount({ provider?, pool?, accountId? })` 看哪个会话最近在哪个账号上产出过内容（最多 500 条，是「最近一次」不是「此刻」）。没有「额度用尽时自动换下一个」的方法：什么时候换由调用方决定。不换号的池（SIWC）的选号只经它自己的路由，别的插件经 `acquire` 碰不到。

**配置项。**

| 配置项 | 缺省 | 说明 |
|---|---|---|
| `codexClientVersion` | 空（跟着 Codex 的正式发布走） | 请求里的 `version` 头与读目录的 `client_version`。写了就固定用它（真实发布过的 Codex CLI 版本号，形如 `0.172.0`，比如 `npm view @openai/codex version` 给出的），插件不再去 npm 查；留空就按上文「Codex 版本号」自己跟。改了重启 `dsh web` |
| `chatgptBaseUrl` | `https://chatgpt.com/backend-api` | 只认 `https://chatgpt.com/…`。配置里不放行 http 的回环地址（配错一个值就会把令牌明文送给本机的随便哪个进程）；测试经构造参数用回环地址。`grokBaseUrl` 同样 |

**还没做的。**

- **SIWC**（OpenAI 官方的 Sign in with ChatGPT，直连 `api.openai.com/v1/responses`）：实验性，等仓库公开之后再做首次真实登录；应用名暂定 `dsh-forge`，首次登录前要再确认一次（它一经注册就改不了）。它的登录、刷新、线上格式与路由 `forge-chatgpt-siwc` 都还没写；它要的「池里不自动换号、只用设为当前的那一个、额度用完只是失败」的选号规则已经在 `core/selection.js` 里，并由测试覆盖。
- 两个 DSH 进程共用一个凭据库时没有跨进程的刷新锁（和 Grok 一样的已知缺口）：只跑一个 DSH 进程时不会触发。
- 图片输入（第二期）。

**真账号实测清单（主人在面板里常规登录之后做；打码存档，做法同 `poc/grok-live-dsh.md`）。** 按 `docs/reference/chatgpt-native-wire.md` 第 8.1 节第 14–20 项与「两条线都做」。2026-11-27 经 DSH 的实测（`poc/chatgpt-live-dsh.md`）与主人的两次登录（一次设备码、一次 OAuth 贴回）定下了标「已定」的部分；标「还没定」的还要真账号——主要是令牌刷新与轮换、注销、能出推理的档位下的推理回放、zstd 的 400、429 的正文。

1. 设备码。**已定**：走通了（主人用设备码登了一个账号，`auth` 是 `codex-device`，额度实时）。**还没定**：申请用户码与轮询的真实回答（真实 `interval`、403/404 等待时的回答体与错误码）；账号的「设备码登录」开关在哪一步起作用（主人说没开的账号 OpenAI 的验证页自己会拦下，面板不为此写提示）。插件照 Codex 把轮询的 403/404 一律当「还在等」。
2. OAuth 贴回。**已定**：走通了（主人把回调地址贴回面板登了另一个账号，额度实时）：同意页收下了 `localhost:1455`、`originator=forge_subscription` 与那几个参数，换令牌、身份核对都过了。**还没定**：重新登录时选另一个账号被拒、原凭据不变（只用假后端测过）；令牌响应带不带 `expires_in`（没有也有后备）。
3. `version` 头与 `/codex/models?client_version=`。**已定（部分）**：实测时发的是插件当时自己的版本号 2026.11.27，plus 账号列出 10 个模型，都是实时目录，没有 `gpt-5.5`。**还没定**：实测之后才改成发 Codex CLI 的版本号（缺省跟着 npm 上 `@openai/codex` 的最新正式版，底线 0.172.0；主人 2026-11-27 定，见上文「Codex 版本号」），改后列出哪些模型、`X-Models-Etag` 怎么变，还没在真账号上看过。后端按这个数放模型（OpenClaw 记过：0.164.0 看不到 GPT-6.2，0.0.0 回一份冻结的旧列表；实测 0.1.0 回空目录）。日志里有「Codex 版本号从 … 换成 …」时，看目录是不是跟着重读了。
4. 工具与回放。**已定**：不带 Codex 内部的 `x-openai-internal-codex-responses-lite` 头，一次工具往返正常；回放带条目 id 与 `phase` 在 `store:false` 下照收。**还没定**：能出推理的档位下，`summary:"auto"` 出不出摘要、带密文的推理条目回放收不收（实测用的最低档 Low 一次推理也没出；`/compact` 的摘要请求有 46 个推理 token，但 DSH 的摘要事件只存文字块、不存 replayState，看不到）；`parallel_tool_calls:false` 时还会不会并行；`response.completed` 带不带 `end_turn:false`、`response.incomplete` 的 `interrupted` 出不出现（插件对前者照常 `stop`，对后者不算答完）；`gpt-5.5` 的顶层工具（目录里没有它）。
5. 额度。**已定**：响应头里有 `x-codex-*`，与 `wham/usage` 一致；`wham/usage` 的形状插件读得对。实测也看出插件读 `wham/usage` 读得太勤，已改成后台最多每 5 分钟一次、响应头的确认算新鲜（见上文）。**还没定**：429 的真实正文（`usage_limit_reached` 是 `type` 还是 `code`、`resets_at`）与别的 429 多不多（插件把它们当可重试的 `RATE_LIMIT`、自动切换开着时会换号，Codex 不重试它们；见到成片的 429 就改成不重试）；SSE 里会不会出现 `codex.rate_limits`（插件现在当心跳丢掉里面的数）与 `error` 事件；`response.completed` 的 `output` 是不是空的。
6. 刷新与注销。**还没定**：令牌是否轮换、旧的 refresh token 是否立刻作废；作废的令牌回什么状态与错误码；JSON 体收不收；有没有新的 id_token。注销：JSON 体收不收、回什么；拿一把已经轮换掉的旧 refresh token 去注销，轮换出的新那一把是不是也跟着作废（移除账号撞上刷新时，插件注销的是移除前读出的那一把）。实测期间没有触发刷新，也没有移除过原生账号。
7. zstd、缓存、挑战页。**已定**：同一会话第二步起缓存命中 96.6–98%；两次登录都成了（auth.openai.com 没有把 devbox 的地址拦在挑战页外）。**还没定**：zstd 的 400——照 `openai/codex#60594` 评论的形状发一个未压缩 131,073 字节的合成请求（3 级压缩），看是否 400、换编码重发是否成功。
8. 经 DSH 自己的界面。**已定**：文字、一次工具往返、追问回放、三次中途停止（到 chatgpt.com 的连接 0.6 秒内关掉，不记失败、不冷却）、标题请求、`/compact` 都正常，缺省模型已恢复（`poc/chatgpt-live-dsh.md`）。**还没定**：能出推理的档位下带推理的追问回放（同第 4 项）。

## HTTP 路由（面板用，仅 owner）

实际地址在 `/api/subscription/` 下（DSH 只在 `/api` 下提供仅 owner、自带请求体上限、随插件卸载自动清理的路由）。

| 方法与路径 | 请求体 | 说明 |
|---|---|---|
| `GET /inventory` | | 盘点。每个读数带 `quotaSource`（`live` / `stale` / `unavailable`）、`ageMs`、`quotaError` |
| `POST /refresh` | `{provider?, accountId?}` | 强制刷新。指定单个账号而没拿到实时读数时直接失败；批量时逐个上报 `refreshed` / `skipped` / `failures` |
| `POST /accounts/{pin,unpin,enable,disable,remove}` | `{accountId, provider?}` | 账号动作；置顶（「设为当前」）在同一家、同一个池里只有一个（没有池的供应商整家一组）。`remove` 能注销的原生账号另回 `revoke` |
| `POST /accounts/rename` | `{accountId, label?, multiplier?}` | 改名与倍数 |
| `POST /accounts/relogin` | `{accountId, method?}` | 等同于 `POST /login/start` |
| `POST /login/start` | `{provider, method?, accountId?, label?}` | 发起一次登录；不带 `accountId` 是新增账号。返回登录会话 |
| `POST /login/status` `submit` `cancel` | `{id}`，`submit` 另带 `{code}` 或 `{callbackUrl}` | 轮询、贴回代码或回调地址、取消 |
| `POST /credentials/set` | `{provider, value, accountId?}` | 填一把 API key（不回显）；被这家明确拒绝的新 key 会撤掉 |
| `POST /credentials/unset` | `{accountId}` | 从 DSH 凭据库删掉这把 key |
| `GET /assets/<文件>` | | 小人图片 |
| `POST /providers/auto-switch` | `{provider, enabled}` | 按供应商开关自动切换（契约扩展） |
| `POST /cooldown/clear` | `{accountId, provider?, model?}` | 清除冷却（契约扩展） |
| `GET /models` | | 模型目录。`source` 为 `catalog` / `local` / `fallback` |
| `POST /models/{enable,disable}` | `{provider, model}` | 启停。目前只是登记（`enforcement: "recorded-only"`） |
| `POST /models/policy` | `{limits?, allowlist?}` | 读写额度池与 allowlist（契约扩展） |
| `GET /describe` | | 版本、状态目录、各家能力、告警 |
| `POST /pools/current` | `{provider, pool}` | 一个池的当前账号（leader 接口） |
| `POST /pools/set-current` | `{provider, pool, accountId, by?}` | 设为当前，记一条切号记录；经这里缺省记作 `panel` |
| `POST /pools/sessions` | `{provider?, pool?, accountId?}` | 哪个会话最近在哪个账号上 |

失败一律是 `{ ok: false, error: { code, message, details? } }` 加对应状态码。

## 进程内服务

```js
ctx.inject(['forgeSubscription'], (c) => c.forgeSubscription.inventory())
```

方法：`describe` `inventory` `refresh` `accountAction` `setAutoSwitch` `models` `setModel` `setPolicy` `isModelEnabled`、登录与凭据（`loginStart` `loginStatus` `loginSubmit` `loginCancel` `credentialsSet` `credentialsUnset`），给模型桥用的选号接口 `acquire` `failBeforeOutput` `failAfterOutput` `commit` `release` `reportFailure` `cooldowns` `clearCooldown`，以及 leader 的切号接口 `currentAccount` `setCurrent` `sessionsByAccount`（见「ChatGPT 原生接入」）。全部是异步的。`acquire` 可以带 `pool`，但只能是自动换号的池；不带时碰不到不换号的池。`failBeforeOutput` `failAfterOutput` `commit` `release` 只认 `acquire` 给出去的绑定：插件自己的模型路由的绑定外面碰不到（不能替它记冷却、提交或放掉），给别的 id 回 `NOT_FOUND`；`release` 对已经放掉的绑定什么也不做。`reportFailure` 的 `provider` 写路由名（如 `forge-grok`、`forge-chatgpt-codex`）也行，按它所属的那一家记（以前写路由名记下的冷却对不上任何账号，现在会真的冷却那个号，这是有意的）；不换号的池里的号记不下。leader 接口里，有账号池的一家（chatgpt）必须给 `pool`：每个池各有自己的当前号。

Grok 与 ChatGPT 路由要的凭据读写口、登录账号表与响应头额度的入口只在插件进程内交给它们自己的适配器，不在这里，也不在任何 HTTP 路由里。

## 状态

`~/.dsh/state/forge-subscription/`（可用配置项 `stateDir` 改）：

| 文件 | 内容 |
|---|---|
| `accounts.json` | 账号登记：别名、置顶、停用、倍数、所在的池，被移除账号的记录，以及「设为当前」的切号记录（`switches`，最近 200 条） |
| `readings.json` | 额度读数与上次刷新失败的原因 |
| `settings.json` | 每供应商的自动切换、模型启停、额度池、allowlist |
| `selection.json` | 冷却表与会话游标 |
| `accounts/` | 面板加的账号各自的专用目录（官方工具的登录状态在里面，由官方工具自己管理）；Grok 与 ChatGPT 的登录账号没有目录 |
| `runtime-cwd/` | 官方 runtime 子进程的工作目录（空目录） |

四个 JSON 文件里没有任何密钥或 token：key、Claude 长期 token 与 Grok、ChatGPT 的凭据包只在 DSH 凭据库里，这里只记引用名。

## 不变的规则

1. 只走官方 runtime 与官方登录。不自建 OAuth，不自己刷新 token，不拿 token 直连订阅后端或用量接口，不伪造客户端标识，不从厂商的配置文件里读 token。面板登录调起的是官方工具自己的流程；经手的秘密只有 `claude setup-token` 打在终端上的长期 token（它只进 DSH 凭据库、只作为 `CLAUDE_CODE_OAUTH_TOKEN` 交给官方二进制），不进日志、不进状态文件、不发给浏览器。DSH 自己的 DeepSeek 账号只经它的 `deepseekAccount` 服务读，不碰它的 token。
   **例外是 Grok 与 ChatGPT**（用户批准，只对这两家）：由插件原生接入，自己做登录与刷新。Grok 按 Grok Build 的方式直连 xAI 的 `cli-chat-proxy`（见上文「Grok 原生接入」）；ChatGPT 用 Codex 客户端的 OAuth 常规登录、直连 ChatGPT 订阅后端，`originator` 与 User-Agent 写本插件自己的名字，`version` 头写 Codex CLI 正常发布过的版本号（主人定；见上文「ChatGPT 原生接入」）。它们的凭据包同样只进 DSH 凭据库，不进日志、不进状态文件、不进任何错误信息与 HTTP 响应；ChatGPT「OAuth 登录」贴回的回调地址（含授权码）只交给插件自己的驱动，同样用完即丢。它们从不读 `~/.grok`、`~/.codex` 或其它应用的凭据文件。
2. 查不到就显示查不到。失败不拿旧值顶替；过期的「已用尽」读数不算证据；旧读数标出来源和年龄。
3. 不重复投、不假装成功。换号只发生在本次请求尚未产出任何内容之前。
4. 状态全部落盘，只有一个状态目录；不写宿主会话日志，不读其它插件的私有文件。
5. 名字避开 DSH 自带的 experimental forge 家族。

## 目录

```
plugin.js              宿主入口（Cordis 函数插件）
core/                  纯逻辑：ids、inventory、models、freshness、selection、errors
providers/key/         四家 key 型
providers/runtime/     runtime 型在本阶段的形态：agy 的官方输出解析、Claude Agent SDK 读取、Kimi CLI 的本地接口、官方工具的登录驱动
providers/deepseek-account/  DSH 自己登录的 DeepSeek 账号：金额换算（充值 + 赠金，精确相加）、交给 DSH 的 client 参数
providers/grok/        Grok 原生接入：oauth（设备码登录、刷新）、tokens（每账号的令牌管理）、wire（请求、SSE、错误）、catalog（目录、额度、套餐）、adapter（DSH 适配器）、index（对外入口）
providers/responses/   从 Grok 分叉出的 Responses 核心（眼下只给 ChatGPT 用）：errors、sse、translate（翻译、用量、回放）、input（消息 → input）、turn（一次请求从发出到收尾）、http（有界读体）
providers/chatgpt/     ChatGPT 原生接入（常规登录）：codex-oauth（OAuth 贴回、设备码、换令牌、刷新、注销）、tokens（每账号的令牌管理）、wire（请求、zstd、错误表）、codex-version（请求里发的 Codex 版本号：配置、npm 上的最新正式版、底线）、catalog（目录）、quota（wham/usage 与响应头额度）、adapter（DSH 适配器，一个池一个实例）、index（对外入口）
store/                 状态文件
host/                  配置、服务、路由、登录会话、DSH 的 DeepSeek 账号那一行（dsh-account.js）
client/index.js        面板（订阅与余额、详情页、登录、浮动小人）
client/assets/         小人图片
docs/panel-contract.md 宿主与面板之间的接口约定
docs/reference/        原型规格、用户意图、登录流程实测、DSH 模型接缝、Grok 的线上契约与四方对照、ChatGPT 的线上契约
tools/panel-harness/   面板的渲染验证（jsdom，自带依赖）
poc/FINDINGS.md        官方 runtime 的实测记录
poc/codex-probe.mjs    Codex app-server 的只读探针（历史记录：插件已不经 app-server）
poc/claude-probe.mjs   Claude Agent SDK 的探针（info / usage 不消耗额度；turn / steer / session 各发一两条极短的消息）
poc/agy-acp-probe.mjs  agy acp 的探针（handshake 不消耗额度；prompt / steer 会发消息）
poc/grok-live.mjs      Grok 原生接入的真账号实测（面板里登录之后运行；发几个最小的请求，打码保存到 poc/out/）
tests/
```
