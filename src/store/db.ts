/**
 * SQLite 仓库连接 — better-sqlite3 同步 API。
 *
 * 设计取向：
 * 1. WAL 模式：写不阻塞读，容许多个 React/Vite dev 进程同时打开 DB 文件。
 * 2. foreign_keys=ON：默认 better-sqlite3 不开 FK，启用后才能让快照表与
 *    onboarding 表的 device_id 形成引用关系。
 * 3. 同步 API：仓库所有读写都是同步函数，回调走 .then() 转 promise 即可，
 *    但通常直接返回即可。
 * 4. singleton store 句柄：业务层通过 getStore() 拿同一份连接。
 *
 * 关键不变量：
 * - 任何 BEGIN IMMEDIATE 事务由业务层自己写，不在 db 层包事务。
 * - close() 必须幂等，重复调用不抛错。
 * - migrations 通过 applyMigrations(db) 启动时跑一次。
 */

import Database, { type Database as DatabaseType } from 'better-sqlite3'
import { applyMigrations } from './migrations.js'

export interface StoreOptions {
  /** 数据库文件路径；传 ':memory:' 走内存（用于测试）。 */
  dbPath: string
  /** 是否在连接时跑 migrations；默认 true。 */
  runMigrations?: boolean
  /** WAL 模式；测试场景可传 false。默认 true。 */
  wal?: boolean
}

export interface Store {
  db: DatabaseType
  close: () => void
  inMemory: boolean
}

let _store: Store | null = null

/** 进程内单例 store；不传路径时取 .env / 默认 ./data/onboarding.db。 */
export function getStore(overrides: Partial<StoreOptions> = {}): Store {
  if (_store) return _store
  const dbPath = overrides.dbPath ?? process.env.DB_PATH ?? './data/onboarding.db'
  return openStore({ dbPath, ...overrides })
}

/** 显式打开一个新 store；与 getStore() 的单例互不影响。测试用 :memory: 多开。 */
export function openStore(opts: StoreOptions): Store {
  const inMemory = opts.dbPath === ':memory:'
  const db = new Database(opts.dbPath)

  // PRAGMA 必须放在任何 SELECT 之前
  if (opts.wal !== false && !inMemory) {
    db.pragma('journal_mode = WAL')
  }
  db.pragma('foreign_keys = ON')
  db.pragma('synchronous = NORMAL')
  db.pragma('busy_timeout = 5000')

  if (opts.runMigrations !== false) {
    applyMigrations(db)
  }

  const store: Store = {
    db,
    inMemory,
    close: () => {
      try {
        db.close()
      } catch {
        // 关闭时 swallow — better-sqlite3 在已 close 句柄上 close 会抛错
      }
      if (_store === store) _store = null
    }
  }
  if (!_store) _store = store
  return store
}

/** 重置单例（测试用，调用方负责 close 旧 store）。 */
export function _resetStoreForTest(): void {
  _store = null
}
