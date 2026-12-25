// 渲染环境：jsdom + 真 React，外加一套假的 DSH 运行时——
//   window.__ModuleLoader__（收下 client/index.js 交来的那条记录）、基线模块的 require（真 React；client-store 与
//   ui-primitives 的小替身）、插件上下文 ctx（记下注册进各个 slot 的东西）、假时钟、假 window.open、假宿主的 fetch。
// 面板按宿主渲染器的方式挂载：props = { t, use<名字>（由 inject().hooks 的 source 生成）, …inject() 的其余字段 }。
// 浮动层（shell.overlay）也照这个办法挂在自己的容器里：宿主里它一直挂着，主面板则随导航来去——
// mount() 先挂浮动层再挂面板，unmountPanel() 只卸面板（离开订阅页），unmount() 两个都卸。
// 指针与键盘：tap / pointerClick 发的是「指针点出来的」click（detail 为 1），element.click() 是键盘按出来的那种（detail 为 0）；
// press() 返回这次按键有没有被用掉（defaultPrevented）；hostModal(true) 表示宿主自己的弹窗开在最上面（ui-primitives 的 isBehindModal）。
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { JSDOM, VirtualConsole } from 'jsdom'
import { createHost } from './host.mjs'
import { BASE } from '../fixtures/inventory.mjs'

export const ORIGIN = 'http://127.0.0.1:19450'
/** 宿主基线里本插件允许 require 的模块。 */
export const BASELINE = ['react', '@deepseek-ai/dsh-client-store', '@deepseek-ai/dsh-client-ui-primitives']

const realSetImmediate = setImmediate

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

/** @deepseek-ai/dsh-client-store 的替身：同步通知，写入的值会被冻结（和开发模式下的真东西一样，改它会抛错）。 */
function createSnapshotStore(initial) {
  let state = deepFreeze(initial)
  const listeners = new Set()
  return {
    getSnapshot: () => state,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    set: (next) => { state = deepFreeze(next); for (const listener of [...listeners]) listener() },
    update: () => { throw new Error('harness: createSnapshotStore().update 没有实现（需要 immer）') },
  }
}

/** 假时钟：setTimeout / setInterval / Date 都走它，测试里用 advance 推进。 */
function createClock(start) {
  let now = start
  let sequence = 0
  const timers = new Map()
  const add = (fn, delay, repeat, args) => {
    sequence += 1
    const wait = Math.max(0, Number(delay) || 0)
    timers.set(sequence, { id: sequence, at: now + wait, fn, every: repeat ? Math.max(1, wait) : 0, args })
    return sequence
  }
  return {
    get now() { return now },
    setTimeout: (fn, delay, ...args) => add(fn, delay, false, args),
    setInterval: (fn, delay, ...args) => add(fn, delay, true, args),
    clear: (id) => { timers.delete(id) },
    pending: () => [...timers.values()].map((timer) => ({ in: timer.at - now, every: timer.every })),
    /** 截止 target 之前最早到点的那个定时器。 */
    due(target) {
      let next = null
      for (const timer of timers.values()) if (timer.at <= target && (next === null || timer.at < next.at || (timer.at === next.at && timer.id < next.id))) next = timer
      return next
    },
    fire(timer) {
      now = Math.max(now, timer.at)
      if (timer.every > 0) timer.at += timer.every
      else timers.delete(timer.id)
      timer.fn(...timer.args)
    },
    set(target) { now = Math.max(now, target) },
    reset(to) { timers.clear(); now = to },
  }
}

/**
 * @deepseek-ai/dsh-client-ui-primitives 的 useModalLayer / isBehindModal 的替身，照 DSH 的 useModalLayer.ts 逐条写
 * （0.2.3-alpha.2 在 packages/client/ui-primitives/src/ 下，0.3.0-rc.3 挪到了 packages/client/ui-primitives/src/client/ 下，内容一样）：一个弹窗层栈；最上面那层独占 Esc（按住的重复只吞掉、不关）
 * 与 Tab（在弹窗里循环）；Ctrl / Alt / Meta 组合与输入法组字不管；打开时焦点给 [data-modal-autofocus]、没有就给第一个
 * 可聚焦的；关掉时焦点还给打开前的那个元素（还在页面上的话）。focusWithoutRing 记一个 data-dsh-automatic-focus。
 */
