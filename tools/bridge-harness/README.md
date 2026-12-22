# 整机台子（claude-bridge 方案 4.6，H1）

本模块的副本、真 DSH、真 Claude Code 二进制（SDK 自带的 2.1.332）、回环上的假 Messages 上游，全放在接缝小样的 bwrap 沙箱里跑：
沙箱里只有回环，DSH 的 home 是临时目录，凭据是编的。真二进制由产品代码自己起，runner 在宿主机上不起它，也不 import 两个 SDK。
H1a 搭好了台子，跑了第 1–5 行。S1 加了一行 `rows/s1-reading-env.mjs`（要带 `--decoys`；不是 4.6 表的第 6 行，证据目录 `evidence/s1-r6-*` 沿用旧名）：盘点与读数起的子进程只拿到白名单与它自己设的变量。
`--decoys` 往 DSH 进程的环境里放一组现编的诱饵（四家的 key、另一个槽的长期 token 引用名、一个无关的名字），值只进环境与证据的打码表。

```
SEAMS_SCRATCH_ROOT=<磁盘上的目录> TMPDIR=<磁盘上的目录> \
  node tools/bridge-harness/run.mjs tools/bridge-harness/rows/r1-tools.mjs [更多行…] \
    --seams <接缝小样目录> [--ports 3250-3259] [--port 3250] [--model claude-sonnet-5-5] [--account login|token] \
    [--dsh-env '{"CLAUDE_…":"…"}'] [--decoys] [--title-llm] [--bridge-off] [--only-login] [--bridge-config '<JSON>'] [--profile-patch '<JSON 数组>']
    [--sdk-variant missing|mismatch] [--label x] [--npm-cache <目录>] [--out tools/bridge-harness/evidence] [--timeout 900] [--preflight-only] [--row-config '<JSON>'] [--browser]
```

H1b 加的开关（第 6–33 行用）：

- `--title-llm`：留着会话标题的模型请求（第 19 行）；`--bridge-off`：profile 里不写 bridge 段（第 29 行）；`--only-login`：只预置登录型那一个号（第 29 行）。
- `--bridge-config`：并进 `bridge.claude` 的别的键（各行要短的时限）；`--profile-patch`：再追加的 profile 补丁行（第 11 行去掉 spill-policy）。
- `--sdk-variant`：`npm ci` 之后在副本里造出「SDK 不在」或「版本不符」（第 21 行），隔离证明照造出来的样子核。
- 另起的 DSH（第 6、24、27、30 行）：同一个沙箱、同一个测试 home，跑 `rows/child/agent.mjs`，照主进程那一行给的计划做；假上游只在主进程里，另起的 DSH 经同一个 `HTTPS_PROXY` 用它。
- 收尾查残留时，宿主机上只是命令行里提到运行目录的进程（别人的 shell）不算、不杀；沙箱里的进程照查照杀（`lib/pure.mjs` 的 `isRunProcess`）。

H2 加的（MB §6.4 的压力与短浸泡）：

- `--row-config '<JSON 对象>'`：原样交给各行（`config().rowConfig`），也记进 harness 摘要。
- `rows/h2-stress.mjs`：经 DSH 真的 llm 服务，在一条只为这一行登记的测试路由上跑真的 `BridgeAdapter` 与 `BridgeRegistry`，
  原生是计划里点名的脚本驱动假件（`tests/fakes/scripted-driver.js`），号池是内存号池，回收时限走可拨时钟。
  缺省 5000 次请求（按 §6.4 的比例混合，种子固定，24 个并发工人），之后是专项 1–3、卡死专项（真起不理 SIGTERM 的子进程）与插件重载。
  `rowConfig` 可给 `n`、`workers`、`batch`、`seed`，和 `only`（`mix`、`special1`、`special2`、`special3`、`stuck`、`reload` 里挑）。纯逻辑在 `lib/stress.mjs`，测试在 `tests/harness-stress.test.mjs`。
- `rows/h2-soak.mjs`：真二进制对假上游的短浸泡，缺省 10 个会话 × 16 轮（12 轮纯文本、4 轮带一次 DSH 工具调用、各两次请求）= 200 次请求；
  每 250 ms 与每轮答完时数沙箱里的 Claude Code 进程，最后重载插件，查子进程与桥的会话目录都清空。`rowConfig` 可给 `sessions`、`plain`、`tooled`。

DSH 0.3 升级加的（UT4 从试探分支 dsh03b 收编，不含那边的产品试探提交）：

