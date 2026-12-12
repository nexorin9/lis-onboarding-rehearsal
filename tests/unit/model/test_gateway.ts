/**
 * ModelGateway + wrapWithAudit 测试。
 *
 * 自包含：起一个本地 HTTP mock server 模拟 OpenAI-compatible /chat/completions，
 * 不依赖任何外部服务 / 真实凭据。
 *
 * 覆盖：
 *  - describe() 在 baseUrl / apiKey 缺失时正确报 disabled
 *  - 正常 chat：解析 content / usage / traceId；model_audit 落 'ok' 行
 *  - 流式 stream()：聚合 delta → done = true
 *  - 超时（mock 延迟响应）：chat() 触发 AbortController → status='degraded'
 *  - 5xx：触发指数退避后降级；audit 写 'degraded' 行
 *  - 4xx：立即降级；audit 写 'degraded' 行
 *  - bad_json：mock 返非 JSON；降级
 *  - schema_mismatch：responseSchema 校验失败；降级
 *  - config_missing：未配 baseUrl / apiKey；chat() 立即降级、不发请求
 *  - audit appendAudit 调用方不感知；审计失败不能挂业务
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'

import { HttpModelGateway, hashSystem } from '@/gateway/ModelGateway.ts'
import { createAuditedGateway } from '@/gateway/audit.ts'
import { getSystemPrompt, PROMPT_TEMPLATES } from '@/gateway/prompts.ts'
import type { ModelRequest, ModelResponse } from '@/gateway/types.ts'
import { openStore, type Store } from '@/store/db.ts'

type MockMode = 'ok' | 'ok_structured' | 'slow' | 'http_500' | 'http_400' | 'bad_json' | 'schema_bad'

interface MockState {
  mode: MockMode
  delayMs: number
  requestCount: number
  lastBody: unknown
  /** 当 mode==='ok_structured' 时返的 content 必须是 JSON 字符串 */
  structuredObject: Record<string, unknown>
  /** 当 mode==='schema_bad' 时返的内容不匹配 schema */
  badStructured: string
}

interface MockServerHandle {
  url: string
  server: Server
  state: MockState
  close: () => Promise<void>
}

async function startMockServer(initialMode: MockMode = 'ok'): Promise<MockServerHandle> {
  const state: MockState = {
    mode: initialMode,
    delayMs: 0,
    requestCount: 0,
    lastBody: null,
    structuredObject: {
      ack: 'AA',
      obx_count: 2,
      key_obx: [{ code: '11502-2', value: '阴性', unit: '' }],
      fields_unknown: [],
      summary: '通信层小结：OBR-4 / OBX-3 字段均到位',
      status: 'draft'
    },
    badStructured: '{"oops": "wrong shape"}'
  }

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST' || !(req.url ?? '').endsWith('/chat/completions')) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    state.requestCount += 1
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      try {
        state.lastBody = JSON.parse(Buffer.concat(chunks).toString('utf-8'))
      } catch {
        state.lastBody = null
      }
      const respond = (): void => {
        if (state.mode === 'http_500') {
          res.statusCode = 500
          res.setHeader('Content-Type', 'application/json')
          res.end('{"error":{"message":"upstream 500"}}')
          return
        }
        if (state.mode === 'http_400') {
          res.statusCode = 400
          res.setHeader('Content-Type', 'application/json')
          res.end('{"error":{"message":"bad request: model=invalid"}}')
          return
        }
        if (state.mode === 'bad_json') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end('{"choices":[{"message":{"content":"<html>oops</html>"}}]}}') // 截断坏 JSON
          return
        }
        if (state.mode === 'schema_bad') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              id: `chatcmpl-${randomUUID()}`,
              choices: [
                {
                  message: { role: 'assistant', content: state.badStructured },
                  finish_reason: 'stop'
                }
              ],
              usage: { prompt_tokens: 11, completion_tokens: 7 }
            })
          )
          return
        }
        if (state.mode === 'ok_structured') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              id: `chatcmpl-${randomUUID()}`,
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: JSON.stringify(state.structuredObject)
                  },
                  finish_reason: 'stop'
                }
              ],
              usage: { prompt_tokens: 21, completion_tokens: 13 }
            })
          )
          return
        }
        // 'ok'
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify({
            id: `chatcmpl-${randomUUID()}`,
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'OBR-4 OK, OBX-3 OK, MSA-1=AA'
                },
                finish_reason: 'stop'
              }
            ],
            usage: { prompt_tokens: 10, completion_tokens: 6 }
          })
        )
      }
      if (state.delayMs > 0) {
        setTimeout(respond, state.delayMs)
      } else {
        respond()
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('mock server: cannot get port')
  return {
    server,
    url: `http://127.0.0.1:${addr.port}`,
    state,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
  }
}

