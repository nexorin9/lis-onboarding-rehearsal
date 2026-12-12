/**
 * /api/reports 路由 — 周报 / 试运行报告下载 + 周报生成
 *
 * 路由：
 *   - POST /api/reports/generate
 *       body: { weekIso?: 'YYYY-Wxx' }（不传则取本机当前 ISO 周）
 *       落 reports/<weekIso>.md + reports/<weekIso>.csv
 *       状态码：200 成功；400 非法 weekIso；500 写入失败
 *   - GET /api/reports/:filename
 *       从 reports/ 目录读 .md / .csv 文件流式返回。
 *       安全：filename 走白名单（仅 [A-Za-z0-9_.-]+），禁止 .. / 绝对路径。
 *       状态码：200 成功；400 非法文件名；404 文件不存在。
 *
 * 设计取向：
 *   - **POST /generate 走纯函数 generateWeekly(...)**：不写新表，不抽新连接；
 *     调用方（Task 36 / 未来的定时作业）传 dbPath 与可选 mllpStats。
 *   - **流式读取**：单文件预计 50KB–1MB，express 默认已经会用 sendFile，本路由也
 *     用 createReadStream + Content-Type；不缓存内容、不验证业务字段。
 */

import { Router, type Request, type Response } from 'express'
import { createReadStream, existsSync, statSync } from 'node:fs'
import path from 'node:path'

import { projectRootDir } from '../config.js'
import { getStore } from '../../store/db.js'
import { listSimulators } from '../../mllp/simulator.js'
import { generateWeekly, writeWeeklyReport, isoWeekOf } from '../../reports/weekly.js'

export const reportsRouter: Router = Router()

const VALID_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
const ALLOWED_EXT = new Set(['.md', '.csv'])
const ISO_WEEK_RE = /^\d{4}-W\d{2}$/

function resolveReportsDir(): string {
  // 周报固定放在仓库根目录 <projectRootDir>/reports/；
  // 不与 uploadDir 同级（避免用户自定义 UPLOAD_DIR 路径时连带改周报路径）。
  return path.resolve(projectRootDir(), 'reports')
}

function jsonError(
  res: Response,
  status: number,
  code: string,
  message: string
): void {
  res.status(status).json({ code, message, retryable: false })
}

/**
 * MLLP 统计的 process 级 provider。
 * 现实里 simulator 状态是 in-memory；本路由只统计本进程当前还活着的 simulator。
 * 部署侧需要把 simulator 累计写库时再扩展 MllpStatProvider。
 */
function liveMllpStatsProvider(): {
  fetchWeeklyStats: (opts: { weekStart: number; weekEnd: number }) => {
    ack: number
    nak: number
    timeout: number
  }
} {
  return {
    fetchWeeklyStats(_opts) {
      let ack = 0
      let nak = 0
      let timeout = 0
      for (const s of listSimulators()) {
        if (s.status === 'idle' || s.status === 'stopped') continue
        ack += s.stats.ackCount
        nak += s.stats.nakCount
        timeout += s.stats.timeoutCount
      }
      return { ack, nak, timeout }
    }
  }
}

reportsRouter.post('/generate', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { weekIso?: unknown }
  const requested =
    typeof body.weekIso === 'string' && body.weekIso.length > 0
      ? body.weekIso
      : isoWeekOf(new Date())
  if (!ISO_WEEK_RE.test(requested)) {
    jsonError(res, 400, 'BAD_WEEK', `weekIso 必须是 YYYY-Wxx 形如 2026-W42；当前: ${requested}`)
    return
  }
  try {
    const store = getStore()
    const artifact = generateWeekly(requested, store.db.name, {
      mllpStats: liveMllpStatsProvider(),
      now: new Date()
    })
    const { mdPath, csvPath } = writeWeeklyReport(artifact, resolveReportsDir())
    res.status(200).json({
      weekIso: artifact.weekIso,
      weekStart: artifact.weekStart,
      weekEnd: artifact.weekEnd,
      deviceCount: artifact.deviceCount,
      snapshotCount: artifact.snapshotCount,
      replyCount: artifact.replyCount,
      ackCount: artifact.ackCount,
      nakCount: artifact.nakCount,
      timeoutCount: artifact.timeoutCount,
      mdPath,
      csvPath,
      mdBytes: Buffer.byteLength(artifact.md, 'utf-8'),
      csvBytes: Buffer.byteLength(artifact.csv, 'utf-8')
    })
  } catch (err) {
    jsonError(res, 500, 'WEEKLY_GENERATE_FAILED', (err as Error).message)
  }
})

reportsRouter.get('/:filename', (req: Request, res: Response) => {
  const raw =
    typeof req.params.filename === 'string' ? req.params.filename : ''
  if (!raw || !VALID_NAME.test(raw)) {
    jsonError(res, 400, 'BAD_FILENAME', `非法 filename: ${raw.slice(0, 64)}`)
    return
  }
  const ext = path.extname(raw).toLowerCase()
  if (!ALLOWED_EXT.has(ext)) {
    jsonError(
      res,
      400,
      'BAD_FILENAME',
      `仅支持 ${[...ALLOWED_EXT].join(' / ')} 文件，当前: ${ext || '<无后缀>'}`
    )
    return
  }
  const dir = resolveReportsDir()
  const filePath = path.join(dir, raw)
  // 再做一次 path.resolve 防 .. 绕过（VALID_NAME 已经禁止 ..，但兜底）
  const resolved = path.resolve(filePath)
  if (!resolved.startsWith(path.resolve(dir) + path.sep) && resolved !== path.resolve(dir)) {
    jsonError(res, 400, 'BAD_FILENAME', '路径越界')
    return
  }
  if (!existsSync(resolved)) {
    jsonError(res, 404, 'REPORT_NOT_FOUND', `${raw} 不存在`)
    return
  }
  let stat
  try {
    stat = statSync(resolved)
  } catch {
    jsonError(res, 404, 'REPORT_NOT_FOUND', `${raw} 不可读`)
    return
  }
  const contentType =
    ext === '.csv' ? 'text/csv; charset=utf-8' : 'text/markdown; charset=utf-8'
  res.status(200)
  res.setHeader('Content-Type', contentType)
  res.setHeader('Content-Length', String(stat.size))
  res.setHeader('X-Content-Type-Options', 'nosniff')
  const stream = createReadStream(resolved)
  stream.on('error', () => {
    if (!res.headersSent) {
      jsonError(res, 500, 'STREAM_ERROR', `读取 ${raw} 失败`)
      return
    }
    res.end()
  })
  stream.pipe(res)
})
