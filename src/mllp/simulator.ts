/**
 * MLLP 协议模拟器 — Task 9 + Task 19
 *
 * 用途：把"试运行"步要走通的真实 MLLP 出站包拢成一个长生命周期对象。
 * Simulator 是 workflow 推进期间常驻的出站执行器：
 *   - 接收 onEnterCommand 触发的 HL7 消息（一个 MLLP 帧）
 *   - 通过 MllpClient 发到 LIS_HOST:LIS_PORT
 *   - 每发一帧 / 收到一 ACK 都广播 MLLP_FRAME 事件到工作流 PubSub
 *   - 失败时按"指数退避 ≤ 3 次"重连（connect 阶段）
 *   - 全程累计 ackCount / nakCount / timeoutCount / reconnectCount
 *   - 启动后每秒推一帧 OML^O39 测试报文（受 enableTestFrames / enabled 控制）
 *
 * Task 19 新增：
 *   - 暴露 env 派生的可内省字段（host / port / timeoutMs / enabled）便于
 *     test_extensions.ts 的 env 摘要断言；
 *   - 同 deviceId 重复 start 走 console.warn；
 *   - 模块级单例门面 startSimulator(deviceId) / stopSimulator(deviceId) /
 *     statusSimulator(deviceId)，与 1Hz 测试帧周期共存；
 *   - OML^O39 测试帧构造（与发送走同一 sendOnce 路径，共享 ACK/NAK 计数）。
 *
 * 关键设计：
 *   - **不背锅渲染**：本类只负责协议层；UI 由前端订阅 MLLP_FRAME 事件渲染。
 *   - **不向 LIS 端冒充数据**：所有 HL7 payload 来自调用方（onEnterCommand 模板
 *     或 OML^O39 测试帧构造器）；Simulator 不内置任何业务 message，只做
 *     "按 messageId 幂等发包 + 失败可观测"。
 *   - **单实例 / 单 deviceId**：同一 deviceId 同时只能跑一个 Simulator；新的 start
 *     替代旧的（setSimulator 自动 stop 旧的），避免重入。
 */

import { MllpClient, type AckCode, type MllpFrameResult, NakError, TimeoutError } from './client.js'
import { getPubsub } from '../server/workflow-singleton.js'

export interface SimulatorOptions {
  /** LIS 端主机 / 端口（env LIS_HOST / LIS_PORT） */
  host: string
  port: number
  /** ACK 超时（ms）— 也作为对外可读的 timeoutMs 字段 */
  ackTimeoutMs: number
  /** 连不上时最大重试次数（默认 3，含首次） */
  maxRetries?: number
  /** 重连基础退避（ms）— 实际退避 = base * 2^(attempt-1) */
  retryBaseMs?: number
  /** 调试日志回调（默认写到 stdout-like via getPubSub MLLP_FRAME 自身） */
  onLog?: (line: string) => void
  /** deviceId — 同一个 deviceId 上多起会被替换 */
  deviceId: string
  /** 环境开关（env LIS_SIMULATOR_ENABLED）；false 时不主动建连也不发测试帧 */
  enabled?: boolean
  /** 自动测试帧发送间隔（ms）。默认 1000；测试时可调小。 */
  testFrameIntervalMs?: number
  /** 是否开启自动 OML^O39 测试帧。默认 true；与 enabled 联合判定。 */
  enableTestFrames?: boolean
}

export interface SimulatorStats {
  sentCount: number
  ackCount: number
  nakCount: number
  timeoutCount: number
  reconnectCount: number
  testFrameCount: number
  lastAck: AckCode | null
  lastError: string | null
  lastMessageId: string | null
  startedAt: number | null
  stoppedAt: number | null
}

export type SimulatorStatus = 'idle' | 'running' | 'stopped' | 'error'

export interface MllpFrameEvent {
  deviceId: string
  direction: 'SEND' | 'RECV' | 'INFO' | 'ERROR'
  messageId: string | null
  ack?: AckCode
  /** 帧原文（HL7 v2 字符串）— SEND 时是出站 body；RECV 时是 ACK 原文 */
  text: string
  /** 帧字节数（近似） */
  bytes: number
  /** 距开始时间（ms） */
  elapsedMs: number
  /** 错误信息（direction=ERROR 时） */
  error?: string
  ts: number
}

const DEFAULT_MAX_RETRIES = 3
const DEFAULT_RETRY_BASE_MS = 200
const DEFAULT_TEST_FRAME_INTERVAL_MS = 1000
const MLLP_TEST_TRIGGER = 'OML^O39'

