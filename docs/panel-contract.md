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
  "kind": "runtime",              // runtime（官方 runtime 登录）| key（API key 型；下面也可能有别的账号行，账号是哪一种看 account.origin / auth）
  "mascot": "xiaoke",             // 代表它的小人；没有小人的（opencode）为 null
  "attributedTo": null,           // 归到哪个小人名下显示：opencode 为 "whale"，其余 null
  "state": "available",           // available | blocked | unknown
  "reason": null,                 // state 不是 available 时的一句原因（原文）
  "availableCount": 1,
  "accounts": [ Account ],
  "aggregate": Aggregate,
  "pools": [ Pool ],              // 这一家的账号池；没有池的供应商是 []（目前只有 chatgpt 有）
  "login": {
    "methods": [ { "id": "oauth", "label": "登录", "kind": "oauth" }, { "id": "token", "label": "长期 token", "kind": "token" } ],
    "canAdd": true                // 能不能再加账号
  }
}
```

### Pool（账号池）

一家之内登录方式不同、走不同 DSH 模型路由的几组账号。只列这家此刻用得上的池（有登录方式进它、或已经有账号在里面的）。

```jsonc
{
  "id": "codex",                       // chatgpt：codex（常规登录）| siwc（Sign in with ChatGPT，实验性，眼下不会出现）
  "name": "ChatGPT（常规登录）",        // 也是它在 DSH 模型选择器里的路由显示名
  "route": "forge-chatgpt-codex",      // DSH 里的模型路由
  "rotation": "auto",                  // auto：照这家的 autoSwitch 换号；none：从不自动换号，只用 current 那一个
  "experimental": true,                // 只在为 true 时出现（siwc）
  "current": "9cbfbaef0bb9"            // 这个池「设为当前」的账号（置顶且启用的恰好那一个）；没有就是 null
}
```

- `rotation: "none"` 的池旁边要写明「这个池不自动换号」：只要这个池里有账号就写，哪怕它是这家唯一有账号的池（面板这时也按池分组，给它一个小标题）；`current` 为 null 时，这个池的路由报「还没有设为当前的账号」，直到有人点「设为当前」。
- 账号属于哪个池看 Account 的 `pool`；一家里 `pool` 为 null 的账号不属于任何池（见 Account）。

小人与供应商的对应：`whale`→deepseek（并带上 opencode）、`kimi`→kimi、`gpt`→chatgpt、`xiaoke`→claude、`gemini`→agy、`grok`→grok、`fox`→没有供应商（GLM，未接入）。

登录方式 `login.methods[]`：每一项是 `{ id, label, kind, pool?, experimental? }`。

- `id`：发起登录时 `/login/start` 的 `method`（`api-key` 不走登录，走 `/credentials/set`）。
- `label`：宿主给的缺省说法（中文），保留给别的读者；面板的按钮名按 `kind` 从自己的词典取。
- `kind`：这种方式的种类，总是下面四个之一。面板一种方式一个按钮，都摆在这一家的工具栏上，不再有「新登录」一个按钮加对话框里的分段切换。
  一家之内 `kind` 不重复。

  | `kind` | 是什么 | 按钮 |
  |---|---|---|
  | `oauth` | 浏览器授权：跳回本机，或授权页给一段代码贴回 | 「OAuth 登录」 |
  | `device` | 设备码：打开链接、输入或确认一段码，官方工具自己轮询 | 「设备码登录」 |
  | `token` | 长期 token | 「长期 token」 |
  | `api-key` | 在面板里填 API key | 「添加 API key」 |

- `pool`：这种方式登录的账号进哪个池（Pool 的 `id`）；没有池的供应商不带。chatgpt 的两种都是 `codex`。
- `experimental`：只在为 `true` 时出现（目前只有 kimi 的 `device`）。

| 供应商 | `id` → `kind` |
|---|---|
| chatgpt | `codex-browser` → `oauth`（「OAuth 登录」，排在前面、是主按钮：插件原生的浏览器授权，浏览器最后停在打不开的 `http://localhost:1455/auth/callback?…`，把地址贴回，见第 3 节「贴回回调地址」）、`codex-device` → `device`（「设备码登录」：插件原生，链接 + 码，插件自己轮询）。两种都 `pool: "codex"`，凭据只进 DSH 凭据库。经官方 `codex app-server` 的 `browser`、`device` 已经没有了 |
| claude | `oauth` → `oauth`（链接 + 贴回代码）、`token` → `token`（长期 token，额度读不到） |
| agy | `oauth` → `oauth`（Google 链接 + 贴回授权码） |
| kimi | `device` → `device`（官方 Kimi Code CLI 的设备码登录，`experimental: true`，排在 `api-key` 后面） |
| grok | `device` → `device`（插件原生的设备码登录：链接 + 码，插件自己轮询；凭据只进 DSH 凭据库） |
| opencode / kimi / deepseek / grok | `api-key` → `api-key` |

