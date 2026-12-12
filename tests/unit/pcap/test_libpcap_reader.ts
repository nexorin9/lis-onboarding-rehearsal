/**
 * libpcap 三层 reader + TCP 流重组器测试（Task 17）
 *
 * 覆盖：
 *  - pcapng magic 0x0A0D0D0A 抛 UnsupportedFormatError；
 *  - 解析 tests/fixtures/sample-lis.pcap 至少得到 1 条 RawFrame；
 *  - 链路层分发：Ethernet 解析出 srcIp/dstIp/srcPort/dstPort 与 payload；
 *  - TCP 流重组：乱序输入与顺序输入产生的 payload 字节完全相等；
 *  - FIN/RST 触发 drain 排出已关闭流；flush 强制排出未关闭流；
 *  - 重复 seq（重传）取首次出现、忽略重复；
 *  - 完整链路：readPcapFile → parseLinkPacket → TcpReassembler → MLLP split。
 */
import { describe, it, expect, beforeAll } from 'vitest'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Buffer } from 'node:buffer'
import {
  readPcapFile,
  readPcapGlobalHeader,
  parseLinkPacket,
  UnsupportedFormatError,
  LINKTYPE_ETHERNET,
  type LinkPacket
} from '@/pcap/libpcapReader.ts'
import { TcpReassembler } from '@/pcap/tcpReassembler.ts'
import { splitMllpFrames } from '@/pcap/mllp.ts'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const FIXTURE_PATH = join(__dirname, 'fixtures', 'sample-lis.pcap')

/**
 * 生成 1 个 libpcap 文件，含 1 条 IPv4/TCP 帧，承载 1 个 MLLP 帧（HL7 ORU^R01）。
 * 与 test_pcap_parser.ts 的 buildSamplePcap 等价；这里独立生成保证两个测试互不依赖。
 */
