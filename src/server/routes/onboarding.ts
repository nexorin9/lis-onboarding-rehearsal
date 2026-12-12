/**
 * /api/onboarding 路由 — Task 25 落实 Step 1「建档登记」写入路径。
 *
 * 端点：
 *   POST /api/onboarding/register
 *     body: { deviceId, vendor, targetLis, contact?, actor? }
 *     行为：调 WorkflowStepsService.registerDevice()，落库 onboarding 行 +
 *           初始 enter 快照（事务）；返回 { ok, device, state }；失败 4xx。
 *           同时 pubsub.emit(DEVICE_REGISTERED) → WS 推给所有 client，
 *           DeviceList 实时刷新。
 *   GET  /api/onboarding/list
 *     行为：返回所有已登记仪器列表（用于 DeviceList 初始化）。
 *
 * 字段约束（与 spec.md §3.1 对齐）：
 *   - deviceId: 1-32 字符（去尾随空白），不允许空
 *   - vendor:   非空字符串
 *   - targetLis: 非空字符串
 *   - contact:  可选；空串视为未填
 *   - actor:    可选；操作者标识，写进快照 metadata
 *
 * 失败语义：4xx 输入错误 → 客户端显示 toast.error；5xx 内部错误 → 同样 toast
 *   并保留 retryable 字段；非法 deviceId 长度 → 400 BAD_REQUEST。
 */

import { Router, type Request, type Response } from 'express'

import { getWorkflowService, getPubsub } from '../workflow-singleton.js'
import { readConfig } from '../config.js'
import { OnboardingRepo } from '../../store/onboarding.js'
import { getStore } from '../../store/db.js'
import { WORKFLOW_EVENTS } from '../../workflow/types.js'
import type { OnboardingRow } from '../../store/onboarding.js'

export const onboardingRouter: Router = Router()

const DEVICE_ID_MIN = 1
const DEVICE_ID_MAX = 32

function jsonError(
  res: Response,
  status: number,
  code: string,
  message: string,
  deviceId: string | null
): void {
  res.status(status).json({
    code,
    message,
    deviceId,
    retryable: status >= 500
  })
}

function toDeviceMeta(row: OnboardingRow): {
  deviceId: string
  vendor: string
  targetLis: string
  contact: string | null
  activeStepId: string
  createdAt: number
  updatedAt: number
} {
  return {
    deviceId: row.deviceId,
    vendor: row.vendor,
    targetLis: row.targetLis,
    contact: row.contact,
    activeStepId: row.activeStepId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

onboardingRouter.post('/register', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as {
    deviceId?: unknown
    vendor?: unknown
    targetLis?: unknown
    contact?: unknown
    actor?: unknown
  }
  const deviceIdRaw = typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
  const vendorRaw = typeof body.vendor === 'string' ? body.vendor.trim() : ''
  const targetLisRaw = typeof body.targetLis === 'string' ? body.targetLis.trim() : ''
  const contactRaw =
    typeof body.contact === 'string' && body.contact.trim().length > 0
      ? body.contact.trim()
      : null
  const actorRaw =
    typeof body.actor === 'string' && body.actor.trim().length > 0 ? body.actor.trim() : null

  // 字段校验：必填
  const missing: string[] = []
  if (!deviceIdRaw) missing.push('deviceId')
  if (!vendorRaw) missing.push('vendor')
  if (!targetLisRaw) missing.push('targetLis')
  if (missing.length > 0) {
    jsonError(
      res,
      400,
      'BAD_REQUEST',
      `必填字段缺失: ${missing.join(', ')}`,
      deviceIdRaw || null
    )
    return
  }
  if (
    deviceIdRaw.length < DEVICE_ID_MIN ||
    deviceIdRaw.length > DEVICE_ID_MAX
  ) {
    jsonError(
      res,
      400,
      'BAD_REQUEST',
      `deviceId 长度必须 ${DEVICE_ID_MIN}-${DEVICE_ID_MAX} 字符（当前 ${deviceIdRaw.length}）`,
      deviceIdRaw
    )
    return
  }

  try {
    const cfg = readConfig()
    const svc = getWorkflowService(cfg.stepsConfigPath)
    // vendor + targetLis 必填满足 → service 内部会落库 onboarding 行
    const state = await svc.registerDevice(deviceIdRaw, {
      vendor: vendorRaw,
      targetLis: targetLisRaw,
      contact: contactRaw,
      ...(actorRaw ? { actor: actorRaw } : {})
    })
    // 重新读落库后的 row（service 内部用 upsert 写库；最新 updated_at 在 repo 内）
    const repo = new OnboardingRepo(getStore())
    const row = repo.getOnboarding(deviceIdRaw)
    const device = row ? toDeviceMeta(row) : null
    // 广播：DeviceList 据此实时刷新
    getPubsub().emit(WORKFLOW_EVENTS.DEVICE_REGISTERED, {
      deviceId: deviceIdRaw,
      vendor: vendorRaw,
      targetLis: targetLisRaw,
      contact: contactRaw,
      activeStepId: state.activeStepId,
      at: Date.now()
    })
    res.status(200).json({
      ok: true,
      deviceId: deviceIdRaw,
      device,
      state
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    jsonError(res, 500, 'INTERNAL_ERROR', message, deviceIdRaw)
  }
})

onboardingRouter.get('/list', (_req: Request, res: Response) => {
  try {
    const repo = new OnboardingRepo(getStore())
    const rows = repo.listActiveDevices()
    res.status(200).json({
      ok: true,
      devices: rows.map(toDeviceMeta)
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    jsonError(res, 500, 'INTERNAL_ERROR', message, null)
  }
})
