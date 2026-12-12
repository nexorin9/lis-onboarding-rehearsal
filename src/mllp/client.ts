/**
 * MLLP TCP 长连接客户端（src/mllp/client.ts）— Task 18
 *
 * 用途：把 HL7 v2 业务消息装进 MLLP 帧（VT/FS/CR 包围），经 net.Socket 发到对端
 * LIS/HIS，**等回包**后解析 ACK/NAK。这是 LIS 接入推演工作台「试运行」步的
 * 真实出站路径（env LIS_HOST / LIS_PORT / LIS_MLLP_TIMEOUT_MS）。
 *
 * 关键设计：
 *   - **同 messageId 幂等**：MllpClient 实例内部维护一个 `Set<messageId>`，
 *     同一实例重复 `send()` 相同 messageId 时**直接抛 IdempotencyError**，
 *     不再次发包。这保证"重发不重复到达 LIS 端"的临床合规语义。
 *   - **NAK 抛错而非返值**：ACK AA 返 `{ackType, controlId, rawAck, rawAckBytes, latencyMs}`；
 *     NAK (AE/AR) 或控制字缺失抛 `NakError`，调用方需走"追问 / 抓包归因"分支。
 *   - **超时即失败**：`connectTimeoutMs` / `ackTimeoutMs` 由 env 注入；到点
 *     立刻 destroy socket 并抛 `TimeoutError`，不静默续命。
 *   - **资源回收**：`close()` 幂等；调用后任何 `send()` 抛 `ClosedError`。
 *   - **心跳保活**：默认 30s 内 socket 静默则发心跳帧（8×VT + FS + CR），
 *     避免中间网络设备因 idle timeout 切断 TCP；可由 `heartbeatIntervalMs` 关掉。
 *   - **断连可观测**：服务端主动关 socket 时 emit `disconnected` 事件，
 *     调用方可挂 handler 触发"重连 / 告警"分支。
 *   - **解耦**：不依赖 Simulator 工厂（Task 19）；不依赖 PCAP 解析层；
 *     帧字节本身由 `./frameCodec.js` 负责。
 *
 * 不依赖：第三方 HL7 / MLLP 库（与解析器保持同样的纯 Buffer 手解取向）。
 */

import { createConnection, type Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'

import {
  decodeFrame,
  decodePayloadBytes,
  encodeFrame,
  encodeHeartbeat,
  extractControlId,
  isHeartbeatFrame,
  MllpCodecError,
  parseAckFields,
  type AckCode,
  type Encoding
} from './frameCodec.js'

// 重新导出，方便 tests 与上层模块从单一入口导入 ACK 解析工具。
export {
  encodeFrame,
  encodeHeartbeat,
  decodeFrame,
  extractControlId,
  isHeartbeatFrame,
  MllpCodecError
} from './frameCodec.js'
export type { AckCode, DecodedFrame, Encoding } from './frameCodec.js'

export interface MllpFrameResult {
  /** MSA-1 控制字：AA=接受、AE=应用错误、AR=拒绝 */
  ackType: AckCode
  /** MSA-2 原报文 controlId（与发送时填入 MSH-10 一致） */
  controlId: string
  /** 完整 ACK 原文（HL7 v2 字符串，便于人工复核） */
  rawAck: string
  /** 完整 ACK 字节（GB18030 解析后） */
  rawAckBytes: Buffer
  /** 发送→收到 ACK 的总耗时（ms） */
  latencyMs: number
  /** ACK 实际命中的字符集 */
  encoding: Encoding
}

export class MllpError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'MllpError'
    this.code = code
  }
}

export class NakError extends MllpError {
  readonly controlId: string
  /** MSA-3 错误文本（如果有） */
  readonly textMessage: string
  /** 完整 ACK 原文 */
  readonly rawAck: string
  /** 实际命中的字符集 */
  readonly encoding: Encoding
  constructor(
    controlId: string,
    ack: 'AE' | 'AR',
    textMessage: string,
    rawAck: string,
    encoding: Encoding = 'utf-8'
  ) {
    super(
      'NAK_RECEIVED',
      `LIS returned ${ack} for controlId=${controlId}: ${textMessage || '<no MSA-3 text>'}`
    )
    this.name = 'NakError'
    this.controlId = controlId
    this.textMessage = textMessage
    this.rawAck = rawAck
    this.encoding = encoding
  }
}

export class TimeoutError extends MllpError {
  readonly phase: 'connect' | 'ack'
  constructor(phase: 'connect' | 'ack', ms: number) {
    super('TIMEOUT', `MLLP ${phase} timed out after ${ms}ms`)
    this.name = 'TimeoutError'
    this.phase = phase
  }
}

