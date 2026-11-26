# Grok 订阅路由经 DSH 的真账号实测（2026-11-26）

**结论：能用。** 文字回复、一次工具往返、带推理项的追问、中途停止、停止后再发，在 DSH 网页里都正常。
停止 3 次：每次点完 0.1 秒内输入框就能再用，到 xAI 的连接随即关掉，`dsh web` 的 RSS 没有涨，账号没有被记冷却或失败。
插件本身没发现问题。问题出在两处：我的驱动脚本（第一轮取消系列一次也没停下来，6 个请求全部跑完）；DSH 的已知行为（选模型会改掉缺省模型，而且会丢掉推理等级）。

做法：只经 DSH 自己的网页界面（无头 Chromium，`poc/grok-live-dsh.mjs`）和插件的 HTTP 路由。没有读凭据文件，没有直接连 xAI，没有重启 DSH。
模型：`forge-grok / grok-4.7-build-fast`（选择器里叫「Grok 4.7 Fast」，目录里最便宜的一档），推理等级沿用缺省的 High。
证据都在临时目录 `E=/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad/grok-live/`（`shots/*.png`、`s*.json`、`state.json`），重启后可能被清掉。

## 0 基线（18:31–18:35）

- `dsh web`（pid 564580）RSS 488,388–488,776 kB，峰值 594,132 kB（测试前就有），对外 TCP 0 条。
- `/inventory`：Grok 一个账号，套餐 GrokPro，可用，每周窗口已用 0%，`cooldownUntil: null`，`quotaError: null`，读数 `stale`（已有 7.5 分钟）。
- `/models`：grok-4.7、grok-4.7-build-fast、grok-4.6、grok-4.5，都来自 `catalog`，上下文 256000，`maxOutput: null`。`/describe` 没有告警。
- DSH 日志 54 行，内容只有 `[deepseek-account] request failed {path: '/auth-api/v0/users/current', status: 403, errorCode: 'network'}` 和 DeepSeek 的模型列表行。
- 缺省模型：新会话屏显示「DeepSeek-V4.1-Flash，推理等级 High」；profile 配置里是 `provider=deepseek-account model=deepseek-flash reasoningEffort=high`。
- 证据：`E/s0-baseline.json`、`E/base-*.json`、`shots/s0-home.png`。

## 1 新会话与模型选择器

- DSH 一开始提示「无法创建默认工作区」。我经「选择工作区 → 编辑路径」选了空目录 `E/ws`，侧栏出现工作区 ws 和一个空白「新会话」（`shots/s1-ws-opened.png`）。
- 选择器分两组：「DeepSeek 账号」（DeepSeek-V4.1-Flash、DeepSeek-V4-Pro），「Grok（订阅）」（Grok 4.7、Grok 4.7 Fast、Grok 4.6、Grok 4.5）。Grok 这组没有徽标，也没有说明文字（`shots/s1-picker.png`）。
- 选了 Grok 4.7 Fast 之后，推理等级有 Extra High / High / Medium / Low 四档，默认选中 High（`shots/s1-selected.png`）。

## 2 请求 A：只回一个词

- 提示词 `Reply with exactly one word: pineapple`。点发送后 1.43 秒出现 `pineapple`，1.54 秒这一轮结束。
- 本轮用量 10,903 tok：提供方 / 模型 `forge-grok/grok-4.7-build-fast`，缓存命中 10.6%，未缓存输入 9,720，缓存读取 1,152，输出 31（其中推理 30）。
- 不显示费用，只显示 token。页脚是「1 轮 1 步 · 2067 tok/s · 10.9K tok · 缓存命中 11%」。
- 没有显示思考块：这一步上游给的推理摘要是空的，只有加密推理（292 字符），存进了 `replayState`。
- DSH 用同一条路由另发了一次生成标题的请求，标题是「Exact One-Word Reply Request」。
- 转录里没有异常。证据：`shots/s2-A-usage.png`、`E/s2-A.json`。

## 3 请求 B：一次工具往返

- 提示词要求只用一次 read 读 `hello.txt`，再用一句话回答。访问模式是「工作区内修改」，DSH 没有弹出审批。
- 1.22 秒显示工具调用「读取 hello.txt」（正在准备调用 → 运行中 → 已读取文件），2.27 秒出现回答 `The marker is blue-kite-42.`
- 这一轮是两次模型请求：第一步 `finish=tool-calls`，第二步接着回答。调用 id 形如 `call-<uuid>-0`。
- 两步都没有显示思考：摘要为空，只有加密推理，回放项都在。
- 本轮 22,192 tok，缓存命中 98%（未缓存输入 439，缓存读取 21,632），输出 121（其中推理 51）。
- 证据：`shots/s3-B-expanded.png`、`E/s3-B.json`。

## 4 请求 C：依赖前文的追问

- 问「第一次回答的那个词是什么」：1.37 秒答 `pineapple`，正确，没有报错。
- 前面几步的加密推理项都随历史回放了，上游照单收下。
- 本轮 11,253 tok，缓存命中 98.4%。证据：`shots/s4-C-*.png`、`E/s4-C.json`。

