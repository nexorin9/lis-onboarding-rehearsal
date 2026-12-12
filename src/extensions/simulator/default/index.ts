/**
 * simulator.default extension factory — Task 9 + Task 19
 *
 * 唯一职责：从 env 抽取 host/port/timeout/enabled，构造一个 Simulator 实例
 * 交给 registry.load()。
 *
 * Task 19 起，env 派生的可内省字段（host / port / timeoutMs / enabled）
 * 都被 Simulator 以 readonly 形式暴露在自身上，调用方可直接 c.host / c.port
 * 读取而无需再翻 opts。
 *
 * 验收对齐：
 *   - tests/test_extensions.ts: env 完整 / env 缺失 / env 不是对象 三组断言
 *   - tests/test_simulator.ts:    端到端 fake LIS 联机 + ACK/NAK 计数
 */

import { Simulator, type SimulatorOptions } from '../../../mllp/simulator.js'

export interface EnvVars {
  LIS_HOST?: string
  LIS_PORT?: number | string
  LIS_MLLP_TIMEOUT_MS?: number | string
  LIS_SIMULATOR_ENABLED?: boolean | string
  LIS_SIMULATOR_INTERVAL_MS?: number | string
  [k: string]: unknown
}

function readHost(env: EnvVars): string {
  const v = env.LIS_HOST
  if (typeof v === 'string' && v.length > 0) return v
  return '127.0.0.1'
}

function readPort(env: EnvVars): number {
  const v = env.LIS_PORT
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v)
  if (typeof v === 'string' && v.length > 0) {
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) return Math.floor(n)
  }
  return 2575
}

function readTimeoutMs(env: EnvVars): number {
  const v = env.LIS_MLLP_TIMEOUT_MS
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v)
  if (typeof v === 'string' && v.length > 0) {
    const n = Number(v)
    if (Number.isFinite(n) && n > 0) return Math.floor(n)
  }
  return 5000
}

function readEnabled(env: EnvVars): boolean {
  const v = env.LIS_SIMULATOR_ENABLED
  if (v === true) return true
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true
  }
  return false
}

function readIntervalMs(env: EnvVars): number | undefined {
  const v = env.LIS_SIMULATOR_INTERVAL_MS
  if (typeof v === 'number' && Number.isFinite(v) && v >= 1) return Math.floor(v)
  if (typeof v === 'string' && v.length > 0) {
    const n = Number(v)
    if (Number.isFinite(n) && n >= 1) return Math.floor(n)
  }
  return undefined
}

export const simulatorExtension = {
  id: 'default-simulator',
  kind: 'simulator' as const,
  /**
   * 构造一个 Simulator；env 缺失字段用默认 127.0.0.1:2575/5000ms/disabled。
   * enabled 来自 LIS_SIMULATOR_ENABLED — 缺省视为关闭。
   */
  createMllpClient(env: EnvVars, deviceId?: string): Simulator {
    if (!env || typeof env !== 'object') {
      throw new TypeError('simulator.default.createMllpClient: env must be object')
    }
    const did = deviceId && deviceId.length > 0 ? deviceId : 'unknown-device'
    const opts: SimulatorOptions = {
      deviceId: did,
      host: readHost(env),
      port: readPort(env),
      ackTimeoutMs: readTimeoutMs(env),
      enabled: readEnabled(env),
      maxRetries: 3,
      retryBaseMs: 200
    }
    const interval = readIntervalMs(env)
    if (interval !== undefined) opts.testFrameIntervalMs = interval
    return new Simulator(opts)
  }
}

export default simulatorExtension
