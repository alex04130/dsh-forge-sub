# kimi-pi/real：第 12 步——本模块自己在真 DSH 里、对回环上的假上游

2026-12-06。`kimi-key-route-plan.md` 4.7 的第 12 步：接缝台子换成本模块的真代码（`providers/kimi/dsh-pi.js`、`providers/kimi/adapter.js`、`plugin.js`），连同按池复用的几项。结论与逐项证据在规划笔记 `sub/kimi-key-route-seams.md` 的「第 12 步：真模块（2026-12-06）」一节（不在本仓库里）。

这里的东西是实验，不是本模块的代码。

- 不联网，不给 Kimi 或任何厂商发请求。
- key 都是编造的字符串（`sk-kimi-FAKE-…`）。
- 上游是实验在沙箱回环上起的假服务。
- `../dsh/`、`../dsh-reuse/` 的探针没有改。

## 和探针不同的口径（4.7）

- **模块从提交来。** `run-real.sh` 用 `git archive HEAD` 把本模块解到 `~/.dsh` 以外的副本（`<副本>/module`），以 `link:` 装进测试 profile（连同它的 `cordis.patch.yml`）。不跑 `npm install`：两个包是可选的 peer，由 DSH 的 peer 拦截交给 DSH 安装里那一份。
- **key。** 编的 key 放进沙箱里 DSH 的进程环境，名字就是本模块的引用名 `KIMI_CODING_API_KEY`（A）、`KIMI_CODING_API_KEY_2`（B）。DSH 自带 `kimi-coding` 照旧用 `KIMI_API_KEY`，`baseURL` 指回环。
- **上游。** 实验在 DSH 进程里包一层 `globalThis.fetch`，把 `https://api.kimi.com/coding/v1/` 开头的请求改指 `http://127.0.0.1:3231/coding/v1/`，别的原样放过（`real-lib.mjs` 的 `installRedirect`，只改地址、`init` 原样转交）。本模块读额度（`GET /coding/v1/usages`）也经它，假上游用本模块夹具里那一份回答。
- **重试策略。** 真模块的 `RETRY_POLICY` 是固定的（5 次）。`kimi-coding` 的路由设置配成同样的策略，两边在同一个策略下比。
- **会话标题。** 除 `kd-title` 外都关掉 `session-title-llm`。
- **控制与读状态。** 都经 `ctx.forgeSubscription`：
  - 每个实验开头 `inventory()`，再 `setCurrent(A)`；
  - 之后用 `setAutoSwitch`、`currentAccount`、`clearCooldown`、`credentialsSet`、`refresh`、`describe`（拒绝计数在 `describe()` 的告警里）。
  - 切号记录读沙箱临时 home 里本模块的 `accounts.json`。
- **要碰内层里面的几项。** 真模块不给实验开口子。实验自己 import 副本里的 `providers/kimi/dsh-pi.js`，另建 `DshPiInner`（池名 `kimi/p2`、`kimi/p3`）：
  - `PiAiAdapter` 给 DSH 那一份的一个子类（`real-lib.mjs` 的 `recordingSubclass`）：记下 `this` 与构造参数，钩子缺省为空，空着时与基类一样；
  - 「别人家的帧」：子类 `stream()` 的钩子（上下文已开、key 还没交）、子类 `resolveModel` 兑现后的钩子（目录上下文），或包在 `globalThis.fetch` 外的那一层（旁观 fetch 放行之后）取 `AsyncLocalStorage.snapshot()`。
- **实例普查。** 正式内层的 `stats()` 不交出来，「一个池一个实例」用 `v8.queryObjects(PiAiAdapter)` 数进程里活着的实例（会先做一次完整 GC）。一定义子类，子类的原型也会被数进去，所以普查都在建实验自建池之前做。

## 有什么

