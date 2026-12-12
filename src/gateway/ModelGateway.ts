/**
 * ModelGateway — 业务层唯一调用面。
 *
 * 设计约束（与 CLAUDE.md / spec 对齐）：
 * 1. 业务层只调 chat()；不接触具体厂商 SDK（OpenAI / vLLM / Azure OpenAI / 院内代理均同一代码路径）。
 * 2. baseUrl / apiKey / model / timeout / maxRetries 全部配置化（来自 AppConfig.model）。
 * 3. 失败分级：
 *    - 网络/超时/5xx → 触发指数退避（仅这类重试；4xx / bad_json / schema_mismatch 不重试）
 *    - 结构化校验失败（response_format=json 但解析失败）→ 不重试，直接降级
 *    - 任何失败最终都返 { status: 'degraded', content: getDegraded(...), report: { ... } }
 * 4. 业务层**禁止**把 chat() 输出当事实推进 step；调用方需读 status 自行决定。
 * 5. 每次调用由调用方包 wrapWithAudit(gateway, db)；本文件不写库（职责单一）。
 *
 * 协议层拆分（Task 20）：HTTP/解析逻辑搬到 openaiClient.ts；本类只做：
 *   - 配置检查 + 启动 warning
 *   - 计算 systemHash
 *   - 调用 client → 捕获 ModelCallError → 决定重试/降级
 *   - responseSchema 校验（结构化输出兜底）
 *   - 拼装最终 ModelResponse / getDegraded
 */

import { createHash, randomUUID } from 'node:crypto'

import {
  createOpenAICompatibleClient,
  ModelCallError,
  type ClientFailureKind,
  type OpenAICompatibleClient
} from './openaiClient.js'
import type {
  ChatOptions,
  DegReport,
  ModelGateway,
  ModelRequest,
  ModelResponse,
  StreamChunk
} from './types.js'

/** 业务层可读取的失败原因分类（与 DegReport.kind 同源；保留向后兼容）。 */
export type FailureKind = ClientFailureKind | 'config_missing' | 'schema_mismatch' | 'aborted'

export interface FailureDetail {
  kind: FailureKind
  status: number | null
  message: string
}

const DEGRADED_PREFIX = '[模型不可达] '
const DEGRADED_HUMAN = '本步仅按规则返回，请人工确认'

export class HttpModelGateway implements ModelGateway {
  private readonly baseUrl: string | null
  private readonly apiKey: string | null
  private readonly model: string
  private readonly defaultTimeoutMs: number
  private readonly defaultMaxRetries: number
  private readonly client: OpenAICompatibleClient

  constructor(opts: {
    baseUrl: string | null
    apiKey: string | null
    model: string
    timeoutMs: number
    maxRetries: number
  }) {
    this.baseUrl = opts.baseUrl
    this.apiKey = opts.apiKey
    this.model = opts.model
    this.defaultTimeoutMs = opts.timeoutMs
    this.defaultMaxRetries = opts.maxRetries
    this.client = createOpenAICompatibleClient({
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
      defaultTimeoutMs: opts.timeoutMs
    })

    // 启动 warning（不抛错）：未配 BASE_URL / API_KEY 时降级而非崩溃。
    if (!this.baseUrl) {
      // eslint-disable-next-line no-console
      console.warn('[ModelGateway] MODEL_BASE_URL 未配置；chat() 将返回 status=degraded 兜底内容。')
    } else if (!this.apiKey) {
      // eslint-disable-next-line no-console
      console.warn('[ModelGateway] MODEL_API_KEY 未配置；chat() 将返回 status=degraded 兜底内容。')
    }
  }

  describe(): { enabled: boolean; baseUrl: string | null; model: string; reason?: string } {
    if (!this.baseUrl) {
      return { enabled: false, baseUrl: null, model: this.model, reason: 'MODEL_BASE_URL 未配置' }
    }
    if (!this.apiKey) {
      return { enabled: false, baseUrl: this.baseUrl, model: this.model, reason: 'MODEL_API_KEY 未配置' }
    }
    return { enabled: true, baseUrl: this.baseUrl, model: this.model }
  }

  async chat(req: ModelRequest, opts: ChatOptions = {}): Promise<ModelResponse> {
    const startedAt = Date.now()
    const systemHash = hashSystem(req.system)
    const requestId = req.requestId ?? randomUUID()
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs
    const maxRetries = opts.maxRetries ?? this.defaultMaxRetries

    if (!this.baseUrl || !this.apiKey) {
      return this.degradedResponse({
        systemHash,
        requestId,
        startedAt,
        reason: this.baseUrl ? 'MODEL_API_KEY 未配置' : 'MODEL_BASE_URL 未配置',
        kind: 'config_missing',
        status: null
      })
    }

    let lastFailure: FailureDetail | null = null
    const attempts = maxRetries + 1
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const success = await this.client.chat(req, {
          model: this.model,
          timeoutMs,
          ...(opts.fetcher ? { fetcher: opts.fetcher } : {})
        })

        // 结构化校验：若用户传了 responseSchema，要求 content 是合法 JSON 且与 schema 匹配
        let parsedContent: unknown | undefined
        if (req.responseSchema) {
          try {
            const obj = JSON.parse(success.content)
            if (!matchesSchema(obj, req.responseSchema)) {
              return this.degradedResponse({
                systemHash,
                requestId,
                startedAt,
                reason: 'response_format=json 输出与 schema 不匹配',
                kind: 'schema_mismatch',
                status: success.httpStatus
              })
            }
            parsedContent = obj
          } catch (e) {
            return this.degradedResponse({
              systemHash,
              requestId,
              startedAt,
              reason: `response_format=json 解析失败: ${(e as Error).message}`,
              kind: 'schema_mismatch',
              status: success.httpStatus
            })
          }
        }

        // 成功
        return {
          content: success.content,
          status: 'ok',
          latencyMs: Date.now() - startedAt,
          usage: {
            promptTokens: success.usage.promptTokens,
            completionTokens: success.usage.completionTokens
          },
          parsed: parsedContent,
          error: null,
          traceId: success.upstreamId ?? requestId,
          systemHash,
          report: null
        }
      } catch (e) {
        if (e instanceof ModelCallError) {
          // 4xx / bad_json / malformed_response → 不重试，直接降级
          if (e.kind === 'http_4xx' || e.kind === 'bad_json' || e.kind === 'malformed_response') {
            return this.degradedResponse({
              systemHash,
              requestId,
              startedAt,
              reason: `${e.message}${e.bodyExcerpt ? ': ' + e.bodyExcerpt : ''}`,
              kind: e.kind,
              status: e.httpStatus
            })
          }
          // 5xx / network / timeout → 记录到 lastFailure，循环尾部决定是否重试
          lastFailure = {
            kind: e.kind,
            status: e.httpStatus,
            message: e.message
          }
        } else {
          lastFailure = {
            kind: 'network',
            status: null,
            message: (e as Error).message
          }
        }
      }

