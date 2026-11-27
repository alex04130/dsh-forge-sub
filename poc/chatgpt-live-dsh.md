# ChatGPT 常规登录路由经 DSH 的真账号实测（2026-11-27）

**结论：能用。** 文字回复、一次工具往返、带条目 id 的追问回放、三次中途停止、停止后再发、`/compact`，在 DSH 网页里都正常，没有一次报错或重试。
停止 3 次：每次点完约 0.15 秒输入框就能再用，到 chatgpt.com 的连接在 0.6 秒时已经关掉；停止没有被记成账号失败，也没有冷却。
插件这边发现一处小问题（响应头额度的写入节流比读数有效期长，见问题 1），不影响使用。有一块这次没测到：在最低档 Low 下，gpt-6-luna 一次推理也没出，所以加密推理项的回放与推理摘要都没碰到。

做法：只经 DSH 自己的网页界面（无头 Chromium，`poc/chatgpt-live-dsh.mjs`）和插件的 HTTP 路由。没有读凭据文件，没有自己连 OpenAI / ChatGPT，没有重启 DSH，没有点任何账号动作。
模型：`forge-chatgpt-codex / gpt-6-luna`（选择器里叫「GPT-6-Luna」；任务要求先试它，目录里标为快而便宜的一档，第一次就成了，没再换），推理等级选了选择器给出的最低一档 Low。
被测账号：「ChatGPT 3」（`87a23e3b32ff`，plus，池 codex，设为当前）。
证据在临时目录 `E=/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad/chatgpt-live/`（`shots/*.png`、`s*.json`、`state.json`），重启后可能被清掉。

## 0 基线（05:13）

- `dsh web`（pid 902388）RSS 499,264 kB，峰值 573,584 kB，对外 TCP 0 条。
- `/inventory`：ChatGPT 一栏有 4 个账号。池 codex 里两个：ChatGPT 3（置顶，5 小时窗口已用 0%，**每周已用 89%、剩 11%**，`live`，28.5 秒前读的，`cooldownUntil: null`，`quotaError: null`）；ChatGPT 4（不置顶，每周已用 16%）。另外两个是官方 codex 登录留下的只读账号（pool null）。
  ChatGPT 4 是 05:08 到 05:13 之间新登录进来的（05:08 读时还没有），不是我加的；是主人用「OAuth 登录」贴回登的（见第 9 节的更正）。
- `/models`：10 个模型，都来自 `catalog`（实时目录）：gpt-6.2-sol（上下文 500,000）、gpt-6.2-astra（272,000）、gpt-6.1-terra（500,000）、gpt-6.1-sol（500,000）、gpt-6-astra、gpt-6-sol、gpt-6-luna、gpt-5.6-sol、gpt-5.6-terra、gpt-5.6-luna（都是 272,000）。`maxOutput: null`，没有 gpt-5.5。`/describe` 没有告警，插件版本 2026.11.27。
- DSH 日志 23 行，只有 `[deepseek-account] request failed {path: '/auth-api/v0/users/current', status: 403, errorCode: 'network'}` 与 DeepSeek 模型列表行，没有 ChatGPT 或插件的行。
- 缺省模型：新会话屏「DeepSeek-V4.1-Flash，推理等级 High」；profile 配置 `provider=deepseek-account model=deepseek-flash reasoningEffort=high`。
- 证据：`E/s0-baseline.json`、`shots/s0-home.png`、`shots/probe.png`。

## 1 新会话与模型选择器

- DSH 里已经有昨天 Grok 测试的工作区 ws，没动它。经「选择工作区 → 添加工作区… → 编辑路径」按完整路径加了 `E/ws`（里面只有 `hello.txt`，内容 `marker: amber-fox-17`）。侧栏里现在有两个都叫 ws 的工作区。
- 选择器分三组，顺序：「DeepSeek 账号」（2 个）、「Grok（订阅）」（4 个）、「ChatGPT（常规登录）」。ChatGPT 一组的 10 个条目与 `/models` 同序同名（GPT-6.2-Sol … GPT-5.6-Luna，其中一个叫「GPT-6.1 Terra」不带连字符），没有徽标，也没有说明文字（`shots/s1-picker.png`）。
- 选了 GPT-6-Luna 之后，推理等级有 Low / Medium / High / Extra high / Max 五档，默认选中 Medium（`shots/s1-selected.png`、`E/s1-picker.json`）。选了 Low。