| 文件 | 是什么 |
|---|---|
| `real-lib.mjs` | 假上游（SSE、HTTP 错误、流里报错、出第一块后断或报错、停住、出第一块后等放行、照失败夹具回、读额度）、改指回环、拍帧与按标签注错、各种「别的异步上下文」、本模块的控制面、实验自建池、记录子类、实例普查 |
| `kd-load.mjs` | kd-load、kd-fetch-ua、载入自查在 DSH 里的结论 |
| `kd-identity.mjs`（+`-peer`） | kd-identity、kd-key-per-request、kd-models、kd-builtin-untouched（第二个 DSH 不装本模块） |
| `kd-switch.mjs` | kd-switch 的七行（开着七种额度、关着、两把都用尽、不是额度、401 之后、读数显示用尽），连同与 `kimi-coding` 的对照 |
| `kd-pass.mjs` | kd-pass（R1）、kd-after-output、kd-reuse-pass |
| `kd-cancel.mjs` | kd-cancel（C1–C4）、kd-reuse-cancel（R1–R3） |
| `kd-contract.mjs`、`kd-watchdog.mjs` | kd-contract：推理档位、请求头挂钩、SDK 不重试；空闲看门狗（DSH 缺省 300 秒，四个会话同时等一次） |
| `kd-inner-contract.mjs` | 端口契约（副本里的 `tests/contracts/kimi-inner.contract.js`）对 `loadDshPi({ baseUrl: 回环 })` 给的真内层 |
| `kd-new.mjs`、`kd-unload-nosession.mjs` | kd-images；kd-unload 与它的对照（没有会话在 forge-kimi 上跑过） |
| `kd-title.mjs` | kd-title（不关会话标题） |
| `kd-multiprocess.mjs`（+`-peer`） | kd-multiprocess（同一个 DSH_HOME 两个进程，记下已知缺口） |
| `kd-reuse-one.mjs`、`kd-reuse-refusals.mjs`、`kd-reuse-concurrent.mjs`、`kd-reuse-switch.mjs`、`kd-reuse-gap.mjs`、`kd-reuse-gen.mjs`、`kd-reuse-wiring.mjs`、`kd-reuse-chaos.mjs` | 按池复用的几项（4.7 下表），连同破坏复核的 W、S 对真代码 |
| `standalone.mjs`、`standalone.sh` | kd-reuse-standalone：不起 DSH，cold、stale（破坏复核的 stale）、pump、mem，与探针那份 `gen-standalone.mjs` 重跑，两种 ALS 实现各一遍 |
| `run-real.sh` | 解出副本、复制本目录，再用 seams 的 runner 跑一个实验 |
| `extract-evidence.mjs` | 从运行目录取证据写到 `evidence/`（不带请求体全文与系统提示，路径换成占位） |
| `evidence/` | 笔记引用的证据；`runs.json` 是各次运行的总表（运行名、副本的提交、结论、check 数、残留进程） |

## 怎么跑

```sh
cd ~/.dsh/forge-subscription/poc/kimi-pi/real
S=<会话临时目录>/kimi-build3          # 副本与运行目录都在这下面，不在 ~/.dsh 下
sh run-real.sh $S/copy-load       kd-load.mjs            --port 3230 --timeout 150
sh run-real.sh $S/copy-identity   kd-identity.mjs        --port 3233 --timeout 260
sh run-real.sh $S/copy-switch     kd-switch.mjs          --port 3230 --timeout 600   # 约 2 分钟（DSH 退避重试、等 30 秒）
sh run-real.sh $S/copy-watchdog   kd-watchdog.mjs        --port 3235 --timeout 600   # 约 5 分钟（看门狗 300 秒）
sh run-real.sh $S/copy-concurrent kd-reuse-concurrent.mjs --port 3236 --timeout 600
sh run-real.sh $S/copy-chaos      kd-reuse-chaos.mjs     --port 3238 --timeout 420
# 其余照同样的写法，各给一个端口
sh standalone.sh $S/standalone                            # 约 5 分钟
node extract-evidence.mjs evidence <各次运行目录…> --standalone $S/standalone
```

- **端口。**
  - 只用 3230–3249。
  - 3231（假上游）与 3232（`kd-identity`、`kd-multiprocess` 起的第二个 DSH）在沙箱自己的网络命名空间里另有用处，不能给 `--port`。
  - 同一时刻最多三个运行，各给一个端口。
- **环境。**
  - `SEAMS_RUN`：seams 的 `run.mjs`，缺省 `$HOME/.dsh/forge/seams/run.mjs`。
  - `SEAMS_SCRATCH_ROOT`：运行目录的根，缺省 `<副本目录>/../seams`。
