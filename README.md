# @forge/subscription

dsh-forge 的订阅模块。只管两件事：

- **订阅与余额**：供应商 → 账号 → 额度窗口 / 余额 / 冷却，以及在面板里登录和管理账号。
- **模型与供应商**：各家的模型目录、启用 / 停用、额度池与 allowlist（宿主接口在；页面等模型桥做完再做）。

面板长什么样、为什么这样做，依据在 `docs/reference/`：`prototype-spec.md`（用户给的原型的逐元素规格）、`user-intent.md`（用户自己的话）、`login-flows.md`（各家官方登录流程的实测）。宿主与面板之间的接口约定在 `docs/panel-contract.md`。

它不碰会话、消息和 forge 的面板；forge 通过进程内服务 `ctx.forgeSubscription` 使用它。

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
npm test        # node --test tests/*.test.mjs，不联网、不需要任何账号
```

## 供应商

| id | 类型 | 额度从哪里读 | 账号从哪里来 |
|---|---|---|---|
| `claude` | runtime | 官方 Agent SDK 的结构化用量（不发消息、不发起对话回合、不消耗额度） | 缺省登录目录 `~/.claude`，或另加的 `CLAUDE_CONFIG_DIR` |
| `chatgpt` | runtime | `codex app-server` 的只读接口 `account/rateLimits/read`（不发起对话回合） | 缺省登录目录 `~/.codex`，或另加的 `CODEX_HOME` |
| `agy` | runtime | `agy -p "/usage" --output-format json`（不消耗额度） | 缺省是当前用户的家目录，或另加的每账号一个 `HOME`（agy 的 `--app-data-dir` 只有 `agy acp` 认，换 `HOME` 才能让额度也读得到） |
| `opencode` | key | `GET https://opencode.ai/zen/go/v1/usage` | 凭据引用 `OPENCODE_API_KEY`、`OPENCODE_API_KEY_2` |
| `kimi` | key + 官方登录 | key：`GET https://api.kimi.com/coding/v1/usages`；登录账号：官方 CLI 的本地接口 | 凭据引用 `KIMI_CODING_API_KEY`；或经 `kimi login` 登录的 `KIMI_CODE_HOME` |
| `grok` | key + 官方登录 | key：查不了，如实显示；登录账号：官方 CLI 的 ACP 接口 | 凭据引用 `XAI_API_KEY`、`GROK_BUILD_ACCESS_TOKEN`；或经 `grok login` 登录的 `GROK_HOME` |
| `deepseek` | key | `GET https://api.deepseek.com/user/balance` | 凭据引用 `DEEPSEEK_API_KEY` |

key 型的密钥只通过 DSH 凭据库按引用名解析，本插件不保存密钥；状态文件里只有引用名。在面板里填的 key 也是写进 DSH 凭据库。

## 登录

面板里的「新登录」「重新登录」调起的是各家官方工具自己的登录流程；本插件只在官方工具和面板之间转手三样东西：官方工具给出的链接与设备码，以及用户贴回的代码。

| 供应商 | 方式 | 调起的官方流程 | 面板里 |
|---|---|---|---|
| chatgpt | 设备码 | `codex app-server` 的 `account/login/start`（`chatgptDeviceCode`） | 链接 + 设备码，等它通知完成 |
| chatgpt | 浏览器 | 同上（`chatgpt`） | 授权链接；回调落在运行 DSH 的机器的 `127.0.0.1:1455` 上，浏览器不在同一台机器时走不通 |
| claude | 登录 | `claude auth login` | 链接；授权页给一段代码，贴回面板 |
| claude | 长期 token | `claude setup-token`（经宿主的伪终端） | 同上；token 存进 DSH 凭据库。这种 token 只有推理权限，**额度读不到** |
| agy | 登录 | `agy acp --login` | Google 链接；贴回授权码 |
| kimi | OAuth（实验性） | `kimi login`（官方 Kimi Code CLI 的设备码登录） | 链接 + 码，等它自己轮询完成。Kimi 正规的接入方式是 API key，这种登录排在 API key 之后 |
| grok | 登录 | `grok login --device-auth`（xAI 官方 Grok Build CLI） | 链接 + 码，等它自己轮询完成 |
| opencode / kimi / grok / deepseek | API key | — | 填 key，写进 DSH 凭据库，随即读一次确认 |

