# 模型桥设计提案 v3：把 Claude、ChatGPT、Antigravity 的官方 runtime 接成 DSH 模型

<!-- v3，2026-11-26。v1 原文保存在 model-bridge-v1.md；v1、v2 的挑错意见和处置记录在 model-bridge-review.md。 -->

## 摘要（15 行）

1. **现在能做的：** Claude 订阅模型做 DSH 的工具模型（第 1 期）。核心做法：桥从不复用原生转写，凡是对不上，就按 DSH 当前的历史重建原生会话。
2. 回合中途的裁剪和摘要、回合中途改模型/档位/工具表、绕到别的模型再回来、DSH 重启、分叉、落在结束块上的中止，全部走「重建」这一条路。
3. **重建时 Claude CLI 会加原生行，模型看得到、DSH 不记：** 历史以工具结果结尾时加 `isMeta`「Continue from where you left off.」（官方续跑开关，实测）；以工具结果加一条用户消息结尾时加一条助手行「No response requested.」（评审补测一次）。ChatGPT 的 inject 加空 input 续跑不加话，但只在持久 thread 上实测过，桥用的临时 thread 上未测（P-X1）。
4. **重建频率由 DSH 的压力越线决定：** 每次越线，DSH 先把表面上所有超过 8192 字符的工具结果裁短，包括原生早已原样收到的，所以每次越线就是一次重建。缺省档案下模拟〔推断〕：结果 30 KB 时第 16 步首次重建，随后间隔缩到 2 步，稳定后约每 5 步一次；10 KB 时约每 9 步一次。只裁剪的那些重建以工具结果结尾，都带续跑话。
5. Claude 每次重建多一次进程启动和一次整段缓存写入；ChatGPT 每次多一次不走缓存的整段输入。
6. **ChatGPT 能做（第 2 期）：** 「本次采样结束」看 `rawResponse/completed`（9/9 实测在回答前到达）。代价是第二个实验接口；它只在 `thread/start` 新开的 thread 上有，所以从不 resume。每步一个调用；挂起时不插话，改走重建；信号没到有运行时守卫。
7. **做不了或暂不做：** Antigravity 仍挡在 G1、G2 后面；图片；主路径上逐请求的 `temperature`/`stop`/`maxTokens`；ChatGPT 的并行调用。
8. **去不掉的原生附加内容：** Claude CLI 的 cwd、日期、模型身份、token 预算、账号邮箱提醒（模型会读到并就此推理）、上面两种原生行、输出超长时的恢复提示；Codex 的 skills 说明。
9. **资源：** Claude 每个活会话一个约 210 MB 的 CLI 进程；辅助请求另起临时进程，计入同一上限，但不会挤掉它所服务的会话。ChatGPT 每个账号一个进程，空闲 thread 约 3 MB，长历史 thread 的大小没量过。
10. **防泄露：** 显式迭代器加 signal 监听；除正常 done 之外的任何结束都关掉原生；收尾每步有时限；压力测试走 DSH 真实的 llm 包装层。
11. v1 的 30 条意见：改设计 23 条，新证据解决 6 条，接受限制 1 条（8.1、8.2）。第二版的 20 条新意见逐条处置见 8.3。
12. **主人要拍板 6 件（第 9 节）：** D1 续跑话；D2 ChatGPT 的两个实验接口；D3 去不掉的原生附加内容；D4 agy；D5 置顶何时生效；D6 大工具结果按原样投递还是预先裁剪。
13. 建议 D1 接受、D6 按原样。若 D1 不接受，D6 就得选预先裁剪，否则长读码循环跨过阈值后每几步就要用户发一句话；预先裁剪把它降到约每 47 步一次，代价是模型看到的大结果比 DSH 自己的模型少。
14. **开工前（第 0 步）：** P-C1（多结果续跑、续跑采样里调工具、重建时 CLI 追加的全部行、生产模型、max_tokens 时挂着的调用）、P-C2（35 分钟挂起）、P-D1（真实 200k 窗口下录 DSH 请求，数越线与重建）。ChatGPT 另有 P-X1、P-X4。
15. **仍未验证（第 10 节）：** DSH 是否每次提前结束都 abort signal；根 ctx 能否收到 `session/disposed`；「No response requested.」是否进了模型输入；sonnet/opus 上的种入；Codex 内部重试时的 raw 事件；agy 的一切。

---

## 依据与标记

**依据**

- **v1 与评审：** `docs/design/model-bridge-v1.md`（v1 原文），`docs/design/model-bridge-review.md`（seam 视角 13 条、evidence 视角 17 条）。
- **DSH 步循环事实表：** `规划笔记/sub/dsh-step-loop.md`，读源码整理，没有运行 DSH。下文凡写「事实表 §x」的，行号都出自它。我另外亲手核对了三处：
  - `core/agent-loop/src/agent.ts:484-488`：先 `throwIfAborted` 再 `push`，循环结束后再查一次；
  - `llm/llm/src/index.ts:1111-1137`：`await iterator.next()`，不和 signal 赛跑，`finally` 里 `return()`；
  - `compaction/compaction-basic/src/region.ts:136-155`：保留尾部，切点前挪到工具配对平衡处。
- **第二轮评审后另读的 DSH 源码**（行号都是克隆版）：
  - `compaction-basic/src/index.ts:320-326`（溢出触发：先裁剪，再以 retain 0 摘要）、`:343-381`（压力触发：越线才裁剪，裁完低于阈值就不摘要）；`config.ts:26-36`（`modelPolicies` 没有窗口字段）；
  - `compaction-tool-result-pruner/src/index.ts:136-183`（每次裁剪表面上全部超限结果，同一 id 原地替换）、`config.ts:7`（裁剪标记）；
  - 安装版 `dsh-base/cordis.patch.yml:435-438`（spill-policy `maxInlineTokens 12500`）、`:446-451`（裁剪器 8192 / 4096 / 1024）；
  - `token-meter/src/index.ts:57-61,163-176`（最近一次调用的 usage 当压力基线）；
  - `agent-loop/src/runtime-context.ts:57-66`、`agent.ts:455-509`（摘要后重新放入运行时上下文；中止时的中断消息保留 `replayState`、不含工具调用）；
  - `system-prompt/src/index.ts:842-859`（摘要后中途 system 换成空 system）；
  - `compaction-basic/src/summarizer.ts:150-160`、`auto-review/src/index.ts:680-691`（辅助请求带 `sessionId`）；`auto-review/src/index.ts:740-762`（每个工具执行各审一次）；`agent-loop/src/constants.ts:6`（并行上限 10）；
  - `subagent-fork-in-process/src/index.ts:40-80`（子会话只种父会话已完成的回合）；
  - `llm/llm/src/index.ts:1100-1137`（包装层）、`types.ts:163-169`（finish 种类）。
- **安装版与克隆版：** 事实表实测 337 个包的 `src/` 完全一致，安装版 `lib/` 抽查四处也一致。第二轮我又对 compaction-basic、裁剪器、token-meter、agent-loop、llm 五个包做了 `diff -rq`，`src/` 一致。所以本文不区分两者；没有发现安装版与源码不同的地方。
- **频率模拟：** `<scratch>/seam-v3/prune_sim3.py`（我写的，沿用 seam 评审 `<scratch>/seam-v2/prune_sim.py` 的模型，加了「预先裁剪」和「去掉裁剪器」两种策略）。模型是推断，不是测量。
- **评审补测：** `<scratch>/bridge-probe-v2/verify/out-{ab,c,c2}.json`（haiku/low，5 次采样）。我读了这三个日志。
- **新探针：**
  - `poc/bridge-claude-v2.md`（脚本 `bridge-claude-v2.mjs`）：18 次采样，haiku/low；
  - `poc/bridge-codex-v2.md`（脚本 `bridge-codex-v2.mjs`）：27 次采样，gpt-6-luna/low。
- **旧探针：** `poc/bridge-claude.md`、`bridge-codex.md`、`bridge-agy.md`、`FINDINGS.md`；评审的补测在 `<scratch>/bridge-challenge-evidence/`。
- 探针报告里的〔实测〕和〔读〕（包括 CLI 内嵌 JS 和 `sdk.d.ts` 的行号）沿用报告自己的标注，我读了报告全文，但没有重跑探针。
- **其它：** `规划笔记/sub/dsh-llm-seam.md`、`规划笔记/sub/grok-memory-leak-postmortem.md`。
- **现有代码（只读）：**
  - `host/service.js`：`acquire` 953-966、`acquireNative` 973-986、`native` 1003-1035；
  - `core/selection.js`：`begin` 277-312、`onFailureBeforeOutput` 319-334、`commit` 350-368；
  - `providers/runtime/claude-sdk.js:27-40`（`claudeChildEnv`）；
  - `providers/runtime/codex-appserver.js`；
  - `providers/grok/adapter.js`（本仓库防泄露适配器的样板）。

**证据标记**

- 〔实测〕在本机跑过、亲眼看到。
- 〔读〕读过源码那一行（DSH 源码、CLI 内嵌 JS、本仓库代码）。
- 〔声明〕类型声明、schema、文档或 changelog 里写的，没跑过。
- 〔未测〕谁也没验证过。
- 〔推断〕我的推理。

**范围**

只含 claude、chatgpt、agy 三家官方 runtime。grok 走开源重写的普通适配器，key 型几家走 DSH 自带路由，都不在本文。

---

## 1. 结论先行

### 1.1 与 v1 的根本不同

| | v1 | 本设计 |
|---|---|---|
| 对不上时 | 按各家能力截断、修补、迁移、分叉原生会话，做不到再重建 | **一律按 DSH 当前历史新开原生会话并种入**。从不截断、改写或续用原生自己写的转写，也不用 `forkSession`、`resumeSessionAt`、`thread/resume`、`thread/fork`、`thread/revert` |
| 以工具结果结尾的历史 | 三家都没验证，验证前报错 | Claude：官方续跑开关，代价是一句固定提示（D1）。ChatGPT：inject 加空 input，持久 thread 上实测不加话，临时 thread 待 P-X1。agy：本来就只能文字重建 |
| 回合中途改写前缀 | 没考虑 | 就是重建；频率按压力越线计，代价写清楚（4.2）；大结果怎样投递由 D6 定 |
| ChatGPT 采样结束 | `thread/tokenUsage/updated`（会死锁） | `rawResponse/completed` |
| 落盘登记 | `sessions.json` 记原生 id、账本 | 不落盘。重启后全部冷启动，按 DSH 历史重建 |
| 辅助请求 | 不落盘的原生会话加 store 种入（SDK 禁止） | 把历史写成一段文字，一次调用，不用 store |
| 收尾 | 生成器 `finally` | 显式迭代器，signal 监听是立即收尾的那条路 |

这样做的理由：DSH 在回合中途也会改写前缀，而且在长工具循环里很常见：每次压力越线都会裁短已经交给原生的大结果（4.2）。既然重建是常规路径，就只保留一条重建路径，把它做对、做便宜。多条「保住缓存」的修补路径各有各的未验证点（评审 evidence #9–#11），全部删掉。

### 1.2 三家各自能做到什么程度

| | Claude（Agent SDK 0.3.332） | ChatGPT（codex app-server 0.172.0） | Antigravity（agy acp 1.5.18） |
|---|---|---|---|
| **工具桥** | 进程内 MCP 提供 DSH 工具。挂起 130 s〔实测〕、420 s〔实测，评审补测〕后同一回合照常继续 | 直连函数模式下挂起 130 s、420 s 后继续〔实测〕。每次采样只出一个调用（3 种提示词、6 次工具采样）〔实测〕 | MCP 调用硬上限 3 分钟〔实测〕。调用严格串行〔实测〕。内置工具去不掉〔实测，日志〕；能否逐次拒绝〔未测〕 |
| **采样结束信号** | `message_stop`（`stop_reason:'tool_use'`）〔实测〕 | `rawResponse/completed`，在 `item/tool/call` 之后 0.5–26 ms、回答之前到达，9/9〔实测〕 | MCP `tools/call` 到达即结束本步（一次只一个）〔实测〕 |
| **以工具结果结尾续跑** | `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1`，加一句 `isMeta` 提示，4/4 用上了种入的结果〔实测〕；两个结果倒序的续跑 1/1 也全用上，续跑采样里还调成了一次 DSH 工具〔实测，评审补测 `verify/out-ab.json`〕。只推 tool_result 不行：模型重跑了工具〔实测〕 | inject 到 `function_call_output` 后发 `turn/start {input:[]}`，不加任何条目〔实测，持久 thread〕；临时 thread 上〔未测，P-X1〕 | 不适用：只能把整段历史写成文字 |
| **以工具结果加用户消息结尾** | 不设续跑开关，推用户消息：没有续跑话，但 CLI 在工具结果和用户消息之间写一条助手行「No response requested.」，DSH 不记〔实测一次，评审补测 `verify/out-c.json`〕；它进不进模型输入〔推断：进〕 | 同左格：inject 后 `turn/start {input: T}` | 不适用 |
| **种入保真** | 31 行、一条消息两个调用、结果倒序、5 个外家模型名，全部答对〔实测〕。种入的 thinking 可能不进模型输入〔推断：三种 thinking 的输入 token 数相同是实测，结论是探针报告自己的推断，`bridge-claude-v2.md` B(i)〕。以上都只在 haiku/low 上跑过 | inject 后在新进程 `thread/resume`，模型记得全部内容〔实测，持久 thread〕。桥不走 resume；临时 thread 上 inject 的保真〔未测，P-X1〕 | 没有接口 |
| **大结果** | 工具带 `_meta['anthropic/maxResultSizeChars']` 时，300,038 字符原样到达；不带时 158 KB 就被换成 CLI 的「存到文件」文字〔实测〕 | 目录里 luna 的 `truncation_policy` 是 10000 token〔读〕；调高是否生效〔未测〕 | 37 KB 结果只占约 3.8k token，可能被截断〔推断〕 |
| **流式** | 文本、思考摘要、工具参数都是增量〔实测〕 | 文本增量，参数整段〔实测〕 | 文本粗粒度，参数整段〔实测〕 |
| **用量** | 每次采样：`message_start` 加 `message_delta`〔实测〕 | 每次采样：`rawResponse/completed.usage`〔实测〕 | 只在整个原生回合结束时一次〔实测〕 |
| **进程** | 每个会话一个 CLI，205–225 MB〔实测〕 | 每个账号一个进程：空闲 66 MB；零回合、2 个工具的空闲 thread 约 3 MB；1–4 个短回合后的单 thread 进程 94–106 MB〔实测〕。长历史、完整 DSH 工具表时〔未测〕 | 每个账号一个进程，约 200 MB〔实测〕 |

---

## 2. 核心机制

### 2.1 三层怎样对应

- **DSH：**
  - 每一步调一次 `adapter.stream(options)`，带完整的 `messages`、`tools`、`sessionId`、`signal`。
  - 一步对应一次模型采样。有工具调用就以 `finish {kind:'tool-calls'}` 结束。
  - 工具由 DSH 审批和执行。结果以 `role:'tool'` 消息出现在下一步的请求里。
- **桥：**
  - 一个 `LlmAdapter`，注册三条路由 `forge-claude`、`forge-chatgpt`、`forge-agy`，与已有的 `forge-grok` 同一命名。
  - 内存表按 `(sessionId, 路由)` 持有一个 **BridgeSession**。BridgeSession 最多持有一个**活的原生会话**：Claude 是一个 `query()`；ChatGPT 是账号进程里的一个临时 thread；agy 是账号进程里的一个 session。
- **原生：**
  - 一个原生回合可以跨越好几步 DSH。
  - 模型发出工具调用后，原生停在「等工具结果」上，下一步 DSH 带结果回来时接着走。

### 2.2 BridgeSession 的状态

| 状态 | 含义 |
|---|---|
| `none` | 没有活的原生会话。启动后、回收后、关闭后都是它 |
| `streaming` | 有一个 DSH 流挂着，原生正在采样 |
| `suspended` | 原生停在工具调用上，挂着的调用集合为 P |
| `idle` | 原生回合已结束 |
| `dead` | 发生过 DSH 不知道的事：桥中断过；原生崩过、自己压缩过、在没人接的时候产出过内容；中止落在结束块上。原生立即关掉，等同 `none` |

`none` 和 `dead` 都没有落盘。DSH 重启或插件 scope 重载之后，所有会话都是 `none`。

### 2.3 对账：只有三种计划

对账是纯函数 `reconcile(账本, 状态, 请求) → 计划`，用表驱动测试覆盖。

**账本**

- 账本是活的原生会话里装着的 DSH 消息指纹，按顺序排列。头部 system 单独记。
- 指纹 = `MessageId` + 规范化内容的哈希。参与哈希的有：角色、文本、工具调用 id/名字/参数、工具结果的 callId/isError/内容、system 文本。
  - 裁剪改写的结果 id 不变、内容变短，所以哈希变了，前缀对不上（事实表 §1.3）。
