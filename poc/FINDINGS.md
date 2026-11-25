# 官方 runtime 实测记录

记录在这台 devbox 上对官方工具的实测结果。只写亲眼看到的输出；没测的写「未测」。

环境（2026-11-25）：Linux x64，node v24.22.3，DSH 0.2.3-alpha.2，`agy` 1.5.16（当天自动升到 1.5.17，ACP 部分是在 1.5.17 上测的），Claude Code 2.1.332，`codex` 0.172.0，`@anthropic-ai/claude-agent-sdk` 0.3.332。

## AGY（Antigravity CLI）

### 额度：`agy -p "/usage" --output-format json`

- `/quota` 是同一个命令的别名（返回里 `command.name` 都是 `usage`）。
- 不消耗额度：`num_turns` 为 0，`usage` 里各类 token 全为 0。约 2 秒返回。
- 结构化数据在 `command.data.groups[]`：每组有 `name`、`description`、`buckets[]`；每个桶有 `id`、`name`、`window`（`weekly` 或 `5h`）、`remaining_fraction`（0–1）、`reset_time`（ISO）。
- 额度按**模型组**分池。实测有两组：`Gemini Models` 与 `Claude and GPT models`，各有周额度和 5 小时额度。
- 组的 `description` 以 `Models within this group: A, B, C` 列出组内模型的显示名，可用来推导「哪个模型吃哪个池」。
- 没用过的窗口 `reset_time` 是 `1970-01-01T00:00:00Z`，表示没有重置时刻，必须当空值处理。
- `response` 字段另有一份制表符分隔的文本版，内容相同。
- 样例见 `tests/fixtures/agy-usage.json`。

### 模型目录：`agy models`

- 第一行是提示语 `Fetching available models...`，其后每行是 `模型 id<TAB>显示名`。实测 27 个。
- 显示名形如 `Gemini 4 Neon (High)`，括号里是推理档位；去掉括号部分即可与额度组里的模型名对上。27 个全部能归入两个组之一。
- 样例见 `tests/fixtures/agy-models.tsv`。

### 账号隔离与登录

- 登录状态保存在应用数据目录里，缺省是 `~/.gemini/antigravity-cli`。
- `--app-data-dir <名字>`（相对于 `~/.gemini`）切换应用数据目录，但**只有 `agy acp` 认这个参数**。顶层命令不认：`agy --app-data-dir x -p "/usage"` 报 `flags provided but not defined`；`agy models` 也没有这个参数；`--settings` 里也没有对应的键（`unknown setting`）。（本文件早先写过「顶层命令也接受」，那是错的。）
- 给子进程换一个 `HOME` 可以让顶层命令读另一个目录：`HOME=<空目录> agy -p "/usage"` 输出 `Authentication required` 和 agy 自己的登录链接，说明缺省账号的登录没有串过去。
- `agy acp --login`：用 Google 账号交互登录后退出。
- `agy` 没有独立的 `usage` 子命令；子命令有 `acp`、`models`、`agent(s)`、`mcp`、`plugin(s)`、`remote-control`、`update` 等。
- 未测：实际登录第二个账号。
- **结论**：按 `--app-data-dir` 隔离的账号，能登录、能跑 ACP 会话，但额度读不到（见下）；要让每个账号的额度都读得到，只能每个账号一个 `HOME`。插件目前对非缺省目录的额度如实报「读不到」。

### ACP（`poc/agy-acp-probe.mjs`）

stdio 上的 JSON-RPC 2.0，逐行一条。

- `initialize`（`protocolVersion: 1`）→ `agentInfo`（`Antigravity ACP Server`）、`agentCapabilities`（`loadSession`、`sessionCapabilities: { resume, close, load, list, additionalDirectories }`、`promptCapabilities: { image, embeddedContext }`）、`authMethods`（`oauth-personal`、`oauth-business`、`gemini-api-key`、…）。不消耗额度。
- `session/new`（`{ cwd, mcpServers: [] }`）→ `sessionId`、`models.availableModels`（27 个，与 `agy models` 一致）、`modes`（`default` / `accept-edits` / `plan`）、`configOptions`（`model`、`thought_level`、`mode`）。不消耗额度。
- `session/new` 的 `_meta.antigravity.tier` 给出套餐：`{ name: "Google AI Pro", id: "g1-pro-tier" }`。
- 随后到达的通知：`available_commands_update`（`goal`、`compact`、`plan` 等 13 个，**没有 `usage`**）、`usage_update`（`{ used, size }`，是上下文占用，不是套餐额度）。
- 在会话里发 `/usage`：它**不是命令**，被当作普通消息交给模型（约 9500 输入 token），模型回答自己查不了。所以 ACP 给不出套餐额度。
- `session/set_model`（`{ sessionId, modelId }`）可用。`session/prompt` 的返回带 `stopReason` 与 `usage`（`inputTokens`、`outputTokens`、`cachedReadTokens`、`thoughtTokens`）。
- 回合进行中再发一条 `session/prompt`（不带工具的回合）：
  - 第一条请求**立刻**以 `stopReason: "end_turn"` 返回（不带 `usage`），但它的输出继续流完（60 个数字全部输出）；
  - 第二条排在其后作为下一回合执行，它的返回带 `usage`。
  - 也就是说：这是排队，不是打断；而且不能把「第一条请求返回了」当成「第一回合结束了」。
