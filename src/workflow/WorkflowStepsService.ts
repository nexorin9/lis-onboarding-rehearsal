/**
 * WorkflowStepsService — 6 步声明式状态机的运行时。
 *
 * 核心契约：
 * 1. 构造时一次性吃下 6 步 + 它们的顺序（order 数组）；
 * 2. 每台设备持有一行 `WorkflowState`（deviceId → state）；
 * 3. 推进语义：`advance(deviceId, targetStepId)` 必须落在 `currentIndex + 1`；
 *    跳步 / 回退 / 未知 id → `IllegalTransitionError`；同一台仪器并发推进由
 *    `Map<deviceId, Promise>` 串行化（防重入）。
 * 4. onEnter / onExit 回调同步在 transition 内调用；不抛错到 caller。
 * 5. 推进成功时同步广播：
 *    - `ACTIVE_STEP_CHANGED` { deviceId, fromStepId, toStepId }
 *    - `STEP_TOOLBAR_CHANGED` { deviceId, stepId, toolbarButtons }
 *    并写 history（enter 项）。
 */

import type { PubSub } from './pubsub.js'
import type { OnboardingRepo } from '../store/onboarding.js'
import type { OnEnterCommandFn, OnEnterContext } from './commands/studyReply.js'
import {
  type HistoryEntry,
  type StepSnapshot,
  type WorkflowState,
  type WorkflowStep,
  DeviceNotRegisteredError,
  DuplicateStepIdError,
  IllegalTransitionError,
  ModelDegradedError,
  WORKFLOW_EVENTS
} from './types.js'

export interface ActiveStepInfo {
  step: StepSnapshot
  state: WorkflowState
}

export interface AdvanceOptions {
  /** 跳过 onEnter / onExit 生命周期（仅测试用） */
  skipLifecycle?: boolean
  /** 推进的执行人（写入步快照 actor 字段；测试可省略） */
  actor?: string | null
}

export interface RegisterDeviceOptions {
  /** 初始步 id（默认 = order[0]） */
  initialStepId?: string
  /** 厂商名；与 store 一起传入时落 onboarding.vendor */
  vendor?: string
  /** 目标 LIS 标识；与 store 一起传入时落 onboarding.target_lis */
  targetLis?: string
  /** 厂商联系方式 */
  contact?: string | null
  /** 注册人（写步快照 actor） */
  actor?: string | null
}

export class WorkflowStepsService {
  private readonly steps: WorkflowStep[]
  private readonly stepById: Map<string, WorkflowStep>
  private readonly orderedIds: readonly string[]
  private readonly pubsub: PubSub
  /** onEnter 命令注册表（key = step.onEnterCommand 字符串）。 */
  private readonly commands: Map<string, OnEnterCommandFn>
  /** 命令执行所需的 store / gateway；未注入则 onEnter 命令被跳过。 */
  private onEnterCtx: OnEnterContext | null = null
  /** 持久化钩子；未注入则只走内存 + 广播。 */
  private onboardingRepo: OnboardingRepo | null = null
  /** 已注册设备到 (vendor, targetLis, contact) 的映射；仅在调用方未提供时回查。 */
  private readonly deviceMeta = new Map<string, { vendor: string; targetLis: string; contact: string | null }>()
  private readonly states = new Map<string, WorkflowState>()
  private readonly inflight = new Map<string, Promise<ActiveStepInfo>>()

  constructor(args: {
    steps: WorkflowStep[]
    pubsub: PubSub
    commands?: Record<string, OnEnterCommandFn>
  }) {
    this.pubsub = args.pubsub
    this.orderedIds = args.steps.map((s) => s.id)
    this.steps = args.steps.map((s) => ({ ...s }))
    this.stepById = new Map()
    for (const s of this.steps) {
      if (this.stepById.has(s.id)) {
        throw new DuplicateStepIdError(s.id)
      }
      this.stepById.set(s.id, s)
    }
    this.commands = new Map()
    if (args.commands) {
      for (const [k, v] of Object.entries(args.commands)) {
        this.commands.set(k, v)
      }
    }
  }

  /** 注入持久化钩子；后续 registerDevice/advance 会写库。 */
  setOnboardingRepo(repo: OnboardingRepo): void {
    this.onboardingRepo = repo
  }

  /**
   * 注入 onEnter 命令执行所需的 context（store / pubsub / gateway）。
   * 未注入时 onEnter 命令被跳过（即仅执行 in-process 的 step.onEnter 回调）。
   */
  setOnEnterContext(ctx: OnEnterContext): void {
    this.onEnterCtx = ctx
  }

  /** 测试 / 扩展用：动态注册 onEnter 命令。 */
  registerCommand(name: string, fn: OnEnterCommandFn): void {
    this.commands.set(name, fn)
  }

  /** 只读访问。 */
  listSteps(): StepSnapshot[] {
    return this.steps.map(toSnapshot)
  }

  getStepById(id: string): StepSnapshot | null {
    const s = this.stepById.get(id)
    return s ? toSnapshot(s) : null
  }

  getOrderedIds(): readonly string[] {
    return this.orderedIds
  }

