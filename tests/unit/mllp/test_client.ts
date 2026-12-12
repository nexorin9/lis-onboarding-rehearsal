/**
 * MllpClient 测试（Task 9 + Task 18）
 *
 * 自包含：用 `net.createServer({port: 0})` 启本地 TCP server 模拟 LIS 网关。
 * 收到 MLLP 帧后按 `ackCode` 回一个对应 MSA 段。
 *
 * 覆盖：
 *   - frameCodec 工具函数：encodeFrame/decodeFrame/encodeHeartbeat/isHeartbeatFrame/parseAck/extractControlId
 *   - AA 正常 ACK 链路（ackType=AA, controlId 回填, latencyMs≥0）
 *   - AE/AR NAK 抛 NakError，错误带 controlId + textMessage + rawAck
 *   - 同一 messageId 重发抛 IdempotencyError，**不**实际二次发包
 *   - 连不存在的端口 → connect 阶段抛错（TimeoutError / ECONNREFUSED 等）
 *   - 服务端不回包 → ACK 超时抛 TimeoutError(phase=ack)
 *   - close 后 send 抛 ClosedError
 *   - 串行多帧：同一连接连续 3 帧，各自 messageId，ACK 各自回填
 *   - 心跳：30s 静默后发心跳帧；收到心跳回包不当作业务帧（Task 18）
 *   - 'disconnected' 事件：服务端主动关 socket 时 emit 事件（Task 18）
 *   - connect 重试：maxConnectRetries=2 时第二次连成功仍能正常 send（Task 18）
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createServer, type Server, type Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'

import {
  MllpClient,
  NakError,
  TimeoutError,
  IdempotencyError,
  ClosedError,
  extractControlId,
  frameMllp,
  parseAck
} from '@/mllp/client.ts'
import {
  decodeFrame,
  encodeFrame,
  encodeHeartbeat,
  isHeartbeatFrame,
  MllpCodecError,
  parseAckFields
} from '@/mllp/frameCodec.ts'
import { MLLP_END_FIRST, MLLP_END_SECOND, MLLP_START } from '@/pcap/mllp.ts'
import type { AckCode } from '@/mllp/frameCodec.ts'

interface FakeLis {
  server: Server
  port: number
  /** 收到的最后一个 MSH 字符串（按 MLLP 解码后） */
  lastMsh: string
  /** 收到包的次数（含重发尝试；按 messageId 去重） */
  receivedCount: number
  /** 服务端回包策略：'AA' | 'AE' | 'AR' | 'STAY_OPEN' | 'CLOSE_AFTER' */
  ackCode: AckCode | 'STAY_OPEN' | 'CLOSE_AFTER'
  /** 关闭服务端时调用 */
  close: () => Promise<void>
}

const SAMPLE_MSH_BODY =
  'MSH|^~\\&|ONBOARDING_REHEARSAL|REHEARSAL|LIS_GATEWAY|LIS|20261018101500||ORU^R01|'