function buildReq(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    deviceId: 'device-test-001',
    stepId: 'study-reply',
    requestId: randomUUID(),
    system: '你是 LIS 接入推演工作台的学习助手。',
    messages: [{ role: 'user', content: '请总结这条 ORU 消息。' }],
    temperature: 0.2,
    maxTokens: 256,
    ...overrides
  }
}

describe('hashSystem / prompts', () => {
  it('hashSystem 同输入同输出，64 位十六进制', () => {
    const a = hashSystem('abc')
    const b = hashSystem('abc')
    expect(a).toBe(b)
    expect(a).toMatch(/^[a-f0-9]{64}$/)
    const c = hashSystem('abd')
    expect(c).not.toBe(a)
  })

  it('PROMPT_TEMPLATES 四类齐全 + 都含「不输出诊断」安全边界', () => {
    expect(Object.keys(PROMPT_TEMPLATES).sort()).toEqual(
      ['nakFollowup', 'pcapAttribution', 'specDelta', 'studyReply']
    )
    for (const key of Object.keys(PROMPT_TEMPLATES)) {
      const tpl = PROMPT_TEMPLATES[key as keyof typeof PROMPT_TEMPLATES]
      expect(tpl).toContain('不输出诊断')
      expect(tpl).toContain('draft')
    }
  })

  it('getSystemPrompt 未知 key 抛错', () => {
    // @ts-expect-error 故意测运行时
    expect(() => getSystemPrompt('nope')).toThrow(/unknown prompt key/)
  })
})

describe('HttpModelGateway.describe()', () => {
  it('baseUrl 缺失 → disabled', () => {
    const gw = new HttpModelGateway({
      baseUrl: null,
      apiKey: 'k',
      model: 'gpt-4o-mini',
      timeoutMs: 1000,
      maxRetries: 0
    })
    const d = gw.describe()
    expect(d.enabled).toBe(false)
    expect(d.reason).toMatch(/BASE_URL/)
  })

  it('apiKey 缺失 → disabled', () => {
    const gw = new HttpModelGateway({
      baseUrl: 'http://127.0.0.1:1',
      apiKey: null,
      model: 'gpt-4o-mini',
      timeoutMs: 1000,
      maxRetries: 0
    })
    const d = gw.describe()
    expect(d.enabled).toBe(false)
    expect(d.reason).toMatch(/API_KEY/)
  })

  it('两者齐全 → enabled', () => {
    const gw = new HttpModelGateway({
      baseUrl: 'http://127.0.0.1:1',
      apiKey: 'k',
      model: 'm',
      timeoutMs: 1000,
      maxRetries: 0
    })
    expect(gw.describe().enabled).toBe(true)
  })
})

