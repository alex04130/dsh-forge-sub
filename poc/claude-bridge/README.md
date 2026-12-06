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
- 沙箱里那个 Node 进程的环境是接缝库的白名单（HOME、TMPDIR、XDG_* 都在运行目录里）加 `BENCH_CONFIG`。CLI 子进程的环境由 `b.childEnv()` 从零拼，不继承。

每次运行在起二进制之前都先做隔离证明，写进 `results/preflight.json`；有一条不成立就不起二进制，结论是 not-run。

## 写一个 case

```js
// cases/x.mjs —— 模块顶层不要有副作用：runner 在宿主机上 import 它只为读 meta。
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
| `b.upstream` | `script(fn)`、`records`（按到达顺序，见下）、`waitFor(pred, ms)`、`credentialMismatches` |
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

### 记录（`requests.jsonl`、`b.upstream.records`）

每个请求一行，`seq` 是到达顺序：`via`（`direct` / `connect` / `tunnel` / `proxy-http`）、`method`、`host`、`path`（带查询串）、`reqClass`、`status`、`outcome`、`credential`（`match` / `mismatch` / `absent`，不记值）、`headers`（凭据类只记长度）、`bodyBytes`、Messages 请求另有 `bodyFile`、`model`、`toolNames`、`messageId`、`toolUseIds`。

`outcome`：`answered:<label>`；`refused:hello`（`HEAD /api/hello`）、`refused:count_tokens`、`refused:not-messages`（别的路径，含代理隧道里 Anthropic 自家的接口）、`refused:connect-host`（代理路上 CONNECT 到 Anthropic 一族以外的主机，403）、`refused:plain-proxy-request`；`tunnel-opened`；`credential-mismatch`（Messages 请求的凭据不等于夹具值：回 401、不往下答）；`tls-error`。拒的都是固定的 404（CONNECT 是 403）。

## E0 的结论（2026-12-06）

SDK 0.3.332，二进制 Claude Code 2.1.332（`@anthropic-ai/claude-agent-sdk-linux-x64/claude`，402325736 字节，sha256 `a2df1f41…d026`），`@modelcontextprotocol/sdk` 1.32.2，Node 24.22.3，bubblewrap 0.11.1，OpenSSL 3.5.5。

| 运行 | 结论 | 证据 |
|---|---|---|
| `e0-turn`，`base-url`，编造的 `CLAUDE_CODE_OAUTH_TOKEN` | holds（10/10） | `evidence/e0/turn-base-url-oauth/` |
| `e0-turn`，`proxy`，编造的 `CLAUDE_CODE_OAUTH_TOKEN` | holds（10/10） | `evidence/e0/turn-proxy-oauth/` |
| `e0-turn`，两条路，编造的 `ANTHROPIC_API_KEY`（对照） | holds | `evidence/e0/turn-*-apikey/` |
| `e0-two-turns`，两条路，oauth | holds（5/5） | `evidence/e0/two-turns-*-oauth/` |

两条路 oauth 各另跑 3 次，都是 holds。每次收尾没有残留进程。看到的（时刻都是从 `query()` 起算）：

- 一个回合整条走通：假上游答 `tool_use` → 进程内 MCP 收到调用，`toolUseId` 等于假上游编的 id → 第二个主请求以这个 id 的 `tool_result` 结尾 → 答完，`result` 是剧本最后一句。两个主请求的路径都是 `/v1/messages?beta=true`，`x-claude-code-request-class: main`，工具表只有 `mcp__dsh__lookup`（`input_schema` 就是给的 JSON Schema，另加了 `eager_input_streaming: true`）。
- 凭据：两条路上每个 Messages 请求都带着夹具值（oauth 走 `Authorization: Bearer`，`anthropic-beta` 里有 `oauth-2025-04-20`；apikey 走 `x-api-key`）。`accountInfo()` 与 `initializationResult().account`：oauth 在两条路上都是 `tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN'`、`apiProvider: 'firstParty'`，`system/init` 的 `apiKeySource: 'none'`；apikey 是 `tokenSource: 'none'`、`apiKeySource: 'ANTHROPIC_API_KEY'`。
- 订阅才有的分支走得到：假上游回答里带 `anthropic-ratelimit-unified-status: allowed` 等头时，oauth 路上 CLI 交出一条 `rate_limit_event`（`rateLimitType: five_hour`、`unifiedWindows`），两条路都一样；apikey 路上没有。
- `base-url` 路：假上游收到 `HEAD /api/hello`（拒）与两个 Messages 请求。CLI 直接去 `api.anthropic.com` 的请求（`/api/claude_cli/bootstrap`、`/api/event_logging/v2/batch`）在沙箱里解析不了（debug 日志 `EAI_AGAIN`），不拖启动：第一个 Messages 请求约 0.21 s 到（几次在 203–212 ms）。
- `proxy` 路：夹具 CA 被 CLI 收下（debug 日志「Appended extra certificates from NODE_EXTRA_CA_CERTS」），全部流量经 `CONNECT api.anthropic.com:443`，没有 CONNECT 到别的主机，没有 `HEAD /api/hello`（文档说配了代理就不发）。隧道里 Messages 之外还有 `GET /api/claude_code/settings`、`GET /api/claude_code/policy_limits`、`POST /api/eval/sdk-…`、`GET /api/claude_cli/bootstrap?…`、`POST /api/event_logging/v2/batch`（apikey 时另有 `/api/claude_code_penguin_mode`、`/api/claude_code/organizations/metrics_enabled`），都被 404 拒，CLI 照常跑完。第一个 Messages 请求约 0.23 s 到（几次在 228–234 ms）。代理路上的请求更像直连：`anthropic-beta` 多了 `prompt-caching-scope-2026-01-05`、`tool-provenance-2026-10-26`、`thinking-binding-controls-2026-08-01`、`cache-diagnosis-2026-04-07`，多了 `x-claude-code-sandy-plover`、`x-client-request-id` 头。
- 长驻：同一个 query 里推第二条 user，同一个 claude 进程答第二个回合，请求带着第一回合的历史。
- 收尾：`close()` 后进程退出，apikey 约 50 ms，oauth 约 0.56 s。差在内置遥测插件 `cc-plugin-telemetry` 的 `session.end` 钩子：oauth 时约 0.5 s 才结束（debug 日志「session.end settled in 50x ms」；`base-url` 路上是两次往 `/api/event_logging/v2/batch` 的发送、相隔约 0.5 s，都解析不了；代理路上它的发送被 CLI 自己以「Couldn't load your organization's policy」拦下），apikey 时 0.8 ms 结束。真网络下这一段要多久没看过。