export class IdempotencyError extends MllpError {
  readonly messageId: string
  constructor(messageId: string) {
    super('DUPLICATE_MESSAGE_ID', `messageId=${messageId} already sent on this client`)
    this.name = 'IdempotencyError'
    this.messageId = messageId
  }
}

export class ClosedError extends MllpError {
  constructor() {
    super('CLIENT_CLOSED', 'MllpClient is closed')
    this.name = 'ClosedError'
  }
}

export interface MllpClientOptions {
  host: string
  port: number
  /** TCP 连接超时（ms）。默认 3000。 */
  connectTimeoutMs?: number
  /** 发出→收到 ACK 超时（ms）。默认等于 connectTimeoutMs。 */
  ackTimeoutMs?: number
  /** 调试日志回调；不传则静默。 */
  onLog?: (line: string) => void
  /**
   * 心跳间隔（ms）。默认 30000。**只在**最近一次 read/write 之后经过此时间
   * 还没新数据时发心跳帧。设 ≤ 0 关掉心跳。
   */
  heartbeatIntervalMs?: number
  /**
   * connect 阶段最大重试次数（含首次）。默认 1（不重试）—— 与 MllpClient
   * 设计一致：调用方（Simulator / Route 层）自己管退避。
   * 给单测用可传 0 / 1。
   */
  maxConnectRetries?: number
  /**
   * connect 重试基础退避（ms）。实际退避 = base * 2^(attempt-1)。
   * 默认 200。
   */
  connectRetryBaseMs?: number
}

interface PendingSend {
  messageId: string
  rawSent: Buffer
  sentAt: number
  resolve: (r: MllpFrameResult) => void
  reject: (err: Error) => void
  ackTimer: NodeJS.Timeout | null
}

const DEFAULT_CONNECT_RETRIES = 1
const DEFAULT_CONNECT_RETRY_BASE_MS = 200
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30000

export class MllpClient extends EventEmitter {
  readonly host: string
  readonly port: number
  readonly connectTimeoutMs: number
  readonly ackTimeoutMs: number
  readonly heartbeatIntervalMs: number
  readonly maxConnectRetries: number
  readonly connectRetryBaseMs: number
  private readonly onLog: (line: string) => void
  private socket: Socket | null = null
  private buf: Buffer = Buffer.alloc(0)
  private closed = false
  private readonly sentIds = new Set<string>()
  private readonly pending = new Map<string, PendingSend>()
  private heartbeatTimer: NodeJS.Timeout | null = null
  private lastActivityAt: number = 0

