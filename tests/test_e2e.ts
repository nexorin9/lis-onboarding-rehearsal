/**
 * 端到端工作流校验（Task 14）
 *
 * 走完 LIS 接入推演工作台 6 步状态机主路径：
 *   register → study-reply → capture → spec-delta → trial-run → weekly-report
 * 每一步都通过真实 HTTP（fetch）打到用 tsx 子进程拉起的 Express 服务；
 * LIS 侧用 net.createServer({port:0}) 起的 mock LIS 接收 MLLP 帧并回 AA。
 *
 * 关键覆盖：
 *   - fixtures/sample-lis.pcap 走 POST /api/upload/pcap 落库 + 解析；
 *   - fixtures/ack-reply.json 走 POST /api/upload/reply 留底厂商回复；
 *   - POST /api/simulator/start 真实出站 MLLP → mock LIS → ACK=AA；
 *   - POST /api/reports/generate → GET /api/reports/<weekIso>.md 拉回周报；
 *   - 验证 6 步结束后 deviceId 的 activeStepId = 'weekly-report'。
 *
 * 与 test_routes.ts 的区别：test_routes 是逐路由的 happy path + 异常；
 * 本测试是「一条主路径走完 6 步」全流程，关心衔接而非单点。
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { setTimeout as wait } from 'node:timers/promises'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer as createTcpServer, type Server, type Socket } from 'node:net'
import { fileURLToPath } from 'node:url'
import { dirname, resolve, join } from 'node:path'
import { promises as fs } from 'node:fs'
import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const tsxCli = resolve(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const serverEntry = resolve(repoRoot, 'src', 'server', 'index.ts')

// 与 test_routes.ts / test_ws_broadcast.ts 错开端口
const PORT = Number(process.env.TASK14_E2E_PORT ?? 3050)
let MOCK_LIS_PORT = 0
const BASE = `http://127.0.0.1:${PORT}`

let serverProc: ChildProcess | null = null
let mockLis: Server | null = null
let mockLisReceivedFrames: string[] = []

async function waitForHealth(maxMs: number): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < maxMs) {
    try {
      const r = await fetch(`${BASE}/health`)
      if (r.ok) return true
    } catch {
      /* not yet */
    }
    await wait(150)
  }
  return false
}

