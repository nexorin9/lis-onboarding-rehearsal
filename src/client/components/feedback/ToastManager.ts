/**
 * Toast 通知核心 — class-based 全局单例（Task 24 落实）。
 *
 * 职责：
 *   1. 维护一个 toast 队列（最多 stack 5 条；超出时淘汰最早一条 info/success）
 *   2. 提供 push / dismiss / clear API + 订阅/退订（让 React 组件响应状态变化）
 *   3. 自动消失：info/success/warn 在 durationMs 后自动 dismiss（默认 4000ms）；
 *      error 不自动消失（必须人工关闭 — 病人/样本/HL7 风险不容静默）
 *   4. 不依赖 React；可以在 hooks / service / fetch catch 块中直接调用
 *
 * 与 ToastContainer.tsx 的协议：
 *   - subscribe(fn) 收到 {type:'snapshot', list} 或 {type:'change', list}
 *   - list 是当前可见队列的不可变快照
 *
 * 约束：
 *   - 单例挂在 module 顶层（getToastManager()）；SSR 期间不可调用 setTimeout
 *     （容器在 effect 内 mount 时才订阅），所以 setTimeout 仅在浏览器侧运行。
 *   - 测试通过 vitest fake timers 推进。
 */

export type ToastVariant = 'info' | 'success' | 'warn' | 'error'

export interface ToastInput {
  variant?: ToastVariant
  title: string
  description?: string
  /** 默认 4000ms；error 不会自动消失（可显式覆盖到任意 ms） */
  durationMs?: number
}

export interface ToastHandle {
  id: string
  variant: ToastVariant
  title: string
  description?: string | undefined
  durationMs: number
  /** 该 toast 实际存在时间；error 不自动消失时 createdAt 长期不更新 */
  createdAt: number
}

export interface ToastApi {
  push: (input: ToastInput) => ToastHandle
  dismiss: (id: string) => void
  clear: () => void
  /** 调试 / 测试用：当前栈快照（只读） */
  list: () => ReadonlyArray<ToastHandle>
}

type Listener = (snapshot: ReadonlyArray<ToastHandle>) => void

/** 全局最大同时可见的 toast 数（按 spec 锁 5） */
const MAX_STACK = 5
/** info / success / warn 默认自动消失时间（4s） */
const DEFAULT_DURATION_MS = 4000
/** error 默认不自动消失（Infinity） */
const ERROR_STICKY_DURATION_MS = Number.POSITIVE_INFINITY

function isBrowser(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined'
}

function hasSetTimeout(): boolean {
  // Node 18+ 与浏览器均提供全局 setTimeout；只有 worker-like 环境可能没有。
  // 真实业务中：push 总是在浏览器侧被调用（受用户交互或 fetch 结果触发），
  // 但 vitest 在 node 下也跑得到，所以这里按"存在即可用"判。
  return typeof setTimeout === 'function'
}

class ToastManagerImpl implements ToastApi {
  private stack: ToastHandle[] = []
  private listeners: Set<Listener> = new Set()
  private seq = 0
  /** toast.id → timer handle；用于 cancel 提前 dismiss */
  private timers: Map<string, ReturnType<typeof setTimeout>> = new Map()

  push(input: ToastInput): ToastHandle {
    this.seq += 1
    const variant: ToastVariant = input.variant ?? 'info'
    const durationMs =
      input.durationMs !== undefined
        ? input.durationMs
        : variant === 'error'
          ? ERROR_STICKY_DURATION_MS
          : DEFAULT_DURATION_MS
    const handle: ToastHandle = {
      id: `toast-${Date.now()}-${this.seq}`,
      variant,
      title: input.title,
      description: input.description,
      durationMs,
      createdAt: Date.now()
    }
    // 超 stack 上限时淘汰最旧的非 error（error 必须保留）
    if (this.stack.length >= MAX_STACK) {
      const evictIdx = this.stack.findIndex((t) => t.variant !== 'error')
      const idx = evictIdx >= 0 ? evictIdx : 0
      const [evicted] = this.stack.splice(idx, 1)
      if (evicted) {
        this.clearTimer(evicted.id)
      }
    }
    this.stack.push(handle)
    this.emit('change')
    this.scheduleAutoDismiss(handle)
    return handle
  }

  dismiss(id: string): void {
    const before = this.stack.length
    this.stack = this.stack.filter((t) => t.id !== id)
    if (this.stack.length !== before) {
      this.clearTimer(id)
      this.emit('change')
    }
  }

  clear(): void {
    if (this.stack.length === 0) return
    for (const t of this.stack) {
      this.clearTimer(t.id)
    }
    this.stack = []
    this.emit('change')
  }

  list(): ReadonlyArray<ToastHandle> {
    return this.stack.slice()
  }

  /** 订阅栈变化；返回退订函数（与 addEventListener 风格一致） */
  subscribe(fn: Listener): () => void {
    this.listeners.add(fn)
    // 立刻推一次 snapshot（新订阅者拿到当前状态）
    try {
      fn(this.list())
    } catch {
      // 订阅者抛错不影响 manager
    }
    return () => {
      this.listeners.delete(fn)
    }
  }

  /* ---------- 内部 ---------- */

  private scheduleAutoDismiss(handle: ToastHandle): void {
    if (!Number.isFinite(handle.durationMs) || handle.durationMs <= 0) {
      // sticky toast（error 默认）— 不挂 timer
      return
    }
    if (!hasSetTimeout()) {
      // 不挂 timer：只有极小众环境（无全局 setTimeout 的 worker）会走到这里
      return
    }
    const timer = setTimeout(() => {
      this.timers.delete(handle.id)
      this.dismiss(handle.id)
    }, handle.durationMs)
    this.timers.set(handle.id, timer)
  }

  private clearTimer(id: string): void {
    const t = this.timers.get(id)
    if (t !== undefined) {
      if (isBrowser()) {
        clearTimeout(t)
      }
      this.timers.delete(id)
    }
  }

  private emit(_kind: 'change'): void {
    const snapshot = this.list()
    for (const fn of this.listeners) {
      try {
        fn(snapshot)
      } catch {
        // 订阅者抛错隔离
      }
    }
  }
}

let _instance: ToastManagerImpl | null = null

/** 进程级单例。测试可通过 _resetToastManagerForTests() 重置。 */
export function getToastManager(): ToastManagerImpl {
  if (_instance === null) {
    _instance = new ToastManagerImpl()
  }
  return _instance
}

/** 测试辅助：把全局实例清空，重新分配。生产代码不应调用。 */
export function _resetToastManagerForTests(): void {
  if (_instance !== null) {
    _instance.clear()
  }
  _instance = null
}

export const TOAST_CONSTANTS = {
  MAX_STACK,
  DEFAULT_DURATION_MS,
  ERROR_STICKY_DURATION_MS
} as const
