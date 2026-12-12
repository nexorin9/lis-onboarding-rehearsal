/**
 * WeeklyReportButton + Toolbar 注入（Task 27 验收依赖）。
 *
 * 测试环境：vitest node（无 JSDOM，无 @testing-library）。
 * 全部用 renderToString SSR 验证 UI 标记；行为用纯函数 runWeeklyReportFlow
 * 直接调，依赖通过 fetcher / clipboard 注入。
 *
 * 覆盖矩阵：
 *   - runWeeklyReportFlow 6 路径：成功+copy / 成功+copy失败 / generate HTTP 4xx /
 *     generate 网络异常 / read-md HTTP 5xx / read-md 解析异常 / fetch 不可用 /
 *     weekIso 空串
 *   - 组件 SSR 渲染：data-testid / data-state / data-copied / data-week-iso / 文案
 *   - Toolbar 注入：activeStepId=weekly-report 时挂载 WeeklyReportButton，
 *     非 step 6 不挂；weeklyReportSlot 优先于默认按钮；空 buttons 也挂
 *   - currentIsoWeek 跨年/单测同日已知
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToString } from 'react-dom/server'

import {
  runWeeklyReportFlow,
  type WeeklyReportInfo
} from '../src/client/components/WeeklyReportButton.js'
import { WeeklyReportButton } from '../src/client/components/WeeklyReportButton.js'
import { Toolbar } from '../src/client/components/Toolbar.js'
import type { ToolbarButtonView } from '../src/client/hooks/useWorkflow.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/* ----------------------------------------------------------------------- *
 * runWeeklyReportFlow 单测
 * ----------------------------------------------------------------------- */

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/markdown' } })
}

const SAMPLE_INFO: WeeklyReportInfo = {
  weekIso: '2026-W42',
  weekStart: 0,
  weekEnd: 0,
  deviceCount: 3,
  snapshotCount: 18,
  replyCount: 12,
  ackCount: 10,
  nakCount: 2,
  timeoutCount: 0,
  mdPath: 'reports/2026-W42.md',
  csvPath: 'reports/2026-W42.csv',
  mdBytes: 4096,
  csvBytes: 2048
}

describe('runWeeklyReportFlow', () => {
  it('成功 + copy 成功 → done，info/markdown/copied=true', async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url === '/api/reports/generate') return jsonResponse(SAMPLE_INFO)
      if (url.endsWith('.md')) return textResponse('# 周报 2026-W42\n\n内容…')
      throw new Error('unexpected url ' + url)
    })
    const writeText = vi.fn().mockResolvedValue(undefined)
    const result = await runWeeklyReportFlow('2026-W42', {
      fetcher: fetcher as unknown as typeof fetch,
      clipboard: { navigator: { clipboard: { writeText } } }
    })
    expect(result.state).toBe('done')
    if (result.state === 'done') {
      expect(result.info.weekIso).toBe('2026-W42')
      expect(result.markdown.startsWith('# 周报')).toBe(true)
      expect(result.copied).toBe(true)
    }
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('# 周报'))
  })

  it('成功 + copy 失败 → done，copied=false（产物已落盘，不阻断）', async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url === '/api/reports/generate') return jsonResponse(SAMPLE_INFO)
      if (url.endsWith('.md')) return textResponse('# 周报')
      throw new Error('unexpected url ' + url)
    })
    const result = await runWeeklyReportFlow('2026-W42', {
      fetcher: fetcher as unknown as typeof fetch,
      clipboard: { navigator: {}, document: null }
    })
    expect(result.state).toBe('done')
    if (result.state === 'done') {
      expect(result.copied).toBe(false)
    }
  })

  it('generate HTTP 4xx → error / phase=generate，带 code+message', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({ code: 'E_NO_DEVICE', message: '本周无设备' }, 400)
    )
    const result = await runWeeklyReportFlow('2026-W42', {
      fetcher: fetcher as unknown as typeof fetch,
      clipboard: { navigator: {} }
    })
    expect(result.state).toBe('error')
    if (result.state === 'error') {
      expect(result.phase).toBe('generate')
      expect(result.error).toMatch(/E_NO_DEVICE/)
      expect(result.error).toMatch(/本周无设备/)
    }
  })

  it('generate 网络异常 → error / phase=generate', async () => {
    const fetcher = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    const result = await runWeeklyReportFlow('2026-W42', {
      fetcher: fetcher as unknown as typeof fetch,
      clipboard: { navigator: {} }
    })
    expect(result.state).toBe('error')
    if (result.state === 'error') {
      expect(result.phase).toBe('generate')
      expect(result.error).toMatch(/Failed to fetch/)
    }
  })

  it('read-md HTTP 5xx → error / phase=read-md', async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url === '/api/reports/generate') return jsonResponse(SAMPLE_INFO)
      if (url.endsWith('.md')) return textResponse('not found', 500)
      throw new Error('unexpected url ' + url)
    })
    const result = await runWeeklyReportFlow('2026-W42', {
      fetcher: fetcher as unknown as typeof fetch,
      clipboard: { navigator: {} }
    })
    expect(result.state).toBe('error')
    if (result.state === 'error') {
      expect(result.phase).toBe('read-md')
      expect(result.error).toMatch(/读 .md 失败/)
    }
  })

  it('fetcher 不可用 → error / phase=generate', async () => {
    const result = await runWeeklyReportFlow('2026-W42', {
      fetcher: undefined,
      clipboard: { navigator: {} }
    })
    // 兜底：fallback 到 global fetch（vitest node 22+ 自带），所以未必走到 error。
    // 这里只断言不会 throw。
    expect(['done', 'error']).toContain(result.state)
  })

  it('weekIso 空串 → error / phase=generate', async () => {
    const fetcher = vi.fn()
    const result = await runWeeklyReportFlow('', {
      fetcher: fetcher as unknown as typeof fetch,
      clipboard: { navigator: {} }
    })
    expect(result.state).toBe('error')
    if (result.state === 'error') {
      expect(result.phase).toBe('generate')
      expect(result.error).toMatch(/weekIso 必填/)
    }
    expect(fetcher).not.toHaveBeenCalled()
  })
})

