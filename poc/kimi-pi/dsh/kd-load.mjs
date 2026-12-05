// kd-load：d-load。链接装进来的插件，它的宿主半部怎样拿到 DSH 的 pi 包（@deepseek-ai/dsh-llm-pi-ai）与 pi-ai：
//   probe          peerDependencies 写两样（探针 forge-kimi 就是这样载的）；插件目录里什么都不装
//   load-dsh-only  peer 只写 DSH 的 pi 包，不写 pi-ai
//   load-none      什么 peer 都不写，也不带
// 看：解析落点、是不是 DSH 自己用的那个模块对象（和按安装路径直接 import 的比；和 DSH 自带 kimi-coding 路由登记的适配器实例比）、
// package.json 的 exports 让 import 什么（./package.json、./src/*.ts、./lib/index.js），以及探针的载入自查（不联网的一次完整 stream()）。
import { existsSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { probe, PROBE_LINK, PROBE_DIR, ENV, HERE, KIMI_CODING_PATCH, NO_TITLE_PATCH } from './kd-lib.mjs'

const DSH_NM = '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules'
const link = (name, dir) => ({ name, path: `${HERE}/${dir}`, bundle: false })

export const meta = {
  id: 'kd-load',
  item: 'd-load',
  title: '链接插件的宿主半部经 peerDependencies 拿到 DSH 的 pi 包与 pi-ai；不写 peer 时怎样；exports 让载什么；载入自查',
  timeoutMs: 120_000,
  profile: {
    patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH],
    links: [PROBE_LINK, link('@forge/kimi-dsh-load-none', 'load-none'), link('@forge/kimi-dsh-load-dsh-only', 'load-dsh-only')],
  },
  env: ENV,
}

export async function run(h) {
  const data = {}
  const control = probe()
  const pkg = JSON.parse(readFileSync(`${PROBE_DIR}/package.json`, 'utf8'))
  data.probe = {
    peerDependencies: pkg.peerDependencies ?? null,
    dependencies: pkg.dependencies ?? null,
    hasNodeModules: existsSync(`${PROBE_DIR}/node_modules`),
    selfCheck: await control.selfCheck(),
  }
  // 和 DSH 安装路径直接 import 的模块对象比
  const installedDshPi = await import(pathToFileURL(`${DSH_NM}/@deepseek-ai/dsh-llm-pi-ai/lib/index.js`).href)
  const installedKimi = await import(pathToFileURL(`${DSH_NM}/@earendil-works/pi-ai/dist/providers/kimi-coding.js`).href)
  data.probe.sameAsInstalled = {
    PiAiAdapter: control.modules.PiAiAdapter === installedDshPi.PiAiAdapter,
    kimiCodingProvider: control.modules.kimiCodingProvider === installedKimi.kimiCodingProvider,
  }
  // 和 DSH 自带 kimi-coding 路由登记的适配器实例比（只为核对，读的是 LlmRuntime 的私有字段 adapters）
  try {
    const registration = h.service('llm').adapters?.get?.('kimi-coding')
    data.probe.builtinAdapterIsInstanceOfProbesClass = registration === undefined ? null : registration.adapter instanceof control.modules.PiAiAdapter
    data.probe.builtinAdapterClassName = registration?.adapter?.constructor?.name ?? null
  } catch (error) { data.probe.builtinAdapterIsInstanceOfProbesClass = { error: String(error?.message ?? error) } }
  data.probe.forgeKimiRegistered = h.service('llm').listProviders().some((p) => p.id === 'forge-kimi')
  // 小包：从各自的位置按名字载
  for (const [label, dir] of [['load-dsh-only', 'load-dsh-only'], ['load-none', 'load-none']]) {
    const mod = await import(pathToFileURL(`${HERE}/${dir}/index.mjs`).href)
    data[label] = { package: JSON.parse(readFileSync(`${HERE}/${dir}/package.json`, 'utf8')).peerDependencies ?? null, ...(await mod.load()) }
  }
  data.exportsField = JSON.parse(readFileSync(`${DSH_NM}/@deepseek-ai/dsh-llm-pi-ai/package.json`, 'utf8')).exports
  data.installedLibExports = Object.keys(installedDshPi).sort()
  h.evidence('d-load', data)

  const sc = data.probe.selfCheck
  h.check('probe：peer 写两样、插件目录里没有 node_modules；两样都解析到 DSH 安装里，与按安装路径 import 的是同一个模块对象',
    data.probe.hasNodeModules === false && sc.resolved?.dshPi?.startsWith(`file://${DSH_NM}/@deepseek-ai/dsh-llm-pi-ai/`) && sc.resolved?.piKimi?.startsWith(`file://${DSH_NM}/@earendil-works/pi-ai/`)
      && data.probe.sameAsInstalled.PiAiAdapter === true && data.probe.sameAsInstalled.kimiCodingProvider === true, data.probe)
  h.check('probe：DSH 自带 kimi-coding 路由登记的适配器就是探针拿到的 PiAiAdapter 类的实例（同一个类）', data.probe.builtinAdapterIsInstanceOfProbesClass === true, { builtin: data.probe.builtinAdapterClassName })
  h.check('probe：载入自查通过（导出在；手拼的 profile 被收下；经罐头 fetch 跑完一次 stream()：块序列正常、线上 user-agent 是 DSH 的、authorization 是给的 key）', sc.ok === true, sc)
  h.check('probe：forge-kimi 登记成功', data.probe.forgeKimiRegistered === true, null)
  const d = data['load-dsh-only']
  h.check('load-dsh-only：DSH 的 pi 包载得到（导出 Config, PiAiAdapter, apply, inject, name, supportedProtocols）；pi-ai 没写 peer → 载不到',
    d.import.dshPi.ok === true && JSON.stringify(d.import.dshPi.exports) === JSON.stringify(['Config', 'PiAiAdapter', 'apply', 'inject', 'name', 'supportedProtocols']) && d.import.piKimi.ok === false, d)
  h.check('exports：./package.json 能载；./src/adapter.ts 载不了（node_modules 下不剥类型）；./lib/index.js 不在 exports 里',
    d.import.dshPiPackageJson.ok === true && d.import.dshPiSrcAdapter.ok === false && d.import.dshPiLibIndex.ok === false, { pkg: d.import.dshPiPackageJson, src: d.import.dshPiSrcAdapter, lib: d.import.dshPiLibIndex })
  const n = data['load-none']
  h.check('load-none：什么 peer 都不写、也不带 → DSH 的 pi 包与 pi-ai 都载不到（不会悄悄落到 DSH 那份）', n.import.dshPi.ok === false && n.import.piKimi.ok === false, n)
  return data
}
