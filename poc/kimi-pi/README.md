# kimi-pi：Kimi key 路由经 pi 库发请求的接缝实验

2026-12-05。验证 `forge-kimi`（Kimi 的 key 池路由）能不能让 pi 库（`@earendil-works/pi-ai`）真正发请求：线上报 pi 自己的标识，每次请求由本模块选 key，出内容前额度用尽在同一次 `stream()` 里换 key 重发，出内容后照原样交给 DSH，停止能中止上游，DSH 自带的 `kimi-coding` 不受影响。结论与逐项证据在规划笔记 `sub/kimi-key-route-seams.md`（不在本仓库里）。

这里的东西都是探针，不是本模块的代码。不联网，不给 Kimi 或任何厂商发请求。key 都是编造的字符串。上游是实验在沙箱回环上起的假服务。

## 有什么

| 文件 | 是什么 |
|---|---|
| `probe/` | 探针插件 `@forge/kimi-pi-probe`，登记 `forge-kimi` 路由。`route.js` 是适配器：两把 key 的小池子，当前号存在 `$DSH_HOME/forge-kimi-probe/current.json`；先按 pi 的错误文字判断要不要换号，再在同一次 `stream()` 里重发。`translate.js` 把 DSH 0.2.3-alpha.2 的 `packages/llm/llm-pi-ai/src` 里 Kimi 用得到的那部分（MIT，Copyright (c) 2026 DeepSeek）移植成 JavaScript。`package.json` 故意不写任何 `peerDependencies`。 |
| `setup-own-copy.sh` | 从 DSH 的安装目录原样复制 pi-ai 1.6.0 和它在 Kimi 这条路上要用的 `openai`、`partial-json`、`@earendil-works/pi-telemetry`，放进 `probe/node_modules`，替代本模块将来自己装的 npm 依赖。另给 `load-both` 建一个符号链接。复制出来的东西 `.gitignore` 会忽略，不进仓库。 |
| `load-peer/`、`load-none/`、`load-both/`、`load-dshpkg/` | k-load 用的几个小包，分别是：只写 peer；peer 和自带的一份都没有；两样都有；用 DSH 的 pi 包。 |
| `kpi-lib.mjs` | 假上游（OpenAI Chat Completions 的 SSE，带 `reasoning_content`、`tool_calls`、Moonshot 式的 `choice.usage` 和顶层 `cached_tokens`；可以按 key 编排：正常回答、出内容前 HTTP 错误、出第一块内容后断开或在流里报错、停住不回），加上共用的 profile 补丁、环境变量和小工具。 |
| `kpi-identity.mjs`（+`-peer`） | k-identity、k-key-per-request、k-builtin-untouched |
| `kpi-load.mjs` | k-load |
| `kpi-switch.mjs` | k-switch-before-output（加上不该换号的两种、两把都用尽、自带路由作对照） |
| `kpi-pass.mjs` | k-pass-through、k-after-output。逐字段比之前，会话 id、时间、uuid、路由名与 DSH 写进 user 消息的取样时刻（「Time sampled while preparing turn …: …」）都换成占位（`kpi-lib.mjs` 的 `normalizeEvents`、`normalizeBody`）：取样时刻精确到秒，两条路由先后跑、跨了秒就会误报 |
| `kpi-cancel.mjs` | k-cancel |
| `kpi-multi.mjs`（+`-peer`） | k-multiprocess |
| `kpi-extra.mjs` | k-error-shapes：出内容前失败的另外三种样子（HTTP 200 之后、出内容前流里报额度；429 正文没有 `error` 外壳；429 纯文字），只跑 forge-kimi |
| `extract-evidence.mjs` | 从各次运行的结果目录里抽出小证据，写到 `evidence/` |
| `evidence/` | 笔记引用的小证据。`runs.json` 是各次运行的总表：命令、结论、每条 check、残留进程、主人 `~/.dsh` 的变动。不含完整请求体和系统提示。 |

## 怎么跑

seams 沙箱会把 `~/.dsh` 盖住（只把 `~/.dsh/forge/seams` 挂回来），所以本目录得先复制到 `~/.dsh` 以外的地方，DSH 才看得见。

```sh
cp -r ~/.dsh/forge-subscription/poc/kimi-pi <副本目录>
sh <副本目录>/setup-own-copy.sh
node ~/.dsh/forge/seams/run.mjs <副本目录>/kpi-identity.mjs --port 3230 --timeout 260
node ~/.dsh/forge/seams/run.mjs <副本目录>/kpi-load.mjs     --port 3230 --timeout 150
node ~/.dsh/forge/seams/run.mjs <副本目录>/kpi-switch.mjs   --port 3230 --timeout 260
node ~/.dsh/forge/seams/run.mjs <副本目录>/kpi-pass.mjs     --port 3230 --timeout 260
node ~/.dsh/forge/seams/run.mjs <副本目录>/kpi-cancel.mjs   --port 3230 --timeout 260
node ~/.dsh/forge/seams/run.mjs <副本目录>/kpi-multi.mjs    --port 3230 --timeout 260
node ~/.dsh/forge/seams/run.mjs <副本目录>/kpi-extra.mjs    --port 3230 --timeout 150
node <副本目录>/extract-evidence.mjs <输出目录> <七个运行目录，按上面的顺序；kpi-extra 那个可以不给>
```

- 每次运行都是一个全新的临时 DSH home，在 bwrap 沙箱里，只有回环网络。
- `--port` 是 DSH 网页用的端口。沙箱有自己的网络命名空间，里面另外用到 3231（假上游）和 3232（第二个 DSH 进程），所以 `--port` 不能给 3231，跑 `kpi-multi` 时也不能给 3232。
- 一个实验一次运行，不要把几个实验放进同一次：每个实验的 `meta.profile.links` 都带着探针插件，放在一起跑，runner 会把同一个链接建两次。
- 实验改动 profile 的地方有三处：
  - 给 `llm-pi-ai` 配一条 `kimi-coding` 路由，`baseURL` 指向假上游，`apiKeyEnv: KIMI_API_KEY`，`retryPolicy` 设成 `{ mode: 'normal', maxRetries: 0 }`；
  - 关掉 `session-title-llm`，免得标题请求打到同一条路由上；
  - 链接探针插件。
- 环境变量里放 `KIMI_API_KEY`、`FORGE_KIMI_KEY_A`、`FORGE_KIMI_KEY_B`，都是假值。

## 2026-12-05 那一组运行

七次都是 `holds`，残留进程为无，主人的 `~/.dsh` 里没有新文件。运行目录在会话临时目录 `/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad/seams/` 下：

- `kpi-identity-20261205-015624-1235477`
- `kpi-load-20261205-015630-1235544`
- `kpi-switch-20261205-015633-1235592`
- `kpi-pass-20261205-023931-1250451`（加了取样时刻占位之后；另两次 `-023916-1250321`、`-023920-1250380` 也是 holds）
- `kpi-cancel-20261205-015640-1235700`
- `kpi-multi-20261205-015658-1235840`
- `kpi-extra-20261205-023935-1250508`

`kpi-pass` 早先那次 `-015637-1235643` 也是 holds，但当时的比法没给取样时刻换占位；同样的比法在 `-021936-1242242` 那次跨了秒，A-destroy 一条误报不相同。

临时目录可能被清掉，留底的是 `evidence/`。

## 没有改 pi 库

两份调研报告都说不改库就够用，实验结果也是这样：探针用的是从 DSH 安装里原样复制的 1.6.0，和原件逐字节相同。所以这里没有补丁文件。
