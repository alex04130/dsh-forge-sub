# @forge/subscription

dsh-forge 的订阅模块。只管这几件事：

- **订阅与余额**：供应商 → 账号 → 额度窗口 / 余额 / 冷却，以及在面板里登录和管理账号。
- **模型与供应商**：各家的模型目录、启用 / 停用、额度池与 allowlist（宿主接口在；页面等模型桥做完再做）。
- **Grok 订阅的模型路由**：经面板登录的 Grok 账号，在 DSH 里是一条模型路由 `forge-grok`（「Grok（订阅）」），见下文「Grok 原生接入」。

面板长什么样、为什么这样做，依据在 `docs/reference/`：`prototype-spec.md`（用户给的原型的逐元素规格）、`user-intent.md`（用户自己的话）、`login-flows.md`（各家官方登录流程的实测）。宿主与面板之间的接口约定在 `docs/panel-contract.md`。

它不碰会话、消息和 forge 的面板；forge 通过进程内服务 `ctx.forgeSubscription` 使用它。Grok 路由只经 DSH 的模型服务接进来，自己不读写会话。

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
npm test        # node --expose-gc --test tests/*.test.mjs，不联网、不需要任何账号（Grok 的测试用假的 fetch 与本机的假服务）
```

## 供应商

| id | 类型 | 额度从哪里读 | 账号从哪里来 |
|---|---|---|---|
| `claude` | runtime | 官方 Agent SDK 的结构化用量（不发消息、不发起对话回合、不消耗额度） | 缺省登录目录 `~/.claude`，或另加的 `CLAUDE_CONFIG_DIR` |
| `chatgpt` | runtime | `codex app-server` 的只读接口 `account/rateLimits/read`（不发起对话回合） | 缺省登录目录 `~/.codex`，或另加的 `CODEX_HOME` |
| `agy` | runtime | `agy -p "/usage" --output-format json`（不消耗额度） | 缺省是当前用户的家目录，或另加的每账号一个 `HOME`（agy 的 `--app-data-dir` 只有 `agy acp` 认，换 `HOME` 才能让额度也读得到） |
| `opencode` | key | `GET https://opencode.ai/zen/go/v1/usage` | 凭据引用 `OPENCODE_API_KEY`、`OPENCODE_API_KEY_2` |
| `kimi` | key + 官方登录 | key：`GET https://api.kimi.com/coding/v1/usages`；登录账号：官方 CLI 的本地接口 | 凭据引用 `KIMI_CODING_API_KEY`；或经 `kimi login` 登录的 `KIMI_CODE_HOME` |
| `grok` | key + 原生登录 | key：查不了，如实显示；登录账号：插件自己读 `GET https://cli-chat-proxy.grok.com/v1/billing?format=credits` | 凭据引用 `XAI_API_KEY`、`GROK_BUILD_ACCESS_TOKEN`；或在面板里登录（插件原生的设备码登录，凭据进 DSH 凭据库） |
| `deepseek` | key + DSH 账号 | key：`GET https://api.deepseek.com/user/balance`；DSH 账号：DSH 自己的 `deepseekAccount.getBalance` | 凭据引用 `DEEPSEEK_API_KEY`；DSH 自己登录着 DeepSeek 账号时另有一行 |

key 型的密钥只通过 DSH 凭据库按引用名解析，本插件不保存密钥；状态文件里只有引用名。在面板里填的 key 也是写进 DSH 凭据库。Grok 登录账号的凭据（访问令牌、刷新令牌、到期时间、身份）也只在 DSH 凭据库里，账号登记里只有引用名。

**DSH 自己登录的 DeepSeek 账号（只读）。** DSH 登录着 DeepSeek 账号（不是 API key）时，DeepSeek 一栏最前面多一行「DeepSeek 账号」：下面是平台打码后的邮箱或手机号，余额每个币种是充值 + 赠金（详情里分开，负数照实）；DSH 没登录或没有账号服务（headless）时没有这一行。插件只经 `ctx.get('deepseekAccount')` 调 `getState`、`getProfile`、`getBalance`，听 `credentials/record-updated`（`deepseek-account-platform/default`）与 `deepseek-account/signed-out` 知道登录变了；不发起、不退出这个登录，不碰 token，自己不连 DeepSeek。这一行只能刷新，不进账号登记表（选号不会选它），读数只在内存里、5 分钟有效；余额和 API key 的照常相加、照常计数。

