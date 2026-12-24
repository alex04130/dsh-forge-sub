// 给真内层的罐头上游：每把 key 排好回答，照夹具的 upstream 回（回应的造法同离线测试，tests/fakes/fake-dsh-pi.js）。
import { textSpec, untilAborted, upstreamResponse } from '../../tests/fakes/fake-dsh-pi.js'

/** @import { KimiStep } from '../../tests/contracts/kimi-inner.contract.js' */
/** @import { KimiFailures } from '../../tests/fixtures/kimi/sets.mjs' */

export function cannedUpstream() {
  /** 现在这一条的：夹具、各把 key 排着的回答、收到的请求。 @type {{ failures: KimiFailures, queues: Map<string, KimiStep[]>, seen: Array<{ authorization: string }> } | null} */
  let current = null
  return {
    /** 内层拿到的 fetch。 @param {unknown} _url @param {RequestInit} [init] */
    fetch: async (_url, init) => {
      if (current === null) throw new Error('罐头上游：还没开始就来了请求')
      const authorization = new Headers(init?.headers).get('authorization') ?? ''
      current.seen.push({ authorization })
      const step = current.queues.get(authorization.replace(/^Bearer /, ''))?.shift()
      if (step === undefined) throw new Error('罐头上游：没给这把 key 排回答')
      if ('text' in step) return upstreamResponse(textSpec(step.text), init?.signal)
      if ('failure' in step) return upstreamResponse(current.failures.beforeOutput[step.failure].upstream, init?.signal)
      if ('failureAfterFirst' in step) return upstreamResponse(current.failures.afterOutput[step.failureAfterFirst].upstream, init?.signal)
      if ('stall' in step) return untilAborted(init?.signal)
      throw new Error('罐头上游：不排 throw 这一步')
    },
    /** 开始新的一条：排的与收到的都清空。 @param {KimiFailures} failures */
    open(failures) {
      const mine = { failures, queues: new Map(), seen: /** @type {Array<{ authorization: string }>} */ ([]) }
      current = mine
      return {
        /** @param {string} apiKey @param {KimiStep} step */
        answer: (apiKey, step) => { mine.queues.set(apiKey, [...(mine.queues.get(apiKey) ?? []), step]) },
        seen: () => mine.seen,
      }
    },
  }
}
