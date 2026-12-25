// core/errors：对外的失败码表。服务方法只抛 ServiceError；HTTP 层用 httpStatusFor 映射状态码。
//
// 约定：业务失败一律带 code，不靠 message 文本判断；不认识的异常在最外层收敛成 INTERNAL。

export const ERROR_CODES = Object.freeze({
  BAD_REQUEST: 'BAD_REQUEST',
  UNKNOWN_PROVIDER: 'UNKNOWN_PROVIDER',
  UNKNOWN_ACCOUNT: 'UNKNOWN_ACCOUNT',
  AMBIGUOUS_ACCOUNT: 'AMBIGUOUS_ACCOUNT',
  UNKNOWN_MODEL: 'UNKNOWN_MODEL',
  NOT_FOUND: 'NOT_FOUND',
  ACTION_UNSUPPORTED: 'ACTION_UNSUPPORTED',
  // 刷新额度：没拿到实时读数必须明确失败，不能把旧值包装成成功。
  QUOTA_REFRESH_BUSY: 'QUOTA_REFRESH_BUSY',
  QUOTA_RATE_LIMITED: 'QUOTA_RATE_LIMITED',
  QUOTA_AUTH_REQUIRED: 'QUOTA_AUTH_REQUIRED',
  QUOTA_UPSTREAM_UNREACHABLE: 'QUOTA_UPSTREAM_UNREACHABLE',
  QUOTA_UPSTREAM_ERROR: 'QUOTA_UPSTREAM_ERROR',
  QUOTA_UNAVAILABLE: 'QUOTA_UNAVAILABLE',
  QUOTA_REFRESH_FAILED: 'QUOTA_REFRESH_FAILED',
  // 选号
  POOL_EXHAUSTED: 'POOL_EXHAUSTED',
  MODEL_NO_ALLOWED_ACCOUNT: 'MODEL_NO_ALLOWED_ACCOUNT',
  // 其它
  CONFIG_INVALID: 'CONFIG_INVALID',
  STATE_CORRUPT: 'STATE_CORRUPT',
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
  INTERNAL: 'INTERNAL',
  // 接缝的按会话选项（types/seam.d.ts）
  UNKNOWN_OPTION: 'UNKNOWN_OPTION',
  ABORTED: 'ABORTED',
})

const HTTP_STATUS = Object.freeze({
  BAD_REQUEST: 400,
  UNKNOWN_PROVIDER: 404,
  UNKNOWN_ACCOUNT: 404,
  UNKNOWN_MODEL: 404,
  NOT_FOUND: 404,
  AMBIGUOUS_ACCOUNT: 409,
  ACTION_UNSUPPORTED: 400,
  QUOTA_REFRESH_BUSY: 409,
  QUOTA_RATE_LIMITED: 429,
  QUOTA_AUTH_REQUIRED: 401,
  QUOTA_UPSTREAM_UNREACHABLE: 502,
  QUOTA_UPSTREAM_ERROR: 502,
  QUOTA_UNAVAILABLE: 400,
  QUOTA_REFRESH_FAILED: 502,
  POOL_EXHAUSTED: 503,
  MODEL_NO_ALLOWED_ACCOUNT: 409,
  CONFIG_INVALID: 500,
  STATE_CORRUPT: 500,
  NOT_IMPLEMENTED: 501,
  UNKNOWN_OPTION: 400,
  ABORTED: 400,
  INTERNAL: 500,
})

export class ServiceError extends Error {
  /**
   * @param {string} code ERROR_CODES 之一
   * @param {string} message 给人看的说明
   * @param {Record<string, unknown>} [details] 结构化附加信息（会进响应体，不能放密钥）
   */
  constructor(code, message, details) {
    super(message)
    this.name = 'ServiceError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

/** @param {unknown} error */
export function isServiceError(error) {
  return error instanceof ServiceError || (error !== null && typeof error === 'object' && /** @type {any} */ (error).name === 'ServiceError')
}

/** @param {string} code */
export function httpStatusFor(code) {
  return HTTP_STATUS[code] ?? 500
}

/**
 * 把任意异常收敛成响应体。未知异常不外泄堆栈，只给 INTERNAL。
 * @param {unknown} error
 * @returns {{ status: number, body: { ok: false, error: { code: string, message: string, details?: unknown } } }}
 */
export function toErrorResponse(error) {
  if (isServiceError(error)) {
    const e = /** @type {ServiceError} */ (error)
    return {
      status: httpStatusFor(e.code),
      body: { ok: false, error: { code: e.code, message: e.message, ...(e.details === undefined ? {} : { details: e.details }) } },
    }
  }
  return { status: 500, body: { ok: false, error: { code: ERROR_CODES.INTERNAL, message: '内部错误' } } }
}
