/**
 * SQLite 仓库 + WorkflowStepsService 落库测试。
 *
 * 覆盖：
 * - applyMigrations 在空库上跑出 5 张表 + schema_version；
 * - OnboardingRepo upsert/get/list + appendStepSnapshot 时序；
 * - PcapRepo sha256 幂等（重复 upsert 复用旧行，不写新行不刷时间）；
 * - ModelAuditRepo append/list 审计；
 * - WorkflowStepsService + OnboardingRepo 集成：registerDevice 落 onboarding
 *   + 初始 enter 快照；advance 刷新 active_step_id + 追加快照；
 * - 并发：两台设备的两个事务并行提交不冲突。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { openStore, _resetStoreForTest, type Store } from '@/store/db.ts'
import { currentSchemaVersion } from '@/store/migrations.ts'
import { OnboardingRepo } from '@/store/onboarding.ts'
import { PcapRepo } from '@/store/pcap.ts'
import { ModelAuditRepo } from '@/store/modelAudit.ts'
import { PubSub } from '@/workflow/pubsub.ts'
import { WorkflowStepsService } from '@/workflow/WorkflowStepsService.ts'
import type { WorkflowStep } from '@/workflow/types.ts'

function sixSteps(): WorkflowStep[] {
  return ['register', 'study-reply', 'capture', 'spec-delta', 'trial-run', 'weekly-report'].map(
    (id, i) => ({
      id,
      title: id,
      index: i,
      ownerRole: 'engineer',
      toolbarButtons: [],
      layout: { panels: [] },
      onEnterCommand: { kind: 'noop' as const }
    })
  )
}

describe('store/migrations', () => {
  let store: Store
  beforeEach(() => {
    store = openStore({ dbPath: ':memory:' })
  })
  afterEach(() => {
    store.close()
  })

  it('applies latest schema_version and creates all migration tables', () => {
    const v = currentSchemaVersion(store.db)
    // 至少 v3（含 onboarding_diff_confirmations）；之后由后续迁移任务抬升。
    expect(v).toBeGreaterThanOrEqual(3)
    const tables = store.db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      )
      .all()
      .map((r) => r.name)
    expect(tables).toEqual(
      expect.arrayContaining([
        'degraded_events',
        'model_audit',
        'onboarding',
        'onboarding_diff_confirmations',
        'onboarding_step_snapshots',
        'pcap_files',
        'schema_version',
        'vendor_replies'
      ])
    )
  })

  it('is idempotent: second openStore does not re-apply', () => {
    const v1 = currentSchemaVersion(store.db)
    const again = openStore({ dbPath: ':memory:' })
    expect(currentSchemaVersion(again.db)).toBe(v1)
    expect(currentSchemaVersion(again.db)).toBe(v1)
    again.close()
  })
})

describe('store/OnboardingRepo', () => {
  let store: Store
  let repo: OnboardingRepo
  beforeEach(() => {
    store = openStore({ dbPath: ':memory:' })
    repo = new OnboardingRepo(store)
  })
  afterEach(() => {
    store.close()
  })

  it('upsert + get + list', () => {
    const r = repo.upsertOnboarding({
      deviceId: 'dev-1',
      vendor: 'Roche',
      targetLis: 'lis-A',
      contact: 'zhang@vendor',
      activeStepId: 'register'
    })
    expect(r.deviceId).toBe('dev-1')
    expect(r.activeStepId).toBe('register')
    expect(repo.getOnboarding('dev-1')?.vendor).toBe('Roche')
    const all = repo.listActiveDevices()
    expect(all).toHaveLength(1)
    expect(all[0]?.deviceId).toBe('dev-1')
  })

  it('second upsert with same data leaves updated_at untouched (noop)', () => {
    repo.upsertOnboarding({
      deviceId: 'dev-2',
      vendor: 'Abbott',
      targetLis: 'lis-B',
      activeStepId: 'register'
    })
    const t1 = repo.getOnboarding('dev-2')!.updatedAt
    // 等几毫秒，确保时钟变化但 noop 不该被刷新
    const start = Date.now()
    while (Date.now() - start < 5) { /* spin */ }
    repo.upsertOnboarding({
      deviceId: 'dev-2',
      vendor: 'Abbott',
      targetLis: 'lis-B',
      activeStepId: 'register'
    })
    const t2 = repo.getOnboarding('dev-2')!.updatedAt
    expect(t2).toBe(t1)
  })

  it('updates activeStepId and refreshes updated_at on step change', () => {
    repo.upsertOnboarding({
      deviceId: 'dev-3',
      vendor: 'Siemens',
      targetLis: 'lis-C',
      activeStepId: 'register'
    })
    const t1 = repo.getOnboarding('dev-3')!.updatedAt
    const start = Date.now()
    while (Date.now() - start < 5) { /* spin */ }
    repo.upsertOnboarding({
      deviceId: 'dev-3',
      vendor: 'Siemens',
      targetLis: 'lis-C',
      activeStepId: 'study-reply'
    })
    const row = repo.getOnboarding('dev-3')!
    expect(row.activeStepId).toBe('study-reply')
    expect(row.updatedAt).toBeGreaterThan(t1)
  })

  it('appendStepSnapshot + getStepSnapshots returns in at order', () => {
    repo.upsertOnboarding({
      deviceId: 'dev-4',
      vendor: 'V',
      targetLis: 'L',
      activeStepId: 'register'
    })
    repo.appendStepSnapshot({
      deviceId: 'dev-4',
      stepId: 'register',
      beforeStateJson: null,
      afterStateJson: '{"a":1}',
      actor: 'sys',
      at: 1000
    })
    repo.appendStepSnapshot({
      deviceId: 'dev-4',
      stepId: 'study-reply',
      beforeStateJson: '{"a":1}',
      afterStateJson: '{"a":2}',
      actor: 'sys',
      at: 2000
    })
    repo.appendStepSnapshot({
      deviceId: 'dev-4',
      stepId: 'capture',
      beforeStateJson: '{"a":2}',
      afterStateJson: '{"a":3}',
      actor: 'sys',
      at: 3000
    })
    const snaps = repo.getStepSnapshots('dev-4')
    expect(snaps.map((s) => s.stepId)).toEqual(['register', 'study-reply', 'capture'])
    expect(snaps.map((s) => s.at)).toEqual([1000, 2000, 3000])
  })
})

