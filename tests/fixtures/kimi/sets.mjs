// @ts-check
// forge-kimi 验过的每一对版本（package.json 的 forgeKimiTested）各一整套夹具：DSH 的 pi 适配器在失败时交来什么、目录里有哪些模型。
// 目录名是「DSH 的 pi 包版本_pi-ai 版本」，次序同 forgeKimiTested；两边逐项相同由 tests/kimi-sets.test.mjs 核。
// 第一套是录制的输入（upstream、probeVerdict）：别的各套由 sh tools/dsh-contract/run.sh --record <安装前缀> 对那一版真安装录出来，不手写。
// 这里不核 JSON 的形状（一律当 any 收下）：缺了样本、多了键由测试报，不由 tsc 报。
import FAILURES_023 from './0.2.3-alpha.2_1.6.0/dsh-failures.json' with { type: 'json' }
import MODELS_023 from './0.2.3-alpha.2_1.6.0/dsh-models.json' with { type: 'json' }
import FAILURES_030 from './0.3.0-rc.4_1.11.0/dsh-failures.json' with { type: 'json' }
import MODELS_030 from './0.3.0-rc.4_1.11.0/dsh-models.json' with { type: 'json' }
import FAILURES_040 from './0.4.0-alpha.1_1.11.0/dsh-failures.json' with { type: 'json' }
import MODELS_040 from './0.4.0-alpha.1_1.11.0/dsh-models.json' with { type: 'json' }
import FAILURES_040RC from './0.4.0-rc.1_1.12.0/dsh-failures.json' with { type: 'json' }
import MODELS_040RC from './0.4.0-rc.1_1.12.0/dsh-models.json' with { type: 'json' }

/** @import { InnerChunk, Observed } from '../../../types/kimi-route.js' */

/**
 * @typedef {'q429-5h' | 'q403-weekly' | 'q429-credit' | 'q403-monthly' | 'x1-sse-quota' | 'x2-429-no-envelope' | 'x3-429-plain-text'
 *   | 'n429-concurrency' | 'n429-overloaded' | 'n401-invalid-key' | 'n403-terminated'} BeforeOutputSample  出内容前的失败（11 种）
 * @typedef {'destroy' | 'sse-quota'} AfterOutputSample  出第一块内容之后的失败（2 种）
 * @typedef {{
 *   upstream: { status: number, contentType: string, retryAfter: string | null, body: string | null, events: ReadonlyArray<unknown> | null, end: string },
 *   observed: Observed, chunks: InnerChunk[], probeVerdict: string,
 * }} KimiSample
 * @typedef {{
 *   about: string[], dsh: { dshPi: string, piAi: string },
 *   beforeOutput: Record<BeforeOutputSample, KimiSample>, afterOutput: Record<AfterOutputSample, KimiSample>,
 * }} KimiFailures  dsh-failures.json
 * @typedef {{ about: string[], dsh: { dshPi: string, piAi: string }, provider: string, models: Array<{ id: string, name: string }> }} KimiModels  dsh-models.json
 * @typedef {{ dshPi: string, piAi: string, failures: KimiFailures, models: KimiModels }} KimiFixtureSet
 */

/** @param {string} dshPi @param {string} piAi @param {any} failures @param {any} models @returns {Readonly<KimiFixtureSet>} */
const set = (dshPi, piAi, failures, models) => Object.freeze({ dshPi, piAi, failures, models })

/** 每一对一套，次序同 forgeKimiTested。 @type {readonly [Readonly<KimiFixtureSet>, ...Readonly<KimiFixtureSet>[]]} */
export const SETS = Object.freeze([
  set('0.2.3-alpha.2', '1.6.0', FAILURES_023, MODELS_023),
  set('0.3.0-rc.4', '1.11.0', FAILURES_030, MODELS_030),
  set('0.4.0-alpha.1', '1.11.0', FAILURES_040, MODELS_040),
  set('0.4.0-rc.1', '1.12.0', FAILURES_040RC, MODELS_040RC),
])
