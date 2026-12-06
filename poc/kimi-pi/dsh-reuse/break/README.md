# dsh-reuse/break：独立核查「一个池一个内层实例」（试着弄坏它）

2026-12-06。对象是上一级目录的变体（`../probe/inner.js` 的 `createPoolInner`、`../probe/route.js`）和它的笔记 `sub/kimi-inner-reuse.md`。变体的文件一个字没改。要改动的地方都放在 `hardened/` 这个副本里。

- 不联网，不给 Kimi 或任何厂商发请求。key 都是编的（`sk-kimi-FAKE-…`）。上游是回环上的假服务。
- DSH 只在 seams 沙箱里跑，用的端口：DSH 3245、3247、3248；沙箱自己网络命名空间里的假上游 3246；独立 Node 段的假上游 3247；重跑原实验时的假上游 3249。
- 真实额度花费：零。

## 怎么跑

seams 沙箱把 `~/.dsh` 盖住了，所以先把整个 `dsh-reuse` 复制出去再跑：

```sh
cd ~/.dsh/forge-subscription/poc/kimi-pi/dsh-reuse
S=/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad/kimi-reuse/brk
sh break/run-break.sh $S/copy-chaos    kb-chaos.mjs           --port 3245 --timeout 420
sh break/run-break.sh $S/copy-bypass   kb-bypass.mjs          --port 3247 --timeout 200
sh break/run-break.sh $S/copy-switch   kb-switch.mjs          --port 3248 --timeout 200
sh break/run-break.sh $S/copy-chaos-h  kb-chaos-hardened.mjs  --port 3245 --timeout 420
sh break/run-break.sh $S/copy-bypass-h kb-bypass-hardened.mjs --port 3247 --timeout 200
sh break/run-break.sh $S/copy-switch-h kb-switch-hardened.mjs --port 3248 --timeout 200
sh break/kb-standalone.sh $S/standalone      # 独立 Node 段，bwrap 只有回环，约 1 分钟
node break/extract.mjs <六个运行目录> --rerun <原实验重跑的六个运行目录> --rerun-hardened <对收紧版重跑的六个> --standalone $S/standalone --rerun-mem <mem-run 副本>
```

- 同一时刻最多三个 seams 运行，各给一个端口。
- `*-hardened.mjs` 用的是同一个 `run`，只是 profile 里 link 到 `break/hardened`。`kb-bypass-hardened` 另带 `KB_HARDENED=1`，期望从「打破」变成「被拒」。
- 原来的 `kr-*` 重跑法：在一个 scratch 副本里，把 `kr-lib.mjs` 的 `UPSTREAM_PORT` 改成 3249，再用 seams 的 runner 跑。对收紧版重跑，再把 `PROBE_DIR` 指到 `break/hardened`。
- `mem-run.sh` 重跑时要带 `FORGE_KIMI_PROBE_BASE_URL=http://127.0.0.1:3249/coding/v1`。原因是 `route.js` 没有这个变量时会写死 3241；第一次重跑忘了带，作废了。

## 有什么

| 文件 | 是什么 |
|---|---|
| `kb-lib.mjs` | 假上游，每个请求一个独一无二的 `retry-after`（200 也带），所以记下的观察是谁的一眼就能看出来；另有上下文普查、「别人家的帧」、诱饵上下文和各种调用方式 |
| `kb-chaos.mjs` | A 外层从别人家的帧里推；B 取消与上游乱来、中途换快照；D 目录风暴、换当前号、换 key 的值；E 回调里抛错；F 真会话的回合从别人家的帧里发起；最后一项是非空验 |
| `kb-switch.mjs` | 换号空隙里同时来新请求、翻号、取消；abort 的时刻扫一遍；listModels 同时跑 |
| `kb-bypass.mjs` | W：写错的外层碰上环境里另一个活请求的上下文；G4：只包第一次 `next()`；S：`streamIn` 同步抛错 |
| `kb-standalone.mjs`、`kb-standalone.sh` | cold 冷启动并发；stale 被遗弃的请求加 keep-alive 旧帧；pump 假想的共用泵、同一把 key；suite 收紧版的回归 |
| `hardened/` | `probe/` 的副本。只有 `inner.js` 按 H1–H4 收紧了，其余是原样副本 |
| `run-break.sh`、`extract.mjs` | 复制后跑一个实验；取证据 |
| `evidence/` | 各次运行的 checks 与小证据。`index.json` 是总表，里面有原实验重跑的计数 |