function createModalLayers(win, React, layers) {
  const focusable = 'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]'
  const focusWithoutRing = (element) => {
    element.setAttribute('data-dsh-automatic-focus', '')
    element.addEventListener('blur', () => element.removeAttribute('data-dsh-automatic-focus'), { once: true })
    element.focus({ preventScroll: true })
  }
  const isBehindModal = (anchor) => {
    if (anchor === null || anchor === undefined) return false
    const top = layers.at(-1)
    return top !== undefined && !top.element.contains(anchor)
  }
  function useModalLayer(dialog, open, onClose) {
    const close = React.useRef(onClose)
    const pendingRestore = React.useRef(undefined)
    close.current = onClose
    React.useLayoutEffect(() => {
      const target = pendingRestore.current
      pendingRestore.current = undefined
      const element = dialog.current
      if (!open && element?.contains(element.ownerDocument.activeElement)
        && target?.isConnected && !target.closest('[inert], [hidden]') && !isBehindModal(target)) {
        focusWithoutRing(target)
      }
      if (!open || element === null) return undefined
      const document = element.ownerDocument
      const previous = document.activeElement
      const layer = { element, close: () => { close.current() } }
      layers.push(layer)
      const initial = element.querySelector('[data-modal-autofocus]') ?? element.querySelector(focusable) ?? element
      if (!element.contains(document.activeElement)) focusWithoutRing(initial)
      const keydown = (event) => {
        if (layers.at(-1) !== layer || event.defaultPrevented || event.isComposing || event.keyCode === 229
          || event.ctrlKey || event.altKey || event.metaKey) return
        if (event.key === 'Escape' && !event.shiftKey) {
          event.preventDefault()
          if (!event.repeat) close.current()
        }
        if (event.key !== 'Tab') return
        const items = [...element.querySelectorAll(focusable)].filter((item) => !item.closest('[inert], [hidden]'))
        const first = items[0] ?? element
        const last = items.at(-1) ?? element
        const atEdge = event.shiftKey ? document.activeElement === first : document.activeElement === last
        if (document.activeElement === element || !element.contains(document.activeElement) || atEdge) {
          event.preventDefault()
          ;(event.shiftKey ? last : first).focus()
        }
      }
      document.addEventListener('keydown', keydown)
      return () => {
        const wasTop = layers.at(-1) === layer
        layers.splice(layers.indexOf(layer), 1)
        document.removeEventListener('keydown', keydown)
        if (wasTop) {
          const back = previous instanceof win.HTMLElement && previous.isConnected ? previous : layers.at(-1)?.element
          if (back !== undefined) {
            pendingRestore.current = back
            focusWithoutRing(back)
          }
        }
      }
    }, [dialog, open])
  }
  return { useModalLayer, isBehindModal }
}

/** 元素 → 缩进文本树：标签.类名 [属性] "直接文本"。写法与原型的渲染大纲一致，方便并排对照。 */
const OUTLINE_ATTRIBUTES = ['role', 'aria-label', 'aria-pressed', 'aria-checked', 'aria-expanded', 'aria-hidden', 'aria-busy', 'aria-modal', 'data-mascot', 'data-side', 'data-anchor', 'data-tone', 'data-state', 'data-many', 'data-series', 'data-account', 'data-provider', 'data-pool', 'data-action', 'data-method', 'data-paste', 'data-role', 'data-login-state', 'data-closing', 'data-add', 'inert', 'type', 'placeholder', 'disabled', 'readonly', 'title', 'alt', 'href', 'target', 'rel']
export function outline(element, depth = 0, out = [], options = {}) {
  if (!element || element.nodeType !== 1) return out
  const tag = element.tagName.toLowerCase()
  if (tag === 'script' || tag === 'style') return out
  const classes = typeof element.className === 'string' && element.className !== '' ? '.' + element.className.trim().split(/\s+/).join('.') : ''
  const attributes = []
  for (const name of OUTLINE_ATTRIBUTES) if (element.hasAttribute(name)) attributes.push(name + '=' + JSON.stringify(String(element.getAttribute(name)).slice(0, 120)))
  if (tag === 'img') attributes.push('src=' + JSON.stringify(String(element.getAttribute('src') || '').replace(ORIGIN + '/api/subscription/', '')))
  if (tag === 'input') attributes.push('value=' + JSON.stringify(element.value))
  // 浮动层里位置就是内容：把整段行内样式写出来；面板里只有条的宽度有意思。
  if (options.styles) { if (element.getAttribute('style')) attributes.push('style=' + JSON.stringify(element.getAttribute('style'))) }
  else if (element.style && element.style.width) attributes.push('style.width=' + element.style.width)
  const own = [...element.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent.trim()).filter(Boolean).join(' ')
  out.push('  '.repeat(depth) + tag + classes + (attributes.length > 0 ? ' [' + attributes.join(' ') + ']' : '') + (own !== '' ? ' "' + own.slice(0, 240) + '"' : ''))
  if (tag === 'svg') return out
  for (const child of element.children) outline(child, depth + 1, out, options)
  return out
}

