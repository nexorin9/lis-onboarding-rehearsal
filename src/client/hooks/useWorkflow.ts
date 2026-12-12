/**
 * 浏览器端 useWorkflow React 18 hook：
 *   - 用 WebSocket 连 /ws
 *   - 解析 hello / ACTIVE_STEP_CHANGED / STEP_TOOLBAR_CHANGED / MLLP_FRAME / PONG
 *   - 指数退避重连 jitter（base 500ms，cap 4000ms）
 *
 * 入参 deviceId 仅用于日志标签；本轮不参与服务端过滤（服务端目前向所有连接广播）。
 */

import { useCallback, useEffect, useRef, useState } from 'react'

export type WsEventName =
  | 'hello'
  | 'PONG'
  | 'ACTIVE_STEP_CHANGED'
  | 'STEP_TOOLBAR_CHANGED'
  | 'MLLP_FRAME'
  | 'UPLOAD_DONE'
  | 'DEVICE_REGISTERED'
  | string

export interface WsEvent {
  event: WsEventName
  payload: unknown
  ts: number
}

export interface ToolbarButtonView {
  id: string
  title: string
  variant: 'primary' | 'secondary' | 'danger'
}

export interface PanelView {
  id: string
  region: 'left' | 'right' | 'main' | 'bottom' | 'modal'
  defaultOpen: boolean
}

/**
 * DeviceList 列表项（与 /api/onboarding/list 的 device 字段一致）。
 *  - deviceId: 仪器唯一标识
 *  - vendor/targetLis/contact: 建档登记写入字段
 *  - activeStepId: 当前服务端推送的活动步
 *  - createdAt/updatedAt: 落库时间（ms epoch）
 */
export interface DeviceMeta {
  deviceId: string
  vendor: string
  targetLis: string
  contact: string | null
  activeStepId: string
  createdAt: number
  updatedAt: number
}

/** Step 1「建档登记」表单字段。 */
export interface DeviceRegistrationForm {
  deviceId: string
  vendor: string
  targetLis: string
  contact?: string | null
  actor?: string | null
}

export interface RegisterDeviceResult {
  ok: boolean
  deviceId: string | null
  error?: string
}

/**
 * Step 2「应答学习」面板状态（与 /api/workflow/study-reply/run 返回字段对齐）。
 *  - modelStatus: 'idle' | 'asking' | 'ok' | 'degraded' | 'error'
 *  - parsed: LLM 解析后的结构化摘要（ackMsAvg / commonNakCodes / summary）
 *  - error: 模型失败 / 服务端错误时的人类可读信息
 *  - lastAt: 最近一次更新时间戳
 *  - learned: 是否已点过"已学习"按钮（仅前端 UI 状态；权威态在 vendor_replies 行数）
 */
export interface StudyReplyState {
  modelStatus: 'idle' | 'asking' | 'ok' | 'degraded' | 'error'
  historyCount: number
  parsed: StudyReplyParsed | null
  error: string | null
  lastAt: number
  learned: boolean
}

export interface StudyReplyParsed {
  ackMsAvg?: number
  commonNakCodes?: string[]
  summary?: string
  [k: string]: unknown
}

export const INITIAL_STUDY_REPLY_STATE: StudyReplyState = {
  modelStatus: 'idle',
  historyCount: 0,
  parsed: null,
  error: null,
  lastAt: 0,
  learned: false
}

/**
 * Step 4「协议规范」单条差异点（与 /api/workflow/... 推送 STEP_TOOLBAR_CHANGED
 * payload 里的 deltas[] 一致；信息科可逐项确认）。
 */
export type SpecDeltaSeverity = 'blocker' | 'warning' | 'info'

export interface SpecDeltaDelta {
  field: string
  baseline: string
  observed: string
  severity: SpecDeltaSeverity
}

export interface SpecDeltaUncertainty {
  uncertainty: boolean
  reason: string
}

/**
 * Step 4「协议规范」面板状态 — 来自 runSpecDelta 推送的 STEP_TOOLBAR_CHANGED。
 *  - deltas[]:          LLM 草稿的差异点（信息科未确认前为空）
 *  - uncertainty:       模型自评（uncertainty=true 时 UI 显示"请人工复核"）
 *  - pcapSha256:        关联的 pcap 文件指纹
 *  - dictionaryVersion: 加载的 LIS 字典版本号
 *  - confirmations:     当前 device 已勾选的字段集合（来自 /diff-confirm 响应）
 *  - confirmedCount:    当前已确认条目数（与 confirmations.length 一致；
 *                       单独留字段便于 UI 直接渲染"X / Y"）
 *  - total:             当前 deltas.length 快照
 *  - modelStatus:       'idle' | 'ok' | 'degraded'
 *  - error:             降级原因（与 modelStatus='degraded' 配套）
 *  - lastAt:            最近一次推送时间
 */
