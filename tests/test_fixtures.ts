/**
 * tests/test_fixtures.ts — Task 32
 *
 * 验证 6 个 fixture 文件（sample-lis.pcap / ack-reply.json / hl7-msh.json /
 * ack-frame.hex / nak-frame.hex / device-registration.json）满足：
 *
 *   1. 全部存在且非空
 *   2. pcap 可被 `libpcapReader` 真实解析，3 个 packet records 都被识别
 *   3. MLLP 帧在 ack-frame.hex / nak-frame.hex 中能 round-trip 过 `frameCodec`
 *      并抽出正确的 ackType
 *   4. ack-reply.json / hl7-msh.json / device-registration.json 字段齐全
 *
 * 不依赖任何外部网络/真实 LIS；与 generate.ts 是 1:1 关系（生成 → 验证）。
 */

import { describe, it, expect, beforeAll } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { readPcapFile, parseLinkPacket } from '@/pcap/libpcapReader.ts'
import {
  decodeFrame,
  encodeFrame,
  MLLP_START,
  MLLP_END_FIRST,
  MLLP_END_SECOND,
} from '@/mllp/frameCodec.ts'

const FIX_DIR = join(process.cwd(), 'tests', 'fixtures')
const pcapPath = join(FIX_DIR, 'sample-lis.pcap')
const ackReplyPath = join(FIX_DIR, 'ack-reply.json')
const hl7MshPath = join(FIX_DIR, 'hl7-msh.json')
const ackHexPath = join(FIX_DIR, 'ack-frame.hex')
const nakHexPath = join(FIX_DIR, 'nak-frame.hex')
const devRegPath = join(FIX_DIR, 'device-registration.json')

interface AckReplyShape {
  deviceId: string
  stepId: string
  replyText: string
  submittedAt: string
  submittedBy: string
}
interface DeviceRegShape {
  deviceId: string
  vendor: string
  contact: string
  targetLis: string
  protocol: string
  encoding: string
  transport: { srcHost: string; dstHost: string; dstPort: number }
  submittedAt: string
  submittedBy: string
}
interface Hl7MshShape {
  msh: { raw: string; messageType: string; messageControlId: string; versionId: string }
  pid: { raw: string; patientId: string; patientName: string }
  obr: Array<{ raw: string; testCode: string }>
  obx: Array<{ raw: string; valueType: string; testCode: string; value: string }>
}

describe('fixtures · 6 个文件存在', () => {
  it('sample-lis.pcap 存在且 ≥ 100 bytes', () => {
    expect(existsSync(pcapPath)).toBe(true)
    expect(readFileSync(pcapPath).length).toBeGreaterThanOrEqual(100)
  })
  it('ack-reply.json 存在且 ≥ 30 bytes', () => {
    expect(existsSync(ackReplyPath)).toBe(true)
    expect(readFileSync(ackReplyPath).length).toBeGreaterThanOrEqual(30)
  })
  it('hl7-msh.json 存在且 ≥ 30 bytes', () => {
    expect(existsSync(hl7MshPath)).toBe(true)
    expect(readFileSync(hl7MshPath).length).toBeGreaterThanOrEqual(30)
  })
  it('ack-frame.hex 存在且 ≥ 6 hex chars', () => {
    expect(existsSync(ackHexPath)).toBe(true)
    const text = readFileSync(ackHexPath, 'utf-8').trim()
    expect(text.length).toBeGreaterThanOrEqual(6)
    expect(/^[0-9a-fA-F]+$/.test(text)).toBe(true)
  })
  it('nak-frame.hex 存在且 ≥ 6 hex chars', () => {
    expect(existsSync(nakHexPath)).toBe(true)
    const text = readFileSync(nakHexPath, 'utf-8').trim()
    expect(text.length).toBeGreaterThanOrEqual(6)
    expect(/^[0-9a-fA-F]+$/.test(text)).toBe(true)
  })
  it('device-registration.json 存在且 ≥ 30 bytes', () => {
    expect(existsSync(devRegPath)).toBe(true)
    expect(readFileSync(devRegPath).length).toBeGreaterThanOrEqual(30)
  })
})

