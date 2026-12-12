/**
 * PcapViewer — Task 8 + Task 26 增强
 *
 * 渲染 OBX 字段流（来自抓包解析或 MLLP 帧解码）。
 * 每行展示：setId · valueType · code · 名称（字典 tooltip）· value · unit · refRange · flag · status。
 * 必填字段缺失值时整行 OBX-3/5/11 行用 .obx-missing + .required-missing 类（红色背景 + 黄边）。
 * 颜色与排版遵守 src/client/styles/global.css 里的 design tokens。
 *
 * Props:
 *   - obxFields: ObxField[]  由 src/pcap/hl7v2.ts.extractObxFields 解析得出。
 *   - glossary: ObxGlossaryEntry[]  来自 GET /api/lis/dictionary。
 *   - dictionary: FieldGlossary  与 glossary 等价的别名 prop（Task 26 spec 字段名）。
 *   - segmentSpec: Hl7SegmentSpec | null  OBX 段定义（用于 required 校验）；可选。
 *
 * 行为：
 *   - 点击 code 列 → toggle 展开 glossary 详情（释义 + 参考区间 + 单位）。
 *   - 必填缺失行 → 应用 .obx-missing + .required-missing 类（红色 + 黄边）。
 *   - 异常标志 H/HH/L/LL → 应用 .obx-flag 类（橙色）。
 *   - 状态 Final 之前的（P/C/X/D）→ 应用 .obx-pending 类（muted 色）。
 *   - OBX 字段数 ≥ 20 → 启用分页器，每页 10 条。
 *   - value 末 4 位若为数字 → 应用 .obx-row__desensitized 类（浅黄底，模拟
 *     PID-3 末 4 位脱敏位）。仅前端展示，不修改原始值。
 */

import { useMemo, useState } from 'react'

export interface ObxFieldVM {
  setId: string
  valueType: string
  observationIdentifier: string
  observationValue: string
  units: string
  referenceRange: string
  abnormalFlags: string
  resultStatus: string
}

