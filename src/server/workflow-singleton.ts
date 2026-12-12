/**
 * WorkflowStepsService 单例与启停。
 *
 * 启动时按 STEPS_CONFIG_PATH 读 6 步配置并构造服务；进程内共用一个实例。
 * 给 server/index.ts 启动时调一次，给 routes 注入用。
 */

import { WorkflowStepsService } from '../workflow/WorkflowStepsService.js'
import type { PubSub } from '../workflow/pubsub.js'
import { PubSub as PubSubClass } from '../workflow/pubsub.js'
import { loadStepsFromPath } from '../workflow/loadSteps.js'
import { OnboardingRepo } from '../store/onboarding.js'
import { getStore } from '../store/db.js'
import { readConfig } from './config.js'
import { createAuditedModelGateway } from '../gateway/audit.js'
import type { AuditedModelGateway } from '../gateway/audit.js'
import { runStudyReply } from '../workflow/commands/studyReply.js'
import { runCaptureScript } from '../workflow/commands/captureScript.js'
import { autoRegisterDefaults } from '../extensions/registry.js'

let _service: WorkflowStepsService | null = null
let _pubsub: PubSub | null = null
let _gateway: AuditedModelGateway | null = null

/** 构造或返回已存在的服务单例。 */
export function getWorkflowService(stepsConfigPath: string): WorkflowStepsService {
  if (_service) return _service
  // 注册 pcap / simulator / device 三类 default 扩展（pcap 是 step 3
  // capture_packets 命令所必需；simulator/device 在 step 5 试运行会用）。
  // fire-and-forget：getWorkflowService 自身是 sync 签名，扩展的 .then/catch
  // 排到 microtask，HTTP 请求真正进来时早已就绪。
  void autoRegisterDefaults().catch((e: unknown) => {
    // eslint-disable-next-line no-console
    console.warn(
      '[workflow-singleton] autoRegisterDefaults failed:',
      e instanceof Error ? e.message : e
    )
  })
  const pubsub = getPubsub()
  const loaded = loadStepsFromPath(stepsConfigPath)
  // onEnter 命令注册表：study-reply + capture_packets；后续 30-31 task 会补 step 4-5。
  const commands = {
    'fetch_vendor_replies': runStudyReply,
    'capture_packets': runCaptureScript
  } as const
  _service = new WorkflowStepsService({ steps: loaded.steps, pubsub, commands })
  // 注入持久化钩子：必须放在构造后调用，否则 registerDevice 内部
  //   persistable = this.onboardingRepo !== null && opts.vendor && opts.targetLis
  // 永远为 false，onboarding 行从不写入，vendor_replies 等依赖外键的子表会全部
  // 报 FOREIGN KEY constraint failed。
  _service.setOnboardingRepo(new OnboardingRepo(getStore()))
  // 注入 onEnter 命令执行所需的 context（store / pubsub / gateway）。
  const store = getStore()
  const cfg = readConfig()
  _gateway = createAuditedModelGateway(store, {
    baseUrl: cfg.model.baseUrl,
    apiKey: cfg.model.apiKey,
    model: cfg.model.name,
    timeoutMs: cfg.model.timeoutMs,
    maxRetries: cfg.model.maxRetries
  })
  _service.setOnEnterContext({ store, pubsub, gateway: _gateway })
  return _service
}

export function getPubsub(): PubSub {
  if (!_pubsub) _pubsub = new PubSubClass()
  return _pubsub
}

/**
 * 返回 audited model gateway（仅供 routes 的 study-reply/run 端点直接调用，
 * 业务代码不直接拿到 gateway）。也供 tests 注入 mock。
 */
export function getModelGateway(): AuditedModelGateway {
  if (!_gateway) {
    // 没经过 getWorkflowService 初始化时，构造一个无配置 gateway（describe=false）
    const cfg = readConfig()
    _gateway = createAuditedModelGateway(getStore(), {
      baseUrl: cfg.model.baseUrl,
      apiKey: cfg.model.apiKey,
      model: cfg.model.name,
      timeoutMs: cfg.model.timeoutMs,
      maxRetries: cfg.model.maxRetries
    })
  }
  return _gateway
}

/** 显式注入（测试用）。 */
export function _setWorkflowServiceForTest(svc: WorkflowStepsService | null): void {
  _service = svc
}

export function _setModelGatewayForTest(g: AuditedModelGateway | null): void {
  _gateway = g
}

export function _resetForTest(): void {
  _service = null
  _pubsub?.clear()
  _pubsub = null
  _gateway = null
}
