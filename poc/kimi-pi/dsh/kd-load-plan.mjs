// kd-load-plan：d-load 换成方案 3.1 的写法再跑一次。小包 load-plan/ 的 package.json 照方案写（peer 写确切版本 0.2.3-alpha.2、1.6.0，
// 加 peerDependenciesMeta optional），从嵌套的 providers/kimi/dsh-pi.js 用 import(常量) 载四个说明符（方案 4.3）。
// 第一版是 2026-12-05 复核（事实一组）写的、在它的副本里跑过（holds 3/3）；这里照抄，加了一条「解析结果不在插件目录下」，
// 另记 DSH 进程的入口（process.argv[1]）与从它往上找到的安装根，只作证据，看载入自查第 3 条可以怎样写（方案 3.8）。
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HERE, KIMI_CODING_PATCH, NO_TITLE_PATCH, ENV } from './kd-lib.mjs'

const DSH_NM = '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules'
const PLUGIN_DIR = `${HERE}/load-plan`

export const meta = {
  id: 'kd-load-plan',
  item: 'd-load',
  title: '方案的 package.json 写法（确切版本的可选 peer）与 import(常量)：从嵌套文件载四个说明符，落在 DSH 安装里，不在插件目录下',
  timeoutMs: 90_000,
  profile: { patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH], links: [{ name: '@forge/kimi-dsh-load-plan', path: PLUGIN_DIR, bundle: false }] },
  env: ENV,
}

/** 从 DSH 入口脚本的真实路径往上找，第一个 package.json 名为 @deepseek-ai/dsh 的目录；找不到是 null。 */
function installRootFromEntry() {
  const entry = process.argv[1] ?? null
  let real = null
  try { real = entry === null ? null : realpathSync(entry) } catch { /* null */ }
  let dir = real === null ? null : dirname(real)
  while (dir !== null && dir !== dirname(dir)) {
    const file = join(dir, 'package.json')
    if (existsSync(file)) {
      try { if (JSON.parse(readFileSync(file, 'utf8')).name === '@deepseek-ai/dsh') return { entry, entryReal: real, root: dir } } catch { /* 往上 */ }
    }
    dir = dirname(dir)
  }
  return { entry, entryReal: real, root: null }
}

export async function run(h) {
  const mod = await import(pathToFileURL(`${PLUGIN_DIR}/index.js`).href)
  const out = await mod.load()
  const installedDshPi = await import(pathToFileURL(`${DSH_NM}/@deepseek-ai/dsh-llm-pi-ai/lib/index.js`).href)
  const installedKimi = await import(pathToFileURL(`${DSH_NM}/@earendil-works/pi-ai/dist/providers/kimi-coding.js`).href)
  const same = out.ok ? { PiAiAdapter: out.modules.PiAiAdapter === installedDshPi.PiAiAdapter, kimiCodingProvider: out.modules.kimiCodingProvider === installedKimi.kimiCodingProvider } : null
  // 和 DSH 自带 kimi-coding 路由登记的适配器实例比（只为核对，读的是 LlmRuntime 的私有字段 adapters）
  let builtinInstance = null
  try { const reg = h.service('llm').adapters?.get?.('kimi-coding'); builtinInstance = reg === undefined || !out.ok ? null : reg.adapter instanceof out.modules.PiAiAdapter } catch (e) { builtinInstance = String(e) }
  const pluginReal = realpathSync(PLUGIN_DIR)
  const resolved = Object.values(out.resolve)
  const notUnderPlugin = resolved.every((r) => r.ok && typeof r.real === 'string' && !r.real.startsWith(pluginReal + '/'))
  const install = installRootFromEntry()
  const underInstallFromEntry = install.root === null ? null : resolved.every((r) => r.ok && typeof r.real === 'string' && r.real.startsWith(install.root + '/node_modules/'))
  const ev = {
    importer: out.importer, resolve: out.resolve, ok: out.ok, error: out.error ?? null, versions: out.versions ?? null, shape: out.shape ?? null,
    sameAsInstalled: same, builtinInstance, pluginDirReal: pluginReal, notUnderPlugin,
    dshEntry: { ...install, execPath: process.execPath, underInstallFromEntry },
  }
  h.evidence('d-load-plan', ev)
  h.note('DSH 入口 ' + String(install.entry) + ' → 真实路径 ' + String(install.entryReal) + '；往上找到的安装根 ' + String(install.root) + '；三个解析结果都在它的 node_modules 下：' + String(underInstallFromEntry))
  const nm = (u) => u.slice(0, u.lastIndexOf('/node_modules/') + '/node_modules/'.length)
  h.check('嵌套文件里 import(常量)、peer 写确切版本并标 optional：两个包、三个说明符都解析到 DSH 安装里，同一个 node_modules 根',
    out.ok === true && out.resolve.dshPi.ok && out.resolve.piKimi.ok && out.resolve.piVersion.ok
      && out.resolve.dshPi.url.startsWith(`file://${DSH_NM}/`) && nm(out.resolve.dshPi.url) === nm(out.resolve.piKimi.url) && nm(out.resolve.piKimi.url) === nm(out.resolve.piVersion.url), ev)
  h.check('与按安装路径 import 的是同一个模块对象；DSH 自带 kimi-coding 的适配器是这个类的实例', same?.PiAiAdapter === true && same?.kimiCodingProvider === true && builtinInstance === true, ev)
  h.check('读到版本：dsh-llm-pi-ai 的 package.json 是 0.2.3-alpha.2，PI_AI_VERSION 是 1.6.0；形状对', out.versions?.dshPi === '0.2.3-alpha.2' && out.versions?.piAi === '1.6.0' && out.shape === true, ev)
  h.check('三个解析结果的真实路径都不在插件目录下', notUnderPlugin === true, ev)
}
