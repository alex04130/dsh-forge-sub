# 模型桥设计提案：把 Claude、ChatGPT、Antigravity 的官方 runtime 接成 DSH 模型

依据：
- 三份实测：`poc/bridge-claude.md`、`poc/bridge-codex.md`、`poc/bridge-agy.md`（2026-11-26），以及 `poc/FINDINGS.md`。
- `规划笔记/sub/dsh-llm-seam.md`。它是读 DSH 源码整理的，没有运行过。
- `规划笔记/sub/grok-memory-leak-postmortem.md`。
- 现有代码 `host/service.js`、`core/selection.js`、`providers/runtime/*`。
- 为写本文另外核对过的 DSH 源码：`forAdapter`、`projectToolUpdates`、`TokenUsage`、失败码表、`purpose` 取值。
- 另外核对过 Claude Agent SDK 0.3.332 的类型声明：`SessionStore`、`verbatimPrompts`、`autoCompactEnabled`、`setModel`、`forkSession`。

证据标记：
- 〔实测〕：在本机跑过、亲眼看到。
- 〔声明〕：类型声明、schema、官方文档或 changelog 里写的，没有跑过。
- 〔未测〕：谁也没有验证过。
- 〔推断〕：我的推理。

范围：只含 claude、chatgpt、agy 三家官方 runtime。grok 按主人的决定走开源重写的普通适配器，key 型几家走 DSH 自带路由，都不在本文。

---

## 1. 结论先行

### 1.1 三家各自能做到什么程度

| | Claude（Agent SDK） | ChatGPT（codex app-server） | Antigravity（agy acp） |
|---|---|---|---|
| **工具桥** | **能用。** 进程内 MCP 服务器提供 DSH 工具。一个调用挂了 130 s 再回答，同一个原生回合照常往下走〔实测〕。缺省没有超时〔声明〕。同一条消息里的多个调用要标 `readOnlyHint` 才会一起到达，否则一个接一个〔实测〕 | **能用，但要先定模式。** 用的是 `dynamicTools`（实验接口）。直连函数模式下挂 130 s，不多花一次采样〔实测〕。出厂的 code mode 把工具包进模型写的 JS `exec` 里：挂得久要多花采样，模型看到的是脚本加工过的输出〔实测〕 | **勉强。** MCP 调用硬上限 3 分钟，进度通知不能续命〔实测〕。多个调用严格串行〔实测〕。内置工具去不掉，只能逐次拒绝〔实测〕 |
| **流式** | 文本、思考摘要、工具参数都是增量〔实测〕 | 文本是增量。工具参数整段到达。推理事件没见到（luna 模型、low 档）〔实测〕 | 文本粗粒度，一次回答 1–5 段。思考只有摘要。参数整段到达〔实测〕 |
| **会话保持** | 每个会话一个 CLI 子进程，回合之间常驻。换进程 `resume` 能接上，缓存也命中〔实测〕 | 每个账号一个进程，可挂多个线程。换进程 `thread/resume` 后历史和动态工具都在〔实测〕 | 每个账号一个进程，多个会话。换进程 `session/load` 能回放〔实测〕；模型是否真记得〔未测〕 |
| **历史重建** | `sessionStore.load()` 可以种入合成的转写，保留工具结构，外家模型的回合也收〔实测〕。弱点：alpha 接口，行格式是 CLI 内部格式 | `thread/inject_items` 原样追加 Responses 条目，含 `function_call` 和 `function_call_output`，不收费〔实测〕。稳定接口。下一回合整段不走缓存 | **没有接口。** 只能把历史写成一段文字塞进首条消息〔未测〕 |
| **中途插话** | `priority:'next'` 在工具边界并进当前回合〔实测，见 FINDINGS〕 | `turn/steer` 并进正在跑的回合〔实测，code mode 下〕 | 不带工具时会排队成下一回合〔实测〕；挂起工具时〔未测〕 |
| **取消** | `interrupt()` 约 10 ms，挂起的调用被中止，进程还能接着用。原生历史里会留下合成的拒绝文字〔实测〕 | `turn/interrupt` 立即生效。之后对挂起调用的回答被静默丢掉，没有任何通知〔实测〕 | `session/cancel` 3 ms 内取消 MCP 调用〔实测〕 |
| **额度信号** | 每次第一个响应之前有 `rate_limit_event`，只见过 `allowed_warning`〔实测〕。拒绝和错误的枚举〔声明〕 | 每次采样后有 `account/rateLimits/updated`〔实测〕。失败分类在 `codexErrorInfo` 里〔声明〕 | 会话里没有结构化信号。失败以正文文字加 `end_turn` 的形式出现：executor 错误〔实测〕，额度类只见于 changelog |

### 1.2 整体建议

1. **顺序：先 Claude，再 ChatGPT，最后才考虑 Antigravity。**
2. **三家各做到什么程度：**
   - Claude 可以做成正式功能。
   - ChatGPT 值得做的前提是主人同意用直连函数模式（插件本地生成模型目录，见 D4）。如果只能用 code mode，我建议不把它当成 DSH 的工具模型。
   - Antigravity 先过两道门槛：
     - G1：只读的内置工具会不会请求许可。
     - G2：3 分钟上限能不能放宽。
     G1 不过就不做模型桥。G2 不过，就只做默认关闭的实验功能。
3. **三家共用一套骨架：**
   - DSH 的历史是唯一权威。
   - 桥为每个 DSH 会话记一本账：原生会话里装着哪些 DSH 消息。
   - 每次请求先对账。正好接得上就接着走；对不上就按这家的能力修补或重建；做不到就如实报错。
4. **不藏的弱点**（后文逐条展开）：
   - **工具结果处续跑（下称 C-resume）三家都没验证过。** 原生会话丢了挂起状态（DSH 重启、挂起太久被回收、在工具边界换号）之后，DSH 带着工具结果回来，却没有新的用户消息。这时怎样让原生接着生成，又不加一句 DSH 不记录的话，没人跑过。验证之前，这些情形只能报错，请用户发一句话再继续。
   - **原生 runtime 会往模型上下文里塞 DSH 不记录的东西：**
     - Claude CLI 的提醒：cwd、日期、模型身份、token 预算，以及**账号邮箱**；
     - Claude 中断时写入的合成文字；
     - Codex 的 skills 和协作说明；
     - agy 约 1 万 token 的自带提示。
     这些只能压缩，不能清零（D7）。
   - **失败路径基本没有真触发过。** 三家都没真撞到额度用尽或登录过期，失败映射表来自类型声明、schema 和 changelog。每家都只用一个账号测过，换号迁移完全没测。
   - Claude 的修补与迁移依赖 alpha 的 `sessionStore` 和 CLI 内部的转写格式。每个会话占一个约 210 MB 的子进程。
   - Codex 的直连模式是厂商没承诺支持的组合，二进制里有「may degrade」的提示；`dynamicTools` 是实验接口。

---

## 2. 核心机制

### 2.1 三层怎样对应

- **DSH：**
  - 每一步调一次 `adapter.stream(options)`，带完整历史 `messages`、工具表、`sessionId`、`purpose`、`signal`。
  - 一次调用对应一次模型采样。遇到工具调用就以 `finish {kind:'tool-calls'}` 结束。
  - 工具由 DSH 审批、执行，结果作为 `role:'tool'` 消息出现在下一次调用里。
- **桥：**
  - 一个 `LlmAdapter` 实例，注册三条路由。
  - 按 `(sessionId, 路由)` 持有一个 **BridgeSession**。BridgeSession 持有一个**原生会话**：
    - Claude：一个 `query()`，即一个 CLI 子进程；
    - ChatGPT：该账号 app-server 进程里的一个 thread；
    - agy：该账号 `agy acp` 进程里的一个 session。
- **原生：**
  - 一个原生回合可以跨越好几次 DSH 调用。
  - 模型发出工具调用后，原生回合停在「等工具结果」上：MCP 调用没有回答，或 `item/tool/call` 请求没有回答。
  - 下一次 DSH 调用把结果带回来，原生才接着走。

BridgeSession 的状态：

| 状态 | 含义 |
|---|---|
| `cold` | 只有落盘登记，没有进程（重启后、被回收后） |
| `streaming` | 有一个 DSH 流挂着 |
| `suspended` | 原生停在工具调用上，等 DSH |
| `idle` | 原生回合已结束 |
| `dirty` | 任何时候都可能进入：我们中断过、原生崩过、原生自己压缩过，或原生在没有 DSH 流接的时候产出了内容 |

正常流转：`cold` → `streaming` → `suspended` → `streaming` → `idle`。

### 2.2 逐步走一遍带工具调用的对话（以 Claude 为例）

**请求 1**

1. **DSH 发起请求。** 用户发 u1。DSH 在 turn 1 step 1 调：
   `stream({provider:<claude 路由>, model:'sonnet', messages:[system, u1], tools, sessionId:'s1', signal})`

   **桥的处理：**
   - `purpose` 为空，又有 `sessionId`，所以走主路径。
   - 内存表和落盘登记里都没有 `(s1, claude)`，于是新建 BridgeSession，对账结果是「全新」。
   - 调 `acquire({provider:'claude', model, sessionId:'s1'})`，拿到账号 A 和 binding b1。
   - 用 A 的账号目录起 `query()`（选项见 3.1），推入 u1。

   **原生：** 发出 `system/init`（桥核对工具表里只有 `mcp__dsh__*`）和 `system/status requesting`。此时还没有 chunk。