## 登录

面板里的登录按钮（每种方式一个：「OAuth 登录」「设备码登录」「长期 token」「添加 API key」，按契约里方式的 `kind`）与「重新登录」调起的是各家官方工具自己的登录流程；本插件只在官方工具和面板之间转手几样东西：官方工具给出的链接与设备码、用户贴回的代码，以及用户贴回的回调地址（见下）。Grok 是例外：登录由插件自己完成（见下文「Grok 原生接入」）。

| 供应商 | 方式 | 调起的官方流程 | 面板里 |
|---|---|---|---|
| chatgpt | 设备码 | `codex app-server` 的 `account/login/start`（`chatgptDeviceCode`） | 链接 + 设备码，等它通知完成 |
| chatgpt | 浏览器 | 同上（`chatgpt`） | 授权链接；回调落在运行 DSH 的机器的 `127.0.0.1:1455` 上。浏览器不在同一台机器时，把它最后停在的地址贴回面板，宿主转交过去（见下） |
| claude | 登录 | `claude auth login` | 链接；授权页给一段代码，贴回面板 |
| claude | 长期 token | `claude setup-token`（经宿主的伪终端） | 同上；token 存进 DSH 凭据库。这种 token 只有推理权限，**额度读不到** |
| agy | 登录 | `agy acp --login` | Google 链接；贴回授权码 |
| kimi | OAuth（实验性） | `kimi login`（官方 Kimi Code CLI 的设备码登录） | 链接 + 码，等它自己轮询完成。Kimi 正规的接入方式是 API key，这种登录排在 API key 之后 |
| grok | 登录 | 插件原生的设备码登录：`https://auth.x.ai/oauth2/device/code`，用 Grok Build 的公开客户端与它申请的十个 scope | 链接 + 码，插件自己轮询；成功后凭据包写进 DSH 凭据库 |
| opencode / kimi / grok / deepseek | API key | — | 填 key，写进 DSH 凭据库，随即读一次确认 |

- 各家的登录方式只在它的官方 CLI 装了的时候才提供（`claude`、`codex`、`agy`、`kimi`；在 `PATH`、`~/.local/bin` 里找，也可以用配置项 `commands` 指到别处）。kimi 没装 CLI 时只有 API key。Grok 的登录不需要任何 CLI，凭据库能写就提供。
- kimi 与 grok 可以同时有两种账号：API key 账号，和登录的账号。kimi 的登录账号经官方 CLI 自带的本地接口读套餐与额度（`kimi web --json` 的 `/oauth/usage`），API key 账号走公开的用量接口；grok 的登录账号由插件自己读 `billing` 与 `user` 接口，API key 账号没有可查的接口。
- 新增的账号各有一个专用目录，在状态目录的 `accounts/<供应商>/<随机名>/` 下：Claude 用作 `CLAUDE_CONFIG_DIR`，ChatGPT 用作 `CODEX_HOME`，Antigravity 用作 `HOME`，Kimi 用作 `KIMI_CODE_HOME`。里面的登录状态由官方工具自己读写，本插件从不打开。登录没成，目录会被删掉；移除面板加的账号时也一并删掉。
- Grok 的登录账号没有目录：账号只有一个生成的 id，登录得到的凭据包写进 DSH 凭据库的 `FORGE_SUBSCRIPTION_GROK_<id>`，账号登记里只记这个引用名。重新登录覆盖同一条；移除账号时删掉它；登录没成（或 xAI 随即不认）不留下账号，也不留下凭据。
- 官方工具说登录成功之后，插件还会向它再读一次这个账号；它仍然说没登录，这次登录就算失败。
- 成功路径（贴回代码之后）在这台机器上还没有用真账号走过一遍：发起、拿到链接或设备码、取消、超时都实测过，贴回代码之后的判断依据的是官方工具的源码与输出文字（见 `docs/reference/login-flows.md`）。

