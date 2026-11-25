// @forge/subscription 的浏览器半部：两个主面板——「订阅与余额」「模型与供应商」。
//
// 这是一个经典脚本，整个文件只能有这一条顶层语句：宿主会把所有插件的 client 脚本用「;\n」拼在一起。
// id 必须等于包名。require 只能拿到宿主基线模块（react、ui-primitives、client-store 等），没有 window.DSH。
// 数据全部来自本插件自己的宿主路由 /api/subscription/*（相对地址 + cookie）。
// 界面规则：加载中 / 失败 / 查不到 三种状态都要画出来；查不到就写「查不到」和原因，不拿旧数字顶替；
// 旧读数必须标出「旧读数」和年龄。
window.__ModuleLoader__.load({
  id: '@forge/subscription',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store')
    const { Button, Tag, StateDot, Switch, IconGaugeOutlineRegular, IconLayersOutlineRegular } = require('@deepseek-ai/dsh-client-ui-primitives')

    const NS = 'forgeSubscription'
    const PANEL = { inventory: 'forge-subscription', models: 'forge-subscription-models' }

    const DICT = {
      zh: {
        'inventory.title': '订阅与余额',
        'models.title': '模型与供应商',
        loading: '加载中…',
        failed: '读取失败：{message}',
        retry: '重试',
        refresh: '全部刷新',
        refreshing: '刷新中…',
        updatedAt: '更新于 {time}',
        availableTotal: '可用账号 {count}',
        'state.available': '可用',
        'state.blocked': '已用尽',
        'state.unknown': '查不到',
        'source.live': '实时',
        'source.stale': '旧读数 · {age}',
        'source.unavailable': '无读数',
        'kind.runtime': '官方 runtime',
        'kind.key': 'API key',
        autoSwitch: '自动切换',
        available: '{count} 个可用',
        noAccounts: '没有账号',
        disabled: '已停用',
        pinned: '置顶',
        cooldown: '冷却到 {time}',
        resets: '{time} 重置',
        noReset: '无重置时刻',
        used: '已用 {percent}%',
        balance: '余额',
        multiplier: '×{value}',
        'act.pin': '置顶',
        'act.unpin': '取消置顶',
        'act.enable': '启用',
        'act.disable': '停用',
        'act.refresh': '刷新',
        'act.relogin': '登录方式',
        'act.remove': '移除',
        'act.confirmRemove': '确认移除',
        'act.cancel': '取消',
        loginTitle: '在终端里执行官方登录命令：',
        loginCredential: '更新凭据：',
        actionFailed: '操作失败：{message}',
        dismiss: '知道了',
        'window.5h': '5 小时',
        'window.weekly': '每周',
        'window.7d_oi': '7 天（专用池）',
        'window.monthly': '每月',
        'window.rolling': '滚动窗口',
        'window.unknown': '未知周期',
        enforcementNote: '模型的启用 / 停用目前只是登记下来，还没有对实际请求生效；等订阅模型接入 DSH 之后才会真正拦截。',
        noModels: '没有模型',
        'src.catalog': '官方目录',
        'src.local': '本地登记',
        'src.fallback': '兜底表',
        modelEnabled: '启用 {model}',
        pools: '额度池',
        poolModels: '{count} 个模型',
        'ago.now': '刚刚',
        'ago.minute': '{n} 分钟前',
        'ago.hour': '{n} 小时前',
        'ago.day': '{n} 天前',
      },
      en: {
        'inventory.title': 'Subscriptions and balances',
        'models.title': 'Models and providers',
        loading: 'Loading…',
        failed: 'Could not load: {message}',
        retry: 'Retry',
        refresh: 'Refresh all',
        refreshing: 'Refreshing…',
        updatedAt: 'Updated {time}',
        availableTotal: '{count} accounts available',
        'state.available': 'Available',
        'state.blocked': 'Exhausted',
        'state.unknown': 'Unknown',
        'source.live': 'Live',
        'source.stale': 'Stale · {age}',
        'source.unavailable': 'No reading',
        'kind.runtime': 'Official runtime',
        'kind.key': 'API key',
        autoSwitch: 'Auto switch',
        available: '{count} available',
        noAccounts: 'No accounts',
        disabled: 'Disabled',
        pinned: 'Pinned',
        cooldown: 'Cooling down until {time}',
        resets: 'Resets {time}',
        noReset: 'No reset time',
        used: '{percent}% used',
        balance: 'Balance',
        multiplier: '×{value}',
        'act.pin': 'Pin',
        'act.unpin': 'Unpin',
        'act.enable': 'Enable',
        'act.disable': 'Disable',
        'act.refresh': 'Refresh',
        'act.relogin': 'How to sign in',
        'act.remove': 'Remove',
        'act.confirmRemove': 'Confirm removal',
        'act.cancel': 'Cancel',
        loginTitle: 'Run the official sign-in command in a terminal:',
        loginCredential: 'Update the credential:',
        actionFailed: 'Action failed: {message}',
        dismiss: 'Dismiss',
        'window.5h': '5 hours',
        'window.weekly': 'Weekly',
        'window.7d_oi': '7 days (dedicated pool)',
        'window.monthly': 'Monthly',
        'window.rolling': 'Rolling window',
        'window.unknown': 'Unknown period',
        enforcementNote: 'Enabling or disabling a model is only recorded for now. It does not block requests until subscription models are connected to DSH.',
        noModels: 'No models',
        'src.catalog': 'Official catalog',
        'src.local': 'Local',
        'src.fallback': 'Fallback table',
        modelEnabled: 'Enable {model}',
        pools: 'Quota pools',
        poolModels: '{count} models',
        'ago.now': 'just now',
        'ago.minute': '{n} min ago',
        'ago.hour': '{n} h ago',
        'ago.day': '{n} d ago',
      },
    }

    /** 调本插件的宿主路由。失败时抛出带服务端说明的 Error。 */
    const api = (path, body) => fetch(new URL('api/subscription/' + path, document.baseURI), body === undefined
      ? { headers: { accept: 'application/json' }, credentials: 'same-origin' }
      : { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, credentials: 'same-origin', body: JSON.stringify(body) })
      .then(async (response) => {
        const data = await response.json().catch(() => undefined)
        if (!response.ok) throw new Error((data && data.error && data.error.message) || 'HTTP ' + response.status)
        return data
      })

    /** 一份远端资源：状态机 idle → loading → ready | error。失败时不保留旧数据，免得把旧数字当成新的显示。 */
    function resource(path) {
      const store = createSnapshotStore({ status: 'idle' })
      let seq = 0
      const load = () => {
        const mine = ++seq
        const current = store.getSnapshot()
        store.set({ status: 'loading', data: current.data })
        return api(path).then(
          (data) => { if (mine === seq) store.set({ status: 'ready', data }) },
          (error) => { if (mine === seq) store.set({ status: 'error', message: error.message }) },
        )
      }
      /** 写操作返回了最新资源时直接用它，省一次读取。 */
      const put = (data) => { seq += 1; store.set({ status: 'ready', data }) }
      return { load, put, source: { getSnapshot: store.getSnapshot, subscribe: store.subscribe } }
    }

    const time = (iso) => {
      const date = new Date(iso)
      return Number.isNaN(date.getTime()) ? String(iso) : date.toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    }
    const ago = (t, ms) => {
      if (typeof ms !== 'number') return ''
      const minutes = Math.floor(ms / 60000)
      if (minutes < 1) return t('ago.now')
      if (minutes < 60) return t('ago.minute', { n: minutes })
      if (minutes < 1440) return t('ago.hour', { n: Math.floor(minutes / 60) })
      return t('ago.day', { n: Math.floor(minutes / 1440) })
    }
    const stateDot = (account) => (!account.enabled ? 'idle' : account.cooldownUntil ? 'warning' : account.state === 'available' ? 'done' : account.state === 'blocked' ? 'error' : 'idle')
    const providerDot = (provider) => (provider.state === 'available' ? 'done' : provider.state === 'blocked' ? 'error' : 'idle')
    const stateTone = (state) => (state === 'available' ? 'success' : state === 'blocked' ? 'danger' : 'neutral')
    const windowLabel = (t, window) => t('window.' + (['5h', 'weekly', '7d_oi', 'monthly', 'rolling'].includes(window.kind) ? window.kind : 'unknown')) + (window.scope ? ' · ' + window.scope : '')

    function Page({ title, right, children }) {
      return h('div', { className: 'fsub-page' },
        h('header', { className: 'fsub-head' }, h('h1', { className: 'fsub-title' }, title), h('div', { className: 'fsub-actions' }, right)),
        children)
    }

    function Fallback({ t, snapshot, load, title }) {
      if (snapshot.status === 'error') {
        return h(Page, { title }, h('div', { className: 'fsub-card fsub-error' }, t('failed', { message: snapshot.message }),
          h(Button, { size: 'sm', variant: 'outline', onClick: load }, t('retry'))))
      }
      return h(Page, { title }, h('div', { className: 'fsub-muted' }, t('loading')))
    }

    function WindowRow({ t, window }) {
      const percent = typeof window.usedPercent === 'number' ? Math.max(0, Math.min(100, window.usedPercent)) : null
      return h('div', { className: 'fsub-window' },
        h('div', { className: 'fsub-window-top' },
          h('span', null, windowLabel(t, window)),
          h('span', { className: 'fsub-muted' }, percent === null ? t('state.unknown') : t('used', { percent: Math.round(percent * 10) / 10 }),
            ' · ', window.resetsAt ? t('resets', { time: time(window.resetsAt) }) : t('noReset'))),
        h('div', { className: 'fsub-bar', role: 'presentation' },
          percent === null ? null : h('div', { className: 'fsub-bar-fill', 'data-level': percent >= 100 ? 'full' : percent >= 80 ? 'high' : 'ok', style: { width: percent + '%' } })))
    }

    function AccountRow({ t, provider, account, act, busy }) {
      const [confirming, setConfirming] = React.useState(false)
      const target = { provider: provider.id, accountId: account.accountId }
      const source = account.quotaSource === 'stale' ? t('source.stale', { age: ago(t, account.ageMs) }) : t('source.' + account.quotaSource)
      return h('div', { className: 'fsub-account', 'data-disabled': account.enabled ? undefined : 'true' },
        h('div', { className: 'fsub-row' },
          h('div', { className: 'fsub-row-main' },
            h(StateDot, { state: stateDot(account) }),
            h('strong', null, account.label),
            account.email && account.email !== account.label ? h('span', { className: 'fsub-muted' }, account.email) : null,
            account.plan ? h(Tag, { tone: 'info' }, account.plan) : null,
            h(Tag, { tone: stateTone(account.state) }, t('state.' + account.state)),
            h(Tag, { tone: account.quotaSource === 'live' ? 'success' : account.quotaSource === 'stale' ? 'warning' : 'quiet' }, source),
            account.pinned ? h(Tag, { tone: 'solid' }, t('pinned')) : null,
            account.enabled ? null : h(Tag, { tone: 'neutral' }, t('disabled')),
            account.multiplier !== 1 ? h(Tag, { tone: 'quiet' }, t('multiplier', { value: account.multiplier })) : null),
          h('div', { className: 'fsub-actions' },
            h(Button, { size: 'sm', variant: 'ghost', disabled: busy, onClick: () => act('refresh', target) }, t('act.refresh')),
            h(Button, { size: 'sm', variant: 'ghost', disabled: busy, onClick: () => act(account.pinned ? 'unpin' : 'pin', target) }, t(account.pinned ? 'act.unpin' : 'act.pin')),
            h(Button, { size: 'sm', variant: 'ghost', disabled: busy, onClick: () => act(account.enabled ? 'disable' : 'enable', target) }, t(account.enabled ? 'act.disable' : 'act.enable')),
            h(Button, { size: 'sm', variant: 'ghost', disabled: busy, onClick: () => act('relogin', target) }, t('act.relogin')),
            confirming
              ? [h(Button, { key: 'yes', size: 'sm', variant: 'outline', disabled: busy, onClick: () => { setConfirming(false); act('remove', target) } }, t('act.confirmRemove')),
                h(Button, { key: 'no', size: 'sm', variant: 'ghost', onClick: () => setConfirming(false) }, t('act.cancel'))]
              : h(Button, { size: 'sm', variant: 'ghost', disabled: busy, onClick: () => setConfirming(true) }, t('act.remove')))),
        account.cooldownUntil ? h('div', { className: 'fsub-warn' }, t('cooldown', { time: time(account.cooldownUntil) })) : null,
        account.quotaError ? h('div', { className: account.state === 'unknown' ? 'fsub-muted' : 'fsub-warn' }, account.quotaError) : null,
        account.windows.length > 0 ? h('div', { className: 'fsub-windows' }, account.windows.map((window, index) => h(WindowRow, { key: index, t, window }))) : null,
        account.balances ? h('div', { className: 'fsub-balances' }, h('span', { className: 'fsub-muted' }, t('balance')),
          Object.keys(account.balances).map((currency) => h('span', { key: currency, className: 'fsub-balance' }, currency + ' ' + account.balances[currency].total))) : null)
    }

    function InventoryPanel({ t, useInventory, load, run }) {
      const snapshot = useInventory((value) => value)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      React.useEffect(() => { load() }, [load])
      // 盘点时宿主会在后台重读已过期的读数。过几秒再取一次，把刚读到的新数显示出来；
      // 每次打开面板最多跟进三次，上次读取失败的账号不跟进（原因已经显示在那一行）。
      const followUps = React.useRef(0)
      React.useEffect(() => {
        const data = snapshot.status === 'ready' ? snapshot.data : null
        if (!data || followUps.current >= 3) return undefined
        const pending = data.providers.some((provider) => provider.accounts.some((account) => account.enabled && account.quotaSource === 'stale' && !account.quotaError))
        if (!pending) return undefined
        const timer = setTimeout(() => { followUps.current += 1; load() }, 3000)
        return () => clearTimeout(timer)
      }, [snapshot, load])
      const title = t('inventory.title')
      if (!snapshot.data) return h(Fallback, { t, snapshot, load, title })

      const perform = (action, body) => {
        setBusy(true)
        setNotice(null)
        run(action, body).then(
          (result) => { if (result && result.login) setNotice({ kind: 'login', login: result.login }) },
          (error) => setNotice({ kind: 'error', text: t('actionFailed', { message: error.message }) }),
        ).finally(() => setBusy(false))
      }
      const inventory = snapshot.data
      return h(Page, {
        title,
        right: [
          h('span', { key: 'meta', className: 'fsub-muted' }, t('availableTotal', { count: inventory.availableCount }), ' · ', t('updatedAt', { time: time(inventory.at) })),
          h(Button, { key: 'refresh', size: 'sm', variant: 'outline', disabled: busy, onClick: () => perform('refresh-all', {}) }, busy ? t('refreshing') : t('refresh')),
        ],
      },
      notice === null ? null : h('div', { className: 'fsub-card ' + (notice.kind === 'error' ? 'fsub-error' : 'fsub-notice') },
        notice.kind === 'error' ? notice.text : h('div', null,
          h('div', null, notice.login.kind === 'credential' ? t('loginCredential') : t('loginTitle')),
          notice.login.command ? h('code', { className: 'fsub-code' }, (notice.login.env ? Object.keys(notice.login.env).map((key) => key + '=' + notice.login.env[key]).join(' ') + ' ' : '') + notice.login.command) : null,
          h('div', { className: 'fsub-muted' }, notice.login.note || '')),
        h(Button, { size: 'sm', variant: 'ghost', onClick: () => setNotice(null) }, t('dismiss'))),
      inventory.providers.map((provider) => h('section', { key: provider.id, className: 'fsub-card' },
        h('div', { className: 'fsub-row' },
          h('div', { className: 'fsub-row-main' },
            h(StateDot, { state: providerDot(provider) }),
            h('strong', { className: 'fsub-provider' }, provider.name),
            h(Tag, { tone: 'quiet' }, t('kind.' + provider.kind)),
            h(Tag, { tone: stateTone(provider.state) }, t('state.' + provider.state)),
            provider.accounts.length > 0 ? h('span', { className: 'fsub-muted' }, t('available', { count: provider.availableCount })) : null),
          h('div', { className: 'fsub-switch' }, h('span', { className: 'fsub-muted' }, t('autoSwitch')),
            h(Switch, { checked: provider.autoSwitch, disabled: busy, label: t('autoSwitch') + ' · ' + provider.name, onChange: (next) => perform('auto-switch', { provider: provider.id, enabled: next }) }))),
        provider.reason && !provider.accounts.some((account) => account.quotaError === provider.reason) ? h('div', { className: 'fsub-muted' }, provider.reason) : null,
        provider.accounts.length === 0 ? null : h('div', { className: 'fsub-accounts' },
          provider.accounts.map((account) => h(AccountRow, { key: account.accountId, t, provider, account, act: perform, busy }))))))
    }

    function ModelsPanel({ t, useModels, load, toggle }) {
      const snapshot = useModels((value) => value)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      React.useEffect(() => { load() }, [load])
      const title = t('models.title')
      if (!snapshot.data) return h(Fallback, { t, snapshot, load, title })
      const models = snapshot.data
      const flip = (provider, model, enabled) => {
        setBusy(true)
        setError(null)
        toggle(provider, model, enabled).catch((failure) => setError(t('actionFailed', { message: failure.message }))).finally(() => setBusy(false))
      }
      const pools = Object.keys(models.limits)
      return h(Page, { title, right: h('span', { className: 'fsub-muted' }, t('updatedAt', { time: time(models.at) })) },
        models.enforcement === 'recorded-only' ? h('div', { className: 'fsub-card fsub-notice' }, t('enforcementNote')) : null,
        error === null ? null : h('div', { className: 'fsub-card fsub-error' }, error),
        models.providers.map((provider) => h('section', { key: provider.id, className: 'fsub-card' },
          h('div', { className: 'fsub-row' },
            h('div', { className: 'fsub-row-main' },
              h(StateDot, { state: providerDot(provider) }),
              h('strong', { className: 'fsub-provider' }, provider.name),
              h(Tag, { tone: 'quiet' }, t('kind.' + provider.kind)),
              h('span', { className: 'fsub-muted' }, provider.models.length === 0 ? t('noModels') : t('poolModels', { count: provider.models.length })))),
          provider.reason ? h('div', { className: 'fsub-muted' }, provider.reason) : null,
          provider.models.length === 0 ? null : h('div', { className: 'fsub-models' },
            provider.models.map((model) => h('div', { key: model.id, className: 'fsub-row fsub-model' },
              h('div', { className: 'fsub-row-main' },
                h('span', null, model.label),
                model.label === model.id ? null : h('code', { className: 'fsub-muted' }, model.id),
                h(Tag, { tone: model.source === 'catalog' ? 'success' : model.source === 'fallback' ? 'warning' : 'neutral' }, t('src.' + model.source)),
                model.contextWindow ? h('span', { className: 'fsub-muted' }, Math.round(model.contextWindow / 1000) + 'K') : null),
              h(Switch, { checked: model.enabled, disabled: busy, label: t('modelEnabled', { model: model.label }), onChange: (next) => flip(provider.id, model.id, next) })))))),
        pools.length === 0 ? null : h('section', { className: 'fsub-card' },
          h('strong', { className: 'fsub-provider' }, t('pools')),
          pools.map((pool) => h('div', { key: pool, className: 'fsub-row' }, h('span', null, windowLabel(t, { kind: pool.split('@')[0], scope: pool.includes('@') ? pool.slice(pool.indexOf('@') + 1) : '' })), h('span', { className: 'fsub-muted' }, t('poolModels', { count: models.limits[pool].models.length }))))))
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, DICT), 'forge-subscription: locale')
      const t = ctx.locale.bind(NS)
      const inventory = resource('inventory')
      const models = resource('models')

      /** 所有写操作都回带最新盘点：成功就直接换上，失败把错误抛给面板显示。 */
      const run = (action, body) => {
        const request = action === 'refresh-all' ? api('refresh', {})
          : action === 'refresh' ? api('refresh', body)
          : action === 'auto-switch' ? api('providers/auto-switch', body)
          : api('accounts/' + action, body)
        return request.then((result) => {
          if (result && result.inventory) inventory.put(result.inventory)
          else inventory.load()
          return result
        }, (error) => { inventory.load(); throw error })
      }
      const toggle = (provider, model, enabled) => api('models/' + (enabled ? 'enable' : 'disable'), { provider, model })
        .then((result) => { if (result && result.models) models.put(result.models); else models.load() })

      const panel = (key, label, inject, Component, Icon, order) => {
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key, locale: NS, inject }, Component))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
          { name: 'sidebar.panellist', id: key, order, locale: NS, label: () => t(label) },
          ({ size }) => h(Icon, { size }),
        ))
      }
      panel(PANEL.inventory, 'inventory.title', () => ({ load: inventory.load, run, hooks: { inventory: inventory.source } }), InventoryPanel, IconGaugeOutlineRegular, 30)
      panel(PANEL.models, 'models.title', () => ({ load: models.load, toggle, hooks: { models: models.source } }), ModelsPanel, IconLayersOutlineRegular, 31)
    }

    return { name: '@forge/subscription', inject: ['slots', 'locale'], apply }
  },
  meta: () => ({
    stylesheets: {
      'client/index.css': {
        text: () => [
          '.fsub-page{display:flex;flex-direction:column;gap:12px;padding:24px;height:100%;overflow:auto;box-sizing:border-box;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}',
          '.fsub-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}',
          '.fsub-title{font-size:18px;font-weight:600;margin:0}',
          '.fsub-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
          '.fsub-card{display:flex;flex-direction:column;gap:8px;border-radius:var(--dsw-radius-xl);border:.5px solid var(--dsw-alias-settings-card-stroke);background:var(--dsw-alias-settings-card-fill);padding:12px 16px}',
          '.fsub-row{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
          '.fsub-row-main{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}',
          '.fsub-provider{font-size:14px}',
          '.fsub-muted{color:var(--dsw-alias-label-secondary)}',
          '.fsub-warn{color:var(--dsw-alias-state-warn-primary)}',
          '.fsub-error{color:var(--dsw-alias-state-error-primary)}',
          '.fsub-notice{flex-direction:row;align-items:flex-start;justify-content:space-between;gap:12px}',
          '.fsub-error.fsub-card{flex-direction:row;align-items:center;justify-content:space-between;gap:12px}',
          '.fsub-code{display:block;margin:6px 0;padding:6px 8px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;user-select:all;overflow-wrap:anywhere}',
          '.fsub-accounts,.fsub-models{display:flex;flex-direction:column}',
          '.fsub-account{display:flex;flex-direction:column;gap:6px;padding:10px 0;border-top:.5px solid var(--dsw-alias-settings-card-stroke)}',
          '.fsub-account[data-disabled=true]{opacity:.6}',
          '.fsub-model{padding:6px 0;border-top:.5px solid var(--dsw-alias-settings-card-stroke)}',
          '.fsub-windows{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:8px 16px}',
          '.fsub-window{display:flex;flex-direction:column;gap:4px}',
          '.fsub-window-top{display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap}',
          '.fsub-bar{height:4px;border-radius:2px;background:var(--dsw-alias-interactive-bg-active);overflow:hidden}',
          '.fsub-bar-fill{height:100%;border-radius:2px;background:var(--dsw-alias-state-success-primary)}',
          '.fsub-bar-fill[data-level=high]{background:var(--dsw-alias-state-warn-primary)}',
          '.fsub-bar-fill[data-level=full]{background:var(--dsw-alias-state-error-primary)}',
          '.fsub-balances{display:flex;gap:12px;flex-wrap:wrap}',
          '.fsub-balance{font-variant-numeric:tabular-nums}',
          '.fsub-switch{display:flex;align-items:center;gap:8px}',
        ].join(''),
      },
    },
  }),
})
