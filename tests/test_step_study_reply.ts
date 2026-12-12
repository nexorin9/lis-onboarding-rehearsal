/**
 * Step 2「应答学习」onEnter 命令单测 — Task 28 验收。
 *
 * 覆盖：
 *  1) runStudyReply 把 vendor_replies 历史（按 at DESC）喂给 ModelGateway；
 *  2) ModelResponse.status='ok' → 广播 STEP_TOOLBAR_CHANGED 并回 ok；状态机顺利推进；
 *  3) ModelResponse.status='degraded' → runAdvance 抛 ModelDegradedError，
 *     state 保留在 fromStep（无 ACTIVE_STEP_CHANGED 广播，状态不前进）；
 *  4) 无历史应答时仍能调通（historyCount=0），且不抛错；
 *  5) VendorRepliesRepo.appendReply 落库后 countByDevice 正确增长；
 *  6) ModelGateway.chat() 调用参数含 stepId='study-reply' 与 responseSchema。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { openStore, _resetStoreForTest } from '@/store/db.ts'
import { OnboardingRepo } from '@/store/onboarding.ts'
import { VendorRepliesRepo } from '@/store/vendorReplies.ts'
import { PubSub } from '@/workflow/pubsub.ts'
import { WorkflowStepsService } from '@/workflow/WorkflowStepsService.ts'
import { runStudyReply, type OnEnterContext } from '@/workflow/commands/studyReply.ts'
import {
  ModelDegradedError,
  WORKFLOW_EVENTS,
  type WorkflowStep
} from '@/workflow/types.ts'
import type { AuditedModelGateway } from '@/gateway/audit.ts'
import type { ModelRequest, ModelResponse } from '@/gateway/types.ts'

/** 构造 6 步用于 study-reply 测试；onEnterCommand 串对齐 config/steps.json。 */
function buildSteps(): WorkflowStep[] {
  const ids = ['register', 'study-reply', 'capture', 'spec-delta', 'trial-run', 'weekly-report']
  const titles = ['登记', '应答学习', '抓包', '协议规范', '试运行', '周报闭环']
  const cmds: Record<string, string> = {
    register: 'load_device_list',
    'study-reply': 'fetch_vendor_replies',
    capture: 'capture_packets',
    'spec-delta': 'compute_spec_delta',
    'trial-run': 'run_trial',
    'weekly-report': 'compile_weekly'
  }
  return ids.map((id, i) => ({
    id,
    title: titles[i]!,
    index: i,
    toolbarButtons: [{ id: `${id}-btn`, title: `${id}`, variant: 'primary' as const }],
    layout: { panels: [{ id: `${id}-panel`, region: 'main' as const, defaultOpen: true }] },
    onEnterCommand: cmds[id]!,
    advanceRule: `${id}_done`,
    ownerRole: 'engineer' as const
  }))
}

function okResponse(parsed: unknown): ModelResponse {
  return {
    content: JSON.stringify(parsed),
    status: 'ok',
    latencyMs: 12,
    usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
    parsed,
    error: null,
    traceId: 'test-trace-ok',
    systemHash: 'test-hash-ok',
    report: null
  }
}

function degradedResponse(reason: string): ModelResponse {
  return {
    content: `degraded: ${reason}`,
    status: 'degraded',
    latencyMs: 5,
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    parsed: null,
    error: reason,
    traceId: 'test-trace-degraded',
    systemHash: 'test-hash-deg',
    report: {
      kind: 'degraded',
      reason,
      attempts: 3,
      lastHttpStatus: 503,
      fallback: 'local-stub',
      at: Date.now()
    }
  }
}

/** 构造一个 vi.fn 化、可注入的 AuditedModelGateway（仅实现 chat）。 */
function makeMockGateway(impl: (req: ModelRequest) => Promise<ModelResponse>): {
  chat: ReturnType<typeof vi.fn>
  gateway: AuditedModelGateway
} {
  const chat = vi.fn(impl)
  // 业务层只调 chat()；其他方法不消费。
  const gateway = {
    chat,
    describe: async () => null,
    close: () => {}
  } as unknown as AuditedModelGateway
  return { chat, gateway }
}

