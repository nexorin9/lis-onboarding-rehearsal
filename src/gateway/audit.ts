/**
 * wrapWithAudit — 业务层入口。
 *
 * 把任意 ModelGateway 包成"调用即落 model_audit 行 + 降级时再落 degraded_events 行"
 * 的对象；业务层只接 wrapped gateway，对 chat() 体感无差别。
 *
 * 两种入口等价：
 *  - wrapWithAudit(inner, store)        → Proxy 包装（推荐；server 启动时调一次）
 *  - createAuditedGateway(inner, store) → 同源对象字面量（test_model_gateway 旧入口；保留别名）
 *
 * 不变量：
 *  - 落库失败**不**抛出；只走 console.warn（业务层不应被审计拖死）。
 *  - 同一 ModelResponse 的 status 与 model_audit.status 完全一致：
 *    'ok' → 'ok'；'degraded' → 'degraded'；本实现不写 'error'，由调用方主动记 error。
 *  - 每次 status='degraded' 都会再写 1 行 degraded_events（reason / deviceId / stepId / systemHash / at）。
 *  - 不重试、不改 request（与 ModelGateway 内部重试完全解耦）。
 *  - requestId 取 ModelResponse.traceId；多次重试由 gateway 自己分配。
 */

import type { Store } from '../store/db.js'
import { ModelAuditRepo, type ModelAuditStatus } from '../store/modelAudit.js'
import { DegradedEventsRepo } from '../store/degraded.js'
import { HttpModelGateway } from './ModelGateway.js'

import type { ChatOptions, ModelGateway, ModelRequest, ModelResponse, StreamChunk } from './types.js'

export interface AuditedModelGateway extends ModelGateway {
  /** 暴露底层 repo，便于 /api/reports/audit 等接口读最近审计。 */
  readonly auditRepo: ModelAuditRepo
  /** 内部 gateway；测试用，生产代码请走 chat()。 */
  readonly inner: ModelGateway
}

export function createAuditedGateway(inner: ModelGateway, store: Store): AuditedModelGateway {
  const auditRepo = new ModelAuditRepo(store)
  const degradedRepo = new DegradedEventsRepo(store)

  const chat = async (req: ModelRequest, opts: ChatOptions = {}): Promise<ModelResponse> => {
    const res = await inner.chat(req, opts)
    safeAppend(auditRepo, degradedRepo, req, res)
    return res
  }

  const stream = async function* (
    req: ModelRequest,
    opts: ChatOptions = {}
  ): AsyncGenerator<StreamChunk, ModelResponse, void> {
    // 流式实现不直接复用 inner.stream() 以便统一审计；本轮 chat() 已覆盖，stream 仍走 chat 聚合。
    const res = await inner.chat(req, opts)
    yield { delta: res.content, done: true, usage: res.usage }
    safeAppend(auditRepo, degradedRepo, req, res)
    return res
  }

  return {
    chat,
    stream,
    describe: () => inner.describe(),
    auditRepo,
    inner
  }
}

/**
 * Proxy 包装的 wrapWithAudit。语义与 createAuditedGateway 完全一致，但通过 Proxy
 * 转发所有属性访问；新增字段无需在两边同步。
 *
 * 用法（server 启动时一次）：
 *   const gateway = wrapWithAudit(new HttpModelGateway({...}), store)
 *   await gateway.chat(req)  // 业务层只接这个
 */
export function wrapWithAudit(inner: ModelGateway, store: Store): AuditedModelGateway {
  const audited = createAuditedGateway(inner, store)
  // Proxy 透传所有属性；chat/stream 走 audited，其他字段（auditRepo/inner/describe）走底层。
  return new Proxy(audited, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver)
      if (typeof v === 'function') return v.bind(target)
      return v
    }
  }) as AuditedModelGateway
}

function safeAppend(
  auditRepo: ModelAuditRepo,
  degradedRepo: DegradedEventsRepo,
  req: ModelRequest,
  res: ModelResponse
): void {
  const status: ModelAuditStatus = res.status === 'ok' ? 'ok' : 'degraded'
  try {
    auditRepo.appendAudit({
      deviceId: req.deviceId ?? null,
      stepId: req.stepId ?? null,
      requestId: res.traceId,
      systemHash: res.systemHash,
      latencyMs: res.latencyMs,
      promptTokens: res.usage.promptTokens,
      completionTokens: res.usage.completionTokens,
      status,
      error: res.error
    })
  } catch (e) {
    // 审计失败不能让业务挂掉；只打日志
    // eslint-disable-next-line no-console
    console.warn(
      `[modelAudit] append failed (requestId=${res.traceId}, status=${status}):`,
      (e as Error).message
    )
    return
  }
  // 降级事件落库：仅 status='degraded' 时写
  if (res.status === 'degraded') {
    try {
      degradedRepo.appendDegradedEvent({
        deviceId: req.deviceId ?? null,
        stepId: req.stepId ?? null,
        reason: res.error ?? 'unknown degraded',
        systemHash: res.systemHash,
        at: Date.now()
      })
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn(
        `[degradedEvents] append failed (requestId=${res.traceId}):`,
        (e as Error).message
      )
    }
  }
}

/**
 * 工厂：构造 HttpModelGateway 并立即 wrap 一层审计。
 * server 启动时调一次，业务代码只接返回的 wrapped gateway。
 *
 * 设计意图（与 ModelGateway.ts 解耦 — 见 test_openai_protocol）：
 *  - server 入口只调一行 `createAuditedModelGateway(store, modelCfg)`，
 *    业务层不需要知道"是否已 wrap"；
 *  - 启动时配置缺失 → wrap 出来的 gateway.describe() 会返回 enabled=false，
 *    业务层 /api/health 仍可正常读；
 *  - 本函数放在 audit.ts 而非 ModelGateway.ts，确保 ModelGateway 本身
 *    不依赖 audit（解耦断言：ModelGateway.ts 不 import 任何 audit 模块）。
 */
export function createAuditedModelGateway(
  store: Store,
  opts: {
    baseUrl: string | null
    apiKey: string | null
    model: string
    timeoutMs: number
    maxRetries: number
  }
): AuditedModelGateway {
  const inner = new HttpModelGateway(opts)
  return createAuditedGateway(inner, store)
}
