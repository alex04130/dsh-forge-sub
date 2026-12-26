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
  "attributedTo": null,           // 归到哪个小人名下显示：opencode 是下面名单的头一个，其余 null（留给只认一个的老读者）
  "attributedMascots": [],        // 归到哪几个小人名下显示（小人 id，照 `MASCOTS` 的次序）：opencode 如 ["whale", "fox"]，从不为空；有自己小人的一家是 []
  "state": "available",           // available | blocked | unknown
  "reason": null,                 // state 不是 available 时的一句原因（原文）
  "availableCount": 1,
  "accounts": [ Account ],
  "aggregate": Aggregate,
  "pools": [ Pool ],              // 这一家的账号池；没有池的供应商是 []（目前 chatgpt 与 kimi 有）
  "autoSwitch": false,            // 这一家的「主动换号」（自动切换）开关；总是布尔值，没设过是 false。见下面「主动换号」
  "routeStatus": { "route": "forge-kimi", "state": "unavailable", "reason": "载不到 DSH 的 pi 包（…）" },
                                  // 只有 kimi（route "forge-kimi"）、opencode（route "forge-opencode"）与 claude（route "forge-claude"）带：插件自己的路由此刻能不能用。state：loading（载入中，不是出错）| available | unavailable（带 reason，宿主的原话）。
                                  // claude 只在订阅桥开着（配置 bridge.claude.enabled，缺省 false）时带：桥关着 forge-claude 不登记，这一家没有这个字段。
                                  // claude 的 loading 是官方 Agent SDK 还在载入；unavailable 的 reason 是 SDK 载不到、自查不过的原因（同一句也进 describe() 的告警，见第 1 节末）。
                                  // 面板只在 unavailable 时在这一家详情页的账号卡上面写一句红字「<route> 不可用：<reason>」；宿主读不到时不带这个字段，面板不下结论
  "login": {
    "methods": [ { "id": "oauth", "label": "登录", "kind": "oauth" }, { "id": "token", "label": "长期 token", "kind": "token" } ],
    "canAdd": true                // 能不能再加账号
  }
}
```

**「主动换号」`autoSwitch`**（原型「调度」区的叫法）：每家一个，经 `POST /providers/auto-switch`（第 2 节）改；宿主总给布尔值，没设过的一家是 `false`（主人 2026-12-05：「自动切换默认是关，但是可以打开」）。打开之后插件真正做的事，各家不同：

| 供应商 | 打开时 | 关着时 |
|---|---|---|
| kimi | key 池的全局切号：请求遇到**明确的额度用尽**时，把池的 `current` 换成下一把可用的 key（所有会话一起），记一条 `by: "auto"`、`reason: "quota-exhausted"` 的切号记录；出内容之前用尽的，这一次请求换到那一把重发。限速、上游忙、key 被拒、服务端与连接出错都不换 | 额度用尽只给那把 key 记冷却，当前 key 不变，这一次请求照实失败 |
| claude（只在订阅桥开着时有作用，见 `routeStatus`） | forge-claude 的全局切号：每个请求都从这一家的当前号（`pinned` 的那一个）起步。当前号**整号额度明确用尽**（5 小时、周额度、超额用完）时，把当前号换成下一个号（所有会话的下一步一起落到新号上），记一条 `by: "auto"`、`reason: "quota-exhausted"`、`pool: null` 的切号记录；出内容之前用尽的，这一次请求在新号上重建重发；出内容之后用尽的不重发。**只挡一个模型**的额度用尽（按模型分项的周额度一类）不动当前号，出内容之前的这一次落到下一个号重发。当前号只因额度不能用（额度冷却，或新鲜读数里不分项的 5 小时窗口用尽）时，请求落到排序里的下一个号。限流、上游忙、登录失效、服务端与连接出错都不换号、不记冷却，这一次请求也不换别的号重发 | 只用当前号：额度用尽记冷却，当前号不变，这一次请求照实失败。没有当前号（没设、或设的那个停用了）时两种情形一样：forge-claude 的请求都失败，不替人挑一个号 |
| grok、chatgpt | 选号引擎（只对插件原生登录的号，API key 账号不走插件的路由；只对 `rotation: "auto"` 的池与没有池的一家）：一次请求在出内容之前遇到**明确的额度用尽**时，换同一个池里（没有池就是这一家）的另一个账号重发这一次；`current` 不变。限速、上游忙、登录失效、服务端与连接出错都不换，这一次请求照实失败（登录失效照旧记冷却、标出来） | 额度用尽只记冷却，这一次请求照实失败 |
| 别家 | 插件自己的路由都不看它（只影响 `ctx.forgeSubscription` 的 `acquire`） | 同左 |

claude 的开关同样经 `POST /providers/auto-switch`（`{ provider: "claude", enabled }`，第 2 节），没有另外的路由；盘点里 claude 一家的 `autoSwitch` 就是它。

grok、chatgpt 开关两种情形下都还有一条老规矩：在冷却的号（额度用尽、登录失效）被之后的请求跳过，落到池里别的号上（`current` 不动）；照 dsh-forge 的设计 `docs/design/02-subscription.md` §4.1、§4.2 重做选号时再改。限速、服务端与连接出错不记冷却，DSH 对同一步的重试不因它落到别的号上。

面板只在它真改变插件行为的地方画这个开关：kimi、grok、chatgpt，而且这一家有照它换号的账号（kimi 的 key；grok、chatgpt 不在 `rotation: "none"` 池里、`origin` 不是 `credential` 的号），画在这一家详情页的账号下面；开关旁边一句话写明它在这一家做什么。grok、chatgpt 的那句话分开写两件事：开着时额度用尽这一次换号重发；开关两种情形都一样的上面那条老规矩（额度用尽或登录失效、还在冷却的号，之后的请求跳过它，用别的号）。盘点里的 `autoSwitch` 不是布尔值时写「查不到」，不画成关着的开关。

### Pool（账号池）

一家之内登录方式不同、走不同 DSH 模型路由的几组账号。只列这家此刻用得上的池（有登录方式进它、或已经有账号在里面的）。

```jsonc
{
  "id": "codex",                       // chatgpt：codex（常规登录）| siwc（Sign in with ChatGPT，实验性，眼下不会出现）；kimi：key（API key 号池）
  "name": "ChatGPT（常规登录）",        // 面板与盘点里的池名；不是 DSH 模型选择器里的路由显示名（那个一律是 forge-<系列>，如 forge-chatgpt）
  "route": "forge-chatgpt-codex",      // DSH 里的模型路由
  "rotation": "auto",                  // auto：照这家的 autoSwitch 换号；none：从不自动换号，只用 current 那一个
  "experimental": true,                // 只在为 true 时出现（siwc）
  "current": "9cbfbaef0bb9"            // 这个池「设为当前」的账号（置顶且启用的恰好那一个）；没有就是 null
}
```

- `rotation: "none"` 的池旁边要写明「这个池不自动换号」：只要这个池里有账号就写，哪怕它是这家唯一有账号的池（面板这时也按池分组，给它一个小标题）；`current` 为 null 时，这个池的路由报「还没有设为当前的账号」，直到有人点「设为当前」。
- 账号属于哪个池看 Account 的 `pool`。有池的一家，每个账号都在某个池里（chatgpt 经官方 codex 登录、不在任何池里的旧账号 2026-11-27 退役；kimi 的每把 API key 都在 `key` 池里，池由家推出，账号记录里不另写）。万一盘点里有账号不在列出的池里，面板不分组、照盘点的顺序把账号全画出来，一个也不藏。
- kimi 只有一个池 `key`（`name` 是「Kimi（key 池）」，路由 `forge-kimi`，在 DSH 模型选择器里叫 `forge-kimi`），`rotation: "auto"`：面板不分组、不画池的小标题，「当前」照这个池的 `current`。
- opencode 同样只有一个池 `key`（路由 `forge-opencode`，`rotation: "auto"`），规矩与 kimi 的相同。
- kimi 的 key 池 `current` 为 null、池里却有启用的 key 时（刚发现两把 key、取消了当前、停用了当前的那一把），forge-kimi 每个请求都失败（「还没有设为当前的 key」），额度读数却照样好看：面板在这一家的页上（opencode 同样，路由名换成 forge-opencode）总额度下面、账号卡上面写一句红字「没有当前 key：forge-kimi 的请求都会失败，选一把点「设为当前」」，主页的 Kimi 卡多一条红字提醒「没有当前 key」。`current` 读不出来（不是 null 也不是字符串）时不下这个结论；key 全停用时也不写（没有能设为当前的）。「取消当前」照旧列着、不另加确认：宿主有意让它停下这条路由，红字随后就出来。
- kimi 开着「主动换号」（`autoSwitch: true`）、池的 `current`（启用的那一把）只因额度不能用——`cooldowns[]` 里有还没到点的 `reason: "QUOTA_EXCEEDED"`（关着时记下、之后才打开），或新鲜读数显示用尽（`state: "blocked"`）——时，请求落到排序里的下一把，`current` 不动、不记切号（把当前 key 也换走留到以后）。「当前」徽章还在这一把上，面板在同一处写一句警示色的「当前 key 额度用尽：冷却到 HH:MM 之前，请求落到下一把；当前 key 不动」（只是读数显示用尽时不写时刻）。关着时不写（请求照实失败，路由的消息写明）。

小人与供应商的对应：`whale`→deepseek（并带上 opencode）、`kimi`→kimi、`gpt`→chatgpt、`xiaoke`→claude、`gemini`→agy、`grok`→grok；`fox`（GLM）没有自己的供应商。

没有自己小人的一家（现在只有 opencode）的额度归到哪几个小人名下，由宿主照它在 forge-opencode 上**启用着的模型**的大系列算出来，放在 `attributedMascots`：deepseek→`whale`、kimi→`kimi`、gpt→`gpt`、claude→`xiaoke`、gemini→`gemini`、glm→`fox`、grok→`grok`；qwen、minimax、mimo、other 没有小人。系列照实际模型（`actualModel`）算，人加的模型也算。这张对应只有 `core/models.js` 的 `FAMILY_MASCOTS` 一处，面板照宿主给的画。

- 退回 `["whale"]`：启用着的模型没有一个有小人、模型目录此刻读不出（路由载入中或不可用）、或这一家一个账号都没有。额度不会因此从面板上消失。
- 每次读盘点时现算，只看手上已有的目录，不为它联网：模型启停之后下一次 `GET /inventory` 就是新的。
- 同一家出现在几个小人名下时，是同一份额度画了几处：每一处都写明「同一份 OpenCode 额度，也显示在 … 名下」；账号数、额度只在各自那张卡里写，不跨小人相加。`providers[]` 里它始终只有一项，`availableCount` 也只算一次。
- 面板：有自己供应商的小人，自己那家在前、归来的在后；没有自己供应商的（`fox`），汇总卡的大字、圆点与提醒照归来的那一家；自己那家还没有账号、归来的已有账号时，大卡、汇总卡、气泡同样只画归来的，详情页仍两家都画（加账号的入口在那里）。只有名下一个账号都没有的写「未接入」；连归来的都没有的 `fox`，主页不画它的汇总卡。
- 写操作带回的名单把 opencode 换到别的小人名下时（加头一把 key、移除最后一把），开着的详情页跟到名单的头一个小人；原来那一页还有别的已接入的一家、又没有「已保存」要写时不跟。

登录方式 `login.methods[]`：每一项是 `{ id, label, kind, pool?, experimental? }`。

- `id`：发起登录时 `/login/start` 的 `method`（`api-key` 不走登录，走 `/credentials/set`）。
- `label`：宿主给的缺省说法（中文），保留给别的读者；面板的按钮名按 `kind` 从自己的词典取。
- `kind`：这种方式的种类，总是下面四个之一。面板一种方式一个按钮，都摆在这一家的工具栏上，不再有「新登录」一个按钮加对话框里的分段切换。
  一家之内 `kind` 不重复。

  | `kind` | 是什么 | 按钮 |
  |---|---|---|
  | `oauth` | 浏览器授权：跳回本机，或授权页给一段代码贴回 | 「OAuth 登录」 |
  | `device` | 设备码：打开链接、输入或确认一段码，插件自己轮询（ChatGPT、Grok 的原生登录） | 「设备码登录」 |
  | `token` | 长期 token | 「长期 token」 |
  | `api-key` | 在面板里填 API key | 「添加 API key」 |

- `pool`：这种方式登录的账号进哪个池（Pool 的 `id`）；没有池的供应商不带。chatgpt 的两种都是 `codex`。
- `experimental`：只在为 `true` 时出现，面板在这种方式的按钮名后标「（实验性）」。宿主只给声明了实验性登录的一家带它，眼下没有这样的一家。

| 供应商 | `id` → `kind` |
|---|---|
| chatgpt | `codex-browser` → `oauth`（「OAuth 登录」，排在前面、是主按钮：插件原生的浏览器授权，浏览器最后停在打不开的 `http://localhost:1455/auth/callback?…`，把地址贴回，见第 3 节「贴回回调地址」）、`codex-device` → `device`（「设备码登录」：插件原生，链接 + 码，插件自己轮询）。两种都 `pool: "codex"`，凭据只进 DSH 凭据库。经官方 `codex app-server` 的 `browser`、`device` 已经没有了（插件不再运行 `codex`） |
| claude | `oauth` → `oauth`（链接 + 贴回代码）、`token` → `token`（长期 token：读额度的接口读不到；订阅桥开着时，forge-claude 请求带回的额度事件给它窗口，见 Account 的 `fetchedAt`） |
| agy | `oauth` → `oauth`（Google 链接 + 贴回授权码） |
| grok | `device` → `device`（插件原生的设备码登录：链接 + 码，插件自己轮询；凭据只进 DSH 凭据库） |
| opencode / kimi / deepseek / grok | `api-key` → `api-key` |