export interface ObxGlossaryEntryVM {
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

/** Task 26 spec 字段名：FieldGlossary = glossary 的别名（结构同 MergedDictionary.obxFields 子集） */
export interface FieldGlossary {
  obxFields: ObxGlossaryEntryVM[]
}

export interface Hl7FieldSpecVM {
  id: string
  name: string
  type: string
  required: boolean
  length: number
  comment: string
}

export interface Hl7SegmentSpecVM {
  id: string
  name: string
  description: string
  fields: Hl7FieldSpecVM[]
}

export interface PcapViewerProps {
  obxFields: ObxFieldVM[]
  glossary?: ObxGlossaryEntryVM[]
  /** Task 26 字段名别名：与 glossary 二选一。优先 glossary。 */
  dictionary?: FieldGlossary | null
  segmentSpec?: Hl7SegmentSpecVM | null
}

interface ObxRowVM {
  raw: ObxFieldVM
  code: string
  name: string
  glossary: ObxGlossaryEntryVM | null
  requiredMissing: string[] // 字段名（id/name）
  flagClass: string
  rowClass: string
  desensitizedSuffix: string | null
}

const PAGE_SIZE = 10
/** OBX 字段数 ≥ 此阈值时启用分页 */
const PAGINATION_THRESHOLD = 20

function extractCode(identifier: string): string {
  if (!identifier) return ''
  const sep = '^'
  return (identifier.split(sep)[0] ?? '').trim()
}

function classifyFlag(flag: string): string {
  if (!flag) return ''
  const f = flag.toUpperCase()
  if (f === 'H' || f === 'HH' || f === 'L' || f === 'LL' || f === 'A' || f === 'AA') return 'obx-flag'
  return ''
}

function classifyStatus(status: string): string {
  if (!status) return 'obx-pending'
  const s = status.toUpperCase()
  if (s === 'F') return 'obx-final'
  if (s === 'C' || s === 'X' || s === 'D') return 'obx-corrected'
  return 'obx-pending'
}

function missingRequired(spec: Hl7SegmentSpecVM | null | undefined, raw: ObxFieldVM): string[] {
  if (!spec) return []
  const idxToValue: Record<number, string> = {
    1: raw.setId,
    2: raw.valueType,
    3: raw.observationIdentifier,
    5: raw.observationValue,
    6: raw.units,
    7: raw.referenceRange,
    8: raw.abnormalFlags,
    11: raw.resultStatus
  }
  const missing: string[] = []
  for (const f of spec.fields) {
    if (!f.required) continue
    const m = f.id.match(/^OBX-(\d+)$/)
    if (!m) continue
    const idx = Number(m[1])
    const v = idxToValue[idx]
    if (v === undefined || v === null || String(v).trim() === '') {
      missing.push(f.name || f.id)
    }
  }
  return missing
}

/** 检测 value 末 4 位是否为数字（PID-3 末 4 位脱敏位的代理判定） */
function detectDesensitizedSuffix(value: string): string | null {
  if (!value) return null
  if (value.length < 4) return null
  const tail = value.slice(-4)
  if (/^\d{4}$/.test(tail)) return tail
  return null
}

/** 把 value 切成 prefix + suffix（如 'P-2024-08-12' → 'P-2024-08-' + 高亮 4 位） */
function splitValueForHighlight(value: string): { prefix: string; suffix: string | null } {
  if (!value) return { prefix: value, suffix: null }
  const suffix = detectDesensitizedSuffix(value)
  if (suffix === null) return { prefix: value, suffix: null }
  return { prefix: value.slice(0, -4), suffix }
}

export function PcapViewer({ obxFields, glossary, dictionary, segmentSpec }: PcapViewerProps): JSX.Element {
  const [openCode, setOpenCode] = useState<string | null>(null)
  const [page, setPage] = useState(0)

  // 兼容两种 prop：glossary 优先，dictionary.obxFields 兜底
  const effectiveGlossary: ObxGlossaryEntryVM[] = useMemo(() => {
    if (glossary && glossary.length > 0) return glossary
    if (dictionary && Array.isArray(dictionary.obxFields)) return dictionary.obxFields
    return []
  }, [glossary, dictionary])

  const glossaryIndex = useMemo(() => {
    const m = new Map<string, ObxGlossaryEntryVM>()
    for (const e of effectiveGlossary) m.set(e.code.toUpperCase(), e)
    return m
  }, [effectiveGlossary])

  const rows: ObxRowVM[] = useMemo(() => {
    return obxFields.map((raw) => {
      const code = extractCode(raw.observationIdentifier)
      const entry = code ? glossaryIndex.get(code.toUpperCase()) ?? null : null
      const requiredMissing = missingRequired(segmentSpec, raw)
      const flagClass = classifyFlag(raw.abnormalFlags)
      const statusClass = classifyStatus(raw.resultStatus)
      const baseClass = 'obx-row'
      const missingClass = requiredMissing.length > 0 ? 'obx-missing required-missing' : ''
      const rowClass = [baseClass, missingClass, statusClass].filter(Boolean).join(' ')
      return {
        raw,
        code,
        name: entry ? entry.name : code || '（未识别）',
        glossary: entry,
        requiredMissing,
        flagClass: flagClass,
        rowClass,
        desensitizedSuffix: detectDesensitizedSuffix(raw.observationValue)
      }
    })
  }, [obxFields, glossaryIndex, segmentSpec])

  if (rows.length === 0) {
    return (
      <div className="pcap-viewer empty" data-testid="PcapViewer">
        <p className="empty">（暂无 OBX 字段，等待抓包解析或 MLLP 帧解码）</p>
      </div>
    )
  }

  const needsPagination = rows.length >= PAGINATION_THRESHOLD
  const totalPages = needsPagination ? Math.ceil(rows.length / PAGE_SIZE) : 1
  const safePage = Math.min(page, Math.max(0, totalPages - 1))
  const pageStart = needsPagination ? safePage * PAGE_SIZE : 0
  const pageEnd = needsPagination ? pageStart + PAGE_SIZE : rows.length
  const pageRows = needsPagination ? rows.slice(pageStart, pageEnd) : rows

  const renderValueCell = (raw: ObxFieldVM): JSX.Element => {
    if (!raw.observationValue) return <span>—</span>
    const { prefix, suffix } = splitValueForHighlight(raw.observationValue)
    if (suffix === null) return <span>{raw.observationValue}</span>
    return (
      <span>
        {prefix}
        <span className="obx-row__desensitized" data-testid="PcapViewer-desensitized">
          {suffix}
        </span>
      </span>
    )
  }

  return (
    <div className="pcap-viewer" data-testid="PcapViewer">
      <table className="obx-table">
        <thead>
          <tr>
            <th>序号</th>
            <th>类型</th>
            <th>项目代码</th>
            <th>名称</th>
            <th>检测值</th>
            <th>单位</th>
            <th>参考区间</th>
            <th>异常</th>
            <th>状态</th>
          </tr>
        </thead>
        <tbody>
          {pageRows.map((row, idx) => {
            const globalIdx = pageStart + idx
            const isOpen = openCode === `${row.code}#${globalIdx}`
            return (
              <>
                <tr
                  key={`obx-row-${globalIdx}`}
                  className={row.rowClass}
                  onClick={() => {
                    if (!row.code) return
                    setOpenCode(isOpen ? null : `${row.code}#${globalIdx}`)
                  }}
                >
                  <td>{row.raw.setId || globalIdx + 1}</td>
                  <td>
                    <code>{row.raw.valueType || '-'}</code>
                  </td>
                  <td>
                    <code>{row.code || '-'}</code>
                  </td>
                  <td>{row.name}</td>
                  <td>{renderValueCell(row.raw)}</td>
                  <td>{row.units || (row.glossary?.unit ?? '-')}</td>
                  <td>{row.raw.referenceRange || (row.glossary?.referenceRange ?? '-')}</td>
                  <td>
                    {row.raw.abnormalFlags ? (
                      <span className={row.flagClass}>{row.raw.abnormalFlags}</span>
                    ) : (
                      '-'
                    )}
                  </td>
                  <td>{row.raw.resultStatus || '-'}</td>
                </tr>
                {row.requiredMissing.length > 0 && (
                  <tr key={`obx-missing-${globalIdx}`} className="obx-missing-detail">
                    <td colSpan={9}>
                      ⚠ 必填缺失：<code>{row.requiredMissing.join(' / ')}</code>
                    </td>
                  </tr>
                )}
                {isOpen && row.glossary && (
                  <tr key={`obx-tip-${globalIdx}`} className="obx-tooltip-row">
                    <td colSpan={9}>
                      <div className="obx-tooltip">
                        <strong>{row.glossary.name}</strong>
                        <span className="obx-tooltip-meta">
                          · {row.glossary.category || '未分类'} · 单位 <code>{row.glossary.unit}</code> · 参考{' '}
                          <code>{row.glossary.referenceRange}</code>
                        </span>
                        <p>{row.glossary.glossaryZh}</p>
                      </div>
                    </td>
                  </tr>
                )}
              </>
            )
          })}
        </tbody>
      </table>
      {needsPagination ? (
        <div className="pcap-pager" data-testid="PcapViewer-pager">
          <button
            type="button"
            className="pcap-pager__btn"
            disabled={safePage === 0}
            onClick={() => setPage(safePage - 1)}
            data-testid="PcapViewer-pagerPrev"
          >
            上一页
          </button>
          <span className="pcap-pager__page" data-testid="PcapViewer-pagerPage">
            第 {safePage + 1} / {totalPages} 页
          </span>
          <button
            type="button"
            className="pcap-pager__btn"
            disabled={safePage >= totalPages - 1}
            onClick={() => setPage(safePage + 1)}
            data-testid="PcapViewer-pagerNext"
          >
            下一页
          </button>
          <span data-testid="PcapViewer-pagerRange">
            （{pageStart + 1}-{Math.min(pageEnd, rows.length)} / {rows.length}）
          </span>
        </div>
      ) : null}
    </div>
  )
}
