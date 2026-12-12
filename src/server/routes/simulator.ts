/**
 * Simulator HTTP 入口 — Task 9
 *
 * 试运行步的真实出站路径：浏览器 POST /api/simulator/start 后，
 * 服务端在 LIS_HOST:LIS_PORT 起 MLLP 客户端，发一帧 HL7 探针
 * （onEnterCommand = open_mllp_connection），等 ACK，再把每帧
 * MLLP_FRAME 事件通过工作流 PubSub 推给前端。
 *
 * 路由：
 *   - POST /api/simulator/start
 *       body: { deviceId: string }
 *       校验 LIS_SIMULATOR_ENABLED；用 extensions.load('simulator', null,
 *       { env, deviceId }) 拿到真实 Simulator；调 start() + sendOnce(probe)。
 *       状态码：200（ACK 收到 / NAK 收到均 200，body 里 ack 区分），
 *              400 缺 deviceId；403 LIS_SIMULATOR_ENABLED=false；502 连不上；5xx 其他
 *   - POST /api/simulator/stop
 *       body: { deviceId: string }
 *       关闭对应 deviceId 的 Simulator；返回最终 stats。
 *       状态码：200；400 缺 deviceId；404 未在跑
 *   - GET  /api/simulator/status
 *       返回所有 deviceId 当前的 Simulator 列表与 stats。
 *   - GET  /api/simulator/status/:deviceId
 *       返回单个 deviceId 的状态与 stats。
 *
 * 设计取向：
 *   - **不偷偷重试**：单次 sendOnce 不在 route 层加重试；
 *     重试由 Simulator 在 connect 阶段自管。
 *   - **不写业务 message**：probe HL7 由 route 拼一行 MSH-ping（学术性），
 *     真实业务 ORU/ADT 由后续 task（trial 业务流）落盘。
 */

import { Router, type Request, type Response } from 'express'
import { randomUUID } from 'node:crypto'

import { readConfig } from '../config.js'
import { load as loadExtension, type EnvVars } from '../../extensions/registry.js'
import {
  getSimulator,
  listSimulators,
  removeSimulator,
  setSimulator,
  type SimulatorStats,
  type SimulatorStatus
} from '../../mllp/simulator.js'
import type { Simulator as SimulatorClass } from '../../mllp/simulator.js'

export const simulatorRouter: Router = Router()

interface DeviceBody {
  deviceId?: string
}

function readDeviceId(req: Request, res: Response): string | null {
  const body = (req.body ?? {}) as DeviceBody
  const raw = typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
  if (!raw) {
    res.status(400).json({
      code: 'BAD_REQUEST',
      message: 'body.deviceId 必填且非空',
      retryable: false
    })
    return null
  }
  return raw
}

function cfgToEnv(): EnvVars {
  const cfg = readConfig()
  return {
    LIS_HOST: cfg.lis.host,
    LIS_PORT: cfg.lis.port,
    LIS_MLLP_TIMEOUT_MS: cfg.lis.timeoutMs,
    LIS_SIMULATOR_ENABLED: cfg.lis.simulatorEnabled
  }
}

function statsView(s: SimulatorStats): SimulatorStats {
  return { ...s }
}

function statusView(sim: SimulatorClass): {
  deviceId: string
  status: SimulatorStatus
  stats: SimulatorStats
} {
  return {
    deviceId: sim.deviceId,
    status: sim.getStatus(),
    stats: statsView(sim.getStats())
  }
}

/**
 * 探针 HL7 消息 — Task 9 trial-run onEnterCommand = open_mllp_connection。
 * 这是 LIS 接入演练工作台在试运行步首发的"握手探针"，**不是**业务 ORU/ADT。
 * 字段：
 *   - MSH-3..MSH-4  发送 / 接收应用名（固定为 "ONBOARDING_REHEARSAL"）
 *   - MSH-9  "ADT^A01"（先以通用 ADT 作握手，便于对接任意 LIS）
 *   - MSH-10 messageId（UUIDv4 — 与 MllpClient.send 显式同值，
 *     保证服务器侧 ACK 可按 controlId 回填到本探针）
 *   - MSH-12 HL7 v2.5
 *   - PID-3  脱敏样例（首位 6 位 + **** + 后 4 位）："<EXAMPLE_MRN>****0001"
 */
