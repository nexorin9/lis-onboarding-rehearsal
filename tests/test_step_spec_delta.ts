/**
 * Step 4「协议规范」onEnter 命令单测 — Task 30 验收。
 *
 * 覆盖：
 *  1) 字典加载失败（hl7DictPath 指向不存在的目录）→ status='degraded'，
 *     原因含 'ENOENT' 或 'no such file'，未广播 STEP_TOOLBAR_CHANGED；
 *  2) 未上传 pcap（PcapRepo.listByDevice 返回空）→ status='degraded'，
 *     原因含「尚未上传抓包文件」；
 *  3) 正常路径：mock PcapRepo 指向 tests/fixtures/sample-lis.pcap，mock 网关
 *     返回结构化 deltas + uncertainty，runSpecDelta 返回 status='ok'，
 *     并广播 STEP_TOOLBAR_CHANGED（payload 含 deltas/uncertainty/pcapSha256/
 *     dictionaryVersion/error/modelStatus/stepId='spec-delta'）；
 *  4) 网关 degraded 路径：mock 网关返回 status='degraded'，runSpecDelta
 *     仍广播 STEP_TOOLBAR_CHANGED（modelStatus='degraded'，deltas=[]）；
 *  5) 网关 chat 抛错 → runSpecDelta 返回 status='degraded'，error 含 throw 文本；
 *  6) DiffConfirmationsRepo.upsert + countByDevice 增删改查（PK 唯一、
 *     二次确认覆盖、未确认/已确认切换）；
 *  7) WorkflowStepsService 集成：注册 compute_spec_delta 命令，状态机推到
 *     spec-delta 后，pub/sub 上至少一次 STEP_TOOLBAR_CHANGED（stepId=
 *     'spec-delta' 且 modelStatus='ok'）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

import { openStore, _resetStoreForTest } from '@/store/db.ts'
import { OnboardingRepo } from '@/store/onboarding.ts'
import { PcapRepo, type PcapFileRow } from '@/store/pcap.ts'
import { DiffConfirmationsRepo } from '@/store/diffConfirmations.ts'
import { PubSub } from '@/workflow/pubsub.ts'
import { WorkflowStepsService } from '@/workflow/WorkflowStepsService.ts'
import { runStudyReply, type OnEnterContext } from '@/workflow/commands/studyReply.ts'
import {
  runSpecDelta,
  type SpecDeltaResult
} from '@/workflow/commands/specDelta.ts'
import {
  WORKFLOW_EVENTS,
  type WorkflowStep
} from '@/workflow/types.ts'
import type { AuditedModelGateway } from '@/gateway/audit.ts'
import type { ModelRequest, ModelResponse } from '@/gateway/types.ts'

/* ---------- 路径解析（test 文件位置 → 仓库根的资产/夹具） ---------- */

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(HERE, '..')
const DICT_PATH = join(PROJECT_ROOT, 'assets', 'lis', 'field-glossary.json')
const FIXTURE_PCAP = join(HERE, 'fixtures', 'sample-lis.pcap')

/* ---------- 公共测试夹具 ---------- */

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
    traceId: 'test-trace-deg',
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

/** 一条最小可用的 pcap_files 行（path 指向测试夹具）。 */
function makePcapRow(deviceId: string, path: string): PcapFileRow {
  return {
    sha256: 'a'.repeat(64),
    deviceId,
    uploadedAt: Date.now(),
    sizeBytes: 461,
    path
  }
}