DeepSeek 的加账号入口只有 `api-key`。DSH 自己的 DeepSeek 账号登录不在这里：面板不发起、也不退出它（见下面 Account 的 `origin: "dsh"`）。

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
  "origin": "default",                 // default（官方工具的缺省登录）| managed（面板加的，含插件原生登录的 grok、chatgpt 账号）| credential（DSH 凭据库里的 key）| dsh（DSH 自己登录的 DeepSeek 账号，只读）
  "needsLogin": false,                 // 官方工具（或原生接入的服务端）说这个账号没登录或登录失效
  "auth": "oauth",                     // 这个账号是怎么登录的（登录方式的 id）：oauth | token | device | browser | codex-browser | codex-device | api-key | dsh | null（不知道）
  "pool": null,                        // 所在的账号池（Pool 的 id，例如 "codex"）；不属于任何池是 null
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

`actions` 里可能出现的值：`refresh`、`pin` / `unpin`、`enable` / `disable`、`rename`、`relogin`（走 `/login/start`，带 `accountId`）、`set-key`（走 `/credentials/set`，带 `accountId`，换掉这把 key）、`clear-cooldown`（走 `/cooldown/clear`）、`remove`。`rotation: "none"` 的池里停用的账号没有 `pin`（停用的号设为当前也不算当前号）。

**chatgpt 的账号**：

| `pool` | 是什么 | 面板上 |
|---|---|---|
| `"codex"` | 插件原生常规登录的账号（`auth` 是 `codex-browser` 或 `codex-device`）：跑模型（路由 `forge-chatgpt-codex`），额度来自 `wham/usage` 与每次推理的响应头 | 照常；`pinned` 就是这个池的「当前」 |
| `null` | 经官方 `codex app-server` 登录的旧账号（缺省的 `~/.codex`，或以前面板加的 `CODEX_HOME`）：只读额度，**不跑模型** | 标成只读的旧账号；`actions` 里没有 `pin` / `unpin`（没有「当前」可言：`/accounts/pin` 与 leader 的 `set-current` 都回 `ACTION_UNSUPPORTED` / `BAD_REQUEST`），旧状态里 `pinned: true` 也不画「当前」，旧宿主给了 `pin` 面板也不画；`relogin` 走常规登录（只给 `codex-browser`、`codex-device`），登进同一个邮箱后换成一个 `pool: "codex"` 的新账号、这一行随之消失；登进别人会被拒 |

「查不到」的表达：窗口的 `usedPercent` / `remainingPercent` 为 `null` 表示这条读不到，面板画空条、不写百分比；`quotaSource: "unavailable"` 时 `windows` 可能为空，`quotaError` 给原因。**读不到不等于剩余 0%。**

### DSH 自己登录的 DeepSeek 账号（`origin: "dsh"`）

DSH 自己能用 DeepSeek 账号（不是 API key）登录。登录着时，`deepseek` 的 `accounts` 最前面多一行；DSH 没登录、或这个 DSH 没有账号服务（headless）时没有这一行，也没有任何「去登录」的提示。