- 用哪个 DSH：接缝库的 `SEAMS_DSH_BIN`（绝对路径；不给就是机器上装的那个）。每次运行的输出里「进程里的 DSH=」那一行是真跑的版本。
- `rows/d03-load.mjs`：插件载入、`forgeSubscription` 服务与方法、Loader 那一行、四条路由在 llm 服务里登记、describe 的告警与 routeStatus、`/api/subscription/*` 各条路由的鉴权。
- `rows/d03-routes.mjs`：四条路由的目录（照 DSH 设置控制器拼模型选择器的办法读）与各一次请求。Kimi、Grok、ChatGPT 的 https 地址由 `lib/d03.mjs` 包一层 `globalThis.fetch` 改指沙箱回环上的假厂商上游（DSH 端口 + 5），
  Grok、ChatGPT 各一个现编凭据包的原生号，Kimi 一把现编的 key；forge-claude 走台子原有的假 Messages 上游。
- `rows/d03-kimi-retry.mjs`（US4）：forge-kimi 两把现编的 key、「主动换号」开着，假上游各造一次坏工具参数、限并发的 429（`retry-after` 2 秒、不带、180 秒）与一次明确的额度用尽；
  核 DSH 重试了没有、等了多久、用的是哪把 key。两版的期望不同，按进程里 DSH 的版本定（`lib/pure.mjs` 的 `retryFacts`）。会停用别的行留下的 Kimi key，放在 `d03-routes` 后面跑。
- `rows/d03-panels.mjs`：要带 `--browser`（把主人缓存里的无头浏览器只读挂回沙箱）。面板与侧栏入口、Kimi 详情页与 API key 弹窗（US2：弹窗开着时背后的 `.fsub-scroll` 有 `inert` 属性、关掉后没有、焦点回到打开它的按钮）、浮动小人的气泡、模型选择器里列出的路由、浏览器控制台。
- 三行一起跑时：`rows/d03-load.mjs rows/d03-routes.mjs rows/d03-panels.mjs --browser`。

各个位置只从参数或环境变量读，没有缺省值：`--seams` 也可以用 `BRIDGE_HARNESS_SEAMS` 给，`--npm-cache` 也可以用 `BRIDGE_HARNESS_NPM_CACHE` 给。
端口窗口用 `--ports <头>-<尾>` 选（C1 起；缺省 3250-3259，要在接缝库收的 3200–3299 之内）。DSH 用 `--port` 给的那个端口（不给就是窗口的头，最大是尾减一），假上游用下一个端口（在沙箱自己的网络命名空间里），另起的 DSH 往上用到窗口的尾。

## 一次运行

1. 用接缝库建运行目录。把工作树复制到 `<运行目录>/module`，复制的是 git 跟踪的文件和没被忽略的新文件，`evidence/` 不复制。
   在进沙箱之前，在副本里匿名跑 `npm ci --omit=dev --ignore-scripts`：用户级和全局的 npmrc 都指向空文件。装完核对 Agent SDK 是 0.3.332、平台包是 0.3.332、MCP SDK 是 1.32.2。
2. 准备夹具：用 openssl 现签一个 CA，再签 api.anthropic.com 的证书，SAN 覆盖 Anthropic 一族的域名和 `*.claude.com`。
   状态目录里预置两条 `runtime-slot` 记录：一条是登录型，槽目录里放编的 `.credentials.json`；一条是长期 token 型，引用名的值放在沙箱里 DSH 进程的环境里。
3. 拼测试 profile：用 `link:` 装副本，打开 `bridge.claude.enabled`，关掉会话标题的模型请求（否则会多起一个一次性的 CLI）。
4. 起沙箱：在接缝库的 `bwrapArgs` 之外，再用空 tmpfs 盖住 `/tmp`、`/run/user/<uid>`，以及主人目录下存在的这些目录：`~/.claude`、`~/.codex`、`~/.gemini`、`~/.config/anthropic`、
   Claude Code 自己的四个目录、`~/.local/bin`、`~/node_modules`；`~/.claude.json` 用 `/dev/null` 盖住。
   DSH 进程的环境是接缝库的白名单，加上 `HTTPS_PROXY`（指向回环上的假上游）、`NODE_EXTRA_CA_CERTS`（指向夹具 CA）和 token 型账号的引用名。产品接线一字不改。