- 最后一项可以是**占位**：桥刚输出、DSH 还没分配 id 的助手消息。认领条件：
  - 首选 `replayState.response.nonce` 相等，**并且**工具调用 id 集合相等。只比 nonce 不够：停止落在 DSH 拉到 done 之后（`agent.ts:484-488`），DSH 记下的中断消息仍带这个 nonce（`agent.ts:492-509`），但只含文本和推理块、不含工具调用（`assembler.ts:164-180`）〔读〕；
  - `replayState` 缺失时（事实表 §11 列了四种丢法），退而用「工具调用 id 集合 + 文本哈希」相等。
- D6 选「预先裁剪」时，账本里的工具结果项同时记原样内容和裁剪器格式两个哈希，请求里的这一项与其中任一相等就算对上（4.2）。

**请求的拆法**

- **头部：** 开头连续的 `role:'system'` 消息、工具表、模型、档位、本步选到的账号。
- **M：** 头部之后的全部消息，删掉两类不带内容的消息：
  - 内容为空的 user 消息。「继续」按钮会发 `content: []`（事实表 §5.3）。
  - 没有任何非空文本块的 system 消息。摘要之后 DSH 把中途每条 system 换成 `content: []` 的空 system（`system-prompt/src/index.ts:842-859`〔读〕），文档说空 system 节点不产生模型消息（`llm-streaming.md:819`，评审 seam 引用，我没核对）。
  - 两类都删掉不丢东西，指纹和种子里也都不出现。

**规则**

1. 状态是 `none` 或 `dead` → **rebuild**。
2. 头部任何一项和活会话不同 → **rebuild**。
3. M 的前 |账本| 项与账本逐项比较；占位按上面的条件认领。有一项对不上 → **rebuild**。
4. 余下 R = M[|账本|:]：
   - 状态 `suspended`，R = P 中每个调用恰好一个结果（顺序不限），后面跟零或多条 system/user 消息 → **continue**。例外：ChatGPT 上结果后面还有 system/user 时 → **rebuild**（3.2「挂起时不插话」）。
   - 状态 `idle`，R 是一条或多条 system/user 消息 → **new-turn**。
   - 其余一律 → **rebuild**。这包括：R 为空（DSH 重发同一请求）、R 里有助手消息（中间绕到了别的模型）、结果缺一个或多一个。

**rebuild 的做法**

1. 如果有活的原生会话：`streaming` 或 `suspended` 的先中断，然后关掉。挂着的原生调用随之作废。
2. 把 M 末尾连续的 system/user 消息取下来，记为尾巴 T。其余部分是种子 S。
3. 用本步选到的账号、头部 system、工具表、模型、档位，新开原生会话，种入 S（种法见 3.1、3.2）。
4. 起头分三种：
   - T 不为空 → 以 T 作为本回合的输入。S 以工具结果结尾时，Claude CLI 会先写一条助手行「No response requested.」（4.3）；
   - T 为空、S 以工具结果结尾 → C-resume（4.3）；
   - 其它（以助手消息结尾）→ DSH 不会发这种请求，报 `UNKNOWN`，消息写明。
5. 种入时不放任何 reasoning 块：DSH 的推理没有原生签名；Claude 上种入的 thinking 也很可能不进模型输入〔推断：替换、改写、无签名三种 thinking 的输入 token 都是 1,261±2，实测，haiku〕。桥自己的提示块因此永远不会回到模型眼前。

v1 的规则 7「R 为空就报错，不重跑」删掉。原因：本设计的重建只按 DSH 的历史来，DSH 重发同一请求时，原生会话重新采样一次就是正确行为。工具只由 DSH 执行，所以不会重复执行，只会多花一次采样。

**continue 和 new-turn 怎么投递 R 里的 system/user**

- 投递顺序：先挂上新流的信箱，再投 system/user，最后才回答挂起的调用。
- Claude：每条推一个 `SDKUserMessage {priority:'next'}`。挂起期间推入的会并进交结果之后的那次请求〔实测，评审补测〕。
- ChatGPT：continue 时不投递（上面规则 4 的例外，改走 rebuild）；new-turn 时作为 `turn/start` 的 input。
- 中途的 `role:'system'` 消息（有非空文本的）转成 user 角色的一条文字，开头加固定标记 `[system]`。DSH 的文档允许适配器用自己的提示或提醒格式表示这些更新（评审 seam #2 引的 `llm-streaming.md:819-821`，我没有亲自核对这两行）。这个转写写进 `describe`。

### 2.4 逐步走一遍（Claude）

**请求 1（turn 1 step 1）**

`stream({provider:'forge-claude', model:'sonnet', messages:[system, u1], tools, sessionId:'s1', signal})`

1. **分流：** `purpose` 为空且有 `sessionId`，走主路径。
2. **选号：** `acquireRuntime({provider:'claude', model, sessionId:'s1', prefer:null})` 得到账号 A 和 binding b1。不做磁盘发现，只查内存（6.5）。
3. **对账：** `none` → rebuild，S = []，T = [u1]。
4. **开原生会话：** 用 A 的 `CLAUDE_CONFIG_DIR` 起 `query()`（选项见 3.1），推入 u1。
5. **文本：** 第一个 `content_block_start` 时 `commit(b1)`，此后不换号。输出 `block-start text`、`text-delta`…、`block-end`。
6. **工具调用：** `tool_use` 块在 `content_block_stop` 之后才算完整，才输出 `tool-call` 三件套。MCP `tools/call` 按 `_meta['claudecode/toolUseId']` 挂进 pending 表，不回答。
7. **采样结束：** `message_delta {stop_reason:'tool_use'}`、`message_stop`。桥依次输出：
   - `usage`：本次采样的 `message_start` 加 `message_delta`；
   - `finish {kind:'tool-calls', replayState}`。
   
   然后**不再 await 任何东西**，下一次 `next()` 直接返回 `done`。`release(b1)`。状态变成 `suspended {P:{toolu_X}}`，账本为 [u1, 占位 n1]。

**DSH 执行工具（桥不参与）**

DSH 记 a1、审批、执行、记 t1。可能几秒，也可能几小时。等审批超过 10 分钟时，下一步请求会多一条时间读数 user 消息（事实表 §1.4）。读数在两版 DSH 上长得不一样：0.2.3-alpha.2 是不带外框的「Time sampled while preparing turn …」；0.2.3-alpha.3 起（含 0.3）DSH 给它套了 `<system-reminder>` 外框（`time-context/src/index.ts:220`），读取方按 `source.kind` 认它。桥不剥外框、不改写，原文照推。

**请求 2（step 2）**

`messages:[system, u1, a1, t1, (time user)]`

- **选号：** `acquireRuntime({…, prefer:A})` 仍给 A（见 D5）。
- **对账：** a1 认领 n1，R = [t1, time] → continue。
- **投递：** 挂信箱 → 推 time（`priority:'next'`）→ 把 t1 交给挂着的 MCP 调用（`isError` 原样对应）。
- **线上（Claude Code 2.1.332）：** 推进去的 time 被 CLI 当插话包上包装话（EX E2-11）。DSH 0.2.3-alpha.2：作一个文字块放进交结果的那条 user 消息、在工具结果之后；DSH 0.3：读数带外框，CLI 把它放成工具结果之后单独一条 `role:'system'` 消息，内容连外框。两种都在交结果的那一次请求里，模型读得到；位置是 CLI 定的，桥照接受（整机台子第 2 行按 DSH 版本核这两种）。
- **原生继续：** 输出 reasoning、text、`usage`，然后 `finish {stop}`，状态变成 `idle`。

**请求 3（turn 2）**

`[…, a2, u2]`：a2 认领 n2，R = [u2] → new-turn，推 u2。

### 2.5 DSH 真实送来的请求，各对应哪种计划

下表是 DSH 实际会发出的请求形状（事实表 §1–§7），以及每种落在哪个计划。最后一列是 Claude CLI 在重建时自己加、模型看得到、DSH 不记的行（4.3）：「续跑话」= S 以工具结果结尾、T 为空时的 `isMeta`「Continue from where you left off.」；「NRR」= S 以工具结果结尾、T 是 user 时的助手行「No response requested.」。

| DSH 侧发生的事 | 请求的尾部 | 计划 | Claude 原生加的行 |
|---|---|---|---|
| 正常续步 | `…a_N, t_N…` | continue | 无 |
| 续步 + 时间读数、用户引导、工具 `additionalContexts`、运行时上下文、system 增量 | `…t_N, system?, user…` | Claude：continue（先投 system/user 再交结果；时间读数在线上的位置：DSH 0.2.3-alpha.2 是交结果那条 user 里的插话，DSH 0.3 带外框、是结果之后单独一条 system 消息，见 2.4）；ChatGPT：rebuild | 无 |
| 回合中途的压力越线，只裁剪（4.2） | 前缀里已投递的 tool 结果 id 不变、内容变短；尾部多半只到 `t_N` | rebuild | 多半续跑话；尾部偶有时间读数 user 时 NRR |
| 回合中途的摘要 | 新头部 system + 摘要 user（新 id）+ 保留尾部 + `a_N, t_N…`，之后通常是重新放入的运行时上下文 user（`runtime-context.ts:57-66`、`agent.ts:465-467`） | rebuild（头部变了） | 多半 NRR；没有那条 user 时续跑话 |
| `CONTEXT_WINDOW_EXCEEDED` 后 compaction-basic 重试（事实表 §4） | retain 0 的摘要 + 最后一组平衡的调用和结果 + 通常一条运行时上下文 user | rebuild | 多半 NRR |
| 回合中途工具表变了（plan-mode 等） | 头部 tools 变 | rebuild | 视尾部 |
| 回合中途换模型或档位（事实表 §3） | 头部变；换模型时多一条 `[model changed…]` user | rebuild | 换模型：NRR（S 以结果结尾，尾部是那条通知）；只换档位：多半续跑话 |
| Claude → 别的模型 → Claude | R 里有外家助手消息，尾部是换模型通知 user | rebuild | 回合中途切回：NRR；回合边界切回：无 |
| DSH 重启或崩溃后的下一条消息（事实表 §5） | `…a, t(isError 收尾), u_new` | rebuild（状态 `none`） | NRR〔实测一次，评审补测 `out-c.json`〕 |
| 用户分叉、分叉子代理（事实表 §7） | 新 sessionId；种子只到父会话最后一个 `turn/end`（`subagent-fork-in-process/src/index.ts:45-52`），尾部是子会话第一条 user | rebuild（状态 `none`）。父会话的原生不动 | 无（S 以助手文字结尾） |
| spawn 子代理 | 新 sessionId，空历史 | rebuild（状态 `none`） | 无 |
| 结束块处中止（事实表 §6.1） | 下一回合 `…u1, (a1' 仅文本), u2` 或 `…u1, u2`；占位认领不了（调用 id 集合不等） | rebuild | 无 |
| 审批中按停止，再发消息 | `…a1, t1(isError), u3` | continue（交错误结果，推 u3） | 无 |
| 挂起太久被桥回收（6.1），或被上限挤掉后 DSH 带结果回来 | `…a_N, t_N` | rebuild | 续跑话 |
| 「继续」按钮（可继续的错误之后） | `…t_N, user([])`，空 user 已删 | rebuild（错误使会话 `dead`） | 续跑话 |
| 工具边界换号（5.2） | 不变，账号变 | rebuild | 视尾部 |

### 2.6 辅助请求和不带 sessionId 的请求

- **怎么识别：** `purpose` 不为空（`compaction`、`session-title`、`auto-review`、`timeline-report`），或者没有 `sessionId`。它们一律不碰长驻会话（事实表 §10）。
- **什么时候来：**
  - 压缩摘要发生在两步之间，正是主会话原生挂起的时候，带工具表、工具调用历史和 `maxTokens` 65536；
  - 标题请求和第一步主流并发。
- **一次性调用的做法：把历史写成一段文字，跑一次。**
  - **Claude**〔实测：`bridge-claude-v2.md` §D Option 2〕：
    - 选项：`persistSession:false`、`tools:[]`、不给 `mcpServers`、`maxTurns:1`、固定 `title`、`verbatimPrompts:true`；
    - `systemPrompt` = `options.system` 加开头的 system 消息；
    - 历史按固定格式写成一个字符串 prompt：每条标角色；工具调用写名字和参数；工具结果写 id、是否出错和内容；
    - 实测一次采样，没有项目目录残留，`modelUsage` 等于 `usage`。
    - 绝不同时给 `sessionStore`：`persistSession:false` 加 `sessionStore` 会在起进程前同步抛错〔实测〕。单元测试断言两者不同时出现。
  - **ChatGPT：** `thread/start {ephemeral:true, dynamicTools:[], baseInstructions}`，然后 `turn/start {input:[那段文字]}`，等 `turn/completed`，最后 `thread/unsubscribe`。卸载靠进程级的 `-c thread_unload_delay_secs`（3.2），所以一次性 thread 也会真正卸载。
  - **agy：** 无工具自定义 agent〔实测 650 token〕，但 agy 整体在门槛后面。
- **选项处理：**
  - `temperature` 和 `stop` 忽略，写进 `describe`，不抛 `UNSUPPORTED_OPTION`。这样即使装了 auto-review（`temperature: 0`），工具也不会因此被拒。auto-review 本机没装。
  - `maxTokens`：Claude 一次性进程设子进程环境 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`，实测它会生效（`bridge-claude-v2.md` §F3 用它触发了 max_tokens）；ChatGPT 无法执行，写进 `describe`。
- **为什么用文字而不种结构：** 结构化种入要么需要 store，要么需要工具表；不带工具而带 tool_use 块的请求会不会被拒〔未测〕。文字做法已实测，三家通用。代价是没有缓存，结构损失只在辅助请求里。以后可以改成结构化种入（第 4 期）。
- **账号：** 换号、commit、release 和主路径一样。
- **归属：** 辅助请求带着它所服务的会话的 `sessionId`（摘要 `summarizer.ts:157`，auto-review `auto-review/src/index.ts:688`〔读〕）。桥据此在进程上限里保护那个会话（6.1）。

### 2.7 会话键、并发与 DSH 事件

- **同一键同时只挂一个流。** 主路径是串行的（事实表 §6.2）。如果同一键上来了第二个主请求，说明前一个流被丢下了：桥立即结束旧流（理由 `preempted`，按 6.2 收尾），然后处理新请求，不等待。
- **监听 DSH 事件**（插件根 ctx，`ctx.on`）：
  - `session/disposed`：关掉该会话的原生，删掉 BridgeSession。事实表 §8 读到它在会话离开 store 时发出；根 ctx 能否收到预设作用域里的会话〔未测，P-D1〕。
  - `session/event` 的 `request/header`：同一会话的请求头换到了不是本桥的路由，而本桥的 BridgeSession 是 `suspended` 或 `idle` → 关掉原生，状态 `none`。这样绕到别的模型时，Claude 进程不必等回收计时。
  - `session/event` 的 `compaction/*`：只记进诊断日志，让「为什么重建」有据可查。对账不依赖它。
- 计时回收和进程上限仍然保留，作为这几个事件收不到时的兜底。

---

## 3. 每家的具体做法

### 3.0 共同部分

**代码落点**

新建目录 `bridge/`。`providers/types.js` 里旧的 `RuntimeProvider{start,prompt,steer,close}` 草稿删掉。

```
bridge/
  adapter.js     LlmAdapter：路由注册、listModels / resolveModel / providerRetryPolicy、stream 分流
  registry.js    BridgeSession 表（只在内存）：查找、计时回收、进程上限与一次性调用队列、DSH 事件、销毁
  reconcile.js   纯函数：账本 × 请求 → continue | new-turn | rebuild{seed, tail}
  ledger.js      指纹、占位认领、replayState 编解码
  stream.js      显式迭代器与收尾（6.2）
  pump.js        每个原生会话一个事件泵与有界信箱
  chunks.js      StreamChunk 写出：块编号、usage 在 finish 前、finish 后立即 done、首个内容块回调 commit
  transcript.js  DSH 消息 → Claude 种子行 / Codex Responses 条目 / 一次性调用的文字
  failures.js    各家信号 → DSH 失败码 → selection 的失败对象
  tools.js       DSH 工具名 ↔ 原生工具名（可逆、防撞名）；外家调用 id 规整
  env.js         各家子进程环境（白名单）
  drivers/claude.js  drivers/codex.js  drivers/agy.js
  mcp/http.js    agy 用的回环 HTTP MCP 端点
```

`plugin.js` 在 `ctx.inject(['llm'], …)` 里注册，做法和 grok 一样。

**NativeDriver**

v1 的 `configure`、`resume`、`fork` 都删掉：改设定一律重建。

```js
/** @typedef {{
 *   id: 'claude' | 'chatgpt' | 'agy',
 *   traits: {
 *     callsPerSampling: 'many' | 'one',          // chatgpt、agy：one
 *     holdLimitMs: number | null,                // agy：180000
 *     seed: 'structured' | 'text',               // agy：text
 *     resultsTail: 'meta-line' | 'clean' | 'none', // claude：meta-line；chatgpt：clean；agy：none（文字种入，不需要）
 *   },
 *   open(spec): Promise<NativeSession>,
 *   // spec：{ account, model, effort, system, tools, seed: SeedItem[], start: { prompt: Item[] } | { resumeAtResults: true } }
 * }} NativeDriver
 *
 * @typedef {{
 *   events: AsyncIterable<NativeEvent>,   // 只有泵读它
 *   push(items: Item[]): Promise<void>,   // new-turn 的输入，或 continue 时的插话（Claude next / Codex steer）
 *   answer(callId: string, result: { text: string, isError: boolean }): Promise<void>,
 *   interrupt(): Promise<void>,
 *   close(): Promise<void>,
 *   rss(): number | null,
 * }} NativeSession
 * NativeEvent：block-start / text / reasoning / tool-call{id,name,args} / block-end / usage / sampling-end{callIds}
 *   / turn-end{reason} / quota{windows} / failure{code,message,retryAfterMs} / heartbeat / dead{reason}
 */
