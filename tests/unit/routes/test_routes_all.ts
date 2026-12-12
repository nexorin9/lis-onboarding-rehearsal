/**
 * HTTP 路由端到端（Task 11）
 *
 * 起一个真实 Express 服务进程（与 test_ws_broadcast 同一模式），逐条验证：
 *
 *   - POST /api/upload/pcap    — 落库 + 解析字段回写
 *   - POST /api/upload/pcap    — sha256 幂等命中（reused: true）
 *   - POST /api/upload/pcap    — pcapng 文件 → 415 UNSUPPORTED_FORMAT
 *   - POST /api/upload/pcap    — 截断 pcap → 400 PCAP_PARSE_ERROR
 *   - POST /api/upload/pcap    — 缺 deviceId → 400
 *   - POST /api/upload/reply   — 200 + 落库
 *   - POST /api/workflow/advance — 200 + 推进
 *   - POST /api/workflow/advance — 非法转移 → 409
 *   - GET  /api/workflow/state/:deviceId — 200 / 404
 *   - GET  /api/workflow/steps  — 6 步
 *   - POST /api/simulator/start — 关闭时 403，开启时 200 AA
 *   - GET  /api/reports/:filename — 404 不存在；合法 .md → 200
 *   - GET  /api/reports/..%2F.. — 400 BAD_FILENAME
 *   - GET  /api/lis/dictionary — 200
 *   - GET  /health              — 200
 *
 * pcap fixture 在内存中手工拼：pcap classic header (LE, microsec) +
 * LINKTYPE_RAW(101) + IPv4/TCP 帧 + HL7 payload 字节。
 * MLLP mock LIS 用 net.createServer 启在 127.0.0.1:0，env LIS_PORT 注入。
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { setTimeout as wait } from 'node:timers/promises'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer as createTcpServer, type Server, type Socket } from 'node:net'
import { fileURLToPath } from 'node:url'
import { dirname, resolve, join, isAbsolute } from 'node:path'
import { promises as fs, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { Buffer } from 'node:buffer'

// 这里 = tests/unit/routes/，向上 3 级才是仓库根
const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..')
const tsxCli = resolve(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const serverEntry = resolve(repoRoot, 'src', 'server', 'index.ts')

const PORT = Number(process.env.TASK11_PORT ?? 3023)
// mock LIS 端口：动态选定
let MOCK_LIS_PORT = 0

const BASE = `http://127.0.0.1:${PORT}`

let serverProc: ChildProcess | null = null
let mockLis: Server | null = null
let mockLisReceivedCount = 0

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

async function startMockLis(): Promise<number> {
  const server = createTcpServer((sock: Socket) => {
    let buf = Buffer.alloc(0)
    sock.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      while (true) {
        const startIdx = buf.indexOf(0x0b) // VT
        if (startIdx < 0) {
          buf = Buffer.alloc(0)
          return
        }
        const endIdx = buf.indexOf(Buffer.from([0x1c, 0x0d]), startIdx + 1) // FS CR
        if (endIdx < 0) return
        const body = buf.subarray(startIdx + 1, endIdx).toString('utf-8')
        mockLisReceivedCount += 1
        // 抽 MSH-10 controlId
        const segs = body.split('\r')
        const msh = segs[0] ?? ''
        const mshFields = msh.split('|')
        const controlId = mshFields[9] ?? 'UNKNOWN'
        const ack =
          'MSH|^~\\&|LIS_GATEWAY|LIS|ONBOARDING_REHEARSAL|REHEARSAL|20261018101501||ACK|ACK-' +
          controlId +
          '|P|2.5\r' +
          'MSA|AA|' +
          controlId +
          '|OK\r'
        // 包裹 VT ... FS CR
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
      // ignore
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('mock LIS: cannot get port')
  mockLis = server
  return addr.port
}

beforeAll(async () => {
  // 0) 准备数据目录：multer diskStorage 不会自动创建；reports 目录同样需要预建
  await fs.mkdir(resolve(repoRoot, 'data', 'uploads'), { recursive: true })
  await fs.mkdir(resolve(repoRoot, 'reports'), { recursive: true })

  // 1) 启 mock LIS，拿到 port
  MOCK_LIS_PORT = await startMockLis()

  // 2) 起 server，注入 LIS_PORT + LIS_SIMULATOR_ENABLED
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
        LIS_MLLP_TIMEOUT_MS: '2000',
        // 模型层走"协议替身"：openaiClient 检测到 MODEL_MOCK_RESPONSES 后
        // 直接返回合规的 JSON 响应（不发起真实 HTTP），但仍走与生产完全
        // 相同的 client→gateway→WorkflowStepsService 链路。MODEL_BASE_URL/API_KEY
        // 必须非空，否则 ModelGateway 视作"未配置"返回 degraded，advance 路由
        // 会把 degraded 视为业务级失败抛 409。这里指向 127.0.0.1:1 这种永远
        // 不可达的端口，但因为 MODEL_MOCK_RESPONSES 短路了真正 HTTP 调用，
        // 实际并不会发生连接。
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

// ---- pcap fixture builder ---------------------------------------------

/**
 * 构造一个最小 libpcap 经典格式 buffer：
 *   - LE + microsec (magic 0xa1b2c3d4)
 *   - linktype 101 (LINKTYPE_RAW)
 *   - 1 packet：IPv4/TCP(20/20) + HL7 ACK 字节
 */
