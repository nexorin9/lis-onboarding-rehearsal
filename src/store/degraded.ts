/**
 * degraded_events 仓库 — 降级事件落库。
 *
 * 设计意图：
 * 1. 与 model_audit 一一对应：每次 ModelResponse.status='degraded' 时，audit 写 1 行，
 *    同时 degraded_events 写 1 行（reason 短描述，便于 /api/reports/weekly 汇总）。
 * 2. 不放 usage / httpStatus / latencyMs 等冗余字段；这些信息已存在 model_audit 行，
 *    需要时按 requestId join 即可。
 * 3. countDegradedByWeek 按 ISO 周（YYYY-WW）聚合，用于周报"近 7 天降级次数"。
 *
 * 安全边界：
 * - 落库失败由调用方（audit.ts）自己 try/catch；本仓库不吞错。
 */

import type { Database as DatabaseType, Statement } from 'better-sqlite3'
import type { Store } from './db.js'

export interface DegradedEventRow {
  id: number
  deviceId: string | null
  stepId: string | null
  reason: string
  systemHash: string | null
  at: number
}

export interface AppendDegradedInput {
  deviceId?: string | null
  stepId?: string | null
  reason: string
  systemHash?: string | null
  at?: number
}

interface RowDb {
  id: number
  device_id: string | null
  step_id: string | null
  reason: string
  system_hash: string | null
  at: number
}

function toRow(row: RowDb): DegradedEventRow {
  return {
    id: row.id,
    deviceId: row.device_id,
    stepId: row.step_id,
    reason: row.reason,
    systemHash: row.system_hash,
    at: row.at
  }
}

export class DegradedEventsRepo {
  private readonly db: DatabaseType
  private readonly stmts: {
    insert: Statement
    listByDevice: Statement
    countByWeek: Statement
  }

  constructor(store: Store) {
    this.db = store.db
    this.stmts = {
      insert: this.db.prepare(`
        INSERT INTO degraded_events (device_id, step_id, reason, system_hash, at)
        VALUES (@deviceId, @stepId, @reason, @systemHash, @at)
      `),
      listByDevice: this.db.prepare<[string], RowDb>(
        'SELECT * FROM degraded_events WHERE device_id = ? ORDER BY at DESC, id DESC'
      ),
      // ISO 周 key 由调用方计算（YYYY-WW），SQLite 只做字面匹配。
      // 用 at/1000 把 ms 转成 s，再用 strftime 取年+周。
      countByWeek: this.db.prepare<[string, string], { c: number }>(
        `SELECT COUNT(*) AS c FROM degraded_events
         WHERE device_id = ? AND strftime('%Y-%W', at/1000, 'unixepoch') = ?`
      )
    }
  }

  appendDegradedEvent(input: AppendDegradedInput): DegradedEventRow {
    const at = input.at ?? Date.now()
    const info = this.stmts.insert.run({
      deviceId: input.deviceId ?? null,
      stepId: input.stepId ?? null,
      reason: input.reason,
      systemHash: input.systemHash ?? null,
      at
    })
    return {
      id: Number(info.lastInsertRowid),
      deviceId: input.deviceId ?? null,
      stepId: input.stepId ?? null,
      reason: input.reason,
      systemHash: input.systemHash ?? null,
      at
    }
  }

  listDegradedByDevice(deviceId: string): DegradedEventRow[] {
    const rows = this.stmts.listByDevice.all(deviceId) as RowDb[]
    return rows.map(toRow)
  }

  /**
   * 按 ISO 周（YYYY-WW）统计某仪器的降级次数。
   * @param weekKey 形如 '2026-42'；由调用方用 toIsoWeekKey() 生成。
   */
  countDegradedByWeek(deviceId: string, weekKey: string): number {
    const row = this.stmts.countByWeek.get(deviceId, weekKey) as { c: number } | undefined
    return row?.c ?? 0
  }
}

/**
 * 取当前本地时间的周 key（YYYY-WW）。**严格对齐** SQLite `strftime('%Y-%W', ...)`：
 *  - 周首日 = 周一
 *  - 周号 = 00–53（与 ISO 8601 week date 略有差异；本产品只用于"近 7 天降级"汇总）
 *  - 算法：week = floor((ordinalDay + 7 - mondayFirstDow) / 7)
 */
export function toIsoWeekKey(atMs: number = Date.now()): string {
  const d = new Date(atMs)
  const year = d.getFullYear()
  const start = new Date(year, 0, 1)
  const ordinalDay = Math.floor((d.getTime() - start.getTime()) / 86_400_000)
  // getDay(): 0=Sun, 1=Mon, ..., 6=Sat → 转为 0=Mon, ..., 6=Sun
  const mondayFirstDow = (d.getDay() + 6) % 7
  const week = Math.floor((ordinalDay + 7 - mondayFirstDow) / 7)
  const ww = String(week).padStart(2, '0')
  return `${year}-${ww}`
}
