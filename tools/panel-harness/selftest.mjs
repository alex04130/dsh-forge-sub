// 检查「检查」本身：node tools/panel-harness/selftest.mjs
//
// 把 client/index.js 故意改坏一处（每次一处，各对应一条界面规则），再让 run.mjs 去跑那份改坏的文件，
// 确认它确实报出对应的违规。哪一处改坏了却没被发现，这里就以非零退出——说明那条规则其实没人看着。
// 改坏的文件和它们的大纲都写在 out/_variants/ 下（已被 git 忽略），不碰真正的 client/index.js。
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', '..', 'client', 'index.js'), 'utf8')
const variantsDir = join(here, 'out', '_variants')
mkdirSync(variantsDir, { recursive: true })

/** @type {Array<{ name: string, rule: string, expect: string, from?: string, to?: string, edits?: Array<{ from: string, to: string }> }>} */
const MUTATIONS = [
  {
    name: 'null-as-zero-main', rule: '读不到不等于剩余 0%（主页）', expect: '读不到的窗口写了数字',
    from: 'const value = isNum(row.remainingPercent) ? row.remainingPercent : null', to: 'const value = isNum(row.remainingPercent) ? row.remainingPercent : 0',
  },
  {
    name: 'null-as-zero-detail', rule: '读不到不等于剩余 0%（详情页）', expect: '读不到的额度写了数字',
    from: "const known = isNum(value)\n      const tone = muted && known ? 'unknown' : detailTone(value)", to: "value = isNum(value) ? value : 0\n      const known = true\n      const tone = detailTone(value)",
  },
  {
    name: 'unlisted-action', rule: '只画盘点列出的账号动作', expect: '盘点列的是',
    from: "const actions = ACTION_ORDER.filter((id) => listed.includes(id) && (id !== 'clear-cooldown' || canClearCooldown(account, now)))", to: "const actions = ACTION_ORDER.filter((id) => id !== 'unpin' && id !== 'enable')",
  },
  {
    name: 'unlisted-login-method', rule: '弹窗里只给盘点列出的登录方式', expect: '弹窗里的登录方式是',
    from: 'openDialog({ provider, title, choices: methods },',
    to: "openDialog({ provider, title, choices: [...methods, { id: 'bogus', label: 'X' }] },",
  },
  {
    name: 'linear-animation', rule: '动画一律非线性', expect: 'linear',
    from: 'animation:fsub-spin .8s var(--p-ease) infinite', to: 'animation:fsub-spin .8s linear infinite',
  },
  {
    name: 'default-easing', rule: '过渡要写明曲线', expect: '没有写明非线性曲线',
    from: "'.fsub-root .p-track i{display:block;height:100%;border-radius:inherit;background:var(--p-green);transition:width 420ms var(--p-ease)}'", to: "'.fsub-root .p-track i{display:block;height:100%;border-radius:inherit;background:var(--p-green);transition:width 420ms}'",
  },
  {
    name: 'close-glyph', rule: '不要叉号', expect: '叉号',
    from: "close: '关闭',", to: "close: '✕',",
  },
  {
    name: 'view-details-wording', rule: '不要「查看详情」字样', expect: '查看详情',
    from: "openDetail: '打开 {name} 详情',", to: "openDetail: '查看详情：{name}',",
  },
  {
    name: 'unsafe-url', rule: '链接只许 https 或本机 http', expect: '不允许的地址',
    from: "if (url.protocol === 'https:') return url.href", to: 'if (url.protocol) return url.href',
  },
  {
    name: 'direct-window-open', rule: '先开空白页，校验过再导过去', expect: 'window.open 直接打开了',
    from: "try { tab = window.open('about:blank', '_blank') } catch (_) { tab = null }", to: "try { tab = window.open('https://example.com/', '_blank') } catch (_) { tab = null }",
  },
  {
    name: 'opener-kept', rule: '开出去的标签页不留 opener', expect: '还留着 opener',
    from: 'try { tab.opener = null } catch (_) {', to: 'try { void tab.opener } catch (_) {',
  },
  {
    name: 'escape-closes-everything', rule: 'Esc 只关最上面一层', expect: 'Esc 只关掉编辑框，不离开详情页',
    from: 'escapeStack[escapeStack.length - 1].current()', to: 'for (const layer of [...escapeStack]) layer.current()',
  },
  {
    name: 'code-left-in-field', rule: '贴回的代码提交后清空', expect: '不该还留着贴进来的内容',
    from: "if (code === '' || state.sending) return\n        input.value = ''", to: "if (code === '' || state.sending) return",
  },
  {
    name: 'key-left-in-field', rule: 'key 提交后清空', expect: '不该还留着贴进来的内容',
    from: "// 提交即清空：key 不留在输入框里，也不进任何状态。\n        input.value = ''", to: '',
  },
  {
    name: 'key-logged', rule: '贴进来的东西不进日志', expect: 'console',
    from: "setBusy(true)\n        setError('')\n        service.setKey(", to: "setBusy(true)\n        setError('')\n        console.log('saving key', value)\n        service.setKey(",
  },
  {
    name: 'key-stored', rule: '贴进来的东西不进存储', expect: 'localStorage 只该写浮动小人那一个键',
    from: "setBusy(true)\n        setError('')\n        service.setKey(", to: "setBusy(true)\n        setError('')\n        localStorage.setItem('last-key', value)\n        service.setKey(",
  },
  {
    name: 'error-swallowed', rule: '报错原样显示', expect: '动作失败的原文',
    from: "}, (failure) => settle(messageOf(failure)))", to: "}, () => settle('操作失败，请重试'))",
  },
  {
    name: 'refresh-failures-dropped', rule: '刷新失败不能吞掉', expect: '部分失败',
    from: 'alerts: errors.length > 0 || failures.length > 0 ? { errors, failures } : null', to: 'alerts: errors.length > 0 ? { errors, failures } : null',
  },
  {
    name: 'reason-hidden', rule: '读不到的原因原样显示', expect: '没有原样显示',
    from: "reason === null ? null : h('div', { className: 'fsub-reason' }, reason),\n        balances.length > 0", to: 'balances.length > 0',
  },
  {
    name: 'dot-always-green', rule: '圆点跟着状态走', expect: '圆点应为',
    from: "'data-state': seriesState(series)", to: "'data-state': 'available'",
  },
  {
    name: 'account-dot-always-green', rule: '账号状态点跟着状态走', expect: '状态点应为',
    from: "h('span', { className: 'sbh-dot' + accountDot(account, cooling) })", to: "h('span', { className: 'sbh-dot' })",
  },
  {
    name: 'refresh-no-feedback', rule: '刷新按钮要有反馈', expect: '详情页刷新中',
    from: "onClick: onRefresh, disabled: refreshing, 'aria-busy': refreshing ? 'true' : undefined }, refreshing ? t('refreshing') : t('refresh'))", to: "onClick: onRefresh }, t('refresh'))",
  },
  {
    name: 'float-toggle-stale-copy', rule: '点开关不能盖掉拖动后的位置', expect: '位置还在',
    from: "const toggle = (id) => updateFloat((current) => ({\n        ...current,\n        enabled: current.enabled.includes(id) ? current.enabled.filter((other) => other !== id) : [...current.enabled, id],\n      }))",
    to: "const toggle = (id) => updateFloat(() => ({\n        ...state,\n        enabled: state.enabled.includes(id) ? state.enabled.filter((other) => other !== id) : [...state.enabled, id],\n      }))",
  },
  {
    name: 'cooldown-stuck', rule: '冷却结束后界面自己恢复', expect: '冷却结束后徽标自己消失',
    from: 'const cooling = cooldownEnd !== null && cooldownEnd > now\n      const windows = windowsOf(account)', to: 'const cooling = cooldownEnd !== null\n      const windows = windowsOf(account)',
  },
  {
    name: 'popover-abrupt-close', rule: '关闭要有退场', expect: '06-float-menu',
    from: "presence.mounted ? h('div', { className: 'p-popover'", to: "open ? h('div', { className: 'p-popover'",
  },
  {
    name: 'login-not-cancelled', rule: '关掉登录弹窗要向宿主取消', expect: '取消的请求',
    from: "const closeDialog = () => {\n        if (dialogRef.current && dialogRef.current.mode.kind === 'login') dialogRef.current.mode.session.dispose()", to: 'const closeDialog = () => {',
  },
  {
    name: 'stale-response-applied', rule: '先发后到的回答不采用', expect: '更早发出的回答晚到了',
    from: "if (disposed || !fresh(mine)) return\n          const login = result && result.login", to: "if (disposed) return\n          const login = result && result.login",
  },
  {
    name: 'modal-page-not-inert', rule: '弹窗开着时后面的页面不接收焦点', expect: 'inert',
    from: "inert: dialog !== null ? '' : undefined", to: 'inert: undefined',
  },
  {
    name: 'poll-interval', rule: '每 1.5 秒问一次状态', expect: '1.5 秒后问一次状态',
    from: 'const LOGIN_POLL_MS = 1500', to: 'const LOGIN_POLL_MS = 3000',
  },
  {
    name: 'unscoped-css', rule: '样式都挂在 .fsub-root 下', expect: '没有挂在 .fsub-root 下',
    from: "'.fsub-root .p-hero{display:flex", to: "'.p-hero{display:flex",
  },
  {
    name: 'html-injection', rule: '宿主给的文字不当 HTML 用', expect: 'dangerouslySetInnerHTML',
    from: "h('div', { className: 'fsub-reason' }, reason),\n        balances.length > 0", to: "h('div', { className: 'fsub-reason', dangerouslySetInnerHTML: { __html: reason } }),\n        balances.length > 0",
  },
  {
    name: 'second-panel', rule: '这一轮只有一个面板', expect: '注册的东西不对',
    from: "      ctx.slots.inject('shell.overlay', () =>", to: "      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'forge-subscription-models', locale: NS }, SidebarIcon))\n      ctx.slots.inject('shell.overlay', () =>",
  },
  {
    name: 'missing-english', rule: '两种语言的文案齐全', expect: '英文字典缺这个键',
    from: "        'key.saved': 'Saved',\n", to: '',
  },
  {
    name: 'timer-leak', rule: '卸载后不留定时器', expect: '卸载之后还留着',
    from: 'return () => clearInterval(timer)\n      }, [service])', to: 'return undefined\n      }, [service])',
  },
  // ── 浮动小人 ──
  {
    name: 'float-visible-on-page', rule: '订阅页在前台时浮动小人不画', expect: '订阅页在前台时浮动小人应当不画',
    from: "      if (hidden) return null\n      const all = seriesOf(inventory)", to: '      const all = seriesOf(inventory)',
  },
  {
    name: 'float-enabled-ignored', rule: '画哪些小人只看存储里的开关', expect: '画的小人是',
    from: 'floatState.enabled.map((id) => h(FloatPet, {', to: 'MASCOT_IDS.map((id) => h(FloatPet, {',
  },
  {
    name: 'float-default-position', rule: '没拖过的从右下角往上排，间隔 112', expect: '按存储应在',
    from: 'const PET_GAP = 8', to: 'const PET_GAP = 0',
  },
  {
    name: 'float-drag-threshold', rule: '移动超过 3px 才算拖动', expect: '3px 以内不挪小人',
    from: 'const PET_DRAG_START = 3', to: 'const PET_DRAG_START = 0',
  },
  {
    name: 'float-no-snap', rule: '松手时离边 32px 以内贴边', expect: '贴到左边',
    from: 'if (state.last !== null) onDrop(snapPet(viewport, state.last.x, state.last.y))', to: 'if (state.last !== null) onDrop(state.last)',
  },
  {
    name: 'float-no-mirror', rule: '在左半边水平镜像', expect: '图片的朝向不对',
    from: "style: { transform: 'scaleX(' + (flipped ? -1 : 1) + ')' },", to: "style: { transform: 'scaleX(1)' },",
  },
  {
    name: 'float-open-eyes-while-dragging', rule: '拖动中是闭眼图', expect: '拖动中是闭眼图',
    from: "const file = plain ? thumb : dragging ? 'closed-char-' + id + '.png' : playing", to: 'const file = plain ? thumb : playing',
  },
  {
    name: 'float-click-after-drag', rule: '拖动后紧跟的 click 不算点按', expect: '拖动后紧跟的 click 不打开气泡',
    from: 'if (dragged && event.detail !== 0) return', to: 'void dragged',
  },
  {
    name: 'float-keyboard-click-swallowed', rule: '拖动后没有跟着 click 时，键盘的那一下不被吞掉', expect: '之后键盘按出来的 click 照常打开气泡',
    from: 'if (dragged && event.detail !== 0) return', to: 'if (dragged) return',
  },
  {
    name: 'float-snap-jumps', rule: '松手贴边是滑过去的，不是跳过去', expect: '松手贴边的那一下是滑过去的',
    from: "        setSettling(true)\n        clearSettle()\n", to: '',
  },
  {
    name: 'float-settle-sticks', rule: '滑完摘掉标记（之后位置直接到位）', expect: '滑完摘掉标记',
    from: 'settleTimer.current = setTimeout(() => { settleTimer.current = null; setSettling(false) }, SETTLE_MS)', to: 'void SETTLE_MS',
  },
  {
    name: 'float-position-always-eased', rule: '平时位置直接到位（拖动紧跟指针）', expect: '平时不该给位置加过渡',
    from: "'.fsub-root .sbh-float{position:fixed;z-index:60;width:104px;height:104px;pointer-events:none;", to: "'.fsub-root .sbh-float{position:fixed;z-index:60;width:104px;height:104px;pointer-events:none;transition:left .28s cubic-bezier(.22,.8,.25,1),top .28s cubic-bezier(.22,.8,.25,1);",
  },
  {
    name: 'float-drag-stale-copy', rule: '存位置不能盖掉别处刚写的开关', expect: '别处写进去的开关还在',
    from: '          updateFloat((state) => ({ ...state, pos: { ...state.pos, [id]: point } }))\n          if (hover', to: '          updateFloat(() => ({ ...floatState, pos: { ...floatState.pos, [id]: point } }))\n          if (hover',
  },
  {
    name: 'float-drag-writes-while-moving', rule: '拖动中不写存储，松手才存', expect: '拖动中不写存储',
    from: "        state.last = next\n        setLive(next)", to: "        state.last = next\n        setLive(next)\n        onDrop(next)",
  },
  {
    name: 'float-no-clamp-on-resize', rule: '窗口变小后位置夹回并写回', expect: '夹回后的位置写回存储',
    from: 'if (Object.keys(saved).some((id) => fitted[id].x !== saved[id].x || fitted[id].y !== saved[id].y)) updateFloat((state) => ({ ...state, pos: clamped(state.pos) }))', to: 'void fitted',
  },
  {
    name: 'float-idle-interval', rule: '待机动画每 5–11 秒一轮', expect: '8 秒之前还是缩略图',
    from: 'const IDLE_WAIT_MS = 5000', to: 'const IDLE_WAIT_MS = 2000',
  },
  {
    name: 'float-tooltip', rule: '不要解释性的小字', expect: '提示小字',
    from: "className: 'sbh-pet', src: assetUrl(file), alt: mascot.name, draggable: false,", to: "className: 'sbh-pet', src: assetUrl(file), alt: mascot.name, draggable: false, title: '点一下看额度（可拖动，松手会贴边）',",
  },
  {
    name: 'float-timer-leak', rule: '浮动层卸载 / 隐藏后不留定时器', expect: '卸载之后还留着',
    from: "        wait()\n        return () => clearTimeout(timer)\n      }, [])", to: "        wait()\n        return undefined\n      }, [])",
  },
  // ── 气泡 ──
  {
    name: 'bubble-as-modal', rule: '点浮动小人出来的是气泡，不是弹窗', expect: '浮动层里出现了弹窗',
    from: "'data-side': placement.side, 'data-anchor': placement.anchor,", to: "role: 'dialog', 'aria-modal': 'true', 'data-side': placement.side, 'data-anchor': placement.anchor,",
  },
  {
    name: 'bubble-always-bottom', rule: '小人在上半时气泡与小人顶边对齐', expect: '小人在上半，气泡应与小人顶边对齐',
    from: "const anchor = pos.y + PET / 2 < viewport.height / 2 ? 'top' : 'bottom'", to: "const anchor = 'bottom'",
  },
  {
    name: 'bubble-always-top', rule: '小人在下半时气泡与小人底边对齐', expect: '小人在下半，气泡应与小人底边对齐',
    from: "const anchor = pos.y + PET / 2 < viewport.height / 2 ? 'top' : 'bottom'", to: "const anchor = 'top'",
  },
  {
    name: 'bubble-wrong-side', rule: '气泡放在更宽敞的一侧', expect: '气泡左边在',
    from: "const side = viewport.width - (pos.x + PET) > pos.x ? 'right' : 'left'", to: "const side = 'left'",
  },
  {
    name: 'bubble-not-whole-click', rule: '点整个气泡展开 / 收起', expect: '点汇总区：展开',
    from: '        onClick, onPointerEnter: closing ? undefined : onEnter,', to: '        onPointerEnter: closing ? undefined : onEnter,',
  },
  {
    name: 'bubble-abrupt-close', rule: '气泡收起要有退场', expect: '满五秒开始退场',
    from: 'presence.mounted ? h(Bubble, {', to: 'open ? h(Bubble, {',
  },
  {
    name: 'bubble-linear', rule: '展开 / 收起用非线性动画', expect: 'linear',
    from: 'transition:max-height .42s cubic-bezier(.22,.8,.25,1)}', to: 'transition:max-height .42s linear}',
  },
  {
    name: 'bubble-expand-not-animated', rule: '展开 / 收起要有动画', expect: '展开 / 收起没有过渡',
    from: 'grid-template-rows:0fr;opacity:0;transition:grid-template-rows .42s cubic-bezier(.22,.8,.25,1),opacity .42s cubic-bezier(.22,.8,.25,1)}', to: 'grid-template-rows:0fr;opacity:0}',
  },
  {
    name: 'bubble-fixed-position', rule: '气泡相对它的小人摆放（对齐靠这个成立）', expect: '气泡相对它的小人摆放',
    from: "'.fsub-root .sbh-bubble{position:absolute;", to: "'.fsub-root .sbh-bubble{position:fixed;",
  },
  {
    name: 'bubble-close-delay', rule: '指针离开五秒后收起', expect: '满五秒开始退场',
    from: 'const BUBBLE_MS = 5000', to: 'const BUBBLE_MS = 8000',
  },
  {
    name: 'bubble-closes-while-hovered', rule: '指针还在气泡里不倒数', expect: '指针在气泡里：一直开着',
    from: 'onBubbleEnter: () => { hover.current.bubble = true; disarm() },', to: 'onBubbleEnter: () => {},',
  },
  {
    name: 'bubble-expanded-never-closes', rule: '展开后照样自动收起（原型的缺陷）', expect: '展开着，指针离开满五秒：收起',
    from: 'onPointerLeave: closing ? undefined : onLeave,', to: 'onPointerLeave: closing || expanded ? undefined : onLeave,',
  },
  {
    name: 'bubble-hover-flag-sticks', rule: '上一个气泡的悬停标记不带到下一个（原型的缺陷）', expect: '满五秒照样收起',
    from: "        hover.current.bubble = false\n        if (openId === null) return undefined\n        arm()", to: "        if (openId === null) return undefined\n        arm()",
  },
  {
    name: 'bubble-ignores-outside-click', rule: '点外面收起', expect: '点在外面收起',
    from: 'if (!root.current || !root.current.contains(event.target)) setOpenId(null)', to: 'void event',
  },
  {
    name: 'bubble-ignores-escape', rule: 'Esc 收起', expect: 'Esc 收起气泡',
    from: 'useEscape(openId !== null, () => setOpenId(null))', to: 'useEscape(false, () => setOpenId(null))',
  },
  {
    name: 'escape-not-consumed', rule: '自己处理的 Esc 标成已用掉（不被宿主再算一次）', expect: '收气泡的那次 Esc 标成已用掉',
    from: '|| escapeStack.length === 0 || hostModalOnTop()) return\n      event.preventDefault()', to: '|| escapeStack.length === 0 || hostModalOnTop()) return',
  },
  {
    name: 'escape-ignores-consumed', rule: '别处已经用掉的 Esc 不再处理', expect: '别处已经用掉的 Esc：气泡不跟着收',
    from: 'event.isComposing || event.defaultPrevented || event.ctrlKey', to: 'event.isComposing || event.ctrlKey',
  },
  {
    name: 'escape-over-host-modal', rule: '宿主的弹窗开在上面时 Esc 让给它', expect: '宿主的弹窗开在上面：气泡不动',
    from: 'escapeStack.length === 0 || hostModalOnTop()) return', to: 'escapeStack.length === 0) return',
  },
  {
    name: 'bubble-no-collapse', rule: '再点一次收起', expect: '点账号标题：收起',
    from: 'setExpanded((value) => !value)', to: 'setExpanded(true)',
  },
  {
    name: 'bubble-pet-leave-ignored', rule: '指针离开小人五秒后收起', expect: '离开小人满五秒：收起',
    from: 'onLeave: () => { if (hover.current.pet === id) hover.current.pet = null; if (openRef.current === id) arm() },', to: 'onLeave: () => { if (hover.current.pet === id) hover.current.pet = null },',
  },
  {
    name: 'bubble-fox-blank', rule: '没有供应商的小人写「未接入」', expect: '没有供应商的小人应写「未接入」',
    from: "            ? h('div', { className: 'sbh-bubble-note' }, t('notConnected'))\n            : series.sections.map(", to: '            ? null\n            : series.sections.map(',
  },
  {
    name: 'bubble-aggregate-missing', rule: '气泡上半是这一家的汇总', expect: '汇总画了 0 条',
    from: "        summary.windows.map((window, index) => h(Group, { key: index, t, label: detailLabel(t, window), value: window.remainingPercent, reset: window.resetsAt, now, muted: unconfirmedAggregate(provider, window, now) })),\n        blank && reason === null", to: '        blank && reason === null',
  },
  {
    name: 'bubble-account-rows-missing', rule: '展开后是每个账号自己的额度', expect: '画了 0 条窗口',
    from: '      const windows = windowsOf(account)\n      const balances = accountBalances(account)\n      const reason = text(account.quotaError)\n      const cooldownEnd = timeMs(account.cooldownUntil)\n      const cooling = cooldownEnd !== null && cooldownEnd > now\n      return h(\'article\'', to: '      const windows = []\n      const balances = accountBalances(account)\n      const reason = text(account.quotaError)\n      const cooldownEnd = timeMs(account.cooldownUntil)\n      const cooling = cooldownEnd !== null && cooldownEnd > now\n      return h(\'article\'',
  },
  {
    name: 'bubble-title-overflow', rule: '账号标题行放不下时省略，不撑出气泡', expect: '右侧那几个字应限宽',
    from: "'.fsub-root .p-bubble-account-metrics{flex:none;max-width:calc(100% - 64px);", to: "'.fsub-root .p-bubble-account-metrics{flex:none;",
  },
  {
    name: 'bubble-two-open', rule: '同一时间只开一个气泡', expect: '同时开着',
    from: 'open: openId === id,', to: "open: openId === id || (id === 'gpt' && openId !== null),",
  },
  {
    name: 'bubble-null-as-zero', rule: '读不到不等于剩余 0%（气泡里的账号窗口）', expect: '账号 gpt-null 第 1 条：读不到的窗口写了数字',
    from: "            const value = remainingOf(window)\n            const tone = unconfirmedWindow", to: "            const value = remainingOf(window) === null ? 0 : remainingOf(window)\n            const tone = unconfirmedWindow",
  },
  {
    name: 'bubble-summary-null-as-zero', rule: '读不到不等于剩余 0%（气泡里的汇总）', expect: '气泡 whale 汇总第 3 条：读不到的额度写了数字',
    from: "value: window.remainingPercent, reset: window.resetsAt, now, muted: unconfirmedAggregate(provider, window, now) })),\n        blank && reason === null", to: "value: isNum(window.remainingPercent) ? window.remainingPercent : 0, reset: window.resetsAt, now, muted: unconfirmedAggregate(provider, window, now) })),\n        blank && reason === null",
  },
  {
    name: 'bubble-title-null-as-zero', rule: '读不到不等于 0%（气泡里账号标题行）', expect: '标题行写了',
    from: 'const known = windows.filter((window) => remainingOf(window) !== null).slice(0, 2)', to: 'const known = windows.slice(0, 2).map((window) => ({ ...window, remainingPercent: remainingOf(window) === null ? 0 : remainingOf(window) }))',
  },
  {
    name: 'bubble-reason-hidden', rule: '气泡里读不到的原因原样显示', expect: '账号 gpt-null：没有原样显示原因',
    from: "          reason === null ? null : h('div', { className: 'fsub-reason' }, reason),\n          balances.length > 0 ? h('div', { className: 'p-bubble-money-row' }", to: "          balances.length > 0 ? h('div', { className: 'p-bubble-money-row' }",
  },
  {
    name: 'bubble-load-error-swallowed', rule: '气泡里读取失败的原文不吞掉', expect: '读取失败的原文写在气泡最上面',
    from: "loadError === null ? null : h('div', { className: 'sbh-err', role: 'alert' }, loadError),\n        inventory === null", to: 'null,\n        inventory === null',
  },
  {
    name: 'bubble-whale-without-attributed', rule: 'DeepSeek 的气泡也列出归到它名下那家的账号', expect: '气泡 whale：账号行是',
    from: 'const rows = series.sections.flatMap(', to: 'const rows = (series.provider === null ? [] : [series.provider]).flatMap(',
  },
  {
    name: 'bubble-extra-button', rule: '气泡里没有操作按钮', expect: '气泡里有多余的按钮',
    from: "expandable ? h('div', {\n        className: 'p-bubble-accounts', ref: accountList,", to: "h('button', { type: 'button', className: 'sbh-mini' }, t('refresh')),\n      expandable ? h('div', {\n        className: 'p-bubble-accounts', ref: accountList,",
  },
  {
    name: 'bubble-no-load', rule: '打开气泡时读一次盘点', expect: '打开气泡时读一次盘点',
    from: "        followUps.current = 0\n        service.load()\n      }, [openId, service])", to: "        followUps.current = 0\n      }, [openId, service])",
  },
  // ── 评审提出、已修好的问题：各改坏回去一处 ──
  {
    name: 'primary-hover-washed-out', rule: '主按钮悬停仍是墨色底', expect: '主按钮悬停时底色是',
    from: '\'.fsub-root .sbh-btn.p-action-primary:hover:not(:disabled){background:var(--p-ink);opacity:.85}\',', to: '\'.fsub-root .sbh-btn.p-action-primary:hover:not(:disabled){opacity:.85}\',',
  },
  {
    name: 'row-input-full-basis', rule: '一行里的输入框不把按钮挤窄', expect: '一行里的输入框弹性基准是',
    from: '          \'.fsub-root .sbh-flow-row:not(.fsub-stack)>.sbh-input,.fsub-root .fsub-rename>.sbh-input{flex:1 1 0%}\',\n', to: '',
  },
  {
    name: 'row-button-shrinks', rule: '一行里的按钮不折行', expect: '一行里的按钮会被压窄',
    from: '          \'.fsub-root .sbh-flow-row>button,.fsub-root .fsub-rename>button{flex:none;white-space:nowrap}\',\n', to: '',
  },
  {
    name: 'stack-row-centered', rule: '链接 / 设备码那一行竖排拉满', expect: '链接 / 设备码那一行应是竖排',
    from: '\'.fsub-root .sbh-flow-row.fsub-stack{flex-direction:column;align-items:stretch;gap:6px}\',', to: '\'.fsub-root .sbh-flow-row.fsub-stack{flex-direction:column}\',',
  },
  {
    name: 'bubble-money-no-sign', rule: '气泡里的余额带 $ / ¥', expect: '余额写成了',
    from: 'h(\'span\', { className: \'amt\' }, moneyWithSign(entry.amount, entry.unit))', to: 'h(\'span\', { className: \'amt\' }, money(entry.amount))',
  },
  {
    name: 'bubble-zero-not-muted', rule: '气泡里为零的余额变淡', expect: '为零应变淡',
    from: '\'sbh-money\' + (entry.amount > 0 ? \'\' : \' muted\')', to: '\'sbh-money\'',
  },
  {
    name: 'title-letter-spacing', rule: '详情页与弹窗标题字距 -.5px', expect: '标题字距是',
    from: 'line-height:26px;margin:0;font-weight:600;letter-spacing:-.5px}', to: 'line-height:26px;margin:0;font-weight:600}',
  },
  {
    name: 'toolbar-label-margin', rule: '工具条小标题底边距照原型', expect: '工具条小标题的底边距',
    from: '          \'.fsub-root .sbh-section{display:flex;', to: '          \'.fsub-root .p-quota-toolbar h2.p-total-label{margin:0}\',\n          \'.fsub-root .sbh-section{display:flex;',
  },
  {
    name: 'action-order', rule: '账号动作照原型的先后', expect: '动作画的是',
    from: 'const ACTION_ORDER = [\'refresh\', \'enable\', \'disable\', \'pin\', \'unpin\', \'rename\', \'relogin\', \'set-key\', \'clear-cooldown\', \'remove\']', to: 'const ACTION_ORDER = [\'refresh\', \'pin\', \'unpin\', \'enable\', \'disable\', \'rename\', \'relogin\', \'set-key\', \'clear-cooldown\', \'remove\']',
  },
  {
    name: 'add-without-canadd', rule: '加不了账号就没有加账号的按钮', expect: '工具条上应有 0 个加账号的按钮',
    from: 'const methods = provider.login && provider.login.canAdd === true ? methodsOf(provider) : []\n      const headline', to: 'const methods = methodsOf(provider)\n      const headline',
  },
  {
    name: 'spinner-with-error', rule: '有错误摆着时不转圈', expect: '有错误摆着或已经结束却还在转圈',
    from: 'ended || troubled ? null : h(\'span\', { className: \'sbh-spinner\' })', to: 'ended ? null : h(\'span\', { className: \'sbh-spinner\' })',
  },
  {
    name: 'drag-closes-bubble', rule: '拖动小人不关气泡', expect: '拖着开着气泡的小人：气泡不收',
    from: 'onDragStart: () => { if (openRef.current === id) { hover.current.dragging = true; disarm() } },', to: 'onDragStart: () => { if (openRef.current === id) setOpenId(null) },',
  },
  {
    name: 'bubble-inherits-panel-lines', rule: '气泡不继承面板的字号行高', expect: '气泡继承了',
    from: '--p-hero-height:292px;color:var(--p-ink)}\'', to: '--p-hero-height:292px;color:var(--p-ink);font-size:var(--p-text);line-height:1.5}\'',
  },
  {
    name: 'notice-above-toolbar', rule: '登录成功写在工具条下面', expect: '登录成功的提示没有紧跟在工具条下面',
    from: '      return h(React.Fragment, null,\n        h(\'div\', { className: \'p-quota-toolbar\', \'data-provider\': provider.id },', to: '      return h(React.Fragment, null,\n        notice !== null && notice.provider === provider.id ? h(\'div\', { className: \'sbh-login-notice\' }, notice.text) : null,\n        h(\'div\', { className: \'p-quota-toolbar\', \'data-provider\': provider.id },',
  },
  {
    name: 'not-connected-grey', rule: '「未接入」是正常色', expect: '「未接入」应是正常色',
    from: 'return { kind: \'none\', value: t(\'notConnected\'), tone: \'normal\', reason: null }', to: 'return { kind: \'none\', value: t(\'notConnected\'), tone: \'unknown\', reason: null }',
  },
  {
    name: 'action-error-lost-on-leave', rule: '离开详情页时动作的失败不丢', expect: '失败原文写在主页上',
    from: 'const settle = (error) => setAccount(key, error === \'\' ? null : { ...target, pending: null, error, unseen: !mounted.has(key) })', to: 'const settle = (error) => setAccount(key, error === \'\' || !mounted.has(key) ? null : { ...target, pending: null, error, unseen: false })',
  },
  {
    name: 'stale-looks-fresh', rule: '旧读数、要重新登录在主页上标出来', expect: '旧读数 / 要重新登录的提醒画了',
    from: 'flagsOf(t, provider).map((flag, index) => h(\'span\', { className: \'p-summary-sub\', \'data-tone\': \'warn\', key: \'flag\' + index }, flag)),', to: 'null,',
  },
  {
    name: 'bubble-stale-unbadged', rule: '气泡里旧读数带徽章', expect: '枚警示徽章',
    from: '          account.quotaSource === \'stale\' ? h(\'span\', { className: \'sbh-badge warn\' }, isNum(account.ageMs) ? t(\'badge.stale\', { age: ago(t, account.ageMs) }) : t(\'badge.staleUnknown\')) : null,\n          h(\'span\', { className: \'p-bubble-account-metrics\' }', to: '          h(\'span\', { className: \'p-bubble-account-metrics\' }',
  },
  {
    name: 'unconfirmed-as-danger', rule: '没法确认的用尽不标红', expect: '色调应为 unknown',
    from: 'const unconfirmed = (account) => account.state !== \'blocked\' && account.quotaErrorCode === \'stale-exhausted\'', to: 'const unconfirmed = () => false',
  },
  {
    name: 'clear-cooldown-stuck', rule: '冷却到点后「清除冷却」收起', expect: '冷却结束后「清除冷却」也跟着收起',
    from: 'listed.includes(id) && (id !== \'clear-cooldown\' || canClearCooldown(account, now))', to: 'listed.includes(id)',
  },
  {
    name: 'raw-window-kind', rule: '没认出来的窗口写「其他窗口」', expect: '宿主没认出来的窗口写「其他窗口」',
    from: 'WINDOW_KINDS.includes(window.kind) ? t(\'window.\' + window.kind) : t(\'window.other\'))', to: 'WINDOW_KINDS.includes(window.kind) ? t(\'window.\' + window.kind) : text(window.kind) || t(\'window.other\'))',
  },
  {
    name: 'disabled-as-unknown', rule: '账号全停用写「已停用」', expect: '账号全停用的汇总卡',
    from: 'if (accounts.every((account) => account.enabled === false)) return { kind: \'disabled\',', to: 'if (false) return { kind: \'disabled\',',
  },
  {
    name: 'blank-hero', rule: '大卡不空着', expect: '什么都没写（空卡）',
    from: 'blank ? h(\'div\', { className: \'p-empty fsub-headline\', \'data-tone\': headline.tone }, headline.value) : null,', to: 'null,',
  },
  {
    name: 'rename-abrupt-close', rule: '重命名编辑框收起有退场', expect: 'Esc 之后编辑框在退场',
    from: 'editor.mounted\n            ? h(\'span\', { className: \'fsub-rename\'', to: 'editing\n            ? h(\'span\', { className: \'fsub-rename\'',
  },
  {
    name: 'escape-repeat', rule: '按住 Esc 的自动重复不往下关', expect: '按住 Esc 不放：只关了弹窗',
    from: '      if (event.repeat) return\n      escapeStack', to: '      escapeStack',
  },
  {
    name: 'escape-modifiers', rule: 'Ctrl / Alt / Meta + Esc 不归本插件管', expect: '+ Esc 不归本插件管',
    from: 'event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey\n', to: 'event.defaultPrevented\n',
  },
  {
    name: 'ended-login-opens-tab', rule: '已经结束的登录不把人带去登录页', expect: '第一次回答就已经结束，不把人带去登录页',
    from: 'if (LOGIN_ENDED.includes(login.state) || (url === null && text(login.url) !== null)) dropTab()', to: 'if (url === null && text(login.url) !== null) dropTab()',
  },
  {
    name: 'bad-status-stalls', rule: '问状态的回答不像登录时写明并接着问', expect: '问状态的回答不像登录：写明',
    from: 'else { patch({ error: options.badReply }); schedule() }', to: 'else return',
  },
  {
    name: 'refresh-stops-at-first', rule: '每家各自刷新，一家失败不耽误别家', expect: '第一家失败不耽误第二家',
    from: 'Promise.all(jobs.map((job) =>', to: 'Promise.all(jobs.slice(0, 1).map((job) =>',
  },
  {
    name: 'detached-still-pending', rule: '宿主忘了这次登录按失败算', expect: '宿主那边已经没有这次登录：按失败算',
    from: 'const phase = state.detached ? \'failed\' : login !== null ? login.state : \'starting\'', to: 'const phase = login !== null ? login.state : state.detached ? \'failed\' : \'starting\'',
  },
  {
    name: 'inert-in-effect', rule: '弹窗关掉后焦点回到打开它的按钮', expect: '弹窗关掉：焦点回到「新登录」',
    edits: [{ from: 'h(\'div\', { className: \'fsub-scroll\', ref: scroller, inert: dialog !== null ? \'\' : undefined },', to: 'h(\'div\', { className: \'fsub-scroll\', ref: scroller },' }, { from: '      const view = lingering.value\n', to: '      useEffect(() => { if (scroller.current) scroller.current.toggleAttribute(\'inert\', dialog !== null) }, [dialog])\n      const view = lingering.value\n' }],
  },
  {
    name: 'detail-focus-dropped', rule: '整页切换后焦点不落空', expect: '键盘打开详情页：焦点落在「‹ 返回」上',
    from: 'useEffect(() => { if (backButton.current) backButton.current.focus({ preventScroll: true }) }, [])', to: 'void backButton',
  },
  {
    name: 'modal-not-a-layer', rule: '弹窗挂在宿主的弹窗层上（Tab 不出弹窗）', expect: '弹窗挂在宿主的弹窗层上',
    from: 'const useModalLayer = primitives && typeof primitives.useModalLayer === \'function\' ? primitives.useModalLayer : null', to: 'const useModalLayer = null',
  },
  {
    name: 'two-poll-chains', rule: '任何时候只排一次问状态', expect: '只排着一次问状态',
    from: '      const schedule = () => {\n        stop()\n', to: '      const schedule = () => {\n',
  },
  {
    name: 'cancel-failure-dropped', rule: '离开面板后取消失败的原文不丢', expect: '回到面板：取消失败的原文在主页上',
    from: 'report: (message) => activity.alert(message)', to: 'report: () => {}',
  },
  {
    name: 'bad-write-reply-kept', rule: '写操作带回的不像盘点就重读', expect: '带回的不像盘点：随即重读',
    from: 'const adopt = (data) => { if (!(data && inventory.put(data))) inventory.load() }', to: 'const adopt = (data) => { if (data) inventory.put(data); else inventory.load() }',
  },
  {
    name: 'released-button-still-drags', rule: '主键松开后的移动不拖小人', expect: '主键已经松开的移动',
    from: '        if (typeof event.buttons === \'number\' && (event.buttons & 1) === 0) { onInterrupted(); return }\n', to: '',
  },
  {
    name: 'lost-capture-ignored', rule: '丢了指针捕获就结束拖动', expect: '丢了指针捕获',
    from: ' onLostPointerCapture: onInterrupted,', to: '',
  },
  {
    name: 'float-memory-sticks', rule: '别的标签页写成功后以存储为准', expect: '别的标签页改了开关：这边跟着变',
    from: '          floatMemory = null\n          sync()', to: '          sync()',
  },
  {
    name: 'reason-for-not-connected', rule: '还没有账号只写「未接入」', expect: '还没有账号，却写了原因',
    from: 'if (headline.kind === \'none\' && blank) return h(\'div\', { className: \'p-empty\' }, headline.value)', to: 'if (headline.kind === \'none\' && blank) return h(React.Fragment, null, h(\'div\', { className: \'p-empty\' }, headline.value), h(\'div\', { className: \'fsub-reason\' }, text(provider.reason)))',
  },
]