export interface SpecDeltaState {
  deltas: SpecDeltaDelta[]
  uncertainty: SpecDeltaUncertainty | null
  pcapSha256: string | null
  dictionaryVersion: string | null
  confirmations: Array<{
    fieldPath: string
    confirmed: boolean
    at: number
  }>
  confirmedCount: number
  total: number
  modelStatus: 'idle' | 'ok' | 'degraded'
  error: string | null
  lastAt: number
}

export const INITIAL_SPEC_DELTA_STATE: SpecDeltaState = {
  deltas: [],
  uncertainty: null,
  pcapSha256: null,
  dictionaryVersion: null,
  confirmations: [],
  confirmedCount: 0,
  total: 0,
  modelStatus: 'idle',
  error: null,
  lastAt: 0
}

/** /diff-confirm 路由调用参数。 */
export interface SpecDeltaConfirmInput {
  fieldPath: string
  baseline: string | null
  observed: string | null
  severity: SpecDeltaSeverity
  confirmed: boolean
  note?: string | null
}

export interface ScriptReadyPayload {
  deviceId: string
  script: string
  os: 'linux' | 'darwin' | 'win32'
  extensionId: string
  at: number
}

export interface UploadDonePayload {
  sha256: string
  deviceId: string
  sizeBytes: number
  frames: number
  obxFields: Array<{
    setId: string
    valueType: string
    observationIdentifier: string
    observationValue: string
    units: string
    referenceRange: string
    abnormalFlags: string
    resultStatus: string
  }>
  reused?: boolean
  at: number
}

export interface WorkflowView {
  activeStepId: string | null
  toolbarButtons: ToolbarButtonView[]
  panels: PanelView[]
  lastEventAt: number
  remote: string | null
  connected: boolean
  reconnectAttempts: number
  /** 已登记仪器列表（DeviceList 用）。 */
  devices: DeviceMeta[]
  /** 初始列表是否仍在加载（DeviceList 渲染骨架屏）。 */
  devicesLoading: boolean
  /** Step 2「应答学习」面板状态。 */
  studyReply: StudyReplyState
  /** Step 3「抓包」最近一次 SCRIPT_READY 事件载荷（onEnter 注入；进入步才有）。 */
  scriptReady: ScriptReadyPayload | null
  /** Step 3 最近一次 UPLOAD_DONE 事件载荷（pcap 解析后回流）。 */
  uploadDone: UploadDonePayload | null
  /** Step 4「协议规范」面板状态。 */
  specDelta: SpecDeltaState
}

/**
 * 工具栏按钮行为契约：客户端只负责 dispatch，行为真源在服务端。
 *
 * 约定：
 *  - intent 以 "advance:<stepId>" 开头 → POST /api/workflow/advance
 *  - 其它 intent（业务动作：open-registration / model.* / upload.* / simulator.* /
 *    reports.* / show_tcpdump_hint / export.*）本任务不实现真路由，
 *    runAction 在收到后 200ms 内 resolve 一个 noop 占位（后续 25-28 task 替换
 *    为真 endpoint；调用方按 promise 接口继续写即可，不被本任务阻塞）。
 */
export type RunActionResult =
  | { ok: true; intent: string; result: unknown }
  | { ok: false; intent: string; error: string }

