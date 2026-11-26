// providers/deepseek-account：DSH 自己登录的 DeepSeek 账号——只读。
//
// DSH 0.2.3 自带宿主服务 deepseekAccount（包 @deepseek-ai/dsh-deepseek-account，源码
// packages/account/deepseek-account/src/index.ts）。插件只用它的三个读方法：
//   getState()          只读本地凭据记录，不联网 → { status: 'signed-out' | 'credential-stored', links, attempt }
//                       凭据记录损坏时抛 PlatformAuthError（message 形如 'account: storage'）
//   getProfile(client)  → { status: 'ready', value: { id, name, contact, avatarUrl } } | { status: 'failed' } | null
//                       contact 是平台打码后的手机号或邮箱；null：没登录，或读的途中凭据变了
//   getBalance(client)  → { status: 'ready', value: AccountWallet[], bonusWallets: AccountWallet[] } | { status: 'failed' } | null
//                       AccountWallet = { currency: 'CNY' | 'USD', balance: 十进制字符串（保留平台给的精度，可为负） }
// 变化通知用两个事件：credentials/record-updated(key)（只看 CREDENTIAL_KEY）与 deepseek-account/signed-out。
// 不调 startSignIn / cancelSignIn / signOut（面板不发起、也不退出这个登录），不调 getPlatformSession /
// resolveRequestCredential（那两个带 token），不读凭据库，自己不向 DeepSeek 发任何请求。
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { accountIdFor } from '../../core/ids.js'

/** DSH 存这个登录的凭据键（只用来认事件，从不读它）。 */
export const DSH_ACCOUNT_CREDENTIAL_KEY = 'deepseek-account-platform/default'
/** 「DSH 的 DeepSeek 账号」这个固定身份：一台 DSH 只有一个这样的登录，换人登录也还是这一行。 */
export const DSH_ACCOUNT_IDENTITY = 'dsh-account:' + DSH_ACCOUNT_CREDENTIAL_KEY
export const DSH_ACCOUNT_ID = accountIdFor('deepseek', DSH_ACCOUNT_IDENTITY)
/** 行的名字（缺省的中文说法；面板按 origin: 'dsh' 用自己词典里的名字）。 */
export const DSH_ACCOUNT_LABEL = 'DeepSeek 账号'

/**
 * 取到的东西像不像 deepseekAccount 服务（至少有 getState 与 getBalance）。不像就当没有。
 * @param {unknown} value
 * @returns {{ getState: () => Promise<any>, getBalance: (client: AccountClient) => Promise<any>, getProfile?: (client: AccountClient) => Promise<any> } | undefined}
 */
export function asDeepseekAccountService(value) {
  const service = /** @type {any} */ (value)
  return service !== null && typeof service === 'object' && typeof service.getState === 'function' && typeof service.getBalance === 'function' ? service : undefined
}

// ── 十进制金额 ────────────────────────────────────────────────────────────

/** DSH 接受的写法（DA/details.ts 的 decimal）：可省整数或小数部分，可带十进制指数。 */
const DSH_DECIMAL = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i
const DECIMAL_PARTS = /^(-?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i
/** 指数与位数的上限：金额用不到更大的，免得一串病态的数字让 BigInt 算很久。 */
const MAX_EXPONENT = 40
const MAX_LENGTH = 80

/**
 * @typedef {{ units: bigint, scale: number }} Decimal  值 = units × 10^(−scale)，scale ≥ 0。
 * @typedef {{ version: string, locale: string, timezoneOffsetSeconds: number }} AccountClient
 */

/**
 * 十进制字符串 → 精确的定点数。读不懂是 null。
 * @param {unknown} text
 * @returns {Decimal | null}
 */
export function parseDecimal(text) {
  if (typeof text !== 'string' || text.length > MAX_LENGTH || !DSH_DECIMAL.test(text)) return null
  const parts = /** @type {RegExpExecArray} */ (DECIMAL_PARTS.exec(text))
  const [, sign, whole, fraction = '', exponentText = '0'] = parts
  const exponent = Number(exponentText)
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > MAX_EXPONENT) return null
  let units = BigInt((whole + fraction) === '' ? '0' : whole + fraction)
  let scale = fraction.length - exponent
  if (scale < 0) {
    units *= 10n ** BigInt(-scale)
    scale = 0
  }
  return { units: sign === '-' ? -units : units, scale }
}

/** @param {Decimal} a @param {Decimal} b @returns {Decimal} */
export function addDecimals(a, b) {
  const scale = Math.max(a.scale, b.scale)
  return { units: a.units * 10n ** BigInt(scale - a.scale) + b.units * 10n ** BigInt(scale - b.scale), scale }
}

/**
 * 定点数 → 普通数字：先写成十进制文字再转一次，只在最后舍入一次（不会出现 0.1 + 0.2 那样的累加误差）。
 * @param {Decimal} value
 */
export function decimalToNumber(value) {
  const negative = value.units < 0n
  const digits = (negative ? -value.units : value.units).toString().padStart(value.scale + 1, '0')
  const cut = digits.length - value.scale
  const number = Number((negative ? '-' : '') + digits.slice(0, cut) + (value.scale > 0 ? '.' + digits.slice(cut) : ''))
  return Object.is(number, -0) ? 0 : number
}

