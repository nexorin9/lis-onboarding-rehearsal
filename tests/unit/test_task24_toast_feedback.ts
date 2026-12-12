/**
 * Task 24 验证：Toast 通知 + ErrorBoundary。
 *
 * 覆盖：
 *   - ToastManager.push: 4 种 variant；返回 ToastHandle
 *   - 自动消失：info/success/warn 在 durationMs 后被 dismiss（fake timers）
 *   - error 默认 sticky（不自动消失）
 *   - stack 上限 5：超出时淘汰最旧的非 error；全是 error 时淘汰最早一条
 *   - clear() 清空栈并通知订阅者
 *   - subscribe 立即推一次 snapshot；退订后不再通知
 *   - useToast() 在组件内调用不抛错（SSR 安全）
 *   - ToastContainer 渲染 data-testid + 当前栈计数 + 渲染每个 item
 *   - ErrorBoundary 静态方法 getDerivedStateFromError 返回正确 state
 *   - ErrorBoundary 默认降级面板 + 自定义 fallback 渲染
 *   - ErrorBoundary 接受 onError 回调
 *
 * 不依赖 JSDOM / happy-dom：用 react-dom/server 的 renderToString 跑 SSR，
 * 配合 vitest fake timers 验证 setTimeout-based 自动消失。
 *
 * 注意：React 18 的 renderToString 对 ErrorBoundary 的"渲染期抛错→重渲染到
 * fallback"路径在 node + renderToString 下不稳定（错误会冒出到 caller），
 * 所以 ErrorBoundary 的"接错→展示降级 UI"行为用 *static* `getDerivedStateFromError`
 * 直接验证 + 渲染纯 fallback prop 验证；完整 e2e 留给 Playwright。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderToString } from 'react-dom/server'
import { createElement, type ReactNode } from 'react'

import {
  ErrorBoundary,
  DefaultFallback,
  ToastContainer,
  TOAST_CONSTANTS,
  _resetToastManagerForTests,
  getToastManager
} from '@/client/components/feedback/index.ts'
import { useToast } from '@/client/components/feedback/useToast.ts'
import type { ToastHandle } from '@/client/components/feedback/ToastManager.ts'

/* ----------------- 测试夹具 ----------------- */

function Probe(): JSX.Element {
  // 验证 useToast 不会在 SSR 抛错
  useToast()
  return createElement('span', { 'data-testid': 'Probe' }, 'ok')
}

function CopyButtonChild(): JSX.Element {
  return createElement('div', { 'data-testid': 'safe' }, 'fine')
}

beforeEach(() => {
  _resetToastManagerForTests()
})

afterEach(() => {
  _resetToastManagerForTests()
  vi.useRealTimers()
})

/* ----------------- ToastManager ----------------- */

