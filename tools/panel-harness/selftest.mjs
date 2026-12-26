// 检查「检查」本身：node tools/panel-harness/selftest.mjs
//
// 把 client/index.js 故意改坏一处（每次一处，各对应一条界面规则），再让 run.mjs 去跑那份改坏的文件，
// 确认它确实报出对应的违规。哪一处改坏了却没被发现，这里就以非零退出——说明那条规则其实没人看着。
// 改坏的文件和它们的大纲都写在 out/_variants/ 下（已被 git 忽略），不碰真正的 client/index.js。
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { availableParallelism } from 'node:os'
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
    from: "const known = isNum(value)\n      const tone = detailTone(value)", to: "value = isNum(value) ? value : 0\n      const known = true\n      const tone = detailTone(value)",
  },
  {
    name: 'unlisted-action', rule: '只画盘点列出的账号动作', expect: '盘点列的是',
    from: "const actions = ACTION_ORDER.filter((id) => listed.includes(id) && (id !== 'clear-cooldown' || canClearCooldown(account, now)))", to: "const actions = ACTION_ORDER.filter((id) => id !== 'unpin' && id !== 'enable')",
  },
  {
    name: 'unlisted-login-method', rule: '工具条上只给盘点列出的登录方式', expect: '工具条上应有',
    from: 'methods.map((method, index) => h(\'button\', {',
    to: "[...methods, { id: 'bogus', kind: 'oauth' }].map((method, index) => h('button', {",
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
    from: "if (value === '' || sending) return\n        element.value = ''", to: "if (value === '' || sending) return",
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
    from: 'alerts: errors.length > 0 || failures.length > 0 ? { errors, failures, notes: [] } : null', to: 'alerts: errors.length > 0 ? { errors, failures, notes: [] } : null',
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
    from: "inert: dialog !== null ? 'inert' : undefined", to: 'inert: undefined',
  },
  {
    // React 19（DSH 0.3）把空字符串当 false，不写出属性；React 18 写出。两版都写出的是非空字符串。
    name: 'modal-page-inert-empty-string', rule: 'inert 的写法两版 React 都写出属性', expect: 'inert',
    from: "inert: dialog !== null ? 'inert' : undefined", to: "inert: dialog !== null ? '' : undefined",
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
    name: 'shared-note-missing', rule: '同一份额度画在两处时写明', expect: '「同一份额度」应写',
    from: 'return others.length === 0 ? null : t(', to: 'return others.length >= 0 ? null : t(',
  },
  {
    name: 'mapping-single-mascot', rule: '一家可以归到几个小人名下', expect: '汇总卡的顺序 / 数量不对',
    from: '(Array.isArray(provider.attributedMascots) ? provider.attributedMascots :', to: '(Array.isArray(provider.attributedMascots) ? provider.attributedMascots.slice(0, 1) :',
  },
  {
    name: 'own-missing-headline', rule: '名下有额度的小人不写「未接入」', expect: '名下有账号，却写着「未接入」',
    from: 'isBare(provider) && extras.some((entry) => !isBare(entry)) ? extras : sections', to: 'false ? extras : sections',
  },
  {
    name: 'detail-not-following-notice', rule: '存好 key 之后详情页跟到新的小人', expect: '详情页跟到 OpenCode 的新小人',
    from: 'notice !== null && !ids.includes(notice.provider) ? notice.provider', to: 'false ? notice.provider',
  },
  {
    name: 'detail-not-following-empty', rule: '移除最后一把 key 之后详情页跟到新的小人', expect: '移除最后一把：跟到鲸鱼',
    from: 'before.ids.find((id) => !ids.includes(id)) : undefined', to: 'undefined : undefined',
  },
  {
    name: 'lent-dot-grey', rule: '没有自己供应商的小人，圆点跟着归来的那一家', expect: '圆点应为',
    from: 'const state = series.main === null ? null : series.main.state', to: 'const state = series.provider === null ? null : series.provider.state',
  },
  {
    name: 'bubble-aggregate-missing', rule: '气泡上半是这一家的汇总', expect: '汇总画了 0 条',
    from: "        summary.windows.map((window, index) => h(Group, { key: index, t, label: detailLabel(t, window), value: window.remainingPercent, reset: window.resetsAt, now })),\n        blank && reason === null", to: '        blank && reason === null',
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
    from: "            const value = remainingOf(window)\n            const tone = toneOf(value)", to: "            const value = remainingOf(window) === null ? 0 : remainingOf(window)\n            const tone = toneOf(value)",
  },
  {
    name: 'bubble-summary-null-as-zero', rule: '读不到不等于剩余 0%（气泡里的汇总）', expect: '气泡 whale 汇总第 3 条（opencode）：读不到的额度写了数字',
    from: "value: window.remainingPercent, reset: window.resetsAt, now })),\n        blank && reason === null", to: "value: isNum(window.remainingPercent) ? window.remainingPercent : 0, reset: window.resetsAt, now })),\n        blank && reason === null",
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
    name: 'stale-looks-fresh', rule: '读数旧了、要重新登录在主页上标出来', expect: '读数旧了的提醒画了',
    from: 'flagsOf(t, provider).map((flag, index) => h(\'span\', { className: \'p-summary-sub\', \'data-tone\': flag.tone, key: \'flag\' + index }, flag.text)),', to: 'null,',
  },
  {
    name: 'bubble-stale-unbadged', rule: '气泡里读数旧了带徽章', expect: '枚警示徽章',
    from: '          account.quotaSource === \'stale\' ? h(\'span\', { className: \'sbh-badge warn\' }, isNum(account.ageMs) ? ago(t, account.ageMs) : t(\'badge.staleUnknown\')) : null,\n          h(\'span\', { className: \'p-bubble-account-metrics\' }', to: '          h(\'span\', { className: \'p-bubble-account-metrics\' }',
  },
  // ── 0% 一律红（owner-decisions 2026-11-26 第二轮）：把以前「过期的 0% 画灰」的做法各放回一处 ──
  {
    name: 'stale-zero-grey-main', rule: '主页的 0% 一律红', expect: '色调应为 danger',
    from: '      const value = isNum(row.remainingPercent) ? row.remainingPercent : null\n      const tone = toneOf(value)', to: '      const value = isNum(row.remainingPercent) ? row.remainingPercent : null\n      const tone = value === 0 ? \'unknown\' : toneOf(value)',
  },
  {
    name: 'stale-zero-grey-detail', rule: '详情页与气泡上半的 0% 一律红', expect: '色调应为 danger',
    from: '      const known = isNum(value)\n      const tone = detailTone(value)', to: '      const known = isNum(value)\n      const tone = value === 0 ? \'unknown\' : detailTone(value)',
  },
  {
    name: 'stale-zero-grey-summary', rule: '汇总卡的 0% 一律红', expect: '色调应为 danger，实际 unknown',
    from: '        tone = toneOf(head.remainingPercent)', to: '        tone = head.remainingPercent === 0 ? \'unknown\' : toneOf(head.remainingPercent)',
  },
  {
    name: 'stale-zero-grey-bubble', rule: '气泡里账号窗口的 0% 一律红', expect: '色调应为 danger',
    from: '            const value = remainingOf(window)\n            const tone = toneOf(value)', to: '            const value = remainingOf(window)\n            const tone = value === 0 ? \'unknown\' : toneOf(value)',
  },
  {
    name: 'grey-fill-css', rule: '样式表里没有灰色的填充', expect: '条的填充有一条灰色的规则',
    from: '          \'.fsub-root .p-track i[data-tone=danger]{background:var(--p-danger)}\',\n', to: '          \'.fsub-root .p-track i[data-tone=danger]{background:var(--p-danger)}\',\n          \'.fsub-root .p-track i[data-tone=unknown]{background:var(--dsw-alias-label-tertiary)}\',\n',
  },
  {
    name: 'zero-fill-not-red', rule: '用尽的条真是红的', expect: '用尽 / 偏低的条不是红色',
    from: '          \'.fsub-root .p-track i[data-tone=danger]{background:var(--p-danger)}\',\n', to: '',
  },
  // ── 一种登录方式一个按钮 ──
  {
    name: 'single-login-button', rule: '一种方式一个按钮', expect: '工具条上应有',
    from: 'methods.map((method, index) => h(\'button\', {', to: 'methods.slice(0, 1).map((method, index) => h(\'button\', {',
  },
  {
    name: 'all-buttons-primary', rule: '只有第一个是主按钮', expect: '只有第一个登录按钮是主按钮',
    from: 'className: \'sbh-btn\' + (index === 0 ? \' p-action-primary\' : \'\'),', to: 'className: \'sbh-btn p-action-primary\',',
  },
  {
    name: 'button-label-from-host', rule: '按钮按种类称呼（不用宿主的 label）', expect: '登录按钮应按种类写',
    from: 'const label = kind === null ? text(method.label) || method.id : t(\'login.kind.\' + kind)', to: 'const label = text(method.label) || method.id',
  },
  {
    name: 'experimental-unmarked', rule: '实验性的方式标出来', expect: '是实验性的，没有标出来',
    from: 'return method.experimental === true ? t(\'login.experimental\', { label }) : label', to: 'return label',
  },
  {
    name: 'new-login-wording', rule: '「新登录」不再出现', expect: '用户改掉了的说法',
    from: "'login.kind.oauth': 'OAuth 登录',", to: "'login.kind.oauth': '新登录',",
  },
  {
    name: 'method-switch-back', rule: '弹窗里没有切换方式的地方', expect: '弹窗里不该有切换登录方式的地方',
    from: '      mode.kind === \'login\'\n        ? h(LoginBody,', to: '      h(\'div\', { className: \'sbh-seg\', role: \'group\' }, methodsOf(dialog.provider).map((method) => h(\'button\', { key: method.id, type: \'button\', \'data-method\': method.id, \'aria-pressed\': false }, methodName(t, method)))),\n      mode.kind === \'login\'\n        ? h(LoginBody,',
  },
  {
    name: 'add-opens-first-method', rule: '每个按钮开的是它自己那一种', expect: '直接按设备码发起',
    from: 'onClick: () => onAdd(provider, method),', to: 'onClick: () => onAdd(provider, methods[0]),',
  },
  {
    name: 'relogin-first-method', rule: '重新登录沿用账号原来的方式', expect: '重新登录沿用',
    from: 'relogin: () => onRelogin(provider, reloginMethod, account),', to: 'relogin: () => onRelogin(provider, flows[0] || null, account),',
  },
  {
    name: 'toolbar-buttons-squeeze', rule: '工具条上的按钮不收缩、不折行', expect: '工具条上的登录按钮会被压窄',
    from: '          \'.fsub-root .p-quota-actions>.sbh-btn{flex:none;white-space:nowrap}\',\n', to: '',
  },
  // ── 贴回回调地址 ──
  {
    name: 'callback-row-missing', rule: '浏览器方式可以贴回回调地址', expect: '有贴回地址的那一行',
    from: 'acceptsCallback ? h(PasteRow, {', to: 'false ? h(PasteRow, {',
  },
  {
    name: 'callback-sent-as-code', rule: '回调地址按 callbackUrl 交给宿主', expect: '字段是 callbackUrl',
    from: 'relay: (callbackUrl) => send({ callbackUrl }),', to: 'relay: (callbackUrl) => send({ code: callbackUrl }),',
  },
  {
    name: 'callback-refusal-hidden', rule: '宿主拒绝贴回时原话写在输入框下面', expect: '宿主拒绝的原话',
    from: "        state.submitError === '' ? null : h('div', { className: 'sbh-err', role: 'alert' }, state.submitError),\n", to: '',
  },
  {
    name: 'callback-row-while-verifying', rule: '转交期间不能再贴', expect: '却有贴代码的输入框',
    from: "const acceptsCallback = !ended && login !== null && login.acceptsCallback === true && phase === 'pending'", to: 'const acceptsCallback = !ended && login !== null && login.acceptsCallback === true',
  },
  {
    name: 'callback-placeholder-missing', rule: '贴回的输入框说明要贴什么', expect: '贴回的输入框没有占位文字',
    from: "placeholder: t('login.callbackPlaceholder'),", to: "placeholder: '',",
  },
  // ── 提醒：「重新登录」红字；读数旧了只写「N 前」 ──
  {
    name: 'relogin-flag-warn', rule: '主页的「重新登录」是红字', expect: '要重新登录的红字提醒画了',
    from: "state: t(loginBadge(account)) }), tone: 'danger' })", to: "state: t(loginBadge(account)) }), tone: 'warn' })",
  },
  {
    name: 'relogin-old-wording', rule: '写「重新登录」，不是「需重新登录」', expect: '没有红字写出',
    from: "'badge.needsLogin': '重新登录',", to: "'badge.needsLogin': '需重新登录',",
  },
  {
    name: 'stale-old-wording', rule: '读数旧了只写多久之前', expect: '读数旧了的提醒应只写多久之前',
    from: "flags.push({ text: Number.isNaN(age) ? t('badge.staleUnknown') : ago(t, age), tone: 'warn' })", to: "flags.push({ text: Number.isNaN(age) ? t('badge.staleUnknown') : '旧读数 · ' + ago(t, age), tone: 'warn' })",
  },
  {
    name: 'relogin-badge-warn', rule: '账号卡上「重新登录」是红色徽章', expect: '账号 cl-expired：红色徽章是',
    from: "account.needsLogin === true ? badge('login', 'danger', t(loginBadge(account))) : null,", to: "account.needsLogin === true ? badge('login', 'warn', t(loginBadge(account))) : null,",
  },
  {
    name: 'bubble-relogin-warn', rule: '气泡里「重新登录」是红色徽章', expect: '气泡 xiaoke 账号 cl-expired：红色徽章是',
    from: "account.needsLogin === true ? h('span', { className: 'sbh-badge danger' }, t(loginBadge(account))) : null,", to: "account.needsLogin === true ? h('span', { className: 'sbh-badge warn' }, t(loginBadge(account))) : null,",
  },
  {
    name: 'danger-badge-css-missing', rule: '红色徽章的字是红的', expect: '红色徽章的字不是红的',
    from: "          '.fsub-root .sbh-badge.danger{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}',\n", to: '',
  },
  // ── 余额的写法、还没读过的读数 ──
  {
    name: 'split-missing', rule: '账号卡写出充值 · 赠金', expect: '的充值 / 赠金应写出',
    from: 'const lines = balances.map((entry) => (t === undefined ? null : splitText(t, entry)))', to: 'const lines = balances.map(() => null)',
  },
  {
    name: 'no-reading-not-followed', rule: '还没读过的读数几秒后再取', expect: '三秒后再取一次盘点',
    from: "&& ((account.quotaSource === 'stale' && text(account.quotaError) === null) || account.quotaErrorCode === 'no-reading')))", to: "&& account.quotaSource === 'stale' && text(account.quotaError) === null))",
  },
  {
    name: 'negative-money-sign', rule: '负数的金额负号在符号前', expect: '余额写成了',
    from: "(amount < 0 ? '-' : '') + (unit === 'USD' ? '$' : unit === 'CNY' ? '¥' : '') + Math.abs(amount).toFixed(2)", to: "(unit === 'USD' ? '$' : unit === 'CNY' ? '¥' : '') + amount.toFixed(2)",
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
    name: 'inert-in-effect', rule: '弹窗关掉后焦点回到打开它的按钮', expect: '弹窗关掉：焦点回到打开它的那个按钮',
    edits: [{ from: 'h(\'div\', { className: \'fsub-scroll\', ref: scroller, inert: dialog !== null ? \'inert\' : undefined },', to: 'h(\'div\', { className: \'fsub-scroll\', ref: scroller },' }, { from: '      const back = () => { setDetail(null); setNotice(null) }\n', to: '      useEffect(() => { if (scroller.current) scroller.current.toggleAttribute(\'inert\', dialog !== null) }, [dialog])\n      const back = () => { setDetail(null); setNotice(null) }\n' }],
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
    name: 'bubble-window-zero-not-red', rule: '气泡里展开的账号：0% 的字是红的', expect: '标成用尽 / 偏低的字不是红的',
    from: "          '.fsub-root .p-bubble-window [data-tone=danger],.fsub-root .p-bubble-account-metrics [data-tone=danger]{color:var(--dsw-alias-state-error-primary)}',\n", to: '',
  },
  {
    name: 'bubble-window-low-not-warn', rule: '气泡里展开的账号：偏低的字是警示色', expect: '标成警示的字不是警示色',
    from: "          '.fsub-root .p-bubble-window [data-tone=warn],.fsub-root .p-bubble-account-metrics [data-tone=warn]{color:var(--dsw-alias-state-warn-primary)}',\n", to: '',
  },
  {
    name: 'callback-row-always', rule: '贴回地址那一行只在宿主说接受时出现', expect: '不接受贴回地址的登录：没有贴回地址那一行',
    from: "login.acceptsCallback === true && phase === 'pending'", to: "phase === 'pending' && login.needsCode !== true && text(login.userCode) === null",
  },
  {
    name: 'stale-under-a-minute', rule: '读数旧了的提醒至少写「1 分钟前」', expect: '读数旧了的提醒应只写多久之前',
    from: "      const minutes = Math.max(1, Math.floor(ms / 60000))\n      if (minutes < 60)", to: "      const minutes = Math.floor(ms / 60000)\n      if (minutes < 1) return t('ago.minute', { n: 0 })\n      if (minutes < 60)",
  },
  {
    name: 'money-host-order', rule: '汇总的余额照原型：金额最大的正数排第一', expect: '大字应为',
    from: '      return primary === null ? list : [primary, ...list.filter((entry) => entry !== primary)]\n    }\n\n    function aggregateOf', to: '      return list\n    }\n\n    function aggregateOf',
  },
  {
    name: 'account-money-host-order', rule: '账号卡的余额照原型：金额最大的正数排第一', expect: '余额第 1 笔应为',
    from: '      return moneyRows(Object.keys(raw).map((unit) => {', to: '      return (Object.keys(raw).map((unit) => {',
  },
  {
    name: 'reason-for-not-connected', rule: '还没有账号只写「未接入」', expect: '还没有账号，却写了原因',
    from: 'if (headline.kind === \'none\' && blank) return h(\'div\', { className: \'p-empty\' }, headline.value)', to: 'if (headline.kind === \'none\' && blank) return h(React.Fragment, null, h(\'div\', { className: \'p-empty\' }, headline.value), h(\'div\', { className: \'fsub-reason\' }, text(provider.reason)))',
  },
  // ── ChatGPT 原生登录与账号池（契约 §1 Pool、§2、§3） ──
  {
    name: 'pool-current-from-pinned', rule: '「当前」按池算（池的 current），不看 pinned', expect: '「当前」徽章有',
    from: "      if (pool !== null && (pool.current === null || typeof pool.current === 'string')) return pool.current === account.accountId\n", to: '',
  },
  {
    name: 'bubble-current-unscoped', rule: '气泡里的「当前」同样按池算', expect: '「当前」徽章有',
    from: "isCurrent(provider, account) ? h('span', { className: 'sbh-badge active' }", to: "account.pinned === true ? h('span', { className: 'sbh-badge active' }",
  },
  {
    name: 'pool-groups-single-pool', rule: '只有一个池里有账号时不分组（页面和以前一样）', expect: '池的小标题画了',
    from: "      if (pools.length < 2 && !pools.some((pool) => pool.rotation === 'none')) return null\n      if (accounts.some(", to: '      if (pools.length < 1) return null\n      if (accounts.some(',
  },
  {
    name: 'pool-groups-never', rule: '两个以上的池里有账号时按池分组', expect: '池的小标题画了',
    from: '        groups === null\n          ? accounts.map(card)', to: '        true\n          ? accounts.map(card)',
  },
  {
    name: 'no-rotation-pool-ungrouped', rule: '不自动换号的池哪怕是唯一有账号的池也带小标题与徽章', expect: '池的小标题画了',
    from: "      if (pools.length < 2 && !pools.some((pool) => pool.rotation === 'none')) return null", to: '      if (pools.length < 2) return null',
  },
  {
    name: 'pool-groups-hide-unpooled', rule: '有账号不在列出的池里时不分组、一个也不藏', expect: '不分组，照盘点的顺序，一个不少',
    from: '      if (accounts.some((account) => poolOfAccount(provider, account) === null)) return null\n', to: '',
  },
  {
    name: 'pool-badge-missing', rule: '不自动换号的池在小标题上标出来', expect: '的徽章是',
    from: "              group.pool.rotation === 'none' ? h('span', { className: 'sbh-badge' }, t('poolGroup.noRotation')) : null),", to: '              null),',
  },
  {
    name: 'hint-shown', rule: '弹窗里不画宿主给的说明句子（hint）', expect: '宿主给的说明句子',
    from: "        message === null ? null : h('div', { className: 'sbh-err', role: 'alert' }, message),\n", to: "        login !== null && text(login.hint) !== null && phase === 'pending' ? h('div', { className: 'sbh-flow-row' }, login.hint) : null,\n        message === null ? null : h('div', { className: 'sbh-err', role: 'alert' }, message),\n",
  },
  {
    name: 'dialog-small-print', rule: '弹窗里不放解释性的小字', expect: '弹窗里多出了说明文字',
    from: "        state.error === '' ? null : h('div', { className: 'sbh-err', role: 'alert' }, state.error),\n        h('div', { className: 'sbh-flow-actions' },", to: "        state.error === '' ? null : h('div', { className: 'sbh-err', role: 'alert' }, state.error),\n        h('p', { className: 'fsub-reason' }, t('login.open')),\n        h('div', { className: 'sbh-flow-actions' },",
  },
  {
    name: 'revoke-note-dropped', rule: '远端没有确认注销时，宿主的原话写在页面上', expect: '远端没有确认注销：宿主的原话',
    from: '            if (revoke && revoke.ok === false && text(revoke.message) !== null) activity.note(revoke.message)\n', to: '',
  },
  {
    name: 'revoke-note-as-error', rule: '远端没有确认注销不当成失败（不是红字）', expect: '不当成失败',
    from: 'text(revoke.message) !== null) activity.note(revoke.message)', to: 'text(revoke.message) !== null) activity.alert(revoke.message)',
  },
  {
    name: 'note-as-alert', rule: '不算失败的原话是 status，不是 alert', expect: '这句提示是 status',
    from: "h('div', { className: 'fsub-alerts', role: 'status' }", to: "h('div', { className: 'fsub-alerts', role: 'alert' }",
  },
  // ── 「主动换号」与「最近切号」（契约 §2 POST /providers/auto-switch、§4 GET /switches） ──
  {
    name: "rotation-everywhere", rule: "「主动换号」只画在这个设置真改变插件行为的几家", expect: "「主动换号」画了",
    from: "Object.prototype.hasOwnProperty.call(ROTATION_NOTES, provider.id) && rotatable(provider, accounts) ? h(RotationSwitch", to: "rotatable(provider, accounts) ? h(RotationSwitch",
  },
  {
    name: "rotation-without-accounts", rule: "还没有账号的一家不画「主动换号」", expect: "「主动换号」画了",
    from: "const rotatable = (provider, accounts) => accounts.some(", to: "const rotatable = (provider, accounts) => accounts.length === 0 || accounts.some(",
  },
  {
    name: "rotation-fixed-pool", rule: "账号全在不自动换号的池里时不画「主动换号」", expect: "「主动换号」画了",
    from: "return (pool === null || pool.rotation !== 'none') && ", to: "return ",
  },
  {
    name: "rotation-key-account", rule: "Grok、ChatGPT 只有 API key 账号时不画「主动换号」（API key 不走插件的路由）", expect: "「主动换号」画了",
    from: "&& (KEY_POOL_PROVIDERS.includes(provider.id) || account.origin !== 'credential')", to: "&& true",
  },
  {
    name: "rotation-above-accounts", rule: "「主动换号」在账号（池）的下面", expect: "应在账号（池）的下面",
    edits: [{ from: "        Object.prototype.hasOwnProperty.call(ROTATION_NOTES, provider.id) && rotatable(provider, accounts) ? h(RotationSwitch, { t, provider, service, activity, gateOff }) : null,\n", to: "" }, { from: "        groups === null\n          ? accounts.map(card)", to: "        Object.prototype.hasOwnProperty.call(ROTATION_NOTES, provider.id) && rotatable(provider, accounts) ? h(RotationSwitch, { t, provider, service, activity, gateOff }) : null,\n        groups === null\n          ? accounts.map(card)" }],
  },
  {
    name: "rotation-label", rule: "「主动换号」照原型的叫法", expect: "「主动换号」的名字是",
    from: "'rotation.label': '主动换号',", to: "'rotation.label': '自动切换',",
  },
  {
    name: "rotation-note-mixed", rule: "开关旁边那句话说的是这一家真做的事", expect: "旁边那句话应为",
    from: "const ROTATION_NOTES = { kimi: 'rotation.note.key', opencode: 'rotation.note.key', grok: 'rotation.note.request'", to: "const ROTATION_NOTES = { kimi: 'rotation.note.request', grok: 'rotation.note.request'",
  },
  {
    name: "rotation-note-pool", rule: "ChatGPT 的那句话说只在同一个池里换", expect: "旁边那句话应为",
    from: "chatgpt: 'rotation.note.pool' }", to: "chatgpt: 'rotation.note.request' }",
  },
  {
    name: "rotation-note-any-failure", rule: "Grok 的那句话照实说只为额度用尽换号（主人 2026-12-05「换号一直都是明确额度错误」）", expect: "旁边那句话应为",
    from: "'rotation.note.request': '开着时：额度用尽，这一次请求换这家的另一个账号重发。", to: "'rotation.note.request': '开着时：请求在出内容之前失败（额度用尽、限速、登录失效、服务端或连接出错），这一次请求换这家的另一个账号重发。",
  },
  {
    name: "rotation-note-no-cooldown", rule: "Grok 的那句话照实说在冷却的号被之后的请求跳过（开关开着关着都一样）", expect: "旁边那句话应为",
    from: "'rotation.note.request': '开着时：额度用尽，这一次请求换这家的另一个账号重发。开关开着关着都一样：额度用尽或登录失效、还在冷却的号，之后的请求跳过它，用这家别的号。',", to: "'rotation.note.request': '开着时：额度用尽，这一次请求换这家的另一个账号重发；别的失败都不换。',",
  },
  {
    name: "rotation-note-pool-no-cooldown", rule: "ChatGPT 的那句话照实说在冷却的号被之后的请求跳过（开关开着关着都一样）", expect: "旁边那句话应为",
    from: "'rotation.note.pool': '开着时：额度用尽，这一次请求换同一个池里的另一个账号重发。开关开着关着都一样：额度用尽或登录失效、还在冷却的号，之后的请求跳过它，用同一个池里别的号。',", to: "'rotation.note.pool': '开着时：额度用尽，这一次请求换同一个池里的另一个账号重发。',",
  },
  {
    name: "rotation-note-request-english", rule: "Grok 的英文那句话也照实说（只为额度用尽换号，冷却的号之后跳过）", expect: "旁边那句话应为",
    from: "'rotation.note.request': 'When on: if the quota runs out, that request is resent on another account of this provider. On or off: an account still cooling down after its quota ran out or its sign-in failed is skipped by later requests, which use another account of this provider.',", to: "'rotation.note.request': 'When a request fails before output, it is resent on another account.',",
  },
  {
    name: "kimi-no-current-silent", rule: "Kimi 的 key 池没有当前 key：Kimi 页写明 forge-kimi 的请求都会失败", expect: "forge-kimi 的情形画了",
    from: "if (noCurrentKey(provider)) notes.push(", to: "if (false) notes.push(",
  },
  {
    name: "kimi-no-current-home", rule: "Kimi 的 key 池没有当前 key：主页的 Kimi 卡不画成平常的可用", expect: "的红字提醒画了",
    from: "if (noCurrentKey(provider)) flags.push(", to: "if (false) flags.push(",
  },
  {
    name: "kimi-no-current-all-disabled", rule: "key 全停用时不说「选一把设为当前」（没有能设的）", expect: "forge-kimi 的情形画了",
    from: "accountsOf(provider).some((account) => account.pool === pool.id && account.enabled !== false)", to: "accountsOf(provider).some((account) => account.pool === pool.id)",
  },
  {
    name: "kimi-route-unavailable-silent", rule: "forge-kimi 用不了：Kimi 页照宿主的原因写「forge-kimi 不可用：…」", expect: "应为 [route-unavailable",
    from: "if (status && status.state === 'unavailable') notes.push(", to: "if (false) notes.push(",
  },
  {
    name: "kimi-route-loading-as-error", rule: "forge-kimi 载入中不是出错：不写", expect: "forge-kimi 的情形画了",
    from: "if (status && status.state === 'unavailable') notes.push(", to: "if (status && status.state !== 'available') notes.push(",
  },
  {
    name: "kimi-current-quota-silent", rule: "开着、当前 key 只因额度不能用：Kimi 页写明请求落到下一把、当前 key 不动", expect: "forge-kimi 的情形画了",
    from: "if (quotaOut !== undefined) notes.push(", to: "if (false) notes.push(",
  },
  {
    name: "kimi-current-quota-when-off", rule: "关着时请求不落到下一把：不写「请求落到下一把」", expect: "forge-kimi 的情形画了",
    from: "if (pool === null || provider.autoSwitch !== true || typeof pool.current !== 'string') return undefined", to: "if (pool === null || typeof pool.current !== 'string') return undefined",
  },
  {
    name: "rotation-inverted", rule: "开关照盘点的 autoSwitch（没设过是关）", expect: "「主动换号」开关是",
    from: "const checked = pending !== null ? pending : own === true", to: "const checked = pending !== null ? pending : own !== true",
  },
  {
    name: "rotation-unnamed", rule: "开关的名字里带上是哪一家", expect: "开关的名字里没有这家的名字",
    from: "'aria-label': t('rotation.switch', { name: titleOf(provider) }),", to: "'aria-label': t('rotation.label'),",
  },
  {
    name: "rotation-unknown-as-off", rule: "查不到的 autoSwitch 不画成关着的开关", expect: "却画了开关",
    from: "const known = typeof own === 'boolean'", to: "const known = true",
  },
  {
    name: "rotation-busy-missing", rule: "写的时候开关显示要改成的样子、转为忙", expect: "写的时候：显示要改成的样子",
    from: "'aria-busy': pending !== null ? 'true' : undefined, disabled: pending !== null, onClick: toggle,", to: "onClick: toggle,",
  },
  {
    name: "rotation-error-dropped", rule: "开关写失败时写出宿主的原话", expect: "写失败：宿主的原话写在开关下面",
    from: "if (live.current) { setPending(null); setError(messageOf(failure)) }", to: "if (live.current) { setPending(null) }",
  },
  {
    name: "switch-log-elsewhere", rule: "「最近切号」只在有 key 池的几家", expect: "不该有「最近切号」",
    from: "const SWITCH_LOG_PROVIDERS = KEY_POOL_PROVIDERS", to: "const SWITCH_LOG_PROVIDERS = [...KEY_POOL_PROVIDERS, 'chatgpt']",
  },
  {
    name: "switch-log-without-accounts", rule: "还没有账号的一家不画、也不读「最近切号」", expect: "没有账号时不去读切号记录",
    from: "accounts.length > 0 && SWITCH_LOG_PROVIDERS.includes(provider.id)", to: "SWITCH_LOG_PROVIDERS.includes(provider.id)",
  },
  {
    name: "switch-log-hidden", rule: "有切号记录就画「最近切号」", expect: "却没有画「最近切号」",
    from: "if (!all && !waiting && !failed && rows.length === 0) return null", to: "if (!all && !waiting && !failed) return null",
  },
  {
    name: "switch-log-empty-drawn", rule: "没有切号记录不画「最近切号」", expect: "没有切号记录，却画了「最近切号」",
    from: "      if (!all && !waiting && !failed && rows.length === 0) return null\n", to: "",
  },
  {
    name: "switch-log-oldest-first", rule: "「最近切号」新的在上", expect: "的时刻应为",
    from: ".slice(-SWITCH_LOG_ROWS).reverse()", to: ".slice(-SWITCH_LOG_ROWS)",
  },
  {
    name: "switch-log-uncapped", rule: "「最近切号」只列最近 10 条", expect: "「最近切号」列了",
    from: "const SWITCH_LOG_ROWS = 10", to: "const SWITCH_LOG_ROWS = 20",
  },
  {
    name: "switch-log-removed-as-id", rule: "移除了的账号写「已移除」，不写 id", expect: "条应写",
    from: "return text(side.label) || (side.label === null ? t('switches.removed') : t('unknown'))", to: "return text(side.label) || String(side.accountId)",
  },
  {
    name: "switch-log-ref-name", rule: "「最近切号」不出现账号记录里没有的引用名", expect: "账号记录里没有的引用名",
    from: "return text(side.label) || (side.label === null ? t('switches.removed') : t('unknown'))", to: "return text(side.label) || (side.label === null ? 'KIMI_CODING_API_KEY_2' : t('unknown'))",
  },
  {
    name: "switch-log-reason-mapping", rule: "切号记录的原因照来源与 reason 写", expect: "的原因应为",
    from: "if (entry.by === 'auto' && entry.reason === 'only-key') return t('switches.reason.onlyKey')", to: "if (entry.by === 'auto' && entry.reason === 'only-key') return t('switches.reason.newKey')",
  },
  {
    name: "switch-log-reason-wording", rule: "切号记录的原因只有那五种字样", expect: "只许是那五种字样",
    from: "'switches.reason.quota': '额度用尽',", to: "'switches.reason.quota': '额度没了',",
  },
  {
    name: "switch-log-unknown-time", rule: "读不出来的时刻写「查不到」，不当成 0", expect: "的时刻应为",
    from: "at === null ? t('unknown') : dayClock(at)", to: "dayClock(at === null ? 0 : at)",
  },
  {
    name: "switch-log-no-loading", rule: "「最近切号」还没读到时写「读取中…」", expect: "还没读到：画出这一块",
    from: "const waiting = state.data === null && (state.status === 'idle' || state.status === 'loading')", to: "const waiting = false",
  },
  {
    name: "switch-log-no-failure", rule: "「最近切号」读不到时写原话并给「重试」", expect: "读不到：画出这一块",
    from: "const failed = state.status === 'error'", to: "const failed = false",
  },
  {
    name: "switch-log-not-refreshed", rule: "盘点换了之后「最近切号」跟着重读", expect: "之后重读切号记录",
    from: "useEffect(() => { switchLog.load() }, [switchLog, provider, inventory])", to: "useEffect(() => { switchLog.load() }, [switchLog])",
  },
  // ── 「模型与提供商」页 ──
  {
    name: "models-training-unmarked", rule: "会拿内容去训练的模型都标出来", expect: "「内容会用于训练」标得不对",
    from: "model.sources.some(({ row }) => row.training === true) ? ['training',", to: "false ? ['training',",
  },
  {
    name: "models-read-only-toggle", rule: "只读的一家没有开关", expect: "只读的一家不该有能动的控件",
    from: "        model.own\n          ? h(Toggle, {", to: "        model.sources.length > 0\n          ? h(Toggle, {",
  },
  {
    name: "models-unknown-as-zero", rule: "上下文查不到写「查不到」，不写成数字", expect: "上下文查不到，没有写「查不到」",
    from: "value: own === null ? null : compact(own) })", to: "value: compact(0) })",
  },
  {
    name: "models-optimistic-missing", rule: "存的时候先显示目标值", expect: "存的时候先显示目标值、转为忙",
    from: "          setPending(scope, fields)\n", to: "",
  },
  {
    name: "models-error-dropped", rule: "参数存失败时写出宿主的原话", expect: "场景中途抛错",
    from: "else if (!quiet) patch({ errors:", to: "else if (false) patch({ errors:",
  },
  {
    name: "models-real-value-saved", rule: "拨到真实值就是不设", expect: "最右是真实值：清掉",
    from: "onCommit: (value) => patch(field, value === real ? null : value),", to: "onCommit: (value) => patch(field, value),",
  },
  {
    name: "models-unsupported-drawn", rule: "这条路由上不管用的参数不画滑块", expect: "不画滑块",
    from: "if (!model.supports[field] || values.length < 2)", to: "if (values.length < 2)",
  },
  {
    name: "models-bridge-editable", rule: "只有启停照办的一家不能点开编辑", expect: "参数照办的才能点开编辑",
    from: "        model.supports.label\n", to: "        model.own\n",
  },
  {
    name: "models-bridge-mapping", rule: "只有启停照办的一家没有「参数归到」", expect: "参数照办的才有「参数归到」",
    from: "own && tunable(row) ? h('label'", to: "own ? h('label'",
  },
  {
    name: "models-one-effort-slider", rule: "只有一个思考档不画滑块", expect: "滑块越界，或只有一档",
    from: ": efforts.length < 2 ? h(Fact", to: ": false ? h(Fact",
  },
  {
    name: "models-usage-partial-silent", rule: "系列行写明有几次没报 token", expect: "收起时系列行也写明有几次没报",
    from: "partial(total) ? h('small'", to: "false ? h('small'",
  },
  {
    name: "models-slider-timer-leak", rule: "拨完马上离开：照样存、不留定时器", expect: "拨完马上离开：照样存",
    from: "useEffect(() => () => { if (typed.current !== null)", to: "useEffect(() => () => { if (false)",
  },
  {
    name: "models-gate-from-own", rule: "总闸关着时各家的开关仍显示自己存的值", expect: "这家的开关仍是它自己存的值",
    from: "(typeof provider.autoSwitchOwn === 'boolean' ? provider.autoSwitchOwn : provider.autoSwitch)", to: "(provider.autoSwitch)",
  },
  {
    name: "models-tokens-as-zero", rule: "一次都没报 token 写查不到，不写 0", expect: "一次都没报过的写查不到",
    from: "tokens: tokens === 0 ? null : tokens", to: "tokens",
  },
  {
    name: "models-go-quota-silent", rule: "OpenCode 的每月额度查不到也写明", expect: "没有写 Go 每月额度",
    from: "quota === null ? t('models.goQuotaUnknown') :", to: "quota === null ? '' :",
  },
  {
    name: "models-jump-without-layout", rule: "宿主的导航拿不到就不画跳转", expect: "宿主的导航拿不到：不画跳转",
    from: "onModels: jump.ready ?", to: "onModels: true ?",
  },
]