const print = (line) => process.stdout.write(line + '\n')
let survived = 0
for (const mutation of MUTATIONS) {
  const edits = mutation.edits ?? [{ from: mutation.from, to: mutation.to }]
  const missing = edits.filter((edit) => source.split(edit.from).length !== 2)
  if (missing.length > 0) {
    survived += 1
    print('过时  ' + mutation.name + '：源码里找不到（或不止一处）要改的那一段（client 改过了，这条自检要跟着改）')
    continue
  }
  const file = join(variantsDir, mutation.name + '.js')
  writeFileSync(file, edits.reduce((text, edit) => text.replace(edit.from, edit.to), source))
  const run = spawnSync(process.execPath, [join(here, 'run.mjs')], { env: { ...process.env, PANEL_CLIENT: file, PANEL_VARIANT: mutation.name }, encoding: 'utf8' })
  const caught = run.status !== 0 && (run.stdout + run.stderr).includes(mutation.expect)
  if (!caught) survived += 1
  print((caught ? '发现  ' : '漏过  ') + mutation.name + '：' + mutation.rule + (caught ? '' : '（退出码 ' + run.status + '，输出里没有「' + mutation.expect + '」）'))
}
print('')
print('改坏 ' + MUTATIONS.length + ' 处，发现 ' + (MUTATIONS.length - survived) + ' 处，漏过 ' + survived + ' 处。')
process.exit(survived === 0 ? 0 : 1)