describe('HttpModelGateway.chat 正常路径（mock）', () => {
  let mock: MockServerHandle
  let gw: HttpModelGateway

  beforeAll(async () => {
    mock = await startMockServer('ok')
    gw = new HttpModelGateway({
      baseUrl: mock.url,
      apiKey: 'test-key',
      model: 'mock-model',
      timeoutMs: 3000,
      maxRetries: 1
    })
  })
  afterAll(async () => {
    await mock.close()
  })

  it('chat 成功：content / usage / traceId / systemHash 全有', async () => {
    const req = buildReq()
    const res = await gw.chat(req)
    expect(res.status).toBe('ok')
    expect(res.content).toContain('MSA-1=AA')
    expect(res.usage.promptTokens).toBe(10)
    expect(res.usage.completionTokens).toBe(6)
    expect(res.traceId).toMatch(/^chatcmpl-/)
    expect(res.systemHash).toMatch(/^[a-f0-9]{64}$/)
    expect(res.error).toBeNull()
    expect(mock.state.requestCount).toBe(1)
    // 验证 body 拼装正确
    const last = mock.state.lastBody as { model: string; messages: unknown[]; stream: boolean }
    expect(last.model).toBe('mock-model')
    expect(last.messages[0]).toEqual({ role: 'system', content: req.system })
    expect(last.stream).toBe(false)
  })

  it('stream() 聚合：最后一个 chunk.done=true', async () => {
    const req = buildReq({ deviceId: 'device-stream', stepId: 'capture' })
    const gen = gw.stream(req)
    let last: ModelResponse | null = null
    let chunkCount = 0
    while (true) {
      const { value, done } = await gen.next()
      if (done) {
        last = value
        break
      }
      chunkCount += 1
      expect(value.done).toBe(true) // 聚合模式下只有 done=true 一段
    }
    expect(chunkCount).toBe(1)
    expect(last).not.toBeNull()
    expect(last?.status).toBe('ok')
  })
})

describe('HttpModelGateway.chat 降级路径（mock）', () => {
  let mock: MockServerHandle
  let store: Store
  let audited: ReturnType<typeof createAuditedGateway>

  beforeEach(async () => {
    mock = await startMockServer('http_500')
    store = openStore({ dbPath: ':memory:' })
    audited = createAuditedGateway(
      new HttpModelGateway({
        baseUrl: mock.url,
        apiKey: 'k',
        model: 'm',
        timeoutMs: 500,
        maxRetries: 1
      }),
      store
    )
  })
  afterAll(async () => {
    // no-op (per-test cleanup)
  })

  it('5xx → 指数退避后降级；audit 落 degraded', async () => {
    const res = await audited.chat(buildReq({ deviceId: 'dev-5xx' }))
    expect(res.status).toBe('degraded')
    expect(res.content).toMatch(/^\[模型不可达\]/)
    expect(res.error).toMatch(/http_5xx:500/)
    // 1 次初请 + 1 次重试 = 2 次请求
    expect(mock.state.requestCount).toBeGreaterThanOrEqual(2)
    // audit 行写入
    const rows = audited.auditRepo.listAuditByDevice('dev-5xx')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe('degraded')
    expect(rows[0]?.error).toMatch(/http_5xx/)
  })

  it('4xx → 立即降级，不重试', async () => {
    mock.state.mode = 'http_400'
    const res = await audited.chat(buildReq({ deviceId: 'dev-4xx' }))
    expect(res.status).toBe('degraded')
    expect(res.error).toMatch(/http_4xx:400/)
    expect(mock.state.requestCount).toBe(1)
    const rows = audited.auditRepo.listAuditByDevice('dev-4xx')
    expect(rows[0]?.status).toBe('degraded')
  })

  it('bad_json → 降级', async () => {
    mock.state.mode = 'bad_json'
    const res = await audited.chat(buildReq({ deviceId: 'dev-bj' }))
    expect(res.status).toBe('degraded')
    expect(res.error).toMatch(/bad_json/)
    const rows = audited.auditRepo.listAuditByDevice('dev-bj')
    expect(rows[0]?.status).toBe('degraded')
  })

  it('schema_mismatch → 降级；status=degraded，parsed 留空', async () => {
    mock.state.mode = 'schema_bad'
    const res = await audited.chat(
      buildReq({
        deviceId: 'dev-sm',
        responseSchema: {
          type: 'object',
          required: ['ack', 'obx_count', 'summary', 'status'],
          properties: { ack: { type: 'string' } }
        }
      })
    )
    expect(res.status).toBe('degraded')
    expect(res.error).toMatch(/schema_mismatch/)
    const rows = audited.auditRepo.listAuditByDevice('dev-sm')
    expect(rows[0]?.status).toBe('degraded')
  })

  it('超时（mock 延迟） → status=timeout，降级', async () => {
    mock.state.mode = 'ok'
    mock.state.delayMs = 800 // > 500ms timeout
    const res = await audited.chat(buildReq({ deviceId: 'dev-timeout' }))
    expect(res.status).toBe('degraded')
    expect(res.error).toMatch(/timeout|超时/)
    const rows = audited.auditRepo.listAuditByDevice('dev-timeout')
    expect(rows[0]?.status).toBe('degraded')
  })

  it('schema 通过：parsed 有结构化对象', async () => {
    mock.state.mode = 'ok_structured'
    const res = await audited.chat(
      buildReq({
        deviceId: 'dev-ok-structured',
        responseSchema: {
          type: 'object',
          required: ['ack', 'obx_count', 'summary', 'status']
        }
      })
    )
    expect(res.status).toBe('ok')
    expect(res.parsed).toBeDefined()
    const obj = res.parsed as { ack: string; obx_count: number; status: string }
    expect(obj.ack).toBe('AA')
    expect(obj.obx_count).toBe(2)
    expect(obj.status).toBe('draft')
  })
})

