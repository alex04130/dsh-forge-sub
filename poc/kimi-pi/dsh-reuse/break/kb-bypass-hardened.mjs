// kb-bypass-hardened：同 kb-bypass.mjs 的 run，profile 里 link 的是 break/hardened（H1–H4 收紧版），KB_HARDENED=1（期望变成「被拒」）。
import { meta as base } from './kb-bypass.mjs'
import { HARDENED_LINK, NO_TITLE_PATCH, kbEnv } from './kb-lib.mjs'
export { run } from './kb-bypass.mjs'
export const meta = { ...base, id: 'kb-bypass-hardened', title: `${base.title}（收紧版）`, profile: { patch: [NO_TITLE_PATCH], links: [HARDENED_LINK] }, env: { ...kbEnv({ autoSwitch: false }), KB_HARDENED: '1' } }