export interface WorkflowActions {
  /**
   * 派发一个工具栏动作：返回 Promise；调用方可在 await 后做 toast / 状态更新。
   * - 派发中同一 buttonId 会进入 inFlightButtonIds；UI 据此渲染 loading。
   * - 同 buttonId 重复点击会被串行化（最新一次派发覆盖；不会并发）。
   */
  runAction: (buttonId: string, intent?: string) => Promise<RunActionResult>
  /** 正在派发中的 buttonId 集合（用于 UI loading 态）。 */
  inFlightButtonIds: ReadonlySet<string>
  /**
   * 客户端主动切换查看的步骤（仅视觉；不改服务端 activeStepId）。
   *   - 过去步骤 → 标记 "viewing"，允许 StepPanel 高亮回顾
   *   - 当前步骤 → 清除 viewing
   *   - 未来步骤 → 拒绝（disabled）
   * 服务端前进单向，本字段只用于 StepPanel "回到过去看一眼"。
   */
  setViewingStep: (stepId: string | null) => void
  /** 当前正在回顾的步骤（=null 表示跟随服务端 active）。 */
  viewingStepId: string | null
  /**
   * Step 1「建档登记」：把表单提交到 /api/onboarding/register。
   * 成功 → 等待服务端 pubsub 推 DEVICE_REGISTERED 事件回流到 devices[]。
   * 失败 → 返回 { ok:false, error }，调用方用 useToast().error() 展示。
   */
  registerDevice: (form: DeviceRegistrationForm) => Promise<RegisterDeviceResult>
  /**
   * Step 2「问模型」：POST /api/workflow/study-reply/run → 更新 view.studyReply。
   * 失败 → 返回 { ok:false, error }，调用方用 useToast().error() 展示。
   * 即便模型 degraded 也算成功（OK+degraded），由 UI 降级展示。
   */
  askStudyReplyModel: () => Promise<RunActionResult>
  /**
   * Step 2「已学习」：POST /api/workflow/study-reply/confirm → 落 vendor_reply。
   * 失败 → 返回 { ok:false, error }，调用方用 useToast().error() 展示。
   */
  confirmStudyReplyLearned: (replyText: string, summary?: string) => Promise<RunActionResult>
  /**
   * Step 4「逐项确认 / 取消确认」：POST /api/workflow/diff-confirm → 落
   * onboarding_diff_confirmations 行；响应里 total/confirmedCount 同步
   * 回写到本地 specDelta.confirmations[] 与 confirmedCount。
   * 失败 → 返回 { ok:false, error }，由 UI 提示。
   */
  confirmSpecDelta: (input: SpecDeltaConfirmInput) => Promise<RunActionResult>
}

const INITIAL: WorkflowView = {
  activeStepId: null,
  toolbarButtons: [],
  panels: [],
  lastEventAt: 0,
  remote: null,
  connected: false,
  reconnectAttempts: 0,
  devices: [],
  devicesLoading: false,
  studyReply: INITIAL_STUDY_REPLY_STATE,
  scriptReady: null,
  uploadDone: null,
  specDelta: INITIAL_SPEC_DELTA_STATE
}