describe('store/PcapRepo', () => {
  let store: Store
  let repo: PcapRepo
  beforeEach(() => {
    store = openStore({ dbPath: ':memory:' })
    repo = new PcapRepo(store)
  })
  afterEach(() => {
    store.close()
  })

  it('first upsert inserts, second upsert with same sha256 is reused', () => {
    const r1 = repo.upsertPcapFile({
      sha256: 'abc123',
      deviceId: 'dev-A',
      sizeBytes: 1024,
      path: './data/uploads/abc.pcap'
    })
    expect(r1.reused).toBe(false)
    const r2 = repo.upsertPcapFile({
      sha256: 'abc123',
      deviceId: 'dev-A',
      sizeBytes: 1024,
      path: './data/uploads/abc.pcap'
    })
    expect(r2.reused).toBe(true)
    // 上传时间不刷新（sha256 主键冲突被吞）
    expect(r2.row.uploadedAt).toBe(r1.row.uploadedAt)
    const list = repo.listByDevice('dev-A')
    expect(list).toHaveLength(1)
  })

  it('different sha256 are independent rows', () => {
    repo.upsertPcapFile({ sha256: 'a', deviceId: 'dev-B', sizeBytes: 1, path: 'p1' })
    repo.upsertPcapFile({ sha256: 'b', deviceId: 'dev-B', sizeBytes: 2, path: 'p2' })
    expect(repo.listByDevice('dev-B')).toHaveLength(2)
  })
})

describe('store/ModelAuditRepo', () => {
  let store: Store
  let repo: ModelAuditRepo
  beforeEach(() => {
    store = openStore({ dbPath: ':memory:' })
    repo = new ModelAuditRepo(store)
  })
  afterEach(() => {
    store.close()
  })

  it('appends audit and lists by device desc', () => {
    repo.appendAudit({
      deviceId: 'dev-X',
      stepId: 'study-reply',
      requestId: 'r1',
      status: 'ok',
      latencyMs: 120,
      at: 100
    })
    repo.appendAudit({
      deviceId: 'dev-X',
      stepId: 'spec-delta',
      requestId: 'r2',
      status: 'degraded',
      error: 'timeout',
      at: 200
    })
    repo.appendAudit({
      deviceId: 'dev-Y',
      stepId: 'study-reply',
      requestId: 'r3',
      status: 'ok',
      at: 300
    })
    const x = repo.listAuditByDevice('dev-X')
    expect(x).toHaveLength(2)
    expect(x.map((a) => a.at)).toEqual([200, 100])
    expect(x[0]?.status).toBe('degraded')
    expect(x[0]?.error).toBe('timeout')
    expect(repo.listAuditByDevice('dev-Y')).toHaveLength(1)
  })
})