const print = (line) => process.stdout.write(line + '\n')
let survived = 0

/** 跑一遍 run.mjs，回退出码与全部输出。 @param {Record<string, string>} env @returns {Promise<{ status: number | null, output: string }>} */
const runHarness = (env) => new Promise((resolve) => {
  const child = spawn(process.execPath, [join(here, 'run.mjs')], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text) => { output += text })
  child.on('error', (error) => resolve({ status: null, output: output + String(error) }))
  child.on('close', (status) => resolve({ status, output }))
})

/** 改坏一处、跑一遍，回要打的那一行。 @param {typeof MUTATIONS[number]} mutation */
const check = async (mutation) => {
  const edits = mutation.edits ?? [{ from: mutation.from, to: mutation.to }]
  const missing = edits.filter((edit) => source.split(edit.from).length !== 2)
  if (missing.length > 0) {
    survived += 1
    return '过时  ' + mutation.name + '：源码里找不到（或不止一处）要改的那一段（client 改过了，这条自检要跟着改）'
  }
  const file = join(variantsDir, mutation.name + '.js')
  // 用函数给出替换内容：改坏的那一段里可能有 $' 一类的字样，按字面放进去，不当作替换模式。
  writeFileSync(file, edits.reduce((text, edit) => text.replace(edit.from, () => edit.to), source))
  const run = await runHarness({ PANEL_CLIENT: file, PANEL_VARIANT: mutation.name })
  const caught = run.status !== 0 && run.output.includes(mutation.expect)
  if (!caught) survived += 1
  return (caught ? '发现  ' : '漏过  ') + mutation.name + '：' + mutation.rule + (caught ? '' : '（退出码 ' + run.status + '，输出里没有「' + mutation.expect + '」）')
}

// 每一处写自己的一份（out/_variants/<名字>），互不相干，几份并着跑；结果仍照上面的次序打。
// 份数缺省是核数的一半、至多 4，要改用 PANEL_SELFTEST_JOBS。
const jobs = Math.max(1, Number(process.env.PANEL_SELFTEST_JOBS) || Math.min(4, Math.floor(availableParallelism() / 2)))
/** @type {Array<string | undefined>} */
const lines = MUTATIONS.map(() => undefined)
let next = 0
let printed = 0
await Promise.all(Array.from({ length: jobs }, async () => {
  while (next < MUTATIONS.length) {
    const index = next++
    lines[index] = await check(MUTATIONS[index])
    while (lines[printed] !== undefined) print(/** @type {string} */ (lines[printed++]))
  }
}))
print('')
print('改坏 ' + MUTATIONS.length + ' 处，发现 ' + (MUTATIONS.length - survived) + ' 处，漏过 ' + survived + ' 处。')
process.exit(survived === 0 ? 0 : 1)