## 2 请求 A：只回一个词

- 提示词 `Reply with exactly one word: pineapple`。点发送后 0.12 秒 DSH 先显示自己的「上下文注入」行，1.19 秒出现 `pineapple`，1.29 秒这一轮结束。
- 「本轮用量」：7,673 tok；提供方 / 模型 `forge-chatgpt-codex/gpt-6-luna`；缓存命中 0%；未缓存输入 7,667，缓存读取 0，缓存写入 0；输出 6（其中推理 0）。页脚「1 轮 1 步 · 90 tok/s · 7.7K tok · 缓存命中 0%」。
- 没有思考块：这一步推理 token 是 0，输出里没有推理项。回放项只有一个 `message`（带 `msg_…` 条目 id 与 `phase: final_answer`）。
- 标题：先是兜底的「Reply with exactly one word:」，3.8 秒后换成模型给的「Pineapple」。标题请求走同一条路由同一个模型，事件日志里记的是 `reasoningEffort: "low"`、`maxTokens: 4096`（Grok 那次是 xhigh）。
- 证据：`shots/s2-A-usage.png`、`shots/s2-A-expanded.png`、`E/s2-A.json`。

## 3 请求 B：一次工具往返

- 提示词要求只用一次 read 读 `hello.txt`、一句话回答。访问模式「工作区内修改」，DSH 没有弹审批。
- 1.49 秒显示「正在准备调用 · 读取 hello.txt」→ 运行中 → 「已读取文件」，2.66 秒出现 `The marker is amber-fox-17.`，2.88 秒结束。回答正确。
- 两次模型请求：第一步 `finish=tool-calls`（一个 read 调用，回放项 `function_call`，`fc_…` 条目 id），第二步接着回答 `finish=stop`。
- 本轮 15,558 tok，缓存命中 97.3%（未缓存 422，缓存读取 15,104），输出 32（推理 0）。没有思考块。
- 证据：`shots/s3-B-expanded.png`、`shots/s3-B-usage.png`、`E/s3-B.json`。

## 4 请求 C：依赖前文的追问

- 问「第一次回答的那个词是什么」：1.16 秒答 `pineapple`，正确，没有报错。
- 回放的是前面各步的 `message`（带条目 id 与 `phase`）和 `function_call`；没有推理项可回放（见第 2 步）。
- 本轮 7,869 tok，缓存命中 97.7%（未缓存 183，缓存读取 7,680），输出 6。证据：`shots/s4-C-*.png`、`E/s4-C.json`。

## 5 停止系列（3 次，全部在流的途中停下）

提示词 `Count from 1 to 3000, one number per line, no other text. (round i)`；认「在流」是数这一次提示词之后出现的数字个数（≥ 60），每次都认出来了。

| 次 | 认出在流 | 点停止 | 输入框可用 | 停在 | 流中对外连接 | 停止后 0.6 秒 / 3 秒 |
|---|---|---|---|---|---|---|
| 1 | 4.07 秒 | +15 毫秒 | 0.14 秒 | 65 | `104.18.32.47:443 ESTABLISHED` | 0 / 0 |
| 2 | 3.64 秒 | +8 毫秒 | 0.15 秒 | 62 | 同上 | 0 / 0 |
| 3 | 3.18 秒 | +20 毫秒 | 0.15 秒 | 60 | 同上 | 0 / 0 |

- `104.18.32.47` 是本机解析 chatgpt.com 得到的 IPv4 之一。每次流中只有这 1 条对外连接。
- 每次停下后：停止按钮消失，发送按钮回来，输入框可编辑，没有转圈；这一轮标「已停止」，已经出来的数字留在对话里（`shots/s5-cancel-*-stopped.png`）。
- 会话日志：三轮都是 `{"kind":"aborted","reason":{"kind":"user"}}`；被停下的步没有 usage、没有 finish、没有回放项；没有 `assistant/attempt` 或 `llm/retry`。
- 账号：停完 `/inventory` 里 ChatGPT 3 `state: available`、`cooldownUntil: null`、`quotaError: null`；插件冷却表 `selection.json` 的 `cooldowns: []`。停止没有被当成失败。
- `dsh web` 进程（/proc）：

