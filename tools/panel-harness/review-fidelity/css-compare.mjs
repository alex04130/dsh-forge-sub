// Review probe (fidelity lens): cascade the prototype's CSS and the rebuilt client's CSS over the same
// probe elements and print every property whose cascaded value differs.
// Read-only: loads client/index.js only to obtain its stylesheet text.
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'

const PROTO = '/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad/proto'
const CLIENT = '/home/alex/.dsh/forge-subscription/client/index.js'

// ── stylesheet texts ──
const head = readFileSync(PROTO + '/00-head-and-css.html', 'utf8').split('\n')
const slice = (from, to) => head.slice(from - 1, to).join('\n')
const hub = readFileSync(PROTO + '/06-hub-archived.js', 'utf8')
const sbhCss = hub.slice(hub.indexOf('const CSS = `') + 'const CSS = `'.length, hub.indexOf('`', hub.indexOf('const CSS = `') + 20))
// document order in the prototype: static head styles (p-*, then bubble block), then the runtime-injected sbh sheet
const protoCss = ['* { box-sizing:border-box; }', slice(776, 908), slice(1120, 1158), sbhCss].join('\n')

const loaded = []
const sandboxWindow = { __ModuleLoader__: { load: (record) => loaded.push(record) } }
vm.runInNewContext(readFileSync(CLIENT, 'utf8'), { window: sandboxWindow })
const sheets = loaded[0].meta().stylesheets
const rebuiltCss = Object.values(sheets).map((sheet) => sheet.text()).join('\n')

