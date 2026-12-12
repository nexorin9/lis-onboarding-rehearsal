/**
 * onboarding 仓库 — 仪器主表 + 步快照。
 *
 * 关键不变量：
 * 1. upsertOnboarding 同 deviceId 覆盖式写入；首次创建用 created_at，
 *    后续用原值。
 * 2. appendStepSnapshot 总是带 at (Date.now())，幂等无意义。
 * 3. 同一 deviceId 的快照按 at 升序返回，getStepSnapshots 默认全量。
 */

import type { Database as DatabaseType, Statement } from 'better-sqlite3'
import type { Store } from './db.js'

export interface OnboardingRow {
  deviceId: string
  vendor: string
  targetLis: string
  contact: string | null
  activeStepId: string
  createdAt: number
  updatedAt: number
}

export interface StepSnapshotRow {
  id: number
  deviceId: string
  stepId: string
  beforeStateJson: string | null
  afterStateJson: string | null
  actor: string | null
  at: number
}

export interface UpsertOnboardingInput {
  deviceId: string
  vendor: string
  targetLis: string
  contact?: string | null
  activeStepId: string
  actor?: string | null
}

interface OnboardingRowDb {
  device_id: string
  vendor: string
  target_lis: string
  contact: string | null
  active_step_id: string
  created_at: number
  updated_at: number
}

interface SnapshotRowDb {
  id: number
  device_id: string
  step_id: string
  before_state_json: string | null
  after_state_json: string | null
  actor: string | null
  at: number
}

function toOnboarding(row: OnboardingRowDb): OnboardingRow {
  return {
    deviceId: row.device_id,
    vendor: row.vendor,
    targetLis: row.target_lis,
    contact: row.contact,
    activeStepId: row.active_step_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function toSnapshot(row: SnapshotRowDb): StepSnapshotRow {
  return {
    id: row.id,
    deviceId: row.device_id,
    stepId: row.step_id,
    beforeStateJson: row.before_state_json,
    afterStateJson: row.after_state_json,
    actor: row.actor,
    at: row.at
  }
}

export class OnboardingRepo {
  private readonly db: DatabaseType
  private readonly stmts: {
    upsert: Statement
    get: Statement
    list: Statement
    appendSnapshot: Statement
    listSnapshots: Statement
    countByDevice: Statement
  }

  constructor(store: Store) {
    this.db = store.db
    this.stmts = {
      upsert: this.db.prepare(`
        INSERT INTO onboarding
          (device_id, vendor, target_lis, contact, active_step_id, created_at, updated_at)
        VALUES
          (@deviceId, @vendor, @targetLis, @contact, @activeStepId, @now, @now)
        ON CONFLICT(device_id) DO UPDATE SET
          vendor = excluded.vendor,
          target_lis = excluded.target_lis,
          contact = excluded.contact,
          active_step_id = excluded.active_step_id,
          updated_at = excluded.updated_at
        WHERE
          onboarding.active_step_id != excluded.active_step_id
          OR onboarding.vendor != excluded.vendor
          OR onboarding.target_lis != excluded.target_lis
          OR IFNULL(onboarding.contact, '') != IFNULL(excluded.contact, '')
      `),
      get: this.db.prepare<[string], OnboardingRowDb>(
        'SELECT * FROM onboarding WHERE device_id = ?'
      ),
      list: this.db.prepare<[], OnboardingRowDb>(
        'SELECT * FROM onboarding ORDER BY updated_at DESC'
      ),
      appendSnapshot: this.db.prepare(`
        INSERT INTO onboarding_step_snapshots
          (device_id, step_id, before_state_json, after_state_json, actor, at)
        VALUES
          (@deviceId, @stepId, @beforeStateJson, @afterStateJson, @actor, @at)
      `),
      listSnapshots: this.db.prepare<[string], SnapshotRowDb>(
        'SELECT * FROM onboarding_step_snapshots WHERE device_id = ? ORDER BY at ASC, id ASC'
      ),
      countByDevice: this.db.prepare<[string], { c: number }>(
        'SELECT COUNT(*) AS c FROM onboarding_step_snapshots WHERE device_id = ?'
      )
    }
  }

  /**
   * 插入或更新仪器记录。
   * - activeStepId 不变 + vendor/targetLis/contact 也不变 → noop（updated_at 不变）。
   * - 任意字段变化 → 刷新 updated_at。
   * 返回最终落库的行。
   */
  upsertOnboarding(input: UpsertOnboardingInput): OnboardingRow {
    const now = Date.now()
    this.stmts.upsert.run({
      deviceId: input.deviceId,
      vendor: input.vendor,
      targetLis: input.targetLis,
      contact: input.contact ?? null,
      activeStepId: input.activeStepId,
      now
    })
    const row = this.getOnboarding(input.deviceId)
    if (!row) {
      // 理论不可能：INSERT...ON CONFLICT 之后 SELECT 一定命中
      throw new Error(`upsertOnboarding: row not found after write (deviceId=${input.deviceId})`)
    }
    return row
  }

  getOnboarding(deviceId: string): OnboardingRow | null {
    const row = this.stmts.get.get(deviceId) as OnboardingRowDb | undefined
    return row ? toOnboarding(row) : null
  }

  listActiveDevices(): OnboardingRow[] {
    const rows = this.stmts.list.all() as OnboardingRowDb[]
    return rows.map(toOnboarding)
  }

  /**
   * 追加一条步快照。beforeStateJson / afterStateJson 通常是
   * JSON.stringify(WorkflowState) 之类的字符串；调用方自行序列化。
   */
  appendStepSnapshot(input: {
    deviceId: string
    stepId: string
    beforeStateJson: string | null
    afterStateJson: string | null
    actor?: string | null
    at?: number
  }): StepSnapshotRow {
    const at = input.at ?? Date.now()
    const info = this.stmts.appendSnapshot.run({
      deviceId: input.deviceId,
      stepId: input.stepId,
      beforeStateJson: input.beforeStateJson,
      afterStateJson: input.afterStateJson,
      actor: input.actor ?? null,
      at
    })
    const id = Number(info.lastInsertRowid)
    return {
      id,
      deviceId: input.deviceId,
      stepId: input.stepId,
      beforeStateJson: input.beforeStateJson,
      afterStateJson: input.afterStateJson,
      actor: input.actor ?? null,
      at
    }
  }

  getStepSnapshots(deviceId: string): StepSnapshotRow[] {
    const rows = this.stmts.listSnapshots.all(deviceId) as SnapshotRowDb[]
    return rows.map(toSnapshot)
  }

  countSnapshotsByDevice(deviceId: string): number {
    const row = this.stmts.countByDevice.get(deviceId) as { c: number }
    return row.c
  }

  /**
   * 在一个 BEGIN IMMEDIATE 事务内跑 fn；fn 抛错会回滚。
   * 用于跨多张表/多步写入（如 upsertOnboarding + appendStepSnapshot）。
   * 业务层应尽量少用，因为 repo 自身的方法已经是单事务；
   * 仅在"工作流推进"这种需要 upsert + 写快照两步一原子时才用。
   */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)()
  }
}