| 时点 | RSS（kB） | fd 总数 | socket fd | 对外 TCP |
|---|---|---|---|---|
| 系列前 | 427,256 | 42 | 11 | 0 |
| 刚结束 | 433,052 | 37 | 6 | 0 |
| 空闲 60 秒后 | 433,192 | 35 | 4 | 0 |

- 强制回收后的堆（`poc/dsh-heap.mjs`，系列前 `kill -USR1` 打开 inspector，最后一次读完让进程关掉它）：

| 时刻 | heapUsed | external | arrayBuffers | RSS | 活动句柄 |
|---|---|---|---|---|---|
| 系列前 | 254.80 MiB | 24.47 | 17.55 | 403.30 | 11 |
| 3 次停止后 | 255.50 | 24.47 | 17.55 | 404.63 | 11 |
| 第 6 步与 /compact 之后 | 256.34 | 24.47 | 17.55 | 405.48 | 11 |

  external 与 arrayBuffers 一字节没变，句柄数没变：没有扣住的响应体或连接。heapUsed 每段多 0.7–0.8 MiB，是会话自己多出来的内容（三轮提示词与已出文字、之后一轮问答和摘要）的量级；只停了 3 次，样本量看不出按次累积的慢泄漏，这一点仍以仓库里的压力测试为准。
- 证据：`E/s5-cancel.json`。

## 6 系列之后再发一条

- `Reply with exactly one word: done`：1.28 秒答 `done`，1.59 秒结束。历史里 3 条只到一半、没有回放项的回答没有造成问题。
- 本轮 8,357 tok，缓存命中 96.6%（未缓存 288，缓存读取 8,064），输出 5。证据：`shots/s6-after-*.png`、`E/s6-after.json`。

## 7 `/compact`

- 在测试会话里输入 `/compact`，弹出「指令 · 压缩 compact · 压缩以上对话内容」，回车即执行（`shots/s7-compact-typed.png`）。
- 对话里出现「compact · 已压缩 18 条历史记录（约 1415 tokens）」，没有报错（`shots/s7-compact-done.png`）。事件日志里 `compaction/start` 到 `compaction/summary` 用了 5.5 秒。
- 事件日志 `compaction/summary`：`provider: forge-chatgpt-codex`、`model: gpt-6-luna`、`maxTokens: 65536`（插件按契约丢掉，不发给后端）；用量未缓存 8,724、缓存 0、输出 244（其中推理 46）；原始输出只有一个 818 字的文字块，没有推理块。之后是 `compaction/end`，不带 `error`。
  补记（2026-11-27，查代码）：这不是适配器丢了推理。ChatGPT 的每个请求（有没有 `purpose` 都一样）都要带密文的推理（`include: ["reasoning.encrypted_content"]`），带密文的推理条目进的是 finish 的 `replayState`，不是内容块；只有模型给了推理摘要文字才有推理块，Low 档 46 个推理 token 没给摘要。DSH 的 `compaction/summary` 只存内容块、不存 `replayState`（摘要变成一条 user 消息，本来就不回放），所以在那里看不到密文推理。普通回合的 `assistant/message` 存着 `replayState`，下一步会原样回放（`tests/chatgpt-wire.test.mjs` 里有一条照这个形状的测试）。
- 摘要请求不进 DSH 页脚的 token 统计（压缩前后页脚都是 39.5K）。

## 8 事后检查

- `/inventory`（05:20:27）：ChatGPT 3 每周已用 89%、剩 11%，5 小时 0%，`cooldownUntil: null`，`quotaError: null`，状态可用。
  这一刻读数是 `stale`（80 秒前写的），同一次读取在后台去读了 `wham/usage`，进程随即有 2 条到 chatgpt.com 的连接，22 秒后已关，读数变成 `live`（同样 89% / 0%）。
