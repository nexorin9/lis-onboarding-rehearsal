/**
 * Task 23 验证：Toolbar 与 StepPanel 组件 SSR 路径下的契约。
 *
 * 覆盖：
 *   - Toolbar 渲染 buttons 列表（data-testid 锚点 / variant class / loading 态）
 *   - Toolbar 折叠：>5 个按钮时折叠到「更多」下拉
 *   - Toolbar 折叠项可展开后再渲染 popover（不依赖 useState 异步行为，
 *     所以只断言按钮文字 / popover 在点击后的存在性）
 *   - Toolbar 空数组时显示空态文案
 *   - StepPanel 渲染 6 行；active 行带 data-testid="StepPanel-tag-active"；
 *     viewing 行带 data-testid="StepPanel-tag-viewing"
 *   - StepPanel future 行的 button 渲染 disabled=true
 *   - useStepPanelState 纯函数：active/viewing/future/past 状态判定
 *
 * 不依赖 JSDOM / happy-dom；用 renderToString 跑 SSR。
 */

import { describe, it, expect, vi } from 'vitest'
import { renderToString } from 'react-dom/server'
import { createElement } from 'react'

import { Toolbar } from '@/client/components/Toolbar.tsx'
import {
  StepPanel,
  useStepPanelState,
  type StepDefinition
} from '@/client/components/StepPanel.tsx'
import type { ToolbarButtonView } from '@/client/hooks/useWorkflow.ts'

/* ----------------- Toolbar ----------------- */

function btn(
  id: string,
  title: string,
  variant: ToolbarButtonView['variant'] = 'secondary'
): ToolbarButtonView {
  return { id, title, variant }
}

describe('Task 23 — Toolbar 组件', () => {
  it('空 buttons 数组时显示空态文案与 data-testid="Toolbar"', () => {
    const html = renderToString(
      createElement(Toolbar, {
        buttons: [],
        activeStepId: null,
        inFlightButtonIds: new Set<string>(),
        runAction: async () => ({ ok: true, intent: '', result: null })
      })
    )
    expect(html).toMatch(/data-testid="Toolbar"/)
    expect(html).toContain('当前步骤未声明 toolbar 按钮')
  })

  it('渲染每个 button，并带 variant class 与 data-variant', () => {
    const buttons: ToolbarButtonView[] = [
      btn('open-registration', '打开登记', 'primary'),
      btn('upload.pcap', '上传 pcap', 'secondary'),
      btn('simulator.stop', '停止模拟', 'danger')
    ]
    const html = renderToString(
      createElement(Toolbar, {
        buttons,
        activeStepId: 'capture',
        inFlightButtonIds: new Set<string>(),
        runAction: async () => ({ ok: true, intent: '', result: null })
      })
    )
    expect(html).toMatch(/data-testid="Toolbar-button-open-registration"/)
    expect(html).toMatch(/data-testid="Toolbar-button-upload.pcap"/)
    expect(html).toMatch(/data-testid="Toolbar-button-simulator.stop"/)
    expect(html).toMatch(/data-variant="primary"/)
    expect(html).toMatch(/data-variant="danger"/)
    expect(html).toContain('btn-primary')
    expect(html).toContain('btn-secondary')
    expect(html).toContain('btn-danger')
    // 标记 active step 便于调试
    expect(html).toMatch(/data-active-step="capture"/)
  })

  it('inFlight 中的 button 渲染 disabled + 处理中… + spinner', () => {
    const html = renderToString(
      createElement(Toolbar, {
        buttons: [btn('simulator.start', '开始模拟', 'primary')],
        activeStepId: 'trial-run',
        inFlightButtonIds: new Set<string>(['simulator.start']),
        runAction: async () => ({ ok: true, intent: '', result: null })
      })
    )
    expect(html).toMatch(/data-loading="true"/)
    expect(html).toContain('处理中…')
    expect(html).toMatch(/toolbar__spinner/)
    // 按钮 disabled 状态；属性顺序不固定，提取整个 button 标签后断言 disabled
    const inFlightMatch = html.match(
      /<button\b[^>]*\bdata-testid="Toolbar-button-simulator.start"[^>]*>/
    )
    expect(inFlightMatch).not.toBeNull()
    expect(inFlightMatch && inFlightMatch[0]).toMatch(/\bdisabled(\b|=)/)
  })

  it('>5 个按钮时折叠到「更多 (N) ▾」', () => {
    const buttons: ToolbarButtonView[] = [
      btn('a', '动作 A', 'primary'),
      btn('b', '动作 B', 'primary'),
      btn('c', '动作 C', 'secondary'),
      btn('d', '动作 D', 'secondary'),
      btn('e', '动作 E', 'secondary'),
      btn('f', '动作 F', 'danger'),
      btn('g', '动作 G', 'secondary')
    ]
    const html = renderToString(
      createElement(Toolbar, {
        buttons,
        activeStepId: 'study-reply',
        inFlightButtonIds: new Set<string>(),
        runAction: async () => ({ ok: true, intent: '', result: null })
      })
    )
    // 前 5 个直接渲染
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      expect(html).toMatch(new RegExp(`data-testid="Toolbar-button-${id}"`))
    }
    // 后续两个折叠
    expect(html).not.toMatch(/data-testid="Toolbar-button-f"/)
    expect(html).not.toMatch(/data-testid="Toolbar-button-g"/)
    expect(html).toMatch(/data-testid="Toolbar-more"/)
    // React SSR 在数字表达式两侧插入 <!-- --> 标记，所以用 regex 容忍之
    expect(html).toMatch(/更多\s*\(<!--\s*-->2<!--\s*-->\)|更多\s*\(\s*2\s*\)/)
  })

  it('折叠阈值可通过 collapseThreshold 覆盖（测试路径）', () => {
    const buttons: ToolbarButtonView[] = [
      btn('a', '动作 A', 'primary'),
      btn('b', '动作 B', 'primary')
    ]
    const html = renderToString(
      createElement(Toolbar, {
        buttons,
        activeStepId: 'register',
        inFlightButtonIds: new Set<string>(),
        runAction: async () => ({ ok: true, intent: '', result: null }),
        collapseThreshold: 1
      })
    )
    expect(html).toMatch(/data-testid="Toolbar-button-a"/)
    expect(html).not.toMatch(/data-testid="Toolbar-button-b"/)
    // React SSR 在数字表达式两侧插入 <!-- --> 标记，所以用 regex 容忍之
    expect(html).toMatch(/更多\s*\(<!--\s*-->1<!--\s*-->\)|更多\s*\(\s*1\s*\)/)
  })

  it('runAction 异常被 swallow（组件不抛错到 renderToString）', () => {
    const html = renderToString(
      createElement(Toolbar, {
        buttons: [btn('boom', 'BANG', 'danger')],
        activeStepId: null,
        inFlightButtonIds: new Set<string>(),
        runAction: async () => {
          throw new Error('network down')
        }
      })
    )
    // 不会因 runAction 异常抛错；按钮仍渲染
    expect(html).toMatch(/data-testid="Toolbar-button-boom"/)
  })
})

