/**
 * Step 4「协议规范」主内容面板（ContentSlot 内的业务组件）— Task 30
 *
 * 行为：
 *  - 收到 useWorkflow 推送的 STEP_TOOLBAR_CHANGED（payload 含
 *    deltas[] / uncertainty / pcapSha256 / dictionaryVersion）→ 渲染
 *    MSH/PID/OBR/OBX 字段差异表格；
 *  - 信息科对每行差异可逐项「确认 / 取消确认」；
 *  - 任一变更 → POST /api/workflow/diff-confirm（字段：deviceId/fieldPath/
 *    baseline/observed/severity/confirmed/note/actor），由服务端落
 *    onboarding_diff_confirmations（v3 migration）；响应里 total/confirmedCount
 *    同步回写到本地 specDelta.confirmCount / confirmedCount；
 *  - 全部勾完（confirmedCount === total 且 total === deltas.length）
 *    → 「已规范」按钮可点；否则禁用。
 *
 * 字段 severity：blocker / warning / info，分别用红/黄/蓝徽标；信息科
 * 至少应把 blocker 行的"差异归因"写在 note（UI 暂不做强制；后续 task
 * 31 之后若引入严格门控再补）。
 *
 * 本组件只读 useWorkflow 推送的 specDelta state；不直接 fetch WS，
 * 不再手写 fetch /api/workflow/diff-confirm 之外的接口。
 */

import { useCallback, useMemo, useState } from 'react'

import { useToast } from './feedback/index.js'
import type { SpecDeltaState } from '../hooks/useWorkflow.js'

export interface SpecDeltaPanelProps {
  deviceId: string
  specDelta: SpecDeltaState
  onConfirmDelta: (input: SpecDeltaConfirmInput) => Promise<{
    ok: boolean
    error?: string
  }>
}

export interface SpecDeltaConfirmInput {
  fieldPath: string
  baseline: string | null
  observed: string | null
  severity: SpecDeltaState['deltas'][number]['severity']
  confirmed: boolean
  note?: string | null
}

function severityVariant(
  s: SpecDeltaState['deltas'][number]['severity']
): 'blocker' | 'warning' | 'info' {
  return s
}

function severityLabel(
  s: SpecDeltaState['deltas'][number]['severity']
): string {
  switch (s) {
    case 'blocker':
      return '阻断'
    case 'warning':
      return '注意'
    case 'info':
      return '提示'
    default:
      return s
  }
}

function shortenSha(s: string | null | undefined): string {
  if (!s) return '—'
  if (s.length <= 12) return s
  return `${s.slice(0, 12)}…`
}

export function SpecDeltaPanel(props: SpecDeltaPanelProps): JSX.Element {
  const { deviceId, specDelta, onConfirmDelta } = props
  const toast = useToast()
  const [pendingField, setPendingField] = useState<string | null>(null)

  const deltas = specDelta.deltas
  const total = deltas.length
  const confirmed = specDelta.confirmedCount
  const allConfirmed = total > 0 && confirmed >= total

  const confirmedMap = useMemo(() => {
    const m = new Map<string, boolean>()
    for (const row of specDelta.confirmations) {
      m.set(row.fieldPath, row.confirmed)
    }
    return m
  }, [specDelta.confirmations])

  const handleToggle = useCallback(
    async (row: SpecDeltaState['deltas'][number], next: boolean) => {
      if (!deviceId) {
        toast.push({
          variant: 'error',
          title: '设备 ID 缺失',
          description: '请先在 Step 1 完成建档登记'
        })
        return
      }
      setPendingField(row.field)
      try {
        const res = await onConfirmDelta({
          fieldPath: row.field,
          baseline: row.baseline,
          observed: row.observed,
          severity: row.severity,
          confirmed: next
        })
        if (!res.ok) {
          toast.push({
            variant: 'error',
            title: next ? '确认失败' : '取消确认失败',
            description: res.error ?? '未知错误'
          })
        } else {
          toast.push({
            variant: 'success',
            title: next ? '已确认差异' : '已取消确认',
            description: row.field
          })
        }
      } finally {
        setPendingField(null)
      }
    },
    [deviceId, onConfirmDelta, toast]
  )

  return (
    <section className="spec-delta-panel" data-testid="SpecDeltaPanel">
      <header className="spec-delta-panel__header">
        <h2>协议规范差异（HL7 v2）</h2>
        <p className="muted">
          设备：<code>{deviceId}</code>
          {specDelta.dictionaryVersion
            ? ` · 字典版本 ${specDelta.dictionaryVersion}`
            : ''}
          {specDelta.pcapSha256
            ? ` · pcap sha256 ${shortenSha(specDelta.pcapSha256)}`
            : ''}
        </p>
      </header>

      {!specDelta.deltas || specDelta.deltas.length === 0 ? (
        <div
          className="spec-delta-panel__empty"
          data-testid="SpecDeltaPanel-empty"
        >
          {specDelta.modelStatus === 'degraded'
            ? `暂未生成差异点：${specDelta.error ?? '请确认 pcap 已上传并重试。'}`
            : '尚未生成差异点。请确认本步已通过 onEnter 推进，或先在 Step 3 上传抓包文件。'}
        </div>
      ) : (
        <>
          <div className="spec-delta-panel__status" data-testid="SpecDeltaPanel-status">
            已确认 <strong>{confirmed}</strong> / <strong>{total}</strong> 项
            {allConfirmed ? '（全部已确认，可推进至「试运行」）' : '（信息科需逐项核对）'}
            {specDelta.uncertainty?.uncertainty ? (
              <span className="spec-delta-panel__uncertainty">
                {' · 模型不确定：'}
                {specDelta.uncertainty.reason ?? '请人工复核'}
              </span>
            ) : null}
          </div>

          <table
            className="spec-delta-panel__table"
            data-testid="SpecDeltaPanel-table"
          >
            <thead>
              <tr>
                <th>字段</th>
                <th>院内规范</th>
                <th>仪器实际</th>
                <th>严重度</th>
                <th>确认</th>
              </tr>
            </thead>
            <tbody>
              {deltas.map((row) => {
                const isConfirmed = confirmedMap.get(row.field) === true
                const isPending = pendingField === row.field
                return (
                  <tr
                    key={row.field}
                    data-testid={`SpecDeltaPanel-row-${row.field}`}
                    data-severity={severityVariant(row.severity)}
                    data-confirmed={isConfirmed ? '1' : '0'}
                  >
                    <td>
                      <code>{row.field}</code>
                    </td>
                    <td>{row.baseline || '—'}</td>
                    <td>{row.observed || '—'}</td>
                    <td>
                      <span
                        className={`badge badge--${severityVariant(row.severity)}`}
                        data-testid={`SpecDeltaPanel-severity-${row.field}`}
                      >
                        {severityLabel(row.severity)}
                      </span>
                    </td>
                    <td>
                      <label
                        className="spec-delta-panel__check"
                        data-testid={`SpecDeltaPanel-check-${row.field}`}
                      >
                        <input
                          type="checkbox"
                          checked={isConfirmed}
                          disabled={isPending}
                          onChange={(ev) => {
                            void handleToggle(row, ev.target.checked)
                          }}
                        />
                        {isConfirmed ? '已确认' : '未确认'}
                      </label>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </>
      )}
    </section>
  )
}

export default SpecDeltaPanel
