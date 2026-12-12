/**
 * WorkflowStepsService 单测 — Task 3 验收：
 * 1. 6 步加载成功；
 * 2. 顺序推进 6 步全部成功；
 * 3. 跳步（target = current + 2）抛 IllegalTransitionError；
 * 4. 回退（target < current）抛 IllegalTransitionError；
 * 5. 重复 id 构造时抛 DuplicateStepIdError；
 * 6. onEnter / onExit 每步每次 transition 各跑一次；
 * 7. 同一台仪器串行并发 advance 不交错（按 6 步只能顺序）；
 * 8. pubsub ACTIVE_STEP_CHANGED / STEP_TOOLBAR_CHANGED 按 transition 触发。
 */

import { describe, expect, it, beforeEach, vi } from 'vitest'

import { PubSub } from '@/workflow/pubsub.ts'
import {
  WorkflowStepsService
} from '@/workflow/WorkflowStepsService.ts'
import {
  DuplicateStepIdError,
  IllegalTransitionError,
  DeviceNotRegisteredError,
  WORKFLOW_EVENTS,
  type WorkflowStep
} from '@/workflow/types.ts'

/** 构造 6 步用于测试；带 onEnter/onExit 计数器。 */
function buildSteps(
  onEnterCounts: Map<string, number>,
  onExitCounts: Map<string, number>
): WorkflowStep[] {
  const ids = ['register', 'study-reply', 'capture', 'spec-delta', 'trial-run', 'weekly-report']
  const titles = ['登记', '应答学习', '抓包', '协议规范', '试运行', '周报闭环']
  return ids.map((id, i) => ({
    id,
    title: titles[i]!,
    index: i,
    toolbarButtons: [{ id: `${id}-btn`, title: `${id} 操作`, variant: 'primary' as const }],
    layout: { panels: [{ id: `${id}-panel`, region: 'main' as const, defaultOpen: true }] },
    onEnterCommand: `enter.${id}`,
    advanceRule: `${id}_done`,
    ownerRole: 'engineer' as const,
    onEnter: () => {
      onEnterCounts.set(id, (onEnterCounts.get(id) ?? 0) + 1)
    },
    onExit: () => {
      onExitCounts.set(id, (onExitCounts.get(id) ?? 0) + 1)
    }
  }))
}

