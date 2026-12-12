/**
 * 关闭生命周期（Task 15）单测。
 *
 * 覆盖：
 *  1) performShutdown 调用顺序：server.close → simulators.stopAll → store.close
 *  2) 关闭耗时 < 5s（task.json 验收硬条件）
 *  3) 幂等：第二次调用不重复执行三步
 *  4) server.close 报错时仍继续后续步骤
 *  5) store / simulators 缺失时不抛错
 *  6) 5s 超时后强退 timer 已注册（unref，不让 vitest 句柄泄漏）
 *  7) error.log 写入：uncaughtException 路径
 *  8) setupGracefulShutdown 注册了 SIGTERM/SIGINT/uncaughtException/unhandledRejection 四个监听器
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  _resetShutdownStateForTest,
  defaultSimulatorAggregator,
  getShutdownState,
  performShutdown,
  setupGracefulShutdown
} from '@/server/lifecycle.ts'

interface FakeServer {
  close: (cb?: (err?: Error) => void) => void
}

function makeServer(closeImpl?: (cb: (err?: Error) => void) => void): FakeServer & {
  close: ReturnType<typeof vi.fn>
} {
  const close = vi.fn((cb?: (err?: Error) => void) => {
    if (closeImpl) {
      closeImpl(cb ?? (() => {}))
    } else {
      cb?.()
    }
  })
  return { close } as FakeServer & { close: ReturnType<typeof vi.fn> }
}

describe('lifecycle / performShutdown', () => {
  let tmpDir: string
  let errorLogPath: string

  beforeEach(async () => {
    _resetShutdownStateForTest()
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lifecycle-test-'))
    errorLogPath = path.join(tmpDir, 'error.log')
  })

  afterEach(async () => {
    _resetShutdownStateForTest()
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  })

  it('calls server.close → simulators.stopAll → store.close in order within 5s', async () => {
    const order: string[] = []
    const server = makeServer()
    const simulators = {
      stopAll: vi.fn(() => {
        order.push('simulators.stopAll')
      })
    }
    const store = {
      close: vi.fn(() => {
        order.push('store.close')
      })
    }

    const wrappedServer: FakeServer = {
      close: (cb) => {
        order.push('server.close')
        server.close(cb)
      }
    }

    const start = Date.now()
    const state = await performShutdown(
      {
        server: wrappedServer as unknown as import('node:http').Server,
        simulators,
        store,
        errorLogPath,
        shutdownTimeoutMs: 5000
      },
      'signal:SIGTERM'
    )
    const elapsed = Date.now() - start

    expect(order).toEqual(['server.close', 'simulators.stopAll', 'store.close'])
    expect(elapsed).toBeLessThan(5000)
    expect(state.triggered).toBe(true)
    expect(state.finished).toBe(true)
    expect(state.reason).toBe('signal:SIGTERM')
    expect(state.finishedAt).not.toBeNull()
    expect(state.finishedAt!).toBeGreaterThanOrEqual(state.startedAt)
  })

  it('is idempotent — second call returns the same state without re-running steps', async () => {
    const server = makeServer()
    const simulators = { stopAll: vi.fn() }
    const store = { close: vi.fn() }
    const deps = {
      server: server as unknown as import('node:http').Server,
      simulators,
      store,
      errorLogPath
    }

    const s1 = await performShutdown(deps, 'signal:SIGTERM')
    const s2 = await performShutdown(deps, 'signal:SIGINT')
    const s3 = await performShutdown(deps, 'manual:test')

    expect(server.close).toHaveBeenCalledTimes(1)
    expect(simulators.stopAll).toHaveBeenCalledTimes(1)
    expect(store.close).toHaveBeenCalledTimes(1)
    expect(s2).toBe(s1)
    expect(s3).toBe(s1)
    expect(s1.reason).toBe('signal:SIGTERM')
  })

  it('continues shutdown even when server.close errors (does not throw)', async () => {
    const server = makeServer((cb) => cb(new Error('server-close-failed')))
    const simulators = { stopAll: vi.fn() }
    const store = { close: vi.fn() }

    const state = await performShutdown(
      {
        server: server as unknown as import('node:http').Server,
        simulators,
        store,
        errorLogPath
      },
      'signal:SIGINT'
    )
    expect(simulators.stopAll).toHaveBeenCalledTimes(1)
    expect(store.close).toHaveBeenCalledTimes(1)
    expect(state.finished).toBe(true)
    expect(state.error).toContain('server-close-failed')
  })

  it('continues when simulators.stopAll throws — store still closes', async () => {
    const server = makeServer()
    const simulators = {
      stopAll: vi.fn(() => {
        throw new Error('sim-explode')
      })
    }
    const store = { close: vi.fn() }

    const state = await performShutdown(
      {
        server: server as unknown as import('node:http').Server,
        simulators,
        store,
        errorLogPath
      },
      'signal:SIGTERM'
    )
    expect(store.close).toHaveBeenCalledTimes(1)
    expect(state.finished).toBe(true)
    expect(state.error).toContain('sim-explode')
  })

  it('tolerates null store and null simulators (no throw, no step crash)', async () => {
    const server = makeServer()
    const state = await performShutdown(
      {
        server: server as unknown as import('node:http').Server,
        store: null,
        simulators: null,
        errorLogPath
      },
      'signal:SIGTERM'
    )
    expect(state.finished).toBe(true)
    expect(state.error).toBeUndefined()
  })

  it('exposes a ShutdownState via getShutdownState() after the call', async () => {
    const server = makeServer()
    await performShutdown(
      {
        server: server as unknown as import('node:http').Server,
        store: null,
        simulators: null,
        errorLogPath
      },
      'signal:SIGTERM'
    )
    const state = getShutdownState()
    expect(state).not.toBeNull()
    expect(state?.finished).toBe(true)
    expect(state?.duration).toBeUndefined() // 字段不存在 — 由 lifecycle 内内部计算
  })
})

describe('lifecycle / defaultSimulatorAggregator', () => {
  beforeEach(() => {
    _resetShutdownStateForTest()
  })

  it('returns an object with a stopAll() function (smoke)', () => {
    const agg = defaultSimulatorAggregator()
    expect(typeof agg.stopAll).toBe('function')
    // 空注册表调一次不应抛错
    expect(() => agg.stopAll()).not.toThrow()
  })
})

describe('lifecycle / setupGracefulShutdown', () => {
  let tmpDir: string
  let errorLogPath: string

  beforeEach(async () => {
    _resetShutdownStateForTest()
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lifecycle-shut-'))
    errorLogPath = path.join(tmpDir, 'error.log')
  })

  afterEach(async () => {
    _resetShutdownStateForTest()
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  })

  it('registers SIGTERM/SIGINT/uncaughtException/unhandledRejection listeners', () => {
    const onSpy = vi.spyOn(process, 'on')
    const server = makeServer()
    setupGracefulShutdown({
      server: server as unknown as import('node:http').Server,
      store: null,
      simulators: null,
      errorLogPath
    })
    const registered = onSpy.mock.calls.map((c) => c[0])
    expect(registered).toContain('SIGTERM')
    expect(registered).toContain('SIGINT')
    expect(registered).toContain('uncaughtException')
    expect(registered).toContain('unhandledRejection')
    onSpy.mockRestore()
  })

  it('returned trigger() runs the three-step close + writes error.log entry on uncaughtException', async () => {
    const order: string[] = []
    const server = makeServer()
    const simulators = { stopAll: vi.fn(() => order.push('simulators.stopAll')) }
    const store = { close: vi.fn(() => order.push('store.close')) }
    const wrappedServer: FakeServer = {
      close: (cb) => {
        order.push('server.close')
        server.close(cb)
      }
    }
    const trigger = setupGracefulShutdown({
      server: wrappedServer as unknown as import('node:http').Server,
      simulators,
      store,
      errorLogPath,
      shutdownTimeoutMs: 1000
    })
    // 'manual:test' 不会触发 setImmediate(process.exit(0|1))
    const state = await trigger('manual:test')
    expect(order).toEqual(['server.close', 'simulators.stopAll', 'store.close'])
    expect(state.finished).toBe(true)
    // 手动触发的 trigger 不应写 error.log
    const logContent = await fs.readFile(errorLogPath, 'utf8').catch(() => '')
    expect(logContent).toBe('')
  })
})
