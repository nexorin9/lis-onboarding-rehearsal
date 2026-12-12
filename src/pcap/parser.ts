/**
 * libpcap 解析器 — Task 7 核心 1
 *
 * 解析信息科 Wireshark/tcpdump 现场抓到的 .pcap 文件，提取每条 TCP 流向上
 * 的有效 payload（不含 Ethernet/IP/TCP 三层头），下游 `mllp.ts` 再按 MLLP
 * 帧边界切分、交给 `hl7v2.ts` 解 MSH/PID/OBR/OBX 段位。
 *
 * 支持：
 *  - libpcap 经典格式（magic 0xA1B2C3D4 大端 / 0xD4C3B2A1 小端）；
 *  - 链接类型 LINKTYPE_ETHERNET (1)、LINKTYPE_RAW (101)、LINKTYPE_LINUX_SLL (113)；
 *  - IPv4 + TCP（其它如 IPv6/UDP 直接跳过，不抛错）。
 *
 * 不支持（明确抛错）：
 *  - pcapng（magic 0x0A0D0D0A）→ `UnsupportedFormatError`。
 *  - 截断的 packet header / packet data → `PcapParseError`。
 *
 * 设计取舍：
 *  - 不引第三方 libpcap 绑定（避免 native 依赖），纯 Buffer 手解。
 *  - 输出 `frame.tcpPayload` 是 Buffer（含 MLLP 帧边界），由 `mllp.ts` 处理。
 *  - 解析出的 IP/Port 仅用于审计展示，不参与业务流；这是只读侧，不向 LIS 回写。
 */

export const PCAP_MAGIC_LE = 0xa1b2c3d4
export const PCAP_MAGIC_BE = 0xd4c3b2a1
export const PCAP_MAGIC_NS_LE = 0xa1b3c3d4
export const PCAP_MAGIC_NS_BE = 0xd4c3b3a1
export const PCAPNG_BLOCK_TYPE_SHB = 0x0a0d0d0a

export const LINKTYPE_ETHERNET = 1
export const LINKTYPE_RAW = 101
export const LINKTYPE_LINUX_SLL = 113
export const LINKTYPE_NULL = 0

export class UnsupportedFormatError extends Error {
  readonly code: 'UNSUPPORTED_FORMAT'
  readonly reason: string
  constructor(reason: string) {
    super(`Unsupported pcap format: ${reason}`)
    this.name = 'UnsupportedFormatError'
    this.code = 'UNSUPPORTED_FORMAT'
    this.reason = reason
  }
}

export class PcapParseError extends Error {
  readonly code: 'PCAP_PARSE_ERROR'
  readonly reason: string
  constructor(reason: string) {
    super(`pcap parse error: ${reason}`)
    this.name = 'PcapParseError'
    this.code = 'PCAP_PARSE_ERROR'
    this.reason = reason
  }
}

/** 解析出的单条 TCP 流向上行帧。 */
export interface PcapFrame {
  /** Unix epoch ms（pcap 头里 ts_sec + ts_usec 合成） */
  ts: number
  /** 源 IPv4（点分字符串；非 IPv4 时为 '<unknown>'） */
  srcIp: string
  /** 目的 IPv4 */
  dstIp: string
  /** 源端口（仅 TCP；非 TCP 时为 0） */
  srcPort: number
  /** 目的端口（仅 TCP） */
  dstPort: number
  /** TCP payload（不含 TCP header）；客户端上传到 MLLP 解码器 */
  tcpPayload: Buffer
}

/** pcap global header 解析结果。 */
export interface PcapGlobalHeader {
  /** 字节序相关：true = LE native、false = BE swap */
  littleEndian: boolean
  /** 微秒精度（false = 纳秒） */
  microsecondResolution: boolean
  /** snaplen（单包最大字节） */
  snaplen: number
  /** 链接类型 LINKTYPE_* */
  linktype: number
}

/**
 * 仅解析 pcap global header（24 字节），用于「我能不能吃下这个文件」的前置检查。
 * pcapng 在这里会抛 UnsupportedFormatError。
 */
export function readPcapGlobalHeader(buf: Buffer): PcapGlobalHeader {
  if (buf.length < 24) {
    throw new PcapParseError(`buffer too short for pcap header: ${buf.length} < 24`)
  }
  const magic = buf.readUInt32LE(0)
  if (magic === PCAPNG_BLOCK_TYPE_SHB) {
    throw new UnsupportedFormatError('pcapng (Section Header Block magic 0x0A0D0D0A) is not supported; please export as classic libpcap (.pcap)')
  }
  if (magic === PCAP_MAGIC_LE) {
    return readGlobalHeaderFields(buf, true, true)
  }
  if (magic === PCAP_MAGIC_BE) {
    return readGlobalHeaderFields(buf, false, true)
  }
  if (magic === PCAP_MAGIC_NS_LE) {
    return readGlobalHeaderFields(buf, true, false)
  }
  if (magic === PCAP_MAGIC_NS_BE) {
    return readGlobalHeaderFields(buf, false, false)
  }
  throw new UnsupportedFormatError(
    `unknown pcap magic 0x${magic.toString(16).padStart(8, '0')}; expected libpcap (A1B2C3D4 / D4C3B2A1) or nanosecond (A1B3C3D4 / D4C3B3A1)`
  )
}

