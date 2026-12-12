/**
 * pcap / MLLP / HL7 v2 解析器测试（Task 7）
 *
 * 自包含：beforeAll 会在 tests/fixtures/sample-lis.pcap 写入一份合法
 * libpcap 文件（含 1 条 IPv4/TCP 帧，承载 GB18030 编码的 HL7 v2 ORU^R01，
 * 含 PID + OBR + 5 条 OBX），后续 test 用它走完整 pcap → MLLP → HL7 链路。
 *
 * 不引外部 pcap 库；纯 Buffer 手解 + 文本断言。
 */
import { describe, it, expect, beforeAll } from 'vitest'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Buffer } from 'node:buffer'
import {
  readPcap,
  readPcapGlobalHeader,
  UnsupportedFormatError,
  LINKTYPE_ETHERNET
} from '@/pcap/parser.ts'
import { splitMllpFrames } from '@/pcap/mllp.ts'
import {
  parseSegments,
  extractObxFields,
  desensitizePatientIdentifiers,
  desensitizePid3,
  desensitizePid5
} from '@/pcap/hl7v2.ts'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const FIXTURE_PATH = join(__dirname, 'fixtures', 'sample-lis.pcap')

/**
 * 生成 1 个 libpcap 文件，含 1 条 IPv4/TCP 帧，
 * 承载 1 个 MLLP 帧，HL7 v2 ORU^R01 包含 PID + OBR + 5 OBX。
 * PID-5 用 GB18030 编码的中文「张^三」，验证 GBK 解码。
 *
 * 注：Node `Buffer.from(str, 'gb18030')` 不支持，所以含中文的段位手动用
 * GBK 字节拼接（张=0xD5C5、^=0x5E、三=0xC8FD）。GBK 是 GB18030 子集，
 * TextDecoder('gb18030', { fatal: true }) 能正常解码回原字符。
 */
function buildSamplePcap(): Buffer {
  // ASCII 部分：先建好 MSH / PID 前缀 / PID 后缀 / OBR / OBX 段
  const mshAscii =
    'MSH|^~\\&|LIS_SIM|HOSPITAL|ANALYZER|ANALYZER_FAC|20261018101500||ORU^R01|MSG00001|P|2.5\r'
  const pidPrefixAscii = 'PID|1||202500123456^^^HOSP^MR||'
  // PID-5 的 GBK 字节：张=0xD5C5, ^=0x5E, 三=0xC8FD
  const pid5Gbk = Buffer.from([0xd5, 0xc5, 0x5e, 0xc8, 0xfd])
  const pidSuffixAscii = '||19800101|M\r'
  const obrAscii = 'OBR|1|ORD-001|FILL-001|CBC|||20261018100000\r'
  const obxAscii = [
    'OBX|1|NM|WBC||6.5|10^9/L|4.0-10.0|N|F\r',
    'OBX|2|NM|RBC||4.7|10^12/L|4.0-5.5|N|F\r',
    'OBX|3|NM|HGB||135|g/L|120-160|N|F\r',
    'OBX|4|NM|HCT||0.42|L/L|0.40-0.50|N|F\r',
    'OBX|5|NM|PLT||250|10^9/L|100-300|N|F\r'
  ].join('')
  // 拼出 HL7 字节流（GBK 多字节 + ASCII 单字节）
  const hl7Bytes = Buffer.concat([
    Buffer.from(mshAscii, 'binary'),
    Buffer.from(pidPrefixAscii, 'binary'),
    pid5Gbk,
    Buffer.from(pidSuffixAscii + obrAscii + obxAscii, 'binary')
  ])
  const mllp = Buffer.concat([
    Buffer.from([0x0b]),
    hl7Bytes,
    Buffer.from([0x1c, 0x0d])
  ])

  // ---- IPv4 + TCP + Ethernet 帧 ----
  const srcIp = [192, 168, 10, 50]
  const dstIp = [192, 168, 10, 100]
  const srcPort = 54321
  const dstPort = 6661
  const ipHeaderLen = 20
  const tcpHeaderLen = 20
  const totalIpLen = ipHeaderLen + tcpHeaderLen + mllp.length

  // IPv4 header
  const ipBuf = Buffer.alloc(ipHeaderLen)
  ipBuf[0] = 0x45 // version 4, IHL 5
  ipBuf[1] = 0x00
  ipBuf.writeUInt16BE(totalIpLen, 2)
  ipBuf.writeUInt16BE(0x1234, 4)
  ipBuf.writeUInt16BE(0x4000, 6)
  ipBuf[8] = 64
  ipBuf[9] = 6 // TCP
  ipBuf.writeUInt16BE(0, 10) // checksum (留 0，测试不验证)
  ipBuf[12] = srcIp[0]
  ipBuf[13] = srcIp[1]
  ipBuf[14] = srcIp[2]
  ipBuf[15] = srcIp[3]
  ipBuf[16] = dstIp[0]
  ipBuf[17] = dstIp[1]
  ipBuf[18] = dstIp[2]
  ipBuf[19] = dstIp[3]

  // TCP header
  const tcpBuf = Buffer.alloc(tcpHeaderLen)
  tcpBuf.writeUInt16BE(srcPort, 0)
  tcpBuf.writeUInt16BE(dstPort, 2)
  tcpBuf.writeUInt32BE(0x00000001, 4) // seq
  tcpBuf.writeUInt32BE(0x00000001, 8) // ack
  tcpBuf[12] = 0x50 // data offset 5
  tcpBuf[13] = 0x18 // PSH+ACK
  tcpBuf.writeUInt16BE(0xffff, 14) // window
  tcpBuf.writeUInt16BE(0, 16) // checksum
  tcpBuf.writeUInt16BE(0, 18) // urgent

  // Ethernet (14 bytes)
  const ethBuf = Buffer.alloc(14)
  ethBuf.fill(0xaa, 0, 6)
  ethBuf.fill(0xbb, 6, 12)
  ethBuf.writeUInt16BE(0x0800, 12)

  const packet = Buffer.concat([ethBuf, ipBuf, tcpBuf, mllp])

  // pcap global header (24 bytes) - LE
  const pcapHeader = Buffer.alloc(24)
  pcapHeader.writeUInt32LE(0xa1b2c3d4, 0)
  pcapHeader.writeUInt16LE(2, 4)
  pcapHeader.writeUInt16LE(4, 6)
  pcapHeader.writeInt32LE(0, 8)
  pcapHeader.writeUInt32LE(0, 12)
  pcapHeader.writeUInt32LE(65535, 16)
  pcapHeader.writeUInt32LE(LINKTYPE_ETHERNET, 20)

  // pcap record header (16 bytes)
  const recordHeader = Buffer.alloc(16)
  recordHeader.writeUInt32LE(1731000000, 0)
  recordHeader.writeUInt32LE(0, 4)
  recordHeader.writeUInt32LE(packet.length, 8)
  recordHeader.writeUInt32LE(packet.length, 12)

  return Buffer.concat([pcapHeader, recordHeader, packet])
}

