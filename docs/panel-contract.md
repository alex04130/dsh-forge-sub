# 面板与宿主之间的接口约定

宿主半部（`host/`）和浏览器半部（`client/`）只通过这里写的东西对话。所有路由都在 `/api/subscription/` 下，仅 owner，同源 cookie；失败一律是 `{ ok: false, error: { code, message } }` 加对应状态码。`message` 是给人看的原文，面板原样显示。

## 1. 盘点 `GET /inventory`

```jsonc
{
  "at": "2026-11-25T15:03:11.000Z",        // 这份盘点生成的时刻
  "providers": [ Provider ],               // 固定顺序：claude chatgpt agy opencode kimi grok deepseek
  "availableCount": 3
}
```

### Provider

```jsonc
{
  "id": "claude",                 // claude | chatgpt | agy | opencode | kimi | grok | deepseek
  "name": "Claude",
  "kind": "runtime",              // runtime（官方 runtime 登录）| key（API key）
  "mascot": "xiaoke",             // 代表它的小人；没有小人的（opencode）为 null
  "attributedTo": null,           // 归到哪个小人名下显示：opencode 为 "whale"，其余 null
  "state": "available",           // available | blocked | unknown
  "reason": null,                 // state 不是 available 时的一句原因（原文）
  "availableCount": 1,
  "accounts": [ Account ],
  "aggregate": Aggregate,
  "login": {
    "methods": [ { "id": "oauth", "label": "登录" }, { "id": "token", "label": "长期 token" } ],
    "canAdd": true                // 能不能再加账号
  }
}
```

小人与供应商的对应：`whale`→deepseek（并带上 opencode）、`kimi`→kimi、`gpt`→chatgpt、`xiaoke`→claude、`gemini`→agy、`grok`→grok、`fox`→没有供应商（GLM，未接入）。

登录方式 `login.methods[].id`：

| 供应商 | 方式 |
|---|---|
| chatgpt | `device`（设备码）、`browser`（浏览器，回调落在运行 DSH 的机器上） |
| claude | `oauth`（链接 + 贴回代码）、`token`（长期 token，额度读不到） |
| agy | `oauth`（Google 链接 + 贴回授权码） |
| kimi | `device`（官方 Kimi Code CLI 的设备码登录，实验性，排在 `api-key` 后面） |
| grok | `device`（插件原生的设备码登录：链接 + 码，插件自己轮询；凭据只进 DSH 凭据库） |
| opencode / kimi / deepseek / grok | `api-key` |

### Aggregate（宿主算好，面板不做求和或加权）

```jsonc
{
  "windows": [                               // 同一 kind+scope 合成一条；没有任何读数时是 []
    { "kind": "5h", "scope": null, "remainingPercent": 88, "resetsAt": "2026-11-25T19:49:59.000Z" }
  ],
  "balances": [ { "unit": "CNY", "amount": 12.5 } ],
  "tightest": { "kind": "weekly", "scope": null, "remainingPercent": 72 },   // 剩余最少的那条；没有窗口时 null
  "totalCount": 2,                           // 含停用的
  "availableCount": 1,
  "stale": false                             // 有账号的读数是旧的
}
```

- `remainingPercent` = 100 − 按倍数加权的已用百分比，只算启用且有读数的账号，范围 0–100。
- `resetsAt` 取这些账号里**最近的一次未来重置**；都没有时为 `null`。
- `scope` 是 `null` 或一个名字（如 `fable`、`Gemini Models`）。面板把它写在窗口名前面；Antigravity 的两个池例外，照归档版把池名和窗口写在一起：`Gemini Models` 写成「Gemini 5h」「Gemini 周」，`Claude and GPT models` 写成「Claude + GPT-OSS 5h（共享）」「Claude + GPT-OSS 周（共享）」（见 `docs/reference/owner-decisions.md`）。账号自己的窗口里，没有 scope 时这个字段可能缺省而不是 `null`，两种写法等价。
- **顺序由宿主排好，面板照着画，一条一行。** 汇总和每个账号的 `windows` 是同一个规则（`orderWindows`）：不带 scope 的在前；带 scope 的按来源先报的先后成组，不按字母；组内短窗口在前（`5h`、`rolling`、`weekly`、`7d_oi`、`monthly`）。

### Account

```jsonc
{
  "accountId": "9cbfbaef0bb9",
  "label": "Claude",
  "email": "someone@example.com",      // 可能为 null
  "plan": "team",                      // 可能为 null
  "state": "available",                // available | blocked | unknown
  "enabled": true,
  "pinned": false,                     // 「当前」：优先用这个号
  "origin": "default",                 // default（官方工具的缺省登录）| managed（面板加的）| credential（DSH 凭据库里的 key）
  "needsLogin": false,                 // 官方工具说这个账号没登录或登录失效
  "auth": "oauth",                     // 这个账号是怎么登录的：oauth | token | device | browser | api-key | null（不知道）
  "windows": [ { "kind": "5h", "scope": null, "usedPercent": 12, "remainingPercent": 88, "resetsAt": "…", "status": null } ],
  "balances": { "CNY": { "total": 12.5, "granted": 2.5, "toppedUp": 10 } },   // 没有时为 null
  "multiplier": 1,
  "cooldownUntil": null,               // ISO；在冷却就有值
  "quotaSource": "live",               // live | stale | unavailable
  "quotaError": null,                  // 读不到时的原因（原文）
  "quotaErrorCode": null,
  "ageMs": 2100,                       // 读数年龄；没有读数时 null
  "actions": ["refresh", "pin", "disable", "rename", "relogin", "remove"]   // 这个账号此刻能做的动作；面板只渲染这里列出的
}
```