```

**路由与模型目录**

- **路由名：** `forge-claude`、`forge-chatgpt`、`forge-agy`，显示名「Claude（订阅）」等。`core/ids.js` 加别名。
- **`listModels`：** 只列启用的、allowlist 放行了至少一个启用账号的模型，做法同 grok 的 `usableModels`。目录变化时发 `llm/models-updated`。
- **`resolveModel` 必须给 `context.contextWindow`**（评审 seam #3，事实表 §1.5）：
  - ChatGPT：取 `codex debug models` 目录或 `modelContextWindow`。实测 luna 是 258400。
  - agy：`usage_update.size`，实测 1048576。
  - Claude：SDK 目录有没有窗口字段我没核对。没有就用保守常量 200000〔推断〕，第 0 步核对。
  - 都要满足 `contextWindow > 65536`，否则 compaction-basic 会让人切不进来。
  - 不设 `defaultMaxTokens`：设了会被物化成请求的 `maxTokens`（事实表 §1.5），而主路径执行不了它。于是预留按 0 算。
  - 阈值 = `min(0.8·W, W − 65536)`。W = 200000 时是 134464，W = 258400 时是 192864。
  - Claude：134464 低于 CLI 自己留约 33000 token 余量的自动压缩点（约 167000，`bridge-claude.md` §7）〔推断〕，所以 DSH 总是先压缩，不用另扣余量。Codex 自己的自动压缩点没查过〔未测，P-X1〕。
  - `reasoning.efforts` 取原生目录。`inputModalities:['text']`。
- **`providerRetryPolicy`：** `normal`，`maxRetries:2`，`retryableCodes:['SERVER','TRANSPORT','TIMEOUT','STREAM_CLOSED','EMPTY_RESPONSE','RATE_LIMIT','INVALID_TOOL_ARGUMENTS']`（`bridge/retry-policy.js`）。
  - v1 设 0 是怕有状态的原生被重发。本设计的重建只看 DSH 历史，DSH 重发同一请求只会让原生重新采样一次，所以可以放开。
  - `ACCOUNT_QUOTA` 不在名单里：换号由桥在首块前自己做（5.2）。`RATE_LIMIT` 在：桥没号可用、120 秒内能恢复时报带等待的 `RATE_LIMIT`（5.2 第 6 条），DSH 静等后重试。
  - `INVALID_TOOL_ARGUMENTS`（DSH 0.3 起，模型写坏了工具参数）在：同一个号再采样一次，不换号，与直连上游那几条路由一致。
- **`temperature`、`stop`：** 一律忽略，写进 `describe`。

**工具名与 id**

- 只保留 `[A-Za-z0-9_-]`，其它字符转义成 `_xHH`，超长就截断并加短哈希。撞名就以 `UNSUPPORTED_OPTION` 拒绝，不悄悄改名。
- 外家的工具调用 id 同样规整，结果能配上。

**子进程环境：白名单**（评审 evidence #3）

- **放行：** `PATH`、`HOME`、`USER`、`LANG`、`LC_*`、`TZ`、`TMPDIR`、`HTTP(S)_PROXY`、`NO_PROXY`、`NODE_EXTRA_CA_CERTS`。
- **桥自己设：**
  - 各家账号目录变量：`CLAUDE_CONFIG_DIR`、`CODEX_HOME`，agy 的 `HOME`/`USERPROFILE`；
  - Claude 另设：`CLAUDE_AGENT_SDK_CLIENT_APP`；长期 token 账号的 `CLAUDE_CODE_OAUTH_TOKEN`；`MAX_MCP_OUTPUT_TOKENS`；只在 C-resume 时设 `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1`；一次性调用设 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`。
- 现有的 `claudeChildEnv` 去掉所有 `CLAUDE*` 变量（`claude-sdk.js:31`），会把续跑开关一起去掉，所以桥不能直接用它。

### 3.1 Claude（Agent SDK）

**版本**

钉 `@anthropic-ai/claude-agent-sdk` 0.3.332（自带 Claude Code 2.1.332）。升级前重跑 P-C1、P-C2。

**选项**

| 选项 | 值 | 依据 |
|---|---|---|
| `env` | 3.0 的白名单环境 | 〔未测〕：探针用的是黑名单，只去掉以 `CLAUDE`、`ANTHROPIC`、`MCP_`、`MAX_MCP_`、`ENABLE_MCP_` 开头的变量，其余全部继承（`bridge-claude-v2.mjs:72-77`）。P-C1、P-C2 用确切的白名单跑 |
| `cwd` | DSH 会话的工作目录，拿得到就用；拿不到用插件的空目录 | CLI 会把 cwd 告诉模型。`tools:[]` 下它不读写文件 |
| `model` / `effort` | 请求的 model / reasoningEffort | 〔实测〕 |
| `thinking` | `{type:'adaptive', display:'summarized'}` | 〔实测〕 |
| `systemPrompt` | `{type:'custom', prompt: 头部 system, snapshot:false}` | 〔实测〕 |
| `tools` / `settingSources` / `strictMcpConfig` | `[]` / `[]` / `true` | 〔实测〕 |
| `mcpServers` | `{dsh:{type:'sdk', name:'dsh', instance, timeout: 回收时限 + 10 分钟}}` | 显式 `timeout` 优先于继承的 `MCP_TOOL_TIMEOUT`〔声明 sdk.d.ts:663,694-696；读 CLI〕。CLI 还有一个没解析出来的上限 `Lu`〔读〕，P-C2 实测 |
| `canUseTool` | 只放行 `mcp__dsh__*` | 〔实测〕 |
| `includePartialMessages` | `true` | 〔实测〕 |
| `title` | 固定字符串 | 去掉 CLI 自动起标题的那次约 1.2k token 的请求〔实测，`bridge-claude-v2.md` §F2〕 |
| `settings` | `{autoCompactEnabled:false}` | 〔声明，未测〕。DSH 阈值本来就更低，这项只是保险 |
| `persistSession` + `sessionStore` | `true` + 桥的内存 store | 种入用。带 store 的续用实测不在 `~/.claude/projects` 留文件〔实测〕 |
| `resume` | 每次 rebuild 一个新 uuid | 〔实测〕 |
| 不设 | `fallbackModel`、`maxTurns`（主路径） | 不悄悄换模型 |

**种入**

- `sessionStore.load()` 返回由 `transcript.js` 从 S 生成的 CLI 内部格式行：`type`、`uuid`、`parentUuid` 链、`sessionId`、`timestamp`（一律当前时间）、`cwd`、`message`。
- 映射规则：
  - DSH 的助手消息 → assistant 行，`model` 记 DSH 的 `source.model`。外家模型名实测可收。
  - 同一条助手消息里的多个调用 → 一行多个 `tool_use`。
  - 每个工具结果 → 各自一行 user `tool_result`，`is_error` 原样。
  - 中途 system → user 文字行，带 `[system]` 标记。
- `append()` 只把 CLI 写来的行放进一个有上限的环形缓冲（给桥诊断用，最多 2000 行或 4 MB），不落盘，进程关掉就丢。
- **全新会话**（S 为空）：直接起 `query()` 不带 `resume`，推入 T。带 store 而不 resume 时会不会留本地文件〔未测，P-C1(d)〕。

**C-resume（S 以工具结果结尾、T 为空）**

- 做法：带 `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1` 起进程并 `resume`，不推 prompt。
- CLI 写入一条 `isMeta` user 行「Continue from where you left off.」，然后采样一次。4/4 用上了种入的结果〔实测〕。
- 这一行模型看得到：用暗号换掉提示后，模型照暗号执行了〔实测〕。
- 提示文字不改：`CLAUDE_CODE_RESUME_PROMPT` 不设。
- 这句话要不要接受是 D1。
- 不做的路：推一条只含 tool_result 的消息。CLI 会先写入自己的「调用中断」错误，模型据此重跑了工具〔实测〕。

**怎样只暴露 DSH 工具，以及大结果**

- MCP `tools/list` 返回 DSH 的 schema，每个工具带三样：
  - `annotations.readOnlyHint:true`：只影响调度，让同一条消息的调用一起到达〔实测〕；
  - `_meta['anthropic/alwaysLoad']:true`；
  - `_meta['anthropic/maxResultSizeChars']:500000`：CLI 的上限是 500000〔读〕。带了这个标注，结果绕过 token 检查原样交给模型；实测 300,038 字符原样到达。
- 子进程设 `MAX_MCP_OUTPUT_TOKENS=200000`，只给含图片的结果用。第 1 期没有图片。
- **单个结果超过 500000 字符（安全网，平常走不到）：**
  - 平常走不到的原因：缺省档案的 spill-policy 在记录之前就把结果压到 12500 token 以内，约 50 KB（安装版 `dsh-base/cordis.patch.yml:435-438`〔读〕，spill-policy README「What the model sees」）。即使档案去掉了 spill-policy，一个 50 万字符的结果约 12.5 万 token，加上系统提示和工具表，下一步的 pre-step 测量就超过 Claude 的阈值 134464，DSH 会先把它裁成头 4096 加尾 1024 字符再发请求〔推断〕。
  - 真走到时：桥不截断，也不交给原生，抛 `CONTEXT_WINDOW_EXCEEDED`。compaction-basic 的溢出处理先裁剪，再把除最后一组平衡的调用和结果之外的**整段历史**摘要（`retainTokens = 0`，`cb/index.ts:320-326`、`region.ts:118-150`〔读〕），然后重试一次（`maxOverflowRetries` 缺省 1，`config.ts:106`）。重发的请求走 rebuild。
  - 代价，接受并写进 `describe`：一个超大结果会让会话丢掉全部原文历史，Claude 路由上还多一次一次性摘要调用。换来的是模型看到的和 DSH 记下的一致。另一个选择是报不可重试的错，但请求里那个结果不会消失，会话就永远卡住，所以不采用。

**流事件到 chunk 的映射**

| 原生事件 | 桥的动作或 chunk |
|---|---|
| `system/init` | 核对 tools 只有 `mcp__dsh__*`、`mcp_servers` 里 dsh 是 `connected`。工具缺了就按 P-C1(b) 的结论处理（3.1 末） |
| `rate_limit_event` | 只写读数（`observeQuota`）。它每个进程运行只来一次，10/11 次在 `message_stop` 之后〔实测〕，不当作顺序或失败信号 |
| `system/api_retry` | 原生在自己重试，继续等；更新活动时间 |
| `stream_event message_start` | 记实际模型和本次采样的输入、缓存 usage |
| `content_block_start text` / `text_delta` / stop | `block-start text` / `text-delta` / `block-end`（第一个内容块前先 commit） |
| `thinking` / `thinking_delta` | `block-start reasoning` / `reasoning-delta` |
| `signature_delta`、`redacted_thinking` | 不输出。种入时也不回放 |
| `tool_use` 块 | 只在 `content_block_stop` 之后输出 `tool-call` 三件套 |
| `message_delta` + `message_stop`，`tool_use` | `usage`（本次采样）、`finish {tool-calls}`，转 `suspended` |
| `message_delta` + `message_stop`，`max_tokens` | 有已经完整、已经派发的调用 → 按 `tool-calls` 结束，只含这些调用。被截断的那个 CLI 自己也丢掉了，两边一致〔实测 §F3〕。调用在 `message_stop` 时仍挂着、CLI 接下来做什么（等结果、注入「Output token limit hit」、还是自己起恢复采样），以及长时间挂着之后续跑是否干净〔推断：F3 里假工具在 `message_stop` 之前就答了，1066 ms 对 1336 ms，`v2-maxtok.json`；P-C1(g) 实测〕。一个完整调用都没有 → `finish {max-tokens}`，立即中断，`dead`。CLI 会自己加「Output token limit hit…」再采样，那是没人接的产出〔实测〕 |
| `message_delta`，`stop_reason:'refusal'` | 一见到就停止转发、中断、`dead`，本步以 `finish {kind:'error', failure:{code:'CONTENT_REFUSED'}}` 结束（不可重试；已出过内容就按 5.2 第 4 条只记录）。绝不转发 CLI 之后自己起的那次采样：CLI 会写一条 `isMeta`「Your response above was stopped by a safety classifier…」再采样，然后写一条不经流式文本块的合成助手行「API Error: … can't help with this」，`result` 却是 `success`〔实测一次，评审补测 `verify/out-c2.json`〕 |
| `message_stop`，`end_turn` | 等 `result` |
| `result success` | `usage` 用本次采样的数，绝不用 `result.usage`（它按回合累计）；然后 `finish {stop}`。一个内容块都没有就报 `EMPTY_RESPONSE` |
| `result` 出错、`assistant.error` | 第 5 节 |
| `user`（回显 tool_result 或 meta 行） | 只核对 |
| `tool_progress`、`command_lifecycle`、`thinking_tokens` | 只更新活动时间 |
| `compact_boundary`、会话重置、写入丢失 | `dead` |

**中断与关闭**

- `interrupt()` 约 10 ms 完成〔实测〕，然后 `close()`，子进程 3 s 内退出〔实测〕。实测 v2 中 `return()` 加中断 8 ms，子进程 1.04 s 内消失。
- 原生里留下的合成拒绝文字不用管：这个原生会话已经 `dead`，下次重建不会用到它。

**进程**

- 每个会话一个 CLI，205–225 MB〔实测〕。冷启动到第一个事件约 0.4 s〔实测〕。
- 一个进程绑一个账号，换号就是换进程。

**P-C1(b) 的风险与预案**

- 风险：v1 实测 `defer` 续跑时，续跑回合在进程启动约 190 ms 就开始，比进程内 MCP 报 `connected`（216 ms）早〔实测〕。C-resume 的自动续跑也在启动时开始。如果这次采样里模型要调 DSH 工具，工具可能还不在请求里。
- 反面证据，风险比 v1 看到的小：
  - v2 探针的 4 次 C-resume 里，`system/init` 都先报 dsh `connected`（567–708 ms），2–3 ms 后才 `requesting`〔实测，`v2-cresume-auto-*.json`，评审核对〕；
  - 评审补测的一次 C-resume 里，续跑采样真的调了 DSH 工具并拿到结果（init 584 ms，requesting 587 ms，调用 2099 ms）〔实测，`verify/out-ab.json`〕。
  - 这些都是黑名单环境、haiku，次数少，不能定案。P-C1(b) 照做，用白名单环境重复 5 次。
- 预案，按序：
  1. 设 `MCP_CONNECTION_NONBLOCKING=false`，让连接先完成〔读：缺省是非阻塞〕；
  2. 不行就改用独立 stdio MCP 进程，经本机 socket 转给插件。v1 实测带 `alwaysLoad` 的 stdio 服务器在续跑时可用。
  3. 两样都不行：C-resume 只能用在「下一步不调工具」上，而这判断不了，所以 Claude 按 D1 不接受处理。

### 3.2 ChatGPT（codex app-server）

**进程**

- `codex app-server --strict-config`，每个账号一个进程（`CODEX_HOME`）。`initialize` 带 `capabilities.experimentalApi:true`。
- 启动参数：
  - 探针的 `BASE_FLAGS`；
  - 进程级 `-c thread_unload_delay_secs=60`：覆盖这个进程上的每个 thread，包括一次性 thread。不设时 `thread/unsubscribe` 不卸载，20 个 thread 30 s 后仍全部加载〔实测，`bridge-codex-v2.md:167-172`〕；
  - 直连目录：`codex debug models` 生成，把要用的条目改成 `tool_mode:null`、`multi_agent_version:null`，并调高 `truncation_policy`；写到 `<stateDir>/bridge/codex-catalog-<版本>.json`，用 `-c model_catalog_json=` 传入。
  - 调高截断是否生效〔未测，P-X1〕。不生效则见本节末。