- 读数确实来自响应头：ChatGPT 3 的读数时间跟着请求走（05:15:22 请求 A、05:17 停止系列、05:19:06 第 6 步），这几个时刻池里 ChatGPT 4 的读数都没动；5 小时窗口的重置时刻从基线的 10:12:35（还没开始计）变成 10:15:23（请求 A 那一刻开窗），之后 `wham/usage` 给出同一个重置时刻与同样的百分比。
- leader 接口（只读查询）：`pools/sessions` 里这个会话在 ChatGPT 3 上产出；`pools/current` 是 ChatGPT 3。各步回放项里的 `accountKey` 也都是 `87a23e3b32ff`；ChatGPT 4 的 5 小时窗口始终没开。没有换过号。
- `/describe`：告警为空。
- DSH 日志（基线之后到 99 行）：`[deepseek-account] request failed … 403 'network'` 13 次，DeepSeek 模型列表 1 行，以及我开关 inspector 留下的 `Debugger listening / attached / ending` 行。ChatGPT、插件、unhandled rejection、告警：0 行。
- 会话事件日志（只读解析）：8 个 `assistant/message`（各步路由都是 `forge-chatgpt-codex/gpt-6-luna`；finish：stop、tool-calls、stop、stop、被停 ×3、stop），1 个 `session/title-llm-request`，1 个 `compaction/summary`，重试 0。7 轮里 4 轮 `completed`、3 轮 `aborted(user)`。`E/s8-sessionlog.json`。
- 恢复缺省：先选回 DeepSeek-V4.1-Flash，再点 Off、点回 High。profile 配置恢复为 `provider=deepseek-account model=deepseek-flash reasoningEffort=high`，与基线一字不差；另开的新会话屏显示「DeepSeek-V4.1-Flash，推理等级 High」（`shots/s8-restore-verify.png`）。
- 归档：侧栏悬停测试会话「Pineapple」→「归档会话」，提示「会话已归档」（`shots/s8-archive-done.png`）。
- 留下的东西：
  - 侧栏里我加的工作区 ws（`E/ws`），以及它下面一个空白「新会话」（`session-1f8337f6…`，驱动打开首页时 DSH 自己建的）；新会话屏现在缺省落在这个工作区；
  - 已归档的测试会话（`session-8757f3c4…`），在 `~/.dsh/sessions/--tmp-…-chatgpt-live-ws--/` 下；
  - 插件 `selection.json` 里这个会话的选号游标；DSH 日志里的 inspector 行。

## 9 实测清单（契约 8.1）里这次能定的

- **目录（第 16 项）**：用插件自己的版本号 2026.11.27，plus 账号列出上面 10 个模型，没有 gpt-5.5，都是实时目录。gpt-6-luna 的档位是 Low / Medium / High / Extra high / Max，缺省 Medium（别的模型没点开看，免得多改一次缺省）。和 Codex 版本号列出的对照没做（要自己发请求，不允许）。
- **工具（第 17 项）**：不带 Codex 内部的 `x-openai-internal-codex-responses-lite` 头，一次工具往返正常（调用 → 执行 → 接着回答）。gpt-6-luna 在实时目录里是不是 lite、工具放在 `additional_tools` 还是顶层，经 DSH 看不到。
- **`reasoning.summary:"auto"`**：所有请求都被接受，没有 400。但插件只在目录行没说不支持时才发它，这一行怎么写经 DSH 看不到；而且 Low 档下 5 个完成的步推理都是 0，唯一有推理 token 的摘要请求（46）也没有推理块。所以「收不收」只能说没被拒，「出不出摘要」这次没看到。
- **回放**：`store:false` 下带 `msg_…`、`fc_…` 条目 id 与 `phase: final_answer` 回放，后端照收（C、第 6 步、`/compact` 前的每一步都带着）。加密推理项没有出现，没测到。
- **终止事件（第 21 项）**：完成的 5 步都是正常的 `stop` / `tool-calls`，没有出现会变成 `SERVER` / `STREAM_CLOSED` 重试的 `interrupted`。`end_turn:false` 插件不记，经 DSH 看不到。
- **用量与缓存**：各步「未缓存 + 缓存读取 + 输出」与 DSH 的合计一致；同一会话第二步起缓存命中 96.6–98.0%，首步与摘要请求 0%（前缀不同）。看起来合理。
- **额度头（第 18 项）**：响应头读数被采用，与之后的 `wham/usage` 一致（见第 8 步）。
- **429 / 用量上限（第 24 项）**：10 次请求里一次也没有，429 的原文与显示这次看不到。
- **令牌刷新（第 19 项）**：没有看到刷新的迹象（插件只在刷新失败时写日志，日志与 `/describe` 都没有相关内容）。没有强制刷新，定不了。
- **设备码（第 14 项）**：账号的 `auth` 是 `codex-device`，说明主人用设备码登录走通了；等待期间的 403/404 体与真实 `interval` 我没看到。
- **OAuth 贴回（第 15 项）**：这次的请求没有用到它（被测的 ChatGPT 3 是设备码登的）。更正（2026-11-27 补记）：原来把它列在下面「定不了的」里，不对——基线时池里的 ChatGPT 4 就是主人用「OAuth 登录」把回调地址贴回面板登进来的（`auth` 是 `codex-browser`），额度一直实时读得到（基线里每周已用 16%）。贴回这条路已经用真账号走通。