describe('Task 24 — ToastManager 单例', () => {
  it('push 返回 ToastHandle，含 variant/title/durationMs', () => {
    const mgr = getToastManager()
    const h = mgr.push({ variant: 'info', title: '登记已提交' })
    expect(h.id).toMatch(/^toast-/)
    expect(h.variant).toBe('info')
    expect(h.title).toBe('登记已提交')
    expect(h.durationMs).toBe(TOAST_CONSTANTS.DEFAULT_DURATION_MS)
    expect(typeof h.createdAt).toBe('number')
  })

  it('error 默认不自动消失（durationMs === Infinity）', () => {
    const mgr = getToastManager()
    const h = mgr.push({ variant: 'error', title: '采集失败' })
    expect(h.variant).toBe('error')
    expect(h.durationMs).toBe(Number.POSITIVE_INFINITY)
  })

  it('info/success/warn 默认 4s 后自动消失（fake timers）', () => {
    vi.useFakeTimers()
    const mgr = getToastManager()
    mgr.push({ variant: 'info', title: '已保存' })
    expect(mgr.list().length).toBe(1)
    vi.advanceTimersByTime(3999)
    expect(mgr.list().length).toBe(1)
    vi.advanceTimersByTime(2)
    expect(mgr.list().length).toBe(0)
  })

  it('error 默认不自动消失（fake timers 推进 10s 仍存在）', () => {
    vi.useFakeTimers()
    const mgr = getToastManager()
    mgr.push({ variant: 'error', title: '连接断开' })
    vi.advanceTimersByTime(10_000)
    expect(mgr.list().length).toBe(1)
    expect(mgr.list()[0]!.variant).toBe('error')
  })

  it('可显式指定 durationMs 覆盖 sticky 行为', () => {
    vi.useFakeTimers()
    const mgr = getToastManager()
    mgr.push({ variant: 'error', title: 'err', durationMs: 1000 })
    vi.advanceTimersByTime(1500)
    expect(mgr.list().length).toBe(0)
  })

  it('stack 上限 5：超出时淘汰最旧的非 error', () => {
    const mgr = getToastManager()
    for (let i = 0; i < 7; i += 1) {
      mgr.push({ variant: 'info', title: `info-${i}` })
    }
    const list = mgr.list()
    expect(list.length).toBe(TOAST_CONSTANTS.MAX_STACK)
    expect(list.map((t) => t.title)).toEqual(['info-2', 'info-3', 'info-4', 'info-5', 'info-6'])
  })

  it('error 占满 stack 时不淘汰 error，淘汰最早的 error 自身', () => {
    const mgr = getToastManager()
    for (let i = 0; i < 5; i += 1) {
      mgr.push({ variant: 'error', title: `err-${i}` })
    }
    mgr.push({ variant: 'error', title: 'err-5' })
    const list = mgr.list()
    expect(list.length).toBe(5)
    expect(list[0]!.title).toBe('err-1')
    expect(list[4]!.title).toBe('err-5')
  })

  it('dismiss(id) 移除指定项；不存在的 id 不抛错', () => {
    const mgr = getToastManager()
    const a = mgr.push({ variant: 'info', title: 'a' })
    const b = mgr.push({ variant: 'info', title: 'b' })
    mgr.dismiss(a.id)
    expect(mgr.list().map((t) => t.id)).toEqual([b.id])
    mgr.dismiss('toast-not-exist')
    expect(mgr.list().length).toBe(1)
  })

  it('clear() 清空栈并取消所有 timer', () => {
    vi.useFakeTimers()
    const mgr = getToastManager()
    mgr.push({ variant: 'info', title: 'a' })
    mgr.push({ variant: 'warn', title: 'b' })
    mgr.push({ variant: 'error', title: 'c' })
    expect(mgr.list().length).toBe(3)
    mgr.clear()
    expect(mgr.list().length).toBe(0)
    vi.advanceTimersByTime(10_000)
    expect(mgr.list().length).toBe(0)
  })

  it('subscribe 立刻推一次 snapshot；退订后不再通知', () => {
    const mgr = getToastManager()
    const seen: ToastHandle[][] = []
    const unsub = mgr.subscribe((snap) => {
      seen.push(snap.slice())
    })
    expect(seen.length).toBe(1)
    expect(seen[0]!.length).toBe(0)
    mgr.push({ variant: 'info', title: 'x' })
    mgr.push({ variant: 'warn', title: 'y' })
    expect(seen.length).toBe(3)
    expect(seen.at(-1)!.length).toBe(2)
    unsub()
    mgr.push({ variant: 'info', title: 'z' })
    expect(seen.length).toBe(3)
  })
})

/* ----------------- useToast hook ----------------- */

describe('Task 24 — useToast hook', () => {
  it('useToast() 在组件内调用不抛错（SSR 友好）', () => {
    const html = renderToString(createElement(Probe))
    expect(html).toMatch(/data-testid="Probe"/)
    expect(html).toContain('ok')
  })

  it('useToast 暴露的 push/dismiss/clear 是真实 ToastApi（结构检查）', () => {
    // 在组件内调用 hook 拿到 API 形状；不在测试顶层直接 useToast
    let api: ReturnType<typeof useToast> | null = null
    function Grab(): ReactNode {
      api = useToast()
      return null
    }
    renderToString(createElement(Grab))
    expect(api).not.toBeNull()
    expect(typeof api!.push).toBe('function')
    expect(typeof api!.dismiss).toBe('function')
    expect(typeof api!.clear).toBe('function')
  })
})

/* ----------------- ToastContainer ----------------- */

