/** 类型守卫（从旧 Toast.tsx 抽出，位置移动以避免循环依赖）。 */

import type { ToastVariant } from './ToastManager.js'

export function isToastVariant(v: unknown): v is ToastVariant {
  return v === 'info' || v === 'success' || v === 'warn' || v === 'error'
}