**这次定不了的**：令牌轮换与旧 refresh token 是否作废（第 19 项）；zstd 的 400 与换编码重发（第 20 项）；`codex.rate_limits` 会不会出现在 HTTP SSE 里（第 22 项，插件当心跳丢掉，经 DSH 看不到）；注销（第 23 项）；429 的真实正文；加密推理项回放与推理摘要（要更高的档位）；gpt-5.5 的顶层工具（目录里没有它）；其它模型的档位。

## 问题（按严重程度）

1. **低｜插件。** 响应头额度没变化时最多 60 秒写一次（`host/service.js` 的 `reportQuota`，`HEADER_QUOTA_WRITE_MS`），而 ChatGPT 读数的有效期按用量缩短：已用 ≥ 75% 只算 30 秒，≥ 90% 15 秒，≥ 99% 5 秒（`core/freshness.js`）。
   于是账号正在被用、响应头一直在来时，面板仍会把读数标成 `stale`（这次看到「80 秒前」），每次读 `/inventory` 又会为它另发一次 `wham/usage`（第 8 步看到的 2 条连接）。不影响推理与选号；要改就让「没变化时的写入间隔」不超过这个账号当前的有效期，或者没变化时只更新读数时间。
   **已改（2026-11-27）**：ChatGPT 的 `wham/usage` 后台最多每 5 分钟读一次，不论用量；响应头确认过的读数从确认那一刻起算新鲜（写盘照旧最多 60 秒一次）；面板点「刷新」照旧立刻读。见 README「ChatGPT 原生接入」。
2. **中｜DSH 的行为，不是插件的。** 选模型会改掉新会话的缺省：选 GPT-6-Luna 后档位显示成它自己的缺省 Medium，profile 配置变成 `forge-chatgpt-codex / gpt-6-luna`（选 Low 后带上 `low`）。已按 Grok 那次的办法恢复并核对。
3. **低｜DSH 的显示。** 被停下的 3 轮没有 usage；标题与摘要请求也不进页脚的 token 统计。DSH 显示的 39.5K tok 只是 5 个完成步的合计，上游实际收的更多。
4. **低｜测试覆盖。** 最低档 Low 下 gpt-6-luna 不出推理，加密推理项回放与摘要都没测到（见第 9 节）。
5. **信息｜驱动。** 第一次 `start` 在选工作区时超时：已有工作区时「选择工作区」先弹菜单，要先点「添加工作区…」。当时还没发请求，没有花额度；脚本已改。
6. **信息｜环境。** 测试开始前池 codex 里多了 ChatGPT 4。这次所有请求都落在设为当前的 ChatGPT 3 上；但 ChatGPT 3 若在出内容前失败，自动切换会把请求换到 ChatGPT 4（主人的另一个号），测这种情形前要先想好。

## 请求数、周额度与缺省模型

- 发给 ChatGPT 的模型请求一共 **10 次**（上限 16）：A 1、标题 1、B 2、C 1、停止 3（都在流中停下）、第 6 步 1、`/compact` 摘要 1。数法是会话事件日志里的 8 步 + 1 次标题 + 1 次摘要；没有失败，没有重试。
  目录与额度的读取（含插件因读数过期在后台读的 `wham/usage`）不是模型请求，不算在内。
- 全部用 gpt-6-luna，正文各步与标题请求都是 Low 档；摘要请求的档位事件日志没记。
- **ChatGPT 3 的周额度**：测试前已用 89%、剩 11%（05:12:35，`wham/usage`）；测试后已用 89%、剩 11%（05:20:27，`wham/usage`；其间响应头的读数也一直是 89%）。整数百分比上没有动。5 小时窗口 0% → 0%。
- **缺省模型已恢复**：profile 配置与基线一字不差（`deepseek-account / deepseek-flash / reasoningEffort: high`），另开的新会话屏显示原来的「DeepSeek-V4.1-Flash · High」。