**回调转交（ChatGPT「浏览器」）。** 这种登录最后，OpenAI 把浏览器带到 `redirect_uri` 写的本机回环地址（`http://127.0.0.1:1455/auth/callback`），官方 `codex app-server` 在那里等；浏览器在别的机器上时这一跳落空。把浏览器停在的完整地址贴回面板，宿主只在它是 http、回环主机、端口和路径都与这次的 `redirect_uri` 相同时，把那一个 GET 原样交给本机那个端口（带超时、丢弃正文；只跟同一端口上的跳转——codex 换好 token 后 302 到自己的 `/success`，那一页才发出完成通知）。成败只看官方进程的完成通知和随后重新读到的账号；授权码由官方进程自己换 token。贴回的地址含授权码：不记日志、不存、不回显。端口转发着时不用贴。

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
| `grokBaseUrl` | `https://cli-chat-proxy.grok.com/v1` | 只认 https 的 `grok.com` / `*.grok.com` / `x.ai` / `*.x.ai`（测试时可用 `http://127.0.0.1` 或 `http://localhost`） |

**426 是什么意思。** 代理认为客户端版本过旧：它会回 HTTP 426，正文里通常写着要求的版本（「Please update to version …」）。插件不重试、不换号，把这句话原样交出，失败码是 `CLIENT_UPGRADE_REQUIRED`。这时把 `grokClientVersion` 改成它要求的版本（必须是真实发布过的版本号，比如 `npm view @xai-official/grok version` 给出的），重启 `dsh web`。

**真账号实测。** `poc/grok-live.mjs` 在面板里登录一个 Grok 账号之后运行，按对照文档的实测清单发最少的几个请求（目录、额度、套餐、一次最小的推理、一次带工具的推理，可选一次回放），打码后保存到 `poc/out/`。它不刷新令牌，access token 快到期时会先让你在面板里点一下「刷新」。

## HTTP 路由（面板用，仅 owner）

实际地址在 `/api/subscription/` 下（DSH 只在 `/api` 下提供仅 owner、自带请求体上限、随插件卸载自动清理的路由）。

| 方法与路径 | 请求体 | 说明 |
|---|---|---|
| `GET /inventory` | | 盘点。每个读数带 `quotaSource`（`live` / `stale` / `unavailable`）、`ageMs`、`quotaError` |
| `POST /refresh` | `{provider?, accountId?}` | 强制刷新。指定单个账号而没拿到实时读数时直接失败；批量时逐个上报 `refreshed` / `skipped` / `failures` |
| `POST /accounts/{pin,unpin,enable,disable,remove}` | `{accountId, provider?}` | 账号动作；每家只有一个置顶 |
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

失败一律是 `{ ok: false, error: { code, message, details? } }` 加对应状态码。

## 进程内服务

```js
ctx.inject(['forgeSubscription'], (c) => c.forgeSubscription.inventory())
```

方法：`describe` `inventory` `refresh` `accountAction` `setAutoSwitch` `models` `setModel` `setPolicy` `isModelEnabled`、登录与凭据（`loginStart` `loginStatus` `loginSubmit` `loginCancel` `credentialsSet` `credentialsUnset`），以及给模型桥用的选号接口 `acquire` `failBeforeOutput` `failAfterOutput` `commit` `release` `reportFailure` `cooldowns` `clearCooldown`。全部是异步的。

Grok 路由要的凭据读写口与登录账号表只在插件进程内交给它自己的适配器，不在这里，也不在任何 HTTP 路由里。

## 状态

`~/.dsh/state/forge-subscription/`（可用配置项 `stateDir` 改）：

