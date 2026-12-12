/**
 * Step 5「试运行」onEnter 命令 — Task 31
 *
 * 进入试运行步时：
 *  1) 校验 ctx.env.LIS_SIMULATOR_ENABLED === 'true'；否则返回
 *     status='degraded' + reason，告知信息科需要在环境配置里显式打开
 *     试运行通道（避免无意中打生产 LIS）。
 *  2) 通过扩展工厂 load('simulator', null, { env, deviceId }) 拿到一个真
 *     Simulator 实例（来自 src/mllp/simulator.ts），setSimulator(deviceId, sim)
 *     注册到模块级单例；同一 deviceId 重复进入会替换并自动 stop 旧的。
 *  3) startSimulator(deviceId) 启 MLLP 长连接，Simulator 内部开始 1Hz
 *     OML^O39 测试帧循环，ACK/NAK/timeout 都会通过 MLLP_FRAME 事件广播
 *     到工作流 PubSub。
 *  4) ctx.pubsub.on('MLLP_FRAME', ...) 订阅器过滤 direction='RECV' 且
 *     ack ∈ {'AE','AR'} 的帧，调 ModelGateway.chat(nakFollowup) 生成
 *     「追问厂商顺序」草稿；解析成功后 pubsub.emit('NAK_FOLLOWUP_READY',
 *     { deviceId, controlId, steps, uncertainty, error, at })。
 *     订阅 handler 内部错误用 console.warn 兜底，绝不抛出阻断
 *     Simulator 主循环。
 *  5) 返回 ModelResponse-shape：status='ok'/'degraded'，parsed 含
 *     simulatorStatus（SimulatorStatusView 摘要），让
 *     WorkflowStepsService.invokeOnEnterCommand 的契约校验通过。
 *
 * 设计取舍：
 *  - 订阅器不退出：MLLP 长连接随 Simulator 生命周期，订阅器随同
 *    trialRun 命令共始终。试运行步一般只被 advance() 调用一次，
 *    故订阅器未显式提供 unsubscribe（与 runCaptureScript / runStudyReply
 *    的"一次性事件"风格不同）。
 *  - 一次 NAK 只触发一次 LLM 调用：用 messageId 当 dedup key，避免
 *    同帧被 ack 计数/状态变更来回触发的多份草稿。
 *  - 模型不可达不阻断试运行：NAK followup 走 degraded fallback，订阅器
 *    仍继续监听，UI 可手工追问，不影响 ACK/NAK 实时计数。
 *  - 不调 ctx.simulator（OnEnterContext 没有该字段）：直接走模块级门面
 *    startSimulator / setSimulator，调用方在使用前需确保 setSimulator
 *    已注册（由本命令内部按需 register）。
 */

import { load } from '../../extensions/registry.js'
import { buildPromptBundle } from '../../gateway/prompts.js'
import type { ModelResponse } from '../../gateway/types.js'
import {
  getSimulator,
  setSimulator,
  startSimulator,
  statusSimulator,
  type MllpFrameEvent,
  type Simulator,
  type SimulatorStatusView
} from '../../mllp/simulator.js'
import type { OnEnterContext } from './studyReply.js'

/** LIS 模拟器开关：与 src/extensions/simulator/default/index.ts 的 EnvVars 对齐。 */
export type TrialRunEnv = {
  LIS_SIMULATOR_ENABLED?: boolean | string
  [k: string]: unknown
}

export interface TrialRunConfig {
  /** 工作流环境变量（必须含 LIS_SIMULATOR_ENABLED 等） */
  env: TrialRunEnv
}

export interface TrialRunResult {
  deviceId: string
  simulatorStatus: SimulatorStatusView
  subscribedNakFrames: number
  at: number
}

export interface NakFollowupStep {
  order: number
  ask: string
  rationale: string
}

export interface NakFollowupParsed {
  steps: NakFollowupStep[]
  uncertainty?: { uncertainty: boolean; reason: string }
}

/**
 * NAK 帧判定：方向为 RECV 且 ack 是 AE（应用错误）或 AR（应用拒绝）。
 * 其它方向/ACK 形态不进 LLM 追问。
 */
function isNakFrame(evt: MllpFrameEvent): boolean {
  if (evt.direction !== 'RECV') return false
  if (evt.ack === 'AE' || evt.ack === 'AR') return true
  // 部分 MLLP 实现 MSA-1 用 MSA.1_AcknowledgementCode 字段；
  // 兜底：error 文本以 "AR:" 或 "AE:" 开头。
  if (typeof evt.text === 'string' && /^\s*(MSA\|[^|]*\|(AE|AR)\b)/i.test(evt.text)) {
    return true
  }
  return false
}

function readSimulatorEnabled(env: TrialRunEnv): boolean {
  const v = env.LIS_SIMULATOR_ENABLED
  if (v === true) return true
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true
  }
  return false
}

/**
 * 试运行步 onEnter 命令：
 *   - 校验 env.LIS_SIMULATOR_ENABLED；
 *   - 注册/启动 Simulator；
 *   - 订阅 MLLP_FRAME，NAK 帧到来 → gateway.chat(nakFollowup) → 广播
 *     NAK_FOLLOWUP_READY；
 *   - 返回 status='ok' 的 ModelResponse-shape。
 */
