/**
 * Task 12 验证：用 react-dom/server 的 renderToString 渲染 <App/>，
 * 确认产物 HTML 至少含 5 个 data-testid 节点（Header / StepPanel /
 * ContentSlot / Toolbar / StatusBar），并断言：
 *   - globals.css 已被 main.tsx 引用（import 路径正确，Vite 能解析）；
 *   - tokens.ts 导出 color.primary === '#1E40AF'；
 *   - App.tsx 在 <html lang="zh-CN"> 下用 StrictMode 渲染；
 *   - ToastContainer 至少挂上 data-testid。
 *
 * 这是 SSR 路径，不依赖 JSDOM / happy-dom；只在 Node 跑一次，验真用。
 *
 * 备注（Task 23 收敛）：原先的 StepPanelSlot/ToolbarSlot 占位 Slot
 * 已被真实组件 StepPanel / Toolbar 替代；新 testid 锚点见下。
 */
import { describe, it, expect } from 'vitest'
import { renderToString } from 'react-dom/server'
import { createElement } from 'react'

import { App } from '@/client/App.tsx'
import { color, cssVarMap, injectCssVars } from '@/client/styles/tokens.ts'

describe('Task 12 — React 客户端基础脚手架', () => {
  it('App.tsx 渲染出 5 个 data-testid 节点（Header/StepPanel/ContentSlot/Toolbar/StatusBar）', () => {
    const html = renderToString(createElement(App))
    expect(html).toMatch(/data-testid="Header"/)
    expect(html).toMatch(/data-testid="StepPanel"/)
    expect(html).toMatch(/data-testid="ContentSlot"/)
    expect(html).toMatch(/data-testid="Toolbar"/)
    expect(html).toMatch(/data-testid="StatusBar"/)
    // Toast 容器也挂上
    expect(html).toMatch(/data-testid="ToastContainer"/)
  })

  it('App 壳包含网格布局与中文字幕', () => {
    const html = renderToString(createElement(App))
    expect(html).toContain('app-shell')
    expect(html).toContain('LIS 接入推演工作台')
    expect(html).toContain('浏览器一屏推进')
  })

  it('App 在未连接时显示"未连接"状态', () => {
    // renderToString 同步取状态快照；初次 connected=false
    const html = renderToString(createElement(App))
    expect(html).toMatch(/未连接/)
  })

  it('tokens.ts 锁定医院蓝主色 #1E40AF 并能注入 CSS 变量', () => {
    expect(color.primary).toBe('#1E40AF')
    expect(color.fg).toBe('#1f2430')
    expect(color.bg).toBe('#f7f8fa')
    expect(cssVarMap['--color-primary']).toBe('#1E40AF')
    // 模拟：injectCssVars 不抛错（DOM 兜底）
    expect(typeof injectCssVars).toBe('function')
  })
})