describe('config_missing 不发请求', () => {
  it('baseUrl=null → 立即降级，请求计数 0', async () => {
    const store = openStore({ dbPath: ':memory:' })
    const audited = createAuditedGateway(
      new HttpModelGateway({
        baseUrl: null,
        apiKey: 'k',
        model: 'm',
        timeoutMs: 1000,
        maxRetries: 0
      }),
      store
    )
    const res = await audited.chat(buildReq({ deviceId: 'dev-config' }))
    expect(res.status).toBe('degraded')
    expect(res.error).toMatch(/config_missing/)
    const rows = audited.auditRepo.listAuditByDevice('dev-config')
    expect(rows[0]?.status).toBe('degraded')
  })

  it('缺 baseUrl 时构造器打 warning、不抛错（与"启动 warning"语义一致）', () => {
    const origWarn = console.warn
    const captured: string[] = []
    console.warn = (...args: unknown[]) => {
      captured.push(String(args[0] ?? ''))
    }
    try {
      expect(
        () =>
          new HttpModelGateway({
            baseUrl: null,
            apiKey: 'k',
            model: 'm',
            timeoutMs: 1000,
            maxRetries: 0
          })
      ).not.toThrow()
      expect(
        () =>
          new HttpModelGateway({
            baseUrl: 'http://x',
            apiKey: null,
            model: 'm',
            timeoutMs: 1000,
            maxRetries: 0
          })
      ).not.toThrow()
    } finally {
      console.warn = origWarn
    }
    // 至少有一条关于 MODEL_BASE_URL 或 MODEL_API_KEY 未配置的 warning
    expect(captured.some((m) => /MODEL_BASE_URL|MODEL_API_KEY/.test(m))).toBe(true)
  })
})

describe('审计失败不能挂业务（fault injection）', () => {
  it('即使审计表不可写，chat() 仍正常返 ok', async () => {
    const mock = await startMockServer('ok')
    try {
      const store = openStore({ dbPath: ':memory:' })
      const realRepo = store.db
      // 通过断开表：让 appendAudit 抛错
      const audited = createAuditedGateway(
        new HttpModelGateway({
          baseUrl: mock.url,
          apiKey: 'k',
          model: 'm',
          timeoutMs: 2000,
          maxRetries: 0
        }),
        store
      )
      // 故意把 model_audit 表删了 → 第一次 insert 会抛错 → 后续被 safeAppend 吞掉
      realRepo.exec('DROP TABLE model_audit')
      const res = await audited.chat(buildReq({ deviceId: 'dev-auditfault' }))
      expect(res.status).toBe('ok')
      expect(res.content).toContain('MSA-1=AA')
    } finally {
      await mock.close()
    }
  })
})
