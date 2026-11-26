// @forge/subscription 的浏览器半部：主面板「订阅与余额」，以及浮在整个界面上的小人和它的额度气泡。
//
// 这是一个经典脚本，整个文件只能有这一条顶层语句：宿主会把所有插件的 client 脚本用「;\n」拼在一起。
// id 必须等于包名。require 只能拿到宿主基线模块（react、client-store、ui-primitives），没有 window.DSH，没有构建步骤。
// 数据只有一个来源：本插件宿主路由 /api/subscription/* 的盘点（docs/panel-contract.md）。
// 样子照用户给的原型（docs/reference/prototype-spec.md）：p-* 是主页的类名，sbh-* 是详情页的类名，连同它们的样式一起搬来，
// 全部挂在 .fsub-root 下面；本文件自己起的类名一律以 fsub- 开头。
//
// 分段（往里加东西时按段放）：
//   1 共享：常量、文案、请求、盘点与适配、格式化、浮动小人的本地状态、Esc 栈、进出场
//   2 页面「订阅与余额」：主页（小人行、大卡、汇总卡）、详情页、登录与 API key 弹窗
//   3 浮动小人（shell.overlay）：小人本身（拖动、贴边、待机动画、点按回弹）与点开后的额度气泡
//   4 注册：apply() 里的 ctx.slots.register
//   meta：唯一的一张样式表
//
// 界面规则：读不到不等于 0——百分比是 null 时画空条、不写数字、不标红；宿主给的原因和报错原样显示；
// 只画盘点里列出的账号动作和登录方式；宿主给的链接只有 https、或 http://127.0.0.1 / localhost 才会被打开或做成链接；
// 贴进来的代码和 key 不进任何状态、不记日志，提交后立刻清空输入框。
window.__ModuleLoader__.load({
  id: '@forge/subscription',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState, useSyncExternalStore } = React
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')

    // ════════════════════════════════════════════════════════════════════
    // 1 共享
    // ════════════════════════════════════════════════════════════════════

    const NS = 'forgeSubscription'
    const PANEL_ID = 'forge-subscription'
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

    /** 七个小人，顺序和名字照原型；它代表哪家供应商由盘点里的 mascot / attributedTo 决定。 */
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
        pending: '待刷新',
        loading: '读取中…',
        retry: '重试',
        back: '‹ 返回',
        refresh: '刷新',
        refreshing: '刷新中',
        total: '总额度',
        sectionCount: '{name} · {count} 个账号',
        failure: '{provider} · {account}：{message}',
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
        'dwindow.5h': '5h 窗口',
        'dwindow.weekly': '周窗口',
        'dwindow.monthly': '月窗口',
        'dwindow.7d_oi': '7 天窗口（专用池）',
        'dwindow.rolling': '滚动窗口',
        'dwindow.other': '其他窗口',
        'badge.current': '当前',
        'badge.system': '系统登录',
        'badge.via': '经 {name}',
        'badge.needsLogin': '需重新登录',
        'badge.needsKey': '需更换 key',
        'badge.disabled': '已停用',
        'badge.cooling': '冷却至 {time}',
        'badge.stale': '旧读数 · {age}',
        'badge.staleUnknown': '旧读数',
        'badge.multiplier': '{value} 倍',
        'ago.now': '刚刚',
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
        'login.new': '新登录',
        'login.newWith': '新登录 · {label}',
        'login.add': '添加 {label}',
        'login.title': '登录 {name}',
        'login.titleRelogin': '重新登录 {name}',
        'login.titleWith': '{title} · {label}',
        'login.link': '登录链接',
        'login.open': '在新标签页打开',
        'login.deviceCode': '设备码',
        'login.codePlaceholder': '粘贴授权码或回调链接',
        'login.submit': '提交授权码',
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
        pending: 'Not read yet',
        loading: 'Loading…',
        retry: 'Retry',
        back: '‹ Back',
        refresh: 'Refresh',
        refreshing: 'Refreshing',
        total: 'Total quota',
        sectionCount: '{name} · accounts: {count}',
        failure: '{provider} · {account}: {message}',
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
        'dwindow.5h': '5h window',
        'dwindow.weekly': 'Weekly window',
        'dwindow.monthly': 'Monthly window',
        'dwindow.7d_oi': '7-day window (dedicated pool)',
        'dwindow.rolling': 'Rolling window',
        'dwindow.other': 'Other window',
        'badge.current': 'Current',
        'badge.system': 'System sign-in',
        'badge.via': 'via {name}',
        'badge.needsLogin': 'Sign-in required',
        'badge.needsKey': 'Key rejected',
        'badge.disabled': 'Disabled',
        'badge.cooling': 'Cooling down until {time}',
        'badge.stale': 'Stale · {age}',
        'badge.staleUnknown': 'Stale',
        'badge.multiplier': '{value}x',
        'ago.now': 'just now',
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
        'login.new': 'New sign-in',
        'login.newWith': 'New sign-in · {label}',
        'login.add': 'Add {label}',
        'login.title': 'Sign in to {name}',
        'login.titleRelogin': 'Sign in again: {name}',
        'login.titleWith': '{title} · {label}',
        'login.link': 'Sign-in link',
        'login.open': 'Open in a new tab',
        'login.deviceCode': 'Device code',
        'login.codePlaceholder': 'Paste the code or the callback link',
        'login.submit': 'Submit code',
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
     */
    function createInventory() {
      const store = createSnapshotStore({ status: 'idle', data: null, error: null })
      let seq = 0
      const valid = (data) => data !== null && typeof data === 'object' && Array.isArray(data.providers)
        && data.providers.every((provider) => provider !== null && typeof provider === 'object' && typeof provider.id === 'string')
      const put = (data) => {
        if (!valid(data)) return
        seq += 1
        store.set({ status: 'ready', data, error: null })
      }
      const load = () => {
        const mine = ++seq
        const before = store.getSnapshot()
        store.set({ status: 'loading', data: before.data, error: before.error })
        return api('inventory').then(
          (data) => {
            if (mine !== seq) return
            if (valid(data)) store.set({ status: 'ready', data, error: null })
            else store.set({ status: 'error', data: store.getSnapshot().data, error: 'GET inventory: unexpected response' })
          },
          (failure) => { if (mine === seq) store.set({ status: 'error', data: store.getSnapshot().data, error: messageOf(failure) }) },
        )
      }
      return { load, put, source: { getSnapshot: store.getSnapshot, subscribe: store.subscribe } }
    }

    /** 宿主的全部写操作。每一个都回带最新盘点：成功就直接换上；失败把宿主原文抛给调用的界面去显示。 */
    function createService(inventory) {
      const post = (path, body) => api(path, body === undefined ? {} : body).then((result) => {
        if (result && result.inventory) inventory.put(result.inventory)
        else inventory.load()
        return result
      })
      return {
        load: inventory.load,
        /** @param {{ provider?: string, accountId?: string }} body */
        refresh: (body) => post('refresh', body),
        /** @param {'pin'|'unpin'|'enable'|'disable'|'remove'|'rename'} action */
        account: (action, body) => post('accounts/' + action, body),
        clearCooldown: (body) => post('cooldown/clear', body),
        /** @param {{ provider: string, value: string, accountId?: string }} body value 只经过这一次请求，不落在任何地方。 */
        setKey: (body) => post('credentials/set', body),
        /** @param {'start'|'status'|'submit'|'cancel'} step */
        login: (step, body) => api('login/' + step, body).then((result) => {
          if (result && result.login && result.login.state === 'authorized' && result.login.inventory) inventory.put(result.login.inventory)
          return result
        }),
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
    const nameOf = (account) => text(account.label) || account.accountId
    /** 供应商显示的名字。 */
    const titleOf = (provider) => text(provider.name) || provider.id

    /** 一家的汇总，缺的字段补成空（宿主算好，这里不做求和或加权）。 */
    function aggregateOf(provider) {
      const raw = (provider && provider.aggregate) || {}
      return {
        windows: windowsOf(raw),
        balances: records(raw.balances).filter((entry) => isNum(entry.amount) && text(entry.unit) !== null),
        tightest: raw.tightest && isNum(raw.tightest.remainingPercent) ? raw.tightest : null,
        totalCount: isNum(raw.totalCount) ? raw.totalCount : accountsOf(provider).length,
      }
    }

    /** 账号自己的余额 { CNY: { total } } → [{ unit, amount }]。 */
    function accountBalances(account) {
      const raw = account && account.balances
      if (raw === null || typeof raw !== 'object') return []
      return Object.keys(raw).map((unit) => ({ unit, amount: raw[unit] && raw[unit].total })).filter((entry) => isNum(entry.amount))
    }

    /** 账号窗口的剩余百分比；读不到就是 null（不是 0）。 */
    function remainingOf(window) {
      if (isNum(window.remainingPercent)) return window.remainingPercent
      if (isNum(window.usedPercent)) return Math.max(0, Math.min(100, 100 - window.usedPercent))
      return null
    }

    /**
     * 盘点 → 七个系列。每个系列：小人、它代表的那家（可能没有，比如 GLM），以及归到它名下显示的其它家
     * （attributedTo 等于这个小人的，目前是 DeepSeek 名下的 OpenCode）。主页、详情页、浮动小人都只读这个结果。
     */
    function seriesOf(inventory) {
      const providers = list(inventory && inventory.providers)
      return MASCOTS.map((mascot) => {
        const provider = providers.find((entry) => entry.mascot === mascot.id) || null
        const extras = providers.filter((entry) => entry.attributedTo === mascot.id && entry !== provider)
        return { id: mascot.id, name: mascot.name, provider, extras, sections: provider === null ? extras : [provider, ...extras] }
      })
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

    /** 汇总卡的圆点：跟着这个小人代表的那一家的状态走——可用是绿，用尽是红，其余（查不到、没有账号）是灰。 */
    function seriesState(series) {
      const state = series.provider === null ? null : series.provider.state
      return state === 'available' || state === 'blocked' ? state : 'unknown'
    }

    /** 账号的状态点：停用或查不到是灰，要登录或在冷却是黄，用尽是红，其余是绿。 */
    function accountDot(account, cooling) {
      if (account.enabled === false) return ' off'
      if (account.needsLogin === true || cooling) return ' warn'
      if (account.state === 'blocked') return ' danger'
      return account.state === 'available' ? '' : ' off'
    }

    /** 登录失效的徽标写哪一句：能重新登录的写「需重新登录」；用 key 的账号是 key 被拒了，写「需更换 key」。 */
    const loginBadge = (account) => (!list(account.actions).includes('relogin') && list(account.actions).includes('set-key') ? 'badge.needsKey' : 'badge.needsLogin')

    /**
     * 有没有读数还在路上：读盘点时宿主会在后台重读已过期的读数，这样的账号过几秒再取一次才是新数。
     * 上次读取失败的不算（原因已经显示在它那一行），停用的也不算。
     */
    const awaitingReadings = (inventory) => list(inventory.providers).some((provider) => accountsOf(provider).some((account) => account.enabled !== false && account.quotaSource === 'stale' && text(account.quotaError) === null))

    /** 所有账号里最近的一次冷却结束时刻（毫秒）；没有就是 null。页面在那一刻重渲染，徽标和按钮不会停在旧状态。 */
    function nextCooldownEnd(inventory, now) {
      let next = null
      for (const provider of list(inventory && inventory.providers)) {
        for (const account of accountsOf(provider)) {
          const until = timeMs(account.cooldownUntil)
          if (until !== null && until > now && (next === null || until < next)) next = until
        }
      }
      return next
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
    const money = (amount) => amount.toFixed(2)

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
    function ago(t, ms) {
      const minutes = Math.floor(ms / 60000)
      if (minutes < 1) return t('ago.now')
      if (minutes < 60) return t('ago.minute', { n: minutes })
      if (minutes < 1440) return t('ago.hour', { n: Math.floor(minutes / 60) })
      return t('ago.day', { n: Math.floor(minutes / 1440) })
    }

    const WINDOW_KINDS = ['5h', 'weekly', 'monthly', '7d_oi', 'rolling']
    /** 原型认识的几个 scope 有自己的写法，其余原样显示。 */
    const SCOPE_NAMES = { google: 'Gemini', anthropic: 'Claude / GPT-OSS', argon: 'Argon', fable: 'Fable' }
    const scopePrefix = (window) => (text(window.scope) === null ? '' : (Object.prototype.hasOwnProperty.call(SCOPE_NAMES, window.scope) ? SCOPE_NAMES[window.scope] : window.scope) + ' · ')
    /** 主页的窗口名：「5 小时 / 本周 / 本月」，scope 写在前面。 */
    const windowLabel = (t, window) => scopePrefix(window) + (WINDOW_KINDS.includes(window.kind) ? t('window.' + window.kind) : text(window.kind) || t('dwindow.other'))
    /** 气泡里账号那几行的窗口名：和主页一样，只是「5 小时」写成「5h」（收起时要挤在一行里）。 */
    const bubbleLabel = (t, window) => (window.kind === '5h' ? scopePrefix(window) + t('window.5hShort') : windowLabel(t, window))
    /** 详情页的窗口名：「5h 窗口 / 周窗口 / 月窗口」。 */
    const detailLabel = (t, window) => scopePrefix(window) + t('dwindow.' + (WINDOW_KINDS.includes(window.kind) ? window.kind : 'other'))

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
        window.addEventListener(FLOAT_EVENT, sync)
        window.addEventListener('storage', sync)
        return () => {
          window.removeEventListener(FLOAT_EVENT, sync)
          window.removeEventListener('storage', sync)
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
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || escapeStack.length === 0 || hostModalOnTop()) return
      event.preventDefault()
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

    /** 余额：币种 + 两位小数。 */
    function Balances({ balances }) {
      return h('div', { className: 'p-money' }, balances.map((entry) => h('div', { key: entry.unit },
        h('span', { className: 'p-currency' }, entry.unit), h('strong', null, money(entry.amount)))))
    }

    /** 主页的一条窗口：名字、「剩余 N%」、条、重置时间。读不到时只有名字和空条。 */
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

    /** 详情页的一条额度：名字、「剩余 N%」、通栏的条、重置时间。0 也画一小截；读不到不画填充、不写数字。 */
    function Group({ t, label, value, reset, now }) {
      const known = isNum(value)
      const tone = detailTone(value)
      const percent = known ? detailPercent(value) : null
      const countdown = countdownText(t, reset, now)
      return h('div', { className: 'sbh-group ' + tone },
        h('span', { className: 'label' }, label),
        known ? h('span', { className: 'pct ' + (tone === 'ok' ? 'neutral' : tone) }, t('remaining', { percent })) : null,
        h('div', { className: 'sbh-bar' + (tone === 'warn' || tone === 'danger' ? ' ' + tone : ''), role: 'img', 'aria-label': known ? t('remaining', { percent }) : t('unknown') },
          known ? h('i', { style: { width: value > 0 ? percent + '%' : '1%' } }) : null),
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

    /** 账号数。带着别家的系列（DeepSeek + OpenCode）分开数：大卡「1 个 API · 2 个 OpenCode」，汇总卡「1 API + 2 OpenCode」。 */
    function countText(t, series, short) {
      const own = series.provider === null ? 0 : aggregateOf(series.provider).totalCount
      if (series.extras.length === 0) return t('accounts', { count: own })
      const first = series.provider !== null && series.provider.kind !== 'key'
        ? t('accounts', { count: own })
        : t(short ? 'countApiShort' : 'countApi', { count: own })
      const rest = series.extras.map((extra) => t(short ? 'countViaShort' : 'countVia', { count: aggregateOf(extra).totalCount, name: titleOf(extra) }))
      return [first, ...rest].join(short ? ' + ' : ' · ')
    }
    const countOf = (series) => series.sections.reduce((sum, provider) => sum + aggregateOf(provider).totalCount, 0)

    /** 大卡里一家的内容：余额、各窗口、读不到时宿主给的原因。 */
    function HeroBody({ t, provider, now, many }) {
      const summary = aggregateOf(provider)
      const reason = reasonOf(provider)
      return h(React.Fragment, null,
        summary.balances.length > 0 ? h(Balances, { balances: summary.balances }) : null,
        summary.windows.length > 0 ? h('div', { className: 'p-windows', 'data-many': many || summary.windows.length > 2 },
          summary.windows.map((row, index) => h(QuotaWindow, { t, row, now, key: index }))) : null,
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
        series.provider === null ? null : h(HeroBody, { t, provider: series.provider, now, many: false }),
        series.extras.map((extra) => h(React.Fragment, { key: extra.id },
          h('div', { className: 'p-source-label' }, titleOf(extra)),
          h(HeroBody, { t, provider: extra, now, many: true })))))
    }

    // ── 主页：汇总卡 ──

    /** 归到这个系列名下的别家在汇总卡上的那一行：优先本周，其次最紧的窗口；有账号却读不到就写原因。 */
    function viaLine(t, extra) {
      const summary = aggregateOf(extra)
      const weekly = summary.windows.find((window) => window.kind === 'weekly' && isNum(window.remainingPercent))
      const row = weekly || summary.tightest
      if (row) return t('viaRemaining', { name: titleOf(extra), window: windowLabel(t, row), percent: percentText(row.remainingPercent) })
      if (summary.balances.length > 0 || summary.totalCount === 0) return null
      return t('viaState', { name: titleOf(extra), state: reasonOf(extra) || t('unknown') })
    }

    function SummaryCard({ t, series, now, onOpen }) {
      const provider = series.provider
      const summary = aggregateOf(provider)
      const head = summary.tightest
      const reason = reasonOf(provider)
      let value
      let tone = 'normal'
      let sub = null
      if (head !== null) {
        const match = summary.windows.find((window) => window.kind === head.kind && (text(window.scope) || null) === (text(head.scope) || null))
        const reset = match ? resetText(t, match.resetsAt, now) : null
        value = t('remaining', { percent: percentText(head.remainingPercent) })
        tone = toneOf(head.remainingPercent)
        sub = windowLabel(t, head) + (reset === null ? '' : ' · ' + reset)
      } else if (summary.balances.length > 0) {
        value = money(summary.balances[0].amount) + ' ' + summary.balances[0].unit
        sub = summary.balances.slice(1).map((entry) => money(entry.amount) + ' ' + entry.unit).join(' · ') || null
      } else {
        value = summary.totalCount === 0 ? t('notConnected') : t('unknown')
        tone = 'unknown'
        sub = reason
      }
      const lines = series.extras.map((extra) => viaLine(t, extra)).filter((line) => line !== null)
      return h('button', { type: 'button', className: 'p-summary', 'data-series': series.id, onClick: onOpen, 'aria-label': t('openDetail', { name: series.name }) },
        h('span', { className: 'p-summary-head' },
          h('span', { className: 'p-summary-name' }, h('i', { className: 'p-status', 'data-state': seriesState(series) }), series.name),
          h('span', { className: 'p-count' }, countText(t, series, true))),
        h('strong', { className: 'p-summary-value', 'data-tone': tone }, value),
        sub === null ? null : h('span', { className: 'p-summary-sub' }, sub),
        reason !== null && reason !== sub ? h('span', { className: 'p-summary-sub' }, reason) : null,
        lines.map((line, index) => h('span', { className: 'p-summary-sub', key: index }, line)))
    }

    // ── 提示：读取 / 刷新 / 取消登录失败的原文 ──

    /** @param {{ loadError: string | null, alerts: { error: string | null, failures: any[] } | null, inventory: any, only?: string[] }} props */
    function Alerts({ t, loadError, alerts, inventory, only }) {
      const lines = []
      if (loadError !== null) lines.push(loadError)
      if (alerts !== null) {
        if (alerts.error !== null) lines.push(alerts.error)
        for (const failure of alerts.failures) {
          if (only && !only.includes(failure.provider)) continue
          const provider = list(inventory && inventory.providers).find((entry) => entry.id === failure.provider)
          const account = accountsOf(provider).find((entry) => entry.accountId === failure.accountId)
          lines.push(t('failure', {
            provider: provider ? titleOf(provider) : String(failure.provider),
            account: account ? nameOf(account) : String(failure.accountId),
            message: text(failure.message) || text(failure.code) || t('unknown'),
          }))
        }
      }
      if (lines.length === 0) return null
      return h('div', { className: 'fsub-alerts', role: 'alert' }, lines.map((line, index) => h('div', { className: 'sbh-err', key: index }, line)))
    }

    // ── 详情页：账号卡 ──

    /** 账号动作的固定排列顺序；只画盘点里 actions 列出的。 */
    const ACTION_ORDER = ['refresh', 'pin', 'unpin', 'enable', 'disable', 'rename', 'relogin', 'set-key', 'clear-cooldown', 'remove']

    /** 盘点里这家列出的登录方式；其中走官方登录流程的（不是 API key 的）；以及填 API key 的那一项。 */
    const methodsOf = (provider) => records(provider.login && provider.login.methods).filter((method) => text(method.id) !== null)
    const flowMethods = (provider) => methodsOf(provider).filter((method) => method.id !== 'api-key')
    const keyMethod = (provider) => methodsOf(provider).find((method) => method.id === 'api-key') || null
    /** 方式的名字是否已经被按钮文字说过了（「新登录」里已有「登录」），说过就不再重复。 */
    const redundant = (t, label) => text(label) === null || t('login.new').includes(label)

    function AccountCard({ t, provider, account, attributed, now, service, onLogin, onKey }) {
      const [pending, setPending] = useState(null)
      const [error, setError] = useState('')
      const [editing, setEditing] = useState(false)
      const [armed, setArmed] = useState(false)
      const nameInput = useRef(null)
      const live = useLive()
      const target = { accountId: account.accountId, provider: provider.id }
      const listed = list(account.actions)
      const actions = ACTION_ORDER.filter((id) => listed.includes(id))
      const cooldownEnd = timeMs(account.cooldownUntil)
      const cooling = cooldownEnd !== null && cooldownEnd > now
      const windows = windowsOf(account)
      const balances = accountBalances(account)
      const reason = text(account.quotaError)
      const flows = flowMethods(provider)
      // 这家有几种登录方式时，标出这个账号用的是哪一种（名字只是「登录」的那种不用标）。
      const auth = flows.length > 1 ? flows.find((method) => method.id === account.auth && !redundant(t, method.label)) : undefined
      const busy = pending !== null

      useEscape(editing, () => setEditing(false))
      // 「确认移除」不会一直亮着：几秒不点、或焦点离开，就退回「移除」。
      useEffect(() => {
        if (!armed) return undefined
        const timer = setTimeout(() => setArmed(false), 4000)
        return () => clearTimeout(timer)
      }, [armed])

      const run = (action, task) => {
        setPending(action)
        setError('')
        setArmed(false)
        task().then((result) => {
          if (!live.current) return
          setPending(null)
          const failed = records(result && result.failures).find((failure) => failure.accountId === account.accountId)
          if (failed) setError(text(failed.message) || text(failed.code) || t('unknown'))
        }, (failure) => {
          if (!live.current) return
          setPending(null)
          setError(messageOf(failure))
        })
      }
      const saveName = () => {
        const input = nameInput.current
        const label = input ? input.value.trim() : ''
        setEditing(false)
        if (label !== '' && label !== nameOf(account)) run('rename', () => service.account('rename', { accountId: account.accountId, label }))
      }
      const handlers = {
        refresh: () => run('refresh', () => service.refresh({ provider: provider.id, accountId: account.accountId })),
        pin: () => run('pin', () => service.account('pin', target)),
        unpin: () => run('unpin', () => service.account('unpin', target)),
        enable: () => run('enable', () => service.account('enable', target)),
        disable: () => run('disable', () => service.account('disable', target)),
        rename: () => { setError(''); setEditing(true) },
        // 重新登录沿用这个账号原来的登录方式；不知道原来是哪种就让宿主挑。
        relogin: () => onLogin(provider, flows.find((method) => method.id === account.auth) || null, account),
        'set-key': () => onKey(provider, account),
        'clear-cooldown': () => run('clear-cooldown', () => service.clearCooldown(target)),
        remove: () => { if (armed) run('remove', () => service.account('remove', target)); else setArmed(true) },
      }
      const badge = (key, tone, label) => h('span', { className: 'sbh-badge' + (tone === '' ? '' : ' ' + tone), key }, label)

      return h('section', { className: 'sbh-account' + (account.enabled === false ? ' muted' : ''), 'data-account': account.accountId, 'aria-busy': busy ? 'true' : undefined },
        h('div', { className: 'sbh-account-head' },
          h('span', { className: 'sbh-dot' + accountDot(account, cooling) }),
          editing
            ? h('span', { className: 'fsub-rename' },
              h('input', {
                ref: nameInput, className: 'sbh-input', defaultValue: nameOf(account), 'aria-label': t('act.rename'), maxLength: 80, autoFocus: true,
                // 输入法还在组字时的回车是在选字，不是提交。
                onKeyDown: (event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) saveName() },
              }),
              h('button', { type: 'button', className: 'sbh-mini', onClick: saveName }, t('save')),
              h('button', { type: 'button', className: 'sbh-mini', onClick: () => setEditing(false) }, t('cancel')))
            : h('span', { className: 'sbh-name' }, nameOf(account)),
          account.pinned === true ? badge('current', 'active', t('badge.current')) : null,
          text(account.plan) === null ? null : badge('plan', '', account.plan),
          auth ? badge('auth', '', auth.label) : null,
          attributed ? badge('via', '', t('badge.via', { name: titleOf(provider) })) : account.origin === 'default' ? badge('origin', '', t('badge.system')) : null,
          account.needsLogin === true ? badge('login', 'warn', t(loginBadge(account))) : null,
          account.enabled === false ? badge('disabled', 'off', t('badge.disabled')) : null,
          cooling ? badge('cooling', 'warn', t('badge.cooling', { time: clock(cooldownEnd, false) })) : null,
          account.quotaSource === 'stale' ? badge('stale', 'warn', isNum(account.ageMs) ? t('badge.stale', { age: ago(t, account.ageMs) }) : t('badge.staleUnknown')) : null,
          isNum(account.multiplier) && account.multiplier !== 1 ? badge('multiplier', '', t('badge.multiplier', { value: account.multiplier })) : null,
          text(account.email) !== null && account.email !== nameOf(account) ? h('span', { className: 'sbh-email' }, account.email) : null),
        reason === null ? null : h('div', { className: 'fsub-reason' }, reason),
        balances.length > 0 ? h(Balances, { balances }) : null,
        windows.map((window, index) => h(Group, { key: index, t, label: detailLabel(t, window), value: remainingOf(window), reset: window.resetsAt, now })),
        windows.length === 0 && balances.length === 0 && reason === null ? h('div', { className: 'sbh-empty' }, t('pending')) : null,
        account.state === 'blocked' ? h('div', { className: 'sbh-err' }, t('exhausted')) : null,
        actions.length === 0 ? null : h('div', { className: 'sbh-acc-actions' }, actions.map((id) => h('button', {
          key: id, type: 'button', className: 'sbh-mini' + (id === 'remove' ? ' danger' : ''), 'data-action': id, disabled: busy,
          onClick: handlers[id], onBlur: id === 'remove' ? () => setArmed(false) : undefined,
        }, id === 'remove' && armed ? t('act.confirmRemove') : t('act.' + id)))),
        error === '' ? null : h('div', { className: 'sbh-err', role: 'alert' }, error))
    }

    // ── 详情页：一家（总额度 + 各账号 + 登录入口） ──

    function ProviderSection({ t, provider, attributed, now, service, onLogin, onKey }) {
      const summary = aggregateOf(provider)
      const accounts = accountsOf(provider)
      const methods = provider.login && provider.login.canAdd === true ? methodsOf(provider) : []
      const reason = text(provider.reason)
      const addLabel = (method) => (method.id === 'api-key'
        ? t('login.add', { label: text(method.label) || t('key.label') })
        : methods.length > 1 && !redundant(t, method.label) ? t('login.newWith', { label: method.label }) : t('login.new'))
      return h(React.Fragment, null,
        h('div', { className: 'p-quota-toolbar', 'data-provider': provider.id },
          attributed
            ? h('h2', { className: 'p-total-label' }, t('sectionCount', { name: titleOf(provider), count: summary.totalCount }))
            : h('span', { className: 'p-count' }, t('accounts', { count: summary.totalCount })),
          methods.length === 0 ? null : h('div', { className: 'p-quota-actions' }, methods.map((method, index) => h('button', {
            key: method.id, type: 'button', className: 'sbh-btn' + (index === 0 ? ' p-action-primary' : ''), 'data-method': method.id,
            onClick: () => (method.id === 'api-key' ? onKey(provider, null) : onLogin(provider, method, null)),
          }, addLabel(method))))),
        h('section', { className: 'sbh-section p-total-section' },
          h('h2', { className: 'p-total-label' }, t('total')),
          summary.balances.length > 0 ? h(Balances, { balances: summary.balances }) : null,
          summary.windows.map((window, index) => h(Group, { key: index, t, label: detailLabel(t, window), value: window.remainingPercent, reset: window.resetsAt, now })),
          reason === null ? null : h('div', { className: 'fsub-reason' }, reason)),
        accounts.map((account) => h(AccountCard, { key: account.accountId, t, provider, account, attributed, now, service, onLogin, onKey })))
    }

    function DetailPage({ t, series, inventory, now, service, refreshing, loadError, alerts, notice, onBack, onRefresh, onLogin, onKey }) {
      const at = timeMs(inventory && inventory.at)
      return h('div', { className: 'polish-detail p-page', 'data-series': series.id },
        h('div', { className: 'sbh-page sbh-detail-page' },
          h('header', { className: 'sbh-head' },
            h('button', { type: 'button', className: 'sbh-btn ghost', onClick: onBack }, t('back')),
            h('h1', null, series.provider === null ? series.name : titleOf(series.provider)),
            h('span', { className: 'sbh-updated' }, at === null ? '' : t('updatedAt', { time: clock(at, true) })),
            series.sections.length === 0 ? null : h('button', { type: 'button', className: 'sbh-btn', onClick: onRefresh, disabled: refreshing, 'aria-busy': refreshing ? 'true' : undefined }, refreshing ? t('refreshing') : t('refresh'))),
          h('div', { className: 'p-detail-content' },
            h(Alerts, { t, loadError, alerts, inventory, only: series.sections.map((provider) => provider.id) }),
            notice === '' ? null : h('div', { className: 'sbh-login-notice', role: 'status' }, notice),
            series.sections.length === 0 ? h('div', { className: 'sbh-empty' }, inventory ? t('notConnected') : t('loading')) : null,
            series.sections.map((provider) => h(ProviderSection, { key: provider.id, t, provider, attributed: provider !== series.provider, now, service, onLogin, onKey })))))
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
     * 一次登录（宿主里的一个会话）在浏览器这边的样子：发起、每 1.5 秒问一次状态、贴回代码、取消。
     * 不依赖组件的生命周期——在点击里创建，弹窗只是订阅它。
     * @param {ReturnType<typeof createService>} service
     * @param {{ provider: string, method?: string, accountId?: string }} body
     * @param {any} tab 点击时预先开好的空白标签页，或 null
     * @param {(message: string) => void} report 弹窗已经关掉之后才出现的失败（取消没成）交给页面显示
     */
    function createLoginSession(service, body, tab, report) {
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
      /** 空白标签页没用上（没拿到能开的链接）就关掉它。 */
      const dropTab = () => {
        if (tabDone) return
        tabDone = true
        try { tab.close() } catch (_) { /* 用户已经自己关了 */ }
      }
      const isEnded = () => {
        const current = store.getSnapshot()
        return current.detached || (current.login !== null && LOGIN_ENDED.includes(current.login.state))
      }
      const accept = (login) => {
        if (login === null || typeof login !== 'object') return
        if (typeof login.id === 'string') id = login.id
        const url = safeUrl(login.url)
        if (url !== null && !tabDone) {
          tabDone = true
          try { tab.location.replace(url) } catch (_) { /* 导不过去：链接照样显示在弹窗里 */ }
        } else if (url === null && text(login.url) !== null) {
          dropTab()
        }
        patch({ login, error: '' })
        stop()
        if (LOGIN_ENDED.includes(login.state)) dropTab()
        else timer = setTimeout(poll, LOGIN_POLL_MS)
      }
      /** 和宿主说不上话了（发起失败，或这次登录在宿主那边已经不存在）：停下来，把原文留在弹窗里。 */
      const detach = (failure) => {
        stop()
        dropTab()
        patch({ error: messageOf(failure), detached: true })
      }
      function poll() {
        timer = null
        const mine = ++sent
        service.login('status', { id }).then((result) => { if (!disposed && fresh(mine)) accept(result && result.login) }, (failure) => {
          if (disposed || !fresh(mine)) return
          if (failure && failure.status === 404) { detach(failure); return }
          patch({ error: messageOf(failure) })
          timer = setTimeout(poll, LOGIN_POLL_MS)
        })
      }
      service.login('start', body).then((result) => {
        const login = result && result.login
        if (disposed) {
          // 还没拿到会话 id 弹窗就关了：现在补上取消。
          if (login && typeof login.id === 'string' && !LOGIN_ENDED.includes(login.state)) service.login('cancel', { id: login.id }).catch((failure) => report(messageOf(failure)))
          return
        }
        if (!login || typeof login !== 'object') { detach(new Error('POST login/start: unexpected response')); return }
        accept(login)
      }, (failure) => { if (!disposed) detach(failure) })

      return {
        source: { getSnapshot: store.getSnapshot, subscribe: store.subscribe },
        /** 贴回的代码只经过这一次请求。 */
        submit(code) {
          if (disposed || id === null) return
          patch({ sending: true, submitError: '' })
          const mine = ++sent
          service.login('submit', { id, code }).then((result) => {
            if (disposed) return
            patch({ sending: false })
            if (fresh(mine)) accept(result && result.login)
          }, (failure) => { if (!disposed) patch({ sending: false, submitError: messageOf(failure) }) })
        },
        /** 关掉弹窗 / 离开页面：还没结束就向宿主取消这次登录。 */
        dispose() {
          if (disposed) return
          const cancel = id !== null && !isEnded()
          disposed = true
          stop()
          dropTab()
          if (cancel) service.login('cancel', { id }).catch((failure) => report(messageOf(failure)))
        },
      }
    }

    const LOGIN_STATES = ['starting', 'verifying', 'authorized', 'failed', 'cancelled', 'expired']

    /** 弹窗的外壳：遮罩 + 面板 + 标题。没有关闭图标；Esc 与底部按钮负责关闭。 */
    function ModalShell({ title, closing, onBackdrop, children }) {
      const panel = useRef(null)
      useEffect(() => { if (panel.current && !panel.current.contains(document.activeElement)) panel.current.focus() }, [])
      return h('div', {
        className: 'sbh-modal', 'data-closing': closing ? 'true' : undefined,
        onMouseDown: (event) => { if (event.target === event.currentTarget && onBackdrop) onBackdrop() },
      },
      h('div', { className: 'sbh-modal-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, tabIndex: -1, ref: panel },
        h('div', { className: 'sbh-flow' },
          h('div', { className: 'sbh-head' }, h('h1', { className: 'sbh-flow-title' }, title)),
          children)))
    }

    function LoginModal({ t, dialog, closing, onClose, onAuthorized }) {
      const state = useStore(dialog.session.source)
      const login = state.login
      const codeInput = useRef(null)
      const [filled, setFilled] = useState(false)
      const phase = login !== null ? String(login.state) : state.detached ? 'failed' : 'starting'
      const ended = state.detached || LOGIN_ENDED.includes(phase)
      const needsCode = login !== null && login.needsCode === true && phase === 'pending'
      const userCode = login !== null ? text(login.userCode) : null
      const rawUrl = login !== null ? text(login.url) : null
      const link = safeUrl(rawUrl)

      useEscape(!closing, onClose)
      useEffect(() => { if (phase === 'authorized' && !closing) onAuthorized() }, [phase, closing])
      useEffect(() => { if (needsCode && codeInput.current) codeInput.current.focus() }, [needsCode])

      const submit = () => {
        const input = codeInput.current
        const code = input ? input.value.trim() : ''
        if (code === '' || state.sending) return
        input.value = ''
        setFilled(false)
        dialog.session.submit(code)
      }
      const label = phase === 'pending'
        ? t(needsCode ? 'login.state.pendingCode' : userCode !== null ? 'login.state.pendingDevice' : 'login.state.pendingBrowser')
        : LOGIN_STATES.includes(phase) ? t('login.state.' + phase) : phase
      const message = login !== null && text(login.message) !== null && login.message !== label ? login.message : null

      return h(ModalShell, { title: dialog.title, closing, onBackdrop: ended ? onClose : null },
        h('div', { className: 'sbh-flow-row', 'data-login-state': phase },
          ended ? null : h('span', { className: 'sbh-spinner' }),
          h('span', null, label)),
        rawUrl === null || ended ? null : h('div', { className: 'sbh-flow-row fsub-stack' },
          h('span', null, t('login.link')),
          h('input', { className: 'sbh-flow-link sbh-input', readOnly: true, value: rawUrl, 'aria-label': t('login.link'), onFocus: (event) => event.currentTarget.select() }),
          link === null ? null : h('a', { className: 'sbh-flow-link', href: link, target: '_blank', rel: 'noopener noreferrer' }, t('login.open'))),
        userCode === null || ended ? null : h('div', { className: 'sbh-flow-row fsub-stack' },
          h('span', null, t('login.deviceCode')),
          h('span', { className: 'sbh-flow-code' }, userCode)),
        needsCode ? h('div', { className: 'sbh-flow-row' },
          h('input', {
            ref: codeInput, className: 'sbh-input', type: 'text', autoComplete: 'off', autoCapitalize: 'off', spellCheck: false,
            placeholder: t('login.codePlaceholder'), 'aria-label': t('login.codePlaceholder'), disabled: state.sending,
            onInput: (event) => setFilled(event.currentTarget.value.trim() !== ''),
            onKeyDown: (event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) submit() },
          }),
          h('button', { type: 'button', className: 'sbh-btn', disabled: !filled || state.sending, onClick: submit }, t('login.submit'))) : null,
        message === null ? null : h('div', { className: 'sbh-err', role: 'alert' }, message),
        state.submitError === '' ? null : h('div', { className: 'sbh-err', role: 'alert' }, state.submitError),
        state.error === '' ? null : h('div', { className: 'sbh-err', role: 'alert' }, state.error),
        h('div', { className: 'sbh-flow-actions' },
          h('button', { type: 'button', className: 'sbh-btn' + (ended ? '' : ' ghost'), 'data-role': ended ? 'close' : 'cancel', onClick: onClose }, ended ? t('close') : t('cancel'))))
    }

    /** 填 API key：新增一把（不带账号），或换掉某个账号的那把。 */
    function KeyModal({ t, dialog, closing, service, onClose, onSaved }) {
      const keyInput = useRef(null)
      const [filled, setFilled] = useState(false)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const live = useLive()
      useEscape(!closing, () => { if (!busy) onClose() })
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
          (failure) => { if (live.current) { setBusy(false); setError(messageOf(failure)) } })
      }
      return h(ModalShell, { title: dialog.title, closing, onBackdrop: busy ? null : onClose },
        h('div', { className: 'sbh-flow-row' },
          h('input', {
            ref: keyInput, className: 'sbh-input', type: 'password', autoComplete: 'off', autoCapitalize: 'off', spellCheck: false,
            placeholder: dialog.label, 'aria-label': dialog.label, disabled: busy,
            onInput: (event) => setFilled(event.currentTarget.value.trim() !== ''),
            onKeyDown: (event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) submit() },
          }),
          h('button', { type: 'button', className: 'sbh-btn p-action-primary', disabled: !filled || busy, 'aria-busy': busy ? 'true' : undefined, onClick: submit }, t('save'))),
        error === '' ? null : h('div', { className: 'sbh-err', role: 'alert' }, error),
        h('div', { className: 'sbh-flow-actions' },
          h('button', { type: 'button', className: 'sbh-btn ghost', 'data-role': 'cancel', disabled: busy, onClick: onClose }, t('cancel'))))
    }

    // ── 面板本体 ──

    function SubscriptionPanel({ t, useInventory, service }) {
      const snapshot = useInventory((value) => value)
      const inventory = snapshot.data
      const [selected, setSelected] = useState('whale')
      const [detail, setDetail] = useState(null)
      const [refreshing, setRefreshing] = useState(false)
      const [alerts, setAlerts] = useState(null)
      const [notice, setNotice] = useState('')
      const [dialog, setDialog] = useState(null)
      const scroller = useRef(null)
      const dialogRef = useRef(null)
      const dialogCount = useRef(0)
      const followUps = useRef(0)
      const live = useLive()
      const now = useNow(30000, (at) => nextCooldownEnd(inventory, at))
      const lingering = useLingering(dialog)
      dialogRef.current = dialog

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
      // 弹窗开着的时候，后面的页面不接收焦点和点击。
      useEffect(() => { if (scroller.current) scroller.current.toggleAttribute('inert', dialog !== null) }, [dialog])
      // 离开面板时还开着登录：向宿主取消。
      useEffect(() => () => { if (dialogRef.current && dialogRef.current.kind === 'login') dialogRef.current.session.dispose() }, [])

      const all = seriesOf(inventory)
      const current = all.find((series) => series.id === selected) || all[0]
      const shown = detail === null ? null : all.find((series) => series.id === detail) || null
      // 读取失败的原文一直留到下一次读成功为止（重试期间也不闪掉）。
      const loadError = text(snapshot.error)

      const back = () => { setDetail(null); setNotice('') }
      useEscape(shown !== null, back)

      const open = (id) => {
        setDetail(id)
        setNotice('')
        if (scroller.current) scroller.current.scrollTop = 0
      }
      /** 刷新：不带范围是全部；带范围就逐家刷新。忙的时候按钮转圈 / 写「刷新中」，失败的原文留在页面上。 */
      const refresh = (providers) => {
        if (refreshing) return
        setRefreshing(true)
        setAlerts(null)
        const failures = []
        let error = null
        const bodies = providers.length === 0 ? [{}] : providers.map((provider) => ({ provider: provider.id }))
        bodies.reduce((chain, body) => chain.then(() => service.refresh(body)).then((result) => { failures.push(...records(result && result.failures)) }), Promise.resolve())
          .catch((failure) => { error = messageOf(failure) })
          .then(() => {
            if (!live.current) return
            setRefreshing(false)
            if (error !== null || failures.length > 0) setAlerts({ error, failures })
          })
      }
      const closeDialog = () => {
        if (dialogRef.current && dialogRef.current.kind === 'login') dialogRef.current.session.dispose()
        setDialog(null)
      }
      /** @param {any} provider @param {{ id: string, label: string } | null} method 不指定就让宿主挑 @param {any} account 有就是重新登录 */
      const beginLogin = (provider, method, account) => {
        // 这一步还在点击事件里：先把标签页开出来，等宿主给出链接再导过去，否则会被浏览器拦掉。
        const tab = openBlankTab(t('login.state.starting'))
        const base = account ? t('login.titleRelogin', { name: nameOf(account) }) : t('login.title', { name: titleOf(provider) })
        const title = method && !redundant(t, method.label) && flowMethods(provider).length > 1 ? t('login.titleWith', { title: base, label: method.label }) : base
        const body = { provider: provider.id, ...(method ? { method: method.id } : {}), ...(account ? { accountId: account.accountId } : {}) }
        setNotice('')
        dialogCount.current += 1
        setDialog({
          kind: 'login', key: dialogCount.current, title,
          session: createLoginSession(service, body, tab, (message) => { if (live.current) setAlerts({ error: message, failures: [] }) }),
        })
      }
      const beginKey = (provider, account) => {
        const method = keyMethod(provider)
        const label = (method && text(method.label)) || t('key.label')
        setNotice('')
        dialogCount.current += 1
        setDialog({ kind: 'key', key: dialogCount.current, provider, account, label, title: t('key.title', { name: account ? nameOf(account) : titleOf(provider), label }) })
      }

      const view = lingering.value
      return h('div', { className: 'fsub-root fsub-panel' },
        h('div', { className: 'fsub-scroll', ref: scroller },
          shown !== null
            ? h(DetailPage, {
              key: shown.id, t, series: shown, inventory, now, service, refreshing, loadError, alerts, notice,
              onBack: back, onRefresh: () => refresh(shown.sections), onLogin: beginLogin, onKey: beginKey,
            })
            : h('div', { className: 'p-page fsub-main' },
              h('header', { className: 'p-page-head' },
                h('h1', null, t('title')),
                h('div', { className: 'p-head-actions' },
                  inventory && timeMs(inventory.at) !== null ? h('span', { className: 'p-updated' }, t('updatedAt', { time: clock(timeMs(inventory.at), false) })) : null,
                  h('button', { type: 'button', className: 'p-icon-button' + (refreshing ? ' is-busy' : ''), 'aria-label': t('refreshQuota'), 'aria-busy': refreshing ? 'true' : undefined, disabled: refreshing, onClick: () => refresh([]) }, icon('refresh')),
                  h(FloatMenu, { t }))),
              h(Alerts, { t, loadError, alerts, inventory }),
              h('nav', { className: 'p-picker', 'aria-label': t('pickSeries') }, all.map((series) => h('button', {
                key: series.id, type: 'button', className: 'p-choice', 'aria-pressed': selected === series.id, onClick: () => setSelected(series.id),
              }, h('img', { src: assetUrl('thumb-char-' + series.id + '.png'), alt: '', draggable: false }), h('span', null, series.name)))),
              inventory
                ? h(React.Fragment, null,
                  h('div', { className: 'p-feature', key: current.id }, h(Hero, { t, series: current, now, onOpen: () => open(current.id) })),
                  h('div', { className: 'p-summary-grid' }, all.filter((series) => series.provider !== null).map((series) => h(SummaryCard, { key: series.id, t, series, now, onOpen: () => open(series.id) }))))
                : loadError !== null
                  ? h('div', { className: 'fsub-load' }, h('button', { type: 'button', className: 'sbh-btn', disabled: snapshot.status === 'loading', onClick: () => service.load() }, t('retry')))
                  : h('div', { className: 'p-empty' }, t('loading')))),
        view === null ? null : view.kind === 'login'
          ? h(LoginModal, { key: view.key, t, dialog: view, closing: lingering.closing, onClose: closeDialog, onAuthorized: () => { setDialog(null); setNotice(t('login.success')) } })
          : h(KeyModal, { key: view.key, t, dialog: view, closing: lingering.closing, service, onClose: closeDialog, onSaved: () => { setDialog(null); setNotice(t('key.saved')) } }))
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

    /** 气泡上半的一家：余额、各窗口；宿主给了原因就原样写出来。什么都读不到、宿主又没给原因时，写「未接入」或「查不到」。 */
    function BubbleSection({ t, provider, titled, now }) {
      const summary = aggregateOf(provider)
      const reason = reasonOf(provider)
      const blank = summary.windows.length === 0 && summary.balances.length === 0
      return h(React.Fragment, null,
        titled ? h('div', { className: 'sbh-group-title' }, h('b', null, titleOf(provider))) : null,
        summary.balances.length > 0 ? h('div', { className: 'p-bubble-money-row' }, summary.balances.map((entry) => h('div', { className: 'sbh-money', key: entry.unit },
          h('span', { className: 'cur' }, entry.unit), h('span', { className: 'amt' }, money(entry.amount))))) : null,
        summary.windows.map((window, index) => h(Group, { key: index, t, label: detailLabel(t, window), value: window.remainingPercent, reset: window.resetsAt, now })),
        reason !== null
          ? h('div', { className: 'fsub-reason' }, reason)
          : blank ? h('div', { className: 'sbh-bubble-note' }, summary.totalCount === 0 ? t('notConnected') : t('unknown')) : null)
    }

    /**
     * 账号收起时右侧的那几个字：前两条读得到的窗口；没有窗口读数就写余额；有窗口却一条都读不到、或者读取失败，写「查不到」；
     * 还什么都没读过的写套餐名，没有套餐名就写「待刷新」。
     */
    function accountMetrics(t, account) {
      const windows = windowsOf(account)
      const known = windows.filter((window) => remainingOf(window) !== null).slice(0, 2)
      if (known.length > 0) return known.map((window) => bubbleLabel(t, window) + ' ' + percentText(remainingOf(window)) + '%').join(' · ')
      const balances = accountBalances(account)
      if (balances.length > 0) return balances.slice(0, 2).map((entry) => money(entry.amount) + ' ' + entry.unit).join(' · ')
      if (windows.length > 0 || text(account.quotaError) !== null) return t('unknown')
      return text(account.plan) || t('pending')
    }

    /** 气泡下半的一个账号：一行标题，展开后是它自己的余额与各窗口。读不到的窗口只有名字和空条。 */
    function BubbleAccount({ t, account, expanded, now }) {
      const windows = windowsOf(account)
      const balances = accountBalances(account)
      const reason = text(account.quotaError)
      const cooldownEnd = timeMs(account.cooldownUntil)
      const cooling = cooldownEnd !== null && cooldownEnd > now
      return h('article', { className: 'p-bubble-account', 'data-account': account.accountId },
        h('button', { type: 'button', className: 'p-bubble-account-title', 'aria-expanded': expanded },
          h('strong', null, nameOf(account)),
          account.pinned === true ? h('span', { className: 'sbh-badge active' }, t('badge.current')) : null,
          account.needsLogin === true ? h('span', { className: 'sbh-badge warn' }, t(loginBadge(account))) : null,
          account.enabled === false ? h('span', { className: 'sbh-badge off' }, t('badge.disabled')) : null,
          cooling ? h('span', { className: 'sbh-badge warn' }, t('badge.cooling', { time: clock(cooldownEnd, false) })) : null,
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
            : series.sections.map((provider) => h(BubbleSection, { key: provider.id, t, provider, titled: provider !== series.provider, now }))),
      expandable ? h('div', {
        className: 'p-bubble-accounts', ref: accountList, role: 'group', 'aria-label': t('bubble.accounts'),
        style: { maxHeight: (expanded ? placement.room : BUBBLE_ROWS_HEIGHT) + 'px' },
      }, rows.map(({ provider, account }) => h(BubbleAccount, { key: provider.id + ':' + account.accountId, t, account, expanded, now }))) : null)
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
      // 被系统打断的拖动：位置照存，但后面不会跟着一次 click，不用等着吞它。
      const onPointerCancel = () => { if (release()) drag.current.moved = false }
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
        onPointerDown, onPointerMove, onPointerUp, onPointerCancel,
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
     * （指针还在上面就不倒数；每次打开都从头算，展开过也一样）。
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
      /** 指针此刻在哪个小人上、在不在气泡里。 */
      const hover = useRef({ pet: null, bubble: false })
      const followUps = useRef(0)
      const openRef = useRef(openId)
      openRef.current = openId

      const disarm = () => {
        if (closeTimer.current !== null) { clearTimeout(closeTimer.current); closeTimer.current = null }
      }
      /** 从现在起倒数五秒收起；指针还在这个小人或它的气泡上就先不倒数，等它离开再说。 */
      const arm = () => {
        disarm()
        if (openRef.current === null || hover.current.bubble || hover.current.pet === openRef.current) return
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
        onDragStart: () => { if (openRef.current === id) setOpenId(null) },
        // 存位置时同样先读出存储里最新的再改：开关那边刚写的「开着哪些」不会被这里盖掉。
        onDrop: (point) => updateFloat((state) => ({ ...state, pos: { ...state.pos, [id]: point } })),
      })))
    }

    // ════════════════════════════════════════════════════════════════════
    // 4 注册
    // ════════════════════════════════════════════════════════════════════

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, DICT), 'forge-subscription: locale')
      const t = ctx.locale.bind(NS)
      // 盘点只有一份：面板和浮动小人层读的是同一个 source，写操作都经过同一个 service。
      const inventory = createInventory()
      const service = createService(inventory)
      const face = { service, hooks: { inventory: inventory.source } }

      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => face }, SubscriptionPanel))
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
        { name: 'sidebar.panellist', id: PANEL_ID, order: 30, locale: NS, label: () => t('title') },
        SidebarIcon,
      ))
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: MASCOT_LAYER_ID, locale: NS, inject: () => face }, MascotLayer))
    }

    return { name: '@forge/subscription', inject: ['slots', 'locale'], apply }
  },
  meta: () => ({
    stylesheets: {
      'client/index.css': {
        // 每条规则的选择器都带 .fsub-root；动画名都以 fsub- 开头；过渡与动画一律用 --p-ease，不用 linear。
        text: () => [
          // —— 令牌与外壳 ——
          '.fsub-root{--p-ink:var(--dsw-alias-label-primary);--p-secondary:var(--dsw-alias-label-secondary);--p-line:var(--dsw-alias-border-l2);--p-surface:var(--dsw-alias-bg-layer-1);--p-hover:var(--dsw-alias-interactive-bg-hover);--p-green:var(--dsw-alias-state-success-primary);--p-warn:#976400;--p-danger:#bc352f;--p-space-xs:4px;--p-space-s:8px;--p-space-m:12px;--p-space-l:16px;--p-space-xl:24px;--p-space-xxl:32px;--p-radius-s:8px;--p-radius:14px;--p-radius-xl:20px;--p-ease:cubic-bezier(.23,1,.32,1);--p-fast:160ms;--p-enter:240ms;--p-text-s:13px;--p-text:14px;--p-title:24px;--p-hero-title:22px;--p-value:26px;--p-page-width:980px;--p-art-width:260px;--p-hero-height:292px;color:var(--p-ink);font-size:var(--p-text);line-height:1.5}',
          'body[data-ds-dark-theme] .fsub-root{--p-warn:#f5b942;--p-danger:#ff8581}',
          '.fsub-root,.fsub-root *,.fsub-root *::before,.fsub-root *::after{box-sizing:border-box}',
          '.fsub-root.fsub-panel{display:flex;flex-direction:column;flex:1 1 auto;min-width:0;min-height:0;height:100%}',
          '.fsub-root .fsub-scroll{flex:1 1 auto;min-height:0;overflow:auto;container-type:inline-size;container-name:fsub}',
          '.fsub-root .p-page{width:100%;max-width:var(--p-page-width);margin:0 auto;padding:var(--p-space-xxl)}',
          '.fsub-root button{font:inherit;color:inherit;cursor:pointer}',
          '.fsub-root .p-page button:disabled{cursor:wait;opacity:.55}',
          '.fsub-root :focus-visible{outline:2px solid var(--p-secondary);outline-offset:3px}',
          '.fsub-root .fsub-main{animation:fsub-enter var(--p-enter) var(--p-ease) both}',
          '.fsub-root .fsub-reason{font-size:var(--p-text-s);color:var(--p-secondary);overflow-wrap:anywhere}',
          '.fsub-root .fsub-alerts{display:flex;flex-direction:column;gap:var(--p-space-xs);margin-bottom:var(--p-space-l);animation:fsub-enter var(--p-enter) var(--p-ease) both}',
          '.fsub-root .p-detail-content .fsub-alerts{margin-bottom:0}',
          '.fsub-root .fsub-load{display:flex;align-items:center;gap:var(--p-space-m)}',
          '.fsub-root .fsub-rename{display:flex;align-items:center;gap:var(--p-space-s);flex:1 1 240px;animation:fsub-enter var(--p-fast) var(--p-ease) both}',
          '.fsub-root .fsub-stack{flex-direction:column;align-items:stretch;gap:6px}',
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
          '.fsub-root .p-windows[data-many=true]{grid-template-columns:repeat(2,minmax(0,1fr));column-gap:var(--p-space-xl)}',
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
          '.fsub-root .p-source-label{font-size:var(--p-text-s);font-weight:600;margin-top:var(--p-space-xs)}',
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
          '.fsub-root .sbh-head h1{font-size:var(--p-hero-title);line-height:26px;margin:0;font-weight:600}',
          '.fsub-root .sbh-updated{margin-left:auto;color:var(--p-secondary);font-size:var(--p-text-s)}',
          '.fsub-root .sbh-btn,.fsub-root .sbh-mini{appearance:none;font-family:inherit;font-size:var(--p-text-s);font-weight:500;line-height:1.3;min-height:34px;height:auto;padding:8px 12px;border:0;border-radius:var(--p-radius-s);background:var(--p-hover);color:var(--p-ink);box-shadow:none;cursor:pointer;transition:background var(--p-fast) var(--p-ease),color var(--p-fast) var(--p-ease),opacity var(--p-fast) var(--p-ease)}',
          '.fsub-root .sbh-btn:hover:not(:disabled),.fsub-root .sbh-mini:hover:not(:disabled){background:var(--p-line)}',
          '.fsub-root .sbh-btn.ghost{background:transparent;color:var(--p-secondary)}',
          '.fsub-root .sbh-btn.ghost:hover:not(:disabled){background:var(--p-hover);color:var(--p-ink)}',
          '.fsub-root .sbh-btn.p-action-primary{background:var(--p-ink);color:var(--p-surface)}',
          '.fsub-root .sbh-btn.p-action-primary:hover:not(:disabled){opacity:.85}',
          '.fsub-root .sbh-mini.danger{color:var(--p-danger)}',
          '.fsub-root .polish-detail button:disabled,.fsub-root .sbh-modal button:disabled{opacity:.45;cursor:default}',
          '.fsub-root .p-detail-content{display:flex;flex-direction:column;gap:12px}',
          '.fsub-root .p-quota-toolbar,.fsub-root .p-quota-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
          '.fsub-root .p-quota-toolbar{justify-content:space-between;margin-bottom:4px;min-height:34px}',
          '.fsub-root .sbh-section{display:flex;flex-direction:column;gap:8px}',
          '.fsub-root .p-total-section{padding:16px;border:.5px solid var(--p-line);border-radius:var(--p-radius);background:var(--dsw-alias-bg-layer-1)}',
          '.fsub-root h2.p-total-label{font-size:14px;font-weight:600;margin:0 0 10px}',
          '.fsub-root .p-quota-toolbar h2.p-total-label{margin:0}',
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
          '.fsub-root .sbh-badge.warn{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}',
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
          // —— 弹窗：登录与 API key ——
          '.fsub-root .sbh-modal{position:fixed;inset:0;z-index:80;background:rgba(0,0,0,.28);display:flex;align-items:center;justify-content:center;padding:24px;animation:fsub-fade var(--p-fast) var(--p-ease) both}',
          '.fsub-root .sbh-modal[data-closing=true]{animation:fsub-fade-out var(--p-fast) var(--p-ease) forwards;pointer-events:none}',
          '.fsub-root .sbh-modal-panel{width:min(560px,92vw);max-height:86vh;overflow:auto;border:1px solid var(--p-line);border-radius:var(--p-radius);background:var(--dsw-alias-bg-layer-1);box-shadow:none;outline:0;animation:fsub-enter var(--p-enter) var(--p-ease) both}',
          '.fsub-root .sbh-flow{display:flex;flex-direction:column;gap:10px;padding:16px 20px 20px}',
          '.fsub-root .sbh-flow-row{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--dsw-alias-label-secondary)}',
          '.fsub-root .sbh-flow>.sbh-flow-row,.fsub-root .sbh-flow>.sbh-err{animation:fsub-enter var(--p-enter) var(--p-ease) both}',
          '.fsub-root .sbh-flow-link{color:var(--dsw-alias-label-primary);font-size:12px;word-break:break-all}',
          '.fsub-root .sbh-flow-code{font-size:22px;letter-spacing:.18em;font-weight:650;color:var(--dsw-alias-label-primary);user-select:all}',
          '.fsub-root .sbh-flow-actions{display:flex;gap:8px;justify-content:flex-end;padding-top:4px}',
          '.fsub-root .sbh-spinner{width:14px;height:14px;border-radius:50%;border:2px solid var(--dsw-alias-border-l1);border-top-color:var(--dsw-alias-label-secondary);animation:fsub-spin .8s var(--p-ease) infinite;flex:none}',
          '.fsub-root .sbh-input{height:34px;width:100%;flex:1 1 auto;min-width:0;padding:0 9px;border-radius:var(--p-radius-s);border:.5px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;transition:border-color var(--p-fast) var(--p-ease)}',
          '.fsub-root .sbh-input:focus{border-color:var(--p-secondary)}',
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
          '@keyframes fsub-spin{to{transform:rotate(360deg)}}',
          '@keyframes fsub-bubble-in{from{opacity:0;transform:scale(.96)}to{opacity:1;transform:none}}',
          '@keyframes fsub-bubble-out{from{opacity:1;transform:none}to{opacity:0;transform:scale(.96)}}',
          '@keyframes fsub-pet-tap{0%{transform:scale(.92)}38%{transform:translateY(-3px) scale(1.08,1.04)}68%{transform:scale(.98,1.02)}85%{transform:scale(1.015,.995)}100%{transform:scale(1)}}',
          // —— 窄宽度：按面板自己的宽度（侧栏占掉一块之后）而不是整个窗口的宽度 ——
          '@container fsub (max-width:800px){.fsub-root .p-page{--p-art-width:190px;padding:var(--p-space-xl)}.fsub-root .p-choice{width:84px;flex-basis:84px}.fsub-root .p-summary-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.fsub-root .p-hero{gap:var(--p-space-xl)}.fsub-root .p-windows[data-many=true]{grid-template-columns:1fr}}',
          '@container fsub (max-width:520px){.fsub-root .p-page{--p-art-width:112px;--p-hero-title:20px;--p-value:22px;padding:var(--p-space-l)}.fsub-root .p-updated{display:none}.fsub-root .p-choice{width:72px;flex-basis:72px}.fsub-root .p-choice img{width:50px;height:50px}.fsub-root .p-hero{padding:var(--p-space-l);gap:var(--p-space-l)}.fsub-root .p-art{margin:calc(-1 * var(--p-space-l)) 0}.fsub-root .p-hero-heading{align-items:flex-start;flex-direction:column;gap:0}.fsub-root .p-money{gap:var(--p-space-s)}.fsub-root .p-summary-grid{gap:var(--p-space-s)}.fsub-root .p-summary{padding:var(--p-space-m)}.fsub-root .p-summary-head{flex-wrap:wrap}.fsub-root .p-summary-value{font-size:20px}}',
          '@media(prefers-reduced-motion:reduce){.fsub-root *{animation:none!important;transition:none!important}}',
        ].join(''),
      },
    },
  }),
})
