// forge-kimi 验过的每一对版本各有一整套夹具（tests/fixtures/kimi/sets.mjs），与 package.json 的 forgeKimiTested 一一对上；
// 真安装的契约（tools/dsh-contract/）怎样判。不起进程、不连网。
// 这里发现不了夹具的内容旧了：那要对真安装跑 sh tools/dsh-contract/run.sh，下面每一对各留一条跳过的测试，免得没跑看不出来。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { run as runInnerContract } from './contracts/kimi-inner.contract.js'
import { SETS } from './fixtures/kimi/sets.mjs'
import { EXPECTED, pairName, summarize } from '../tools/dsh-contract/judge.mjs'

/** @type {Array<{ dshPi: string, piAi: string }>} */
const TABLE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).forgeKimiTested

test('夹具与验过的版本一一对上：SETS 的各对与 forgeKimiTested 逐项相同、次序也同；每份 JSON 里的 dsh 就是它所在的那一对；目录不多不少', async () => {
  assert.deepEqual(SETS.map(({ dshPi, piAi }) => ({ dshPi, piAi })), TABLE)
  for (const { dshPi, piAi, failures, models } of SETS) {
    assert.deepEqual(failures.dsh, { dshPi, piAi }, 'dsh-failures.json')
    assert.deepEqual(models.dsh, { dshPi, piAi }, 'dsh-models.json')
  }
  const dirs = (await readdir(new URL('./fixtures/kimi/', import.meta.url), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  assert.deepEqual(dirs.sort(), SETS.map(({ dshPi, piAi }) => dshPi + '_' + piAi).sort())
})

test('各套夹具的输入相同：样本名相同，同名样本的 upstream、observed、probeVerdict 与第一套相同；第一套的模型一个不少（新版可以多出模型）', () => {
  const [first, ...others] = SETS
  for (const set of others) {
    const label = pairName(set)
    for (const part of /** @type {const} */ (['beforeOutput', 'afterOutput'])) {
      assert.deepEqual(Object.keys(set.failures[part]), Object.keys(first.failures[part]), label + ' 的 ' + part)
      for (const [name, sample] of Object.entries(first.failures[part])) {
        const { chunks: _mine, ...mine } = set.failures[part][name]
        const { chunks: _theirs, ...theirs } = sample
        assert.deepEqual(mine, theirs, label + ' 的 ' + name)
      }
    }
    const ids = new Set(set.models.models.map((model) => model.id))
    assert.deepEqual(first.models.models.filter((model) => !ids.has(model.id)).map((model) => model.id), [], label + ' 少了模型')
  }
})

test('契约不给夹具（第四个参数）就抛错，一条测试也不登记，不落到某一套上', () => {
  /** @type {string[]} */
  const registered = []
  const deps = { test: (/** @type {string} */ name) => registered.push(name), assert }
  const harness = async () => { throw new Error('不该搭') }
  assert.throws(() => /** @type {any} */ (runInnerContract)(deps, '没给夹具', harness), /没给夹具/)
  assert.deepEqual(registered, [])
  // 每一套登记的条数就是真安装那边要的条数（1 条载入、15 条 OpenCode、1 条 Grok 之外的）
  for (const set of SETS) {
    registered.length = 0
    runInnerContract(/** @type {any} */ (deps), 'x', harness, set)
    assert.equal(registered.length, EXPECTED.contract, pairName(set))
    assert.equal(new Set(registered).size, registered.length, pairName(set) + '：名字不重（真安装那边按名字认重报的）')
  }
})

// ── 真安装的契约怎样判（tools/dsh-contract/judge.mjs） ──

const [A, B] = [{ dshPi: '1.0.0', piAi: '1.0.0' }, { dshPi: '2.0.0', piAi: '1.0.0' }]
/** 一份安装的 38 条结果，前 failed 条不过。 */
const resultsOf = (failed = 0) => ['load', ...Array(21).fill('contract'), ...Array(15).fill('opencode'), 'grok'].map((kind, index) => ({ kind, name: kind + index, ok: index >= failed }))
const ran = (pair, over = {}) => ({ prefix: '/opt/x', pair, results: resultsOf(), code: 0, signal: null, ...over })

test('真安装的契约，退出码：每一对都跑了、全过是 0；没有失败只少一对是 4 并点名；有失败是 1，同时有没跑的也是 1、照样点名', () => {
  assert.deepEqual([summarize([ran(A), ran(B)], [A, B]).exitCode, summarize([ran(A), ran(B)], [A, B]).line], [0, 'dsh-contract: 1.0.0 配 pi-ai 1.0.0 38 过 0 败；2.0.0 配 pi-ai 1.0.0 38 过 0 败；退出码 0'])
  const short = summarize([ran(A)], [A, B])
  assert.deepEqual([short.exitCode, short.missing], [4, [B]])
  assert.match(short.line, /2\.0\.0 配 pi-ai 1\.0\.0 没跑/)
  const both = summarize([ran(A, { results: resultsOf(2) })], [A, B])
  assert.deepEqual([both.exitCode, both.missing], [1, [B]])
  assert.match(both.line, /1\.0\.0 配 pi-ai 1\.0\.0 36 过 2 败；2\.0\.0 配 pi-ai 1\.0\.0 没跑/)
})

test('真安装的契约，不许悄悄过：没报回、退出码不是 0、被信号结束、条数或种类不对、同一条报两遍顶掉另一条、读不出版本、一份也没给、表是空的，都是 1——哪怕报回的都过、子进程的退出码是 0', () => {
  const bad = {
    没报回: ran(A, { results: null }),
    '退出码不是 0': ran(A, { code: 13 }),
    被信号结束: ran(A, { code: null, signal: 'SIGKILL' }),
    少一条: ran(A, { results: resultsOf().slice(0, -1) }),
    多一条: ran(A, { results: [...resultsOf(), { kind: 'contract', name: 'more', ok: true }] }),
    '条数对、种类不对': ran(A, { results: resultsOf().map((result) => ({ ...result, kind: result.kind === 'grok' ? 'contract' : result.kind })) }),
    '条数与种类都对、有一条报了两遍': ran(A, { results: resultsOf().map((result, index, all) => (index === 2 ? all[1] : result)) }),
    一条也没有: ran(A, { results: [] }),
    前缀里没有DSH: ran(null, { results: [{ kind: 'load', name: 'load', ok: false }] }),
  }
  for (const [label, run] of Object.entries(bad)) assert.equal(summarize([run, ran(B)], [A, B]).exitCode, 1, label)
  assert.match(summarize([bad['条数与种类都对、有一条报了两遍']], [A]).line, /38 过 0 败（报重了：contract1）；退出码 1/)
  assert.equal(summarize([], [A]).exitCode, 1)
  assert.equal(summarize([ran(A)], []).exitCode, 1)
})

for (const pair of TABLE) {
  test('真安装的契约：' + pairName(pair), { skip: '这一遍没对真的 DSH 安装跑；跑法：sh tools/dsh-contract/run.sh <安装前缀>…（验过的每一对各给一份）' }, () => {})
}
