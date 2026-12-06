// kb-chaos-hardened：同 kb-chaos.mjs 的 run（期望不变：全部成立），profile 里 link 的是 break/hardened（H1–H4 收紧版）。
import { meta as base } from './kb-chaos.mjs'
import { HARDENED_LINK, NO_TITLE_PATCH } from './kb-lib.mjs'
export { run } from './kb-chaos.mjs'
export const meta = { ...base, id: 'kb-chaos-hardened', title: `${base.title}（收紧版）`, profile: { patch: [NO_TITLE_PATCH], links: [HARDENED_LINK] } }