```jsonc
{
  "accountId": "<固定>",                // accountIdFor('deepseek', 'dsh-account:deepseek-account-platform/default')：换人登录也还是这一行
  "label": "DeepSeek 账号",             // 宿主给的缺省说法；面板按 origin 用自己词典里的固定名字（中文「DeepSeek 账号」，英文 "DeepSeek account"），不用 label
  "email": "***@example.com",          // 平台打码后的邮箱或手机号（如 138****5678），原样；读不到资料时没有这个字段，只显示名字。没有 plan
  "origin": "dsh",
  "auth": "dsh",
  "enabled": true, "pinned": false, "multiplier": 1, "needsLogin": false,   // 恒定：这一行不能停用、置顶、改名，也不会出 needsLogin
  "windows": [],                       // 没有额度窗口
  "balances": {                        // 每个币种 total = 充值 + 赠金；两部分都在（只出现在一边的币种，另一边不写）；负数照实
    "USD": { "total": 3.41191642, "toppedUp": 3.41191642, "granted": 0 },
    "CNY": { "total": -0.04422524, "toppedUp": -0.04422524 }
  },
  "quotaSource": "live",               // 新鲜度和别的账号一样：5 分钟内 live，过期 stale（ageMs 如实），没读到过 unavailable
  "quotaError": null,                  // 读不到余额时的原因（原文）；这时行照常在，state 是 unknown，没有余额就不画数字
  "actions": ["refresh"]               // 只有刷新
}
```

- 它照常进这一家的汇总（`aggregate.balances` 与 API key 的余额相加，不去重）和计数（`totalCount`、`availableCount`、供应商状态），不另起计数。
- 它不进账号登记表，选号（模型桥）从不选它。`/accounts/*`、`/login/start` 带它的 `accountId`、`/credentials/*`、`/cooldown/clear` 都回 400 `ACTION_UNSUPPORTED`；`/refresh` 带它的 `accountId`（或 `provider: "deepseek"`、或不带范围）就现读。
- 余额读不到时 `quotaError` 是 DSH 的原话；DSH 只说「没读到」而不给原因时是「DSH 没有从 DeepSeek 平台读到余额」。资料（联系方式）读不到只是没有 `email`。
- DSH 的这个登录一变（登录、退出、被平台拒绝、换人），旧余额和联系方式立刻丢掉，下一次读盘点重新读。

## 2. 刷新与账号动作

| 路由 | 请求体 | 返回 |
|---|---|---|
| `POST /refresh` | `{ provider?, accountId? }` | `{ ok, refreshed, skipped, failures, inventory }`（也包括 `origin: "dsh"` 那一行） |
| `POST /accounts/pin` `unpin` `enable` `disable` `remove` | `{ accountId, provider? }` | `{ ok, accountId, inventory }`；`remove` 能注销的原生账号另带 `revoke` |
| `POST /accounts/rename` | `{ accountId, label }` | 同上 |
| `POST /cooldown/clear` | `{ accountId, provider? }` | `{ ok, cleared, inventory }` |

`remove` 对面板加的账号会连同它的登录目录一起删掉；缺省账号（`origin: "default"`）只是从面板里隐藏，不动官方工具的登录。

`pin`（「设为当前」）只取消同一家、**同一个池**里别的账号的置顶（没有池的供应商整家一组，和以前一样），并记一条切号记录（`by: "panel"`）。`rotation: "none"` 的池里停用的账号不能设为当前（400 `ACTION_UNSUPPORTED`）。

`remove` 一个 chatgpt 常规登录的账号：本地先删干净，再去 OpenAI 注销它的 refresh token。回答里的 `revoke` 是 `{ "ok": true }`，或 `{ "ok": false, "message": "远端没有确认注销（…），本地凭据照样清掉；可以到 ChatGPT 设置里断开这个应用" }`——面板把 `message` 原样告诉用户（账号已经移除了，这不是失败）。

## 3. 登录

一次登录是宿主里的一个会话：宿主调起该家官方工具自己的登录流程（grok、chatgpt 是插件自己的登录驱动），把链接、设备码转给面板，把面板贴回的代码或回调地址交给驱动。

