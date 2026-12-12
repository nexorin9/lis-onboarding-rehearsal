/**
 * 数据库迁移 — 简单 schema_version 表 + 顺序应用。
 *
 * 设计取向：
 * 1. schema_version 表只一行 (version INTEGER PRIMARY KEY)，记录当前版本。
 * 2. 每次启动比对当前 version 与所有 migration 列表，缺哪个就 apply 哪个。
 * 3. 每个 migration 包在 BEGIN IMMEDIATE 事务里，失败回滚整个版本。
 * 4. 已应用的 migration 永不重跑（PRIMARY KEY 唯一约束兜底）。
 *
 * 命名规范：v1 = 基础五张表；v2/v3 由后续 task 按需追加。
 */

import type { Database as DatabaseType } from 'better-sqlite3'

interface Migration {
  version: number
  up: (db: DatabaseType) => void
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up: (db) => {
      // 1) onboarding 主表 — 一台仪器一行
      db.exec(`
        CREATE TABLE IF NOT EXISTS onboarding (
          device_id TEXT PRIMARY KEY,
          vendor TEXT NOT NULL,
          target_lis TEXT NOT NULL,
          contact TEXT,
          active_step_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `)
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_onboarding_active_step
          ON onboarding(active_step_id);
      `)

      // 2) 步快照表 — 推进时记录 before/after 状态
      db.exec(`
        CREATE TABLE IF NOT EXISTS onboarding_step_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          device_id TEXT NOT NULL,
          step_id TEXT NOT NULL,
          before_state_json TEXT,
          after_state_json TEXT,
          actor TEXT,
          at INTEGER NOT NULL,
          FOREIGN KEY (device_id) REFERENCES onboarding(device_id)
            ON DELETE CASCADE
        );
      `)
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_snapshots_device_at
          ON onboarding_step_snapshots(device_id, at);
      `)

      // 3) pcap_files — sha256 幂等主键
      db.exec(`
        CREATE TABLE IF NOT EXISTS pcap_files (
          sha256 TEXT PRIMARY KEY,
          device_id TEXT NOT NULL,
          uploaded_at INTEGER NOT NULL,
          size_bytes INTEGER NOT NULL,
          path TEXT NOT NULL
        );
      `)
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_pcap_device
          ON pcap_files(device_id, uploaded_at);
      `)

      // 4) vendor_replies — 厂商回复原文留底
      db.exec(`
        CREATE TABLE IF NOT EXISTS vendor_replies (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          device_id TEXT NOT NULL,
          step_id TEXT NOT NULL,
          reply_text TEXT NOT NULL,
          at INTEGER NOT NULL,
          FOREIGN KEY (device_id) REFERENCES onboarding(device_id)
            ON DELETE CASCADE
        );
      `)
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_replies_device_at
          ON vendor_replies(device_id, at);
      `)

      // 5) model_audit — 模型调用审计
      db.exec(`
        CREATE TABLE IF NOT EXISTS model_audit (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          device_id TEXT,
          step_id TEXT,
          request_id TEXT,
          system_hash TEXT,
          latency_ms INTEGER,
          prompt_tokens INTEGER,
          completion_tokens INTEGER,
          status TEXT NOT NULL,
          error TEXT,
          at INTEGER NOT NULL
        );
      `)
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_audit_device_at
          ON model_audit(device_id, at);
      `)
    }
  },
  {
    // v2: degraded_events — ModelResponse.status='degraded' 时同步落 1 行。
    // 用途：周报"近 7 天降级次数"、按设备/周聚合、不需要再 join model_audit 整张大表。
    // 字段压缩：只放 device/step/reason/systemHash/at；httpStatus/latencyMs 等冗余字段留在 model_audit。
    version: 2,
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS degraded_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          device_id TEXT,
          step_id TEXT,
          reason TEXT NOT NULL,
          system_hash TEXT,
          at INTEGER NOT NULL
        );
      `)
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_degraded_device_at
          ON degraded_events(device_id, at);
      `)
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_degraded_at
          ON degraded_events(at);
      `)
    }
  },
  {
    // v3: onboarding_diff_confirmations — Step 4 「协议规范」信息科逐项确认结果。
    // 字段说明：
    //  - field_path:  字段路径，如 MSH-9 / OBR-4.1 / OBX-3.1
    //  - baseline:    院内规范期望值（来自 LLM 草稿）
    //  - observed:    本仪器抓包实际值
    //  - severity:    blocker / warning / info
    //  - confirmed:   1 = 信息科已确认，0 = 未确认
    //  - note:        信息科备注（可空）
    //  - actor:       确认人（信息科工号 / 系统 / LLM 草稿）
    //  - at:          确认时间毫秒
    // 一个 device 在 step 4 通常会有多条确认；PK 用 AUTOINCREMENT，
    // 唯一性由 (device_id, step_id, field_path) 兜底，
    // 二次确认走 ON CONFLICT 覆盖。
    version: 3,
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS onboarding_diff_confirmations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          device_id TEXT NOT NULL,
          step_id TEXT NOT NULL,
          field_path TEXT NOT NULL,
          baseline TEXT,
          observed TEXT,
          severity TEXT,
          confirmed INTEGER NOT NULL DEFAULT 0,
          note TEXT,
          actor TEXT,
          at INTEGER NOT NULL,
          FOREIGN KEY (device_id) REFERENCES onboarding(device_id)
            ON DELETE CASCADE,
          UNIQUE (device_id, step_id, field_path)
        );
      `)
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_diff_confirmations_device
          ON onboarding_diff_confirmations(device_id, step_id, at);
      `)
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_diff_confirmations_unconfirmed
          ON onboarding_diff_confirmations(device_id, step_id, confirmed);
      `)
    }
  }
]

/** 取当前 schema_version；无记录则返 0。 */
function currentVersion(db: DatabaseType): number {
  // 先确保 schema_version 表存在
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `)
  const row = db
    .prepare<[], { version: number | null }>('SELECT MAX(version) AS version FROM schema_version')
    .get()
  return row?.version ?? 0
}

/** 应用所有未跑的 migration；幂等。 */
export function applyMigrations(db: DatabaseType): void {
  const current = currentVersion(db)
  const insertVersion = db.prepare(
    'INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)'
  )

  for (const mig of MIGRATIONS) {
    if (mig.version <= current) continue
    const tx = db.transaction(() => {
      mig.up(db)
      insertVersion.run(mig.version, Date.now())
    })
    tx()
  }
}

/** 当前最新 schema 版本（暴露给 /health 探活等）。 */
export function currentSchemaVersion(db: DatabaseType): number {
  return currentVersion(db)
}
