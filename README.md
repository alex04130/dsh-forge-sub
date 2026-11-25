# @forge/subscription

dsh-forge 的订阅模块。只管两件事：

- **订阅与余额**：供应商 → 账号 → 额度窗口 / 余额 / 冷却。
- **模型与供应商**：各家的模型目录、启用 / 停用、额度池与 allowlist。

它不碰会话、消息和 forge 的面板；forge 通过进程内服务 `ctx.forgeSubscription` 使用它。

目标宿主：DSH 0.2.3-alpha.2 及以上。宿主半部是纯 ESM JavaScript，运行时不依赖任何 DSH 包，没有构建步骤。

## 安装与运行

```sh
# 需要 PATH 上有 pnpm（dsh plugin 把参数原样转给 profile 目录里的 pnpm）
dsh plugin --profile web add ~/.dsh/forge-subscription   # 以链接方式装入，并自动加进 profile 的 bundle 列表
dsh web --no-open                                         # 打印带 token 的地址
```

左栏会多出「订阅与余额」「模型与供应商」两个入口。改了宿主半部要重启 `dsh web`；改 `client/index.js` 页面会自动重载。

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
| `agy` | runtime | `agy -p "/usage" --output-format json`（不消耗额度）。只读得到缺省账号目录；另加的目录如实显示读不到 | 缺省 `~/.gemini/antigravity-cli`，或另加的 `--app-data-dir <名字>`（只有 `agy acp` 认） |
| `opencode` | key | `GET https://opencode.ai/zen/go/v1/usage` | 凭据引用 `OPENCODE_API_KEY`、`OPENCODE_API_KEY_2` |
| `kimi` | key | `GET https://api.kimi.com/coding/v1/usages` | 凭据引用 `KIMI_CODING_API_KEY` |
| `grok` | key | 查不了（没有可用 key 直接查询的接口），如实显示 | 凭据引用 `XAI_API_KEY`、`GROK_BUILD_ACCESS_TOKEN` |
| `deepseek` | key | `GET https://api.deepseek.com/user/balance` | 凭据引用 `DEEPSEEK_API_KEY` |

key 型的密钥只通过 DSH 凭据库按引用名解析，本插件不保存密钥；状态文件里只有引用名。

Claude 这一家需要 `@anthropic-ai/claude-agent-sdk`（可选依赖，≥ 0.3.332）。它是按需加载的：Node 从本插件目录向上找得到就用，找不到时 Claude 一栏如实显示「没有安装」。在本目录执行 `npm install` 即可装上；SDK 自带对应版本的 Claude Code 二进制，登录状态与终端里的 `claude` 共用。

## HTTP 路由（面板用，仅 owner）

实际地址在 `/api/subscription/` 下（DSH 只在 `/api` 下提供仅 owner、自带请求体上限、随插件卸载自动清理的路由）。

| 方法与路径 | 请求体 | 说明 |
|---|---|---|
| `GET /inventory` | | 盘点。每个读数带 `quotaSource`（`live` / `stale` / `unavailable`）、`ageMs`、`quotaError` |
| `POST /refresh` | `{provider?, accountId?}` | 强制刷新。指定单个账号而没拿到实时读数时直接失败；批量时逐个上报 `refreshed` / `skipped` / `failures` |
| `POST /accounts/{pin,unpin,enable,disable,remove}` | `{accountId, provider?}` | 账号动作；每家只有一个置顶 |
| `POST /accounts/rename` | `{accountId, label?, multiplier?}` | 改名与倍数 |
| `POST /accounts/relogin` | `{accountId}` 或 `{provider, slot, label?}` | 返回应执行的官方登录命令；不带 `accountId` 时新增一个 runtime 账号槽 |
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

方法：`describe` `inventory` `refresh` `accountAction` `setAutoSwitch` `models` `setModel` `setPolicy` `isModelEnabled`，以及给模型桥用的选号接口 `acquire` `failBeforeOutput` `failAfterOutput` `commit` `release` `reportFailure` `cooldowns` `clearCooldown`。全部是异步的。

## 状态

`~/.dsh/state/forge-subscription/`（可用配置项 `stateDir` 改）：

| 文件 | 内容 |
|---|---|
| `accounts.json` | 账号登记：别名、置顶、停用、倍数，以及被移除账号的记录 |
| `readings.json` | 额度读数与上次刷新失败的原因 |
| `settings.json` | 每供应商的自动切换、模型启停、额度池、allowlist |
| `selection.json` | 冷却表与会话游标 |

## 不变的规则

1. 只走官方 runtime 与官方登录。不自建 OAuth，不自己刷新 token，不拿 token 直连订阅后端或用量接口，不伪造客户端标识，不从厂商的配置文件里读 token。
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
host/                  配置、服务、路由
client/index.js        两个面板
poc/FINDINGS.md        官方 runtime 的实测记录
poc/codex-probe.mjs    Codex app-server 的只读探针
poc/claude-probe.mjs   Claude Agent SDK 的探针（info / usage 不消耗额度；turn / steer / session 各发一两条极短的消息）
poc/agy-acp-probe.mjs  agy acp 的探针（handshake 不消耗额度；prompt / steer 会发消息）
tests/
```
