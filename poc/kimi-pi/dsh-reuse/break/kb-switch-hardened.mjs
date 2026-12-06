// kb-switch-hardened：同 kb-switch.mjs 的 run（期望不变：全部成立），profile 里 link 的是 break/hardened（H1–H4 收紧版）。
import { meta as base } from './kb-switch.mjs'
import { HARDENED_LINK, NO_TITLE_PATCH } from './kb-lib.mjs'
export { run } from './kb-switch.mjs'
export const meta = { ...base, id: 'kb-switch-hardened', title: `${base.title}（收紧版）`, profile: { patch: [NO_TITLE_PATCH], links: [HARDENED_LINK] } }
