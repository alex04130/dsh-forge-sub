# dsh-side：E5，桥在 DSH 一侧要依赖的五件事与同用户读取

2026-12-06。`forge-claude` 方案第 4.5 节的 E5：03 §8 的 V3（五件）与 V4，在接缝小样上用真 DSH（0.2.3-alpha.2）加脚本化的假模型跑。**这里不起 claude 二进制，不起 Agent SDK，不联网，不碰任何真账号**；令牌、账号目录里的 `.credentials.json`、`claude-resume-*` 里的副本全是编的，只在每次运行的临时目录里。

这里的东西都是探针，不是本模块的代码。

## 怎么跑

接缝小样的沙箱把主人的 DSH home 盖成空 tmpfs，所以 runner 先把本目录复制到 `--copy-root` 下，实验从副本跑。位置一律从参数或环境变量读（`E5_SEAMS_DIR`、`E5_COPY_ROOT`）。

```sh
node run.mjs e5-v3a.mjs --seams <接缝小样目录> --copy-root <临时目录> --port 3250 --timeout 900 --out <证据目录>
node run.mjs e5-v3a-maxtokens.mjs …   # 附加
node run.mjs e5-v3b.mjs …             # 会起第二个 DSH 进程，用 --port 的下一个端口
node run.mjs e5-v3c.mjs …             # 同上
node run.mjs e5-v3d.mjs …
node run.mjs e5-v3e.mjs …
node run.mjs e5-v4.mjs …              # 同上（第二进程以 DSH_PERMISSION_MODE=danger-full-access 起）
node v4-bwrap-repro.mjs --scratch <临时目录> --home-file <HOME 下一个普通文件> --out <证据目录>   # 宿主机上，不起 DSH
node extract-evidence.mjs evidence <各次 --out 下的运行目录> <v4-bwrap-repro 的 json>
```

- `--port` 只收 3250～3268（下一个端口留给第二个 DSH 进程）。每次运行有自己的网络命名空间，端口只在一次运行之内会撞。
- 一次运行一个实验，每次都是全新的临时 `DSH_HOME`。退出码：holds → 0，does-not-hold → 2，not-run → 1。
- runner 在接缝库的 `bwrapArgs` 后面追加遮盖：主人 HOME 下存在的 `.claude`、`.codex`、`.gemini`、`.config/anthropic` 盖成空 tmpfs，存在的 `.claude.json` 用 `/dev/null` 盖住（只看在不在，不读内容）。每个实验开头在沙箱里证明遮盖生效、公网地址连不上（`lib.mjs` 的 `proveIsolation`），结果在各运行的 `isolation.json`。
- 收尾查环境里带这次运行目录的进程（DSH 起的子进程都继承这个标记），有就杀掉并记下。

## 有什么

| 文件 | 是什么 |
|---|---|
| `run.mjs` | runner：副本、遮盖、起 DSH、收尾、去掉开发机布局的小证据 |
| `lib.mjs` | 共用：探针路由（每个请求记会话、purpose、发起者、那时读到的工作目录、signal 何时中止、消息指纹）、`proveIsolation` |
| `route-plugin/` | 夹具宿主插件 `@forge/e5-route`：会停住的路由 `e5-plug`，每次采样起一个 `sleep` 子进程扮 CLI，signal 中止时杀掉；`ctx.effect` 收尾关本实例的全部子进程；插件根 ctx 上记 `session/disposed`、`agent/disposed` 与 PTC 嵌套调用事件 |
| `e5-v3a.mjs` | V3a：200000 窗口、10/30/50 KB × 150 步的越线与尾部形状 |
| `e5-v3a-maxtokens.mjs` | 附加：目录报的 `defaultMaxTokens` 对压缩阈值的影响 |
| `e5-v3b.mjs`（+`-sig-child`） | V3b：各种提前结束是否中止 signal；插件重载；SIGTERM 时插件收尾与子进程 |
| `e5-v3c.mjs`（+`-sig-child`） | V3c：插件根 ctx 收不收得到 standard、ptc 与子代理会话的 `session/disposed` |
| `e5-v3d.mjs` | V3d：PTC 嵌套调用的 `tool/ptc-dispatch-start` 何时到达插件 |
| `e5-v3e.mjs` | V3e：`stream()` 里读会话工作目录 |
| `e5-v4.mjs`（+`-full-child`）、`v4-lib.mjs` | V4：同一 OS 用户的会话 bash 能读到什么（缺省沙箱与完全权限） |
| `v4-bwrap-repro.mjs` | V4 的另一半：宿主机上照 DSH 源码拼它的 bwrap 档案核读取（不起 DSH） |
| `extract-evidence.mjs` | 把各次运行的小证据收进 `evidence/`，写总表 `runs.json` |
| `evidence/` | 下文引用的证据（每次运行一个目录：`summary.json`、实验结果、实验写的 JSON） |

## 结果（2026-12-06 那一组运行，总表 `evidence/runs.json`）

