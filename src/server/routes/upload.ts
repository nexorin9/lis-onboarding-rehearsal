/**
 * /api/upload 路由 — pcap + 厂商回复上传
 *
 * POST /api/upload/pcap
 *   Content-Type: multipart/form-data
 *   字段：
 *     - file      （必填） libpcap 经典格式 .pcap 文件
 *     - deviceId  （必填） 仪器标识
 *   行为：
 *     1. multer 落盘到 cfg.uploadDir/<random>.pcap；
 *     2. 计算 sha256 → 查 pcap_files；命中 → 返回 reused=true + 原行；
 *        未命中 → 解析 pcap、统计 TCP 帧数、upsertPcapFile、写库；
 *     3. 解析失败（pcapng / 截断）→ 删盘 + 4xx；正常则发 UPLOAD_DONE 广播。
 *   状态码：
 *     200 成功（含 reused=true 幂等命中）；400 缺字段；415 UNSUPPORTED_FORMAT；
 *     413 文件超大；500 内部错误。
 *
 * POST /api/upload/reply
 *   Content-Type: application/json
 *   字段：{ deviceId, stepId, replyText }
 *   行为：把厂商回复原文写入 vendor_replies 表；同 stepId 可重复追加。
 *   状态码：200 成功；400 缺字段。
 */

import { Router, type Request, type Response } from 'express'
import multer from 'multer'
import { createHash, randomBytes } from 'node:crypto'
import { promises as fs, createReadStream } from 'node:fs'
import path from 'node:path'

import { readConfig } from '../config.js'
import { getStore } from '../../store/db.js'
import { PcapRepo } from '../../store/pcap.js'
import {
  readPcap,
  UnsupportedFormatError,
  PcapParseError
} from '../../pcap/parser.js'
import { decodeFrame } from '../../mllp/frameCodec.js'
import { parseSegments, extractObxFields } from '../../pcap/hl7v2.js'
import { getPubsub } from '../workflow-singleton.js'
import { WORKFLOW_EVENTS } from '../../workflow/types.js'

export const uploadRouter: Router = Router()

/** 一次 pcap 上传允许的最大字节数（默认 64MB）。 */
const PCAP_MAX_BYTES = 64 * 1024 * 1024

/** multer 磁盘存储：落到 cfg.uploadDir/<uuid>.pcap，扩展名固定 .pcap。 */
function makeMulter(uploadDir: string): multer.Multer {
  return multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => {
        cb(null, uploadDir)
      },
      filename: (_req, file, cb) => {
        const base = randomBytes(8).toString('hex')
        const ext = path.extname(file.originalname) || '.pcap'
        cb(null, `${base}${ext}`)
      }
    }),
    limits: { fileSize: PCAP_MAX_BYTES, files: 1 }
  })
}

function jsonError(
  res: Response,
  status: number,
  code: string,
  message: string,
  deviceId: string | null
): void {
  res.status(status).json({
    code,
    message,
    deviceId,
    retryable: status >= 500
  })
}

/** 算文件 sha256（流式读 64KB 分块，64MB 文件峰值内存 < 1MB）。 */
function sha256OfFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath, { highWaterMark: 64 * 1024 })
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
    stream.on('error', reject)
  })
}

/**
 * 从 pcap 解析后的 TCP 帧里挑出 HL7 消息并抽出 OBX 字段（脱敏后）。
 * 路径：每帧 tcpPayload → decodeFrame 抽 MLLP 帧 → 文本里抽 MSH/OBX 段 → 解析字段。
 *
 * 失败/非法载荷（截断、HEARTBEAT、不可解码）整体跳过，不让坏包影响整个上传成功。
 * 限 1000 条 OBX 防止 pcapng 大文件把广播 payload 撑爆。
 */