describe('pcap / MLLP / HL7 v2 parser (Task 7)', () => {
  beforeAll(() => {
    const dir = dirname(FIXTURE_PATH)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(FIXTURE_PATH, buildSamplePcap())
  })

  it('rejects pcapng magic 0x0A0D0D0A', () => {
    const pcapng = Buffer.alloc(24)
    pcapng.writeUInt32LE(0x0a0d0d0a, 0)
    expect(() => readPcapGlobalHeader(pcapng)).toThrow(UnsupportedFormatError)
  })

  it('parses libpcap global header (LE, linktype Ethernet)', () => {
    const buf = readFileSync(FIXTURE_PATH)
    const header = readPcapGlobalHeader(buf)
    expect(header.littleEndian).toBe(true)
    expect(header.microsecondResolution).toBe(true)
    expect(header.linktype).toBe(LINKTYPE_ETHERNET)
  })

  it('extracts TCP payload and IP/port metadata from sample pcap', () => {
    const buf = readFileSync(FIXTURE_PATH)
    const frames = readPcap(buf)
    expect(frames.length).toBe(1)
    expect(frames[0].srcIp).toBe('192.168.10.50')
    expect(frames[0].dstIp).toBe('192.168.10.100')
    expect(frames[0].srcPort).toBe(54321)
    expect(frames[0].dstPort).toBe(6661)
    expect(frames[0].tcpPayload.length).toBeGreaterThan(0)
  })

  it('splits MLLP frame from TCP payload and decodes GB18030', () => {
    const buf = readFileSync(FIXTURE_PATH)
    const frames = readPcap(buf)
    const mllpFrames = splitMllpFrames(frames[0].tcpPayload)
    expect(mllpFrames.length).toBe(1)
    expect(mllpFrames[0].encoding).toBe('gb18030')
    // PID-5 里的「张」必须能正确解码回来（多字节 GBK 字符）
    expect(mllpFrames[0].text).toContain('张')
  })

  it('parses HL7 v2 segments: MSH + PID + OBR + 5 OBX', () => {
    const buf = readFileSync(FIXTURE_PATH)
    const frames = readPcap(buf)
    const mllpFrames = splitMllpFrames(frames[0].tcpPayload)
    const msg = parseSegments(mllpFrames[0].text)
    const obx = extractObxFields(msg)
    expect(obx.length).toBeGreaterThanOrEqual(5)
    expect(obx[0].setId).toBe('1')
    expect(obx[0].valueType).toBe('NM')
    expect(obx[0].observationValue).toBe('6.5')
    expect(obx[4].observationValue).toBe('250')
    // MSH 段存在且 encodingChars 是 ^~\&
    expect(msg.encodingChars).toBe('^~\\&')
  })

  it('desensitizes PID-3 (first 6 + **** + last 4 of full identifier list) and PID-5 (surname + **)', () => {
    const buf = readFileSync(FIXTURE_PATH)
    const frames = readPcap(buf)
    const mllpFrames = splitMllpFrames(frames[0].tcpPayload)
    const msg = parseSegments(mllpFrames[0].text)
    const desensitized = desensitizePatientIdentifiers(msg)
    const pid = desensitized.byType.get('PID')![0]
    // PID-3 = '202500123456^^^HOSP^MR' (22 chars) → first 6 '202500' + '****' + last 4 'P^MR'
    expect(pid.fields[3]).toBe('202500****P^MR')
    // PID-5 = '张^三' (3 chars) → '张' + 2 个 '*'
    expect(pid.fields[5]).toBe('张**')
  })

  it('handles PID desensitization edge cases', () => {
    expect(desensitizePid3('')).toBe('****')
    expect(desensitizePid3('123')).toBe('****') // < 11
    expect(desensitizePid3('12345678901')).toBe('123456****8901') // 11 chars
    expect(desensitizePid3('202500123456')).toBe('202500****3456') // 12 chars
    expect(desensitizePid5('')).toBe('****')
    expect(desensitizePid5('张')).toBe('张')
    expect(desensitizePid5('张^三')).toBe('张**')
  })
})