function buildSamplePcap(): Buffer {
  const mshAscii =
    'MSH|^~\\&|LIS_SIM|HOSPITAL|ANALYZER|ANALYZER_FAC|20261018101500||ORU^R01|MSG00001|P|2.5\r'
  const pidPrefixAscii = 'PID|1||202500123456^^^HOSP^MR||'
  const pid5Gbk = Buffer.from([0xd5, 0xc5, 0x5e, 0xc8, 0xfd]) // 张^三 (GBK)
  const pidSuffixAscii = '||19800101|M\r'
  const obrAscii = 'OBR|1|ORD-001|FILL-001|CBC|||20261018100000\r'
  const obxAscii = [
    'OBX|1|NM|WBC||6.5|10^9/L|4.0-10.0|N|F\r',
    'OBX|2|NM|RBC||4.7|10^12/L|4.0-5.5|N|F\r',
    'OBX|3|NM|HGB||135|g/L|120-160|N|F\r',
    'OBX|4|NM|HCT||0.42|L/L|0.40-0.50|N|F\r',
    'OBX|5|NM|PLT||250|10^9/L|100-300|N|F\r'
  ].join('')
  const hl7Bytes = Buffer.concat([
    Buffer.from(mshAscii, 'binary'),
    Buffer.from(pidPrefixAscii, 'binary'),
    pid5Gbk,
    Buffer.from(pidSuffixAscii + obrAscii + obxAscii, 'binary')
  ])
  const mllp = Buffer.concat([Buffer.from([0x0b]), hl7Bytes, Buffer.from([0x1c, 0x0d])])

  const srcIp = [192, 168, 10, 50]
  const dstIp = [192, 168, 10, 100]
  const srcPort = 54321
  const dstPort = 6661
  const ipHeaderLen = 20
  const tcpHeaderLen = 20
  const totalIpLen = ipHeaderLen + tcpHeaderLen + mllp.length

  const ipBuf = Buffer.alloc(ipHeaderLen)
  ipBuf[0] = 0x45
  ipBuf.writeUInt16BE(totalIpLen, 2)
  ipBuf.writeUInt16BE(0x1234, 4)
  ipBuf.writeUInt16BE(0x4000, 6)
  ipBuf[8] = 64
  ipBuf[9] = 6
  ipBuf[12] = srcIp[0]
  ipBuf[13] = srcIp[1]
  ipBuf[14] = srcIp[2]
  ipBuf[15] = srcIp[3]
  ipBuf[16] = dstIp[0]
  ipBuf[17] = dstIp[1]
  ipBuf[18] = dstIp[2]
  ipBuf[19] = dstIp[3]

  const tcpBuf = Buffer.alloc(tcpHeaderLen)
  tcpBuf.writeUInt16BE(srcPort, 0)
  tcpBuf.writeUInt16BE(dstPort, 2)
  tcpBuf.writeUInt32BE(0x00000001, 4) // seq
  tcpBuf.writeUInt32BE(0x00000001, 8) // ack
  tcpBuf[12] = 0x50
  tcpBuf[13] = 0x18 // PSH+ACK
  tcpBuf.writeUInt16BE(0xffff, 14)

  const ethBuf = Buffer.alloc(14)
  ethBuf.fill(0xaa, 0, 6)
  ethBuf.fill(0xbb, 6, 12)
  ethBuf.writeUInt16BE(0x0800, 12)

  const packet = Buffer.concat([ethBuf, ipBuf, tcpBuf, mllp])

  const pcapHeader = Buffer.alloc(24)
  pcapHeader.writeUInt32LE(0xa1b2c3d4, 0)
  pcapHeader.writeUInt16LE(2, 4)
  pcapHeader.writeUInt16LE(4, 6)
  pcapHeader.writeInt32LE(0, 8)
  pcapHeader.writeUInt32LE(0, 12)
  pcapHeader.writeUInt32LE(65535, 16)
  pcapHeader.writeUInt32LE(LINKTYPE_ETHERNET, 20)

  const recordHeader = Buffer.alloc(16)
  recordHeader.writeUInt32LE(1731000000, 0)
  recordHeader.writeUInt32LE(0, 4)
  recordHeader.writeUInt32LE(packet.length, 8)
  recordHeader.writeUInt32LE(packet.length, 12)

  return Buffer.concat([pcapHeader, recordHeader, packet])
}

/**
 * 把 1 个应用层 payload 拆成 N 段，返回 (seq, payload) 数组。
 * 用于构造乱序 / 重传测试样例。
 */
function splitPayload(payload: Buffer, chunkSize: number): Array<{ seq: number; data: Buffer }> {
  const segs: Array<{ seq: number; data: Buffer }> = []
  let baseSeq = 0x00010000
  for (let off = 0; off < payload.length; off += chunkSize) {
    segs.push({ seq: baseSeq + off, data: payload.subarray(off, off + chunkSize) })
  }
  return segs
}

/** 构造 1 条 LinkPacket（带指定 seq + flags + payload） */
function mkLink(
  seq: number,
  data: Buffer,
  flags: number,
  ts: number,
  srcIp = '192.168.10.50',
  srcPort = 54321,
  dstIp = '192.168.10.100',
  dstPort = 6661
): LinkPacket {
  return { ts, srcIp, dstIp, srcPort, dstPort, tcpPayload: data, tcpFlags: flags, tcpSeq: seq }
}

