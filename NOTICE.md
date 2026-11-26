# 出处

本仓库的代码以 MIT 许可证发布（见 `LICENSE`）。下面是写某些部分时参照过的开源项目。这里没有照搬它们的源文件；
列出来是为了说明协议细节（地址、请求头、字段名、流程）的来历。

## Grok 原生接入（`providers/grok/`）

- **Grok Build**（xai-org/grok-build，Apache-2.0）：设备码登录的参数、令牌刷新的做法、订阅代理的 Responses 请求格式与请求头，
  是读它的公开源码后用 JavaScript 重新写的。
- **OpenClaw**（openclaw/openclaw，MIT，Copyright (c) 2026 OpenClaw Foundation）：`extensions/xai/xai-oauth.ts` 的登录与刷新生命周期作对照。
- **Shunt**（pleaseai/shunt，Apache-2.0）：把 Grok 订阅做成独立 provider 的做法作对照。

逐项对照与各自的提交号见 `docs/reference/grok-build-wire.md`、`grok-reference-implementations.md`、`grok-four-way-comparison.md`。

## 面板的画面

- 小人图片（`client/assets/`）与页面的样子来自仓库所有者自己的原型。
