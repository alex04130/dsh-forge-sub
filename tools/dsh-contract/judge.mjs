// 判一次真安装的契约（run.mjs 用）：纯函数，不起进程、不读盘。tests/kimi-sets.test.mjs 钉住。
// 判法一律往严里：子进程没报回、被信号结束、退出码不是 0、条数不是恰好这么多、名字有重的，都算失败——契约是照夹具的键循环登记的，
// 少了样本只会少几条测试，不会自己报错；同一条报两遍会把少掉的那条顶上，只数条数看不出来。

/** 每份安装该报回几条，按种类：载入、契约（11 种出内容前的失败、2 种之后的、别的 8 条）、forge-opencode（3 条加三种协议各 4 条）、Grok 输出上限。 */
export const EXPECTED = Object.freeze({ load: 1, contract: 21, opencode: 15, grok: 1 })
export const EXPECTED_TOTAL = Object.values(EXPECTED).reduce((sum, n) => sum + n, 0)

/**
 * @typedef {{ dshPi: string, piAi: string }} Pair
 * @typedef {{ kind: string, name: string, ok: boolean, error?: string }} CheckResult
 * @typedef {{
 *   prefix: string, pair: Pair | null,
 *   results: CheckResult[] | null, code: number | null, signal: string | null, note?: string,
 * }} InstallRun
 *   prefix：给的安装前缀（宿主机上的）；pair：装着的是哪一对（读不出是 null）；results：子进程报回的（没报回是 null）；note：没起得来等的原因
 */

/** @param {Pair} pair */
export const pairName = (pair) => pair.dshPi + ' 配 pi-ai ' + pair.piAi
/** @param {Pair | null} a @param {Pair} b */
const samePair = (a, b) => a !== null && a.dshPi === b.dshPi && a.piAi === b.piAi

/** 一份安装：过几条、败几条，与条数之外的毛病。 @param {InstallRun} run */
export function judgeInstall(run) {
  /** @type {string[]} */
  const problems = []
  if (run.note !== undefined) problems.push(run.note)
  if (run.signal !== null) problems.push('子进程被信号 ' + run.signal + ' 结束')
  else if (run.code !== 0) problems.push('子进程的退出码是 ' + run.code)
  const results = run.results ?? []
  if (run.results === null) problems.push('子进程没报回结果')
  else {
    for (const [kind, want] of Object.entries(EXPECTED)) {
      const got = results.filter((result) => result.kind === kind).length
      if (got !== want) problems.push(kind + ' 报回 ' + got + ' 条，该是 ' + want + ' 条')
    }
    if (results.length !== EXPECTED_TOTAL) problems.push('共报回 ' + results.length + ' 条，该是 ' + EXPECTED_TOTAL + ' 条')
    const names = results.map((result) => result.name)
    const repeated = [...new Set(names.filter((name, index) => names.indexOf(name) !== index))]
    if (repeated.length > 0) problems.push('报重了：' + repeated.join('、'))
  }
  const pass = results.filter((result) => result.ok === true).length
  return { label: run.pair === null ? run.prefix : pairName(run.pair), pass, fail: results.length - pass, problems, ok: problems.length === 0 && pass === EXPECTED_TOTAL }
}

/**
 * 全部安装：退出码、没跑的几对与末尾那一行汇总。
 * @param {InstallRun[]} runs @param {Pair[]} table package.json 的 forgeKimiTested
 */
export function summarize(runs, table) {
  const installs = runs.map(judgeInstall)
  const missing = table.filter((pair) => !runs.some((run) => samePair(run.pair, pair)))
  const failed = runs.length === 0 || table.length === 0 || installs.some((install) => !install.ok)
  const exitCode = failed ? 1 : missing.length > 0 ? 4 : 0
  const parts = [
    ...installs.map((install) => install.label + ' ' + install.pass + ' 过 ' + install.fail + ' 败' + (install.problems.length === 0 ? '' : '（' + install.problems.join('；') + '）')),
    ...missing.map((pair) => pairName(pair) + ' 没跑'),
  ]
  return { installs, missing, exitCode, line: 'dsh-contract: ' + parts.join('；') + '；退出码 ' + exitCode }
}
