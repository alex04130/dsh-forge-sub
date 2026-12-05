# kimi-pi/dsh：forge-kimi 包一层 DSH 自己的 pi 适配器的接缝实验

2026-12-05。主人当天定了：`forge-kimi` 的请求改由 DSH 自带的 pi 适配器发出，线上报 DSH 自己的名字（`sub/owner-decisions.md` 2026-12-05 第三条）。这里验证这条做法：本模块自己 new 一个 DSH 的 `PiAiAdapter`（`@deepseek-ai/dsh-llm-pi-ai`，DSH 安装里那份），外面包一层自己的适配器，登记成路由 `forge-kimi`。结论与逐项证据在规划笔记 `sub/kimi-key-route-seams.md` 的「改用 DSH 的 pi 适配器（2026-12-05）」一节（不在本仓库里）。

这里的东西都是探针，不是本模块的代码。不联网，不给 Kimi 或任何厂商发请求。key 都是编造的字符串（`sk-kimi-FAKE-…`）。上游是实验在沙箱回环上起的假服务。上一层目录 `poc/kimi-pi/` 是上一组（经 pi 库发、报 pi 的名字）的探针，这里没有改它。

## 做法（探针 `probe/`）

- `package.json` 的 `peerDependencies` 写 `@deepseek-ai/dsh-llm-pi-ai` 与 `@earendil-works/pi-ai`；插件目录里不装任何东西（没有 `node_modules`）。DSH 的模块解析把这两样交给 DSH 安装里那份（DSH 文档 `docs/user/develop/basic/publish.md:105-107`）。
- `route.js`：
  - 每次尝试 `new PiAiAdapter({ profiles, resolveApiKey, auth })`：`resolveApiKey` 只返回这次选好的 key（本插件经 `ctx.credentials.resolve(引用名)` 现取）；`auth` 是空凭据库加什么都答「没有」的环境查询。
  - `profiles` 里那一份 `ResolvedPiAiProviderProfile` 手拼：DSH 不导出 `resolveProfiles`，缺省值照抄 `config.ts:47-72`。pi 的提供方用 DSH 那份 pi-ai 的 `kimiCodingProvider()`，模型的 `provider` 改成 `forge-kimi`、`baseUrl` 改成配置的地址。
  - 不写任何请求头、不传 `identity`、不传 `prepareHeaders`。线上的 User-Agent 是 DSH 的适配器自己盖的。
  - 可选的「只旁观的 fetch」：经手拼的 pi 提供方加进 pi-ai 的请求选项，只读回应的状态码与 `retry-after`。
  - 出内容之前收到 `usage + finish{error}`：先扣下。明确的额度用尽且自动切换开着，就换当前号，在同一次 `stream()` 里再调一次（新 key、新内层实例）。别的失败原样交给 DSH，当前号不动；401 记一个「key 被拒」的标记。出内容之后一律原样交出。
  - 自动切换缺省关（`FORGE_KIMI_AUTO_SWITCH=1` 才开）。可选的「回放状态带 key 标识」缺省关，实验里开着看效果。
  - `selfCheck()`：载入自查，不联网。经一个罐头 fetch 跑一次完整的 `stream()`，看导出、手拼的 profile、块序列、线上的 user-agent。
- 选号是两把 key 的小池子，当前号存在 `$DSH_HOME/forge-kimi-dsh-probe/current.json`。不是 `core/selection.js`，没有冷却。

## 有什么