- **启动自检（零成本，只证明 raw 事件开着）：** 新开一个临时 thread 并 `inject_items` 一条，看有没有 `rawResponseItem/completed` 回显〔实测：inject 在 raw thread 上会回显每个条目〕。没有 → 本进程不跑工具回合（本节末）。
  - 它证明不了桥真正依赖的那个信号 `rawResponse/completed`：那是每次上游采样完成才发的，要花一次采样（`bridge-codex-v2.md:29,80-83`）。所以另有下面的运行时守卫。
- **运行时守卫：** 一次采样里见到第一个 raw `function_call` 或 `item/tool/call` 之后，2 s 内没有 `rawResponse/completed`（实测间隔 0.5–26 ms）→ 本步以 `UNKNOWN` 失败，消息写明「codex 没有发出采样结束信号」，会话 `dead`，本进程标记为「不跑工具回合」直到 codex 版本变了，并报告主人。
- **停滞计时：** 和 Claude 一样，流式中 5 分钟没有任何原生通知（`error {willRetry}` 算通知）→ `TIMEOUT`，`turn/interrupt`，`dead`（5.1）。

**thread**

```
thread/start {model, cwd, sandbox:'read-only', approvalPolicy:'untrusted', baseInstructions: 头部 system,
              dynamicTools:[{type:'namespace', name:'dsh', tools:[…]}],
              ephemeral:true, experimentalRawEvents:true}
```

卸载延迟由进程级 `-c` 统一给（上面），不再逐个 thread 设，一次性 thread 不会漏掉。

- **为什么 `ephemeral`：** 桥从不 `thread/resume`，所以不需要持久 thread。临时 thread 不写进主人的 Codex 历史〔推断：v2 探针在 `~/.codex/sessions` 里没找到文件〕。
- **为什么从不 resume：** `resume` 之后 raw 事件就没了〔实测〕，采样结束信号也就没了。
- raw 事件在临时 thread 上实测有（A 组都是临时 thread）。临时 thread 上 inject 加空 input 续跑没在直连模式跑过〔未测，P-X1〕：v1 只在 code mode 的临时 thread 上 inject 过，v2 的 C2 是持久 thread。评审也在一个临时直连 thread 上实测过 420 s 挂起后 `rawResponse/completed` 先于回答（`bridge-challenge-evidence/codex-verify.log:4,21-24`）。

**种入与起头**

- `thread/inject_items` 的映射：
  - user 消息 → `message role:user`；
  - 助手文字 → `message role:assistant`；
  - 工具调用 → `function_call {namespace:'dsh', name, arguments, call_id}`；
  - 工具结果 → `function_call_output {call_id, output}`，出错的加前缀 `[tool error] `；
  - 中途 system → user 文字，带 `[system]` 标记；
  - reasoning 不放。
- 起头：
  - T 不为空 → `turn/start {input: T, model, effort}`；
  - T 为空 → `turn/start {input:[], model, effort}`。实测不加任何条目，模型从 output 接着走〔实测 C2〕。
- 不用 `turn/start.toolOutput`：它产生的 output 没有 `call_id`，配不上具体调用〔实测 C1〕。

**采样结束：`rawResponse/completed`**（替换 v1 的 `thread/tokenUsage/updated`）

- 按 turnId 收集 raw `function_call` 条目。
- 收到 `rawResponse/completed`：
  - 集合不为空 → 输出 `usage`（取它的 `usage`），再 `finish {tool-calls}`，内容就是这个集合，然后清空；
  - 集合为空 → 这是最后一次采样，等 `turn/completed` 后 `finish {stop}`。实测 8/8 在 0.8–22 ms 内跟着到〔实测〕。
- 每个调用按 `callId` 对上它的 `item/tool/call` 请求。万一请求晚到〔未见过〕，DSH 的结果先存着，请求到了再答。
- `turn/moderationMetadata` 不能代替：它可能先于调用到达〔实测〕。
- 9/9 次工具采样都是 `item/tool/call` 在前、`rawResponse/completed` 在后，之后直到回答前什么都没有〔实测〕。
- 依赖：`experimentalRawEvents` 和 `rawResponse/completed` 都标着 internal〔声明〕。这是 `dynamicTools` 之外的第二个实验依赖（D2）。

**每步只有一个调用**

实测每次采样只出一个调用，目录里的并行键会被丢掉〔实测 A4〕。DSH 在 ChatGPT 上看到的是连续几步「一条助手消息一个调用」。多调用的路径保留，作为保险。

**usage**

- 只用 `rawResponse/completed.usage`。映射：
  - `inputTokens` = 原 `inputTokens − cachedInputTokens`；
  - `cacheReadTokens` = `cachedInputTokens`；
  - `cacheWriteTokens` = `cacheWriteInputTokens`；
  - `outputTokens`、`reasoningTokens`、`totalTokens` 对应取。
- `thread/tokenUsage/updated` 一律忽略：它在回答之后才来，`resume` 时还会重放上一回合的数〔实测〕。
- 一个 DSH 流如果跨了两次采样（例如原生自带的 `clock` 不经审批就跑了，原生接着又采样一次），**只输出最后一次采样的数**，输入、缓存、输出都取最后一次。绝不把两次相加：每次采样的输入都已含完整上下文，DSH 又把最近一次调用的 input + cacheRead + cacheWrite + output 当压力基线（`token-meter/src/index.ts:57-61,163-176`〔读〕），相加会让读数约翻倍，提前触发裁剪和摘要，在桥上就是多余的重建。前面那次采样的输出 token 只记进桥诊断。chunk 协议测试里加一条 token-meter 断言（第 7 节离线验证 2）。

**挂起时不插话（continue 的尾巴改走重建）**

- 评审补测的一次里，挂起时 `turn/steer` 结构上成立，但 luna 看到 steer 后又发了一遍同样的调用，也没照 steer 做（evidence #15）。对有副作用的工具，这意味着再审批一次、再执行一次。5 次重复分不清 0% 和 20%，等不起这个数。
- 所以现在就定：ChatGPT 上 continue 的尾巴里有 system/user 时，一律 rebuild（2.3 规则 4 的例外），T 作为新 thread `turn/start` 的输入。这时模型看到的顺序（结果在前，用户话在后）与 DSH 记的一致，和 DSH 自己的模型看到的形状相同。
- 代价：每次多一个新 thread 和一次不走缓存的整段输入。会触发的情形：审批等超过 10 分钟后的时间读数、用户中途插话、工具的 `additionalContexts`、system 增量；后两种的频率由 P-D1 量。
- P-X4 不再是门槛，只决定以后能不能把 steer 当优化打开：30 次挂起时 steer，0 次重复才打开（30 次 0 次，出现率上界约 10%，95% 置信）。

**模型和档位**

- new-turn 时在 `turn/start` 里给〔实测〕。
- 回合中途变了 → rebuild，新 thread 的 `turn/start` 带新值。
- `model/rerouted` 出现时，把实际模型记进 `replayState`，并输出桥提示〔声明〕。

**中断**

- 只在 `turn/started` 之后发 `turn/interrupt`。之前发会得到 `-32600`，回合照常跑完〔实测〕；这种情况重试一次。
- 中断后原生里有被取消的 output 和一条 `<turn_aborted>` user 消息〔实测〕。所以 `dead`：`thread/unsubscribe`，下次 rebuild。
- **pending 表的键是 (进程代号, JSON-RPC id)，并核对 `callId`。** 每个新进程的 id 都从 0 开始〔实测〕，只用 id 的话会把旧结果答给新请求。晚到的回答会被静默丢掉〔实测〕。

**流事件到 chunk 的映射**

| 原生事件 | 桥的动作或 chunk |
|---|---|
| `item/started agentMessage` / delta / `item/completed` | text 块。文字项在调用之前就完整了〔实测 A3〕 |
| `item/reasoning/*` | reasoning 块〔声明，没见过〕 |
| `rawResponseItem/completed function_call` | 加入本 turn 的调用集合；输出 `tool-call` 三件套，参数整段 |
| 服务端请求 `item/tool/call` | 记 (代号, id, callId)，挂起 |
| `rawResponse/completed` | 见上 |
| `turn/completed`（completed / failed / interrupted） | `finish {stop}` / 第 5 节 / 不是桥发起的就 `dead`，以 `ABORTED` 结束 |
| `error {willRetry:true}` | 继续等。失败的那次尝试会不会出 raw 条目〔未测〕 |
| `account/rateLimits/updated` | 写读数 |
| 审批类与 `requestUserInput` 请求 | 拒绝 |
| 原生上下文压缩 | `dead`（事件名待 P-X1 核对 schema） |

**原生还剩的工具**

`apply_patch`、MCP 资源读取、`clock.curr_time`、`tool_search`、`request_user_input`〔实测，v1〕。
- 审批类和 `requestUserInput` 一律拒绝。
- 不经审批就跑了的（如 clock）输出一个桥提示 reasoning 块，让它进 DSH 日志。

**`truncation_policy` 调不高时**

- 超过 10000 token（约 4 万字符）的结果会被 codex 截断，模型看到的和 DSH 记的就不一样了。这个大小在读文件时很常见。
- 所以这是第 2 期的停止条件之一：调不高，ChatGPT 就只提供不带工具的用法（见 D2）。

**raw 事件没有时（D2 不接受，或 codex 升级后取消了它）**

- 没有可靠的采样结束信号。v2 探针给的「首个调用后静等约 50 ms」规则会在晚到的调用上把一条原生消息拆成两步〔推断〕，我不采用。
- 这时 ChatGPT 只能做**不带工具的文字模型**：
  - 主路径请求的 `tools` 不交给原生，模型说明里写「这个模型不能调用工具」；
  - 一次性辅助请求照常。

### 3.3 Antigravity（agy acp）

与 v1 一样挡在两道门槛后面。

- **G1：** 默认模式下只读的内置工具会不会请求许可。
- **G2：** 3 分钟上限能不能放宽。

两道都没有答案。下面只列相对 v1 的更正和补充。

**更正标注（评审 evidence #7）**

- 「内置工具去不掉」〔实测，日志：`not supported by the default agent yet, keeping them`〕。
- 「只能逐次拒绝」〔未测〕：探针里没有任何内置工具请求过许可（`bridge-agy.md:53`），拒绝路径从没被走到。逐次拒绝是 G1 要验证的假设，不是已知事实。
- G1 要记下三件事：
  1. 只读内置工具会不会发 `session/request_permission`；
  2. 拒绝之后它是否真的没执行；
  3. 模型收到的原文。

**内置工具的 `tool_call` 来了却没有许可请求时**

说明它已经在跑或跑完了，桥拒绝不了。处理：
1. `session/cancel`；
2. `dead`；
3. 本步以 `UNKNOWN` 失败，消息写明「Antigravity 绕过许可执行了内置工具 X」；
4. 记诊断。

G1 不过就不做模型桥。

**其它补充**

- **usage：** 不输出。它按原生回合累计，会抬高 DSH 的压力读数（评审 seam #9，事实表 §9）。DSH 退回估价。
- **MCP 端点由桥管生命周期（评审 evidence #12）：**
  - 每个 BridgeSession 一条随机路径、一个 transport、一个 Server；
  - BridgeSession 关闭时一并关掉；
  - 收到 `-32603` 或进程退出时，作废该路径上的全部挂起调用；
  - G 阶段加一项检查：开关 N 个 session，数插件里活着的 transport。
- **重建：** 只能文字。整段历史写成一条 prompt，以工具结果结尾也一样，所以不需要 C-resume。

---

## 4. 重建：什么时候、怎么做、多常见、代价多少

### 4.1 原则

- DSH 的历史是唯一权威。原生只是「当前这段连续步」的缓存。
- 能接着走就接着走（continue、new-turn），否则重建。不存在第三条路。
- 重建只读 DSH 的 `messages`，不读原生的转写。所以以下几样都不用管：
  - 原生在中断、崩溃、回收时写进去的合成文字（评审 evidence #11）；
  - CLI 自己写的那些内部行（evidence #10）；
  - 崩溃时正在流的那次尝试留下的半截输出（seam #7）。

### 4.2 情形、频率与代价

**回合中途重建的频率 = 压力越线的次数。**

- **机制**〔读〕：
  - 每个 pre-step，compaction-basic 测量一次；到了阈值，先让裁剪器把**当前表面上所有**超过 `thresholdChars` 的工具结果原地裁成头 + 标记 + 尾，同一 MessageId；再测，已低于阈值就不摘要（`compaction-basic/src/index.ts:343-381`，`compaction-tool-result-pruner/src/index.ts:136-183`）。
  - 被裁的包括原生早已通过 continue 原样收到的结果，所以前缀对不上，每次越线就是一次重建。
  - 只裁剪不摘要时不新增 user 消息：运行时上下文只在摘要遮住旧快照后才重新放入（`runtime-context.ts:57-66`，`agent.ts:465-467`）。所以这些重建的尾部是 `t_N`，Claude 上都是 C-resume，都带续跑话。
  - 缺省档案（安装版 `dsh-base/cordis.patch.yml`）：裁剪器 8192 / 头 4096 / 尾 1024（`:446-451`）；spill-policy `maxInlineTokens 12500`（`:435-438`），单个结果最多约 50 KB 到模型。
- **裁剪之后读数降掉裁下的量，下一次越线来得更快；** 裁下的量比每步增长小，间隔就一路缩短，直到不可裁的部分把读数顶过阈值，才摘要一次。
- **模拟**〔推断，`<scratch>/seam-v3/prune_sim3.py`；W = 200000，阈值 134464，保留尾部 32000，基础 20k token，每步一个助手 300 token 加一个结果，150 步〕：

| 每步结果大小 | 首次重建 | 第一轮里的重建步（「摘」= 摘要，其余只裁剪） | 稳定后 |
|---|---|---|---|
| 10 KB | 第 42 步 | 42、59、66、69、70摘 | 约 47 步 5 次，约每 9 步一次 |
| 20 KB | 第 23 步 | 23、38、48、55、60、64、66、68、70摘 | 约 47 步 8 次，约每 6 步一次 |
| 30 KB | 第 16 步 | 16、28、37、44、50、55、59、62、64、66、70摘 | 约 47 步 9 次，约每 5 步一次 |
| 50 KB | 第 10 步 | 10、18、25、31、37、42、46、50、53、56、58、60、62、64、70摘 | 约 47 步 12 次，约每 4 步一次 |

  - 摘要总在第 70、117 步：结果被裁后剩下的部分大小相同，所以摘要间隔与结果大小无关。
  - 模型没算的：每步大小不一、小结果混在中间、审批等待 10 分钟后的时间读数（`time-context/src/index.ts:208-213`，评审引用，我没核对）偶尔给出 user 尾巴。P-D1 在真实窗口下实测。
  - ChatGPT 的窗口 258400（阈值 192864）同理，首次越线更晚，之后一样密〔推断〕。
- **能不能少重建：** 唯一的办法是 D6 的「预先裁剪」：一个会话自上次摘要以来见过 DSH 裁剪之后，桥把新到的超过 `thresholdChars` 的结果直接按裁剪器的格式交给原生（读裁剪器配置，用同一算法；能否直接调用它的方法第 0 步核对）。以后 DSH 自己的裁剪对原生就是空操作，账本按两个哈希对得上（2.3）。同一模拟下，每轮只剩 1 次只裁剪的重建加 1 次摘要。代价：模型第一次看到大结果时看到全文的比例，从 73–93% 降到 14–67%（结果越大降得越多），而 DSH 记的是全文，直到它自己的裁剪落地，违反「模型看到的 = DSH 记下的」，要主人明确同意（D6），并在每次预先裁剪时出桥提示块。
- **改报一个更小的窗口或把裁剪器关掉都不行：** 前者只会更早越线；后者是 DSH 档案的全局设置，所有路由都受影响，而且每次越线都变成摘要（模拟里 30 KB 时每 10 步一次摘要，每次一个一次性整段调用），所以不作为选项。

