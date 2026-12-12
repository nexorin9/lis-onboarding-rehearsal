/**
 * 幂等测试合集（Task 14）
 *
 * 三类幂等：
 *   1. pcap sha256 重复上传：仓库层 upsertPcapFile 返回 reused=true，pcap_files
 *      仍只有一行，uploaded_at / path 都不被刷新。
 *   2. MLLP 同一 messageId 重发：MllpClient.send() 第二次抛 IdempotencyError，
 *      不会把第二条 MLLP 帧打到对端 LIS（fake-lis 收包计数仍 = 1）。
 *   3. 同一 deviceId 并发 advance 到同一目标步：WorkflowStepsService 串行化 +
 *      onboarding 行只刷一次 active_step_id；输的一路抛 IllegalTransitionError。
 *
 * 自包含：SQLite 走临时文件式 db（每组 beforeEach 重建）；MLLP fake-lis 用
 * net.createServer({port: 0})。每个 describe 块用独立 db 实例，互不污染。
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import { createServer as createTcpServer, type Server, type Socket } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Buffer } from 'node:buffer'

import { _resetStoreForTest, openStore, type Store } from '@/store/db.ts'
import { PcapRepo } from '@/store/pcap.ts'
import { OnboardingRepo } from '@/store/onboarding.ts'
import { WorkflowStepsService } from '@/workflow/WorkflowStepsService.ts'
import { IllegalTransitionError } from '@/workflow/types.ts'
import { PubSub } from '@/workflow/pubsub.ts'
import { loadStepsFromPath } from '@/workflow/loadSteps.ts'
import { MllpClient, IdempotencyError } from '@/mllp/client.ts'

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

/** 手搓一段合法 libpcap 经典文件（LE + microsec + LINKTYPE_RAW(101)）。 */
function buildRawPcap(payload: Buffer): Buffer {
  const gh = Buffer.alloc(24)
  gh.writeUInt32LE(0xa1b2c3d4, 0) // magic
  gh.writeUInt16LE(2, 4) // version major
  gh.writeUInt16LE(4, 6) // version minor
  gh.writeInt32LE(0, 8) // thiszone
  gh.writeUInt32LE(0, 12) // sigfigs
  gh.writeUInt32LE(65535, 16) // snaplen
  gh.writeUInt32LE(101, 20) // LINKTYPE_RAW
  const tsSec = Math.floor(Date.now() / 1000)
  const rh = Buffer.alloc(16)
  rh.writeUInt32LE(tsSec, 0)
  rh.writeUInt32LE(0, 4)
  rh.writeUInt32LE(payload.length, 8)
  rh.writeUInt32LE(payload.length, 12)
  return Buffer.concat([gh, rh, payload])
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

async function startFakeLis(): Promise<{ port: number; received: Buffer[]; close: () => Promise<void> }> {
  const received: Buffer[] = []
  const server: Server = createTcpServer((sock: Socket) => {
    let buf = Buffer.alloc(0)
    sock.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      while (true) {
        const start = buf.indexOf(0x0b)
        if (start < 0) return
        const end = buf.indexOf(Buffer.from([0x1c, 0x0d]), start + 1)
        if (end < 0) return
        const body = buf.subarray(start + 1, end)
        received.push(body)
        // 解析 MSH-10 controlId
        const fields = body.toString('utf-8').split('\r')[0].split('|')
        const controlId = fields[9] ?? 'unknown'
        // 注意：CR（\r）只用作 segment 分隔；MSH 行内部不能插 CR，否则客户端
        // 的 MSH-10 解析（`^MSH\|(?:[^\r\n]*?\|){8}([^\r\n|]+)`）会失败。
        // 原实现用数组 `.join('\r')` 把 CR 也插到了 controlId / |2.5.1 之间，
        // 导致 MSH 行被截成三段、MSH-10 取不到。
        const msa =
          `MSH|^~\\&|LIS_GATEWAY|LIS|REHEARSAL|REHEARSAL|20261018101500||ACK|${controlId}|2.5.1\r` +
          `MSA|AA|${controlId}|OK`
        const ack = Buffer.concat([Buffer.from([0x0b]), Buffer.from(msa, 'utf-8'), Buffer.from([0x1c, 0x0d])])
        sock.write(ack)
        buf = buf.subarray(end + 2)
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('fake-lis: cannot get port')
  return {
    port: addr.port,
    received,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()) })
  }
}

const SAMPLE_PAYLOAD = Buffer.from(
  'MSH|^~\\&|REHEARSAL|REHEARSAL|LIS|LIS|20261018101500||ORU^R01|CT-001|P|2.5.1\r' +
    'PID|||202500****P^MR||张**||||||||||||||||\r' +
    'OBR|1|||GLU^葡萄糖^L|||20261018101500|||||||||DR||||||||\r',
  'utf-8'
)

function makeStepsConfig(): unknown {
  return null // unused; tests inline the JSON
}

// ----------------------------------------------------------------------------
// 1. pcap sha256 dedup
// ----------------------------------------------------------------------------

describe('idempotency: pcap sha256 dedup', () => {
  let tmpDir: string
  let store: Store
  let repo: PcapRepo

  beforeAll(() => {
    _resetStoreForTest()
  })

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'pcap-idem-'))
    store = openStore({ dbPath: join(tmpDir, 'pcap.sqlite'), wal: false })
    repo = new PcapRepo(store)
  })

  afterAll(() => {
    _resetStoreForTest()
  })

  it('同一 sha256 二次 upsert 返回 reused=true，行数仍为 1，uploaded_at 不被刷新', () => {
    const pcapBuf = buildRawPcap(SAMPLE_PAYLOAD)
    const sha = sha256Hex(pcapBuf)
    const pathA = join(tmpDir, 'a.pcap')
    const pathB = join(tmpDir, 'b.pcap')
    writeFileSync(pathA, pcapBuf)
    writeFileSync(pathB, pcapBuf)

    const first = repo.upsertPcapFile({ sha256: sha, deviceId: 'lis-idem-1', sizeBytes: pcapBuf.length, path: pathA })
    expect(first.reused).toBe(false)
    const firstAt = first.row.uploadedAt

    const wait = (n: number) => new Promise<void>((r) => setTimeout(r, n))
    return wait(5).then(() => {
      const second = repo.upsertPcapFile({ sha256: sha, deviceId: 'lis-idem-1', sizeBytes: pcapBuf.length, path: pathB })
      expect(second.reused).toBe(true)
      expect(second.row.uploadedAt).toBe(firstAt)
      expect(second.row.path).toBe(pathA)
      const all = repo.listByDevice('lis-idem-1')
      expect(all.length).toBe(1)
    })
  })

  it('不同 sha256 各自落一行', () => {
    const a = buildRawPcap(SAMPLE_PAYLOAD)
    const b = buildRawPcap(Buffer.concat([SAMPLE_PAYLOAD, Buffer.from('extra')]))
    repo.upsertPcapFile({ sha256: sha256Hex(a), deviceId: 'lis-idem-2', sizeBytes: a.length, path: 'a' })
    repo.upsertPcapFile({ sha256: sha256Hex(b), deviceId: 'lis-idem-2', sizeBytes: b.length, path: 'b' })
    expect(repo.listByDevice('lis-idem-2').length).toBe(2)
  })
})

