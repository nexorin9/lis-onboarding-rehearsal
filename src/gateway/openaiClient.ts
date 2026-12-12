/**
 * openaiClient — 纯协议层（OpenAI-compatible /chat/completions）。
 *
 * 单一职责：
 *   1. 组装 HTTP 请求（POST {baseUrl}/chat/completions，Bearer Token，json_schema body）
 *   2. 通过 AbortController 强制 timeoutMs
 *   3. 解析响应（HTTP 状态码 + JSON 提取 choices[0].message.content / usage）
 *   4. 失败时抛 ModelCallError（带 httpStatus + body excerpt），由 ModelGateway 决定是否重试/降级
 *
 * 与 ModelGateway 严格解耦：
 *   - 不知道 ModelRequest.systemHash 是什么
 *   - 不知道降级（degraded）概念
 *   - 不知道审计（audit）
 *   - 不知道业务 prompt 模板
 *
 * 测试可注入 fetcher 模拟 200/4xx/5xx/timeout/坏 JSON，验证 ModelCallError 携带字段。
 */

import type { ModelMessage, ModelRequest } from './types.js'

/** 业务层可识别的失败原因分类。 */
export type ClientFailureKind =
  | 'network'
  | 'timeout'
  | 'http_4xx'
  | 'http_5xx'
  | 'bad_json'
  | 'malformed_response'

/**
 * ModelCallError — 协议层失败。
 *
 * ModelGateway 捕获此错误并据 kind 决定：
 *   - http_5xx / network / timeout → 触发指数退避重试
 *   - http_4xx / bad_json / malformed_response → 不重试，直接降级
 *
 * `bodyExcerpt` 仅在响应体存在时填入；用于审计行的诊断信息（最多 200 字符）。
 */
export class ModelCallError extends Error {
  readonly kind: ClientFailureKind
  readonly httpStatus: number | null
  readonly bodyExcerpt: string
  readonly url: string

  constructor(params: {
    kind: ClientFailureKind
    message: string
    httpStatus: number | null
    bodyExcerpt: string
    url: string
  }) {
    super(params.message)
    this.name = 'ModelCallError'
    this.kind = params.kind
    this.httpStatus = params.httpStatus
    this.bodyExcerpt = params.bodyExcerpt
    this.url = params.url
  }
}

/** 单次 chat completion 调用的成功结果。 */
export interface ClientChatSuccess {
  /** 原始 choices[0].message.content（若传了 responseSchema，将由 gateway 二次解析；客户端不做 schema 校验）。 */
  content: string
  usage: { promptTokens: number | null; completionTokens: number | null }
  /** 上游 chatcmpl-XXX；用于审计 traceId。 */
  upstreamId: string | null
  /** HTTP 状态码（通常 200）。 */
  httpStatus: number
  /** 端到端耗时 ms。 */
  latencyMs: number
}

/** openaiCompatibleClient 接口。 */
export interface OpenAICompatibleClient {
  /**
   * 单次 chat 调用。
   * 失败 → 抛 ModelCallError。
   * 注意：本方法本身不重试；重试由 ModelGateway 决定。
   */
  chat(
    req: ModelRequest,
    opts: { model: string; timeoutMs: number; fetcher?: typeof fetch }
  ): Promise<ClientChatSuccess>
}

/**
 * 创建 OpenAI-compatible 协议客户端。
 *
 * 参数：
 *   - baseUrl: e.g. "https://api.openai.com/v1" 或院内 vLLM 代理
 *   - apiKey: Bearer token；不传 = null（不抛错；调用 chat 时再走降级逻辑由 gateway 决定）
 *   - defaultTimeoutMs: 默认 15000
 */
