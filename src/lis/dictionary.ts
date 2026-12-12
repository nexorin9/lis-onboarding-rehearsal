/**
 * HL7 v2 段位 + OBX 项目字典加载与查询。
 *
 * 数据源：assets/lis/{hl7v2-segments.json, field-glossary.json}
 *   - hl7v2-segments.json 描述 MSH/PID/OBR/OBX 等段的字段定义
 *     （id/name/type/required/length/comment）。
 *   - field-glossary.json 描述常见 OBX 检验项目的代码→中文名/单位/参考区间/科普。
 *
 * 本模块是字典的**唯一**入口；浏览器侧通过 GET /api/lis/dictionary 拉取。
 * 设计原则：
 *   - 加载用 fs.readFileSync（启动时一次性读入，进程内常驻）。
 *   - lookup(segment, fieldIndex) 给段内某字段返回字段定义（含 required）。
 *     找不到返回 null（不抛错，调用方可显式处理）。
 *   - lookupObxCode(code) 给 OBX 项目代码（如 'GLU'）返回释义。
 *   - requiredForObx(obxField) 用 OBX 段的 required 规则判断该字段是否缺失/空。
 */

import { readFileSync, existsSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'

export interface Hl7FieldSpec {
  id: string
  name: string
  type: string
  required: boolean
  length: number
  comment: string
}

export interface Hl7SegmentSpec {
  id: string
  name: string
  description: string
  fields: Hl7FieldSpec[]
}

export interface Hl7SegmentsFile {
  version: string
  delimiters: {
    field: string
    component: string
    repetition: string
    escape: string
    subcomponent: string
  }
  segments: Hl7SegmentSpec[]
}

export interface ObxGlossaryEntry {
  code: string
  name: string
  unit: string
  referenceRange: string
  refLow: number | null
  refHigh: number | null
  abbrev: string
  category: string
  glossaryZh: string
}

export interface ObxGlossaryFile {
  version: string
  comment: string
  obxFields: ObxGlossaryEntry[]
}

export interface MergedDictionary {
  version: string
  delimiters: Hl7SegmentsFile['delimiters']
  segments: Hl7SegmentSpec[]
  obxFields: ObxGlossaryEntry[]
  /** 段 id → 段定义；便于 lookup 加速。 */
  segmentIndex: Map<string, Hl7SegmentSpec>
  /** 段内字段 id（如 'OBX-5'）→ 字段定义。 */
  fieldIndex: Map<string, Hl7FieldSpec>
  /** OBX 代码（如 'GLU'）→ 释义；不区分大小写。 */
  obxCodeIndex: Map<string, ObxGlossaryEntry>
}

/** 把 `hl7DictPath`（field-glossary.json 路径）推导出 segments 路径，约定同级目录。 */
export function deriveSegmentsPath(hl7DictPath: string): string {
  if (!hl7DictPath) return ''
  const dir = dirname(hl7DictPath)
  const baseDir = isAbsolute(hl7DictPath) ? '' : resolve(process.cwd(), dir)
  // field-glossary.json → hl7v2-segments.json（约定 assets/lis/ 目录内）
  return isAbsolute(hl7DictPath)
    ? hl7DictPath.replace(/field-glossary\.json$/, 'hl7v2-segments.json')
    : resolve(baseDir, 'hl7v2-segments.json')
}

export function loadDictionary(hl7DictPath: string): MergedDictionary {
  if (!hl7DictPath) {
    throw new Error('hl7DictPath is required')
  }
  if (!existsSync(hl7DictPath)) {
    throw new Error(`field-glossary.json not found at ${hl7DictPath}`)
  }
  const segmentsPath = deriveSegmentsPath(hl7DictPath)
  if (!existsSync(segmentsPath)) {
    throw new Error(`hl7v2-segments.json not found at ${segmentsPath}`)
  }
  const glossaryRaw = readFileSync(hl7DictPath, 'utf8')
  const segmentsRaw = readFileSync(segmentsPath, 'utf8')
  const glossary: ObxGlossaryFile = JSON.parse(glossaryRaw)
  const segFile: Hl7SegmentsFile = JSON.parse(segmentsRaw)

  const segmentIndex = new Map<string, Hl7SegmentSpec>()
  const fieldIndex = new Map<string, Hl7FieldSpec>()
  for (const seg of segFile.segments) {
    segmentIndex.set(seg.id, seg)
    for (const f of seg.fields) {
      fieldIndex.set(f.id, f)
    }
  }
  const obxCodeIndex = new Map<string, ObxGlossaryEntry>()
  for (const e of glossary.obxFields) {
    obxCodeIndex.set(e.code.toUpperCase(), e)
    obxCodeIndex.set(e.code.toUpperCase().replace(/[^A-Z0-9]/g, ''), e)
  }
  return {
    version: segFile.version,
    delimiters: segFile.delimiters,
    segments: segFile.segments,
    obxFields: glossary.obxFields,
    segmentIndex,
    fieldIndex,
    obxCodeIndex
  }
}

/** 按段 id 查段定义；找不到返回 null。 */
export function lookupSegment(dict: MergedDictionary, segment: string): Hl7SegmentSpec | null {
  return dict.segmentIndex.get(segment.toUpperCase()) ?? null
}

/**
 * 按段 id + 字段 HL7 编号（如 OBX-5）查字段定义。
 * 编号支持 1-based；传入 5 表示 OBX-5。
 * 找不到返回 null。
 */
export function lookup(dict: MergedDictionary, segment: string, fieldHl7Index: number): Hl7FieldSpec | null {
  const seg = lookupSegment(dict, segment)
  if (!seg) return null
  const id = `${segment.toUpperCase()}-${fieldHl7Index}`
  return dict.fieldIndex.get(id) ?? null
}

/** 按 OBX 项目代码（如 'GLU'）查释义；大小写不敏感。 */
export function lookupObxCode(dict: MergedDictionary, code: string): ObxGlossaryEntry | null {
  if (!code) return null
  const norm = code.toUpperCase().replace(/[^A-Z0-9]/g, '')
  return dict.obxCodeIndex.get(norm) ?? null
}

/**
 * 从 HL7 CE/CWE 组件字符串（如 'GLU^葡萄糖^L'）里取 code 段。
 * 组件分隔符是 ^。
 */
export function extractObxCode(identifierComponent: string): string {
  if (!identifierComponent) return ''
  const parts = identifierComponent.split('^')
  return (parts[0] ?? '').trim()
}

/**
 * 判断一段 OBX 字段流中哪些字段缺失/空（按 OBX 段位的 required 标记）。
 * 返回一个 Map<fieldHl7Index, { required: true, missing: true, value: '' }>。
 */
export function findMissingRequiredObxFields(
  dict: MergedDictionary,
  obxFieldValues: Record<number, string>
): Array<{ fieldHl7Index: number; id: string; name: string }> {
  const out: Array<{ fieldHl7Index: number; id: string; name: string }> = []
  const seg = lookupSegment(dict, 'OBX')
  if (!seg) return out
  for (const f of seg.fields) {
    if (!f.required) continue
    const match = f.id.match(/^OBX-(\d+)$/)
    if (!match) continue
    const idx = Number(match[1])
    const v = obxFieldValues[idx]
    if (v === undefined || v === null || String(v).trim() === '') {
      out.push({ fieldHl7Index: idx, id: f.id, name: f.name })
    }
  }
  return out
}
