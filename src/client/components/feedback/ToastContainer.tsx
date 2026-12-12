/**
 * Toast 容器 — 固定在视口右下角。
 *
 * 设计：
 *   - 位置：fixed right=16 bottom=16 z-index=1000
 *   - 容器宽度上限 360px；超出折叠（manager 自身已限 stack=5）
 *   - 进入/退出动画 ≤ 200ms（CSS transition；用 data-state="entering/visible/leaving" 切换 class）
 *   - 错误（error）显示关闭按钮（✕），其他 variant 不主动提供关闭按钮
 *     （避免用户误关；error 是 sticky 的，必须能关）
 *   - aria-live="polite" 让屏幕阅读器播报新 toast
 *
 * 接入：
 *   - 挂在 App.tsx 根节点最外层（layout 解耦）
 *   - 订阅 manager，每次状态变化强制 re-render
 *
 * SSR 行为：
 *   - useEffect 不在 server 跑，所以首次 SSR 时只渲染空容器；
 *     客户端 hydrate 后再补 toast。
 */

import { useEffect, useState } from 'react'

import { getToastManager, type ToastHandle, TOAST_CONSTANTS } from './ToastManager.js'

interface ToastContainerProps {
  /** 测试用：覆盖默认 manager（默认走全局单例） */
  manager?: ReturnType<typeof getToastManager>
}

const VARIANT_CLASS: Record<ToastHandle['variant'], string> = {
  info: 'toast--info',
  success: 'toast--success',
  warn: 'toast--warn',
  error: 'toast--error'
}

const VARIANT_LABEL: Record<ToastHandle['variant'], string> = {
  info: '提示',
  success: '成功',
  warn: '提醒',
  error: '错误'
}

export function ToastContainer(props: ToastContainerProps): JSX.Element {
  const mgr = props.manager ?? getToastManager()
  const [list, setList] = useState<ReadonlyArray<ToastHandle>>(() => mgr.list())

  useEffect(() => {
    const unsub = mgr.subscribe((snap) => {
      setList(snap)
    })
    return () => {
      unsub()
    }
  }, [mgr])

  return (
    <div
      data-testid="ToastContainer"
      data-toast-count={list.length}
      data-max-stack={TOAST_CONSTANTS.MAX_STACK}
      aria-live="polite"
      className="toast-container"
      style={{
        position: 'fixed',
        right: 16,
        bottom: 16,
        zIndex: 1000,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        pointerEvents: 'none',
        maxWidth: 360
      }}
    >
      {list.map((t) => (
        <ToastItem key={t.id} handle={t} onDismiss={() => mgr.dismiss(t.id)} />
      ))}
    </div>
  )
}

/* ---------- 单条 toast ---------- */

interface ToastItemProps {
  handle: ToastHandle
  onDismiss: () => void
}

function ToastItem({ handle, onDismiss }: ToastItemProps): JSX.Element {
  const variantClass = VARIANT_CLASS[handle.variant]
  const label = VARIANT_LABEL[handle.variant]
  // 错误/告警可关闭；info/success 主要靠自动消失，不显示关闭按钮（让 UI 更克制）
  const showClose = handle.variant === 'error' || handle.variant === 'warn'

  return (
    <div
      data-testid={`ToastItem-${handle.variant}`}
      data-state="visible"
      data-toast-id={handle.id}
      role={handle.variant === 'error' ? 'alert' : 'status'}
      className={`toast ${variantClass}`}
      style={{
        pointerEvents: 'auto',
        background: 'var(--color-card)',
        color: 'var(--color-fg)',
        border: '1px solid var(--color-border)',
        borderLeft: `4px solid var(--color-${handle.variant === 'warn' ? 'warn' : handle.variant === 'success' ? 'ok' : handle.variant})`,
        borderRadius: 6,
        padding: '10px 12px',
        boxShadow: '0 4px 16px rgba(0,0,0,0.12)',
        fontSize: 13,
        lineHeight: 1.5,
        display: 'flex',
        gap: 8,
        alignItems: 'flex-start',
        transition: 'transform 180ms ease-out, opacity 180ms ease-out'
      }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontWeight: 600, marginBottom: handle.description ? 2 : 0 }}>
          <span
            className="toast__label"
            style={{
              fontSize: 11,
              color: 'var(--color-muted)',
              marginRight: 6,
              textTransform: 'uppercase',
              letterSpacing: 0.4
            }}
          >
            {label}
          </span>
          {handle.title}
        </div>
        {handle.description ? (
          <div style={{ color: 'var(--color-muted)', whiteSpace: 'pre-wrap' }}>
            {handle.description}
          </div>
        ) : null}
      </div>
      {showClose ? (
        <button
          type="button"
          aria-label="关闭通知"
          data-testid={`ToastItem-${handle.variant}-close`}
          onClick={onDismiss}
          style={{
            background: 'transparent',
            border: 0,
            color: 'var(--color-muted)',
            cursor: 'pointer',
            fontSize: 16,
            lineHeight: 1,
            padding: 0
          }}
        >
          ✕
        </button>
      ) : null}
    </div>
  )
}
