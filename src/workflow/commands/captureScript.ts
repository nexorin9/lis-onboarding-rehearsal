/**
 * Step 3「抓包」onEnter 命令 — Task 29
 *
 * 进入抓包步时：
 *  1) 加载 pcap 扩展（pcap.default.getCaptureScript），按 OS 返回 tcpdump/tshark
 *     命令字符串，**不**在进程内执行命令 —— 信息科在仪器所在网段的笔记本上
 *     拷贝命令执行、抓到 MLLP 帧后用 POST /api/upload/pcap 上传。
 *  2) 广播 SCRIPT_READY 事件，客户端据此渲染抓包命令拷贝区 + 上传按钮。
 *  3) 上传完成后 PcapViewer 拿到的 obxFields 由 /api/upload/pcap 路由在
 *     UPLOAD_DONE 事件里一并推送。
 *  4) 返回 ModelResponse-shape（status='ok'，script/os）— 保持与 runStudyReply
 *     的契约一致，WorkflowStepsService.invokeOnEnterCommand 的 status 检查
 *     仍可工作。
 *
 * 设计取舍：
 *  - 选 runCaptureScript 路径而不是把命令拼到客户端常量里：未来切到不同 LIS
 *    厂商（不同端口、不同抓包工具）时，扩展点就在 server 端，客户端不必改。
 *  - 不在 onEnter 阶段调网关：本步是「机械准备」，无 LLM 价值。
 *  - pcap 扩展未注册（典型：测试）时返回 status='degraded' + report，
 *    WorkflowStepsService 把它映射成 ModelDegradedError，状态保留在 fromStep。
 */

import { load } from '../../extensions/registry.js'
import type { ModelResponse } from '../../gateway/types.js'
import type { OnEnterContext } from './studyReply.js'

export type CaptureOs = 'linux' | 'darwin' | 'win32'

/** 当前进程的 OS 标记（映射到扩展识别的 3 种之一；非 win32 全部归为 linux）。 */
export function detectOs(): CaptureOs {
  const p = process.platform
  if (p === 'win32') return 'win32'
  if (p === 'darwin') return 'darwin'
  return 'linux'
}

export interface CaptureScriptResult {
  /** 抓包命令字符串（tcpdump / tshark）。 */
  script: string
  /** 命令所运行的 OS（扩展识别形态）。 */
  os: CaptureOs
  /** 仪器 ID。 */
  deviceId: string
  /** pcap 扩展 id（默认 'default-pcap'）。 */
  extensionId: string
  /** 事件发送时间（毫秒 epoch）。 */
  at: number
}

/**
 * 抓包步 onEnter 命令：
 *   - 取当前进程 OS；
 *   - 加载 pcap 扩展，调 getCaptureScript(deviceId, os) 拿到命令；
 *   - 广播 SCRIPT_READY（含 script/os/extensionId），客户端渲染命令拷贝区；
 *   - 返回 status='ok' 包装为 ModelResponse-shape，让状态机顺利推进。
 */
export async function runCaptureScript(
  deviceId: string,
  ctx: OnEnterContext
): Promise<ModelResponse> {
  const startedAt = Date.now()
  const os = detectOs()
  let script: string
  let extensionId: string
  try {
    // pcap 扩展未注册时，load 抛错；这里把它降级为 status='degraded'。
    const ext = load('pcap', null, { deviceId }) as {
      id: string
      getCaptureScript: (id: string, os: CaptureOs) => string
    }
    extensionId = ext.id
    script = ext.getCaptureScript(deviceId, os)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    // eslint-disable-next-line no-console
    console.warn(`[captureScript] pcap 扩展不可用: ${reason}`)
    const report = {
      kind: 'degraded' as const,
      reason: `pcap 扩展未注册或不可用: ${reason}`,
      attempts: 1,
      lastHttpStatus: 0,
      fallback: 'no-script',
      at: startedAt
    }
    return {
      content: '',
      status: 'degraded',
      latencyMs: 0,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      parsed: null,
      error: reason,
      traceId: `capture-degraded-${startedAt}`,
      systemHash: 'capture-degraded',
      report
    }
  }

  // 广播 SCRIPT_READY（不阻断 transition；pubsub emit 不抛错）。
  try {
    ctx.pubsub.emit('SCRIPT_READY', {
      deviceId,
      script,
      os,
      extensionId,
      at: startedAt
    } satisfies CaptureScriptResult)
  } catch (ePub) {
    // eslint-disable-next-line no-console
    console.warn('[captureScript] pubsub emit SCRIPT_READY failed:', ePub)
  }

  // 包装为 ModelResponse-shape 供 invokeOnEnterCommand 检查。
  const parsed = { script, os, extensionId, at: startedAt }
  return {
    content: JSON.stringify(parsed),
    status: 'ok',
    latencyMs: 0,
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    parsed,
    error: null,
    traceId: `capture-${startedAt}`,
    systemHash: 'capture-script',
    report: null
  }
}
