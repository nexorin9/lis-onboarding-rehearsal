/**
 * 浏览器一屏最小骨架 — Task 12 收敛 + Task 23 接入 Toolbar/StepPanel +
 * Task 25 接入 DeviceList + RegistrationModal。
 *
 * 渲染结构（按 plan §2.1 / §3 锁定的 slot 布局）：
 *
 *   ┌──────────────────────────────────────────────────────────────┐
 *   │ Header          （data-testid="Header"）                      │
 *   ├──────────┬───────────────────────────────────┬───────────────┤
 *   │ StepPane │ ContentSlot                        │ Toolbar       │
 *   │  l      │  (主内容)                            │  (右侧动作)   │
 *   │ (左侧)   │                                     │               │
 *   ├──────────┴───────────────────────────────────┴───────────────┤
 *   │ StatusBar       （data-testid="StatusBar"）                  │
 *   └──────────────────────────────────────────────────────────────┘
 *
 * Task 25：ContentSlot 渲染 DeviceList（已登记仪器 + 空态 + 「新登记」CTA）；
 * 点「新建档」打开 RegistrationModal；提交成功由 WS DEVICE_REGISTERED
 * 事件自动刷新 DeviceList，App 仅控制 modal 开关。
 */

import { useCallback, useMemo, useState } from 'react'

import { useWorkflow } from './hooks/useWorkflow.js'
import { ErrorBoundary, ToastContainer } from './components/feedback/index.js'
import { StepPanel, type StepDefinition } from './components/StepPanel.js'
import { Toolbar } from './components/Toolbar.js'
import { DeviceList } from './components/DeviceList.js'
import { RegistrationModal } from './components/RegistrationModal.js'
import { StudyReplyPanel } from './components/StudyReplyPanel.js'
import { CapturePanel } from './components/CapturePanel.js'
import { SpecDeltaPanel } from './components/SpecDeltaPanel.js'

/* ---------- Header ---------- */

interface HeaderProps {
  title: string
  subtitle?: string
  connected: boolean
  reconnectAttempts: number
  remote: string | null
}

function Header(props: HeaderProps): JSX.Element {
  const { title, subtitle, connected, reconnectAttempts, remote } = props
  return (
    <div className="app-shell__header" data-testid="Header">
      <div>
        <h1 className="app-shell__title">{title}</h1>
        {subtitle ? <span className="app-shell__subtitle">{subtitle}</span> : null}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        {remote ? <span className="muted" style={{ fontSize: 12 }}>remote={remote}</span> : null}
        <span
          className={`status-pill ${connected ? 'on' : ''}`}
          data-testid="Header-connection"
        >
          {connected
            ? '已连接'
            : `未连接 (重试 #${reconnectAttempts})`}
        </span>
      </div>
    </div>
  )
}

/* ---------- StatusBar ---------- */

interface StatusBarProps {
  activeStepId: string | null
  lastEventAt: number
  deviceId: string
  panelCount: number
}

function StatusBar(props: StatusBarProps): JSX.Element {
  const { activeStepId, lastEventAt, deviceId, panelCount } = props
  return (
    <div className="app-shell__status" data-testid="StatusBar">
      <span>
        设备：<code>{deviceId}</code>
      </span>
      <span>
        当前步骤：<code data-testid="StatusBar-activeStep">{activeStepId ?? '(尚未推送)'}</code>
      </span>
      <span>
        面板：<code data-testid="StatusBar-panelCount">{panelCount}</code>
      </span>
      {lastEventAt > 0 ? (
        <span>
          最近事件：<code>{new Date(lastEventAt).toLocaleTimeString()}</code>
        </span>
      ) : (
        <span className="muted">等待服务端 STEP_TOOLBAR_CHANGED ...</span>
      )}
    </div>
  )
}

/* ---------- Slot 容器（children 注入；不依赖具体业务组件） ---------- */

interface SlotProps {
  testId: string
  emptyHint: string
  children?: React.ReactNode
}

function Slot({ testId, emptyHint, children }: SlotProps): JSX.Element {
  const hasChildren =
    children !== undefined &&
    children !== null &&
    !(Array.isArray(children) && children.length === 0)
  return (
    <div data-testid={testId} className={`slot slot--${testId}`}>
      {hasChildren ? children : <p className="empty">{emptyHint}</p>}
    </div>
  )
}

/* ---------- 6 步接入状态机定义（与 config/steps.json 对齐） ---------- */