// ── tiny CSS parser (flat rules + one level of at-rules) ──
function parse(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = []
  const keyframes = {}
  let order = 0
  const walk = (source, at) => {
    let i = 0
    while (i < source.length) {
      const open = source.indexOf('{', i)
      if (open === -1) break
      const prelude = source.slice(i, open).trim()
      let depth = 1
      let j = open + 1
      while (j < source.length && depth > 0) { if (source[j] === '{') depth += 1; else if (source[j] === '}') depth -= 1; j += 1 }
      const body = source.slice(open + 1, j - 1)
      if (prelude.startsWith('@keyframes')) keyframes[prelude.replace('@keyframes', '').trim()] = body.replace(/\s+/g, '')
      else if (prelude.startsWith('@')) walk(body, prelude.replace(/\s+/g, ' '))
      else {
        const decls = []
        for (const part of splitTop(body, ';')) {
          const colon = part.indexOf(':')
          if (colon === -1) continue
          let value = part.slice(colon + 1).trim()
          const important = /!important$/.test(value)
          if (important) value = value.replace(/\s*!important$/, '')
          decls.push({ prop: part.slice(0, colon).trim().toLowerCase(), value, important })
        }
        for (const selector of splitTop(prelude, ',')) rules.push({ selector: selector.trim().replace(/\s+/g, ' '), decls, order: order += 1, at })
      }
      i = j
    }
  }
  walk(text, null)
  return { rules, keyframes }
}
function splitTop(source, separator) {
  const out = []
  let depth = 0
  let current = ''
  for (const ch of source) {
    if (ch === '(' || ch === '[') depth += 1
    else if (ch === ')' || ch === ']') depth -= 1
    if (ch === separator && depth === 0) { out.push(current); current = '' } else current += ch
  }
  if (current.trim() !== '') out.push(current)
  return out
}
function specificity(selector) {
  let s = selector.replace(/:not\(([^()]*)\)/g, '$1').replace(/::[\w-]+/g, ' pseudoelement')
  const ids = (s.match(/#[\w-]+/g) || []).length
  const attrs = (s.match(/\[[^\]]*\]/g) || []).length
  s = s.replace(/\[[^\]]*\]/g, '')
  const classes = (s.match(/\.[\w-]+/g) || []).length
  const pseudo = (s.match(/:[\w-]+(\([^)]*\))?/g) || []).length
  s = s.replace(/[.#:][\w-]+(\([^)]*\))?/g, ' ')
  const tags = (s.match(/[a-zA-Z][\w-]*/g) || []).length
  return ids * 10000 + (classes + attrs + pseudo) * 100 + tags
}

// ── shorthand expansion (enough for these sheets) ──
const SIDES = ['top', 'right', 'bottom', 'left']
function box(values) {
  const v = splitTop(values.replace(/\s+/g, ' ').trim(), ' ').filter(Boolean)
  return [v[0], v[1] ?? v[0], v[2] ?? v[0], v[3] ?? v[1] ?? v[0]]
}
function expand(prop, value) {
  const out = {}
  if (prop === 'margin' || prop === 'padding') box(value).forEach((v, i) => { out[prop + '-' + SIDES[i]] = v })
  else if (prop === 'border') {
    const parts = splitTop(value.trim(), ' ').filter(Boolean)
    let width = 'medium'; let style = 'none'; let color = 'currentcolor'
    if (value.trim() === '0' || value.trim() === 'none') { width = '0'; style = 'none' } else for (const part of parts) {
      if (/^(solid|dashed|dotted|none|double)$/.test(part)) style = part
      else if (/^[\d.]/.test(part)) width = part
      else color = part
    }
    out['border-width'] = width; out['border-style'] = style; out['border-color'] = color
  } else if (prop === 'font') {
    for (const name of ['font-size', 'font-weight', 'line-height', 'font-family', 'font-variant-numeric']) out[name] = 'font(' + value + ')'
  } else if (prop === 'flex') {
    const parts = value.trim().split(/\s+/)
    if (value.trim() === 'none') { out['flex-grow'] = '0'; out['flex-shrink'] = '0'; out['flex-basis'] = 'auto' }
    else if (parts.length === 1) { out['flex-grow'] = parts[0]; out['flex-shrink'] = '1'; out['flex-basis'] = '0%' }
    else { out['flex-grow'] = parts[0]; out['flex-shrink'] = parts[1]; out['flex-basis'] = parts[2] ?? '0%' }
  } else if (prop === 'gap') {
    const parts = splitTop(value.trim(), ' ').filter(Boolean)
    out['row-gap'] = parts[0]; out['column-gap'] = parts[1] ?? parts[0]
  } else if (prop === 'background') out['background-color'] = value
  else if (prop === 'overflow') { const parts = value.trim().split(/\s+/); out['overflow-x'] = parts[0]; out['overflow-y'] = parts[1] ?? parts[0] }
  else if (prop === 'inset') box(value).forEach((v, i) => { out[SIDES[i]] = v })
  else if (prop === 'outline') out.outline = value
  else if (prop === 'place-items') { out['align-items'] = value; out['justify-items'] = value }
  else out[prop] = value
  return out
}
const RENAMES = { 'p-enter': 'fsub-enter', 'p-spin': 'fsub-spin', 'sbh-spin': 'fsub-spin', 'sbh-page-in': 'fsub-page-in', 'pet-tap': 'fsub-pet-tap' }
function normalize(value) {
  let v = String(value).trim().toLowerCase().replace(/\s+/g, ' ').replace(/\s*,\s*/g, ',').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')')
  v = v.replace(/(^|[^\d.])0+\.(\d)/g, '$1.$2').replace(/\s*\/\s*/g, '/')
  for (const [from, to] of Object.entries(RENAMES)) v = v.replace(new RegExp('(^|\\s)' + from + '(\\s|$)'), '$1' + to + '$2')
  return v
}

const INHERITED = ['color', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'font-family', 'text-align', 'cursor', 'white-space', 'font-variant-numeric', 'pointer-events', 'overflow-wrap', 'word-break']
const STATES = [':hover', ':active', ':focus-visible', ':focus']

function cascade(sheet, element, state) {
  const winners = {}
  const consider = (prop, value, weight) => {
    for (const [name, v] of Object.entries(expand(prop, value))) if (!winners[name] || weight >= winners[name].weight) winners[name] = { value: v, weight }
  }
  for (const rule of sheet.rules) {
    if (rule.at !== null && !/prefers-reduced-motion/.test(rule.at) === false) continue
    if (rule.at !== null) continue // base layout only: responsive blocks are compared as text below
    let selector = rule.selector
    if (selector.includes('::')) continue
    const used = STATES.filter((name) => selector.includes(name))
    if (used.some((name) => name !== state)) continue
    if (state !== null && used.length === 0) { /* base rules still apply in a state pass */ }
    if (state !== null) selector = selector.split(state).join('')
    let hit = false
    try { hit = element.matches(selector) } catch (_) { hit = false }
    if (!hit) continue
    for (const decl of rule.decls) consider(decl.prop, decl.value, (decl.important ? 1e12 : 0) + specificity(rule.selector) * 1e5 + rule.order)
  }
  const inline = element.getAttribute('style')
  if (inline) for (const part of splitTop(inline, ';')) {
    const colon = part.indexOf(':')
    if (colon !== -1) consider(part.slice(0, colon).trim().toLowerCase(), part.slice(colon + 1).trim(), 1e11)
  }
  return Object.fromEntries(Object.entries(winners).map(([name, w]) => [name, w.value]))
}

