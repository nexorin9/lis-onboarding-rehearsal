/**
 * Step 2「应答学习」onEnter 命令。
 *
 * 工作流：
 *   1. 从 vendor_replies 拉最近 10 条历史应答原文；
 *   2. 把它们序列化进 messages 上下文（user role 文本块），附一条 system
 *      提示（来自 buildPromptBundle('studyReply').system）和 responseSchema
 *      约束；
 *   3. 调 ModelGateway.chat()；返回 ModelResponse（含 status: 'ok'|'degraded'）；
 *   4. 把结果通过 ctx.pubsub.emit('STEP_TOOLBAR_CHANGED', …) 推回客户端，
 *      客户端 StudyReplyPanel 据此渲染「问模型」结果区。
 *
 * 关键不变量：
 *   1. 调 gateway.chat()，**不**直连厂商 SDK；ModelGateway 是单一抽象。
 *   2. ctx.store 仅暴露 VendorRepliesRepo 视图，不让命令拿到整个 store
 *      以收紧能力面。
 *   3. 命令**不抛**到上层（错误用 ModelResponse.status='degraded' 表达），
 *      由 WorkflowStepsService 据此回 409 阻止推进。
 *   4. 历史应答按 at DESC 序列化、新→旧，便于 LLM 拿最近一笔为锚点。
 */

import type { Store } from '../../store/db.js'
import { VendorRepliesRepo } from '../../store/vendorReplies.js'
import type { PubSub } from '../pubsub.js'
import type { ModelResponse } from '../../gateway/types.js'
import type { AuditedModelGateway } from '../../gateway/audit.js'
import { buildPromptBundle } from '../../gateway/prompts.js'

export interface OnEnterContext {
  store: Store
  pubsub: PubSub
  gateway: AuditedModelGateway
}

export type OnEnterCommandFn = (
  deviceId: string,
  ctx: OnEnterContext
) => Promise<ModelResponse>

/** study-reply 一次性取历史应答的上限；与 spec 一致。 */
const HISTORY_LIMIT = 10

function formatHistory(
  rows: Array<{ stepId: string; replyText: string; at: number }>
): string {
  if (rows.length === 0) {
    return '（无历史应答可参考）'
  }
  return rows
    .map(
      (r, i) =>
        `[${i + 1}/${rows.length}] at=${new Date(r.at).toISOString()} step=${r.stepId}\n${r.replyText}`
    )
    .join('\n\n---\n\n')
}

/**
 * 执行 Step 2 onEnter：把历史应答 + 当前 step 元信息喂给 LLM，
 * 拿到结构化 summary（ackMsAvg / commonNakCodes / summary）。
 *
 * 注：本函数不写 vendor_replies（仅读取）。Step 2 的"已学习"按钮
 * 会另外调 POST /api/workflow/study-reply/confirm，把留痕写入。
 */
export async function runStudyReply(
  deviceId: string,
  ctx: OnEnterContext
): Promise<ModelResponse> {
  const { store, pubsub, gateway } = ctx
  const replies = new VendorRepliesRepo(store).listByDevice(deviceId, HISTORY_LIMIT)

  const bundle = buildPromptBundle('studyReply')
  const userPayload = {
    deviceId,
    historyCount: replies.length,
    history: formatHistory(replies)
  }

  const response = await gateway.chat({
    deviceId,
    stepId: 'study-reply',
    system: bundle.system,
    messages: [
      {
        role: 'user',
        content: JSON.stringify(userPayload, null, 2)
      }
    ],
    temperature: 0.2,
    maxTokens: 512,
    responseSchema: bundle.responseSchema
  })

  // 把模型状态广播回客户端（即使 degraded 也推，让 UI 可以降级展示）。
  pubsub.emit('STEP_TOOLBAR_CHANGED', {
    deviceId,
    stepId: 'study-reply',
    modelStatus: response.status,
    historyCount: replies.length,
    parsed: response.parsed ?? null,
    error: response.error ?? null,
    at: Date.now()
  })

  return response
}