## 结果（2026-12-06 这一组）

接线正确的变体，用任何交错都没能让一个请求带上别人的 key、记下别人的观察，或者不带上下文到达上游。笔记里有三处说法过头了，收紧版把它们都堵上了。

- **原实验重跑一次，与笔记相同**：
  - 六个 seams 实验 59/59（20/13/5/6/8/7）。每个计数都和 `../evidence/*final-stats.json` 一致：kr-one 18 = 11 + 7、fetch 12 次里 4 次被拒；kr-concurrent 362/32；kr-switch 70；kr-cancel 16；kr-pass 6。
  - `gen-standalone` 两种 ALS 实现的结果，与笔记的逐字相同。
  - `mem.mjs` 空闲后的堆：22.75 / 23.43 / 22.87 MB；还活着的上下文 0 / — / 1。同时那一段还活着的上下文 2486 和 2487（笔记是 2537 和 2488）。
- **没弄坏（变体、收紧版都成立）**：kb-chaos 12/12、kb-switch 3/3、cold（两种 ALS 实现）。
  - 调 `next()` 的那一刻，本池环境里是「别人家开着、带别的 key」的上下文，共 449 次。
- **弄坏了 1：两道关不独立**（kb-bypass W，变体 8/8）。
  - 外层写错，没进上下文；第一次 `next()` 又落在本池另一个活请求 Y 的帧里。同步、定时器、微任务、`setImmediate`、分离 promise、EventEmitter、worker 消息，七种方式都一样。
  - 结果：X 选的是 A，上游收到 Y 的 B；`resolveApiKey` 与 fetch 都放行；X 的观察记到了 Y 的记录上。
  - 唯一的信号是 `resolveRepeatInContext` 计数涨了 7，请求照样发出去了。
  - 收紧版七种都抛 `NOT_IN_OWN_STEP`，上游 0 个。
- **弄坏了 2：被遗弃的请求留下带 key 的活帧**（stale）。
  - 消费方不 `return()` 就走了，上下文一直开着、key 还在。
  - 它建的 keep-alive 连接被之后的请求复用。undici 处理后来请求 B 的 `request:headers` 与 `request:trailers` 时，环境里是这个旧上下文。
  - 在那个环境里，DSH 的 `resolveApiKey` 交出 A，旁观 fetch 放行带 A 的请求，上游收到了。
  - 现在 DSH、pi-ai、SDK 里没有代码会在那里调我们的回调。这一步是实验代码放进去的，用来说明两道关在这里挡不住。
  - 收紧版：key 在放行后就清掉了，`NOT_IN_OWN_STEP`，上游 0 个。
- **弄坏了 3：同一把 key 的串观察，key 核对看不出**（pump，假想的提供方）。
  - R2 的请求在 R1 的上下文里发出。R1 成功了，它的记录最后却是 R2 的 429 / `retry-after` 8002；R2 的记录是空的。
  - 一把 key 不同的 R3 被 `KEY_MISMATCH` 拦住。笔记说「共用的客户端或泵会被 KEY_MISMATCH 拦」，只在 key 不同时成立。
  - 收紧版：`DUPLICATE_FETCH`。
- **I4 漏洞**（kb-bypass S）：`streamIn` 同步抛错时（这次是 `profiles()` 抛），外层的 try/finally 还没进去，上下文开着、key 还在。收紧版就地关掉。
- **收紧版回归**：kr-concurrent、kr-switch、kr-cancel、kr-pass 照样成立。kr-one 的 L7、kr-gen 的 G3/G4/G5 不经 `streamIn` 直接进内层，现在被拒（`NOT_IN_OWN_STEP`，上游 0 个）：这正是 H1 要的。

## 收紧（`hardened/inner.js`）

- **H1**：`resolveApiKey` 只在「这个上下文自己的包装步」里被同步调用时才交出 key。具体做法是 `streamIn` 的 `next`、`return`、`throw` 在 `als.run` 里把 `inStep` 加一，同步部分跑完再减一。依据是 DSH 0.2.3 在 `adapter.ts:436` 之前没有 `await`。
- **H2**：一个 stream 上下文只交一次 key。第二次抛 `KEY_ALREADY_ISSUED`，不再只是计数。
- **H3**：一个 stream 上下文只放行一次上游请求，放行后马上把 key 从上下文里清掉。之后再来的请求抛 `DUPLICATE_FETCH`。
- **H4**：`streamIn` 同步抛错时就地关上下文。