| 情形 | 计划 | 频率 | Claude 代价 | ChatGPT 代价 |
|---|---|---|---|---|
| **A. 回合中途越线：只裁剪或摘要**（seam #1） | rebuild；只裁剪时尾部是 `t_N` → C-resume；摘要后尾部多半是运行时上下文 user | 见上表：大结果循环跨过阈值后约每 4–9 步一次〔推断〕；D6 选预先裁剪时每轮约 2 次 | 关旧进程、起新进程（约 0.4–1 s）；种入的行和原生自己写的行字节不同（CLI 在首个 user 行附带环境等），缓存基本从头写〔推断〕，即每次一次约 13 万 token 的缓存写入；只裁剪时加续跑话，摘要时多半加 NRR | 新临时 thread，一次不走缓存的整段输入，约 19 万 token〔实测：新 thread 都是 `cached 0`〕；不加任何话 |
| **B. system 增量** | continue / new-turn，以 `[system]` user 文字投递 | 每次某节变化；39 个源文件注册了节（事实表 §2）；实际频率 P-D1 量 | 无 | 无 |
| **C. 摘要之后头部 system 被重写**（事实表 §2） | 与 A 同一次重建 | 同 A | 同 A | 同 A |
| **D. 回合中途工具表变了** | rebuild | plan-mode 切换、技能加载等；没量过，P-D1 量 | 同 A。工具在缓存前缀的最前面，缓存全失 | 同 A |
| **E. 回合中途换模型或档位**（seam #5） | rebuild，新模型和档位在新会话起头时给 | 用户操作，少 | 同 A。换模型本来就没有缓存；换模型时 NRR，只换档位且只到 `t_N` 时续跑话 | 同 A |
| **F. 绕到别的模型再回来**（seam #4） | 离开时由 `request/header` 事件关掉原生；回来时 rebuild，尾部是换模型通知 | 用户操作 | 一次进程启动加整段缓存写入；回合中途切回时 NRR，回合边界切回时无 | 一次不走缓存的输入 |
| **G. DSH 重启、插件 scope 重载** | 全部 `none`。下一请求以新 user 消息结尾（事实表 §5）→ rebuild。scope 重载时 DSH 回合还开着、工具还在跑：之后以 `t_N` 结尾 → C-resume | 重启少；scope 重载在改插件配置时 | 同 F；重启那种加 NRR，scope 重载那种加续跑话 | 同 F |
| **H. 分叉**（seam #10） | 子会话新 sessionId → rebuild。父会话的原生不动，挂在委派调用上时受上限保护（6.1） | 用户分叉少；分叉子代理每次 `subagent_fork` 一次 | 每个子会话一个新进程加缓存写入（内容与父相同的部分可能命中），外加子会话的标题一次性进程；无原生加的行 | 每个子会话一个 thread 和一次不走缓存的输入 |
| **I. 中止落在结束块上**（seam #11） | 收尾时就中断挂起调用（6.2）；下一回合占位认领不了 → rebuild | 少：要求停止恰好落在那几毫秒里 | 同 F | 同 F |
| **J. 挂起超过回收时限（30 分钟），或被上限挤掉** | 关进程；DSH 带结果回来 → rebuild + C-resume | 审批等待超过 30 分钟时；上限挤掉见 6.1 | 同 A，加续跑话 | 同 A |
| **K. 上下文溢出重试**（seam #6） | retain 0 的摘要之后 rebuild；尾部多半是运行时上下文 user | 罕见：DSH 阈值远低于窗口；缺省档案下桥自己的 500000 字符安全网走不到（3.1） | 同 A，多半加 NRR；原文历史只剩最后一组调用和结果 | 同 A |
| **L. 工具边界换号**（5.2） | 在新账号上 rebuild | 额度在循环中途用完时 | 新账号缓存全冷；只到 `t_N` 时加续跑话，尾部是 user 时 NRR | 新账号一次不走缓存的输入 |
| **M. DSH 重发同一请求**（llm-retry、继续按钮） | rebuild | 出错之后 | 同 A | 同 A |

**ChatGPT 每次重建的代价是一整段不走缓存的输入。** 历史 100k token 时，一次重建就是 100k 输入，走周额度；越线区里历史接近阈值 192864，每次接近 19 万。

### 4.3 Claude 重建时原生自己加的两种行

- **续跑话（S 以工具结果结尾、T 为空，C-resume）：** 见 3.1。CLI 加一句固定的 `isMeta`「Continue from where you left off.」，模型看得到〔实测：换成暗号后模型照做〕。
  - 原生里任何时候最多只有一句：下次重建从 DSH 历史种入，不带这句。
  - 要不要接受是 D1。
- **NRR（S 以工具结果结尾、T 是 user）：** CLI 不加续跑话，但在工具结果和推入的用户消息之间写一条助手行「No response requested.」，DSH 不记〔实测一次，评审补测 `verify/out-c.json`：设了 `CLAUDE_CODE_RESUME_PROMPT` 暗号，回答里没有暗号词，store 依次追加 NRR、用户消息、回答〕。同一行也出现在 A3（`bridge-claude-v2.md` A3 行）。
  - 它进不进模型输入〔推断：进，按 CLI 的转写就是一条助手消息；评审直接核对的一次被安全分类器挡了〕。按模型看得到处理。
  - 它出现在最常见的几种重建里：摘要之后、溢出重试之后、DSH 重启之后、回合中途换模型或切回。
  - D1 不接受也躲不开：让用户发一句话，正好就是这个形状。所以它归 D3（去不掉的原生附加内容）。
  - P-C1(c) 改为逐行比对 CLI 追加的行和种子，并试一个可能躲开它的种法：把 T 的文字和最后的 tool_result 块放在同一个 user 行里种入。CLI 对这种尾巴怎么分类、会不会改加续跑话〔未测〕。躲得开就用它，躲不开就按上面处理。
- **ChatGPT：** 见 3.2。不加任何话〔实测，持久 thread〕；临时 thread 上〔未测，P-X1〕。
- **agy：** 不需要，文字种入本身就是一条 prompt。
- **D1 不接受时，** Claude 上要用续跑话的情形（只裁剪的越线 A、J、只到 `t_N` 的 E、L、M、G 里的 scope 重载）改成报错：
  - 失败码 `SUBSCRIPTION_BRIDGE_RESYNC`，不在可重试名单里；
  - 消息写明：「Claude 原生会话要按 DSH 历史重建，而原生不能在工具结果处不加一句话就接着生成。发一条消息（比如“继续”）就行，之前的工具结果会一起带上。」
  - 用户发了消息，就是尾部带 user 的 rebuild，没有续跑话，但有 NRR。
  - 频率：D6 选原样投递时，大结果循环跨过阈值后约每 4–9 步就要用户发一句（4.2 的表）；D6 选预先裁剪时约每 47 步一次。

### 4.4 界面上怎样告诉用户

- **桥提示块：** 只在本步模型看到了 DSH 没记的东西时，才在回答最前面输出一个 reasoning 块。三种情形：
  - 续跑话：「订阅桥：原生会话已按 DSH 历史重建（原因：回合中途裁剪）。Claude 运行时为续跑加了一句固定提示：Continue from where you left off.」
  - NRR：「订阅桥：原生会话已按 DSH 历史重建（原因：…）。Claude 运行时在工具结果之后插了一条助手行：No response requested.」
  - D6 的预先裁剪：「订阅桥：结果 X 按 DSH 裁剪器的格式（头 4096 + 尾 1024 字符）交给了模型；DSH 稍后会做同样的裁剪。」
  - 它进 DSH 日志，用户看得见。
  - 重建时 reasoning 一律不回放，所以它不会回到模型眼前。
- **不加任何行的重建：** 不打扰用户，只进「按会话定位用着哪个订阅」的诊断：原因、代价、用时。
- **做不到时：** 按 4.3 报错。

### 4.5 为什么不采用评审的方案 (a)

评审 seam #1 建议过：挂起时把结果交给原生、继续用它，修补推迟到下一个 user 边界。我不采用，理由有两条：

1. **会形成压缩循环。** 原生留着没裁剪的内容，报给 DSH 的用量就比 DSH 的估价大。偏大的用量一定被采信（事实表 §9），于是 DSH 每个 pre-step 都认为超阈值，反复裁剪和摘要。每次摘要还是一次打到桥上的大请求。长循环里这比重建贵得多〔推断〕。
2. **两边分叉。** 原生的上下文和 DSH 的请求从此不是同一个东西，正是 D2 要防的。
3. **原生会先撑爆。** DSH 的读数按裁剪后的表面算，原生却留着全文。按 4.2 的模拟，30 KB 结果时 DSH 到第 70 步才摘要，那时原生里约有 70 × 7.5k ≈ 52 万 token，远超 200k 窗口〔推断〕。

---

## 5. 失败与额度

### 5.1 各家信号怎样映射成 DSH 失败码

交给 selection 的就是这里的 DSH 码，`normalizeFailureCode` 已认识 `ACCOUNT_QUOTA` 等别名（`core/selection.js:41-74`）。

**判断「本步还没出内容」**：本个 DSH 流里还没输出过 `block-start`。`message_start` 和 `rate_limit_event` 都不算。

**Claude**

| 原生信号 | 依据 | DSH 码 | 首块前能换号 |
|---|---|---|---|
| `assistant.error 'rate_limit'`（CLI 自己重试完仍失败） | 声明 | `RATE_LIMIT` | 能 |
| `'billing_error'`，或正文以 `USAGE_LIMIT_ERROR_PREFIXES` 开头 | 声明 | `ACCOUNT_QUOTA`，冷却到 `rate_limit_event.resetsAt`（如果有） | 能 |
| `rate_limit_event status:'rejected'` | 声明；真拒绝的样子从没见过 | 不单独当失败，只写读数。紧接着的 `assistant.error` 或 `result` 才决定 | — |
| `'authentication_failed'`、`'oauth_org_not_allowed'`、`'account_on_hold'`、`auth_status` 失败 | 声明 | `ACCOUNT_SIGN_IN_REQUIRED`，并 `reportAuthLost` | 能 |
| `'overloaded'`、5xx、`api_retry` 用尽 | 声明 | `SERVER` | 能 |
| `terminal_reason 'prompt_too_long'` | 声明 | `CONTEXT_WINDOW_EXCEEDED` → compaction-basic 以 retain 0 摘要后重发 → rebuild（4.2 K） | 不能，换号没用 |
| `message_delta stop_reason:'refusal'` | 实测一次（评审补测 `out-c2.json`） | `CONTENT_REFUSED`，中断、`dead`，不转发 CLI 自己的重试采样（3.1） | 不能，换号没用 |
| 进程被杀或非零退出（迭代器抛错） | 实测 | `TRANSPORT` | 能 |
| 流式中 N 分钟没有任何原生事件（桥自己的停滞计时，缺省 5 分钟；`api_retry` 和心跳都算事件） | 推断 | `TIMEOUT`，中断，`dead` | 能 |
| 我们因为 signal 中断 | 实测 | `ABORTED` | — |

不打开 CLI 自己的流看门狗（`CLAUDE_STREAM_IDLE_TIMEOUT_MS`）。停滞由桥计时，一处管。

**ChatGPT**

依据是 schema，只有进程退出那一条是实测；最后两行是桥自己的计时规则。

| `turn/completed failed` 的 `codexErrorInfo` | DSH 码 | 首块前能换号 |
|---|---|---|
| `usageLimitExceeded` | `ACCOUNT_QUOTA`（重置时刻取 rateLimits） | 能 |
| `rateLimitExceeded` | `RATE_LIMIT` | 能 |
| `unauthorized` | `ACCOUNT_SIGN_IN_REQUIRED` | 能 |
| `serverOverloaded`、`internalServerError`、`responseTooManyFailedAttempts` | `SERVER` | 能 |
| `httpConnectionFailed`、`responseStreamDisconnected` | `TRANSPORT`、`STREAM_CLOSED` | 能 |
| `contextWindowExceeded` / `modelNotFound` / `badRequest` | `CONTEXT_WINDOW_EXCEEDED` / `UNKNOWN_MODEL` / `INVALID_REQUEST` | 不能 |
| 进程退出（实测：stdout 结束） | `TRANSPORT`；该进程上所有会话 `dead`，进程代号加一 | 能 |
| 流式中 5 分钟没有任何原生通知（桥自己的停滞计时） | `TIMEOUT`，`turn/interrupt`，`dead` | 能 |
| 见到调用后 2 s 内没有 `rawResponse/completed`（3.2 运行时守卫） | `UNKNOWN`，`dead`，本进程停跑工具回合 | 不换号：问题在 codex，不在账号 |

**agy：** 同 v1（文字加 `end_turn` 的识别），在门槛后面。

**认不出的失败**一律带原文以 `UNKNOWN` 抛出，不猜。

### 5.2 换号

1. **每一步都选号。** `acquireRuntime({provider, model, sessionId, prefer: 活会话的账号})`，结果是 binding。
   - 选到的账号和活会话不同 → rebuild 到新账号。什么情况下会不同，见 D5。
2. **首块前失败** → `failBeforeOutput(binding, …)`：
   - `switch` → 关掉当前原生，在新账号上 rebuild，重发；
   - `throw` → 原样抛出，带 `earliestRecoveryMs` 换算的 `providerRetryAfterMs`。
   - 无论哪种，失败过的原生会话都 `dead`：它可能已经吃下了用户消息或工具结果，下次一律 rebuild。
3. **continue 步也能换号**（v1 的 D10 取消）。
   - 原生在 A 上已经吃下了工具结果，换到 B 就是按 DSH 历史 rebuild。尾部是 `t_N` 时走 C-resume，所以 Claude 依赖 D1。
   - D1 不接受时，Claude 的 continue 步只记冷却，抛出原失败；用户下一条消息再换。
4. **出了内容以后：** `failAfterOutput` 只记冷却，绝不换号重发，`dead`。DSH 的 llm-retry 若重试，就是 4.2 的 M。
5. **autoSwitch 关闭：** 只记冷却，原样抛出。selection 已实现（`core/selection.js:326`）。
6. **`acquireRuntime` 抛的错**，照 grok 的 `selectionFailure`（`providers/grok/adapter.js:249-275`）：
   - `POOL_EXHAUSTED`：120 秒内能恢复的 → `RATE_LIMIT` 带等待时间；否则按原因给 `ACCOUNT_QUOTA` 或 `AUTH`；
   - `MODEL_NO_ALLOWED_ACCOUNT` → `MISSING_CREDENTIAL`；
   - 模型停用 → `UNKNOWN_MODEL`。

**换号的代价**

| | Claude | ChatGPT |
|---|---|---|
| 做法 | 新账号的 `CLAUDE_CONFIG_DIR` 起新进程，按 DSH 历史种入 | 新账号进程里新 thread，inject |
| 缓存 | 全冷 | 本来就不走缓存 |
| 模型看到的变化 | CLI 提醒里的账号邮箱变了；尾部是 `t_N` 时多一句续跑话，尾部是 user 时多一条 NRR | 无 |

### 5.3 额度读数

service 补 `observeQuota({provider, accountId, windows, at})`，走 `fetchOne` 写读数的同一条路径。

- **Claude：** `rate_limit_event` 的 `unifiedWindows`，用现成的 `parseClaudeRateLimitEvent`（`claude-sdk.js:142-159`）。`utilization` 是 0–1，`resetsAt` 是 epoch 秒〔实测〕。每个进程运行只来一次，不是每次采样都有〔实测〕。
- **ChatGPT：** `account/rateLimits/updated`，用 `parseCodexRateLimits`。它在回答之后才到〔实测〕，只当读数。
- **agy：** 继续定时跑 `agy -p "/usage"`。

另有一处小改：Claude 的 `seven_day` 这类全模型限额，在失败对象里带 `scope:'account'` 提示。否则冷却只挡住同一个模型（`MODEL_SCOPED_QUOTA_PROVIDERS`，`core/selection.js:38`），换个模型还会在同一账号上白撞一次。

---

## 6. 资源与泄露

### 6.1 每个会话占什么，何时回收

| | Claude | ChatGPT | agy（门槛后） |
|---|---|---|---|
| **每个活会话** | 一个 CLI 子进程 205–225 MB〔实测〕；一个进程内 MCP Server；store 环形缓冲（≤4 MB） | 账号进程里一个临时 thread。零回合、2 个工具的空闲 thread 约 3 MB〔实测：1/5/20 个时 90/104/148 MB，空闲进程 66 MB〕；1–4 个短回合后单 thread 的进程 94–106 MB，即每 thread 多 4–16 MB〔实测〕；长历史、完整 DSH 工具表〔未测，第 2 期浸泡测〕 | 账号进程（约 200 MB）里一个 session；一条 MCP 路径 |
| **一次性调用** | 每次一个临时 CLI 进程，跑完即关 | 每次一个临时 thread，跑完即 unsubscribe | 每次一个 session |
| **闲置回收** | `idle` 满 10 分钟关进程 | `idle` 满 30 分钟 `thread/unsubscribe`。卸载靠进程级 `-c thread_unload_delay_secs`（3.2）：不设时，30 s 后 20 个仍全部加载〔实测〕 | `idle` 满 30 分钟 `session/close`，关 MCP 路径 |
| **挂起回收** | `suspended` 满 30 分钟：中断、关进程，状态 `none` | 同左：`turn/interrupt`、unsubscribe | 原生 3 分钟自己断 |
| **事件回收** | `session/disposed`；`request/header` 换走了路由 | 同左 | 同左 |
| **上限** | 见表下「Claude 进程上限」 | 每个进程加载的 thread 上限 64、RSS 400 MB（暂定，第 2 期带回合的浸泡测完再定）。超了就**排空回收**：旧进程不再开新 thread，新 thread 开在新进程上；旧进程上的回合各自结束后它的会话变 `none`，最后一个 thread 卸载后关掉旧进程。不等「没有进行中的回合」，免得并发时永远等不到 | 同 ChatGPT |
| **进程退出** | 跟着会话走 | 无 thread 满 10 分钟就关进程 | 同左 |

**Claude 进程上限**（活 CLI 进程，一次性进程也算在内）：软上限 8、硬上限 16。

