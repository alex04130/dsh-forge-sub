// d03 行（DSH 0.3 升级的核对，UT4 从试探分支收编；新旧两个二进制都跑）：浏览器半部在这个 DSH 上载不载、画不画。要带 --browser 起（无头浏览器只读挂回沙箱）。
// 浏览器由这一行在 DSH 进程里起（接缝小样 b2-browser-lib 的 launchBrowser，直接走 CDP），和 DSH 在同一个无网络沙箱里，只连得到这个 DSH。
//   - 打开 DSH 网页（启动令牌换 cookie），语言设成 zh-CN；记下 window.__DSH_BOOT__ 里的条目（0.3 的指南要看它）与本插件的 client 脚本请求。
//   - 侧栏入口「订阅与余额」（aria-label）在不在，点开，主区里 .fsub-root .p-page 出没出来；截图、读面板文字（邮箱打码）。
//   - 浮动小人层（shell.overlay，.fsub-root 之外的那一层）在不在。
//   - US2：API key 弹窗开着时，弹窗背后的 .fsub-scroll 有 inert 属性（弹窗不在其中），Esc 关掉后没有，焦点回到打开它的按钮。
//   - 模型选择器：点开触发按钮（aria-haspopup=menu），读 [data-provider-id] 的路由 id 与菜单文字，截图。
//   - OpenCode 的额度归到几个小人名下：两把现编的 key（假上游在回环上），只启用 GLM 与 DeepSeek，核盘点的 attributedMascots 与主页、详情页、气泡；停用 DeepSeek 之后只剩狐狸；
//     只启用 Kimi（它自己没有账号）时 Kimi 的卡不写「未接入」；在鲸鱼页存头一把 key，页面跟到狐狸，移除后跟回来。
//   - 浏览器控制台的错误、异常与失败的请求，全部记下。
import { randomBytes } from 'node:crypto'
import { installRedirect, vendorUpstream } from '../lib/d03.mjs'
import { config, panelHttp, until } from '../lib/inside.mjs'

export const meta = { id: 'd03-panels', title: 'dsh03：两个面板与模型选择器在浏览器里', timeoutMs: 420_000 }