/**
 * 建一次环境（整个进程只建一次）：jsdom 的全局、React、client/index.js 交给加载器的那条记录。
 * @param {string} clientFile client/index.js 的绝对路径
 */
export async function createRuntime(clientFile) {
  /** 渲染期间出现的 console 输出与 jsdom 报错；面板不该产生任何一条。 */
  const noise = []
  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', (error) => noise.push('jsdomError: ' + String(error && error.message)))
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: ORIGIN + '/', pretendToBeVisual: true, virtualConsole })
  const win = dom.window
  // 浏览器里 inert 子树里的元素拿不到焦点（focus() 什么也不做）；jsdom 不管这个，这里补上，
  // 「弹窗关掉后焦点交还给页面上的按钮」这类时序问题才测得出来。
  const realFocus = win.HTMLElement.prototype.focus
  win.HTMLElement.prototype.focus = function focus(options) { if (this.closest('[inert]') === null) realFocus.call(this, options) }
  const define = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  define('window', win)
  for (const name of ['document', 'navigator', 'localStorage', 'sessionStorage', 'Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'HTMLImageElement', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) define(name, win[name])
  define('IS_REACT_ACT_ENVIRONMENT', true)

  const React = (await import('react')).default
  const { createRoot } = await import('react-dom/client')
  const h = React.createElement

  // React 和 jsdom 已经拿走了真的定时器；从这里起，面板代码用到的定时器和 Date 都走假时钟。
  const clock = createClock(BASE)
  const RealDate = Date
  class FakeDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(clock.now); else super(...args) }
    static now() { return clock.now }
  }
  define('Date', FakeDate)
  // jsdom 内部也会按名字去拿全局的 setTimeout（比如 focus() 之后补发 selectionchange）：它的定时器照旧走真的。
  const real = { setTimeout, clearTimeout, setInterval, clearInterval }
  const fromJsdom = () => (new Error().stack.split('\n')[3] ?? '').includes('/node_modules/jsdom/')
  define('setTimeout', (fn, delay, ...args) => (fromJsdom() ? real.setTimeout(fn, delay, ...args) : clock.setTimeout(fn, delay, ...args)))
  define('setInterval', (fn, delay, ...args) => (fromJsdom() ? real.setInterval(fn, delay, ...args) : clock.setInterval(fn, delay, ...args)))
  define('clearTimeout', (id) => (typeof id === 'number' ? clock.clear(id) : real.clearTimeout(id)))
  define('clearInterval', (id) => (typeof id === 'number' ? clock.clear(id) : real.clearInterval(id)))
  for (const level of ['log', 'info', 'debug', 'warn', 'error']) console[level] = (...args) => { noise.push('console.' + level + ': ' + args.map((arg) => (arg instanceof Error ? arg.stack : String(arg))).join(' ').slice(0, 600)) }

  // 加载 client/index.js：整份文件当作一段经典脚本执行，它应该恰好调用一次 window.__ModuleLoader__.load。
  const source = readFileSync(clientFile, 'utf8')
  const loaded = []
  const before = new Set(Object.getOwnPropertyNames(globalThis))
  win.__ModuleLoader__ = { load: (record) => { loaded.push(record) } }
  vm.runInThisContext(source, { filename: clientFile })
  const leaked = Object.getOwnPropertyNames(globalThis).filter((name) => !before.has(name))

  const flush = async () => { for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => realSetImmediate(resolve)) }
  const act = async (work) => { await React.act(async () => { await work(); await flush() }) }

  /**
   * 起一个场景：全新的模块实例（factory 重新执行）、全新的假宿主、时钟回到 BASE、存储清空。
   * @param {{ inventory: any, switches?: any[], models?: any, usage?: any, panel?: string, layout?: boolean, locale?: 'zh' | 'en', popupBlocked?: boolean, storage?: Record<string, string>, viewport?: { width: number, height: number }, random?: number, prepare?: (host: ReturnType<typeof createHost>) => void }} options
   *   switches：假宿主盘上的切号记录（缺省没有）；viewport：窗口大小（缺省 1024×768）；random：Math.random 固定返回的值（缺省 0.5，待机动画于是每 8 秒一轮）
   */
  async function start(options) {
    const record = loaded[0]
    clock.reset(BASE)
    win.localStorage.clear()
    for (const [key, value] of Object.entries(options.storage ?? {})) win.localStorage.setItem(key, value)
    win.document.body.innerHTML = ''
    noise.length = 0
    win.innerWidth = options.viewport?.width ?? 1024
    win.innerHeight = options.viewport?.height ?? 768
    Math.random = () => options.random ?? 0.5

    /** 宿主的弹窗层栈（ui-primitives 的 useModalLayer 与 isBehindModal 共用；hostModal(true) 往上压一层宿主自己的弹窗）。 */
    const layers = []
    /** 一条时间线：fetch、window.open、标签页被导向 / 被关掉，按发生的先后。 */
    const events = []
    const tabs = []
    const host = createHost({ inventory: options.inventory, clock, events, switches: options.switches ?? [], models: options.models, usage: options.usage })
    if (options.prepare) options.prepare(host)
    define('fetch', (input, init) => host.fetch(input, init))
    win.open = (url, target, features) => {
      events.push({ type: 'open', url: String(url), target, features })
      if (options.popupBlocked) return null
      const tab = {
        closed: false, opener: win, navigations: [], document: { title: '', body: { textContent: '' } },
        location: { replace: (to) => { tab.navigations.push(String(to)); events.push({ type: 'navigate', url: String(to) }) } },
        close: () => { tab.closed = true; events.push({ type: 'close-tab' }) },
      }
      tabs.push(tab)
      return tab
    }

    // 基线模块
    const required = []
    const primitives = {
      IconGaugeOutlineRegular: ({ size }) => h('svg', { 'data-icon': 'gauge-outline', width: size, height: size }),
      Button: ({ children, onClick, disabled }) => h('button', { type: 'button', onClick, disabled }, children),
      Tag: ({ children, tone }) => h('span', { 'data-tag': tone ?? '' }, children),
      StateDot: ({ state }) => h('span', { 'data-state-dot': state }),
      Switch: ({ checked, onChange, label, disabled }) => h('button', { type: 'button', role: 'switch', 'aria-checked': checked, 'aria-label': label, disabled, onClick: () => onChange(!checked) }),
      ...createModalLayers(win, React, layers),
    }
    const requireModule = (name) => {
      required.push(name)
      if (name === 'react') return React
      if (name === '@deepseek-ai/dsh-client-store') return { createSnapshotStore }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives
      throw new Error('不是宿主基线模块：' + name)
    }
    const module = record.factory(requireModule)

    // 插件上下文
    const locale = options.locale ?? 'zh'
    const dictionaries = new Map()
    const translate = (namespace, key, params) => {
      const dicts = dictionaries.get(namespace) ?? {}
      const template = (dicts[locale] && dicts[locale][key]) ?? (dicts.en && dicts.en[key]) ?? key
      return params ? template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : template
    }
    const bound = new Map()
    const registrations = []
    const effects = []
    const ctx = {
      effect: (run, label) => { const dispose = run(); effects.push({ label, dispose }); return dispose },
      locale: {
        register: (namespace, dicts) => { dictionaries.set(namespace, dicts); return () => { dictionaries.delete(namespace) } },
        bind: (namespace) => { if (!bound.has(namespace)) bound.set(namespace, (key, params) => translate(namespace, key, params)); return bound.get(namespace) },
      },
      slots: {
        inject: (name, run) => run(),
        register: (spec, Component) => { registrations.push({ spec, Component }); return () => {} },
      },
      // 宿主的布局服务：另外注入（options.layout 为 false 就是没有）。选哪一页记在 selected，由场景自己换页（showPanel）。
      inject: (names, run) => { if (options.layout !== false) run({ ...ctx, layout }) },
    }
    const selected = []
    const layout = { selectPanel: (id) => { if (!registrations.some((entry) => entry.spec.name === 'main' && entry.spec.key === id)) throw new Error('main panel is not registered: ' + id); selected.push(id) } }
    module.apply(ctx)

    // 像宿主渲染器那样挂：main 面板一个容器，shell.overlay 的条目一个容器（在面板之后，和宿主里的先后一样），条目外面一层行根。
    const hookName = (name) => 'use' + name[0].toUpperCase() + name.slice(1)
    const propsOf = (entry) => {
      const { hooks = {}, ...rest } = entry.spec.inject ? entry.spec.inject() : {}
      const props = { ...rest, t: ctx.locale.bind(entry.spec.locale) }
      for (const [name, sourceOf] of Object.entries(hooks)) {
        props[hookName(name)] = (selector = (value) => value) => React.useSyncExternalStore(sourceOf.subscribe, () => selector(sourceOf.getSnapshot()))
      }
      return props
    }
    /** 此刻挂哪一页（main 的 key）：缺省是「订阅与余额」。 */
    const pageOf = (key) => registrations.find((entry) => entry.spec.name === 'main' && entry.spec.key === key)
    let main = pageOf(options.panel ?? 'forge-subscription')
    const layer = registrations.find((entry) => entry.spec.name === 'shell.overlay') ?? null
    const container = win.document.createElement('div')
    container.setAttribute('data-main-panel', '')
    win.document.body.appendChild(container)
    const overlay = win.document.createElement('div')
    overlay.setAttribute('data-shell-overlay', '')
    win.document.body.appendChild(overlay)
    let root = null
    let overlayRoot = null
    const mountOverlay = async () => {
      if (layer === null || overlayRoot !== null) return
      overlayRoot = createRoot(overlay)
      // shell.overlay 是 list 类 slot：DSH 0.3 的渲染器给每个条目包一层 display:contents 的 [data-slot-item] 行根
      // （条目不画东西时这一层也在），这里照着包；取条目的根要用 rules.mjs 的 entryRoots，与宿主一致。
      const row = h('div', { 'data-plugin': '@forge/subscription', 'data-slot-item': '', style: { display: 'contents' } }, h(layer.Component, propsOf(layer)))
      await act(() => { overlayRoot.render(row) })
    }
    const mount = async () => {
      await mountOverlay()
      root = createRoot(container)
      await act(() => { root.render(h(main.Component, propsOf(main))) })
    }
    /** 离开订阅页：只卸面板，浮动层还挂着。 */
    const unmountPanel = async () => {
      if (root === null) return
      const leaving = root
      root = null
      await act(() => { leaving.unmount() })
    }
    /** 换一页：卸掉现在这一页，挂上另一页（宿主点侧栏入口就是这样）。 */
    const showPanel = async (key) => { await unmountPanel(); main = pageOf(key); await mount() }
    const unmount = async () => {
      await unmountPanel()
      if (overlayRoot === null) return
      const leaving = overlayRoot
      overlayRoot = null
      await act(() => { leaving.unmount() })
    }

    const $ = (selector) => container.querySelector(selector)
    const $$ = (selector) => [...container.querySelectorAll(selector)]
    const need = (selector) => { const found = $(selector); if (found === null) throw new Error('页面上没有 ' + selector); return found }
    const resolve = (target) => (typeof target === 'string' ? need(target) : target)
    const o$ = (selector) => overlay.querySelector(selector)
    const o$$ = (selector) => [...overlay.querySelectorAll(selector)]
    const oneed = (selector) => { const found = o$(selector); if (found === null) throw new Error('浮动层里没有 ' + selector); return found }
    /** 一个指针事件。jsdom 没有 PointerEvent；React 只认事件名，带坐标的 MouseEvent 就够了。 */
    const fire = (element, type, init = {}) => element.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true, ...init }))
    return {
      host, clock, events, tabs, module, registrations, effects, required, container, overlay, noise, locale,
      t: (key, params) => translate(main.spec.locale, key, params),
      mount, unmount, mountOverlay, unmountPanel, showPanel, selected, $, $$, need, o$, o$$, oneed,
      get panelMounted() { return root !== null },
      get overlayMounted() { return overlayRoot !== null },
      viewport: () => ({ width: win.innerWidth, height: win.innerHeight }),
      /** 指针移到元素上：from 是它刚离开的元素（同一棵 React 树里的），不给就是从外面进来。 */
      hover: (target, from) => act(() => {
        if (from) fire(from, 'pointerout', { relatedTarget: target })
        else fire(target, 'pointerover', { relatedTarget: null })
      }),
      /** 指针离开元素，去了外面。 */
      unhover: (target) => act(() => { fire(target, 'pointerout', { relatedTarget: null }) }),
      /** 在小人上点一下（没有移动）：按下、松开、click（指针点出来的 click，detail 是 1）。 */
      tap: (target, at = {}) => act(() => {
        fire(target, 'pointerdown', { clientX: at.x ?? 0, clientY: at.y ?? 0 })
        fire(target, 'pointerup', { clientX: at.x ?? 0, clientY: at.y ?? 0 })
        fire(target, 'click', { clientX: at.x ?? 0, clientY: at.y ?? 0, detail: 1 })
      }),
      /** 只有那一下 click，是指针点出来的（detail 是 1）：浏览器在 pointerup 之后补发的就是这种。键盘按出来的用 element.click()，detail 是 0。 */
      pointerClick: (target) => act(() => { fire(target, 'click', { detail: 1 }) }),
      /** 宿主自己的弹窗开在最上面 / 关掉了（往弹窗层栈上压一层不在本插件里的元素）。 */
      hostModal: (open) => {
        const index = layers.findIndex((layer) => layer.host)
        if (open && index === -1) layers.push({ host: true, element: win.document.createElement('div'), close: () => {} })
        if (!open && index !== -1) layers.splice(index, 1)
      },
      /** 弹窗层栈此刻的深度（本插件的弹窗 + 宿主的）。 */
      modalLayers: () => layers.length,
      /**
       * 单个指针事件（拖动要一步一步来）。按下与移动时主键是按着的（buttons 为 1，和浏览器里拖动时一样）；
       * at.buttons 可以改，比如 0 表示「主键已经松开」的移动。
       */
      pointer: (target, type, at = {}) => act(() => {
        fire(target, type, { clientX: at.x ?? 0, clientY: at.y ?? 0, buttons: at.buttons ?? (type === 'pointerdown' || type === 'pointermove' ? 1 : 0) })
      }),
      /** 改窗口大小并发 resize。 */
      resize: (width, height) => act(() => {
        win.innerWidth = width
        win.innerHeight = height
        win.dispatchEvent(new win.Event('resize'))
      }),
      settle: () => act(() => {}),
      /** 点一下：先 pointerdown / mousedown（弹层靠它判断点在外面），再 click。 */
      click: (target) => act(() => {
        const element = resolve(target)
        for (const type of ['pointerdown', 'mousedown', 'mouseup']) element.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true }))
        element.click()
      }),
      /** 只按下不点（点在遮罩 / 弹层外面）。 */
      pointerDown: (target) => act(() => {
        const element = resolve(target)
        for (const type of ['pointerdown', 'mousedown']) element.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true }))
      }),
      type: (target, value) => act(() => {
        const element = resolve(target)
        element.focus()
        // 用原型上的 setter 写值：React 受控的输入框自己盯着实例上的 value，直接赋值它会以为没有变。
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, value)
        element.dispatchEvent(new win.Event('input', { bubbles: true }))
      }),
      /** 在下拉框里选一项。 */
      choose: (target, value) => act(() => {
        const element = resolve(target)
        Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value').set.call(element, value)
        element.dispatchEvent(new win.Event('change', { bubbles: true }))
      }),
      /**
       * 按一个键。返回这次按键最后有没有被用掉（defaultPrevented）。
       * init.consumed：轮到本插件之前，别处已经把它用掉了（宿主的某一层先处理了这次 Esc）。
       * init.repeat：按住不放时的自动重复；init.shiftKey / ctrlKey / altKey / metaKey：同时按着的修饰键。
       */
      press: async (key, target, init = {}) => {
        let event = null
        await act(() => {
          const element = target ? resolve(target) : (win.document.activeElement || win.document.body)
          event = new win.KeyboardEvent('keydown', {
            key, bubbles: true, cancelable: true, repeat: init.repeat === true,
            shiftKey: init.shiftKey === true, ctrlKey: init.ctrlKey === true, altKey: init.altKey === true, metaKey: init.metaKey === true,
          })
          if (init.consumed) event.preventDefault()
          element.dispatchEvent(event)
        })
        return event.defaultPrevented
      },
      focus: (target) => act(() => { resolve(target).focus() }),
      /** 推进假时钟；每个到点的定时器各自在一次 act 里触发，React 的副作用来得及登记下一个定时器。 */
      async advance(ms) {
        const target = clock.now + ms
        for (;;) {
          const timer = clock.due(target)
          if (timer === null) break
          await act(() => { clock.fire(timer) })
        }
        await act(() => { clock.set(target) })
      },
      act,
      text: () => container.textContent,
      overlayText: () => overlay.textContent,
      outline: () => outline(container).join('\n'),
      overlayOutline: () => outline(overlay, 0, [], { styles: true }).join('\n'),
    }
  }

  return { start, record: loaded[0], loaded, leaked, source, noise, React }
}