Kimi 与 DeepSeek 只用 API key：加账号的入口只有 `api-key`。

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
- `scope` 是 `null` 或一个名字（如 `fable`、`Gemini Models`、Kimi 的 `code`）。面板把它写在窗口名前面；Antigravity 的两个池例外，照归档版把池名和窗口写在一起：`Gemini Models` 写成「Gemini 5h」「Gemini 周」，`Claude and GPT models` 写成「Claude + GPT-OSS 5h（共享）」「Claude + GPT-OSS 周（共享）」（见 `规划笔记/sub/owner-decisions.md`）。账号自己的窗口里，没有 scope 时这个字段可能缺省而不是 `null`，两种写法等价。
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
  "origin": "default",                 // default（官方工具的缺省登录）| managed（面板加的，含插件原生登录的 grok、chatgpt 账号）| credential（DSH 凭据库里的 key）
  "needsLogin": false,                 // 官方工具（或原生接入的服务端）说这个账号没登录或登录失效
  "auth": "oauth",                     // 这个账号是怎么登录的（登录方式的 id）：oauth | token | device | codex-browser | codex-device | api-key | null（不知道）
  "pool": null,                        // 所在的账号池（Pool 的 id，例如 "codex"、"key"）；没有池的供应商是 null
  "windows": [ { "kind": "5h", "scope": null, "usedPercent": 12, "remainingPercent": 88, "resetsAt": "…", "status": null } ],
  "balances": { "CNY": { "total": 12.5, "granted": 2.5, "toppedUp": 10 } },   // 没有时为 null
  "multiplier": 1,
  "cooldownUntil": null,               // ISO；在冷却就有值
  "quotaSource": "live",               // live | stale | unavailable
  "quotaError": null,                  // 读不到时的原因（原文）
  "quotaErrorCode": null,
  "ageMs": 2100,                       // 读数年龄；没有读数时 null
  "actions": ["refresh", "pin", "disable", "rename", "relogin", "remove"],  // 这个账号此刻能做的动作；面板只渲染这里列出的
  "usingOverage": true                 // 只有 claude 的账号可能带，而且只在为 true 时出现（不带就是没在用超额，不写 false）
}
```

窗口可以多带一个 `fetchedAt`：`{ "kind": "weekly", "scope": null, "usedPercent": 40, …, "fetchedAt": 1764081791000 }`（毫秒 epoch）。眼下只有 claude 的长期 token 账号会有：它的窗口只来自 forge-claude 请求带回的额度事件，一次事件只说它那几个窗口；没提到的、以前事件留下的窗口照旧列着，带上它自己读到的时刻（过了 `resetsAt` 的去掉）。窗口带 `fetchedAt` 时，这一条的读数年龄按它算，不按账号的 `ageMs`；不带的窗口年龄就是 `ageMs`。

`actions` 里可能出现的值：`refresh`、`pin` / `unpin`、`enable` / `disable`、`rename`、`relogin`（走 `/login/start`，带 `accountId`）、`set-key`（走 `/credentials/set`，带 `accountId`，换掉这把 key）、`clear-cooldown`（走 `/cooldown/clear`）、`remove`。`rotation: "none"` 的池与 kimi、opencode 的 key 池里，停用的账号没有 `pin`（这两种池只用当前号，停用的号设为当前也不算当前号）。

**chatgpt 的账号**都是插件原生常规登录的（`pool: "codex"`，`auth` 是 `codex-browser` 或 `codex-device`）：跑模型（路由 `forge-chatgpt-codex`），额度来自 `wham/usage` 与每次推理的响应头；`pinned` 就是这个池的「当前」。以后 SIWC 的账号是 `pool: "siwc"`。
以前经官方 `codex app-server` 登录、`pool: null` 的「只读旧账号」2026-11-27 退役：宿主加载时就把还留着的这种记录拿掉，盘点里不会再有（面板也不再有「只读」那枚徽章）。

**kimi 的账号**都是 API key（`origin: "credential"`，`auth: "api-key"`，`pool: "key"`），一把 key 一个账号，最多六把；`pinned` 就是 key 池的「当前」。面板新加的 key 起名「Kimi <n>」（n 从这一家现有的账号数加一往后数，跳过已经用掉的名字，如「Kimi 2」）；以前发现时起的名字（可能就是凭据引用名，如 `KIMI_CODING_API_KEY`）照原样给。第一把 key 进空池时成为 `current`（切号记录 `by: "login"`）；加载时池里只有一把启用的 key、没有当前、这个池从没有过切号记录，就把它设为当前（`by: "auto"`、`reason: "only-key"`），之后不再做，有人取消了当前也不会被设回去。

**opencode 的账号**同 kimi（`origin: "credential"`，`auth: "api-key"`，`pool: "key"`），新加的起名「OpenCode <n>」。额度窗口的 `kind` 是 `5h`、`weekly`、`monthly`（上游叫 `rolling` 的就是 5 小时窗口）。

chatgpt 的额度读数：`ageMs` 与 `quotaSource` 按最近一次真实读数算——`wham/usage` 读到的，或推理响应头 `x-codex-*` 确认过的（值没有明显变化时宿主不写盘，但确认的时刻照样算）。宿主后台读 `wham/usage` 最多每 5 分钟一次（读数过了 5 分钟、有人读盘点时才读），`/refresh` 立刻读。

**claude 的 `usingOverage`、`blocked` 与窗口。** `usingOverage: true`：Claude 的额度事件说这个号此刻在用超额（套餐窗口用尽之后接着按超额计费），而且还算数——没过事件说的那个用尽窗口的重置时刻（没给重置时刻的，只在读数证据的时限之内算）。这时窗口照实显示（可能就是 0% 剩余），面板另写「在用超额」，不当成这个号不能用：forge-claude 选号时，在用超额的号的窗口用尽不算排除它的证据。超额也用完时是明确的额度错误，照「主动换号」那张表处理。
盘点里账号的 `state` 与 `windows` 照读数算，任何窗口读到用尽都可能让它是 `blocked`；**forge-claude 选号不照 `blocked`**（主人 2026-12-11：「除了周额度，5小时排除就排除吧」）：请求之前只有新鲜读数里**不分项的 5 小时窗口**用尽才排除这个号；不分项的周额度、按模型分项的周额度、别的产品面、月度与认不出的窗口读到用尽都照常试，由明确的额度错误与它记下的冷却管着。所以 claude 的号显示 `blocked`、窗口是周额度用尽时，forge-claude 照样会用它；面板写 claude 的 `blocked` 时不要写成「不会再用这个号」。

「查不到」的表达：窗口的 `usedPercent` / `remainingPercent` 为 `null` 表示这条读不到，面板画空条、不写百分比；`quotaSource: "unavailable"` 时 `windows` 可能为空，`quotaError` 给原因。**读不到不等于剩余 0%。**

### 告警 `GET /describe` 的 `warnings`

`GET /models` 里的一行模型是 `{ id, label, series, subSeries?, contextWindow, maxOutput, source, enabled }`，`source` 是 `catalog`、`local`（人加的）或 `fallback`（线上读不到时用的内置表）。这些是目录原来的值，人设的参数不改它们，在顶层的 `modelSettings` 里。每一行另带：

- `family`：大系列的代号（小写，全部见 `core/models.js` 的 `FAMILIES`），认不出是 `other`。`familyMascot`：这个大系列的小人（没有是 null），`GET /usage` 的行同样带。
- `actualModel`：归到的实际模型；没有映射就是 `id`。参数按它存、按它取。
- `efforts`：真实的推理档，从低到高（字符串数组），不知道是空的；`defaultEffort`：缺省档，没有是 null。
- `supports`：`{ label, contextWindow, effort, maxOutput, temperature, prompt }`，各是布尔值：这几样设了在这一行的路由上管不管用。false 的不画控件。chatgpt 的线上不收温度与输出上限；opencode 的温度只有线上清单写明收的才是 true（清单读不到时全是 false），kimi 查不到收不收、一律 false；false 的设了也不会发；没有本模块路由的家全是 false。`label` 是显示名与「归到」：参数照办的四条路由（forge-chatgpt-codex、forge-opencode、forge-kimi、forge-grok）是 true；订阅桥（forge-claude）只照办启停，全是 false。
- `custom`：是不是人加的。目录里也有它时，各样真实值以目录为准，加的时候填的上下文不再算数。人加的 kimi 模型 `maxOutput` 是 null（查不到）。
- `training: true`：发给它的内容会被拿去训练（OpenCode 的几个）。照列、缺省启用；别的行没有这个字段。

顶层另带 `modelSettings`：`{ "<实际模型>": { label?, contextWindow?, defaultEffort?, maxOutput?, temperature?, prompt? } }`，只有设过的、合法的。

opencode 的行另带（别的家来源给了才有）：

- `supportsTemperature`：收不收温度，线上清单写明收才是 true。
- `monthlyUsage`：每月额度（美元），`{ "go": 200, "go-plus": 400, "go-teams": 205 }` 原样；线上清单没有它时不带，照「查不到」写，不写成 0。

那一家的一栏另带 `addable`：线上有、DSH 这一版的 pi 还不认识、可以手动加的模型 `[{ id, label, series, contextWindow, maxOutput, efforts, monthlyUsage }]`。线上清单读不到时那一栏是 `state: "unknown"`，`reason` 写明，`models` 是内置表，不带 `addable`。

写模型设置的几条（失败回 400 `BAD_REQUEST`，写明哪一项不对，什么也不改）。前三条连同启停回整份新目录 `models`（与 `GET /models` 同形）：

| 路由 | 请求体 | 返回 |
|---|---|---|
| `POST /models/settings` | `{ model, patch }`，`model` 是实际模型；`patch` 里给了的项才动，`null` 是清掉那一项 | `{ ok, model, models }` |
| `POST /models/mapping` | `{ provider, request, model }`，`model` 是 `null` 或与 `request` 相同是恢复同名 | `{ ok, provider, request, model, models }` |
| `POST /models/custom` | `{ provider, model, contextWindow? }` 加（kimi 的 `contextWindow` 必填），`{ provider, model, remove: true }` 删 | `{ ok, provider, model, removed, models }` |
| `POST /models/enable` `disable` | `{ provider, model }`，或一批 `{ targets: [{ provider, model }] }`（至多 500 个，一次写盘，有一个不合法就一个也不改） | `{ ok, provider, model, enabled, models }`；一批的是 `{ ok, targets, enabled, models }` |

- 各项的范围：`label` 至多 80 字；`contextWindow` 整数、不小于 65537（DSH 的压缩再小就跑不动）；`maxOutput` 正整数（与上下文联动，见下一条）；`temperature` 0～2；`prompt` 至多 20000 字；`defaultEffort` 是一个档的名字，那条路由上的模型没有这一档时不管用、照目录的缺省。
- 上下文与输出上限的联动：DSH 的压缩把输出上限整份算作预留，还要留 65536，剩下的才是对话能用的。所以这两样设了任何一样，真正生效的输出上限是 `min(设的或目录的, (生效的上下文 − 65536) 的一半)`，不剩了就当没设。存下的、`modelSettings` 里回的仍是人设的原数；页面的滑块不画超过这个数的档（最右一档仍是目录的真实值，意思是不设）。
- 映射只决定归哪一行、用哪份参数，发给供应商的名字不变。
- 人加的模型：grok、chatgpt、kimi 的名字随便填；opencode 只能加那一栏 `addable` 里有的，线上清单读不到时加不了。别的家回 `ACTION_UNSUPPORTED`。删掉时它的映射与停用记录一并删，参数留着（按实际模型存，别家可能在用）。
- 初始提示词经 DSH 的系统提示词段落加进去，原样，不替换 `{{…}}`。温度不进 DSH 的会话日志。

**用量 `GET /usage?days=1|7|30`**：`{ since, days, from, rows }`。`since` 是开始记的时刻（ISO），一次都没记过是 null；`from` 是从哪一天算起（本机的日期，含今天）；别的 `days` 回 400。一行是一个「路由 / 模型」：`{ route, model, provider, actualModel, family, familyMascot, calls, failed, noUsage, input, output, cacheRead, cacheWrite, reasoning }`。

- DSH 里所有路由都记，`provider` 认不出是 null。
- `calls` 是发出去的次数，DSH 自己的重试各算一次；`failed` 是其中出错的，人取消的不算。
- `noUsage` 是没出错（正常结束或人取消的）、但上游没报 token 的次数；输入、输出、缓存读写全是 0 也算没报。等于 `calls` 减 `failed`、几项 token 又都是 0 时，token 写「查不到」，不写 0。

`GET /describe` 回插件的说明（`name`、`version`、各家 `capabilities`、`autoSwitch` 等），其中 `warnings` 是给人看的几句（字符串数组，原文）。forge-claude 在订阅桥开着时可能加两句：SDK 载不到、自查不过时「forge-claude 不可用：<原因>」（与 claude 一家 `routeStatus` 的 `reason` 同一个原因）；DSH 进程的环境里关了 SDK 的工具清单预送时，一句以「forge-claude：DSH 进程的环境里设了 …」开头、说明后果与去掉那个变量的话。读它出错时是一句「forge-claude 的状态读不到（…）」。桥关着时没有这几句。forge-kimi、forge-opencode 的同类告警各以自己的路由名开头。

## 2. 刷新与账号动作

| 路由 | 请求体 | 返回 |
|---|---|---|
| `POST /refresh` | `{ provider?, accountId? }` | `{ ok, refreshed, skipped, failures, inventory }` |
| `POST /accounts/pin` `unpin` `enable` `disable` `remove` | `{ accountId, provider? }` | `{ ok, accountId, inventory }`；`remove` 能注销的原生账号另带 `revoke` |
| `POST /accounts/rename` | `{ accountId, label }` | 同上 |
| `POST /cooldown/clear` | `{ accountId, provider? }` | `{ ok, cleared, inventory }` |
| `POST /providers/auto-switch` | `{ provider, enabled }` | `{ ok, provider, autoSwitch, inventory }` |
| `POST /settings/auto-switch` | `{ enabled }` | `{ ok, autoSwitchAll, inventory }` |

`settings/auto-switch` 是「允许自动换号」的总闸，缺省开。盘点顶层的 `autoSwitchAll` 是它，每一家的 `autoSwitchOwn` 是本家开关自己的值，`autoSwitch` 是生效的值：总闸开着而且本家开着才是 true。总闸关上不动各家的开关。

`providers/auto-switch` 打开或关上这一家的「主动换号」（第 1 节 Provider 的 `autoSwitch`；claude 的也是这一条）；`enabled` 不是布尔值回 400 `BAD_REQUEST`，不认识的供应商回 404 `UNKNOWN_PROVIDER`。面板的开关显示的是这一家自己存的值 `autoSwitchOwn`；总闸 `autoSwitchAll` 关着时照样显示、照样能改，旁边写一句「「允许自动换号」关着，现在不会换。」。点开关时立刻显示要改成的样子、转为忙，宿主回答后换上带回的盘点；失败就退回原来的样子，把 `message` 写在开关下面。

`remove` 对面板加的账号会连同它的登录目录一起删掉；缺省账号（`origin: "default"`）只是从面板里隐藏，不动官方工具的登录。

`pin`（「设为当前」）只取消同一家、**同一个池**里别的账号的置顶（没有池的供应商整家一组，和以前一样），并记一条切号记录（`by: "panel"`）。`rotation: "none"` 的池与 kimi 的 key 池里停用的账号不能设为当前（400 `ACTION_UNSUPPORTED`，key 池的原话是「这把 key 已停用：先启用它，再设为当前」）；leader 的 `setCurrent` 也一样。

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
  "method": "codex-device",
  "accountId": null,                 // 新增账号在成功之前为 null
  "state": "pending",                // starting | pending | verifying | authorized | failed | cancelled | expired
  "url": "https://auth.openai.com/codex/device",   // 要在浏览器里打开的链接；还没拿到时没有这个字段
  "userCode": "2D9Y-GOCOH",          // 设备码；只有设备码方式有
  "needsCode": false,                // true：授权后页面会给一段代码，要贴回面板（/login/submit 带 code）
  "acceptsCallback": false,          // true：授权后浏览器会被带到一个本机回环地址（chatgpt 的 localhost:1455）；浏览器停在打不开的页面时，
                                     //       把地址栏里的完整地址贴回（/login/submit 带 callbackUrl）。结束后为 false
  "message": null,                   // 失败、取消、过期时的原因（原文）；pending 时也可能有（上一次贴回没被收下、可以再贴）
  "hint": "打开链接、输入设备码并同意。",  // 等待这种登录时给用户看的一句说明（由登录方式声明）；没有就不带这个字段
  "pool": "codex",                   // 这次登录的账号进哪个池；没有池的供应商不带
  "expiresAt": "2026-11-25T15:18:11.000Z",
  "inventory": null                  // state 变成 authorized 时带上最新盘点
}
```

