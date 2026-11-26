// Probe D: bubble closing rules under unusual sequences.
import { probe, report, fixtures, allOn, pet, petButton, bubble, anyBubble } from './lib.mjs'

const open = (app) => bubble(app) !== null

await probe('D1 leave pet → 5 s', { inventory: fixtures.full(), storage: allOn() }, async (app) => {
  await app.mountOverlay()
  const p = petButton(app, 'gpt')
  await app.hover(p)
  await app.tap(pet(app, 'gpt'))
  const log = ['after tap open=' + open(app)]
  await app.advance(20000)
  log.push('20 s with pointer on mascot open=' + open(app))
  await app.unhover(p)
  await app.advance(4999)
  log.push('4999 ms after leaving open=' + open(app))
  await app.advance(2)
  log.push('5001 ms after leaving open=' + open(app))
  report('D1', 'info', log.join('\n'))
})

await probe('D2 pet → bubble → expand → stay → leave', { inventory: fixtures.full(), storage: allOn() }, async (app) => {
  await app.mountOverlay()
  const p = petButton(app, 'gpt')
  await app.hover(p)
  await app.tap(pet(app, 'gpt'))
  const b = bubble(app)
  await app.unhover(p)
  await app.advance(3000)
  await app.hover(b)
  await app.advance(10000)
  const log = ['pointer in bubble 10 s open=' + open(app)]
  await app.pointerClick(b)
  log.push('expanded=' + bubble(app).classList.contains('is-expanded'))
  await app.advance(30000)
  log.push('expanded, pointer inside 30 s open=' + open(app))
  await app.unhover(bubble(app))
  await app.advance(4999)
  log.push('4999 after leaving expanded open=' + open(app))
  await app.advance(2)
  log.push('5001 after leaving expanded open=' + open(app))
  report('D2', 'info', log.join('\n'))
})

await probe('D3 Esc with pointer inside, reopen, leave', { inventory: fixtures.full(), storage: allOn() }, async (app) => {
  await app.mountOverlay()
  const p = petButton(app, 'gpt')
  await app.hover(p)
  await app.tap(pet(app, 'gpt'))
  await app.unhover(p)
  await app.hover(bubble(app))
  await app.pointerClick(bubble(app))
  const consumed = await app.press('Escape')
  const log = ['Esc consumed=' + consumed + ' open=' + open(app)]
  await app.advance(300)
  log.push('bubble node after exit=' + (anyBubble(app) !== null))
  // pointer never "left" the old bubble (it was unmounted under it). Now the user taps the mascot again via keyboard.
  await app.act(() => { petButton(app, 'gpt').click() })
  log.push('reopened=' + open(app))
  await app.advance(4999)
  log.push('4999 open=' + open(app))
  await app.advance(2)
  log.push('5001 open=' + open(app))
  report('D3', 'info', log.join('\n'))
})

await probe('D4 outside click, other mascot, same mascot', { inventory: fixtures.full(), storage: allOn() }, async (app) => {
  await app.mountOverlay()
  await app.tap(pet(app, 'gpt'))
  const log = []
  await app.tap(pet(app, 'gpt'))
  log.push('tap same mascot again open=' + open(app))
  await app.tap(pet(app, 'kimi'))
  await app.advance(300)
  log.push('tap another → open bubble belongs to ' + bubble(app)?.closest('.sbh-float')?.getAttribute('data-mascot') + ', count=' + app.o$$('.sbh-bubble').length)
  await app.pointerDown(document.body)
  log.push('pointerdown on body open=' + open(app))
  report('D4', 'info', log.join('\n'))
})

await probe('D5 page comes to the foreground while a bubble is open', { inventory: fixtures.full(), storage: allOn() }, async (app) => {
  await app.mountOverlay()
  const p = petButton(app, 'gpt')
  await app.hover(p)
  await app.tap(pet(app, 'gpt'))
  await app.mount()
  const log = ['page mounted: overlay children=' + app.overlay.children.length]
  await app.unmountPanel()
  await app.advance(300)
  log.push('page gone: pets=' + app.o$$('.sbh-float').length + ' bubble=' + (anyBubble(app) !== null))
  // keyboard-open now: pointer state must not be stuck on "hovering gpt"
  await app.act(() => { petButton(app, 'gpt').click() })
  await app.advance(5001)
  log.push('keyboard-opened after returning, 5001 ms → open=' + open(app))
  report('D5', 'info', log.join('\n'))
})

await probe('D6 keyboard: focus inside bubble', { inventory: fixtures.full(), storage: allOn() }, async (app) => {
  await app.mountOverlay()
  await app.act(() => { petButton(app, 'gpt').click() })
  const summary = bubble(app).querySelector('.p-bubble-summary')
  await app.advance(3000)
  await app.focus(summary)
  await app.advance(4999)
  const log = ['focus at 3 s, +4999 open=' + open(app)]
  await app.advance(2)
  log.push('+5001 open=' + open(app) + ' focus now on ' + (document.activeElement?.className ?? 'none'))
  report('D6', 'info', log.join('\n'))
})

await probe('D7 dragging the open mascot / another mascot', { inventory: fixtures.full(), storage: allOn() }, async (app) => {
  await app.mountOverlay()
  await app.tap(pet(app, 'gpt'))
  const other = pet(app, 'kimi')
  await app.pointer(other, 'pointerdown', { x: 900, y: 560 })
  await app.pointer(other, 'pointermove', { x: 700, y: 400 })
  const log = ['dragging another mascot: bubble open=' + open(app)]
  await app.pointer(other, 'pointerup', { x: 700, y: 400 })
  await app.pointerClick(other)
  log.push('after drop: open=' + open(app) + ' owner=' + bubble(app)?.closest('.sbh-float')?.getAttribute('data-mascot'))
  const own = pet(app, 'gpt')
  await app.pointer(own, 'pointerdown', { x: 900, y: 440 })
  await app.pointer(own, 'pointermove', { x: 600, y: 300 })
  log.push('dragging the open one: open=' + open(app))
  await app.pointer(own, 'pointerup', { x: 600, y: 300 })
  await app.pointerClick(own)
  await app.advance(400)
  log.push('after drop + click: open=' + open(app))
  report('D7', 'info', log.join('\n'))
})