- 未测：带工具的回合里第二条消息是否会在工具边界并入；`session/cancel`；`session/load` / `resume`；权限请求（探针对服务端请求一律拒绝，这几次没有收到）。

### 其它观察

- 顶层有 `--input-format stream-json`（从 stdin 逐行读消息、每行跑一轮，需配合 `--output-format stream-json`），可能是 ACP 之外的另一种长驻方式。未测。
- `agy acp` 有 `--process-per-session`。未测。
- `agy acp` 还列出 `--override_user_agent_name` 与 `--dangerously-skip-permissions`：按本仓库的规则不使用。

## Claude（Agent SDK）

探针：`poc/claude-probe.mjs`。用的是 SDK 自带的 Claude Code 二进制（2.1.332）；登录是终端里 `claude` 做的，SDK 的二进制直接用得上同一份登录。子进程环境里去掉了所有继承来的 `CLAUDE*` / `ANTHROPIC*` 变量，并按官方文档用 `CLAUDE_AGENT_SDK_CLIENT_APP` 如实标识自己。

### 不发消息就能拿到的（不消耗额度）

以长驻输入方式起一个会话、一条消息都不发：

- `initializationResult()` → `account`（`email`、`organization`、`subscriptionType`（实测 `Claude Team`）、`apiProvider`）与 `models`。`accountInfo()`、`supportedModels()` 返回相同内容。
- `models` 实测 14 行：`default`、`opus`、`fable`、`sonnet`、`haiku` 五个别名，加 9 个带版本的 id；每行有 `value`、`resolvedModel`、`displayName`、`description`、可用的 effort 档位等。
- 命令表里有 `usage`、`usage-credits`、`extra-usage`。

### 套餐额度：两条结构化通道，都不消耗额度

| | 怎么取 | 实测 |
|---|---|---|
| A | `query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })`（类型声明里公开，名字写明是实验性的；`skipBehaviors` 跳过对本机会话记录的扫描，注释说明它是给「只要套餐额度」的调用方用的） | 20–160 ms |
| B | 把 `/usage` 当作一条用户消息发入。回来一条 `model: "<synthetic>"` 的 assistant 消息，文本是人读的用量说明，同时带结构化的 `usage_report` 字段 | `num_turns: 0`、token 全 0、`total_cost_usd: 0`、约 220 ms |

- 两者的 `rate_limits.limits[]` 相同，每行：`kind`（实测 `session`、`weekly_all`、`weekly_scoped`）、`group`、`percent`（0–100）、`resets_at`（ISO）、`scope.model.display_name`（实测 `Fable`）、`severity`、`is_active`。
- A 另有按窗口命名的旧式字段（`five_hour`、`seven_day`、`seven_day_opus`、`seven_day_sonnet`、`model_scoped[]`，`utilization` 同样是 0–100）、`subscription_type`（实测 `team`）、`rate_limits_available`、`extra_usage`。
- 两条通道读到的数随用量同步变化（连续几次读数从 2% 走到 6%），不是启动时的旧缓存。
- B 的文本里重置时刻不带年份、带括号时区（`resets Nov 25, 7:49pm (UTC)`），不适合解析；本仓库只用结构化字段，没有结构化字段就报读不到。
- 插件的取法：先 A，A 不存在或失败时用 B（`providers/runtime/claude-sdk.js`）。

### 账号隔离

- `CLAUDE_CONFIG_DIR` 指向一个空目录时：`account` 只有 `tokenSource: "none"`，没有邮箱，模型只剩 5 个别名——缺省目录的登录没有串过去（Linux 实测；macOS 的钥匙串未测）。
- 即使 `persistSession: false`，二进制仍会在该目录下建 `.claude.json`、`sessions/`、`plugins/`、`backups/`。
- 未测：在非缺省目录里实际登录第二个账号。

### 会话里的额度事件（一条极短的 haiku 消息）

- 普通回合也会发 `rate_limit_event`，不是只在撞限流时；它在第一条 assistant 消息之前到达。同一会话的后续请求（工具循环里的 4 次、第二个回合）没有再发，看起来是首次响应或状态变化时才发。
- `resetsAt` 是 **epoch 秒**。
- 事件带类型声明里没有的 `unifiedWindows`：`{ five_hour: { utilization, resetsAt, status }, seven_day: { … } }`，一次给出多个窗口；这里的 `utilization` 是 **0–1 的小数**（与 A/B 的 0–100 不同）。用 haiku 时没有出现按模型分项的窗口。
- 代价：自定义的一句话系统提示、不带工具时，一条消息约 650 个缓存写入 token + 个位数的输入输出 token。

