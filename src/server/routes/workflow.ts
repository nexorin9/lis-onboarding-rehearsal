/**
 * /api/workflow 路由：
 *   POST /api/workflow/advance                  { deviceId, targetStepId } → 推进
 *   POST /api/workflow/study-reply/run          { deviceId } → 触发 study-reply 命令
 *   POST /api/workflow/study-reply/confirm      { deviceId, replyText, summary? } → 落 vendor_reply + learned
 *   GET  /api/workflow/state/:deviceId                                → 当前状态
 *   GET  /api/workflow/steps                                         → 6 步声明
 *   POST /api/workflow/register                                      → 占位（Task 5 / 11）
 *   POST /api/workflow/diff-confirm                                  → 占位（Task 30）
 *
 * 状态机实例在 server/workflow-singleton.ts；route 不持有配置路径，启动时由
 * /api/workflow 第一个请求触发懒加载（更安全；也允许 server/index.ts 预热）。
 */

import { Router, type Request, type Response } from 'express'

import { getWorkflowService, getModelGateway } from '../workflow-singleton.js'
import { readConfig } from '../config.js'
import { VendorRepliesRepo } from '../../store/vendorReplies.js'
import { DiffConfirmationsRepo, type DiffSeverity } from '../../store/diffConfirmations.js'
import { getStore } from '../../store/db.js'
import { runStudyReply } from '../../workflow/commands/studyReply.js'
import { PubSub as PubSubClass } from '../../workflow/pubsub.js'
import {
  DeviceNotRegisteredError,
  DuplicateStepIdError,
  IllegalTransitionError,
  InvalidStepsConfigError,
  ModelDegradedError
} from '../../workflow/types.js'

export const workflowRouter: Router = Router()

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

function resolveService() {
  const cfg = readConfig()
  return { cfg, svc: getWorkflowService(cfg.stepsConfigPath) }
}

workflowRouter.post('/advance', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as {
    deviceId?: unknown
    targetStepId?: unknown
    vendor?: unknown
    targetLis?: unknown
    contact?: unknown
  }
  const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
  const targetStepId = typeof body.targetStepId === 'string' ? body.targetStepId.trim() : ''
  const vendor = typeof body.vendor === 'string' ? body.vendor.trim() : ''
  const targetLis = typeof body.targetLis === 'string' ? body.targetLis.trim() : ''
  const contact =
    typeof body.contact === 'string' && body.contact.length > 0 ? body.contact : null
  if (!deviceId || !targetStepId) {
    jsonError(res, 400, 'BAD_REQUEST', 'deviceId 与 targetStepId 必填且为非空字符串', null)
    return
  }
  try {
    const { svc } = resolveService()
    // 设备未注册时自动起一台（推进是入口前置动作）
    try {
      svc.getState(deviceId)
    } catch (err) {
      if (err instanceof DeviceNotRegisteredError) {
        // 透传 vendor/targetLis/contact：存在时落库 onboarding（满足 vendor_replies FK）；
        // 否则只走内存，调用方如需 FK 写入必须显式传 vendor+targetLis
        await svc.registerDevice(deviceId, {
          ...(vendor ? { vendor } : {}),
          ...(targetLis ? { targetLis } : {}),
          ...(contact ? { contact } : {})
        })
      } else {
        throw err
      }
    }
    const result = await svc.advance(deviceId, targetStepId)
    res.status(200).json({
      ok: true,
      deviceId,
      step: result.step,
      state: result.state
    })
  } catch (err) {
    if (err instanceof ModelDegradedError) {
      // 模型不可用 → 阻止推进；客户端据此回退 activeStepId 并提示人工接管。
      res.status(409).json({
        ok: false,
        code: 'MODEL_DEGRADED',
        modelStatus: 'degraded',
        message: err.message,
        deviceId: err.deviceId,
        stepId: err.stepId,
        report: err.report ?? null,
        retryable: true
      })
      return
    }
    if (err instanceof IllegalTransitionError) {
      jsonError(res, 409, 'ILLEGAL_TRANSITION', err.message, deviceId || null)
      return
    }
    if (err instanceof DeviceNotRegisteredError) {
      jsonError(res, 404, 'DEVICE_NOT_REGISTERED', err.message, deviceId || null)
      return
    }
    if (err instanceof DuplicateStepIdError) {
      jsonError(res, 500, 'DUPLICATE_STEP_ID', err.message, deviceId || null)
      return
    }
    if (err instanceof InvalidStepsConfigError) {
      jsonError(res, 500, 'INVALID_STEPS_CONFIG', err.message, deviceId || null)
      return
    }
    const message = err instanceof Error ? err.message : String(err)
    jsonError(res, 500, 'INTERNAL_ERROR', message, deviceId || null)
  }
})