| 项 | 结论 | 看到的 | 证据 |
|---|---|---|---|
| V3a | holds（量出来了；频率和 MB §4.2 的模拟有偏差） | 「对不上」全由压缩引起：裁剪碰了已交给模型的结果，或摘要；只裁了刚到、还没交过的结果那一步照样是只追加。150 步里对不上 10 KB 8 次（第 50 步起）、30 KB 21 次（第 18 步起）、50 KB 31 次（第 11 步起）；摘要三种都在第 96 步（模拟是第 70 步）；越线间隔从 24/14/9 步缩到 2 步。裁剪后尾部是工具结果（C-resume），摘要后尾部是 user（runtime-context 再 skill-catalog）。阈值 134464（读数最高 134443），第 1 步基础读数 10219（模拟按 2 万）。50 KB 的结果到模型时被 spill 截到约 50 KB | `e5-v3a-*/e5-v3a/v3a-*.json` |
| V3a 附加 | holds | 目录报 `defaultMaxTokens` 32000 → 阈值 102464，摘要提前到第 71 步、对不上 29 次；64000 → 阈值 70464；128000 → 自动压缩整个不跑（读数到 113646 也没有一次裁剪，源码里阈值配置错误只记一次警告就继续） | `e5-v3a-maxtokens-*/` |
| V3b | does-not-hold（插件重载那一条） | 人按停止 0.4 ms、熔断式 `cancel({kind:'hook'})` 0.2 ms、归档带 stopActivity 2.5 ms、父代理中断子代理（kind parent）1.0 ms，signal 都中止；`wait_agent` 10 秒等不到不中止子代理的采样；DSH 没有子代理超时，standard 预设里没有 `interrupt_agent` 工具。**插件重载不中止 signal**：Loader 行 update 后 2 ms 插件收尾跑了、子进程被关，但在途的流一直挂着，8 秒内这一轮不结束；之后旧适配器对象交出的回答 DSH 照收。收尾时让在途的流以 TRANSPORT 失败，DSH 约 570 ms 后重试、落到新实例、这一轮照常完成。SIGTERM：16 ms signal 中止（reason `disposed`），22 ms 每个会话的 `session/disposed` 到插件根，87 ms 插件 `ctx.effect` 收尾跑了并关掉闲着的子进程，129 ms DSH 退出码 0，不留子进程 | `e5-v3b-*/e5-v3b/v3b.json` |
| V3c | holds | 插件根（宿主层 Loader 行的 apply ctx）收得到：standard 与 ptc 里派的子代理（spawn、fork、PTC 程序里派的）在子代理一回合结束、驻留结束时立刻收到；顶层 standard、ptc 会话在 SIGTERM 时收到（约 21 ms）。顶层会话闲着、归档（不带 stopActivity）都不离开内存，没有这个事件 | `e5-v3c-*/e5-v3c/v3c.json` |
| V3d | holds | `tool/ptc-dispatch-start` 比工具体开始早 0.3～2 ms 到插件根，`tool/ptc-dispatch` 比工具体结束晚 1.5～2.6 ms；程序里的 `wait_agent` 在上一个嵌套调用结束后 3.75 ms 就有 start，10 秒后才 settle | `e5-v3d-*/e5-v3d/v3d.json` |
| V3e | holds | `stream()` 里经 `currentInitiator()` 读得到：建会话给的 cwd、两回合之间宿主搬过的目录、回合中途搬过的目录（下一步就是新的）、子代理与分叉子代理（父会话当前目录）、标题请求、自动压缩的摘要请求；不给 cwd 时是部署缺省（DSH 的启动目录）；当前目录被删后 DSH 退回原始项目目录、发一条 working-directory 通知。在回合之外调 `compactNow` 的那次摘要请求里没有发起者（`request.sessionId` 仍在） | `e5-v3e-*/e5-v3e/v3e.json` |
| V4 | holds（读得到的照实写） | 接缝小样里 DSH 选的后端是 Landlock（外层 bwrap 占了用户命名空间）：会话 bash 读不了另一个进程的 `/proc/<pid>/environ`（Permission denied），`cmdline` 读得到，账号目录里的 `.credentials.json`（access、refresh）与 `claude-resume-*` 副本读得到。完全权限：environ 里的 token 也读得到。宿主机上 DSH 的 bwrap 探测通过（主人日常的 DSH 会选 bwrap）：那个档案里看不见宿主上的别的进程（新 PID 命名空间），workspace-write 下 `/tmp` 被盖住、read-only 下看得见，HOME 下的文件读得到 | `e5-v4-*/e5-v4/v4.json`、`v4-bwrap-repro-*.json` |

隔离：每次运行都在沙箱里证明了遮盖生效（tmpfs 与 `/dev/null`）、`1.1.1.1:443` 与 `[2606:4700:4700::1111]:443` 连不上（ENETUNREACH）、DNS 解析不了、只有回环网卡；每次收尾残留进程都是无。`summary.json` 里「主人 DSH home 里比开跑时新的文件」数到的，是同一时间别的代理在仓库里改的文件（沙箱里那个目录是空 tmpfs，DSH 写不到）。

临时目录可能被清掉，留底的是 `evidence/`。