| 文件 | 是什么 |
|---|---|
| `probe/` | 探针插件 `@forge/kimi-dsh-pi-probe`，登记 `forge-kimi` |
| `load-none/`、`load-dsh-only/` | d-load 用的小包：什么 peer 都不写；peer 只写 DSH 的 pi 包 |
| `kd-lib.mjs` | 假上游（OpenAI Chat Completions 的 SSE；出内容前的 HTTP 错误可以是 JSON 或纯文字；200 之后出内容前在流里报错；出第一块后断开或报错；停住）、profile 补丁、环境变量、小工具。从 `../kpi-lib.mjs` 复制来改的 |
| `kd-load.mjs` | d-load |
| `kd-identity.mjs`（+`-peer`） | d-identity、d-key-per-request、d-models、d-builtin-untouched |
| `kd-switch.mjs` | d-failure-surface、d-switch-before-output、d-no-switch、d-auto-off（本模块的重试策略下），另有自带路由作对照 |
| `kd-pass.mjs` | d-pass-through（含回放状态与两轮之间换 key）、d-after-output、d-auto-off（0 次重试） |
| `kd-cancel.mjs` | d-cancel |
| `kd-contract.mjs` | d-contract：空闲看门狗、推理档位、DSH 的请求头挂钩、SDK 不重试 |
| `kd-load-plan.mjs`、`load-plan/` | 复核加的（2026-12-05 晚）：方案 3.1 的 `package.json` 写法（peer 写确切版本、标 optional），从嵌套的 `providers/kimi/dsh-pi.js` 用 `import(常量)` 载；另记 DSH 的入口与从它找到的安装根 |
| `kd-fetch-ua.mjs` | 复核加的：本模块读额度的那一读（`globalThis.fetch` 只给 `authorization`、`accept`）在 DSH 进程里线上带什么头 |
| `run-copy.sh` | 把本目录复制到 `~/.dsh` 以外再跑一个实验 |
| `extract-evidence.mjs` | 从运行目录取出小证据写到 `evidence/`（不带完整请求体与系统提示） |
| `evidence/` | 笔记引用的小证据；`runs.json` 是各次运行的总表 |

## 怎么跑

seams 沙箱把 `~/.dsh` 盖住了，只把 `~/.dsh/forge/seams` 挂回来，所以本目录要先复制出去。`run-copy.sh` 会做这一步：

```sh
cd ~/.dsh/forge-subscription/poc/kimi-pi/dsh
S=/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad/kimi-dsh-pi
sh run-copy.sh $S/copy-load     kd-load.mjs     --port 3230 --timeout 150
sh run-copy.sh $S/copy-identity kd-identity.mjs --port 3230 --timeout 260
sh run-copy.sh $S/copy-switch   kd-switch.mjs   --port 3230 --timeout 500
sh run-copy.sh $S/copy-pass     kd-pass.mjs     --port 3230 --timeout 260
sh run-copy.sh $S/copy-cancel   kd-cancel.mjs   --port 3230 --timeout 230
sh run-copy.sh $S/copy-contract kd-contract.mjs --port 3230 --timeout 230
node extract-evidence.mjs evidence <六个运行目录，按上面的顺序> [复跑的运行目录…]
# 复核加的两项（证据是直接从运行目录抄的 evidence/d-load-plan.json、d-fetch-ua.json，带运行名、命令、每条 check 与残留进程）
sh run-copy.sh $S/apply/copy-loadplan kd-load-plan.mjs --port 3230 --timeout 150
sh run-copy.sh $S/apply/copy-fetchua  kd-fetch-ua.mjs  --port 3233 --timeout 120
```

- 每次运行都是一个全新的临时 DSH home，在 bwrap 沙箱里，只有回环网络。DSH 不用主人的 profile。
- `--port` 只用 3230–3239。沙箱有自己的网络命名空间，里面另外用到 3231（假上游）和 3232（`kd-identity` 起的第二个 DSH），所以 `--port` 不能给这两个。
- 一个实验一次运行（每个实验的 `meta.profile.links` 都带着探针插件）。几次运行可以同时跑，各在各的沙箱里。
- `kd-switch` 要两分钟左右：有 6 段要等 DSH 自己退避重试 5 次。
- 实验改 profile 的地方：
  - 给 `llm-pi-ai` 配一条 `kimi-coding`，`baseURL` 指向假上游，`apiKeyEnv: KIMI_API_KEY`。`retryPolicy` 是 0 次，`kd-switch` 里换成本模块的策略，`kd-contract` 另设 `streamIdleTimeoutMs: 1500`。
  - 关掉 `session-title-llm`。
  - 链接探针插件。
- 环境变量：`KIMI_API_KEY`、`FORGE_KIMI_KEY_A`、`FORGE_KIMI_KEY_B`，都是假值。探针的开关：`FORGE_KIMI_RETRY`（`zero` / `module`）、`FORGE_KIMI_AUTO_SWITCH`、`FORGE_KIMI_IDLE_MS`。

## 2026-12-05 那一组运行

运行目录在 `/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad/seams/` 下，临时盘，可能被清掉，留底的是 `evidence/`。各次的结论、每条 check、残留进程见 `evidence/runs.json`。

复核加的两项（同日晚）：`kd-load-plan-20261205-200214-1538601` holds 4/4，`kd-fetch-ua-20261205-200214-1538600` holds 2/2，残留进程都是无；各自的 check 与证据在 `evidence/d-load-plan.json`、`evidence/d-fetch-ua.json`（不在 `runs.json` 里）。