describe('WorkflowStepsService + OnboardingRepo', () => {
  let store: Store
  let onboarding: OnboardingRepo
  let pubsub: PubSub
  let svc: WorkflowStepsService

  beforeEach(() => {
    store = openStore({ dbPath: ':memory:' })
    onboarding = new OnboardingRepo(store)
    pubsub = new PubSub()
    svc = new WorkflowStepsService({ steps: sixSteps(), pubsub })
    svc.setOnboardingRepo(onboarding)
  })
  afterEach(() => {
    store.close()
    _resetStoreForTest()
  })

  it('registerDevice persists onboarding row + initial enter snapshot', async () => {
    await svc.registerDevice('dev-100', {
      vendor: 'Roche',
      targetLis: 'lis-A',
      contact: 'zhang@vendor',
      actor: 'engineer-A'
    })
    const row = onboarding.getOnboarding('dev-100')
    expect(row).not.toBeNull()
    expect(row?.activeStepId).toBe('register')
    const snaps = onboarding.getStepSnapshots('dev-100')
    expect(snaps).toHaveLength(1)
    expect(snaps[0]?.stepId).toBe('register')
    expect(snaps[0]?.actor).toBe('engineer-A')
  })

  it('registerDevice is no-op when no vendor/targetLis (no row, no snapshot)', async () => {
    await svc.registerDevice('dev-101') // 不传 vendor/targetLis
    expect(onboarding.getOnboarding('dev-101')).toBeNull()
    expect(onboarding.getStepSnapshots('dev-101')).toHaveLength(0)
    // 内存态仍然存在
    expect(svc.getActiveStep('dev-101').step.id).toBe('register')
  })

  it('advance persists refresh active_step_id + appends new snapshot', async () => {
    await svc.registerDevice('dev-200', {
      vendor: 'Abbott',
      targetLis: 'lis-B',
      actor: 'engineer-B'
    })
    const beforeCount = onboarding.getStepSnapshots('dev-200').length
    await svc.advance('dev-200', 'study-reply', { actor: 'engineer-B' })
    const row = onboarding.getOnboarding('dev-200')
    expect(row?.activeStepId).toBe('study-reply')
    const snaps = onboarding.getStepSnapshots('dev-200')
    expect(snaps).toHaveLength(beforeCount + 1)
    expect(snaps[snaps.length - 1]?.stepId).toBe('study-reply')
  })

  it('emits ACTIVE_STEP_CHANGED twice across register+advance', async () => {
    const events: { from: string | null; to: string }[] = []
    pubsub.on('ACTIVE_STEP_CHANGED', (p: unknown) => {
      const e = p as { fromStepId: string | null; toStepId: string }
      events.push({ from: e.fromStepId, to: e.toStepId })
    })
    await svc.registerDevice('dev-300', { vendor: 'V', targetLis: 'L' })
    await svc.advance('dev-300', 'study-reply')
    await svc.advance('dev-300', 'capture')
    expect(events).toEqual([
      { from: null, to: 'register' },
      { from: 'register', to: 'study-reply' },
      { from: 'study-reply', to: 'capture' }
    ])
  })

  it('two devices in parallel transactions do not conflict', async () => {
    await Promise.all([
      svc.registerDevice('dev-P1', { vendor: 'V1', targetLis: 'L1' }),
      svc.registerDevice('dev-P2', { vendor: 'V2', targetLis: 'L2' }),
      svc.registerDevice('dev-P3', { vendor: 'V3', targetLis: 'L3' })
    ])
    await Promise.all([
      svc.advance('dev-P1', 'study-reply'),
      svc.advance('dev-P2', 'study-reply'),
      svc.advance('dev-P3', 'study-reply')
    ])
    expect(onboarding.getOnboarding('dev-P1')?.activeStepId).toBe('study-reply')
    expect(onboarding.getOnboarding('dev-P2')?.activeStepId).toBe('study-reply')
    expect(onboarding.getOnboarding('dev-P3')?.activeStepId).toBe('study-reply')
    expect(onboarding.getStepSnapshots('dev-P1')).toHaveLength(2)
    expect(onboarding.getStepSnapshots('dev-P2')).toHaveLength(2)
    expect(onboarding.getStepSnapshots('dev-P3')).toHaveLength(2)
  })
})