function wsUrl(): string {
  if (typeof window === 'undefined') return 'ws://localhost:3000/ws'
  const loc = window.location
  const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${loc.host}/ws`
}

function pickString(v: unknown): string | null {
  return typeof v === 'string' ? v : null
}

function pickNumber(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function pickBool(v: unknown): boolean {
  return v === true
}

function pickVariant(v: unknown): ToolbarButtonView['variant'] {
  return v === 'primary' || v === 'secondary' || v === 'danger' ? v : 'secondary'
}

function pickRegion(v: unknown): PanelView['region'] {
  return v === 'left' || v === 'right' || v === 'main' || v === 'bottom' || v === 'modal'
    ? v
    : 'main'
}

function applyEvent(state: WorkflowView, evt: WsEvent): WorkflowView {
  const payload = (evt.payload ?? {}) as Record<string, unknown>
  switch (evt.event) {
    case 'hello': {
      const remote = pickString(payload.remote)
      return { ...state, remote, lastEventAt: evt.ts }
    }
    case 'ACTIVE_STEP_CHANGED': {
      const activeStepId =
        pickString(payload.activeStepId) ??
        pickString((payload.step as Record<string, unknown> | undefined)?.id)
      return { ...state, activeStepId, lastEventAt: evt.ts }
    }
    case 'STEP_TOOLBAR_CHANGED': {
      const rawButtons = Array.isArray(payload.toolbarButtons)
        ? (payload.toolbarButtons as Array<Record<string, unknown>>)
        : []
      const rawStep = payload.step as Record<string, unknown> | undefined
      const buttonsFromStep = Array.isArray(rawStep?.toolbarButtons)
        ? (rawStep.toolbarButtons as Array<Record<string, unknown>>)
        : []
      const src = rawButtons.length > 0 ? rawButtons : buttonsFromStep
      const toolbarButtons: ToolbarButtonView[] = src.map((b) => ({
        id: pickString(b.id) ?? '',
        title: pickString(b.title) ?? '',
        variant: pickVariant(b.variant)
      }))
      const rawPanels = rawStep?.layout
        ? ((rawStep.layout as Record<string, unknown>).panels as Array<Record<string, unknown>> | undefined)
        : undefined
      const panels: PanelView[] = Array.isArray(rawPanels)
        ? rawPanels.map((p) => ({
            id: pickString(p.id) ?? '',
            region: pickRegion(p.region),
            defaultOpen: pickBool(p.defaultOpen)
          }))
        : state.panels
      const activeStepId =
        pickString(payload.activeStepId) ??
        (pickString(rawStep?.id) ?? state.activeStepId)

      // Step 4「协议规范」专用：runSpecDelta 在广播 STEP_TOOLBAR_CHANGED 时把
      // deltas/uncertainty/pcapSha256/dictionaryVersion/modelStatus/error
      // 平铺到 payload；落到 view.specDelta 供 SpecDeltaPanel 渲染。
      const stepIdForSpecDelta =
        pickString(payload.stepId) ?? pickString(rawStep?.id) ?? null
      let specDelta = state.specDelta
      if (stepIdForSpecDelta === 'spec-delta') {
        const deltasRaw = Array.isArray(payload.deltas)
          ? (payload.deltas as Array<Record<string, unknown>>)
          : []
        const deltas: SpecDeltaDelta[] = deltasRaw.flatMap((d) => {
          const field = pickString(d.field) ?? ''
          const baseline = pickString(d.baseline) ?? ''
          const observed = pickString(d.observed) ?? ''
          const severityRaw = pickString(d.severity)
          const severity: SpecDeltaSeverity =
            severityRaw === 'blocker' ||
            severityRaw === 'warning' ||
            severityRaw === 'info'
              ? severityRaw
              : 'info'
          if (!field) return []
          return [{ field, baseline, observed, severity }]
        })
        const uncertaintyRaw = payload.uncertainty as
          | Record<string, unknown>
          | null
          | undefined
        const uncertainty: SpecDeltaUncertainty | null =
          uncertaintyRaw && typeof uncertaintyRaw === 'object'
            ? {
                uncertainty: pickBool(uncertaintyRaw.uncertainty),
                reason: pickString(uncertaintyRaw.reason) ?? ''
              }
            : null
        const pcapSha256 = pickString(payload.pcapSha256) ?? null
        const dictionaryVersion = pickString(payload.dictionaryVersion) ?? null
        const modelStatusRaw = pickString(payload.modelStatus)
        const modelStatus: SpecDeltaState['modelStatus'] =
          modelStatusRaw === 'ok' || modelStatusRaw === 'degraded'
            ? modelStatusRaw
            : state.specDelta.modelStatus
        const error =
          pickString(payload.error) ?? state.specDelta.error ?? null
        const total = deltas.length
        // 已有 confirmations 列表保留；新一轮 deltas 推送时只更新草稿侧。
        // 已确认条目与本轮 deltas 字段一致时自然保留；不一致则保留历史
        // （服务端 listByDevice 在设备切回时再回流）。
        const confirmedCount = state.specDelta.confirmations.filter(
          (c) => c.confirmed
        ).length
        specDelta = {
          deltas,
          uncertainty,
          pcapSha256,
          dictionaryVersion,
          confirmations: state.specDelta.confirmations,
          confirmedCount,
          total,
          modelStatus,
          error,
          lastAt: evt.ts
        }
      }

      return {
        ...state,
        activeStepId,
        toolbarButtons,
        panels,
        specDelta,
        lastEventAt: evt.ts
      }
    }
    case 'DEVICE_REGISTERED': {
      const deviceId = pickString(payload.deviceId)
      if (!deviceId) {
        return { ...state, lastEventAt: evt.ts }
      }
      const incoming: DeviceMeta = {
        deviceId,
        vendor: pickString(payload.vendor) ?? '',
        targetLis: pickString(payload.targetLis) ?? '',
        contact:
          typeof payload.contact === 'string' && payload.contact.length > 0
            ? payload.contact
            : null,
        activeStepId:
          pickString(payload.activeStepId) ?? state.activeStepId ?? 'register',
        createdAt: pickNumber(payload.at) || evt.ts,
        updatedAt: pickNumber(payload.at) || evt.ts
      }
      const others = state.devices.filter((d) => d.deviceId !== deviceId)
      // 已有 entry 且 createdAt 更大 → 保留旧 createdAt
      const existing = state.devices.find((d) => d.deviceId === deviceId)
      const merged: DeviceMeta = existing
        ? { ...incoming, createdAt: existing.createdAt || incoming.createdAt }
        : incoming
      return {
        ...state,
        devices: [merged, ...others],
        lastEventAt: evt.ts
      }
    }
    case 'SCRIPT_READY': {
      const osRaw = pickString(payload.os)
      const os: ScriptReadyPayload['os'] =
        osRaw === 'linux' || osRaw === 'darwin' || osRaw === 'win32' ? osRaw : 'linux'
      const deviceId = pickString(payload.deviceId) ?? ''
      const script = pickString(payload.script) ?? ''
      const extensionId = pickString(payload.extensionId) ?? ''
      const at = pickNumber(payload.at) || evt.ts
      return {
        ...state,
        scriptReady: { deviceId, script, os, extensionId, at },
        lastEventAt: evt.ts
      }
    }
    case 'UPLOAD_DONE': {
      const sha256 = pickString(payload.sha256) ?? ''
      const deviceId = pickString(payload.deviceId) ?? ''
      const sizeBytes = pickNumber(payload.sizeBytes)
      const frames = pickNumber(payload.frames)
      const at = pickNumber(payload.at) || evt.ts
      const obxRaw = Array.isArray(payload.obxFields)
        ? (payload.obxFields as Array<Record<string, unknown>>)
        : []
      const obxFields = obxRaw.map((o) => ({
        setId: pickString(o.setId) ?? '',
        valueType: pickString(o.valueType) ?? '',
        observationIdentifier: pickString(o.observationIdentifier) ?? '',
        observationValue: pickString(o.observationValue) ?? '',
        units: pickString(o.units) ?? '',
        referenceRange: pickString(o.referenceRange) ?? '',
        abnormalFlags: pickString(o.abnormalFlags) ?? '',
        resultStatus: pickString(o.resultStatus) ?? ''
      }))
      return {
        ...state,
        uploadDone: { sha256, deviceId, sizeBytes, frames, obxFields, at },
        lastEventAt: evt.ts
      }
    }
    case 'MLLP_FRAME':
    case 'PONG':
    default:
      return { ...state, lastEventAt: evt.ts }
  }
}

function backoffMs(attempt: number): number {
  // 指数退避：500ms * 2^attempt，cap 4000ms，加 0..250ms jitter
  const base = Math.min(4000, 500 * 2 ** attempt)
  const jitter = Math.floor(Math.random() * 250)
  return base + jitter
}

const ADVANCE_PREFIX = 'advance:'
const STUDY_REPLY_ASK_INTENT = 'study-reply:ask-model'
const STUDY_REPLY_CONFIRM_INTENT = 'study-reply:confirm-learned'

function isAdvanceIntent(intent: string | undefined): intent is string {
  return typeof intent === 'string' && intent.startsWith(ADVANCE_PREFIX)
}

function targetStepIdFromIntent(intent: string): string {
  return intent.slice(ADVANCE_PREFIX.length)
}

interface StudyReplyRunResponse {
  ok?: boolean
  modelStatus?: 'ok' | 'degraded'
  parsed?: StudyReplyParsed | null
  error?: string | null
  historyCount?: number
  at?: number
  code?: string
  message?: string
}

interface StudyReplyConfirmResponse {
  ok?: boolean
  replyId?: number
  count?: number
  at?: number
  code?: string
  message?: string
}

function asStudyReplyRunResult(body: StudyReplyRunResponse, intent: string): RunActionResult {
  if (body.ok === false) {
    return { ok: false, intent, error: body.message ?? 'study-reply 失败' }
  }
  return { ok: true, intent, result: body }
}

function asStudyReplyConfirmResult(
  body: StudyReplyConfirmResponse,
  intent: string
): RunActionResult {
  if (body.ok === false) {
    return { ok: false, intent, error: body.message ?? 'confirm 失败' }
  }
  return { ok: true, intent, result: body }
}

interface AdvanceResponse {
  ok?: boolean
  state?: { activeStepId?: string }
  code?: string
  message?: string
}

async function postAdvance(deviceId: string, targetStepId: string): Promise<AdvanceResponse> {
  const res = await fetch('/api/workflow/advance', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId, targetStepId })
  })
  let body: AdvanceResponse = {}
  try {
    body = (await res.json()) as AdvanceResponse
  } catch {
    /* 非 JSON 也按 HTTP 状态判定 */
  }
  if (!res.ok) {
    const code = body.code ?? `HTTP_${res.status}`
    const message = body.message ?? `advance 失败 HTTP ${res.status}`
    const err = new Error(`${code}: ${message}`)
    ;(err as Error & { code?: string; status?: number }).code = code
    ;(err as Error & { code?: string; status?: number }).status = res.status
    throw err
  }
  return body
}

export function useWorkflow(deviceId: string | null): WorkflowView & WorkflowActions {
  const [view, setView] = useState<WorkflowView>(INITIAL)
  const [inFlight, setInFlight] = useState<ReadonlySet<string>>(new Set())
  const [viewingStepId, setViewingStepId] = useState<string | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const attemptRef = useRef(0)
  const closedByCallerRef = useRef(false)
  const timerRef = useRef<number | null>(null)
  const deviceIdRef = useRef(deviceId)
  deviceIdRef.current = deviceId
  // 串行化同 buttonId 的派发：保留最新一次派发的 abort 句柄。
  const runTokenRef = useRef<Map<string, number>>(new Map())
  const runSeqRef = useRef(0)

  const setState = useCallback((updater: (s: WorkflowView) => WorkflowView) => {
    setView((prev) => updater(prev))
  }, [])

  const setViewingStep = useCallback((stepId: string | null) => {
    setViewingStepId(stepId)
  }, [])

  const runAction = useCallback(
    async (buttonId: string, intent?: string): Promise<RunActionResult> => {
      if (!buttonId) {
        return { ok: false, intent: intent ?? '', error: 'buttonId is required' }
      }
      const effectiveIntent = intent ?? buttonId
      const token = ++runSeqRef.current
      runTokenRef.current.set(buttonId, token)

      // 串行化：把同 buttonId 之前的派发视为"被取代"，但为了让 UI 仍然看到一次完整
      // 派发 → 完成，把 inFlight 标 true；旧派发的 await 不再回写 inFlight。
      setInFlight((prev) => {
        const next = new Set(prev)
        next.add(buttonId)
        return next
      })

      const finish = (result: RunActionResult): RunActionResult => {
        // 只在 token 仍是最新时回写 inFlight；旧派发直接丢弃结果
        if (runTokenRef.current.get(buttonId) === token) {
          setInFlight((prev) => {
            if (!prev.has(buttonId)) return prev
            const next = new Set(prev)
            next.delete(buttonId)
            return next
          })
        }
        return result
      }

      try {
        if (isAdvanceIntent(effectiveIntent)) {
          if (!deviceIdRef.current) {
            return finish({
              ok: false,
              intent: effectiveIntent,
              error: 'deviceId 未设置，无法 advance'
            })
          }
          const targetStepId = targetStepIdFromIntent(effectiveIntent)
          const body = await postAdvance(deviceIdRef.current, targetStepId)
          return finish({ ok: true, intent: effectiveIntent, result: body })
        }
        if (effectiveIntent === STUDY_REPLY_ASK_INTENT) {
          if (!deviceIdRef.current) {
            return finish({
              ok: false,
              intent: effectiveIntent,
              error: 'deviceId 未设置，无法 ask-model'
            })
          }
          setState((s) => ({
            ...s,
            studyReply: { ...s.studyReply, modelStatus: 'asking', error: null }
          }))
          const res = await fetch('/api/workflow/study-reply/run', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceId: deviceIdRef.current })
          })
          const body = (await res.json().catch(() => ({}))) as StudyReplyRunResponse
          if (!res.ok) {
            setState((s) => ({
              ...s,
              studyReply: {
                ...s.studyReply,
                modelStatus: 'error',
                error: body.message ?? `HTTP ${res.status}`
              }
            }))
            return finish({
              ok: false,
              intent: effectiveIntent,
              error: body.message ?? `HTTP ${res.status}`
            })
          }
          const status =
            body.modelStatus === 'ok' || body.modelStatus === 'degraded'
              ? body.modelStatus
              : 'ok'
          setState((s) => ({
            ...s,
            studyReply: {
              ...s.studyReply,
              modelStatus: status,
              historyCount: body.historyCount ?? s.studyReply.historyCount,
              parsed: body.parsed ?? null,
              error: body.error ?? null,
              lastAt: body.at ?? Date.now()
            }
          }))
          return finish(asStudyReplyRunResult(body, effectiveIntent))
        }
        if (effectiveIntent === STUDY_REPLY_CONFIRM_INTENT) {
          if (!deviceIdRef.current) {
            return finish({
              ok: false,
              intent: effectiveIntent,
              error: 'deviceId 未设置，无法 confirm'
            })
          }
          // 简化：confirm 按钮通常由 StudyReplyPanel 直接调 confirmStudyReplyLearned；
          // 这里仅作为 buttonId 直通的回退路径存在（保持单一入口语义）。
          return finish({
            ok: false,
            intent: effectiveIntent,
            error: 'confirm 请走 confirmStudyReplyLearned(replyText, summary)'
          })
        }
        // 业务动作：当前 task 23 仅占位；后续 25-28 替换为真 endpoint。
        // 这里返回 ok 占位结果，避免 UI 阻塞。
        if (typeof window !== 'undefined') {
          // eslint-disable-next-line no-console
          console.debug('[runAction:placeholder]', buttonId, effectiveIntent)
        }
        return finish({ ok: true, intent: effectiveIntent, result: { placeholder: true } })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return finish({ ok: false, intent: effectiveIntent, error: message })
      }
    },
    []
  )

  useEffect(() => {
    closedByCallerRef.current = false
    let cancelled = false

    const connect = (): void => {
      if (cancelled || closedByCallerRef.current) return
      const url = wsUrl()
      const ws = new WebSocket(url)
      wsRef.current = ws

      ws.onopen = () => {
        attemptRef.current = 0
        setState((s) => ({ ...s, connected: true, reconnectAttempts: 0 }))
      }

      ws.onmessage = (raw) => {
        let parsed: WsEvent | null = null
        try {
          parsed = JSON.parse(typeof raw.data === 'string' ? raw.data : String(raw.data)) as WsEvent
        } catch {
          return
        }
        if (!parsed || typeof parsed !== 'object' || typeof parsed.event !== 'string') return
        setState((s) => applyEvent(s, parsed as WsEvent))
      }

      ws.onerror = () => {
        // 浏览器在断网时连续触发 error；onclose 会负责重连
      }

      ws.onclose = () => {
        wsRef.current = null
        if (closedByCallerRef.current || cancelled) {
          setState((s) => ({ ...s, connected: false }))
          return
        }
        const nextAttempt = attemptRef.current + 1
        attemptRef.current = nextAttempt
        const wait = backoffMs(nextAttempt)
        setState((s) => ({ ...s, connected: false, reconnectAttempts: nextAttempt }))
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current)
        }
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null
          connect()
        }, wait)
      }
    }

    connect()

    return () => {
      cancelled = true
      closedByCallerRef.current = true
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      const ws = wsRef.current
      if (ws) {
        try {
          ws.close(1000, 'unmount')
        } catch {
          // ignore
        }
        wsRef.current = null
      }
    }
  }, [setState])

  // 透传一次 deviceId 变更到最近一次事件时间戳（便于调试；不参与业务）
  useEffect(() => {
    if (deviceId === null) return
    setState((s) => ({ ...s, lastEventAt: s.lastEventAt || pickNumber(Date.now()) }))
  }, [deviceId, setState])

  /**
   * Step 1「建档登记」：把 Registration modal 提交的表单送到后端。
   * 成功 → pubsub 会广播 DEVICE_REGISTERED，DeviceList 据此实时刷新（无需手动合并）。
   * 失败 → 返回 { ok: false, error }，由 UI 用 toast.error 展示。
   */
  const registerDevice = useCallback(
    async (form: DeviceRegistrationForm): Promise<RegisterDeviceResult> => {
      const payload = {
        deviceId: (form.deviceId ?? '').trim(),
        vendor: (form.vendor ?? '').trim(),
        targetLis: (form.targetLis ?? '').trim(),
        contact:
          typeof form.contact === 'string' && form.contact.trim().length > 0
            ? form.contact.trim()
            : null,
        actor:
          typeof form.actor === 'string' && form.actor.trim().length > 0
            ? form.actor.trim()
            : null
      }
      try {
        const res = await fetch('/api/onboarding/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        })
        let body: {
          ok?: boolean
          deviceId?: string
          code?: string
          message?: string
        } = {}
        try {
          body = (await res.json()) as typeof body
        } catch {
          /* 非 JSON 仍按 HTTP 状态判定 */
        }
        if (!res.ok || body.ok === false) {
          const code = body.code ?? `HTTP_${res.status}`
          const message = body.message ?? `register 失败 HTTP ${res.status}`
          return { ok: false, deviceId: payload.deviceId, error: `${code}: ${message}` }
        }
        return { ok: true, deviceId: body.deviceId ?? payload.deviceId }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return { ok: false, deviceId: payload.deviceId, error: message }
      }
    },
    []
  )

  /**
   * Step 2「问模型」：走 runAction('btn-ask-model', 'study-reply:ask-model')，
   * 让 inFlight / 串行化逻辑与 Toolbar 一致。返回 RunActionResult，
   * StudyReplyPanel 据此更新本地 studyReply 状态。
   */
  const askStudyReplyModel = useCallback(async (): Promise<RunActionResult> => {
    return runAction('btn-ask-model', STUDY_REPLY_ASK_INTENT)
  }, [runAction])

  /**
   * Step 2「已学习」：把"已被人工核对的最新一条应答"留痕到 vendor_replies。
   * 不复用 runAction（业务上由 StudyReplyPanel 直接调；不接 Toolbar buttonId）。
   */
  const confirmStudyReplyLearned = useCallback(
    async (replyText: string, summary?: string): Promise<RunActionResult> => {
      const intent = STUDY_REPLY_CONFIRM_INTENT
      if (!deviceIdRef.current) {
        return { ok: false, intent, error: 'deviceId 未设置，无法 confirm' }
      }
      if (!replyText || replyText.trim().length === 0) {
        return { ok: false, intent, error: 'replyText 不能为空' }
      }
      try {
        const res = await fetch('/api/workflow/study-reply/confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deviceId: deviceIdRef.current,
            replyText: replyText.trim(),
            summary: summary ? summary.trim() : undefined
          })
        })
        const body = (await res.json().catch(() => ({}))) as StudyReplyConfirmResponse
        if (!res.ok) {
          return asStudyReplyConfirmResult(
            { ...body, ok: false, message: body.message ?? `HTTP ${res.status}` },
            intent
          )
        }
        if (body.ok === true) {
          setState((s) => ({
            ...s,
            studyReply: {
              ...s.studyReply,
              learned: true,
              lastAt: body.at ?? Date.now()
            }
          }))
        }
        return asStudyReplyConfirmResult(body, intent)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return { ok: false, intent, error: message }
      }
    },
    []
  )

  /**
   * Step 4「逐项确认 / 取消确认」：把信息科对单条差异点的勾选状态写到
   * onboarding_diff_confirmations。响应里 total/confirmedCount 同步回写到
   * view.specDelta；客户端不维护"已勾选集合"的真源（每次切回设备时由
   * /api/workflow/state 或 STEP_TOOLBAR_CHANGED 重发）。
   *
   * 失败 → 返回 { ok: false, error }，由 UI 用 toast.error 展示。
   */
  const confirmSpecDelta = useCallback(
    async (input: SpecDeltaConfirmInput): Promise<RunActionResult> => {
      const intent = 'spec-delta:confirm'
      if (!deviceIdRef.current) {
        return { ok: false, intent, error: 'deviceId 未设置，无法 confirm spec-delta' }
      }
      if (!input.fieldPath) {
        return { ok: false, intent, error: 'fieldPath 必填' }
      }
      try {
        const res = await fetch('/api/workflow/diff-confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deviceId: deviceIdRef.current,
            stepId: 'spec-delta',
            fieldPath: input.fieldPath,
            baseline: input.baseline ?? null,
            observed: input.observed ?? null,
            severity: input.severity,
            confirmed: input.confirmed,
            note: input.note ?? null
          })
        })
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          confirmationId?: number
          fieldPath?: string
          confirmed?: boolean
          total?: number
          confirmedCount?: number
          at?: number
          code?: string
          message?: string
        }
        if (!res.ok || body.ok === false) {
          const code = body.code ?? `HTTP_${res.status}`
          const message = body.message ?? `diff-confirm 失败 HTTP ${res.status}`
          return { ok: false, intent, error: `${code}: ${message}` }
        }
        const at = body.at ?? Date.now()
        const fieldPath = body.fieldPath ?? input.fieldPath
        const confirmed = body.confirmed === true
        const total = typeof body.total === 'number' ? body.total : 0
        const confirmedCount =
          typeof body.confirmedCount === 'number' ? body.confirmedCount : 0
        setState((s) => {
          const next = s.specDelta.confirmations.filter(
            (c) => c.fieldPath !== fieldPath
          )
          next.push({ fieldPath, confirmed, at })
          return {
            ...s,
            specDelta: {
              ...s.specDelta,
              confirmations: next,
              confirmedCount,
              total,
              lastAt: at
            }
          }
        })
        return {
          ok: true,
          intent,
          result: { confirmationId: body.confirmationId, fieldPath, confirmed, total, confirmedCount, at }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return { ok: false, intent, error: message }
      }
    },
    [setState]
  )

  /**
   * DeviceList 首次挂载时拉一次列表（不依赖 WebSocket —— WS 只在事件
   * 之后增量更新，初始全量由 HTTP 拉）。
   * 失败时静默：DeviceList 自身有 loading 骨架 + 错误占位。
   */
  useEffect(() => {
    let cancelled = false
    setState((s) => ({ ...s, devicesLoading: true }))
    fetch('/api/onboarding/list', { method: 'GET' })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          devices?: DeviceMeta[]
        }
        if (cancelled) return
        if (res.ok && body.ok === true && Array.isArray(body.devices)) {
          setState((s) => ({
            ...s,
            devices: body.devices as DeviceMeta[],
            devicesLoading: false
          }))
        } else {
          setState((s) => ({ ...s, devicesLoading: false }))
        }
      })
      .catch(() => {
        if (cancelled) return
        setState((s) => ({ ...s, devicesLoading: false }))
      })
    return () => {
      cancelled = true
    }
  }, [setState])

  return {
    ...view,
    runAction,
    inFlightButtonIds: inFlight,
    setViewingStep,
    viewingStepId,
    registerDevice,
    askStudyReplyModel,
    confirmStudyReplyLearned,
    confirmSpecDelta
  }
}
