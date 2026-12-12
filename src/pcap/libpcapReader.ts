/**
 * libpcap 二进制 frame reader — Task 17
 *
 * 把 Task 7 的 `parser.ts`（monolithic: pcap 头 + Ethernet/IPv4/TCP 一锅烩）
 * 拆成清晰的三层：
 *
 *   1. **libpcap 字节流读**：本文件 `readPcapFile()` 读 magic + global header
 *      + 每条 packet record，输出 `RawFrame[]`（仅含 ts/linkType/packetBuf
 *      三元组，不解读链路层）。
 *   2. **链路层解帧**：`readEthernetFrame` / `readLinuxSllFrame`
 *      / `readLoopbackFrame` 三种，按 `linktype` 数字分发，输出
 *      `LinkPacket { srcIp, dstIp, srcPort, dstPort, tcpPayload, tcpFlags }`。
 *   3. **TCP 流重组**：见 `tcpReassembler.ts`，按 4-tuple + seq 累积，输出
 *      完整的应用层 payload Buffer。
 *
 * 拆分原因：现场信息科会从不同抓包环境拿 pcap（eth0 Linux sll、wlan0
 * macOS、loopback 调试），单函数内 if-else 链难测；现在每层独立可单测。
 *
 * 仍只支持 IPv4 + TCP（其它链路层/UDP 静默跳过），与 Task 7 一致。
 * pcapng magic 0x0A0D0D0A 在 global header 阶段就抛 UnsupportedFormatError。
 */

import { Buffer } from 'node:buffer'

// ──────────── pcap magic / linktype 常量 ────────────

export const PCAP_MAGIC_LE = 0xa1b2c3d4
export const PCAP_MAGIC_BE = 0xd4c3b2a1
export const PCAP_MAGIC_NS_LE = 0xa1b3c3d4
export const PCAP_MAGIC_NS_BE = 0xd4c3b3a1
export const PCAPNG_BLOCK_TYPE_SHB = 0x0a0d0d0a

export const LINKTYPE_NULL = 0
export const LINKTYPE_ETHERNET = 1
export const LINKTYPE_RAW = 101
export const LINKTYPE_LINUX_SLL = 113

// ──────────── 错误类型 ────────────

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

// ──────────── 公开数据结构 ────────────

/** pcap global header 解析结果。 */
export interface PcapGlobalHeader {
  /** true = LE native、false = BE swap */
  littleEndian: boolean
  /** true = μs 精度、false = ns 精度 */
  microsecondResolution: boolean
  /** snaplen（单包最大字节） */
  snaplen: number
  /** 链接类型 LINKTYPE_* */
  linktype: number
}

/**
 * 单条 packet record 的最小元信息。
 * `packetBuf` 是 pcap record header 里 incl_len 那段切片（含链路层头），
 * 不解析；链路层/IPv4/TCP 解读在 `readEthernetFrame` 等函数。
 */
export interface RawFrame {
  ts: number
  linkType: number
  packetBuf: Buffer
}

/** 单条 TCP 流向上行帧（在 linkType 层解析后）。 */
export interface LinkPacket {
  ts: number
  srcIp: string
  dstIp: string
  srcPort: number
  dstPort: number
  tcpPayload: Buffer
  /** TCP flags 位（PSH=0x08 / ACK=0x10 / FIN=0x01 / RST=0x04 / SYN=0x02 / URG=0x20） */
  tcpFlags: number
  /** pcap record header 里的 32-bit seq number（用于流重组） */
  tcpSeq: number
}

// ──────────── 步骤 1：读 pcap 字节流 ────────────

