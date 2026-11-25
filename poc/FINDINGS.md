# 官方 runtime 实测记录

记录在这台 devbox 上对官方工具的实测结果。只写亲眼看到的输出；没测的写「未测」。

环境（2026-11-25）：Linux x64，node v24.22.3，DSH 0.2.3-alpha.2，`agy` 1.5.16，Claude Code 2.1.332，`codex` 0.172.0，`@anthropic-ai/claude-agent-sdk` 0.3.332。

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
- `--app-data-dir <名字>`（相对于 `~/.gemini`）切换应用数据目录；`agy acp --help` 里公开列出，顶层命令也接受。每个账号用一个不同的名字即可隔离。
- `agy acp --login`：用 Google 账号交互登录后退出。
- `agy` 没有独立的 `usage` 子命令；子命令有 `acp`、`models`、`agent(s)`、`mcp`、`plugin(s)`、`remote-control`、`update` 等。
- 未测：用非缺省的 `--app-data-dir` 实际登录第二个账号。

### 其它观察

- 顶层有 `--input-format stream-json`（从 stdin 逐行读消息、每行跑一轮，需配合 `--output-format stream-json`），可能是 ACP 之外的另一种长驻方式。未测。
- `agy acp` 有 `--process-per-session`。未测。
- `agy acp` 还列出 `--override_user_agent_name` 与 `--dangerously-skip-permissions`：按本仓库的规则不使用。

## Claude（Agent SDK）

### 已确认（读安装版 0.3.332 的类型声明 `sdk.d.ts`，没有运行）

- `SDKRateLimitEvent`：`{ type: 'rate_limit_event', rate_limit_info: SDKRateLimitInfo, uuid, session_id }`。
- `SDKRateLimitInfo` 比官方文档多出窗口类型：
  - `status`: `allowed` | `allowed_warning` | `rejected`
  - `rateLimitType?`: `five_hour` | `seven_day` | `seven_day_opus` | `seven_day_sonnet` | `seven_day_overage_included` | `overage`
  - `utilization?`、`resetsAt?`（数字）
  - 超额相关：`overageStatus?`、`overageResetsAt?`、`overageDisabledReason?`、`isUsingOverage?`、`overageInUse?`、`overageEnabled?`、`surpassedThreshold?`、`limitScope?`
  - 额度耗尽：`errorCode?: 'credits_required'`、`canUserPurchaseCredits?`、`hasChargeableSavedPaymentMethod?`
- 一个事件只描述一个窗口，没有「一次给出多个窗口」的字段。契约里的 `7d_oi` 对应 `seven_day_overage_included`（已写进 `core/ids.js` 的映射）。

### 未测

- 这个事件何时发出（文档写的是「会话遇到限流时」）；`utilization` 是 0–1 还是百分比；`resetsAt` 是秒还是毫秒。
- 把 `/usage` 当作 prompt 发入时的输出格式与代价（文档写明输出会作为一条 assistant 消息返回）。
- `accountInfo()`、`supportedModels()` 的实际返回。
- 长驻输入队列 + `priority: 'next'` 的中途注入，以及 result 里 `user_message_uuids` 的对账。
- 每账号一个 `CLAUDE_CONFIG_DIR` 的隔离是否干净。注意 `options.env` 是整体替换子进程环境。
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
- 每账号一个 `CODEX_HOME` 的隔离。

## DSH 侧（已在真机确认）

- `dsh plugin --profile web add <目录>` 用 pnpm 以 `link:` 方式装入，并把包名追加到 profile 的 bundle 列表。
- 不带 cookie 访问 `/api/subscription/*` 返回 401；用启动地址里的 token 换到 cookie 后是 owner。
- 经浏览器桥在**已有标签页**里跳转到 DSH 地址会得到 `forbidden`（被来源检查拒绝）；新开标签页正常。
