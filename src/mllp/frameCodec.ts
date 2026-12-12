/**
 * MLLP 帧编解码（src/mllp/frameCodec.ts）— Task 18
 *
 * 把"试运行"步 MLLP 出站帧与心跳帧的边界规则收敛到这一处。
 * `client.ts`（TCP 长连接客户端）只负责收发 + 状态机 + 幂等；帧字节本身
 * 的解析与生成全在这里，**不依赖** net.Socket，也**不依赖** Simulator 工厂。
 *
 * 帧格式（HL7 v2.x over MLLP）：
 *   <0x0B> HL7 payload <0x1C><0x0D>
 *   - 起始：VT（0x0B，vertical tab）
 *   - 结束：FS（0x1C，file separator）+ CR（0x0D，回车）
 *
 * 心跳帧（按 MLLP 规范，**只**含定界字节、零负载）：
 *   <0x0B>×8 <0x1C><0x0D>
 *   国内 LIS 厂商实现参差：部分严格 8 字节 VT + FS/CR；部分仅看 0x0B 出现即放行。
 *   这里以"8×VT + FS + CR"作为默认，与 Wireshark MLLP 解码器行为一致。
 *
 * 字符集策略（与 src/pcap/mllp.ts 保持一致）：
 *   1. GB18030（GBK 超集，国内 LIS 厂商默认）
 *   2. UTF-8
 *   3. latin1（兜底，按字节 1:1，绝不抛"乱码"错）
 */

export const MLLP_START = 0x0b
export const MLLP_END_FIRST = 0x1c
export const MLLP_END_SECOND = 0x0d

export const HEARTBEAT_VT_COUNT = 8
/** 心跳帧总长度 = 8 字节 VT + 1 字节 FS + 1 字节 CR = 10 字节 */
export const HEARTBEAT_FRAME_LENGTH = HEARTBEAT_VT_COUNT + 2

export type Encoding = 'gb18030' | 'utf-8' | 'latin1'
export type AckCode = 'AA' | 'AE' | 'AR'

export interface DecodedFrame {
  /** 剥去 VT/FS/CR 后的字节，按 GB18030→UTF-8→latin1 优先级解码出的字符串 */
  payload: string
  /** 原始 payload 字节（用于 rawAckBytes 之类的下游消费者） */
  payloadBytes: Buffer
  /** 帧在输入 Buffer 中的 [start, end) 范围，包含 VT/FS/CR */
  span: { start: number; end: number }
  /** MSH-10 抽出的 controlId（消息控制号）；非 HL7 帧返回 null */
  controlId: string | null
  /** MSA-1 控制字（AA/AE/AR）；非 ACK/NAK 帧返回 null */
  ackType: AckCode | null
  /** MSA-3 错误文本（NAK 帧）；否则 null */
  textMessage: string | null
  /** 实际命中的字符集 */
  encoding: Encoding
}

/**
 * 把 HL7 payload 包成 MLLP 帧字节（VT + payload + FS + CR）。
 * 字符串按 utf-8 编码（不强制 GBK —— 出站一般由调用方已选好编码）。
 */
export function encodeFrame(payload: string | Buffer): Buffer {
  const body = typeof payload === 'string' ? Buffer.from(payload, 'utf-8') : payload
  const out = Buffer.alloc(body.length + 3)
  out[0] = MLLP_START
  body.copy(out, 1)
  out[body.length + 1] = MLLP_END_FIRST
  out[body.length + 2] = MLLP_END_SECOND
  return out
}

/**
 * 生成 MLLP 心跳帧（8×VT + FS + CR，零负载）。
 */
export function encodeHeartbeat(): Buffer {
  const out = Buffer.alloc(HEARTBEAT_FRAME_LENGTH)
  for (let i = 0; i < HEARTBEAT_VT_COUNT; i += 1) out[i] = MLLP_START
  out[HEARTBEAT_VT_COUNT] = MLLP_END_FIRST
  out[HEARTBEAT_VT_COUNT + 1] = MLLP_END_SECOND
  return out
}

/**
 * 判断一个 Buffer 是否**就是** MLLP 心跳帧（零负载）。
 * 用于"心跳回包也是心跳"的对称处理：客户端在 onData 收到心跳时不必视为业务帧。
 */
