// Review probes, batch 2: storage, drag, Esc key repeat / modifiers.
process.env.TZ = 'Asia/Shanghai'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const { createRuntime } = await import('../lib/env.mjs')
const fixtures = await import('../fixtures/inventory.mjs')
const runtime = await createRuntime(join(here, '..', '..', '..', 'client', 'index.js'))
const say = (...a) => process.stdout.write(a.join(' ') + '\n')
const only = process.argv[2] ?? null
const KEY = 'forge-subscription.float.v1'

async function probe(name, options, body) {
  if (only && !name.startsWith(only)) return
  say('\n=== ' + name + ' ===')
  const app = await runtime.start(options)
  const h = {
    app, host: app.host,
    count: (path) => app.host.calls.filter((c) => c.path === path).length,
    method: (p, m) => app.need('[data-provider="' + p + '"] [data-method="' + m + '"]'),
    async openDetail(id) {
      const card = app.$('.p-summary[data-series="' + id + '"]')
      if (card !== null) { await app.click(card); return }
      await app.click(app.$$('.p-choice')[['whale', 'kimi', 'gpt', 'xiaoke', 'gemini', 'fox', 'grok'].indexOf(id)])
      await app.click('.p-hero')
    },
    pets: () => app.o$$('.sbh-float').map((el) => el.getAttribute('data-mascot') + '@' + el.style.left + ',' + el.style.top),
  }
  try { await body(h) } catch (error) { say('THROWN:', error && error.stack ? error.stack : String(error)) }
  try { await app.unmount() } catch (error) { say('unmount threw', String(error)) }
  say('timers left after unmount:', JSON.stringify(app.clock.pending()), '| noise:', JSON.stringify(app.noise.slice(0, 5)))
}

// E1. corrupted storage values
for (const raw of ['{not json', 'null', '[]', '"x"', '{"enabled":"whale","pos":[]}', '{"enabled":["whale","whale","nope",3],"pos":{"whale":{"x":"1","y":2},"gpt":{"x":1e9,"y":-5}}}', '{"enabled":["gpt"],"pos":"abc"}', '{"enabled":[],"pos":null}']) {
  await probe('E1-corrupt ' + raw, { inventory: fixtures.full(), storage: { [KEY]: raw } }, async ({ app, pets }) => {
    await app.mountOverlay()
    say('pets:', JSON.stringify(pets()))
  })
}

// E2. storage that throws on every access
await probe('E2-storage-throws', { inventory: fixtures.full() }, async ({ app, pets }) => {
  const proto = Object.getPrototypeOf(window.localStorage)
  const original = { getItem: proto.getItem, setItem: proto.setItem }
  proto.getItem = () => { throw new DOMException('denied', 'SecurityError') }
  proto.setItem = () => { throw new DOMException('denied', 'SecurityError') }
  try {
    await app.mount()
    await app.click('.p-icon-button[aria-label="浮动小人设置"]')
    const switches = () => app.$$('.p-switch').map((b) => b.getAttribute('aria-checked')).join(',')
    say('switches at start:', switches())
    await app.click(app.$$('.p-switch')[2])
    say('after toggling gpt on:', switches(), '| count label:', app.need('.p-popover .p-count').textContent)
    await app.unmountPanel()
    say('overlay pets after leaving the page:', JSON.stringify(pets()))
    const pet = app.oneed('.sbh-float[data-mascot="gpt"] .sbh-pet')
    await app.pointer(pet, 'pointerdown', { x: 900, y: 500 })
    await app.pointer(pet, 'pointermove', { x: 600, y: 300 })
    await app.pointer(pet, 'pointerup', { x: 600, y: 300 })
    say('after drag:', JSON.stringify(pets()))
    await app.mount()
    await app.click('.p-icon-button[aria-label="浮动小人设置"]')
    await app.click(app.$$('.p-switch')[1])
    await app.unmountPanel()
    say('after another toggle (kimi on) positions kept:', JSON.stringify(pets()))
  } finally { proto.getItem = original.getItem; proto.setItem = original.setItem }
})