function resolved(sheet, element, state) {
  // custom properties: nearest ancestor-or-self that declares them
  const chain = []
  for (let node = element; node && node.nodeType === 1; node = node.parentElement) chain.push(cascade(sheet, node, node === element ? state : null))
  const lookup = (name) => { for (const level of chain) if (level[name] !== undefined) return level[name]; return null }
  const substitute = (value, depth = 0) => String(value).replace(/var\((--p-[\w-]+)\)/g, (whole, name) => {
    const found = lookup(name)
    return found === null || depth > 5 ? whole : substitute(found, depth + 1)
  })
  const own = {}
  for (const [name, value] of Object.entries(chain[0])) if (!name.startsWith('--')) own[name] = normalize(substitute(value))
  for (const name of INHERITED) {
    for (let level = 0; level < chain.length; level += 1) {
      const value = chain[level][name]
      if (value === undefined || value === 'inherit' || /^font\(inherit\)$/.test(value)) continue
      own[name] = normalize(substitute(value)); break
    }
    if (own[name] !== undefined && /^(inherit|font\(inherit\))$/.test(own[name])) delete own[name]
  }
  return own
}

// ── probe documents ──
const MAIN = `
<header class="p-page-head" data-probe="page-head"><h1 data-probe="page-h1">t</h1>
 <div class="p-head-actions" data-probe="head-actions"><span class="p-updated" data-probe="updated">u</span>
  <button type="button" class="p-icon-button" data-probe="icon-button"><svg data-probe="icon-svg"></svg></button>
  <button type="button" class="p-icon-button is-busy" disabled data-probe="icon-button-busy"><svg data-probe="icon-svg-busy"></svg></button>
  <div class="p-menu-anchor" data-probe="menu-anchor"><button type="button" class="p-icon-button" aria-expanded="true"></button>
   <div class="p-popover" data-probe="popover"><h2 data-probe="popover-h2">f</h2>
    <div class="p-float-controls" data-probe="float-controls">
     <div class="p-float-row" data-probe="float-row"><img data-probe="float-row-img"><span data-probe="float-row-name">D</span><button type="button" class="p-switch" role="switch" aria-checked="true" data-probe="switch-on"><i data-probe="switch-on-i"></i></button></div>
     <div class="p-float-row"><img><span>K</span><button type="button" class="p-switch" role="switch" aria-checked="false" data-probe="switch-off"><i data-probe="switch-off-i"></i></button></div>
    </div></div></div></div></header>
<nav class="p-picker" data-probe="picker">
 <button type="button" class="p-choice" aria-pressed="true" data-probe="choice-on"><img data-probe="choice-on-img"><span data-probe="choice-on-span">D</span></button>
 <button type="button" class="p-choice" aria-pressed="false" data-probe="choice-off"><img data-probe="choice-off-img"><span data-probe="choice-off-span">K</span></button></nav>
<div class="p-feature" data-probe="feature"><div class="p-hero" role="button" tabindex="0" data-probe="hero">
 <div class="p-art" data-probe="art"><img data-probe="art-img"></div>
 <div class="p-hero-info" data-probe="hero-info">
  <div class="p-hero-heading" data-probe="hero-heading"><h2 data-probe="hero-h2">D</h2><span class="p-count" data-probe="hero-count">1</span></div>
  <div class="p-money" data-probe="money"><div data-probe="money-item"><span class="p-currency" data-probe="currency">USD</span><strong data-probe="money-strong">1</strong></div></div>
  <div class="p-source-label" data-probe="source-label">O</div>
  <div class="p-windows" data-many="true" data-probe="windows-many">
   <div class="p-window" data-probe="window"><div class="p-window-head" data-probe="window-head"><span data-probe="window-label">5</span><span data-tone="normal" data-probe="window-pct-normal">r</span></div><div class="p-track" data-probe="track"><i data-tone="normal" data-probe="track-i-normal"></i></div><span class="p-reset" data-probe="reset">r</span></div>
   <div class="p-window"><div class="p-window-head"><span>w</span><span data-tone="warn" data-probe="window-pct-warn">r</span></div><div class="p-track"><i data-tone="warn" data-probe="track-i-warn"></i></div></div>
   <div class="p-window"><div class="p-window-head"><span>m</span><span data-tone="danger" data-probe="window-pct-danger">r</span></div><div class="p-track"><i data-tone="danger" data-probe="track-i-danger"></i></div></div></div>
  <div class="p-windows" data-many="false" data-probe="windows-few"></div>
  <div class="p-empty" data-probe="empty">e</div></div></div></div>
<div class="p-summary-grid" data-probe="summary-grid">
 <button type="button" class="p-summary" data-probe="summary"><span class="p-summary-head" data-probe="summary-head"><span class="p-summary-name" data-probe="summary-name"><i class="p-status" data-probe="status"></i>K</span><span class="p-count" data-probe="summary-count">1</span></span>
  <strong class="p-summary-value" data-tone="normal" data-probe="summary-value-normal">r</strong><span class="p-summary-sub" data-probe="summary-sub">s</span></button>
 <button type="button" class="p-summary"><strong class="p-summary-value" data-tone="warn" data-probe="summary-value-warn"></strong></button>
 <button type="button" class="p-summary"><strong class="p-summary-value" data-tone="danger" data-probe="summary-value-danger"></strong></button></div>`

