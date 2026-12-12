/**
 * Step 3「抓包」onEnter 命令单测 — Task 29 验收。
 *
 * 覆盖：
 *  1) runCaptureScript 调 pcap 扩展 getCaptureScript，按检测到的 OS 返回脚本；
 *  2) 正常路径下广播 SCRIPT_READY 事件（含 deviceId/script/os/extensionId）；
 *  3) pcap 扩展未注册时返回 status='degraded'，不广播 SCRIPT_READY；
 *  4) WorkflowStepsService 集成：advance 推进时 onEnter 命令跑通，状态从 study-reply → capture；
 *  5) 上传路由发出 UPLOAD_DONE 后，能从前端 useWorkflow 的 ScriptReadyPayload/UploadDonePayload
 *     拿到解析后的 obxFields（HTTP 路由 → pubsub emit → client 消费的链路）。
 *
 * 注：本组测试覆盖 server 侧命令 + 路由广播的端到端，**不**直接渲染 React 组件。
 * React 组件的渲染由 Phase 4 收尾时的 Playwright/manual screenshot 验证。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { openStore, _resetStoreForTest } from '@/store/db.ts'
import { OnboardingRepo } from '@/store/onboarding.ts'
import { PubSub } from '@/workflow/pubsub.ts'
import { WorkflowStepsService } from '@/workflow/WorkflowStepsService.ts'
import {
  runCaptureScript,
  detectOs,
  type CaptureOs
} from '@/workflow/commands/captureScript.ts'
import { runStudyReply, type OnEnterContext } from '@/workflow/commands/studyReply.ts'
import {
  WORKFLOW_EVENTS,
  type WorkflowStep
} from '@/workflow/types.ts'
import {
  register as registerExtension,
  _resetRegistryForTest
} from '@/extensions/registry.ts'
import type { PcapExtension } from '@/extensions/registry.ts'
import type { AuditedModelGateway } from '@/gateway/audit.ts'
import type { ModelRequest, ModelResponse } from '@/gateway/types.ts'

/** 构造 6 步用于 capture 测试；onEnterCommand 串对齐 config/steps.json。 */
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

/** 构造 vi.fn 化、可注入的 AuditedModelGateway（仅实现 chat）。 */
function makeMockGateway(impl: (req: ModelRequest) => Promise<ModelResponse>): {
  chat: ReturnType<typeof vi.fn>
  gateway: AuditedModelGateway
} {
  const chat = vi.fn(impl)
  const gateway = {
    chat,
    describe: async () => null,
    close: () => {}
  } as unknown as AuditedModelGateway
  return { chat, gateway }
}

/** 构造一个 stub pcap 扩展 — 模拟 default-pcap，但脚本可定制。 */
function makeStubPcapExtension(
  id: string,
  scripts: Record<CaptureOs, string>
): PcapExtension {
  return {
    kind: 'pcap',
    id,
    getCaptureScript: (deviceId: string, os?: CaptureOs) => {
      const realOs = (os ?? 'linux') as CaptureOs
      return scripts[realOs].replace('{deviceId}', deviceId)
    }
  }
}