2. **额度事件。** 原生发 `rate_limit_event`，桥写进 A 的读数。如果 `status:'rejected'`，就是「首块前失败」，走第 5 节的换号。
3. **文本。** 原生依次发 `message_start`、`content_block_start {text}`、若干 `text_delta`、`content_block_stop`。
   - 第一个内容块出现时，桥先 `commit(b1)`。从这一刻起不许换号。
   - **chunk：** `block-start {index:0, blockType:'text'}`，若干 `text-delta`，`block-end {type:'text', text}`。
4. **工具调用。** 原生发 `content_block_start {tool_use, id:'toolu_X', name:'mcp__dsh__list_dir'}`，然后是若干 `input_json_delta`，再是 `content_block_stop`。
   - 消息还在流的时候，CLI 就已经派发这个调用：
     - 先问 `canUseTool('mcp__dsh__list_dir')`，桥放行（真正的审批在 DSH）。
     - 然后 MCP `tools/call` 到达，`_meta['claudecode/toolUseId']` 等于 `toolu_X`。桥把它挂进 pending 表，不回答。
   - **chunk：** `block-start {1, 'tool-call'}`，若干 `tool-call-delta {id:'toolu_X', name:'list_dir', argumentsDelta}`，`block-end {type:'tool-call', id, name, arguments}`。
5. **本次采样结束。** 原生发 `message_delta {stop_reason:'tool_use'}` 和 `message_stop`。
   - 桥依次输出 `usage` 和 `finish {kind:'tool-calls', replayState}`。replayState 里带 nonce n1（见 2.5）。然后结束生成器，`release(b1)`。
   - BridgeSession 变成 `suspended {pending:{toolu_X}}`。账本为 [u1, 占位 n1]。开始挂起计时。
   - 原生回合停住。之后每 30 s 有一个 `tool_progress` 心跳，桥只拿它更新活动时间。

**工具执行（桥不参与）**

6. **DSH 执行工具。**
   - DSH 组装助手消息 a1：文本加 tool-call `toolu_X`，`source.replayState` 就是上面那份。
   - DSH 审批并执行 list_dir，可能几秒，也可能几小时。
   - 执行完记下结果消息 t1（`toolCallId:'toolu_X'`）。
   - 这期间原生什么也不做。

**请求 2**

7. **DSH 带结果回来。** DSH 在 step 2 调 `stream({messages:[system, u1, a1, t1], sessionId:'s1', …})`。
   - 桥在表里找到 `(s1, claude)`，状态是 `suspended`。
   - 对账：
     - system、工具表、模型、档位都没变；
     - u1 与账本一致；
     - a1 是助手消息，replayState 的 nonce 等于 n1，于是认领它，用它的 MessageId 替换账本里的占位；
     - 余下 R = [t1]，正好覆盖 pending。
     计划是「continue」。
   - 这次**不调 acquire**：原生回合绑在 A 上，中途不能换号（第 5 节）。
   - 桥把 t1 的内容交给挂着的 MCP 调用，`isError` 原样对应。
8. **原生继续生成。** 原生依次发：
   - 回显 tool_result 的 `user` 消息；
   - `system/status requesting`、`message_start`；
   - 可能有思考：若干 `thinking_delta`，然后 `signature_delta`；
   - 文本；
   - `message_delta {end_turn}`、`message_stop`、`result {success}`。

   **chunk：**
   - `block-start {0, 'reasoning'}`，若干 `reasoning-delta`，`block-end`。签名不输出，存进 `replayState.blocks`。
   - 文本块。
   - `usage`。
   - `finish {kind:'stop', replayState(n2)}`。

   BridgeSession 变成 `idle`。账本为 [u1, a1, t1, 占位 n2]。开始空闲计时。

**请求 3（追问）**

9. **新回合。** DSH 调 `messages:[system, u1, a1, t1, a2, u2]`。
   - a2 认领占位 n2，R = [u2]，计划是「new-turn」。
   - 调 acquire。会话游标会让 A 排第一。
     - 仍是 A：推入 u2。
     - 选到了别的账号：先迁移（第 5 节）。
   - 之后同第 2–8 步。

**三种变体**

- **挂起期间用户插话 u2'。**
  - DSH 在下一步的边界把 u2' 放进历史，请求 2 变成 [..., t1, u2']，计划是「continue + 插话」。
  - 桥先推入 u2'（`priority:'next'`），再回答 MCP 调用。CLI 在工具边界把它并进同一次请求。
  - 依据：`next` 在工具边界并入是实测；它和挂起中的 MCP 调用组合是推断。
- **挂起期间用户点停止。**
  - 这时 DSH 没有进行中的 `stream()`，桥收不到任何信号。
  - DSH 会给 toolu_X 记一个取消结果〔推断，V7 核对〕。
  - 用户再发 u3 时，请求是 [..., a1, t1(取消), u3]，照「continue + 插话」处理即可。原生看到的是「这个调用被取消了，然后用户说了 u3」，和 DSH 的记录一致，不需要 `interrupt()`。
- **流式中途停止。**
  - `signal` 触发，生成器在 `finally` 里调 `interrupt()`。
  - 原生写入合成的中断文字〔实测〕。BridgeSession 标 `dirty`，下次请求走修补（第 4 节情形 E）。

### 2.3 ChatGPT 与 agy 在同一流程里的不同

- **ChatGPT：**
  - 第 4 步的工具调用是 app-server 发来的 `item/tool/call` 请求。直连模式下 `callId` 就是模型自己的 `call_…`〔实测〕。
  - 参数整段到达，所以 `tool-call-delta` 一次给出整段 JSON。
  - 第 5 步判断「本次采样结束」，看每次采样一条的 `thread/tokenUsage/updated`〔推断：多个调用并行的情况没实测过〕。
  - 第 7 步回答的是 JSON-RPC 请求。插话用 `turn/steer`。
- **agy：**
  - 一次只放出一个调用。第 4 步以桥的 MCP 端点收到 `tools/call` 为准：
    - 之前会先有 `tool_call` 通知和 `session/request_permission`，桥只放行 DSH 的工具；
    - 收到 `tools/call` 就结束 DSH 流。
  - 同一条模型消息里的下一个调用，要等第一个回答以后才出现，所以落在请求 2 的流里。DSH 看到的是连续几步「助手消息只含一个工具调用」。
  - usage 只在整个原生回合结束时给一次（`session/prompt` 的返回），中间的 DSH 流没有 usage chunk。

### 2.4 怎样按 DSH 的 sessionId 找到会话

- **内存表的键是 `(sessionId, 路由)`。** 同一个 DSH 会话先用 Claude、再切 ChatGPT，两边各有各的 BridgeSession。切回 Claude 时，它的账本对不上新的历史，走修补。
- **落盘登记 `<stateDir>/bridge/sessions.json`**，记：路由、accountId、原生 id、模型、档位、system 与工具表的哈希、账本、最后活动时间。重启后所有条目都是 `cold`；原来 `suspended` 的记成「挂起丢失」。
- **辅助请求不碰长驻会话。** `purpose` 不为空（`compaction`、`session-title`、`timeline-report`、`auto-review`）或者没有 `sessionId` 的请求，走 2.6 的一次性调用。
  - 原因：辅助请求和主请求用同一个 sessionId。混进长驻会话的话，压缩请求会被当成「历史大改」，把原生会话拆掉。
- **分叉识别：** 历史里有本桥的 replayState，但其中的原生 id 登记在别的 sessionId 下，或者本 sessionId 根本没有登记，就按分叉处理（第 4 节情形 B）。
  - DSH 分叉时逐字拷贝事件，replayState 会跟过去〔DSH 源码 `buildForkSeed`〕。
- **同一个键同时只允许挂一个流。** DSH 正常不会并发同一会话的主请求。真发生了，后来者等前一个结束；前一个的 `finally` 一定会释放（第 6 节）。

### 2.5 怎样判断「接着上一次」还是「已经对不上」：对账

**账本**

- 账本是原生会话里按顺序装着的 DSH 消息的指纹。
- 指纹 = `MessageId` + 规范化内容的哈希。参与哈希的内容：文本、工具调用的 id/名字/参数、工具结果的 callId/isError/内容。system 不算在内，单独比。
- 最后一项可以是**占位**：本桥刚输出、DSH 还没分配 id 的那条助手消息。占位记 nonce、工具调用 id 列表和文本哈希。

**replayState**

DSH 把它存在这条助手消息上，只交还给拥有该路由的同一个 adapter 实例。重启后插件重新注册同名路由，仍然算同一个实例〔DSH 源码 `forAdapter`，未运行验证〕。

```js
{
  response: { v: 1, route, nativeId, accountId, nonce, nativeRef, model, stop },
  // nativeRef：Claude 是这条助手消息在原生转写里的 uuid；ChatGPT 是 turnId；agy 是原生回合序号
  blocks: [ /* 每个输出块一项，按出现顺序 */ { signature } /* Claude thinking */, { nativeName } /* 工具 */, { bridgeNote: true } /* 桥提示 */, null ],
}
```

重建时它还有三个用处：同一家同一模型的 thinking 可以带签名重放；工具名可以还原；桥自己的提示块据此剔掉，不重放给模型。

