/**
 * Step 5「试运行」onEnter 命令单测 — Task 31 验收。
 *
 * 覆盖：
 *  1) env.LIS_SIMULATOR_ENABLED=false → status='degraded'，原因含
 *     'LIS_SIMULATOR_ENABLED'，未启 simulator、未订阅 MLLP_FRAME；
 *  2) simulator 启动后 mock 一条 RECV AE 帧 → pubsub 上 NAK_FOLLOWUP_READY
 *     出现，payload 含 deviceId/controlId/steps[]/uncertainty；
 *  3) 同 messageId 的 NAK 只触发一次 LLM（dedup 验证）；
 *  4) LLM 返回 ok 但缺 steps[] 字段时，NAK_FOLLOWUP_READY payload 的
 *     steps=[] 仍可发出，不阻断工作流；
 *  5) LLM 抛错 → NAK_FOLLOWUP_READY 仍广播一次，error 含 throw 文本，
 *     modelStatus='degraded'；
 *  6) WorkflowStepsService 集成：注册 run_trial 命令，状态机推到
 *     trial-run 后，pub/sub 上有至少一次 NAK_FOLLOWUP_READY；
 *  7) toolbar 注入：TrialRunToolbar 在 Toolbar 内 step 5 时渲染
 *     暂停模拟器 / 重发测试报文 两颗按钮（SSR 渲染检查）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'

import { openStore, _resetStoreForTest } from '../src/store/db.js'
import { OnboardingRepo } from '../src/store/onboarding.js'
import { PubSub } from '../src/workflow/pubsub.js'
import { WorkflowStepsService } from '../src/workflow/WorkflowStepsService.js'
import { runStudyReply, type OnEnterContext } from '../src/workflow/commands/studyReply.js'
import { runTrialRun, type TrialRunEnv } from '../src/workflow/commands/trialRun.js'
import {
  WORKFLOW_EVENTS,
  type WorkflowStep
} from '../src/workflow/types.js'
import { Toolbar } from '../src/client/components/Toolbar.js'
import type { AuditedModelGateway } from '../src/gateway/audit.js'
import type { ModelRequest, ModelResponse } from '../src/gateway/types.js'
import type { MllpFrameEvent, SimulatorStatusView } from '../src/mllp/simulator.js'
import { _resetSimulatorsForTest } from '../src/mllp/simulator.js'

/* ---------- 路径解析（test 文件位置 → 仓库根） ---------- */

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(HERE, '..')

/* ---------- 公共测试夹具 ---------- */

const DEVICE_ID = 'LIS-TRIAL-001'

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
    latencyMs: 8,
    usage: { promptTokens: 50, completionTokens: 30, totalTokens: 80 },
    parsed,
    error: null,
    traceId: 'test-trace-ok',
    systemHash: 'test-hash-ok',
    report: null
  }
}

function degradedResponse(reason: string): ModelResponse {
  return {
    content: '',
    status: 'degraded',
    latencyMs: 3,
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    parsed: null,
    error: reason,
    traceId: 'test-trace-deg',
    systemHash: 'test-hash-deg',
    report: {
      kind: 'degraded',
      reason,
      attempts: 1,
      lastHttpStatus: 503,
      fallback: 'local-stub',
      at: Date.now()
    }
  }
}

function makeMockGateway(
  impl: (req: ModelRequest) => Promise<ModelResponse>
): { chat: ReturnType<typeof vi.fn>; gateway: AuditedModelGateway } {
  const chat = vi.fn(impl)
  const gateway = {
    chat,
    describe: async () => null,
    close: () => {}
  } as unknown as AuditedModelGateway
  return { chat, gateway }
}

/** 构造一条 NAK 帧事件（用于触发订阅器回调） */
function makeNakFrame(opts: {
  controlId: string
  ackType?: 'AE' | 'AR'
  errorText?: string
  ts?: number
}): MllpFrameEvent {
  return {
    deviceId: DEVICE_ID,
    direction: 'RECV',
    messageId: opts.controlId,
    ack: opts.ackType ?? 'AR',
    text: `MSA|AA|${opts.controlId}|CE|${opts.errorText ?? 'application record locked'}`,
    bytes: 256,
    elapsedMs: 50,
    error: opts.errorText ?? 'application record locked',
    ts: opts.ts ?? Date.now()
  }
}