function buildProbeHl7(messageId: string): string {
  const now = new Date()
  const ts =
    now.getUTCFullYear().toString() +
    String(now.getUTCMonth() + 1).padStart(2, '0') +
    String(now.getUTCDate()).padStart(2, '0') +
    String(now.getUTCHours()).padStart(2, '0') +
    String(now.getUTCMinutes()).padStart(2, '0') +
    String(now.getUTCSeconds()).padStart(2, '0')
  const segments: string[] = []
  segments.push(
    [
      'MSH',
      '^~\\&',
      'ONBOARDING_REHEARSAL',
      'REHEARSAL',
      'LIS_GATEWAY',
      'LIS',
      'ADT^A01',
      messageId,
      'P',
      '2.5'
    ].join('|')
  )
  // TS 字段：MSH-7（Message DateTime）
  segments[0] = `MSH|^~\\&|ONBOARDING_REHEARSAL|REHEARSAL|LIS_GATEWAY|LIS|${ts}||ADT^A01|${messageId}|P|2.5`
  segments.push(['EVN', 'A01', ts].join('|'))
  segments.push(['PID', '1', '', '<EXAMPLE_MRN>****0001^^^REHEARSAL^MR', '演练^对接^Q.', '', '', '', '', 'F'].join('|'))
  return segments.join('\r')
}

simulatorRouter.post('/start', async (req: Request, res: Response) => {
  const deviceId = readDeviceId(req, res)
  if (!deviceId) return
  const cfg = readConfig()
  if (!cfg.lis.simulatorEnabled) {
    res.status(403).json({
      code: 'SIMULATOR_DISABLED',
      message: 'LIS_SIMULATOR_ENABLED=false；试运行步不开放（生产环境不接 LIS 网关）',
      deviceId,
      retryable: false
    })
    return
  }
  const env = cfgToEnv()
  let sim: SimulatorClass
  try {
    sim = loadExtension('simulator', null, { env, deviceId }) as SimulatorClass
  } catch (err) {
    res.status(500).json({
      code: 'SIMULATOR_LOAD_FAILED',
      message: err instanceof Error ? err.message : String(err),
      deviceId,
      retryable: false
    })
    return
  }
  setSimulator(deviceId, sim)
  sim.start()
  const messageId = randomUUID()
  try {
    const probe = buildProbeHl7(messageId)
    const r = await sim.sendOnce(probe, messageId)
    res.status(200).json({
      code: 'OK',
      deviceId,
      messageId,
      ack: r.ackType,
      controlId: r.controlId,
      ms: r.latencyMs,
      rawAckPreview: r.rawAck.slice(0, 200),
      stats: statsView(sim.getStats())
    })
  } catch (err) {
    const e = err as Error & { code?: string; phase?: string }
    const status =
      e.code === 'TIMEOUT' ? 504 : e.code === 'NAK_RECEIVED' ? 200 : 502
    res.status(status).json({
      code: e.code ?? 'SIMULATOR_SEND_FAILED',
      message: e.message,
      deviceId,
      messageId,
      phase: e.phase,
      stats: statsView(sim.getStats())
    })
  }
})

simulatorRouter.post('/stop', (req: Request, res: Response) => {
  const deviceId = readDeviceId(req, res)
  if (!deviceId) return
  const sim = getSimulator(deviceId)
  if (!sim) {
    res.status(404).json({
      code: 'SIMULATOR_NOT_FOUND',
      message: `deviceId=${deviceId} 当前无在跑模拟器`,
      deviceId,
      retryable: false
    })
    return
  }
  const finalStats = statsView(sim.getStats())
  removeSimulator(deviceId)
  res.status(200).json({
    code: 'OK',
    deviceId,
    status: 'stopped',
    stats: finalStats
  })
})

simulatorRouter.get('/status', (_req: Request, res: Response) => {
  res.status(200).json({
    code: 'OK',
    simulators: listSimulators()
  })
})

simulatorRouter.get('/status/:deviceId', (req: Request, res: Response) => {
  const did = typeof req.params.deviceId === 'string' ? req.params.deviceId : ''
  const sim = getSimulator(did)
  if (!sim) {
    res.status(404).json({
      code: 'SIMULATOR_NOT_FOUND',
      message: `deviceId=${did} 当前无在跑模拟器`,
      deviceId: did,
      retryable: false
    })
    return
  }
  res.status(200).json({
    code: 'OK',
    ...statusView(sim)
  })
})
