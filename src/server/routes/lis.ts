/**
 * LIS 字典接口 — Task 8
 *
 * 浏览器侧（Step 5 / 抓包分析）需要字典做 OBX 字段 tooltip 与必填校验高亮。
 * 服务端在启动时一次性加载（src/lis/dictionary.ts.loadDictionary），
 * 进程内常驻；接口返回合并后的 segments + obxFields 视图。
 *
 * 路由：
 *   - GET /api/lis/dictionary
 *       返回 { version, delimiters, segments, obxFields }。
 *       状态码：200 成功；500 字典未加载或 IO 失败。
 *   - GET /api/lis/dictionary/lookup?segment=OBX&field=5
 *       查单个段位字段定义；找不到返回 404。
 *   - GET /api/lis/dictionary/code/:code
 *       查 OBX 项目释义（大小写不敏感）；找不到返回 404。
 *
 * 安全：所有路由只读、不接受写。字典版本走 manifest 自带 version。
 */

import { Router, type Request, type Response } from 'express'

import { readConfig } from '../config.js'
import { loadDictionary, type MergedDictionary, lookup, lookupObxCode } from '../../lis/dictionary.js'

let cachedDict: MergedDictionary | null = null
let cachedDictError: string | null = null

/** 进程内单例；解析失败缓存 error message，避免反复重读。 */
export function getDictionary(): MergedDictionary {
  if (cachedDict) return cachedDict
  if (cachedDictError) {
    throw new Error(`dictionary load failed at startup: ${cachedDictError}`)
  }
  try {
    const cfg = readConfig()
    cachedDict = loadDictionary(cfg.hl7DictPath)
    return cachedDict
  } catch (err) {
    cachedDictError = err instanceof Error ? err.message : String(err)
    throw err
  }
}

/** 暴露给其他 server 模块（upload 等）需要查字典时使用。 */
export function tryGetDictionary(): { ok: true; dict: MergedDictionary } | { ok: false; error: string } {
  try {
    return { ok: true, dict: getDictionary() }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export const lisRouter: Router = Router()

lisRouter.get('/dictionary', (_req: Request, res: Response) => {
  try {
    const dict = getDictionary()
    res.status(200).json({
      version: dict.version,
      delimiters: dict.delimiters,
      segmentCount: dict.segments.length,
      obxFieldCount: dict.obxFields.length,
      segments: dict.segments,
      obxFields: dict.obxFields
    })
  } catch (err) {
    res.status(500).json({
      code: 'DICTIONARY_LOAD_ERROR',
      message: err instanceof Error ? err.message : String(err),
      retryable: false
    })
  }
})

lisRouter.get('/dictionary/lookup', (req: Request, res: Response) => {
  try {
    const dict = getDictionary()
    const seg = typeof req.query.segment === 'string' ? req.query.segment : ''
    const fieldStr = typeof req.query.field === 'string' ? req.query.field : ''
    const field = Number(fieldStr)
    if (!seg || !Number.isFinite(field) || field < 1) {
      res.status(400).json({
        code: 'BAD_LOOKUP_QUERY',
        message: 'segment 与 field 必填；field 为正整数',
        retryable: false
      })
      return
    }
    const spec = lookup(dict, seg, field)
    if (!spec) {
      res.status(404).json({
        code: 'FIELD_NOT_FOUND',
        message: `未找到 ${seg.toUpperCase()}-${field}`,
        retryable: false
      })
      return
    }
    res.status(200).json({ segment: seg.toUpperCase(), field, spec })
  } catch (err) {
    res.status(500).json({
      code: 'DICTIONARY_LOOKUP_ERROR',
      message: err instanceof Error ? err.message : String(err),
      retryable: false
    })
  }
})

lisRouter.get('/dictionary/code/:code', (req: Request, res: Response) => {
  try {
    const dict = getDictionary()
    const code = typeof req.params.code === 'string' ? req.params.code : ''
    const entry = lookupObxCode(dict, code)
    if (!entry) {
      res.status(404).json({
        code: 'OBX_CODE_NOT_FOUND',
        message: `未找到 OBX 代码 ${code}`,
        retryable: false
      })
      return
    }
    res.status(200).json({ code: code.toUpperCase(), entry })
  } catch (err) {
    res.status(500).json({
      code: 'DICTIONARY_LOOKUP_ERROR',
      message: err instanceof Error ? err.message : String(err),
      retryable: false
    })
  }
})