export function createOpenAICompatibleClient(opts: {
  baseUrl: string | null
  apiKey: string | null
  defaultTimeoutMs: number
}): OpenAICompatibleClient {
  const { baseUrl, apiKey, defaultTimeoutMs } = opts

  function endpoint(): string {
    if (!baseUrl) throw new Error('baseUrl 未配置')
    return joinUrl(baseUrl, '/chat/completions')
  }

  return {
    async chat(req, callOpts) {
      const { model, timeoutMs, fetcher } = callOpts
      const f: typeof fetch = fetcher ?? fetch
      const url = endpoint()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs ?? defaultTimeoutMs)
      const startedAt = Date.now()

      // MODEL_MOCK_RESPONSES：测试 / 离线环境使用的"协议替身"。
      // 当环境变量设为 truthy 时，本方法直接返回一个合规的 OpenAI chat 响应
      // （按请求里的 response_format.json_schema.required 字段生成占位 JSON），
      // 不实际发起 HTTP 调用，仍走与生产完全相同的 client 解析路径（content/usage）。
      // 仅用于 vitest / 集成测试；生产环境**绝不允许**设置该变量。
      if (process.env.MODEL_MOCK_RESPONSES) {
        clearTimeout(timer)
        const body = buildBody(req, model)
        const schema = (body.response_format as { json_schema?: { schema?: { required?: string[] } } })
          ?.json_schema?.schema
        const required = Array.isArray(schema?.required) ? schema!.required : []
        const obj: Record<string, unknown> = {}
        for (const key of required) {
          switch (key) {
            case 'ackMsAvg':
              obj[key] = 200
              break
            case 'commonNakCodes':
              obj[key] = []
              break
            case 'summary':
              obj[key] = 'MODEL_MOCK_RESPONSES 占位：仅用于协议替身测试，请人工复核。'
              break
            case 'keyField':
              obj[key] = 'MSH-9'
              break
            case 'evidence':
              obj[key] = 'MODEL_MOCK_RESPONSES 占位：仅用于协议替身测试。'
              break
            case 'hypothesis':
              obj[key] = 'unknown'
              break
            case 'deltas':
              obj[key] = []
              break
            case 'steps':
              obj[key] = []
              break
            default:
              obj[key] = null
          }
        }
        return {
          content: JSON.stringify(obj),
          usage: { promptTokens: 100, completionTokens: 50 },
          upstreamId: 'chatcmpl-mock',
          httpStatus: 200,
          latencyMs: 0
        }
      }

      let res: Response
      try {
        res = await f(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
          },
          body: JSON.stringify(buildBody(req, model)),
          signal: controller.signal
        })
      } catch (e) {
        clearTimeout(timer)
        const err = e as Error & { name?: string }
        if (err.name === 'AbortError') {
          throw new ModelCallError({
            kind: 'timeout',
            message: `请求超时（${timeoutMs ?? defaultTimeoutMs}ms）`,
            httpStatus: null,
            bodyExcerpt: '',
            url
          })
        }
        throw new ModelCallError({
          kind: 'network',
          message: `网络错误：${err.message}`,
          httpStatus: null,
          bodyExcerpt: '',
          url
        })
      }
      clearTimeout(timer)

      if (res.status >= 500) {
        const text = await safeReadText(res)
        throw new ModelCallError({
          kind: 'http_5xx',
          message: `上游 5xx：${res.status}`,
          httpStatus: res.status,
          bodyExcerpt: truncate(text, 200),
          url
        })
      }
      if (res.status >= 400) {
        const text = await safeReadText(res)
        throw new ModelCallError({
          kind: 'http_4xx',
          message: `客户端 4xx：${res.status}`,
          httpStatus: res.status,
          bodyExcerpt: truncate(text, 200),
          url
        })
      }

      const text = await res.text()
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch (e) {
        throw new ModelCallError({
          kind: 'bad_json',
          message: `上游响应非 JSON：${(e as Error).message}`,
          httpStatus: res.status,
          bodyExcerpt: truncate(text, 200),
          url
        })
      }

      const content = extractChatCompletion(parsed)
      const usage = extractUsage(parsed)
      const upstreamId = extractId(parsed)
      return {
        content,
        usage,
        upstreamId,
        httpStatus: res.status,
        latencyMs: Date.now() - startedAt
      }
    }
  }
}

function buildBody(req: ModelRequest, model: string): Record<string, unknown> {
  const messages: { role: string; content: string }[] = [
    { role: 'system', content: req.system },
    ...req.messages.map((m: ModelMessage) => ({ role: m.role, content: m.content }))
  ]
  const body: Record<string, unknown> = {
    model,
    messages,
    temperature: req.temperature ?? 0.2,
    max_tokens: req.maxTokens ?? 1024,
    stream: false
  }
  if (req.responseSchema) {
    body.response_format = {
      type: 'json_schema',
      json_schema: {
        name: 'structured',
        schema: req.responseSchema,
        strict: true
      }
    }
  }
  return body
}

function joinUrl(base: string, path: string): string {
  if (base.endsWith('/') && path.startsWith('/')) return base + path.slice(1)
  if (!base.endsWith('/') && !path.startsWith('/')) return `${base}/${path}`
  return base + path
}

async function safeReadText(res: Response): Promise<string> {
  try {
    return await res.text()
  } catch {
    return ''
  }
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s
  return s.slice(0, n) + '…'
}

function extractChatCompletion(body: unknown): string {
  if (!body || typeof body !== 'object') {
    throw new ModelCallError({
      kind: 'malformed_response',
      message: '上游响应不是对象',
      httpStatus: 200,
      bodyExcerpt: '',
      url: ''
    })
  }
  const choices = (body as { choices?: unknown }).choices
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new ModelCallError({
      kind: 'malformed_response',
      message: '上游响应 choices 为空',
      httpStatus: 200,
      bodyExcerpt: '',
      url: ''
    })
  }
  const first = choices[0]
  if (!first || typeof first !== 'object') {
    throw new ModelCallError({
      kind: 'malformed_response',
      message: 'choices[0] 不是对象',
      httpStatus: 200,
      bodyExcerpt: '',
      url: ''
    })
  }
  const message = (first as { message?: unknown }).message
  if (!message || typeof message !== 'object') {
    throw new ModelCallError({
      kind: 'malformed_response',
      message: 'choices[0].message 缺失',
      httpStatus: 200,
      bodyExcerpt: '',
      url: ''
    })
  }
  const content = (message as { content?: unknown }).content
  if (typeof content !== 'string') {
    throw new ModelCallError({
      kind: 'malformed_response',
      message: 'choices[0].message.content 不是字符串',
      httpStatus: 200,
      bodyExcerpt: '',
      url: ''
    })
  }
  return content
}

function extractUsage(body: unknown): { promptTokens: number | null; completionTokens: number | null } {
  if (!body || typeof body !== 'object') return { promptTokens: null, completionTokens: null }
  const usage = (body as { usage?: unknown }).usage
  if (!usage || typeof usage !== 'object') {
    return { promptTokens: null, completionTokens: null }
  }
  const u = usage as { prompt_tokens?: unknown; completion_tokens?: unknown }
  return {
    promptTokens: typeof u.prompt_tokens === 'number' ? u.prompt_tokens : null,
    completionTokens: typeof u.completion_tokens === 'number' ? u.completion_tokens : null
  }
}

function extractId(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null
  const id = (body as { id?: unknown }).id
  return typeof id === 'string' ? id : null
}