const GROUPS = (prefix) => `
 <div class="sbh-group ok" data-probe="${prefix}group-ok"><span class="label" data-probe="${prefix}group-label">l</span><span class="pct neutral" data-probe="${prefix}pct-neutral">p</span><div class="sbh-bar" role="img" data-probe="${prefix}bar"><i data-probe="${prefix}bar-i"></i></div><span class="sbh-reset" data-probe="${prefix}sbh-reset">r</span></div>
 <div class="sbh-group warn"><span class="label">l</span><span class="pct warn" data-probe="${prefix}pct-warn">p</span><div class="sbh-bar warn" data-probe="${prefix}bar-warn"><i data-probe="${prefix}bar-warn-i"></i></div></div>
 <div class="sbh-group danger"><span class="label">l</span><span class="pct danger" data-probe="${prefix}pct-danger">p</span><div class="sbh-bar danger" data-probe="${prefix}bar-danger"><i data-probe="${prefix}bar-danger-i"></i></div></div>`

const modal = (proto) => `
<div class="sbh-modal" data-probe="modal"><div class="sbh-modal-panel" role="dialog" ${proto ? 'style="width:min(560px, 92vw)"' : ''} data-probe="modal-panel"><div class="sbh-flow" data-probe="flow">
 <div class="sbh-head" data-probe="flow-head"><h1 class="sbh-flow-title" data-probe="flow-title">t</h1></div>
 <div class="sbh-flow-row" data-probe="flow-row"><span class="sbh-spinner" data-probe="spinner"></span><span data-probe="flow-row-span">s</span></div>
 <div class="sbh-flow-row${proto ? '" style="flex-direction:column;align-items:stretch;gap:6px' : ' fsub-stack'}" data-probe="flow-row-stack"><span>l</span><input class="sbh-flow-link sbh-input" ${proto ? 'style="max-width:100%"' : ''} readonly data-probe="link-input"><a class="sbh-flow-link" data-probe="link-a">o</a></div>
 <div class="sbh-flow-row" ${proto ? 'style="align-items:flex-start"' : ''} data-probe="flow-row-code"><input class="sbh-input" ${proto ? 'style="max-width:100%;flex:1"' : ''} data-probe="code-input"><button type="button" class="sbh-btn" data-probe="submit-btn">s</button><button type="button" class="sbh-btn" disabled data-probe="submit-btn-disabled">s</button></div>
 <span class="sbh-flow-code" data-probe="flow-code">c</span>
 <div class="sbh-err" data-probe="flow-err">e</div>
 <div class="sbh-flow-actions" data-probe="flow-actions"><button type="button" class="sbh-btn ghost" data-probe="cancel-btn">c</button></div></div></div></div>`

