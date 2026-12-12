/**
 * 右侧工具栏 — 当前 step 的 toolbarButtons 容器（plan §2.2 / Task 23 + Task 27）。
 *
 * 设计要点：
 *   - 入参只有 buttons（来自 useWorkflow().toolbarButtons）；inFlight / runAction
 *     来自 useWorkflow()，由 App 透传；不依赖具体业务组件。
 *   - 行为契约：intent 以 "advance:<stepId>" 开头 → POST /api/workflow/advance
 *     （useWorkflow.runAction 已实现）；其它 intent 由 24-28 任务接续实现。
 *   - 折叠：>5 个按钮时第 6 个及之后折叠到"更多"下拉；下拉项 ≥6 个时滚动。
 *   - 状态：loading（spinner + 文案"处理中..."）/ disabled / 普通四态。
 *   - **Task 27**：当 activeStepId === 'weekly-report' 时，工具栏底部额外
 *     挂一颗 WeeklyReportButton（spec §2.2 锁定的"周报闭环"主交互）。
 *     它不参与 buttons 折叠 / popover，单独一栏且永远可见 —— 即使该步
 *     toolbarButtons 被服务端清空也能用。
 *   - **Task 31**：当 activeStepId === 'trial-run' 时，工具栏底部额外挂
 *     试运行专属动作条：暂停模拟器 / 重发测试报文。意图('intent') 走
 *     `useWorkflow.runAction` 调 POST /api/workflow/advance（暂停时
 *     intent='trial:pause'，重发时 intent='trial:resend-test'）。即使
 *     本步 toolbarButtons 还没被服务端推送，工程师也能直接操作。
 *
 * 测试入口：tests/unit/test_task23_toolbar_steppanel.ts 用 renderToString 跑
 * SSR 验证 button 渲染、className 切换、data-testid 出现位。
 */

import { useCallback, useMemo, useState } from 'react'

import type { ToolbarButtonView } from '../hooks/useWorkflow.js'
import {
  WeeklyReportButton,
  type WeeklyReportInfo
} from './WeeklyReportButton.js'

export interface ToolbarProps {
  buttons: ToolbarButtonView[]
  activeStepId: string | null
  inFlightButtonIds: ReadonlySet<string>
  runAction: (buttonId: string, intent?: string) => Promise<unknown>
  /**
   * 测试/调试用：折叠阈值。默认 5；测试时通过 props 覆盖（如 1）验证折叠路径。
   */
  collapseThreshold?: number
  /**
   * Task 27：注入到 step 6「周报汇总」右侧的周报生成按钮回调。
   * 父级可借此把 markdown 落到自己的 state / 上传 / 展示区。
   * 不传时使用默认行为：toast + clipboard。
   */
  onWeeklyReportGenerated?: (md: string, info: WeeklyReportInfo) => void
  /**
   * Task 27：测试/调试用 — 覆盖默认 weekIso（如服务端推送的 activeStepId
   * 与本组件状态不同步时使用；生产场景一般靠 activeStepId 隐式取得当前周）。
   */
  weeklyReportWeekIso?: string
  /**
   * Task 27：测试/调试用 — 直接传一个 WeeklyReportButton 元素（用于注入
   * 自定义 fetcher / clipboard 依赖）；不传则 Toolbar 自己实例化默认的。
   */
  weeklyReportSlot?: JSX.Element
}

const DEFAULT_COLLAPSE_THRESHOLD = 5