- **沙箱。** 每次运行都是一个全新的临时 DSH home，在 bwrap 沙箱里，只有回环网络。DSH 不用主人的 profile。seams 把主人的用户目录只读挂进沙箱、只盖住 `~/.dsh`；每个实验的 `meta.sandbox` 再把主人的厂商 CLI 目录（`~/.claude`、`~/.codex`、`~/.gemini`、`~/.local/bin`、`~/node_modules` 与 Claude Code 的几个缓存目录，`real-lib.mjs` 的 `OWNER_COVERS`）各盖一层空 tmpfs，本模块在沙箱里盘点官方 runtime 时什么也看不见、起不了主人的 agy 与 Claude Code。Forge 的 seams 后来自己把用户目录顶层的隐藏条目每次都盖住（目录用空 tmpfs，`~/.claude.json` 这样的文件用 `/dev/null`），`OWNER_COVERS` 是在它之上多盖的一层（`~/node_modules` 不是隐藏条目，仍靠这一层）。kd-load 在 DSH 进程里核对这几层是空 tmpfs 或不存在、盘点里没有 claude、agy 的账号。
- **standalone。** `standalone.sh` 不起 DSH。它从 `command -v dsh` 找到 DSH 的安装根，把两个包按安装路径 import。

## 2026-12-06 那一组运行

运行目录在会话临时目录 `kimi-build3/seams/` 下，临时盘，可能被清掉；留底的是 `evidence/`。各次的结论、每条 check、残留进程见 `evidence/runs.json`。

**2026-12-06 晚，评审修完之后重跑了一遍，`evidence/` 换成了那一组。** 评审的修正（0308871…3d5a282）改到了这 20 项都经过的代码（`providers/kimi/adapter.js`、`providers/kimi/dsh-pi.js`、`host/key-pool.js`、`core/selection.js`、`plugin.js`），所以对 3d5a282 的副本把 20 项与 standalone 全部重跑，用本目录的 `extract-evidence.mjs` 取证据（运行目录跑完已删）。

- 和 d8ee253 那一组一样：113 个文件、文件名一一对应；20 项都是 holds，每项的 check 数相同；残留进程都是无。
- 不同的只有这几类：
  - 额度用尽交给 DSH 的消息改用面板上的叫法（79b6abb），例如关着时是「「主动换号」关着，不换别的 key：在「订阅与余额」的 Kimi 页换当前 key，或打开「主动换号」」，旧的一组是「自动切换关着……或打开自动切换」；
  - 运行名、副本的提交、时刻、会话 id、毫秒数；
  - 乱序、竞态那几项每次跑都不一样的次序与计数（例如 kd-reuse-chaos 的非空验 715 → 699 次，kd-reuse-gap 的切号 2 → 1 条：那一次两个 `setCurrent` 落地的先后不同）；
  - 命令里副本的路径（仍是 `<scratch>` 占位，下面多一层目录）。
- d8ee253 那一组在 48a8f55 的历史里。

**2026-12-06 夜，评审剩下的几件修完之后又重跑了一遍，`evidence/` 换成了这一组。** 这几件（ea38f1d…f4579da）改到了 `providers/kimi/dsh-pi.js`（上下文序号前带 c）、`providers/kimi/adapter.js`、`plugin.js`、`host/service.js`，沙箱多盖了主人的厂商 CLI 目录（eefa944），所以对 f4579da 的副本把 20 项与 standalone 全部重跑（三条道、端口 3230、3233、3234，同一时刻最多三个），照旧用本目录的 `extract-evidence.mjs` 取证据（运行目录跑完已删）。

- 和 3d5a282 那一组一样：113 个文件、文件名一一对应；20 项都是 holds；除 kd-load 外每项的 check 数相同；残留进程都是无。
- 不只是时刻的不同：
  - kd-load 多一条 check（7 → 8）：沙箱里主人的厂商 CLI 目录是空 tmpfs 或不存在、盘点里没有 claude、agy 的账号；`kd-load--kd-load.json` 多了 `ownerCovers`、`runtimeAccounts` 两项；
  - 内层拒绝的消息里上下文写成 `kimi/<池>#c<n>`（原来是 `#<n>`，22bcacc），见 kd-reuse-refusals、kd-reuse-chaos 的 E 段与 standalone 的 pump、stale；
  - kd-identity 记下的旁观 fetch 那一行在 `dsh-pi.js` 里从第 530 行挪到第 539 行（上面加了注释）。
- 只是时刻、次序与竞态的不同：运行名、副本的提交、时刻、会话 id、端口、毫秒数；kd-reuse-chaos 的非空验 699 → 692 次，E 段 body-error 结局 error、stop 各几次的分布；kd-reuse-chaos 用时 330 秒 → 31 秒，因为这一次随机抽到的组合里没有「上游挂住、又不取消」的，不用等 DSH 300 秒的空闲看门狗（上一组有 4 次 `TIMEOUT`）。
- 3d5a282 那一组在 f4579da 的历史里。
