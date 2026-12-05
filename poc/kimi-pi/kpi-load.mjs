// kpi-load：k-load。链接装进来的插件，它的宿主半部在沙箱里的 DSH 进程中，能从哪几处拿到 pi 库（以及 DSH 的 pi 包）：
//   own     插件自己 node_modules 里的一份（setup-own-copy.sh 从 DSH 安装里原样复制，代替本模块自己的 npm 依赖），不写 peer —— forge-kimi 探针就是这样载的
//   peer    写成 peerDependency、自己不带（DSH 的解析拦截应把它交给 DSH 安装里那一份）
//   path    按 DSH 安装目录的绝对路径 import
//   none    既不写 peer、也不带（应当载不到，不会悄悄落到 DSH 那份）
//   both    写了 peer、又带着自己的一份（看哪个赢）
//   dshpkg  DSH 的 pi 包 @deepseek-ai/dsh-llm-pi-ai（写成 peer）：PiAiAdapter 能不能 new、能不能发；它的 ./src/*.ts 能不能载
// 每一份载成的，都直接发一次 Kimi 请求到假上游，记下线上的 user-agent，并比对模块对象是不是 DSH 那一份。
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { startUpstream, probe, sendOnce, headerOf, PROBE_LINK, ENV, KEYS, BASE_URL, HERE, KIMI_CODING_PATCH, NO_TITLE_PATCH } from './kpi-lib.mjs'

const DSH_PI = '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@earendil-works/pi-ai'
const link = (name, dir) => ({ name, path: `${HERE}/${dir}`, bundle: false })

export const meta = {
  id: 'kpi-load',
  item: 'k-load',
  title: '链接插件的宿主半部从哪拿 pi 库：自己的一份 / peer / 安装路径 / 都没有 / 两样都有 / DSH 的 pi 包',
  timeoutMs: 120_000,
  profile: {
    patch: [KIMI_CODING_PATCH, NO_TITLE_PATCH],
    links: [PROBE_LINK, link('@forge/kimi-load-peer', 'load-peer'), link('@forge/kimi-load-none', 'load-none'), link('@forge/kimi-load-both', 'load-both'), link('@forge/kimi-load-dshpkg', 'load-dshpkg')],
  },
  env: ENV,
}

export async function run(h) {
  const data = { sources: {} }
  const up = await startUpstream({ log: h.log })
  h.defer(() => up.close())
  up.setPlan(() => ({ ok: { text: 'k-load ok' } }))
  const dshModels = await import(pathToFileURL(`${DSH_PI}/dist/models.js`).href)
  const sendAndRecord = async (label, ns) => {
    const n = up.records.length
    let events
    try { events = await sendOnce(ns, { key: KEYS.A, text: `k-load via ${label}` }) } catch (error) { events = ['threw:' + String(error?.message ?? error)] }
    const rec = up.since(n)[0]
    return { events, upstreamRequests: up.since(n).length, userAgent: rec === undefined ? null : headerOf(rec, 'user-agent'), authorization: rec === undefined ? null : headerOf(rec, 'authorization') }
  }

  // own：探针插件自己载的那份
  {
    const control = probe()
    const info = await control.piInfo()
    const ns = await control.piModules()
    let openaiFromPi
    try { openaiFromPi = createRequire(fileURLToPath(info.resolvedFrom)).resolve('openai') } catch (error) { openaiFromPi = 'error: ' + String(error?.message ?? error).slice(0, 200) }
    data.sources.own = { resolved: info.resolvedFrom, version: info.version, openaiFromPi, sameAsDshCopy: ns.models.createModels === dshModels.createModels, send: await sendAndRecord('own', ns) }
  }
  // peer / none / both：各自的小包从自己的位置按名字载
  for (const [label, dir] of [['peer', 'load-peer'], ['none', 'load-none'], ['both', 'load-both']]) {
    const mod = await import(pathToFileURL(`${HERE}/${dir}/index.mjs`).href)
    const { out, ns } = await mod.load()
    data.sources[label] = { ...out, ...(ns === null ? {} : { sameAsDshCopy: ns.models.createModels === dshModels.createModels, send: await sendAndRecord(label, ns) }) }
  }
  // path：按安装目录的绝对路径
  {
    const kimi = await import(pathToFileURL(`${DSH_PI}/dist/providers/kimi-coding.js`).href)
    data.sources.path = { resolved: `${DSH_PI}/dist/models.js`, ok: true, sameAsDshCopy: true, send: await sendAndRecord('path', { models: dshModels, kimi }) }
  }
  // dshpkg：DSH 的 pi 包
  {
    const mod = await import(pathToFileURL(`${HERE}/load-dshpkg/index.mjs`).href)
    const { out, pkg, ns } = await mod.load()
    data.sources.dshpkg = { ...out }
    if (pkg !== null) {
      data.sources.dshpkg.piSameAsDshCopy = ns.models.createModels === dshModels.createModels
      const n = up.records.length
      try { data.sources.dshpkg.sendChunks = await mod.sendViaPiAiAdapter({ pkg, ns, baseUrl: BASE_URL, key: KEYS.B }) } catch (error) { data.sources.dshpkg.sendError = String(error?.stack ?? error).slice(0, 800) }
      const rec = up.since(n)[0]
      data.sources.dshpkg.send = { upstreamRequests: up.since(n).length, userAgent: rec === undefined ? null : headerOf(rec, 'user-agent'), authorization: rec === undefined ? null : headerOf(rec, 'authorization') }
    }
  }
  h.evidence('k-load-sources', data.sources)
  const s = data.sources
  const piUa = 'pi/1.6.0 (linux; node/v24.22.3; x64)'
  h.check('own：插件自己 node_modules 里的一份载成，解析到插件目录里，不是 DSH 那份的模块对象；发出的 user-agent 是 pi 的', s.own.resolved.includes('/probe/node_modules/@earendil-works/pi-ai/') && s.own.sameAsDshCopy === false && s.own.send.userAgent === piUa, s.own)
  h.check('peer：写成 peer、自己不带 → 载到的是 DSH 安装里那一份（同一个模块对象）；直接调它发出的 user-agent 也是 pi 的', s.peer.ok === true && s.peer.sameAsDshCopy === true && s.peer.send?.userAgent === piUa, s.peer)
  h.check('path：按安装目录绝对路径能载、能发，user-agent 是 pi 的', s.path.send.userAgent === piUa, s.path)
  h.check('none：不写 peer 也不带 → 载不到（不会悄悄落到 DSH 那份）', s.none.ok === false, s.none)
  h.note(`both（写了 peer 又带着自己的）：${s.both.ok ? (s.both.sameAsDshCopy ? '用的是 DSH 那份（peer 赢）' : '用的是自己的那份') : '载不到'}；解析到 ${s.both.resolved ?? s.both.resolveError?.message}`)
  h.note(`dshpkg：${s.dshpkg.ok ? `PiAiAdapter 载成；./src/*.ts：${JSON.stringify(s.dshpkg.srcImport)}；经它发出的 user-agent：${s.dshpkg.send?.userAgent}` : '载不到：' + JSON.stringify(s.dshpkg.importError)}`)
  h.check('dshpkg：DSH 的 pi 包写成 peer 能载到 PiAiAdapter，插件自己 new 一个能发请求；经它发出的 user-agent 是 DSH 的，不是 pi 的', s.dshpkg.ok === true && typeof s.dshpkg.send?.userAgent === 'string' && s.dshpkg.send.userAgent.startsWith('deepseek-harness/'), s.dshpkg)
  return data
}