| 路由 | 请求体 | 返回 |
|---|---|---|
| `POST /login/start` | `{ provider, method?, accountId?, label? }` | `{ ok, login: Login }` |
| `POST /login/status` | `{ id }` | `{ ok, login: Login }` |
| `POST /login/submit` | `{ id, code }` 或 `{ id, callbackUrl }` | `{ ok, login: Login }` |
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
  "needsCode": false,                // true：授权后页面会给一段代码，要贴回面板（/login/submit 带 code）
  "acceptsCallback": false,          // true：授权后浏览器会被带到运行 DSH 的这台机器的回环地址；浏览器停在打不开的页面时，
                                     //       把地址栏里的完整地址贴回（/login/submit 带 callbackUrl）。结束后为 false
  "message": null,                   // 失败、取消、过期时的原因（原文）；pending 时也可能有（上一次贴回没被收下、可以再贴）
  "hint": "打开链接、输入设备码并同意。…",  // 等待这种登录时给用户看的一句说明（由登录方式声明）；没有就不带这个字段
  "pool": "codex",                   // 这次登录的账号进哪个池；没有池的供应商不带
  "expiresAt": "2026-11-25T15:18:11.000Z",
  "inventory": null                  // state 变成 authorized 时带上最新盘点
}
```

状态走向：`starting` →（拿到链接）`pending` →（贴回代码或回调地址后）`verifying` → `authorized` | `failed`；任何未结束的状态都可以 → `cancelled` | `expired`。结束状态在宿主里保留 10 分钟，之后 `status` 回 404。

`hint` 目前只有 chatgpt 的两种：`codex-browser`「在任何一台电脑的浏览器里打开链接、登录并同意；浏览器最后停在打不开的 http://localhost:1455/auth/callback?… 页面时，把地址栏里的整段地址贴回这里。」，`codex-device`「打开链接、输入设备码并同意。输码后一直没有反应的话，到 ChatGPT 设置 → 安全里打开「设备码登录」，或改用「OAuth 登录」。」。面板现在**不画** `hint`：登录弹窗里不放解释性的句子（主人的界面规矩，`docs/reference/prototype-spec.md` 第 288 行一带；`tools/panel-harness` 有一条规则检查这一点），要贴什么由输入框的占位文字说。这与 `chatgpt-native-wire.md` 第 4.1 节第 5 步「面板在等待时写明…」相反，等主人定哪条为准；在那之前，设备码的这句提示只出现在 15 分钟截止时的 `message` 里（`expired`）。宿主照旧在视图里带 `hint`，面板改主意时不用改宿主。

设备码轮询时服务端回 403 / 404 一律算「还在等」（照 Codex），不看体里的码：账号或工作区没开设备码登录时，多半一直等到 15 分钟截止。

**重新登录核对身份（chatgpt）。** 带 `accountId` 的登录登进来的必须是同一个人（常规登录的账号比 `chatgpt_account_id` 与 `chatgpt_user_id`；只读的旧账号比邮箱）。不是就 `failed`，`message` 是「登录的是另一个 ChatGPT 账号或工作区，没有覆盖这个账号的凭据；要添加它，请用「登录」新增账号」，原账号的凭据不动。不带 `accountId` 的新登录，登进来的人在这个池里已经有账号时，并进那个账号（`authorized` 的 `accountId` 是那个已有账号的），不登记第二个。新登录进一个池、池里没有别的启用账号时，它成为这个池的 `current`。

### 贴回回调地址（`acceptsCallback`）——chatgpt `codex-browser`

插件原生的浏览器授权：授权链接的 `redirect_uri` 固定是 `http://localhost:1455/auth/callback`，**本机不监听**。用户在任何一台电脑的浏览器里同意之后，浏览器停在这个打不开的地址上，把地址栏里的整段地址贴回。