export function isHeartbeatFrame(buf: Buffer): boolean {
  if (buf.length !== HEARTBEAT_FRAME_LENGTH) return false
  for (let i = 0; i < HEARTBEAT_VT_COUNT; i += 1) {
    if (buf[i] !== MLLP_START) return false
  }
  return (
    buf[HEARTBEAT_VT_COUNT] === MLLP_END_FIRST && buf[HEARTBEAT_VT_COUNT + 1] === MLLP_END_SECOND
  )
}

/**
 * 从一段 TCP 字节流里解出一个完整 MLLP 业务帧。
 * 返回 null 表示还没收完整（半帧），调用方应继续累积 buf 后重试。
 * 返回 null 也可能是 buf 里根本没有 MLLP 起始字节 —— 此时**不抛错**，
 * 等后续 segment 续上（Wireshark MLLP 解码器同样行为）。
 *
 * 容错：FS 之后允许紧跟 0x0A（LF）作为结束 — 某些厂商实现会发 FS+LF。
 */
export function decodeFrame(buf: Buffer): DecodedFrame | null {
  const startIdx = buf.indexOf(MLLP_START)
  if (startIdx < 0) return null
  const endFirst = buf.indexOf(MLLP_END_FIRST, startIdx + 1)
  if (endFirst < 0) return null
  // 兼容：FS 后立刻跟 CR；某些厂商发 FS+LF。
  let endSecond = -1
  if (endFirst + 1 < buf.length && buf[endFirst + 1] === MLLP_END_SECOND) {
    endSecond = endFirst + 1
  } else if (endFirst + 1 < buf.length && buf[endFirst + 1] === 0x0a) {
    endSecond = endFirst + 1
  }
  if (endSecond < 0) return null
  const payloadBytes = buf.subarray(startIdx + 1, endFirst)
  const { text, encoding } = decodePayloadBytes(payloadBytes)
  const controlId = extractControlId(text)
  const ack = parseAckFields(text)
  return {
    payload: text,
    payloadBytes: Buffer.from(payloadBytes),
    span: { start: startIdx, end: endSecond + 1 },
    controlId,
    ackType: ack?.ack ?? null,
    textMessage: ack?.textMessage ?? null,
    encoding
  }
}

/**
 * GB18030 → UTF-8 → latin1 三段降级解码。
 * 任何策略都不做严格 BOM 探测；优先 GB18030 是因为国内 LIS 厂商默认 GBK 输出。
 */
export function decodePayloadBytes(bytes: Buffer): { text: string; encoding: Encoding } {
  // 1) GB18030 优先（GBK 的超集）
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
  // 3) latin1 兜底（按字节 1:1，不会失败）
  return { text: bytes.toString('latin1'), encoding: 'latin1' }
}

/**
 * 从 HL7 v2 报文抽 MSH-10（message control id）。
 * - 报文首段必须以 `MSH|` 开头；
 * - 第 10 字段按 `|` 分隔计数（0 索引第 9 段）；
 * - 失败返回 null。
 */
export function extractControlId(hl7: string): string | null {
  const m = hl7.match(/^MSH\|(?:[^\r\n]*?\|){8}([^\r\n|]+)/m)
  if (!m) return null
  const v = m[1].trim()
  return v || null
}

export interface AckParseResult {
  ack: AckCode
  controlId: string
  textMessage: string
}

/**
 * 从 ACK 报文里抽 MSA-1（控制字）/ MSA-2（controlId）/ MSA-3（错误文本）。
 * 找不到 MSA 段或控制字非 AA/AE/AR 抛 `MllpCodecError`。
 * 业务侧（client.ts）把它包装成 NakError；本函数只做"语义层"解析。
 */
export function parseAckFields(ackText: string): AckParseResult | null {
  const lines = ackText.split(/\r\n|\r|\n/)
  const msaLine = lines.find((l) => l.startsWith('MSA'))
  if (!msaLine) return null
  const fields = msaLine.split('|')
  const ackRaw = (fields[1] ?? '').trim().toUpperCase()
  const controlId = (fields[2] ?? '').trim()
  const textMessage = (fields[3] ?? '').trim()
  let ack: AckCode
  if (ackRaw === 'AA') ack = 'AA'
  else if (ackRaw === 'AE') ack = 'AE'
  else if (ackRaw === 'AR') ack = 'AR'
  else return null
  return { ack, controlId, textMessage }
}

/** 帧编解码层错误（不可恢复 — 数据格式本身就坏了）。 */
export class MllpCodecError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'MllpCodecError'
    this.code = code
  }
}