/**
 * 构造一个 OML^O39 测试帧。
 *
 * - 触发事件 OML^O39 = "Laboratory order for specimen shipping"（HL7 v2.5
 *   Ch.4 OML message，O39 trigger）。LIS 厂商对该 trigger 的解析路径通常
 *   与 ORU^R01 同源（先 OML→ORC→OBR→SPM→PID 关系校验），ACK 路径简洁。
 * - 字段：MSH（最少必要）/ PID（占位）/ SPM（占位）/ ORC（NW=New）/ OBR。
 * - 患者/标本 ID 用占位值；本测试帧**不含真实 PHI**，由 Task 16 desensitize
 *   helper 进一步兜底防泄漏。
 */
export function buildOmlO39TestFrame(opts: { controlId: string; mshTs?: string }): string {
  const ts = opts.mshTs ?? formatHl7Timestamp(new Date())
  return [
    `MSH|^~\\&|SIM|REHEARSAL|LIS|DEFAULT|${ts}||${MLLP_TEST_TRIGGER}|${opts.controlId}|P|2.5`,
    'PID|1||MRN00001^^^HOSP^MR||TEST^PATIENT||19800101|M',
    'SPM|1|||SERUM',
    'ORC|NW',
    'OBR|1|||1234^REHEARSAL_TEST^L|||1'
  ].join('\r')
}

function formatHl7Timestamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    d.getUTCFullYear().toString() +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes()) +
    pad(d.getUTCSeconds())
  )
}

export class Simulator {
  readonly deviceId: string
  readonly host: string
  readonly port: number
  readonly timeoutMs: number
  readonly enabled: boolean
  private readonly opts: SimulatorOptions
  private readonly testFrameIntervalMs: number
  private readonly enableTestFrames: boolean
  private client: MllpClient | null = null
  private status: SimulatorStatus = 'idle'
  private stats: SimulatorStats = {
    sentCount: 0,
    ackCount: 0,
    nakCount: 0,
    timeoutCount: 0,
    reconnectCount: 0,
    testFrameCount: 0,
    lastAck: null,
    lastError: null,
    lastMessageId: null,
    startedAt: null,
    stoppedAt: null
  }
  private onLog: (line: string) => void
  private currentMessageId: string | null = null
  private startedAtMs: number | null = null
  private testFrameTimer: NodeJS.Timeout | null = null
  private testFrameSeq = 0

  constructor(opts: SimulatorOptions) {
    if (!opts || !opts.deviceId) throw new TypeError('Simulator: deviceId required')
    this.deviceId = opts.deviceId
    this.host = opts.host
    this.port = opts.port
    this.timeoutMs = opts.ackTimeoutMs
    this.enabled = opts.enabled === true
    this.opts = {
      maxRetries: DEFAULT_MAX_RETRIES,
      retryBaseMs: DEFAULT_RETRY_BASE_MS,
      testFrameIntervalMs: DEFAULT_TEST_FRAME_INTERVAL_MS,
      enableTestFrames: true,
      enabled: this.enabled,
      ...opts
    }
    this.testFrameIntervalMs = this.opts.testFrameIntervalMs ?? DEFAULT_TEST_FRAME_INTERVAL_MS
    this.enableTestFrames = this.opts.enableTestFrames !== false
    this.onLog = opts.onLog ?? (() => {})
  }

  getStatus(): SimulatorStatus {
    return this.status
  }

  getStats(): SimulatorStats {
    return { ...this.stats }
  }

  getCurrentMessageId(): string | null {
    return this.currentMessageId
  }

  /**
   * 启动模拟器：建立一次 MllpClient 句柄，连接 LIS，开启 1Hz OML^O39 测试帧。
   * - 同 deviceId 重复 start：console.warn + 早返回（不重入、不替换当前实例）。
   * - 真正的业务发送由 sendOnce() 触发；测试帧在 enableTestFrames && enabled
   *   时后台自动循环。
   */
  start(): void {
    if (this.status === 'running') {
      // eslint-disable-next-line no-console
      console.warn(
        `[mllp/simulator] start ignored: Simulator already running for deviceId=${this.deviceId}`
      )
      this.onLog(`[sim] start ignored: already running for deviceId=${this.deviceId}`)
      return
    }
    this.status = 'running'
    this.startedAtMs = Date.now()
    this.stats.startedAt = this.startedAtMs
    this.stats.stoppedAt = null
    this.stats.lastError = null
    this.ensureClient()
    this.emitFrame({
      direction: 'INFO',
      messageId: null,
      text: `[sim] start deviceId=${this.deviceId} target=${this.opts.host}:${this.opts.port} enabled=${this.enabled} autoTest=${this.enableTestFrames}`,
      bytes: 0,
      error: undefined
    })
    if (this.enabled && this.enableTestFrames) {
      this.startTestFrameLoop()
    }
  }