状态走向：`starting` →（拿到链接）`pending` →（贴回代码或回调地址后）`verifying` → `authorized` | `failed`；任何未结束的状态都可以 → `cancelled` | `expired`。结束状态在宿主里保留 10 分钟，之后 `status` 回 404。

`hint` 目前只有 chatgpt 的两种：`codex-browser`「在任何一台电脑的浏览器里打开链接、登录并同意；浏览器最后停在打不开的 http://localhost:1455/auth/callback?… 页面时，把地址栏里的整段地址贴回这里。」，`codex-device`「打开链接、输入设备码并同意。」。面板现在**不画** `hint`：登录弹窗里不放解释性的句子（主人的界面规矩，`规划笔记/sub/prototype-spec.md` 第 288 行一带；`tools/panel-harness` 有一条规则检查这一点），要贴什么由输入框的占位文字说。宿主照旧在视图里带 `hint`，面板改主意时不用改宿主。
设备码不写「输码后没反应就去 ChatGPT 设置 → 安全里打开设备码登录」：主人 2026-11-27 定不写，没开设备码登录的账号，OpenAI 的验证页自己会拦下并说明（这是 `chatgpt-native-wire.md` 第 4.1 节第 5 步原来的建议，已作废）。15 分钟截止时的 `message` 也只说发生了什么：「设备码已过期：15 分钟内没有完成授权」。