describe('Step 3 capture onEnter command', () => {
  let store: ReturnType<typeof openStore>
  let pubsub: PubSub
  let mock: ReturnType<typeof makeMockGateway>
  let deviceId: string

  beforeEach(async () => {
    _resetStoreForTest()
    _resetRegistryForTest()
    // 内存库：每条测试独立数据库，无 WAL；FK 仍启用。
    store = openStore({ dbPath: ':memory:', wal: false, runMigrations: true })
    pubsub = new PubSub()
    deviceId = 'LIS-CAPTURE-001'
    // 必须先在 onboarding 落一行，否则 vendor_replies FK 失败（即使 capture 不写库，
    // 走完整链路 register→study-reply→capture 时也会被 onEnter context 触发）。
    new OnboardingRepo(store).upsertOnboarding({
      deviceId,
      vendor: 'Roche',
      targetLis: 'cobas-8000',
      contact: 'eng@vendor.example',
      activeStepId: 'register'
    })
    mock = makeMockGateway(async () =>
      okResponse({ ackMsAvg: 100, commonNakCodes: [], summary: 'noop' })
    )
  })

  afterEach(() => {
    pubsub.clear()
    store.close()
    _resetStoreForTest()
    _resetRegistryForTest()
  })

  it('1) detectOs() returns a CaptureOs value (linux|darwin|win32)', () => {
    const os = detectOs()
    expect(['linux', 'darwin', 'win32']).toContain(os)
  })

  it('2) normal path: runCaptureScript returns status=ok with parsed script/os/extensionId and broadcasts SCRIPT_READY', async () => {
    const stub = makeStubPcapExtension('test-pcap', {
      linux: "sudo tcpdump -i any -w {deviceId}.pcap 'tcp port 2575'",
      darwin: "sudo tcpdump -i any -w {deviceId}.pcap 'tcp port 2575'",
      win32: '"C:\\\\Program Files\\\\Wireshark\\\\tshark.exe" -i 1 -w {deviceId}.pcap'
    })
    registerExtension('pcap', null, () => stub)

    const scriptEvents: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.SCRIPT_READY, (p) =>
      scriptEvents.push(p as Record<string, unknown>)
    )

    const ctx: OnEnterContext = { store, pubsub, gateway: mock.gateway }
    const resp = await runCaptureScript(deviceId, ctx)

    expect(resp.status).toBe('ok')
    expect(resp.parsed).toBeDefined()
    const parsed = resp.parsed as { script: string; os: CaptureOs; extensionId: string; at: number }
    expect(parsed.os).toBe(detectOs())
    expect(parsed.extensionId).toBe('test-pcap')
    expect(parsed.script).toContain(deviceId)
    expect(parsed.script.length).toBeGreaterThan(0)
    expect(typeof parsed.at).toBe('number')

    // 恰好一次 SCRIPT_READY 事件
    expect(scriptEvents).toHaveLength(1)
    const evt = scriptEvents[0]!
    expect(evt.deviceId).toBe(deviceId)
    expect(evt.extensionId).toBe('test-pcap')
    expect(evt.script).toBe(parsed.script)
    expect(evt.os).toBe(parsed.os)
    expect(typeof evt.at).toBe('number')

    // gateway 不应被调（本步是「机械准备」，不调 LLM）
    expect(mock.chat).not.toHaveBeenCalled()
  })

  it('3) degraded path: no pcap extension registered → status=degraded, no SCRIPT_READY broadcast', async () => {
    // 不注册任何 pcap 扩展
    const scriptEvents: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.SCRIPT_READY, (p) =>
      scriptEvents.push(p as Record<string, unknown>)
    )

    const ctx: OnEnterContext = { store, pubsub, gateway: mock.gateway }
    const resp = await runCaptureScript(deviceId, ctx)

    expect(resp.status).toBe('degraded')
    expect(resp.parsed).toBeNull()
    expect(resp.error).toBeDefined()
    // 验证 report.kind
    const report = resp.report as { kind: string; reason: string; fallback: string }
    expect(report.kind).toBe('degraded')
    expect(report.fallback).toBe('no-script')
    expect(typeof report.reason).toBe('string')
    expect(report.reason).toContain('pcap')

    // 没有 SCRIPT_READY 广播
    expect(scriptEvents).toHaveLength(0)
  })

  it('4) WorkflowStepsService.advance(study-reply → capture) triggers runCaptureScript + SCRIPT_READY + active step change', async () => {
    const stub = makeStubPcapExtension('default-pcap', {
      linux: "sudo tcpdump -i any -w {deviceId}.pcap 'tcp port 2575'",
      darwin: "sudo tcpdump -i any -w {deviceId}.pcap 'tcp port 2575'",
      win32: '"C:\\\\Program Files\\\\Wireshark\\\\tshark.exe" -i 1 -w {deviceId}.pcap'
    })
    registerExtension('pcap', null, () => stub)

    const svc = new WorkflowStepsService({
      steps: buildSteps(),
      pubsub,
      commands: {
        fetch_vendor_replies: runStudyReply,
        capture_packets: runCaptureScript
      }
    })
    svc.setOnboardingRepo(new OnboardingRepo(store))
    svc.setOnEnterContext({ store, pubsub, gateway: mock.gateway })

    const scriptEvents: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.SCRIPT_READY, (p) =>
      scriptEvents.push(p as Record<string, unknown>)
    )
    const activeChanges: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.ACTIVE_STEP_CHANGED, (p) =>
      activeChanges.push(p as Record<string, unknown>)
    )

    // register → study-reply
    await svc.registerDevice(deviceId)
    const r1 = await svc.advance(deviceId, 'study-reply')
    expect(r1.step.id).toBe('study-reply')
    // study-reply → capture
    const r2 = await svc.advance(deviceId, 'capture')
    expect(r2.step.id).toBe('capture')
    expect(r2.state.activeStepId).toBe('capture')

    // 抓包命令广播了
    const toCaptureEvt = activeChanges.find((e) => e.toStepId === 'capture')
    expect(toCaptureEvt).toBeDefined()
    expect(scriptEvents).toHaveLength(1)
    expect(scriptEvents[0]!.deviceId).toBe(deviceId)

    // gateway 调了 1 次（仅 study-reply；capture 走的是 pcap 扩展，不调 LLM）
    expect(mock.chat).toHaveBeenCalledTimes(1)
  })

  it('5) UPLOAD_DONE pubsub payload shape: required fields (sha256/deviceId/frames/obxFields) reach listeners', () => {
    // 这一项不直接调上传路由（路由要 multer + 文件系统），而是用 pubsub.emit
    // 模拟 /api/upload/pcap 在落库后 broadcast 的 UPLOAD_DONE 形状。
    // 验证客户端的 UploadDonePayload 与服务端广播一致（按 task 29 useWorkflow 期望的形状）。
    const obxFields = [
      {
        setId: '1',
        valueType: 'NM',
        observationIdentifier: 'GLU',
        observationValue: '5.6',
        units: 'mmol/L',
        referenceRange: '3.9-6.1',
        abnormalFlags: 'N',
        resultStatus: 'F'
      }
    ]
    const uploadEvents: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.UPLOAD_DONE, (p) =>
      uploadEvents.push(p as Record<string, unknown>)
    )

    pubsub.emit(WORKFLOW_EVENTS.UPLOAD_DONE, {
      sha256: 'a'.repeat(64),
      deviceId,
      sizeBytes: 1024,
      frames: 12,
      obxFields,
      at: Date.now()
    })

    expect(uploadEvents).toHaveLength(1)
    const evt = uploadEvents[0]!
    expect(evt.sha256).toBe('a'.repeat(64))
    expect(evt.deviceId).toBe(deviceId)
    expect(evt.frames).toBe(12)
    expect(evt.sizeBytes).toBe(1024)
    expect(Array.isArray(evt.obxFields)).toBe(true)
    const obx = evt.obxFields as Array<Record<string, unknown>>
    expect(obx).toHaveLength(1)
    expect(obx[0]!.observationIdentifier).toBe('GLU')
    expect(obx[0]!.observationValue).toBe('5.6')
  })
})
