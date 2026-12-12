/**
 * 工作流引擎核心类型 — 6 步声明式状态机。
 *
 * 设计取向：每个 step 形如 OHIF Cornerstone Viewers 的 WorkflowStep
 * 声明式描述（id/title/toolbarButtons/layout.panels/onEnterCommand），
 * 但**过渡合法性**走显式 `order[]` 数组，避免回退与跳步。
 *
 * 状态层：每台设备一台服务内的状态行（`WorkflowState`），由 `deviceId`
 * 索引；同一台仪器跨多轮推演时，state 行内会留下 history[] 推进日志。
 */

/** 业务事件名（与 server/ws.ts 的 WsEventName 共享语义，但保留 workflow 模块内常量） */
export const WORKFLOW_EVENTS = {
  ACTIVE_STEP_CHANGED: 'ACTIVE_STEP_CHANGED',
  STEP_TOOLBAR_CHANGED: 'STEP_TOOLBAR_CHANGED',
  MLLP_FRAME: 'MLLP_FRAME',
  UPLOAD_DONE: 'UPLOAD_DONE',
  /** Step 1「建档登记」完成时由 onboarding 路由发布，DeviceList 据此实时刷新 */
  DEVICE_REGISTERED: 'DEVICE_REGISTERED',
  /**
   * Step 3「抓包」onEnter 命令推送的 tcpdump/tshark 命令字符串到达事件 —
   * 客户端据此渲染抓包命令拷贝区与「上传 pcap」按钮；payload 含 deviceId、
   * script、os、extensionId、at 字段。
   */
  SCRIPT_READY: 'SCRIPT_READY',
  /**
   * Step 5「试运行」onEnter 命令订阅 MLLP_FRAME 事件后，NAK（MSA-1 = AE/AR）
   * 帧到来时调 ModelGateway.chat(nakFollowup) 拿到「追问厂商顺序」草稿，
   * 客户端 TrialRunPanel 据此渲染追问清单。
   * payload: { deviceId, controlId, steps[], uncertainty, error, at }。
   */
  NAK_FOLLOWUP_READY: 'NAK_FOLLOWUP_READY'
} as const

export type WorkflowEventName = (typeof WORKFLOW_EVENTS)[keyof typeof WORKFLOW_EVENTS]

/** 单个工具栏按钮的声明式描述。客户端按此渲染；后端不解析。 */
export interface ToolbarButton {
  /** 业务动作 id（与 onEnterCommand / 客户端 handler 对应） */
  id: string
  /** 中文标题 */
  title: string
  /** 主操作 / 次操作 / 危险操作 */
  variant: 'primary' | 'secondary' | 'danger'
  /** 是否仅在某些 ownerRole 下可见；缺省即全部 */
  ownerRole?: 'engineer' | 'lead' | 'admin'
}

/** 布局面板声明 — 客户端按 id 映射到注册过的面板组件。 */
export interface LayoutPanel {
  id: string
  /** 占位：left / right / main / bottom / modal */
  region: 'left' | 'right' | 'main' | 'bottom' | 'modal'
  /** 默认是否展开（仅 left/right/bottom 适用） */
  defaultOpen: boolean
}

/** 进入该步时执行的命令名（字符串指令，由客户端或后续 Task 4 解释）。 */
export type StepCommand = string

/** 一步声明式工作流节点。 */
export interface WorkflowStep {
  /** 唯一 id（如 `register`、`study-reply`），与 config/steps.json 对齐 */
  id: string
  /** 中文标题（UI 显示） */
  title: string
  /** 步骤序号（0 起始，由 `order[]` 推出；手工设置允许覆盖） */
  index: number
  /** 工具栏按钮列表 */
  toolbarButtons: ToolbarButton[]
  /** 布局面板列表 */
  layout: { panels: LayoutPanel[] }
  /** 进入该步时执行的命令名（字符串指令） */
  onEnterCommand: StepCommand
  /** 离开该步时执行的命令名（字符串指令） */
  onExitCommand?: StepCommand
  /** 推进规则 id（决定何时调用 advance()） */
  advanceRule: string
  /** 责任岗位 */
  ownerRole: 'engineer' | 'lead' | 'admin'
  /**
   * 进程内的可选生命周期回调（JSON 配置里没有；测试与扩展点用）。
   * 不参与序列化，从代码注入。
   */
  onEnter?: () => void | Promise<void>
  onExit?: () => void | Promise<void>
}

