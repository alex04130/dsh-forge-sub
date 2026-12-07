# claude-bridge：forge-claude 的离线实验台

`forge-claude` 建造方案第 4.5 节的 E0–E5 用的台子：**真 Agent SDK 起真 Claude Code 二进制，对一个回环上的假 Anthropic Messages 上游**，在接缝小样的 bwrap 沙箱里跑。不联网，不给 Anthropic 或任何厂商发请求，凭据是每次现编的字符串，主人的 Claude 登录在沙箱里看不见。

这里的东西都是探针，不是本模块的代码。

## 有什么

| 文件 | 是什么 |
|---|---|
| `run.mjs` | runner（宿主机上跑）：建运行目录，编夹具凭据，代理路再用系统的 `openssl` 现签一套夹具 CA 与证书，在接缝库的沙箱参数后面加遮盖，起 `lib/inside.mjs` 跑一个 case；收尾查残留进程，写 `summary.json`；`--save` 把去掉开发机布局与凭据值的证据抄到给定目录，抄完再搜一遍 |
| `lib/inside.mjs` | 沙箱里那一半：先证明隔离（`lib/preflight.mjs`），不成立就不起二进制；再起假上游、载入 SDK、把台子的帮手 `b` 交给 case |
| `lib/upstream.mjs` | 假上游：只答 `POST /v1/messages`（流式 SSE），别的一律拒并按到达顺序记下方法、主机、路径；断言凭据等于夹具值 |
| `lib/preflight.mjs` | 隔离证明：只有 `lo`、没有路由之后才去连一个公网地址（连不上），解析不了 `api.anthropic.com`，各遮盖是空 tmpfs，HOME、TMPDIR 在运行目录里 |
| `lib/sanitize.mjs` | 证据去布局：运行目录、主人主目录、SDK 位置换成占位，夹具凭据值换成 `<fixture-credential>`，邮箱打码 |
| `cases/e0-turn.mjs` | E0：一个回合里模型调一次 DSH 式假工具、拿到结果、答完 |
| `cases/e0-two-turns.mjs` | E0 附带：同一个长驻 query 里两个回合，CLI 进程不换 |
| `evidence/e0/` | E0 的证据（见下面「E0 的结论」） |
| `lib/e1-common.mjs` | E1 几个 case 共用：夹具账号目录与工作目录（每个文件一个独有的标记串）、编造的 `.credentials.json` 与 Anthropic profile、请求体扫描、目录快照、种子行、只在内存里的 `SessionStore` |
| `cases/e1-seed.mjs` | E1(a)(b)(c)：`sessionStore` 续用、种子写进账号目录（乙）、全新会话各留下什么 |
| `cases/e1-store-kill.mjs` | E1(a)：起 query 的进程被 kill -9 后 `claude-resume-*` 留不留 |
| `cases/e1-expired.mjs` | E1(a)：登录过期时 `sessionStore` 续用与乙各交出什么 |
| `cases/e1-leak.mjs` | E1(d)：账号目录与工作目录里的东西漏不漏进请求体（产品选项与对照） |
| `cases/e1-source.mjs` | E1(e)：凭据来源与 `accountInfo()` |
| `evidence/e1/` | E1 的证据（见下面「E1 的结论」） |
| `lib/e2-common.mjs` | E2 几个 case 共用：种子行与乙的落法、请求体解剖（每块文字的来历：DSH 的还是 CLI 加的）、工具表摘要、归属块字段、在请求体里找一段文字（含工具结果里面）、旁听 CLI stdin 控制帧的 `spawnClaudeCodeProcess` |
| `cases/e2-models.mjs` | E2 附带：CLI 自己的模型目录；各模型 id、别名、档位下请求的 `max_tokens`、thinking、effort、工具表、上下文放在哪 |
| `cases/e2-shape.mjs` | E2：DSH 真实的 system、31 个工具、首轮四条 user 经桥之后 CLI 发了什么、多少字节（要本机夹具，见 `e2/`） |
| `cases/e2-permission.mjs` | E2（N4）：`permissionMode` 不写、`'default'`、`'dontAsk'`+`allowedTools`（加 `auto` 对照）下的 `system/init` 与额外请求 |
| `cases/e2-seeds.mjs` | E2：续跑话、NRR、三个乱序结果的 C-resume、躲 NRR 的种法、挂起中推 user（四种 priority）、`max_tokens` 时挂着的调用 |
| `cases/e2-cresume20.mjs` | E2（N6、P-C1(b)）：C-resume 首个请求带不带 DSH 工具，两组各 20 次，加对照、并发与 `initialize` 帧 |
| `e2/run-capture.mjs`、`e2/capture-dsh-request.mjs` | 在接缝小样的沙箱里起 DSH（假路由，不起 claude）录 DSH 第一次主请求，写成本机夹具 `fixtures/e2-local/dsh-request.json`（目录自带 `.gitignore`，DSH 的提示与工具说明不进仓库；进仓库的只有大小与摘要） |
| `evidence/e2/` | E2 的证据（见下面「E2 的结论」）；raw 日志大于 250 KB 的压成 `.gz`（`zcat` 看），`upstream-records.json` 与 `requests.jsonl` 行数相同时删掉了前者 |
| `cases/e4-failures.mjs` | E4：失败信号逐种发（带额度头的 429、限流、过载、5xx、断流、登录类、拒答、`max_tokens`、上下文超长、`autoContinueAtUsageLimit`），每种一个新进程，记 CLI 交出的全部 SDK 消息与假上游答了什么，写成 `fixture-<信号>.json` |
| `e4/make-fixtures.mjs` | 把 `evidence/e4/*/fixture-*.json` 搬进仓库的 `tests/fixtures/claude/<信号>.<账号>.<模型>.json`，加上 `expect`（落到方案 3.4 的哪一行、凭什么认），写 `index.json`，再搜一遍开发机路径与令牌 |
| `tests/fixtures/claude/`（仓库根下） | E4 的失败夹具，B8 的表驱动测试用；`index.json` 是一览。原先在本目录的 `fixtures/failures/`，B6 用 `git mv` 搬了过去（只留一份） |
| `evidence/e4/` | E4 的证据（见下面「E4 的结论」）：每次运行的 `summary.json`、`preflight.json`、`e4-index.json`、`requests.jsonl` 等；`fixture-*.json` 已搬进夹具目录（现在是仓库的 `tests/fixtures/claude/`），`upstream-records.json` 与 `requests.jsonl` 行数相同就删掉了前者 |
| `lib/e3-common.mjs` | E3 几个 case 共用：记下子进程的 `spawnClaudeCodeProcess`（同一个沙箱里几个 query 并行时单独等某一个 CLI 退出）、带时刻的 SDK 消息摘要、停滞计时的读法（相邻两条 SDK 消息的最长间隔、哪些间隔够 5 分钟）、自己写回答用的 SSE 与非流式 JSON 片段 |
| `cases/e3-hold.mjs` | E3（N5、P-C2）：一个沙箱一种设置（不设 / `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0` / 再加 `disableAutoBackground`），两个 35 分钟挂起（5.5、4.6）并行，同时依次跑 150 秒的挂起、挂起中推 user、宿主设 `CLAUDE_AUTO_BACKGROUND_TASKS=1` 的对照 |
| `cases/e3-watchdog.mjs` | E3（N7）：上游在响应头前、`message_start` 后、第一段文字后停 6 分钟（另有带 ping 的、一直停的、重试也慢的、关掉非流式回退的），无额度头的 429（`retry-after: 5`）、529、500 各 3 次与一直失败；记 CLI 何时掐断、`api_retry`、SDK 消息的最长间隔，算桥的 5 分钟停滞计时会不会开火 |
| `cases/e3-traffic.mjs` | E3（N8）：`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` 设与不设，各两次，依次跑，按时间窗数 CLI 发出的每个请求 |
| `evidence/e3/` | E3 的证据（见下面「E3 的结论」）；`upstream-records.json` 与 `requests.jsonl` 行数相同就删掉了前者 |

只用 Node 自带的模块。SDK、`@modelcontextprotocol/sdk` 与二进制用的是已经装好的那份，在沙箱里只读可见，不复制、不安装。

## 怎么跑（一条命令）

位置从环境变量或参数读，没有缺省：

```sh
export CLAUDE_BENCH_SEAMS_LIB=<接缝小样>/lib/home.mjs        # 或 --seams-lib
export CLAUDE_BENCH_SDK=<node_modules>/@anthropic-ai/claude-agent-sdk   # 或 --sdk
export CLAUDE_BENCH_SCRATCH=<会话临时目录>/claude-exp           # 或 --scratch，运行目录建在这下面

node run.mjs cases/e0-turn.mjs --way proxy                       # 代理路（缺省凭据 oauth）
node run.mjs cases/e0-turn.mjs --way base-url --cred apikey      # ANTHROPIC_BASE_URL 路，编造的 API key
node run.mjs cases/e0-turn.mjs --way proxy --preflight-only      # 只做隔离证明，不起二进制
node run.mjs cases/e0-turn.mjs --way proxy --save evidence/e0/x  # 抄出去掉布局的证据
```

| 参数 | 缺省 | 说明 |
|---|---|---|
| `--way` | `base-url` | `base-url`：CLI 的环境里设 `ANTHROPIC_BASE_URL=http://127.0.0.1:<端口>`。`proxy`：设 `HTTPS_PROXY=http://127.0.0.1:<端口>` 与 `NODE_EXTRA_CA_CERTS=<夹具 CA>`，假上游当代理，用夹具 CA 签的证书冒充 `api.anthropic.com` |
| `--cred` | `oauth` | `oauth`：编造的 `CLAUDE_CODE_OAUTH_TOKEN`（与长期 token 账号同一条代码路径）；`apikey`：编造的 `ANTHROPIC_API_KEY` |
| `--port` | 3250 | 只收 3250–3269。每次运行有自己的网络命名空间，端口只在一次运行之内会撞 |
| `--timeout` | 180 | 整次运行的秒数；case 自己的时限比它少 15 秒 |
| `--model` | `claude-sonnet-4-6` | 交给 SDK 的 `model`；假上游照原样回在 `message_start` 里 |
| `--label` | `<case id>-<way>-<cred>` | 运行目录名的前缀 |
| `--args` | `{}` | 一段 JSON，case 里读 `b.args` |
| `--no-debug` | 开着 | 不给 CLI `debugFile`（缺省开着，debug 日志在 `logs/cli-debug-*.log`） |
| `--mcp-sdk` | 从 SDK 目录照 Node 的规则往上找 | `@modelcontextprotocol/sdk` 的包目录 |