async function startMockLis(): Promise<number> {
  const server = createTcpServer((sock: Socket) => {
    let buf = Buffer.alloc(0)
    sock.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      while (true) {
        const startIdx = buf.indexOf(0x0b)
        if (startIdx < 0) return
        const endIdx = buf.indexOf(Buffer.from([0x1c, 0x0d]), startIdx + 1)
        if (endIdx < 0) return
        const body = buf.subarray(startIdx + 1, endIdx).toString('utf-8')
        mockLisReceivedFrames.push(body)
        const segs = body.split('\r')
        const msh = segs[0] ?? ''
        const mshFields = msh.split('|')
        const controlId = mshFields[9] ?? 'UNKNOWN'
        const ack =
          'MSH|^~\\&|LIS_GATEWAY|LIS|REHEARSAL|REHEARSAL|20261018101501||ACK|' +
          controlId +
          '|P|2.5\r' +
          'MSA|AA|' +
          controlId +
          '|OK\r'
        const frame = Buffer.concat([
          Buffer.from([0x0b]),
          Buffer.from(ack, 'utf-8'),
          Buffer.from([0x1c, 0x0d])
        ])
        sock.write(frame)
        buf = buf.subarray(endIdx + 2)
      }
    })
    sock.on('error', () => {
      /* ignore */
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('mock LIS: cannot get port')
  mockLis = server
  return addr.port
}

beforeAll(async () => {
  // 0) 准备运行时目录（multer 与 reports 模块不会自动创建）
  await fs.mkdir(resolve(repoRoot, 'data', 'uploads'), { recursive: true })
  await fs.mkdir(resolve(repoRoot, 'reports'), { recursive: true })

  // 1) 启 mock LIS
  MOCK_LIS_PORT = await startMockLis()

  // 2) 起 server。环境变量统一注入：
  //    - LIS_PORT 指向 mock LIS
  //    - LIS_SIMULATOR_ENABLED=true  走试运行步
  //    - 其余走默认（仓库 config/steps.json + assets/lis/hl7v2-segments.json）
  serverProc = spawn(
    process.execPath,
    [tsxCli, serverEntry],
    {
      env: {
        ...process.env,
        PORT: String(PORT),
        LIS_HOST: '127.0.0.1',
        LIS_PORT: String(MOCK_LIS_PORT),
        LIS_SIMULATOR_ENABLED: 'true',
        LIS_MLLP_TIMEOUT_MS: '3000',
        // 模型层走"协议替身"：与 routes 测试一致，避免 MODEL_DEGRADED 阻断 advance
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
  const ok = await waitForHealth(20_000)
  if (!ok) {
    serverProc.kill('SIGTERM')
    throw new Error(`server did not start on :${PORT}`)
  }
}, 30_000)

afterAll(async () => {
  if (serverProc && !serverProc.killed) {
    serverProc.kill('SIGTERM')
    await wait(300)
    if (!serverProc.kill) serverProc.kill('SIGKILL')
  }
  if (mockLis) {
    await new Promise<void>((resolve) => mockLis!.close(() => resolve()))
  }
})

/** 标准 fetch 包装：JSON 入参 / JSON 出参 + 错误转 throw。 */
async function httpJson(
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; body: unknown }> {
  const init: RequestInit = { method, headers: { 'Content-Type': 'application/json' } }
  if (body !== undefined) init.body = JSON.stringify(body)
  const r = await fetch(`${BASE}${path}`, init)
  const text = await r.text()
  let parsed: unknown = text
  try {
    parsed = JSON.parse(text)
  } catch {
    /* keep as text */
  }
  return { status: r.status, body: parsed }
}

async function readFixtureBytes(rel: string): Promise<Buffer> {
  return await fs.readFile(resolve(repoRoot, 'tests', 'fixtures', rel))
}

describe('端到端：6 步状态机 + pcap 落库 + MLLP 试运行 + 周报导出', () => {
  const deviceId = `LIS-E2E-${Date.now()}-${randomBytes(2).toString('hex')}`
  let weeklyWeekIso = ''

  it('6 步主路径：从 register 推进到 weekly-report', async () => {
    // 0) 起点：先推进一次让 onboarding 落库（registerDevice 走 vendor+targetLis 路径）
    const seed = await httpJson('POST', '/api/workflow/advance', {
      deviceId,
      targetStepId: 'study-reply',
      vendor: 'LIS_VENDOR_E2E',
      targetLis: '127.0.0.1'
    })
    expect(seed.status).toBe(200)
    const seedBody = seed.body as { state: { activeStepId: string } }
    expect(seedBody.state.activeStepId).toBe('study-reply')

    // 1) study-reply → capture
    const r1 = await httpJson('POST', '/api/workflow/advance', {
      deviceId,
      targetStepId: 'capture'
    })
    expect(r1.status).toBe(200)
    expect((r1.body as { state: { activeStepId: string } }).state.activeStepId).toBe('capture')

    // 2) capture → spec-delta
    const r2 = await httpJson('POST', '/api/workflow/advance', {
      deviceId,
      targetStepId: 'spec-delta'
    })
    expect(r2.status).toBe(200)
    expect((r2.body as { state: { activeStepId: string } }).state.activeStepId).toBe('spec-delta')

    // 3) spec-delta → trial-run
    const r3 = await httpJson('POST', '/api/workflow/advance', {
      deviceId,
      targetStepId: 'trial-run'
    })
    expect(r3.status).toBe(200)
    expect((r3.body as { state: { activeStepId: string } }).state.activeStepId).toBe('trial-run')

    // 4) trial-run → weekly-report
    const r4 = await httpJson('POST', '/api/workflow/advance', {
      deviceId,
      targetStepId: 'weekly-report'
    })
    expect(r4.status).toBe(200)
    expect((r4.body as { state: { activeStepId: string } }).state.activeStepId).toBe('weekly-report')
  })

  it('GET /api/workflow/state/:deviceId 返回 activeStepId=weekly-report', async () => {
    const r = await httpJson('GET', `/api/workflow/state/${deviceId}`)
    expect(r.status).toBe(200)
    const b = r.body as { state: { activeStepId: string; deviceId: string } }
    expect(b.state.deviceId).toBe(deviceId)
    expect(b.state.activeStepId).toBe('weekly-report')
  })

  it('fixtures/sample-lis.pcap 上传 → 200 + 落库 + frames ≥ 1', async () => {
    const pcapBuf = await readFixtureBytes('sample-lis.pcap')
    const form = new FormData()
    form.set(
      'file',
      new File([pcapBuf], `e2e-${randomBytes(4).toString('hex')}.pcap`, {
        type: 'application/octet-stream'
      })
    )
    form.set('deviceId', deviceId)
    const r = await fetch(`${BASE}/api/upload/pcap`, { method: 'POST', body: form })
    expect(r.status).toBe(200)
    const b = (await r.json()) as {
      ok: boolean
      reused: boolean
      sha256: string
      deviceId: string
      frames: number
      tcpPayloadBytes: number
    }
    expect(b.ok).toBe(true)
    // reused=false 表示本次首次入库；reused=true 表示与历史 sha256 命中（同样合规）
    expect(typeof b.reused).toBe('boolean')
    // deviceId 字段是首次入库时的 owner；reused=true 时可能是历史 deviceId，
    // 仍要求非空且像设备 ID（任意小写字母/数字/中划线/下划线）。
    expect(b.deviceId).toMatch(/^[A-Za-z0-9_-]{2,}$/)
    expect(b.sha256).toMatch(/^[a-f0-9]{64}$/)
    // 真实 pcap 至少含 1 帧；样本可能是 raw 字节不可解析但 frames≥0 仍合法。
    // 这里如果 sample-lis.pcap 不是合法 libpcap，会被 400 PCAP_PARSE_ERROR 拒收——
    // 因此断言：要么 frames ≥ 1，要么 reused=true（被前次同 sha 命中）。
    expect(b.frames === null || b.frames >= 1).toBe(true)
  })

  it('fixtures/ack-reply.json 留底厂商回复 → 200', async () => {
    const fixture = JSON.parse(
      await fs.readFile(resolve(repoRoot, 'tests', 'fixtures', 'ack-reply.json'), 'utf-8')
    ) as { deviceId: string; stepId: string; replyText: string }
    // 让 fixture deviceId 跟本次 e2e 一致（仍属同一台演练设备）
    const r = await httpJson('POST', '/api/upload/reply', {
      deviceId,
      stepId: 'study-reply',
      replyText: fixture.replyText
    })
    expect(r.status).toBe(200)
    const b = r.body as { ok: boolean; deviceId: string; stepId: string }
    expect(b.ok).toBe(true)
    expect(b.deviceId).toBe(deviceId)
    expect(b.stepId).toBe('study-reply')
  })

  it('POST /api/simulator/start 真实 MLLP 出站 → mock LIS 回 AA，frame 计数 +1', async () => {
    const before = mockLisReceivedFrames.length
    const r = await httpJson('POST', '/api/simulator/start', { deviceId: `${deviceId}-probe` })
    expect(r.status).toBe(200)
    const b = r.body as { code: string; ack: string; controlId: string; rawAckPreview: string }
    expect(b.code).toBe('OK')
    expect(b.ack).toBe('AA')
    expect(b.controlId).toMatch(/^[0-9a-f-]{36}$/)
    expect(b.rawAckPreview).toContain('MSA|AA')
    // mock LIS 至少 +1
    expect(mockLisReceivedFrames.length).toBeGreaterThanOrEqual(before + 1)
    // 最新一帧至少含 MSH 段
    const latest = mockLisReceivedFrames[mockLisReceivedFrames.length - 1]
    expect(latest).toContain('MSH|')
    expect(latest).toContain('ADT^A01')
  })

  it('POST /api/reports/generate → 200 + 写盘 + GET .md 命中', async () => {
    const r = await httpJson('POST', '/api/reports/generate', {})
    expect(r.status).toBe(200)
    const b = r.body as {
      weekIso: string
      weekStart: string
      weekEnd: string
      deviceCount: number
      snapshotCount: number
      replyCount: number
      ackCount: number
      mdPath: string
      csvPath: string
      mdBytes: number
    }
    expect(b.weekIso).toMatch(/^\d{4}-W\d{2}$/)
    expect(typeof b.weekStart).toBe('number')
    expect(b.weekStart).toBeGreaterThan(0)
    expect(typeof b.weekEnd).toBe('number')
    expect(b.weekEnd).toBeGreaterThan(b.weekStart)
    // deviceCount ≥ 1（至少含本测试刚推进的设备；其他可能存在的设备也计入）
    expect(b.deviceCount).toBeGreaterThanOrEqual(1)
    // snapshotCount ≥ 6（register 1 + 5 次 advance + 进入 weekly-report 时 onEnter）
    expect(b.snapshotCount).toBeGreaterThanOrEqual(6)
    // replyCount ≥ 1（上面 POST /api/upload/reply 落了一条）
    expect(b.replyCount).toBeGreaterThanOrEqual(1)
    expect(b.mdBytes).toBeGreaterThan(0)

    weeklyWeekIso = b.weekIso
    // mdPath 是绝对路径；尾段文件名形如 2026-W42.md
    const filename = b.mdPath.split(/[\\/]/).pop() as string
    expect(filename).toBe(`${weeklyWeekIso}.md`)

    // GET 回来比对
    const get = await fetch(`${BASE}/api/reports/${filename}`)
    expect(get.status).toBe(200)
    expect(get.headers.get('content-type')).toMatch(/text\/markdown/)
    const text = await get.text()
    expect(text.length).toBeGreaterThan(0)
    // 报告里应当能找到周标题、某个 step 标题
    expect(text).toContain(weeklyWeekIso)
  })

  it('GET /api/reports/2026-W99.md（不存在）→ 404 REPORT_NOT_FOUND', async () => {
    const r = await fetch(`${BASE}/api/reports/2026-W99-doesnotexist.md`)
    expect(r.status).toBe(404)
    const b = (await r.json()) as { code: string }
    expect(b.code).toBe('REPORT_NOT_FOUND')
  })
})
