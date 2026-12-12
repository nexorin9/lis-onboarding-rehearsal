/**
 * 左侧 6 步导览（plan §2.2 / Task 23）。
 *
 * 设计要点：
 *   - 入参 steps 来自 config/steps.json（6 步接入状态机）；activeStepId 来自
 *     useWorkflow；viewingStepId 来自 useWorkflow.viewingStepId。
 *   - 当前步骤高亮 + ≤200ms pulse 动画（CSS 控制 transition 时长）。
 *   - 过去步骤可点击回顾 → 调 onViewing(stepId)；未来步骤 disabled。
 *   - 不依赖具体业务组件；不调任何 fetch。
 *
 * 测试入口：tests/unit/test_task23_toolbar_steppanel.ts 验证：
 *   - SSR 渲染 6 行（来自 mock steps[]）
 *   - active 行带 data-testid="StepPanel-row--active"
 *   - viewing 行带 data-testid="StepPanel-row--viewing"
 *   - 未来步骤的 button 渲染 disabled=true
 */

import { useCallback, useMemo } from 'react'

import type { PanelView } from '../hooks/useWorkflow.js'

export interface StepDefinition {
  id: string
  title: string
  index: number
  ownerRole?: string
}

export interface StepPanelRow {
  step: StepDefinition
  state: 'past' | 'active' | 'future' | 'viewing'
  disabled: boolean
  ariaCurrent: 'step' | 'false'
  isViewing: boolean
}

export interface StepPanelState {
  rows: StepPanelRow[]
  activeIndex: number
  viewingIndex: number
}

export function useStepPanelState(
  steps: StepDefinition[],
  activeStepId: string | null,
  viewingStepId: string | null
): StepPanelState {
  return useMemo(() => {
    const idxById = new Map<string, number>()
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i]
      if (s) idxById.set(s.id, i)
    }
    const activeIndex = activeStepId ? (idxById.get(activeStepId) ?? -1) : -1
    const viewingIndex = viewingStepId ? (idxById.get(viewingStepId) ?? -1) : -1
    const rows: StepPanelRow[] = steps.map((step, i) => {
      const isActive = i === activeIndex
      const isViewing = i === viewingIndex
      // 状态机尚未启动（activeIndex === -1）时，所有行都是 future；
      // 启动后，按 i 与 activeIndex 的大小关系判定 past/active/future。
      const state: StepPanelRow['state'] = isActive
        ? 'active'
        : isViewing
          ? 'viewing'
          : activeIndex < 0 || i > activeIndex
            ? 'future'
            : 'past'
      return {
        step,
        state,
        disabled: state === 'future',
        ariaCurrent: isActive ? 'step' : 'false',
        isViewing
      }
    })
    return { rows, activeIndex, viewingIndex }
  }, [steps, activeStepId, viewingStepId])
}

export interface StepPanelProps {
  steps: StepDefinition[]
  activeStepId: string | null
  viewingStepId: string | null
  /** 视觉面板元数据（仅用于统计展示，行为由 useWorkflow.runAction 决定） */
  panels: PanelView[]
  onViewing: (stepId: string) => void
  onClearViewing: () => void
}

export function StepPanel(props: StepPanelProps): JSX.Element {
  const { steps, activeStepId, viewingStepId, panels, onViewing, onClearViewing } = props
  const state = useStepPanelState(steps, activeStepId, viewingStepId)

  const handleRowClick = useCallback(
    (row: StepPanelRow) => {
      if (row.disabled) return
      if (row.state === 'active') {
        if (viewingStepId !== null) onClearViewing()
        return
      }
      if (row.state === 'viewing') {
        onClearViewing()
        return
      }
      onViewing(row.step.id)
    },
    [onViewing, onClearViewing, viewingStepId]
  )

  return (
    <nav
      className="step-panel"
      data-testid="StepPanel"
      data-active-step={activeStepId ?? ''}
      data-viewing-step={viewingStepId ?? ''}
      aria-label="6 步接入导览"
    >
      <div className="step-panel__head">
        <span className="step-panel__title">接入步骤</span>
        <span className="step-panel__meta">面板：{panels.length}</span>
      </div>
      <ol className="step-panel__list" role="list">
        {state.rows.map((row) => {
          const isActive = row.state === 'active'
          const isViewing = row.state === 'viewing'
          const isPast = row.state === 'past'
          return (
            <li
              key={row.step.id}
              className={`step-panel__row step-panel__row--${row.state}`}
              data-testid={`StepPanel-row-${row.step.id}`}
              data-state={row.state}
              data-active={isActive ? 'true' : 'false'}
              data-viewing={isViewing ? 'true' : 'false'}
              aria-current={row.ariaCurrent}
            >
              <button
                type="button"
                className="step-panel__btn"
                onClick={() => handleRowClick(row)}
                disabled={row.disabled}
                aria-current={row.ariaCurrent}
                data-testid={`StepPanel-btn-${row.step.id}`}
              >
                <span className="step-panel__index" aria-hidden="true">
                  {row.step.index}
                </span>
                <span className="step-panel__text">
                  <span className="step-panel__step-title">{row.step.title}</span>
                  {row.step.ownerRole ? (
                    <span className="step-panel__role muted">责任岗：{row.step.ownerRole}</span>
                  ) : null}
                </span>
                {isActive ? (
                  <span className="step-panel__tag step-panel__tag--active" data-testid="StepPanel-tag-active">
                    进行中
                  </span>
                ) : null}
                {isViewing ? (
                  <span className="step-panel__tag step-panel__tag--viewing" data-testid="StepPanel-tag-viewing">
                    回顾
                  </span>
                ) : null}
                {isPast && !isActive && !isViewing ? (
                  <span className="step-panel__tag step-panel__tag--past">已完成</span>
                ) : null}
                {row.state === 'future' ? (
                  <span className="step-panel__tag step-panel__tag--future muted">未开始</span>
                ) : null}
              </button>
            </li>
          )
        })}
      </ol>
    </nav>
  )
}

export default StepPanel