**对账规则**

对账是纯函数 `reconcile(账本, 状态, 请求) → 计划`，用表驱动测试覆盖。

1. **先比头部：** system 文本、工具表、模型、档位。有变化就按第 3 节各家「改设定」的办法处理，做不到就整体重建。
2. **再比前缀：** 请求里的非 system 消息 M 与账本逐项比较。
   - 遇到占位项，要求 M 在这个位置是助手消息，而且 replayState 的 nonce、工具调用 id、文本哈希都相符。
   - 相符就用它的 MessageId 替换占位。
3. **前缀全部对上时，看余下的 R = M[账本长度:]：**
   - 状态 `suspended`，挂着的调用集合为 P：R 由 P 中每个调用恰好一个结果（顺序不限）组成，后面可以跟零或多条 user。计划是 **continue**：交结果；有 user 就同时插话。
   - 状态 `idle`：R 是一条或多条 user。计划是 **new-turn**。
   - 其它情况都算对不上：R 为空、R 里有助手消息、结果缺一个或多一个。
4. **前缀在第 k 项对不上时，计划是 repair：**
   - 从 k 往前退到最近一个「user 消息开头」的边界 k'。
   - 把原生截到 k'。
   - M[k':] 中，末尾那串 user 之前的部分（助手消息、工具结果）结构化重放进原生。
   - 末尾的 user 作为本回合的输入。
   - 如果 M 以工具结果结尾、没有新的 user，就需要 C-resume（第 4 节）。验证之前报错。
5. **这家不能截断或重放（agy），或者 k' = 0 时，计划是 rebuild：** 新开原生会话，整段历史种入。
6. **状态 `dirty` 时：** 账本只信到脏点之前，从那里按第 4 条处理。
7. **绝不做：** R 为空，而原生已经为这段历史产出过内容，这就是在重发同一个请求。桥不把原生回合再跑一遍，直接报错。
   - DSH 对这些路由本来就不重试（D8），这条只是兜底。

### 2.6 辅助请求和不带 sessionId 的请求

一次性调用的流程：

1. `acquire`。
2. 开一个不落盘、无工具的原生会话：
   - Claude：`persistSession:false`，不给 `mcpServers`；
   - ChatGPT：`ephemeral:true` 的 thread，`dynamicTools` 为空；
   - agy：不带 `mcpServers` 的 session，或 3.3 末尾的无工具自定义 agent。
3. 种入历史，跑一个回合，然后关掉。

换号、commit、release 和主路径一样。代价是每次一个进程启动（Claude 临时多出约 210 MB），以及一次不走缓存的整段输入。以后可以优化成「从长驻会话分叉」来复用缓存（第 4 期）。

---

## 3. 每家的具体做法

### 3.0 共同部分

**代码落点**

新建目录 `bridge/`。`providers/types.js` 里旧的 `RuntimeProvider{start,prompt,steer,close}` 草稿，由下面的 NativeDriver 取代。

```
bridge/
  adapter.js     LlmAdapter：注册路由、listModels / resolveModel / providerRetryPolicy、stream 入口与分流
  registry.js    BridgeSession 表：查找、落盘、计时回收、并发上限、插件销毁时全部关闭
  reconcile.js   纯函数：账本 × 请求 → 计划
  ledger.js      消息指纹、replayState 编解码
  pump.js        每个原生会话一个事件泵：有 DSH 流挂接时送进有界信箱，没有时只更新状态
  chunks.js      StreamChunk 写出：块编号、block-end 组装、usage 在 finish 前、finish 后不再输出、首个内容块时回调 commit
  failures.js    各家信号 → DSH 失败码 → 交给 selection 的失败对象
  tools.js       DSH 工具名 ↔ 原生工具名（可逆、防撞名）；重建时外家工具调用 id 的规整
  drivers/claude.js  drivers/codex.js  drivers/agy.js
  mcp/http.js    agy 用的回环 HTTP MCP 端点（Claude 用 SDK 的进程内 MCP，不走网络）
```

- `plugin.js` 用 `ctx.inject(['llm'], …)` 可选地注册。没有 llm 服务的 profile 照常只提供订阅功能。
- 桥直接拿 `createService` 返回的内部句柄，不绕道 `ctx.forgeSubscription`。

**NativeDriver**

桥核心只通过它和一家 runtime 说话：

```js
/** @typedef {{
 *   id: 'claude' | 'chatgpt' | 'agy',
 *   traits: {
 *     calls: 'together' | 'one-at-a-time',   // agy：one-at-a-time
 *     holdLimitMs: number | null,            // agy：180000
 *     steer: boolean,                        // agy：验证前 false
 *     seed: 'structured' | 'text',           // agy：text
 *     truncate: boolean, fork: boolean,      // agy：false
 *     resumeAtResults: boolean,              // C-resume，按验证结果填，开工时全是 false
 *   },
 *   open(spec): Promise<NativeSession>,
 *   // spec：{ account:{accountId, slot, oauthToken?}, model, effort, system, tools, ephemeral?,
 *   //         resume?:{nativeId, upTo?}, fork?:{nativeId, upTo}, seed?: RequestMessage[] }
 * }} NativeDriver
 *
 * @typedef {{
 *   nativeId: string,
 *   events: AsyncIterable<NativeEvent>,     // 只有泵读它
 *   prompt(texts: string[]): Promise<void>,
 *   steer(texts: string[]): Promise<void>,
 *   answer(callId: string, result: { text: string, isError: boolean }): Promise<void>,
 *   interrupt(): Promise<void>,
 *   configure(change: { model?, effort?, system?, tools? }): Promise<'applied' | 'reopen'>,
 *   close(): Promise<void>,
 * }} NativeSession
 *
 * NativeEvent：block-start / text / reasoning / tool-call{id, name, argsDelta 或 argsWhole} / block-end
 *   / usage / sampling-end{callIds} / turn-end{reason} / quota{windows} / failure{code, message, retryAfterMs}
 *   / heartbeat / dirty{reason} / note{text}
 */
```

**路由与模型目录**

- **路由：** 三条，命名见 D13。建议 `subscription-claude`、`subscription-chatgpt`、`subscription-agy`，显示名「Claude（订阅）」等。`core/ids.js` 加别名，让 `canonicalProviderId` 认得它们。
- **`listModels`：**
  - 取 service 现有的 runtime 目录：Claude 来自 SDK 的 `supportedModels`，ChatGPT 来自 `model/list`，agy 来自 `agy models`。
  - **只列启用的模型。** 这样「模型与提供商」里的停用对这三家真正生效，`models()` 里这三家的 `enforcedOn` 带上各自的桥路由（2026-12-06 起 `models()` 不再有一律写 `recorded-only` 的 `enforcement`，改为每家的 `enforcedOn`）。
  - 目录变化时发 `llm/models-updated`。
- **`resolveModel`：**
  - `reasoning.efforts` 取原生目录给的档位。
  - `context.contextWindow` 取原生报过的窗口，再扣掉原生自带开销的余量，让 DSH 的压缩先于原生自己的压缩触发。不知道窗口就不填，不猜。
  - `inputModalities:['text']`：第 1 期不做图片（D15）。
- **`providerRetryPolicy`：** `resolveRetryPolicy({mode:'normal', maxRetries:0, retryableCodes:[]})`。DSH 不重试这些路由，首块前换号由桥自己做（D8）。
- **不支持的选项：** 请求里带 `temperature` 或 `stop`，报 `UNSUPPORTED_OPTION`。`maxTokens` 三家都无法逐请求执行，在 `describe` 里如实写明。

**工具名与 id**

- 只保留 `[A-Za-z0-9_-]`，其它字符转义成 `_xHH`，超长就截断并加短哈希。双向对照表存在 BridgeSession 里。
- 撞名就拒绝这次请求（`UNSUPPORTED_OPTION`），不悄悄改名。
- 重建时，外家的工具调用 id 也走同样的规整，保证结果能配上。

**子进程环境**

- 沿用现有的 `claudeChildEnv` / `codexEnv` / `agyEnv` 与每账号目录。
- 长期 token 账号：起进程时才从凭据库取 token，作为 `CLAUDE_CODE_OAUTH_TOKEN` 传入，别处不留。

### 3.1 Claude（Agent SDK）

**官方接口**

`@anthropic-ai/claude-agent-sdk`，钉精确版本：现在是 0.3.332，自带 Claude Code 2.1.332。升级时要重跑第 7 节的验证。每个 BridgeSession 一个 `query({prompt: <异步输入队列>, options})`。

**选项**

| 选项 | 值 | 为什么 |
|---|---|---|
| `env` | `claudeChildEnv(env, 账号目录, {oauthToken})` | 账号隔离 |
| `cwd` | DSH 会话的工作区（D16） | CLI 会把 cwd 告诉模型 |
| `model` / `effort` | DSH 的 model / reasoningEffort | `haiku` + `low` 生效〔实测〕 |
| `thinking` | `{type:'adaptive', display:'summarized'}` | 〔实测〕 |
| `systemPrompt` | `{type:'custom', prompt: DSH 的 system 文本, snapshot:false}` | 替换 CLI 自己的提示，计得 52 token〔实测〕；`snapshot:false` 让下次启动用新提示〔声明〕 |
| `tools` | `[]` | 去掉全部内置工具〔实测〕 |
| `mcpServers` | `{dsh: {type:'sdk', name:'dsh', instance: <原生 MCP Server>}}` | 〔实测〕 |
| `strictMcpConfig` / `settingSources` | `true` / `[]` | 不读用户和项目的设置、钩子、MCP、CLAUDE.md |
| `canUseTool` | 只放行 `mcp__dsh__*`，其余拒绝 | 原生只是把调用挂起，审批在 DSH |
| `includePartialMessages` | `true` | 增量流 |
| `settings` | `{autoCompactEnabled:false}` | 关掉原生自动压缩〔声明，未测〕 |
| `sessionStore` | 插件自管，`<stateDir>/bridge/claude/<原生 id>.jsonl` | 修补、迁移、换账号的基础（D3） |
| `resume` / `resumeSessionAt` / `forkSession` | 按对账计划 | |
| 不设 | `fallbackModel`、`maxTurns`、MCP `timeout` | 不悄悄换模型；挂起不设时限，时限由桥的回收计时管 |

**怎样只暴露 DSH 的工具**

- MCP `Server` 的 `tools/list` 返回 DSH 的 `ToolSchema`，`inputSchema` 就是 `parameters`。每个工具带：
  - `annotations.readOnlyHint:true`。它只影响 CLI 的调度：不带时调用一个接一个，前一个回答了下一个才到；带了就一起到〔都实测〕。审批仍在 DSH。
  - `_meta:{'anthropic/alwaysLoad':true}`，避免工具被延迟加载。
- `tools/call` 只按 `_meta['claudecode/toolUseId']` 挂起，不执行任何东西。它的 AbortSignal 触发时，删掉对应的 pending 项。
- 结束 DSH 流时用的调用列表，来自流里的 `tool_use` 块（到 `message_stop` 为止），而不是 MCP 的到达。晚到的 MCP 调用按 id 对上，如果结果已在手，就立即回答。

**系统提示怎么处理**

- custom 提示替换了 CLI 自己的提示，但 CLI 仍会附带一组提醒〔实测〕：
  - 环境：cwd、OS；
  - 「You are powered by …」；
  - 日期；
  - token 预算；
  - 带账号邮箱的 `session_context`。
- `verbatimPrompts` 只跳过回合开始时那一轮附带，工具调用之间那一轮照旧〔声明〕，所以减不干净（D7）。
- DSH 的 system 变了：关进程，`resume` 同一个原生会话并带上新提示。缓存从 system 处失效，要重写一次。

**模型与推理档位**

- 目录来自 SDK，已在 `providers/runtime/claude-sdk.js` 里实现。
- 会话中改模型用 `setModel()`，改档位用 `applyFlagSettings({effortLevel})`〔声明，未测〕。不行就关进程再 `resume`。
- 实际用的模型以 `message_start.message.model` 为准，记进 replayState。

**流事件到 chunk 的映射**

| 原生事件 | 桥的动作或 chunk |
|---|---|
| `system/init` | 记原生 session_id；核对 tools 只有 `mcp__dsh__*`，否则以 `UNKNOWN` 失败并关掉 |
| `rate_limit_event` | 写读数（第 5 节）；`rejected` 且未出内容时，按首块前失败处理 |
| `system/api_retry` | 不是失败，原生在自己重试，继续等 |
| `stream_event message_start` | 记模型、输入与缓存 usage |
| `content_block_start text` / `text_delta` / `content_block_stop` | `block-start text` / `text-delta` / `block-end`（第一个内容块前先 commit） |
| `content_block_start thinking` / `thinking_delta` | `block-start reasoning` / `reasoning-delta` |
| `signature_delta` | 不输出，存进 `replayState.blocks[i]` |
| `redacted_thinking` 块 | 不输出，存进 `replayState.response` |
| `content_block_start tool_use` / `input_json_delta` / stop | `block-start tool-call`；`tool-call-delta {id, name: 去前缀, argumentsDelta}`；`block-end` |
| `assistant`（完整消息，先于 block stop 到达） | 只用来核对 |
| `message_delta` | 记 stop_reason 和输出 usage |
| `message_stop`（tool_use） | `usage`、`finish {tool-calls}`，转入 `suspended` |
| `message_stop`（end_turn） | 等 `result` |
| `result success` | `usage`（还没发过的话），然后 `finish {stop}`；一个内容块都没有就报 `EMPTY_RESPONSE` |
| `result` 出错 | 按第 5 节的映射 |
| `user`（回显 tool_result） | 核对 |
| `tool_progress`、`command_lifecycle`、`system/thinking_tokens` | 只更新活动时间 |
| `compact_boundary`、conversation reset、session writes lost | 标脏 |
| `mirror_error`（自管 store 写失败） | 记日志；之后的修补不信这份 store，退回 CLI 本地转写 |

**插话与新回合**

- 插话：推一条 `SDKUserMessage{priority:'next'}`。先推，再回答挂起的调用。
- 新回合有多条 user 时，每条各推一条，带我们自己的 uuid，用 `result.user_message_uuids` 对账〔字段实测，见 FINDINGS〕。

**取消与关闭**

- 流中 `signal` 触发时调 `interrupt()`，约 10 ms 完成〔实测〕：
  - 挂起的 MCP 调用收到中止，进程留着可用；
  - 原生历史里多出合成的拒绝文字和 `[Request interrupted by user for tool use]`。
  然后标脏。
- 关闭用 `close()`，子进程 3 s 内退出〔实测〕。

**进程与内存**

- 每个会话一个 `claude` 子进程，RSS 205–225 MB，回合之间常驻〔实测〕。
- `resume` 冷启动到第一个事件约 0.4 s〔实测〕。
- CLI 每个会话自己还会发约 2 次小请求，每次约 1.2k 输入 token，推测是起标题〔实测〕。这也吃额度。

**为什么不用官方的 `defer`**

`PreToolUse` 返回 `defer`，能让进程在工具调用处退出，之后 `resume` 接上〔实测〕。但它有四个问题：

- 只在一条消息只有一个工具调用时生效〔文档〕；
- `resume` 时进程内 MCP 服务器来不及连上，要换成独立的 stdio 进程〔实测〕；
- 每一轮工具都多一次进程启动；
- CLI 会加一句「Continue from where you left off.」〔实测〕。

第 1 期不用。它只在第 4 期作为「长挂起时释放内存」的候选手段之一。

### 3.2 ChatGPT（codex app-server）

**官方接口**

- `codex app-server`（0.172.0），stdio JSON-RPC。
- 每个账号一个进程（`CODEX_HOME` = 账号目录）。多个 DSH 会话各占一个 thread〔实测：一个进程装两个 thread〕。
- `initialize` 要带 `capabilities.experimentalApi:true`，`dynamicTools` 需要它。

**启动参数**

- 探针 `BASE_FLAGS` 那一组 `-c`：关掉 shell、unified_exec、apps、plugins、multi_agent、图片、浏览器、web search，设 `include_*_instructions=false`、`include_environment_context=false`、`project_doc_max_bytes=0` 等。`--strict-config` 全部接受〔实测〕。
- 直连模式（D4）的做法：
  1. 起进程前，用同一个 codex 跑 `codex debug models`；
  2. 把要用的模型条目改成 `tool_mode:null`、`multi_agent_version:null`；
  3. 写到 `<stateDir>/bridge/codex-catalog-<版本>.json`；
  4. 用 `-c model_catalog_json="<文件>"` 传入。

  探针就是这样做的，有效〔实测〕。codex 版本一变就重新生成，不留陈旧的副本。

**会话与回合**

- 开会话：
  ```
  thread/start {model, cwd: runtime-cwd, sandbox:'read-only', approvalPolicy:'untrusted',
                baseInstructions: DSH 的 system,
                dynamicTools:[{type:'namespace', name:'dsh', tools:[{type:'function', name, description, inputSchema}]}],
                ephemeral:false}
  ```
  不用 ephemeral，是为了重启后能 `thread/resume`、能 fork。ephemeral 的 thread 不能带回合读取，fork 也要 `excludeTurns`〔实测〕。
- 新回合：`turn/start {threadId, input:[每条 user 一个 text 项], model, effort, summary:'concise'}`。

**工具调用与回答**

- 工具调用是服务端请求 `item/tool/call {threadId, turnId, callId, namespace, tool, arguments}`。直连模式下 `callId` 就是模型自己的 `call_…`〔实测〕，直接用作 DSH 的 ToolCallId。
- 回答格式 `{contentItems:[{type:'inputText', text}], success}`。
- 模型看不到 `success`〔实测〕。所以 DSH 的 `isError` 结果除了设 `success:false`，还要在文本前加固定前缀 `[tool error] `。这是把 DSH 记录里的 isError 标志如实转写给模型，不是额外加料。

**插话**

先发 `turn/steer {threadId, expectedTurnId, input}`，再回答挂起的请求。code mode 下挂起期间插话会并入同一回合〔实测〕；直连模式下〔未测〕。

**怎样只暴露 DSH 的工具**

- 直连模式下原生还剩：`apply_patch`、MCP 资源读取、`clock.curr_time`、`tool_search`、`request_user_input`〔实测和配置核对〕。
- 处理办法：
  - V5 去找能关掉它们的配置键。
  - 关不掉的，审批类请求（命令、补丁）和 `item/tool/requestUserInput` 一律拒绝。
  - 不经审批就在原生里跑了的（比如 `clock`），在 DSH 流里输出一个桥提示的 reasoning 块，让它至少进 DSH 的日志。

**系统提示**

- `baseInstructions` 替换约 1.8 万字符的 Codex 基础提示〔实测〕。
- 剩下的 skills 说明（约 2.1k 字符）等在直连模式里是否还在，V5 核对。
- DSH 的 system 变了：用 `thread/resume` 带新的 `baseInstructions`〔schema 里有，未测〕；不行就重建。

**模型与推理档位**

- 目录来自 `model/list`，含 `supportedReasoningEfforts` 和 `defaultReasoningEffort`。
- 模型和档位每回合在 `turn/start` 里给〔实测〕，会话中途换不需要任何特殊处理。
- 出现 `model/rerouted` 时，把实际模型记进 replayState，并输出桥提示〔schema〕。

**工具表变了**

thread 的 `dynamicTools` 是定死的，`thread/resume` 又不带工具表，所以只能重建：新 thread + inject。

**流事件到 chunk 的映射**

| 原生事件 | 桥的动作或 chunk |
|---|---|
| `item/started agentMessage` / `item/agentMessage/delta` / `item/completed` | `block-start text` / `text-delta` / `block-end` |
| `item/reasoning/summaryPartAdded` / `summaryTextDelta` / 完成 | `block-start reasoning` / `reasoning-delta` / `block-end`〔schema，没见过〕 |
| `item/started dynamicToolCall` 加服务端请求 `item/tool/call` | `block-start tool-call`、一次给出整段参数的 `tool-call-delta`、`block-end`；记下待回答的请求 id |
| `thread/tokenUsage/updated` | `usage`（取 `last`）；同时作为「本次采样结束」的标记：之后有挂起调用就 `finish {tool-calls}` |
| `turn/completed`（completed） | `finish {stop}` |
| `turn/completed`（failed，带 `codexErrorInfo`） | 第 5 节 |
| `turn/completed`（interrupted） | 不是我们发起的就标脏，并以 `ABORTED` 结束 |
| `error`（`willRetry:true`） | 原生在重试，继续等 |
| `account/rateLimits/updated` | 写读数 |
| 审批类与 `requestUserInput` 服务端请求 | 拒绝 |
| 原生上下文压缩的通知或条目 | 标脏（具体事件名 V5 核对 schema） |

**取消与关闭**

- `turn/interrupt` 立即生效〔实测〕：
  - 挂起调用的 item 变成 failed；
  - 历史里多一条开发者消息 `<turn_aborted>`；
  - 回合变成 `interrupted`；
  - 之后对挂起请求的回答没有任何回应。
  所以桥自己清 pending 表，并把会话标脏，因为历史里多了 `<turn_aborted>`。
- 空闲 thread：`thread/unsubscribe`〔schema〕。
- 进程：关 stdin，以退出码 0 退出〔实测〕。
- 保留期满：`thread/delete`〔实测〕。

**进程与内存**

- 每个账号进程 91–100 MB，没有子进程〔实测〕。
- 每个 thread 的额外内存〔未测〕。
- 一个进程里两个 thread 同时跑回合〔未测，V5〕。

**为什么 code mode 不行**

以下各点都是实测：

- 工具被包进模型写的 JS 程序。DSH 看到的调用 id `exec-<uuid>`，模型从来没见过。
- 模型拿到的是脚本加工过结果后的输出，而不是 DSH 的工具结果。
- 同一个脚本里先后发出的调用，会拆成多个 DSH 步骤。
- 挂起超过 30 s 的让出时限，就要多花采样。

结果是 DSH 记录的和模型实际看到的不再是一回事。

### 3.3 Antigravity（agy acp）

**官方接口**

- `agy acp`，stdio JSON-RPC。它会自己更新：探针期间从 1.5.17 升到了 1.5.18。
- 每个账号一个进程（`HOME` = 账号目录），多个 session 共用〔实测〕。

**会话**

```
session/new {cwd: runtime-cwd,
             mcpServers:[{type:'http', name:'dsh', url:'http://127.0.0.1:<端口>/mcp/<128 位随机串>', headers:[]}],
             _meta:{antigravity:{systemPrompt:{append: DSH 的 system}}}}
```

然后 `session/set_model`。模型 id 自带档位，比如 `gemini-4-neon-low`〔实测〕。

**MCP 端点**

- 插件进程内的 streamable HTTP MCP 服务器，只绑回环地址。
- 每个 session 一条随机路径，既用来路由，也当口令。同配置的 session 在一个进程里会共用连接〔实测〕，各用独立路径就不会串。
- 工具带 `_meta:{'antigravity/alwaysLoad':true}`。
- 模型看到的名字是 `mcp_dsh_<工具>`。agy 给每个工具加了一个 `toolSummary` 参数，到达 MCP 前已被剥掉；ACP 侧的 `rawInput` 里还有〔实测〕。桥以 MCP 收到的参数为准。

**怎样只暴露 DSH 的工具：做不到**

- 默认 agent 不认 `disableBuiltInTools`〔日志实测〕。
- 自定义 agent 能去掉内置工具、替换提示，但试过的三种写法都拿不到 MCP 工具〔实测〕。
- 只能在 `session/request_permission` 里放行 `mcp_dsh_*`，拒绝其余所有。
- 风险：帮助文本说默认模式只在「编辑和命令」前请求许可。如果只读的内置工具（读文件、列目录、搜网页）不请求许可就直接跑，DSH 就失去了对工具执行的所有权。这就是门槛 G1。

**系统提示**

只能追加在 agy 约 1 万 token 的自带提示后面〔实测〕，每次模型调用都要付这部分（缓存读能抵一部分）。DSH 的 system 变了就重建。

**一次只放一个调用**

见 2.3。DSH 并行执行工具的能力用不上：N 个调用要 N 次 DSH 往返。原生那边不多花模型调用。

**3 分钟上限**

- 如果 DSH 那边（含审批等待）超过 180 s 没回来，agy 会把 MCP 调用判为超时，原生回合带着「timed out」继续生成。这时没有 DSH 流在接〔实测〕。
- 桥看到没人接的产出，就中断原生、标脏。DSH 带真实结果回来时，只能文字重建。
- 可能的放宽办法：账号 HOME 下 `mcp_config.json` 或自定义 agent 里的 `timeoutSeconds`。二进制字符串里有这个键，效果〔未测〕。
- 这要改的是 agy 自己的配置文件，而缺省账号就是主人真实的 HOME。这就是门槛 G2，见 D5。

**插话**

挂起期间插话〔未测〕。验证之前，「结果 + 插话」一律按对不上处理，走重建。

**错误识别**

- 执行失败、额度类失败都是正文文字加 `end_turn`：executor 错误〔实测〕，额度类见 changelog。
- 为了在首块前还能换号：第一段正文去掉空白后如果以「⚠」开头，就先扣住，等 `session/prompt` 返回再定（没有 usage 就是失败）。其余正文直接流出。
- 这是靠文字认错误。认不出的，会作为普通正文出现在 DSH 里。

**usage**

只在整个原生回合结束时有一次。

**其它**

- agy 每次工具调用还会跑一次安全监视模型〔日志〕，也吃额度。
- session 落在 agy 自己的数据目录里，`session/list` 能看到，ACP 没有删除方法。

**无工具模式**

- 自定义 agent `tools: []` 加自己的提示：约 650 输入 token，没有内置工具〔实测〕。适合 2.6 的辅助请求。
- 风险：agent 文件写错时会静默退回默认 agent，只有日志里看得到〔实测〕。所以每次都要核对返回的 usage 量级。

**流事件到 chunk 的映射**

| 原生事件 | 桥的动作或 chunk |
|---|---|
| `agent_message_chunk` | `text`（遇到「⚠」开头的规则见上） |
| `agent_thought_chunk` | `reasoning` |
| `tool_call`，名字属于 DSH 工具 | 只记下 `toolCallId`，等许可请求 |
| `session/request_permission`，属于 DSH 工具 | 放行 |
| MCP `tools/call` 到达 | `block-start tool-call`、整段参数、`block-end`；然后 `finish {tool-calls}`。ToolCallId 用 ACP 的 `toolCallId`（一次只有一个，按顺序对上） |
| 内置工具的 `tool_call` 或许可请求 | 拒绝，并输出一个桥提示 reasoning 块 |
| 我们挂着的调用出现 `tool_call_update failed`（超时） | 标脏 |
| `usage_update {used,size}` | 只用来得知上下文窗口 |
| `session/prompt` 返回 `end_turn` 加 usage | `usage`、`finish {stop}` |
| 返回 `cancelled` | `ABORTED` |
| JSON-RPC 错误或进程退出 | 第 5 节 |

**进程与内存**

- 共用的账号进程约 200 MB。
- 另一种选择 `--process-per-session`：前端约 140 MB，每个会话一个约 190 MB 的 worker〔实测〕。

---

## 4. 历史和原生会话对不上时怎么办

### 4.1 各家的做法、保真度和代价

| 情形 | Claude | ChatGPT | agy |
|---|---|---|---|
| **A. DSH 重启，会话闲着** | 用 `resume` 接上原生 id，跨进程缓存命中〔实测〕。保真：完整。代价：一次进程启动 | `thread/resume`〔实测〕。完整。几乎没有代价 | `session/resume` 或 `session/load`〔实测〕。模型是否记得〔未测〕 |
| **A′. DSH 重启，会话正挂起** | 进程已经没了。`resume` 时 CLI 自动补一条「调用被中断」的合成结果和「No response requested.」〔实测〕。桥改写自管 store：去掉这两行，换成 DSH 的真实结果，然后需要 C-resume〔未测〕。C-resume 不成立就报错 | 那个回合被记成 interrupted，只剩用户消息〔实测〕。`thread/revert` 掉这个回合〔schema〕，再 `inject_items` 补上助手调用和 DSH 的结果，然后需要 C-resume〔未测〕 | 原生调用已失败、回合已往下走了，只能文字重建 |
| **B. DSH 分叉** | `forkSession(原生 id, {upToMessageId: nativeRef})`〔声明〕，能保住缓存前缀；不行就用 store 种入〔实测〕，整段写一次缓存 | `thread/fork {lastTurnId}`〔schema，非 ephemeral 的未测〕；不行就新 thread + inject〔实测〕，下一回合不走缓存 | 文字重建。保真低 |
| **C. DSH 压缩** | 用压缩后的历史种入新原生会话（D2）。代价：写一次缓存，压缩后的历史通常不大 | 新 thread + inject | 文字重建 |
| **D. 从别的模型切过来，或中间夹着别家的回合** | 种入。外家的助手行标外家模型名〔实测可行〕。外家的 reasoning 没有签名，丢弃 | inject。`function_call` 指向 dsh 命名空间〔code mode 下实测可收〕。外家 reasoning 丢弃 | 文字重建 |
| **E. 我们中断过、原生崩溃过、原生回合失败** | 截到脏点：`resumeSessionAt`〔声明〕，或者截断 store 后 `resume`〔推断，`load` 已实测〕。前缀缓存可以保住 | `thread/revert {beforeTurnId}`〔schema〕后重放 | 重建 |
| **F. system、工具表、模型或档位变了** | system 或工具表变：关进程，带新选项 `resume`。模型变：`setModel()`。档位变：`applyFlagSettings`〔都是声明〕 | 模型和档位每回合给〔实测〕。system 变：`thread/resume` 带新 `baseInstructions`〔schema〕。工具表变：新 thread + inject | 模型和档位用 `set_model` 或 `set_config_option`〔实测〕。system 或工具表变：重建 |
| **G. 原生自己压缩了** | 收到 `compact_boundary` 就标脏，下次请求按 DSH 历史重建。预防：`autoCompactEnabled:false`〔声明〕，上报给 DSH 的窗口留余量 | 同左；事件名和配置键待 V5 核对 | 不知道 agy 会不会自己压缩，也没有可以检测的信号 |
| **H. 挂起被回收后 DSH 才回来；在工具边界要换号** | 同 A′ | 同 A′ | 重建 |

### 4.2 C-resume

C-resume 指：DSH 带着工具结果回来、没有新的用户消息时，让原生接着生成。A′ 和 H 都依赖它，三家都没验证过。

- **Claude 的候选做法：**
  - store 的最后一行就是真实的工具结果，然后不带 prompt 直接 `resume`，看它会不会采样；
  - 或者推一条内容是 tool_result 块的 `SDKUserMessage`。
- **ChatGPT 的候选做法：**
  - inject 之后用空 input 发 `turn/start`；
  - 或者用 schema 里有、但没有文档的 `turn/start.toolOutput`。
- **agy：** 不适用，它反正只能重建。

如果 C-resume 不成立，D6 要主人选：报错请用户发一句话，还是注入一句 DSH 不记录的「继续」。

### 4.3 界面上怎样告诉用户

- **无损修补**（A、B、E 以及 F 的大部分）：
  - 不打扰用户。
  - 主人要过「按会话定位用着哪个订阅」，在这个查询里能看到这次修补和它的代价。
- **有损但能继续**（丢了推理、文字转写、改写了原生补的合成文字）：
  - 在本次回答最前面输出一个 reasoning 块：「订阅桥：原生会话已按 DSH 历史重建（方式；丢掉了什么）」。
  - 它会进 DSH 日志，用户看得见。本桥重放时按 replayState 把它剔掉，不给模型看。
  - 缺点：以后如果别的模型的适配器会重放 reasoning，可能会看到它。
- **做不到：**
  - 本次请求失败，失败码用自定义的 `SUBSCRIPTION_BRIDGE_RESYNC`（不在 DSH 的可重试名单里）。
  - 消息直接说明原因和办法，例如：「Claude 原生会话在等工具结果时被回收了，原生不能在工具结果处直接接着生成。发一条消息（比如“继续”）就行，之前的工具结果会一起带上。」

---

## 5. 失败与额度

### 5.1 各家信号怎样映射成 DSH 失败码

交给 selection 的就是这里的 DSH 码。`normalizeFailureCode` 已经认识 `ACCOUNT_QUOTA` 等别名。

**Claude**

| 原生信号 | 依据 | DSH 码 | 首块前能换号吗 |
|---|---|---|---|
| `rate_limit_event status:'rejected'` | 声明 | `ACCOUNT_QUOTA`，`providerRetryAfterMs` = resetsAt 换成毫秒后减去当前时间 | 能；冷却到重置时刻 |
| `assistant.error 'rate_limit'`（CLI 自己重试完仍失败） | 声明 | `RATE_LIMIT` | 能 |
| `'billing_error'`，或正文以 `USAGE_LIMIT_ERROR_PREFIXES` 开头 | 声明 | `ACCOUNT_QUOTA` | 能 |
| `'authentication_failed'`、`'oauth_org_not_allowed'`、`'account_on_hold'`、`auth_status` 失败 | 声明 | `ACCOUNT_SIGN_IN_REQUIRED` 或 `AUTH` | 能；冷却 1 小时 |
| `'overloaded'`、5xx（`api_retry` 用尽） | 声明 | `SERVER` | 能 |
| `terminal_reason 'prompt_too_long'` | 声明 | `CONTEXT_WINDOW_EXCEEDED` | 不能，换号也没用 |
| 进程被杀或非零退出（迭代器抛错） | 实测 | `TRANSPORT` | 能；不冷却 |
| 我们因为 signal 中断 | 实测 | `ABORTED` | — |
| `result.credential_expires_at` 临近 | 声明 | 不是失败：写进读数，面板提示 | — |

**ChatGPT**

| 原生信号（`turn/completed failed` 里的 `codexErrorInfo`） | DSH 码 | 首块前能换号吗 |
|---|---|---|
| `usageLimitExceeded` | `ACCOUNT_QUOTA`（重置时刻取自 rateLimits） | 能 |
| `rateLimitExceeded` | `RATE_LIMIT` | 能 |
| `unauthorized` | `ACCOUNT_SIGN_IN_REQUIRED` | 能 |
| `serverOverloaded`、`internalServerError` | `SERVER` | 能 |
| `httpConnectionFailed`、`responseStreamDisconnected`、`responseTooManyFailedAttempts` | `TRANSPORT`、`STREAM_CLOSED`、`SERVER` | 能 |
| `contextWindowExceeded` / `modelNotFound` / `badRequest` | `CONTEXT_WINDOW_EXCEEDED` / `UNKNOWN_MODEL` / `INVALID_REQUEST` | 不能 |
| `error {willRetry:true}` | 不是失败，等着 | — |
| 进程退出 | `TRANSPORT`（实测：stdout 结束） | 能 |

以上依据都是 schema，只有进程退出那一条是实测。

**agy**

| 原生信号 | 依据 | DSH 码 |
|---|---|---|
| `session/new` 返回 `-32000 Authentication required` | 实测 | `ACCOUNT_SIGN_IN_REQUIRED` |
| `-32603` worker 退出，或进程 EOF | 实测 | `TRANSPORT` |
| 「⚠ failed to construct executor…」加 `end_turn`、无 usage | 实测 | `MODEL_UNSUPPORTED` |
| 额度、余额、周额度类的正文（「Your AI credits balance is too low」等） | changelog | `ACCOUNT_QUOTA` |
| 限流 | changelog | agy 自己静默重试最长 4 分钟，用尽了才出文字；按文字分类 |

### 5.2 哪些情况可以在出内容之前换号

**规则**

1. 只在 **new-turn、rebuild、一次性调用** 这三种请求里换号，而且只在第一个内容块（commit）之前。
2. **流程：**
   1. `acquire`；
   2. 准备原生会话，可能要迁移；
   3. 发送；
   4. 首块前失败，调 `failBeforeOutput`：
      - 返回 `switch`：先丢掉刚才那次失败的原生尝试（Claude 截掉；ChatGPT revert 或弃用那个 thread；agy 弃用那个 session），再迁移到新账号重发；
      - 返回 `throw`：把原失败抛给 DSH，带上 `earliestRecoveryMs` 换算的 `providerRetryAfterMs`。
3. **continue 请求不换号（第 1 期，D10）。** 这类请求的原生回合正停在工具调用上：
   - 失败时用 `reportFailure` 记冷却，然后原样抛出，会话标脏；
   - 用户下一条消息是 new-turn，那时选号自然会避开冷却中的账号，并完成迁移。
4. **出了内容以后：** `failAfterOutput` 只记冷却，绝不重发。
5. **autoSwitch 关闭时：** 只记冷却，原样抛出。selection 已经实现了这一点。
6. **`acquire` 自己抛出的错误：**
   - `POOL_EXHAUSTED` → `ACCOUNT_QUOTA`；
   - `MODEL_NO_ALLOWED_ACCOUNT` → `MISSING_CREDENTIAL`，消息原样；
   - 模型被停用 → `UNKNOWN_MODEL`。

**会话粘在一个账号上时，换号意味着迁移原生会话**

| | Claude | ChatGPT | agy |
|---|---|---|---|
| 迁移方式 | 同一份自管 store，换 `CLAUDE_CONFIG_DIR` 起新进程再 `resume`。转写不属于任何账号 | 在新账号的进程里开新 thread，再 `inject_items` | 新账号里开新 session，种入文字转写 |
| 代价 | 缓存全冷，整段历史写一次缓存。带签名的 thinking 能否被另一个账号接受〔未测，V3〕，不能就丢掉 | 下一回合整段不走缓存；自己加密的推理带不过去 | 整段转写的输入；结构丢失 |
| 模型看到的变化 | CLI 提醒里的账号邮箱变了 | 无 | 历史变成了一段文字 |
| 旧账号那边 | 关进程 | 旧 thread 留在旧账号的 `CODEX_HOME`，保留期满删除 | 旧 session 留在旧 HOME |

**选号要改的一处**

现在的规则是「置顶优先于会话游标」。这意味着用户一改置顶，所有在跑的会话都要迁移。建议给 `acquire` 加一个 `prefer: 当前原生账号` 参数：只要这个账号可用，就排第一（D9）。主人说过不要「会话级固定账号」，这不是固定：账号一冷却就照样换。

### 5.3 额度信号进读数，而不是另起一套

service 需要补一个方法 `observeQuota({provider, accountId, windows, at})`，走 `fetchOne` 成功时写读数的同一条路径。这样新鲜度和 inventory 都能用上。

- **Claude：** `rate_limit_event` 里的 `unifiedWindows`。注意两点：
  - 那里的 `utilization` 是 0–1 的小数，要乘 100；
  - `resetsAt` 是 epoch 秒。
  这两点都已记在 FINDINGS。
- **ChatGPT：** `account/rateLimits/updated`，直接复用 `parseCodexRateLimits`。
- **agy：** 会话里没有额度信号，继续用 `agy -p "/usage"` 定时读。

另外有一处小改动：Claude 现在一律按「模型」范围冷却。但 `seven_day` 这类是全模型的限额，失败对象里可以带 `scope` 提示。否则换另一个模型时，还会在同一个账号上白撞一次。

---

## 6. 资源与泄露

### 6.1 每个会话占什么，何时回收

| | Claude | ChatGPT | agy |
|---|---|---|---|
| **每个会话占用** | 一个 CLI 子进程，205–225 MB〔实测〕；进程内的 MCP Server 对象；自管的转写文件；CLI 自己在账号目录里的本地转写（类型声明说 store 只是镜像，但探针的 seed 那次没留下本地文件，两者对不上，V2 核对） | 账号进程（91–100 MB，按账号算）里的一个 thread；thread 的记录在 `CODEX_HOME` 里 | 账号进程（约 200 MB，按账号算）里的一个 session；agy 数据目录里一份记录 |
| **闲置回收（建议值，D11）** | 闲置 10 分钟关进程。1 小时内再 `resume`，缓存还是热的 | 闲置 30 分钟 `thread/unsubscribe`；账号进程没有 thread 满 10 分钟就退出 | 闲置 30 分钟 `session/close`；进程同理 |
| **挂起回收** | 挂起 60 分钟：`interrupt()`，再关进程 | 挂起 60 分钟：`turn/interrupt`。codex 自己能挂多久，V5 测出来再定 | 原生 3 分钟就自己断了 |
| **上限** | 活进程软上限 8：超了先关最久闲置的；全部都在挂起就照开，并告警。硬上限 16，再多就以明确的错误拒绝 | 每个账号一个进程，不另设上限 | 同左 |
| **保留期** | 14 天无活动：删掉自管转写，再用 `deleteSession()` 删 CLI 本地转写 | `thread/delete` | 只能 `session/close`。数据目录里的记录留着，不碰 agy 的文件 |

- **DSH 没有「会话结束」通知**（接缝文档第 9 节），所以只能靠计时和上限回收。以后如果找到会话归档事件，可以用来加速回收。
- **插件销毁或宿主退出时：** 全部原生会话依次关闭，pending 全部作废，登记落盘。
- **改配置会重启整个 fiber：** 等于所有原生会话关一遍，之后按需 `resume`。
- **子代理放大占用：** 每个子代理都是独立会话。Claude 上开 10 个并行子代理就是约 2 GB，所以要设上限。

### 6.2 被丢弃的流怎么处理（对照 Grok 复盘的三层根因）

原生侧是推送的：模型在生成，CLI、app-server、agy 就会往我们这边写，桥没法对模型施加背压。所以复盘里的「按需拉取」不能照搬，改成下面三条：

1. **每个原生会话一个泵，始终在读。**
   - Claude：一直对 SDK 的迭代器做 `for await`，不让 SDK 或管道里积压。
   - Codex 和 agy：一直读 stdout 的行。
2. **泵只在有人接的时候存事件。**
   - **有 DSH 流挂接时**，泵把事件放进这个流的信箱。
     - 信箱天然以一次原生采样的输出为上限，因为受 max_tokens 约束。
     - 另设 8 MB 硬上限。超了说明本地消费卡住了：中断原生，以 `TRANSPORT` 失败结束。
   - **没有 DSH 流挂接时**，泵只更新状态，不存事件。
     - 这时如果原生还在产出内容（不是心跳，也不是额度事件），就是「没人接的产出」：中断原生，标脏。
3. **生成器的 `finally` 是唯一的收尾处。**
   - `break`、`return()`、抛错、signal 四条路都走到这里。
   - 收尾的几步各自独立执行，某一步失败就记日志，不吞掉、不影响下一步：
     1. 摘掉 signal 监听；
     2. 从会话上摘下信箱；
     3. 原生停在工具调用上或回合已结束，就什么也不动；
     4. 否则调 `interrupt` / `turn/interrupt` / `session/cancel`，并标脏。
   - 不在长期存活的 signal 上叠 `AbortSignal.any`。

pending 表每一项只存 resolver 和 id。

### 6.3 挂起的工具调用永远等不到结果时

- **到了挂起时限：** 中断原生，关进程，登记里记「挂起丢失」。
- **DSH 后来带着结果回来：** 走 4.1 的 A′。C-resume 成立就无缝接上，不成立就按 4.3 报错。
- **原生进程死了：** pending 全部清掉，挂接着的流以 `TRANSPORT` 结束，进程上的所有会话都标脏。
- **DSH 再也不回来：** 由保留期清理。

### 6.4 压力测试：不过就不算完成

1. **准备三个假 runtime：**
   - 假的 SDK `query()`；
   - 假的 app-server：一个 node 子进程；
   - 假的 ACP agent。
   它们都在被丢弃后继续发送。
2. **连续跑 5000 次请求，其中：**
   - 40% 中途 `break`；
   - 20% 用 signal 取消；
   - 10% 在挂起时就不再回来；
   - 其余正常跑完。
3. **断言：**
   - 每个被丢弃的进行中回合都调用了中断；
   - `process.getActiveResourcesInfo()` 回到基线；
   - 强制 GC 后，堆不随请求数增长；
   - 长期存活的 signal 上没有残留监听；
   - 在假时钟下，pending 表、信箱、BridgeSession 都按计时归零。

---

## 7. 分期

### 第 0 步：开工前

- 主人确认第 8 节的决定。
- 用真账号跑 V1、V2、V4，只需要几次 haiku 级的调用。这三项决定 Claude 修补路径的写法。

### 第 1 期：公共骨架 + Claude

**交付**

- `bridge/` 全部核心、Claude 驱动、路由注册（只列启用的模型）。
- service 的补充：`observeQuota`、`acquire` 的 `prefer` 参数、按会话查询 `bridgeSessions()`。
- 一个「桥诊断」脚本：对同一个 DSH 会话，并排列出 DSH 历史指纹和原生转写。

**支持的范围**

- 支持：新会话、工具挂起与续跑、插话、两种取消、闲置与挂起回收、DSH 重启后续上，以及压缩、分叉、切模型之后的修补或重建。
- 支持：辅助请求的一次性调用、新回合里的换号。
- 不含：图片、长挂起时释放进程（park）、工具边界换号、defer。

**离线验证（不联网）**

- 对账的表驱动测试，覆盖第 2.5 节每一条规则，以及第 4 节 A–H 的每种情形。
- chunk 协议一致性：usage 在 finish 之前，finish 之后无输出，块编号连续。
- 失败映射测试。
- 与 selection 的集成测试：首块前会换号；首块后绝不换号；autoSwitch 关闭时只记冷却。
- 资源计时测试：假时钟。
- 6.4 的压力测试。

**真账号验证（缺省 Claude 账号，haiku、low 档）**

在 `dsh web` 里按脚本跑下面十个场景，每个都用桥诊断核对两边一致：

1. 多轮带工具调用；
2. 审批挂 5 分钟以上再批准；
3. 挂起期间插话；
4. 流式中途停止；
5. 审批中停止，然后发新消息；
6. 挂起中重启 DSH；
7. `/compact` 之后继续；
8. 分叉后两边各自继续；
9. 从 DeepSeek 切到 Claude 再切回去；
10. 额度事件进了读数。

**需要主人动手**

在面板里登录第二个 Claude 账号，用来做 V3 和换号迁移。

### 第 2 期：ChatGPT（D4 定了才做）

**交付**

- Codex 驱动：每个账号一个 app-server。
- 本地生成的模型目录、dynamicTools、steer、interrupt。
- 基于 inject、revert、fork 的修补；读数事件。

**验证**

- 离线部分同第 1 期，外加假的 app-server。
- 真账号先跑 V5，再跑第 1 期的十个场景。
- 主人登录第二个 ChatGPT 账号，用来测换号。

### 第 3 期：Antigravity（实验性，默认关）

- **先跑 G1、G2、V6。**
  - G1 不过：不做，只保留账号和额度。
  - G2 不过：只在主人手动打开时提供，并在模型说明里写明「工具（含审批等待）超过 3 分钟，会话会退化成文字重建」。
- **交付：** agy 驱动、回环 HTTP MCP 端点、许可过滤、文字转写重建、错误文字分类。
- **验证：** 场景同第 1 期，但预期是降级，核对降级是否如实提示。

### 第 4 期（可选）

- Claude 长挂起时释放进程（park），前提是 V1 成立；
- 工具边界换号；
- 图片；
- 辅助请求从长驻会话分叉，以复用缓存。

### 验证清单

**V1 Claude 的 C-resume**

- (a) store 最后一行是真实的工具结果，不带 prompt 直接 `resume`，会不会采样；
- (b) 推一条内容是 tool_result 块的 `SDKUserMessage`；
- (c) 两种做法各加了哪些 DSH 不记录的文字。

**V2 Claude 自管 store**

- `load` 返回截断或改写过的行，CLI 是否接受；
- 本地转写是否仍然写进账号目录；
- `mirror_error` 的行为。

**V3 Claude 跨账号**

- 同一份 store 在第二个账号下 `resume`；
- 带签名的 thinking 能否被接受。

**V4 Claude 选项**

- `autoCompactEnabled:false` 是否生效；
- `setModel`、`applyFlagSettings({effortLevel})` 是否生效；
- `verbatimPrompts` 实际去掉了哪些提醒；
- MCP 的 `tools/list_changed` 是否被理会；
- 在带 CLAUDE.md 的工作区里，`settingSources:[]` 是否真的不读它。

**V5 ChatGPT**

- 生成的目录对选定的几个模型都有效；
- 两个直连调用并行时，`item/tool/call` 和「采样结束」信号的先后；
- 直连模式下挂起时 steer；
- 挂 30–60 分钟；
- C-resume：空 input 或 `toolOutput`；
- `thread/revert`、非 ephemeral 的 `thread/fork`；
- 关掉 `apply_patch`、`request_user_input`、`tool_search` 的配置键；
- 两个 thread 同时跑回合；
- 原生压缩的事件和配置键。

**V6 agy**

- G1：默认模式下只读的内置工具会不会请求许可，以及哪种模式下所有内置工具都会请求；
- G2：在 HOME 的 `mcp_config.json` 里配一个服务器（按 conversation_id 路由），它的 `timeoutSeconds` 能不能放宽 3 分钟；
- 挂起时插话；
- `session/load` 之后模型是否记得；
- 文字种入的代价。

**V7 DSH**

- 审批中、执行中停止时，DSH 往历史里写什么：每个调用是不是都有结果；
- 实际会话里，开头的 system 和工具表多久变一次；
- DSH 重启后 replayState 还在不在；
- 自定义失败码在界面上怎么显示；
- 怎样拿到会话的工作区路径。

---

## 8. 需要主人拍板的决定

| # | 决定 | 我的建议 | 不这样做的后果 |
|---|---|---|---|
| D1 | 先做哪一家 | Claude → ChatGPT → agy | Claude 是证据最全的一家。先做别家，要先替 C-resume、direct mode 这些未知数买单 |
| D2 | 谁的历史说了算 | DSH 说了算：DSH 压缩后，按压缩后的历史重建原生；尽量关掉原生自己的自动压缩 | 如果保留原生的完整历史：模型看到的是 DSH 以为已经删掉的内容，日志和实际对不上；原生还会在 DSH 不知道的时候自己压缩 |
| D3 | Claude 用插件自管的 `sessionStore`（alpha，CLI 内部格式）做修补和迁移的基础 | 用。钉死 SDK 版本，升级前重跑 V1–V4 | 不用的话，所有对不上的情形和换号都只能把历史写成文字塞进首条消息：工具结构丢失，代价一样 |
| D4 | ChatGPT 用直连函数模式（每次启动从 `codex debug models` 生成本地目录，改掉 `tool_mode`） | 用。在模型说明里标注这是厂商没承诺支持的组合 | 只能用 code mode 的话，我建议不把 ChatGPT 当 DSH 的工具模型：模型看到的不是 DSH 的工具结果，调用 id 对不上，长挂起还要多花采样 |
| D5 | agy 做不做、怎么做 | 先跑 G1 和 G2。G1 不过就不做；G2 不过只做默认关闭的实验功能。G2 需要往 agy 的 `mcp_config.json` 里写东西，缺省账号就是主人真实的 HOME，要不要写，请一并决定 | 直接上线：内置工具可能绕过 DSH 的审批直接读文件；工具超过 3 分钟的会话会悄悄退化 |
| D6 | C-resume 不成立时怎么办 | 如实报错（`SUBSCRIPTION_BRIDGE_RESYNC`），请用户发一句话；只接受 runtime 自己的官方续跑机制 | 如果改成注入一句「继续」：模型看到了 DSH 日志里没有的话，违反「模型看到的都被记录」 |
| D7 | 原生 runtime 附带、DSH 不记录、去不掉的上下文：Claude 的账号邮箱、日期、cwd 提醒，Codex 的 skills 说明，agy 的自带提示 | 接受，把清单写进 `describe` 和模型说明；能关的都关（`verbatimPrompts`、Codex 的 `include_*`）。注意 Claude 会把账号邮箱给模型看 | 不接受的话，三家都做不成 |
| D8 | DSH 对这些路由不重试（`maxRetries:0`） | 是。首块前换号由桥做 | DSH 的重试会把同一段历史再发一遍，而原生是有状态的：要么重复投递，要么被第 2.5 节规则 7 拦下来变成报错 |
| D9 | 在跑的会话优先留在当前账号，置顶只影响新会话 | 是。给 `acquire` 加 `prefer` 参数 | 改一次置顶，所有在跑的会话都要迁移：缓存全冷；agy 还会变成文字转写 |
| D10 | 第 1 期在工具边界不换号 | 是。失败如实报，下一条消息再换 | 要在工具边界换号，就要靠没验证过的 C-resume |
| D11 | 资源默认值 | Claude 活进程软上限 8、硬上限 16；Claude 闲置 10 分钟回收，ChatGPT 和 agy 闲置 30 分钟；挂起 60 分钟回收；保留 14 天 | 回收得更晚：更占内存（Claude 每个会话约 210 MB）。回收得更早：更常冷启动，挂起回收后更常碰到 C-resume |
| D12 | 缺省账号目录里会留下原生会话的记录：bridge 的 thread 会出现在主人自己的 Codex 历史里，agy 的 session 会出现在 `session/list`，Claude 的本地转写待 V2 核对 | 接受，保留期满时删掉我们能删的（Codex thread、Claude 转写） | 改用 ephemeral thread 或不落盘：重启后接不上，分叉也做不了 |
| D13 | 路由名和目录 | `subscription-claude`、`subscription-chatgpt`、`subscription-agy`；只列启用的模型，于是停用真正生效 | 名字和 DSH 自带的 forge 家族或内置路由撞了，会 `DUPLICATE_ADAPTER` 或叫人混淆；列出停用的模型，停用开关就只是摆设 |
| D14 | 辅助请求（压缩、标题等）走一次性的原生调用 | 是 | 混进长驻会话：压缩请求会被当成历史大改，把原生会话拆掉。直接拒绝：这些路由上的会话就没法压缩、没有标题 |
| D15 | 图片第 1 期不做，只声明收文字 | 是。DSH 会把图片换成文字占位 | 第 1 期就做图片：要多测三家的图片输入和工具结果里的图片 |
| D16 | Claude 子进程的 cwd | 设成 DSH 会话的工作区，模型看到的 cwd 才是对的；代价是转写记在那个项目名下，主人在那里跑 `claude --resume` 会看到它们，保留期满时删除 | 用插件的空目录：CLI 告诉模型的 cwd 是错的，和 DSH 系统提示里的工作区对不上 |

**未决问题**（不需要拍板，但结果会改变设计）：

- **V1（C-resume）：** 决定 A′ 和 H 是无缝续上，还是报错。
- **V5（ChatGPT 的并行调用与采样结束信号）：** 决定什么时候结束 DSH 流。
- **G1、G2：** 决定 agy 做不做。
- **V7（DSH 在停止时怎样记工具结果）：** 决定「挂起中停止」是不是真能按插话处理。
- **三家真实的额度和登录失败信号：** 第 5 节的映射要在第一次真撞上的时候复核，所以桥对认不出的失败一律原样带原文抛出，不猜。