- **受保护的会话，不会被挤掉：**
  - 有排队中或进行中的一次性调用、且 `sessionId` 相同的会话（摘要、auto-review 都在主会话挂起时来，带同一个 `sessionId`，2.6）；
  - 挂起在委派调用上的会话：P 里有调用的工具名在 `delegatingTools` 里（缺省 `subagent`、`subagent_fork`、`spawn` 一类，第 0 步按 DSH 实际工具表核对，可配置）。它在等子会话，子会话及其标题调用正是让进程数上涨的那一批；
  - 正在 `streaming` 的会话。
- **超软上限：** 从不受保护的会话里先关闲置最久的 `idle`，再关挂起最久的 `suspended`（它回来时按 J 重建）。一次性调用不因超软上限触发挤掉。
- **到硬上限时来了新请求：**
  - 一次性调用和主请求都先按上面的顺序挤掉一个不受保护的会话；
  - 摘要（`purpose:'compaction'`）一次性调用另有一条：到硬上限时，直接关掉它所服务的那个会话的原生，把名额让给摘要。摘要成功后历史的头部变了，那个会话下一步本来就要重建（4.2 A），不多花什么；摘要失败时多一次重建；
  - 其它一次性调用没有可挤的就排队，最多 2 分钟；仍无名额，就挤掉它所服务的那个会话（代价一次 J 类重建加续跑话）。所以不会出现「挂起的会话等它的一次性调用、一次性调用等名额」的互相等待；
  - 主请求没有可挤的就最多等 30 s；仍无名额，以 `SERVER` 失败，带 `providerRetryAfterMs`，消息写明「本机订阅桥进程已满」。不经 selection，所以不给账号记冷却；DSH 的 llm-retry 按 `maxRetries:2` 再试。
- **两种突发写进 6.4 压力测试：** 一步 10 个并行调用各起一次 auto-review（`agent-loop/src/constants.ts:6` 并行上限 10，`auto-review/src/index.ts:740-762` 每个执行各审一次〔读〕；是否真并发〔推断〕；本机没装 auto-review）；分叉或 spawn 子会话连同各自的标题调用，父会话挂在委派调用上。

- **数字的依据：**
  - Claude 一次性进程：一次摘要加一个标题可能和主进程同时在，峰值约 3 × 210 MB〔推断〕。
  - Codex 卸载后 RSS 不还给系统，但会被复用：三波各 20 个 thread 最后停在 160 MB〔实测〕。所以只有回收进程才能真正降下来。
  - 评审测到的每个 thread 11–15 MB 来自桥会关掉的功能（apps、plugins 等）：同样 20 个 thread，那组参数是 304.5 MB，桥的参数是 148 MB〔实测〕。
- **挂起回收为什么定 30 分钟：** 实测最长挂起 420 s〔实测〕，30 分钟超出了证据。P-C2、P-X5 各测一次 35 分钟挂起。
  - 30 分钟也在 Claude 的 1 小时缓存期之内。
  - 原生在 30 分钟前自己断了（`Lu` 上限、codex 未知的时限）：MCP 处理函数收到 abort，或 item 变成 failed → `dead`，按 J 处理。
- **插件销毁或宿主退出：** 依次关闭全部原生，作废全部 pending。
- **宿主没来得及收尾就死了（SIGKILL、崩溃；C1，方案第 10 节）：** 收尾跑不到，Claude 的 CLI 不跟着退（stdin 到头后等着的调用以「Stream closed」失败，它带着失败的结果接着向上游发请求）。
  所以桥在本进程第一次起 CLI 之前起一个看守进程（`bridge/orphan-watcher.js`，标准输入是宿主攥着的一根管道），把每个 CLI 登记给它；管道到头而没收到体面收尾的话，
  它立刻把登记的、还活着的 CLI 连同后代 SIGKILL（POSIX 上 CLI 自领进程组、对整组发；Windows 上 `taskkill /T /F`），Linux 上动手前核对启动时刻防误杀。
  体面收尾（SIGTERM、插件重载）照旧关原生，只多告诉看守进程宽限 2 s，到点还在的才杀；这之后一个 CLI 都不再起（那时还在等令牌或种子文件的开会话以 `TRANSPORT`「订阅桥已关闭」失败，不换号、不记冷却；C3）。看守进程起不来时路由照常工作，此刻表的 `orphanGuard` 写 `unavailable` 与原因。
- **不落盘：** 重启后没有什么要恢复的。

### 6.2 流的收尾：显式迭代器（对照 Grok 复盘）

**为什么不用 `async function*`**

- 停在 `await 信箱` 上的生成器，`return()` 要等下一个事件到了才跑 `finally`：评审补测 3 s，v2 探针 2 s〔实测〕。原生安静时（CLI 退避重试、网络卡住），收尾就一直不发生。
- DSH 的包装层自己就是一个生成器，`await iterator.next()` 不和 signal 赛跑（`llm/index.ts:1116`〔读〕）。所以从 DSH 那边看，**只有 signal 监听能保证立即收尾**〔实测：内层显式迭代器 + 外层 DSH 形状的生成器，只 `return()` 要等 2 s，`return()` 加 abort 在 100 ms 内收尾〕。

**样式**（`bridge/stream.js`，与 `bridge-claude-v2.mjs` 的 `bridgeIterator()` 同构）

```js
function bridgeStream(session, options) {
  // 已经中止的 signal 上 addEventListener 永远不会触发，所以先查：不选号、不起任何原生工作
  if (options.signal?.aborted) return abortedIterator(options.signal)   // 第一次 next() 抛 LlmError ABORTED

  let finished = false
  let endedResolve
  const ended = new Promise((resolve) => { endedResolve = resolve })
  const mailbox = session.attach()                // 有界：8 MB，超了以 TRANSPORT 结束
  let finishYielded = false                       // 已经交出 finish、还没交出 done
  const onAbort = () => { void finish('abort') }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  async function finish(why) {                    // 只跑一次；done / return / throw / signal / 抢占 / 停滞 都到这里
    if (finished) return
    finished = true
    endedResolve()
    const steps = [
      () => options.signal?.removeEventListener('abort', onAbort),
      () => session.detach(mailbox),
      // 只有 done 让原生活下去。其它任何结束，无论状态是 streaming 还是 suspended
      // （包括「原生已采样完、finish 还在信箱里没被取走」和「finish 已交出、done 没被取走」），
      // 原生都可能挂着 DSH 没记下的调用：中断并关掉，dead
      () => (why === 'done' ? undefined : session.killNative(why)),
      () => releaseBinding(),
    ]
    for (const step of steps) {
      // 各步独立、各有时限（CLEANUP_STEP_MS，缺省 5 s）；失败或超时记日志并上报，不吞
      try { await withDeadline(step(), CLEANUP_STEP_MS) } catch (error) { report(error, why) }
    }
  }

  const it = {
    async next() {
      if (finished) return { done: true, value: undefined }
      if (finishYielded) { await finish('done'); return { done: true, value: undefined } }
      const item = await Promise.race([mailbox.take(), ended.then(() => null)])
      if (item === null) return { done: true, value: undefined }
      if (item.type === 'finish') finishYielded = true
      return { done: false, value: item }
    },
    async return() { await finish(finishYielded ? 'returned-after-finish' : 'return'); return { done: true, value: undefined } },
    async throw(error) { await finish('throw'); throw error },
    [Symbol.asyncIterator]() { return this },
  }
  return it
}
```

`session.killNative(why)`：作废 pending 表、发中断（Claude `interrupt()`，Codex `turn/interrupt` 或 `thread/unsubscribe`），再关闭。子进程在时限内没退出就 SIGKILL，并上报「原生子进程卡死」。实测正常情况下中断约 10 ms、子进程 1.04–3 s 内退出（3.1），时限只为卡死的子进程设。

**几条硬规矩**

1. **交出 `finish` 之后不再 await 原生。** 下一次 `next()` 直接返回 `done`（事实表 §6.1 的危险窗口）。DSH 的包装层拿到 done 后不再调 `return()`（`completed = true`，`llm/index.ts:1124-1136`〔读〕）；即使调了，`finish` 已跑过，是空操作。
2. **除 done 之外的结束一律关原生。** 这包括三种以前漏掉的窗口：
   - `return()` 落在 finish 之后、done 之前：DSH 没有记下这些调用（`agent.ts:484-488`〔读〕）；
   - 原生已经采样完（状态 `suspended`），usage 和 finish 还在信箱里，DSH 就走了：DSH 同样没记下调用；
   - 流式中途被丢下。
   - 另有一种桥看不到的：DSH 拉到了 done，随后在 `agent.ts:488` 又被中止。DSH 记下的中断消息带着这次的 nonce，但不含工具调用（`agent.ts:492-509`，`assembler.ts:164-180`〔读〕），所以 nonce 能对上、调用 id 集合对不上，认领失败 → rebuild（2.3）。结果安全，账本也不会记错。
3. **signal 是主路径。** DSH 是否在每种提前结束（停止按钮、子代理超时、宿主关闭）都 abort `options.signal`〔未测，P-D1〕。没有 abort 的那种，靠三样兜底：下一个请求到来时的抢占（2.7）、流式停滞计时（5.1，缺省 5 分钟）、回收计时。只有 `return()`、没有 abort、原生又一直安静时，DSH 的包装层停在 `await iterator.next()` 上（`llm/index.ts:1111-1136`〔读〕），`return()` 进不来，收尾要等停滞计时或抢占：这是有上界的等待，6.4 专门测它。
4. **抢占：** 同一键来了新的主请求而旧流没结束 → `finish('preempted')`，不等。
5. **长期存活的 signal 上不叠 `AbortSignal.any`。** 监听用完即摘。

**泵与信箱**

- 每个原生会话一个泵，始终在读：Claude 一直 `for await` SDK 迭代器；Codex、agy 一直读 stdout 行。
- 有流挂接时事件进信箱，上限 8 MB。
- 没有流挂接时只更新状态，不存事件。这时原生产出内容（心跳和额度事件除外），就是没人接的产出：中断、`dead`。
- **pending 表每项只存：**
  - Claude：`toolUseId` 和 resolver；
  - Codex：(进程代号, RPC id)、`callId` 和 resolver。
- **pending 表在这些时候清空：** 回合结束、中断、进程退出、会话关闭。

### 6.3 评审找出的三条遗漏路径

1. **Codex thread 内存与卸载（evidence #6）：**
   - 进程级 `-c thread_unload_delay_secs` 覆盖所有 thread，包括一次性 thread；闲置时 `thread/unsubscribe`，等 `thread/closed` 确认；
   - 每个进程限 64 个加载 thread，RSS 超 400 MB 就排空回收（6.1）；
   - 一次性调用的 thread 用完即 unsubscribe。
   - 新探针给的数字：零回合的空闲 thread 约 3 MB，卸载后内存会被复用、不再累积〔实测〕；有回合、长历史的 thread 更大，第 2 期浸泡测。
2. **停在 await 上时的 `return()`（evidence #5）：** 用 6.2 的显式迭代器；signal 监听直接唤醒。
3. **一次性路径被禁止的选项组合（evidence #4）：** 改成 2.6 的文字一次性调用。`persistSession:false` 与 `sessionStore` 不同时出现，有单元测试；一次性进程计入上限并排队。

### 6.4 压力测试：不过就不算完成

1. **假 runtime 三个：** 假的 SDK `query()`、假的 app-server（node 子进程）、假的 ACP agent。三个都在被丢弃后继续发送；都能被设成「永远沉默」，也都能被设成「卡死」（不理中断、不理关闭）。
2. **走 DSH 真实的包装层：** 请求经安装版 DSH 的 llm 服务 `stream()` 发出（`llm/llm/src/index.ts:1100-1137` 那一层：`await iterator.next()` 不和 signal 赛跑，`return()` 只在 `finally` 里），桥作为已注册的适配器。直接调桥的迭代器只作单元测试，不算压力测试通过：评审指出探针 E 那种失败（只 `return()` 时等原生下一个事件）只在包装层后面出现。
3. **连续 5000 次请求：**
   - 20% 中途 `return()` 加 abort；
   - 15% 只用 signal 取消，其中一半是在 `next()` 等待时取消、假 runtime 永远沉默；
   - 10% 只 `return()`、不 abort、假 runtime 永远沉默；
   - 5% 进来时 signal 已经中止；
   - 5% 原生已采样完、finish 还在信箱里时中止；
   - 10% 在 finish 之后、done 之前 `return()`；
   - 5% 挂起后不再回来；
   - 10% 触发 rebuild；
   - 10% 一次性调用（摘要、标题、auto-review），与主请求并发；
   - 其余正常跑完。
   - 另加三个专项：一个挂起的主会话上同时来 10 个 auto-review 一次性调用；父会话挂在委派调用上时起 4 个分叉子会话，各带标题调用；硬上限被挂起会话占满时来一个摘要调用。
   - 再加卡死专项：假子进程不理中断和关闭。
4. **断言：**
   - signal 取消后 10 ms 内中断被调用，键被释放；
   - 只 `return()`、原生沉默时，在停滞计时（测试里设 2 s）加 1 s 内中断被调用、键被释放；
   - 进来时 signal 已中止的，没有起任何原生工作；
   - 每个被丢弃的进行中回合都中断了；采样完但 finish 没被取走的，原生被关掉；
   - 卡死的假子进程在时限内被 SIGKILL，且有上报；
   - `process.getActiveResourcesInfo()` 回到基线；
   - 强制 GC 后堆不随请求数增长；
   - signal 上没有残留监听；
   - 假时钟下 pending 表、信箱、BridgeSession、一次性队列都归零；
   - 进程数从不超过硬上限；三个专项里，受保护的会话没被别的会话的请求挤掉，没有互相等待卡住，排队的一次性调用都在 2 分钟内拿到名额。
5. **真 app-server 浸泡**（第 2 期）：
   - 零回合：`thread/start` ×200（分 10 波），每波 unsubscribe 后核对 `thread/loaded/list` 为 0、RSS 不随波数增长，超阈值时进程被排空回收；
   - 带回合：每个 thread 用完整的 DSH 工具表、跑 5–20 个回合，量每 thread 的增量，据此定 64 个和 400 MB 两个阈值。

### 6.5 service 要补的

- **`native.acquireRuntime({provider, model, sessionId, prefer})`：** 和 `acquireNative`（`host/service.js:973-986`）同样只查内存、不做发现，候选是这家的 runtime 槽账号。
  - 现有的 `acquire` 每次 `await discover()`（953-966），每步调用太重。
- **`selection.begin` 加 `prefer`：** 这个账号可用时排第一。与置顶的先后见 D5。
- **`observeQuota`**（5.3）。
- **按会话查询 `bridgeSessions()`，给诊断用：** 账号、状态、最近一次重建的原因和代价。

---

## 7. 分期

### 第 0 步：开工前（不写产品代码）

**主人确认第 9 节的 D1–D6。**

**探针**（Claude 的用 3.0 的确切白名单环境跑；除 (f) 外每个只需几次 haiku/low 或 luna/low 采样；额度不是约束）：

- **P-C1 Claude 续跑细节：**
  - (a) 种子以一条消息三个调用、三个结果（乱序）结尾，C-resume。看是否全用上。（两个结果倒序已由评审补测过一次。）
  - (b) C-resume 采样里模型必须调一个 DSH 工具，重复 5 次。看 `system/init` 的 tools 和 MCP 状态、调用到没到。不行就依次试 3.1 末的两条预案。
  - (c) 重建时 CLI 追加的全部行：对「S 以工具结果结尾 + 推一条用户消息、不设续跑开关」和「C-resume」两种形状，把 store 收到的每一行和种子逐行比对，列出全部追加行（已知有 NRR 和续跑话），并用暗号核对 NRR 是否进了模型输入。再试一种可能躲开 NRR 的种法：T 的文字和最后的 tool_result 块放在同一个 user 行里（4.3）。
  - (d) 全新会话带 store、不 resume，有没有本地文件残留。
  - (e) SDK 目录有没有上下文窗口字段。
  - (f) 生产模型：在 sonnet、opus 上，用 DSH 缺省档位（自适应 thinking），各跑一次 C-resume、一次「种子以工具结果结尾 + 用户消息」、一次 31 行种入。看不带 thinking 块的种入 tool_use 会不会被拒，回答是否用上种入的结果。
  - (g) max_tokens 时挂着的调用：`CLAUDE_CODE_MAX_OUTPUT_TOKENS` 设小，第一个调用在 `message_stop` 之后再挂约 10 s 才答，记下回答之前 CLI 发了什么、回答之后续跑是否干净。