describe('fixtures · sample-lis.pcap 可被真实 libpcapReader 解析', () => {
  it('global header: LE magic + linktype=1 (Ethernet)', () => {
    const buf = readFileSync(pcapPath)
    const { header } = readPcapFile(buf)
    expect(header.littleEndian).toBe(true)
    expect(header.linktype).toBe(1)
  })

  it('解析出 3 个 packet records，全部 IPv4+TCP+MLLP 帧', () => {
    const buf = readFileSync(pcapPath)
    const { frames } = readPcapFile(buf)
    expect(frames).toHaveLength(3)

    let mllpPayloads = 0
    for (const f of frames) {
      const lp = parseLinkPacket(f)
      expect(lp).not.toBeNull()
      expect(lp!.srcIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/)
      expect(lp!.dstIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/)
      // TCP payload 至少含 1 个 MLLP VT 起头
      if (lp!.tcpPayload.length > 0 && lp!.tcpPayload[0] === MLLP_START) {
        mllpPayloads++
      }
    }
    expect(mllpPayloads).toBeGreaterThanOrEqual(2)
  })
})

describe('fixtures · ack-frame.hex / nak-frame.hex 可 round-trip frameCodec', () => {
  it('ack-frame.hex: 首字节 VT, 末字节 CR, 含 MSA|AA', () => {
    const hex = readFileSync(ackHexPath, 'utf-8').trim()
    const buf = Buffer.from(hex, 'hex')
    expect(buf[0]).toBe(MLLP_START)
    expect(buf[buf.length - 2]).toBe(MLLP_END_FIRST)
    expect(buf[buf.length - 1]).toBe(MLLP_END_SECOND)
    const decoded = decodeFrame(buf)
    expect(decoded.payload).toContain('MSA|AA')
    expect(decoded.ackType).toBe('AA')
  })

  it('nak-frame.hex: 首字节 VT, 末字节 CR, 含 MSA|AE + 错误文本', () => {
    const hex = readFileSync(nakHexPath, 'utf-8').trim()
    const buf = Buffer.from(hex, 'hex')
    expect(buf[0]).toBe(MLLP_START)
    expect(buf[buf.length - 2]).toBe(MLLP_END_FIRST)
    expect(buf[buf.length - 1]).toBe(MLLP_END_SECOND)
    const decoded = decodeFrame(buf)
    expect(decoded.payload).toContain('MSA|AE')
    expect(decoded.ackType).toBe('AE')
    expect(decoded.textMessage).toBeTruthy()
  })

  it('encodeFrame ↔ decodeFrame 互逆（ACK 帧 payload 不变）', () => {
    const hex = readFileSync(ackHexPath, 'utf-8').trim()
    const original = Buffer.from(hex, 'hex')
    const decoded = decodeFrame(original)
    const encoded = encodeFrame(decoded.payload)
    expect(encoded.equals(original)).toBe(true)
  })
})

describe('fixtures · JSON 字段形状', () => {
  it('ack-reply.json 字段齐全', () => {
    const data = JSON.parse(readFileSync(ackReplyPath, 'utf-8')) as AckReplyShape
    expect(data.deviceId).toBeTruthy()
    expect(data.stepId).toBe('study-reply')
    expect(data.replyText).toContain('MLLP')
    expect(data.submittedAt).toMatch(/^\d{4}-\d{2}-\d{2}/)
    expect(data.submittedBy).toBeTruthy()
  })

  it('hl7-msh.json 含 MSH/PID/OBR/OBX + 至少 1 条 OBX', () => {
    const data = JSON.parse(readFileSync(hl7MshPath, 'utf-8')) as Hl7MshShape
    expect(data.msh.messageType).toBe('ORU^R01')
    expect(data.msh.versionId).toBe('2.5.1')
    expect(data.msh.messageControlId).toBeTruthy()
    expect(data.pid.patientId).toBeTruthy()
    expect(data.obr.length).toBeGreaterThanOrEqual(1)
    expect(data.obx.length).toBeGreaterThanOrEqual(1)
  })

  it('device-registration.json 字段齐全 + transport.dstPort 是 number', () => {
    const data = JSON.parse(readFileSync(devRegPath, 'utf-8')) as DeviceRegShape
    expect(data.deviceId).toBe('demo-device')
    expect(data.vendor).toBeTruthy()
    expect(data.targetLis).toBeTruthy()
    expect(data.protocol).toBe('MLLP')
    expect(data.encoding).toBe('GB18030')
    expect(typeof data.transport.dstPort).toBe('number')
    expect(data.transport.dstPort).toBeGreaterThan(0)
  })
})