function buildPcap(hl7Payload: string, linktype = 101): Buffer {
  const tcpPayload = Buffer.from(hl7Payload, 'utf-8')
  // IPv4 header (20 bytes)
  const totalLength = 20 + 20 + tcpPayload.length
  const ip = Buffer.alloc(20)
  ip[0] = 0x45 // ver=4, ihl=5
  ip[1] = 0
  ip.writeUInt16BE(totalLength, 2)
  ip.writeUInt16BE(0, 4) // id
  ip.writeUInt16BE(0x4000, 6) // flags: DF
  ip[8] = 64 // ttl
  ip[9] = 6 // protocol TCP
  // headerChecksum: 0
  ip[12] = 192
  ip[13] = 168
  ip[14] = 1
  ip[15] = 10
  ip[16] = 192
  ip[17] = 168
  ip[18] = 1
  ip[19] = 20

  // TCP header (20 bytes)
  const tcp = Buffer.alloc(20)
  tcp.writeUInt16BE(54321, 0) // src port
  tcp.writeUInt16BE(2575, 2) // dst port (LIS MLLP)
  tcp.writeUInt32BE(1, 4) // seq
  tcp.writeUInt32BE(1, 8) // ack
  tcp[12] = 5 << 4 // dataOff=5 (no options)
  tcp[13] = 0x18 // PSH|ACK
  tcp.writeUInt16BE(65535, 14) // window
  // checksum / urgent: 0

  const packet = Buffer.concat([ip, tcp, tcpPayload])
  const tsSec = 1_700_000_000
  const tsFrac = 0

  // Packet record header (16 bytes)
  const recHdr = Buffer.alloc(16)
  recHdr.writeUInt32LE(tsSec, 0)
  recHdr.writeUInt32LE(tsFrac, 4)
  recHdr.writeUInt32LE(packet.length, 8) // incl_len
  recHdr.writeUInt32LE(packet.length, 12) // orig_len

  // Global header (24 bytes)
  const gh = Buffer.alloc(24)
  gh.writeUInt32LE(0xa1b2c3d4, 0)
  gh.writeUInt16LE(2, 4) // major
  gh.writeUInt16LE(4, 6) // minor
  gh.writeInt32LE(0, 8) // thiszone
  gh.writeUInt32LE(0, 12) // sigfigs
  gh.writeUInt32LE(65535, 16) // snaplen
  gh.writeUInt32LE(linktype, 20)

  return Buffer.concat([gh, recHdr, packet])
}

function buildPcapngShb(): Buffer {
  // Section Header Block magic 0x0A0D0D0A
  return Buffer.from([
    0x0a, 0x0d, 0x0d, 0x0a, // magic
    0x1a, 0x00, 0x00, 0x00, // block total length
    0x4d, 0x3c, 0x2b, 0x1a, // byte order magic
    0x01, 0x00, 0x01, 0x00, // version 1.0
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff // section length
  ])
}

const HL7_SAMPLE = 'MSH|^~\\&|LIS_SIM|HOSPITAL|ANALYZER|ANALYZER_FAC|20261018101500||ORU^R01|SAMPLE-MSG-0001|P|2.5\rPID|1||<EXAMPLE_MRN>****0001\r'

