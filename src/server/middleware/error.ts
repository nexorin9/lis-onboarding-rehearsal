/**
 * 错误中间件与统一响应。
 *
 * 设计取向：
 * 1. 路由内"业务已正常完成，但需要回一个软失败标记"的情况使用 `ModelDegradedError`；
 *    中间件识别后返回 200 + { status: 'degraded' } 而不是 5xx，避免被监控误判为事故。
 * 2. 4xx 用"业务异常"语义：ILLegalTransition (409)、UNSUPPORTED_FORMAT (415)、
 *    PCAP_PARSE_ERROR (400)、NOT_FOUND (404)；不混入 5xx。
 * 3. 4 字段响应：{ code, message, deviceId, retryable } — 客户端不必解析 message。
 */

import type { Request, Response, NextFunction } from 'express'
import { IllegalTransitionError } from '../../workflow/types.js'
import { PcapParseError, UnsupportedFormatError } from '../../pcap/parser.js'

export interface ApiErrorBody {
  code: string
  message: string
  deviceId: string | null
  retryable: boolean
}

/**
 * 模型不可达 / 退化异常。
 * 业务层（如 spec-delta 步的 diff 提取）已用确定性方案降级完成，但需要把
 * "用了哪个降级路径"如实告诉前端；中间件识别本异常后会返回 200 +
 * { status: 'degraded', code, message, deviceId, degradedReason }，调用方看到
 * `status === 'degraded'` 即知道结果不来自模型。
 */
export class ModelDegradedError extends Error {
  readonly code: 'MODEL_DEGRADED'
  readonly deviceId: string | null
  readonly degradedReason: string
  constructor(message: string, opts: { deviceId?: string | null; reason?: string } = {}) {
    super(message)
    this.name = 'ModelDegradedError'
    this.code = 'MODEL_DEGRADED'
    this.deviceId = opts.deviceId ?? null
    this.degradedReason = opts.reason ?? 'model_unavailable'
  }
}

export function notImplemented(req: Request, res: Response): void {
  const body: ApiErrorBody = {
    code: 'NOT_IMPLEMENTED',
    message: `${req.method} ${req.originalUrl} 尚未实现（将由后续 task 落实）`,
    deviceId: null,
    retryable: false
  }
  res.status(501).json(body)
}

export function errorMiddleware(
  err: unknown,
  _req: Request,
  res: Response,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _next: NextFunction
): void {
  // 1) 模型退化软失败 → 200 + status: 'degraded'
  if (err instanceof ModelDegradedError) {
    res.status(200).json({
      status: 'degraded',
      code: err.code,
      message: err.message,
      deviceId: err.deviceId,
      degradedReason: err.degradedReason,
      retryable: false
    })
    return
  }

  // 2) 工作流非法转移 → 409
  if (err instanceof IllegalTransitionError) {
    res.status(409).json({
      code: 'ILLEGAL_TRANSITION',
      message: err.message,
      deviceId: null,
      fromStepId: err.fromStepId,
      toStepId: err.toStepId,
      retryable: false
    })
    return
  }

  // 3) pcap 格式不支持（pcapng 等）→ 415
  if (err instanceof UnsupportedFormatError) {
    res.status(415).json({
      code: 'UNSUPPORTED_FORMAT',
      message: err.message,
      deviceId: null,
      reason: err.reason,
      retryable: false
    })
    return
  }

  // 4) pcap 截断 / 解析失败 → 400
  if (err instanceof PcapParseError) {
    res.status(400).json({
      code: 'PCAP_PARSE_ERROR',
      message: err.message,
      deviceId: null,
      reason: err.reason,
      retryable: false
    })
    return
  }

  // 5) 既有 fallback：按 code 字段识别 NOT_FOUND 系
  const e = err as {
    code?: string
    message?: string
    deviceId?: string
    retryable?: boolean
  }
  const status =
    typeof e?.code === 'string' && /not.found/i.test(e.code) ? 404 : 500
  const body: ApiErrorBody = {
    code: e?.code ?? 'INTERNAL_ERROR',
    message: e?.message ?? 'unexpected error',
    deviceId: e?.deviceId ?? null,
    retryable: e?.retryable ?? false
  }
  res.status(status).json(body)
}
