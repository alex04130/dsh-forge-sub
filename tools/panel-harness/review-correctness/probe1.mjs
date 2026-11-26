// Review probes (correctness lens). Read-only against client/index.js; prints observations.
process.env.TZ = 'Asia/Shanghai'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const { createRuntime } = await import('../lib/env.mjs')
const fixtures = await import('../fixtures/inventory.mjs')
const runtime = await createRuntime(join(here, '..', '..', '..', 'client', 'index.js'))
const say = (...a) => process.stdout.write(a.join(' ') + '\n')
const only = process.argv[2] ?? null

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
    state: () => app.$('[data-login-state]')?.textContent ?? null,
    alerts: () => app.$$('.sbh-modal [role=alert]').map((n) => n.textContent),
  }
  try { await body(h) } catch (error) { say('THROWN:', error && error.stack ? error.stack : String(error)) }
  try { await app.unmount() } catch (error) { say('unmount threw', String(error)) }
  const left = app.clock.pending()
  say('timers left after unmount:', JSON.stringify(left), '| noise:', JSON.stringify(app.noise.slice(0, 5)))
}

// A. login/status answers 200 without a `login` object (or a non-JSON 200)
await probe('A-status-malformed', { inventory: fixtures.full() }, async ({ app, host, count, method, openDetail, state, alerts }) => {
  await app.mount()
  await openDetail('gpt')
  await app.click(method('chatgpt', 'device'))
  await app.advance(1500)
  say('after first poll: state =', state(), '| status calls =', count('login/status'))
  host.respondOnce('POST login/status', 200, { ok: true })
  await app.advance(1500)
  const asked = count('login/status')
  say('malformed 200 delivered: state =', state(), '| alerts =', JSON.stringify(alerts()), '| spinner =', app.$('.sbh-spinner') !== null, '| status calls =', asked)
  await app.advance(60000)
  say('60 s later: status calls =', count('login/status'), '(was', asked + ')', '| state =', state(), '| spinner =', app.$('.sbh-spinner') !== null, '| alerts =', JSON.stringify(alerts()))
  say('host session state:', host.session().state)
  host.step({ state: 'authorized' })
  await app.advance(10000)
  say('host would now answer authorized; modal still:', state(), '| dialog open =', app.$('[role=dialog]') !== null)
})

// B. host forgot the login (404): what is left in the modal
await probe('B-detached-controls', { inventory: fixtures.full() }, async ({ app, host, count, method, openDetail, state, alerts }) => {
  await app.mount()
  await openDetail('xiaoke')
  await app.click(method('claude', 'oauth'))
  await app.advance(1500)
  host.forget()
  await app.advance(1500)
  const input = app.$('.sbh-modal input:not([readonly])')
  say('after 404: state label =', state(), '| data-login-state =', app.$('[data-login-state]').getAttribute('data-login-state'), '| code input present =', input !== null, '| alerts =', JSON.stringify(alerts()))
  if (input) {
    await app.type(input, 'PASTED-CODE')
    const button = app.need('.sbh-modal .sbh-flow-row button')
    say('submit button disabled =', button.disabled)
    const before = count('login/submit')
    await app.click(button)
    say('submit sent =', count('login/submit') - before, '| alerts =', JSON.stringify(alerts()))
  }
})

// C. focus after the modal closes / after detail opens and closes
await probe('C-focus', { inventory: fixtures.full() }, async ({ app, host, method, openDetail }) => {
  await app.mount()
  const name = (el) => (el === document.body ? 'BODY' : el ? el.tagName + '.' + el.className + ' "' + el.textContent.slice(0, 20) + '"' : 'null')
  const card = app.need('.p-summary[data-series="gpt"]')
  await app.focus(card)
  say('before open: active =', name(document.activeElement))
  await app.act(() => card.click())
  say('detail open: active =', name(document.activeElement))
  const login = method('chatgpt', 'device')
  await app.focus(login)
  await app.act(() => login.click())
  say('modal open: active =', name(document.activeElement))
  await app.press('Escape')
  await app.advance(200)
  say('modal closed: dialog =', app.$('[role=dialog]') !== null, '| active =', name(document.activeElement), '| trigger still in DOM =', document.contains(login))
  await app.press('Escape')
  say('back on main: active =', name(document.activeElement), '| card in DOM =', app.$('.p-summary[data-series="gpt"]') !== null)
})

// D. submit success racing with a failed poll: two timer chains
await probe('D-double-chain', { inventory: fixtures.full() }, async ({ app, host, count, method, openDetail, state }) => {
  host.setCorrectCode('RIGHT')
  await app.mount()
  await openDetail('xiaoke')
  await app.click(method('claude', 'oauth'))
  await app.advance(1500)
  const soon = () => JSON.stringify(app.clock.pending().filter((t) => t.in <= 1500))
  // hold submit; let a poll go out after it and fail; then release submit (success, older request)
  const releaseSubmit = host.hold('POST login/submit')
  await app.type('.sbh-modal input:not([readonly])', 'WRONG')
  await app.click(app.need('.sbh-modal .sbh-flow-row button'))
  const releaseStatus = host.hold('POST login/status')
  await app.advance(1500) // poll n+1 goes out, held
  say('both in flight; timers<=1500:', soon())
  releaseSubmit(); await app.settle()
  say('submit answered: state =', state(), '| timers<=1500:', soon())
  host.failOnce('POST login/status', 502, 'INTERNAL', 'Bad Gateway')
  releaseStatus(); await app.settle()
  say('poll failed after it: timers<=1500:', soon())
  const before = count('login/status')
  host.failOnce('POST login/status', 502, 'INTERNAL', 'Bad Gateway')
  host.failOnce('POST login/status', 502, 'INTERNAL', 'Bad Gateway')
  await app.advance(1500)
  say('status requests in the next 1.5 s:', count('login/status') - before, '| timers<=1500:', soon())
  const before2 = count('login/status')
  await app.press('Escape'); await app.advance(200)
  await app.advance(3000)
  say('after cancel: extra status requests =', count('login/status') - before2, '| dialog =', app.$('[role=dialog]') !== null)
})

// G. login object without state
await probe('G-login-no-state', { inventory: fixtures.full() }, async ({ app, host, method, openDetail, state }) => {
  await app.mount()
  await openDetail('gpt')
  host.respondOnce('POST login/start', 200, { ok: true, login: { id: 'lg_x' } })
  await app.click(method('chatgpt', 'device'))
  say('start answered without state: label =', JSON.stringify(state()), '| spinner =', app.$('.sbh-spinner') !== null)
})