设备码轮询时服务端回 403 / 404 一律算「还在等」（照 Codex），不看体里的码。

**重新登录核对身份（chatgpt）。** 带 `accountId` 的登录登进来的必须是同一个人（比 `chatgpt_account_id` 与 `chatgpt_user_id`）。不是就 `failed`，`message` 是「登录的是另一个 ChatGPT 账号或工作区，没有覆盖这个账号的凭据；要添加它，请用「登录」新增账号」，原账号的凭据不动。不带 `accountId` 的新登录，登进来的人在这个池里已经有账号时，并进那个账号（`authorized` 的 `accountId` 是那个已有账号的），不登记第二个。新登录进一个池、池里没有别的启用账号时，它成为这个池的 `current`。

### 贴回回调地址（`acceptsCallback`）——chatgpt `codex-browser`

插件原生的浏览器授权：授权链接的 `redirect_uri` 固定是 `http://localhost:1455/auth/callback`，**本机不监听**。用户在任何一台电脑的浏览器里同意之后，浏览器停在这个打不开的地址上，把地址栏里的整段地址贴回。

- 面板在 `acceptsCallback: true` 且 `state: "pending"` 时收一段贴回的东西，发 `POST /login/submit { id, callbackUrl }`（`needsCode` 恒为 false，`{ id, code }` 会被拒）。认四种写法：完整地址（主机 `localhost` / `127.0.0.1` / `[::1]`，端口 1455，路径 `/auth/callback`）、它的查询串（`code=…&state=…`）、`code#state`、光授权码。
- 驱动先核 `state`，再看授权页有没有报错，再取授权码，然后自己去 OpenAI 换令牌。回答 200 时 `login.state` 已是 `verifying`；之后轮询看到 `authorized` / `failed`，或回到 `pending` 并带一句 `message`（可以再贴）：换令牌暂时失败（断网、5xx）、或只贴了光授权码而被拒时都是这样。授权码已失效或已用过（贴的是带 `state` 的地址）就直接 `failed`。
- 拒绝时回 `400 BAD_REQUEST`，`message` 是下面之一，从不带贴回内容的任何部分：「贴回的内容是空的」「贴回的不是这次登录的回调地址」「贴回的是授权页本身的地址：请先在浏览器里完成授权，再贴回最后停下的那一页的地址」「这不是这次登录的回调地址（state 对不上，可能来自另一次登录）」「贴回的地址里没有授权码」「贴回的授权码格式不对」「上一次贴回的地址还在处理，等它的结果」「这次登录已经结束」「这次登录不接受贴回地址」「登录链接还没准备好」。
- `state` 对上、授权页报了错（比如用户点了不授权）：这次登录 `failed`，`message` 是「在授权页选择了不授权」或「ChatGPT 拒绝了这次登录（<错误码>）」。
- 这次登录 10 分钟内没贴回就 `failed`（「登录已过期：10 分钟内没有贴回地址，请重新发起登录」）。
- 贴回的地址里有授权码，是秘密：宿主不记日志、不存、不回显，用完即丢。