- 面板在 `acceptsCallback: true` 且 `state: "pending"` 时收一段贴回的东西，发 `POST /login/submit { id, callbackUrl }`（`needsCode` 恒为 false，`{ id, code }` 会被拒）。认四种写法：完整地址（主机 `localhost` / `127.0.0.1` / `[::1]`，端口 1455，路径 `/auth/callback`）、它的查询串（`code=…&state=…`）、`code#state`、光授权码。
- 驱动先核 `state`，再看授权页有没有报错，再取授权码，然后自己去 OpenAI 换令牌。回答 200 时 `login.state` 已是 `verifying`；之后轮询看到 `authorized` / `failed`，或回到 `pending` 并带一句 `message`（可以再贴）：换令牌暂时失败（断网、5xx）、或只贴了光授权码而被拒时都是这样。授权码已失效或已用过（贴的是带 `state` 的地址）就直接 `failed`。
- 拒绝时回 `400 BAD_REQUEST`，`message` 是下面之一，从不带贴回内容的任何部分：「贴回的内容是空的」「贴回的不是这次登录的回调地址」「贴回的是授权页本身的地址：请先在浏览器里完成授权，再贴回最后停下的那一页的地址」「这不是这次登录的回调地址（state 对不上，可能来自另一次登录）」「贴回的地址里没有授权码」「贴回的授权码格式不对」「上一次贴回的地址还在处理，等它的结果」「这次登录已经结束」「这次登录不接受贴回地址」「登录链接还没准备好」。
- `state` 对上、授权页报了错（比如用户点了不授权）：这次登录 `failed`，`message` 是「在授权页选择了不授权」或「ChatGPT 拒绝了这次登录（<错误码>）」。
- 这次登录 10 分钟内没贴回就 `failed`（「登录已过期：10 分钟内没有贴回地址，请重新发起登录」）。
- 贴回的地址里有授权码，是秘密：宿主不记日志、不存、不回显，用完即丢。

### 贴回回调地址——经官方登录进程转交（旧）

以前经官方 `codex app-server` 的 `browser` 登录用这一套，眼下没有哪家的登录方式用它（代码还在，`providers/runtime/login.js`）：官方 `codex app-server` 给的授权链接的 `redirect_uri` 指向这台机器的 `http://127.0.0.1:<端口>/auth/callback`，官方登录进程在那里等。用户的浏览器在另一台机器上时这一跳落空，浏览器停在一个打不开的地址上。

- 面板在 `acceptsCallback: true` 且 `state: "pending"` 时可以收一段贴回的地址，发 `POST /login/submit { id, callbackUrl }`。
- 宿主只认：绝对地址、`http`、主机是 `localhost` / `127.0.0.1` / `[::1]`、端口和路径都和这次登录的 `redirect_uri` 相同。对上了就把**那一个请求**（路径 + 查询串）原样 GET 给本机回环上的官方进程，丢弃正文；只限定连上的时间，连上之后一直等它回话，直到这次登录结束（codex 要先跟 OpenAI 换好 token、存好才回这个请求，中途断开会让它存了 token 却发不出完成通知）；这期间 `state` 保持 `verifying`，不收新的贴回；官方进程回的跳转只跟仍在同一端口上的（codex 在那里 302 到自己的 `/success`，浏览器本来也会跟）。成败只看官方进程自己的完成通知，再以重新读到的账号为准。
- 回答 `200` 时 `login.state` 已是 `verifying`。之后轮询看到：
  - `authorized` / `failed`（`message` 是官方进程的原话）；
  - 或回到 `pending` 并带一句 `message`，可以再贴：「官方登录进程没有接受这个地址（HTTP 400）」（比如贴了旧的地址）、「本机上没有官方登录进程在等这个回调（连接被拒绝）」、「没能在限定时间内连上本机上等这个回调的官方登录进程」、「官方登录进程收下了这个地址，但还没有给出登录结果」（之后完成通知晚到仍然算数）。
- 拒绝时回 `400 BAD_REQUEST`，`message` 是下面之一，从不带贴回内容的任何部分：「贴回的不是这次登录的回调地址」「上一次贴回的地址还在等官方登录进程的结果」「上一次贴回的地址还在处理，等它的结果」「官方登录进程已经给出这次登录的结果」「这次登录已经结束」「这次登录不接受贴回地址」「登录链接还没准备好」。
- 贴回的地址里有授权码，是秘密：宿主不记日志、不存、不回显，用完即丢。
- 端口转发着时回调会自己到达，不用贴；两条路谁先到算谁，之后再贴会被拒绝（「官方登录进程已经给出这次登录的结果」或「这次登录已经结束」）。已知的窄缝：浏览器自己的回调正被官方进程处理（换 token 中）时贴回同一个地址，官方进程处理完那一个就轮到贴回的这一个，授权码已用过，它报失败；宿主不为此去探官方进程的状态（那超出了原样转交）。

