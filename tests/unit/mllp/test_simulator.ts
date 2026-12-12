/**
 * Simulator 工厂测试（Task 9 + Task 19）
 *
 * 自包含：用 `net.createServer({port: 0})` 启本地 TCP server 模拟 LIS 网关，
 * 收到 MLLP 帧后按 `ackCode` 回一个对应 MSA 段。Simulator 通过真实的
 * MllpClient（Task 18）+ 真实 PubSub（getPubsub）跑完整闭环。
 *
 * 覆盖：
 *   - env 派生的可内省字段（host / port / timeoutMs / enabled）正确暴露
 *   - env 缺失时用默认 127.0.0.1:2575/5000ms/disabled
 *   - buildOmlO39TestFrame 输出含 MSH|PID|SPM|ORC|OBR 5 段
 *   - 启动后开启 1Hz 测试帧循环（测试用 100ms 间隔加速）
 *   - ≥2 帧到达 fake-LIS
 *   - stop 后不再产生帧、socket 已关闭
 *   - 同 Simulator 重复 start → console.warn + 状态保持 running
 *   - 收到 AE/AR → Simulator.nakCount += 1
 *   - 收到 AA → Simulator.ackCount += 1
 *   - 模块级单例门面（setSimulator/startSimulator/stopSimulator/statusSimulator）
 *   - enabled=false → 不发自动测试帧
 *   - 异常包络：statusSimulator(deviceId) 抛错 when 未注册
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createServer, type Server, type Socket } from 'node:net'
import { Buffer } from 'node:buffer'

import {
  Simulator,
  buildOmlO39TestFrame,
  setSimulator,
  startSimulator,
  stopSimulator,
  statusSimulator,
  listSimulatorDevices,
  removeSimulator,
  _resetSimulatorsForTest
} from '@/mllp/simulator.ts'
import { simulatorExtension } from '@/extensions/simulator/default/index.ts'
import { getPubsub } from '@/server/workflow-singleton.ts'
import { MLLP_END_FIRST, MLLP_END_SECOND, MLLP_START } from '@/pcap/mllp.ts'
import { encodeHeartbeat, encodeFrame } from '@/mllp/frameCodec.ts'
import { extractControlId } from '@/mllp/client.ts'
import type { AckCode } from '@/mllp/frameCodec.ts'
import type { MllpFrameEvent } from '@/mllp/simulator.ts'

interface FakeLis {
  server: Server
  port: number
  receivedCount: number
  ackCode: AckCode
  close: () => Promise<void>
}

async function startFakeLis(ackCode: AckCode = 'AA'): Promise<FakeLis> {
  const live = { receivedCount: 0, ackCode }
  const server = createServer((sock: Socket) => {
    let buf = Buffer.alloc(0)
    sock.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      while (true) {
        const startIdx = buf.indexOf(MLLP_START)
        if (startIdx < 0) {
          buf = Buffer.alloc(0)
          return
        }
        // 心跳帧跳过
        if (
          buf.length >= 10 &&
          buf.subarray(startIdx, startIdx + 10).equals(encodeHeartbeat())
        ) {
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
        live.receivedCount += 1
        const controlId = extractControlId(text) ?? 'unknown'
        const msa =
          live.ackCode === 'AA'
            ? `MSA|AA|${controlId}|OK\r`
            : live.ackCode === 'AE'
              ? `MSA|AE|${controlId}|app error\r`
              : `MSA|AR|${controlId}|rejected\r`
        const mshAck = `MSH|^~\\&|LIS_GATEWAY|LIS|REHEARSAL|REHEARSAL|20261018101501||ACK|${controlId}|P|2.5\r${msa}`
        try {
          sock.write(encodeFrame(mshAck))
        } catch {
          // ignore
        }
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
    get receivedCount() {
      return live.receivedCount
    },
    get ackCode() {
      return live.ackCode
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

const wait = (n: number): Promise<void> => new Promise((r) => setTimeout(r, n))

beforeEach(() => {
  _resetSimulatorsForTest()
})

afterEach(async () => {
  _resetSimulatorsForTest()
})

// ────────────────────────────────────────────────────────────────────────────
// env 派生的可内省字段
// ────────────────────────────────────────────────────────────────────────────

describe('Simulator env 派生字段（Task 19 内省契约）', () => {
  it('env 完整时 host/port/timeoutMs/enabled 正确反映', () => {
    const env = {
      LIS_HOST: '10.0.0.5',
      LIS_PORT: 2575,
      LIS_MLLP_TIMEOUT_MS: 1234,
      LIS_SIMULATOR_ENABLED: true
    }
    const c = simulatorExtension.createMllpClient(env)
    expect(c.host).toBe('10.0.0.5')
    expect(c.port).toBe(2575)
    expect(c.timeoutMs).toBe(1234)
    expect(c.enabled).toBe(true)
    expect(c.deviceId).toBe('unknown-device')
  })

  it('env 缺失时用默认值 127.0.0.1:2575/5000ms/disabled', () => {
    const c = simulatorExtension.createMllpClient({})
    expect(c.host).toBe('127.0.0.1')
    expect(c.port).toBe(2575)
    expect(c.timeoutMs).toBe(5000)
    expect(c.enabled).toBe(false)
  })

  it('env LIS_SIMULATOR_ENABLED="true"/"1" 字符串也判为 true', () => {
    const c1 = simulatorExtension.createMllpClient({ LIS_SIMULATOR_ENABLED: 'true' })
    const c2 = simulatorExtension.createMllpClient({ LIS_SIMULATOR_ENABLED: '1' })
    const c3 = simulatorExtension.createMllpClient({ LIS_SIMULATOR_ENABLED: 'off' })
    expect(c1.enabled).toBe(true)
    expect(c2.enabled).toBe(true)
    expect(c3.enabled).toBe(false)
  })

  it('env 缺失 deviceId 时回退到 "unknown-device"', () => {
    const c = simulatorExtension.createMllpClient({ LIS_HOST: 'x' })
    expect(c.deviceId).toBe('unknown-device')
  })

  it('env 不是对象抛 TypeError', () => {
    expect(() =>
      simulatorExtension.createMllpClient(null as unknown as Record<string, unknown>)
    ).toThrowError(/env must be object/)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// OML^O39 测试帧构造器
// ────────────────────────────────────────────────────────────────────────────

describe('buildOmlO39TestFrame', () => {
  it('输出 5 段（MSH/PID/SPM/ORC/OBR），OML^O39 触发，controlId 一致', () => {
    const f = buildOmlO39TestFrame({ controlId: 'T-001' })
    const lines = f.split('\r').filter(Boolean)
    expect(lines.length).toBe(5)
    expect(lines[0].startsWith('MSH|')).toBe(true)
    expect(lines[0]).toContain('OML^O39')
    expect(lines[0]).toContain('T-001')
    expect(extractControlId(f)).toBe('T-001')
    expect(lines.some((l) => l.startsWith('PID'))).toBe(true)
    expect(lines.some((l) => l.startsWith('SPM'))).toBe(true)
    expect(lines.some((l) => l.startsWith('ORC'))).toBe(true)
    expect(lines.some((l) => l.startsWith('OBR'))).toBe(true)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// 1Hz 测试帧循环 + ACK/NAK 计数
// ────────────────────────────────────────────────────────────────────────────

describe('Simulator 1Hz OML^O39 测试帧循环', () => {
  let lis: FakeLis
  let sim: Simulator

  beforeEach(async () => {
    lis = await startFakeLis('AA')
  })
  afterEach(async () => {
    if (sim && sim.getStatus() !== 'stopped') sim.stop()
    await lis.close()
  })

  it('enabled + 100ms 间隔：1.0s 内 fake-lis 收到 ≥6 帧（OML^O39）', async () => {
    sim = new Simulator({
      deviceId: 'dev-test-1',
      host: '127.0.0.1',
      port: lis.port,
      ackTimeoutMs: 2000,
      maxRetries: 1,
      retryBaseMs: 50,
      enabled: true,
      enableTestFrames: true,
      testFrameIntervalMs: 100
    })
    sim.start()
    // 等 1.0s — 100ms 间隔下应得 ~10 帧
    await wait(1000)
    const stats = sim.getStats()
    expect(stats.testFrameCount).toBeGreaterThanOrEqual(6)
    expect(lis.receivedCount).toBeGreaterThanOrEqual(6)
    // ackCount 应跟收到 AA 帧的次数一致
    expect(stats.ackCount).toBe(lis.receivedCount)
    sim.stop()
  }, 10000)

  it('fake-lis 返 AE：ackCount 不增，nakCount=receivedCount', async () => {
    await lis.close()
    lis = await startFakeLis('AE')
    sim = new Simulator({
      deviceId: 'dev-test-2',
      host: '127.0.0.1',
      port: lis.port,
      ackTimeoutMs: 2000,
      maxRetries: 1,
      retryBaseMs: 50,
      enabled: true,
      enableTestFrames: true,
      testFrameIntervalMs: 100
    })
    sim.start()
    await wait(700)
    const stats = sim.getStats()
    expect(lis.receivedCount).toBeGreaterThanOrEqual(3)
    expect(stats.nakCount).toBeGreaterThanOrEqual(3)
    expect(stats.ackCount).toBe(0)
    expect(stats.lastError).toMatch(/NAK|app error/)
    sim.stop()
  }, 10000)

  it('enabled=false：不发自动测试帧，receivedCount 仍 = 0', async () => {
    sim = new Simulator({
      deviceId: 'dev-test-3',
      host: '127.0.0.1',
      port: lis.port,
      ackTimeoutMs: 2000,
      maxRetries: 1,
      retryBaseMs: 50,
      enabled: false,
      enableTestFrames: true,
      testFrameIntervalMs: 50
    })
    sim.start()
    await wait(400)
    expect(lis.receivedCount).toBe(0)
    expect(sim.getStats().testFrameCount).toBe(0)
    sim.stop()
  }, 6000)

  it('stop() 后清 timer，receivedCount 停止增长', async () => {
    sim = new Simulator({
      deviceId: 'dev-test-4',
      host: '127.0.0.1',
      port: lis.port,
      ackTimeoutMs: 2000,
      maxRetries: 1,
      retryBaseMs: 50,
      enabled: true,
      enableTestFrames: true,
      testFrameIntervalMs: 80
    })
    sim.start()
    await wait(300)
    const before = lis.receivedCount
    expect(before).toBeGreaterThanOrEqual(2)
    sim.stop()
    expect(sim.getStatus()).toBe('stopped')
    const stoppedAt = sim.getStats().stoppedAt
    expect(stoppedAt).not.toBeNull()
    await wait(400)
    // stop 后不应再有新帧到达
    const delta = lis.receivedCount - before
    expect(delta).toBeLessThanOrEqual(1) // 容忍 stop 与 timer 清零间的边界
  }, 10000)
})

// ────────────────────────────────────────────────────────────────────────────
// 同 deviceId 重复 start → console.warn
// ────────────────────────────────────────────────────────────────────────────

describe('Simulator 重复 start 守卫', () => {
  it('同 deviceId 重复 start → console.warn + 状态保持 running 不重入', async () => {
    const lis = await startFakeLis('AA')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const sim = new Simulator({
        deviceId: 'dev-warn',
        host: '127.0.0.1',
        port: lis.port,
        ackTimeoutMs: 2000,
        maxRetries: 1,
        retryBaseMs: 50,
        enabled: false, // 不开自动帧
        enableTestFrames: false
      })
      sim.start()
      expect(sim.getStatus()).toBe('running')
      sim.start() // 第二次 — 触发 warn
      sim.start() // 第三次 — 也触发 warn
      expect(sim.getStatus()).toBe('running')
      const warnCount = warnSpy.mock.calls.filter((c) =>
        String(c[0]).includes('start ignored')
      ).length
      expect(warnCount).toBe(2)
      sim.stop()
    } finally {
      warnSpy.mockRestore()
      await lis.close()
    }
  })
})

// ────────────────────────────────────────────────────────────────────────────
// MLLP_FRAME PubSub 事件
// ────────────────────────────────────────────────────────────────────────────

describe('Simulator MLLP_FRAME PubSub 事件', () => {
  it('sendOnce 时 emit SEND/RECV 事件', async () => {
    const lis = await startFakeLis('AA')
    const pubsub = getPubsub()
    const events: MllpFrameEvent[] = []
    const handler = (e: MllpFrameEvent) => events.push(e)
    pubsub.on('MLLP_FRAME', handler)
    try {
      const sim = new Simulator({
        deviceId: 'dev-pubsub',
        host: '127.0.0.1',
        port: lis.port,
        ackTimeoutMs: 2000,
        maxRetries: 1,
        retryBaseMs: 50,
        enabled: false
      })
      sim.start()
      const r = await sim.sendOnce(
        `MSH|^~\\&|X|Y|Z|W|20261018101500||ORU^R01|EVT-1|P|2.5\r`,
        'EVT-1'
      )
      expect(r.ackType).toBe('AA')
      // 至少应有 1 个 SEND + 1 个 RECV
      const sends = events.filter((e) => e.direction === 'SEND')
      const recvs = events.filter((e) => e.direction === 'RECV')
      expect(sends.length).toBeGreaterThanOrEqual(1)
      expect(recvs.length).toBeGreaterThanOrEqual(1)
      const lastRecv = recvs[recvs.length - 1]
      expect(lastRecv.deviceId).toBe('dev-pubsub')
      expect(lastRecv.ack).toBe('AA')
      expect(lastRecv.messageId).toBe('EVT-1')
      sim.stop()
    } finally {
      pubsub.off('MLLP_FRAME', handler)
      await lis.close()
    }
  }, 10000)
})

// ────────────────────────────────────────────────────────────────────────────
// 模块级单例门面
// ────────────────────────────────────────────────────────────────────────────

describe('模块级单例门面（Task 19 暴露面）', () => {
  it('setSimulator → startSimulator → statusSimulator → stopSimulator', async () => {
    const lis = await startFakeLis('AA')
    try {
      const sim = new Simulator({
        deviceId: 'dev-facade',
        host: '127.0.0.1',
        port: lis.port,
        ackTimeoutMs: 2000,
        maxRetries: 1,
        retryBaseMs: 50,
        enabled: false
      })
      setSimulator('dev-facade', sim)
      expect(listSimulatorDevices()).toContain('dev-facade')
      const view = startSimulator('dev-facade')
      expect(view.state).toBe('running')
      expect(view.deviceId).toBe('dev-facade')
      expect(view.host).toBe('127.0.0.1')
      expect(view.port).toBe(lis.port)
      expect(view.ackCount).toBe(0)
      // 再发一帧
      await sim.sendOnce(
        'MSH|^~\\&|X|Y|Z|W|20261018101500||ORU^R01|FAC-1|P|2.5\r',
        'FAC-1'
      )
      const v2 = statusSimulator('dev-facade')
      expect(v2.ackCount).toBe(1)
      expect(v2.sentCount).toBe(1)
      stopSimulator('dev-facade')
      const v3 = statusSimulator('dev-facade')
      expect(v3.state).toBe('stopped')
    } finally {
      removeSimulator('dev-facade')
      await lis.close()
    }
  })

  it('startSimulator 抛错当 deviceId 未注册', () => {
    expect(() => startSimulator('ghost-device')).toThrowError(/no Simulator registered/)
  })

  it('statusSimulator 抛错当 deviceId 未注册', () => {
    expect(() => statusSimulator('ghost-device-2')).toThrowError(/no Simulator registered/)
  })

  it('stopSimulator 幂等（未注册也 OK）', () => {
    expect(() => stopSimulator('never-registered')).not.toThrow()
  })
})