## E1 的结论（2026-12-06）

同一个台子、同一份 SDK 与二进制。每次运行在起二进制之前都做了隔离证明（各目录下的 `preflight.json`），收尾没有残留进程。夹具里的值全是编的：凭据是 runner 现编的那一个，刷新 token、profile 的 token、uuid、邮箱都写死成假值；证据里邮箱一律打码。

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

## 已经知道的坑

- 跳出 `for await (const m of q)` 会调 `return()`，SDK 当场关掉 CLI：多回合一定用 `b.drain`（显式迭代器）。
- CLI 的收件套接字在 `/tmp/cc-socks-<uid>/`，不跟 `TMPDIR` 走：沙箱必须盖 `/tmp`。
- 不给 `effort` 时请求里是 `output_config.effort: 'high'`、`max_tokens: 32000`；`context_management` 带 `edits`。
- `skills: []` 时 `system/init` 的 `skills` 仍列出 CLI 自带的那些（debug 日志「31 bundled skills」），`plugins` 列出 4 个内置插件（`cc-plugin-agents-md`、`-telemetry`、`-privacy`、`-plugin-authoring`）；E0 的请求里看不到它们的文字（工具只有 DSH 的，system 是自定义的），漏不漏归 E1(d)。
- 自定义 system 时，CLI 把环境提醒（工作目录、是不是 git 仓库、平台、shell、OS 版本，加两条关于下载文件与 `curl` 的话）、模型名、`total_tokens`、日期作为 `<system-reminder>` 放进第一条 user；system 的第一块是归属块 `x-anthropic-billing-header: cc_version=…; cc_entrypoint=sdk-ts;`。