| 文件 | 内容 |
|---|---|
| `accounts.json` | 账号登记：别名、置顶、停用、倍数，以及被移除账号的记录 |
| `readings.json` | 额度读数与上次刷新失败的原因 |
| `settings.json` | 每供应商的自动切换、模型启停、额度池、allowlist |
| `selection.json` | 冷却表与会话游标 |
| `accounts/` | 面板加的账号各自的专用目录（官方工具的登录状态在里面，由官方工具自己管理）；Grok 的登录账号没有目录 |
| `runtime-cwd/` | 官方 runtime 子进程的工作目录（空目录） |

四个 JSON 文件里没有任何密钥或 token：key、Claude 长期 token 与 Grok 的凭据包只在 DSH 凭据库里，这里只记引用名。

## 不变的规则

1. 只走官方 runtime 与官方登录。不自建 OAuth，不自己刷新 token，不拿 token 直连订阅后端或用量接口，不伪造客户端标识，不从厂商的配置文件里读 token。面板登录调起的是官方工具自己的流程；经手的秘密只有 `claude setup-token` 打在终端上的长期 token（它只进 DSH 凭据库、只作为 `CLAUDE_CODE_OAUTH_TOKEN` 交给官方二进制），和用户贴回的回调地址（只原样交给官方进程在本机回环上的那个端口）；两样都不进日志、不进状态文件、不发给浏览器。DSH 自己的 DeepSeek 账号只经它的 `deepseekAccount` 服务读，不碰它的 token。
   **唯一的例外是 Grok**（用户批准，只对 Grok）：由插件原生接入，自己做设备码登录与刷新，按 Grok Build 的方式直连 xAI 的 `cli-chat-proxy`（见上文「Grok 原生接入」）。它的凭据包同样只进 DSH 凭据库，不进日志、不进状态文件、不进任何错误信息与 HTTP 响应；它从不读 `~/.grok` 或其它应用的凭据文件。
2. 查不到就显示查不到。失败不拿旧值顶替；过期的「已用尽」读数不算证据；旧读数标出来源和年龄。
3. 不重复投、不假装成功。换号只发生在本次请求尚未产出任何内容之前。
4. 状态全部落盘，只有一个状态目录；不写宿主会话日志，不读其它插件的私有文件。
5. 名字避开 DSH 自带的 experimental forge 家族。

## 目录

```
plugin.js              宿主入口（Cordis 函数插件）
core/                  纯逻辑：ids、inventory、models、freshness、selection、errors
providers/key/         四家 key 型
providers/runtime/     runtime 型在本阶段的形态：agy 的官方输出解析、codex app-server 客户端、Claude Agent SDK 读取、Kimi CLI 的本地接口
providers/deepseek-account/  DSH 自己登录的 DeepSeek 账号：金额换算（充值 + 赠金，精确相加）、交给 DSH 的 client 参数
providers/grok/        Grok 原生接入：oauth（设备码登录、刷新）、tokens（每账号的令牌管理）、wire（请求、SSE、错误）、catalog（目录、额度、套餐）、adapter（DSH 适配器）、index（对外入口）
store/                 状态文件
host/                  配置、服务、路由、登录会话、DSH 的 DeepSeek 账号那一行（dsh-account.js）
client/index.js        面板（订阅与余额、详情页、登录、浮动小人）
client/assets/         小人图片
docs/panel-contract.md 宿主与面板之间的接口约定
docs/reference/        原型规格、用户意图、登录流程实测、DSH 模型接缝、Grok 的线上契约与四方对照
tools/panel-harness/   面板的渲染验证（jsdom，自带依赖）
poc/FINDINGS.md        官方 runtime 的实测记录
poc/codex-probe.mjs    Codex app-server 的只读探针
poc/claude-probe.mjs   Claude Agent SDK 的探针（info / usage 不消耗额度；turn / steer / session 各发一两条极短的消息）
poc/agy-acp-probe.mjs  agy acp 的探针（handshake 不消耗额度；prompt / steer 会发消息）
poc/grok-live.mjs      Grok 原生接入的真账号实测（面板里登录之后运行；发几个最小的请求，打码保存到 poc/out/）
tests/
```