const detail = (proto) => `
<div class="sbh-page sbh-detail-page" data-probe="sbh-page">
 <header class="sbh-head" data-probe="sbh-head"><button type="button" class="sbh-btn ghost" data-probe="btn-ghost">b</button><h1 data-probe="detail-h1">t</h1><span class="sbh-updated" data-probe="sbh-updated">u</span>
  <button type="button" class="sbh-btn" data-probe="btn">r</button><button type="button" class="sbh-btn" disabled data-probe="btn-disabled">r</button></header>
 <div class="p-detail-content" data-probe="detail-content">
  <div class="sbh-login-notice" data-probe="login-notice">n</div>
  <div class="p-quota-toolbar" data-probe="toolbar"><span class="p-count" data-probe="toolbar-count">2</span><div class="p-quota-actions" data-probe="toolbar-actions"><button type="button" class="sbh-btn p-action-primary" data-probe="btn-primary">n</button></div></div>
  <div class="p-quota-toolbar"><h2 class="p-total-label" data-probe="toolbar-h2">O</h2></div>
  <section class="sbh-section p-total-section" data-probe="total-section"><h2 class="p-total-label" data-probe="total-label">t</h2>${GROUPS('')}</section>
  <section class="sbh-account" data-probe="account"><div class="sbh-account-head" data-probe="account-head">
    <span class="sbh-dot" data-probe="dot"></span><span class="sbh-dot off" data-probe="dot-off"></span><span class="sbh-dot warn" data-probe="dot-warn"></span><span class="sbh-dot danger" data-probe="dot-danger"></span>
    <span class="sbh-name" data-probe="name">P</span><span class="sbh-badge active" data-probe="badge-active">c</span><span class="sbh-badge" data-probe="badge">p</span><span class="sbh-badge warn" data-probe="badge-warn">w</span><span class="sbh-badge off" data-probe="badge-off">o</span>
    <span class="sbh-email" ${proto ? 'style="margin-left:auto"' : ''} data-probe="email">e</span></div>
   <div class="sbh-err" data-probe="err">x</div><div class="sbh-empty" data-probe="sbh-empty">p</div>
   <div class="p-money" data-probe="detail-money"><div><span class="p-currency" data-probe="detail-currency">USD</span><strong data-probe="detail-money-strong">1</strong></div></div>
   ${GROUPS('acc-')}
   <div class="sbh-acc-actions" data-probe="acc-actions"><button type="button" class="sbh-mini" data-probe="mini">s</button><button type="button" class="sbh-mini danger" data-probe="mini-danger">r</button><button type="button" class="sbh-mini" disabled data-probe="mini-disabled">x</button></div></section>
  <section class="sbh-account muted" data-probe="account-muted"></section>
  ${proto ? modal(true) : ''}
 </div></div>`

const bubble = (proto, expanded) => `
<div class="sbh-float" style="left:800px;top:600px;z-index:62" data-probe="float">
 ${proto ? '' : '<button type="button" class="sbh-pet-hit" data-probe="pet-hit"><img class="sbh-pet" data-probe="pet"></button><button type="button" class="sbh-pet-hit is-grabbed" data-probe="pet-hit-grabbed"></button><button type="button" class="sbh-pet-hit bounce" data-probe="pet-hit-bounce"></button>'}
 <section class="sbh-bubble p-bubble${expanded ? ' is-expanded' : ''}" ${proto ? 'style="position:fixed"' : ''} data-probe="bubble">
  <div class="sbh-bubble-body p-bubble-summary p-bubble-toggle" role="button" tabindex="0" data-probe="bubble-summary">
   <div class="sbh-group-title" data-probe="group-title"><b data-probe="group-title-b">O</b></div>
   <div class="p-bubble-money-row" data-probe="money-row"><div class="sbh-money" data-probe="sbh-money"><span class="cur" data-probe="cur">USD</span><span class="amt" data-probe="amt">1</span></div></div>
   ${GROUPS('b-')}
   <div class="sbh-bubble-note" data-probe="bubble-note">n</div></div>
  ${proto ? '<div class="p-bubble-viewport">' : ''}
  <div class="p-bubble-accounts" data-probe="bubble-accounts">
   <article class="p-bubble-account" data-probe="bubble-account"><button ${proto ? '' : 'type="button"'} class="p-bubble-account-title" data-probe="account-title"><strong data-probe="account-title-strong">W</strong><span class="sbh-badge active" data-probe="b-badge-active">c</span><span class="p-bubble-account-metrics" data-probe="metrics">m</span></button>
    <div class="p-bubble-account-detail" data-probe="account-detail"><div data-probe="account-detail-inner">
     <div class="p-bubble-money-row"><div class="p-bubble-balance" data-probe="bubble-balance"><span data-probe="bubble-balance-unit">USD</span><strong data-probe="bubble-balance-strong">1</strong></div></div>
     <div class="p-bubble-window" data-probe="bubble-window"><div data-probe="bubble-window-head"><span data-probe="bubble-window-label">5h</span><span data-tone="warn" data-probe="bubble-window-pct">r</span></div><div class="p-bubble-track" data-probe="bubble-track"><i data-tone="normal" data-probe="bubble-track-i"></i><i data-tone="warn" data-probe="bubble-track-i-warn"></i><i data-tone="danger" data-probe="bubble-track-i-danger"></i></div><span class="p-bubble-reset" data-probe="bubble-reset">x</span></div></div></div></article>
   <article class="p-bubble-account" data-probe="bubble-account-last"><button class="p-bubble-account-title"><strong>S</strong></button></article></div>
  ${proto ? '</div>' : ''}
 </section>
 ${proto ? '<button type="button" class="sbh-pet-hit" style="background:transparent;border:0;padding:0;appearance:none" data-probe="pet-hit"><img class="sbh-pet" data-probe="pet"></button><button type="button" class="sbh-pet-hit is-grabbed" style="background:transparent;border:0;padding:0;appearance:none" data-probe="pet-hit-grabbed"></button><button type="button" class="sbh-pet-hit bounce" style="background:transparent;border:0;padding:0;appearance:none" data-probe="pet-hit-bounce"></button>' : ''}
</div>`