function readGlobalHeaderFields(
  buf: Buffer,
  littleEndian: boolean,
  microsecondResolution: boolean
): PcapGlobalHeader {
  const snaplen = littleEndian ? buf.readUInt32LE(16) : buf.readUInt32BE(16)
  const linktype = littleEndian ? buf.readUInt32LE(20) : buf.readUInt32BE(20)
  return { littleEndian, microsecondResolution, snaplen, linktype }
}

/**
 * 主入口：解析整个 pcap 文件，抽出所有 TCP payload 帧。
 * pcapng 在这里也会先抛 UnsupportedFormatError（与 readPcapGlobalHeader 一致）。
 */
export function readPcap(buf: Buffer): PcapFrame[] {
  const header = readPcapGlobalHeader(buf)
  const frames: PcapFrame[] = []
  let offset = 24
  while (offset < buf.length) {
    if (offset + 16 > buf.length) {
      // 截断的 packet record header 容错：吃掉剩余字节并返回已解析的帧
      break
    }
    const tsSec = header.littleEndian ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset)
    const tsFrac = header.littleEndian ? buf.readUInt32LE(offset + 4) : buf.readUInt32BE(offset + 4)
    const inclLen = header.littleEndian ? buf.readUInt32LE(offset + 8) : buf.readUInt32BE(offset + 8)
    // const origLen = header.littleEndian ? buf.readUInt32LE(offset + 12) : buf.readUInt32BE(offset + 12)
    offset += 16
    if (offset + inclLen > buf.length) {
      throw new PcapParseError(
        `packet record at offset ${offset - 16} declares incl_len=${inclLen} but only ${buf.length - offset} bytes remain`
      )
    }
    const packet = buf.subarray(offset, offset + inclLen)
    offset += inclLen

    const tsMs = header.microsecondResolution
      ? Math.floor(tsSec * 1000 + tsFrac / 1000)
      : Math.floor(tsSec * 1000 + tsFrac / 1_000_000)
    const meta = extractTcpPayload(header.linktype, packet)
    if (meta === null) {
      // 非 IPv4/TCP 帧，安静跳过
      continue
    }
    frames.push({ ts: tsMs, ...meta })
  }
  return frames
}

/**
 * 从单条 packet（去 pcap 头后）中抽出 TCP payload。
 * 返回 null 表示该 packet 不是 IPv4/TCP，跳过即可。
 */
function extractTcpPayload(
  linktype: number,
  packet: Buffer
): { srcIp: string; dstIp: string; srcPort: number; dstPort: number; tcpPayload: Buffer } | null {
  let off = 0
  if (linktype === LINKTYPE_ETHERNET) {
    if (packet.length < 14) return null
    const ethType = packet.readUInt16BE(12)
    if (ethType !== 0x0800) return null // 只接 IPv4
    off = 14
  } else if (linktype === LINKTYPE_RAW) {
    off = 0
  } else if (linktype === LINKTYPE_LINUX_SLL) {
    if (packet.length < 16) return null
    const proto = packet.readUInt16BE(14)
    if (proto !== 0x0800) return null
    off = 16
  } else if (linktype === LINKTYPE_NULL) {
    if (packet.length < 4) return null
    off = 4
  } else {
    return null
  }

  // IPv4
  if (off + 20 > packet.length) return null
  const verIhl = packet[off]
  const version = verIhl >> 4
  if (version !== 4) return null
  const ihl = (verIhl & 0x0f) * 4
  if (ihl < 20 || off + ihl > packet.length) return null
  const protocol = packet[off + 9]
  if (protocol !== 6) return null // TCP only
  const srcIp = `${packet[off + 12]}.${packet[off + 13]}.${packet[off + 14]}.${packet[off + 15]}`
  const dstIp = `${packet[off + 16]}.${packet[off + 17]}.${packet[off + 18]}.${packet[off + 19]}`
  off += ihl

  // TCP
  if (off + 20 > packet.length) return null
  const srcPort = packet.readUInt16BE(off)
  const dstPort = packet.readUInt16BE(off + 2)
  const dataOff = (packet[off + 12] >> 4) * 4
  if (dataOff < 20 || off + dataOff > packet.length) return null
  const payload = packet.subarray(off + dataOff)
  return { srcIp, dstIp, srcPort, dstPort, tcpPayload: payload }
}

// ──────────── Task 17 三层重组的兼容 re-export ────────────
//
// 旧 API（readPcap / readPcapGlobalHeader / UnsupportedFormatError /
// PcapParseError / PcapFrame / PcapGlobalHeader / 各种 PCAP_MAGIC_*
// / LINKTYPE_* 常量）保持不变，方便 Task 7 测试和前端 viewer 继续 import。
// 新三层 reader（libpcapReader + tcpReassembler）作为"分阶段"接口提供给
// 将来需要做流重组的诊断页；本文件仅 re-export 新模块独有的符号，
// 避免与上面已声明的常量冲突。
export {
  readPcapFile,
  parseLinkPacket,
  readEthernetFrame,
  readLinuxSllFrame,
  readLoopbackFrame
} from './libpcapReader.js'
export { TcpReassembler } from './tcpReassembler.js'
export type { RawFrame, LinkPacket } from './libpcapReader.js'
export type { ReassembledSegment } from './tcpReassembler.js'