退出码：holds 且没有残留进程 → 0；does-not-hold → 2；not-run 或有残留 → 1；证据里搜出布局或凭据值 → 65。

运行目录 `<scratch>/<label>-<时间>-<pid>/`：`results/`（`preflight.json`、`result.json`、`requests.jsonl` 假上游逐条记录、`bodies/NNN.json` 完整请求体、`sdk-messages.jsonl` 每条 SDK 消息的摘要、`events.jsonl` MCP 调用与 `canUseTool`、`cli-stderr.jsonl`、case 写的 `<名字>.json`）、`logs/inside.log`、`logs/cli-debug-*.log`、`claude-config/<n>/`（每个 query 一个新的 `CLAUDE_CONFIG_DIR`）、`runtime-cwd/<n>/`（每个 query 一个新的空工作目录）、`ca/`（代理路的夹具 CA）、`command.json`（完整的 bwrap 参数与环境变量名）、`summary.json`。`bodies/` 与 debug 日志不抄进 `--save`。

## 沙箱

接缝库的 `bwrapArgs`（无网只剩回环、独立 PID 空间、主人主目录只读、主人的 DSH 目录盖成空 tmpfs）后面，runner 再加：

- `--tmpfs /tmp`，再把运行目录挂回来。**不能省**：CLI 不管 `TMPDIR`，把收件套接字建在 `/tmp/cc-socks-<uid>/<pid>.sock`（debug 日志里看得到）；文件系统上的套接字不受网络命名空间隔离，不盖就和宿主机上别的 Claude Code 进程共用这个目录。接缝库自己不盖 `/tmp`。
- 主人的 `~/.claude`、`~/.codex`、`~/.gemini`、`~/.config/anthropic` 各盖一层空 tmpfs，`~/.claude.json` 用 `/dev/null` 盖住，`/run/user/<uid>` 盖一层空 tmpfs。只盖存在的（只看在不在、是目录还是文件，不读内容）；不存在的写进 `summary.json` 的 `coversSkipped`。
- 2026-12-06 起另盖主人的 Claude Code 自己的 `~/.cache/claude`、`~/.cache/claude-cli-nodejs`（真实会话的 MCP 日志）、`~/.local/state/claude`、`~/.local/share/claude`：不是凭据，CLI 的 HOME、XDG_* 都指运行目录、不去读它们，盖住是纵深防御。E0–E4 的证据是加这四处之前跑的（那时它们在沙箱里只读可见、没被读）；加了之后的隔离证明在同一天的 `--preflight-only` 里看过（18 条全过）。
- 沙箱里那个 Node 进程的环境是接缝库的白名单（HOME、TMPDIR、XDG_* 都在运行目录里）加 `BENCH_CONFIG`。CLI 子进程的环境由 `b.childEnv()` 从零拼，不继承。

每次运行在起二进制之前都先做隔离证明，写进 `results/preflight.json`；有一条不成立就不起二进制，结论是 not-run。

## 写一个 case

