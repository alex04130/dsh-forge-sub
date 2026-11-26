// Review probes for the owner's rules. Shared setup: loads client/index.js through the harness runtime.
process.env.TZ = 'Asia/Shanghai'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const clientFile = join(here, '..', '..', '..', 'client', 'index.js')
const { createRuntime, outline } = await import('../lib/env.mjs')
export const fixtures = await import('../fixtures/inventory.mjs')
export const runtime = await createRuntime(clientFile)
export { outline }

export const FLOAT_KEY = 'forge-subscription.float.v1'
export const ALL = ['whale', 'kimi', 'gpt', 'xiaoke', 'gemini', 'fox', 'grok']
export const allOn = (pos = {}) => ({ [FLOAT_KEY]: JSON.stringify({ enabled: ALL, pos }) })

const results = []
export function report(name, verdict, detail) {
  results.push({ name, verdict, detail })
  process.stdout.write('\n=== ' + name + ' → ' + verdict + '\n' + (detail ? detail + '\n' : ''))
}
export async function probe(name, options, body) {
  const app = await runtime.start(options)
  try {
    await body(app)
  } catch (error) {
    report(name, 'PROBE-ERROR', error && error.stack ? error.stack : String(error))
  }
  try { await app.unmount() } catch (error) { report(name + ' (unmount)', 'PROBE-ERROR', String(error)) }
}
export const openDetail = async (app, seriesId) => {
  const card = app.$('.p-summary[data-series="' + seriesId + '"]')
  if (card !== null) { await app.click(card); return }
  await app.click(app.$$('.p-choice')[ALL.indexOf(seriesId)])
  await app.click('.p-hero')
}
export const pet = (app, id) => app.oneed('.sbh-float[data-mascot="' + id + '"] .sbh-pet')
export const petButton = (app, id) => app.oneed('.sbh-float[data-mascot="' + id + '"] .sbh-pet-hit')
export const bubble = (app) => app.o$('.sbh-bubble:not([data-closing])')
export const anyBubble = (app) => app.o$('.sbh-bubble')
