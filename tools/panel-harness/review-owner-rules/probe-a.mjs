// Probe A: errors — is an account action's failure still shown when the user has left the detail page?
// Probe B: stale readings — do the main page and the bubble distinguish a stale reading from a live one?
import { probe, report, fixtures, openDetail, allOn, pet, bubble } from './lib.mjs'

await probe('A1 account refresh fails after leaving the detail page', { inventory: fixtures.full() }, async (app) => {
  await app.mount()
  await openDetail(app, 'gpt')
  const release = app.host.hold('POST refresh')
  app.host.failOnce('POST refresh', 502, 'QUOTA_REFRESH_FAILED', 'codex app-server exited with code 1')
  await app.click(app.need('[data-account="gpt-personal"] [data-action="refresh"]'))
  const busy = app.need('[data-account="gpt-personal"]').getAttribute('aria-busy')
  await app.click(app.need('.sbh-head .sbh-btn.ghost'))
  const onMain = app.$('.p-picker') !== null
  release()
  await app.settle()
  await app.advance(100)
  const shown = app.text().includes('codex app-server exited with code 1')
  // go back in: is it shown on the card now?
  await openDetail(app, 'gpt')
  const shownLater = app.text().includes('codex app-server exited with code 1')
  report('A1', shown || shownLater ? 'ok' : 'SWALLOWED',
    'card busy=' + busy + ', back on main=' + onMain + ', error text on main page=' + shown + ', on detail after reopening=' + shownLater +
    '\nrequests: ' + app.host.calls.map((call) => call.method + ' ' + call.path).join(', '))
})

await probe('A2 same, staying on the page (control)', { inventory: fixtures.full() }, async (app) => {
  await app.mount()
  await openDetail(app, 'gpt')
  app.host.failOnce('POST refresh', 502, 'QUOTA_REFRESH_FAILED', 'codex app-server exited with code 1')
  await app.click(app.need('[data-account="gpt-personal"] [data-action="refresh"]'))
  report('A2', app.text().includes('codex app-server exited with code 1') ? 'ok (shown on card)' : 'NOT SHOWN', '')
})

await probe('A3 pin fails after pressing Esc', { inventory: fixtures.full() }, async (app) => {
  await app.mount()
  await openDetail(app, 'gpt')
  const release = app.host.hold('POST accounts/pin')
  app.host.failOnce('POST accounts/pin', 409, 'CONFLICT', '另一个会话正在改这个账号')
  await app.click(app.need('[data-account="gpt-personal"] [data-action="pin"]'))
  await app.press('Escape')
  release()
  await app.settle()
  report('A3', app.text().includes('另一个会话正在改这个账号') ? 'ok' : 'SWALLOWED', 'on main=' + (app.$('.p-picker') !== null))
})

await probe('B1 stale on main page', { inventory: fixtures.edge() }, async (app) => {
  await app.mount()
  const card = app.need('.p-summary[data-series="gpt"]')
  await app.click(app.$$('.p-choice')[2])
  const hero = app.need('.p-hero')
  const inv = app.host.inventory()
  const gpt = inv.providers.find((p) => p.id === 'chatgpt')
  report('B1', 'info',
    'aggregate.stale=' + gpt.aggregate.stale + ' accounts stale=' + gpt.accounts.filter((a) => a.quotaSource === 'stale').map((a) => a.label + '(' + Math.round(a.ageMs / 60000) + 'min)').join(',') +
    '\nsummary card text: ' + [...card.children].map((c) => c.textContent).join(' | ') +
    '\nsummary card html has stale marker: ' + /旧读数|stale/i.test(card.outerHTML) +
    '\nhero text: ' + hero.textContent + '\nhero has stale marker: ' + /旧读数|stale/i.test(hero.outerHTML) +
    '\nhead .p-updated: ' + (app.$('.p-updated')?.outerHTML ?? 'none'))
})

await probe('B2 stale in bubble', { inventory: fixtures.edge(), storage: allOn() }, async (app) => {
  await app.mountOverlay()
  await app.tap(pet(app, 'gpt'))
  const b = bubble(app)
  const rows = [...b.querySelectorAll('.p-bubble-account')].map((row) => row.getAttribute('data-account') + ': title=' + row.querySelector('.p-bubble-account-title').textContent + ' | badges=' + [...row.querySelectorAll('.sbh-badge')].map((x) => x.textContent).join(','))
  report('B2', 'info', rows.join('\n') + '\nstale marker anywhere in bubble: ' + /旧读数|stale/i.test(b.outerHTML))
})