```js
// cases/x.mjs —— runner 不在宿主机上 import case，只从源码里读 `export const meta = { id: '…'` 那一行起名
// （所以 meta 照这个样子写在一行里）；case 只在沙箱里、隔离证明过了之后由 inside.mjs import。模块顶层照旧不要有副作用。
// 沙箱里 case 被复制成 bench/case.mjs，旁边只有 lib/ 与 fixtures/：别 import 本目录的别的文件
export const meta = { id: 'x', title: '…' }
export async function run(b) {
  const server = b.dshServer({
    tools: [{ name: 'lookup', description: '…', parameters: { type: 'object', properties: { key: { type: 'string' } } } }],
    onCall: async (call) => ({ content: [{ type: 'text', text: 'alpha = 42' }] }),   // call = { name, args, toolUseId }
  })
  b.upstream.script(b.queue(b.hasTool('mcp__dsh__lookup'), [
    { toolUse: { name: 'mcp__dsh__lookup', input: { key: 'alpha' } } },
    { text: 'alpha is 42.' },
  ]))
  const input = b.input()
  const q = b.sdk.query({ prompt: input, options: b.options({ mcpServers: { dsh: server } }) })
  input.push(b.user('look up alpha'))
  const { how, messages } = await b.drain(q)          // 读到 result 为止；可以再 push、再 drain
  b.check('答完了', how === 'result', { how })
  input.end(); q.close()
}
```

### 帮手 `b`

| 成员 | 说明 |
|---|---|
| `b.options(over)` | 产品式的 `query` 选项：3.3 表与 MB §3.1 的骨架（`tools: []`、`settingSources: []`、`skills: []`、`strictMcpConfig`、`permissionMode: 'default'`、`includePartialMessages`、自定义 system、`thinking adaptive`、`settings` 关自动压缩、自动记忆、自动换模型、额度用尽后自动续跑，`canUseTool` 只放 `mcp__dsh__*`）。`over` 覆盖同名键；`over.env`、`over.settings` 合并（`env` 里值为 `undefined` 的键删掉）；`over.configDir` 指定 `CLAUDE_CONFIG_DIR` |
| `b.childEnv(extra, configDir)` | CLI 子进程的环境：PATH、HOME、TMPDIR、XDG_*、新的 `CLAUDE_CONFIG_DIR`、`CLAUDE_AGENT_SDK_CLIENT_APP=forge-subscription-bench/0.0.0`、`CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`、`CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING=1`、3.3 表的 `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`、`CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0`、`CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1`、`MAX_MCP_OUTPUT_TOKENS=200000`，加上这条路的变量与夹具凭据 |
| `b.dshServer({ name='dsh', tools, onCall, timeout })` | DSH 式的进程内 MCP 服务器：`@modelcontextprotocol/sdk` 的低层 `Server`，工具参数是 JSON Schema（G15），每个工具带 `readOnlyHint`、`anthropic/alwaysLoad`、`anthropic/maxResultSizeChars: 500000` |
| `b.input()` / `b.user(content, extra)` | 长驻输入队列（`push`、`end`）与一条 `SDKUserMessage` |
| `b.drain(q, { untilResult=true, timeoutMs, onMessage })` | 读 query 直到 `result`、迭代器结束或超时，回 `{ how, messages }`。**用显式迭代器读**：跳出 `for await` 会调 `return()`，SDK 当场把 CLI 关掉（E0 里踩过）。同一个 query 可以多次 drain |
| `b.upstream` | `script(fn)`、`other(fn)`（非 Messages 路径，见下）、`records`（按到达顺序，见下）、`waitFor(pred, ms)`、`credentialMismatches` |
| `b.queue(pred, steps, { after, other })` / `b.hasTool(name)` | 常用编排：满足 `pred` 的请求依次取 `steps`，别的请求答 `other`（缺省一句 `ok`）。主循环请求才带 DSH 的工具，`hasTool` 用来认它 |
| `b.newConfigDir()` / `b.newCwd()` | 运行目录里新的空 `CLAUDE_CONFIG_DIR` / 工作目录 |
| `b.check(name, ok, details)`、`b.note`、`b.evidence(name, data)`、`b.verdict(v, why)` | 结论与证据（写进 `results/`，写之前去布局）。不给 `verdict` 就按 check 算 |
| `b.args` / `b.fixturesDir` | `--args` 的 JSON / 本目录 `fixtures/` 在运行目录里的副本（没有时是 `null`） |
| `b.now()`、`b.sleep`、`b.log`、`b.scrub`、`b.clip`、`b.config`、`b.runDir`、`b.resultsDir`、`b.sdk` | 其它。`b.now()` 与假上游记录里的 `t` 同一个零点 |

### 假上游的一步

`script(fn)` 的 `fn(request)` 回一步，或回 `undefined`（答一句 `ok`）。`request` 是 `{ seq, method, path, headers, reqClass, body, via }`，`headers` 是原样的（含夹具凭据，别记下来），`reqClass` 是 `x-claude-code-request-class`（主循环是 `main`）。

| 字段 | 说明 |
|---|---|
| `text` | 一个文字块 |
| `toolUse: { name, input, id? }` | 一个工具调用块，不给 `id` 就编 `toolu_bench_NNNN`；有工具调用时 `stop_reason` 缺省 `tool_use`，否则 `end_turn` |
| `blocks: [...]` | 直接给块：`{type:'text',text}`、`{type:'tool_use',name,input,id?}`、`{type:'thinking',thinking,signature?}` |
| `stop_reason`、`usage`、`outputTokens` | 覆盖 `message_delta` 与 `message_start` 里的值 |
| `headers` | 这次回答多带的响应头（例如 `anthropic-ratelimit-unified-*`） |
| `error: { status, type, message, headers?, body? }` | 不出流，回一个 JSON 错误 |
| `stallMs` / `eventDelayMs` / `cutAfter` | 回答前停多久 / 每个 SSE 事件之间停多久 / 只发前 N 个事件就收尾（缺最后的 `message_delta` 就是断流） |
| `handler(request, res)` | 自己写回答 |
| `label` | 记进结局 `answered:<label>` |

非 Messages 的路径（OAuth 刷新、`/api/*`）缺省一律拒（固定 404）。case 用 `b.upstream.other(fn)` 给一个处理函数时，`fn({ seq, method, host, path, body })` 回 `{ status, json, headers?, label? }` 就照答（记成 `answered-other:<label>`），回 `undefined` 照旧拒；`other(null)` 撤掉。`body` 是解析过的 JSON 正文，只交给 `fn`，不记（刷新请求里有刷新 token）。E4 用它让刷新拿到 `invalid_grant`。

### 记录（`requests.jsonl`、`b.upstream.records`）

每个请求一行，`seq` 是到达顺序：`via`（`direct` / `connect` / `tunnel` / `proxy-http`）、`method`、`host`、`path`（带查询串）、`reqClass`、`status`、`outcome`、`credential`（`match` / `mismatch` / `absent`，不记值）、`headers`（凭据类只记长度）、`bodyBytes`、Messages 请求另有 `bodyFile`、`model`、`toolNames`、`messageId`、`toolUseIds`。

`outcome`：`answered:<label>`；`answered-other:<label>`（`other(fn)` 答的非 Messages 请求）；`refused:hello`（`HEAD /api/hello`）、`refused:count_tokens`、`refused:not-messages`（别的路径，含代理隧道里 Anthropic 自家的接口）、`refused:connect-host`（代理路上 CONNECT 到 Anthropic 一族以外的主机，403）、`refused:plain-proxy-request`；`tunnel-opened`；`credential-mismatch`（Messages 请求的凭据不等于夹具值：回 401、不往下答）；`tls-error`。拒的都是固定的 404（CONNECT 是 403）。

## E0 的结论（2026-12-06）

SDK 0.3.332，二进制 Claude Code 2.1.332（`@anthropic-ai/claude-agent-sdk-linux-x64/claude`，402325736 字节，sha256 `a2df1f41…d026`），`@modelcontextprotocol/sdk` 1.32.2，Node 24.22.3，bubblewrap 0.11.1，OpenSSL 3.5.5。

| 运行 | 结论 | 证据 |
|---|---|---|
| `e0-turn`，`base-url`，编造的 `CLAUDE_CODE_OAUTH_TOKEN` | holds（一次运行，10 条检查全过） | `evidence/e0/turn-base-url-oauth/` |
| `e0-turn`，`proxy`，编造的 `CLAUDE_CODE_OAUTH_TOKEN` | holds（一次运行，10 条检查全过） | `evidence/e0/turn-proxy-oauth/` |
| `e0-turn`，两条路，编造的 `ANTHROPIC_API_KEY`（对照） | holds | `evidence/e0/turn-*-apikey/` |
| `e0-two-turns`，两条路，oauth | holds（一次运行，5 条检查全过） | `evidence/e0/two-turns-*-oauth/` |

括号里是一次运行里过了几条检查，不是跑了几次。每种配置的证据只留了一次运行；当时两条路 oauth 各另跑了 3 次、都是 holds，那几次没留证据，不作依据。每次收尾没有残留进程。看到的（时刻都是从 `query()` 起算）：

- 一个回合整条走通：假上游答 `tool_use` → 进程内 MCP 收到调用，`toolUseId` 等于假上游编的 id → 第二个主请求以这个 id 的 `tool_result` 结尾 → 答完，`result` 是剧本最后一句。两个主请求的路径都是 `/v1/messages?beta=true`，`x-claude-code-request-class: main`，工具表只有 `mcp__dsh__lookup`，键是 `name`、`description`、`input_schema`、`eager_input_streaming`（`main-requests.json` 只记了键；`input_schema` 的内容这里没有逐字比过，E2 的字节账里工具表只比 DSH 直连多出每个工具名的前缀与 `eager_input_streaming`，大小对得上）。
- 凭据：两条路上每个 Messages 请求都带着夹具值（oauth 走 `Authorization: Bearer`，`anthropic-beta` 里有 `oauth-2025-04-20`；apikey 走 `x-api-key`）。`accountInfo()` 与 `initializationResult().account`：oauth 在两条路上都是 `tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN'`、`apiProvider: 'firstParty'`，`system/init` 的 `apiKeySource: 'none'`；apikey 是 `tokenSource: 'none'`、`apiKeySource: 'ANTHROPIC_API_KEY'`。
- 订阅才有的分支走得到：假上游回答里带 `anthropic-ratelimit-unified-status: allowed` 等头时，oauth 路上 CLI 交出一条 `rate_limit_event`（`rateLimitType: five_hour`、`unifiedWindows`），两条路都一样；apikey 路上没有。
- `base-url` 路：假上游收到 `HEAD /api/hello`（拒）与两个 Messages 请求。CLI 直接去 `api.anthropic.com` 的请求（`/api/claude_cli/bootstrap`、`/api/event_logging/v2/batch`）在沙箱里解析不了（debug 日志 `EAI_AGAIN`），不拖启动：第一个 Messages 请求约 0.21 s 到（留了证据的两次：oauth 206 ms、apikey 212 ms；当时另跑的几次在 203–212 ms，没留证据）。
- `proxy` 路：夹具 CA 被 CLI 收下（debug 日志「Appended extra certificates from NODE_EXTRA_CA_CERTS」），环境 token 时全部流量经 `CONNECT api.anthropic.com:443`，没有 CONNECT 到别的主机（登录账号去刷新时另有 `CONNECT platform.claude.com:443`，见 E1、E4；`lib/upstream.mjs` 放行 Anthropic 一族主机，夹具证书也含 `*.claude.com`），没有 `HEAD /api/hello`（文档说配了代理就不发）。隧道里 Messages 之外还有 `GET /api/claude_code/settings`、`GET /api/claude_code/policy_limits`、`POST /api/eval/sdk-…`、`GET /api/claude_cli/bootstrap?…`、`POST /api/event_logging/v2/batch`（apikey 时另有 `/api/claude_code_penguin_mode`、`/api/claude_code/organizations/metrics_enabled`），都被 404 拒，CLI 照常跑完。第一个 Messages 请求约 0.23 s 到（留了证据的两次：oauth 231 ms、apikey 232 ms；当时另跑的几次在 228–234 ms，没留证据）。代理路上的请求更像直连：`anthropic-beta` 多了 `prompt-caching-scope-2026-01-05`、`tool-provenance-2026-10-26`、`thinking-binding-controls-2026-08-01`、`cache-diagnosis-2026-04-07`，多了 `x-claude-code-sandy-plover`、`x-client-request-id` 头。
- 长驻：同一个 query 里推第二条 user，同一个 claude 进程答第二个回合，请求带着第一回合的历史。
- 收尾：`close()` 后进程退出，apikey 约 50 ms，oauth 约 0.56 s。差在内置遥测插件 `cc-plugin-telemetry` 的 `session.end` 钩子：oauth 时约 0.5 s 才结束（debug 日志「session.end settled in 50x ms」；`base-url` 路上是两次往 `/api/event_logging/v2/batch` 的发送、相隔约 0.5 s，都解析不了；代理路上它的发送被 CLI 自己以「Couldn't load your organization's policy」拦下），apikey 时 0.8 ms 结束。真网络下这一段要多久没看过。

## E1 的结论（2026-12-06）

同一个台子、同一份 SDK 与二进制。**E1 的全部运行都用台子缺省的 `--model claude-sonnet-4-6`（旧一族）**；5.x 一族的请求形状不同（E2），所以 (d)「漏不漏」在 5.x 上没看过，要用 `--model claude-sonnet-5-5` 补跑 `e1-leak` 的 `product` 与 `control` 各一次。每次运行在起二进制之前都做了隔离证明（各目录下的 `preflight.json`），收尾没有残留进程。夹具里的值全是编的：凭据是 runner 现编的那一个，刷新 token、profile 的 token、uuid、邮箱都写死成假值；证据里邮箱一律打码。

夹具账号目录与工作目录放在**沙箱自己的 `/tmp`**（空 tmpfs，沙箱退出就没了），不放在运行目录：2.1.332 不读「像会话临时目录」的路径下的 CLAUDE.md 与 rules（二进制里的原话：「it, or what it links to, is in a session's scratchpad, a folder laid out like one (claude/<project>/<session id>/scratchpad …)」），而运行目录正在 `…/scratchpad/claude-exp/` 下。E1(e) 不测 CLAUDE.md，账号目录与 HOME 都在运行目录里。

怎么跑（位置变量同上）：

```sh
node run.mjs cases/e1-seed.mjs --way proxy --args '{"acct":"login"}'      # 或 "token"；--way base-url 同样
node run.mjs cases/e1-store-kill.mjs --way proxy --args '{"acct":"login"}'
node run.mjs cases/e1-expired.mjs --way proxy
node run.mjs cases/e1-leak.mjs --way proxy --args '{"variant":"product"}'   # product | product-skills-unset | control | control-tools；另有 login、claudeMd、projectEntry 三个开关
node run.mjs cases/e1-source.mjs --way proxy --timeout 600
```

| 运行 | 结论 | 证据 |
|---|---|---|
| `e1-seed`，登录账号与 token 账号，两条路 | holds（13/13） | `evidence/e1/seed-{login,token}-{proxy,base-url}/` |
| `e1-store-kill`，登录与 token | holds | `evidence/e1/store-kill-{login,token}-proxy/` |
| `e1-expired`，两条路 | holds | `evidence/e1/expired-{proxy,base-url}/` |
| `e1-leak`，产品选项 6 种、对照 3 种 | holds | `evidence/e1/leak-*/` |
| `e1-source`，两条路 | holds（7/7） | `evidence/e1/source-{proxy,base-url}/` |

**(a) `sessionStore` + `resume`（丙）。** SDK 在 DSH 一侧的 `$TMPDIR` 下建 `claude-resume-<随机>/`（0700），CLI 的 `CLAUDE_CONFIG_DIR` 就指它。登录账号：里面有 `.credentials.json`（0600，访问 token 是账号目录里那个，`refreshToken` 被删掉），另有 `.claude.json`（0664，带账号资料）、`settings.json`、CLI 这次的转写。token 账号（槽里没有 `.credentials.json`）：不复制凭据，其余照样。`close()` 后目录被删，账号目录一字未改。起 query 的进程被 SIGKILL：目录连同凭据副本留在盘上；CLI 子进程没有跟着退，20 s 时还活着，32 s 时已不在（假上游拖着的回答约 25 s 到）。登录过期时：丙这条路 CLI 一次刷新都不试（副本里没有刷新 token），乙这条路 CLI 去刷新（代理路上假上游看到 12 次 `POST platform.claude.com/v1/oauth/token`，都 404）；两条路交出的一样：`assistant.error: 'authentication_failed'`、两条 `api_retry`（401）、`result` 的 `subtype` 是 `'success'` 而 `is_error: true`、`api_error_status: 401`、`terminal_reason: 'api_error'`，文字 `Failed to authenticate. API Error: 401 OAuth token has expired…`。账号目录里的 `.credentials.json` 两条路都没被改写。

**(b) 乙：种子写进 `<账号目录>/projects/forge-bridge-<id>/<uuid>.jsonl`，设 `CLAUDE_CODE_PROJECT_DIR_NAME=forge-bridge-<id>`，`resume` 它，不给 `sessionStore`。** 续上了（`session_id` 就是种子的 uuid）；CLI 的 `CLAUDE_CONFIG_DIR` 就是账号目录，`$TMPDIR` 下没有 `claude-resume-*`。假上游看到的模型输入与 (a) **逐字节相同**（`messages`、去掉归属块的 `system`、`tools`、采样参数；归属块在 base-url 路上也相同，代理路上只差每个请求自己的 `cch=`、`cc_prompt_id`）。CLI 把这次的转写接在种子文件后面（约 +13 KB），没有在 `projects/<cwd 派生名>/` 下另写。删掉 `<uuid>.jsonl`（这次没有大结果，`<uuid>/` 没出现）后种子目录里不剩这个会话的东西。账号目录里 CLI 自己留下的：`.claude.json` 改了、`backups/.claude.json.backup.*`、`plugins/store/cc-plugin-agents-md_builtin-*.json`、`sessions/`、`telemetry/1p_failed_events.<sid>.*.json`（遥测发不出去时才有），代理路上 token 账号另有 `remote-settings.json(.synced-at)`。对照 (b0)：同样的种子、**不设** `CLAUDE_CODE_PROJECT_DIR_NAME`，照样续上，转写也接在那个文件后面——CLI 找种子是按 uuid 在 `projects/*` 里找，这个变量管的是新会话写到哪里。

**(c) 全新会话。** 设了 `CLAUDE_CODE_PROJECT_DIR_NAME`：转写在 `projects/forge-bridge-<id>/<sid>.jsonl`；不设：在 `projects/<cwd 派生名>/<sid>.jsonl`。其余同 (b)。这个变量在 2.1.332 上生效。

**(d) 漏不漏。** 夹具：账号目录里 CLAUDE.md、自动记忆（索引与条目）、skill、agent、command、output style、rule、`settings.json`（language、钩子、`enabledPlugins`）、一个目录式 marketplace 里的 plugin（skill、command、agent、钩子）、`.claude.json` 里的 MCP 服务器与编造的账号资料；工作目录里 CLAUDE.md、`.claude/CLAUDE.md`、`CLAUDE.local.md`、AGENTS.md、`.claude/settings*.json`（钩子）、`.claude/{skills,agents,commands,rules}/`、`.mcp.json`、一个 git 仓库。产品选项（`settingSources: []`、`strictMcpConfig`、`tools: []`、关自动记忆）下，`skills: []` 与不给、登录与环境 token、只有 AGENTS.md、两条路：**每个请求体里都没有任何夹具标记**，只有账号邮箱（`.claude.json` 的 `oauthAccount`）以 `userEmail` 提醒进了第一条 user（D3 已接受；token 账号的 `.claude.json` 里有账号资料时也一样）；组织名没进。夹具里的钩子与 stdio MCP 服务器一个都没被执行，`system/init` 里没有夹具的名字。请求体约 3.4 KB，自带的 19 个 skill、4 个内置插件的名字都不在里面（`tools: []` 时没有 Skill 工具；`skills: []` 与不给，请求体逐字节一样大）。对照（三种来源都开、不 strict、开自动记忆）里夹具确实被读到：两份 CLAUDE.md、记忆索引、rule、output style、钩子输出都进了请求，8 个钩子与 MCP 服务器都被执行；再不限 tools 时 skill、agent、command 的说明也进了。对照里也没进请求的（所以对它们「没漏」证明得弱一些）：记忆条目正文、skill 正文、plugin 的说明、账号 `settings.json` 的 language（被工作目录的盖过）、组织名、`.mcp.json` 服务器的输出、git 提交说明与分支名（自定义 system 时没有 git 状态，只有「Is a git repository: true」一句）。

**会改工作目录与 HOME 的一处。** 账号目录的 `.claude.json` 里给这个工作目录记着旧式项目条目（`enabledMcpjsonServers` 等）时，CLI 启动时的迁移（二进制里的 `migrateEnableAllProjectMcpServersToSettings`）在产品选项下照样把它写进 `<工作目录>/.claude/settings.local.json`，并往 `$HOME/.config/git/ignore` 加一行 `**/.claude/settings.local.json`。没有这种条目（`projectEntry: false`）就什么都不写。

**(e) 凭据来源。** `system/init` 的 `apiKeySource` 一律 `'none'`。`initializationResult().account`：

| 设置 | account | 第一回合 |
|---|---|---|
| 登录夹具 | `email`、`organization`、`subscriptionType: 'Claude Max'`、`apiProvider: 'firstParty'`，**没有 `tokenSource`** | 带夹具值，答完 |
| 登录夹具，`.credentials.json` 里 `subscriptionType: null` | 同上，`subscriptionType: 'Claude API'` | 答完 |
| 环境 `CLAUDE_CODE_OAUTH_TOKEN` | `tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN'`、`apiProvider: 'firstParty'` | 答完 |
| 登录 + HOME 里 `oidc_federation` 的 active profile | 只有 `apiProvider: 'firstParty'` | CLI 启动时就去换 token（`POST /v1/oauth/token`，代理路去 api.anthropic.com，base-url 路去 `ANTHROPIC_BASE_URL`），失败后 `assistant.error: 'unknown'`、`is_error`，文字 `API Error: Token exchange failed with status 404`，没有 Messages 请求 |
| 环境 token + 同一个 profile | 同环境 token | 答完（环境 token 排在 profile 之上） |
| 登录 + `user_oauth` 的 active profile | 同登录 | 带夹具值（profile 排在登录之后） |
| 登录一开始就过期 + `user_oauth` profile | 同登录 | 刷新失败（404 / 解析不了）后照样带过期的登录 token，没有换到 profile |

两条路一样。`initializationResult()` 在推第一条 user 之前就回来，那时还没有 Messages 请求（oidc 那一种的换 token 请求已经发了）。会话中途：答完一回合后往 HOME 写 oidc profile（M1）、让登录过期（M2：账号目录改成过期、假上游对夹具 token 回 401 expired）、登录过期且一开始就有 `user_oauth` profile（M2p）——`accountInfo()`、`reinitialize()` 回的 account 与起会话时一字不差；M1、M2p 之后的每个 Messages 请求仍带夹具值，CLI 没有换来源。原因在 SDK：`accountInfo(){return(await this.initialization).account}`，回的是起会话时那一份。

**没跑的。** 刷新被服务端明确拒绝（`invalid_grant`）之后，新起的进程会不会改用 `user_oauth` profile（认证页 :256-260 说会）：假上游对 Messages 以外的路径一律回 404，造不出明确的拒绝。乙下刷新成功、CLI 把新 token 写回账号目录：同样没造。

## E2 的结论（2026-12-06）

同一个台子、SDK 与二进制。全部走代理路（产品接线）、编造的 `CLAUDE_CODE_OAUTH_TOKEN`；只有 `e2-shape` 另在 base-url 路跑一次比归属块。每次运行起二进制之前都做了隔离证明（各目录的 `preflight.json`；`preflight-{proxy,base-url}/` 是只做证明的两次），收尾没有残留进程。种入一律照 G17 乙（种子写进夹具账号目录的 `projects/forge-bridge-e2bench/<uuid>.jsonl`，设 `CLAUDE_CODE_PROJECT_DIR_NAME`，`resume`）。

**先说模型，因为请求的形状跟着模型家族变。** CLI 自己的目录（`initialize` 回答里的 `models`；沙箱里拉不到特性开关，是离线缺省）：`default`、`sonnet` → `claude-sonnet-5-5`，`fable` → `claude-fable-5-2`，`opus` → `claude-opus-5-5`，`haiku` → `claude-haiku-5-5`，另有 `claude-sonnet-4-6`。5.x 一族（这四个，还有认不出的 id）与 4.x 一族（`claude-sonnet-4-6`、`claude-opus-4-6`、`claude-haiku-4-5`）发出的请求不一样，所以每一项都在 `claude-sonnet-5-5` 与 `claude-sonnet-4-6` 上各跑一遍，挂起中推 user 另在 haiku-4-5、haiku-5-5、opus-5-5 上跑。

怎么跑（位置变量同上；`e2-shape` 先要本机夹具）：

```sh
node e2/run-capture.mjs --seams <接缝小样目录> --scratch <临时目录> --port 3260 --summary evidence/e2/dsh-capture-summary.json
node run.mjs cases/e2-models.mjs --way proxy --timeout 400
node run.mjs cases/e2-shape.mjs --way proxy --model claude-sonnet-5-5 --timeout 300        # 4.x：--model claude-sonnet-4-6；比归属块：--way base-url
node run.mjs cases/e2-permission.mjs --way proxy --model claude-sonnet-5-5
node run.mjs cases/e2-seeds.mjs --way proxy --model claude-sonnet-5-5 --timeout 500 --args '{"midPush":{"priorities":["next","none","now","later"],"runs":3}}'
node run.mjs cases/e2-cresume20.mjs --way proxy --model claude-sonnet-5-5 --timeout 600   # 组见文件头；--args '{"groups":["unset","zero"],"n":20}'
```

| 运行 | 结论 | 证据 |
|---|---|---|
| `run-capture`（DSH 在接缝小样沙箱里，假路由） | holds | `evidence/e2/dsh-capture-summary.json` |
| `e2-models` | holds（3/3） | `evidence/e2/models-proxy/` |
| `e2-shape`，sonnet-5-5、sonnet-4-6 代理路，sonnet-5-5 base-url 路 | holds（6/6 ×3） | `evidence/e2/shape-*/` |
| `e2-permission`，两个家族 | holds | `evidence/e2/permission-proxy-*/` |
| `e2-seeds`，两个家族（mid-push 四种 priority 各 3 次） | holds（15/15 ×2） | `evidence/e2/seeds-proxy-*/` |
| `e2-seeds` 只跑 mid-push（`next` ×3），haiku-4-5、haiku-5-5、opus-5-5 | holds | `evidence/e2/midpush-proxy-*/` |
| `e2-cresume20`，两个家族 | holds（7/7 ×2） | `evidence/e2/cresume20-proxy-*/` |

**工具表。** DSH 的工具每次都以 `mcp__dsh__<名>` 在请求里，一个都没被 `defer_loading`（standard 预设 31 个；工具不带 `_meta` 的对照也一样）；CLI 给每个工具加 `eager_input_streaming: true`。4.x 一族：工具表只有 `mcp__dsh__*`。**5.x 一族与认不出的 id：另有一个 `DeferredToolPlaceholder`**（说明「Reserved placeholder that keeps deferred tool loading active; never call this tool.」，空 schema，`defer_loading: true`，206 字节）。子进程设 `ENABLE_TOOL_SEARCH=false`（变量页 :499）后，目录里每个 5.x id 上它都不见了，工具表只剩 `mcp__dsh__*`、没有 `defer_loading`；这样设时 C-resume 仍 20/20。

**字节**（standard 预设，DSH 自己的第一次主请求：system 5,937 B、31 个工具 30,822 B、四条 user 3,859 B，直连时模型输入合计 40,618 B）：

| | 请求 JSON | 桥多出的模型输入 | 其中：身份块 / 归属块 / 工具表差 / CLI 加的文字 |
|---|---|---|---|
| sonnet-5-5，代理路 | 44,347 B | 2,512 B（+6.2%） | 62 / 191 / 1,208 / 1,051 |
| sonnet-4-6，代理路 | 44,352 B | 2,707 B（+6.7%） | 62 / 191 / 1,209 / 1,247 |
| sonnet-5-5，base-url 路 | 44,189 B | 2,397 B | 62 / 73 / 1,208 / 1,054 |
| ptc 预设（system 55,895 B），sonnet-5-5 代理路 | 69,177 B | 1,342 B（+2.1%） | 62 / 191 / 38 / 1,051 |

工具表差 = 每个工具名前缀 `mcp__dsh__`（8 B）加 `eager_input_streaming`（27 B）；占位工具是 `defer_loading` 的，不计。身份块是 system 第二块「You are a Claude agent, built on Anthropic's Claude Agent SDK.」。请求参数（`max_tokens`、`thinking`、`metadata` 等）约 350 B，不算模型输入。

**CLI 加的上下文放在哪（模型都看得到，DSH 不记）。**
- 4.x：第一条 user 前面四个 `<system-reminder>`（环境 927 B、模型名 167 B、`total_tokens` 86 B、日期 65 B）。回合里每个交回来的工具结果，CLI 在结果文字后加 `\n`，再在**工具结果里面**加一块 `<system-reminder><total_tokens>…</total_tokens></system-reminder>`。C-resume 时环境、模型名、日期三块放在**最后一个种入的工具结果里面**。
- 5.x：第一条 user 之后一条空的 `role:'system'` 消息（只带 `output_config`），请求最后一条 `role:'system'` 消息装环境、模型名、日期（约 1,050 B，`cache_control` 1h）；没有 `total_tokens`；工具结果原样。
- 两族的环境块都带 CLI 自己的两句话（下载的文件放新目录、`curl` 用 `--form-string`）。

**续跑话与 NRR：都在模型输入里。** C-resume：「Continue from where you left off.」是工具结果那条 user 里、排在工具结果后面的一个文字块。种子以结果结尾、再推一条 user：工具结果那条 user 与推的 user 之间多一条助手消息「No response requested.」。躲 NRR 的种法（T 的文字与工具结果种在同一行，C-resume）：T 到了（CLI 在末尾补 `\n`），续跑话照加——拿 NRR 换成续跑话，CLI 加的话躲不开。

**三个结果乱序结尾的 C-resume（P-C1(a)）。** 一条助手行三个调用（alpha、beta、gamma），结果按 gamma、alpha、beta 各种一行：请求里三个结果合成一条 user，次序照种子（gamma、alpha、beta），id 与内容一一对上，后面跟续跑话。模型用不用得对要真模型。

**`max_tokens` 时挂着的调用（P-C1(g)）。** 回答里一个完整的 `tool_use`、`stop_reason: max_tokens`：调用照常派发；挂 30 s 期间没有任何 Messages 请求（只有 5 次被拒的 `/api/event_logging/v2/batch`）；交结果后下一个主请求以这个结果结尾，不加「Output token limit hit」。第二个调用只发了一半就 `max_tokens`：半截的不派发，下一个请求里也没有它。只有文字就 `max_tokens`：CLI 加一条 `<system-reminder>Output token limit hit. Resume directly …` 再采样（没人接的产出，MB 已定 `dead`），`max_tokens` 不变。

**`permissionMode`（N4）。** 不写：沙箱里 `system/init` 报 `default`，与显式 `'default'` 一样——`canUseTool` 只问一次 `mcp__dsh__lookup`，2 个主请求，没有别的 Messages 请求。`'dontAsk'`+`allowedTools: ['mcp__dsh']`：`canUseTool` 不问，也没有额外请求。`auto`（对照）：每次调用多 1–2 个 `auxiliary` 分类器请求；假上游不像分类器那样答，调用就被拒（「… is temporarily unavailable, so auto mode cannot determine the safety of mcp__dsh__lookup …」）。

**C-resume 的首个请求带不带 DSH 工具（N6）。**

| 组 | sonnet-5-5 | sonnet-4-6 |
|---|---|---|
| 不设 `MCP_CONNECTION_NONBLOCKING` | 20/20 带，续跑采样里调用都到、都答完 | 20/20 |
| `MCP_CONNECTION_NONBLOCKING=0` | 20/20 | 20/20 |
| 不设，加 `ENABLE_TOOL_SEARCH=false` | 20/20（没有占位工具） | 20/20 |
| 8 个并发 × 3 轮 | 24/24（首个请求 0.46–1.11 s） | 24/24（0.30–1.09 s） |
| 对照：宿主设 `CLAUDE_AGENT_SDK_DISABLE_MCP_MANIFESTS=1` | 0/20 | 0/20 |
| 对照：同上加 `NONBLOCKING=0` | 0/20 | 0/20 |
| 对照的对照：同上、全新会话（推 prompt，不 resume） | 5/5 | 5/5 |

（「同上加 `NONBLOCKING=0`」的 4.6 一格早先写成 1/20；提交的证据 `cresume20-proxy-sonnet-4-6/e2-cresume20.json` 的 `groups.nomanifest-zero` 是 0 带、20 不带，两族一样，照证据改。仓库里没有 1/20 那一次的证据。）

起作用的是 SDK 在 `initialize` 里预送的清单：旁听 CLI 的 stdin，`initialize` 帧里有 `sdkMcpServerManifests.dsh`（`initializeResult`，协议 `2025-11-25`；`toolsListResult`，工具的 `_meta` 原样带着），回答是 `sdk_mcp_manifests_parked: {dsh: 'parked'}`；宿主设了那个变量，帧里就没有这一项、回答里也没有 `parked`，`system/init` 的 `tools` 里也没有 DSH 的工具。不预送时 `NONBLOCKING=0` 不让 C-resume 等进程内服务器。`initialize` 的回答比首个请求早 32–76 ms（并发时 49–338 ms），`system/init` 也在首个请求之前。首个请求在 `query()` 之后 0.22–0.38 s。CLI 那一侧还有一个开关：二进制里 `vXr(){return zt("tengu_sdk_mcp_manifests",!0)}`，是服务端特性开关、缺省开；沙箱里拉不到开关，用的是缺省，真账号上取什么值没看过。

**挂起中推 user（MB §2.3 的 continue 投递）。** MCP 调用挂着时推一条 user、再交结果：

| priority | 5.x（sonnet、haiku、opus 各 3 次） | 4.x（sonnet-4-6、haiku-4-5 各 3 次） |
|---|---|---|
| `'next'`、不给 | 进了交结果之后的那个请求，是工具结果那条 user 里的一个文字块 | 进了同一个请求，在**工具结果里面**，包在 `<system-reminder>` 里 |
| `'now'` | 进了，原样；但挂着的调用被中断：工具结果是 `is_error`「The tool call was interrupted before a result was received…」，`terminal_reason: 'aborted_tools'` | 同左 |
| `'later'` | 等回合结束另起一回合 | 同左 |

`'next'` 与不给时 CLI 把文字包成「The user sent a new message while you were working:\n<原文>\n\nThis is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.」，`result.user_message_uuids` 有 2 个。回合一开头一次推四条（`e2-shape` 的 4push）：第一条起回合，后三条排队，也是这样包着进第二个请求（4.x 在工具结果里面；5.x 上以 `<system-reminder>` 开头的两条进了一条 `role:'system'` 消息，另一条是文字块）；四条合成一条推（1push）就原样进第一个请求。

**归属块。** 代理路：`cc_version=2.1.332.9a2; cc_entrypoint=sdk-ts; cch=…; cc_prompt_id=<uuid>; cc_turn_origin=sdk; cc_prompt_index=0; cc_turn_index=1;`（191 B）；base-url 路只有前两项（73 B）。网关协议页说直连时 api.anthropic.com 把它剥掉。

**各模型的请求参数**（不给 effort 时；给了就原样进 `output_config.effort`，5.x 收 `xhigh`）：5.x 一族 `max_tokens` 128000、adaptive thinking、effort `medium`、14 个 beta（多 `per-turn-control`、`mid-conversation-tool-changes`、`mid-conversation-system-clear-at`）；`claude-sonnet-4-6` 32000、adaptive、`high`；`claude-opus-4-6` 64000、`high`；`claude-haiku-4-5` 32000、`thinking: {type:'enabled', budget_tokens: 31999}`、没有 effort；认不出的 id 32000、`high`、带占位工具。

**没跑的。** 真模型怎样对待续跑话、NRR、包过的插话与种入的结果；真账号上 `tengu_sdk_mcp_manifests` 与工具搜索相关开关的取值；真分词下的 token 数（`count_tokens` 被假上游拒，上面只有字节）；base-url 路上的 C-resume 20 次（产品接线是代理路）。

## E4 的结论（2026-12-06）

同一个台子、SDK 与二进制，全部走代理路（产品接线）。每种信号起一个新的 query（新进程；token 账号是新的空配置目录，登录账号是新写的夹具账号目录），推一条 user，读到 `result`。每次运行起二进制之前都做了隔离证明（各目录的 `preflight.json`；`evidence/e4/preflight-proxy/` 是只做证明的那一次），收尾没有残留进程（`summary.json` 的 `leftoverProcesses` 全空，每种信号 `close()` 后至多约 0.6 s 进程就不在了）。假上游的额度头、错误正文、拒答说明都是照二进制里读这些字段的代码（`Ye`、`Ti`、`Fpl`、`irs`、`wi` 等）造的、编的，不是真服务端的原文；真原文第一次自然撞到时再比（03 V5 的另一半）。

怎么跑（位置变量同上）：

```sh
node run.mjs cases/e4-failures.mjs --way proxy --model claude-sonnet-5-5 --args '{"group":"quota"}'                 # 组见 case 文件头
node run.mjs cases/e4-failures.mjs --way proxy --model claude-sonnet-5-5 --args '{"group":"auth","acct":"login"}'   # 登录账号
node run.mjs cases/e4-failures.mjs --way proxy --model claude-sonnet-5-5 --args '{"only":["q-five-hour"]}' --save evidence/e4/x
node e4/make-fixtures.mjs        # 把 evidence/e4/*/fixture-*.json 搬进 ../../tests/fixtures/claude/，加 expect，写 index.json，再搜路径与令牌
```

transient-a、-b、-c 各要 6–8 分钟（CLI 自己重试 10 次，退避到约 35 s），`--timeout 1300`；别的组一两分钟以内。

| 运行 | 结论 | 证据 |
|---|---|---|
| sonnet-5-5，token 账号：quota、ok、auth、refusal、content、content2、autocontinue、transient-a/b/c/d | holds（每种信号都交出了结局，收尾无残留） | `evidence/e4/<组>-token-sonnet-5-5/` |
| sonnet-5-5，登录账号：quota、ok、auth、autocontinue | holds | `evidence/e4/<组>-login-sonnet-5-5/` |
| sonnet-4-6，token 账号：quota、ok、auth、refusal、content、content2、transient-c | holds | `evidence/e4/<组>-token-sonnet-4-6/` |

夹具：仓库的 `tests/fixtures/claude/<信号>.<账号>.<模型>.json`（B6 从本目录的 `fixtures/failures/` 搬过去），每份有 `expect`（这种信号照 E4 看到的、跑完时方案 3.4 的写法该落到哪一行、码、范围、凭什么认；**之后方案改了的以方案 3.4 为准**：`q-seat-tier.*` 与 `a-400-credit-low.*` 这 6 份的 `expect.row` 写的是「首块前整号额度用尽」、`scope: 'unknown'`，方案 G7 其后定为「首块前分模型额度用尽」——只冷却这次请求的模型，有 `resetsAt` 冷却到它、没有就 5 分钟，当前号不动；B6 搬夹具时已照 3.4 改，E4 当时的写法留在每份的 `expectAtE4`，`index.json` 同步）、`planRow`（跑之前照方案写的预期）、`observed`（摘要）、`upstreamAnswers`（假上游逐个请求答了什么：状态、头、正文或 SSE 事件，CLI 发的模型、`max_tokens`、是否流式）、`requests`（假上游看到的全部请求，含 Anthropic 自家接口）、`mcpCalls`、`messages`（CLI 交出的全部 SDK 消息原样，带相对 `query()` 的毫秒）。`tests/fixtures/claude/index.json` 是一览。

**额度（G6、G7）。** 带额度头的 429 一律**立刻交出、不重试**（`api_retry` 0 次，`query()` 之后约 0.25 s 有 `result`），三样一起来、相隔 1–2 ms：`rate_limit_event`（`status: 'rejected'`、`rateLimitType` = `representative-claim`、`resetsAt`、`unifiedWindows`）→ `assistant`（`error: 'rate_limit'`，模型 `<synthetic>`，正文是 CLI 自己按头造的「You've hit your 5-hour limit · resets …」一类）→ `result`（`subtype: 'success'`、`is_error: true`、`terminal_reason: 'api_error'`、`api_error_status: 429`）。另外 `assistant` 与 `result` 都带**类型外**字段 `api_error: 'usage_limit_reached'`、`api_error_type: 'rate_limit_error'`，`assistant` 还带 `api_error_params.rate_limit_info`（`status`、`resetsAt`、`rateLimitType`、`overageStatus`、`overageDisabledReason`、`isUsingOverage`）。各 claim 的正文：`five_hour`「5-hour limit」、`seven_day`「weekly limit」、`seven_day_opus`「Opus limit」、`seven_day_sonnet`「Sonnet limit」、`seven_day_overage_included`「**Fable limit** … Switch to another model … to continue」、`overage`「You're out of usage credits」；没有 claim、`overage-disabled-reason` 是 `seat_tier_level_disabled` 时「Your seat type doesn't include usage credits」（也带 `usage_limit_reached`，但没有 `rateLimitType`）。登录账号与 token 账号一样，只是正文的提示语有差别。只给 `status`、`reset`、`representative-claim` 三个头也一样认得出。
- **G6 第三条（「紧挨着的 `rate_limit_event` 是 `rejected`」）照写会误判，两处看到：** (1) 无额度头的 429，CLI 重试完交错误之前也发一条 `rate_limit_event {status:'rejected'}`（没有 `rateLimitType`）；(2) 请求成功、只是在用超额（`ok-overage-in-use`）：`rate_limit_event` 是 `status:'rejected'`、`isUsingOverage: true`，后面没有任何错误。能把额度与限流分开的是 `api_error: 'usage_limit_reached'`（只在额度上有）与正文前缀（`USAGE_LIMIT_ERROR_PREFIXES`）。
- **组织策略**：`overage-disabled-reason: org_service_level_disabled` 时 `assistant.error` 仍是 `'rate_limit'`，正文「This service is disabled for your org」，**没有** `api_error`。只看 `assistant.error` 会把它当限流。
- **G7**：`seven_day_overage_included` 在 CLI 里叫「Fable limit」，正文还让人换模型（二进制里 `drs()` 只在 5h、7d 都没被拒时加这句），是 Fable 的分模型窗口，不是整号。`rateLimitType` 缺失（seat tier 那种）时 G7 照写会当分模型。
- 只有 `unified-status: rejected`、没有 claim 也没有 `overage-status`：CLI 不当额度，当限流重试（一次之后假上游答成功，回合照常）。
- 工具回合之后的下一个主请求撞额度（`q-five-hour-after-tool`）：工具调用与结果先照常交出，额度三样出现在第二个请求上（对桥是下一步的首块前）。

**额度拒绝时 CLI 立刻交出还是等着（`autoContinueAtUsageLimit`）。** reset 在 20 s 后，`false`、不设、`true` 三种、token 与登录两种账号，错误都在 0.25–0.6 s 内交出，没有第二个请求。二进制里等待的那段（`_r` 类的 `#m()`）要求交互式会话（`kl()` 即 `launchOptions.isInteractive()`）或 `desktopWorkflowLimitWait`【推断：SDK 会话两样都不满足，所以从不等】。E4 行「设了 false 仍等着不交出」没有发生；3.3 照写 `false` 无害。

**登录类。** 401（过期、`Invalid bearer token`、`access token has been revoked`）与 403「OAuth token has been revoked」：CLI 先重试 2 次（`api_retry` 401/403，约 2 s），再交 `assistant.error: 'authentication_failed'`；登录账号每次 401 都先去刷新一次（代理路上 `POST platform.claude.com/v1/oauth/token`，假上游 404），账号目录的凭据不变。403「OAuth authentication is currently not allowed for this organization」→ `oauth_org_not_allowed`（不重试；登录账号的正文是「Claude Code can't use your Claude subscription, usually because a payment is past due …」）。403 带 `details.error_code: verification_required` → `verification_required`（`api_error_code` 同名）。**刷新被明确拒绝**（登录账号已过期，刷新拿到 `400 invalid_grant`，用新加的 `other()` 造的）：CLI 只试一次，一个 Messages 请求都不发，交 `authentication_failed`「Failed to authenticate: OAuth session expired and could not be refreshed」，并**自己改写了账号目录里的 `.credentials.json`**（访问与刷新 token 都不再是夹具值，`expiresAt` 约为 0；只比了形状，见夹具的 `loginCredentials`）。400「This organization has been disabled.」→ `'unknown'`。400「credit balance is too low」→ `'billing_error'`「Credit balance is too low」，没有 `rate_limit_info`，也没有 `resetsAt`。

**暂时的失败。** 无额度头的 429（`retry-after: 1`）、529、500：CLI 自己重试 10 次，退避约 0.5–1.2、1–1.2、2–2.4、4–5、8–9.4、17–20 s，之后每次 32–39 s，合计约 3 分钟。之后：429 →`'rate_limit'`「API Error: Server is temporarily limiting requests (not your usage limit) · …」（没有 `api_error`），529 → `'server_error'`（`api_retry` 里是 `'overloaded'`），500 → `'server_error'`。`retry-after: 90` 的 429 一次都不重试，立刻交。只失败一次的都被 CLI 自己救回来，桥只看得到一条 `api_retry`。
- **断流与流中途的 `error` 事件**：流里没有 `message_delta` 就断了时，CLI **自己补发** `content_block_stop` 与 `message_stop` 的 `stream_event`，再 `api_retry`（`error_status: null`）重发；第二次再断，或者流中途来了 `error` 事件（这时不发 `api_retry`），CLI 改发一次 **`stream: false`** 的请求，`max_tokens` 封顶 64000（5.5：128000 → 64000；4.6 仍是 32000）。非流式请求重试的长等待（超过 30 s 的）里，等到第 30 s 时 CLI 交一个 `stream_event` `ping`；流式重试的等待里（t-500、t-429-plain）没有。非流式也断：`'server_error'`「Connection to the API was lost (ECONNRESET)」；非流式回 529：再重试 9 次后 `'server_error'` 529。**非流式那次成功时，回答以一条完整的 `assistant` 到达，前面没有它的 `stream_event`**——桥若已把半截流的文字交给 DSH，就是出块后失败；若照 `stream_event` 出块，这次的正文只在 `assistant` 里。
- 第一轮台子的假上游对非流式请求也回 SSE，CLI 报「the non-streaming request was answered with a stream」：那是台子的假象，已改（case 里非流式请求回 JSON），证据是改后重跑的。

**拒答（G21）。** `stop_reason: 'refusal'` 之后，CLI **不管 3.3 的两个开关，先用同一个模型再采样一次**：交 `system/informational`「Sonnet 5.5's safeguards stopped the response above · continuing once with that noted」、一条 `isSynthetic` 的 user（「Your response above was stopped by a safety classifier — this is not a tool or API error …」），再发第二个请求。这一次成功，回合照常结束（`result` success、`completed`），除了这两条消息与第一段流里 `message_delta` 的 `stop_reason: 'refusal'`，看不出拒答过。再被拒才看开关：
- 产品设置（两个都关）、只关 `switchModelsOnFlag`、只设 `CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1`：都是 `system/model_refusal_no_fallback`（带 `api_refusal_category`、`api_refusal_explanation`）+ `assistant.error: 'invalid_request'`（正文「… safeguards flagged this session …」）+ `result.stop_reason: 'refusal'`、`terminal_reason: 'api_error'`，共 2 个请求。
- 两个都不设、sonnet-5-5：`system/model_refusal_fallback`（`fallback_model: 'claude-sonnet-5'`），第三个请求换成 `claude-sonnet-5`、`max_tokens` 64000，答完，`result` 是那个模型的回答。3.3 的开关管得住换模型，**两个设一个就够**。sonnet-4-6 上不设也不换（沙箱里没有它的后备模型）；不带 `stop_details`（没有类别）时 5.5 也不换。
- 拒答之前已有一个完整的 `tool_use`：CLI 照样把调用交给进程内 MCP（`mcpCalls` 有一条）、结果进历史，然后同模型重试。
- 对照：二进制里还有 `CLAUDE_CODE_DISABLE_REFUSAL_RETRY`（函数 `Hmi`，本地文档副本里没有）。设了它，第一次拒答就交 `model_refusal_no_fallback`（或开关不设时直接换模型），只有 1 个请求。只作对照，不作建议。

**`max_tokens`。** 只有文字就 `max_tokens`：CLI 自己续写 3 次（每次加「Output token limit hit …」），第 4 次仍 `max_tokens` 才交 `assistant.error: 'max_output_tokens'`「API Error: Claude's response exceeded the 128000 output token maximum …」（4.6 是 32000）；续写一次就成功的，回合照常结束。

**上下文超长（G27）。** 400「prompt is too long: … > 200000 maximum」：只发 1 个请求，**不降 `max_tokens`、不压缩**（`autoCompactEnabled` 不设也一样），立刻交 `assistant.error: 'invalid_request'`「Prompt is too long」、`result.terminal_reason: 'prompt_too_long'`、`api_error_status: 400`。400「input length and `max_tokens` exceed context limit: a + b > c」：CLI 自己把 `max_tokens` 降成 c − a − 1000 再发（5.5：128000 → 63000；4.6：32000 → 15000），成功，桥看不出。CLI 自己估的 token 数超过窗口（约 5 MB 的 prompt）：**一个请求都不发**，`terminal_reason: 'blocking_limit'`、`'invalid_request'`「Prompt is too long」——G6 提到的 `blocking_limit` 是这个，与额度无关。

**交给方案的（照 E4 行「不成立时」：信号与 G6、G7 写的不一样就照看到的改）。**
- G6：额度用尽 = `assistant.error 'rate_limit'` 且（`api_error === 'usage_limit_reached'` 或正文以 `USAGE_LIMIT_ERROR_PREFIXES` 开头）；在所有额度夹具里两者同时成立，在限流、组织策略、在用超额的夹具里两者都不成立。第三条「紧挨着的 `rejected` 事件」删掉（上面两处误判）。`billing_error` 这一条留着与否由方案定：它是 400、没有窗口也没有 `resetsAt`。`terminal_reason 'blocking_limit'` 是上下文超长，不是额度。
- G7：窗口取同一条错误的 `api_error_params.rate_limit_info.rateLimitType`（与前一条 `rate_limit_event` 相同）；`seven_day_overage_included` 改归分模型（Fable）；没有 `rateLimitType` 的（seat tier）怎样冷却由方案定。
- G21：3.3 的两个开关成立（关掉就不换模型，设一个就够；不设时 5.5 会换到 `claude-sonnet-5`）。但拒答后的「同模型再采样一次」两个开关都管不住，只能靠 MB §5.1 那句：第一个 `message_delta.stop_reason === 'refusal'` 就判 `dead`、不转发之后的东西；这一次多出来的采样照样花额度（文档里没有的 `CLAUDE_CODE_DISABLE_REFUSAL_RETRY` 能关，用不用由方案定）。
- G27：`prompt is too long` CLI 不自己救，立刻以 `prompt_too_long` 交出（K 类）；`input length and max_tokens exceed` CLI 自己降 `max_tokens` 救回来；`blocking_limit` 不发请求就交出（也是 K 类）。
- `autoContinueAtUsageLimit`：SDK 会话里不等，3.3 写 `false` 照留、无害；G6 不必加「停滞计时到点时按额度交」那条。

**台子的改动。** `lib/upstream.mjs` 加了 `other(fn)`（非 Messages 路径的处理口子，缺省不设、行为不变）；case 自己对非流式请求回 JSON、自己写拒答与流中途 `error` 的 SSE。

**没跑的。** 真服务端的额度头、错误正文、拒答的真实样子（03 V5 另一半，等第一次自然撞到）；`account_on_hold`（只从 wif 换 token 的错误来，Messages 上造不出）；刷新被 `invalid_grant` 拒了之后新进程会不会改用 `user_oauth` profile（E1 交来的另一半，归 G22，`other()` 口子已经有了）；刷新成功后写回账号目录；opus、haiku 上的拒答后备；base-url 路。

## E3 的结论（2026-12-06）

同一个台子、SDK 与二进制，全部走代理路（产品接线，CLI 以为在直连 api.anthropic.com，即 `firstParty`）、编造的 `CLAUDE_CODE_OAUTH_TOKEN`。每次运行起二进制之前都做了隔离证明（各目录的 `preflight.json`；`evidence/e3/preflight-proxy/` 是只做证明的那一次：只有 `lo`、连不上 1.1.1.1:443、解析不了 api.anthropic.com、`~/.claude` 等是空 tmpfs），收尾没有残留进程。三种设置各一个沙箱并行跑，每组上限 50 分钟（实际 35 分 27 秒）；看门狗与重试另用四个沙箱。

怎么跑（位置变量同上）：

```sh
node run.mjs cases/e3-hold.mjs --way proxy --model claude-sonnet-5-5 --port 3252 --timeout 3000 --args '{"setting":"unset"}'          # 另两组 "zero"、"zero-disable"，端口各用一个
node run.mjs cases/e3-watchdog.mjs --way proxy --model claude-sonnet-5-5 --timeout 1800 --args '{"scenarios":["pre6","start6","block6","ping6","prePersist","blockPersist"]}'
node run.mjs cases/e3-watchdog.mjs --way proxy --model claude-sonnet-5-5 --timeout 900 --args '{"scenarios":["r429x3","r429all","o529x3","o529all","x500all"],"maxWaitMs":780000}'
node run.mjs cases/e3-watchdog.mjs --way proxy --model claude-sonnet-5-5 --timeout 1800 --args '{"scenarios":["pingPersist","block6nf"]}'
node run.mjs cases/e3-watchdog.mjs --way proxy --model claude-sonnet-5-5 --timeout 1200 --args '{"scenarios":["pre6slow"],"maxWaitMs":1080000}'
node run.mjs cases/e3-traffic.mjs --way proxy --model claude-sonnet-5-5 --timeout 900 --args '{"reps":2,"holdMs":90000}'
```

| 运行 | 结论 | 证据 |
|---|---|---|
| `e3-hold`，不设 | 跑完（7/7）；只有 `CLAUDE_AUTO_BACKGROUND_TASKS=1` 那一个转了后台 | `evidence/e3/hold-unset/` |
| `e3-hold`，`=0` | holds（16/16） | `evidence/e3/hold-zero/` |
| `e3-hold`，`=0` 加 `disableAutoBackground` | holds（16/16） | `evidence/e3/hold-zero-disable/` |
| `e3-watchdog`，停滞六种 | 跑完（6/6） | `evidence/e3/watchdog-stall/` |
| `e3-watchdog`，429、529、500 | 跑完（5/5） | `evidence/e3/watchdog-retry/` |
| `e3-watchdog`，`pingPersist`、`block6nf` | 跑完（2/2） | `evidence/e3/watchdog-ping/` |
| `e3-watchdog`，`pre6slow` | 跑完；桥的 5 分钟计时会误判 | `evidence/e3/watchdog-slow/` |
| `e3-traffic` | holds（4/4） | `evidence/e3/traffic-proxy/` |

**自动转后台（N5、P-C2）。** 每个服务器 `timeout` 40 分钟（3.3：挂起回收时限 + 10 分钟）。

| query | 不设 | `=0` | `=0` 加 `disableAutoBackground` |
|---|---|---|---|
| 挂 35 分钟，sonnet-5-5 与 sonnet-4-6 | 挂满 2100 s，CLI 没取消调用；挂起中这个 query 的 Messages 请求 0 个；交结果后下一个主请求以「held」结果结尾，同一回合 `completed`（`num_turns` 2） | 同左 | 同左 |
| 挂 150 秒，两族 | 同上 | 同上 | 同上 |
| 挂 150 秒、第 30 秒推 `priority:'next'` 的 user，两族 | 没转后台；推的 user 进的是交结果之后那个主请求（5.x 是文字块，4.x 在工具结果里面，同 E2） | 同左 | 同左 |
| 挂 150 秒，宿主加 `CLAUDE_AUTO_BACKGROUND_TASKS=1` | **第 120.0 秒转了后台**：工具结果是「MCP tool "dsh/hold_f55" is still running after 120s. It was moved to the background as task … To stop it, use TaskStop …」，CLI 当场再采样一次（挂起中多一个主请求），`result` 是 `completed`（不是 `background_requested`）；第 150 秒调用结束，CLI 发 `task_notification`，**另起一个回合**再采样一次 | 没转后台，同第一行 | 没转后台，同第一行 |

`terminal_reason: 'background_requested'` 一次都没出现。挂起中 SDK 每 30 秒交一条 `tool_progress`（`heartbeat: true`，35 分钟 69 条）。35 分钟的窗口里假上游收到的别的请求只有遥测（`/api/event_logging/v2/batch`，约 80–100 次）与别的 query 起来时的 settings、policy_limits、eval、bootstrap，都被拒。读二进制（【推断】，与上表一致）：`getMcpAutoBackgroundMs`（`BIN` 里的 `Te`）先看服务器的 `disableAutoBackground`，再看「非交互且没设 `CLAUDE_AUTO_BACKGROUND_TASKS` 就回 0」，再看变量（`Math.min(Math.max(0,v), Lu)`），最后才是服务端开关 `tengu_mcp_auto_background`（缺省开，120000）；`Lu = 2147483647`，只是这个毫秒数的上限，不限挂起。另有一条「为了让挂起中到达的消息送得到而转后台」的路（`isMcpCallMovableWithoutTimer`），`=0` 时关着；不设时它也没被推的 user 触发。

**看门狗与停滞（N7）。** 时刻都从推 user 起算；「最长静默」是相邻两条 SDK 消息（含 `stream_event`）的最长间隔；桥的计时照 MB §5.1 把任何 SDK 消息（含 `api_retry` 与 ping）都当事件。

| 情景 | CLI 做了什么 | 结局 | 最长静默 | 桥的 5 分钟计时 |
|---|---|---|---|---|
| `pre6` 6 分钟不回响应头 | 第 181 s 放弃这次（首字节窗口），`api_retry` 带 `no_response: {waited_ms: 181000, retry_wait_ms: 599000}`、`max_retries: 1`，重发 | 182.2 s 答完 | 181 s | 不开火 |
| `start6` `message_start` 后停 6 分钟 | 第 180 s 字节看门狗掐断（debug：「no bytes for 180000ms」），**改发 `stream: false`**，不发 `api_retry`；先补发 `content_block_stop`、`message_stop` 的 `stream_event`，非流式的回答以一条完整的 `assistant` 到达、前面没有它的 `stream_event` | 180.4 s | 180 s | 不开火 |
| `block6` 第一段文字后停 6 分钟 | 同上；第一次已流出的半截文字（「partial …」）留在 `stream_event` 里，`result` 只有非流式那次的文字 | 180.6 s | 180 s | 不开火 |
| `ping6` 同上但每 15 s 一个 ping | 不掐断；SDK 把 ping 交成 `stream_event`（每 10–20 s 一条） | 360.3 s 流照常发完 | 20 s | 不开火（不算 ping 就会在 300 s 误判） |
| `prePersist` 每次都不回响应头 | 181 s 重发后，第二次静静等 599 s | 781 s 失败：「API Error: No response from API (waited 3m, then 10m on the retry) …」 | 599.6 s | 481.5 s 开火（CLI 自己 781 s 才失败） |
| `pre6slow` 重发那次 400 s 后才回响应头 | 同上，等到了 | **581.8 s 答完** | 400.6 s | **481.2 s 开火：误判** |
| `blockPersist` 每次都在第一段文字后停 | 180 s 改发非流式；每个非流式请求 300 s 超时（debug「attempt n/10 … Request timed out」），`api_retry` 约每 300 s 一条；等非流式回答时 **CLI 自己每 30 s 交一个 `stream_event` ping** | 1562 s 时还在第 5 次非流式上（台子到点关掉） | 180 s（不算 ping 是 300.0 s） | 不开火 |
| `pingPersist` 同上、每 15 s 一个 ping | 第 760 s 事件级看门狗掐断（「no chunks received for 300s」），之后同 `blockPersist` | 1562 s 时还在重试 | 30 s | 不开火 |
| `block6nf` 同 `block6`，设 `CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=1` | 180 s 掐断后不回退、也不重发 | 180.2 s 失败：「API Error: Stream idle timeout - no chunks received」 | 180 s | 不开火 |

看门狗的数都和二进制里的缺省对得上：字节级 `firstParty` 180000（`tengu_byte_stream_idle_timeout_ms` 的缺省，首字节窗口同值）、事件级至少 300000（`FPs`）、`API_TIMEOUT_MS` 缺省 600000。真账号上这几个值可能被服务端开关与远程配置改掉（`Dp("api_timeout_ms")`、`Dp("stream_idle_timeout_ms")`）【推断】。

**CLI 自己的重试（G9）。**

| 情景 | 主请求 | `api_retry` 的等待 | 结局 |
|---|---|---|---|
| 429（无额度头，`retry-after: 5`）×3 | 4 | 5.1、6.2、5.2 s | 17.2 s 答完 |
| 429 一直 | 11 | 前 4 次 5.2–5.7 s，之后 8.7、18.9、39.6、32.7、36.3、33.8 s（`retry-after` 只是下限） | 192.4 s：`is_error`、`terminal_reason: 'api_error'`、`api_error_status: 429`，「API Error: Server is temporarily limiting requests (not your usage limit) · …」 |
| 529 ×3 | 4 | 0.55、1.1、2.4 s | 4.7 s 答完 |
| 529 一直 | 11 | 0.6、1.2、2.5、4.4、9.5、17.9、37.1、33.0、34.1、33.6 s | 174.3 s 失败（529）；`max_retries` 一直是 10，没有提前停在第 3 次 |
| 500 一直 | 11 | 同 529 的样子 | 180.2 s 失败（500） |

这五种的最长静默 40 s，桥的计时都不开火。一次采样在同一个号上至多 11 个请求（HTTP 错误约 3 分钟；不回响应头 2 个请求、约 13 分钟；流中途停滞 1 个流式加至多 10 个非流式，看到 26 分钟仍在重试，照 300 s × 10 加退避推下去约 55–65 分钟【推断】）。

**`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`（N8）。** 每次一个 query：调一次工具、挂 90 s、答完、关掉。

| 请求（全部经代理、都在 api.anthropic.com） | 不设（×2） | 设（×2） |
|---|---|---|
| `CONNECT` | 11、11 | 4、4 |
| `GET /api/claude_code/settings`、`GET /api/claude_code/policy_limits` | 各 1 | 各 1 |
| `GET /api/claude_cli/bootstrap` | 1 | 0 |
| `POST /api/eval/sdk-…`（特性开关） | 1 | 0 |
| `POST /api/event_logging/v2/batch`（遥测，挂起的 90 s 里） | 8 | 0 |
| Messages | 2 | 2 |

别的主机两种下都没有。行为一样：首个 Messages 228–268 ms 对 233–236 ms，`close()` 到退出 24–26 ms 对 12–22 ms，同一回合 `completed`。设了就不拉特性开关，CLI 用内置缺省（就是台子上 E2、E3 量到的那些值，例如 `tengu_sdk_mcp_manifests` 开、字节看门狗 180 s）【推断】。

**没跑的。** 真账号上的特性开关与远程配置（`tengu_mcp_auto_background`、`tengu_byte_stream_idle_timeout_ms`、`api_timeout_ms` 等）的取值；base-url 路（产品是直连，网关路的字节看门狗缺省是 5 分钟，不是 3 分钟，读二进制【推断】）；opus、haiku；流中途停滞时 CLI 非流式重试的全程（台子在 26 分钟处关掉）；`CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK=1` 下的其余情景（只跑了 `block6nf`）。

## 已经知道的坑

- 跳出 `for await (const m of q)` 会调 `return()`，SDK 当场关掉 CLI：多回合一定用 `b.drain`（显式迭代器）。
- CLI 的收件套接字在 `/tmp/cc-socks-<uid>/`，不跟 `TMPDIR` 走：沙箱必须盖 `/tmp`。
- 不给 `effort` 时请求里是 `output_config.effort: 'high'`、`max_tokens: 32000`；`context_management` 带 `edits`。这是 `claude-sonnet-4-6`（台子的缺省 `--model`）；5.x 一族是 `medium`、128000，形状也不同，见 E2。量产品会用的模型时给 `--model`。
- 挂起中推 user 要 `priority: 'next'`（`'now'` 会中断挂着的调用）；回合开头的多条 user 合成一条推，分开推的后几条会被 CLI 当成「回合中途的插话」包一层（E2）。
- 找请求里的一段文字要连工具结果里面一起找：4.x 一族把插话与 CLI 的提醒放进工具结果的内容里（E2）。
- `skills: []` 时 `system/init` 的 `skills` 仍列出 CLI 自带的那些（debug 日志「31 bundled skills」），`plugins` 列出 4 个内置插件（`cc-plugin-agents-md`、`-telemetry`、`-privacy`、`-plugin-authoring`）；E0 的请求里看不到它们的文字（工具只有 DSH 的，system 是自定义的），漏不漏归 E1(d)。
- 自定义 system 时，CLI 把环境提醒（工作目录、是不是 git 仓库、平台、shell、OS 版本，加两条关于下载文件与 `curl` 的话）、模型名、`total_tokens`、日期作为 `<system-reminder>` 放进第一条 user；system 的第一块是归属块 `x-anthropic-billing-header: cc_version=…; cc_entrypoint=sdk-ts;`。这也是 4.x 一族的样子；5.x 一族把环境、模型名、日期放进一条 `role:'system'` 消息，代理路上的归属块多五项（E2）。
- 一个沙箱里并行跑几个 query 时，假上游按请求里的工具名（每个 query 一个独有的工具名）分辨请求属于谁；遥测一类请求没有标记，只能按时间窗归（E3）。等某一个 CLI 退出不能等「沙箱里的 claude 进程都没了」，用 `lib/e3-common.mjs` 的 `trackingSpawner` 记下子进程。
- SDK 会把上游的 SSE `ping` 交成 `stream_event`；CLI 回退成非流式请求、等回答时，自己每 30 s 交一个 `stream_event` ping；MCP 调用挂着时每 30 s 交一条 `tool_progress`（`heartbeat: true`）。数「多久没有消息」时要想清楚这些算不算（E3）。
- 自己写回答（`handler`）时，CLI 可能中途掐断连接：写之前看 `res.destroyed`，并给 `res` 挂 `error` 监听，免得往已关的连接上写时抛错（`lib/e3-common.mjs` 的 `sse`、`waitOrClose`；没有看到过崩，这是预防）。
