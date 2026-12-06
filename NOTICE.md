# 出处

本仓库的代码以 MIT 许可证发布（见 `LICENSE`）。下面是写某些部分时参照过的开源项目。这里没有照搬它们的源文件；
列出来是为了说明协议细节（地址、请求头、字段名、流程）的来历。

## Grok 原生接入（`providers/grok/`）

- **Grok Build**（xai-org/grok-build，Apache-2.0）：设备码登录的参数、令牌刷新的做法、订阅代理的 Responses 请求格式与请求头，
  是读它的公开源码后用 JavaScript 重新写的。
- **OpenClaw**（openclaw/openclaw，MIT，Copyright (c) 2026 OpenClaw Foundation）：`extensions/xai/xai-oauth.ts` 的登录与刷新生命周期作对照。
- **Shunt**（pleaseai/shunt，Apache-2.0）：把 Grok 订阅做成独立 provider 的做法作对照。

读的版本：Grok Build 提交 `2bdd1d6`（版本 1.0.45；另与发行版 1.0.92 的二进制做过字符串层面的比对）；OpenClaw 提交 `367422ead353adf02720772660fc6b73d82573b8`（2026-11-26）；Shunt 提交 `3f9a2979c7752ee1ede6b00ca94e71ad254731ad`（0.66.0，2026-11-23）。逐项对照是规划期间的笔记，不在本仓库里。

## ChatGPT 原生接入（`providers/chatgpt/`、`providers/responses/`）

- **Codex CLI**（openai/codex，Apache-2.0）：常规登录（OAuth、设备码、换令牌、刷新、注销）、订阅后端 Responses 请求的格式与请求头、
  SSE 事件与错误码、额度响应头与 `wham/usage`、模型目录接口，是读它的公开源码后用 JavaScript 重新写的。
  内置的兜底模型目录（`providers/chatgpt/catalog.js` 的 `FALLBACK_MODELS`）取自它 0.172.0 版 `models-manager/models.json` 里的事实
  （模型名、显示名、说明、上下文窗口、档位、最低客户端版本、套餐名单）。
- **OpenCode**（anomalyco/opencode，MIT）、**OpenClaw**（openclaw/openclaw，MIT）、**Pi**（earendil-works/pi，MIT）：
  第三方用 Codex 客户端登录的做法（`localhost:1455` 回调、贴回、自己的 originator）、请求体与缓存头作对照。
- `providers/responses/` 是从本仓库自己的 `providers/grok/wire.js` 分叉出来的。

读的版本：Codex CLI 提交 `58cb1ccf8def3b8e93407352f3aa5b46d3e4a3d5`（main，2026-11-26；与 0.172.0 的 tag `rust-v0.172.0` @ `3d86e43b075adeba2193ec5c22ac92f55afd82e6` 逐文件对过）；OpenCode 提交 `82d8fc5bec961043e47b4d2d3fcd03667f40148a`；OpenClaw 提交 `9239eeb2df3779992fc6c2b8a4501c9ed79e98ae`；Pi 提交 `b0628601d7265f77597c21cfe3be352047214a40`（均为 2026-11-26）。逐项对照是规划期间的笔记，不在本仓库里。

## Kimi 号池的路由（`providers/kimi/`）

- **DeepSeek Harness**（deepseek-ai/deepseek-harness，MIT，Copyright (c) 2026 DeepSeek）：`forge-kimi` 的请求由它的 `@deepseek-ai/dsh-llm-pi-ai`（`PiAiAdapter`）发出，连同它带的 **pi-ai**（`@earendil-works/pi-ai`，earendil-works/pi，MIT，Copyright (c) 2026 Earendil Inc.）。两者都用 DSH 安装里的那一份，本仓库不带它们的副本。`providers/kimi/dsh-pi.js` 里手拼的配置，照 DSH 0.2.3-alpha.2 `packages/llm/llm-pi-ai/src/config.ts` 的几个缺省值（空闲超时与图片上限）写；Kimi 额度错误的认法是对着它的错误写法自己写的。

## 面板的画面

- 小人图片（`client/assets/`）与页面的样子来自仓库所有者自己的原型。