## 5 取消系列

**第一轮（作废）。** 驱动按「一行一个数字」的行数判断文字在流，可是 DSH 按 Markdown 渲染，单个换行显示成空格，所以一次也没认出来。
6 个请求（`Count from 1 to 3000…`）都完整跑完，每次 32–43 秒、约 8.1K 输出 token；等到要点「停止生成」时按钮已经没了。
这一轮测的是完整长输出，不是取消：RSS 从 493,804 kB 到 497,220 kB，空闲 60 秒后仍是 497,220 kB。证据：`E/s5-cancel-run1.json`、`shots/s5-run1-*.png`。

**第二轮（有效，3 次）。** 改成数「这一次的提示词之后」出现的数字个数（≥ 60）。预算只剩够 3 次，外加第 6 步和 1 次余量。
三次都在流的途中停下：

| 次 | 认出在流 | 点停止 | 停止后界面空闲 | 停在 | 流中对外连接 | 停止后 0.6 秒 / 3 秒 |
|---|---|---|---|---|---|---|
| 1 | 2.36 秒 | +10 毫秒 | ≤ 0.1 秒 | 71 | `104.18.29.234:443 ESTABLISHED` | 0 / 0 |
| 2 | 5.91 秒 | +11 毫秒 | ≤ 0.1 秒 | 68 | 同上 | 0 / 0 |
| 3 | 1.93 秒 | +5 毫秒 | ≤ 0.1 秒 | 65 | 同上 | 0 / 0 |

- `104.18.29.234` 是 `cli-chat-proxy.grok.com` 解析出来的 IPv4 之一。
- 每次停下后：输入框可编辑，发送按钮回来了，没有转圈；这一轮标「已停止」，已经出来的文字留在对话里。
- 被停下的那一轮没有「用量」按钮（`shots/s5-cancel-3-stopped.png`）。
- 会话日志：三轮的结束原因都是 `{"kind":"aborted","reason":{"kind":"user"}}`，没有重试，没有 `assistant/attempt`。
- 被停下的步没有 usage，也没有回放项，但已经到手的思考摘要和文字都保存了。
- `dsh web` 进程：

| 时点 | RSS（kB） | fd 总数 | socket fd |
|---|---|---|---|
| 系列前 | 498,544 | 34 | 10 |
| 刚结束 | 498,468 | 29 | 5 |
| 空闲 60 秒后 | 498,468 | 27 | 3 |

  对外 TCP 在系列前、刚结束、空闲 60 秒后都是 0。证据：`E/s5-cancel.json`、`shots/s5-cancel-*-clicked.png`、`shots/s5-cancel-*-stopped.png`。

## 6 系列之后再发一条

- `Reply with exactly one word: done`：1.44 秒答 `done`，正常。
- 这次显示了思考块「The user wants a single-word reply: done.」。
- 本轮 60,532 tok，缓存命中 99.7%。历史里那 3 条没有回放项、只到一半的回答没有造成问题。
- 证据：`shots/s6-after-*.png`、`E/s6-after.json`。

## 7 事后检查

- `/inventory`：每周窗口已用 0% → 1%（剩 99%），`cooldownUntil: null`，`quotaError: null`，状态可用，不要重新登录。插件的冷却表 `selection.json` 里 `cooldowns: []`。停止没有被当成失败。
- 读数的刷新时机：18:48:33 第一次读到的还是 13 分钟前的旧值（`stale`）。同一次读取在后台去刷新，那一刻进程有 4 条对外连接，20 秒内关掉。20 秒后再读才是 `live` 的 1%。
- DSH 日志（基线之后新增的部分）：`[deepseek-account] request failed {path: '/auth-api/v0/users/current', status: 403, errorCode: 'network'}` 11 次，DeepSeek 的模型列表行 2 次。
  没有插件或 Grok 的任何一行，没有 unhandled rejection，也没有告警。
- 恢复缺省：见下面「问题 2」。恢复后 profile 配置是 `provider=deepseek-account model=deepseek-flash reasoningEffort=high`，与基线一字不差。
  另开的新会话屏显示「DeepSeek-V4.1-Flash，推理等级 High」（`shots/s7-restore-verify.png`）。
- 归档：在侧栏悬停测试会话那一行，点「归档会话」，提示「会话已归档」（`shots/s7-archive-done.png`）。
- 留下的东西：
  - 侧栏的工作区 ws，以及一个空白「新会话」（`session-a07f9c48…`，是驱动打开首页时 DSH 自己建的）；
  - 已归档的测试会话（`session-dda4a88d…`，筛选「显示已归档」能看到），在磁盘上的 `~/.dsh/sessions/--tmp-…-grok-live-ws--/` 下；
  - 插件 `selection.json` 里这个会话的选号游标（最多留 500 个，会自然淘汰）。

## 8 待实测清单里，这次看得到的

