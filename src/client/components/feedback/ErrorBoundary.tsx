/**
 * 顶层 ErrorBoundary — Task 24 落实。
 *
 * 用途：捕获 <App/> 子树任意组件渲染阶段抛出的错误（包括事件回调里
 * 抛到 React 渲染管线、effect 同步抛错、渲染子组件 null deref 等）。
 *
 * 降级 UI：
 *   - 保留 Header 框架（让用户知道是哪个页面崩了）
 *   - 中央放一个"工作台暂时不可用"面板，附：
 *       · 错误摘要（不暴露堆栈；只显示 message）
 *       · 重新加载按钮（location.reload）
 *       · 复制错误信息按钮（方便上报给信息科）
 *   - 保留 StatusBar（固定）让 ws 重连状态可见
 *
 * 错误日志：写入 console.error（含 componentStack），并通过
 * onError 回调上报（默认 no-op；后续 Phase 可挂到服务端）。
 *
 * 注意：
 *   - ErrorBoundary 必须是 class component（React 18 仍未提供 hook 版
 *     getDerivedStateFromError）。
 *   - 不要在 componentDidCatch 里 setState 触发额外 render（可能再次抛）；
 *     仅写 console / 调用 onError。
 */

import { Component, type ErrorInfo, type ReactNode } from 'react'

export interface ErrorBoundaryProps {
  children: ReactNode
  /** 自定义降级 UI；不传则用内置默认面板 */
  fallback?: (err: Error, reset: () => void) => ReactNode
  /** 出错时回调（不抛错；用于埋点） */
  onError?: (err: Error, info: ErrorInfo) => void
}

export interface ErrorBoundaryState {
  err: Error | null
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { err: null }

  static getDerivedStateFromError(err: Error): ErrorBoundaryState {
    return { err }
  }

  componentDidCatch(err: Error, info: ErrorInfo): void {
    // 不抛二次 — 静默写入 console，调用方 onError 自行决定怎么上报
    // eslint-disable-next-line no-console
    console.error('[ErrorBoundary]', err.message, info.componentStack)
    try {
      this.props.onError?.(err, info)
    } catch {
      // onError 内部抛错要吞掉，避免再次进入 boundary
    }
  }

  reset = (): void => {
    this.setState({ err: null })
  }

  render(): ReactNode {
    const { err } = this.state
    if (err === null) {
      return this.props.children
    }
    if (this.props.fallback) {
      return this.props.fallback(err, this.reset)
    }
    return <DefaultFallback err={err} onReset={this.reset} />
  }
}

/* ---------- 默认降级面板 ---------- */

interface DefaultFallbackProps {
  err: Error
  onReset: () => void
}

/** 暴露给测试（避免必须"渲染期抛错"才能验证降级 UI 结构） */
export function DefaultFallback({ err, onReset }: DefaultFallbackProps): JSX.Element {
  const reload = (): void => {
    if (typeof window !== 'undefined') {
      window.location.reload()
    }
  }
  const copy = async (): Promise<void> => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return
    try {
      await navigator.clipboard.writeText(`${err.name}: ${err.message}`)
    } catch {
      // 复制失败不致命
    }
  }
  return (
    <div
      data-testid="ErrorBoundary-fallback"
      role="alert"
      style={{
        padding: 24,
        maxWidth: 720,
        margin: '40px auto',
        background: 'var(--color-card)',
        border: '1px solid var(--color-border)',
        borderLeft: '4px solid var(--color-danger)',
        borderRadius: 8,
        boxShadow: '0 1px 3px rgba(0,0,0,0.08)'
      }}
    >
      <h2 style={{ marginTop: 0, color: 'var(--color-danger)' }}>工作台暂时不可用</h2>
      <p style={{ color: 'var(--color-muted)' }}>
        渲染过程中发生未捕获异常。已停止响应式交互，避免误触生产配置。
        请复制下方错误信息并发送给信息科。
      </p>
      <pre
        data-testid="ErrorBoundary-message"
        style={{
          background: 'var(--color-disabled-bg)',
          padding: 12,
          borderRadius: 6,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          fontSize: 13
        }}
      >
        {err.name}: {err.message}
      </pre>
      <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
        <button
          type="button"
          data-testid="ErrorBoundary-reload"
          onClick={reload}
          style={{
            background: 'var(--color-primary)',
            color: '#fff',
            border: 0,
            padding: '8px 16px',
            borderRadius: 6,
            cursor: 'pointer'
          }}
        >
          重新加载
        </button>
        <button
          type="button"
          data-testid="ErrorBoundary-reset"
          onClick={onReset}
          style={{
            background: 'var(--color-card)',
            color: 'var(--color-fg)',
            border: '1px solid var(--color-border)',
            padding: '8px 16px',
            borderRadius: 6,
            cursor: 'pointer'
          }}
        >
          尝试继续
        </button>
        <button
          type="button"
          data-testid="ErrorBoundary-copy"
          onClick={copy}
          style={{
            background: 'var(--color-card)',
            color: 'var(--color-fg)',
            border: '1px solid var(--color-border)',
            padding: '8px 16px',
            borderRadius: 6,
            cursor: 'pointer'
          }}
        >
          复制错误信息
        </button>
      </div>
    </div>
  )
}
