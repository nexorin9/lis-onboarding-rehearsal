/**
 * vendor_replies 仓库 — 厂商回复原文留底。
 *
 * 用途：
 * - Step 2「应答学习」onEnter 时把最近 10 条历史应答喂给 LLM 作为上下文；
 * - 客户端 StudyReplyPanel 的"已学习"按钮后续接 POST /api/workflow/study-reply/confirm
 *   时把"已被人工核对的最新一条"也存为一条 reply 留痕。
 *
 * 关键不变量：
 * 1. append 总是带 at (Date.now())，无幂等键 — 因为厂商回复是事件，不是请求幂等。
 * 2. listByDevice 严格按 at DESC 排序，新→旧。
 * 3. limit 默认 10，与 spec 一致；调用方可传任意正整数。
 * 4. FK 到 onboarding(device_id) — 调用方必须确保 device 已建档。
 */

import type { Database as DatabaseType, Statement } from 'better-sqlite3'
import type { Store } from './db.js'

export interface VendorReplyRow {
  id: number
  deviceId: string
  stepId: string
  replyText: string
  at: number
}

export interface AppendVendorReplyInput {
  deviceId: string
  stepId: string
  replyText: string
  at?: number
}

interface VendorReplyRowDb {
  id: number
  device_id: string
  step_id: string
  reply_text: string
  at: number
}

function toReply(row: VendorReplyRowDb): VendorReplyRow {
  return {
    id: row.id,
    deviceId: row.device_id,
    stepId: row.step_id,
    replyText: row.reply_text,
    at: row.at
  }
}

export class VendorRepliesRepo {
  private readonly db: DatabaseType
  private readonly stmts: {
    insert: Statement
    listByDevice: Statement
    countByDevice: Statement
  }

  constructor(store: Store) {
    this.db = store.db
    this.stmts = {
      insert: this.db.prepare(`
        INSERT INTO vendor_replies
          (device_id, step_id, reply_text, at)
        VALUES
          (@deviceId, @stepId, @replyText, @at)
      `),
      listByDevice: this.db.prepare<[string, number], VendorReplyRowDb>(
        'SELECT * FROM vendor_replies WHERE device_id = ? ORDER BY at DESC, id DESC LIMIT ?'
      ),
      countByDevice: this.db.prepare<[string], { c: number }>(
        'SELECT COUNT(*) AS c FROM vendor_replies WHERE device_id = ?'
      )
    }
  }

  /** 追加一条厂商回复。 */
  appendReply(input: AppendVendorReplyInput): VendorReplyRow {
    const at = input.at ?? Date.now()
    const info = this.stmts.insert.run({
      deviceId: input.deviceId,
      stepId: input.stepId,
      replyText: input.replyText,
      at
    })
    return {
      id: Number(info.lastInsertRowid),
      deviceId: input.deviceId,
      stepId: input.stepId,
      replyText: input.replyText,
      at
    }
  }

  /** 取该 device 最近 limit 条回复（新→旧）。默认 limit=10。 */
  listByDevice(deviceId: string, limit: number = 10): VendorReplyRow[] {
    if (limit <= 0) return []
    const rows = this.stmts.listByDevice.all(deviceId, limit) as VendorReplyRowDb[]
    return rows.map(toReply)
  }

  countByDevice(deviceId: string): number {
    const row = this.stmts.countByDevice.get(deviceId) as { c: number }
    return row.c
  }
}
