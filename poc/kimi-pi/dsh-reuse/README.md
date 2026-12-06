# kimi-pi/dsh-reuse：一个 key 池一个内层 DSH pi 适配器（建一次、复用）的接缝实验

2026-12-05。`../dsh/` 的探针每次尝试 new 一个 DSH 的 `PiAiAdapter`。主人问：「每次请求新建一个 DSH 自带的 pi 适配器 能不能按照key池，有几个池创建几个？然后复用？」（`sub/owner-decisions.md` 2026-12-05「内层适配器按号池建、复用」）。这里是那个做法的探针和实验：每个池一个内层实例，第一次用到时建，之后所有请求、所有 key 都用它；「这次请求选的 key」与「这次的观察」经 `AsyncLocalStorage` 跟着请求走。结论与逐项证据在规划笔记 `sub/kimi-inner-reuse.md`（不在本仓库里）。

这里的东西都是探针，不是本模块的代码。不联网，不给 Kimi 或任何厂商发请求。key 都是编造的字符串（`sk-kimi-FAKE-…`）。上游是实验在回环上起的假服务。`../dsh/` 没有改。

## 做法（探针 `probe/`）

- `probe/inner.js`：一个池的内层（`createPoolInner`）。每池一个 `AsyncLocalStorage`、一个懒建的 `PiAiAdapter`。外层只经两个口子碰内层：
  - `streamIn(上下文, 请求)`：内层 `stream()` 本身和它的每一次 `next()` / `return()` / `throw()` 都在 `als.run(上下文, …)` 里调；
  - `enter(上下文, fn)`：`listModels` / `resolveModel` / `imageRequestTarget` 在「目录」上下文里调。
- 不变式（文件头写着）：
  - I1：一个内层迭代器只属于一个请求上下文，每一步都在它里面进；
  - I2：`resolveApiKey` 只从当前上下文取 key，没有、不对、已结束、没值一律抛错，永不返回 `undefined`；
  - I3：旁观 fetch 只记进当前上下文，没有上下文、已结束、不是请求上下文、`authorization` 不是上下文的 key（只读不改）都拒绝发出；
  - I4：一次尝试结束就把上下文标成已结束、清掉里面的 key。
- `selfCheckInvariant()`：载入自查，不联网。用罐头 fetch 跑四段：上下文里一次完整 `stream()`；上下文外发不出；两个上下文并发各拿各的 key 与观察；目录上下文列模型、上下文外抛错。
- `probe/route.js`：照 `../dsh/probe/route.js`。差别：
  - 每个池一条路由（`FORGE_KIMI_POOLS`，缺省 `forge-kimi=A,B,M`；M 的引用名没有值）；
  - key 的值每次尝试经 DSH 的凭据服务现取，放进这次的上下文；
  - 并发换号时，后到的请求跟上别人已换好的号（`switchFrom` 的 `follow`）；
  - `FORGE_KIMI_INNER=per-request` 退回每次尝试 new 一个（只给对照用）。
- 选号仍是每池一个小文件，不是 `core/selection.js`。实验可以用 `configure({ chooseKey })` 按请求指定 key。

## 有什么

| 文件 | 是什么 |
|---|---|
| `probe/` | 探针插件 `@forge/kimi-dsh-pi-reuse-probe`（`inner.js` 池内层与自查，`route.js` 路由，`plugin.js` 宿主入口） |
| `kr-lib.mjs` | 假上游与小工具，从 `../dsh/kd-lib.mjs` 复制来改。改了这些：端口 3241；多几把 key；认请求里的 `tag=… want=…`；「等齐了再乱序回」；「出第一块后等放行」；到达就唤醒等待者；多会话小工具 |
| `kr-one.mjs` | r-one-instance、r-catalog、r-context-lost，外加载入自查在 DSH 里跑一遍 |
| `kr-concurrent.mjs` | r-concurrent-keys（会话 N=2/8/32；llm 服务 N=8/32/128；适配器跨两池 N=64）、r-observation |
| `kr-switch.mjs` | r-switch（一个、十个会话同时、llm 服务 32 个） |
| `kr-cancel.mjs` | r-cancel |
| `kr-pass.mjs` | r-pass（同 `../dsh/kd-pass.mjs` 的 P、R1 段） |
| `kr-gen.mjs` | r-generators 在 DSH 里的那一半 |
| `gen-standalone.mjs` | r-generators 的独立脚本（不经 DSH） |
| `mem.mjs`、`mem-run.sh` | r-memory（独立 Node 进程，`--expose-gc`，在 bwrap 里只有回环） |
| `retainers.mjs` | 从堆快照找「还活着的上下文是被谁拉住的」 |
| `run-copy.sh` | 把本目录复制到 `~/.dsh` 以外，再用 seams 的 runner 跑一个实验 |
| `extract-evidence.mjs` | 从运行目录取小证据写到 `evidence/`（不带请求体与会话事件全文，路径换成占位） |
| `evidence/` | 笔记引用的证据；`runs.json` 是各次运行的总表 |

## 怎么跑

seams 沙箱把 `~/.dsh` 盖住了，只把 `~/.dsh/forge/seams` 挂回来，所以本目录要先复制出去：

```sh
cd ~/.dsh/forge-subscription/poc/kimi-pi/dsh-reuse
S=/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad/kimi-reuse
sh run-copy.sh $S/final-copy-one        kr-one.mjs        --port 3240 --timeout 240
sh run-copy.sh $S/final-copy-concurrent kr-concurrent.mjs --port 3242 --timeout 420
sh run-copy.sh $S/final-copy-switch     kr-switch.mjs     --port 3243 --timeout 300
sh run-copy.sh $S/final-copy-cancel     kr-cancel.mjs     --port 3244 --timeout 240
sh run-copy.sh $S/final-copy-pass       kr-pass.mjs       --port 3245 --timeout 200
sh run-copy.sh $S/final-copy-gen        kr-gen.mjs        --port 3246 --timeout 180
sh mem-run.sh $S/final-mem 3000          # r-memory 与独立的 r-generators，约 2 分钟
node extract-evidence.mjs evidence --mem $S/final-mem <六个运行目录>
```

- 每次运行都是一个全新的临时 DSH home，在 bwrap 沙箱里，只有回环网络。不用主人的 profile。
- 本组端口只用 3240–3249。`--port` 不能给 3241：假上游在沙箱里用它。几次运行可以同时跑，各在各的沙箱里，各给一个端口。
- `mem-run.sh` 不起 DSH。它把 DSH 安装里的 `@deepseek-ai/dsh-llm-pi-ai` 与 `@earendil-works/pi-ai` 软链进副本目录，在 `bwrap --unshare-net` 里跑：
  - 独立的 r-generators 跑两遍：Node 缺省的 AsyncContextFrame 与 `--no-async-context-frame`；
  - r-memory 跑三遍：pool、per-request，以及 `--no-async-context-frame` 下的 pool；
  - 再从堆快照找引用链。
- 环境变量：`KIMI_API_KEY`、`FORGE_KIMI_KEY_A`…`_D`，都是假值。探针的开关：`FORGE_KIMI_RETRY`、`FORGE_KIMI_AUTO_SWITCH`、`FORGE_KIMI_INNER`、`FORGE_KIMI_POOLS`、`FORGE_KIMI_IDLE_MS`。

## 2026-12-05 那一组运行

运行目录在 `/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad/seams/kr-*-20261205-203646-*` 与 `…/scratchpad/kimi-reuse/final-mem/`，临时盘，可能被清掉，留底的是 `evidence/`。六个实验 59 条 check 全过，见 `evidence/runs.json`。