const FAKE_SIM_STATUS: SimulatorStatusView = {
  deviceId: DEVICE_ID,
  state: 'started',
  host: '127.0.0.1',
  port: 2575,
  ackCount: 0,
  nakCount: 0,
  sentCount: 0,
  testFrameCount: 0,
  lastFrame: null
}

/* ============== runTrialRun 单元测试 ============== */

describe('Step 5 trial-run onEnter command', () => {
  let store: ReturnType<typeof openStore>
  let pubsub: PubSub

  beforeEach(() => {
    _resetStoreForTest()
    _resetSimulatorsForTest()
    store = openStore({ dbPath: ':memory:', wal: false, runMigrations: true })
    pubsub = new PubSub()
    new OnboardingRepo(store).upsertOnboarding({
      deviceId: DEVICE_ID,
      vendor: 'Roche',
      targetLis: 'cobas-8000',
      contact: 'eng@vendor.example',
      activeStepId: 'register'
    })
  })

  afterEach(() => {
    pubsub.clear()
    store.close()
    _resetStoreForTest()
    _resetSimulatorsForTest()
    vi.restoreAllMocks()
  })

  /* ---------------- 1) LIS_SIMULATOR_ENABLED=false → degraded ---------------- */
  it('1) LIS_SIMULATOR_ENABLED=false → status=degraded, no simulator start, no broadcast', async () => {
    const env: TrialRunEnv = { LIS_SIMULATOR_ENABLED: 'false' }
    const mock = makeMockGateway(async () => okResponse({ steps: [] }))

    const startSpy = vi.fn(() => FAKE_SIM_STATUS)
    const mllpSim = await import('../src/mllp/simulator.js')
    vi.spyOn(mllpSim, 'startSimulator').mockImplementation(startSpy)

    const nakEvents: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.NAK_FOLLOWUP_READY, (p) =>
      nakEvents.push(p as Record<string, unknown>)
    )

    const ctx: OnEnterContext & { config: { env: TrialRunEnv } } = {
      store,
      pubsub,
      gateway: mock.gateway,
      config: { env }
    }

    const resp = await runTrialRun(DEVICE_ID, ctx)

    expect(resp.status).toBe('degraded')
    expect(resp.error).toBeDefined()
    expect(String(resp.error)).toContain('LIS_SIMULATOR_ENABLED')
    expect(startSpy).not.toHaveBeenCalled()
    expect(mock.chat).not.toHaveBeenCalled()
    expect(nakEvents).toHaveLength(0)
  })

  /* ---------------- 2) 正常路径：mock NAK 帧 → LLM → 广播 ---------------- */
  it('2) LIS_SIMULATOR_ENABLED=true + RECV NAK frame → gateway.chat(nakFollowup) → NAK_FOLLOWUP_READY', async () => {
    const env: TrialRunEnv = { LIS_SIMULATOR_ENABLED: 'true' }
    const parsed = {
      steps: [
        { order: 1, ask: '确认该仪器 OML^O39 消息头是否走院内网关', rationale: 'MSH-3 字段名与字典不一致' },
        { order: 2, ask: '是否启用 AR 重传机制', rationale: 'AR 表示应用层拒绝，需要厂商确认重试间隔' }
      ],
      uncertainty: { uncertainty: true, reason: '缺乏仪器侧配置截图' }
    }
    const mock = makeMockGateway(async (req) => {
      expect(req.stepId).toBe('trial-run')
      expect(req.deviceId).toBe(DEVICE_ID)
      expect(req.responseSchema).toBeDefined()
      const userText = req.messages[0]!.content
      expect(userText).toContain('"ackType"')
      expect(userText).toContain('"errorText"')
      return okResponse(parsed)
    })

    // 替换 mllp.simulator 的模块级门面
    const mllpSim = await import('../src/mllp/simulator.js')
    vi.spyOn(mllpSim, 'startSimulator').mockReturnValue(FAKE_SIM_STATUS)
    vi.spyOn(mllpSim, 'statusSimulator').mockReturnValue(FAKE_SIM_STATUS)
    const setSimSpy = vi.spyOn(mllpSim, 'setSimulator').mockReturnValue({
      deviceId: DEVICE_ID,
      state: 'started',
      stop: () => {},
      getStatus: () => FAKE_SIM_STATUS,
      getStats: () => ({
        sentCount: 0,
        ackCount: 0,
        nakCount: 0,
        timeoutCount: 0,
        reconnectCount: 0,
        testFrameCount: 0,
        lastAck: null,
        lastError: null,
        lastMessageId: null,
        startedAt: Date.now(),
        stoppedAt: null
      })
    } as unknown as ReturnType<typeof mllpSim.setSimulator>)

    // extension registry：load('simulator', ...) 应当返回 dummy（无外部依赖）
    const ext = await import('../src/extensions/registry.js')
    vi.spyOn(ext, 'load').mockImplementation((kind: string) => {
      if (kind === 'simulator') {
        return {
          deviceId: DEVICE_ID,
          state: 'started',
          stop: () => {},
          getStatus: () => FAKE_SIM_STATUS
        }
      }
      return undefined
    })

    const nakEvents: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.NAK_FOLLOWUP_READY, (p) =>
      nakEvents.push(p as Record<string, unknown>)
    )

    const ctx: OnEnterContext & { config: { env: TrialRunEnv } } = {
      store,
      pubsub,
      gateway: mock.gateway,
      config: { env }
    }

    const resp = await runTrialRun(DEVICE_ID, ctx)
    expect(resp.status).toBe('ok')
    expect(mock.chat).not.toHaveBeenCalled() // onEnter 立即返回，未触发 LLM
    expect(setSimSpy).toHaveBeenCalledWith(DEVICE_ID, expect.anything())

    // 现在手动模拟一帧 NAK
    const frame = makeNakFrame({ controlId: 'MSG-001', ackType: 'AR' })
    pubsub.emit(WORKFLOW_EVENTS.MLLP_FRAME, frame)

    // LLM 是异步的：等待 microtask flush
    await new Promise((r) => setTimeout(r, 50))

    expect(mock.chat).toHaveBeenCalledTimes(1)
    expect(nakEvents).toHaveLength(1)
    const evt = nakEvents[0]!
    expect(evt.deviceId).toBe(DEVICE_ID)
    expect(evt.controlId).toBe('MSG-001')
    expect(evt.ackType).toBe('AR')
    expect(Array.isArray(evt.steps)).toBe(true)
    expect((evt.steps as Array<{ ask: string }>).length).toBe(2)
    expect((evt.steps as Array<{ ask: string; rationale: string }>)[0]!.ask).toContain('OML^O39')
    expect(evt.uncertainty).toEqual(parsed.uncertainty)
    expect(evt.modelStatus).toBe('ok')
  })

  /* ---------------- 3) 同 messageId 只触发一次 LLM（dedup） ---------------- */
  it('3) duplicate NAK frame (same messageId) → gateway.chat called only once', async () => {
    const env: TrialRunEnv = { LIS_SIMULATOR_ENABLED: 'true' }
    const mock = makeMockGateway(async () =>
      okResponse({ steps: [{ order: 1, ask: '问厂商', rationale: '依据' }] })
    )

    const mllpSim = await import('../src/mllp/simulator.js')
    vi.spyOn(mllpSim, 'startSimulator').mockReturnValue(FAKE_SIM_STATUS)
    vi.spyOn(mllpSim, 'setSimulator').mockReturnValue({} as never)

    const ext = await import('../src/extensions/registry.js')
    vi.spyOn(ext, 'load').mockReturnValue({} as never)

    const nakEvents: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.NAK_FOLLOWUP_READY, (p) =>
      nakEvents.push(p as Record<string, unknown>)
    )

    const ctx: OnEnterContext & { config: { env: TrialRunEnv } } = {
      store,
      pubsub,
      gateway: mock.gateway,
      config: { env }
    }
    await runTrialRun(DEVICE_ID, ctx)

    // 同 controlId 触发 3 次
    for (let i = 0; i < 3; i++) {
      pubsub.emit(
        WORKFLOW_EVENTS.MLLP_FRAME,
        makeNakFrame({ controlId: 'MSG-DEDUP', ackType: 'AE' })
      )
    }
    await new Promise((r) => setTimeout(r, 50))

    expect(mock.chat).toHaveBeenCalledTimes(1)
    expect(nakEvents).toHaveLength(1)
  })

  /* ---------------- 4) LLM 返回缺 steps 字段 → 广播 steps=[] 不阻断 ---------------- */
  it('4) LLM returns ok but no steps[] → NAK_FOLLOWUP_READY still emitted with steps=[]', async () => {
    const env: TrialRunEnv = { LIS_SIMULATOR_ENABLED: 'true' }
    const mock = makeMockGateway(async () =>
      okResponse({ steps: undefined, uncertainty: { uncertainty: true, reason: 'no parse' } })
    )

    const mllpSim = await import('../src/mllp/simulator.js')
    vi.spyOn(mllpSim, 'startSimulator').mockReturnValue(FAKE_SIM_STATUS)
    vi.spyOn(mllpSim, 'setSimulator').mockReturnValue({} as never)

    const ext = await import('../src/extensions/registry.js')
    vi.spyOn(ext, 'load').mockReturnValue({} as never)

    const nakEvents: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.NAK_FOLLOWUP_READY, (p) =>
      nakEvents.push(p as Record<string, unknown>)
    )

    const ctx: OnEnterContext & { config: { env: TrialRunEnv } } = {
      store,
      pubsub,
      gateway: mock.gateway,
      config: { env }
    }
    await runTrialRun(DEVICE_ID, ctx)
    pubsub.emit(WORKFLOW_EVENTS.MLLP_FRAME, makeNakFrame({ controlId: 'MSG-NO-STEPS' }))
    await new Promise((r) => setTimeout(r, 50))

    expect(nakEvents).toHaveLength(1)
    expect(nakEvents[0]!.steps).toEqual([])
    expect(nakEvents[0]!.modelStatus).toBe('ok')
  })

  /* ---------------- 5) LLM 抛错 → NAK_FOLLOWUP_READY 仍广播，error 含 throw ---------------- */
  it('5) LLM throws → NAK_FOLLOWUP_READY still emitted, modelStatus=degraded, error includes throw text', async () => {
    const env: TrialRunEnv = { LIS_SIMULATOR_ENABLED: 'true' }
    const mock = makeMockGateway(async () => {
      throw new Error('socket hang up')
    })

    const mllpSim = await import('../src/mllp/simulator.js')
    vi.spyOn(mllpSim, 'startSimulator').mockReturnValue(FAKE_SIM_STATUS)
    vi.spyOn(mllpSim, 'setSimulator').mockReturnValue({} as never)

    const ext = await import('../src/extensions/registry.js')
    vi.spyOn(ext, 'load').mockReturnValue({} as never)

    const nakEvents: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.NAK_FOLLOWUP_READY, (p) =>
      nakEvents.push(p as Record<string, unknown>)
    )

    const ctx: OnEnterContext & { config: { env: TrialRunEnv } } = {
      store,
      pubsub,
      gateway: mock.gateway,
      config: { env }
    }
    await runTrialRun(DEVICE_ID, ctx)
    pubsub.emit(WORKFLOW_EVENTS.MLLP_FRAME, makeNakFrame({ controlId: 'MSG-THROW' }))
    await new Promise((r) => setTimeout(r, 50))

    expect(nakEvents).toHaveLength(1)
    expect(nakEvents[0]!.modelStatus).toBe('degraded')
    expect(String(nakEvents[0]!.error)).toContain('socket hang up')
  })

  /* ---------------- 6) WorkflowStepsService 集成 ---------------- */
  it('6) WorkflowStepsService.advance → trial-run: run_trial command broadcasts NAK_FOLLOWUP_READY on NAK frame', async () => {
    const env: TrialRunEnv = { LIS_SIMULATOR_ENABLED: 'true' }
    const mock = makeMockGateway(async (req) => {
      if (req.stepId === 'trial-run') {
        return okResponse({
          steps: [{ order: 1, ask: '问厂商 MSA-3 字段', rationale: 'AR 表示应用拒绝' }],
          uncertainty: { uncertainty: false, reason: '' }
        })
      }
      return okResponse({ ackMsAvg: 50, commonNakCodes: [], summary: 'noop' })
    })

    const mllpSim = await import('../src/mllp/simulator.js')
    vi.spyOn(mllpSim, 'startSimulator').mockReturnValue(FAKE_SIM_STATUS)
    vi.spyOn(mllpSim, 'setSimulator').mockReturnValue({} as never)
    const ext = await import('../src/extensions/registry.js')
    vi.spyOn(ext, 'load').mockReturnValue({} as never)

    // capture 与 spec-delta 用 no-op 命令占位（不关心这两个步的 onEnter
    // 逻辑；状态机要求 target = fromIndex+1，所以必须逐步推进）。
    const noopCommand = async (deviceId: string, _ctx: OnEnterContext) => {
      void deviceId
      void _ctx
      return okResponse({})
    }

    const svc = new WorkflowStepsService({
      steps: buildSteps(),
      pubsub,
      commands: {
        fetch_vendor_replies: runStudyReply,
        capture_packets: noopCommand,
        compute_spec_delta: noopCommand,
        run_trial: runTrialRun
      }
    })
    svc.setOnboardingRepo(new OnboardingRepo(store))
    svc.setOnEnterContext({
      store,
      pubsub,
      gateway: mock.gateway,
      config: { env }
    })

    const nakEvents: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.NAK_FOLLOWUP_READY, (p) =>
      nakEvents.push(p as Record<string, unknown>)
    )

    // register → study-reply → capture → spec-delta → trial-run
    await svc.registerDevice(DEVICE_ID)
    await svc.advance(DEVICE_ID, 'study-reply')
    await svc.advance(DEVICE_ID, 'capture')
    await svc.advance(DEVICE_ID, 'spec-delta')
    const r = await svc.advance(DEVICE_ID, 'trial-run')
    expect(r.step.id).toBe('trial-run')

    // 模拟一帧 NAK
    pubsub.emit(
      WORKFLOW_EVENTS.MLLP_FRAME,
      makeNakFrame({ controlId: 'MSG-SVC', ackType: 'AE' })
    )
    await new Promise((r) => setTimeout(r, 50))

    expect(nakEvents.length).toBeGreaterThanOrEqual(1)
    const last = nakEvents[nakEvents.length - 1]!
    expect(last.deviceId).toBe(DEVICE_ID)
    expect(last.controlId).toBe('MSG-SVC')
    expect(last.modelStatus).toBe('ok')

    svc._resetForTest()
  })

  /* ---------------- 7) Toolbar step 5 渲染试运行按钮 ---------------- */
  it('7) Toolbar step 5 trial-run slot renders 暂停模拟器 / 重发测试报文 buttons', () => {
    const html = renderToStaticMarkup(
      <Toolbar
        buttons={[]}
        activeStepId="trial-run"
        inFlightButtonIds={new Set<string>()}
        runAction={async () => undefined}
        weeklyReportWeekIso="2026-W42"
      />
    )
    expect(html).toContain('data-testid="Toolbar-trial"')
    expect(html).toContain('data-testid="Toolbar-trial-pause"')
    expect(html).toContain('data-testid="Toolbar-trial-resend"')
    expect(html).toContain('暂停模拟器')
    expect(html).toContain('重发测试报文')
  })

  it('7b) Toolbar non-trial-run step does not render trial slot', () => {
    const html = renderToStaticMarkup(
      <Toolbar
        buttons={[]}
        activeStepId="spec-delta"
        inFlightButtonIds={new Set<string>()}
        runAction={async () => undefined}
        weeklyReportWeekIso="2026-W42"
      />
    )
    expect(html).not.toContain('data-testid="Toolbar-trial"')
    expect(html).not.toContain('暂停模拟器')
  })
})

// 注释：JSX 由 vitest 通过 esbuild 解析；本文件后缀为 .tsx 以确保
// 上述 <Toolbar .../> 元素被正确转译为 React.createElement 调用。
// tsconfig.test.json 已开启 "jsx": "react-jsx" 自动运行时，无需 import React。
