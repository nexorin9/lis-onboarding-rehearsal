/**
 * TCP 流重组器 — Task 17
 *
 * 现场情况：抓包拿到 pcap 后，TCP 是字节流协议，一份 HL7 ORU 报文可能被 OS
 * 切到 2–3 个 TCP segment；同时不同段在 pcap 里也可能是乱序的（GRO / 多核
 * 收包 / 抓包点正好在中间）。
 *
 * LIS 抓包分析需要把这些段重新按 4-tuple 归到同一条流，按 seq 升序、拼接
 * payload 字节，得到完整应用层消息再交给 MLLP / HL7 v2 解析。
 *
 * 简化取舍：
 *  - 只支持单向流（按 4-tuple 字面量归一，不做双向镜像）。
 *  - 重传/重复 seq（相同 seq + 相同长度）取首次出现的段、忽略重复。
 *  - 32-bit seq wraparound：取最小 seq 为 base，按相对偏移排序；不处理
 *    跨多个 wraparound 边界的极端场景（医疗 LIS 单条消息几 KB，无此风险）。
 *  - SYN/FIN/RST 通过 LinkPacket.tcpFlags 判定；空 ACK（payload=0 且
 *    无控制 flag）跳过。
 */

import { Buffer } from 'node:buffer'
import type { LinkPacket } from './libpcapReader.js'

/** 已重组完成的应用层段（一个或多个 tcp segment 拼成的应用层 message）。 */
export interface ReassembledSegment {
  /** 4-tuple canonical key，例如 "192.168.10.50:54321->192.168.10.100:6661" */
  streamKey: string
  /** 完整应用层 payload 字节流 */
  payload: Buffer
  /** 该流是否在建立时（任一 segment 携带 SYN） */
  isStart: boolean
  /** 该流是否在关闭时（任一 segment 携带 FIN 或 RST） */
  isEnd: boolean
  /** 该流最后一条 segment 的时间戳 ms */
  ts: number
}

interface Segment {
  seq: number
  data: Buffer
  flags: number
  ts: number
}

interface StreamState {
  segments: Segment[]
  isStart: boolean
  isEnd: boolean
  tsStart: number
  tsLast: number
}

export class TcpReassembler {
  private readonly streams = new Map<string, StreamState>()

  /** 构造流的 canonical key。注：4-tuple 字符串用 "->" 分隔，方向即字面方向。 */
  static streamKey(p: {
    srcIp: string
    srcPort: number
    dstIp: string
    dstPort: number
  }): string {
    return `${p.srcIp}:${p.srcPort}->${p.dstIp}:${p.dstPort}`
  }

  /** 喂入一条 LinkPacket（已含 linkType 解析结果）。空 ACK 自动跳过。 */
  addFrame(pkt: LinkPacket): void {
    const hasControl =
      (pkt.tcpFlags & 0x02) !== 0 || // SYN
      (pkt.tcpFlags & 0x01) !== 0 || // FIN
      (pkt.tcpFlags & 0x04) !== 0 // RST
    if (pkt.tcpPayload.length === 0 && !hasControl) return

    const key = TcpReassembler.streamKey(pkt)
    let state = this.streams.get(key)
    if (!state) {
      state = { segments: [], isStart: false, isEnd: false, tsStart: pkt.ts, tsLast: pkt.ts }
      this.streams.set(key, state)
    }
    state.tsLast = pkt.ts

    if (pkt.tcpPayload.length > 0) {
      // 重传/重复 seq（同 seq 同 length）：跳过；不同 length：保留
      const dup = state.segments.find(
        (s) => s.seq === pkt.tcpSeq >>> 0 && s.data.length === pkt.tcpPayload.length
      )
      if (!dup) {
        state.segments.push({
          seq: pkt.tcpSeq >>> 0,
          data: pkt.tcpPayload,
          flags: pkt.tcpFlags,
          ts: pkt.ts
        })
      }
    }
    if (pkt.tcpFlags & 0x02) state.isStart = true
    if (pkt.tcpFlags & 0x01 || pkt.tcpFlags & 0x04) state.isEnd = true
  }

  /**
   * 排空所有已关闭的流（FIN/RST 已收齐）并返回 ReassembledSegment 列表。
   * 已排空但未关闭的流保留在内部，等下一轮 addFrame 再处理。
   */
  drain(): ReassembledSegment[] {
    const out: ReassembledSegment[] = []
    for (const [key, state] of this.streams) {
      if (!state.isEnd) continue
      out.push(this.build(key, state))
      this.streams.delete(key)
    }
    return out
  }

  /**
   * 强制排出所有流（含未关闭的）。用于抓包已结束、但流没收到 FIN 的兜底
   * （现场常见：tcpdump -c N 抓满 N 包就停，可能正好停在中间段上）。
   */
  flush(): ReassembledSegment[] {
    const out: ReassembledSegment[] = []
    for (const [key, state] of this.streams) {
      out.push(this.build(key, state))
    }
    this.streams.clear()
    return out
  }

  /** 当前活跃流数量（用于测试和可观测）。 */
  get activeStreamCount(): number {
    return this.streams.size
  }

  private build(key: string, state: StreamState): ReassembledSegment {
    const payload = this.sortAndConcat(state.segments)
    return {
      streamKey: key,
      payload,
      isStart: state.isStart,
      isEnd: state.isEnd,
      ts: state.tsLast
    }
  }

  /**
   * 取最小 seq 为 base，所有 segment 按 (seq - base) 升序排序后拼接 payload。
   * 用 (x + 2^32) % 2^32 把差值归一到 [0, 2^32)，处理 seq wraparound。
   * 重复 seq 已在 addFrame 去重；医疗 LIS 单条消息 KB 级，window 远小于 2^31。
   */
  private sortAndConcat(segments: Segment[]): Buffer {
    if (segments.length === 0) return Buffer.alloc(0)
    let base = segments[0].seq
    for (const s of segments) {
      if (s.seq < base) base = s.seq
    }
    const sorted = [...segments].sort((a, b) => {
      const da = (a.seq - base + 0x100000000) % 0x100000000
      const db = (b.seq - base + 0x100000000) % 0x100000000
      return da - db
    })
    return Buffer.concat(sorted.map((s) => s.data))
  }
}
