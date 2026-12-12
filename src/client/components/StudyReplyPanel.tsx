/**
 * Step 2「应答学习」主内容面板（ContentSlot 内的业务组件）。
 *
 * 行为：
 *  - 顶部展示当前 deviceId 与该 step 的身份「应答学习」标题；
 *  - 「问模型」按钮调 useWorkflow().askStudyReplyModel() → /api/workflow/study-reply/run；
 *  - 模型结果以纯文本 + 结构化摘要（ackMsAvg / commonNakCodes / summary）展示；
 *  - 「已学习」按钮调 confirmStudyReplyLearned(replyText, summary) 落 vendor_replies；
 *  - 模型 degraded 时降级展示（不阻塞 UI），错误时给红色提示。
 *
 * 本组件只读 useWorkflow 的 state 与两个 action；不直接 fetch。
 */

import { useCallback, useMemo, useState } from 'react'

import { useToast } from './feedback/index.js'
import type {
  StudyReplyParsed,
  StudyReplyState
} from '../hooks/useWorkflow.js'

export interface StudyReplyPanelProps {
  deviceId: string
  state: StudyReplyState
  onAskModel: () => Promise<{ ok: boolean; error?: string }>
  onConfirmLearned: (
    replyText: string,
    summary?: string
  ) => Promise<{ ok: boolean; error?: string }>
}

function statusLabel(status: StudyReplyState['modelStatus']): string {
  switch (status) {
    case 'idle':
      return '未开始'
    case 'asking':
      return '请求中…'
    case 'ok':
      return '模型已答'
    case 'degraded':
      return '降级（人工兜底）'
    case 'error':
      return '失败'
    default:
      return status
  }
}

function formatMs(n: number | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '—'
  return `${Math.round(n)} ms`
}

function formatNakCodes(codes: string[] | undefined): string {
  if (!codes || codes.length === 0) return '—'
  return codes.slice(0, 8).join('、')
}

function formatSummary(s: string | undefined): string {
  if (typeof s !== 'string' || s.trim().length === 0) return '（无 summary）'
  return s.length > 400 ? `${s.slice(0, 400)}…` : s
}

function buildReplyText(parsed: StudyReplyParsed | null): string {
  if (!parsed) return ''
  const parts: string[] = []
  if (typeof parsed.summary === 'string' && parsed.summary.trim().length > 0) {
    parts.push(parsed.summary.trim())
  }
  if (typeof parsed.ackMsAvg === 'number') {
    parts.push(`ackMsAvg=${Math.round(parsed.ackMsAvg)}`)
  }
  if (Array.isArray(parsed.commonNakCodes) && parsed.commonNakCodes.length > 0) {
    parts.push(`commonNakCodes=${parsed.commonNakCodes.join(',')}`)
  }
  return parts.join('\n')
}

export function StudyReplyPanel(props: StudyReplyPanelProps): JSX.Element {
  const { deviceId, state, onAskModel, onConfirmLearned } = props
  const toast = useToast()
  const [busy, setBusy] = useState<'ask' | 'confirm' | null>(null)

  const handleAsk = useCallback(async () => {
    setBusy('ask')
    try {
      const res = await onAskModel()
      if (res.ok === false) {
        toast.push({
          variant: 'error',
          title: '问模型失败',
          description: res.error ?? '未知错误'
        })
      } else if (state.modelStatus === 'degraded') {
        // 跑通了但走的是 degraded → 友好提示（不算错）
        toast.push({
          variant: 'warn',
          title: '模型降级',
          description: '已用本地兜底，请人工核对结果'
        })
      }
    } finally {
      setBusy(null)
    }
  }, [onAskModel, state.modelStatus, toast])

  const handleConfirm = useCallback(async () => {
    setBusy('confirm')
    try {
      const replyText = buildReplyText(state.parsed)
      if (replyText.length === 0) {
        toast.push({
          variant: 'error',
          title: '无可学习的内容',
          description: 'parsed 为空，请先问模型'
        })
        return
      }
      const summary =
        typeof state.parsed?.summary === 'string' ? state.parsed.summary : undefined
      const res = await onConfirmLearned(replyText, summary)
      if (res.ok === false) {
        toast.push({
          variant: 'error',
          title: '落库失败',
          description: res.error ?? '未知错误'
        })
      } else {
        toast.push({
          variant: 'success',
          title: '已写入 vendor_replies',
          description: 'Step 2 应答学习完成'
        })
      }
    } finally {
      setBusy(null)
    }
  }, [onConfirmLearned, state.parsed, toast])

  const lastAtText = useMemo(() => {
    if (!state.lastAt) return '—'
    try {
      return new Date(state.lastAt).toLocaleTimeString()
    } catch {
      return '—'
    }
  }, [state.lastAt])

  const isAsking = busy === 'ask'
  const isConfirming = busy === 'confirm'
  const canConfirm =
    !isAsking &&
    !isConfirming &&
    (state.modelStatus === 'ok' || state.modelStatus === 'degraded') &&
    state.parsed !== null

  return (
    <section className="study-reply-panel" data-testid="StudyReplyPanel">
      <header className="study-reply-panel__header">
        <h2>应答学习</h2>
        <p className="muted">
          设备：<code>{deviceId}</code> · 模型状态：<strong>{statusLabel(state.modelStatus)}</strong>
          {state.historyCount > 0 ? ` · 历史应答 ${state.historyCount} 条` : ''}
        </p>
      </header>

      <div className="study-reply-panel__actions">
        <button
          type="button"
          data-testid="StudyReplyPanel-askBtn"
          className="btn btn--primary"
          onClick={handleAsk}
          disabled={isAsking || isConfirming}
        >
          {isAsking ? '请求中…' : '问模型'}
        </button>
        <button
          type="button"
          data-testid="StudyReplyPanel-confirmBtn"
          className="btn btn--secondary"
          onClick={handleConfirm}
          disabled={!canConfirm}
        >
          {isConfirming ? '写入中…' : state.learned ? '已学习（再写一条）' : '已学习'}
        </button>
      </div>

      {state.error ? (
        <div className="study-reply-panel__error" data-testid="StudyReplyPanel-error">
          {state.error}
        </div>
      ) : null}

      <dl className="study-reply-panel__metrics" data-testid="StudyReplyPanel-metrics">
        <dt>ackMsAvg</dt>
        <dd>{formatMs(state.parsed?.ackMsAvg)}</dd>
        <dt>commonNakCodes</dt>
        <dd>{formatNakCodes(state.parsed?.commonNakCodes)}</dd>
        <dt>最近更新</dt>
        <dd>{lastAtText}</dd>
      </dl>

      <section className="study-reply-panel__summary" data-testid="StudyReplyPanel-summary">
        <h3>模型摘要</h3>
        <p>{formatSummary(state.parsed?.summary)}</p>
      </section>

      <p className="study-reply-panel__hint muted">
        说明：模型不可用时也会走 degraded 分支返回，由本面板以"降级（人工兜底）"标记，
        信息科需人工核对摘要与 NAK 码后再点「已学习」留痕。
      </p>
    </section>
  )
}

export default StudyReplyPanel