`actions` 里可能出现的值：`refresh`、`pin` / `unpin`、`enable` / `disable`、`rename`、`relogin`（走 `/login/start`，带 `accountId`）、`set-key`（走 `/credentials/set`，带 `accountId`，换掉这把 key）、`clear-cooldown`（走 `/cooldown/clear`）、`remove`。

「查不到」的表达：窗口的 `usedPercent` / `remainingPercent` 为 `null` 表示这条读不到，面板画空条、不写百分比；`quotaSource: "unavailable"` 时 `windows` 可能为空，`quotaError` 给原因。**读不到不等于剩余 0%。**

## 2. 刷新与账号动作

| 路由 | 请求体 | 返回 |
|---|---|---|
| `POST /refresh` | `{ provider?, accountId? }` | `{ ok, refreshed, skipped, failures, inventory }` |
| `POST /accounts/pin` `unpin` `enable` `disable` `remove` | `{ accountId, provider? }` | `{ ok, accountId, inventory }` |
| `POST /accounts/rename` | `{ accountId, label }` | 同上 |
| `POST /cooldown/clear` | `{ accountId, provider? }` | `{ ok, cleared, inventory }` |

`remove` 对面板加的账号会连同它的登录目录一起删掉；缺省账号（`origin: "default"`）只是从面板里隐藏，不动官方工具的登录。

## 3. 登录

一次登录是宿主里的一个会话：宿主调起该家官方工具自己的登录流程，把链接、设备码转给面板，把面板贴回的代码转给官方工具。

| 路由 | 请求体 | 返回 |
|---|---|---|
| `POST /login/start` | `{ provider, method?, accountId?, label? }` | `{ ok, login: Login }` |
| `POST /login/status` | `{ id }` | `{ ok, login: Login }` |
| `POST /login/submit` | `{ id, code }` | `{ ok, login: Login }` |
| `POST /login/cancel` | `{ id }` | `{ ok, login: Login }` |

- 带 `accountId` 是给已有账号重新登录；不带是新增一个账号（宿主自己建它的登录目录）。
- `method` 省略时用该家 `login.methods` 的第一项。
- 同一个账号同时只有一次登录在进行；再发起会先取消上一次。

### Login

```jsonc
{
  "id": "lg_4f2a9c",
  "provider": "chatgpt",
  "method": "device",
  "accountId": null,                 // 新增账号在成功之前为 null
  "state": "pending",                // starting | pending | verifying | authorized | failed | cancelled | expired
  "url": "https://auth.openai.com/codex/device",   // 要在浏览器里打开的链接；还没拿到时没有这个字段
  "userCode": "2D9Y-GOCOH",          // 设备码；只有设备码方式有
  "needsCode": false,                // true：授权后页面会给一段代码，要贴回面板（/login/submit）
  "message": null,                   // 失败、取消、过期时的原因（原文）
  "expiresAt": "2026-11-25T15:18:11.000Z",
  "inventory": null                  // state 变成 authorized 时带上最新盘点
}
```

状态走向：`starting` →（拿到链接）`pending` →（贴回代码后）`verifying` → `authorized` | `failed`；任何未结束的状态都可以 → `cancelled` | `expired`。结束状态在宿主里保留 10 分钟，之后 `status` 回 404。

面板轮询 `status`：未结束时每 1.5 秒一次。

### API key

| 路由 | 请求体 | 返回 |
|---|---|---|
| `POST /credentials/set` | `{ provider, value, accountId? }` | `{ ok, accountId, inventory }` |
| `POST /credentials/unset` | `{ accountId }` | `{ ok, inventory }` |

密钥写进 DSH 凭据库，面板和状态文件里都不保存；任何路由都不回显它。不带 `accountId` 是新增（opencode 可以有多把）。

## 4. 素材 `GET /assets/<文件名>`

小人图片，带长缓存。文件名：`thumb-char-<id>.png`（160px 缩略图）、`closed-char-<id>.png`（拖动时的闭眼图）、`idle-char-<id>.webp`（160px 待机动图）、`idle-char-<id>-512.webp`（512px 待机动图，大卡立绘用）。`<id>` ∈ `whale kimi gpt xiaoke gemini fox grok`。

## 5. 只在浏览器里的状态

浮动小人的开关与位置存在 `localStorage`（键 `forge-subscription.float.v1`，`{ enabled: [id…], pos: { id: { x, y } } }`，缺省只开 `whale`），不经过宿主。