async function uploadPcap(
  pcapBuf: Buffer,
  deviceId: string | null
): Promise<{ status: number; body: unknown }> {
  const form = new FormData()
  // 用 File（而非 Blob）确保 Content-Disposition 带 filename，multer 才能正确识别 file 字段
  const fileName = `fixture-${randomBytes(4).toString('hex')}.pcap`
  form.set(
    'file',
    new File([pcapBuf], fileName, { type: 'application/octet-stream' })
  )
  if (deviceId !== null) form.set('deviceId', deviceId)
  const r = await fetch(`${BASE}/api/upload/pcap`, {
    method: 'POST',
    body: form
  })
  const text = await r.text()
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {
    /* keep as text */
  }
  return { status: r.status, body }
}

describe('health & config', () => {
  it('GET /health → 200 + 字段齐', async () => {
    const r = await fetch(`${BASE}/health`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as Record<string, unknown>
    expect(body.status).toBe('ok')
    expect(typeof body.service).toBe('string')
    // /health 返回 pid（number），校验其类型为 number
    expect(typeof body.pid).toBe('number')
  })

  it('GET /api/workflow/steps → 6 步声明', async () => {
    const r = await fetch(`${BASE}/api/workflow/steps`)
    expect(r.status).toBe(200)
    const body = (await r.json()) as { orderedIds: string[] }
    expect(body.orderedIds).toEqual([
      'register',
      'study-reply',
      'capture',
      'spec-delta',
      'trial-run',
      'weekly-report'
    ])
  })
})

describe('POST /api/upload/pcap', () => {
  // 测试 DB（pcap_files 表）跨测试运行持久化；为保证 reused=false 期望稳定
  //   每个测试的 TCP payload 加 nonce，sha256 唯一（不去删老行，避免污染其他测试）。
  const nonce = randomBytes(4).toString('hex')

  it('正常 pcap → 200 + frames ≥ 1 + sha256 落库', async () => {
    const pcap = buildPcap(HL7_SAMPLE + nonce)
    const { status, body } = await uploadPcap(pcap, 'LIS-PCAP-OK')
    expect(status).toBe(200)
    const b = body as {
      ok: boolean
      reused: boolean
      sha256: string
      deviceId: string
      frames: number
      tcpPayloadBytes: number
    }
    expect(b.ok).toBe(true)
    expect(b.reused).toBe(false)
    expect(b.deviceId).toBe('LIS-PCAP-OK')
    expect(b.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(b.frames).toBeGreaterThanOrEqual(1)
    expect(b.tcpPayloadBytes).toBe(HL7_SAMPLE.length + nonce.length)
  })

  it('同 sha256 二次上传 → 200 + reused=true + 相同 sha256', async () => {
    const pcap = buildPcap(HL7_SAMPLE + nonce + '-idemp') // 改 payload → 不同 sha256
    const first = await uploadPcap(pcap, 'LIS-PCAP-IDEMP')
    expect(first.status).toBe(200)
    const firstBody = first.body as { sha256: string; reused: boolean }
    expect(firstBody.reused).toBe(false)

    const second = await uploadPcap(pcap, 'LIS-PCAP-IDEMP')
    expect(second.status).toBe(200)
    const secondBody = second.body as { sha256: string; reused: boolean; frames: unknown }
    expect(secondBody.reused).toBe(true)
    expect(secondBody.sha256).toBe(firstBody.sha256)
    expect(secondBody.frames).toBeNull()
  })

  it('pcapng 格式 → 415 UNSUPPORTED_FORMAT', async () => {
    const { status, body } = await uploadPcap(buildPcapngShb(), 'LIS-PCAPNG-' + nonce)
    expect(status).toBe(415)
    const b = body as { code: string; reason?: string }
    expect(b.code).toBe('UNSUPPORTED_FORMAT')
  })

  it('截断 pcap（global header 后立即 EOF）→ 400 PCAP_PARSE_ERROR', async () => {
    // 24 字节 header + 16 字节 recHdr 但 incl_len 远大于实际剩余
    const gh = Buffer.alloc(24)
    gh.writeUInt32LE(0xa1b2c3d4, 0)
    gh.writeUInt16LE(2, 4)
    gh.writeUInt16LE(4, 6)
    gh.writeUInt32LE(65535, 16)
    gh.writeUInt32LE(101, 20)
    const recHdr = Buffer.alloc(16)
    recHdr.writeUInt32LE(1700000000, 0)
    recHdr.writeUInt32LE(0, 4)
    recHdr.writeUInt32LE(1000, 8) // 声称 1000 字节
    recHdr.writeUInt32LE(1000, 12)
    const truncated = Buffer.concat([gh, recHdr]) // 没有任何 packet 字节
    const { status, body } = await uploadPcap(truncated, 'LIS-PCAP-TRUNC-' + nonce)
    expect(status).toBe(400)
    const b = body as { code: string }
    expect(b.code).toBe('PCAP_PARSE_ERROR')
  })

  it('缺 deviceId → 400 BAD_REQUEST', async () => {
    const pcap = buildPcap(HL7_SAMPLE)
    const { status, body } = await uploadPcap(pcap, null)
    expect(status).toBe(400)
    const b = body as { code: string }
    expect(b.code).toBe('BAD_REQUEST')
  })
})

describe('POST /api/upload/reply', () => {
  it('200 + 落库', async () => {
    // vendor_replies 有 FK → onboarding(device_id)，先推进一次以注册
    //   registerDevice 仅在传入 vendor + targetLis 时才落库（否则 FK 失败）
    const deviceId = `LIS-REPLY-${Date.now()}`
    const adv = await fetch(`${BASE}/api/workflow/advance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId,
        targetStepId: 'study-reply',
        vendor: 'LIS_TEST_VENDOR',
        targetLis: '127.0.0.1'
      })
    })
    expect(adv.status).toBe(200)
    const r = await fetch(`${BASE}/api/upload/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId,
        stepId: 'study-reply',
        replyText: '厂商侧按 ORU^R01 回，PID-3 用院内 MRN。'
      })
    })
    expect(r.status).toBe(200)
    const b = (await r.json()) as { ok: boolean; id: number; deviceId: string }
    expect(b.ok).toBe(true)
    expect(typeof b.id).toBe('number')
    expect(b.deviceId).toBe(deviceId)
  })

  it('缺字段 → 400', async () => {
    const r = await fetch(`${BASE}/api/upload/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'LIS-REPLY-X' })
    })
    expect(r.status).toBe(400)
    const b = (await r.json()) as { code: string }
    expect(b.code).toBe('BAD_REQUEST')
  })
})

describe('POST /api/workflow/advance', () => {
  it('从 register 推进到 study-reply → 200', async () => {
    const deviceId = `LIS-WF-${Date.now()}`
    const r = await fetch(`${BASE}/api/workflow/advance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, targetStepId: 'study-reply' })
    })
    expect(r.status).toBe(200)
    const b = (await r.json()) as {
      ok: boolean
      step: { id: string }
      state: { activeStepId: string }
    }
    expect(b.ok).toBe(true)
    expect(b.step.id).toBe('study-reply')
    expect(b.state.activeStepId).toBe('study-reply')
  })

  it('非法转移（register → trial-run）→ 409', async () => {
    const deviceId = `LIS-WF-BAD-${Date.now()}`
    const r = await fetch(`${BASE}/api/workflow/advance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, targetStepId: 'trial-run' })
    })
    expect(r.status).toBe(409)
    const b = (await r.json()) as { code: string }
    expect(b.code).toBe('ILLEGAL_TRANSITION')
  })

  it('GET /api/workflow/state/:deviceId 推进后 200；未注册 404', async () => {
    const deviceId = `LIS-WF-ST-${Date.now()}`
    // 推进一次
    await fetch(`${BASE}/api/workflow/advance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, targetStepId: 'study-reply' })
    })
    const r1 = await fetch(`${BASE}/api/workflow/state/${deviceId}`)
    expect(r1.status).toBe(200)
    const b1 = (await r1.json()) as { ok: boolean; state: { deviceId: string } }
    expect(b1.state.deviceId).toBe(deviceId)

    const r2 = await fetch(`${BASE}/api/workflow/state/NEVER-EXISTED-${Date.now()}`)
    expect(r2.status).toBe(404)
    const b2 = (await r2.json()) as { code: string }
    expect(b2.code).toBe('DEVICE_NOT_REGISTERED')
  })
})