function extractObxFieldsFromFrames(
  frames: ReadonlyArray<{ tcpPayload: Buffer }>
): Array<{
  setId: string
  valueType: string
  observationIdentifier: string
  observationValue: string
  units: string
  referenceRange: string
  abnormalFlags: string
  resultStatus: string
}> {
  const out: Array<{
    setId: string
    valueType: string
    observationIdentifier: string
    observationValue: string
    units: string
    referenceRange: string
    abnormalFlags: string
    resultStatus: string
  }> = []
  const cap = 1000
  for (const f of frames) {
    if (out.length >= cap) break
    const payload = f.tcpPayload
    if (!payload || payload.length === 0) continue
    // MLLP 帧可能首部前缀不是 0x0B（早期 netcat 直存）—— 尝试多种偏移。
    const candidates: Buffer[] = []
    if (payload.length > 0 && payload[0] === 0x0b) candidates.push(payload)
    if (payload.length > 1 && payload[1] === 0x0b) candidates.push(payload.subarray(1))
    if (payload.length > 2 && payload[2] === 0x0b) candidates.push(payload.subarray(2))
    for (const c of candidates) {
      let buf = c
      while (buf.length > 0 && out.length < cap) {
        const decoded = decodeFrame(buf)
        if (!decoded) break
        // payload 解码
        const text = decoded.payload.toString('utf-8')
        if (text.startsWith('MSH|')) {
          try {
            const msg = parseSegments(text)
            const obx = extractObxFields(msg)
            for (const field of obx) {
              out.push({
                setId: field.setId,
                valueType: field.valueType,
                observationIdentifier: field.observationIdentifier,
                observationValue: field.observationValue,
                units: field.units,
                referenceRange: field.referenceRange,
                abnormalFlags: field.abnormalFlags,
                resultStatus: field.resultStatus
              })
              if (out.length >= cap) break
            }
          } catch {
            // 单条解析失败不影响后续
          }
        }
        // 推进到下一帧
        if (decoded.nextOffset >= buf.length) break
        buf = buf.subarray(decoded.nextOffset)
      }
    }
  }
  return out
}

/** 在一个事务里插入 vendor_replies；不返回行 id，仅写。 */
function appendVendorReply(input: {
  deviceId: string
  stepId: string
  replyText: string
}): number {
  const store = getStore()
  const info = store.db
    .prepare(
      'INSERT INTO vendor_replies (device_id, step_id, reply_text, at) VALUES (?, ?, ?, ?)'
    )
    .run(input.deviceId, input.stepId, input.replyText, Date.now())
  return Number(info.lastInsertRowid)
}