面板轮询 `status`：未结束时每 1.5 秒一次。

### API key

| 路由 | 请求体 | 返回 |
|---|---|---|
| `POST /credentials/set` | `{ provider, value, accountId? }` | `{ ok, accountId, inventory }` |
| `POST /credentials/unset` | `{ accountId }` | `{ ok, inventory }` |

密钥写进 DSH 凭据库，面板和状态文件里都不保存；任何路由都不回显它。不带 `accountId` 是新增（opencode 可以有多把）。

## 4. 账号池与 leader 接口

进程内服务（`ctx.forgeSubscription`）有同名的三个方法 `currentAccount`、`setCurrent`、`sessionsByAccount`，参数与回答和下面的路由相同；leader 程序用进程内的，面板用路由。没有「额度用尽时自动换下一个」的方法。

| 路由 | 请求体 | 返回 |
|---|---|---|
| `POST /pools/current` | `{ provider, pool }` | `{ ok, provider, pool, current: { accountId, label, email, enabled } \| null }` |
| `POST /pools/set-current` | `{ provider, pool, accountId, by? }` | `{ ok, provider, pool, from, current, inventory }` |
| `POST /pools/sessions` | `{ provider?, pool?, accountId? }` | `{ ok, sessions: [ { sessionId, provider, pool, accountId, model } ] }` |

- 没有池的供应商 `pool` 省略或为 null（整家一组）；**有池的供应商（chatgpt）必须给 `pool`**，省略或 null 回 400 `BAD_REQUEST`——不在任何池里的只是只读的旧账号，它们不跑模型，查或设它们的「当前」只会让调用方以为切了号。给了不认识的池也回 400 `BAD_REQUEST`。
- `set-current`：账号必须就在这个池里（不然 400「这个账号不在这个池里」）；`by` 是 `"leader"` 或 `"panel"`（进程内缺省 `leader`，经路由缺省 `panel`），记进切号记录；`from` 是之前的当前账号（没有是 null）。对整个池立即生效：在跑的会话下一步就用新号。与 `/accounts/pin` 是同一个动作，这里另外核对池。
- `sessions`：哪个会话最近在哪个账号上产出过内容，最近的在前，最多 500 条；是「最近一次」，不是「此刻正在跑」。给了 `pool` 就必须给 `provider`。
- 切号记录存在状态文件 `accounts.json` 的 `switches` 里（`{ at, by, provider, pool, from, to }`，`by` 还可能是 `login`：新登录进空池时自动设为当前），只留最近 200 条；这几个路由不回显它。
- 选号接口（只在进程内）：`ctx.forgeSubscription` 的 `failBeforeOutput`、`failAfterOutput`、`commit`、`release` 只认它自己的 `acquire` 给出去的绑定；插件模型路由的绑定（含不换号的池）外面碰不到，给别的 id 回 `NOT_FOUND`（`release` 对已经放掉的绑定什么也不做）。`reportFailure` 的 `provider` 写路由名（`forge-grok`、`forge-chatgpt-codex`）也按它所属的那一家记——以前写路由名记下的冷却对不上任何账号，现在会真的冷却那个号，这是有意的；不换号的池里的号记不下。

## 5. 素材 `GET /assets/<文件名>`

小人图片，带长缓存。文件名：`thumb-char-<id>.png`（160px 缩略图）、`closed-char-<id>.png`（拖动时的闭眼图）、`idle-char-<id>.webp`（160px 待机动图）、`idle-char-<id>-512.webp`（512px 待机动图，大卡立绘用）。`<id>` ∈ `whale kimi gpt xiaoke gemini fox grok`。

## 6. 只在浏览器里的状态

浮动小人的开关与位置存在 `localStorage`（键 `forge-subscription.float.v1`，`{ enabled: [id…], pos: { id: { x, y } } }`，缺省只开 `whale`），不经过宿主。