### 贴回回调地址——经官方登录进程转交（已去掉）

以前经官方 `codex app-server` 的 `browser` 登录时，宿主把贴回的地址原样转给官方登录进程在本机回环上监听的端口（`providers/runtime/login.js` 的 `codexLogin`、`relayLoopback`）。2026-11-27 随经官方 codex 登录的旧账号一起去掉了；眼下收 `callbackUrl` 的只有上面 chatgpt 的 `codex-browser`。别的方式的登录收到 `callbackUrl` 回 400「这次登录不接受贴回地址」。

面板轮询 `status`：未结束时每 1.5 秒一次。

### API key

| 路由 | 请求体 | 返回 |
|---|---|---|
| `POST /credentials/set` | `{ provider, value, accountId? }` | `{ ok, accountId, inventory }` |
| `POST /credentials/unset` | `{ accountId }` | `{ ok, inventory }` |

密钥写进 DSH 凭据库，面板和状态文件里都不保存；任何路由都不回显它。不带 `accountId` 是新增（opencode、kimi 可以有多把；kimi 最多六把，放满了 `canAdd` 为 false）。

## 4. 账号池与 leader 接口

进程内服务（`ctx.forgeSubscription`）有同名的三个方法 `currentAccount`、`setCurrent`、`sessionsByAccount`：`sessionsByAccount` 与下面的路由相同，另两个是给 Forge 的接缝（README「给 Forge 的接缝」），参数相同，回答多了号的别名与能不能用；leader 程序用进程内的，面板用路由。没有「额度用尽时自动换下一个」的方法：kimi 的 key 池与 claude 在「主动换号」打开时自己换当前号（第 1 节），不经这里。切号记录 `GET /switches` 与此刻表 `GET /bridge/sessions`（下面）是面板的路由；进程内的 `switches`、`servingSessions` 属接缝，形状不同。