- **P-C2 Claude 长挂起：** 显式 per-server `timeout` 40 分钟，挂 35 分钟再答，同一回合继续。顺带从 CLI 读出 `Lu` 的值。
- **P-D1 DSH 录请求**（不花订阅额度）：在一个临时档案里注册一条测试路由，挂一个脚本化的假模型。窗口由这条路由的 `resolveModel` 报：`compaction-basic` 的 `modelPolicies` 没有窗口字段（`config.ts:26-36`），窗口只来自 `resolveModelInfo`（`index.ts:349-358`）〔读〕。
  - 主测：窗口 200000（真实值），每步调一个工具，结果分别 10、30、50 KB，各跑 150 步。
  - 每次越线记：只裁剪还是摘要、裁下多少、裁剪后读数、请求尾部的形状（只到 `t_N` 还是带 user，user 从哪来）。和 4.2 的模拟逐步对照，偏差大就改 4.2 的表和 D1、D6 的说法。
  - 辅测：窗口 100000，核对日志里的阈值等于 `min(80000, 100000 − 65536) = 34464`。
  - 另记：system 增量和工具表变化的次数（开关一次 plan mode）；摘要和标题调用的时机与并发；摘要后请求里有没有空 system 消息；停止按钮、子代理超时时 `options.signal` 是否 abort；插件 scope 重载后 `replayState` 是否还交回；根 ctx 能否收到预设会话的 `session/disposed`（它经 `ctx.events.dispatch('emit', [carrier, …])` 发出，`session/src/index.ts:148-150,1068`，评审引用，能否收到取决于 cordis 的 carrier 过滤）；DSH 的委派类工具名（6.1 的 `delegatingTools`）；怎样拿到会话的工作目录。

**第 1 期开工的条件：** P-C1、P-C2、P-D1 有结果，D1、D3、D5、D6 已定。

### 第 1 期：公共骨架 + Claude

**交付**

- `bridge/` 全部核心与 Claude 驱动、路由注册；
- 6.5 的 service 补充；
- 「桥诊断」脚本：对同一个 DSH 会话，并排列出 DSH 消息指纹和 store 环形缓冲里原生实际收到的行；按会话列出每次重建的原因、尾部形状、原生加的行。

**离线验证（不联网，全部要过）**

1. 对账表驱动测试：2.3 每条规则（含「nonce 对上、调用 id 集合对不上」和空 system 消息），2.5 表里每一行，4.2 的 A–M 每种情形，D1、D6 各两种取值下各一遍。
2. chunk 协议：把桥的输出过 DSH 的 `BlockAssembler` 和 token-meter，断言：
   - `replayState` 保留，块数对得上（`assembler.ts:141-143`）；
   - usage 在 finish 前；
   - finish 后立即 done；
   - 一个流跨两次采样时，token-meter 读到的基线等于最后一次采样的数，不是两次之和。
3. 6.2 的显式迭代器单测；6.4 压力测试（走 DSH 真实包装层）。
4. 失败映射（含 `refusal`、停滞计时）；与 selection 的集成，包括：
   - 首块前换号；首块后绝不换号；
   - continue 步换号走 rebuild；
   - autoSwitch 关闭时只记冷却；
   - 本机进程满时以 `SERVER` 失败且不给账号记冷却。
5. 环境白名单：继承来的 `MCP_TOOL_TIMEOUT`、`MAX_MCP_OUTPUT_TOKENS` 不进子进程。
6. 一次性路径：`persistSession:false` 与 `sessionStore` 不同时出现。
7. 带 compaction-basic 的集成测试：从 DeepSeek 路由切到每个桥模型不报 `MODEL_SWITCH_COMPACTION_FAILED`。
8. 500000 字符安全网：假工具返回 60 万字符，走溢出 → retain 0 摘要 → rebuild，模型看到的与 DSH 记的一致。
9. D6 选预先裁剪时：桥交出的裁剪版与 DSH 裁剪器对同一内容的输出逐字节相同。

**真账号验证（缺省 Claude 账号，`dsh web`；每项用桥诊断核对两边一致）**

缺省用 haiku/low；第 1、7 项另在 sonnet、opus 上用 DSH 缺省档位各跑一次。

1. 多轮带工具调用；
2. 审批挂 12 分钟再批准：尾部带时间读数，走 continue；读数照推给同一个原生（`priority:'next'`），线上在交结果的那一次请求里：DSH 0.2.3-alpha.2 在那条 user 消息里，DSH 0.3 是结果之后单独一条带外框的 system 消息（不剥外框）；
3. 挂起期间插话；
4. 流式中途停止；
5. 审批中停止，然后发新消息；
6. 挂起中重启 DSH；
7. 真实窗口下的长读码循环：每步读一个约 30 KB 的文件，跑 80 步，跨过首次越线和至少一次摘要。数出越线次数、重建次数、每种原生加的行、桥提示块、每次重建的缓存写入 token；
8. 用户在回合结束处分叉；父会话挂在 `subagent_fork` 上时起分叉子代理；
9. DeepSeek → Claude → DeepSeek → Claude，包括回合中途切换；
10. 回合中途换模型、只换档位；
11. 大结果：在去掉 spill-policy 的测试档案里，300k 字符的结果原样到达；600k 字符的结果在请求发出前已被 DSH 裁剪（核对桥收到的是裁剪版），安全网只在离线第 8 项里走；
12. 回合中途开关 plan mode；
13. 额度事件进了读数；用第二个 Claude 账号测工具边界换号。

**停止条件**

- **P-C1(a) 或 (b) 失败且预案无效：** Claude 第 1 期按「D1 不接受」交付，报告主人；D6 必须选预先裁剪。
- **P-C1(f) 在 sonnet 或 opus 上种入被拒或答错：** 先停，重新设计种入格式。
- **按越线算的重建多于预期：** 场景 7 或 P-D1 里，重建次数多于「越线次数 + 头部变化次数（模型、档位、工具表、换号）+ 回收」，即桥自己多出了重建 → 先停查原因。重建次数与越线次数相符而主人嫌多，按 D6 改。
- **6.4 压力测试不过：** 不交付。

### 第 2 期：ChatGPT（D2 定了才做）

**开工前探针**

- **P-X1：**
  - 临时直连 thread 上 inject 加 `turn/start {input:[]}` 能续跑，raw 事件在 inject 后仍在；临时 thread 上种入 31 行后模型答对；
  - 生成的目录里调高 `truncation_policy` 后，60k token 的结果原样到达：结果经实际路径（`item/tool/call` 的回答）交回，末尾放一个暗号，要模型原样复述；inject 回显只说明送进去了什么，不说明模型看到了什么，不作依据；
  - 两个 thread 同进程同时跑回合；
  - 原生压缩的事件名和配置键。
- **P-X4（不是门槛）：** 挂起时 steer，30 次，数重复调用；0 次才把 steer 作为优化打开（3.2）。
- **P-X5：** 挂 35 分钟。

**交付**

Codex 驱动、目录生成、启动自检与运行时守卫、thread 与进程回收（进程级卸载延迟、排空回收）、读数事件。

**验证**

- 离线部分同第 1 期，外加假 app-server 和 6.4 第 5 条的真 app-server 浸泡（零回合和带回合两种）。
- 真账号跑第 1 期的场景，第 11 条改成 60k token、带末尾暗号。

**停止条件**

- 启动自检没有 raw 事件；
- 真账号验证里运行时守卫触发过（`rawResponse/completed` 没来）；
- `truncation_policy` 调不高。

任何一条成立，ChatGPT 只交付「不带工具的文字模型」（3.2 末）。

P-X1 的临时 thread 续跑或种入不成立时不停：改用非临时 thread（仍只 `thread/start`、从不 resume，C2 就是这样实测成功的），代价是在主人的 Codex 历史里留记录，报主人后再做。

### 第 3 期：Antigravity（实验性，默认关）

- 先跑 G1（按 3.3 记三件事）、G2、v1 的 V6，以及 MCP transport 计数。
- G1 不过：不做，只保留账号与额度。
- G2 不过：只在主人手动打开时提供，模型说明写明「工具（含审批等待）超过 3 分钟，会话退化成文字重建」。
- 交付：agy 驱动、回环 HTTP MCP 端点（桥管生命周期）、许可过滤、文字重建、错误文字分类。

### 第 4 期（可选）

- 结构化的一次性调用，以复用缓存；
- Claude 的 `tools/list_changed`，以免工具表变化时重建；
- 只换档位时试 `applyFlagSettings`；
- 重建时拼接原生自己写的行，以保住缓存；
- 图片。

---

## 8. 评审意见的处置

8.1、8.2 是 v1 的 30 条，8.3 是第二版评审的 20 条新意见。原文和逐条记录在 `model-bridge-review.md`。

处置类别：
- **改设计**：设计变了；
- **改标注**：设计不变，证据标记或说法更正了；
- **新证据解决**：新探针或事实表回答了；
- **接受限制**：写明代价。

### 8.1 v1 评审：seam 视角

| # | 问题（缩写） | 处置 | 在本文哪里 |
|---|---|---|---|
| 1 | 每步前都可能裁剪或摘要，回合中途也会，前缀被改写；请求以工具结果结尾 | **改设计。** 一律 rebuild；以工具结果结尾的用已实测的 C-resume。频率按压力越线计：每次越线 DSH 都裁短已投递的大结果，所以每次越线一次重建，大结果循环跨过阈值后约每 4–9 步一次（模拟，P-D1 实测）；只裁剪的那些都带续跑话。能少重建的唯一办法「预先裁剪」交主人定（D6）。事实表更正两点：最后一组调用和结果总在尾部原文里（`cb/region.ts:136-155`）；摘要后请求常以 DSH 重新放入的运行时上下文 user 结尾，那些重建不需要 C-resume，但有 NRR | 2.3、2.5、4.2、4.3、4.5、D1、D6 |
| 2 | system 增量插在历史中间；工具表变化同样 | **改设计。** 只把开头的 system 当提示；中途 system 以 `[system]` user 文字投递，不重启；工具表变就 rebuild。事实表指出评审有一处说错：摘要之后头部 system **会**被重写，后面的增量清空（`system-prompt/src/index.ts:846-859`），这正好与 A 是同一次重建 | 2.3、2.5、4.2 B–D |
| 3 | `resolveModel` 不给窗口，切不进来，压力压缩也失效 | **改设计。** 一律给 `context.contextWindow`，且大于 65536；不设 `defaultMaxTokens`。事实表更正引用：web 下 compaction-basic 由预设挂载，`web-app:613` 其实是关掉宿主层那一份 | 3.0 |
| 4 | 绕到别的模型再回来落在没定义的分支；挂起的调用没被中断 | **改设计。** 前缀对上而 R 不是 continue 或 new-turn 一律 rebuild；rebuild 先中断再关旧原生；离开时监听 `request/header` 提前关 | 2.3、2.7、4.2 F |
| 5 | 回合两步之间换模型或档位，原生仍用旧模型 | **改设计。** 头部包括模型和档位，变了就 rebuild，新会话起头时带新值 | 2.3、4.2 E |
| 6 | DSH 会绕过重试策略重发失败的步 | **改设计。** 重试被当作正常的 rebuild，`maxRetries` 改为 2。溢出重试是 retain 0 的整段摘要（`cb/index.ts:320-326`），只作安全网：缺省档案下桥的 500000 字符上限走不到，走到时接受丢掉原文历史并写明。事实表指出评审一半说错：image-offload 只在适配器抛 `IMAGE_OFFLOAD_REQUIRED` 时触发，桥从不抛 | 3.0、3.1、4.2 K、M |
| 7 | DSH 重启不是 C-resume；崩溃时正在流的内容没交代 | **改设计。** 重启后状态 `none`，下一请求以 user 结尾，rebuild 不加续跑话，但 CLI 会加 NRR（评审补测一次），列入 D3；崩溃时的半截输出无关，因为从不复用原生转写。事实表补充：那条 user 可能是系统生成的，也可能为空 | 2.2、2.5、4.2 G、4.3 |
| 8 | 一次性路径不适合真实调用方 | **改设计。** 提示 = `options.system` + 开头 system；`temperature`/`stop` 忽略不抛；历史写成文字，不需要工具表；一次性进程计入上限，但按 `sessionId` 保护它所服务的会话，挂在委派调用上的会话也受保护，到硬上限时的行为写明。事实表：auto-review 本机没装 | 2.6、6.1 |
| 9 | 按原生回合累计的用量抬高压力读数 | **改设计。** 只报单次采样用量；Claude 不用 `result.usage`；ChatGPT 一个流跨两次采样时只报最后一次，绝不相加；agy 不报；chunk 协议测试加 token-meter 断言 | 3.1、3.2、3.3、7 |
| 10 | 分叉子代理和回合中途的用户分叉没考虑 | **改设计。** 子会话一律按 DSH 历史 rebuild，从不 `forkSession`，父会话原生不动。事实表指出评审有一处说错：分叉子代理的种子只到父会话最后一个 `turn/end`，进行中的回合不进种子；回合中途分叉只能经远程 API 的 `atSeq`，网页界面只在回合结束处分叉 | 2.5、4.2 H |
| 11 | 中止落在 finish 传递途中，DSH 没记调用而原生还挂着；replayState 会丢 | **改设计。** 交出 finish 后立即结束；finish 后 `return()` 就中断挂起调用；占位认领退而用调用 id + 文本哈希；认领不了就 rebuild；加 `BlockAssembler` 协议测试。事实表补充：finish 已 push、迭代未结束时中止也一样丢调用 | 2.3、6.2 |
| 12 | 会话离开内存有事件，没用 | **改设计。** 监听 `session/disposed` 关原生；计时与上限作兜底。根 ctx 能否收到（cordis 的 carrier 过滤）〔未测，P-D1〕 | 2.7、6.1 |
| 13 | Claude 的 `max_tokens` 没映射，已派发的调用没人答 | **改设计，有新证据。** 调用只在 `content_block_stop` 后输出；max_tokens 时有完整已派发的调用就按 `tool-calls` 结束（CLI 也丢掉了被截的那个，实测）；一个都没有就 `max-tokens` 加中断、`dead`（CLI 会自己注入恢复提示，实测） | 3.1 映射表 |

### 8.2 v1 评审：evidence 视角

| # | 问题（缩写） | 处置 | 在本文哪里 |
|---|---|---|---|
| 1 | ChatGPT 的采样结束信号在回答之后才到，每个工具步都会死锁 | **新证据解决。** `rawResponse/completed` 9/9 在回答前到达；驱动按它重写；从不 resume，因为 resume 后信号消失；第二个实验依赖列为 D2 | 3.2、D2 |
| 2 | 大结果被 CLI 换成「存到文件」的指示，模型看不到 DSH 的结果 | **改设计。** Claude：工具 `_meta` 标 500000，实测 300k 原样到达；超过 500000 是安全网（3.1）。ChatGPT 调高 `truncation_policy` 仍未测，是第 2 期的停止条件，P-X1 用末尾暗号经实际回答路径核对，不靠 inject 回显。agy 在门槛后 | 3.1、3.2、7 |
| 3 | 继承的 `MCP_*` 变量会限死挂起或截断结果 | **改设计。** 子进程环境改白名单（探针用的是黑名单，白名单本身由 P-C1、P-C2 实跑）；显式设 per-server `timeout` 和 `MAX_MCP_OUTPUT_TOKENS`；不开 CLI 看门狗，由桥自己计停滞 | 3.0、3.1、5.1、7 |
| 4 | 一次性路径用了 SDK 禁止的组合；一次性进程不受上限约束 | **改设计。** 改为文字一次性调用（实测）；组合有测试守着；计入上限，到硬上限时先挤不受保护的会话再排队，不会互相等待；压力测试含一次性调用；ChatGPT 一次性 thread 靠进程级卸载延迟真正卸载 | 2.6、6.1、6.3、6.4 |
| 5 | 停在 await 上的生成器收不到 `return()` | **改设计。** 显式迭代器加 signal 唤醒（v2 实测 SDK 上 8 ms 收尾）；新请求抢占旧流；除 done 外一律关原生；已中止的 signal 先查；收尾每步有时限；只 `return()`、原生沉默时由停滞计时兜底；压力测试走 DSH 真实包装层 | 6.2、6.3、6.4 |
| 6 | Codex 每个 thread 11–15 MB，unsubscribe 不卸载 | **新证据解决，并改设计。** 用桥的参数，零回合空闲 thread 约 3 MB（有回合的更大，第 2 期带回合浸泡）；卸载要靠 `thread_unload_delay_secs`，实测有效，改为进程级设置以覆盖一次性 thread；内存复用不累积；加 thread 上限和排空回收 | 6.1、6.3、6.4 |
| 7 | agy「只能逐次拒绝」从没观察到，却标了实测 | **改设计（改标注）。** 标为〔未测〕；G1 要记三件事；内置工具没请求许可就出现时，取消回合、`dead`、报错 | 3.3 |
| 8 | `rate_limit_event` 在消息之后才到，不是每次采样都有 | **改设计。** 只当读数；失败从 `assistant.error`、`result`、`api_retry` 判断；commit 只看第一个内容块。新证据：每个进程运行一次，10/11 在 `message_stop` 后，1 次在消息中途 | 3.1、5.1、5.3 |
| 9 | ChatGPT 的修补路径都只有 code mode、临时 thread 或 schema 的证据 | **新证据解决，设计绕开。** 新证据：直连模式下 inject 加空 input 续跑、重启后记得、revert 都实测过，但都在持久 thread 上。桥只用 thread/start + inject，不用 revert/fork/resume。临时 thread 上的同一组合仍待 P-X1，不成立就改用非临时 thread（仍不 resume） | 1.2、3.2、7 |
| 10 | Claude 种入证据只有一份 4 行的转写 | **新证据解决，设计绕开。** 新证据：31 行、两调用、倒序结果、5 个外家模型名、三种 thinking 都实测接受，两个结果倒序的 C-resume 评审补测通过一次；「种入的 thinking 不进模型输入」是推断。全部只在 haiku/low 上，生产模型由 P-C1(f) 核对。桥只种自己生成的行，从不截断 CLI 写的转写 | 1.2、3.1、4.1、7 |
| 11 | 回收用 interrupt 写下的合成行和 A′ 改写的不一样 | **改设计（设计绕开）。** 不再改写或续用原生转写；回收就是关掉，回来时按 DSH 历史重建 | 4.1、6.1 |
| 12 | agy 共用进程下 MCP 连接从不释放 | **改设计。** 桥管 transport 生命周期，关会话即关，进程退出即作废挂起；G 阶段数 transport | 3.3 |
| 13 | 重启或 scope 重载后 replayState 拿不到，占位认领不了 | **改设计。** 事实表：`forAdapter` 比的是当前注册（`llm/index.ts:1009-1023`），重载后应照样交回〔推断，P-D1 核对〕。设计上：认领可退回调用 id + 文本哈希；重载后本来就是 `none` → rebuild；scope 重载时回合还开着的那种走 C-resume，频率写明 | 2.3、4.2 G |
| 14 | 实测最长挂起 420 s，60 分钟回收超出证据 | **接受限制。** 挂起回收定 30 分钟，仍超出证据；原生若更早断开就按 J 重建，代价写明；P-C2、P-X5 各测 35 分钟 | 6.1、7 |
| 15 | 直连模式下 steer 后 luna 重发了同样的调用 | **改设计。** 现在就定：ChatGPT 挂起时不 steer，continue 的尾巴里有 system/user 就 rebuild；P-X4 改为 30 次、0 次重复才把 steer 当优化打开 | 2.3、3.2、7 |
| 16 | skills 块在直连模式仍在；目录没有并行键 | **新证据解决。** v2 探针 3 种提示词都是一次采样一个调用，并行键加载时被丢；skills 块列入 D3 | 3.2、D3 |
| 17 | SDK 有 `title` 选项，可能省掉起标题的请求 | **新证据解决。** 实测带 `title` 后没有 `ai-title` 行，也没有那次约 1.2k token 的额外请求；选项表采用 | 3.1 |