- 各家的登录方式只在它的官方 CLI 装了的时候才提供（`claude`、`codex`、`agy`、`kimi`、`grok`；在 `PATH`、`~/.local/bin`、`~/.grok/bin` 里找，也可以用配置项 `commands` 指到别处）。kimi 和 grok 没装 CLI 时只有 API key。
- kimi 与 grok 可以同时有两种账号：API key 账号，和经官方 CLI 登录的账号。后者的套餐与额度经 CLI 自带的本地接口读（`kimi web --json` 的 `/oauth/usage`；`grok agent stdio` 的 `_x.ai/billing`），前者 kimi 走公开的用量接口，grok 没有可查的接口。grok 的那几个 ACP 方法是它内部用的，随版本可能变。
- 新增的账号各有一个专用目录，在状态目录的 `accounts/<供应商>/<随机名>/` 下：Claude 用作 `CLAUDE_CONFIG_DIR`，ChatGPT 用作 `CODEX_HOME`，Antigravity 用作 `HOME`，Kimi 用作 `KIMI_CODE_HOME`，Grok 用作 `GROK_HOME`。里面的登录状态由官方工具自己读写，本插件从不打开。登录没成，目录会被删掉；移除面板加的账号时也一并删掉。
- 官方工具说登录成功之后，插件还会向它再读一次这个账号；它仍然说没登录，这次登录就算失败。
- 成功路径（贴回代码之后）在这台机器上还没有用真账号走过一遍：发起、拿到链接或设备码、取消、超时都实测过，贴回代码之后的判断依据的是官方工具的源码与输出文字（见 `docs/reference/login-flows.md`）。

Claude 这一家需要 `@anthropic-ai/claude-agent-sdk`（可选依赖，≥ 0.3.332）。它是按需加载的：Node 从本插件目录向上找得到就用，找不到时 Claude 一栏如实显示「没有安装」。在本目录执行 `npm install` 即可装上；SDK 自带对应版本的 Claude Code 二进制，登录状态与终端里的 `claude` 共用。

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
| `POST /login/status` `submit` `cancel` | `{id}`，`submit` 另带 `{code}` | 轮询、贴回代码、取消 |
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

## 状态

`~/.dsh/state/forge-subscription/`（可用配置项 `stateDir` 改）：

| 文件 | 内容 |
|---|---|
| `accounts.json` | 账号登记：别名、置顶、停用、倍数，以及被移除账号的记录 |
| `readings.json` | 额度读数与上次刷新失败的原因 |
| `settings.json` | 每供应商的自动切换、模型启停、额度池、allowlist |
| `selection.json` | 冷却表与会话游标 |
| `accounts/` | 面板加的账号各自的专用目录（官方工具的登录状态在里面，由官方工具自己管理） |
| `runtime-cwd/` | 官方 runtime 子进程的工作目录（空目录） |

四个 JSON 文件里没有任何密钥或 token：key 与 Claude 长期 token 只在 DSH 凭据库里，这里只记引用名。

## 不变的规则

1. 只走官方 runtime 与官方登录。不自建 OAuth，不自己刷新 token，不拿 token 直连订阅后端或用量接口，不伪造客户端标识，不从厂商的配置文件里读 token。面板登录调起的是官方工具自己的流程；唯一经手的秘密是 `claude setup-token` 打在终端上的长期 token，它只进 DSH 凭据库、只作为 `CLAUDE_CODE_OAUTH_TOKEN` 交给官方二进制，不进日志、不进状态文件、不发给浏览器。
2. 查不到就显示查不到。失败不拿旧值顶替；过期的「已用尽」读数不算证据；旧读数标出来源和年龄。
3. 不重复投、不假装成功。换号只发生在本次请求尚未产出任何内容之前。
4. 状态全部落盘，只有一个状态目录；不写宿主会话日志，不读其它插件的私有文件。
5. 名字避开 DSH 自带的 experimental forge 家族。

## 目录

```
plugin.js              宿主入口（Cordis 函数插件）
core/                  纯逻辑：ids、inventory、models、freshness、selection、errors
providers/key/         四家 key 型
providers/runtime/     三家 runtime 型在本阶段的形态：agy 的官方输出解析、codex app-server 客户端、Claude Agent SDK 读取
store/                 状态文件
host/                  配置、服务、路由、登录会话
client/index.js        面板（订阅与余额、详情页、登录、浮动小人）
client/assets/         小人图片
docs/panel-contract.md 宿主与面板之间的接口约定
docs/reference/        原型规格、用户意图、登录流程实测、DSH 模型接缝
tools/panel-harness/   面板的渲染验证（jsdom，自带依赖）
poc/FINDINGS.md        官方 runtime 的实测记录
poc/codex-probe.mjs    Codex app-server 的只读探针
poc/claude-probe.mjs   Claude Agent SDK 的探针（info / usage 不消耗额度；turn / steer / session 各发一两条极短的消息）
poc/agy-acp-probe.mjs  agy acp 的探针（handshake 不消耗额度；prompt / steer 会发消息）
tests/
```