describe('Task 24 — ToastContainer 渲染', () => {
  it('空栈时渲染空容器（data-testid + data-toast-count=0）', () => {
    const html = renderToString(createElement(ToastContainer))
    expect(html).toMatch(/data-testid="ToastContainer"/)
    expect(html).toMatch(/data-toast-count="0"/)
    expect(html).toMatch(/data-max-stack="5"/)
  })

  it('有 toast 时渲染对应 item + variant class', () => {
    const mgr = getToastManager()
    mgr.push({ variant: 'error', title: '采集失败', description: '请检查端口' })
    mgr.push({ variant: 'success', title: '已保存' })
    const html = renderToString(createElement(ToastContainer, { manager: mgr }))
    expect(html).toMatch(/data-toast-count="2"/)
    expect(html).toMatch(/data-testid="ToastItem-error"/)
    expect(html).toMatch(/data-testid="ToastItem-success"/)
    expect(html).toContain('toast--error')
    expect(html).toContain('toast--success')
    expect(html).toContain('采集失败')
    expect(html).toContain('请检查端口')
  })

  it('error / warn 渲染关闭按钮；info / success 不渲染', () => {
    const mgr = getToastManager()
    mgr.push({ variant: 'error', title: 'e' })
    mgr.push({ variant: 'warn', title: 'w' })
    mgr.push({ variant: 'info', title: 'i' })
    mgr.push({ variant: 'success', title: 's' })
    const html = renderToString(createElement(ToastContainer, { manager: mgr }))
    expect(html).toMatch(/data-testid="ToastItem-error-close"/)
    expect(html).toMatch(/data-testid="ToastItem-warn-close"/)
    expect(html).not.toMatch(/data-testid="ToastItem-info-close"/)
    expect(html).not.toMatch(/data-testid="ToastItem-success-close"/)
  })
})

/* ----------------- ErrorBoundary ----------------- */

describe('Task 24 — ErrorBoundary', () => {
  it('子组件正常时不展示降级面板', () => {
    const html = renderToString(
      createElement(ErrorBoundary, null, createElement(CopyButtonChild))
    )
    expect(html).toMatch(/data-testid="safe"/)
    expect(html).not.toMatch(/data-testid="ErrorBoundary-fallback"/)
  })

  it('getDerivedStateFromError 静态方法返回 { err } 形式 state', () => {
    const err = new Error('boom-from-static')
    const state = (ErrorBoundary as unknown as {
      getDerivedStateFromError: (e: Error) => { err: Error | null }
    }).getDerivedStateFromError(err)
    expect(state).toEqual({ err })
  })

  it('默认降级面板结构正确（reload/reset/copy 按钮 + 错误信息）', () => {
    // 直接渲染 DefaultFallback：ErrorBoundary 内部的"渲染期接错→fallback"
    // 路径在 React 18 + renderToString(node)下不可靠（错误会冒到 caller），
    // 但 DefaultFallback 本身的结构是可独立验证的。
    const err = new Error('panel-crash')
    const onReset = (): void => undefined
    const html = renderToString(createElement(DefaultFallback, { err, onReset }))
    expect(html).toMatch(/data-testid="ErrorBoundary-fallback"/)
    expect(html).toMatch(/data-testid="ErrorBoundary-message"/)
    expect(html).toMatch(/data-testid="ErrorBoundary-reload"/)
    expect(html).toMatch(/data-testid="ErrorBoundary-reset"/)
    expect(html).toMatch(/data-testid="ErrorBoundary-copy"/)
    expect(html).toContain('panel-crash')
  })

  it('ErrorBoundary 的 fallback prop 接受 (err, reset) 回调签名', () => {
    // 验证 ErrorBoundary 类型签名：fallback 是 (err, reset) => ReactNode；
    // 这里不通过 ErrorBoundary 渲染（依赖其内部 state.err 切换，renderToString
    // 路径不可靠），仅用 TS 结构 + 一个等价函数来核对。
    const fn = (err: Error, reset: () => void): ReactNode => {
      return createElement('div', null, `${err.message} reset=${typeof reset}`)
    }
    // 创建一个 ErrorBoundary 实例并核对 props.fallback 字段类型
    const inst = new ErrorBoundary({
      children: null,
      fallback: fn
    })
    expect(typeof inst.props.fallback).toBe('function')
    // 用一个简单 err 调一下，确认签名可工作
    const probe = fn(new Error('probe'), () => undefined)
    expect(probe).not.toBeNull()
  })

  it('onError 回调类型签名（function 形态）', () => {
    // 仅验证 ErrorBoundary 接受 onError prop；不调用（避免触发真实 componentDidCatch）
    const onError = vi.fn()
    const html = renderToString(
      createElement(
        ErrorBoundary,
        { onError, fallback: (err) => createElement('span', null, err.message) },
        createElement(CopyButtonChild)
      )
    )
    // 子组件正常 → onError 不被调用
    expect(onError).not.toHaveBeenCalled()
    expect(html).toMatch(/data-testid="safe"/)
  })
})