describe('Step 2 study-reply onEnter command', () => {
  let store: ReturnType<typeof openStore>
  let pubsub: PubSub
  let svc: WorkflowStepsService
  let mock: ReturnType<typeof makeMockGateway>
  let deviceId: string

  beforeEach(async () => {
    _resetStoreForTest()
    // 内存库：每条测试独立数据库，无 WAL；FK 仍启用。
    store = openStore({ dbPath: ':memory:', wal: false, runMigrations: true })
    pubsub = new PubSub()
    deviceId = 'LIS-STUDY-001'
    // 必须先在 onboarding 落一行，否则 vendor_replies FK 失败。
    new OnboardingRepo(store).upsertOnboarding({
      deviceId,
      vendor: 'Roche',
      targetLis: 'cobas-8000',
      contact: 'eng@vendor.example',
      activeStepId: 'register'
    })
    // 一个以 fetch_vendor_replies 解析 study-reply 的服务。
    svc = new WorkflowStepsService({
      steps: buildSteps(),
      pubsub,
      commands: { fetch_vendor_replies: runStudyReply }
    })
    svc.setOnboardingRepo(new OnboardingRepo(store))
  })

  afterEach(() => {
    svc._resetForTest()
    store.close()
    _resetStoreForTest()
  })

  it('1) normal path: runStudyReply feeds history to gateway and broadcasts STEP_TOOLBAR_CHANGED', async () => {
    // 准备：先 append 2 条历史应答。
    const repo = new VendorRepliesRepo(store)
    repo.appendReply({
      deviceId,
      stepId: 'study-reply',
      replyText: 'ack^MSA|AA|200',
      at: Date.now() - 2000
    })
    repo.appendReply({
      deviceId,
      stepId: 'study-reply',
      replyText: 'ack^MSA|AE|NAK_CONTRACT_MISMATCH',
      at: Date.now() - 1000
    })
    expect(repo.countByDevice(deviceId)).toBe(2)

    // mock gateway：返回结构化 ok 摘要。
    const parsed = {
      ackMsAvg: 123,
      commonNakCodes: ['NAK_CONTRACT_MISMATCH', 'NAK_TIMEOUT'],
      summary: 'ack^MSA|AA 占 50%，NAK 主因合同字段不一致'
    }
    mock = makeMockGateway(async (req) => {
      // 验：调用参数含 stepId='study-reply'、responseSchema、messages 中含 history。
      expect(req.stepId).toBe('study-reply')
      expect(req.deviceId).toBe(deviceId)
      expect(req.responseSchema).toBeDefined()
      expect(req.messages).toHaveLength(1)
      const userText = req.messages[0]!.content
      expect(userText).toContain('historyCount')
      expect(userText).toContain('ack^MSA|AA|200') // 历史被序列化进 messages
      return okResponse(parsed)
    })

    const ctx: OnEnterContext = { store, pubsub, gateway: mock.gateway }
    svc.setOnEnterContext(ctx)

    // 收集 STEP_TOOLBAR_CHANGED 事件
    const toolbarEvents: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.STEP_TOOLBAR_CHANGED, (p) =>
      toolbarEvents.push(p as Record<string, unknown>)
    )

    // 推进：register → study-reply
    await svc.registerDevice(deviceId)
    const r = await svc.advance(deviceId, 'study-reply')
    expect(r.step.id).toBe('study-reply')
    expect(r.state.activeStepId).toBe('study-reply')

    // 至少有一次 STEP_TOOLBAR_CHANGED 推送了 modelStatus='ok' + historyCount=2
    const studyEvt = toolbarEvents.find(
      (e) => e.stepId === 'study-reply' && e.modelStatus === 'ok'
    )
    expect(studyEvt).toBeDefined()
    expect(studyEvt!.historyCount).toBe(2)
    expect(studyEvt!.parsed).toEqual(parsed)

    // 关键不变量：runStudyReply 不写库 —— count 保持 2 不变。
    expect(repo.countByDevice(deviceId)).toBe(2)

    // chat 被调用 1 次（仅 study-reply；register 步骤的命令 load_device_list 未注册）
    expect(mock.chat).toHaveBeenCalledTimes(1)
  })

  it('2) degraded path: runAdvance throws ModelDegradedError and state stays at fromStep', async () => {
    // 没历史应答。
    const repo = new VendorRepliesRepo(store)
    expect(repo.countByDevice(deviceId)).toBe(0)

    mock = makeMockGateway(async () => degradedResponse('upstream 503'))

    const ctx: OnEnterContext = { store, pubsub, gateway: mock.gateway }
    svc.setOnEnterContext(ctx)

    const activeChanges: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.ACTIVE_STEP_CHANGED, (p) =>
      activeChanges.push(p as Record<string, unknown>)
    )

    // 推进应当抛 ModelDegradedError。
    await svc.registerDevice(deviceId)
    let caught: unknown = null
    try {
      await svc.advance(deviceId, 'study-reply')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(ModelDegradedError)
    const mde = caught as ModelDegradedError
    expect(mde.code).toBe('MODEL_DEGRADED')
    expect(mde.deviceId).toBe(deviceId)
    expect(mde.stepId).toBe('study-reply')
    expect(mde.modelStatus).toBe('degraded')

    // state 保留在 register（没有 ACTIVE_STEP_CHANGED → study-reply 推送）
    const after = svc.getActiveStep(deviceId)
    expect(after.step.id).toBe('register')
    const toStudyReply = activeChanges.filter((e) => e.toStepId === 'study-reply')
    expect(toStudyReply).toHaveLength(0)

    // gateway 被调用一次（确认命令确实跑了）
    expect(mock.chat).toHaveBeenCalledTimes(1)
  })

  it('3) no-history path: historyCount=0, command still completes with ok', async () => {
    mock = makeMockGateway(async (req) => {
      expect(req.messages[0]!.content).toContain('"historyCount": 0')
      return okResponse({ ackMsAvg: 0, commonNakCodes: [], summary: '（无历史应答可参考）' })
    })
    const ctx: OnEnterContext = { store, pubsub, gateway: mock.gateway }
    svc.setOnEnterContext(ctx)

    await svc.registerDevice(deviceId)
    const r = await svc.advance(deviceId, 'study-reply')
    expect(r.step.id).toBe('study-reply')

    let received: Record<string, unknown> | null = null
    pubsub.on(WORKFLOW_EVENTS.STEP_TOOLBAR_CHANGED, (p) => {
      const evt = p as Record<string, unknown>
      if (evt.stepId === 'study-reply' && evt.modelStatus === 'ok') received = evt
    })
    // 触发：再推一次，让 onEnter 命令跑（onEnter 在每次 transition 跑；前进已发生过）
    // 简化：直接调命令一次验证 historyCount=0。
    const resp = await runStudyReply(deviceId, ctx)
    expect(resp.status).toBe('ok')
    expect(mock.chat).toHaveBeenCalledTimes(2) // advance 1 + runStudyReply 1
  })

  it('4) confirm path: VendorRepliesRepo.appendReply grows count from 0 → 1', async () => {
    // 这是 onEnter 命令**不**写库的独立验证：confirm 端点走 VendorRepliesRepo。
    const repo = new VendorRepliesRepo(store)
    expect(repo.countByDevice(deviceId)).toBe(0)
    const row = repo.appendReply({
      deviceId,
      stepId: 'study-reply',
      replyText: 'ack^MSA|AA|201 # summary\nack 主要以 AA 形式返回',
      at: Date.now()
    })
    expect(row.id).toBeGreaterThan(0)
    expect(row.deviceId).toBe(deviceId)
    expect(row.stepId).toBe('study-reply')
    expect(repo.countByDevice(deviceId)).toBe(1)
    // 列表按 at DESC：应只返回这一条
    const list = repo.listByDevice(deviceId, 10)
    expect(list).toHaveLength(1)
    expect(list[0]!.replyText).toContain('ack^MSA|AA|201')
  })

  it('5) gateway receives proper ModelRequest fields (stepId, responseSchema, messages)', async () => {
    let capturedReq: ModelRequest | null = null
    mock = makeMockGateway(async (req) => {
      capturedReq = req
      return okResponse({ ackMsAvg: 50, commonNakCodes: [], summary: 'noop' })
    })
    const ctx: OnEnterContext = { store, pubsub, gateway: mock.gateway }
    svc.setOnEnterContext(ctx)

    await svc.registerDevice(deviceId)
    await svc.advance(deviceId, 'study-reply')

    expect(capturedReq).not.toBeNull()
    expect(capturedReq!.stepId).toBe('study-reply')
    expect(capturedReq!.deviceId).toBe(deviceId)
    expect(capturedReq!.system.length).toBeGreaterThan(0)
    expect(capturedReq!.responseSchema).toBeDefined()
    expect(typeof capturedReq!.responseSchema).toBe('object')
    expect(Array.isArray(capturedReq!.messages)).toBe(true)
    expect(capturedReq!.temperature).toBe(0.2)
    expect(capturedReq!.maxTokens).toBe(512)
  })
})
