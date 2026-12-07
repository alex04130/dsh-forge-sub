// @ts-check
// 工具名与调用 id 的规整（MB §3.0「工具名与 id」，claude-bridge 方案 4.1）：中立，不按家分支，各家驱动只给自己的长度上限。
//   - 只保留 [A-Za-z0-9_-]；别的字符按 UTF-8 每个字节转义成 _xHH（小写十六进制）。原名里的 _ 后面正好是 xHH 时，这个 _ 自己也转义成 _x5f，
//     所以转义是单射、可以原样解回（decodeToolName）。
//   - 转义后超过上限就截断并加短哈希（原名的 sha256 前 8 位）：截断的名字解不回，只能经同一次建的表（toolNameTable）查回原名。
//   - 撞名（两个不同的 DSH 工具名规整成同一个原生名）以 UNSUPPORTED_OPTION 拒绝，不悄悄改名。
//   - 外家的调用 id（种入的历史里别家模型发的调用）同样规整，tool_use 与 tool_result 两头查同一张表（callIdTable），结果就配得上；
//     已经合规的 id（Claude 自己发的）原样不动；撞了以 UNSUPPORTED_CONTENT 拒绝。
// 本文件不发网络、不读配置、不写日志。
import { createHash } from 'node:crypto'
import { BridgeError, DSH_CODES } from './failures.js'

/** 原生工具名缺省的长度上限（Messages 接口的工具名上限）；各家驱动扣掉自己的前缀后传进来。 */
export const DEFAULT_MAX_NAME_LENGTH = 64
/** 截断时加在尾巴上的短哈希的位数。 */
const HASH_LENGTH = 8
const SAFE = /^[A-Za-z0-9-]$/
const ESCAPE = /_x([0-9a-f]{2})/g
const LOOKS_ESCAPED = /^x[0-9a-f]{2}/

/** @param {number} byte */
const hex = (byte) => '_x' + byte.toString(16).padStart(2, '0')

/**
 * 转义（不截断）：[A-Za-z0-9-] 原样；_ 原样，除非它后面紧跟 xHH（那样它自己转义成 _x5f）；别的字符按 UTF-8 字节写成 _xHH。
 * @param {string} name
 */
export function escapeName(name) {
  let out = ''
  for (let i = 0; i < name.length;) {
    const point = /** @type {number} */ (name.codePointAt(i))
    const char = String.fromCodePoint(point)
    i += char.length
    if (SAFE.test(char)) out += char
    else if (char === '_') out += LOOKS_ESCAPED.test(name.slice(i)) ? hex(0x5f) : '_'
    else for (const byte of Buffer.from(char, 'utf8')) out += hex(byte)
  }
  return out
}

/**
 * escapeName 的逆：把 _xHH 解回字节。解出的字节不是合法 UTF-8 时回 null（那不是 escapeName 写出来的）。
 * @param {string} escaped
 * @returns {string | null}
 */
export function decodeToolName(escaped) {
  /** @type {number[]} */
  const bytes = []
  let last = 0
  for (const match of escaped.matchAll(ESCAPE)) {
    for (const byte of Buffer.from(escaped.slice(last, match.index), 'utf8')) bytes.push(byte)
    bytes.push(Number.parseInt(match[1], 16))
    last = match.index + match[0].length
  }
  for (const byte of Buffer.from(escaped.slice(last), 'utf8')) bytes.push(byte)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes))
  } catch {
    return null
  }
}

/**
 * 一个 DSH 工具名 → 原生工具名：转义；超过上限就截断并加 _ 与短哈希。
 * @param {string} name
 * @param {{ maxLength?: number }} [options]
 */
export function nativeToolName(name, options = {}) {
  const max = options.maxLength ?? DEFAULT_MAX_NAME_LENGTH
  if (!Number.isInteger(max) || max <= HASH_LENGTH + 1) throw new RangeError('工具名上限太小：' + String(max))
  if (typeof name !== 'string' || name === '') throw new BridgeError('工具名是空的', DSH_CODES.UNSUPPORTED_OPTION)
  const escaped = escapeName(name)
  if (escaped.length <= max) return escaped
  const hash = createHash('sha256').update(name, 'utf8').digest('hex').slice(0, HASH_LENGTH)
  return escaped.slice(0, max - HASH_LENGTH - 1) + '_' + hash
}

/**
 * 这一次请求的工具表：DSH 名 ↔ 原生名，两个方向都可查。同名重复出现只算一个；两个不同的 DSH 名规整成同一个原生名就以
 * UNSUPPORTED_OPTION 拒绝（不悄悄改名）。
 * @param {Iterable<string>} names DSH 的工具名
 * @param {{ maxLength?: number }} [options]
 * @returns {{ toNative: (name: string) => string, toDsh: (nativeName: string) => string | undefined, entries: Array<[string, string]> }}
 */
export function toolNameTable(names, options = {}) {
  /** @type {Map<string, string>} */
  const forward = new Map()
  /** @type {Map<string, string>} */
  const backward = new Map()
  for (const name of names) {
    if (forward.has(name)) continue
    const native = nativeToolName(name, options)
    const other = backward.get(native)
    if (other !== undefined) {
      throw new BridgeError('工具名撞了：「' + other + '」与「' + name + '」规整后都是「' + native + '」，这条路由不能同时用这两个工具', DSH_CODES.UNSUPPORTED_OPTION)
    }
    forward.set(name, native)
    backward.set(native, name)
  }
  return {
    toNative: (name) => {
      const native = forward.get(name)
      if (native === undefined) throw new BridgeError('工具「' + name + '」不在这次请求的工具表里', DSH_CODES.UNSUPPORTED_OPTION)
      return native
    },
    toDsh: (nativeName) => backward.get(nativeName),
    entries: [...forward.entries()],
  }
}

/**
 * 一个外家的调用 id → 原生能收的 id。已经只含 [A-Za-z0-9_-] 的原样不动（Claude 自己发的 id 就是这样）；别的照工具名转义、前面加 x_。不截断。
 * @param {string} id
 */
export function nativeCallId(id) {
  if (typeof id !== 'string' || id === '') throw new BridgeError('工具调用缺少 id', DSH_CODES.UNSUPPORTED_CONTENT)
  if (/^[A-Za-z0-9_-]+$/.test(id)) return id
  return 'x_' + escapeName(id)
}

/**
 * 一份种子里的全部调用 id → 原生 id。两个不同的 id 规整成同一个（例如一个原样合规的 id 正好等于另一个转义后的样子）就以
 * UNSUPPORTED_CONTENT 拒绝：配错结果比拒绝更糟。
 * @param {Iterable<string>} ids
 * @returns {(id: string) => string}
 */
export function callIdTable(ids) {
  /** @type {Map<string, string>} */
  const forward = new Map()
  /** @type {Map<string, string>} */
  const backward = new Map()
  for (const id of ids) {
    if (forward.has(id)) continue
    const native = nativeCallId(id)
    const other = backward.get(native)
    if (other !== undefined) throw new BridgeError('工具调用 id 撞了：「' + other + '」与「' + id + '」规整后都是「' + native + '」', DSH_CODES.UNSUPPORTED_CONTENT)
    forward.set(id, native)
    backward.set(native, id)
  }
  return (id) => forward.get(id) ?? nativeCallId(id)
}