  /** 注册一台新设备并把状态置到 `order[0]`；幂等，已存在则保留原状态。 */
  async registerDevice(
    deviceId: string,
    opts: RegisterDeviceOptions = {}
  ): Promise<WorkflowState> {
    const existing = this.states.get(deviceId)
    if (existing) return existing
    const initialId = opts.initialStepId ?? this.orderedIds[0]!
    const initial = this.stepById.get(initialId)
    if (!initial) {
      throw new IllegalTransitionError(null, initialId)
    }
    // vendor/targetLis 必须至少给一个才能落库；否则视为"不持久化"
    const persistable =
      this.onboardingRepo !== null && opts.vendor && opts.targetLis
    if (persistable) {
      this.deviceMeta.set(deviceId, {
        vendor: opts.vendor!,
        targetLis: opts.targetLis!,
        contact: opts.contact ?? null
      })
    }
    const now = Date.now()
    const state: WorkflowState = {
      deviceId,
      activeStepId: initial.id,
      history: [{ stepId: initial.id, at: now, reason: 'enter' }],
      updatedAt: now
    }
    this.states.set(deviceId, state)
    // 初始 step 也跑一次 onEnter，与后续 transition 行为一致。
    // 注册场景的命令失败不应阻塞 device 建档（用户已明确要求登记）；
    // 这里 propagateDegraded=false，仅 log。
    await this.invokeOnEnterCommand(deviceId, initial.id, /* propagateDegraded */ false)
    if (initial.onEnter) {
      try {
        await initial.onEnter()
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(`[workflow] onEnter(${initial.id}) threw:`, err)
      }
    }
    // 持久化：onboarding 行 + 初始 enter 快照（事务）
    if (persistable) {
      this.persistTransition(deviceId, null, initial.id, state, opts.actor ?? null, now)
    }
    this.pubsub.emit(WORKFLOW_EVENTS.ACTIVE_STEP_CHANGED, {
      deviceId,
      fromStepId: null,
      toStepId: initial.id
    })
    this.pubsub.emit(WORKFLOW_EVENTS.STEP_TOOLBAR_CHANGED, {
      deviceId,
      stepId: initial.id,
      toolbarButtons: toSnapshot(initial).toolbarButtons
    })
    return state
  }

  /** 推进一台仪器到 `targetStepId`；串行化并发请求；非法转移抛 `IllegalTransitionError`。 */
  advance(
    deviceId: string,
    targetStepId: string,
    options: AdvanceOptions = {}
  ): Promise<ActiveStepInfo> {
    // 串行化：先 snapshot 当前 inflight，再把自己挂上去；IIFE 在 await 上一
    // 个完成后才跑 runAdvance。这样后续的 advance 会看到自己作为 inflight，
    // 但本次的 IIFE 在挂载前就抓到了真正的"上一个"，避免交错。
    const prev = this.inflight.get(deviceId)
    const run = (async (): Promise<ActiveStepInfo> => {
      if (prev) {
        try {
          await prev
        } catch {
          /* 上一次失败不影响本次 */
        }
      }
      return this.runAdvance(deviceId, targetStepId, options)
    })()
    this.inflight.set(deviceId, run)
    return run.finally(() => {
      if (this.inflight.get(deviceId) === run) {
        this.inflight.delete(deviceId)
      }
    })
  }

  private async runAdvance(
    deviceId: string,
    targetStepId: string,
    options: AdvanceOptions
  ): Promise<ActiveStepInfo> {
    const current = this.states.get(deviceId)
    if (!current) {
      throw new DeviceNotRegisteredError(deviceId)
    }
    const target = this.stepById.get(targetStepId)
    if (!target) {
      throw new IllegalTransitionError(current.activeStepId, targetStepId)
    }
    const fromStep = this.stepById.get(current.activeStepId)
    const fromIndex = fromStep ? fromStep.index : -1
    if (target.index !== fromIndex + 1) {
      throw new IllegalTransitionError(current.activeStepId, targetStepId)
    }

    // 1) 跑 onExit
    if (!options.skipLifecycle && fromStep?.onExit) {
      try {
        await fromStep.onExit()
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(`[workflow] onExit(${fromStep.id}) threw:`, err)
      }
    }
    // 2) 跑 onEnter 命令（若有注册）。状态**尚未**切换，命令失败时让 transition 整体回滚：
    //    - 状态保留在 fromStep
    //    - 路由层把 ModelDegradedError 映射为 409 + modelStatus='degraded'
    //    - 客户端的 activeStepId 不变（不会有 ACTIVE_STEP_CHANGED 广播）
    if (!options.skipLifecycle) {
      await this.invokeOnEnterCommand(deviceId, target.id, /* propagateDegraded */ true)
    }
    // 3) 写历史（exit + enter）
    const now = Date.now()
    const exitEntry: HistoryEntry = { stepId: current.activeStepId, at: now, reason: 'exit' }
    const enterEntry: HistoryEntry = { stepId: target.id, at: now, reason: 'enter' }
    // 4) 切换状态
    const nextState: WorkflowState = {
      deviceId,
      activeStepId: target.id,
      history: [...current.history, exitEntry, enterEntry],
      updatedAt: now
    }
    this.states.set(deviceId, nextState)
    // 5) 跑 in-process onEnter 回调（与 onEnter 命令并存；命令抛错时这里不会执行）
    if (!options.skipLifecycle && target.onEnter) {
      try {
        await target.onEnter()
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(`[workflow] onEnter(${target.id}) threw:`, err)
      }
    }
    // 6) 持久化：刷新 onboarding.active_step_id + 追加步快照（事务）
    this.persistTransition(
      deviceId,
      current.activeStepId,
      target.id,
      nextState,
      options.actor ?? null,
      now
    )
    // 7) 广播
    this.pubsub.emit(WORKFLOW_EVENTS.ACTIVE_STEP_CHANGED, {
      deviceId,
      fromStepId: current.activeStepId,
      toStepId: target.id
    })
    this.pubsub.emit(WORKFLOW_EVENTS.STEP_TOOLBAR_CHANGED, {
      deviceId,
      stepId: target.id,
      toolbarButtons: toSnapshot(target).toolbarButtons
    })
    return { step: toSnapshot(target), state: nextState }
  }