| 路由 | 请求体 | 返回 |
|---|---|---|
| `POST /pools/current` | `{ provider, pool }` | `{ ok, provider, pool, current: { accountId, label, email, enabled } \| null }` |
| `POST /pools/set-current` | `{ provider, pool, accountId, by? }` | `{ ok, provider, pool, from, current, inventory }` |
| `POST /pools/sessions` | `{ provider?, pool?, accountId? }` | `{ ok, sessions: [ { sessionId, provider, pool, accountId, model } ] }` |

- 没有池的供应商 `pool` 省略或为 null（整家一组）；**有池的供应商（chatgpt、kimi）必须给 `pool`**（kimi 是 `"key"`），省略或 null 回 400 `BAD_REQUEST`——每个池各有自己的当前号，不说是哪个池就不知道要查、要设的是哪一个。给了不认识的池也回 400 `BAD_REQUEST`。
- `set-current`：账号必须就在这个池里（不然 400「这个账号不在这个池里」）；`by` 是 `"leader"` 或 `"panel"`（进程内缺省 `leader`，经路由缺省 `panel`），记进切号记录；`from` 是之前的当前账号（没有是 null）。对整个池立即生效：在跑的会话下一步就用新号。与 `/accounts/pin` 是同一个动作，这里另外核对池。
- `sessions`：哪个会话最近在哪个账号上产出过内容，最近的在前，最多 500 条；是「最近一次」，不是「此刻正在跑」。给了 `pool` 就必须给 `provider`。
- 切号记录存在状态文件 `accounts.json` 的 `switches` 里（`{ at, by, provider, pool, from, to, reason? }`，`at` 是毫秒），只留最近 200 条；这几个路由不回显它，读它用 `GET /switches`。`by` 是 `panel`、`leader`、`login`（新登录、新 key 进空池时自动设为当前）或 `auto`（只由本模块自己写：kimi key 池额度用尽时自动换，`reason: "quota-exhausted"`；加载时给唯一的一把 key 设为当前，`reason: "only-key"`；claude 见下面）。`reason` 只在 `by: "auto"` 时有。
- 选号接口（只在进程内）：`ctx.forgeSubscription` 的 `failBeforeOutput`、`failAfterOutput`、`commit`、`release` 只认它自己的 `acquire` 给出去的绑定；插件模型路由的绑定（含不换号的池）外面碰不到，给别的 id 回 `NOT_FOUND`（`release` 对已经放掉的绑定什么也不做）。`reportFailure` 的 `provider` 写路由名（`forge-grok`、`forge-chatgpt-codex`）也按它所属的那一家记——以前写路由名记下的冷却对不上任何账号，现在会真的冷却那个号，这是有意的；不换号的池里的号记不下。