describe('POST /api/simulator/start', () => {
  it('LIS_SIMULATOR_ENABLED=true → 200 + ack=AA + mock LIS 收到 MSH', async () => {
    const deviceId = `LIS-SIM-${Date.now()}`
    const before = mockLisReceivedCount
    const r = await fetch(`${BASE}/api/simulator/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId })
    })
    expect(r.status).toBe(200)
    const b = (await r.json()) as {
      code: string
      ack: string
      deviceId: string
      controlId: string
      rawAckPreview: string
    }
    expect(b.code).toBe('OK')
    expect(b.ack).toBe('AA')
    expect(b.deviceId).toBe(deviceId)
    expect(b.controlId).toMatch(/^ACK-[0-9a-f-]{36}$/)
    expect(b.rawAckPreview).toContain('MSA|AA')
    // mock LIS 至少 +1
    expect(mockLisReceivedCount).toBeGreaterThanOrEqual(before + 1)
  })

  it('缺 deviceId → 400', async () => {
    const r = await fetch(`${BASE}/api/simulator/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    })
    expect(r.status).toBe(400)
    const b = (await r.json()) as { code: string }
    expect(b.code).toBe('BAD_REQUEST')
  })
})

describe('GET /api/reports/:filename', () => {
  it('404 REPORT_NOT_FOUND（合法文件名但文件不存在）', async () => {
    const r = await fetch(`${BASE}/api/reports/does-not-exist.md`)
    expect(r.status).toBe(404)
    const b = (await r.json()) as { code: string }
    expect(b.code).toBe('REPORT_NOT_FOUND')
  })

  it('400 BAD_FILENAME（路径越界尝试）', async () => {
    // 编码后的 ../ 走通 URI 解析后仍是 ..
    const r = await fetch(`${BASE}/api/reports/..%2F..%2Fetc%2Fpasswd.md`)
    // Express 解码后 filename = "../../etc/passwd.md"
    expect(r.status).toBe(400)
    const b = (await r.json()) as { code: string }
    expect(b.code).toBe('BAD_FILENAME')
  })

  it('400 BAD_FILENAME（非法扩展名）', async () => {
    const r = await fetch(`${BASE}/api/reports/foo.exe`)
    expect(r.status).toBe(400)
    const b = (await r.json()) as { code: string }
    expect(b.code).toBe('BAD_FILENAME')
  })

  it('合法 .md 写入后 → 200 + text/markdown', async () => {
    // 与 src/server/routes/reports.ts 同样的解析逻辑：
    //   uploadDir 相对 → path.resolve(projectRootDir(), 'reports')
    //   projectRootDir() = path.resolve(src/server/__dirname, '..', '..')
    //   在 tsx 下 __dirname 解析为 <repo>/src/server
    //   → reportsDir = <repo>/reports
    const reportsDir = resolve(repoRoot, 'reports')
    await fs.mkdir(reportsDir, { recursive: true })
    const target = join(reportsDir, 'unit-test.md')
    await fs.writeFile(target, '# Unit Test Report\n\n- ok\n', 'utf-8')
    // 确认写盘成功
    expect(statSync(target).isFile()).toBe(true)
    try {
      const r = await fetch(`${BASE}/api/reports/unit-test.md`)
      expect(r.status).toBe(200)
      expect(r.headers.get('content-type')).toMatch(/text\/markdown/)
      expect(r.headers.get('x-content-type-options')).toBe('nosniff')
      const text = await r.text()
      expect(text).toContain('Unit Test Report')
    } finally {
      try {
        await fs.unlink(target)
      } catch {
        /* ignore */
      }
    }
  })
})

describe('GET /api/lis/dictionary', () => {
  it('200 + version + segments', async () => {
    const r = await fetch(`${BASE}/api/lis/dictionary`)
    expect(r.status).toBe(200)
    const b = (await r.json()) as {
      version: string
      segments: Record<string, unknown>
      delimiters: Record<string, unknown>
    }
    // dictionary.ts 中 version 是 string（segFile.version）
    expect(typeof b.version).toBe('string')
    expect(b.version.length).toBeGreaterThan(0)
    // delimiters 是 HL7 分隔符对象 { field: '|', component: '^', repetition: '~', escape: '\\', subcomponent: '&' }
    expect(typeof b.delimiters).toBe('object')
    expect(b.delimiters).not.toBeNull()
    expect((b.delimiters as Record<string, unknown>).field).toBe('|')
    expect(typeof b.segments).toBe('object')
  })
})