const protoDoc = (expanded) => `<body><main id="root"><div class="p-page">${MAIN}</div><div class="polish-detail p-page">${detail(true)}</div></main><div id="overlay">${bubble(true, expanded)}</div></body>`
const rebuiltDoc = (expanded) => `<body><div class="fsub-root fsub-panel"><div class="fsub-scroll"><div class="p-page fsub-main">${MAIN.replace('class="p-status"', 'class="p-status" data-state="available"')}</div><div class="polish-detail p-page">${detail(false)}</div></div>${modal(false)}</div><div class="fsub-root fsub-float-layer">${bubble(false, expanded)}</div></body>`

const proto = parse(protoCss)
const rebuilt = parse(rebuiltCss)
const lines = []
let count = 0
for (const expanded of [false, true]) {
  const a = new JSDOM(protoDoc(expanded)).window.document
  const b = new JSDOM(rebuiltDoc(expanded)).window.document
  for (const state of [null, ':hover', ':active', ':focus-visible']) {
    for (const left of a.querySelectorAll('[data-probe]')) {
      const name = left.getAttribute('data-probe')
      if (expanded && !/bubble|account-detail|accounts/.test(name)) continue
      const right = b.querySelector('[data-probe="' + name + '"]')
      if (!right) { lines.push('?? no rebuilt probe ' + name); continue }
      const x = resolved(proto, left, state)
      const y = resolved(rebuilt, right, state)
      if (state !== null) {
        // only report what the state changes relative to base
        const x0 = resolved(proto, left, null); const y0 = resolved(rebuilt, right, null)
        for (const key of Object.keys({ ...x, ...y })) if (x[key] === x0[key] && y[key] === y0[key]) { delete x[key]; delete y[key] }
      }
      for (const key of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) {
        if (x[key] === y[key]) continue
        count += 1
        lines.push(`${expanded ? '[expanded] ' : ''}${state ?? 'base'}  ${name}  ${key}:  proto=${x[key] ?? '(unset)'}  rebuilt=${y[key] ?? '(unset)'}`)
      }
    }
  }
}
console.log(lines.join('\n'))
console.log('\n# keyframes')
for (const [name, body] of Object.entries(proto.keyframes)) {
  const other = rebuilt.keyframes[RENAMES[name] ?? name]
  if (other === undefined) console.log('proto-only keyframes ' + name)
  else if (normalize(other) !== normalize(body)) console.log('keyframes differ ' + name + '\n  proto   ' + body + '\n  rebuilt ' + other)
}
console.log('\n# at-rules (rebuilt)')
for (const at of new Set(rebuilt.rules.filter((rule) => rule.at).map((rule) => rule.at))) console.log(at)
console.log('\n# at-rules (proto)')
for (const at of new Set(proto.rules.filter((rule) => rule.at).map((rule) => rule.at))) console.log(at)
console.log('\ndifferences: ' + count)