### 切号记录 `GET /switches`

只读，给面板的「最近切号」。没有请求体，回答 `{ "switches": [ Switch ] }`：盘上留存的全部记录（最多 200 条），各家都在一张表里，**旧的在前**，不缓存。`ctx.forgeSubscription.switches` 是给 Forge 的接缝，形状不同。

```jsonc
{
  "at": "2026-11-25T14:38:11.000Z",                       // 切号的时刻；盘上的值读不出来时为 null
  "by": "auto",                                           // panel | leader | login | auto；读不出来时为 null
  "provider": "kimi",
  "pool": "key",                                          // 池；没有池的供应商、以及这一家有池之前记的旧记录是 null
  "from": { "accountId": "5d0e7a91c2f4", "label": "KIMI_CODING_API_KEY" },   // 之前的当前号；之前没有当前号是 null
  "to": { "accountId": "b83f16e0a7d2", "label": "Kimi 2" },
  "reason": "quota-exhausted"                             // 只在 by 为 auto 时有：quota-exhausted | only-key | only-account
}
```

- **claude 的两种 `auto` 记录**（只在订阅桥开着时写，`pool` 是 `null`）：`quota-exhausted`——「主动换号」开着、当前号整号额度明确用尽，当前号换到下一个号（第 1 节那张表）；`only-account`——这一家没有当前号、只有一个启用的账号、又从没有过 claude 的切号记录、人也没有取消过 claude 的当前号时，宿主给这个唯一的号设为当前（发现账号之后、Claude 登录成功之后各看一次）。人取消当前号（取消置顶、停用、移除当前号）之后不再这样设回去。