合计：改设计 23 条，新证据解决 6 条，接受限制 1 条（evidence #14），没有仍未决的。

### 8.3 第二版评审的 20 条新意见

| # | 视角 / 级别 | 问题（缩写） | 处置 | 在本文哪里 |
|---|---|---|---|---|
| S1 | seam / 必须改 | 重建频率只按摘要算（每 20–35 步），漏了只裁剪的越线 | **改设计。** 频率按越线计并给出模拟表；D1 的后果按真实频率重写；新增 D6（预先裁剪）；P-D1 在 200k 窗口下测 10/30/50 KB；停止条件改为按越线计 | 摘要 4、13；4.2；4.3；7；D1、D6 |
| S2 | seam / 应改 | 500000 字符溢出路径其实是 retain 0 的整段摘要，场景 11 驱动不了 | **改设计。** 写明依赖 spill-policy、平常走不到；接受整段摘要并写明代价（报错会让会话永远卡住）；K 行更正；场景 11 改在去掉 spill-policy 的档案里跑，600k 只验证 DSH 先裁剪 | 3.1、4.2 K、7 |
| S3 | seam / 应改 | ChatGPT 一个流跨两次采样时相加 usage，压力读数翻倍 | **改设计。** 只报最后一次采样；加 token-meter 断言 | 3.2、7 |
| S4 | seam / 应改 | 进程上限会挤掉辅助请求正在服务的会话；硬上限行为没写 | **改设计。** 按 `sessionId` 和委派调用保护会话；一次性调用不因软上限触发挤掉；硬上限时先挤、再有界等待、再以 `SERVER` 失败（不用建议的 `RATE_LIMIT`：它不在本路由的重试名单里，DSH 不会重试） | 6.1、6.4 |
| S5 | seam / 备注 | 摘要后中途 system 变成空 system，被转成光秃秃的 `[system]` 行 | **改设计。** 没有非空文本的 system 消息从指纹和种子里删掉 | 2.3 |
| S6 | seam / 备注 | 「DSH 拉到 done 后中止，占位认领不了」的理由是错的：nonce 能认领 | **改设计。** 认领要求 nonce 且调用 id 集合相等；理由更正 | 2.3、6.2 |
| S7 | seam / 备注 | P-D1 用 `modelPolicies` 压窗口做不到 | **改设计。** 窗口由测试路由的 `resolveModel` 报；主测用 200000 | 7 |
| E1 | evidence / 必须改 | 工具结果后推用户消息时 CLI 写「No response requested.」，DSH 不记 | **改设计。** 列入 D3（D1 不接受也躲不开）；出桥提示块；2.5 表逐行标出；P-C1(c) 改为逐行比对并试一种可能躲开的种法 | 摘要 3、1.2、2.5、4.3、4.4、7、D3 |
| E2 | evidence / 必须改 | 压力测试不走 DSH 包装层，测不出它要防的失败 | **改设计。** 经安装版 llm `stream()` 跑；加「只 return、不 abort、原生沉默」等用例和一次性调用份额 | 6.4、7 |
| E3 | evidence / 应改 | 6.2 草图三个缺口：采样完但 finish 没取走、已中止的 signal、收尾无时限 | **改设计。** 除 done 外一律关原生；先查 `signal.aborted`；每步收尾有时限，卡死就 SIGKILL 并上报 | 6.2、6.4 |
| E4 | evidence / 应改 | `stop_reason:'refusal'` 没映射，CLI 会自己再采样 | **改设计。** 一见到就中断、`dead`、`CONTENT_REFUSED`，不转发 CLI 的重试采样 | 3.1、5.1 |
| E5 | evidence / 应改 | max_tokens 时挂着的调用标了实测，实际没观察到 | **改标注。** 改为推断；P-C1(g) 实测 | 3.1、7 |
| E6 | evidence / 应改 | 缩小窗口的 P-D1 和场景 7 验证不了频率估计；停止条件按构造必然触发 | **改设计。** P-D1 主测用 200000；场景 7 用真实窗口；停止条件按越线计 | 7 |
| E7 | evidence / 应改 | 启动自检测的是 `rawResponseItem/completed`，不是设计依赖的 `rawResponse/completed`；ChatGPT 没有停滞计时 | **改设计。** 自检只证明 raw 事件开着；加 2 s 运行时守卫和 5 分钟停滞计时；守卫触发是第 2 期停止条件 | 3.2、5.1、7 |
| E8 | evidence / 应改 | 一次性 thread 不设卸载延迟就不卸载；「没有进行中的回合」才回收会饿死 | **改设计。** 进程级 `-c thread_unload_delay_secs`；排空回收 | 2.6、3.2、6.1、6.3 |
| E9 | evidence / 应改 | 硬上限被挂起会话占满时，一次性摘要排队会和挂起会话互相等 | **改设计。** 与 S4 一并：服务对象受保护，先挤别的会话再排队；压力测试加此专项 | 6.1、6.4 |
| E10 | evidence / 应改 | Claude 证据和真账号验证全是 haiku/low | **改设计。** P-C1(f) 在 sonnet、opus 上跑；真账号第 1、7 项另在生产模型上跑；失败是第 1 期停止条件 | 7 |
| E11 | evidence / 备注 | 「每 thread 约 3 MB」只适用零回合空闲 thread | **改标注。** 限定说法；第 2 期带回合浸泡后再定阈值 | 摘要 9、1.2、6.1、6.4 |
| E12 | evidence / 备注 | P-C1(b) 的风险比写的小：续跑里 MCP 已先连上，补测还调成了工具 | **改标注。** 引用这些证据；P-C1(b) 保留，白名单环境下重复 5 次 | 3.1、7 |
| E13 | evidence / 备注 | 模型会读到账号邮箱提醒并就此推理 | **改设计。** D3 明说这一点 | D3 |


---

## 9. 需要主人拍板的决定

| # | 决定（几个字就能答） | 我的建议 | 不这样做的后果 |
|---|---|---|---|
| D1 | Claude 重建后以工具结果结尾时，接受 CLI 加的一句固定话「Continue from where you left off.」吗？（模型看得到，DSH 不记；桥每次出提示块说明） | 接受。只用官方开关 `CLAUDE_CODE_RESUME_INTERRUPTED_TURN`，提示文字不改；原生里同时最多一句 | 回合中途只裁剪的越线、挂起回收、「继续」按钮、只到工具结果的换档位或换号，都改成报错请用户发一句话（发了之后仍有 D3 里的 NRR）。D6 选原样时，大结果读码循环跨过阈值后约每 4–9 步要发一句，Claude 实际不能用于长循环；D6 选预先裁剪时约每 47 步一句。P-C1(a)(b) 不过时只能走这条 |
| D2 | ChatGPT 用直连函数模式（本地生成目录）加 `experimentalRawEvents` 吗？（两处标着实验或内部的接口） | 用。钉 codex 版本，启动自检加运行时守卫，模型说明里标注 | ChatGPT 只做不带工具的文字模型（对话、标题、压缩摘要），不能在 DSH 里调工具 |
| D3 | 接受原生去不掉的附加内容吗？Claude：cwd、日期、模型身份、token 预算、**账号邮箱**（模型会读到并就此推理，补测里它的思考提到了这条提醒）、输出超长时的恢复提示、重建时工具结果后接用户消息的助手行「No response requested.」。Codex：skills 说明。agy：约 1 万 token 的自带提示 | 接受，全部列进 `describe` 和模型说明；NRR 出现时出桥提示块；P-C1(c) 找到能躲开 NRR 的种法就用 | 三家都做不成 |
| D4 | agy：先跑 G1、G2。G2 要在账号 HOME 里写 agy 的 `mcp_config.json`，缺省账号就是你真实的 HOME，准写吗？ | 先跑 G1，G1 过了再说 G2。G2 只写面板登录的非缺省账号 HOME；缺省账号不写，也就不进模型桥 | 直接上线：内置工具可能绕过 DSH 审批；工具超过 3 分钟的会话悄悄退化成文字。准写真实 HOME：你自己用 agy 时也会带上这份配置 |
| D5 | 你改了置顶，正在跑的会话什么时候换到新置顶账号？ | 当前账号还能用就留在当前账号；置顶只影响新会话，以及该会话下一次因别的原因重建时。实现为 `begin` 的 `prefer` 排在置顶前面 | 置顶优先：改一次置顶，所有在跑的会话下一步就重建到新账号。Claude 是进程重启加缓存全写；ChatGPT 是一次不走缓存的整段输入；只到工具结果时还要加一句续跑话 |
| D6 | 长循环里超过 8192 字符的工具结果：按 DSH 原样交给模型（越线后约每 4–9 步重建一次），还是在会话首次被裁剪后、下次摘要前，按 DSH 裁剪器的格式预先裁好再交（每轮约 2 次重建，但模型第一次看到全文的比例从 73–93% 降到 14–67%，且在 DSH 自己裁剪之前模型看到的比 DSH 记的少）？ | 原样（D1 接受时）。模型看到的与 DSH 自己的模型一致；代价是越线区里每几步一次进程重启加约 13 万 token 的缓存写入（ChatGPT 约 19 万 token 不走缓存的输入）和一句续跑话。D1 不接受时选预先裁剪 | 选预先裁剪：读码类任务里模型常常只看到大文件的头 4096 加尾 1024 字符，要自己再分段读；「模型看到的 = DSH 记下的」在那几步里不成立，每次出提示块说明 |

**已按建议定下**（每条一句理由）

- **顺序 Claude → ChatGPT → agy：** 证据最全的先做；ChatGPT 还差 P-X1；agy 还挡在门槛后。
- **DSH 的历史说了算，从不复用原生转写：** 回合中途压缩是常态，只有这条路能让两边始终一致。
- **不落盘登记：** 一律从 DSH 历史重建，重启后没什么要恢复的。
- **ChatGPT 用临时 thread：** 从不 resume，所以不需要持久 thread，也不在你的 Codex 历史里留东西。P-X1 证明临时 thread 不行时，改用非临时 thread（仍不 resume），先报你。
- **ChatGPT 挂起时不插话，尾巴里有用户话就重建：** 插话的那次实测里模型重发了已审批的调用；重建多花一次不走缓存的输入，但模型看到的顺序与 DSH 一致。
- **不用 `defer`、`forkSession`、`resumeSessionAt`、`thread/fork`、`thread/revert`、`thread/resume`：** 每条都是未验证的第二条路。
- **工具边界换号放进第 1 期（取决于 D1）：** 循环中途用完额度是自动换号最需要的场合，开关仍是现有的 autoSwitch。
- **重试策略 `maxRetries:2`，只重试暂时性错误：** 重建按 DSH 历史，重发是安全的；额度类由桥换号。
- **辅助请求一律走文字一次性调用：** 已实测，三家通用，避开 store 与工具表的未知。
- **`temperature`/`stop` 忽略并写明，不抛错：** 抛错会让装了 auto-review 的用户每个工具都被拒。
- **资源默认值（6.1）：** Claude 软 8 / 硬 16（含一次性，服务中的会话受保护）；闲置 10 / 30 分钟；挂起 30 分钟；流式停滞 5 分钟；Codex 每进程 64 thread、400 MB（第 2 期浸泡后再定）。都是技术参数，进配置可改。
- **500000 字符以上的结果按溢出处理：** 缺省档案下走不到；走到时会话丢掉原文历史，但模型看到的与 DSH 一致，报错则会让会话永远卡住。
- **Claude 的 `refusal` 直接结束本步：** 不让 CLI 自己再采样，那次采样带着 DSH 不记的分类器提示。
- **路由名 `forge-claude`、`forge-chatgpt`、`forge-agy`：** 跟已上线的 `forge-grok` 一致；DSH 里没有同名 LLM 路由（grep 只见到 `forge-github` 等非 LLM 包）。
- **Claude 子进程 cwd 用 DSH 会话的工作目录，拿不到用空目录：** 带 store 时不在 `~/.claude/projects` 留转写，v1 担心的残留不存在。
- **图片第 1 期不做：** DSH 会把图片换成文字占位。
- **不开 CLI 流看门狗，桥自己计停滞：** 一处管超时。

---

## 10. 仍未验证

- DSH 是否在每种提前结束（停止、子代理超时、宿主关闭）都 abort `options.signal`。P-D1。
- 回合中途重建的实际频率：4.2 的表是模型推出来的，没跑过 DSH。system 增量、工具表变化、工具 `additionalContexts` 的实际频率。P-D1。
- 根 ctx 能否收到预设会话的 `session/disposed`（cordis 的 carrier 过滤）；scope 重载后 `replayState` 是否交回。P-D1。
- auto-review 的一次性调用是否真的并发（本机没装 auto-review）。
- 预先裁剪（D6）能否直接调用 DSH 裁剪器的方法、读到它的配置。第 0 步核对。
- Claude：
  - 多结果（三个以上）续跑；续跑采样里 MCP 工具是否总已连上（4/4 加 1 次补测都连上了，都是黑名单环境）；
  - 白名单环境本身；
  - 「No response requested.」是否进了模型输入；有没有躲开它的种法；
  - sonnet、opus 上种入（不带 thinking 的 tool_use）、C-resume 是否照样成立；
  - max_tokens 时挂着的调用 CLI 怎么处理；
  - 带 store 的全新会话是否留文件；
  - `autoCompactEnabled:false` 是否生效；
  - `Lu` 上限；35 分钟挂起；
  - 真实的额度拒绝长什么样；`refusal` 只见过一次；
  - SDK 目录里有没有窗口。
- ChatGPT：
  - 临时 thread 上 inject 加空 input 续跑、种入保真；
  - `truncation_policy` 能否调高、模型能否看到 60k token 结果的末尾；
  - 一次采样两个以上调用；
  - codex 内部重试时的 raw 事件；
  - 有回合、长历史、完整工具表的 thread 占多少内存；
  - steer 的重复调用率（只影响以后的优化）；
  - 35 分钟挂起；
  - 原生压缩事件；
  - 默认的 `thread_unload_delay_secs`；
  - `logs_2.sqlite`、`state_5.sqlite` 里是否留会话记录。
- agy：G1、G2、挂起时插话、`session/load` 后模型是否记得、大结果截断。
- 三家真实的额度用尽和登录过期信号：都没真撞到过。第 5 节的映射在第一次撞到时复核。
