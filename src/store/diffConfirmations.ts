/**
 * onboarding_diff_confirmations 表的 Repository — Task 30
 *
 * 用途：Step 4「协议规范」信息科对 LLM 生成的差异点逐项确认结果。
 * 关键不变量：
 *  - 同一 device + stepId + fieldPath 只允许 1 行（DB 唯一约束兜底）；
 *  - 二次"确认"会**覆盖**原行的 confirmed/note/actor/at（不是新增）；
 *  - countConfirmedByDevice 用来校验"全部已勾"才能推进。
 */

import type { Store } from './db.js'

export type DiffSeverity = 'blocker' | 'warning' | 'info'

export interface DiffConfirmationRow {
  id: number
  deviceId: string
  stepId: string
  fieldPath: string
  baseline: string | null
  observed: string | null
  severity: DiffSeverity | null
  confirmed: number
  note: string | null
  actor: string | null
  at: number
}

export interface DiffConfirmationInput {
  deviceId: string
  stepId: string
  fieldPath: string
  baseline?: string | null
  observed?: string | null
  severity?: DiffSeverity | null
  confirmed: boolean
  note?: string | null
  actor?: string | null
  at: number
}

export class DiffConfirmationsRepo {
  constructor(private readonly store: Store) {}

  /**
   * upsert 一行确认。ON CONFLICT (device_id, step_id, field_path) DO UPDATE
   * 覆盖 confirmed / note / actor / at；保留原 id 与初版 baseline/observed/
   * severity（如果第一次没填而现在填了则用新值）。
   */
  upsert(input: DiffConfirmationInput): DiffConfirmationRow {
    const confirmed = input.confirmed ? 1 : 0
    this.store.db
      .prepare(
        `
        INSERT INTO onboarding_diff_confirmations (
          device_id, step_id, field_path,
          baseline, observed, severity,
          confirmed, note, actor, at
        )
        VALUES (@deviceId, @stepId, @fieldPath,
                @baseline, @observed, @severity,
                @confirmed, @note, @actor, @at)
        ON CONFLICT(device_id, step_id, field_path) DO UPDATE SET
          baseline = COALESCE(excluded.baseline, onboarding_diff_confirmations.baseline),
          observed = COALESCE(excluded.observed, onboarding_diff_confirmations.observed),
          severity = COALESCE(excluded.severity, onboarding_diff_confirmations.severity),
          confirmed = excluded.confirmed,
          note = excluded.note,
          actor = excluded.actor,
          at = excluded.at
        `
      )
      .run({
        deviceId: input.deviceId,
        stepId: input.stepId,
        fieldPath: input.fieldPath,
        baseline: input.baseline ?? null,
        observed: input.observed ?? null,
        severity: input.severity ?? null,
        confirmed,
        note: input.note ?? null,
        actor: input.actor ?? null,
        at: input.at
      })
    const row = this.store.db
      .prepare<{ d: string; s: string; f: string }, DiffConfirmationRow>(
        `SELECT id, device_id AS deviceId, step_id AS stepId,
                field_path AS fieldPath, baseline, observed, severity,
                confirmed, note, actor, at
         FROM onboarding_diff_confirmations
         WHERE device_id = @d AND step_id = @s AND field_path = @f`
      )
      .get({ d: input.deviceId, s: input.stepId, f: input.fieldPath })
    if (!row) {
      throw new Error('diff confirmation upsert failed: row not found after insert')
    }
    return row
  }

  /** 取该 device + step 下所有确认结果（按 at 升序；最新确认在末尾）。 */
  listByDevice(deviceId: string, stepId: string): DiffConfirmationRow[] {
    return this.store.db
      .prepare<{ d: string; s: string }, DiffConfirmationRow>(
        `SELECT id, device_id AS deviceId, step_id AS stepId,
                field_path AS fieldPath, baseline, observed, severity,
                confirmed, note, actor, at
         FROM onboarding_diff_confirmations
         WHERE device_id = @d AND step_id = @s
         ORDER BY at ASC, id ASC`
      )
      .all({ d: deviceId, s: stepId })
  }

  /**
   * 统计该 device + step 下有多少条 unique 字段，**已确认**多少条。
   * 用于"全部勾完才能点已规范"。
   */
  countByDevice(
    deviceId: string,
    stepId: string
  ): { total: number; confirmed: number } {
    const totalRow = this.store.db
      .prepare<{ d: string; s: string }, { c: number }>(
        `SELECT COUNT(*) AS c FROM onboarding_diff_confirmations
         WHERE device_id = @d AND step_id = @s`
      )
      .get({ d: deviceId, s: stepId })
    const confirmedRow = this.store.db
      .prepare<{ d: string; s: string }, { c: number }>(
        `SELECT COUNT(*) AS c FROM onboarding_diff_confirmations
         WHERE device_id = @d AND step_id = @s AND confirmed = 1`
      )
      .get({ d: deviceId, s: stepId })
    return {
      total: totalRow?.c ?? 0,
      confirmed: confirmedRow?.c ?? 0
    }
  }
}
