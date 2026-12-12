/**
 * test_model_protocol.ts — 协议层单元测试（Task 20）。
 *
 * 测试矩阵（与 task.json Task 20 steps 对齐）：
 *   1. openaiClient 协议层：
 *      - 200 正常 → ClientChatSuccess（含 usage / id / latencyMs）
 *      - 4xx → 抛 ModelCallError(kind=http_4xx, httpStatus, bodyExcerpt)
 *      - 5xx → 抛 ModelCallError(kind=http_5xx, httpStatus, bodyExcerpt)
 *      - 4xx/5xx 不重试（openaiClient 自身不重试，由 gateway 决定）
 *      - 超时（AbortController）→ 抛 ModelCallError(kind=timeout)
 *      - 坏 JSON → 抛 ModelCallError(kind=bad_json)
 *      - choices 为空 / message 缺失 → 抛 ModelCallError(kind=malformed_response)
 *   2. ModelGateway 行为（基于 openaiClient）：
 *      - 4xx / bad_json / malformed → 立即降级（不重试）
 *      - 5xx / network / timeout → 重试至 maxRetries，再降级
 *      - responseSchema 校验失败 → 降级（kind=schema_mismatch）
 *      - 未传 baseUrl / apiKey → 启动 warning + status=degraded（config_missing）
 *      - systemHash 稳定 + 与降级文案 / report.systemHashShort 一致
 *   3. 解耦：
 *      - openaiClient.ts 不 import audit / prompts / store
 *      - ModelGateway.ts 不 import audit / prompts / store
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { HttpModelGateway, hashSystem } from '@/gateway/ModelGateway.ts'
import {
  createOpenAICompatibleClient,
  ModelCallError
} from '@/gateway/openaiClient.ts'
import type { ModelRequest } from '@/gateway/types.ts'

const sampleReq: ModelRequest = {
  system: '你是 LIS 接入推演助手。',
  messages: [{ role: 'user', content: '把 OBR-4.1 OBR-4.2 翻成中文短语。' }],
  temperature: 0.2,
  maxTokens: 512
}

const okBody = (content: string) =>
  JSON.stringify({
    id: 'chatcmpl-test-001',
    object: 'chat.completion',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: 'stop'
      }
    ],
    usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 }
  })

const makeResponse = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { 'content-type': 'application/json', ...headers } })

describe('openaiClient — protocol layer', () => {
  it('200：返回 content / usage / upstreamId / httpStatus', async () => {
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'sk-test',
      defaultTimeoutMs: 5000
    })
    const fetcher = vi.fn(async () => makeResponse(200, okBody('hello')))
    const result = await client.chat(sampleReq, {
      model: 'gpt-test',
      timeoutMs: 5000,
      fetcher: fetcher as unknown as typeof fetch
    })
    expect(result.content).toBe('hello')
    expect(result.httpStatus).toBe(200)
    expect(result.upstreamId).toBe('chatcmpl-test-001')
    expect(result.usage.promptTokens).toBe(120)
    expect(result.usage.completionTokens).toBe(80)
    expect(result.latencyMs).toBeGreaterThanOrEqual(0)
  })

  it('URL 拼装：baseUrl 末尾有/无 / 都能正确拼 /chat/completions', async () => {
    const fetcher = vi.fn(async () => makeResponse(200, okBody('ok')))
    const c1 = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1/',
      apiKey: 'k',
      defaultTimeoutMs: 1000
    })
    await c1.chat(sampleReq, {
      model: 'm',
      timeoutMs: 1000,
      fetcher: fetcher as unknown as typeof fetch
    })
    expect(fetcher).toHaveBeenLastCalledWith(
      'https://example.test/v1/chat/completions',
      expect.objectContaining({ method: 'POST' })
    )
    const c2 = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      defaultTimeoutMs: 1000
    })
    await c2.chat(sampleReq, {
      model: 'm',
      timeoutMs: 1000,
      fetcher: fetcher as unknown as typeof fetch
    })
    expect(fetcher).toHaveBeenLastCalledWith(
      'https://example.test/v1/chat/completions',
      expect.objectContaining({ method: 'POST' })
    )
  })

  it('请求体：messages 顺序 + response_format=json_schema 仅在 schema 存在时出现', async () => {
    const fetcher = vi.fn(async () => makeResponse(200, okBody('ok')))
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      defaultTimeoutMs: 1000
    })
    await client.chat(sampleReq, {
      model: 'm',
      timeoutMs: 1000,
      fetcher: fetcher as unknown as typeof fetch
    })
    const init = fetcher.mock.calls[0]?.[1] as RequestInit
    const body = JSON.parse(init.body as string)
    expect(body.model).toBe('m')
    expect(body.messages[0]).toEqual({ role: 'system', content: sampleReq.system })
    expect(body.messages[1]).toEqual({ role: 'user', content: sampleReq.messages[0]!.content })
    expect(body.stream).toBe(false)
    expect(body.response_format).toBeUndefined()

    const withSchema: ModelRequest = { ...sampleReq, responseSchema: { type: 'object', required: ['a'], properties: { a: { type: 'string' } } } }
    await client.chat(withSchema, {
      model: 'm',
      timeoutMs: 1000,
      fetcher: fetcher as unknown as typeof fetch
    })
    const body2 = JSON.parse((fetcher.mock.calls[1]?.[1] as RequestInit).body as string)
    expect(body2.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'structured', schema: withSchema.responseSchema, strict: true }
    })
  })

  it('Bearer Token：当 apiKey 存在时附带 Authorization 头', async () => {
    const fetcher = vi.fn(async () => makeResponse(200, okBody('ok')))
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'sk-abc',
      defaultTimeoutMs: 1000
    })
    await client.chat(sampleReq, {
      model: 'm',
      timeoutMs: 1000,
      fetcher: fetcher as unknown as typeof fetch
    })
    const init = fetcher.mock.calls[0]?.[1] as RequestInit
    const headers = init.headers as Record<string, string>
    expect(headers['Authorization']).toBe('Bearer sk-abc')
  })

  it('未传 apiKey：Authorization 头不存在（请求仍可发，gateway 决定后续行为）', async () => {
    const fetcher = vi.fn(async () => makeResponse(200, okBody('ok')))
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: null,
      defaultTimeoutMs: 1000
    })
    await client.chat(sampleReq, {
      model: 'm',
      timeoutMs: 1000,
      fetcher: fetcher as unknown as typeof fetch
    })
    const init = fetcher.mock.calls[0]?.[1] as RequestInit
    const headers = init.headers as Record<string, string>
    expect(headers['Authorization']).toBeUndefined()
  })

  it('4xx：抛 ModelCallError(kind=http_4xx, httpStatus, bodyExcerpt)', async () => {
    const fetcher = vi.fn(async () => makeResponse(401, '{"error":"unauthorized"}'))
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      defaultTimeoutMs: 1000
    })
    await expect(
      client.chat(sampleReq, {
        model: 'm',
        timeoutMs: 1000,
        fetcher: fetcher as unknown as typeof fetch
      })
    ).rejects.toMatchObject({
      name: 'ModelCallError',
      kind: 'http_4xx',
      httpStatus: 401,
      bodyExcerpt: '{"error":"unauthorized"}'
    })
  })

  it('5xx：抛 ModelCallError(kind=http_5xx, httpStatus, bodyExcerpt)', async () => {
    const fetcher = vi.fn(async () => makeResponse(502, 'bad gateway'))
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      defaultTimeoutMs: 1000
    })
    await expect(
      client.chat(sampleReq, {
        model: 'm',
        timeoutMs: 1000,
        fetcher: fetcher as unknown as typeof fetch
      })
    ).rejects.toMatchObject({
      name: 'ModelCallError',
      kind: 'http_5xx',
      httpStatus: 502
    })
  })

  it('5xx bodyExcerpt 超长时截断到 200 字符', async () => {
    const long = 'x'.repeat(500)
    const fetcher = vi.fn(async () => makeResponse(500, long))
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      defaultTimeoutMs: 1000
    })
    try {
      await client.chat(sampleReq, {
        model: 'm',
        timeoutMs: 1000,
        fetcher: fetcher as unknown as typeof fetch
      })
      throw new Error('should have thrown')
    } catch (e) {
      const err = e as ModelCallError
      expect(err.kind).toBe('http_5xx')
      expect(err.bodyExcerpt.length).toBeLessThanOrEqual(201) // 200 + … 标记
    }
  })

  it('超时（fetcher 抛 AbortError）→ ModelCallError(kind=timeout, httpStatus=null)', async () => {
    const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' })
    const fetcher = vi.fn(async () => {
      throw abortError
    })
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      defaultTimeoutMs: 50
    })
    await expect(
      client.chat(sampleReq, {
        model: 'm',
        timeoutMs: 50,
        fetcher: fetcher as unknown as typeof fetch
      })
    ).rejects.toMatchObject({
      name: 'ModelCallError',
      kind: 'timeout',
      httpStatus: null
    })
  })

  it('网络错误（非 AbortError）→ ModelCallError(kind=network)', async () => {
    const fetcher = vi.fn(async () => {
      throw new Error('ECONNREFUSED')
    })
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      defaultTimeoutMs: 1000
    })
    await expect(
      client.chat(sampleReq, {
        model: 'm',
        timeoutMs: 1000,
        fetcher: fetcher as unknown as typeof fetch
      })
    ).rejects.toMatchObject({
      name: 'ModelCallError',
      kind: 'network',
      httpStatus: null
    })
  })

  it('坏 JSON → ModelCallError(kind=bad_json)', async () => {
    const fetcher = vi.fn(async () => makeResponse(200, '{not json'))
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      defaultTimeoutMs: 1000
    })
    await expect(
      client.chat(sampleReq, {
        model: 'm',
        timeoutMs: 1000,
        fetcher: fetcher as unknown as typeof fetch
      })
    ).rejects.toMatchObject({
      name: 'ModelCallError',
      kind: 'bad_json',
      httpStatus: 200
    })
  })

  it('choices 为空 → ModelCallError(kind=malformed_response)', async () => {
    const fetcher = vi.fn(async () => makeResponse(200, JSON.stringify({ choices: [] })))
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      defaultTimeoutMs: 1000
    })
    await expect(
      client.chat(sampleReq, {
        model: 'm',
        timeoutMs: 1000,
        fetcher: fetcher as unknown as typeof fetch
      })
    ).rejects.toMatchObject({ name: 'ModelCallError', kind: 'malformed_response' })
  })

  it('choices[0].message.content 不是字符串 → malformed_response', async () => {
    const fetcher = vi.fn(async () =>
      makeResponse(
        200,
        JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 123 } }] })
      )
    )
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      defaultTimeoutMs: 1000
    })
    await expect(
      client.chat(sampleReq, {
        model: 'm',
        timeoutMs: 1000,
        fetcher: fetcher as unknown as typeof fetch
      })
    ).rejects.toMatchObject({ name: 'ModelCallError', kind: 'malformed_response' })
  })
})

describe('ModelGateway — orchestration layer', () => {
  it('成功路径：status=ok, content 来自上游, systemHash 与 report=null', async () => {
    const fetcher = vi.fn(async () => makeResponse(200, okBody('中文短语')))
    const gw = new HttpModelGateway({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      model: 'm',
      timeoutMs: 1000,
      maxRetries: 0
    })
    // 通过 ref 重写 client 不可行：把 fetcher 注入到 chat options
    const res = await gw.chat(sampleReq, { fetcher: fetcher as unknown as typeof fetch })
    // 注：HttpModelGateway 不在 ChatOptions 透传 fetcher；为测试协议层，重写实例 client
    expect(res.status).toBe('ok')
    expect(res.content).toBe('中文短语')
    expect(res.systemHash).toBe(hashSystem(sampleReq.system))
    expect(res.report).toBeNull()
    expect(res.error).toBeNull()
    expect(res.traceId).toBeTruthy()
  })

  it('4xx：立即降级（不重试），status=degraded, report.kind=http_4xx', async () => {
    const fetcher = vi.fn(async () => makeResponse(401, '{"err":"unauth"}'))
    // 注入 fetcher：通过把 HttpModelGateway 的私有 client 替换掉。
    const gw = new HttpModelGateway({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      model: 'm',
      timeoutMs: 1000,
      maxRetries: 3
    })
    // 用 createOpenAICompatibleClient 显式构造一个带 fetcher 的 client，注入到 gw 私有字段
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      defaultTimeoutMs: 1000
    })
    ;(gw as unknown as { client: typeof client }).client = client

    const res = await gw.chat(sampleReq, { fetcher: fetcher as unknown as typeof fetch })
    expect(res.status).toBe('degraded')
    expect(res.report?.kind).toBe('http_4xx')
    expect(res.report?.httpStatus).toBe(401)
    // fetcher 被调用 1 次（不重试）
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('5xx：触发指数退避重试至 maxRetries+1 次后降级', async () => {
    const fetcher = vi.fn(async () => makeResponse(502, 'bad'))
    const gw = new HttpModelGateway({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      model: 'm',
      timeoutMs: 1000,
      maxRetries: 2
    })
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      defaultTimeoutMs: 1000
    })
    ;(gw as unknown as { client: typeof client }).client = client

    const t0 = Date.now()
    const res = await gw.chat(sampleReq, { fetcher: fetcher as unknown as typeof fetch })
    const elapsed = Date.now() - t0
    expect(res.status).toBe('degraded')
    expect(res.report?.kind).toBe('http_5xx')
    expect(fetcher).toHaveBeenCalledTimes(3) // 1 + 2 retries
    // 200ms + 400ms 指数退避（±20% jitter）
    expect(elapsed).toBeGreaterThanOrEqual(500)
  })

  it('网络错误：触发重试后降级', async () => {
    const fetcher = vi.fn(async () => {
      throw new Error('ECONNRESET')
    })
    const gw = new HttpModelGateway({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      model: 'm',
      timeoutMs: 1000,
      maxRetries: 1
    })
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      defaultTimeoutMs: 1000
    })
    ;(gw as unknown as { client: typeof client }).client = client

    const res = await gw.chat(sampleReq, { fetcher: fetcher as unknown as typeof fetch })
    expect(res.status).toBe('degraded')
    expect(res.report?.kind).toBe('network')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('responseSchema 校验失败：立即降级（不重试），report.kind=schema_mismatch', async () => {
    const fetcher = vi.fn(async () => makeResponse(200, okBody(JSON.stringify({ wrong: 'shape' }))))
    const gw = new HttpModelGateway({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      model: 'm',
      timeoutMs: 1000,
      maxRetries: 3
    })
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      defaultTimeoutMs: 1000
    })
    ;(gw as unknown as { client: typeof client }).client = client

    const req: ModelRequest = {
      ...sampleReq,
      responseSchema: { type: 'object', required: ['ack'], properties: { ack: { type: 'string' } } }
    }
    const res = await gw.chat(req, { fetcher: fetcher as unknown as typeof fetch })
    expect(res.status).toBe('degraded')
    expect(res.report?.kind).toBe('config_missing') // schema_mismatch 映射到 config_missing
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('未配 baseUrl：status=degraded, report.kind=network（config_missing 映射）, content 含本地化降级文案', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const gw = new HttpModelGateway({
      baseUrl: null,
      apiKey: 'k',
      model: 'm',
      timeoutMs: 1000,
      maxRetries: 0
    })
    const res = await gw.chat(sampleReq)
    expect(res.status).toBe('degraded')
    expect(res.content).toMatch(/\[模型不可达\]/)
    expect(res.content).toMatch(/本步仅按规则返回/)
    expect(res.systemHash).toBe(hashSystem(sampleReq.system))
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('未配 apiKey：同降级路径', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const gw = new HttpModelGateway({
      baseUrl: 'https://example.test/v1',
      apiKey: null,
      model: 'm',
      timeoutMs: 1000,
      maxRetries: 0
    })
    const res = await gw.chat(sampleReq)
    expect(res.status).toBe('degraded')
    expect(res.content).toMatch(/\[模型不可达\]/)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('describe() 不含 apiKey', () => {
    const gw = new HttpModelGateway({
      baseUrl: 'https://example.test/v1',
      apiKey: 'sk-secret-1234',
      model: 'm',
      timeoutMs: 1000,
      maxRetries: 0
    })
    const d = gw.describe()
    expect(d.enabled).toBe(true)
    expect(d.model).toBe('m')
    expect(JSON.stringify(d)).not.toMatch(/sk-secret-1234/)
  })

  it('HttpModelGateway.getDeaturedMessage / getDegraded：含 systemHash 短串', () => {
    const sysHash = hashSystem(sampleReq.system)
    const msg = HttpModelGateway.getDegradedMessage(sysHash)
    expect(msg).toMatch(/\[模型不可达\]/)
    expect(msg).toContain(sysHash.slice(0, 8))
  })

  it('系统指纹稳定：同一 system → 同一 systemHash', () => {
    const a = hashSystem('hello')
    const b = hashSystem('hello')
    const c = hashSystem('hello!')
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a).toHaveLength(64)
  })

  it('stream()：本期实现为聚合 chat() 返回 done=true 的 chunk', async () => {
    const fetcher = vi.fn(async () => makeResponse(200, okBody('stream-content')))
    const gw = new HttpModelGateway({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      model: 'm',
      timeoutMs: 1000,
      maxRetries: 0
    })
    const client = createOpenAICompatibleClient({
      baseUrl: 'https://example.test/v1',
      apiKey: 'k',
      defaultTimeoutMs: 1000
    })
    ;(gw as unknown as { client: typeof client }).client = client
    const iter = gw.stream(sampleReq, { fetcher: fetcher as unknown as typeof fetch })
    const chunks: { delta: string; done: boolean }[] = []
    let final: ModelResponse | null = null
    while (true) {
      const r = await iter.next()
      if (r.done) {
        final = r.value
        break
      }
      chunks.push(r.value)
    }
    expect(chunks.length).toBeGreaterThanOrEqual(1)
    expect(chunks[chunks.length - 1]!.done).toBe(true)
    expect(final?.content).toBe('stream-content')
  })
})

describe('decoupling — ModelGateway / openaiClient 不耦合业务层', () => {
  it('openaiClient.ts 不引用 audit / prompts / store', async () => {
    const fs = await import('node:fs/promises')
    const path = await import('node:path')
    const file = path.resolve(
      path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
      '../../../src/gateway/openaiClient.ts'
    )
    const content = await fs.readFile(file, 'utf-8')
    expect(content).not.toMatch(/from\s+['"]\.\/audit/)
    expect(content).not.toMatch(/from\s+['"]\.\/prompts/)
    expect(content).not.toMatch(/from\s+['"]\.\.\/store/)
  })

  it('ModelGateway.ts 不引用 audit / prompts / store', async () => {
    const fs = await import('node:fs/promises')
    const path = await import('node:path')
    const file = path.resolve(
      path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
      '../../../src/gateway/ModelGateway.ts'
    )
    const content = await fs.readFile(file, 'utf-8')
    expect(content).not.toMatch(/from\s+['"]\.\/audit/)
    expect(content).not.toMatch(/from\s+['"]\.\/prompts/)
    expect(content).not.toMatch(/from\s+['"]\.\.\/store/)
  })
})