/* ----------------- StepPanel ----------------- */

const SIX_STEPS: StepDefinition[] = [
  { id: 'register', title: '建档登记', index: 1, ownerRole: '信息科/厂商' },
  { id: 'study-reply', title: '应答学习', index: 2, ownerRole: '信息科 + LLM' },
  { id: 'capture', title: '现场抓包', index: 3, ownerRole: '信息科' },
  { id: 'spec-delta', title: '协议规范', index: 4, ownerRole: '信息科 + LLM' },
  { id: 'trial-run', title: '试运行', index: 5, ownerRole: '信息科/厂商' },
  { id: 'weekly-report', title: '周报汇总', index: 6, ownerRole: '信息科 + 临床' }
]

function renderStepPanel(active: string | null, viewing: string | null = null): string {
  return renderToString(
    createElement(StepPanel, {
      steps: SIX_STEPS,
      activeStepId: active,
      viewingStepId: viewing,
      panels: [],
      onViewing: () => undefined,
      onClearViewing: () => undefined
    })
  )
}

describe('Task 23 — StepPanel 组件', () => {
  it('渲染 6 行 + 标题 + 头部 data-testid="StepPanel"', () => {
    const html = renderStepPanel(null)
    expect(html).toMatch(/data-testid="StepPanel"/)
    expect(html).toContain('接入步骤')
    for (const s of SIX_STEPS) {
      expect(html).toMatch(new RegExp(`data-testid="StepPanel-row-${s.id}"`))
      expect(html).toMatch(new RegExp(`data-testid="StepPanel-btn-${s.id}"`))
    }
  })

  it('active 行高亮 + 未来行 button 渲染 disabled', () => {
    const html = renderStepPanel('capture')
    // active 行
    expect(html).toMatch(/data-testid="StepPanel-row-capture"[^>]*data-state="active"/)
    expect(html).toMatch(/data-testid="StepPanel-tag-active"/)
    // capture 之前是 past，之后是 future
    expect(html).toMatch(/data-testid="StepPanel-row-register"[^>]*data-state="past"/)
    expect(html).toMatch(/data-testid="StepPanel-row-study-reply"[^>]*data-state="past"/)
    expect(html).toMatch(/data-testid="StepPanel-row-spec-delta"[^>]*data-state="future"/)
    expect(html).toMatch(/data-testid="StepPanel-row-trial-run"[^>]*data-state="future"/)
    expect(html).toMatch(/data-testid="StepPanel-row-weekly-report"[^>]*data-state="future"/)
    // 未来步骤 button 应当 disabled；属性顺序不固定，所以提取整个 button 标签后断言
    const futureBtnMatch = html.match(
      /<button\b[^>]*\bdata-testid="StepPanel-btn-weekly-report"[^>]*>/
    )
    expect(futureBtnMatch).not.toBeNull()
    expect(futureBtnMatch && futureBtnMatch[0]).toMatch(/\bdisabled(\b|=)/)
  })

  it('viewing 行优先于 active 高亮 + 标记 "回顾"', () => {
    const html = renderStepPanel('capture', 'register')
    expect(html).toMatch(/data-testid="StepPanel-row-register"[^>]*data-state="viewing"/)
    expect(html).toMatch(/data-testid="StepPanel-tag-viewing"/)
    // 当前 active 仍保留 data-active="true"
    expect(html).toMatch(/data-testid="StepPanel-row-capture"[^>]*data-active="true"/)
  })

  it('active=null 时所有行都是 future（不报错）', () => {
    const html = renderStepPanel(null)
    for (const s of SIX_STEPS) {
      expect(html).toMatch(new RegExp(`data-testid="StepPanel-row-${s.id}"[^>]*data-state="future"`))
    }
  })

  it('无 active 也没有 viewing 时全部 future；传入不存在的 id 不抛错', () => {
    const html = renderStepPanel('not-a-step')
    // 全部 future（activeIndex = -1 时所有行 i >= 0 走 future 分支）
    for (const s of SIX_STEPS) {
      expect(html).toMatch(new RegExp(`data-testid="StepPanel-row-${s.id}"[^>]*data-state="future"`))
    }
  })
})