- **目录**：这个 GrokPro 账号拿到 grok-4.7、grok-4.7-build-fast、grok-4.6、grok-4.5，上下文都是 256000。grok-4.7-build-fast 的推理档位是 Extra High / High / Medium / Low，缺省 High。行里的其它字段经 DSH 看不到。
- **客户端版本**：在插件现在的配置下 15 次请求都过了，没有 426。426 的原文这次看不到。
- **推理**（清单第 6 项）：
  - effort=high 时，每一步都有加密推理。
  - 推理摘要时有时无：14 步里 8 步带摘要文字（其中 2 步后来被停下），DSH 显示成思考块或「已完成分析」；其余为空，什么也不显示。
  - 带着这些推理项回放的追问（C、第 6 步）都被接受，回答正确。
- **缓存**（第 7 项）：缓存读取能报上来，命中率多在 98–99.7%。有一次几乎没命中（第 8 轮：未缓存 42,594、缓存读取 1,152），原因看不到。
- **事件**（第 10 项）：经 DSH 只看得到适配器转出来的块。推理按 2–4 段增量到达，文字逐段到达（数到 3000 那次 8000 段），工具调用以一个 tool-call 块到达。上游原始的事件名看不到。
- **错误、限流、响应头**（第 11、12 项）：这次没有出现任何错误，也没碰到 429 或额度用完。响应头经 DSH 看不到。

## 问题（按严重程度）

1. **中｜测试过程，我的驱动造成的。** 第一轮取消系列没停下来，6 个请求完整生成了约 48.5K 输出 token；后面的请求还要带着这些历史，输入也跟着变大。
   DSH 记到的整个会话约 343K token，每周额度从 0% 用到 1%。有效的取消只做了 3 次，不是 6 次。脚本已改，而且一次没点到停止就会中断系列。
2. **中｜DSH 的行为，不是插件的。** 在会话里选模型会改掉新会话的缺省模型：配置被改成 `provider=forge-grok model=grok-4.7-build-fast`，而且 `reasoningEffort` 整行没了。
   原因是从「模型」一页选模型时不带推理等级。点一个已经选中的推理等级，界面只关菜单、不保存。
   所以恢复时只把模型选回去不够，还得先点一个别的等级、再点回 High。`restore` 步骤就是这样做的。
3. **低｜DSH 的显示。** 被停下的那一轮没有 usage，DSH 的用量统计里不算它们，但上游其实已经收了输入、出了一部分输出。
4. **低｜信息。** 思考块是否出现取决于上游这一步给不给摘要，同一模型、同一档位会变；不影响回放。

插件这边没有发现需要改的问题。

## 请求数与缺省模型

- 发给 Grok 的模型请求一共 **15 次**（上限 16）。数法是会话日志里的 14 步加 1 次标题：
  A 1、标题 1、B 2、C 1、第一轮取消系列 6（都跑完了）、第二轮 3（都停下了）、第 6 步 1。
  没有失败重试。目录与额度的读取不是模型请求，不算在内。
- 全部用的 grok-4.7-build-fast。
- **缺省模型已恢复**：profile 配置与基线完全一致（含 `reasoningEffort: high`），另开的新会话屏显示原来的「DeepSeek-V4.1-Flash · High」。

## 复核更正（另一个代理对照会话事件日志、截图和插件接口核对后）

上文有几处说过头了，以这里为准：

- **推理等级**：正文各步是 High，但 DSH 自动生成标题的那 1 次请求是 `reasoningEffort: "xhigh"`、`maxTokens: 4096`，走的也是 Grok 这条路由。它和 3 次被停下的请求都不计入 DSH 显示的 343K token，所以 DSH 显示的用量偏低。
- **缓存命中**：「多在 98–99.7%」不对。11 个有用量的步里，只有 5 步在 97.8% 以上；第一步 10.6%；长输出之后的几步是 57.9%、70.1%、77.2%、84.2%，一步是 2.6%。前缀确实命中了，上一轮约 8K 的回答没进缓存属正常。
- **加密推理**：完成的 11 步都带回了 `encrypted_content`；被停下的 3 步没有（也没有用量和结束标记）。
- **请求 C 的回放**：DSH 不记录请求体，「加密推理项被回放并被上游接受」是从没有报错、缓存命中 98.4% 推出来的，不是直接看到的。
- **两个时间**：「停止后 0.1 秒内空闲」「对外连接 0.6 秒后消失」的测法撑不起这两个数字。能确定的是：点停止后第一次采样时，界面已空闲，对外连接已是 0 条。
- **第 6 步的思考块**：截图里看不到，证据只有流内时间线和事件日志里那段 41 字符的推理。
- **内存**：停止前后的读数是真的（498,544 → 498,468 → 498,468 kB），但只停了 3 次、每次很短，这个样本量看不出按次累积的泄漏。有分量的现场证据是：每次停止后，到上游的那条连接确实关了。基线到第二轮之前涨过约 10 MB（完整长输出期间），事后回落到 413–426 MB。
- **驱动文件头**里的运行顺序漏写了第一轮那 6 次没停住、完整跑完的请求。

留在用户 DSH 里的东西：一个指向临时目录的工作区 `ws`、它下面一个空白「新会话」、一个已归档的测试会话、插件 `selection.json` 里这个会话的选号游标；Grok 周额度从 0% 用到 1%。