/** ISO 周号计算：YYYY-Www（与 src/reports/weekly.ts 同口径） */
function currentIsoWeek(now: Date = new Date()): string {
  // 拷贝到周一 00:00:00 UTC
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const dayNum = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1))
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7)
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`
}

function variantClass(variant: ToolbarButtonView['variant']): string {
  switch (variant) {
    case 'primary':
      return 'btn btn-primary btn-sm'
    case 'danger':
      return 'btn btn-danger btn-sm'
    case 'secondary':
    default:
      return 'btn btn-secondary btn-sm'
  }
}

export function Toolbar(props: ToolbarProps): JSX.Element {
  const {
    buttons,
    activeStepId,
    inFlightButtonIds,
    runAction,
    collapseThreshold,
    onWeeklyReportGenerated,
    weeklyReportWeekIso,
    weeklyReportSlot
  } = props
  const threshold =
    typeof collapseThreshold === 'number' && collapseThreshold >= 1
      ? collapseThreshold
      : DEFAULT_COLLAPSE_THRESHOLD
  const [popoverOpen, setPopoverOpen] = useState(false)

  const visible = useMemo(() => buttons.slice(0, threshold), [buttons, threshold])
  const overflow = useMemo(() => buttons.slice(threshold), [buttons, threshold])

  // Task 27：step 6 注入 WeeklyReportButton
  const showWeeklyReportSlot = activeStepId === 'weekly-report'
  // Task 31：step 5 注入试运行专属动作条（暂停模拟器 / 重发测试报文）
  const showTrialRunSlot = activeStepId === 'trial-run'
  const resolvedWeekIso = useMemo(() => {
    if (typeof weeklyReportWeekIso === 'string' && weeklyReportWeekIso.length > 0) {
      return weeklyReportWeekIso
    }
    return currentIsoWeek()
  }, [weeklyReportWeekIso])
  const handleWeeklyReportGenerated = useCallback(
    (md: string, info: WeeklyReportInfo) => {
      if (onWeeklyReportGenerated) onWeeklyReportGenerated(md, info)
    },
    [onWeeklyReportGenerated]
  )

  const handleClick = useCallback(
    async (button: ToolbarButtonView) => {
      if (inFlightButtonIds.has(button.id)) return
      // 折叠菜单里点击后顺手收起（视觉反馈；行为契约由 runAction 决定）
      if (overflow.some((b) => b.id === button.id)) {
        setPopoverOpen(false)
      }
      try {
        await runAction(button.id, button.id)
      } catch {
        /* runAction 自身已经吃下错误并通过 RunActionResult 返回 ok:false；这里 swallow */
      }
    },
    [inFlightButtonIds, overflow, runAction]
  )

  const handlePopoverToggle = useCallback(() => {
    setPopoverOpen((prev) => !prev)
  }, [])

  const handlePopoverClose = useCallback(() => {
    setPopoverOpen(false)
  }, [])

  if (buttons.length === 0) {
    return (
      <aside className="toolbar" data-testid="Toolbar" data-active-step={activeStepId ?? ''}>
        <p className="empty">（当前步骤未声明 toolbar 按钮；等待服务端 STEP_TOOLBAR_CHANGED）</p>
        {showWeeklyReportSlot ? (
          <div
            className="toolbar__weekly"
            data-testid="Toolbar-weekly"
            data-week-iso={resolvedWeekIso}
          >
            {weeklyReportSlot ?? (
              <WeeklyReportButton
                weekIso={resolvedWeekIso}
                onGenerated={handleWeeklyReportGenerated}
              />
            )}
          </div>
        ) : null}
        {showTrialRunSlot ? (
          <div
            className="toolbar__trial"
            data-testid="Toolbar-trial"
            data-device-id={activeStepId ?? ''}
          >
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="Toolbar-trial-pause"
              onClick={() => {
                void runAction('trial:pause', 'trial:pause')
              }}
            >
              暂停模拟器
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              data-testid="Toolbar-trial-resend"
              onClick={() => {
                void runAction('trial:resend-test', 'trial:resend-test')
              }}
            >
              重发测试报文
            </button>
          </div>
        ) : null}
      </aside>
    )
  }

  return (
    <aside className="toolbar" data-testid="Toolbar" data-active-step={activeStepId ?? ''}>
      <div className="toolbar__inner">
        {visible.map((b) => {
          const loading = inFlightButtonIds.has(b.id)
          return (
            <button
              key={b.id}
              type="button"
              className={variantClass(b.variant)}
              data-testid={`Toolbar-button-${b.id}`}
              data-variant={b.variant}
              data-loading={loading ? 'true' : 'false'}
              disabled={loading}
              aria-busy={loading}
              onClick={() => {
                void handleClick(b)
              }}
            >
              {loading ? (
                <>
                  <span className="toolbar__spinner" aria-hidden="true" />
                  <span>处理中…</span>
                </>
              ) : (
                <span>{b.title}</span>
              )}
            </button>
          )
        })}

        {overflow.length > 0 ? (
          <div className="toolbar__more" data-testid="Toolbar-more">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={handlePopoverToggle}
              aria-haspopup="menu"
              aria-expanded={popoverOpen}
              data-testid="Toolbar-more-trigger"
            >
              更多 ({overflow.length}) ▾
            </button>
            {popoverOpen ? (
              <div
                role="menu"
                className="toolbar__popover"
                data-testid="Toolbar-more-popover"
                onMouseLeave={handlePopoverClose}
              >
                <ul>
                  {overflow.map((b) => {
                    const loading = inFlightButtonIds.has(b.id)
                    return (
                      <li key={b.id} role="none">
                        <button
                          type="button"
                          role="menuitem"
                          className={variantClass(b.variant)}
                          data-testid={`Toolbar-overflow-${b.id}`}
                          data-loading={loading ? 'true' : 'false'}
                          disabled={loading}
                          aria-busy={loading}
                          onClick={() => {
                            void handleClick(b)
                          }}
                        >
                          {loading ? '处理中…' : b.title}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Task 27：step 6「周报汇总」专属动作条。独立于 toolbarButtons / 折叠，
          即使服务端未推送本步按钮也能用；专门放周报生成入口。 */}
      {showWeeklyReportSlot ? (
        <div
          className="toolbar__weekly"
          data-testid="Toolbar-weekly"
          data-week-iso={resolvedWeekIso}
        >
          {weeklyReportSlot ?? (
            <WeeklyReportButton
              weekIso={resolvedWeekIso}
              onGenerated={handleWeeklyReportGenerated}
            />
          )}
        </div>
      ) : null}

      {/* Task 31：step 5「试运行」专属动作条。独立于 toolbarButtons / 折叠，
          永远可见的"暂停模拟器 / 重发测试报文"。即使服务端还没把本步
          toolbarButtons 推过来，工程师也可以直接操作。 */}
      {showTrialRunSlot ? (
        <div
          className="toolbar__trial"
          data-testid="Toolbar-trial"
          data-device-id={activeStepId ?? ''}
        >
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="Toolbar-trial-pause"
            onClick={() => {
              void runAction('trial:pause', 'trial:pause')
            }}
          >
            暂停模拟器
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            data-testid="Toolbar-trial-resend"
            onClick={() => {
              void runAction('trial:resend-test', 'trial:resend-test')
            }}
          >
            重发测试报文
          </button>
        </div>
      ) : null}
    </aside>
  )
}

export default Toolbar