  /**
   * 执行 step.onEnterCommand 注册的命令。返回 ModelResponse（命令未注册时返回 null）。
   * propagateDegraded=true 时，status==='degraded' 抛 ModelDegradedError；false 时只 log 不抛。
   * 命令抛其它异常也按 propagateDegraded 决定是否透传。
   */
  private async invokeOnEnterCommand(
    deviceId: string,
    stepId: string,
    propagateDegraded: boolean
  ): Promise<unknown> {
    const step = this.stepById.get(stepId)
    const cmdName = step?.onEnterCommand
    if (!cmdName) return null
    const fn = this.commands.get(cmdName)
    if (!fn) return null
    if (!this.onEnterCtx) {
      // 没注入 ctx（典型场景：纯内存测试）；跳过命令。
      return null
    }
    try {
      const response = await fn(deviceId, this.onEnterCtx)
      if (response && response.status === 'degraded') {
        if (propagateDegraded) {
          throw new ModelDegradedError(deviceId, stepId, response.report ?? null)
        }
        // eslint-disable-next-line no-console
        console.warn(`[workflow] onEnter(${stepId}) command degraded (tolerated)`)
      }
      return response
    } catch (err) {
      if (err instanceof ModelDegradedError) {
        if (propagateDegraded) throw err
        return null
      }
      // 其它异常：propagate=true 时透传；false 时仅 log
      if (propagateDegraded) throw err
      // eslint-disable-next-line no-console
      console.error(`[workflow] onEnter(${stepId}) command threw:`, err)
      return null
    }
  }

  /**
   * 把一次状态推进写库。
   * - onboarding.active_step_id 刷成 toStepId；
   * - 追加一条步快照，before=fromStepId 状态、after=toStepId 状态。
   * 事务内跑（数据库自身 BEGIN IMMEDIATE），失败抛错不写。
   */
  private persistTransition(
    deviceId: string,
    fromStepId: string | null,
    toStepId: string,
    afterState: WorkflowState,
    actor: string | null,
    at: number
  ): void {
    if (!this.onboardingRepo) return
    const meta = this.deviceMeta.get(deviceId)
    if (!meta) return // 内存态；registerDevice 时未提供 vendor/targetLis，不写库
    this.onboardingRepo.transaction(() => {
      this.onboardingRepo!.upsertOnboarding({
        deviceId,
        vendor: meta.vendor,
        targetLis: meta.targetLis,
        contact: meta.contact,
        activeStepId: toStepId
      })
      this.onboardingRepo!.appendStepSnapshot({
        deviceId,
        stepId: toStepId,
        beforeStateJson: JSON.stringify({ fromStepId, at }),
        afterStateJson: JSON.stringify({ activeStepId: afterState.activeStepId, at }),
        actor,
        at
      })
    })
  }

  /** 当前激活 step 摘要；无状态行抛 DeviceNotRegisteredError。 */
  getActiveStep(deviceId: string): ActiveStepInfo {
    const state = this.getState(deviceId)
    const step = this.stepById.get(state.activeStepId)
    if (!step) {
      // 配置与状态不一致：理论上不应出现
      throw new IllegalTransitionError(null, state.activeStepId)
    }
    return { step: toSnapshot(step), state }
  }

  /** 状态行；不存在抛 DeviceNotRegisteredError。 */
  getState(deviceId: string): WorkflowState {
    const state = this.states.get(deviceId)
    if (!state) throw new DeviceNotRegisteredError(deviceId)
    return state
  }

  /** 测试 / 重置用。 */
  _resetForTest(): void {
    this.states.clear()
    this.inflight.clear()
  }
}

function toSnapshot(s: WorkflowStep): StepSnapshot {
  return {
    id: s.id,
    title: s.title,
    index: s.index,
    toolbarButtons: s.toolbarButtons.map((b) => ({ ...b })),
    layout: { panels: s.layout.panels.map((p) => ({ ...p })) },
    onEnterCommand: s.onEnterCommand,
    ownerRole: s.ownerRole
  }
}