/** @param {string} code @param {string} message */
const codeError = (code, message) => Object.assign(new Error(message), { code })

/**
 * getBalance 的 ready 结果 → 契约里的 balances：每个币种 total = 充值 + 赠金（同币种多个钱包先各自相加）。
 * 两部分都留着给详情页（toppedUp、granted）；只出现在一边的币种，另一边不写。负数照实给出。
 * 两个钱包列表都空：null（读数里没有余额，不编 0）。有一个金额读不懂：整份算读不懂，不悄悄少算。
 * @param {any} balance
 * @returns {Record<string, { total: number, toppedUp?: number, granted?: number }> | null}
 */
export function walletBalances(balance) {
  if (balance?.status !== 'ready' || !Array.isArray(balance.value) || !Array.isArray(balance.bonusWallets)) {
    throw codeError('QUOTA_UPSTREAM_ERROR', 'DSH 给出的余额不是预期的结构')
  }
  /** @type {Map<string, { toppedUp?: Decimal, granted?: Decimal }>} */
  const parts = new Map()
  /** @param {any} wallet @param {'toppedUp' | 'granted'} part */
  const add = (wallet, part) => {
    const currency = wallet?.currency
    // DSH 只给这两种币种（它自己的校验就这么限定）；契约也只认这两种。
    if (currency !== 'CNY' && currency !== 'USD') return
    const amount = parseDecimal(wallet.balance)
    if (amount === null) throw codeError('QUOTA_UPSTREAM_ERROR', 'DSH 给出的余额金额读不懂')
    const entry = parts.get(currency) ?? {}
    const previous = entry[part]
    entry[part] = previous === undefined ? amount : addDecimals(previous, amount)
    parts.set(currency, entry)
  }
  for (const wallet of balance.value) add(wallet, 'toppedUp')
  for (const wallet of balance.bonusWallets) add(wallet, 'granted')
  /** @type {Record<string, { total: number, toppedUp?: number, granted?: number }>} */
  const out = {}
  for (const currency of ['CNY', 'USD']) {
    const entry = parts.get(currency)
    if (entry === undefined) continue
    const sum = entry.toppedUp !== undefined && entry.granted !== undefined ? addDecimals(entry.toppedUp, entry.granted) : /** @type {Decimal} */ (entry.toppedUp ?? entry.granted)
    out[currency] = {
      total: decimalToNumber(sum),
      ...(entry.toppedUp === undefined ? {} : { toppedUp: decimalToNumber(entry.toppedUp) }),
      ...(entry.granted === undefined ? {} : { granted: decimalToNumber(entry.granted) }),
    }
  }
  return Object.keys(out).length === 0 ? null : out
}

// ── 调用方身份（client） ──────────────────────────────────────────────────

/** 进平台请求头 x-client-version 的值：可打印 ASCII，不超过 64 个字符（DSH 宿主内直接调用时不替我们校验）。 */
const CLIENT_VERSION = /^[\x21-\x7e]{1,64}$/

/**
 * getProfile / getBalance 要的 client 参数（DSH 把它变成平台请求头 x-client-version / -locale / -timezone-offset）。
 * 宿主自己填：version 用正在运行的 DSH 的版本号（和 DSH 网页自己发的一样），找不到时如实写成本插件自己的版本；
 * locale 固定 zh-CN（只决定平台回话用的语言，余额与资料里没有要翻译的文字）；时区取宿主这台机器的。
 * @param {{ dshVersion?: string | null, pluginVersion?: string | null, now?: number }} options
 * @returns {AccountClient}
 */
export function accountClientMetadata(options) {
  const dsh = typeof options.dshVersion === 'string' && CLIENT_VERSION.test(options.dshVersion) ? options.dshVersion : null
  const own = 'forge-subscription/' + (typeof options.pluginVersion === 'string' && /^[\x21-\x7e]{1,40}$/.test(options.pluginVersion) ? options.pluginVersion : '0')
  const at = new Date(typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now())
  // getTimezoneOffset 是「西经为正的分钟数」，平台要「东经为正的秒数」。
  const offset = -at.getTimezoneOffset() * 60
  return { version: dsh ?? own, locale: 'zh-CN', timezoneOffsetSeconds: Object.is(offset, -0) ? 0 : offset }
}

/**
 * 正在运行的 DSH 的版本号：从它的入口脚本（process.argv[1]）往上找 @deepseek-ai/dsh 的 package.json。
 * 只读那个公开的包清单；找不到就是 null。
 * @param {unknown} entry
 * @returns {string | null}
 */
export function dshVersionFrom(entry) {
  if (typeof entry !== 'string' || entry === '') return null
  try {
    let dir = dirname(realpathSync(entry))
    for (let depth = 0; depth < 8; depth += 1) {
      const file = join(dir, 'package.json')
      if (existsSync(file)) {
        const manifest = JSON.parse(readFileSync(file, 'utf8'))
        if (manifest?.name === '@deepseek-ai/dsh' && typeof manifest.version === 'string' && CLIENT_VERSION.test(manifest.version)) return manifest.version
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch {
    // 入口不是文件、包清单读不了：当作不知道。
  }
  return null
}