describe('Step 4 spec-delta onEnter command', () => {
  let store: ReturnType<typeof openStore>
  let pubsub: PubSub
  let deviceId: string

  beforeEach(async () => {
    _resetStoreForTest()
    store = openStore({ dbPath: ':memory:', wal: false, runMigrations: true })
    pubsub = new PubSub()
    deviceId = 'LIS-SPEC-001'
    new OnboardingRepo(store).upsertOnboarding({
      deviceId,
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
    vi.restoreAllMocks()
  })

  /* ---------------- 1) 字典加载失败 ---------------- */
  it('1) dictionary load failure: invalid hl7DictPath → status=degraded, no broadcast', async () => {
    const mock = makeMockGateway(async () =>
      okResponse({ deltas: [], uncertainty: { uncertainty: false, reason: '' } })
    )
    const ctx: OnEnterContext & { config: { hl7DictPath: string } } = {
      store,
      pubsub,
      gateway: mock.gateway,
      config: { hl7DictPath: join(PROJECT_ROOT, 'assets', 'lis-NOT-EXIST-' + Date.now()) }
    }

    const toolbarEvents: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.STEP_TOOLBAR_CHANGED, (p) =>
      toolbarEvents.push(p as Record<string, unknown>)
    )

    const resp = await runSpecDelta(deviceId, ctx)

    expect(resp.status).toBe('degraded')
    expect(resp.error).toBeDefined()
    // 错误信息应透传底层 file 找不到；windows / linux 措辞略不同，宽松匹配
    expect(String(resp.error)).toMatch(/ENOENT|no such file|not found|cannot find/i)
    // 字典都没加载成功，不能调 LLM（避免凭空编差异点）
    expect(mock.chat).not.toHaveBeenCalled()
    // 也没广播 STEP_TOOLBAR_CHANGED
    expect(toolbarEvents).toHaveLength(0)
  })

  /* ---------------- 2) 未上传 pcap ---------------- */
  it('2) pcap-not-uploaded: listByDevice empty → status=degraded with "尚未上传抓包文件"', async () => {
    // 显式 spy：listByDevice 返回空（数据库虽空，仍显式确保 0 行路径）
    vi.spyOn(PcapRepo.prototype, 'listByDevice').mockReturnValue([])

    const mock = makeMockGateway(async () =>
      okResponse({ deltas: [], uncertainty: { uncertainty: false, reason: '' } })
    )
    const ctx: OnEnterContext & { config: { hl7DictPath: string } } = {
      store,
      pubsub,
      gateway: mock.gateway,
      config: { hl7DictPath: DICT_PATH }
    }

    const resp = await runSpecDelta(deviceId, ctx)

    expect(resp.status).toBe('degraded')
    expect(resp.error).toBeDefined()
    expect(String(resp.error)).toContain('尚未上传抓包文件')
    // 不调 LLM（不喂任何信息给模型以免幻觉）
    expect(mock.chat).not.toHaveBeenCalled()
  })

  /* ---------------- 3) 正常路径：mock pcap 行 + mock 网关 ok ---------------- */
  it('3) happy path: parse fixture pcap + mock gateway ok → status=ok + broadcast with deltas+uncertainty', async () => {
    // mock PcapRepo.listByDevice → 指向真实 fixture 文件
    const spy = vi
      .spyOn(PcapRepo.prototype, 'listByDevice')
      .mockReturnValue([makePcapRow(deviceId, FIXTURE_PCAP)])

    const parsed: SpecDeltaResult = {
      deltas: [
        { field: 'MSH-3', baseline: 'LIS_GATEWAY', observed: 'COBAS_INSTRUMENT', severity: 'blocker' },
        { field: 'MSH-4', baseline: 'MAIN_HOSPITAL', observed: 'BIOCHEM_DEPT', severity: 'info' },
        { field: 'PID-8', baseline: 'M/F/O', observed: '1/2/9', severity: 'warning' }
      ],
      uncertainty: { uncertainty: true, reason: 'OBX 单位写法与字典示例未完全对齐' }
    }
    const mock = makeMockGateway(async (req) => {
      expect(req.stepId).toBe('spec-delta')
      expect(req.deviceId).toBe(deviceId)
      expect(req.responseSchema).toBeDefined()
      // 验证 user payload 含 baseline + observed 摘要
      const userText = req.messages[0]!.content
      expect(userText).toContain('"deviceId"')
      expect(userText).toContain('"baseline"')
      expect(userText).toContain('"observed"')
      expect(userText).toContain('"frameCount"')
      // 验证 summary 函数确实从 fixture 里抠出 MSH-3 字段
      expect(userText).toMatch(/msh3|MSH-3|sendingApp/)
      return okResponse(parsed)
    })

    const ctx: OnEnterContext & { config: { hl7DictPath: string } } = {
      store,
      pubsub,
      gateway: mock.gateway,
      config: { hl7DictPath: DICT_PATH }
    }

    const toolbarEvents: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.STEP_TOOLBAR_CHANGED, (p) =>
      toolbarEvents.push(p as Record<string, unknown>)
    )

    const resp = await runSpecDelta(deviceId, ctx)

    expect(resp.status).toBe('ok')
    expect(resp.parsed).toEqual(parsed)
    expect(mock.chat).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith(deviceId)

    // 广播了 STEP_TOOLBAR_CHANGED（spec-delta）
    expect(toolbarEvents).toHaveLength(1)
    const evt = toolbarEvents[0]!
    expect(evt.stepId).toBe('spec-delta')
    expect(evt.deviceId).toBe(deviceId)
    expect(evt.modelStatus).toBe('ok')
    expect(evt.error).toBeNull()
    expect(Array.isArray(evt.deltas)).toBe(true)
    expect((evt.deltas as Array<{ field: string }>).length).toBe(3)
    expect((evt.deltas as Array<{ field: string }>)[0]!.field).toBe('MSH-3')
    expect((evt.deltas as Array<{ field: string; severity: string }>)[0]!.severity).toBe('blocker')
    expect(evt.uncertainty).toEqual(parsed.uncertainty)
    // pcapSha256 / dictionaryVersion 来自 mock 行 + 字典
    expect(evt.pcapSha256).toBe('a'.repeat(64))
    expect(typeof evt.dictionaryVersion).toBe('string')
    expect(String(evt.dictionaryVersion).length).toBeGreaterThan(0)
    expect(typeof evt.at).toBe('number')
  })

  /* ---------------- 4) 网关 degraded 路径 ---------------- */
  it('4) gateway degraded: still broadcast STEP_TOOLBAR_CHANGED with modelStatus=degraded and deltas=[]', async () => {
    vi.spyOn(PcapRepo.prototype, 'listByDevice').mockReturnValue([
      makePcapRow(deviceId, FIXTURE_PCAP)
    ])

    const mock = makeMockGateway(async () => degradedResponse('upstream 503'))
    const ctx: OnEnterContext & { config: { hl7DictPath: string } } = {
      store,
      pubsub,
      gateway: mock.gateway,
      config: { hl7DictPath: DICT_PATH }
    }

    const toolbarEvents: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.STEP_TOOLBAR_CHANGED, (p) =>
      toolbarEvents.push(p as Record<string, unknown>)
    )

    const resp = await runSpecDelta(deviceId, ctx)

    expect(resp.status).toBe('degraded')
    expect(resp.error).toBe('upstream 503')
    expect(mock.chat).toHaveBeenCalledTimes(1)

    // 仍然广播一次（让 UI 进入降级态）
    expect(toolbarEvents).toHaveLength(1)
    const evt = toolbarEvents[0]!
    expect(evt.stepId).toBe('spec-delta')
    expect(evt.modelStatus).toBe('degraded')
    expect(Array.isArray(evt.deltas)).toBe(true)
    expect(evt.deltas).toHaveLength(0)
    expect(evt.error).toBe('upstream 503')
  })

  /* ---------------- 5) 网关 chat 抛错 → 'gateway-throw' 分支 ---------------- */
  it('5) gateway chat() throws → status=degraded, error contains throw message', async () => {
    vi.spyOn(PcapRepo.prototype, 'listByDevice').mockReturnValue([
      makePcapRow(deviceId, FIXTURE_PCAP)
    ])

    const boom = new Error('socket hang up')
    const mock = makeMockGateway(async () => {
      throw boom
    })
    const ctx: OnEnterContext & { config: { hl7DictPath: string } } = {
      store,
      pubsub,
      gateway: mock.gateway,
      config: { hl7DictPath: DICT_PATH }
    }

    const resp = await runSpecDelta(deviceId, ctx)

    expect(resp.status).toBe('degraded')
    expect(resp.error).toBe('socket hang up')
    // throw 路径不应再广播（保留给正常/可控 degraded 路径）
    expect(mock.chat).toHaveBeenCalledTimes(1)
  })

  /* ---------------- 6) DiffConfirmationsRepo 直接验证 ---------------- */
  it('6) DiffConfirmationsRepo.upsert + countByDevice: unique on (device,step,field), toggles confirmed', () => {
    const repo = new DiffConfirmationsRepo(store)
    const now = Date.now()
    const at = now

    // 初始：device 没有任何确认行
    expect(repo.countByDevice(deviceId, 'spec-delta')).toEqual({ total: 0, confirmed: 0 })

    // 第一次确认 → 1 行
    const r1 = repo.upsert({
      deviceId,
      stepId: 'spec-delta',
      fieldPath: 'MSH-3',
      baseline: 'LIS_GATEWAY',
      observed: 'COBAS_INSTRUMENT',
      severity: 'blocker',
      confirmed: true,
      note: '需厂商改 application name',
      actor: 'engineer-zhang',
      at
    })
    expect(r1.id).toBeGreaterThan(0)
    expect(r1.confirmed).toBe(1)
    expect(repo.countByDevice(deviceId, 'spec-delta')).toEqual({ total: 1, confirmed: 1 })

    // 同一字段再 upsert（覆盖为未确认）→ 仍是 1 行，但 confirmed=0
    const r2 = repo.upsert({
      deviceId,
      stepId: 'spec-delta',
      fieldPath: 'MSH-3',
      confirmed: false,
      at: at + 1000
    })
    expect(r2.id).toBe(r1.id) // 同一主键 → 同 id
    expect(r2.confirmed).toBe(0)
    expect(r2.at).toBe(at + 1000)
    expect(repo.countByDevice(deviceId, 'spec-delta')).toEqual({ total: 1, confirmed: 0 })

    // 第二个字段 → 2 行
    repo.upsert({
      deviceId,
      stepId: 'spec-delta',
      fieldPath: 'MSH-4',
      baseline: 'MAIN',
      observed: 'BIOCHEM',
      severity: 'info',
      confirmed: true,
      at: at + 2000
    })
    expect(repo.countByDevice(deviceId, 'spec-delta')).toEqual({ total: 2, confirmed: 1 })

    // listByDevice 按 at ASC
    const list = repo.listByDevice(deviceId, 'spec-delta')
    expect(list).toHaveLength(2)
    expect(list[0]!.fieldPath).toBe('MSH-3')
    expect(list[1]!.fieldPath).toBe('MSH-4')
  })

  /* ---------------- 7) WorkflowStepsService 集成：推到 spec-delta ---------------- */
  it('7) WorkflowStepsService.advance → spec-delta: compute_spec_delta command broadcasts STEP_TOOLBAR_CHANGED with modelStatus=ok', async () => {
    // 准备：mock pcap + study-reply 用的空历史（ok 摘要不重要）
    vi.spyOn(PcapRepo.prototype, 'listByDevice').mockReturnValue([
      makePcapRow(deviceId, FIXTURE_PCAP)
    ])

    const parsed: SpecDeltaResult = {
      deltas: [
        { field: 'MSH-3', baseline: 'LIS', observed: 'COBAS', severity: 'blocker' }
      ]
    }

    // 同一个网关 mock，study-reply / spec-delta 都能复用
    const mock = makeMockGateway(async (req) => {
      if (req.stepId === 'spec-delta') return okResponse(parsed)
      return okResponse({ ackMsAvg: 50, commonNakCodes: [], summary: 'noop' })
    })

    const svc = new WorkflowStepsService({
      steps: buildSteps(),
      pubsub,
      commands: {
        fetch_vendor_replies: runStudyReply,
        compute_spec_delta: runSpecDelta
      }
    })
    svc.setOnboardingRepo(new OnboardingRepo(store))
    svc.setOnEnterContext({
      store,
      pubsub,
      gateway: mock.gateway,
      config: { hl7DictPath: DICT_PATH }
    })

    const toolbarEvents: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.STEP_TOOLBAR_CHANGED, (p) =>
      toolbarEvents.push(p as Record<string, unknown>)
    )
    const activeChanges: Array<Record<string, unknown>> = []
    pubsub.on(WORKFLOW_EVENTS.ACTIVE_STEP_CHANGED, (p) =>
      activeChanges.push(p as Record<string, unknown>)
    )

    // register → study-reply → capture → spec-delta
    await svc.registerDevice(deviceId)
    await svc.advance(deviceId, 'study-reply')
    await svc.advance(deviceId, 'capture')
    const r4 = await svc.advance(deviceId, 'spec-delta')

    expect(r4.step.id).toBe('spec-delta')
    expect(r4.state.activeStepId).toBe('spec-delta')

    // 状态机推到 spec-delta
    const toSpec = activeChanges.find((e) => e.toStepId === 'spec-delta')
    expect(toSpec).toBeDefined()

    // 至少一次 STEP_TOOLBAR_CHANGED（spec-delta, modelStatus=ok）
    const specEvt = toolbarEvents.find(
      (e) => e.stepId === 'spec-delta' && e.modelStatus === 'ok'
    )
    expect(specEvt).toBeDefined()
    expect((specEvt!.deltas as Array<{ field: string }>).length).toBe(1)
    expect((specEvt!.deltas as Array<{ field: string }>)[0]!.field).toBe('MSH-3')
    expect(specEvt!.pcapSha256).toBe('a'.repeat(64))

    // gateway 调用次数：study-reply(1) + spec-delta(1) = 2
    // capture 不调 LLM（走 pcap 扩展）
    expect(mock.chat).toHaveBeenCalledTimes(2)
    const calledStepIds = mock.chat.mock.calls.map(
      (c) => (c[0] as ModelRequest).stepId
    )
    expect(calledStepIds).toEqual(['study-reply', 'spec-delta'])

    svc._resetForTest()
  })
})