/** 仅解析 pcap global header（24 字节），用于「我能不能吃下这个文件」前置检查。 */
export function readPcapGlobalHeader(buf: Buffer): PcapGlobalHeader {
  if (buf.length < 24) {
    throw new PcapParseError(`buffer too short for pcap header: ${buf.length} < 24`)
  }
  const magic = buf.readUInt32LE(0)
  if (magic === PCAPNG_BLOCK_TYPE_SHB) {
    throw new UnsupportedFormatError(
      'pcapng (Section Header Block magic 0x0A0D0D0A) is not supported; please export as classic libpcap (.pcap)'
    )
  }
  if (magic === PCAP_MAGIC_LE) return readGlobalHeaderFields(buf, true, true)
  if (magic === PCAP_MAGIC_BE) return readGlobalHeaderFields(buf, false, true)
  if (magic === PCAP_MAGIC_NS_LE) return readGlobalHeaderFields(buf, true, false)
  if (magic === PCAP_MAGIC_NS_BE) return readGlobalHeaderFields(buf, false, false)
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
 * 主入口：解析整个 pcap 文件，仅产出 raw frame（不解读链路层）。
 * 链路层/IP/TCP 由调用方决定如何消化（一般是 `parseLinkPackets()` 或喂给
 * TcpReassembler）。
 */
export function readPcapFile(buf: Buffer): { header: PcapGlobalHeader; frames: RawFrame[] } {
  const header = readPcapGlobalHeader(buf)
  const frames: RawFrame[] = []
  let offset = 24
  while (offset < buf.length) {
    if (offset + 16 > buf.length) {
      // 截断的 packet record header：吃掉剩余字节并返回已解析的帧
      break
    }
    const tsSec = header.littleEndian ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset)
    const tsFrac = header.littleEndian
      ? buf.readUInt32LE(offset + 4)
      : buf.readUInt32BE(offset + 4)
    const inclLen = header.littleEndian
      ? buf.readUInt32LE(offset + 8)
      : buf.readUInt32BE(offset + 8)
    offset += 16
    if (offset + inclLen > buf.length) {
      throw new PcapParseError(
        `packet record at offset ${offset - 16} declares incl_len=${inclLen} but only ${buf.length - offset} bytes remain`
      )
    }
    const packetBuf = buf.subarray(offset, offset + inclLen)
    offset += inclLen
    const tsMs = header.microsecondResolution
      ? Math.floor(tsSec * 1000 + tsFrac / 1000)
      : Math.floor(tsSec * 1000 + tsFrac / 1_000_000)
    frames.push({ ts: tsMs, linkType: header.linktype, packetBuf })
  }
  return { header, frames }
}

// ──────────── 步骤 2：链路层解帧 ────────────

/**
 * 把 RawFrame 解析成 LinkPacket（IPv4/TCP 才返回，其它链路层/IPv6/UDP 静默
 * 返回 null，由调用方跳过）。
 */
export function parseLinkPacket(raw: RawFrame): LinkPacket | null {
  const { ts, linkType, packetBuf } = raw
  if (linkType === LINKTYPE_ETHERNET) return readEthernetFrame(ts, packetBuf)
  if (linkType === LINKTYPE_LINUX_SLL) return readLinuxSllFrame(ts, packetBuf)
  if (linkType === LINKTYPE_NULL || linkType === LINKTYPE_RAW) {
    return readLoopbackFrame(ts, packetBuf, linkType)
  }
  return null
}

/** DLT_EN10MB = 1（macOS/Linux 网卡 + Windows Npcap） */
export function readEthernetFrame(ts: number, packet: Buffer): LinkPacket | null {
  if (packet.length < 14) return null
  const ethType = packet.readUInt16BE(12)
  if (ethType !== 0x0800) return null // 仅 IPv4
  return parseIpv4Tcp(ts, packet, 14)
}

/** DLT_LINUX_SLL = 113（Linux cooked capture，v1 + v2 都接受） */
export function readLinuxSllFrame(ts: number, packet: Buffer): LinkPacket | null {
  if (packet.length < 16) return null
  const proto = packet.readUInt16BE(14)
  if (proto !== 0x0800) return null // 仅 IPv4
  return parseIpv4Tcp(ts, packet, 16)
}

/** DLT_NULL = 0（BSD loopback）/ DLT_RAW = 101（无 link header） */
export function readLoopbackFrame(ts: number, packet: Buffer, linkType: number): LinkPacket | null {
  if (linkType === LINKTYPE_NULL) {
    if (packet.length < 4) return null
    return parseIpv4Tcp(ts, packet, 4)
  }
  // LINKTYPE_RAW：无任何 link header
  return parseIpv4Tcp(ts, packet, 0)
}

/** 内部：解 IPv4 + TCP，返回 LinkPacket 或 null（非 IPv4/TCP 静默返 null）。 */
function parseIpv4Tcp(ts: number, packet: Buffer, off: number): LinkPacket | null {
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

  if (off + 20 > packet.length) return null
  const srcPort = packet.readUInt16BE(off)
  const dstPort = packet.readUInt16BE(off + 2)
  const tcpSeq = packet.readUInt32BE(off + 4)
  const dataOff = (packet[off + 12] >> 4) * 4
  if (dataOff < 20 || off + dataOff > packet.length) return null
  const tcpFlags = packet[off + 13]
  const tcpPayload = packet.subarray(off + dataOff)
  return { ts, srcIp, dstIp, srcPort, dstPort, tcpPayload, tcpFlags, tcpSeq }
}