export async function runTrialRun(
  deviceId: string,
  ctx: OnEnterContext & { config: TrialRunConfig }
): Promise<ModelResponse> {
  const startedAt = Date.now()

  // 1) 校验环境开关
  if (!readSimulatorEnabled(ctx.config.env)) {
    return degraded(
      `试运行通道未开启：LIS_SIMULATOR_ENABLED 须为 true / 1 / yes / on（当前=${String(
        ctx.config.env.LIS_SIMULATOR_ENABLED
      )}）。请在 .env 或部署环境里显式启用，避免无意中打生产 LIS`,
      'simulator-disabled',
      startedAt
    )
  }

  // 2) 取/构造 Simulator 实例并注册到模块级单例
  let sim: Simulator
  try {
    const existing = getSimulator(deviceId)
    if (existing) {
      sim = existing
    } else {
      const ext = load('simulator', null, { env: ctx.config.env, deviceId })
      // 扩展 registry 已保证返回 Simulator 实例（不是工厂）。
      sim = ext as Simulator
      setSimulator(deviceId, sim)
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return degraded(
      `simulator 扩展未注册或加载失败：${reason}`,
      'simulator-extension-missing',
      startedAt
    )
  }

  // 3) 启 MLLP 长连接
  let view: SimulatorStatusView
  try {
    view = startSimulator(deviceId)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return degraded(`Simulator 启动失败：${reason}`, 'simulator-start-failed', startedAt)
  }

  // 4) 订阅 MLLP_FRAME：NAK 帧触发 LLM「追问厂商顺序」草稿
  const seenMessageIds = new Set<string>()
  const bundle = buildPromptBundle('nakFollowup')

  const unsubscribe = ctx.pubsub.on('MLLP_FRAME', (payload) => {
    const evt = payload as MllpFrameEvent
    if (evt.deviceId !== deviceId) return
    if (!isNakFrame(evt)) return

    const controlId = evt.messageId ?? `nak-${evt.ts}`
    if (seenMessageIds.has(controlId)) return
    seenMessageIds.add(controlId)

    void handleNakFrame(evt, controlId).catch((e) => {
      // eslint-disable-next-line no-console
      console.warn(`[trialRun] NAK handler failed for ${controlId}:`, e)
    })
  })

  // 5) 异步触发 NAK 草稿（不 await：让 onEnter 立即返回，订阅器在后台跑）
  async function handleNakFrame(evt: MllpFrameEvent, controlId: string): Promise<void> {
    const userPayload = {
      deviceId,
      controlId,
      ackType: evt.ack ?? null,
      errorText: evt.error ?? extractMsaText(evt.text) ?? '',
      ts: evt.ts
    }
    let response: ModelResponse
    try {
      response = await ctx.gateway.chat({
        deviceId,
        stepId: 'trial-run',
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
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      response = degraded(reason, 'gateway-throw', evt.ts)
    }

    const parsed = (response.parsed ?? {}) as Partial<NakFollowupParsed>
    const steps = Array.isArray(parsed.steps)
      ? parsed.steps.filter(
          (s): s is NakFollowupStep =>
            !!s &&
            typeof s === 'object' &&
            typeof s.order === 'number' &&
            typeof s.ask === 'string' &&
            typeof s.rationale === 'string'
        )
      : []
    const uncertainty = parsed.uncertainty ?? undefined

    try {
      ctx.pubsub.emit('NAK_FOLLOWUP_READY', {
        deviceId,
        controlId,
        ackType: evt.ack ?? null,
        steps,
        uncertainty,
        modelStatus: response.status,
        error: response.error ?? null,
        at: Date.now()
      })
    } catch (ePub) {
      // eslint-disable-next-line no-console
      console.warn('[trialRun] pubsub emit NAK_FOLLOWUP_READY failed:', ePub)
    }
  }

  // 订阅器生命周期提示（用于将来 step onExit 清理时定位）
  // 当前 WorkflowStepsService 的 onExit 钩子尚未统一调用点；订阅器随进程
  // 退出自然回收。如需显式退订，可通过同 pubsub 的 clear() 兜底。
  void unsubscribe

  // 6) 包装为 ModelResponse-shape
  const parsed: TrialRunResult = {
    deviceId,
    simulatorStatus: view,
    subscribedNakFrames: 0,
    at: startedAt
  }
  return {
    content: JSON.stringify(parsed),
    status: 'ok',
    latencyMs: 0,
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    parsed,
    error: null,
    traceId: `trial-run-${startedAt}`,
    systemHash: 'trial-run',
    report: null
  }
}

/** 从 MSA 段里抠第一行作为 NAK 描述（与 parser 无关，纯字符串处理）。 */
function extractMsaText(raw: string | undefined): string | null {
  if (!raw) return null
  const firstLine = raw.split(/\r?\n/).find((l) => l.startsWith('MSA|'))
  return firstLine ? firstLine.slice(0, 240) : null
}

function degraded(
  reason: string,
  fallback: string,
  startedAt: number
): ModelResponse {
  void fallback // 保留以备日志/埋点；DegReport schema 当前不承载 fallback 文本
  return {
    content: '',
    status: 'degraded',
    latencyMs: 0,
    usage: { promptTokens: null, completionTokens: null },
    parsed: null,
    error: reason,
    traceId: `trial-run-degraded-${startedAt}`,
    systemHash: 'trial-run-degraded',
    report: {
      kind: 'unknown',
      httpStatus: null,
      message: reason,
      systemHashShort: 'trial-run',
      at: startedAt
    }
  }
}
