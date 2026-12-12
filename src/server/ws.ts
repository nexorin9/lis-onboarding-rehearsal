import type { IncomingMessage } from 'node:http'
import type { WebSocket, WebSocketServer } from 'ws'

import type { PubSub } from '../workflow/pubsub.js'
import { WORKFLOW_EVENTS, type WorkflowEventName } from '../workflow/types.js'

export type WsEventName =
  | 'hello'
  | 'PONG'
  | WorkflowEventName
  | string

export interface WsEvent {
  event: WsEventName
  payload: unknown
  ts: number
}

const sockets = new Set<WebSocket>()

/** 同 remote 已被强制关闭的 socket 弱引用，用于 rate-limit 关旧时跳过 */
const perRemoteRecent = new Map<string, number[]>()

/** key = remoteAddress + '#' + creationOrder，value = 该 socket 的 ws 与连接时间 */
interface TrackedSocket {
  ws: WebSocket
  remote: string
  openedAt: number
}
const trackedByRemote = new Map<string, TrackedSocket[]>()

const PER_REMOTE_WINDOW_MS = 1000
const PER_REMOTE_MAX = 5

function remoteKey(req: IncomingMessage): string {
  const addr = req.socket?.remoteAddress ?? 'unknown'
  return addr
}

/**
 * 同 remote 在 1s 内连接数已达上限 → 强制关闭该 remote 上**最旧**的 socket。
 * 返回 true 表示新连接可被接受（且必要时已关闭旧连接）。
 */
function enforceRateLimit(req: IncomingMessage): void {
  const now = Date.now()
  const key = remoteKey(req)

  // 1) 清理已经关闭的旧 socket
  const existing = trackedByRemote.get(key) ?? []
  const live = existing.filter((t) => t.ws.readyState === t.ws.OPEN)
  trackedByRemote.set(key, live)

  // 2) 1s 滑窗内连接尝试数
  const recent = (perRemoteRecent.get(key) ?? []).filter((t) => now - t < PER_REMOTE_WINDOW_MS)
  recent.push(now)
  perRemoteRecent.set(key, recent)

  // 3) 超出阈值：关旧直到 live 数 + 1（本连接） ≤ 阈值
  //    （即：保留最新 5 个 socket，超出的最旧被关闭）
  while (live.length >= PER_REMOTE_MAX) {
    const oldest = live.shift()
    if (!oldest) break
    try {
      oldest.ws.close(1013, 'rate-limit-superseded')
    } catch {
      // ignore
    }
  }
  trackedByRemote.set(key, live)
}

export function socketCount(): number {
  let live = 0
  for (const ws of sockets) {
    if (ws.readyState === ws.OPEN) live++
  }
  return live
}

export function broadcastAll(event: WsEventName, payload: unknown): number {
  const msg: WsEvent = { event, payload, ts: Date.now() }
  const data = JSON.stringify(msg)
  let sent = 0
  for (const ws of sockets) {
    if (ws.readyState === ws.OPEN) {
      ws.send(data)
      sent += 1
    }
  }
  return sent
}

function removeFromTracked(ws: WebSocket): void {
  for (const [key, list] of trackedByRemote.entries()) {
    const idx = list.findIndex((t) => t.ws === ws)
    if (idx >= 0) {
      list.splice(idx, 1)
      if (list.length === 0) trackedByRemote.delete(key)
      return
    }
  }
}

export function attachWsServer(wss: WebSocketServer): void {
  wss.on('connection', (ws, req) => {
    const remote = remoteKey(req)
    enforceRateLimit(req)
    sockets.add(ws)
    const list = trackedByRemote.get(remote) ?? []
    list.push({ ws, remote, openedAt: Date.now() })
    trackedByRemote.set(remote, list)

    const hello: WsEvent = {
      event: 'hello',
      payload: {
        service: 'lis-onboarding-rehearsal',
        remote,
        sockets: socketCount()
      },
      ts: Date.now()
    }
    ws.send(JSON.stringify(hello))
    ws.on('close', () => {
      sockets.delete(ws)
      removeFromTracked(ws)
    })
    ws.on('error', () => {
      sockets.delete(ws)
      removeFromTracked(ws)
    })
    ws.on('message', (raw) => {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (
        parsed &&
        typeof parsed === 'object' &&
        'event' in parsed &&
        (parsed as { event: unknown }).event === 'PING'
      ) {
        ws.send(
          JSON.stringify({
            event: 'PONG',
            payload: { ts: Date.now() },
            ts: Date.now()
          } satisfies WsEvent)
        )
      }
    })
  })
}

/**
 * 将 PubSub 上的 workflow 事件转发到所有已建连 WebSocket。
 * 返回取消订阅函数（测试 / 热更新用）。
 */
export function subscribePubSub(pubsub: PubSub): () => void {
  const offs: Array<() => void> = []
  for (const evt of [
    WORKFLOW_EVENTS.ACTIVE_STEP_CHANGED,
    WORKFLOW_EVENTS.STEP_TOOLBAR_CHANGED,
    WORKFLOW_EVENTS.MLLP_FRAME,
    WORKFLOW_EVENTS.UPLOAD_DONE,
    WORKFLOW_EVENTS.DEVICE_REGISTERED
  ] as WorkflowEventName[]) {
    offs.push(
      pubsub.on(evt, (payload) => {
        broadcastAll(evt, payload)
      })
    )
  }
  return () => {
    for (const off of offs) off()
  }
}

export function _resetForTest(): void {
  for (const ws of sockets) {
    try {
      ws.close(1000, 'reset')
    } catch {
      // ignore
    }
  }
  sockets.clear()
  perRemoteRecent.clear()
  trackedByRemote.clear()
}