  /**
   * 发一帧 HL7 消息并等 ACK。重试只覆盖"连接失败"阶段，ACK 阶段不重试
   * （重发同 messageId 由 MllpClient 幂等机制抛 IdempotencyError 拒绝）。
   */
  async sendOnce(hl7: string, messageId?: string): Promise<MllpFrameResult> {
    if (this.status !== 'running') {
      throw new Error(`Simulator not running (status=${this.status})`)
    }
    const client = this.ensureClient()
    const mid = messageId ?? this.currentMessageId ?? ''
    this.currentMessageId = mid
    this.stats.lastMessageId = mid
    this.emitFrame({
      direction: 'SEND',
      messageId: mid,
      text: hl7,
      bytes: Buffer.byteLength(hl7, 'utf-8')
    })
    this.stats.sentCount += 1
    await this.ensureConnectedWithRetry(client)
    try {
      const r = await client.send(hl7, mid)
      this.stats.ackCount += 1
      this.stats.lastAck = r.ackType
      this.emitFrame({
        direction: 'RECV',
        messageId: mid,
        ack: r.ackType,
        text: r.rawAck,
        bytes: r.rawAckBytes.length
      })
      return r
    } catch (err) {
      if (err instanceof NakError) {
        this.stats.nakCount += 1
        this.stats.lastError = `NAK: ${err.textMessage}`
        this.emitFrame({
          direction: 'RECV',
          messageId: mid,
          ack: 'AE',
          text: err.rawAck,
          bytes: Buffer.byteLength(err.rawAck, 'utf-8'),
          error: err.textMessage
        })
      } else if (err instanceof TimeoutError) {
        this.stats.timeoutCount += 1
        this.stats.lastError = `TIMEOUT(${err.phase})`
        this.emitFrame({
          direction: 'ERROR',
          messageId: mid,
          text: '',
          bytes: 0,
          error: err.message
        })
      } else {
        this.stats.lastError = (err as Error).message
        this.emitFrame({
          direction: 'ERROR',
          messageId: mid,
          text: '',
          bytes: 0,
          error: (err as Error).message
        })
      }
      throw err
    }
  }

  /**
   * 关闭模拟器。close() 后可再 start()。
   * 幂等：重复调用无副作用。
   */
  stop(): void {
    if (this.status === 'stopped') return
    const wasRunning = this.status === 'running'
    this.status = 'stopped'
    this.stats.stoppedAt = Date.now()
    this.stopTestFrameLoop()
    if (this.client) {
      try {
        this.client.close()
      } catch {
        // ignore
      }
      this.client = null
    }
    if (wasRunning) {
      this.emitFrame({
        direction: 'INFO',
        messageId: null,
        text: `[sim] stop deviceId=${this.deviceId}`,
        bytes: 0
      })
    }
  }

  private startTestFrameLoop(): void {
    if (this.testFrameTimer) return
    const interval = Math.max(1, this.testFrameIntervalMs)
    this.testFrameTimer = setInterval(() => {
      // 仅在 running 时推；stop 阶段 timer 已被清
      if (this.status !== 'running') return
      const seq = ++this.testFrameSeq
      const controlId = `T${this.deviceId}-${seq}`
      const frame = buildOmlO39TestFrame({ controlId })
      this.stats.testFrameCount += 1
      this.sendOnce(frame, controlId).catch((err: Error) => {
        this.onLog(`[sim] test frame ${controlId} failed: ${err.message}`)
      })
    }, interval)
    // Node 默认 timer 保持进程活跃；测试场景下允许 unref 防止 vitest hang
    if (typeof (this.testFrameTimer as { unref?: () => void }).unref === 'function') {
      ;(this.testFrameTimer as { unref: () => void }).unref()
    }
  }

  private stopTestFrameLoop(): void {
    if (this.testFrameTimer) {
      clearInterval(this.testFrameTimer)
      this.testFrameTimer = null
    }
  }

  private ensureClient(): MllpClient {
    if (this.client && !this.client.isClosed()) return this.client
    this.client = new MllpClient({
      host: this.opts.host,
      port: this.opts.port,
      connectTimeoutMs: this.opts.ackTimeoutMs,
      ackTimeoutMs: this.opts.ackTimeoutMs,
      onLog: (line) => this.onLog(line)
    })
    return this.client
  }

