/**
 * useToast() — 业务侧调用入口。
 *
 * 行为：直接转发到全局 ToastManager；不需要 Context（manager 本身是单例，
 * 浏览器/Node 同进程内状态一致；和 StepPanel/Toolbar 这些"页面级"组件不同）。
 *
 * 业务侧用法：
 *   const toast = useToast()
 *   toast.push({ variant: 'error', title: '建档登记失败', description: '...' })
 *   toast.dismiss(handle.id)
 *
 * 规则：业务代码**禁止**使用 window.alert() —— 全部走 toast。
 * 测试代码可以用 alert mock 验证"绝对没有用 alert"（见 test_task24_toast_feedback）。
 */

import { useCallback } from 'react'

import { getToastManager, type ToastApi, type ToastHandle, type ToastInput } from './ToastManager.js'

export function useToast(): ToastApi {
  const mgr = getToastManager()
  const push = useCallback(
    (input: ToastInput): ToastHandle => mgr.push(input),
    [mgr]
  )
  const dismiss = useCallback((id: string): void => mgr.dismiss(id), [mgr])
  const clear = useCallback((): void => mgr.clear(), [mgr])
  return { push, dismiss, clear }
}

export type { ToastApi, ToastHandle, ToastInput }
export { getToastManager, _resetToastManagerForTests } from './ToastManager.js'
export { isToastVariant } from './isToastVariant.js'