/**
 * 主动触发 study-reply onEnter 命令（不依赖 state 推进）。
 * 由客户端 StudyReplyPanel「问模型」按钮触发；返回 ModelResponse 摘要。
 *
 * 行为：
 *  - 状态机不前进；仅复用 onEnter 命令路径把历史应答喂给 LLM。
 *  - 即便模型 degraded 也回 200 + { ok: true, status: 'degraded', report }，
 *    让 UI 降级展示（不同于 advance 路由的 409）。
 */
workflowRouter.post('/study-reply/run', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { deviceId?: unknown }
  const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
  if (!deviceId) {
    jsonError(res, 400, 'BAD_REQUEST', 'deviceId 必填', null)
    return
  }
  try {
    const cfg = readConfig()
    const svc = getWorkflowService(cfg.stepsConfigPath)
    // 触发前先确保 device 已注册（仅内存态也行；不强制写库）
    try {
      svc.getState(deviceId)
    } catch (err) {
      if (err instanceof DeviceNotRegisteredError) {
        await svc.registerDevice(deviceId)
      } else {
        throw err
      }
    }
    const gateway = getModelGateway()
    const pubsub = svc['_pubsub' as keyof typeof svc] as
      | ReturnType<typeof PubSubClass>
      | undefined
    const ctx = {
      store: getStore(),
      pubsub: pubsub ?? new PubSubClass(),
      gateway
    }
    const response = await runStudyReply(deviceId, ctx)
    res.status(200).json({
      ok: true,
      deviceId,
      stepId: 'study-reply',
      modelStatus: response.status,
      parsed: response.parsed ?? null,
      error: response.error ?? null,
      at: Date.now()
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    jsonError(res, 500, 'INTERNAL_ERROR', message, deviceId || null)
  }
})

/**
 * 把"已被人工核对的最新一条应答"留痕到 vendor_replies。
 * client 传 replyText（必填），可选 summary（写到 parsed 列供后续 spec-delta 喂入）。
 *
 * 返回 { ok, deviceId, replyId, count }，count 为落库后该 device 的累计应答条数。
 */
workflowRouter.post('/study-reply/confirm', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as {
    deviceId?: unknown
    replyText?: unknown
    summary?: unknown
  }
  const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
  const replyText =
    typeof body.replyText === 'string' && body.replyText.trim().length > 0
      ? body.replyText.trim()
      : ''
  const summary =
    typeof body.summary === 'string' && body.summary.trim().length > 0
      ? body.summary.trim()
      : null
  if (!deviceId) {
    jsonError(res, 400, 'BAD_REQUEST', 'deviceId 必填', null)
    return
  }
  if (!replyText) {
    jsonError(res, 400, 'BAD_REQUEST', 'replyText 必填', deviceId)
    return
  }
  try {
    const cfg = readConfig()
    const svc = getWorkflowService(cfg.stepsConfigPath)
    try {
      svc.getState(deviceId)
    } catch (err) {
      if (err instanceof DeviceNotRegisteredError) {
        jsonError(res, 404, 'DEVICE_NOT_REGISTERED', err.message, deviceId)
        return
      }
      throw err
    }
    const repo = new VendorRepliesRepo(getStore())
    const row = repo.appendReply({
      deviceId,
      stepId: 'study-reply',
      replyText: summary ? `${replyText}\n\n# summary\n${summary}` : replyText
    })
    const count = repo.countByDevice(deviceId)
    res.status(200).json({
      ok: true,
      deviceId,
      replyId: row.id,
      count,
      at: row.at
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    jsonError(res, 500, 'INTERNAL_ERROR', message, deviceId || null)
  }
})

workflowRouter.get('/state/:deviceId', (req: Request, res: Response) => {
  const deviceId = typeof req.params.deviceId === 'string' ? req.params.deviceId.trim() : ''
  if (!deviceId) {
    jsonError(res, 400, 'BAD_REQUEST', 'deviceId 必填', null)
    return
  }
  try {
    const { svc } = resolveService()
    try {
      const state = svc.getState(deviceId)
      res.status(200).json({ ok: true, state })
    } catch (err) {
      if (err instanceof DeviceNotRegisteredError) {
        jsonError(res, 404, 'DEVICE_NOT_REGISTERED', err.message, deviceId)
        return
      }
      throw err
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    jsonError(res, 500, 'INTERNAL_ERROR', message, deviceId || null)
  }
})

// 6 步声明 + 顺序（客户端初始化 / 调试用）
workflowRouter.get('/steps', (_req: Request, res: Response) => {
  try {
    const { svc } = resolveService()
    res.status(200).json({
      ok: true,
      steps: svc.listSteps(),
      orderedIds: svc.getOrderedIds()
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    jsonError(res, 500, 'INTERNAL_ERROR', message, null)
  }
})

workflowRouter.post('/register', (_req: Request, res: Response) => {
  res.status(501).json({
    code: 'NOT_IMPLEMENTED',
    message: 'POST /api/workflow/register 将在 Task 5 / 11 落实；当前仅占位',
    deviceId: null,
    retryable: false
  })
})

workflowRouter.post('/diff-confirm', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as {
    deviceId?: unknown
    stepId?: unknown
    fieldPath?: unknown
    confirmed?: unknown
    baseline?: unknown
    observed?: unknown
    severity?: unknown
    note?: unknown
    actor?: unknown
  }
  const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
  const stepId =
    typeof body.stepId === 'string' && body.stepId.trim().length > 0
      ? body.stepId.trim()
      : 'spec-delta'
  const fieldPath =
    typeof body.fieldPath === 'string' && body.fieldPath.trim().length > 0
      ? body.fieldPath.trim()
      : ''
  const confirmed = body.confirmed === true
  const baseline =
    typeof body.baseline === 'string' && body.baseline.length > 0
      ? body.baseline
      : null
  const observed =
    typeof body.observed === 'string' && body.observed.length > 0
      ? body.observed
      : null
  const severityRaw =
    typeof body.severity === 'string' && body.severity.length > 0 ? body.severity : null
  const severity: DiffSeverity | null =
    severityRaw === 'blocker' || severityRaw === 'warning' || severityRaw === 'info'
      ? severityRaw
      : null
  const note = typeof body.note === 'string' && body.note.length > 0 ? body.note : null
  const actor = typeof body.actor === 'string' && body.actor.length > 0 ? body.actor : null

  if (!deviceId) {
    jsonError(res, 400, 'BAD_REQUEST', 'deviceId 必填', null)
    return
  }
  if (!fieldPath) {
    jsonError(res, 400, 'BAD_REQUEST', 'fieldPath 必填', deviceId)
    return
  }
  try {
    const { svc } = resolveService()
    try {
      svc.getState(deviceId)
    } catch (err) {
      if (err instanceof DeviceNotRegisteredError) {
        jsonError(res, 404, 'DEVICE_NOT_REGISTERED', err.message, deviceId)
        return
      }
      throw err
    }
    const repo = new DiffConfirmationsRepo(getStore())
    const row = repo.upsert({
      deviceId,
      stepId,
      fieldPath,
      baseline,
      observed,
      severity,
      confirmed,
      note,
      actor,
      at: Date.now()
    })
    const count = repo.countByDevice(deviceId, stepId)
    res.status(200).json({
      ok: true,
      deviceId,
      stepId,
      confirmationId: row.id,
      fieldPath: row.fieldPath,
      confirmed: row.confirmed === 1,
      total: count.total,
      confirmedCount: count.confirmed,
      at: row.at
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    jsonError(res, 500, 'INTERNAL_ERROR', message, deviceId || null)
  }
})
