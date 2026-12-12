/**
 * 端到端 ws 广播验证：连 ws → 服务端 HTTP /api/workflow/advance 触发
 * PubSub ACTIVE_STEP_CHANGED → 客户端 < 200ms 内收到。
 *
 * 在 Windows 上 `spawn('npx', ...)` 会因 npx.cmd shim 报 ENOENT，
 * 改为直接 spawn node 调 tsx 的 JS 入口（不走 .cmd shim）。
 */

import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { setTimeout as wait } from 'node:timers/promises'
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import WebSocket from 'ws'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const tsxCli = resolve(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const serverEntry = resolve(repoRoot, 'src', 'server', 'index.ts')

const PORT = Number(process.env.TASK4_WS_PORT ?? 3019)
const BASE = `http://127.0.0.1:${PORT}`
const WS_URL = `ws://127.0.0.1:${PORT}/ws`

let serverProc: ChildProcess | null = null

async function waitForHealth(maxMs: number): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < maxMs) {
    try {
      const r = await fetch(`${BASE}/health`)
      if (r.ok) return true
    } catch {
      // not yet
    }
    await wait(150)
  }
  return false
}

beforeAll(async () => {
  serverProc = spawn(
    process.execPath, // node
    [tsxCli, serverEntry],
    {
      env: {
        ...process.env,
        PORT: String(PORT),
        // 模型层走"协议替身"：与 routes/e2e 一致，避免 MODEL_DEGRADED 阻断 advance
        MODEL_BASE_URL: 'http://127.0.0.1:1/v1',
        MODEL_API_KEY: 'test-key-not-real',
        MODEL_MOCK_RESPONSES: 'ok',
        MODEL_NAME: 'mock-test'
      },
      stdio: 'pipe',
      cwd: repoRoot
    }
  )
  serverProc.stdout?.on('data', () => {
    /* swallow */
  })
  serverProc.stderr?.on('data', () => {
    /* swallow */
  })
  const ok = await waitForHealth(15_000)
  if (!ok) {
    serverProc.kill('SIGTERM')
    throw new Error(`server did not start on :${PORT}`)
  }
}, 25_000)

afterAll(async () => {
  if (serverProc && !serverProc.killed) {
    serverProc.kill('SIGTERM')
    await wait(300)
    if (!serverProc.killed) serverProc.kill('SIGKILL')
  }
})

describe('ws broadcast round-trip', () => {
  it('ACTIVE_STEP_CHANGED reaches subscriber within 200ms after /api/workflow/advance', async () => {
    const ws = new WebSocket(WS_URL)
    const messages: { event: string; ts: number; receivedAt: number }[] = []
    const ready = new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', (err) => reject(err))
    })
    ws.on('message', (raw) => {
      try {
        const m = JSON.parse(raw.toString()) as { event: string; ts: number }
        messages.push({ event: m.event, ts: m.ts, receivedAt: Date.now() })
      } catch {
        // ignore
      }
    })
    await ready

    // 等 hello 帧
    await wait(80)
    const hello = messages.find((m) => m.event === 'hello')
    expect(hello).toBeDefined()

    const deviceId = `LIS-WS-${Date.now()}`
    const t0 = Date.now()
    const adv = await fetch(`${BASE}/api/workflow/advance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, targetStepId: 'study-reply' })
    })
    expect(adv.status).toBe(200)
    const advBody = (await adv.json()) as { ok: boolean; step: { id: string } }
    expect(advBody.ok).toBe(true)
    expect(advBody.step.id).toBe('study-reply')

    // 等待 ACTIVE_STEP_CHANGED 帧
    const deadline = t0 + 1500
    let activeEvent: { ts: number; receivedAt: number } | null = null
    while (Date.now() < deadline) {
      const m = messages.find(
        (x) => x.event === 'ACTIVE_STEP_CHANGED' && x.receivedAt >= t0
      )
      if (m) {
        activeEvent = m
        break
      }
      await wait(15)
    }
    expect(activeEvent).not.toBeNull()
    const latency = (activeEvent as unknown as { receivedAt: number }).receivedAt - t0
    // eslint-disable-next-line no-console
    console.log(`[task4-ws] round-trip latency = ${latency}ms`)
    expect(latency).toBeLessThan(200)

    ws.close(1000, 'test-done')
  }, 12_000)

  it('rate limit: 6 connections from same remote within 1s, oldest superseded', async () => {
    const sockets: WebSocket[] = []
    const opens: Promise<void>[] = []
    for (let i = 0; i < 6; i++) {
      const ws = new WebSocket(WS_URL)
      sockets.push(ws)
      opens.push(
        new Promise<void>((resolve, reject) => {
          ws.once('open', () => resolve())
          ws.once('error', (err) => reject(err))
        })
      )
    }
    await Promise.all(opens)
    // 等服务端 enforceRateLimit 跑完
    await wait(400)

    // 第 1 个 socket 应当被服务端关掉
    const first = sockets[0] as WebSocket
    const closeInfo: { code: number; reason: string } = await new Promise((resolve) => {
      if (first.readyState === WebSocket.CLOSED) {
        first.once('close', (code, reason) => resolve({ code, reason: reason.toString() }))
        // 再给一次机会
        setTimeout(() => resolve({ code: 0, reason: 'no-close-event-after-already-closed' }), 200)
        return
      }
      first.once('close', (code, reason) => resolve({ code, reason: reason.toString() }))
      setTimeout(() => resolve({ code: 0, reason: 'timeout' }), 1500)
    })
    // eslint-disable-next-line no-console
    console.log(`[task4-rl] first-socket close = ${JSON.stringify(closeInfo)}`)
    // 服务端 enforceRateLimit 在第 6 个连接到来时把第 1 个 force close，
    // close code 应当是 1013（rate-limit-superseded）或 1011/4xxx，至少是 closed 状态
    expect(closeInfo.reason).not.toBe('timeout')

    for (const ws of sockets) {
      try {
        if (ws.readyState !== WebSocket.CLOSED) ws.close(1000, 'test-done')
      } catch {
        // ignore
      }
    }
  }, 10_000)
})