      // 退避：attempt < attempts - 1 时等一等
      if (attempt < attempts - 1) {
        const backoff = computeBackoffMs(opts.retryBaseMs ?? 200, attempt)
        await sleep(backoff)
      }
    }

    return this.degradedResponse({
      systemHash,
      requestId,
      startedAt,
      reason: lastFailure?.message ?? '未知失败',
      kind: lastFailure?.kind ?? 'network',
      status: lastFailure?.status ?? null
    })
  }

  /**
   * 流式 chat（spec 预留）：保持接口形态与 chat() 对齐；本期实现为按 delta 聚合返回。
   * 这样业务层未来切换 SSE 时无需改协议。
   */
  async *stream(req: ModelRequest, opts: ChatOptions = {}): AsyncGenerator<StreamChunk, ModelResponse, void> {
    const res = await this.chat(req, opts)
    yield { delta: res.content, done: true, usage: res.usage }
    return res
  }

  /**
   * 公开工具：返回本地化降级文案。
   * 业务层 / 测试 / UI 调试均可直接调用。
   *
   * 包含 systemHash 便于工程师在 audit 行一眼对账。
   */
  static getDegraded(systemHash: string): string {
    return HttpModelGateway.getDegraded(systemHash)
  }

  static getDegradedMessage(systemHash: string): string {
    return `${DEGRADED_PREFIX}${DEGRADED_HUMAN}（系统指纹 ${systemHash.slice(0, 8)}…）`
  }

  private degradedResponse(params: {
    systemHash: string
    requestId: string
    startedAt: number
    reason: string
    kind: FailureKind
    status: number | null
  }): ModelResponse {
    const report: DegReport = {
      kind: mapKind(params.kind),
      httpStatus: params.status,
      message: params.reason,
      systemHashShort: params.systemHash.slice(0, 8),
      at: Date.now()
    }
    return {
      content: HttpModelGateway.getDegradedMessage(params.systemHash),
      status: 'degraded',
      latencyMs: Date.now() - params.startedAt,
      usage: { promptTokens: null, completionTokens: null },
      parsed: undefined,
      error: `${params.kind}${params.status !== null ? `:${params.status}` : ''}: ${params.reason}`,
      traceId: params.requestId,
      systemHash: params.systemHash,
      report
    }
  }
}

/** 实例方法版（与 static 一致），便于 gateway 实例直接调用。 */
;(HttpModelGateway as unknown as { getDegraded(systemHash: string): string }).getDegraded =
  HttpModelGateway.getDegradedMessage

export function hashSystem(system: string): string {
  return createHash('sha256').update(system, 'utf-8').digest('hex')
}

function mapKind(kind: FailureKind): DegReport['kind'] {
  if (
    kind === 'network' ||
    kind === 'timeout' ||
    kind === 'http_4xx' ||
    kind === 'http_5xx' ||
    kind === 'aborted'
  ) {
    return kind
  }
  if (kind === 'config_missing' || kind === 'schema_mismatch') return 'config_missing'
  if (kind === 'malformed_response' || kind === 'bad_json') return 'bad_json'
  return 'unknown'
}

function computeBackoffMs(base: number, attempt: number): number {
  const exp = base * Math.pow(2, attempt)
  // ±20% jitter
  const jitter = exp * (0.8 + Math.random() * 0.4)
  return Math.round(jitter)
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/**
 * 最小 JSON Schema 校验：仅检查顶层 type 与 required（防御大多数"忘了包 JSON"的情况）。
 * 不替代真正的 JSON Schema 库；仅做"够用"的兜底。
 */
function matchesSchema(obj: unknown, schema: Record<string, unknown>): boolean {
  if (schema.type === 'object' && (!obj || typeof obj !== 'object' || Array.isArray(obj))) {
    return false
  }
  if (schema.type === 'string' && typeof obj !== 'string') return false
  if (schema.type === 'number' && typeof obj !== 'number') return false
  if (schema.type === 'array' && !Array.isArray(obj)) return false
  const required = schema.required
  if (Array.isArray(required) && obj && typeof obj === 'object' && !Array.isArray(obj)) {
    for (const key of required) {
      if (!(key in (obj as Record<string, unknown>))) return false
    }
  }
  return true
}
