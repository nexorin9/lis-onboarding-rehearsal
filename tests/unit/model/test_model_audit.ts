/**
 * ModelGateway 审计包装（audit.ts）+ degraded_events 落库测试。
 *
 * 自包含：起本地 mock HTTP server 模拟 OpenAI-compatible /chat/completions；
 * 不依赖真实模型 / 真实凭据。
 *
 * 覆盖：
 *  - mock 503 → model_audit.status='degraded' + degraded_events 行含 reason
 *  - mock 200 → 仅落 model_audit，不落 degraded_events
 *  - systemHash 与 sha256(system) 一致（与 ModelGateway.hashSystem 同源）
 *  - 审计表行数 = 调用次数（多次调用逐行写入）
 *  - 降级事件与状态码 1:1（多次 503 → 多次 degraded_events）
 *  - wrapWithAudit / createAuditedGateway 行为一致（两个入口走同一份底层）
 *  - 审计表不可写时，chat() 仍正常返 ok（fault injection：与 test_model_gateway 一致）
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'

import { HttpModelGateway, hashSystem } from '@/gateway/ModelGateway.ts'
import { createAuditedGateway, wrapWithAudit } from '@/gateway/audit.ts'
import { openStore, type Store } from '@/store/db.ts'
import { DegradedEventsRepo } from '@/store/degraded.ts'
import type { ModelRequest } from '@/gateway/types.ts'

interface MockHandle {
  url: string
  server: Server
  requestCount: { n: number }
  setStatus: (code: number) => void
  close: () => Promise<void>
}

async function startMockServer(initialStatus = 200): Promise<MockHandle> {
  let status = initialStatus
  const requestCount = { n: 0 }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST' || !(req.url ?? '').endsWith('/chat/completions')) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    requestCount.n += 1
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json')
      if (status >= 500) {
        res.end(JSON.stringify({ error: { message: `upstream ${status}` } }))
        return
      }
      res.end(
        JSON.stringify({
          id: `chatcmpl-${randomUUID()}`,
          choices: [{ message: { role: 'assistant', content: 'OK stub' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 3 }
        })
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('mock server: cannot get port')
  return {
    url: `http://127.0.0.1:${addr.port}`,
    server,
    requestCount,
    setStatus: (code: number) => {
      status = code
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

function buildReq(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    deviceId: 'dev-audit-test',
    stepId: 'capture',
    requestId: randomUUID(),
    system: '你是 LIS 接入推演工作台的学习助手。',
    messages: [{ role: 'user', content: '测试' }],
    temperature: 0.2,
    maxTokens: 256,
    ...overrides
  }
}

describe('wrapWithAudit / createAuditedGateway 审计 + 降级事件', () => {
  let store: Store
  let mock: MockHandle | null = null

  beforeEach(() => {
    store = openStore({ dbPath: ':memory:' })
  })

  afterEach(async () => {
    store.close()
    if (mock) {
      await mock.close()
      mock = null
    }
  })

  it('mock 503 → model_audit.status=degraded + degraded_events 行含 reason', async () => {
    mock = await startMockServer(503)
    const gw = createAuditedGateway(
      new HttpModelGateway({
        baseUrl: mock.url,
        apiKey: 'k',
        model: 'm',
        timeoutMs: 500,
        maxRetries: 0
      }),
      store
    )
    const res = await gw.chat(buildReq({ deviceId: 'dev-503' }))
    expect(res.status).toBe('degraded')

    const auditRows = gw.auditRepo.listAuditByDevice('dev-503')
    expect(auditRows).toHaveLength(1)
    expect(auditRows[0]?.status).toBe('degraded')
    expect(auditRows[0]?.error).toMatch(/http_5xx|503/)

    const degradedRepo = new DegradedEventsRepo(store)
    const events = degradedRepo.listDegradedByDevice('dev-503')
    expect(events).toHaveLength(1)
    expect(events[0]?.reason).toMatch(/503|upstream/)
    expect(events[0]?.deviceId).toBe('dev-503')
    expect(events[0]?.stepId).toBe('capture')
  })

  it('mock 200 → 仅落 model_audit，不落 degraded_events', async () => {
    mock = await startMockServer(200)
    const gw = createAuditedGateway(
      new HttpModelGateway({
        baseUrl: mock.url,
        apiKey: 'k',
        model: 'm',
        timeoutMs: 1000,
        maxRetries: 0
      }),
      store
    )
    const res = await gw.chat(buildReq({ deviceId: 'dev-200' }))
    expect(res.status).toBe('ok')
    expect(res.content).toBe('OK stub')

    const auditRows = gw.auditRepo.listAuditByDevice('dev-200')
    expect(auditRows).toHaveLength(1)
    expect(auditRows[0]?.status).toBe('ok')
    expect(auditRows[0]?.error).toBeNull()

    const degradedRepo = new DegradedEventsRepo(store)
    const events = degradedRepo.listDegradedByDevice('dev-200')
    expect(events).toHaveLength(0)
  })

  it('systemHash 与 sha256(system) 一致', async () => {
    mock = await startMockServer(200)
    const gw = createAuditedGateway(
      new HttpModelGateway({
        baseUrl: mock.url,
        apiKey: 'k',
        model: 'm',
        timeoutMs: 1000,
        maxRetries: 0
      }),
      store
    )
    const system = 'custom system prompt for hash check 🩺'
    const res = await gw.chat(buildReq({ deviceId: 'dev-hash', system }))
    const expected = createHash('sha256').update(system, 'utf-8').digest('hex')
    expect(res.systemHash).toBe(expected)
    expect(res.systemHash).toBe(hashSystem(system))
    // 审计行 system_hash 同步
    const rows = gw.auditRepo.listAuditByDevice('dev-hash')
    expect(rows[0]?.systemHash).toBe(expected)
  })

  it('审计表行数 = 调用次数（多次调用逐行写入）', async () => {
    mock = await startMockServer(200)
    const gw = createAuditedGateway(
      new HttpModelGateway({
        baseUrl: mock.url,
        apiKey: 'k',
        model: 'm',
        timeoutMs: 1000,
        maxRetries: 0
      }),
      store
    )
    for (let i = 0; i < 3; i += 1) {
      const res = await gw.chat(buildReq({ deviceId: 'dev-multi' }))
      expect(res.status).toBe('ok')
    }
    const rows = gw.auditRepo.listAuditByDevice('dev-multi')
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      expect(row.status).toBe('ok')
      expect(row.error).toBeNull()
    }
  })

  it('降级事件与状态码 1:1（多次 503 → 多次 degraded_events）', async () => {
    mock = await startMockServer(503)
    const gw = createAuditedGateway(
      new HttpModelGateway({
        baseUrl: mock.url,
        apiKey: 'k',
        model: 'm',
        timeoutMs: 500,
        maxRetries: 0
      }),
      store
    )
    for (let i = 0; i < 2; i += 1) {
      const res = await gw.chat(buildReq({ deviceId: 'dev-ratio' }))
      expect(res.status).toBe('degraded')
    }
    const auditRows = gw.auditRepo.listAuditByDevice('dev-ratio')
    expect(auditRows).toHaveLength(2)
    const degradedRepo = new DegradedEventsRepo(store)
    const events = degradedRepo.listDegradedByDevice('dev-ratio')
    expect(events).toHaveLength(2)
  })

  it('wrapWithAudit 与 createAuditedGateway 行为一致（同一份底层）', async () => {
    mock = await startMockServer(200)
    const inner = new HttpModelGateway({
      baseUrl: mock.url,
      apiKey: 'k',
      model: 'm',
      timeoutMs: 1000,
      maxRetries: 0
    })
    const audited = wrapWithAudit(inner, store)
    const res = await audited.chat(buildReq({ deviceId: 'dev-wrap' }))
    expect(res.status).toBe('ok')
    const rows = audited.auditRepo.listAuditByDevice('dev-wrap')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe('ok')
  })

  it('countDegradedByWeek：按 ISO 周聚合', async () => {
    mock = await startMockServer(503)
    const gw = createAuditedGateway(
      new HttpModelGateway({
        baseUrl: mock.url,
        apiKey: 'k',
        model: 'm',
        timeoutMs: 500,
        maxRetries: 0
      }),
      store
    )
    await gw.chat(buildReq({ deviceId: 'dev-weekly' }))
    const degradedRepo = new DegradedEventsRepo(store)
    // 用 SQL 直接取出刚写的那一行的 week key（避免 JS 与 SQLite 周计算口径差异）
    const row = store.db
      .prepare<[], { wkey: string; at: number }>(
        `SELECT strftime('%Y-%W', at/1000, 'unixepoch') AS wkey, at
         FROM degraded_events WHERE device_id = ?`
      )
      .get('dev-weekly')
    expect(row).toBeTruthy()
    const weekKey = row?.wkey ?? ''
    const count = degradedRepo.countDegradedByWeek('dev-weekly', weekKey)
    expect(count).toBe(1)
    // 边界值校验：key 形如 'YYYY-WW'
    expect(weekKey).toMatch(/^\d{4}-\d{2}$/)
  })

  it('审计表不可写时，chat() 仍正常返 ok（fault injection）', async () => {
    mock = await startMockServer(200)
    const gw = createAuditedGateway(
      new HttpModelGateway({
        baseUrl: mock.url,
        apiKey: 'k',
        model: 'm',
        timeoutMs: 1000,
        maxRetries: 0
      }),
      store
    )
    // 故意把两张审计表都删了 → 第一次 insert 会抛错 → safeAppend 吞掉
    store.db.exec('DROP TABLE model_audit')
    store.db.exec('DROP TABLE degraded_events')
    const res = await gw.chat(buildReq({ deviceId: 'dev-auditfault' }))
    expect(res.status).toBe('ok')
    expect(res.content).toBe('OK stub')
  })
})