const SIX_STEPS: ReadonlyArray<StepDefinition> = [
  { id: 'register', title: '建档登记', index: 1, ownerRole: '信息科/厂商' },
  { id: 'study-reply', title: '应答学习', index: 2, ownerRole: '信息科 + LLM' },
  { id: 'capture', title: '现场抓包', index: 3, ownerRole: '信息科' },
  { id: 'spec-delta', title: '协议规范', index: 4, ownerRole: '信息科 + LLM' },
  { id: 'trial-run', title: '试运行', index: 5, ownerRole: '信息科/厂商' },
  { id: 'weekly-report', title: '周报汇总', index: 6, ownerRole: '信息科 + 临床' }
]

/* ---------- App ---------- */

export function App(): JSX.Element {
  const [deviceId, setDeviceId] = useState<string>('LIS-DEMO-001')
  const [registerOpen, setRegisterOpen] = useState(false)
  const view = useWorkflow(deviceId)
  const steps = useMemo(() => SIX_STEPS.map((s) => ({ ...s })), [])

  // 把面板总数挂到 window 上，仅供 StatusBar 调试态显示；后续 26/27 task 会替换。
  if (typeof window !== 'undefined') {
    ;(window as unknown as { __panelProbe?: number }).__panelProbe = view.panels.length
  }
  const panelCount = view.panels.length

  const handleSelectDevice = useCallback((next: string) => {
    setDeviceId(next)
  }, [])

  const handleOpenRegister = useCallback(() => {
    setRegisterOpen(true)
  }, [])

  const handleCloseRegister = useCallback(() => {
    setRegisterOpen(false)
  }, [])

  const handleRegisterSuccess = useCallback((newId: string) => {
    // 提交成功后自动切到新仪器；DeviceList 的 DEVICE_REGISTERED 事件
    // 已实时合并入 view.devices，UI 自动刷新无需手动 reload。
    if (newId) setDeviceId(newId)
  }, [])

  return (
    <ErrorBoundary>
      <div className="app-shell" data-testid="App-root">
        <Header
          title="LIS 接入推演工作台"
          subtitle="— 浏览器一屏推进 6 步接入状态机"
          connected={view.connected}
          reconnectAttempts={view.reconnectAttempts}
          remote={view.remote}
        />

        <div className="app-shell__left">
          <StepPanel
            steps={steps}
            activeStepId={view.activeStepId}
            viewingStepId={view.viewingStepId}
            panels={view.panels}
            onViewing={(id) => view.setViewingStep(id)}
            onClearViewing={() => view.setViewingStep(null)}
          />
        </div>

        <main className="app-shell__main" data-testid="ContentSlot">
          <Slot testId="ContentSlot" emptyHint="（中央内容槽位 · Task 25-28 落实 PcapViewer / ReplyPanel / WeeklyReport）">
            {view.activeStepId === 'study-reply' ? (
              <StudyReplyPanel
                deviceId={deviceId}
                state={view.studyReply}
                onAskModel={async () => {
                  const res = await view.askStudyReplyModel()
                  return { ok: res.ok, error: res.ok ? undefined : res.error }
                }}
                onConfirmLearned={async (replyText, summary) => {
                  const res = await view.confirmStudyReplyLearned(replyText, summary)
                  return { ok: res.ok, error: res.ok ? undefined : res.error }
                }}
              />
            ) : view.activeStepId === 'capture' ? (
              <CapturePanel
                deviceId={deviceId}
                scriptReady={view.scriptReady}
                uploadDone={view.uploadDone}
              />
            ) : view.activeStepId === 'spec-delta' ? (
              <SpecDeltaPanel
                deviceId={deviceId}
                specDelta={view.specDelta}
                onConfirmDelta={async (input) => {
                  const res = await view.confirmSpecDelta(input)
                  return { ok: res.ok, error: res.ok ? undefined : res.error }
                }}
              />
            ) : (
              <DeviceList
                devices={view.devices}
                selectedDeviceId={deviceId}
                loading={view.devicesLoading}
                onSelect={handleSelectDevice}
                onRegister={handleOpenRegister}
              />
            )}
          </Slot>
        </main>

        <div className="app-shell__right">
          <Toolbar
            buttons={view.toolbarButtons}
            activeStepId={view.activeStepId}
            inFlightButtonIds={view.inFlightButtonIds}
            runAction={view.runAction}
          />
        </div>

        <StatusBar
          activeStepId={view.activeStepId}
          lastEventAt={view.lastEventAt}
          deviceId={deviceId}
          panelCount={panelCount}
        />
      </div>

      <RegistrationModal
        open={registerOpen}
        onClose={handleCloseRegister}
        onSubmit={view.registerDevice}
        onSuccess={handleRegisterSuccess}
      />

      {/* Toast 容器固定挂在根节点外层，与布局解耦；ErrorBoundary 之外以便
          自身崩溃时仍能展示降级面板同时保留通知能力。 */}
      <ToastContainer />
    </ErrorBoundary>
  )
}