// E3. only setItem throws (quota), then starts working again
await probe('E3-quota', { inventory: fixtures.full(), storage: { [KEY]: JSON.stringify({ enabled: ['whale', 'gpt'], pos: {} }) } }, async ({ app, pets }) => {
  const proto = Object.getPrototypeOf(window.localStorage)
  const setItem = proto.setItem
  proto.setItem = () => { throw new DOMException('full', 'QuotaExceededError') }
  await app.mountOverlay()
  const pet = app.oneed('.sbh-float[data-mascot="gpt"] .sbh-pet')
  await app.pointer(pet, 'pointerdown', { x: 900, y: 500 })
  await app.pointer(pet, 'pointermove', { x: 600, y: 300 })
  await app.pointer(pet, 'pointerup', { x: 600, y: 300 })
  say('drag with setItem failing:', JSON.stringify(pets()), '| stored:', window.localStorage.getItem(KEY))
  proto.setItem = setItem
  // another tab writes a different state; storage event arrives
  setItem.call(window.localStorage, KEY, JSON.stringify({ enabled: ['kimi'], pos: {} }))
  await app.act(() => { window.dispatchEvent(new window.Event('storage')) })
  say('after another tab wrote {enabled:[kimi]} + storage event:', JSON.stringify(pets()))
})

// F. drag whose pointerup never arrives (capture lost): later hover moves keep dragging
await probe('F-stuck-drag', { inventory: fixtures.full(), storage: { [KEY]: JSON.stringify({ enabled: ['gpt'], pos: {} }) } }, async ({ app, pets }) => {
  await app.mountOverlay()
  const pet = () => app.oneed('.sbh-float[data-mascot="gpt"] .sbh-pet')
  say('start:', JSON.stringify(pets()))
  await app.pointer(pet(), 'pointerdown', { x: 900, y: 650 })
  await app.pointer(pet(), 'pointermove', { x: 700, y: 500 })
  say('dragging:', JSON.stringify(pets()), '| src:', pet().getAttribute('src').split('/').pop(), '| grabbed:', app.oneed('.sbh-pet-hit').className)
  // no pointerup / pointercancel: e.g. capture taken away by the OS, button released elsewhere
  await app.advance(10000)
  const move = new window.MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 300, clientY: 200, buttons: 0 })
  await app.act(() => { pet().dispatchEvent(move) })
  say('10 s later, a plain hover move with buttons=0:', JSON.stringify(pets()), '| src:', pet().getAttribute('src').split('/').pop(), '| grabbed:', app.oneed('.sbh-pet-hit').className, '| stored:', window.localStorage.getItem(KEY))
})

// Q. Esc auto-repeat and modifier chords
await probe('Q-esc-repeat', { inventory: fixtures.full() }, async ({ app, method, openDetail, count }) => {
  await app.mount()
  await openDetail('gpt')
  await app.click(method('chatgpt', 'device'))
  await app.advance(1500)
  const key = async (init) => { let ev; await app.act(() => { ev = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init }); document.body.dispatchEvent(ev) }); return ev.defaultPrevented }
  const where = () => (app.$('[role=dialog]') && app.$('.sbh-modal').getAttribute('data-closing') !== 'true' ? 'modal' : app.$('.sbh-detail-page') ? 'detail' : 'main')
  say('start:', where())
  await key({})
  say('Esc down:', where(), '| cancels =', count('login/cancel'))
  await key({ repeat: true })
  say('same key still held (repeat=true):', where())
  await openDetail('gpt')
  await key({ ctrlKey: true })
  say('Ctrl+Esc on detail:', where())
  await openDetail('gpt')
  await key({ shiftKey: true })
  say('Shift+Esc on detail:', where())
})