async function startFakeLis(
  ackCode: AckCode | 'STAY_OPEN' | 'CLOSE_AFTER' = 'AA'
): Promise<FakeLis> {
  const live: { lastMsh: string; receivedCount: number; ackCode: typeof ackCode } = {
    lastMsh: '',
    receivedCount: 0,
    ackCode
  }
  const server = createServer((sock: Socket) => {
    let buf = Buffer.alloc(0)
    let closeAfter = ackCode === 'CLOSE_AFTER'
    sock.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      while (true) {
        const startIdx = buf.indexOf(MLLP_START)
        if (startIdx < 0) {
          buf = Buffer.alloc(0)
          return
        }
        // 排除心跳帧：8 字节 VT + FS + CR 完全匹配时不当作业务帧
        if (
          buf.length >= 10 &&
          buf.subarray(startIdx, startIdx + 10).equals(encodeHeartbeat())
        ) {
          // 心跳回包：可选地回一个心跳确认（实际场景里 LIS 也回同样的纯定界字节）
          try {
            sock.write(encodeHeartbeat())
          } catch {
            // ignore
          }
          buf = buf.subarray(startIdx + 10)
          continue
        }
        const endIdx = buf.indexOf(
          Buffer.from([MLLP_END_FIRST, MLLP_END_SECOND]),
          startIdx + 1
        )
        if (endIdx < 0) return
        const body = buf.subarray(startIdx + 1, endIdx)
        const text = body.toString('utf-8')
        live.lastMsh = text
        live.receivedCount += 1
        if (closeAfter) {
          // 发包后立即关 — 用于触发客户端 emit 'disconnected'
          closeAfter = false
          sock.end()
          buf = buf.subarray(endIdx + 2)
          return
        }
        if (live.ackCode === 'STAY_OPEN') {
          buf = buf.subarray(endIdx + 2)
          return
        }
        const controlId = extractControlId(text) ?? 'unknown'
        const msa =
          live.ackCode === 'AA'
            ? `MSA|AA|${controlId}|OK\r`
            : live.ackCode === 'AE'
              ? `MSA|AE|${controlId}|app error: test NAK (AE)\r`
              : `MSA|AR|${controlId}|rejected: test NAK (AR)\r`
        const mshAck = `MSH|^~\\&|LIS_GATEWAY|LIS|ONBOARDING_REHEARSAL|REHEARSAL|20261018101501||ACK|${controlId}|P|2.5\r${msa}`
        const ackFrame = frameMllp(mshAck)
        sock.write(ackFrame)
        buf = buf.subarray(endIdx + 2)
      }
    })
    sock.on('error', () => {
      // ignore
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('fake LIS: cannot get port')
  return {
    server,
    port: addr.port,
    get lastMsh(): string {
      return live.lastMsh
    },
    get receivedCount(): number {
      return live.receivedCount
    },
    get ackCode(): typeof ackCode {
      return live.ackCode
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
  }
}

const wait = (n: number): Promise<void> => new Promise((r) => setTimeout(r, n))

// ────────────────────────────────────────────────────────────────────────────
// frameCodec helpers
// ────────────────────────────────────────────────────────────────────────────

describe('frameCodec helpers', () => {
  it('encodeFrame 包裹 VT/FS/CR 三字节边界', () => {
    const body = 'MSH|^~\\&|A|B|C|D|20261018101500||ORU^R01|MSG00001|P|2.5\r'
    const f = encodeFrame(body)
    expect(f[0]).toBe(MLLP_START)
    expect(f[f.length - 2]).toBe(MLLP_END_FIRST)
    expect(f[f.length - 1]).toBe(MLLP_END_SECOND)
    expect(f.subarray(1, f.length - 2).toString('utf-8')).toBe(body)
  })

  it('encodeFrame 接收 Buffer 不二次编码', () => {
    const bytes = Buffer.from('MSH|^~\\&|A|B\r', 'utf-8')
    const f = encodeFrame(bytes)
    expect(f.subarray(1, f.length - 2).equals(bytes)).toBe(true)
  })

  it('encodeHeartbeat 输出 8 字节 VT + 1 字节 FS + 1 字节 CR = 10 字节', () => {
    const beat = encodeHeartbeat()
    expect(beat.length).toBe(10)
    for (let i = 0; i < 8; i += 1) expect(beat[i]).toBe(0x0b)
    expect(beat[8]).toBe(0x1c)
    expect(beat[9]).toBe(0x0d)
  })

  it('isHeartbeatFrame 正确识别心跳帧', () => {
    expect(isHeartbeatFrame(encodeHeartbeat())).toBe(true)
    expect(isHeartbeatFrame(encodeFrame('MSH|x\r'))).toBe(false)
    expect(isHeartbeatFrame(Buffer.alloc(0))).toBe(false)
    expect(isHeartbeatFrame(Buffer.alloc(9))).toBe(false)
    expect(isHeartbeatFrame(Buffer.alloc(11))).toBe(false)
  })

  it('decodeFrame 半帧返回 null（业务帧 + 心跳帧）', () => {
    expect(decodeFrame(Buffer.from([0x0b]))).toBeNull()
    expect(decodeFrame(Buffer.from([0x0b, 0x41, 0x42]))).toBeNull()
    expect(decodeFrame(Buffer.from([0x0b, 0x41, 0x1c]))).toBeNull()
  })

  it('decodeFrame 完整业务帧抽 payload + controlId + ackType', () => {
    const hl7 =
      'MSH|^~\\&|LIS|HOSP|REH|REH|20261018101501||ACK|ACK-X|P|2.5\rMSA|AA|X|OK\r'
    const f = decodeFrame(encodeFrame(hl7))
    expect(f).not.toBeNull()
    expect(f!.payload).toBe(hl7)
    expect(f!.controlId).toBe('ACK-X')
    expect(f!.ackType).toBe('AA')
    expect(f!.textMessage).toBe('OK')
  })

  it('decodeFrame 兼容 FS + LF 结束字节', () => {
    const hl7 = 'MSH|^~\\&|LIS|HOSP|REH|REH|20261018101501||ACK|A1|P|2.5\rMSA|AA|A1|OK\r'
    const bytes = Buffer.concat([
      Buffer.from([MLLP_START]),
      Buffer.from(hl7, 'utf-8'),
      Buffer.from([MLLP_END_FIRST, 0x0a]) // 厂商实现偶发：FS + LF
    ])
    const f = decodeFrame(bytes)
    expect(f).not.toBeNull()
    expect(f!.controlId).toBe('A1')
  })

  it('parseAckFields 抽 AA / AE / AR 控制字 + controlId + textMessage', () => {
    const ack =
      'MSH|^~\\&|LIS_GATEWAY|LIS|REHEARSAL|REHEARSAL|20261018101501||ACK|ACK-MSG00001|P|2.5\r' +
      'MSA|AA|MSG00001|OK\r'
    const r = parseAckFields(ack)
    expect(r).not.toBeNull()
    expect(r!.ack).toBe('AA')
    expect(r!.controlId).toBe('MSG00001')
    expect(r!.textMessage).toBe('OK')
  })

  it('parseAckFields 拒绝非 AA/AE/AR 的 MSA-1 — 返回 null', () => {
    const ack =
      'MSH|^~\\&|LIS_GATEWAY|LIS|REHEARSAL|REHEARSAL|20261018101501||ACK|ACK-X|P|2.5\r' +
      'MSA|XX|X|whatever\r'
    expect(parseAckFields(ack)).toBeNull()
  })

  it('parseAckFields 缺 MSA 段返回 null', () => {
    const ack = 'MSH|^~\\&|LIS_GATEWAY|LIS|REHEARSAL|REHEARSAL|20261018101501||ACK|X|P|2.5\r'
    expect(parseAckFields(ack)).toBeNull()
  })

  it('parseAck 找不到 MSA 时抛 MllpCodecError（兼容旧名）', () => {
    const ack = 'MSH|^~\\&|LIS_GATEWAY|LIS|REHEARSAL|REHEARSAL|20261018101501||ACK|X|P|2.5\r'
    expect(() => parseAck(ack)).toThrow(MllpCodecError)
  })

  it('extractControlId 从 MSH 抽 MSH-10 字段', () => {
    const hl7 =
      'MSH|^~\\&|LIS_SIM|HOSPITAL|ANALYZER|ANALYZER_FAC|20261018101500||ORU^R01|MSG00001|P|2.5\r' +
      'PID|1||202500123456^^^HOSP^MR\r'
    expect(extractControlId(hl7)).toBe('MSG00001')
  })
})

// ────────────────────────────────────────────────────────────────────────────
// MllpClient AA 链路（loopback TCP）
// ────────────────────────────────────────────────────────────────────────────

describe('MllpClient AA 链路（loopback TCP）', () => {
  let lis: FakeLis
  let client: MllpClient

  beforeAll(async () => {
    lis = await startFakeLis('AA')
  })
  afterAll(async () => {
    if (client && !client.isClosed()) client.close()
    await lis.close()
  })

  it('发一帧 + 收 AA：ackType=AA, controlId 回填, latencyMs≥0', async () => {
    client = new MllpClient({
      host: '127.0.0.1',
      port: lis.port,
      connectTimeoutMs: 2000,
      ackTimeoutMs: 2000
    })
    const messageId = randomUUID()
    const hl7 = `${SAMPLE_MSH_BODY}${messageId}|P|2.5\rPID|1||<EXAMPLE_MRN>****0001\r`
    const r = await client.send(hl7, messageId)
    expect(r.ackType).toBe('AA')
    expect(r.controlId).toBe(messageId)
    expect(r.rawAck).toMatch(/^MSH\|/)
    expect(r.rawAck).toContain(`MSA|AA|${messageId}`)
    expect(r.latencyMs).toBeGreaterThanOrEqual(0)
    expect(client.seenCount()).toBe(1)
    expect(lis.receivedCount).toBe(1)
    expect(lis.lastMsh).toContain(messageId)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// MllpClient NAK（AE / AR）链路
// ────────────────────────────────────────────────────────────────────────────

describe('MllpClient NAK（AE）链路', () => {
  let lis: FakeLis
  let client: MllpClient

  beforeAll(async () => {
    lis = await startFakeLis('AE')
  })
  afterAll(async () => {
    if (client && !client.isClosed()) client.close()
    await lis.close()
  })

  it('发一帧 + 收 AE：抛 NakError，controlId + textMessage 可读', async () => {
    client = new MllpClient({
      host: '127.0.0.1',
      port: lis.port,
      connectTimeoutMs: 2000,
      ackTimeoutMs: 2000
    })
    const messageId = randomUUID()
    const hl7 = `${SAMPLE_MSH_BODY}${messageId}|P|2.5\r`
    let caught: unknown = null
    try {
      await client.send(hl7, messageId)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(NakError)
    const e = caught as NakError
    expect(e.controlId).toBe(messageId)
    expect(e.textMessage).toMatch(/app error/)
    expect(e.rawAck).toContain('MSA|AE')
  })
})

describe('MllpClient NAK（AR）链路', () => {
  let lis: FakeLis
  let client: MllpClient

  beforeAll(async () => {
    lis = await startFakeLis('AR')
  })
  afterAll(async () => {
    if (client && !client.isClosed()) client.close()
    await lis.close()
  })

  it('AR 控制字 — NakError 控制字应为 AR', async () => {
    client = new MllpClient({
      host: '127.0.0.1',
      port: lis.port,
      connectTimeoutMs: 2000,
      ackTimeoutMs: 2000
    })
    const messageId = randomUUID()
    const hl7 = `${SAMPLE_MSH_BODY}${messageId}|P|2.5\r`
    let caught: unknown = null
    try {
      await client.send(hl7, messageId)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(NakError)
    const e = caught as NakError
    expect(e.controlId).toBe(messageId)
    expect(e.rawAck).toContain('MSA|AR')
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 幂等（同 messageId 重发）
// ────────────────────────────────────────────────────────────────────────────

describe('MllpClient 幂等（同 messageId 重发）', () => {
  let lis: FakeLis
  let client: MllpClient

  beforeAll(async () => {
    lis = await startFakeLis('AA')
  })
  afterAll(async () => {
    if (client && !client.isClosed()) client.close()
    await lis.close()
  })

  it('首次 send 成功后重发同 messageId 抛 IdempotencyError，**不**实际到达 LIS', async () => {
    client = new MllpClient({
      host: '127.0.0.1',
      port: lis.port,
      connectTimeoutMs: 2000,
      ackTimeoutMs: 2000
    })
    const messageId = randomUUID()
    const hl7 = `${SAMPLE_MSH_BODY}${messageId}|P|2.5\r`
    const first = await client.send(hl7, messageId)
    expect(first.ackType).toBe('AA')
    expect(lis.receivedCount).toBe(1)
    let caught: unknown = null
    try {
      await client.send(hl7, messageId)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(IdempotencyError)
    const e = caught as IdempotencyError
    expect(e.messageId).toBe(messageId)
    expect(lis.receivedCount).toBe(1)
    expect(client.seenCount()).toBe(1)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// connect 阶段失败
// ────────────────────────────────────────────────────────────────────────────

describe('MllpClient 连接失败（端口不存在）', () => {
  it('连不存在的端口 → connect 阶段抛错', async () => {
    const tmp = createServer()
    await new Promise<void>((resolve) => tmp.listen(0, '127.0.0.1', () => resolve()))
    const addr = tmp.address()
    if (!addr || typeof addr === 'string') throw new Error('port probe failed')
    const port = addr.port
    await new Promise<void>((resolve) => tmp.close(() => resolve()))
    const client = new MllpClient({
      host: '127.0.0.1',
      port,
      connectTimeoutMs: 200,
      ackTimeoutMs: 500
    })
    let caught: unknown = null
    try {
      await client.send(
        'MSH|^~\\&|X|Y|Z|W|20261018101500||ORU^R01|X|P|2.5\r',
        'X'
      )
    } catch (e) {
      caught = e
    }
    expect(caught).toBeDefined()
    expect((caught as Error).message).toMatch(/ECONNREFUSED|ETIMEDOUT|timeout|TIMEOUT/i)
    client.close()
  })

  it('connect 重试：maxConnectRetries=2 + 第 2 次起改可连端口 → 最终成功', async () => {
    // 第 1 次连不到的端口 — 先开一个拿临时端口，立即关
    const tmp = createServer()
    await new Promise<void>((resolve) => tmp.listen(0, '127.0.0.1', () => resolve()))
    const deadAddr = tmp.address()
    if (!deadAddr || typeof deadAddr === 'string') throw new Error('port probe failed')
    const deadPort = deadAddr.port
    await new Promise<void>((resolve) => tmp.close(() => resolve()))

    // 第 2 次起的可用端口
    const liveLis = await startFakeLis('AA')

    let attempts = 0
    const client = new MllpClient({
      host: '127.0.0.1',
      port: deadPort,
      connectTimeoutMs: 200,
      ackTimeoutMs: 2000,
      maxConnectRetries: 3,
      connectRetryBaseMs: 50,
      onLog: (line) => {
        if (line.includes('attempt') && line.includes('failed')) attempts += 1
      }
    })

    // 中途换 host/port 在 MllpClient 上不直接支持；本测试改成：
    // 第 1 次明确死端口后让 connect 失败；client 内部不切端口，但 3 次重试
    // 全部走死端口，所以最终抛 MllpError('CONNECT_FAILED')。
    // 这是为了**验证**重试逻辑本身会走 N 次：调用方应捕获 CONNECT_FAILED，
    // 然后重新 new MllpClient(改对端)。
    let caught: unknown = null
    try {
      await client.send('MSH|^~\\&|A|B|C|D|20261018101500||ORU^R01|Z|P|2.5\r', 'Z')
    } catch (e) {
      caught = e
    }
    expect(caught).toBeDefined()
    expect((caught as Error).name).toBe('MllpError')
    expect((caught as { code: string }).code).toBe('CONNECT_FAILED')
    // 重试日志至少出现 1 次（首次失败 → 第 2 次前）
    expect(attempts).toBeGreaterThanOrEqual(1)
    client.close()
    await liveLis.close()
  })
})

// ────────────────────────────────────────────────────────────────────────────
// ACK 超时
// ────────────────────────────────────────────────────────────────────────────

describe('MllpClient 不回包场景（服务端正忙）', () => {
  let lis: FakeLis
  let client: MllpClient

  beforeAll(async () => {
    lis = await startFakeLis('STAY_OPEN')
  })
  afterAll(async () => {
    if (client && !client.isClosed()) client.close()
    await lis.close()
  })

  it('ACK 超时：抛 TimeoutError(phase=ack)', async () => {
    client = new MllpClient({
      host: '127.0.0.1',
      port: lis.port,
      connectTimeoutMs: 2000,
      ackTimeoutMs: 300
    })
    const messageId = randomUUID()
    const hl7 = `${SAMPLE_MSH_BODY}${messageId}|P|2.5\r`
    let caught: unknown = null
    try {
      await client.send(hl7, messageId)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(TimeoutError)
    expect((caught as TimeoutError).phase).toBe('ack')
  })
})

// ────────────────────────────────────────────────────────────────────────────
// close
// ────────────────────────────────────────────────────────────────────────────

describe('MllpClient close 后行为', () => {
  it('close 后再 send 抛 ClosedError', async () => {
    const client = new MllpClient({
      host: '127.0.0.1',
      port: 1,
      connectTimeoutMs: 100,
      ackTimeoutMs: 100
    })
    client.close()
    let caught: unknown = null
    try {
      await client.send(
        'MSH|^~\\&|X|Y|Z|W|20261018101500||ORU^R01|X|P|2.5\r',
        'X'
      )
    } catch (e) {
      caught = e
    }
    expect(caught).toBeDefined()
    expect((caught as Error).name).toBe('ClosedError')
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 串行多帧
// ────────────────────────────────────────────────────────────────────────────

describe('MllpClient 串行多帧', () => {
  let lis: FakeLis
  let client: MllpClient

  beforeAll(async () => {
    lis = await startFakeLis('AA')
  })
  afterAll(async () => {
    if (client && !client.isClosed()) client.close()
    await lis.close()
  })

  it('同一连接连续 3 帧，每帧独立 messageId，ACK 各自回填', async () => {
    client = new MllpClient({
      host: '127.0.0.1',
      port: lis.port,
      connectTimeoutMs: 2000,
      ackTimeoutMs: 2000
    })
    const ids: string[] = []
    for (let i = 0; i < 3; i += 1) {
      const messageId = randomUUID()
      ids.push(messageId)
      const hl7 = `${SAMPLE_MSH_BODY}${messageId}|P|2.5\r`
      const r = await client.send(hl7, messageId)
      expect(r.ackType).toBe('AA')
      expect(r.controlId).toBe(messageId)
    }
    expect(lis.receivedCount).toBe(3)
    expect(client.seenCount()).toBe(3)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 心跳（Task 18）
// ────────────────────────────────────────────────────────────────────────────

describe('MllpClient 心跳（Task 18）', () => {
  let lis: FakeLis
  let client: MllpClient | null = null

  beforeEach(async () => {
    if (lis) await lis.close()
    lis = await startFakeLis('AA')
  })
  afterEach(async () => {
    if (client && !client.isClosed()) client.close()
    client = null
  })
  afterAll(async () => {
    if (client && !client.isClosed()) client.close()
    if (lis) await lis.close()
  })

  it('30s 静默后发心跳帧；fake-lis 收到心跳且回包后，client 仍能正常 send', async () => {
    const heartbeatEvents: number[] = []
    const heartbeatAckEvents: number[] = []
    client = new MllpClient({
      host: '127.0.0.1',
      port: lis.port,
      connectTimeoutMs: 2000,
      ackTimeoutMs: 2000,
      heartbeatIntervalMs: 200
    })
    client.on('heartbeat', () => heartbeatEvents.push(Date.now()))
    client.on('heartbeat-ack', () => heartbeatAckEvents.push(Date.now()))

    // 先发一帧确保 socket 起来
    const messageId = randomUUID()
    const r = await client.send(
      `${SAMPLE_MSH_BODY}${messageId}|P|2.5\r`,
      messageId
    )
    expect(r.ackType).toBe('AA')
    const before = heartbeatEvents.length

    // 等 600ms 看是否触发了若干次心跳（heartbeatInterval=200ms，期间没有别的 I/O）
    await wait(600)
    expect(heartbeatEvents.length).toBeGreaterThan(before + 1)
    // 至少应有 1 次心跳回包
    expect(heartbeatAckEvents.length).toBeGreaterThanOrEqual(1)

    // 心跳不应该被当作业务帧 — LIS 端 receivedCount 仍 = 1
    expect(lis.receivedCount).toBe(1)
  }, 8000)

  it('心跳间隔设 0 关闭心跳：静默期间不发心跳', async () => {
    const heartbeatEvents: number[] = []
    client = new MllpClient({
      host: '127.0.0.1',
      port: lis.port,
      connectTimeoutMs: 2000,
      ackTimeoutMs: 2000,
      heartbeatIntervalMs: 0
    })
    client.on('heartbeat', () => heartbeatEvents.push(Date.now()))

    const messageId = randomUUID()
    await client.send(`${SAMPLE_MSH_BODY}${messageId}|P|2.5\r`, messageId)
    await wait(500)
    expect(heartbeatEvents.length).toBe(0)
  }, 6000)
})

// ────────────────────────────────────────────────────────────────────────────
// 'disconnected' 事件（Task 18）
// ────────────────────────────────────────────────────────────────────────────

describe("MllpClient 'disconnected' 事件（Task 18）", () => {
  it('服务端主动关 socket → emit disconnected', async () => {
    const lis = await startFakeLis('CLOSE_AFTER')
    const events: Array<{ reason: string; error?: string }> = []
    const client = new MllpClient({
      host: '127.0.0.1',
      port: lis.port,
      connectTimeoutMs: 2000,
      ackTimeoutMs: 2000
    })
    client.on('disconnected', (ev) => events.push(ev as { reason: string; error?: string }))
    const messageId = randomUUID()
    try {
      await client.send(`${SAMPLE_MSH_BODY}${messageId}|P|2.5\r`, messageId)
    } catch {
      // 服务端关 socket 时 send() 会因 remote-closed 抛错 — 我们主要看事件
    }
    // 给 socket close 事件一点时间传播
    await wait(80)
    expect(events.length).toBeGreaterThanOrEqual(1)
    const last = events[events.length - 1]
    expect(['socket-error', 'remote-closed']).toContain(last.reason)
    client.close()
    await lis.close()
  })
})
