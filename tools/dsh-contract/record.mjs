// 录一套 Kimi 夹具：第一套的 13 个 upstream 各喂真内层一次，写下它交来的块、旁观到的回应与目录。
// upstream、probeVerdict 从第一套照抄：probeVerdict 是人定的归类，录制只抄、不推。全部录成了才写盘。
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** @import { KimiInnerState } from '../../types/kimi-route.js' */
/** @import { KimiFixtureSet } from '../../tests/fixtures/kimi/sets.mjs' */

const KEY = 'sk-kimi-FAKE-record-0000000000'

/**
 * @param {Extract<KimiInnerState, { ok: true }>} state @param {ReturnType<typeof import('./canned.mjs').cannedUpstream>} upstream
 * @param {Readonly<KimiFixtureSet>} source
 */
export async function record(state, upstream, source) {
  const { inner, versions } = state
  const provider = source.models.provider
  /** @param {string} name @param {any} sample @param {any} step */
  const one = async (name, sample, step) => {
    const queue = upstream.open(source.failures)
    queue.answer(KEY, step)
    const observed = []
    const chunks = []
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'record ' + name }] }]
    for await (const chunk of inner.attempt(KEY, (o) => observed.push({ status: o.status, retryAfter: o.retryAfter })).stream({ provider, model: 'kimi-for-coding', messages })) chunks.push(chunk)
    assert.equal(queue.seen().length, 1, name + '：该恰好一个上游请求')
    assert.equal(observed.length, 1, name + '：observe 该恰好收到一次')
    const plain = JSON.parse(JSON.stringify(chunks))
    assert.deepEqual(chunks, plain, name + '：交来的块写成 JSON 会丢东西')
    return { upstream: sample.upstream, observed: observed[0], chunks: plain, probeVerdict: sample.probeVerdict }
  }
  /** @type {Record<string, unknown>} */
  const beforeOutput = {}
  for (const [name, sample] of Object.entries(source.failures.beforeOutput)) beforeOutput[name] = await one(name, sample, { failure: name })
  /** @type {Record<string, unknown>} */
  const afterOutput = {}
  for (const [name, sample] of Object.entries(source.failures.afterOutput)) afterOutput[name] = await one(name, sample, { failureAfterFirst: name })
  const models = (await inner.listModels(provider)).map((model) => ({ id: model.id, name: model.name }))
  assert.deepEqual(state.stats().refused, {}, '录的时候内层有拒绝')

  const made = 'DSH 的 pi 包 @deepseek-ai/dsh-llm-pi-ai ' + versions.dshPi + ' 配 @earendil-works/pi-ai ' + versions.piAi + '，' + new Date().toISOString().slice(0, 10)
    + '（UTC）用 sh tools/dsh-contract/run.sh --record <安装前缀> 对那一版的真安装录的（断网沙箱、罐头上游），不手改。'
  const dsh = { dshPi: versions.dshPi, piAi: versions.piAi }
  const files = {
    'dsh-failures.json': {
      about: [
        'forge-kimi 的内层（DSH 自带的 pi 适配器）在失败时交来什么：11 种出内容前的失败、2 种出内容后的失败。',
        made,
        'upstream（罐头上游回的）与 probeVerdict（人定的归类）抄自第一套 ' + source.dshPi + '_' + source.piAi + '；observed（只旁观的 fetch 看到的）与 chunks（内层交来的块，原样）是录的。',
      ],
      dsh, beforeOutput, afterOutput,
    },
    'dsh-models.json': {
      about: ['forge-kimi 的模型目录：内层 listModels 给的 id 与名字。', made],
      dsh, provider, models,
    },
  }
  const pair = versions.dshPi + '_' + versions.piAi
  const dir = process.env.SUB_SANDBOX_OUT === undefined ? fileURLToPath(new URL('../../tests/fixtures/kimi/' + pair + '/', import.meta.url)) : '/out'
  await mkdir(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), JSON.stringify(content, null, 2) + '\n')
  return { recorded: dsh, dir: 'tests/fixtures/kimi/' + pair + '/' }
}