- `label` 是账号**现在**的名字（照账号记录，可能就是以前发现时起的引用名）；账号已经移除了是 `null`，宿主不拿引用名或别的什么去补。回答里没有 key。
- 盘上形状不对、画不出来的条目（不是对象、没有 `provider` 或 `to`）不交出；别的字段读不出来的照样交出、那一项写 `null`。
- 面板在有 key 池的两家（kimi、opencode）的页上画「最近切号」（有账号、有这一家的记录时），「模型与提供商」页的「全局设置」里各家合在一起、每条前面写是哪一家（没有记录写「还没有记录」）：最近 10 条，新的在上；每条写本地时刻（月-日 时:分）、「从 → 到」（照 `label`；`from` 为 null 写「无」，`label` 为 null 写「已移除」）、原因。原因只有五种字样：「额度用尽」（`auto` + `quota-exhausted`）、「手动」（`panel` 或 `leader` 指定）、「新 key」（`login`）、「唯一的 key」（`auto` + `only-key`）、「唯一的账号」（`auto` + `only-account`，只有 claude）；认不出来的原因、读不出来的时刻写「查不到」。打开页面时读一次，之后盘点每换一次（写操作之后、每分钟的重读）再读一次；还没读到写「读取中…」，读不到写宿主的原话并给「重试」（之前读到的照旧列着）。

### 此刻表 `GET /bridge/sessions`

只读，给面板的「此刻在跑」（哪个账号此刻在跑哪个 forge-claude 会话）。没有请求体，回答：

```jsonc
{
  "scope": "this-process",          // 总是这个值：只含回答这个请求的 DSH 进程；别的 DSH 进程（同一个状态目录）里的会话不在里面
  "sessions": [ ServingRow ]        // 宿主不排序；没有会话是 []
}
```

```jsonc
{
  "sessionId": "9a1c…",             // DSH 的会话 id
  "route": "forge-claude",
  "provider": "claude",
  "pool": null,                     // claude 不分池
  "model": "claude-sonnet-5-5",
  "accountId": "9cbfbaef0bb9",      // 这个会话此刻挂在哪个账号上
  "kind": "bridge",                 // 总是 bridge（订阅桥的会话）
  "state": "streaming",             // streaming（正在出内容）| suspended（等 DSH 执行工具调用）| idle（这一步答完，原生还留着等下一步）
  "since": 1764081791000,           // 毫秒 epoch：这个会话在这个账号上起原生的时刻
  "lastRebuild": { "reason": "head:accountId/seeded", "at": 1764081791000 }
                                    // 最近一次（重）起原生的原因与时刻（毫秒）：reason 是桥的短代码「<为什么重建>/<怎么起的>」，前半如 no-session、head:accountId（换了号）、
                                    // head:model、prefix、resend，后半是 fresh | seeded | c-resume；不保证只有这几种，面板认不出就原样写。没有记过就不带
}
```

- 行只有桥在这个账号上交出过内容、原生还活着的会话；原生关了（回收、切号关掉闲着的、会话删了）行就没了。这不是「最近在哪个账号上」——那个是 `POST /pools/sessions`。
- 订阅桥关着（`bridge.claude.enabled` 为 false，缺省）、或桥开着还没有会话：`{ "scope": "this-process", "sessions": [] }`，状态 200，不是错误。
- 和 `GET /switches` 一样（仅 owner，挂在 `/api/subscription/` 下），`ctx.forgeSubscription.servingSessions` 是给 Forge 的接缝，形状不同；不缓存（`cache-control: no-store`）。
- 面板显示时写明只含这个 DSH 进程；空表写「这个 DSH 进程里此刻没有」，不写成「不在跑」。

## 5. 素材 `GET /assets/<文件名>`

小人图片，带长缓存。文件名：`thumb-char-<id>.png`（160px 缩略图）、`closed-char-<id>.png`（拖动时的闭眼图）、`idle-char-<id>.webp`（160px 待机动图）、`idle-char-<id>-512.webp`（512px 待机动图，大卡立绘用）。`<id>` ∈ `whale kimi gpt xiaoke gemini fox grok`。

### 「模型与提供商」页怎样用这些接口

- 打开页面读一次 `GET /models`，各家启用的账号变了（登录、加 key、停用）再读一次，不轮询；`GET /usage` 在「统计」标签打开、换时间段时读。每一次写都采用回答里带的整份 `models`；写是一个接一个发的。
- 「模型」标签把 `actualModel` 相同的几行合成一行，参数只有一份；真实的上下文与输出上限取几家里最大的（宿主按各家自己的真实值夹）。滑块最右一档就是真实值，拨到那里（或拨到目录的缺省思考档）发 `null`，也就是不设。查不到真实值的画「查不到」，在编辑框里填数。`supports` 里为 false 的不画控件，`efforts` 为空的不画思考强度；只有一档、缺省就是它时写出那一档，不画滑块。
- 开关一次把这个模型在各家（走本模块路由的）一起开或关（`targets`）；只想动一家，在「提供商」标签的那一家里动。`enforcedOn` 为空的一家只读，写明为什么。几家的 `supports.label` 都是 false 的模型（只在订阅桥上的 Claude）不能点开编辑，那几行也没有「参数归到」，只有开关。
- 存的时候先显示目标值、控件不能再动；失败退回，宿主的 `message` 写在那一行下面。拨完马上离开页面照样存，失败的原话留在两个页面共用的提示里。
- 统计里一组的 token 合计是 0（一次都没报过）写「查不到」；报了一部分的写出合计，另写「N 次没报 token」（收起的系列行上也写）；缓存命中 = `cacheRead / (input + cacheRead + cacheWrite)`。
- 两页互跳用宿主的 `layout.selectPanel`（另外注入，拿不到就不画跳转的按钮）。

## 6. 只在浏览器里的状态

浮动小人的开关与位置存在 `localStorage`（键 `forge-subscription.float.v1`，`{ enabled: [id…], pos: { id: { x, y } } }`，缺省只开 `whale`），不经过宿主。
