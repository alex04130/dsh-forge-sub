// @forge/subscription 的浏览器半部：两个主面板「订阅与余额」「模型与提供商」，以及浮在整个界面上的小人和它的额度气泡。
//
// 这是一个经典脚本，整个文件只能有这一条顶层语句：宿主会把所有插件的 client 脚本用「;\n」拼在一起。
// id 必须等于包名。require 只能拿到宿主基线模块（react、client-store、ui-primitives），没有 window.DSH，没有构建步骤。
// 数据只有一个来源：本插件宿主路由 /api/subscription/* 的盘点（docs/panel-contract.md）。
// 样子照用户给的原型（规划笔记/sub/prototype-spec.md）：p-* 是主页的类名，sbh-* 是详情页的类名，连同它们的样式一起搬来，
// 全部挂在 .fsub-root 下面；本文件自己起的类名一律以 fsub- 开头。
//
// 分段（往里加东西时按段放）：
//   1 共享：常量、文案、请求、盘点与适配、格式化、浮动小人的本地状态、Esc 栈、进出场
//   2 页面「订阅与余额」：主页（小人行、大卡、汇总卡）、详情页、登录与 API key 弹窗
//   2b 页面「模型与提供商」：四个标签（模型、提供商、全局设置、统计）与编辑、添加、挑一家来连的弹窗
//   3 浮动小人（shell.overlay）：小人本身（拖动、贴边、待机动画、点按回弹）与点开后的额度气泡
//   4 注册：apply() 里的 ctx.slots.register
//   meta：唯一的一张样式表
//
// 界面规则：读不到不等于 0——百分比是 null 时画空条、不写数字、不标红；读得到的 0% 一律是红的（读数旧了也是）；
// 宿主给的原因和报错原样显示；只画盘点里列出的账号动作和登录方式（一种方式一个按钮）；
// 宿主给的链接只有 https、或 http://127.0.0.1 / localhost 才会被打开或做成链接；
// 贴进来的代码、回调地址和 key 不进任何状态、不记日志，提交后立刻清空输入框；
// 有账号池的一家（chatgpt、kimi）：「当前」按池算，两个以上的池里有账号时才按池分组；kimi、opencode、grok、chatgpt 的详情页另有「主动换号」开关
// （只画在这个设置真改变插件行为的地方），有 key 池的两家另有只读的「最近切号」（契约 §1 Provider.autoSwitch、§2、§4）。
window.__ModuleLoader__.load({
  id: '@forge/subscription',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } = React
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')

    // ════════════════════════════════════════════════════════════════════
    // 1 共享
    // ════════════════════════════════════════════════════════════════════

    const NS = 'forgeSubscription'
    const PANEL_ID = 'forge-subscription'
    const MODELS_PANEL_ID = 'forge-subscription-models'
    const MASCOT_LAYER_ID = 'forge-subscription-mascot'
    const API_BASE = 'api/subscription/'
    const FLOAT_KEY = 'forge-subscription.float.v1'
    const FLOAT_EVENT = 'forge-subscription:float'
    const LOGIN_POLL_MS = 1500
    const LOGIN_ENDED = ['authorized', 'failed', 'cancelled', 'expired']
    /** 退场动画放完再卸载；比样式表里的 --p-fast（160ms）略长。 */
    const EXIT_MS = 180
    /** 浮动小人：边长；离窗口边至少多远；缺省位置离右下角多远、相邻两个隔多远；松手时离边多近就贴边；移动超过多少才算拖动。 */
    const PET = 104
    const PET_EDGE = 8
    const PET_MARGIN = 32
    const PET_GAP = 8
    const PET_SNAP = 32
    const PET_DRAG_START = 3
    /** 待机动画：每隔 5–11 秒播一轮，一轮 3.84 秒；点按回弹的类名留 520ms；松手后贴边那一下滑 280ms（样式表里是 .28s），标记多留一点。 */
    const IDLE_WAIT_MS = 5000
    const IDLE_SPREAD_MS = 6000
    const IDLE_PLAY_MS = 3840
    const BOUNCE_MS = 520
    const SETTLE_MS = 320
    /** 气泡：指针离开后多久收起；最宽多少；收起时账号区最多露出多高（五行）；展开 / 收起的动画多长（样式表里是 .42s）。 */
    const BUBBLE_MS = 5000
    const BUBBLE_WIDTH = 380
    const BUBBLE_ROWS_HEIGHT = 168
    const BUBBLE_GROW_MS = 450

    /** 七个小人，顺序和名字照原型；它代表哪家供应商由盘点里的 mascot / attributedMascots 决定。 */
    const MASCOTS = [
      { id: 'whale', name: 'DeepSeek' },
      { id: 'kimi', name: 'Kimi' },
      { id: 'gpt', name: 'Codex' },
      { id: 'xiaoke', name: 'Claude' },
      { id: 'gemini', name: 'Gemini' },
      { id: 'fox', name: 'GLM' },
      { id: 'grok', name: 'Grok' },
    ]
    const MASCOT_IDS = MASCOTS.map((mascot) => mascot.id)

    const DICT = {
      zh: {
        title: '订阅与余额',
        updatedAt: '更新于 {time}',
        refreshQuota: '刷新额度',
        floatSettings: '浮动小人设置',
        floatTitle: '浮动小人',
        floatSwitch: '显示 {name} 浮动小人',
        pickSeries: '选择模型系列',
        openDetail: '打开 {name} 详情',
        accounts: '{count} 个账号',
        countApi: '{count} 个 API',
        countVia: '{count} 个 {name}',
        countApiShort: '{count} API',
        countViaShort: '{count} {name}',
        remaining: '剩余 {percent}%',
        viaRemaining: '{name} · {window}剩余 {percent}%',
        viaState: '{name} · {state}',
        notConnected: '未接入',
        unknown: '查不到',
        unknownBecause: '查不到：{reason}',
        pending: '待刷新',
        loading: '读取中…',
        retry: '重试',
        back: '‹ 返回',
        refresh: '刷新',
        refreshing: '刷新中',
        total: '总额度',
        sectionCount: '{name} · {count} 个账号',
        shared: '同一份 {name} 额度，也显示在 {others} 名下',
        sharedJoin: '、',
        failure: '{provider} · {account}：{message}',
        providerFailure: '{provider}：{message}',
        'error.badInventory': '读取盘点：宿主的回答格式不对',
        'error.badLogin': '登录：宿主的回答格式不对',
        exhausted: '额度已用尽',
        'reset.done': '已重置',
        'reset.days': '{d} 天后重置',
        'reset.daysHours': '{d} 天 {h} 小时后重置',
        'reset.hours': '{h} 小时后重置',
        'reset.hoursMinutes': '{h} 小时 {m} 分钟后重置',
        'reset.minutes': '{m} 分钟后重置',
        'window.5h': '5 小时',
        'window.weekly': '本周',
        'window.monthly': '本月',
        'window.7d_oi': '7 天（专用池）',
        'window.rolling': '滚动窗口',
        'window.5hShort': '5h',
        'window.other': '其他窗口',
        'pool.5h': '5h',
        'pool.weekly': '周',
        'pool.monthly': '月',
        'pool.shared': '（共享）',
        'dwindow.5h': '5h 窗口',
        'dwindow.weekly': '周窗口',
        'dwindow.monthly': '月窗口',
        'dwindow.7d_oi': '7 天窗口（专用池）',
        'dwindow.rolling': '滚动窗口',
        'dwindow.other': '其他窗口',
        'badge.current': '当前',
        'badge.system': '系统登录',
        'badge.via': '经 {name}',
        'badge.needsLogin': '重新登录',
        'badge.needsKey': '需更换 key',
        'badge.disabled': '已停用',
        'badge.cooling': '冷却至 {time}',
        'badge.staleUnknown': '待刷新',
        'badge.multiplier': '{value} 倍',
        'poolGroup.experimental': '实验性',
        'poolGroup.noRotation': '不自动换号',
        'balance.toppedUp': '充值 {amount}',
        'balance.granted': '赠金 {amount}',
        'ago.minute': '{n} 分钟前',
        'ago.hour': '{n} 小时前',
        'ago.day': '{n} 天前',
        'act.refresh': '刷新',
        'act.pin': '设为当前',
        'act.unpin': '取消当前',
        'act.enable': '启用',
        'act.disable': '停用',
        'act.rename': '重命名',
        'act.relogin': '重新登录',
        'act.set-key': '更换 key',
        'act.clear-cooldown': '清除冷却',
        'act.remove': '移除',
        'act.confirmRemove': '确认移除',
        save: '保存',
        cancel: '取消',
        close: '关闭',
        'login.kind.oauth': 'OAuth 登录',
        'login.kind.device': '设备码登录',
        'login.kind.token': '长期 token',
        'login.kind.api-key': '添加 API key',
        'login.experimental': '{label}（实验性）',
        'method.oauth': 'OAuth',
        'method.device': '设备码',
        'method.token': '长期 token',
        'method.api-key': 'API key',
        'login.title': '登录 {name}',
        'login.titleRelogin': '重新登录 {name}',
        'login.titleWith': '{title} · {label}',
        'login.link': '登录链接',
        'login.open': '在新标签页打开',
        'login.deviceCode': '设备码',
        'login.codePlaceholder': '粘贴授权码或回调链接',
        'login.submit': '提交授权码',
        'login.callbackPlaceholder': '粘贴浏览器地址栏里的回调地址',
        'login.submitCallback': '提交地址',
        'login.state.starting': '正在启动登录',
        'login.state.pendingBrowser': '等待浏览器授权',
        'login.state.pendingCode': '等待输入授权码',
        'login.state.pendingDevice': '等待设备码确认',
        'login.state.verifying': '正在校验授权码',
        'login.state.authorized': '已完成',
        'login.state.failed': '失败',
        'login.state.cancelled': '已取消',
        'login.state.expired': '已超时',
        'login.success': '登录成功',
        'key.title': '{name} · {label}',
        'key.label': 'API key',
        'key.saved': '已保存',
        mascotQuota: '查看 {name} 额度',
        'bubble.expand': '展开全部账号',
        'bubble.collapse': '收起全部账号',
        'bubble.accounts': '各账号独立额度',
        'keys.noCurrent': '没有当前 key：{route} 的请求都会失败，选一把点「设为当前」',
        'flag.noCurrentKey': '没有当前 key',
        'route.unavailable': '{route} 不可用：{reason}',
        'keys.currentQuota': '当前 key 额度用尽：冷却到 {time} 之前，请求落到下一把；当前 key 不动',
        'keys.currentExhausted': '当前 key 额度用尽：请求落到下一把；当前 key 不动',
        'rotation.label': '主动换号',
        'rotation.switch': '{name} 主动换号',
        'rotation.note.key': '额度用尽时，把当前 key 换成下一把；别的失败都不换。',
        'rotation.note.request': '开着时：额度用尽，这一次请求换这家的另一个账号重发。开关开着关着都一样：额度用尽或登录失效、还在冷却的号，之后的请求跳过它，用这家别的号。',
        'rotation.note.pool': '开着时：额度用尽，这一次请求换同一个池里的另一个账号重发。开关开着关着都一样：额度用尽或登录失效、还在冷却的号，之后的请求跳过它，用同一个池里别的号。',
        'switches.title': '最近切号',
        'switches.none': '无',
        'switches.removed': '已移除',
        'switches.reason.quota': '额度用尽',
        'switches.reason.manual': '手动',
        'switches.reason.newKey': '新 key',
        'switches.reason.onlyKey': '唯一的 key',
        'switches.reason.onlyAccount': '唯一的账号',
        'error.badSwitches': '读取切号记录：宿主的回答格式不对',
        'rotation.gateOff': '「允许自动换号」关着，现在不会换。',
        'switches.empty': '还没有记录',
        'jump.models': '模型与设置 ›',
        'jump.subscription': '额度详情 ›',
        'models.title': '模型与提供商',
        'tab.models': '模型',
        'tab.providers': '提供商',
        'tab.provider': '提供商',
        'tab.global': '全局设置',
        'tab.usage': '统计',
        'family.other': '其他',
        'models.search': '搜索模型',
        'models.filter': '按系列筛选',
        'models.all': '所有模型',
        'models.add': '添加模型',
        'models.addConfirm': '添加',
        'models.clear': '清除筛选',
        'models.none': '还没有模型',
        'models.noMatch': '没有匹配的模型',
        'models.unread': '没读到的目录',
        'models.context': '上下文',
        'models.output': '输出上限',
        'models.effort': '思考强度',
        'models.training': '内容会用于训练',
        'models.custom': '自己加的',
        'models.fallback': '内置表',
        'models.goQuota': 'Go 每月 ${amount}',
        'models.goQuotaUnknown': 'Go 每月额度查不到',
        'models.off': '（已关）',
        'models.show': '在模型选择器里显示 {name}',
        'models.edit': '编辑 {name}',
        'models.readOnly': '由 DSH 自己的路由提供，只读',
        'models.noRoute': '没有接进 DSH 的模型选择器，只读',
        'models.name': '显示名',
        'models.temperature': '温度',
        'models.prompt': '附加提示词',
        'models.id': '模型 id',
        'models.remove': '从 {name} 删除',
        'models.confirmRemove': '再点一次删除',
        'models.badNumber': '请填数字',
        'models.badTemperature': '温度要在 0 到 2 之间',
        'models.noneAddable': '没有能加模型的提供商',
        'models.nothingNew': '线上清单里没有还没列出的模型',
        'effort.default': '缺省',
        'effort.none': '关',
        'effort.off': '关',
        'effort.minimal': '极低',
        'effort.low': '低',
        'effort.medium': '中',
        'effort.high': '高',
        'effort.xhigh': '极高',
        'effort.max': 'Max',
        'providers.connect': '新连接提供商',
        'providers.full': '现在不能加账号',
        'providers.connections': '{count} 个连接',
        'providers.models': '{count} 个模型',
        'providers.modelsUnknown': '模型查不到',
        'providers.mapsTo': '参数归到',
        'providers.mapping': '{name} 的参数归到哪个模型',
        'providers.sameName': '自己（同名）',
        'global.gate': '允许自动换号',
        'global.noneRotating': '还没有能换号的账号',
        'usage.range': '时间段',
        'usage.days1': '今天',
        'usage.days7': '7 天',
        'usage.days30': '30 天',
        'usage.metric': '看什么',
        'usage.calls': '调用次数',
        'usage.since': '从 {time} 起',
        'usage.never': '还没有记录',
        'usage.none': '这段时间没有调用',
        'usage.family': '系列',
        'usage.hit': '缓存命中',
        'usage.failed': '失败',
        'usage.noTokens': '{count} 次没报 token',
        'error.badModels': '读取模型目录：宿主的回答格式不对',
        'error.badUsage': '读取用量：宿主的回答格式不对',
      },
      en: {
        title: 'Subscriptions & Balance',
        updatedAt: 'Updated {time}',
        refreshQuota: 'Refresh quotas',
        floatSettings: 'Floating mascot settings',
        floatTitle: 'Floating mascots',
        floatSwitch: 'Show the floating {name} mascot',
        pickSeries: 'Choose a model family',
        openDetail: 'Open {name}',
        accounts: 'Accounts: {count}',
        countApi: '{count} API',
        countVia: '{count} {name}',
        countApiShort: '{count} API',
        countViaShort: '{count} {name}',
        remaining: '{percent}% left',
        viaRemaining: '{name} · {window} {percent}% left',
        viaState: '{name} · {state}',
        notConnected: 'Not connected',
        unknown: 'Unknown',
        unknownBecause: 'Unknown: {reason}',
        pending: 'Not read yet',
        loading: 'Loading…',
        retry: 'Retry',
        back: '‹ Back',
        refresh: 'Refresh',
        refreshing: 'Refreshing',
        total: 'Total quota',
        sectionCount: '{name} · accounts: {count}',
        shared: 'Same {name} quota, also shown under {others}',
        sharedJoin: ', ',
        failure: '{provider} · {account}: {message}',
        providerFailure: '{provider}: {message}',
        'error.badInventory': 'Inventory: unexpected response from the host',
        'error.badLogin': 'Sign-in: unexpected response from the host',
        exhausted: 'Quota exhausted',
        'reset.done': 'Reset',
        'reset.days': 'Resets in {d} d',
        'reset.daysHours': 'Resets in {d} d {h} h',
        'reset.hours': 'Resets in {h} h',
        'reset.hoursMinutes': 'Resets in {h} h {m} min',
        'reset.minutes': 'Resets in {m} min',
        'window.5h': '5 hours',
        'window.weekly': 'This week',
        'window.monthly': 'This month',
        'window.7d_oi': '7 days (dedicated pool)',
        'window.rolling': 'Rolling window',
        'window.5hShort': '5h',
        'window.other': 'Other window',
        'pool.5h': '5h',
        'pool.weekly': 'weekly',
        'pool.monthly': 'monthly',
        'pool.shared': ' (shared)',
        'dwindow.5h': '5h window',
        'dwindow.weekly': 'Weekly window',
        'dwindow.monthly': 'Monthly window',
        'dwindow.7d_oi': '7-day window (dedicated pool)',
        'dwindow.rolling': 'Rolling window',
        'dwindow.other': 'Other window',
        'badge.current': 'Current',
        'badge.system': 'System sign-in',
        'badge.via': 'via {name}',
        'badge.needsLogin': 'Sign in again',
        'badge.needsKey': 'Key rejected',
        'badge.disabled': 'Disabled',
        'badge.cooling': 'Cooling down until {time}',
        'badge.staleUnknown': 'Needs refresh',
        'badge.multiplier': '{value}x',
        'poolGroup.experimental': 'Experimental',
        'poolGroup.noRotation': 'No auto-switching',
        'balance.toppedUp': 'Top-up {amount}',
        'balance.granted': 'Granted {amount}',
        'ago.minute': '{n} min ago',
        'ago.hour': '{n} h ago',
        'ago.day': '{n} d ago',
        'act.refresh': 'Refresh',
        'act.pin': 'Make current',
        'act.unpin': 'Clear current',
        'act.enable': 'Enable',
        'act.disable': 'Disable',
        'act.rename': 'Rename',
        'act.relogin': 'Sign in again',
        'act.set-key': 'Replace key',
        'act.clear-cooldown': 'Clear cooldown',
        'act.remove': 'Remove',
        'act.confirmRemove': 'Confirm removal',
        save: 'Save',
        cancel: 'Cancel',
        close: 'Close',
        'login.kind.oauth': 'OAuth sign-in',
        'login.kind.device': 'Device code sign-in',
        'login.kind.token': 'Long-lived token',
        'login.kind.api-key': 'Add API key',
        'login.experimental': '{label} (experimental)',
        'method.oauth': 'OAuth',
        'method.device': 'Device code',
        'method.token': 'Long-lived token',
        'method.api-key': 'API key',
        'login.title': 'Sign in to {name}',
        'login.titleRelogin': 'Sign in again: {name}',
        'login.titleWith': '{title} · {label}',
        'login.link': 'Sign-in link',
        'login.open': 'Open in a new tab',
        'login.deviceCode': 'Device code',
        'login.codePlaceholder': 'Paste the code or the callback link',
        'login.submit': 'Submit code',
        'login.callbackPlaceholder': "Paste the callback address from the browser's address bar",
        'login.submitCallback': 'Submit address',
        'login.state.starting': 'Starting sign-in',
        'login.state.pendingBrowser': 'Waiting for the browser',
        'login.state.pendingCode': 'Waiting for the code',
        'login.state.pendingDevice': 'Waiting for device confirmation',
        'login.state.verifying': 'Checking the code',
        'login.state.authorized': 'Done',
        'login.state.failed': 'Failed',
        'login.state.cancelled': 'Cancelled',
        'login.state.expired': 'Timed out',
        'login.success': 'Signed in',
        'key.title': '{name} · {label}',
        'key.label': 'API key',
        'key.saved': 'Saved',
        mascotQuota: 'Show {name} quota',
        'bubble.expand': 'Expand all accounts',
        'bubble.collapse': 'Collapse all accounts',
        'bubble.accounts': 'Quota by account',
        'keys.noCurrent': 'No current key: every {route} request fails. Pick a key and choose Make current.',
        'flag.noCurrentKey': 'No current key',
        'route.unavailable': '{route} is unavailable: {reason}',
        'keys.currentQuota': 'The current key is out of quota: until {time}, requests go to the next key; the current key stays.',
        'keys.currentExhausted': 'The current key is out of quota: requests go to the next key; the current key stays.',
        'rotation.label': 'Auto-switch',
        'rotation.switch': 'Auto-switch for {name}',
        'rotation.note.key': 'When the quota runs out, make the next key current. Nothing else switches keys.',
        'rotation.note.request': 'When on: if the quota runs out, that request is resent on another account of this provider. On or off: an account still cooling down after its quota ran out or its sign-in failed is skipped by later requests, which use another account of this provider.',
        'rotation.note.pool': 'When on: if the quota runs out, that request is resent on another account in the same pool. On or off: an account still cooling down after its quota ran out or its sign-in failed is skipped by later requests, which use another account in the same pool.',
        'switches.title': 'Recent switches',
        'switches.none': 'None',
        'switches.removed': 'Removed',
        'switches.reason.quota': 'Quota exhausted',
        'switches.reason.manual': 'Manual',
        'switches.reason.newKey': 'New key',
        'switches.reason.onlyKey': 'Only key',
        'switches.reason.onlyAccount': 'Only account',
        'error.badSwitches': 'Switch log: unexpected response from the host',
        'rotation.gateOff': '“Allow automatic switching” is off, so nothing switches now.',
        'switches.empty': 'No records yet',
        'jump.models': 'Models & settings ›',
        'jump.subscription': 'Quota details ›',
        'models.title': 'Models & Providers',
        'tab.models': 'Models',
        'tab.providers': 'Providers',
        'tab.provider': 'Provider',
        'tab.global': 'Global settings',
        'tab.usage': 'Usage',
        'family.other': 'Other',
        'models.search': 'Search models',
        'models.filter': 'Filter by family',
        'models.all': 'All models',
        'models.add': 'Add model',
        'models.addConfirm': 'Add',
        'models.clear': 'Clear filters',
        'models.none': 'No models yet',
        'models.noMatch': 'No matching models',
        'models.unread': 'Catalogs not read',
        'models.context': 'Context',
        'models.output': 'Max output',
        'models.effort': 'Thinking',
        'models.training': 'Content is used for training',
        'models.custom': 'Added by you',
        'models.fallback': 'Built-in list',
        'models.goQuota': 'Go ${amount}/month',
        'models.goQuotaUnknown': 'Go monthly quota unknown',
        'models.off': ' (off)',
        'models.show': 'Show {name} in the model picker',
        'models.edit': 'Edit {name}',
        'models.readOnly': 'Served by DSH’s own route; view only',
        'models.noRoute': 'Not in the DSH model picker; view only',
        'models.name': 'Display name',
        'models.temperature': 'Temperature',
        'models.prompt': 'Extra prompt',
        'models.id': 'Model id',
        'models.remove': 'Remove from {name}',
        'models.confirmRemove': 'Click again to remove',
        'models.badNumber': 'Enter a number',
        'models.badTemperature': 'Temperature must be between 0 and 2',
        'models.noneAddable': 'No provider accepts added models',
        'models.nothingNew': 'The online list has no models that are not already shown',
        'effort.default': 'Default',
        'effort.none': 'Off',
        'effort.off': 'Off',
        'effort.minimal': 'Minimal',
        'effort.low': 'Low',
        'effort.medium': 'Medium',
        'effort.high': 'High',
        'effort.xhigh': 'Very high',
        'effort.max': 'Max',
        'providers.connect': 'Connect a provider',
        'providers.full': 'Cannot add an account now',
        'providers.connections': 'Connections: {count}',
        'providers.models': 'Models: {count}',
        'providers.modelsUnknown': 'Models unknown',
        'providers.mapsTo': 'Settings of',
        'providers.mapping': 'Which model’s settings {name} uses',
        'providers.sameName': 'Itself (same name)',
        'global.gate': 'Allow automatic switching',
        'global.noneRotating': 'No accounts to switch between yet',
        'usage.range': 'Period',
        'usage.days1': 'Today',
        'usage.days7': '7 days',
        'usage.days30': '30 days',
        'usage.metric': 'Metric',
        'usage.calls': 'Calls',
        'usage.since': 'Since {time}',
        'usage.never': 'No records yet',
        'usage.none': 'No calls in this period',
        'usage.family': 'Family',
        'usage.hit': 'Cache hits',
        'usage.failed': 'Failed',
        'usage.noTokens': '{count} without token counts',
        'error.badModels': 'Models: unexpected response from the host',
        'error.badUsage': 'Usage: unexpected response from the host',
      },
    }

    // ── 请求 ──

    /** 失败对象 → 给人看的那句话：宿主给了 message 就用它的原文。 */
    const messageOf = (failure) => (failure && typeof failure.message === 'string' && failure.message !== '' ? failure.message : String(failure))

    /**
     * 调本插件的宿主路由。失败（非 2xx）时抛出带宿主原文的 Error，并带上 code 与 status。
     * 2xx 一律当成功交回去——批量刷新部分失败时宿主回的是 200 加 failures 列表。
     */
    const api = (path, body) => fetch(new URL(API_BASE + path, document.baseURI), body === undefined
      ? { headers: { accept: 'application/json' }, credentials: 'same-origin' }
      : { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, credentials: 'same-origin', body: JSON.stringify(body) })
      .then(async (response) => {
        const data = await response.json().catch(() => undefined)
        if (!response.ok) {
          const info = data && data.error
          const failure = new Error(info && typeof info.message === 'string' && info.message !== '' ? info.message : 'HTTP ' + response.status)
          failure.code = info && typeof info.code === 'string' ? info.code : null
          failure.status = response.status
          throw failure
        }
        return data
      })

    /** 小人图片的地址（宿主在 /api/subscription/assets/ 下按文件名提供）。 */
    const assetUrl = (file) => new URL(API_BASE + 'assets/' + file, document.baseURI).href

    /** 宿主给的链接只有这两种才会被打开或做成链接：https，或 http 且主机是 127.0.0.1 / localhost。其余返回 null。 */
    function safeUrl(raw) {
      if (typeof raw !== 'string' || raw === '') return null
      let url
      try { url = new URL(raw) } catch (_) { return null }
      if (url.protocol === 'https:') return url.href
      if (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) return url.href
      return null
    }

    /**
     * 盘点：状态机 idle → loading → ready | error。读取失败时旧盘点留着（页头的「更新于」说明它是什么时候的），
     * 同时把失败原文交给页面显示。
     * @param {() => string} badShape 宿主回了 2xx 但不是盘点时显示的那句话（按当时的语言取）
     */
    function createInventory(badShape) {
      const store = createSnapshotStore({ status: 'idle', data: null, error: null })
      let seq = 0
      const valid = (data) => data !== null && typeof data === 'object' && Array.isArray(data.providers)
        && data.providers.every((provider) => provider !== null && typeof provider === 'object' && typeof provider.id === 'string')
      /** 换上写操作带回的盘点；不像盘点就不换，返回 false（调用方随即重读一次）。 */
      const put = (data) => {
        if (!valid(data)) return false
        seq += 1
        store.set({ status: 'ready', data, error: null })
        return true
      }
      const load = () => {
        const mine = ++seq
        const before = store.getSnapshot()
        store.set({ status: 'loading', data: before.data, error: before.error })
        return api('inventory').then(
          (data) => {
            if (mine !== seq) return
            if (valid(data)) store.set({ status: 'ready', data, error: null })
            else store.set({ status: 'error', data: store.getSnapshot().data, error: badShape() })
          },
          (failure) => { if (mine === seq) store.set({ status: 'error', data: store.getSnapshot().data, error: messageOf(failure) }) },
        )
      }
      return { load, put, source: { getSnapshot: store.getSnapshot, subscribe: store.subscribe } }
    }

    /**
     * 切号记录（契约 §4 GET /switches）：和盘点一样的状态机 idle → loading → ready | error，放在组件之外（离开页面不丢）。
     * data 是宿主给的整张表（旧的在前）；读取失败时上一次的表留着，失败原文另给。
     * @param {() => string} badShape 宿主回了 2xx 但不是切号记录时显示的那句话
     */
    function createSwitchLog(badShape) {
      const store = createSnapshotStore({ status: 'idle', data: null, error: null })
      let seq = 0
      const load = () => {
        const mine = ++seq
        const before = store.getSnapshot()
        store.set({ status: 'loading', data: before.data, error: before.error })
        return api('switches').then(
          (data) => {
            if (mine !== seq) return
            if (data !== null && typeof data === 'object' && Array.isArray(data.switches)) store.set({ status: 'ready', data: data.switches, error: null })
            else store.set({ status: 'error', data: store.getSnapshot().data, error: badShape() })
          },
          (failure) => { if (mine === seq) store.set({ status: 'error', data: store.getSnapshot().data, error: messageOf(failure) }) },
        )
      }
      return { load, source: { getSnapshot: store.getSnapshot, subscribe: store.subscribe } }
    }

    /** 宿主的全部写操作。每一个都回带最新盘点：成功就直接换上（没带或带的不像盘点就重读一次）；失败把宿主原文抛给调用的界面去显示。 */
    function createService(inventory) {
      const adopt = (data) => { if (!(data && inventory.put(data))) inventory.load() }
      const post = (path, body) => api(path, body === undefined ? {} : body).then((result) => {
        adopt(result && result.inventory)
        return result
      })
      return {
        load: inventory.load,
        /** @param {{ provider?: string, accountId?: string }} body */
        refresh: (body) => post('refresh', body),
        /** @param {'pin'|'unpin'|'enable'|'disable'|'remove'|'rename'} action */
        account: (action, body) => post('accounts/' + action, body),
        clearCooldown: (body) => post('cooldown/clear', body),
        /** 「主动换号」开关（契约 §2）。 @param {{ provider: string, enabled: boolean }} body */
        setAutoSwitch: (body) => post('providers/auto-switch', body),
        /** 「允许自动换号」总闸（契约 §2）。 @param {{ enabled: boolean }} body */
        setAutoSwitchAll: (body) => post('settings/auto-switch', body),
        /** @param {{ provider: string, value: string, accountId?: string }} body value 只经过这一次请求，不落在任何地方。 */
        setKey: (body) => post('credentials/set', body),
        /** @param {'start'|'status'|'submit'|'cancel'} step */
        login: (step, body) => api('login/' + step, body).then((result) => {
          if (result && result.login && result.login.state === 'authorized') adopt(result.login.inventory)
          return result
        }),
      }
    }

    /**
     * 正在做的事和它们的结果，放在组件之外：离开详情页、甚至离开整个面板，请求照样跑完，失败的原文也不会丢——
     * 回到页面时还在。三样：
     *   refreshing / alerts：刷新（与关掉弹窗后才失败的取消登录、保存 key）的进度和失败原文；alerts.notes 是不算失败、
     *             但要原样告诉用户的宿主原话（移除账号时远端没有确认注销）；
     *   accounts：每个账号的动作进度与失败原文。失败时它的卡片不在页面上，就记成 unseen，主页的提示里列出来；
     *             卡片再出现时（打开详情页）改由卡片自己显示。
     */
    function createActivity(t) {
      const store = createSnapshotStore({ refreshing: false, alerts: null, accounts: {} })
      /** 页面上此刻挂着的账号卡（同一个账号可能同时有两张：不会，但按计数算稳妥）。 */
      const mounted = new Map()
      const patch = (change) => store.set({ ...store.getSnapshot(), ...change })
      const setAccount = (key, entry) => {
        const accounts = { ...store.getSnapshot().accounts }
        if (entry === null) delete accounts[key]
        else accounts[key] = entry
        patch({ accounts })
      }
      const accountKey = (provider, accountId) => provider + '\n' + accountId
      return {
        source: { getSnapshot: store.getSnapshot, subscribe: store.subscribe },
        accountKey,
        /** 账号卡挂上：它的失败原文从此由卡片显示。返回值在卸载时调用。 */
        mount(key) {
          mounted.set(key, (mounted.get(key) || 0) + 1)
          const entry = store.getSnapshot().accounts[key]
          if (entry && entry.unseen) setAccount(key, { ...entry, unseen: false })
          return () => {
            const left = (mounted.get(key) || 1) - 1
            if (left === 0) mounted.delete(key)
            else mounted.set(key, left)
          }
        },
        /**
         * 一个账号动作：进行中写 pending，结束后写结果。宿主说这个账号失败了（批量结果里的 failures）也算失败。
         * @param {{ provider: string, accountId: string }} target
         */
        runAccount(target, action, task) {
          const key = accountKey(target.provider, target.accountId)
          setAccount(key, { ...target, pending: action, error: '', unseen: false })
          const settle = (error) => setAccount(key, error === '' ? null : { ...target, pending: null, error, unseen: !mounted.has(key) })
          task().then((result) => {
            const failed = records(result && result.failures).find((failure) => failure.accountId === target.accountId)
            settle(failed ? text(failed.message) || text(failed.code) || t('unknown') : '')
          }, (failure) => settle(messageOf(failure)))
        },
        clearAccount(key) { if (store.getSnapshot().accounts[key]) setAccount(key, null) },
        /**
         * 刷新若干家（[{}] 是全部）。每家各自成败：一家失败不耽误别家；每条失败都留下，带上是哪家。
         * @param {Array<{ body: object, label: string | null }>} jobs label：这一家的名字（全部刷新时为 null）
         */
        refresh(service, jobs) {
          if (store.getSnapshot().refreshing) return
          patch({ refreshing: true, alerts: null })
          Promise.all(jobs.map((job) => service.refresh(job.body).then(
            (result) => ({ failures: records(result && result.failures), error: null }),
            (failure) => ({ failures: [], error: job.label === null ? messageOf(failure) : t('providerFailure', { provider: job.label, message: messageOf(failure) }) }),
          ))).then((results) => {
            const errors = results.map((result) => result.error).filter((error) => error !== null)
            const failures = results.flatMap((result) => result.failures)
            patch({ refreshing: false, alerts: errors.length > 0 || failures.length > 0 ? { errors, failures, notes: [] } : null })
          })
        },
        /** 弹窗已经关掉之后才出现的失败（取消登录没成、保存 key 时离开了面板）：写进页面的提示。 */
        alert(message) {
          const before = store.getSnapshot().alerts
          patch({ alerts: { errors: [...(before ? before.errors : []), message], failures: before ? before.failures : [], notes: before ? before.notes : [] } })
        },
        /** 不是失败、但要原样告诉用户的宿主原话：写进页面的提示（不是红字）。 */
        note(message) {
          const before = store.getSnapshot().alerts
          patch({ alerts: { errors: before ? before.errors : [], failures: before ? before.failures : [], notes: [...(before ? before.notes : []), message] } })
        },
      }
    }

    /**
     * 模型目录与人设的参数（契约 §1 GET /models）：idle → loading → ready | error，放在组件之外。写操作也在这里：
     *   一个接一个发（回来的都是整份新目录，排着队就不会有先发的后到、拿旧的盖掉新的）；
     *   pending[scope][field] 是正在存的目标值（画面先显示它、控件禁用），成功采用回来的那一份，失败退回并把宿主的原话记进 errors[scope]。
     *   存到一半离开了页面：失败原文写进页面的提示（同保存 key）。
     */
    function createModels(t, activity) {
      const store = createSnapshotStore({ status: 'idle', data: null, error: null, pending: {}, errors: {}, saved: 0 })
      let seq = 0
      let watching = 0
      let queue = Promise.resolve()
      const valid = (data) => data !== null && typeof data === 'object' && Array.isArray(data.providers)
        && data.providers.every((provider) => provider !== null && typeof provider === 'object' && typeof provider.id === 'string')
      const patch = (change) => store.set({ ...store.getSnapshot(), ...change })
      const without = (map, key) => { const next = { ...map }; delete next[key]; return next }
      const load = () => {
        const mine = ++seq
        patch({ status: 'loading' })
        return api('models').then(
          (data) => {
            if (mine !== seq) return
            if (valid(data)) patch({ status: 'ready', data, error: null })
            else patch({ status: 'error', error: t('error.badModels') })
          },
          (failure) => { if (mine === seq) patch({ status: 'error', error: messageOf(failure) }) },
        )
      }
      /** @param {string} scope @param {Record<string, unknown> | null} fields 正在存的目标值；null 是存完了 */
      const setPending = (scope, fields) => {
        const { pending } = store.getSnapshot()
        patch({ pending: fields === null ? without(pending, scope) : { ...pending, [scope]: fields } })
      }
      return {
        load,
        source: { getSnapshot: store.getSnapshot, subscribe: store.subscribe },
        /** 页面挂载时调用，返回值在卸载时调用。 */
        enter() { watching += 1; return () => { watching -= 1 } },
        clearError(scope) { patch({ errors: without(store.getSnapshot().errors, scope) }) },
        /**
         * 存一次。返回失败的原文，成功是空串。
         * @param {{ scope: string, name: string, fields: Record<string, unknown>, path: string, body: object, quiet?: boolean }} job
         *   name：失败写进页面的提示时说的是谁；quiet：失败由调用的界面自己写（编辑框），不记进这一行
         */
        save({ scope, name, fields, path, body, quiet }) {
          patch({ errors: without(store.getSnapshot().errors, scope) })
          setPending(scope, fields)
          const run = queue.then(() => api(path, body)).then((result) => {
            const data = result && result.models
            if (valid(data)) { seq += 1; patch({ status: 'ready', data, error: null, saved: store.getSnapshot().saved + 1 }) } else load()
            setPending(scope, null)
            return ''
          }, (failure) => {
            const message = messageOf(failure)
            setPending(scope, null)
            if (watching === 0) activity.alert(t('providerFailure', { provider: name, message }))
            else if (!quiet) patch({ errors: { ...store.getSnapshot().errors, [scope]: message } })
            return message
          })
          queue = run
          return run
        },
      }
    }

    /** 用量（契约 §1 GET /usage）：data 带着它是几天的；换一段时间时旧的那份不再拿来画。 */
    function createUsage(badShape) {
      const store = createSnapshotStore({ status: 'idle', days: null, data: null, error: null })
      let seq = 0
      const load = (days) => {
        const mine = ++seq
        const before = store.getSnapshot()
        store.set({ status: 'loading', days, data: before.days === days ? before.data : null, error: null })
        const settle = (change) => { if (mine === seq) store.set({ ...store.getSnapshot(), ...change }) }
        return api('usage?days=' + days).then(
          (data) => settle(data !== null && typeof data === 'object' && Array.isArray(data.rows) ? { status: 'ready', data } : { status: 'error', error: badShape() }),
          (failure) => settle({ status: 'error', error: messageOf(failure) }),
        )
      }
      return { load, source: { getSnapshot: store.getSnapshot, subscribe: store.subscribe } }
    }

    /**
     * 两个页面互跳：宿主的 layout.selectPanel。layout 是另外注入的，拿不到（ready 为 false）就不画跳转的按钮。
     * 跳过去停在哪里（哪个标签、哪一家）先放在这里，那一页挂上时取走。
     */
    function createNavigation(report) {
      const store = createSnapshotStore({ ready: false })
      let layout = null
      let target = null
      return {
        source: { getSnapshot: store.getSnapshot, subscribe: store.subscribe },
        attach(service) {
          layout = service
          store.set({ ready: true })
          return () => { layout = null; store.set({ ready: false }) }
        },
        go(panel, where) {
          if (layout === null) return
          target = { ...where, panel }
          try { layout.selectPanel(panel) } catch (failure) { target = null; report(messageOf(failure)) }
        },
        peek: (panel) => (target !== null && target.panel === panel ? target : null),
        clear() { target = null },
      }
    }

    // ── 盘点 → 页面要的形状（唯一的适配处） ──

    const isNum = (value) => typeof value === 'number' && Number.isFinite(value)
    const text = (value) => (typeof value === 'string' && value !== '' ? value : null)
    const list = (value) => (Array.isArray(value) ? value : [])
    const records = (value) => list(value).filter((entry) => entry !== null && typeof entry === 'object')
    /** 一家的账号（形状不对的条目丢掉，免得一条坏数据让整页画不出来）。 */
    const accountsOf = (provider) => records(provider && provider.accounts).filter((account) => typeof account.accountId === 'string')
    /** 一组窗口。 */
    const windowsOf = (owner) => records(owner && owner.windows)
    /** 账号显示的名字：别名，没有就用它的 id。 */
    const nameOf = (t, account) => text(account.label) || account.accountId
    /** 供应商显示的名字。 */
    const titleOf = (provider) => text(provider.name) || provider.id

    /** 一家的汇总，缺的字段补成空（宿主算好，这里不做求和或加权）。 */
    /**
     * 余额的先后照原型（dsRows / dsPrimary）：金额最大的正数排第一——汇总卡的大字、气泡的第一笔都是它；其余照宿主给的顺序。
     * 一笔正数都没有就照宿主的顺序（不拿负数或 0 当头）。
     */
    function moneyRows(list) {
      let primary = null
      for (const entry of list) if (entry.amount > 0 && (primary === null || entry.amount > primary.amount)) primary = entry
      return primary === null ? list : [primary, ...list.filter((entry) => entry !== primary)]
    }

    function aggregateOf(provider) {
      const raw = (provider && provider.aggregate) || {}
      return {
        windows: windowsOf(raw),
        balances: moneyRows(records(raw.balances).filter((entry) => isNum(entry.amount) && text(entry.unit) !== null)),
        tightest: raw.tightest && isNum(raw.tightest.remainingPercent) ? raw.tightest : null,
        totalCount: isNum(raw.totalCount) ? raw.totalCount : accountsOf(provider).length,
      }
    }

    /**
     * 账号自己的余额 { CNY: { total, toppedUp?, granted? } } → [{ unit, amount, toppedUp, granted }]。
     * 充值、赠金只有宿主给了数才带（没给的是 null，不当成 0）。
     */
    function accountBalances(account) {
      const raw = account && account.balances
      if (raw === null || typeof raw !== 'object') return []
      return moneyRows(Object.keys(raw).map((unit) => {
        const entry = raw[unit] !== null && typeof raw[unit] === 'object' ? raw[unit] : {}
        return { unit, amount: entry.total, toppedUp: isNum(entry.toppedUp) ? entry.toppedUp : null, granted: isNum(entry.granted) ? entry.granted : null }
      }).filter((entry) => isNum(entry.amount)))
    }

    /** 账号窗口的剩余百分比；读不到就是 null（不是 0）。 */
    function remainingOf(window) {
      if (isNum(window.remainingPercent)) return window.remainingPercent
      if (isNum(window.usedPercent)) return Math.max(0, Math.min(100, 100 - window.usedPercent))
      return null
    }

    /**
     * 一家归到哪几个小人名下：宿主照它启用着的模型给的名单（attributedMascots）；没有名单的旧宿主只有 attributedTo 一个。
     * 名单不在这里算，也没有「系列 → 小人」的表。
     */
    const attributedTo = (provider) => (Array.isArray(provider.attributedMascots) ? provider.attributedMascots : text(provider.attributedTo) === null ? [] : [provider.attributedTo])

    /** 还没接入：没有账号，也没有任何读数（主页与气泡上写「未接入」的那一种）。 */
    function isBare(provider) {
      const summary = aggregateOf(provider)
      return (summary.totalCount === 0 || accountsOf(provider).length === 0) && summary.windows.length === 0 && summary.balances.length === 0
    }

    /**
     * 盘点 → 七个系列。每个系列：小人、它代表的那家（可能没有，比如 GLM），以及归到它名下显示的其它家
     * （名单里有这个小人的，目前只会是 OpenCode；同一家可以同时在几个小人名下）。主页、详情页、浮动小人都只读这个结果。
     * sections 是名下的几家，自己的在前（详情页照它画：自己那家还没接入时，加账号的入口在那里）。
     * quota 是主页两种卡与气泡要画的几家：自己那家还没接入、归来的已经有账号时只画归来的——名下有额度就不写「未接入」。
     * main 是汇总卡上当头的那一家，就是 quota 的头一家。
     */
    function seriesOf(inventory) {
      const providers = list(inventory && inventory.providers)
      return MASCOTS.map((mascot) => {
        const provider = providers.find((entry) => entry.mascot === mascot.id) || null
        const extras = providers.filter((entry) => attributedTo(entry).includes(mascot.id) && entry !== provider)
        const sections = provider === null ? extras : [provider, ...extras]
        const quota = provider !== null && isBare(provider) && extras.some((entry) => !isBare(entry)) ? extras : sections
        return { id: mascot.id, name: mascot.name, provider, extras, sections, quota, main: quota[0] || null }
      })
    }

    /** 归来的一家同时画在别的小人名下时的那一句（同一份额度，不能被看成两份）；只在这一处是 null。 */
    function sharedText(t, series, extra) {
      const others = MASCOTS.filter((mascot) => mascot.id !== series.id && attributedTo(extra).includes(mascot.id))
      return others.length === 0 ? null : t('shared', { name: titleOf(extra), others: others.map((mascot) => mascot.name).join(t('sharedJoin')) })
    }

    /** 这家为什么读不到：宿主给的原文（它自己的 reason；没有额度可画时退到第一个账号的 quotaError），没有就是 null。 */
    function reasonOf(provider) {
      const own = text(provider.reason)
      if (own !== null) return own
      const summary = aggregateOf(provider)
      if (summary.windows.length > 0 || summary.balances.length > 0) return null
      const failed = accountsOf(provider).find((account) => text(account.quotaError) !== null)
      return failed ? failed.quotaError : null
    }

    /** 汇总卡的圆点：跟着当头的那一家（自己的，没有就是归到它名下的）的状态走——可用是绿，用尽是红，其余（查不到、没有账号）是灰。 */
    function seriesState(series) {
      const state = series.main === null ? null : series.main.state
      return state === 'available' || state === 'blocked' ? state : 'unknown'
    }

    /** 账号的状态点：停用或查不到是灰，要登录或在冷却是黄，用尽是红，其余是绿。 */
    function accountDot(account, cooling) {
      if (account.enabled === false) return ' off'
      if (account.needsLogin === true || cooling) return ' warn'
      if (account.state === 'blocked') return ' danger'
      return account.state === 'available' ? '' : ' off'
    }

    /** 登录失效的提醒写哪一句（红字）：能重新登录的写「重新登录」；用 key 的账号是 key 被拒了，写「需更换 key」。 */
    const loginBadge = (account) => (!list(account.actions).includes('relogin') && list(account.actions).includes('set-key') ? 'badge.needsKey' : 'badge.needsLogin')

    // ── 账号池（契约 §1 Pool）：一家之内走不同 DSH 模型路由的几组账号。chatgpt 有两个，kimi 有一个 key 池，没有池的供应商是空表。 ──

    /** 这家的账号池（形状不对的条目丢掉）。 */
    const poolsOf = (provider) => records(provider && provider.pools).filter((pool) => text(pool.id) !== null)
    /** 账号所在的池；不属于任何池、或池不在这家的列表里，是 null。 */
    const poolOfAccount = (provider, account) => (text(account.pool) === null ? null : poolsOf(provider).find((pool) => pool.id === account.pool) || null)
    /** 「当前」按池算：在池里的账号看它那个池的 current，别的账号（没有池的供应商）看 pinned。 */
    function isCurrent(provider, account) {
      const pool = poolOfAccount(provider, account)
      if (pool !== null && (pool.current === null || typeof pool.current === 'string')) return pool.current === account.accountId
      return account.pinned === true
    }
    /**
     * 详情页上按池分组：这家有两个以上的池里有账号，或者有账号的那个池不自动换号时才分，否则是 null（眼下只有常规登录一个池，页面和以前一样）。
     * 不自动换号的池只要有账号就带小标题与「不自动换号」徽章：哪怕它是唯一有账号的池，也要让人看得出它不会自己换号。
     * 每个池一组，按盘点里池的先后。有池的一家，宿主给的每个账号都在某个池里（契约 §1）；万一有不在列出的池里的，
     * 就不分组、照盘点的顺序全画出来——一个也不藏。
     * @returns {Array<{ pool: any, accounts: any[] }> | null}
     */
    function poolGroups(provider, accounts) {
      const pools = poolsOf(provider).filter((pool) => accounts.some((account) => account.pool === pool.id))
      if (pools.length < 2 && !pools.some((pool) => pool.rotation === 'none')) return null
      if (accounts.some((account) => poolOfAccount(provider, account) === null)) return null
      return pools.map((pool) => ({ pool, accounts: accounts.filter((account) => account.pool === pool.id) }))
    }

    // ── key 池（契约 §1 Pool）：forge-kimi、forge-opencode 每个请求都从池的 current 起步，没有当前 key 就每个请求都失败 ──

    const KEY_POOL_PROVIDERS = ['kimi', 'opencode']
    /** kimi、opencode 的 key 池（别家、没有这个池是 null）。 */
    const keyPoolOf = (provider) => (provider && KEY_POOL_PROVIDERS.includes(provider.id) ? poolsOf(provider).find((pool) => pool.id === 'key') || null : null)
    /**
     * key 池没有当前 key（宿主明说 current 是 null），池里却有启用的 key：这条路由的请求都会失败（路由报「还没有设为当前的 key」）。
     * 刚发现两把 key、取消了当前、停用了当前的那一把，都会这样。current 读不出来时不下这个结论。
     */
    function noCurrentKey(provider) {
      const pool = keyPoolOf(provider)
      return pool !== null && pool.current === null && accountsOf(provider).some((account) => account.pool === pool.id && account.enabled !== false)
    }
    /**
     * 开着「主动换号」、当前 key 只因额度不能用（额度冷却还没到点，或新鲜读数显示用尽）：请求落到排序里的下一把，池的当前 key 不动、
     * 不记切号（宿主 host/key-pool.js，README「Kimi key 号池」）。页面上「当前」还在这一把上，得写明请求其实不在它上面。
     * 回额度冷却结束的时刻（毫秒；只是读数显示用尽时是 null）；不是这种情形回 undefined。
     */
    function currentKeyQuotaOut(provider, now) {
      const pool = keyPoolOf(provider)
      if (pool === null || provider.autoSwitch !== true || typeof pool.current !== 'string') return undefined
      const current = accountsOf(provider).find((account) => account.accountId === pool.current && account.enabled !== false)
      if (current === undefined) return undefined
      const until = records(current.cooldowns).filter((entry) => entry.reason === 'QUOTA_EXCEEDED').map((entry) => timeMs(entry.until)).filter((ms) => ms !== null && ms > now)
      if (until.length > 0) return Math.max(...until)
      return current.state === 'blocked' ? null : undefined
    }
    /** 一家的页上关于它自己那条路由（forge-kimi、forge-opencode……）的几行（画在账号卡上面）：[{ id, tone, text }]；没什么可说是空表。 */
    function routeNotes(t, provider, now) {
      const notes = []
      // 宿主说插件自己的路由此刻用不了（盘点的 routeStatus，契约 §1；DSH 的 pi 包载不到、载入自查不过）：原因照宿主的原话。载入中不算出错，不写。
      const status = provider.routeStatus
      if (status && status.state === 'unavailable') notes.push({ id: 'route-unavailable', tone: 'danger', text: t('route.unavailable', { route: text(status.route) || provider.id, reason: text(status.reason) || t('unknown') }) })
      if (noCurrentKey(provider)) notes.push({ id: 'no-current', tone: 'danger', text: t('keys.noCurrent', { route: text(keyPoolOf(provider).route) || provider.id }) })
      const quotaOut = currentKeyQuotaOut(provider, now)
      if (quotaOut !== undefined) notes.push({ id: 'current-quota', tone: 'warn', text: quotaOut === null ? t('keys.currentExhausted') : t('keys.currentQuota', { time: clock(quotaOut, false) }) })
      return notes
    }

    /**
     * 有没有读数还在路上：读盘点时宿主会在后台重读已过期的、和还没读过的（no-reading，比如刚在 DSH 凭据库里配上、还没读过的 key），
     * 这样的账号过几秒再取一次才是新数。上次读取失败的不算（原因已经显示在它那一行），停用的也不算。
     */
    const awaitingReadings = (inventory) => list(inventory.providers).some((provider) => accountsOf(provider).some((account) => account.enabled !== false
      && ((account.quotaSource === 'stale' && text(account.quotaError) === null) || account.quotaErrorCode === 'no-reading')))

    /** 账号的各个冷却结束时刻（账号级的 cooldownUntil，以及宿主另给的按模型的 cooldowns[].until）。 */
    const cooldownTimes = (account) => [timeMs(account.cooldownUntil), ...records(account.cooldowns).map((entry) => timeMs(entry.until))].filter((ms) => ms !== null)
    /**
     * 「清除冷却」此刻有没有意义：宿主列了它，而且按本地时钟还有冷却没结束。宿主没给任何冷却时刻时照它列的来。
     * 冷却一到点按钮就收起，不用等下一次盘点。
     */
    const canClearCooldown = (account, now) => cooldownTimes(account).length === 0 || cooldownTimes(account).some((ms) => ms > now)

    /** 所有账号里最近的一次冷却结束时刻（毫秒）；没有就是 null。页面在那一刻重渲染，徽标和按钮不会停在旧状态。 */
    function nextCooldownEnd(inventory, now) {
      let next = null
      for (const provider of list(inventory && inventory.providers)) {
        for (const account of accountsOf(provider)) {
          for (const until of cooldownTimes(account)) if (until > now && (next === null || until < next)) next = until
        }
      }
      return next
    }

    /** 读数是旧的那些启用账号里，最旧的那个有多旧（毫秒）；没有旧读数是 null，有但不知道多旧是 NaN。 */
    function staleAge(provider) {
      const stale = accountsOf(provider).filter((account) => account.enabled !== false && account.quotaSource === 'stale')
      if (stale.length === 0) return provider.aggregate && provider.aggregate.stale === true ? NaN : null
      const ages = stale.map((account) => account.ageMs).filter(isNum)
      return ages.length === 0 ? NaN : Math.max(...ages)
    }

    /**
     * 主页（大卡、汇总卡）上一家的提醒：读数是旧的（只写多久之前，警示色）；有启用的账号要重新登录（或 key 被拒）：
     * 「账号名 · 重新登录」，红字。没有它们，旧读数和要登录的账号在主页上看起来和正常的一模一样。
     * @returns {Array<{ text: string, tone: 'warn' | 'danger' }>}
     */
    function flagsOf(t, provider) {
      const flags = []
      const age = staleAge(provider)
      if (age !== null) flags.push({ text: Number.isNaN(age) ? t('badge.staleUnknown') : ago(t, age), tone: 'warn' })
      for (const account of accountsOf(provider)) {
        if (account.enabled !== false && account.needsLogin === true) flags.push({ text: t('viaState', { name: nameOf(t, account), state: t(loginBadge(account)) }), tone: 'danger' })
      }
      // key 池没有当前 key：额度读数照样好看，这条路由却每个请求都失败——主页上不能画成平常的可用。
      if (noCurrentKey(provider)) flags.push({ text: t('flag.noCurrentKey'), tone: 'danger' })
      return flags
    }

    /**
     * 一家没有窗口读数也没有余额时，主页上那个大字写什么：
     *   没有账号 → 「未接入」（不带原因：还没接入不是出错）；账号全停用 → 「已停用」；
     *   读取失败（宿主给了原因）→ 「查不到」+ 原因；其余（读数都过了重置时刻、或还没读过）→ 「待刷新」。
     * @returns {{ kind: 'none' | 'disabled' | 'failed' | 'pending', value: string, tone: 'normal' | 'unknown', reason: string | null }}
     */
    function headlineOf(t, provider) {
      const accounts = accountsOf(provider)
      if (aggregateOf(provider).totalCount === 0 || accounts.length === 0) return { kind: 'none', value: t('notConnected'), tone: 'normal', reason: null }
      if (accounts.every((account) => account.enabled === false)) return { kind: 'disabled', value: t('badge.disabled'), tone: 'unknown', reason: null }
      const reason = reasonOf(provider)
      if (reason !== null) return { kind: 'failed', value: t('unknown'), tone: 'unknown', reason }
      return { kind: 'pending', value: t('pending'), tone: 'unknown', reason: null }
    }

    // ── 格式化（主页的规则照原型主页，详情页的规则照原型详情页） ──

    function timeMs(value) {
      if (isNum(value)) return value
      if (typeof value !== 'string' || value === '') return null
      const ms = Date.parse(value)
      return Number.isFinite(ms) ? ms : null
    }
    const pad2 = (value) => String(value).padStart(2, '0')
    /** 本地时刻 HH:MM（详情页带秒）。 */
    function clock(ms, withSeconds) {
      const date = new Date(ms)
      return pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + (withSeconds ? ':' + pad2(date.getSeconds()) : '')
    }
    /** 本地「月-日 时:分」（切号记录：可能是几天前的事，只写时刻分不清是哪一天）。 */
    const dayClock = (ms) => pad2(new Date(ms).getMonth() + 1) + '-' + pad2(new Date(ms).getDate()) + ' ' + clock(ms, false)
    const money = (amount) => amount.toFixed(2)
    /** 气泡里的金额照原型带币种符号：美元 $，人民币 ¥，其余只写数字（币种另写在前面）。负数照实写，负号在符号前面。 */
    const moneyWithSign = (amount, unit) => (amount < 0 ? '-' : '') + (unit === 'USD' ? '$' : unit === 'CNY' ? '¥' : '') + Math.abs(amount).toFixed(2)
    /** 一笔余额的「充值 … · 赠金 …」（照原型 DeepSeek 余额卡）；宿主没给的那一部分不写，两部分都没给是 null。 */
    function splitText(t, entry) {
      const parts = []
      if (isNum(entry.toppedUp)) parts.push(t('balance.toppedUp', { amount: moneyWithSign(entry.toppedUp, entry.unit) }))
      if (isNum(entry.granted)) parts.push(t('balance.granted', { amount: moneyWithSign(entry.granted, entry.unit) }))
      return parts.length === 0 ? null : parts.join(' · ')
    }

    /** 主页百分比：整数原样，非整数一位小数。 */
    const percentText = (value) => (Number.isInteger(value) ? String(value) : value.toFixed(1))
    /** 主页色调：≤15 红，<35 黄，其余正常；读不到是 unknown。 */
    const toneOf = (value) => (!isNum(value) ? 'unknown' : value <= 15 ? 'danger' : value < 35 ? 'warn' : 'normal')
    /** 详情页百分比：先夹到 0–100，再四舍五入到 0.1，整数不带小数。 */
    function detailPercent(value) {
      const percent = Math.round(Math.max(0, Math.min(100, value)) * 10) / 10
      return Number.isInteger(percent) ? String(percent) : percent.toFixed(1)
    }
    const detailTone = (value) => (!isNum(value) ? 'unknown' : value <= 15 ? 'danger' : value < 35 ? 'warn' : 'ok')

    /** 主页的重置文案：只到天；没有重置时刻返回 null。 */
    function resetText(t, at, now) {
      const ms = timeMs(at)
      if (ms === null) return null
      const minutes = Math.max(0, Math.round((ms - now) / 60000))
      if (minutes === 0) return t('reset.done')
      if (minutes >= 1440) return t('reset.days', { d: Math.floor(minutes / 1440) })
      if (minutes >= 60) return minutes % 60 === 0 ? t('reset.hours', { h: minutes / 60 }) : t('reset.hoursMinutes', { h: Math.floor(minutes / 60), m: minutes % 60 })
      return t('reset.minutes', { m: minutes })
    }
    /** 详情页的重置文案：到「天 + 小时」。 */
    function countdownText(t, at, now) {
      const ms = timeMs(at)
      if (ms === null) return ''
      if (ms - now <= 0) return t('reset.done')
      const minutes = Math.round((ms - now) / 60000)
      if (minutes < 60) return t('reset.minutes', { m: minutes })
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return minutes % 60 === 0 ? t('reset.hours', { h: hours }) : t('reset.hoursMinutes', { h: hours, m: minutes % 60 })
      return hours % 24 === 0 ? t('reset.days', { d: hours / 24 }) : t('reset.daysHours', { d: Math.floor(hours / 24), h: hours % 24 })
    }
    /**
     * 读数旧了的提醒只写多久之前（用户：「旧读数直接显示 xxxx 前就好」）。不足一分钟也写「1 分钟前」：
     * ChatGPT 用量高时有效期不到一分钟，这时写「刚刚」，配着警示色自相矛盾。
     */
    function ago(t, ms) {
      const minutes = Math.max(1, Math.floor(ms / 60000))
      if (minutes < 60) return t('ago.minute', { n: minutes })
      if (minutes < 1440) return t('ago.hour', { n: Math.floor(minutes / 60) })
      return t('ago.day', { n: Math.floor(minutes / 1440) })
    }

    const WINDOW_KINDS = ['5h', 'weekly', 'monthly', '7d_oi', 'rolling']
    /** Claude 的 Fable 池有自己的写法，其余 scope 原样显示。 */
    const SCOPE_NAMES = { fable: 'Fable' }
    /**
     * Antigravity 的两个池照归档版写，池名和窗口写在一起：「Gemini 5h」「Gemini 周」「Claude + GPT-OSS 5h（共享）」。
     * 前两个键是 agy 自己报的范围名，后两个是原型演示数据里的 id。归档版还有一个 Argon 周池，现在没有了。
     */
    const POOLS = {
      'Gemini Models': { name: 'Gemini', shared: false },
      'Claude and GPT models': { name: 'Claude + GPT-OSS', shared: true },
      google: { name: 'Gemini', shared: false },
      anthropic: { name: 'Claude + GPT-OSS', shared: true },
    }
    /** 属于上面两个池的窗口返回它的名字，别的返回 null。主页、详情页、气泡用的是同一个名字。 */
    const poolLabel = (t, window) => {
      if (text(window.scope) === null || !Object.prototype.hasOwnProperty.call(POOLS, window.scope)) return null
      const pool = POOLS[window.scope]
      const kind = ['5h', 'weekly', 'monthly'].includes(window.kind) ? t('pool.' + window.kind) : WINDOW_KINDS.includes(window.kind) ? t('window.' + window.kind) : t('window.other')
      return pool.name + ' ' + kind + (pool.shared ? t('pool.shared') : '')
    }
    const scopePrefix = (window) => (text(window.scope) === null ? '' : (Object.prototype.hasOwnProperty.call(SCOPE_NAMES, window.scope) ? SCOPE_NAMES[window.scope] : window.scope) + ' · ')
    /** 主页的窗口名：「5 小时 / 本周 / 本月」，scope 写在前面；宿主没认出来的种类写「其他窗口」（和详情页一致）。 */
    const windowLabel = (t, window) => poolLabel(t, window) || scopePrefix(window) + (WINDOW_KINDS.includes(window.kind) ? t('window.' + window.kind) : t('window.other'))
    /** 气泡里账号那几行的窗口名：和主页一样，只是「5 小时」写成「5h」（收起时要挤在一行里）。 */
    const bubbleLabel = (t, window) => poolLabel(t, window) || (window.kind === '5h' ? scopePrefix(window) + t('window.5hShort') : windowLabel(t, window))
    /** 详情页的窗口名：「5h 窗口 / 周窗口 / 月窗口」。 */
    const detailLabel = (t, window) => poolLabel(t, window) || scopePrefix(window) + t('dwindow.' + (WINDOW_KINDS.includes(window.kind) ? window.kind : 'other'))

    // ── 浮动小人的本地状态（只在浏览器里；浮动层和页头的开关都读写这里） ──

    /** 存储不可用（隐私模式之类）时的内存副本，让开关在本次会话里照常生效。 */
    let floatMemory = null

    /** @returns {{ enabled: string[], pos: Record<string, { x: number, y: number }> }} 缺省只开 whale；不认识的 id 丢掉。 */
    function readFloat() {
      if (floatMemory !== null) return floatMemory
      const fallback = { enabled: ['whale'], pos: {} }
      try {
        const saved = JSON.parse(localStorage.getItem(FLOAT_KEY))
        if (saved === null || typeof saved !== 'object') return fallback
        const enabled = Array.isArray(saved.enabled)
          ? saved.enabled.filter((id, index, all) => MASCOT_IDS.includes(id) && all.indexOf(id) === index)
          : fallback.enabled
        const pos = {}
        for (const id of MASCOT_IDS) {
          const point = saved.pos && saved.pos[id]
          if (point && isNum(point.x) && isNum(point.y)) pos[id] = { x: point.x, y: point.y }
        }
        return { enabled, pos }
      } catch (_) {
        return fallback
      }
    }

    /**
     * 改浮动小人的状态。每次都先从存储里读出最新的再改——开关不会用旧副本盖掉拖动后存下的位置——
     * 然后写回并广播，页头的开关和浮动层随即同步。
     * @param {(state: ReturnType<typeof readFloat>) => ReturnType<typeof readFloat>} change
     */
    function updateFloat(change) {
      const next = change(readFloat())
      try {
        localStorage.setItem(FLOAT_KEY, JSON.stringify(next))
        floatMemory = null
      } catch (_) {
        floatMemory = next
      }
      window.dispatchEvent(new Event(FLOAT_EVENT))
      return next
    }

    function useFloatState() {
      const [state, setState] = useState(readFloat)
      useEffect(() => {
        const sync = () => setState(readFloat())
        // 别的标签页写成功了：存储里的才是最新的，本标签页先前写不进去时留的内存副本作废。
        const fromOtherTab = (event) => {
          if (event.key !== null && event.key !== undefined && event.key !== FLOAT_KEY) return
          floatMemory = null
          sync()
        }
        window.addEventListener(FLOAT_EVENT, sync)
        window.addEventListener('storage', fromOtherTab)
        return () => {
          window.removeEventListener(FLOAT_EVENT, sync)
          window.removeEventListener('storage', fromOtherTab)
        }
      }, [])
      return state
    }

    /** 订阅页是不是在前台。页面挂着的时候浮动小人整层不画（位置和开关都还在存储里，离开页面就回来）。 */
    const foreground = (() => {
      let count = 0
      const watchers = new Set()
      const notify = () => { for (const watcher of watchers) watcher() }
      return {
        /** 页面挂载时调用，返回值在卸载时调用。 */
        enter() {
          count += 1
          notify()
          return () => { count = Math.max(0, count - 1); notify() }
        },
        getSnapshot: () => count > 0,
        subscribe(watcher) { watchers.add(watcher); return () => { watchers.delete(watcher) } },
      }
    })()

    // ── 小工具：Esc 栈、进出场、时钟 ──

    const useStore = (source) => useSyncExternalStore(source.subscribe, source.getSnapshot)

    /** 组件还挂着吗（异步结果回来时用）。 */
    function useLive() {
      const live = useRef(true)
      useEffect(() => { live.current = true; return () => { live.current = false } }, [])
      return live
    }

    /**
     * Esc 只交给最上面的那一层：后打开的先关，一次只关一层。和宿主自己的各层也按同一个规矩排：
     * 别处已经用掉的 Esc 不再处理；宿主的弹窗开在上面时让给它；自己处理了就把这次按键标成已用掉。
     * 在 document 上听——宿主的快捷键总管在 window 上，轮到它时看到的是一次用过的 Esc，
     * 收气泡的那一下不会被它算进「连按两次 Esc 停止生成」。
     */
    const escapeStack = []
    const hostModalOnTop = () => Boolean(primitives) && typeof primitives.isBehindModal === 'function' && primitives.isBehindModal(document.body)
    function onEscape(event) {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey
        || escapeStack.length === 0 || hostModalOnTop()) return
      event.preventDefault()
      // 按住不放时的自动重复不是新的一次按键：第一下关掉了最上面那层，重复的那些不再往下关（和宿主的弹窗层一样）。
      if (event.repeat) return
      escapeStack[escapeStack.length - 1].current()
    }
    function useEscape(active, handler) {
      const latest = useRef(handler)
      latest.current = handler
      useEffect(() => {
        if (!active) return undefined
        if (escapeStack.length === 0) document.addEventListener('keydown', onEscape)
        escapeStack.push(latest)
        return () => {
          const index = escapeStack.lastIndexOf(latest)
          if (index !== -1) escapeStack.splice(index, 1)
          if (escapeStack.length === 0) document.removeEventListener('keydown', onEscape)
        }
      }, [active])
    }

    /** 开关式的东西（弹层）：关掉后再留一小段时间放退场动画。 */
    function usePresence(open) {
      const [mounted, setMounted] = useState(open)
      useEffect(() => {
        if (open) { setMounted(true); return undefined }
        const timer = setTimeout(() => setMounted(false), EXIT_MS)
        return () => clearTimeout(timer)
      }, [open])
      return { mounted: open || mounted, closing: !open && mounted }
    }

    /** 有内容的东西（弹窗）：内容变成 null 后，把最后一份内容再留一小段时间放退场动画。 */
    function useLingering(value) {
      const [shown, setShown] = useState(value)
      useEffect(() => {
        if (value !== null) { setShown(value); return undefined }
        const timer = setTimeout(() => setShown(null), EXIT_MS)
        return () => clearTimeout(timer)
      }, [value])
      return { value: value !== null ? value : shown, closing: value === null && shown !== null }
    }

    /** 当前时刻。每隔一段、以及到 wakeAt 那一刻各重渲染一次：倒计时不会停在旧值上，冷却一结束界面就跟着变。 */
    function useNow(intervalMs, wakeOf) {
      const [now, setNow] = useState(() => Date.now())
      const wakeAt = wakeOf(now)
      useEffect(() => {
        // now 是上一次重渲染时的时刻，可能已经过去一会儿了：等多久要按此刻算。
        const wait = wakeAt === null ? intervalMs : Math.max(0, Math.min(intervalMs, wakeAt - Date.now() + 50))
        const timer = setTimeout(() => setNow(Date.now()), wait)
        return () => clearTimeout(timer)
      }, [now, intervalMs, wakeAt])
      return now
    }

    function icon(name) {
      const paths = {
        refresh: 'M20 7v5h-5 M4 17v-5h5 M6.1 7a7 7 0 0 1 11.55-2L20 8 M4 16l2.35 3A7 7 0 0 0 17.9 17',
        sliders: 'M4 7h16 M4 17h16 M8 4v6 M16 14v6',
      }
      return h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: paths[name] }))
    }

    /** 图片加载失败时换成缩略图（只换一次）。 */
    const fallbackTo = (file) => (event) => {
      const image = event.currentTarget
      if (image.dataset.fallback === '1') return
      image.dataset.fallback = '1'
      image.src = assetUrl(file)
    }

    // ── 两个页面和浮动气泡都用的额度小件 ──

    /**
     * 余额：币种 + 两位小数。给了 t 的（账号卡）在宿主给出充值 / 赠金时，每个币种一行，右边写「充值 … · 赠金 …」
     * （照原型的 DeepSeek 余额卡）；主页和总额度只写总数。
     */
    function Balances({ t, balances }) {
      const lines = balances.map((entry) => (t === undefined ? null : splitText(t, entry)))
      const split = lines.some((line) => line !== null)
      return h('div', { className: 'p-money' + (split ? ' fsub-money-rows' : '') }, balances.map((entry, index) => h('div', { key: entry.unit },
        h('span', { className: 'p-currency' }, entry.unit), h('strong', null, money(entry.amount)),
        lines[index] === null ? null : h('span', { className: 'fsub-split' }, lines[index]))))
    }

    /** 主页的一条窗口：名字、「剩余 N%」、条、重置时间。读不到时只有名字和空条；色调只看数值（0% 一律红）。 */
    function QuotaWindow({ t, row, now }) {
      const value = isNum(row.remainingPercent) ? row.remainingPercent : null
      const tone = toneOf(value)
      const reset = resetText(t, row.resetsAt, now)
      return h('div', { className: 'p-window' },
        h('div', { className: 'p-window-head' },
          h('span', null, windowLabel(t, row)),
          value === null ? null : h('span', { 'data-tone': tone }, t('remaining', { percent: percentText(value) }))),
        h('div', { className: 'p-track' }, value === null ? null : h('i', { 'data-tone': tone, style: { width: Math.max(1, Math.min(100, value)) + '%' } })),
        reset === null ? null : h('span', { className: 'p-reset' }, reset))
    }

    /**
     * 详情页的一条额度：名字、「剩余 N%」、通栏的条、重置时间。0 也画一小截（红的，读数旧了也是）；读不到不画填充、不写数字。
     */
    function Group({ t, label, value, reset, now }) {
      const known = isNum(value)
      const tone = detailTone(value)
      const percent = known ? detailPercent(value) : null
      const countdown = countdownText(t, reset, now)
      return h('div', { className: 'sbh-group ' + tone },
        h('span', { className: 'label' }, label),
        known ? h('span', { className: 'pct ' + (tone === 'ok' ? 'neutral' : tone) }, t('remaining', { percent })) : null,
        h('div', { className: 'sbh-bar' + (tone === 'warn' || tone === 'danger' ? ' ' + tone : ''), role: 'img', 'aria-label': known ? t('remaining', { percent }) : t('unknown') },
          known ? h('i', { style: { width: Math.max(1, Math.min(100, value)) + '%' } }) : null),
        countdown === '' ? null : h('span', { className: 'sbh-reset' }, countdown))
    }

    // ════════════════════════════════════════════════════════════════════
    // 2 页面「订阅与余额」
    // ════════════════════════════════════════════════════════════════════

    // ── 页头的浮动小人开关 ──

    function FloatControls({ t }) {
      const state = useFloatState()
      const toggle = (id) => updateFloat((current) => ({
        ...current,
        enabled: current.enabled.includes(id) ? current.enabled.filter((other) => other !== id) : [...current.enabled, id],
      }))
      return h('div', { className: 'p-float-controls' }, MASCOTS.map((mascot) => h('div', { className: 'p-float-row', key: mascot.id },
        h('img', { src: assetUrl('thumb-char-' + mascot.id + '.png'), alt: '' }),
        h('span', null, mascot.name),
        h('button', {
          type: 'button', className: 'p-switch', role: 'switch', 'aria-checked': state.enabled.includes(mascot.id),
          'aria-label': t('floatSwitch', { name: mascot.name }), onClick: () => toggle(mascot.id),
        }, h('i')))))
    }

    function FloatMenu({ t }) {
      const [open, setOpen] = useState(false)
      const anchor = useRef(null)
      const state = useFloatState()
      const presence = usePresence(open)
      useEffect(() => {
        if (!open) return undefined
        const outside = (event) => { if (anchor.current && !anchor.current.contains(event.target)) setOpen(false) }
        document.addEventListener('pointerdown', outside)
        return () => document.removeEventListener('pointerdown', outside)
      }, [open])
      useEscape(open, () => setOpen(false))
      return h('div', { className: 'p-menu-anchor', ref: anchor },
        h('button', { type: 'button', className: 'p-icon-button', 'aria-label': t('floatSettings'), 'aria-expanded': open, onClick: () => setOpen(!open) }, icon('sliders')),
        presence.mounted ? h('div', { className: 'p-popover', 'data-closing': presence.closing ? 'true' : undefined },
          h('h2', null, t('floatTitle'), h('span', { className: 'p-count' }, state.enabled.length + '/' + MASCOTS.length)),
          h(FloatControls, { t })) : null)
    }

    // ── 主页：大卡 ──

    /**
     * 账号数。带着别家的系列（DeepSeek + OpenCode）分开数：大卡「1 个 API · 2 个 OpenCode」，汇总卡「1 API + 2 OpenCode」；
     * 没有自己供应商的（GLM + OpenCode）、自己那家还没接入的，只数归来的。自己那家有登录的号时写「N 个账号」，不写成 API。只数这个小人名下的，从不跨小人相加。
     */
    function countText(t, series, short) {
      const own = series.provider === null ? 0 : aggregateOf(series.provider).totalCount
      if (series.extras.length === 0) return t('accounts', { count: own })
      const first = !series.quota.includes(series.provider) ? null
        : series.provider.kind !== 'key' || accountsOf(series.provider).some((account) => account.origin !== 'credential')
          ? t('accounts', { count: own })
          : t(short ? 'countApiShort' : 'countApi', { count: own })
      const rest = series.extras.map((extra) => t(short ? 'countViaShort' : 'countVia', { count: aggregateOf(extra).totalCount, name: titleOf(extra) }))
      return [first, ...rest].filter((part) => part !== null).join(short ? ' + ' : ' · ')
    }
    /** 归来的一家那一块里、小标题下面的「同一份额度」。 */
    function SharedNote({ t, series, extra }) {
      const note = sharedText(t, series, extra)
      return note === null ? null : h('div', { className: 'fsub-shared', 'data-shared': extra.id }, note)
    }
    const countOf = (series) => series.sections.reduce((sum, provider) => sum + aggregateOf(provider).totalCount, 0)

    /** 读数旧了（警示色，只写多久之前）、要重新登录（红字）这类提醒：一行一条。 */
    function Flags({ flags, className }) {
      return flags.length === 0 ? null : h('div', { className: 'fsub-flags' }, flags.map((flag, index) => h('span', { className, 'data-tone': flag.tone, key: index }, flag.text)))
    }

    /**
     * 大卡里一家的内容：余额、各窗口、提醒、读不到时宿主给的原因。什么读数都没有时写和汇总卡一样的那个词
     * （未接入 / 已停用 / 查不到 / 待刷新），大卡不会空着。还没有账号的只写「未接入」。
     */
    function HeroBody({ t, provider, now }) {
      const summary = aggregateOf(provider)
      const blank = summary.windows.length === 0 && summary.balances.length === 0
      const headline = headlineOf(t, provider)
      if (headline.kind === 'none' && blank) return h('div', { className: 'p-empty' }, headline.value)
      const reason = blank ? headline.reason : reasonOf(provider)
      return h(React.Fragment, null,
        summary.balances.length > 0 ? h(Balances, { balances: summary.balances }) : null,
        summary.windows.length > 0 ? h('div', { className: 'p-windows' },
          summary.windows.map((row, index) => h(QuotaWindow, { t, row, now, key: index }))) : null,
        blank ? h('div', { className: 'p-empty fsub-headline', 'data-tone': headline.tone }, headline.value) : null,
        h(Flags, { flags: flagsOf(t, provider), className: 'p-reset' }),
        reason === null ? null : h('div', { className: 'fsub-reason' }, reason))
    }

    function Hero({ t, series, now, onOpen }) {
      return h('div', {
        className: 'p-hero', 'data-series': series.id, role: 'button', tabIndex: 0, 'aria-label': t('openDetail', { name: series.name }), onClick: onOpen,
        onKeyDown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpen() } },
      },
      h('div', { className: 'p-art' }, h('img', { src: assetUrl('idle-char-' + series.id + '-512.webp'), alt: series.name, draggable: false, onError: fallbackTo('thumb-char-' + series.id + '.png') })),
      h('div', { className: 'p-hero-info' },
        h('div', { className: 'p-hero-heading' }, h('h2', null, series.name), countOf(series) > 0 ? h('span', { className: 'p-count' }, countText(t, series, false)) : null),
        series.sections.length === 0 ? h('div', { className: 'p-empty' }, t('notConnected')) : null,
        series.quota.includes(series.provider) ? h(HeroBody, { t, provider: series.provider, now }) : null,
        series.extras.map((extra) => h(React.Fragment, { key: extra.id },
          h('div', { className: 'p-source-label' }, titleOf(extra)),
          h(SharedNote, { t, series, extra }),
          h(HeroBody, { t, provider: extra, now })))))
    }

    // ── 主页：汇总卡 ──

    /** 归到这个系列名下的别家在汇总卡上的那一行：优先本周，其次最紧的窗口；没有账号不写；有账号却没有读数写那个词或原因。 */
    function viaLine(t, extra) {
      const summary = aggregateOf(extra)
      const weekly = summary.windows.find((window) => window.kind === 'weekly' && isNum(window.remainingPercent))
      const row = weekly || summary.tightest
      if (row) return t('viaRemaining', { name: titleOf(extra), window: windowLabel(t, row), percent: percentText(row.remainingPercent) })
      if (summary.balances.length > 0 || summary.totalCount === 0 || accountsOf(extra).length === 0) return null
      const headline = headlineOf(t, extra)
      return t('viaState', { name: titleOf(extra), state: headline.reason || headline.value })
    }

    function SummaryCard({ t, series, now, onOpen }) {
      const provider = series.main
      // 当头的是归来的一家（GLM 名下只有 OpenCode，或自己那家还没接入）：小字前面写明是谁的。
      const lent = provider !== series.provider
      const summary = aggregateOf(provider)
      const head = summary.tightest
      let value
      let tone = 'normal'
      let sub = null
      let reason = reasonOf(provider)
      if (head !== null) {
        const match = summary.windows.find((window) => window.kind === head.kind && text(window.scope) === text(head.scope))
        const reset = match ? resetText(t, match.resetsAt, now) : null
        value = t('remaining', { percent: percentText(head.remainingPercent) })
        tone = toneOf(head.remainingPercent)
        sub = windowLabel(t, head) + (reset === null ? '' : ' · ' + reset)
      } else if (summary.balances.length > 0) {
        value = money(summary.balances[0].amount) + ' ' + summary.balances[0].unit
        sub = summary.balances.slice(1).map((entry) => money(entry.amount) + ' ' + entry.unit).join(' · ') || null
      } else {
        const headline = headlineOf(t, provider)
        value = headline.value
        tone = headline.tone
        reason = headline.reason
      }
      if (lent) sub = sub === null ? titleOf(provider) : titleOf(provider) + ' · ' + sub
      const lines = series.quota.slice(1).map((extra) => viaLine(t, extra)).filter((line) => line !== null)
      const shared = series.extras.map((extra) => ({ id: extra.id, note: sharedText(t, series, extra) })).filter((entry) => entry.note !== null)
      return h('button', { type: 'button', className: 'p-summary', 'data-series': series.id, onClick: onOpen, 'aria-label': t('openDetail', { name: series.name }) },
        h('span', { className: 'p-summary-head' },
          h('span', { className: 'p-summary-name' }, h('i', { className: 'p-status', 'data-state': seriesState(series) }), series.name),
          h('span', { className: 'p-count' }, countText(t, series, true))),
        h('strong', { className: 'p-summary-value', 'data-tone': tone }, value),
        sub === null ? null : h('span', { className: 'p-summary-sub' }, sub),
        reason === null ? null : h('span', { className: 'p-summary-sub' }, reason),
        flagsOf(t, provider).map((flag, index) => h('span', { className: 'p-summary-sub', 'data-tone': flag.tone, key: 'flag' + index }, flag.text)),
        lines.map((line, index) => h('span', { className: 'p-summary-sub', key: index }, line)),
        shared.map((entry) => h('span', { className: 'p-summary-sub', 'data-shared': entry.id, key: 'shared-' + entry.id }, entry.note)))
    }

    // ── 提示：读取 / 刷新 / 取消登录失败的原文 ──

    /**
     * @param {{ loadError: string | null, alerts: { errors: string[], failures: any[], notes: string[] } | null, accounts?: Record<string, any>, inventory: any, only?: string[] }} props
     *   accounts：账号动作的失败里卡片不在页面上时出的那些（只在主页列出）
     */
    function Alerts({ t, loadError, alerts, accounts, inventory, only }) {
      const lines = []
      const named = (failure) => {
        const provider = list(inventory && inventory.providers).find((entry) => entry.id === failure.provider)
        const account = accountsOf(provider).find((entry) => entry.accountId === failure.accountId)
        return t('failure', {
          provider: provider ? titleOf(provider) : String(failure.provider),
          account: account ? nameOf(t, account) : String(failure.accountId),
          message: text(failure.message) || text(failure.code) || t('unknown'),
        })
      }
      if (loadError !== null) lines.push(loadError)
      if (alerts !== null) {
        lines.push(...alerts.errors)
        for (const failure of alerts.failures) if (!only || only.includes(failure.provider)) lines.push(named(failure))
      }
      for (const entry of Object.values(accounts || {})) if (entry.unseen && entry.error !== '') lines.push(named({ provider: entry.provider, accountId: entry.accountId, message: entry.error }))
      // 不算失败的宿主原话：同一处，普通字色。
      const notes = alerts !== null ? list(alerts.notes) : []
      if (lines.length === 0 && notes.length === 0) return null
      return h(React.Fragment, null,
        lines.length === 0 ? null : h('div', { className: 'fsub-alerts', role: 'alert' }, lines.map((line, index) => h('div', { className: 'sbh-err', key: index }, line))),
        notes.length === 0 ? null : h('div', { className: 'fsub-alerts', role: 'status' }, notes.map((line, index) => h('div', { className: 'fsub-note', key: index }, line))))
    }

    // ── 详情页：账号卡 ──

    /** 账号动作的固定排列顺序（原型的先后：停用 / 启用 → 设为当前 → 重新登录 → 清除冷却 → 移除）；只画盘点里 actions 列出的。 */
    const ACTION_ORDER = ['refresh', 'enable', 'disable', 'pin', 'unpin', 'rename', 'relogin', 'set-key', 'clear-cooldown', 'remove']

    /** 登录方式的四个种类（契约 §1 login.methods[].kind）；宿主没写种类时按 id 认（和宿主 core/ids.js 的 loginKindOf 一样）。 */
    const LOGIN_KINDS = ['oauth', 'device', 'token', 'api-key']
    const KIND_BY_ID = { oauth: 'oauth', device: 'device', token: 'token', 'api-key': 'api-key' }
    /** 一种登录方式的种类；认不出是 null（不猜）。 */
    const kindOf = (method) => (LOGIN_KINDS.includes(method.kind) ? method.kind : Object.prototype.hasOwnProperty.call(KIND_BY_ID, method.id) ? KIND_BY_ID[method.id] : null)
    /** 填 API key 的那种：不走登录流程，走 /credentials/set。 */
    const isKeyMethod = (method) => kindOf(method) === 'api-key'
    /** 盘点里这家列出的登录方式；其中走官方登录流程的（不是 API key 的）。 */
    const methodsOf = (provider) => records(provider.login && provider.login.methods).filter((method) => text(method.id) !== null)
    const flowMethods = (provider) => methodsOf(provider).filter((method) => !isKeyMethod(method))
    /** 工具条上这种方式的按钮：按种类写本插件的词（认不出种类才用宿主给的说法）；实验性的照用户的决定标出来。 */
    function methodButton(t, method) {
      const kind = kindOf(method)
      const label = kind === null ? text(method.label) || method.id : t('login.kind.' + kind)
      return method.experimental === true ? t('login.experimental', { label }) : label
    }
    /** 方式的短名：账号卡上「这个号是怎么登录的」、弹窗标题里用。 */
    const methodName = (t, method) => (kindOf(method) === null ? text(method.label) || method.id : t('method.' + kindOf(method)))

    function AccountCard({ t, provider, account, attributed, now, service, activity, onRelogin, onKey }) {
      const target = { accountId: account.accountId, provider: provider.id }
      const key = activity.accountKey(provider.id, account.accountId)
      // 进度和失败原文放在组件之外：离开详情页时请求照样跑完，回来还看得到结果。
      const entry = useStore(activity.source).accounts[key]
      const [editing, setEditing] = useState(false)
      const [armed, setArmed] = useState(false)
      const nameInput = useRef(null)
      const card = useRef(null)
      const editor = usePresence(editing)
      /** 改过一次名之后，名字再出现时淡入（和编辑框的退场接上）。 */
      const swapped = useRef(false)
      const listed = list(account.actions)
      const actions = ACTION_ORDER.filter((id) => listed.includes(id) && (id !== 'clear-cooldown' || canClearCooldown(account, now)))
      const cooldownEnd = timeMs(account.cooldownUntil)
      const cooling = cooldownEnd !== null && cooldownEnd > now
      const windows = windowsOf(account)
      const balances = accountBalances(account)
      const reason = text(account.quotaError)
      const flows = flowMethods(provider)
      // 这家有几种登录方式时，标出这个账号用的是哪一种（和工具条上的按钮按同一个种类称呼）。
      const auth = flows.length > 1 ? flows.find((method) => method.id === account.auth) : undefined
      // 重新登录沿用这个账号原来的登录方式；不知道原来是哪种就让宿主挑。
      const reloginMethod = flows.find((method) => method.id === account.auth) || null
      const pending = entry ? entry.pending : null
      const error = entry ? entry.error : ''
      const busy = pending !== null

      useEffect(() => activity.mount(key), [activity, key])
      useEscape(editing, () => close())
      // 「确认移除」不会一直亮着：几秒不点、或焦点离开，就退回「移除」。
      useEffect(() => {
        if (!armed) return undefined
        const timer = setTimeout(() => setArmed(false), 4000)
        return () => clearTimeout(timer)
      }, [armed])
      // 编辑框退场后焦点不落空：交回「重命名」按钮。
      useEffect(() => {
        if (editor.mounted || !swapped.current || !card.current) return
        const focused = document.activeElement
        if (focused === null || focused === document.body || !focused.isConnected) {
          const again = card.current.querySelector('[data-action=rename]')
          if (again) again.focus({ preventScroll: true })
        }
      }, [editor.mounted])

      const run = (action, task) => {
        setArmed(false)
        activity.runAccount(target, action, task)
      }
      const close = () => { swapped.current = true; setEditing(false) }
      const saveName = () => {
        const input = nameInput.current
        const label = input ? input.value.trim() : ''
        close()
        if (label !== '' && label !== nameOf(t, account)) run('rename', () => service.account('rename', { accountId: account.accountId, label }))
      }
      const handlers = {
        refresh: () => run('refresh', () => service.refresh({ provider: provider.id, accountId: account.accountId })),
        pin: () => run('pin', () => service.account('pin', target)),
        unpin: () => run('unpin', () => service.account('unpin', target)),
        enable: () => run('enable', () => service.account('enable', target)),
        disable: () => run('disable', () => service.account('disable', target)),
        rename: () => { activity.clearAccount(key); setEditing(true) },
        relogin: () => onRelogin(provider, reloginMethod, account),
        'set-key': () => onKey(provider, account),
        'clear-cooldown': () => run('clear-cooldown', () => service.clearCooldown(target)),
        // 移除原生账号时宿主会去远端注销；远端没有确认时账号照样移除了，宿主的原话写进页面的提示（不算失败）。
        remove: () => {
          if (!armed) { setArmed(true); return }
          run('remove', () => service.account('remove', target).then((result) => {
            const revoke = result && result.revoke
            if (revoke && revoke.ok === false && text(revoke.message) !== null) activity.note(revoke.message)
            return result
          }))
        },
      }
      const badge = (key, tone, label) => h('span', { className: 'sbh-badge' + (tone === '' ? '' : ' ' + tone), key }, label)

      return h('section', { className: 'sbh-account' + (account.enabled === false ? ' muted' : ''), 'data-account': account.accountId, 'aria-busy': busy ? 'true' : undefined, ref: card },
        h('div', { className: 'sbh-account-head' },
          h('span', { className: 'sbh-dot' + accountDot(account, cooling) }),
          editor.mounted
            ? h('span', { className: 'fsub-rename', key: 'editor', 'data-closing': editor.closing ? 'true' : undefined },
              h('input', {
                ref: nameInput, className: 'sbh-input', defaultValue: nameOf(t, account), 'aria-label': t('act.rename'), maxLength: 80, autoFocus: true, readOnly: editor.closing,
                // 输入法还在组字时的回车是在选字，不是提交。
                onKeyDown: (event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && !editor.closing) saveName() },
              }),
              h('button', { type: 'button', className: 'sbh-mini', disabled: editor.closing, onClick: saveName }, t('save')),
              h('button', { type: 'button', className: 'sbh-mini', disabled: editor.closing, onClick: close }, t('cancel')))
            : h('span', { className: 'sbh-name' + (swapped.current ? ' fsub-swap-in' : ''), key: 'name' }, nameOf(t, account)),
          isCurrent(provider, account) ? badge('current', 'active', t('badge.current')) : null,
          text(account.plan) === null ? null : badge('plan', '', account.plan),
          auth ? badge('auth', '', methodName(t, auth)) : null,
          attributed ? badge('via', '', t('badge.via', { name: titleOf(provider) })) : account.origin === 'default' ? badge('origin', '', t('badge.system')) : null,
          account.needsLogin === true ? badge('login', 'danger', t(loginBadge(account))) : null,
          account.enabled === false ? badge('disabled', 'off', t('badge.disabled')) : null,
          cooling ? badge('cooling', 'warn', t('badge.cooling', { time: clock(cooldownEnd, false) })) : null,
          account.quotaSource === 'stale' ? badge('stale', 'warn', isNum(account.ageMs) ? ago(t, account.ageMs) : t('badge.staleUnknown')) : null,
          isNum(account.multiplier) && account.multiplier !== 1 ? badge('multiplier', '', t('badge.multiplier', { value: account.multiplier })) : null,
          // 第二行的联系方式：邮箱，原样写。
          text(account.email) !== null && account.email !== nameOf(t, account) ? h('span', { className: 'sbh-email' }, account.email) : null),
        reason === null ? null : h('div', { className: 'fsub-reason' }, reason),
        balances.length > 0 ? h(Balances, { t, balances }) : null,
        windows.map((window, index) => h(Group, { key: index, t, label: detailLabel(t, window), value: remainingOf(window), reset: window.resetsAt, now })),
        windows.length === 0 && balances.length === 0 && reason === null ? h('div', { className: 'sbh-empty' }, t('pending')) : null,
        account.state === 'blocked' ? h('div', { className: 'sbh-err' }, t('exhausted')) : null,
        actions.length === 0 ? null : h('div', { className: 'sbh-acc-actions' }, actions.map((id) => h('button', {
          key: id, type: 'button', className: 'sbh-mini' + (id === 'remove' ? ' danger' : ''), 'data-action': id, disabled: busy,
          onClick: handlers[id], onBlur: id === 'remove' ? () => setArmed(false) : undefined,
        }, id === 'remove' && armed ? t('act.confirmRemove') : t('act.' + id)))),
        error === '' ? null : h('div', { className: 'sbh-err', role: 'alert' }, error))
    }

    // ── 详情页：「主动换号」开关与「最近切号」 ──

    /**
     * 「主动换号」开关只画在这几家：宿主的这个设置（POST /providers/auto-switch，盘点里每家的 autoSwitch）此刻真的改变插件的行为。
     * 值是开关旁边那句话：kimi、opencode 是 key 池的全局切号（只在明确的额度用尽时把池的当前 key 换成下一把，host/auto-switch.js）；
     * grok、chatgpt 是选号引擎（开着时，一次请求出内容之前遇到明确的额度用尽，在别的账号上重发这一次，当前账号不动，core/selection.js）：
     * 那句话也照实写开关两种情形都一样的老规矩：额度用尽或登录失效、还在冷却的号被之后的请求跳过，落到别的号上（契约 §1）；
     * grok 没有池，换的是这家别的账号；chatgpt 只在同一个池里换，不自动换号的池（rotation none）不看这个设置。
     * 别家的这个设置眼下只影响 ctx.forgeSubscription 的 acquire，插件自己没有一条路由用它：不画，免得有一个按了什么也不变的开关。
     * 同样的道理，这家没有一个照它换号的账号时也不画（rotatable）。
     * 订阅页的详情页与「模型与提供商」页（提供商的详情、全局设置）读写的是同一个字段，用的是同一个开关。
     */
    const ROTATION_NOTES = { kimi: 'rotation.note.key', opencode: 'rotation.note.key', grok: 'rotation.note.request', chatgpt: 'rotation.note.pool' }
    /**
     * 这家有没有照「主动换号」换号的账号：kimi、opencode 是 key 池里的 key；grok、chatgpt 是插件原生登录的号（它们的 API key 账号不走插件的路由）。
     * 在不自动换号的池（rotation none）里的都不算；池不在列表里的照宿主算 auto。
     */
    const rotatable = (provider, accounts) => accounts.some((account) => {
      const pool = poolOfAccount(provider, account)
      return (pool === null || pool.rotation !== 'none') && (KEY_POOL_PROVIDERS.includes(provider.id) || account.origin !== 'credential')
    })
    /** 「最近切号」画在有 key 池的几家（key 池会自己换当前 key；原因的字样也是按 key 池写的），全局设置里各家合在一起；最多列最近 10 条。 */
    const SWITCH_LOG_PROVIDERS = KEY_POOL_PROVIDERS
    const SWITCH_LOG_ROWS = 10

    /** 「允许自动换号」总闸关着（盘点顶层的 autoSwitchAll；没有这个字段的旧宿主当作开着）。 */
    const gateClosed = (inventory) => Boolean(inventory) && inventory.autoSwitchAll === false
    /**
     * 开关读盘点里这家自己存的值 autoSwitchOwn（autoSwitch 是总闸与它一起算出来的生效值；没有前者就看后者）；不是布尔值就写「查不到」，
     * 不画成关。总闸关着（gateOff）时照样显示、照样能改，旁边写明现在不会换。bare 是全局设置里的一览：只有一行，不带那句说明。
     * 点了之后立刻显示要改成的样子、转为忙（不能再点），宿主回答后换上它带回的盘点；失败就退回原来的样子并写出宿主的原话。
     * 写到一半离开了页面：失败原文写进页面的提示（同保存 key）。
     */
    const ownAutoSwitch = (provider) => (typeof provider.autoSwitchOwn === 'boolean' ? provider.autoSwitchOwn : provider.autoSwitch)
    function RotationSwitch({ t, provider, service, activity, gateOff, bare }) {
      const live = useLive()
      const [pending, setPending] = useState(null)
      const [error, setError] = useState('')
      const own = ownAutoSwitch(provider)
      const known = typeof own === 'boolean'
      const checked = pending !== null ? pending : own === true
      const toggle = () => {
        if (pending !== null || !known) return
        const enabled = !checked
        setPending(enabled)
        setError('')
        service.setAutoSwitch({ provider: provider.id, enabled }).then(
          () => { if (live.current) setPending(null) },
          (failure) => {
            if (live.current) { setPending(null); setError(messageOf(failure)) } else activity.alert(t('providerFailure', { provider: titleOf(provider), message: messageOf(failure) }))
          })
      }
      return h('section', { className: 'sbh-section fsub-rotation', 'data-provider': provider.id },
        h('div', { className: 'fsub-rotation-row' },
          h('span', { className: 'fsub-rotation-label' }, bare ? titleOf(provider) : t('rotation.label')),
          known
            ? h('button', {
              type: 'button', className: 'p-switch', role: 'switch', 'aria-checked': checked, 'aria-label': t('rotation.switch', { name: titleOf(provider) }),
              'aria-busy': pending !== null ? 'true' : undefined, disabled: pending !== null, onClick: toggle,
            }, h('i'))
            : h('span', { className: 'fsub-rotation-unknown', 'data-tone': 'unknown' }, t('unknown'))),
        gateOff ? h('p', { className: 'fsub-rotation-gate' }, t('rotation.gateOff')) : null,
        bare ? null : h('p', { className: 'fsub-rotation-note' }, t(ROTATION_NOTES[provider.id])),
        error === '' ? null : h('div', { className: 'sbh-err', role: 'alert' }, error))
    }

    /** 切号记录的原因：只有这五种字样（最后一种只有 claude 有）；认不出来的写「查不到」，不猜。 */
    function switchReason(t, entry) {
      if (entry.by === 'panel' || entry.by === 'leader') return t('switches.reason.manual')
      if (entry.by === 'login') return t('switches.reason.newKey')
      if (entry.by === 'auto' && entry.reason === 'quota-exhausted') return t('switches.reason.quota')
      if (entry.by === 'auto' && entry.reason === 'only-key') return t('switches.reason.onlyKey')
      if (entry.by === 'auto' && entry.reason === 'only-account') return t('switches.reason.onlyAccount')
      return t('unknown')
    }
    /** 切号记录里的一头：宿主给的账号现在的名字（label）；之前没有当前号是「无」；账号已经移除（label 为 null）是「已移除」。 */
    function switchSide(t, side) {
      if (side === null) return t('switches.none')
      if (side === undefined || typeof side !== 'object') return t('unknown')
      return text(side.label) || (side.label === null ? t('switches.removed') : t('unknown'))
    }

    /**
     * 「最近切号」：只读，这一家最近的 10 条，新的在上；每条写时刻、从哪个号到哪个号（照宿主给的账号名字）、原因。
     * 打开时读一次，之后盘点每换一次（写操作之后、每分钟的重读）就再读一次：切号可能是请求里自动发生的。
     * 三种样子：还没读到时写「读取中…」；读不到时写宿主的原话并给「重试」（之前读到的照旧列着）；单条里读不出来的字段写「查不到」。
     * 读到了、这一家没有记录：不画这一块。
     * inventory：给了它（全局设置）就是各家合在一起，每条前面写是哪一家；没有记录也写明。
     */
    function SwitchLog({ t, provider, inventory, switchLog }) {
      const state = useStore(switchLog.source)
      const all = provider === undefined
      useEffect(() => { switchLog.load() }, [switchLog, provider, inventory])
      const rows = records(state.data).filter((entry) => all || entry.provider === provider.id).slice(-SWITCH_LOG_ROWS).reverse()
      const waiting = state.data === null && (state.status === 'idle' || state.status === 'loading')
      const failed = state.status === 'error'
      if (!all && !waiting && !failed && rows.length === 0) return null
      const nameFor = (id) => { const found = list(inventory && inventory.providers).find((entry) => entry.id === id); return found ? titleOf(found) : String(id) }
      return h('section', { className: 'sbh-section p-total-section fsub-switch-log', 'data-provider': all ? undefined : provider.id, 'data-state': waiting ? 'loading' : failed ? 'error' : 'ready' },
        h('h2', { className: 'p-total-label' }, t('switches.title')),
        waiting ? h('div', { className: 'sbh-empty' }, t('loading')) : null,
        all && !waiting && !failed && rows.length === 0 ? h('div', { className: 'sbh-empty' }, t('switches.empty')) : null,
        rows.length === 0 ? null : h('ol', { className: 'fsub-switch-rows' }, rows.map((entry, index) => {
          const at = timeMs(entry.at)
          return h('li', { className: 'fsub-switch-row', key: index + ':' + String(entry.at) },
            h('span', { className: 'fsub-switch-at' }, at === null ? t('unknown') : dayClock(at)),
            h('span', { className: 'fsub-switch-move' }, (all ? nameFor(entry.provider) + ' · ' : '') + switchSide(t, entry.from) + ' → ' + switchSide(t, entry.to)),
            h('span', { className: 'fsub-switch-reason' }, switchReason(t, entry)))
        })),
        failed
          ? h('div', { className: 'fsub-load' },
            h('div', { className: 'sbh-err', role: 'alert' }, text(state.error) || t('unknown')),
            h('button', { type: 'button', className: 'sbh-btn', onClick: () => switchLog.load() }, t('retry')))
          : null)
    }

    // ── 详情页：一家（总额度 + 各账号 + 登录入口） ──

    /**
     * attributed：归到 series 这个小人名下的别家（工具条写它的名字，另写明是不是同一份也画在别处）。
     * 详情页的一家：工具条（账号数 + 每种登录方式一个按钮，按种类称呼；第一个是主按钮）、登录 / 保存成功的提示、总额度、各账号。
     * 还没有账号的只写「未接入」，不带原因（还没接入不是出错）；只有连加账号的入口都没有时才写宿主给的原因。
     */
    function ProviderSection({ t, provider, attributed, series, now, service, activity, switchLog, gateOff, notice, onAdd, onRelogin, onKey, onModels }) {
      const summary = aggregateOf(provider)
      const accounts = accountsOf(provider)
      const methods = provider.login && provider.login.canAdd === true ? methodsOf(provider) : []
      const headline = headlineOf(t, provider)
      const blank = summary.windows.length === 0 && summary.balances.length === 0
      const reason = headline.kind === 'none' ? (methods.length === 0 ? text(provider.reason) : null)
        : headline.kind === 'disabled' ? null : text(provider.reason) || (blank ? headline.reason : null)
      const card = (account) => h(AccountCard, { key: account.accountId, t, provider, account, attributed, now, service, activity, onRelogin, onKey })
      const groups = poolGroups(provider, accounts)
      const notes = routeNotes(t, provider, now)
      return h(React.Fragment, null,
        h('div', { className: 'p-quota-toolbar', 'data-provider': provider.id },
          attributed
            ? h('h2', { className: 'p-total-label' }, t('sectionCount', { name: titleOf(provider), count: summary.totalCount }))
            : h('span', { className: 'p-count' }, t('accounts', { count: summary.totalCount })),
          methods.length === 0 ? null : h('div', { className: 'p-quota-actions' }, methods.map((method, index) => h('button', {
            key: index + ':' + method.id, type: 'button', className: 'sbh-btn' + (index === 0 ? ' p-action-primary' : ''),
            'data-add': provider.id, 'data-method': method.id, onClick: () => onAdd(provider, method),
          }, methodButton(t, method))))),
        notice !== null && notice.provider === provider.id ? h('div', { className: 'sbh-login-notice', role: 'status' }, notice.text) : null,
        attributed ? h(SharedNote, { t, series, extra: provider }) : null,
        headline.kind === 'none' && blank
          ? h(React.Fragment, null,
            h('div', { className: 'sbh-empty fsub-headline' }, headline.value),
            reason === null ? null : h('div', { className: 'fsub-reason' }, reason))
          : h('section', { className: 'sbh-section p-total-section' },
            h('h2', { className: 'p-total-label' }, t('total')),
            summary.balances.length > 0 ? h(Balances, { balances: summary.balances }) : null,
            summary.windows.map((window, index) => h(Group, { key: index, t, label: detailLabel(t, window), value: window.remainingPercent, reset: window.resetsAt, now })),
            blank ? h('div', { className: 'sbh-empty fsub-headline' }, headline.value) : null,
            reason === null ? null : h('div', { className: 'fsub-reason' }, reason)),
        // 总额度与账号卡之间：forge-kimi 此刻的情形（没有当前 key……），一句一行。
        notes.length === 0 ? null : h('div', { className: 'fsub-route-notes', 'data-provider': provider.id, role: 'status' },
          notes.map((note) => h('p', { key: note.id, className: 'fsub-route-note', 'data-note': note.id, 'data-tone': note.tone }, note.text))),
        groups === null
          ? accounts.map(card)
          // 分组时每个池一个小标题：池名；实验性的、不自动换号的各一枚徽章。
          : groups.map((group) => h(React.Fragment, { key: 'pool:' + group.pool.id },
            h('div', { className: 'fsub-pool-head', 'data-pool': group.pool.id },
              h('h3', { className: 'fsub-pool-name' }, text(group.pool.name) || group.pool.id),
              group.pool.experimental === true ? h('span', { className: 'sbh-badge' }, t('poolGroup.experimental')) : null,
              group.pool.rotation === 'none' ? h('span', { className: 'sbh-badge' }, t('poolGroup.noRotation')) : null),
            group.accounts.map(card))),
        // 账号（池）下面：「主动换号」开关、「最近切号」。这家还没有账号时都不画（没有可换的号）。
        Object.prototype.hasOwnProperty.call(ROTATION_NOTES, provider.id) && rotatable(provider, accounts) ? h(RotationSwitch, { t, provider, service, activity, gateOff }) : null,
        accounts.length > 0 && SWITCH_LOG_PROVIDERS.includes(provider.id) ? h(SwitchLog, { t, provider, switchLog }) : null,
        // 跳到「模型与提供商」页的这一家（宿主的导航拿不到时不画）。
        onModels ? h('div', { className: 'fsub-jump-row' }, h('button', { type: 'button', className: 'sbh-btn ghost', 'data-jump': provider.id, onClick: () => onModels(provider.id) }, t('jump.models'))) : null)
    }

    function DetailPage({ t, series, inventory, now, service, activity, switchLog, refreshing, loadError, alerts, notice, onBack, onRefresh, onAdd, onRelogin, onKey, onModels }) {
      const at = timeMs(inventory && inventory.at)
      const backButton = useRef(null)
      // 整页换过来之后焦点放在「‹ 返回」上：点开它的那张卡已经不在了，焦点不落空。
      useEffect(() => { if (backButton.current) backButton.current.focus({ preventScroll: true }) }, [])
      return h('div', { className: 'polish-detail p-page', 'data-series': series.id },
        h('div', { className: 'sbh-page sbh-detail-page' },
          h('header', { className: 'sbh-head' },
            h('button', { type: 'button', className: 'sbh-btn ghost', onClick: onBack, ref: backButton }, t('back')),
            h('h1', null, series.provider === null ? series.name : titleOf(series.provider)),
            h('span', { className: 'sbh-updated' }, at === null ? '' : t('updatedAt', { time: clock(at, true) })),
            series.sections.length === 0 ? null : h('button', { type: 'button', className: 'sbh-btn', onClick: onRefresh, disabled: refreshing, 'aria-busy': refreshing ? 'true' : undefined }, refreshing ? t('refreshing') : t('refresh'))),
          h('div', { className: 'p-detail-content' },
            h(Alerts, { t, loadError, alerts, inventory, only: series.sections.map((provider) => provider.id) }),
            series.sections.length === 0 ? h('div', { className: 'sbh-empty' }, inventory ? t('notConnected') : t('loading')) : null,
            series.sections.map((provider) => h(ProviderSection, {
              key: provider.id, t, provider, attributed: provider !== series.provider, series, now, service, activity, switchLog, notice, onAdd, onRelogin, onKey, onModels,
              gateOff: gateClosed(inventory),
            })))))
    }

    // ── 登录 ──

    /**
     * 在点击事件里同步开一个空白标签页（等链接到了再把它导过去），并断开它回指本页的 opener。被浏览器拦了就是 null。
     * 链接要等官方工具给出来，这段时间空白页上先写一行进度（本文件自己的文案，按纯文本写）。
     */
    function openBlankTab(label) {
      let tab = null
      try { tab = window.open('about:blank', '_blank') } catch (_) { tab = null }
      if (!tab) return null
      try { tab.opener = null } catch (_) { /* 有的浏览器不让改，链接仍然只来自校验过的地址 */ }
      try {
        tab.document.title = label
        tab.document.body.textContent = label
      } catch (_) { /* 写不进去就让它空着 */ }
      return tab
    }

    /**
     * 一次登录（宿主里的一个会话）在浏览器这边的样子：发起、每 1.5 秒问一次状态、贴回代码或回调地址、取消。
     * 不依赖组件的生命周期——在点击里创建，弹窗只是订阅它。
     * @param {ReturnType<typeof createService>} service
     * @param {{ provider: string, method?: string, accountId?: string }} body
     * @param {any} tab 点击时预先开好的空白标签页，或 null
     * @param {{ badReply: string, report: (message: string) => void }} options
     *   badReply：宿主回了 2xx 却不是一个登录时显示的那句话；report：弹窗已经关掉之后才出现的失败（取消没成）交给页面显示
     */
    function createLoginSession(service, body, tab, options) {
      const store = createSnapshotStore({ login: null, error: '', submitError: '', sending: false, detached: false })
      let id = null
      let timer = null
      let disposed = false
      let tabDone = tab === null
      // 问状态和贴回代码的回答可能前后脚到：给每个请求编号，比已经采用的更早发出的回答不再采用。
      let sent = 0
      let applied = 0
      const fresh = (mine) => {
        if (mine < applied) return false
        applied = mine
        return true
      }
      const patch = (change) => store.set({ ...store.getSnapshot(), ...change })
      const stop = () => { if (timer !== null) { clearTimeout(timer); timer = null } }
      /** 空白标签页没用上（没拿到能开的链接、或登录已经结束）就关掉它。 */
      const dropTab = () => {
        if (tabDone) return
        tabDone = true
        try { tab.close() } catch (_) { /* 用户已经自己关了 */ }
      }
      const isEnded = () => {
        const current = store.getSnapshot()
        return current.detached || (current.login !== null && LOGIN_ENDED.includes(current.login.state))
      }
      /** 宿主的回答是不是一个登录：状态得是契约里的那几种之一。 */
      const isLogin = (login) => login !== null && typeof login === 'object' && LOGIN_STATES.includes(login.state)
      /** 下一次问状态：任何时候都只排一个；结束了、或弹窗已经关了就不再排。 */
      const schedule = () => {
        stop()
        if (!disposed && !isEnded()) timer = setTimeout(poll, LOGIN_POLL_MS)
      }
      const accept = (login) => {
        if (typeof login.id === 'string') id = login.id
        if (!tabDone) {
          const url = safeUrl(login.url)
          // 已经结束的登录（失败、过期、取消，或者已经成了）不再把人带去登录页；链接不能开也一样：空白页关掉。
          if (LOGIN_ENDED.includes(login.state) || (url === null && text(login.url) !== null)) dropTab()
          else if (url !== null) {
            tabDone = true
            try { tab.location.replace(url) } catch (_) { /* 导不过去：链接照样显示在弹窗里 */ }
          }
        }
        patch({ login, error: '' })
        schedule()
      }
      /** 和宿主说不上话了（发起失败，或这次登录在宿主那边已经不存在）：停下来，把原文留在弹窗里。 */
      const detach = (failure) => {
        stop()
        dropTab()
        patch({ error: messageOf(failure), detached: true })
      }
      function poll() {
        timer = null
        if (disposed || isEnded()) return
        const mine = ++sent
        service.login('status', { id }).then((result) => {
          if (disposed || !fresh(mine)) return
          const login = result && result.login
          if (isLogin(login)) accept(login)
          else { patch({ error: options.badReply }); schedule() }
        }, (failure) => {
          if (disposed || !fresh(mine)) return
          if (failure && failure.status === 404) { detach(failure); return }
          patch({ error: messageOf(failure) })
          schedule()
        })
      }
      service.login('start', body).then((result) => {
        const login = result && result.login
        if (disposed) {
          // 还没拿到会话 id 弹窗就关了：现在补上取消。
          if (isLogin(login) && typeof login.id === 'string' && !LOGIN_ENDED.includes(login.state)) service.login('cancel', { id: login.id }).catch((failure) => options.report(messageOf(failure)))
          return
        }
        if (!isLogin(login)) { detach(new Error(options.badReply)); return }
        accept(login)
      }, (failure) => { if (!disposed) detach(failure) })

      /**
       * 贴回的东西（{ code } 或 { callbackUrl }）只经过这一次请求，不进状态。登录已经结束（包括宿主那边已经没有这次登录）就不再发。
       * 宿主拒绝时它的原文写在输入框下面。
       */
      const send = (pasted) => {
        if (disposed || id === null || isEnded()) return
        patch({ sending: true, submitError: '' })
        const mine = ++sent
        service.login('submit', { id, ...pasted }).then((result) => {
          if (disposed) return
          patch({ sending: false })
          const login = result && result.login
          if (!isLogin(login)) { patch({ submitError: options.badReply }); return }
          if (fresh(mine)) accept(login)
        }, (failure) => { if (!disposed) patch({ sending: false, submitError: messageOf(failure) }) })
      }

      return {
        source: { getSnapshot: store.getSnapshot, subscribe: store.subscribe },
        /** 授权页给的代码。 */
        submit: (code) => send({ code }),
        /** 浏览器最后停在的那个本机回调地址：宿主把它原样转给官方登录进程在本机监听的端口。 */
        relay: (callbackUrl) => send({ callbackUrl }),
        /** 关掉弹窗 / 换一种方式 / 离开页面：还没结束就向宿主取消这次登录。 */
        dispose() {
          if (disposed) return
          const cancel = id !== null && !isEnded()
          disposed = true
          stop()
          dropTab()
          if (cancel) service.login('cancel', { id }).catch((failure) => options.report(messageOf(failure)))
        },
      }
    }

    /** 契约里登录的全部状态。 */
    const LOGIN_STATES = ['starting', 'pending', 'verifying', 'authorized', 'failed', 'cancelled', 'expired']

    /** 宿主的弹窗层（键盘归属、Tab 不出弹窗、关掉后焦点回到打开它的按钮）。基线里没有时退回本文件自己的 Esc 栈。 */
    const useModalLayer = primitives && typeof primitives.useModalLayer === 'function' ? primitives.useModalLayer : null

    /**
     * 弹窗的外壳：遮罩 + 面板 + 标题。没有关闭图标；Esc 与底部按钮负责关闭。
     * 弹窗挂在宿主的弹窗层上：它开着时 Esc 与 Tab 只归它（详情页、浮动气泡的 Esc 都让给它；按住不放的重复不算），
     * 关掉后焦点回到打开它的那个按钮。打开时焦点先落在标题上。
     */
    function ModalShell({ title, closing, provider, onEscape, onBackdrop, children }) {
      const panel = useRef(null)
      const escape = useRef(onEscape)
      escape.current = onEscape
      if (useModalLayer !== null) useModalLayer(panel, !closing, () => escape.current())
      else useEscape(!closing, () => escape.current())
      useEffect(() => {
        if (useModalLayer === null && panel.current && !panel.current.contains(document.activeElement)) panel.current.focus()
      }, [])
      return h('div', {
        className: 'sbh-modal', 'data-closing': closing ? 'true' : undefined,
        onMouseDown: (event) => { if (event.target === event.currentTarget && onBackdrop) onBackdrop() },
      },
      h('div', { className: 'sbh-modal-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, 'data-provider': provider, tabIndex: -1, ref: panel },
        h('div', { className: 'sbh-flow' },
          h('div', { className: 'sbh-head' }, h('h1', { className: 'sbh-flow-title', tabIndex: -1, 'data-modal-autofocus': '' }, title)),
          children)))
    }

    /**
     * 弹窗里贴回东西的一行：输入框 + 一行字的按钮（原型的贴代码那一行）。输入框不受控，提交即清空，贴的内容不进任何状态。
     * 挂上时焦点给输入框（focus 为 false 时不抢：同时有两行时让给前一行）。
     */
    function PasteRow({ field, placeholder, button, sending, focus, onSubmit }) {
      const input = useRef(null)
      const [filled, setFilled] = useState(false)
      useEffect(() => { if (focus && input.current) input.current.focus() }, [])
      const submit = () => {
        const element = input.current
        const value = element ? element.value.trim() : ''
        if (value === '' || sending) return
        element.value = ''
        setFilled(false)
        onSubmit(value)
      }
      return h('div', { className: 'sbh-flow-row', 'data-paste': field },
        h('input', {
          ref: input, className: 'sbh-input', type: 'text', autoComplete: 'off', autoCapitalize: 'off', spellCheck: false,
          placeholder, 'aria-label': placeholder, disabled: sending,
          onInput: (event) => setFilled(event.currentTarget.value.trim() !== ''),
          onKeyDown: (event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) submit() },
        }),
        h('button', { type: 'button', className: 'sbh-btn', disabled: !filled || sending, onClick: submit }, button))
    }

    /**
     * 弹窗里正在进行的那次登录：进度、链接、设备码、贴回代码或回调地址、原因、取消 / 关闭。
     * 宿主给的 hint（等待时的一句说明）不画：弹窗里不放解释性的句子（用户的规矩），要贴什么由输入框的占位文字说。
     */
    function LoginBody({ t, session, state, closing, onClose, onAuthorized }) {
      const login = state.login
      // 宿主那边已经没有这次登录（或者发起就失败）：按失败算，最后一次的回答不再当真。
      const phase = state.detached ? 'failed' : login !== null ? login.state : 'starting'
      const ended = LOGIN_ENDED.includes(phase)
      const needsCode = !ended && login !== null && login.needsCode === true && phase === 'pending'
      // 浏览器会被带到运行 DSH 的这台机器的回环地址：浏览器在别处时那一页打不开，把地址栏里的地址贴回来，宿主转交。
      const acceptsCallback = !ended && login !== null && login.acceptsCallback === true && phase === 'pending'
      const userCode = login !== null ? text(login.userCode) : null
      const rawUrl = login !== null ? text(login.url) : null
      const link = safeUrl(rawUrl)

      useEffect(() => { if (phase === 'authorized' && !closing) onAuthorized() }, [phase, closing])

      const label = phase === 'pending'
        ? t(needsCode ? 'login.state.pendingCode' : userCode !== null ? 'login.state.pendingDevice' : 'login.state.pendingBrowser')
        : t('login.state.' + phase)
      const message = login !== null && text(login.message) !== null && login.message !== label ? login.message : null
      // 有错误摆在下面时不转圈（原型：没有错误时前面才带一个转圈）。
      const troubled = message !== null || state.submitError !== '' || state.error !== ''

      return h(React.Fragment, null,
        h('div', { className: 'sbh-flow-row', 'data-login-state': phase },
          ended || troubled ? null : h('span', { className: 'sbh-spinner' }),
          h('span', null, label)),
        rawUrl === null || ended ? null : h('div', { className: 'sbh-flow-row fsub-stack' },
          h('span', null, t('login.link')),
          h('input', { className: 'sbh-flow-link sbh-input', readOnly: true, value: rawUrl, 'aria-label': t('login.link'), onFocus: (event) => event.currentTarget.select() }),
          link === null ? null : h('a', { className: 'sbh-flow-link', href: link, target: '_blank', rel: 'noopener noreferrer' }, t('login.open'))),
        userCode === null || ended ? null : h('div', { className: 'sbh-flow-row fsub-stack' },
          h('span', null, t('login.deviceCode')),
          h('span', { className: 'sbh-flow-code' }, userCode)),
        needsCode ? h(PasteRow, {
          key: 'code', field: 'code', placeholder: t('login.codePlaceholder'), button: t('login.submit'), sending: state.sending, focus: true,
          onSubmit: (code) => session.submit(code),
        }) : null,
        acceptsCallback ? h(PasteRow, {
          key: 'callback', field: 'callback', placeholder: t('login.callbackPlaceholder'), button: t('login.submitCallback'), sending: state.sending, focus: !needsCode,
          onSubmit: (callbackUrl) => session.relay(callbackUrl),
        }) : null,
        message === null ? null : h('div', { className: 'sbh-err', role: 'alert' }, message),
        state.submitError === '' ? null : h('div', { className: 'sbh-err', role: 'alert' }, state.submitError),
        state.error === '' ? null : h('div', { className: 'sbh-err', role: 'alert' }, state.error),
        h('div', { className: 'sbh-flow-actions' },
          h('button', { type: 'button', className: 'sbh-btn' + (ended ? '' : ' ghost'), 'data-role': ended ? 'close' : 'cancel', onClick: onClose }, ended ? t('close') : t('cancel'))))
    }

    /** 弹窗里填 API key：新增一把（不带账号），或换掉某个账号的那把。 */
    function KeyBody({ t, dialog, label, service, activity, busy, setBusy, onClose, onSaved }) {
      const keyInput = useRef(null)
      const [filled, setFilled] = useState(false)
      const [error, setError] = useState('')
      const live = useLive()
      useEffect(() => { if (keyInput.current) keyInput.current.focus() }, [])
      const submit = () => {
        const input = keyInput.current
        const value = input ? input.value.trim() : ''
        if (value === '' || busy) return
        // 提交即清空：key 不留在输入框里，也不进任何状态。
        input.value = ''
        setFilled(false)
        setBusy(true)
        setError('')
        service.setKey({ provider: dialog.provider.id, value, ...(dialog.account ? { accountId: dialog.account.accountId } : {}) }).then(
          () => { if (live.current) onSaved() },
          // 保存途中离开了面板：失败原文写进页面的提示，回来时看得到。
          (failure) => { if (live.current) { setBusy(false); setError(messageOf(failure)) } else activity.alert(messageOf(failure)) })
      }
      return h(React.Fragment, null,
        h('div', { className: 'sbh-flow-row' },
          h('input', {
            ref: keyInput, className: 'sbh-input', type: 'password', autoComplete: 'off', autoCapitalize: 'off', spellCheck: false,
            placeholder: label, 'aria-label': label, disabled: busy,
            onInput: (event) => setFilled(event.currentTarget.value.trim() !== ''),
            onKeyDown: (event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) submit() },
          }),
          h('button', { type: 'button', className: 'sbh-btn p-action-primary', disabled: !filled || busy, 'aria-busy': busy ? 'true' : undefined, onClick: submit }, t('save'))),
        error === '' ? null : h('div', { className: 'sbh-err', role: 'alert' }, error),
        h('div', { className: 'sbh-flow-actions' },
          h('button', { type: 'button', className: 'sbh-btn ghost', 'data-role': 'cancel', disabled: busy, onClick: onClose }, t('cancel'))))
    }

    const NO_SESSION = { getSnapshot: () => null, subscribe: () => () => {} }

    /**
     * 加账号 / 重新登录 / 换 key 的弹窗。一个弹窗只做一种方式：是哪一种由打开它的那个按钮决定（工具条上一种方式一个按钮），
     * 弹窗里没有切换方式的地方。API key 是填 key，不走登录。
     */
    function AccountDialog({ t, dialog, closing, service, activity, onClose, onAuthorized, onSaved }) {
      const mode = dialog.mode
      const state = useStore(mode.kind === 'login' ? mode.session.source : NO_SESSION)
      const [busy, setBusy] = useState(false)
      const ended = state !== null && (state.detached || (state.login !== null && LOGIN_ENDED.includes(state.login.state)))
      return h(ModalShell, {
        title: dialog.title, closing, provider: dialog.provider.id,
        // 登录进行中按 Esc 是取消；key 正在保存时不关。
        onEscape: () => { if (!busy) onClose() },
        // 点遮罩只关「不会丢东西」的：登录已经结束，或者 key 没在保存。
        onBackdrop: mode.kind === 'login' ? (ended ? onClose : null) : (busy ? null : onClose),
      },
      mode.kind === 'login'
        ? h(LoginBody, { key: mode.attempt, t, session: mode.session, state, closing, onClose, onAuthorized })
        : h(KeyBody, { key: mode.attempt, t, dialog, label: mode.label, service, activity, busy, setBusy, onClose, onSaved }))
    }

    // ── 两个页面共用的：盘点的读法、账号弹窗 ──

    /** 页面开着时盘点怎样读（两个页面一样）。 */
    function useInventoryFeed(service, inventory) {
      const followUps = useRef(0)
      // 页面在前台时浮动小人不画。
      useEffect(() => foreground.enter(), [])
      useEffect(() => { service.load() }, [service])
      // 页面开着、窗口看得见的时候每分钟读一次盘点（宿主的读数只在有人读盘点时才会去更新）。
      useEffect(() => {
        const timer = setInterval(() => {
          if (document.visibilityState === 'hidden') return
          followUps.current = 0
          service.load()
        }, 60000)
        return () => clearInterval(timer)
      }, [service])
      // 盘点时宿主会在后台重读已过期的读数：过几秒再取一次把新数显示出来。每读一次盘点最多跟进三次，
      // 上次读取失败的账号不跟进（原因已经显示在它那一行）。
      useEffect(() => {
        if (!inventory || followUps.current >= 3 || !awaitingReadings(inventory)) return undefined
        const timer = setTimeout(() => { followUps.current += 1; service.load() }, 3000)
        return () => clearTimeout(timer)
      }, [inventory, service])
    }

    /**
     * 加账号、重新登录、换 key 的弹窗连同打开它的几个动作（两个页面共用）。
     * element 要画在 .fsub-scroll 之外；dialog 不为 null 时后面的页面设成 inert。
     */
    function useAccountDialogs({ t, service, activity }) {
      /** 登录成功 / key 已保存：写在发起它的那一家的工具条下面。 */
      const [notice, setNotice] = useState(null)
      const [dialog, setDialog] = useState(null)
      const dialogRef = useRef(null)
      const dialogCount = useRef(0)
      const lingering = useLingering(dialog)
      dialogRef.current = dialog
      // 离开面板时还开着登录：向宿主取消。
      useEffect(() => () => { if (dialogRef.current && dialogRef.current.mode.kind === 'login') dialogRef.current.mode.session.dispose() }, [])

      // 这几步都还在点击事件里：要开标签页的，先把它开出来，等宿主给出链接再导过去，否则会被浏览器拦掉。
      const loginMode = (provider, method, account) => {
        const tab = openBlankTab(t('login.state.starting'))
        const body = { provider: provider.id, ...(method ? { method: method.id } : {}), ...(account ? { accountId: account.accountId } : {}) }
        dialogCount.current += 1
        return {
          kind: 'login', method, attempt: dialogCount.current,
          session: createLoginSession(service, body, tab, { badReply: t('error.badLogin'), report: (message) => activity.alert(message) }),
        }
      }
      const keyMode = () => {
        dialogCount.current += 1
        return { kind: 'key', attempt: dialogCount.current, label: t('key.label') }
      }
      const openDialog = (fields, mode) => {
        setNotice(null)
        dialogCount.current += 1
        setDialog({ key: dialogCount.current, account: null, ...fields, mode })
      }
      /** 标题：这家有几种登录流程时带上这一种的名字（「登录 ChatGPT · 设备码」）。 */
      const titled = (provider, base, method) => (method && flowMethods(provider).length > 1 ? t('login.titleWith', { title: base, label: methodName(t, method) }) : base)
      /** 工具条上某种方式的按钮：弹窗直接就是这一种（API key 是填 key 的弹窗）。 */
      const beginAdd = (provider, method) => {
        if (isKeyMethod(method)) {
          const mode = keyMode()
          openDialog({ provider, title: t('key.title', { name: titleOf(provider), label: mode.label }) }, mode)
          return
        }
        openDialog({ provider, title: titled(provider, t('login.title', { name: titleOf(provider) }), method) }, loginMode(provider, method, null))
      }
      /** 账号卡上的「重新登录」：沿用这个账号原来的方式。@param {{ id: string } | null} method 不指定就让宿主挑 */
      const beginRelogin = (provider, method, account) => {
        openDialog({ provider, account, title: titled(provider, t('login.titleRelogin', { name: nameOf(t, account) }), method) }, loginMode(provider, method, account))
      }
      const beginKey = (provider, account) => {
        const mode = keyMode()
        openDialog({ provider, account, title: t('key.title', { name: nameOf(t, account), label: mode.label }) }, mode)
      }
      const closeDialog = () => {
        if (dialogRef.current && dialogRef.current.mode.kind === 'login') dialogRef.current.mode.session.dispose()
        setDialog(null)
      }

      const view = lingering.value
      const done = (message) => { setDialog(null); setNotice({ provider: view.provider.id, text: message }) }
      const element = view === null ? null : h(AccountDialog, {
        key: view.key, t, dialog: view, closing: lingering.closing, service, activity, onClose: closeDialog,
        onAuthorized: () => done(t('login.success')), onSaved: () => done(t('key.saved')),
      })
      return { notice, setNotice, dialog, element, beginAdd, beginRelogin, beginKey }
    }

    // ── 面板本体 ──

    function SubscriptionPanel({ t, useInventory, service, activity, switchLog, navigation }) {
      const snapshot = useInventory((value) => value)
      const inventory = snapshot.data
      const work = useStore(activity.source)
      const [selected, setSelected] = useState('whale')
      /** 从「模型与提供商」页跳过来的：直接开那一个系列的详情。 */
      const jump = useJump(navigation, PANEL_ID)
      const [detail, setDetail] = useState(jump.target === null ? null : jump.target.series)
      const accounts = useAccountDialogs({ t, service, activity })
      const { notice, setNotice, dialog, beginAdd, beginRelogin, beginKey } = accounts
      const scroller = useRef(null)
      /** 从主页的哪张卡点开的详情页、当时主页滚到了哪：返回时滚回去，焦点放回那张卡上。 */
      const origin = useRef(null)
      const now = useNow(30000, (at) => nextCooldownEnd(inventory, at))
      useInventoryFeed(service, inventory)

      // 从详情页回到主页：滚回原来的位置，焦点回到点开它的那张卡。
      useEffect(() => {
        if (detail !== null || origin.current === null || !scroller.current) return
        const from = origin.current
        origin.current = null
        scroller.current.scrollTop = from.scrollTop
        const card = scroller.current.querySelector(from.selector)
        if (card) card.focus({ preventScroll: true })
      }, [detail])

      const all = seriesOf(inventory)
      const current = all.find((series) => series.id === selected) || all[0]
      const shown = detail === null ? null : all.find((series) => series.id === detail) || null
      // 读取失败的原文一直留到下一次读成功为止（重试期间也不闪掉）。
      const loadError = text(snapshot.error)

      /**
       * 详情页开着时，写操作带回的盘点可能把归来的一家（OpenCode）换到别的小人名下（加头一把 key、移除最后一把）。跟过去，
       * 否则刚存的 key 与「已保存」都不在眼前。只在两种时候跟：提示正要写在那一家下面；或它走了之后这一页什么账号都不剩。
       * 别的时候不动（后台的盘点变了，不把正在看的页面换走）。弹窗开着时先不换，等它关掉。
       */
      const visited = useRef({ detail: null, ids: [] })
      const followed = useRef(null)
      useLayoutEffect(() => {
        if (dialog !== null) return
        const before = visited.current
        const ids = shown === null ? [] : shown.sections.map((provider) => provider.id)
        visited.current = { detail, ids }
        if (shown === null || inventory === null) return
        const moved = notice !== null && !ids.includes(notice.provider) ? notice.provider
          : before.detail === detail && shown.sections.every(isBare) ? before.ids.find((id) => !ids.includes(id)) : undefined
        const target = moved === undefined ? undefined : all.find((series) => series.sections.some((provider) => provider.id === moved))
        if (target === undefined) return
        followed.current = moved
        if (origin.current !== null) origin.current = { ...origin.current, selector: '.p-summary[data-series="' + target.id + '"]' }
        setDetail(target.id)
      })
      // 跟过去之后把那一家滚到看得见的地方（它前面可能还有小人自己那家的一整块）。
      useEffect(() => {
        if (followed.current === null || !scroller.current) return
        const bar = scroller.current.querySelector('.p-quota-toolbar[data-provider="' + followed.current + '"]')
        followed.current = null
        scroller.current.scrollTop = 0
        if (bar && bar.scrollIntoView) bar.scrollIntoView({ block: 'center' })
      }, [detail])

      const back = () => { setDetail(null); setNotice(null) }
      useEscape(shown !== null, back)

      /** @param {'hero' | 'summary'} from */
      const open = (id, from) => {
        origin.current = { selector: from === 'hero' ? '.p-hero' : '.p-summary[data-series="' + id + '"]', scrollTop: scroller.current ? scroller.current.scrollTop : 0 }
        setDetail(id)
        setNotice(null)
        if (scroller.current) scroller.current.scrollTop = 0
      }
      /** 刷新：不带范围是全部；带范围就每家各刷一次，各自成败。忙的时候按钮转圈 / 写「刷新中」，失败的原文留在页面上。 */
      const refresh = (providers) => activity.refresh(service, providers.length === 0
        ? [{ body: {}, label: null }]
        : providers.map((provider) => ({ body: { provider: provider.id }, label: titleOf(provider) })))

      return h('div', { className: 'fsub-root fsub-panel' },
        // 弹窗开着的时候，后面的页面不接收焦点和点击。写在渲染里而不是副作用里：弹窗关掉的同一次提交里先解除，
        // 弹窗层随后把焦点交还给页面上打开它的那个按钮时，按钮已经能获得焦点。
        h('div', { className: 'fsub-scroll', ref: scroller, inert: dialog !== null ? 'inert' : undefined },
          shown !== null
            ? h(DetailPage, {
              key: shown.id, t, series: shown, inventory, now, service, activity, switchLog, refreshing: work.refreshing, loadError, alerts: work.alerts, notice,
              onBack: back, onRefresh: () => refresh(shown.sections), onAdd: beginAdd, onRelogin: beginRelogin, onKey: beginKey,
              onModels: jump.ready ? (provider) => navigation.go(MODELS_PANEL_ID, { tab: 'providers', provider }) : null,
            })
            : h('div', { className: 'p-page fsub-main' },
              h('header', { className: 'p-page-head' },
                h('h1', null, t('title')),
                h('div', { className: 'p-head-actions' },
                  inventory && timeMs(inventory.at) !== null ? h('span', { className: 'p-updated' }, t('updatedAt', { time: clock(timeMs(inventory.at), false) })) : null,
                  h('button', { type: 'button', className: 'p-icon-button' + (work.refreshing ? ' is-busy' : ''), 'aria-label': t('refreshQuota'), 'aria-busy': work.refreshing ? 'true' : undefined, disabled: work.refreshing, onClick: () => refresh([]) }, icon('refresh')),
                  h(FloatMenu, { t }))),
              h(Alerts, { t, loadError, alerts: work.alerts, accounts: work.accounts, inventory }),
              h('nav', { className: 'p-picker', 'aria-label': t('pickSeries') }, all.map((series) => h('button', {
                key: series.id, type: 'button', className: 'p-choice', 'aria-pressed': selected === series.id, onClick: () => setSelected(series.id),
              }, h('img', { src: assetUrl('thumb-char-' + series.id + '.png'), alt: '', draggable: false }), h('span', null, series.name)))),
              inventory
                ? h(React.Fragment, null,
                  h('div', { className: 'p-feature', key: current.id }, h(Hero, { t, series: current, now, onOpen: () => open(current.id, 'hero') })),
                  h('div', { className: 'p-summary-grid' }, all.filter((series) => series.main !== null).map((series) => h(SummaryCard, { key: series.id, t, series, now, onOpen: () => open(series.id, 'summary') }))))
                : loadError !== null
                  ? h('div', { className: 'fsub-load' }, h('button', { type: 'button', className: 'sbh-btn', disabled: snapshot.status === 'loading', onClick: () => service.load() }, t('retry')))
                  : h('div', { className: 'p-empty' }, t('loading')))),
        accounts.element)
    }

    /** 侧栏入口的图标：宿主图标库里有就用它的，没有就用原型里那张线框卡片。 */
    function SidebarIcon({ size }) {
      const Gauge = primitives && primitives.IconGaugeOutlineRegular
      if (Gauge) return h(Gauge, { size })
      const side = isNum(size) ? size : 16
      return h('svg', { width: side, height: side, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('rect', { x: 3, y: 6, width: 18, height: 13, rx: 3 }), h('path', { d: 'M3 10.5h18' }), h('path', { d: 'M7 15h4' }))
    }

    // ════════════════════════════════════════════════════════════════════
    // 2b 页面「模型与提供商」
    // ════════════════════════════════════════════════════════════════════
    //
    // 四个标签：模型、提供商、全局设置、统计。改一样存一样（没有总的保存按钮）；只画按了真有作用的控件：
    // 宿主在每一行的 supports 里写明哪几样参数在这条路由上管用，enforcedOn 为空的一家整行只读。
    // enforcedOn 只说启停照办：桥（forge-claude）的行 supports 全是 false，只有开关，没有编辑与「参数归到」。

    const MODEL_TABS = ['models', 'providers', 'global', 'usage']
    /** 大系列：宿主给的代号（core/models.js 的 FAMILIES）与显示名。次序就是分组的次序；小人由宿主在每一行给（familyMascot）。 */
    const FAMILIES = [
      ['deepseek', 'DeepSeek'], ['gpt', 'GPT'], ['claude', 'Claude'], ['gemini', 'Gemini'], ['kimi', 'Kimi'],
      ['grok', 'Grok'], ['glm', 'GLM'], ['qwen', 'Qwen'], ['minimax', 'MiniMax'], ['mimo', 'MiMo'], ['other', null],
    ]
    const familyOf = (id) => FAMILIES.find((family) => family[0] === id) || FAMILIES[FAMILIES.length - 1]
    const familyName = (t, id) => familyOf(id)[1] || t('family.other')
    /** 上下文滑块的几档（真实窗口之下的；宿主不收小于 65537 的）与输出上限的几档。最右一档总是目录的真实值，缺省就在那里。 */
    const CONTEXT_STEPS = [100000, 128000, 200000, 256000, 400000, 512000, 1000000]
    const OUTPUT_STEPS = [4000, 8000, 16000, 32000, 64000, 128000, 256000]
    /** 这样大的上下文里，设的输出上限真正生效的至多是多少：DSH 的压缩要留 65536，剩下的一半给对话（宿主照此夹，core/model-settings 的 reservableOutput）。 */
    const outputRoom = (context) => Math.floor((context - 65536) / 2)
    const EFFORT_NAMES = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    const effortName = (t, effort) => (effort === null ? t('effort.default') : EFFORT_NAMES.includes(effort) ? t('effort.' + effort) : effort)
    /** 键盘拨滑块：停下这么久才存一次。 */
    const SLIDE_SAVE_MS = 500
    const SAVED_MS = 1500

    /** 1000 → 1k，1048576 → 1.05M；小数最多两位，末尾的 0 不写。 */
    function compact(value) {
      const short = (number, digits) => String(Number(number.toFixed(digits)))
      if (value >= 999500) return short(value / 1000000, 2) + 'M'
      return value >= 1000 ? short(value / 1000, value < 10000 ? 1 : 0) + 'k' : String(value)
    }
    const unknownBecause = (t, reason) => (text(reason) === null ? t('unknown') : t('unknownBecause', { reason }))
    /** 启停在这家的路由上照办。参数照不照办另看每一行的 supports。 */
    const enforced = (provider) => list(provider.enforcedOn).length > 0
    /** 人设的参数在这一行上照办：显示名改得了，「参数归到」也才有意义。 */
    const tunable = (row) => Boolean(row.supports) && row.supports.label === true
    /** Go 套餐每月的额度（美元，线上清单的原数）；没给是 null。 */
    const goQuota = (row) => (row.monthlyUsage && isNum(row.monthlyUsage.go) ? row.monthlyUsage.go : null)
    /** 一家为什么没有可设的东西：key 型的走 DSH 自己的路由；官方 runtime 的没有接进 DSH 的模型路由。 */
    const readOnlyText = (t, provider) => t(provider.kind === 'key' ? 'models.readOnly' : 'models.noRoute')

    /**
     * GET /models → 统一的模型列表：同一个实际模型（actualModel）几家都有时合成一行，参数只有一份（modelSettings，按实际模型存）。
     * 每一项：{ id, label, catalogLabel, family, sources: [{ provider, row, own }], own, enabled, set, context, output, efforts, effort, supports }。
     *   own：有一家走本模块的路由（开关管用；参数看 supports）；enabled：这些家里有没有开着的；context、output：目录的真实值（几家不同取最大的，宿主按各家自己的真实值夹），查不到是 null。
     */
    function mergeModels(data) {
      const settings = data.modelSettings !== null && typeof data.modelSettings === 'object' ? data.modelSettings : {}
      const merged = new Map()
      for (const provider of records(data.providers)) {
        for (const row of records(provider.models)) {
          if (text(row.id) === null) continue
          const id = text(row.actualModel) || row.id
          if (!merged.has(id)) merged.set(id, [])
          merged.get(id).push({ provider, row, own: enforced(provider) })
        }
      }
      return [...merged].map(([id, sources]) => {
        const owned = sources.filter((source) => source.own)
        const able = (name) => owned.filter((source) => source.row.supports && source.row.supports[name] === true)
        const most = (name, support) => {
          const rows = able(support).length > 0 ? able(support) : sources
          const found = rows.map((source) => source.row[name]).filter(isNum)
          return found.length === 0 ? null : Math.max(...found)
        }
        const same = sources.filter((source) => source.row.id === id)
        const lead = same.find((source) => source.own) || same[0] || sources[0]
        const catalogLabel = same.length === 0 ? id : text(lead.row.label) || id
        const set = Object.prototype.hasOwnProperty.call(settings, id) && settings[id] !== null && typeof settings[id] === 'object' ? settings[id] : {}
        const thinking = able('effort').map((source) => source.row).sort((a, b) => list(b.efforts).length - list(a.efforts).length)[0] || null
        return {
          id, sources, set, catalogLabel, label: text(set.label) || catalogLabel, family: familyOf(lead.row.family)[0], familyMascot: text(lead.row.familyMascot), own: owned.length > 0,
          enabled: owned.some((source) => source.row.enabled !== false),
          context: most('contextWindow', 'contextWindow'), output: most('maxOutput', 'maxOutput'),
          efforts: thinking === null ? [] : list(thinking.efforts), effort: thinking === null ? null : text(thinking.defaultEffort),
          supports: Object.fromEntries(['label', 'contextWindow', 'effort', 'maxOutput', 'temperature', 'prompt'].map((name) => [name, able(name).length > 0])),
        }
      })
    }

    /** 滑块的几档：真实值之下的整档（离真实值太近的不要），加上人设过的那个数，最右是真实值。 */
    function stepsBelow(candidates, real, set) {
      const values = candidates.filter((value) => value <= real * 0.9)
      if (isNum(set) && set < real && !values.includes(set)) values.push(set)
      return [...values, real].sort((a, b) => a - b)
    }

    // ── 小件 ──

    /** 一个大系列的标记：宿主给了小人就画它，没有就是首字母。rows 是这一组的几行（同一系列，小人一样）。 */
    function FamilyMark({ family, rows }) {
      const art = rows.length === 0 ? null : rows[0].familyMascot
      return !MASCOT_IDS.includes(art)
        ? h('span', { className: 'fsub-symbol', 'aria-hidden': true }, (family[1] || '…').slice(0, 1))
        : h('img', { className: 'fsub-avatar', src: assetUrl('thumb-char-' + art + '.png'), alt: '', draggable: false })
    }
    function ProviderMark({ provider }) {
      const mascot = MASCOT_IDS.includes(provider.mascot) ? provider.mascot : null
      return mascot === null
        ? h('span', { className: 'fsub-symbol', 'aria-hidden': true }, provider.id === 'opencode' ? '⌘' : titleOf(provider).slice(0, 1))
        : h('img', { className: 'fsub-avatar', src: assetUrl('thumb-char-' + mascot + '.png'), alt: '', draggable: false })
    }

    const Toggle = ({ label, checked, busy, onChange }) => h('button', {
      type: 'button', className: 'p-switch', role: 'switch', 'aria-checked': checked, 'aria-label': label, 'aria-busy': busy ? 'true' : undefined, disabled: busy,
      onClick: () => onChange(!checked),
    }, h('i'))

    /** 两三个里选一个的一排按钮。 */
    const Segments = ({ label, options, value, onChange }) => h('div', { className: 'fsub-segments', role: 'group', 'aria-label': label },
      options.map(([id, name]) => h('button', { key: id, type: 'button', 'aria-pressed': value === id, onClick: () => onChange(id) }, name)))

    const Select = ({ label, value, busy, options, onChange }) => h('select', {
      className: 'fsub-select', 'aria-label': label, value, disabled: busy, 'aria-busy': busy ? 'true' : undefined, onChange: (event) => onChange(event.currentTarget.value),
    }, options.map(([id, name]) => h('option', { key: id, value: id }, name)))

    /** 只读的一项：名字与值（查不到就写「查不到」）。 */
    const Fact = ({ t, label, value }) => h('div', { className: 'fsub-fact' }, h('span', null, label),
      value === null ? h('strong', { 'data-tone': 'unknown' }, t('unknown')) : h('strong', null, value))

    /**
     * 分档的滑块（指针与键盘的逻辑照原型）：拖着时跟手，松手才存；键盘拨动停下半秒、或焦点离开时存。
     * 正在存的时候 value 已经是目标值，不接受再拨。
     */
    function Slider({ label, name, values, value, format, effort, busy, onCommit }) {
      const count = values.length - 1
      // 只有一档时滑块没有意义，调用的地方画只读的字；真走到这里也不除以 0。
      const portion = (step) => (count === 0 ? 1 : step / count)
      const found = values.indexOf(value)
      const index = found === -1 ? count : found
      /** 拨到一半的位置（0–1）；null 是没在拨。 */
      const [draft, setDraft] = useState(null)
      const pointer = useRef(null)
      const typed = useRef(null)
      const commit = useRef(null)
      commit.current = (step) => { if (step !== index) onCommit(values[step]) }
      const flush = () => {
        const waiting = typed.current
        if (waiting === null) return
        typed.current = null
        clearTimeout(waiting.timer)
        setDraft(null)
        commit.current(waiting.step)
      }
      // 拨完马上离开了页面：照样存。
      useEffect(() => () => { if (typed.current !== null) { clearTimeout(typed.current.timer); commit.current(typed.current.step); typed.current = null } }, [])

      const ratio = draft === null ? portion(index) : draft
      const active = Math.round(ratio * count)
      const top = effort && active === count && values[count] === 'max'
      const ratioAt = (event) => {
        const box = event.currentTarget.getBoundingClientRect()
        return Math.max(0, Math.min(1, (event.clientX - box.left - 11) / Math.max(1, box.width - 22)))
      }
      const finish = (event, keep) => {
        if (pointer.current === null || pointer.current.id !== event.pointerId) return
        pointer.current = null
        setDraft(null)
        if (keep) commit.current(Math.round(ratioAt(event) * count))
      }
      const at = 'calc(' + ratio * 100 + '% + ' + (0.5 - ratio) * 22 + 'px)'
      return h('div', { className: 'fsub-slider', 'data-kind': effort ? 'effort' : 'size', 'data-dragging': draft !== null ? 'true' : undefined, 'data-top': top ? 'true' : undefined },
        h('div', { className: 'fsub-slider-label' }, h('span', null, label), h('strong', null, format(values[active]))),
        h('div', { className: 'fsub-slider-track' },
          h('div', { className: 'fsub-slider-rail', 'aria-hidden': true }, h('i', { style: { width: at } })),
          h('div', { className: 'fsub-slider-ticks', 'aria-hidden': true }, values.map((step, i) => h('i', { key: String(step), 'data-on': i <= active ? 'true' : undefined, style: { left: portion(i) * 100 + '%' } }))),
          top ? h('div', { className: 'fsub-slider-dots', 'aria-hidden': true }, [0, 1, 2, 3, 4, 5].map((i) => h('i', { key: i, style: { left: 8 + i * 15 + '%', animationDelay: i * 0.4 + 's' } }))) : null,
          h('div', { className: 'fsub-slider-thumb', 'aria-hidden': true, style: { left: at } }),
          h('div', {
            className: 'fsub-slider-hit', role: 'slider', tabIndex: 0, 'aria-label': name, 'aria-valuemin': 0, 'aria-valuemax': count, 'aria-valuenow': active,
            'aria-valuetext': format(values[active]), 'aria-busy': busy ? 'true' : undefined, 'aria-disabled': busy ? 'true' : undefined,
            onPointerDown: (event) => {
              if (busy || event.button !== 0 || event.isPrimary === false) return
              event.preventDefault()
              event.currentTarget.focus({ preventScroll: true })
              pointer.current = { id: event.pointerId }
              if (event.currentTarget.setPointerCapture) event.currentTarget.setPointerCapture(event.pointerId)
              setDraft(ratioAt(event))
            },
            onPointerMove: (event) => { if (pointer.current !== null && pointer.current.id === event.pointerId) setDraft(ratioAt(event)) },
            onPointerUp: (event) => finish(event, true),
            onPointerCancel: (event) => finish(event, false),
            onLostPointerCapture: (event) => finish(event, false),
            onBlur: flush,
            onKeyDown: (event) => {
              const from = typed.current === null ? index : typed.current.step
              const next = { ArrowRight: from + 1, ArrowUp: from + 1, ArrowLeft: from - 1, ArrowDown: from - 1, Home: 0, End: count }[event.key]
              if (next === undefined) return
              event.preventDefault()
              if (busy) return
              const step = Math.max(0, Math.min(count, next))
              if (typed.current !== null) clearTimeout(typed.current.timer)
              typed.current = { step, timer: setTimeout(flush, SLIDE_SAVE_MS) }
              setDraft(portion(step))
            },
          })))
    }

    /** 读不到时：原因加「重试」。 */
    const LoadFailed = ({ t, message, onRetry }) => h('div', { className: 'fsub-load' },
      h('div', { className: 'sbh-err', role: 'alert' }, message), h('button', { type: 'button', className: 'sbh-btn', onClick: onRetry }, t('retry')))

    // ── 标签「模型」 ──

    const settingsScope = (id) => 'settings\n' + id
    const enabledScope = (id) => 'enabled\n' + id
    /** 开关一批（一个模型在几家）。 */
    const saveEnabled = (models, scope, name, targets, enabled) => models.save({ scope, name, fields: { enabled }, path: 'models/' + (enabled ? 'enable' : 'disable'), body: { targets } })

    function ModelRow({ t, model, state, models, onEdit }) {
      const pending = { ...state.pending[settingsScope(model.id)], ...state.pending[enabledScope(model.id)] }
      const busy = (field) => Object.prototype.hasOwnProperty.call(pending, field)
      const errors = [state.errors[settingsScope(model.id)], state.errors[enabledScope(model.id)]].filter((line) => text(line) !== null)
      const set = { ...model.set, ...pending }
      const patch = (field, value) => models.save({ scope: settingsScope(model.id), name: model.label, fields: { [field]: value }, path: 'models/settings', body: { model: model.id, patch: { [field]: value } } })
      const saving = state.pending[settingsScope(model.id)] !== undefined
      /** 上下文与输出上限：最右是目录的真实值，拨到那里就是不设。 */
      const size = (field, real, candidates, label, most = Infinity) => {
        const own = isNum(set[field]) && most >= 1 ? Math.min(set[field], most) : null
        if (real === null) return h(Fact, { t, label, value: own === null ? null : compact(own) })
        const values = stepsBelow(candidates.filter((value) => value <= most), real, own)
        if (!model.supports[field] || values.length < 2) return h(Fact, { t, label, value: compact(real) })
        return h(Slider, {
          label, name: model.label + ' · ' + label, values, value: own === null ? real : Math.min(own, real), format: compact, busy: saving,
          onCommit: (value) => patch(field, value === real ? null : value),
        })
      }
      const windows = [set.contextWindow, model.context].filter(isNum)
      const room = windows.length === 0 ? Infinity : outputRoom(Math.min(...windows))
      // 目录没说缺省是哪一档时，最左多一档「缺省」（不设）。
      const efforts = model.effort !== null && model.efforts.includes(model.effort) ? model.efforts : [null, ...model.efforts]
      const effort = model.efforts.includes(set.defaultEffort) ? set.defaultEffort : efforts[0] === null ? null : model.effort
      const checked = busy('enabled') ? pending.enabled : model.enabled
      const quotas = model.sources.map((source) => goQuota(source.row)).filter((value) => value !== null)
      const from = model.sources.map(({ provider, row, own }) => titleOf(provider) + (row.id === model.id ? '' : '（' + row.id + '）') + (own && row.enabled === false && model.enabled ? t('models.off') : ''))
      const line = [...(model.label === model.id ? [] : [model.id]), ...from, ...(quotas.length === 0 ? [] : [t('models.goQuota', { amount: Math.max(...quotas) })])]
      const badges = [
        model.sources.some(({ row }) => row.training === true) ? ['training', 'warn', t('models.training')] : null,
        model.sources.some(({ row }) => row.custom === true) ? ['custom', '', t('models.custom')] : null,
        model.sources.some(({ row }) => row.source === 'fallback') ? ['fallback', '', t('models.fallback')] : null,
      ].filter((badge) => badge !== null)
      const name = [h('strong', { key: 'name' }, model.label), h('span', { key: 'from' }, line.join(' · ')),
        badges.length === 0 ? null : h('span', { key: 'badges', className: 'fsub-badges' }, badges.map(([id, tone, label]) => h('span', { key: id, className: 'sbh-badge' + (tone === '' ? '' : ' ' + tone), 'data-badge': id }, label)))]
      return h('div', { className: 'fsub-model-row', 'data-model': model.id, 'data-own': model.own ? 'true' : 'false' },
        model.supports.label
          ? h('button', { type: 'button', className: 'fsub-model-name', 'aria-label': t('models.edit', { name: model.label }), onClick: () => onEdit(model) }, name)
          : h('div', { className: 'fsub-model-name' }, name),
        size('contextWindow', model.context, CONTEXT_STEPS, t('models.context')),
        // 只读的一行没有思考强度可调：那一格写明为什么只能看。
        !model.own ? h('span', { className: 'fsub-read-only' }, readOnlyText(t, model.sources[0].provider)) : model.efforts.length === 0 ? h('div', { className: 'fsub-blank' })
          // 目录只给一档、缺省就是它：没有可拨的，写出是哪一档。
          : efforts.length < 2 ? h(Fact, { t, label: t('models.effort'), value: effortName(t, effort) })
          : h(Slider, {
            label: t('models.effort'), name: model.label + ' · ' + t('models.effort'), values: efforts, value: effort, format: (value) => effortName(t, value), effort: true, busy: saving,
            onCommit: (value) => patch('defaultEffort', value === (efforts[0] === null ? null : model.effort) ? null : value),
          }),
        size('maxOutput', model.output, OUTPUT_STEPS, t('models.output'), room),
        model.own
          ? h(Toggle, {
            label: t('models.show', { name: model.label }), checked, busy: busy('enabled'),
            onChange: (enabled) => saveEnabled(models, enabledScope(model.id), model.label, model.sources.filter((source) => source.own).map((source) => ({ provider: source.provider.id, model: source.row.id })), enabled),
          })
          : null,
        errors.length === 0 ? null : h('div', { className: 'sbh-err fsub-row-error', role: 'alert' }, errors.join(' ')))
    }

    function ModelsTab({ t, merged, state, models, onEdit, onAdd }) {
      const [query, setQuery] = useState('')
      const [filter, setFilter] = useState('all')
      const families = FAMILIES.filter(([id]) => merged.some((model) => model.family === id))
      const shown = families.some(([id]) => id === filter) ? filter : 'all'
      const words = query.trim().toLowerCase()
      const found = merged.filter((model) => (shown === 'all' || model.family === shown)
        && (words === '' || [model.label, model.id, ...model.sources.map((source) => source.row.id)].some((value) => value.toLowerCase().includes(words))))
      const unread = records(state.data.providers).filter((provider) => provider.state === 'unknown')
      return h(React.Fragment, null,
        h('div', { className: 'fsub-toolbar' },
          h('input', { type: 'search', className: 'sbh-input fsub-search', placeholder: t('models.search'), 'aria-label': t('models.search'), value: query, onChange: (event) => setQuery(event.currentTarget.value) }),
          h(Select, { label: t('models.filter'), value: shown, options: [['all', t('models.all')], ...families.map(([id]) => [id, familyName(t, id)])], onChange: setFilter }),
          h('button', { type: 'button', className: 'sbh-btn p-action-primary', 'data-action': 'add-model', onClick: onAdd }, t('models.add'))),
        merged.length === 0 ? h('div', { className: 'p-empty' }, t('models.none')) : null,
        merged.length > 0 && found.length === 0
          ? h('div', { className: 'p-empty fsub-none' }, h('span', null, t('models.noMatch')), h('button', { type: 'button', className: 'sbh-btn', onClick: () => { setQuery(''); setFilter('all') } }, t('models.clear')))
          : null,
        families.map((family) => {
          const rows = found.filter((model) => model.family === family[0])
          return rows.length === 0 ? null : h('section', { className: 'fsub-model-group', key: family[0], 'data-family': family[0] },
            h('h2', null, h(FamilyMark, { family, rows }), h('span', null, familyName(t, family[0])), h('span', { className: 'p-count' }, rows.length)),
            rows.map((model) => h(ModelRow, { key: model.id, t, model, state, models, onEdit })))
        }),
        unread.length === 0 ? null : h('section', { className: 'fsub-unread' }, h('h2', null, t('models.unread')),
          unread.map((provider) => h('p', { key: provider.id, 'data-unread': provider.id }, h('strong', null, titleOf(provider)), h('span', null, unknownBecause(t, provider.reason))))))
    }

    // ── 弹窗：编辑一个模型、添加模型、挑一家来连 ──

    const Field = ({ label, children }) => h('label', { className: 'sbh-flow-row fsub-stack' }, h('span', null, label), children)

    function ModelEditor({ t, model, models, closing, onClose }) {
      const [values, setValues] = useState(() => ({
        label: text(model.set.label) || '', temperature: isNum(model.set.temperature) ? String(model.set.temperature) : '', prompt: text(model.set.prompt) || '',
        contextWindow: isNum(model.set.contextWindow) ? String(model.set.contextWindow) : '', maxOutput: isNum(model.set.maxOutput) ? String(model.set.maxOutput) : '',
      }))
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [armed, setArmed] = useState(null)
      const live = useLive()
      const field = (name, props) => ({ value: values[name], disabled: busy, onChange: (event) => { const { value } = event.currentTarget; setValues((before) => ({ ...before, [name]: value })) }, ...props })
      // 目录查不到真实值的那两样，行上没有滑块，在这里填数。
      const sizes = [['contextWindow', model.context, t('models.context')], ['maxOutput', model.output, t('models.output')]].filter(([name, real]) => real === null && model.supports[name])
      const run = (job) => {
        setBusy(true)
        setError('')
        models.save({ name: model.label, quiet: true, ...job }).then((message) => {
          if (!live.current) return
          setBusy(false)
          if (message === '') onClose()
          else setError(message)
        })
      }
      const save = () => {
        const patch = {}
        const put = (name, value) => { if (value !== (model.set[name] === undefined ? null : model.set[name])) patch[name] = value }
        put('label', values.label.trim() === '' || values.label.trim() === model.catalogLabel ? null : values.label.trim())
        if (model.supports.prompt) put('prompt', values.prompt.trim() === '' ? null : values.prompt)
        for (const name of [...(model.supports.temperature ? ['temperature'] : []), ...sizes.map(([size]) => size)]) {
          const raw = values[name].trim()
          const number = Number(raw)
          if (raw !== '' && !Number.isFinite(number)) { setError(t('models.badNumber')); return }
          if (name === 'temperature' && (number < 0 || number > 2)) { setError(t('models.badTemperature')); return }
          put(name, raw === '' ? null : number)
        }
        if (Object.keys(patch).length === 0) { onClose(); return }
        run({ scope: settingsScope(model.id), fields: patch, path: 'models/settings', body: { model: model.id, patch } })
      }
      const customs = model.sources.filter(({ row }) => row.custom === true)
      return h(ModalShell, { title: model.label, closing, onEscape: () => { if (!busy) onClose() }, onBackdrop: null },
        h(Field, { label: t('models.name') }, h('input', field('label', { className: 'sbh-input', type: 'text', maxLength: 80, placeholder: model.catalogLabel }))),
        sizes.map(([name, , label]) => h(Field, { key: name, label }, h('input', field(name, { className: 'sbh-input', type: 'text', inputMode: 'numeric', placeholder: t('unknown') })))),
        model.supports.temperature ? h(Field, { label: t('models.temperature') }, h('input', field('temperature', { className: 'sbh-input', type: 'text', inputMode: 'decimal', placeholder: '0–2' }))) : null,
        model.supports.prompt ? h(Field, { label: t('models.prompt') }, h('textarea', field('prompt', { className: 'sbh-input fsub-area', rows: 6, maxLength: 20000 }))) : null,
        error === '' ? null : h('div', { className: 'sbh-err', role: 'alert' }, error),
        h('div', { className: 'sbh-flow-actions' },
          customs.map(({ provider, row }) => h('button', {
            key: provider.id, type: 'button', className: 'sbh-btn ghost fsub-remove', 'data-remove': provider.id, disabled: busy, onBlur: () => setArmed(null),
            onClick: () => {
              if (armed !== provider.id) { setArmed(provider.id); return }
              run({ scope: enabledScope(model.id), fields: {}, path: 'models/custom', body: { provider: provider.id, model: row.id, remove: true } })
            },
          }, armed === provider.id ? t('models.confirmRemove') : t('models.remove', { name: titleOf(provider) }))),
          h('button', { type: 'button', className: 'sbh-btn ghost', 'data-role': 'cancel', disabled: busy, onClick: onClose }, t('cancel')),
          h('button', { type: 'button', className: 'sbh-btn p-action-primary', 'data-role': 'save', disabled: busy, 'aria-busy': busy ? 'true' : undefined, onClick: save }, t('save'))))
    }

    /** 添加模型：选一家（只有本模块自己的路由能加），填 id 与上下文；OpenCode 从线上清单里还不认识的那些里挑（addable）。 */
    function ModelAdder({ t, data, models, initial, closing, onClose }) {
      const providers = records(data.providers).filter((provider) => enforced(provider) && provider.id !== 'claude')
      const [providerId, setProvider] = useState(() => (providers.some((provider) => provider.id === initial) ? initial : providers.length === 0 ? '' : providers[0].id))
      const [id, setId] = useState('')
      const [context, setContext] = useState('')
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const live = useLive()
      const provider = providers.find((entry) => entry.id === providerId) || null
      const picking = providerId === 'opencode'
      const addable = picking && provider !== null && Array.isArray(provider.addable) ? records(provider.addable).filter((entry) => text(entry.id) !== null) : null
      const chosen = addable === null || addable.length === 0 ? null : addable.find((entry) => entry.id === id) || addable[0]
      const model = picking ? (chosen === null ? '' : chosen.id) : id.trim()
      const save = () => {
        const raw = context.trim()
        if (raw !== '' && !Number.isFinite(Number(raw))) { setError(t('models.badNumber')); return }
        setBusy(true)
        setError('')
        models.save({
          scope: 'custom\n' + providerId, name: model, fields: {}, quiet: true, path: 'models/custom',
          body: { provider: providerId, model, ...(raw === '' ? {} : { contextWindow: Number(raw) }) },
        }).then((message) => {
          if (!live.current) return
          setBusy(false)
          if (message === '') onClose()
          else setError(message)
        })
      }
      return h(ModalShell, { title: t('models.add'), closing, onEscape: () => { if (!busy) onClose() }, onBackdrop: null },
        provider === null ? h('div', { className: 'sbh-flow-row' }, t('models.noneAddable')) : h(Field, { label: t('tab.provider') },
          h(Select, { label: t('tab.provider'), value: providerId, busy, options: providers.map((entry) => [entry.id, titleOf(entry)]), onChange: (next) => { setProvider(next); setId(''); setError('') } })),
        provider === null ? null
          : picking
            ? chosen === null
              ? h('div', { className: 'sbh-flow-row' }, addable === null ? unknownBecause(t, provider.reason) : t('models.nothingNew'))
              : h(Field, { label: t('models.id') }, h(Select, { label: t('models.id'), value: chosen.id, busy, options: addable.map((entry) => [entry.id, (text(entry.label) || entry.id) + (goQuota(entry) === null ? '' : ' · ' + t('models.goQuota', { amount: goQuota(entry) }))]), onChange: setId }))
            : h(Field, { label: t('models.id') }, h('input', { className: 'sbh-input', type: 'text', autoCapitalize: 'off', autoComplete: 'off', spellCheck: false, value: id, disabled: busy, onChange: (event) => setId(event.currentTarget.value) })),
        provider === null || (picking && chosen === null) ? null
          : h(Field, { label: t('models.context') }, h('input', {
            className: 'sbh-input', type: 'text', inputMode: 'numeric', value: context, disabled: busy, onChange: (event) => setContext(event.currentTarget.value),
            placeholder: picking && isNum(chosen.contextWindow) ? String(chosen.contextWindow) : '200000',
          })),
        error === '' ? null : h('div', { className: 'sbh-err', role: 'alert' }, error),
        h('div', { className: 'sbh-flow-actions' },
          h('button', { type: 'button', className: 'sbh-btn ghost', 'data-role': 'cancel', disabled: busy, onClick: onClose }, t('cancel')),
          h('button', { type: 'button', className: 'sbh-btn p-action-primary', 'data-role': 'save', disabled: busy || model === '', 'aria-busy': busy ? 'true' : undefined, onClick: save }, t('models.addConfirm'))))
    }

    /** 新连接提供商：七家里挑一家，一种方式一个按钮，接着就是现有的登录 / 填 key 弹窗。 */
    function ConnectPicker({ t, inventory, closing, onClose, onPick }) {
      return h(ModalShell, { title: t('providers.connect'), closing, onEscape: onClose, onBackdrop: onClose },
        records(inventory.providers).map((provider) => {
          const methods = provider.login && provider.login.canAdd === true ? methodsOf(provider) : []
          return h('div', { key: provider.id, className: 'sbh-flow-row fsub-connect-row' }, h(ProviderMark, { provider }), h('strong', null, titleOf(provider)),
            h('span', { className: 'fsub-connect-methods' }, methods.length === 0 ? t('providers.full')
              : methods.map((method) => h('button', { key: method.id, type: 'button', className: 'sbh-btn', 'data-connect': provider.id + ':' + method.id, onClick: () => onPick(provider, method) }, methodButton(t, method)))))
        }),
        h('div', { className: 'sbh-flow-actions' }, h('button', { type: 'button', className: 'sbh-btn ghost', 'data-role': 'cancel', onClick: onClose }, t('cancel'))))
    }

    // ── 标签「提供商」 ──

    function ProviderList({ t, inventory, state, onOpen, onConnect }) {
      const catalogs = state.data === null ? [] : records(state.data.providers)
      return h(React.Fragment, null,
        h('div', { className: 'fsub-toolbar' }, h('button', { type: 'button', className: 'sbh-btn p-action-primary', 'data-action': 'connect', onClick: onConnect }, t('providers.connect'))),
        h('div', { className: 'fsub-provider-list' }, records(inventory.providers).map((provider) => {
          const accounts = accountsOf(provider)
          const ways = [...new Set(accounts.map((account) => methodsOf(provider).find((method) => method.id === account.auth)).filter((method) => method !== undefined).map((method) => methodName(t, method)))]
          const catalog = catalogs.find((entry) => entry.id === provider.id) || null
          const count = catalog === null || catalog.state === 'unknown' && records(catalog.models).length === 0 ? null : records(catalog.models).filter((row) => row.enabled !== false).length
          const status = provider.routeStatus
          return h('button', { key: provider.id, type: 'button', className: 'fsub-provider-row', 'data-provider': provider.id, onClick: () => onOpen(provider.id) },
            h(ProviderMark, { provider }),
            h('span', { className: 'fsub-provider-name' }, h('strong', null, titleOf(provider)),
              h('span', null, accounts.length === 0 ? t('notConnected') : ways.length === 0 ? t('accounts', { count: accounts.length }) : ways.join(' · ')),
              status && status.state === 'unavailable' && accounts.length > 0 ? h('span', { 'data-tone': 'danger' }, t('route.unavailable', { route: text(status.route) || provider.id, reason: text(status.reason) || t('unknown') })) : null,
              noCurrentKey(provider) ? h('span', { 'data-tone': 'danger' }, t('flag.noCurrentKey')) : null),
            h('span', { className: 'p-count' }, t('providers.connections', { count: accounts.length })),
            h('span', { className: 'p-count' }, count !== null ? t('providers.models', { count }) : catalog === null && text(state.error) === null ? t('loading') : t('providers.modelsUnknown')),
            h('span', { className: 'p-count', 'aria-hidden': true }, '›'))
        })))
    }

    /** 一家的模型：开关，以及「归到」哪个实际模型（映射只决定用哪份参数，不改发出去的名字）。 */
    function ProviderModels({ t, provider, merged, state, models }) {
      const catalog = state.data === null ? null : records(state.data.providers).find((entry) => entry.id === provider.id) || null
      const rows = catalog === null ? [] : records(catalog.models).filter((row) => text(row.id) !== null)
      const own = catalog !== null && enforced(catalog)
      const targets = merged.map((model) => [model.id, model.label === model.id ? model.id : model.label + ' · ' + model.id])
      const scopeOf = (row) => 'provider\n' + provider.id + '\n' + row.id
      return h('section', { className: 'sbh-section p-total-section fsub-provider-models', 'data-provider': provider.id },
        h('h2', { className: 'p-total-label' }, t('tab.models')),
        catalog === null
          ? text(state.error) === null ? h('div', { className: 'sbh-empty' }, t('loading')) : h(LoadFailed, { t, message: state.error, onRetry: () => models.load() })
          : catalog.state === 'unknown' ? h('div', { className: 'fsub-reason' }, unknownBecause(t, catalog.reason)) : null,
        catalog !== null && catalog.state !== 'unknown' && rows.length === 0 ? h('div', { className: 'sbh-empty' }, t('models.none')) : null,
        rows.length > 0 && !own ? h('div', { className: 'fsub-reason fsub-read-only' }, readOnlyText(t, catalog)) : null,
        rows.map((row) => {
          const pending = { ...state.pending[scopeOf(row)] }
          const actual = Object.prototype.hasOwnProperty.call(pending, 'mapping') ? pending.mapping : text(row.actualModel) || row.id
          const quota = goQuota(row)
          const error = text(state.errors[scopeOf(row)])
          const label = text(row.label) || row.id
          const facts = [...(label === row.id ? [] : [row.id]), ...(provider.id === 'opencode' ? [quota === null ? t('models.goQuotaUnknown') : t('models.goQuota', { amount: quota })] : [])]
          return h('div', { key: row.id, className: 'fsub-map-row', 'data-request': row.id },
            h('div', { className: 'fsub-map-name' }, h('strong', null, label), facts.length === 0 ? null : h('span', null, facts.join(' · ')),
              row.training === true ? h('span', { className: 'fsub-badges' }, h('span', { className: 'sbh-badge warn', 'data-badge': 'training' }, t('models.training'))) : null),
            own && tunable(row) ? h('label', { className: 'fsub-map-target' }, h('span', null, t('providers.mapsTo')), h(Select, {
              label: t('providers.mapping', { name: label }), value: actual, busy: pending.mapping !== undefined,
              options: [[row.id, t('providers.sameName')], ...targets.filter(([id]) => id !== row.id)],
              onChange: (next) => models.save({ scope: scopeOf(row), name: label, fields: { mapping: next }, path: 'models/mapping', body: { provider: provider.id, request: row.id, model: next === row.id ? null : next } }),
            })) : null,
            own ? h(Toggle, {
              label: t('models.show', { name: label }), checked: pending.enabled !== undefined ? pending.enabled : row.enabled !== false, busy: pending.enabled !== undefined,
              onChange: (enabled) => saveEnabled(models, scopeOf(row), label, [{ provider: provider.id, model: row.id }], enabled),
            }) : null,
            error === null ? null : h('div', { className: 'sbh-err fsub-row-error', role: 'alert' }, error))
        }))
    }

    // ── 标签「全局设置」 ──

    function GateSwitch({ t, inventory, service, activity }) {
      const live = useLive()
      const [pending, setPending] = useState(null)
      const [error, setError] = useState('')
      const known = typeof inventory.autoSwitchAll === 'boolean'
      const change = (enabled) => {
        setPending(enabled)
        setError('')
        service.setAutoSwitchAll({ enabled }).then(
          () => { if (live.current) setPending(null) },
          (failure) => { if (live.current) { setError(messageOf(failure)); setPending(null) } else activity.alert(t('providerFailure', { provider: t('global.gate'), message: messageOf(failure) })) })
      }
      return h('section', { className: 'sbh-section fsub-rotation fsub-gate' },
        h('div', { className: 'fsub-rotation-row' }, h('span', { className: 'fsub-rotation-label' }, t('global.gate')),
          known ? h(Toggle, { label: t('global.gate'), checked: pending !== null ? pending : inventory.autoSwitchAll, busy: pending !== null, onChange: change })
            : h('span', { className: 'fsub-rotation-unknown', 'data-tone': 'unknown' }, t('unknown'))),
        gateClosed(inventory) ? h('p', { className: 'fsub-rotation-gate' }, t('rotation.gateOff')) : null,
        error === '' ? null : h('div', { className: 'sbh-err', role: 'alert' }, error))
    }

    function GlobalTab({ t, inventory, service, activity, switchLog }) {
      const rotating = records(inventory.providers).filter((provider) => Object.prototype.hasOwnProperty.call(ROTATION_NOTES, provider.id) && rotatable(provider, accountsOf(provider)))
      return h('div', { className: 'p-detail-content' },
        h(GateSwitch, { t, inventory, service, activity }),
        h('section', { className: 'sbh-section p-total-section fsub-rotations' }, h('h2', { className: 'p-total-label' }, t('rotation.label')),
          rotating.length === 0 ? h('div', { className: 'sbh-empty' }, t('global.noneRotating')) : rotating.map((provider) => h(RotationSwitch, { key: provider.id, t, provider, service, activity, bare: true }))),
        h(SwitchLog, { t, inventory, switchLog }))
    }

    // ── 标签「统计」 ──

    const USAGE_DAYS = [1, 7, 30]
    /** 一组用量行的合计。tokens 是 null：一次都没报过 token（查不到，不是 0）；hit：输入里命中缓存的百分比。 */
    function usageTotal(rows) {
      const sum = (name) => rows.reduce((total, row) => total + (isNum(row[name]) ? row[name] : 0), 0)
      const prompt = sum('input') + sum('cacheRead') + sum('cacheWrite')
      const tokens = prompt + sum('output')
      return { calls: sum('calls'), failed: sum('failed'), noUsage: sum('noUsage'), tokens: tokens === 0 ? null : tokens, hit: prompt === 0 ? null : (sum('cacheRead') / prompt) * 100 }
    }

    function UsageTab({ t, usage }) {
      const state = useStore(usage.source)
      const [days, setDays] = useState(1)
      const [metric, setMetric] = useState('calls')
      const [open, setOpen] = useState([])
      useEffect(() => { usage.load(days) }, [usage, days])
      const data = state.days === days ? state.data : null
      const rows = data === null ? [] : records(data.rows)
      const since = data === null ? null : timeMs(data.since)
      const groups = FAMILIES.map((family) => ({ family, rows: rows.filter((row) => familyOf(row.family)[0] === family[0]) })).filter((group) => group.rows.length > 0).map((group) => ({ ...group, total: usageTotal(group.rows) }))
      const amount = (total) => (metric === 'calls' ? total.calls : total.tokens)
      /** 合计里缺了几次没报 token 的：写在名字下面，不让那个数看着像全的（一次都没报过的另写「查不到」）。 */
      const partial = (total) => total.noUsage > 0 && total.tokens !== null
      const largest = Math.max(1, ...groups.map((group) => amount(group.total) || 0))
      groups.sort((a, b) => (amount(b.total) || 0) - (amount(a.total) || 0))
      const cells = (total) => [
        h('span', { key: 'amount', 'data-cell': 'amount', 'data-tone': amount(total) === null ? 'unknown' : undefined }, amount(total) === null ? t('unknown') : metric === 'calls' ? total.calls : compact(total.tokens)),
        h('span', { key: 'hit', 'data-cell': 'hit', 'data-tone': total.hit === null ? 'unknown' : undefined }, total.hit === null ? t('unknown') : percentText(Math.round(total.hit * 10) / 10) + '%'),
        h('span', { key: 'failed', 'data-cell': 'failed' }, total.failed),
      ]
      return h(React.Fragment, null,
        h('div', { className: 'fsub-toolbar' },
          h(Segments, { label: t('usage.range'), options: USAGE_DAYS.map((value) => [value, t('usage.days' + value)]), value: days, onChange: setDays }),
          h(Segments, { label: t('usage.metric'), options: [['calls', t('usage.calls')], ['tokens', 'Tokens']], value: metric, onChange: setMetric }),
          since === null ? null : h('span', { className: 'p-count fsub-since' }, t('usage.since', { time: new Date(since).getFullYear() + '-' + dayClock(since) }))),
        state.status === 'error' ? h(LoadFailed, { t, message: text(state.error) || t('unknown'), onRetry: () => usage.load(days) }) : null,
        data === null ? (state.status === 'error' ? null : h('div', { className: 'p-empty' }, t('loading')))
          : groups.length === 0 ? h('div', { className: 'p-empty' }, since === null ? t('usage.never') : t('usage.none'))
            : h('div', { className: 'fsub-usage' },
              h('div', { className: 'fsub-usage-row fsub-usage-head' }, h('span', null, t('usage.family')), h('span', null, metric === 'calls' ? t('usage.calls') : 'Tokens'), h('span', null, t('usage.hit')), h('span', null, t('usage.failed'))),
              groups.map(({ family, rows: members, total }) => {
                const expanded = open.includes(family[0])
                return h('div', { key: family[0], className: 'fsub-usage-group', 'data-family': family[0] },
                  h('button', { type: 'button', className: 'fsub-usage-row', 'aria-expanded': expanded, onClick: () => setOpen(expanded ? open.filter((id) => id !== family[0]) : [...open, family[0]]) },
                    h('span', { className: 'fsub-usage-name' }, h(FamilyMark, { family, rows: members }),
                      h('span', null, h('strong', null, familyName(t, family[0])), partial(total) ? h('small', null, t('usage.noTokens', { count: total.noUsage })) : null)), cells(total),
                    h('i', { className: 'fsub-usage-bar', style: { width: ((amount(total) || 0) / largest) * 100 + '%' } })),
                  expanded ? [...members].sort((a, b) => (amount(usageTotal([b])) || 0) - (amount(usageTotal([a])) || 0)).map((row) => h('div', { key: row.route + '/' + row.model, className: 'fsub-usage-row fsub-usage-model' },
                    h('span', { className: 'fsub-usage-name' }, h('span', null, row.model), h('small', null, row.route + (partial(usageTotal([row])) ? ' · ' + t('usage.noTokens', { count: row.noUsage }) : ''))), cells(usageTotal([row])))) : null)
              })))
    }

    // ── 页面本体 ──

    function useJump(navigation, panel) {
      const { ready } = useStore(navigation.source)
      const [target] = useState(() => navigation.peek(panel))
      useEffect(() => { navigation.clear() }, [navigation])
      return { ready, target }
    }

    function ModelsPanel({ t, useInventory, service, activity, switchLog, models, usage, navigation }) {
      const snapshot = useInventory((value) => value)
      const inventory = snapshot.data
      const work = useStore(activity.source)
      const state = useStore(models.source)
      const jump = useJump(navigation, MODELS_PANEL_ID)
      const [tab, setTab] = useState(jump.target === null ? 'models' : jump.target.tab)
      const [selected, setSelected] = useState(jump.target === null ? null : jump.target.provider || null)
      const accounts = useAccountDialogs({ t, service, activity })
      /** 本页自己的弹窗：编辑模型、添加模型、挑一家来连。 */
      const [sheet, setSheet] = useState(null)
      const lingering = useLingering(sheet)
      const [savedShown, setSavedShown] = useState(false)
      const savedAt = useRef(state.saved)
      const scroller = useRef(null)
      const tabs = useRef(null)
      const backButton = useRef(null)
      const cameFrom = useRef(null)
      const now = useNow(30000, (at) => nextCooldownEnd(inventory, at))
      useInventoryFeed(service, inventory)
      useEffect(() => models.enter(), [models])
      // 目录打开页面时读一次；加了 key、登录、停用账号之后目录可能变了，再读一次。不轮询。
      const signature = inventory === null ? null : records(inventory.providers).map((provider) => provider.id + ':' + accountsOf(provider).filter((account) => account.enabled !== false).map((account) => account.accountId).join(',')).join(';')
      const read = useRef(undefined)
      useEffect(() => {
        const first = read.current === undefined
        const changed = !first && read.current !== null && signature !== null && read.current !== signature
        if (first || signature !== null) read.current = signature
        if (first || changed) models.load()
      }, [models, signature])
      useEffect(() => {
        if (state.saved === savedAt.current) return undefined
        savedAt.current = state.saved
        setSavedShown(true)
        const timer = setTimeout(() => setSavedShown(false), SAVED_MS)
        return () => clearTimeout(timer)
      }, [state.saved])

      const provider = selected === null || inventory === null ? null : records(inventory.providers).find((entry) => entry.id === selected) || null
      const inside = tab === 'providers' && provider !== null
      useEffect(() => {
        if (inside) { if (backButton.current) backButton.current.focus({ preventScroll: true }); return }
        // 从一家回到列表：焦点回到它那一行。
        if (cameFrom.current === null || !scroller.current) return
        const row = scroller.current.querySelector('.fsub-provider-row[data-provider="' + cameFrom.current + '"]')
        cameFrom.current = null
        if (row) row.focus({ preventScroll: true })
      }, [inside])
      const top = () => { if (scroller.current) scroller.current.scrollTop = 0 }
      const openProvider = (id) => { cameFrom.current = null; accounts.setNotice(null); setSelected(id); top() }
      const back = () => { cameFrom.current = selected; accounts.setNotice(null); setSelected(null); top() }
      useEscape(inside, back)
      const choose = (id) => { setTab(id); setSelected(null); top() }
      const onTabKey = (event) => {
        const at = MODEL_TABS.indexOf(tab)
        const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: MODEL_TABS.length - 1 }[event.key]
        if (next === undefined) return
        event.preventDefault()
        const id = MODEL_TABS[(next + MODEL_TABS.length) % MODEL_TABS.length]
        choose(id)
        tabs.current.querySelector('[data-tab=' + id + ']').focus()
      }

      const merged = state.data === null ? [] : mergeModels(state.data)
      const loadError = text(snapshot.error)
      const catalogError = text(state.error)
      const needInventory = (draw) => (inventory !== null ? draw() : loadError !== null
        ? h('div', { className: 'fsub-load' }, h('button', { type: 'button', className: 'sbh-btn', disabled: snapshot.status === 'loading', onClick: () => service.load() }, t('retry')))
        : h('div', { className: 'p-empty' }, t('loading')))
      const closeSheet = () => setSheet(null)
      const content = {
        models: () => h(React.Fragment, null,
          catalogError === null ? null : h(LoadFailed, { t, message: catalogError, onRetry: () => models.load() }),
          state.data !== null ? h(ModelsTab, { t, merged, state, models, onEdit: (model) => setSheet({ kind: 'edit', model }), onAdd: () => setSheet({ kind: 'add' }) })
            : catalogError === null ? h('div', { className: 'p-empty' }, t('loading')) : null),
        providers: () => needInventory(() => (provider === null
          ? h(ProviderList, { t, inventory, state, onOpen: openProvider, onConnect: () => setSheet({ kind: 'connect' }) })
          : h('div', { className: 'fsub-provider-page', 'data-provider': provider.id },
            h('header', { className: 'sbh-head fsub-provider-head' },
              h('button', { type: 'button', className: 'sbh-btn ghost', ref: backButton, onClick: back }, '‹ ' + t('tab.providers')),
              h(ProviderMark, { provider }), h('h2', null, titleOf(provider)),
              h('span', { className: 'sbh-updated' }),
              jump.ready && (provider.mascot || provider.attributedTo) ? h('button', { type: 'button', className: 'sbh-btn ghost', 'data-jump': 'subscription', onClick: () => navigation.go(PANEL_ID, { series: provider.mascot || provider.attributedTo }) }, t('jump.subscription')) : null,
              h('button', { type: 'button', className: 'sbh-btn', disabled: work.refreshing, 'aria-busy': work.refreshing ? 'true' : undefined, onClick: () => { activity.refresh(service, [{ body: { provider: provider.id }, label: titleOf(provider) }]); models.load() } }, work.refreshing ? t('refreshing') : t('refresh'))),
            h('div', { className: 'p-detail-content' },
              h(ProviderSection, {
                t, provider, attributed: false, now, service, activity, switchLog, gateOff: gateClosed(inventory), notice: accounts.notice,
                onAdd: accounts.beginAdd, onRelogin: accounts.beginRelogin, onKey: accounts.beginKey, onModels: null,
              }),
              h(ProviderModels, { t, provider, merged, state, models }))))),
        global: () => needInventory(() => h(GlobalTab, { t, inventory, service, activity, switchLog })),
        usage: () => h(UsageTab, { t, usage }),
      }
      const { value: open, closing } = lingering
      return h('div', { className: 'fsub-root fsub-panel fsub-models' },
        h('div', { className: 'fsub-scroll', ref: scroller, inert: accounts.dialog !== null || sheet !== null ? 'inert' : undefined },
          h('div', { className: 'p-page fsub-main' },
            h('header', { className: 'p-page-head' }, h('h1', null, t('models.title')), h('span', { className: 'fsub-saved', role: 'status' }, savedShown ? t('key.saved') : '')),
            h('div', { className: 'p-detail-nav', role: 'tablist', 'aria-label': t('models.title'), ref: tabs, onKeyDown: onTabKey }, MODEL_TABS.map((id) => h('button', {
              key: id, type: 'button', className: 'p-detail-tab', role: 'tab', id: 'fsub-tab-' + id, 'data-tab': id, 'aria-selected': tab === id, 'aria-controls': 'fsub-tab-panel', tabIndex: tab === id ? 0 : -1, onClick: () => choose(id),
            }, t('tab.' + id)))),
            h(Alerts, { t, loadError, alerts: work.alerts, accounts: work.accounts, inventory }),
            h('div', { className: 'fsub-tab', key: tab + ':' + (inside ? provider.id : ''), id: 'fsub-tab-panel', role: 'tabpanel', 'aria-labelledby': 'fsub-tab-' + tab }, content[tab]()))),
        accounts.element,
        open === null ? null
          : open.kind === 'edit' ? h(ModelEditor, { t, model: open.model, models, closing, onClose: closeSheet })
            : open.kind === 'add' ? h(ModelAdder, { t, data: state.data, models, initial: 'opencode', closing, onClose: closeSheet })
              : h(ConnectPicker, { t, inventory, closing, onClose: closeSheet, onPick: (next, method) => { setSheet(null); choose('providers'); setSelected(next.id); accounts.beginAdd(next, method) } }))
    }

    /** 侧栏入口的图标：两排模型行。 */
    function ModelsIcon({ size }) {
      const side = isNum(size) ? size : 16
      return h('svg', { width: side, height: side, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M4 7h9 M17 7h3 M4 17h3 M11 17h9' }), h('circle', { cx: 15, cy: 7, r: 2 }), h('circle', { cx: 9, cy: 17, r: 2 }))
    }

    // ════════════════════════════════════════════════════════════════════
    // 3 浮动小人（shell.overlay）
    // ════════════════════════════════════════════════════════════════════

    // ── 位置 ──

    const readViewport = () => ({ width: window.innerWidth, height: window.innerHeight })

    /** 小人左上角能待的范围：四边各留 8px。 */
    const clampPet = (viewport, x, y) => ({
      x: Math.max(PET_EDGE, Math.min(Math.max(PET_EDGE, viewport.width - PET - PET_EDGE), x)),
      y: Math.max(PET_EDGE, Math.min(Math.max(PET_EDGE, viewport.height - PET - PET_EDGE), y)),
    })

    /** 小人画在哪：拖过就用存下的位置（夹回窗口内），没拖过就从右下角按打开的先后往上排。 */
    function petPosition(state, viewport, id) {
      const saved = state.pos[id]
      if (saved) return clampPet(viewport, saved.x, saved.y)
      const index = state.enabled.indexOf(id)
      return clampPet(viewport, viewport.width - PET - PET_MARGIN, viewport.height - PET - PET_MARGIN - index * (PET + PET_GAP))
    }

    /** 松手时离哪条边不超过 32px，就贴到那条边上。 */
    function snapPet(viewport, x, y) {
      const far = clampPet(viewport, Infinity, Infinity)
      return {
        x: x - PET_EDGE <= PET_SNAP ? PET_EDGE : far.x - x <= PET_SNAP ? far.x : x,
        y: y - PET_EDGE <= PET_SNAP ? PET_EDGE : far.y - y <= PET_SNAP ? far.y : y,
      }
    }

    /**
     * 气泡相对小人怎么摆。横向放在更宽敞的那一侧；纵向看小人在窗口的上半还是下半：
     * 上半——气泡顶边与小人顶边对齐，往下长；下半——气泡底边与小人底边对齐，往上长。
     * left 是相对小人左上角的偏移；room 是这个方向上最多能长到多高。
     */
    function bubblePlacement(viewport, pos) {
      const width = Math.min(BUBBLE_WIDTH, viewport.width - 24)
      const side = viewport.width - (pos.x + PET) > pos.x ? 'right' : 'left'
      const left = Math.max(12, Math.min(viewport.width - width - 12, side === 'right' ? pos.x + PET + 4 : pos.x - width - 12))
      const anchor = pos.y + PET / 2 < viewport.height / 2 ? 'top' : 'bottom'
      const room = anchor === 'top' ? viewport.height - pos.y - 16 : pos.y + PET - 16
      return { width, left: left - pos.x, side, anchor, room: Math.max(BUBBLE_ROWS_HEIGHT, room) }
    }

    // ── 气泡 ──

    /**
     * 气泡上半的一家：余额（照原型带 $ / ¥，为零的变淡）、各窗口；读取失败时宿主给的原因原样写出来。
     * 什么读数都没有时写和主页一样的那个词：还没有账号只写「未接入」（不带原因），其余是已停用 / 查不到 / 待刷新。
     */
    function BubbleSection({ t, provider, titled, series, now }) {
      const summary = aggregateOf(provider)
      const blank = summary.windows.length === 0 && summary.balances.length === 0
      const headline = headlineOf(t, provider)
      const reason = headline.kind === 'none' || headline.kind === 'disabled' ? null : blank ? headline.reason : reasonOf(provider)
      return h(React.Fragment, null,
        titled ? h('div', { className: 'sbh-group-title' }, h('b', null, titleOf(provider))) : null,
        titled ? h(SharedNote, { t, series, extra: provider }) : null,
        summary.balances.length > 0 ? h('div', { className: 'p-bubble-money-row' }, summary.balances.map((entry) => h('div', { className: 'sbh-money' + (entry.amount > 0 ? '' : ' muted'), key: entry.unit },
          h('span', { className: 'cur' }, entry.unit), h('span', { className: 'amt' }, moneyWithSign(entry.amount, entry.unit))))) : null,
        summary.windows.map((window, index) => h(Group, { key: index, t, label: detailLabel(t, window), value: window.remainingPercent, reset: window.resetsAt, now })),
        blank && reason === null ? h('div', { className: 'sbh-bubble-note' }, headline.value) : null,
        reason === null ? null : h('div', { className: 'fsub-reason' }, reason))
    }

    /**
     * 账号收起时右侧的那几个字：前两条读得到的窗口；没有窗口读数就写余额；有窗口却一条都读不到、或者读取失败，写「查不到」；
     * 还什么都没读过的写套餐名，没有套餐名就写「待刷新」。
     */
    function accountMetrics(t, account) {
      const windows = windowsOf(account)
      const known = windows.filter((window) => remainingOf(window) !== null).slice(0, 2)
      // 每一段各自着色：0% 和偏低的那一段是红色或警示色，别的照旧是灰字。
      if (known.length > 0) {
        return known.flatMap((window, index) => [
          index > 0 ? ' · ' : null,
          h('span', { key: index, 'data-tone': toneOf(remainingOf(window)) }, bubbleLabel(t, window) + ' ' + percentText(remainingOf(window)) + '%'),
        ])
      }
      const balances = accountBalances(account)
      if (balances.length > 0) return balances.slice(0, 2).map((entry) => money(entry.amount) + ' ' + entry.unit).join(' · ')
      if (windows.length > 0 || text(account.quotaError) !== null) return t('unknown')
      return text(account.plan) || t('pending')
    }

    /**
     * 气泡下半的一个账号：一行标题（带状态徽章：要重新登录是红字，读数旧了只写多久之前），展开后是它自己的余额与各窗口。
     * 读不到的窗口只有名字和空条；0% 一律红。
     */
    function BubbleAccount({ t, provider, account, expanded, now }) {
      const windows = windowsOf(account)
      const balances = accountBalances(account)
      const reason = text(account.quotaError)
      const cooldownEnd = timeMs(account.cooldownUntil)
      const cooling = cooldownEnd !== null && cooldownEnd > now
      return h('article', { className: 'p-bubble-account', 'data-account': account.accountId },
        h('button', { type: 'button', className: 'p-bubble-account-title', 'aria-expanded': expanded },
          h('strong', null, nameOf(t, account)),
          isCurrent(provider, account) ? h('span', { className: 'sbh-badge active' }, t('badge.current')) : null,
          account.needsLogin === true ? h('span', { className: 'sbh-badge danger' }, t(loginBadge(account))) : null,
          account.enabled === false ? h('span', { className: 'sbh-badge off' }, t('badge.disabled')) : null,
          cooling ? h('span', { className: 'sbh-badge warn' }, t('badge.cooling', { time: clock(cooldownEnd, false) })) : null,
          account.quotaSource === 'stale' ? h('span', { className: 'sbh-badge warn' }, isNum(account.ageMs) ? ago(t, account.ageMs) : t('badge.staleUnknown')) : null,
          h('span', { className: 'p-bubble-account-metrics' }, accountMetrics(t, account))),
        h('div', { className: 'p-bubble-account-detail', 'aria-hidden': !expanded }, h('div', null,
          reason === null ? null : h('div', { className: 'fsub-reason' }, reason),
          balances.length > 0 ? h('div', { className: 'p-bubble-money-row' }, balances.map((entry) => h('div', { className: 'p-bubble-balance', key: entry.unit },
            h('span', null, entry.unit), h('strong', null, money(entry.amount))))) : null,
          windows.map((window, index) => {
            const value = remainingOf(window)
            const tone = toneOf(value)
            const reset = resetText(t, window.resetsAt, now)
            return h('div', { className: 'p-bubble-window', key: index },
              h('div', null,
                h('span', null, bubbleLabel(t, window)),
                value === null ? null : h('span', { 'data-tone': tone }, t('remaining', { percent: percentText(value) }))),
              h('div', { className: 'p-bubble-track' }, value === null ? null : h('i', { 'data-tone': tone, style: { width: Math.max(1, Math.min(100, value)) + '%' } })),
              reset === null ? null : h('span', { className: 'p-bubble-reset' }, reset))
          }),
          windows.length === 0 && balances.length === 0 && reason === null ? h('div', { className: 'sbh-bubble-note' }, t('pending')) : null)))
    }

    /**
     * 点小人后出现的额度气泡。上半是这个系列的汇总，下半每个账号一行；点气泡的任何地方，气泡就地拉大、
     * 露出每个账号自己的额度，再点收回去。气泡的高度跟着内容走（展开靠每个账号那一格从 0fr 过渡到 1fr），
     * 所以它朝哪边长只取决于摆法里对齐的是顶边还是底边。
     */
    function Bubble({ t, series, snapshot, placement, closing, onEnter, onLeave, onActivity }) {
      const inventory = snapshot.data
      const [expanded, setExpanded] = useState(false)
      const [animating, setAnimating] = useState(false)
      const accountList = useRef(null)
      const now = useNow(30000, (at) => nextCooldownEnd(inventory, at))
      // 展开 / 收起的那一小段时间里账号区不出滚动条。
      useEffect(() => {
        if (!animating) return undefined
        const timer = setTimeout(() => setAnimating(false), BUBBLE_GROW_MS)
        return () => clearTimeout(timer)
      }, [animating, expanded])

      const rows = series.sections.flatMap((provider) => accountsOf(provider).map((account) => ({ provider, account })))
      const expandable = rows.length > 0
      const loadError = text(snapshot.error)
      const toggle = () => {
        if (!expandable) return
        setAnimating(true)
        setExpanded((value) => !value)
      }
      const onClick = (event) => {
        // 按在账号区的滚动条上是在滚动，不是在点气泡。
        const box = accountList.current
        if (box && event.target === box && box.clientWidth > 0 && event.nativeEvent.offsetX >= box.clientWidth) return
        onActivity()
        toggle()
      }
      const summaryProps = expandable
        ? {
          className: 'sbh-bubble-body p-bubble-summary p-bubble-toggle', role: 'button', tabIndex: 0, 'aria-expanded': expanded,
          'aria-label': expanded ? t('bubble.collapse') : t('bubble.expand'),
          onKeyDown: (event) => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); toggle() } },
        }
        : { className: 'sbh-bubble-body p-bubble-summary' }

      return h('section', {
        className: 'sbh-bubble p-bubble' + (expanded ? ' is-expanded' : '') + (animating ? ' is-animating' : ''),
        'data-side': placement.side, 'data-anchor': placement.anchor, 'data-closing': closing ? 'true' : undefined,
        style: {
          left: placement.left + 'px', [placement.anchor]: '0px', width: placement.width + 'px', maxHeight: placement.room + 'px',
          transformOrigin: placement.anchor + ' ' + (placement.side === 'right' ? 'left' : 'right'),
        },
        onClick, onPointerEnter: closing ? undefined : onEnter, onPointerLeave: closing ? undefined : onLeave,
        onFocusCapture: onActivity, onKeyDownCapture: onActivity,
      },
      h('div', summaryProps,
        loadError === null ? null : h('div', { className: 'sbh-err', role: 'alert' }, loadError),
        inventory === null
          ? (loadError === null ? h('div', { className: 'sbh-bubble-note' }, t('loading')) : null)
          : series.sections.length === 0
            ? h('div', { className: 'sbh-bubble-note' }, t('notConnected'))
            : series.quota.map((provider) => h(BubbleSection, { key: provider.id, t, provider, titled: provider !== series.provider, series, now }))),
      expandable ? h('div', {
        className: 'p-bubble-accounts', ref: accountList, role: 'group', 'aria-label': t('bubble.accounts'),
        style: { maxHeight: (expanded ? placement.room : BUBBLE_ROWS_HEIGHT) + 'px' },
      }, rows.map(({ provider, account }) => h(BubbleAccount, { key: provider.id + ':' + account.accountId, t, provider, account, expanded, now }))) : null)
    }

    // ── 小人 ──

    /**
     * 一个浮动小人。平时是静止的缩略图，每隔 5–11 秒播一轮待机动图；按住缩一下，拖动时换成闭眼图，
     * 松手贴边并把位置交给浮动层去存；没拖动就是一次点按：回弹一下，由浮动层打开它的气泡。
     */
    function FloatPet({ t, mascot, pos, viewport, open, series, snapshot, onTap, onEnter, onLeave, onBubbleEnter, onBubbleLeave, onActivity, onDragStart, onDrop }) {
      const id = mascot.id
      const [pressed, setPressed] = useState(false)
      /** 拖动中的位置。只在这里，不写存储；松手才存。 */
      const [live, setLive] = useState(null)
      const [bouncing, setBouncing] = useState(false)
      const [playing, setPlaying] = useState(false)
      /** 刚松手的那一小段：这时位置的变化（贴边）是滑过去的。别的时候（窗口缩放、开关后重排）位置直接到位，不追着窗口边晃。 */
      const [settling, setSettling] = useState(false)
      /** 待机动图或闭眼图加载失败过：此后只用缩略图。 */
      const [plain, setPlain] = useState(false)
      const drag = useRef({ active: false, moved: false, dx: 0, dy: 0, x: 0, y: 0, last: null })
      const bounceTimers = useRef([])
      const settleTimer = useRef(null)
      const frame = useRef(null)
      const button = useRef(null)
      const presence = usePresence(open)

      // 气泡收起时焦点还在它里面：交还给小人，不让焦点落空。
      useEffect(() => {
        if (open || !frame.current || !button.current) return
        const focused = document.activeElement
        if (focused && focused !== button.current && frame.current.contains(focused)) button.current.focus()
      }, [open])
      useEffect(() => {
        let timer = null
        const wait = () => {
          timer = setTimeout(() => {
            setPlaying(true)
            timer = setTimeout(() => { setPlaying(false); wait() }, IDLE_PLAY_MS)
          }, IDLE_WAIT_MS + Math.random() * IDLE_SPREAD_MS)
        }
        wait()
        return () => clearTimeout(timer)
      }, [])
      // 先把待机动图和闭眼图取回来，第一次换图时不闪一下空白。
      useEffect(() => {
        const timer = setTimeout(() => {
          for (const file of ['idle-char-' + id + '.webp', 'closed-char-' + id + '.png']) {
            const image = new window.Image()
            image.src = assetUrl(file)
          }
        }, 1200)
        return () => clearTimeout(timer)
      }, [id])

      const clearBounce = () => {
        for (const timer of bounceTimers.current) clearTimeout(timer)
        bounceTimers.current = []
      }
      const clearSettle = () => {
        if (settleTimer.current !== null) { clearTimeout(settleTimer.current); settleTimer.current = null }
      }
      useEffect(() => () => { clearBounce(); clearSettle() }, [])
      /** 点按回弹：先摘掉类名、隔一拍再加上，连着点的时候动画才会从头再放。 */
      const bounce = () => {
        clearBounce()
        setBouncing(false)
        bounceTimers.current = [setTimeout(() => setBouncing(true), 10), setTimeout(() => setBouncing(false), BOUNCE_MS)]
      }

      const onPointerDown = (event) => {
        if (event.button > 0) return
        event.preventDefault()
        drag.current = { active: true, moved: false, dx: event.clientX - pos.x, dy: event.clientY - pos.y, x: pos.x, y: pos.y, last: null }
        clearBounce()
        clearSettle()
        setBouncing(false)
        setSettling(false)
        setPressed(true)
        // 指针移出小人也继续收到移动；拿不到捕获也能拖，只是得留在小人上。
        try { event.currentTarget.setPointerCapture(event.pointerId) } catch (_) { /* 见上 */ }
      }
      const onPointerMove = (event) => {
        const state = drag.current
        if (!state.active) return
        // 主键已经松开却没收到 pointerup（捕获丢了、在小人外面松的手）：这次拖动到此为止，之后的移动只是路过。
        if (typeof event.buttons === 'number' && (event.buttons & 1) === 0) { onInterrupted(); return }
        const next = clampPet(viewport, event.clientX - state.dx, event.clientY - state.dy)
        if (!state.moved) {
          // 从按下的位置量起，超过 3px 才算拖动；手抖的那一两个像素不挪小人。
          if (Math.abs(next.x - state.x) <= PET_DRAG_START && Math.abs(next.y - state.y) <= PET_DRAG_START) return
          state.moved = true
          onDragStart()
        }
        state.last = next
        setLive(next)
      }
      const release = () => {
        const state = drag.current
        if (!state.active) return false
        state.active = false
        setPressed(false)
        if (!state.moved) return false
        setLive(null)
        // 贴边的那一小段路滑过去（非线性），滑完就摘掉标记。
        setSettling(true)
        clearSettle()
        settleTimer.current = setTimeout(() => { settleTimer.current = null; setSettling(false) }, SETTLE_MS)
        if (state.last !== null) onDrop(snapPet(viewport, state.last.x, state.last.y))
        return true
      }
      const onPointerUp = () => {
        const state = drag.current
        if (state.active && !state.moved) bounce()
        release()
      }
      // 被系统打断的拖动（pointercancel、丢了指针捕获、松手没收到 pointerup）：位置照存，但后面不会跟着一次 click，不用等着吞它。
      // 正常松手时 pointerup 先到，随后的 lostpointercapture 什么也不做。
      function onInterrupted() { if (release()) drag.current.moved = false }
      const onClick = (event) => {
        // 拖动之后紧跟着的那一次 click 不算点按。键盘按出来的 click（detail 为 0）不是跟着拖动来的，照常算——
        // 触屏拖动之后没有 click，这个记号会留到下一次，不能让它吞掉键盘的那一下。
        const dragged = drag.current.moved
        drag.current.moved = false
        if (dragged && event.detail !== 0) return
        onTap()
      }

      const shown = live || pos
      const dragging = live !== null
      const flipped = shown.x + PET / 2 < viewport.width / 2
      const thumb = 'thumb-char-' + id + '.png'
      const file = plain ? thumb : dragging ? 'closed-char-' + id + '.png' : playing ? 'idle-char-' + id + '.webp' : thumb
      return h('div', {
        className: 'sbh-float' + (settling ? ' fsub-settling' : ''), 'data-mascot': id, ref: frame,
        style: { left: shown.x + 'px', top: shown.y + 'px', zIndex: presence.mounted ? 62 : 60 },
      },
      h('button', {
        type: 'button', ref: button, className: 'sbh-pet-hit' + (bouncing ? ' bounce' : '') + (pressed || dragging ? ' is-grabbed' : ''),
        'aria-label': t('mascotQuota', { name: mascot.name }), 'aria-expanded': open,
        onClick, onAnimationEnd: () => setBouncing(false), onPointerEnter: onEnter, onPointerLeave: onLeave,
      },
      h('img', {
        className: 'sbh-pet', src: assetUrl(file), alt: mascot.name, draggable: false,
        style: { transform: 'scaleX(' + (flipped ? -1 : 1) + ')' },
        onError: () => { if (file !== thumb) setPlain(true) },
        onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onInterrupted, onLostPointerCapture: onInterrupted,
      })),
      // 气泡排在小人按钮之后：键盘从小人按 Tab 就进到它的气泡里。
      presence.mounted ? h(Bubble, {
        t, series, snapshot, placement: bubblePlacement(viewport, shown), closing: presence.closing,
        onEnter: onBubbleEnter, onLeave: onBubbleLeave, onActivity,
      }) : null)
    }

    // ── 浮动层 ──

    /**
     * 所有浮动小人。开着哪些、各在哪里只看存储（页头的开关也写同一份）；订阅页在前台时整层不画。
     * 同一时间只开一个气泡。它关掉的时机：点在浮动层之外、按 Esc、指针离开小人和气泡满五秒
     * （指针还在上面、或者正拖着它的小人时不倒数；每次打开都从头算，展开过也一样）。拖动小人不关气泡，气泡跟着走。
     */
    function MascotLayer({ t, useInventory, service }) {
      const hidden = useStore(foreground)
      const floatState = useFloatState()
      const snapshot = useInventory((value) => value)
      const inventory = snapshot.data
      const [viewport, setViewport] = useState(readViewport)
      const [openId, setOpenId] = useState(null)
      const root = useRef(null)
      const closeTimer = useRef(null)
      /** 指针此刻在哪个小人上、在不在气泡里、是不是正拖着开着气泡的那个小人。 */
      const hover = useRef({ pet: null, bubble: false, dragging: false })
      const followUps = useRef(0)
      const openRef = useRef(openId)
      openRef.current = openId

      const disarm = () => {
        if (closeTimer.current !== null) { clearTimeout(closeTimer.current); closeTimer.current = null }
      }
      /** 从现在起倒数五秒收起；指针还在这个小人或它的气泡上（或正拖着它）就先不倒数，等它离开再说。 */
      const arm = () => {
        disarm()
        if (openRef.current === null || hover.current.bubble || hover.current.dragging || hover.current.pet === openRef.current) return
        closeTimer.current = setTimeout(() => { closeTimer.current = null; setOpenId(null) }, BUBBLE_MS)
      }

      useEffect(() => {
        // 每开一个气泡都从头算：上一个气泡卸载时留下的「指针在气泡里」不带过来。
        hover.current.bubble = false
        if (openId === null) return undefined
        arm()
        return disarm
      }, [openId])
      // 订阅页到了前台、或者这个小人被关掉：气泡跟着收起；不在了的小人也不再算「指针在它上面」。
      useEffect(() => {
        if (hidden || (hover.current.pet !== null && !floatState.enabled.includes(hover.current.pet))) hover.current.pet = null
        if (openId !== null && (hidden || !floatState.enabled.includes(openId))) setOpenId(null)
      }, [hidden, floatState, openId])
      useEscape(openId !== null, () => setOpenId(null))
      useEffect(() => {
        if (openId === null) return undefined
        const outside = (event) => { if (!root.current || !root.current.contains(event.target)) setOpenId(null) }
        // 在捕获阶段听：页面上别的东西拦下了这次按下，气泡也照样收。
        document.addEventListener('pointerdown', outside, true)
        return () => document.removeEventListener('pointerdown', outside, true)
      }, [openId])

      // 打开气泡时读一次盘点（宿主的读数只在有人读盘点时才会去更新）；有读数还在路上就过三秒再取，最多跟进三次。
      useEffect(() => {
        if (openId === null) return
        followUps.current = 0
        service.load()
      }, [openId, service])
      useEffect(() => {
        if (openId === null || !inventory || followUps.current >= 3 || !awaitingReadings(inventory)) return undefined
        const timer = setTimeout(() => { followUps.current += 1; service.load() }, 3000)
        return () => clearTimeout(timer)
      }, [openId, inventory, service])

      // 窗口变小后，存下的位置夹回窗口内并写回去。
      useEffect(() => {
        const onResize = () => {
          const next = readViewport()
          setViewport(next)
          const clamped = (pos) => Object.fromEntries(Object.keys(pos).map((id) => [id, clampPet(next, pos[id].x, pos[id].y)]))
          const saved = readFloat().pos
          const fitted = clamped(saved)
          if (Object.keys(saved).some((id) => fitted[id].x !== saved[id].x || fitted[id].y !== saved[id].y)) updateFloat((state) => ({ ...state, pos: clamped(state.pos) }))
        }
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [])

      if (hidden) return null
      const all = seriesOf(inventory)
      return h('div', { className: 'fsub-root fsub-float-layer', ref: root }, floatState.enabled.map((id) => h(FloatPet, {
        key: id, t, viewport, snapshot,
        mascot: MASCOTS.find((mascot) => mascot.id === id),
        series: all.find((series) => series.id === id),
        pos: petPosition(floatState, viewport, id),
        open: openId === id,
        // 再点一下开着的那个：不关，五秒从头数。
        onTap: () => { if (openRef.current === id) arm(); else setOpenId(id) },
        onEnter: () => { hover.current.pet = id; if (openRef.current === id) disarm() },
        onLeave: () => { if (hover.current.pet === id) hover.current.pet = null; if (openRef.current === id) arm() },
        onBubbleEnter: () => { hover.current.bubble = true; disarm() },
        onBubbleLeave: () => { hover.current.bubble = false; arm() },
        onActivity: arm,
        // 拖着开着气泡的小人：气泡不收，跟着小人走（它就摆在小人的框里）；拖动期间不倒数，松手后照常从头算。
        onDragStart: () => { if (openRef.current === id) { hover.current.dragging = true; disarm() } },
        // 存位置时同样先读出存储里最新的再改：开关那边刚写的「开着哪些」不会被这里盖掉。
        onDrop: (point) => {
          updateFloat((state) => ({ ...state, pos: { ...state.pos, [id]: point } }))
          if (hover.current.dragging) { hover.current.dragging = false; arm() }
        },
      })))
    }

    // ════════════════════════════════════════════════════════════════════
    // 4 注册
    // ════════════════════════════════════════════════════════════════════

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, DICT), 'forge-subscription: locale')
      const t = ctx.locale.bind(NS)
      // 盘点只有一份：面板和浮动小人层读的是同一个 source，写操作都经过同一个 service。
      // 进行中的动作和它们的失败原文也只有一份，放在组件之外（离开页面不丢）。
      const inventory = createInventory(() => t('error.badInventory'))
      const service = createService(inventory)
      const activity = createActivity(t)
      const switchLog = createSwitchLog(() => t('error.badSwitches'))
      const models = createModels(t, activity)
      const usage = createUsage(() => t('error.badUsage'))
      const navigation = createNavigation(activity.alert)
      const face = { service, activity, switchLog, models, usage, navigation, hooks: { inventory: inventory.source } }

      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => face }, SubscriptionPanel))
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
        { name: 'sidebar.panellist', id: PANEL_ID, order: 30, locale: NS, label: () => t('title') },
        SidebarIcon,
      ))
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: MODELS_PANEL_ID, locale: NS, inject: () => face }, ModelsPanel))
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
        { name: 'sidebar.panellist', id: MODELS_PANEL_ID, order: 31, locale: NS, label: () => t('models.title') },
        ModelsIcon,
      ))
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: MASCOT_LAYER_ID, locale: NS, inject: () => face }, MascotLayer))
      // 宿主的布局服务（侧栏选哪一页）只用来在两页之间互跳：另外注入，没有它两页照常能用，只是不画跳转的按钮。
      if (typeof ctx.inject === 'function') ctx.inject(['layout'], (inner) => { inner.effect(() => navigation.attach(inner.layout), 'forge-subscription: navigation') })
    }

    return { name: '@forge/subscription', inject: ['slots', 'locale'], apply }
  },
  meta: () => ({
    stylesheets: {
      'client/index.css': {
        // 每条规则的选择器都带 .fsub-root；动画名都以 fsub- 开头；过渡与动画一律用 --p-ease，不用 linear。
        text: () => [
          // —— 令牌与外壳 ——
          '.fsub-root{--p-ink:var(--dsw-alias-label-primary);--p-secondary:var(--dsw-alias-label-secondary);--p-line:var(--dsw-alias-border-l2);--p-surface:var(--dsw-alias-bg-layer-1);--p-hover:var(--dsw-alias-interactive-bg-hover);--p-green:var(--dsw-alias-state-success-primary);--p-warn:#976400;--p-danger:#bc352f;--p-space-xs:4px;--p-space-s:8px;--p-space-m:12px;--p-space-l:16px;--p-space-xl:24px;--p-space-xxl:32px;--p-radius-s:8px;--p-radius:14px;--p-radius-xl:20px;--p-ease:cubic-bezier(.23,1,.32,1);--p-fast:160ms;--p-enter:240ms;--p-text-s:13px;--p-text:14px;--p-title:24px;--p-hero-title:22px;--p-value:26px;--p-page-width:980px;--p-art-width:260px;--p-hero-height:292px;color:var(--p-ink)}',
          'body[data-ds-dark-theme] .fsub-root{--p-warn:#f5b942;--p-danger:#ff8581}',
          '.fsub-root,.fsub-root *,.fsub-root *::before,.fsub-root *::after{box-sizing:border-box}',
          // 面板（连同弹窗）用页面的字号与行高；浮动层不设，和原型一样随宿主正文（气泡里各行的行高照原型）。
          '.fsub-root.fsub-panel{display:flex;flex-direction:column;flex:1 1 auto;min-width:0;min-height:0;height:100%;font-size:var(--p-text);line-height:1.5}',
          '.fsub-root .fsub-scroll{flex:1 1 auto;min-height:0;overflow:auto;container-type:inline-size;container-name:fsub}',
          '.fsub-root .p-page{width:100%;max-width:var(--p-page-width);margin:0 auto;padding:var(--p-space-xxl)}',
          '.fsub-root button{font:inherit;color:inherit;cursor:pointer}',
          '.fsub-root .p-page button:disabled{cursor:wait;opacity:.55}',
          '.fsub-root :focus-visible{outline:2px solid var(--p-secondary);outline-offset:3px}',
          // 宿主自动放过来的焦点（弹窗打开时、关掉后交还时）不画框，直到用键盘移动焦点。
          '.fsub-root [data-dsh-automatic-focus]:focus-visible{outline:none}',
          '.fsub-root .fsub-main{animation:fsub-enter var(--p-enter) var(--p-ease) both}',
          '.fsub-root .fsub-reason{font-size:var(--p-text-s);color:var(--p-secondary);overflow-wrap:anywhere}',
          '.fsub-root .fsub-alerts{display:flex;flex-direction:column;gap:var(--p-space-xs);margin-bottom:var(--p-space-l);animation:fsub-enter var(--p-enter) var(--p-ease) both}',
          '.fsub-root .p-detail-content .fsub-alerts{margin-bottom:0}',
          '.fsub-root .fsub-load{display:flex;align-items:center;gap:var(--p-space-m)}',
          '.fsub-root .fsub-rename{display:flex;align-items:center;gap:var(--p-space-s);flex:1 1 240px;animation:fsub-enter var(--p-fast) var(--p-ease) both}',
          '.fsub-root .fsub-rename[data-closing=true]{animation:fsub-leave var(--p-fast) var(--p-ease) forwards;pointer-events:none}',
          '.fsub-root .sbh-name.fsub-swap-in{animation:fsub-enter var(--p-fast) var(--p-ease) both}',
          '.fsub-root .fsub-flags{display:flex;flex-wrap:wrap;gap:var(--p-space-xs) var(--p-space-m)}',
          // —— 主页：页头 ——
          '.fsub-root .p-page-head{display:flex;align-items:center;justify-content:space-between;gap:var(--p-space-xl);margin-bottom:var(--p-space-xl)}',
          '.fsub-root .p-page-head h1{font-size:var(--p-title);font-weight:600;letter-spacing:-.5px;line-height:1.3;margin:0}',
          '.fsub-root .p-head-actions{display:flex;align-items:center;gap:var(--p-space-s)}',
          '.fsub-root .p-updated{font-size:var(--p-text-s);color:var(--p-secondary);margin-right:var(--p-space-s)}',
          '.fsub-root .p-icon-button{width:34px;height:34px;display:grid;place-items:center;padding:0;border:0;border-radius:var(--p-radius-s);background:transparent;transition:background var(--p-fast) var(--p-ease),transform var(--p-fast) var(--p-ease)}',
          '.fsub-root .p-icon-button:hover{background:var(--p-hover)}',
          '.fsub-root .p-icon-button:active{transform:scale(.94)}',
          '.fsub-root .p-icon-button.is-busy svg{animation:fsub-spin .6s var(--p-ease) infinite}',
          // —— 主页：小人行 ——
          '.fsub-root .p-picker{display:flex;justify-content:space-between;gap:var(--p-space-s);margin-bottom:var(--p-space-xl);padding:var(--p-space-xs) 0;overflow:auto}',
          '.fsub-root .p-choice{display:flex;flex-direction:column;align-items:center;gap:var(--p-space-s);width:108px;flex:0 0 108px;padding:var(--p-space-m) var(--p-space-s);background:transparent;border:1px solid transparent;border-radius:var(--p-radius);transition:background var(--p-fast) var(--p-ease),border-color var(--p-fast) var(--p-ease),transform var(--p-fast) var(--p-ease)}',
          '.fsub-root .p-choice img{width:62px;height:62px;object-fit:contain;transition:transform var(--p-enter) var(--p-ease)}',
          '.fsub-root .p-choice span{font-size:var(--p-text-s);color:var(--p-secondary)}',
          '.fsub-root .p-choice:hover{background:var(--p-hover)}',
          '.fsub-root .p-choice:hover img{transform:translateY(-3px)}',
          '.fsub-root .p-choice[aria-pressed=true]{border-color:var(--p-line);background:var(--p-surface)}',
          '.fsub-root .p-choice[aria-pressed=true] span{color:var(--p-ink);font-weight:600}',
          // —— 主页：大卡 ——
          '.fsub-root .p-feature{animation:fsub-enter var(--p-enter) var(--p-ease) both}',
          '.fsub-root .p-hero{display:flex;gap:var(--p-space-xxl);min-height:var(--p-hero-height);padding:var(--p-space-xl);border:1px solid var(--p-line);border-radius:var(--p-radius-xl);background:var(--p-surface);cursor:pointer;transition:border-color var(--p-fast) var(--p-ease),box-shadow var(--p-fast) var(--p-ease);overflow:hidden}',
          '.fsub-root .p-hero:hover{border-color:var(--p-secondary);box-shadow:0 5px 18px rgba(0,0,0,.045)}',
          '.fsub-root .p-art{width:var(--p-art-width);flex:none;position:relative;align-self:stretch;margin:calc(-1 * var(--p-space-xl)) 0}',
          '.fsub-root .p-art img{position:absolute;width:100%;height:100%;object-fit:contain;object-position:bottom;pointer-events:none}',
          '.fsub-root .p-hero-info{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:center;gap:var(--p-space-l)}',
          '.fsub-root .p-hero-heading{display:flex;align-items:center;justify-content:space-between;gap:var(--p-space-m)}',
          '.fsub-root .p-hero-heading h2{font-size:var(--p-hero-title);font-weight:600;margin:0;letter-spacing:-.3px}',
          '.fsub-root .p-count{font-size:var(--p-text-s);font-weight:400;color:var(--p-secondary);white-space:nowrap}',
          '.fsub-root .p-windows{display:grid;gap:var(--p-space-l)}',
          '.fsub-root .p-window{display:flex;flex-direction:column;gap:var(--p-space-xs);min-width:0}',
          '.fsub-root .p-window-head{display:flex;align-items:baseline;justify-content:space-between;gap:var(--p-space-s);font-size:var(--p-text-s)}',
          '.fsub-root .p-window-head>span:first-child{color:var(--p-secondary)}',
          '.fsub-root .p-window-head>span[data-tone]{white-space:nowrap}',
          '.fsub-root .p-track{height:5px;border-radius:var(--p-radius-s);background:var(--p-line);overflow:hidden;margin:var(--p-space-xs) 0}',
          '.fsub-root .p-track i{display:block;height:100%;border-radius:inherit;background:var(--p-green);transition:width 420ms var(--p-ease)}',
          '.fsub-root .p-track i[data-tone=warn]{background:var(--p-warn)}',
          '.fsub-root .p-track i[data-tone=danger]{background:var(--p-danger)}',
          '.fsub-root .p-page [data-tone=warn]{color:var(--p-warn)}',
          '.fsub-root .p-page [data-tone=danger]{color:var(--p-danger)}',
          '.fsub-root .p-page [data-tone=unknown]{color:var(--p-secondary)}',
          '.fsub-root .p-reset{font-size:var(--p-text-s);color:var(--p-secondary)}',
          '.fsub-root .p-money{display:flex;align-items:baseline;gap:var(--p-space-xl);flex-wrap:wrap}',
          '.fsub-root .p-money>div{display:flex;gap:var(--p-space-s);align-items:baseline}',
          '.fsub-root .p-currency{font-size:var(--p-text-s);color:var(--p-secondary)}',
          '.fsub-root .p-money strong{font-size:var(--p-value);font-weight:600;letter-spacing:-.5px;font-variant-numeric:tabular-nums}',
          // 账号卡上带「充值 · 赠金」的余额：每个币种一行，拆分写在右边（原型 .sbh-money .split）；放不下时拆分换到下一行。
          '.fsub-root .p-money.fsub-money-rows{flex-direction:column;align-items:stretch;gap:var(--p-space-s)}',
          '.fsub-root .p-money.fsub-money-rows>div{flex-wrap:wrap;column-gap:var(--p-space-s);row-gap:0}',
          '.fsub-root .fsub-split{margin-left:auto;font-size:var(--p-text-s);color:var(--p-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}',
          '.fsub-root .p-source-label{font-size:var(--p-text-s);font-weight:600;margin-top:var(--p-space-xs)}',
          '.fsub-root .fsub-shared{font-size:12px;line-height:18px;color:var(--p-secondary)}',
          '.fsub-root .p-bubble .fsub-shared{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
          '.fsub-root .p-empty{font-size:var(--p-text);color:var(--p-secondary);padding:var(--p-space-xl) 0}',
          // —— 主页：汇总卡 ——
          '.fsub-root .p-summary-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--p-space-m);margin-top:var(--p-space-xl)}',
          '.fsub-root .p-summary{display:flex;flex-direction:column;align-items:stretch;text-align:left;gap:var(--p-space-s);padding:var(--p-space-l);border:1px solid var(--p-line);border-radius:var(--p-radius);background:var(--p-surface);transition:border-color var(--p-fast) var(--p-ease),background var(--p-fast) var(--p-ease),transform var(--p-fast) var(--p-ease)}',
          '.fsub-root .p-summary:hover{background:var(--p-hover);border-color:var(--p-secondary);transform:translateY(-2px)}',
          '.fsub-root .p-summary:active{transform:translateY(0)}',
          '.fsub-root .p-summary-head{display:flex;align-items:center;justify-content:space-between;gap:var(--p-space-s)}',
          '.fsub-root .p-summary-name{display:flex;align-items:center;gap:var(--p-space-s);font-weight:600}',
          '.fsub-root .p-status{width:6px;height:6px;border-radius:50%;background:var(--p-green);transition:background var(--p-fast) var(--p-ease)}',
          '.fsub-root .p-status[data-state=blocked]{background:var(--p-danger)}',
          '.fsub-root .p-status[data-state=unknown]{background:var(--dsw-alias-label-tertiary)}',
          '.fsub-root .p-summary-value{font-size:var(--p-value);font-weight:600;letter-spacing:-.5px;line-height:1.35}',
          '.fsub-root .p-summary-sub{font-size:var(--p-text-s);color:var(--p-secondary);white-space:normal;overflow-wrap:anywhere}',
          // —— 主页：浮动小人开关的弹层 ——
          '.fsub-root .p-menu-anchor{position:relative}',
          '.fsub-root .p-popover{position:absolute;right:0;top:calc(100% + var(--p-space-s));width:256px;z-index:40;background:var(--p-surface);border:1px solid var(--p-line);border-radius:var(--p-radius);padding:var(--p-space-l);box-shadow:var(--dsw-shadow-lv3);animation:fsub-enter var(--p-fast) var(--p-ease)}',
          '.fsub-root .p-popover[data-closing=true]{animation:fsub-leave var(--p-fast) var(--p-ease) forwards;pointer-events:none}',
          '.fsub-root .p-popover h2{display:flex;align-items:baseline;justify-content:space-between;font-size:var(--p-text);margin:0 0 var(--p-space-m);font-weight:600}',
          '.fsub-root .p-float-controls{display:flex;flex-direction:column;gap:var(--p-space-s)}',
          '.fsub-root .p-float-row{display:flex;align-items:center;gap:var(--p-space-m);min-height:36px}',
          '.fsub-root .p-float-row img{width:30px;height:30px;object-fit:contain}',
          '.fsub-root .p-switch{margin-left:auto;width:34px;height:20px;position:relative;flex:none;border:0;padding:0;border-radius:20px;background:var(--p-line);transition:background var(--p-fast) var(--p-ease)}',
          '.fsub-root .p-switch i{position:absolute;left:3px;top:3px;width:14px;height:14px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.15);transition:transform var(--p-fast) var(--p-ease)}',
          '.fsub-root .p-switch[aria-checked=true]{background:var(--p-green)}',
          '.fsub-root .p-switch[aria-checked=true] i{transform:translateX(14px)}',
          // —— 详情页：骨架 ——
          '.fsub-root .sbh-page{width:100%;display:flex;flex-direction:column;gap:16px;animation:fsub-page-in .2s var(--p-ease)}',
          '.fsub-root .sbh-head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}',
          '.fsub-root .sbh-head h1{font-size:var(--p-hero-title);line-height:26px;margin:0;font-weight:600;letter-spacing:-.5px}',
          '.fsub-root .sbh-updated{margin-left:auto;color:var(--p-secondary);font-size:var(--p-text-s)}',
          '.fsub-root .sbh-btn,.fsub-root .sbh-mini{appearance:none;font-family:inherit;font-size:var(--p-text-s);font-weight:500;line-height:1.3;min-height:34px;height:auto;padding:8px 12px;border:0;border-radius:var(--p-radius-s);background:var(--p-hover);color:var(--p-ink);box-shadow:none;cursor:pointer;transition:background var(--p-fast) var(--p-ease),color var(--p-fast) var(--p-ease),opacity var(--p-fast) var(--p-ease)}',
          '.fsub-root .sbh-btn:hover:not(:disabled),.fsub-root .sbh-mini:hover:not(:disabled){background:var(--p-line)}',
          '.fsub-root .sbh-btn.ghost{background:transparent;color:var(--p-secondary)}',
          '.fsub-root .sbh-btn.ghost:hover:not(:disabled){background:var(--p-hover);color:var(--p-ink)}',
          '.fsub-root .sbh-btn.p-action-primary{background:var(--p-ink);color:var(--p-surface)}',
          // 主按钮悬停时仍是墨色底、透明度 .85（原型）：选择器要比上面通用的悬停规则更具体，否则底色被换成浅灰、字看不见。
          '.fsub-root .sbh-btn.p-action-primary:hover:not(:disabled){background:var(--p-ink);opacity:.85}',
          '.fsub-root .sbh-mini.danger{color:var(--p-danger)}',
          '.fsub-root .polish-detail button:disabled,.fsub-root .sbh-modal button:disabled{opacity:.45;cursor:default}',
          '.fsub-root .p-detail-content{display:flex;flex-direction:column;gap:12px}',
          '.fsub-root .p-quota-toolbar,.fsub-root .p-quota-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
          '.fsub-root .p-quota-toolbar{justify-content:space-between;margin-bottom:4px;min-height:34px}',
          // 工具条上一种登录方式一个按钮：按钮不收缩、不折行（放不下时整个按钮换到下一行，字不会被挤成两行）。
          '.fsub-root .p-quota-actions{justify-content:flex-end}',
          '.fsub-root .p-quota-actions>.sbh-btn{flex:none;white-space:nowrap}',
          '.fsub-root .sbh-section{display:flex;flex-direction:column;gap:8px}',
          '.fsub-root .p-total-section{padding:16px;border:.5px solid var(--p-line);border-radius:var(--p-radius);background:var(--dsw-alias-bg-layer-1)}',
          '.fsub-root h2.p-total-label{font-size:14px;font-weight:600;margin:0 0 10px}',
          // —— 详情页：账号卡与额度行 ——
          '.fsub-root .sbh-account{margin:0;border:.5px solid var(--p-line);border-radius:var(--p-radius);background:var(--dsw-alias-bg-layer-1);padding:var(--p-space-l);display:flex;flex-direction:column;gap:10px;transition:opacity var(--p-enter) var(--p-ease)}',
          '.fsub-root .sbh-account.muted{opacity:.55}',
          '.fsub-root .sbh-account-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}',
          '.fsub-root .sbh-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-success-primary);flex:none;transition:background var(--p-fast) var(--p-ease)}',
          '.fsub-root .sbh-dot.off{background:var(--dsw-alias-label-tertiary)}',
          '.fsub-root .sbh-dot.warn{background:var(--dsw-alias-state-warn-primary)}',
          '.fsub-root .sbh-dot.danger{background:var(--dsw-alias-state-error-primary)}',
          '.fsub-root .sbh-name{font-size:13.5px;font-weight:600}',
          '.fsub-root .sbh-email{margin-left:auto;color:var(--p-secondary);font-size:12px}',
          '.fsub-root .sbh-badge{font-size:11px;border:.5px solid var(--dsw-alias-border-l1);border-radius:999px;padding:1px 7px;color:var(--dsw-alias-label-secondary)}',
          '.fsub-root .sbh-badge.active{color:#16833d;border-color:#16833d}',
          'body[data-ds-dark-theme] .fsub-root .sbh-badge.active{color:#72d391;border-color:#72d391}',
          '.fsub-root .sbh-badge.warn{border-color:var(--p-warn);color:var(--p-warn)}',
          // 要重新登录（或 key 被拒）：红字。
          '.fsub-root .sbh-badge.danger{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}',
          '.fsub-root .sbh-badge.off{color:var(--dsw-alias-label-tertiary)}',
          '.fsub-root .sbh-group{display:grid;grid-template-columns:1fr auto;gap:4px 10px;align-items:center}',
          '.fsub-root .sbh-group .label{font-size:12px;color:var(--dsw-alias-label-secondary)}',
          '.fsub-root .sbh-group .pct{font-size:var(--p-text-s);color:var(--p-secondary);font-variant-numeric:tabular-nums}',
          '.fsub-root .sbh-group.warn .pct{color:var(--p-warn)}',
          '.fsub-root .sbh-group.danger .pct{color:var(--p-danger)}',
          '.fsub-root .sbh-bar{grid-column:1 / -1;height:5px;border-radius:3px;overflow:hidden;background:var(--p-line)}',
          '.fsub-root .sbh-bar i{display:block;height:100%;background:var(--dsw-alias-state-success-primary);transition:width 420ms var(--p-ease)}',
          '.fsub-root .sbh-bar.warn i{background:var(--dsw-alias-state-warn-primary)}',
          '.fsub-root .sbh-bar.danger i{background:var(--dsw-alias-state-error-primary)}',
          '.fsub-root .sbh-reset{grid-column:1 / -1;color:var(--p-secondary);font-size:var(--p-text-s)}',
          '.fsub-root .sbh-err{color:var(--dsw-alias-state-error-primary);font-size:12.5px;overflow-wrap:anywhere}',
          '.fsub-root .sbh-empty{color:var(--dsw-alias-label-tertiary);font-size:12.5px}',
          '.fsub-root .sbh-acc-actions{display:flex;flex-wrap:wrap;gap:8px;padding-top:2px;margin-top:12px}',
          '.fsub-root .sbh-login-notice{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-secondary);animation:fsub-enter var(--p-enter) var(--p-ease) both}',
          // 不算失败的宿主原话（移除时远端没有确认注销）：和报错同一处，普通字色。
          '.fsub-root .fsub-note{color:var(--p-secondary);font-size:12.5px;overflow-wrap:anywhere}',
          // 一家有两个以上的池里有账号时，每个池一个小标题（池名 + 徽章）。
          '.fsub-root .fsub-pool-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px}',
          '.fsub-root .fsub-pool-name{font-size:14px;font-weight:600;margin:0}',
          // 账号下面的「主动换号」：一行名字 + 开关（开关靠右，同浮动小人的开关行），下面一句它做什么；「最近切号」是和总额度同样的一张卡。
          '.fsub-root .fsub-rotation{gap:4px;padding:12px 16px;border:.5px solid var(--p-line);border-radius:var(--p-radius);background:var(--dsw-alias-bg-layer-1)}',
          '.fsub-root .fsub-rotation-row{display:flex;align-items:center;gap:var(--p-space-m);min-height:28px}',
          '.fsub-root .fsub-rotation-label{font-size:14px;font-weight:600}',
          '.fsub-root .fsub-rotation-unknown{margin-left:auto;font-size:var(--p-text-s)}',
          '.fsub-root .fsub-rotation-note{margin:0;font-size:var(--p-text-s);color:var(--p-secondary);overflow-wrap:anywhere}',
          // Kimi 页上 forge-kimi 的情形：总额度下面、账号卡上面，一句一行；请求会失败的红字，落到别的 key 上的警示色。
          '.fsub-root .fsub-route-notes{display:flex;flex-direction:column;gap:4px}',
          '.fsub-root .fsub-route-note{margin:0;font-size:12.5px;overflow-wrap:anywhere}',
          '.fsub-root .fsub-route-note[data-tone=danger]{color:var(--dsw-alias-state-error-primary)}',
          '.fsub-root .fsub-route-note[data-tone=warn]{color:var(--p-warn)}',
          '.fsub-root .fsub-switch-rows{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}',
          '.fsub-root .fsub-switch-row{display:grid;grid-template-columns:auto minmax(0,1fr) auto;grid-template-areas:"at move reason";gap:2px 12px;align-items:baseline;font-size:var(--p-text-s)}',
          '.fsub-root .fsub-switch-at{grid-area:at;color:var(--p-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}',
          '.fsub-root .fsub-switch-move{grid-area:move;min-width:0;overflow-wrap:anywhere}',
          '.fsub-root .fsub-switch-reason{grid-area:reason;color:var(--p-secondary);white-space:nowrap}',
          // 窄的时候一条记录分两行：时刻与原因一行，「从 → 到」整行（名字不必在词中间断开）。
          '@container fsub (max-width:520px){.fsub-root .fsub-switch-row{grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"at reason" "move move"}}',
          // —— 弹窗：登录与 API key ——
          '.fsub-root .sbh-modal{position:fixed;inset:0;z-index:80;background:rgba(0,0,0,.28);display:flex;align-items:center;justify-content:center;padding:24px;animation:fsub-fade var(--p-fast) var(--p-ease) both}',
          '.fsub-root .sbh-modal[data-closing=true]{animation:fsub-fade-out var(--p-fast) var(--p-ease) forwards;pointer-events:none}',
          '.fsub-root .sbh-modal-panel{width:min(560px,92vw);max-height:86vh;overflow:auto;border:1px solid var(--p-line);border-radius:var(--p-radius);background:var(--dsw-alias-bg-layer-1);box-shadow:none;outline:0;animation:fsub-enter var(--p-enter) var(--p-ease) both}',
          '.fsub-root .sbh-flow{display:flex;flex-direction:column;gap:10px;padding:16px 20px 20px}',
          '.fsub-root .sbh-flow-row{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--dsw-alias-label-secondary)}',
          // 链接、设备码这两行是竖排的（原型的行内样式）：写在 .sbh-flow-row 之后、选择器更具体，不会被它盖掉。
          '.fsub-root .sbh-flow-row.fsub-stack{flex-direction:column;align-items:stretch;gap:6px}',
          // 一行里输入框占满剩下的宽度、按钮保持一行字的宽度（原型给输入框 flex:1）：中文按钮不会被挤成两行。
          '.fsub-root .sbh-flow-row:not(.fsub-stack)>.sbh-input,.fsub-root .fsub-rename>.sbh-input{flex:1 1 0%}',
          '.fsub-root .sbh-flow-row>button,.fsub-root .fsub-rename>button{flex:none;white-space:nowrap}',
          '.fsub-root .sbh-flow>.sbh-flow-row,.fsub-root .sbh-flow>.sbh-err{animation:fsub-enter var(--p-enter) var(--p-ease) both}',
          '.fsub-root .sbh-flow-link{color:var(--dsw-alias-label-primary);font-size:12px;word-break:break-all}',
          '.fsub-root .sbh-flow-code{font-size:22px;letter-spacing:.18em;font-weight:650;color:var(--dsw-alias-label-primary);user-select:all}',
          '.fsub-root .sbh-flow-actions{display:flex;gap:8px;justify-content:flex-end;padding-top:4px}',
          '.fsub-root .sbh-spinner{width:14px;height:14px;border-radius:50%;border:2px solid var(--dsw-alias-border-l1);border-top-color:var(--dsw-alias-label-secondary);animation:fsub-spin .8s var(--p-ease) infinite;flex:none}',
          '.fsub-root .sbh-input{height:34px;width:100%;flex:1 1 auto;min-width:0;padding:0 9px;border-radius:var(--p-radius-s);border:.5px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;transition:border-color var(--p-fast) var(--p-ease)}',
          '.fsub-root .sbh-input:focus{border-color:var(--p-secondary)}',
          // 输入框获焦的那一圈贴着框边画（通用的 3px 外移会在框外再套一个框）。
          '.fsub-root .sbh-input:focus-visible{outline-offset:0}',
          // 总闸关着时那一句；跳到「模型与提供商」页的按钮。
          '.fsub-root .fsub-rotation-gate{margin:0;font-size:var(--p-text-s);color:var(--p-warn);overflow-wrap:anywhere}',
          '.fsub-root .fsub-jump-row{display:flex;justify-content:flex-end}',
          // —— 页面「模型与提供商」：标签栏、工具条、小件（照原型的 .p-detail-nav 与 .mp-*） ——
          '.fsub-root.fsub-models{--p-page-width:1200px;--fsub-size:#5c7cdd;--fsub-size-rail:#e9eefb;--fsub-effort:#9570d1;--fsub-effort-rail:#f0eafa}',
          'body[data-ds-dark-theme] .fsub-root.fsub-models{--fsub-size:#88a4ff;--fsub-size-rail:#29344f;--fsub-effort:#b99ae9;--fsub-effort-rail:#3c304e}',
          '.fsub-root.fsub-models .p-page{--p-page-width:1200px}',
          '.fsub-root.fsub-models .p-page-head{margin-bottom:var(--p-space-m)}',
          '.fsub-root .fsub-saved{min-height:20px;font-size:var(--p-text-s);color:var(--p-secondary)}',
          '.fsub-root .p-detail-nav{display:flex;gap:28px;border-bottom:1px solid var(--p-line);margin:4px 0 20px;overflow-x:auto;overflow-y:hidden}',
          '.fsub-root .p-detail-tab{flex:none;font-weight:500;padding:10px 0 13px;color:var(--p-secondary);background:transparent;border:0;border-bottom:2px solid transparent;white-space:nowrap;transition:color var(--p-fast) var(--p-ease)}',
          '.fsub-root .p-detail-tab:hover{color:var(--p-ink)}',
          '.fsub-root .p-detail-tab:focus-visible{outline-offset:-2px}',
          '.fsub-root .p-detail-tab[aria-selected=true]{border-bottom-color:var(--p-ink);color:var(--p-ink)}',
          '.fsub-root .fsub-tab{animation:fsub-page-in .2s var(--p-ease)}',
          '.fsub-root .fsub-toolbar{display:flex;align-items:center;gap:var(--p-space-m);flex-wrap:wrap;margin-bottom:var(--p-space-l)}',
          '.fsub-root .fsub-toolbar>.p-action-primary,.fsub-root .fsub-toolbar>.fsub-since{margin-left:auto}',
          '.fsub-root .sbh-input.fsub-search{flex:0 1 280px;font-size:var(--p-text-s)}',
          '.fsub-root .fsub-select{height:34px;min-width:0;max-width:100%;padding:0 8px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--p-radius-s);background:var(--p-surface);color:var(--p-ink);font:inherit;font-size:var(--p-text-s)}',
          '.fsub-root .fsub-select:disabled{opacity:.55;cursor:wait}',
          '.fsub-root .fsub-segments{display:flex;gap:3px}',
          '.fsub-root .fsub-segments button{font-size:var(--p-text-s);color:var(--p-secondary);background:transparent;border:0;border-radius:6px;padding:7px 10px;white-space:nowrap;transition:background var(--p-fast) var(--p-ease),color var(--p-fast) var(--p-ease)}',
          '.fsub-root .fsub-segments button:hover,.fsub-root .fsub-segments button[aria-pressed=true]{color:var(--p-ink);background:var(--p-hover)}',
          '.fsub-root .fsub-avatar{width:28px;height:28px;object-fit:contain;flex:none}',
          '.fsub-root .fsub-symbol{display:inline-grid;place-items:center;width:28px;height:28px;flex:none;border-radius:var(--p-radius-s);background:var(--p-hover);font-size:var(--p-text);font-weight:600;color:var(--p-secondary)}',
          '.fsub-root .fsub-none{display:flex;align-items:center;gap:var(--p-space-l)}',
          '.fsub-root .fsub-badges{display:flex;flex-wrap:wrap;gap:4px}',
          // —— 标签「模型」：一组一个系列，一行一个模型 ——
          '.fsub-root .fsub-model-group{margin-bottom:var(--p-space-xl)}',
          '.fsub-root .fsub-model-group>h2{display:flex;align-items:center;gap:10px;margin:0;padding:10px 0;border-bottom:1px solid var(--p-line);font-size:var(--p-text);font-weight:600}',
          '.fsub-root .fsub-model-row{display:grid;grid-template-columns:minmax(190px,1.4fr) repeat(3,minmax(120px,1fr)) 34px;gap:6px 28px;align-items:center;min-height:92px;padding:14px 0;border-bottom:1px solid var(--p-line)}',
          '.fsub-root .fsub-model-name{display:flex;flex-direction:column;align-items:flex-start;gap:5px;min-width:0;padding:4px 0;border:0;background:transparent;text-align:left}',
          '.fsub-root .fsub-model-name>strong{font-weight:600;max-width:100%;overflow-wrap:anywhere}',
          '.fsub-root button.fsub-model-name:hover>strong{text-decoration:underline;text-underline-offset:4px}',
          '.fsub-root .fsub-model-name>span{font-size:var(--p-text-s);color:var(--p-secondary);overflow-wrap:anywhere}',
          '.fsub-root .fsub-read-only{font-size:var(--p-text-s);color:var(--p-secondary)}',
          '.fsub-root .fsub-model-row>.fsub-read-only{font-size:12px}',
          '.fsub-root .fsub-row-error{grid-column:1 / -1}',
          '.fsub-root .fsub-fact{display:flex;justify-content:space-between;gap:6px;font-size:var(--p-text-s);color:var(--p-secondary);white-space:nowrap}',
          '.fsub-root .fsub-fact strong{font-weight:500;color:var(--p-ink);font-variant-numeric:tabular-nums}',
          // 和滑块并排时，名字与数字跟滑块的那一行对齐。
          '.fsub-root .fsub-model-row[data-own=true]>.fsub-fact{min-height:54px;align-items:flex-start}',
          '.fsub-root .fsub-unread{margin-top:var(--p-space-xxl);font-size:var(--p-text-s);color:var(--p-secondary)}',
          '.fsub-root .fsub-unread h2{margin:0 0 var(--p-space-s);font-size:var(--p-text);font-weight:600;color:var(--p-ink)}',
          '.fsub-root .fsub-unread p{display:flex;gap:var(--p-space-m);margin:0 0 4px;overflow-wrap:anywhere}',
          '.fsub-root .fsub-unread strong{flex:none;font-weight:500}',
          // 滑块：细轨道，圆钮；轨道的两头各留圆钮的半径。上下文与输出上限蓝，思考强度紫。
          '.fsub-root .fsub-slider{min-width:0;--fsub-tint:var(--fsub-size);--fsub-rail:var(--fsub-size-rail)}',
          '.fsub-root .fsub-slider[data-kind=effort]{--fsub-tint:var(--fsub-effort);--fsub-rail:var(--fsub-effort-rail)}',
          '.fsub-root .fsub-slider-label{display:flex;justify-content:space-between;gap:6px;font-size:var(--p-text-s);color:var(--p-secondary);white-space:nowrap}',
          '.fsub-root .fsub-slider-label strong{font-weight:500;color:var(--p-ink);font-variant-numeric:tabular-nums}',
          '.fsub-root .fsub-slider-track{position:relative;height:34px}',
          '.fsub-root .fsub-slider-rail{position:absolute;left:0;right:0;top:11px;height:12px;border-radius:999px;background:var(--fsub-rail);overflow:hidden}',
          '.fsub-root .fsub-slider-rail i{display:block;height:100%;border-radius:inherit;background:var(--fsub-tint);transition:width var(--p-fast) var(--p-ease)}',
          '.fsub-root .fsub-slider-ticks{position:absolute;left:11px;right:11px;top:17px;height:0;pointer-events:none}',
          '.fsub-root .fsub-slider-ticks i{position:absolute;width:3px;height:3px;border-radius:50%;transform:translate(-50%,-50%);background:var(--fsub-tint);opacity:.5}',
          '.fsub-root .fsub-slider-ticks i[data-on=true]{background:#fff;opacity:.85}',
          '.fsub-root .fsub-slider-thumb{position:absolute;top:17px;width:22px;height:22px;border:2px solid var(--fsub-tint);border-radius:50%;background:var(--p-surface);transform:translate(-50%,-50%);pointer-events:none;transition:left var(--p-fast) var(--p-ease)}',
          '.fsub-root .fsub-slider[data-dragging=true] .fsub-slider-rail i,.fsub-root .fsub-slider[data-dragging=true] .fsub-slider-thumb{transition:none}',
          '.fsub-root .fsub-slider-hit{position:absolute;inset:0;border-radius:var(--p-radius-s);cursor:pointer;touch-action:pan-y}',
          '.fsub-root .fsub-slider-hit[aria-busy=true]{cursor:wait}',
          '.fsub-root .fsub-slider-dots{position:absolute;left:11px;right:11px;top:17px;height:0;pointer-events:none}',
          '.fsub-root .fsub-slider-dots i{position:absolute;width:3px;height:3px;border-radius:50%;background:var(--fsub-tint);opacity:0;animation:fsub-rise 2.8s var(--p-ease) infinite}',
          // —— 标签「提供商」 ——
          '.fsub-root .fsub-provider-row{display:grid;grid-template-columns:36px minmax(140px,1fr) 100px 100px 16px;gap:var(--p-space-l);align-items:center;width:100%;padding:18px 8px;border:0;border-bottom:1px solid var(--p-line);background:transparent;text-align:left;transition:background var(--p-fast) var(--p-ease)}',
          '.fsub-root .fsub-provider-row:hover{background:var(--p-hover)}',
          '.fsub-root .fsub-provider-row:focus-visible{outline-offset:-2px}',
          '.fsub-root .fsub-provider-name{display:flex;flex-direction:column;gap:4px;min-width:0}',
          '.fsub-root .fsub-provider-name strong{font-size:15px;font-weight:600}',
          '.fsub-root .fsub-provider-name>span{font-size:var(--p-text-s);color:var(--p-secondary);overflow-wrap:anywhere}',
          '.fsub-root .fsub-provider-name>span[data-tone=danger]{color:var(--p-danger)}',
          '.fsub-root .sbh-head.fsub-provider-head{align-items:center;margin-bottom:var(--p-space-l)}',
          '.fsub-root .fsub-provider-head h2{margin:0;font-size:var(--p-hero-title);line-height:26px;font-weight:600}',
          '.fsub-root .fsub-provider-models{gap:0}',
          '.fsub-root .fsub-map-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,300px) 34px;gap:6px var(--p-space-l);align-items:center;min-height:58px;padding:10px 0;border-top:.5px solid var(--p-line)}',
          '.fsub-root .fsub-map-name{display:flex;flex-direction:column;gap:3px;min-width:0}',
          '.fsub-root .fsub-map-name strong{font-weight:500;overflow-wrap:anywhere}',
          '.fsub-root .fsub-map-name>span{font-size:var(--p-text-s);color:var(--p-secondary);overflow-wrap:anywhere}',
          '.fsub-root .fsub-map-target{display:flex;align-items:center;gap:var(--p-space-s);min-width:0;font-size:var(--p-text-s);color:var(--p-secondary)}',
          // 桥的行没有「参数归到」：开关仍在最右一列。
          '.fsub-root .fsub-map-row>.p-switch{grid-column:-2 / -1}',
          '.fsub-root .fsub-map-target>span{flex:none;white-space:nowrap}',
          '.fsub-root .fsub-map-target>.fsub-select{flex:1 1 0%}',
          // —— 标签「全局设置」：各家一行，画在同一张卡里 ——
          '.fsub-root .fsub-rotations{gap:0}',
          '.fsub-root .fsub-rotations>.fsub-rotation{padding:8px 0;border:0;border-top:.5px solid var(--p-line);border-radius:0;background:transparent}',
          '.fsub-root .fsub-rotations .fsub-rotation-label{font-weight:500}',
          // —— 标签「统计」 ——
          '.fsub-root .fsub-usage-row{display:grid;grid-template-columns:minmax(0,1fr) 100px 100px 72px;gap:var(--p-space-l);align-items:center;width:100%;position:relative;padding:14px 8px;border:0;background:transparent;text-align:right;font-size:var(--p-text);font-variant-numeric:tabular-nums}',
          '.fsub-root .fsub-usage-row>:first-child{text-align:left}',
          '.fsub-root .fsub-usage-row.fsub-usage-head{border-bottom:1px solid var(--p-line);font-size:var(--p-text-s);color:var(--p-secondary)}',
          '.fsub-root .fsub-usage-group{border-bottom:1px solid var(--p-line);padding-bottom:6px}',
          '.fsub-root button.fsub-usage-row{padding-bottom:18px;border-radius:var(--p-radius-s);transition:background var(--p-fast) var(--p-ease)}',
          '.fsub-root button.fsub-usage-row:hover{background:var(--p-hover)}',
          '.fsub-root button.fsub-usage-row:focus-visible{outline-offset:-2px}',
          '.fsub-root .fsub-usage-name{display:flex;align-items:center;gap:var(--p-space-m);min-width:0}',
          '.fsub-root .fsub-usage-name strong{font-weight:500}',
          '.fsub-root .fsub-usage-bar{position:absolute;left:8px;bottom:8px;height:3px;max-width:calc(100% - 16px);border-radius:3px;background:var(--p-secondary);transition:width 420ms var(--p-ease)}',
          '.fsub-root .fsub-usage-row.fsub-usage-model{padding:8px 8px 8px 48px;font-size:var(--p-text-s);color:var(--p-secondary)}',
          '.fsub-root .fsub-usage-model .fsub-usage-name{flex-direction:column;align-items:flex-start;gap:1px;overflow-wrap:anywhere}',
          '.fsub-root .fsub-usage-model .fsub-usage-name>span{color:var(--p-ink)}',
          '.fsub-root .fsub-usage-name small{font-size:12px;color:var(--p-secondary)}',
          '.fsub-root button.fsub-usage-row .fsub-usage-name>span:last-child{display:flex;flex-direction:column;gap:1px;min-width:0}',
          // —— 弹窗里的多行输入、两步删除、挑一家来连 ——
          '.fsub-root .sbh-input.fsub-area{height:auto;padding:8px 9px;line-height:1.6;resize:vertical}',
          '.fsub-root .sbh-flow-actions{flex-wrap:wrap}',
          '.fsub-root .sbh-flow-actions>.fsub-remove{margin-right:auto;color:var(--p-danger)}',
          '.fsub-root .fsub-connect-row{min-height:40px}',
          '.fsub-root .fsub-connect-row strong{flex:1 1 auto;font-size:var(--p-text);font-weight:500;color:var(--p-ink)}',
          '.fsub-root .fsub-connect-methods{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px}',
          '.fsub-root .fsub-connect-methods .sbh-btn{white-space:nowrap}',
          // —— 浮动小人 ——（这一层的根元素同样带 .fsub-root：令牌、box-sizing、按钮与焦点的规则随之生效；它自己不占地方，不挡下面的界面）
          '.fsub-root.fsub-float-layer{height:0}',
          '.fsub-root .sbh-float{position:fixed;z-index:60;width:104px;height:104px;pointer-events:none;animation:fsub-fade var(--p-enter) var(--p-ease) both}',
          '.fsub-root .sbh-float.fsub-settling{transition:left .28s cubic-bezier(.22,.8,.25,1),top .28s cubic-bezier(.22,.8,.25,1)}',
          '.fsub-root .sbh-pet-hit,.fsub-root .sbh-bubble{pointer-events:auto}',
          '.fsub-root .sbh-pet-hit{display:block;width:104px;height:104px;border:0;border-radius:var(--p-radius);background:transparent;padding:0;appearance:none;transform:scale(1);transform-origin:50% 85%;transition:transform .28s cubic-bezier(.22,.8,.25,1)}',
          '.fsub-root .sbh-pet-hit.is-grabbed{transform:scale(.92)}',
          '.fsub-root .sbh-pet-hit.bounce:not(.is-grabbed){animation:fsub-pet-tap .46s cubic-bezier(.22,.8,.25,1)}',
          '.fsub-root .sbh-pet{display:block;width:104px;height:104px;object-fit:contain;cursor:grab;user-select:none;filter:drop-shadow(0 6px 14px rgba(0,0,0,.28));touch-action:none;transform-origin:50% 92%;transition:transform .12s var(--p-ease);will-change:transform}',
          '.fsub-root .sbh-pet:active{cursor:grabbing}',
          // —— 气泡 ——
          '.fsub-root .sbh-bubble{position:absolute;z-index:10;display:flex;flex-direction:column;padding:12px 14px;border:.5px solid var(--dsw-alias-border-l1);border-radius:16px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);overflow:clip;cursor:default;animation:fsub-bubble-in var(--p-enter) var(--p-ease) both}',
          '.fsub-root .sbh-bubble[data-closing=true]{animation:fsub-bubble-out var(--p-fast) var(--p-ease) forwards;pointer-events:none}',
          '.fsub-root .sbh-bubble-body{display:flex;flex-direction:column;gap:6px;max-height:46vh;overflow-y:auto;padding-right:2px}',
          '.fsub-root .p-bubble-summary{flex:none;outline-offset:2px}',
          '.fsub-root .p-bubble-toggle{cursor:pointer}',
          '.fsub-root .p-bubble-summary:focus-visible{outline:2px solid #6485d9;border-radius:4px}',
          '.fsub-root .p-bubble button:focus-visible{outline:2px solid #6485d9;outline-offset:-2px;border-radius:6px}',
          '.fsub-root .sbh-bubble-note{font-size:11px;color:var(--dsw-alias-label-tertiary);line-height:16px}',
          '.fsub-root .sbh-group-title{display:flex;align-items:baseline;gap:8px;margin:6px 0 0}',
          '.fsub-root .sbh-group-title b{font-size:13px}',
          '.fsub-root .p-bubble-money-row{display:flex;gap:22px;align-items:baseline;flex-wrap:wrap}',
          '.fsub-root .sbh-money{display:flex;align-items:baseline;gap:8px}',
          '.fsub-root .sbh-money .cur{flex:none;font-size:10.5px;font-weight:600;letter-spacing:.03em;color:var(--dsw-alias-label-tertiary)}',
          '.fsub-root .sbh-money .amt{font-size:20px;font-weight:600;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
          '.fsub-root .sbh-money.muted{opacity:.5}',
          // 气泡里的额度行是原型的基础样式（详情页那一套字更大）
          '.fsub-root .p-bubble .sbh-group .pct{font-size:12px;color:var(--dsw-alias-label-tertiary)}',
          '.fsub-root .p-bubble .sbh-group.warn .pct{color:var(--dsw-alias-state-warn-primary)}',
          '.fsub-root .p-bubble .sbh-group.danger .pct{color:var(--dsw-alias-state-error-primary)}',
          '.fsub-root .p-bubble .sbh-reset{font-size:11.5px;color:var(--dsw-alias-label-tertiary)}',
          '.fsub-root .p-bubble .fsub-reason{font-size:12px}',
          // 账号区：收起时每个账号一行；展开时每个账号下面那一格从 0fr 过渡到 1fr，气泡跟着长高
          '.fsub-root .p-bubble-accounts{flex:0 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;padding:0 2px 7px;border-top:.5px solid var(--dsw-alias-border-l1);scrollbar-width:thin;scrollbar-gutter:stable;cursor:pointer;transition:max-height .42s cubic-bezier(.22,.8,.25,1)}',
          '.fsub-root .p-bubble.is-animating .p-bubble-accounts{overflow-y:hidden}',
          // 一行放不下时：先压短名字（右侧的读数是这一行的正题，尽量留全），名字至少留 64px；右侧那几个字再长就省略。哪种情形都不把这一行撑出气泡
          '.fsub-root .p-bubble-account-title{display:flex;align-items:center;width:100%;height:32px;gap:7px;margin:0;padding:0;border:0;background:transparent;font-size:12px;text-align:left;overflow:hidden}',
          '.fsub-root .p-bubble-account-title strong{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}',
          '.fsub-root .p-bubble-account-title .sbh-badge{flex:none;font-size:10px;white-space:nowrap}',
          '.fsub-root .p-bubble-account-metrics{flex:none;max-width:calc(100% - 64px);margin-left:auto;overflow:hidden;text-overflow:ellipsis;font-size:11px;color:var(--dsw-alias-label-tertiary);text-align:right;white-space:nowrap}',
          '.fsub-root .p-bubble-account-detail{display:grid;grid-template-rows:0fr;opacity:0;transition:grid-template-rows .42s cubic-bezier(.22,.8,.25,1),opacity .42s cubic-bezier(.22,.8,.25,1)}',
          '.fsub-root .p-bubble-account-detail>div{min-height:0;overflow:hidden}',
          '.fsub-root .is-expanded .p-bubble-account-detail{grid-template-rows:1fr;opacity:1}',
          '.fsub-root .p-bubble-balance{display:flex;align-items:baseline;gap:8px;font-size:13px;margin:6px 0 10px}',
          '.fsub-root .p-bubble-balance strong{font-size:20px}',
          '.fsub-root .p-bubble-window{margin:4px 0 10px;font-size:12px}',
          '.fsub-root .p-bubble-window>div:first-child{display:flex;justify-content:space-between;gap:8px}',
          // 「剩余 N%」的字色和上半汇总那几行（.sbh-group .pct）同一套：偏低是警示色，0% 一律红（读数旧了也是）
          '.fsub-root .p-bubble-window [data-tone=warn],.fsub-root .p-bubble-account-metrics [data-tone=warn]{color:var(--dsw-alias-state-warn-primary)}',
          '.fsub-root .p-bubble-window [data-tone=danger],.fsub-root .p-bubble-account-metrics [data-tone=danger]{color:var(--dsw-alias-state-error-primary)}',
          '.fsub-root .p-bubble-track{height:4px;margin:6px 0;border-radius:4px;background:var(--dsw-alias-border-l2);overflow:hidden}',
          '.fsub-root .p-bubble-track i{display:block;height:100%;background:#20b861;transition:width 420ms var(--p-ease)}',
          '.fsub-root .p-bubble-track i[data-tone=warn]{background:#e59c18}',
          '.fsub-root .p-bubble-track i[data-tone=danger]{background:#e45151}',
          '.fsub-root .p-bubble-reset{font-size:11px;color:var(--dsw-alias-label-secondary)}',
          // —— 动画 ——
          '@keyframes fsub-enter{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:translateY(0)}}',
          '@keyframes fsub-leave{from{opacity:1;transform:translateY(0)}to{opacity:0;transform:translateY(5px)}}',
          '@keyframes fsub-page-in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}',
          '@keyframes fsub-fade{from{opacity:0}to{opacity:1}}',
          '@keyframes fsub-fade-out{from{opacity:1}to{opacity:0}}',
          '@keyframes fsub-rise{0%,100%{opacity:0;transform:translateY(0)}45%{opacity:.7;transform:translateY(-9px)}}',
          '@keyframes fsub-spin{to{transform:rotate(360deg)}}',
          '@keyframes fsub-bubble-in{from{opacity:0;transform:scale(.96)}to{opacity:1;transform:none}}',
          '@keyframes fsub-bubble-out{from{opacity:1;transform:none}to{opacity:0;transform:scale(.96)}}',
          '@keyframes fsub-pet-tap{0%{transform:scale(.92)}38%{transform:translateY(-3px) scale(1.08,1.04)}68%{transform:scale(.98,1.02)}85%{transform:scale(1.015,.995)}100%{transform:scale(1)}}',
          // —— 窄宽度：按面板自己的宽度（侧栏占掉一块之后）而不是整个窗口的宽度 ——
          '@container fsub (max-width:800px){.fsub-root .p-page{--p-art-width:190px;padding:var(--p-space-xl)}.fsub-root .p-choice{width:84px;flex-basis:84px}.fsub-root .p-summary-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.fsub-root .p-hero{gap:var(--p-space-xl)}}',
          '@container fsub (max-width:520px){.fsub-root .p-page{--p-art-width:112px;--p-hero-title:20px;--p-value:22px;padding:var(--p-space-l)}.fsub-root .p-updated{display:none}.fsub-root .p-choice{width:72px;flex-basis:72px}.fsub-root .p-choice img{width:50px;height:50px}.fsub-root .p-hero{padding:var(--p-space-l);gap:var(--p-space-l)}.fsub-root .p-art{margin:calc(-1 * var(--p-space-l)) 0}.fsub-root .p-hero-heading{align-items:flex-start;flex-direction:column;gap:0}.fsub-root .p-money{gap:var(--p-space-s)}.fsub-root .p-summary-grid{gap:var(--p-space-s)}.fsub-root .p-summary{padding:var(--p-space-m)}.fsub-root .p-summary-head{flex-wrap:wrap}.fsub-root .p-summary-value{font-size:20px}}',
          '@container fsub (max-width:1000px){.fsub-root .fsub-model-row{grid-template-columns:minmax(140px,1.2fr) repeat(3,minmax(96px,1fr)) 34px;column-gap:18px}}',
          // 再窄就两列：名字与开关一行，滑块在下面。
          '@container fsub (max-width:760px){.fsub-root .fsub-model-row{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px 22px}.fsub-root .fsub-model-name{grid-column:1 / -1;grid-row:1;padding-right:48px}.fsub-root .fsub-model-row>.p-switch{grid-column:2;grid-row:1;justify-self:end}.fsub-root .fsub-model-row>.fsub-read-only{grid-column:1 / -1;order:1}.fsub-root .fsub-blank{display:none}.fsub-root .fsub-model-row{align-items:start}.fsub-root .fsub-model-row>.p-switch{margin-top:14px}.fsub-root .fsub-model-row[data-own=true]>.fsub-fact{min-height:0}.fsub-root .fsub-provider-row{grid-template-columns:30px minmax(0,1fr) auto 12px;gap:10px}.fsub-root .fsub-provider-row>.p-count:nth-child(3){display:none}.fsub-root .fsub-map-row{grid-template-columns:minmax(0,1fr) 34px}.fsub-root .fsub-map-row>.fsub-map-target{grid-column:1 / -1;grid-row:2}}',
          '@container fsub (max-width:520px){.fsub-root .p-detail-nav{gap:20px}.fsub-root .fsub-provider-head>.sbh-updated{flex:1 0 100%}.fsub-root .fsub-provider-head>[data-jump]{margin-left:auto}.fsub-root .sbh-input.fsub-search{flex:1 1 100%}.fsub-root .fsub-usage-row{grid-template-columns:minmax(0,1fr) 62px 62px 40px;gap:8px;font-size:var(--p-text-s)}.fsub-root .fsub-usage-row.fsub-usage-model{padding-left:8px}}',
          '@media(prefers-reduced-motion:reduce){.fsub-root *{animation:none!important;transition:none!important}}',
        ].join(''),
      },
    },
  }),
})
