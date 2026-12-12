/**
 * ModelGateway — 类型定义层（与具体实现、审计、prompts 解耦）。
 *
 * 设计意图：
 * - 业务层只面对 ModelRequest/ModelResponse，不耦合 OpenAI SDK；
 * - 降级行为通过 status: 'ok' | 'degraded' 显式表达，业务层据此决定是否推进 step；
 * - StreamChunk 与 ChatOptions 流式返回（spec 预留，本轮 chat() 同步即可）。
 */

export type ModelRole = 'system' | 'user' | 'assistant'

export interface ModelMessage {
  role: ModelRole
  content: string
}

export interface ModelRequest {
  /** 业务侧注入的关联键；模型不可用降级时仍可在审计回溯。 */
  deviceId?: string | null
  stepId?: string | null
  /** 调用侧传入的 UUIDv4；同一调用多次重试共享。 */
  requestId?: string | null
  /** 由 gateway 自行按 sha256(system) 算出去重；调用侧可读不可写。 */
  systemHash?: string | null
  system: string
  messages: ModelMessage[]
  /** 默认 0.2；调用侧可调。 */
  temperature?: number
  /** 默认 1024。 */
  maxTokens?: number
  /** 启用结构化输出时按 schema 严格校验（OpenAI json_schema / 通用 JSON parse 两种兜底）。 */
  responseSchema?: Record<string, unknown>
}

export interface ChatOptions {
  /** 单次 HTTP 超时毫秒；默认 15000。 */
  timeoutMs?: number
  /** 指数退避次数上限（仅对 5xx 与网络错误重试；4xx 不重试）。 */
  maxRetries?: number
  /** 重试间 base 退避毫秒（默认 200，指数翻倍 + ±20% jitter）。 */
  retryBaseMs?: number
  /** 触发降级；测试用；运行时走默认实现。 */
  fetcher?: typeof fetch
}

export interface ModelUsage {
  promptTokens: number | null
  completionTokens: number | null
}

/**
 * 降级原因报告（DegReport）。
 *
 * 业务层不直接读这个字段，但 audit / 报告 / 调试 UI 会用。
 * 与 status: 'degraded' 配套出现；status='ok' 时恒为 null。
 */
export interface DegReport {
  /** 分类失败原因；与原 FailureKind 同源。 */
  kind:
    | 'config_missing'
    | 'network'
    | 'timeout'
    | 'http_4xx'
    | 'http_5xx'
    | 'bad_json'
    | 'schema_mismatch'
    | 'aborted'
    | 'unknown'
  /** 上游 HTTP 状态码（4xx/5xx 时；网络/超时为 null）。 */
  httpStatus: number | null
  /** 失败描述；用于 UI 浮窗与审计行。 */
  message: string
  /** 系统提示指纹前 8 位（方便工程师肉眼对账）。 */
  systemHashShort: string
  /** 失败时刻 Unix ms。 */
  at: number
}

export interface ModelResponse {
  /** 主路径返回内容（ok 时为模型原始输出；degraded 时为本地化兜底文案）。 */
  content: string
  /** 当 status='degraded' 时记录降级原因与系统提示指纹。 */
  status: 'ok' | 'degraded'
  latencyMs: number
  usage: ModelUsage
  /** 解析自模型 JSON 输出（若有 responseSchema）。 */
  parsed?: unknown
  /** 降级/失败原因；ok 时为 null。 */
  error: string | null
  /** 用于人工回溯的指纹（response.id 或 request id 或哈希）。 */
  traceId: string
  systemHash: string
  /** status='degraded' 时携带；status='ok' 时为 null。 */
  report: DegReport | null
}

/** 流式 chunk 形态（spec 预留；本轮 chat() 同步，未来扩展 stream() 时使用）。 */
export interface StreamChunk {
  delta: string
  done: boolean
  /** 最终一段返回时携带 usage；中间段为 null。 */
  usage: ModelUsage | null
}

/** 单一 ModelGateway 接口（业务层唯一调用面）。 */
export interface ModelGateway {
  chat(req: ModelRequest, opts?: ChatOptions): Promise<ModelResponse>
  /**
   * 流式 chat 预留接口：本轮实现为按 delta 聚合返回（一个 done=true 的 chunk）。
   * spec 未来切换 SSE 时业务层不用改协议。
   */
  stream(
    req: ModelRequest,
    opts?: ChatOptions
  ): AsyncGenerator<StreamChunk, ModelResponse, void>
  /** 配置摘要，用于 /health 与启动日志；不允许包含 apiKey。 */
  describe(): { enabled: boolean; baseUrl: string | null; model: string; reason?: string }
}