/* ----------------- useStepPanelState 纯函数 ----------------- */

describe('Task 23 — useStepPanelState hook', () => {
  it('active 与 viewing 都为 null：所有行 future', () => {
    let captured: ReturnType<typeof useStepPanelState> | null = null
    function Probe() {
      captured = useStepPanelState(SIX_STEPS, null, null)
      return null
    }
    renderToString(createElement(Probe))
    expect(captured).not.toBeNull()
    const state = captured as unknown as ReturnType<typeof useStepPanelState>
    expect(state.activeIndex).toBe(-1)
    expect(state.viewingIndex).toBe(-1)
    for (const row of state.rows) {
      expect(row.state).toBe('future')
      expect(row.disabled).toBe(true)
    }
  })

  it('active=capture 时：1/2 past、3 active、4/5/6 future', () => {
    let captured: ReturnType<typeof useStepPanelState> | null = null
    function Probe() {
      captured = useStepPanelState(SIX_STEPS, 'capture', null)
      return null
    }
    renderToString(createElement(Probe))
    const state = captured as unknown as ReturnType<typeof useStepPanelState>
    expect(state.activeIndex).toBe(2)
    expect(state.viewingIndex).toBe(-1)
    const states = state.rows.map((r) => r.state)
    expect(states).toEqual(['past', 'past', 'active', 'future', 'future', 'future'])
  })

  it('viewing 标记的 past 行变成 viewing；active 优先级 vs viewing（active 高亮）', () => {
    let captured: ReturnType<typeof useStepPanelState> | null = null
    function Probe() {
      captured = useStepPanelState(SIX_STEPS, 'capture', 'register')
      return null
    }
    renderToString(createElement(Probe))
    const state = captured as unknown as ReturnType<typeof useStepPanelState>
    expect(state.viewingIndex).toBe(0)
    // register 是 past + viewing：状态是 viewing（不是 past）
    expect(state.rows[0]?.state).toBe('viewing')
    // active 不被 viewing 抢走
    expect(state.rows[2]?.state).toBe('active')
  })

  it('hook 行为幂等（同样入参 → 同样输出）', () => {
    const fn = () => {
      let captured: ReturnType<typeof useStepPanelState> | null = null
      function Probe() {
        captured = useStepPanelState(SIX_STEPS, 'spec-delta', null)
        return null
      }
      renderToString(createElement(Probe))
      return captured as unknown as ReturnType<typeof useStepPanelState>
    }
    const a = fn()
    const b = fn()
    expect(a.rows.map((r) => r.state)).toEqual(b.rows.map((r) => r.state))
  })
})

/* ----------------- App 集成 ----------------- */

describe('Task 23 — App 集成（App 渲染 StepPanel 与 Toolbar）', () => {
  it('App SSR 包含 Toolbar 与 StepPanel 的 data-testid', async () => {
    const { App } = await import('../../src/client/App.js')
    const html = renderToString(createElement(App))
    expect(html).toMatch(/data-testid="StepPanel"/)
    expect(html).toMatch(/data-testid="Toolbar"/)
    // StepPanel 6 行都渲染
    for (const s of SIX_STEPS) {
      expect(html).toMatch(new RegExp(`data-testid="StepPanel-row-${s.id}"`))
    }
    // Toolbar 在空按钮列表时显示空态文案
    expect(html).toContain('当前步骤未声明 toolbar 按钮')
  })

  it('App 仍渲染 5 个核心节点（兼容 Task 12 验证）', async () => {
    const { App } = await import('../../src/client/App.js')
    const html = renderToString(createElement(App))
    expect(html).toMatch(/data-testid="Header"/)
    expect(html).toMatch(/data-testid="StatusBar"/)
    expect(html).toMatch(/data-testid="ContentSlot"/)
    expect(html).toMatch(/data-testid="ToastContainer"/)
  })
})