// ----------------------------------------------------------------------------
// 2. MLLP messageId idempotent
// ----------------------------------------------------------------------------

describe('idempotency: MLLP messageId resend', () => {
  let store: Store
  let fakeLis: { port: number; received: Buffer[]; close: () => Promise<void> } | null = null

  beforeAll(() => {
    _resetStoreForTest()
  })

  beforeEach(() => {
    _resetStoreForTest()
    store = openStore({ dbPath: join(mkdtempSync(join(tmpdir(), 'mllp-idem-')), 'mllp.sqlite'), wal: false })
  })

  afterAll(async () => {
    if (fakeLis) await fakeLis.close()
    _resetStoreForTest()
  })

  it('同 messageId 第二次 send 抛 IdempotencyError，fake-lis 收包数仍 = 1', async () => {
    fakeLis = await startFakeLis()
    const client = new MllpClient({
      host: '127.0.0.1',
      port: fakeLis.port,
      connectTimeoutMs: 2000,
      ackTimeoutMs: 2000
    })
    try {
      const mid = 'fixed-mid-' + randomBytes(4).toString('hex')
      const body = Buffer.from(
        `MSH|^~\\&|REHEARSAL|REHEARSAL|LIS|LIS|20261018101500||ORU^R01|${mid}|P|2.5.1\rPID|||X||X`,
        'utf-8'
      )
      const first = await client.send(body, mid)
      expect(first.ackType).toBe('AA')
      const wait = (n: number) => new Promise<void>((r) => setTimeout(r, n))
      await wait(50)
      expect(fakeLis.received.length).toBe(1)

      let caught: unknown = null
      try {
        await client.send(body, mid)
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(IdempotencyError)
      await wait(50)
      expect(fakeLis.received.length).toBe(1)
    } finally {
      await client.close()
    }
  })
})

// ----------------------------------------------------------------------------
// 3. workflow concurrent advance 幂等
// ----------------------------------------------------------------------------

describe('idempotency: workflow concurrent advance', () => {
  let tmpDir: string
  let store: Store
  let stepsConfigPath: string
  let svc: WorkflowStepsService
  let onboarding: OnboardingRepo

  beforeAll(() => {
    _resetStoreForTest()
  })

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'wf-idem-'))
    _resetStoreForTest()
    store = openStore({ dbPath: join(tmpDir, 'wf.sqlite'), wal: false })
    stepsConfigPath = join(tmpDir, 'steps.json')
    const ids = ['register', 'study-reply', 'capture', 'spec-delta', 'trial-run', 'weekly-report']
    writeFileSync(
      stepsConfigPath,
      JSON.stringify({
        version: 1,
        order: ids,
        steps: ids.map((id) => ({
          id,
          title: id,
          toolbarButtons: [],
          layout: { panels: [] },
          onEnterCommand: 'noop',
          advanceRule: 'manual',
          ownerRole: 'engineer'
        }))
      })
    )
    const loaded = loadStepsFromPath(stepsConfigPath)
    const pubsub = new PubSub()
    svc = new WorkflowStepsService({ steps: loaded.steps, pubsub })
    onboarding = new OnboardingRepo(store)
    svc.setOnboardingRepo(onboarding)
  })

  afterAll(() => {
    _resetStoreForTest()
  })

  it('并发 advance(deviceId, study-reply) 两次：一条胜出 + onboarding 只刷一次 active_step_id，输的一路抛 IllegalTransitionError', async () => {
    const deviceId = 'lis-wf-idem-1'
    await svc.registerDevice(deviceId, { vendor: 'demo-vendor', targetLis: 'demo-lis' })

    // 注册后 state.activeStepId = 'register' (index 0)
    // 并发推 study-reply (index 1)：先到者把 fromIndex 0→1；后到者看到 fromIndex=1，
    // target.index=1 ≠ 1+1=2 → IllegalTransitionError。两条不会同时落 active_step_id。
    const settled = await Promise.allSettled([
      svc.advance(deviceId, 'study-reply'),
      svc.advance(deviceId, 'study-reply')
    ])

    const fulfilled = settled.filter((s) => s.status === 'fulfilled')
    const rejected = settled.filter((s) => s.status === 'rejected')
    expect(fulfilled.length).toBe(1)
    expect(rejected.length).toBe(1)
    if (rejected.length === 1) {
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(IllegalTransitionError)
    }

    // 最终 activeStepId = study-reply
    const row = onboarding.getOnboarding(deviceId)
    expect(row).not.toBeNull()
    expect(row!.activeStepId).toBe('study-reply')

    // onboarding 表只有一行（设备级唯一）
    const allRows = store.db.prepare('SELECT COUNT(*) as n FROM onboarding WHERE device_id = ?').get(deviceId) as { n: number }
    expect(allRows.n).toBe(1)
  })

  it('串行 advance 6 步：每次只前进 1 步，最终 weekly-report；snapshots 行数 = 6（每步 enter 一次）', async () => {
    const deviceId = 'lis-wf-idem-2'
    await svc.registerDevice(deviceId, { vendor: 'demo-vendor', targetLis: 'demo-lis' })
    const order = ['study-reply', 'capture', 'spec-delta', 'trial-run', 'weekly-report']
    for (const id of order) {
      await svc.advance(deviceId, id)
    }
    const row = onboarding.getOnboarding(deviceId)
    expect(row!.activeStepId).toBe('weekly-report')
    // snapshots: register 阶段 onEnter +1，5 次 advance × +1 = 6
    const snaps = onboarding.getStepSnapshots(deviceId)
    expect(snaps.length).toBe(6)
  })
})