/** 单步历史快照（写进 history[]）。 */
export interface HistoryEntry {
  stepId: string
  at: number
  reason: 'enter' | 'exit'
}

/** 某台仪器的工作流状态行。 */
export interface WorkflowState {
  deviceId: string
  activeStepId: string
  history: HistoryEntry[]
  updatedAt: number
}

/** 客户端可见的 step 摘要（不带函数引用）。 */
export interface StepSnapshot {
  id: string
  title: string
  index: number
  toolbarButtons: ToolbarButton[]
  layout: { panels: LayoutPanel[] }
  onEnterCommand: StepCommand
  ownerRole: WorkflowStep['ownerRole']
}

/** 非法推进异常（跳步 / 回退 / 未知 id）。 */
export class IllegalTransitionError extends Error {
  readonly code: 'ILLEGAL_TRANSITION'
  readonly fromStepId: string | null
  readonly toStepId: string
  constructor(fromStepId: string | null, toStepId: string) {
    super(
      `Illegal workflow transition: from=${fromStepId ?? '<none>'} to=${toStepId}`
    )
    this.name = 'IllegalTransitionError'
    this.code = 'ILLEGAL_TRANSITION'
    this.fromStepId = fromStepId
    this.toStepId = toStepId
  }
}

/** 重复 stepId 异常。 */
export class DuplicateStepIdError extends Error {
  readonly code: 'DUPLICATE_STEP_ID'
  readonly stepId: string
  constructor(stepId: string) {
    super(`Duplicate workflow step id: ${stepId}`)
    this.name = 'DuplicateStepIdError'
    this.code = 'DUPLICATE_STEP_ID'
    this.stepId = stepId
  }
}

/** 设备未注册异常（无状态行）。 */
export class DeviceNotRegisteredError extends Error {
  readonly code: 'DEVICE_NOT_REGISTERED'
  readonly deviceId: string
  constructor(deviceId: string) {
    super(`Device not registered: ${deviceId}`)
    this.name = 'DeviceNotRegisteredError'
    this.code = 'DEVICE_NOT_REGISTERED'
    this.deviceId = deviceId
  }
}

/** 步骤配置不合法（缺步 / id 冲突 / 缺 onEnterCommand）。 */
export class InvalidStepsConfigError extends Error {
  readonly code: 'INVALID_STEPS_CONFIG'
  readonly reason: string
  constructor(reason: string) {
    super(`Invalid steps config: ${reason}`)
    this.name = 'InvalidStepsConfigError'
    this.code = 'INVALID_STEPS_CONFIG'
    this.reason = reason
  }
}

/**
 * onEnter 期间 ModelGateway 处于 degraded 状态时抛的异常。
 * 路由层把它映射成 409 + { code: 'MODEL_DEGRADED', modelStatus: 'degraded' }，
 * 阻止仪器推进到下一步（避免把"模型失灵"被吞为"已学习"）。
 */
export class ModelDegradedError extends Error {
  readonly code: 'MODEL_DEGRADED'
  readonly deviceId: string
  readonly stepId: string
  readonly modelStatus: 'degraded'
  readonly report: unknown
  constructor(
    deviceId: string,
    stepId: string,
    report: unknown
  ) {
    super(`Model degraded while entering step ${stepId} for device ${deviceId}`)
    this.name = 'ModelDegradedError'
    this.code = 'MODEL_DEGRADED'
    this.deviceId = deviceId
    this.stepId = stepId
    this.modelStatus = 'degraded'
    this.report = report
  }
}
