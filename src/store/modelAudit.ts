/**
 * model_audit 仓库 — 模型调用审计。
 *
 * 字段语义：
 * - requestId：业务层传入（通常 UUIDv4）；同一调用多次重试共享。
 * - systemHash：system prompt 哈希，便于追溯 prompt 版本。
 * - status: 'ok' | 'degraded' | 'error'，与 ModelResponse.status 对齐。
 * - promptTokens / completionTokens 由 OpenAI-compatible 响应 usage 字段回填。
 * - latencyMs：端到端 wall clock，纳秒精度由调用方换算成毫秒。
 */

import type { Database as DatabaseType, Statement } from 'better-sqlite3'
import type { Store } from './db.js'

export type ModelAuditStatus = 'ok' | 'degraded' | 'error'

export interface ModelAuditRow {
  id: number
  deviceId: string | null
  stepId: string | null
  requestId: string | null
  systemHash: string | null
  latencyMs: number | null
  promptTokens: number | null
  completionTokens: number | null
  status: ModelAuditStatus
  error: string | null
  at: number
}

interface AuditRowDb {
  id: number
  device_id: string | null
  step_id: string | null
  request_id: string | null
  system_hash: string | null
  latency_ms: number | null
  prompt_tokens: number | null
  completion_tokens: number | null
  status: string
  error: string | null
  at: number
}

function toAudit(row: AuditRowDb): ModelAuditRow {
  return {
    id: row.id,
    deviceId: row.device_id,
    stepId: row.step_id,
    requestId: row.request_id,
    systemHash: row.system_hash,
    latencyMs: row.latency_ms,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    status: row.status as ModelAuditStatus,
    error: row.error,
    at: row.at
  }
}

export interface AppendAuditInput {
  deviceId?: string | null
  stepId?: string | null
  requestId?: string | null
  systemHash?: string | null
  latencyMs?: number | null
  promptTokens?: number | null
  completionTokens?: number | null
  status: ModelAuditStatus
  error?: string | null
  at?: number
}

export class ModelAuditRepo {
  private readonly db: DatabaseType
  private readonly stmts: {
    insert: Statement
    listByDevice: Statement
  }

  constructor(store: Store) {
    this.db = store.db
    this.stmts = {
      insert: this.db.prepare(`
        INSERT INTO model_audit
          (device_id, step_id, request_id, system_hash, latency_ms,
           prompt_tokens, completion_tokens, status, error, at)
        VALUES
          (@deviceId, @stepId, @requestId, @systemHash, @latencyMs,
           @promptTokens, @completionTokens, @status, @error, @at)
      `),
      listByDevice: this.db.prepare<[string], AuditRowDb>(
        'SELECT * FROM model_audit WHERE device_id = ? ORDER BY at DESC, id DESC'
      )
    }
  }

  appendAudit(input: AppendAuditInput): ModelAuditRow {
    const at = input.at ?? Date.now()
    const info = this.stmts.insert.run({
      deviceId: input.deviceId ?? null,
      stepId: input.stepId ?? null,
      requestId: input.requestId ?? null,
      systemHash: input.systemHash ?? null,
      latencyMs: input.latencyMs ?? null,
      promptTokens: input.promptTokens ?? null,
      completionTokens: input.completionTokens ?? null,
      status: input.status,
      error: input.error ?? null,
      at
    })
    return {
      id: Number(info.lastInsertRowid),
      deviceId: input.deviceId ?? null,
      stepId: input.stepId ?? null,
      requestId: input.requestId ?? null,
      systemHash: input.systemHash ?? null,
      latencyMs: input.latencyMs ?? null,
      promptTokens: input.promptTokens ?? null,
      completionTokens: input.completionTokens ?? null,
      status: input.status,
      error: input.error ?? null,
      at
    }
  }

  listAuditByDevice(deviceId: string): ModelAuditRow[] {
    const rows = this.stmts.listByDevice.all(deviceId) as AuditRowDb[]
    return rows.map(toAudit)
  }
}