const mask = (/** @type {string} */ s) => String(s).replace(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+)/g, '***@$1').replace(/token=[^&\s"']*/g, 'token=…')

/** @param {any} h */
export async function run(h) {
  const lib = await h.importFromPlugin('../experiments/b2-browser-lib.mjs')
  let browser
  try { browser = await lib.launchBrowser(h, { width: 1440, height: 900 }) } catch (error) {
    h.check('无头浏览器起得来（要 --browser）', false, { error: String(/** @type {any} */ (error)?.message ?? error).slice(0, 400) })
    return {}
  }
  h.check('无头浏览器起得来', true, browser.version)
  const page = await browser.newPage({ online: 'override', name: 'panel' })
  await page.send('Emulation.setLocaleOverride', { locale: 'zh-CN' }).catch(() => {})
  await page.navigate(lib.dshWebUrl(h))
  const mounted = await page.until('document.readyState === "complete" && document.body && document.body.innerText.length > 20', 30_000)
  h.check('DSH 网页载入了', Boolean(mounted), {})
  await h.sleep(4000)
  for (let i = 0; i < 4; i++) {
    const closed = await page.evaluate(`(() => {
      const b = [...document.querySelectorAll('[role=dialog] button')].find((x) => /^(继续|关闭|知道了|跳过|Continue|Close|Got it|Skip)$/.test((x.getAttribute('aria-label') || x.textContent || '').trim()))
      if (!b) return false; b.click(); return true })()`)
    if (closed !== true) break
    await h.sleep(600)
  }
  const boot = await page.evaluate(`(() => { const b = window.__DSH_BOOT__; if (!b) return null; const entries = Array.isArray(b.entries) ? b.entries : []; return {
    keys: Object.keys(b).slice(0, 30), entryCount: entries.length,
    ours: entries.filter((e) => JSON.stringify(e).includes('forge/subscription')).map((e) => JSON.parse(JSON.stringify(e))),
    immediately: entries.filter((e) => e && e.immediately === true).map((e) => e.name || e.id || null),
    names: entries.map((e) => (e && (e.name || e.id)) || null).slice(0, 400) } })()`)
  h.evidence('boot', boot)
  h.check('window.__DSH_BOOT__ 里有本插件的条目', Array.isArray(boot?.ours) && boot.ours.length > 0, { ours: boot?.ours ?? null, keys: boot?.keys ?? null })
  await page.shot('d03-home')

  // ── 「订阅与余额」：侧栏入口与主区 ──
  const LABEL_SEL = '[aria-label="订阅与余额"],[aria-label="Subscriptions & Balance"]'
  const entry = await page.evaluate(`(() => { const b = document.querySelector('${LABEL_SEL}'); if (!b) return null; const r = b.getBoundingClientRect(); return { tag: b.tagName, role: b.getAttribute('role'), label: b.getAttribute('aria-label'), w: r.width, h: r.height } })()`)
  h.check('侧栏入口「订阅与余额」/「Subscriptions & Balance」在（aria-label）', entry !== null && entry.w > 0, { entry, sidebarLabels: await page.evaluate(`[...document.querySelectorAll('nav [aria-label], aside [aria-label]')].map((e) => e.getAttribute('aria-label')).slice(0, 60)`) })
  let panelOk = false
  if (entry !== null) {
    await page.evaluate(`document.querySelector('${LABEL_SEL}').click()`)
    panelOk = Boolean(await page.until('document.querySelector(".fsub-root .p-page") !== null', 15_000))
    await h.sleep(3500)
  }
  h.check('点开后主区里画出 .fsub-root .p-page', panelOk, {})
  const panel = await page.evaluate(`(() => { const r = document.querySelector('.fsub-root.fsub-panel') || document.querySelector('.fsub-root'); if (!r) return null; const box = r.getBoundingClientRect(); return {
    text: r.innerText.slice(0, 1500), choices: r.querySelectorAll('.p-choice').length, images: [...r.querySelectorAll('img')].map((i) => ({ src: i.getAttribute('src'), ok: i.complete && i.naturalWidth > 0 })).slice(0, 12),
    box: { w: box.width, h: box.height }, buttons: [...r.querySelectorAll('button')].map((b) => (b.getAttribute('aria-label') || b.textContent || '').trim().slice(0, 24)).slice(0, 40) } })()`)
  h.evidence('panel', panel === null ? null : { ...panel, text: mask(panel.text) })
  h.check('面板画出了七个小人选项', panel?.choices === 7, { choices: panel?.choices ?? null })
  h.check('面板的图片都载入了', Array.isArray(panel?.images) && panel.images.length > 0 && panel.images.every((/** @type {any} */ i) => i.ok), { images: panel?.images ?? null })
  await page.shot('d03-panel')
  const overlay = await page.evaluate(`document.querySelectorAll('.fsub-root').length`)
  h.evidence('overlay', { fsubRoots: overlay })

  // ── 再往里点：Kimi 的详情页、API key 弹窗（useModalLayer）与 Esc、浮动小人的气泡（指针事件） ──
  const center = async (/** @type {string} */ sel) => page.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
  const tap = async (/** @type {string} */ sel) => {
    const p = await center(sel)
    if (p === null) return false
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 })
    return true
  }
  const deeper = /** @type {Record<string, any>} */ ({})
  deeper.pickKimi = await tap('.fsub-root .p-choice:nth-child(2)')
  await h.sleep(900)
  deeper.hero = await tap('.fsub-root .p-hero')
  deeper.detail = Boolean(await page.until('document.querySelector(".fsub-root .p-quota-actions") !== null', 8000))
  await h.sleep(1200)
  deeper.detailText = mask(String(await page.evaluate(`(document.querySelector('.fsub-root.fsub-panel') || {}).innerText || ''`)).slice(0, 1200))
  await page.shot('d03-detail-kimi')
  deeper.keyButton = await tap('.fsub-root .p-quota-actions button[data-method="api-key"]')
  deeper.modal = Boolean(await page.until('document.querySelector(".fsub-root .sbh-modal [role=dialog], .fsub-root [role=dialog]") !== null', 5000))
  await h.sleep(700)
  deeper.modalInfo = await page.evaluate(`(() => { const d = document.querySelector('.fsub-root [role=dialog]'); if (!d) return null; return { modal: d.getAttribute('aria-modal'), text: d.innerText.slice(0, 300), focusInside: d.contains(document.activeElement) } })()`)
  // US2：弹窗背后的页面（.fsub-scroll）在真页面里有没有 inert 属性。React 19 把 inert: '' 当 false，不写出属性。
  const inertOf = `(() => { const s = document.querySelector('.fsub-root .fsub-scroll'); const d = document.querySelector('.fsub-root [role=dialog]'); const a = document.activeElement; return {
    scroll: s !== null, attr: s === null ? null : s.getAttribute('inert'), inertProp: s === null ? null : s.inert === true, dialogOutside: d === null ? null : s === null || !s.contains(d),
    focusOnKeyButton: a !== null && a.matches('.p-quota-actions button[data-method="api-key"]'), active: a === null ? null : a.tagName + (a.getAttribute('data-method') ? '[data-method=' + a.getAttribute('data-method') + ']' : '') } })()`
  deeper.inertOpen = await page.evaluate(inertOf)
  await page.shot('d03-modal')
  for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await h.sleep(800)
  deeper.modalClosedByEsc = await page.evaluate(`document.querySelector('.fsub-root [role=dialog]') === null`)
  deeper.inertClosed = await page.evaluate(inertOf)
  h.check('Kimi 详情页、API key 弹窗出来了，Esc 关掉', deeper.detail && deeper.modal && deeper.modalClosedByEsc === true,
    { detail: deeper.detail, modal: deeper.modal, modalClosedByEsc: deeper.modalClosedByEsc, modalInfo: deeper.modalInfo })
  const open = deeper.inertOpen ?? {}
  const closed = deeper.inertClosed ?? {}
  h.check('弹窗开着时 .fsub-scroll 有 inert 属性、弹窗不在其中，关掉后没有，焦点回到打开它的按钮',
    deeper.modal && open.scroll === true && open.attr !== null && open.inertProp === true && open.dialogOutside === true &&
    deeper.modalClosedByEsc === true && closed.scroll === true && closed.attr === null && closed.inertProp === false && closed.focusOnKeyButton === true,
    { open: deeper.inertOpen, closed: deeper.inertClosed })

  // ── 「模型与提供商」：侧栏入口、四个标签、真宿主的写（开关一次、滑块键盘拨一档）、两页互跳 ──
  const models = /** @type {Record<string, any>} */ ({})
  models.entry = await page.evaluate(`(() => { const b = document.querySelector('[aria-label="模型与提供商"],[aria-label="Models & Providers"]'); if (!b) return false; b.click(); return true })()`)
  models.rows = Boolean(await page.until('document.querySelector(".fsub-models .fsub-model-row") !== null', 15_000))
  await h.sleep(1200)
  await page.shot('d03-models')
  models.unread = await page.evaluate(`[...document.querySelectorAll('.fsub-models [data-unread]')].map((e) => e.textContent)`)
  h.check('「模型与提供商」的侧栏入口在，点开列出模型', models.entry === true && models.rows, { unread: models.unread })
  const ROW = '.fsub-model-row[data-own="true"]'
  models.id = await page.evaluate(`document.querySelector('${ROW}')?.getAttribute('data-model') ?? null`)
  if (models.id !== null) {
    const row = `document.querySelector('.fsub-model-row[data-model=${JSON.stringify(models.id)}]')`
    const saved = `${row}.querySelector('[aria-busy=true]') === null`
    models.before = await page.evaluate(`${row}.querySelector('[role=switch]').getAttribute('aria-checked')`)
    await page.evaluate(`${row}.querySelector('[role=switch]').click()`)
    await page.until(saved, 8000)
    models.after = await page.evaluate(`${row}.querySelector('[role=switch]').getAttribute('aria-checked')`)
    models.error = await page.evaluate(`${row}.querySelector('.sbh-err')?.textContent ?? null`)
    await page.evaluate(`${row}.querySelector('[role=switch]').click()`)
    await page.until(saved, 8000)
    // 用真的鼠标点滑块的中间：存下的是整档，宿主照收。
    models.slider = await page.evaluate(`(() => { const e = ${row}.querySelector('[role=slider]'); if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: e.getAttribute('aria-valuetext') } })()`)
    if (models.slider !== null) {
      for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: models.slider.x, y: models.slider.y, button: 'left', clickCount: 1 })
      await h.sleep(300)
      await page.until(saved, 8000)
      models.slid = await page.evaluate(`({ text: ${row}.querySelector('[role=slider]').getAttribute('aria-valuetext'), error: ${row}.querySelector('.sbh-err')?.textContent ?? null })`)
      models.host = await page.evaluate(`fetch(new URL('api/subscription/models', document.baseURI)).then((r) => r.json()).then((d) => d.modelSettings)`)
      await page.shot('d03-models-saved')
    }
  }
  h.check('开关与滑块写到了真宿主：开关翻过来、滑块换了一档，没有报错', models.id !== null && models.before !== models.after && models.error === null && models.slid !== undefined && models.slid.error === null && models.slid.text !== models.slider.text, models)
  models.tabs = {}
  for (const id of ['providers', 'global', 'usage']) {
    await page.evaluate(`document.querySelector('.fsub-models [data-tab=${id}]').click()`)
    await h.sleep(900)
    models.tabs[id] = mask(String(await page.evaluate(`document.querySelector('.fsub-models .fsub-tab').innerText`)).slice(0, 700))
    models.tabs[id + 'Alerts'] = await page.evaluate(`[...document.querySelectorAll('.fsub-models .fsub-tab .sbh-err')].map((e) => e.textContent)`)
    await page.shot('d03-models-' + id)
  }
  h.check('提供商、全局设置、统计三个标签画得出来，没有报错', ['providers', 'global', 'usage'].every((id) => models.tabs[id].length > 0 && models.tabs[id + 'Alerts'].length === 0), models.tabs)
  await page.evaluate(`document.querySelector('.fsub-models [data-tab=providers]').click()`)
  await h.sleep(400)
  await page.evaluate(`document.querySelector('.fsub-provider-row[data-provider=opencode]').click()`)
  await h.sleep(900)
  await page.shot('d03-models-opencode')
  models.jump = await page.evaluate(`(() => { const b = document.querySelector('[data-jump=subscription]'); if (!b) return false; b.click(); return true })()`)
  models.jumped = Boolean(await page.until('document.querySelector(".fsub-root:not(.fsub-models) .sbh-detail-page [data-jump=opencode]") !== null', 8000))
  await page.evaluate(`document.querySelector('[data-jump=opencode]')?.click()`)
  models.back = Boolean(await page.until('document.querySelector(".fsub-models .fsub-provider-page[data-provider=opencode]") !== null', 8000))
  h.evidence('models-page', models)
  h.check('两页互跳：跳到订阅页的那一家、再跳回来还停在这一家', models.jump === true && models.jumped && models.back, { jump: models.jump, jumped: models.jumped, back: models.back })

  // ── OpenCode 的额度归到几个小人名下（真宿主照启用着的模型算，面板照名单画） ──
  const http = panelHttp(h)
  const api = h.ctx.get('forgeSubscription')
  installRedirect((await vendorUpstream()).origin)
  const lent = []
  for (const name of ['a', 'b']) lent.push((await api.credentialsSet({ provider: 'opencode', value: `sk-opencode-FAKE-${name}-` + randomBytes(12).toString('hex') })).accountId)
  await api.refresh({ provider: 'opencode' })
  const catalogRows = await until(async () => { const row = (await http.get('/models')).body.providers.find((/** @type {any} */ p) => p.id === 'opencode'); return row?.models.length > 0 ? row.models : null }, { timeoutMs: 30_000, intervalMs: 500, what: 'OpenCode 的模型目录' })
  const enable = async (/** @type {boolean} */ on, /** @type {(row: any) => boolean} */ pick) => http.post('/models/' + (on ? 'enable' : 'disable'), { targets: catalogRows.filter(pick).map((/** @type {any} */ row) => ({ provider: 'opencode', model: row.id })) })
  const mascotsNow = async () => { const p = (await http.get('/inventory')).body.providers.find((/** @type {any} */ x) => x.id === 'opencode'); return { attributedTo: p.attributedTo, attributedMascots: p.attributedMascots } }
  const cards = async () => {
    await page.evaluate(`document.querySelector('${LABEL_SEL}').click()`)
    await page.until('document.querySelector(".fsub-root:not(.fsub-models) .p-summary-grid, .fsub-root:not(.fsub-models) .sbh-detail-page") !== null', 8000)
    await page.evaluate(`document.querySelector('.fsub-root:not(.fsub-models) .sbh-detail-page .sbh-head .sbh-btn.ghost')?.click()`)
    await h.sleep(500)
    await page.evaluate(`document.querySelector('.p-head-actions > .p-icon-button').click()`)
    await h.sleep(300)
    // 刷新全部要等几家都读完，机器忙时不止一两秒：等按钮不转了再看。
    await page.until('document.querySelector(".p-head-actions > .p-icon-button.is-busy") === null', 60_000)
    await h.sleep(300)
    return page.evaluate(`Object.fromEntries([...document.querySelectorAll('.p-summary')].map((c) => [c.getAttribute('data-series'), [...c.children].map((e) => e.textContent)]))`)
  }
  const mapping = /** @type {Record<string, any>} */ ({})
  await enable(false, (row) => !['glm', 'deepseek'].includes(row.family))
  mapping.both = { host: await mascotsNow(), cards: await cards() }
  await page.shot('d03-mapping-both')
  await page.evaluate(`document.querySelector('.p-summary[data-series=fox]')?.click()`)
  await h.sleep(900)
  mapping.fox = await page.evaluate(`({ title: document.querySelector('.sbh-head h1')?.textContent ?? null, bars: [...document.querySelectorAll('.p-quota-toolbar')].map((e) => e.getAttribute('data-provider')), shared: [...document.querySelectorAll('[data-shared]')].map((e) => e.textContent), accounts: document.querySelectorAll('.sbh-account').length, jump: document.querySelector('[data-jump=opencode]') !== null, blank: document.querySelector('.sbh-detail-page').innerText.match(/未接入|Not connected/) !== null })`)
  await page.shot('d03-mapping-fox')
  await enable(false, (row) => row.family === 'deepseek')
  mapping.glm = { host: await mascotsNow(), cards: await cards() }
  await enable(false, () => true)
  mapping.none = await mascotsNow()
  await enable(true, (row) => ['glm', 'deepseek'].includes(row.family))
  mapping.again = await mascotsNow()
  h.evidence('mapping', mapping)
  // 台子里的页面可能是中文也可能是英文：两种都认
  const sharedWith = (/** @type {string} */ text, /** @type {string} */ name) => text.includes(`也显示在 ${name} 名下`) || text.includes(`also shown under ${name}`)
  const left = (/** @type {string} */ text, /** @type {number} */ percent) => text.includes(`剩余 ${percent}%`) || text.includes(`${percent}% left`)
  const isMapped = (/** @type {any} */ value, /** @type {string[]} */ want) => value.attributedTo === want[0] && JSON.stringify(value.attributedMascots) === JSON.stringify(want)
  const lines = (/** @type {any} */ of, /** @type {string} */ id) => (of.cards[id] ?? []).join('\n')
  h.check('只启用 GLM 与 DeepSeek：OpenCode 同时归到鲸鱼与狐狸，两张卡都写明是同一份', isMapped(mapping.both.host, ['whale', 'fox']) && sharedWith(lines(mapping.both, 'whale'), 'GLM') && sharedWith(lines(mapping.both, 'fox'), 'DeepSeek') && left(lines(mapping.both, 'fox'), 60), mapping.both)
  h.check('狐狸的详情页：只有 OpenCode 一块、两把 key 都在、写明同一份、能跳到「模型与提供商」，没有「未接入」', mapping.fox.title === 'GLM' && mapping.fox.bars.join() === 'opencode' && mapping.fox.shared.length === 1 && mapping.fox.accounts === 2 && mapping.fox.jump && !mapping.fox.blank, mapping.fox)
  h.check('再停用 DeepSeek：不用重启，只剩狐狸有；全停用退回鲸鱼；再打开又是两个', isMapped(mapping.glm.host, ['fox']) && !lines(mapping.glm, 'whale').includes('OpenCode') && lines(mapping.glm, 'fox').includes('OpenCode') && !/同一份|also shown under/.test(lines(mapping.glm, 'fox')) && isMapped(mapping.none, ['whale']) && isMapped(mapping.again, ['whale', 'fox']), mapping)

  // 只启用 Kimi 的模型，Kimi 自己没有账号：Kimi 的卡以 OpenCode 当头，不写「未接入」；详情页两家都在。
  await enable(false, () => true)
  await enable(true, (row) => row.family === 'kimi')
  const kimiOnly = /** @type {Record<string, any>} */ ({ host: await mascotsNow(), cards: await cards() })
  await page.shot('d03-mapping-kimi')
  await page.evaluate(`document.querySelector('.p-summary[data-series=kimi]')?.click()`)
  await h.sleep(900)
  kimiOnly.bars = await page.evaluate(`[...document.querySelectorAll('.p-quota-toolbar')].map((e) => e.getAttribute('data-provider'))`)
  h.check('只启用 Kimi 的模型、Kimi 没有自己的账号：汇总卡写 OpenCode 的额度，不写「未接入」；详情页两家都在', isMapped(kimiOnly.host, ['kimi']) && left(lines(kimiOnly, 'kimi'), 60) && !/未接入|Not connected/.test(lines(kimiOnly, 'kimi')) && kimiOnly.bars.join() === 'kimi,opencode', kimiOnly)

  // 一把 key 都没有时归在鲸鱼名下；只启用 GLM，在鲸鱼的详情页存头一把 key：页面跟到狐狸，提示与账号都在。再移除它：跟回鲸鱼。
  for (const accountId of lent) await http.post('/accounts/remove', { provider: 'opencode', accountId })
  await enable(false, () => true)
  await enable(true, (row) => row.family === 'glm')
  const follow = /** @type {Record<string, any>} */ ({ before: await mascotsNow() })
  await cards()
  await page.evaluate(`document.querySelector('.p-summary[data-series=whale]')?.click()`)
  await h.sleep(900)
  const pageNow = () => page.evaluate(`({ series: document.querySelector('.polish-detail')?.getAttribute('data-series') ?? null, notice: document.querySelector('.p-quota-toolbar[data-provider=opencode] + .sbh-login-notice')?.textContent ?? null, accounts: document.querySelectorAll('.sbh-account').length, add: document.querySelector('[data-add=opencode]') !== null, focusInside: document.querySelector('.polish-detail')?.contains(document.activeElement) ?? false })`)
  await page.evaluate(`document.querySelector('[data-add=opencode]')?.click()`)
  await page.until('document.querySelector(".fsub-root [role=dialog] input") !== null', 8000)
  await page.evaluate(`(() => { const e = document.querySelector('.fsub-root [role=dialog] input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, ${JSON.stringify('sk-opencode-FAKE-c-' + randomBytes(12).toString('hex'))}); e.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await h.sleep(200)
  await page.evaluate(`document.querySelector('.fsub-root [role=dialog] .sbh-flow-row button')?.click()`)
  await page.until('document.querySelector(".fsub-root [role=dialog]") === null', 20_000)
  await h.sleep(900)
  follow.saved = await pageNow()
  await page.shot('d03-mapping-follow')
  for (let i = 0; i < 2; i++) { await page.evaluate(`document.querySelector('.sbh-account [data-action=remove]')?.click()`); await h.sleep(300) }
  await page.until('document.querySelector(".sbh-account") === null', 15_000)
  await h.sleep(600)
  follow.removed = await pageNow()
  h.evidence('mapping-follow', { kimiOnly, follow })
  h.check('鲸鱼详情页存头一把 OpenCode key：跟到狐狸，「已保存」与账号都在；移除它之后跟回鲸鱼，加 key 的入口还在', isMapped(follow.before, ['whale']) && follow.saved.series === 'fox' && follow.saved.notice !== null && follow.saved.accounts === 1 && follow.saved.focusInside && follow.removed.series === 'whale' && follow.removed.accounts === 0 && follow.removed.add, follow)
  // 摆回两把 key、两个系列，后面的气泡照它核。
  for (const name of ['a', 'b']) await api.credentialsSet({ provider: 'opencode', value: `sk-opencode-FAKE-${name}-` + randomBytes(12).toString('hex') })
  await api.refresh({ provider: 'opencode' })
  await enable(true, (row) => ['glm', 'deepseek'].includes(row.family))

  // ── 模型选择器：建一个工作区里的会话（同 b2-browser-lib 的做法），载入前把它设成当前会话，再开一页 ──
  const ws = await lib.ensureWorkspace(h, h.layout.work, 'd03')
  const created = await lib.createInWorkspace(h, ws.id)
  const sessionId = created?.sessionId ?? created?.id ?? null
  const seed = `try { if (location.origin.startsWith('http')) localStorage.setItem('dsh.sessions.current', ${JSON.stringify(JSON.stringify({ sessionId }))}); if (location.origin.startsWith('http')) localStorage.setItem('forge-subscription.float.v1', '{"enabled":["whale","fox"],"pos":{}}') } catch {}`
  const page2 = await browser.newPage({ online: 'override', name: 'picker', initScripts: [seed] })
  await page2.navigate(lib.dshWebUrl(h))
  await page2.until('document.readyState === "complete" && document.body && document.body.innerText.length > 20', 30_000)
  await h.sleep(5000)
  await page2.until('[...document.querySelectorAll(\'button[aria-haspopup="menu"]\')].some((b) => /model|模型/i.test(b.getAttribute("aria-label") || ""))', 15_000)
  // 浮动小人（面板打开时不画，所以在这一页上点）：指针按下、松开，等气泡
  {
    const p = await page2.evaluate(`(() => { const e = document.querySelector('.sbh-pet-hit'); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
    deeper.pet = p !== null
    if (p !== null) for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page2.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 })
    deeper.bubble = Boolean(await page2.until('document.querySelector(".sbh-bubble") !== null', 5000))
    await h.sleep(900)
    deeper.bubbleText = mask(String(await page2.evaluate(`(document.querySelector('.sbh-bubble') || {}).innerText || ''`)).slice(0, 600))
    await page2.shot('d03-bubble')
    h.evidence('deeper', deeper)
    h.check('浮动小人在、点一下出气泡', deeper.pet && deeper.bubble, { pet: deeper.pet, bubble: deeper.bubble })
    const fox = await page2.evaluate(`(() => { const e = document.querySelector('.sbh-float[data-mascot=fox] .sbh-pet-hit'); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
    if (fox !== null) for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page2.send('Input.dispatchMouseEvent', { type, x: fox.x, y: fox.y, button: 'left', clickCount: 1 })
    const foxOpen = Boolean(await page2.until('document.querySelector(".sbh-float[data-mascot=fox] .sbh-bubble [data-shared]") !== null', 5000))
    await h.sleep(900)
    const foxText = String(await page2.evaluate(`(document.querySelector('.sbh-float[data-mascot=fox] .sbh-bubble') || {}).innerText || ''`)).slice(0, 600)
    await page2.shot('d03-bubble-fox')
    h.check('鲸鱼与狐狸的气泡里都有 OpenCode 的额度，都写明是同一份', sharedWith(deeper.bubbleText, 'GLM') && foxOpen && sharedWith(foxText, 'DeepSeek') && left(foxText, 60), { whale: deeper.bubbleText, fox: foxText })
    for (const type of ['keyDown', 'keyUp']) await page2.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await h.sleep(600)
  }
  const triggers = await page2.evaluate(`[...document.querySelectorAll('button[aria-haspopup="menu"]')].map((b, i) => ({ i, label: b.getAttribute('aria-label'), text: (b.textContent || '').trim().slice(0, 60) }))`)
  h.evidence('menu-triggers', triggers)
  let picker = null
  const idx = Array.isArray(triggers) ? triggers.findIndex((/** @type {any} */ t) => /model|模型/i.test(String(t.label ?? ''))) : -1
  if (idx >= 0) {
    await page2.evaluate(`document.querySelectorAll('button[aria-haspopup="menu"]')[${idx}].click()`)
    await page2.until('document.querySelector("[data-model-menu]") !== null', 8000)
    await h.sleep(2500)
    // 第一层只有「Model」「Agent teamwork」两行（data-model-menu-pane）：点「Model」那一行进模型列表
    const pane = await page2.evaluate(`(() => { const b = [...document.querySelectorAll('[data-model-menu] button[role="menuitem"]')].find((x) => /model|模型/i.test(x.textContent || '')); if (!b) return null; b.click(); return (b.textContent || '').trim().slice(0, 60) })()`)
    await page2.until('document.querySelector("[data-model-menu] [data-provider-id]") !== null', 8000)
    await h.sleep(1500)
    h.evidence('picker-pane', { clicked: pane })
    picker = await page2.evaluate(`(() => { const m = document.querySelector('[data-model-menu]'); if (!m) return null; return {
      providers: [...new Set([...m.querySelectorAll('[data-provider-id]')].map((e) => e.getAttribute('data-provider-id')))],
      models: [...m.querySelectorAll('[data-provider-id]')].map((e) => e.getAttribute('data-provider-id') + '/' + e.getAttribute('data-model-id')).slice(0, 80),
      text: m.innerText.slice(0, 2000) } })()`)
    await page2.shot('d03-picker')
  }
  h.evidence('picker', picker)
  const routes = ['forge-kimi', 'forge-grok', 'forge-chatgpt-codex', 'forge-claude']
  h.check('模型选择器打得开', picker !== null, { triggerIndex: idx, triggers, sessionId })
  h.evidence('picker-routes', { listed: routes.filter((r) => picker?.providers?.includes(r)), missing: routes.filter((r) => !picker?.providers?.includes(r)) })

  // ── 控制台与网络 ──
  const consoleAll = [...page.consoleLog.map((/** @type {any} */ x) => ({ page: 'panel', ...x })), ...page2.consoleLog.map((/** @type {any} */ x) => ({ page: 'picker', ...x }))]
  const problems = consoleAll.filter((/** @type {any} */ x) => ['error', 'exception', 'log-error', 'warning', 'log-warning', 'assert'].includes(x.level))
  const failed = [...page.net, ...page2.net].filter((/** @type {any} */ x) => x.failed !== undefined || (typeof x.status === 'number' && x.status >= 400))
  const ours = page.net.filter((/** @type {any} */ x) => typeof x.url === 'string' && /forge|subscription/.test(x.url))
  h.evidence('console', { problems: problems.map((/** @type {any} */ x) => ({ ...x, text: mask(x.text) })), all: consoleAll.length })
  h.evidence('network', { failed, ours, plugins: lib.pluginRequests(page).slice(0, 80) })
  h.check('浏览器控制台没有错误或异常', problems.filter((/** @type {any} */ x) => ['error', 'exception', 'log-error'].includes(x.level)).length === 0, { count: problems.length })
  await page.close()
  await page2.close()
  await browser.close()
  // 后面的行不带着这一行的 key 与停用
  await enable(true, () => true)
  for (const accountId of lent) await http.post('/accounts/remove', { provider: 'opencode', accountId })
  return { panelOk, pickerProviders: picker?.providers ?? null, cfg: config().port }
}