uploadRouter.post('/pcap', (req: Request, res: Response) => {
  const cfg = readConfig()
  const upload = makeMulter(cfg.uploadDir)
  // multer.single('file') — 字段名必须为 file
  upload.single('file')(req, res, async (mErr: unknown) => {
    // multer 错误
    if (mErr) {
      const e = mErr as { code?: string; message?: string; field?: string }
      if (e.code === 'LIMIT_FILE_SIZE') {
        jsonError(
          res,
          413,
          'PAYLOAD_TOO_LARGE',
          `pcap 文件超过 ${PCAP_MAX_BYTES} 字节上限`,
          null
        )
        return
      }
      jsonError(res, 400, 'UPLOAD_FAILED', e.message ?? String(mErr), null)
      return
    }
    const file = (req as Request & { file?: Express.Multer.File }).file
    const body = (req.body ?? {}) as { deviceId?: unknown }
    const deviceId =
      typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
    if (!file) {
      jsonError(res, 400, 'BAD_REQUEST', 'multipart 字段 file 必填', null)
      return
    }
    if (!deviceId) {
      // 清理落盘文件，避免孤儿
      try {
        await fs.unlink(file.path)
      } catch {
        /* ignore */
      }
      jsonError(res, 400, 'BAD_REQUEST', 'deviceId 必填', null)
      return
    }
    try {
      // 1) sha256
      const sha256 = await sha256OfFile(file.path)
      // 2) 查 sha256
      const pcapRepo = new PcapRepo(getStore())
      const existing = pcapRepo.getPcapFile(sha256)
      if (existing) {
        // 命中：删新盘文件 + 幂等返回
        try {
          await fs.unlink(file.path)
        } catch {
          /* ignore */
        }
        res.status(200).json({
          ok: true,
          reused: true,
          sha256: existing.sha256,
          deviceId: existing.deviceId,
          sizeBytes: existing.sizeBytes,
          uploadedAt: existing.uploadedAt,
          path: existing.path,
          frames: null,
          message: 'pcap sha256 已存在，复用原记录'
        })
        return
      }
      // 3) 解析
      const buf = await fs.readFile(file.path)
      let frames: ReturnType<typeof readPcap>
      try {
        frames = readPcap(buf)
      } catch (parseErr) {
        // 解析失败 — 删盘 + 抛错给 errorMiddleware
        try {
          await fs.unlink(file.path)
        } catch {
          /* ignore */
        }
        throw parseErr
      }
      // 4) 落库
      const relPath = path
        .relative(cfg.uploadDir, file.path)
        .replace(/\\/g, '/')
      const upsert = pcapRepo.upsertPcapFile({
        sha256,
        deviceId,
        sizeBytes: file.size,
        path: relPath
      })
      // 5) 广播 UPLOAD_DONE（含 OBX 字段提取，限 1000 条）
      const obxFields = extractObxFieldsFromFrames(frames)
      try {
        getPubsub().emit(WORKFLOW_EVENTS.UPLOAD_DONE, {
          sha256,
          deviceId,
          sizeBytes: file.size,
          frames: frames.length,
          obxFields,
          at: Date.now()
        })
      } catch (ePub) {
        // 广播失败不影响主结果
        // eslint-disable-next-line no-console
        console.warn('[upload.pcap] pubsub emit UPLOAD_DONE failed:', ePub)
      }
      res.status(200).json({
        ok: true,
        reused: upsert.reused,
        sha256: upsert.row.sha256,
        deviceId: upsert.row.deviceId,
        sizeBytes: upsert.row.sizeBytes,
        uploadedAt: upsert.row.uploadedAt,
        path: upsert.row.path,
        frames: frames.length,
        tcpPayloadBytes: frames.reduce(
          (acc, f) => acc + f.tcpPayload.length,
          0
        ),
        message: 'pcap 已落库 + 解析完成'
      })
    } catch (err) {
      // 已知业务异常
      if (
        err instanceof UnsupportedFormatError ||
        err instanceof PcapParseError
      ) {
        // 落到 errorMiddleware：415 / 400
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(res as any).statusCode = err instanceof UnsupportedFormatError ? 415 : 400
        jsonError(
          res,
          err instanceof UnsupportedFormatError ? 415 : 400,
          err.code,
          err.message,
          deviceId || null
        )
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      jsonError(res, 500, 'INTERNAL_ERROR', message, deviceId || null)
    }
  })
})

uploadRouter.post('/reply', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as {
    deviceId?: unknown
    stepId?: unknown
    replyText?: unknown
  }
  const deviceId =
    typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
  const stepId = typeof body.stepId === 'string' ? body.stepId.trim() : ''
  const replyText =
    typeof body.replyText === 'string' ? body.replyText : ''
  if (!deviceId || !stepId || !replyText) {
    jsonError(
      res,
      400,
      'BAD_REQUEST',
      'deviceId / stepId / replyText 必填且非空',
      deviceId || null
    )
    return
  }
  try {
    const id = appendVendorReply({ deviceId, stepId, replyText })
    res.status(200).json({
      ok: true,
      id,
      deviceId,
      stepId,
      at: Date.now(),
      message: '厂商回复已留底'
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    jsonError(res, 500, 'INTERNAL_ERROR', message, deviceId || null)
  }
})