  private async ensureConnectedWithRetry(client: MllpClient): Promise<void> {
    const max = this.opts.maxRetries ?? DEFAULT_MAX_RETRIES
    const base = this.opts.retryBaseMs ?? DEFAULT_RETRY_BASE_MS
    let lastErr: Error | null = null
    for (let attempt = 1; attempt <= max; attempt += 1) {
      try {
        await client.connect()
        return
      } catch (err) {
        lastErr = err as Error
        this.stats.reconnectCount += 1
        this.onLog(
          `[sim] connect attempt ${attempt}/${max} failed: ${lastErr.message}; retry in ${base * 2 ** (attempt - 1)}ms`
        )
        if (attempt < max) {
          await new Promise((r) => setTimeout(r, base * 2 ** (attempt - 1)))
        }
      }
    }
    throw new Error(
      `MLLP connect failed after ${max} attempts to ${this.opts.host}:${this.opts.port}: ${lastErr?.message ?? 'unknown'}`
    )
  }

  private emitFrame(partial: Omit<MllpFrameEvent, 'deviceId' | 'ts' | 'elapsedMs'>): void {
    const now = Date.now()
    const evt: MllpFrameEvent = {
      deviceId: this.deviceId,
      ts: now,
      elapsedMs: this.startedAtMs ? now - this.startedAtMs : 0,
      ...partial
    }
    try {
      getPubsub().emit('MLLP_FRAME', evt)
    } catch (err) {
      this.onLog(`[sim] emit MLLP_FRAME failed: ${(err as Error).message}`)
    }
  }
}

/** 全局 deviceId → Simulator 映射；同一 deviceId 只能有一个。 */
const _simulators = new Map<string, Simulator>()

export function getSimulator(deviceId: string): Simulator | undefined {
  return _simulators.get(deviceId)
}

/** 注册/替换 simulator：若同 deviceId 已存在旧实例，stop 它再替换。 */
export function setSimulator(deviceId: string, sim: Simulator): Simulator {
  const prev = _simulators.get(deviceId)
  if (prev && prev !== sim) {
    try {
      prev.stop()
    } catch {
      // ignore
    }
  }
  _simulators.set(deviceId, sim)
  return sim
}

export function removeSimulator(deviceId: string): void {
  const prev = _simulators.get(deviceId)
  if (prev) {
    try {
      prev.stop()
    } catch {
      // ignore
    }
  }
  _simulators.delete(deviceId)
}

export function listSimulators(): Array<{
  deviceId: string
  status: SimulatorStatus
  stats: SimulatorStats
}> {
  return [..._simulators.entries()].map(([deviceId, sim]) => ({
    deviceId,
    status: sim.getStatus(),
    stats: sim.getStats()
  }))
}

/** 模块级门面 — Task 19 暴露给上层（如 step onEnter）的稳定 API。 */

export interface SimulatorStatusView {
  deviceId: string
  state: SimulatorStatus
  host: string
  port: number
  ackCount: number
  nakCount: number
  sentCount: number
  testFrameCount: number
  lastFrame: { direction: string; ts: number; text: string } | null
}

/** 按 deviceId 启动一个已注册的 simulator；未注册则抛错。 */
export function startSimulator(deviceId: string): SimulatorStatusView {
  const sim = _simulators.get(deviceId)
  if (!sim) {
    throw new Error(
      `[mllp/simulator] startSimulator: no Simulator registered for deviceId=${deviceId}; call setSimulator first`
    )
  }
  sim.start()
  return statusSimulator(deviceId)
}

/** 按 deviceId 停掉一个 simulator；未注册视为幂等空操作。 */
export function stopSimulator(deviceId: string): void {
  const sim = _simulators.get(deviceId)
  if (sim) sim.stop()
}

/** 按 deviceId 取状态摘要。 */
export function statusSimulator(deviceId: string): SimulatorStatusView {
  const sim = _simulators.get(deviceId)
  if (!sim) {
    throw new Error(
      `[mllp/simulator] statusSimulator: no Simulator registered for deviceId=${deviceId}`
    )
  }
  const stats = sim.getStats()
  return {
    deviceId: sim.deviceId,
    state: sim.getStatus(),
    host: sim.host,
    port: sim.port,
    ackCount: stats.ackCount,
    nakCount: stats.nakCount,
    sentCount: stats.sentCount,
    testFrameCount: stats.testFrameCount,
    lastFrame: null
  }
}

/** 列出所有已注册 simulator 的 deviceId 集合。 */
export function listSimulatorDevices(): string[] {
  return [..._simulators.keys()]
}

/** 测试用：清空所有 simulator。 */
export function _resetSimulatorsForTest(): void {
  for (const sim of _simulators.values()) {
    try {
      sim.stop()
    } catch {
      // ignore
    }
  }
  _simulators.clear()
}
