# US2：面板台子换到 React 19.3.1（react、react-dom ^19.3.1）

## 1. React 18.3.1，产品与台子都没改：全过
场景 112 个，导出的状态 318 份，断言 2365 条，未通过 0 条。

## 2. React 19.3.1，台子包上 [data-slot-item] 行根、按宿主取条目的根；产品没改（inert: dialog !== null ? '' : undefined）：inert 断言红
未过：02-full / 主页-两小时后
    渲染期间有输出：console.error: Received an empty string for a boolean attribute `%s`. This will treat the attribute as if it were false. Either pass `false` to silence this warning, or pass `true` if you 
未过：07-login-device-成功 / (开始)
    弹窗开着时后面的页面不接收焦点（inert），弹窗自己不在其中
未过：07-login-device-失败 / (开始)
    弹窗开着时后面的页面不接收焦点（inert），弹窗自己不在其中
未过：07-login-device-取消 / (开始)
    弹窗开着时后面的页面不接收焦点（inert），弹窗自己不在其中
未过：07-login-device-过期 / (开始)
    弹窗开着时后面的页面不接收焦点（inert），弹窗自己不在其中
未过：07-login-browser-成功 / (开始)
    弹窗开着时后面的页面不接收焦点（inert），弹窗自己不在其中
未过：07-login-browser-失败 / (开始)
    弹窗开着时后面的页面不接收焦点（inert），弹窗自己不在其中
未过：07-login-browser-取消 / (开始)
    弹窗开着时后面的页面不接收焦点（inert），弹窗自己不在其中
未过：07-login-browser-过期 / (开始)
    弹窗开着时后面的页面不接收焦点（inert），弹窗自己不在其中
未过：07-login-oauth-成功 / (开始)
    弹窗开着时后面的页面不接收焦点（inert），弹窗自己不在其中
未过：07-login-oauth-失败 / (开始)
    弹窗开着时后面的页面不接收焦点（inert），弹窗自己不在其中
未过：07-login-oauth-取消 / (开始)
    弹窗开着时后面的页面不接收焦点（inert），弹窗自己不在其中
未过：07-login-oauth-过期 / (开始)
    弹窗开着时后面的页面不接收焦点（inert），弹窗自己不在其中
场景 112 个，导出的状态 318 份，断言 2366 条，未通过 13 条。

## 3. 同上，产品改成 inert: dialog !== null ? 'inert' : undefined：全过
场景 112 个，导出的状态 318 份，断言 2366 条，未通过 0 条。

## 4. 单行改坏（各跑一次，跑完改回）
- rules.mjs 的 checkOverlay 不按行根取根（root = overlay.firstElementChild）：
     70     浮动层的根元素不是恰好一个 .fsub-root
场景 112 个，导出的状态 318 份，断言 2366 条，未通过 70 条。
- env.mjs 不包行根（条目直接挂在出口下，即 0.2 的样子）：只有行根那一条红，其余取根的检查照样过
未过：12-float-page / 进订阅页之前
    浮动层不画时宿主给条目的 [data-slot-item] 行根还在（台子照 DSH 0.3 的 list slot 包这一层）
场景 112 个，导出的状态 318 份，断言 2366 条，未通过 1 条。

## 5. 真 DSH 页面（整机台子 d03-panels，--browser）
- 新二进制（0.3.0-rc.3）、产品已改：12/12 过；弹窗开着时 .fsub-scroll 的 inert 属性是 ""（React 19 把非空字符串写成布尔属性），关掉后没有，焦点回到 API key 按钮。证据 tools/bridge-harness/evidence/us2-d03-new-20261217-232242。
- 旧二进制（0.2.3-alpha.2）、产品已改：12/12 过；属性是 "inert"（React 18 原样写出字符串），关掉后没有，焦点回到 API key 按钮。证据 tools/bridge-harness/evidence/us2-d03-old-20261217-232337。
- 新二进制、产品改回 ''：11/12，只有 inert 那一条不过（弹窗开着时没有 inert 属性，元素的 inert 为 false）。证据 tools/bridge-harness/evidence/us2-d03-break-new-20261217-232436。

## 6. selftest（React 19.3.1，改完之后）
改坏 210 处，发现 210 处，漏过 0 处。其中 modal-page-not-inert（去掉 inert）、modal-page-inert-empty-string（新加：改回 ''）、inert-in-effect（inert 挪进副作用，焦点回不到打开它的按钮）都被发现。
