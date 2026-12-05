// d-load 小包：从自己的位置按名字解析、载入 DSH 的 pi 包与 pi-ai（以及几个子路径），记下成败与落点。
const tryResolve = (spec) => { try { return { ok: true, url: import.meta.resolve(spec) } } catch (error) { return { ok: false, code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 300) } } }
const tryImport = async (spec, options) => {
  try { const ns = await import(spec, options); return { ok: true, exports: Object.keys(ns).sort() } } catch (error) { return { ok: false, code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 300) } }
}
export async function load() {
  return {
    importer: import.meta.url,
    resolve: {
      dshPi: tryResolve('@deepseek-ai/dsh-llm-pi-ai'),
      piKimi: tryResolve('@earendil-works/pi-ai/providers/kimi-coding'),
    },
    import: {
      dshPi: await tryImport('@deepseek-ai/dsh-llm-pi-ai'),
      dshPiPackageJson: await tryImport('@deepseek-ai/dsh-llm-pi-ai/package.json', { with: { type: 'json' } }),
      dshPiSrcAdapter: await tryImport('@deepseek-ai/dsh-llm-pi-ai/src/adapter.ts'),
      dshPiLibIndex: await tryImport('@deepseek-ai/dsh-llm-pi-ai/lib/index.js'),
      piKimi: await tryImport('@earendil-works/pi-ai/providers/kimi-coding'),
    },
  }
}
