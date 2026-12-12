/**
 * feedback 模块 barrel — 让业务侧单点 import：
 *   import { useToast, ToastContainer, ErrorBoundary } from '../components/feedback'
 */

export {
  getToastManager,
  _resetToastManagerForTests,
  TOAST_CONSTANTS,
  type ToastVariant,
  type ToastInput,
  type ToastHandle,
  type ToastApi
} from './ToastManager.js'

export { useToast, isToastVariant } from './useToast.js'

export { ToastContainer } from './ToastContainer.js'

export {
  ErrorBoundary,
  DefaultFallback,
  type ErrorBoundaryProps,
  type ErrorBoundaryState
} from './ErrorBoundary.js'
