/**
 * Graceful shutdown 编排（Task 15）。
 *
 * 触发顺序（每个步骤都吞掉内部异常，不阻断后续步骤）：
 *   1) HTTP server.close() —— 同时关闭挂在 server 上的 WebSocketServer；
 *   2) simulators.stopAll() —— 逐个 stop() 所有在跑的 MLLP Simulator；
 *   3) store.close() —— better-sqlite3 同步 close（幂等）。
 *
 * 触发源：
 *   - SIGTERM / SIGINT（信号）→ process.exit(0)
 *   - uncaughtException / unhandledRejection → 写 error.log → process.exit(1)
 *   - 手工调用（tests / 健康探针）→ 由调用方决定 exit code
 *
 * 超时：`shutdownTimeoutMs`（默认 5000ms）后强制 process.exit(1)，
 * 避免 simulator 卡在重连退避上导致进程挂住。
 *
 * 幂等：第二次调用直接返回当前状态，不再跑三步关闭。
 */

import type { Server } from 'node:http'
import { appendFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { listSimulators, getSimulator } from '../mllp/simulator.js'

export interface ShutdownDeps {
  server: Server
  /** SQLite store（getStore()）；null 时跳过 db 关闭。 */
  store?: { close: () => void } | null
  /** simulator 聚合；null 时跳过 simulator 关闭。 */
  simulators?: { stopAll: () => void } | null
  /** 错误日志路径（用于 uncaughtException / unhandledRejection）。 */
  errorLogPath?: string
  /** 关闭超时（ms）；超时则 process.exit(1) 强退。默认 5000。 */
  shutdownTimeoutMs?: number
}

export interface ShutdownState {
  triggered: boolean
  finished: boolean
  reason: string
  startedAt: number
  finishedAt: number | null
  error?: string
}

let _state: ShutdownState | null = null

export function getShutdownState(): ShutdownState | null {
  return _state
}

export function _resetShutdownStateForTest(): void {
  _state = null
}

function defaultErrorLogPath(): string {
  return path.resolve(process.cwd(), 'logs', 'error.log')
}

async function appendErrorLog(filePath: string, line: string): Promise<void> {
  try {
    await mkdir(path.dirname(filePath), { recursive: true })
    await appendFile(filePath, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    // swallow — 日志写失败不能让生命周期挂掉
  }
}

export type ShutdownSimulatorAggregator = {
  stopAll: () => void
}

/**
 * 默认 simulator 聚合器：清空 mllp/simulator.ts 的全局 _simulators 注册表，
 * 对每个 running/idle 的实例调 stop()。
 */
export function defaultSimulatorAggregator(): ShutdownSimulatorAggregator {
  return {
    stopAll: () => {
      for (const summary of listSimulators()) {
        const sim = getSimulator(summary.deviceId)
        if (!sim) continue
        const status = sim.getStatus()
        if (status === 'running' || status === 'idle') {
          try {
            sim.stop()
          } catch (err) {
            console.error(
              '[lifecycle] simulator.stop failed for deviceId=%s: %s',
              summary.deviceId,
              (err as Error).message
            )
          }
        }
      }
    }
  }
}

/**
 * 执行一次关闭序列；幂等。可被测试直接调用。
 * 返回关闭状态（包含耗时与错误信息）。
 */
export async function performShutdown(
  deps: ShutdownDeps,
  reason: string
): Promise<ShutdownState> {
  if (_state?.triggered) {
    return _state
  }
  const startedAt = Date.now()
  _state = {
    triggered: true,
    finished: false,
    reason,
    startedAt,
    finishedAt: null
  }
  const timeoutMs = deps.shutdownTimeoutMs ?? 5000

  // 超时强退：unref 防止自己成为事件循环里的常驻句柄
  const forceTimer = setTimeout(() => {
    console.error(`[lifecycle] shutdown timeout ${timeoutMs}ms exceeded; force exit(1)`)
    process.exit(1)
  }, timeoutMs)
  forceTimer.unref()

  let capturedError: string | null = null

  try {
    // 1) HTTP server（同时关闭 WSS）
    await new Promise<void>((resolve) => {
      try {
        deps.server.close((err) => {
          if (err) {
            capturedError = err.message
            console.error('[lifecycle] server.close error: %s', err.message)
          }
          resolve()
        })
      } catch (err) {
        capturedError = (err as Error).message
        console.error('[lifecycle] server.close threw: %s', (err as Error).message)
        resolve()
      }
    })

    // 2) simulators
    if (deps.simulators) {
      try {
        deps.simulators.stopAll()
      } catch (err) {
        console.error(
          '[lifecycle] simulators.stopAll threw: %s',
          (err as Error).message
        )
        capturedError = capturedError ?? (err as Error).message
      }
    }

    // 3) store
    if (deps.store) {
      try {
        deps.store.close()
      } catch (err) {
        console.error('[lifecycle] store.close threw: %s', (err as Error).message)
        capturedError = capturedError ?? (err as Error).message
      }
    }
  } finally {
    if (_state) {
      _state.finished = true
      _state.finishedAt = Date.now()
      if (capturedError) _state.error = capturedError
    }
    clearTimeout(forceTimer)
    console.log(
      `[lifecycle] shutdown complete reason=${reason} duration=${
        _state && _state.finishedAt ? _state.finishedAt - _state.startedAt : 0
      }ms`
    )
  }
  return _state as ShutdownState
}

/**
 * 注册 SIGTERM/SIGINT/uncaughtException/unhandledRejection 监听器，
 * 触发 performShutdown 并按 reason 选 exit code。
 *
 * 返回 trigger 函数：手工触发（reason='manual:<x>'）；不调 process.exit，
 * 由调用方决定是否退出（便于测试）。
 */
export function setupGracefulShutdown(deps: ShutdownDeps): (reason: string) => Promise<ShutdownState> {
  const errorLogPath = deps.errorLogPath ?? defaultErrorLogPath()

  const trigger = (reason: string): Promise<ShutdownState> => {
    return performShutdown(deps, reason).then((state) => {
      if (reason === 'uncaughtException' || reason === 'unhandledRejection') {
        // 给 stdout / stderr flush 的时间
        setImmediate(() => process.exit(1))
      } else if (reason.startsWith('signal:')) {
        setImmediate(() => process.exit(0))
      }
      // 'manual:*' 由调用方决定是否 exit
      return state
    })
  }

  process.on('SIGTERM', () => {
    console.log('[lifecycle] signal=SIGTERM')
    void trigger('signal:SIGTERM')
  })
  process.on('SIGINT', () => {
    console.log('[lifecycle] signal=SIGINT')
    void trigger('signal:SIGINT')
  })
  process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', err)
    void appendErrorLog(
      errorLogPath,
      `uncaughtException: ${err.stack ?? err.message}`
    )
    void trigger('uncaughtException')
  })
  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.stack ?? reason.message : String(reason)
    console.error('[unhandledRejection]', msg)
    void appendErrorLog(errorLogPath, `unhandledRejection: ${msg}`)
    void trigger('unhandledRejection')
  })

  return trigger
}