describe('WorkflowStepsService', () => {
  let pubsub: PubSub
  let onEnterCounts: Map<string, number>
  let onExitCounts: Map<string, number>
  let svc: WorkflowStepsService

  beforeEach(() => {
    pubsub = new PubSub()
    onEnterCounts = new Map()
    onExitCounts = new Map()
    svc = new WorkflowStepsService({ steps: buildSteps(onEnterCounts, onExitCounts), pubsub })
  })

  it('lists 6 steps in declared order', () => {
    expect(svc.getOrderedIds()).toEqual([
      'register',
      'study-reply',
      'capture',
      'spec-delta',
      'trial-run',
      'weekly-report'
    ])
    expect(svc.listSteps().map((s) => s.id)).toEqual(svc.getOrderedIds())
  })

  it('advances sequentially through all 6 steps and records enter history', async () => {
    const events: { event: string; payload: unknown }[] = []
    pubsub.on(WORKFLOW_EVENTS.ACTIVE_STEP_CHANGED, (p) =>
      events.push({ event: 'ACTIVE_STEP_CHANGED', payload: p })
    )
    pubsub.on(WORKFLOW_EVENTS.STEP_TOOLBAR_CHANGED, (p) =>
      events.push({ event: 'STEP_TOOLBAR_CHANGED', payload: p })
    )

    const deviceId = 'LIS-001'
    svc.registerDevice(deviceId)
    const ordered = svc.getOrderedIds()

    for (let i = 1; i < ordered.length; i++) {
      const target = ordered[i]!
      const result = await svc.advance(deviceId, target)
      expect(result.step.id).toBe(target)
      expect(result.state.activeStepId).toBe(target)
    }

    // 6 步 enter + 5 次 transition 之间的 exit → history 长度 = 6 + 5 = 11
    const state = svc.getState(deviceId)
    expect(state.history).toHaveLength(1 + 10)
    expect(state.history.filter((h) => h.reason === 'enter')).toHaveLength(6)
    expect(state.history.filter((h) => h.reason === 'exit')).toHaveLength(5)
    // 收尾应停在 weekly-report
    expect(svc.getActiveStep(deviceId).step.id).toBe('weekly-report')

    // 6 步 ACTIVE_STEP_CHANGED：registerDevice 推 1 + 5 次 transition = 6
    const stepChanges = events.filter((e) => e.event === 'ACTIVE_STEP_CHANGED')
    expect(stepChanges).toHaveLength(6)
    // 第一条是 null → register
    expect((stepChanges[0]!.payload as { fromStepId: null }).fromStepId).toBeNull()
    // 最后一条应进入 weekly-report
    expect((stepChanges.at(-1)!.payload as { toStepId: string }).toStepId).toBe('weekly-report')
  })

  it('throws IllegalTransitionError when skipping a step (target = current + 2)', async () => {
    const deviceId = 'LIS-002'
    svc.registerDevice(deviceId)
    // 当前 register（index 0）；想跳到 capture（index 2）
    await expect(svc.advance(deviceId, 'capture')).rejects.toBeInstanceOf(IllegalTransitionError)
    // state 不变
    expect(svc.getActiveStep(deviceId).step.id).toBe('register')
  })

  it('throws IllegalTransitionError on backward transition (target < current)', async () => {
    const deviceId = 'LIS-003'
    svc.registerDevice(deviceId)
    await svc.advance(deviceId, 'study-reply')
    await svc.advance(deviceId, 'capture')
    // 想回到 register
    await expect(svc.advance(deviceId, 'register')).rejects.toBeInstanceOf(IllegalTransitionError)
    expect(svc.getActiveStep(deviceId).step.id).toBe('capture')
  })

  it('throws IllegalTransitionError on unknown target id', async () => {
    const deviceId = 'LIS-004'
    svc.registerDevice(deviceId)
    await expect(svc.advance(deviceId, 'not-a-step')).rejects.toBeInstanceOf(IllegalTransitionError)
  })

  it('rejects duplicate step id at construction', () => {
    const dup: WorkflowStep[] = [
      {
        id: 'a',
        title: 'A',
        index: 0,
        toolbarButtons: [],
        layout: { panels: [] },
        onEnterCommand: 'x',
        advanceRule: 'r',
        ownerRole: 'engineer'
      },
      {
        id: 'a',
        title: 'A2',
        index: 1,
        toolbarButtons: [],
        layout: { panels: [] },
        onEnterCommand: 'x',
        advanceRule: 'r',
        ownerRole: 'engineer'
      }
    ]
    expect(() => new WorkflowStepsService({ steps: dup, pubsub: new PubSub() })).toThrow(
      DuplicateStepIdError
    )
  })

  it('runs onEnter and onEnter once per transition (not on initial register)', async () => {
    const deviceId = 'LIS-005'
    await svc.registerDevice(deviceId)
    // registerDevice 应只 enter 一次，不应 exit 任何
    expect(onEnterCounts.get('register')).toBe(1)
    expect(onExitCounts.get('register')).toBeUndefined()

    await svc.advance(deviceId, 'study-reply')
    // register.exit 一次，study-reply.enter 一次
    expect(onExitCounts.get('register')).toBe(1)
    expect(onEnterCounts.get('study-reply')).toBe(1)

    await svc.advance(deviceId, 'capture')
    expect(onExitCounts.get('study-reply')).toBe(1)
    expect(onEnterCounts.get('capture')).toBe(1)
  })

  it('rejects advance on unregistered device', async () => {
    await expect(svc.advance('UNKNOWN', 'register')).rejects.toBeInstanceOf(
      DeviceNotRegisteredError
    )
  })

  it('serializes concurrent advance on the same device (no interleaving)', async () => {
    const deviceId = 'LIS-006'
    let activeEnters = 0
    let maxConcurrent = 0
    // 记录 onEnter 的执行顺序（应是顺序：register → study-reply → capture）
    const enterOrder: string[] = []

    // 构造带 onEnter / onExit 计数与延迟的 6 步
    const ids = ['register', 'study-reply', 'capture', 'spec-delta', 'trial-run', 'weekly-report']
    const titles = ['登记', '应答学习', '抓包', '协议规范', '试运行', '周报闭环']
    const steps: WorkflowStep[] = ids.map((id, i) => ({
      id,
      title: titles[i]!,
      index: i,
      toolbarButtons: [],
      layout: { panels: [] },
      onEnterCommand: 'x',
      advanceRule: 'r',
      ownerRole: 'engineer' as const,
      onEnter: async () => {
        activeEnters++
        enterOrder.push(id)
        maxConcurrent = Math.max(maxConcurrent, activeEnters)
        await new Promise((r) => setTimeout(r, 10))
        activeEnters--
      },
      onExit: () => {
        // onExit 是同步的，不会"交错"——一旦被调用就在同一帧完成。
        // 真正可能交错的只有 async onEnter，这里不重复造轮子。
      }
    }))
    const concurrentSvc = new WorkflowStepsService({ steps, pubsub: new PubSub() })
    // 必须 await：registerDevice 现在是 async，其 onEnter 也会跑
    // 不 await 的话与后续 advance 的 onEnter 会被并行算成 maxConcurrent = 2
    await concurrentSvc.registerDevice(deviceId)

    // 并发：p1=advance(study-reply), p2=advance(capture)
    const [r1, r2] = await Promise.all([
      concurrentSvc.advance(deviceId, 'study-reply'),
      concurrentSvc.advance(deviceId, 'capture')
    ])
    expect(r1.step.id).toBe('study-reply')
    expect(r2.step.id).toBe('capture')
    expect(concurrentSvc.getActiveStep(deviceId).step.id).toBe('capture')
    // 关键断言：onEnter 任意时刻并发数 ≤ 1（无交错）
    expect(maxConcurrent).toBe(1)
    // 顺序也应是 register → study-reply → capture
    expect(enterOrder).toEqual(['register', 'study-reply', 'capture'])
  })

  it('STEP_TOOLBAR_CHANGED is emitted with current toolbar on every transition', async () => {
    const events: { deviceId: string; stepId: string; buttons: number }[] = []
    pubsub.on(WORKFLOW_EVENTS.STEP_TOOLBAR_CHANGED, (p) => {
      const payload = p as { deviceId: string; stepId: string; toolbarButtons: unknown[] }
      events.push({ deviceId: payload.deviceId, stepId: payload.stepId, buttons: payload.toolbarButtons.length })
    })
    const deviceId = 'LIS-007'
    svc.registerDevice(deviceId)
    await svc.advance(deviceId, 'study-reply')
    expect(events).toEqual([
      { deviceId, stepId: 'register', buttons: 1 },
      { deviceId, stepId: 'study-reply', buttons: 1 }
    ])
  })
})
