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
  "login": {
    "methods": [ { "id": "oauth", "label": "登录", "kind": "oauth" }, { "id": "token", "label": "长期 token", "kind": "token" } ],
    "canAdd": true                // 能不能再加账号
  }
}
```

小人与供应商的对应：`whale`→deepseek（并带上 opencode）、`kimi`→kimi、`gpt`→chatgpt、`xiaoke`→claude、`gemini`→agy、`grok`→grok、`fox`→没有供应商（GLM，未接入）。

登录方式 `login.methods[]`：每一项是 `{ id, label, kind, experimental? }`。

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

- `experimental`：只在为 `true` 时出现（目前只有 kimi 的 `device`）。

| 供应商 | `id` → `kind` |
|---|---|
| chatgpt | `browser` → `oauth`（浏览器，排在前面、是主按钮；回调落在运行 DSH 的机器的回环端口上，浏览器在别处时把它停在的地址贴回，见第 3 节 `acceptsCallback`）、`device` → `device`（设备码） |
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
  "origin": "default",                 // default（官方工具的缺省登录）| managed（面板加的）| credential（DSH 凭据库里的 key）| dsh（DSH 自己登录的 DeepSeek 账号，只读）
  "needsLogin": false,                 // 官方工具说这个账号没登录或登录失效
  "auth": "oauth",                     // 这个账号是怎么登录的：oauth | token | device | browser | api-key | dsh | null（不知道）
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
| `POST /accounts/pin` `unpin` `enable` `disable` `remove` | `{ accountId, provider? }` | `{ ok, accountId, inventory }` |
| `POST /accounts/rename` | `{ accountId, label }` | 同上 |
| `POST /cooldown/clear` | `{ accountId, provider? }` | `{ ok, cleared, inventory }` |

`remove` 对面板加的账号会连同它的登录目录一起删掉；缺省账号（`origin: "default"`）只是从面板里隐藏，不动官方工具的登录。

## 3. 登录

一次登录是宿主里的一个会话：宿主调起该家官方工具自己的登录流程，把链接、设备码转给面板，把面板贴回的代码转给官方工具，把面板贴回的回调地址转交给官方工具在本机监听的端口。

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
  "message": null,                   // 失败、取消、过期时的原因（原文）
  "expiresAt": "2026-11-25T15:18:11.000Z",
  "inventory": null                  // state 变成 authorized 时带上最新盘点
}
```

状态走向：`starting` →（拿到链接）`pending` →（贴回代码或回调地址后）`verifying` → `authorized` | `failed`；任何未结束的状态都可以 → `cancelled` | `expired`。结束状态在宿主里保留 10 分钟，之后 `status` 回 404。

### 贴回回调地址（`acceptsCallback`）

目前只有 chatgpt 的 `browser`：官方 `codex app-server` 给的授权链接的 `redirect_uri` 指向这台机器的 `http://127.0.0.1:<端口>/auth/callback`，官方登录进程在那里等。用户的浏览器在另一台机器上时这一跳落空，浏览器停在一个打不开的地址上。

- 面板在 `acceptsCallback: true` 且 `state: "pending"` 时可以收一段贴回的地址，发 `POST /login/submit { id, callbackUrl }`。
- 宿主只认：绝对地址、`http`、主机是 `localhost` / `127.0.0.1` / `[::1]`、端口和路径都和这次登录的 `redirect_uri` 相同。对上了就把**那一个请求**（路径 + 查询串）原样 GET 给本机回环上的官方进程，丢弃正文；只限定连上的时间，连上之后一直等它回话，直到这次登录结束（codex 要先跟 OpenAI 换好 token、存好才回这个请求，中途断开会让它存了 token 却发不出完成通知）；这期间 `state` 保持 `verifying`，不收新的贴回；官方进程回的跳转只跟仍在同一端口上的（codex 在那里 302 到自己的 `/success`，浏览器本来也会跟）。成败只看官方进程自己的完成通知，再以重新读到的账号为准。
- 回答 `200` 时 `login.state` 已是 `verifying`。之后轮询看到：
  - `authorized` / `failed`（`message` 是官方进程的原话）；
  - 或回到 `pending` 并带一句 `message`，可以再贴：「官方登录进程没有接受这个地址（HTTP 400）」（比如贴了旧的地址）、「本机上没有官方登录进程在等这个回调（连接被拒绝）」、「没能在限定时间内连上本机上等这个回调的官方登录进程」、「官方登录进程收下了这个地址，但还没有给出登录结果」（之后完成通知晚到仍然算数）。
- 拒绝时回 `400 BAD_REQUEST`，`message` 是下面之一，从不带贴回内容的任何部分：「贴回的不是这次登录的回调地址」「上一次贴回的地址还在等官方登录进程的结果」「官方登录进程已经给出这次登录的结果」「这次登录已经结束」「这次登录不接受贴回地址」「登录链接还没准备好」。
- 贴回的地址里有授权码，是秘密：宿主不记日志、不存、不回显，用完即丢。
- 端口转发着时回调会自己到达，不用贴；两条路谁先到算谁，之后再贴会被拒绝（「官方登录进程已经给出这次登录的结果」或「这次登录已经结束」）。已知的窄缝：浏览器自己的回调正被官方进程处理（换 token 中）时贴回同一个地址，官方进程处理完那一个就轮到贴回的这一个，授权码已用过，它报失败；宿主不为此去探官方进程的状态（那超出了原样转交）。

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
