/**
 * 进程内 PubSub — workflow 模块与 ws / pcap / mllp 模块共用。
 *
 * 设计取向：保持 API 与 OHIF Cornerstone 的 PubSub / pubsub 接近；
 * 每个事件支持多订阅者，emit 同步派发；不持久化、不跨进程。
 */

import type { WorkflowEventName } from './types.js'

export type EventName = WorkflowEventName | string

export type EventHandler<T = unknown> = (payload: T) => void

interface Subscription {
  event: EventName
  handler: EventHandler
}

export class PubSub {
  private readonly subscriptions: Subscription[] = []

  /** 订阅事件；返回取消订阅函数。 */
  on<T = unknown>(event: EventName, handler: EventHandler<T>): () => void {
    if (typeof handler !== 'function') {
      throw new TypeError('PubSub.on: handler must be a function')
    }
    const sub: Subscription = { event, handler: handler as EventHandler }
    this.subscriptions.push(sub)
    return () => this.off(event, handler)
  }

  /** 取消订阅。多次重复取消无副作用。 */
  off<T = unknown>(event: EventName, handler: EventHandler<T>): void {
    const idx = this.subscriptions.findIndex(
      (s) => s.event === event && (s.handler as EventHandler) === (handler as EventHandler)
    )
    if (idx >= 0) this.subscriptions.splice(idx, 1)
  }

  /** 派发事件；handler 抛错被吞掉并继续派发其它订阅者。 */
  emit<T = unknown>(event: EventName, payload?: T): void {
    for (const sub of this.subscriptions.slice()) {
      if (sub.event !== event) continue
      try {
        (sub.handler as EventHandler<T>)(payload as T)
      } catch (err) {
        // 业务 handler 抛错不阻断主流程
        // eslint-disable-next-line no-console
        console.error(`[pubsub] handler for ${String(event)} threw:`, err)
      }
    }
  }

  /** 当前订阅数（测试 / 调试用）。 */
  listenerCount(event?: EventName): number {
    if (event === undefined) return this.subscriptions.length
    let n = 0
    for (const s of this.subscriptions) if (s.event === event) n++
    return n
  }

  /** 清空所有订阅（测试用）。 */
  clear(): void {
    this.subscriptions.length = 0
  }
}