describe('libpcap three-layer reader (Task 17)', () => {
  beforeAll(() => {
    const dir = dirname(FIXTURE_PATH)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    if (!existsSync(FIXTURE_PATH)) writeFileSync(FIXTURE_PATH, buildSamplePcap())
  })

  it('rejects pcapng magic 0x0A0D0D0A at global-header stage', () => {
    const pcapng = Buffer.alloc(24)
    pcapng.writeUInt32LE(0x0a0d0d0a, 0)
    expect(() => readPcapGlobalHeader(pcapng)).toThrow(UnsupportedFormatError)
  })

  it('rejects pcapng via readPcapFile at the same stage', () => {
    const pcapng = Buffer.alloc(48)
    pcapng.writeUInt32LE(0x0a0d0d0a, 0)
    expect(() => readPcapFile(pcapng)).toThrow(UnsupportedFormatError)
  })

  it('parses libpcap global header (LE, linktype Ethernet)', () => {
    const buf = readFileSync(FIXTURE_PATH)
    const header = readPcapGlobalHeader(buf)
    expect(header.littleEndian).toBe(true)
    expect(header.microsecondResolution).toBe(true)
    expect(header.linktype).toBe(LINKTYPE_ETHERNET)
    expect(header.snaplen).toBe(65535)
  })

  it('readPcapFile yields >= 1 RawFrame from sample-lis.pcap', () => {
    const buf = readFileSync(FIXTURE_PATH)
    const { header, frames } = readPcapFile(buf)
    expect(frames.length).toBeGreaterThanOrEqual(1)
    expect(header.linktype).toBe(LINKTYPE_ETHERNET)
    expect(frames[0].ts).toBeGreaterThan(0)
    expect(Buffer.isBuffer(frames[0].packetBuf)).toBe(true)
    expect(frames[0].packetBuf.length).toBeGreaterThan(0)
  })

  it('parseLinkPacket decodes Ethernet/IPv4/TCP and yields srcIp/dstIp/ports/seq/flags', () => {
    const buf = readFileSync(FIXTURE_PATH)
    const { frames } = readPcapFile(buf)
    const link = parseLinkPacket(frames[0])
    expect(link).not.toBeNull()
    expect(link!.srcIp).toBe('192.168.10.50')
    expect(link!.dstIp).toBe('192.168.10.100')
    expect(link!.srcPort).toBe(54321)
    expect(link!.dstPort).toBe(6661)
    expect(link!.tcpSeq).toBe(1)
    // PSH(0x08) | ACK(0x10) = 0x18
    expect(link!.tcpFlags & 0x18).toBe(0x18)
    expect(link!.tcpPayload.length).toBeGreaterThan(0)
    // payload 首字节是 MLLP VT (0x0B)
    expect(link!.tcpPayload[0]).toBe(0x0b)
  })

  it('full chain: readPcapFile → parseLinkPacket → splitMllpFrames decodes HL7 ORU^R01', () => {
    const buf = readFileSync(FIXTURE_PATH)
    const { frames } = readPcapFile(buf)
    const link = parseLinkPacket(frames[0])
    expect(link).not.toBeNull()
    const mllpFrames = splitMllpFrames(link!.tcpPayload)
    expect(mllpFrames.length).toBe(1)
    expect(mllpFrames[0].encoding).toBe('gb18030')
    expect(mllpFrames[0].text).toContain('张')
    expect(mllpFrames[0].text).toContain('ORU^R01')
  })
})

