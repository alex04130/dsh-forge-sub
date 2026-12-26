# 整机台子（claude-bridge 方案 4.6，H1）

本模块的副本、真 DSH、真 Claude Code 二进制（SDK 自带的 2.1.332）、回环上的假 Messages 上游，全放在接缝小样的 bwrap 沙箱里跑：
沙箱里只有回环，DSH 的 home 是临时目录，凭据是编的。真二进制由产品代码自己起，runner 在宿主机上不起它，也不 import 两个 SDK。
H1a 搭好了台子，跑了第 1–5 行。S1 加了一行 `rows/s1-reading-env.mjs`（要带 `--decoys`；不是 4.6 表的第 6 行，证据目录 `evidence/s1-r6-*` 沿用旧名）：盘点与读数起的子进程只拿到白名单与它自己设的变量。
`--decoys` 往 DSH 进程的环境里放一组现编的诱饵（四家的 key、另一个槽的长期 token 引用名、一个无关的名字），值只进环境与证据的打码表。

```
SEAMS_SCRATCH_ROOT=<磁盘上的目录> TMPDIR=<磁盘上的目录> \
  node tools/bridge-harness/run.mjs tools/bridge-harness/rows/r1-tools.mjs [更多行…] \
    --seams <接缝小样目录> [--forge <Forge 的工作树>] [--ports 3250-3259] [--port 3250] [--model claude-sonnet-5-5] [--account login|token] \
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

- `--forge <目录>`：把一棵 Forge 的工作树也链进 profile（只读）；没给 `--seams` 时用它的 `seams/`。
- `--row-config '<JSON 对象>'`：原样交给各行（`config().rowConfig`），也记进 harness 摘要。
- `rows/h2-stress.mjs`：经 DSH 真的 llm 服务，在一条只为这一行登记的测试路由上跑真的 `BridgeAdapter` 与 `BridgeRegistry`，
  原生是计划里点名的脚本驱动假件（`tests/fakes/scripted-driver.js`），号池是内存号池，回收时限走可拨时钟。
  缺省 5000 次请求（按 §6.4 的比例混合，种子固定，24 个并发工人），之后是专项 1–3、卡死专项（真起不理 SIGTERM 的子进程）与插件重载。
  `rowConfig` 可给 `n`、`workers`、`batch`、`seed`，和 `only`（`mix`、`special1`、`special2`、`special3`、`stuck`、`reload` 里挑）。纯逻辑在 `lib/stress.mjs`，测试在 `tests/harness-stress.test.mjs`。
- `rows/h2-soak.mjs`：真二进制对假上游的短浸泡，缺省 10 个会话 × 16 轮（12 轮纯文本、4 轮带一次 DSH 工具调用、各两次请求）= 200 次请求；
  每 250 ms 与每轮答完时数沙箱里的 Claude Code 进程，最后重载插件，查子进程与桥的会话目录都清空。`rowConfig` 可给 `sessions`、`plain`、`tooled`。

C1 加的（方案第 10 节，孤儿防护）：

- `--ports <头>-<尾>`：端口窗口（见下）。C1 的各次运行用 3200–3209。
- `rows/c1-orphan-kill.mjs`：一次运行里一个个另起 DSH（共用一个端口），在四种时刻强杀它——原生挂起着等工具结果、CLI 正在采样、原生闲着、
  一直回工具调用（被杀之后假上游一直回调用）——再加「DSH 活着时杀掉看守进程、再起一个原生，然后强杀 DSH」。每次记 SIGKILL 到 CLI 与后代全部消失的
  毫秒数、之后新开始的带暗号的 Messages 请求数、别的记录各是什么、看守进程多久退出；第一次 suspended 被杀之后再冷启动恢复那个会话说一句（第 3 条）。
  `rowConfig` 可给 `moments`、`kills`（每种时刻几次，缺省 10）、`loopKills`、`rewatch`、`resume`、`goneWaitMs`。
  最后的「台子收尾」在 5 s 窗口里等沙箱里的 CLI 与看守进程退完（同第 30 行；体面停的最后一个 DSH 的看守进程还在 2 s 宽限里），记下等了多久。
- 第 29 行加了「进程表里没有看守进程、此刻表不带 orphanGuard」，第 30 行加了「甲有一个看守进程、SIGTERM 之后在同一个窗口里退出」；
  `rows/h2-stress.mjs` 的 `rowConfig.withGuard: true` 先经 forge-claude 真答一轮（本进程的看守进程起来了）再取基线、跑各段，最后核看守进程还是那一个。

C2 加的（方案第 10 节「补」，主人在终端里停 DSH）：

- `rows/c2-terminal-stop.mjs`：一次运行里一个个另起 DSH，按 `rowConfig.parts` 停它——`once`（按一下 Ctrl+C）、`twice`（连按两下，第二下落在收尾里）、`twice0`（C2b，见下）、
  `hup`（关终端）、`reject`（探针造一个没人接的 rejection）——各在三种时刻（挂起等工具结果、正在采样、闲着）。每次记 DSH 的退出码或信号与用时、
  CLI 与后代全部消失用了多久、看守进程多久退出、DSH 别的子孙（盘点与读数起的 Claude 进程之类）、信号之后新开始的带暗号的 Messages 请求；
  `once`、`twice` 每种时刻的第一个之后冷启动恢复那个会话说一句。`rowConfig` 可给 `parts`、`moments`、`once`（缺省 5）、`twice`、`hup`、`reject`（缺省各 3）、
  `resume`、`slowCleanupMs`（缺省 3000）、`secondAfterMs`（缺省 300）、`goneWaitMs`。
- 伪终端：`lib/inside.mjs` 的 `startTtyChild` 用 `python3 -I lib/pty-host.py` 在沙箱里开一个伪终端，摆成终端 → 交互 shell（作业控制）→ 前台作业 DSH；
  DSH 的可执行文件、参数与环境照接缝库 `startProcess` 的做法（`run.mjs` 把 `--seams` 的目录写进配置的 `seamsDir`）。Ctrl+C 是往主端写 `^C`，由行规程发给
  前台进程组；关终端是关掉主端，shell 那一层收到挂断的 SIGHUP、照 bash 的做法转发给作业。DSH 写到终端上的输出在 `logs/<label>.log`（带启动令牌，不进证据）。
- `rows/child/agent.mjs` 加了两步：`slowCleanup {ms}`（探针作用域上挂一个慢收尾）与 `reject`；每份状态带这个进程里 DSH 的版本号。
- 证据去布局：`SEAMS_DSH_BIN` 选了另装的 DSH 时，接缝库自检写下的入口与包目录里的安装前缀换成 `<dsh-prefix>`（`run.mjs` 的打码表）。
- C2b（方案第 10 节「补二」）：`once`、`twice`、`twice0`、`reject` 各加一条「停之前记下的 CLI 都不在 DSH 的进程组里、在 DSH 的会话之外」。
  新的一种 `twice0`：连按两下、两下在同一毫秒里发出（`rowConfig.twice0GapMs` 缺省 0；`twice0` 是每种时刻几次，缺省 5），不挂慢收尾，强退有机会赶在插件的
  收尾之前。每次照实记（`stops.json`）：`sigintsMs`（DSH 收到的 SIGINT；挨得太近时内核会把两下并成一个，那一次就只是体面收尾）、`gracefulMs`（体面收尾离第一下
  多久发给看守进程，没发出是 null）、`exitEventMs`、`exitMs`、`watcherGoneMs`、`goneMs`、`asksAfterSignal`、每个 CLI 是怎么没的（`cliHow`）与这一次的路（`path`）：
  `graceful`（体面收尾已经发出）；没发出时 `eof`（看守进程因管道到头 SIGKILL 的）、`exit-hook`（SDK 挂在 process `exit` 上的钩子给 CLI 发了 SIGTERM，强退走的是
  `process.exit`，这个钩子照样跑）、`closed`（DSH 的 `exit` 之前插件的收尾已经关掉了它）。体面收尾没发出的那几次要求每个 CLI 都有人收、1 s 之内消失。
  另核一条「看守进程离开时 CLI 与后代都已在死」（`cliAliveAfterWatcher`）。看守进程不理管道到头时，CLI 多半仍被 SDK 的 exit 钩子收掉，上面这两条只在
  CLI 还没来得及照 SIGTERM 退、看守进程就先走了的那几次会红，所以另有**诱饵**（`decoy`）：停之前起一个 SDK 不认识的进程，照 CLI 的写法登记给看守进程，
  体面收尾没发出的那几次它必须在 1 s 内死于 SIGKILL——只有看守进程会这样收它，看守进程不理管道到头时每一次都红。体面收尾发出时它先自己退，不拖长宽限。
  两下相隔多少是机器说了算（忙的时候量到过 3 ms）：每次记 `secondMs` 与 `sameMs`（相差不过 1 ms），超过的照样核收得干不干净，只是不算进「同一毫秒里赶上几次」；
  每种时刻至少要有一次真是同一毫秒。
  2026-12-22 的读数（证据 `c2bf-*-20261222-*`；`c2b-*` 是加诱饵之前的，那时改坏的看守进程在 0.2.3 上 15 次一次没红）：真是同一毫秒的，0.2.3-alpha.2 上 15 次里 13 次
  （另两次机器忙，差 4 与 7 ms）、0.3.0-rc.3 上 15 次里 15 次；其中强退赶在体面收尾之前的各 6 次；CLI 与后代最长 376 / 659 ms 消失，之后新开始的请求 0 个。
  改坏（只在草稿副本里）：CLI 不自领进程组，四段的那一条在两版上都全红；看守进程不理管道到头，赶在前头的每次都红（0.2.3 上 7 次、0.3 上 9 次）。
- C2b 要的记录：`rows/child/agent.mjs` 的新一步 `pipeTap`（`lib/inside.mjs` 的 `watcherPipeTap` 在 `net.Socket` 的 write 上认看守进程管道的四种行，`processTap` 记
  SIGINT、`exit` 事件与给子进程的 kill；都当场同步落盘，强退也留得下）；`lib/pty-host.py` 当子孙收养者（`PR_SET_CHILD_SUBREAPER`），DSH 先死时过继来的 CLI 与
  看守进程由它收尸，报 `reaped` 事件（退出码或信号）。
- 第 5 条的对照（C1 之前的产品）：把 `2905ad9` 用 `git archive` 展开到临时目录，换上现在的 `tools/bridge-harness/`，`git init` 之后从那里跑 `parts: ["once"]`。

DSH 0.3 升级加的（UT4 从试探分支 dsh03b 收编，不含那边的产品试探提交）：

- 用哪个 DSH：接缝库的 `SEAMS_DSH_BIN`（绝对路径；不给就是机器上装的那个）。每次运行的输出里「进程里的 DSH=」那一行是真跑的版本。
- `rows/d03-load.mjs`：插件载入、`forgeSubscription` 服务与方法、Loader 那一行、五条路由在 llm 服务里登记、describe 的告警（不该有 forge-kimi 的版本提示）与 routeStatus、`/api/subscription/*` 各条路由的鉴权。16 条检查（加版本提示那一条之前是 15 条）。
- `rows/d03-routes.mjs`：四条路由的目录（照 DSH 设置控制器拼模型选择器的办法读）与各一次请求。Kimi、Grok、ChatGPT 的 https 地址由 `lib/d03.mjs` 包一层 `globalThis.fetch` 改指沙箱回环上的假厂商上游（DSH 端口 + 5），
  Grok、ChatGPT 各一个现编凭据包的原生号，Kimi 一把现编的 key；forge-claude 走台子原有的假 Messages 上游。15 条检查（V4-S2 加「forge-grok 的档位从低到高、缺省仍是 high」之前是 14 条）。
- `rows/d03-kimi-retry.mjs`（US4）：forge-kimi 两把现编的 key、「主动换号」开着，假上游各造一次坏工具参数、限并发的 429（`retry-after` 2 秒、不带、180 秒）与一次明确的额度用尽；
  核 DSH 重试了没有、等了多久、用的是哪把 key。两版的期望不同，按进程里 DSH 的版本定（`lib/pure.mjs` 的 `retryFacts`）。会停用别的行留下的 Kimi key，放在 `d03-routes` 后面跑。
- `rows/d03-panels.mjs`：要带 `--browser`（把主人缓存里的无头浏览器只读挂回沙箱）。面板与侧栏入口、Kimi 详情页与 API key 弹窗（US2：弹窗开着时背后的 `.fsub-scroll` 有 `inert` 属性、关掉后没有、焦点回到打开它的按钮）、浮动小人的气泡、模型选择器里列出的路由、浏览器控制台。
  2026-12-26 加了 OpenCode 的额度归到几个小人名下（两把现编的 key、假上游在回环上；只启用 GLM 与 DeepSeek，再停用 DeepSeek，再全停用），成 20 条，三版都跑；做完删掉 key、把模型都启用回来。
- `rows/d03-opencode.mjs`（models-page P1）：forge-opencode 两把现编的 key。选择器目录与 `GET /models`、三种协议各一轮带一次 `read` 的对话（key 在哪个头、User-Agent、工具结果交回）、限速不换号、额度用尽关着不换与开着换、key 被拒不换。
  17 条检查；2026-12-25 在 0.4.0-alpha.1、0.3.0-rc.4、0.2.3-alpha.2 上各过一遍。它的假回答在 `tests/fixtures/opencode/`。同一天 `d03-load` 加了 forge-opencode 两条，成 18 条。
- `rows/d03-model-settings.mjs`（models-page P2）：经面板的 HTTP 路由给四条路由各设一套参数，核 DSH 的目录与假上游收到的正文（温度、输出上限、初始提示词、缺省推理档）；人加的模型、会拿内容去训练的模型、换号总闸、`GET /usage`；
  最后往 `settings.json` 写坏设置再重载，四条路由照样列得出。35 条检查，2026-12-25 在 0.4.0-alpha.1、0.3.0-rc.4、0.2.3-alpha.2 上各过一遍。
- `rows/d03-seam.mjs`（接缝版本 3）：要带 `--forge <Forge 的工作树>`，只在 0.4 上跑。订阅模块与真的 Forge 装在一起：假模型调 `forge_quota` 读得到假账号的窗口，调 `forge_account_switch` 真的换了当前号，切号记录与 `events.json` 记着是 leader；
  额度用尽的事件、被拒的码、重载之后日志读得回。20 条检查。那一版 Forge 还没有两件工具时加 `--row-config '{"tools":false}'`（10 条）。
- `rows/d03-forge-context.mjs`：同样要带 `--forge`（那一棵要有第 10.4、11.2 步），只在 0.4 上跑，约两分半钟。真模块上的 Forge：动态压缩（比线上请求体的前缀）、额度低的提醒、简报与额度池订阅（换号、用尽、恢复各恰醒一次）、
  看不了额度的主代理、事件一条对一条导入与重载、凭据与日志。25 条检查，2026-12-26 对 Forge 的 `line-x` 过。假上游的剧本为它多收一个 `body`、可以回 Promise，用量可以按 key 改（`usageOpencode`）。
- 三行一起跑时：`rows/d03-load.mjs rows/d03-routes.mjs rows/d03-panels.mjs --browser`。

DSH 0.4 加的（V4-S1，2026-12-24；提交 9d61cf4 上跑，全部成立）：

- 0.4.0-alpha.1：`d03-load` 16、`d03-routes` 14、`d03-panels` 12、`d03-kimi-retry` 10、`r1-tools` 21、`r3-midpush` 8、`r4-stop-sampling` 5、`r5-stop-approval` 6、
  `r06-kill-suspended` 6、`r07-reload-mid-turn` 9、`r13-quota-switch-on` 16、`r20-disposed` 6、`r24-stale-sweep` 4、`r25-quota-headers` 6、`r29-bridge-off` 6、`r30-sigterm` 4、
  `r2-hold` 9、`c1-orphan-kill` 11（下表那个短一点的跑法）、`c2-terminal-stop` 98、`c3-late-launch` 12 条。
- 0.3.0-rc.4 与 0.2.3-alpha.2 各一遍短的：`d03-load` 16、`d03-routes` 14、`d03-panels` 12、`d03-kimi-retry` 10、`r1-tools` 21、`r13-quota-switch-on` 16、`r30-sigterm` 4、`c3-late-launch` 12 条。

C3 加的（方案第 10 节「补三」，插件收尾之后不再起 Claude Code）：

- `rows/c3-late-launch.mjs`：插件收尾与一次正在开的会话撞上。另起的 DSH 里，开会话停在写种子文件那一步，直到插件给看守进程发了体面收尾才放行：
  `term`（对 DSH 发 SIGTERM）、`reload`（重载插件，DSH 活着）；`sdk` 在本进程里让真 SDK 遇到一次 `spawnClaudeCodeProcess` 抛错。
  `rowConfig` 可给 `parts`、`times`（缺省 3）、`afterMs`（缺省 200）。
  2026-12-22 的读数（证据 `c3-fix-*`；C3 之前的产品是 `c3-ctl-*`，做法见行的文件头）：`reload` 那一种在旧产品上每次都起了一个晚到的 CLI（放行后 8–29 ms，
  自领进程组、没人登记，活 225–335 ms 才被会话表关掉），现在 0 个；`term` 那一种新旧产品都没起——DSH 先中止了在途的回合，开会话以 `ABORTED` 停在更早的一步。
- `rows/child/agent.mjs` 加了三步：`killCli`、`lateSeed {afterMs, maxMs}`（`lib/inside.mjs` 的 `lateSeed`，只让探针这边的 `writeFile` 慢下来）、`lateWaiting`。

## 哪些行要自己的启动参数

不给时，「不给就红的检查」那一条（或几条）在行里不成立，红的是台子的起法，不是产品。没列在表里的行照缺省起（只给行文件与 `--seams`）。

| 行 | 要给的参数 | 不给就红的检查 |
|---|---|---|
| `r2-hold`（第 2 行，约 13 分钟） | `--dsh-env '{"CLAUDE_AUTO_BACKGROUND_TASKS":"1"}'` | 「CLAUDE_AUTO_BACKGROUND_TASKS 在 DSH 进程的环境里，白名单不让它进主路径子进程」 |
| `r09-route-switch`（第 9 行） | `--bridge-config '{"contextWindow":100000,"contextWindows":{"claude-sonnet-4-6":200000}}'` | 「台子给 forge-claude 的窗口：缺省 100000，claude-sonnet-4-6 200000（--bridge-config）」 |
| `r11-spill-off`（第 11 行） | `--profile-patch '[{"id":"spill-policy","disabled":true}]'` | 「台子去掉了 spill-policy（--profile-patch）」 |
| `r19-one-shots`（第 19 行） | `--title-llm` | 「台子照 --title-llm 起的（会话标题的模型请求开着）」 |
| `r20-disposed`（第 20 行） | `--bridge-config '{"idleMs":20000}'`（不超过 30000） | 「台子给的闲置回收时限短（--bridge-config idleMs ≤ 30000）」，「顶层会话：原生靠闲置回收…」也红 |
| `r21-sdk-absent`（第 21 行） | `--sdk-variant missing` 与 `--sdk-variant mismatch` 各跑一次 | 「台子照 --sdk-variant 起的」 |
| `r26-ptc-squeeze`（第 26 行；放在一次运行的最前面） | `--bridge-config '{"softCap":1,"hardCap":1}'` | 「台子给的硬上限是 1（--bridge-config hardCap 1、softCap 1）」 |
| `r29-bridge-off`（第 29 行） | `--bridge-off --only-login` | 「台子照 --bridge-off --only-login 起的」 |
| `r31-no-manifests`（第 31 行） | `--dsh-env '{"CLAUDE_AGENT_SDK_DISABLE_MCP_MANIFESTS":"1"}'` | 「台子给 DSH 进程设了 CLAUDE_AGENT_SDK_DISABLE_MCP_MANIFESTS=1」 |
| `s1-reading-env` | `--decoys` | 「DSH 进程的环境里放着诱饵（run.mjs --decoys）：四家的 key、另一个槽的引用名、一个无关的名字」 |
| `d03-panels` | `--browser` | 「无头浏览器起得来（要 --browser）」 |

这几行不带参数也成立，`--row-config` 只改次数与挑哪几段（各键与缺省见各行的文件头）：

| 行 | 缺省跑什么 | 常用的短一点的跑法 |
|---|---|---|
| `c1-orphan-kill` | 三种时刻各强杀 10 次，`loop`、`rewatch` 各 1 次 | `--row-config '{"kills":2,"loopKills":1,"rewatch":1}'` |
| `c2-terminal-stop` | 五种停法 × 三种时刻：`once`、`twice0` 各 5 次，`twice`、`hup`、`reject` 各 3 次 | 只跑一种：`--row-config '{"parts":["once"]}'` |
| `c3-late-launch` | `term`、`reload` 各 3 次，`sdk` 一次 | `--row-config '{"times":1}'` |
| `h2-stress` | 5000 次与全部专项，不带看守进程 | 带看守进程：`--row-config '{"withGuard":true}'`；只跑几段：`--row-config '{"only":["mix"]}'` |
| `h2-soak` | 10 个会话 × 16 轮 = 200 次请求 | `--row-config '{"sessions":2}'` |

`c1-orphan-kill` 与 `c2-terminal-stop` 对机器的忙闲敏感：单独跑，1 分钟负载不到 3 时再起。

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