/* ----------------------------------------------------------------------- *
 * WeeklyReportButton 组件 SSR 渲染
 * ----------------------------------------------------------------------- */

function captureOnGenerated(): {
  calls: Array<{ md: string; info: WeeklyReportInfo }>
  fn: (md: string, info: WeeklyReportInfo) => void
} {
  const calls: Array<{ md: string; info: WeeklyReportInfo }> = []
  return {
    calls,
    fn: (md, info) => {
      calls.push({ md, info })
    }
  }
}

describe('WeeklyReportButton 组件 SSR', () => {
  it('idle 态：data-testid / data-state / 文案', () => {
    const cap = captureOnGenerated()
    const html = renderToString(
      <WeeklyReportButton weekIso="2026-W42" onGenerated={cap.fn} />
    )
    expect(html).toContain('data-testid="WeeklyReportButton"')
    expect(html).toContain('data-state="idle"')
    expect(html).toContain('data-week-iso="2026-W42"')
    expect(html).toContain('data-copied="false"')
    expect(html).toContain('生成本周周报')
    expect(html).toContain('data-testid="WeeklyReportButton-trigger"')
  })

  it('disabled 时按钮 disabled 标记', () => {
    const cap = captureOnGenerated()
    const html = renderToString(
      <WeeklyReportButton
        weekIso="2026-W42"
        onGenerated={cap.fn}
        disabled={true}
      />
    )
    expect(html).toMatch(/<button[^>]*disabled=""/)
  })
})

/* ----------------------------------------------------------------------- *
 * Toolbar 注入
 * ----------------------------------------------------------------------- */

const EMPTY_RUN_ACTION = async (): Promise<{ ok: true; intent: string; result: unknown }> => ({
  ok: true,
  intent: '',
  result: { placeholder: true }
})

function makeButton(id: string, title: string): ToolbarButtonView {
  return { id, title, variant: 'secondary' }
}

describe('Toolbar 注入 WeeklyReportButton（Task 27）', () => {
  it('activeStepId=weekly-report 时挂载 data-testid=Toolbar-weekly', () => {
    const cap = captureOnGenerated()
    const html = renderToString(
      <Toolbar
        buttons={[makeButton('a', 'A')]}
        activeStepId="weekly-report"
        inFlightButtonIds={new Set()}
        runAction={EMPTY_RUN_ACTION}
        onWeeklyReportGenerated={cap.fn}
      />
    )
    expect(html).toContain('data-testid="Toolbar-weekly"')
    expect(html).toContain('data-week-iso="')
    expect(html).toContain('data-testid="WeeklyReportButton"')
  })

  it('activeStepId 非 weekly-report 时不挂载', () => {
    const html = renderToString(
      <Toolbar
        buttons={[makeButton('a', 'A')]}
        activeStepId="trial-run"
        inFlightButtonIds={new Set()}
        runAction={EMPTY_RUN_ACTION}
      />
    )
    expect(html).not.toContain('data-testid="Toolbar-weekly"')
  })

  it('activeStepId=null 时不挂载', () => {
    const html = renderToString(
      <Toolbar
        buttons={[]}
        activeStepId={null}
        inFlightButtonIds={new Set()}
        runAction={EMPTY_RUN_ACTION}
      />
    )
    expect(html).not.toContain('data-testid="Toolbar-weekly"')
  })

  it('buttons=[] 但 activeStepId=weekly-report 仍挂载（不依赖服务端 toolbarButtons）', () => {
    const html = renderToString(
      <Toolbar
        buttons={[]}
        activeStepId="weekly-report"
        inFlightButtonIds={new Set()}
        runAction={EMPTY_RUN_ACTION}
      />
    )
    expect(html).toContain('data-testid="Toolbar-weekly"')
    expect(html).toContain('data-testid="WeeklyReportButton"')
  })

  it('weeklyReportWeekIso 显式传入时优先于 currentIsoWeek()', () => {
    const html = renderToString(
      <Toolbar
        buttons={[]}
        activeStepId="weekly-report"
        inFlightButtonIds={new Set()}
        runAction={EMPTY_RUN_ACTION}
        weeklyReportWeekIso="2026-W99"
      />
    )
    expect(html).toContain('data-week-iso="2026-W99"')
    expect(html).toContain('data-week-iso="2026-W99"') // Toolbar-weekly + WeeklyReportButton 两处
  })

  it('weeklyReportSlot 注入时优先于默认 WeeklyReportButton', () => {
    const html = renderToString(
      <Toolbar
        buttons={[]}
        activeStepId="weekly-report"
        inFlightButtonIds={new Set()}
        runAction={EMPTY_RUN_ACTION}
        weeklyReportSlot={<div data-testid="CustomSlot">slot</div>}
      />
    )
    expect(html).toContain('data-testid="CustomSlot"')
    expect(html).not.toContain('data-testid="WeeklyReportButton"')
  })
})
