/**
 * MLLP（Minimal Lower Layer Protocol）帧切分器 — Task 7 核心 2
 *
 * HL7 v2.x over TCP 的帧边界由三个字节定界：
 *   - 起始：VT（0x0B，vertical tab）
 *   - 结束：FS（0x1C，file separator）+ CR（0x0D，回车）
 *
 * 一个 MLLP 帧看起来像：
 *   <VT> HL7 payload <FS><CR>
 *
 * 真实抓包里一条 TCP segment 可能含 0、1 或多个 MLLP 帧（粘包 / 拆包都是常态）。
 * 信息科现场 Wireshark 解码器就在做这件事，本模块照搬同样的语义。
 *
 * 解码策略（顺序尝试，命中即用）：
 *   1. GB18030（中文医院系统大量 GBK 报文，覆盖 GBK/GB18030）；
 *   2. UTF-8；
 *   3. latin1（兜底，绝不抛「乱码」错 — 信息科看不到诊断价值）。
 *
 * 任何策略都不做严格 BOM 探测；优先 GB18030 是因为国内 LIS 厂商默认 GBK 输出。
 */

export const MLLP_START = 0x0b // VT
export const MLLP_END_FIRST = 0x1c // FS
export const MLLP_END_SECOND = 0x0d // CR

export interface MllpFrame {
  /** 原始 payload（剥去 VT/FS/CR 后的字节，UTF-8 字符串） */
  text: string
  /** payload 字节在输入 Buffer 中的 [start, end) 范围（包含 VT、FS、CR） */
  span: { start: number; end: number }
  /** 解码用的字符集 */
  encoding: 'gb18030' | 'utf-8' | 'latin1'
}

/**
 * 从一段 TCP payload 抽出所有完整 MLLP 帧。
 * 帧定界不完整（只有 VT 没有 FS/CR）时该未完成帧会被忽略，不抛错——
 * 真实抓包下后续 segment 会续上，调用方应按 `srcPort` 把流回拼后再调用本函数。
 */
export function splitMllpFrames(tcpPayload: Buffer): MllpFrame[] {
  const frames: MllpFrame[] = []
  let cursor = 0
  while (cursor < tcpPayload.length) {
    const startIdx = tcpPayload.indexOf(MLLP_START, cursor)
    if (startIdx === -1) break
    const endFirst = tcpPayload.indexOf(MLLP_END_FIRST, startIdx + 1)
    if (endFirst === -1) break
    // 兼容：FS 后立刻跟 CR；某些厂商会发 FS+LF 或只 FS，规范写法是 FS+CR
    let endSecond = -1
    if (endFirst + 1 < tcpPayload.length && tcpPayload[endFirst + 1] === MLLP_END_SECOND) {
      endSecond = endFirst + 1
    } else {
      // 尝试容错：FS 之后下一个字节如果是 0x0A（LF）也接受
      if (endFirst + 1 < tcpPayload.length && tcpPayload[endFirst + 1] === 0x0a) {
        endSecond = endFirst + 1
      }
    }
    if (endSecond === -1) break
    const payloadBytes = tcpPayload.subarray(startIdx + 1, endFirst)
    const { text, encoding } = decodePayload(payloadBytes)
    frames.push({
      text,
      span: { start: startIdx, end: endSecond + 1 },
      encoding
    })
    cursor = endSecond + 1
  }
  return frames
}

function decodePayload(bytes: Buffer): { text: string; encoding: 'gb18030' | 'utf-8' | 'latin1' } {
  // 1) GB18030 优先（国内 LIS 厂商默认；GB18030 是 GBK 的超集，命中即涵盖 GBK）
  try {
    const text = new TextDecoder('gb18030', { fatal: true }).decode(bytes)
    return { text, encoding: 'gb18030' }
  } catch {
    // 失败继续
  }
  // 2) UTF-8
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return { text, encoding: 'utf-8' }
  } catch {
    // 失败继续
  }
  // 3) latin1 兜底（按字节 1:1 映射；不会出现解析失败）
  return { text: bytes.toString('latin1'), encoding: 'latin1' }
}
