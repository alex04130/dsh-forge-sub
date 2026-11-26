// Probe C: inventories produced by the REAL host normaliser (core/inventory.js, imported read-only) for states the
// hand-written fixtures do not contain, rendered on the main page, the detail page and in the bubble.
import { probe, report, fixtures, openDetail, allOn, pet, bubble, outline } from './lib.mjs'
import { buildInventory } from '../../../core/inventory.js'

const BASE = fixtures.BASE
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const login = fixtures.LOGIN
const A = ['refresh', 'pin', 'disable', 'rename', 'relogin', 'remove']

function build() {
  return JSON.parse(JSON.stringify(buildInventory({
    now: BASE,
    cooldowns: [
      { provider: 'claude', accountId: 'cl-cool', scope: 'account', untilMs: BASE + 20 * MIN, reason: 'rate_limit' },
    ],
    sources: {
      claude: {
        login: login.claude,
        accounts: [
          // every enabled account cooling → provider unknown with the host's "可用账号都在冷却中"
          { accountId: 'cl-cool', label: 'Cooling', actions: [...A, 'clear-cooldown'], reading: { fetchedAt: BASE - 10_000, windows: [{ kind: '5h', usedPercent: 30, resetsAt: BASE + 2 * HOUR }, { kind: 'weekly', usedPercent: 50, resetsAt: BASE + 3 * DAY }] } },
        ],
      },
      chatgpt: {
        login: login.chatgpt,
        accounts: [
          // exhausted, but the reading is too old to count as evidence → state unknown + "stale-exhausted", window still says 0
          { accountId: 'gpt-old-full', label: 'OldFull', actions: A, reading: { fetchedAt: BASE - 3 * HOUR, windows: [{ kind: '5h', usedPercent: 100, resetsAt: BASE + 1 * HOUR }, { kind: 'weekly', usedPercent: 40, resetsAt: BASE + 3 * DAY }] } },
          // a window the host cannot classify: kind "unknown", raw name in scope
          { accountId: 'gpt-daily', label: 'Daily', actions: A, reading: { fetchedAt: BASE - 10_000, windows: [{ kind: 'daily', usedPercent: 20, resetsAt: BASE + 5 * HOUR }] } },
        ],
      },
      agy: {
        login: login.agy,
        accounts: [
          // all windows already past their reset and stale → aggregate has no window, provider still "available"
          { accountId: 'agy-past', label: 'Past', actions: A, reading: { fetchedAt: BASE - 9 * DAY, windows: [{ kind: '5h', usedPercent: 60, resetsAt: BASE - 8 * DAY, scope: 'Gemini Models' }, { kind: 'weekly', usedPercent: 80, resetsAt: BASE - 2 * DAY, scope: 'Gemini Models' }] } },
        ],
      },
      opencode: { login: login.opencode, accounts: [] , reason: '凭据库里没有配置 OPENCODE_API_KEY' },
      kimi: {
        login: login.kimi,
        accounts: [
          // really exhausted, fresh evidence → blocked
          { accountId: 'kimi-full', label: 'Kimi', origin: 'credential', actions: ['refresh', 'pin', 'disable', 'rename', 'set-key', 'remove'], reading: { fetchedAt: BASE - 5_000, windows: [{ kind: '5h', usedPercent: 100, resetsAt: BASE + 2 * HOUR }, { kind: 'weekly', usedPercent: 71, resetsAt: BASE + 3 * DAY }] } },
        ],
      },
      grok: {
        login: login.grok,
        accounts: [
          // never read
          { accountId: 'grok-new', label: 'Grok', actions: A, reading: null },
        ],
      },
      deepseek: {
        login: login.deepseek,
        accounts: [
          // zero balance, live → blocked
          { accountId: 'ds-zero', label: 'DeepSeek', origin: 'credential', actions: ['refresh', 'pin', 'disable', 'rename', 'set-key', 'remove'], reading: { fetchedAt: BASE - 5_000, balances: { CNY: { total: 0, granted: 0, toppedUp: 0 } } } },
        ],
      },
    },
  })))
}

const inv = build()
process.stdout.write('host-normalised states:\n' + inv.providers.map((p) => '  ' + p.id + ': state=' + p.state + ' reason=' + JSON.stringify(p.reason ?? null) + ' agg.windows=' + JSON.stringify(p.aggregate.windows.map((w) => [w.kind, w.scope, w.remainingPercent])) + ' tightest=' + JSON.stringify(p.aggregate.tightest) + ' stale=' + p.aggregate.stale + '\n' + p.accounts.map((a) => '      ' + a.accountId + ': state=' + a.state + ' src=' + a.quotaSource + ' err=' + JSON.stringify(a.quotaError) + ' cooldownUntil=' + a.cooldownUntil + ' windows=' + JSON.stringify(a.windows.map((w) => [w.kind, w.scope ?? null, w.remainingPercent]))).join('\n')).join('\n') + '\n')

const cardText = (el) => [...el.children].map((c) => c.textContent).join(' | ')

await probe('C1 main page', { inventory: inv }, async (app) => {
  await app.mount()
  const lines = []
  for (const card of app.$$('.p-summary')) {
    lines.push(card.getAttribute('data-series') + ': dot=' + card.querySelector('.p-status').getAttribute('data-state') + ' tone=' + card.querySelector('.p-summary-value').getAttribute('data-tone') + ' :: ' + cardText(card))
  }
  for (const index of [0, 1, 2, 3, 4, 6]) {
    await app.click(app.$$('.p-choice')[index])
    const hero = app.need('.p-hero')
    lines.push('hero ' + hero.getAttribute('data-series') + ' :: ' + [...hero.querySelectorAll('.p-hero-info > *')].map((c) => c.className + '=' + c.textContent).join(' || '))
  }
  report('C1', 'info', lines.join('\n'))
})

await probe('C2 detail pages', { inventory: inv }, async (app) => {
  await app.mount()
  for (const id of ['gpt', 'gemini', 'xiaoke', 'kimi', 'whale', 'grok']) {
    await openDetail(app, id)
    report('C2 ' + id, 'info', outline(app.need('.p-detail-content')).filter((line) => !/data-action|sbh-acc-actions|data-method|p-quota-actions/.test(line)).join('\n'))
    await app.press('Escape')
  }
})

await probe('C3 bubbles', { inventory: inv, storage: allOn() }, async (app) => {
  await app.mountOverlay()
  for (const id of ['gpt', 'gemini', 'xiaoke', 'kimi', 'whale', 'grok']) {
    await app.tap(pet(app, id))
    await app.advance(300)
    const b = bubble(app)
    report('C3 ' + id, 'info', outline(b).join('\n'))
  }
})