### 长驻会话与中途注入

- `prompt` 传 `AsyncIterable<SDKUserMessage>` 即长驻输入。同一会话里第二个回合能用到第一个回合的内容，`session_id` 不变；每个回合各有一条 `result`，其 `user_message_uuids` 是该回合消化掉的用户消息。
- 中途注入：回合正在跑工具时推入一条 `priority: 'next'` 的消息，它被并进**当前回合**（模型按新指令改了最终回答），`result.user_message_uuids` 同时含两条消息的 uuid，没有另起回合，`queued_turn_count` 为 0。
- 流里还有类型声明之外的 `command_lifecycle` 消息：每条用户消息依次 `queued` → `started` → `completed`，按 `command_uuid` 对应。没有文档，只记录，不依赖。

### 未测

- 额度打满时事件的样子（`status: 'rejected'`、`errorCode`），以及用 Fable 时事件里是否带分项窗口。
- `interrupt()`、`resume`（需要落盘的会话）、`priority: 'now'`。
- `claude setup-token`（长期 token）的流程与产物。

## ChatGPT（Codex app-server）

协议出处：`codex app-server generate-json-schema --out <目录>`（官方命令，生成 331 个 schema 文件）。stdio 上逐行一条 JSON，请求 `{ id, method, params? }`，没有 `jsonrpc` 字段；`initialize`（`clientInfo: { name, version, title? }`）之后要发一条 `initialized` 通知。

### 已确认（`poc/codex-probe.mjs` 实测，只调只读方法，不发起对话回合）

- `account/read`（参数 `{ refreshToken: false }`）→ `{ account: { type: 'chatgpt', email, planType, workspaceName? } | null, requiresOpenaiAuth }`。
- `account/rateLimits/read`（无参数）→
  - `rateLimits.primary` / `rateLimits.secondary`：`{ usedPercent（整数）, resetsAt（epoch 秒）, windowDurationMins }`。实测 `300`（5 小时）与 `10080`（每周）。
  - `rateLimits.planType`、`limitId`（实测 `codex`）、`credits: { hasCredits, unlimited, balance }`、`rateLimitReachedType`（到上限时才有值）。
  - 顶层还有 `rateLimitsByLimitId`、`rateLimitResetCredits: { availableCount }`（可用的额度重置卡数量）、`ordinaryUsageAllowed`、`accountId`。
- `model/list`（参数 `{ includeHidden: false }`）→ `{ data: Model[], nextCursor }`；`Model` 有 `id`、`model`、`displayName`、`isDefault`、`hidden`、`supportedReasoningEfforts`、`defaultReasoningEffort` 等。实测 10 个模型。
- 另有推送通知 `account/rateLimits/updated`（内容同 `rateLimits`）。
- `initialize` 的返回有 `userAgent`、`codexHome`、`platformFamily`、`platformOs`。

### 从 schema 读到、尚未实测

- `turn/start`、`turn/steer`（`{ threadId, expectedTurnId, input[], clientUserMessageId? }` → `{ turnId }`）、`turn/interrupt`；`thread/start`、`thread/resume`、`thread/fork`。
- `account/login/start` 的登录方式：`apiKey`、`chatgpt`（浏览器）、`chatgptDeviceCode`（设备码）、`chatgptAuthTokens`（由客户端传入 token——按本仓库的规则不使用）。
- `account/rateLimitResetCredit/consume`（消耗一张重置卡）。

### 账号隔离（实测）

- `CODEX_HOME` 指向一个空目录时：`account/read` 返回 `account: null`、`requiresOpenaiAuth: true`；`account/rateLimits/read` 报 `codex account authentication required to read rate limits`；`model/list` 仍能列出模型。缺省目录的登录没有串过去。
- 该目录下会生成 `installation_id` 和几个 sqlite 文件。
- 未测：在非缺省目录里实际登录第二个账号；发起对话回合（`thread/start`、`turn/start`、`turn/steer`）——ChatGPT 的周额度当时已用 87%，没有为探针再花。

## DSH 侧（已在真机确认）

- `dsh plugin --profile web add <目录>` 用 pnpm 以 `link:` 方式装入，并把包名追加到 profile 的 bundle 列表。
- 不带 cookie 访问 `/api/subscription/*` 返回 401；用启动地址里的 token 换到 cookie 后是 owner。
- 经浏览器桥在**已有标签页**里跳转到 DSH 地址会得到 `forbidden`（被来源检查拒绝）；新开标签页正常。
