/**
 * pcap 仓库 — sha256 幂等主键。
 *
 * 关键不变量：
 * 1. sha256 是文件内容的哈希，由调用方算好后传入；本仓库不读文件。
 * 2. 同一 sha256 重复 upsert 返回原行（reused=true），不写新行不刷时间。
 * 3. 路径用相对路径（如 ./data/uploads/abc.pcap），由调用方决定存哪。
 */

import type { Database as DatabaseType, Statement } from 'better-sqlite3'
import type { Store } from './db.js'

export interface PcapFileRow {
  sha256: string
  deviceId: string
  uploadedAt: number
  sizeBytes: number
  path: string
}

interface PcapRowDb {
  sha256: string
  device_id: string
  uploaded_at: number
  size_bytes: number
  path: string
}

function toPcap(row: PcapRowDb): PcapFileRow {
  return {
    sha256: row.sha256,
    deviceId: row.device_id,
    uploadedAt: row.uploaded_at,
    sizeBytes: row.size_bytes,
    path: row.path
  }
}

export interface UpsertPcapResult {
  row: PcapFileRow
  /** true 表示已存在被复用；false 表示新插入。 */
  reused: boolean
}

export class PcapRepo {
  private readonly db: DatabaseType
  private readonly stmts: {
    insert: Statement
    get: Statement
    listByDevice: Statement
  }

  constructor(store: Store) {
    this.db = store.db
    this.stmts = {
      insert: this.db.prepare(`
        INSERT INTO pcap_files
          (sha256, device_id, uploaded_at, size_bytes, path)
        VALUES
          (@sha256, @deviceId, @uploadedAt, @sizeBytes, @path)
        ON CONFLICT(sha256) DO NOTHING
      `),
      get: this.db.prepare<[string], PcapRowDb>(
        'SELECT * FROM pcap_files WHERE sha256 = ?'
      ),
      listByDevice: this.db.prepare<[string], PcapRowDb>(
        'SELECT * FROM pcap_files WHERE device_id = ? ORDER BY uploaded_at DESC'
      )
    }
  }

  upsertPcapFile(input: {
    sha256: string
    deviceId: string
    sizeBytes: number
    path: string
  }): UpsertPcapResult {
    const now = Date.now()
    const info = this.stmts.insert.run({
      sha256: input.sha256,
      deviceId: input.deviceId,
      uploadedAt: now,
      sizeBytes: input.sizeBytes,
      path: input.path
    })
    const inserted = info.changes > 0
    const row = this.getPcapFile(input.sha256)
    if (!row) {
      throw new Error(`upsertPcapFile: row not found after write (sha256=${input.sha256})`)
    }
    return { row, reused: !inserted }
  }

  getPcapFile(sha256: string): PcapFileRow | null {
    const row = this.stmts.get.get(sha256) as PcapRowDb | undefined
    return row ? toPcap(row) : null
  }

  listByDevice(deviceId: string): PcapFileRow[] {
    const rows = this.stmts.listByDevice.all(deviceId) as PcapRowDb[]
    return rows.map(toPcap)
  }
}