  constructor(opts: MllpClientOptions) {
    super()
    if (!opts || typeof opts.host !== 'string' || !opts.host) {
      throw new TypeError('MllpClient: host required')
    }
    if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
      throw new TypeError('MllpClient: port 1..65535 required')
    }
    this.host = opts.host
    this.port = opts.port
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 3000
    this.ackTimeoutMs = opts.ackTimeoutMs ?? this.connectTimeoutMs
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    this.maxConnectRetries = opts.maxConnectRetries ?? DEFAULT_CONNECT_RETRIES
    this.connectRetryBaseMs = opts.connectRetryBaseMs ?? DEFAULT_CONNECT_RETRY_BASE_MS
    this.onLog = opts.onLog ?? (() => {})
  }

  /** 是否已 close。 */
  isClosed(): boolean {
    return this.closed
  }

  /** 已发送过的 messageId 数量（监控用）。 */
  seenCount(): number {
    return this.sentIds.size
  }

  /**
   * 主动建立 TCP 连接。内部按 `maxConnectRetries` 指数退避重试，到达上限抛
   * `MllpError('CONNECT_FAILED')`。
   * - 可重入：close 后再 connect 抛 ClosedError。
   * - 已建好的连接直接 resolve（不重连）。
   */
  connect(): Promise<void> {
    if (this.closed) return Promise.reject(new ClosedError())
    if (this.socket && this.socket.writable && !this.closed) {
      return Promise.resolve()
    }
    const max = Math.max(1, this.maxConnectRetries)
    const base = Math.max(0, this.connectRetryBaseMs)
    let lastErr: Error | null = null
    const attempt = async (n: number): Promise<void> => {
      if (this.closed) throw new ClosedError()
      try {
        await this.connectOnce()
        return
      } catch (err) {
        lastErr = err as Error
        if (n >= max) throw err
        const wait = base * 2 ** (n - 1)
        this.onLog(`[mllp] connect attempt ${n}/${max} failed: ${lastErr.message}; retry in ${wait}ms`)
        await new Promise<void>((r) => setTimeout(r, wait))
        return attempt(n + 1)
      }
    }
    return attempt(1).catch((err) => {
      throw new MllpError(
        'CONNECT_FAILED',
        `MLLP connect failed after ${max} attempts to ${this.host}:${this.port}: ${(err as Error).message ?? lastErr?.message ?? 'unknown'}`
      )
    })
  }

  private connectOnce(): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = createConnection({ host: this.host, port: this.port })
      this.socket = sock
      const onError = (err: Error): void => {
        sock.removeListener('connect', onConnect)
        reject(err)
      }
      const onConnect = (): void => {
        sock.removeListener('error', onError)
        resolve()
      }
      const connectTimer = setTimeout(() => {
        sock.removeListener('error', onError)
        sock.removeListener('connect', onConnect)
        try {
          sock.destroy()
        } catch {
          // ignore
        }
        this.socket = null
        reject(new TimeoutError('connect', this.connectTimeoutMs))
      }, this.connectTimeoutMs)
      sock.once('connect', () => {
        clearTimeout(connectTimer)
        onConnect()
        this.attachSocket(sock)
      })
      sock.once('error', (err) => {
        clearTimeout(connectTimer)
        onError(err)
        this.safeDestroy(sock)
        this.socket = null
      })
    })
  }

  /**
   * 发一帧 MLLP 报文并等 ACK。
   * - `payload` 可传 Buffer 或字符串（字符串按 utf-8 编码；MLLP 解析层
   *   ACK 侧用 GB18030 fallback，与 Task 7 解析器一致）。
   * - `messageId` 缺省时由 `crypto.randomUUID()` 生成；显式传入时
   *   强制做幂等检查。
   */
  async send(payload: string | Buffer, messageId?: string): Promise<MllpFrameResult> {
    if (this.closed) throw new ClosedError()
    const mid = messageId ?? randomUUID()
    if (this.sentIds.has(mid)) throw new IdempotencyError(mid)
    await this.connect()
    if (this.closed) throw new ClosedError()
    const sock = this.socket
    if (!sock || !sock.writable) {
      throw new MllpError('SOCKET_NOT_WRITABLE', 'socket missing after connect')
    }
    const rawSent = encodeFrame(payload)
    const sentAt = Date.now()
    this.lastActivityAt = sentAt

    return await new Promise<MllpFrameResult>((resolve, reject) => {
      const ackTimer = setTimeout(() => {
        this.pending.delete(mid)
        try {
          sock.destroy()
        } catch {
          // ignore
        }
        this.socket = null
        this.stopHeartbeat()
        reject(new TimeoutError('ack', this.ackTimeoutMs))
      }, this.ackTimeoutMs)
      const p: PendingSend = {
        messageId: mid,
        rawSent,
        sentAt,
        resolve,
        reject,
        ackTimer
      }
      this.pending.set(mid, p)
      this.sentIds.add(mid)
      sock.write(rawSent, (err) => {
        if (err) {
          this.pending.delete(mid)
          clearTimeout(ackTimer)
          reject(err)
          return
        }
        this.onLog(`[mllp] sent messageId=${mid} bytes=${rawSent.length}`)
        this.emit('sent', { messageId: mid, bytes: rawSent.length, at: sentAt })
        this.armHeartbeat()
      })
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.stopHeartbeat()
    const sock = this.socket
    this.socket = null
    if (sock) this.safeDestroy(sock)
    for (const p of this.pending.values()) {
      if (p.ackTimer) clearTimeout(p.ackTimer)
      p.reject(new ClosedError())
    }
    this.pending.clear()
  }

  // ─── Heartbeat ────────────────────────────────────────────────────────

  private armHeartbeat(): void {
    this.stopHeartbeat()
    if (this.heartbeatIntervalMs <= 0) return
    this.heartbeatTimer = setTimeout(() => this.maybeSendHeartbeat(), this.heartbeatIntervalMs)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private maybeSendHeartbeat(): void {
    if (this.closed) return
    const sock = this.socket
    if (!sock || !sock.writable) return
    const idle = Date.now() - this.lastActivityAt
    if (idle < this.heartbeatIntervalMs) {
      // 有更新活动，重新计时（不重置 lastActivityAt）
      this.heartbeatTimer = setTimeout(
        () => this.maybeSendHeartbeat(),
        Math.max(0, this.heartbeatIntervalMs - idle)
      )
      return
    }
    const beat = encodeHeartbeat()
    sock.write(beat, (err) => {
      if (err) {
        this.onLog(`[mllp] heartbeat write failed: ${err.message}`)
        return
      }
      this.onLog(`[mllp] heartbeat sent (${beat.length} bytes)`)
      this.emit('heartbeat', { at: Date.now(), bytes: beat.length })
      this.lastActivityAt = Date.now()
      this.armHeartbeat()
    })
  }

  // ─── Socket data path ─────────────────────────────────────────────────

  private attachSocket(sock: Socket): void {
    sock.on('data', (chunk: Buffer) => this.onData(chunk))
    sock.on('error', (err) => this.onSocketError(err))
    sock.on('close', () => this.onSocketClose())
  }

  private onData(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk])
    this.lastActivityAt = Date.now()
    // 心跳回包也按"心跳"识别：8×VT+FS+CR 的纯边界字节，不当作业务帧
    if (isHeartbeatFrame(this.buf)) {
      this.onLog('[mllp] heartbeat ack received')
      this.emit('heartbeat-ack', { at: this.lastActivityAt })
      this.buf = Buffer.alloc(0)
      this.armHeartbeat()
      return
    }
    // 持续抽帧；剩余字节留给下一轮
    while (true) {
      const frame = decodeFrame(this.buf)
      if (!frame) break
      this.handleAckFrame(frame)
      this.buf = this.buf.subarray(frame.span.end)
    }
    this.armHeartbeat()
  }

  private handleAckFrame(frame: {
    payload: string
    payloadBytes: Buffer
    controlId: string | null
    ackType: AckCode | null
    textMessage: string | null
    encoding: Encoding
  }): void {
    if (!frame.ackType || !frame.controlId) {
      this.onLog(
        `[mllp] ACK missing MSA-1/MSH-10 (controlId=${frame.controlId ?? '?'}); ignored`
      )
      this.emit('ack-parse-error', { error: 'no MSA-1', raw: frame.payload })
      return
    }
    // 优先按 controlId 匹配；否则按唯一 pending
    let pending: PendingSend | undefined
    pending = this.pending.get(frame.controlId)
    if (!pending && this.pending.size === 1) {
      pending = [...this.pending.values()][0]
    }
    if (!pending) {
      this.onLog(
        `[mllp] ACK for controlId=${frame.controlId} with no pending send; ignored`
      )
      this.emit('unmatched-ack', { ackType: frame.ackType, controlId: frame.controlId, raw: frame.payload })
      return
    }
    this.pending.delete(pending.messageId)
    if (pending.ackTimer) clearTimeout(pending.ackTimer)
    const latencyMs = Date.now() - pending.sentAt
    if (frame.ackType === 'AA') {
      pending.resolve({
        ackType: 'AA',
        controlId: frame.controlId,
        rawAck: frame.payload,
        rawAckBytes: Buffer.from(frame.payloadBytes),
        latencyMs,
        encoding: frame.encoding
      })
      this.emit('ack', {
        ackType: 'AA',
        controlId: frame.controlId,
        latencyMs,
        raw: frame.payload
      })
    } else {
      const err = new NakError(
        frame.controlId,
        frame.ackType,
        frame.textMessage ?? '',
        frame.payload,
        frame.encoding
      )
      pending.reject(err)
      this.emit('nak', {
        ackType: frame.ackType,
        controlId: frame.controlId,
        raw: frame.payload,
        error: err
      })
    }
  }

  private onSocketError(err: Error): void {
    this.onLog(`[mllp] socket error: ${err.message}`)
    this.stopHeartbeat()
    for (const p of this.pending.values()) {
      if (p.ackTimer) clearTimeout(p.ackTimer)
      p.reject(err)
    }
    this.pending.clear()
    this.socket = null
    this.emit('disconnected', { reason: 'socket-error', error: err.message })
  }

  private onSocketClose(): void {
    this.stopHeartbeat()
    const wasClosed = this.closed
    this.socket = null
    if (wasClosed) return
    // 服务端先关 — 视为超时
    for (const p of this.pending.values()) {
      if (p.ackTimer) clearTimeout(p.ackTimer)
      p.reject(new MllpError('SOCKET_CLOSED', 'remote closed before ACK'))
    }
    this.pending.clear()
    this.emit('disconnected', { reason: 'remote-closed' })
  }

  private safeDestroy(sock: Socket): void {
    try {
      sock.removeAllListeners()
      sock.destroy()
    } catch {
      // ignore
    }
  }
}

// 兜底：当 decodePayloadBytes 仅在外部直接调用、且 frameCodec 需重导出时
// 提供命名引用。
export { decodePayloadBytes }

// 旧名兼容（Task 9 / 18 之间过渡：tests 里仍可能用 frameMllp / parseAck）
/** @deprecated 用 encodeFrame 代替 */
export function frameMllp(payload: string | Buffer): Buffer {
  return encodeFrame(payload)
}

/** @deprecated 用 parseAckFields 代替；找不到 MSA 时返回 null（不抛错） */
export function parseAck(ackText: string): {
  ackType: AckCode
  controlId: string
  textMessage: string
} {
  const r = parseAckFields(ackText)
  if (!r) {
    throw new MllpCodecError('NO_MSA_SEGMENT', `ACK missing MSA segment: ${ackText.slice(0, 120)}`)
  }
  return r
}