describe('TcpReassembler (Task 17)', () => {
  it('single-segment payload returns byte-equal after flush', () => {
    const payload = Buffer.from('hello-hl7-oru-r01')
    const r = new TcpReassembler()
    r.addFrame(mkLink(0x100, payload, 0x18, 1000))
    r.addFrame(mkLink(0x100 + payload.length, Buffer.alloc(0), 0x10, 1001)) // pure ACK
    const out = r.flush()
    expect(out.length).toBe(1)
    expect(out[0].streamKey).toBe('192.168.10.50:54321->192.168.10.100:6661')
    expect(out[0].payload.equals(payload)).toBe(true)
    expect(out[0].isEnd).toBe(false)
  })

  it('in-order multi-segment reassembly produces correct byte stream', () => {
    const payload = Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-abcdefghijklmnop')
    const segs = splitPayload(payload, 10)
    const r = new TcpReassembler()
    for (const s of segs) r.addFrame(mkLink(s.seq, s.data, 0x18, 2000))
    const out = r.flush()
    expect(out.length).toBe(1)
    expect(out[0].payload.length).toBe(payload.length)
    expect(out[0].payload.equals(payload)).toBe(true)
  })

  it('out-of-order multi-segment reassembly byte-equal to in-order', () => {
    const payload = Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-abcdefghijklmnop')
    const segs = splitPayload(payload, 7)
    // 打乱顺序
    const shuffled = [...segs].reverse()
    const r = new TcpReassembler()
    for (const s of shuffled) r.addFrame(mkLink(s.seq, s.data, 0x18, 3000))
    const out = r.flush()
    expect(out.length).toBe(1)
    expect(out[0].payload.length).toBe(payload.length)
    expect(out[0].payload.equals(payload)).toBe(true)
  })

  it('FIN (0x01) triggers drain to release the closed stream', () => {
    const payload = Buffer.from('FIN-closed-stream-payload-data')
    const r = new TcpReassembler()
    r.addFrame(mkLink(0x200, payload, 0x18, 4000))
    expect(r.activeStreamCount).toBe(1)
    // FIN 包：seq = last_seq + payload_len（无 payload）
    r.addFrame(mkLink(0x200 + payload.length, Buffer.alloc(0), 0x11 | 0x01, 4001))
    const drained = r.drain()
    expect(drained.length).toBe(1)
    expect(drained[0].isEnd).toBe(true)
    expect(drained[0].payload.equals(payload)).toBe(true)
    // 已排空
    expect(r.activeStreamCount).toBe(0)
    // 再 drain 空
    expect(r.drain().length).toBe(0)
  })

  it('RST (0x04) also triggers drain to release the stream', () => {
    const r = new TcpReassembler()
    r.addFrame(mkLink(0x300, Buffer.from('RST-closed-payload'), 0x18, 5000))
    r.addFrame(mkLink(0x300 + 19, Buffer.alloc(0), 0x04, 5001))
    const drained = r.drain()
    expect(drained.length).toBe(1)
    expect(drained[0].isEnd).toBe(true)
  })

  it('duplicate seq (retransmission) keeps the first segment, ignores the second', () => {
    const r = new TcpReassembler()
    r.addFrame(mkLink(0x400, Buffer.from('segment-A'), 0x18, 6000))
    r.addFrame(mkLink(0x400, Buffer.from('segment-A'), 0x18, 6001)) // retransmit
    const out = r.flush()
    expect(out.length).toBe(1)
    expect(out[0].payload.length).toBe('segment-A'.length)
    expect(out[0].payload.toString('utf8')).toBe('segment-A')
  })

  it('empty ACK-only frames are ignored and do not create streams', () => {
    const r = new TcpReassembler()
    r.addFrame(mkLink(0x500, Buffer.alloc(0), 0x10, 7000)) // pure ACK
    expect(r.activeStreamCount).toBe(0)
    expect(r.flush().length).toBe(0)
  })

  it('SYN (0x02) flag marks isStart=true on the reassembled segment', () => {
    const r = new TcpReassembler()
    r.addFrame(mkLink(0x600, Buffer.from('SYN+data'), 0x02 | 0x18, 8000))
    const out = r.flush()
    expect(out.length).toBe(1)
    expect(out[0].isStart).toBe(true)
    expect(out[0].isEnd).toBe(false)
  })

  it('streamKey is stable across multiple flows', () => {
    const r = new TcpReassembler()
    r.addFrame(mkLink(0x700, Buffer.from('flow-A'), 0x18, 9000))
    r.addFrame(
      mkLink(0x700, Buffer.from('flow-B'), 0x18, 9001, '10.0.0.1', 1111, '10.0.0.2', 2222)
    )
    expect(r.activeStreamCount).toBe(2)
    const out = r.flush()
    expect(out.length).toBe(2)
    const keys = out.map((s) => s.streamKey).sort()
    expect(keys).toEqual([
      '10.0.0.1:1111->10.0.0.2:2222',
      '192.168.10.50:54321->192.168.10.100:6661'
    ])
  })
})