5. 在同一个沙箱里先跑 `lib/preflight.mjs` 证明隔离，共 27 条：只有 lo、连不上外网、各处遮盖、环境里与厂商相关的变量、沙箱里看得见副本、
   从副本解析到的是副本里的 0.3.332 与 1.32.2。有一条不成立就不起 DSH，退出码 97。
6. 起 DSH。接缝小样的探针插件按顺序跑给的各行，每行的写法见 `rows/`，共用的部分在 `lib/inside.mjs`。
7. 收尾：停掉 DSH，按环境、命令行、工作目录、可执行文件查运行目录相关的残留进程，再给启动令牌打码。
   给了 `--out` 时，把小证据抄进 `<out>/<运行名>/`：已去掉布局和凭据的值，抄完用 `lib/pure.mjs` 的 `forbiddenIn` 再搜一遍，搜出东西就退出 65。
   请求体（`results/bodies/`）只留在运行目录里，不进证据。

退出码：0 表示全部成立；2 表示有不成立的行；1 表示没跑成、有残留或隔离不成立；64 表示参数错；65 表示证据不干净。

## 在 DSH 里怎么看

`lib/inside.mjs` 只在旁边看，不顶替 DSH，也不顶替产品：

- **起进程的旁观**：给 `node:child_process` 的 `spawn` 包一层，再用 `syncBuiltinESMExports`，让产品和 SDK 的 import 绑定都用上这一层。
  对每个 Claude Code 子进程记这些：参数里有没有令牌，环境变量的名字（不记值），stdin 上的控制帧和 user 消息（含 `priority`），stdout 上的消息种类，以及退出。
- **forge-claude 适配器的旁观**：给 DSH llm 服务里登记的 forge-claude 对象的 `stream` 包一层，记下 DSH 交来的请求，以及 signal 中止的时刻。
- **审批**：登记一个工具 `h1_gate`，它经 DSH 真的审批服务（`approval.request`）问人。另在 `approval/request` 的最前面挂一个答复者，只答这个工具，按各行的计划决定挂多久、答什么。
- **对请求**：用产品自己的 `splitRequest` 和 `nativeToolName`，把 DSH 的请求按桥的投法摊开，再和假上游收到的请求逐项比。规则见 `lib/pure.mjs`，测试在 `tests/harness-pure.test.mjs`。

## 2.1.332 上看到的、方案里没写的

- system 共三块：归属块、CLI 自己加的一句「You are a Claude agent, built on Anthropic's Claude Agent SDK.」、交给 CLI 的 system。
  所以比的是最后一块，它与 DSH 的头部 system 逐字相同。
- 线上的工具只有 `name`、`description`、`input_schema` 三个键。两族都没有 `eager_input_streaming`（方案原以为 CLI 会加它）。`input_schema` 与说明都逐字相同。
- DSH 自己的上下文（会话说明、技能表）也以 `<system-reminder>` 开头。比的时候，只有对不上 DSH 原文的提醒块才算 CLI 加的。
- 4.x 一族在工具结果里，把插话的包装话再套一层 `<system-reminder>`。
- DSH 0.3 给时间读数套了 `<system-reminder>` 外框。挂起中推进来的这条读数，2.1.332 不再放进交结果的那条 user 消息，而是在工具结果之后另起一条 `role:'system'` 消息，外面照样是插话的包装话。
  所以 `wireItems` 不再整条跳过 system 消息（UT4）：里面包着插话的块还原成一项 `system-text`，与 DSH 原文逐字相同的块也算一项，一项都没有的才算 CLI 自己的。
  DSH 那边读数是 user 文字，逐项比在这一项上照实对不上；两版各该是什么样由第 2 行按 DSH 版本定（US3）。
  US3：第 2 行读进程里 DSH 包的版本（`lib/inside.mjs` 的 `runningDshVersion`，与自检的「进程里的 DSH=」同一个读法），
  `lib/pure.mjs` 的 `readingPlacement` 给出这一版的期望：0.2.3-alpha.3 起读数带外框、在工具结果之后紧跟着单独一条 system 消息（只这一块）；
  更早的不带外框、是交结果那条 user 消息里工具结果之后的插话。逐项比时只在带外框的那一版把读数那项换成 `system-text`（`placeReadings`），
  再核读数原文（连外框）在线上该在的地方（`readingOnWire`、`readingWhereExpected`）。版本认不出就不成立。外框不剥。
  第 2 行找推给原生的读数，按 DSH 尾部那条 `source.kind` 是 time-context 的读数原文找（`pushedReading`），不再按 `Time sampled` 的开头找。
